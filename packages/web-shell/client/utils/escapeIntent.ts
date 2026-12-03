// Pure decision logic for the composer's two-press Escape behaviour, extracted
// from App's keydown listener so the priority + confirm rules can be tested
// without mounting the whole app. The listener owns the side effects (timers,
// cancel/clear handlers); this module only decides what a press means.
//
// 日本語
// 入力欄（composer）の「Escape 2 回押し」動作の判定ロジックだけを切り出した純粋関数。
// App の keydown リスナーから抜き出したので、優先順位と確認ルールをアプリ全体を
// マウントせずにテストできる。副作用（タイマー、キャンセル/クリア処理）はリスナー側が持ち、
// このモジュールは「その押下が何を意味するか」だけを決める。
// 【補足】呼び出し元: App.tsx の keydown ハンドラ。誤操作で応答を止めたり入力を消したりしないよう、
// 1 回目は「もう一度押すと○○します」の案内（arm）だけを出し、2 回目で実行する。

export type EscArmedAction = 'cancel' | 'clear';

export interface EscapeContext {
  /** A pending approval or blocking dialog swallows Escape entirely. （承認待ちやブロッキングなダイアログがあると Escape は完全に無視される） */
  blocked: boolean;
  /** A turn is in flight (streaming, or the daemon reports an active prompt). （ターン実行中＝ストリーミング中、またはデーモンが実行中プロンプトありと報告） */
  streaming: boolean;
  /** The composer currently has text that could be cleared. （入力欄にクリアできるテキストがある） */
  hasInput: boolean;
  /** Which action the previous Escape armed, or null when idle. （直前の Escape で予約された動作。何もなければ null） */
  armed: EscArmedAction | null;
}

// 【補足】判定結果。kind で種類を区別する「判別可能なユニオン型（discriminated union）」で、
// Java の sealed interface + record の組み合わせに近い。
export type EscapeIntent =
  | { kind: 'cancel' } // confirmed second press: stop the stream （2 回目の確定押下: ストリームを止める）
  | { kind: 'clear' } // confirmed second press: clear the composer （2 回目の確定押下: 入力欄を消す）
  | { kind: 'arm'; action: EscArmedAction } // first press: show the affordance （1 回目: 案内を表示）
  | { kind: 'ignore' }; // nothing to act on （何もしない）

/**
 * Decide what an Escape press means. Streaming takes priority over clearing
 * text (stopping a live turn is what the user most wants), and each action is a
 * two-press confirm: the first press arms, a matching second press confirms. A
 * press armed for the wrong action (e.g. clear-armed while now streaming)
 * re-arms the action that currently applies rather than confirming.
 *
 * 日本語
 * Escape の押下が何を意味するかを決める。ストリーミング中の停止は入力テキストのクリアより
 * 優先する（実行中のターンを止めることがユーザーの一番の望みであるため）。どちらの動作も
 * 2 回押しの確認方式で、1 回目で予約（arm）し、同じ動作に対する 2 回目で確定する。
 * 別の動作で予約されていた場合（例: clear を予約した後にストリーミングが始まった）は、
 * 確定せずに現在該当する動作で予約し直す。
 */
export function decideEscapeIntent(ctx: EscapeContext): EscapeIntent {
  if (ctx.blocked) return { kind: 'ignore' };
  if (ctx.streaming) {
    return ctx.armed === 'cancel'
      ? { kind: 'cancel' }
      : { kind: 'arm', action: 'cancel' };
  }
  if (ctx.hasInput) {
    return ctx.armed === 'clear'
      ? { kind: 'clear' }
      : { kind: 'arm', action: 'clear' };
  }
  return { kind: 'ignore' };
}
