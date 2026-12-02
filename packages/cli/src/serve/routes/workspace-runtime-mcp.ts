/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// qwen serve デーモンで「ワークスペースランタイム上の MCP（Model Context Protocol）サーバー」を
// 参照・操作する REST API を登録する。単数形 `/workspace/runtime/mcp...`（primary 固定）と
// 複数形 `/workspaces/:workspace/runtime/mcp...` の両方を同じ実装（registerFor）で登録する。
// - GET  .../runtime/mcp                       … MCP 全体の状態（各サーバーの接続状態など）
// - GET  .../runtime/mcp/:server/tools         … 指定サーバーが提供するツール一覧
// - GET  .../runtime/mcp/:server/resources     … 指定サーバーが提供するリソース一覧
// - POST .../runtime/mcp/reload                … MCP 設定の再読み込み（強制再接続オプションあり）
// - POST .../runtime/mcp/:server/restart       … 指定サーバーの再起動（entryIndex で個別エントリ指定可）
// - POST .../runtime/mcp/:server/{approve|authenticate|clear-auth} … 承認・OAuth 認証・認証情報の消去
// 変更系はすべて strict（運用者権限必須）で、WorkspaceRuntimeCoordinator.runMcpRuntimeMutation() により
// MCP 作業キューに直列化して実行する（同時に複数の再読み込み・再起動が走らないようにするため）。
// 呼び出し元: packages/cli/src/serve/server.ts の registerWorkspaceRuntimeMcpRoutes(app, {...})。
// 関連: routes/workspace-mcp-control.ts（別系統の MCP 制御 API）。

import type { Application, Request, RequestHandler, Response } from 'express';
import type { SendBridgeError } from '../server/error-response.js';
import {
  createBuildWorkspaceCtx,
  MAX_SERVER_NAME_LENGTH,
} from '../server/request-helpers.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendWorkspaceRuntimeUnavailable,
} from '../workspace-route-runtime.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { getWorkspaceRuntimeCoordinatorIfSupported } from '../workspace-runtime-coordinator.js';

interface WorkspaceRuntimeMcpRoutesDeps {
  workspaceRegistry: WorkspaceRegistry;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  sendBridgeError: SendBridgeError;
}

// 【補足】リクエストから対象ランタイムを決める関数の型。解決できなければエラー応答を書いて null を返す。
type ResolveRuntime = (req: Request, res: Response) => WorkspaceRuntime | null;

// 【補足】URL の `:server` パラメーター（MCP サーバー名）を検証する。
// 空文字・256 文字超・`__proto__` / `constructor` / `prototype` を拒否する。後者はサーバー名を
// オブジェクトのキーとして使ったときのプロトタイプ汚染（prototype pollution）を防ぐため。
// 戻り値型 `name is string` は型述語（type predicate）で、true を返した後の呼び出し側では
// name が string 型として扱える（Java の instanceof パターンマッチに近い型の絞り込み）。
function validateRuntimeServerName(
  name: unknown,
  res: Response,
): name is string {
  if (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= MAX_SERVER_NAME_LENGTH &&
    name !== '__proto__' &&
    name !== 'constructor' &&
    name !== 'prototype'
  )
    return true;
  res.status(400).json({
    error:
      name === '__proto__' || name === 'constructor' || name === 'prototype'
        ? 'Server name must not be a reserved JS property name'
        : typeof name === 'string' && name.length > 0
          ? `Server name exceeds ${MAX_SERVER_NAME_LENGTH}-character limit`
          : 'Server name is required and must be a non-empty string',
    code: 'invalid_server_name',
  });
  return false;
}

// 【補足】ランタイムのライフサイクル管理用コーディネーターを取得する。非対応なら 501 を返して undefined。
function requireRuntimeCoordinator(runtime: WorkspaceRuntime, res: Response) {
  const coordinator = getWorkspaceRuntimeCoordinatorIfSupported(runtime);
  if (coordinator) return coordinator;
  res.status(501).json({
    error: 'Workspace runtime lifecycle is not supported',
    code: 'workspace_runtime_not_supported',
  });
  return undefined;
}

