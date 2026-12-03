/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { detectOmissionPlaceholders } from './omissionPlaceholderDetector.js';

// 【補足】このファイルの役割: detectOmissionPlaceholders() のユニットテスト。
// LLM がファイルを書き換えるとき、本来のコードを書かずに「(rest of methods ...)」のような
// 省略記号だけを出力してしまうことがある。そのまま保存すると既存コードが消えるため、
// こうした「省略プレースホルダー」の行を検出する関数が用意されている。
// 検出結果は小文字化・空白正規化された文言（括弧や // は除く）の配列で返る。
// 誤検出すると正常な書き込みまで拒否してしまうため、「検出すべきもの」と
// 「検出してはいけないもの（文字列中・行末コメント・ただの ...）」の両方を確認している。
// 【補足】現時点でこのリポジトリ内に本番コードからの呼び出し元は見当たらない（grep 調べ）。

describe('detectOmissionPlaceholders', () => {
  it('detects standalone placeholder lines', () => {
    expect(detectOmissionPlaceholders('(rest of methods ...)')).toEqual([
      'rest of methods ...',
    ]);
    expect(detectOmissionPlaceholders('(rest of code ...)')).toEqual([
      'rest of code ...',
    ]);
    expect(detectOmissionPlaceholders('(unchanged code ...)')).toEqual([
      'unchanged code ...',
    ]);
    expect(detectOmissionPlaceholders('// rest of methods ...')).toEqual([
      'rest of methods ...',
    ]);
  });

  it('detects case-insensitive placeholders', () => {
    expect(detectOmissionPlaceholders('(Rest Of Methods ...)')).toEqual([
      'rest of methods ...',
    ]);
  });

  it('detects multiple placeholder lines in one input', () => {
    const text = `class Example {
  run() {}
  (rest of methods ...)
  (unchanged code ...)
}`;
    expect(detectOmissionPlaceholders(text)).toEqual([
      'rest of methods ...',
      'unchanged code ...',
    ]);
  });

  // 【補足】以下は誤検出しないことの確認。プレースホルダーは「行全体がそれだけ」の場合に限り検出する。
  it('does not detect placeholders embedded in normal code', () => {
    expect(
      detectOmissionPlaceholders(
        'const note = "(rest of methods ...)";\nconsole.log(note);',
      ),
    ).toEqual([]);
  });

  it('does not detect omission phrase when inline in a comment', () => {
    expect(
      detectOmissionPlaceholders('return value; // rest of methods ...'),
    ).toEqual([]);
  });

  it('does not detect unrelated ellipsis text', () => {
    expect(detectOmissionPlaceholders('const message = "loading...";')).toEqual(
      [],
    );
  });
});
