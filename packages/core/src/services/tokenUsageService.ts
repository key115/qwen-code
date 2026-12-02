/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LLM API 応答 1 件ごとのトークン使用量を、ローカルの台帳（ledger）ファイル
// `<runtimeBaseDir>/usage/token-usage-YYYY-MM.jsonl`（月ごと、1 行 1 JSON の JSONL 形式）に追記し、
// 後から日別・月別に集計/エクスポートする。
// - 書き込み: packages/core/src/telemetry/loggers.ts の API 応答ログ処理が、使用統計が有効なときに
//   recordTokenUsageFromApiResponseBestEffort() を呼ぶ。
// - 集計（/stats 用）: packages/cli/src/ui/commands/statsCommand.ts → queryTokenUsage()
// - ダッシュボード用の日別×モデル別集計: packages/core/src/services/usage-dashboard-service.ts →
//   loadTokenUsageDailyByModel() ほか、「どのセッション/実行 ID の行か」という証拠（evidence）を引く getter 群。
// 集計テーブル（Map）本体の形を変えずに付随メタデータを持たせるため、WeakMap/WeakSet を
// 「テーブル → メタデータ」の外付け属性として多用している（テーブルが GC されればメタデータも消える）。
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import * as jsonl from '../utils/jsonl-utils.js';
import type { ApiResponseEvent } from '../telemetry/types.js';
import { outputIncludesThoughts } from '../telemetry/gen-ai-usage.js';
import { MAIN_SOURCE } from '../utils/subagentNameContext.js';

const debugLogger = createDebugLogger('TOKEN_USAGE');
// 【補足】台帳ファイルの配置（usage/ ディレクトリ、token-usage-YYYY-MM.jsonl）とレコード形式のバージョン。
const USAGE_DIR_NAME = 'usage';
const FILE_PREFIX = 'token-usage-';
const FILE_EXTENSION = '.jsonl';
const SCHEMA_VERSION = 1;
const UNKNOWN_AUTH_TYPE = 'unknown';

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列。
export type TokenUsagePeriod = 'day' | 'month';
export type TokenUsageExportFormat = 'json' | 'csv';

// 【補足】台帳ファイル 1 行分のレコード（API 応答 1 回分）。
// `typeof SCHEMA_VERSION` は値 SCHEMA_VERSION（=1）の型、つまりリテラル型 1 を意味する。
// id はレコードごとのランダム UUID、source はメインエージェント（MAIN_SOURCE）かサブエージェント名。
export interface TokenUsageRecord {
  schemaVersion: typeof SCHEMA_VERSION;
  id: string;
  /** Present only when the API response supplied that execution identity. （API 応答がその実行識別子を提供した場合にのみ存在する。） */
  executionId?: string;
  timestamp: string;
  /**
   * Calendar date in the local timezone of the process that wrote this record.
   * Records written from different timezones keep their original local bucket.
   *
   * 日本語
   * このレコードを書き込んだプロセスのローカルタイムゾーンでの日付（YYYY-MM-DD）。
   * 異なるタイムゾーンで書かれたレコードも、書き込み時のローカル日付の区分を保持する。
   */
  localDate: string;
  /**
   * Calendar month in the local timezone of the process that wrote this record.
   * Records written from different timezones keep their original local bucket.
   *
   * 日本語
   * このレコードを書き込んだプロセスのローカルタイムゾーンでの年月（YYYY-MM）。
   * 異なるタイムゾーンで書かれたレコードも、書き込み時のローカル月の区分を保持する。
   */
  localMonth: string;
  sessionId: string;
  model: string;
  authType: string;
  source: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  thoughtsTokens: number;
  totalTokens: number;
  /**
   * End-to-end API response duration from telemetry. This is not generation
   * duration, TTFT, or TPS; those remain owned by #4252's timing surface.
   *
   * 日本語
   * テレメトリ由来の、API 応答のエンドツーエンドの所要時間。生成時間、TTFT（最初のトークンまでの時間）、
   * TPS（毎秒トークン数）ではない。それらは #4252 のタイミング表示が担当する。
   */
  apiDurationMs: number;
}

/**
 * Query/export summary counters (`queryTokenUsage`, JSON/CSV exports).
 * Deliberately preserves raw provider-reported `outputTokens` and
 * `thoughtsTokens` columns while normalizing `totalTokens` to count reasoning
 * once according to each record's `authType`. By contrast,
 * `TokenUsageDayModelTotals` normalizes `outputTokens` into billing output so
 * dashboard and `/stats` surfaces satisfy `inputTokens + outputTokens === totalTokens`.
 *
 * 日本語
 * 問い合わせ/エクスポート用の集計カウンタ（`queryTokenUsage`、JSON/CSV エクスポート）。
 * プロバイダーが報告した生の `outputTokens` と `thoughtsTokens` の列は意図的にそのまま残しつつ、
 * `totalTokens` は各レコードの `authType` に従って推論（reasoning）トークンを 1 回だけ数えるよう正規化する。
 * 対照的に `TokenUsageDayModelTotals` は `outputTokens` を課金上の出力に正規化するので、
 * ダッシュボードや `/stats` では `inputTokens + outputTokens === totalTokens` が成り立つ。
 */
export interface TokenUsageTotals {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  thoughtsTokens: number;
  totalTokens: number;
  apiDurationMs: number;
}

// 【補足】グループ（モデル別・認証方式別・モデル×認証方式別・ソース別）ごとの集計。key がグループの識別子。
export interface TokenUsageGroupSummary extends TokenUsageTotals {
  key: string;
  model?: string;
  authType?: string;
  source?: string;
}

// 【補足】queryTokenUsage() の戻り値。period/value は対象期間（例: 'day' / '2026-12-02'）。
// 各グループ配列は totalTokens の降順（同数ならキーの辞書順）で並ぶ。
export interface TokenUsageSummary {
  period: TokenUsagePeriod;
  value: string;
  generatedAt: string;
  totals: TokenUsageTotals;
  byModel: TokenUsageGroupSummary[];
  byAuthType: TokenUsageGroupSummary[];
  byModelAndAuthType: TokenUsageGroupSummary[];
  bySource: TokenUsageGroupSummary[];
}

