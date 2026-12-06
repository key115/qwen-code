/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { isInBundledMode } from '@qwen-code/core';
import {
  broadcastSettingChange,
  configurePATHWindows,
} from './pathConfigWindows.js';

// 【補足】このファイルの役割: pathConfigWindows.ts の configurePATHWindows() と
// broadcastSettingChange() の単体テスト。Windows のユーザー PATH（HKCU\Environment の Path）に
// qwen の bin dir を追加する処理を、reg.exe / rundll32.exe を実際に起動せずに検証する。
// configurePATHWindows() は qwen/operations.ts からインストール時・`qwen configure-path` 時に呼ばれる。
// 主な観点:
// - 既存 PATH（Unicode 文字・%変数%・値の型 REG_SZ/REG_EXPAND_SZ）を壊さずに追記すること
// - 読み取りに失敗したら絶対に書き込まないこと（既存 PATH 消失の防止）
// - cmd.exe や PowerShell の Add-Type を使わないこと（企業端末の制限モード対策）
// - reg.exe のタイムアウト時に再試行すること

// 【補足】vi.mock はモジュールを丸ごとモック実装に差し替える（ファイル先頭に巻き上げられる）。
// execFileSync をモック化して、各テストで reg.exe / rundll32.exe の振る舞いを自由に再現する。
vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(),
}));

// 【補足】@qwen-code/core 全体を読み込むと重いため、使う 2 つだけを差し替える。
// isInBundledMode() は「Bun でバンドルされた単体実行ファイルとして動いているか」を返し、
// broadcastSettingChange() の通知方法の分岐に使われる。
vi.mock('@qwen-code/core', () => ({
  isInBundledMode: vi.fn(),
  runLogger: {
    debug: vi.fn(),
  },
}));

const execFileSyncMock = vi.mocked(execFileSync);

