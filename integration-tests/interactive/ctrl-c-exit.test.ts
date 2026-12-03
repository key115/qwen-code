/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { TestRig } from '../test-helper.js';

// 【補足】このファイルの役割:
// 対話モードの CLI で Ctrl+C を 2 回押すと正常終了（終了コード 0）することを確認する E2E テスト。
// 1 回目で「もう一度押すと終了」の案内が出て、2 回目で終了メッセージを表示して終わる、という
// 2 段階の終了フローを検証する。現在は it.skip で無効化されている（下記コメント参照）。
// CLI の起動・出力収集は TestRig.runInteractive()（../test-helper.ts）が担う。

describe('Ctrl+C exit', () => {
  // (#9782) Temporarily disabling on windows because it is failing on main and every
  // PR, which is potentially hiding other failures
  // （#9782）main と全 PR で失敗しており、他の失敗を覆い隠すおそれがあるため、Windows では一時的に無効化している。
  // 【注意: 実装との差異】コメントは「Windows では」とあるが、実装は it.skip なので全 OS でスキップされる。
  it.skip('should exit gracefully on second Ctrl+C', async () => {
    const rig = new TestRig();
    await rig.setup('should exit gracefully on second Ctrl+C');

    const { ptyProcess, promise } = rig.runInteractive();

    let output = '';
    ptyProcess.onData((data) => {
      output += data;
    });

    const isReady = await rig.waitForText('Type your message', 15000);
    expect(isReady, 'CLI did not start up in interactive mode correctly').toBe(
      true,
    );

    // Send first Ctrl+C
    // 1 回目の Ctrl+C を送る（文字コード 3 = ETX = Ctrl+C）。
    ptyProcess.write(String.fromCharCode(3));

    // Wait for the exit prompt
    // 「もう一度押すと終了」の案内が出るのを待つ（最大 1.5 秒、50ms 間隔で確認）。
    const showedExitPrompt = await rig.poll(
      () => output.includes('Press Ctrl+C again to exit'),
      1500,
      50,
    );
    expect(showedExitPrompt, `Exit prompt not shown. Output: ${output}`).toBe(
      true,
    );

    // Send second Ctrl+C
    // 2 回目の Ctrl+C を送る。
    ptyProcess.write(String.fromCharCode(3));

    // Wait for process exit with timeout to fail fast
    // プロセス終了を待つ。終わらない場合にすぐ失敗させるためタイムアウトを付ける。
    // 【補足】Promise.race で「プロセス終了」と「5 秒後の reject」を競わせ、先に決着した方を採用する。
    const EXIT_TIMEOUT = 5000;
    const result = await Promise.race([
      promise,
      new Promise<never>((_, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(
                `Process did not exit within ${EXIT_TIMEOUT}ms. Output: ${output}`,
              ),
            ),
          EXIT_TIMEOUT,
        ),
      ),
    ]);

    // Expect a graceful exit (code 0)
    // 正常終了（終了コード 0）を期待する。
    expect(
      result.exitCode,
      `Process exited with code ${result.exitCode}. Output: ${result.output}`,
    ).toBe(0);

    // Check that the quitting message is displayed
    // 終了メッセージが表示されたことを確認する。
    const quittingMessage = 'Agent powering down. Goodbye!';
    // The regex below is intentionally matching the ESC control character (\x1b)
    // to strip ANSI color codes from the terminal output.
    // 下の正規表現は、端末出力から ANSI の色コードを取り除くために、あえて ESC 制御文字（\x1b）に
    // マッチさせている（制御文字を含む正規表現は通常 lint で禁止されるので、次行で無効化している）。
    // eslint-disable-next-line no-control-regex
    const cleanOutput = output.replace(/\x1b\[[0-9;]*m/g, '');
    expect(cleanOutput).toContain(quittingMessage);
  });
});
