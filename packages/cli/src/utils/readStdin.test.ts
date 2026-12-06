/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, expect, it, beforeEach, afterEach } from 'vitest';
import { readStdin } from './readStdin.js';

// 【補足】このファイルの役割: readStdin.ts の readStdin() の単体テスト。
// readStdin() はパイプで渡された標準入力（例: `cat file | qwen -p "要約して"`）を文字列として読み切る関数で、
// packages/cli/src/llm.tsx の起動処理から呼ばれる。入力が来ない端末向けのタイムアウトと、
// 巨大入力を防ぐ 8 MiB のサイズ上限を持つ。
// 実際の stdin は使わず、process.stdin を on/read などを持つモックオブジェクトに差し替え、
// 登録されたイベントハンドラーをテストから直接呼んでデータ到着を再現する。

// Mock process.stdin
//
// 日本語
// process.stdin をモックする。
const mockStdin = {
  setEncoding: vi.fn(),
  read: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
  destroy: vi.fn(),
};

describe('readStdin', () => {
  let originalStdin: typeof process.stdin;
  let onReadableHandler: () => void;
  let onEndHandler: () => void;

  beforeEach(() => {
    vi.clearAllMocks();
    originalStdin = process.stdin;

    // Replace process.stdin with our mock
    //
    // 日本語
    // process.stdin をモックに置き換える。
    Object.defineProperty(process, 'stdin', {
      value: mockStdin,
      writable: true,
      configurable: true,
    });

    // Capture event handlers
    //
    // 日本語
    // イベントハンドラーを取得する。
    mockStdin.on.mockImplementation((event: string, handler: () => void) => {
      if (event === 'readable') onReadableHandler = handler;
      if (event === 'end') onEndHandler = handler;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(process, 'stdin', {
      value: originalStdin,
      writable: true,
      configurable: true,
    });
  });

  // 【補足】readable イベントで read() が null を返すまで読み続け、チャンクを連結すること。
  it('should read and accumulate data from stdin', async () => {
    mockStdin.read
      .mockReturnValueOnce('I love ')
      .mockReturnValueOnce('Gemini!')
      .mockReturnValueOnce(null);

    const promise = readStdin();

    // Trigger readable event
    //
    // 日本語
    // readable イベントを発生させる。
    onReadableHandler();

    // Trigger end to resolve
    //
    // 日本語
    // end イベントを発生させて Promise を解決する。
    onEndHandler();

    await expect(promise).resolves.toBe('I love Gemini!');
  });

  // 【補足】何も入力が無く end になった場合は空文字列で解決すること。
  it('should handle empty stdin input', async () => {
    mockStdin.read.mockReturnValue(null);

    const promise = readStdin();

    // Trigger end immediately
    //
    // 日本語
    // end イベントをすぐ発生させる。
    onEndHandler();

    await expect(promise).resolves.toBe('');
  });

  // Emulate terminals where stdin is not TTY (eg: git bash)
  //
  // 日本語
  // Git Bash など、stdin が TTY ではない端末を再現する。
  it('should timeout and resolve with empty string when no input is available', async () => {
    vi.useFakeTimers();

    const promise = readStdin();

    // Fast-forward past the timeout (to run test faster)
    //
    // 日本語
    // テストを短縮するため、タイムアウトを過ぎるまで時計を進める。
    vi.advanceTimersByTime(500);

    await expect(promise).resolves.toBe('');

    vi.useRealTimers();
  });

  // 【補足】データが届いたらタイムアウトを解除する（以後は end まで待つ）こと。
  // 複数チャンクが届いても clearTimeout は 1 回だけ。
  it('should clear timeout once when data is received and resolve with data', async () => {
    const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');
    mockStdin.read
      .mockReturnValueOnce('chunk1')
      .mockReturnValueOnce('chunk2')
      .mockReturnValueOnce(null);

    const promise = readStdin();

    // Trigger readable event
    //
    // 日本語
    // readable イベントを発生させる。
    onReadableHandler();

    expect(clearTimeoutSpy).toHaveBeenCalledOnce();

    // Trigger end to resolve
    //
    // 日本語
    // end イベントを発生させて Promise を解決する。
    onEndHandler();

    await expect(promise).resolves.toBe('chunk1chunk2');
  });

  // 【補足】上限は文字数ではなく UTF-8 のバイト数で判定すること。絵文字 '😀' は 4 バイトなので、
  // 上限ちょうどまでで切り捨て、stdin を destroy し、stderr に警告を出すことを確認する。
  // 文字の途中で切れて文字化けしないことも、期待値が絵文字の繰り返しであることで確認している。
  it('should enforce the stdin limit by UTF-8 byte size', async () => {
    const originalWrite = process.stderr.write.bind(process.stderr);
    const stderrSpy = vi.fn(() => true);
    (process.stderr as { write: unknown }).write = stderrSpy;

    const maxStdinSize = 8 * 1024 * 1024;
    const input = '😀'.repeat(maxStdinSize / 4 + 1);
    mockStdin.read.mockReturnValueOnce(input).mockReturnValueOnce(null);

    try {
      const promise = readStdin();

      onReadableHandler();

      const result = await promise;
      expect(Buffer.byteLength(result, 'utf8')).toBe(maxStdinSize);
      expect(result).toBe('😀'.repeat(maxStdinSize / 4));
      expect(mockStdin.destroy).toHaveBeenCalledOnce();
      expect(stderrSpy).toHaveBeenCalledWith(
        `Warning: stdin input truncated to ${maxStdinSize} bytes.\n`,
      );
    } finally {
      (process.stderr as { write: typeof originalWrite }).write = originalWrite;
    }
  });
});
