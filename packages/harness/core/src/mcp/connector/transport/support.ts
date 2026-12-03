/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Transport plumbing shared by every MCP connector: header expansion and
// sanitization, the per-method fetch timeout policy, the model-aware fetch
// wrapper, and the plugin environment injection.
//
// Split out of mcp-client.ts so the connector implementations can use it
// without importing the client — which would be a cycle, since the client
// dispatches to the connectors.
//
// 日本語
// すべての MCP コネクターで共有するトランスポートの下回り処理: ヘッダーの展開とサニタイズ、
// メソッドごとの fetch タイムアウト方針、モデル対応の fetch ラッパー、プラグイン環境変数の注入。
//
// mcp-client.ts から切り出したもの。コネクター実装がクライアントを import せずに使えるように
// するため（クライアントはコネクターへ処理を振り分けるので、import すると循環参照になる）。
//
// 【補足】主な利用箇所: ../oauth/transport.ts（OAuth 付きトランスポート作成）、
// ../httpAuthentication.ts（静的 Authorization の判定）、../stdioConnector.ts（プラグイン環境変数）。
// registerReservedMcpHeader / registerMcpTransportFetchDecorator は製品（ホスト）側が
// 起動時に登録する拡張ポイントで、パッケージの index.ts から公開されている。

import type { FetchLike } from '@modelcontextprotocol/client';
import { ENV_PLUGIN_ROOT, ENV_PLUGIN_DATA } from '../../../config/brand.js';
import {
  resolveMcpRequestTimeoutMs,
  resolveMcpToolHardTimeoutMs,
} from '../../tools/mcp-timeouts.js';
import { proxiedFetch, withFetchTimeouts } from '../../../utils/fetch.js';
import { runLogger } from '../../../utils/runLogger.js';
import { expandMcpEnvVars } from '../../mcpEnvExpansion.js';
import type { EnvironmentSanitizationConfig } from '../../../services/environmentSanitization.js';
import { getPluginDataDir } from '../../../plugins/pluginDirectories.js';
import type {
  McpPluginOwner,
  MCPServerConfig,
} from '../../mcpServerConfig.js';

/** Default MCP request timeout. Lives here so the fetch wrapper can use it. （MCP リクエストの既定タイムアウト。fetch ラッパーから使えるようここに置いている） */
export const MCP_DEFAULT_TIMEOUT_MSEC = 10 * 60 * 1000; // default to 10 minutes （既定は 10 分）

/**
 * Create RequestInit for TransportOptions.
 *
 * @param mcpServerConfig The MCP server configuration
 * @param headers Additional headers
 * 日本語
 * トランスポートオプション（TransportOptions）用の RequestInit（fetch に渡すリクエスト設定）を作る。
 * 【補足】設定の `headers` の値に含まれる ${VAR} を環境変数で展開し、引数 headers
 * （headersHelper の動的ヘッダーなど）を後勝ちでマージした後、ホスト予約ヘッダーを除去する。
 *
 * @param mcpServerConfig The MCP server configuration （MCP サーバー設定）
 * @param headers Additional headers （追加ヘッダー）
 * @param sanitizationConfig Configuration for environment sanitization （環境変数サニタイズの設定）
 *   【補足】現在は `_sanitizationConfig` として受け取るだけで未使用。
 */
export function createTransportRequestInit(
  mcpServerConfig: MCPServerConfig,
  headers: Record<string, string>,
  _sanitizationConfig?: EnvironmentSanitizationConfig,
): RequestInit {
  const pluginEnv = getPluginEnvironment(mcpServerConfig.plugin);
  const expansionEnv = { ...process.env, ...pluginEnv };

  const expandedHeaders: Record<string, string> = {};
  if (mcpServerConfig.headers) {
    for (const [key, value] of Object.entries(mcpServerConfig.headers)) {
      expandedHeaders[key] = expandMcpEnvVars(value, expansionEnv);
    }
  }

  // Connection-level headers (user config + helper) are the only caller-owned
  // surface. Strip host-reserved names here so a forged value can never reach
  // the wire; the product fetch decorator writes the legitimate value per call,
  // after this point.
  //
  // 日本語
  // 接続レベルのヘッダー（ユーザー設定 + helper）だけが呼び出し側の管理範囲。ここでホスト予約名を
  // 除去しておき、偽造された値が通信路に出ないようにする。正当な値は、この後で製品側の
  // fetch デコレーターがリクエストごとに書き込む。
  const mergedHeaders = { ...expandedHeaders, ...headers };
  stripReservedHeaders(mergedHeaders);
  return { headers: mergedHeaders };
}

/**
 * A config that carries its own Authorization header — in any casing — signs
 * in statically. OAuth credentials must not be read, refreshed or injected
 * for it: the two would override or concatenate.
 *
 * 日本語
 * 自前の Authorization ヘッダー（大文字小文字は問わない）を持つ設定は、静的にサインインしている
 * ものとみなす。そうした設定に対して OAuth 認証情報を読み込んだり、更新したり、注入したりしては
 * ならない（両者が上書きし合うか、連結されてしまうため）。
 */
