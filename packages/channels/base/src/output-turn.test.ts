// 【補足】このファイルの役割: ./output-turn.ts の ChannelOutputTurn（1 ターン内で出力セグメントが閉じるたびに
// 「何をチャットへ送るか」を出力モードに従って決める小さな状態機械）の単体テスト。
// packages/channels/dingtalk/src/interaction-presenter.ts が run ごとに生成し、close(text, reason) と finish() を呼ぶ。
// close() の戻り値は skip（送らない）/ preview（仮表示）/ complete（確定送信。rotate=true なら次は別メッセージ）/
// failed / cancelled。reason は response_boundary（応答の区切り）/ input_requested（入力待ち）/ completed / failed / cancelled。
import { describe, expect, it } from 'vitest';
import { ChannelOutputTurn } from './output-turn.js';

describe('ChannelOutputTurn', () => {
  // 【補足】per_task / per_turn では、応答の区切りごとの出力は preview として保留・上書きされ、空白だけの出力は無視され、
  // 完了時に本文が空なら「最後の空でない出力」が確定送信されることを検証。確定済みなので finish() は何も返さない。
  it.each(['per_task', 'per_turn'] as const)(
    'selects the last non-empty output in %s',
    (mode) => {
      const turn = new ChannelOutputTurn(mode);
      expect(turn.close('first', 'response_boundary')).toEqual({
        kind: 'preview',
        text: 'first',
      });
      turn.close('last', 'response_boundary');
      expect(turn.shouldPreview(' \n')).toBe(false);
      expect(turn.close(' \n', 'response_boundary')).toEqual({ kind: 'skip' });
      expect(turn.close(' \n', 'completed')).toEqual({
        kind: 'complete',
        text: 'last',
        rotate: false,
      });
      expect(turn.finish('completed')).toBeUndefined();
    },
  );

  // 【補足】完了時に本文があれば、保留中の preview ではなくその最終出力を確定送信することを検証。
  it('uses explicit final output instead of the remembered preview', () => {
    const turn = new ChannelOutputTurn('per_turn');
    turn.close('process', 'response_boundary');
    expect(turn.close('final', 'completed')).toEqual({
      kind: 'complete',
      text: 'final',
      rotate: false,
    });
    expect(turn.finish('completed')).toBeUndefined();
  });

  // 【補足】完了セグメントが来ないまま run が終わった場合、finish('completed') が保留中の最新出力を返して
  // 呼び出し側に最終送信させること、2 回目以降の finish や終了後の close / shouldPreview は何もしないことを検証。
  it('recovers the latest result when no final segment is emitted', () => {
    const turn = new ChannelOutputTurn('per_turn');
    turn.close('first', 'response_boundary');
    turn.close('last', 'response_boundary');
    expect(turn.finish('completed')).toBe('last');
    expect(turn.finish('completed')).toBeUndefined();
    expect(turn.close('late', 'completed')).toEqual({ kind: 'skip' });
    expect(turn.shouldPreview('late')).toBe(false);
  });

  // 【補足】失敗・キャンセル時は保留中の出力を破棄して送らないことを、close で通知された場合と
  // finish だけが呼ばれた場合の両方で検証（途中経過を最終結果と誤認させないため）。
  it.each(['failed', 'cancelled'] as const)(
    'discards withheld output on %s',
    (reason) => {
      const turn = new ChannelOutputTurn('per_turn');
      turn.close('process', 'response_boundary');
      expect(turn.close('', reason)).toEqual({ kind: reason });
      expect(turn.finish(reason)).toBeUndefined();
      const withoutSegment = new ChannelOutputTurn('per_turn');
      withoutSegment.close('process', 'response_boundary');
      expect(withoutSegment.finish(reason)).toBeUndefined();
    },
  );

  // 【補足】per_response では空でない応答をその都度確定送信し（途中は rotate=true で次を別メッセージに、完了時は false）、
  // 空の末尾セグメントは skip することを検証。
  it('completes every non-empty process response and skips an empty tail', () => {
    const turn = new ChannelOutputTurn('per_response');
    expect(turn.close('first', 'response_boundary')).toEqual({
      kind: 'complete',
      text: 'first',
      rotate: true,
    });
    expect(turn.close('last', 'completed')).toEqual({
      kind: 'complete',
      text: 'last',
      rotate: false,
    });
    expect(turn.close(' \n', 'completed')).toEqual({ kind: 'skip' });
    expect(turn.finish('completed')).toBeUndefined();
  });

  // 【補足】どのモードでも、ユーザー入力待ち（input_requested）になった時点の出力（質問文）は即座に確定送信し、
  // rotate=true で以降の出力を別メッセージにすることを検証（ユーザーが質問を見られないまま待たされないため）。
  it.each(['per_task', 'per_turn', 'per_response'] as const)(
    'completes the input boundary with mode %s',
    (mode) => {
      const turn = new ChannelOutputTurn(mode);
      turn.close('previous', 'response_boundary');
      expect(turn.close('question', 'input_requested')).toEqual({
        kind: 'complete',
        text: 'question',
        rotate: true,
      });
      expect(turn.finish('completed')).toBeUndefined();
    },
  );

  // 【補足】モード省略時は既定の per_turn と同じ挙動になることを検証。
  it('uses per-turn grouping when the mode is omitted', () => {
    const turn = new ChannelOutputTurn();
    expect(turn.shouldPreview(' ')).toBe(false);
    expect(turn.close('process', 'response_boundary')).toEqual({
      kind: 'preview',
      text: 'process',
    });
    expect(turn.close(' ', 'completed')).toEqual({
      kind: 'complete',
      text: 'process',
      rotate: false,
    });
    expect(new ChannelOutputTurn().close(' ', 'completed')).toEqual({
      kind: 'skip',
    });
    expect(turn.finish('completed')).toBeUndefined();
  });

  // 【補足】空の入力待ちセグメントは、保留中の出力を空で上書きしないことを検証。per_task / per_turn では保留中の
  // 'Analysis' がその時点で確定送信され、per_response（保留しないモード）では skip になる。2 回目以降は何も残らず skip。
  it.each(['per_task', 'per_turn', 'per_response'] as const)(
    'does not replace retained output with an empty input boundary in %s',
    (mode) => {
      const turn = new ChannelOutputTurn(mode);
      expect(turn.close(' \n', 'input_requested')).toEqual({ kind: 'skip' });
      turn.close('Analysis', 'response_boundary');
      expect(turn.close(' \n', 'input_requested')).toEqual(
        mode === 'per_response'
          ? { kind: 'skip' }
          : { kind: 'complete', text: 'Analysis', rotate: true },
      );
      expect(turn.close(' \n', 'input_requested')).toEqual({ kind: 'skip' });
      expect(turn.finish('completed')).toBeUndefined();
    },
  );

  // 【補足】インスタンスごとに状態が独立しており、あるターンの保留出力が別のターンに漏れないことを検証。
  it('does not share state between turns', () => {
    const first = new ChannelOutputTurn('per_turn');
    const second = new ChannelOutputTurn('per_turn');
    first.close('first turn', 'response_boundary');
    expect(second.close('', 'completed')).toEqual({ kind: 'skip' });
    expect(first.finish('completed')).toBe('first turn');
    expect(second.finish('completed')).toBeUndefined();
  });
});
