/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ホスト型セッションのモデル利用統計（リクエスト数、トークン数、レイテンシ、
// 失敗種別、直近サンプル）と、コミット済みコンテキスト（入力トークンの内訳）のデータ形式・厳格な検証・
// 集計・サイズ制限を定義する。統計はリソースとしてジャーナルに保存されるため、サイズ上限と
// 「どの観測が欠けているか（coverage gaps）」を明示的に持つ。
// 主な利用箇所: managed-session-diagnostics.ts（観測の記録と公開）、managed-hook-activation.ts
// （試行ごとの統計リソース公開）、http-managed-session-store.ts（保存時の検証）。
import { createHash } from 'node:crypto';
import type {
  ModelInvocationObservation,
  ModelObservationFailure,
  ModelObservationOutcome,
  ModelObservationSource,
} from '../telemetry/model-observation.js';
import { outputTokenCount } from '../telemetry/gen-ai-usage.js';
import { ManagedSessionRecordError } from './managed-session-records.js';

// 【補足】統計リソースの種別: メイン試行 / Hook 試行 / セッション全体のスナップショット。
export const MANAGED_MODEL_STATISTICS_KINDS = Object.freeze({
  main: 'managed-hosted-model-usage-v2',
  hook: 'managed-hook-model-usage-v2',
  snapshot: 'managed-session-model-stats',
});
export const MANAGED_MODEL_STATISTICS_RESOURCE_KINDS: ReadonlySet<string> =
  new Set(Object.values(MANAGED_MODEL_STATISTICS_KINDS));
// 【補足】サイズ・件数の上限。統計 40 KiB、コンテキスト 8 KiB、封筒全体 64 KiB、
// モデル別内訳 16 件、直近サンプル 20 件、コンテキスト詳細 32 件、モデル名 128 バイト。
export const MANAGED_MODEL_STATISTICS_LIMITS = Object.freeze({
  statisticsBytes: 40 * 1024,
  contextBytes: 8 * 1024,
  envelopeBytes: 64 * 1024,
  models: 16,
  recent: 20,
  details: 32,
  nameBytes: 128,
});
// 【補足】統計が不完全になった理由の一覧（この順序で並べて保存する）。例: legacy_history（旧形式の履歴）、
// missing_usage（プロバイダーが使用量を返さなかった）、counter_overflow（カウンタが安全な整数の上限に達した）。
export const MODEL_STATISTICS_GAPS = [
  'legacy_history',
  'unclosed_turn',
  'unclosed_model_attempt',
  'unclosed_maintenance',
  'observation_error',
  'missing_usage',
  'interrupted_observation',
  'counter_overflow',
] as const;
export type ModelStatisticsGap = (typeof MODEL_STATISTICS_GAPS)[number];
const SOURCES = ['main', 'hook', 'compression'] as const;
const OUTCOMES = ['success', 'error', 'cancelled', 'interrupted'] as const;
const FAILURES = ['http', 'transport', 'timeout', 'other'] as const;
const TOKEN_KEYS = [
  'prompt',
  'candidates',
  'total',
  'cached',
  'thoughts',
] as const;
// 【補足】コンテキスト（入力トークン）の内訳カテゴリ: システムプロンプト、組み込みツール、MCP ツール、
// 指示ファイル、メモリファイル、スキル、起動時コンテキスト、会話メッセージ。
export const MANAGED_CONTEXT_CATEGORIES = [
  'systemPrompt',
  'builtinTools',
  'mcpTools',
  'instructionFiles',
  'memoryFiles',
  'skills',
  'startupContext',
  'messages',
] as const;
export type ManagedContextCategory =
  (typeof MANAGED_CONTEXT_CATEGORIES)[number];
type TokenCounts = Record<(typeof TOKEN_KEYS)[number], number>;

