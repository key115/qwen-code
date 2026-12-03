/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { askConsent, type RunOsascript } from './consent.js';

// 【補足】このファイルの役割: consent.ts の askConsent()（macOS の osascript で「このコンピューターでのコード実行を許可するか」の
// ネイティブダイアログを出す関数）の単体テスト。実際にダイアログは出さず、osascript の実行関数（RunOsascript）を
// 固定結果を返す vi.fn() に差し替えて、結果の解釈とスクリプト引数の安全性を検証する。
//
// 【補足】runner: osascript の終了コード・標準出力・標準エラーを指定して偽の実行関数を作るヘルパー。
// stdout は「押されたボタン名|タイムアウトしたか」の形式（例: 'Allow|false'）。
function runner(result: { code: number; stdout: string; stderr?: string }) {
  return vi.fn<RunOsascript>(async () => ({ stderr: '', ...result }));
}

describe('askConsent', () => {
  // 【補足】Allow ボタンが明示的に押された場合（タイムアウトでない）だけ true になること。
  it('allows only on an explicit Allow', async () => {
    await expect(
      askConsent('m', runner({ code: 0, stdout: 'Allow|false\n' })),
    ).resolves.toBe(true);
  });

  it('refuses on Deny, on time-out and on failure', async () => {
    // Deny is the cancel button, which osascript reports as "User canceled.
    // (-128)"; a dialog nobody answered gives up with `...|true`.
    // 日本語
    // Deny はキャンセルボタンなので、osascript は「User canceled. (-128)」として報告する。
    // 誰も応答しなかったダイアログは時間切れで `...|true` になる。
    // 【補足】このテストでは「拒否」「時間切れ」「osascript 自体の失敗」のいずれも false（許可しない）になることを確認する。
    // 安全側に倒す（fail closed）ため。失敗時だけは stderr に記録される。
    await expect(
      askConsent(
        'm',
        runner({
          code: 1,
          stdout: '',
          stderr: '0:39: execution error: User canceled. (-128)\n',
        }),
      ),
    ).resolves.toBe(false);
    await expect(
      askConsent('m', runner({ code: 0, stdout: '|true\n' })),
    ).resolves.toBe(false);
    const write = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      await expect(
        askConsent('m', runner({ code: 1, stdout: '' })),
      ).resolves.toBe(false);
      expect(write).toHaveBeenCalledWith(
        expect.stringContaining('consent dialog failed'),
      );
    } finally {
      write.mockRestore();
    }
  });

  it('logs a dialog that failed instead of reporting it as a refusal', async () => {
    const write = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      // A plain refusal never logs.
      // 単純な拒否ではログを出さない。
      await expect(
        askConsent(
          'm',
          runner({
            code: 1,
            stdout: '',
            stderr: '0:39: execution error: User canceled. (-128)\n',
          }),
        ),
      ).resolves.toBe(false);
      expect(write).not.toHaveBeenCalled();

      // A dialog that never ran still refuses, but says so on stderr (the
      // launchd agent.log channel) so it is distinguishable from a refusal.
      // 日本語
      // ダイアログがそもそも実行されなかった場合も拒否扱いにするが、stderr（launchd の agent.log に出るチャネル）に
      // その旨を書き、利用者による拒否と区別できるようにする。
      await expect(
        askConsent(
          'm',
          runner({ code: 1, stdout: '', stderr: 'osascript: not allowed\n' }),
        ),
      ).resolves.toBe(false);
      expect(write).toHaveBeenCalledWith(
        expect.stringContaining('consent dialog failed'),
      );
    } finally {
      write.mockRestore();
    }
  });

  // 【補足】次の 3 点を確認する:
  // 1. ダイアログ表示前に activate でアプリを前面化する（ダイアログが他ウィンドウの裏に隠れないように）
  // 2. 既定ボタンもキャンセルボタンも Deny、60 秒で自動的に諦める。実行タイムアウトは 70 秒
  // 3. メッセージは AppleScript のソースに埋め込まず最後の引数として渡す。AppleScript を注入しようとする文字列
  //    （'" & do shell script "rm -rf ~" & "'）がスクリプト部分に現れないこと（コードインジェクション対策）
  it('activates before prompting and passes the message without script interpolation', async () => {
    const run = runner({ code: 0, stdout: 'Allow|false' });
    const message = 'evil" & do shell script "rm -rf ~" & "';
    await askConsent(message, run);
    const args = run.mock.calls[0]?.[0] ?? [];
    const activate = args.indexOf('activate');
    const dialog = args.findIndex((arg) => arg.startsWith('display dialog '));
    expect(activate).toBeGreaterThan(-1);
    expect(activate).toBeLessThan(dialog);
    expect(args[dialog]).toContain('default button "Deny"');
    expect(args[dialog]).toContain('cancel button "Deny"');
    expect(args[dialog]).toContain('giving up after 60');
    expect(run.mock.calls[0]?.[1]).toBe(70_000);
    expect(args.at(-1)).toBe(message);
    expect(args.slice(0, -1).join('\n')).not.toContain('rm -rf');
  });
});
