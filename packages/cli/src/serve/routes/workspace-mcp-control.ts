/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// qwen serve デーモン（HTTP サーバー）のうち、MCP（Model Context Protocol）サーバーの
// 「操作系」ルート（初期化・再読み込み・再起動・承認/有効化/無効化/認証・ランタイム追加/削除）を
// Express アプリに登録する。
// - registerWorkspaceMcpControlRoutes(): 単数形 `/workspace/mcp/...`。起動時の「プライマリ
//   ワークスペース」1 つ（boundWorkspace / primaryBridge）に対して操作する（legacy-primary スコープ）。
// - registerWorkspaceQualifiedMcpControlRoutes(): 複数形 `/workspaces/:workspace/mcp/...`。
//   URL の :workspace で WorkspaceRegistry から対象ランタイムを解決して操作する（selected-runtime スコープ）。
// 呼び出し元: packages/cli/src/serve/server.ts（registerWorkspaceMcpControlRoutes(app, {...}) 等）。
// 設定ファイル上の MCP 定義の編集は workspace-mcp-config.ts、実処理は AcpSessionBridge
// （acp-session-bridge.ts）と DaemonWorkspaceService（workspace-service/）に委譲する。
import type { Application, Request, RequestHandler, Response } from 'express';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type { SendBridgeError } from '../server/error-response.js';
import {
  createBuildWorkspaceCtx,
  MAX_SERVER_NAME_LENGTH,
  parseAndValidateWorkspaceClientId,
  validateMcpRuntimeServerName,
} from '../server/request-helpers.js';
import type { DaemonWorkspaceService } from '../workspace-service/index.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
} from '../workspace-route-runtime.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

// 【補足】ルート登録に必要な依存（DI 用の引数オブジェクト）。server.ts が組み立てて渡す。
// - mutate: 書き込み系ルート用の認可ミドルウェアを作るファクトリ（auth.ts の createMutationGate）。
//   `{ strict: true }` は厳格モード。トークン未設定の構成でも、信頼済みのプライマリリスナー経由か
//   正当なリスナー単位の資格情報を持つリクエストだけを通し、それ以外は拒否する（fail closed）。
// - parseAndValidateClientId: `X-Qwen-Client-Id` ヘッダーを検証する。戻り値は
//   string=有効 / undefined=ヘッダー無し / null=既に 400 を返したので処理を打ち切る、の 3 状態。
// - isWorkspaceTrusted / captureGenerationAssertion: 省略可能（`?:`）。未指定なら
//   「信頼済み扱い」「世代チェック無し」になる。
interface RegisterWorkspaceMcpControlRoutesDeps {
  boundWorkspace: string;
  bridge: AcpSessionBridge;
  workspace: DaemonWorkspaceService;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  sendBridgeError: SendBridgeError;
  parseAndValidateClientId: (
    req: Request,
    res: Response,
  ) => string | undefined | null;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
}

// 【補足】MCP 再読み込み時のオプション。forceReconnectAll=全サーバー強制再接続、
// forceReconnectWhich=指定名のサーバーのみ強制再接続（両者は排他）。
interface McpReloadOptions {
  forceReconnectAll?: boolean;
  forceReconnectWhich?: string[];
}

