#!/usr/bin/env npx tsx
/**
 * Batch run terminal screenshot scenarios
 *
 * Usage:
 *   npx tsx integration-tests/terminal-capture/run.ts integration-tests/terminal-capture/scenarios/about.ts
 *   npx tsx integration-tests/terminal-capture/run.ts integration-tests/terminal-capture/scenarios/         # batch
 *   npx tsx integration-tests/terminal-capture/run.ts integration-tests/terminal-capture/scenarios/*.ts     # glob
 *
 * 日本語
 * ターミナルスクリーンショットのシナリオを一括実行する。
 * 使い方: 単一のシナリオファイル、ディレクトリ（batch: 中の .ts をすべて実行）、
 * またはシェルの glob（*.ts）を引数に渡す。
 */

import {
  loadScenarios,
  runScenario,
  type RunResult,
} from './scenario-runner.js';
import { readdirSync, statSync } from 'node:fs';
import { resolve, extname, join } from 'node:path';

// 【補足】このファイルの役割:
// - terminal-capture のコマンドラインエントリポイント（`npx tsx .../run.ts <シナリオ>` で起動）。
// - 引数のファイル/ディレクトリから scenarios/*.ts を集め、scenario-runner.ts の loadScenarios() で読み込み、
//   runScenario() で 1 つずつ順番に実行して、最後に成功/失敗の集計を表示する。
// - 1 つでも失敗すれば終了コード 1 で終わるので、CI やスクリプトから成否を判定できる。
async function main() {
  const args = process.argv.slice(2);

  if (args.length === 0) {
    console.log(
      `
Usage: npx tsx integration-tests/terminal-capture/run.ts <scenario.ts | directory>...

Examples:
  npx tsx integration-tests/terminal-capture/run.ts integration-tests/terminal-capture/scenarios/about.ts
  npx tsx integration-tests/terminal-capture/run.ts integration-tests/terminal-capture/scenarios/
    `.trim(),
    );
    process.exit(1);
  }

  // Collect all .ts scenario files from arguments （引数からシナリオの .ts ファイルをすべて集める）
  const scenarioFiles: string[] = [];
  for (const arg of args) {
    const abs = resolve(arg);
    try {
      const stat = statSync(abs);
      // 【補足】ディレクトリなら直下の .ts を名前順で列挙（再帰はしない）。progress.sh のような .ts 以外は無視される。
      if (stat.isDirectory()) {
        const files = readdirSync(abs)
          .filter((f) => extname(f) === '.ts')
          .sort()
          .map((f) => join(abs, f));
        scenarioFiles.push(...files);
      } else {
        scenarioFiles.push(abs);
      }
    } catch {
      console.error(`❌ Not found: ${arg}`);
      process.exit(1);
    }
  }

  if (scenarioFiles.length === 0) {
    console.error('❌ No .ts scenario files found');
    process.exit(1);
  }

  console.log(`🎬 Running ${scenarioFiles.length} scenario(s)...\n`);

  // Run scenarios sequentially (single file can export an array) （シナリオを順番に実行する。1 ファイルが配列をエクスポートすることもある）
  // 【補足】並列にしないのは、各シナリオがブラウザと CLI プロセスを起動し、
  // 同時実行すると負荷やタイミングでスクリーンショットが不安定になるため【推測】。
  const results: RunResult[] = [];
  for (const file of scenarioFiles) {
    const { configs, basedir } = await loadScenarios(file);
    for (const config of configs) {
      const result = await runScenario(config, basedir);
      results.push(result);
    }
  }

  // Summary （集計を表示する）
  console.log(`\n${'═'.repeat(60)}`);
  console.log('📊 Summary');
  console.log('═'.repeat(60));

  const passed = results.filter((r) => r.success);
  const failed = results.filter((r) => !r.success);
  const totalScreenshots = results.reduce(
    (sum, r) => sum + r.screenshots.length,
    0,
  );
  const totalTime = results.reduce((sum, r) => sum + r.durationMs, 0);

  for (const r of results) {
    const icon = r.success ? '✅' : '❌';
    const time = (r.durationMs / 1000).toFixed(1);
    console.log(
      `  ${icon} ${r.name} — ${r.screenshots.length} screenshots, ${time}s`,
    );
    if (r.error) console.log(`     ${r.error}`);
  }

  console.log(
    `\n  Total: ${passed.length} passed, ${failed.length} failed, ${totalScreenshots} screenshots, ${(totalTime / 1000).toFixed(1)}s`,
  );

  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
