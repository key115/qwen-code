/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AggregatedReport,
  TimeRange,
  UsageSummaryRecord,
} from '@qwen-code/qwen-code-core/services/usageHistoryService.js';
import {
  aggregateUsage,
  dedupBySessionId,
  getTimeRangeBounds,
  getTranscriptScope,
  loadUsageHistory,
  projectKeysFromRecords,
} from '@qwen-code/qwen-code-core/services/usageHistoryService.js';
import {
  isCompleteLedgerExecutionEvidence,
  type TokenUsageCompletedMonthCache,
  type TokenUsageDailyByModel,
} from '@qwen-code/qwen-code-core/services/tokenUsageService.js';
import {
  buildUsageDayTable,
  countActiveSessions,
  filterUsageRecordsByLocalDay,
  loadLedgerOrEmpty,
  localDateKey,
  modelTokens,
  recordTouchesLedgerDays,
  setLedgerTranscriptScope,
  sumUsageWindowByModel,
  type UsageDayModelTable,
} from '@qwen-code/qwen-code-core/services/usage-dashboard-service.js';

// 【補足】このファイルの役割: `/stats` ダイアログ（packages/cli/src/ui/components/StatsDialog.tsx）の
// Activity / Efficiency タブに表示する利用統計（StatsData）を組み立てる。
// データ源は 2 種類:
// - セッション単位の利用サマリ記録（UsageSummaryRecord。所要時間・ツール・ファイル・プロジェクト等）
// - リクエスト単位のトークン台帳（ledger。日別×モデル別のトークン数・レイテンシ）
// トークン系の数値は台帳ベースの「日×モデル」集計表（UsageDayModelTable）で上書きし、
// それ以外のメタデータはセッション記録から集計する。ヒートマップ、連続利用日数（streak）、
// 前期間比（delta）、効率指標、ツールランキングも算出する。
// 集計ロジックの本体は core の usage-dashboard-service.ts / usageHistoryService.ts / tokenUsageService.ts。

/** Pending opens coalesce; only immutable completed months are retained. （進行中の読み込みは 1 つにまとめる（coalesce）。保持するのは変更されない完了済み月だけ） */
// 【補足】pendingLedgerLoads: 開始日ごとの読み込み中 Promise。同じ開始日で同時に呼ばれたら
// 同じ Promise を返し、ディスク読み込みを重複させない。completedMonthCache: 過ぎ去った月の
// 集計は二度と変わらないのでキャッシュしてよい（今月分は毎回読み直す）。
const pendingLedgerLoads = new Map<string, Promise<TokenUsageDailyByModel>>();
const completedMonthCache: TokenUsageCompletedMonthCache = new Map();

/** Test-only: forget pending reads and completed-month aggregates. （テスト専用: 進行中の読み込みと完了済み月の集計を忘れる） */
export function _resetStatsLedgerCacheForTest(): void {
  pendingLedgerLoads.clear();
  completedMonthCache.clear();
}

// 【補足】sinceLocalDate（'YYYY-MM-DD'）以降の台帳を読み込む。読み込み中なら既存の Promise を共有する。
// 完了（成功・失敗とも）時に finally で自分のエントリを消すが、その間に別の Promise に
// 置き換わっていた場合は消さない（=== で同一性を確認）。
function loadLedgerShared(
  sinceLocalDate: string,
): Promise<TokenUsageDailyByModel> {
  const pending = pendingLedgerLoads.get(sinceLocalDate);
  if (pending) return pending;
  const promise = loadLedgerOrEmpty(
    sinceLocalDate,
    completedMonthCache,
  ).finally(() => {
    if (pendingLedgerLoads.get(sinceLocalDate) === promise) {
      pendingLedgerLoads.delete(sinceLocalDate);
    }
  });
  pendingLedgerLoads.set(sinceLocalDate, promise);
  return promise;
}

