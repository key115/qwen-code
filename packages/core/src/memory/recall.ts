/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type { Config } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import type { ProjectMemoryOwner } from './paths.js';
import {
  MAX_USAGE_SCENARIO_CHARS,
  rereadAutoMemoryDocument,
  sanitizeAutoMemoryPromptField,
  scanAllAutoMemoryTopicDocuments,
  scanAllUserAutoMemoryTopicDocuments,
  scanAutoMemorySnapshot,
  type AutoMemoryDocumentCache,
  type MemorySourceStatus,
  type ScannedAutoMemoryDocument,
} from './scan.js';
import { selectRelevantAutoMemoryDocumentsByModel } from './relevanceSelector.js';
import { logMemoryRecall, MemoryRecallEvent } from '../telemetry/index.js';
import { memoryAge, memoryFreshnessText } from './memoryAge.js';
import {
  isSkipSelectorOnUniqueStrongHitEnabled,
  RECALL_SKIP_SELECTOR_ON_UNIQUE_STRONG_HIT_ENV,
} from './recall-experiment.js';
import { AUTO_MEMORY_SCOPES } from './types.js';
import {
  createAutoMemoryTreeSnapshot,
  renderAutoMemoryFocusedSubtree,
  toAutoMemoryRef,
  type AutoMemoryTreeSnapshot,
} from './tree.js';

// 【補足】このファイルの役割: 自動メモリの「リコール（想起）」— ユーザーの質問に関連する保存済みメモリを
// 選び出し、プロンプトに挿入できる形に整形する。
// - 高速（fast）経路: クエリと各メモリのタイトル/説明/キーワード等の語彙一致でスコアリングする
//   決定的なヒューリスティック（selectRelevantAutoMemoryDocuments）。最大 MAX_FAST_RECALL_DOCS 件。
// - モデル経路: 候補を LLM（relevanceSelector.ts の selectRelevantAutoMemoryDocumentsByModel）に
//   選ばせる。最大 MAX_RELEVANT_DOCS 件。
// - トークン化は Unicode 対応で、CJK（中国語・日本語・韓国語）は 2 文字ずつのバイグラム（bigram）に分割する。
// - 直近で使ったツールの「使い方メモ」はノイズとして除外する（ツール定義そのものが正なので）。
// 主な呼び出し元: packages/core/src/memory/manager.ts（ターンごとの想起処理）。
// テレメトリ（logMemoryRecall）で選択結果・所要時間を記録する。

// 【補足】モデル経路で返すメモリの最大件数。
const MAX_RELEVANT_DOCS = 5;
/**
 * Upper bound on the deterministic fast result. Deliberately far below
 * MAX_RELEVANT_DOCS: this path has no model judgement behind it, so it takes
 * only the highest-scoring documents and leaves the remaining prompt budget
 * to the model-selected result that follows.
 *
 * 日本語
 * 決定的な高速結果の件数上限。意図的に MAX_RELEVANT_DOCS よりかなり小さくしている: この経路には
 * モデルによる判断が無いので、最高スコアの文書だけを取り、残りのプロンプト予算は後に続く
 * モデル選択の結果に残しておく。
 */
export const MAX_FAST_RECALL_DOCS = 2;
// 【補足】各種上限:
// - MAX_DOC_BODY_CHARS: スコアリング・プロンプト挿入時に使う本文の最大文字数。
// - MAX_HEURISTIC_QUERY_TOKENS: クエリから取り出すトークン数の上限（先頭と末尾から半分ずつ）。
// - MAX_MODEL_CANDIDATE_DOCS: モデルに渡す候補文書の最大数。
// - RECENT_MODEL_CANDIDATE_RESERVE: そのうち「最近更新された文書」のために確保する枠【推測】。
const MAX_DOC_BODY_CHARS = 1_200;
const MAX_HEURISTIC_QUERY_TOKENS = 64;
const MAX_MODEL_CANDIDATE_DOCS = 200;
const RECENT_MODEL_CANDIDATE_RESERVE = 20;
const debugLogger = createDebugLogger('AUTO_MEMORY_RECALL');

// 【補足】「ツールの使い方の記録」らしさを示す語。直近使用中のツール名を含み、かつこれらの語を含む
// メモリは、現在のツール定義と食い違いうるノイズとしてリコールから外す（createActiveToolUsageFilter）。
const ACTIVE_TOOL_USAGE_MEMORY_MARKERS = [
  'api docs',
  'api documentation',
  'failed call',
  'failed tool call',
  'failed tool-call',
  'field mapping',
  'field mappings',
  'guessed call',
  'guessed tool',
  'mcp tool',
  'parameter schema',
  'parameter schemas',
  'tool schema',
  'tool schemas',
  'tool usage',
  'usage reference',
];

// 【補足】ツール関連でも「長く有効な知見」（回避策、警告、担当者、既知の問題など）を示す語。
// これらを含むメモリは除外しない（prompt.ts の WHAT_NOT_TO_SAVE_SECTION の方針と対応）。
const DURABLE_ACTIVE_TOOL_MEMORY_MARKERS = [
  'credential',
  'credentials',
  'escalation',
  'gotcha',
  'gotchas',
  'known issue',
  'known issues',
  'owner',
  'ownership',
  'warning',
  'warnings',
  'workaround',
  'workarounds',
];

// 【補足】メモリ種別ごとの手がかり語。クエリにこれらが含まれていれば、その種別の文書のスコアを
// 少し（最大 +2）上げる。
const TYPE_KEYWORDS: Record<string, string[]> = {
  user: ['user', 'preference', 'preferences', 'background', 'role', 'terse'],
  feedback: ['feedback', 'rule', 'rules', 'avoid', 'style', 'summary'],
  project: ['project', 'goal', 'goals', 'incident', 'deadline', 'release'],
  reference: ['reference', 'dashboard', 'ticket', 'docs', 'doc', 'link'],
};

/**
 * Scripts tokenized as code-point bigrams because they are written without
 * word separators, so a whole run is one unsegmentable token.
 *
 * 日本語
 * コードポイント単位のバイグラムでトークン化する文字体系。単語の区切り（空白）無しで書かれるため、
 * 連続部分全体が分割不能な 1 トークンになってしまうから。
 * 【補足】漢字・ひらがな・カタカナ・ハングルを表す Unicode プロパティ・エスケープ（\p{Script=...}）の
 * 文字クラス。例: 「設定読込」→「設定」「定読」「読込」。
 */
const CJK_CLASS =
  '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script_Extensions=Katakana}\\p{Script=Hangul}]';