export interface TokenUsageQuery {
  period: TokenUsagePeriod;
  value?: string;
}

export interface TokenUsageExportOptions extends TokenUsageQuery {
  format: TokenUsageExportFormat;
}

function createEmptyTotals(): TokenUsageTotals {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    thoughtsTokens: 0,
    totalTokens: 0,
    apiDurationMs: 0,
  };
}

// 【補足】レコード 1 件を集計カウンタに加算する。totalTokens は「入力 + 正規化済み出力」の合計を優先し、
// それが 0（各内訳が報告されなかった）ならプロバイダー報告の総数を使う。
function addRecordToTotals(
  totals: TokenUsageTotals,
  record: TokenUsageRecord,
): void {
  const componentTotal = record.inputTokens + normalizedOutputTokens(record);
  totals.requests += 1;
  totals.inputTokens += record.inputTokens;
  totals.outputTokens += record.outputTokens;
  totals.cachedTokens += record.cachedTokens;
  totals.thoughtsTokens += record.thoughtsTokens;
  // Some providers report a grand total without its component counts.
  // 一部のプロバイダーは内訳なしで総数だけを報告する。
  totals.totalTokens += componentTotal || record.totalTokens;
  totals.apiDurationMs += record.apiDurationMs;
}

// 【補足】推論トークンを 1 回だけ含む「課金上の出力トークン数」を返す。
// OpenAI 互換や Qwen OAuth など outputIncludesThoughts() が true の認証方式では、出力数に既に
// 推論トークンが含まれているのでそのまま。それ以外（Gemini 等）は出力 + 推論を足す。
function normalizedOutputTokens(record: TokenUsageRecord): number {
  return outputIncludesThoughts(record.authType)
    ? record.outputTokens
    : record.outputTokens + record.thoughtsTokens;
}

// 【補足】Date をローカルタイムゾーンの 'YYYY-MM-DD' と 'YYYY-MM' に変換する（getMonth() は 0 始まりなので +1）。
function getLocalDateParts(date: Date): { date: string; month: string } {
  const year = date.getFullYear();
  const monthNumber = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return {
    date: `${year}-${monthNumber}-${day}`,
    month: `${year}-${monthNumber}`,
  };
}

function currentPeriodValue(period: TokenUsagePeriod): string {
  const parts = getLocalDateParts(new Date());
  return period === 'day' ? parts.date : parts.month;
}

// 【補足】'YYYY-MM-DD' 形式かつ実在する日付か（うるう年を考慮）を検証する。
function isValidDay(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) {
    return false;
  }
  const daysInMonth = [
    31,
    isLeapYear(year) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  return day <= daysInMonth[month - 1]!;
}

function isValidMonth(value: string): boolean {
  const match = /^(\d{4})-(\d{2})$/.exec(value);
  if (!match) {
    return false;
  }
  const month = Number(match[2]);
  return month >= 1 && month <= 12;
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

// 【補足】期間指定の値を正規化・検証する。未指定（空白のみを含む）なら今日/今月を使い、
// 形式が不正なら例外を投げる（/stats コマンドの引数エラーとして利用者に表示される）。
function normalizePeriodValue(
  period: TokenUsagePeriod,
  value?: string,
): string {
  const normalized = value?.trim() || currentPeriodValue(period);
  const isValid =
    period === 'day' ? isValidDay(normalized) : isValidMonth(normalized);
  if (!isValid) {
    throw new Error(
      `Invalid ${period} value "${normalized}". Expected ${
        period === 'day' ? 'YYYY-MM-DD' : 'YYYY-MM'
      }.`,
    );
  }
  return normalized;
}

// 【補足】台帳ディレクトリ。Storage.getRuntimeBaseDir() は通常 ~/.qwen だが、QWEN_RUNTIME_DIR や
// AsyncLocalStorage による一時的な切替（runWithResolvedRuntimeBaseDir）で変わり得る。
function usageDir(): string {
  return path.join(Storage.getRuntimeBaseDir(), USAGE_DIR_NAME);
}

export function getTokenUsageFilePath(month: string): string {
  if (!isValidMonth(month)) {
    throw new Error(`Invalid month value "${month}". Expected YYYY-MM.`);
  }
  return path.join(usageDir(), `${FILE_PREFIX}${month}${FILE_EXTENSION}`);
}

// 【補足】API 由来の数値を 0 以上の整数に丸める（undefined・NaN・負数は 0、小数は切り捨て）。
function toNonNegativeInteger(value: number | undefined): number {
  if (!Number.isFinite(value) || value === undefined || value <= 0) {
    return 0;
  }
  return Math.trunc(value);
}

function calculateInputTokens(event: ApiResponseEvent): number {
  const inputTokens = toNonNegativeInteger(event.input_token_count);
  if (inputTokens > 0) {
    return inputTokens;
  }
  // When the API omits prompt tokens, cached tokens are only a lower-bound
  // proxy for input usage and can undercount the actual input.
  // API がプロンプトトークン数を省略した場合、キャッシュ済みトークン数は入力使用量の下限の
  // 代用値にすぎず、実際の入力より少なく数える可能性がある。
  return toNonNegativeInteger(event.cached_content_token_count);
}

// 【補足】総トークン数。API の total_token_count があればそれを使い、無ければ
// 入力 + 出力 +（出力に推論が含まれない方式なら）推論 で合成する。
function calculateTotalTokens(event: ApiResponseEvent): number {
  const total = toNonNegativeInteger(event.total_token_count);
  if (total > 0) {
    return total;
  }
  return (
    calculateInputTokens(event) +
    toNonNegativeInteger(event.output_token_count) +
    (outputIncludesThoughts(event.auth_type)
      ? 0
      : toNonNegativeInteger(event.thoughts_token_count))
  );
}

// 【補足】テレメトリの ApiResponseEvent を台帳レコードに変換する。
// タイムスタンプが無い/不正ならローカル日付の算出には現在時刻を使う。モデル名・認証方式が無ければ
// 'unknown'、サブエージェント名が無ければメイン（MAIN_SOURCE）として記録する。
// `...(cond ? { key: v } : {})` はスプレッド構文で「条件付きでプロパティを追加する」TypeScript/JS の定番パターン。
export function apiResponseEventToTokenUsageRecord(
  config: Config,
  event: ApiResponseEvent,
): TokenUsageRecord {
  const timestamp = event['event.timestamp'] || new Date().toISOString();
  const date = new Date(timestamp);
  const localParts = getLocalDateParts(
    Number.isNaN(date.getTime()) ? new Date() : date,
  );
  return {
    schemaVersion: SCHEMA_VERSION,
    id: randomUUID(),
    timestamp,
    localDate: localParts.date,
    localMonth: localParts.month,
    sessionId: config.getSessionId(),
    ...(event.execution_id ? { executionId: event.execution_id } : {}),
    model: event.model || 'unknown',
    authType: event.auth_type || UNKNOWN_AUTH_TYPE,
    source: event.subagent_name || MAIN_SOURCE,
    inputTokens: calculateInputTokens(event),
    outputTokens: toNonNegativeInteger(event.output_token_count),
    cachedTokens: toNonNegativeInteger(event.cached_content_token_count),
    thoughtsTokens: toNonNegativeInteger(event.thoughts_token_count),
    totalTokens: calculateTotalTokens(event),
    apiDurationMs: toNonNegativeInteger(event.duration_ms),
  };
}

// 【補足】型ガード（type guard）関数。戻り値型 `value is TokenUsageRecord` により、true を返した後は
// 呼び出し側で value が TokenUsageRecord 型として扱われる（Java の instanceof + キャストに相当）。
// JSONL から読んだ未検証データ（unknown）を安全に使うため、全フィールドの型を確認する。
// 将来のスキーマ（schemaVersion > 現行）は解釈できないので拒否する。
function isTokenUsageRecord(value: unknown): value is TokenUsageRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Partial<TokenUsageRecord>;
  return (
    typeof record.id === 'string' &&
    (record.executionId === undefined ||
      typeof record.executionId === 'string') &&
    typeof record.sessionId === 'string' &&
    typeof record.schemaVersion === 'number' &&
    Number.isInteger(record.schemaVersion) &&
    record.schemaVersion > 0 &&
    record.schemaVersion <= SCHEMA_VERSION &&
    typeof record.timestamp === 'string' &&
    typeof record.localDate === 'string' &&
    typeof record.localMonth === 'string' &&
    typeof record.model === 'string' &&
    typeof record.authType === 'string' &&
    typeof record.source === 'string' &&
    typeof record.inputTokens === 'number' &&
    typeof record.outputTokens === 'number' &&
    typeof record.cachedTokens === 'number' &&
    typeof record.thoughtsTokens === 'number' &&
    typeof record.totalTokens === 'number' &&
    typeof record.apiDurationMs === 'number'
  );
}

