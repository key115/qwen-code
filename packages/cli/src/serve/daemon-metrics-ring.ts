/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンの稼働メトリクスを一定間隔ごとの「バケット」に
// まとめ、固定長のリングバッファ（古いものから捨てる循環バッファ）に保持するデータ構造。
// - 生成・駆動: packages/cli/src/serve/run-qwen-serve.ts が `new DaemonMetricsRing(...)` を作り、
//   テレメトリのミドルウェア／ブリッジのフック／パイプ記録から record*() を呼び、
//   一定周期のタイマーで sample() を呼んでウィンドウを確定（seal）する。
// - 参照: daemon-status.ts の getMetricsSeries（snapshot() の結果）経由で
//   routes/daemon-status.ts のステータス API に時系列として返され、Web UI のグラフに描画される。
// タイマーや Node API に依存しない純粋なデータ構造なので、単体テストしやすい設計になっている。

/**
 * One time-bucketed sample of daemon activity, sized for bottleneck analysis:
 * load, throughput, latency, resource pressure, and token burn are all stamped
 * on the SAME timeline so an operator can line up "10 tasks running at once"
 * against event-loop lag, queue wait, memory, and API latency to see *where*
 * the daemon is actually spending / stalling.
 *
 * Each bucket covers the window `(t - intervalMs, t]`. Fields fall into two
 * kinds:
 *  - **window aggregates** (`requests`, `tokensIn`, the `*P95Ms`/`*P50Ms`
 *    percentiles, `promptsCompleted`, `pipe*Bytes`, `rateLimitRejected`,
 *    `llmApiErrors`, `llmApiRetries`): summarize everything that happened
 *    *during* the window.
 *  - **gauges** (`activeSessions`, `activePrompts`, `queuedPrompts`,
 *    `cpuPercent`, `rssBytes`, `heapUsedBytes`, `eventLoopLagP99Ms`, the
 *    `*Connections`): the instantaneous reading at seal time `t`.
 * Windowing server-side means the client never diffs cumulative counters — it
 * plots the series verbatim.
 *
 * 日本語
 * デーモンの活動を時間で区切った 1 つのサンプル（バケット）。ボトルネック分析向けの粒度で、
 * 負荷・スループット・レイテンシ・リソース逼迫・トークン消費をすべて *同じ* タイムライン上に
 * 刻むため、運用者は「10 個のタスクが同時実行中」という状況をイベントループ遅延・キュー待ち・
 * メモリ・API レイテンシと突き合わせて、デーモンが実際に *どこで* 時間を使い／詰まっているかを
 * 確認できる。
 *
 * 各バケットはウィンドウ `(t - intervalMs, t]` をカバーする。フィールドは 2 種類に分かれる:
 *  - **ウィンドウ集計値**（`requests`、`tokensIn`、`*P95Ms`/`*P50Ms` のパーセンタイル、
 *    `promptsCompleted`、`pipe*Bytes`、`rateLimitRejected`、`llmApiErrors`、`llmApiRetries`）:
 *    ウィンドウ *期間中* に起きたことすべての要約。
 *  - **ゲージ**（`activeSessions`、`activePrompts`、`queuedPrompts`、`cpuPercent`、`rssBytes`、
 *    `heapUsedBytes`、`eventLoopLagP99Ms`、`*Connections`）: 確定時刻 `t` における瞬間値。
 * ウィンドウ化をサーバー側で行うため、クライアントは累積カウンタの差分を取る必要がなく、
 * 系列をそのままプロットできる。
 */
export interface DaemonMetricsBucket {
  /** Epoch ms at which this bucket was sealed (window end). （このバケットが確定された時刻＝ウィンドウ終端。エポックミリ秒） */
  t: number;

  // —— Load / concurrency (gauge @ seal) ——
  // —— 負荷／並行度（確定時点のゲージ） ——
  /** Active sessions at seal time. （確定時点のアクティブセッション数） */
  activeSessions: number;
  /** In-flight prompts at seal time — the count of tasks running concurrently. （確定時点で処理中のプロンプト数＝同時実行中のタスク数） */
  activePrompts: number;
  /** Prompts queued (accepted but not yet dispatched) across all sessions at
   *  seal time — the backpressure depth complementing prompt queue-wait.
   *  （確定時点で全セッション合計のキュー待ちプロンプト数＝受理済みだが未ディスパッチ。
   *  プロンプトのキュー待ち時間を補完する、バックプレッシャーの深さを表す） */
  queuedPrompts: number;

