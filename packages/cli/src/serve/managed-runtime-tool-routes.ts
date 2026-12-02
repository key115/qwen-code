/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime ワーカーが持つ v2 ツール実行 HTTP ルート
// （/internal/managed-runtime/v2/execute・status・cancel・acknowledge）を Express アプリに登録する。
// 呼び出し元は managed-context-worker.ts の registerManagedRuntimeToolRoutes(app, boot, executor)。
// 実際のツール実行・状態管理は managed-runtime-tool-executor.ts の ManagedToolExecutor が担い、
// ここでは「リクエスト本文の厳格な検証」と「例外 → HTTP ステータス/エラーコードへの変換」だけを行う。
// 認証（authorizeManagedRuntime）や本文サイズ制限などの共通ミドルウェアは
// managed-runtime-attestation-contract.ts で定義されている。

import type express from 'express';
import type { Application } from 'express';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
  nameManagedRuntimeIncarnation,
  OWNED_MANAGED_RUNTIME_ROUTES,
  type ManagedRuntimeAttestationIdentity,
  type ManagedRuntimeRequestIdentity,
} from './managed-runtime-attestation-contract.js';
import {
  ManagedToolConflictError,
  ManagedToolInvalidError,
  ManagedToolUnavailableError,
  type ManagedToolExecutor,
  ManagedMcpToolUnknownError,
  type ManagedToolReference,
} from './managed-runtime-tool-executor.js';
import { ManagedMcpError } from './managed-mcp-runtime.js';

// 【補足】ツール呼び出しの参照（reference）オブジェクトが持つべきキーの一覧（ソート済み）。
// parseReference() で「キー集合が完全一致すること」を確認するために使う。`as const` で
// 要素を文字列リテラル型として固定している（Java の不変リストに近い）。
const REFERENCE_KEYS = Object.freeze([
  'argsDigest',
  'callId',
  'promptId',
  'sessionId',
] as const);

const INVALID_MESSAGE = 'Managed Runtime tool request is invalid.';

// 【補足】戻り値型 `value is string` は TypeScript の型ガード（type predicate）。true を返した分岐では
// 呼び出し側で value が string 型として扱われる（Java の instanceof 後のキャストを自動化したもの）。
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

// 【補足】unknown な JSON 値から ManagedToolReference を取り出す。キーが REFERENCE_KEYS と過不足なく
// 一致し、すべて空でない文字列であるときだけ値を返し、それ以外は null（＝不正リクエスト）を返す。
// 余分なキーも拒否するのは、プロトコル外の入力を受け付けない「閉じた（closed）」検証にするため。
function parseReference(value: unknown): ManagedToolReference | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const keys = Object.keys(value).sort();
  if (
    keys.length !== REFERENCE_KEYS.length ||
    !keys.every((key, index) => key === REFERENCE_KEYS[index])
  ) {
    return null;
  }
  const reference = value as Record<string, unknown>;
  if (
    !isNonEmptyString(reference['sessionId']) ||
    !isNonEmptyString(reference['promptId']) ||
    !isNonEmptyString(reference['callId']) ||
    !isNonEmptyString(reference['argsDigest'])
  ) {
    return null;
  }
  return reference as unknown as ManagedToolReference;
}

// 【補足】リクエスト本文を「閉じたスキーマ」として検証する。protocolVersion が 2 であること、
// requiredKeys/optionalKeys 以外のキーが無いこと、requiredKeys がすべて存在することを確認する。
// 条件を満たさなければ null を返し、呼び出し側で 400 応答にする。
function parseClosedBody(
  value: unknown,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[] = [],
): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const body = value as Record<string, unknown>;
  if (body['protocolVersion'] !== 2) {
    return null;
  }
  const allowed = new Set([...requiredKeys, ...optionalKeys]);
  if (Object.keys(body).some((key) => !allowed.has(key))) {
    return null;
  }
  if (requiredKeys.some((key) => !(key in body))) {
    return null;
  }
  return body;
}