// 【補足】指定月の台帳ファイルを全件読み込み、不正な行を除外して返す（queryTokenUsage 用）。
// ファイルが無ければ空配列、それ以外の読み込みエラーは例外として伝播させる。
async function readRecordsForMonth(month: string): Promise<TokenUsageRecord[]> {
  const filePath = getTokenUsageFilePath(month);
  const records = await jsonl.read<unknown>(filePath, {
    throwOnNonEnoentError: true,
  });
  const valid: TokenUsageRecord[] = [];
  let dropped = 0;
  for (const record of records) {
    if (isTokenUsageRecord(record)) {
      valid.push(record);
    } else {
      dropped++;
    }
  }
  if (dropped > 0) {
    debugLogger.warn(
      `Dropped ${dropped}/${records.length} invalid record(s) from ${filePath}`,
    );
  }
  return valid;
}

/**
 * One local day's counters for one model, summed over that day's requests.
 * `outputTokens` is normalized to billing output (including `thoughtsTokens`
 * for providers that report reasoning separately) so dashboard and `/stats`
 * breakdowns sum to `totalTokens`.
 *
 * 日本語
 * 1 つのローカル日・1 つのモデルについて、その日のリクエストを合計したカウンタ。
 * `outputTokens` は課金上の出力（推論を別報告するプロバイダーでは `thoughtsTokens` を含む）に
 * 正規化されているので、ダッシュボードや `/stats` の内訳の合計が `totalTokens` と一致する。
 */
export interface TokenUsageDayModelTotals {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  thoughtsTokens: number;
  totalTokens: number;
  /** Sum of end-to-end API response durations, for an average-latency read. （API 応答のエンドツーエンド所要時間の合計。平均レイテンシの算出用。） */
  apiDurationMs: number;
}

/** `localDate` -> model -> counters. （`localDate` → モデル名 → カウンタ、の 2 段の Map。） */
export type TokenUsageDailyByModel = Map<
  string,
  Map<string, TokenUsageDayModelTotals>
>;

/** Completed-month daily aggregates, keyed by absolute ledger file path. （完了済みの月の日別集計。台帳ファイルの絶対パスをキーとする。） */
// 【補足】過去の月のファイルは基本的に追記されないので、呼び出し側がこのキャッシュを保持して
// 再読み込みを省けるようにしている（usage-dashboard-service.ts / statsDataService.ts）。
export type TokenUsageCompletedMonthCache = Map<string, TokenUsageDailyByModel>;

// Metadata stays internal so the caller-facing aggregate map keeps its shape.
// メタデータは内部に留め、呼び出し側に見える集計 Map の形を変えないようにする。
// 【補足】以下の WeakMap/WeakSet 群は、集計テーブル（TokenUsageDailyByModel）をキーにした外付けの属性:
// - completedMonthSignatures: キャッシュ内の各ファイルの fs.Stats（mtime/size で変更検知）
// - ledgerSessionIds: 日 → モデル → その集計に寄与したセッション ID 集合
// - unidentifiedLedgerSessionIds: 実行 ID（executionId）を持たない行のセッション ID 集合
// - ledgerExecutionRows: 日 → モデル → 実行 ID 付きの行そのもの（突き合わせの証拠）
// - ledgerExecutionCounts: 証拠として数えた行数（上限 MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS）
// - incompleteLedgerEvidence: 証拠が上限超過等で不完全になったテーブルの印
// - latestLedgerDayEvidence: 最新日の行（キャッシュ再利用時の部分証拠用）
// 証拠は usage-dashboard-service.ts で「セッション記録と台帳の行が同じ API 応答か」を判定し、
// 二重計上を避けるために使われる。
const completedMonthSignatures = new WeakMap<
  TokenUsageCompletedMonthCache,
  Map<string, fs.Stats>
