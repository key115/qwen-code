/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import type { Part } from '@google/genai';
import { normalizePartList } from './normalize-part-list.js';

// 【補足】このファイルの役割: normalize-part-list.ts の normalizePartList() の単体テスト。
// @google/genai の PartListUnion は「文字列 / Part / (文字列|Part) の配列」のどれでも
// 受け付けるユニオン型（union type）で、扱う側は毎回形を判定する必要がある。
// normalizePartList() はそれを常に Part[] にそろえる変換関数で、
// midTurnUserMessage.ts や packages/cli/src/nonInteractiveCli.ts などから使われる。
// 各 it は入力の形（null/undefined、文字列、文字列配列、混在配列、単一 Part、空配列）ごとに
// 期待どおり Part[] へ変換されるかを確認している。

describe('normalizePartList', () => {
  it('should return empty array for null input', () => {
    expect(normalizePartList(null)).toEqual([]);
  });

  // 【補足】型上は null しか許さないが、実行時に undefined が来ても落ちないことを確認する。
  // `as unknown as null` は型チェックを回避するための二段キャスト（Java の強制キャストに近い）。
  it('should return empty array for undefined input', () => {
    expect(normalizePartList(undefined as unknown as null)).toEqual([]);
  });

  it('should convert string to Part array', () => {
    const result = normalizePartList('test string');
    expect(result).toEqual([{ text: 'test string' }]);
  });

  it('should convert array of strings to Part array', () => {
    const result = normalizePartList(['hello', 'world']);
    expect(result).toEqual([{ text: 'hello' }, { text: 'world' }]);
  });

  it('should convert array of mixed strings and Parts to Part array', () => {
    const part: Part = { text: 'existing' };
    const result = normalizePartList(['new', part]);
    expect(result).toEqual([{ text: 'new' }, part]);
  });

  it('should convert single Part object to array', () => {
    const part: Part = { text: 'single part' };
    const result = normalizePartList(part);
    expect(result).toEqual([part]);
  });

  it('should handle empty array', () => {
    expect(normalizePartList([])).toEqual([]);
  });
});
