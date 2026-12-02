/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// Path-based context rule injection.
//
// Discovers .qwen/rules/ files (recursively) with optional YAML frontmatter.
// Rules declare applicable file paths via glob patterns in `paths:`.
//
// - Rules WITHOUT `paths:` always load at session start (baseline rules).
// - Rules WITH `paths:` are deferred and injected on-demand when the model
//   reads or edits a matching file (turn-level lazy loading).
// - HTML comments are stripped to save tokens.
//
// 日本語
// パスに基づくコンテキストルールの挿入。
//
// 任意の YAML フロントマターを持つ .qwen/rules/ のファイルを、再帰的に探す。
// ルールは `paths:` の glob パターンで対象のファイルパスを宣言する。
//
// `paths:` のないルールは、セッション開始時に常に読み込む。
// `paths:` のあるルールは後回しにし、モデルが一致するファイルを
// 読み取るか編集したターンで必要に応じて挿入する。
// トークンを節約するため、HTML コメントは取り除く。
//
// 【補足】このファイルの役割（呼び出し関係）:
//   - loadRules() は packages/core/src/memory/memoryDiscovery.ts から呼ばれ、常時適用ルールは
//     QWEN.md などのメモリと一緒にシステムプロンプトへ入る
//   - 条件付きルールは packages/core/src/config/config.ts で ConditionalRulesRegistry に登録され、
//     packages/core/src/core/coreToolScheduler.ts がツールで読み書きされたファイルパスごとに
//     matchAndConsume() を呼び、一致したルールを会話コンテキストへ追加する
// ルール読み込み元は 3 種類: グローバル（~/.qwen/rules）、プロジェクト（信頼済みのみ）、拡張機能（条件付きのみ）。

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import picomatch from 'picomatch';
import { parse as parseYaml } from '../utils/yaml-parser.js';
import { normalizeContent, stripHtmlComments } from '../utils/textUtils.js';
import { QWEN_DIR } from '../utils/paths.js';
import { Storage } from './storage.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { resolveSymlinkAwareRelativePaths } from '../utils/projectPath.js';

const logger = createDebugLogger('RULES_DISCOVERY');

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// 型。

export interface RuleFile {
  filePath: string;
  description?: string;
  paths?: string[];
  content: string;
  /**
   * How the rule is labelled in the prompt. Set for rules that live outside
   * the project, where a path relative to the project root would be a stack of
   * `../` segments: an extension's rule is shown as `<extension>:rules/<file>`
   * so the model — and anyone reading a transcript — can tell whose rule it is.
   *
   * 日本語
   * プロンプト上のルールの表示名。プロジェクトの外にあり、ルートからの相対パスでは `../` が何段も並ぶルールに設定する。拡張機能のルールは `<extension>:rules/<file>` と表示し、モデルやトランスクリプトを読む人が提供元を識別できるようにする。
   */
  displayPath?: string;
}

/** An active extension's rules directory, as `loadRules` reads it. （`loadRules` が読む、有効な拡張機能のルールディレクトリ。） */
export interface ExtensionRuleSource {
  /** Extension name, used to label the rules it contributes. （拡張機能が提供するルールの表示に使う、拡張機能名。） */
  name: string;
  /** Absolute path of the extension's `rules/` directory. （拡張機能の `rules/` ディレクトリの絶対パス。） */
  dir: string;
}

