import { describe, expect, it } from 'vitest';
import { decideEscapeIntent, type EscapeContext } from './escapeIntent';

// 【補足】このファイルの役割: utils/escapeIntent.ts の decideEscapeIntent() の単体テスト。
// App.tsx の Esc キー処理から呼ばれ、Esc 押下時に何をするかを状態から決める純粋関数。
// 誤操作防止のため「2 回押し」方式になっている:
//   1. 1 回目の Esc → 'arm'（予告状態にするだけ。action に次に何をするかを入れる）
//   2. 予告中にもう一度 Esc → 実行（'cancel' = 応答ストリーミングの中断、'clear' = 入力欄のクリア）
// 優先順位は blocked（ダイアログ等で操作不可）> streaming（応答生成中）> hasInput（入力欄に文字あり）。
// 戻り値は `{ kind: ... }` 形式の判別可能ユニオン（discriminated union）で、Java の sealed interface に近い。

// 【補足】全フラグが偽の基準状態。各テストはスプレッド構文 `{ ...base, x: true }` で一部だけ上書きする。
const base: EscapeContext = {
  blocked: false,
  streaming: false,
  hasInput: false,
  armed: null,
};

describe('decideEscapeIntent', () => {
  it('ignores Escape while blocked, even with a stream or input', () => {
    expect(decideEscapeIntent({ ...base, blocked: true })).toEqual({
      kind: 'ignore',
    });
    expect(
      decideEscapeIntent({
        ...base,
        blocked: true,
        streaming: true,
        hasInput: true,
        armed: 'cancel',
      }),
    ).toEqual({ kind: 'ignore' });
  });

  it('arms cancel on the first Esc while streaming', () => {
    expect(decideEscapeIntent({ ...base, streaming: true })).toEqual({
      kind: 'arm',
      action: 'cancel',
    });
  });

  it('confirms cancel on the second Esc while streaming', () => {
    expect(
      decideEscapeIntent({ ...base, streaming: true, armed: 'cancel' }),
    ).toEqual({ kind: 'cancel' });
  });

  // 【補足】予告中の action と現在の状態が食い違う場合（古い予告）は、実行せず現在の状態で予告し直す。
  // 例: 入力クリアを予告した後に応答生成が始まったら、2 回目の Esc は「キャンセルの予告」になる。
  it('re-arms cancel (not clear) when a clear-armed press lands while streaming', () => {
    expect(
      decideEscapeIntent({ ...base, streaming: true, armed: 'clear' }),
    ).toEqual({ kind: 'arm', action: 'cancel' });
  });

  it('prioritises streaming over composer text', () => {
    expect(
      decideEscapeIntent({ ...base, streaming: true, hasInput: true }),
    ).toEqual({ kind: 'arm', action: 'cancel' });
  });

  it('arms clear on the first Esc with text and no stream', () => {
    expect(decideEscapeIntent({ ...base, hasInput: true })).toEqual({
      kind: 'arm',
      action: 'clear',
    });
  });

  it('confirms clear on the second Esc with text', () => {
    expect(
      decideEscapeIntent({ ...base, hasInput: true, armed: 'clear' }),
    ).toEqual({ kind: 'clear' });
  });

  it('re-arms clear when a stale cancel-armed press lands with text', () => {
    expect(
      decideEscapeIntent({ ...base, hasInput: true, armed: 'cancel' }),
    ).toEqual({ kind: 'arm', action: 'clear' });
  });

  it('ignores Escape with no stream and no text', () => {
    expect(decideEscapeIntent(base)).toEqual({ kind: 'ignore' });
    expect(decideEscapeIntent({ ...base, armed: 'clear' })).toEqual({
      kind: 'ignore',
    });
  });
});
