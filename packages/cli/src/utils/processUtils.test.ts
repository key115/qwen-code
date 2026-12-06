/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeAll, beforeEach, vi } from 'vitest';
import {
  RELAUNCH_EXIT_CODE,
  UPDATE_ON_EXIT_MESSAGE,
  UPDATE_RELAUNCH_EXIT_CODE,
  exitCleanly,
  getRelaunchExecArgv,
  relaunchApp,
  relaunchForUpdate,
  requestUpdateOnExit,
  superviseInProcess,
} from './processUtils.js';
import * as cleanup from './cleanup.js';

// 【補足】このファイルの役割: processUtils.ts（CLI の再起動・更新後の再起動・終了処理）の単体テスト。
// 通常 qwen は「親（監視）プロセス」が子として CLI を起動し、子が特別な終了コード
// （RELAUNCH_EXIT_CODE=42 や UPDATE_RELAUNCH_EXIT_CODE=43）で終わると親が再起動や更新を行う。
// 親がいない場合は superviseInProcess() で「自分自身で再起動・更新する」モードに切り替える。
// 呼び出し元: packages/cli/src/llm.tsx（起動処理）、packages/cli/src/ui/commands/update-command.ts（/update）。
// process.exit は実際にテストランナーを終了させてしまうので spyOn でモックし、
// 終了前の後始末 runExitCleanup も呼び出し回数を数えるためにスパイしている。
// 【補足】describe 直下で vi.spyOn しているのは、ファイル全体で同じスパイを共有するため
// （beforeEach の clearAllMocks で呼び出し履歴だけ消す）。

