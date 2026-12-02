/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CSI ディスク付きコンテキスト（boot v3）で動くワーカーに、CSI 専用の
// 3 つの内部 HTTP ルートを登録する関数群。
// - attest（/internal/managed-runtime/csi/v1/attest）: マウント状態を観測し、Pod・ストレージ・
//   マウント情報をまとめた証明（attestation）を返す
// - drain: ワーカー退役のための受付封鎖（seal）と状態照会
// - acknowledge: 実行済みツール呼び出しの結果をコントロールプレーンが受領したことの確認（ACK）
// 呼び出し元: managed-runtime-attestation-worker.ts（csiBoot がある場合に register* を呼ぶ）。
// boot v4〜v6 の CSI ファイルワーカーは別実装（managed-csi-file-worker.ts）。
import express, {
  type Application,
  type Request,
  type Response,
} from 'express';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
} from './managed-runtime-attestation-contract.js';
import { createManagedContextAttestationResponse } from './managed-context-envelope.js';
import {
  MANAGED_CSI_ATTEST_PATH,
  MANAGED_CSI_DRAIN_PATH,
  MANAGED_CSI_ACK_PATH,
  MANAGED_CSI_ACK_LIMIT_BYTES,
  MANAGED_CSI_PROTOCOL,
  ManagedCsiDrainRequestError,
  ManagedCsiAckRequestError,
  parseManagedCsiAckRequest,
  parseManagedCsiAckJson,
  parseManagedCsiDrainRequest,
  validateManagedCsiAttestationRequest,
  validateManagedCsiAttestationResponse,
  validateManagedCsiPodIdentity,
  type ManagedCsiBoot,
} from './managed-csi-envelope.js';
import type { ManagedCsiMount } from './managed-csi-mount.js';
import {
  ManagedToolConflictError,
  type ManagedToolExecutor,
} from './managed-runtime-tool-executor.js';

// 【補足】ルート定義（メソッド + パス）の定数。Object.freeze で不変化している。
// managed-runtime-worker-routes.ts で、ワーカーが公開を許可するルート一覧の組み立てに使われる。
export const MANAGED_CSI_ATTEST_ROUTE = Object.freeze({
  method: 'POST',
  path: MANAGED_CSI_ATTEST_PATH,
});

export const MANAGED_CSI_DRAIN_ROUTE = Object.freeze({
  method: 'POST',
  path: MANAGED_CSI_DRAIN_PATH,
});

export const MANAGED_CSI_ACK_ROUTE = Object.freeze({
  method: 'POST',
  path: MANAGED_CSI_ACK_PATH,
});

// 【補足】ACK ルートを登録する。Pod の身元（環境変数 QWEN_POD_UID / QWEN_POD_NAMESPACE / QWEN_NODE_NAME）を
// 登録時に一度だけ読んで boot のネームスペースと照合する。ハンドラーの流れ:
//   1. no-store ヘッダー付与 → Bearer 認証 → JSON パース（圧縮不可・サイズ上限・verify で独自の厳格パース）
//   2. parseManagedCsiAckRequest で要求を検証し、executor.acknowledgeOriginalCsi() で受領を記録
//   3. 記録結果の JSON 文字列をそのまま返す（再送時も同じバイト列を返すため）
// 要求の不一致（ManagedCsiAckRequestError）は managed_csi_ack_conflict に変換し、それ以外の例外は再送出する。
// 最後のミドルウェアは Express のエラーハンドラー（引数 4 つ）で、verify 失敗（entity.verify.failed）を 400 に変換する。
export function registerManagedCsiAckRoute(
  app: Application,
  boot: ManagedCsiBoot,
  executor: ManagedToolExecutor,
): void {
  const pod = {
    uid: process.env['QWEN_POD_UID'],
    namespace: process.env['QWEN_POD_NAMESPACE'],
    nodeName: process.env['QWEN_NODE_NAME'],
  };
  validateManagedCsiPodIdentity(pod, boot.storage.namespace);
  app.post(
    MANAGED_CSI_ACK_PATH,
    managedRuntimeNoStore,
    authorizeManagedRuntime(boot.context),
    express.json({
      inflate: false,
      limit: MANAGED_CSI_ACK_LIMIT_BYTES,
      strict: true,
      type: 'application/json',
      verify: (_req, _res, bytes) => {
        try {
          parseManagedCsiAckJson(bytes);
        } catch {
          throw new ManagedCsiAckRequestError(400);
        }
      },
    }),
    (req: Request, res: Response) => {
      try {
        const request = parseManagedCsiAckRequest(req.body, boot, pod);
        const confirmed = executor.acknowledgeOriginalCsi(request, boot, pod);
        res.type('application/json').send(confirmed.json);
      } catch (error) {
        if (!(error instanceof ManagedCsiAckRequestError)) throw error;
        res.status(error.status).json({
          code: 'managed_csi_ack_conflict',
          error: 'Managed CSI acknowledgement conflicts.',
        });
      }
    },
    (
      error: unknown,
      req: Request,
      res: Response,
      next: express.NextFunction,
    ) => {
      if (
        (error as { type?: string } | null)?.type === 'entity.verify.failed'
      ) {
        res.status(400).json({
          code: 'managed_csi_ack_conflict',
          error: 'Managed CSI acknowledgement conflicts.',
        });
        return;
      }
      handleManagedRuntimeJsonError(error, req, res, next);
    },
  );
}

