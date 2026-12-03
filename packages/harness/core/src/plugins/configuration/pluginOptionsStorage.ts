/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プラグイン関連文字列のプレースホルダー置換の「実装本体」。
//   - substitutePluginVariables: `${QWEN_PLUGIN_ROOT}` / `${QWEN_PLUGIN_DATA}` 等（ブランド付き変数。
//     実際の名前は config/brand.ts の Q('PLUGIN_ROOT') などで決まる）と、Claude Code 互換の
//     `${CLAUDE_PLUGIN_ROOT}` / `${CLAUDE_PLUGIN_DATA}` / `${CLAUDE_SESSION_ID}` を実パスに置換する。
//   - substituteUserConfigVariables: `${user_config.KEY}` をユーザー設定値で置換する。
// 主な呼び出し元: configuration/pluginConfigSubstitution.ts（MCP サーバー設定）、
// utils/argumentSubstitution.ts（スキル本文・コマンド本文）、agents/registry/agentRegistry.ts（エージェントのシステムプロンプト）。
import { getPluginDataDir } from '../pluginDirectories.js';
import { ENV_PLUGIN_ROOT, ENV_PLUGIN_DATA } from '../../config/brand.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
// 型定義

// 【補足】ユーザー設定値の辞書。キーは設定名、値は文字列・数値・真偽値のいずれか（ユニオン型 `|`）。
export type PluginOptionValues = Record<string, string | number | boolean>;

// ---------------------------------------------------------------------------
// Variable substitution
// ---------------------------------------------------------------------------
// 変数の置換

// 【補足】`${user_config.xxx}` にマッチする正規表現。キャプチャグループ 1 がキー名（xxx）。
// `g` フラグ付きなので String.replace で全出現箇所を置換する。
const RE_USER_CONFIG = /\$\{user_config\.([^}]+)\}/g;

/**
 * Substitute the branded plugin root/data variables (and the
 * `${CLAUDE_*}` aliases, for compatibility with upstream plugins) with their
 * paths. On Windows, normalizes backslashes to forward slashes so shell
 * commands don't interpret them as escape characters.
 *
 * `pluginId` is the canonical plugin id (`getLoadedPluginId`) used to resolve
 * the data dir. It is optional: when absent (e.g. a hook whose root is a skill
 * directory without a plugin context), the `${*_PLUGIN_DATA}` placeholder is
 * left literal and no data dir is created (lazy — `getPluginDataDir` is only
 * called when the placeholder actually appears AND an id is provided).
 *
 * When `sessionId` is provided, also substitutes `${CLAUDE_SESSION_ID}` (the
 * plugin-only alias for the branded session placeholder, which
 * is handled by the generic skill-body substitution path). Keeping the alias
 * scoped here avoids leaking CC-flavoured names into non-plugin skill bodies.
 *
 * Replacements use the function-replacement form of .replace() so
 * `$`-patterns in paths aren't interpreted.
 *
 * 日本語
 * ブランド付きのプラグインルート/データ変数（および上流（Claude Code 向け）プラグインとの互換のための
 * `${CLAUDE_*}` エイリアス）を実際のパスに置換する。Windows ではバックスラッシュをスラッシュに
 * 正規化し、シェルコマンドがエスケープ文字として解釈しないようにする。
 *
 * `pluginId` はデータディレクトリを解決するための正式なプラグイン ID（`getLoadedPluginId` の値）。
 * 省略可能: 無い場合（例: プラグインの文脈を持たないスキルディレクトリをルートとするフック）は
 * `${*_PLUGIN_DATA}` プレースホルダーをそのまま残し、データディレクトリも作らない
 * （遅延評価 — `getPluginDataDir` はプレースホルダーが実際に現れ、かつ ID が渡された時だけ呼ぶ）。
 *
 * `sessionId` が渡された場合は `${CLAUDE_SESSION_ID}` も置換する（ブランド付きセッション
 * プレースホルダーのプラグイン専用エイリアス。ブランド付きの方は汎用のスキル本文置換処理で扱われる）。
 * エイリアスの扱いをここに閉じ込めることで、プラグイン以外のスキル本文に CC（Claude Code）風の名前が
 * 漏れ出さないようにしている。
 *
 * 置換には .replace() の関数置換形式を使い、パス中の `$` パターン（`$&` など）が特殊解釈されないようにする。
 * 【補足】処理の流れ: `${名前}` 形式をすべて拾い、名前ごとに
 *   1. *_PLUGIN_ROOT → プラグインのインストールパス
 *   2. *_PLUGIN_DATA（pluginId あり）→ getPluginDataDir()（ディレクトリを作成して返す。副作用あり）
 *   3. CLAUDE_SESSION_ID（sessionId あり）→ セッション ID
 *   4. それ以外 → 元の文字列 `match` を返して変更しない（`${user_config.x}` 等は別関数が担当）
 */
export function substitutePluginVariables(
  value: string,
  plugin: { path: string; pluginId?: string; sessionId?: string },
): string {
  const normalize = (p: string) =>
    process.platform === 'win32' ? p.replace(/\\/g, '/') : p;

  return value.replace(/\$\{([^{}]+)\}/g, (match, name: string) => {
    if (name === ENV_PLUGIN_ROOT || name === 'CLAUDE_PLUGIN_ROOT') {
      return normalize(plugin.path);
    }
    if (
      (name === ENV_PLUGIN_DATA || name === 'CLAUDE_PLUGIN_DATA') &&
      plugin.pluginId
    ) {
      return normalize(getPluginDataDir(plugin.pluginId));
    }
    if (name === 'CLAUDE_SESSION_ID' && plugin.sessionId) {
      return plugin.sessionId;
    }
    return match;
  });
}

/**
 * Substitute ${user_config.KEY} with values from `settings.pluginConfigs`.
 *
 * Throws on missing keys. The one caller (`pluginConfigSubstitution`) catches
 * and leaves the placeholder literal, so a miss means the plugin references a
 * key the user never configured.
 *
 * 日本語
 * `${user_config.KEY}` を `settings.pluginConfigs` の値で置換する。
 *
 * キーが無い場合は例外を投げる。唯一の呼び出し元（`pluginConfigSubstitution`）が例外を捕捉して
 * プレースホルダーをそのまま残すので、例外が起きる＝ユーザーが設定していないキーをプラグインが参照している、という意味になる。
 */
export function substituteUserConfigVariables(
  value: string,
  userConfig: PluginOptionValues,
): string {
  return value.replace(RE_USER_CONFIG, (_match, key) => {
    const configValue = userConfig[key as string];
    if (configValue === undefined) {
      throw new Error(
        `Missing required user configuration value: ${key}. ` +
          `This should have been validated before variable substitution.`,
      );
    }
    return String(configValue);
  });
}
