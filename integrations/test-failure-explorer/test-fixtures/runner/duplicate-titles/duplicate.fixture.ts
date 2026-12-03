/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, test } from 'vitest';

describe('same suite', () => {
  test('same title', () => {
    expect('first').toBe('wrong');
  });
  test('same title', () => {
    expect('second').toBe('wrong');
  });
});

// 【補足】このファイルの役割: 同じ describe の中に同名のテスト（'same title'）を 2 つ置き、両方とも失敗させる。
// レポート上で「名前だけでは区別できない 2 件の失敗」を、解析側が 1 件にまとめたり取り違えたりせず、
// 別々の結果として扱えるかを検証するための素材。duplicate-paths.derived.json もこのレポートから派生させている。
// これは製品のテストではなく、test-failure-explorer 拡張のテスト用「入力素材」（.fixture.ts）。
// scripts/generate-fixtures.mjs がこのディレクトリを一時プロジェクトにコピーし、本物の Vitest 3.2.7 で実行して、
// その JSON レポートを test-fixtures/duplicate-titles.json として保存する。src/vitest-report.ts などのレポート解析処理は
// そのレポートを使ってテストされる（src/vitest-report.test.ts 等）。拡張子を .test.ts にしていないのは、
// 通常のテスト実行で拾われないようにするため（runner/vitest.config.mjs の include だけが *.fixture.ts を集める）。
// 【補足】このコメントをファイル末尾に置いている理由: 保存済みレポートの失敗メッセージやスタックトレースには
// フィクスチャの行番号・桁位置が記録される。上に行を挿入すると、レポートと実ソースの行番号がずれてしまうため。
// （test-fixtures/provenance.json にはこのファイルのハッシュが記録されており、編集によりハッシュは再生成時に変わる。）
