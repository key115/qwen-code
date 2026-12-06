/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { qwenInstallationCommands } from './commands.js';
import type { createManualUpdateProgress } from '../manualUpdateProgress.js';

// 【補足】このファイルの役割: qwen/commands.ts の qwenInstallationCommands() が定義する
// `qwen install / update / rollback / configure-path` サブコマンドの単体テスト。
// 実処理（operations.ts）・標準出力/標準エラー・プロセス終了（exitCli）をすべてモックにし、
// 「どの文言をどの順で出力し、どの終了コードで終わるか」というコマンド層の責務だけを検証する。
// commander の Command.parseAsync(引数, { from: 'user' }) で、実際の CLI 引数解析を通して実行している。

// 【補足】vi.hoisted() のモックは巻き上げられた vi.mock() からも参照できる。
// linkPath は getQwenPaths() が返す起動用エントリーのパスで、テストごとに書き換える。
const mocks = vi.hoisted(() => ({
  configure: vi.fn(),
  install: vi.fn(),
  check: vi.fn(),
  update: vi.fn(),
  rollback: vi.fn(),
  resolveExecutable: vi.fn(),
  linkPath: '',
  stdout: vi.fn(),
  stderr: vi.fn(),
  exit: vi.fn(),
}));
vi.mock('@qwen-code/core', () => ({
  writeToStdout: mocks.stdout,
  writeToStderr: mocks.stderr,
  resolveExecutable: mocks.resolveExecutable,
}));
vi.mock('./operations.js', () => ({
  createQwenInstallation: () => ({
    configurePath: mocks.configure,
    install: mocks.install,
    check: mocks.check,
    update: mocks.update,
    rollback: mocks.rollback,
  }),
}));
vi.mock('./paths.js', () => ({
  getQwenPaths: () => ({ linkPath: mocks.linkPath }),
}));
vi.mock('../../utils/exitCli.js', () => ({ exitCli: mocks.exit }));
afterEach(() => vi.clearAllMocks());

// 【補足】`qwen update` の進捗表示が、更新処理の完了を待たずにリアルタイムで出力されることを検証する。
// update のモック内（＝処理の途中）で、すでに 'Checking for updates...' 等が出力済みであることを確認し、
// その後 install / link 段階のイベントに応じた行と最終メッセージが続き、終了コード 0 で終わること。

it('prints manual update stages before the operation returns', async () => {
  mocks.update.mockImplementationOnce(
    async (progress: ReturnType<typeof createManualUpdateProgress>) => {
      expect(mocks.stdout).toHaveBeenLastCalledWith('Checking for updates...\n');
      progress.onUpdateAvailable('1.0.0', '1.0.1');
      progress.onNativeEvent({ stage: 'download', phase: 'start' });
      expect(mocks.stdout.mock.calls.flat()).toEqual([
        'Checking for updates...\n',
        'Update available: 1.0.0 -> 1.0.1\n',
        'Downloading update...\n',
      ]);
      progress.onNativeEvent({ stage: 'download', phase: 'success' });
      progress.onNativeEvent({ stage: 'install', phase: 'start' });
      progress.onNativeEvent({ stage: 'link', phase: 'start' });
      return { version: '1.0.1', changed: true };
    },
  );
  const command = qwenInstallationCommands().find(
    (item) => item.command.name() === 'update',
  )!.command;
  await command.parseAsync([], { from: 'user' });
  expect(mocks.stdout.mock.calls.flat().slice(3)).toEqual([
    'Installing update...\n',
    'Activating update...\n',
    'Updated Qwen Code to 1.0.1. The next run uses this version.\n',
  ]);
  expect(mocks.exit).toHaveBeenCalledWith(0);
});

// 【補足】`qwen update --check` は確認結果を表示するだけで、update() を呼ばないこと。
it('checks for a new version without starting a manual update', async () => {
  mocks.check.mockResolvedValueOnce({
    current: '1.0.0',
    latest: '1.0.1',
    available: true,
  });
  const command = qwenInstallationCommands().find(
    (item) => item.command.name() === 'update',
  )!.command;
  await command.parseAsync(['--check'], { from: 'user' });
  expect(mocks.stdout.mock.calls.flat()).toEqual([
    'Checking for updates...\n',
    'Qwen Code update available: 1.0.0 → 1.0.1\n',
  ]);
  expect(mocks.update).not.toHaveBeenCalled();
  expect(mocks.exit).toHaveBeenCalledWith(0);
});