/**
 * One token run: either a CJK run (bigram-tokenized below) or a run of at
 * least three non-CJK letters, marks, and digits (kept whole).
 *
 * The alphabetic alternative is `\p{L}`-based rather than `[a-z0-9]`, so
 * Cyrillic, Greek, Arabic, and accented Latin produce tokens instead of
 * silently producing none. It excludes CJK per character rather than relying
 * on alternation order: `\p{L}` also matches Han, so a plain class would let
 * a run starting in Latin swallow the CJK that follows it and turn
 * `abc漢字` into one token.
 *
 * Scripts written without spaces and outside the CJK set (Thai, Khmer, Lao)
 * still collapse into a single long token. That is no worse than the previous
 * behaviour of producing nothing, but it is not segmentation.
 *
 * 日本語
 * 1 つのトークン連続部分: CJK の連続（下でバイグラム化される）か、CJK 以外の文字・結合記号・数字が
 * 3 つ以上続くもの（そのまま 1 トークンにする）のどちらか。
 *
 * 英字側の選択肢は `[a-z0-9]` ではなく `\p{L}` ベースなので、キリル文字、ギリシャ文字、アラビア文字、
 * アクセント付きラテン文字も、黙ってトークン 0 個になるのではなくトークンを生成する。CJK の除外は
 * 選択（|）の順序に頼らず 1 文字ごとに行う: `\p{L}` は漢字にもマッチするので、単純な文字クラスだと
 * ラテン文字で始まる連続がその後の CJK まで飲み込み、`abc漢字` を 1 トークンにしてしまう。
 *
 * 空白無しで書かれ、CJK 集合に含まれない文字体系（タイ語、クメール語、ラオ語）は依然として 1 つの長い
 * トークンにまとまる。以前の「何も生成しない」挙動よりは悪くないが、分かち書きではない。
 * 【補足】フラグ 'gu': g = 全一致を列挙（matchAll 用）、u = Unicode モード（\p{...} に必須）。
 */
const RECALL_TOKEN_RUN = new RegExp(
  `${CJK_CLASS}+|(?!${CJK_CLASS})[\\p{L}\\p{N}](?:(?!${CJK_CLASS})[\\p{L}\\p{M}\\p{N}]){2,}`,
  'gu',
);

/** Whether a matched run is CJK, and therefore bigram-tokenized. （一致した連続部分が CJK か、つまりバイグラム化の対象か。） */
const CJK_RUN_START = new RegExp(`^${CJK_CLASS}`, 'u');
const CJK_RUN_END = new RegExp(`${CJK_CLASS}$`, 'u');
const CJK_BIGRAM = new RegExp(`^${CJK_CLASS}{2}$`, 'u');

// 【補足】NFKC 正規化（全角英数→半角、互換文字の統一など）してから小文字化する。
// クエリ・文書の両方に同じ正規化をかけて比較する。
function normalizeRecallText(text: string): string {
  return text.normalize('NFKC').toLowerCase();
}

// 【補足】`function*` はジェネレーター関数（Java の Iterator を簡潔に書ける仕組み）。yield ごとに
// トークンを 1 つずつ返す。CJK 以外の連続はそのまま、CJK の連続は隣接 2 文字ずつ（バイグラム）にする。
// 1 文字だけの CJK 連続はトークンを生成しない。`for (const codePoint of run)` はサロゲートペアを
// 壊さずコードポイント単位で回る。
function* recallTokenRuns(text: string): Generator<string> {
  for (const match of normalizeRecallText(text).matchAll(RECALL_TOKEN_RUN)) {
    const run = match[0];
    if (!CJK_RUN_START.test(run)) {
      yield run;
      continue;
    }
    let previous = '';
    for (const codePoint of run) {
      if (previous) yield previous + codePoint;
      previous = codePoint;
    }
  }
}

/** Distinct query tokens, bounded to the head and tail of a short query. （重複の無いクエリトークン。短いクエリの先頭部分と末尾部分に限定する。） */
// 【補足】先頭から最大 32 個（headTokens）と、それ以降の最新 32 個（tailTokens、古いものから捨てる）を
// 保持する。長い入力でも、冒頭（主題）と末尾（直近の質問）を優先して残すため。
// Set は挿入順を保持するので、tailTokens の values().next() が最も古い要素になる。
export function tokenizeMemoryRecallText(text: string): string[] {
  const edgeSize = MAX_HEURISTIC_QUERY_TOKENS / 2;
  const headTokens = new Set<string>();
  const tailTokens = new Set<string>();
  const addToken = (token: string) => {
    if (headTokens.has(token)) return;
    if (tailTokens.delete(token)) {
      tailTokens.add(token);
      return;
    }
    if (headTokens.size < edgeSize) {
      headTokens.add(token);
      return;
    }
    tailTokens.add(token);
    if (tailTokens.size > edgeSize) {
      const oldest = tailTokens.values().next();
      if (!oldest.done) tailTokens.delete(oldest.value);
    }
  };

  for (const run of recallTokenRuns(text)) addToken(run);
  return [...headTokens, ...tailTokens];
}

/**
 * Every distinct token in a document. The bounded query tokenizer would evict
 * tokens from the middle of an imported source, so document matching uses this
 * uncapped view instead.
 *
 * 日本語
 * 文書内のすべての異なるトークン。上限付きのクエリ用トークナイザーだと、インポートされた元文書の
 * 中ほどのトークンが捨てられてしまうので、文書側の照合にはこの上限なしの版を使う。
 */
export function tokenizeMemoryRecallTerms(text: string): Set<string> {
  return new Set(recallTokenRuns(text));
}

// 【補足】本文をトリムし、プレースホルダー「_No entries yet._」（まだ項目が無い）なら空文字列として扱う。
function normalizeBody(body: string): string {
  const trimmed = body.trim();
  if (trimmed === '_No entries yet._') {
    return '';
  }
  return trimmed;
}

// 【補足】ツール名から、メモリ本文中に現れうる別名を作る。
// 例: 'server::tool' → ['server::tool', 'tool']、
//     'mcp__github__create_issue' → ['mcp__github__create_issue', 'create_issue']（MCP ツールの命名規則
//     `mcp__<サーバー名>__<ツール名>` からツール名部分を取り出す）。
function toolAliases(toolName: string): string[] {
  const normalized = toolName.trim().toLowerCase();
  const aliases = [normalized];

  if (normalized.includes('::')) {
    aliases.push(normalized.split('::').at(-1) ?? '');
  }

  if (normalized.startsWith('mcp__')) {
    const parts = normalized.split('__');
    if (parts.length >= 3) {
      aliases.push(parts.slice(2).join('__'));
      aliases.push(parts.at(-1) ?? '');
    }
  }

  return Array.from(
    new Set(aliases.map((alias) => alias.trim()).filter(Boolean)),
  );
}

