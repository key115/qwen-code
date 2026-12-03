/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Monitor ツール（packages/harness/core/src/tools/monitor.ts）が起動した
// 監視スクリプトの標準出力（stdout）を受け取り、行単位にまとめて「イベント」としてエージェントへ届ける
// パイプライン。出力が多すぎると LLM のコンテキストを埋め尽くしてしまうため、次の制限をかける:
// - 1 行の長さ・1 バッチの長さを上限で切り詰める
// - 200ms の間に届いた行を 1 イベントにまとめる（バッチ化）
// - トークンバケット方式（token bucket）でイベント送出レートを制限し、超過分は捨てて件数だけ通知する
// - 過負荷が 30 秒続いたら監視自体を停止させる
//
// 【補足】各定数の意味:
// TOKEN_CAPACITY: バケットに貯められる最大トークン数（連続して送れるイベント数の上限）。
// TOKEN_REFILL_MS: 2 秒ごとにトークンを 1 つ補充する（平常時は 2 秒に 1 イベント）。
// OVERLOAD_STOP_MS: 過負荷（抑制）がこの時間続いたらモニターを停止する。
// MAX_EVENT_LINE_CHARS / MAX_EVENT_BATCH_CHARS: 1 行 / 1 イベントの最大文字数。
// BATCH_WINDOW_MS: 行をまとめるために待つ時間。
// MAX_INCOMPLETE_LINE_CHARS: 改行が来ないまま溜まる「未完成の行」の上限（約 1MB、メモリ保護）。
const TOKEN_CAPACITY = 10;
const TOKEN_REFILL_MS = 2_000;
const OVERLOAD_STOP_MS = 30_000;
const MAX_EVENT_LINE_CHARS = 500;
const MAX_EVENT_BATCH_CHARS = 3_000;
const BATCH_WINDOW_MS = 200;
const MAX_INCOMPLETE_LINE_CHARS = 1_048_576;

// 【補足】コンストラクタ引数。emitEvent: 通常イベントの送出先、emitHousekeeping: 抑制件数や停止理由などの
// 管理メッセージの送出先、stopForOverload: 過負荷時に監視プロセスを止めるコールバック。
// now / schedule はテストで時間を差し替えるための注入点（省略時は Date.now と setTimeout）。
export interface MonitorEventPipelineOptions {
  emitEvent: (event: string) => void;
  emitHousekeeping: (event: string) => void;
  stopForOverload: () => void;
  now?: () => number;
  schedule?: (callback: () => void) => () => void;
}

/**
 * Converts stdout chunks into bounded line batches and applies Monitor's
 * event-rate policy before delivering them to the owning agent.
 *
 * 日本語
 * stdout のチャンク（断片）を上限付きの行バッチに変換し、Monitor のイベントレート制御を適用してから、
 * 所有者であるエージェントへ届ける。
 */
export class MonitorEventPipeline {
  private readonly now: () => number;
  private readonly schedule: (callback: () => void) => () => void;
  private incompleteLine = '';
  private pendingLines: string[] = [];
  private cancelScheduledFlush: (() => void) | undefined;
  private tokens = TOKEN_CAPACITY;
  private lastRefillAt: number;
  private suppressedEvents = 0;
  private overloadStartedAt: number | undefined;
  private lastSuppressedAt: number | undefined;
  private stopped = false;

  constructor(private readonly options: MonitorEventPipelineOptions) {
    this.now = options.now ?? Date.now;
    this.schedule =
      options.schedule ??
      ((callback) => {
        const timer = setTimeout(callback, BATCH_WINDOW_MS);
        return () => clearTimeout(timer);
      });
    this.lastRefillAt = this.now();
  }

  // 【補足】stdout からデータ片が届くたびに呼ばれる。チャンクは行の途中で切れていることがあるので、
  // 改行までを完成した行として pendingLines に積み、残り（改行のない末尾）は incompleteLine に持ち越す。
  // 行が溜まったら、まだ予約していなければ BATCH_WINDOW_MS 後の flush を 1 回だけ予約する。
  onData(chunk: string): void {
    if (this.stopped || chunk.length === 0) return;

    this.incompleteLine += chunk;
    if (this.incompleteLine.length > MAX_INCOMPLETE_LINE_CHARS) {
      this.incompleteLine = this.incompleteLine.slice(
        -MAX_INCOMPLETE_LINE_CHARS,
      );
    }

    if (this.incompleteLine.includes('\n')) {
      // Split once (O(L)) instead of repeated slice (O(L²)) — this is the
      // stdout hot path for high-rate monitor output.
      //
      // 日本語
      // slice を繰り返す（O(L²)）のではなく split を 1 回だけ行う（O(L)）。ここは高頻度な
      // モニター出力を処理する stdout のホットパス（最も頻繁に通る処理）だから。
      const parts = this.incompleteLine.split('\n');
      this.incompleteLine = parts.pop() ?? '';
      for (const raw of parts) {
        const line = raw.trim();
        if (line.length > 0) this.pendingLines.push(truncateEventLine(line));
      }
    }

    if (this.pendingLines.length > 0 && !this.cancelScheduledFlush) {
      this.cancelScheduledFlush = this.schedule(() => this.flush(false));
    }
  }

