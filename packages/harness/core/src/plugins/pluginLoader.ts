/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { rememberPluginHookRefs } from '../hooks/hookConfigurationRef.js';
import { readFile, access, readdir, stat, realpath } from 'node:fs/promises';
import { join, resolve, basename } from 'node:path';
import { constants } from 'node:fs';

import {
  McpServerConfigSchema,
  PluginHooksConfigSchema,
  PluginHooksSchema,
  PluginManifestSchema,
  RECOGNIZED_BUT_UNIMPLEMENTED_FIELDS,
} from './schemas.js';
import type { CommandMetadata } from './schemas.js';
import type {
  LoadedPlugin,
  PluginComponent,
  PluginError,
  PluginLoadResult,
  PluginHooksConfig,
} from './types.js';
import { formatManifestError } from './validation/manifestErrors.js';
import { debugLogger } from '../utils/debugLogger.js';
import { getErrorMessage } from '../utils/errors.js';
import { isPathContained } from '../utils/pathContainment.js';
import { runLogger } from '../utils/runLogger.js';
import { BRAND_PLUGIN_META_DIR } from '../config/brand.js';

// 【補足】このファイルの役割: ディスク上のプラグインディレクトリを読み込み、LoadedPlugin（types.ts）に変換する。
// プラグインの構成は 2 通りで解決される:
//   1. マニフェスト（<メタディレクトリ>/plugin.json）があればそれを正とし、宣言されたパスを使う
//   2. 無ければ「慣例（convention）」で commands/、agents/、skills/、hooks/hooks.json、.mcp.json などを自動検出
// 主な公開関数:
//   - loadPluginFromDirectory: 1 プラグインを読み込む（インストール・更新・セッション起動時に使用）
//   - loadAllPlugins: ディレクトリ配下の全プラグインを読み込む
//   - looksLikePluginRoot / hasPluginConventionContent: 「プラグインらしいか」の判定（アーカイブ展開後の判定にも使用）
// 主な呼び出し元: management/pluginManager.ts、management/pluginInstallationHelpers.ts、
// management/pluginAutoUpdate.ts、pluginArchiveRoot.ts、management/pluginZipUtils.ts。
// セキュリティ上の要点: マニフェストで宣言されたコンポーネントのパスは字面上（lexical）で
// プラグインディレクトリ外を指していないかを検査する。実際に読み込む hooks / MCP の JSON ファイルは
// realpath で解決してから、シンボリックリンクでの脱出も含めて検査する。

/** Current brand first; retain the existing Claude plugin compatibility. （現在のブランドのメタディレクトリを優先し、既存の Claude 用プラグイン（.claude-plugin）との互換性も維持する） */
export const PLUGIN_META_DIRS = [BRAND_PLUGIN_META_DIR, '.claude-plugin'] as const;

/**
 * Convention directories/files that identify a plugin.
 * Shared between discovery (hasPluginConventionContent) and validation (plugins validate).
 * （プラグインであることを示す慣例的なディレクトリ/ファイル。探索（hasPluginConventionContent）と
 * 検証（plugins validate コマンド）で共有する）
 * 【補足】checkType はディレクトリ/ファイルのどちらとして存在確認するか、isJson は JSON として妥当かも見る対象か。
 * 各要素の `'dir' as const` は、型を string ではなくリテラル型 'dir' に固定するための指定。
 */
export const PLUGIN_CONVENTION_ENTRIES = [
  { path: 'commands', label: 'commands/', checkType: 'dir' as const },
  { path: 'skills', label: 'skills/', checkType: 'dir' as const },
  { path: 'agents', label: 'agents/', checkType: 'dir' as const },
  {
    path: 'hooks/hooks.json',
    label: 'hooks/hooks.json',
    checkType: 'file' as const,
    isJson: true,
  },
  { path: 'output-styles', label: 'output-styles/', checkType: 'dir' as const },
  { path: 'workflows', label: 'workflows/', checkType: 'dir' as const },
  { path: 'bin', label: 'bin/', checkType: 'dir' as const },
  {
    path: '.mcp.json',
    label: '.mcp.json',
    checkType: 'file' as const,
    isJson: true,
  },
  // Fallback for ecosystems that ship `mcp.json` (no leading dot) — same
  // contract as `.mcp.json`. Order matters for resolution: `.mcp.json` always
  // wins when both are present (see `resolveManifestMcpServers`); the two are
  // never merged.
  // `mcp.json`（先頭のドット無し）を同梱するエコシステム向けの代替 — `.mcp.json` と同じ仕様。
  // 解決時は順番が重要: 両方ある場合は常に `.mcp.json` が優先され（`resolveManifestMcpServers` 参照）、
  // 2 つがマージされることはない。
  {
    path: 'mcp.json',
    label: 'mcp.json',
    checkType: 'file' as const,
    isJson: true,
  },
] as const;

/**
 * Convention-based MCP server config candidates, listed in priority order.
 * The first existing file wins; the rest are ignored (never merged) so a
 * single plugin can't accidentally start two batches of MCP servers.
 * （慣例ベースの MCP サーバー設定ファイルの候補。優先順に並べている。最初に見つかったファイルが採用され、
 * 残りは無視される（マージしない）。1 つのプラグインが誤って MCP サーバー群を 2 組起動しないようにするため）
 */
const MCP_CONVENTION_FILES = ['.mcp.json', 'mcp.json'] as const;

