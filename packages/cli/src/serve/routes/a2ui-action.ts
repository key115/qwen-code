/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A2UI action inbound endpoint (the upstream half of A2UI-over-MCP).
 *
 * `POST /session/:id/a2ui-action`: web clients post user interactions on an
 * A2UI surface (`{name, surfaceId, context}`) to the daemon, which proxies
 * them to the UI MCP server's standard `action` tool (clients never talk to
 * MCP directly). Continuation A2UI commands returned by the tool
 * (EmbeddedResource, mimeType=application/a2ui+json) are sent back
 * synchronously in the HTTP response as `{commands, fallback}`.
 *
 * UI-server discovery order:
 *  1. the daemon's workspace MCP status (injected via getMcpServers) — this
 *     covers servers registered at runtime via POST /workspace/mcp/servers;
 *     any server whose name contains "a2ui" is a candidate, connected first;
 *  2. fallback: `mcpServers` in the workspace `.qwen/settings.json` (when the
 *     daemon status is unavailable).
 * Transports: stdio (command/args) and streamable HTTP (httpUrl). Legacy SSE
 * (`url`) is intentionally unsupported.
 * Each action spawns a one-shot client (the tool is stateless; a direct
 * per-call connection is the most robust option).
 *
 * 日本語
 * A2UI アクションの受信エンドポイント（A2UI-over-MCP の上り方向の半分）。
 *
 * `POST /session/:id/a2ui-action`: Web クライアントは A2UI サーフェス上のユーザー操作
 * （`{name, surfaceId, context}`）をデーモンに送り、デーモンはそれを UI 用 MCP サーバーの標準 `action`
 * ツールへ中継する（クライアントが MCP と直接通信することはない）。ツールが返す継続 A2UI コマンド
 * （EmbeddedResource、mimeType=application/a2ui+json）は、HTTP レスポンスの `{commands, fallback}` として
 * 同期的に返される。
 *
 * UI サーバーの探索順序:
 *  1. デーモンのワークスペース MCP 状態（getMcpServers で注入）— POST /workspace/mcp/servers で実行時に
 *     登録されたサーバーも含む。名前に "a2ui" を含むサーバーが候補で、接続済みのものを優先する。
 *  2. フォールバック: ワークスペースの `.qwen/settings.json` の `mcpServers`（デーモン状態が取得できない場合）。
 * トランスポート: stdio（command/args）と Streamable HTTP（httpUrl）。旧来の SSE（`url`）は意図的に非対応。
 * アクションごとに使い捨て（one-shot）のクライアントを起動する（ツールはステートレスなので、呼び出しごとの
 * 直接接続が最も堅牢）。
 *
 * 【補足】登録元: packages/cli/src/serve/server.ts の registerA2uiActionRoutes() 呼び出し。
 * A2UI は、エージェントが UI 部品（フォーム・ボタン等）を宣言的に送ってクライアントに描画させる仕組み。
 */

import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { Application, Request, RequestHandler, Response } from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { QWEN_SERVER_TOKEN_ENV } from '../channel-worker-env.js';
import { snapshotProcessEnv } from '../env-snapshot.js';
import {
  sendGenerationClosedError,
  sendUntrustedWorkspaceResponse,
} from '../workspace-route-runtime.js';

const A2UI_MIME = 'application/a2ui+json';
// Standard action-tool name from the official A2UI-over-MCP guide
// (a2ui.org/guides/a2ui_over_mcp).
//
// 日本語
// 公式 A2UI-over-MCP ガイド（a2ui.org/guides/a2ui_over_mcp）で定められた標準のアクションツール名。
const ACTION_TOOL = 'action';
const CALL_TIMEOUT_MS = 15_000;
// 【補足】stdio で起動する MCP サーバーの環境変数から除去するキー。デーモンの認証トークン
// （QWEN_SERVER_TOKEN_ENV）を子プロセスに漏らさないため。
const SCRUBBED_STDIO_ENV_KEYS: ReadonlySet<string> = new Set([
  QWEN_SERVER_TOKEN_ENV,
]);

// 【補足】MCP サーバー設定のうち、本ファイルが使う最小限の形（stdio なら command/args/env/cwd、HTTP なら httpUrl）。
export interface McpServerConfigLike {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  httpUrl?: string;
  cwd?: string;
}

