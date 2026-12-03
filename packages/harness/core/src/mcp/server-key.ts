/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Identity for one MCP server config within a process.
//
// A logical server name on its own is not unique: the same name can arrive from
// a user settings file, a project `.mcp.json`, a plugin, an SDK bridge, or a
// per-session injection, and those are different servers that must not collide
// in a shared connection pool. The source discriminates them, so the pool can
// hand the same underlying server to two sessions while keeping a project file
// and a plugin that happen to share a name apart.
//
// 日本語
// プロセス内で 1 つの MCP サーバー設定を識別する ID。
//
// 論理的なサーバー名だけでは一意にならない。同じ名前がユーザー設定ファイル、プロジェクトの `.mcp.json`、
// プラグイン、SDK ブリッジ、セッション単位の注入などから来うるが、それらは別のサーバーであり、
// 共有の接続プール内で衝突してはならない。出どころ（source）でそれらを区別することで、プールは
// 同じ実体のサーバーを 2 つのセッションに渡しつつ、たまたま同名のプロジェクトファイルとプラグインを
// 別物として扱える。
//
// 【補足】このファイルの役割: McpServerKey（source + name）とその生成・比較関数を定義する。
// mcpManager.ts の McpManager がプールのキーとして使い、pluginMcpRegistrations.ts や
// sessionMcpManager/sessionMcpManager.ts が登録時にキーを組み立てる。
// 例: { source: 'file:/home/a/.qwen/settings.json', name: 'github' } と
//     { source: 'plugin:gh@market~1a2b3c4d', name: 'github' } は別サーバー。

/**
 * Where a server config came from. Fixed for the life of the config: a server
 * that changes source is a different server, not an update to the same one.
 *
 * 日本語
 * サーバー設定の出どころ。設定が存在する間は変わらない。出どころが変わったサーバーは、
 * 同じサーバーの更新ではなく別のサーバーとみなす。
 *
 * 【補足】`file:${string}` は「テンプレートリテラル型」で、'file:' で始まる任意の文字列だけを許す型。
 * Java には無い機能で、文字列の形をコンパイル時に縛れる。
 */
export type McpSourceId =
  /** A settings/`.mcp.json` file, identified by its realpath-normalized path. （設定ファイル/`.mcp.json`。realpath で正規化したパスで識別） */
  | `file:${string}`
  /**
   * A CLI-flag injection (`--mcp-config` / the brand-prefixed `MCP_CONFIG`
   * env var). The daemon receives the flag with each session's argv, so the
   * same name can carry a different endpoint or credential per session; the
   * fingerprint part keeps those injections apart in the shared pool.
   *
   * 日本語
   * CLI フラグによる注入（`--mcp-config` や、ブランド名を前に付けた `MCP_CONFIG` 環境変数）。
   * デーモンはセッションごとの argv と一緒にフラグを受け取るため、同じ名前でもセッションごとに
   * エンドポイントや認証情報が異なりうる。フィンガープリント部分で、共有プール内のそれらの注入を区別する。
   */
  | `flag:${string}`
  /** A plugin, identified by `plugin.id` (`name@source`) — not the display name. （プラグイン。表示名ではなく `plugin.id` で識別） */
  | `plugin:${string}`
  // 【補足】managed は sessionMcpManager/sessionMcpManager.ts が管理（managed）設定由来のサーバーに、
  // managed-admin は harness/cli の thread-manager/mcp/admin/enterprise.ts が企業管理者設定由来のサーバーに使う
  // （どちらも `<sourceId>:<fingerprint>` を後ろに付ける）。
  | `managed:${string}`
  | `managed-admin:${string}`
  /** Injected for one session (ACP `session/new`, `mcp_set_servers`). （1 セッションだけに注入されたサーバー） */
  | `session:${string}`
  /** `settings.mcp.serverCommand`; the server name is always the fixed `mcp`. （サーバー名は常に固定の `mcp`） */
  | 'server-command'
  /** An SDK-hosted in-process server. （SDK がプロセス内でホストするサーバー） */
  | 'sdk';