  // 【補足】溜まった行を 1 つのイベントにまとめて deliver() に渡す。includeIncompleteLine が true
  // （プロセス終了時の close() から）なら、改行で終わっていない最後の行も含める。
  flush(includeIncompleteLine: boolean): void {
    this.cancelScheduledFlush?.();
    this.cancelScheduledFlush = undefined;

    if (includeIncompleteLine && this.incompleteLine.trim()) {
      this.pendingLines.push(truncateEventLine(this.incompleteLine.trim()));
      this.incompleteLine = '';
    }
    if (this.pendingLines.length === 0) return;

    let event = this.pendingLines.join('\n');
    this.pendingLines = [];
    if (event.length > MAX_EVENT_BATCH_CHARS) {
      event = `${event.slice(0, MAX_EVENT_BATCH_CHARS)}\n...(truncated)`;
    }
    this.deliver(event);
  }

  // 【補足】監視プロセスの正常終了時に呼ぶ。残りを全部送ってから停止する。
  close(): void {
    if (this.stopped) return;
    try {
      this.flush(true);
    } finally {
      this.dispose();
    }
  }

  /**
   * Stops the pipeline without delivering buffered output.
   *
   * Use this when the monitor never started successfully. Normal process exit
   * must use close() so the final unterminated stdout line is still delivered.
   *
   * 日本語
   * バッファ済みの出力を送らずにパイプラインを停止する。
   *
   * モニターが正常に起動しなかった場合に使う。通常のプロセス終了では、改行で終わっていない
   * 最後の stdout 行も届くよう close() を使わなければならない。
   */
  dispose(): void {
    this.stopped = true;
    this.cancelScheduledFlush?.();
    this.cancelScheduledFlush = undefined;
    this.incompleteLine = '';
    this.pendingLines = [];
  }

  // 【補足】トークンバケットによるレート制御の本体。手順:
  // 1. 経過時間に応じてトークンを補充する（refillTokens）。
  // 2. トークンがあれば 1 つ消費してイベントを送る。直前まで抑制していた場合は「N 件抑制した」旨を先に通知し、
  //    最後の抑制から 6 秒（TOKEN_REFILL_MS*3）以上経っていれば過負荷状態をリセットする。
  // 3. トークンが無ければイベントを捨てて件数だけ数える。過負荷開始から 30 秒を超えたら
  //    パイプラインを破棄し、停止理由を通知して stopForOverload() で監視を止める。
  // 【補足】`??=` は「左辺が null/undefined のときだけ代入」する演算子（初回の過負荷時刻だけ記録する）。
  private deliver(event: string): void {
    if (this.stopped) return;
    const now = this.now();
    this.refillTokens(now);

    if (this.tokens > 0) {
      this.tokens--;
      if (this.suppressedEvents > 0) {
        this.options.emitHousekeeping(
          `[${this.suppressedEvents} events suppressed — output rate too high. Consider using TaskStop to restart this monitor with a more selective filter.]`,
        );
        this.suppressedEvents = 0;
        if (
          this.lastSuppressedAt !== undefined &&
          now - this.lastSuppressedAt > TOKEN_REFILL_MS * 3
        ) {
          this.overloadStartedAt = undefined;
        }
      }
      this.options.emitEvent(event);
      return;
    }

    this.suppressedEvents++;
    this.lastSuppressedAt = now;
    this.overloadStartedAt ??= now;
    if (now - this.overloadStartedAt > OVERLOAD_STOP_MS) {
      this.dispose();
      this.options.emitHousekeeping(
        `[Monitor stopped — your script produced too much output (${this.suppressedEvents} events suppressed over ${Math.round((now - this.overloadStartedAt) / 1000)}s). Write a new monitor command that filters more aggressively — a tighter grep --line-buffered pattern or a wrapper script that only emits the specific events you need.]`,
      );
      this.options.stopForOverload();
    }
  }

  // 【補足】前回補充から経過した TOKEN_REFILL_MS の回数分だけトークンを足す（上限 TOKEN_CAPACITY）。
  // lastRefillAt は端数を捨てた分だけ進めるので、余りの時間は次回に持ち越される。
  private refillTokens(now: number): void {
    const refillCount = Math.floor((now - this.lastRefillAt) / TOKEN_REFILL_MS);
    if (refillCount <= 0) return;
    this.tokens = Math.min(TOKEN_CAPACITY, this.tokens + refillCount);
    this.lastRefillAt += refillCount * TOKEN_REFILL_MS;
  }
}

// 【補足】1 行が長すぎる場合に MAX_EVENT_LINE_CHARS で切り詰め、末尾に ...(truncated) を付ける。
function truncateEventLine(line: string): string {
  return line.length > MAX_EVENT_LINE_CHARS
    ? `${line.slice(0, MAX_EVENT_LINE_CHARS)}...(truncated)`
    : line;
}
