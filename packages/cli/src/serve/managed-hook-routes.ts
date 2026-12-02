/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, Response } from 'express';
import {
  MANAGED_HOOK_ROUTE,
  MANAGED_HOOK_MAX_REQUEST_BYTES,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
  type ManagedRuntimeRequestIdentity,
} from './managed-runtime-attestation-contract.js';
import {
  ManagedHookError,
  type ManagedHookRuntime,
} from './managed-hook-runtime.js';

// 【補足】このファイルの役割: マネージドワーカー（managed-context-worker.ts）の Express アプリに、
// フック（hook）制御用の HTTP エンドポイント（POST MANAGED_HOOK_ROUTE）を登録する。
// 管理側（コントロールプレーン）から届くリクエストを認証・サイズ制限・形式チェックした上で
// ManagedHookRuntime.control()（managed-hook-runtime.ts）に渡し、結果を JSON で返す。
// 呼び出し元: packages/cli/src/serve/managed-context-worker.ts の registerManagedHookRoutes(app, boot, hooks)。

// 【補足】ワーカーが公開するルートの仕様（メタデータ）。managed-context-worker.ts の
// MANAGED_CONTEXT_WORKER_ROUTES（ワーカーが提供するルート一覧）に含まれ、SSH フォアグラウンド専用モードでの
// 501 ルート登録にも使われる。`Object.freeze` + `as const` で実行時・型の両面で不変にしている
// （`as const` はリテラル型に固定する TypeScript の構文で、Java の final より強く値そのものを型にする）。
export const MANAGED_HOOK_WORKER_ROUTE = Object.freeze({
  key: 'hook',
  method: 'POST',
  path: MANAGED_HOOK_ROUTE,
  protocolVersion: 1,
  requestBodyLimitBytes: MANAGED_HOOK_MAX_REQUEST_BYTES,
  responseBodyLimitBytes: 1024 * 1024,
  cacheControl: 'no-store',
} as const);

export function registerManagedHookRoutes(
  app: Application,
  identity: ManagedRuntimeRequestIdentity,
  runtime: ManagedHookRuntime,
): void {
  // 【補足】Express のミドルウェアを順に適用する: キャッシュ禁止ヘッダー → ランタイム認証 →
  // サイズ制限付き JSON パース → 本処理 → JSON パースエラー時のハンドラー。
  // 本処理ではボディのキーが厳密に operation / protocolVersion / runtimeSessionId の 3 つだけであること、
  // protocolVersion が 1 であること、runtimeSessionId が空でない文字列であることを検証する。
  // ManagedHookError なら そのコードを、それ以外の例外は 'managed_hook_unavailable' を返す
  // （invalid は 400、それ以外は 409 Conflict）。
  app.post(
    MANAGED_HOOK_ROUTE,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    managedRuntimeJsonBody(MANAGED_HOOK_WORKER_ROUTE.requestBodyLimitBytes),
    async (req: Request, res: Response) => {
      const body: unknown = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ code: 'managed_hook_invalid' });
        return;
      }
      const request = body as Record<string, unknown>;
      if (
        Object.keys(request).sort().join(',') !==
          'operation,protocolVersion,runtimeSessionId' ||
        request['protocolVersion'] !== 1 ||
        typeof request['runtimeSessionId'] !== 'string' ||
        !request['runtimeSessionId']
      ) {
        res.status(400).json({ code: 'managed_hook_invalid' });
        return;
      }
      try {
        const operation = await runtime.control(
          request['runtimeSessionId'],
          request['operation'],
        );
        res.json({
          protocolVersion: 1,
          runtimeSessionId: request['runtimeSessionId'],
          operation,
        });
      } catch (error) {
        const code =
          error instanceof ManagedHookError
            ? error.code
            : 'managed_hook_unavailable';
        res.status(code === 'managed_hook_invalid' ? 400 : 409).json({ code });
      }
    },
    handleManagedRuntimeJsonError,
  );
}
