/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

throw new Error('Fixture module failed while collecting tests');

export {};

// 【補足】このファイルの役割: モジュールの読み込み（テスト収集）の時点で例外を投げ、テストが 1 件も実行されない状態を作る。
// 「失敗したアサーションは 0 件なのにファイル自体はエラー」というケースを、解析側が成功と誤認しないかを
// 検証するための素材。末尾の `export {}` は、このファイルを ES モジュールとして扱わせるための空エクスポート。
// これは製品のテストではなく、test-failure-explorer 拡張のテスト用「入力素材」（.fixture.ts）。
// scripts/generate-fixtures.mjs がこのディレクトリを一時プロジェクトにコピーし、本物の Vitest 3.2.7 で実行して、
// その JSON レポートを test-fixtures/file-error.json として保存する。src/vitest-report.ts などのレポート解析処理は
// そのレポートを使ってテストされる（src/vitest-report.test.ts 等）。拡張子を .test.ts にしていないのは、
// 通常のテスト実行で拾われないようにするため（runner/vitest.config.mjs の include だけが *.fixture.ts を集める）。
// 【補足】このコメントをファイル末尾に置いている理由: 保存済みレポートの失敗メッセージやスタックトレースには
// フィクスチャの行番号・桁位置が記録される。上に行を挿入すると、レポートと実ソースの行番号がずれてしまうため。
// （test-fixtures/provenance.json にはこのファイルのハッシュが記録されており、編集によりハッシュは再生成時に変わる。）