/**
 * Build the active-tool noise predicate once per recall rather than deriving
 * it per document. The alias set depends only on `recentTools`, so computing
 * it inside the per-document filter re-derived up to
 * `MAX_RECENT_TOOL_NAMES_FOR_MEMORY` alias lists for every scanned document.
 *
 * Returns a predicate rather than a boolean so both filter sites share the
 * hoisting; a `recentTools`-free recall short-circuits to a constant `false`.
 *
 * 日本語
 * 「使用中ツールのノイズ」判定関数を、文書ごとではなくリコール 1 回につき 1 回だけ構築する。
 * 別名の集合は `recentTools` だけに依存するので、文書ごとのフィルター内で計算すると、走査した
 * 文書ごとに最大 `MAX_RECENT_TOOL_NAMES_FOR_MEMORY` 個の別名リストを作り直すことになる。
 *
 * 真偽値ではなく判定関数を返すことで、2 か所のフィルターがこの巻き上げ（hoisting）を共有できる。
 * `recentTools` の無いリコールは定数 `false` を返す関数に短絡する。
 * 【補足】判定: 文書のテキストにツール別名が含まれ、かつ「長く有効な知見」の語を含まず、
 * かつ「使い方の記録」の語を含む → true（除外対象）。
 */
function createActiveToolUsageFilter(
  recentTools: readonly string[],
  useStructuredMetadata = true,
): (doc: ScannedAutoMemoryDocument) => boolean {
  if (recentTools.length === 0) {
    return () => false;
  }

  const aliases = Array.from(new Set(recentTools.flatMap(toolAliases)));
  if (aliases.length === 0) {
    return () => false;
  }

  return (doc) => {
    const rawHaystack = [
      doc.title,
      doc.description,
      ...(useStructuredMetadata ? doc.keywords : []),
      ...(useStructuredMetadata ? doc.usageScenarios : []),
      normalizeBody(doc.body),
    ].join(' ');
    const haystack = (
      useStructuredMetadata ? rawHaystack.normalize('NFKC') : rawHaystack
    ).toLowerCase();
    if (!aliases.some((alias) => haystack.includes(alias))) {
      return false;
    }

    if (
      DURABLE_ACTIVE_TOOL_MEMORY_MARKERS.some((marker) =>
        haystack.includes(marker),
      )
    ) {
      return false;
    }

    return ACTIVE_TOOL_USAGE_MEMORY_MARKERS.some((marker) =>
      haystack.includes(marker),
    );
  };
}

// 【補足】クエリトークンごとに、文書のどこに含まれるかで加点する語彙スコア:
//   タイトル +4、説明 +3、キーワード +4・利用シナリオ +3（この 2 つは useStructuredMetadata=true のときのみ）、
//   本文 +1（構造化モードでは CJK バイグラムは
//   本文で数えない。偶然の一致が多すぎるため【推測】）。
// 1 点以上なら、種別の手がかり語による加点（最大 +2）を足す。0 点なら 0 を返す（無関係）。
// タイトルと同じキーワード、説明と同じ利用シナリオは二重加点を避けるため除外する。
function scoreDocument(
  queryTokens: string[],
  doc: ScannedAutoMemoryDocument,
  useStructuredMetadata = true,
): number {
  const title = normalizeRecallText(doc.title);
  const description = normalizeRecallText(doc.description);
  // The legacy usage_scenarios fallback (scan.ts parseUsageScenarios) derives
  // the scenario from the description truncated to the scenario budget, so
  // compare against that truncated form too — a 64-char prefix never equals
  // the full description and would otherwise score the same text twice.
  // （旧形式向けの usage_scenarios フォールバック（scan.ts の parseUsageScenarios）は、説明文を
  // シナリオの文字数予算で切り詰めたものからシナリオを作る。そのため切り詰めた形とも比較する —
  // 64 文字の接頭辞は説明全文と一致することがなく、比較しないと同じ文章を二重に加点してしまう。）
  const descriptionAsScenario = normalizeRecallText(
    sanitizeAutoMemoryPromptField(doc.description, MAX_USAGE_SCENARIO_CHARS),
  );
  const keywords = normalizeRecallText(
    doc.keywords
      .filter((keyword) => normalizeRecallText(keyword) !== title)
      .join(' '),
  );
  const usageScenarios = normalizeRecallText(
    doc.usageScenarios
      .filter((scenario) => {
        const normalized = normalizeRecallText(scenario);
        return (
          normalized !== description && normalized !== descriptionAsScenario
        );
      })
      .join(' '),
  );
  const body = normalizeRecallText(
    normalizeBody(doc.body).slice(0, MAX_DOC_BODY_CHARS),
  );

  let lexicalScore = 0;
  for (const token of queryTokens) {
    if (title.includes(token)) {
      lexicalScore += 4;
    }
    if (description.includes(token)) {
      lexicalScore += 3;
    }
    if (useStructuredMetadata && keywords.includes(token)) {
      lexicalScore += 4;
    }
    if (useStructuredMetadata && usageScenarios.includes(token)) {
      lexicalScore += 3;
    }
    const cjkBigram = CJK_BIGRAM.test(token);
    if ((!useStructuredMetadata || !cjkBigram) && body.includes(token)) {
      lexicalScore += 1;
    }
  }

  if (lexicalScore === 0) {
    return 0;
  }

  const typeBoost = Math.min(
    queryTokens.filter((token) => TYPE_KEYWORDS[doc.type]?.includes(token))
      .length,
    2,
  );
  return lexicalScore + typeBoost;
}

