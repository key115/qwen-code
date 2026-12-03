/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

// 【補足】このファイルの役割: シェルモード（入力欄で `!` から始めるシェルコマンド実行）の
// コマンド履歴を管理するフック useShellHistory（./useShellHistory.ts）の単体テスト。
// - 呼び出し元: packages/cli/src/ui/components/InputPrompt.tsx（上下キーで過去のシェルコマンドを呼び出す）。
// - 履歴はプロジェクトごとのファイル（Storage.getHistoryFilePath()）に保存される。
//   読み込み時は「新しい順」、ファイルには「古い順の JSON 配列」で書き込む。
//   旧形式（1 行 1 コマンドのテキスト）も読めることを確認している。
// - 実ファイル（OS の一時ディレクトリ）に読み書きし、追記処理 appendShellHistoryFile を
//   「本物を呼ぶスパイ」にして、書き込みの直列化・別ファイルの並行性・終了時の書き込み待ち
//   （runExitCleanup）を検証する。

import { renderHook, act, waitFor } from '@testing-library/react';
import { useShellHistory } from './useShellHistory.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import type { Storage } from '@qwen-code/qwen-code-core';
import { appendShellHistoryFile } from '../../utils/shell-history-file.js';
import {
  _resetCleanupFunctionsForTest,
  runExitCleanup,
} from '../../utils/cleanup.js';

// 【補足】vi.mock のファクトリから参照するためのテスト用の入れ物（vi.hoisted で先に作る）。
// realAppend には本物の appendShellHistoryFile を保存し、テストで「止めてから本物を呼ぶ」実装を作るのに使う。
// error はロガーの error をスパイして、失敗がログに出たことを確認するために使う。
const testDoubles = vi.hoisted(() => ({
  realAppend: undefined as typeof appendShellHistoryFile | undefined,
  error: vi.fn(),
}));

// 【補足】appendShellHistoryFile を「中身は本物のまま呼び出しを記録する」vi.fn でくるむ。
// テストごとに mockImplementationOnce で一時的に挙動（待機など）を差し込める。
vi.mock('../../utils/shell-history-file.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/shell-history-file.js')>();
  testDoubles.realAppend = actual.appendShellHistoryFile;
  return {
    ...actual,
    appendShellHistoryFile: vi.fn(actual.appendShellHistoryFile),
  };
});

// 【補足】core はこのフックが使う最小限（isNodeError、ロガー、Storage の型）だけを差し替える。
// core 全体を読み込まずに済み、ロガーの error 呼び出しをテストから観測できる。
vi.mock('@qwen-code/qwen-code-core', () => ({
  isNodeError: (err: unknown): err is NodeJS.ErrnoException =>
    typeof err === 'object' && err !== null && 'code' in err,
  createDebugLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: testDoubles.error,
  }),
  Storage: class {},
}));

const PROJECT_ROOT = '/test/project';
let historyFilePath: string;
let historyStorage: Storage;
let scratchDir: string;

// 【補足】テスト用の一時ファイルを指す Storage で useShellHistory を呼ぶヘルパー。
function useTestShellHistory() {
  return useShellHistory(PROJECT_ROOT, historyStorage);
}

async function readPersistedHistory(): Promise<string[]> {
  return JSON.parse(await fs.readFile(historyFilePath, 'utf8')) as string[];
}

// 【補足】書き込みは非同期なので、waitFor で「ファイル内容が期待値になるまで」繰り返し確認する。
async function expectPersistedHistory(expected: string[]) {
  await waitFor(async () => {
    expect(await readPersistedHistory()).toEqual(expected);
  });
}

