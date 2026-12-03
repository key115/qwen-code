/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { applyOperations, parseEntries, renderEntries } from './wm.js';

// 【補足】このファイルの役割: ワーキングメモリ（WM: Working Memory）の操作ロジック（memory/wm.ts）のテスト。
// WM は通話中にモデルが omnibio ツールで追加・更新・削除する「ユーザーについての番号付きメモ」で、
// プロンプトに「0. …」「1. …」の形で表示される。applyOperations() はモデルが送ってきた
// operations（update / delete / add）を検証しながら適用する純粋関数（DB には触らない）。
// LLM の出力は型や値が不正なことがあるので、不正な操作だけを飛ばして残りを適用する寛容さが求められる。

describe('working memory', () => {
  // 【補足】適用順序の確認: update と delete はどちらも「元の番号」を基準に解釈し、その後で add する。
  // 例: ['A','B','C'] に「1 番を更新、0 番と 2 番を削除（0 は重複指定）、D を追加」→ ['new B', 'D']。
  // 削除で番号がずれてから更新すると別のメモを書き換えてしまうので、元の位置で判定する必要がある。
  // 入力配列は書き換えない（不変）こと、renderEntries() で番号付きテキストになることも確認する。
  it('applies update and all deletes against original positions, then adds', () => {
    const input = ['A', 'B', 'C'];
    const { entries, result } = applyOperations(input, {
      update: [{ index: 1, content: 'new B' }],
      delete: [0, 2, 0],
      add: ['D'],
    });
    expect(entries).toEqual(['new B', 'D']);
    expect(result).toMatchObject({
      updated: 1,
      deleted: 2,
      added: 1,
      succeeded: true,
      nAfter: 2,
    });
    expect(input).toEqual(['A', 'B', 'C']);
    expect(renderEntries(entries)).toBe('0. new B\n1. D');
  });

  // 【補足】不正な操作だけをスキップし、正しい操作は適用する（部分的成功）ことを確認する。
  // スキップされるもの: 真偽値・小数・負数の index、範囲外の削除（10）、文字列でない/空の追加、
  // 既存と重複する追加（更新後の 'new' と同じ）→ 合計 7 件。
  it('partially succeeds while rejecting bool, fractional, absent and invalid indices', () => {
    const { entries, result } = applyOperations(['A'], {
      update: [
        { index: true, content: 'bad' },
        { index: 0.5, content: 'bad' },
        { index: -1, content: 'bad' },
        { index: 0, content: 'new' },
      ],
      delete: [10],
      add: [false, '', 'new'],
    });
    expect(entries).toEqual(['new']);
    expect(result).toMatchObject({ succeeded: true, updated: 1, skipped: 7 });
  });

  // 【補足】件数上限（maxEntries: 2）があるとき、削除を先に行って空きを作ってから追加する。
  // 空きが足りない分の追加（'D'）は捨てられ、既存のメモを押し出して追加することはしない
  // （モデルが意図せず古い記憶を失わないように）。
  it('frees capacity before adds and never evicts an existing memory', () => {
    expect(
      applyOperations(
        ['A', 'B'],
        { delete: [0], add: ['C', 'D'] },
        { maxEntries: 2, maxEntryChars: 200 },
      ),
    ).toMatchObject({ entries: ['B', 'C'], result: { added: 1, skipped: 1 } });
  });

  // 【補足】入力の正規化と境界ケースの確認:
  // - 改行を含む内容は 1 行にまとめ、前後の空白を除く（' one\n two ' → 'one'。maxEntryChars=3 で切り詰め）
  // - 文字数の切り詰めは絵文字（サロゲートペア）を割らずに文字単位で行う
  // - 内容が変わらない更新は changed=false（無駄な DB 保存を避けるため）
  // - operations 自体が null なら malformed=true、壊れた JSON の parseEntries() は空配列を返す
  it('normalizes lines, truncates Unicode characters and detects no-ops', () => {
    const { entries } = applyOperations(
      [],
      { add: [' one\n two ', '🌻🌻🌻🌻'] },
      { maxEntries: 8, maxEntryChars: 3 },
    );
    expect(entries).toEqual(['one', '🌻🌻🌻']);
    expect(
      applyOperations(entries, { update: [{ index: 0, content: 'one' }] })
        .result.changed,
    ).toBe(false);
    expect(applyOperations(entries, null).result.malformed).toBe(true);
    expect(parseEntries('{')).toEqual([]);
  });
});
