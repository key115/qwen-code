// 【補足】このファイルの役割: 起動失敗時の自動リロード（boot retry）シナリオをデスクトップ（chromium プロジェクト）で
// 実行するためのエントリ。シナリオ本体は ./utils/bootRetryScenarios.ts（リトライの仕組みは ./utils/bootRetry.ts）。
// 同じシナリオをモバイルで回すのが web-shell.boot-retry.mobile.spec.ts。
// for 文で各シナリオを 1 つの test として登録している（Playwright はファイル読み込み時に test() を収集する）。
import { test } from '@playwright/test';
import { bootRetryScenarios } from './utils/bootRetryScenarios';

for (const scenario of bootRetryScenarios) {
  test(scenario.title, async ({ page }, testInfo) => {
    await scenario.run(page, testInfo);
  });
}
