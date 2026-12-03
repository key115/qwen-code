/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  MAX_FAST_RECALL_DOCS,
  selectRelevantAutoMemoryDocuments,
} from './recall.js';
import type { ScannedAutoMemoryDocument } from './scan.js';
import type { AutoMemoryType } from './types.js';

// 【補足】このファイルの役割: 自動メモリのリコール（想起）結果が「実際にモデルへ届くか」を評価する
// 評価（eval）型テスト。recall.ts の決定的スコアラー selectRelevantAutoMemoryDocuments を実際に動かし、
// LLM セレクターの遅延はパラメータとしてシミュレートして、2 つの配信設計を比較する:
//   - single-path（従来）: モデル選択の結果だけを、予算内に間に合えば最初のリクエストへ、
//     間に合わなければ次の ToolResult（ツール結果）のタイミングで配信
//   - fast-path（現行）: 予算切れの時点で決定的な上位 MAX_FAST_RECALL_DOCS 件を先に配信し、
//     後から届くモデル選択の結果からは既配信分を除外（dedupe）
// フィクスチャ: __fixtures__/auto-memory-recall-eval.json（recall-eval.test.ts と共有）。
// 本番の配信処理は packages/core/src/core/client.ts（INITIAL_MEMORY_RECALL_WAIT_MS 付近）にある。

/**
 * Delivery-stage measurement for the deterministic fast path.
 *
 * `recall-eval.test.ts` answers "did recall pick the right documents". This
 * file answers the separate question the fast path exists for: "did the
 * picked documents actually reach the model at a safe delivery point". A
 * perfect selector that never gets delivered is worth nothing.
 *
 * ## What is measured and what is modelled
 *
 * Measured for real: the deterministic scorer's own latency, which documents
 * each design delivers, and the overlap between the fast and refined sets
 * under the shipped dedupe rule.
 *
 * Modelled, not measured: the model selector's latency. It is a network side
 * query and cannot be timed in a unit test, so it is a parameter here. The
 * conclusions are reported per latency scenario rather than as a single
 * number, and the only structural claim — that a selector slower than the
 * initial budget leaves a tool-free turn with no delivery point at all under
 * the single-path design — holds for every scenario above the budget.
 *
 * 日本語
 * 決定的な高速経路（fast path）の「配信段階」の計測。
 *
 * `recall-eval.test.ts` は「リコールが正しい文書を選んだか」に答える。このファイルは、高速経路が
 * 存在する理由である別の問い「選ばれた文書が、安全な配信ポイントで実際にモデルへ届いたか」に答える。
 * 一度も配信されない完璧なセレクターには何の価値もない。
 *
 * ## 何を計測し、何をモデル化しているか
 *
 * 実際に計測するもの: 決定的スコアラー自体の遅延、各設計がどの文書を配信するか、そして
 * 出荷済みの重複排除ルールの下での fast 集合と refined（モデル選択）集合の重なり。
 *
 * 計測せずモデル化するもの: モデルセレクターの遅延。これはネットワーク越しのサイドクエリであり
 * ユニットテストでは計測できないので、ここではパラメータとして扱う。結論は単一の数値ではなく
 * 遅延シナリオごとに報告する。唯一の構造的な主張 — 初期予算より遅いセレクターは、single-path
 * 設計ではツールを使わないターンに配信ポイントを一切残さない — は、予算を超えるすべての
 * シナリオで成り立つ。
 */

const fixtureUrl = new URL(
  './__fixtures__/auto-memory-recall-eval.json',
  import.meta.url,
);

/** Mirrors INITIAL_MEMORY_RECALL_WAIT_MS in client.ts. （client.ts の INITIAL_MEMORY_RECALL_WAIT_MS と同じ値） */
// 【補足】RECALL_AT: リコールで取る上位件数（recall@5 の 5）。
const INITIAL_BUDGET_MS = 100;
const RECALL_AT = 5;

// 【補足】フィクスチャ JSON の型。EvalCase.relevantIds が空のケースは「該当メモリ無し」の問い合わせ。
// category は問い合わせの種類（例: 'semantic-no-lexical' = 語彙の一致が無く意味でしか結び付かないもの）。
interface EvalDoc {
  id: string;
  type: AutoMemoryType;
  title: string;
  description: string;
  body: string;
}