// 【補足】集計単位（バケット）。requests は結果別件数と合計、tokens は種類別トークン合計、
// usageKnown は「その種類のトークン数が分かったリクエスト数」（平均計算の分母になる）。
// timing は初回トークンまでの時間（TTFT）と生成時間・スループット用の合計値。
export interface ManagedModelMetricBucket {
  requests: Record<ModelObservationOutcome | 'total', number>;
  tokens: TokenCounts;
  usageKnown: TokenCounts;
  latencyMs: number;
  timing: {
    ttftCount: number;
    totalTtftMs: number;
    generationCount: number;
    totalGenerationMs: number;
    throughputOutputTokens: number;
  };
  failures: Record<ModelObservationFailure, number>;
  backoffRetries: number;
}

// 【補足】直近のモデル呼び出し 1 件のサンプル（modelKey はモデル名の SHA-256）。
export interface ManagedModelStatisticsSample {
  executionId: string;
  source: ModelObservationSource;
  modelKey: string;
  at: number;
  outcome: ModelObservationOutcome;
  durationMs: number;
  ttftMs: number | null;
  generationMs: number | null;
  outputTokens: number | null;
  failureKind: ModelObservationFailure | null;
  statusCode: number | null;
  backoffRetryOrdinal: number;
}

// 【補足】統計全体。totals（全体）、sources（main/hook/compression 別）、models（モデル別、上限超過分は overflow）、
// recent（直近サンプル）を持つ。modelBreakdownOmitted / samplesTruncated はサイズ制限で情報を落としたことを示す。
export interface ManagedModelStatistics {
  version: 1;
  snapshotRevision: number;
  observedAt: number;
  rawOutputTokensTotal: number;
  coverage: { gaps: ModelStatisticsGap[] };
  totals: ManagedModelMetricBucket;
  sources: Record<ModelObservationSource, ManagedModelMetricBucket>;
  models: Array<{
    key: string;
    name: string | null;
    nameTruncated: boolean;
    metrics: ManagedModelMetricBucket;
  }>;
  overflow: ManagedModelMetricBucket;
  recent: ManagedModelStatisticsSample[];
  modelBreakdownOmitted: boolean;
  samplesTruncated: boolean;
}

// 【補足】あるメイン試行の時点でのコンテキストウィンドウ使用状況。inputTokens / contextWindowSize、
// カテゴリ別内訳、圧縮の閾値（warn ≤ auto ≤ hard、0〜1 の比率）、内訳の詳細（ファイル名等）を持つ。
export interface ManagedCommittedContext {
  version: 1;
  attemptId: string;
  turnId: string;
  model: string;
  providerPin: string;
  observedAt: number;
  inputTokens: number | null;
  cachedTokens: number | null;
  contextWindowSize: number | null;
  breakdown: Record<ManagedContextCategory, number>;
  thresholds: { warn: number; auto: number; hard: number } | null;
  details: Array<{
    category: ManagedContextCategory;
    name: string;
    tokens: number;
  }>;
  attributionComplete: boolean;
  detailsTruncated: boolean;
}

// 【補足】ターン予算（出力トークン上限）のスナップショット。
export interface ManagedStatisticsBudget {
  sessionId: string;
  promptId: string;
  budget: number | null;
  outputTokensAtTurnStart: number;
}

interface StatisticsEnvelopeBase {
  budget: ManagedStatisticsBudget | null;
  statistics: ManagedModelStatistics;
  context: ManagedCommittedContext | null;
}
// 【補足】保存されるリソースの封筒。version 1 はスナップショット、version 2 はメイン試行（turnId, model）
// または Hook 試行（operationId 等）。共通部分との交差型（&）とユニオン型（|）の組み合わせで表現している。
export type ManagedStatisticsEnvelope = StatisticsEnvelopeBase &
  (
    | { version: 1 }
    | { version: 2; turnId: string; model: string }
    | {
        version: 2;
        operationId: string;
        occurrenceId: string;
        originTurnId: string | null;
        eventName: string;
        model: string;
      }
  );

