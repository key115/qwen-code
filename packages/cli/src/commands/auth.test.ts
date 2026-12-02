/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 廃止済みの `qwen auth` コマンド（./auth.ts）の単体テスト。
// `qwen auth` とその旧サブコマンドはすべて「削除済み。/auth や環境変数で設定せよ」という案内を表示して
// 終了コード 0 で終わる。案内文の内容（移行先・リージョン別 URL）、非 TTY での色なし出力、
// 出力完了後に終了すること、旧形式の呼び出しが yargs の strict エラーにならず案内へ届くことを検証する。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import yargs from 'yargs';
import { authCommand, buildRemovalNotice, printRemovalNotice } from './auth.js';

describe('auth command', () => {
  const originalNoColor = process.env['NO_COLOR'];
  const originalIsTTY = process.stdout.isTTY;

  // 【補足】各テスト前に NO_COLOR を設定し stdout を非 TTY に見せかけて、ANSI 色コードが出ない状態にする。
  // isTTY は通常の代入では上書きできないことがあるため Object.defineProperty で configurable に差し替え、
  // afterEach で元の値に戻す（他のテストへ影響を残さないため）。
  beforeEach(() => {
    process.env['NO_COLOR'] = '1';
    Object.defineProperty(process.stdout, 'isTTY', {
      value: false,
      configurable: true,
    });
  });

  afterEach(() => {
    if (originalNoColor === undefined) {
      delete process.env['NO_COLOR'];
    } else {
      process.env['NO_COLOR'] = originalNoColor;
    }
    Object.defineProperty(process.stdout, 'isTTY', {
      value: originalIsTTY,
      configurable: true,
    });
    vi.restoreAllMocks();
  });

  // 【補足】案内文に移行先（/auth・/doctor・各プロバイダーの環境変数とリージョン別 URL）が含まれ、
  // ANSI エスケープ（\x1b[）や古いバージョン表記が含まれないことを確認する。
  it('builds a removal notice with migration paths and no ANSI in non-TTY', () => {
    const notice = buildRemovalNotice();

    expect(notice).toContain('qwen auth has been removed');
    expect(notice).toContain('/auth');
    expect(notice).toContain('/doctor');
    expect(notice).toContain('BAILIAN_CODING_PLAN_API_KEY');
    expect(notice).toContain('https://coding.dashscope.aliyuncs.com/v1');
    expect(notice).toContain('https://coding-intl.dashscope.aliyuncs.com/v1');
    expect(notice).toContain('BAILIAN_TOKEN_PLAN_API_KEY');
    expect(notice).toContain(
      'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    );
    expect(notice).toContain(
      'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
    );
    expect(notice).toContain('OPENROUTER_API_KEY');
    expect(notice).not.toContain('\x1b[');
    expect(notice).not.toContain('v0.15.8');
  });

  // 【補足】process.exit は本当に終了するとテストランナーごと止まるため、例外を投げるモックに差し替える。
  // stdout.write のモックは渡されたコールバックをすぐ呼ぶので、「書き込み完了コールバックの中で exit(0)」
  // という順序が守られているかを確認できる。
  it('writes the notice before exiting', () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('exit');
    }) as never);
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(((
      _chunk: unknown,
      callback?: () => void,
    ) => {
      callback?.();
      return true;
    }) as never);

    expect(() => printRemovalNotice()).toThrow('exit');

    expect(write).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Function),
    );
    expect(exit).toHaveBeenCalledWith(0);
  });

  // 【補足】旧サブコマンドやオプション付きの呼び出しを実際に yargs で解析させ、strict モードでも
  // エラーにならず削除案内（write → exit(0)）へ到達することをパラメータ化テストで検証する。
  // fail() で yargs の解析失敗を例外に変えているので、ルーティングできなければテストが失敗する。
  it.each([
    ['auth'],
    ['auth status'],
    ['auth api-key'],
    ['auth qwen-oauth'],
    ['auth openrouter --key test-key'],
    ['auth coding-plan --region china --key sk-sp-test'],
    ['auth --key test-key'],
  ])('routes `%s` to the removal notice', async (command) => {
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(((
      _chunk: unknown,
      callback?: () => void,
    ) => {
      callback?.();
      return true;
    }) as never);

    await yargs(command.split(' '))
      .scriptName('qwen')
      .command(authCommand)
      .strict()
      .fail((message, error) => {
        throw error ?? new Error(message);
      })
      .parseAsync();

    expect(write).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Function),
    );
    expect(exit).toHaveBeenCalledWith(0);
  });
});
