/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteFileSync } from '../utils/atomicFileWrite.js';
import { stripAnsiAndControl } from '../utils/textUtils.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { redactUrlCredentials } from './redaction.js';
import {
  loadMarketplaceConfigFromSource,
  resolveExistingLocalExtensionSource,
} from './marketplace.js';
import { quarantineCorruptFile } from './corruptFile.js';
import type { ExtensionInstallMetadata } from '../config/config.js';
import type {
  ClaudeMarketplaceConfig,
  ClaudeMarketplacePluginConfig,
} from './claude-converter.js';

// 【補足】このファイルの役割: 拡張機能（extension / plugin）の「マーケットプレイス」ソースの管理と、
// そこからインストール可能なプラグイン一覧を発見（discover）する処理をまとめたもの。
// - SourceRegistryStore: ユーザーが追加したマーケットプレイス一覧を JSON ファイルに永続化する。
// - discoverPlugins(): 各マーケットプレイスの設定（marketplace.json 等）を読み、プラグイン一覧を平坦化する。
// 主な呼び出し元: packages/core/src/extension/extensionManager.ts（ExtensionManager の
// コンストラクタで SourceRegistryStore を生成、discoverPlugins() メソッドから本ファイルの discoverPlugins を呼ぶ）。
// その結果は CLI の Discover タブ（packages/cli/src/ui/components/extensions/tabs/DiscoverTab.tsx 等）で表示される。
// マーケットプレイス由来の文字列は信頼できない入力なので、表示前に制御文字を除去する点がセキュリティ上の要点。

const debugLogger = createDebugLogger('SOURCE_REGISTRY');

// 【補足】ソースの種類を表す文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列。
export type ExtensionSourceType = 'github' | 'git' | 'http' | 'local';

/**
 * A persisted marketplace source the user has added (Marketplaces tab).
 *
 * 日本語
 * ユーザーが追加し、永続化されたマーケットプレイスのソース（Marketplaces タブで表示）。
 */
export interface ExtensionSource {
  /** Display name (from the marketplace config `name`, or derived). （表示名。マーケットプレイス設定の `name`、または導出された名前） */
  name: string;
  /** Source input; explicit-cwd local additions persist an absolute path. （ソースの入力値。cwd を明示したローカル追加では絶対パスを保存する） */
  source: string;
  type: ExtensionSourceType;
  /** ISO timestamp recorded when the source was added. （ソース追加時に記録した ISO 形式のタイムスタンプ） */
  addedAt?: string;
  /** ISO timestamp of the last successful (re)fetch / update. （最後に（再）取得・更新が成功した時刻の ISO タイムスタンプ） */
  lastUpdatedAt?: string;
}

/**
 * A single installable plugin surfaced by the Discover view.
 *
 * 日本語
 * Discover 画面に表示される、インストール可能な 1 つのプラグイン。
 * 【注意: 実装との差異】この JSDoc は直後の DiscoveredPluginComponents ではなく、
 * 下の DiscoveredPlugin インターフェースを説明していると思われる（位置がずれている）。
 */
/** Components a plugin declares in its marketplace entry ("Will install"). （プラグインがマーケットプレイスのエントリで宣言する構成要素。「Will install（インストールされるもの）」表示用） */
export interface DiscoveredPluginComponents {
  skills?: string[];
  commands?: string[];
  agents?: string[];
  mcpServers?: string[];
}

export interface DiscoveredPlugin {
  /** Name of the marketplace this plugin came from. （このプラグインの取得元マーケットプレイス名） */
  marketplaceName: string;
  name: string;
  description?: string;
  version?: string;
  author?: string;
  homepage?: string;
  category?: string;
  /** Best-effort last-updated string when the marketplace entry provides one. （マーケットプレイスのエントリが提供していれば、ベストエフォートで取得した最終更新文字列） */
  lastUpdated?: string;
  /** Best-effort install/download count when the marketplace entry provides one. （エントリが提供していれば、ベストエフォートで取得したインストール/ダウンロード数） */
  installs?: number;
  /** Components the plugin declares (for the "Will install" summary). （プラグインが宣言する構成要素。「Will install」要約用） */
  components?: DiscoveredPluginComponents;
  /** Source string suitable for `parseInstallSource`. （`parseInstallSource` にそのまま渡せるソース文字列） */
  installSource: string;
  /** Whether an extension with this name is already installed. （同名の拡張機能がすでにインストール済みかどうか） */
  installed: boolean;
}