// 【補足】クエリにタイトルまたはキーワードがそのまま含まれているか（強い一致）を判定する。
// 1〜2 文字の英数字キーワード、および requireTokenBoundary 時はすべて、単語境界付きの正規表現で照合する。
function matchesTitleOrKeyword(
  query: string,
  doc: ScannedAutoMemoryDocument,
  /**
   * Require a token boundary for every non-CJK title and keyword instead of
   * only the short Latin ones. Only the #13003 skip gate sets this: there the
   * match is the final authority on whether the selector runs at all, so a
   * coincidental inner substring (`ai` inside `explain`, `log` inside
   * `catalog`) would cancel the model call that is the only thing correcting
   * it. Ranking callers keep the loose arm, so default recall behavior is
   * unchanged.
   *
   * 日本語
   * 短いラテン文字のものだけでなく、CJK 以外のすべてのタイトルとキーワードにトークン境界を要求する。
   * これを設定するのは #13003 のスキップ判定だけ: そこでは一致が selector を実行するかどうかの最終判断
   * になるので、偶然の部分文字列一致（`explain` 中の `ai`、`catalog` 中の `log`）が、それを正せる唯一の
   * 手段であるモデル呼び出しを取り消してしまう。順位付け用の呼び出し元は緩い判定のままなので、
   * 既定のリコール挙動は変わらない。
   */
  requireTokenBoundary = false,
): boolean {
  const normalizedQuery = normalizeRecallText(query);
  const title = normalizeRecallText(doc.title).trim();
  const keywords = doc.keywords
    .map((keyword) => normalizeRecallText(keyword).trim())
    .filter(Boolean);
  // CJK edges and neighbors split non-CJK tokens without a separator; other
  // edges still need boundaries so Git文档 cannot match inside Legit文档.
  // （CJK の端や隣接文字は、区切り無しで CJK 以外のトークンを分割する。それ以外の端には依然として
  // 境界が必要で、Git文档 が Legit文档 の内部に一致しないようにする。）
  // 【補足】value 中の正規表現特殊文字はエスケープしてから RegExp を組み立てている。
  const includesValue = (value: string) => {
    const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const boundary = requireTokenBoundary
      ? `(?:${CJK_CLASS}|[^\\p{L}\\p{N}])`
      : '[^\\p{L}\\p{N}]';
    const leftBoundary = CJK_RUN_START.test(value) ? '' : `(?:^|${boundary})`;
    const rightBoundary = CJK_RUN_END.test(value) ? '' : `(?:$|${boundary})`;
    return new RegExp(`${leftBoundary}${escaped}${rightBoundary}`, 'u').test(
      normalizedQuery,
    );
  };
  const includesKeyword = (keyword: string) =>
    requireTokenBoundary || /^[a-z0-9]{1,2}$/.test(keyword)
      ? includesValue(keyword)
      : normalizedQuery.includes(keyword);
  return (
    (title.length > 0 &&
      (requireTokenBoundary
        ? includesValue(title)
        : normalizedQuery.includes(title))) ||
    keywords.some(includesKeyword)
  );
}

// 【補足】高速経路で「強い一致」とみなす条件: タイトル/キーワードの一致、またはクエリトークンの
// 2 つ以上がメタデータ（タイトル・説明・キーワード・シナリオ）に含まれること。
function isStrongFastMatch(
  query: string,
  doc: ScannedAutoMemoryDocument,
): boolean {
  if (matchesTitleOrKeyword(query, doc)) return true;

  const queryTokens = tokenizeMemoryRecallText(query);
  const metadata = normalizeRecallText(
    [doc.title, doc.description, ...doc.keywords, ...doc.usageScenarios].join(
      ' ',
    ),
  );
  return queryTokens.filter((token) => metadata.includes(token)).length >= 2;
}

// 【補足】会話履歴に、この文書の本文が「別の版（mtime が異なる）」で既に入っているか。
// bodyPresentVersions は参照（ref）→ 履歴に入っている版の mtime の対応表。
function hasStaleBodyInHistory(
  doc: ScannedAutoMemoryDocument,
  bodyPresentVersions?: ReadonlyMap<string, number>,
): boolean {
  const presentVersion = bodyPresentVersions?.get(toAutoMemoryRef(doc));
  return presentVersion !== undefined && presentVersion !== doc.mtimeMs;
}

// 【補足】ヒューリスティックによる関連文書の選択（高速経路）。スコア > 0 の文書をスコア降順、
// 同点なら新しい順（mtime 降順）、さらに同点なら入力順（安定ソート）で並べ、上位 limit 件を返す。
export function selectRelevantAutoMemoryDocuments(
  query: string,
  docs: ScannedAutoMemoryDocument[],
  limit = MAX_RELEVANT_DOCS,
  useStructuredMetadata = true,
): ScannedAutoMemoryDocument[] {
  const queryTokens = tokenizeMemoryRecallText(query);
  if (queryTokens.length === 0) {
    return [];
  }

  return (
    docs
      .map((doc) => ({
        doc,
        score: scoreDocument(queryTokens, doc, useStructuredMetadata),
      }))
      .filter(({ score }) => score > 0)
      // Recency, then input order (stable sort), as the tie-breaks. NOT the
      // document type: an alphabetical type comparison ranks `user` behind
      // every other type, and MAX_FAST_RECALL_DOCS takes only the top two, so
      // a type tie-break would systematically drop user-level memory from the
      // fast result — the exact case the fast path exists to serve.
      // （同点時の順序は新しさ、次に入力順（安定ソート）。文書の種別ではない: 種別をアルファベット順で
      // 比較すると `user` が他のすべての種別より後ろになり、MAX_FAST_RECALL_DOCS は上位 2 件しか取らない
      // ので、種別による同点処理はユーザー層メモリを高速結果から系統的に落としてしまう — それはまさに
      // 高速経路が対応すべきケースである。）
      // 【補足】`a || b` は a が 0（falsy）のときだけ b を評価するので、スコアが同じときだけ mtime で比較する。
      .sort((a, b) => b.score - a.score || b.doc.mtimeMs - a.doc.mtimeMs)
      .slice(0, limit)
      .map(({ doc }) => doc)
  );
}

// 【補足】モデルに渡す候補文書と、モデルが失敗したときのフォールバック結果を作る。
//   1. 使用中ツールのノイズ文書を除外する（eligible）。
//   2. 語彙スコアで最大 180 件（200 - 予約枠 20）を選ぶ（modelLexical）。
//   3. それ以外から新しい順に残り枠ぶん（recent）を選ぶ — 語彙が一致しない関連メモリもモデルが
//      拾えるようにするため。
//   4. 語彙上位と最近のものを交互に並べ（インターリーブ）、余った recent を末尾に足す。
// fallbackDocs は語彙順位の上位 fallbackLimit 件。
function selectModelCandidateDocuments(
  query: string,
  docs: ScannedAutoMemoryDocument[],
  recentTools: readonly string[],
  fallbackLimit: number,
  useStructuredMetadata = true,
): {
  modelCandidates: ScannedAutoMemoryDocument[];
  fallbackDocs: ScannedAutoMemoryDocument[];
} {
  const isActiveToolNoise = createActiveToolUsageFilter(
    recentTools,
    useStructuredMetadata,
  );
  const eligible = docs.filter((doc) => !isActiveToolNoise(doc));
  const lexical = selectRelevantAutoMemoryDocuments(
    query,
    eligible,
    Math.max(
      MAX_MODEL_CANDIDATE_DOCS - RECENT_MODEL_CANDIDATE_RESERVE,
      fallbackLimit,
    ),
    useStructuredMetadata,
  );
  const modelLexical = lexical.slice(
    0,
    MAX_MODEL_CANDIDATE_DOCS - RECENT_MODEL_CANDIDATE_RESERVE,
  );
  const selected = new Set(modelLexical.map((doc) => doc.filePath));
  const recent = eligible
    .filter((doc) => !selected.has(doc.filePath))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_MODEL_CANDIDATE_DOCS - modelLexical.length);
  const modelCandidates = modelLexical.flatMap((doc, index) => {
    const recentDoc = recent[index];
    return recentDoc ? [doc, recentDoc] : [doc];
  });
  modelCandidates.push(...recent.slice(modelLexical.length));
  return {
    modelCandidates,
    fallbackDocs: lexical.slice(0, fallbackLimit),
  };
}

