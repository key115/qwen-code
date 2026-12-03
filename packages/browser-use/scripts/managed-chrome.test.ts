/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: scripts/managed-chrome.ts の launchManagedChrome() のうち、
// 「どの Chrome 実行ファイルを選ぶか」（内部関数 findChrome()）とブランド版 Chrome の拒否ロジックを検証する。
// 実際にブラウザーを起動しないよう、fs.access（ファイル存在確認）・child_process.execFile（--version 実行）・
// playwright-core の chromium.executablePath() をモックし、`--version` 実行の時点で
// わざと失敗させて「選ばれたパス」だけを観測する。
// managed-chrome.ts は scripts/managed-chrome-preflight.ts、scripts/smoke-qwen-saucedemo.ts、
// scripts/concurrent-sessions.mjs から使われる E2E 用の管理下 Chrome 起動ヘルパー。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { launchManagedChrome } from './managed-chrome.js';

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作る仕組み。
// vi.mock() はファイル先頭へ巻き上げ（hoist）られるため、通常の const を参照すると未初期化になる。
const mocks = vi.hoisted(() => ({
  access: vi.fn(),
  executablePath: vi.fn(),
  execFile: vi.fn(),
}));

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  access: mocks.access,
}));

// 【補足】managed-chrome.ts は promisify(execFile) で Promise 版を作って使う。
// Node の execFile は util.promisify.custom シンボルで独自の Promise 版（{ stdout, stderr } を返す）を
// 提供しているため、モックにも同じシンボルを生やし、コールバック形式のモックを Promise に橋渡しする。
// これが無いと promisify が素のコールバック規約で包み、stdout が文字列単体で返ってしまう。
vi.mock('node:child_process', async (importOriginal) => {
  const { promisify } = await import('node:util');
  Object.assign(mocks.execFile, {
    [promisify.custom]: (...args: unknown[]) =>
      new Promise((resolve, reject) => {
        mocks.execFile(
          ...args,
          (error: Error | null, stdout: string, stderr: string) => {
            if (error) reject(error);
            else resolve({ stdout, stderr });
          },
        );
      }),
  });
  return {
    ...(await importOriginal<typeof import('node:child_process')>()),
    execFile: mocks.execFile,
  };
});

vi.mock('playwright-core', () => ({
  chromium: { executablePath: mocks.executablePath },
}));

describe('managed Chrome discovery', () => {
  // 【補足】各テスト共通の初期状態:
  //   - QWEN_BROWSER_USE_CHROME を空文字にして明示指定なしにする
  //   - Playwright 管理の Chromium は存在しないパスを返す
  //   - fs.access はすべて ENOENT（どの候補も存在しない）
  //   - execFile（--version 実行）は必ずエラーで止める → 起動処理の先へ進ませない番兵
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('QWEN_BROWSER_USE_CHROME', '');
    mocks.executablePath.mockReturnValue('/missing/playwright/chrome');
    mocks.access.mockRejectedValue(new Error('ENOENT'));
    mocks.execFile.mockImplementation(
      (
        _file: string,
        _args: string[],
        _options: object,
        callback: (error: Error) => void,
      ) => callback(new Error('Stopped at browser version probe')),
    );
  });

  afterEach(() => vi.unstubAllEnvs());

  // 【補足】ヘルパー: launchManagedChrome() が番兵エラーで止まり、かつ直前に
  // 指定パスへ `--version`（タイムアウト 5 秒）を実行したことを確認する。
  // つまり「探索の結果そのパスが選ばれた」ことの検証になる。
  async function expectSelectedBrowser(path: string): Promise<void> {
    await expect(launchManagedChrome('discovery-test')).rejects.toThrow(
      'Stopped at browser version probe',
    );
    expect(mocks.execFile).toHaveBeenCalledWith(
      path,
      ['--version'],
      { timeout: 5_000 },
      expect.any(Function),
    );
  }

  // 【補足】環境変数 QWEN_BROWSER_USE_CHROME による明示指定が自動探索より優先され、
  // 前後の空白は trim されること、また自動探索（executablePath / access）が一切呼ばれないことを確認する。
  it('keeps the explicit browser override ahead of automatic discovery', async () => {
    vi.stubEnv('QWEN_BROWSER_USE_CHROME', ' /custom/chrome ');
    await expectSelectedBrowser('/custom/chrome');
    expect(mocks.executablePath).not.toHaveBeenCalled();
    expect(mocks.access).not.toHaveBeenCalled();
  });

  // 【補足】it.each は同じテストを引数違いで繰り返す（JUnit の @ParameterizedTest に相当）。
  // Playwright がインストールした Chromium（macOS x64/arm64、Linux）が存在すれば、
  // システムの /usr/bin/google-chrome が同時に存在してもそちらが選ばれることを確認する。
  it.each([
    '/cache/chromium-1234/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    '/cache/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    '/custom/playwright/chromium-1234/chrome-linux64/chrome',
  ])('uses the installed Playwright browser at %s', async (path) => {
    mocks.executablePath.mockReturnValue(path);
    mocks.access.mockImplementation(async (candidate: string) => {
      if (candidate !== path && candidate !== '/usr/bin/google-chrome') {
        throw new Error('ENOENT');
      }
    });
    await expectSelectedBrowser(path);
  });

  // 【補足】Playwright の Chromium が無い場合、システムの /usr/bin/chromium にフォールバックすることを確認する。
  it('falls back to system Chromium if the Playwright browser is absent', async () => {
    mocks.access.mockImplementation(async (candidate: string) => {
      if (candidate !== '/usr/bin/chromium') throw new Error('ENOENT');
    });
    await expectSelectedBrowser('/usr/bin/chromium');
  });

  // 【補足】ブランド版 Google Chrome（/usr/bin/google-chrome）は自動探索の候補に含まれないことを確認する。
  // 【推測】ブランド版は新しいバージョンで --load-extension が効かず、拡張機能を読み込めないため。
  it('ignores branded Chrome installations during automatic discovery', async () => {
    mocks.access.mockImplementation(async (candidate: string) => {
      if (candidate !== '/usr/bin/google-chrome') throw new Error('ENOENT');
    });
    await expect(launchManagedChrome('discovery-test')).rejects.toThrow(
      'Chrome was not found',
    );
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  // 【補足】明示指定されたブラウザーでも、`--version` の出力が "Google Chrome 137" 以上なら
  // 拡張機能を読み込めないビルドとして拒否し、Chromium / Chrome for Testing を案内することを確認する。
  it('rejects an explicit Chrome build that cannot load the extension', async () => {
    vi.stubEnv('QWEN_BROWSER_USE_CHROME', '/custom/google-chrome');
    mocks.execFile.mockImplementation(
      (
        _file: string,
        _args: string[],
        _options: object,
        callback: (error: null, stdout: string, stderr: string) => void,
      ) => callback(null, 'Google Chrome 137.0.0.0', ''),
    );
    await expect(launchManagedChrome('discovery-test')).rejects.toThrow(
      'Chromium or Chrome for Testing',
    );
  });

  // 【補足】候補が 1 つも存在しない場合、プロセスを起動する前（execFile 未呼び出し）に
  // 環境変数での指定を促すエラーを出すことを確認する。
  it('reports a missing browser before launching a process', async () => {
    await expect(launchManagedChrome('discovery-test')).rejects.toThrow(
      'Chrome was not found; set QWEN_BROWSER_USE_CHROME',
    );
    expect(mocks.execFile).not.toHaveBeenCalled();
  });
});
