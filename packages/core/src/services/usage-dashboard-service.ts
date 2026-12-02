/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 使用量ダッシュボード（トークン消費、モデル別シェア、日別推移、
// ヒートマップ、スキル呼び出し数など）のデータを組み立てる。データ源は 2 つ:
//   (a) セッション単位の使用量記録（usageHistoryService.ts の UsageSummaryRecord。セッション終了日に
//       まとめて計上される。ツール呼び出し数・変更行数・スキル等もここから）
//   (b) API 応答ごとの台帳（tokenUsageService.ts の token-usage-YYYY-MM.jsonl。応答が起きた日に計上）
// トークン系の数値は (b) を優先し、(b) で「同じ API 応答だと証明できた」モデル/セッション分だけ (a) から
// 除外することで、二重計上と取りこぼしの両方を避ける。この照合（実行 ID・フィンガープリント・
// トークン数の整合チェック）がファイルの大半を占める。
// 主な呼び出し元:
// - packages/cli/src/serve/routes/usage-stats.ts（デーモンの使用量ダッシュボード API）:
//   loadUsageDashboardSources() → buildUsageDashboard()
// - packages/cli/src/ui/utils/statsDataService.ts（/stats 画面）: buildUsageDayTable()、
//   recordTouchesLedgerDays()、countActiveSessions()、loadLedgerOrEmpty() など
import {
  aggregateUsage,
  dedupBySessionId,
  deduplicateIdentifiedRootHistory,
  getTimeRangeBounds,
  getTranscriptScope,
  identifiedConsumptionKey,
  loadPersistedUsageHistory,
  loadUsageHistoryWithLive,
  projectKeysFromRecords,
  withTranscriptScope,
  type TimeRange,
  type TranscriptScope,
  type UsageSummaryRecord,
} from './usageHistoryService.js';
import {
  getTokenUsageExecutionRecords,
  getTokenUsageSessionIds,
  getTokenUsageUnidentifiedSessionIds,
  isCompleteLedgerExecutionEvidence,
  loadTokenUsageDailyByModel,
  mergeTokenUsageExecutionIds,
  mergeTokenUsageSessionIds,
  subtractTokenUsageFromDailyByModel,
  type TokenUsageCompletedMonthCache,
  type TokenUsageDailyByModel,
  type TokenUsageDayModelTotals,
  type TokenUsageRecord,
} from './tokenUsageService.js';
import { outputTokenCount } from '../telemetry/gen-ai-usage.js';
import fs from 'node:fs';
import path from 'node:path';
import { createDebugLogger } from '../utils/debugLogger.js';
import { Storage } from '../config/storage.js';
import { SessionService } from './sessionService.js';
import { outputIncludesThoughts } from '../telemetry/gen-ai-usage.js';

const debugLogger = createDebugLogger('USAGE_DASHBOARD');

// 【補足】台帳テーブル → トランスクリプトの範囲情報（どのランタイムルート/どのセッションの
// トランスクリプトパスか、セッションごとのプロジェクト）の外付け属性。
const transcriptScopesByLedger = new WeakMap<
  TokenUsageDailyByModel,
  TranscriptScope
>();

// 【補足】台帳テーブルにトランスクリプト範囲を設定（undefined なら解除）する。
export function setLedgerTranscriptScope(
  ledgerDaily: TokenUsageDailyByModel,
  scope: TranscriptScope | undefined,
): void {
  if (scope) transcriptScopesByLedger.set(ledgerDaily, scope);
  else transcriptScopesByLedger.delete(ledgerDaily);
}

// 【補足】証拠用テーブル → セッション ID ごとのプロジェクト集合（scopedLedgerEvidence() で設定）。
const scopedProjectKeys = new WeakMap<
  TokenUsageDailyByModel,
  ReadonlyMap<string, ReadonlySet<string>>
>();

// 【補足】記録のセッションが「その記録のプロジェクトだけ」に属しているか。情報が無ければ undefined
// （判断不能）、複数プロジェクトにまたがるなら false。
function uniqueProject(
  record: UsageSummaryRecord,
  projectKeys?: ReadonlyMap<string, ReadonlySet<string>>,
): boolean | undefined {
  const projects = projectKeys?.get(record.sessionId);
  if (!projects) return undefined;
  return projects.size === 1 && projects.has(record.project);
}

/** Trailing window for the heatmap, ~6 months. （ヒートマップの既定の対象期間。約 6 か月。） */
const DEFAULT_HEATMAP_DAYS = 183;
/** Cap on the per-day series length (guards a wide `range` like `all`). （日別系列の長さの上限。`all` のような広い `range` 対策。） */
const MAX_DAILY_DAYS = 92;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
/**
 * Trailing days of per-request ledger loaded for the dashboard. Matches the
 * route's `heatmapDays` clamp, so one load covers every window a caller can ask
 * for and the cached sources stay range-independent.
 *
 * 日本語
 * ダッシュボード用に読み込むリクエスト単位の台帳の日数（直近）。ルートの `heatmapDays` の上限値と
 * 一致させているので、1 回の読み込みで呼び出し側が要求し得るすべての期間をカバーでき、
 * キャッシュしたデータ源は期間（range）に依存しない。
 */
const LEDGER_WINDOW_DAYS = 366;

/**
 * Flattened totals for the selected range, powering the usage-dashboard hero +
 * breakdown tiles. All token counts are summed across every model in the range.
 *
 * 日本語
 * 選択期間の集計値をフラットにしたもの。使用量ダッシュボードのメイン表示と内訳タイルに使う。
 * トークン数はすべて、期間内の全モデルにわたって合計される。
 */
export interface UsageDashboardTotals {
  totalTokens: number;
  inputTokens: number;
  /** Output tokens with reasoning counted once, so input + output = total. （推論を 1 回だけ数えた出力トークン数。入力 + 出力 = 合計 となる。） */
  outputTokens: number;
  cachedTokens: number;
  /** Raw reasoning count; most providers already include it in outputTokens. （生の推論トークン数。ほとんどのプロバイダーは既に outputTokens に含めている。） */
  thoughtsTokens: number;
  requests: number;
  sessions: number;
  toolCalls: number;
  linesAdded: number;
  linesRemoved: number;
  /** cachedTokens / inputTokens as a 0..1 fraction (0 when there is no input). （キャッシュ読み取り率 cachedTokens / inputTokens。0〜1 の割合で、入力が無ければ 0。） */
  cacheReadRate: number;
}

/** One model's share of the range's token spend, for the model-share list. （期間内のトークン消費に占める 1 モデルの割合。モデル別シェア一覧用。） */
export interface UsageModelShare {
  model: string;
  totalTokens: number;
  /** cachedTokens / inputTokens, 0..1. （キャッシュ読み取り率、0〜1。） */
  cacheReadRate: number;
  /** totalTokens / range total, 0..1. （このモデルの totalTokens / 期間全体の合計、0〜1。） */
  share: number;
}

/** One skill's invocation count over the range, for the skill-calls table. （期間内の 1 スキルの呼び出し回数。スキル呼び出し表用。） */
export interface UsageSkillCall {
  name: string;
  count: number;
}

/** One day's tokens plus distinct active sessions recorded on that day. （1 日分のトークン数と、その日に記録された重複なしのアクティブセッション数。） */
export interface UsageDailyPoint {
  date: string;
  tokens: number;
  /** Distinct `sessionId`s from ended non-supplement records and ledger rows on this day. （この日の、終了済みかつ補足（supplement）でない記録と台帳行に現れた重複なしの `sessionId` 数。） */
  sessions: number;
}

/** One heatmap cell: total tokens (drives intensity) + that day's cache rate. （ヒートマップの 1 セル: 合計トークン数（色の濃さを決める）+ その日のキャッシュ率。） */
export interface UsageHeatmapDay {
  tokens: number;
  /** cachedTokens / inputTokens for that day, 0..1. （その日の cachedTokens / inputTokens、0〜1。） */
  cacheReadRate: number;
}

// 【補足】ダッシュボード API のレスポンス全体（Web Shell の useDaemonUsageDashboard などが表示に使う）。
export interface UsageDashboard {
  generatedAt: string;
  /** The range these totals cover; the heatmap below is always ~6 months. （これらの集計が対象とする期間。下のヒートマップは常に約 6 か月分。） */
  // 【補足】【注意: 実装との差異】ヒートマップの日数は options.heatmapDays で変更でき（ルート側の上限は
  // LEDGER_WINDOW_DAYS=366 日）、buildUsageDashboard 内のコメントでも「UI では約 12 か月」とあるため、
  // 「常に約 6 か月」は既定値（DEFAULT_HEATMAP_DAYS=183）の場合のみ正しい。
  range: TimeRange;
  summary: UsageDashboardTotals;
  /** Per-model token share for the range, sorted by tokens desc. （期間内のモデル別トークンシェア。トークン数の降順。） */
  models: UsageModelShare[];
  /** Skill invocations for the range, sorted by count desc. （期間内のスキル呼び出し。回数の降順。） */
  skills: UsageSkillCall[];
  /** Per-day tokens + sessions across the range window (continuous axis). （期間内の日別トークン数 + セッション数（日付は連続し、欠けた日も 0 で埋める）。） */
  daily: UsageDailyPoint[];
  /** Per-day cells keyed by local `YYYY-MM-DD`, trailing `heatmapDays`. （ローカル日付 `YYYY-MM-DD` をキーとする日別セル。直近 `heatmapDays` 日分。） */
  heatmap: Record<string, UsageHeatmapDay>;
  heatmapDays: number;
}

export interface LoadUsageDashboardOptions {
  /** Aggregation window for the summary totals. Defaults to `today`. （サマリー集計の対象期間。既定は `today`。） */
  range?: TimeRange;
  /** Trailing days covered by the heatmap. Defaults to ~6 months. （ヒートマップがカバーする直近の日数。既定は約 6 か月。） */
  heatmapDays?: number;
}

/**
 * A model's token total: the reported total, or the component sum for records
 * that predate it. Shared so every usage surface applies the same fallback.
 *
 * 日本語
 * モデルのトークン合計: 報告された合計値、またはそれが無かった時代の記録では内訳の合計。
 * どの使用量表示でも同じフォールバックを適用するよう共有している。
 */
export function modelTokens(m: {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  thoughtsTokens: number;
}): number {
  return m.totalTokens || m.inputTokens + m.outputTokens + m.thoughtsTokens;
}

