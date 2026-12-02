/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';

// 【補足】このファイルの役割: ide-installer.ts（`/ide install` で IDE にコンパニオン拡張を入れる処理）の単体テスト。
// 呼び出し元は packages/cli/src/ui/commands/ideCommand.ts の getIdeInstaller()。
// 検証内容:
// - getIdeInstaller() が VS Code / Firebase Studio に対してインストーラを返すこと。
// - VsCodeInstaller が PATH に `code` が無いとき OS ごとの典型的なインストール先を順に探すこと。
// - `code --install-extension ... --force` を spawnSync で実行し、成功/失敗のメッセージを返すこと。
// 実際に VS Code を探したり拡張を入れたりしないよう、child_process / fs / os をすべてモックしている。
// 【補足】vi.mock() は vitest によってファイル先頭へ巻き上げ（hoist）られ、下の import より先に評価される。
// child_process は実物を残しつつ execSync（PATH 検索）と spawnSync（拡張インストール、既定で終了コード 0）だけ差し替える。
vi.mock('node:child_process', async (importOriginal) => {
  const actual =
    (await importOriginal()) as typeof import('node:child_process');
  return {
    ...actual,
    execSync: vi.fn(),
    spawnSync: vi.fn(() => ({ status: 0 })),
  };
});
vi.mock('fs');
vi.mock('os');

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { getIdeInstaller } from './ide-installer.js';
import * as child_process from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { IDE_DEFINITIONS, type IdeInfo } from './detect-ide.js';

describe('ide-installer', () => {
  const HOME_DIR = '/home/user';

  beforeEach(() => {
    vi.spyOn(os, 'homedir').mockReturnValue(HOME_DIR);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('getIdeInstaller', () => {
    it.each([
      { ide: IDE_DEFINITIONS.vscode },
      { ide: IDE_DEFINITIONS.firebasestudio },
    ])('returns a VsCodeInstaller for "$ide.name"', ({ ide }) => {
      const installer = getIdeInstaller(ide);

      expect(installer).not.toBeNull();
      expect(installer?.install).toEqual(expect.any(Function));
    });
  });

  describe('VsCodeInstaller', () => {
    // 【補足】テスト用のインストーラ生成ヘルパー。
    // - execSync: PATH 検索（`command -v code` / `where.exe`）の挙動。既定は成功（'' を返す）＝ PATH 上に code がある。
    // - existsResult: 典型的インストール先に code があるか（fs.existsSync の戻り値）。
    // - platform: getIdeInstaller() に渡す OS。探索先パスの切り替えに使われる。
    // 末尾の `!` は非 null アサーション（null でないとコンパイラに伝える TS 構文）。
    function setup({
      ide = IDE_DEFINITIONS.vscode,
      existsResult = false,
      execSync = () => '',
      platform = 'linux' as NodeJS.Platform,
    }: {
      ide?: IdeInfo;
      existsResult?: boolean;
      execSync?: () => string;
      platform?: NodeJS.Platform;
    } = {}) {
      vi.spyOn(child_process, 'execSync').mockImplementation(execSync);
      vi.spyOn(fs, 'existsSync').mockReturnValue(existsResult);
      const installer = getIdeInstaller(ide, platform)!;

      return { installer };
    }

    describe('install', () => {
      // 【補足】PATH 検索が失敗したとき、OS ごとに期待する順序でインストール先を fs.existsSync で確認するかを検証する。
      // toHaveBeenNthCalledWith(n, path) で「n 回目の呼び出し引数」を確かめ、探索順序まで固定している。
      it.each([
        {
          platform: 'win32' as NodeJS.Platform,
          expectedLookupPaths: [
            path.join('C:\\Program Files', 'Microsoft VS Code/bin/code.cmd'),
            path.join(
              HOME_DIR,
              '/AppData/Local/Programs/Microsoft VS Code/bin/code.cmd',
            ),
          ],
        },
        {
          platform: 'darwin' as NodeJS.Platform,
          expectedLookupPaths: [
            '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
            path.join(HOME_DIR, 'Library/Application Support/Code/bin/code'),
          ],
        },
        {
          platform: 'linux' as NodeJS.Platform,
          expectedLookupPaths: ['/usr/share/code/bin/code'],
        },
      ])(
        'identifies the path to code cli on platform: $platform',
        async ({ platform, expectedLookupPaths }) => {
          const { installer } = setup({
            platform,
            execSync: () => {
              throw new Error('Command not found'); // `code` is not in PATH （`code` が PATH に無い状態を再現）
            },
          });
          await installer.install();
          for (const [idx, path] of expectedLookupPaths.entries()) {
            expect(fs.existsSync).toHaveBeenNthCalledWith(idx + 1, path);
          }
        },
      );

      it('installs the extension using code cli', async () => {
        const { installer } = setup({
          platform: 'linux',
        });
        await installer.install();

        // Note: The implementation uses process.platform, not the mocked platform
        // 注意: 実装（ide-installer.ts の install()）は、テストで渡した platform ではなく実行環境の process.platform を見る。
        // 【補足】そのため期待するコマンド（引用符の有無）と shell オプションは、テストを実行している OS に合わせて組み立てる。
        // execSync の既定モックが成功するので、探索結果は PATH 上の 'code' になる。
        const isActuallyWindows = process.platform === 'win32';
        const expectedCommand = isActuallyWindows ? '"code"' : 'code';

        expect(child_process.spawnSync).toHaveBeenCalledWith(
          expectedCommand,
          [
            '--install-extension',
            'qwenlm.qwen-code-vscode-ide-companion',
            '--force',
          ],
          { stdio: 'pipe', shell: isActuallyWindows },
        );
      });

      // 【補足】spawnSync（モックで status: 0）が成功したとき、IDE の表示名入りの成功メッセージを返すことの確認。
      it.each([
        {
          ide: IDE_DEFINITIONS.vscode,
          expectedMessage:
            'VS Code companion extension was installed successfully',
        },
        {
          ide: IDE_DEFINITIONS.firebasestudio,
          expectedMessage:
            'Firebase Studio companion extension was installed successfully',
        },
      ])(
        'returns that the cli was installed successfully',
        async ({ ide, expectedMessage }) => {
          const { installer } = setup({ ide });
          const result = await installer.install();
          expect(result.success).toBe(true);
          expect(result.message).toContain(expectedMessage);
        },
      );

      // 【補足】PATH にも典型的インストール先にも CLI が無い場合、success: false と「CLI not found」案内を返すことの確認。
      it.each([
        {
          ide: IDE_DEFINITIONS.vscode,
          expectedErr: 'VS Code CLI not found',
        },
        {
          ide: IDE_DEFINITIONS.firebasestudio,
          expectedErr: 'Firebase Studio CLI not found',
        },
      ])(
        'should return a failure message if $ide is not installed',
        async ({ ide, expectedErr }) => {
          const { installer } = setup({
            ide,
            execSync: () => {
              throw new Error('Command not found');
            },
            existsResult: false,
          });
          const result = await installer.install();
          expect(result.success).toBe(false);
          expect(result.message).toContain(expectedErr);
        },
      );
    });
  });
});