// 【補足】以下の asNameList / asMcpNames / pluginLastUpdated / pluginInstalls は、
// マーケットプレイスの JSON（形式が揃っていない外部データ）から表示用の値を安全に取り出すヘルパー。
// 型が期待と違う場合は undefined を返し、UI 側で「表示しない」扱いにする。
function asNameList(
  value: string | string[] | undefined,
): string[] | undefined {
  return Array.isArray(value) && value.length > 0 ? value : undefined;
}

function asMcpNames(
  value: string | Record<string, unknown> | undefined,
): string[] | undefined {
  if (value && typeof value === 'object') {
    const names = Object.keys(value);
    return names.length > 0 ? names : undefined;
  }
  return undefined;
}

function pluginComponents(
  plugin: ClaudeMarketplacePluginConfig,
): DiscoveredPluginComponents | undefined {
  // Component names render raw in the Discover "Will install" summary, so scrub
  // them like the other untrusted marketplace fields to block ANSI injection.
  //
  // 日本語
  // 構成要素名は Discover の「Will install」要約にそのまま描画されるため、
  // 他の信頼できないマーケットプレイス由来フィールドと同様に無害化し、ANSI エスケープの注入を防ぐ。
  const components: DiscoveredPluginComponents = {
    skills: asNameList(plugin.skills)?.map((s) => sanitizeDisplay(s)),
    commands: asNameList(plugin.commands)?.map((s) => sanitizeDisplay(s)),
    agents: asNameList(plugin.agents)?.map((s) => sanitizeDisplay(s)),
    mcpServers: asMcpNames(plugin.mcpServers)?.map((s) => sanitizeDisplay(s)),
  };
  return Object.values(components).some(Boolean) ? components : undefined;
}

function pluginLastUpdated(
  plugin: ClaudeMarketplacePluginConfig,
): string | undefined {
  // 【補足】`as unknown as Record<...>` は型定義に無いキーを読むための二段キャスト。
  // マーケットプレイスごとにキー名が異なる（lastUpdated / updatedAt / updated）ので順に試す。
  const record = plugin as unknown as Record<string, unknown>;
  const value =
    record['lastUpdated'] ?? record['updatedAt'] ?? record['updated'];
  return typeof value === 'string' ? value : undefined;
}

function pluginInstalls(
  plugin: ClaudeMarketplacePluginConfig,
): number | undefined {
  const record = plugin as unknown as Record<string, unknown>;
  const value =
    record['installs'] ?? record['installCount'] ?? record['downloads'];
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

/**
 * Classifies a marketplace source string into a {@link ExtensionSourceType}
 * using format heuristics only (no network / filesystem access required for a
 * confident answer, beyond an optional existence check the caller may do).
 *
 * 日本語
 * マーケットプレイスのソース文字列を、書式のヒューリスティックだけで {@link ExtensionSourceType} に分類する
 * （呼び出し側が任意で行う存在チェックを除き、ネットワークやファイルシステムへのアクセスは不要）。
 * 【補足】判定順: `git@` / `sso://` → git、http(s) URL → github.com なら github それ以外は http、
 * `owner/repo` 形式 → github、どれにも当たらなければ local。
 * 呼び出し元: extensionManager.ts でマーケットプレイス追加時に type を決めるのに使う。
 */
export function parseExtensionSourceType(source: string): ExtensionSourceType {
  const trimmed = source.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('git@') || lower.startsWith('sso://')) {
    return 'git';
  }
  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    return isGitHubHost(trimmed) ? 'github' : 'http';
  }
  if (isOwnerRepoShorthand(trimmed)) {
    return 'github';
  }
  return 'local';
}

function isGitHubHost(url: string): boolean {
  try {
    return new URL(url).hostname === 'github.com';
  } catch {
    return false;
  }
}

function isOwnerRepoShorthand(source: string): boolean {
  return /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(source);
}