function fail(label: string): never {
  throw new ManagedSessionRecordError('Invalid model statistics: ' + label);
}

// 【補足】以下は検証用の小さなヘルパー群。いずれも不正なら fail() で ManagedSessionRecordError を投げる。
// `asserts value is number` はアサーション関数の戻り値型で、呼び出し後は value が number 型として扱われる
// （TypeScript の型の絞り込み。Java にはない機能）。
function closed(value: unknown, keys: readonly string[], label: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(label);
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).length !== keys.length ||
    Object.keys(record).some((key) => !keys.includes(key))
  )
    fail(label);
  return record;
}

function count(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    fail(label);
}

// 【補足】生のトークン数は整数でなくてもよい（有限で 0 以上かつ安全な整数の上限以下）。
function rawTokens(value: unknown, label: string): asserts value is number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > Number.MAX_SAFE_INTEGER
  )
    fail(label);
}

function counts(value: unknown, keys: readonly string[], label: string) {
  const record = closed(value, keys, label);
  for (const key of keys) count(record[key], label + '.' + key);
  return record;
}

function text(
  value: unknown,
  label: string,
  limit = 128,
): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    Buffer.byteLength(value) > limit ||
    Array.from(value).some(isControlCharacter)
  )
    fail(label);
}

// 【補足】C0 制御文字（0〜31）と DEL・C1 制御文字（127〜159）を判定する。
function isControlCharacter(character: string): boolean {
  const code = character.charCodeAt(0);
  return code < 32 || (code >= 127 && code <= 159);
}

function flag(value: unknown, label: string): void {
  if (typeof value !== 'boolean') fail(label);
}

function oneOf(value: unknown, values: readonly string[], label: string): void {
  if (typeof value !== 'string' || !values.includes(value)) fail(label);
}

function hash(value: unknown, label: string): void {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) fail(label);
}

function byteLimit(value: unknown, limit: number, label: string): void {
  if (Buffer.byteLength(JSON.stringify(value)) > limit) fail(label + ' bytes');
}

// 【補足】バケットの検証。requests.total が各結果の合計（安全な整数の上限で頭打ち）と一致すること、
// usageKnown の各値がリクエスト総数を超えないことを確認する。BigInt を使うのは合計時のオーバーフローを避けるため。
function validateBucket(value: unknown): void {
  const b = closed(
    value,
    [
      'requests',
      'tokens',
      'usageKnown',
      'latencyMs',
      'timing',
      'failures',
      'backoffRetries',
    ],
    'bucket',
  );
  const requests = counts(b['requests'], ['total', ...OUTCOMES], 'requests');
  const total = requests['total'] as number;
  const sum = OUTCOMES.reduce(
    (result, outcome) => result + BigInt(requests[outcome] as number),
    0n,
  );
  if (
    BigInt(total) !==
    (sum > BigInt(Number.MAX_SAFE_INTEGER)
      ? BigInt(Number.MAX_SAFE_INTEGER)
      : sum)
  )
    fail('request totals');
  counts(b['tokens'], TOKEN_KEYS, 'tokens');
  const known = counts(b['usageKnown'], TOKEN_KEYS, 'usageKnown');
  if (Object.values(known).some((n) => (n as number) > total))
    fail('usageKnown exceeds requests');
  count(b['latencyMs'], 'latencyMs');
  counts(
    b['timing'],
    [
      'ttftCount',
      'totalTtftMs',
      'generationCount',
      'totalGenerationMs',
      'throughputOutputTokens',
    ],
    'timing',
  );
  counts(b['failures'], FAILURES, 'failures');
  count(b['backoffRetries'], 'backoffRetries');
}

