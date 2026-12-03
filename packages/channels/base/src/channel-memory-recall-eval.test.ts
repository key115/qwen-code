// 【補足】このファイルの役割: チャネルメモリの想起処理 selectRelevantChannelMemory()（./channel-memory-recall.ts）の
// 品質評価テスト。通常の単体テストと違い、多言語（英・中・日・韓・混在）の合成データセット
// ./__fixtures__/channel-memory-recall-eval.json を読み込み、情報検索の指標で「品質の下限」を守っているかを測る:
//   - recall@3: 関連エントリのうち上位 3 件に入った割合（ケース平均）
//   - top-1 正解率: 1 位が期待どおりのエントリだったケースの割合
//   - 結果なし適合率（no-result precision）: 「何も選ばなかった」ケースのうち、本当に関連なしだったものの割合
// あわせて、選ばれた件数・文字数がプロンプト予算（最大 3 件・1200 コードポイント）内に収まることも確認する。
// 想起ロジック（語の抽出やスコアリング）を変更したときに、精度の劣化を数値で検出するのが目的。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CHANNEL_MEMORY_RECALL_MAX_CODE_POINTS,
  CHANNEL_MEMORY_RECALL_MAX_ENTRIES,
  selectRelevantChannelMemory,
} from './channel-memory-recall.js';

// 【補足】import.meta.url（ESM で現在のモジュールの URL を表す。CommonJS の __dirname に相当）を基準に
// フィクスチャファイルの場所を解決する。readFileSync は URL オブジェクトもそのまま受け取れる。
const fixtureUrl = new URL(
  './__fixtures__/channel-memory-recall-eval.json',
  import.meta.url,
);

// 【補足】評価で使う上位件数（recall@3 の 3）と、選択結果の合計コードポイント数の上限。
// 実装側の定数と一致することを下の「prompt budgets」テストで確認している。
const RECALL_AT = 3;
const MAX_SELECTED_CODE_POINTS = 1_200;

// 【補足】フィクスチャの各ケースが属するカテゴリ一覧（言語別・フォールバック・結果なし・順位付け・予算）。
// 実行時の検証用の Set と、下のコンパイル時用の型 EvalCategory を別々に定義している。
const categories = new Set([
  'english',
  'chinese',
  'japanese',
  'korean',
  'mixed',
  'fallback',
  'no-result',
  'ranking',
  'budget',
] as const);

type EvalCategory =
  | 'english'
  | 'chinese'
  | 'japanese'
  | 'korean'
  | 'mixed'
  | 'fallback'
  | 'no-result'
  | 'ranking'
  | 'budget';

// 【補足】評価データ 1 ケースの構造:
//   message: 受信メッセージ / entries: 保存済みメモリ候補 / relevantIds: 正解（関連あり）のエントリ ID（空なら「結果なし」が正解）
//   expectedTopId: 1 位になるべき ID / expectedSelectedIds: 選択結果の ID 列を順序まで固定したい場合の期待値
interface EvalEntry {
  id: string;
  text: string;
}

interface EvalCase {
  id: string;
  category: EvalCategory;
  message: string;
  entries: EvalEntry[];
  relevantIds: string[];
  expectedTopId?: string;
  expectedSelectedIds?: string[];
}

// 【補足】evaluate() が算出する集計値（各指標と、選択件数・文字数の最大値）。
interface EvalSummary {
  cases: number;
  recallCases: number;
  recallAt3: number;
  top1Cases: number;
  top1Accuracy: number;
  labeledNoResultCases: number;
  noResultPrecision: number;
  maxSelectedEntries: number;
  maxSelectedCodePoints: number;
}

// 【補足】以下 isRecord 〜 loadCases は、JSON フィクスチャを厳密に検証して EvalCase[] に変換するパーサー群。
// フィクスチャの書き間違い（未知のフィールド、重複 ID、存在しない ID の参照、正例に expectedTopId が無い等）で
// 評価が「静かに甘くなる」ことを防ぐため、不正があれば即座に例外を投げる。
// `value is Record<string, unknown>` は型ガード（type predicate）で、true を返した分岐では value の型が絞り込まれる。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