// 【補足】旧形式（legacy）モード用の「関連メモリ」プロンプトを作る。各文書について見出し
// （タイトルとパス）、保存からの経過（"Saved N days ago."）、説明、本文（1,200 文字で切り詰め）、
// 古い場合の鮮度注意書きを並べる。文字列リテラルはモデルに渡る英語の指示なので変更しない。
// packages/core/src/core/client.ts からも呼ばれる。
export function buildLegacyRelevantAutoMemoryPrompt(
  docs: readonly ScannedAutoMemoryDocument[],
): string {
  if (docs.length === 0) return '';
  return [
    '## Relevant memory',
    '',
    'Use the following memories only when they are directly relevant to the current request. Verify file/function claims before relying on them.',
    '',
    ...docs.flatMap((doc) => {
      const normalized = normalizeBody(doc.body);
      const body =
        normalized.length <= MAX_DOC_BODY_CHARS
          ? normalized
          : `${normalized.slice(0, MAX_DOC_BODY_CHARS).trimEnd()}\n\n> NOTE: Relevant memory truncated for prompt budget.`;
      const staleness = memoryFreshnessText(doc.mtimeMs);
      return [
        `### ${doc.title} (${doc.relativePath || path.basename(doc.filePath)})`,
        `Saved ${memoryAge(doc.mtimeMs)}.`,
        doc.description,
        '',
        body || '_No detailed entries yet._',
        ...(staleness ? ['', `> NOTE: ${staleness}`] : []),
        '',
      ];
    }),
  ].join('\n');
}

// 【補足】resolveRelevantAutoMemoryPromptForQuery() のオプション。
// - config: 無ければモデル経路を使わずヒューリスティックのみ。
// - excludedFilePaths: 除外するメモリファイル（旧形式モードのみ適用。既に注入済みのもの等）。
// - limit: 返す件数の上限。recentTools: 直近使用したツール名（ノイズ除外用）。
export interface ResolveRelevantAutoMemoryPromptOptions {
  config?: Config;
  excludedFilePaths?: Iterable<string>;
  limit?: number;
  recentTools?: readonly string[];
  /** When provided and aborted, suppresses logMemoryRecall telemetry for discarded results. （指定されていて中断済みなら、破棄された結果について logMemoryRecall テレメトリを送らない。） */
  abortSignal?: AbortSignal;
  /**
   * Invoked with a deterministic, model-free result as soon as the shared
   * scan has produced candidates — before the model selector is called.
   *
   * The model selector is a network side query, so the full result settles in
   * round-trip time. A caller with a short initial-turn budget (see
   * `INITIAL_MEMORY_RECALL_WAIT_MS`) would otherwise have nothing to inject
   * on a turn that makes no tool call, because there is no later safe
   * delivery point on such a turn. This callback reuses the candidates the
   * selector was going to score anyway, so it costs no extra scan or I/O.
   *
   * Fires at most once and never after `abortSignal` aborts. When the
   * deterministic pass finds nothing, it publishes the compact router.
   *
   * 日本語
   * 共通の走査で候補が出揃った時点で — モデルの selector を呼ぶ前に — 決定的でモデルを使わない結果を
   * 引数に呼ばれる。
   *
   * モデルの selector はネットワーク越しの副問い合わせなので、完全な結果は往復時間（round-trip）を
   * 経てから確定する。最初のターンの待ち時間予算が短い呼び出し元（`INITIAL_MEMORY_RECALL_WAIT_MS`
   * 参照）は、ツール呼び出しをしないターンでは注入できるものが何も無くなってしまう。そのような
   * ターンには、後から安全に届けられる地点が無いからである。このコールバックは selector がどうせ
   * 採点する予定だった候補を再利用するので、追加の走査や I/O のコストはかからない。
   *
   * 呼ばれるのは最大 1 回で、`abortSignal` の中断後には呼ばれない。決定的な処理で何も見つからない
   * ときは、コンパクトなルーター（目次ツリー）を公開する。
   */
  onFastResult?: (result: RelevantAutoMemoryPromptResult) => void;
  /** @internal Reuses parsed documents within one Config session. （1 つの Config セッション内で、パース済みの文書を再利用する。） */
  documentCache?: AutoMemoryDocumentCache;
}

// 【補足】リコール結果。prompt / focusedPrompt がプロンプトに挿入される文字列、selectedDocs が実際に
// 届けた文書、strategy がどの経路で選んだか（none / heuristic / model）。
// `'none' | 'heuristic' | 'model'` は文字列リテラルのユニオン型（Java の enum に近い役割）。
export interface RelevantAutoMemoryPromptResult {
  treeSnapshot?: AutoMemoryTreeSnapshot;
  focusedPrompt: string;
  prompt: string;
  selectedDocs: ScannedAutoMemoryDocument[];
  strategy: 'none' | 'heuristic' | 'model';
  /**
   * Set only when the model selector was skipped because the fast result was
   * a unique title/keyword match with no body in history: this IS the fast result, so the
   * consumer delivers it as the fast phase rather than as a refined one.
   *
   * 日本語
   * 高速結果が「履歴に本文の無い、タイトル/キーワードの一意な一致」だったためにモデルの selector を
   * 省略したときだけ設定される: これは高速結果そのものなので、利用側はこれを精緻化後の結果ではなく
   * 高速フェーズとして届ける。
   * 【補足】型が `true`（リテラル型）なので、値は true か未設定（undefined）のどちらかしかない。
   */
  selectorSkipped?: true;
}

