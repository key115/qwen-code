/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ローカルのプラグイン（ディレクトリまたは plugin.json）を
// 「実行せずに」静的検証し、機械可読な検証レポート（PluginValidationReport）を返す。
// - validatePlugin(): 検証の入口。plugins/management/pluginManager.ts から呼ばれ、
//   CLI 側では harness/cli/src/ui/components/PluginBrowser/ValidatePlugin.tsx が結果を表示する。
// - validatePluginManifest(): plugin.json 単体の検証（JSON 構文・パストラバーサル・Zod スキーマ）。
// 検証は次のフェーズ（phase）に分かれ、各診断（diagnostic）にどのフェーズで見つかったかが付く:
//   target（入力パス）→ manifest（plugin.json）→ load-simulation（実際のローダーで読み込みを模擬）
//   → component（Markdown/エージェント定義）→ installability（インストール可能な中身があるか）
// フック・MCP サーバー・バイナリは一切実行しない（安全に検証するため）。
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import type { z } from 'zod';

import {
  PluginManifestSchema,
  RECOGNIZED_BUT_UNIMPLEMENTED_FIELDS,
} from '../schemas.js';
import {
  findManifestPath,
  loadPluginFromDirectory,
  PLUGIN_META_DIRS,
} from '../pluginLoader.js';
import { getPluginContentValidationError } from './pluginContentValidation.js';
import {
  collectPluginResources,
  type PluginResources,
} from '../loading/pluginResourceCollector.js';
import {
  getPluginErrorMessage,
  type LoadedPlugin,
  type PluginError,
} from '../types.js';
import { BRAND_CLI_BIN } from '../../config/brand.js';
import { getVersion } from '../../utils/version.js';
import { isPathContained } from '../../utils/pathContainment.js';
import { loadAgentsFromPath } from '../../agents/registry/agentLoader.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
// （型定義）

// 【補足】ValidationResult / ValidationError / ValidationWarning は旧来の「ファイル単位」の
// 検証結果形式。validatePluginManifest() が返し、validationResultsToDiagnostics() で
// 新しいレポート形式（PluginValidationDiagnostic）に変換される。
// fileType の `'plugin' | 'marketplace' | ...` は文字列リテラルのユニオン型
// （Java の enum に近いが、実体はただの文字列）。
export interface ValidationResult {
  success: boolean;
  errors: ValidationError[];
  warnings: ValidationWarning[];
  filePath: string;
  fileType: 'plugin' | 'marketplace' | 'skill' | 'agent' | 'command' | 'hooks';
}

export interface ValidationError {
  path: string;
  message: string;
  code?: string;
}

export interface ValidationWarning {
  path: string;
  message: string;
  code?: string;
}

// 【補足】severity: error は「無効」、warning は「動くが要注意」。
// phase: その診断がどの検証段階で見つかったか（ファイル冒頭の説明を参照）。
export type PluginValidationSeverity = 'error' | 'warning';
export type PluginValidationPhase =
  | 'target'
  | 'manifest'
  | 'component'
  | 'load-simulation'
  | 'installability';

export interface PluginValidationPosition {
  line: number;
  character: number;
}

export interface PluginValidationLocation {
  /** Plugin-root-relative path using forward slashes. （プラグインルートからの相対パス。区切りは常に `/`） */
  path: string;
  /** RFC 6901 pointer when the diagnostic targets a JSON value. （診断対象が JSON 内の値なら、その位置を示す JSON Pointer（例: `/skills/0`）） */
  jsonPointer?: string;
  /** LSP-compatible, zero-based source range when available. （分かる場合は LSP 互換・0 始まりのソース範囲） */
  range?: {
    start: PluginValidationPosition;
    end: PluginValidationPosition;
  };
}

export interface PluginValidationDiagnostic {
  severity: PluginValidationSeverity;
  /** Stable, machine-readable code. Callers must tolerate unknown codes. （安定した機械可読コード（例: `plugin.manifest.invalid_json`）。呼び出し側は未知のコードも許容すること） */
  code: string;
  message: string;
  phase: PluginValidationPhase;
  location?: PluginValidationLocation;
  suggestion?: string;
}

// 【補足】検証レポート全体。schemaVersion はレポート形式のバージョンで、`1` という
// リテラル型（値 1 しか取れない型）になっている。将来形式を変えた時に区別するため。
export interface PluginValidationReport {
  schemaVersion: 1;
  validator: {
    name: string;
    version: string;
  };
  /** True when the complete report contains no error diagnostics. （レポート全体に error の診断が 1 つもなければ true。warning はあっても true） */
  valid: boolean;
  target: {
    inputPath: string;
    resolvedPath: string;
    manifestPath?: string;
  };
  plugin?: {
    name: string;
    version?: string;
    displayName?: string;
  };
  diagnostics: PluginValidationDiagnostic[];
  summary: {
    errorCount: number;
    warningCount: number;
    componentCount: number;
  };
  resources?: PluginResources;
}