/** A fully-qualified MCP server identity: where it came from plus its name. （完全修飾の MCP サーバー ID: 出どころ＋名前） */
export interface McpServerKey {
  readonly source: McpSourceId;
  readonly name: string;
}

// 【補足】キーオブジェクトを作るだけのファクトリ関数。
export function mcpServerKey(source: McpSourceId, name: string): McpServerKey {
  return { source, name };
}

/** Source id for a settings/`.mcp.json` file. Pass an already-realpath'd path. （設定ファイル用のソース ID。realpath 済みのパスを渡すこと） */
export function fileMcpSourceId(realpath: string): McpSourceId {
  return `file:${realpath}`;
}

/** Source id for a CLI-flag injected server, discriminated by its injected config. （CLI フラグで注入されたサーバー用。注入された設定のフィンガープリントで区別する） */
export function flagMcpSourceId(
  origin: string,
  configFingerprint: string,
): McpSourceId {
  return `flag:${origin}#${configFingerprint}`;
}

/**
 * Source id for a plugin's servers. Pass `plugin.id` (`name@source`), not the
 * name. `configDigest` tells apart sessions that load the plugin with
 * different config; build keys with `pluginMcpRegistrations`, not by hand.
 *
 * 日本語
 * プラグインのサーバー用のソース ID。名前ではなく `plugin.id`（`name@source`）を渡すこと。
 * `configDigest` は、同じプラグインを異なる設定で読み込んだセッションを区別する。
 * キーは手で組み立てず `pluginMcpRegistrations`（pluginMcpRegistrations.ts）で作ること。
 */
export function pluginMcpSourceId(
  pluginId: string,
  configDigest: string,
): McpSourceId {
  return `plugin:${pluginId}~${configDigest}`;
}

/** Source id for servers injected into one session. （1 セッションに注入されたサーバー用のソース ID） */
export function sessionMcpSourceId(sessionId: string): McpSourceId {
  return `session:${sessionId}`;
}

/** Session-owned servers (dynamic, agent-inline, SDK-hosted) are not shared. （セッション所有のサーバー（動的追加、エージェント定義内、SDK ホスト）はプールで共有しない） */
export function isSessionMcpSource(source: McpSourceId): boolean {
  return source.startsWith('session:');
}

/** The fixed source id for `settings.mcp.serverCommand`. （`settings.mcp.serverCommand` 用の固定ソース ID） */
export const SERVER_COMMAND_MCP_SOURCE_ID: McpSourceId = 'server-command';

/** The fixed source id for SDK-hosted in-process servers. （SDK ホストのプロセス内サーバー用の固定ソース ID） */
export const SDK_MCP_SOURCE_ID: McpSourceId = 'sdk';

/** The server name `settings.mcp.serverCommand` always registers under. （`settings.mcp.serverCommand` が常に使う登録名） */
export const SERVER_COMMAND_MCP_SERVER_NAME = 'mcp';

/**
 * Stable string form, for use as a `Map` key or dedup identity. A NUL separator
 * keeps a name that itself contains `:` from colliding with the source prefix.
 *
 * 日本語
 * `Map` のキーや重複排除の識別に使う、安定した文字列表現。区切りに NUL 文字（\u0000）を使うので、
 * 名前自体に `:` が含まれていてもソースの接頭辞と衝突しない。
 *
 * 【補足】JavaScript の Map はオブジェクトをキーにすると「同一インスタンスか」で比較する（Java の
 * equals/hashCode のような値比較はできない）。そのため値比較したい場合はこの文字列 ID をキーにする。
 */
export function mcpServerKeyId(key: McpServerKey): string {
  return `${key.source}\u0000${key.name}`;
}

// 【補足】2 つのキーが値として等しいか（Java の equals に相当）。
export function mcpServerKeysEqual(a: McpServerKey, b: McpServerKey): boolean {
  return a.source === b.source && a.name === b.name;
}
