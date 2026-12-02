/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime（Kubernetes 上で動くマネージド実行環境）において、
// CSI（Container Storage Interface）でマウントされたディスク上のファイルを扱う「CSI ファイルワーカー」
// の HTTP サーバーを起動する。コントロールプレーン（ゲートウェイ側）から認証付き POST を受け、
//   - context-attest / attest: ワーカーの身元・マウント状態の証明（attestation）
//   - context: セッションのコンテキスト（作業ディレクトリ設定など）のインストール
//   - history: ファイル編集履歴（スナップショット/バックアップ）の bind / prepare / snapshot
//   - execute: read_file / write_file / edit ツールの実行
//   - finalize / drain: ワーカー退役（retirement）時の凍結・後片付け
// を処理する。呼び出し元は managed-runtime-attestation-worker.ts（boot 文書の種別が CSI ファイル
// の場合に startManagedCsiFileWorker() を呼ぶ）。マウント検証は managed-csi-mount.ts、
// 保存済み状態の読み戻しは managed-csi-native-readback.ts、ファイル操作の合成は
// managed-csi-file-composer.ts が担当する。
// 全体方針として「少しでも想定外なら throw → 409 で拒否」というフェイルクローズド設計になっている。

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type Request, type Response } from 'express';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeNoStore,
  nameManagedRuntimeIncarnation,
  ownedManagedRuntimeRouteGate,
  MANAGED_RUNTIME_TOOL_RESULT_BODY_LIMIT_BYTES,
} from './managed-runtime-attestation-contract.js';
import {
  checkManagedContextAttestation,
  createManagedContextAttestationResponse,
  ManagedContextInstallations,
} from './managed-context-envelope.js';
import {
  MANAGED_CSI_FILE_PREFIX,
  MANAGED_CSI_FILE_PROTOCOL,
  MANAGED_CSI_FILE_ROUTES,
  createManagedCsiFileReady,
  parseManagedCsiFileJson,
  parseManagedCsiFileBoot,
  readManagedCsiFileContext,
  readManagedCsiFileDrain,
  validateManagedCsiFileAttestationRequest,
  validateManagedCsiFileAttestationResponse,
  wrapManagedCsiFileContext,
  type ManagedCsiFileBoot,
  type ManagedCsiFileReady,
} from './managed-csi-file-envelope.js';
import {
  validateManagedCsiPodIdentity,
  type ManagedCsiMountReceipt,
} from './managed-csi-envelope.js';
import { ManagedCsiMount } from './managed-csi-mount.js';
import { composeManagedCsiFiles } from './managed-csi-file-composer.js';
import {
  readCsiNativeRequest,
  readCurrentCsiNative,
} from './managed-csi-native-readback.js';
import { ManagedToolExecutor } from './managed-runtime-tool-executor.js';
import {
  CSI_FILE_HISTORY_PATH,
  readCsiFileHistoryEnvelope,
  readCsiFileHistoryObservation,
  readCsiPreparationEvidence,
  type CsiFileHistoryObservation,
} from './managed-csi-file-history-protocol.js';
import {
  CSI_FILE_FINALIZE_PATH,
  CSI_FILE_FINALIZE_LIMIT,
  readCsiFileFinalizeRequest,
  requireSavedCsiApplicationCut,
} from './managed-csi-file-finalize-protocol.js';

// 【補足】起動済みワーカーのハンドル。ready は待受ポート等を含む「準備完了」文書で、
// 呼び出し元がコントロールプレーンへ報告する。close() でサーバー停止とリソース解放を行う。
export interface ManagedCsiFileWorkerHandle {
  readonly ready: ManagedCsiFileReady;
  close(): Promise<void>;
}

// 【補足】このワーカーが受け入れるコンテキスト設定の識別子（ツール集合とポリシーのバージョン文字列の
// SHA-256）。/context で渡された binding.contextConfigRef がこれと一致しなければ拒否する。
// '\0' は 2 つの文字列の区切りで、連結の曖昧さ（"ab"+"c" と "a"+"bc"）を防ぐ。
const CONFIG = `sha256:${createHash('sha256')
  .update('csi-files-retirement-tools/1\0csi-files-retirement-policy/1')
  .digest('hex')}`;

// 【補足】履歴レスポンスが 64KiB 上限に収まらないことを表す専用エラー。
// catch 側で instanceof 判定し、エラーコード managed_csi_history_capacity_exceeded に変換する。
class HistoryCapacityError extends Error {}