export interface LoadRulesResponse {
  /** Formatted baseline rules (no `paths:`) for the system prompt. （システムプロンプト用に整形した、`paths:` のない常時適用ルール。） */
  content: string;
  /** Number of baseline rules injected at session start. （セッション開始時に挿入した常時適用ルールの件数。） */
  ruleCount: number;
  /** Conditional rules (with `paths:`) for turn-level lazy injection. （ターンごとに必要になってから挿入する、`paths:` 付きの条件付きルール。） */
  conditionalRules: RuleFile[];
  /**
   * Extension rules that were dropped for having no `paths:`, by display path.
   * An extension's rule is conditional-only: a baseline one would be resident
   * on every request, which is the cost this mechanism exists to avoid
   * (#12030). Surfaced so the author is told rather than left guessing.
   *
   * 日本語
   * `paths:` がないため除外した拡張機能ルールの、表示用パスごとの一覧。拡張機能は条件付きのルールだけを提供できる。常時適用のものを受け入れると全リクエストに入り、この仕組みで避けたい費用が発生する（#12030）。除外理由が作成者に分かるよう表示する。
   */
  ignoredExtensionRules: string[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Parsing
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// 解析。
// 【補足】ルールファイル（Markdown 本文 + 任意の YAML フロントマター）を解析する部分。

// 【補足】先頭の `---` 〜 `---` で囲まれた YAML フロントマターと、その後の本文を取り出す正規表現。
// キャプチャ 1 = YAML 部分（非貪欲 `*?` で最初の閉じ `---` まで）、キャプチャ 2 = 本文。
// 例:
//   ---
//   paths: ["src/**/*.ts"]
//   ---
//   TypeScript では any を使わないこと。
const FRONTMATTER_REGEX = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/;

/**
 * Parse a rule file's YAML frontmatter and body content.
 * Returns null if the file has no usable content after processing.
 *
 * 日本語
 * ルールファイルの YAML フロントマターと本文を解析する。処理後に使える内容がなければ null を返す。
 */
export function parseRuleFile(
  rawContent: string,
  filePath: string,
): RuleFile | null {
  const normalized = normalizeContent(rawContent);
  const match = normalized.match(FRONTMATTER_REGEX);

  // 【補足】`paths` は YAML の配列でも単一文字列でも受け付け、空なら undefined（＝常時適用ルール）にする。
  // フロントマターの YAML 解析に失敗しても警告ログだけ出し、本文はルールとして読み込みを続ける。
  let body: string;
  let paths: string[] | undefined;
  let description: string | undefined;

  if (match) {
    const [, frontmatterYaml, rawBody] = match;
    try {
      const frontmatter = parseYaml(frontmatterYaml);

      const pathsRaw = frontmatter['paths'];
      if (Array.isArray(pathsRaw)) {
        paths = pathsRaw.map(String).filter(Boolean);
        if (paths.length === 0) paths = undefined;
      } else if (typeof pathsRaw === 'string' && pathsRaw) {
        paths = [pathsRaw];
      }

      if (frontmatter['description'] != null) {
        description = String(frontmatter['description']);
      }
    } catch (error) {
      logger.warn(`Failed to parse frontmatter in ${filePath}: ${error}`);
    }
    body = rawBody;
  } else {
    body = normalized;
  }

  const content = stripHtmlComments(body).trim();
  if (!content) return null;

  return { filePath, description, paths, content };
}

// ─────────────────────────────────────────────────────────────────────────────
// Directory scanning (recursive)
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// ディレクトリを再帰的に走査する。

/**
 * Recursively collect all .md file paths under a directory.
 * Returns sorted absolute paths for deterministic ordering.
 *
 * 日本語
 * ディレクトリ配下の .md ファイルのパスを再帰的に収集する。順序が常に同じになるよう、並べ替えた絶対パスを返す。
 */
async function collectMdFiles(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectMdFiles(fullPath)));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      files.push(fullPath);
    }
  }
  return files;
}

/**
 * Discover and load rule files from a single `.qwen/rules/` directory.
 * Scans recursively; files are sorted alphabetically for deterministic ordering.
 *
 *
 * 日本語
 * 一つの `.qwen/rules/` ディレクトリからルールファイルを検出して読み込む。再帰的に走査し、順序を一定にするためファイルを名前順に並べる。
 * @param excludes - Glob patterns to skip (matched against absolute paths).
 *
 * 除外する glob パターン。絶対パスに対して照合する。
 */