>();

type LedgerSessionIds = Map<string, Map<string, Set<string>>>;
const ledgerSessionIds = new WeakMap<
  TokenUsageDailyByModel,
  LedgerSessionIds
>();
const unidentifiedLedgerSessionIds = new WeakMap<
  TokenUsageDailyByModel,
  LedgerSessionIds
>();
export const MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS = 10_000;
type LedgerExecutionRows = Map<string, Map<string, TokenUsageRecord[]>>;
const ledgerExecutionRows = new WeakMap<
  TokenUsageDailyByModel,
  LedgerExecutionRows
>();
const ledgerExecutionCounts = new WeakMap<TokenUsageDailyByModel, number>();
const incompleteLedgerEvidence = new WeakSet<TokenUsageDailyByModel>();
const latestLedgerDayEvidence = new WeakMap<
  TokenUsageDailyByModel,
  { day: string; records?: TokenUsageRecord[] }
>();

// 【補足】テーブルに紐づくセッション ID メタデータを取得し、無ければ作成して登録する。
function mutableLedgerSessionIds(
  table: TokenUsageDailyByModel,
): LedgerSessionIds {
  let metadata = ledgerSessionIds.get(table);
  if (!metadata) {
    metadata = new Map();
    ledgerSessionIds.set(table, metadata);
  }
  return metadata;
}

// 【補足】指定の日・モデルで証拠として保持している実行 ID の集合（証拠が無ければ undefined）。
export function getTokenUsageExecutionIds(
  table: TokenUsageDailyByModel,
  day: string,
  model: string,
): ReadonlySet<string> | undefined {
  const records = getTokenUsageExecutionRecords(table, day, model);
  return records
    ? new Set(records.map((record) => record.executionId!))
    : undefined;
}

// 【補足】指定の日・モデルで、実行 ID を持たない行を出したセッション ID の集合。
export function getTokenUsageUnidentifiedSessionIds(
  table: TokenUsageDailyByModel,
  day: string,
  model: string,
): ReadonlySet<string> | undefined {
  return unidentifiedLedgerSessionIds.get(table)?.get(day)?.get(model);
}

// 【補足】指定の日・モデルで保持している実行 ID 付きの行（読み取り専用）。
export function getTokenUsageExecutionRecords(
  table: TokenUsageDailyByModel,
  day: string,
  model: string,
): readonly TokenUsageRecord[] | undefined {
  return ledgerExecutionRows.get(table)?.get(day)?.get(model);
}

// 【補足】このテーブルの実行証拠が完全か（上限超過などで破棄されていないか）。false のときは
// 呼び出し側は厳密な突き合わせをあきらめ、保守的なフォールバックを使う。
export function isCompleteLedgerExecutionEvidence(
  table: TokenUsageDailyByModel,
): boolean {
  return !incompleteLedgerEvidence.has(table);
}

function discardLedgerExecutionEvidence(table: TokenUsageDailyByModel): void {
  // Ambiguous-session metadata is a veto, not proof of a matching response.
  // 曖昧なセッションのメタデータは「拒否権」であって、一致する応答の証明ではない。
  // 【補足】証拠を不完全扱いにし、保持していた行とカウントを捨てる（以降は記録もしない）。
  incompleteLedgerEvidence.add(table);
  ledgerExecutionRows.delete(table);
  ledgerExecutionCounts.delete(table);
}

/** Session evidence behind the aggregate counters, never serialized to JSON. （集計カウンタの裏付けとなるセッションの証拠。JSON にはシリアライズされない。） */
export function getTokenUsageSessionIds(
  table: TokenUsageDailyByModel,
  day: string,
  model: string,
): ReadonlySet<string> | undefined {
  return ledgerSessionIds.get(table)?.get(day)?.get(model);
}

// 【補足】source テーブルに付いた ID メタデータ（index で指定した WeakMap 上のもの）を
// destination テーブル側へ和集合でマージする。
function mergeLedgerIds(
  destination: TokenUsageDailyByModel,
  source: TokenUsageDailyByModel,
  index: WeakMap<TokenUsageDailyByModel, LedgerSessionIds>,
): void {
  const sourceMetadata = index.get(source);
  if (!sourceMetadata) return;
  let destinationMetadata = index.get(destination);
  if (!destinationMetadata) {
    destinationMetadata = new Map();
    index.set(destination, destinationMetadata);
  }
  for (const [day, models] of sourceMetadata) {
    const destinationModels = destinationMetadata.get(day) ?? new Map();
    destinationMetadata.set(day, destinationModels);
    for (const [model, ids] of models) {
      const merged = new Set(destinationModels.get(model));
      for (const id of ids) merged.add(id);
      destinationModels.set(model, merged);
    }
  }
}

export function mergeTokenUsageSessionIds(
  destination: TokenUsageDailyByModel,
  source: TokenUsageDailyByModel,
): void {
  mergeLedgerIds(destination, source, ledgerSessionIds);
}

// 【補足】実行証拠（行・件数・ID 無しセッション）を source から destination へマージする。
// どちらかが不完全、または合計件数が上限を超えるなら destination の証拠を破棄して不完全扱いにする。
function mergeLedgerExecutionRows(
  destination: TokenUsageDailyByModel,
  source: TokenUsageDailyByModel,
): void {
  mergeLedgerIds(destination, source, unidentifiedLedgerSessionIds);
  if (
    incompleteLedgerEvidence.has(destination) ||
    incompleteLedgerEvidence.has(source)
  ) {
    discardLedgerExecutionEvidence(destination);
    return;
  }
  const sourceRows = ledgerExecutionRows.get(source);
  if (!sourceRows && !unidentifiedLedgerSessionIds.has(source)) return;
  const sourceCount = ledgerExecutionCounts.get(source) ?? 0;
  const destinationCount = ledgerExecutionCounts.get(destination) ?? 0;
  if (destinationCount + sourceCount > MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS) {
    discardLedgerExecutionEvidence(destination);
    return;
  }
  let destinationRows = ledgerExecutionRows.get(destination);
  if (!destinationRows) {
    destinationRows = new Map();
    ledgerExecutionRows.set(destination, destinationRows);
  }
  for (const [day, models] of sourceRows ?? []) {
    const destinationModels = destinationRows.get(day) ?? new Map();
    destinationRows.set(day, destinationModels);
    for (const [model, records] of models) {
      const existing = destinationModels.get(model);
      if (!existing) {
        destinationModels.set(model, [...records]);
        continue;
      }
      for (let index = 0, length = records.length; index < length; index++) {
        existing.push(records[index]!);
      }
    }
  }
  ledgerExecutionCounts.set(destination, destinationCount + sourceCount);
}

