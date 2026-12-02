/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { createDebugLogger } from '../utils/debugLogger.js';
import { isMap, isScalar, isSeq, parseDocument } from 'yaml';
import { parse as parseYaml } from '../utils/yaml-parser.js';
import {
  AUTO_MEMORY_TREE_CATEGORIES,
  AUTO_MEMORY_TYPES,
  AUTO_MEMORY_UNCATEGORIZED,
  type AutoMemoryScope,
  type AutoMemoryTreeCategory,
  type AutoMemoryTreeCategoryKey,
  type AutoMemoryType,
} from './types.js';
import {
  AUTO_MEMORY_INDEX_FILENAME,
  getAutoMemoryRoot,
  getProjectAutoMemoryRoots,
  getMemoryRootTrustedAnchor,
  getTeamAutoMemoryRoot,
  getUserAutoMemoryRoot,
  type ProjectMemoryOwner,
} from './paths.js';
import {
  listTrustedMemoryMarkdownFiles,
  resolveTrustedMemoryFile,
} from './trusted-memory-filesystem.js';

// 【補足】このファイルの役割: 自動メモリのトピック文書（YAML frontmatter 付き Markdown ファイル）を
// ディスクから走査（scan）・解析して ScannedAutoMemoryDocument の配列にする中核モジュール。
//   - 解析: frontmatter（name / description / type / category / keywords / usage_scenarios）の読み取りと正規化
//   - 検証: validateStructuredAutoMemoryDocument（必須フィールドの充足チェック）
//   - 走査: project / user / team の各スコープのルートを、信頼済みファイルシステム経由で列挙・読み込み
//   - 完全性: 読めなかったファイル/ディレクトリや件数上限による「不完全な走査」を sourceStatus で報告
// 多くのモジュールは ./scan.ts（再エクスポート）経由で利用する: ./indexer.ts（MEMORY.md 再構築）、
// ./recall.ts（想起）、./forget.ts（削除）、./search-memory.ts（検索ツール）、./relevanceSelector.ts 等。
// 【補足】メモリのスコープ: 'project'（プロジェクト単位）/ 'user'（ユーザー横断）/
// 'team'（リポジトリ内 .qwen/team-memory、git で共有）。

const debugLogger = createDebugLogger('AUTO_MEMORY_SCAN');

// 【補足】各種上限値。走査結果の件数（200）、キーワード数・文字数、利用シナリオ数・文字数など。
// プロンプトへ注入される量を抑え、悪意ある/巨大な frontmatter による肥大化を防ぐ。
// STRUCTURED_* は「構造化メモリとして有効」と判定するためのキーワード数の範囲（2〜6）。
const MAX_SCANNED_MEMORY_FILES = 200;
const MAX_MEMORY_KEYWORDS = 8;
const MAX_MEMORY_KEYWORD_CHARS = 64;
const MAX_MEMORY_KEYWORDS_TOTAL_CHARS = 512;
const MAX_USAGE_SCENARIOS = 3;
export const MAX_USAGE_SCENARIO_CHARS = 64;
const MIN_STRUCTURED_MEMORY_KEYWORDS = 2;
const MAX_STRUCTURED_MEMORY_KEYWORDS = 6;

// 【補足】走査が不完全になった理由: ルート読み取り失敗 / ファイル読み取り失敗 / サブディレクトリ読み取り失敗 /
// 件数上限超過 / 同一相対パスの衝突（複数ルートの重複排除で落ちた）。
export type AutoMemoryScanIncompleteReason =
  | 'root_read_failed'
  | 'file_read_failed'
  | 'dir_read_failed'
  | 'file_limit'
  | 'ref_collision';

// 【補足】スコープ自体が検索対象外になった理由: 無効化 / 信頼されていないプロジェクト / 未設定。
export type AutoMemoryUnavailableScopeReason =
  | 'disabled'
  | 'untrusted'
  | 'not_configured';

export interface AutoMemoryIncompleteScope {
  scope: AutoMemoryScope;
  reason: AutoMemoryScanIncompleteReason;
  discovered?: number;
  returned: number;
}

export interface AutoMemoryUnavailableScope {
  scope: AutoMemoryScope;
  reason: AutoMemoryUnavailableScopeReason;
}

// 【補足】走査の情報源の状態。要求されたスコープ・実際に検索したスコープ・使えなかったスコープ・
// 完全だったか。【推測】検索結果を受け取る側（検索ツールの応答など）が「結果が網羅的か」を
// モデルやユーザーに伝えるために使う。
export interface MemorySourceStatus {
  requestedScopes: AutoMemoryScope[];
  searchedScopes: AutoMemoryScope[];
  unavailableScopes: AutoMemoryUnavailableScope[];
  complete: boolean;
  incompleteScopes: AutoMemoryIncompleteScope[];
}

export interface AutoMemoryScanSnapshot {
  docs: ScannedAutoMemoryDocument[];
  sourceStatus: MemorySourceStatus;
}

// 【補足】解析結果のキャッシュエントリ。mtime / ctime / size / inode が一致すれば再読み込み・再解析を省く。
// document が null のエントリは「解析したが有効なメモリ文書ではなかった」ことをキャッシュしている。
export interface AutoMemoryDocumentCacheEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  document: ScannedAutoMemoryDocument | null;
}

export type AutoMemoryDocumentCache = Map<string, AutoMemoryDocumentCacheEntry>;

// 【補足】走査・解析済みのメモリ文書 1 件。filePath は絶対パス、relativePath はメモリルートからの相対パス。
// title は frontmatter の name（なければ title、さらになければ type）。sourceHash は project スコープ
// のみに付く元ファイル内容の SHA-256。【推測】書き戻し時の競合（他者による変更）検出に使う。
export interface ScannedAutoMemoryDocument {
  scope: AutoMemoryScope;
  type: AutoMemoryType;
  filePath: string;
  relativePath: string;
  filename: string;
  title: string;
  description: string;
  category: AutoMemoryTreeCategoryKey;
  keywords: string[];
  usageScenarios: string[];
  body: string;
  mtimeMs: number;
  sourceHash?: string;
}

