/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime ワーカーに Monitor 維持管理ルート
// （MANAGED_MONITOR_ROUTE, POST）を登録する。ホストは実行中の Monitor 監視の状態照会
// （monitor-status）と停止（monitor-stop）をこのルートで行う。
// 本体処理は managed-monitor-runtime.ts の ManagedMonitorRuntime.control() に委譲し、
// ここでは認可・閉じたボディ形式の検証・エラーコード→HTTP ステータス変換
// （invalid は 400、その他の ManagedMonitorError は 409）を行う。
// 呼び出し元: managed-context-worker.ts（registerManagedMonitorRoutes）。
// 構造は managed-mcp-routes.ts のメイン MCP ルートとほぼ同じ。

import type { Application, Request, Response } from 'express';
import { MANAGED_MONITOR_ROUTE } from '@qwen-code/qwen-code-core/managed-runtime/managed-monitor-protocol.js';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
  type ManagedRuntimeRequestIdentity,
} from './managed-runtime-attestation-contract.js';
import {
  ManagedMonitorError,
  type ManagedMonitorRuntime,
} from './managed-monitor-runtime.js';

// 【補足】ルート宣言。managed-context-worker.ts の MANAGED_CONTEXT_WORKER_ROUTES に含まれ、
// ワーカーの HTTP ゲートで許可されるルートになる。要求 16 KiB / 応答 64 KiB が上限。
export const MANAGED_MONITOR_WORKER_ROUTE = Object.freeze({
  key: 'monitor',
  method: 'POST',
  path: MANAGED_MONITOR_ROUTE,
  protocolVersion: 1,
  requestBodyLimitBytes: 16 * 1024,
  responseBodyLimitBytes: 64 * 1024,
  cacheControl: 'no-store',
} as const);

export function registerManagedMonitorRoutes(
  app: Application,
  identity: ManagedRuntimeRequestIdentity,
  runtime: ManagedMonitorRuntime,
): void {
  app.post(
    MANAGED_MONITOR_ROUTE,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    managedRuntimeJsonBody(MANAGED_MONITOR_WORKER_ROUTE.requestBodyLimitBytes),
    async (req: Request, res: Response) => {
      const body: unknown = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ code: 'managed_monitor_invalid' });
        return;
      }
      const request = body as Record<string, unknown>;
      // 【補足】トップレベルのキーがちょうど operation/protocolVersion/runtimeSessionId の 3 つで
      // あることを確認する。operation の中身は ManagedMonitorRuntime 側で検証される。
      if (
        Object.keys(request).sort().join(',') !==
          'operation,protocolVersion,runtimeSessionId' ||
        request['protocolVersion'] !== 1 ||
        typeof request['runtimeSessionId'] !== 'string' ||
        !request['runtimeSessionId']
      ) {
        res.status(400).json({ code: 'managed_monitor_invalid' });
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
          error instanceof ManagedMonitorError
            ? error.code
            : 'managed_monitor_unavailable';
        res.status(code === 'managed_monitor_invalid' ? 400 : 409).json({
          code,
        });
      }
    },
    handleManagedRuntimeJsonError,
  );
}
