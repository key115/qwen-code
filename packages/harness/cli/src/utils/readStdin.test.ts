/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, expect, it, beforeEach, afterEach } from 'vitest';
import { readStdin } from './readStdin.js';
import { runLogger } from '@qwen-code/core';

// 【補足】このファイルの役割: readStdin()（./readStdin.ts）の単体テスト。
// readStdin() はヘッドレス実行時（packages/harness/cli/src/headless/headlessSession.ts）に
// `echo "質問" | qwen` のようにパイプで渡された標準入力を文字列として読み込む関数。
// 実際の process.stdin は使わず、イベント（readable / end / error）を手動で発火できる
// モックに差し替えて、次の挙動を検証する:
//   1. 複数チャンクの連結  2. 空入力  3. 入力が来ない場合の 500ms タイムアウト
//   4. 最大サイズ（8MB）超過時の切り詰め  5. エラー時の reject
// 【補足】vi.mock() は Java の Mockito と違い、import 自体を差し替える（モジュールモック）。
// ここでは警告ログ runLogger.warn が呼ばれたかを検証するためだけに core をモックしている。
vi.mock('@qwen-code/core', () => ({
  runLogger: {
    warn: vi.fn(),
  },
}));

// Mock process.stdin
// process.stdin をモックにする。
// 【補足】readStdin() が使う process.stdin のメソッドだけを持つ最小限のフェイク。
// on() に渡されたハンドラーは beforeEach で変数に保存し、テストから直接呼び出して
// 「データが届いた」「入力が終わった」などの状況を再現する。
const mockStdin = {
  setEncoding: vi.fn(),
  read: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
  destroy: vi.fn(),
  listeners: vi.fn().mockReturnValue([]),
  listenerCount: vi.fn().mockReturnValue(0),
};

describe('readStdin', () => {
  let originalStdin: typeof process.stdin;
  let onReadableHandler: () => void;
  let onEndHandler: () => void;
  let onErrorHandler: (err: Error) => void;

  beforeEach(() => {
    vi.clearAllMocks();
    originalStdin = process.stdin;

    // Replace process.stdin with our mock
    // process.stdin をモックに置き換える。
    Object.defineProperty(process, 'stdin', {
      value: mockStdin,
      writable: true,
      configurable: true,
    });

    // Capture event handlers
    // イベントハンドラーを取得する。
    mockStdin.on.mockImplementation(
      (event: string, handler: (...args: unknown[]) => void) => {
        if (event === 'readable') onReadableHandler = handler as () => void;
        if (event === 'end') onEndHandler = handler as () => void;
        if (event === 'error') onErrorHandler = handler as (err: Error) => void;
      },
    );
    mockStdin.listeners.mockReturnValue([]);
    mockStdin.listenerCount.mockReturnValue(0);
  });

  // 【補足】process.stdin はグローバルなので、他のテストへ影響しないよう必ず元に戻す。
  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(process, 'stdin', {
      value: originalStdin,
      writable: true,
      configurable: true,
    });
  });

  // 【補足】read() が null を返すまでループして、届いたチャンクをすべて連結することを確認する。
  it('should read and accumulate data from stdin', async () => {
    mockStdin.read
      .mockReturnValueOnce('I love ')
      .mockReturnValueOnce('Gemini!')
      .mockReturnValueOnce(null);

    const promise = readStdin();

    // Trigger readable event
    // readable イベントを発生させる。
    onReadableHandler();

    // Trigger end to resolve
    // end イベントを発生させて Promise を解決する。
    onEndHandler();

    await expect(promise).resolves.toBe('I love Gemini!');
  });

  // 【補足】何も入力されずに end が来た場合は空文字列で解決（resolve）することを確認する。
  it('should handle empty stdin input', async () => {
    mockStdin.read.mockReturnValue(null);

    const promise = readStdin();

    // Trigger end immediately
    // 直ちに end を発生させる。
    onEndHandler();

    await expect(promise).resolves.toBe('');
  });

  // Emulate terminals where stdin is not TTY (eg: git bash)
  // Git Bash など、stdin が TTY ではない端末を再現する。
  // 【補足】入力が一切届かないと end も来ず永久に待ってしまうため、実装は 500ms のタイマーで
  // 打ち切る。vi.useFakeTimers() で偽の時計に切り替え、実際に 500ms 待たずに検証する。
  it('should timeout and resolve with empty string when no input is available', async () => {
    vi.useFakeTimers();

    const promise = readStdin();

    // Fast-forward past the timeout (to run test faster)
    // テストを短縮するため、タイムアウトを過ぎるまで時計を進める。
    vi.advanceTimersByTime(500);

    await expect(promise).resolves.toBe('');

    vi.useRealTimers();
  });

  // 【補足】最初のデータが届いた時点でタイムアウト用タイマーを 1 回だけ解除することを確認する。
  // 解除しないと、データ受信中にタイムアウトが発火して途中で読み取りが終わってしまう。
  it('should clear timeout once when data is received and resolve with data', async () => {
    const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');
    mockStdin.read
      .mockReturnValueOnce('chunk1')
      .mockReturnValueOnce('chunk2')
      .mockReturnValueOnce(null);

    const promise = readStdin();

    // Trigger readable event
    // readable イベントを発生させる。
    onReadableHandler();

    expect(clearTimeoutSpy).toHaveBeenCalledOnce();

    // Trigger end to resolve
    // end イベントを発生させて Promise を解決する。
    onEndHandler();

    await expect(promise).resolves.toBe('chunk1chunk2');
  });

  // 【補足】8MB を超える入力は上限で切り詰め、警告ログを出し、stdin を destroy して
  // 以降の読み取りを止めることを確認する（巨大入力によるメモリ枯渇の防止）。
  it('should truncate input if it exceeds MAX_STDIN_SIZE', async () => {
    const MAX_STDIN_SIZE = 8 * 1024 * 1024;
    const largeChunk = 'a'.repeat(MAX_STDIN_SIZE + 100);
    mockStdin.read.mockReturnValueOnce(largeChunk).mockReturnValueOnce(null);

    const promise = readStdin();
    onReadableHandler();

    await expect(promise).resolves.toBe('a'.repeat(MAX_STDIN_SIZE));
    expect(runLogger.warn).toHaveBeenCalledWith(
      `Warning: stdin input truncated to ${MAX_STDIN_SIZE} bytes.`,
    );
    expect(mockStdin.destroy).toHaveBeenCalled();
  });

  // 【補足】stdin で error イベントが起きたら Promise を reject してエラーを呼び出し元へ伝えることを確認する。
  it('should handle stdin error', async () => {
    const promise = readStdin();
    const error = new Error('stdin error');
    onErrorHandler(error);
    await expect(promise).rejects.toThrow('stdin error');
  });
});