// 【補足】統計全体の厳格な検証。キー集合、gaps の重複なし・既定順、モデルキーの一意性、
// サンプルの executionId が UUID 形式で一意、statusCode が 100〜599、サイズ上限などを確認し、
// 検証済みの値のディープコピー（structuredClone）を返す。
export function parseManagedModelStatistics(
  value: unknown,
): ManagedModelStatistics {
  const s = closed(
    value,
    [
      'version',
      'snapshotRevision',
      'observedAt',
      'rawOutputTokensTotal',
      'coverage',
      'totals',
      'sources',
      'models',
      'overflow',
      'recent',
      'modelBreakdownOmitted',
      'samplesTruncated',
    ],
    'statistics',
  );
  if (s['version'] !== 1) fail('version');
  count(s['snapshotRevision'], 'snapshotRevision');
  if (s['snapshotRevision'] < 1) fail('snapshotRevision');
  count(s['observedAt'], 'observedAt');
  rawTokens(s['rawOutputTokensTotal'], 'rawOutputTokensTotal');
  const gaps = closed(s['coverage'], ['gaps'], 'coverage')['gaps'];
  if (
    !Array.isArray(gaps) ||
    gaps.length > MODEL_STATISTICS_GAPS.length ||
    new Set(gaps).size !== gaps.length
  )
    fail('coverage gaps');
  gaps.forEach((gap) => oneOf(gap, MODEL_STATISTICS_GAPS, 'gap'));
  if (
    JSON.stringify(gaps) !==
    JSON.stringify(MODEL_STATISTICS_GAPS.filter((gap) => gaps.includes(gap)))
  )
    fail('gap order');
  validateBucket(s['totals']);
  validateBucket(s['overflow']);
  const sources = closed(s['sources'], SOURCES, 'sources');
  SOURCES.forEach((source) => validateBucket(sources[source]));
  const models = s['models'];
  if (
    !Array.isArray(models) ||
    models.length > MANAGED_MODEL_STATISTICS_LIMITS.models
  )
    fail('models');
  const keys = new Set<string>();
  for (const model of models) {
    const m = closed(
      model,
      ['key', 'name', 'nameTruncated', 'metrics'],
      'model',
    );
    hash(m['key'], 'model key');
    if (keys.has(m['key'] as string)) fail('duplicate model');
    keys.add(m['key'] as string);
    if (m['name'] !== null) text(m['name'], 'model name');
    flag(m['nameTruncated'], 'nameTruncated');
    validateBucket(m['metrics']);
  }
  const recent = s['recent'];
  if (
    !Array.isArray(recent) ||
    recent.length > MANAGED_MODEL_STATISTICS_LIMITS.recent
  )
    fail('recent');
  const executions = new Set<string>();
  for (const item of recent) {
    const sample = closed(
      item,
      [
        'executionId',
        'source',
        'modelKey',
        'at',
        'outcome',
        'durationMs',
        'ttftMs',
        'generationMs',
        'outputTokens',
        'failureKind',
        'statusCode',
        'backoffRetryOrdinal',
      ],
      'sample',
    );
    if (
      typeof sample['executionId'] !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(
        sample['executionId'],
      ) ||
      executions.has(sample['executionId'])
    )
      fail('executionId');
    executions.add(sample['executionId']);
    oneOf(sample['source'], SOURCES, 'source');
    oneOf(sample['outcome'], OUTCOMES, 'outcome');
    hash(sample['modelKey'], 'modelKey');
    for (const key of ['at', 'durationMs', 'backoffRetryOrdinal'])
      count(sample[key], key);
    for (const key of ['ttftMs', 'generationMs', 'outputTokens'])
      if (sample[key] !== null) count(sample[key], key);
    if (sample['failureKind'] !== null)
      oneOf(sample['failureKind'], FAILURES, 'failureKind');
    if (sample['statusCode'] !== null) {
      count(sample['statusCode'], 'statusCode');
      if (sample['statusCode'] < 100 || sample['statusCode'] > 599)
        fail('statusCode');
    }
  }
  flag(s['modelBreakdownOmitted'], 'modelBreakdownOmitted');
  if (s['modelBreakdownOmitted'] && models.length !== 0) fail('omitted models');
  flag(s['samplesTruncated'], 'samplesTruncated');
  byteLimit(
    value,
    MANAGED_MODEL_STATISTICS_LIMITS.statisticsBytes,
    'statistics',
  );
  return structuredClone(value) as ManagedModelStatistics;
}