  // —— HTTP throughput / latency (window aggregate) ——
  // —— HTTP のスループット／レイテンシ（ウィンドウ集計値） ——
  /** HTTP requests completed in this window. （このウィンドウで完了した HTTP リクエスト数） */
  requests: number;
  /** Subset of `requests` that returned a 4xx/5xx status. （`requests` のうち 4xx/5xx を返したもの） */
  errors: number;
  /** Median HTTP request duration over the window (ms); 0 when idle. （ウィンドウ内の HTTP リクエスト所要時間の中央値（ms）。アイドル時は 0） */
  latencyP50Ms: number;
  /** p95 HTTP request duration over the window (ms); 0 when idle. （ウィンドウ内の HTTP リクエスト所要時間の p95（ms）。アイドル時は 0） */
  latencyP95Ms: number;

  // —— Prompt (task) latency (window aggregate) ——
  // —— プロンプト（タスク）のレイテンシ（ウィンドウ集計値） ——
  /** Prompts that finished in this window (task throughput). （このウィンドウで完了したプロンプト数＝タスクのスループット） */
  promptsCompleted: number;
  /** p95 time prompts spent waiting in the per-session FIFO queue (ms); 0 when
   *  none finished. A rising queue-wait under load is the backpressure signal.
   *  （プロンプトがセッションごとの FIFO キューで待った時間の p95（ms）。完了が無ければ 0。
   *  負荷下でキュー待ちが伸びていればバックプレッシャーが掛かっている兆候） */
  promptQueueWaitP95Ms: number;
  /** p95 end-to-end prompt duration, dispatch→completion (ms); 0 when none. （ディスパッチから完了までのプロンプト全体の所要時間の p95（ms）。無ければ 0） */
  promptDurationP95Ms: number;

  // —— Model / LLM latency (window aggregate) ——
  // —— モデル／LLM のレイテンシ（ウィンドウ集計値） ——
  /** Median per-round LLM API round-trip over the window (ms); 0 when none.
   *  This is daemon→model time (from the token frame's `_meta.durationMs`), NOT
   *  the client→daemon HTTP `latency*` above — it separates "model is slow"
   *  from "we are slow".
   *  （ウィンドウ内の、ラウンドごとの LLM API 往復時間の中央値（ms）。無ければ 0。
   *  これはデーモン→モデル間の時間（トークンフレームの `_meta.durationMs` 由来）であり、
   *  上のクライアント→デーモン間 HTTP の `latency*` ではない。「モデルが遅い」のか
   *  「こちらが遅い」のかを切り分けるための値） */
  llmApiP50Ms: number;
  /** p95 per-round LLM API round-trip over the window (ms); 0 when none. （ラウンドごとの LLM API 往復時間の p95（ms）。無ければ 0） */
  llmApiP95Ms: number;
  /** Model API errors in this window (one per failed model API attempt) — the
   *  provider-side failures, distinct from the client→daemon HTTP `errors`
   *  above. Rides the per-round token frame's `_meta`.
   *  （このウィンドウ内のモデル API エラー数（失敗した API 試行 1 回につき 1）。プロバイダー側の
   *  失敗であり、上のクライアント→デーモン間 HTTP の `errors` とは別物。ラウンドごとの
   *  トークンフレームの `_meta` に載って届く） */
  llmApiErrors: number;
  /** Automatic backoff retries in this window (one per retried attempt). A
   *  rising retry count is the early-warning signal that the model endpoint is
   *  throttling/flapping before it turns into hard `llmApiErrors`.
   *  （このウィンドウ内の自動バックオフ再試行回数（再試行 1 回につき 1）。再試行の増加は、
   *  モデルのエンドポイントがスロットリングや不安定化を起こしていて、確定的な `llmApiErrors`
   *  に変わる前の早期警告シグナルになる） */
  llmApiRetries: number;

