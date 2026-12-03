/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ENV_CONFIG_DIR } from '../config/brand.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import { spawn } from 'node:child_process';
import {
  enableDetachedProcessGuard,
  stopDetachedProcessGuard,
} from '../services/detachedProcessGuard.js';
import { access, constants, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BRAND_TEMP_PATH_SLUG,
  ENV_SHELL_PREFIX,
  ENV_SHELL_PREFIX_COMPAT,
} from '../config/brand.js';
import {
  exec,
  findSuitableShell,
  setCwd,
  setCwdAndNotify,
  setCwdChangedCallback,
  getCwd,
  resetForTest,
  runWithCwdOverride,
  currentCwdForTest,
  initializeShellSession,
  runWithShellSession,
  getOriginalCwd,
  bindCwdContext,
  setOriginalCwd,
} from './Shell.js';
import { buildShellSpawnTransform } from '../services/shellSpawnPreparation.js';
import {
  _resetTaskOutputDirForTest,
  setTaskOutputDir,
} from './task/diskOutput.js';
import { runLogger } from './runLogger.js';

// 【補足】このファイルの役割: Shell.ts（シェルコマンド実行と作業ディレクトリ CWD 管理の中核）の統合テスト。
// Shell.ts の exec() は、エージェントのシェルツール（packages/harness/core/src/tools/shell.ts など）から呼ばれ、
// bash / PowerShell を実際に起動してコマンドを実行し、stdout/stderr・終了コード・中断状態を返す。
// あわせて「コマンド内の cd を追跡してエージェント側の CWD を更新する」「セッション / サブエージェントごとに
// CWD を分離する（AsyncLocalStorage ベース）」といった状態管理も担う。
// このテストはモックではなく実際のシェルを起動する（そのため多くが Windows ではスキップ）。
// 構成:
//   1. exec: 出力・終了コード・中断・CWD 追跡・シェル接頭辞・ファイル出力・診断ログ・プロセス見張り役
//   2. findSuitableShell: $SHELL から使えるシェル（bash/zsh/sh）を選ぶ規則
//   3. setCwd / getCwd: CWD の更新・通知・消えたディレクトリからの復旧
//   4. runWithCwdOverride: サブエージェント / ACP セッション単位での CWD 分離

// 【補足】node:fs と node:child_process は本物の実装のまま vi.fn() で包み（spy 化）、
// 「openSync / spawn が何回・どの引数で呼ばれたか」をテストから観測できるようにしている。

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, openSync: vi.fn(actual.openSync) };
});
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

// 【補足】Windows ではシェル周りの前提（/tmp、bash、プロセスグループ）が異なるため、多くのテストを skipIf で除外する。
const isWindows = process.platform === 'win32';

