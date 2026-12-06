/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { TaskOutput } from './TaskOutput.js';
import * as fsOperations from '../fsOperations.js';
import {
  setTaskOutputDir,
  _resetTaskOutputDirForTest,
  _clearOutputsForTest,
  getTaskOutputPath,
} from './diskOutput.js';
import { runLogger } from '../runLogger.js';

// 【補足】このファイルの役割: シェルコマンド出力の唯一の保持先である TaskOutput（./TaskOutput.ts）の単体テスト。
// TaskOutput には 2 つのモードがある:
//   - パイプモード（pipe mode, stdoutToFile=false）: hooks 等の出力を writeStdout()/writeStderr() で
//     受け取りメモリに溜め、上限を超えたらディスクへ退避（spill）する。
//   - ファイルモード（file mode, stdoutToFile=true）: bash コマンドの stdout をファイル記述子（fd）経由で
//     直接ファイルに書かせ、JS 側はファイル末尾（tail）を 1 秒間隔でポーリングして進捗を通知する。
// 実ファイルを使うため、各テストで一時ディレクトリを作って setTaskOutputDir() で出力先を差し替えている。
// 関連: ./diskOutput.ts（出力ファイルのパス管理・書き込み）、../fsOperations.ts（tailFile/readFileRange）。

describe('TaskOutput', () => {
  let tmpDir: string;

  // 【補足】各テストごとに独立した一時ディレクトリを出力先にし、テスト間でファイルが混ざらないようにする。
  // afterEach ではモック・静的レジストリ（ポーリング対象の登録簿）・偽タイマー・出力先設定をすべて元に戻す。
  // TaskOutput はクラスの static フィールドで状態を共有するため、_resetForTest() を呼ばないと
  // 前のテストのインスタンスが次のテストのポーリングに残ってしまう。
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-output-test-'));
    setTaskOutputDir(tmpDir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    TaskOutput._resetForTest();
    vi.useRealTimers();
    await _clearOutputsForTest();
    _resetTaskOutputDirForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 【補足】パイプモード: 出力がメモリに蓄積され、上限超過でディスクへ退避する挙動を確認する。
  // コンストラクタ引数は (taskId, onProgress, stdoutToFile, maxMemory, onStdout, persistToDisk) の順。
  describe('pipe mode (stdoutToFile=false)', () => {
    it('accumulates stdout in memory', async () => {
      const to = new TaskOutput('pipe-1', null, false);
      to.writeStdout('hello ');
      to.writeStdout('world');
      const stdout = await to.getStdout();
      expect(stdout).toBe('hello world');
    });

    it('accumulates stderr in memory', () => {
      const to = new TaskOutput('pipe-2', null, false);
      to.writeStderr('error msg');
      expect(to.getStderr()).toBe('error msg');
    });

    it('tracks totalBytes and totalLines', () => {
      const to = new TaskOutput('pipe-3', null, false);
      to.writeStdout('line1\nline2\nline3\n');
      expect(to.totalBytes).toBe(18);
      expect(to.totalLines).toBe(3);
    });

    // 【補足】onProgress の引数は (lastLines, allLines, totalLines, totalBytes, isIncomplete, exactTotalLines?)。
    // 分割代入の `[lastLines, , totalLines, totalBytes]` は 2 番目（allLines）を読み飛ばす書き方。
    it('calls onProgress in pipe mode', () => {
      const progressFn = vi.fn();
      const to = new TaskOutput('pipe-4', progressFn, false);
      to.writeStdout('line1\nline2\nline3\n');
      expect(progressFn).toHaveBeenCalled();
      const [lastLines, , totalLines, totalBytes] = progressFn.mock.calls[0];
      expect(totalLines).toBe(3);
      expect(totalBytes).toBe(18);
      expect(lastLines).toBeTruthy();
    });

    it('spills to disk when exceeding memory limit', async () => {
      // Use a small memory limit for testing
      // テスト用にメモリ上限を小さく（100 バイト）する（既定は 8MB）
      const to = new TaskOutput('pipe-5', null, false, 100);
      to.writeStdout('a'.repeat(50));
      expect(to.isOverflowed).toBe(false);
      to.writeStdout('b'.repeat(60)); // Total 110 > 100 （合計 110 バイトで上限 100 を超える）
      expect(to.isOverflowed).toBe(true);

      const stdout = await to.getStdout();
      // After overflow, getStdout returns recent lines + truncation notice
      // 上限超過後の getStdout() は、直近の行と「出力を切り詰めた」旨の通知を返す
      expect(stdout).toContain('Output truncated');
    });

    // 【補足】退避（spill）後は stderr もディスク側にまとめられるため、メモリ上の stderr は空になる。
    it('returns empty stderr after spill', () => {
      const to = new TaskOutput('pipe-6', null, false, 50);
      to.writeStdout('a'.repeat(60)); // Triggers spill （ここでディスク退避が発生する）
      expect(to.getStderr()).toBe('');
    });

    // 【補足】persistToDisk=true（第 6 引数）の場合、上限に関係なく最初のチャンクからファイルに書き出す。
    // stderr は `[stderr] ` 接頭辞付きで同じファイルに混ぜて記録され、onStdout コールバックにも stdout が渡る。
    it('persists pipe-mode stdout and stderr from the first chunk', async () => {
      const onStdout = vi.fn();
      const to = new TaskOutput(
        'pipe-persist',
        null,
        false,
        undefined,
        onStdout,
        true,
      );

      to.writeStdout('ready\n');
      to.writeStderr('warning\n');

      expect(onStdout).toHaveBeenCalledWith('ready\n');
      expect(await to.getStdout()).toBe('ready\n[stderr] warning\n');
      expect(fs.readFileSync(to.path, 'utf8')).toBe(
        'ready\n[stderr] warning\n',
      );
    });
  });

  // 【補足】ファイルモード: 実際の bash では子プロセスが fd 経由でファイルに書くが、
  // テストでは getTaskOutputPath() が返すパスに手でファイルを書いて、その読み出しを確認する。
  describe('file mode (stdoutToFile=true)', () => {
    it('reads stdout from file', async () => {
      const to = new TaskOutput('file-1', null, true);
      // Manually write to the output file
      // 出力ファイルに手動で書き込む（子プロセスの書き込みを模擬）
      // 【補足】ファイル全体を読めた場合 outputFileRedundant=true になる（呼び出し側がファイルを別途参照する必要がない印）。
      const outputPath = getTaskOutputPath('file-1');
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, 'file content here');

      const stdout = await to.getStdout();
      expect(stdout).toBe('file content here');
      expect(to.outputFileRedundant).toBe(true);
    });

    // 【補足】ファイルが無い（ENOENT）場合は例外を投げず「bash output unavailable」を返し、
    // runLogger.warn に taskId・パス・エラーコードを記録することを確認する。warn はスパイで出力を抑止している。
    it('returns error message when file is missing', async () => {
      const warnSpy = vi
        .spyOn(runLogger, 'warn')
        .mockImplementation(() => {});
      const to = new TaskOutput('file-2', null, true);
      const stdout = await to.getStdout();
      expect(stdout).toContain('bash output unavailable');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `taskId=file-2, path=${getTaskOutputPath('file-2')}, code=ENOENT`,
        ),
        expect.objectContaining({ code: 'ENOENT' }),
      );
    });

    it('sets outputFileSize after read', async () => {
      const to = new TaskOutput('file-3', null, true);
      const outputPath = getTaskOutputPath('file-3');
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, 'hello');

      await to.getStdout();
      expect(to.outputFileSize).toBe(5);
    });
  });

  // 【補足】spillToDisk() はメモリ上限に達していなくても強制的にディスクへ退避させる公開メソッド。
  describe('spillToDisk', () => {
    it('forces spill even when under limit', () => {
      const to = new TaskOutput('spill-1', null, false);
      to.writeStdout('data');
      expect(to.isOverflowed).toBe(false);
      to.spillToDisk();
      expect(to.isOverflowed).toBe(true);
    });
  });

  describe('clear', () => {
    it('clears all state', () => {
      const to = new TaskOutput('clear-1', null, false);
      to.writeStdout('data\n');
      to.clear();
      expect(to.getStderr()).toBe('');
    });
  });

  // 【補足】ファイルモードの進捗ポーリング。TaskOutput は static な共有タイマー 1 本で、
  // startPolling() された全タスクの出力ファイル末尾（最大 4096 バイト）を 1 秒ごとに読み、onProgress を呼ぶ。
  // vi.useFakeTimers() で時間を進め（advanceTimersByTimeAsync）、非同期のファイル読み込み完了は vi.waitFor() で待つ。
  describe('polling', () => {
    it('startPolling and stopPolling do not throw', () => {
      const to = new TaskOutput('poll-1', vi.fn(), true);
      expect(() => TaskOutput.startPolling('poll-1')).not.toThrow();
      expect(() => TaskOutput.stopPolling('poll-1')).not.toThrow();
      to.clear();
    });

    it('startPolling with no progress callback is a no-op', () => {
      // Create instance to register in registry, but no progress callback
      // インスタンスは作るが進捗コールバックは渡さない（onProgress が無いのでレジストリにも登録されない）
      new TaskOutput('poll-2', null, true);
      expect(() => TaskOutput.startPolling('poll-2')).not.toThrow();
    });

    it('startPolling with unknown taskId is a no-op', () => {
      expect(() => TaskOutput.startPolling('unknown')).not.toThrow();
    });

    // 【補足】末尾の改行は最終行の終端であって空行ではない。5 行 + 末尾改行のファイルが 6 行と数えられないことを確認する。
    it('does not count a trailing newline as an extra progress line', async () => {
      vi.useFakeTimers();
      const progressFn = vi.fn();
      const to = new TaskOutput('poll-lines', progressFn, true);
      const outputPath = getTaskOutputPath('poll-lines');
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, 'line1\nline2\nline3\nline4\nline5\n');

      TaskOutput.startPolling('poll-lines');
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(progressFn).toHaveBeenCalled());

      const [lastLines, , totalLines] = progressFn.mock.lastCall ?? [];
      expect(totalLines).toBe(5);
      expect(lastLines).toBe('line1\nline2\nline3\nline4\nline5\n');

      TaskOutput.stopPolling('poll-lines');
      to.clear();
    });

    // 【補足】setExactLineCounting(true) で厳密な行数カウントを有効にした場合の検証。
    // tail（4096 バイト）だけでは総行数を推定しかできないため、ファイル全体を差分読みして改行を数える。
    // 手順: (1) 長い 1 行 + マルチバイト文字の 10 万行 + 改行なしの途中行 'partial' を書く → 100002 行
    //       (2) 'partial' に続きを追記して行を完結させ、さらに 1 行足す → 100003 行（途中行が二重カウントされない）
    //       (3) 進捗通知の allLines（引数[1]）は tail の範囲内（4096 バイト以下）に収まる
    it('counts variable-length large output exactly across appended partial lines', async () => {
      vi.useFakeTimers();
      const progress = vi.fn();
      const output = new TaskOutput('exact-large', progress, true);
      output.setExactLineCounting(true);
      fs.mkdirSync(path.dirname(output.path), { recursive: true });
      fs.writeFileSync(output.path, 'long'.repeat(20000) + '\n' + '短\n'.repeat(100000) + 'partial');
      TaskOutput.startPolling('exact-large');
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(progress.mock.lastCall?.[2]).toBe(100002));
      fs.appendFileSync(output.path, '-continued\nlast\n');
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(progress.mock.lastCall?.[2]).toBe(100003));
      expect(progress.mock.lastCall?.[1].length).toBeLessThanOrEqual(4096);
      TaskOutput.stopPolling('exact-large');
      output.clear();
    });

    // 【補足】厳密カウントは既定で無効。無効時は大きなファイルでも readFileRange（全体走査用の範囲読み）を
    // 一切呼ばないこと（＝ポーリングのコストが tail 読みだけで済むこと）をスパイで確認する。
    it('does not scan file contents for exact counts unless enabled', async () => {
      vi.useFakeTimers();
      const reads = vi.spyOn(fsOperations, 'readFileRange');
      const progress = vi.fn();
      const output = new TaskOutput('opt-out', progress, true);
      fs.mkdirSync(path.dirname(output.path), { recursive: true });
      fs.writeFileSync(output.path, 'line\n'.repeat(300000));
      TaskOutput.startPolling('opt-out');
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(progress).toHaveBeenCalled());
      expect(reads).not.toHaveBeenCalled();
      output.clear();
    });

    // 【補足】厳密カウントの 1 回のポーリングあたりの読み込み量に上限（1MiB）があることの検証。
    // 2MiB のファイルでは 1 回目のポーリングで数え終わらないため、exactTotalLines（引数[5]）は undefined のまま
    // tail だけ通知し、2 回目で確定値 1024*1024 行を通知する。途中の不完全な合計値を出さないのがポイント。
    // 最後に厳密カウントを無効へ戻すと、以降は readFileRange が呼ばれず exactTotalLines も undefined になる。
    it('bounds counting per poll and omits partial totals while publishing the tail', async () => {
      vi.useFakeTimers();
      const reads = vi.spyOn(fsOperations, 'readFileRange');
      const progress = vi.fn();
      const output = new TaskOutput('bounded-count', progress, true);
      output.setExactLineCounting(true);
      fs.mkdirSync(path.dirname(output.path), { recursive: true });
      fs.writeFileSync(output.path, 'x\n'.repeat(1024 * 1024));
      TaskOutput.startPolling('bounded-count');
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(progress).toHaveBeenCalledTimes(1));
      expect(reads.mock.calls.reduce((sum, call) => sum + call[2], 0)).toBeLessThanOrEqual(1024 * 1024);
      expect(progress.mock.lastCall?.[1]).toContain('x\n');
      expect(progress.mock.lastCall?.[5]).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(progress.mock.lastCall?.[5]).toBe(1024 * 1024));
      output.setExactLineCounting(false);
      reads.mockClear();
      fs.appendFileSync(output.path, 'next\n');
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(progress).toHaveBeenCalledTimes(3));
      expect(reads).not.toHaveBeenCalled();
      expect(progress.mock.lastCall?.[5]).toBeUndefined();
      output.clear();
    });

    // 【補足】先頭の空行は 1 行として数える（合計 6 行）一方、lastLines は末尾 5 行だけを返すことを確認する。
    // 逆方向スキャンの実装で先頭改行の扱いが漏れやすいための回帰テスト。
    it('counts a leading blank line and still returns only the last five lines', async () => {
      vi.useFakeTimers();
      const progressFn = vi.fn();
      const to = new TaskOutput('poll-leading-blank', progressFn, true);
      const outputPath = getTaskOutputPath('poll-leading-blank');
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(
        outputPath,
        '\nline1\nline2\nline3\nline4\nline5\n',
      );

      TaskOutput.startPolling('poll-leading-blank');
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(progressFn).toHaveBeenCalled());

      const [lastLines, , totalLines] = progressFn.mock.lastCall ?? [];
      expect(totalLines).toBe(6);
      expect(lastLines).toBe('line1\nline2\nline3\nline4\nline5\n');

      TaskOutput.stopPolling('poll-leading-blank');
      to.clear();
    });
  });

  // 【補足】出力ファイルの削除。存在しないファイルの削除でも例外にならない（冪等）ことを確認する。
  describe('deleteOutputFile', () => {
    it('deletes the output file', async () => {
      const to = new TaskOutput('del-1', null, true);
      const outputPath = getTaskOutputPath('del-1');
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, 'data');

      await to.deleteOutputFile();
      expect(fs.existsSync(outputPath)).toBe(false);
    });

    it('does not throw for non-existent file', async () => {
      const to = new TaskOutput('del-2', null, true);
      await expect(to.deleteOutputFile()).resolves.not.toThrow();
    });
  });
});
