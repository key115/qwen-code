/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime ワーカーの MCP 関連 HTTP ルートを Express に登録する。
// - MANAGED_MCP_ROUTE（POST）: MCP 制御要求（configure/discover/invoke/release/status/cancel）
// - .../definitions: ワークスペースで公開されている MCP サーバー定義のサマリー取得
// - .../reclaim: ブローカー専用。アイドルなセッションの MCP 接続を回収（クローズ）する
// 本体処理は managed-mcp-runtime.ts の ManagedMcpRuntime に委譲し、ここでは
// 認可・ボディ形式の厳格な検証・エラーコードの HTTP ステータスへの変換だけを行う。
// 呼び出し元: managed-context-worker.ts（`if (mcp) registerManagedMcpRoutes(app, boot, mcp)`）。

import type { Application, Request, Response } from 'express';
import { MANAGED_MCP_ROUTE } from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
  type ManagedRuntimeRequestIdentity,
} from './managed-runtime-attestation-contract.js';
import {
  ManagedMcpError,
  type ManagedMcpRuntime,
} from './managed-mcp-runtime.js';

// 【補足】ルート宣言。managed-context-worker.ts の MANAGED_CONTEXT_WORKER_ROUTES（boot v2
// ワーカーのルート一覧）に含まれる。SSH フォアグラウンド専用プロファイル（sshForegroundOnly）では
// 同じパスに 501 応答が登録される。
// definitions/reclaim はスプレッド構文（...）で基本宣言を複製し、key/path/上限だけ上書きしている。
export const MANAGED_MCP_WORKER_ROUTE = Object.freeze({
  key: 'mcp',
  method: 'POST',
  path: MANAGED_MCP_ROUTE,
  protocolVersion: 1,
  requestBodyLimitBytes: 256 * 1024,
  responseBodyLimitBytes: 1024 * 1024,
  cacheControl: 'no-store',
} as const);

export const MANAGED_MCP_DEFINITIONS_WORKER_ROUTE = Object.freeze({
  ...MANAGED_MCP_WORKER_ROUTE,
  key: 'mcp-definitions',
  path: `${MANAGED_MCP_ROUTE}/definitions`,
  requestBodyLimitBytes: 4096,
} as const);

/** Broker-only: closes an idle parked owner's connections. （ブローカー専用: アイドル状態で待機中の所有者の接続を閉じる） */
export const MANAGED_MCP_RECLAIM_WORKER_ROUTE = Object.freeze({
  ...MANAGED_MCP_WORKER_ROUTE,
  key: 'mcp-reclaim',
  path: `${MANAGED_MCP_ROUTE}/reclaim`,
  requestBodyLimitBytes: 4096,
} as const);

export function registerManagedMcpRoutes(
  app: Application,
  identity: ManagedRuntimeRequestIdentity,
  runtime: ManagedMcpRuntime,
): void {
  // 【補足】各ルートは同じミドルウェア列を持つ: no-store 付与 → 認可 → JSON パース（上限付き）
  // → 本体 → JSON エラー変換。本体ではキー集合をソートして連結した文字列で比較し、
  // 「必要なキーが過不足なくある」閉じたスキーマを強制している。
  // ランタイム側の例外は 409（メインルートのみ code が managed_mcp_invalid なら 400）。
  // ManagedMcpError 以外の例外は code を managed_mcp_unavailable にする。
  app.post(
    MANAGED_MCP_DEFINITIONS_WORKER_ROUTE.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    managedRuntimeJsonBody(
      MANAGED_MCP_DEFINITIONS_WORKER_ROUTE.requestBodyLimitBytes,
    ),
    (req: Request, res: Response) => {
      const request = req.body as Record<string, unknown> | undefined;
      if (
        !request ||
        Object.keys(request).sort().join(',') !==
          'protocolVersion,tenantId,workspaceId' ||
        request['protocolVersion'] !== 1 ||
        typeof request['tenantId'] !== 'string' ||
        typeof request['workspaceId'] !== 'string'
      ) {
        res.status(400).json({ code: 'managed_mcp_invalid' });
        return;
      }
      try {
        res.json({
          protocolVersion: 1,
          servers: runtime.publishedDefinitions(
            request['tenantId'] as string,
            request['workspaceId'] as string,
          ),
        });
      } catch (cause) {
        res.status(409).json({
          code:
            cause instanceof ManagedMcpError
              ? cause.code
              : 'managed_mcp_unavailable',
        });
      }
    },
    handleManagedRuntimeJsonError,
  );
  app.post(
    MANAGED_MCP_RECLAIM_WORKER_ROUTE.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    managedRuntimeJsonBody(
      MANAGED_MCP_RECLAIM_WORKER_ROUTE.requestBodyLimitBytes,
    ),
    async (req: Request, res: Response) => {
      const request = req.body as Record<string, unknown> | undefined;
      if (
        !request ||
        Object.keys(request).sort().join(',') !==
          'protocolVersion,runtimeSessionId' ||
        request['protocolVersion'] !== 1 ||
        typeof request['runtimeSessionId'] !== 'string' ||
        !request['runtimeSessionId']
      ) {
        res.status(400).json({ code: 'managed_mcp_invalid' });
        return;
      }
      try {
        // 【補足】処理中の作業があれば drainSession は drain_unknown を投げ、409 になる。
        await runtime.drainSession(request['runtimeSessionId']);
        res.json({
          protocolVersion: 1,
          runtimeSessionId: request['runtimeSessionId'],
          reclaimed: true,
        });
      } catch (cause) {
        res.status(409).json({
          code:
            cause instanceof ManagedMcpError
              ? cause.code
              : 'managed_mcp_unavailable',
        });
      }
    },
    handleManagedRuntimeJsonError,
  );
  app.post(
    MANAGED_MCP_ROUTE,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    managedRuntimeJsonBody(MANAGED_MCP_WORKER_ROUTE.requestBodyLimitBytes),
    async (req: Request, res: Response) => {
      const body: unknown = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ code: 'managed_mcp_invalid' });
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
        res.status(400).json({ code: 'managed_mcp_invalid' });
        return;
      }
      try {
        // 【補足】operation の中身の検証は runtime.control() 内の parseManagedMcpControl() が行う。
        // ここから呼ぶ場合 allowTool は既定の false なので、tool_call はこのルートでは拒否される
        // （ツール実行は managed-runtime-tool-executor.ts 経由の invokeTool() のみ）。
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
          error instanceof ManagedMcpError
            ? error.code
            : 'managed_mcp_unavailable';
        res.status(code === 'managed_mcp_invalid' ? 400 : 409).json({ code });
      }
    },
    handleManagedRuntimeJsonError,
  );
}