// 【補足】構造化メモリ文書の検証結果。missingOrInvalidFields に欠落・不正なフィールド名を列挙する。
export interface StructuredAutoMemoryValidation {
  valid: boolean;
  missingOrInvalidFields: Array<
    | 'frontmatter-missing'
    | 'frontmatter-malformed'
    | 'name'
    | 'description'
    | 'type'
    | 'category'
    | 'keywords'
    | 'usage_scenarios'
  >;
}

// 【補足】YAML で解析した値を「空でない文字列」に正規化する。文字列以外・空白のみは undefined。
function stringValue(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value.trim() || undefined;
  }
  // A bare scalar in a free-text field (`name: 10183`) parses as a
  // number/boolean; keep its text instead of dropping the field. Fixed
  // vocabularies stay closed: a coerced value still has to pass the
  // membership check at the call site.
  // （自由記述フィールドの裸のスカラー（`name: 10183`）は数値/真偽値として解析されるので、フィールドを
  // 捨てずにその文字列表現を残す。固定語彙のフィールドは閉じたままで、変換された値も呼び出し側の
  // 所属チェックを通過する必要がある。）
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return undefined;
}

// A trailing ` #...` on a PLAIN scalar is structurally a YAML comment, but
// for free-text memory fields the writer meant it literally. Only a `#` on
// the scalar's OWN line is content: the parser also attaches an indented
// comment sitting on a following line to the scalar, and that one stays a
// comment. Rebuild the intended text from the parsed document's own nodes
// rather than scraping raw lines: the document model anchors each field at
// the top level, so a nested same-named key (or any other legal YAML shape)
// cannot be mistaken for the field being rescued.
//
// 日本語
// PLAIN スカラー（引用符なしの値）の末尾にある ` #...` は、構造的には YAML のコメントだが、自由記述の
// メモリフィールドでは書き手は文字どおりの意味で書いている。内容とみなすのはスカラーと「同じ行」にある
// `#` だけ。パーサーは後続行にあるインデントされたコメントもスカラーに付けるが、それはコメントのまま。
// 生の行を切り出すのではなく、解析済みドキュメント自身のノードから意図したテキストを再構成する。
// ドキュメントモデルは各フィールドをトップレベルに固定するので、ネストした同名キー（やその他の正当な
// YAML 構造）を救出対象のフィールドと取り違えることがない。
// 【補足】例: `description: fix bug #123` → 通常の YAML では "fix bug" だが、ここで "fix bug #123" に戻す。
// node.range は [値の開始, 値の終了, ノード（コメント含む）の終了] のオフセット。
function plainScalarTextWithComment(
  node: unknown,
  frontmatter: string,
): string | undefined {
  if (
    !isScalar(node) ||
    node.type !== 'PLAIN' ||
    typeof node.comment !== 'string' ||
    !node.range
  ) {
    return undefined;
  }
  const [, valueEnd, nodeEnd] = node.range;
  const tail = frontmatter.slice(valueEnd, nodeEnd);
  const hashIndex = tail.indexOf('#');
  if (hashIndex === -1 || tail.slice(0, hashIndex).includes('\n')) {
    return undefined;
  }
  // The comment text ends at the line break: an indented `# ...` continuation
  // line attached to the same scalar is a real comment, not content.
  // （コメントのテキストは改行で終わる。同じスカラーに付いたインデント付きの `# ...` 継続行は
  // 本物のコメントであり、内容ではない。）
  const lineEnd = tail.indexOf('\n', hashIndex);
  const comment = tail.slice(hashIndex, lineEnd === -1 ? undefined : lineEnd);
  const value =
    typeof node.value === 'string'
      ? node.value
      : node.value == null
        ? ''
        : String(node.value);
  return value === '' ? comment : `${value} ${comment}`;
}

// Fixed-vocabulary fields keep plain YAML semantics (a trailing ` #...` is a
// comment). Every other frontmatter field is free text, where an unquoted `#`
// is content, not a comment — restore the raw text for those fields in one
// pass so a newly added free-text field is rescued by default instead of
// silently losing data until someone hand-writes its rescue.
//
// 日本語
// 固定語彙のフィールドは通常の YAML の意味論を保つ（末尾の ` #...` はコメント）。それ以外の
// frontmatter フィールドはすべて自由記述で、引用符なしの `#` はコメントではなく内容である。
// それらのフィールドの生テキストを 1 回の処理でまとめて復元することで、新しく追加された自由記述
// フィールドも既定で救出される。誰かが個別に救出処理を書くまで黙ってデータを失う、ということがない。
const YAML_VOCABULARY_KEYS: ReadonlySet<string> = new Set(['type', 'category']);

// 【補足】parseYaml の結果（parsed）のうち、自由記述フィールドの値を `#` 込みの元テキストに置き換えた
// 新しいオブジェクトを返す。文字列値・文字列配列（要素数一致時）・コメントとして消えた null 値が対象。
function rescueUnquotedHashFields(
  frontmatter: string,
  parsed: Record<string, unknown>,
): Record<string, unknown> {
  // Every rescue below needs a YAML comment node, and a comment needs a `#`.
  // Skip the second CST parse for the overwhelmingly common frontmatter that
  // contains none — on the cold recall scan this runs once per file.
  // （以下の救出はすべて YAML コメントノードを必要とし、コメントには `#` が必要。`#` を含まない
  // 圧倒的多数の frontmatter では 2 回目の CST 解析を省略する。キャッシュの効かない想起走査では
  // ファイルごとに 1 回これが実行されるため。）
  if (!frontmatter.includes('#')) {
    return parsed;
  }
  const document = parseDocument(frontmatter, { schema: 'core' });
  if (document.errors.length > 0 || !isMap(document.contents)) {
    return parsed;
  }
  const rescued: Record<string, unknown> = { ...parsed };
  for (const pair of document.contents.items) {
    const key = isScalar(pair.key) ? String(pair.key.value) : undefined;
    if (key === undefined || YAML_VOCABULARY_KEYS.has(key)) {
      continue;
    }
    const node = pair.value;
    if (!(key in rescued)) {
      // parseYaml drops null-valued keys — exactly the field whose entire
      // value YAML read as a comment (`name: #1 fix`). Rescue that text too;
      // an empty value with no comment stays missing.
      // （parseYaml は値が null のキーを落とす。これはまさに、値全体を YAML がコメントとして読んだ
      // フィールド（`name: #1 fix`）である。そのテキストも救出する。コメントのない空の値は欠落のまま。）
      const text = plainScalarTextWithComment(node, frontmatter);
      if (text !== undefined) {
        rescued[key] = text;
      }
      continue;
    }
    const value = rescued[key];
    if (typeof value === 'string') {
      const text = plainScalarTextWithComment(node, frontmatter);
      if (text !== undefined) {
        rescued[key] = text;
      }
    } else if (Array.isArray(value) && isSeq(node)) {
      if (node.items.length !== value.length) continue;
      rescued[key] = value.map((item, index) =>
        typeof item === 'string'
          ? (plainScalarTextWithComment(node.items[index], frontmatter) ?? item)
          : item,
      );
    }
  }
  return rescued;
}

