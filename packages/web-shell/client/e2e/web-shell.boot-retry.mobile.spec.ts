// 【補足】このファイルの役割: 起動失敗時の自動リロード（boot retry）シナリオを、モバイル用プロジェクト
// （playwright.config.ts の mobile-webkit / mobile-chromium）で実行するためのエントリ。
// シナリオ本体は ./utils/bootRetryScenarios.ts に共通化されており、デスクトップ版の
// web-shell.boot-retry.spec.ts と同じものを回す。
import { test } from '@playwright/test';
import { bootRetryScenarios } from './utils/bootRetryScenarios';

// The mobile projects collect only `*.mobile.spec.ts`, and the retry's whole
// justification is engine independence: WebKit and device emulation are where
// the boot failures that motivated it were observed.
//
// 日本語
// モバイル用プロジェクトは `*.mobile.spec.ts` だけを収集する。そしてこのリトライ機能が必要な最大の理由は
// ブラウザエンジンに依存しないことにある: この機能を作るきっかけになった起動失敗は、
// WebKit とデバイスエミュレーションの環境で観測されたものだからである。
// 【補足】各シナリオを 1 つの test として登録し、page と testInfo を渡して実行する。
for (const scenario of bootRetryScenarios) {
  test(scenario.title, async ({ page }, testInfo) => {
    await scenario.run(page, testInfo);
  });
}
