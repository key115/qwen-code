/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションのトークン使用量統計（モデルごとの集計スナップショット）の型と、
// それを合算・換算する純粋関数群。TokenUsagePanel.tsx（トークン使用量パネル）、ComposerUsageStats.tsx
// （入力欄付近の使用量表示）、TokenUsageTrend.tsx（速度の推移グラフ）、managed/managed-usage-stats.ts から使われる。
// トークンの種類: prompt = 入力（キャッシュ分を含む）、candidates = 出力、cached = プロンプトキャッシュに
// ヒットした入力、thoughts = 推論（reasoning/thinking）トークン、total = バックエンドが報告した合計。
// `readonly` はプロパティを再代入不可にする修飾子（Java の final フィールドに近いが型レベルのみ）。
export interface SessionUsageTokens {
  readonly prompt: number;
  readonly candidates: number;
  readonly total: number;
  readonly cached: number;
  readonly thoughts: number;
}

// 【補足】生成速度の計測用の累計値。timedRequests = 計測できたリクエスト数、totalTtftMs = 最初の
// トークンまでの時間（TTFT: Time To First Token）の合計、Generation 系 = 生成区間（最初〜最後の出力）の時間と
// その間の出力トークン数。OutputSpeed 系は「送信から最後の可視出力まで（TTFT 込み）」の時間とトークン数で、
// 新しい daemon だけが送る（? が付いた省略可能フィールド。無ければ旧方式＝legacy として扱う）。
export interface SessionUsageGeneration {
  readonly timedRequests: number;
  readonly totalTtftMs: number;
  readonly totalGenerationDurationMs: number;
  readonly totalThroughputOutputTokens: number;
  readonly totalTimedGenerationDurationMs?: number;
  readonly totalOutputSpeedTokens?: number;
  readonly totalOutputSpeedDurationMs?: number;
}

// 【補足】1 モデル分の統計。api はリクエスト数・エラー数・累計レイテンシ、tokens はトークン内訳。
export interface SessionUsageModelMetrics {
  readonly api: {
    readonly totalRequests: number;
    readonly totalErrors: number;
    readonly totalLatencyMs: number;
  };
  readonly tokens: SessionUsageTokens;
  readonly generation?: SessionUsageGeneration;
}

// 【補足】セッション全体の統計スナップショット。models はモデル名 → 統計 の辞書（Record は Java の Map<String, V> に相当するオブジェクト型）。
export interface SessionUsageStatsSnapshot {
  readonly sessionId: string;
  readonly promptCount: number;
  readonly models: Readonly<Record<string, SessionUsageModelMetrics>>;
  /**
   * True when the backend does not report cached token counts for any request,
   * so the bar omits the cache-hit segment instead of showing `0%`.
   *
   * 日本語
   * バックエンドがどのリクエストについてもキャッシュ済みトークン数を報告しない場合に true。
   * その場合、バーは `0%` と表示せずキャッシュヒットの区間自体を省く。
   */
  readonly cacheHitUnknown?: boolean;
}

/**
 * Whether these totals come from a backend without full-request output speed.
 * Its sums and samples only support the rate over the generation window.
 *
 * 日本語
 * この集計が「リクエスト全体での出力速度」を持たないバックエンド由来かどうか。そのような
 * バックエンドの合計値・サンプルからは、生成区間（generation window）での速度しか計算できない。
 * 【補足】判定は totalOutputSpeedDurationMs が undefined かどうか（generation 自体が無い場合も true）。
 */
export function isLegacySpeed(
  generation: SessionUsageGeneration | undefined,
): boolean {
  return generation?.totalOutputSpeedDurationMs === undefined;
}

/**
 * Output tokens per second over `durationMs`; undefined without output tokens
 * (no usage reported) or time.
 *
 * 日本語
 * `durationMs` あたりの毎秒出力トークン数。出力トークンが無い（使用量が報告されていない）か、
 * 時間が 0 の場合は undefined（0 除算や無意味な 0 tok/s 表示を避ける）。
 */
export function tokensPerSecond(
  outputTokenCount: number,
  durationMs: number,
): number | undefined {
  return outputTokenCount > 0 && durationMs > 0
    ? outputTokenCount / (durationMs / 1000)
    : undefined;
}

/** Prompt-side tokens; `prompt` already includes the cached part. （入力側トークン数。`prompt` はキャッシュ分をすでに含む） */
// 【補足】prompt が 0 で cached だけ報告されるバックエンドもあるため、その場合は cached を入力数とみなす。
export function inputTokens(tokens: SessionUsageTokens): number {
  return tokens.prompt > 0 ? tokens.prompt : tokens.cached;
}

// 【補足】合計トークン数。報告された total があれば、それと「入力 + 出力」の大きい方を採る
// （total が出力を数え漏らすバックエンドへの防御【推測】）。total が無ければ 入力 + 出力 + 推論 で計算する。
export function totalTokens(tokens: SessionUsageTokens): number {
  const input = inputTokens(tokens);
  return tokens.total > 0
    ? Math.max(tokens.total, input + tokens.candidates)
    : input + tokens.candidates + tokens.thoughts;
}

// 【補足】出力トークン数 = 合計 − 入力（推論トークンも含まれ得る）。負にならないよう 0 で下限を取る。
export function outputTokens(tokens: SessionUsageTokens): number {
  return Math.max(0, totalTokens(tokens) - inputTokens(tokens));
}