async function loadRulesFromDir(
  rulesDir: string,
  excludes: string[],
): Promise<RuleFile[]> {
  const allPaths = await collectMdFiles(rulesDir);
  if (allPaths.length === 0) return [];

  // Sort for deterministic ordering. Use Array.sort() default (UTF-16 code
  // point comparison) rather than localeCompare — locale-dependent sorting
  // can produce different orders on machines with different locales.
  //
  // 日本語
  // 常に同じ順序になるように並べる。Array.sort() の既定の比較（UTF-16 の
  // コード単位の比較）を使う。localeCompare では
  // マシンのロケールによって順序が変わり得る。
  allPaths.sort();

  // Compile exclude matchers once
  //
  // 日本語
  // 除外パターンの照合関数を一度だけ組み立てる。
  const excludeMatchers =
    excludes.length > 0 ? excludes.map((p) => picomatch(p, { dot: true })) : [];

  const ruleFiles: RuleFile[] = [];

  for (const filePath of allPaths) {
    // Gap 2: check excludes
    //
    // 日本語
    // ギャップ2。除外パターンを確認する。
    if (excludeMatchers.some((m) => m(filePath))) {
      logger.debug(`Excluding rule by setting: ${filePath}`);
      continue;
    }

    try {
      const rawContent = await fs.readFile(filePath, 'utf-8');
      const rule = parseRuleFile(rawContent, filePath);
      if (rule) {
        ruleFiles.push(rule);
      }
    } catch (error) {
      logger.warn(`Failed to load rule file ${filePath}: ${error}`);
    }
  }

  return ruleFiles;
}

// ─────────────────────────────────────────────────────────────────────────────
// Formatting
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// 整形。
// 【補足】読み込んだルールをプロンプトへ埋め込む文字列に変換する部分。

/**
 * Format loaded rules into a single string with source markers,
 * consistent with the `--- Context from: ... ---` format used for QWEN.md.
 *
 * 日本語
 * 読み込んだルールを、取得元の印を含む一つの文字列にまとめる。QWEN.md の `--- Context from: ... ---` と同じ形式に揃える。
 */
export function formatRules(rules: RuleFile[], projectRoot: string): string {
  return rules
    .map((rule) => {
      const rawDisplayPath =
        rule.displayPath ??
        (path.isAbsolute(rule.filePath)
          ? path.relative(projectRoot, rule.filePath)
          : rule.filePath);
      // Normalize to forward slashes for cross-platform consistency in the
      // system prompt. Glob patterns in `paths:` use forward slashes, so
      // display paths should match — otherwise Windows shows `.qwen\rules\foo.md`
      // and Linux shows `.qwen/rules/foo.md`, which is confusing in diffs/tests.
      //
      // 日本語
      // OS が違ってもシステムプロンプトの表示が一致するよう、スラッシュに統一する。
      // `paths:` の glob パターンもスラッシュを使うため、表示用のパスも揃える。
      // 揃えないと Windows は `.qwen\rules\foo.md`、Linux は
      // `.qwen/rules/foo.md` を表示し、差分やテストが分かりにくくなる。
      const displayPath = rawDisplayPath.replace(/\\/g, '/');
      return (
        `--- Rule from: ${displayPath} ---\n` +
        `${rule.content}\n` +
        `--- End of Rule from: ${displayPath} ---`
      );
    })
    .join('\n\n');
}

// ─────────────────────────────────────────────────────────────────────────────
// ConditionalRulesRegistry (Gap 3: turn-level lazy loading)
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// ConditionalRulesRegistry。ギャップ3に対応し、ターン単位で必要になってから読み込む。

interface CompiledRule {
  rule: RuleFile;
  matchers: picomatch.Matcher[];
}

/**
 * Registry that holds conditional rules and injects them on-demand when
 * the model accesses a file matching a rule's `paths:` patterns.
 *
 * Each rule is injected at most once per session. Patterns are pre-compiled
 * with picomatch for efficient repeated matching.
 *
 * 日本語
 * 条件付きルールを保持するレジストリ。モデルがルールの `paths:` に合うファイルにアクセスすると、その場で挿入する。
 * 各ルールはセッション内で最大一度だけ挿入する。繰り返す照合を効率化するため、picomatch でパターンを事前にコンパイルする。
 */
export class ConditionalRulesRegistry {
  private readonly compiledRules: CompiledRule[];
  private readonly injected = new Set<string>();
  private readonly projectRoot: string;

  constructor(rules: RuleFile[], projectRoot: string) {
    this.projectRoot = projectRoot;
    this.compiledRules = rules.map((rule) => ({
      rule,
      matchers: (rule.paths ?? []).map((p) => picomatch(p, { dot: true })),
    }));
    logger.debug(
      `ConditionalRulesRegistry created with ${rules.length} rule(s)`,
    );
  }

