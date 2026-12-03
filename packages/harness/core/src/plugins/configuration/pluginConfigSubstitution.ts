/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プラグインが同梱する MCP サーバー設定（plugin.mcpServers）の文字列中にある
// プレースホルダーを実際の値に置き換える。置換対象は次の 2 種類:
//   1. `${QWEN_PLUGIN_ROOT}` 等のプラグインパス変数（と `${CLAUDE_PLUGIN_ROOT}` 等の互換エイリアス）
//      → 常に置換（substitutePluginVariables、pluginOptionsStorage.ts）
//   2. `${user_config.<key>}` → ユーザーが settings.pluginConfigs に書いた値で置換
//      （substituteUserConfigVariables、pluginOptionsStorage.ts）
// 主な呼び出し元: plugins/management/sessionPluginRuntime.ts が applyPluginConfigsToPlugins() を呼び、
// プラグイン読み込み後・MCP サーバー起動前に設定を確定させる。
// これがないと MCP サーバーの command/args/env に `${...}` がそのまま渡り、起動に失敗する。
import type { MCPServerConfigFields } from '../../config/config.js';
import type { LoadedPlugin } from '../types.js';
import {
  substituteUserConfigVariables,
  substitutePluginVariables,
} from './pluginOptionsStorage.js';
import { getLoadedPluginId } from '../management/pluginDependencies.js';

/**
 * Per-plugin configuration values, sourced from `settings.pluginConfigs`.
 * Mirrors the cc-sdk `pluginConfigs` settings field shape.
 *
 * 日本語
 * プラグインごとの設定値。`settings.pluginConfigs` から読み込まれる。
 * cc-sdk（Claude Code SDK）の `pluginConfigs` 設定フィールドと同じ形にしている。
 * 【補足】TypeScript のインデックスシグネチャ `[pluginId: string]: ...` は Java の Map<String, ...> に相当。
 * 例: { "my-plugin@official": { mcpServers: { "db": { token: "xxx", args: ["a","b"] } } } }
 */
export interface PluginConfigsRoot {
  [pluginId: string]: {
    mcpServers?: Record<
      string,
      Record<string, string | number | boolean | string[]>
    >;
  };
}

/**
 * Stable lookup key for a plugin in `settings.pluginConfigs`.
 *
 * - Local / flag / builtin plugins: bare `plugin.name` (they have no marketplace).
 * - Marketplace plugins: `${name}@${marketplace}` (matches cc-sdk convention).
 *
 * Reserved source names (`flag`, `local`, `builtin`) are NOT valid marketplace
 * names, so callers should also try the bare name as a fallback for marketplace
 * plugins to ease config-file authoring.
 *
 * 日本語
 * `settings.pluginConfigs` の中でプラグインを引くための安定したキー。
 *
 * - ローカル / flag / 組み込み（builtin）プラグイン: 素の `plugin.name`（マーケットプレイスが無いため）。
 * - マーケットプレイス由来のプラグイン: `${name}@${marketplace}`（cc-sdk の慣習に合わせる）。
 *
 * 予約済みのソース名（`flag`, `local`, `builtin`）はマーケットプレイス名としては無効なので、
 * 呼び出し側はマーケットプレイス由来プラグインについても素の名前をフォールバックとして試すべき
 * （設定ファイルを書きやすくするため）。
 */
const RESERVED_SOURCES = new Set(['flag', 'local', 'builtin']);

export function getPluginConfigKey(plugin: LoadedPlugin): string {
  if (RESERVED_SOURCES.has(plugin.source)) return plugin.name;
  return `${plugin.name}@${plugin.source}`;
}

/**
 * Lookup helper that tries the canonical id first, then falls back to the bare
 * plugin name. Lets users key marketplace plugins either way in settings.
 *
 * 日本語
 * まず正式な ID（canonical id）で探し、見つからなければ素のプラグイン名で探すルックアップ補助関数。
 * ユーザーは設定でマーケットプレイス由来プラグインをどちらのキーでも書ける。
 * 【補足】`a ?? b` は a が null/undefined のときだけ b を使う演算子（Null 合体演算子）。
 */
function lookupPluginConfig(
  plugin: LoadedPlugin,
  configs: PluginConfigsRoot | undefined,
): PluginConfigsRoot[string] | undefined {
  if (!configs) return undefined;
  const canonical = getPluginConfigKey(plugin);
  return configs[canonical] ?? configs[plugin.name];
}