/**
 * Fields that belong in marketplace.json entries but not plugin.json.
 * Surfaced as warnings — harmless at runtime but worth flagging to authors.
 *
 * 日本語
 * marketplace.json のエントリーに書くべきで、plugin.json には不要なフィールド。
 * 実行時は無害だが作者に知らせる価値があるので warning として報告する。
 */
const MARKETPLACE_ONLY_MANIFEST_FIELDS = new Set([
  'category',
  'source',
  'tags',
  'strict',
  'id',
]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// （ヘルパー関数）

// 【補足】Zod の issue 配列を ValidationError 配列へ変換する（パスは `a.b.0` 形式、空なら 'root'）。
function formatZodErrors(zodError: z.ZodError): ValidationError[] {
  return zodError.issues.map((issue) => ({
    path: issue.path.join('.') || 'root',
    message: issue.message,
    code: issue.code,
  }));
}

// 【補足】パストラバーサル（path traversal）検査。マニフェスト内のパスが絶対パスだったり
// `..` を含んだりすると、プラグインのディレクトリ外のファイルを読み込ませる攻撃に使えるため
// エラーにする。`/[\\/]+/` で区切るのは Windows の `\` 区切りも考慮するため。
function checkPathTraversal(
  p: string,
  field: string,
  errors: ValidationError[],
): void {
  if (path.isAbsolute(p) || p.split(/[\\/]+/).includes('..')) {
    errors.push({
      path: field,
      message: `Path contains ".." which could be a path traversal attempt: ${p}`,
      code: 'plugin.path.outside_root',
    });
  }
}

// 【補足】マニフェストの各コンポーネントパス欄（文字列または文字列配列）と、
// commands がオブジェクト形式のときの各 `commands.<名前>.source` をすべて
// checkPathTraversal() にかける。スキーマ検証より前に実行し、スキーマ違反があっても
// 危険なパスは必ず報告されるようにしている。
function checkManifestPaths(
  manifest: Record<string, unknown>,
  errors: ValidationError[],
): void {
  const checkValue = (value: unknown, field: string) => {
    const values = Array.isArray(value) ? value : [value];
    for (const [index, item] of values.entries()) {
      if (typeof item === 'string') {
        checkPathTraversal(item, `${field}[${index}]`, errors);
      }
    }
  };

  for (const field of [
    'commands',
    'agents',
    'skills',
    'outputStyles',
    'workflowsPath',
    'workflowsPaths',
    'hooks',
    'mcpServers',
  ]) {
    checkValue(manifest[field], field);
  }

  const commands = manifest['commands'];
  if (commands && typeof commands === 'object' && !Array.isArray(commands)) {
    for (const [name, metadata] of Object.entries(commands)) {
      if (metadata && typeof metadata === 'object') {
        const source = (metadata as Record<string, unknown>)['source'];
        if (typeof source === 'string') {
          checkPathTraversal(source, `commands.${name}.source`, errors);
        }
      }
    }
  }
}

/**
 * Return a copy of `obj` with `fieldSet` keys removed, pushing a warning
 * for each removed key. If `obj` is not a plain object or has no matching
 * keys, the original value is returned unchanged.
 *
 * 日本語
 * `obj` から `fieldSet` に含まれるキーを取り除いたコピーを返し、取り除いたキーごとに
 * warning を追加する。`obj` がオブジェクトでない、または該当キーがなければ元の値をそのまま返す。
 * 【補足】元のオブジェクトは変更しない（スプレッド構文 `{ ...source }` で浅いコピーを作る）。
 */
function stripFieldsWithWarnings(
  obj: unknown,
  fieldSet: ReadonlySet<string>,
  warningMessage: (key: string) => string,
  warnings: ValidationWarning[],
  code = 'plugin.manifest.unsupported_field',
): unknown {
  if (typeof obj !== 'object' || obj === null) return obj;
  const source = obj as Record<string, unknown>;
  const matches = Object.keys(source).filter((k) => fieldSet.has(k));
  if (matches.length === 0) return obj;
  const stripped = { ...source };
  for (const key of matches) {
    delete stripped[key];
    warnings.push({
      path: key,
      message: warningMessage(key),
      code,
    });
  }
  return stripped;
}

// ---------------------------------------------------------------------------
// Validate plugin.json
// ---------------------------------------------------------------------------
// （plugin.json の検証）

/**
 * Validate a plugin manifest file (plugin.json).
 *
 * Uses strict schema validation after removing top-level fields that runtime
 * intentionally ignores and reporting those fields as warnings.
 *
 * 日本語
 * プラグインのマニフェストファイル（plugin.json）を検証する。
 *
 * 実行時（runtime）が意図的に無視するトップレベルのフィールドを取り除いて warning として報告し、
 * その後で厳格（strict: 未知のキーを許さない）なスキーマ検証を行う。
 * 【補足】処理の流れ:
 * 1. ファイル読み込み（ENOENT=存在しない / EISDIR=ディレクトリだった、を区別してエラー化）
 * 2. JSON.parse
 * 3. パストラバーサル検査
 * 4. marketplace 専用フィールド・未実装フィールド・未知フィールドを除去して warning 化
 * 5. strict スキーマで検証（ここで残ったエラーは error）
 * 6. 成功時のみ品質 warning（名前が kebab-case か、version・description があるか）
 */
export async function validatePluginManifest(
  filePath: string,
): Promise<ValidationResult> {
  const errors: ValidationError[] = [];
  const warnings: ValidationWarning[] = [];
  const absolutePath = path.resolve(filePath);

  // Read file
  // ファイルを読み込む
  let content: string;
  try {
    content = await readFile(absolutePath, { encoding: 'utf-8' });
  } catch (error: unknown) {
    // 【補足】Node.js のファイル系エラーは code プロパティ（'ENOENT' など）で種類を判別する。
    const code = (error as NodeJS.ErrnoException).code;
    const message =
      code === 'ENOENT'
        ? `File not found: ${absolutePath}`
        : code === 'EISDIR'
          ? `Path is not a file: ${absolutePath}`
          : `Failed to read file: ${error}`;
    return {
      success: false,
      errors: [{ path: 'file', message, code }],
      warnings: [],
      filePath: absolutePath,
      fileType: 'plugin',
    };
  }

  // Parse JSON
  // JSON としてパースする
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    return {
      success: false,
      errors: [{ path: 'json', message: `Invalid JSON syntax: ${error}` }],
      warnings: [],
      filePath: absolutePath,
      fileType: 'plugin',
    };
  }

  // Check path traversal in component paths before schema validation
  // スキーマ検証の前に、コンポーネントパスのパストラバーサルを検査する
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    checkManifestPaths(obj, errors);
  }

  // Strip fields that pass schema-level recognition but should still surface
  // a warning to the author. Each pass is non-fatal; `parsed` is replaced
  // with a copy that omits the matched keys before strict validation runs.
  //
  // 日本語
  // スキーマ上は認識されるが作者に warning を出すべきフィールドを取り除く。
  // どの段階も致命的ではない。strict 検証の前に、該当キーを除いたコピーで `parsed` を置き換える。
  let toValidate = stripFieldsWithWarnings(
    parsed,
    MARKETPLACE_ONLY_MANIFEST_FIELDS,
    (k) =>
      `Field '${k}' belongs in marketplace.json, not plugin.json. Harmless here but unused.`,
    warnings,
    'plugin.manifest.marketplace_field',
  );
  toValidate = stripFieldsWithWarnings(
    toValidate,
    RECOGNIZED_BUT_UNIMPLEMENTED_FIELDS,
    (k) =>
      `Field '${k}' is recognized but not yet implemented; it will be ignored at runtime.`,
    warnings,
    'plugin.manifest.unimplemented_field',
  );

  // Runtime Zod parsing strips unknown top-level fields. Validation reports
  // the same behavior as a warning instead of inventing a stricter validity
  // rule; callers that want warnings to block can use CLI --strict.
  //
  // 日本語
  // 実行時の Zod パースは未知のトップレベルフィールドを黙って捨てる。検証でも同じ挙動を
  // warning として報告するに留め、実行時より厳しい「有効性ルール」を勝手に作らない。
  // warning でも失敗扱いにしたい呼び出し側は CLI の --strict を使える。
  // 【補足】PluginManifestSchema.shape はスキーマに定義されたキー一覧（z.object の定義）。
  if (toValidate && typeof toValidate === 'object') {
    const knownFields = new Set(Object.keys(PluginManifestSchema.shape));
    const unknownFields = new Set(
      Object.keys(toValidate as Record<string, unknown>).filter(
        (key) => !knownFields.has(key),
      ),
    );
    toValidate = stripFieldsWithWarnings(
      toValidate,
      unknownFields,
      (key) =>
        `Unknown field '${key}' will be ignored by the current runtime.`,
      warnings,
      'plugin.manifest.unknown_field',
    );
  }

  // Validate with strict schema
  // strict スキーマで検証する（safeParse は例外を投げず、success フラグ付きの結果を返す）
  const result = PluginManifestSchema.strict().safeParse(toValidate);
  if (!result.success) {
    errors.push(...formatZodErrors(result.error));
  }

  // Additional quality warnings
  // 追加の品質チェック（warning のみ。スキーマが通った場合だけ行う）
  if (result.success) {
    const manifest = result.data;

    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(manifest.name)) {
      warnings.push({
        path: 'name',
        message: `Plugin name "${manifest.name}" is not kebab-case. Consider using lowercase with hyphens.`,
        code: 'plugin.manifest.name_not_kebab_case',
      });
    }
    if (!manifest.version) {
      warnings.push({
        path: 'version',
        message:
          'No version specified. Consider adding semver (e.g., "1.0.0").',
        code: 'plugin.manifest.version_missing',
      });
    }
    if (!manifest.description) {
      warnings.push({
        path: 'description',
        message: 'No description provided.',
        code: 'plugin.manifest.description_missing',
      });
    }
  }

  return {
    success: errors.length === 0,
    errors,
    warnings,
    filePath: absolutePath,
    fileType: 'plugin',
  };
}