// 【補足】`/stats` 画面に渡すデータ一式。
// - report: 期間内の集計レポート（モデル別トークン、ツール、プロジェクト等）
// - heatmap: 'YYYY-MM-DD' → その日の合計トークン数
// - currentStreak / longestStreak: 現在/最長の連続利用日数
// - tokensPerDay: 日×モデルごとのトークン数（日付昇順）
// - delta: 前の同じ長さの期間との比較（セッション数・時間・トークンは変化率 %、
//   キャッシュ率・ツール成功率は差のポイント、平均レイテンシは差の ms）。比較不能なら null
// - efficiency: キャッシュヒット率・ツール成功率（%）と平均レイテンシ（ms）
// - toolLeaderboard: 使用回数上位 8 ツール
export interface StatsData {
  report: AggregatedReport;
  heatmap: Record<string, number>;
  currentStreak: number;
  longestStreak: number;
  tokensPerDay: Array<{ date: string; model: string; tokens: number }>;
  delta: {
    sessions: number | null;
    duration: number | null;
    tokens: number | null;
    cacheRate: number | null;
    toolSuccess: number | null;
    avgLatency: number | null;
  } | null;
  efficiency: {
    cacheHitRate: number;
    toolSuccessRate: number;
    avgLatencyMs: number | null;
  };
  toolLeaderboard: Array<{
    name: string;
    count: number;
    totalDurationMs: number;
    successRate: number;
  }>;
}

// 【補足】利用日（'YYYY-MM-DD'）の一覧から連続利用日数を計算する。
// 日付を昇順に並べ、隣接日の差が 1 日なら連続を伸ばし、2 日以上空いたらリセットする
// （差 0＝同じ日は何もしない）。最後の利用日が今日でも昨日でもなければ現在の連続は 0。
// 日付はローカル時刻の 0 時で解釈し、差は Math.round で丸めて夏時間の 23/25 時間日を吸収する。
function calculateStreaks(dates: string[]): {
  currentStreak: number;
  longestStreak: number;
} {
  if (dates.length === 0) return { currentStreak: 0, longestStreak: 0 };

  const parsed = dates
    .map((d) => {
      const dt = new Date(d + 'T00:00:00');
      dt.setHours(0, 0, 0, 0);
      return dt;
    })
    .sort((a, b) => a.getTime() - b.getTime());

  let currentStreak = 1;
  let longestStreak = 1;

  for (let i = 1; i < parsed.length; i++) {
    const diff = Math.round(
      (parsed[i]!.getTime() - parsed[i - 1]!.getTime()) / (1000 * 60 * 60 * 24),
    );
    if (diff === 1) {
      currentStreak++;
      if (currentStreak > longestStreak) longestStreak = currentStreak;
    } else if (diff > 1) {
      currentStreak = 1;
    }
  }

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const lastDate = parsed[parsed.length - 1]!;
  const daysSinceLast = Math.round(
    (today.getTime() - lastDate.getTime()) / (1000 * 60 * 60 * 24),
  );
  if (daysSinceLast > 1) currentStreak = 0;

  return { currentStreak, longestStreak };
}

// 【補足】集計表から期間 [startKey, endKey] 内の日別合計トークン数を作る。
// 'YYYY-MM-DD' 形式の文字列は辞書順＝日付順なので、文字列比較で範囲判定できる。
function buildHeatmap(
  table: UsageDayModelTable,
  startKey: string,
  endKey: string,
): Record<string, number> {
  const heatmap: Record<string, number> = {};
  for (const [day, byModel] of table) {
    if (day < startKey || day > endKey) continue;
    let tokens = 0;
    for (const m of byModel.values()) tokens += modelTokens(m);
    heatmap[day] = tokens;
  }
  return heatmap;
}