// 【補足】コミット済みコンテキストの検証（閾値は単調非減少かつ 1 以下、contextWindowSize は 0 不可 など）。
export function parseManagedCommittedContext(
  value: unknown,
): ManagedCommittedContext {
  const c = closed(
    value,
    [
      'version',
      'attemptId',
      'turnId',
      'model',
      'providerPin',
      'observedAt',
      'inputTokens',
      'cachedTokens',
      'contextWindowSize',
      'breakdown',
      'thresholds',
      'details',
      'attributionComplete',
      'detailsTruncated',
    ],
    'context',
  );
  if (c['version'] !== 1) fail('context version');
  for (const key of ['attemptId', 'turnId', 'model']) text(c[key], key, 512);
  hash(c['providerPin'], 'providerPin');
  count(c['observedAt'], 'observedAt');
  for (const key of ['inputTokens', 'cachedTokens', 'contextWindowSize'])
    if (c[key] !== null) count(c[key], key);
  if (c['contextWindowSize'] === 0) fail('contextWindowSize');
  counts(c['breakdown'], MANAGED_CONTEXT_CATEGORIES, 'breakdown');
  if (c['thresholds'] !== null) {
    const thresholds = closed(
      c['thresholds'],
      ['warn', 'auto', 'hard'],
      'thresholds',
    );
    let previous = 0;
    for (const key of ['warn', 'auto', 'hard']) {
      const value = thresholds[key];
      if (
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        value < previous ||
        value > 1
      )
        fail('thresholds');
      previous = value;
    }
  }
  const details = c['details'];
  if (
    !Array.isArray(details) ||
    details.length > MANAGED_MODEL_STATISTICS_LIMITS.details
  )
    fail('details');
  for (const detail of details) {
    const d = closed(detail, ['category', 'name', 'tokens'], 'detail');
    oneOf(d['category'], MANAGED_CONTEXT_CATEGORIES, 'category');
    text(d['name'], 'detail name');
    count(d['tokens'], 'detail tokens');
  }
  flag(c['attributionComplete'], 'attributionComplete');
  flag(c['detailsTruncated'], 'detailsTruncated');
  byteLimit(value, MANAGED_MODEL_STATISTICS_LIMITS.contextBytes, 'context');
  return structuredClone(value) as ManagedCommittedContext;
}

// 【補足】リソース種別（kind）に応じて封筒の形を検証する。main は turnId/model、hook は操作情報を持ち、
// context を持てるのは main のみ（かつ context の turnId/model が封筒と一致すること）。
export function parseManagedStatisticsEnvelope(
  kind: string,
  value: unknown,
): ManagedStatisticsEnvelope {
  const main = kind === MANAGED_MODEL_STATISTICS_KINDS.main;
  const hook = kind === MANAGED_MODEL_STATISTICS_KINDS.hook;
  if (!main && !hook && kind !== MANAGED_MODEL_STATISTICS_KINDS.snapshot)
    fail('resource kind');
  const e = closed(
    value,
    [
      'version',
      'budget',
      'statistics',
      'context',
      ...(main
        ? ['turnId', 'model']
        : hook
          ? [
              'operationId',
              'occurrenceId',
              'originTurnId',
              'eventName',
              'model',
            ]
          : []),
    ],
    'envelope',
  );
  if (e['version'] !== (main || hook ? 2 : 1)) fail('envelope version');
  for (const key of main
    ? ['turnId', 'model']
    : hook
      ? ['operationId', 'occurrenceId', 'eventName', 'model']
      : [])
    text(e[key], key, 512);
  if (hook && e['originTurnId'] !== null)
    text(e['originTurnId'], 'originTurnId', 512);
  if (e['budget'] !== null) {
    const b = closed(
      e['budget'],
      ['sessionId', 'promptId', 'budget', 'outputTokensAtTurnStart'],
      'budget',
    );
    text(b['sessionId'], 'budget sessionId', 512);
    text(b['promptId'], 'budget promptId', 512);
    if (b['budget'] !== null) count(b['budget'], 'budget');
    rawTokens(b['outputTokensAtTurnStart'], 'outputTokensAtTurnStart');
  }
  parseManagedModelStatistics(e['statistics']);
  if (e['context'] !== null) {
    if (!main) fail('only main carries context');
    const context = parseManagedCommittedContext(e['context']);
    if (context.turnId !== e['turnId'] || context.model !== e['model'])
      fail('context binding');
  }
  byteLimit(value, MANAGED_MODEL_STATISTICS_LIMITS.envelopeBytes, 'envelope');
  return structuredClone(value) as ManagedStatisticsEnvelope;
}