/**
 * Recursively collect .md files under a directory.
 *
 * 日本語
 * ディレクトリ配下の .md ファイルを再帰的に集める。
 * 【補足】isSkillsDir=true のときはスキルの規約（`<スキル名>/SKILL.md`）に従い、
 * SKILL.md が見つかったディレクトリではそれ以上潜らない。読めないディレクトリは空配列扱い。
 */
async function collectMarkdown(
  dir: string,
  isSkillsDir: boolean,
): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  // Skills use <name>/SKILL.md
  // スキルは <名前>/SKILL.md という構成
  if (isSkillsDir) {
    const directSkill = entries.find(
      (entry) => entry.isFile() && entry.name.toLowerCase() === 'skill.md',
    );
    if (directSkill) return [path.join(dir, directSkill.name)];

    const nested = await Promise.all(
      entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => collectMarkdown(path.join(dir, entry.name), true)),
    );
    return nested.flat();
  }

  // Commands/agents: recurse and collect all .md files
  // コマンド・エージェント: 再帰的にすべての .md を集める
  const out: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectMarkdown(full, false)));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Unified plugin validation report
// ---------------------------------------------------------------------------
// （統合プラグイン検証レポートの組み立て）

const REPORT_SCHEMA_VERSION = 1 as const;