  /**
   * Check if a file path matches any conditional rules that haven't been
   * injected yet. Matched rules are marked as consumed and their formatted
   * content is returned for injection into the conversation context.
   *
   *
   * 日本語
   * まだ挿入していない条件付きルールのいずれかに、ファイルパスが一致するか調べる。一致したルールは使用済みにし、会話のコンテキストに挿入できるよう整形して返す。
   * @param filePath - Absolute path of the file being accessed.
   *
   * アクセス対象ファイルの絶対パス。
   * @returns Formatted rule content, or undefined if no new rules match.
   *
   * 整形済みのルール本文。新しく一致するものがなければ undefined。
   */
  // 【補足】呼び出し元: packages/core/src/core/coreToolScheduler.ts（ツールが扱ったファイルパスごと）。
  // 照合はプロジェクトルートからの相対パスで行う（`paths:` の glob が相対パス前提のため）。
  // injected（Set）に記録したルールは二度と返さないので、同じルールが会話に重複して入ることはない。
  async matchAndConsume(filePath: string): Promise<string | undefined> {
    if (this.compiledRules.length === 0) return undefined;

    // Resolve symlinks and check both original and realpath-resolved paths
    //
    // 日本語
    // シンボリックリンクを解決し、元のパスと realpath で解決したパスの両方を確認する。
    const relativePaths = await resolveSymlinkAwareRelativePaths(
      filePath,
      this.projectRoot,
    );
    if (relativePaths.length === 0) {
      return undefined;
    }

    const newMatches = this.compiledRules.filter(({ rule, matchers }) => {
      if (this.injected.has(rule.filePath)) return false;
      return relativePaths.some((relPath) => matchers.some((m) => m(relPath)));
    });

    if (newMatches.length === 0) return undefined;

    for (const { rule } of newMatches) {
      this.injected.add(rule.filePath);
      logger.debug(`Injecting conditional rule: ${rule.filePath}`);
    }

    return formatRules(
      newMatches.map((m) => m.rule),
      this.projectRoot,
    );
  }

  // 【補足】`get` はゲッター（プロパティアクセス構文 registry.totalCount で呼べるメソッド）。
  // Java の getTotalCount() に相当するが、呼び出し側に括弧は不要。
  get totalCount(): number {
    return this.compiledRules.length;
  }