// The flag name and its predicate are defined in './recall-experiment.js', a
// module with no imports, so `telemetry/loggers.ts` can read the same
// definition without joining the memory → telemetry → memory cycle. The name
// stays exported here because this module owns the experiment.
// （フラグ名とその判定関数はインポートを持たないモジュール './recall-experiment.js' で定義されて
// いるので、`telemetry/loggers.ts` は memory → telemetry → memory の循環に加わらずに同じ定義を
// 読める。この名前は、このモジュールが実験の持ち主なので、ここからもエクスポートしたままにしている。）
export { RECALL_SKIP_SELECTOR_ON_UNIQUE_STRONG_HIT_ENV };

// 【補足】選ばれた文書から結果オブジェクトを作る。旧形式モードなら buildLegacyRelevantAutoMemoryPrompt、
// 構造化モードなら tree.ts の renderAutoMemoryFocusedSubtree（関連部分だけのツリー表示）で描画する。
function createRecallResult(
  treeSnapshot: AutoMemoryTreeSnapshot | undefined,
  selectedDocs: ScannedAutoMemoryDocument[],
  strategy: RelevantAutoMemoryPromptResult['strategy'],
  bodyPresentVersions?: ReadonlyMap<string, number>,
  legacy = false,
): RelevantAutoMemoryPromptResult {
  if (legacy) {
    const focusedPrompt = buildLegacyRelevantAutoMemoryPrompt(selectedDocs);
    return { focusedPrompt, prompt: focusedPrompt, selectedDocs, strategy };
  }
  const rendered = renderAutoMemoryFocusedSubtree(selectedDocs, {
    bodyPresentVersions,
  });
  return {
    treeSnapshot,
    focusedPrompt: rendered.prompt,
    prompt: rendered.prompt,
    // The character budget may have trimmed trailing documents from the
    // rendered prompt; downstream consumers treat selectedDocs as what was
    // actually delivered, so report only the rendered prefix.
    // （文字数予算によって、描画されたプロンプトから末尾の文書が削られている可能性がある。下流の
    // 利用側は selectedDocs を「実際に届けたもの」として扱うので、描画された先頭部分だけを報告する。）
    selectedDocs: selectedDocs.slice(0, rendered.displayed),
    strategy,
  };
}

// 【補足】除外指定されたファイルパスの文書を取り除く。
function filterExcludedAutoMemoryDocuments(
  docs: ScannedAutoMemoryDocument[],
  excludedFilePaths?: Iterable<string>,
): ScannedAutoMemoryDocument[] {
  if (!excludedFilePaths) return docs;
  const excluded = new Set(excludedFilePaths);
  return excluded.size === 0
    ? docs
    : docs.filter((doc) => !excluded.has(doc.filePath));
}

// 【補足】選ばれた文書を注入直前にディスクから読み直す（走査後に変更・削除されたものを検出するため）。
// 読めなかった/変わっていた文書（null）は除外して警告ログを出す。
// `(doc): doc is ScannedAutoMemoryDocument => ...` は型ガード付きの filter で、結果の型から null を除く。
async function rereadSelectedDocuments(
  docs: readonly ScannedAutoMemoryDocument[],
  owner?: ProjectMemoryOwner,
): Promise<ScannedAutoMemoryDocument[]> {
  const reread = await Promise.all(
    docs.map((doc) => rereadAutoMemoryDocument(doc, owner)),
  );
  const dropped = docs.filter((_, index) => reread[index] === null);
  if (dropped.length > 0) {
    debugLogger.warn(
      `Selected memory dropped before injection (unavailable or changed during the read): ${dropped
        .map(toAutoMemoryRef)
        .join(', ')}`,
    );
  }
  return reread.filter((doc): doc is ScannedAutoMemoryDocument => doc !== null);
}

// 【補足】リコール結果をテレメトリ（MemoryRecallEvent）として記録する。中断済みや config 無しなら記録しない。
// selectorDecided は「selector を実行するかスキップするかの判断に到達したか」を表し、
// #13003 の実験（selector スキップ）の対照群/処置群を正しく分けるために使う。
function logRecallResult(
  config: Config | undefined,
  abortSignal: AbortSignal | undefined,
  queryLength: number,
  docsScanned: number,
  result: RelevantAutoMemoryPromptResult,
  startedAt: number,
  timings: {
    scanDurationMs: number;
    fastDurationMs: number;
    selectorDurationMs: number;
  },
  selectorDecided: boolean,
): void {
  if (!config || abortSignal?.aborted) return;
  // The skip guard only exists in structured mode, so legacy recalls never
  // have a selector-skip decision to report: stamping `false` there would
  // mix a constant into the experiment's control series. Leave the field
  // unset and let the logger drop the dimension.
  //
  // A structured recall that returned before the selector was ever reached —
  // the empty-query / empty-corpus / non-positive-limit short circuit — is in
  // the same position: it made no skip decision, and `false` there would read
  // as "the selector ran and was not skipped". That would put trivially fast
  // recalls into the ablation's control arm, which the treatment arm
  // structurally cannot contain (a skip requires exactly one candidate), and
  // `recordMemoryRecallMetrics` carries only `strategy` and `selector_skipped`
  // on the counter and histogram, so the samples could not be sliced back out.
  //
  // 日本語
  // スキップ判定は構造化モードにしか無いので、旧形式のリコールには報告すべき selector スキップの
  // 判断が存在しない: そこで `false` を記録すると、実験の対照系列に定数が混ざってしまう。
  // フィールドは未設定のままにし、ロガーにその次元を落とさせる。
  //
  // selector に到達する前に返った構造化リコール — 空クエリ / 空コーパス / 0 以下の limit による
  // 短絡 — も同じ立場にある: スキップの判断をしておらず、そこでの `false` は「selector が実行され、
  // スキップされなかった」と読めてしまう。そうなると、自明に高速なリコールがアブレーションの対照群に
  // 入るが、処置群は構造上それを含みえない（スキップには候補がちょうど 1 件必要）。しかも
  // `recordMemoryRecallMetrics` はカウンターとヒストグラムに `strategy` と `selector_skipped` しか
  // 載せないので、後からそのサンプルを切り分けることもできない。
  const legacy = (config.getMemoryRecallMode?.() ?? 'legacy') === 'legacy';
  logMemoryRecall(
    config,
    new MemoryRecallEvent({
      query_length: queryLength,
      docs_scanned: docsScanned,
      docs_selected: result.selectedDocs.length,
      strategy: result.strategy,
      duration_ms: Date.now() - startedAt,
      scan_duration_ms: timings.scanDurationMs,
      fast_duration_ms: timings.fastDurationMs,
      selector_duration_ms: timings.selectorDurationMs,
      ...(legacy || !selectorDecided
        ? {}
        : { selector_skipped: result.selectorSkipped === true }),
    }),
  );
}

