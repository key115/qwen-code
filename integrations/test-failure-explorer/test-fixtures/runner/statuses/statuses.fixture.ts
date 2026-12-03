/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from 'vitest';

test('passes', () => {
  expect(2).toBe(2);
});
test.skip('explicitly skipped', () => {});
test.todo('not implemented');
test('skipped at runtime', (context) => {
  context.skip();
});

// 【補足】このファイルの役割: 成功・明示的スキップ（test.skip）・未実装（test.todo）・実行時スキップ（context.skip()）の
// 4 種類の状態を 1 件ずつ作る。Vitest のレポートでは numPendingTests が 2（スキップ 2 件）になる一方、
// 各行の状態は skipped / todo で表されるため、解析側がこれらの状態を正しく区別して数えられるかを検証する素材。
// これは製品のテストではなく、test-failure-explorer 拡張のテスト用「入力素材」（.fixture.ts）。
// scripts/generate-fixtures.mjs がこのディレクトリを一時プロジェクトにコピーし、本物の Vitest 3.2.7 で実行して、
// その JSON レポートを test-fixtures/statuses.json として保存する。src/vitest-report.ts などのレポート解析処理は
// そのレポートを使ってテストされる（src/vitest-report.test.ts 等）。拡張子を .test.ts にしていないのは、
// 通常のテスト実行で拾われないようにするため（runner/vitest.config.mjs の include だけが *.fixture.ts を集める）。
// 【補足】このコメントをファイル末尾に置いている理由: 保存済みレポートの失敗メッセージやスタックトレースには
// フィクスチャの行番号・桁位置が記録される。上に行を挿入すると、レポートと実ソースの行番号がずれてしまうため。
// （test-fixtures/provenance.json にはこのファイルのハッシュが記録されており、編集によりハッシュは再生成時に変わる。）
