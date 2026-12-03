/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: prepareWindowsEnvironment.ts のテスト。
// prepareWindowsEnvironment() は Windows のときだけ backgroundPreparation.js を
// 動的 import（`await import(...)`、遅延ロード）してバックグラウンドで Git Bash を準備する。
// 呼び出し元は packages/harness/cli/src/framework/appFramework.ts（CLI 起動時）。
// ここでは「Core パッケージの入口（index.js）を import しただけではインストーラーが読み込まれない」
// =起動を遅くしない、という遅延ロードの性質と、中断（AbortSignal）時の振る舞いを検証する。

// 【補足】vi.hoisted は vi.mock のファクトリより先に評価される値を作る仕組み。
// vi.mock は import より前に巻き上げられるため、通常の const をファクトリ内で参照できない。
// loaded: モジュールが読み込まれたかの記録、schedule: scheduleBackgroundPreparation の代役、
// stop: schedule が返す「停止関数」の代役。
const installer = vi.hoisted(() => ({
  loaded: vi.fn(),
  stop: vi.fn(async () => {}),
  schedule: vi.fn(),
}));
// 【補足】ファクトリはモジュールが実際に読み込まれた時だけ実行されるので、
// installer.loaded() の呼び出し有無で「遅延ロードされたか」を判定できる。
vi.mock('./backgroundPreparation.js', () => {
  installer.loaded();
  return { scheduleBackgroundPreparation: installer.schedule };
});

import { prepareWindowsEnvironment } from '../../../index.js';
import type { WindowsEnvironmentUrls } from './types.js';

afterEach(() => vi.restoreAllMocks());

// 【補足】手順:
// 1. Core の入口を import した直後はインストーラー未ロード。
// 2. darwin / linux で呼んでも未ロードのまま（no-op の停止関数が返る）。
// 3. win32 でも signal が既に中断済みなら、ロード前に signal.reason で reject する。
// 4. win32 かつ未中断なら 1 回だけロードされ、渡した URL と signal で schedule が呼ばれ、
//    その戻り値（停止関数）がそのまま返る。
it('keeps the Core entry lazy and loads the installer only for Windows preparation', async () => {
  expect(installer.loaded).not.toHaveBeenCalled();
  const platform = vi.spyOn(process, 'platform', 'get');
  for (const name of ['darwin', 'linux'] as const) {
    platform.mockReturnValue(name);
    const stop = await prepareWindowsEnvironment(new AbortController().signal);
    await stop();
    expect(installer.loaded).not.toHaveBeenCalled();
  }

  platform.mockReturnValue('win32');
  const aborted = new AbortController();
  aborted.abort();
  await expect(prepareWindowsEnvironment(aborted.signal)).rejects.toBe(
    aborted.signal.reason,
  );
  expect(installer.loaded).not.toHaveBeenCalled();

  const sources: WindowsEnvironmentUrls = {
    gitBashPrimaryUrl: 'https://example.com/PortableGit.7z.exe',
    gitBashFallbackUrl: 'https://example.com/fallback/PortableGit.7z.exe',
    sevenZrPrimaryUrl: 'https://example.com/7zr.exe',
    sevenZrFallbackUrl: 'https://example.com/fallback/7zr.exe',
  };
  const signal = new AbortController().signal;
  installer.schedule.mockReturnValue(installer.stop);
  await expect(prepareWindowsEnvironment(signal, sources)).resolves.toBe(
    installer.stop,
  );
  expect(installer.loaded).toHaveBeenCalledOnce();
  expect(installer.schedule).toHaveBeenCalledExactlyOnceWith(sources, signal);
});

// 【補足】動的 import の await 中に中断された場合の競合（race）を検証する。
// prepareWindowsEnvironment() は import 後にもう一度 signal.throwIfAborted() するため、
// 呼び出し直後（ロード待ちの間）に abort すれば schedule は呼ばれない。
// この再チェックが無いと、CLI 終了中にダウンロードが始まってしまう。
it('does not schedule installation if startup aborts while loading the installer', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  installer.schedule.mockClear();
  const controller = new AbortController();
  const preparing = prepareWindowsEnvironment(controller.signal);
  controller.abort();
  await expect(preparing).rejects.toBe(controller.signal.reason);
  expect(installer.schedule).not.toHaveBeenCalled();
});