  // —— Resource pressure (gauge @ seal) ——
  // —— リソース逼迫（確定時点のゲージ） ——
  /** Process CPU utilization over the window, percent of total capacity across
   *  all cores, clamped to [0,100]. Complements memory as the other half of "how
   *  much did it cost"; event-loop lag is only an indirect saturation signal.
   *  （ウィンドウ内のプロセス CPU 使用率。全コアの総容量に対する百分率で [0,100] に丸める。
   *  「どれだけコストが掛かったか」のもう半分としてメモリを補完する。イベントループ遅延は
   *  飽和の間接的なシグナルにすぎない） */
  cpuPercent: number;
  /** Resident set size at seal time (bytes). （確定時点の常駐セットサイズ RSS（バイト）） */
  rssBytes: number;
  /** V8 heap used at seal time (bytes). （確定時点の V8 ヒープ使用量（バイト）） */
  heapUsedBytes: number;
  /** Event-loop lag p99 over the window (ms) — the CPU-saturation / blocking
   *  signal. Sampled from a window-scoped histogram the host resets each seal,
   *  so it reflects *this* interval, not a since-start average.
   *  （ウィンドウ内のイベントループ遅延の p99（ms）。CPU 飽和・ブロッキングのシグナル。
   *  ホストが確定のたびにリセットするウィンドウ単位のヒストグラムから取るので、起動以来の平均ではなく
   *  *この* 区間の値を表す） */
  eventLoopLagP99Ms: number;

  // —— IPC / transport (window aggregate + gauges) ——
  // —— IPC／トランスポート（ウィンドウ集計値＋ゲージ） ——
  /** Bytes received from the ACP child over the stdio pipe in this window. （このウィンドウで stdio パイプ経由で ACP 子プロセスから受信したバイト数） */
  pipeInBytes: number;
  /** Bytes sent to the ACP child over the stdio pipe in this window. （このウィンドウで stdio パイプ経由で ACP 子プロセスへ送信したバイト数） */
  pipeOutBytes: number;
  /** Active REST/SSE streams at seal time. （確定時点のアクティブな REST/SSE ストリーム数） */
  sseConnections: number;
  /** Active ACP WebSocket streams at seal time. （確定時点のアクティブな ACP WebSocket ストリーム数） */
  wsConnections: number;
  /** Active ACP connections at seal time. （確定時点のアクティブな ACP 接続数） */
  acpConnections: number;
  /** Rate-limited (429) rejections in this window across all tiers. （このウィンドウで全階層合計のレート制限（429）による拒否数） */
  rateLimitRejected: number;

  // —— Token burn (window aggregate) ——
  // —— トークン消費（ウィンドウ集計値） ——
  /** Input (prompt) tokens attributed to model turns in this window. （このウィンドウのモデルターンに計上された入力（プロンプト）トークン数） */
  tokensIn: number;
  /** Output (completion) tokens attributed to model turns in this window. （このウィンドウのモデルターンに計上された出力（補完）トークン数） */
  tokensOut: number;

  // —— ACP child process (gauge @ seal; self-reported over ACP) ——
  // —— ACP 子プロセス（確定時点のゲージ。ACP 経由での自己申告値） ——
  /** ACP child process CPU utilization at seal time, percent of total capacity
   *  across all cores (clamped [0,100]) — where the real LLM/tool work runs (the
   *  daemon itself mostly just forwards). 0 when no child / not reported.
   *  （確定時点の ACP 子プロセスの CPU 使用率。全コア総容量に対する百分率で [0,100] に丸める。
   *  実際の LLM 呼び出しやツール処理はこの子プロセスで動く（デーモン自身はほぼ転送するだけ）。
   *  子プロセスが無い／未報告なら 0） */
  childCpuPercent: number;
  /** ACP child process resident set size at seal time (bytes); 0 when none. （確定時点の ACP 子プロセスの RSS（バイト）。無ければ 0） */
  childRssBytes: number;
}

// 【補足】run-qwen-serve.ts のサンプラーが process.memoryUsage() やブリッジのカウンタなどから値を集めて渡す。
/** Instantaneous gauges the host reads and hands to {@link DaemonMetricsRing.sample}. （ホストが読み取って {@link DaemonMetricsRing.sample} に渡す瞬間値のゲージ群） */
export interface DaemonMetricsGauges {
  cpuPercent: number;
  rssBytes: number;
  heapUsedBytes: number;
  activeSessions: number;
  activePrompts: number;
  queuedPrompts: number;
  eventLoopLagP99Ms: number;
  sseConnections: number;
  wsConnections: number;
  acpConnections: number;
  /** Per-window rate-limit rejections (host diffs the since-start counter). （ウィンドウ単位のレート制限拒否数。ホストが起動以来の累積カウンタの差分を取って渡す） */
  rateLimitRejected: number;
  /** ACP child process CPU % (self-reported over ACP); 0 when no child. （ACP 子プロセスの CPU 使用率（ACP 経由の自己申告）。子が無ければ 0） */
  childCpuPercent: number;
  /** ACP child process RSS bytes (self-reported over ACP); 0 when no child. （ACP 子プロセスの RSS バイト数（ACP 経由の自己申告）。子が無ければ 0） */
  childRssBytes: number;
}

