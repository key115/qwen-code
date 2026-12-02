/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エージェントが使うツール（組み込みツールや MCP ツール）を
// ワークスペース単位で有効/無効に切り替える HTTP ルートを登録する。
//   - POST /workspace/tools/:name/enable: primary ワークスペース向け
//   - POST /workspaces/:workspace/tools/:name/enable: WorkspaceRegistry 上の任意ワークスペース向け
// body は `{ enabled: boolean }`。実処理は DaemonWorkspaceService.setWorkspaceToolEnabled()
// （workspace-service/index.ts）で、無効ツール一覧を設定に永続化し 'tool_toggled' イベントを配信する。
// 一覧の取得は workspace-status.ts の GET /workspace/tools が担当する。
// 登録元: packages/cli/src/serve/server.ts の createServeApp()。

import type { Application, Request, RequestHandler, Response } from 'express';
import type { SendBridgeError } from '../server/error-response.js';
import {
  createBuildWorkspaceCtx,
  MAX_TOOL_NAME_LENGTH,
  parseAndValidateWorkspaceClientId,
} from '../server/request-helpers.js';
import type { DaemonWorkspaceService } from '../workspace-service/index.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';

// 【補足】登録関数の依存。主な項目:
//   - safeBody: req.body を安全にオブジェクトとして取り出す（server/request-helpers.ts の safeBody()。
//     オブジェクト以外の body は空オブジェクトにし、`__proto__` 等のプロトタイプ汚染キーを除去する）
//   - isWorkspaceTrusted: primary ワークスペースが信頼済みかを返す（省略時は信頼チェックなし）
//   - captureGenerationAssertion: primary の世代（generation）が閉じていないかの検査関数を捕捉する
//   - parseAndValidateClientId: ヘッダー等からクライアント ID を取得・検証する。
//     戻り値 null = 検証失敗（エラー送信済み）、undefined = 指定なし、string = 有効な ID。
interface RegisterWorkspaceToolsRoutesDeps {
  boundWorkspace: string;
  workspace: DaemonWorkspaceService;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  sendBridgeError: SendBridgeError;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
  parseAndValidateClientId: (
    req: Request,
    res: Response,
  ) => string | undefined | null;
}

export function registerWorkspaceToolsRoutes(
  app: Application,
  deps: RegisterWorkspaceToolsRoutesDeps,
): void {
  const {
    boundWorkspace,
    workspace,
    mutate,
    safeBody,
    sendBridgeError,
    parseAndValidateClientId,
  } = deps;
  const buildWorkspaceCtx = createBuildWorkspaceCtx(boundWorkspace);

  app.post(
    '/workspace/tools/:name/enable',
    mutate({ strict: true }),
    async (req, res) => {
      // 【補足】検査の順序: 世代が開いているか → 信頼済みか → ツール名 → body → clientId。
      // 世代が既に閉じていれば（ワークスペース差し替え・終了中）sendGenerationClosedError で専用エラーを返す。
      // 検査関数が無い場合は何もしない関数（no-op）で代用する。
      const assertGenerationOpen =
        deps.captureGenerationAssertion?.() ?? (() => {});
      try {
        assertGenerationOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        throw err;
      }
      // 【補足】`=== false` と明示比較しているので、関数未指定（undefined）の場合は拒否しない。
      // 未信頼ワークスペースではツール設定を変更させない（403）。
      if (deps.isWorkspaceTrusted?.() === false) {
        res.status(403).json({
          error: 'Workspace is not trusted.',
          code: 'untrusted_workspace',
        });
        return;
      }
      const rawToolName = req.params['name'];
      if (!rawToolName || typeof rawToolName !== 'string') {
        res.status(400).json({
          error: 'Tool name path parameter is required',
          code: 'invalid_tool_name',
        });
        return;
      }
      // 【補足】前後の空白を除去し、空文字や上限超過（MAX_TOOL_NAME_LENGTH）は 400 にする。
      const toolName = rawToolName.trim();
      if (toolName.length === 0) {
        res.status(400).json({
          error: 'Tool name path parameter is required',
          code: 'invalid_tool_name',
        });
        return;
      }
      if (toolName.length > MAX_TOOL_NAME_LENGTH) {
        res.status(400).json({
          error: `Tool name exceeds ${MAX_TOOL_NAME_LENGTH}-character limit`,
          code: 'invalid_tool_name',
        });
        return;
      }
      const body = safeBody(req);
      const enabled = body['enabled'];
      if (typeof enabled !== 'boolean') {
        res.status(400).json({
          error: '`enabled` is required and must be a boolean',
          code: 'invalid_enabled_flag',
        });
        return;
      }
      const clientId = parseAndValidateClientId(req, res);
      if (clientId === null) return;
      // 【補足】clientId は ctx.originatorClientId として渡され、配信イベントの発信元識別に使われる
      // （発信元クライアントが自分の変更イベントを区別できるようにするため）。
      try {
        const ctx = buildWorkspaceCtx(
          'POST /workspace/tools/:name/enable',
          clientId,
        );
        const result = await workspace.setWorkspaceToolEnabled(
          ctx,
          toolName,
          enabled,
        );
        res.status(200).json(result);
      } catch (err) {
        sendBridgeError(res, err, {
          route: 'POST /workspace/tools/:name/enable',
        });
      }
    },
  );
}

// 【補足】workspace-qualified 版。`:workspace` からランタイムを解決し、信頼済みでなければ 403。
// 検証内容は primary 版と同じだが、clientId はそのランタイムの bridge に対して検証し、
// 書き込みもそのランタイム自身の workspaceService で行う（primary にフォールバックしない）。
export function registerWorkspaceQualifiedToolsRoutes(
  app: Application,
  deps: Pick<
    RegisterWorkspaceToolsRoutesDeps,
    'mutate' | 'safeBody' | 'sendBridgeError'
  > & {
    workspaceRegistry: WorkspaceRegistry;
  },
): void {
  app.post(
    '/workspaces/:workspace/tools/:name/enable',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const rawToolName = req.params['name'];
      if (!rawToolName || typeof rawToolName !== 'string') {
        res.status(400).json({
          error: 'Tool name path parameter is required',
          code: 'invalid_tool_name',
        });
        return;
      }
      const toolName = rawToolName.trim();
      if (toolName.length === 0) {
        res.status(400).json({
          error: 'Tool name path parameter is required',
          code: 'invalid_tool_name',
        });
        return;
      }
      if (toolName.length > MAX_TOOL_NAME_LENGTH) {
        res.status(400).json({
          error: `Tool name exceeds ${MAX_TOOL_NAME_LENGTH}-character limit`,
          code: 'invalid_tool_name',
        });
        return;
      }
      const body = deps.safeBody(req);
      const enabled = body['enabled'];
      if (typeof enabled !== 'boolean') {
        res.status(400).json({
          error: '`enabled` is required and must be a boolean',
          code: 'invalid_enabled_flag',
        });
        return;
      }
      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        runtime.bridge,
      );
      if (clientId === null) return;
      const route = 'POST /workspaces/:workspace/tools/:name/enable';
      try {
        const ctx = createBuildWorkspaceCtx(runtime.workspaceCwd)(
          route,
          clientId,
        );
        const result = await runtime.workspaceService.setWorkspaceToolEnabled(
          ctx,
          toolName,
          enabled,
        );
        res.status(200).json(result);
      } catch (err) {
        deps.sendBridgeError(res, err, { route });
      }
    },
  );
}