// 【補足】リクエストボディから McpReloadOptions を取り出して型検証する。
// 不正なら 400 を送信して null を返す（呼び出し側は null なら即 return する）。
// 単数形・複数形の両方の reload ルートで共有される。
function parseMcpReloadOptions(
  body: Record<string, unknown>,
  res: Response,
): McpReloadOptions | null {
  const forceReconnectAll = body['forceReconnectAll'];
  if (
    forceReconnectAll !== undefined &&
    typeof forceReconnectAll !== 'boolean'
  ) {
    res.status(400).json({
      error: '`forceReconnectAll` must be a boolean',
      code: 'invalid_force_reconnect_all_flag',
    });
    return null;
  }
  const forceReconnectWhich = body['forceReconnectWhich'];
  if (
    forceReconnectWhich !== undefined &&
    (!Array.isArray(forceReconnectWhich) ||
      forceReconnectWhich.some(
        (serverName) =>
          typeof serverName !== 'string' || serverName.length === 0,
      ))
  ) {
    res.status(400).json({
      error: '`forceReconnectWhich` must be an array of server names',
      code: 'invalid_force_reconnect_which',
    });
    return null;
  }
  if (forceReconnectAll === true && forceReconnectWhich !== undefined) {
    res.status(400).json({
      error:
        '`forceReconnectAll` and `forceReconnectWhich` cannot be used together',
      code: 'conflicting_force_reconnect_options',
    });
    return null;
  }
  return {
    forceReconnectAll,
    forceReconnectWhich,
  };
}