// 【補足】デーモンの MCP 状態一覧の 1 行分（サーバー名・接続状態・設定）。
export interface McpServerCell {
  name: string;
  mcpStatus?: string;
  config?: McpServerConfigLike;
}

// 【補足】クライアントから受け取り action ツールに渡す引数と、ツール結果から抽出した返却値
// （commands: 継続 A2UI コマンド配列または null、fallback: テキストでの代替表示）。
export interface A2uiActionArgs {
  name: string;
  surfaceId?: string;
  context?: Record<string, unknown>;
}

export interface A2uiActionResult {
  commands: unknown[] | null;
  fallback: string;
}

// 【補足】MCP の callTool 結果のうち、本ファイルが参照する部分だけを表す型。
export interface A2uiToolResult {
  isError?: boolean;
  content?: Array<{
    type: string;
    text?: string;
    resource?: { mimeType?: string; text?: string };
  }>;
}

// 【補足】registerA2uiActionRoutes() のオプション。mutate は変更系ルート用の共通ミドルウェア（認証等）を返し、
// safeBody は安全に JSON ボディを取り出す関数。isWorkspaceTrusted / captureGenerationAssertion は
// ワークスペースの信頼状態とランタイム世代の確認用（server.ts から注入）。
interface RegisterA2uiActionRoutesOptions {
  boundWorkspace: string;
  mutate: () => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  /** Workspace MCP status from the daemon (includes runtime-registered servers). （デーモンから得るワークスペースの MCP 状態（実行時に登録されたサーバーを含む）。） */
  getMcpServers: () => Promise<McpServerCell[]>;
  /** Injectable for unit tests; defaults to the real one-shot MCP call. （ユニットテスト用に差し替え可能。既定は実際の one-shot MCP 呼び出し。） */
  callAction?: (
    cfg: McpServerConfigLike,
    args: A2uiActionArgs,
  ) => Promise<A2uiActionResult>;
  env?: Readonly<Record<string, string | undefined>>;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
}

/** Exported for unit testing. （ユニットテストのためにエクスポートしている。） */
// 【補足】設定が実際に接続可能な形か判定する: httpUrl があれば http/https の URL であること、
// 無ければ空でない command があること。
export function usableServerConfig(cfg?: McpServerConfigLike): boolean {
  if (!cfg) return false;
  if (typeof cfg.httpUrl === 'string') {
    try {
      const parsed = new URL(cfg.httpUrl);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }
  return typeof cfg.command === 'string' && cfg.command.trim().length > 0;
}

/**
 * Fallback: read the workspace settings file directly (when the daemon
 * status is unavailable). Exported for unit testing.
 *
 * 日本語
 * フォールバック: ワークスペースの設定ファイルを直接読む（デーモン状態が取得できない場合）。
 * ユニットテストのためにエクスポートしている。
 */
export async function findFromSettingsFile(
  workspaceCwd: string,
): Promise<McpServerConfigLike | null> {
  try {
    const raw = await fsp.readFile(
      path.join(workspaceCwd, '.qwen', 'settings.json'),
      'utf8',
    );
    const settings = JSON.parse(raw) as {
      mcpServers?: Record<string, McpServerConfigLike>;
    };
    for (const [name, cfg] of Object.entries(settings.mcpServers ?? {})) {
      if (name.toLowerCase().includes('a2ui') && usableServerConfig(cfg)) {
        return cfg;
      }
    }
  } catch {
    /* Missing/unparseable settings file -> treated as not configured. （設定ファイルが無い／解析できない -> 未設定として扱う。） */
  }
  return null;
}

/** Build a one-shot transport from the config shape: stdio (command) or streamable HTTP (httpUrl). （設定の形から使い捨てのトランスポートを作る: stdio（command）または Streamable HTTP（httpUrl）。） */
export function buildTransport(
  cfg: McpServerConfigLike,
  baseEnv: Readonly<Record<string, string | undefined>> = snapshotProcessEnv(),
): Transport {
  if (typeof cfg.httpUrl === 'string') {
    return new StreamableHTTPClientTransport(new URL(cfg.httpUrl));
  }
  return new StdioClientTransport({
    command: cfg.command!,
    args: cfg.args ?? [],
    // Passing `env` prevents the SDK from reading live process.env while
    // keeping daemon MCP stdio behavior aligned with the core CLI client.
    //
    // 日本語
    // `env` を明示的に渡すことで、SDK が実行中の process.env を読むのを防ぎつつ、
    // デーモンの MCP stdio の挙動をコア CLI のクライアントと揃える。
    env: buildStdioServerEnv(baseEnv, cfg.env),
    cwd: cfg.cwd,
  });
}

// 【補足】stdio MCP サーバー用の環境変数を組み立てる。ベース環境から未定義値・bash のエクスポート関数
// （BASH_FUNC_* や "()" で始まる値: Shellshock 系の悪用対策【推測】）・秘匿キーを除き、サーバー固有 env を
// 上書きマージした後、秘匿キーを再度確実に削除する（サーバー設定側で指定されても渡さない）。
function buildStdioServerEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  serverEnv: Record<string, string> | undefined,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (
      value !== undefined &&
      !key.startsWith('BASH_FUNC_') &&
      !value.startsWith('()') &&
      !SCRUBBED_STDIO_ENV_KEYS.has(key)
    ) {
      env[key] = value;
    }
  }
  const merged = { ...env, ...(serverEnv ?? {}) };
  for (const key of SCRUBBED_STDIO_ENV_KEYS) {
    delete merged[key];
  }
  return merged;
}

