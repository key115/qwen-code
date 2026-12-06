/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { normalizeDescription } from './suggestions.js';

// 【補足】このファイルの役割: 補完候補（suggestion）の説明文を 1 行表示用に整形する
// normalizeDescription()（./suggestions.ts）の単体テスト。
// 本体は ui/components/SuggestionsDisplay.tsx や ui/opentui/input-prompt.tsx で候補一覧の
// 説明文を描画する際に呼ばれる。改行やタブが混ざった説明文で一覧のレイアウトが崩れないことを保証する。

describe('normalizeDescription', () => {
  // 【補足】改行・タブ・連続空白をすべて半角スペース 1 個にまとめ、前後の空白を除去することを確認。
  it('collapses all whitespace runs into single spaces and trims', () => {
    expect(normalizeDescription('  a\n\nb\t c  ')).toBe('a b c');
  });
});
