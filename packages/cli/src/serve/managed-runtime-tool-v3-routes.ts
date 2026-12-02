/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Tool v3 の HTTP ルート（/internal/managed-runtime/v3/
// execute・status・cancel・acknowledge）を登録する。v3 はシェル系ツール（run_shell_command /
// monitor）の実行結果を「キャプチャ（capture）」としてセッション所有のパブリッシャーに公開する
// プロトコル（toolResult = 'managed-tool-result/1'）である。
// 呼び出し元: managed-context-worker.ts（publisher がある場合のみ registerManagedRuntimeToolV3Routes()）、
// テスト用ホスト managed-runtime-tool-v3-host.test-helper.ts。
// また、本文検証関数 reference/capture/receipt を別名で export しており、
// managed-runtime-tool-v4-routes.ts と managed-external-publication.ts が再利用している。

import type express from 'express';
import type { Application, Request, Response } from 'express';
import {
  MANAGED_TOOL_RESULT_PROTOCOL,
  MANAGED_TOOL_RESULT_ROUTES,
  MANAGED_TOOL_RESULT_KINDS,
  MANAGED_TOOL_RESULT_LIMITS,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import {
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { LocalShellCaptureRequest } from '@qwen-code/qwen-code-core/managed-runtime/local-shell-result-session.js';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
  type ManagedRuntimeRequestIdentity,
} from './managed-runtime-attestation-contract.js';
import {
  ManagedToolConflictError,
  ManagedToolInvalidError,
  ManagedToolUnavailableError,
  type ManagedToolExecutor,
  type ManagedToolReference,
  type ToolResultAcknowledgement,
} from './managed-runtime-tool-executor.js';

// 【補足】「閉じた」オブジェクト検証。keys 以外のキーがあれば拒否し、optional に含まれない keys は
// 必須として存在を確認する。注意点として optional は keys の部分集合として渡す前提である
// （keys に無い optional キーは最初のチェックで拒否される）。
function closed(
  value: unknown,
  keys: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((key) => !keys.includes(key))) return null;
  if (keys.some((key) => !optional.includes(key) && !(key in body)))
    return null;
  return body;
}

// 【補足】ツール呼び出し参照の検証。argsDigest は（任意の 'sha256:' 接頭辞付きの）64 桁 16 進の
// SHA-256 ダイジェストであること、sessionId/promptId/callId は core の
// assertManagedSessionStableId() が受け付ける安定 ID 形式であることを確認する。
// 例外は握りつぶして null（＝不正）に変換する。v2 の parseReference() より厳格。
function reference(value: unknown): ManagedToolReference | null {
  const body = closed(value, ['sessionId', 'promptId', 'callId', 'argsDigest']);
  if (
    !body ||
    typeof body['argsDigest'] !== 'string' ||
    !/^(?:sha256:)?[0-9a-f]{64}$/.test(body['argsDigest'])
  )
    return null;
  try {
    for (const key of ['sessionId', 'promptId', 'callId']) {
      assertManagedSessionStableId(
        body[key] as Parameters<typeof assertManagedSessionStableId>[0],
        `reference.${key}`,
      );
    }
  } catch {
    return null;
  }
  return body as unknown as ManagedToolReference;
}

// 【補足】ESM の別名付き export。内部名 reference/capture/receipt を外部からは
// parseManagedToolReference などの名前で import できる。
export {
  reference as parseManagedToolReference,
  capture as parseManagedShellCapture,
  receipt as parseManagedToolReceipt,
};

