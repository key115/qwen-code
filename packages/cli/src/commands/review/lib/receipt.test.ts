/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: receipt.ts（submit が書く「受領記録」JSON の読み取りパーサー）の単体テスト。
// 受領記録は commands/review/submit.ts が書き、commands/review/cleanup.ts が「正規の投稿経路で書かれたか」の監査に読む。
// 検証の柱は 3 つ: ① 現行形式・旧形式（reviewId 単数）の両方を読めること、② 数値以外の要素を捨てること、
// ③ 不正な JSON や想定外の型でも例外を投げず空配列を返すこと（cleanup の監査処理を止めないため）。

import { describe, it, expect } from 'vitest';
import { parseReceiptCommentIds, parseReceiptIds } from './receipt.js';

// 【補足】GitHub 用の軸: レビュー ID の配列（reviewIds）を読む。
describe('parseReceiptIds', () => {
  it('reads the current reviewIds array', () => {
    expect(parseReceiptIds(JSON.stringify({ reviewIds: [1, 2, 3] }))).toEqual([
      1, 2, 3,
    ]);
  });

  // 【補足】旧形式の単数フィールド reviewId を 1 要素の配列として読み替える（後方互換）ことを確認。
  it('migrates a legacy single reviewId', () => {
    expect(parseReceiptIds(JSON.stringify({ reviewId: 7 }))).toEqual([7]);
  });

  // 【補足】新旧両方があれば新形式 reviewIds を優先することを確認。
  it('prefers reviewIds over a legacy reviewId when both are present', () => {
    expect(
      parseReceiptIds(JSON.stringify({ reviewIds: [1], reviewId: 9 })),
    ).toEqual([1]);
  });

  it('drops non-numeric entries rather than trusting them', () => {
    expect(
      parseReceiptIds(JSON.stringify({ reviewIds: [1, 'x', null, 2] })),
    ).toEqual([1, 2]);
  });

  it('returns [] for malformed JSON, a missing field, or a wrong-typed field', () => {
    expect(parseReceiptIds('not json {')).toEqual([]);
    expect(parseReceiptIds(JSON.stringify({}))).toEqual([]);
    expect(parseReceiptIds(JSON.stringify({ reviewId: 'nope' }))).toEqual([]);
    expect(parseReceiptIds(JSON.stringify({ reviewIds: 'nope' }))).toEqual([]);
  });

  it('does not throw on valid JSON that is not an object (null, number, array, string)', () => {
    // `JSON.parse('null')` succeeds; dereferencing it would break the
    // never-throws contract.
    // `JSON.parse('null')` は成功する。
    // その結果のプロパティをそのまま読むと、例外を投げないという契約が崩れる。
    expect(parseReceiptIds('null')).toEqual([]);
    expect(parseReceiptIds('42')).toEqual([]);
    expect(parseReceiptIds('"x"')).toEqual([]);
    expect(parseReceiptIds('[1,2]')).toEqual([]);
  });
});

// 【補足】Aone 用の軸: コメント ID の配列（commentIds）を読む。
describe('parseReceiptCommentIds', () => {
  it('reads the commentIds array', () => {
    expect(
      parseReceiptCommentIds(JSON.stringify({ commentIds: [1, 2, 3] })),
    ).toEqual([1, 2, 3]);
  });

  // 【補足】レビュー ID とコメント ID の軸が混ざらない（互いのフィールドを読まない）ことを双方向で確認。
  it('reads nothing from the review-id axis — the two axes never blur', () => {
    expect(
      parseReceiptCommentIds(JSON.stringify({ reviewIds: [1, 2, 3] })),
    ).toEqual([]);
    expect(parseReceiptIds(JSON.stringify({ commentIds: [1, 2, 3] }))).toEqual(
      [],
    );
  });

  it('drops non-numeric entries rather than trusting them', () => {
    expect(
      parseReceiptCommentIds(JSON.stringify({ commentIds: [1, 'x', null, 2] })),
    ).toEqual([1, 2]);
  });

  it('returns [] for malformed JSON, a missing field, or a wrong-typed field', () => {
    expect(parseReceiptCommentIds('not json {')).toEqual([]);
    expect(parseReceiptCommentIds(JSON.stringify({}))).toEqual([]);
    expect(
      parseReceiptCommentIds(JSON.stringify({ commentIds: 'nope' })),
    ).toEqual([]);
  });

  it('does not throw on valid JSON that is not an object (null, number, array, string)', () => {
    expect(parseReceiptCommentIds('null')).toEqual([]);
    expect(parseReceiptCommentIds('42')).toEqual([]);
    expect(parseReceiptCommentIds('"x"')).toEqual([]);
    expect(parseReceiptCommentIds('[1,2]')).toEqual([]);
  });
});
