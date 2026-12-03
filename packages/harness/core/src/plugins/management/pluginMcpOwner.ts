/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { McpPluginOwner } from '../../mcp/mcpServerConfig.js';
import type { LoadedPlugin } from '../types.js';
import { getLoadedPluginId } from './pluginDependencies.js';

// 【補足】このファイルの役割: 読み込み済みプラグイン（LoadedPlugin）から、MCP サーバー登録に
// 必要な最小限の情報（McpPluginOwner）だけを取り出す変換関数を提供する。
// MCP 側（packages/harness/core/src/mcp/）は「どのプラグインがこの MCP サーバーを所有しているか」を
// この McpPluginOwner で識別し、プラグインの無効化・更新時にまとめて停止/再起動できるようにする。
// plugins/index.ts から公開され、CLI 側（harness/cli/src/mcp/framework.ts 等）から利用される。

/**
 * The plugin as its MCP servers are registered (see `pluginMcpRegistrations`).
 * A projection, not the loader model: the MCP registration only needs this
 * stable identity and the servers the plugin declares.
 *
 * 日本語
 * MCP サーバーを登録するときに使う「プラグインの姿」（`pluginMcpRegistrations` を参照）。
 * ローダーが持つ完全なモデルではなく射影（projection = 必要な項目だけ抜き出したもの）である。
 * MCP 登録に必要なのは、安定した識別子（id）とプラグインが宣言する MCP サーバー群だけだからだ。
 * 【補足】id は getLoadedPluginId() で「name@marketplace」形式などの一意な ID に正規化される。
 * LoadedPlugin 全体を渡さないことで、MCP 層がプラグインローダーの内部構造に依存しないようにしている。
 */
export function toMcpPluginOwner(plugin: LoadedPlugin): McpPluginOwner {
  return {
    name: plugin.name,
    path: plugin.path,
    mcpServers: plugin.mcpServers,
    id: getLoadedPluginId(plugin),
  };
}