export interface DaemonMetricsRingOptions {
  /** Max buckets retained; the oldest is evicted once full. （保持するバケットの最大数。満杯になると最古のものから捨てる） */
  capacity: number;
}

// Cap the per-window sample used for percentiles so a burst in a single
// interval can't grow an unbounded array. Far more than a loopback daemon sees
// in one window, and keeps the per-seal sort cheap; the plain counters
// (`requests`, `promptsCompleted`, tokens, pipe bytes) still accrue exactly
// past the cap.
//
// 日本語
// パーセンタイル計算に使うウィンドウ単位のサンプル数に上限を設け、1 区間内のバースト（急増）で
// 配列が際限なく伸びないようにする。ループバック接続のデーモンが 1 ウィンドウで受ける量より十分多く、
// 確定ごとのソートも軽く保てる。単純カウンタ（`requests`、`promptsCompleted`、トークン、パイプのバイト数）は
// 上限を超えても正確に加算され続ける。
const MAX_SAMPLES_PER_WINDOW = 4096;

/**
 * Fixed-size ring of {@link DaemonMetricsBucket}. Accumulates event-driven
 * activity (requests, prompt/LLM latencies, tokens, pipe bytes) into an open
 * window; {@link sample} folds in the gauges and seals the window into a bucket
 * on a fixed cadence driven by the daemon host. Pure data structure — no
 * Node/timer deps — so it unit-tests directly and the host owns the clock and
 * the gauge reads. Lives in the daemon process, so history survives dialog
 * open/close and browser reload.
 *
 * 日本語
 * {@link DaemonMetricsBucket} の固定長リング。イベント駆動の活動（リクエスト、プロンプト／LLM の
 * レイテンシ、トークン、パイプのバイト数）を「開いているウィンドウ」に蓄積し、デーモンのホストが
 * 駆動する一定周期で {@link sample} がゲージを取り込んでウィンドウをバケットとして確定する。
 * Node やタイマーに依存しない純粋なデータ構造なので直接単体テストでき、時計とゲージの読み取りは
 * ホスト側が担う。デーモンプロセス内に存在するため、ダイアログの開閉やブラウザのリロードを
 * またいでも履歴が残る。
 */
export class DaemonMetricsRing {
  private readonly capacity: number;
  private readonly buckets: DaemonMetricsBucket[] = [];
  // 【補足】以下の cur* フィールドは「現在開いているウィンドウ」の蓄積値。sample() で
  // バケットに書き出された後に 0（配列は空）へリセットされる。
  private curRequests = 0;
  private curErrors = 0;
  private readonly curDurations: number[] = [];
  private curPromptsCompleted = 0;
  private readonly curQueueWaits: number[] = [];
  private readonly curPromptDurations: number[] = [];
  private readonly curLlmDurations: number[] = [];
  private curLlmApiErrors = 0;
  private curLlmApiRetries = 0;
  private curPipeInBytes = 0;
  private curPipeOutBytes = 0;
  private curTokensIn = 0;
  private curTokensOut = 0;

  constructor(options: DaemonMetricsRingOptions) {
    // 【補足】容量は整数に切り捨て、最低 1 を保証する（0 や負数・小数が渡されても壊れないように）。
    this.capacity = Math.max(1, Math.floor(options.capacity));
  }

  /** Fold one completed HTTP request into the open window. （完了した HTTP リクエスト 1 件を開いているウィンドウに取り込む） */
  recordRequest(durationMs: number, statusCode: number): void {
    this.curRequests += 1;
    if (statusCode >= 400) this.curErrors += 1;
    pushCapped(this.curDurations, durationMs);
  }

  /** Fold one prompt's queue wait (dispatched from the per-session FIFO). （セッションごとの FIFO からディスパッチされたプロンプト 1 件のキュー待ち時間を取り込む） */
  recordPromptQueueWait(durationMs: number): void {
    pushCapped(this.curQueueWaits, durationMs);
  }

  /** Fold one finished prompt's end-to-end duration (also counts throughput). （完了したプロンプト 1 件の全体所要時間を取り込む。スループットのカウントも兼ねる） */
  recordPromptDuration(durationMs: number): void {
    this.curPromptsCompleted += 1;
    pushCapped(this.curPromptDurations, durationMs);
  }

