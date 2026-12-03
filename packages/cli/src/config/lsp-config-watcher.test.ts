/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { LspConfigWatcher } from './lsp-config-watcher.js';

// 【補足】このファイルの役割: lsp-config-watcher.ts の LspConfigWatcher の単体テスト。
// LspConfigWatcher はプロジェクトルートの .lsp.json（LSP サーバーの設定ファイル）を監視し、
// 内容が意味的に変わったとき（created / modified / deleted / invalid）にリスナーへ通知する。
// llm.tsx で生成され、通知を受けると LSP の実行状態を再読み込みする。
// 検証内容: 書式だけの変更や BOM の有無では通知しない、不正 JSON・読み込みエラーの通知、
// リスナー失敗時の再試行、デバウンス（短時間の重複イベントをまとめる）、停止時の後始末、
// ハングしたリスナーのタイムアウト。
//
// 【補足】モックの意図: chokidar（ファイル監視ライブラリ）の watch() を偽物に差し替え、
// on() で登録されたハンドラーを handlers に保存しておく。テストからハンドラーを直接呼べば、
// 実際のファイルシステムイベントを待たずに 'add' / 'change' を発生させられる。
// Keep chokidar fully in-process so watcher lifecycle tests can trigger file
// events deterministically without arming real filesystem watchers.
//
// 日本語
// chokidar を完全にプロセス内で扱い、監視のライフサイクルのテストで
// 実際のファイル監視を起動せず決まった順にファイルイベントを発生させる。
const chokidarMock = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => void>();
  const watcher = {
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      handlers.set(event, handler);
      return watcher;
    }),
    close: vi.fn(async () => {}),
  };
  return {
    handlers,
    watch: vi.fn(() => watcher),
    watcher,
  };
});

// 【補足】デバッグログの出力内容（info / warn）を検証するためのモック。
// vi.mock の中で core パッケージの createDebugLogger だけを差し替え、他は本物を使う。
const debugLoggerMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('chokidar', () => ({
  watch: chokidarMock.watch,
}));

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/qwen-code-core')>()),
  createDebugLogger: vi.fn(() => debugLoggerMock),
}));

// The watcher intentionally keeps its refresh pipeline private. These tests
// exercise it directly to cover semantic diffing and timeout behavior without
// waiting on real chokidar scheduling.
//
// 日本語
// 監視処理は更新の一連の処理を意図的に外部公開しない。
// ここではその処理を直接検証し、chokidar の実際のスケジューリングを待たずに
// 意味のある差分の検出とタイムアウト時の動作を確認する。
type TestableWatcher = {
  listener?: (event: unknown) => void | Promise<void>;
  handleChange(): Promise<void>;
  notifyListener(event: unknown): Promise<boolean>;
};

// 【補足】作成した一時ディレクトリを記録し、afterEach でまとめて削除する。
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-watcher-'));
  tempDirs.push(dir);
  return dir;
}