// 【補足】history の prepare を実行する「前」に、実行後のレスポンスが 64KiB 以内に収まるかを
// 最悪ケースで見積もる関数。現在の観測結果 before を structuredClone（深いコピー）し、
//   1. 新しい promptId ならスナップショットを 1 件追加（上限 100 件を超えるなら即 false）
//   2. 追跡対象ファイルそれぞれに、最大長のバックアップ名・最大値の inode/サイズ等を詰めたエントリを追加
//   3. JSON 化したバイト長 + 余裕 1024 バイトが 64KiB 以下かを判定
// する。実際に書き込んでから溢れると巻き戻しが難しいため、事前に保守的に判定している。
function historyFits(
  request: Record<string, unknown>,
  before: CsiFileHistoryObservation,
  promptId: string,
  paths: string[],
): boolean {
  const projected = structuredClone(before);
  const snapshots = projected.state.snapshots;
  const newPrompt = snapshots.at(-1)?.promptId !== promptId;
  if (newPrompt && snapshots.length >= 100) return false;
  const tracked = new Set([
    ...Object.keys(projected.state.files),
    ...snapshots.flatMap((snapshot) =>
      Object.keys(snapshot.trackedFileBackups),
    ),
    ...paths,
  ]);
  if (newPrompt)
    snapshots.push({
      promptId,
      timestamp: '9999-12-31T23:59:59.999Z',
      trackedFileBackups: {},
    });
  const snapshot = snapshots.at(-1)!;
  snapshot.trackedFileBackups = Object.assign(
    Object.create(null),
    snapshot.trackedFileBackups,
  );
  projected.state.files = Object.assign(
    Object.create(null),
    projected.state.files,
  );
  for (const file of tracked) {
    if (newPrompt || !Object.hasOwn(snapshot.trackedFileBackups, file)) {
      // Reserve the largest wire shapes before allocating any retained preimage.
      // 保持するプリイメージ（変更前の内容）を確保する前に、通信上で最大となる形のエントリ分を予約しておく。
      const name = `${'f'.repeat(36)}@v${Number.MAX_SAFE_INTEGER}`;
      snapshot.trackedFileBackups[file] = {
        backupFileName: name,
        version: Number.MAX_SAFE_INTEGER - 1,
        backupTime: '9999-12-31T23:59:59.999Z',
      };
      projected.retainedBackups.push({
        name,
        device: projected.backupDirectory.volumeDevice,
        inode: '18446744073709551615',
        byteLength: Number.MAX_SAFE_INTEGER - 1,
        digest: 'f'.repeat(64),
        mode: 0o7777,
      });
    }
    projected.state.files[file] = {
      digest: `sha256:${'f'.repeat(64)}`,
      mode: 0o7777,
    };
  }
  return (
    Buffer.byteLength(JSON.stringify({ ...request, observation: projected })) +
      1024 <=
    64 * 1024
  );
}