  /** Fold one model round's LLM API round-trip time (from the token frame). （モデル 1 ラウンド分の LLM API 往復時間（トークンフレーム由来）を取り込む） */
  recordLlmDuration(durationMs: number): void {
    pushCapped(this.curLlmDurations, durationMs);
  }

  /**
   * Fold one model round's per-round model-API-error and automatic-retry
   * increments (from the same token frame) into the open window. Both are
   * plain counters — a burst in one window accrues exactly, past the sample
   * cap that only bounds the percentile arrays. Non-finite / negative inputs
   * are ignored so a malformed frame cannot poison the totals.
   *
   * 日本語
   * モデル 1 ラウンド分の「モデル API エラー」と「自動再試行」の増分（同じトークンフレーム由来）を
   * 開いているウィンドウに取り込む。どちらも単純カウンタなので、1 ウィンドウ内のバーストも
   * 正確に加算される（サンプル上限が効くのはパーセンタイル用配列だけ）。有限でない値や負の入力は
   * 無視するので、不正なフレームで合計値が汚染されることはない。
   */
  recordApiActivity(errors: number, retries: number): void {
    if (Number.isFinite(errors) && errors > 0) this.curLlmApiErrors += errors;
    if (Number.isFinite(retries) && retries > 0) {
      this.curLlmApiRetries += retries;
    }
  }

  /** Fold one ACP-child pipe message's payload size into the open window. （ACP 子プロセスとのパイプメッセージ 1 件のペイロードサイズを取り込む） */
  recordPipe(direction: 'inbound' | 'outbound', bytes: number): void {
    if (!Number.isFinite(bytes) || bytes < 0) return;
    if (direction === 'inbound') this.curPipeInBytes += bytes;
    else this.curPipeOutBytes += bytes;
  }

  /** Fold one model turn's token usage into the open window. （モデル 1 ターン分のトークン使用量を取り込む） */
  recordTokens(inputTokens: number, outputTokens: number): void {
    if (Number.isFinite(inputTokens) && inputTokens > 0) {
      this.curTokensIn += inputTokens;
    }
    if (Number.isFinite(outputTokens) && outputTokens > 0) {
      this.curTokensOut += outputTokens;
    }
  }