/**
 * Flatten a user-config dictionary by joining array values into space-separated
 * strings, producing a shape accepted by `substituteUserConfigVariables`.
 *
 * 日本語
 * ユーザー設定の辞書を平坦化する。配列値はスペース区切りの文字列に連結し、
 * `substituteUserConfigVariables` が受け付ける形（値が string/number/boolean のみ）にする。
 * 例: { args: ["--a", "--b"] } → { args: "--a --b" }
 */
function flattenUserConfig(
  userConfig: Record<string, string | number | boolean | string[]>,
): Record<string, string | number | boolean> {
  const flat: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(userConfig)) {
    flat[k] = Array.isArray(v) ? v.join(' ') : v;
  }
  return flat;
}

/**
 * Substitute `${user_config.<key>}` placeholders in a string using the supplied
 * pre-flattened config dictionary. Returns the original value if there are no
 * substitutions or no matching keys.
 *
 * 日本語
 * 事前に平坦化した設定辞書を使い、文字列中の `${user_config.<key>}` プレースホルダーを置換する。
 * 置換対象が無い場合や一致するキーが無い場合は元の値をそのまま返す。
 * 【補足】文字列以外（数値など）や `${user_config.` を含まない文字列は即座にそのまま返す（高速パス）。
 */
function substituteIfNeeded(
  value: unknown,
  flat: Record<string, string | number | boolean>,
): unknown {
  if (typeof value !== 'string') return value;
  if (!value.includes('${user_config.')) return value;
  try {
    return substituteUserConfigVariables(value, flat);
  } catch {
    // Missing keys: leave the original string so we don't crash the loader.
    // 【訳】キーが見つからない場合: ローダーをクラッシュさせないよう、元の文字列のまま残す。
    // 【補足】substituteUserConfigVariables はキー欠落時に例外を投げる仕様なので、ここで握りつぶしている。
    return value;
  }
}

/**
 * Apply a string-transform to every substitutable field of an MCP server config
 * (`command`, `args`, `cwd`, `env` values, `url`, `httpUrl`, `headers` values),
 * mutating in place. Shared by user_config and plugin-path substitution so the
 * field list lives in one spot.
 *
 * 日本語
 * MCP サーバー設定のうち置換可能なすべてのフィールド
 * （`command`, `args`, `cwd`, `env` の値, `url`, `httpUrl`, `headers` の値）に文字列変換を適用し、
 * その場で書き換える（mutate in place）。user_config 置換とプラグインパス置換の両方から共有され、
 * 対象フィールドの一覧を 1 か所にまとめている。
 * 【補足】`additionalStringFields` は呼び出し側が追加で置換したい独自フィールド名（拡張設定用）。
 * 型にないフィールドを扱うため `Record<string, unknown>` にキャストしてアクセスしている。
 */
function applyToMcpServerStringFields(
  cfg: MCPServerConfigFields,
  sub: (value: string) => string,
  additionalStringFields: readonly string[],
): void {
  if (typeof cfg.command === 'string') cfg.command = sub(cfg.command);
  if (Array.isArray(cfg.args)) {
    cfg.args = cfg.args.map((a) => (typeof a === 'string' ? sub(a) : a));
  }
  if (typeof cfg.cwd === 'string') cfg.cwd = sub(cfg.cwd);
  if (cfg.env && typeof cfg.env === 'object') {
    for (const [k, v] of Object.entries(cfg.env)) {
      if (typeof v === 'string') cfg.env[k] = sub(v);
    }
  }
  if (typeof cfg.url === 'string') cfg.url = sub(cfg.url);
  if (typeof cfg.httpUrl === 'string') cfg.httpUrl = sub(cfg.httpUrl);
  const extended = cfg as Record<string, unknown>;
  for (const field of additionalStringFields) {
    if (typeof extended[field] === 'string') {
      extended[field] = sub(extended[field]);
    }
  }
  if (cfg.headers && typeof cfg.headers === 'object') {
    for (const [k, v] of Object.entries(cfg.headers)) {
      if (typeof v === 'string') cfg.headers[k] = sub(v);
    }
  }
}