interface EvalCase {
  id: string;
  category: string;
  query: string;
  relevantIds: string[];
  expectedTopId?: string;
}

interface EvalFixture {
  docs: EvalDoc[];
  cases: EvalCase[];
}

/**
 * Selector latency scenarios in milliseconds. 40 ms stands for a warm,
 * unusually fast round trip that lands inside the budget; the rest span an
 * ordinary to slow model call. Only the first is inside INITIAL_BUDGET_MS.
 *
 * 日本語
 * セレクター遅延のシナリオ（ミリ秒）。40 ms は予算内に収まる、ウォーム状態で異例に速い往復を表す。
 * 残りは通常〜遅いモデル呼び出しの範囲。INITIAL_BUDGET_MS 内なのは最初の 1 つだけ。
 */
const SELECTOR_LATENCY_SCENARIOS_MS = [40, 250, 600, 1500, 3000] as const;

/** Whether the first turn issues a tool call, which is the only later delivery point. （最初のターンがツール呼び出しを行うかどうか。ツール呼び出しが唯一の後続の配信ポイントになる） */
type TurnShape = 'tool-free' | 'tool-using';

interface DeliveryOutcome {
  /** Documents in front of the model in the very first request. （最初のリクエストでモデルの前にある文書） */
  initialDocIds: string[];
  /** Documents added at the first ToolResult, if any. （最初の ToolResult の時点で追加される文書（あれば）） */
  toolResultDocIds: string[];
  /** Documents selected but never delivered anywhere. （選ばれたがどこにも配信されなかった文書） */
  discardedDocIds: string[];
  /** Documents delivered more than once across both points. （2 つの配信ポイントにまたがって複数回配信された文書） */
  duplicateDocIds: string[];
}

function loadFixture(): EvalFixture {
  return JSON.parse(readFileSync(fixtureUrl, 'utf8')) as EvalFixture;
}

// 【補足】フィクスチャの文書を、本番のスコアラーが受け取る ScannedAutoMemoryDocument 形式へ変換する。
// docIdOf はその逆引き（ファイル名から .md を除いて id に戻す）。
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

const docIdOf = (doc: ScannedAutoMemoryDocument) =>
  doc.filename.replace(/\.md$/, '');

/**
 * Stand-in for the model selector's choice. The model is unavailable here, so
 * the deterministic top-5 is used. For the duplicate-rate question this is the
 * worst case on purpose: the fast set is drawn from the same ranking, so
 * overlap is maximal and the dedupe rule gets the hardest input it can get.
 *
 * 日本語
 * モデルセレクターの選択の代役。ここではモデルを使えないので、決定的な上位 5 件を使う。
 * 重複率の問いに対しては、これは意図的に最悪ケースである: fast 集合も同じ順位付けから
 * 取られるので重なりが最大になり、重複排除ルールにとって最も厳しい入力になる。
 */
function refinedSelection(
  query: string,
  docs: ScannedAutoMemoryDocument[],
): ScannedAutoMemoryDocument[] {
  return selectRelevantAutoMemoryDocuments(query, docs, RECALL_AT);
}

// 【補足】fast 経路の選択: 同じ順位付けの先頭 MAX_FAST_RECALL_DOCS（=2）件だけ。
function fastSelection(
  query: string,
  docs: ScannedAutoMemoryDocument[],
): ScannedAutoMemoryDocument[] {
  return selectRelevantAutoMemoryDocuments(query, docs, RECALL_AT).slice(
    0,
    MAX_FAST_RECALL_DOCS,
  );
}

/**
 * Single-path design as shipped in #8716 before the fast path: one result,
 * delivered initially only if the selector settles inside the budget,
 * otherwise held for a ToolResult that a tool-free turn never produces.
 *
 * 日本語
 * fast 経路導入前の #8716 で出荷された single-path 設計: 結果は 1 つ。セレクターが予算内に
 * 確定した場合のみ最初に配信し、そうでなければ ToolResult まで保留する。ただしツールを使わない
 * ターンでは ToolResult は決して発生しない。
 * 【補足】分岐: (1) 候補なし → 何も配信しない (2) 予算内 → 初回に全件
 * (3) 予算超過 + ツールあり → ToolResult で全件 (4) 予算超過 + ツールなし → 全件破棄。
 */