/** Compact token counts: 1,390,000 → "1.39M", 199,076 → "199.1K". （トークン数の短縮表記） */
// 【補足】閾値が 999_950 等と中途半端なのは、丸めた結果が "1000K" のように桁上がりして見えるのを防ぐため。
// 例: 999,960 を K 表記にすると toFixed(1) で "1000.0"→"1000K" になってしまうので、その手前から "M" 表記に切り替える。
export function formatCompact(n: number): string {
  if (n >= 999_995_000) return trimZeros((n / 1_000_000_000).toFixed(2)) + 'B';
  if (n >= 999_950) return trimZeros((n / 1_000_000).toFixed(2)) + 'M';
  if (n >= 1_000) return trimZeros((n / 1_000).toFixed(1)) + 'K';
  return String(n);
}

// 【補足】小数点以下の末尾の 0（と不要になった小数点）を削る。例: "1.50" → "1.5"、"2.00" → "2"。
function trimZeros(value: string): string {
  return value.replace(/\.?0+$/, '');
}

/**
 * Token-weighted output tokens per second over the timed requests' time from
 * sending each request to its last visible output, TTFT included. Older
 * daemons do not send that time; their sums only support their own rate over
 * the generation window.
 *
 * 日本語
 * 計測対象リクエストについて、各リクエストの送信から最後の可視出力までの時間（TTFT 込み）に対する、
 * トークン数で重み付けした毎秒出力トークン数。古い daemon はその時間を送らないため、その合計値からは
 * 生成区間での独自の速度しか算出できない。
 * 【補足】「トークン重み付け」とは、リクエストごとの速度の平均ではなく、総トークン数 ÷ 総時間 で求めること。
 * legacy が true なら旧方式（生成区間）、false なら新方式（リクエスト全体）の値で計算する。
 */
export function outputSpeed(
  generation: SessionUsageGeneration | undefined,
  legacy: boolean,
): number | undefined {
  if (!generation) return undefined;
  return legacy
    ? tokensPerSecond(
        generation.totalThroughputOutputTokens,
        generation.totalGenerationDurationMs,
      )
    : tokensPerSecond(
        generation.totalOutputSpeedTokens ?? 0,
        generation.totalOutputSpeedDurationMs ?? 0,
      );
}

// 【補足】全モデルを合算したセッション全体の集計結果（summarizeSessionUsage の戻り値）。
export interface SessionUsageTotals {
  prompt: number;
  cached: number;
  output: number;
  thoughts: number;
  total: number;
  requests: number;
  failed: number;
  generation: {
    timedRequests: number;
    totalTtftMs: number;
    totalGenerationDurationMs: number;
    totalThroughputOutputTokens: number;
    totalTimedGenerationDurationMs: number;
    totalOutputSpeedTokens: number;
    totalOutputSpeedDurationMs: number;
  };
  /** The backend predates or omits the full-request speed fields. （バックエンドが古い、またはリクエスト全体の速度フィールドを省略している） */
  legacySpeed: boolean;
}

/** Session-wide sums over every model that served a request. （リクエストを処理したすべてのモデルについてのセッション全体の合計） */
// 【補足】totalRequests が 0 のモデル（設定上は存在するが一度も呼ばれていない等）は除外する。
export function summarizeSessionUsage(
  status: SessionUsageStatsSnapshot,
): SessionUsageTotals {
  const totals: SessionUsageTotals = {
    prompt: 0,
    cached: 0,
    output: 0,
    thoughts: 0,
    total: 0,
    requests: 0,
    failed: 0,
    generation: {
      timedRequests: 0,
      totalTtftMs: 0,
      totalGenerationDurationMs: 0,
      totalThroughputOutputTokens: 0,
      totalTimedGenerationDurationMs: 0,
      totalOutputSpeedTokens: 0,
      totalOutputSpeedDurationMs: 0,
    },
    legacySpeed: false,
  };
  for (const metrics of Object.values(status.models)) {
    if (metrics.api.totalRequests <= 0) continue;
    totals.prompt += inputTokens(metrics.tokens);
    totals.cached += metrics.tokens.cached;
    totals.output += outputTokens(metrics.tokens);
    totals.thoughts += metrics.tokens.thoughts;
    totals.total += totalTokens(metrics.tokens);
    totals.requests += metrics.api.totalRequests;
    totals.failed += metrics.api.totalErrors;
    const g = metrics.generation;
    if (g) {
      // Every model comes from the same daemon, so one tells which rule applies.
      // すべてのモデルの統計は同じ daemon から来るので、1 つ見ればどちらの規則（旧/新）が適用されるか分かる。
      if (isLegacySpeed(g)) totals.legacySpeed = true;
      totals.generation.timedRequests += g.timedRequests;
      totals.generation.totalTtftMs += g.totalTtftMs;
      totals.generation.totalGenerationDurationMs +=
        g.totalGenerationDurationMs;
      totals.generation.totalThroughputOutputTokens +=
        g.totalThroughputOutputTokens;
      totals.generation.totalTimedGenerationDurationMs +=
        g.totalTimedGenerationDurationMs ?? 0;
      totals.generation.totalOutputSpeedTokens += g.totalOutputSpeedTokens ?? 0;
      totals.generation.totalOutputSpeedDurationMs +=
        g.totalOutputSpeedDurationMs ?? 0;
    }
  }
  return totals;
}
