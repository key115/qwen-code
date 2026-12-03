/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, test } from 'vitest';

describe('outer suite', () => {
  describe('nested suite', () => {
    test('adds correctly', () => {
      expect(1 + 1).toBe(2);
    });
    test('preserves the failing assertion', () => {
      expect(1 + 1).toBe(3);
    });
  });
  test('passes outside the inner suite', () => {
    expect(true).toBe(true);
  });
});

// 【補足】このファイルの役割: 入れ子の describe（outer suite > nested suite）の中に成功 1 件・失敗 1 件、外側に成功 1 件を置く。
// 同じディレクトリの second.fixture.ts と合わせて「2 ファイル・4 アサーション（成功 3、失敗 1）」の
// レポートになり、入れ子のスイート名の扱いや、失敗したアサーションの位置・メッセージの保持を検証する素材。
// これは製品のテストではなく、test-failure-explorer 拡張のテスト用「入力素材」（.fixture.ts）。
// scripts/generate-fixtures.mjs がこのディレクトリを一時プロジェクトにコピーし、本物の Vitest 3.2.7 で実行して、
// その JSON レポートを test-fixtures/mixed.json として保存する。src/vitest-report.ts などのレポート解析処理は
// そのレポートを使ってテストされる（src/vitest-report.test.ts 等）。拡張子を .test.ts にしていないのは、
// 通常のテスト実行で拾われないようにするため（runner/vitest.config.mjs の include だけが *.fixture.ts を集める）。
// 【補足】このコメントをファイル末尾に置いている理由: 保存済みレポートの失敗メッセージやスタックトレースには
// フィクスチャの行番号・桁位置が記録される。上に行を挿入すると、レポートと実ソースの行番号がずれてしまうため。
// （test-fixtures/provenance.json にはこのファイルのハッシュが記録されており、編集によりハッシュは再生成時に変わる。）
