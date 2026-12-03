/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 組み込みプラグインが提供するツールを、ホストの ToolRegistry に同期（登録・削除）する。
// 呼び出し元は config/config.ts（ツールレジストリ初期化時と、プラグインの変更通知時）。
// owned は「このレイヤーが登録したツール名」の集合で、呼び出し側が保持し続けることで差分同期を可能にしている。
import type { AnyDeclarativeTool } from '../tools/tools.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { runLogger } from '../utils/runLogger.js';
import type { BuiltinPluginContributions } from './registry.js';

/**
 * Plugin tools take precedence over host tools of the same name: the product
 * build replaces the open implementation outright, with no fallback.
 *
 * A contribution with an unusable name, or a name another contribution already
 * claimed, is skipped with a warning rather than failing the whole batch.
 *
 * 日本語
 * プラグインのツールは、同名のホストツールより優先される。製品ビルドはオープン版の実装を
 * フォールバック無しで丸ごと置き換える。
 *
 * 使えない名前のツールや、別のツールが既に使っている名前のツールは、バッチ全体を失敗させるのではなく
 * 警告を出してスキップする。
 *
 * 【補足】手順:
 * 1. プラグインが準備完了（isReady）ならそのツール一覧を取得、そうでなければ空
 * 2. 名前の検証と重複除外で accepted を作る
 * 3. 以前登録したが今回の一覧に無いツールを登録解除
 * 4. accepted を登録（既に同じインスタンスが登録済みなら何もしない）し、owned を更新
 * 【補足】index.ts の collectToolCheckers() は不正を例外にするが、こちらは警告でスキップする点が異なる。
 */
export function syncBuiltinPluginTools(
  registry: ToolRegistry,
  owned: Set<string>,
  contributions?: BuiltinPluginContributions,
): void {
  const tools = contributions?.isReady() ? contributions.getTools() : [];
  // Previously registered tools must still be removed when contributions empty.
  // 提供ツールが空になっても、以前に登録したツールは削除しなければならない。
  // 【補足】そのため「提供も無く、所有ツールも無い」ときだけ早期 return する。
  if (tools.length === 0 && owned.size === 0) return;
  const accepted: AnyDeclarativeTool[] = [];
  const names = new Set<string>();
  for (const tool of tools) {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(tool.name)) {
      runLogger.warn('[builtin-plugins] Skipping tool with an invalid name', {
        name: tool.name,
      });
      continue;
    }
    if (names.has(tool.name)) {
      runLogger.warn('[builtin-plugins] Skipping duplicate plugin tool', {
        name: tool.name,
      });
      continue;
    }
    names.add(tool.name);
    accepted.push(tool);
  }
  for (const name of owned) {
    if (!names.has(name)) registry.unregisterTool(name);
  }
  owned.clear();
  for (const tool of accepted) {
    // Re-registering a tool the layer already owns only makes the registry log
    // a misleading "already registered" warning, so leave it in place.
    // このレイヤーが既に所有しているツールを再登録しても、レジストリが紛らわしい
    // 「既に登録済み」警告を出すだけなので、そのままにしておく。
    if (registry.getKnownTool(tool.name) !== tool) {
      registry.registerTool(tool);
    }
    owned.add(tool.name);
  }
}