describe(
  'Shell integration tests',
  () => {
    // 【補足】シェル接頭辞（例: 'QWEN_SHELL_PREFIX=/bin/bash -c'。コマンドを別ラッパー経由で実行する設定）を
    // 空にし、開発者の環境変数の影響を受けないようにする。resetForTest() は CWD とプロバイダーのキャッシュを初期化する。
    beforeEach(() => {
      vi.stubEnv(ENV_SHELL_PREFIX, '');
      vi.stubEnv(ENV_SHELL_PREFIX_COMPAT, '');
      resetForTest();
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      _resetTaskOutputDirForTest();
      setCwdChangedCallback(null);
      resetForTest();
    });

    describe.skipIf(isWindows)('exec', () => {
      // 【補足】detached（親から切り離して起動）なシェルを起動する前に、孤児プロセスを掃除する見張り役
      // （detachedProcessGuard、`node --eval` で起動される）がちょうど 1 回だけ起動されること、
      // しかも最初のシェルより「先に」起動され、2 回目のコマンドでは再利用されることを spawn の呼び出し順で確認する。
      // calls = 見張り役 1 回 + コマンド 2 回 = 3 件。
      it('starts one guard before the first detached shell and reuses it', async () => {
        enableDetachedProcessGuard();
        vi.mocked(spawn).mockClear();
        try {
          for (let i = 0; i < 2; i++) {
            const command = await exec('printf guard-order', new AbortController().signal, 'bash', {
              preventCwdChanges: true,
            });
            expect((await command.result).stdout).toBe('guard-order');
            command.cleanup();
          }
          const calls = vi.mocked(spawn).mock.calls.filter(([, args]) =>
            Array.isArray(args) && (args[0] === '--eval' || args.some(arg => arg.includes('guard-order'))));
          const guardCalls = calls.filter(([, args]) => Array.isArray(args) && args[0] === '--eval');
          expect(guardCalls).toHaveLength(1);
          expect(calls[0]).toBe(guardCalls[0]);
          expect(calls).toHaveLength(3);
        } finally {
          stopDetachedProcessGuard();
        }
      });

      // 【補足】プラグインの bin ディレクトリ（空白・中国語・'を含むパス）を PATH の先頭に追加する処理が、
      // 環境変数のサニタイズ（許可リスト空 = 厳格モード。GITHUB_SHA があると CI 判定で厳格化される）を
      // 通っても失われないこと。サニタイズで PATH が消えるとプラグインのコマンドが見つからなくなる。
      it('passes per-command PATH data through strict spawn environment sanitization', async () => {
        vi.stubEnv('GITHUB_SHA', 'test');
        vi.stubEnv(ENV_CONFIG_DIR, '');

        const command = await exec('printf "%s" "$PATH"', new AbortController().signal, 'bash', {
          preventCwdChanges: true,
          sessionContext: {
            getPluginBinPaths: () => ["/tmp/中文 plugin's/bin"],
            getSessionEnvScript: async () => null,
          },
          transformSpawn: buildShellSpawnTransform({
            sanitizationConfig: {
              allowedEnvironmentVariables: [],
              blockedEnvironmentVariables: [],
              enableEnvironmentVariableRedaction: true,
            },
          }),
        });
        const result = await command.result;
        expect(result.code).toBe(0);
        expect(result.stdout.startsWith("/tmp/中文 plugin's/bin:")).toBe(true);
        command.cleanup();
      });

      // 【補足】bash プロバイダーはプロセス全体でキャッシュ共有されるが、PATH に足すプラグイン bin は
      // コマンドごとの sessionContext から取得されること（別セッションの PATH が混ざらないこと）を並行実行で確認する。
      it('resolves plugin bin paths from the session context of each command', async () => {
        vi.stubEnv(ENV_CONFIG_DIR, '');

        const runWithPath = async (binPath: string) => {
          const command = await exec(
            'printf "%s" "$PATH"',
            new AbortController().signal,
            'bash',
            {
              preventCwdChanges: true,
              sessionContext: {
                getPluginBinPaths: () => [binPath],
                getSessionEnvScript: async () => null,
              },
            },
          );
          const result = await command.result;
          command.cleanup();
          return result.stdout.split(':')[0];
        };
        // 两个会话共用同一个已缓存的 bash provider，PATH 必须各取各的。
        // （訳）2 つのセッションが同じキャッシュ済み bash プロバイダーを共有していても、PATH はそれぞれ自分のものを使う必要がある。
        const [first, second] = await Promise.all([
          runWithPath('/tmp/session-a/bin'),
          runWithPath('/tmp/session-b/bin'),
        ]);
        expect(first).toBe('/tmp/session-a/bin');
        expect(second).toBe('/tmp/session-b/bin');
      });

      // 【補足】コマンド失敗時（127 = command not found）に、原因調査用の警告ログが出ること。
      // ただしログにはコマンド本文（機密を含みうる）を載せないことを確認する。
      // stdout をメモリで扱う場合とファイルに書く場合（stdoutToFile）の両方で検証する。
      it.each([false, true])('records safe diagnostics on failure in file mode=%s', async (stdoutToFile) => {
        const directory = await mkdtemp(path.join(os.tmpdir(), 'shell-errors-'));
        setTaskOutputDir(directory);
        const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
        try {
          const command = await exec('qwen_missing_command_fixture', new AbortController().signal, 'bash', {
            stdoutToFile,
            preventCwdChanges: true,
          });
          expect((await command.result).code).toBe(127);
          await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(
            expect.stringMatching(/\[Shell\] execution failed:.*code=127.*command not found/),
          ));
          expect(warn.mock.calls.flat().join('\n')).not.toContain('qwen_missing_command_fixture');
          command.cleanup();
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      });

      // 【補足】ファイル出力モードでは、結果を受け取った側が出力ファイルをすぐ削除することがある。
      // 診断ログは result が解決する前に取得済みであること（削除後に読みに行って失敗しないこと）を確認する。
      it('captures file diagnostics before result consumers remove the output', async () => {
        const directory = await mkdtemp(path.join(os.tmpdir(), 'shell-errors-cleanup-'));
        setTaskOutputDir(directory);
        const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
        try {
          const command = await exec('qwen_missing_command_fixture', new AbortController().signal, 'bash', {
            stdoutToFile: true,
            preventCwdChanges: true,
          });
          await command.result.then(() => {
            fs.unlinkSync(command.taskOutput!.path);
            expect(warn).toHaveBeenCalledWith(
              expect.stringMatching(/\[Shell\] execution failed:.*command not found/),
            );
          }).finally(() => command.cleanup());
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      });

      it(
        'returns correct stdout for a simple echo command',
        async () => {
          const ac = new AbortController();
          const cmd = await exec('echo hello', ac.signal);
          const result = await cmd.result;

          expect(result.stdout.trim()).toBe('hello');
          expect(result.code).toBe(0);
          expect(result.interrupted).toBe(false);
          cmd.cleanup();
        },
        { timeout: 5000 },
      );

      // 【補足】コマンド中の cd が追跡され、実行後に getCwd()（エージェントの作業ディレクトリ）へ反映されること。
      it(
        'updates CWD after cd command',
        async () => {
          const ac = new AbortController();
          const cmd = await exec('cd /tmp && pwd', ac.signal);
          const result = await cmd.result;

          expect(result.code).toBe(0);
          // /tmp may resolve to /private/tmp on macOS
          // macOS では /tmp が /private/tmp に解決されることがある（だから末尾一致で比較する）
          const cwd = getCwd();
          expect(cwd).toMatch(/\/tmp$/);
          cmd.cleanup();
        },
        { timeout: 5000 },
      );

      // 【補足】PowerShell のテストは環境変数 CLI_TEST_PWSH_EXE（pwsh の実行ファイルパス）がある環境でのみ実行する。
      // spawn 前の準備処理（transformSpawn。サンドボックス化などで引数を書き換えるフック）が失敗しても、
      // PowerShell 用に作った一時ディレクトリが削除されること（一時ファイルのリーク防止）。
      it.skipIf(!process.env['CLI_TEST_PWSH_EXE'])(
        'cleans PowerShell temporary directories when spawn preparation fails',
        async () => {
          const {
            _setPowerShellRuntimeForTest,
            _resetPowerShellRuntimeForTest,
          } = await import('./shell/powerShell.js');
          _setPowerShellRuntimeForTest({
            executable: process.env['CLI_TEST_PWSH_EXE']!,
            edition: 'core',
          });
          const remove = vi.spyOn(fs, 'rmSync');
          try {
            await expect(
              exec(
                'Write-Output hello',
                new AbortController().signal,
                'powershell',
                {
                  transformSpawn: async () => {
                    throw new Error('preparation failed');
                  },
                },
              ),
            ).rejects.toThrow('preparation failed');
            const directories = remove.mock.calls
              .map(([target]) => String(target))
              .filter((target) =>
                path.basename(target).startsWith(`${BRAND_TEMP_PATH_SLUG}-powershell-`),
              );
            expect(directories).toHaveLength(1);
            expect(fs.existsSync(directories[0])).toBe(false);
          } finally {
            _resetPowerShellRuntimeForTest();
          }
        },
      );

      // 【補足】preventCwdChanges: true（CWD 更新を抑止）でコマンド内の cd を実行しても、
      //   1. エージェントの CWD は変わらない
      //   2. transformSpawn が返した cleanup は「コマンド完了時に 1 回だけ」呼ばれる（バックグラウンド化しても同様）
      //   3. PowerShell は CWD 記録用の一時ディレクトリを 1 つ作って最後に削除する。bash は作らない
      // を、フォアグラウンド / バックグラウンド（background: true）の両方で確認する。
      for (const shellType of ['bash', 'powershell'] as const) {
        it
          .skipIf(
            shellType === 'powershell' && !process.env['CLI_TEST_PWSH_EXE'],
          )
          .each([false, true])(
          `${shellType} preserves interpreter-specific CWD cleanup with directory updates suppressed (background: %s)`,
          async (background) => {
            const {
              _setPowerShellRuntimeForTest,
              _resetPowerShellRuntimeForTest,
            } = await import('./shell/powerShell.js');
            if (shellType === 'powershell')
              _setPowerShellRuntimeForTest({
                executable: process.env['CLI_TEST_PWSH_EXE']!,
                edition: 'core',
              });
            const removeDirectory = vi.spyOn(fs, 'rmSync');
            const cleanup = vi.fn();
            const initialCwd = getCwd();
            const cmd = await exec(
              shellType === 'bash'
                ? 'sleep 0.1; cd /tmp; pwd'
                : 'Start-Sleep -Milliseconds 100; Set-Location /tmp; Get-Location',
              new AbortController().signal,
              shellType,
              {
                preventCwdChanges: true,
                transformSpawn: async (params) => ({ ...params, cleanup }),
              },
            );
            try {
              if (background) expect(cmd.background('test-cleanup')).toBe(true);
              expect(cleanup).not.toHaveBeenCalled();
              const result = await cmd.result;
              expect(result.code).toBe(0);
              expect(getCwd()).toBe(initialCwd);
              expect(cleanup).toHaveBeenCalledOnce();
              const cwdFiles = removeDirectory.mock.calls
                .map(([file]) => String(file))
                .filter((file) =>
                  path.basename(file).startsWith(`${BRAND_TEMP_PATH_SLUG}-powershell-`),
                );
              expect(cwdFiles).toHaveLength(shellType === 'powershell' ? 1 : 0);
              if (shellType === 'powershell')
                expect(fs.existsSync(cwdFiles[0])).toBe(false);
            } finally {
              await cmd.kill();
              cmd.cleanup();
              _resetPowerShellRuntimeForTest();
            }
          },
        );
      }

      // 【補足】既に中断済みの AbortSignal を渡すと、プロセスを起動せず interrupted=true の結果を返すこと。
      it(
        'returns interrupted=true when aborted before exec',
        async () => {
          const ac = new AbortController();
          ac.abort();

          const cmd = await exec('echo should not run', ac.signal);
          const result = await cmd.result;

          expect(result.interrupted).toBe(true);
          expect(result.stdout).toBe('');
          cmd.cleanup();
        },
        { timeout: 5000 },
      );

      it(
        'handles multi-line output',
        async () => {
          const ac = new AbortController();
          const cmd = await exec('printf "line1\\nline2\\nline3"', ac.signal);
          const result = await cmd.result;

          expect(result.code).toBe(0);
          expect(result.stdout).toBe('line1\nline2\nline3');
          cmd.cleanup();
        },
        { timeout: 5000 },
      );

      it(
        'reports non-zero exit code for failing commands',
        async () => {
          const ac = new AbortController();
          const cmd = await exec('exit 42', ac.signal);
          const result = await cmd.result;

          expect(result.code).toBe(42);
          expect(result.interrupted).toBe(false);
          cmd.cleanup();
        },
        { timeout: 5000 },
      );

      // 【補足】シェル接頭辞 '/bin/bash -c' を通して実行しても、stdout/stderr の分離と cd の追跡が保たれること。
      it(
        'preserves output and CWD tracking through a shell prefix',
        async () => {
          vi.stubEnv(ENV_SHELL_PREFIX, '/bin/bash -c');
          const ac = new AbortController();
          const cmd = await exec(
            'printf stdout; printf stderr >&2; cd /tmp',
            ac.signal,
          );
          const result = await cmd.result;

          expect(result.stdout).toBe('stdout');
          expect(result.stderr).toBe('stderr');
          expect(result.code).toBe(0);
          expect(getCwd()).toMatch(/\/tmp$/);
          cmd.cleanup();
        },
        { timeout: 5000 },
      );

      // 【補足】出力先ディレクトリの親に通常ファイル（blocker）を置いてディレクトリ作成を失敗させ、
      // 出力の準備に失敗したらコマンド自体を起動しない（touch のマーカーファイルが作られない）こと、
      // および preSpawnError に原因が入り、警告ログが出ることを確認する。
      // 出力を保存できないまま副作用のあるコマンドだけ実行されてしまう事態を防ぐ。
      it(
        'does not spawn the command when file output preparation fails',
        async () => {
          const tempRoot = await mkdtemp(
            path.join(os.tmpdir(), 'shell-output-preflight-'),
          );
          const blockerPath = path.join(tempRoot, 'blocker');
          const commandMarker = path.join(tempRoot, 'command-ran');
          await writeFile(blockerPath, 'not a directory');
          setTaskOutputDir(path.join(blockerPath, 'tasks'));
          const warnSpy = vi
            .spyOn(runLogger, 'warn')
            .mockImplementation(() => {});

          try {
            const ac = new AbortController();
            const cmd = await exec(
              `touch ${JSON.stringify(commandMarker)}`,
              ac.signal,
              undefined,
              { stdoutToFile: true },
            );
            const result = await cmd.result;

            expect(result.code).toBe(1);
            expect(result.preSpawnError).toContain(
              'Failed to prepare shell output',
            );
            expect(result.stdout).toBe('');
            expect(result.stderr).toBe('');
            expect(result.preSpawnError).not.toContain(
              'bash output unavailable',
            );
            expect(cmd.taskOutput).toBeUndefined();
            await expect(access(commandMarker)).rejects.toMatchObject({
              code: 'ENOENT',
            });
            expect(warnSpy).toHaveBeenCalledWith(
              expect.stringContaining('output preparation failed'),
            );
            cmd.cleanup();
          } finally {
            await rm(tempRoot, { recursive: true, force: true });
          }
        },
        { timeout: 5000 },
      );

      // 【補足】spawn 準備中（transformSpawn 実行中）に中断された場合は起動せず（pid なし）、interrupted=true とし、
      // cleanup を 1 回呼び、出力用ファイルも残さないこと。
      it.skipIf(!process.env['CLI_TEST_PWSH_EXE']).each([false, true])(
        'does not spawn when cancelled during preparation (file output: %s)',
        async (stdoutToFile) => {
          const {
            _setPowerShellRuntimeForTest,
            _resetPowerShellRuntimeForTest,
          } = await import('./shell/powerShell.js');
          _setPowerShellRuntimeForTest({
            executable: process.env['CLI_TEST_PWSH_EXE']!,
            edition: 'core',
          });
          const directory = await mkdtemp(
            path.join(os.tmpdir(), 'shell-preparation-abort-'),
          );
          const marker = path.join(directory, 'must-not-exist');
          setTaskOutputDir(path.join(directory, 'tasks'));
          const controller = new AbortController();
          const cleanup = vi.fn();
          try {
            const cmd = await exec(
              `New-Item -ItemType File '${marker}'`,
              controller.signal,
              'powershell',
              {
                stdoutToFile,
                transformSpawn: async (params) => {
                  controller.abort();
                  return { ...params, cleanup };
                },
              },
            );
            const result = await cmd.result;
            expect(cmd.pid).toBeUndefined();
            expect(result.interrupted).toBe(true);
            expect(fs.existsSync(marker)).toBe(false);
            expect(cleanup).toHaveBeenCalledOnce();
            if (fs.existsSync(path.join(directory, 'tasks')))
              expect(
                await fs.promises.readdir(path.join(directory, 'tasks')),
              ).toEqual([]);
            cmd.cleanup();
          } finally {
            _resetPowerShellRuntimeForTest();
            await rm(directory, { recursive: true, force: true });
          }
        },
      );

      // 【補足】シェル接頭辞の組み立ては transformSpawn より「前」に行われること。
      // transformSpawn（サンドボックス等）が受け取る最後の引数がすでに接頭辞付きのコマンドになっていることで確認する。
      it(
        'assembles the prefix before applying a spawn transform',
        async () => {
          vi.stubEnv(ENV_SHELL_PREFIX, '/bin/bash -c');
          const ac = new AbortController();
          let transformedArgs: string[] | undefined;
          const cmd = await exec('printf transformed', ac.signal, undefined, {
            transformSpawn: async (params) => {
              transformedArgs = params.args;
              return params;
            },
          });
          const result = await cmd.result;

          expect(result.stdout).toBe('transformed');
          expect(transformedArgs?.at(-1)).toMatch(/^\/bin\/bash -c /);
          cmd.cleanup();
        },
        { timeout: 5000 },
      );

      // 【補足】引数に NUL 文字を入れて spawn を同期的に失敗させ、先に開いた出力ファイルの
      // ファイルディスクリプタ（fd）が閉じられていること（fstat が EBADF になる）を確認する。fd リーク防止の回帰テスト。
      it(
        'closes the output fd when spawn throws synchronously',
        async () => {
          const tempRoot = await mkdtemp(
            path.join(os.tmpdir(), 'shell-spawn-failure-'),
          );
          setTaskOutputDir(path.join(tempRoot, 'tasks'));
          const openSpy = vi.mocked(fs.openSync);
          openSpy.mockClear();
          let outputFd: number | undefined;

          try {
            await expect(
              exec('echo hello', new AbortController().signal, undefined, {
                stdoutToFile: true,
                transformSpawn: async (params) => ({
                  ...params,
                  args: ['\0'],
                }),
              }),
            ).rejects.toMatchObject({ code: 'ERR_INVALID_ARG_VALUE' });

            const outputOpenIndex = openSpy.mock.calls.findIndex(([file]) =>
              String(file).startsWith(tempRoot),
            );
            expect(outputOpenIndex).toBeGreaterThanOrEqual(0);
            outputFd = openSpy.mock.results[outputOpenIndex].value;
            expect(outputFd).toEqual(expect.any(Number));
            expect(() => fs.fstatSync(outputFd!)).toThrow(
              expect.objectContaining({ code: 'EBADF' }),
            );
          } finally {
            // Also release the descriptor if the regression assertion fails.
            // 回帰検証が失敗した場合でも、ディスクリプタを確実に解放しておく。
            if (outputFd !== undefined) {
              try {
                fs.closeSync(outputFd);
              } catch {
                // Expected when exec has already closed it.
                // exec がすでに閉じていれば、ここに来るのが期待どおり。
              }
            }
            await rm(tempRoot, { recursive: true, force: true });
          }
        },
        { timeout: 5000 },
      );

      // 【補足】ファイル出力モードの正常系。出力がファイル経由で読め、短い出力なので
      // outputFileRedundant（ファイルが不要 = メモリ上の内容で足りる）と判定されること。
      it(
        'keeps normal file output mode working',
        async () => {
          const tempRoot = await mkdtemp(
            path.join(os.tmpdir(), 'shell-file-output-'),
          );
          setTaskOutputDir(path.join(tempRoot, 'tasks'));

          try {
            const ac = new AbortController();
            const cmd = await exec('echo hello', ac.signal, undefined, {
              stdoutToFile: true,
            });
            const result = await cmd.result;
            const stdout = await cmd.taskOutput?.getStdout();

            expect(result.code).toBe(0);
            expect(cmd.taskOutput?.stdoutToFile).toBe(true);
            expect(stdout?.trim()).toBe('hello');
            expect(cmd.taskOutput?.outputFileRedundant).toBe(true);
            cmd.cleanup();
          } finally {
            await rm(tempRoot, { recursive: true, force: true });
          }
        },
        { timeout: 5000 },
      );
    });

    describe.skipIf(isWindows)('findSuitableShell', () => {
      it(
        'returns a valid shell path',
        async () => {
          const shellPath = await findSuitableShell();
          expect(shellPath).toBeTruthy();
          expect(shellPath.startsWith('/')).toBe(true);
        },
        { timeout: 5000 },
      );
    });

    // 【補足】$SHELL の値によるシェル選択規則。fish や nu のような POSIX 非互換シェルは無視して
    // bash/zsh/sh にフォールバックし、bash/zsh が実行可能ならそれを優先する。
    // 実行環境にどのシェルがあるかで結果が変わるため、存在しない場合は「対応シェルのどれか」で許容している。
    describe.skipIf(isWindows)('findSuitableShell - shell selection', () => {
      let originalShell: string | undefined;

      beforeEach(() => {
        originalShell = process.env['SHELL'];
        resetForTest();
      });

      afterEach(() => {
        if (originalShell === undefined) {
          delete process.env['SHELL'];
        } else {
          process.env['SHELL'] = originalShell;
        }
        resetForTest();
      });

      it('ignores fish from SHELL and falls back to a supported shell', async () => {
        process.env['SHELL'] = '/opt/homebrew/bin/fish';
        const result = await findSuitableShell();
        expect(result).not.toContain('fish');
        const basename = result.split('/').pop()!;
        expect(['bash', 'zsh', 'sh']).toContain(basename);
      });

      it('ignores unsupported SHELL values like nu', async () => {
        process.env['SHELL'] = '/usr/local/bin/nu';
        const result = await findSuitableShell();
        expect(result).not.toContain('nu');
        const basename = result.split('/').pop()!;
        expect(['bash', 'zsh', 'sh']).toContain(basename);
      });

      it('uses zsh from SHELL when it is executable', async () => {
        process.env['SHELL'] = '/bin/zsh';
        const result = await findSuitableShell();
        // On systems where /bin/zsh exists, it should be selected
        // /bin/zsh が存在するシステムでは、それが選ばれるはず
        if (result === '/bin/zsh') {
          expect(result).toBe('/bin/zsh');
        } else {
          // If /bin/zsh is not executable on this system, just verify
          // the result is still a supported shell
          //
          // 日本語
          // このシステムで /bin/zsh が実行できない場合は、結果が対応シェルのいずれかであることだけを確認する
          expect(result).toMatch(/\/(bash|zsh|sh)$/);
        }
      });

      it('uses bash from SHELL when it is executable', async () => {
        process.env['SHELL'] = '/bin/bash';
        const result = await findSuitableShell();
        if (result === '/bin/bash') {
          expect(result).toBe('/bin/bash');
        } else {
          expect(result).toMatch(/\/(bash|zsh|sh)$/);
        }
      });

      it('prefers bash candidates when SHELL is bash', async () => {
        process.env['SHELL'] = '/bin/bash';
        const bashAvailable = await access('/bin/bash', constants.X_OK)
          .then(() => true)
          .catch(() => false);
        const result = await findSuitableShell();
        if (bashAvailable) {
          expect(result).toBe('/bin/bash');
        } else {
          // bash not available, accept any supported shell fallback
          // bash が無い環境では、対応シェルへのフォールバックなら何でも許容する
          expect(result).toMatch(/\/(bash|zsh|sh)$/);
        }
      });

      it('prefers zsh candidates when SHELL is zsh', async () => {
        process.env['SHELL'] = '/bin/zsh';
        const zshAvailable = await access('/bin/zsh', constants.X_OK)
          .then(() => true)
          .catch(() => false);
        const result = await findSuitableShell();
        if (zshAvailable) {
          expect(result).toBe('/bin/zsh');
        } else {
          // zsh not available, accept any supported shell fallback
          // zsh が無い環境では、対応シェルへのフォールバックなら何でも許容する
          expect(result).toMatch(/\/(bash|zsh|sh)$/);
        }
      });
    });

    // 【補足】CWD の基本操作。setCwdAndNotify は CWD 変更をオブザーバー（setCwdChangedCallback で登録。
    // UI のディレクトリ表示更新などに使う）へ通知する版で、
    //   - 通知時点で getCwd() はすでに新しい値になっている
    //   - オブザーバーが例外を投げても CWD 更新は取り消されない
    //   - 実質的に変わらない場合は通知しない
    // ことを確認する。
    describe('setCwd / getCwd / resetForTest', () => {
      it('getCwd returns process.cwd() after resetForTest', () => {
        expect(getCwd()).toBe(process.cwd());
      });

      it('setCwd updates the current working directory', () => {
        setCwd('/tmp');
        const cwd = getCwd();
        // /tmp may resolve to /private/tmp on macOS
        // macOS では /tmp が /private/tmp に解決されることがある
        expect(cwd).toMatch(/\/tmp$/);
      });

      it('setCwdAndNotify updates the cwd before notifying observers', () => {
        const observer = vi.fn((_oldCwd: string, newCwd: string) => {
          expect(getCwd()).toBe(newCwd);
        });
        const oldCwd = getCwd();
        setCwdChangedCallback(observer);

        setCwdAndNotify('/tmp');

        expect(getCwd()).toMatch(/\/tmp$/);
        expect(observer).toHaveBeenCalledWith(oldCwd, getCwd());
      });

      it('setCwdAndNotify preserves the cwd when an observer throws', () => {
        setCwdChangedCallback(() => {
          throw new Error('observer failed');
        });

        expect(() => setCwdAndNotify('/tmp')).not.toThrow();
        expect(getCwd()).toMatch(/\/tmp$/);
      });

      it('setCwdAndNotify skips observers when the resolved cwd is unchanged', () => {
        const observer = vi.fn();
        setCwdChangedCallback(observer);

        setCwdAndNotify(getCwd());

        expect(observer).not.toHaveBeenCalled();
      });

      it('resetForTest restores CWD to a custom path', () => {
        setCwd('/tmp');
        resetForTest('/usr');
        expect(getCwd()).toBe('/usr');
      });

      it('resetForTest without arguments restores to process.cwd()', () => {
        setCwd('/tmp');
        resetForTest();
        expect(getCwd()).toBe(process.cwd());
      });

      // 【補足】CWD に指定したディレクトリが削除されて存在しない場合（明示的な cwd 指定なし）は、
      // 起動時の元ディレクトリ（originalCwd）で実行し、CWD もそちらへ戻すこと。
      it.skipIf(isWindows)(
        'recovers an implicit missing CWD to the original directory',
        async () => {
          const fakePath = '/this/path/does/not/exist/ever';
          setCwd(fakePath);
          expect(getCwd()).toBe(fakePath);

          const ac = new AbortController();
          const cmd = await exec('echo hello', ac.signal);
          await cmd.result;
          cmd.cleanup();

          // After exec falls back to originalCwd, getCwd() must no longer
          // be the dead path so subsequent commands don't keep hitting
          // the fallback branch.
          //
          // 日本語
          // exec が originalCwd にフォールバックした後は、getCwd() が消えたパスのままであってはならない。
          // さもないと、後続のコマンドが毎回フォールバック分岐を通ることになる。
          expect(getCwd()).not.toBe(fakePath);
        },
        { timeout: 5000 },
      );

      // 【補足】一方、呼び出し側が cwd を明示した場合は勝手に別ディレクトリで実行せず、失敗として返すこと
      // （意図しない場所でコマンドが走るのを防ぐ）。エージェントの CWD も変更しない。
      it.skipIf(isWindows)(
        'fails an explicit invalid CWD instead of executing from originalCwd',
        async () => {
          const original = getCwd();
          const missing = path.join(
            os.tmpdir(),
            `test-missing-cwd-${Date.now()}`,
          );
          const ac = new AbortController();
          const cmd = await exec('echo should-not-run', ac.signal, undefined, {
            cwd: missing,
          });
          const result = await cmd.result;
          cmd.cleanup();

          expect(result.code).not.toBe(0);
          expect(result.stdout).toBe('');
          expect(result.preSpawnError).toContain(missing);
          expect(getCwd()).toBe(original);
        },
        { timeout: 5000 },
      );
    });
  },
  { timeout: 10000 },
);

// 【補足】CWD のコンテキスト分離のテスト。runWithCwdOverride / runWithShellSession / bindCwdContext は
// AsyncLocalStorage で「この非同期処理の中だけの CWD」を作る。サブエージェントや ACP（IDE 連携）セッションが
// 並行して動いても、互いの cd がグローバルな CWD や他のセッションへ漏れないようにするための仕組み。
// beforeEach でグローバル CWD を '/global-start' にしてから、各スコープの値と外側の値を比較している。
describe('runWithCwdOverride', () => {
  // 【補足】ACP セッションの子設定（Object.create で session を継承したオブジェクト）でシェルセッションに入っても、
  // 外側で指定した runWithCwdOverride の値（子ワークツリー）が優先されること。
  it('keeps a scoped child config in its ACP parent shell context', () => {
    const session = {};
    const child = Object.create(session) as object;
    initializeShellSession(session, '/acp-parent');
    runWithShellSession(session, () => {
      runWithCwdOverride('/child-worktree', () => {
        runWithShellSession(child, () => {
          expect(getCwd()).toBe('/child-worktree');
          expect(getOriginalCwd()).toBe('/child-worktree');
        });
      });
    });
    expect(currentCwdForTest()).toBe('/global-start');
  });
  // 【補足】bindCwdContext で非同期ジェネレーターを包むと、next / throw / return のどの呼び出しでも
  // ジェネレーター内部ではセッション CWD が使われ、内部での setCwd は次回の呼び出しまで保持される。
  // 一方、ジェネレーターを消費する外側（呼び出し元）の getCwd() は '/global-start' のままであること。
  it('binds iterator next, throw and return to a persistent CWD without leaking to its consumer', async () => {
    const context = { cwd: '/session', originalCwd: '/session' };
    const seen: string[] = [];
    async function* generate() {
      try {
        seen.push(getCwd());
        setCwd('/session/changed');
        yield getCwd();
      } catch {
        seen.push(getCwd());
        yield 'caught';
      } finally {
        seen.push(getCwd());
        expect(getOriginalCwd()).toBe('/session');
      }
    }
    const iterator = bindCwdContext(context, generate());
    expect((await iterator.next()).value).toBe('/session/changed');
    expect(getCwd()).toBe('/global-start');
    expect((await iterator.throw(new Error('test'))).value).toBe('caught');
    await iterator.return();
    expect(seen).toEqual(['/session', '/session/changed', '/session/changed']);
    expect(getCwd()).toBe('/global-start');
  });

  // 【補足】setOriginalCwd（元ディレクトリの再設定）もスコープ内に閉じ、ネストしたエージェントでは
  // そのエージェント自身の CWD が元ディレクトリになること。
  it('keeps reset directories local to the session and nested agent', () => {
    runWithCwdOverride('/session', () => {
      setOriginalCwd('/session/reset');
      runWithCwdOverride('/agent', () =>
        expect(getOriginalCwd()).toBe('/agent'),
      );
      expect(getOriginalCwd()).toBe('/session/reset');
    });
    expect(getOriginalCwd()).toBe('/global-start');
  });
  beforeEach(() => {
    resetForTest('/global-start');
  });

  afterEach(() => {
    resetForTest();
  });

  it('getCwd() returns override value inside context', () => {
    let seen: string | undefined;
    runWithCwdOverride('/subagent-cwd', () => {
      seen = getCwd();
    });
    expect(seen).toBe('/subagent-cwd');
  });

  it('getCwd() returns global cwd outside context', () => {
    runWithCwdOverride('/subagent-cwd', () => {});
    expect(getCwd()).toBe('/global-start');
  });

  // 【補足】スコープ内の setCwd はそのスコープだけを更新し、グローバル CWD は変わらないこと。
  // ネストしたスコープ同士も独立した値を持つ（次のテスト）。
  it('setCwd() inside context updates only that context', () => {
    let seenInside: string | undefined;
    runWithCwdOverride('/subagent-cwd', () => {
      setCwd('/global-start/subdir');
      seenInside = getCwd();
    });
    expect(seenInside).toBe(path.join('/global-start', 'subdir'));
    expect(currentCwdForTest()).toBe('/global-start');
  });

  it('nested contexts keep independent mutable values', () => {
    let outer: string | undefined;
    let outerAfterInner: string | undefined;
    let inner: string | undefined;
    runWithCwdOverride('/outer', () => {
      setCwd('/outer/changed');
      outer = getCwd();
      runWithCwdOverride('/inner', () => {
        setCwd('/inner/changed');
        inner = getCwd();
      });
      outerAfterInner = getCwd();
    });
    expect(outer).toBe('/outer/changed');
    expect(inner).toBe('/inner/changed');
    expect(outerAfterInner).toBe('/outer/changed');
    expect(getCwd()).toBe('/global-start');
  });
});
