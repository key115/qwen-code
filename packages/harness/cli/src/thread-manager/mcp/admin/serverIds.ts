/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The daemon's `serverId`: `user:<configKey>` for user settings entries,
 * `plugin:<url-encoded plugin id>:<name>` for servers a plugin declares. The
 * plugin id is encoded so it holds no `:`; the name is everything after it.
 */
// デーモンの `serverId` はユーザー設定なら `user:<configKey>`、
// プラグインの宣言なら `plugin:<url-encoded plugin id>:<name>`。
// プラグイン ID は `:` を含まないようエンコードし、その後ろ全体を名前とする。
// 【補足】このファイルの役割: ホストとの API で MCP サーバーを指す文字列 ID（serverId）の
// 生成・解析・プールキーからの変換を行う。
// 例: `user:github`、`plugin:my%3Aplugin:server-a`、`enterprise:<sourceId>:<name>`。
// 【注意: 実装との差異】上記の説明には `enterprise:<sourceId>:<name>` 形式が書かれていないが、
// parseServerId() はこの形式も解析する（企業管理のサーバー。enterprise.ts 参照）。
// 利用先: 同ディレクトリの queries.ts / writes.ts / poolSync.ts / daemonMcpService.ts。

import {
  mcpServerKeyId,
  type McpServerKey,
  type McpServerRegistration,
} from '@qwen-code/core';
import { userMcpServerKey } from '../../../mcp/framework.js';

const USER_PREFIX = 'user:';
const PLUGIN_PREFIX = 'plugin:';

// 【補足】解析結果の判別可能ユニオン。kind で user / enterprise / plugin を区別する。
export type ParsedServerId =
  | { readonly kind: 'user'; readonly configKey: string }
  | { readonly kind: 'enterprise'; readonly sourceId: string; readonly name: string }
  | {
      readonly kind: 'plugin';
      readonly pluginId: string;
      readonly name: string;
    };

export function userMcpServerId(configKey: string): string {
  return `${USER_PREFIX}${configKey}`;
}

export function pluginMcpServerId(pluginId: string, name: string): string {
  return `${PLUGIN_PREFIX}${encodeURIComponent(pluginId)}:${name}`;
}

/** The same id `serverIdOf` produces, from a pool key alone. */
// プールのキーだけから、`serverIdOf` が作るものと同じ ID を求める。
// 【補足】プラグイン由来のキーは source が `plugin:<プラグイン ID>~<設定ダイジェスト>` の形
// （core の mcp/server-key.ts の pluginMcpSourceId()）なので、`~` より前をプラグイン ID として
// 取り出す。ダイジェストは設定違いのセッションを区別する値で、serverId には含めない。
// ユーザー設定由来ならユーザー ID、
// どちらでもなければ core の汎用 ID（mcpServerKeyId）を使う。
export function serverIdForKey(key: McpServerKey): string {
  if (key.source.startsWith(PLUGIN_PREFIX)) {
    const separator = key.source.indexOf('~');
    const pluginId = decodeURIComponent(
      key.source.slice(
        PLUGIN_PREFIX.length,
        separator < 0 ? undefined : separator,
      ),
    );
    return pluginMcpServerId(pluginId, key.name);
  }
  if (key.source === userMcpServerKey(key.name).source) {
    return userMcpServerId(key.name);
  }
  return mcpServerKeyId(key);
}

/** Undefined for anything that is not a well-formed id. */
// 正しい形式の ID でなければ undefined。
export function parseServerId(serverId: string): ParsedServerId | undefined {
  if (serverId.startsWith(USER_PREFIX)) {
    const configKey = serverId.slice(USER_PREFIX.length);
    return configKey ? { kind: 'user', configKey } : undefined;
  }
  if (serverId.startsWith('enterprise:')) {
    const match = /^enterprise:([^:]+):([^:]+)$/.exec(serverId);
    return match ? { kind: 'enterprise', sourceId: match[1]!, name: match[2]! } : undefined;
  }
  // 【補足】plugin 形式: 最初の `:` までがエンコード済みプラグイン ID、残り全体が名前。
  // decodeURIComponent は不正なエンコードで例外を投げるので、その場合も undefined を返す。
  if (!serverId.startsWith(PLUGIN_PREFIX)) return undefined;
  const rest = serverId.slice(PLUGIN_PREFIX.length);
  const separator = rest.indexOf(':');
  const name = rest.slice(separator + 1);
  if (separator <= 0 || !name) return undefined;
  try {
    return {
      kind: 'plugin',
      pluginId: decodeURIComponent(rest.slice(0, separator)),
      name,
    };
  } catch {
    return undefined;
  }
}

/**
 * The `serverId` of a registration the daemon gave the pool. Built from what
 * the registration declares (its plugin, its name), never from the pool
 * key's format, so it stays the same when the plugin's config changes.
 */
// デーモンからプールに渡した登録情報の `serverId`。
// プールのキーの形式に頼らず、登録されたプラグインと
// 名前から作るため、プラグイン設定を変えても変わらない。
export function serverIdOf(
  registration: Pick<McpServerRegistration, 'key' | 'config'>,
): string {
  const { key, config } = registration;
  if (config.plugin) return pluginMcpServerId(config.plugin.id, key.name);
  if (key.source === userMcpServerKey(key.name).source) {
    return userMcpServerId(key.name);
  }
  return mcpServerKeyId(key);
}
