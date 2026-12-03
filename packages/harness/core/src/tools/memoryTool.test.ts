/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: memoryTool.ts にある「コンテキストファイル名（AGENTS.md など）」の
// 正規化ヘルパー 2 つを検証するユニットテスト。
// - normalizeContextFilenames(): 設定値（文字列 / 配列 / 未設定）を「探すファイル名の配列」に揃える。
//   config/config.ts の Config コンストラクタから呼ばれ、セッションごとのファイル名リストになる。
// - deriveLocalContextFilenames(): AGENTS.md → AGENTS.local.md のような個人用（git 管理外を想定）
//   ファイル名を導出する。utils/memoryDiscovery.ts でメモリファイル探索に使われる。
// どちらも副作用のない純粋関数なので、モックは使わず入出力だけを確認している。

import { describe, it, expect } from 'vitest';
import {
  DEFAULT_CONTEXT_FILENAME,
  deriveLocalContextFilenames,
  normalizeContextFilenames,
} from './memoryTool.js';

describe('normalizeContextFilenames', () => {
  it('wraps a single configured name', () => {
    expect(normalizeContextFilenames('CUSTOM_CONTEXT.md')).toEqual([
      'CUSTOM_CONTEXT.md',
    ]);
  });

  it('trims surrounding whitespace', () => {
    expect(normalizeContextFilenames('  CUSTOM_CONTEXT.md  ')).toEqual([
      'CUSTOM_CONTEXT.md',
    ]);
  });

  it('keeps every name of an array, in order', () => {
    expect(
      normalizeContextFilenames(['CUSTOM_CONTEXT.md', 'ANOTHER_CONTEXT.md']),
    ).toEqual(['CUSTOM_CONTEXT.md', 'ANOTHER_CONTEXT.md']);
  });

  // 【補足】it.each は JUnit の @ParameterizedTest に相当し、配列の各値で同じテストを繰り返す。
  // テスト名の %# はケース番号に置き換わる。未設定・空文字・空白のみ・空配列のいずれも
  // 「何も設定されていない」とみなし、既定の AGENTS.md に戻ることを確認する
  // （戻らないと探すファイルが 0 件になり、プロジェクトの指示ファイルが読まれなくなる）。
  it.each([undefined, '', '   ', []])(
    'falls back to the default for a blank setting: %#',
    (value) => {
      expect(normalizeContextFilenames(value)).toEqual([
        DEFAULT_CONTEXT_FILENAME,
      ]);
    },
  );
});

describe('deriveLocalContextFilenames', () => {
  it('derives the .local.md variant of a name', () => {
    expect(deriveLocalContextFilenames(['AGENTS.md'])).toEqual([
      'AGENTS.local.md',
    ]);
  });

  // 【補足】拡張子は .md 固定ではなく元の拡張子（.markdown など）を保つことも確認している。
  it('derives one variant per configured name, preserving order', () => {
    expect(
      deriveLocalContextFilenames(['PRIMARY.md', 'SECONDARY.markdown']),
    ).toEqual(['PRIMARY.local.md', 'SECONDARY.local.markdown']);
  });

  it('derives nothing from an empty list', () => {
    expect(deriveLocalContextFilenames([])).toEqual([]);
  });
});
