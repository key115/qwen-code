/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プラグイン ID（`名前` または `名前@マーケットプレイス名`）の
// 分解・組み立て・ファイルパス用サニタイズを行う小さなユーティリティ。
// 例: "code-review@official" → { name: "code-review", marketplace: "official" }。
// プラグイン管理（management/*）、ローダー、UI 状態構築（management/pluginRuntimeState.ts）など広く使われる。

/**
 * Parsed plugin identifier with name and optional marketplace.
 * （名前と、省略可能なマーケットプレイス名に分解したプラグイン ID）
 */
export interface ParsedPluginIdentifier {
  name: string;
  marketplace?: string;
}

/**
 * Parse a plugin identifier string into name and marketplace components.
 *
 * Only the first '@' is used as separator. If the input contains multiple
 * '@' symbols (e.g., "plugin@market@place"), everything after the second
 * '@' is ignored. This is intentional as marketplace names should not
 * contain '@'.
 *
 * 日本語
 * プラグイン ID 文字列を名前とマーケットプレイス名に分解する。
 *
 * 区切りには最初の '@' だけを使う。入力に '@' が複数ある場合（例: "plugin@market@place"）、
 * 2 つ目の '@' 以降はすべて無視される。マーケットプレイス名に '@' は含まれない前提なので、意図した挙動。
 *
 * 【補足】一方 pluginPolicy.ts の isPluginBlockedByPolicy は lastIndexOf('@') で最後の '@' 以降を
 * マーケットプレイス名とみなすため、'@' が複数ある異常な ID では両者の解釈が異なる。
 *
 * @param plugin The plugin identifier (name or name@marketplace) （プラグイン ID。name または name@marketplace）
 * @returns Parsed plugin name and optional marketplace （分解したプラグイン名と省略可能なマーケットプレイス名）
 */
export function parsePluginIdentifier(plugin: string): ParsedPluginIdentifier {
  if (plugin.includes('@')) {
    const parts = plugin.split('@');
    return { name: parts[0] || '', marketplace: parts[1] };
  }
  return { name: plugin };
}

/**
 * Build a plugin ID from name and marketplace.
 *
 * 日本語
 * 名前とマーケットプレイス名からプラグイン ID を組み立てる（parsePluginIdentifier の逆）。
 *
 * @param name The plugin name （プラグイン名）
 * @param marketplace Optional marketplace name （マーケットプレイス名。省略可）
 * @returns Plugin ID in format "name" or "name@marketplace" （"name" または "name@marketplace" 形式の ID）
 */
export function buildPluginId(name: string, marketplace?: string): string {
  return marketplace ? `${name}@${marketplace}` : name;
}

/**
 * Sanitize a plugin ID for use in filesystem paths.
 * Replaces any character that isn't alphanumeric, dash, or underscore
 * with a dash.
 *
 * 日本語
 * プラグイン ID をファイルシステムのパスに使えるよう無害化する。
 * 英数字・ハイフン・アンダースコア以外の文字はすべてハイフンに置き換える。
 * 【補足】例: "foo@my.market" → "foo-my-market"。キャッシュディレクトリ名などに使う。
 * 別々の ID が同じ文字列になり得る（"a@b" と "a.b"）点に注意。
 */
export function sanitizePluginId(pluginId: string): string {
  return pluginId.replace(/[^a-zA-Z0-9\-_]/g, '-');
}