describe('useShellHistory', () => {
  // 【補足】各テストごとに専用の一時ディレクトリを作り、履歴ファイルの置き場所にする。
  // 終了時処理の登録（cleanup.ts）もリセットし、前のテストの登録が残らないようにする。
  beforeEach(async () => {
    vi.clearAllMocks();
    _resetCleanupFunctionsForTest();
    scratchDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-tui-shell-history-'),
    );
    historyFilePath = path.join(scratchDir, 'shell_history');
    historyStorage = {
      getHistoryFilePath: () => historyFilePath,
    } as unknown as Storage;
  });

  afterEach(async () => {
    await fs.rm(scratchDir, { recursive: true, force: true });
  });

  it('should initialize and read the history file from the correct path', async () => {
    await fs.writeFile(historyFilePath, 'cmd1\ncmd2');
    const { result } = renderHook(() => useTestShellHistory());

    await waitFor(() => {
      expect(result.current.history).toEqual(['cmd2', 'cmd1']);
    });

    let command: string | null = null;
    act(() => {
      command = result.current.getPreviousCommand();
    });

    // History is loaded newest-first: ['cmd2', 'cmd1']
    //
    // 日本語
    // 履歴は ['cmd2', 'cmd1'] のように新しい順に読み込まれます。
    expect(command).toBe('cmd2');
  });

  // 【補足】まず既存ファイルで読み込んだ後、存在しないファイルを指す Storage に切り替える。
  // 前の履歴が残らず空になること、読むだけでファイルを勝手に作らないこと（ENOENT のまま）を確認する。
  it('should handle a nonexistent history file gracefully', async () => {
    const existingFile = path.join(scratchDir, 'existing-history');
    await fs.writeFile(existingFile, 'existing');
    const existingStorage = {
      getHistoryFilePath: () => existingFile,
    } as unknown as Storage;
    const { result, rerender } = renderHook(
      ({ storage }) => useShellHistory(PROJECT_ROOT, storage),
      { initialProps: { storage: existingStorage } },
    );
    await waitFor(() => expect(result.current.history).toEqual(['existing']));

    rerender({ storage: historyStorage });
    await waitFor(() => expect(result.current.history).toEqual([]));

    let command: string | null = null;
    act(() => {
      command = result.current.getPreviousCommand();
    });

    expect(command).toBe(null);
    await expect(fs.access(historyFilePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】同じファイルへの連続追加が直列化（前の書き込み完了を待ってから次を書く）されることを検証する。
  // 1 回目の追記を firstWaiting で止めておき、その間に 2 回目を追加しても append がまだ 1 回しか
  // 呼ばれないことを確認する。並行に書くと読み込み→追記→保存が交錯し、コマンドが失われうるため。
  it('serializes rapid additions on the real write path', async () => {
    await fs.writeFile(historyFilePath, 'seed');
    const append = vi.mocked(appendShellHistoryFile);
    let releaseFirst!: () => void;
    const firstWaiting = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    append.mockImplementationOnce(async (file, command) => {
      await firstWaiting;
      return testDoubles.realAppend!(file, command);
    });
    const { result } = renderHook(() => useTestShellHistory());
    await waitFor(() => expect(result.current.history).toEqual(['seed']));

    act(() => result.current.addCommandToHistory('first'));
    await waitFor(() => expect(append).toHaveBeenCalledTimes(1));
    act(() => result.current.addCommandToHistory('second'));
    try {
      expect(append).toHaveBeenCalledTimes(1);
    } finally {
      releaseFirst();
      await waitFor(() => expect(append).toHaveBeenCalledTimes(2));
      await Promise.allSettled(append.mock.results.map((entry) => entry.value));
    }
    await expectPersistedHistory(['seed', 'first', 'second']);
  });

  // 【補足】直列化はファイル単位であることを検証する。ファイル A への書き込みが止まっていても、
  // 別のファイル B（例: 別プロジェクトに切り替えた後）への書き込みは待たされずに完了する。
  it('does not block a different file while one append is pending', async () => {
    await fs.writeFile(historyFilePath, 'seed-a');
    const otherFile = path.join(scratchDir, 'other_history');
    await fs.writeFile(otherFile, 'seed-b');
    const otherStorage = {
      getHistoryFilePath: () => otherFile,
    } as unknown as Storage;
    const append = vi.mocked(appendShellHistoryFile);
    let releaseFirst!: () => void;
    const firstWaiting = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    append.mockImplementationOnce(async (file, command) => {
      await firstWaiting;
      return testDoubles.realAppend!(file, command);
    });
    const { result, rerender, unmount } = renderHook(
      ({ storage }: { storage: Storage }) =>
        useShellHistory(PROJECT_ROOT, storage),
      { initialProps: { storage: historyStorage } },
    );
    await waitFor(() => expect(result.current.history).toEqual(['seed-a']));
    try {
      act(() => result.current.addCommandToHistory('first-a'));
      await waitFor(() => expect(append).toHaveBeenCalledOnce());

      rerender({ storage: otherStorage });
      await waitFor(() => expect(result.current.history).toEqual(['seed-b']));
      act(() => result.current.addCommandToHistory('second-b'));
      await waitFor(async () => {
        expect(JSON.parse(await fs.readFile(otherFile, 'utf8'))).toEqual([
          'seed-b',
          'second-b',
        ]);
      });
    } finally {
      releaseFirst();
      unmount();
    }
    await expectPersistedHistory(['seed-a', 'first-a']);
  });

  // 【補足】通常ファイルの「下」にパスを作る（ファイルをディレクトリ扱いする）ことで、読み書きを必ず失敗させる。
  // 失敗はロガーに記録されるだけで、未処理の Promise 拒否（unhandled rejection）として
  // プロセスを落とさないことを確認する。
  it('logs asynchronous append failures without an unhandled rejection', async () => {
    await fs.writeFile(historyFilePath, 'ordinary file');
    historyFilePath = path.join(historyFilePath, 'shell_history');
    const { result } = renderHook(() => useTestShellHistory());
    await waitFor(() =>
      expect(testDoubles.error).toHaveBeenCalledWith(
        'Error reading history:',
        expect.any(Error),
      ),
    );

    act(() => result.current.addCommandToHistory('cannot persist'));
    await waitFor(() =>
      expect(testDoubles.error).toHaveBeenCalledWith(
        'Error writing shell history:',
        expect.any(Error),
      ),
    );
  });

  // 【補足】CLI 終了時の後始末（runExitCleanup）が、保留中の履歴書き込みの完了を待つことを検証する。
  // フックがアンマウント済みでも待つ。待たないと、終了直前に実行したコマンドが履歴に残らない。
  // _testPerFnTimeoutMs などはテスト用に短くしたタイムアウト。
  it('drains queued writes during exit even after the hook unmounts', async () => {
    await fs.writeFile(historyFilePath, 'seed');
    const append = vi.mocked(appendShellHistoryFile);
    let releaseFirst!: () => void;
    const firstWaiting = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    append.mockImplementationOnce(async (file, command) => {
      await firstWaiting;
      return testDoubles.realAppend!(file, command);
    });
    const { result, unmount } = renderHook(() => useTestShellHistory());
    await waitFor(() => expect(result.current.history).toEqual(['seed']));
    act(() => result.current.addCommandToHistory('before exit'));
    await waitFor(() => expect(append).toHaveBeenCalledTimes(1));
    unmount();

    let completed = false;
    const cleanup = runExitCleanup({
      _testPerFnTimeoutMs: 50,
      _testOverallTimeoutMs: 200,
    }).then(() => {
      completed = true;
    });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(completed).toBe(false);
    } finally {
      releaseFirst();
      await cleanup;
    }
    await expect(readPersistedHistory()).resolves.toEqual([
      'seed',
      'before exit',
    ]);
  });

  // 【補足】終了時の後始末の実行中に、別ファイルへの書き込みが新たに積まれた場合も、
  // それが終わるまで後始末が完了しないこと（両ファイルとも最後まで書かれること）を検証する。
  it('drains a second file appended while exit cleanup is running', async () => {
    const firstFile = historyFilePath;
    const secondFile = path.join(scratchDir, 'second-shell-history');
    await fs.writeFile(firstFile, 'seed-a');
    await fs.writeFile(secondFile, 'seed-b');
    const append = vi.mocked(appendShellHistoryFile);
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstWaiting = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const secondWaiting = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    append
      .mockImplementationOnce(async (file, command) => {
        await firstWaiting;
        return testDoubles.realAppend!(file, command);
      })
      .mockImplementationOnce(async (file, command) => {
        await secondWaiting;
        return testDoubles.realAppend!(file, command);
      });
    const first = renderHook(() => useTestShellHistory());
    await waitFor(() =>
      expect(first.result.current.history).toEqual(['seed-a']),
    );
    act(() => first.result.current.addCommandToHistory('command-a'));
    await waitFor(() => expect(append).toHaveBeenCalledOnce());
    first.unmount();

    let completed = false;
    const cleanup = runExitCleanup({
      _testPerFnTimeoutMs: 1000,
      _testOverallTimeoutMs: 2000,
    }).then(() => {
      completed = true;
    });
    try {
      historyFilePath = secondFile;
      const second = renderHook(() => useTestShellHistory());
      await waitFor(() =>
        expect(second.result.current.history).toEqual(['seed-b']),
      );
      act(() => second.result.current.addCommandToHistory('command-b'));
      await waitFor(() => expect(append).toHaveBeenCalledTimes(2));

      releaseFirst();
      await append.mock.results[0]!.value;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(completed).toBe(false);
      releaseSecond();
      await cleanup;
      second.unmount();
    } finally {
      releaseFirst();
      releaseSecond();
      await cleanup;
    }
    expect(JSON.parse(await fs.readFile(firstFile, 'utf8'))).toEqual([
      'seed-a',
      'command-a',
    ]);
    expect(JSON.parse(await fs.readFile(secondFile, 'utf8'))).toEqual([
      'seed-b',
      'command-b',
    ]);
  });

  it('should add a command and write to the history file', async () => {
    await fs.writeFile(historyFilePath, 'existing');
    const { result } = renderHook(() => useTestShellHistory());

    await waitFor(() => expect(result.current.history).toEqual(['existing']));

    act(() => {
      result.current.addCommandToHistory('new_command');
    });

    await expectPersistedHistory(['existing', 'new_command']);

    let command: string | null = null;
    act(() => {
      command = result.current.getPreviousCommand();
    });
    expect(command).toBe('new_command');
  });

  // 【補足】改行を含むコマンドが、保存→再読み込みしても 1 つのコマンドのまま保たれることを確認する。
  // 旧形式（1 行 1 コマンド）だと改行で分割されてしまうため、JSON 形式で保存している。
  it('should preserve multi-line commands after reloading history', async () => {
    const multiLineCommand = 'for f in a b; do\n  echo "$f"\ndone';
    await fs.writeFile(historyFilePath, 'existing');

    const { result, unmount } = renderHook(() => useTestShellHistory());
    await waitFor(() => expect(result.current.history).toEqual(['existing']));

    act(() => {
      result.current.addCommandToHistory(multiLineCommand);
    });

    await expectPersistedHistory(['existing', multiLineCommand]);
    unmount();

    const { result: reloaded } = renderHook(() => useTestShellHistory());
    await waitFor(() =>
      expect(reloaded.current.history).toEqual([multiLineCommand, 'existing']),
    );

    let command: string | null = null;
    act(() => {
      command = reloaded.current.getPreviousCommand();
    });
    expect(command).toBe(multiLineCommand);
  });

  it('should load JSON history files in newest-first order', async () => {
    await fs.writeFile(historyFilePath, JSON.stringify(['cmd1', 'cmd2']));
    const { result } = renderHook(() => useTestShellHistory());

    await waitFor(() =>
      expect(result.current.history).toEqual(['cmd2', 'cmd1']),
    );

    let command: string | null = null;
    act(() => {
      command = result.current.getPreviousCommand();
    });
    expect(command).toBe('cmd2');

    act(() => {
      command = result.current.getPreviousCommand();
    });
    expect(command).toBe('cmd1');
  });

  it('should navigate history correctly with previous/next commands', async () => {
    await fs.writeFile(historyFilePath, 'cmd1\ncmd2\ncmd3');
    const { result } = renderHook(() => useTestShellHistory());

    // Wait for history to be loaded: ['cmd3', 'cmd2', 'cmd1']
    //
    // 日本語
    // 履歴 ['cmd3', 'cmd2', 'cmd1'] が読み込まれるまで待ちます。
    await waitFor(() =>
      expect(result.current.history).toEqual(['cmd3', 'cmd2', 'cmd1']),
    );

    let command: string | null = null;

    act(() => {
      command = result.current.getPreviousCommand();
    });
    expect(command).toBe('cmd3');

    act(() => {
      command = result.current.getPreviousCommand();
    });
    expect(command).toBe('cmd2');

    act(() => {
      command = result.current.getPreviousCommand();
    });
    expect(command).toBe('cmd1');

    // Should stay at the oldest command
    //
    // 日本語
    // 最も古いコマンドを選択したままのはずです。
    act(() => {
      command = result.current.getPreviousCommand();
    });
    expect(command).toBe('cmd1');

    act(() => {
      command = result.current.getNextCommand();
    });
    expect(command).toBe('cmd2');

    act(() => {
      command = result.current.getNextCommand();
    });
    expect(command).toBe('cmd3');

    // Should return to the "new command" line (represented as empty string)
    //
    // 日本語
    // 空文字列で表す「新しいコマンド」の入力行に戻るはずです。
    act(() => {
      command = result.current.getNextCommand();
    });
    expect(command).toBe('');
  });

  // 【補足】空白だけのコマンドは追加しない。続けて追加した 'sentinel' の書き込み完了を待つことで、
  // 「空白コマンドが書かれていない」ことを確実に判定している（何も書かれないことは待てないため）。
  it('should not add empty or whitespace-only commands to history', async () => {
    await fs.writeFile(historyFilePath, 'existing');
    const { result } = renderHook(() => useTestShellHistory());
    await waitFor(() => expect(result.current.history).toEqual(['existing']));

    act(() => {
      result.current.addCommandToHistory('   ');
      result.current.addCommandToHistory('sentinel');
    });

    await expectPersistedHistory(['existing', 'sentinel']);
  });

  // 【補足】履歴は最大 100 件に切り詰める。120 件の既存履歴に 1 件足すと、古い 21 件が捨てられ、
  // old_cmd_21〜119（99 件）+ new_cmd の 100 件が保存される。
  it('should truncate history to MAX_HISTORY_LENGTH (100)', async () => {
    const oldCommands = Array.from({ length: 120 }, (_, i) => `old_cmd_${i}`);
    await fs.writeFile(historyFilePath, oldCommands.join('\n'));

    const { result } = renderHook(() => useTestShellHistory());
    await waitFor(() => expect(result.current.history).toHaveLength(120));

    act(() => {
      result.current.addCommandToHistory('new_cmd');
    });

    await waitFor(() => expect(result.current.history).toHaveLength(100));
    await expectPersistedHistory([...oldCommands.slice(21), 'new_cmd']);
  });

  it('should move an existing command to the top when re-added', async () => {
    await fs.writeFile(historyFilePath, 'cmd1\ncmd2\ncmd3');
    const { result } = renderHook(() => useTestShellHistory());

    // Initial state: ['cmd3', 'cmd2', 'cmd1']
    // 初期状態（新しい順に読み込まれた履歴）: ['cmd3', 'cmd2', 'cmd1']
    await waitFor(() =>
      expect(result.current.history).toEqual(['cmd3', 'cmd2', 'cmd1']),
    );

    act(() => {
      result.current.addCommandToHistory('cmd1');
    });

    // 【補足】ファイルは古い順、メモリ上の history は新しい順なので、並びが逆になる。
    // 再追加した cmd1 は重複せず、最新の位置へ移動する。
    await expectPersistedHistory(['cmd2', 'cmd3', 'cmd1']);
    expect(result.current.history).toEqual(['cmd1', 'cmd3', 'cmd2']);
  });
});