/** The local calendar day an epoch-ms instant falls on, as `YYYY-MM-DD`. （エポックミリ秒の時刻が属するローカルの暦日を `YYYY-MM-DD` で返す。） */
export function localDateKey(ts: number): string {
  const d = new Date(ts);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function startOfLocalDay(ms: number): Date {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d;
}

/** Local day -> model -> counters. Every token-bearing output derives from it. （ローカル日 → モデル → カウンタ。トークンを含むすべての出力はここから導出される。） */
export type UsageDayModelTable = TokenUsageDailyByModel;

// 【補足】record が「現在進行中のセッション（activeSessionRecord）」の記録か。同一オブジェクトか、
// セッション ID・プロジェクト・リクエスト実行 ID の集合が完全に一致すれば同じとみなす。
function isActiveSessionRecord(
  record: UsageSummaryRecord,
  activeSessionRecord?: UsageSummaryRecord,
): boolean {
  if (!activeSessionRecord) return false;
  if (record === activeSessionRecord) return true;
  const ids = activeSessionRecord.requestExecutionIds;
  return (
    Array.isArray(ids) &&
    ids.length > 0 &&
    record.sessionId === activeSessionRecord.sessionId &&
    record.project === activeSessionRecord.project &&
    record.requestExecutionIds?.length === ids.length &&
    ids.every((id) => record.requestExecutionIds?.includes(id))
  );
}

// 【補足】loadUsageDashboardSources() で各記録のトランスクリプト存在確認（fs.stat）を並列実行する数。
const ROOT_ASSIGNMENT_STAT_CONCURRENCY = 16;

// 【補足】「各グループから 1 つずつ値を選んで足したときに到達し得る合計値」の集合を求める
// （部分和問題の動的計画法）。状態数を maxStates、合計を maxSum で打ち切るので計算量は有界。
// stopAtTarget が指定され、その値に到達したら即座に {stopAtTarget} を返す。
// 例: groups=[[0,3],[0,5]], initial=0 → {0,3,5,8}
function boundedChoiceSums(
  choiceGroups: ReadonlyArray<readonly number[]>,
  initialSum: number,
  maxSum: number,
  maxStates: number,
  stopAtTarget?: number,
): Set<number> {
  let reachable = new Set<number>([initialSum]);
  for (const choices of choiceGroups) {
    const next = new Set<number>();
    // Iterate choices outside reachable states so the primary branch (e.g. +0
    // for optional terms) preserves every existing state before spending budget
    // on newly added sums.
    // 選択肢を外側のループ、到達済み状態を内側のループにすることで、主となる分岐（例: 任意項の +0）が
    // 既存の状態をすべて保持してから、新しく増える合計に予算（maxStates）を使うようにする。
    for (const choice of choices) {
      for (const current of reachable) {
        const candidate = current + choice;
        if (stopAtTarget !== undefined && candidate === stopAtTarget) {
          return new Set<number>([stopAtTarget]);
        }
        if (candidate <= maxSum && next.size < maxStates) {
          next.add(candidate);
        }
      }
    }
    reachable = next;
    if (reachable.size === 0) break;
  }
  return reachable;
}

// 【補足】values の部分集合で合計 target を作れるか。自明なケースを先に判定し、要素が 64 個を
// 超える場合は計算を諦めて false（保守的）とする。
function canFormSubsetSum(values: readonly number[], target: number): boolean {
  if (target === 0) return true;
  if (target < 0 || values.length === 0) return false;
  let sum = 0;
  for (const value of values) sum += value;
  if (target > sum) return false;
  if (target === sum) return true;
  if (values.length > 64) return false;
  const choiceGroups = values
    .filter((value) => value > 0 && value <= target)
    .map((value) => [0, value] as const);
  return boundedChoiceSums(choiceGroups, 0, target, 4096, target).has(target);
}

// 【補足】進行中セッションの 1 モデル分の使用量（metrics）から、既に台帳に書かれた応答分を差し引き、
// 「まだ台帳に無い分（残り）」を求める。buildUsageDayTable() で進行中セッションに対して使われる。
// 1. 入力値の妥当性（有限・非負、実行 ID の重複なし）を確認。
// 2. 成功した各実行 ID について、完全な証拠を持つ台帳テーブル群から一致する行を探す
//    （フィンガープリントが一意でなければ判定不能として undefined）。
// 3. 一致した行の合計（claimed）を metrics から引く。トークン数がプロバイダーごとに
//    「推論を出力に含むか」「total を省略するか」「キャッシュのみの入力か」で揺れるため、
//    差し引く入力値の候補と残り total の候補を複数パス（Pass 1〜4）で整合チェックして決める。
// 整合する組み合わせが見つからなければ undefined を返し、呼び出し側は metrics 全体をそのまま使う
// （台帳とも重なり得るが、黙って過少計上するよりは安全側という判断）。
function partialLiveModelUsage(
  record: UsageSummaryRecord,
  model: string,
  metrics: UsageSummaryRecord['models'][string],
  ledgerDaily?: TokenUsageDailyByModel,
  scopedEvidenceDaily?: TokenUsageDailyByModel,
  runtimeScopes?: readonly UsageDashboardSources[],
): UsageSummaryRecord['models'][string] | undefined {
  const expectedIds = successfulRequestIds(record, record);
  const errors = metrics.errors ?? 0;
  const totalLatencyMs = metrics.totalLatencyMs ?? 0;
  if (
    !expectedIds?.length ||
    !Number.isFinite(metrics.requests) ||
    !Number.isFinite(metrics.inputTokens) ||
    !Number.isFinite(metrics.outputTokens) ||
    !Number.isFinite(metrics.cachedTokens) ||
    !Number.isFinite(metrics.thoughtsTokens) ||
    !Number.isFinite(metrics.totalTokens) ||
    !Number.isFinite(errors) ||
    !Number.isFinite(totalLatencyMs) ||
    metrics.requests < 0 ||
    metrics.inputTokens < 0 ||
    metrics.outputTokens < 0 ||
    metrics.cachedTokens < 0 ||
    metrics.thoughtsTokens < 0 ||
    metrics.totalTokens < 0 ||
    errors < 0 ||
    totalLatencyMs < 0
  ) {
    return undefined;
  }
  if (new Set(expectedIds).size !== expectedIds.length) return undefined;
  const tables = [
    ...(scopedEvidenceDaily ? [scopedEvidenceDaily] : []),
    ...(ledgerDaily ? [ledgerDaily] : []),
    ...(runtimeScopes?.map((scope) => scope.ledgerDaily) ?? []),
  ].filter(isCompleteLedgerExecutionEvidence);
  const claimed = {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    thoughtsTokens: 0,
    totalTokens: 0,
    latency: 0,
  };
  const cacheOnlyInputs: number[] = [];
  let cacheOnlyInputSum = 0;
  const synthesizedTotals: number[] = [];
  const claimedRows: TokenUsageRecord[] = [];
  let claimedExtraThoughts = 0;
  let allOutputIncludesThoughts = true;
  for (const id of expectedIds) {
    const responses = new Map<string, TokenUsageRecord>();
    for (const table of tables) {
      for (const day of table.keys()) {
        const bucket = getLedgerBucketEvidence(table, day, model);
        const fingerprints = bucket.fingerprints.get(record.sessionId)?.get(id);
        const row = bucket.rows.get(record.sessionId)?.get(id);
        if (!row) continue;
        if (fingerprints?.size !== 1) return undefined;
        responses.set(fingerprints.values().next().value!, row);
      }
    }
    if (responses.size === 0) continue;
    if (responses.size > 1) return undefined;
    const row = [...responses.values()][0]!;
    if (row.model !== model) continue;
    // Live metrics keep raw candidates output and thoughts separately; deduct
    // raw row fields rather than normalized display output.
    // ライブのメトリクスは生の候補出力（candidates）と推論（thoughts）を別々に持つので、
    // 正規化した表示用の出力ではなく、行の生のフィールドを差し引く。
    claimedRows.push(row);
    claimed.requests += 1;
    claimed.inputTokens += row.inputTokens;
    claimed.outputTokens += row.outputTokens;
    claimed.cachedTokens += row.cachedTokens;
    claimed.thoughtsTokens += row.thoughtsTokens;
    claimed.totalTokens += row.totalTokens;
    claimed.latency += row.apiDurationMs ?? 0;
    if (outputIncludesThoughts(row.authType)) {
      claimedExtraThoughts += row.thoughtsTokens;
    } else {
      allOutputIncludesThoughts = false;
    }
    if (row.cachedTokens > 0 && row.inputTokens === row.cachedTokens) {
      cacheOnlyInputs.push(row.cachedTokens);
      cacheOnlyInputSum += row.cachedTokens;
    }
    const providerCoherent =
      row.inputTokens +
      row.outputTokens +
      (outputIncludesThoughts(row.authType) ? 0 : row.thoughtsTokens);
    if (row.totalTokens === providerCoherent) {
      synthesizedTotals.push(row.totalTokens);
    }
  }
  // 【補足】差し引く量が実際の量を超えるなら矛盾なので諦める。以下 rem* は差し引いた後の残り。
  const successfulCount = metrics.requests - errors;
  if (
    claimed.requests === 0 ||
    claimed.requests > successfulCount ||
    claimed.outputTokens > metrics.outputTokens ||
    claimed.cachedTokens > metrics.cachedTokens ||
    claimed.thoughtsTokens > metrics.thoughtsTokens ||
    claimed.latency > totalLatencyMs
  ) {
    return undefined;
  }
  const remRequests = metrics.requests - claimed.requests;
  const remSuccesses = successfulCount - claimed.requests;
  const remOutput = metrics.outputTokens - claimed.outputTokens;
  const remThoughts = metrics.thoughtsTokens - claimed.thoughtsTokens;
  const remCached = metrics.cachedTokens - claimed.cachedTokens;
  // 【補足】成功した応答がすべて台帳にある場合: トークンが台帳と整合すれば、残るのは失敗リクエスト数と
  // その遅延だけ（トークンは 0）。
  if (remSuccesses === 0) {
    if (!tokensCanMatchEquivalentResponses(metrics, claimedRows)) {
      return undefined;
    }
    return {
      ...metrics,
      requests: remRequests,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: 0,
      totalLatencyMs: remRequests === 0 ? 0 : totalLatencyMs - claimed.latency,
    };
  }
  if (
    metrics.totalTokens === 0 &&
    synthesizedTotals.length !== claimed.requests
  ) {
    return undefined;
  }

  const nonCacheOnlyInput = claimed.inputTokens - cacheOnlyInputSum;
  if (nonCacheOnlyInput > metrics.inputTokens) return undefined;
  const directRem = metrics.totalTokens - claimed.totalTokens;
  const componentFallbackTotal =
    metrics.inputTokens + metrics.outputTokens + metrics.thoughtsTokens;

  // Build candidate deducted inputs: full claimed, non-cache-only, and when
  // cache-only rows are few, any reachable subset sum <= metrics.inputTokens.
  // 差し引く入力トークン数の候補を作る: 一致行の入力の全量、キャッシュのみの行を除いた量、
  // そしてキャッシュのみの行が少ない場合は metrics.inputTokens 以下で到達可能な任意の部分和。
  // 【補足】「キャッシュのみの行」= inputTokens が cachedTokens と同じ行。API がプロンプト数を省略し
  // キャッシュ数で代用した（calculateInputTokens 参照）可能性があり、ライブ側では入力 0 の場合がある。
  const candidateInputSet = new Set<number>();
  if (claimed.inputTokens <= metrics.inputTokens) {
    candidateInputSet.add(claimed.inputTokens);
  }
  candidateInputSet.add(nonCacheOnlyInput);
  if (cacheOnlyInputs.length > 1 && cacheOnlyInputs.length <= 16) {
    const choiceGroups = cacheOnlyInputs.map((value) => [0, value] as const);
    for (const sum of boundedChoiceSums(
      choiceGroups,
      nonCacheOnlyInput,
      metrics.inputTokens,
      256,
    )) {
      candidateInputSet.add(sum);
    }
  }
  // For a single unpersisted successful response, 0 < remInput < remCached is impossible.
  // 未永続化の成功応答が 1 件だけなら、0 < remInput < remCached はあり得ない（キャッシュは入力の一部のため）。
  const candidateInputs = [...candidateInputSet].filter((candidateInput) => {
    const remInput = metrics.inputTokens - candidateInput;
    return !(remSuccesses === 1 && remInput > 0 && remInput < remCached);
  });
  if (candidateInputs.length === 0) return undefined;

  // 【補足】残り入力 remInput に対し、残り total が取り得る範囲を返す:
  // remMin（入力 + 出力）、remExpectedMax（推論を別計上する方式なら + 推論）、
  // remNoExtraMax（余計な加算が無い前提での最大値）。
  const remBounds = (remInput: number) => {
    const effectiveSingleInput =
      remSuccesses === 1 && remInput === 0 && remCached > 0
        ? remCached
        : remInput;
    const remMin = effectiveSingleInput + remOutput;
    const remExpectedMax = allOutputIncludesThoughts
      ? remMin
      : remMin + remThoughts;
    const remNoExtraMax =
      remSuccesses === 1
        ? remMin + remThoughts
        : remInput + remCached + remOutput + remThoughts;
    return { remMin, remExpectedMax, remNoExtraMax };
  };

  // Pass 1: tight provider-consistent match (no extra thoughts slack on OpenAI).
  // Pass 2: full coherent band [remMin, remNoExtraMax] (no dead zone) or exact
  //         componentFallbackTotal algebraic match when all totals were omitted.
  // パス 1: プロバイダーの規約と厳密に一致するか（OpenAI では推論分の余裕を持たせない）。
  // パス 2: 整合する範囲 [remMin, remNoExtraMax] 全体（取りこぼしの隙間なし）、または
  //         すべての total が省略されていた場合の componentFallbackTotal との代数的な完全一致。
  const matchStrictTotal = (
    candidateInput: number,
    tightOnly: boolean,
  ): number | undefined => {
    const remInput = metrics.inputTokens - candidateInput;
    const { remMin, remExpectedMax, remNoExtraMax } = remBounds(remInput);
    if (metrics.totalTokens === 0) return 0;
    if (tightOnly) {
      return directRem >= remMin && directRem <= remExpectedMax
        ? directRem
        : undefined;
    }
    if (directRem >= remMin && directRem <= remNoExtraMax) {
      return directRem;
    }
    const inputDelta = claimed.inputTokens - candidateInput;
    if (
      synthesizedTotals.length === claimed.requests &&
      metrics.totalTokens === componentFallbackTotal &&
      directRem ===
        remInput + remOutput + remThoughts + claimedExtraThoughts - inputDelta
    ) {
      return remExpectedMax;
    }
    return undefined;
  };

  // Pass 3: persisted rows omitted total_token_count (0 in live metrics).
  // パス 3: 永続化された行が total_token_count を省略していた（ライブのメトリクスでは 0）場合。
  // 【補足】台帳側で合成された total の部分和で差分を説明できるかを canFormSubsetSum で確かめる。
  const matchOmittedTotal = (candidateInput: number): number | undefined => {
    if (synthesizedTotals.length === 0 || metrics.totalTokens === 0) {
      return undefined;
    }
    const remInput = metrics.inputTokens - candidateInput;
    const { remMin, remNoExtraMax } = remBounds(remInput);
    const remWithCacheMin =
      remSuccesses === 1 ? remMin : remInput + remCached + remOutput;
    const candidates = [
      ...new Set([
        remMin - directRem,
        remMin + remThoughts - directRem,
        remWithCacheMin - directRem,
        remNoExtraMax - directRem,
      ]),
    ];
    const matchedOmitted = candidates.find(
      (target) => target > 0 && canFormSubsetSum(synthesizedTotals, target),
    );
    return matchedOmitted !== undefined
      ? directRem + matchedOmitted
      : undefined;
  };

  // 【補足】パス 1 → 2 → 3 → 4 の順に、各パスで全候補を試し、最初に整合した候補を採用する
  // （厳しいパスで全候補が不成立のときだけ、次の緩いパスへ進む）。
  let deductedInput: number | undefined;
  let remTotal: number | undefined;
  for (const candidateInput of candidateInputs) {
    const resolved = matchStrictTotal(candidateInput, true);
    if (resolved !== undefined) {
      deductedInput = candidateInput;
      remTotal = resolved;
      break;
    }
  }
  if (deductedInput === undefined) {
    for (const candidateInput of candidateInputs) {
      const resolved = matchStrictTotal(candidateInput, false);
      if (resolved !== undefined) {
        deductedInput = candidateInput;
        remTotal = resolved;
        break;
      }
    }
  }
  if (deductedInput === undefined) {
    for (const candidateInput of candidateInputs) {
      const resolved = matchOmittedTotal(candidateInput);
      if (resolved !== undefined) {
        deductedInput = candidateInput;
        remTotal = resolved;
        break;
      }
    }
  }
  // Pass 4: direct fallback only for unpersisted omitted total (directRem === 0)
  // or unpersisted extra total (directRem > remNoExtraMax); never 0 < directRem < remMin.
  // パス 4: 単純差分へのフォールバック。未永続化分の total が省略された場合（directRem === 0）か、
  // 未永続化分に余分な total がある場合（directRem > remNoExtraMax）に限る。0 < directRem < remMin は決して採用しない。
  if (deductedInput === undefined) {
    const eligible = candidateInputs.filter((candidateInput) => {
      const remInput = metrics.inputTokens - candidateInput;
      const { remNoExtraMax } = remBounds(remInput);
      return directRem === 0 || directRem > remNoExtraMax;
    });
    if (eligible.length === 1) {
      deductedInput = eligible[0]!;
      remTotal = directRem;
    } else if (eligible.length > 1 && eligible.includes(claimed.inputTokens)) {
      deductedInput = claimed.inputTokens;
      remTotal = directRem;
    }
  }
  if (deductedInput === undefined || remTotal === undefined) {
    return undefined;
  }
  const remInput = metrics.inputTokens - deductedInput;
  return {
    ...metrics,
    requests: remRequests,
    inputTokens: remInput,
    outputTokens: remOutput,
    cachedTokens: remCached,
    thoughtsTokens: remThoughts,
    totalTokens: remTotal,
    totalLatencyMs: totalLatencyMs - claimed.latency,
  };
}

// 【補足】記録のうち「成功した（=台帳に行がある）リクエストの実行 ID」一覧を返す。
// successfulRequestExecutionIds があれば、それが requestExecutionIds の部分集合であることを検証して返す。
// 無い場合は進行中セッションで、かつ全モデルのエラーが 0 のときに限り requestExecutionIds 全体を使う。
// 判断できなければ undefined。
function successfulRequestIds(
  record: UsageSummaryRecord,
  activeSessionRecord?: UsageSummaryRecord,
): readonly string[] | undefined {
  const direct = record.successfulRequestExecutionIds;
  if (direct !== undefined) {
    if (
      !Array.isArray(direct) ||
      !direct.every((id) => typeof id === 'string' && id.length > 0) ||
      !Array.isArray(record.requestExecutionIds) ||
      !record.requestExecutionIds.every(
        (id) => typeof id === 'string' && id.length > 0,
      )
    ) {
      return undefined;
    }
    const requestIds = new Set(record.requestExecutionIds);
    return direct.every((id) => requestIds.has(id)) ? direct : undefined;
  }
  if (
    !isActiveSessionRecord(record, activeSessionRecord) ||
    !Array.isArray(record.requestExecutionIds) ||
    !record.requestExecutionIds.every(
      (id) => typeof id === 'string' && id.length > 0,
    ) ||
    !Object.values(record.models).every((model) => (model?.errors ?? 0) === 0)
  ) {
    return undefined;
  }
  return record.requestExecutionIds;
}

// 【補足】台帳の行群の total を、記録側の targetTotal と整合させられるかを判定する。
// 各行は「total をそのまま使う」か（total を省略・合成した行なら）「0 として扱う」かを選べるとして、
// 合計が targetTotal に一致する選び方があるかを boundedChoiceSums で調べる。
function canMatchPerRowTotal(
  rows: readonly TokenUsageRecord[],
  targetTotal: number,
  inputDelta: number,
): boolean {
  let ledgerTotal = 0;
  let allCoherent = true;
  let maxExtraThoughts = 0;
  const perRowChoices: Array<readonly number[]> = [];
  for (const row of rows) {
    ledgerTotal += row.totalTokens;
    const extraThoughts = outputIncludesThoughts(row.authType)
      ? row.thoughtsTokens
      : 0;
    const providerCoherent =
      row.inputTokens +
      row.outputTokens +
      (outputIncludesThoughts(row.authType) ? 0 : row.thoughtsTokens);
    if (row.totalTokens !== providerCoherent) {
      allCoherent = false;
      perRowChoices.push([row.totalTokens]);
      continue;
    }
    maxExtraThoughts += extraThoughts;
    perRowChoices.push(row.totalTokens === 0 ? [0] : [row.totalTokens, 0]);
  }
  if (targetTotal === ledgerTotal) return true;
  if (allCoherent) {
    if (
      targetTotal === 0 ||
      targetTotal === ledgerTotal + maxExtraThoughts - inputDelta
    ) {
      return true;
    }
  }
  if (rows.length > 64) return false;
  return boundedChoiceSums(perRowChoices, 0, targetTotal, 4096).has(
    targetTotal,
  );
}

// 【補足】記録側のモデル別メトリクスと台帳の行群が「同じ応答の集合」として矛盾しないかを判定する。
// 出力・キャッシュ・推論は完全一致が必要。入力の差はキャッシュのみの行の部分和で、total は
// canMatchPerRowTotal() で説明できなければならない。
function tokensCanMatchEquivalentResponses(
  metrics: UsageSummaryRecord['models'][string],
  rows: readonly TokenUsageRecord[],
): boolean {
  const ledger = {
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    thoughtsTokens: 0,
    totalTokens: 0,
  };
  const cacheOnlyInputs: number[] = [];
  for (const row of rows) {
    ledger.inputTokens += row.inputTokens;
    ledger.outputTokens += row.outputTokens;
    ledger.cachedTokens += row.cachedTokens;
    ledger.thoughtsTokens += row.thoughtsTokens;
    ledger.totalTokens += row.totalTokens;
    if (row.cachedTokens > 0 && row.inputTokens === row.cachedTokens) {
      cacheOnlyInputs.push(row.cachedTokens);
    }
  }
  if (
    ledger.outputTokens !== metrics.outputTokens ||
    ledger.cachedTokens !== metrics.cachedTokens ||
    ledger.thoughtsTokens !== metrics.thoughtsTokens
  ) {
    return false;
  }
  const inputDelta = ledger.inputTokens - metrics.inputTokens;
  if (!canFormSubsetSum(cacheOnlyInputs, inputDelta)) {
    return false;
  }
  return canMatchPerRowTotal(rows, metrics.totalTokens, inputDelta);
}

// 【補足】記録の成功した全リクエストが台帳の行と 1 対 1 で一致すると証明できた場合に、
// その台帳が覆っているモデル名の集合を返す（証明できなければ undefined）。
// 条件: run 単位の記録（runScoped、または許可時の transcriptRebuild）であり、実行 ID が一意で、
// モデルごとの成功数と一致行数が等しく、各 ID のフィンガープリントが 1 種類で、トークン数も整合すること。
function identifiedLedgerModels(
  record: UsageSummaryRecord,
  ledgerDaily: TokenUsageDailyByModel,
  sortedLedgerDays?: readonly string[],
  allowRebuild = false,
  activeSessionRecord?: UsageSummaryRecord,
): ReadonlySet<string> | undefined {
  const successfulIds = successfulRequestIds(record, activeSessionRecord);
  if (
    record.runScoped !== true &&
    !(allowRebuild && record.transcriptRebuild === true)
  )
    return undefined;
  if (!successfulIds?.length || !identifiedConsumptionKey(record)) {
    return undefined;
  }
  const expectedIds = new Set(successfulIds);
  if (expectedIds.size !== successfulIds.length) return undefined;

  let expectedSuccesses = 0;
  for (const metrics of Object.values(record.models)) {
    const successes = metrics.requests - (metrics.errors ?? 0);
    if (successes < 0) return undefined;
    expectedSuccesses += successes;
  }
  if (expectedSuccesses !== expectedIds.size) return undefined;

  const candidateFingerprints = new Map(
    [...expectedIds].map((id) => [id, new Set<string>()] as const),
  );
  const matchedByModel = new Map<string, Set<string>>();
  const matchedRowsByModel = new Map<string, Map<string, TokenUsageRecord>>();
  for (const day of sortedLedgerDays ?? [...ledgerDaily.keys()].sort()) {
    for (const model of ledgerDaily.get(day)?.keys() ?? []) {
      if (!Object.hasOwn(record.models, model)) continue;
      const sessionIds = getLedgerSessionIds(ledgerDaily, day, model);
      if (!sessionIds?.has(record.sessionId)) continue;
      const evidence = getLedgerBucketEvidence(ledgerDaily, day, model);
      const byExecution = evidence.fingerprints.get(record.sessionId);
      if (!byExecution) continue;
      const rowsByExecution = evidence.rows.get(record.sessionId);
      const matchedRows =
        matchedRowsByModel.get(model) ?? new Map<string, TokenUsageRecord>();
      matchedRowsByModel.set(model, matchedRows);
      for (const id of candidateFingerprints.keys()) {
        const fingerprints = byExecution.get(id);
        if (fingerprints && fingerprints.size > 0) {
          const row = rowsByExecution?.get(id);
          if (row) matchedRows.set(id, row);
          for (const fingerprint of fingerprints) {
            candidateFingerprints.get(id)!.add(fingerprint);
          }
          const matched = matchedByModel.get(model) ?? new Set<string>();
          matched.add(id);
          matchedByModel.set(model, matched);
        }
      }
    }
  }
  for (const fingerprints of candidateFingerprints.values()) {
    if (fingerprints.size !== 1) return undefined;
  }

  for (const [model, metrics] of Object.entries(record.models)) {
    const successes = metrics.requests - (metrics.errors ?? 0);
    if ((matchedByModel.get(model)?.size ?? 0) !== successes) {
      return undefined;
    }
    if (
      !tokensCanMatchEquivalentResponses(metrics, [
        ...(matchedRowsByModel.get(model)?.values() ?? []),
      ])
    ) {
      return undefined;
    }
  }
  return new Set(matchedByModel.keys());
}

// 【補足】このセッションについて、指定モデルの実行証拠（フィンガープリント）がいずれかのテーブルに
// 1 件でもあるか。
function hasScopedExecutionEvidence(
  record: UsageSummaryRecord,
  ledgerDaily: TokenUsageDailyByModel,
  model: string,
  scopedEvidenceDaily: TokenUsageDailyByModel | undefined,
  sortedLedgerDays?: readonly string[],
  scopedLedgerDays?: readonly string[],
): boolean {
  for (const table of [ledgerDaily, scopedEvidenceDaily]) {
    if (!table) continue;
    const days =
      table === scopedEvidenceDaily
        ? (scopedLedgerDays ?? sortedLedgerDays ?? [...table.keys()].sort())
        : (sortedLedgerDays ?? [...table.keys()].sort());
    for (const day of days) {
      const byExecution = getLedgerIdentityEvidence(table, day, model).get(
        record.sessionId,
      );
      if (byExecution && byExecution.size > 0) return true;
    }
  }
  return false;
}

// 【補足】記録 record のモデル model の使用量が、台帳側で既に計上されている（=記録側からは除外すべき）か。
// 判定の優先順:
// 1. 実行 ID による厳密な証明（scopedEvidenceDaily → ledgerDaily → 各 runtimeScopes）が得られれば
//    その結果に従う。
// 2. 進行中セッションで、台帳に未書き込みの実行 ID があれば false（差分は partialLiveModelUsage で処理）。
// 3. run 単位の記録で実行証拠が存在するのに厳密な証明が取れなかった場合は false（不一致の証拠がある）。
// 4. 旧来の互換判定: セッションの開始日〜終了日の間に、そのモデル・そのセッションの台帳行がある日が
//    あれば true（トランスクリプト範囲がある場合は、プロジェクトとトランスクリプトパスの一意性も確認）。
function ledgerCoversModel(
  record: UsageSummaryRecord,
  model: string,
  ledgerDaily: TokenUsageDailyByModel | undefined,
  scopedEvidenceDaily?: TokenUsageDailyByModel,
  sortedLedgerDays?: readonly string[],
  scopedLedgerDays?: readonly string[],
  activeSessionRecord?: UsageSummaryRecord,
  runtimeScopes?: readonly UsageDashboardSources[],
): boolean {
  if (!ledgerDaily) return false;
  const hasCompleteEvidence =
    isCompleteLedgerExecutionEvidence(ledgerDaily) &&
    (!scopedEvidenceDaily ||
      isCompleteLedgerExecutionEvidence(scopedEvidenceDaily));
  const scope = transcriptScopesByLedger.get(ledgerDaily);
  const scopedModels =
    scopedEvidenceDaily &&
    isCompleteLedgerExecutionEvidence(scopedEvidenceDaily) &&
    (isActiveSessionRecord(record, activeSessionRecord) ||
      uniqueProject(record, scopedProjectKeys.get(scopedEvidenceDaily)) ===
        true)
      ? identifiedLedgerModels(
          record,
          scopedEvidenceDaily,
          scopedLedgerDays ??
            sortedLedgerDays ??
            [
              ...new Set([
                ...ledgerDaily.keys(),
                ...scopedEvidenceDaily.keys(),
              ]),
            ].sort(),
          true,
          activeSessionRecord,
        )
      : undefined;
  const identifiedModels =
    isCompleteLedgerExecutionEvidence(ledgerDaily) &&
    (isActiveSessionRecord(record, activeSessionRecord) ||
      uniqueProject(record, scope?.projectKeysBySession) !== false)
      ? identifiedLedgerModels(
          record,
          ledgerDaily,
          sortedLedgerDays,
          transcriptScopesByLedger.has(ledgerDaily),
          activeSessionRecord,
        )
      : undefined;
  if (scopedModels?.has(model)) return true;
  if (identifiedModels) return identifiedModels.has(model);
  if (runtimeScopes) {
    const successfulIds = new Set(
      successfulRequestIds(record, activeSessionRecord) ?? [],
    );
    const responseFingerprints = new Map<string, Set<string>>();
    for (const scope of runtimeScopes) {
      if (!isCompleteLedgerExecutionEvidence(scope.ledgerDaily)) continue;
      for (const day of scope.ledgerDaily.keys()) {
        for (const row of getTokenUsageExecutionRecords(
          scope.ledgerDaily,
          day,
          model,
        ) ?? []) {
          if (
            row.sessionId !== record.sessionId ||
            !row.executionId ||
            !successfulIds.has(row.executionId)
          ) {
            continue;
          }
          const fingerprints =
            responseFingerprints.get(row.executionId) ?? new Set<string>();
          fingerprints.add(scopedLedgerFingerprint(row)!);
          responseFingerprints.set(row.executionId, fingerprints);
        }
      }
    }
    if (
      [...responseFingerprints.values()].some(
        (fingerprints) => fingerprints.size > 1,
      )
    ) {
      return false;
    }
    for (const scope of runtimeScopes) {
      if (!isCompleteLedgerExecutionEvidence(scope.ledgerDaily)) continue;
      if (
        !isActiveSessionRecord(record, activeSessionRecord) &&
        uniqueProject(
          record,
          getTranscriptScope(scope.records)?.projectKeysBySession,
        ) === false
      ) {
        continue;
      }
      const models = identifiedLedgerModels(
        record,
        scope.ledgerDaily,
        [
          ...new Set([
            ...(sortedLedgerDays ?? [...ledgerDaily.keys()]),
            ...scope.ledgerDaily.keys(),
          ]),
        ].sort(),
        true,
        activeSessionRecord,
      );
      if (models?.has(model)) return true;
    }
  }
  if (isActiveSessionRecord(record, activeSessionRecord)) {
    if (successfulRequestIds(record, activeSessionRecord) === undefined) {
      return false;
    }
    if (Array.isArray(record.requestExecutionIds)) {
      const persistedIds = new Set<string>();
      for (const table of [
        ...(scopedEvidenceDaily ? [scopedEvidenceDaily] : []),
        ledgerDaily,
        ...(runtimeScopes?.map((scope) => scope.ledgerDaily) ?? []),
      ]) {
        if (!isCompleteLedgerExecutionEvidence(table)) continue;
        for (const [day, models] of table) {
          for (const model of models.keys()) {
            for (const row of getTokenUsageExecutionRecords(
              table,
              day,
              model,
            ) ?? []) {
              if (row.sessionId === record.sessionId && row.executionId) {
                persistedIds.add(row.executionId);
              }
            }
          }
        }
      }
      if (
        record.requestExecutionIds.some(
          (id) =>
            typeof id === 'string' && id.length > 0 && !persistedIds.has(id),
        )
      ) {
        return false;
      }
    }
  }
  const startDay = localDateKey(record.startTime);
  const endDay = localDateKey(record.timestamp);

  // Raw legacy tables without scope retain their compatibility fallback.
  // 範囲情報（scope）を持たない旧来の生テーブルは、互換のためのフォールバックを維持する。
  if (
    (hasCompleteEvidence || runtimeScopes) &&
    (record.runScoped === true || record.transcriptRebuild === true) &&
    record.models[model]?.requests > 0 &&
    record.successfulRequestExecutionIds !== undefined &&
    transcriptScopesByLedger.has(ledgerDaily) &&
    (hasScopedExecutionEvidence(
      record,
      ledgerDaily,
      model,
      scopedEvidenceDaily,
      sortedLedgerDays,
      scopedLedgerDays,
    ) ||
      runtimeScopes?.some((scope) =>
        hasScopedExecutionEvidence(
          record,
          scope.ledgerDaily,
          model,
          undefined,
          [
            ...new Set([
              ...(sortedLedgerDays ?? [...ledgerDaily.keys()]),
              ...scope.ledgerDaily.keys(),
            ]),
          ].sort(),
        ),
      ))
  ) {
    return false;
  }

  for (const day of sortedLedgerDays ?? [...ledgerDaily.keys()].sort()) {
    if (day > endDay) return false;
    if (day < startDay || !ledgerDaily.get(day)?.has(model)) continue;
    if (
      record.requestExecutionIds?.length &&
      getTokenUsageUnidentifiedSessionIds(ledgerDaily, day, model)?.has(
        record.sessionId,
      )
    ) {
      return false;
    }
    const sessionIds = getLedgerSessionIds(ledgerDaily, day, model);
    if (sessionIds && !sessionIds.has(record.sessionId)) continue;
    if (scope) {
      const projects = scope.projectKeysBySession?.get(record.sessionId);
      if (
        !isActiveSessionRecord(record, activeSessionRecord) &&
        projects &&
        (projects.size !== 1 || !projects.has(record.project))
      ) {
        return false;
      }
      const transcripts = scope.pathsBySessionId.get(record.sessionId);
      if (transcripts && transcripts.size > 1) return false;
      if (record.runScoped === true || record.transcriptRebuild === true) {
        try {
          const expectedTranscript = new SessionService(record.project, {
            runtimeBaseDir: scope.root,
          }).getSessionTranscriptPath(record.sessionId);
          if (transcripts?.size !== 1 || !transcripts.has(expectedTranscript)) {
            return false;
          }
        } catch {
          return false;
        }
      }
    }
    return true;
  }
  return false;
}

/**
 * Whether every positive-count model in a record has ledger coverage in its
 * span. A full-window comparison must not treat a different model's ledger as
 * coverage for this record. Where session evidence is available, the match
 * must also refer to this session rather than another runtime's activity.
 * `sortedLedgerDays` lets callers processing many records share one sort.
 *
 * 日本語
 * 記録内のカウントが正のすべてのモデルについて、その期間に台帳のカバーがあるか。
 * 期間全体の比較では、別モデルの台帳をこの記録のカバーとして扱ってはならない。セッションの証拠が
 * ある場合は、別ランタイムの活動ではなく、このセッションを指す一致でなければならない。
 * `sortedLedgerDays` により、多数の記録を処理する呼び出し側がソートを 1 回で共有できる。
 * 【補足】packages/cli/src/ui/utils/statsDataService.ts の canUseLedgerDelta() で、すべての記録が
 * 台帳でカバーされているか（台帳だけで差分を出せるか）の判定に使われる。
 */
export function recordTouchesLedgerDays(
  record: UsageSummaryRecord,
  ledgerDaily: TokenUsageDailyByModel | undefined,
  sortedLedgerDays?: readonly string[],
  activeSessionRecord?: UsageSummaryRecord,
): boolean {
  if (!record.models) return false;
  const models = Object.entries(record.models).filter(
    ([, model]) =>
      model.requests > 0 ||
      model.inputTokens > 0 ||
      model.outputTokens > 0 ||
      model.cachedTokens > 0 ||
      model.thoughtsTokens > 0 ||
      model.totalTokens > 0 ||
      (model.totalLatencyMs ?? 0) > 0,
  );
  return (
    models.length > 0 &&
    models.every(([model]) =>
      ledgerCoversModel(
        record,
        model,
        ledgerDaily,
        undefined,
        sortedLedgerDays,
        undefined,
        activeSessionRecord,
      ),
    )
  );
}

/**
 * The shared accounting table for every cross-session usage surface: session
 * records bucketed by the day the session ended, with covered model/session
 * entries replaced by the ledger's counters rather than replacing entire days.
 *
 * A model from one run is omitted only where it is actually covered by the
 * ledger, so the shared request is not added twice. Uncovered models and
 * sessions remain, including when only part of a record has coverage. Ledger
 * days are then summed with the remaining record rows rather than replacing an
 * entire day and deleting those genuine unmatched costs.
 *
 * 日本語
 * 複数セッションにまたがるすべての使用量表示で共有する集計テーブル: セッション記録をセッション
 * 終了日で区分し、台帳でカバーされるモデル/セッションの項目は、日全体を置き換えるのではなく
 * 台帳のカウンタで置き換える。
 *
 * ある実行のモデルは、実際に台帳でカバーされている場合にのみ除外するので、共有されたリクエストが
 * 二重に加算されることはない。カバーされていないモデルやセッションは、記録の一部だけがカバーされている
 * 場合も含めて残る。その後、台帳の日々を残った記録の行と合算する（日全体を置き換えて、本当に
 * 一致しなかったコストを消してしまうことはしない）。
 *
 * 【補足】処理は 3 段階:
 * 1. 各記録の各モデル: 台帳でカバー済みならスキップ。進行中セッションなら台帳未反映分だけ
 *    （partialLiveModelUsage）、それ以外は記録の値をセッション終了日に加算。
 * 2. 台帳の日別×モデル別カウンタをそのまま加算。
 * 3. 台帳でカバー済みのモデルのうち失敗リクエストがあるものは、失敗数と失敗時の遅延だけを追加
 *    （失敗リクエストは台帳に行が無いため）。
 */
export function buildUsageDayTable(
  records: UsageSummaryRecord[],
  ledgerDaily?: TokenUsageDailyByModel,
  sortedLedgerDays?: readonly string[],
  scopedEvidenceDaily?: TokenUsageDailyByModel,
  activeSessionRecord?: UsageSummaryRecord,
  runtimeScopes?: readonly UsageDashboardSources[],
): UsageDayModelTable {
  const table: UsageDayModelTable = new Map();
  // The caller may share this sorted array with other record span checks.
  // 呼び出し側は、このソート済み配列を他の記録の期間チェックと共有できる。
  const ledgerDays =
    sortedLedgerDays ?? (ledgerDaily ? [...ledgerDaily.keys()].sort() : []);
  const scopedLedgerDays = scopedEvidenceDaily
    ? [...new Set([...ledgerDays, ...scopedEvidenceDaily.keys()])].sort()
    : ledgerDays;
  for (const r of records) {
    if (!r.models) continue;
    const day = localDateKey(r.timestamp);
    for (const [model, m] of Object.entries(r.models)) {
      if (
        ledgerCoversModel(
          r,
          model,
          ledgerDaily,
          scopedEvidenceDaily,
          ledgerDays,
          scopedLedgerDays,
          activeSessionRecord,
          runtimeScopes,
        )
      )
        continue;
      const remaining = isActiveSessionRecord(r, activeSessionRecord)
        ? (partialLiveModelUsage(
            r,
            model,
            m,
            ledgerDaily,
            scopedEvidenceDaily,
            runtimeScopes,
          ) ?? m)
        : m;
      if (
        remaining.requests === 0 &&
        remaining.inputTokens === 0 &&
        remaining.outputTokens === 0 &&
        remaining.cachedTokens === 0 &&
        remaining.thoughtsTokens === 0 &&
        remaining.totalTokens === 0 &&
        (remaining.totalLatencyMs ?? 0) === 0
      ) {
        continue;
      }
      let byModel = table.get(day);
      if (!byModel) {
        byModel = new Map();
        table.set(day, byModel);
      }
      const totals = byModel.get(model) ?? emptyDayModelTotals();
      totals.requests += remaining.requests;
      totals.inputTokens += remaining.inputTokens;
      totals.outputTokens += remaining.outputTokens;
      totals.cachedTokens += remaining.cachedTokens;
      totals.thoughtsTokens += remaining.thoughtsTokens;
      totals.totalTokens += modelTokens(remaining);
      totals.apiDurationMs += remaining.totalLatencyMs ?? 0;
      byModel.set(model, totals);
    }
  }
  if (ledgerDaily) {
    for (const [day, byModel] of ledgerDaily) {
      const targetModels = table.get(day) ?? new Map();
      table.set(day, targetModels);
      for (const [model, totals] of byModel) {
        const existing = targetModels.get(model);
        if (!existing) {
          targetModels.set(model, { ...totals });
          continue;
        }
        existing.requests += totals.requests;
        existing.inputTokens += totals.inputTokens;
        existing.outputTokens += totals.outputTokens;
        existing.cachedTokens += totals.cachedTokens;
        existing.thoughtsTokens += totals.thoughtsTokens;
        existing.totalTokens += totals.totalTokens;
        existing.apiDurationMs += totals.apiDurationMs;
      }
    }
  }
  for (const record of records) {
    if (!record.models) continue;
    const day = localDateKey(record.timestamp);
    for (const [model, metrics] of Object.entries(record.models)) {
      if (
        !metrics.errors ||
        !ledgerCoversModel(
          record,
          model,
          ledgerDaily,
          scopedEvidenceDaily,
          ledgerDays,
          scopedLedgerDays,
          activeSessionRecord,
          runtimeScopes,
        )
      ) {
        continue;
      }
      let byModel = table.get(day);
      if (!byModel) {
        byModel = new Map();
        table.set(day, byModel);
      }
      const totals = byModel.get(model) ?? emptyDayModelTotals();
      totals.requests += metrics.errors;
      // Failure latency has session-record granularity, like duration.
      // 失敗時の遅延は、所要時間と同じくセッション記録単位の粒度しか持たない。
      totals.apiDurationMs += metrics.errorLatencyMs ?? 0;
      byModel.set(model, totals);
    }
  }
  return table;
}

function emptyDayModelTotals(): TokenUsageDayModelTotals {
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

// 【補足】日別×モデル別テーブル source の値を destination に加算マージする。
function mergeUsageDayModelTables(
  destination: UsageDayModelTable,
  source: UsageDayModelTable,
): void {
  for (const [day, models] of source) {
    const targetModels = destination.get(day) ?? new Map();
    destination.set(day, targetModels);
    for (const [model, totals] of models) {
      const existing = targetModels.get(model);
      if (!existing) {
        targetModels.set(model, { ...totals });
        continue;
      }
      existing.requests += totals.requests;
      existing.inputTokens += totals.inputTokens;
      existing.outputTokens += totals.outputTokens;
      existing.cachedTokens += totals.cachedTokens;
      existing.thoughtsTokens += totals.thoughtsTokens;
      existing.totalTokens += totals.totalTokens;
      existing.apiDurationMs += totals.apiDurationMs;
    }
  }
}

/**
 * Per-model counters summed over the local days in `[startKey, endKey]`. Day
 * buckets cannot be split by hour, so a window selects whole local days.
 *
 * 日本語
 * `[startKey, endKey]` のローカル日にわたって合計したモデル別カウンタ。日の区分は時間単位で
 * 分割できないため、期間は丸ごとのローカル日で選択される。
 * 【補足】startKey/endKey は 'YYYY-MM-DD' 文字列で、この形式なら文字列の大小比較が日付順と一致する。
 */
export function sumUsageWindowByModel(
  table: UsageDayModelTable,
  startKey: string,
  endKey: string,
): Map<string, TokenUsageDayModelTotals> {
  const models = new Map<string, TokenUsageDayModelTotals>();
  for (const [day, byModel] of table) {
    if (day < startKey || day > endKey) continue;
    for (const [model, m] of byModel) {
      const totals = models.get(model) ?? emptyDayModelTotals();
      totals.requests += m.requests;
      totals.inputTokens += m.inputTokens;
      totals.outputTokens += m.outputTokens;
      totals.cachedTokens += m.cachedTokens;
      totals.thoughtsTokens += m.thoughtsTokens;
      totals.totalTokens += m.totalTokens;
      totals.apiDurationMs += m.apiDurationMs;
      models.set(model, totals);
    }
  }
  return models;
}

// 【補足】1 日分（全モデル）の合計トークン数・入力・キャッシュを求める。
function dayTokens(byModel: Map<string, TokenUsageDayModelTotals>): {
  tokens: number;
  input: number;
  cached: number;
} {
  let tokens = 0;
  let input = 0;
  let cached = 0;
  for (const m of byModel.values()) {
    tokens += modelTokens(m);
    input += m.inputTokens;
    cached += m.cachedTokens;
  }
  return { tokens, input, cached };
}

// 【補足】期間内の各日について、ヒートマップのセル（合計トークン数とキャッシュ率）を作る。
// データのない日はセル自体を作らない（buildDaily とは異なりゼロ埋めしない）。
function buildHeatmap(
  table: UsageDayModelTable,
  startKey: string,
  endKey: string,
): Record<string, UsageHeatmapDay> {
  const heatmap: Record<string, UsageHeatmapDay> = {};
  for (const [day, byModel] of table) {
    if (day < startKey || day > endKey) continue;
    const { tokens, input, cached } = dayTokens(byModel);
    heatmap[day] = { tokens, cacheReadRate: input > 0 ? cached / input : 0 };
  }
  return heatmap;
}

/** Records whose end day falls in the inclusive local-day window. （終了日が、両端を含むローカル日の期間内にある記録。） */
export function filterUsageRecordsByLocalDay(
  records: UsageSummaryRecord[],
  startKey: string,
  endKey: string,
): UsageSummaryRecord[] {
  return records.filter((r) => {
    const day = localDateKey(r.timestamp);
    return day >= startKey && day <= endKey;
  });
}

/**
 * Counts distinct active `sessionId`s across `[startKey, endKey]` by taking
 * the union of non-supplement run records ending in the window and every
 * session recorded in the per-request ledger on days in the window.
 *
 * 日本語
 * `[startKey, endKey]` 内の重複なしのアクティブな `sessionId` を数える。期間内に終了した
 * 補足でない実行記録と、期間内の日にリクエスト単位の台帳に記録されたすべてのセッションの和集合をとる。
 * 【補足】endMs を渡すと、それより後のタイムスタンプ（未来の時刻 = 進行中扱い）の記録は除外する。
 */
export function countActiveSessions(
  records: readonly UsageSummaryRecord[],
  startKey: string,
  endKey: string,
  ledgerDaily?: TokenUsageDailyByModel,
  runtimeScopes?: readonly UsageDashboardSources[],
  endMs?: number,
): number {
  const sessions = new Set<string>();
  for (const r of records) {
    if (
      r.transcriptSupplement === true ||
      !Number.isFinite(r.timestamp) ||
      (endMs !== undefined && r.timestamp > endMs)
    ) {
      continue;
    }
    const key = localDateKey(r.timestamp);
    if (key < startKey || key > endKey) continue;
    if (r.sessionId) sessions.add(r.sessionId);
  }
  const ledgerSources = runtimeScopes
    ? runtimeScopes.map((scope) => scope.ledgerDaily)
    : ledgerDaily
      ? [ledgerDaily]
      : [];
  for (const ledger of ledgerSources) {
    for (const [day, models] of ledger) {
      if (day < startKey || day > endKey) continue;
      for (const model of models.keys()) {
        const ids = getLedgerSessionIds(ledger, day, model);
        if (!ids) continue;
        for (const id of ids) {
          if (id) sessions.add(id);
        }
      }
    }
  }
  return sessions.size;
}

/**
 * Per-day tokens + active-session counts on a continuous day axis (zero-filled).
 * Each day counts distinct `sessionId`s from ended non-supplement records on
 * that day unioned with ledger-recorded sessions on that day.
 *
 * 日本語
 * 連続した日付軸（欠けた日はゼロ埋め）上の、日別トークン数とアクティブセッション数。各日は、
 * その日に終了した補足でない記録の重複なし `sessionId` と、その日に台帳に記録されたセッションの和集合を数える。
 */
function buildDaily(
  table: UsageDayModelTable,
  records: UsageSummaryRecord[],
  startMs: number,
  endMs: number,
  ledgerDaily?: TokenUsageDailyByModel,
  runtimeScopes?: readonly UsageDashboardSources[],
): UsageDailyPoint[] {
  const startKey = localDateKey(startMs);
  const endKey = localDateKey(endMs);
  const sessionsByDay = new Map<string, Set<string>>();
  const addSession = (day: string, sessionId: string) => {
    if (!sessionId || day < startKey || day > endKey) return;
    let bucket = sessionsByDay.get(day);
    if (!bucket) {
      bucket = new Set<string>();
      sessionsByDay.set(day, bucket);
    }
    bucket.add(sessionId);
  };
  for (const r of records) {
    if (
      !Number.isFinite(r.timestamp) ||
      r.timestamp > endMs ||
      r.transcriptSupplement === true
    ) {
      continue;
    }
    addSession(localDateKey(r.timestamp), r.sessionId);
  }
  const ledgerSources = runtimeScopes
    ? runtimeScopes.map((scope) => scope.ledgerDaily)
    : ledgerDaily
      ? [ledgerDaily]
      : [];
  for (const ledger of ledgerSources) {
    for (const [day, models] of ledger) {
      if (day < startKey || day > endKey) continue;
      for (const model of models.keys()) {
        const ids = getLedgerSessionIds(ledger, day, model);
        if (!ids) continue;
        for (const id of ids) addSession(day, id);
      }
    }
  }
  const out: UsageDailyPoint[] = [];
  const cursor = startOfLocalDay(startMs);
  const last = startOfLocalDay(endMs).getTime();
  // Advance by calendar day (DST-safe) rather than fixed ms steps.
  // 固定のミリ秒刻みではなく暦日単位で進める（夏時間（DST）の切り替えでもずれない）。
  while (cursor.getTime() <= last) {
    const key = localDateKey(cursor.getTime());
    const byModel = table.get(key);
    out.push({
      date: key,
      tokens: byModel ? dayTokens(byModel).tokens : 0,
      sessions: sessionsByDay.get(key)?.size ?? 0,
    });
    cursor.setDate(cursor.getDate() + 1);
  }
  return out;
}

// 【補足】ローカル日付を deltaDays 日ずらした日の 0 時を返す（月末を超えても Date が自動で繰り上げる）。
function shiftLocalDays(base: Date, deltaDays: number): Date {
  return new Date(
    base.getFullYear(),
    base.getMonth(),
    base.getDate() + deltaDays,
  );
}

/**
 * Build the dashboard from already-loaded usage records (pure — no I/O). Split
 * out from {@link loadUsageDashboard} so a caller can load the history once and
 * cheaply re-aggregate across ranges (the Today/7D/30D toggle) rather than
 * re-reading the whole history per range.
 *
 * 日本語
 * 読み込み済みの使用量記録からダッシュボードを組み立てる（純粋関数で I/O なし）。
 * {@link loadUsageDashboard} から分離しているので、呼び出し側は履歴を 1 回読み込めば、期間ごとに
 * 履歴全体を読み直さずに安価に再集計できる（Today/7D/30D の切り替え）。
 *
 * 【補足】処理の流れ:
 * 1. 未来のタイムスタンプの記録（進行中）を除いた endedRecords から、ツール/行数/スキル用の report を作る。
 * 2. runtimeScopes（複数のランタイムルート）があればルートごとに buildUsageDayTable() して合算、
 *    無ければ records と ledgerDaily から 1 回で作る。
 * 3. 期間内のモデル別合計からサマリー・モデル別シェアを計算。
 * 4. 日別系列（最大 MAX_DAILY_DAYS 日）とヒートマップ（直近 heatmapDays 日）を作る。
 */
export function buildUsageDashboard(
  records: UsageSummaryRecord[],
  options: LoadUsageDashboardOptions = {},
  ledgerDaily?: TokenUsageDailyByModel,
  runtimeScopes?: readonly UsageDashboardSources[],
): UsageDashboard {
  const range: TimeRange = options.range ?? 'today';
  const heatmapDays =
    options.heatmapDays && options.heatmapDays > 0
      ? Math.floor(options.heatmapDays)
      : DEFAULT_HEATMAP_DAYS;

  const nowDate = new Date();
  const now = nowDate.getTime();
  const endedRecords = records.filter(
    (record) => record.transcriptSupplement === true || record.timestamp <= now,
  );
  const todayKey = localDateKey(now);
  const rangeStart = getTimeRangeBounds(range, nowDate).start;
  const rangeStartKey = localDateKey(rangeStart.getTime());
  // These fields only exist on session records, but they use the same whole-day
  // window as the token table rather than a rolling millisecond cut-off.
  // これらのフィールドはセッション記録にしか存在しないが、ミリ秒単位の移動窓ではなく、
  // トークン表と同じ丸ごとの日単位の期間を使う。
  const report = aggregateUsage(
    filterUsageRecordsByLocalDay(endedRecords, rangeStartKey, todayKey),
    'all',
  );

  const table: UsageDayModelTable = new Map();
  if (runtimeScopes) {
    const scopedEvidenceDaily = scopedLedgerEvidence(runtimeScopes);
    for (const scope of runtimeScopes) {
      mergeUsageDayModelTables(
        table,
        buildUsageDayTable(
          scope.records,
          scope.ledgerDaily,
          undefined,
          scopedEvidenceDaily,
          undefined,
          runtimeScopes,
        ),
      );
    }
  } else {
    mergeUsageDayModelTables(table, buildUsageDayTable(records, ledgerDaily));
  }
  const windowModels = sumUsageWindowByModel(table, rangeStartKey, todayKey);
  let requests = 0;
  for (const m of windowModels.values()) requests += m.requests;

  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let thoughtsTokens = 0;
  let totalTokens = 0;
  for (const m of windowModels.values()) {
    inputTokens += m.inputTokens;
    // Providers disagree on whether the output count already carries reasoning,
    // and a usage record has no auth type to consult. The reported total settles
    // it: `outputTokenCount` accepts a total inside the band both conventions
    // allow, so adding thoughtsTokens here would bill reasoning twice.
    // 出力数に推論が既に含まれるかはプロバイダーによって異なり、使用量記録には参照できる認証方式もない。
    // 報告された合計値で決着をつける: `outputTokenCount` は両方の規約が許す範囲内の合計値を受け入れるので、
    // ここで thoughtsTokens を足すと推論を二重に課金することになる。
    outputTokens += outputTokenCount(
      {
        input: m.inputTokens,
        output: m.outputTokens,
        thoughts: m.thoughtsTokens,
        total: m.totalTokens,
      },
      undefined,
    );
    cachedTokens += m.cachedTokens;
    thoughtsTokens += m.thoughtsTokens;
    totalTokens += modelTokens(m);
  }

  const summary: UsageDashboardTotals = {
    totalTokens,
    inputTokens,
    outputTokens,
    cachedTokens,
    thoughtsTokens,
    requests,
    sessions: countActiveSessions(
      endedRecords,
      rangeStartKey,
      todayKey,
      ledgerDaily,
      runtimeScopes,
      now,
    ),
    toolCalls: report.tools.totalCalls,
    linesAdded: report.files.linesAdded,
    linesRemoved: report.files.linesRemoved,
    cacheReadRate: inputTokens > 0 ? cachedTokens / inputTokens : 0,
  };

  const models: UsageModelShare[] = [...windowModels]
    .map(([model, m]) => ({
      model,
      totalTokens: modelTokens(m),
      cacheReadRate: m.inputTokens > 0 ? m.cachedTokens / m.inputTokens : 0,
      share: totalTokens > 0 ? modelTokens(m) / totalTokens : 0,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const skills: UsageSkillCall[] = report.skills.topSkills.map((s) => ({
    name: s.name,
    count: s.count,
  }));

  const dailyStart = Math.max(
    rangeStart.getTime(),
    shiftLocalDays(nowDate, -(MAX_DAILY_DAYS - 1)).getTime(),
  );
  const daily = buildDaily(
    table,
    records,
    dailyStart,
    now,
    ledgerDaily,
    runtimeScopes,
  );

  // The heatmap covers the trailing `heatmapDays` (~12 months in the UI),
  // independent of `range`.
  // ヒートマップは `range` とは無関係に、直近 `heatmapDays` 日（UI では約 12 か月）をカバーする。
  const heatmap = buildHeatmap(
    table,
    localDateKey(shiftLocalDays(nowDate, -(heatmapDays - 1)).getTime()),
    todayKey,
  );

  debugLogger.debug(
    `built dashboard range=${range} records=${records.length} ledgerDays=${ledgerDaily?.size ?? 0} models=${models.length} skills=${skills.length} dailyPoints=${daily.length}`,
  );

  return {
    generatedAt: new Date(now).toISOString(),
    range,
    summary,
    models,
    skills,
    daily,
    heatmap,
    heatmapDays,
  };
}

/** The two sources the dashboard aggregates, loaded once and cached together. （ダッシュボードが集計する 2 つのデータ源。1 回読み込み、まとめてキャッシュされる。） */
// 【補足】records はセッション記録、ledgerDaily は台帳の日別集計。runtimeScopes は複数のランタイムルート
// （ワークスペースごとの実行時ディレクトリ）を個別に扱う場合の、ルートごとの同じ組。
export interface UsageDashboardSources {
  records: UsageSummaryRecord[];
  ledgerDaily: TokenUsageDailyByModel;
  runtimeScopes?: readonly UsageDashboardSources[];
}

/**
 * Loads the ledger for a window, degrading to an empty table when it cannot be
 * read. The loader itself rethrows every non-ENOENT error so a half-read month
 * can never pass as a complete one; the decision to keep the surface usable
 * belongs here, at the composition point. An unreadable ledger then leaves the
 * record-derived attribution in place — the pre-ledger behavior — instead of
 * blanking tiles whose own source loaded fine.
 *
 * 日本語
 * 期間分の台帳を読み込み、読めなければ空のテーブルに格下げする。ローダー自体は ENOENT 以外の
 * エラーをすべて再送出し、途中までしか読めていない月が完全なものとして扱われないようにしている。
 * 画面を使える状態に保つという判断は、組み立てを行うここで下す。台帳が読めない場合は、記録由来の
 * 帰属（台帳導入前の挙動）がそのまま残り、自分のデータ源は正常に読めたタイルを空にすることはない。
 */
export async function loadLedgerOrEmpty(
  sinceLocalDate: string,
  completedMonthCache?: TokenUsageCompletedMonthCache,
): Promise<TokenUsageDailyByModel> {
  try {
    return await loadTokenUsageDailyByModel(
      sinceLocalDate,
      completedMonthCache,
    );
  } catch (error) {
    debugLogger.warn(
      `usage ledger unreadable, falling back to session-record attribution: ${error}`,
    );
    return new Map();
  }
}

/**
 * Load both dashboard sources: the session history (for sessions, tool calls,
 * changed lines and skills) and the per-request ledger's per-day counters (for
 * everything token-bearing). Read-only. The session history can be I/O heavy on
 * large histories, so callers should cache the pair and re-run
 * {@link buildUsageDashboard} per range. With an explicit root list, only those
 * known roots are read; an empty list retains the independent global history
 * instead of mixing a coincidental ambient ledger into it. Without the list,
 * the current runtime root is used.
 *
 * 日本語
 * ダッシュボードの 2 つのデータ源を読み込む: セッション履歴（セッション数、ツール呼び出し、変更行数、
 * スキル用）と、リクエスト単位の台帳の日別カウンタ（トークンを含むすべての値用）。読み取り専用。
 * 履歴が大きいとセッション履歴の読み込みは I/O が重いので、呼び出し側はこの組をキャッシュし、
 * 期間ごとに {@link buildUsageDashboard} を再実行すべき。ルートのリストを明示した場合は、その既知の
 * ルートだけを読む。空のリストなら、偶然そこにある台帳を混ぜずに独立したグローバル履歴を維持する。
 * リストが無ければ現在のランタイムルートを使う。
 *
 * 【補足】ルート指定ありの場合の流れ:
 * 1. 各ルート（+ グローバルルート ~/.qwen）を realpath と dev/ino で正規化し、同一ディレクトリを統合。
 * 2. 永続化済みの使用量記録を読み、各記録のトランスクリプトが存在するルートを並列（最大 16）に調べ、
 *    ちょうど 1 つのルートにあればそのルートへ、曖昧/不明ならグローバルルートへ割り当てる。
 * 3. ルートごとに、トランスクリプト再生による記録の再構築と台帳の読み込みを並列に行い、
 *    識別の衝突（identityConflicts）を除いて重複排除する。
 * 4. ルート間で同一の台帳行（フィンガープリント一致）を重複排除し、全体の台帳と記録を合成して返す。
 */
export async function loadUsageDashboardSources(
  ledgerRuntimeBaseDirs?: readonly string[],
): Promise<UsageDashboardSources> {
  const readAt = Date.now();
  const sinceLocalDate = localDateKey(readAt - LEDGER_WINDOW_DAYS * MS_PER_DAY);
  if (!ledgerRuntimeBaseDirs) {
    const [records, ledgerDaily] = await Promise.all([
      loadUsageHistoryWithLive({ readAt }),
      loadLedgerOrEmpty(sinceLocalDate),
    ]);
    setLedgerTranscriptScope(ledgerDaily, getTranscriptScope(records));
    return { records, ledgerDaily };
  }

  const ledgerRoots = [
    ...new Set(ledgerRuntimeBaseDirs.map((dir) => path.resolve(dir))),
  ];
  const globalRoot = path.resolve(Storage.getGlobalQwenDir());
  const canonicalize = async (root: string) => {
    let canonical: string;
    try {
      canonical = await fs.promises.realpath(root);
    } catch (error) {
      // Unresolved roots retain their per-root failure and fallback behaviour.
      // 解決できなかったルートは、ルートごとの失敗とフォールバックの挙動をそのまま保つ。
      debugLogger.warn(
        `loadUsageDashboardSources: cannot canonicalize ${root}: ${error}`,
      );
      return { root, key: root };
    }
    const stats = await fs.promises
      .stat(canonical, { bigint: true })
      .catch(() => undefined);
    return {
      root: canonical,
      // 【補足】デバイス番号と inode でディレクトリの同一性を判定する（realpath で解決できない
      // バインドマウント等の別名パスでも同じルートとみなせる）。
      // 【推測】bigint: true は大きな inode 番号が Number で精度落ちするのを防ぐため。
      key: stats?.ino ? `dev-ino:${stats.dev}:${stats.ino}` : canonical,
    };
  };
  const rootsByInput = new Map<string, string>();
  const rootsByIdentity = new Map<string, string>();
  const resolvedRoots = await Promise.all(
    [...new Set([...ledgerRoots, globalRoot])].map(async (input) => ({
      input,
      ...(await canonicalize(input)),
    })),
  );
  for (const { input, root, key } of resolvedRoots) {
    const representative = rootsByIdentity.get(key) ?? root;
    rootsByInput.set(input, representative);
    rootsByIdentity.set(key, representative);
  }
  const historyRoots = [...new Set(rootsByInput.values())];
  const uniqueLedgerRoots = new Set(
    ledgerRoots.map((root) => rootsByInput.get(root)!),
  );
  const canonicalGlobalRoot = rootsByInput.get(globalRoot)!;
  const persisted = await loadPersistedUsageHistory();
  const recordsByRoot = new Map(
    historyRoots.map((root) => [root, [] as UsageSummaryRecord[]]),
  );
  const candidatesByRecording = new Map<string, Set<string>>();
  const uniqueRecordings: Array<{
    key: string;
    sessionId: string;
    project: string;
  }> = [];
  for (const record of persisted) {
    const key = `${record.sessionId}\0${record.project}`;
    if (!candidatesByRecording.has(key)) {
      candidatesByRecording.set(key, new Set());
      uniqueRecordings.push({
        key,
        sessionId: record.sessionId,
        project: record.project,
      });
    }
  }
  const sessionServicesByRootAndProject = new Map<string, SessionService>();
  const getSessionService = (project: string, root: string): SessionService => {
    const serviceKey = `${root}\0${project}`;
    let service = sessionServicesByRootAndProject.get(serviceKey);
    if (!service) {
      service = new SessionService(project, { runtimeBaseDir: root });
      sessionServicesByRootAndProject.set(serviceKey, service);
    }
    return service;
  };
  // 【補足】簡易ワーカープール: workerCount 個の非同期関数が共有のインデックスを順に取り合う。
  // JavaScript はシングルスレッドなので `nextRecordingIndex++` に競合はなく、await の間に他のワーカーが進む。
  let nextRecordingIndex = 0;
  const workerCount = Math.min(
    ROOT_ASSIGNMENT_STAT_CONCURRENCY,
    uniqueRecordings.length,
  );
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextRecordingIndex < uniqueRecordings.length) {
        const recording = uniqueRecordings[nextRecordingIndex++]!;
        const candidates = candidatesByRecording.get(recording.key)!;
        for (const root of historyRoots) {
          try {
            const transcript = getSessionService(
              recording.project,
              root,
            ).getSessionTranscriptPath(recording.sessionId);
            if ((await fs.promises.stat(transcript)).isFile()) {
              candidates.add(root);
              if (candidates.size > 1) break;
            }
          } catch {
            // Missing or stale paths cannot assign a durable record to a root.
            // 存在しない/古いパスでは、永続化された記録をルートに割り当てられない。
          }
        }
      }
    }),
  );
  for (const record of persisted) {
    const key = `${record.sessionId}\0${record.project}`;
    const candidates = candidatesByRecording.get(key)!;
    const owner =
      candidates.size === 1 ? [...candidates][0]! : canonicalGlobalRoot;
    recordsByRoot.get(owner)!.push(record);
  }

  // 【補足】タイムスタンプが読み取り時刻より未来の run 単位記録（進行中セッションの暫定記録）は、
  // ルートごとに分けて保持し、最後に各スコープへ追加し直す。
  const futureBackedByRoot = new Map<string, UsageSummaryRecord[]>();
  const runtimeScopes = await Promise.all(
    historyRoots.map(async (root): Promise<UsageDashboardSources> => {
      const futureRecords = recordsByRoot
        .get(root)!
        .filter(
          (record) =>
            record.transcriptSupplement !== true &&
            record.runScoped === true &&
            Number.isFinite(record.timestamp) &&
            record.timestamp > readAt,
        );
      const futureConflicts = identityConflicts(futureRecords);
      futureBackedByRoot.set(root, [
        ...dedupBySessionId(
          futureRecords.filter((r) => !futureConflicts.has(r)),
        ),
        ...futureConflicts,
      ]);
      const futureSessionKeys = new Set(
        futureBackedByRoot
          .get(root)!
          .map((record) => `${record.sessionId}\0${record.project}`),
      );
      const endedDurableRecords = recordsByRoot
        .get(root)!
        .filter(
          (record) =>
            (record.transcriptSupplement === true ||
              !Number.isFinite(record.timestamp) ||
              record.runScoped !== true ||
              record.timestamp <= readAt) &&
            !(
              Number.isFinite(record.timestamp) &&
              record.timestamp > readAt &&
              record.transcriptRebuild !== true &&
              futureSessionKeys.has(`${record.sessionId}\0${record.project}`) &&
              !identifiedConsumptionKey(record)
            ),
        );
      const [rebuiltRecords, ledgerDaily] = await Promise.all([
        loadUsageHistoryWithLive({
          qwenHomeDir: root,
          persistedRecords: recordsByRoot.get(root),
          includePersistedRecords: false,
          hasPersistedHistory: persisted.length > 0,
          readAt,
        }),
        uniqueLedgerRoots.has(root)
          ? Storage.runWithResolvedRuntimeBaseDir(root, () =>
              loadLedgerOrEmpty(sinceLocalDate),
            )
          : new Map(),
      ]);
      const inputRecords = [...rebuiltRecords, ...endedDurableRecords];
      const conflicts = identityConflicts(inputRecords);
      const records = dedupBySessionId(
        inputRecords.filter((record) => !conflicts.has(record)),
      );
      // Ordinary rebuild reduction still applies unless presence/absence or
      // consumption conflicts require the strict per-response proof below.
      // 有無や消費量の衝突があって以下の厳密な応答単位の証明が必要な場合を除き、通常の再構築時の
      // 重複削減はそのまま適用される。
      records.push(...conflicts);
      const scope = getTranscriptScope(rebuiltRecords);
      if (scope) {
        withTranscriptScope(records, {
          ...scope,
          projectKeysBySession: projectKeysFromRecords(
            records,
            scope.projectKeysBySession,
          ),
        });
      }
      // A bound root without a usable replay summary is unknown, not a
      // wildcard: legacy coverage must not borrow another project's ledger.
      // 使える再生サマリーの無い紐付け済みルートは「不明」であって「何でも一致」ではない。
      // 旧来のカバー判定が別プロジェクトの台帳を借用してはならない。
      setLedgerTranscriptScope(ledgerDaily, {
        root,
        pathsBySessionId:
          getTranscriptScope(records)?.pathsBySessionId ?? new Map(),
        projectKeysBySession: getTranscriptScope(records)?.projectKeysBySession,
      });
      return { records, ledgerDaily };
    }),
  );
  const deduplicatedScopes = deduplicateScopedLedgers(runtimeScopes);
  const ledgerDaily: TokenUsageDailyByModel = new Map();
  for (const scope of deduplicatedScopes) {
    mergeTokenUsageSessionIds(ledgerDaily, scope.ledgerDaily);
    mergeLedgerExecutionEvidence(ledgerDaily, scope.ledgerDaily);
    mergeUsageDayModelTables(ledgerDaily, scope.ledgerDaily);
  }
  for (const scope of deduplicatedScopes) {
    const root =
      transcriptScopesByLedger.get(scope.ledgerDaily)?.root ??
      canonicalGlobalRoot;
    const present = new Set(scope.records);
    let appended = false;
    for (const record of futureBackedByRoot.get(root)!) {
      if (present.has(record)) continue;
      scope.records.push(record);
      present.add(record);
      appended = true;
    }
    if (appended) {
      const conflicts = identityConflicts(scope.records);
      const records = dedupBySessionId(
        scope.records.filter((record) => !conflicts.has(record)),
      );
      scope.records.splice(0, scope.records.length, ...records, ...conflicts);
    }
  }
  const globalFirst = deduplicatedScopes
    .map((scope, index) => ({ scope, index }))
    .sort(
      (left, right) =>
        Number(historyRoots[right.index] === canonicalGlobalRoot) -
        Number(historyRoots[left.index] === canonicalGlobalRoot),
    )
    .map(({ scope }) => scope.records);
  deduplicateIdentifiedRootHistory(globalFirst);
  return {
    records: deduplicatedScopes.flatMap((scope) => scope.records),
    ledgerDaily,
    runtimeScopes: deduplicatedScopes,
  };
}

// 【補足】台帳行のフィンガープリント（同一の API 応答かを判定する指紋）を作る。
// ランダムな行 id は含めず、セッション・日・モデル・実行 ID・認証方式・ソース・時刻・各トークン数を
// JSON 配列化した文字列。実行 ID が無い、時刻が不正、数値が不正な行は undefined（指紋なし）。
function scopedLedgerFingerprint(record: TokenUsageRecord): string | undefined {
  const counts = [
    record.inputTokens,
    record.outputTokens,
    record.cachedTokens,
    record.thoughtsTokens,
    record.totalTokens,
    record.apiDurationMs,
  ];
  if (
    !record.executionId ||
    !Number.isFinite(Date.parse(record.timestamp)) ||
    counts.some((value) => !Number.isSafeInteger(value) || value < 0)
  ) {
    return undefined;
  }
  return JSON.stringify([
    record.sessionId,
    record.localDate,
    record.model,
    record.executionId,
    record.authType,
    record.source,
    record.timestamp,
    ...counts,
  ]);
}

// 【補足】セッション ID → 実行 ID → フィンガープリント集合。
type LedgerIdentityEvidence = ReadonlyMap<
  string,
  ReadonlyMap<string, ReadonlySet<string>>
>;

// 【補足】1 つの (日, モデル) バケットの証拠: フィンガープリントと、セッション ID → 実行 ID → 行。
interface LedgerBucketEvidence {
  fingerprints: LedgerIdentityEvidence;
  rows: ReadonlyMap<string, ReadonlyMap<string, TokenUsageRecord>>;
}

const emptyLedgerBucketEvidence: LedgerBucketEvidence = {
  fingerprints: new Map(),
  rows: new Map(),
};
// 【補足】台帳テーブルごとに、バケット（`日\0モデル`）単位で導出した証拠をキャッシュする。
const ledgerEvidenceByBucket = new WeakMap<
  TokenUsageDailyByModel,
  Map<string, LedgerBucketEvidence>
>();

function mergeLedgerExecutionEvidence(
  destination: TokenUsageDailyByModel,
  source: TokenUsageDailyByModel,
): void {
  // A loaded table is a page-local snapshot; every merge into it invalidates
  // its derived row/fingerprint views. Reloads and month snapshots use new keys.
  // 読み込まれたテーブルはその場限りのスナップショットであり、マージするたびに導出済みの行/
  // フィンガープリントのビューは無効になる。再読み込みや月のスナップショットは新しいキー（別オブジェクト）を使う。
  ledgerEvidenceByBucket.delete(destination);
  mergeTokenUsageExecutionIds(destination, source);
}

// 【補足】(日, モデル) バケットの証拠を、実行 ID 付きの行から組み立てて返す（キャッシュあり）。
// テーブルの証拠が不完全なら空の証拠を返し、厳密な照合が成立しないようにする。
function getLedgerBucketEvidence(
  ledgerDaily: TokenUsageDailyByModel,
  day: string,
  model: string,
): LedgerBucketEvidence {
  if (!isCompleteLedgerExecutionEvidence(ledgerDaily)) {
    return emptyLedgerBucketEvidence;
  }
  let cached = ledgerEvidenceByBucket.get(ledgerDaily);
  if (!cached) {
    cached = new Map();
    ledgerEvidenceByBucket.set(ledgerDaily, cached);
  }
  const bucket = `${day}\0${model}`;
  const known = cached.get(bucket);
  if (known) return known;

  const fingerprintsBySession = new Map<string, Map<string, Set<string>>>();
  const rowsBySession = new Map<string, Map<string, TokenUsageRecord>>();
  for (const record of getTokenUsageExecutionRecords(ledgerDaily, day, model) ??
    []) {
    if (!record.executionId) continue;
    const rowsByExecution = rowsBySession.get(record.sessionId) ?? new Map();
    rowsByExecution.set(record.executionId, record);
    rowsBySession.set(record.sessionId, rowsByExecution);

    const fingerprint = scopedLedgerFingerprint(record);
    if (!fingerprint) continue;
    const byExecution =
      fingerprintsBySession.get(record.sessionId) ?? new Map();
    const fingerprints = byExecution.get(record.executionId) ?? new Set();
    fingerprints.add(fingerprint);
    byExecution.set(record.executionId, fingerprints);
    fingerprintsBySession.set(record.sessionId, byExecution);
  }
  const evidence = {
    fingerprints: fingerprintsBySession,
    rows: rowsBySession,
  };
  cached.set(bucket, evidence);
  return evidence;
}

// 【補足】バケット証拠のうちフィンガープリント部分だけを返す。
function getLedgerIdentityEvidence(
  ledgerDaily: TokenUsageDailyByModel,
  day: string,
  model: string,
): LedgerIdentityEvidence {
  return getLedgerBucketEvidence(ledgerDaily, day, model).fingerprints;
}

// 【補足】重複排除の結果、(日, モデル) ごとのセッション ID 集合を絞り込んだ場合の上書き値
// （deduplicateScopedLedgers() で設定）。
const ledgerSessionCoverageOverrides = new WeakMap<
  TokenUsageDailyByModel,
  Map<string, ReadonlySet<string>>
>();

// 【補足】(日, モデル) のセッション ID 集合。上書き値があればそれを、無ければ台帳のメタデータを返す。
function getLedgerSessionIds(
  ledgerDaily: TokenUsageDailyByModel,
  day: string,
  model: string,
): ReadonlySet<string> | undefined {
  return (
    ledgerSessionCoverageOverrides.get(ledgerDaily)?.get(`${day}\0${model}`) ??
    getTokenUsageSessionIds(ledgerDaily, day, model)
  );
}

// 【補足】複数のランタイムルートの台帳に同じ API 応答の行が重複して存在する場合（同じディレクトリを
// 別パスで指定した等）、先に見たルートの行を残し、後のルートからは同一フィンガープリントの行を差し引く。
// 各スコープの台帳はコピーした新しいテーブルに置き換えて返す（元のテーブルは変更しない）。
function deduplicateScopedLedgers(
  scopes: UsageDashboardSources[],
): UsageDashboardSources[] {
  const seen = new Set<string>();
  return scopes.map((scope) => {
    const deduplicated: TokenUsageDailyByModel = new Map();
    mergeLedgerExecutionEvidence(deduplicated, scope.ledgerDaily);
    for (const [day, models] of scope.ledgerDaily) {
      const dayModels = new Map<string, TokenUsageDayModelTotals>();
      deduplicated.set(day, dayModels);
      for (const [model, totals] of models) {
        dayModels.set(model, { ...totals });
        let removedCopy = false;
        let survivingRequests = 0;
        const survivingSessions = new Set<string>();
        // A complete row proves a copy; the random ledger row id does not make
        // two responses distinct. Different evidence remains conservatively kept.
        // 完全な行（フィンガープリントが一致）はコピーであることの証明になる。ランダムな台帳行 id が
        // 違っても別の応答とはみなさない。証拠が異なる行は保守的に残す。
        for (const record of getTokenUsageExecutionRecords(
          scope.ledgerDaily,
          day,
          model,
        ) ?? []) {
          const fingerprint = scopedLedgerFingerprint(record);
          if (fingerprint !== undefined && seen.has(fingerprint)) {
            subtractTokenUsageFromDailyByModel(deduplicated, record);
            removedCopy = true;
            continue;
          }
          survivingRequests++;
          survivingSessions.add(record.sessionId);
          if (fingerprint !== undefined) seen.add(fingerprint);
        }
        const remaining = dayModels.get(model)!;
        if (removedCopy && remaining.requests === survivingRequests) {
          // Equal request counts prove that no unidentified legacy row still
          // needs the original, broader session metadata.
          // リクエスト数が一致することは、元のより広いセッションメタデータを必要とする未識別の
          // 旧来の行が残っていないことの証明になる。
          let overrides = ledgerSessionCoverageOverrides.get(deduplicated);
          if (!overrides) {
            overrides = new Map();
            ledgerSessionCoverageOverrides.set(deduplicated, overrides);
          }
          overrides.set(`${day}\0${model}`, survivingSessions);
        }
      }
    }
    mergeTokenUsageSessionIds(deduplicated, scope.ledgerDaily);
    setLedgerTranscriptScope(
      deduplicated,
      transcriptScopesByLedger.get(scope.ledgerDaily),
    );
    return { ...scope, ledgerDaily: deduplicated };
  });
}

// 【補足】全スコープの台帳から、カウンタは 0 のまま証拠（セッション ID・実行行）だけを集めた
// テーブルを作る。セッションごとのプロジェクト集合も scopedProjectKeys に登録する。
// buildUsageDashboard() で、スコープをまたいだ実行 ID の照合に使う。
function scopedLedgerEvidence(
  scopes: readonly UsageDashboardSources[],
): TokenUsageDailyByModel {
  const evidence: TokenUsageDailyByModel = new Map();
  for (const scope of scopes) {
    for (const [day, models] of scope.ledgerDaily) {
      const evidenceModels = evidence.get(day) ?? new Map();
      evidence.set(day, evidenceModels);
      for (const model of models.keys()) {
        const existing = evidenceModels.get(model);
        if (existing) continue;
        evidenceModels.set(model, {
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 0,
          apiDurationMs: 0,
        });
      }
    }
    mergeTokenUsageSessionIds(evidence, scope.ledgerDaily);
    mergeLedgerExecutionEvidence(evidence, scope.ledgerDaily);
  }
  const projectKeysBySession = new Map<string, Set<string>>();
  for (const scope of scopes) {
    const keys = projectKeysFromRecords(
      scope.records,
      getTranscriptScope(scope.records)?.projectKeysBySession,
    );
    for (const [sessionId, projects] of keys) {
      const merged = projectKeysBySession.get(sessionId) ?? new Set<string>();
      for (const project of projects) merged.add(project);
      projectKeysBySession.set(sessionId, merged);
    }
  }
  scopedProjectKeys.set(evidence, projectKeysBySession);
  return evidence;
}

// 【補足】識別情報が衝突している記録の集合を返す。次のいずれかに該当する記録が対象:
// - 実行 ID を持つのに identifiedConsumptionKey() が得られない（識別情報が壊れている）
// - 同じ (セッション, プロジェクト, 実行 ID 集合) なのに消費量キーが異なる記録が複数ある
// 衝突した記録は通常の重複排除（dedupBySessionId）に通さず、厳密な応答単位の照合に回される。
function identityConflicts(
  inputRecords: readonly UsageSummaryRecord[],
): ReadonlySet<UsageSummaryRecord> {
  const conflicts = new Set<UsageSummaryRecord>();
  const candidates = new Map<string, UsageSummaryRecord[]>();
  for (const record of inputRecords) {
    if (record.transcriptSupplement === true) continue;
    if (
      ((record.requestExecutionIds?.length ?? 0) > 0 ||
        (record.successfulRequestExecutionIds?.length ?? 0) > 0) &&
      !identifiedConsumptionKey(record)
    ) {
      conflicts.add(record);
    }
    if (
      !Array.isArray(record.requestExecutionIds) ||
      !record.requestExecutionIds.every(
        (id) => typeof id === 'string' && id.length > 0,
      )
    ) {
      continue;
    }
    const key = JSON.stringify([
      record.sessionId,
      record.project,
      [...record.requestExecutionIds].sort(),
    ]);
    const group = candidates.get(key) ?? [];
    group.push(record);
    candidates.set(key, group);
  }
  for (const records of candidates.values()) {
    if (new Set(records.map(identifiedConsumptionKey)).size > 1) {
      for (const record of records) conflicts.add(record);
    }
  }
  return conflicts;
}

/**
 * Read-only snapshot of local token usage for the daemon usage-dashboard API.
 * Loads the global cross-project history (`~/.qwen`) via
 * {@link loadUsageHistoryWithLive} — the persisted `usage_record.jsonl` unioned
 * with a replay of recent transcripts — so the session-granular tiles include
 * daemon / Web Shell and in-progress sessions that the persisted file never
 * captures, and the per-request ledger so token totals land on the day each
 * response actually happened.
 *
 * 日本語
 * デーモンの使用量ダッシュボード API 向けの、ローカルのトークン使用量の読み取り専用スナップショット。
 * {@link loadUsageHistoryWithLive} でグローバルなプロジェクト横断の履歴（`~/.qwen`）を読み込む。
 * これは永続化された `usage_record.jsonl` と最近のトランスクリプトの再生を合わせたもので、
 * セッション単位のタイルに、永続ファイルには記録されないデーモン / Web Shell のセッションや
 * 進行中のセッションも含まれる。さらにリクエスト単位の台帳も読み込むので、トークン合計は
 * 各応答が実際に起きた日に計上される。
 * 【補足】ルート指定なしで loadUsageDashboardSources() を呼び、そのまま buildUsageDashboard() する簡易版。
 */
export async function loadUsageDashboard(
  options: LoadUsageDashboardOptions = {},
): Promise<UsageDashboard> {
  const { records, ledgerDaily } = await loadUsageDashboardSources();
  return buildUsageDashboard(records, options, ledgerDaily);
}
