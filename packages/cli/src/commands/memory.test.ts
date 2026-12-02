/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import yargs from 'yargs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { memoryCommand } from './memory.js';

// 【補足】このファイルの役割: `qwen memory import codex`（packages/cli/src/commands/memory.ts の memoryCommand）の
// ユニットテスト。実際に yargs でパースし、次を検証する。
// - bare / safe モードでは --apply（LLM 統合と書き込み）を拒否すること
// - 不正な取り込み元・重複した --source を拒否すること
// - 標準出力の書き込み完了（flush）を待ってから処理を終えること、読み手が去った場合（EPIPE）に失敗しないこと
// 一時ディレクトリに合成の MEMORY.md を置き、プレビュー経路のみを動かす（モデル呼び出しは発生しない）。

// 【補足】コマンド（ignoreBrokenPipe 経由）が process.stdout/stderr に 'error' リスナーを追加するため、
// テスト前のリスナー一覧を記録し、テスト後に増えた分だけ取り除いて他のテストへ影響しないようにする。
let stdoutListeners: ReturnType<typeof process.stdout.listeners>;
let stderrListeners: ReturnType<typeof process.stderr.listeners>;
beforeEach(() => {
  stdoutListeners = process.stdout.listeners('error');
  stderrListeners = process.stderr.listeners('error');
});
afterEach(() => {
  for (const listener of process.stdout.listeners('error'))
    if (!stdoutListeners.includes(listener))
      process.stdout.removeListener(
        'error',
        listener as (error: Error) => void,
      );
  for (const listener of process.stderr.listeners('error'))
    if (!stderrListeners.includes(listener))
      process.stderr.removeListener(
        'error',
        listener as (error: Error) => void,
      );
});

// 【補足】yargs の .fail() に渡すハンドラー。既定ではエラー時にプロセスを終了するので、
// 代わりに例外を投げて rejects.toThrow() で検証できるようにする。
const fail = (message: string, error?: Error) => {
  throw error ?? new Error(message);
};

// 【補足】Codex のメモリーディレクトリを模した一時ディレクトリ（MEMORY.md 1 件）を作るヘルパー。
async function codexDir(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-mem-'));
  await fs.writeFile(
    path.join(directory, 'MEMORY.md'),
    '# Topic\ncwd: /synthetic/project\nA durable fact.\n',
  );
  return directory;
}

// 【補足】bare / safe モードでは --apply を、取り込み元の読み込みや認証より前に拒否する。
// 安全モードで外部データを読んだりモデルを呼んだりしないための早期チェックの検証。
it.each(['bare', 'safe-mode'])(
  'rejects confirmed import in %s before reading sources or authenticating',
  async (flag) => {
    await expect(
      yargs([`--${flag}`, 'memory', 'import', 'codex', '--apply'])
        .option(flag, { type: 'boolean' })
        .command(memoryCommand)
        .exitProcess(false)
        .fail(fail)
        .parseAsync(),
    ).rejects.toThrow('unavailable in bare or safe mode');
  },
);

it('rejects an unknown import source instead of running the Codex importer', async () => {
  // yargs reports the positional choice mismatch by throwing synchronously
  // out of fail(), before parseAsync() returns a promise.
  // yargs は位置引数が選択肢に一致しないと、parseAsync() が Promise を返す前に fail() から同期的に例外を出す。
  await expect(
    (async () =>
      yargs(['memory', 'import', 'claude'])
        .command(memoryCommand)
        .exitProcess(false)
        .fail(fail)
        .parseAsync())(),
  ).rejects.toThrow(/Invalid values/);
});

// 【補足】--source を 2 回指定すると yargs は配列にする。それを黙って既定ディレクトリ扱いにせず、エラーにすること。
it('rejects a repeated --source instead of importing the default directory', async () => {
  const first = await codexDir();
  const second = await codexDir();
  await expect(
    yargs(['memory', 'import', 'codex', '--source', first, '--source', second])
      .command(memoryCommand)
      .exitProcess(false)
      .fail(fail)
      .parseAsync(),
  ).rejects.toThrow(/single --source/);
});