const zeroTokens = (): TokenCounts => ({
  prompt: 0,
  candidates: 0,
  total: 0,
  cached: 0,
  thoughts: 0,
});
export const createManagedModelMetricBucket = (): ManagedModelMetricBucket => ({
  requests: { total: 0, success: 0, error: 0, cancelled: 0, interrupted: 0 },
  tokens: zeroTokens(),
  usageKnown: zeroTokens(),
  latencyMs: 0,
  timing: {
    ttftCount: 0,
    totalTtftMs: 0,
    generationCount: 0,
    totalGenerationMs: 0,
    throughputOutputTokens: 0,
  },
  failures: { http: 0, transport: 0, timeout: 0, other: 0 },
  backoffRetries: 0,
});

// 【補足】空の統計を作る（snapshotRevision は 1 から開始）。
export function createManagedModelStatistics(): ManagedModelStatistics {
  return {
    version: 1,
    snapshotRevision: 1,
    observedAt: 0,
    rawOutputTokensTotal: 0,
    coverage: { gaps: [] },
    totals: createManagedModelMetricBucket(),
    sources: {
      main: createManagedModelMetricBucket(),
      hook: createManagedModelMetricBucket(),
      compression: createManagedModelMetricBucket(),
    },
    models: [],
    overflow: createManagedModelMetricBucket(),
    recent: [],
    modelBreakdownOmitted: false,
    samplesTruncated: false,
  };
}

// 【補足】欠落理由を追加する。MODEL_STATISTICS_GAPS の定義順を保ち、重複しないように再構築する。
export function addModelStatisticsGap(
  statistics: ManagedModelStatistics,
  gap: ModelStatisticsGap,
): void {
  statistics.coverage.gaps = MODEL_STATISTICS_GAPS.filter(
    (item) => item === gap || statistics.coverage.gaps.includes(item),
  );
}

// 【補足】飽和加算: 安全な整数の上限を超えるなら上限で止め、counter_overflow を記録する。
function plus(
  a: number,
  b: number,
  statistics: ManagedModelStatistics,
): number {
  if (a > Number.MAX_SAFE_INTEGER - b) {
    addModelStatisticsGap(statistics, 'counter_overflow');
    return Number.MAX_SAFE_INTEGER;
  }
  return a + b;
}

// 【補足】モデル名から制御文字を除き、128 バイト以内に切り詰める（文字単位なので UTF-8 が壊れない）。空なら 'unknown'。
export function boundedModelName(value: string): string {
  let result = '';
  for (const character of value) {
    if (isControlCharacter(character)) continue;
    if (
      Buffer.byteLength(result + character) >
      MANAGED_MODEL_STATISTICS_LIMITS.nameBytes
    )
      break;
    result += character;
  }
  return result || 'unknown';
}