/**
 * Builds the install-source string fed to `parseInstallSource` for a discovered
 * plugin. For repo/local sources this is `<marketplace>:<pluginName>`,
 * which the existing installer resolves against the marketplace's
 * `marketplace.json`. For direct-JSON (`http`) sources it is derived from
 * the per-plugin `source` field.
 *
 * 日本語
 * 発見したプラグインについて、`parseInstallSource` に渡すインストールソース文字列を組み立てる。
 * リポジトリ/ローカルのソースでは `<marketplace>:<pluginName>` 形式になり、既存のインストーラーが
 * マーケットプレイスの `marketplace.json` を参照して解決する。JSON を直接指す（`http`）ソースでは、
 * プラグインごとの `source` フィールドから導出する。
 * 【補足】http ソースは遠隔の第三者が中身を決められるため、ローカルパス（絶対パス・`.`・`~` 始まり）を
 * 指すエントリは拒否し、プラグイン名だけを返す（パストラバーサル等のセキュリティ対策）。
 */
function resolveInstallSource(
  marketplace: ExtensionSource,
  plugin: ClaudeMarketplacePluginConfig,
): string {
  if (marketplace.type !== 'http') {
    return `${marketplace.source}:${plugin.name}`;
  }
  const src = plugin.source;
  if (typeof src === 'string') {
    // A remote marketplace must not be able to point the installer at an
    // arbitrary local filesystem path (e.g. "/opt/secret" or "../../etc").
    //
    // 日本語
    // リモートのマーケットプレイスが、インストーラーを任意のローカルファイルシステムパス
    // （例: "/opt/secret" や "../../etc"）へ向けられてはならない。
    if (path.isAbsolute(src) || src.startsWith('.') || src.startsWith('~')) {
      debugLogger.warn(
        `Ignoring local path source "${src}" from remote marketplace "${marketplace.source}".`,
      );
      return plugin.name;
    }
    return src.includes(':') ? src : `${src}:${plugin.name}`;
  }
  if (src && src.source === 'github') {
    return `${src.repo}:${plugin.name}`;
  }
  if (src && src.source === 'url') {
    // Same local-path guard as the string-source branch above: a remote
    // marketplace must not be able to redirect the installer at a local
    // filesystem path via the structured `{ source: 'url' }` form either.
    //
    // 日本語
    // 上の文字列ソース分岐と同じローカルパス対策: 構造化された `{ source: 'url' }` 形式でも、
    // リモートのマーケットプレイスがインストーラーをローカルのパスへ誘導できないようにする。
    if (
      typeof src.url === 'string' &&
      (path.isAbsolute(src.url) ||
        src.url.startsWith('.') ||
        src.url.startsWith('~'))
    ) {
      debugLogger.warn(
        `Ignoring local path source "${src.url}" from remote marketplace "${marketplace.source}".`,
      );
      return plugin.name;
    }
    return src.url;
  }
  return plugin.name;
}

/**
 * Strips terminal escape/control sequences from untrusted marketplace text.
 * Plugin metadata is rendered in the TUI before the user consents to install,
 * so a hostile source could otherwise embed ANSI/OSC sequences to move the
 * cursor, clear lines, or spoof UI. Install resolution uses the raw plugin
 * fields, so sanitizing the display copy here is safe.
 *
 * 日本語
 * 信頼できないマーケットプレイス由来テキストから、端末のエスケープ/制御シーケンスを取り除く。
 * プラグインのメタデータはユーザーがインストールに同意する前に TUI へ描画されるため、
 * 悪意あるソースが ANSI/OSC シーケンスを埋め込んでカーソル移動・行消去・UI 偽装を行えてしまう。
 * インストールの解決には生のプラグインフィールドを使うので、ここで表示用のコピーだけを無害化しても安全。
 * 【補足】下の 3 行は TypeScript の関数オーバーロード宣言。string を渡せば string、
 * undefined を含みうる値なら string | undefined が返る、と型を絞り込むためのもの（実装は最後の 1 つ）。
 */

function sanitizeDisplay(text: string): string;
function sanitizeDisplay(text: string | undefined): string | undefined;
function sanitizeDisplay(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  // Delegates to the single shared implementation so the rule can't drift.
  // 共通実装 1 つに委譲し、無害化のルールが場所ごとにずれないようにする。
  return stripAnsiAndControl(text);
}