/** Exported for unit testing the MCP content normalization rules. （MCP コンテンツの正規化ルールをユニットテストするためにエクスポートしている。） */
// 【補足】ツール結果から、最初の application/a2ui+json リソースを継続コマンドとして、テキストブロックを
// 連結して fallback として取り出す。isError のときはテキストを集めて例外にする。
export function extractA2uiActionResult(
  result: A2uiToolResult,
): A2uiActionResult {
  if (result.isError) {
    const errMsg = (result.content ?? [])
      .filter(
        (b): b is { type: string; text: string } =>
          b.type === 'text' && typeof b.text === 'string',
      )
      .map((b) => b.text)
      .join('');
    throw new Error(
      `a2ui action tool returned error: ${errMsg || 'unknown error'}`,
    );
  }

  let commands: unknown[] | null = null;
  let fallback = '';
  for (const block of result.content ?? []) {
    if (
      commands === null &&
      block.type === 'resource' &&
      block.resource?.mimeType === A2UI_MIME &&
      typeof block.resource.text === 'string'
    ) {
      // Single-block semantics: the first a2ui+json resource wins; further
      // resource blocks are ignored while text blocks keep accumulating.
      //
      // 日本語
      // 単一ブロックのセマンティクス: 最初の a2ui+json リソースが採用され、それ以降のリソースブロックは
      // 無視される。一方テキストブロックは引き続き蓄積される。
      try {
        const parsed = JSON.parse(block.resource.text);
        if (Array.isArray(parsed)) commands = parsed;
      } catch {
        /* Invalid JSON -> treated as no continuation frame. （不正な JSON -> 継続フレーム無しとして扱う。） */
      }
    } else if (block.type === 'text' && typeof block.text === 'string') {
      fallback += block.text;
    }
  }
  return { commands, fallback };
}