// 【補足】モデル呼び出しの観測 1 件を統計に加算する（statistics を直接変更する）。
// 1. モデル名のハッシュでモデル別エントリを探し、なければ上限内で新規作成（上限超過なら overflow に集計）
// 2. 使用量からトークン数を算出。入力は promptTokenCount（0 ならキャッシュ分で代用）、出力は
//    outputTokenCount()（telemetry/gen-ai-usage.ts。total−input から導出し、できなければ認証種別 authType に応じて
//    思考トークン thoughts を加算するか決める）、合計は totalTokenCount（正の値のとき）か入力+出力
// 3. 不明なトークン種別があれば missing_usage、中断なら interrupted_observation を記録
// 4. totals・source 別・モデル別（または overflow）の 3 バケットに同じ値を加算。生成時間は 100ms 以上のときだけ
//    スループット計算に使う（短すぎる計測は誤差が大きいため【推測】）
// 5. 直近サンプルを追加し、20 件を超えたら古いものを捨てる
export function recordManagedModelObservation(
  statistics: ManagedModelStatistics,
  event: ModelInvocationObservation,
): void {
  const key = createHash('sha256').update(event.model).digest('hex');
  let model = statistics.models.find((entry) => entry.key === key);
  if (
    !model &&
    !statistics.modelBreakdownOmitted &&
    statistics.models.length < MANAGED_MODEL_STATISTICS_LIMITS.models
  ) {
    const name = boundedModelName(event.model);
    model = {
      key,
      name,
      nameTruncated: name !== event.model,
      metrics: createManagedModelMetricBucket(),
    };
    statistics.models.push(model);
  }
  const usage = event.usage;
  const input =
    usage?.promptTokenCount === undefined
      ? undefined
      : usage.promptTokenCount > 0
        ? usage.promptTokenCount
        : (usage.cachedContentTokenCount ?? usage.promptTokenCount);
  const rawOutput = usage?.candidatesTokenCount;
  const thoughts = usage?.thoughtsTokenCount;
  const output =
    rawOutput === undefined
      ? undefined
      : plus(
          0,
          outputTokenCount(
            {
              input: input ?? 0,
              output: rawOutput,
              thoughts: thoughts ?? 0,
              total: input === undefined ? 0 : (usage?.totalTokenCount ?? 0),
            },
            event.authType,
          ),
          statistics,
        );
  const total =
    usage?.totalTokenCount && usage.totalTokenCount > 0
      ? usage.totalTokenCount
      : input !== undefined && output !== undefined
        ? plus(input, output, statistics)
        : undefined;
  const tokens = {
    prompt: input,
    candidates: output,
    total,
    cached: usage?.cachedContentTokenCount,
    thoughts,
  };
  if (TOKEN_KEYS.some((name) => tokens[name] === undefined))
    addModelStatisticsGap(statistics, 'missing_usage');
  if (event.outcome === 'interrupted')
    addModelStatisticsGap(statistics, 'interrupted_observation');
  for (const bucket of [
    statistics.totals,
    statistics.sources[event.source],
    model?.metrics ?? statistics.overflow,
  ]) {
    bucket.requests.total = plus(bucket.requests.total, 1, statistics);
    bucket.requests[event.outcome] = plus(
      bucket.requests[event.outcome],
      1,
      statistics,
    );
    bucket.latencyMs = plus(bucket.latencyMs, event.durationMs, statistics);
    if (event.backoffRetryOrdinal > 0)
      bucket.backoffRetries = plus(bucket.backoffRetries, 1, statistics);
    if (event.failureKind)
      bucket.failures[event.failureKind] = plus(
        bucket.failures[event.failureKind],
        1,
        statistics,
      );
    for (const name of TOKEN_KEYS) {
      const value = tokens[name];
      if (value === undefined) continue;
      bucket.tokens[name] = plus(bucket.tokens[name], value, statistics);
      bucket.usageKnown[name] = plus(bucket.usageKnown[name], 1, statistics);
    }
    if (event.ttftMs !== undefined) {
      bucket.timing.ttftCount = plus(bucket.timing.ttftCount, 1, statistics);
      bucket.timing.totalTtftMs = plus(
        bucket.timing.totalTtftMs,
        event.ttftMs,
        statistics,
      );
    }
    if (
      event.generationMs !== undefined &&
      event.generationMs >= 100 &&
      output !== undefined
    ) {
      bucket.timing.generationCount = plus(
        bucket.timing.generationCount,
        1,
        statistics,
      );
      bucket.timing.totalGenerationMs = plus(
        bucket.timing.totalGenerationMs,
        event.generationMs,
        statistics,
      );
      bucket.timing.throughputOutputTokens = plus(
        bucket.timing.throughputOutputTokens,
        output,
        statistics,
      );
    }
  }
  statistics.observedAt = Math.max(statistics.observedAt, event.at);
  statistics.recent.push({
    executionId: event.executionId,
    source: event.source,
    modelKey: key,
    at: event.at,
    outcome: event.outcome,
    durationMs: event.durationMs,
    ttftMs: event.ttftMs ?? null,
    generationMs: event.generationMs ?? null,
    outputTokens: output ?? null,
    failureKind: event.failureKind,
    statusCode: event.statusCode,
    backoffRetryOrdinal: event.backoffRetryOrdinal,
  });
  if (statistics.recent.length > MANAGED_MODEL_STATISTICS_LIMITS.recent) {
    statistics.recent.shift();
    statistics.samplesTruncated = true;
  }
}