function simulateSinglePath(
  query: string,
  docs: ScannedAutoMemoryDocument[],
  selectorLatencyMs: number,
  turnShape: TurnShape,
): DeliveryOutcome {
  const refined = refinedSelection(query, docs).map(docIdOf);
  if (refined.length === 0) {
    return {
      initialDocIds: [],
      toolResultDocIds: [],
      discardedDocIds: [],
      duplicateDocIds: [],
    };
  }
  if (selectorLatencyMs <= INITIAL_BUDGET_MS) {
    return {
      initialDocIds: refined,
      toolResultDocIds: [],
      discardedDocIds: [],
      duplicateDocIds: [],
    };
  }
  if (turnShape === 'tool-using') {
    // The simulation models the safe ToolResult point after selector completion.
    // Selector latency is varied by scenario; ToolResult timing is not.
    // （このシミュレーションは、セレクター完了後の安全な ToolResult 時点をモデル化している。
    // セレクターの遅延はシナリオごとに変えるが、ToolResult のタイミングは変えない。）
    return {
      initialDocIds: [],
      toolResultDocIds: refined,
      discardedDocIds: [],
      duplicateDocIds: [],
    };
  }
  return {
    initialDocIds: [],
    toolResultDocIds: [],
    discardedDocIds: refined,
    duplicateDocIds: [],
  };
}

/**
 * Fast-path design: same refined result, plus a deterministic result injected
 * at budget expiry and excluded from the later refined delivery.
 *
 * 日本語
 * fast 経路の設計: 同じ refined の結果に加え、予算切れの時点で決定的な結果を注入し、
 * それを後の refined 配信からは除外する。
 * 【補足】ツールなしのターンでは fast 分は初回に届き、refined の残りは破棄される。
 * duplicateDocIds は remaining が既に fast を除外しているため構造上常に空になる
 * （重複排除ルールが効いていることを集計で確認するための項目）。
 */
function simulateFastPath(
  query: string,
  docs: ScannedAutoMemoryDocument[],
  selectorLatencyMs: number,
  turnShape: TurnShape,
): DeliveryOutcome {
  const refined = refinedSelection(query, docs).map(docIdOf);
  if (selectorLatencyMs <= INITIAL_BUDGET_MS) {
    // Selector won the race; the fast result is never consumed.
    // （セレクターが競争に勝った。fast の結果は使われない。）
    return {
      initialDocIds: refined,
      toolResultDocIds: [],
      discardedDocIds: [],
      duplicateDocIds: [],
    };
  }

  const fast = fastSelection(query, docs).map(docIdOf);
  const delivered = new Set(fast);
  const remaining = refined.filter((id) => !delivered.has(id));

  if (turnShape === 'tool-using') {
    // The simulation models the safe ToolResult point after selector completion.
    // Selector latency is varied by scenario; ToolResult timing is not.
    // （このシミュレーションは、セレクター完了後の安全な ToolResult 時点をモデル化している。
    // セレクターの遅延はシナリオごとに変えるが、ToolResult のタイミングは変えない。）
    return {
      initialDocIds: fast,
      toolResultDocIds: remaining,
      discardedDocIds: [],
      duplicateDocIds: fast.filter((id) => remaining.includes(id)),
    };
  }
  return {
    initialDocIds: fast,
    toolResultDocIds: [],
    discardedDocIds: remaining,
    duplicateDocIds: [],
  };
}

interface DeliverySummary {
  answerableCases: number;
  /** Share of answerable cases with at least one document in the first request. （回答可能なケースのうち、最初のリクエストに少なくとも 1 文書が入った割合） */
  firstTurnDeliveryRate: number;
  /** Same, restricted to turns that make no tool call. （同上。ただしツール呼び出しをしないターンに限定） */
  toolFreeFirstTurnDeliveryRate: number;
  /** Share of answerable cases where the relevant document reached the model at all. （関連文書がいずれかの時点でモデルに届いた割合） */
  anyDeliveryRate: number;
  /**
   * Same, on a turn that does make a tool call. The single-path design is not
   * broken here — it delivers one request later — so reporting this keeps the
   * comparison honest about where the actual gap is.
   *
   * 日本語
   * 同上。ただしツール呼び出しをするターンの場合。single-path 設計はここでは壊れていない
   * — 1 リクエスト遅れて配信する — ので、これも報告することで、実際の差がどこにあるかについて
   * 比較を公正に保つ。
   */
  anyDeliveryRateToolUsing: number;
  /** Share of answerable cases delivering the same document twice. （同じ文書を 2 回配信した割合） */
  duplicateDeliveryRate: number;
  /**
   * Share of answerable cases where the fast and refined sets overlap at all.
   * This is what the dedupe rule has to suppress; without it these cases would
   * become duplicate deliveries.
   *
   * 日本語
   * fast 集合と refined 集合が少しでも重なる、回答可能なケースの割合。重複排除ルールが
   * 抑止しなければならないのはこれであり、ルールが無ければこれらのケースは重複配信になる。
   */
  overlapBeforeDedupeRate: number;
}