// 【補足】キーワードの正規化（長さ制限なしの sanitize）。
export function normalizeAutoMemoryKeyword(value: string): string {
  return sanitizeAutoMemoryPromptField(value, Number.MAX_SAFE_INTEGER);
}

// 【補足】プロンプトに埋め込む文字列フィールドを無害化する。
//   1. NFKC 正規化（全角英数などの互換文字を統一）
//   2. 制御文字（\p{Cc}: 改行・ESC 等）を空白に置換 → プロンプト構造の破壊や ANSI エスケープを防ぐ
//   3. 書式文字（\p{Cf}: ゼロ幅文字・双方向制御文字等）を除去 → 見えない文字による偽装を防ぐ
//   4. 連続空白を 1 つにまとめ trim、maxChars で切り詰め
//   5. 切り詰めで末尾に残った孤立したサロゲートペアの前半（上位サロゲート）を除去
// relevanceSelector.ts の manifest 生成などからも使われる。
export function sanitizeAutoMemoryPromptField(
  value: string,
  maxChars: number,
): string {
  return value
    .normalize('NFKC')
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\p{Cf}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars)
    .replace(/[\uD800-\uDBFF]$/, '');
}

// 【補足】keywords 配列を解析する。最大 8 件・各 64 文字・合計 512 文字以内、大文字小文字を無視して重複排除。
// 条件を満たさない要素は黙って捨てる（validate 側では捨てた件数の差で不正と判定する）。
function parseKeywords(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const keywords: string[] = [];
  const normalizedSeen = new Set<string>();
  let totalChars = 0;

  for (const valueItem of value) {
    if (
      keywords.length >= MAX_MEMORY_KEYWORDS ||
      typeof valueItem !== 'string'
    ) {
      continue;
    }
    const keyword = normalizeAutoMemoryKeyword(valueItem);
    const normalized = keyword.toLocaleLowerCase('en-US');
    if (
      keyword.length === 0 ||
      keyword.length > MAX_MEMORY_KEYWORD_CHARS ||
      normalizedSeen.has(normalized) ||
      totalChars + keyword.length > MAX_MEMORY_KEYWORDS_TOTAL_CHARS
    ) {
      continue;
    }
    normalizedSeen.add(normalized);
    keywords.push(keyword);
    totalChars += keyword.length;
  }

  return keywords;
}

// 【補足】category を既知のカテゴリに限定し、それ以外は「未分類」にする。
function parseCategory(value: unknown): AutoMemoryTreeCategoryKey {
  const category = stringValue(value);
  if (
    category &&
    AUTO_MEMORY_TREE_CATEGORIES.includes(category as AutoMemoryTreeCategory)
  ) {
    return category as AutoMemoryTreeCategoryKey;
  }
  return AUTO_MEMORY_UNCATEGORIZED;
}

// 【補足】usage_scenarios（どんな場面で使うメモリか）を解析する。配列が無ければ description を
// 唯一のシナリオとして代用する。最大 3 件・各 64 文字、重複排除。
function parseUsageScenarios(value: unknown, description: string): string[] {
  const raw = Array.isArray(value) ? value : description ? [description] : [];
  const scenarios: string[] = [];
  const normalizedSeen = new Set<string>();

  for (const item of raw) {
    if (scenarios.length >= MAX_USAGE_SCENARIOS || typeof item !== 'string') {
      continue;
    }
    const scenario = sanitizeAutoMemoryPromptField(
      item,
      MAX_USAGE_SCENARIO_CHARS,
    );
    const normalized = scenario.toLocaleLowerCase('en-US');
    if (scenario.length === 0 || normalizedSeen.has(normalized)) {
      continue;
    }
    normalizedSeen.add(normalized);
    scenarios.push(scenario);
  }

  return scenarios;
}

