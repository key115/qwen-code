/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { selectRelevantAutoMemoryDocuments } from './recall.js';
import type { ScannedAutoMemoryDocument } from './scan.js';
import type { AutoMemoryType } from './types.js';

// 【補足】このファイルの役割: recall.ts の決定的リコール（selectRelevantAutoMemoryDocuments:
// LLM を使わない語彙一致ベースのスコアリング）の品質を、ラベル付きコーパス
// （__fixtures__/auto-memory-recall-eval.json）で数値評価する評価（eval）型テスト。
// 変更前のスコアラーを凍結コピーとして本ファイル内に保持し、新旧を同じコーパスで比較して
// 「英語の Recall@5 と該当なし判定の精度が劣化していない」ことをロールアウトの条件にしている。
// 関連: recall-delivery-eval.test.ts（配信タイミングの評価）、recall.test.ts（個別の振る舞いの契約）。

/**
 * Measurement harness for the deterministic recall path.
 *
 * RFC #7040 gates the multilingual precision change on evidence that English
 * Recall@5 and no-result precision do not regress. Behavioural assertions in
 * `recall.test.ts` pin individual contracts but cannot answer that question,
 * because "no regression" is a statement about the *previous* scorer. This
 * file therefore keeps a frozen copy of the pre-change scorer as a reference
 * implementation and scores both over one labeled corpus.
 *
 * Only the deterministic selector is measured. The model selector is the
 * normal precision gate and is exercised by the mocked cases in
 * `recall.test.ts`; active-tool noise filtering and model-candidate bounding
 * likewise stay in that file, since neither is reachable from the pure
 * scoring function evaluated here.
 *
 * 日本語
 * 決定的リコール経路の計測ハーネス。
 *
 * RFC #7040 は、多言語対応の精度変更を出す条件として「英語の Recall@5 と該当なし（no-result）の
 * 精度が劣化しない」ことの証拠を求めている。`recall.test.ts` の振る舞いアサーションは個々の
 * 契約を固定するが、この問いには答えられない。「劣化しない」とは *以前の* スコアラーとの比較に
 * 関する主張だからだ。そこでこのファイルは、変更前のスコアラーを参照実装として凍結コピーで
 * 保持し、1 つのラベル付きコーパスで両者を採点する。
 *
 * 計測するのは決定的セレクターだけ。モデルセレクターは通常の精度ゲートであり、`recall.test.ts` の
 * モックされたケースで検証される。使用中ツールのノイズ除去やモデル候補数の上限も同様にあちらに
 * 残す。どちらもここで評価する純粋なスコアリング関数からは到達できないため。
 */

const fixtureUrl = new URL(
  './__fixtures__/auto-memory-recall-eval.json',
  import.meta.url,
);

const RECALL_AT = 5;

// 【補足】コーパスの問い合わせ区分。`as const` で各要素をリテラル型にし、下の EvalCategory で
// 「Set の要素型」を infer で取り出して 'english' | 'chinese' | ... のユニオン型にしている。
// （Java で言えば enum の値一覧から型を作るような使い方。）
const categories = new Set([
  'english',
  'chinese',
  'japanese',
  'korean',
  'mixed',
  'nfkc',
  'body-only',
  'semantic-no-lexical',
  'other-script',
  'no-result',
] as const);

type EvalCategory = typeof categories extends Set<infer T> ? T : never;

interface EvalDoc {
  id: string;
  type: AutoMemoryType;
  title: string;
  description: string;
  body: string;
}

interface EvalCase {
  id: string;
  category: EvalCategory;
  query: string;
  relevantIds: string[];
  expectedTopId?: string;
}

interface EvalFixture {
  docs: EvalDoc[];
  cases: EvalCase[];
}