  get injectedCount(): number {
    return this.injected.size;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Main entry point
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// 主な入口。

/**
 * Load rules from both global (`~/.qwen/rules/`) and project-level
 * (`.qwen/rules/`) directories.
 *
 * Baseline rules (no `paths:`) are returned in `content` for immediate
 * injection into the system prompt. Conditional rules (with `paths:`) are
 * returned separately in `conditionalRules` for turn-level lazy loading.
 *
 *
 * 日本語
 * グローバル（`~/.qwen/rules/`）とプロジェクト（`.qwen/rules/`）の両方からルールを読み込む。
 * `paths:` のない常時適用ルールは、システムプロンプトにすぐ挿入できるよう `content` で返す。`paths:` 付きの条件付きルールは、ターン内で必要になってから読み込めるよう `conditionalRules` で別に返す。
 * @param projectRoot - Absolute path to the project root (git root or CWD).
 *
 * Git のルートまたは現在の作業ディレクトリを示す絶対パス。
 * @param folderTrust - Whether the project folder is trusted.
 *
 * プロジェクトフォルダーが信頼済みかどうか。
 * @param excludes - Glob patterns to skip (matched against absolute paths).
 *
 * 除外する glob パターン。絶対パスに対して照合する。
 */
export async function loadRules(
  projectRoot: string,
  folderTrust: boolean,
  excludes: string[] = [],
  // 【補足】extensionRuleSources: 有効な拡張機能ごとの rules ディレクトリ（JSDoc に @param 記載なし）。
  extensionRuleSources: readonly ExtensionRuleSource[] = [],
): Promise<LoadRulesResponse> {
  logger.debug(`Loading rules for project: ${projectRoot}`);

  const allRules: RuleFile[] = [];

  // 1. Global rules: <QWEN_HOME or ~/.qwen>/rules/
  //
  // 日本語
  // 1. グローバルのルール。<QWEN_HOME または ~/.qwen>/rules/。
  const globalRulesDir = path.join(Storage.getGlobalQwenDir(), 'rules');
  const globalRules = await loadRulesFromDir(globalRulesDir, excludes);
  allRules.push(...globalRules);
  logger.debug(`Loaded ${globalRules.length} global rule(s)`);

  // 2. Project-level rules: <projectRoot>/.qwen/rules/  (trusted only)
  //    Skip if it resolves to the same directory as global rules.
  //
  // 日本語
  // 2. プロジェクトのルール。<projectRoot>/.qwen/rules/。信頼済みの場合のみ。
  // グローバルルールと同じディレクトリに解決されたら省く。
  if (folderTrust) {
    const projectRulesDir = path.join(projectRoot, QWEN_DIR, 'rules');
    if (path.resolve(projectRulesDir) !== path.resolve(globalRulesDir)) {
      const projectRules = await loadRulesFromDir(projectRulesDir, excludes);
      allRules.push(...projectRules);
      logger.debug(`Loaded ${projectRules.length} project rule(s)`);
    } else {
      logger.debug(
        'Project rules dir same as global — skipping to avoid duplicates',
      );
    }
  }

  // 3. Active extensions' rules: <extensionPath>/rules/ — conditional only.
  //
  //    An extension's `contextFileName` is concatenated into every request of
  //    every session it is active in, with no relevance gating: nine of them
  //    measured 9,989 tokens, 65% of one session's always-on context (#12030).
  //    Rules are the cheaper path, but only while they stay conditional — a
  //    baseline extension rule would recreate exactly that residency inside
  //    the new mechanism, so it is dropped and reported rather than loaded.
  //
  //    Not gated on `folderTrust`: an extension is installed by an explicit
  //    act of the user and already contributes MCP servers, commands, skills
  //    and an ungated context file, so requiring project trust for the one
  //    mechanism that is strictly cheaper and narrower than the context file
  //    would push authors back to the expensive path.
  //
  // 日本語
  // 3. 有効な拡張機能のルール。<extensionPath>/rules/。条件付きだけが対象。
  //
  // 拡張機能の `contextFileName` は、関連性にかかわらず、
  // その拡張が有効なセッションの全リクエストに連結される。9件で
  // 9,989トークン、あるセッションの常時コンテキストの65%を占めた（#12030）。
  // 条件付きのままならルールの方が低コスト。拡張機能の常時適用ルールは、
  // 新しい仕組みでも同じ負担を生むため、
  // 読み込まずに除外し、そのことを報告する。
  //
  // `folderTrust` による判定はしない。拡張機能はユーザーが明示的に導入し、
  // すでに MCP サーバー、コマンド、スキル、
  // 信頼判定の対象外のコンテキストファイルを提供できる。
  // それより費用が少なく対象も狭いルールにプロジェクトの信頼を求めると、
  // 作成者が費用の大きい方法に戻ってしまう。
  const ignoredExtensionRules: string[] = [];
  for (const source of extensionRuleSources) {
    const extensionRules = await loadRulesFromDir(source.dir, excludes);
    for (const rule of extensionRules) {
      const displayPath = `${source.name}:rules/${path
        .relative(source.dir, rule.filePath)
        .replace(/\\/g, '/')}`;
      if (!rule.paths || rule.paths.length === 0) {
        ignoredExtensionRules.push(displayPath);
        continue;
      }
      allRules.push({ ...rule, displayPath });
    }
    logger.debug(
      `Loaded ${extensionRules.length} rule(s) from extension ${source.name}`,
    );
  }
  if (ignoredExtensionRules.length > 0) {
    logger.debug(
      `Ignored ${ignoredExtensionRules.length} extension rule(s) with no paths:`,
    );
  }

  // Split into baseline (no paths) and conditional (has paths)
  //
  // 日本語
  // `paths` のない常時適用ルールと、`paths` のある条件付きルールに分ける。
  const baselineRules: RuleFile[] = [];
  const conditionalRules: RuleFile[] = [];
  for (const rule of allRules) {
    if (rule.paths) {
      conditionalRules.push(rule);
    } else {
      baselineRules.push(rule);
    }
  }

  logger.debug(
    `Split: ${baselineRules.length} baseline, ${conditionalRules.length} conditional`,
  );

  const content =
    baselineRules.length > 0 ? formatRules(baselineRules, projectRoot) : '';

  return {
    content,
    ruleCount: baselineRules.length,
    conditionalRules,
    ignoredExtensionRules,
  };
}
