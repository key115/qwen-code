/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { getWindowsEnvironmentUrls } from './urls.js';
import { GitBashPreparer } from './gitBashPreparer.js';
import { SevenZrPreparer } from './sevenZrPreparer.js';
import { prepareWindowsEnvironment } from './prepareWindowsEnvironment.js';
import { getGitBashPreparationState } from './index.js';

// 【補足】このファイルの役割: Windows 環境準備（Portable Git と 7zr.exe の自動ダウンロード）の
// ダウンロード元 URL 選択（urls.ts の getWindowsEnvironmentUrls）と、
// Windows 以外では準備処理が何もしないことを検証するテスト。
// 7zr.exe は PortableGit.7z.exe（7z 自己展開形式）を展開するための小さな展開ツール。
// URL はまず Qwen の OSS（Alibaba Cloud のオブジェクトストレージ）を primary、
// 失敗時に GitHub / 7-zip.org の公式配布元を fallback として使う構成。

// 【補足】vi.spyOn で差し替えた process.platform / process.arch などを各テスト後に元に戻す。
afterEach(() => vi.restoreAllMocks());

describe('Windows environment download sources', () => {
  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // 各行は [process.arch の値, OSS 側のアーキ名, 7zr のパス, GitHub 配布物のアーキ名]。
  // `as const` はタプルの各要素をリテラル型として固定する TypeScript の指定。
  // CPU アーキテクチャ（x64 / arm64）ごとに正しい配布物が選ばれることを確認する。
  it.each([
    ['x64', 'windows-x64', '26.00/windows-x86', '64-bit'],
    ['arm64', 'windows-arm64', '26.02/windows-arm64', 'arm64'],
  ] as const)(
    'selects Qwen OSS artifacts for Windows %s',
    (arch, gitArch, sevenZr, fallbackArch) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      vi.spyOn(process, 'arch', 'get').mockReturnValue(arch);
      expect(getWindowsEnvironmentUrls()).toEqual({
        gitBashPrimaryUrl: `https://qwen-code.oss-accelerate.aliyuncs.com/tools/portable-git/2.52.0.windows.1/${gitArch}/PortableGit.7z.exe`,
        gitBashFallbackUrl: `https://github.com/git-for-windows/git/releases/download/v2.52.0.windows.1/PortableGit-2.52.0-${fallbackArch}.7z.exe`,
        sevenZrPrimaryUrl: `https://qwen-code.oss-accelerate.aliyuncs.com/tools/7zr/${sevenZr}/7zr.exe`,
        sevenZrFallbackUrl: 'https://www.7-zip.org/a/7zr.exe',
      });
    },
  );

  // 【補足】macOS / Linux ではシステムに bash があるため準備不要。
  // 各 Preparer の isRequired() が false、prepareWindowsEnvironment() が何もしない停止関数を返し、
  // 準備状態が 'idle' のまま（バックグラウンド処理が起動していない）であることを確認する。
  it.each(['darwin', 'linux'] as const)(
    'skips preparation on %s',
    async (platform) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
      const git = new GitBashPreparer('/unused');
      const sevenZr = new SevenZrPreparer('/unused');
      await expect(git.isRequired()).resolves.toBe(false);
      await expect(sevenZr.isRequired()).resolves.toBe(false);
      const stop = await prepareWindowsEnvironment(
        new AbortController().signal,
      );
      expect(getGitBashPreparationState()).toEqual({ status: 'idle' });
      await stop();
    },
  );

  // 【補足】起動処理が既に中断（abort）されていれば、すぐ AbortError で reject し、
  // 準備処理を開始しない（状態は 'idle' のまま）ことを確認する。
  // CLI 起動直後に Ctrl+C された場合などに無駄なダウンロードを始めないための仕様。
  it('rejects an already aborted startup', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      prepareWindowsEnvironment(controller.signal),
    ).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(getGitBashPreparationState()).toEqual({ status: 'idle' });
  });
});