interface EvalSummary {
  cases: number;
  recallCases: number;
  recallAt5: number | null;
  top1Cases: number;
  top1Accuracy: number | null;
  labeledNoResultCases: number;
  /**
   * Of the cases where the scorer stayed silent, how many were genuinely
   * unanswerable. Only meaningful over a slice that mixes answerable and
   * unanswerable cases — over a no-result-only slice it is 100% by
   * construction, which is why the gate below uses `noResultRecall`.
   *
   * 日本語
   * スコアラーが何も返さなかったケースのうち、本当に回答不能だったものの割合。回答可能と
   * 回答不能が混ざった区分でのみ意味を持つ — 該当なしだけの区分では構造上 100% になるので、
   * 下のゲートでは `noResultRecall` を使う。
   */
  noResultPrecision: number | null;
  /**
   * Of the labeled no-result cases, how many the scorer correctly answered
   * with nothing. This is the false-positive metric: a scorer that returns
   * filler documents for an unmatched query scores 0 here.
   *
   * 日本語
   * 「該当なし」とラベル付けされたケースのうち、スコアラーが正しく何も返さなかった割合。
   * これは誤検知（false positive）の指標であり、一致しない問い合わせに対して穴埋めの文書を
   * 返すスコアラーはここで 0 点になる。
   */
  noResultRecall: number | null;
  maxSelectedDocs: number;
}

type Selector = (
  query: string,
  docs: ScannedAutoMemoryDocument[],
  limit?: number,
) => ScannedAutoMemoryDocument[];

/* -------------------------------------------------------------------------
 * Frozen pre-#8716 reference scorer.
 *
 * Copied verbatim from `recall.ts` at the merge-base of this branch. It is
 * intentionally duplicated rather than imported: it must keep describing the
 * old behaviour even after `recall.ts` changes, otherwise the "before" column
 * silently tracks the "after" one and the gate stops meaning anything.
 *
 * 日本語
 * #8716 より前の参照スコアラー（凍結版）。
 *
 * このブランチのマージベース時点の `recall.ts` から一字一句そのままコピーしたもの。import せず
 * 意図的に複製している: `recall.ts` が変わった後も古い振る舞いを表し続けなければならない。
 * そうでないと「before」列が知らぬ間に「after」列を追従してしまい、ゲートが意味を失う。
 * 【補足】旧スコアラーの仕組み: 英小文字・数字の 3 文字以上の連続だけをトークンとし、
 * 文書（type + title + description + body）に部分一致すれば +2、type ごとのキーワードに一致すれば +1、
 * 本文が空でなければ +1。スコア 0 の文書は除外し、スコア降順・type 名昇順で上位 limit 件を返す。
 * そのため日本語・中国語・韓国語などはトークンが作られず、常に何も返さない。
 * ---------------------------------------------------------------------- */

const BASELINE_TYPE_KEYWORDS: Record<string, string[]> = {
  user: ['user', 'preference', 'preferences', 'background', 'role', 'terse'],
  feedback: ['feedback', 'rule', 'rules', 'avoid', 'style', 'summary'],
  project: ['project', 'goal', 'goals', 'incident', 'deadline', 'release'],
  reference: ['reference', 'dashboard', 'ticket', 'docs', 'doc', 'link'],
};

function baselineNormalizeBody(body: string): string {
  const trimmed = body.trim();
  return trimmed === '_No entries yet._' ? '' : trimmed;
}

function baselineTokenize(text: string): string[] {
  return Array.from(
    new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .map((token) => token.trim())
        .filter((token) => token.length >= 3),
    ),
  );
}

function baselineScoreDocument(
  queryTokens: string[],
  doc: ScannedAutoMemoryDocument,
): number {
  const normalizedBody = baselineNormalizeBody(doc.body);
  const haystack = [doc.type, doc.title, doc.description, normalizedBody]
    .join(' ')
    .toLowerCase();

  let score = 0;
  for (const token of queryTokens) {
    if (haystack.includes(token)) {
      score += 2;
    }
    if (BASELINE_TYPE_KEYWORDS[doc.type]?.includes(token)) {
      score += 1;
    }
  }

  if (normalizedBody.length > 0) {
    score += 1;
  }

  return score;
}

