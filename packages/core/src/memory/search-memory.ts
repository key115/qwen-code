/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ProjectMemoryOwner } from './paths.js';
import {
  AUTO_MEMORY_SCOPES,
  AUTO_MEMORY_TREE_CATEGORIES,
  AUTO_MEMORY_UNCATEGORIZED,
  type AutoMemoryScope,
  type AutoMemoryTreeCategoryKey,
} from './types.js';
import {
  normalizeAutoMemoryKeyword,
  rereadAutoMemoryDocument,
  sanitizeAutoMemoryPromptField,
  scanAutoMemorySnapshot,
  type AutoMemoryScanSnapshot,
  type MemorySourceStatus,
  type ScannedAutoMemoryDocument,
} from './structured-scan.js';
import {
  buildAutoMemoryTree,
  toAutoMemoryRef,
  type AutoMemoryTreeLeaf,
} from './tree.js';

// 【補足】このファイルの役割: モデルが呼ぶ search_memory ツール（自動メモリ検索）の中核ロジック。
// 3 つのモードを持つ:
//   - fetch  : ref（`<scope>:<相対パス>` 形式のメモリ識別子）を指定して本文を読む（カーソルで続きを読める）
//   - search : キーワードでメモリを採点・選択し、ヒット箇所周辺の本文ウィンドウを返す
//   - explore: カテゴリ別の木構造（./tree.ts の buildAutoMemoryTree）を辿って一覧する
// 呼び出し元: packages/core/src/tools/search-memory.ts の SearchMemoryTool（executeSearchMemory と
// isRangeCovered を使う）。走査は ./structured-scan.ts の scanAutoMemorySnapshot。
// 本文の読み取りには「1 回の呼び出し」「1 ターン内の ref ごと」の文字数予算があり、既に会話履歴に入っている
// 本文は再送しない（bodyPresentVersions / bodyCoverage）ことでコンテキストウィンドウの浪費を防ぐ。

// 【補足】各種上限値（文字数はすべて JS 文字列の length 単位）:
//   - SEARCH_BODY_*      : search 結果 1 件あたりの本文ウィンドウ長と、ヒット位置の手前に含める文脈長
//   - SEARCH_DIVERSITY_* : 選択済みの結果がまだカバーしていないキーワードにヒットした候補へのボーナス（多様性確保）
//   - FETCH_BODY_WINDOW_CHARS : fetch 1 回で 1 ref から返す最大文字数
//   - FETCH_TOTAL_BODY_CHARS  : 1 ref について読める本文の先頭からの上限（これより後ろは読めない）兼、
//                               fetch 1 回の全 ref 合計の予算
//   - SEARCH_TOTAL_BODY_CHARS : search 1 回で返す本文の合計予算
// CURSOR_HMAC_KEY はプロセス起動ごとにランダム生成される鍵で、カーソルの改ざん検出に使う
// （再起動すると以前のカーソルは無効になる）。SEARCH_MATCH_WEIGHT は一致箇所ごとの得点。
const SEARCH_BODY_WINDOW_CHARS = 1_200;
const SEARCH_BODY_CONTEXT_BEFORE_CHARS = 300;
const SEARCH_DIVERSITY_BONUS_PER_KEYWORD = 2;
const SEARCH_DIVERSITY_BONUS_CAP = 4;
const FETCH_BODY_WINDOW_CHARS = 8_000;
const FETCH_TOTAL_BODY_CHARS = 20_000;
const SEARCH_TOTAL_BODY_CHARS = 6_000;
const READ_LIMIT_EXHAUSTED_MESSAGE =
  'The per-ref fetch budget is exhausted before the end of this memory. Use the returned content or report the bounded-read limit; do not fetch or search this same ref again to continue reading.';
const MAX_FETCH_REFS = 5;
const MAX_SEARCH_RESULTS = 5;
const MAX_EXPLORE_BRANCHES = 3;
const MAX_EXPLORE_LEAVES = 20;
const CURSOR_HMAC_KEY = randomBytes(32);
const SEARCH_MATCH_WEIGHT = {
  titleExact: 12,
  keywordExact: 10,
  titleContains: 8,
  keywordContains: 6,
  metadata: 4,
  body: 1,
} as const;

const SCOPE_ORDER: readonly AutoMemoryScope[] = AUTO_MEMORY_SCOPES;
const CATEGORY_KEYS = new Set<string>([
  ...AUTO_MEMORY_TREE_CATEGORIES,
  AUTO_MEMORY_UNCATEGORIZED,
]);
const SCOPE_KEYS = new Set<string>(AUTO_MEMORY_SCOPES);

// 【補足】ページング用カーソルの中身。memory はある ref の本文の読み取り位置（offset）、
// branch は explore で 1 カテゴリの葉一覧を何件目まで返したか。mtimeMs を含めることで、
// カーソル発行後にファイルが変更されたら検出できる（parseMemoryCursor 参照）。
// `|` はユニオン型、`&` は交差型（両方のプロパティを持つ型）。kind プロパティで種類を判別する
// 「判別可能なユニオン（discriminated union）」で、Java の sealed interface + instanceof に近い。
type MemoryCursor = {
  kind: 'memory';
  ref: string;
  mtimeMs: number;
  offset: number;
};

type BranchCursor = {
  kind: 'branch';
  category: AutoMemoryTreeCategoryKey;
  scopes: AutoMemoryScope[];
  offset: number;
};

type SearchMemoryCursor = MemoryCursor | BranchCursor;

type SignedSearchMemoryCursor = SearchMemoryCursor & {
  mac: string;
};

// 【補足】ツール引数の型。mode の値で他のプロパティの形が決まる（判別可能なユニオン）。
export type SearchMemoryToolParams =
  | { mode: 'fetch'; refs: string[]; cursor?: string }
  | {
      mode: 'search';
      keywords: string[];
      scopes?: AutoMemoryScope[];
      categories?: AutoMemoryTreeCategoryKey[];
      limit?: number;
    }
  | {
      mode: 'explore';
      scopes?: AutoMemoryScope[];
      branches?: Array<{
        category: AutoMemoryTreeCategoryKey;
        cursor?: string;
      }>;
      limitPerBranch?: number;
    };

// 【補足】本文 1 件分の返却値。version は読み取り時の mtime。alreadyAvailable は「この版の該当範囲は
// 既に会話履歴にあるので本文を省略した」ことを示す。range は返した本文の [start, end) と全長、
// continuation は続きを読むためにそのまま使える fetch 引数。readLimit* は ref ごとの読み取り予算切れの通知。
interface MemoryBodyResult {
  ref: string;
  version: number;
  content?: string;
  alreadyAvailable?: true;
  truncated?: boolean;
  range?: {
    start: number;
    end: number;
    total: number;
  };
  previousCursor?: string;
  nextCursor?: string;
  continuation?: {
    mode: 'fetch';
    refs: [string];
    cursor: string;
  };
  readLimitExhausted?: boolean;
  readLimitMessage?: string;
}