// 【補足】`qwen rollback` で --to を省略したら、undefined（＝1 つ前のローカル版へ戻す）として
// operations の rollback() に渡すこと。
it('passes an omitted rollback target to the native installation', async () => {
  mocks.rollback.mockResolvedValueOnce({ version: '1.0.0' });
  const command = qwenInstallationCommands().find(
    (item) => item.command.name() === 'rollback',
  )!.command;
  await command.parseAsync([], { from: 'user' });
  expect(mocks.rollback).toHaveBeenCalledWith(undefined);
  expect(mocks.exit).toHaveBeenCalledWith(0);
});

it.each([
  'available',
  'missing',
  'configured',
  'already configured',
  'shadowed',
  'quiet',
] as const)(
  'gives useful install guidance when the managed command is %s',
  async (mode) => {
    // 【補足】`qwen install` 後の案内文がインストール状況ごとに適切に変わることを検証する。
    // - available: PATH 上の qwen が今入れたものと同じ → `qwen --help` 等の使い方を案内。
    // - missing: PATH 上に qwen が無く設定もしていない → インストール先パスを直接実行する方法を案内。
    // - configured: シェル設定ファイル（~/.zshrc）に PATH を追加した → 追加先の表示と「新しいターミナルを開く」案内。
    // - already configured: 設定ファイルは設定済み → 「新しいターミナルを開く」案内。
    // - shadowed: PATH 上に別の qwen があり優先されている → インストール先パスを直接実行する方法を案内。
    // - quiet: --quiet 指定 → 何も出力せず、PATH 検索（resolveExecutable）も行わない。
    const directory = await mkdtemp(join(tmpdir(), 'qwen-install-command-'));
    try {
      mocks.linkPath = join(directory, 'qwen');
      const otherExecutable = join(directory, 'other-qwen');
      await writeFile(mocks.linkPath, '');
      await writeFile(otherExecutable, '');
      mocks.install.mockResolvedValue({
        version: '1.0.1',
        pathResult:
          mode === 'configured'
            ? { modified: true, configFile: join(homedir(), '.zshrc') }
            : mode === 'already configured'
              ? { modified: false, skipReason: 'rc_file_configured' }
              : undefined,
      });
      mocks.resolveExecutable.mockResolvedValue(
        mode === 'available'
          ? mocks.linkPath
          : mode === 'shadowed'
            ? otherExecutable
            : undefined,
      );
      const command = qwenInstallationCommands().find(
        (item) => item.command.name() === 'install',
      )!.command;
      await command.parseAsync(mode === 'quiet' ? ['--quiet'] : [], {
        from: 'user',
      });
      if (mode === 'quiet') {
        expect(mocks.stdout).not.toHaveBeenCalled();
        expect(mocks.resolveExecutable).not.toHaveBeenCalled();
      } else {
        const output = mocks.stdout.mock.calls[0][0] as string;
        expect(output).toContain('Qwen Code 1.0.1 installed.');
        expect(output).toContain(
          mode === 'shadowed' || mode === 'missing'
            ? `'${mocks.linkPath}'`
            : '  qwen --help',
        );
        expect(output.includes('Open a new terminal')).toBe(
          mode === 'configured' || mode === 'already configured',
        );
        expect(output.includes('Added Qwen to PATH in ~/.zshrc.')).toBe(
          mode === 'configured',
        );
      }
      expect(mocks.exit).toHaveBeenCalledWith(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it.each([
  [
    { modified: true, method: 'registry' },
    'Configured Qwen in the user PATH. Restart your shell.',
  ],
  [
    { modified: true, method: 'rc_append', configFile: '/home/test/.bashrc' },
    'Configured PATH in /home/test/.bashrc. Restart your shell.',
  ],
  [{ modified: false }, 'Qwen PATH is already configured.'],
])('reports the actual PATH configuration method', async (result, message) => {
  // 【補足】`qwen configure-path` が、実際に使われた設定方法（Windows レジストリ / シェル設定ファイルへの
  // 追記 / 設定済み）に応じたメッセージを出すこと。
  mocks.configure.mockResolvedValueOnce(result);
  const command = qwenInstallationCommands().find(
    (item) => item.command.name() === 'configure-path',
  )!.command;
  await command.parseAsync([], { from: 'user' });
  expect(mocks.stdout).toHaveBeenCalledWith(message + '\n');
  expect(mocks.exit).toHaveBeenCalledWith(0);
});