export function hasStaticAuthorization(
  headers: Record<string, string | undefined> | undefined,
): boolean {
  return (
    headers !== undefined &&
    Object.keys(headers).some((name) => name.toLowerCase() === 'authorization')
  );
}

// 【補足】印字可能な ASCII（0x20〜0x7E）以外の文字（改行や制御文字、非 ASCII）を取り除き前後空白を削る。
// ヘッダーインジェクション（改行で別ヘッダーを差し込む攻撃）や fetch の不正ヘッダー例外を防ぐため。
export function sanitizeHeaderValue(value: string): string {
  return value.replace(/[^\x20-\x7E]/g, '').trim();
}

const additionalReservedHeaders = new Set<string>();

/**
 * Declares a header name the host injects itself. Core strips it from
 * connection-level headers unconditionally, so a product decorator only has to
 * write the legitimate value per call; user-supplied MCP config can never forge
 * it even when the decorator is skipped. Names are case-insensitive and
 * duplicate registration is a no-op. Call before creating transports.
 *
 * 日本語
 * ホスト自身が注入するヘッダー名を宣言する。コアは接続レベルのヘッダーからこの名前を無条件に
 * 除去するので、製品側のデコレーターはリクエストごとに正当な値を書くだけでよく、デコレーターが
 * スキップされた場合でもユーザーの MCP 設定でこのヘッダーを偽造することはできない。名前は大文字
 * 小文字を区別せず、重複登録は何もしない。トランスポート作成前に呼ぶこと。
 * 【補足】戻り値は登録解除用の関数（disposer）。モジュールレベルの Set に保持される
 * プロセス全体の状態なので、テストでは解除関数で後片付けする。
 */
export function registerReservedMcpHeader(name: string): () => void {
  const normalized = name.toLowerCase();
  additionalReservedHeaders.add(normalized);
  return () => {
    additionalReservedHeaders.delete(normalized);
  };
}

function stripReservedHeaders(headers: Record<string, string>): void {
  for (const key of Object.keys(headers)) {
    if (additionalReservedHeaders.has(key.toLowerCase())) delete headers[key];
  }
}

// 【補足】fetch のリクエストボディ（JSON 文字列）から JSON-RPC のメソッド名一覧を取り出す。
// JSON-RPC はバッチ（配列）送信もあり得るため配列にも対応する。文字列以外や不正 JSON は空配列。
export function getMcpJsonRpcMethods(body: BodyInit | null | undefined): string[] {
  if (typeof body !== 'string') return [];
  try {
    const parsed = JSON.parse(body) as unknown;
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    return messages
      .map((message) =>
        typeof message === 'object' && message !== null
          ? (message as { method?: unknown }).method
          : undefined,
      )
      .filter((method): method is string => typeof method === 'string');
  } catch {
    return [];
  }
}

// 【補足】接続直後の初期化や一覧取得（ディスカバリー）用のメソッド。これらだけのリクエストは
// 短いタイムアウトにして、応答しないサーバーで起動が長時間止まるのを防ぐ。
const MCP_SHORT_FETCH_TIMEOUT_METHODS = new Set([
  'initialize',
  'notifications/initialized',
  'tools/list',
  'prompts/list',
  'resources/list',
  'resources/templates/list',
]);

// 【補足】リクエスト内容に応じて HTTP fetch のタイムアウトを決める:
//   1. tools/call を含む → ツール実行用のハードタイムアウト（サーバー設定で調整可能）
//   2. すべてが初期化・一覧系 → 短いリクエストタイムアウト
//   3. それ以外 → 既定の 10 分
export function getMcpFetchTimeoutMs(
  mcpServerConfig: MCPServerConfig | undefined,
  init: RequestInit | undefined,
): number {
  const methods = getMcpJsonRpcMethods(init?.body);
  if (methods.includes('tools/call')) {
    return resolveMcpToolHardTimeoutMs(mcpServerConfig);
  }
  if (
    methods.length > 0 &&
    methods.every((method) => MCP_SHORT_FETCH_TIMEOUT_METHODS.has(method))
  ) {
    return resolveMcpRequestTimeoutMs();
  }

  // GET SSE streams and OAuth helper fetches do not carry a JSON-RPC body.
  // Keep them on the historical MCP budget. User-triggered MCP requests such
  // as prompts/get and resources/read also land here so discovery stays short
  // without imposing a 30-second transport cap on normal work.
  //
  // 日本語
  // GET の SSE ストリームや OAuth 補助の fetch は JSON-RPC ボディを持たないので、従来の MCP 用
  // タイムアウトのままにする。prompts/get や resources/read のようにユーザー操作で発生する
  // MCP リクエストもここに来る。こうすることでディスカバリーは短く保ちつつ、通常の作業に
  // 30 秒のトランスポート上限を課さずに済む。
  return MCP_DEFAULT_TIMEOUT_MSEC;
}