/**
 * Allowlisted keys for plugin manifest `settings`.
 * Only these keys are kept when merging plugin settings.
 * （プラグインマニフェストの `settings` で許可されたキー。プラグイン設定をマージするときはこれらのキーだけを残す）
 * 【補足】プラグインが権限設定など危険な設定を勝手に上書きできないよう、許可リスト方式にしている。
 * 現在は 'agent'（既定のエージェント指定と思われる【推測】）だけ。
 */
const PLUGIN_SETTINGS_ALLOWLIST = new Set(['agent']);

/**
 * Check if a file or directory exists.
 * （ファイルまたはディレクトリが存在するかを調べる）
 */
async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Find the plugin manifest path, checking the current brand before compatibility directories.
 * Returns the first existing path, or null if no manifest exists.
 * （プラグインマニフェストのパスを探す。現在のブランドのディレクトリを互換用ディレクトリより先に調べ、
 * 最初に見つかったパスを返す。マニフェストが無ければ null）
 * 【補足】例: <dir>/.qwen-plugin/plugin.json → 無ければ <dir>/.claude-plugin/plugin.json【推測: ブランド名は brand.ts 依存】。
 */
export async function findManifestPath(
  pluginDir: string,
): Promise<string | null> {
  for (const metaDir of PLUGIN_META_DIRS) {
    const candidate = join(pluginDir, metaDir, 'plugin.json');
    if (await exists(candidate)) return candidate;
  }
  return null;
}

/**
 * Check if a path is a directory.
 * （パスがディレクトリかを調べる。存在しなければ false）
 */
