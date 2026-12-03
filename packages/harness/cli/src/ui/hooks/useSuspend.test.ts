/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useSuspend フック（useSuspend.ts）の単体テスト。
// Ctrl+Z（SUSPEND_APP コマンド）で CLI をバックグラウンドに一時停止し、シェルの fg で復帰する機能を担う。
// 流れ:
//   1. 1 回目のキー押下では「もう一度押すと一時停止」という警告を出すだけ（誤操作防止）。
//   2. 2 回目で端末の状態を元に戻し（代替画面の終了・折り返し有効化・画面消去・マウス無効化・raw モード解除）、
//      process.kill(0, 'SIGTSTP') で自分のプロセスグループに一時停止シグナルを送る。
//   3. 復帰時に届く SIGCONT を受けて、代替画面・マウス・raw モードなど TUI 用の端末設定を戻して再描画する。
// 端末を直接操作する関数（core の writeToStdout など）はすべてモックにし、呼ばれた回数と引数で検証する。
// Windows には SIGTSTP によるジョブ制御が無いため、警告だけ出して何もしない。
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';
import { act } from 'react';
import { renderHook } from '../../test-utils/render.js';
import { useSuspend } from './useSuspend.js';
import {
  writeToStdout,
  disableMouseEvents,
  enableMouseEvents,
  enterAlternateScreen,
  exitAlternateScreen,
  enableLineWrapping,
  disableLineWrapping,
} from '@qwen-code/core';
import {
  cleanupTerminalOnExit,
  terminalCapabilityManager,
} from '../utils/terminalCapabilityManager.js';
import { formatCommand, formatCommandAll } from '../key/keybindingUtils.js';
import { Command } from '../key/keyBindings.js';

// 【補足】端末へ制御シーケンスを書き込む関数群をモックにし、実際の端末を汚さずに呼び出しだけ記録する。
vi.mock('@qwen-code/core', async () => {
  const actual = await vi.importActual('@qwen-code/core');
  return {
    ...actual,
    writeToStdout: vi.fn(),
    disableMouseEvents: vi.fn(),
    enableMouseEvents: vi.fn(),
    enterAlternateScreen: vi.fn(),
    exitAlternateScreen: vi.fn(),
    enableLineWrapping: vi.fn(),
    disableLineWrapping: vi.fn(),
  };
});

vi.mock('../utils/terminalCapabilityManager.js', () => ({
  cleanupTerminalOnExit: vi.fn(),
  terminalCapabilityManager: {
    enableSupportedModes: vi.fn(),
  },
}));