// 【補足】バケット from の値を into に加算する（モデル別内訳を overflow に畳み込むときに使う）。
function mergeBucket(
  into: ManagedModelMetricBucket,
  from: ManagedModelMetricBucket,
  statistics: ManagedModelStatistics,
): void {
  for (const key of [
    'requests',
    'tokens',
    'usageKnown',
    'timing',
    'failures',
  ] as const) {
    const target = into[key] as Record<string, number>;
    for (const [name, value] of Object.entries(from[key]))
      target[name] = plus(target[name], value, statistics);
  }
  into.latencyMs = plus(into.latencyMs, from.latencyMs, statistics);
  into.backoffRetries = plus(
    into.backoffRetries,
    from.backoffRetries,
    statistics,
  );
}

// 【補足】統計を 40 KiB 以内に収める。段階的に情報を落とす:
// 1. 直近サンプルを古い順に削除 → 2. モデル名を null に → 3. モデル別内訳を overflow に統合して削除。
// 最後に検証して返す（元の statistics は変更しない）。
export function boundManagedModelStatistics(
  statistics: ManagedModelStatistics,
): ManagedModelStatistics {
  const result = structuredClone(statistics);
  const fits = () =>
    Buffer.byteLength(JSON.stringify(result)) <=
    MANAGED_MODEL_STATISTICS_LIMITS.statisticsBytes;
  while (!fits() && result.recent.length) {
    result.recent.shift();
    result.samplesTruncated = true;
  }
  if (!fits()) for (const model of result.models) model.name = null;
  if (!fits()) {
    for (const model of result.models)
      mergeBucket(result.overflow, model.metrics, result);
    result.models = [];
    result.modelBreakdownOmitted = true;
  }
  return parseManagedModelStatistics(result);
}

// 【補足】コンテキストを件数上限（32）とサイズ上限（8 KiB）に収まるまで details を末尾から削る。
// `||=` は左辺が偽のときだけ代入する論理代入演算子。
export function boundManagedCommittedContext(
  context: ManagedCommittedContext,
): ManagedCommittedContext {
  const result = structuredClone(context);
  result.details = result.details.slice(
    0,
    MANAGED_MODEL_STATISTICS_LIMITS.details,
  );
  result.detailsTruncated ||= context.details.length !== result.details.length;
  while (
    Buffer.byteLength(JSON.stringify(result)) >
      MANAGED_MODEL_STATISTICS_LIMITS.contextBytes &&
    result.details.length
  ) {
    result.details.pop();
    result.detailsTruncated = true;
  }
  return parseManagedCommittedContext(result);
}
