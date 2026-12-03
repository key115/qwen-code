/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ui/utils/ConsolePatcher.ts の ConsolePatcher のテスト。
// ConsolePatcher は console.log/warn/error/debug/info を一時的に差し替え（モンキーパッチ）、
// 依存ライブラリなどが直接出力したメッセージが Ink の画面描画を壊さないよう、
// UI のデバッグコンソール（onNewMessage）に回すか、stderr へまとめて出す。cleanup() で元に戻す。
// 下の eslint-disable は、テストで console を直接呼ぶために no-console ルールを無効化している。
/* eslint-disable no-console */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { ConsolePatcher } from './ConsolePatcher.js';

describe('ConsolePatcher', () => {
  // 【補足】onNewMessage は UI 側のメッセージ受け取りコールバックのモック。各テストで何がどの type で届いたかを確認する。
  let patcher: ConsolePatcher;
  const onNewMessage = vi.fn();

  afterEach(() => {
    if (patcher) {
      patcher.cleanup();
    }
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  // 【補足】patch() で 5 つのメソッドが別関数に差し替わり、cleanup() で元の関数（同一参照）に戻ることを確認する。
  // 戻らないと、テスト後や CLI 終了後も出力が横取りされたままになる。
  it('should patch and restore console methods', () => {
    const beforeLog = console.log;
    const beforeWarn = console.warn;
    const beforeError = console.error;
    const beforeDebug = console.debug;
    const beforeInfo = console.info;

    patcher = new ConsolePatcher({ onNewMessage, debugMode: false });
    patcher.patch();

    expect(console.log).not.toBe(beforeLog);
    expect(console.warn).not.toBe(beforeWarn);
    expect(console.error).not.toBe(beforeError);
    expect(console.debug).not.toBe(beforeDebug);
    expect(console.info).not.toBe(beforeInfo);

    patcher.cleanup();

    expect(console.log).toBe(beforeLog);
    expect(console.warn).toBe(beforeWarn);
    expect(console.error).toBe(beforeError);
    expect(console.debug).toBe(beforeDebug);
    expect(console.info).toBe(beforeInfo);
  });

  describe('Interactive mode', () => {
    // 【補足】非対話モード（例: パイプ出力やヘッドレス実行）かつデバッグ無効なら、log/info は雑音なので無視する。
    it('should ignore log and info when it is not interactive and debugMode is false', () => {
      patcher = new ConsolePatcher({
        onNewMessage,
        debugMode: false,
        interactive: false,
      });
      patcher.patch();

      console.log('test log');
      console.info('test info');
      expect(onNewMessage).not.toHaveBeenCalled();
    });

    it('should not ignore log and info when it is not interactive and debugMode is true', () => {
      patcher = new ConsolePatcher({
        onNewMessage,
        debugMode: true,
        interactive: false,
      });
      patcher.patch();

      console.log('test log');
      expect(onNewMessage).toHaveBeenCalledWith({
        type: 'log',
        content: 'test log',
        count: 1,
      });

      console.info('test info');
      expect(onNewMessage).toHaveBeenCalledWith({
        type: 'info',
        content: 'test info',
        count: 1,
      });
    });

    it('should not ignore log and info when it is interactive', () => {
      patcher = new ConsolePatcher({
        onNewMessage,
        debugMode: false,
        interactive: true,
      });
      patcher.patch();

      console.log('test log');
      expect(onNewMessage).toHaveBeenCalledWith({
        type: 'log',
        content: 'test log',
        count: 1,
      });

      console.info('test info');
      expect(onNewMessage).toHaveBeenCalledWith({
        type: 'info',
        content: 'test info',
        count: 1,
      });
    });
  });

  // 【補足】stderr: false のときは、出力を UI のメッセージとして onNewMessage に渡す。count は同一メッセージの連続回数（まとめ表示用）。
  describe('when stderr is false', () => {
    it('should call onNewMessage for log, warn, error, and info', () => {
      patcher = new ConsolePatcher({
        onNewMessage,
        debugMode: false,
        stderr: false,
      });
      patcher.patch();

      console.log('test log');
      expect(onNewMessage).toHaveBeenCalledWith({
        type: 'log',
        content: 'test log',
        count: 1,
      });

      console.warn('test warn');
      expect(onNewMessage).toHaveBeenCalledWith({
        type: 'warn',
        content: 'test warn',
        count: 1,
      });

      console.error('test error');
      expect(onNewMessage).toHaveBeenCalledWith({
        type: 'error',
        content: 'test error',
        count: 1,
      });

      console.info('test info');
      expect(onNewMessage).toHaveBeenCalledWith({
        type: 'info',
        content: 'test info',
        count: 1,
      });
    });

    it('should not call onNewMessage for debug when debugMode is false', () => {
      patcher = new ConsolePatcher({
        onNewMessage,
        debugMode: false,
        stderr: false,
      });
      patcher.patch();

      console.debug('test debug');
      expect(onNewMessage).not.toHaveBeenCalled();
    });

    it('should call onNewMessage for debug when debugMode is true', () => {
      patcher = new ConsolePatcher({
        onNewMessage,
        debugMode: true,
        stderr: false,
      });
      patcher.patch();

      console.debug('test debug');
      expect(onNewMessage).toHaveBeenCalledWith({
        type: 'debug',
        content: 'test debug',
        count: 1,
      });
    });

    // 【補足】console.log('test %s %d', ...) のような書式指定は Node.js の util.format と同じ規則で 1 つの文字列に整形される。
    it('should format multiple arguments using util.format', () => {
      patcher = new ConsolePatcher({
        onNewMessage,
        debugMode: false,
        stderr: false,
      });
      patcher.patch();

      console.log('test %s %d', 'string', 123);
      expect(onNewMessage).toHaveBeenCalledWith({
        type: 'log',
        content: 'test string 123',
        count: 1,
      });
    });
  });

  // 【補足】stderr: true のときは、UI に渡さず元の console.error（＝標準エラー出力）へ流す。
  // 標準出力をプログラムの出力専用に保つため（例: 非対話モードで結果をパイプに流すとき、ログが混ざらないように）。
  describe('when stderr is true', () => {
    it('should redirect warn and error to originalConsoleError', () => {
      // 【補足】patch() より前に console.error をスパイしておくと、ConsolePatcher が保存する「元の console.error」がこのスパイになる。
      const spyError = vi.spyOn(console, 'error').mockImplementation(() => {});
      patcher = new ConsolePatcher({ debugMode: false, stderr: true });
      patcher.patch();

      console.warn('test warn');
      expect(spyError).toHaveBeenCalledWith('test warn');

      console.error('test error');
      expect(spyError).toHaveBeenCalledWith('test error');
    });

    it('should redirect log and info to originalConsoleError when debugMode is true', () => {
      const spyError = vi.spyOn(console, 'error').mockImplementation(() => {});
      patcher = new ConsolePatcher({ debugMode: true, stderr: true });
      patcher.patch();

      console.log('test log');
      expect(spyError).toHaveBeenCalledWith('test log');

      console.info('test info');
      expect(spyError).toHaveBeenCalledWith('test info');
    });

    it('should ignore debug when debugMode is false', () => {
      const spyError = vi.spyOn(console, 'error').mockImplementation(() => {});
      patcher = new ConsolePatcher({ debugMode: false, stderr: true });
      patcher.patch();

      console.debug('test debug');
      expect(spyError).not.toHaveBeenCalled();
    });

    it('should redirect debug to originalConsoleError when debugMode is true', () => {
      const spyError = vi.spyOn(console, 'error').mockImplementation(() => {});
      patcher = new ConsolePatcher({ debugMode: true, stderr: true });
      patcher.patch();

      console.debug('test debug');
      expect(spyError).toHaveBeenCalledWith('test debug');
    });
  });
});