export function mergeTokenUsageExecutionIds(
  destination: TokenUsageDailyByModel,
  source: TokenUsageDailyByModel,
): void {
  mergeLedgerExecutionRows(destination, source);
}

// 【補足】テーブル内で最も新しい日の行を記憶する。より新しい日が来たら置き換え、同じ日なら追加。
// 上限件数に達したら行は捨てて日付だけを残す（＝その日の部分証拠は使えない）。
function rememberLatestLedgerDay(
  table: TokenUsageDailyByModel,
  record: TokenUsageRecord,
): void {
  const previous = latestLedgerDayEvidence.get(table);
  if (previous && record.localDate < previous.day) return;
  if (!previous || record.localDate > previous.day) {
    latestLedgerDayEvidence.set(table, {
      day: record.localDate,
      records: [record],
    });
    return;
  }
  if (!previous.records) return;
  if (previous.records.length >= MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS) {
    latestLedgerDayEvidence.set(table, { day: previous.day });
    return;
  }
  previous.records.push(record);
}

// 【補足】レコードの (日, モデル) にセッション ID を登録する。
function rememberLedgerSession(
  table: TokenUsageDailyByModel,
  record: TokenUsageRecord,
): void {
  const metadata = mutableLedgerSessionIds(table);
  const models = metadata.get(record.localDate) ?? new Map();
  metadata.set(record.localDate, models);
  const sessionIds = models.get(record.model) ?? new Set<string>();
  if (record.sessionId) sessionIds.add(record.sessionId);
  models.set(record.model, sessionIds);
}

// 【補足】レコードを実行証拠として記録する。
// - executionId 無し: そのセッション ID を「ID 無し」集合に登録し、件数だけ数える（行は保持しない）。
// - executionId あり: 行を (日, モデル) ごとに保持し、件数を数える。
// - 件数が上限に達したら証拠全体を破棄する。
function rememberLedgerExecution(
  table: TokenUsageDailyByModel,
  record: TokenUsageRecord,
): void {
  if (!record.executionId) {
    let metadata = unidentifiedLedgerSessionIds.get(table);
    if (!metadata) {
      metadata = new Map();
      unidentifiedLedgerSessionIds.set(table, metadata);
    }
    const models = metadata.get(record.localDate) ?? new Map();
    metadata.set(record.localDate, models);
    const sessionIds = models.get(record.model) ?? new Set<string>();
    if (record.sessionId) sessionIds.add(record.sessionId);
    models.set(record.model, sessionIds);
    if (incompleteLedgerEvidence.has(table)) return;
  }
  if (incompleteLedgerEvidence.has(table)) return;
  const count = ledgerExecutionCounts.get(table) ?? 0;
  if (count >= MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS) {
    discardLedgerExecutionEvidence(table);
    return;
  }
  if (!record.executionId) {
    ledgerExecutionCounts.set(table, count + 1);
    return;
  }
  let recordsByDate = ledgerExecutionRows.get(table);
  if (!recordsByDate) {
    recordsByDate = new Map();
    ledgerExecutionRows.set(table, recordsByDate);
  }
  const executionModels = recordsByDate.get(record.localDate) ?? new Map();
  recordsByDate.set(record.localDate, executionModels);
  const records = executionModels.get(record.model) ?? [];
  records.push(record);
  executionModels.set(record.model, records);
  ledgerExecutionCounts.set(table, count + 1);
}

// 【補足】レコード 1 件を日別×モデル別のカウンタに加算（direction=1）または減算（direction=-1）する。
// `1 | -1` は数値リテラルのユニオン型で、それ以外の値は渡せない。
function applyTokenUsageRecordToDaily(
  table: TokenUsageDailyByModel,
  record: TokenUsageRecord,
  direction: 1 | -1,
): void {
  let byModel = table.get(record.localDate);
  if (!byModel) {
    byModel = new Map();
    table.set(record.localDate, byModel);
  }
  let totals = byModel.get(record.model);
  if (!totals) {
    totals = {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: 0,
      apiDurationMs: 0,
    };
    byModel.set(record.model, totals);
  }
  const normalizedOutput = normalizedOutputTokens(record);
  totals.requests += direction;
  totals.inputTokens += direction * record.inputTokens;
  totals.outputTokens += direction * normalizedOutput;
  totals.cachedTokens += direction * record.cachedTokens;
  totals.thoughtsTokens += direction * record.thoughtsTokens;
  const componentTotal = record.inputTokens + normalizedOutput;
  totals.totalTokens += direction * (componentTotal || record.totalTokens);
  totals.apiDurationMs += direction * record.apiDurationMs;
}

// 【補足】重複していた行を集計から取り除くために使う（usage-dashboard-service.ts の deduplicateScopedLedgers）。
export function subtractTokenUsageFromDailyByModel(
  table: TokenUsageDailyByModel,
  record: TokenUsageRecord,
): void {
  applyTokenUsageRecordToDaily(table, record, -1);
}