interface MemorySearchResult extends MemoryBodyResult {
  title: string;
  matches: MemorySearchMatch[];
}

interface MemorySearchMatch {
  keyword: string;
  source: 'title' | 'keyword' | 'description' | 'usage_scenario' | 'body';
  kind: 'exact' | 'contains';
}

export type SearchMemoryToolResult =
  | {
      mode: 'fetch';
      sourceStatus: MemorySourceStatus;
      results: MemoryBodyResult[];
      warnings?: string[];
      missingRefs?: string[];
    }
  | {
      mode: 'search';
      sourceStatus: MemorySourceStatus;
      results: MemorySearchResult[];
      warnings?: string[];
    }
  | {
      mode: 'explore';
      sourceStatus: MemorySourceStatus;
      router?: Array<{
        category: AutoMemoryTreeCategoryKey;
        total: number;
        keywords: string[];
        hiddenKeywordCount: number;
      }>;
      branches: Array<{
        category: AutoMemoryTreeCategoryKey;
        total: number;
        leaves: AutoMemoryTreeLeaf[];
        nextCursor?: string;
      }>;
    };

// 【補足】executeSearchMemory の実行オプション。
//   - bodyPresentVersions: ref → 会話履歴に「全文」が入っている版（mtime）。該当すれば本文を再送しない
//   - bodyCoverage       : ref → 履歴に入っている本文範囲。部分的に読んだ範囲の再送を避ける
//   - exhaustedBodyRefs  : このターンで読み取り予算を使い切った ref
//   これら 3 つは関数内で直接更新される（呼び出し元の SearchMemoryTool は複製を渡し、後で差分を反映する）。
//   - snapshot  : 走査済みスナップショット（指定時はディスク走査を省略）
//   - onComplete: 計測用コールバック（SearchMemoryTool はテレメトリ MemorySearchEvent の記録に使う）
export interface ExecuteSearchMemoryOptions {
  projectRoot: string;
  projectMemoryOwner?: ProjectMemoryOwner;
  abortSignal?: AbortSignal;
  teamMemoryEnabled?: boolean;
  trustedProject?: boolean;
  bodyPresentVersions?: Map<string, number>;
  bodyCoverage?: Map<string, MemoryBodyCoverage>;
  exhaustedBodyRefs?: Set<string>;
  snapshot?: AutoMemoryScanSnapshot;
  onComplete?: (observation: {
    mode: SearchMemoryToolParams['mode'];
    docsScanned: number;
    resultsReturned: number;
    durationMs: number;
  }) => void;
}

// 【補足】ある ref の、ある版（version = mtime）について会話履歴に入っている本文範囲の集合。
export interface MemoryBodyCoverage {
  version: number;
  total: number;
  ranges: Array<{ start: number; end: number }>;
}

// 【補足】検索用の正規化: キーワード用 sanitize（NFKC・制御文字除去・空白畳み込み）＋ 英語ロケールで小文字化。
function normalizeSearchText(value: string): string {
  return normalizeAutoMemoryKeyword(value).toLocaleLowerCase('en-US');
}

// 【補足】正規化後の文字列での位置（offset）を、正規化前の元文字列の位置に変換する。
// 正規化で文字数が変わる（空白の畳み込み、NFKC など）ため単純対応しない。
// 「元文字列の先頭 i 文字を正規化した長さ」が i について単調増加することを利用し、二分探索で
// 正規化後の長さが normalizedOffset 以上になる最小の i を求める。
function normalizedOffsetToSourceOffset(
  source: string,
  normalizedOffset: number,
): number {
  if (normalizedOffset <= 0) return 0;

  let low = 0;
  let high = source.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (
      normalizeSearchText(source.slice(0, middle)).length < normalizedOffset
    ) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  // The lower bound overshoots the target character by one source index
  // whenever normalization skips the target value — e.g. at a word boundary,
  // where trimming makes |norm(prefix)| jump from `target - 1` straight to
  // `target + 1`. A single source character can only add normalized
  // characters at its own position, so one step back always lands on the
  // character that produced the target normalized offset.
  //
  // 日本語
  // 正規化が目標値を飛ばす場合（例: 単語境界で、trim によって |norm(prefix)| が `target - 1` から
  // いきなり `target + 1` に跳ぶ場合）、下限は目標の文字を元文字列で 1 つ行き過ぎる。元文字列の 1 文字は
  // 自分の位置にしか正規化後の文字を追加できないので、1 つ戻せば必ず目標の正規化後オフセットを
  // 生んだ文字に着地する。
  if (normalizeSearchText(source.slice(0, low)).length > normalizedOffset) {
    low = Math.max(0, low - 1);
  }
  return low;
}

// 【補足】文書の ref（`<scope>:<URL エンコードした相対パス>`）。./tree.ts の toAutoMemoryRef に委譲。
function memoryRef(doc: ScannedAutoMemoryDocument): string {
  return toAutoMemoryRef(doc);
}

// 【補足】カーソルを「JSON + HMAC 署名」にして base64url 文字列化する。モデルはこの文字列を
// 次の呼び出しにそのまま渡すだけで、中身を書き換えると decodeCursor で拒否される。
function encodeCursor(cursor: SearchMemoryCursor): string {
  return Buffer.from(
    JSON.stringify({
      ...cursor,
      mac: signCursor(cursor),
    }),
    'utf-8',
  ).toString('base64url');
}

// 【補足】カーソル文字列を検証付きで復元する。
//   1. base64url → JSON を解析し、mac を分離（`mac: _mac` は分割代入で取り除くための別名。`_` は未使用の慣例）
//   2. 署名が一致しなければ拒否（改ざん・別プロセスで発行されたカーソル）
//   3. kind ごとに各フィールドの型・値域を検査
// どの失敗も同じ 'Invalid cursor.' エラーにまとめる（失敗理由を外部に漏らさない）。
function decodeCursor(cursor: string): SearchMemoryCursor {
  try {
    const signed = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf-8'),
    ) as SignedSearchMemoryCursor;
    const { mac: _mac, ...parsed } = signed;
    if (
      typeof signed.mac !== 'string' ||
      !hasValidCursorMac(parsed as SearchMemoryCursor, signed.mac)
    ) {
      throw new Error('Invalid cursor.');
    }
    if (
      (parsed.kind === 'memory' &&
        typeof parsed.ref === 'string' &&
        typeof parsed.mtimeMs === 'number' &&
        Number.isInteger(parsed.offset) &&
        parsed.offset >= 0) ||
      (parsed.kind === 'branch' &&
        typeof parsed.category === 'string' &&
        CATEGORY_KEYS.has(parsed.category) &&
        Array.isArray(parsed.scopes) &&
        parsed.scopes.every((scope) => SCOPE_KEYS.has(scope)) &&
        Number.isInteger(parsed.offset) &&
        parsed.offset >= 0)
    ) {
      return parsed;
    }
  } catch {
    // Fall through to the shared validation error below.
    // （下の共通の検証エラーへそのまま進む。）
  }
  throw new Error('Invalid cursor.');
}