// 【補足】メモリ文書が「構造化メモリ」の要件を満たすか検証する。
//   - frontmatter が無ければ 'frontmatter-missing'、`---` で始まるが閉じていない等は 'frontmatter-malformed'
//   - YAML 構文エラーやマップでない場合も 'frontmatter-malformed'
//   - name / description 必須、type / category は既知の語彙、keywords は 2〜6 件で全件有効、
//     usage_scenarios は 1〜3 件で全件有効
// 呼び出し元: ./metadata-migration.ts、./dream.ts、./dream-operations.ts、./import-model.ts。
export function validateStructuredAutoMemoryDocument(
  content: string,
): StructuredAutoMemoryValidation {
  const normalizedContent = content.replace(/\r\n/g, '\n');
  const frontmatterMatch = normalizedContent.match(
    /^---\n([\s\S]*?)\n---\n?[\s\S]*$/,
  );
  if (!frontmatterMatch) {
    const reason = /^[\s\uFEFF]*---[^\S\r\n]*(?:\r\n?|\n|$)/.test(
      normalizedContent,
    )
      ? 'frontmatter-malformed'
      : 'frontmatter-missing';
    return { valid: false, missingOrInvalidFields: [reason] };
  }
  const document = parseDocument(frontmatterMatch[1], { schema: 'core' });
  if (document.errors.length > 0 || !isMap(document.contents)) {
    return {
      valid: false,
      missingOrInvalidFields: ['frontmatter-malformed'],
    };
  }
  const parsed = rescueUnquotedHashFields(
    frontmatterMatch[1],
    parseYaml(frontmatterMatch[1]),
  );
  const invalid: StructuredAutoMemoryValidation['missingOrInvalidFields'] = [];
  const name = stringValue(parsed['name']);
  const description = stringValue(parsed['description']);
  const type = stringValue(parsed['type']);
  const category = stringValue(parsed['category']);
  const rawKeywords = parsed['keywords'];
  const rawScenarios = parsed['usage_scenarios'];

  if (!name) invalid.push('name');
  if (!description) invalid.push('description');
  if (!type || !AUTO_MEMORY_TYPES.includes(type as AutoMemoryType)) {
    invalid.push('type');
  }
  if (
    !category ||
    !AUTO_MEMORY_TREE_CATEGORIES.includes(category as AutoMemoryTreeCategory)
  ) {
    invalid.push('category');
  }
  if (
    !Array.isArray(rawKeywords) ||
    rawKeywords.length < MIN_STRUCTURED_MEMORY_KEYWORDS ||
    rawKeywords.length > MAX_STRUCTURED_MEMORY_KEYWORDS ||
    parseKeywords(rawKeywords).length !== rawKeywords.length
  ) {
    invalid.push('keywords');
  }
  if (
    !Array.isArray(rawScenarios) ||
    rawScenarios.length < 1 ||
    rawScenarios.length > MAX_USAGE_SCENARIOS ||
    parseUsageScenarios(rawScenarios, '').length !== rawScenarios.length
  ) {
    invalid.push('usage_scenarios');
  }
  return { valid: invalid.length === 0, missingOrInvalidFields: invalid };
}

// 【補足】1 ファイルの内容を ScannedAutoMemoryDocument に解析する。frontmatter が無い、または type が
// 既知の種別でなければ null（メモリ文書として扱わない）。検証より寛容で、欠けたフィールドは既定値で埋める。
export function parseAutoMemoryTopicDocument(
  filePath: string,
  content: string,
  mtimeMs = 0,
  relativePath = path.basename(filePath),
  scope: AutoMemoryScope = 'project',
): ScannedAutoMemoryDocument | null {
  // Normalize CRLF → LF before matching: the delimiter regex anchors on
  // `^---\n`, so a Windows checkout (`---\r\n`) would fail to parse and the file
  // would silently vanish from the shared team index. Team files are read raw
  // (utf-8) and git may hand them back with CRLF on Windows.
  //
  // 日本語
  // 照合前に CRLF を LF に正規化する。区切りの正規表現は `^---\n` に固定されているので、Windows の
  // チェックアウト（`---\r\n`）では解析に失敗し、ファイルが共有チーム索引から黙って消えてしまう。
  // チームファイルは生のまま（utf-8）読まれ、Windows では git が CRLF で返すことがある。
  const normalized = content.replace(/\r\n/g, '\n');
  const frontmatterMatch = normalized.match(
    /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/,
  );
  if (!frontmatterMatch) {
    return null;
  }

  const [, frontmatter, bodyContent] = frontmatterMatch;
  const parsedFrontmatter = rescueUnquotedHashFields(
    frontmatter,
    parseYaml(frontmatter),
  );
  const rawType = stringValue(parsedFrontmatter['type']);
  if (!rawType || !AUTO_MEMORY_TYPES.includes(rawType as AutoMemoryType)) {
    return null;
  }
  const description = stringValue(parsedFrontmatter['description']) ?? '';

  return {
    scope,
    type: rawType as AutoMemoryType,
    filePath,
    relativePath,
    filename: path.basename(filePath),
    title:
      stringValue(parsedFrontmatter['name']) ??
      stringValue(parsedFrontmatter['title']) ??
      rawType,
    description,
    category: parseCategory(parsedFrontmatter['category']),
    keywords: parseKeywords(parsedFrontmatter['keywords']),
    usageScenarios: parseUsageScenarios(
      parsedFrontmatter['usage_scenarios'],
      description,
    ),
    body: bodyContent.trim(),
    mtimeMs,
    ...(scope === 'project'
      ? { sourceHash: createHash('sha256').update(content).digest('hex') }
      : {}),
  };
}

// 【補足】メモリルート配下の Markdown ファイル（MEMORY.md 索引を除く）を、信頼済みアンカーからの
// 検証付きで列挙する（./trusted-memory-filesystem.ts）。戻り値は相対パスと解決済み実パスの組。
async function listMarkdownFiles(
  root: string,
  scope: AutoMemoryScope,
  onUnreadableDir?: (relativeDir: string) => void,
  owner?: ProjectMemoryOwner,
) {
  return listTrustedMemoryMarkdownFiles(
    root,
    getMemoryRootTrustedAnchor(root, owner),
    AUTO_MEMORY_INDEX_FILENAME,
    // Only the user-owned root may itself be a symlink (dotfiles layout).
    // Project and team roots can live INSIDE the repository
    // (`<projectRoot>/.qwen/memory`, `<gitRoot>/.qwen/team-memory`), where a
    // committed symlink would redirect the scan — and every injected
    // project/team document — anywhere the user can read. The write side
    // already rejects that shape (TeamMemoryRootSecurityError).
    //
    // 日本語
    // ルート自体がシンボリックリンクであってよいのは、ユーザー所有のルートだけ（dotfiles 構成のため）。
    // project と team のルートはリポジトリの「中」（`<projectRoot>/.qwen/memory`、
    // `<gitRoot>/.qwen/team-memory`）に置かれうるので、コミットされたシンボリックリンクが走査を
    // ── そして注入される project/team の全文書を ── ユーザーが読めるあらゆる場所へ向け直せてしまう。
    // 書き込み側は既にその形を拒否している（TeamMemoryRootSecurityError）。
    { followRootSymlink: scope === 'user', onUnreadableDir },
  );
}