// 【補足】1 か月分の台帳ファイルをストリーム読み込み（readline で 1 行ずつ、for await で非同期反復）し、
// sinceLocalDate 以降のレコードをテーブルへ集計しつつ、セッション/実行の証拠も記録する。
// 巨大ファイルでも全体をメモリに載せないためのストリーミング処理。finally で必ずストリームを閉じる。
async function accumulateMonthByDay(
  filePath: string,
  sinceLocalDate: string,
  table: TokenUsageDailyByModel,
): Promise<void> {
  const fileStream = fs.createReadStream(filePath);
  const rl = readline.createInterface({
    input: fileStream,
    crlfDelay: Infinity,
  });
  let dropped = 0;
  try {
    for await (const line of rl) {
      if (line.trim().length === 0) continue;
      for (const record of jsonl.parseLineTolerant<unknown>(line, filePath)) {
        if (!isTokenUsageRecord(record)) {
          dropped++;
          continue;
        }
        if (record.localDate < sinceLocalDate) continue;
        rememberLatestLedgerDay(table, record);
        rememberLedgerSession(table, record);
        rememberLedgerExecution(table, record);
        applyTokenUsageRecordToDaily(table, record, 1);
      }
    }
  } finally {
    rl.close();
    fileStream.destroy();
  }
  if (dropped > 0) {
    debugLogger.warn(`Dropped ${dropped} invalid record(s) from ${filePath}`);
  }
}

/**
 * Aggregate the per-request ledger into per-local-day, per-model counters.
 * Each month is streamed; at most MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS
 * complete rows are retained per table for identity proof. Beyond that budget,
 * execution evidence is discarded and exact matching is unavailable, while
 * ordinary counters continue to accumulate for a conservative fallback.
 * Only months at/after `sinceLocalDate`'s month are opened, and records older
 * than `sinceLocalDate` are skipped.
 *
 * Unlike a session summary, a ledger record is written once, when the response
 * arrives, and carries the local day it happened on — so these counters neither
 * re-count a resumed conversation's replayed history nor attribute a session's
 * whole spend to the day it ended.
 *
 * A missing usage directory yields an empty table (usage statistics may be
 * disabled). Any other read error propagates: a partially read month would
 * silently understate the window. A completed-month cache is reused only when file mtime/size still match, so appends invalidate its aggregate.
 * the current and future month files are always re-read.
 *
 * 日本語
 * リクエスト単位の台帳を、ローカル日別・モデル別のカウンタに集計する。
 * 各月はストリーム処理され、識別の証明用には 1 テーブルあたり最大
 * MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS 件の完全な行だけを保持する。その予算を超えると実行の証拠は
 * 破棄されて厳密な照合はできなくなるが、通常のカウンタは保守的なフォールバックのために集計を続ける。
 * `sinceLocalDate` の月以降の月だけを開き、`sinceLocalDate` より古いレコードは読み飛ばす。
 *
 * セッションのサマリーと違い、台帳のレコードは応答が届いた時点で 1 回だけ書かれ、発生したローカル日を
 * 持つ。そのため、再開した会話で再生された履歴を二重に数えることも、セッション全体の消費を
 * セッション終了日に寄せてしまうこともない。
 *
 * 使用量ディレクトリが無ければ空のテーブルを返す（使用統計が無効な場合がある）。それ以外の読み込み
 * エラーは伝播させる。月の一部だけを読んだ状態では、期間の使用量を黙って過少に見せてしまうため。
 * 完了済みの月のキャッシュは、ファイルの mtime/size が一致する場合にのみ再利用されるので、追記が
 * あれば集計は無効化される。当月と未来の月のファイルは常に読み直す。
 *
 * 【補足】処理の流れ:
 * 1. usage ディレクトリのファイル一覧を名前順に走査し、token-usage-YYYY-MM.jsonl のうち対象月以降を選ぶ。
 * 2. 過去の月 + キャッシュ指定あり: mtime/size が一致するキャッシュを再利用、無ければ月全体を集計して
 *    キャッシュする（stat は集計「前」に取り、集計中の追記で次回確実に無効化されるようにする）。
 *    sinceLocalDate が月の途中なら、証拠は期間内のものだけを使う（最新日の証拠を再利用できなければ再集計）。
 * 3. 当月・未来の月、またはキャッシュ無し: 直接 table に集計する。
 */
export async function loadTokenUsageDailyByModel(
  sinceLocalDate: string,
  completedMonthCache?: TokenUsageCompletedMonthCache,
): Promise<TokenUsageDailyByModel> {
  const table: TokenUsageDailyByModel = new Map();
  const dir = usageDir();
  let files: string[];
  try {
    files = await fs.promises.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return table;
    throw error;
  }
  const sinceMonth = sinceLocalDate.slice(0, 7);
  const currentMonth = getLocalDateParts(new Date()).month;
  for (const file of files.sort()) {
    if (!file.startsWith(FILE_PREFIX) || !file.endsWith(FILE_EXTENSION)) {
      continue;
    }
    const month = file.slice(FILE_PREFIX.length, -FILE_EXTENSION.length);
    if (!isValidMonth(month) || month < sinceMonth) continue;
    const filePath = path.join(dir, file);
    if (completedMonthCache && month < currentMonth) {
      let monthTable = completedMonthCache.get(filePath);
      if (monthTable) {
        const previous = completedMonthSignatures
          .get(completedMonthCache)
          ?.get(filePath);
        if (!previous) {
          monthTable = undefined;
        } else {
          const stats = await fs.promises.stat(filePath);
          if (
            stats.mtimeMs !== previous.mtimeMs ||
            stats.size !== previous.size
          ) {
            monthTable = undefined;
          }
        }
      }
      if (!monthTable) {
        // A later append must invalidate this snapshot, not inherit its new signature.
        // 後からの追記はこのスナップショットを無効化しなければならず、新しいシグネチャを引き継いではならない。
        const stats = await fs.promises.stat(filePath);
        monthTable = new Map();
        await accumulateMonthByDay(filePath, '', monthTable);
        completedMonthCache.set(filePath, monthTable);
        const signatures =
          completedMonthSignatures.get(completedMonthCache) ?? new Map();
        signatures.set(filePath, stats);
        completedMonthSignatures.set(completedMonthCache, signatures);
      }
      let aggregates = monthTable;
      if (sinceLocalDate > `${month}-01`) {
        // Reuse whole-month aggregates, but never their out-of-window evidence.
        // 月全体の集計は再利用するが、期間外の証拠は決して使わない。
        const cachedEvidence = reusableLatestDayEvidence(
          monthTable,
          sinceLocalDate,
        );
        const scopedEvidence: TokenUsageDailyByModel =
          cachedEvidence ?? new Map();
        if (!cachedEvidence) {
          await accumulateMonthByDay(filePath, sinceLocalDate, scopedEvidence);
          aggregates = scopedEvidence;
        }
        mergeTokenUsageSessionIds(table, scopedEvidence);
        mergeTokenUsageExecutionIds(table, scopedEvidence);
      } else {
        mergeTokenUsageSessionIds(table, monthTable);
        mergeTokenUsageExecutionIds(table, monthTable);
      }
      for (const [day, byModel] of aggregates) {
        if (day < sinceLocalDate) continue;
        let destination = table.get(day);
        if (!destination) {
          destination = new Map();
          table.set(day, destination);
        }
        for (const [model, totals] of byModel) {
          const existing = destination.get(model);
          if (existing) {
            existing.requests += totals.requests;
            existing.inputTokens += totals.inputTokens;
            existing.outputTokens += totals.outputTokens;
            existing.cachedTokens += totals.cachedTokens;
            existing.thoughtsTokens += totals.thoughtsTokens;
            existing.totalTokens += totals.totalTokens;
            existing.apiDurationMs += totals.apiDurationMs;
          } else {
            destination.set(model, { ...totals });
          }
        }
      }
    } else {
      await accumulateMonthByDay(filePath, sinceLocalDate, table);
    }
  }
  return table;
}