// 【補足】v3 リクエスト本文の共通検証。protocolVersion === 3 と toolResult === MANAGED_TOOL_RESULT_PROTOCOL
// を必須とし、各ルート固有のキー（keys）を加えた閉じたオブジェクトとして検証する。
function body(
  value: unknown,
  keys: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> | null {
  const parsed = closed(
    value,
    ['protocolVersion', 'toolResult', ...keys],
    optional,
  );
  return parsed?.['protocolVersion'] === 3 &&
    parsed['toolResult'] === MANAGED_TOOL_RESULT_PROTOCOL
    ? parsed
    : null;
}

// 【補足】シェル結果キャプチャ要求の検証。capturePolicy は 'complete_required' のみ許可。
// bindingGeneration は 10 進文字列で 1 以上かつ int64 の最大値（2^63-1）以下であること
// （JS の number では 2^53 を超える整数を正確に表せないため、文字列 + BigInt で比較している）。
// tenantId/sessionId/turnId/executionCallId は安定 ID 形式であること。
function capture(value: unknown): LocalShellCaptureRequest['capture'] | null {
  const parsed = closed(value, [
    'tenantId',
    'sessionId',
    'turnId',
    'executionCallId',
    'bindingGeneration',
    'capturePolicy',
  ]);
  if (
    !parsed ||
    parsed['capturePolicy'] !== 'complete_required' ||
    typeof parsed['bindingGeneration'] !== 'string' ||
    !/^[1-9][0-9]{0,18}$/.test(parsed['bindingGeneration']) ||
    BigInt(parsed['bindingGeneration']) > 2n ** 63n - 1n
  )
    return null;
  try {
    for (const key of ['tenantId', 'sessionId', 'turnId', 'executionCallId']) {
      assertManagedSessionStableId(
        parsed[key] as Parameters<typeof assertManagedSessionStableId>[0],
        `capture.${key}`,
      );
    }
  } catch {
    return null;
  }
  return parsed as unknown as LocalShellCaptureRequest['capture'];
}

// 【補足】acknowledge 時に送られる受領証（receipt）の検証。
// - deliveryStatus は 'committed'（履歴に確定）か 'blocked'（配送が阻止された）のどちらか。
// - manifest は null か、種類が manifest で 1 バイト以上・上限以下の永続参照（durable ref）。
// - committed の場合: manifest と historyRevision が両方 null、または historyRevision が 1 以上の安全な整数。
// - blocked の場合: historyRevision は null でなければならない。
function receipt(value: unknown): ToolResultAcknowledgement | null {
  const parsed = closed(value, [
    'executionCallId',
    'manifest',
    'deliveryStatus',
    'historyRevision',
  ]);
  if (!parsed) return null;
  try {
    assertManagedSessionStableId(
      parsed['executionCallId'] as Parameters<
        typeof assertManagedSessionStableId
      >[0],
      'receipt.executionCallId',
    );
  } catch {
    return null;
  }
  const deliveryStatus = parsed['deliveryStatus'];
  if (deliveryStatus !== 'committed' && deliveryStatus !== 'blocked')
    return null;
  let manifest = null;
  try {
    if (parsed['manifest'] !== null) {
      manifest = assertManagedSessionDurableRef(
        parsed['manifest'] as Parameters<
          typeof assertManagedSessionDurableRef
        >[0],
        'receipt.manifest',
      );
      if (
        manifest.kind !== MANAGED_TOOL_RESULT_KINDS.manifest ||
        manifest.byteLength < 1 ||
        manifest.byteLength > MANAGED_TOOL_RESULT_LIMITS.maxManifestBytes
      )
        return null;
    }
  } catch {
    return null;
  }
  const historyRevision = parsed['historyRevision'];
  if (
    deliveryStatus === 'committed'
      ? !(manifest === null && historyRevision === null) &&
        (!Number.isSafeInteger(historyRevision) ||
          (historyRevision as number) < 1)
      : historyRevision !== null
  )
    return null;
  return {
    executionCallId: parsed['executionCallId'] as string,
    manifest,
    deliveryStatus,
    historyRevision: historyRevision as number | null,
  };
}

// 【補足】不正リクエスト時の共通 400 応答。
function invalid(res: express.Response): void {
  res.status(400).json({
    code: 'managed_runtime_attestation_invalid',
    error: 'Managed Tool v3 request is invalid.',
  });
}

// 【補足】executor が投げた例外を HTTP 応答に変換する。Invalid → 400、Conflict/Unavailable → 409、
// それ以外は再送出し、ルート末尾の handleManagedRuntimeJsonError に処理を委ねる。
function failure(res: express.Response, cause: unknown): void {
  if (cause instanceof ManagedToolInvalidError) return invalid(res);
  if (
    cause instanceof ManagedToolConflictError ||
    cause instanceof ManagedToolUnavailableError
  ) {
    res.status(409).json({ code: cause.code, error: cause.message });
    return;
  }
  throw cause;
}

/** Registers Tool v3 only for a locally injected Session-owned publisher. */
// ローカルに注入されたセッション所有のパブリッシャーがある場合に限り、Tool v3 を登録する。
// 【補足】この関数自身は条件判定をせず、呼び出し側（managed-context-worker.ts）が publisher の有無で
// 登録するかを決めている。v2 ルートと違い、ランタイム世代名ヘッダー（nameManagedRuntimeIncarnation）
// は付けていない。各応答には共通接頭辞 prefix（protocolVersion: 3 と toolResult）を含める。
export function registerManagedRuntimeToolV3Routes(
  app: Application,
  identity: ManagedRuntimeRequestIdentity,
  executor: ManagedToolExecutor,
): void {
  const routes = Object.fromEntries(
    MANAGED_TOOL_RESULT_ROUTES.map((route) => [route.key, route]),
  );
  const prefix = {
    protocolVersion: 3,
    toolResult: MANAGED_TOOL_RESULT_PROTOCOL,
  };
  app.post(
    routes['execute'].path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    managedRuntimeJsonBody(routes['execute'].requestBodyLimitBytes),
    // 【補足】execute: run_shell_command と monitor の 2 つのツールだけを受け付け、キャプチャ要求と
    // 一緒に executor.executeV3() に渡す。応答は状態（state）と、あれば結果（result）。
    async (req: Request, res: Response) => {
      const parsed = body(req.body, [
        'reference',
        'toolName',
        'input',
        'capture',
      ]);
      const ref = reference(parsed?.['reference']);
      const cap = capture(parsed?.['capture']);
      const input = parsed?.['input'];
      if (
        !parsed ||
        !ref ||
        !cap ||
        (parsed['toolName'] !== 'run_shell_command' &&
          parsed['toolName'] !== 'monitor') ||
        !input ||
        typeof input !== 'object' ||
        Array.isArray(input)
      )
        return invalid(res);
      try {
        const view = await executor.executeV3({
          reference: ref,
          capture: cap,
          toolName: parsed['toolName'] as 'run_shell_command' | 'monitor',
          input: input as Record<string, unknown>,
        });
        res.status(200).json({
          ...prefix,
          state: view.state,
          ...(view.result ? { result: view.result } : {}),
        });
      } catch (cause) {
        failure(res, cause);
      }
    },
    handleManagedRuntimeJsonError,
  );
  app.post(
    routes['status'].path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    managedRuntimeJsonBody(routes['status'].requestBodyLimitBytes),
    (req: Request, res: Response) => {
      // 【補足】status: afterSequence は任意（0 以上の安全な整数）。executor.statusV3() の結果を返し、
      // lastSequence があれば含める。
      const parsed = body(
        req.body,
        ['reference', 'afterSequence'],
        ['afterSequence'],
      );
      const ref = reference(parsed?.['reference']);
      const after = parsed?.['afterSequence'];
      if (
        !parsed ||
        !ref ||
        (after !== undefined &&
          (!Number.isSafeInteger(after) || (after as number) < 0))
      )
        return invalid(res);
      try {
        const view = executor.statusV3(ref);
        res.status(200).json({
          ...prefix,
          state: view.state,
          ...(view.result ? { result: view.result } : {}),
          ...(view.lastSequence !== undefined
            ? { lastSequence: view.lastSequence }
            : {}),
        });
      } catch (cause) {
        failure(res, cause);
      }
    },
    handleManagedRuntimeJsonError,
  );
  app.post(
    routes['cancel'].path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    managedRuntimeJsonBody(routes['cancel'].requestBodyLimitBytes),
    (req: Request, res: Response) => {
      // 【補足】cancel: executor.cancelV3() で取り消しを要求し、その時点の状態を返す。
      const parsed = body(req.body, ['reference']);
      const ref = reference(parsed?.['reference']);
      if (!parsed || !ref) return invalid(res);
      try {
        const view = executor.cancelV3(ref);
        res.status(200).json({
          ...prefix,
          state: view.state,
          ...(view.result ? { result: view.result } : {}),
        });
      } catch (cause) {
        failure(res, cause);
      }
    },
    handleManagedRuntimeJsonError,
  );
  app.post(
    routes['acknowledge'].path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    managedRuntimeJsonBody(routes['acknowledge'].requestBodyLimitBytes),
    (req: Request, res: Response) => {
      // 【補足】acknowledge: 結果の受領証（receipt）を添えて executor.acknowledgeV3() に通知する。
      const parsed = body(req.body, ['reference', 'receipt']);
      const ref = reference(parsed?.['reference']);
      const ack = receipt(parsed?.['receipt']);
      if (!parsed || !ref || !ack) return invalid(res);
      try {
        const view = executor.acknowledgeV3(ref, ack);
        res.status(200).json({
          ...prefix,
          state: view.state,
          ...(view.result ? { result: view.result } : {}),
        });
      } catch (cause) {
        failure(res, cause);
      }
    },
    handleManagedRuntimeJsonError,
  );
}