/**
 * Imported memory is published under `imported/` and is demoted behind native
 * memory at both the scan cap and the index budget, so a large import cannot
 * evict documents the user wrote.
 *
 * 日本語
 * インポートされたメモリは `imported/` 配下に置かれ、走査件数の上限と索引の予算の両方でネイティブの
 * メモリより後回しにされる。そのため大量のインポートが、ユーザーが書いた文書を押し出すことはない。
 */
export function isImportedMemoryDocument(
  doc: Pick<ScannedAutoMemoryDocument, 'relativePath'>,
): boolean {
  return doc.relativePath.startsWith('imported/');
}

// 【補足】走査結果の並べ替え（Array.prototype.sort は配列自体を破壊的に並べ替える）。
//   - deterministic=true（team など）: 相対パスの辞書順。マシンに依存しない安定した順序
//   - それ以外: インポート文書を後ろへ → 更新が新しい順 → ファイル名 → 相対パス
//     （`||` で「前の比較が 0（同順位）なら次の比較」を連鎖させるイディオム）
// この順序で先頭 200 件が残るので、どの文書が上限で落ちるかを決める重要な処理。
function sortScannedDocuments(
  docs: ScannedAutoMemoryDocument[],
  deterministic?: boolean,
): ScannedAutoMemoryDocument[] {
  return deterministic
    ? docs.sort((a, b) =>
        a.relativePath < b.relativePath
          ? -1
          : a.relativePath > b.relativePath
            ? 1
            : 0,
      )
    : docs.sort(
        (a, b) =>
          Number(isImportedMemoryDocument(a)) -
            Number(isImportedMemoryDocument(b)) ||
          b.mtimeMs - a.mtimeMs ||
          a.filename.localeCompare(b.filename) ||
          a.relativePath.localeCompare(b.relativePath),
      );
}

// 【補足】1 つのメモリルートを走査し、文書と「不完全さ」の情報を返す基本関数。
//   1. ファイル列挙（失敗なら root_read_failed で空を返す。例外は投げない）
//   2. 各ファイルを Promise.all で並行に stat → キャッシュ照合 → 読み込み・解析
//   3. 並べ替え・件数上限（uncapped でなければ 200 件）適用
//   4. 読めなかったファイル/ディレクトリ・上限超過を incompleteScopes に記録
// `Awaited<ReturnType<typeof f>>` は「関数 f の戻り値 Promise の中身の型」を取り出す型演算。
async function scanAutoMemoryDocumentsFromRootWithStatus(
  root: string,
  opts: {
    scope: AutoMemoryScope;
    deterministic?: boolean;
    uncapped?: boolean;
    documentCache?: AutoMemoryDocumentCache;
    projectMemoryOwner?: ProjectMemoryOwner;
  },
): Promise<{
  docs: ScannedAutoMemoryDocument[];
  incompleteScopes: AutoMemoryIncompleteScope[];
  rootError?: unknown;
}> {
  let files: Awaited<ReturnType<typeof listMarkdownFiles>>;
  // The walk skips an unreadable (EACCES) subdirectory without failing, so
  // count them here: a partially scanned root must not report complete.
  // （走査は読めない（EACCES）サブディレクトリを失敗せずにスキップするので、ここで数えておく。
  // 部分的にしか走査できなかったルートを「完全」と報告してはならない。）
  let unreadableDirs = 0;
  try {
    files = await listMarkdownFiles(
      root,
      opts.scope,
      () => {
        unreadableDirs += 1;
      },
      opts.projectMemoryOwner,
    );
  } catch (error) {
    debugLogger.debug(`failed to list memory root ${root}`, error);
    return {
      docs: [],
      rootError: error,
      incompleteScopes: [
        {
          scope: opts.scope,
          reason: 'root_read_failed',
          returned: 0,
        },
      ],
    };
  }

  const docs: ScannedAutoMemoryDocument[] = [];
  let fileReadFailures = 0;
  await Promise.all(
    files.map(async ({ relativePath, resolvedPath: trustedFile }) => {
      const filePath = path.join(root, relativePath);
      try {
        const stats = await fs.stat(trustedFile);
        // 【補足】キャッシュキーはスコープと実パスを NUL 文字で連結したもの（パスに現れない区切り）。
        // stat の 4 項目が一致すればファイル未変更とみなし、キャッシュ済みの解析結果を使う。
        const cacheKey = `${opts.scope}\0${trustedFile}`;
        const cached = opts.documentCache?.get(cacheKey);
        if (
          cached?.mtimeMs === stats.mtimeMs &&
          cached.ctimeMs === stats.ctimeMs &&
          cached.size === stats.size &&
          cached.ino === stats.ino
        ) {
          if (cached.document) docs.push(cached.document);
          return;
        }
        const content = await fs.readFile(trustedFile, 'utf-8');
        const parsed = parseAutoMemoryTopicDocument(
          filePath,
          content,
          stats.mtimeMs,
          relativePath,
          opts.scope,
        );
        opts.documentCache?.set(cacheKey, {
          mtimeMs: stats.mtimeMs,
          ctimeMs: stats.ctimeMs,
          size: stats.size,
          ino: stats.ino,
          document: parsed,
        });
        if (parsed) {
          docs.push(parsed);
        }
      } catch (error) {
        fileReadFailures += 1;
        debugLogger.debug(
          `skipping unreadable memory file ${relativePath}`,
          error,
        );
      }
    }),
  );

  const ordered = sortScannedDocuments(docs, opts.deterministic);
  const returnedDocs = opts.uncapped
    ? ordered
    : ordered.slice(0, MAX_SCANNED_MEMORY_FILES);
  const incompleteScopes: AutoMemoryIncompleteScope[] = [];
  if (fileReadFailures > 0) {
    incompleteScopes.push({
      scope: opts.scope,
      reason: 'file_read_failed',
      discovered: files.length,
      returned: returnedDocs.length,
    });
  }
  if (unreadableDirs > 0) {
    incompleteScopes.push({
      scope: opts.scope,
      reason: 'dir_read_failed',
      returned: returnedDocs.length,
    });
  }
  if (!opts.uncapped && ordered.length > MAX_SCANNED_MEMORY_FILES) {
    incompleteScopes.push({
      scope: opts.scope,
      reason: 'file_limit',
      discovered: ordered.length,
      returned: returnedDocs.length,
    });
  }

  return { docs: returnedDocs, incompleteScopes };
}