/** The latest day can be copied without letting older rows exhaust its budget. （最新日は、古い行に証拠の予算を使い切られることなくコピーできる。） */
// 【補足】キャッシュ済みの月テーブルが day（=sinceLocalDate）を最新日として完全な行を持っていれば、
// その行だけから新しい証拠テーブルを作って返す。条件を満たさなければ undefined（呼び出し側で再集計）。
function reusableLatestDayEvidence(
  monthTable: TokenUsageDailyByModel,
  day: string,
): TokenUsageDailyByModel | undefined {
  const latest = latestLedgerDayEvidence.get(monthTable);
  if (!monthTable.has(day) || latest?.day !== day || !latest.records) {
    return undefined;
  }
  const evidence: TokenUsageDailyByModel = new Map();
  for (const record of latest.records) {
    rememberLedgerSession(evidence, record);
    rememberLedgerExecution(evidence, record);
  }
  return evidence;
}

// 【補足】レコード配列から TokenUsageSummary（全体合計 + 4 種類のグループ別集計）を作る。
// getGroup はグループが無ければ作って Map に登録する小さなヘルパー（Java の computeIfAbsent 相当）。
function summarizeRecords(
  period: TokenUsagePeriod,
  value: string,
  records: TokenUsageRecord[],
): TokenUsageSummary {
  const totals = createEmptyTotals();
  const byModel = new Map<string, TokenUsageGroupSummary>();
  const byAuthType = new Map<string, TokenUsageGroupSummary>();
  const byModelAndAuthType = new Map<string, TokenUsageGroupSummary>();
  const bySource = new Map<string, TokenUsageGroupSummary>();

  const getGroup = (
    map: Map<string, TokenUsageGroupSummary>,
    key: string,
    fields: Pick<TokenUsageGroupSummary, 'model' | 'authType' | 'source'>,
  ): TokenUsageGroupSummary => {
    let group = map.get(key);
    if (!group) {
      group = {
        key,
        ...fields,
        ...createEmptyTotals(),
      };
      map.set(key, group);
    }
    return group;
  };

  for (const record of records) {
    addRecordToTotals(totals, record);
    addRecordToTotals(
      getGroup(byModel, record.model, { model: record.model }),
      record,
    );
    addRecordToTotals(
      getGroup(byAuthType, record.authType, { authType: record.authType }),
      record,
    );
    addRecordToTotals(
      getGroup(byModelAndAuthType, `${record.model}|${record.authType}`, {
        model: record.model,
        authType: record.authType,
      }),
      record,
    );
    addRecordToTotals(
      getGroup(bySource, record.source, { source: record.source }),
      record,
    );
  }

  const sortGroups = (
    groups: Iterable<TokenUsageGroupSummary>,
  ): TokenUsageGroupSummary[] =>
    [...groups].sort((a, b) => {
      if (b.totalTokens !== a.totalTokens) {
        return b.totalTokens - a.totalTokens;
      }
      return a.key.localeCompare(b.key);
    });

  return {
    period,
    value,
    generatedAt: new Date().toISOString(),
    totals,
    byModel: sortGroups(byModel.values()),
    byAuthType: sortGroups(byAuthType.values()),
    byModelAndAuthType: sortGroups(byModelAndAuthType.values()),
    bySource: sortGroups(bySource.values()),
  };
}

// 【補足】API 応答イベントを台帳へ 1 行追記する（書き込み完了を await できる版）。
export async function recordTokenUsageFromApiResponse(
  config: Config,
  event: ApiResponseEvent,
): Promise<void> {
  const record = apiResponseEventToTokenUsageRecord(config, event);
  await jsonl.writeLine(getTokenUsageFilePath(record.localMonth), record);
}

// 【補足】書き込み失敗ログのレート制限用の状態。エラーコード（EACCES、ENOSPC など）ごとに
// 最後に console.error した時刻と、その後抑制した回数を持ち、60 秒に 1 回だけ表示する。
// _now はテストで時刻を差し替えるための関数。
const lastLoggedTimeByCode = new Map<string, number>();
const suppressedCountByCode = new Map<string, number>();
const TOKEN_USAGE_FAILURE_LOG_COOLDOWN_MS = 60_000;
let _now: () => number = () => Date.now();

/** @internal Override the time source for testing cooldown behavior. （クールダウン動作のテスト用に時刻の取得元を差し替える。） */
export function __overrideNowForTesting(fn: () => number): void {
  _now = fn;
}