// 【補足】1 つのマーケットプレイス設定から DiscoveredPlugin の配列を作る。
// 表示用フィールドはすべて sanitizeDisplay を通し、installSource / installed は生の値から作る。
function pluginsFromConfig(
  marketplace: ExtensionSource,
  config: ClaudeMarketplaceConfig,
  installedNames: ReadonlySet<string>,
): DiscoveredPlugin[] {
  return (config.plugins ?? []).map((plugin) => ({
    marketplaceName: sanitizeDisplay(config.name || marketplace.name),
    name: sanitizeDisplay(plugin.name),
    description: sanitizeDisplay(plugin.description),
    // `version` and `lastUpdated` render in the pre-consent Discover detail via
    // `t()` (no escaping), so they need the same scrubbing as the other
    // untrusted display fields. `category` has no sink today but is wrapped for
    // consistency / future-proofing.
    //
    // 日本語
    // `version` と `lastUpdated` は同意前の Discover 詳細画面で `t()`（エスケープなし）経由で描画されるため、
    // 他の信頼できない表示フィールドと同じ無害化が必要。`category` は現状描画箇所が無いが、
    // 一貫性と将来への備えのためにラップしている。
    version: sanitizeDisplay(plugin.version),
    author: sanitizeDisplay(plugin.author?.name),
    homepage: sanitizeDisplay(plugin.homepage),
    category: sanitizeDisplay(plugin.category),
    lastUpdated: sanitizeDisplay(pluginLastUpdated(plugin)),
    installs: pluginInstalls(plugin),
    components: pluginComponents(plugin),
    installSource: resolveInstallSource(marketplace, plugin),
    installed: installedNames.has(plugin.name),
  }));
}

/**
 * Persists the list of marketplace sources the user has added.
 *
 * 日本語
 * ユーザーが追加したマーケットプレイスソースの一覧を永続化する。
 * 【補足】`constructor(private readonly filePath: string)` は TypeScript の「パラメータプロパティ」で、
 * Java でいうフィールド宣言＋コンストラクタ代入を 1 行で書いたもの。
 * filePath は extensionManager.ts でユーザーの設定ディレクトリ配下の JSON ファイルとして渡される。
 * 毎回ファイルを読み直す（メモリにキャッシュしない）ため、他プロセスの更新も次回の read で反映される。
 */
export class SourceRegistryStore {
  constructor(private readonly filePath: string) {}

  // 【補足】ファイルを読んで配列を返す。ファイルが無い・読めない・壊れている場合はいずれも空配列。
  // 読み取りエラーと JSON 破損で扱いを分けている点に注意（破損時のみ退避＝quarantine する）。
  read(): ExtensionSource[] {
    let content: string;
    try {
      content = fs.readFileSync(this.filePath, 'utf-8');
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        (error as NodeJS.ErrnoException).code === 'ENOENT'
      ) {
        return [];
      }
      // A transient read error (permission/too-many-files/…) — the file may be
      // valid, so do NOT quarantine it; only a parse failure below does that.
      //
      // `debugLogger.error` is gated behind QWEN_DEBUG_LOG_FILE (unset for
      // almost all users), so without an stderr line the user's source list
      // would appear to vanish with no trail. Mirror the
      // `quarantineCorruptFile` pattern and surface it on stderr too.
      //
      // 日本語
      // 一時的な読み取りエラー（権限不足/ファイルを開きすぎ 等）の場合、ファイル自体は正常かもしれないので
      // 退避（quarantine）はしない。退避するのは下の JSON パース失敗時だけ。
      //
      // `debugLogger.error` は QWEN_DEBUG_LOG_FILE が設定されている場合しか出力されない（ほぼ全ユーザーは未設定）。
      // stderr に 1 行出さないと、ユーザーのソース一覧が痕跡なく消えたように見えてしまう。
      // `quarantineCorruptFile` と同じパターンで stderr にも表示する。
      process.stderr.write(
        `[warn] Could not read marketplace registry at ${this.filePath}: ${
          error instanceof Error ? error.message : String(error)
        }. Using an empty source list for this session.\n`,
      );
      debugLogger.error('Error reading marketplace registry:', error);
      return [];
    }
    try {
      const parsed = JSON.parse(content);
      return Array.isArray(parsed) ? (parsed as ExtensionSource[]) : [];
    } catch (parseError) {
      // Genuine corruption: move the file aside so the next `add`/`remove`
      // write can't clobber a recoverable (e.g. truncated) source list with
      // the empty default returned below.
      //
      // 日本語
      // 本当に壊れている場合: ファイルを脇へ移動し、次の `add`/`remove` の書き込みが、
      // 復旧可能かもしれない（例: 途中で切れた）ソース一覧を下で返す空のデフォルトで上書きしないようにする。
      debugLogger.error('Corrupt marketplace registry:', parseError);
      quarantineCorruptFile(this.filePath);
      return [];
    }
  }

  // 【補足】親ディレクトリを作成したうえで、アトミック書き込み（一時ファイル→rename）で保存する。
  // 書き込み途中でクラッシュしても中途半端な JSON が残らないようにするため。
  private write(sources: ExtensionSource[]): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    atomicWriteFileSync(this.filePath, JSON.stringify(sources, null, 2));
  }

  /**
   * Adds (or replaces, when name/source matches) a marketplace source.
   *
   * 日本語
   * マーケットプレイスソースを追加する（name か source が一致する既存エントリがあれば置き換える）。
   * 【補足】filter の条件は「name も source も異なるものだけ残す」なので、どちらか一方でも一致すれば除去される。
   */
  add(source: ExtensionSource): void {
    const sources = this.read().filter(
      (existing) =>
        existing.name !== source.name && existing.source !== source.source,
    );
    sources.push(source);
    this.write(sources);
  }

  /** Removes a marketplace by name. Returns true if anything was removed. （名前でマーケットプレイスを削除する。何か削除できたら true を返す） */
  remove(name: string): boolean {
    const sources = this.read();
    const next = sources.filter((s) => s.name !== name);
    if (next.length === sources.length) {
      return false;
    }
    this.write(next);
    return true;
  }
}