describe('useSuspend', () => {
  const originalPlatform = process.platform;
  let killSpy: Mock;

  // 【補足】process.platform は通常書き換えられない読み取り専用プロパティなので、
  // Object.defineProperty で一時的に上書きして OS を切り替える（afterEach で元に戻す）。
  const setPlatform = (platform: NodeJS.Platform) => {
    Object.defineProperty(process, 'platform', {
      value: platform,
      configurable: true,
    });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    // 【補足】process.kill を本当に呼ぶとテストプロセス自体が停止してしまうので、スパイで置き換えて呼び出しだけ記録する。
    killSpy = vi
      .spyOn(process, 'kill')
      .mockReturnValue(true) as unknown as Mock;
    // Default tests to a POSIX platform so suspend path assertions are stable.
    // 一時停止経路の検証を安定させるため、テストでは既定で POSIX 環境を使います。
    setPlatform('linux');
  });

  afterEach(() => {
    vi.useRealTimers();
    killSpy.mockRestore();
    setPlatform(originalPlatform);
  });

  // 【補足】代替画面（alternate screen: vim のように元の画面を退避して全画面表示するモード）使用時の一連の流れを確認する。
  // '\x1b[2J\x1b[H' は「画面全体を消去してカーソルを左上へ」という ANSI エスケープシーケンス。
  // 一時停止前に端末を通常状態へ戻さないと、シェルに戻ったときに表示が崩れたり入力が効かなくなったりする。
  it('cleans terminal state on suspend and restores/repaints on resume in alternate screen mode', async () => {
    const handleWarning = vi.fn();
    const setRawMode = vi.fn();
    const enableSupportedModes =
      terminalCapabilityManager.enableSupportedModes as unknown as Mock;

    const { result, unmount } = await renderHook(() =>
      useSuspend({
        handleWarning,
        setRawMode,
        shouldUseAlternateScreen: true,
      }),
    );

    act(() => {
      result.current.handleSuspend();
    });

    const suspendKey = formatCommand(Command.SUSPEND_APP);
    const undoKey = formatCommandAll(Command.UNDO);

    expect(handleWarning).toHaveBeenCalledWith(
      `Press ${suspendKey} again to suspend. Undo input with ${undoKey}.`,
    );

    act(() => {
      result.current.handleSuspend();
    });

    expect(exitAlternateScreen).toHaveBeenCalledTimes(1);
    expect(enableLineWrapping).toHaveBeenCalledTimes(1);
    expect(writeToStdout).toHaveBeenCalledWith('\x1b[2J\x1b[H');
    expect(disableMouseEvents).toHaveBeenCalledTimes(1);
    expect(cleanupTerminalOnExit).toHaveBeenCalledTimes(1);
    expect(setRawMode).toHaveBeenCalledWith(false);
    expect(killSpy).toHaveBeenCalledWith(0, 'SIGTSTP');

    act(() => {
      process.emit('SIGCONT');
      vi.runAllTimers();
    });

    expect(enterAlternateScreen).toHaveBeenCalledTimes(1);
    expect(disableLineWrapping).toHaveBeenCalledTimes(1);
    expect(enableSupportedModes).toHaveBeenCalledTimes(1);
    expect(enableMouseEvents).toHaveBeenCalledTimes(1);
    expect(setRawMode).toHaveBeenCalledWith(true);

    unmount();
  });

  // 【補足】代替画面を使っていない設定では、代替画面・折り返し・マウスの切り替えを行わないことを確認する。
  // 使っていないモードを復帰時に有効化すると、元の画面表示を壊してしまうため。
  it('does not toggle alternate screen or mouse restore when alternate screen mode is disabled', async () => {
    const handleWarning = vi.fn();
    const setRawMode = vi.fn();

    const { result, unmount } = await renderHook(() =>
      useSuspend({
        handleWarning,
        setRawMode,
        shouldUseAlternateScreen: false,
      }),
    );

    act(() => {
      result.current.handleSuspend();
      result.current.handleSuspend();
      process.emit('SIGCONT');
      vi.runAllTimers();
    });

    expect(exitAlternateScreen).not.toHaveBeenCalled();
    expect(enterAlternateScreen).not.toHaveBeenCalled();
    expect(enableLineWrapping).not.toHaveBeenCalled();
    expect(disableLineWrapping).not.toHaveBeenCalled();
    expect(enableMouseEvents).not.toHaveBeenCalled();

    unmount();
  });

  // 【補足】Windows では 2 回押しても一時停止せず、「Windows では未対応」の警告を出し、
  // シグナル送信も端末の後始末も行わないことを確認する。
  it('warns and skips suspension on windows', async () => {
    setPlatform('win32');

    const handleWarning = vi.fn();
    const setRawMode = vi.fn();

    const { result, unmount } = await renderHook(() =>
      useSuspend({
        handleWarning,
        setRawMode,
        shouldUseAlternateScreen: true,
      }),
    );

    act(() => {
      result.current.handleSuspend();
    });
    handleWarning.mockClear();

    act(() => {
      result.current.handleSuspend();
    });

    const suspendKey = formatCommand(Command.SUSPEND_APP);
    expect(handleWarning).toHaveBeenCalledWith(
      `${suspendKey} suspend is not supported on Windows.`,
    );
    expect(killSpy).not.toHaveBeenCalled();
    expect(cleanupTerminalOnExit).not.toHaveBeenCalled();

    unmount();
  });
});
