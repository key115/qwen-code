// Pure gate for the queued-prompt auto-drain, extracted from App's drain effect
// so the "may I drain the next prompt right now?" conditions are a named,
// tested contract. This covers the boolean gate only — the effect still owns
// the timing (arming the turn-start gate, the setTimeout submit). The race that
// gate guards against is inherently effect-level and is verified separately.
//
// 日本語
// キューに積まれたプロンプトを自動で順に送信（auto-drain）するかの判定だけを切り出した純粋関数。
// App の drain 用 effect から抜き出し、「今すぐ次のプロンプトを送ってよいか？」の条件を
// 名前付きでテスト可能な契約にしている。ここが扱うのは真偽判定だけで、タイミング制御
// （ターン開始待ちゲートのセット、setTimeout による送信）は引き続き effect 側が持つ。
// そのゲートが防いでいる競合（race）は本質的に effect レベルの問題なので、別途検証している。
//
// 【注意: 実装との差異】「App の drain effect から抽出した」とあるが、現時点で canDrainQueue を
// import しているのは utils/queueDrain.test.ts だけで、App.tsx 等の本番コードからは呼ばれていない。
// 【補足】キュー（queue）: ターン実行中にユーザーが追加で入力したプロンプトを溜めておく仕組み。

// 【補足】判定に必要な状態をまとめた入力オブジェクト。
export interface QueueDrainGate {
  /** A drain is already in flight this tick. （このティックですでに送信処理中） */
  draining: boolean;
  /** Waiting for the previously drained prompt's turn to start. （直前に送ったプロンプトのターン開始を待っている） */
  awaitingTurnStart: boolean;
  /** The daemon connection is live. （デーモンとの接続が生きている） */
  connected: boolean;
  /** A turn is in flight (streamingState !== 'idle'). （ターン実行中＝応答ストリーミング中） */
  streaming: boolean;
  /** Some interaction (dialog, catch-up) is blocking input. （ダイアログや追いつき処理などが入力をブロックしている） */
  interactionBlocked: boolean;
  /** A tool approval is pending. （ツール実行の承認待ちがある） */
  pendingApproval: boolean;
  /** Number of prompts currently queued. （現在キューにあるプロンプト数） */
  queueLength: number;
}

/**
 * Whether the next queued prompt may be auto-drained into a new turn right now.
 * Every condition must hold; any one being unmet holds the queue.
 *
 * 日本語
 * キューの次のプロンプトを、今すぐ新しいターンとして自動送信してよいかを返す。
 * すべての条件が満たされる必要があり、1 つでも満たされなければキューは待機する。
 */
export function canDrainQueue(gate: QueueDrainGate): boolean {
  return (
    !gate.draining &&
    !gate.awaitingTurnStart &&
    gate.connected &&
    !gate.streaming &&
    !gate.interactionBlocked &&
    !gate.pendingApproval &&
    gate.queueLength > 0
  );
}