describe('LspConfigWatcher', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    chokidarMock.handlers.clear();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not create .lsp.json during construction', () => {
    const dir = makeTempDir();
    new LspConfigWatcher(dir);

    expect(fs.existsSync(path.join(dir, '.lsp.json'))).toBe(false);
  });

  // 【補足】handleChange() は private な処理だが、TestableWatcher 型にキャストして直接呼ぶ。
  // 1 回目の書き込みで 'created' を通知し、2 回目はインデントを変えただけ（内容は同じ）なので通知しない。
  // 書式の変更で LSP サーバーを無駄に再起動しないための挙動。
  it('notifies on create and suppresses formatting-only changes', async () => {
    const dir = makeTempDir();
    const watcher = new LspConfigWatcher(dir) as unknown as TestableWatcher;
    const listener = vi.fn();
    watcher.listener = listener;

    fs.writeFileSync(
      path.join(dir, '.lsp.json'),
      '{"typescript":{"command":"tsserver"}}',
    );
    await watcher.handleChange();
    expect(listener).toHaveBeenCalledWith({
      path: path.join(dir, '.lsp.json'),
      changeType: 'created',
    });
    expect(debugLoggerMock.info).toHaveBeenCalledWith(
      `LSP config changed: created ${path.join(dir, '.lsp.json')}`,
    );

    fs.writeFileSync(
      path.join(dir, '.lsp.json'),
      JSON.stringify({ typescript: { command: 'tsserver' } }, null, 2),
    );
    await watcher.handleChange();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('accepts a config saved with a UTF-8 BOM', async () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, '.lsp.json');
    const watcher = new LspConfigWatcher(dir) as unknown as TestableWatcher;
    const listener = vi.fn();
    watcher.listener = listener;

    fs.writeFileSync(configPath, '\uFEFF{"typescript":{"command":"tsserver"}}');
    await watcher.handleChange();
    expect(listener).toHaveBeenCalledWith({
      path: configPath,
      changeType: 'created',
    });

    // Dropping the BOM leaves the same config, so nothing is reloaded.
    //
    // 日本語
    // BOM を除いても設定の内容は同じなので、再読み込みは行わない。
    fs.writeFileSync(configPath, '{"typescript":{"command":"tsserver"}}');
    await watcher.handleChange();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  // Invalid JSON should be visible to the user, but it must not replace the
  // current runtime state. A later delete still needs to reconcile to empty.
  //
  // 日本語
  // 不正な JSON はユーザーに通知するが、現在の実行時の状態と
  // 置き換えてはいけない。その後に削除された場合は、空の状態を反映する。
  it('notifies invalid config and notifies on later deletion', async () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, '.lsp.json');
    fs.writeFileSync(configPath, '{"typescript":{"command":"tsserver"}}');
    const watcher = new LspConfigWatcher(dir) as unknown as TestableWatcher;
    const listener = vi.fn();
    watcher.listener = listener;

    fs.writeFileSync(configPath, '{');
    await watcher.handleChange();
    expect(listener).toHaveBeenCalledWith({
      path: configPath,
      changeType: 'invalid',
      error:
        'Invalid JSON in .lsp.json; existing LSP runtime state is unchanged.',
    });

    fs.unlinkSync(configPath);
    await watcher.handleChange();
    expect(listener).toHaveBeenCalledWith({
      path: configPath,
      changeType: 'deleted',
    });
  });

  // 【補足】.lsp.json という名前のディレクトリを作り、読み込みエラー（EISDIR）を起こす。
  // JSON の構文エラーとは別のメッセージで通知されることを確認する。
  it('reports read errors separately from invalid JSON', async () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, '.lsp.json');
    const watcher = new LspConfigWatcher(dir) as unknown as TestableWatcher;
    const listener = vi.fn();
    watcher.listener = listener;
    fs.mkdirSync(configPath);

    await watcher.handleChange();

    expect(listener).toHaveBeenCalledWith({
      path: configPath,
      changeType: 'invalid',
      error:
        'Failed to read .lsp.json; existing LSP runtime state is unchanged.',
    });
    expect(debugLoggerMock.warn).toHaveBeenCalledWith(
      'Failed to read .lsp.json:',
      expect.objectContaining({ code: 'EISDIR' }),
    );
  });

  // 【補足】1 回目のリスナー呼び出しを失敗（reject）させる。失敗した内容を「通知済み」と記録しないので、
  // 同じ内容のまま再度 handleChange() しても、もう一度通知される（再読み込みの再試行ができる）。
  it('retries the same config content when listener notification fails', async () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, '.lsp.json');
    const watcher = new LspConfigWatcher(dir) as unknown as TestableWatcher;
    const listener = vi
      .fn()
      .mockRejectedValueOnce(new Error('reload failed'))
      .mockResolvedValueOnce(undefined);
    watcher.listener = listener;

    fs.writeFileSync(configPath, '{"typescript":{"command":"tsserver"}}');
    await watcher.handleChange();
    await watcher.handleChange();

    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenNthCalledWith(1, {
      path: configPath,
      changeType: 'created',
    });
    expect(listener).toHaveBeenNthCalledWith(2, {
      path: configPath,
      changeType: 'created',
    });
  });

  // 【補足】vi.useFakeTimers() で setTimeout を偽の時計に置き換え、advanceTimersByTimeAsync() で
  // 時間を進める。add と change が立て続けに来ても、DEBOUNCE_MS 経過後に 1 回だけ通知される。
  it('debounces duplicate filesystem events', async () => {
    vi.useFakeTimers();
    const dir = makeTempDir();
    const configPath = path.join(dir, '.lsp.json');
    const watcher = new LspConfigWatcher(dir);
    const listener = vi.fn();
    watcher.startWatching(listener);
    const onAll = chokidarMock.handlers.get('all');
    expect(onAll).toBeDefined();

    fs.writeFileSync(configPath, '{"typescript":{"command":"tsserver"}}');
    onAll?.('add', configPath);
    onAll?.('change', configPath);
    await vi.advanceTimersByTimeAsync(LspConfigWatcher.DEBOUNCE_MS);

    expect(listener).toHaveBeenCalledTimes(1);
    await watcher.stopWatching();
  });

  // 【補足】1 回目の chokidar.watch() を例外にしても、警告ログを出すだけで、次の startWatching() で
  // 再度監視を開始できる（失敗状態のまま固まらない）。
  it('allows retrying startWatching after watcher initialization fails', async () => {
    const dir = makeTempDir();
    const watcher = new LspConfigWatcher(dir);
    const listener = vi.fn();

    chokidarMock.watch.mockImplementationOnce(() => {
      throw new Error('watch failed');
    });

    watcher.startWatching(listener);
    watcher.startWatching(listener);

    expect(chokidarMock.watch).toHaveBeenCalledTimes(2);
    expect(debugLoggerMock.warn).toHaveBeenCalledWith(
      `Failed to start LSP config watcher for ${dir}:`,
      expect.any(Error),
    );

    await watcher.stopWatching();
    expect(chokidarMock.watcher.close).toHaveBeenCalledOnce();
  });

  // 【補足】close() を保留中の Promise にして「停止処理の途中」を再現する。その間に来たイベントでは
  // リスナーを呼ばず、タイマーも残さない（getTimerCount() が 0）ことを確認する。
  it('ignores filesystem events after stopWatching begins', async () => {
    vi.useFakeTimers();
    const dir = makeTempDir();
    const configPath = path.join(dir, '.lsp.json');
    let resolveClose: (() => void) | undefined;
    chokidarMock.watcher.close.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveClose = resolve;
        }),
    );
    const watcher = new LspConfigWatcher(dir);
    const listener = vi.fn();
    watcher.startWatching(listener);
    const onAll = chokidarMock.handlers.get('all');
    expect(onAll).toBeDefined();

    const stopPromise = watcher.stopWatching();
    onAll?.('change', configPath);
    await vi.advanceTimersByTimeAsync(LspConfigWatcher.DEBOUNCE_MS);

    expect(listener).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    resolveClose?.();
    await stopPromise;
  });

  // 【補足】Node.js のタイマーは既定でプロセスの終了を引き止める。unref() されていれば、
  // デバウンス待ちのタイマーが残っていても CLI が終了できる。hasRef() が false であることを確認。
  it('unrefs the debounce timer', async () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, '.lsp.json');
    const watcher = new LspConfigWatcher(dir);
    watcher.startWatching(vi.fn());
    const onAll = chokidarMock.handlers.get('all');
    expect(onAll).toBeDefined();

    onAll?.('change', configPath);

    const refreshTimer = (
      watcher as unknown as { refreshTimer: NodeJS.Timeout | null }
    ).refreshTimer;
    expect(refreshTimer).toBeDefined();
    expect(refreshTimer?.hasRef()).toBe(false);

    await watcher.stopWatching();
  });

  // 【補足】リスナー（再読み込み処理）の実行中に stopWatching() しても、その完了を待ってから
  // 監視を閉じる（途中で打ち切って中途半端な状態を残さないため）。
  // await Promise.resolve() はマイクロタスクを 1 回進めて、まだ停止していないことを確かめるための待ち。
  it('waits for an active listener before stopping', async () => {
    vi.useFakeTimers();
    const dir = makeTempDir();
    const configPath = path.join(dir, '.lsp.json');
    let resolveListener: (() => void) | undefined;
    const listener = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveListener = resolve;
        }),
    );
    const watcher = new LspConfigWatcher(dir);
    watcher.startWatching(listener);
    const onAll = chokidarMock.handlers.get('all');
    expect(onAll).toBeDefined();

    fs.writeFileSync(configPath, '{"typescript":{"command":"tsserver"}}');
    onAll?.('add', configPath);
    await vi.advanceTimersByTimeAsync(LspConfigWatcher.DEBOUNCE_MS);
    expect(listener).toHaveBeenCalledTimes(1);

    let stopped = false;
    const stopPromise = watcher.stopWatching().then(() => {
      stopped = true;
    });
    await Promise.resolve();

    expect(stopped).toBe(false);
    expect(chokidarMock.watcher.close).not.toHaveBeenCalled();

    resolveListener?.();
    await stopPromise;

    expect(stopped).toBe(true);
    expect(chokidarMock.watcher.close).toHaveBeenCalledOnce();
  });

  // 【補足】「drain」は実行中の通知処理の完了を待つための Promise。リスナー実行中に次の変更が来ても、
  // 待つべき Promise が「何もしない」ものに置き換わらず、停止時に実行中のリスナーを正しく待つことを確認する。
  it('does not replace the active drain with a no-op drain', async () => {
    vi.useFakeTimers();
    const dir = makeTempDir();
    const configPath = path.join(dir, '.lsp.json');
    let resolveListener: (() => void) | undefined;
    const listener = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveListener = resolve;
        }),
    );
    const watcher = new LspConfigWatcher(dir);
    watcher.startWatching(listener);
    const onAll = chokidarMock.handlers.get('all');
    expect(onAll).toBeDefined();

    fs.writeFileSync(configPath, '{"typescript":{"command":"tsserver"}}');
    onAll?.('add', configPath);
    await vi.advanceTimersByTimeAsync(LspConfigWatcher.DEBOUNCE_MS);
    expect(listener).toHaveBeenCalledTimes(1);

    fs.writeFileSync(configPath, '{"typescript":{"command":"pyright"}}');
    onAll?.('change', configPath);
    await vi.advanceTimersByTimeAsync(LspConfigWatcher.DEBOUNCE_MS);

    let stopped = false;
    const stopPromise = watcher.stopWatching().then(() => {
      stopped = true;
    });
    await Promise.resolve();

    expect(stopped).toBe(false);
    resolveListener?.();
    await stopPromise;

    expect(stopped).toBe(true);
    expect(chokidarMock.watcher.close).toHaveBeenCalledOnce();
  });

  // Listener timeout is the isolation boundary between file watching and the
  // running CLI session: a hung reload callback should be logged and swallowed.
  //
  // 日本語
  // リスナーのタイムアウトはファイル監視を稼働中の CLI セッションから隔離する境界。
  // 再読み込みのコールバックが止まったら、ログに残し、以降の監視を妨げない。
  it('times out a hanging listener without throwing', async () => {
    vi.useFakeTimers();
    const dir = makeTempDir();
    const watcher = new LspConfigWatcher(dir) as unknown as TestableWatcher;
    watcher.listener = vi.fn(() => new Promise<void>(() => {}));

    const notifyPromise = watcher.notifyListener({
      path: path.join(dir, '.lsp.json'),
      changeType: 'modified',
    });
    await vi.advanceTimersByTimeAsync(LspConfigWatcher.LISTENER_TIMEOUT_MS);
    await expect(notifyPromise).resolves.toBe(false);

    expect(debugLoggerMock.warn).toHaveBeenCalledWith(
      'LSP config change listener error:',
      expect.any(Error),
    );
  });

  // 【補足】タイムアウトした後でリスナーが遅れて reject しても、未処理の Promise 拒否（unhandled rejection）
  // にならず、警告ログもタイムアウト時の 1 回だけであることを確認する。
  it('swallows listener rejection that arrives after timeout', async () => {
    vi.useFakeTimers();
    const dir = makeTempDir();
    const watcher = new LspConfigWatcher(dir) as unknown as TestableWatcher;
    let rejectListener: ((error: Error) => void) | undefined;
    watcher.listener = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectListener = reject;
        }),
    );

    const notifyPromise = watcher.notifyListener({
      path: path.join(dir, '.lsp.json'),
      changeType: 'modified',
    });
    await vi.advanceTimersByTimeAsync(LspConfigWatcher.LISTENER_TIMEOUT_MS);
    await expect(notifyPromise).resolves.toBe(false);

    rejectListener?.(new Error('late listener failure'));
    await Promise.resolve();

    expect(debugLoggerMock.warn).toHaveBeenCalledTimes(1);
    expect(debugLoggerMock.warn).toHaveBeenCalledWith(
      'LSP config change listener error:',
      expect.any(Error),
    );
  });
});