// 【補足】プロジェクトのトピックファイルが読めず走査が不完全なときのエラー型。
// remember.ts / extract.ts は instanceof でこれを判別し、致命的エラーとは区別して扱う
// （remember.ts では「保存は成功したが索引が不完全」として警告に格下げする）。
export class UnreadableProjectMemoryTopicError extends Error {}

// 【補足】WithStatus 版の結果を「例外」に変換する厳格版。ルート読み取り失敗・サブディレクトリ読み取り失敗は
// 常に throw、ファイル読み取り失敗は requireComplete 指定時のみ throw。それ以外は文書配列だけを返す。
async function scanAutoMemoryDocumentsFromRoot(
  root: string,
  opts: {
    scope: AutoMemoryScope;
    deterministic?: boolean;
    uncapped?: boolean;
    documentCache?: AutoMemoryDocumentCache;
    requireComplete?: boolean;
    projectMemoryOwner?: ProjectMemoryOwner;
  },
): Promise<ScannedAutoMemoryDocument[]> {
  const result = await scanAutoMemoryDocumentsFromRootWithStatus(root, opts);
  for (const incomplete of result.incompleteScopes) {
    if (incomplete.reason === 'root_read_failed') {
      throw result.rootError;
    }
    if (incomplete.reason === 'dir_read_failed') {
      // A partially walked root must fail loudly here: the index rebuilds
      // persist the scan as the authoritative MEMORY.md, and forget deletes
      // on a "no entries matched" answer — a silently truncated scan would
      // turn one unreadable subdirectory into lost index entries.
      // （部分的にしか辿れなかったルートは、ここで大きな音を立てて失敗しなければならない。索引の再構築は
      // 走査結果を正本の MEMORY.md として永続化し、forget は「一致するエントリなし」の答えに基づいて削除する。
      // 黙って切り詰められた走査は、読めないサブディレクトリ 1 つを索引エントリの消失に変えてしまう。）
      throw new Error(
        `memory scan of ${root} is incomplete: a subdirectory could not be read`,
      );
    }
    if (opts.requireComplete && incomplete.reason === 'file_read_failed') {
      throw new UnreadableProjectMemoryTopicError(
        `memory scan of ${root} is incomplete: a topic file could not be read`,
      );
    }
  }
  return result.docs;
}

// 【補足】指定ルートを件数上限なしで走査する。
export async function scanAllAutoMemoryTopicDocumentsFromRoot(
  root: string,
  scope: AutoMemoryScope,
): Promise<ScannedAutoMemoryDocument[]> {
  return scanAutoMemoryDocumentsFromRoot(root, { scope, uncapped: true });
}

// 【補足】MEMORY.md 索引の再構築用（./indexer.ts から呼ばれる）。全件を走査したうえで、
// 先頭 200 件（docs）と索引から外れた残り（omitted）に分けて返す。team は既定で決定的順序、
// project は requireComplete（読めないファイルがあれば例外）で、不完全な索引の永続化を防ぐ。
export async function scanAutoMemoryIndexDocumentsFromRoot(
  root: string,
  scope: AutoMemoryScope,
  deterministic = scope === 'team',
  owner?: ProjectMemoryOwner,
): Promise<{
  docs: ScannedAutoMemoryDocument[];
  omitted: ScannedAutoMemoryDocument[];
}> {
  const docs = await scanAutoMemoryDocumentsFromRoot(root, {
    scope,
    deterministic,
    uncapped: true,
    requireComplete: scope === 'project',
    projectMemoryOwner: owner,
  });
  return {
    docs: docs.slice(0, MAX_SCANNED_MEMORY_FILES),
    omitted: docs.slice(MAX_SCANNED_MEMORY_FILES),
  };
}

