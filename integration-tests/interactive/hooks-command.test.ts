/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { TestRig } from '../test-helper.js';

// 【補足】このファイルの役割:
// 対話モードで `/hooks` コマンドを実行すると、フック（ツール実行前後などに走るユーザー定義コマンド）の
// 管理ダイアログが開くことを確認する E2E テスト。
// CLI の起動と出力収集は TestRig.runInteractive()（../test-helper.ts）で行い、InteractiveSession は使わない。

describe('/hooks command', () => {
  let rig: TestRig;

  beforeEach(async () => {
    rig = new TestRig();
    await rig.setup('/hooks command test');
  });

  afterEach(async () => {
    await rig.cleanup();
  });

  it('should display hooks dialog when /hooks command is entered', async () => {
    const { ptyProcess } = rig.runInteractive();

    let output = '';
    ptyProcess.onData((data) => {
      output += data;
    });

    // Wait for CLI to be ready
    // CLI の準備完了（入力プロンプトの表示）を待つ。
    const isReady = await rig.waitForText(
      'Type your message',
      rig.getDefaultTimeout(),
    );
    expect(isReady, 'CLI did not start up in interactive mode correctly').toBe(
      true,
    );

    // Type /hooks command
    // /hooks コマンドを入力する。
    ptyProcess.write('/hooks');

    // Wait a bit for the command to be typed
    // 入力が反映されるまで少し待つ。
    await new Promise((resolve) => setTimeout(resolve, 500));

    // The typed `/hooks` echo and the completion popup already contain
    // "hooks", so only output emitted after the submit witnesses the dialog.
    // 入力した `/hooks` のエコー表示や補完ポップアップにも "hooks" が含まれてしまう。
    // そのため、送信後に出力された内容だけを見てダイアログ表示を判定するよう、ここで出力をリセットする。
    output = '';

    // Press Enter to execute the command
    // Enter を押してコマンドを実行する。
    ptyProcess.write('\r');

    // Wait for hooks dialog to appear. Both renderers title the dialog
    // "Hooks"; the Ink list step renders "No hook events found." when the
    // event list is empty.
    // フックダイアログの表示を待つ。どちらのレンダラー（Ink / OpenTUI）もダイアログのタイトルは "Hooks"。
    // Ink の一覧画面では、イベントが 1 件も無いと "No hook events found." と表示される。
    const showedHooksDialog = await rig.poll(
      () => output.includes('Hooks') || output.includes('No hook events found'),
      rig.getDefaultTimeout(),
      200,
    );

    // Print output for debugging
    // デバッグ用に出力を表示する。
    console.log('Output after /hooks command:');
    console.log(output);

    expect(showedHooksDialog, `Hooks dialog not shown. Output: ${output}`).toBe(
      true,
    );

    // Close the dialog with Escape
    // Esc キーでダイアログを閉じる。
    ptyProcess.write('\x1b');

    // Wait a bit
    // 少し待つ。
    await new Promise((resolve) => setTimeout(resolve, 500));

    // Exit with Ctrl+C twice
    // Ctrl+C を 2 回押して CLI を終了する（1 回目は終了確認の案内、2 回目で実際に終了）。
    // 【補足】プロセスが残っても afterEach の rig.cleanup() が後始末する。
    ptyProcess.write('\x03');
    await new Promise((resolve) => setTimeout(resolve, 300));
    ptyProcess.write('\x03');
  });
});
