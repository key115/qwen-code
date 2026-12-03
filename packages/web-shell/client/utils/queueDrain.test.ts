import { describe, expect, it } from 'vitest';
import { canDrainQueue, type QueueDrainGate } from './queueDrain';

// 【補足】このファイルの役割: utils/queueDrain.ts の canDrainQueue() のテスト。
// Web Shell ではモデル応答中にユーザーが送ったプロンプトをキューに貯めておき、
// 条件がそろったら 1 件ずつ取り出して送信する（drain＝排出）。canDrainQueue はその
// 「今送ってよいか」を判定する純粋関数で、App.tsx から呼ばれる。
// 条件を 1 つでも満たさないまま送ると、二重送信や承認待ち中の割り込みが起こるため、
// 各条件を個別に崩して false になることを網羅的に確認している。
// `type QueueDrainGate` は型だけの import（実行時には消える。Java の import と違い値と型を区別する）。

// A gate where every condition is satisfied — the next prompt should drain.
// すべての条件を満たしたゲート状態。この状態なら次のプロンプトを排出すべき。
// 【補足】各テストはこれをスプレッド構文（{ ...ready, x: y }）でコピーし、1 項目だけ上書きして使う。
const ready: QueueDrainGate = {
  draining: false,
  awaitingTurnStart: false,
  connected: true,
  streaming: false,
  interactionBlocked: false,
  pendingApproval: false,
  queueLength: 1,
};

describe('canDrainQueue', () => {
  it('drains when every condition is satisfied', () => {
    expect(canDrainQueue(ready)).toBe(true);
  });

  it('holds the queue when it is empty', () => {
    expect(canDrainQueue({ ...ready, queueLength: 0 })).toBe(false);
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
  // %s にラベルが入り、override で 1 条件だけ「送ってはいけない」値に変える。
  // `as const` は配列をリテラル型のタプルとして固定し、override の型推論を正確にするため。
  it.each([
    ['a drain is already in flight', { draining: true }],
    ['waiting for the prior turn to start', { awaitingTurnStart: true }],
    ['the connection is down', { connected: false }],
    ['a turn is streaming', { streaming: true }],
    ['interaction is blocked', { interactionBlocked: true }],
    ['a tool approval is pending', { pendingApproval: true }],
  ] as const)('holds the queue when %s', (_label, override) => {
    expect(canDrainQueue({ ...ready, ...override })).toBe(false);
  });
});