// 【補足】リコールの公開エントリポイント。packages/core/src/memory/manager.ts から呼ばれる。手順:
//   1. メモリを走査する（旧形式: project + user を個別に走査 / 構造化: scanAutoMemorySnapshot で
//      team も含めて一括走査し、ツリーのスナップショットを作る）。
//   2. クエリが空・文書が無い・limit<=0 なら空結果（構造化なら目次ツリーだけ）を返す。
//   3. config があれば:
//      a. 候補を作り、onFastResult で高速結果を先に公開する（構造化では「履歴にある本文が古い文書」と
//         「強い一致」だけを最大 2 件）。
//      b. 実験フラグ有効時、一意の強い一致で、かつ全候補中で一致がそれ 1 件だけ、本文が履歴に無く、
//         再読込でも変わっていなければ、selector を省略して高速結果を返す。
//      c. それ以外はモデルの selector で選び、構造化モードでは読み直してから結果を作る。
//      d. 失敗・タイムアウト（AbortError）時はログを出してヒューリスティックへフォールバックする。
//   4. 中断済みなら空結果。そうでなければヒューリスティックの結果を返す。
export async function resolveRelevantAutoMemoryPromptForQuery(
  projectRoot: string,
  query: string,
  options: ResolveRelevantAutoMemoryPromptOptions = {},
): Promise<RelevantAutoMemoryPromptResult> {
  const t0 = Date.now();
  const legacy =
    (options.config?.getMemoryRecallMode?.() ?? 'legacy') === 'legacy';
  const teamMemoryEnabled = options.config?.getTeamMemoryEnabled?.() ?? false;
  const projectMemoryOwner = options.config?.getProjectMemoryOwner?.();
  const snapshot = legacy
    ? await Promise.all([
        scanAllAutoMemoryTopicDocuments(
          projectRoot,
          options.documentCache,
          options.config?.isTrustedFolder?.() ?? false,
          // Recall must not lose every scope to one unlistable root; forget
          // keeps the default strict scan because it deletes on the result.
          // （リコールは、1 つの列挙不能なルートのせいで全スコープを失ってはならない。forget は
          // 結果に基づいて削除を行うので、既定の厳格な走査のままにしている。）
          true,
          projectMemoryOwner,
        ),
        scanAllUserAutoMemoryTopicDocuments(options.documentCache).catch(
          (error: unknown) => {
            debugLogger.warn(
              `User-level auto-memory scan failed; project-level recall continues: ${error instanceof Error ? error.message : String(error)}`,
            );
            return [];
          },
        ),
      ]).then(([projectDocs, userDocs]) => {
        const sourceStatus: MemorySourceStatus = {
          requestedScopes: ['project', 'user'],
          searchedScopes: ['project', 'user'],
          unavailableScopes: [],
          complete: true,
          incompleteScopes: [],
        };
        return {
          docs: [...projectDocs, ...userDocs],
          sourceStatus,
        };
      })
    : await scanAutoMemorySnapshot(projectRoot, {
        scopes: teamMemoryEnabled ? [...AUTO_MEMORY_SCOPES] : undefined,
        teamMemoryEnabled,
        trustedProject: options.config?.isTrustedFolder?.() ?? false,
        projectMemoryOwner,
        // Match the legacy branch's uncapped universe: capping here would
        // drop the oldest memories from every structured recall surface.
        // （旧形式分岐の上限なしの範囲に合わせる: ここで上限を設けると、構造化リコールのすべての
        // 表示面から最も古いメモリが落ちてしまう。）
        uncapped: true,
        documentCache: options.documentCache,
      });
  const scanDurationMs = Date.now() - t0;
  let fastDurationMs = 0;
  let selectorDurationMs = 0;
  let selectorStartedAt: number | undefined;
  const timings = () => ({
    scanDurationMs,
    fastDurationMs,
    selectorDurationMs,
  });
  const bodyPresentVersions = options.config
    ?.getMemoryManager?.()
    .getBodyPresentVersionsInHistory();
  const docs = legacy
    ? filterExcludedAutoMemoryDocuments(
        snapshot.docs,
        options.excludedFilePaths,
      )
    : snapshot.docs;
  const treeSnapshot = legacy
    ? undefined
    : createAutoMemoryTreeSnapshot(docs, snapshot.sourceStatus);
  const limit = legacy
    ? (options.limit ?? MAX_RELEVANT_DOCS)
    : Math.min(options.limit ?? MAX_RELEVANT_DOCS, MAX_RELEVANT_DOCS);

  if (query.trim().length === 0 || docs.length === 0 || limit <= 0) {
    const result = createRecallResult(
      treeSnapshot,
      [],
      'none',
      bodyPresentVersions,
      legacy,
    );
    if (!legacy && options.onFastResult && !options.abortSignal?.aborted) {
      options.onFastResult(result);
    }
    logRecallResult(
      options.config,
      options.abortSignal,
      query.length,
      docs.length,
      result,
      t0,
      timings(),
      // Short circuit: the selector was never reached, so this recall made no
      // skip decision and must not enter the control series as `false`.
      // （短絡: selector には到達していないので、このリコールはスキップの判断をしておらず、
      // `false` として対照系列に入ってはならない。）
      false,
    );
    return result;
  }

  let fallbackDocs: ScannedAutoMemoryDocument[] | undefined;
  if (options.config) {
    try {
      const fastStartedAt = Date.now();
      const skipGateEnabled =
        !legacy && isSkipSelectorOnUniqueStrongHitEnabled();
      const candidates = selectModelCandidateDocuments(
        query,
        docs,
        options.recentTools ?? [],
        limit,
        !legacy,
      );
      fallbackDocs = candidates.fallbackDocs;
      // Publish the deterministic candidates before blocking on the selector
      // round trip. `fallbackDocs` is already lexically ranked and already has
      // active-tool noise filtered out by selectModelCandidateDocuments.
      // （selector の往復を待つ前に、決定的な候補を公開する。`fallbackDocs` は既に語彙で順位付け
      // されており、selectModelCandidateDocuments によって使用中ツールのノイズも除去済み。）
      let publishedFast: RelevantAutoMemoryPromptResult | undefined;
      let fastCandidateCount = 0;
      if (options.onFastResult && !options.abortSignal?.aborted) {
        const fastDocs = legacy
          ? fallbackDocs.slice(0, MAX_FAST_RECALL_DOCS)
          : [
              ...fallbackDocs.filter((doc) =>
                hasStaleBodyInHistory(doc, bodyPresentVersions),
              ),
              ...fallbackDocs.filter(
                (doc) =>
                  !hasStaleBodyInHistory(doc, bodyPresentVersions) &&
                  isStrongFastMatch(query, doc),
              ),
            ].slice(0, MAX_FAST_RECALL_DOCS);
        fastCandidateCount = fastDocs.length;
        if (!legacy || fastDocs.length > 0) {
          publishedFast = createRecallResult(
            treeSnapshot,
            fastDocs,
            fastDocs.length > 0 ? 'heuristic' : 'none',
            bodyPresentVersions,
            legacy,
          );
          options.onFastResult(publishedFast);
        }
      }
      fastDurationMs = Date.now() - fastStartedAt;
      // Count before rendering: a second candidate trimmed by the prompt
      // budget must not turn an ambiguous recall into a selector skip.
      // （描画前に数える: プロンプト予算で削られた 2 件目の候補があるのに、曖昧なリコールを
      // selector スキップにしてはならない。）
      const uniqueStrongHit = publishedFast?.selectedDocs[0];
      if (
        skipGateEnabled &&
        fastCandidateCount === 1 &&
        publishedFast?.selectedDocs.length === 1 &&
        uniqueStrongHit !== undefined &&
        // Strict arm: this match decides whether the selector runs at all, so
        // it may not rest on a coincidental inner substring.
        // （厳格版: この一致が selector を実行するかどうかを決めるので、偶然の部分文字列一致に
        // 頼ってはならない。）
        matchesTitleOrKeyword(query, uniqueStrongHit, true) &&
        !bodyPresentVersions?.has(toAutoMemoryRef(uniqueStrongHit)) &&
        !options.abortSignal?.aborted &&
        // Count ranking and strict matches across the full selector pool,
        // including CJK-adjacent short keywords in the recent reserve.
        // （順位付け用と厳格版の一致を、最近の予約枠にある CJK に隣接した短いキーワードも含めて、
        // selector の候補全体で数える。）
        // 【補足】この条件の後半では、ディスクから再読込（reread）して mtime が変わっていないことを確かめ、
        // その後にもう一度 bodyPresentVersions と中断を確認する。await の間に状態が変わりうるため。
        candidates.modelCandidates.filter(
          (doc) =>
            matchesTitleOrKeyword(query, doc) ||
            matchesTitleOrKeyword(query, doc, true),
        ).length === 1 &&
        (
          await rereadSelectedDocuments([uniqueStrongHit], projectMemoryOwner)
        )[0]?.mtimeMs === uniqueStrongHit.mtimeMs &&
        !bodyPresentVersions?.has(toAutoMemoryRef(uniqueStrongHit)) &&
        !options.abortSignal?.aborted
      ) {
        const result: RelevantAutoMemoryPromptResult = {
          ...publishedFast,
          selectorSkipped: true,
        };
        logRecallResult(
          options.config,
          options.abortSignal,
          query.length,
          docs.length,
          result,
          t0,
          timings(),
          // This is the deliberate skip the field exists to report.
          // （これは、このフィールドが報告するために存在する、意図的なスキップである。）
          true,
        );
        return result;
      }
      selectorStartedAt = Date.now();
      const modelSelectedDocs = await selectRelevantAutoMemoryDocumentsByModel(
        options.config,
        query,
        candidates.modelCandidates,
        limit,
        options.recentTools ?? [],
        options.abortSignal,
      );
      selectorDurationMs = Date.now() - selectorStartedAt;
      const selectedDocs = legacy
        ? modelSelectedDocs
        : await rereadSelectedDocuments(modelSelectedDocs, projectMemoryOwner);
      const strategy: RelevantAutoMemoryPromptResult['strategy'] =
        selectedDocs.length > 0 ? 'model' : 'none';
      const result = createRecallResult(
        treeSnapshot,
        selectedDocs,
        strategy,
        bodyPresentVersions,
        legacy,
      );
      logRecallResult(
        options.config,
        options.abortSignal,
        query.length,
        docs.length,
        result,
        t0,
        timings(),
        // The selector ran, so `false` is a genuine control sample.
        // （selector が実行されたので、`false` は本物の対照サンプルである。）
        true,
      );
      return result;
    } catch (error) {
      if (selectorStartedAt !== undefined && selectorDurationMs === 0) {
        selectorDurationMs = Date.now() - selectorStartedAt;
      }
      if (error instanceof DOMException && error.name === 'AbortError') {
        if (options.abortSignal?.aborted) {
          debugLogger.debug('Model-driven auto-memory recall aborted.');
        } else {
          debugLogger.debug(
            'Model-driven auto-memory recall timed out; using heuristic fallback.',
          );
        }
      } else {
        debugLogger.warn(
          'Model-driven auto-memory recall failed; using heuristic fallback.',
          error,
        );
      }
    }
  }

  if (options.abortSignal?.aborted) {
    return {
      ...(treeSnapshot ? { treeSnapshot } : {}),
      focusedPrompt: '',
      prompt: '',
      selectedDocs: [],
      strategy: 'none',
    };
  }

  const isActiveToolNoise = createActiveToolUsageFilter(
    options.recentTools ?? [],
    !legacy,
  );
  const selectedDocs =
    fallbackDocs ??
    selectRelevantAutoMemoryDocuments(
      query,
      docs.filter((doc) => !isActiveToolNoise(doc)),
      limit,
      !legacy,
    );
  const freshSelectedDocs = legacy
    ? selectedDocs
    : await rereadSelectedDocuments(selectedDocs, projectMemoryOwner);
  const strategy: RelevantAutoMemoryPromptResult['strategy'] =
    freshSelectedDocs.length > 0 ? 'heuristic' : 'none';
  const result = createRecallResult(
    treeSnapshot,
    freshSelectedDocs,
    strategy,
    bodyPresentVersions,
    legacy,
  );
  logRecallResult(
    options.config,
    options.abortSignal,
    query.length,
    docs.length,
    result,
    t0,
    timings(),
    // Heuristic fallback. `selectorStartedAt` is set the instant the selector
    // is entered, so it separates "the selector ran and then failed" — a real
    // control sample, `false` is correct — from a throw before it was reached,
    // which made no skip decision and must stay off the series.
    // （ヒューリスティックへのフォールバック。`selectorStartedAt` は selector に入った瞬間に設定される
    // ので、「selector が実行されてから失敗した」— 本物の対照サンプルで `false` が正しい — と、
    // selector に到達する前に例外が投げられた — スキップの判断をしておらず系列に入れてはならない — を
    // 区別できる。）
    selectorStartedAt !== undefined,
  );
  return result;
}