// 【補足】reload の本文を検証する。
// - forceReconnectAll: boolean（全サーバーを強制再接続）
// - forceReconnectWhich: 空でない文字列の配列（指定サーバーだけ強制再接続）
// forceReconnectAll: true と forceReconnectWhich の同時指定は矛盾するので 400。不正なら 400 を返して null、正常なら指定された項目だけを持つ
// オブジェクトを返す（条件付きスプレッド `...(cond ? {} : {...})` で未指定のキーを含めない）。
function parseReloadOptions(body: Record<string, unknown>, res: Response) {
  const forceReconnectAll = body['forceReconnectAll'];
  const forceReconnectWhich = body['forceReconnectWhich'];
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
  if (
    forceReconnectWhich !== undefined &&
    (!Array.isArray(forceReconnectWhich) ||
      forceReconnectWhich.some(
        (name) => typeof name !== 'string' || name.length === 0,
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
      error: 'Reconnect options cannot be combined',
      code: 'conflicting_force_reconnect_options',
    });
    return null;
  }
  return {
    ...(forceReconnectAll === undefined ? {} : { forceReconnectAll }),
    ...(forceReconnectWhich === undefined
      ? {}
      : { forceReconnectWhich: forceReconnectWhich as string[] }),
  };
}

// 【補足】クエリ `entryIndex` を解釈する。戻り値は 3 状態:
// - undefined: 未指定または "*"（全エントリが対象）
// - number: 0 以上の整数（同名サーバーの何番目の設定エントリかを指定）
// - null: 不正値（400 応答済み）。`String(value) !== raw` で "01" や "1abc" のような表記も弾く
function parseEntryIndex(
  req: Request,
  res: Response,
): number | undefined | null {
  const raw = req.query['entryIndex'];
  if (raw === undefined || raw === '*') return undefined;
  const value = typeof raw === 'string' ? Number.parseInt(raw, 10) : NaN;
  if (!Number.isInteger(value) || value < 0 || String(value) !== raw) {
    res.status(400).json({
      error: '`entryIndex` must be a non-negative integer or "*"',
      code: 'invalid_entry_index',
    });
    return null;
  }
  return value;
}