export function registerWorkspaceMcpControlRoutes(
  app: Application,
  deps: RegisterWorkspaceMcpControlRoutesDeps,
): void {
  const {
    boundWorkspace,
    bridge,
    workspace,
    mutate,
    safeBody,
    sendBridgeError,
    parseAndValidateClientId,
  } = deps;
  const buildWorkspaceCtx = createBuildWorkspaceCtx(boundWorkspace);
  // 【補足】ワークスペースが「信頼されていない（untrusted）」場合は 403 を返す。
  // `?.()` はオプショナル呼び出しで、関数が未指定なら undefined となり `!== false` で信頼扱いになる。
  // MCP サーバーは任意コマンドを起動し得るため、未信頼フォルダでは操作を拒否する（セキュリティ上の理由）。
  const requireTrusted = (res: Response): boolean => {
    if (deps.isWorkspaceTrusted?.() !== false) return true;
    res.status(403).json({
      error: 'Workspace is not trusted.',
      code: 'untrusted_workspace',
    });
    return false;
  };
  // 【補足】リクエスト受付時点のランタイム「世代（generation）」を捕捉し、その世代がまだ
  // 開いているかを検査する関数（assertGenerationOpen）を返す。
  // ワークスペースのランタイムは信頼状態の変更や再起動で作り直されることがあり、await の前後で
  // assertGenerationOpen() を呼ぶことで「古い世代のランタイムに対して処理・応答してしまう」ことを防ぐ。
  // 世代が閉じていれば 503 + Retry-After、未信頼なら 403 を返して null を返す。
  const captureTrustedGeneration = (res: Response): (() => void) | null => {
    const assertGenerationOpen =
      deps.captureGenerationAssertion?.() ?? (() => {});
    try {
      assertGenerationOpen();
    } catch {
      res.set('Retry-After', '1');
      res.status(503).json({
        error: 'Workspace runtime is not active.',
        code: 'workspace_runtime_unavailable',
      });
      return null;
    }
    if (!requireTrusted(res)) return null;
    return assertGenerationOpen;
  };

  // 【補足】POST /workspace/mcp/initialize: プライマリワークスペースの MCP サーバー群の初期化を開始する。
  // 非同期で進むため 202 Accepted を返す。
  app.post(
    '/workspace/mcp/initialize',
    mutate({ strict: true }),
    async (_req, res) => {
      const assertGenerationOpen = captureTrustedGeneration(res);
      if (!assertGenerationOpen) return;
      try {
        assertGenerationOpen();
        const result = await bridge.initializeWorkspaceMcp();
        assertGenerationOpen();
        res.status(202).json(result);
      } catch (err) {
        sendBridgeError(res, err, { route: 'POST /workspace/mcp/initialize' });
      }
    },
  );

  // 【補足】POST /workspace/mcp/reload: MCP 設定を再読み込みし、必要に応じて強制再接続する（202）。
  app.post(
    '/workspace/mcp/reload',
    mutate({ strict: true }),
    async (req, res) => {
      const assertGenerationOpen = captureTrustedGeneration(res);
      if (!assertGenerationOpen) return;
      const options = parseMcpReloadOptions(safeBody(req), res);
      if (!options) return;
      try {
        assertGenerationOpen();
        const result = await bridge.reloadWorkspaceMcp(options);
        assertGenerationOpen();
        res.status(202).json(result);
      } catch (err) {
        sendBridgeError(res, err, { route: 'POST /workspace/mcp/reload' });
      }
    },
  );

  // 【補足】POST /workspace/mcp/:server/restart: 指定 MCP サーバーを再起動する。
  // クエリ `?entryIndex=N` で同名サーバーの複数エントリのうち特定の 1 つだけを対象にでき、
  // 省略または "*" なら全エントリが対象。
  app.post(
    '/workspace/mcp/:server/restart',
    mutate({ strict: true }),
    async (req, res) => {
      const assertGenerationOpen = captureTrustedGeneration(res);
      if (!assertGenerationOpen) return;
      const serverName = req.params['server'];
      if (!serverName || typeof serverName !== 'string') {
        res.status(400).json({
          error: 'Server name path parameter is required',
          code: 'invalid_server_name',
        });
        return;
      }
      if (serverName.length > MAX_SERVER_NAME_LENGTH) {
        res.status(400).json({
          error: `Server name exceeds ${MAX_SERVER_NAME_LENGTH}-character limit`,
          code: 'invalid_server_name',
        });
        return;
      }
      const clientId = parseAndValidateClientId(req, res);
      if (clientId === null) return;

      // 【補足】entryIndex の厳密な検証。parseInt は "1abc" を 1 と解釈してしまうため、
      // String(parsed) !== candidate で「数値表記がそのまま一致する」ことまで確認している。
      let entryIndex: number | undefined;
      const rawEntryIndex = req.query['entryIndex'];
      if (rawEntryIndex !== undefined && rawEntryIndex !== '*') {
        const candidate =
          typeof rawEntryIndex === 'string' ? rawEntryIndex : undefined;
        const parsed =
          candidate !== undefined ? Number.parseInt(candidate, 10) : NaN;
        if (
          !Number.isInteger(parsed) ||
          parsed < 0 ||
          String(parsed) !== candidate
        ) {
          res.status(400).json({
            error:
              '`entryIndex` query parameter must be a non-negative integer or "*"',
            code: 'invalid_entry_index',
          });
          return;
        }
        entryIndex = parsed;
      }
      try {
        assertGenerationOpen();
        const ctx = buildWorkspaceCtx(
          'POST /workspace/mcp/:server/restart',
          clientId,
        );
        const result = await workspace.restartMcpServer(
          ctx,
          serverName,
          entryIndex !== undefined ? { entryIndex } : undefined,
        );
        assertGenerationOpen();
        res.status(200).json(result);
      } catch (err) {
        sendBridgeError(res, err, {
          route: 'POST /workspace/mcp/:server/restart',
        });
      }
    },
  );

  // 【補足】approve/enable/disable/authenticate/clear-auth の 5 アクションを同じ処理でまとめて登録する。
  // `as const` によりタプルの要素がリテラル型として推論され、bridge.manageMcpServer() の
  // アクション引数の型（文字列リテラルのユニオン型）に一致する（Java の enum に近い役割）。
  for (const [routeAction, bridgeAction] of [
    ['approve', 'approve'],
    ['enable', 'enable'],
    ['disable', 'disable'],
    ['authenticate', 'authenticate'],
    ['clear-auth', 'clear-auth'],
  ] as const) {
    app.post(
      `/workspace/mcp/:server/${routeAction}`,
      mutate({ strict: true }),
      async (req, res) => {
        const assertGenerationOpen = captureTrustedGeneration(res);
        if (!assertGenerationOpen) return;
        const serverName = req.params['server'];
        if (!serverName || typeof serverName !== 'string') {
          res.status(400).json({
            error: 'Server name path parameter is required',
            code: 'invalid_server_name',
          });
          return;
        }
        if (serverName.length > MAX_SERVER_NAME_LENGTH) {
          res.status(400).json({
            error: `Server name exceeds ${MAX_SERVER_NAME_LENGTH}-character limit`,
            code: 'invalid_server_name',
          });
          return;
        }
        const clientId = parseAndValidateClientId(req, res);
        if (clientId === null) return;
        try {
          assertGenerationOpen();
          const result = await bridge.manageMcpServer(
            serverName,
            bridgeAction,
            clientId,
          );
          assertGenerationOpen();
          res.status(200).json(result);
        } catch (err) {
          sendBridgeError(res, err, {
            route: `POST /workspace/mcp/:server/${routeAction}`,
          });
        }
      },
    );
  }

  // 【補足】POST /workspace/mcp/servers: 設定ファイルに書かず、実行中ランタイムにだけ MCP サーバーを
  // 追加する（ランタイム MCP）。誰が追加したかを記録・通知するため X-Qwen-Client-Id が必須。
  app.post(
    '/workspace/mcp/servers',
    mutate({ strict: true }),
    async (req, res) => {
      const assertGenerationOpen = captureTrustedGeneration(res);
      if (!assertGenerationOpen) return;
      const body = safeBody(req);
      const name = body['name'];
      if (!validateMcpRuntimeServerName(name, res)) return;
      const config = body['config'];
      if (
        typeof config !== 'object' ||
        config === null ||
        Array.isArray(config)
      ) {
        res.status(400).json({
          error: '`config` must be a non-null object',
          code: 'missing_required_field',
          field: 'config',
        });
        return;
      }
      const clientId = parseAndValidateClientId(req, res);
      if (clientId === null) return;
      if (!clientId) {
        res.status(400).json({
          error:
            '`X-Qwen-Client-Id` header is required for runtime MCP mutation',
          code: 'missing_client_id',
        });
        return;
      }
      try {
        assertGenerationOpen();
        const result = await bridge.addRuntimeMcpServer(
          name,
          config as Record<string, unknown>,
          clientId,
        );
        assertGenerationOpen();
        res.status(200).json(result);
      } catch (err) {
        sendBridgeError(res, err, {
          route: 'POST /workspace/mcp/servers',
        });
      }
    },
  );

  // 【補足】DELETE /workspace/mcp/servers/:name: ランタイム追加した MCP サーバーを削除する。
  app.delete(
    '/workspace/mcp/servers/:name',
    mutate({ strict: true }),
    async (req, res) => {
      const assertGenerationOpen = captureTrustedGeneration(res);
      if (!assertGenerationOpen) return;
      const name = req.params['name'] ?? '';
      if (!validateMcpRuntimeServerName(name, res)) return;
      const clientId = parseAndValidateClientId(req, res);
      if (clientId === null) return;
      if (!clientId) {
        res.status(400).json({
          error:
            '`X-Qwen-Client-Id` header is required for runtime MCP mutation',
          code: 'missing_client_id',
        });
        return;
      }
      try {
        assertGenerationOpen();
        const result = await bridge.removeRuntimeMcpServer(name, clientId);
        assertGenerationOpen();
        res.status(200).json(result);
      } catch (err) {
        sendBridgeError(res, err, {
          route: 'DELETE /workspace/mcp/servers/:name',
        });
      }
    },
  );
}