/** Call the UI MCP server's action tool directly and extract the A2UI continuation commands plus fallback text. （UI 用 MCP サーバーの action ツールを直接呼び出し、A2UI の継続コマンドと代替テキストを取り出す。） */
// 【補足】接続とツール呼び出しはそれぞれ 15 秒でタイムアウトする。finally で必ずトランスポートと
// クライアントを閉じ、子プロセスやソケットを残さない。
export async function callA2uiAction(
  cfg: McpServerConfigLike,
  args: A2uiActionArgs,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<A2uiActionResult> {
  const transport = buildTransport(cfg, env);
  const client = new Client({ name: 'qwen-serve-a2ui', version: '0.0.1' });
  try {
    await client.connect(transport, { timeout: CALL_TIMEOUT_MS });
    const result = (await client.callTool(
      { name: ACTION_TOOL, arguments: { ...args } },
      undefined,
      { timeout: CALL_TIMEOUT_MS },
    )) as A2uiToolResult;
    return extractA2uiActionResult(result);
  } finally {
    // Close the transport explicitly as well: client.close() alone may not
    // reap a spawned stdio child when connect() failed mid-handshake.
    //
    // 日本語
    // トランスポートも明示的に閉じる: ハンドシェイク途中で connect() が失敗した場合、client.close() だけでは
    // 起動した stdio の子プロセスが回収されないことがあるため。
    await transport.close().catch(() => {});
    await client.close().catch(() => {});
  }
}

// 【補足】POST /session/:id/a2ui-action ルートを登録する。処理の流れ:
// 1. ワークスペースが信頼されていなければ拒否し、ランタイム世代（generation）がまだ有効か確認する。
//    （mutate() ミドルウェアは server.ts から渡される変更系ルート共通の前処理）
// 2. ボディから name（必須）・surfaceId・context を取り出す。
// 3. UI 用 MCP サーバー設定を探す（デーモン状態 → 設定ファイル）。見つからなければ 503。
// 4. action ツールを呼び、結果を 200 で返す。失敗時は詳細をログに出し、クライアントには 502 の汎用メッセージ。
// 各 await の後で assertGenerationOpen() を呼ぶのは、待機中にワークスペースが閉じられた/差し替えられた場合に
// 古いランタイムの結果を返さないため。
export function registerA2uiActionRoutes(
  app: Application,
  opts: RegisterA2uiActionRoutesOptions,
): void {
  const { boundWorkspace, mutate, safeBody, getMcpServers } = opts;
  const callAction =
    opts.callAction ??
    ((cfg: McpServerConfigLike, args: A2uiActionArgs) =>
      callA2uiAction(cfg, args, opts.env));

  app.post(
    '/session/:id/a2ui-action',
    mutate(),
    async (req: Request, res: Response) => {
      if (opts.isWorkspaceTrusted?.() === false) {
        sendUntrustedWorkspaceResponse(res);
        return;
      }
      const assertGenerationOpen = opts.captureGenerationAssertion?.();
      try {
        assertGenerationOpen?.();
      } catch (error) {
        if (sendGenerationClosedError(res, error)) return;
        throw error;
      }
      const body = safeBody(req);
      const name = body['name'];
      if (typeof name !== 'string' || name.trim().length === 0) {
        res.status(400).json({ error: '`name` is required' });
        return;
      }
      const surfaceId =
        typeof body['surfaceId'] === 'string' ? body['surfaceId'] : undefined;
      const context =
        body['context'] &&
        typeof body['context'] === 'object' &&
        !Array.isArray(body['context'])
          ? (body['context'] as Record<string, unknown>)
          : undefined;

      // Discover the UI server: daemon status first (covers runtime
      // registration), settings file as fallback.
      //
      // 日本語
      // UI サーバーを探す: まずデーモン状態（実行時の登録を含む）、フォールバックとして設定ファイル。
      let cfg: McpServerConfigLike | null = null;
      try {
        const servers = (await getMcpServers()).filter(
          (s) =>
            s.name.toLowerCase().includes('a2ui') &&
            usableServerConfig(s.config),
        );
        assertGenerationOpen?.();
        const live = servers.find((s) => s.mcpStatus === 'connected');
        cfg = (live ?? servers[0])?.config ?? null;
      } catch (error) {
        if (sendGenerationClosedError(res, error)) return;
        /* Status unavailable -> fall through to the settings fallback. （状態が取得できない -> 設定ファイルによるフォールバックへ進む。） */
      }
      if (!cfg) {
        cfg = await findFromSettingsFile(boundWorkspace);
        try {
          assertGenerationOpen?.();
        } catch (error) {
          if (sendGenerationClosedError(res, error)) return;
          throw error;
        }
      }
      if (!cfg) {
        res.status(503).json({
          error:
            'no a2ui MCP server found (neither runtime-registered nor in workspace settings mcpServers)',
        });
        return;
      }
      try {
        assertGenerationOpen?.();
        const { commands, fallback } = await callAction(cfg, {
          name: name.trim(),
          surfaceId,
          context,
        });
        assertGenerationOpen?.();
        res.status(200).json({ commands, fallback });
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        // Log the detail server-side; keep the client-facing message generic
        // so internal paths/commands/URLs never leak.
        //
        // 日本語
        // 詳細はサーバー側でログに出し、クライアント向けメッセージは汎用的なものに保つ。
        // 内部のパス・コマンド・URL が決して漏れないようにするため。
        writeStderrLine(
          `a2ui-action proxy failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        res.status(502).json({ error: 'a2ui action call failed' });
      }
    },
  );
}