  /**
   * Seal the open window into a bucket stamped at `now` (folding in the
   * gauges), append it, evict the oldest past capacity, then reset the
   * accumulators for the next window.
   *
   * 日本語
   * 開いているウィンドウを `now` の時刻印でバケットとして確定し（ゲージも取り込む）、末尾に追加し、
   * 容量を超えた分の最古のバケットを捨て、次のウィンドウのために蓄積値をリセットする。
   * 【補足】呼び出し元は run-qwen-serve.ts の定期サンプラー（metricsRing.sample(nowMs, {...})）。
   */
  sample(now: number, gauges: DaemonMetricsGauges): void {
    // Gauges come from host getters (process.memoryUsage(), the event-loop
    // histogram, bridge counters); sanitize each so a NaN/±Infinity from an
    // unexpected state (e.g. a histogram percentile queried right after reset)
    // serializes as 0 rather than JSON `null`, which would gap the chart. The
    // window aggregates below are already finite: percentile() returns 0 for an
    // empty sample and the counters only accumulate finite values.
    //
    // 日本語
    // ゲージはホストのゲッター（process.memoryUsage()、イベントループのヒストグラム、ブリッジの
    // カウンタ）から来る。想定外の状態（例: リセット直後にヒストグラムのパーセンタイルを問い合わせた）で
    // NaN/±Infinity が出ても、JSON の `null`（グラフに欠損ができる）ではなく 0 としてシリアライズ
    // されるよう、それぞれを正規化する。下のウィンドウ集計値は既に有限である。percentile() は空の
    // サンプルに 0 を返し、カウンタは有限値しか加算しないため。
    this.buckets.push({
      t: now,
      activeSessions: finiteGauge(gauges.activeSessions),
      activePrompts: finiteGauge(gauges.activePrompts),
      queuedPrompts: finiteGauge(gauges.queuedPrompts),
      requests: this.curRequests,
      errors: this.curErrors,
      latencyP50Ms: percentile(this.curDurations, 0.5),
      latencyP95Ms: percentile(this.curDurations, 0.95),
      promptsCompleted: this.curPromptsCompleted,
      promptQueueWaitP95Ms: percentile(this.curQueueWaits, 0.95),
      promptDurationP95Ms: percentile(this.curPromptDurations, 0.95),
      llmApiP50Ms: percentile(this.curLlmDurations, 0.5),
      llmApiP95Ms: percentile(this.curLlmDurations, 0.95),
      llmApiErrors: this.curLlmApiErrors,
      llmApiRetries: this.curLlmApiRetries,
      cpuPercent: finiteGauge(gauges.cpuPercent),
      rssBytes: finiteGauge(gauges.rssBytes),
      heapUsedBytes: finiteGauge(gauges.heapUsedBytes),
      eventLoopLagP99Ms: finiteGauge(gauges.eventLoopLagP99Ms),
      pipeInBytes: this.curPipeInBytes,
      pipeOutBytes: this.curPipeOutBytes,
      sseConnections: finiteGauge(gauges.sseConnections),
      wsConnections: finiteGauge(gauges.wsConnections),
      acpConnections: finiteGauge(gauges.acpConnections),
      rateLimitRejected: finiteGauge(gauges.rateLimitRejected),
      tokensIn: this.curTokensIn,
      tokensOut: this.curTokensOut,
      childCpuPercent: finiteGauge(gauges.childCpuPercent),
      childRssBytes: finiteGauge(gauges.childRssBytes),
    });
    // 【補足】容量超過分を先頭（最古）から削除。厳密なリングバッファではなく配列の先頭削除で実装している。
    if (this.buckets.length > this.capacity) {
      this.buckets.splice(0, this.buckets.length - this.capacity);
    }
    // 【補足】次のウィンドウに備えて蓄積値をリセット。配列は `length = 0` で中身を空にする
    // （readonly 参照なので再代入ではなくその場でクリアする）。
    this.curRequests = 0;
    this.curErrors = 0;
    this.curDurations.length = 0;
    this.curPromptsCompleted = 0;
    this.curQueueWaits.length = 0;
    this.curPromptDurations.length = 0;
    this.curLlmDurations.length = 0;
    this.curLlmApiErrors = 0;
    this.curLlmApiRetries = 0;
    this.curPipeInBytes = 0;
    this.curPipeOutBytes = 0;
    this.curTokensIn = 0;
    this.curTokensOut = 0;
  }

  // 【補足】slice() で浅いコピーを返すので、呼び出し側が配列を変更してもリング内部には影響しない。
  // daemon-status.ts の getMetricsSeries からステータス API の metrics.series として返される。
  /** Oldest→newest copy of the retained buckets (safe to serialize). （保持中のバケットを古い順→新しい順に並べたコピー。シリアライズしても安全） */
  snapshot(): DaemonMetricsBucket[] {
    return this.buckets.slice();
  }
}

/** Coerce a host-supplied gauge to a finite number (NaN/±Infinity → 0) so a
 *  bad reading serializes as 0 rather than JSON null and never gaps the chart.
 *  （ホストから渡されたゲージを有限の数値に変換する（NaN/±Infinity → 0）。不正な読み取り値が
 *  JSON の null ではなく 0 としてシリアライズされ、グラフに欠損ができないようにする） */
function finiteGauge(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

/** Append a finite, non-negative duration up to the per-window cap. （有限かつ非負の所要時間を、ウィンドウ単位の上限まで追加する） */
function pushCapped(target: number[], value: number): void {
  if (
    Number.isFinite(value) &&
    value >= 0 &&
    target.length < MAX_SAMPLES_PER_WINDOW
  ) {
    target.push(value);
  }
}

/**
 * Nearest-rank percentile over an UNSORTED sample (sorts a copy). Returns 0 for
 * an empty sample so an idle window reads as a clean zero rather than NaN.
 *
 * 日本語
 * ソートされていないサンプルに対する最近接順位法（nearest-rank）のパーセンタイル（コピーをソートする）。
 * 空のサンプルには 0 を返し、アイドルなウィンドウが NaN ではなくきれいな 0 として読めるようにする。
 * 【補足】例: 10 件で q=0.95 なら rank=ceil(9.5)=10 → 10 番目（最大値）を返す。
 * `(a, b) => a - b` を渡すのは、JS の sort() は既定で文字列として比較するため（数値の昇順にするため）。
 */
function percentile(samples: readonly number[], q: number): number {
  if (samples.length === 0) return 0;
  const sorted = samples.slice().sort((a, b) => a - b);
  const rank = Math.ceil(q * sorted.length);
  const idx = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[idx];
}