// 【補足】URL の :workspace（ワークスペース ID または絶対パス）からアクティブなランタイムを解決し、
// さらに信頼済みであることを確認する。失敗時は既に 400/403/503 を送信済みで null を返す。
// プライマリランタイムへのフォールバックはしない（別ワークスペースを誤操作しないため）。
function resolveTrustedMcpRuntime(
  registry: WorkspaceRegistry,
  req: Request,
  res: Response,
): WorkspaceRuntime | null {
  const runtime = resolveWorkspaceRuntimeFromParam(registry, req, res);
  if (!runtime) return null;
  return requireTrustedWorkspaceRuntime(runtime, res) ? runtime : null;
}

// 【補足】複数形 `/workspaces/:workspace/mcp/...` 版の登録関数。処理内容は単数形と同じだが、
// 対象ランタイム・bridge・workspaceService を registry から解決したものに差し替えている。
// 世代チェックは captureTrustedGeneration の代わりに runtime.generationGuard?.assertOpen() を使う。
// deps の型は `Pick<...> & {...}`（既存インターフェースから一部プロパティだけ取り出し、追加プロパティと交差）。
export function registerWorkspaceQualifiedMcpControlRoutes(
  app: Application,
  deps: Pick<
    RegisterWorkspaceMcpControlRoutesDeps,
    'mutate' | 'safeBody' | 'sendBridgeError'
  > & {
    workspaceRegistry: WorkspaceRegistry;
  },
): void {
  app.post(
    '/workspaces/:workspace/mcp/initialize',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveTrustedMcpRuntime(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return;
      const route = 'POST /workspaces/:workspace/mcp/initialize';
      try {
        runtime.generationGuard?.assertOpen();
        const result = await runtime.bridge.initializeWorkspaceMcp();
        runtime.generationGuard?.assertOpen();
        res.status(202).json(result);
      } catch (err) {
        deps.sendBridgeError(res, err, { route });
      }
    },
  );

  app.post(
    '/workspaces/:workspace/mcp/reload',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveTrustedMcpRuntime(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return;
      const options = parseMcpReloadOptions(deps.safeBody(req), res);
      if (!options) return;
      const route = 'POST /workspaces/:workspace/mcp/reload';
      try {
        runtime.generationGuard?.assertOpen();
        const result = await runtime.bridge.reloadWorkspaceMcp(options);
        runtime.generationGuard?.assertOpen();
        res.status(202).json(result);
      } catch (err) {
        deps.sendBridgeError(res, err, { route });
      }
    },
  );

  app.post(
    '/workspaces/:workspace/mcp/:server/restart',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveTrustedMcpRuntime(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return;
      const serverName = req.params['server'];
      if (!serverName || typeof serverName !== 'string') {
        res.status(400).json({
          error: 'Server name path parameter is required',
          code: 'invalid_server_name',
        });
        return;
      }
      if (serverName.length > MAX_SERVER_NAME_LENGTH) {
        res.status(400).json({
          error: `Server name exceeds ${MAX_SERVER_NAME_LENGTH}-character limit`,
          code: 'invalid_server_name',
        });
        return;
      }
      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        runtime.bridge,
      );
      if (clientId === null) return;
      const rawEntryIndex = req.query['entryIndex'];
      let entryIndex: number | undefined;
      if (rawEntryIndex !== undefined && rawEntryIndex !== '*') {
        const candidate =
          typeof rawEntryIndex === 'string' ? rawEntryIndex : undefined;
        const parsed =
          candidate !== undefined ? Number.parseInt(candidate, 10) : NaN;
        if (
          !Number.isInteger(parsed) ||
          parsed < 0 ||
          String(parsed) !== candidate
        ) {
          res.status(400).json({
            error:
              '`entryIndex` query parameter must be a non-negative integer or "*"',
            code: 'invalid_entry_index',
          });
          return;
        }
        entryIndex = parsed;
      }
      const route = 'POST /workspaces/:workspace/mcp/:server/restart';
      try {
        runtime.generationGuard?.assertOpen();
        const ctx = createBuildWorkspaceCtx(runtime.workspaceCwd)(
          route,
          clientId,
        );
        const result = await runtime.workspaceService.restartMcpServer(
          ctx,
          serverName,
          entryIndex !== undefined ? { entryIndex } : undefined,
        );
        runtime.generationGuard?.assertOpen();
        res.status(200).json(result);
      } catch (err) {
        deps.sendBridgeError(res, err, { route });
      }
    },
  );

  for (const [routeAction, bridgeAction] of [
    ['approve', 'approve'],
    ['enable', 'enable'],
    ['disable', 'disable'],
    ['authenticate', 'authenticate'],
    ['clear-auth', 'clear-auth'],
  ] as const) {
    app.post(
      `/workspaces/:workspace/mcp/:server/${routeAction}`,
      deps.mutate({ strict: true }),
      async (req, res) => {
        const runtime = resolveTrustedMcpRuntime(
          deps.workspaceRegistry,
          req,
          res,
        );
        if (!runtime) return;
        const serverName = req.params['server'];
        if (!serverName || typeof serverName !== 'string') {
          res.status(400).json({
            error: 'Server name path parameter is required',
            code: 'invalid_server_name',
          });
          return;
        }
        if (serverName.length > MAX_SERVER_NAME_LENGTH) {
          res.status(400).json({
            error: `Server name exceeds ${MAX_SERVER_NAME_LENGTH}-character limit`,
            code: 'invalid_server_name',
          });
          return;
        }
        const clientId = parseAndValidateWorkspaceClientId(
          req,
          res,
          runtime.bridge,
        );
        if (clientId === null) return;
        const route = `POST /workspaces/:workspace/mcp/:server/${routeAction}`;
        try {
          runtime.generationGuard?.assertOpen();
          const result = await runtime.bridge.manageMcpServer(
            serverName,
            bridgeAction,
            clientId,
          );
          runtime.generationGuard?.assertOpen();
          res.status(200).json(result);
        } catch (err) {
          deps.sendBridgeError(res, err, { route });
        }
      },
    );
  }

  app.post(
    '/workspaces/:workspace/mcp/servers',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveTrustedMcpRuntime(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return;
      const body = deps.safeBody(req);
      const name = body['name'];
      if (!validateMcpRuntimeServerName(name, res)) return;
      const config = body['config'];
      if (
        typeof config !== 'object' ||
        config === null ||
        Array.isArray(config)
      ) {
        res.status(400).json({
          error: '`config` must be a non-null object',
          code: 'missing_required_field',
          field: 'config',
        });
        return;
      }
      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        runtime.bridge,
      );
      if (clientId === null) return;
      if (!clientId) {
        res.status(400).json({
          error:
            '`X-Qwen-Client-Id` header is required for runtime MCP mutation',
          code: 'missing_client_id',
        });
        return;
      }
      const route = 'POST /workspaces/:workspace/mcp/servers';
      try {
        runtime.generationGuard?.assertOpen();
        const result = await runtime.bridge.addRuntimeMcpServer(
          name,
          config as Record<string, unknown>,
          clientId,
        );
        runtime.generationGuard?.assertOpen();
        res.status(200).json(result);
      } catch (err) {
        deps.sendBridgeError(res, err, { route });
      }
    },
  );

  app.delete(
    '/workspaces/:workspace/mcp/servers/:name',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveTrustedMcpRuntime(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return;
      const name = req.params['name'] ?? '';
      if (!validateMcpRuntimeServerName(name, res)) return;
      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        runtime.bridge,
      );
      if (clientId === null) return;
      if (!clientId) {
        res.status(400).json({
          error:
            '`X-Qwen-Client-Id` header is required for runtime MCP mutation',
          code: 'missing_client_id',
        });
        return;
      }
      const route = 'DELETE /workspaces/:workspace/mcp/servers/:name';
      try {
        runtime.generationGuard?.assertOpen();
        const result = await runtime.bridge.removeRuntimeMcpServer(
          name,
          clientId,
        );
        runtime.generationGuard?.assertOpen();
        res.status(200).json(result);
      } catch (err) {
        deps.sendBridgeError(res, err, { route });
      }
    },
  );
}
