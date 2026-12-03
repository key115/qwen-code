/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 読み込んだプラグインに「インストールする価値のある中身」
// （コマンド・エージェント・スキル・出力スタイル・ワークフロー・bin・フック・MCP サーバー）が
// 1 つでもあるかを判定する共通ポリシー。
// - plugins/validation/validatePlugin.ts（`plugin validate` 相当の検証）と
// - plugins/management/pluginOperations.ts（ローカルインストール処理）
// の両方から呼ばれ、「検証では OK なのにインストールで拒否される」といった食い違いを防ぐ。
import { PLUGIN_CONVENTION_ENTRIES } from '../pluginLoader.js';
import type { LoadedPlugin } from '../types.js';

/** Return true when the loader found at least one installable plugin resource. （ローダーがインストール可能なプラグインリソースを 1 つ以上見つけたら true を返す） */
// 【補足】単数形（commandsPath）と複数形（commandsPaths）の両方を見るのは、マニフェストで
// 単一パス指定と複数パス指定の両方の書き方が許されているため。`!!(...)` は真偽値への変換
// （配列長 0 や undefined を false にする）。
export function hasInstallablePluginContent(plugin: LoadedPlugin): boolean {
  return !!(
    plugin.commandsPath ||
    plugin.agentsPath ||
    plugin.skillsPath ||
    plugin.outputStylesPath ||
    plugin.workflowsPath ||
    plugin.binPath ||
    plugin.hooksConfig ||
    plugin.mcpServers ||
    plugin.commandsPaths?.length ||
    plugin.agentsPaths?.length ||
    plugin.skillsPaths?.length ||
    plugin.outputStylesPaths?.length ||
    plugin.workflowsPaths?.length ||
    (plugin.commandsMetadata && Object.keys(plugin.commandsMetadata).length > 0)
  );
}

/**
 * Return the local-install validation error for a loaded plugin, if any.
 * Validation and installation share this policy so their readiness verdicts
 * cannot drift.
 *
 * 日本語
 * 読み込み済みプラグインに対する「ローカルインストール時の検証エラー」を返す（なければ undefined）。
 * 検証とインストールでこの判定ポリシーを共有し、両者の可否判定がずれないようにしている。
 * 【補足】エラー文には PLUGIN_CONVENTION_ENTRIES（pluginLoader.ts で定義された規約上の
 * ディレクトリ/ファイル名一覧）を列挙し、何を置けばよいかをユーザーに示す。
 */
export function getPluginContentValidationError(
  plugin: LoadedPlugin,
  pluginPath: string,
): string | undefined {
  if (hasInstallablePluginContent(plugin)) return undefined;
  return (
    `No plugin content found in "${pluginPath}". ` +
    `Expected at least one of: ${PLUGIN_CONVENTION_ENTRIES.map((entry) => entry.label).join(', ')}.`
  );
}