// 【補足】不正リクエスト時の共通 400 応答。詳細な理由は返さず固定メッセージだけを返す。
function invalid(res: express.Response): void {
  res.status(400).json({
    code: 'managed_runtime_attestation_invalid',
    error: INVALID_MESSAGE,
  });
}

/** Mounts the v2 execute/status/cancel routes with the shared discipline. */
// v2 の execute/status/cancel ルートを、共通の規律（認証・no-store・本文サイズ制限・エラー処理）で登録する。
// 【注意: 実装との差異】コメントは execute/status/cancel の 3 つだけを挙げているが、実装では
// acknowledge ルートも登録している（attest ルートだけは除外）。
// 【補足】各ルートのミドルウェアの並び: no-store ヘッダー付与 → 認証 → ランタイムの世代
// （incarnation）名をヘッダーで返す → JSON 本文パース（サイズ上限付き）→ ハンドラ本体 →
// JSON エラー処理。Express ではミドルウェアを引数として順に並べると、その順で実行される。
export function registerManagedRuntimeToolRoutes(
  app: Application,
  identity: ManagedRuntimeRequestIdentity &
    Pick<ManagedRuntimeAttestationIdentity, 'runtimeIncarnation'>,
  executor: ManagedToolExecutor,
): void {
  // 【補足】ルート定義（key → method/path/本文上限など）を Map 化。`routes.get('execute')!` の `!` は
  // 非 null アサーション（non-null assertion）で、「必ず存在する」と型チェッカーに伝える記法。
  const routes = new Map(
    OWNED_MANAGED_RUNTIME_ROUTES.filter((route) => route.key !== 'attest').map(
      (route) => [route.key, route],
    ),
  );

  app.post(
    routes.get('execute')!.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    nameManagedRuntimeIncarnation(identity),
    managedRuntimeJsonBody(routes.get('execute')!.requestBodyLimitBytes),
    // 【補足】execute: ツールを実行して結果（settled）を返す。応答の対応は以下のとおり。
    // - 本文不正 → 400、ワーカーが許可していないツール → 409
    // - ManagedMcpError → 400（MCP 側のエラーコード）、MCP ツールが不明 → 200 で state 'unknown'
    // - ManagedToolInvalidError → 400、Conflict/Unavailable → 409、それ以外の例外は再送出して
    //   handleManagedRuntimeJsonError に任せる
    async (req: express.Request, res: express.Response) => {
      const body = parseClosedBody(req.body, [
        'protocolVersion',
        'reference',
        'toolName',
        'input',
      ]);
      const reference = body && parseReference(body['reference']);
      const toolName = body?.['toolName'];
      const input = body?.['input'];
      if (
        !body ||
        !reference ||
        !isNonEmptyString(toolName) ||
        !input ||
        typeof input !== 'object' ||
        Array.isArray(input)
      ) {
        invalid(res);
        return;
      }
      if (!executor.hasTool(toolName)) {
        res.status(409).json({
          code: 'managed_runtime_identity_conflict',
          error: 'Managed Runtime does not admit this tool.',
        });
        return;
      }
      try {
        const result = await executor.execute(
          reference,
          toolName,
          input as Record<string, unknown>,
        );
        res.status(200).json({ protocolVersion: 2, state: 'settled', result });
      } catch (error) {
        if (error instanceof ManagedMcpError) {
          res.status(400).json({ code: error.code });
          return;
        }
        if (error instanceof ManagedMcpToolUnknownError) {
          res.status(200).json({ protocolVersion: 2, state: 'unknown' });
          return;
        }
        if (error instanceof ManagedToolInvalidError) {
          invalid(res);
          return;
        }
        if (
          error instanceof ManagedToolConflictError ||
          error instanceof ManagedToolUnavailableError
        ) {
          res.status(409).json({ code: error.code, error: error.message });
          return;
        }
        throw error;
      }
    },
    handleManagedRuntimeJsonError,
  );

  app.post(
    routes.get('status')!.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    nameManagedRuntimeIncarnation(identity),
    managedRuntimeJsonBody(routes.get('status')!.requestBodyLimitBytes),
    (req: express.Request, res: express.Response) => {
      // 【補足】status: 実行中/完了済みツール呼び出しの状態を返す。afterSequence は任意で、0 以上の
      // 安全な整数のみ許可（検証のみで、この実装ではハンドラ内で値自体は使っていない）。
      // 呼び出しが見つからなければ 200 で state 'unknown' を返す。
      const body = parseClosedBody(
        req.body,
        ['protocolVersion', 'reference'],
        ['afterSequence'],
      );
      const reference = body && parseReference(body['reference']);
      const afterSequence = body?.['afterSequence'];
      if (
        !body ||
        !reference ||
        (afterSequence !== undefined &&
          (typeof afterSequence !== 'number' ||
            !Number.isSafeInteger(afterSequence) ||
            afterSequence < 0))
      ) {
        invalid(res);
        return;
      }
      try {
        const view = executor.status(reference);
        if (!view) {
          res.status(200).json({ protocolVersion: 2, state: 'unknown' });
          return;
        }
        res.status(200).json({
          protocolVersion: 2,
          state: view.state,
          ...(view.state === 'settled' ? { result: view.result } : {}),
          lastSequence: view.lastSequence,
        });
      } catch (error) {
        if (error instanceof ManagedToolConflictError) {
          res.status(409).json({ code: error.code, error: error.message });
          return;
        }
        throw error;
      }
    },
    handleManagedRuntimeJsonError,
  );

  app.post(
    routes.get('cancel')!.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    nameManagedRuntimeIncarnation(identity),
    managedRuntimeJsonBody(routes.get('cancel')!.requestBodyLimitBytes),
    (req: express.Request, res: express.Response) => {
      // 【補足】cancel: 実行中のツール呼び出しの取り消しを要求し、その時点の状態を返す。
      const body = parseClosedBody(req.body, ['protocolVersion', 'reference']);
      const reference = body && parseReference(body['reference']);
      if (!body || !reference) {
        invalid(res);
        return;
      }
      try {
        const view = executor.cancel(reference);
        if (!view) {
          res.status(200).json({ protocolVersion: 2, state: 'unknown' });
          return;
        }
        res.status(200).json({
          protocolVersion: 2,
          state: view.state,
          ...(view.state === 'settled' ? { result: view.result } : {}),
        });
      } catch (error) {
        if (error instanceof ManagedToolConflictError) {
          res.status(409).json({ code: error.code, error: error.message });
          return;
        }
        throw error;
      }
    },
    handleManagedRuntimeJsonError,
  );

  app.post(
    routes.get('acknowledge')!.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    nameManagedRuntimeIncarnation(identity),
    managedRuntimeJsonBody(routes.get('acknowledge')!.requestBodyLimitBytes),
    (req: express.Request, res: express.Response) => {
      // 【補足】acknowledge: 呼び出し側が結果を受け取ったことを通知する。executor.acknowledge() は
      // settled の呼び出しについて保持していた入力・結果を破棄し、状態を 'acknowledged' にする
      // （未完了なら ManagedToolConflictError → 409）。
      const body = parseClosedBody(req.body, ['protocolVersion', 'reference']);
      const reference = body && parseReference(body['reference']);
      if (!body || !reference) {
        invalid(res);
        return;
      }
      try {
        const view = executor.acknowledge(reference);
        if (!view) {
          res.status(200).json({ protocolVersion: 2, state: 'unknown' });
          return;
        }
        res.status(200).json({
          protocolVersion: 2,
          state: view.state,
        });
      } catch (error) {
        if (error instanceof ManagedToolConflictError) {
          res.status(409).json({ code: error.code, error: error.message });
          return;
        }
        throw error;
      }
    },
    handleManagedRuntimeJsonError,
  );
}