// 【補足】process.stdout.write をモックし、書き込みコールバックへ EPIPE エラーを渡して「読み手が去った」状況を再現する。
// コマンドが例外で終わらないこと、後から 'error' イベントが来ても例外にならないこと（ignoreBrokenPipe）、
// stdout を destroy することを確認する。
it('resolves the flushed write when the reader has already left (EPIPE)', async () => {
  const directory = await codexDir();
  const destroy = vi
    .spyOn(process.stdout, 'destroy')
    .mockReturnValue(process.stdout);
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((
    chunk: unknown,
    a?: unknown,
    b?: unknown,
  ) => {
    const callback = (typeof a === 'function' ? a : b) as
      | ((error?: Error) => void)
      | undefined;
    if (callback) {
      const error = new Error('write EPIPE') as NodeJS.ErrnoException;
      error.code = 'EPIPE';
      callback(error);
    }
    return true;
  }) as typeof process.stdout.write);
  try {
    // A departed reader must not turn an already-committed result into an
    // exit-1 crash: the EPIPE write resolves instead of rejecting.
    // 読み手がすでに閉じていても確定済みの結果を終了コード1の異常終了にしない。
    // EPIPE が出た書き込みは拒否せずに完了させる。
    await yargs(['memory', 'import', 'codex', '--source', directory, '--json'])
      .command(memoryCommand)
      .exitProcess(false)
      .fail(fail)
      .parseAsync();
    expect(() =>
      process.stdout.emit(
        'error',
        Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }),
      ),
    ).not.toThrow();
    expect(destroy).toHaveBeenCalled();
  } finally {
    spy.mockRestore();
    destroy.mockRestore();
  }
});

// 【補足】以下 2 件: write のコールバックを溜めておき、呼ぶまでコマンドが完了しない（settled が false のまま）ことで、
// 「書き込み完了を await してから終わる」ことを検証する。パイプ出力が途中で切れるのを防ぐための挙動。
// unflushedWrites はコールバック無し（完了を待たない）書き込みの数で、0 であるべき。
it('flushes the human-readable preview before completing', async () => {
  const directory = await codexDir();
  const callbacks: Array<() => void> = [];
  let unflushedWrites = 0;
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((
    chunk: unknown,
    a?: unknown,
    b?: unknown,
  ) => {
    const callback = (typeof a === 'function' ? a : b) as
      | (() => void)
      | undefined;
    if (callback) callbacks.push(callback);
    else unflushedWrites++;
    return true;
  }) as typeof process.stdout.write);
  let settled = false;
  try {
    const parsing = yargs(['memory', 'import', 'codex', '--source', directory])
      .command(memoryCommand)
      .exitProcess(false)
      .fail(fail)
      .parseAsync()
      .then(() => {
        settled = true;
      });
    await vi.waitFor(() =>
      expect(callbacks.length + unflushedWrites).toBeGreaterThan(0),
    );
    expect(settled).toBe(false);
    expect(unflushedWrites).toBe(0);
    for (const callback of callbacks) callback();
    await parsing;
  } finally {
    spy.mockRestore();
  }
});

it('flushes the --json preview envelope before completing', async () => {
  const directory = await codexDir();
  const callbacks: Array<() => void> = [];
  let unflushedWrites = 0;
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((
    chunk: unknown,
    a?: unknown,
    b?: unknown,
  ) => {
    const callback = (typeof a === 'function' ? a : b) as
      | (() => void)
      | undefined;
    if (callback) callbacks.push(callback);
    else unflushedWrites++;
    return true;
  }) as typeof process.stdout.write);
  let settled = false;
  try {
    const parsing = yargs([
      'memory',
      'import',
      'codex',
      '--source',
      directory,
      '--json',
    ])
      .command(memoryCommand)
      .exitProcess(false)
      .fail(fail)
      .parseAsync()
      .then(() => {
        settled = true;
      });
    await vi.waitFor(() =>
      expect(callbacks.length + unflushedWrites).toBeGreaterThan(0),
    );
    expect(settled).toBe(false);
    for (const callback of callbacks) callback();
    await parsing;
  } finally {
    spy.mockRestore();
  }
});