const baselineSelectRelevantAutoMemoryDocuments: Selector = (
  query,
  docs,
  limit = RECALL_AT,
) => {
  const queryTokens = baselineTokenize(query);
  if (queryTokens.length === 0) {
    return [];
  }

  return docs
    .map((doc) => ({ doc, score: baselineScoreDocument(queryTokens, doc) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.doc.type.localeCompare(b.doc.type))
    .slice(0, limit)
    .map(({ doc }) => doc);
};

/* ---------------------------------------------------------------------- */

// 【補足】型ガード関数: 戻り値型 `value is Record<string, unknown>` により、true を返した分岐では
// TypeScript が value をその型として扱う（Java の instanceof 後の暗黙キャストに近い）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】フィクスチャを読み込み、構造の健全性（ID の一意性、未知の区分が無いこと、存在しない
// 文書への参照が無いこと、該当なしケースに expectedTopId が無いこと）を検査してから返す。
// フィクスチャの誤りで評価結果が無意味になるのを防ぐ。
function loadFixture(): EvalFixture {
  const parsed: unknown = JSON.parse(readFileSync(fixtureUrl, 'utf8'));
  if (!isRecord(parsed)) {
    throw new Error('recall evaluation fixture must be an object');
  }
  const { docs, cases } = parsed as unknown as EvalFixture;
  if (!Array.isArray(docs) || !Array.isArray(cases)) {
    throw new Error('recall evaluation fixture must define docs and cases');
  }

  const docIds = new Set(docs.map((doc) => doc.id));
  if (docIds.size !== docs.length) {
    throw new Error('recall evaluation fixture must use unique doc IDs');
  }

  const caseIds = new Set(cases.map((testCase) => testCase.id));
  if (caseIds.size !== cases.length) {
    throw new Error('recall evaluation fixture must use unique case IDs');
  }

  for (const testCase of cases) {
    if (!categories.has(testCase.category)) {
      throw new Error(`unknown category on case ${testCase.id}`);
    }
    for (const id of [
      ...testCase.relevantIds,
      ...(testCase.expectedTopId ? [testCase.expectedTopId] : []),
    ]) {
      if (!docIds.has(id)) {
        throw new Error(`case ${testCase.id} references unknown doc ${id}`);
      }
    }
    if (testCase.expectedTopId && testCase.relevantIds.length === 0) {
      throw new Error(`case ${testCase.id} expects a top doc but is no-result`);
    }
  }

  return { docs, cases };
}

/**
 * Fixed mtime for every document: recency must not influence the
 * deterministic scorer, so a shared value keeps the corpus order-stable.
 *
 * 日本語
 * すべての文書に固定の mtime を与える: 新しさ（recency）が決定的スコアラーに影響してはならないので、
 * 共通の値にしてコーパスの順序を安定させる。
 */
function toScannedDocs(docs: EvalDoc[]): ScannedAutoMemoryDocument[] {
  return docs.map((doc) => ({
    scope: 'project',
    type: doc.type,
    filePath: `/memory/${doc.id}.md`,
    relativePath: `${doc.id}.md`,
    filename: `${doc.id}.md`,
    title: doc.title,
    description: doc.description,
    category: 'uncategorized',
    keywords: [],
    usageScenarios: [],
    body: doc.body,
    mtimeMs: 1,
  }));
}

function docIdOf(doc: ScannedAutoMemoryDocument): string {
  return doc.filename.replace(/\.md$/, '');
}

// 【補足】指定のセレクターでコーパス（filter で絞り込み可）を採点し、指標を集計する。
//   - recallAt5: 回答可能なケースごとに「関連文書のうち上位 5 件に入った割合」を平均
//   - top1Accuracy: expectedTopId があるケースで、1 位がそれと一致した割合
//   - noResultPrecision / noResultRecall: 上の EvalSummary の説明を参照
//   - maxSelectedDocs: 1 ケースで返した最大件数（上限 RECALL_AT を超えないことの確認用）
function evaluate(
  fixture: EvalFixture,
  selector: Selector,
  filter: (testCase: EvalCase) => boolean = () => true,
): EvalSummary {
  const scannedDocs = toScannedDocs(fixture.docs);
  const cases = fixture.cases.filter(filter);

  let recallTotal = 0;
  let recallCases = 0;
  let top1Hits = 0;
  let top1Cases = 0;
  let correctNoResultPredictions = 0;
  let noResultPredictions = 0;
  let labeledNoResultCases = 0;
  let correctlySilentNoResultCases = 0;
  let maxSelectedDocs = 0;

  for (const testCase of cases) {
    const selected = selector(testCase.query, scannedDocs, RECALL_AT);
    const selectedIds = selected.map(docIdOf);
    maxSelectedDocs = Math.max(maxSelectedDocs, selected.length);

    if (testCase.relevantIds.length > 0) {
      const hits = testCase.relevantIds.filter((id) =>
        selectedIds.slice(0, RECALL_AT).includes(id),
      ).length;
      recallTotal += hits / testCase.relevantIds.length;
      recallCases += 1;
    } else {
      labeledNoResultCases += 1;
      if (selected.length === 0) {
        correctlySilentNoResultCases += 1;
      }
    }

    if (testCase.expectedTopId) {
      top1Hits += selectedIds[0] === testCase.expectedTopId ? 1 : 0;
      top1Cases += 1;
    }

    if (selected.length === 0) {
      noResultPredictions += 1;
      correctNoResultPredictions += testCase.relevantIds.length === 0 ? 1 : 0;
    }
  }

  // `null` means "not applicable to this slice" so an inapplicable metric
  // reads as n/a rather than as a 0% failure.
  // （`null` は「この区分には該当しない」を意味し、該当しない指標が 0% の失敗ではなく
  // n/a として読めるようにする。）
  return {
    cases: cases.length,
    recallCases,
    recallAt5: recallCases === 0 ? null : recallTotal / recallCases,
    top1Cases,
    top1Accuracy: top1Cases === 0 ? null : top1Hits / top1Cases,
    labeledNoResultCases,
    noResultPrecision:
      noResultPredictions === 0
        ? null
        : correctNoResultPredictions / noResultPredictions,
    noResultRecall:
      labeledNoResultCases === 0
        ? null
        : correctlySilentNoResultCases / labeledNoResultCases,
    maxSelectedDocs,
  };
}

const isEnglish = (testCase: EvalCase) => testCase.category === 'english';
/**
 * Answerable queries that share no token with their labeled document. The
 * scorer requires a lexical match before it returns anything, so it cannot
 * serve this slice by design — the model selector is the path that covers it.
 * The slice exists to keep that cost measured and visible rather than absent
 * from the corpus, and it is excluded from the quality floor below because a
 * floor over cases the deterministic path is not meant to answer would only
 * measure how many of them the corpus happens to contain.
 *
 * 日本語
 * 回答可能だが、ラベル付けされた文書と共通のトークンを持たない問い合わせ。スコアラーは何かを
 * 返す前に語彙の一致を必要とするので、設計上この区分には対応できない — これをカバーするのは
 * モデルセレクターの経路である。この区分は、そのコストをコーパスから消さずに計測・可視化し続ける
 * ために存在する。下の品質下限からは除外する。決定的経路が答えることを意図していないケースに
 * 下限を設けても、コーパスにそれがたまたま何件含まれるかを測るだけになるからだ。
 */
const isSemanticNoLexical = (testCase: EvalCase) =>
  testCase.category === 'semantic-no-lexical';
/**
 * Alphabetic scripts outside ASCII and CJK — Cyrillic, Greek, and accented
 * Latin here. The pre-change tokenizer kept only `[a-z0-9]{3,}` runs, so
 * these queries produced no tokens at all and the deterministic path was
 * unconditionally silent; the shipped tokenizer keeps whole non-CJK letter
 * runs instead.
 *
 * 日本語
 * ASCII と CJK 以外のアルファベット系文字 — ここではキリル文字、ギリシャ文字、アクセント付き
 * ラテン文字。変更前のトークナイザーは `[a-z0-9]{3,}` の連続だけを残していたので、これらの
 * 問い合わせではトークンが一つも作られず、決定的経路は無条件に沈黙していた。出荷済みの
 * トークナイザーは代わりに、CJK 以外の文字の連続をまるごと残す。
 */
const isOtherScript = (testCase: EvalCase) =>
  testCase.category === 'other-script';
const isCjk = (testCase: EvalCase) =>
  testCase.category === 'chinese' ||
  testCase.category === 'japanese' ||
  testCase.category === 'korean';
/** Queries that mix scripts, including the full-width NFKC cases. （複数の文字体系が混在する問い合わせ。全角文字を NFKC 正規化するケースを含む） */
const isMixed = (testCase: EvalCase) =>
  testCase.category === 'mixed' || testCase.category === 'nfkc';

function formatPercent(value: number | null): string {
  return value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`;
}

/**
 * Expected Recall@5 of a scorer that ignores the query and returns five
 * documents drawn uniformly at random from the corpus. Each labeled document
 * has a `RECALL_AT / corpusSize` chance of being among them, so the expected
 * per-case recall — and therefore the mean over any slice — is that ratio.
 *
 * Printed beside the measured columns because a small corpus flatters the
 * headline: on a pool this size "100% Recall@5" is a much weaker statement
 * than it reads, and a reader comparing designs needs the floor to calibrate
 * against. It is exact rather than sampled, so the table stays deterministic.
 *
 * 日本語
 * 問い合わせを無視し、コーパスから一様ランダムに 5 文書を返すスコアラーの Recall@5 の期待値。
 * ラベル付けされた各文書がその中に入る確率は `RECALL_AT / corpusSize` なので、ケースごとの
 * 期待リコール — したがって任意の区分での平均 — はその比になる。
 *
 * 計測値の列の横に表示するのは、小さなコーパスは見出しの数値を良く見せてしまうからだ: この規模の
 * プールでは「Recall@5 が 100%」は読んだ印象よりずっと弱い主張であり、設計を比較する読者には
 * 基準となる下限が必要になる。サンプリングではなく厳密値なので、表は決定的なまま保たれる。
 */
function randomBaselineRecallAt5(corpusSize: number): number {
  return corpusSize === 0 ? 0 : Math.min(1, RECALL_AT / corpusSize);
}

describe('auto-memory recall evaluation', () => {
  // 【補足】コーパスのケース数が 30〜60 件の範囲にあり、すべての区分を網羅していることを検証する
  // （評価の前提条件。区分が欠けると、その言語の劣化を検出できなくなる）。
  it('loads a labeled corpus covering every required category', () => {
    const fixture = loadFixture();
    expect(fixture.cases.length).toBeGreaterThanOrEqual(30);
    expect(fixture.cases.length).toBeLessThanOrEqual(60);
    expect(new Set(fixture.cases.map((testCase) => testCase.category))).toEqual(
      categories,
    );
  });

  /**
   * The floors carry deliberate headroom: this is an evaluation, not a
   * behavioural contract. One known top-1 miss is expected and correct —
   * `body-only-owner-approval` ("owner approval") ranks `en-owner` first
   * because "owner" is a substring of "ownership" in that document's title,
   * and a title match outranks the body match in `en-rollback`. Tighten the
   * scorer if that ordering is ever judged wrong; do not relabel the case.
   *
   * 日本語
   * 下限値には意図的に余裕を持たせている: これは評価であって振る舞いの契約ではない。既知の top-1
   * ミスが 1 件あるが、これは想定どおりで正しい — `body-only-owner-approval`（"owner approval"）は
   * `en-owner` を 1 位にする。その文書のタイトル中の "ownership" に "owner" が部分文字列として含まれ、
   * タイトルの一致が `en-rollback` の本文の一致より上位になるからだ。その順位付けが誤りと判断される
   * ことがあればスコアラーを改善すること。ケースのラベルを付け替えてはならない。
   */
  it('holds the multilingual quality floor', () => {
    // Excludes the semantic-no-lexical slice: those cases are labeled
    // answerable but are unreachable without a lexical match, so counting
    // them here would turn a deliberate design boundary into a moving floor.
    // Their cost is measured by the test below instead.
    //
    // 日本語
    // semantic-no-lexical の区分は除外する: これらのケースは回答可能とラベル付けされているが、
    // 語彙の一致なしには到達できない。ここで数えると、意図的な設計上の境界を変動する下限に
    // 変えてしまう。そのコストは代わりに下のテストで計測する。
    // 【補足】検証する下限: Recall@5 ≥ 90%、top-1 正解率 ≥ 85%、該当なしの精度・再現率ともに 100%、
    // 返す件数は最大 5 件。
    const summary = evaluate(
      loadFixture(),
      selectRelevantAutoMemoryDocuments,
      (testCase) => !isSemanticNoLexical(testCase),
    );
    expect(summary.recallAt5).toBeGreaterThanOrEqual(0.9);
    expect(summary.top1Accuracy).toBeGreaterThanOrEqual(0.85);
    expect(summary.noResultPrecision).toBe(1);
    expect(summary.noResultRecall).toBe(1);
    expect(summary.maxSelectedDocs).toBeLessThanOrEqual(RECALL_AT);
  });

  /**
   * Records the price of "no lexical match, no score". These queries are
   * genuinely answerable — a human, and the model selector, would pick the
   * labeled document — and the deterministic scorer returns nothing for all
   * of them. Two consequences follow that the headline numbers do not show:
   * on a tool-free turn the fast path delivers nothing here, and the
   * selector-failure fallback is silent here too.
   *
   * If a future scorer change starts answering part of this slice, this test
   * fails. That is the intended signal: raise the number, do not delete the
   * cases or move them to `no-result`.
   *
   * 日本語
   * 「語彙の一致が無ければスコアも無い」ことの代償を記録する。これらの問い合わせは本当に
   * 回答可能だ — 人間もモデルセレクターもラベル付けされた文書を選ぶだろう — が、決定的スコアラーは
   * そのすべてに何も返さない。見出しの数値には現れない 2 つの帰結がある: ツールを使わないターンでは
   * ここで fast 経路が何も配信しないこと、そしてセレクター失敗時のフォールバックもここでは沈黙すること。
   *
   * 将来のスコアラー変更がこの区分の一部に答え始めたら、このテストは失敗する。それが意図した
   * シグナルである: 数値を引き上げること。ケースを削除したり `no-result` に移したりしてはならない。
   */
  it('records the deterministic path as silent on semantic-only queries', () => {
    const summary = evaluate(
      loadFixture(),
      selectRelevantAutoMemoryDocuments,
      isSemanticNoLexical,
    );

    expect(summary.recallCases).toBeGreaterThanOrEqual(3);
    expect(summary.recallAt5).toBe(0);
    expect(summary.maxSelectedDocs).toBe(0);
  });

  // 【補足】英語の区分で、新スコアラーの Recall@5 と top-1 正解率が旧スコアラー以上であることを検証
  // （RFC #7040 のロールアウト条件そのもの）。末尾の `!` は null でないことを示す非 null アサーション。
  it('does not regress English Recall@5 against the pre-change scorer', () => {
    const fixture = loadFixture();
    const before = evaluate(
      fixture,
      baselineSelectRelevantAutoMemoryDocuments,
      isEnglish,
    );
    const after = evaluate(
      fixture,
      selectRelevantAutoMemoryDocuments,
      isEnglish,
    );

    expect(before.recallCases).toBeGreaterThan(0);
    expect(after.recallAt5!).toBeGreaterThanOrEqual(before.recallAt5!);
    expect(after.top1Accuracy!).toBeGreaterThanOrEqual(before.top1Accuracy!);
  });

  // 【補足】該当なしの扱い（無関係な文書を返さないこと）が旧スコアラーより悪化していないことを検証。
  it('does not regress no-result handling against the pre-change scorer', () => {
    const fixture = loadFixture();
    const before = evaluate(fixture, baselineSelectRelevantAutoMemoryDocuments);
    const after = evaluate(fixture, selectRelevantAutoMemoryDocuments);

    // Measured over the whole corpus. Restricting to the no-result cases
    // would make precision 100% for any scorer that ever stays silent.
    // （コーパス全体で計測する。該当なしのケースだけに絞ると、一度でも沈黙するスコアラーなら
    // どれでも精度が 100% になってしまう。）
    expect(before.labeledNoResultCases).toBeGreaterThan(0);
    expect(after.noResultRecall!).toBeGreaterThanOrEqual(
      before.noResultRecall!,
    );
    expect(after.noResultPrecision!).toBeGreaterThanOrEqual(
      before.noResultPrecision!,
    );
  });

  // 【補足】合否判定ではなく、区分（全体・英語・CJK・混在・その他の文字・意味のみ）ごとの
  // 新旧比較表を Markdown 形式で console に出力するレポート用テスト。
  // lines.splice(2, 0, ...) は配列の位置 2 に要素を挿入する（削除 0 件）。
  it('reports the before/after rollout-gate table', () => {
    const fixture = loadFixture();
    const rows = [
      ['overall', () => true],
      ['english', isEnglish],
      ['cjk', isCjk],
      ['mixed', isMixed],
      ['other-script', isOtherScript],
      ['semantic-no-lexical', isSemanticNoLexical],
    ] as const;

    const lines = [
      '',
      'RFC #7040 rollout gate — deterministic recall path',
      '',
      '| slice | metric | before | after |',
      '| --- | --- | --- | --- |',
    ];

    const randomFloor = randomBaselineRecallAt5(fixture.docs.length);
    lines.splice(
      2,
      0,
      `corpus: ${fixture.docs.length} documents, ${fixture.cases.length} cases — a query-blind random scorer returning ${RECALL_AT} documents scores ${formatPercent(randomFloor)} Recall@5 on this pool`,
      '',
    );

    for (const [label, filter] of rows) {
      const before = evaluate(
        fixture,
        baselineSelectRelevantAutoMemoryDocuments,
        filter,
      );
      const after = evaluate(
        fixture,
        selectRelevantAutoMemoryDocuments,
        filter,
      );
      const metrics: Array<[string, number | null, number | null]> = [
        ['Recall@5', before.recallAt5, after.recallAt5],
        ['top-1 accuracy', before.top1Accuracy, after.top1Accuracy],
        [
          'no-result precision',
          before.noResultPrecision,
          after.noResultPrecision,
        ],
        ['no-result recall', before.noResultRecall, after.noResultRecall],
      ];
      for (const [metric, beforeValue, afterValue] of metrics) {
        lines.push(
          `| ${label} (n=${before.cases}) | ${metric} | ${formatPercent(beforeValue)} | ${formatPercent(afterValue)} |`,
        );
      }
    }

    console.log(lines.join('\n'));
    expect(lines.length).toBeGreaterThan(5);
  });

  /**
   * Guards the headline against a corpus so small that Recall@5 is nearly
   * free. This is a property of the fixture, not of the scorer: shrink the
   * corpus far enough and every metric approaches 100% for any design.
   *
   * 日本語
   * コーパスが小さすぎて Recall@5 がほぼタダで取れてしまう状態から、見出しの数値を守る。これは
   * スコアラーではなくフィクスチャの性質である: コーパスを十分小さくすれば、どんな設計でも
   * すべての指標が 100% に近づく。
   * 【補足】ランダム基準が 25% 以下（= 文書数 20 以上）で、実測 Recall@5 がその 3 倍を超えることを検証する。
   */
  it('keeps the corpus large enough for Recall@5 to discriminate', () => {
    const fixture = loadFixture();
    const randomFloor = randomBaselineRecallAt5(fixture.docs.length);

    expect(randomFloor).toBeLessThanOrEqual(0.25);
    const after = evaluate(
      fixture,
      selectRelevantAutoMemoryDocuments,
      (testCase) => !isSemanticNoLexical(testCase),
    );
    expect(after.recallAt5!).toBeGreaterThan(randomFloor * 3);
  });

  // 【補足】同じ入力で 2 回評価して結果が完全一致すること（スコアラーに乱数や順序依存が無いこと）を検証。
  it('produces deterministic summaries', () => {
    const fixture = loadFixture();
    expect(evaluate(fixture, selectRelevantAutoMemoryDocuments)).toEqual(
      evaluate(fixture, selectRelevantAutoMemoryDocuments),
    );
  });
});