// 【補足】drain ルートを登録する。operation が 'seal' なら executor.sealAdmission() で新規ツール実行の
// 受付を止め、どちらの操作でも executor.getDrainObservation() の観測結果（実行中の件数など）を
// コンテキスト・ストレージ・Pod 情報と一緒に返す。要求不一致や退役 ID の衝突は 409 等に変換する。
export function registerManagedCsiDrainRoute(
  app: Application,
  boot: ManagedCsiBoot,
  executor: ManagedToolExecutor,
): void {
  const pod = {
    uid: process.env['QWEN_POD_UID'],
    namespace: process.env['QWEN_POD_NAMESPACE'],
    nodeName: process.env['QWEN_NODE_NAME'],
  };
  validateManagedCsiPodIdentity(pod, boot.storage.namespace);
  app.post(
    MANAGED_CSI_DRAIN_PATH,
    managedRuntimeNoStore,
    authorizeManagedRuntime(boot.context),
    managedRuntimeJsonBody(16 * 1024),
    (req: Request, res: Response) => {
      try {
        const request = parseManagedCsiDrainRequest(req.body, boot, pod);
        if (request.operation === 'seal')
          executor.sealAdmission(request.retirementId);
        res.json({
          protocolVersion: 1,
          managedCsi: MANAGED_CSI_PROTOCOL,
          retirementId: request.retirementId,
          context: createManagedContextAttestationResponse(boot.context),
          storage: boot.storage,
          pod,
          ...executor.getDrainObservation(request.retirementId),
        });
      } catch (error) {
        if (
          !(error instanceof ManagedCsiDrainRequestError) &&
          !(error instanceof ManagedToolConflictError)
        )
          throw error;
        res
          .status(
            error instanceof ManagedCsiDrainRequestError ? error.status : 409,
          )
          .json({
            code: 'managed_csi_drain_conflict',
            error: 'Managed CSI drain request conflicts.',
          });
      }
    },
    handleManagedRuntimeJsonError,
  );
}

// 【補足】attest ルートを登録する。要求の身元が boot と一致しなければ 409 identity_conflict。
// 一致すれば mount.observe() でマウントを再検証し、応答を組み立てて自己検証
// （validateManagedCsiAttestationResponse）してから返す。マウント不調なら 409 mount_unavailable。
export function registerManagedCsiAttestationRoute(
  app: Application,
  boot: ManagedCsiBoot,
  mount: ManagedCsiMount,
): void {
  const pod = {
    uid: process.env['QWEN_POD_UID'],
    namespace: process.env['QWEN_POD_NAMESPACE'],
    nodeName: process.env['QWEN_NODE_NAME'],
  };
  validateManagedCsiPodIdentity(pod, boot.storage.namespace);
  app.post(
    MANAGED_CSI_ATTEST_PATH,
    managedRuntimeNoStore,
    authorizeManagedRuntime(boot.context),
    managedRuntimeJsonBody(16 * 1024),
    async (req: Request, res: Response) => {
      try {
        validateManagedCsiAttestationRequest(req.body, boot);
      } catch {
        res.status(409).json({
          code: 'managed_csi_identity_conflict',
          error: 'Managed CSI identity conflicts.',
        });
        return;
      }
      try {
        const observation = await mount.observe();
        if (!mount.isAvailable) throw new Error();
        const response = {
          protocolVersion: 1,
          managedCsi: MANAGED_CSI_PROTOCOL,
          context: createManagedContextAttestationResponse(boot.context),
          storage: boot.storage,
          pod,
          mount: observation,
        };
        validateManagedCsiAttestationResponse(response, boot, pod);
        res.status(200).json(response);
      } catch {
        res.status(409).json({
          code: 'managed_csi_mount_unavailable',
          error: 'Managed CSI mount is unavailable.',
        });
      }
    },
    handleManagedRuntimeJsonError,
  );
}