function assertKnownFields(
  value: Record<string, unknown>,
  allowedFields: readonly string[],
  field: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowedFields.includes(key)) {
      throw new Error(`${field} contains an unknown field: ${key}`);
    }
  }
}

function parseStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`${field} must be a string array`);
  }
  const ids = value.map((item, index) =>
    parseNonEmptyString(item, `${field}[${index}]`),
  );
  if (new Set(ids).size !== ids.length) {
    throw new Error(`${field} must contain unique IDs`);
  }
  return ids;
}

function assertReferencesBelongToEntries(
  references: readonly string[],
  entryIds: ReadonlySet<string>,
  field: string,
): void {
  for (const id of references) {
    if (!entryIds.has(id)) {
      throw new Error(`${field} references an unknown entry ID: ${id}`);
    }
  }
}

function parseEntry(value: unknown, caseId: string): EvalEntry {
  if (!isRecord(value)) {
    throw new Error(`${caseId}.entries contains an invalid entry`);
  }
  assertKnownFields(value, ['id', 'text'], `${caseId}.entries`);
  return {
    id: parseNonEmptyString(value['id'], `${caseId}.entries.id`),
    text: parseNonEmptyString(value['text'], `${caseId}.entries.text`),
  };
}

function parseCase(value: unknown): EvalCase {
  if (!isRecord(value)) {
    throw new Error('invalid channel-memory recall evaluation case');
  }
  assertKnownFields(
    value,
    [
      'id',
      'category',
      'message',
      'entries',
      'relevantIds',
      'expectedTopId',
      'expectedSelectedIds',
    ],
    'evaluation case',
  );
  const id = parseNonEmptyString(value['id'], 'case.id');
  if (
    typeof value['category'] !== 'string' ||
    !categories.has(value['category'] as EvalCategory)
  ) {
    throw new Error(`${id}.category must be a known category`);
  }
  if (!Array.isArray(value['entries'])) {
    throw new Error(`${id}.entries must be an array`);
  }
  const entries = value['entries'].map((entry) => parseEntry(entry, id));
  const entryIds = new Set(entries.map((entry) => entry.id));
  if (entryIds.size !== entries.length) {
    throw new Error(`${id}.entries must contain unique IDs`);
  }
  const relevantIds = parseStringArray(
    value['relevantIds'],
    `${id}.relevantIds`,
  );
  assertReferencesBelongToEntries(relevantIds, entryIds, `${id}.relevantIds`);
  const expectedSelectedIds =
    value['expectedSelectedIds'] === undefined
      ? undefined
      : parseStringArray(
          value['expectedSelectedIds'],
          `${id}.expectedSelectedIds`,
        );
  if (expectedSelectedIds) {
    assertReferencesBelongToEntries(
      expectedSelectedIds,
      entryIds,
      `${id}.expectedSelectedIds`,
    );
  }
  const expectedTopId =
    value['expectedTopId'] === undefined
      ? undefined
      : parseNonEmptyString(value['expectedTopId'], `${id}.expectedTopId`);
  // 【補足】「結果なし」ケース（relevantIds が空）には 1 位の期待値を持たせてはならず、正例ケースには必須で、
  // しかもそれは関連 ID のどれかでなければならない。
  if (relevantIds.length === 0) {
    if (expectedTopId !== undefined) {
      throw new Error(`${id}.expectedTopId is not allowed for no-result cases`);
    }
  } else {
    if (expectedTopId === undefined) {
      throw new Error(`${id}.expectedTopId is required for positive cases`);
    }
    if (!relevantIds.includes(expectedTopId)) {
      throw new Error(`${id}.expectedTopId must be a relevant ID`);
    }
  }
  return {
    id,
    category: value['category'] as EvalCategory,
    message: parseNonEmptyString(value['message'], `${id}.message`),
    entries,
    relevantIds,
    expectedTopId,
    expectedSelectedIds,
  };
}