// 【補足】「スコープ:相対パス」をキーに重複排除する（先勝ち。並べ替え後に呼ぶので新しい方が残る）。
// project スコープは複数ルート（設定上のルート + リポジトリ内 .qwen/memory）を持ちうるため必要。
function dedupeScannedDocuments(
  docs: ScannedAutoMemoryDocument[],
): ScannedAutoMemoryDocument[] {
  const seen = new Set<string>();
  const deduped: ScannedAutoMemoryDocument[] = [];
  for (const doc of docs) {
    const key = `${doc.scope}:${doc.relativePath}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(doc);
  }
  return deduped;
}

// 【補足】プロジェクトスコープの全ルートを並行走査し、統合・重複排除・上限適用する。
// 重複排除で落ちた文書があれば ref_collision として不完全扱いにする。
async function scanProjectAutoMemoryWithStatus(
  projectRoot: string,
  trustedProject: boolean,
  uncapped = false,
  documentCache?: AutoMemoryDocumentCache,
  owner?: ProjectMemoryOwner,
): Promise<{
  docs: ScannedAutoMemoryDocument[];
  incompleteScopes: AutoMemoryIncompleteScope[];
}> {
  const roots = getProjectAutoMemoryRoots(projectRoot, trustedProject, owner);
  const results = await Promise.all(
    roots.map((root) =>
      scanAutoMemoryDocumentsFromRootWithStatus(root, {
        scope: 'project',
        uncapped: true,
        documentCache,
        projectMemoryOwner: owner,
      }),
    ),
  );
  const sortedDocs = sortScannedDocuments(
    results.flatMap((result) => result.docs),
  );
  const allDocs = dedupeScannedDocuments(sortedDocs);
  const docs = uncapped ? allDocs : allDocs.slice(0, MAX_SCANNED_MEMORY_FILES);
  const incompleteScopes = results.flatMap((result) => result.incompleteScopes);
  if (allDocs.length < sortedDocs.length) {
    incompleteScopes.push({
      scope: 'project',
      reason: 'ref_collision',
      discovered: sortedDocs.length,
      returned: allDocs.length,
    });
  }
  if (!uncapped && allDocs.length > MAX_SCANNED_MEMORY_FILES) {
    incompleteScopes.push({
      scope: 'project',
      reason: 'file_limit',
      discovered: allDocs.length,
      returned: docs.length,
    });
  }
  return {
    docs,
    incompleteScopes,
  };
}

// 【補足】要求されたスコープ群（既定は project と user）をまとめて走査し、文書と情報源の状態を返す。
// 各スコープの扱い:
//   - project: 信頼済みルートが 0 件なら 'untrusted' として除外
//   - user   : 常に走査
//   - team   : チームメモリ無効なら 'disabled'、信頼されていないプロジェクトなら 'untrusted'
// 走査は Promise.all で並行実行し、失敗は例外ではなく incompleteScopes として報告する（寛容版）。
// 呼び出し元: ./recall.ts、./search-memory.ts、./metadata-migration.ts、
// packages/cli/src/memory-import/service.ts など。
export async function scanAutoMemorySnapshot(
  projectRoot: string,
  options: {
    scopes?: readonly AutoMemoryScope[];
    teamMemoryEnabled?: boolean;
    trustedProject?: boolean;
    uncapped?: boolean;
    documentCache?: AutoMemoryDocumentCache;
    projectMemoryOwner?: ProjectMemoryOwner;
  } = {},
): Promise<AutoMemoryScanSnapshot> {
  const requestedScopes = [...(options.scopes ?? ['project', 'user'])];
  const searchedScopes: AutoMemoryScope[] = [];
  const unavailableScopes: AutoMemoryUnavailableScope[] = [];
  const scanTasks: Array<
    Promise<{
      docs: ScannedAutoMemoryDocument[];
      incompleteScopes: AutoMemoryIncompleteScope[];
    }>
  > = [];

  for (const scope of requestedScopes) {
    if (scope === 'project') {
      const projectRoots = getProjectAutoMemoryRoots(
        projectRoot,
        options.trustedProject !== false,
        options.projectMemoryOwner,
      );
      if (projectRoots.length === 0) {
        unavailableScopes.push({ scope, reason: 'untrusted' });
        continue;
      }
      searchedScopes.push(scope);
      scanTasks.push(
        scanProjectAutoMemoryWithStatus(
          projectRoot,
          options.trustedProject !== false,
          options.uncapped,
          options.documentCache,
          options.projectMemoryOwner,
        ),
      );
    } else if (scope === 'user') {
      searchedScopes.push(scope);
      scanTasks.push(
        scanAutoMemoryDocumentsFromRootWithStatus(getUserAutoMemoryRoot(), {
          scope,
          uncapped: options.uncapped,
          documentCache: options.documentCache,
        }),
      );
    } else if (options.teamMemoryEnabled !== true) {
      unavailableScopes.push({ scope, reason: 'disabled' });
    } else if (options.trustedProject === false) {
      unavailableScopes.push({ scope, reason: 'untrusted' });
    } else {
      searchedScopes.push(scope);
      scanTasks.push(
        scanAutoMemoryDocumentsFromRootWithStatus(
          getTeamAutoMemoryRoot(projectRoot),
          {
            scope,
            deterministic: true,
            uncapped: options.uncapped,
            documentCache: options.documentCache,
          },
        ),
      );
    }
  }

  const results = await Promise.all(scanTasks);
  const docs = results.flatMap((result) => result.docs);
  const incompleteScopes = results.flatMap((result) => result.incompleteScopes);

  return {
    docs,
    sourceStatus: {
      requestedScopes,
      searchedScopes,
      unavailableScopes,
      complete: incompleteScopes.length === 0,
      incompleteScopes,
    },
  };
}

// 【補足】設定上のプロジェクトメモリルート 1 つだけを走査する（上限 200 件・厳格版）。
// status.ts / remember.ts / extractionAgentPlanner.ts / dreamAgentPlanner.ts などで使われる。
export async function scanAutoMemoryTopicDocuments(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): Promise<ScannedAutoMemoryDocument[]> {
  return scanAutoMemoryDocumentsFromRoot(
    getAutoMemoryRoot(projectRoot, owner),
    {
      scope: 'project',
      projectMemoryOwner: owner,
    },
  );
}

// 【補足】プロジェクトスコープの全ルートを上限なしで走査する（forget.ts の候補列挙と、recall.ts の
// legacy 想起モードで使用）。
// bestEffort=true なら読めないルートを無視して残りを返し、false なら 1 つでも失敗すれば例外。
export async function scanAllAutoMemoryTopicDocuments(
  projectRoot: string,
  documentCache?: AutoMemoryDocumentCache,
  trustedProject = true,
  bestEffort = false,
  owner?: ProjectMemoryOwner,
): Promise<ScannedAutoMemoryDocument[]> {
  // ponytail: reuse the existing O(n) parsed scan; add a catalog only if
  // measured topic counts make recall scanning too slow.
  //
  // "Project scope" is the same root set scanAutoMemorySnapshot uses: the
  // configured runtime root plus, for a trusted project, the repo-local
  // `<projectRoot>/.qwen/memory` root. Forget enumerates its candidate
  // universe through this scan, so a narrower universe here leaves a
  // repo-local document injectable by recall yet impossible to forget.
  // Dedupe on the same scope:relativePath key the snapshot uses so two
  // files sharing one relative path collapse to a single candidate id.
  //
  // 日本語
  // ponytail: 既存の O(n) の解析付き走査を再利用する。トピック数を実測して想起の走査が遅すぎると
  // 分かった場合にだけカタログを追加する。
  //
  // 「プロジェクトスコープ」は scanAutoMemorySnapshot と同じルート集合を指す: 設定上の実行時ルートと、
  // 信頼済みプロジェクトならリポジトリ内の `<projectRoot>/.qwen/memory` ルート。forget はこの走査で
  // 候補の全体集合を列挙するので、ここでの集合が狭いと、リポジトリ内の文書が想起では注入されうるのに
  // 削除（forget）できなくなる。スナップショットと同じ scope:relativePath キーで重複排除し、同じ相対パスを
  // 持つ 2 つのファイルを 1 つの候補 ID にまとめる。
  const roots = getProjectAutoMemoryRoots(projectRoot, trustedProject, owner);
  // An untrusted project in local-memory mode has no trusted root at all —
  // getProjectAutoMemoryRoots already excluded the repo-local root, and
  // falling back to it here would re-admit exactly what the gate removed,
  // leaving repo-authored memory injectable by the legacy recall path and
  // impossible to forget. Match scanAutoMemorySnapshot: scan nothing.
  //
  // 日本語
  // ローカルメモリモードの信頼されていないプロジェクトには、信頼済みルートが 1 つもない。
  // getProjectAutoMemoryRoots は既にリポジトリ内ルートを除外しており、ここでそれにフォールバックすると、
  // ゲートが取り除いたものをそのまま再び受け入れ、リポジトリ作成者のメモリが旧来の想起経路で注入可能かつ
  // 削除不能なまま残ってしまう。scanAutoMemorySnapshot に合わせ、何も走査しない。
  if (roots.length === 0) return [];
  if (bestEffort) {
    // Recall-facing: per-root tolerant, like the structured snapshot path —
    // one unlistable root (e.g. a repo-shipped symlinked .qwen/memory) must
    // not discard the healthy roots' documents.
    // （想起向け: 構造化スナップショットの経路と同様にルート単位で寛容に扱う。列挙できないルートが
    // 1 つ（例: リポジトリに同梱されたシンボリックリンクの .qwen/memory）あっても、健全なルートの文書を
    // 捨ててはならない。）
    const perRoot = await Promise.all(
      roots.map((root) =>
        scanAutoMemoryDocumentsFromRootWithStatus(root, {
          scope: 'project',
          uncapped: true,
          documentCache,
          projectMemoryOwner: owner,
        }),
      ),
    );
    return dedupeScannedDocuments(
      sortScannedDocuments(perRoot.flatMap((result) => result.docs)),
    );
  }
  const perRoot = await Promise.all(
    roots.map((root) =>
      scanAutoMemoryDocumentsFromRoot(root, {
        scope: 'project',
        uncapped: true,
        documentCache,
        projectMemoryOwner: owner,
      }),
    ),
  );
  return dedupeScannedDocuments(sortScannedDocuments(perRoot.flat()));
}

/**
 * Scan the user-level (cross-project) auto-memory dir. Returns an empty
 * array when the dir does not exist yet, so callers can union with
 * project-level docs unconditionally.
 *
 * 日本語
 * ユーザーレベル（プロジェクト横断）の自動メモリディレクトリを走査する。ディレクトリがまだ無い場合は
 * 空配列を返すので、呼び出し元は無条件にプロジェクトレベルの文書と結合できる。
 */
export async function scanUserAutoMemoryTopicDocuments(): Promise<
  ScannedAutoMemoryDocument[]
> {
  return scanAutoMemoryDocumentsFromRoot(getUserAutoMemoryRoot(), {
    scope: 'user',
  });
}

// 【補足】ユーザーメモリを件数上限なし・キャッシュ利用で走査する。
export async function scanAllUserAutoMemoryTopicDocuments(
  documentCache?: AutoMemoryDocumentCache,
): Promise<ScannedAutoMemoryDocument[]> {
  return scanAutoMemoryDocumentsFromRoot(getUserAutoMemoryRoot(), {
    scope: 'user',
    uncapped: true,
    documentCache,
  });
}

/**
 * Scan the team (in-repo, git-tracked) auto-memory dir. Returns an empty
 * array when the dir does not exist yet.
 *
 * 日本語
 * チーム（リポジトリ内・git 管理下）の自動メモリディレクトリを走査する。ディレクトリがまだ無い場合は空配列を返す。
 */
export async function scanTeamAutoMemoryTopicDocuments(
  projectRoot: string,
): Promise<ScannedAutoMemoryDocument[]> {
  // Deterministic cap: the team index is committed and shared, so the subset
  // that survives MAX_SCANNED_MEMORY_FILES must be machine-independent.
  // （決定的な上限適用: チーム索引はコミットされ共有されるので、MAX_SCANNED_MEMORY_FILES で
  // 生き残る部分集合はマシンに依存してはならない（mtime 順だと環境ごとに変わってしまう）。）
  return scanAutoMemoryDocumentsFromRoot(getTeamAutoMemoryRoot(projectRoot), {
    scope: 'team',
    deterministic: true,
  });
}

// 【補足】プロンプトへ注入する直前に、選ばれた文書をディスクから読み直す（走査後の変更・削除への対応）。
//   1. relativePath の階層数だけ filePath から dirname を辿ってメモリルートを復元
//      （reduce を「区切り数だけ親へ上がる」ループとして使っている）
//   2. 信頼済みファイルとして解決し直す（シンボリックリンク等の差し替えを検出）
//   3. 読み込み前後で mtime が変わっていれば（書き込み途中の可能性）null
// 失敗はすべて null（「注入前に消えた」扱い）。
export async function rereadAutoMemoryDocument(
  doc: ScannedAutoMemoryDocument,
  owner?: ProjectMemoryOwner,
): Promise<ScannedAutoMemoryDocument | null> {
  try {
    const root = doc.relativePath
      .split('/')
      .reduce((current) => path.dirname(current), doc.filePath);
    const trustedFile = await resolveTrustedMemoryFile(
      root,
      getMemoryRootTrustedAnchor(root, owner),
      doc.relativePath,
      { followRootSymlink: doc.scope === 'user' },
    );
    if (!trustedFile) return null;
    const stats = await fs.stat(trustedFile);
    const content = await fs.readFile(trustedFile, 'utf-8');
    if ((await fs.stat(trustedFile)).mtimeMs !== stats.mtimeMs) {
      return null;
    }
    return parseAutoMemoryTopicDocument(
      doc.filePath,
      content,
      stats.mtimeMs,
      doc.relativePath,
      doc.scope,
    );
  } catch (error) {
    debugLogger.debug(
      `selected memory disappeared before prompt injection: ${doc.relativePath}`,
      error,
    );
    return null;
  }
}
