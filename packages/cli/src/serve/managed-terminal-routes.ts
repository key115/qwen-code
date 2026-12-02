/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージドランタイムのワーカーに、端末（ターミナル）制御ルート
// （MANAGED_TERMINAL_ROUTE）を登録する。要求の外形を検証し、operation の解釈と実行は
// ManagedRuntimeTerminals（managed-runtime-terminal.ts）の control() に委ねる。
// 呼び出し元: packages/cli/src/serve/managed-runtime-attestation-worker.ts の registerManagedTerminalRoutes(app, boot, terminals)。
import type { Application, Request, Response } from 'express';
import { MANAGED_TERMINAL_ROUTE } from '@qwen-code/qwen-code-core/managed-runtime/managed-terminal-protocol.js';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
  type ManagedRuntimeRequestIdentity,
} from './managed-runtime-attestation-contract.js';
import type { ManagedRuntimeTerminals } from './managed-runtime-terminal.js';

// 【補足】ルート定義（メソッド・パス・プロトコル版・本文サイズ上限など）。`as const` で読み取り専用リテラル型にする。
export const MANAGED_TERMINAL_WORKER_ROUTE = Object.freeze({
  key: 'terminal-control',
  method: 'POST',
  path: MANAGED_TERMINAL_ROUTE,
  protocolVersion: 1,
  requestBodyLimitBytes: 16 * 1024,
  responseBodyLimitBytes: 64 * 1024,
  cacheControl: 'no-store',
} as const);

export function registerManagedTerminalRoutes(
  app: Application,
  identity: ManagedRuntimeRequestIdentity,
  terminals: ManagedRuntimeTerminals,
): void {
  // 【補足】shell ルートと同じ構成だが、こちらの control() は同期処理で、失敗はすべて 400
  // （managed_terminal_invalid）として返す。runtimeSessionId は応答にそのまま反映するだけで、
  // 端末側の照合には使っていない。
  app.post(
    MANAGED_TERMINAL_ROUTE,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    managedRuntimeJsonBody(MANAGED_TERMINAL_WORKER_ROUTE.requestBodyLimitBytes),
    (req: Request, res: Response) => {
      const body: unknown = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ code: 'managed_terminal_invalid' });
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
        res.status(400).json({ code: 'managed_terminal_invalid' });
        return;
      }
      try {
        const operation = terminals.control(request['operation']);
        res.json({
          protocolVersion: 1,
          runtimeSessionId: request['runtimeSessionId'],
          operation,
        });
      } catch {
        res.status(400).json({ code: 'managed_terminal_invalid' });
      }
    },
    handleManagedRuntimeJsonError,
  );
}