// 【補足】CSI ファイルワーカーを起動するエントリポイント。
// 引数 bootDocument はコントロールプレーンから渡される起動文書（セッション ID・プロファイル・
// ストレージ情報・マウントルート等）。戻り値は ready 文書と close() を持つハンドル。
// 呼び出し元: managed-runtime-attestation-worker.ts。boot.version（5/6 など）によって
// 有効になるルートが変わる（5 以上で history/execute、6 で finalize）。
export async function startManagedCsiFileWorker(
  bootDocument: ManagedCsiFileBoot,
): Promise<ManagedCsiFileWorkerHandle> {
  const boot = parseManagedCsiFileBoot(bootDocument);
  // 【補足】Pod の身元を環境変数から読む（【推測】Kubernetes の Downward API で注入される）。
  // boot 文書の namespace と一致するか検証してから freeze（不変化）する。
  const pod = {
    uid: process.env['QWEN_POD_UID'],
    namespace: process.env['QWEN_POD_NAMESPACE'],
    nodeName: process.env['QWEN_NODE_NAME'],
  };
  validateManagedCsiPodIdentity(pod, boot.storage.namespace);
  Object.freeze(pod);
  const mount = new ManagedCsiMount(
    boot.context.mountRoot,
    boot.storage.diskSerial,
  );
  const installations = new ManagedContextInstallations(boot.context);
  // 【補足】以下はワーカー全体の可変状態（クロージャ変数）。主なもの:
  // - closed: close() 済み。以降の要求はすべて拒否。
  // - originalMount: 起動時に観測したマウント情報。finalize の検証に使う。
  // - retirementId: 退役（drain/finalize）開始後に設定され、新規作業の受付を止める。
  // - operationFailed: track() 管理下の非同期処理が 1 つでも失敗したら true（finalize 不可になる）。
  // - preCut / finalization: finalize の observe / 確定処理の Promise をキャッシュし、同一要求の
  //   再送（リトライ）に同じ結果を返す（冪等化）。
  // - composition: ファイルツール群と履歴管理をまとめたもの（bind 時に生成）。
  // - binding / bindIdentity: bind 処理の Promise と、その時点のインストール済みコンテキストの指紋。
  // - historyFailed: 履歴 prepare の途中失敗で状態が不整合になった印。以後は退役が必要。
  // - preparingHistory / activeExecutions: prepare とツール実行を同時に走らせないための排他フラグ。
  // - observationTail: 履歴観測処理を直列化するための Promise チェーンの末尾。
  let closed = false;
  let originalMount: ManagedCsiMountReceipt | undefined;
  let retirementId: string | undefined;
  let operationFailed = false;
  type FinalizeRequest = ReturnType<typeof readCsiFileFinalizeRequest>;
  let preCut: { request: FinalizeRequest; result: Promise<Buffer> } | undefined;
  let finalization:
    | { request: FinalizeRequest; result: Promise<Buffer> }
    | undefined;
  let composition:
    | Awaited<ReturnType<typeof composeManagedCsiFiles>>
    | undefined;
  let binding: Promise<CsiFileHistoryObservation> | undefined;
  let bindIdentity: string | undefined;
  let historyFailed = false;
  let preparingHistory = false;
  let activeExecutions = 0;
  let observationTail: Promise<unknown> = Promise.resolve();
  const preparations = new Map<
    string,
    {
      reference: unknown;
      observation: Promise<CsiFileHistoryObservation>;
    }
  >();
  const operations = new Set<Promise<unknown>>();
  // 【補足】実行中の非同期処理を operations に登録し、完了時に削除するヘルパー。
  // 失敗した場合は operationFailed を立てる。close() や finalize はこの集合が空になるのを待つ。
  // `<T>(...)` はアロー関数のジェネリクス（Java のジェネリックメソッドに相当）。
  const track = <T>(operation: Promise<T>): Promise<T> => {
    operations.add(operation);
    void operation.then(
      () => operations.delete(operation),
      () => {
        operationFailed = true;
        operations.delete(operation);
      },
    );
    return operation;
  };
  // 【補足】新しい作業（コンテキスト導入・ツール実行など）を受け付けてよい状態かの判定。
  // 非同期処理の各 await の後で何度も再確認しているのは、待機中に close/退役が起きうるため。
  const canInstall = () =>
    !closed &&
    !historyFailed &&
    retirementId === undefined &&
    mount.isAvailable;
  // 【補足】ツール実行器。ツール集合の解決関数を渡し、受付可能かつ同一セッションのときだけ
  // composition のツールを返す（それ以外は undefined = 実行不可）。
  const executor = new ManagedToolExecutor(async (reference) =>
    canInstall() && reference.sessionId === boot.identity.sessionId
      ? composition?.tools
      : undefined,
  );
  const failHistory = () => {
    historyFailed = true;
    void executor.close().catch(() => {});
  };
  const app = express();
  app.disable('x-powered-by');
  const refuse = (res: Response, code = 'managed_csi_identity_conflict') =>
    res.status(409).json({
      code,
      error: 'Managed CSI file context is unavailable or conflicts.',
    });
  // 【補足】全ルート共通のミドルウェア: キャッシュ禁止ヘッダー、認証（authorizeManagedRuntime）、
  // インカネーション名の付与、JSON パース（圧縮不可・16KiB 上限・厳格モード）。
  // verify で独自パーサーによる追加検証を行い、失敗時は SyntaxError を投げて
  // handleManagedRuntimeJsonError に処理させる。
  const middleware = [
    managedRuntimeNoStore,
    authorizeManagedRuntime(boot.context),
    nameManagedRuntimeIncarnation(boot.context),
    express.json({
      inflate: false,
      limit: 16 * 1024,
      strict: true,
      type: 'application/json',
      verify: (_req, _res, bytes) => {
        try {
          parseManagedCsiFileJson(bytes, 16 * 1024);
        } catch {
          throw new SyntaxError('Invalid CSI file request.');
        }
      },
    }),
  ];
  // 【補足】context-attest: 指定コンテキストがこのワーカーのものと一致するか検証し、
  // マウントを再観測できたら証明レスポンスを返す。
  app.post(
    `${MANAGED_CSI_FILE_PREFIX}/context-attest`,
    ...middleware,
    async (req: Request, res: Response) => {
      try {
        if (closed || (boot.version === 6 && retirementId !== undefined))
          throw new Error();
        const outcome = checkManagedContextAttestation(
          readManagedCsiFileContext(req.body, boot),
          boot.context,
        );
        if (outcome.status !== 200) {
          res.status(outcome.status).json({
            code: outcome.code,
            error: 'Managed CSI file identity conflicts.',
          });
          return;
        }
        await track(mount.observe());
        if (closed || !mount.isAvailable) throw new Error();
        res.json(wrapManagedCsiFileContext(boot, outcome.body));
      } catch {
        refuse(res);
      }
    },
    handleManagedRuntimeJsonError,
  );
  // 【補足】context: セッションコンテキストのインストール。sessionId・cwdRelative（'.' 固定）・
  // contextConfigRef（CONFIG と一致）を手書きの型ガードで検証する。version 5/6 では
  // 後続の native リクエスト形式として妥当かも readCsiNativeRequest でダミー ID を使って事前検証する。
  app.post(
    `${MANAGED_CSI_FILE_PREFIX}/context`,
    ...middleware,
    async (req: Request, res: Response) => {
      try {
        const context = readManagedCsiFileContext(req.body, boot);
        if (
          !context ||
          typeof context !== 'object' ||
          !('sessionId' in context) ||
          context.sessionId !== boot.identity.sessionId ||
          !('binding' in context) ||
          !context.binding ||
          typeof context.binding !== 'object' ||
          !('cwdRelative' in context.binding) ||
          context.binding.cwdRelative !== '.' ||
          !('contextConfigRef' in context.binding) ||
          context.binding.contextConfigRef !== CONFIG
        )
          throw new Error();
        if (boot.version === 5 || boot.version === 6)
          readCsiNativeRequest({
            protocolVersion: 1,
            requestId: '00000000-0000-4000-8000-000000000000',
            action: 'bind',
            identity: boot.identity,
            context: createManagedContextAttestationResponse(boot.context),
            installedContext: context,
            subject: null,
          });
        if (!canInstall()) {
          refuse(res, 'managed_context_unavailable');
          return;
        }
        const outcome = await installations.install(
          context,
          async () => {
            try {
              await mount.observe();
              return canInstall();
            } catch {
              return false;
            }
          },
          canInstall,
        );
        if (!canInstall()) {
          refuse(res, 'managed_context_unavailable');
          return;
        }
        if (outcome.status !== 200) {
          res.status(outcome.status).json({
            code: outcome.code,
            error: 'Managed CSI file context conflicts.',
          });
          return;
        }
        res.json(wrapManagedCsiFileContext(boot, outcome.body));
      } catch {
        refuse(res);
      }
    },
    handleManagedRuntimeJsonError,
  );
  // 【補足】attest: ワーカー身元・コンテキスト・ストレージ・Pod・マウント観測結果をまとめた
  // 証明レスポンスを生成し、自己検証してから返す。
  app.post(
    `${MANAGED_CSI_FILE_PREFIX}/attest`,
    ...middleware,
    async (req: Request, res: Response) => {
      try {
        if (closed || (boot.version === 6 && retirementId !== undefined))
          throw new Error();
        validateManagedCsiFileAttestationRequest(req.body, boot);
        const observation = await track(mount.observe());
        if (closed || !mount.isAvailable) throw new Error();
        const response = {
          protocolVersion: 2,
          managedCsi: MANAGED_CSI_FILE_PROTOCOL,
          identity: boot.identity,
          context: createManagedContextAttestationResponse(boot.context),
          storage: boot.storage,
          pod,
          mount: observation,
        };
        validateManagedCsiFileAttestationResponse(response, boot, pod);
        res.json(response);
      } catch {
        refuse(res);
      }
    },
    handleManagedRuntimeJsonError,
  );
  // 【補足】history: ファイル編集履歴の操作（version 5/6 のみ）。action は 3 種類:
  // - bind: 最初の 1 回だけ composition を生成し、履歴が空であることを確認する。
  // - prepare: 書き込み系ツール実行前に、対象ファイルの変更前バックアップを取る。
  //   同じ resourceId の再送には保存済みの Promise を返す（冪等）。途中で失敗し状態が
  //   変わってしまった場合は failHistory() で以後の受付を止める。
  // - snapshot（else 節）: 現在の履歴状態を観測して返すだけ。
  // prepare と snapshot は observationTail で直列化される。
  app.post(
    CSI_FILE_HISTORY_PATH,
    ...middleware,
    async (req: Request, res: Response) => {
      try {
        if (
          (boot.version !== 5 && boot.version !== 6) ||
          closed ||
          (boot.version === 6 && retirementId !== undefined)
        )
          throw new Error();
        if (historyFailed) {
          refuse(res, 'managed_csi_history_retirement_required');
          return;
        }
        const installed = installations.installation(boot.identity.sessionId);
        if (!installed) throw new Error();
        const operation = readCsiFileHistoryEnvelope(req.body, boot, installed);
        const fingerprint = JSON.stringify(installed);
        let observation: CsiFileHistoryObservation;
        if (operation.action === 'prepare') {
          if (!canInstall() || !binding || fingerprint !== bindIdentity)
            throw new Error();
          const originalBinding = binding;
          const ref = operation.preparationRef;
          let prepared = preparations.get(ref.resourceId);
          if (prepared && !isDeepStrictEqual(prepared.reference, ref))
            throw new Error();
          if (!prepared) {
            let beforePreparation: CsiFileHistoryObservation | undefined;
            const pending = track(
              observationTail
                .catch(() => undefined)
                .then(async () => {
                  preparingHistory = true;
                  await originalBinding;
                  if (!canInstall() || !composition || activeExecutions)
                    throw new Error();
                  const current = readCsiPreparationEvidence(
                    await readCurrentCsiNative(boot, installed, 'prepare', ref),
                  );
                  if (!canInstall()) throw new Error();
                  const before = await composition.observe();
                  if (
                    !isDeepStrictEqual(
                      current.observation,
                      readCsiFileHistoryObservation(
                        { state: before.history, ...before.storage },
                        boot.identity.sessionId,
                      ),
                    ) ||
                    !canInstall()
                  )
                    throw new Error();
                  if (
                    !historyFits(
                      req.body,
                      current.observation,
                      current.preparation.promptId,
                      current.preparation.paths,
                    )
                  )
                    throw new HistoryCapacityError();
                  beforePreparation = current.observation;
                  await composition.history.prepare(
                    current.preparation.promptId,
                    current.preparation.paths,
                  );
                  const after = await composition.observe();
                  return readCsiFileHistoryObservation(
                    { state: after.history, ...after.storage },
                    boot.identity.sessionId,
                  );
                })
                .catch(async (error: unknown) => {
                  if (beforePreparation) {
                    try {
                      const after = await composition!.observe();
                      if (
                        !isDeepStrictEqual(
                          beforePreparation,
                          readCsiFileHistoryObservation(
                            { state: after.history, ...after.storage },
                            boot.identity.sessionId,
                          ),
                        )
                      )
                        failHistory();
                    } catch {
                      failHistory();
                    }
                  }
                  if (!historyFailed) preparations.delete(ref.resourceId);
                  throw error;
                })
                .finally(() => {
                  preparingHistory = false;
                }),
            );
            prepared = {
              reference: structuredClone(ref),
              observation: pending,
            };
            preparations.set(ref.resourceId, prepared);
            observationTail = pending;
          }
          observation = await prepared.observation;
        } else if (operation.action === 'bind') {
          if (!canInstall()) throw new Error();
          if (binding && fingerprint !== bindIdentity) throw new Error();
          if (!binding) {
            bindIdentity = fingerprint;
            binding = track(
              Promise.resolve()
                .then(async () => {
                  await readCurrentCsiNative(boot, installed, 'bind', null);
                  if (!canInstall()) throw new Error();
                  composition = await composeManagedCsiFiles({
                    mount,
                    ownerSessionId: boot.identity.sessionId,
                    runtimeSessionId: boot.identity.sessionId,
                    profile: boot.identity.profile,
                    capabilityDigest: boot.identity.capabilityDigest,
                  });
                  if (!canInstall()) throw new Error();
                  const observed = await composition.observe();
                  const result = readCsiFileHistoryObservation(
                    { state: observed.history, ...observed.storage },
                    boot.identity.sessionId,
                  );
                  if (
                    result.state.snapshots.length ||
                    Object.keys(result.state.files).length ||
                    result.retainedBackups.length
                  )
                    throw new Error();
                  return result;
                })
                .catch((error: unknown) => {
                  if (!composition && canInstall()) {
                    binding = undefined;
                    bindIdentity = undefined;
                  }
                  throw error;
                }),
            );
          }
          observation = await binding;
        } else {
          if (!binding || fingerprint !== bindIdentity) throw new Error();
          const originalBinding = binding;
          const pending = track(
            observationTail
              .catch(() => undefined)
              .then(async () => {
                await originalBinding;
                if (closed || historyFailed || !composition) throw new Error();
                const observed = await composition.observe();
                return readCsiFileHistoryObservation(
                  { state: observed.history, ...observed.storage },
                  boot.identity.sessionId,
                );
              }),
          );
          observationTail = pending;
          observation = await pending;
        }
        if (
          closed ||
          historyFailed ||
          (operation.action !== 'snapshot' && !canInstall())
        )
          throw new Error();
        const response = {
          ...(req.body as Record<string, unknown>),
          observation,
        };
        if (Buffer.byteLength(JSON.stringify(response)) > 64 * 1024) {
          if (operation.action === 'prepare') failHistory();
          throw new HistoryCapacityError();
        }
        res.json(response);
      } catch (error) {
        refuse(
          res,
          historyFailed
            ? 'managed_csi_history_retirement_required'
            : error instanceof HistoryCapacityError
              ? 'managed_csi_history_capacity_exceeded'
              : 'managed_csi_history_unavailable',
        );
      }
    },
    handleManagedRuntimeJsonError,
  );
  // 【補足】execute: ツール実行（version 5/6 のみ）。手順:
  //   1. リクエストと bind 状態・コンテキストの一致を検証（prepare 実行中は拒否）
  //   2. readCurrentCsiNative でコントロールプレーンに保存済みの実行参照（evidence）を読み戻す
  //   3. 入力リソースから payload を取り出し、ツール名（read_file/write_file/edit のみ）と
  //      引数ダイジェスト（SHA-256）を照合
  //   4. 書き込み系は prepared（履歴準備済み）の証拠が必須で、prepare 時の観測結果と一致を確認。
  //      preparedRef が null で許されるのは read_file だけ
  //   5. activeExecutions をカウントしながら executor.execute() で実ツールを実行
  // 要求本文を信用せず、保存済みの正本（native）と照合することで改ざん・取り違えを防いでいる。
  app.post(
    `${MANAGED_CSI_FILE_PREFIX}/execute`,
    ...middleware,
    async (req: Request, res: Response) => {
      try {
        if (historyFailed) {
          refuse(res, 'managed_csi_history_retirement_required');
          return;
        }
        const request = readCsiNativeRequest(req.body);
        const installed = installations.installation(boot.identity.sessionId);
        if (
          (boot.version !== 5 && boot.version !== 6) ||
          request.action !== 'execute' ||
          typeof request.subject !== 'string' ||
          !installed ||
          !binding ||
          bindIdentity !== JSON.stringify(installed) ||
          !isDeepStrictEqual(request.identity, boot.identity) ||
          !isDeepStrictEqual(
            request.context,
            createManagedContextAttestationResponse(boot.context),
          ) ||
          !isDeepStrictEqual(request.installedContext, installed) ||
          preparingHistory ||
          !canInstall()
        )
          throw new Error();
        const originalBinding = binding;
        const result = await track(
          Promise.resolve().then(async () => {
            await originalBinding;
            if (!canInstall() || !composition) throw new Error();
            const current = await readCurrentCsiNative(
              boot,
              installed,
              'execute',
              request.subject,
            );
            if (!canInstall()) throw new Error();
            const evidence = current.evidence;
            const reference = evidence['executionReference'] as Record<
              string,
              unknown
            >;
            const inputRef = reference['inputRef'] as { resourceId: string };
            const input = (
              evidence['resources'] as Array<{
                reference: { resourceId: string };
                bytesBase64: string;
              }>
            ).find(
              (resource) =>
                resource.reference.resourceId === inputRef.resourceId,
            );
            if (!input) throw new Error();
            const wrapper = parseManagedCsiFileJson(
              Buffer.from(input.bytesBase64, 'base64'),
              64 * 1024,
            ) as Record<string, unknown>;
            const payloadJson = wrapper['payloadJson'];
            if (typeof payloadJson !== 'string') throw new Error();
            const payload = parseManagedCsiFileJson(
              Buffer.from(payloadJson),
              64 * 1024,
            ) as Record<string, unknown>;
            const toolName = payload['toolName'];
            if (
              !['read_file', 'write_file', 'edit'].includes(String(toolName)) ||
              reference['argsDigest'] !==
                `sha256:${createHash('sha256').update(payloadJson).digest('hex')}` ||
              !canInstall()
            )
              throw new Error();
            const preparedRef = evidence['preparedRef'] as {
              resourceId: string;
            } | null;
            if (preparedRef !== null) {
              const preparedResource = (
                evidence['resources'] as Array<{
                  reference: { resourceId: string };
                  bytesBase64: string;
                }>
              ).find(
                (resource) =>
                  resource.reference.resourceId === preparedRef.resourceId,
              );
              if (!preparedResource) throw new Error();
              const preparedBody = parseManagedCsiFileJson(
                Buffer.from(preparedResource.bytesBase64, 'base64'),
                64 * 1024,
              ) as Record<string, unknown>;
              const preparation = preparedBody['preparation'] as Record<
                string,
                unknown
              >;
              const intentRef = preparation['intentRef'] as {
                resourceId: string;
              };
              const saved = preparations.get(intentRef.resourceId);
              const invocation = (
                preparation['invocations'] as Array<Record<string, unknown>>
              ).find((item) => item['executionCallId'] === request.subject);
              if (
                preparedBody['schemaVersion'] !== 2 ||
                preparedBody['profile'] !== boot.identity.profile ||
                preparedBody['runtimeSessionId'] !== boot.identity.sessionId ||
                preparation['stage'] !== 'prepared' ||
                preparation['promptId'] !== reference['promptId'] ||
                preparation['batchId'] !== reference['batchId'] ||
                !saved ||
                !invocation ||
                invocation['toolName'] !== toolName ||
                invocation['requestDigest'] !== reference['argsDigest'] ||
                [
                  'callId',
                  'functionCallId',
                  'partIndex',
                  'ordinal',
                  'inputRef',
                  'toolDefinitionRef',
                ].some(
                  (field) =>
                    !isDeepStrictEqual(invocation[field], reference[field]),
                ) ||
                !isDeepStrictEqual(saved.reference, intentRef) ||
                !isDeepStrictEqual(
                  await saved.observation,
                  readCsiFileHistoryObservation(
                    {
                      state: preparedBody['state'],
                      backupDirectory: preparedBody['backupDirectory'],
                      retainedBackups: preparedBody['retainedBackups'],
                    },
                    boot.identity.sessionId,
                  ),
                ) ||
                !canInstall()
              )
                throw new Error();
            } else if (toolName !== 'read_file') {
              throw new Error();
            }
            if (preparingHistory) throw new Error();
            activeExecutions++;
            try {
              return await executor.execute(
                {
                  sessionId: reference['sessionId'] as string,
                  promptId: reference['promptId'] as string,
                  callId: reference['callId'] as string,
                  argsDigest: reference['argsDigest'] as string,
                },
                toolName as string,
                payload['input'] as Record<string, unknown>,
              );
            } finally {
              activeExecutions--;
            }
          }),
        );
        const response = { ...request, state: 'settled', result };
        if (
          closed ||
          Buffer.byteLength(JSON.stringify(response)) >
            MANAGED_RUNTIME_TOOL_RESULT_BODY_LIMIT_BYTES + 16 * 1024
        )
          throw new Error();
        res.json(response);
      } catch {
        refuse(res, 'managed_csi_execution_unavailable');
      }
    },
    handleManagedRuntimeJsonError,
  );
  // 【補足】finalize: ワーカー退役の 2 段階処理（version 6 のみ）。
  // - operation 'observe'（pre-cut）: 受付を封鎖（sealAdmission）し、実行中の全作業の完了を待ってから、
  //   実行状態・準備済み履歴・ファイル状態の在庫（inventory）を FROZEN_CANDIDATE として返す。
  // - それ以外（確定）: コントロールプレーン側で pre-cut 結果のハッシュが保存済み（application cut）で
  //   あることを確認し、在庫が凍結時から変わっていないことを再確認してからファイル/FD を閉じ、
  //   クリーンアップ結果を DRAINED として返す。
  // どちらも結果 Promise をキャッシュするので、同一要求の再送には同じバイト列を返す。
  app.post(
    CSI_FILE_FINALIZE_PATH,
    ...middleware,
    async (req: Request, res: Response) => {
      try {
        const installed = installations.installation(boot.identity.sessionId);
        if (
          boot.version !== 6 ||
          !installed ||
          !binding ||
          !originalMount ||
          closed ||
          bindIdentity !== JSON.stringify(installed)
        )
          throw new Error();
        const request = readCsiFileFinalizeRequest(
          req.body,
          boot,
          installed,
          pod,
          originalMount,
        );
        if (retirementId !== undefined && retirementId !== request.retirementId)
          throw new Error();
        if (request.operation === 'observe') {
          if (preCut && !isDeepStrictEqual(preCut.request, request))
            throw new Error();
          if (!preCut) {
            retirementId = request.retirementId;
            executor.sealAdmission(request.retirementId);
            const originalBinding = binding;
            const result = (async () => {
              const joined = await Promise.allSettled([
                originalBinding,
                observationTail,
                ...operations,
                ...[...preparations.values()].map(
                  (prepared) => prepared.observation,
                ),
              ]);
              if (
                operationFailed ||
                joined.some((item) => item.status === 'rejected') ||
                closed ||
                !composition
              )
                throw new Error('Original CSI work did not join successfully.');
              const execution = await executor.csiRetirementInventory(
                request.retirementId,
                boot.identity.sessionId,
              );
              if (
                execution.workState !== 'QUIESCENT' ||
                execution.pendingStarts ||
                execution.pendingInvocations
              )
                throw new Error('Original CSI execution is not quiescent.');
              const files = await composition.retirementInventory();
              const prepared = [];
              for (const [resourceId, item] of [...preparations.entries()].sort(
                ([a], [b]) => a.localeCompare(b),
              ))
                prepared.push({
                  resourceId,
                  reference: structuredClone(item.reference),
                  observation: await item.observation,
                });
              if (operations.size || operationFailed || closed)
                throw new Error();
              const bytes = Buffer.from(
                JSON.stringify({
                  ...request,
                  state: 'FROZEN_CANDIDATE',
                  execution,
                  preparations: prepared,
                  files,
                }),
              );
              if (bytes.length > CSI_FILE_FINALIZE_LIMIT) throw new Error();
              return bytes;
            })();
            preCut = { request, result };
          }
          res.type('application/json').send(await preCut.result);
          return;
        }
        if (
          !preCut ||
          preCut.request.retirementId !== request.retirementId ||
          preCut.request.preparedCommitSha256 !== request.preparedCommitSha256
        )
          throw new Error();
        if (finalization && !isDeepStrictEqual(finalization.request, request))
          throw new Error();
        if (!finalization) {
          const candidate = preCut;
          const result = (async () => {
            const observation = await candidate.result;
            if (!composition || operations.size || operationFailed || closed)
              throw new Error();
            const preCutObservationSha256 = createHash('sha256')
              .update(observation)
              .digest('hex');
            await requireSavedCsiApplicationCut(
              boot,
              request,
              preCutObservationSha256,
            );
            const frozen = JSON.parse(observation.toString('utf8')) as {
              execution: unknown;
              files: unknown;
            };
            const execution = await executor.csiRetirementInventory(
              request.retirementId,
              boot.identity.sessionId,
            );
            const files = await composition.retirementInventory();
            if (
              !isDeepStrictEqual(execution, frozen.execution) ||
              !isDeepStrictEqual(files, frozen.files) ||
              operations.size ||
              operationFailed ||
              closed
            )
              throw new Error('Original CSI inventory changed after freezing.');
            await executor.closeCsiFiles(
              request.retirementId,
              boot.identity.sessionId,
            );
            await composition.close();
            const cleanup = await composition.retirementCloseInspection();
            if (
              !cleanup.compositionClosed ||
              !cleanup.backend.closed ||
              cleanup.backend.blocked ||
              cleanup.backend.pendingOperations ||
              cleanup.backend.openDescriptors.length ||
              !cleanup.mount.admissionClosed ||
              cleanup.mount.pendingOperations ||
              cleanup.mount.closeFailed ||
              !cleanup.mount.root.admissionClosed ||
              cleanup.mount.root.pendingOperations ||
              cleanup.mount.root.fd !== null
            )
              throw new Error('Original CSI file descriptors did not close.');
            const bytes = Buffer.from(
              JSON.stringify({
                ...request,
                state: 'DRAINED',
                preCutObservationSha256,
                cleanup,
              }),
            );
            if (bytes.length > CSI_FILE_FINALIZE_LIMIT) throw new Error();
            return bytes;
          })();
          finalization = { request, result };
        }
        res.type('application/json').send(await finalization.result);
      } catch {
        refuse(res, 'managed_csi_finalize_unavailable');
      }
    },
    handleManagedRuntimeJsonError,
  );
  // 【補足】drain: 退役手続き（finalize とは別系統。【推測】finalize 導入前からある旧来の経路）。'seal' で受付封鎖、'status' で状態照会。実行中の作業を
  // 待ってから DRAINING/BLOCKED 状態とブロッカー一覧を返す（このワーカーでは常に BLOCKED 扱い）。
  // `??=` は左辺が null/undefined のときだけ代入する演算子。
  app.post(
    `${MANAGED_CSI_FILE_PREFIX}/drain`,
    ...middleware,
    async (req: Request, res: Response) => {
      try {
        const request = readManagedCsiFileDrain(req.body, boot, pod);
        if (
          closed ||
          (retirementId !== undefined &&
            retirementId !== request.retirementId) ||
          (request.operation === 'status' && retirementId === undefined)
        )
          throw new Error();
        if (request.operation === 'seal') {
          retirementId ??= request.retirementId;
          executor.sealAdmission(request.retirementId);
        }
        await Promise.allSettled([...operations]);
        res.json({
          protocolVersion: 2,
          managedCsi: MANAGED_CSI_FILE_PROTOCOL,
          identity: boot.identity,
          retirementId: request.retirementId,
          context: createManagedContextAttestationResponse(boot.context),
          storage: boot.storage,
          pod,
          state: 'DRAINING',
          workState: 'BLOCKED',
          pendingStarts: 0,
          pendingInvocations: 0,
          blockers: [
            'file-admission-unavailable',
            ...(binding ? ['retained-history-bound'] : []),
            ...(historyFailed ? ['history-prepare-failed'] : []),
          ].sort(),
        });
      } catch {
        refuse(res, 'managed_csi_drain_conflict');
      }
    },
    handleManagedRuntimeJsonError,
  );
  const server = createServer(
    ownedManagedRuntimeRouteGate(app, [
      ...MANAGED_CSI_FILE_ROUTES,
      ...(boot.version === 5 || boot.version === 6
        ? [
            { method: 'POST', path: CSI_FILE_HISTORY_PATH },
            { method: 'POST', path: `${MANAGED_CSI_FILE_PREFIX}/execute` },
          ]
        : []),
      ...(boot.version === 6
        ? [{ method: 'POST', path: CSI_FILE_FINALIZE_PATH }]
        : []),
    ]),
  );
  server.maxHeadersCount = 32;
  server.headersTimeout = 5_000;
  server.requestTimeout = 5_000;
  server.keepAliveTimeout = 1_000;
  // 【補足】close(): 冪等な終了処理（2 回目以降は同じ closing Promise を返す）。順序は
  //   1. HTTP サーバー停止（既存接続も強制切断） 2. 実行中作業と finalize 処理の完了待ち
  //   3. ツール実行器の close 4. composition（無ければマウント）の close
  // 各段階は Promise.allSettled で失敗しても続行し、最後にまとめて AggregateError で報告する。
  let closing: Promise<void> | undefined;
  const close = () => {
    closed = true;
    closing ??= (async () => {
      const results = await Promise.allSettled([
        new Promise<void>((resolve, reject) => {
          if (!server.listening) {
            resolve();
            return;
          }
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeAllConnections();
        }),
      ]);
      const joined = await Promise.allSettled([
        ...operations,
        ...(preCut ? [preCut.result] : []),
        ...(finalization ? [finalization.result] : []),
      ]);
      const executed = await Promise.allSettled([executor.close()]);
      preparations.clear();
      const retained = await Promise.allSettled([
        composition ? composition.close() : mount.close(),
      ]);
      const errors = [...results, ...joined, ...executed, ...retained].flatMap(
        (result) => (result.status === 'rejected' ? [result.reason] : []),
      );
      if (errors.length)
        throw new AggregateError(
          errors,
          'Managed CSI file worker close failed.',
        );
    })();
    return closing;
  };
  // 【補足】起動: マウントを観測して利用可能か確認し、固定ポート 43190 で全インターフェースに待受する。
  // listen の成否は 'error' / 'listening' イベントを Promise に変換して待つ。
  // 起動失敗時は close() で後片付けし、後片付けも失敗したら両方を AggregateError で投げる。
  try {
    originalMount = await mount.observe();
    if (!mount.isAvailable)
      throw new Error('Managed CSI mount is unavailable.');
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(43190, '0.0.0.0');
    });
    const address = server.address() as AddressInfo | null;
    if (!address)
      throw new Error('Managed Runtime worker listener is unavailable.');
    return { ready: createManagedCsiFileReady(boot, address.port), close };
  } catch (error) {
    try {
      await close();
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        'Managed CSI file worker startup failed.',
      );
    }
    throw error;
  }
}