// 【補足】OS に依存しない相対パス（区切りを `/` に統一）へ変換する。Windows でもレポートが同じ形になる。
function toPortableRelativePath(pluginDir: string, filePath: string): string {
  const relative = path.relative(pluginDir, filePath) || '.';
  return relative.split(path.sep).join('/');
}

// 【補足】`skills[0].path` や `skills.0` のような論理パスを RFC 6901 の JSON Pointer
// （`/skills/0/path`）に変換する。RFC の規定どおり `~` は `~0`、`/` は `~1` にエスケープする。
// 'root' / 'file' のようにファイル全体を指す場合は undefined（ポインタなし）。
function toJsonPointer(logicalPath: string): string | undefined {
  if (!logicalPath || logicalPath === 'root' || logicalPath === 'file') {
    return undefined;
  }
  const parts = logicalPath
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter(Boolean)
    .map((part) => part.replace(/~/g, '~0').replace(/\//g, '~1'));
  return parts.length > 0 ? `/${parts.join('/')}` : undefined;
}

// 【補足】旧形式の ValidationError（plugin.json 由来）に安定した診断コードを割り当てる。
function manifestErrorCode(error: ValidationError): string {
  if (error.code === 'plugin.path.outside_root') return error.code;
  if (error.path === 'json') return 'plugin.manifest.invalid_json';
  if (error.path === 'file') return 'plugin.manifest.unreadable';
  return 'plugin.manifest.schema_invalid';
}

// 【補足】旧形式の ValidationResult[] を新形式の診断配列に変換する。
// plugin.json 由来なら phase='manifest'、Markdown など由来なら phase='component'。
// JSON Pointer は JSON ファイル（plugin.json と hooks）のときだけ付ける。
function validationResultsToDiagnostics(
  results: ValidationResult[],
  pluginDir: string,
): PluginValidationDiagnostic[] {
  const diagnostics: PluginValidationDiagnostic[] = [];
  for (const result of results) {
    const relativePath = toPortableRelativePath(pluginDir, result.filePath);
    for (const error of result.errors) {
      diagnostics.push({
        severity: 'error',
        code:
          result.fileType === 'plugin'
            ? manifestErrorCode(error)
            : error.path === 'json'
              ? `plugin.${result.fileType}.invalid_json`
              : `plugin.${result.fileType}.invalid`,
        message: error.message,
        phase: result.fileType === 'plugin' ? 'manifest' : 'component',
        location: {
          path: relativePath,
          jsonPointer:
            result.fileType === 'plugin' || result.fileType === 'hooks'
              ? toJsonPointer(error.path)
              : undefined,
        },
      });
    }
    for (const warning of result.warnings) {
      diagnostics.push({
        severity: 'warning',
        code: warning.code ?? `plugin.${result.fileType}.warning`,
        message: warning.message,
        phase: result.fileType === 'plugin' ? 'manifest' : 'component',
        location: {
          path: relativePath,
          jsonPointer:
            result.fileType === 'plugin' || result.fileType === 'hooks'
              ? toJsonPointer(warning.path)
              : undefined,
        },
      });
    }
  }
  return diagnostics;
}

// 【補足】pluginLoader（実際のロード処理）が返すエラー（PluginError）から、どのファイルの
// 問題かを取り出す。PluginError は `type` で種類を判別する判別共用体（discriminated union）で、
// switch で type を絞り込むと各ケースで固有のプロパティ（manifestPath / path / hookPath）に安全にアクセスできる。
function loaderErrorLocation(
  error: PluginError,
  pluginDir: string,
): PluginValidationLocation | undefined {
  switch (error.type) {
    case 'manifest-parse-error':
    case 'manifest-validation-error':
      return { path: toPortableRelativePath(pluginDir, error.manifestPath) };
    case 'path-not-found':
    case 'component-load-failed':
      return { path: toPortableRelativePath(pluginDir, error.path) };
    case 'hook-load-failed':
      return { path: toPortableRelativePath(pluginDir, error.hookPath) };
    default:
      return undefined;
  }
}

// 【補足】PluginError の種類を安定した診断コードへ対応付ける。未知の種類は
// `plugin.load.<type をスネークケース化>` にフォールバックする。
function loaderErrorCode(error: PluginError): string {
  switch (error.type) {
    case 'manifest-parse-error':
    case 'manifest-validation-error':
      return 'plugin.manifest.invalid';
    case 'path-not-found':
      return 'plugin.component.path_not_found';
    case 'component-load-failed':
      return error.reason.includes('outside the plugin root')
        ? 'plugin.path.outside_root'
        : 'plugin.component.load_failed';
    case 'hook-load-failed':
      return 'plugin.hooks.invalid';
    case 'mcp-config-invalid':
      return 'plugin.mcp.invalid';
    default:
      return `plugin.load.${error.type.replaceAll('-', '_')}`;
  }
}

// 【補足】ローダーのエラー・警告を診断 1 件に変換する。マニフェスト系なら phase='manifest'、
// それ以外は「実際に読み込んでみた結果」なので phase='load-simulation'。
function loaderErrorToDiagnostic(
  error: PluginError,
  pluginDir: string,
): PluginValidationDiagnostic {
  return {
    severity: 'error',
    code: loaderErrorCode(error),
    message: getPluginErrorMessage(error),
    phase:
      error.type === 'manifest-parse-error' ||
      error.type === 'manifest-validation-error'
        ? 'manifest'
        : 'load-simulation',
    location: loaderErrorLocation(error, pluginDir),
  };
}

// 【補足】同じ診断が複数の検証段階から重複して出ることがあるため（例: マニフェスト検証と
// ローダーの両方で同じパス外参照を検出）、主要項目を JSON 文字列化したキーで重複を除去する。
function dedupeDiagnostics(
  diagnostics: PluginValidationDiagnostic[],
): PluginValidationDiagnostic[] {
  const seen = new Set<string>();
  return diagnostics.filter((diagnostic) => {
    const key = JSON.stringify([
      diagnostic.severity,
      diagnostic.code,
      diagnostic.message,
      diagnostic.location?.path,
      diagnostic.location?.jsonPointer,
    ]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// 【補足】ローダーが解決したコマンド・エージェント・スキルのパスから Markdown ファイルを集め、
// 先頭に YAML frontmatter（`---` で囲んだメタデータ部）があるかを確認する。
// frontmatter がなければ warning、読めなければ error。
// realpath（シンボリックリンク解決後の実パス）で重複を除き、同じファイルを二重に報告しない。
async function validateLoadedMarkdown(
  plugin: LoadedPlugin,
): Promise<ValidationResult[]> {
  const sources: Array<{
    fileType: 'command' | 'agent' | 'skill';
    sourcePath: string;
  }> = [];
  for (const sourcePath of [
    ...(plugin.commandsPath ? [plugin.commandsPath] : []),
    ...(plugin.commandsPaths ?? []),
    ...Object.values(plugin.commandsMetadata ?? {}).flatMap((metadata) =>
      metadata.source ? [path.resolve(plugin.path, metadata.source)] : [],
    ),
  ]) {
    sources.push({ fileType: 'command', sourcePath });
  }
  for (const sourcePath of [
    ...(plugin.agentsPath ? [plugin.agentsPath] : []),
    ...(plugin.agentsPaths ?? []),
  ]) {
    sources.push({ fileType: 'agent', sourcePath });
  }
  for (const sourcePath of [
    ...(plugin.skillsPath ? [plugin.skillsPath] : []),
    ...(plugin.skillsPaths ?? []),
  ]) {
    sources.push({ fileType: 'skill', sourcePath });
  }

  const results: ValidationResult[] = [];
  const seenFiles = new Set<string>();
  for (const source of sources) {
    let files: string[];
    try {
      const sourceStat = await stat(source.sourcePath);
      files = sourceStat.isFile()
        ? [source.sourcePath]
        : await collectMarkdown(source.sourcePath, source.fileType === 'skill');
    } catch {
      continue; // The loader already reports missing or unreadable paths. （存在しない・読めないパスはローダー側で既に報告済み）
    }

    for (const filePath of files) {
      const canonical = await realpath(filePath).catch(() =>
        path.resolve(filePath),
      );
      if (seenFiles.has(canonical)) continue;
      seenFiles.add(canonical);
      try {
        const content = await readFile(canonical, 'utf-8');
        if (!/^---\s*\n[\s\S]*?\n---/.test(content)) {
          results.push({
            success: true,
            errors: [],
            warnings: [
              {
                path: 'frontmatter',
                code: 'plugin.component.frontmatter_missing',
                message:
                  'No frontmatter block found. Add YAML frontmatter between --- delimiters.',
              },
            ],
            filePath: canonical,
            fileType: source.fileType,
          });
        }
      } catch (error) {
        results.push({
          success: false,
          errors: [
            { path: 'file', message: `Failed to read: ${String(error)}` },
          ],
          warnings: [],
          filePath,
          fileType: source.fileType,
        });
      }
    }
  }
  return results;
}

// 【補足】エージェント定義を実際のエージェントローダー（agents/registry/agentLoader.ts の
// loadAgentsFromPath）で読み込み、その解析エラーを診断に変換する。frontmatter の有無だけでなく、
// 実行時に本当に読み込めるかを確かめるため。
async function validateLoadedAgents(
  plugin: LoadedPlugin,
): Promise<PluginValidationDiagnostic[]> {
  const sources = [
    ...(plugin.agentsPath ? [plugin.agentsPath] : []),
    ...(plugin.agentsPaths ?? []),
  ];
  const diagnostics: PluginValidationDiagnostic[] = [];
  for (const sourcePath of new Set(sources)) {
    const result = await loadAgentsFromPath(sourcePath, {
      pluginName: plugin.name,
    });
    if (!result) continue; // Loader path diagnostics already cover this. （パスの問題はローダーの診断で既に扱っている）
    for (const error of result.errors) {
      diagnostics.push({
        severity: 'error',
        code: 'plugin.agent.invalid',
        message: error.message,
        phase: 'component',
        location: {
          path: toPortableRelativePath(plugin.path, error.filePath),
        },
      });
    }
  }
  return diagnostics;
}

// 【補足】レポートの summary.componentCount 用に部品数を数える。
// スキル・エージェント等は個別に列挙できる数、出力スタイル・ワークフロー・bin はパス単位で 1 と数える。
function countComponents(
  plugin: LoadedPlugin,
  resources: PluginResources,
): number {
  const enumerable =
    resources.skills.length +
    resources.agents.length +
    resources.mcpServers.length +
    resources.commands.length +
    resources.hooks.length;
  const structural =
    (plugin.outputStylesPath ? 1 : 0) +
    (plugin.outputStylesPaths?.length ?? 0) +
    (plugin.workflowsPath ? 1 : 0) +
    (plugin.workflowsPaths?.length ?? 0) +
    (plugin.binPath ? 1 : 0);
  return enumerable + structural;
}

// 【補足】ローダーが解決した全パスについて、シンボリックリンクを解決した実パスが
// プラグインルートの内側に収まっているか（containment）を確認する。
// マニフェスト上は相対パスでも、シンボリックリンク経由でルート外（例: ホームディレクトリ）を
// 指すことができるため、文字列検査（checkPathTraversal）だけでは不十分。
// また commands の source（個別指定ファイル）は存在しなければここで path_not_found にする。
// `filter((candidate): candidate is string => ...)` は型ガード付きの filter で、
// 結果の型から undefined を除く TypeScript の書き方。
async function validateLoadedPathContainment(
  plugin: LoadedPlugin,
): Promise<PluginValidationDiagnostic[]> {
  const canonicalRoot = await realpath(plugin.path).catch(() =>
    path.resolve(plugin.path),
  );
  const commandMetadataPaths = Object.values(
    plugin.commandsMetadata ?? {},
  ).flatMap((metadata) =>
    metadata.source ? [path.resolve(plugin.path, metadata.source)] : [],
  );
  const paths = [
    plugin.commandsPath,
    plugin.agentsPath,
    plugin.skillsPath,
    plugin.outputStylesPath,
    plugin.workflowsPath,
    plugin.binPath,
    ...(plugin.commandsPaths ?? []),
    ...(plugin.agentsPaths ?? []),
    ...(plugin.skillsPaths ?? []),
    ...(plugin.outputStylesPaths ?? []),
    ...(plugin.workflowsPaths ?? []),
    ...commandMetadataPaths,
  ].filter((candidate): candidate is string => Boolean(candidate));

  const diagnostics: PluginValidationDiagnostic[] = [];
  for (const candidate of new Set(paths)) {
    const canonicalPath = await realpath(candidate).catch(() => null);
    if (!canonicalPath && commandMetadataPaths.includes(candidate)) {
      diagnostics.push({
        severity: 'error',
        code: 'plugin.component.path_not_found',
        message: `Command source path not found: ${candidate}`,
        phase: 'load-simulation',
        location: { path: toPortableRelativePath(plugin.path, candidate) },
      });
      continue;
    }
    if (canonicalPath && !isPathContained(canonicalPath, canonicalRoot)) {
      diagnostics.push({
        severity: 'error',
        code: 'plugin.path.outside_root',
        message: `Path resolves outside the plugin root: ${candidate}`,
        phase: 'load-simulation',
        location: { path: toPortableRelativePath(plugin.path, candidate) },
      });
    }
  }
  return diagnostics;
}

// 【補足】レポートに載せる検証ツールのバージョン。取得失敗は 'unknown' とし、検証自体は止めない。
async function reportVersion(): Promise<string> {
  return getVersion().catch(() => 'unknown');
}

// 【補足】診断の重複除去・件数集計を行い、最終的な PluginValidationReport を組み立てる。
// 早期リターンする各所（入力パス不正・マニフェスト不正など）もすべてここを通す。
async function createReport(args: {
  inputPath: string;
  resolvedPath: string;
  manifestPath?: string;
  plugin?: PluginValidationReport['plugin'];
  diagnostics: PluginValidationDiagnostic[];
  resources?: PluginResources;
  componentCount?: number;
}): Promise<PluginValidationReport> {
  const diagnostics = dedupeDiagnostics(args.diagnostics);
  const errorCount = diagnostics.filter(
    (diagnostic) => diagnostic.severity === 'error',
  ).length;
  const warningCount = diagnostics.length - errorCount;
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    validator: { name: BRAND_CLI_BIN, version: await reportVersion() },
    valid: errorCount === 0,
    target: {
      inputPath: args.inputPath,
      resolvedPath: args.resolvedPath,
      manifestPath: args.manifestPath,
    },
    plugin: args.plugin,
    diagnostics,
    summary: {
      errorCount,
      warningCount,
      componentCount: args.componentCount ?? 0,
    },
    resources: args.resources,
  };
}

/**
 * Validate one local plugin without executing hooks, MCP servers, or binaries.
 * Invalid plugin content is returned as a report; unexpected validator failures
 * are reserved for thrown exceptions at the CLI/SDK transport boundary.
 *
 * 日本語
 * ローカルのプラグイン 1 つを、フック・MCP サーバー・バイナリを実行せずに検証する。
 * プラグインの中身の不備はレポート（戻り値）として返す。例外を投げるのは検証ツール自体の
 * 想定外の失敗に限り、それは CLI/SDK の通信境界で扱う。
 *
 * 【補足】処理の流れ:
 * 1. 入力パスを stat。存在しなければ target フェーズのエラーで終了。
 * 2. ディレクトリならそれをプラグインルートとし、マニフェストを探す。
 *    `<メタディレクトリ>/plugin.json`（例: `.qwen-plugin/plugin.json`）が直接渡された場合は
 *    2 階層上をルートとする。それ以外の入力は invalid_type エラー。
 * 3. マニフェストがルート外を指していればエラーで終了。あれば validatePluginManifest() で検証し、
 *    失敗ならそこで終了（以降のロード模擬は意味がないため）。
 * 4. 実際のローダー loadPluginFromDirectory() で読み込みを模擬し、エラー・警告を診断化。
 * 5. パスの封じ込め（containment）検査。ルート外参照があれば Markdown/エージェントの
 *    検証とリソース収集は行わない（ルート外のファイルを読まないため）。
 * 6. インストール可能な中身があるか（installability）を確認。
 * 7. リソース一覧を収集してレポートを返す。
 */
export async function validatePlugin(
  inputPath: string,
): Promise<PluginValidationReport> {
  const absoluteInput = path.resolve(inputPath);
  let inputStat;
  try {
    inputStat = await stat(absoluteInput);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return createReport({
      inputPath,
      resolvedPath: absoluteInput,
      diagnostics: [
        {
          severity: 'error',
          code:
            code === 'ENOENT'
              ? 'plugin.target.not_found'
              : 'plugin.target.unreadable',
          message:
            code === 'ENOENT'
              ? `Plugin path not found: ${absoluteInput}`
              : `Cannot inspect plugin path: ${String(error)}`,
          phase: 'target',
          location: { path: '.' },
        },
      ],
    });
  }

  // 【補足】入力の種類（ディレクトリ / メタディレクトリ内の plugin.json / それ以外）で
  // プラグインルートとマニフェストの位置を決める。
  let pluginDir: string;
  let manifestPath: string | null = null;
  if (inputStat.isDirectory()) {
    pluginDir = await realpath(absoluteInput).catch(() => absoluteInput);
    manifestPath = await findManifestPath(pluginDir);
  } else if (
    inputStat.isFile() &&
    path.basename(absoluteInput) === 'plugin.json' &&
    PLUGIN_META_DIRS.includes(
      path.basename(
        path.dirname(absoluteInput),
      ) as (typeof PLUGIN_META_DIRS)[number],
    )
  ) {
    manifestPath = await realpath(absoluteInput).catch(() => absoluteInput);
    pluginDir = path.dirname(path.dirname(manifestPath));
  } else {
    return createReport({
      inputPath,
      resolvedPath: absoluteInput,
      diagnostics: [
        {
          severity: 'error',
          code: 'plugin.target.invalid_type',
          message:
            'Expected a plugin directory or a plugin.json inside a supported metadata directory.',
          phase: 'target',
          location: { path: '.' },
        },
      ],
    });
  }

  const diagnostics: PluginValidationDiagnostic[] = [];
  const manifestRelativePath = manifestPath
    ? toPortableRelativePath(pluginDir, manifestPath)
    : undefined;

  // 【補足】マニフェスト自体がシンボリックリンクでルート外を指していないかを先に確認する。
  if (manifestPath) {
    const canonicalManifest = await realpath(manifestPath).catch(() => null);
    if (canonicalManifest && !isPathContained(canonicalManifest, pluginDir)) {
      diagnostics.push({
        severity: 'error',
        code: 'plugin.path.outside_root',
        message: `Manifest resolves outside the plugin root: ${manifestPath}`,
        phase: 'target',
        location: { path: manifestRelativePath ?? '.' },
      });
      return createReport({
        inputPath,
        resolvedPath: pluginDir,
        manifestPath: manifestRelativePath,
        diagnostics,
      });
    }
    const manifestResult = await validatePluginManifest(manifestPath);
    diagnostics.push(
      ...validationResultsToDiagnostics([manifestResult], pluginDir),
    );
    if (!manifestResult.success) {
      return createReport({
        inputPath,
        resolvedPath: pluginDir,
        manifestPath: manifestRelativePath,
        diagnostics,
      });
    }
  }

  // 【補足】実行時と同じローダーで読み込みを模擬する。collectValidationWarnings: true にすると、
  // 通常は無視される軽微な問題も plugin.warnings に集めてくれる。
  const loadResult = await loadPluginFromDirectory(
    pluginDir,
    'local',
    'local',
    {
      collectValidationWarnings: true,
    },
  );
  if (!loadResult.ok) {
    diagnostics.push(loaderErrorToDiagnostic(loadResult.error, pluginDir));
    return createReport({
      inputPath,
      resolvedPath: pluginDir,
      manifestPath: manifestRelativePath,
      diagnostics,
    });
  }

  const plugin = loadResult.plugin;
  for (const warning of plugin.warnings ?? []) {
    diagnostics.push(loaderErrorToDiagnostic(warning, pluginDir));
  }

  // 【補足】ルート外参照が 1 つでもあれば、後続でそのファイルを読みに行かないようにする。
  const containmentDiagnostics = await validateLoadedPathContainment(plugin);
  diagnostics.push(...containmentDiagnostics);
  const hasContainmentError = containmentDiagnostics.length > 0;
  if (!hasContainmentError) {
    const markdownResults = await validateLoadedMarkdown(plugin);
    diagnostics.push(
      ...validationResultsToDiagnostics(markdownResults, pluginDir),
    );
    diagnostics.push(...(await validateLoadedAgents(plugin)));
  }

  const contentError = getPluginContentValidationError(plugin, pluginDir);
  if (contentError) {
    diagnostics.push({
      severity: 'error',
      code: 'plugin.installability.no_content',
      message: contentError,
      phase: 'installability',
      location: { path: '.' },
    });
  }

  const resources = hasContainmentError
    ? undefined
    : await collectPluginResources(plugin);
  return createReport({
    inputPath,
    resolvedPath: pluginDir,
    manifestPath: manifestRelativePath,
    plugin: {
      name: plugin.name,
      version: plugin.manifest.version,
      displayName: plugin.displayName,
    },
    diagnostics,
    resources,
    componentCount: resources ? countComponents(plugin, resources) : 0,
  });
}