function registerFor(
  app: Application,
  base: string,
  resolveRuntime: ResolveRuntime,
  deps: WorkspaceRuntimeMcpRoutesDeps,
): void {
  // 【補足】参照系（GET）は mutate ゲートを通さない。状態取得は workspaceService 経由、
  // ツール/リソース一覧は ACP ブリッジ経由で子プロセスに問い合わせる。
  app.get(`${base}/runtime/mcp`, async (req, res) => {
    const runtime = resolveRuntime(req, res);
    if (!runtime) return;
    const route = `GET ${base}/runtime/mcp`;
    try {
      res
        .status(200)
        .json(
          await runtime.workspaceService.getWorkspaceMcpStatus(
            createBuildWorkspaceCtx(runtime.workspaceCwd)(route),
          ),
        );
    } catch (error) {
      deps.sendBridgeError(res, error, { route });
    }
  });

  app.get(`${base}/runtime/mcp/:server/tools`, async (req, res) => {
    const runtime = resolveRuntime(req, res);
    if (!runtime) return;
    const serverName = req.params['server'];
    if (!validateRuntimeServerName(serverName, res)) return;
    const route = `GET ${base}/runtime/mcp/:server/tools`;
    try {
      res
        .status(200)
        .json(await runtime.bridge.getWorkspaceMcpToolsStatus(serverName));
    } catch (error) {
      deps.sendBridgeError(res, error, { route });
    }
  });

  app.get(`${base}/runtime/mcp/:server/resources`, async (req, res) => {
    const runtime = resolveRuntime(req, res);
    if (!runtime) return;
    const serverName = req.params['server'];
    if (!validateRuntimeServerName(serverName, res)) return;
    const route = `GET ${base}/runtime/mcp/:server/resources`;
    try {
      res
        .status(200)
        .json(await runtime.bridge.getWorkspaceMcpResourcesStatus(serverName));
    } catch (error) {
      deps.sendBridgeError(res, error, { route });
    }
  });

  app.post(
    `${base}/runtime/mcp/reload`,
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveRuntime(req, res);
      if (!runtime) return;
      const coordinator = requireRuntimeCoordinator(runtime, res);
      if (!coordinator) return;
      const options = parseReloadOptions(deps.safeBody(req), res);
      if (!options) return;
      const route = `POST ${base}/runtime/mcp/reload`;
      try {
        // 【補足】MCP 変更はコーディネーターのキューで直列化する。ランタイムが停止中なら先に起動（preheat）される。
        // 完了後の generationGuard?.assertOpen() は、処理中にワークスペースの世代が変わっていない
        // （削除・再登録されていない）ことを確認し、変わっていれば例外にして古い結果を返さないための検査。
        const result = await coordinator.runMcpRuntimeMutation(() =>
          runtime.bridge.reloadWorkspaceMcp(options),
        );
        runtime.generationGuard?.assertOpen();
        res.status(200).json(result);
      } catch (error) {
        deps.sendBridgeError(res, error, { route });
      }
    },
  );

  app.post(
    `${base}/runtime/mcp/:server/restart`,
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveRuntime(req, res);
      if (!runtime) return;
      const coordinator = requireRuntimeCoordinator(runtime, res);
      if (!coordinator) return;
      const serverName = req.params['server'];
      if (!validateRuntimeServerName(serverName, res)) return;
      const entryIndex = parseEntryIndex(req, res);
      if (entryIndex === null) return;
      const route = `POST ${base}/runtime/mcp/:server/restart`;
      try {
        const result = await coordinator.runMcpRuntimeMutation(() =>
          runtime.workspaceService.restartMcpServer(
            createBuildWorkspaceCtx(runtime.workspaceCwd)(route),
            serverName,
            entryIndex === undefined ? undefined : { entryIndex },
          ),
        );
        runtime.generationGuard?.assertOpen();
        res.status(200).json(result);
      } catch (error) {
        deps.sendBridgeError(res, error, { route });
      }
    },
  );

  // 【補足】approve（サーバー利用の承認）/ authenticate（OAuth 等の認証開始）/ clear-auth（保存済み認証情報の削除）
  // は処理の形が同じなので、ループで 3 ルートを登録する。`as const` により action の型が
  // 'approve' | 'authenticate' | 'clear-auth' のリテラルユニオン型になり、manageMcpServer() の引数型と合う。
  for (const action of ['approve', 'authenticate', 'clear-auth'] as const) {
    app.post(
      `${base}/runtime/mcp/:server/${action}`,
      deps.mutate({ strict: true }),
      async (req, res) => {
        const runtime = resolveRuntime(req, res);
        if (!runtime) return;
        const coordinator = requireRuntimeCoordinator(runtime, res);
        if (!coordinator) return;
        const serverName = req.params['server'];
        if (!validateRuntimeServerName(serverName, res)) return;
        const route = `POST ${base}/runtime/mcp/:server/${action}`;
        try {
          const result = await coordinator.runMcpRuntimeMutation(() =>
            runtime.bridge.manageMcpServer(serverName, action, undefined),
          );
          runtime.generationGuard?.assertOpen();
          res.status(200).json(result);
        } catch (error) {
          deps.sendBridgeError(res, error, { route });
        }
      },
    );
  }
}

// 【補足】単数形（primary ワークスペース）と複数形（:workspace 指定）の 2 系統を登録する公開関数。
// どちらも未信頼ワークスペースには 403 を返す。
export function registerWorkspaceRuntimeMcpRoutes(
  app: Application,
  deps: WorkspaceRuntimeMcpRoutesDeps,
): void {
  registerFor(
    app,
    '/workspace',
    (_req, res) => {
      const entry = deps.workspaceRegistry.primaryEntry;
      const runtime =
        entry.state === 'active' ? entry.current?.runtime : undefined;
      if (!runtime) {
        sendWorkspaceRuntimeUnavailable(res, entry);
        return null;
      }
      return requireTrustedWorkspaceRuntime(runtime, res) ? runtime : null;
    },
    deps,
  );
  registerFor(
    app,
    '/workspaces/:workspace',
    (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      return runtime && requireTrustedWorkspaceRuntime(runtime, res)
        ? runtime
        : null;
    },
    deps,
  );
}
