/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from 'vitest';

test('assertion passes despite an unhandled rejection', async () => {
  void Promise.reject(new Error('Fixture unhandled rejection'));
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(2 + 2).toBe(4);
});

// 【補足】このファイルの役割: アサーション自体は成功するが、テスト中に誰も catch しない Promise の reject
// （unhandled rejection）を発生させる。`void` は「この Promise を意図的に待たない」ことを示す。25ms 待つのは
// rejection が確実に検出されるのを待つため。Vitest はこの場合、全テスト成功でもプロセスの終了コードを 1 にする。
// 「レポート上は成功なのに実行は失敗」というずれを、解析側がどう扱うかを検証するための素材。
// これは製品のテストではなく、test-failure-explorer 拡張のテスト用「入力素材」（.fixture.ts）。
// scripts/generate-fixtures.mjs がこのディレクトリを一時プロジェクトにコピーし、本物の Vitest 3.2.7 で実行して、
// その JSON レポートを test-fixtures/unhandled.json として保存する。src/vitest-report.ts などのレポート解析処理は
// そのレポートを使ってテストされる（src/vitest-report.test.ts 等）。拡張子を .test.ts にしていないのは、
// 通常のテスト実行で拾われないようにするため（runner/vitest.config.mjs の include だけが *.fixture.ts を集める）。
// 【補足】このコメントをファイル末尾に置いている理由: 保存済みレポートの失敗メッセージやスタックトレースには
// フィクスチャの行番号・桁位置が記録される。上に行を挿入すると、レポートと実ソースの行番号がずれてしまうため。
// （test-fixtures/provenance.json にはこのファイルのハッシュが記録されており、編集によりハッシュは再生成時に変わる。）