async function isDirectory(path: string): Promise<boolean> {
  try {
    const s = await stat(path);
    return s.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Load a single plugin from a directory.
 *
 * The manifest file is at: `<plugin metadata directory>/plugin.json`.
 *
 * Convention directories (commands/, agents/, skills/, hooks/, output-styles/, workflows/)
 * are auto-discovered if present.
 *
 * 日本語
 * ディレクトリから 1 つのプラグインを読み込む。
 *
 * マニフェストファイルは `<プラグインのメタデータディレクトリ>/plugin.json` にある。
 *
 * 慣例ディレクトリ（commands/、agents/、skills/、hooks/、output-styles/、workflows/）は、
 * 存在すれば自動的に検出される。
 *
 * 【補足】処理の流れ:
 *   1. マニフェストがあれば読んで zod で検証（失敗なら manifest-parse-error を返す）。無ければフォルダ名を名前にする。
 *   2. マニフェストで宣言されていない種類だけ、慣例ディレクトリの有無を並列に調べる。
 *   3. マニフェストで宣言されたパスを解決・検証する（プラグイン外を指すものは警告として除外）。
 *   4. フック・MCP サーバー・settings（許可リストでフィルター）を解決する。
 *   5. LoadedPlugin を組み立てて { ok: true, plugin } を返す。
 * 戻り値は `{ ok: true; plugin } | { ok: false; error }` という成功/失敗のユニオン（例外を投げずに結果で返す方式）。
 *
 * @param dir Absolute path to plugin directory （プラグインディレクトリの絶対パス）
 * @param source Where this plugin was loaded from (e.g., "local", "flag", marketplace name) （読み込み元。例: "local"、"flag"、マーケットプレイス名）
 * @param repository Repository/marketplace identifier （リポジトリ/マーケットプレイスの識別子）
 * @param options Additional options （追加オプション）
 */
export async function loadPluginFromDirectory(
  dir: string,
  source: string,
  repository: string,
  options?: {
    /** Override enabled state （有効状態を上書きする） */
    enabled?: boolean;
    /** Git commit SHA for version pinning （バージョン固定用の git コミット SHA） */
    sha?: string;
    /** Override plugin name instead of deriving from directory basename （ディレクトリ名から導出する代わりに使うプラグイン名） */
    nameOverride?: string;
    /** Collect parser failures that runtime normally logs and skips. （通常の実行時はログに出してスキップするパース失敗を、警告として収集する） */
    collectValidationWarnings?: boolean;
  },
): Promise<
  { ok: true; plugin: LoadedPlugin } | { ok: false; error: PluginError }
> {
  const pluginDir = resolve(dir);
  const manifestPath = await findManifestPath(pluginDir);

  // Determine plugin identity: use manifest when present, convention fallback otherwise
  // プラグインの身元（名前・バージョン）を決める: マニフェストがあればそれを使い、無ければ慣例で代替する
  let manifest: ReturnType<typeof PluginManifestSchema.parse>;
  let name: string;
  let version: string;

  if (manifestPath) {
    // Manifest exists: read, validate, and use it as authoritative source
    // マニフェストがある: 読み込んで検証し、正式な情報源として使う
    try {
      const raw = await readFile(manifestPath, 'utf-8');
      const json = JSON.parse(raw);
      manifest = PluginManifestSchema.parse(json);
      name = options?.nameOverride || manifest.name;
      version = manifest.version ?? 'local';

      // Warn for recognized-but-unimplemented manifest fields
      // 認識はするが未実装のマニフェストフィールドについて警告する
      if (json && typeof json === 'object') {
        for (const field of RECOGNIZED_BUT_UNIMPLEMENTED_FIELDS) {
          if (field in (json as Record<string, unknown>)) {
            runLogger.warn(
              `Plugin '${name}' (${source}) declares '${field}' but it is not yet implemented; field will be ignored.`,
            );
          }
        }
      }
    } catch (error) {
      return {
        ok: false,
        error: {
          type: 'manifest-parse-error',
          source,
          plugin: options?.nameOverride || basename(pluginDir),
          manifestPath,
          parseError: formatManifestError(error),
        },
      };
    }
  } else {
    // No manifest: convention-based discovery (folder name = plugin name)
    // マニフェストが無い: 慣例ベースで探索する（フォルダ名 = プラグイン名。先頭のドットは除く）
    name =
      options?.nameOverride ||
      basename(pluginDir).replace(/^\.+/, '') ||
      basename(pluginDir);
    version = 'local';
    manifest = { name, version, description: '' } as ReturnType<
      typeof PluginManifestSchema.parse
    >;
  }

  // Non-fatal warnings collected during loading
  // 読み込み中に集める、致命的でない警告
  // 【補足】parserWarnings は collectValidationWarnings 指定時だけ warnings と同じ配列を指し、
  // それ以外は捨てられる空配列（MCP 設定のパース失敗を収集するかどうかの切り替え）。
  const warnings: PluginError[] = [];
  const parserWarnings = options?.collectValidationWarnings ? warnings : [];

  // Discover convention directories — each resource type is mutually exclusive:
  // if the manifest declares a field, skip the convention directory for that type.
  // bin/ is purely convention-based (no manifest field) — always detected.
  // 慣例ディレクトリを探索する — 各リソース種別は排他的: マニフェストがそのフィールドを宣言していれば、
  // その種別の慣例ディレクトリは見ない。bin/ は純粋に慣例のみ（マニフェストのフィールドが無い）なので常に検出する。
  // 【補足】Promise.all で並列に実行し、分割代入で結果を受け取る（宣言済みの種別は Promise.resolve(false) で即値）。
  const [
    hasCommandsDir,
    hasAgentsDir,
    hasSkillsDir,
    hasOutputStylesDir,
    hasWorkflowsDir,
    hooksResult,
    hasBinDir,
  ] = await Promise.all([
    !manifest.commands
      ? isDirectory(join(pluginDir, 'commands'))
      : Promise.resolve(false),
    !manifest.agents
      ? isDirectory(join(pluginDir, 'agents'))
      : Promise.resolve(false),
    !manifest.skills
      ? isDirectory(join(pluginDir, 'skills'))
      : Promise.resolve(false),
    !manifest.outputStyles
      ? isDirectory(join(pluginDir, 'output-styles'))
      : Promise.resolve(false),
    !hasManifestWorkflows(manifest)
      ? isDirectory(join(pluginDir, 'workflows'))
      : Promise.resolve(false),
    !manifest.hooks
      ? loadHooksConfig(pluginDir, name, warnings)
      : Promise.resolve(undefined),
    isDirectory(join(pluginDir, 'bin')),
  ]);

  // Resolve manifest-declared paths for each resource type
  // リソース種別ごとに、マニフェストで宣言されたパスを解決する
  const [
    commandsPaths,
    agentsPaths,
    skillsPaths,
    outputStylesPaths,
    workflowsPaths,
  ] = await Promise.all([
    resolveAndValidateManifestPaths(
      pluginDir,
      manifest.name,
      manifest.commands,
      'commands',
      warnings,
    ),
    resolveAndValidateManifestPaths(
      pluginDir,
      manifest.name,
      manifest.agents,
      'agents',
      warnings,
    ),
    resolveAndValidateManifestPaths(
      pluginDir,
      manifest.name,
      manifest.skills,
      'skills',
      warnings,
    ),
    resolveAndValidateManifestPaths(
      pluginDir,
      manifest.name,
      manifest.outputStyles,
      'output-styles',
      warnings,
    ),
    resolveAndValidateManifestPaths(
      pluginDir,
      manifest.name,
      manifestWorkflowPaths(manifest),
      'workflows',
      warnings,
    ),
  ]);

  // Resolve hooks: manifest hooks when declared, otherwise convention hooks already loaded above
  // フックを解決する: マニフェストで宣言されていればそれを、無ければ上ですでに読み込んだ慣例のフックを使う
  // 【補足】`manifestPath!` の `!` は非 null アサーション。manifest.hooks があるならマニフェストが存在するので null ではない。
  let finalHooks: PluginHooksConfig | undefined = hooksResult;
  if (manifest.hooks) {
    finalHooks = await resolveManifestHooks(
      pluginDir,
      manifest.hooks,
      name,
      warnings,
      manifestPath!,
    );
  }

  // Process MCP servers (convention .mcp.json + manifest declarations)
  // MCP サーバーを処理する（慣例の .mcp.json + マニフェストの宣言）
  const mcpServers = await resolveManifestMcpServers(
    pluginDir,
    manifest.mcpServers,
    name,
    parserWarnings,
  );

  // Filter settings through allowlist
  // settings を許可リストでフィルターする
  const filteredSettings = manifest.settings
    ? Object.fromEntries(
        Object.entries(manifest.settings).filter(([k]) =>
          PLUGIN_SETTINGS_ALLOWLIST.has(k),
        ),
      )
    : undefined;

  const plugin: LoadedPlugin = {
    name,
    displayName: manifest.displayName,
    manifest,
    path: pluginDir,
    source,
    repository,
    enabled: options?.enabled ?? true,
    sha: options?.sha,

    // Convention directories (only set when manifest does NOT declare the field)
    // 慣例ディレクトリ（マニフェストがそのフィールドを宣言していない場合だけ設定される）
    commandsPath: hasCommandsDir ? join(pluginDir, 'commands') : undefined,
    agentsPath: hasAgentsDir ? join(pluginDir, 'agents') : undefined,
    skillsPath: hasSkillsDir ? join(pluginDir, 'skills') : undefined,
    outputStylesPath: hasOutputStylesDir
      ? join(pluginDir, 'output-styles')
      : undefined,
    workflowsPath: hasWorkflowsDir ? join(pluginDir, 'workflows') : undefined,
    binPath: hasBinDir ? join(pluginDir, 'bin') : undefined,

    // Manifest-declared paths (only set when manifest declares the field)
    // マニフェストで宣言されたパス（マニフェストがそのフィールドを宣言している場合だけ設定される）
    commandsPaths: commandsPaths?.length ? commandsPaths : undefined,
    agentsPaths: agentsPaths?.length ? agentsPaths : undefined,
    skillsPaths: skillsPaths?.length ? skillsPaths : undefined,
    outputStylesPaths: outputStylesPaths?.length
      ? outputStylesPaths
      : undefined,
    workflowsPaths: workflowsPaths?.length ? workflowsPaths : undefined,

    // Command metadata from manifest (object-mapping format)
    // マニフェスト由来のコマンドメタデータ（オブジェクト形式の場合のみ）
    commandsMetadata: extractCommandsMetadata(manifest.commands),

    // Resolved configurations
    // 解決済みの設定
    hooksConfig: finalHooks,
    mcpServers: mcpServers as LoadedPlugin['mcpServers'],
    settings:
      filteredSettings && Object.keys(filteredSettings).length > 0
        ? filteredSettings
        : undefined,

    // Non-fatal warnings
    // 致命的でない警告（無ければ undefined）
    warnings: warnings.length > 0 ? warnings : undefined,
  };

  return { ok: true, plugin };
}

/**
 * Extract command metadata from the manifest commands field.
 * Only returns metadata when commands is in object-mapping format (Record<string, CommandMetadata>).
 * String or string[] formats are paths handled by resolveAndValidateManifestPaths.
 *
 * 日本語
 * マニフェストの commands フィールドからコマンドメタデータを取り出す。
 * commands がオブジェクト形式（Record<string, CommandMetadata>）のときだけメタデータを返す。
 * 文字列や文字列配列の形式はパスであり、resolveAndValidateManifestPaths が扱う。
 *
 * 【補足】【注意: 実装との差異】この JSDoc は内容上 extractCommandsMetadata() の説明だが、
 * 直後にあるのは hasManifestWorkflows()（workflowsPath / workflowsPaths のどちらかが宣言されているか）。
 * 下の manifestWorkflowPaths() は workflowsPath と workflowsPaths を 1 つの配列にまとめる。
 */
function hasManifestWorkflows(manifest: {
  workflowsPath?: string;
  workflowsPaths?: string[];
}): boolean {
  return Boolean(manifest.workflowsPath || manifest.workflowsPaths?.length);
}

function manifestWorkflowPaths(manifest: {
  workflowsPath?: string;
  workflowsPaths?: string[];
}): string[] | undefined {
  const paths = [
    ...(manifest.workflowsPath ? [manifest.workflowsPath] : []),
    ...(manifest.workflowsPaths ?? []),
  ];
  return paths.length > 0 ? paths : undefined;
}

function extractCommandsMetadata(
  commands: unknown,
): Record<string, CommandMetadata> | undefined {
  if (!commands || typeof commands !== 'object' || Array.isArray(commands)) {
    return undefined;
  }
  // If it's a plain object (not a string path), it's the metadata format
  // 普通のオブジェクト（文字列のパスではない）なら、メタデータ形式である
  return commands as Record<string, CommandMetadata>;
}

/**
 * Check if a directory looks like a plugin (has any convention subdirectories/files).
 * （ディレクトリがプラグインらしく見えるか（慣例のサブディレクトリ/ファイルを 1 つでも持つか）を調べる）
 */
export async function hasPluginConventionContent(
  dir: string,
): Promise<boolean> {
  const conventionChecks = await Promise.all(
    PLUGIN_CONVENTION_ENTRIES.map((entry) =>
      entry.checkType === 'dir'
        ? isDirectory(join(dir, entry.path))
        : exists(join(dir, entry.path)),
    ),
  );
  return conventionChecks.some(Boolean);
}

/**
 * Whether a directory should be treated as a plugin root by the loader.
 *
 * Combines the two signals the loader actually accepts (any convention
 * directory/file OR a supported plugin manifest), so the
 * three sites that ask "is this a plugin?" can't drift apart:
 *
 *   - `loadAllPlugins` discovery (top-level + subdirectory passes)
 *   - `pluginArchiveRoot.detectSingleWrapperDir` (decide whether to strip
 *     a GitHub-style `repo-branch/` wrapper)
 *
 * 日本語
 * ローダーがそのディレクトリをプラグインのルートとして扱うべきかどうか。
 *
 * ローダーが実際に受け付ける 2 つの手がかり（慣例のディレクトリ/ファイルのいずれか、または対応する
 * プラグインマニフェスト）を組み合わせたもので、「これはプラグインか？」を問う各箇所の判定がずれないようにする:
 *
 *   - `loadAllPlugins` の探索（最上位 + サブディレクトリの走査）
 *   - `pluginArchiveRoot.detectSingleWrapperDir`（GitHub 形式の `repo-branch/` ラッパーを外すかの判断）
 *
 * 【補足】コメントは「3 箇所」と言いつつ 2 つしか挙げていないが、management/pluginZipUtils.ts の
 * resolveExtractedPluginRoot も同じ関数を使っている。
 */
export async function looksLikePluginRoot(dir: string): Promise<boolean> {
  if (await hasPluginConventionContent(dir)) return true;
  return (await findManifestPath(dir)) !== null;
}

/**
 * Load all plugins from a list of directories.
 *
 * Each directory may contain either:
 * - A single plugin (has convention subdirectories/files or a manifest)
 * - Multiple plugins (subdirectories that are themselves plugin directories)
 *
 * 日本語
 * ディレクトリの一覧からすべてのプラグインを読み込む。
 *
 * 各ディレクトリは次のいずれか:
 * - 単一のプラグイン（慣例のサブディレクトリ/ファイル、またはマニフェストを持つ）
 * - 複数のプラグイン（それ自体がプラグインディレクトリであるサブディレクトリ群）
 *
 * 【補足】例: --plugin-dir ./my-plugins で、my-plugins/a/ と my-plugins/b/ がそれぞれプラグインなら両方読み込む。
 * サブディレクトリは 1 階層だけ探索する。主な呼び出し元: management/pluginManager.ts。
 *
 * @param dirs Array of directory paths to scan （走査するディレクトリパスの配列）
 * @param source Loading source identifier （読み込み元の識別子）
 * @param repository Repository identifier （リポジトリの識別子）
 */
export async function loadAllPlugins(
  dirs: string[],
  source: string,
  repository: string,
): Promise<PluginLoadResult> {
  const enabled: LoadedPlugin[] = [];
  const disabled: LoadedPlugin[] = [];
  const errors: PluginError[] = [];

  for (const dir of dirs) {
    const resolvedDir = resolve(dir);

    if (!(await exists(resolvedDir))) {
      errors.push({
        type: 'generic-error',
        source,
        error: `Plugin directory not found: ${resolvedDir}`,
      });
      continue;
    }

    // Check if this directory itself is a plugin root.
    // このディレクトリ自体がプラグインのルートかを確認する。
    if (await looksLikePluginRoot(resolvedDir)) {
      const result = await loadPluginFromDirectory(
        resolvedDir,
        source,
        repository,
      );
      collectLoadResult(result, enabled, disabled, errors);
      continue;
    }

    // Otherwise, scan subdirectories for plugins
    // そうでなければ、サブディレクトリを走査してプラグインを探す
    let entries: string[];
    try {
      entries = await readdir(resolvedDir);
    } catch {
      errors.push({
        type: 'generic-error',
        source,
        error: `Cannot read directory: ${resolvedDir}`,
      });
      continue;
    }

    for (const entry of entries) {
      const subdir = join(resolvedDir, entry);
      if ((await isDirectory(subdir)) && (await looksLikePluginRoot(subdir))) {
        const result = await loadPluginFromDirectory(
          subdir,
          source,
          repository,
        );
        collectLoadResult(result, enabled, disabled, errors);
      }
    }
  }

  return { enabled, disabled, errors };
}

/**
 * Route a plugin load result into the appropriate accumulator arrays.
 * （プラグインの読み込み結果を、適切な集計用配列（enabled / disabled / errors）に振り分ける。
 * 成功したプラグインの warnings も errors に合流させる）
 */
function collectLoadResult(
  result:
    | { ok: true; plugin: LoadedPlugin }
    | { ok: false; error: PluginError },
  enabled: LoadedPlugin[],
  disabled: LoadedPlugin[],
  errors: PluginError[],
): void {
  if (result.ok) {
    if (result.plugin.enabled) {
      enabled.push(result.plugin);
    } else {
      disabled.push(result.plugin);
    }
    if (result.plugin.warnings) {
      errors.push(...result.plugin.warnings);
    }
  } else {
    errors.push(result.error);
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// （内部用の補助関数）
// ---------------------------------------------------------------------------

/**
 * Resolve manifest-declared paths (string or string[]) to absolute paths.
 * （マニフェストで宣言されたパス（文字列または文字列配列）を絶対パスに解決する）
 */
function resolveManifestPaths(
  pluginDir: string,
  paths: string | string[] | Record<string, unknown> | undefined,
): string[] {
  if (!paths) return [];

  if (typeof paths === 'string') {
    return [resolve(pluginDir, paths)];
  }

  if (Array.isArray(paths)) {
    return paths.map((p) => resolve(pluginDir, p));
  }

  // Object-mapping format (for commands) — don't resolve, the metadata handles it
  // オブジェクト形式（commands 用）— ここでは解決しない。メタデータ側（commandsMetadata）で扱う
  return [];
}

/**
 * Resolve manifest-declared paths and validate that each exists. Both files
 * and directories are accepted; downstream loaders decide how to interpret
 * each entry.
 *
 * Containment is checked lexically on the declared path only. A manifest may
 * not write `../outside`, but a path
 * inside the plugin that happens to be a symlink to somewhere else is fine:
 * linking component sources into a plugin is a supported layout, and the
 * plugin author controls the link either way.
 *
 * 日本語
 * マニフェストで宣言されたパスを解決し、それぞれが存在するかを検証する。ファイルもディレクトリも
 * 受け付け、各エントリをどう解釈するかは後続のローダーが決める。
 *
 * 境界の検査は、宣言されたパスに対して字面上（lexical）でのみ行う。マニフェストに `../outside` と
 * 書くことはできないが、プラグイン内のパスがたまたま別の場所へのシンボリックリンクであるのは構わない。
 * コンポーネントのソースをプラグインにリンクする構成はサポート対象であり、どちらにせよリンクは
 * プラグイン作者が管理しているため。
 *
 * 【補足】問題のあるパスは例外にせず、プラグイン外なら component-load-failed、存在しなければ path-not-found
 * として errors（実際には warnings 配列）に積み、有効なパスだけを返す。
 */
async function resolveAndValidateManifestPaths(
  pluginDir: string,
  pluginName: string,
  paths: string | string[] | Record<string, unknown> | undefined,
  component: PluginComponent,
  errors: PluginError[],
): Promise<string[]> {
  const resolved = resolveManifestPaths(pluginDir, paths);
  if (resolved.length === 0) return [];

  const absolutePluginDir = resolve(pluginDir);
  const results = await Promise.all(
    resolved.map(async (fullPath) => {
      if (!isPathContained(fullPath, absolutePluginDir)) {
        return {
          ok: false as const,
          fullPath,
          reason: 'outside-plugin-root' as const,
        };
      }
      try {
        await stat(fullPath);
        return { ok: true as const, fullPath };
      } catch {
        return {
          ok: false as const,
          fullPath,
          reason: 'not-found' as const,
        };
      }
    }),
  );

  const validated: string[] = [];
  for (const r of results) {
    if (r.ok) {
      validated.push(r.fullPath);
    } else if (r.reason === 'outside-plugin-root') {
      errors.push({
        type: 'component-load-failed',
        source: 'manifest',
        plugin: pluginName,
        component,
        path: r.fullPath,
        reason: 'Path resolves outside the plugin root',
      });
    } else {
      errors.push({
        type: 'path-not-found',
        source: 'manifest',
        plugin: pluginName,
        path: r.fullPath,
        component,
      });
    }
  }
  return validated;
}

/**
 * Load hooks configuration from the conventional hooks/hooks.json file.
 *
 * Plugin hooks.json MUST use the wrapped format:
 *   { description?: string, hooks: { PreToolUse: [...], ... } }
 *
 * This is aligned with the reference project's PluginHooksSchema.
 * Non-plugin hooks (in settings.json) use the bare format directly.
 *
 * On validation failure, logs a warning and returns undefined (plugin still loads).
 *
 * 日本語
 * 慣例の hooks/hooks.json ファイルからフック設定を読み込む。
 *
 * プラグインの hooks.json は必ずラップ形式でなければならない:
 *   { description?: string, hooks: { PreToolUse: [...], ... } }
 *
 * これは参照元プロジェクトの PluginHooksSchema に合わせたもの。
 * プラグイン以外のフック（settings.json 内）はラップしない素の形式をそのまま使う。
 *
 * 検証に失敗した場合は警告を記録して undefined を返す（プラグイン自体は読み込まれる）。
 */
async function loadHooksConfig(
  pluginDir: string,
  pluginName: string,
  warnings: PluginError[],
): Promise<PluginHooksConfig | undefined> {
  const hooksJsonPath = join(pluginDir, 'hooks', 'hooks.json');

  if (!(await exists(hooksJsonPath))) {
    return undefined;
  }
  return loadHooksFromFile(
    hooksJsonPath,
    pluginDir,
    pluginName,
    warnings,
    true,
  );
}

/**
 * Resolve manifest-declared hooks (can be inline config, path to JSON, or array of both).
 * Uses realpath-based deduplication to avoid loading the same file twice.
 * （マニフェストで宣言されたフックを解決する。インライン設定、JSON ファイルへのパス、または両方の配列があり得る。
 * 同じファイルを 2 回読み込まないよう、realpath ベースで重複を排除する）
 * 【補足】インライン設定には `plugin:<マニフェストの絶対パス>#manifest.hooks[添字]` という出所文字列を付け、
 * どのフックがどこで定義されたかを後から辿れるようにしている（rememberPluginHookRefs）。
 */
async function resolveManifestHooks(
  pluginDir: string,
  hooks: unknown,
  pluginName: string,
  warnings: PluginError[],
  manifestPath: string,
): Promise<PluginHooksConfig | undefined> {
  if (!hooks) return undefined;

  // If it's a string, treat as path to JSON file
  // 文字列なら JSON ファイルへのパスとして扱う
  if (typeof hooks === 'string') {
    return loadHooksFromFile(
      resolve(pluginDir, hooks),
      pluginDir,
      pluginName,
      warnings,
    );
  }

  // If it's an array, merge all entries with dedup
  // 配列なら、重複を除きつつ全エントリをマージする
  if (Array.isArray(hooks)) {
    let merged: PluginHooksConfig = {};
    const loadedPaths = new Set<string>();
    for (const [index, entry] of hooks.entries()) {
      let config: PluginHooksConfig | undefined;
      if (typeof entry === 'string') {
        const filePath = resolve(pluginDir, entry);
        // Deduplicate by realpath
        // realpath（シンボリックリンク解決後の実パス）で重複を判定する
        let normalizedPath: string;
        try {
          normalizedPath = await realpath(filePath);
        } catch {
          normalizedPath = filePath;
        }
        if (loadedPaths.has(normalizedPath)) {
          debugLogger.warn(
            `[Plugin Loader] Skipping duplicate hooks file: ${entry}`,
          );
          continue;
        }
        loadedPaths.add(normalizedPath);
        config = await loadHooksFromFile(
          filePath,
          pluginDir,
          pluginName,
          warnings,
        );
      } else {
        config = parseHooksConfig(entry, `plugin:${resolve(manifestPath)}#manifest.hooks[${index}]`);
      }
      if (config) {
        merged = mergeHooksConfig(merged, config) ?? merged;
      }
    }
    return Object.keys(merged).length > 0 ? merged : undefined;
  }

  // Otherwise treat as inline hooks config
  // それ以外はインラインのフック設定として扱う
  return parseHooksConfig(hooks, `plugin:${resolve(manifestPath)}#manifest.hooks`);
}

/**
 * Load hooks from a JSON file path.
 * （JSON ファイルのパスからフックを読み込む）
 * 【補足】ファイルとプラグインディレクトリの両方を realpath で解決し、シンボリックリンクでプラグイン外の
 * ファイルを読ませる攻撃を防ぐ。wrapped=true（慣例の hooks/hooks.json）ではラップ形式、
 * false（マニフェスト指定）では `json.hooks ?? json` で両形式を受け付ける。
 * safeParse は例外を投げずに { success, data | error } を返す zod の検証メソッド。
 */
async function loadHooksFromFile(
  filePath: string,
  pluginDir: string,
  pluginName: string,
  warnings: PluginError[],
  wrapped = false,
): Promise<PluginHooksConfig | undefined> {
  try {
    const canonicalPluginDir = await realpath(pluginDir);
    const canonicalFilePath = await realpath(filePath);
    if (!isPathContained(canonicalFilePath, canonicalPluginDir)) {
      warnings.push({
        type: 'component-load-failed',
        source: 'manifest',
        plugin: pluginName,
        component: 'hooks',
        path: filePath,
        reason: 'Path resolves outside the plugin root',
      });
      return undefined;
    }

    const raw = await readFile(canonicalFilePath, 'utf-8');
    const json = JSON.parse(raw);
    const result = wrapped
      ? PluginHooksSchema.safeParse(json)
      : PluginHooksConfigSchema.safeParse(json.hooks ?? json);
    if (result.success) {
      const config = (wrapped ? result.data.hooks : result.data) as PluginHooksConfig;
      rememberPluginHookRefs(config, `plugin:${resolve(filePath)}`);
      return config;
    }
    const reason = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
      .join('; ');
    warnings.push({
      type: 'hook-load-failed',
      source: wrapped ? 'convention' : 'manifest',
      plugin: pluginName,
      hookPath: filePath,
      reason,
    });
    debugLogger.warn(
      `[Plugin Loader] hooks file ${filePath}: validation failed: ${reason}`,
    );
    return undefined;
  } catch (error) {
    const reason = getErrorMessage(error);
    warnings.push({
      type: 'hook-load-failed',
      source: wrapped ? 'convention' : 'manifest',
      plugin: pluginName,
      hookPath: filePath,
      reason,
    });
    debugLogger.warn(
      `[Plugin Loader] hooks file ${filePath}: parse error: ${reason}`,
    );
    return undefined;
  }
}

/**
 * Parse an inline hooks configuration object.
 * （インラインのフック設定オブジェクトを解析する。不正なら undefined）
 */
function parseHooksConfig(data: unknown, source: string): PluginHooksConfig | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const result = PluginHooksConfigSchema.safeParse(data);
  if (!result.success) return undefined;
  rememberPluginHookRefs(result.data, source);
  return result.data as PluginHooksConfig;
}

/**
 * Merge two hooks configs, concatenating hook arrays for the same event.
 * （2 つのフック設定をマージする。同じイベントのフック配列は連結する（上書きしない））
 */
function mergeHooksConfig(
  a: PluginHooksConfig | undefined,
  b: PluginHooksConfig | undefined,
): PluginHooksConfig | undefined {
  if (!a && !b) return undefined;
  if (!a) return b;
  if (!b) return a;

  const merged: PluginHooksConfig = { ...a };
  for (const [key, hooks] of Object.entries(b)) {
    const eventKey = key as keyof PluginHooksConfig;
    const existing = merged[eventKey] ?? [];
    merged[eventKey] = [...existing, ...(hooks ?? [])] as typeof existing;
  }
  return merged;
}

/**
 * Resolve manifest-declared MCP servers.
 * Can be inline config, path to JSON, or array of both.
 *
 * Convention fallback: when the manifest does not exhaustively declare MCP
 * servers, we read the first existing file from `MCP_CONVENTION_FILES`
 * (`.mcp.json` then `mcp.json`). The two convention files are **never merged**
 * — picking only one prevents an ecosystem-portability plugin from
 * accidentally launching two batches of identical servers. Manifest entries
 * still win on key conflict (existing behaviour preserved).
 *
 * 日本語
 * マニフェストで宣言された MCP サーバーを解決する。
 * インライン設定、JSON へのパス、または両方の配列のいずれかであり得る。
 *
 * 慣例による代替: マニフェストが MCP サーバーを網羅的に宣言していない場合、`MCP_CONVENTION_FILES`
 * （`.mcp.json`、次に `mcp.json`）のうち最初に存在するファイルを読む。2 つの慣例ファイルは
 * **決してマージしない** — 1 つだけを選ぶことで、エコシステム間の移植性のために両方を同梱したプラグインが
 * 同じサーバー群を誤って 2 組起動するのを防ぐ。キーが衝突した場合は引き続きマニフェストのエントリが勝つ
 * （既存の挙動を維持）。
 *
 * 【補足】実装上は、マニフェストの宣言有無にかかわらず慣例ファイルを読み、マニフェスト側で上書きマージする。
 * 最後に全エントリを zod で検証し、不正なものは警告にして取り除く。
 */
async function resolveManifestMcpServers(
  pluginDir: string,
  mcpServers: unknown,
  pluginName: string,
  warnings: PluginError[],
): Promise<Record<string, unknown> | undefined> {
  // First existing candidate wins (no merge). `loadMcpServersFromFile`
  // returns `undefined` on missing file OR unparseable JSON, so a malformed
  // `.mcp.json` quietly degrades to "no convention servers" while still
  // leaving `mcp.json` untried — that's intentional ("found-but-broken still
  // wins") so we don't accidentally launch the fallback's server set.
  // 最初に存在した候補が勝つ（マージしない）。`loadMcpServersFromFile` はファイルが無い場合も JSON が
  // 解析できない場合も `undefined` を返すので、壊れた `.mcp.json` は静かに「慣例のサーバー無し」に
  // 格下げされ、`mcp.json` は試されないまま残る — これは意図的（「見つかったが壊れているものでも勝つ」）で、
  // 代替ファイル側のサーバー群を誤って起動しないため。
  let conventionServers: Record<string, unknown> | undefined;
  for (const candidate of MCP_CONVENTION_FILES) {
    const candidatePath = join(pluginDir, candidate);
    if (!(await exists(candidatePath))) continue;
    conventionServers = await loadMcpServersFromFile(
      candidatePath,
      pluginDir,
      pluginName,
      warnings,
      'convention',
    );
    break;
  }

  let manifestServers: Record<string, unknown> | undefined;

  if (mcpServers) {
    if (typeof mcpServers === 'string') {
      // Path to JSON file
      // JSON ファイルへのパス
      manifestServers = await loadMcpServersFromFile(
        resolve(pluginDir, mcpServers),
        pluginDir,
        pluginName,
        warnings,
        'manifest',
      );
    } else if (Array.isArray(mcpServers)) {
      manifestServers = {};
      for (const entry of mcpServers) {
        let servers: Record<string, unknown> | undefined;
        if (typeof entry === 'string') {
          servers = await loadMcpServersFromFile(
            resolve(pluginDir, entry),
            pluginDir,
            pluginName,
            warnings,
            'manifest',
          );
        } else if (typeof entry === 'object' && entry !== null) {
          servers = entry as Record<string, unknown>;
        }
        if (servers) {
          Object.assign(manifestServers, servers);
        }
      }
    } else if (typeof mcpServers === 'object' && mcpServers !== null) {
      manifestServers = mcpServers as Record<string, unknown>;
    }
  }

  // Merge convention + manifest servers
  // 慣例のサーバーとマニフェストのサーバーをマージする（同名キーはマニフェストが後勝ち）
  if (!conventionServers && !manifestServers) return undefined;
  const merged = {
    ...(conventionServers ?? {}),
    ...(manifestServers ?? {}),
  };

  // Validate all merged entries against the Zod schema.
  // マージした全エントリを zod スキーマで検証する。
  validateMcpServerEntries(merged, pluginName, warnings);

  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * Validate MCP server entries in-place against the Zod schema.
 * Drops entries with type errors (e.g. command: 123, args: "not-array").
 * （MCP サーバーのエントリを zod スキーマでその場（in-place）検証する。
 * 型エラーのあるエントリ（例: command: 123、args: "配列でない"）は取り除く）
 */
function validateMcpServerEntries(
  servers: Record<string, unknown>,
  pluginName: string,
  warnings: PluginError[],
): void {
  for (const [serverName, serverConfig] of Object.entries(servers)) {
    const result = McpServerConfigSchema.safeParse(serverConfig);
    if (!result.success) {
      warnings.push({
        type: 'mcp-config-invalid',
        source: 'plugin',
        plugin: pluginName,
        serverName,
        validationError: result.error.message,
      });
      debugLogger.warn(
        `[resolveManifestMcpServers] Skipping invalid MCP server "${serverName}": ${result.error.message}`,
      );
      delete servers[serverName];
    }
  }
}

/**
 * Load MCP server configs from a JSON file.
 * （JSON ファイルから MCP サーバー設定を読み込む）
 * 【補足】hooks と同様に realpath でプラグイン外へのシンボリックリンク脱出を検査する。
 * `{ "mcpServers": {...} }` 形式と、サーバー設定を直接並べた形式の両方を受け付ける。
 */
async function loadMcpServersFromFile(
  filePath: string,
  pluginDir: string,
  pluginName: string,
  warnings: PluginError[],
  source: 'convention' | 'manifest',
): Promise<Record<string, unknown> | undefined> {
  try {
    const canonicalPluginDir = await realpath(pluginDir);
    const canonicalFilePath = await realpath(filePath);
    if (!isPathContained(canonicalFilePath, canonicalPluginDir)) {
      warnings.push({
        type: 'component-load-failed',
        source,
        plugin: pluginName,
        component: 'mcp-servers',
        path: filePath,
        reason: 'Path resolves outside the plugin root',
      });
      return undefined;
    }
    const raw = await readFile(canonicalFilePath, 'utf-8');
    const json = JSON.parse(raw) as Record<string, unknown>;
    return (json['mcpServers'] ?? json) as Record<string, unknown>;
  } catch (error) {
    warnings.push({
      type: 'component-load-failed',
      source,
      plugin: pluginName,
      component: 'mcp-servers',
      path: filePath,
      reason: getErrorMessage(error),
    });
    return undefined;
  }
}