/** @internal test-only （テスト専用の公開） */
export const _getMcpFetchTimeoutMsForTesting = getMcpFetchTimeoutMs;


// 【補足】リクエスト全体のタイムアウトと、ボディ受信が途切れたときのアイドルタイムアウトを
// 同じ値で RequestInit に設定する（実体は ../../../utils/fetch.js の withFetchTimeouts）。
export function withMcpFetchTimeouts(
  init: RequestInit | undefined,
  timeoutMs: number,
): RequestInit {
  return withFetchTimeouts(init, {
    requestTimeoutMs: timeoutMs,
    bodyIdleTimeoutMs: timeoutMs,
  });
}

// 【補足】MCP トランスポート（HTTP/SSE）が使う fetch 関数を組み立てる。
//   1. base = プロキシ対応 fetch + メソッドに応じたタイムアウト
//   2. 登録済みデコレーターを登録順に被せる（reduce で fetch → decorate(fetch) → ... と包んでいく）
//   3. デコレーターの適用が例外を投げたら、そのデコレーターだけ飛ばして続行
export function createMcpTransportFetch(mcpServerConfig: MCPServerConfig): FetchLike {
  const base: FetchLike = (url, init) =>
    modelAwareFetchWithTimeout(
      url,
      init,
      getMcpFetchTimeoutMs(mcpServerConfig, init),
    );
  return mcpFetchDecorators.reduce((fetch, decorate) => {
    try {
      return decorate(fetch);
    } catch (error) {
      runLogger.warn(
        'MCP transport fetch decorator failed; continuing without it',
        error,
      );
      return fetch;
    }
  }, base);
}

export type McpTransportFetchDecorator = (fetch: FetchLike) => FetchLike;

const mcpFetchDecorators: McpTransportFetchDecorator[] = [];

/**
 * Host extension point: wrap the fetch used by every MCP transport, including
 * the ones built for OAuth retries and SSE fallback. Core keeps no knowledge of
 * what a decorator adds. Registration is read when a transport fetch is built,
 * so it must happen before any transport is created. Returns a disposer;
 * registering the same decorator twice is a no-op so repeated product wiring
 * cannot stack duplicates.
 *
 * 日本語
 * ホスト向け拡張ポイント: OAuth の再試行や SSE フォールバック用に作るものも含め、すべての MCP
 * トランスポートが使う fetch をラップする。コアはデコレーターが何を付け加えるかを一切知らない。
 * 登録内容はトランスポート用 fetch を組み立てる時点で読まれるので、トランスポート作成前に
 * 登録しなければならない。戻り値は登録解除関数。同じデコレーターを 2 回登録しても何もしないため、
 * 製品側の配線が繰り返し実行されても重複して積み重ならない。
 */
export function registerMcpTransportFetchDecorator(
  decorator: McpTransportFetchDecorator,
): () => void {
  if (!mcpFetchDecorators.includes(decorator)) {
    mcpFetchDecorators.push(decorator);
  }
  return () => {
    const index = mcpFetchDecorators.indexOf(decorator);
    if (index >= 0) mcpFetchDecorators.splice(index, 1);
  };
}

// 【補足】プロキシ設定を考慮した fetch（proxiedFetch）にタイムアウトを付けて呼ぶ。
// 名前に "modelAware" とあるが、モデル情報に応じたヘッダー付与などは現在この関数では行っておらず、
// 上記のデコレーター側に委ねられている【推測】。
export function modelAwareFetchWithTimeout(
  url: string | URL,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> {
  return proxiedFetch(url, withMcpFetchTimeouts(init, timeoutMs));
}

/** @internal test-only — exposed so unit tests can drive header injection directly. （テスト専用。ユニットテストからヘッダー注入を直接試せるよう公開している） */
export const modelAwareFetch: FetchLike = (url, init) =>
  modelAwareFetchWithTimeout(url, init, MCP_DEFAULT_TIMEOUT_MSEC);

// 【補足】MCP サーバーがプラグインに属する場合、そのプラグインのルートディレクトリとデータ
// ディレクトリを環境変数として返す。stdio の子プロセス環境や、設定値の ${VAR} 展開で使われる
// （例: "command": "${CLAUDE_PLUGIN_ROOT}/bin/server"）。プラグイン外のサーバーなら空オブジェクト。
export function getPluginEnvironment(plugin?: McpPluginOwner): Record<string, string> {
  const env: Record<string, string> = {};
  if (plugin) {
    // Inject branded plugin path names and the upstream-compatible aliases.
    // 日本語: ブランド固有のプラグインパス変数名と、上流互換の別名（CLAUDE_PLUGIN_*）の両方を注入する。
    env[ENV_PLUGIN_ROOT] = plugin.path;
    env['CLAUDE_PLUGIN_ROOT'] = plugin.path;
    if (plugin.id) {
      const dataDir = getPluginDataDir(plugin.id);
      env[ENV_PLUGIN_DATA] = dataDir;
      env['CLAUDE_PLUGIN_DATA'] = dataDir;
    }
  }
  return env;
}
