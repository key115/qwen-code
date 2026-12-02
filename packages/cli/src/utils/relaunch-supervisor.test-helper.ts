/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Runs twice: first as a supervisor that relaunches this file, then as the
// supervised child. The child reports its pid and exit code, and keeps working
// until something stops it, or with `idle` has nothing left to do. With
// `late`, it reports first and starts watching its supervisor a second later.
// With `graceful`, it shuts down on SIGTERM and reports that it did.
//
// 日本語
// このファイルは 2 回実行する。最初はこのファイルを再起動する監視プロセスとして、
// 次に監視される子プロセスとして。子は自身の PID と終了コードを報告し、
// 停止されるまで処理を続ける。`idle` では実行する処理が残っていない。
// `late` では先に報告し、1 秒後に監視プロセスの状態の確認を始める。
// `graceful` では SIGTERM を受けて終了処理を行い、そのことを報告する。
// 【補足】このファイルの役割: packages/cli/src/utils/relaunch.test.ts から子プロセスとして起動されるテスト用ヘルパー。
// relaunch.ts の relaunchAppInChildProcess()（CLI を子プロセスとして再起動する監視役）と
// exitWhenSupervisorExits()（監視役が死んだら子も終了する孤児防止）を、実プロセスで結合テストするために使う。
// 子プロセス側かどうかは、relaunch.ts が子に設定する環境変数 QWEN_CODE_NO_RELAUNCH の有無で判定する。
// 標準出力の `child-pid:<pid>` / `exit:<code>` / `graceful-shutdown` をテスト側が読み取って検証する。
// トップレベル await（モジュール直下での await）は ESM でのみ使える構文。
import {
  exitWhenSupervisorExits,
  relaunchAppInChildProcess,
} from './relaunch.js';

if (process.env['QWEN_CODE_NO_RELAUNCH']) {
  process.on('exit', (code) => process.stdout.write(`exit:${code}\n`));
  if (process.argv.includes('graceful')) {
    process.once('SIGTERM', () => {
      process.stdout.write('graceful-shutdown\n');
      setTimeout(() => process.exit(0), 100);
    });
  }
  const late = process.argv.includes('late');
  if (late) {
    process.stdout.write(`child-pid:${process.pid}\n`);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  // 【補足】監視プロセスの消滅を検知したら 200ms の猶予の後に終了する。`idle` 以外は setInterval で
  // イベントループを生かし続け、「放っておけば終わらない子」を再現する。
  exitWhenSupervisorExits(200);
  if (!process.argv.includes('idle')) setInterval(() => {}, 1_000);
  if (!late) process.stdout.write(`child-pid:${process.pid}\n`);
} else {
  await relaunchAppInChildProcess([], []);
}