// 【補足】書き込み失敗の記録。デバッグログには毎回出し、ENOENT 以外のエラーコードがあるものは
// クールダウン付きで console.error にも出す（デバッグモード外でも永続的な失敗に気付けるように）。
function logTokenUsageWriteFailure(error: unknown): void {
  debugLogger.warn('Failed to record token usage:', error);
  const code = (error as NodeJS.ErrnoException).code;
  if (code && code !== 'ENOENT') {
    const now = _now();
    const lastTime = lastLoggedTimeByCode.get(code) ?? 0;
    if (now - lastTime > TOKEN_USAGE_FAILURE_LOG_COOLDOWN_MS) {
      lastLoggedTimeByCode.set(code, now);
      const suppressedCount = suppressedCountByCode.get(code) ?? 0;
      suppressedCountByCode.delete(code);
      const message = error instanceof Error ? error.message : String(error);
      // eslint-disable-next-line no-console -- surface persistent local write failures outside debug mode
      console.error(
        `[token-usage] Write failed (${code}):`,
        suppressedCount > 0
          ? `${message} (${suppressedCount} similar suppressed since last log)`
          : message,
      );
    } else {
      suppressedCountByCode.set(
        code,
        (suppressedCountByCode.get(code) ?? 0) + 1,
      );
    }
  }
}

/** @internal Reset token usage failure rate-limiting state. For testing only. （トークン使用量の失敗ログのレート制限状態をリセットする。テスト専用。） */
export function resetTokenUsageFailureLogging(): void {
  lastLoggedTimeByCode.clear();
  suppressedCountByCode.clear();
  _now = () => Date.now();
}

// 【補足】ベストエフォート版の記録。書き込みを待たず（`void` で Promise を意図的に放置）、失敗しても
// 例外を投げずログに残すだけ。API 応答処理（telemetry/loggers.ts）の流れを止めないための設計。
export function recordTokenUsageFromApiResponseBestEffort(
  config: Config,
  event: ApiResponseEvent,
): void {
  try {
    const record = apiResponseEventToTokenUsageRecord(config, event);
    void jsonl
      .writeLine(getTokenUsageFilePath(record.localMonth), record)
      .catch(logTokenUsageWriteFailure);
  } catch (error) {
    logTokenUsageWriteFailure(error);
  }
}

// 【補足】日または月を指定して使用量サマリーを返す。日指定でも読むのはその月のファイル 1 つで、
// localDate/localMonth で絞り込む。/stats コマンドや exportTokenUsageSummary() から使われる。
export async function queryTokenUsage(
  query: TokenUsageQuery,
): Promise<TokenUsageSummary> {
  const value = normalizePeriodValue(query.period, query.value);
  const month = query.period === 'day' ? value.slice(0, 7) : value;
  const records = (await readRecordsForMonth(month)).filter((record) =>
    query.period === 'day'
      ? record.localDate === value
      : record.localMonth === value,
  );
  return summarizeRecords(query.period, value, records);
}

// 【補足】CSV の 1 セルをエスケープする。
// - CSV インジェクション（Excel 等で =, +, -, @ 始まりのセルが数式として実行される問題）対策として、
//   それらで始まる値や、タブ/改行で始まる値の先頭に ' を付ける。
// - ", カンマ, 改行を含む値はダブルクォートで囲み、内部の " は "" に二重化する。
function csvEscape(value: string | number | undefined): string {
  const stringValue = value === undefined ? '' : String(value);
  const trimmed = stringValue.trimStart();
  const sanitized =
    /^[=+\-@]/.test(trimmed) || /^[\t\r\n]/.test(stringValue)
      ? `'${stringValue}`
      : stringValue;
  if (/[",\n\r]/.test(sanitized)) {
    return `"${sanitized.replace(/"/g, '""')}"`;
  }
  return sanitized;
}

// 【補足】グループ別集計を CSV の行（文字列配列）の配列に変換する。
function groupRows(
  period: TokenUsagePeriod,
  value: string,
  groupType: string,
  groups: TokenUsageGroupSummary[],
): string[][] {
  return groups.map((group) => [
    period,
    value,
    groupType,
    group.key,
    group.model ?? '',
    group.authType ?? '',
    group.source ?? '',
    String(group.requests),
    String(group.inputTokens),
    String(group.outputTokens),
    String(group.cachedTokens),
    String(group.thoughtsTokens),
    String(group.totalTokens),
    String(group.apiDurationMs),
  ]);
}

// 【補足】サマリーを CSV 文字列にする。先頭に全体合計行（group_type=total）、続いて
// model / auth_type / model_auth_type / source の各グループ行を並べる。
export function formatTokenUsageSummaryAsCsv(
  summary: TokenUsageSummary,
): string {
  const header = [
    'period',
    'value',
    'group_type',
    'group_key',
    'model',
    'auth_type',
    'source',
    'requests',
    'input_tokens',
    'output_tokens',
    'cached_tokens',
    'thoughts_tokens',
    'total_tokens',
    'api_duration_ms',
  ];
  const rows = [
    [
      summary.period,
      summary.value,
      'total',
      'total',
      '',
      '',
      '',
      String(summary.totals.requests),
      String(summary.totals.inputTokens),
      String(summary.totals.outputTokens),
      String(summary.totals.cachedTokens),
      String(summary.totals.thoughtsTokens),
      String(summary.totals.totalTokens),
      String(summary.totals.apiDurationMs),
    ],
    ...groupRows(summary.period, summary.value, 'model', summary.byModel),
    ...groupRows(
      summary.period,
      summary.value,
      'auth_type',
      summary.byAuthType,
    ),
    ...groupRows(
      summary.period,
      summary.value,
      'model_auth_type',
      summary.byModelAndAuthType,
    ),
    ...groupRows(summary.period, summary.value, 'source', summary.bySource),
  ];

  return [
    header.join(','),
    ...rows.map((row) => row.map(csvEscape).join(',')),
  ].join('\n');
}

export function formatTokenUsageSummaryAsJson(
  summary: TokenUsageSummary,
): string {
  return `${JSON.stringify(summary, null, 2)}\n`;
}

// 【補足】期間と形式（json/csv）を指定してサマリーをエクスポート用文字列として返す（末尾改行付き）。
export async function exportTokenUsageSummary(
  options: TokenUsageExportOptions,
): Promise<string> {
  const summary = await queryTokenUsage(options);
  return options.format === 'json'
    ? formatTokenUsageSummaryAsJson(summary)
    : `${formatTokenUsageSummaryAsCsv(summary)}\n`;
}