// 【補足】フィクスチャ全体（filter で絞り込み可）に対して指定の設計をシミュレートし、各種の割合を集計する。
// `typeof simulateSinglePath` は「その関数と同じシグネチャの関数型」を表す（両設計を差し替え可能にする）。
// 各ケースについて tool-free / tool-using の 2 つのターン形状をそれぞれ試す。
function summarize(
  fixture: EvalFixture,
  simulate: typeof simulateSinglePath,
  selectorLatencyMs: number,
  filter: (testCase: EvalCase) => boolean = () => true,
): DeliverySummary {
  const docs = toScannedDocs(fixture.docs);
  const answerable = fixture.cases.filter(
    (testCase) => testCase.relevantIds.length > 0 && filter(testCase),
  );

  let firstTurnHits = 0;
  let toolFreeHits = 0;
  let anyDeliveryHits = 0;
  let anyDeliveryToolUsingHits = 0;
  let duplicateCases = 0;
  let overlapCases = 0;

  for (const testCase of answerable) {
    const toolFree = simulate(
      testCase.query,
      docs,
      selectorLatencyMs,
      'tool-free',
    );
    const toolUsing = simulate(
      testCase.query,
      docs,
      selectorLatencyMs,
      'tool-using',
    );

    if (toolUsing.initialDocIds.length > 0) firstTurnHits += 1;
    if (toolFree.initialDocIds.length > 0) toolFreeHits += 1;
    if (toolFree.initialDocIds.length + toolFree.toolResultDocIds.length > 0) {
      anyDeliveryHits += 1;
    }
    if (
      toolUsing.initialDocIds.length + toolUsing.toolResultDocIds.length >
      0
    ) {
      anyDeliveryToolUsingHits += 1;
    }
    if (toolUsing.duplicateDocIds.length > 0) duplicateCases += 1;

    // What dedupe had to suppress, independent of which design ran.
    // （どちらの設計を動かしたかに関係なく、重複排除が抑止しなければならなかったもの。）
    const fast = new Set(fastSelection(testCase.query, docs).map(docIdOf));
    if (
      selectorLatencyMs > INITIAL_BUDGET_MS &&
      refinedSelection(testCase.query, docs).some((doc) =>
        fast.has(docIdOf(doc)),
      )
    ) {
      overlapCases += 1;
    }
  }

  const n = answerable.length;
  return {
    answerableCases: n,
    firstTurnDeliveryRate: firstTurnHits / n,
    toolFreeFirstTurnDeliveryRate: toolFreeHits / n,
    anyDeliveryRate: anyDeliveryHits / n,
    anyDeliveryRateToolUsing: anyDeliveryToolUsingHits / n,
    duplicateDeliveryRate: duplicateCases / n,
    overlapBeforeDedupeRate: overlapCases / n,
  };
}

// 【補足】ソート済み配列から最近傍法（nearest-rank）でパーセンタイル値を取る。
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[index];
}

function measureDeterministicLatencyMs(fixture: EvalFixture): {
  p50: number;
  p95: number;
} {
  const docs = toScannedDocs(fixture.docs);
  const samples: number[] = [];
  // Warm up so the first-call compile cost doesn't land in the samples.
  // （初回呼び出し時のコンパイルコスト（JIT）がサンプルに入らないようウォームアップする。）
  for (let i = 0; i < 50; i += 1) {
    for (const testCase of fixture.cases) {
      selectRelevantAutoMemoryDocuments(testCase.query, docs, RECALL_AT);
    }
  }
  for (let i = 0; i < 200; i += 1) {
    for (const testCase of fixture.cases) {
      const started = performance.now();
      selectRelevantAutoMemoryDocuments(testCase.query, docs, RECALL_AT);
      samples.push(performance.now() - started);
    }
  }
  samples.sort((a, b) => a - b);
  return { p50: percentile(samples, 50), p95: percentile(samples, 95) };
}