function loadCases(): EvalCase[] {
  const parsed: unknown = JSON.parse(readFileSync(fixtureUrl, 'utf8'));
  if (!Array.isArray(parsed))
    throw new Error('evaluation fixture must be an array');
  const cases = parsed.map(parseCase);
  if (new Set(cases.map((testCase) => testCase.id)).size !== cases.length) {
    throw new Error('evaluation fixture must contain unique case IDs');
  }
  return cases;
}

// 【補足】全ケースについて実際に selectRelevantChannelMemory() を実行し、指標を集計する。
// 戻り値の selectedIdsByCase はケース ID → 選ばれたエントリ ID 列（順位順）で、順序まで固定するテストに使う。
function evaluate(cases: readonly EvalCase[]): {
  summary: EvalSummary;
  selectedIdsByCase: Record<string, string[]>;
} {
  let recallTotal = 0;
  let recallCases = 0;
  let top1Hits = 0;
  let top1Cases = 0;
  let correctNoResultPredictions = 0;
  let noResultPredictions = 0;
  let labeledNoResultCases = 0;
  let maxSelectedEntries = 0;
  let maxSelectedCodePoints = 0;
  const selectedIdsByCase: Record<string, string[]> = {};

  for (const testCase of cases) {
    const selected = selectRelevantChannelMemory(
      testCase.message,
      testCase.entries,
    );
    const selectedIds = selected.map((entry) => entry.id);
    selectedIdsByCase[testCase.id] = selectedIds;
    maxSelectedEntries = Math.max(maxSelectedEntries, selected.length);
    maxSelectedCodePoints = Math.max(
      maxSelectedCodePoints,
      selected.reduce((sum, entry) => sum + Array.from(entry.text).length, 0),
    );

    // 【補足】正例ケースでは、関連 ID のうち上位 RECALL_AT 件に含まれた割合をこのケースの recall として加算する。
    if (testCase.relevantIds.length > 0) {
      const hits = testCase.relevantIds.filter((id) =>
        selectedIds.slice(0, RECALL_AT).includes(id),
      ).length;
      recallTotal += hits / testCase.relevantIds.length;
      recallCases += 1;
    }
    if (testCase.expectedTopId) {
      top1Hits += selectedIds[0] === testCase.expectedTopId ? 1 : 0;
      top1Cases += 1;
    }
    if (testCase.relevantIds.length === 0) {
      labeledNoResultCases += 1;
    }
    // 【補足】「何も選ばなかった」予測を数え、そのうち本当に関連なしだったものを正解として数える（適合率の分母と分子）。
    if (selected.length === 0) {
      noResultPredictions += 1;
      correctNoResultPredictions += testCase.relevantIds.length === 0 ? 1 : 0;
    }
  }

  return {
    summary: {
      cases: cases.length,
      recallCases,
      recallAt3: recallCases === 0 ? 0 : recallTotal / recallCases,
      top1Cases,
      top1Accuracy: top1Cases === 0 ? 0 : top1Hits / top1Cases,
      labeledNoResultCases,
      noResultPrecision:
        noResultPredictions === 0
          ? 0
          : correctNoResultPredictions / noResultPredictions,
      maxSelectedEntries,
      maxSelectedCodePoints,
    },
    selectedIdsByCase,
  };
}

