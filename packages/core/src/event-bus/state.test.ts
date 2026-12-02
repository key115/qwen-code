/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { createRunStateStore, currentRound } from './state.js';

// 【補足】このファイルの役割: イベント駆動エージェントループの実行状態ストア
// （packages/core/src/event-bus/state.ts の createRunStateStore）と、
// 遅延イベントを判定する currentRound() の単体テスト。
// ストアは packages/core/src/event-bus/runtime.ts の createLoopEventRuntime() で生成され、
// Conversation/Llm/Tool の各ハンドラーが runId をキーに状態を共有する。
// currentRound() は各ハンドラーが「打ち切られた古いラウンドのイベント」を捨てるために使う。

// 【補足】createRunStateStore: runId → 状態 の Map を包んだ単純なストアの基本動作を検証する。
describe('createRunStateStore', () => {
  // 【補足】create したオブジェクトがそのまま（同一参照で）get でき、delete 後は消えることを確認する。
  // toBe は Java の == 相当の参照比較（toEqual は equals 相当の構造比較）。
  it('creates, reads and deletes a run', () => {
    const store = createRunStateStore();
    const state = store.create({ runId: 'r1', promptId: 'p' });
    expect(store.get('r1')).toBe(state);
    store.delete('r1');
    expect(store.get('r1')).toBeUndefined();
  });

  // 【補足】同じ runId の二重登録は例外になる。並行実行の状態が上書きされる事故を防ぐための制約。
  it('rejects a second create for the same runId', () => {
    const store = createRunStateStore();
    store.create({ runId: 'r1', promptId: 'p' });
    expect(() => store.create({ runId: 'r1', promptId: 'p' })).toThrow(
      /already exists/,
    );
  });

  // 【補足】ある実行を削除しても別の実行の状態には影響しないこと（runId ごとに独立）を確認する。
  // `?.` はオプショナルチェーン（undefined なら例外にせず undefined を返す）。
  it('keeps runs independent', () => {
    const store = createRunStateStore();
    store.create({ runId: 'r1', promptId: 'p1' });
    store.create({ runId: 'r2', promptId: 'p2' });
    store.delete('r1');
    expect(store.get('r1')).toBeUndefined();
    expect(store.get('r2')?.promptId).toBe('p2');
  });
});

// 【補足】currentRound: イベントのラウンド番号が状態の現在ラウンドと一致するときだけ
// その番号を返し、それ以外は undefined（=このイベントは捨てるべき）を返すことを検証する。
describe('currentRound', () => {
  it('returns the round when it matches the state', () => {
    expect(currentRound({ runId: 'r1', promptId: 'p', round: 2 }, 2)).toBe(2);
  });

  // 【補足】状態はラウンド 2 に進んでいるのにラウンド 1 のイベントが遅れて届いたケース。
  // 古いラウンドの結果で現在の処理を乱さないよう undefined を返す。
  it('drops a late event from an abandoned round', () => {
    expect(
      currentRound({ runId: 'r1', promptId: 'p', round: 2 }, 1),
    ).toBeUndefined();
  });

  // 【補足】状態が無い（実行が既に削除済み）、状態側にラウンド未設定、イベント側にラウンド無し、
  // のいずれでも undefined になることを確認する。
  it('drops when the state or round is missing', () => {
    expect(currentRound(undefined, 1)).toBeUndefined();
    expect(currentRound({ runId: 'r1', promptId: 'p' }, 1)).toBeUndefined();
    expect(
      currentRound({ runId: 'r1', promptId: 'p', round: 1 }, undefined),
    ).toBeUndefined();
  });

  // 【補足】ラウンド 0 は falsy だが有効な最初のラウンド。`!round` 判定で誤って捨てない
  // （実装が `=== undefined` で判定している）ことを保証する回帰テスト。
  it('matches round 0 rather than treating it as absent', () => {
    expect(currentRound({ runId: 'r1', promptId: 'p', round: 0 }, 0)).toBe(0);
  });
});
