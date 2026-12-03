/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import stableStringify from 'json-stable-stringify';
import type { McpServerRegistration } from './mcpManager.js';
import type { McpPluginOwner, MCPServerConfig } from './mcpServerConfig.js';
import { mcpServerKey, pluginMcpSourceId } from './server-key.js';

// 【補足】このファイルの役割: プラグインが宣言した MCP サーバー群を、プロセス共有の MCP プール
// （mcpManager.ts の McpManager）へ登録するための登録情報（McpServerRegistration）に変換する。
// 呼び出し元は sessionMcpManager/sessionMcpManager.ts と harness/cli の src/mcp/framework.ts。

/**
 * The pool registrations for the MCP servers a plugin declares. Sessions and
 * the daemon's warm-up both build them here, so a plugin loaded with the same
 * config always lands on the same pool key and shares one connection, while a
 * different config — another install, project `pluginConfigs`, another
 * `--plugin-dir` — gets its own key instead of reconnecting someone else's.
 *
 * `defaultRootsDir` roots a server whose owner has no path.
 *
 * 日本語
 * プラグインが宣言する MCP サーバーのプール登録情報を作る。セッションもデーモンの事前起動（warm-up）も
 * ここで作るので、同じ設定で読み込まれたプラグインは常に同じプールキーになり 1 本の接続を共有する。
 * 一方、設定が違えば（別のインストール、プロジェクトの `pluginConfigs`、別の `--plugin-dir`）
 * 別のキーになり、他者の接続を張り直してしまうことがない。
 *
 * `defaultRootsDir` は、所有者（プラグイン）にパスがない場合のサーバーのルートディレクトリ。
 *
 * 【補足】処理の流れ:
 * 1. プラグイン情報（name, path, id, version）を各サーバー設定の `plugin` に埋め込む
 * 2. 相対パスの cwd はプラグインのディレクトリ基準の絶対パスに直す
 * 3. 設定内容のハッシュ（configDigest）を含むソース ID を作り、mcpServerKey() でプールキーにする
 *    → 設定が少しでも変わればキーが変わり、別の接続として扱われる
 */
export function pluginMcpRegistrations(
  owner: McpPluginOwner,
  defaultRootsDir: string,
): McpServerRegistration[] {
  const plugin = {
    name: owner.name,
    path: owner.path,
    id: owner.id,
    // 【補足】`...(条件 && {...})` は条件が真のときだけプロパティを追加するスプレッド構文の慣用句
    // （false をスプレッドしても何も追加されない）。
    ...(owner.version !== undefined && { version: owner.version }),
  };
  const rootsDir = owner.path ?? defaultRootsDir;
  return Object.entries(owner.mcpServers ?? {}).map(([name, server]) => {
    const config: MCPServerConfig = {
      ...server,
      plugin,
      // A relative working directory is the plugin's, not the host process's.
      // （相対パスの作業ディレクトリは、ホストプロセスではなくプラグインのディレクトリが基準）
      ...(typeof server.cwd === 'string' && !isAbsolute(server.cwd)
        ? { cwd: resolve(rootsDir, server.cwd) }
        : {}),
    };
    const source = pluginMcpSourceId(owner.id, configDigest(config, rootsDir));
    return { key: mcpServerKey(source, name), config, rootsDir };
  });
}

/**
 * Short stable hash of what the pool compares to decide a registration
 * changed (`scope` is runtime-only, as there).
 *
 * 日本語
 * プールが「登録内容が変わったか」を判断するときに比較する内容の、短く安定したハッシュ
 * （`scope` はプール側と同様、実行時専用の情報なので比較対象から外す）。
 * 【補足】json-stable-stringify はキーの順序を整列して JSON 化するので、プロパティの並び順が違っても
 * 同じハッシュになる。SHA-256 の先頭 8 桁（16 進）だけを使う。
 * `const { scope: _scope, ...compared } = config` は分割代入で scope を取り除いた残りを compared に入れる書き方。
 */
function configDigest(config: MCPServerConfig, rootsDir: string): string {
  const { scope: _scope, ...compared } = config;
  return createHash('sha256')
    .update(stableStringify({ config: compared, rootsDir }) ?? '')
    .digest('hex')
    .slice(0, 8);
}