/**
 * Loads each configured marketplace and flattens their plugin lists into a
 * single de-duplicated {@link DiscoveredPlugin} array, tagging which entries are
 * already installed. Marketplaces that fail to load are skipped (and logged) so
 * one bad source does not break discovery.
 *
 * 日本語
 * 設定済みの各マーケットプレイスを読み込み、プラグイン一覧を平坦化して重複を除いた
 * {@link DiscoveredPlugin} 配列にまとめ、インストール済みのエントリに印を付ける。
 * 読み込みに失敗したマーケットプレイスはスキップ（ログ出力）し、1 つの不良ソースで発見処理全体が壊れないようにする。
 * 【補足】処理の流れ:
 *   1. 全ソースを Promise.all で並行に読み込む（各ソースの例外は個別に catch して [] を返すので、全体は reject しない）。
 *   2. ローカルソースは resolveExistingLocalExtensionSource で実在パスへ解決する（cwd 指定時は cwd 基準）。
 *   3. loadMarketplaceConfigFromSource でマーケットプレイス設定を取得（networkPolicy でネットワーク利用を制御）。
 *   4. pluginsFromConfig で表示用データに変換し、最後に `marketplace/plugin` キーで重複除去する。
 * 呼び出し元: extensionManager.ts の ExtensionManager.discoverPlugins()。
 */
export async function discoverPlugins(
  sources: readonly ExtensionSource[],
  installedNames: ReadonlySet<string>,
  networkPolicy?: ExtensionInstallMetadata['networkPolicy'],
  cwd?: string,
): Promise<DiscoveredPlugin[]> {
  const results = await Promise.all(
    sources.map(async (marketplace) => {
      try {
        const source = await resolveExistingLocalExtensionSource(
          marketplace.source,
          cwd,
        );
        const config =
          cwd === undefined
            ? await loadMarketplaceConfigFromSource(source, networkPolicy)
            : await loadMarketplaceConfigFromSource(source, networkPolicy, cwd);
        if (!config) {
          debugLogger.debug(
            `No marketplace config resolved for ${redactUrlCredentials(
              marketplace.source,
            )}`,
          );
          return [];
        }
        return pluginsFromConfig(
          { ...marketplace, source },
          config,
          installedNames,
        );
      } catch (error) {
        debugLogger.error(
          `Failed to discover plugins from ${redactUrlCredentials(
            marketplace.source,
          )}:`,
          error,
        );
        return [];
      }
    }),
  );

  // De-duplicate by `${marketplaceName}/${pluginName}` to keep distinct plugins
  // that happen to share a name across different sources.
  //
  // 日本語
  // `${marketplaceName}/${pluginName}` で重複を除去する。異なるソース間でたまたま同名の
  // 別プラグインがあっても、両方とも残せるようにするため。
  const seen = new Set<string>();
  const deduped: DiscoveredPlugin[] = [];
  for (const plugin of results.flat()) {
    const key = `${plugin.marketplaceName}/${plugin.name}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(plugin);
  }
  return deduped;
}