// 【補足】フィクスチャに必ず含まれていなければならないケース ID の一覧。ケースが誤って削除・改名されて
// 評価対象が減ったまま指標だけ通る、という事態を防ぐ。ID の接頭辞が言語やカテゴリを表す
// （en / zh / ja / ko / mixed / fallback / none / ranking / budget）。
const requiredCaseIds = [
  'en-deploy-staging',
  'en-incident-runbook',
  'en-nfkc-case',
  'en-repeated-token',
  'en-number-42',
  'en-stable-tie',
  'zh-data-governance',
  'zh-release-window',
  'zh-role-preference',
  'zh-project-alias',
  'zh-incident-owner',
  'zh-longer-run',
  'zh-nfkc',
  'zh-single-character-no-result',
  'ja-hiragana',
  'ja-katakana',
  'ja-prolonged-mark',
  'ja-mixed-script',
  'ko-data-quality',
  'ko-release-owner',
  'ko-incident-runbook',
  'ko-mixed-number',
  'mixed-zh-en',
  'mixed-ja-en',
  'mixed-ko-en',
  'mixed-nfkc-number',
  'fallback-single',
  'fallback-order',
  'fallback-after-positive',
  'none-long-unrelated',
  'none-single-cjk',
  'none-short-latin',
  'none-unsafe-separators',
  'ranking-overlap-count',
  'ranking-document-order',
  'budget-skip-middle',
] as const;

// 【補足】カテゴリごとの期待ケース数。`Record<EvalCategory, number>` はキーが全カテゴリを網羅することを型で強制する
// （1 つでも欠けるとコンパイルエラー。Java の EnumMap を全キー埋めで初期化するイメージ）。
const expectedCategoryCounts: Record<EvalCategory, number> = {
  english: 6,
  chinese: 8,
  japanese: 4,
  korean: 4,
  mixed: 4,
  fallback: 3,
  'no-result': 4,
  ranking: 2,
  budget: 1,
};

// 【補足】選択結果を順序まで完全に固定するケース。フォールバック（語が一致しなくても短いエントリを添える）の順序、
// 同点時は元の並び順を保つ安定性、予算超過エントリを飛ばして後続の収まるものを選ぶ挙動、結果なしの判定などを含む。
const requiredSelectedIds = {
  'fallback-single': ['short-fact'],
  'fallback-order': ['first', 'second', 'third'],
  'fallback-after-positive': ['positive', 'first-fallback', 'second-fallback'],
  'en-stable-tie': ['first-tie', 'second-tie'],
  'budget-skip-middle': ['first', 'later-fit'],
  'none-long-unrelated': [],
  'none-single-cjk': [],
  'none-short-latin': [],
  'none-unsafe-separators': [],
  'zh-single-character-no-result': [],
  'ranking-overlap-count': ['two-terms-first', 'two-terms-second', 'one-term'],
  'ranking-document-order': ['first', 'second'],
} as const;