/**
 * Answerable cases the deterministic scorer can actually reach. The
 * `semantic-no-lexical` slice is labeled answerable but shares no token with
 * its document, so no fast result exists for it; it is measured on its own
 * rather than folded into the delivery guarantee.
 *
 * 日本語
 * 決定的スコアラーが実際に到達できる、回答可能なケース。`semantic-no-lexical` の区分は
 * 回答可能とラベル付けされているが、対応する文書と共通のトークンを持たないため fast の結果が
 * 存在しない。そのため配信保証に含めず、単独で計測する。
 */
const isLexicallyAnswerable = (testCase: EvalCase) =>
  testCase.category !== 'semantic-no-lexical';

const formatPercent = (value: number) => `${(value * 100).toFixed(1)}%`;

describe('auto-memory recall delivery evaluation', () => {
  // 【補足】決定的スコアラーの p95 遅延が初期予算（100 ms）の 1/10 未満であることを検証する。
  // fast 経路はこの計算を予算切れ時に実行するので、予算を食いつぶさないことが前提条件になる。
  it('keeps deterministic candidate selection far inside the initial budget', () => {
    const { p50, p95 } = measureDeterministicLatencyMs(loadFixture());
    // The fast delivery path reuses this candidate selection, so the measured
    // work must stay negligible next to the budget. Generous bound: shared CI.
    // （fast の配信経路はこの候補選択を再利用するので、計測される処理は予算に比べて無視できる
    // 程度でなければならない。共有 CI 環境を考慮して上限は緩めにしている。）
    expect(p95).toBeLessThan(INITIAL_BUDGET_MS / 10);
    expect(p50).toBeLessThanOrEqual(p95);
  });

  // 【補足】従来設計の欠陥を固定するテスト: セレクターが予算を超えると、ツールなしのターンでは
  // 初回にも後にも何も届かない（配信率 0）ことを確認する。
  it('delivers nothing on a tool-free turn under the single-path design when the selector misses the budget', () => {
    const fixture = loadFixture();
    for (const latency of SELECTOR_LATENCY_SCENARIOS_MS) {
      if (latency <= INITIAL_BUDGET_MS) continue;
      const summary = summarize(fixture, simulateSinglePath, latency);
      expect(summary.toolFreeFirstTurnDeliveryRate).toBe(0);
      expect(summary.anyDeliveryRate).toBe(0);
    }
  });

  // 【補足】fast 経路では、語彙で一致しうる問い合わせについて、どの遅延シナリオでもツールなしの
  // ターンの初回に必ず配信される（配信率 100%）ことを検証する。
  it('delivers on every tool-free turn whose query the deterministic path can match', () => {
    const fixture = loadFixture();
    for (const latency of SELECTOR_LATENCY_SCENARIOS_MS) {
      const summary = summarize(
        fixture,
        simulateFastPath,
        latency,
        isLexicallyAnswerable,
      );
      expect(summary.answerableCases).toBeGreaterThan(0);
      expect(summary.toolFreeFirstTurnDeliveryRate).toBe(1);
      expect(summary.anyDeliveryRate).toBe(1);
    }
  });

  /**
   * The bound on the claim above. The fast result is the deterministic
   * result, so a query with no lexical match produces no fast result, and a
   * tool-free turn asking it still ends with nothing delivered. The fast path
   * closes the *timing* gap, not the *matching* gap — only the model selector
   * closes the latter, and on a tool-free turn it never lands.
   *
   * The table below reports the honest overall rate, which is this slice's
   * share below 100%, rather than the lexically-answerable rate alone.
   *
   * 日本語
   * 上の主張の限界。fast の結果は決定的な結果そのものなので、語彙の一致が無い問い合わせでは
   * fast の結果が生じず、それを尋ねるツールなしのターンは結局何も配信されずに終わる。fast 経路が
   * 埋めるのは「タイミング」の差であって「マッチング」の差ではない — 後者を埋められるのは
   * モデルセレクターだけで、ツールなしのターンではそれは間に合わない。
   *
   * 下の表は、語彙で回答可能なケースだけの率ではなく、この区分の分だけ 100% を下回る
   * 正直な全体の率を報告する。
   */
  it('delivers nothing on a tool-free turn for semantic-only queries', () => {
    const fixture = loadFixture();
    for (const latency of SELECTOR_LATENCY_SCENARIOS_MS) {
      if (latency <= INITIAL_BUDGET_MS) continue;
      const summary = summarize(
        fixture,
        simulateFastPath,
        latency,
        (testCase) => !isLexicallyAnswerable(testCase),
      );
      expect(summary.answerableCases).toBeGreaterThan(0);
      expect(summary.toolFreeFirstTurnDeliveryRate).toBe(0);
      expect(summary.anyDeliveryRate).toBe(0);
    }
  });

  // 【補足】fast 経路で同じ文書が 2 回配信されることがない（重複率 0）ことを全シナリオで検証する。
  it('never delivers the same document twice', () => {
    const fixture = loadFixture();
    for (const latency of SELECTOR_LATENCY_SCENARIOS_MS) {
      expect(
        summarize(fixture, simulateFastPath, latency).duplicateDeliveryRate,
      ).toBe(0);
    }
  });

  // 【補足】該当メモリが無い問い合わせ（relevantIds が空）では、どちらの設計でも何も配信しない
  // （無関係なメモリを押し付けない）ことを検証する。
  it('leaves no-result queries silent under both designs', () => {
    const fixture = loadFixture();
    const docs = toScannedDocs(fixture.docs);
    for (const testCase of fixture.cases) {
      if (testCase.relevantIds.length > 0) continue;
      for (const simulate of [simulateSinglePath, simulateFastPath]) {
        const outcome = simulate(testCase.query, docs, 600, 'tool-free');
        expect(outcome.initialDocIds).toEqual([]);
        expect(outcome.toolResultDocIds).toEqual([]);
      }
    }
  });

  // 【補足】合否判定ではなく、before（single-path）/ after（fast-path）の比較表を Markdown 形式で
  // console に出力するレポート用テスト（PR の説明などに貼る用途と【推測】）。
  // Array<[string, number, number]> はタプル（固定長・要素ごとに型が決まった配列）の配列。
  it('reports the before/after delivery table', () => {
    const fixture = loadFixture();
    const { p50, p95 } = measureDeterministicLatencyMs(fixture);
    const lines = [
      '',
      'Delivery gate — single path (before) vs deterministic fast path (after)',
      `deterministic scoring latency: p50 ${p50.toFixed(3)} ms, p95 ${p95.toFixed(3)} ms (budget ${INITIAL_BUDGET_MS} ms)`,
      '',
      '| selector latency | metric | before | after |',
      '| --- | --- | --- | --- |',
    ];

    for (const latency of SELECTOR_LATENCY_SCENARIOS_MS) {
      const before = summarize(fixture, simulateSinglePath, latency);
      const after = summarize(fixture, simulateFastPath, latency);
      const rows: Array<[string, number, number]> = [
        [
          'first-turn delivery (tool-using)',
          before.firstTurnDeliveryRate,
          after.firstTurnDeliveryRate,
        ],
        [
          'first-turn delivery (tool-free)',
          before.toolFreeFirstTurnDeliveryRate,
          after.toolFreeFirstTurnDeliveryRate,
        ],
        [
          'delivered at all (tool-free)',
          before.anyDeliveryRate,
          after.anyDeliveryRate,
        ],
        [
          'delivered at all (tool-using)',
          before.anyDeliveryRateToolUsing,
          after.anyDeliveryRateToolUsing,
        ],
        [
          'fast/refined overlap needing dedupe',
          before.overlapBeforeDedupeRate,
          after.overlapBeforeDedupeRate,
        ],
        [
          'duplicate delivery',
          before.duplicateDeliveryRate,
          after.duplicateDeliveryRate,
        ],
      ];
      for (const [metric, beforeValue, afterValue] of rows) {
        lines.push(
          `| ${latency} ms | ${metric} | ${formatPercent(beforeValue)} | ${formatPercent(afterValue)} |`,
        );
      }
    }

    console.log(lines.join('\n'));
    expect(lines.length).toBeGreaterThan(6);
  });
});
