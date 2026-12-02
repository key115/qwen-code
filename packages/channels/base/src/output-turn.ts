// 【補足】このファイルの役割: 1 回の実行（run / ターン）の中で、エージェントの出力セグメントが閉じるたびに
// 「チャットへ何を送るか（スキップ / 失敗表示 / キャンセル / 仮表示 / 確定送信）」を出力モードに従って決める
// 小さな状態機械（state machine）を提供する。実際の送信処理は持たず、判断結果（ChannelOutputDecision）だけを返す。
// 主な利用箇所: packages/channels/dingtalk/src/interaction-presenter.ts が run ごとに new ChannelOutputTurn(outputMode)
// を作り、closeOutput() で close()、実行終了時に finish() を呼ぶ。出力モードの定義は output-mode.ts。
import { DEFAULT_CHANNEL_OUTPUT_MODE } from './output-mode.js';
import type {
  ChannelOutputMode,
  ChannelOutputSegmentEndReason,
} from './types.js';

// 【補足】close() の判断結果を表す判別共用体（discriminated union）。kind の値で分岐でき、
// TypeScript は kind を確認した後のブロックで text / rotate などのプロパティの存在を型として保証する
// （Java の sealed interface + record をパターンマッチするイメージ）。
//   - skip: 何も送らない
//   - failed / cancelled: 失敗・キャンセルとして扱う
//   - preview: 仮表示（後でより新しい出力に置き換わる可能性がある）
//   - complete: 確定送信。rotate=true なら次の出力は新しいメッセージ/カードとして送る（現在のカードを閉じる）
export type ChannelOutputDecision =
  | { kind: 'skip' }
  | { kind: 'failed' }
  | { kind: 'cancelled' }
  | { kind: 'preview'; text: string }
  | { kind: 'complete'; text: string; rotate: boolean };

/** Selects output within the completion boundary owned by the runtime. （ランタイムが管理する完了境界の範囲内で、送信すべき出力を選択する） */
// 【補足】状態は 2 つだけ:
//   - lastOutput: 仮表示（preview）として保留中の最新出力。per_turn / per_task では「最後の返信」を確定送信するため、
//     応答の区切り（response_boundary）ごとに上書きして保持し、ターン完了時に確定させる。
//   - finished: finish() 後は true になり、以後の close() はすべて skip になる（終了後に遅れて届いた出力を無視する）。
export class ChannelOutputTurn {
  private lastOutput?: string;
  private finished = false;

  constructor(
    private readonly mode: ChannelOutputMode = DEFAULT_CHANNEL_OUTPUT_MODE,
  ) {}

  // 【補足】「最後の出力だけを確定送信する」モードかどうか。per_response 以外が該当する。
  private get latestOnly(): boolean {
    return this.mode === 'per_turn' || this.mode === 'per_task';
  }

  // 【補足】ストリーミング途中の出力を仮表示してよいか。終了済みでなく、空白以外の文字があるときだけ true。
  shouldPreview(text: string): boolean {
    return !this.finished && text.trim() !== '';
  }

  // 【補足】出力セグメントが閉じたときに呼ばれ、送信内容を決める。reason は閉じた理由
  // （response_boundary=応答の区切り / input_requested=ユーザー入力待ち / completed=完了 / failed / cancelled）。
  // 判断の流れ:
  //   1. 終了済みなら skip。
  //   2. failed / cancelled なら保留中の出力を破棄してそのまま返す。
  //   3. 本文が空のとき: 応答の区切り、または per_response なら skip。それ以外（入力待ち・完了）では
  //      保留中の lastOutput を代わりに使う（直前の仮表示を確定させるため）。それも空なら skip。
  //   4. 応答の区切りで、かつ per_response 以外なら、まだ確定せず lastOutput に保存して preview を返す。
  //   5. それ以外は complete。完了（completed）以外の理由で確定したなら rotate=true（以降の出力は別メッセージ）。
  close(
    text: string,
    reason: ChannelOutputSegmentEndReason,
  ): ChannelOutputDecision {
    if (this.finished) return { kind: 'skip' };
    if (reason === 'failed' || reason === 'cancelled') {
      this.lastOutput = undefined;
      return { kind: reason };
    }
    if (!text.trim()) {
      if (reason === 'response_boundary' || !this.latestOnly) {
        return { kind: 'skip' };
      }
      text = this.lastOutput ?? '';
      if (!text.trim()) return { kind: 'skip' };
    }
    if (reason === 'response_boundary' && this.mode !== 'per_response') {
      this.lastOutput = text;
      return {
        kind: 'preview',
        text,
      };
    }
    this.lastOutput = undefined;
    return { kind: 'complete', text, rotate: reason !== 'completed' };
  }

  // 【補足】実行（run）の終了時に一度だけ呼ばれる。正常完了なら、まだ確定していない保留中の出力を返して
  // 呼び出し側に最終送信させる。失敗・キャンセル時は undefined。以後この ChannelOutputTurn は close() で skip を返す。
  finish(terminal: 'completed' | 'failed' | 'cancelled'): string | undefined {
    const output = terminal === 'completed' ? this.lastOutput : undefined;
    this.lastOutput = undefined;
    this.finished = true;
    return output;
  }
}