describe('channel memory recall evaluation', () => {
  // 【補足】評価関数自体のテスト。正例ケースで何も選ばなかった場合は「誤った結果なし予測」として適合率を下げる
  // （2 件の結果なし予測のうち正解 1 件 → 0.5）ことを、小さな手作りデータで確認する。指標の計算が甘くないことの保証。
  it('counts empty selections on positive cases against no-result precision', () => {
    const cases: EvalCase[] = [
      {
        id: 'correct-no-result',
        category: 'no-result',
        message: 'probetoken',
        entries: [
          {
            id: 'unrelated',
            text: 'This entry contains deliberately distinct vocabulary and enough content to avoid fallback selection. zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz',
          },
        ],
        relevantIds: [],
      },
      {
        id: 'false-no-result',
        category: 'english',
        message: 'probetoken',
        entries: [
          {
            id: 'relevant',
            text: 'This relevant entry contains deliberately distinct vocabulary and enough content to avoid fallback selection. zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz',
          },
        ],
        relevantIds: ['relevant'],
        expectedTopId: 'relevant',
      },
    ];

    expect(evaluate(cases).summary.noResultPrecision).toBe(0.5);
  });

  // 【補足】フィクスチャが 36 ケースすべて・重複なし・必須 ID と一致・カテゴリ別件数どおりで読み込めることを検証。
  // reduce の初期値として全カテゴリ 0 のオブジェクトを渡し、カテゴリごとに件数を数えている。
  it('loads the complete synthetic multilingual fixture', () => {
    const cases = loadCases();
    expect(cases).toHaveLength(36);
    expect(new Set(cases.map((testCase) => testCase.id)).size).toBe(
      cases.length,
    );
    expect(cases.map((testCase) => testCase.id).sort()).toEqual(
      [...requiredCaseIds].sort(),
    );
    const categoryCounts = cases.reduce<Record<EvalCategory, number>>(
      (counts, testCase) => {
        counts[testCase.category] += 1;
        return counts;
      },
      {
        english: 0,
        chinese: 0,
        japanese: 0,
        korean: 0,
        mixed: 0,
        fallback: 0,
        'no-result': 0,
        ranking: 0,
        budget: 0,
      },
    );
    expect(categoryCounts).toEqual(expectedCategoryCounts);
    expect(new Set(cases.map((testCase) => testCase.category))).toEqual(
      categories,
    );
  });

  // 【補足】品質の下限: recall@3 ≥ 0.9、top-1 正解率 ≥ 0.85、結果なし適合率 = 1（関連があるのに何も選ばない誤りはゼロ）。
  // 母数（正例 31 件・結果なし 5 件）も固定し、ケースの増減で指標の意味が変わらないようにしている。
  it('holds the multilingual quality floor', () => {
    const { summary } = evaluate(loadCases());
    expect(summary.cases).toBe(36);
    expect(summary.recallCases).toBe(31);
    expect(summary.top1Cases).toBe(31);
    expect(summary.labeledNoResultCases).toBe(5);
    expect(summary.recallAt3).toBeGreaterThanOrEqual(0.9);
    expect(summary.top1Accuracy).toBeGreaterThanOrEqual(0.85);
    expect(summary.noResultPrecision).toBe(1);
  });

  // 【補足】実装の上限定数がテストの想定（3 件・1200 コードポイント）と一致し、どのケースでも選択結果がその予算内に
  // 収まることを検証。プロンプトに添えるメモリがコンテキストを圧迫しないことの保証。
  it('keeps every evaluation result within the existing prompt budgets', () => {
    const { summary } = evaluate(loadCases());
    expect(CHANNEL_MEMORY_RECALL_MAX_ENTRIES).toBe(RECALL_AT);
    expect(CHANNEL_MEMORY_RECALL_MAX_CODE_POINTS).toBe(
      MAX_SELECTED_CODE_POINTS,
    );
    expect(summary.maxSelectedEntries).toBeLessThanOrEqual(RECALL_AT);
    expect(summary.maxSelectedCodePoints).toBeLessThanOrEqual(
      MAX_SELECTED_CODE_POINTS,
    );
  });

  // 【補足】requiredSelectedIds の各ケースについて、フィクスチャ側の expectedSelectedIds と実際の選択結果の両方が
  // 期待どおり（順序込み）であることを検証。フィクスチャとテストコードの期待値が食い違うことも検出する。
  it('asserts the required ordered selected IDs', () => {
    const cases = loadCases();
    const { selectedIdsByCase } = evaluate(cases);

    for (const [caseId, expectedSelectedIds] of Object.entries(
      requiredSelectedIds,
    )) {
      const testCase = cases.find((candidate) => candidate.id === caseId);
      expect(testCase?.expectedSelectedIds).toEqual(expectedSelectedIds);
      expect(selectedIdsByCase[caseId]).toEqual(expectedSelectedIds);
    }
  });

  // 【補足】同じ入力で 2 回評価して結果が完全一致する（乱数や Map の順序などに依存しない決定的な処理である）ことを検証。
  it('produces deterministic selected IDs and summary values', () => {
    const cases = loadCases();
    expect(evaluate(cases)).toEqual(evaluate(cases));
  });
});