/**
 * Apply `pluginConfigs.<pid>.mcpServers.<server>` values into the plugin's
 * resolved MCP server configs, substituting `${user_config.<key>}` placeholders
 * in `command`, `args`, `env` values, `url`, `httpUrl`, and `headers`.
 *
 * Mutates `plugin.mcpServers` in place. `plugin.mcpServers` entries are plain
 * objects at this stage (resolveManifestMcpServers returns parsed JSON), so
 * mutation is safe — they're not yet class instances.
 *
 * No-op if the plugin has no MCP servers or no matching pluginConfigs entry.
 *
 * 日本語
 * `pluginConfigs.<pid>.mcpServers.<server>` の値を、プラグインの解決済み MCP サーバー設定に適用する。
 * `command`, `args`, `env` の値, `url`, `httpUrl`, `headers` 内の `${user_config.<key>}` を置換する。
 *
 * `plugin.mcpServers` をその場で書き換える。この段階では `plugin.mcpServers` の各エントリは
 * 素のオブジェクト（resolveManifestMcpServers がパース済み JSON を返す）なので、書き換えても安全
 * — まだクラスのインスタンスにはなっていない。
 *
 * プラグインに MCP サーバーが無い場合や、対応する pluginConfigs エントリが無い場合は何もしない。
 */
export function applyPluginConfigsToMcpServers(
  plugin: LoadedPlugin,
  pluginConfigs: PluginConfigsRoot | undefined,
  additionalStringFields: readonly string[] = [],
): void {
  if (!plugin.mcpServers || Object.keys(plugin.mcpServers).length === 0) return;
  const entry = lookupPluginConfig(plugin, pluginConfigs);
  if (!entry?.mcpServers) return;

  for (const [serverName, serverConfig] of Object.entries(plugin.mcpServers)) {
    const userConfig = entry.mcpServers[serverName];
    if (!userConfig) continue;

    // Build the flattened config once per server, avoiding repeated work inside
    // substituteIfNeeded for each field/element.
    // 【訳】サーバーごとに一度だけ平坦化した設定を作り、各フィールド・各要素ごとに
    // substituteIfNeeded の中で同じ処理を繰り返さないようにする。
    const flat = flattenUserConfig(userConfig);
    applyToMcpServerStringFields(
      serverConfig as MCPServerConfigFields,
      (v) => substituteIfNeeded(v, flat) as string,
      additionalStringFields,
    );
  }
}

/**
 * Substitute branded plugin root/data variables (and `${CLAUDE_*}`
 * aliases) in a plugin's MCP server configs. Runs unconditionally for every
 * plugin MCP server — independent of `settings.pluginConfigs` — so a plugin
 * that only references plugin paths (no `${user_config.*}`) still gets resolved.
 *
 * 日本語
 * プラグインのルート/データディレクトリを表すブランド付き変数（と `${CLAUDE_*}` エイリアス）を
 * プラグインの MCP サーバー設定内で置換する。`settings.pluginConfigs` とは無関係に、
 * すべてのプラグイン MCP サーバーに対して無条件に実行する。そのため、プラグインパスだけを参照し
 * `${user_config.*}` を使わないプラグインでも正しく解決される。
 */
export function applyPluginVariablesToMcpServers(
  plugin: LoadedPlugin,
  additionalStringFields: readonly string[] = [],
): void {
  if (!plugin.mcpServers || Object.keys(plugin.mcpServers).length === 0) return;

  const ctx = { path: plugin.path, pluginId: getLoadedPluginId(plugin) };
  for (const serverConfig of Object.values(plugin.mcpServers)) {
    applyToMcpServerStringFields(
      serverConfig as MCPServerConfigFields,
      (v) => substitutePluginVariables(v, ctx),
      additionalStringFields,
    );
  }
}

/**
 * Convenience wrapper: apply substitution to every plugin in the list.
 *
 * Branded plugin path variables are substituted
 * unconditionally; `${user_config.*}` substitution only runs when the user has
 * configured `pluginConfigs`.
 *
 * 日本語
 * 便利ラッパー: リスト内のすべてのプラグインに置換を適用する。
 *
 * ブランド付きのプラグインパス変数は無条件に置換する。`${user_config.*}` の置換は、
 * ユーザーが `pluginConfigs` を設定している場合のみ実行する。
 * 【補足】順序はパス変数 → user_config。呼び出し元は plugins/management/sessionPluginRuntime.ts。
 */
export function applyPluginConfigsToPlugins(
  plugins: LoadedPlugin[],
  pluginConfigs: PluginConfigsRoot | undefined,
  additionalStringFields: readonly string[] = [],
): void {
  for (const plugin of plugins) {
    applyPluginVariablesToMcpServers(plugin, additionalStringFields);
  }
  if (!pluginConfigs) return;
  for (const plugin of plugins) {
    applyPluginConfigsToMcpServers(plugin, pluginConfigs, additionalStringFields);
  }
}
