/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MessageDisplay フック（モデルの応答テキストを
// ストリーミング中に外部コマンド等へ通知するユーザー定義フック）のための、
// デバウンス（debounce: 短時間の連続イベントを間引く）判定を行う純粋関数群。
// I/O やタイマーを持たないので、時刻を引数で渡すだけで単体テストできる。
// 実際の配送（MessageBus 経由のフック実行）は message-display-dispatcher.ts が担当する。

/**
 * Debounce window for the MessageDisplay hook: bounds how often a `command`
 * hook process gets spawned per streamed reply.
 * （MessageDisplay フックのデバウンス間隔。ストリーミング応答 1 回あたり、`command`
 * フックのプロセスが起動される頻度の上限を決める。）
 */
export const MESSAGE_DISPLAY_DEBOUNCE_MS = 200;

/**
 * Per-message accumulation state for the MessageDisplay hook, threaded
 * through repeated calls to {@link stepMessageDisplay} as Content events
 * arrive from the model. Kept as plain data (no clock/IO) so the whole
 * decision is unit-testable without mocking timers.
 *
 * 日本語
 * MessageDisplay フック用の、メッセージ単位の蓄積状態。モデルから Content イベントが
 * 届くたびに {@link stepMessageDisplay} の呼び出しへ順に受け渡される。時計や I/O を持たない
 * 単純なデータにしてあるので、タイマーをモックせずに判定全体を単体テストできる。
 */
export interface MessageDisplayState {
  /** Cumulative text streamed so far (all Content chunks appended in order). （これまでにストリーミングされた累積テキスト。全 Content チャンクを順に連結したもの） */
  displayedText: string;
  /** Wall-clock time (ms) the last flush fired, or the state's creation time if none yet. （最後にフラッシュした実時刻（ミリ秒）。まだなら状態の作成時刻） */
  lastFlushMs: number;
  /** The `displayedText` value as of the last flush, to detect "nothing new to say". （最後のフラッシュ時点の `displayedText`。「新しい内容がない」ことの検出用） */
  lastFlushedText: string;
}

// 【補足】初期状態を作る。lastFlushMs を「今」にするので、最初のフラッシュは
// 作成からデバウンス間隔が経過した後になる。
export function createInitialMessageDisplayState(
  nowMs: number,
): MessageDisplayState {
  return { displayedText: '', lastFlushMs: nowMs, lastFlushedText: '' };
}

/** What a batch produced: the updated state, plus a flush payload if one is due. （1 バッチの結果: 更新後の状態と、フラッシュ時期なら送るペイロード） */
// 【補足】`flush?` は省略可能プロパティ。undefined ならこのバッチでは何も送らない。
export interface MessageDisplayStep {
  next: MessageDisplayState;
  flush?: { displayedText: string; isFinal: boolean };
}

/**
 * Decide what one streamed chunk does to the MessageDisplay accumulator,
 * PURELY (no IO, no real timer) — the seam this feature's unit tests drive.
 *
 * A flush fires when either:
 *   - `isFinal` is true (the caller is closing out this message — always
 *     flushes, even with an empty `chunk`, so the reply's tail is never
 *     dropped waiting on the debounce window), or
 *   - there is new text since the last flush AND at least `debounceMs` has
 *     elapsed since then.
 * Otherwise the chunk is folded into `displayedText` with no flush — the
 * caller fires nothing this batch.
 *
 * 日本語
 * ストリーミングされた 1 チャンクが MessageDisplay の蓄積器に与える影響を、純粋に
 * （I/O なし、実タイマーなし）決定する。この機能の単体テストが駆動する継ぎ目（seam）である。
 *
 * フラッシュが発生するのは次のいずれかのとき:
 *   - `isFinal` が true（呼び出し側がこのメッセージを締めくくろうとしている。`chunk` が空でも
 *     必ずフラッシュするので、デバウンス待ちのせいで応答の末尾が失われることはない）、または
 *   - 前回のフラッシュ以降に新しいテキストがあり、かつ前回から `debounceMs` 以上経過している。
 * それ以外の場合、チャンクは `displayedText` に取り込まれるだけでフラッシュしない —
 * 呼び出し側はこのバッチでは何も発火しない。
 * 【補足】呼び出し元は message-display-dispatcher.ts の MessageDisplayDispatcher.addChunk()。
 */
export function stepMessageDisplay(
  prev: MessageDisplayState,
  chunk: string,
  nowMs: number,
  debounceMs: number,
  isFinal: boolean,
): MessageDisplayStep {
  const displayedText = prev.displayedText + chunk;
  const hasNewText = displayedText !== prev.lastFlushedText;
  const dueByTime = nowMs - prev.lastFlushMs >= debounceMs;
  const shouldFlush = isFinal || (hasNewText && dueByTime);

  // 【補足】`{ ...prev, displayedText }` はスプレッド構文で prev をコピーし、displayedText
  // だけ上書きした新オブジェクトを作る（元の状態は変更しない＝イミュータブル更新）。
  if (!shouldFlush) {
    return { next: { ...prev, displayedText } };
  }

  return {
    next: {
      displayedText,
      lastFlushMs: nowMs,
      lastFlushedText: displayedText,
    },
    flush: { displayedText, isFinal },
  };
}
