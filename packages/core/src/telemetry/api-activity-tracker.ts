/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデル API のエラー数・自動リトライ数をプロセス全体で数える
// シングルトン apiActivityTracker を提供する。
// - 加算: packages/core/src/telemetry/loggers.ts の logApiError()/logApiRetry() から recordError()/recordRetry()
// - 回収: packages/cli/src/acp-integration/session/emitters/MessageEmitter.ts が drain() で読み出して
//   agent_message_chunk._meta に載せ、デーモン側の Daemon Status 画面のグラフに反映される。

/**
 * Process-global running counts of model API errors and automatic retries,
 * feeding the Daemon Status "model API health" charts.
 *
 * The two counters are incremented at the single telemetry choke points every
 * such event already passes through — `logApiError` (one per failed model API
 * attempt) and `logApiRetry` (one per automatic backoff retry) — and drained,
 * per live model round, by the ACP `MessageEmitter`, which stamps the drained
 * increments onto `agent_message_chunk._meta`. That is the exact same
 * child→daemon channel per-round token usage already rides: the daemon host
 * sniffs `_meta` at the bridge fan-in and folds the increments into its
 * time-bucketed metrics ring.
 *
 * Why drain-on-read rather than cumulative counters diffed by the reader: it
 * keeps this self-contained — no per-session map and no session-lifecycle
 * cleanup. Concurrent ACP sessions in one child share the counter; whichever
 * session emits the next live usage frame drains the pending increments, so the
 * daemon's process-wide *window* total stays exact. Attribution to a specific
 * session is irrelevant here — the ring aggregates across the whole daemon.
 *
 * A non-daemon process (plain interactive CLI) still increments the counters
 * but never drains them; that is harmless (two integers) since nothing reads
 * them there.
 *
 * 日本語
 * モデル API のエラー数と自動リトライ数を数えるプロセス全体の累計カウンター。
 * Daemon Status の「モデル API の健全性」グラフの元データになる。
 *
 * 2 つのカウンターは、該当イベントが必ず通過する単一のテレメトリ関門 — `logApiError`
 * （失敗したモデル API 呼び出し 1 回につき 1 回）と `logApiRetry`（自動バックオフリトライ 1 回につき 1 回）
 * — で加算され、ACP の `MessageEmitter` がライブのモデルラウンドごとに回収（drain）する。
 * MessageEmitter は回収した増分を `agent_message_chunk._meta` に刻む。これはラウンドごとのトークン
 * 使用量がすでに使っている子プロセス→デーモンの経路とまったく同じで、デーモンホストはブリッジの
 * 合流点で `_meta` を覗き見て、増分を時間バケット化されたメトリクスリングに畳み込む。
 *
 * 読み手が累積値の差分を取るのではなく「読んだら消す（drain-on-read）」方式にした理由:
 * これで自己完結する — セッションごとのマップも、セッションのライフサイクルに伴う後始末も不要。
 * 1 つの子プロセス内で並行する ACP セッションはカウンターを共有し、次にライブの使用量フレームを
 * 出したセッションが保留中の増分を回収するので、デーモンのプロセス全体の「ウィンドウ」合計は正確に保たれる。
 * 特定セッションへの帰属はここでは関係ない — リングはデーモン全体で集計する。
 *
 * デーモン以外のプロセス（普通の対話型 CLI）でもカウンターは加算されるが回収されない。
 * そこでは誰も読まないので無害（整数 2 個だけ）である。
 */
export interface ApiActivityCounts {
  /** Model API error responses (one per failed attempt) since the last drain. （前回の回収以降のモデル API エラー応答数。失敗した試行ごとに 1） */
  errors: number;
  /** Automatic backoff retries since the last drain. （前回の回収以降の自動バックオフリトライ数） */
  retries: number;
}

// 【補足】`#errors` のような `#` 付きフィールドは ECMAScript のプライベートフィールドで、
// TypeScript の `private` と違い実行時にも外部からアクセスできない。
class ApiActivityTracker {
  #errors = 0;
  #retries = 0;

  /** Fold in one model API error (called from `logApiError`). （モデル API エラーを 1 件加算する。`logApiError` から呼ばれる） */
  recordError(): void {
    this.#errors += 1;
  }

  /** Fold in one automatic retry (called from `logApiRetry`). （自動リトライを 1 件加算する。`logApiRetry` から呼ばれる） */
  recordRetry(): void {
    this.#retries += 1;
  }

  /**
   * Return the counts accumulated since the last drain and reset them to zero.
   * The read+reset is synchronous (no `await` between), so a `recordError` /
   * `recordRetry` racing an in-progress drain can never be lost — it simply
   * lands in the next window.
   *
   * 日本語
   * 前回の回収以降に溜まった件数を返し、0 にリセットする。読み取りとリセットは同期的
   * （間に `await` が無い）なので、進行中の回収と競合した `recordError` / `recordRetry` が失われることはない —
   * 単に次のウィンドウに計上されるだけ。
   * 【補足】JavaScript はシングルスレッドのイベントループで動くため、await を挟まない処理は割り込まれない。
   */
  drain(): ApiActivityCounts {
    const counts: ApiActivityCounts = {
      errors: this.#errors,
      retries: this.#retries,
    };
    this.#errors = 0;
    this.#retries = 0;
    return counts;
  }

  /** Peek at the pending counts without draining (tests / diagnostics). （回収せずに保留中の件数を覗き見る。テスト・診断用） */
  peek(): ApiActivityCounts {
    return { errors: this.#errors, retries: this.#retries };
  }
}

/** Process-wide singleton. See {@link ApiActivityTracker}. （プロセス全体で 1 つのインスタンス。ESM モジュールは一度だけ評価されるのでシングルトンになる） */
export const apiActivityTracker = new ApiActivityTracker();