// 【補足】HMAC-SHA256 で署名する。hasValidCursorMac は timingSafeEqual（比較時間が一致位置に依存しない
// 定数時間比較）で照合し、タイミング攻撃による署名の推測を防ぐ。長さが違う場合は先に false を返す
// （timingSafeEqual は長さが異なると例外を投げるため）。
function signCursor(cursor: SearchMemoryCursor): string {
  return createHmac('sha256', CURSOR_HMAC_KEY)
    .update(JSON.stringify(cursor))
    .digest('base64url');
}

function hasValidCursorMac(cursor: SearchMemoryCursor, mac: string): boolean {
  const expected = Buffer.from(signCursor(cursor), 'utf8');
  const actual = Buffer.from(mac, 'utf8');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

// 【補足】fetch 用カーソルを解釈する。別の ref 用のカーソルや、発行後にファイルが変更された
// （mtime が違う）カーソルはエラーにする。カーソル無しなら先頭（offset 0）から。
function parseMemoryCursor(
  cursor: string | undefined,
  ref: string,
  mtimeMs: number,
): { offset: number } {
  if (!cursor) return { offset: 0 };
  const parsed = decodeCursor(cursor);
  if (parsed.kind !== 'memory' || parsed.ref !== ref) {
    throw new Error('Invalid cursor.');
  }
  if (parsed.mtimeMs !== mtimeMs) {
    throw new Error('Memory changed since cursor was issued.');
  }
  return { offset: parsed.offset };
}

// 【補足】explore 用カーソルを解釈する。カテゴリと検索スコープの組（'\0' 区切りで比較）が
// 発行時と一致しなければエラー。戻り値は葉一覧の開始位置。
function parseBranchCursor(
  cursor: string | undefined,
  category: AutoMemoryTreeCategoryKey,
  scopes: readonly AutoMemoryScope[],
): number {
  if (!cursor) return 0;
  const parsed = decodeCursor(cursor);
  if (
    parsed.kind !== 'branch' ||
    parsed.category !== category ||
    parsed.scopes.join('\0') !== scopes.join('\0')
  ) {
    throw new Error('Invalid cursor.');
  }
  return parsed.offset;
}

function makeMemoryCursor(
  ref: string,
  mtimeMs: number,
  offset: number | undefined,
): string | undefined {
  return offset === undefined
    ? undefined
    : encodeCursor({ kind: 'memory', ref, mtimeMs, offset });
}

function makeBranchCursor(
  category: AutoMemoryTreeCategoryKey,
  scopes: readonly AutoMemoryScope[],
  offset: number | undefined,
): string | undefined {
  return offset === undefined
    ? undefined
    : encodeCursor({ kind: 'branch', category, scopes: [...scopes], offset });
}

// 【補足】本文から返す範囲（ウィンドウ）を切り出す。
//   - 読める範囲は先頭 maxTotalChars 文字まで（readableTotal）。それより後ろは返さない
//   - 開始位置はカーソルがあればその offset、無ければ preferredOffset（search ではヒット位置）
//   - 終了位置は開始 + maxChars（readableTotal で頭打ち）
//   - 続きがあれば nextCursor と、そのまま再呼び出しに使える continuation を付ける
//   - truncated は「本文全体（total）の末尾まで返していない」ことを示す
// 戻り値の型 Omit<T, K> は T から K のプロパティを除いた型（ref 等は呼び出し側で付ける）。
function bodyWindow(
  body: string,
  ref: string,
  mtimeMs: number,
  cursor: string | undefined,
  preferredOffset = 0,
  maxChars = FETCH_BODY_WINDOW_CHARS,
  maxTotalChars = FETCH_TOTAL_BODY_CHARS,
): Omit<MemoryBodyResult, 'ref' | 'version' | 'alreadyAvailable'> {
  const total = body.length;
  const readableTotal = Math.min(total, maxTotalChars);
  const parsedCursor = cursor
    ? parseMemoryCursor(cursor, ref, mtimeMs)
    : { offset: preferredOffset };
  const requestedOffset = parsedCursor.offset;
  const start = Math.max(0, Math.min(requestedOffset, readableTotal));
  const end = Math.min(readableTotal, start + maxChars);
  const nextCursor =
    end < readableTotal ? makeMemoryCursor(ref, mtimeMs, end) : undefined;
  return {
    content: body.slice(start, end),
    truncated: end < total,
    range: { start, end, total },
    previousCursor:
      start > 0
        ? makeMemoryCursor(ref, mtimeMs, Math.max(0, start - maxChars))
        : undefined,
    nextCursor,
    ...(nextCursor
      ? {
          continuation: {
            mode: 'fetch' as const,
            refs: [ref] as [string],
            cursor: nextCursor,
          },
        }
      : {}),
  };
}

// 【補足】`asserts scope is X` はアサーション関数の型注釈。正常に戻れば、以降 TypeScript は
// その変数を X 型として扱う（不正なら throw）。Java にはない、検査と型の絞り込みを兼ねる仕組み。
function validateScope(scope: string): asserts scope is AutoMemoryScope {
  if (!SCOPE_KEYS.has(scope)) {
    throw new Error(`Invalid memory scope: ${scope}`);
  }
}

function validateCategory(
  category: string,
): asserts category is AutoMemoryTreeCategoryKey {
  if (!CATEGORY_KEYS.has(category)) {
    throw new Error(`Invalid memory category: ${category}`);
  }
}

// 【補足】検索キーワードとして有効かを判定し、正規化後の文字列を返す（無効なら null）。
// 短すぎる語は大量にヒットしてノイズになるため、「CJK（漢字・ひらがな・カタカナ・ハングル）が 2 文字以上」
// または「文字・数字が 3 文字以上」を要求する（日本語の 2 文字語は許し、英語の 2 文字語は弾く）。
function normalizeValidSearchKeyword(keyword: string): string | null {
  const normalized = normalizeSearchText(keyword);
  const cjkCount = [...normalized].filter((char) =>
    /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(
      char,
    ),
  ).length;
  const letterOrNumberCount = (normalized.match(/[\p{L}\p{N}]/gu) ?? []).length;
  if (cjkCount < 2 && letterOrNumberCount < 3) {
    return null;
  }
  return normalized;
}

// 【補足】キーワード群を正規化・重複排除し、最大 5 件に絞る。無効・超過分は warnings でモデルに伝える。
// 有効なキーワードが 1 つも無ければエラー。
function normalizeSearchKeywords(keywords: readonly string[]): {
  keywords: string[];
  warnings: string[];
} {
  const normalized: string[] = [];
  const seen = new Set<string>();
  const ignored: string[] = [];
  for (const keyword of keywords) {
    if (normalized.length >= 5) {
      ignored.push(keyword);
      continue;
    }
    const valid = normalizeValidSearchKeyword(keyword);
    if (!valid) {
      ignored.push(keyword);
      continue;
    }
    if (!seen.has(valid)) {
      seen.add(valid);
      normalized.push(valid);
    }
  }
  if (normalized.length === 0) {
    throw new Error('search requires at least one valid keyword.');
  }
  return {
    keywords: normalized,
    warnings:
      ignored.length > 0
        ? [`Ignored invalid or excess search keywords: ${ignored.join(', ')}`]
        : [],
  };
}

// 【補足】検索対象のメモリ文書スナップショットを得る。
//   - options.snapshot があれば再走査せず、要求スコープで絞り込んだ部分を返す（sourceStatus も絞り込む）
//   - 無ければ scanAutoMemorySnapshot で走査する。スコープ未指定時は、チームメモリ有効かつ
//     信頼済みプロジェクトなら全スコープ（project / user / team）、それ以外は既定（project と user）
async function getSnapshot(
  options: ExecuteSearchMemoryOptions,
  scopes?: readonly AutoMemoryScope[],
): Promise<AutoMemoryScanSnapshot> {
  if (options.snapshot) {
    if (scopes === undefined) return options.snapshot;
    const requested = [...new Set(scopes)];
    const requestedSet = new Set(requested);
    const sourceStatus = options.snapshot.sourceStatus;
    return {
      docs: options.snapshot.docs.filter((doc) => requestedSet.has(doc.scope)),
      sourceStatus: {
        requestedScopes: requested,
        searchedScopes: sourceStatus.searchedScopes.filter((scope) =>
          requestedSet.has(scope),
        ),
        unavailableScopes: sourceStatus.unavailableScopes.filter((item) =>
          requestedSet.has(item.scope),
        ),
        complete: sourceStatus.incompleteScopes.every(
          (item) => !requestedSet.has(item.scope),
        ),
        incompleteScopes: sourceStatus.incompleteScopes.filter((item) =>
          requestedSet.has(item.scope),
        ),
      },
    };
  }
  return scanAutoMemorySnapshot(options.projectRoot, {
    scopes:
      scopes ??
      (options.teamMemoryEnabled && options.trustedProject
        ? SCOPE_ORDER
        : undefined),
    teamMemoryEnabled: options.teamMemoryEnabled,
    trustedProject: options.trustedProject,
    projectMemoryOwner: options.projectMemoryOwner,
    // Recall scans the corpus uncapped, so every ref the model can see in a
    // tree or search result must resolve here. The file cap slices results
    // after the full read, so dropping it adds no I/O — it only stops
    // excluding the oldest memories from fetch/search/explore.
    // （想起（recall）はコーパス全体を件数上限なしで走査するので、モデルが木構造や検索結果で見られる
    // ref はすべてここで解決できなければならない。件数上限は全件を読んだ後で結果を切り詰めるだけなので、
    // 外しても I/O は増えない。fetch/search/explore から最も古いメモリが除外されなくなるだけである。）
    uncapped: true,
  });
}

// 【補足】スコープの並び順（project → user → team）。同点の検索結果の並べ替えに使う。
function scopeIndex(scope: AutoMemoryScope): number {
  const index = SCOPE_ORDER.indexOf(scope);
  return index === -1 ? SCOPE_ORDER.length : index;
}

// 【補足】文字列 a が文字列 b の中に「単語として」現れるか（前後が文字・数字でない）を判定する。
// a は正規表現の特殊文字をエスケープしてから埋め込む。`u` フラグで \p{L}（文字）/\p{N}（数字）の
// Unicode プロパティを使えるようにしている。scoreSearchDoc では保存済みキーワードが検索語に含まれるかに使う。
function exactOrContains(a: string, b: string): boolean {
  const escaped = a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`,
    'u',
  ).test(b);
}

// 【補足】文書 1 件の採点結果。total が主スコア、coverage* は検索キーワードのうち何件・何割にヒットしたか、
// titleExact〜body は一致箇所の種類ごとのヒット数（同点時の比較に使う）。
interface SearchScore {
  total: number;
  coverageCount: number;
  coverageRatio: number;
  rarityBonus: number;
  matchedKeywords: string[];
  matches: MemorySearchMatch[];
  titleExact: number;
  keywordExact: number;
  titleContains: number;
  keywordContains: number;
  metadata: number;
  body: number;
}

function metadataMatchCount(score: SearchScore): number {
  return score.matches.filter((match) => match.source !== 'body').length;
}

// 【補足】本文以外（メタデータ）で十分にヒットしたか。タイトル/キーワードの完全一致が 1 つでもあれば合格、
// そうでなければメタデータでのヒットが min(2, キーワード数) 件以上必要。
function isQualifiedMetadataMatch(
  score: SearchScore,
  keywordCount: number,
): boolean {
  if (score.titleExact > 0 || score.keywordExact > 0) return true;
  return metadataMatchCount(score) >= Math.min(2, keywordCount);
}

// 【補足】文書 1 件を検索キーワード群で採点する。ヒットが無ければ null。
// キーワードごとに、タイトル完全一致 > キーワード完全一致 > タイトル部分一致 > キーワード部分一致 >
// 説明/利用シナリオ部分一致 > 本文部分一致 のうち「最も重い 1 つ」だけを得点に加える（二重加点しない）。
// さらに、空白を含む語（フレーズ）と識別子らしい語（isExactIdentifier）には +2 する。
// 本文は先頭 FETCH_TOTAL_BODY_CHARS 文字だけを見る（fetch で読めない部分にヒットしても意味がないため）。
function scoreSearchDoc(
  doc: ScannedAutoMemoryDocument,
  keywords: readonly string[],
): SearchScore | null {
  const title = normalizeSearchText(doc.title);
  const storedKeywords = doc.keywords.map(normalizeSearchText);
  const description = normalizeSearchText(doc.description);
  const usageScenarios = doc.usageScenarios.map(normalizeSearchText);
  const body = normalizeSearchText(doc.body.slice(0, FETCH_TOTAL_BODY_CHARS));
  const score: SearchScore = {
    total: 0,
    coverageCount: 0,
    coverageRatio: 0,
    rarityBonus: 0,
    matchedKeywords: [],
    matches: [],
    titleExact: 0,
    keywordExact: 0,
    titleContains: 0,
    keywordContains: 0,
    metadata: 0,
    body: 0,
  };
  const bodyHits = new Set<string>();

  for (const keyword of keywords) {
    let bestMatch: { weight: number; match: MemorySearchMatch } | undefined;
    const consider = (
      weight: number,
      source: MemorySearchMatch['source'],
      kind: MemorySearchMatch['kind'],
    ) => {
      if (!bestMatch || weight > bestMatch.weight) {
        bestMatch = { weight, match: { keyword, source, kind } };
      }
    };
    if (title === keyword) {
      score.titleExact += 1;
      consider(SEARCH_MATCH_WEIGHT.titleExact, 'title', 'exact');
    }
    if (storedKeywords.some((stored) => stored === keyword)) {
      score.keywordExact += 1;
      consider(SEARCH_MATCH_WEIGHT.keywordExact, 'keyword', 'exact');
    }
    if (title.includes(keyword)) {
      score.titleContains += 1;
      consider(SEARCH_MATCH_WEIGHT.titleContains, 'title', 'contains');
    }
    if (storedKeywords.some((stored) => exactOrContains(stored, keyword))) {
      score.keywordContains += 1;
      consider(SEARCH_MATCH_WEIGHT.keywordContains, 'keyword', 'contains');
    }
    if (description.includes(keyword)) {
      score.metadata += 1;
      consider(SEARCH_MATCH_WEIGHT.metadata, 'description', 'contains');
    } else if (usageScenarios.some((item) => item.includes(keyword))) {
      score.metadata += 1;
      consider(SEARCH_MATCH_WEIGHT.metadata, 'usage_scenario', 'contains');
    }
    if (body.includes(keyword)) {
      bodyHits.add(keyword);
      consider(SEARCH_MATCH_WEIGHT.body, 'body', 'contains');
    }
    if (bestMatch) {
      score.total += bestMatch.weight;
      if (keyword.includes(' ')) score.total += 2;
      if (isExactIdentifier(keyword)) score.total += 2;
      score.matchedKeywords.push(keyword);
      score.matches.push(bestMatch.match);
    }
  }

  score.body = bodyHits.size;
  score.coverageCount = score.matchedKeywords.length;
  score.coverageRatio = score.coverageCount / keywords.length;
  if (score.total === 0) return null;
  return score;
}

// 【補足】識別子らしい語か（記号 . _ : / # ( ) [ ] { } - または数字を含み、空白を含まない）。
// 例: `foo.bar`、`issue-123`。こうした語の一致は偶然ではない可能性が高いので加点する。
function isExactIdentifier(keyword: string): boolean {
  return /[._:/#()[\]{}-]|\d/.test(keyword) && !keyword.includes(' ');
}

// 【補足】希少性ボーナス（IDF に近い考え方）。各キーワードがヒットした文書数を数え、2 文書以下にしか
// ヒットしない「珍しい」キーワードの数をボーナスとして total に加える（最大 +2）。破壊的に score を更新する。
function applyRarityBonus(
  candidates: Array<{ doc: ScannedAutoMemoryDocument; score: SearchScore }>,
): void {
  const documentFrequency = new Map<string, number>();
  for (const { score } of candidates) {
    for (const keyword of score.matchedKeywords) {
      documentFrequency.set(keyword, (documentFrequency.get(keyword) ?? 0) + 1);
    }
  }
  for (const { score } of candidates) {
    score.rarityBonus = score.matchedKeywords.filter(
      (keyword) => (documentFrequency.get(keyword) ?? 0) <= 2,
    ).length;
    score.total += Math.min(2, score.rarityBonus);
  }
}

// 【補足】検索結果の並べ替え用比較関数。total → カバー率 → カバー数 → 一致種別ごとのヒット数 →
// スコープ順 → 相対パス の順で比較する（`||` で前の比較が 0 のときだけ次を使う）。
function compareSearchResult(
  a: { doc: ScannedAutoMemoryDocument; score: SearchScore },
  b: { doc: ScannedAutoMemoryDocument; score: SearchScore },
): number {
  return (
    b.score.total - a.score.total ||
    b.score.coverageRatio - a.score.coverageRatio ||
    b.score.coverageCount - a.score.coverageCount ||
    b.score.titleExact - a.score.titleExact ||
    b.score.keywordExact - a.score.keywordExact ||
    b.score.titleContains - a.score.titleContains ||
    b.score.keywordContains - a.score.keywordContains ||
    b.score.metadata - a.score.metadata ||
    b.score.body - a.score.body ||
    scopeIndex(a.doc.scope) - scopeIndex(b.doc.scope) ||
    a.doc.relativePath.localeCompare(b.doc.relativePath)
  );
}

// 【補足】貪欲法（greedy）で上位 limit 件を選ぶ。毎回「total + まだ選ばれた文書がカバーしていない
// キーワード数に応じた多様性ボーナス」が最大の候補を取り出す。同じキーワードばかりにヒットする文書が
// 上位を占めるのを防ぎ、検索語全体をなるべく網羅する結果にする。
function selectSearchResults(
  candidates: Array<{ doc: ScannedAutoMemoryDocument; score: SearchScore }>,
  limit: number,
): Array<{ doc: ScannedAutoMemoryDocument; score: SearchScore }> {
  const remaining = [...candidates].sort(compareSearchResult);
  const selected: Array<{
    doc: ScannedAutoMemoryDocument;
    score: SearchScore;
  }> = [];
  const coveredKeywords = new Set<string>();

  while (selected.length < limit && remaining.length > 0) {
    let bestIndex = 0;
    let bestUtility = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < remaining.length; index += 1) {
      const candidate = remaining[index]!;
      const uncovered = candidate.score.matchedKeywords.filter(
        (keyword) => !coveredKeywords.has(keyword),
      ).length;
      const diversityBonus = Math.min(
        SEARCH_DIVERSITY_BONUS_CAP,
        uncovered * SEARCH_DIVERSITY_BONUS_PER_KEYWORD,
      );
      const utility = candidate.score.total + diversityBonus;
      if (utility > bestUtility) {
        bestIndex = index;
        bestUtility = utility;
      }
    }

    const [best] = remaining.splice(bestIndex, 1);
    if (!best) break;
    selected.push(best);
    for (const keyword of best.score.matchedKeywords) {
      coveredKeywords.add(keyword);
    }
  }

  return selected;
}

// 【補足】search 結果で返す本文ウィンドウ（長さ SEARCH_BODY_WINDOW_CHARS）の開始位置を選ぶ。
//   1. 正規化した本文で各キーワードの出現位置をすべて集め、各出現の 300 文字手前をウィンドウ開始候補にする
//   2. 各候補について、ウィンドウ内に見えるキーワードを二分探索で判定し、
//      「識別子らしい語の数 → 見えるキーワード数 → 最長キーワード長 → 一致文字数合計」の辞書式順序で最良を選ぶ
//   3. 正規化後の位置を元文字列の位置に戻して返す（normalizedOffsetToSourceOffset）
// ヒットが無ければ先頭から。
function selectBodyWindowOffset(
  body: string,
  keywords: readonly string[],
): { offset: number; maxChars: number } {
  const searchableBody = body.slice(0, FETCH_TOTAL_BODY_CHARS);
  const normalizedBody = normalizeSearchText(searchableBody);
  const hitsByKeyword = new Map<string, number[]>();
  const starts = new Set<number>();
  for (const keyword of keywords) {
    const hits: number[] = [];
    let from = 0;
    while (from < normalizedBody.length) {
      const index = normalizedBody.indexOf(keyword, from);
      if (index < 0) break;
      hits.push(index);
      starts.add(Math.max(0, index - SEARCH_BODY_CONTEXT_BEFORE_CHARS));
      from = index + Math.max(1, keyword.length);
    }
    if (hits.length > 0) hitsByKeyword.set(keyword, hits);
  }
  if (hitsByKeyword.size === 0) {
    return { offset: 0, maxChars: SEARCH_BODY_WINDOW_CHARS };
  }
  let bestStart = 0;
  let best:
    | {
        identifiers: number;
        coverage: number;
        longestPhrase: number;
        matchedChars: number;
      }
    | undefined;
  for (const start of starts) {
    const end = start + SEARCH_BODY_WINDOW_CHARS;
    const visibleKeywords = new Set<string>();
    for (const [keyword, hits] of hitsByKeyword) {
      const firstPossible = start - keyword.length + 1;
      let low = 0;
      let high = hits.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (hits[middle]! < firstPossible) low = middle + 1;
        else high = middle;
      }
      if (hits[low] !== undefined && hits[low]! < end) {
        visibleKeywords.add(keyword);
      }
    }
    const score = {
      identifiers: [...visibleKeywords].filter(isExactIdentifier).length,
      coverage: visibleKeywords.size,
      longestPhrase: Math.max(
        0,
        ...[...visibleKeywords].map((item) => item.length),
      ),
      matchedChars: [...visibleKeywords].reduce(
        (total, item) => total + item.length,
        0,
      ),
    };
    if (
      !best ||
      score.identifiers > best.identifiers ||
      (score.identifiers === best.identifiers &&
        (score.coverage > best.coverage ||
          (score.coverage === best.coverage &&
            (score.longestPhrase > best.longestPhrase ||
              (score.longestPhrase === best.longestPhrase &&
                score.matchedChars > best.matchedChars)))))
    ) {
      best = score;
      bestStart = start;
    }
  }
  const offset = normalizedOffsetToSourceOffset(searchableBody, bestStart);
  const normalizedEnd = Math.min(
    bestStart + SEARCH_BODY_WINDOW_CHARS,
    normalizedBody.length,
  );
  const end = normalizedOffsetToSourceOffset(searchableBody, normalizedEnd);
  return { offset, maxChars: end - offset };
}

// 【補足】文書 1 件の本文結果を作る（fetch / search 共通）。
//   1. rereadAutoMemoryDocument でディスクから読み直す（消えた・変更中なら null）
//   2. この版の全文が既に履歴にあれば本文を省略（alreadyAvailable）
//   3. 返すウィンドウの範囲が、既に履歴にある範囲（bodyCoverage）で完全に覆われていれば本文を省略
//   4. そうでなければ本文を返し、bodyCoverage に範囲を追加。本文が読み取り上限より長く、かつ
//      読んだ区間の和集合の長さが上限に達したら exhaustedBodyRefs に登録し、先頭から全文がつながって覆われたら bodyPresentVersions に登録
// 引数の Map/Set はここで直接更新される（副作用あり）。
async function readContentResult(
  doc: ScannedAutoMemoryDocument,
  owner: ProjectMemoryOwner | undefined,
  bodyPresentVersions: Map<string, number>,
  bodyCoverage: Map<string, MemoryBodyCoverage>,
  exhaustedBodyRefs: Set<string>,
  cursor?: string,
  preferredOffset = 0,
  maxChars = FETCH_BODY_WINDOW_CHARS,
  maxTotalChars = FETCH_TOTAL_BODY_CHARS,
): Promise<(MemoryBodyResult & { title: string }) | null> {
  const freshDoc = await rereadAutoMemoryDocument(doc, owner);
  if (!freshDoc) return null;
  const ref = memoryRef(freshDoc);
  if (bodyPresentVersions.get(ref) === freshDoc.mtimeMs) {
    return {
      ref,
      version: freshDoc.mtimeMs,
      title: sanitizeAutoMemoryPromptField(freshDoc.title, 256),
      alreadyAvailable: true,
    };
  }
  const window = bodyWindow(
    freshDoc.body,
    ref,
    freshDoc.mtimeMs,
    cursor,
    preferredOffset,
    maxChars,
    maxTotalChars,
  );
  const previousCoverage = bodyCoverage.get(ref);
  if (
    window.range &&
    previousCoverage?.version === freshDoc.mtimeMs &&
    previousCoverage.total === window.range.total &&
    isRangeCovered(previousCoverage.ranges, window.range)
  ) {
    return {
      ref,
      version: freshDoc.mtimeMs,
      title: sanitizeAutoMemoryPromptField(freshDoc.title, 256),
      alreadyAvailable: true,
      truncated: window.truncated,
      range: window.range,
      previousCursor: window.previousCursor,
      nextCursor: window.nextCursor,
      continuation: window.continuation,
      ...(exhaustedBodyRefs.has(ref)
        ? {
            readLimitExhausted: true,
            readLimitMessage: READ_LIMIT_EXHAUSTED_MESSAGE,
          }
        : {}),
    };
  }
  let readLimitExhausted = false;
  if (window.content && window.range) {
    const previous = bodyCoverage.get(ref);
    const coverage =
      previous?.version === freshDoc.mtimeMs &&
      previous.total === window.range.total
        ? previous
        : {
            version: freshDoc.mtimeMs,
            total: window.range.total,
            ranges: [],
          };
    coverage.ranges.push({
      start: window.range.start,
      end: window.range.end,
    });
    coverage.ranges.sort((a, b) => a.start - b.start);
    bodyCoverage.set(ref, coverage);
    let coveredChars = 0;
    let coveredEnd = 0;
    for (const range of coverage.ranges) {
      if (range.end <= coveredEnd) continue;
      coveredChars += range.end - Math.max(range.start, coveredEnd);
      coveredEnd = range.end;
    }
    readLimitExhausted =
      freshDoc.body.length > maxTotalChars && coveredChars >= maxTotalChars;
    if (readLimitExhausted) exhaustedBodyRefs.add(ref);
    let coveredUntil = 0;
    for (const range of coverage.ranges) {
      if (range.start > coveredUntil) break;
      coveredUntil = Math.max(coveredUntil, range.end);
    }
    if (coveredUntil >= coverage.total) {
      bodyPresentVersions.set(ref, freshDoc.mtimeMs);
    }
  }
  return {
    ref,
    version: freshDoc.mtimeMs,
    title: sanitizeAutoMemoryPromptField(freshDoc.title, 256),
    ...window,
    ...(readLimitExhausted
      ? {
          readLimitExhausted: true,
          readLimitMessage: READ_LIMIT_EXHAUSTED_MESSAGE,
        }
      : {}),
  };
}

// 【補足】target 範囲が ranges（start 昇順にソート済み前提）の和集合で隙間なく覆われているかを判定する。
// SearchMemoryTool（tools/search-memory.ts）からも、履歴との突き合わせに使われる。
export function isRangeCovered(
  ranges: ReadonlyArray<{ start: number; end: number }>,
  target: { start: number; end: number },
): boolean {
  let coveredUntil = target.start;
  for (const range of ranges) {
    if (range.end <= coveredUntil) continue;
    if (range.start > coveredUntil) return false;
    coveredUntil = Math.max(coveredUntil, range.end);
    if (coveredUntil >= target.end) return true;
  }
  return false;
}

// 【補足】存在しない ref が指定されたとき、末尾が一致する ref がちょうど 1 つあればそれを候補として提案する
// （例: モデルがスコープ接頭辞を省いた場合）。
function suggestMemoryRef(
  missingRef: string,
  availableRefs: readonly string[],
): string | undefined {
  const matches = availableRefs.filter(
    (candidate) =>
      candidate.endsWith(`:${missingRef}`) ||
      candidate.endsWith(`/${missingRef}`),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

// 【補足】ref 群の接頭辞（`project:` など）から、走査すべきスコープの一覧（重複なし）を取り出す。
function scopesFromRefs(refs: readonly string[]): AutoMemoryScope[] {
  const scopes: AutoMemoryScope[] = [];
  const seen = new Set<AutoMemoryScope>();
  for (const ref of refs) {
    const [scope] = ref.split(':', 1);
    if (!scope || !SCOPE_KEYS.has(scope)) continue;
    if (!seen.has(scope as AutoMemoryScope)) {
      seen.add(scope as AutoMemoryScope);
      scopes.push(scope as AutoMemoryScope);
    }
  }
  return scopes;
}

/**
 * 【補足】search_memory ツールのエントリポイント。params.mode に応じて fetch / search / explore を実行する。
 * 共通: 各段階で abortSignal.throwIfAborted() により中断（ユーザーのキャンセル等）を確認し、
 * 終了時に complete() 経由で onComplete（計測）を呼んでから結果を返す。
 *   - fetch  : 1〜5 個の ref の本文を読む。未知の ref は missingRefs と警告（候補の提案付き）。
 *              全 ref 合計で FETCH_TOTAL_BODY_CHARS 文字の予算を超えたら残りはスキップ
 *   - search : キーワードを正規化 → 全文書を採点 → 希少性ボーナス → メタデータで十分ヒットした候補を優先
 *              （無ければ本文で min(2, キーワード数) 件以上ヒットしたもの）→ 多様性を考慮して選択 →
 *              各結果のヒット箇所周辺の本文を合計 SEARCH_TOTAL_BODY_CHARS 文字まで返す。
 *              このターンで読み取り予算を使い切った ref は検索対象から外す
 *   - explore: branches 未指定ならカテゴリ一覧（router: 件数と代表キーワード）だけを返し、
 *              指定時は最大 3 カテゴリの葉（メモリ一覧）をカーソル付きで最大 20 件ずつ返す
 * `<T extends SearchMemoryToolResult>` はジェネリクスの型制約（Java の `<T extends X>` と同じ）で、
 * complete() が受け取った結果の具体的な型をそのまま返すためのもの。
 */
export async function executeSearchMemory(
  params: SearchMemoryToolParams,
  options: ExecuteSearchMemoryOptions,
): Promise<SearchMemoryToolResult> {
  options.abortSignal?.throwIfAborted();
  const startedAt = Date.now();
  const bodyPresentVersions = options.bodyPresentVersions ?? new Map();
  const bodyCoverage = options.bodyCoverage ?? new Map();
  const exhaustedBodyRefs = options.exhaustedBodyRefs ?? new Set<string>();
  const complete = <T extends SearchMemoryToolResult>(
    result: T,
    docsScanned: number,
    resultsReturned: number,
  ): T => {
    options.onComplete?.({
      mode: params.mode,
      docsScanned,
      resultsReturned,
      durationMs: Date.now() - startedAt,
    });
    return result;
  };

  if (params.mode === 'fetch') {
    if (params.refs.length === 0 || params.refs.length > MAX_FETCH_REFS) {
      throw new Error('fetch requires 1-5 refs.');
    }
    if (params.cursor && params.refs.length !== 1) {
      throw new Error('fetch cursor requires exactly one ref.');
    }
    const refScopes = scopesFromRefs(params.refs);
    const hasUnscopedRef = params.refs.some((ref) => {
      const [scope] = ref.split(':', 1);
      return !scope || !SCOPE_KEYS.has(scope);
    });
    const snapshot = await getSnapshot(
      options,
      hasUnscopedRef ? undefined : refScopes,
    );
    options.abortSignal?.throwIfAborted();
    const docsByRef = new Map(
      snapshot.docs.map((doc) => [memoryRef(doc), doc]),
    );
    const availableRefs = [...docsByRef.keys()];
    const seen = new Set<string>();
    const results: MemoryBodyResult[] = [];
    const missingRefs: string[] = [];
    const warnings: string[] = [];
    let remaining = FETCH_TOTAL_BODY_CHARS;
    for (const ref of params.refs) {
      options.abortSignal?.throwIfAborted();
      if (seen.has(ref)) continue;
      seen.add(ref);
      const doc = docsByRef.get(ref);
      if (!doc) {
        missingRefs.push(ref);
        const suggestion = suggestMemoryRef(ref, availableRefs);
        warnings.push(
          suggestion
            ? `Unknown ref ${JSON.stringify(ref)}. Did you mean ${JSON.stringify(suggestion)}? Copy refs exactly from the memory tree or a search result.`
            : `Unknown ref ${JSON.stringify(ref)}. Copy the complete ref exactly from the memory tree or a search result.`,
        );
        continue;
      }
      if (remaining <= 0) {
        warnings.push(
          `Skipped ${ref}: the aggregate fetch body budget is exhausted.`,
        );
        continue;
      }
      if (
        !params.cursor &&
        exhaustedBodyRefs.has(ref) &&
        !bodyPresentVersions.has(ref)
      ) {
        warnings.push(
          `Skipped ${ref}: the per-ref fetch budget is already exhausted for this turn.`,
        );
        continue;
      }
      const result = await readContentResult(
        doc,
        options.projectMemoryOwner,
        bodyPresentVersions,
        bodyCoverage,
        exhaustedBodyRefs,
        params.cursor,
        0,
        Math.min(FETCH_BODY_WINDOW_CHARS, remaining),
      );
      options.abortSignal?.throwIfAborted();
      if (result) {
        const { title: _title, ...fetchResult } = result;
        remaining -= fetchResult.content?.length ?? 0;
        results.push(fetchResult);
      } else {
        missingRefs.push(ref);
        warnings.push(
          `Memory ref ${JSON.stringify(ref)} was unavailable or changed while being read. Search again to refresh the memory snapshot.`,
        );
      }
    }
    return complete(
      {
        mode: 'fetch',
        sourceStatus: snapshot.sourceStatus,
        results,
        ...(missingRefs.length > 0 ? { missingRefs } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      },
      snapshot.docs.length,
      results.length,
    );
  }

  if (params.mode === 'search') {
    if (params.limit !== undefined && (params.limit < 1 || params.limit > 5)) {
      throw new Error('search limit must be between 1 and 5.');
    }
    if (params.keywords.length < 1) {
      throw new Error('search requires keywords.');
    }
    for (const scope of params.scopes ?? []) validateScope(scope);
    const scopes = params.scopes ? [...new Set(params.scopes)] : undefined;
    for (const category of params.categories ?? []) validateCategory(category);
    const { keywords, warnings } = normalizeSearchKeywords(params.keywords);
    const snapshot = await getSnapshot(options, scopes);
    options.abortSignal?.throwIfAborted();
    const categories = params.categories
      ? new Set<AutoMemoryTreeCategoryKey>(params.categories)
      : undefined;
    const scored = snapshot.docs
      .filter((doc) => !categories || categories.has(doc.category))
      .filter((doc) => !exhaustedBodyRefs.has(memoryRef(doc)))
      .map((doc) => {
        options.abortSignal?.throwIfAborted();
        const score = scoreSearchDoc(doc, keywords);
        return score ? { doc, score } : null;
      })
      .filter(
        (
          item,
        ): item is { doc: ScannedAutoMemoryDocument; score: SearchScore } =>
          item !== null,
      );
    applyRarityBonus(scored);
    const qualifiedMetadataCandidates = scored.filter(({ score }) =>
      isQualifiedMetadataMatch(score, keywords.length),
    );
    const candidates =
      qualifiedMetadataCandidates.length > 0
        ? qualifiedMetadataCandidates
        : scored.filter(
            ({ score }) => score.body >= Math.min(2, keywords.length),
          );
    const ranked = selectSearchResults(
      candidates,
      params.limit ?? MAX_SEARCH_RESULTS,
    );
    let remaining = SEARCH_TOTAL_BODY_CHARS;
    const results: MemorySearchResult[] = [];
    for (const item of ranked) {
      options.abortSignal?.throwIfAborted();
      if (remaining <= 0) break;
      const window = selectBodyWindowOffset(item.doc.body, keywords);
      const result = await readContentResult(
        item.doc,
        options.projectMemoryOwner,
        bodyPresentVersions,
        bodyCoverage,
        exhaustedBodyRefs,
        undefined,
        window.offset,
        Math.min(window.maxChars, remaining),
        FETCH_TOTAL_BODY_CHARS,
      );
      options.abortSignal?.throwIfAborted();
      if (result) {
        remaining -= result.content?.length ?? 0;
        results.push({ ...result, matches: item.score.matches });
      }
    }
    return complete(
      {
        mode: 'search',
        sourceStatus: snapshot.sourceStatus,
        results,
        ...(warnings.length > 0 ? { warnings } : {}),
      },
      snapshot.docs.length,
      results.length,
    );
  }

  for (const scope of params.scopes ?? []) validateScope(scope);
  const scopes = params.scopes ? [...new Set(params.scopes)] : undefined;
  const limitPerBranch = params.limitPerBranch ?? MAX_EXPLORE_LEAVES;
  if (limitPerBranch < 1 || limitPerBranch > MAX_EXPLORE_LEAVES) {
    throw new Error('explore limitPerBranch must be between 1 and 20.');
  }
  if ((params.branches?.length ?? 0) > MAX_EXPLORE_BRANCHES) {
    throw new Error('explore accepts at most 3 branches.');
  }
  for (const branch of params.branches ?? []) validateCategory(branch.category);
  const snapshot = await getSnapshot(options, scopes);
  options.abortSignal?.throwIfAborted();
  const cursorScopes = snapshot.sourceStatus.searchedScopes;
  if (!params.branches || params.branches.length === 0) {
    const tree = buildAutoMemoryTree(snapshot.docs);
    return complete(
      {
        mode: 'explore',
        sourceStatus: snapshot.sourceStatus,
        router: tree.categories.map((category) => ({
          category: category.category,
          total: category.total,
          keywords: category.keywords,
          hiddenKeywordCount: category.hiddenKeywordCount,
        })),
        branches: [],
      },
      snapshot.docs.length,
      tree.categories.length,
    );
  }

  const tree = buildAutoMemoryTree(snapshot.docs);
  const byCategory = new Map(
    tree.categories.map((category) => [category.category, category]),
  );
  const branches = params.branches.map((branch) => {
    const category = byCategory.get(branch.category);
    const start = parseBranchCursor(
      branch.cursor,
      branch.category,
      cursorScopes,
    );
    const leaves = category?.leaves.slice(start, start + limitPerBranch) ?? [];
    const next =
      category && start + limitPerBranch < category.leaves.length
        ? makeBranchCursor(
            branch.category,
            cursorScopes,
            start + limitPerBranch,
          )
        : undefined;
    return {
      category: branch.category,
      total: category?.total ?? 0,
      leaves,
      ...(next ? { nextCursor: next } : {}),
    };
  });
  return complete(
    {
      mode: 'explore',
      sourceStatus: snapshot.sourceStatus,
      branches,
    },
    snapshot.docs.length,
    branches.reduce((total, branch) => total + branch.leaves.length, 0),
  );
}