describe('configurePATHWindows', () => {
  // 【補足】各テストの前にモックの呼び出し履歴と実装をリセットし、既定は非バンドル（Node 実行）にする。
  beforeEach(() => {
    execFileSyncMock.mockReset();
    vi.mocked(isInBundledMode).mockReturnValue(false);
  });

  it.each(['REG_SZ', 'REG_EXPAND_SZ'])(
    'preserves existing Unicode paths and %variables% for %s across repeated installs',
    async (type) => {
      // 【補足】疑似レジストリのシナリオ:
      // 1. `reg export` が呼ばれたら、現在の value を指定の型（文字列 or hex(2)）で .reg ファイルに書く。
      // 2. `reg add` が呼ばれたら、/t の型が元の型と同じであることを確認し、/d の値で value を更新する。
      // 3. 1 回目の configurePATHWindows は追記して modified=true、2 回目以降は登録済みなので false。
      // 4. rebroadcast: true のときだけ、登録済みでも変更通知（rundll32.exe）を送り直す。
      // 結果として export 4 回・add 1 回・通知 2 回（初回追記時 + rebroadcast 時）になるはず。
      // export に使った一時ファイルがすべて削除済みであることも確認する。
      const initial = 'C:\\Users\\中文用户\\Python😀;"%USERPROFILE%\\tools";';
      const installDir = 'C:\\Users\\中文用户\\.qwen\\bin\\qwen';
      let value = initial;
      const exports: string[] = [];
      execFileSyncMock.mockImplementation((file, args) => {
        const argv = args as string[];
        if (String(file) === 'reg.exe' && argv[0] === 'export') {
          exports.push(argv[2]);
          const data =
            type === 'REG_SZ'
              ? JSON.stringify(value)
              : 'hex(2):' +
                [...Buffer.from(value + '\0', 'utf16le')]
                  .map((b) => b.toString(16).padStart(2, '0'))
                  .join(',');
          writeFileSync(
            argv[2],
            Buffer.from(
              '\ufeffWindows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Environment]\r\n"Path"=' +
                data +
                '\r\n\r\n',
              'utf16le',
            ),
          );
          // 【補足】標準出力は（ローカライズされた）メッセージに過ぎず、解析には使われないことを示す。
          return 'localized stdout is not registry data';
        }
        if (String(file) === 'reg.exe' && argv[0] === 'add') {
          expect(argv[argv.indexOf('/t') + 1]).toBe(type);
          value = argv[argv.indexOf('/d') + 1];
        }
        return '';
      });
      expect((await configurePATHWindows(installDir)).modified).toBe(true);
      expect(value).toBe(initial + ';' + installDir);
      expect((await configurePATHWindows(installDir)).modified).toBe(false);
      expect((await configurePATHWindows(installDir)).modified).toBe(false);
      expect(
        (await configurePATHWindows(installDir, { rebroadcast: true })).modified,
      ).toBe(false);
      expect(exports).toHaveLength(4);
      expect(
        execFileSyncMock.mock.calls.filter(([, args]) => args?.[0] === 'add'),
      ).toHaveLength(1);
      expect(
        execFileSyncMock.mock.calls.filter(([file]) => file === 'rundll32.exe'),
      ).toHaveLength(2);
      for (const file of exports) {
        const prefix =
          process.env['BRAND_REGISTRY_PATH_PREFIX'] || 'qwen-code-registry-path-';
        expect(basename(dirname(file)).startsWith(prefix)).toBe(true);
      }
      expect(exports.every((file) => !existsSync(file))).toBe(true);
    },
  );

  it.each(['access failure', 'malformed export'])(
    'does not write PATH after %s',
    async (failure) => {
      // 【補足】reg.exe がアクセス拒否で失敗した場合や、エクスポート結果が不正な形式の場合は、
      // skipReason: 'error' を返し、`reg add` による書き込みを一切行わないことを確認する。
      execFileSyncMock.mockImplementation((_file, args) => {
        const argv = args as string[];
        if (failure === 'access failure')
          throw new Error('ERROR: Access is denied');
        if (argv[0] === 'export') writeFileSync(argv[2], 'wrong encoding');
        return '';
      });
      const result = await configurePATHWindows(
        'C:\\Users\\中文用户\\.qwen\\bin\\qwen',
      );
      expect(result).toMatchObject({ modified: false, skipReason: 'error' });
      expect(
        execFileSyncMock.mock.calls.some(
          ([, args]) => (args as string[])[0] === 'add',
        ),
      ).toBe(false);
    },
  );

  // 【補足】正常系: PATH を追記し、rundll32.exe で変更通知を送ること。そのうえで cmd.exe・
  // PowerShell・Add-Type を一切呼び出していないことを確認する（制約付き言語モードの端末で失敗するため）。
  // ユーザー名に空白や漢字を含むインストール先でも動くことも併せて検証している。
  it('updates user PATH and broadcasts without PowerShell Add-Type', async () => {
    execFileSyncMock.mockImplementation((file, args) => {
      const argv = (args as string[]) ?? [];
      if (String(file) === 'reg.exe' && argv[0] === 'export') {
        writeFileSync(
          argv[2],
          Buffer.from(
            '\ufeffWindows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Environment]\r\n"Path"="C:\\\\Windows\\\\System32"\r\n\r\n',
            'utf16le',
          ),
        );
        return '';
      }
      return '';
    });

    const result = await configurePATHWindows(
      'C:\\Users\\DENG 忠阳\\.qwen-cn\\bin\\qwen',
    );

    expect(result).toEqual({
      modified: true,
      detectedShell: 'powershell',
      method: 'registry',
    });
    expect(execFileSyncMock).toHaveBeenCalledWith(
      'reg.exe',
      expect.arrayContaining(['add', 'HKCU\\Environment', '/v', 'Path']),
      expect.any(Object),
    );
    expect(execFileSyncMock).toHaveBeenCalledWith(
      'rundll32.exe',
      ['user32.dll,UpdatePerUserSystemParameters', '1,', 'True'],
      expect.objectContaining({
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
    expect(
      execFileSyncMock.mock.calls.some(([file]) =>
        String(file).includes('cmd'),
      ),
    ).toBe(false);
    expect(
      execFileSyncMock.mock.calls.some(([file, args]) =>
        [String(file), ...((args as string[]) ?? []).map(String)].some(
          (part) => part.includes('powershell') || part.includes('Add-Type'),
        ),
      ),
    ).toBe(false);
  });

  // 【補足】Bun バンドル実行時の通知: 自分自身（process.execPath）を Bun として子プロセス起動し、
  // SendMessageTimeoutW を呼ぶスクリプトを --eval で実行する。空の bunfig.toml を置いた一時 cwd、
  // .env を読まない・パッケージを自動インストールしない・最小限の環境変数・2 秒のタイムアウトで
  // 隔離されていること、終了後に一時ディレクトリが削除されていることを確認する。
  it('runs a bounded notification in an isolated Bun child', () => {
    vi.mocked(isInBundledMode).mockReturnValue(true);
    let cwd = '';
    execFileSyncMock.mockImplementationOnce((_file, _args, options) => {
      cwd = String(options?.cwd);
      expect(readFileSync(join(cwd, 'bunfig.toml'), 'utf8')).toBe('');
      return '';
    });

    broadcastSettingChange();

    expect(execFileSyncMock).toHaveBeenCalledExactlyOnceWith(
      process.execPath,
      [
        `--config=${join(cwd, 'bunfig.toml')}`,
        '--no-env-file',
        '--no-install',
        '--eval',
        expect.stringContaining('SendMessageTimeoutW'),
      ],
      {
        cwd,
        env: { BUN_BE_BUN: '1', SystemRoot: process.env['SystemRoot'] },
        timeout: 2_000,
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    expect(existsSync(cwd)).toBe(false);
  });

  // 【補足】Bun の子プロセスによる通知が失敗（タイムアウト）したら、従来の rundll32.exe 方式に
  // フォールバックすること。
  it('keeps the legacy notification when the native child fails', () => {
    vi.mocked(isInBundledMode).mockReturnValue(true);
    execFileSyncMock.mockImplementationOnce(() => {
      throw new Error('ETIMEDOUT');
    });

    broadcastSettingChange();

    expect(execFileSyncMock).toHaveBeenCalledTimes(2);
    expect(execFileSyncMock).toHaveBeenLastCalledWith(
      'rundll32.exe',
      ['user32.dll,UpdatePerUserSystemParameters', '1,', 'True'],
      expect.any(Object),
    );
  });

  // 【補足】変更通知はベストエフォート。通知が失敗しても PATH の書き込み自体は成功扱い
  // （modified: true）にすること。通知が届かなくても次回ログオン時には反映されるため。
  it('keeps PATH update successful when environment broadcast fails', async () => {
    execFileSyncMock.mockImplementation((file, args) => {
      const argv = (args as string[]) ?? [];
      if (String(file) === 'reg.exe' && argv[0] === 'export') {
        writeFileSync(
          argv[2],
          Buffer.from(
            '\ufeffWindows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Environment]\r\n"Path"="C:\\\\Windows\\\\System32"\r\n\r\n',
            'utf16le',
          ),
        );
        return '';
      }
      if (String(file) === 'rundll32.exe') {
        throw new Error('broadcast blocked');
      }
      return '';
    });

    await expect(
      configurePATHWindows('C:\\Users\\alice\\.qwen-cn\\bin\\qwen'),
    ).resolves.toEqual({
      modified: true,
      detectedShell: 'powershell',
      method: 'registry',
    });
  });

  // 【補足】reg.exe は起動直後などに一時的なタイムアウト（ETIMEDOUT）を起こすことがあるため、
  // 1 回目が ETIMEDOUT でも再試行して成功すること（export が 2 回呼ばれる）を確認する。
  it('retries reg export on a transient ETIMEDOUT then succeeds', async () => {
    let queryAttempts = 0;
    execFileSyncMock.mockImplementation((file, args) => {
      const argv = (args as string[]) ?? [];
      if (String(file) === 'reg.exe' && argv[0] === 'export') {
        queryAttempts++;
        if (queryAttempts === 1) {
          const err = new Error(
            'spawnSync C:\\Windows\\system32\\reg.exe ETIMEDOUT',
          ) as NodeJS.ErrnoException;
          err.code = 'ETIMEDOUT';
          throw err;
        }
        writeFileSync(
          argv[2],
          Buffer.from(
            '\ufeffWindows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Environment]\r\n"Path"="C:\\\\Windows\\\\System32"\r\n\r\n',
            'utf16le',
          ),
        );
        return '';
      }
      return '';
    });

    const result = await configurePATHWindows(
      'C:\\Users\\alice\\.qwen\\bin\\qwen',
    );

    expect(result).toEqual({
      modified: true,
      detectedShell: 'powershell',
      method: 'registry',
    });
    expect(queryAttempts).toBe(2);
  });

  // 【補足】ETIMEDOUT が続く場合は最大 3 回で諦め、例外を投げずに skipReason: 'error' と
  // エラーメッセージを返すこと（インストール全体は失敗させない）。
  it('reports error after reg export exhausts all retries on ETIMEDOUT', async () => {
    execFileSyncMock.mockImplementation((file, args) => {
      const argv = (args as string[]) ?? [];
      if (String(file) === 'reg.exe' && argv[0] === 'export') {
        const err = new Error(
          'spawnSync C:\\Windows\\system32\\reg.exe ETIMEDOUT',
        ) as NodeJS.ErrnoException;
        err.code = 'ETIMEDOUT';
        throw err;
      }
      return '';
    });

    const result = await configurePATHWindows(
      'C:\\Users\\alice\\.qwen\\bin\\qwen',
    );

    expect(result.modified).toBe(false);
    expect(result.skipReason).toBe('error');
    expect(result.errorMessage).toContain('ETIMEDOUT');
    const queryCalls = execFileSyncMock.mock.calls.filter(
      ([file, args]) =>
        String(file) === 'reg.exe' &&
        ((args as string[]) ?? [])[0] === 'export',
    );
    expect(queryCalls).toHaveLength(3);
  });
});