describe('processUtils', () => {
  const processExit = vi
    .spyOn(process, 'exit')
    .mockReturnValue(undefined as never);
  const runExitCleanup = vi.spyOn(cleanup, 'runExitCleanup');
  const originalSend = process.send;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.send = originalSend;
  });

  // 【補足】親プロセスがいる通常モードでは、後始末をしてから再起動用の終了コードで終わること。
  it('should run cleanup and exit with the relaunch code', async () => {
    await relaunchApp();
    expect(runExitCleanup).toHaveBeenCalledTimes(1);
    expect(processExit).toHaveBeenCalledWith(RELAUNCH_EXIT_CODE);
  });

  it('should run cleanup and exit with the update relaunch code', async () => {
    await relaunchForUpdate();
    expect(runExitCleanup).toHaveBeenCalledTimes(1);
    expect(processExit).toHaveBeenCalledWith(UPDATE_RELAUNCH_EXIT_CODE);
  });

  // 【補足】「終了時に更新して」という要求を IPC（process.send）で親へ送ること。
  // process.send は子プロセスとして IPC 付きで起動されたときだけ存在する。
  it('requests a deferred update from the parent process', () => {
    const send = vi.fn();
    process.send = send;

    expect(requestUpdateOnExit()).toBe(true);
    expect(send).toHaveBeenCalledWith({ type: UPDATE_ON_EXIT_MESSAGE });
  });

  // 【補足】IPC が無い（親がいない）場合は要求できず false を返すこと。
  it('does not request a deferred update without a parent process', () => {
    process.send = undefined;

    expect(requestUpdateOnExit()).toBe(false);
  });

  // 【補足】再起動時に引き継ぐ Node.js フラグの計算。実行時に gc（globalThis.gc）が公開されていれば
  // --expose-gc を付け足し、再起動後もメモリ監視が gc を呼べるようにする。
  describe('getRelaunchExecArgv', () => {
    const originalGc = globalThis.gc;
    const originalExecArgv = [...process.execArgv];

    afterEach(() => {
      globalThis.gc = originalGc;
      process.execArgv = [...originalExecArgv];
    });

    it('adds --expose-gc when gc was exposed at runtime', () => {
      process.execArgv = ['--trace-warnings'];
      globalThis.gc = vi.fn() as unknown as typeof globalThis.gc;
      expect(getRelaunchExecArgv()).toEqual([
        '--trace-warnings',
        '--expose-gc',
      ]);
    });

    it('does not repeat --expose-gc from the command line', () => {
      process.execArgv = ['--expose-gc'];
      globalThis.gc = vi.fn() as unknown as typeof globalThis.gc;
      expect(getRelaunchExecArgv()).toEqual(['--expose-gc']);
    });

    it('keeps the flags as they are when gc is not exposed', () => {
      process.execArgv = ['--trace-warnings'];
      globalThis.gc = undefined;
      expect(getRelaunchExecArgv()).toEqual(['--trace-warnings']);
    });
  });

  // Last: superviseInProcess switches module state for the rest of the file.
  //
  // 日本語
  // superviseInProcess はこのファイルの残りのテストでもモジュール状態を変えたままにするため、最後に実行する。
  // 【補足】superviseInProcess() 後（親プロセスなし）の挙動を検証するグループ。
  // onUpdateRelaunch は更新処理のモックで、終了コード 44（更新完了）を返す。
  // process.execve（現在のプロセスを別プログラムで置き換える Node.js の API）もモックし、
  // 実際にテストプロセスが置き換わらないようにする。
  describe('without a supervising parent', () => {
    const onUpdateRelaunch = vi.fn().mockResolvedValue(44);
    const execve = vi.fn();
    const originalExecve = process.execve;

    beforeAll(() => {
      superviseInProcess(onUpdateRelaunch);
    });

    beforeEach(() => {
      process.execve = execve as unknown as typeof process.execve;
    });

    afterEach(() => {
      process.execve = originalExecve;
    });

    // 【補足】再起動は終了コードで親に頼まず、execve で同じ引数のまま自分自身を置き換えること。
    it('re-execs this process in place after cleanup', async () => {
      await relaunchApp();
      expect(runExitCleanup).toHaveBeenCalledTimes(1);
      expect(execve).toHaveBeenCalledWith(process.execPath, [
        process.execPath,
        ...process.execArgv,
        ...process.argv.slice(1),
      ]);
    });

    // 【補足】実行時に gc が公開されていた場合、execve の引数に --expose-gc が加わること。
    it('keeps gc the launcher exposed at runtime across the restart', async () => {
      const originalGc = globalThis.gc;
      globalThis.gc = vi.fn() as unknown as typeof globalThis.gc;
      try {
        await relaunchApp();
        expect(execve).toHaveBeenCalledWith(process.execPath, [
          process.execPath,
          ...process.execArgv,
          '--expose-gc',
          ...process.argv.slice(1),
        ]);
      } finally {
        globalThis.gc = originalGc;
      }
    });

    // 【補足】更新のための再起動では、このプロセス内で更新処理を実行し、その終了コードで終わること。
    it('runs the update here and exits with its code', async () => {
      await relaunchForUpdate();
      expect(runExitCleanup).toHaveBeenCalledTimes(1);
      expect(onUpdateRelaunch).toHaveBeenCalledWith(true);
      expect(processExit).toHaveBeenCalledWith(44);
    });

    // 【補足】更新要求が無ければ、通常終了で更新処理は呼ばれないこと。
    it('exits without updating when no update was requested', async () => {
      await exitCleanly(0);
      expect(onUpdateRelaunch).not.toHaveBeenCalled();
      expect(processExit).toHaveBeenCalledWith(0);
    });

    // 【補足】更新要求があっても、異常終了（130 = Ctrl+C による SIGINT 相当）では更新しないこと。
    it('keeps a requested update for a clean exit only', async () => {
      expect(requestUpdateOnExit()).toBe(true);
      await exitCleanly(130);
      expect(onUpdateRelaunch).not.toHaveBeenCalled();
      expect(processExit).toHaveBeenCalledWith(130);
    });

    // 【補足】保留した更新は、最初の正常終了時に 1 回だけ実行されること。
    // 更新処理を未解決の Promise にして、その間に exitCleanly が 2 回呼ばれても
    // 更新は 1 回、process.exit も更新完了後に 1 回だけ呼ばれることを確認する。
    // `let finishInstall!:` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
    it('installs the kept update once, after the first clean exit', async () => {
      let finishInstall!: (code: number) => void;
      onUpdateRelaunch.mockImplementationOnce(
        () =>
          new Promise<number>((resolve) => {
            finishInstall = resolve;
          }),
      );
      const firstExit = exitCleanly(0);
      void exitCleanly(0);
      expect(onUpdateRelaunch).toHaveBeenCalledWith(false);
      expect(processExit).not.toHaveBeenCalled();

      finishInstall(44);
      await firstExit;
      expect(onUpdateRelaunch).toHaveBeenCalledTimes(1);
      expect(processExit).toHaveBeenCalledTimes(1);
      expect(processExit).toHaveBeenCalledWith(44);
    });
  });
});