// 【補足】集計表から期間内の (日, モデル, トークン数) の行を作り、日付昇順で返す（グラフ表示用）。
function buildTokensPerDay(
  table: UsageDayModelTable,
  startKey: string,
  endKey: string,
): Array<{ date: string; model: string; tokens: number }> {
  const result: Array<{ date: string; model: string; tokens: number }> = [];
  for (const [day, byModel] of table) {
    if (day < startKey || day > endKey) continue;
    for (const [model, m] of byModel) {
      result.push({ date: day, model, tokens: modelTokens(m) });
    }
  }
  return result.sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Replaces the report's token-bearing fields with the shared accounting table's
 * window slice. Session-granular metadata (duration, tools, files, skills, and
 * per-project token/session breakdowns) stay on the session records because the
 * per-request ledger carries no tool, file, skill, or project dimensions; the
 * top-level session count is filled separately via the ledger-backed census.
 *
 * 日本語
 * レポートのトークン関連フィールドを、共通の集計表の期間スライスで置き換える。
 * セッション単位のメタデータ（所要時間・ツール・ファイル・スキル、プロジェクト別の
 * トークン/セッション内訳）はセッション記録の値のまま残す。リクエスト単位の台帳には
 * ツール・ファイル・スキル・プロジェクトの次元が無いため。最上位のセッション数は、
 * 台帳に基づく集計（census）で別途埋める。
 * 【補足】report を直接書き換える（戻り値なし）。
 */
function applyTokenWindow(
  report: AggregatedReport,
  table: UsageDayModelTable,
  startKey: string,
  endKey: string,
): void {
  const models = sumUsageWindowByModel(table, startKey, endKey);
  // Provider model names are arbitrary keys, including "__proto__".
  // プロバイダーのモデル名は任意のキーになり得る（"__proto__" も含む）。
  // 【補足】Object.create(null) でプロトタイプを持たない素のオブジェクトを作り、"__proto__" 等を
  // キーにしてもプロトタイプ汚染（prototype pollution）や既存プロパティとの衝突が起きないようにする。
  const next = Object.create(null) as AggregatedReport['models'];
  let requests = 0;
  let latency = 0;
  for (const [model, m] of models) {
    requests += m.requests;
    latency += m.apiDurationMs;
    next[model] = {
      requests: m.requests,
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      cachedTokens: m.cachedTokens,
      thoughtsTokens: m.thoughtsTokens,
      totalTokens: m.totalTokens,
      totalLatencyMs: m.apiDurationMs,
    };
  }
  report.models = next;
  report.totalRequests = requests;
  report.totalLatencyMs = latency;
}

// 【補足】今期間と前期間のレポートを比較する。
// - sessions / duration / tokens: 変化率（%）。前期間が 0 なら算出不能で null
// - cacheRate / toolSuccess: 率（%）同士の差（パーセントポイント）。どちらかが算出不能なら null
// - avgLatency: 平均レイテンシ（ms）の差
export function computeDelta(
  current: AggregatedReport,
  previous: AggregatedReport,
): {
  sessions: number | null;
  duration: number | null;
  tokens: number | null;
  cacheRate: number | null;
  toolSuccess: number | null;
  avgLatency: number | null;
} {
  const pctChange = (cur: number, prev: number): number | null => {
    if (prev === 0) return null;
    return ((cur - prev) / prev) * 100;
  };

  let currentTotalTokens = 0;
  let currentInputTokens = 0;
  let currentCachedTokens = 0;
  for (const m of Object.values(current.models)) {
    currentTotalTokens += m.totalTokens;
    currentInputTokens += m.inputTokens;
    currentCachedTokens += m.cachedTokens;
  }

  let previousTotalTokens = 0;
  let previousInputTokens = 0;
  let previousCachedTokens = 0;
  for (const m of Object.values(previous.models)) {
    previousTotalTokens += m.totalTokens;
    previousInputTokens += m.inputTokens;
    previousCachedTokens += m.cachedTokens;
  }

  const currentCacheRate =
    currentInputTokens > 0
      ? (currentCachedTokens / currentInputTokens) * 100
      : null;
  const previousCacheRate =
    previousInputTokens > 0
      ? (previousCachedTokens / previousInputTokens) * 100
      : null;
  const cacheRateDelta =
    currentCacheRate !== null && previousCacheRate !== null
      ? currentCacheRate - previousCacheRate
      : null;

  const currentToolSuccess =
    current.tools.totalCalls > 0
      ? (current.tools.totalSuccess / current.tools.totalCalls) * 100
      : null;
  const previousToolSuccess =
    previous.tools.totalCalls > 0
      ? (previous.tools.totalSuccess / previous.tools.totalCalls) * 100
      : null;
  const toolSuccessDelta =
    currentToolSuccess !== null && previousToolSuccess !== null
      ? currentToolSuccess - previousToolSuccess
      : null;

  const currentAvgLatency =
    current.totalRequests > 0
      ? current.totalLatencyMs / current.totalRequests
      : null;
  const previousAvgLatency =
    previous.totalRequests > 0
      ? previous.totalLatencyMs / previous.totalRequests
      : null;
  const avgLatencyDelta =
    currentAvgLatency !== null && previousAvgLatency !== null
      ? currentAvgLatency - previousAvgLatency
      : null;

  return {
    sessions: pctChange(current.sessionCount, previous.sessionCount),
    duration: pctChange(current.totalDurationMs, previous.totalDurationMs),
    tokens: pctChange(currentTotalTokens, previousTotalTokens),
    cacheRate: cacheRateDelta,
    toolSuccess: toolSuccessDelta,
    avgLatency: avgLatencyDelta,
  };
}

// 【補足】'YYYY-MM-DD' にローカル日付で days 日を加減する。正午（12 時）で Date を作るのは、
// 夏時間の切替で 0 時付近が存在しない/重複する日でも日付がずれないようにするため。
function addLocalDays(dateKey: string, days: number): string {
  const [year, month, day] = dateKey.split('-').map(Number);
  const date = new Date(year, month - 1, day, 12);
  date.setDate(date.getDate() + days);
  return localDateKey(date.getTime());
}

// 【補足】[startKey, endKey] に含まれる日数（両端を含む）。startKey > endKey なら 0。
function countLocalDays(startKey: string, endKey: string): number {
  let count = 0;
  for (let day = startKey; day <= endKey; day = addLocalDays(day, 1)) {
    count++;
  }
  return count;
}

// 【補足】前期間比較でトークン数を台帳ベースに置き換えてよいか判定する。
// 何らかのモデル利用（リクエスト・トークン・レイテンシが 0 より大きい）を含む記録のうち、
// 台帳の日付に一切触れていないもの（台帳が導入される前の記録など）が 1 件でもあれば false。
// その場合は台帳だけでは数値を正しく表せないので、セッション記録ベースの集計のまま比較する。
function canUseLedgerDelta(
  records: readonly UsageSummaryRecord[],
  ledgerDaily: TokenUsageDailyByModel,
  sortedLedgerDays: readonly string[],
  currentSession?: UsageSummaryRecord,
): boolean {
  return !records.some(
    (record) =>
      record.models &&
      Object.values(record.models).some(
        (model) =>
          model.requests > 0 ||
          model.inputTokens > 0 ||
          model.outputTokens > 0 ||
          model.cachedTokens > 0 ||
          model.thoughtsTokens > 0 ||
          model.totalTokens > 0 ||
          (model.totalLatencyMs ?? 0) > 0,
      ) &&
      !recordTouchesLedgerDays(
        record,
        ledgerDaily,
        sortedLedgerDays,
        currentSession,
      ),
  );
}

// 【補足】`/stats` 用データを読み込んで組み立てる（StatsDialog.tsx から呼ばれる）。
// 引数: range は期間（'today' / 'week' / 'month' / 'all'）、currentSession は現在実行中の
// セッションのサマリ（まだディスクに書かれていない分を含めるため）、projectRoot は対象プロジェクト。
// 手順:
// 1. 永続化済みの利用履歴を読み込み、現在のセッションを重複排除しつつ合流させる
// 2. 期間の開始/終了日キーと、比較用の「直前の同じ日数の期間」（今日を除く完了日のみ）を求める
// 3. 必要な最も古い日付から台帳を読み込み、記録と台帳から「日×モデル」集計表を作る
// 4. 期間内の記録を集計し、トークン系を集計表で置換、セッション数を数え直す
// 5. ヒートマップ・連続日数・日別トークン・前期間比・効率・ツールランキングを算出して返す
export async function loadStatsData(
  range: TimeRange,
  currentSession?: UsageSummaryRecord,
  currentSessionId?: string,
  projectRoot?: string,
): Promise<StatsData> {
  const sessionId = currentSession?.sessionId ?? currentSessionId;
  const persisted = await loadUsageHistory(sessionId, {
    projectRoot: projectRoot ?? currentSession?.project,
    beforeMsBySession: currentSession
      ? new Map([[currentSession.sessionId, currentSession.startTime]])
      : undefined,
  });
  let records = persisted;
  const persistedScope = getTranscriptScope(persisted);
  // 【補足】現在のセッションを記録列に合流させる。永続化済みに同じ sessionId が無ければ末尾に追加、
  // あれば最初〜最後の出現範囲を現在の値と合わせて重複排除し、元の位置に差し戻す。
  if (currentSession) {
    const first = persisted.findIndex(
      (r) => r.sessionId === currentSession.sessionId,
    );
    if (first < 0) {
      records = [...persisted, currentSession];
    } else {
      const last = persisted.findLastIndex(
        (r) => r.sessionId === currentSession.sessionId,
      );
      records = [
        ...persisted.slice(0, first),
        ...dedupBySessionId([
          ...persisted.slice(first, last + 1),
          currentSession,
        ]),
        ...persisted.slice(last + 1),
      ];
    }
  }
  const transcriptScope = persistedScope
    ? {
        ...persistedScope,
        projectKeysBySession: projectKeysFromRecords(
          records,
          persistedScope.projectKeysBySession,
        ),
      }
    : undefined;
  const nowDate = new Date();
  const nowMs = nowDate.getTime();
  const { start, end } = getTimeRangeBounds(range, nowDate);
  const currentStartKey = localDateKey(start.getTime());
  const currentEndKey = localDateKey(end.getTime());
  // 【補足】前期間比較は「完了した日」（今日を除く）同士で行う。completedDays は今期間の
  // 完了日数で、前期間はその直前の同じ日数。'all' や完了日が 0 なら比較しない（prev* は undefined）。
  const currentCompletedEndKey = addLocalDays(currentEndKey, -1);
  const completedDays =
    range === 'all'
      ? 0
      : countLocalDays(currentStartKey, currentCompletedEndKey);
  const prevEndKey =
    completedDays > 0 ? addLocalDays(currentStartKey, -1) : undefined;
  const prevStartKey =
    completedDays > 0
      ? addLocalDays(prevEndKey!, -(completedDays - 1))
      : undefined;

  // One accounting table for both surfaces. The previous comparison needs its
  // own earlier days, and every record's spending day must be visible to the
  // replacement predicate independently of the selected display range.
  //
  // 日本語
  // 両方の表示面（今期間と比較）で 1 つの集計表を使う。前期間の比較にはそれより前の日が必要で、
  // また選択された表示期間とは無関係に、全記録の利用日が置換判定（replacement predicate）から
  // 見える必要がある。
  // 【補足】そのため台帳の読み込み開始日は「前期間の開始日」「今期間の開始日」「最も古い記録の
  // 開始日」のうち最も早い日にする。
  const comparisonStartKey =
    prevStartKey && prevStartKey < currentStartKey
      ? prevStartKey
      : currentStartKey;
  const firstRecordStart = records.reduce(
    (earliest, record) =>
      Number.isFinite(record.startTime) && record.startTime > 0
        ? Math.min(earliest, record.startTime)
        : earliest,
    start.getTime(),
  );
  const firstRecordKey = localDateKey(firstRecordStart);
  const ledgerStartKey =
    firstRecordKey < comparisonStartKey ? firstRecordKey : comparisonStartKey;
  const ledgerDaily = await loadLedgerShared(ledgerStartKey);
  setLedgerTranscriptScope(ledgerDaily, transcriptScope);
  const sortedLedgerDays = [...ledgerDaily.keys()].sort();
  let scopedEvidenceDaily: TokenUsageDailyByModel | undefined;
  // 【補足】台帳の実行証跡（どの実行がどの日に記録したか）が不完全な場合、現在のセッション開始日の
  // 前日以降に絞った台帳を追加で読み込み、現在のセッション分の判定材料として集計表作成に渡す。
  // 【推測】長期間の台帳では証跡を省略/欠落し得るため、直近分だけ精度の高い証拠を得る目的。
  if (currentSession && !isCompleteLedgerExecutionEvidence(ledgerDaily)) {
    const currentSessionKey =
      Number.isFinite(currentSession.startTime) && currentSession.startTime > 0
        ? localDateKey(currentSession.startTime)
        : currentEndKey;
    const paddedSessionKey = addLocalDays(currentSessionKey, -1);
    const scopedStartKey =
      paddedSessionKey > ledgerStartKey ? paddedSessionKey : currentSessionKey;
    if (scopedStartKey > ledgerStartKey) {
      scopedEvidenceDaily = await loadLedgerShared(scopedStartKey);
      setLedgerTranscriptScope(scopedEvidenceDaily, transcriptScope);
    }
  }
  const table = buildUsageDayTable(
    records,
    ledgerDaily,
    sortedLedgerDays,
    scopedEvidenceDaily,
    currentSession,
  );
  const currentRecords = filterUsageRecordsByLocalDay(
    records,
    currentStartKey,
    currentEndKey,
  );
  const report = aggregateUsage(currentRecords, 'all');

  applyTokenWindow(report, table, currentStartKey, currentEndKey);
  report.sessionCount = countActiveSessions(
    currentRecords,
    currentStartKey,
    currentEndKey,
    ledgerDaily,
    undefined,
    nowMs,
  );
  // Align per-project sessionCount with the header's distinct-session unit so
  // resuming one conversation multiple times in a project counts once rather
  // than once per run record (per-project counts remain record-derived because
  // the per-request ledger does not store workspace paths).
  //
  // 日本語
  // プロジェクト別の sessionCount を、ヘッダーの「異なるセッション数」という単位に揃える。
  // これにより、あるプロジェクトで 1 つの会話を何度も再開しても、実行記録ごとではなく 1 回と数える
  // （リクエスト単位の台帳はワークスペースのパスを持たないので、プロジェクト別の数は引き続き
  // 記録から導出する）。
  // 【補足】トランスクリプト補完用の記録、未来/不正なタイムスタンプ、プロジェクトや
  // sessionId が無い記録は数えない。Map<プロジェクト, Set<sessionId>> で重複を除く。
  const projectSessionIds = new Map<string, Set<string>>();
  for (const r of currentRecords) {
    if (
      r.transcriptSupplement === true ||
      !Number.isFinite(r.timestamp) ||
      r.timestamp > nowMs ||
      !r.project ||
      !r.sessionId
    ) {
      continue;
    }
    let ids = projectSessionIds.get(r.project);
    if (!ids) {
      ids = new Set<string>();
      projectSessionIds.set(r.project, ids);
    }
    ids.add(r.sessionId);
  }
  for (const proj of report.projects) {
    const distinct = projectSessionIds.get(proj.path);
    if (distinct) proj.sessionCount = distinct.size;
  }

  // 【補足】トークン消費が 0 より大きい日を「利用日」とみなして連続日数を計算する。
  const heatmap = buildHeatmap(table, currentStartKey, currentEndKey);
  const heatmapDates = Object.entries(heatmap)
    .filter(([, tokens]) => tokens > 0)
    .map(([date]) => date);
  const { currentStreak, longestStreak } = calculateStreaks(heatmapDates);

  const tokensPerDay = buildTokensPerDay(table, currentStartKey, currentEndKey);

  let delta: StatsData['delta'] = null;
  if (prevStartKey && prevEndKey) {
    const prevFiltered = filterUsageRecordsByLocalDay(
      records,
      prevStartKey,
      prevEndKey,
    );
    // A run killed before exit writes no record, so the ledger alone can cover
    // the previous window. Gate on either source, not on records only.
    // 終了前に強制終了された実行は記録を書かないので、前期間を台帳だけがカバーしていることもある。
    // 記録だけでなく、どちらかのデータ源があれば比較する。
    const ledgerCoversPrev = sortedLedgerDays.some(
      (day) => day >= prevStartKey && day <= prevEndKey,
    );
    if (prevFiltered.length > 0 || ledgerCoversPrev) {
      // Compare only completed local days; never compare a partial today
      // against full days or invent intraday data by scaling them.
      // 完了したローカル日だけを比較する。途中の今日を丸 1 日分と比べたり、
      // 比例換算して日中のデータをでっち上げたりはしない。
      const currentCompletedRecords = filterUsageRecordsByLocalDay(
        records,
        currentStartKey,
        currentCompletedEndKey,
      );
      const currentDeltaReport = aggregateUsage(currentCompletedRecords, 'all');
      const previousReport = aggregateUsage(prevFiltered, 'all');
      currentDeltaReport.sessionCount = countActiveSessions(
        currentCompletedRecords,
        currentStartKey,
        currentCompletedEndKey,
        ledgerDaily,
        undefined,
        nowMs,
      );
      previousReport.sessionCount = countActiveSessions(
        prevFiltered,
        prevStartKey,
        prevEndKey,
        ledgerDaily,
        undefined,
        nowMs,
      );
      if (
        canUseLedgerDelta(
          currentCompletedRecords,
          ledgerDaily,
          sortedLedgerDays,
          currentSession,
        ) &&
        canUseLedgerDelta(
          prevFiltered,
          ledgerDaily,
          sortedLedgerDays,
          currentSession,
        )
      ) {
        applyTokenWindow(
          currentDeltaReport,
          table,
          currentStartKey,
          currentCompletedEndKey,
        );
        applyTokenWindow(previousReport, table, prevStartKey, prevEndKey);
      }
      // Model-bearing records need complete ledger coverage. Without them,
      // missing keys may be ordinary zero-request days, and there is no
      // replayed record basis to mix with the ledger.
      // モデル利用を含む記録は、台帳で完全にカバーされている必要がある。そうした記録が無い場合、
      // 台帳に欠けているキーは単なるリクエスト 0 件の日であり得るし、台帳と混ぜるべき再生済み記録の
      // 根拠も無い（ので台帳だけで扱ってよい）。
      // 【補足】上の if で両期間とも台帳で置換できた場合だけトークン系を台帳値にし、そうでなければ
      // 記録ベースの集計のまま比較する（今期間と前期間で基準を混在させない）。
      delta = computeDelta(currentDeltaReport, previousReport);
    }
  }

  // 【補足】効率指標: キャッシュヒット率 = キャッシュ済み入力トークン / 入力トークン、
  // ツール成功率 = 成功数 / 呼び出し数、平均レイテンシ = 合計レイテンシ / リクエスト数。
  let totalInputTokens = 0;
  let totalCachedTokens = 0;
  for (const m of Object.values(report.models)) {
    totalInputTokens += m.inputTokens;
    totalCachedTokens += m.cachedTokens;
  }
  const cacheHitRate =
    totalInputTokens > 0 ? (totalCachedTokens / totalInputTokens) * 100 : 0;
  const toolSuccessRate =
    report.tools.totalCalls > 0
      ? (report.tools.totalSuccess / report.tools.totalCalls) * 100
      : 0;
  const avgLatencyMs =
    report.totalRequests > 0
      ? report.totalLatencyMs / report.totalRequests
      : null;

  const efficiency: StatsData['efficiency'] = {
    cacheHitRate,
    toolSuccessRate,
    avgLatencyMs,
  };

  const toolLeaderboard: StatsData['toolLeaderboard'] = report.tools.topTools
    .slice(0, 8)
    .map((t) => ({
      name: t.name,
      count: t.count,
      totalDurationMs: t.totalDurationMs,
      successRate: t.count > 0 ? (t.success / t.count) * 100 : 0,
    }));

  return {
    report,
    heatmap,
    currentStreak,
    longestStreak,
    tokensPerDay,
    delta,
    efficiency,
    toolLeaderboard,
  };
}
