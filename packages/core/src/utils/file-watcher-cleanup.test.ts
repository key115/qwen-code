/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: file-watcher-cleanup.ts（closeFileWatcher / prepareFileWatchersForProcessExit）
// の単体テスト。macOS ではプロセス終了時に watcher.close() を呼ぶとネイティブの FSEvents 再構築で
// 終了処理がブロックされるため、終了直前フラグが立っていれば close せずリスナー解除だけにする、という
// 振る舞いを OS ごとに検証する。実際の chokidar は使わず、EventEmitter に close() を生やした
// 偽の watcher（モック）で代用している。
// 【補足】file-watcher-cleanup.ts はモジュールスコープ変数 exitingProcess（Java の static フィールド相当）
// を持つため、テスト間で状態が漏れないよう beforeEach で vi.resetModules() し、各テストで
// await import(...) により毎回まっさらなモジュールを読み込み直している。
describe('file watcher cleanup', () => {
  const platform = process.platform;

  // 【補足】process.platform は読み取り専用プロパティなので Object.defineProperty で上書きし、
  // 既定では macOS（darwin）として振る舞わせる。afterEach で元の値に戻す。
  beforeEach(() => {
    vi.resetModules();
    Object.defineProperty(process, 'platform', { value: 'darwin' });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
  });

  // 【補足】終了フラグを立てていない通常時は、macOS でも close() がそのまま呼ばれ、
  // close() が返した Promise がそのまま返る（呼び出し側が完了を待てる）ことを確認する。
  it('closes watchers normally before final process exit', async () => {
    const { closeFileWatcher } = await import('./file-watcher-cleanup.js');
    // 【補足】`let finish!:` の `!` は確定代入アサーション。Promise コンストラクタ内で代入されることを
    // コンパイラに伝え、「未初期化のまま使用」エラーを抑止する（TypeScript 固有の構文）。
    let finish!: () => void;
    const closed = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const watcher = Object.assign(new EventEmitter(), {
      close: vi.fn(() => closed),
    });

    expect(closeFileWatcher(watcher)).toBe(closed);
    expect(watcher.close).toHaveBeenCalledOnce();
    finish();
    await closed;
  });

  // 【補足】macOS で終了準備後は次を検証する:
  // 1. close() は一切呼ばれない（呼ばれたら例外を投げるモックで検知）
  // 2. 'all' / 'change' のリスナーは外され、その後のファイル変更イベントは無視される
  // 3. 'error' リスナーは残る（遅れて来たエラーを握りつぶさない）
  // また prepareFileWatchersForProcessExit() を 2 回呼んでも問題ない（冪等）ことも兼ねて確認している。
  it('detaches events without entering a native close during macOS exit', async () => {
    const { closeFileWatcher, prepareFileWatchersForProcessExit } =
      await import('./file-watcher-cleanup.js');
    const onChange = vi.fn();
    const onError = vi.fn();
    const watcher = Object.assign(new EventEmitter(), {
      close: vi.fn(() => {
        throw new Error('Native close must not run during process exit');
      }),
    });
    watcher.on('all', onChange).on('change', onChange).on('error', onError);

    prepareFileWatchersForProcessExit();
    prepareFileWatchersForProcessExit();
    await closeFileWatcher(watcher);
    watcher.emit('all', 'change', 'settings.json');
    watcher.emit('change', 'rename', 'tasks.json');
    const error = new Error('Late watch error');
    watcher.emit('error', error);

    expect(watcher.close).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(error);
  });

  // 【補足】close をスキップする最適化は macOS 限定。Linux / Windows では終了準備後でも
  // 従来どおり close() が呼ばれることを確認する（他 OS でハンドルを閉じ忘れないための回帰防止）。
  it.each(['linux', 'win32'])(
    'still closes watchers on %s exit',
    async (os) => {
      Object.defineProperty(process, 'platform', { value: os });
      const { closeFileWatcher, prepareFileWatchersForProcessExit } =
        await import('./file-watcher-cleanup.js');
      const watcher = Object.assign(new EventEmitter(), {
        close: vi.fn(),
      });
      prepareFileWatchersForProcessExit();
      await closeFileWatcher(watcher);
      expect(watcher.close).toHaveBeenCalledOnce();
    },
  );

  // 【補足】(1) watcher が undefined（まだ作られていない）でも例外にならず resolve すること、
  // (2) close() が同期的に throw した場合はそのまま同期例外として伝わること、
  // (3) close() が reject した場合は返り値の Promise も同じエラーで reject すること、を確認する。
  // エラーを勝手に握りつぶさず呼び出し側（skill-manager.ts の .catch など）に委ねる設計の検証。
  it('preserves normal close failures and accepts an uninitialized watcher', async () => {
    const { closeFileWatcher } = await import('./file-watcher-cleanup.js');
    await expect(closeFileWatcher(undefined)).resolves.toBeUndefined();
    const error = new Error('Close failed');
    const watcher = Object.assign(new EventEmitter(), {
      close: vi.fn<() => void | Promise<void>>(() => {
        throw error;
      }),
    });
    expect(() => closeFileWatcher(watcher)).toThrow(error);
    watcher.close.mockImplementation(() => Promise.reject(error));
    await expect(closeFileWatcher(watcher)).rejects.toBe(error);
  });
});
