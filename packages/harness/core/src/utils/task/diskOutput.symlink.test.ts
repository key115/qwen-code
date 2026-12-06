/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { open, symlink, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  _resetTaskOutputDirForTest,
  initTaskOutputAsSymlink,
  setTaskOutputDir,
} from './diskOutput.js';

// 【補足】このファイルの役割: ./diskOutput.ts の initTaskOutputAsSymlink() のフォールバック処理を検証する。
// initTaskOutputAsSymlink() はサブエージェントの transcript ファイルへのシンボリックリンク（symlink）を
// タスク出力パスとして作る関数で、packages/harness/core/src/agents/subagent-tool.ts や
// local-agent-runner.ts から呼ばれる。Windows など symlink 権限が無い環境では作成に失敗するため、
// 失敗時は残骸（residue）を削除してから空の通常ファイルを排他的に作成（wx フラグ相当）して代用する。
// このテストでは symlink を常に EPERM で失敗させ、その後の掃除・排他作成・エラー伝播が正しいかを確認する。

// 【補足】node:fs/promises をモックし、open/symlink/unlink だけを vi.fn() で包む（中身は本物を呼ぶ）。
// こうすることで各テストで個別に失敗や副作用を差し込める。vi.mock はファイル先頭へ巻き上げ（hoist）られる。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: vi.fn(actual.open),
    symlink: vi.fn(actual.symlink),
    unlink: vi.fn(actual.unlink),
  };
});

vi.mock('../runLogger.js', () => ({ runLogger: { warn: vi.fn() } }));

describe('task output symlink fallback', () => {
  let tmpDir: string;
  let outputPath: string;
  let targetPath: string;
  const permissionError = () =>
    Object.assign(new Error('symlink not permitted'), { code: 'EPERM' });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-symlink-test-'));
    outputPath = path.join(tmpDir, 'task.output');
    targetPath = path.join(tmpDir, 'missing', 'transcript.jsonl');
    setTaskOutputDir(tmpDir);
    vi.mocked(open).mockReset().mockImplementation(fs.promises.open);
    vi.mocked(unlink).mockReset().mockImplementation(fs.promises.unlink);
    vi.mocked(symlink).mockReset().mockRejectedValue(permissionError());
  });

  afterEach(() => {
    _resetTaskOutputDirForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 【補足】共通の期待値: フォールバック後、出力パスが symlink ではなく空の通常ファイルとして作られていること。
  async function expectPlainOutput() {
    await expect(initTaskOutputAsSymlink('task', targetPath)).resolves.toBe(
      outputPath,
    );
    expect(fs.lstatSync(outputPath).isFile()).toBe(true);
    expect(fs.readFileSync(outputPath, 'utf8')).toBe('');
  }

  it('falls back when symlink is denied without leaving a path', async () => {
    await expectPlainOutput();
  });

  it('removes the path left by the second failed symlink attempt', async () => {
    // A regular-file residue also exercises cleanup on Windows without needing
    // permission to create a real symlink in the test process.
    //
    // 日本語
    // 残骸を通常ファイルにしておけば、テストプロセスに本物の symlink 作成権限が無い Windows でも
    // 掃除処理を検証できる。
    // 【補足】symlink は「1 回目失敗 → unlink → 2 回目」と 2 回試行されるため、2 回呼ばれることも確認する。
    vi.mocked(symlink).mockImplementation(async () => {
      fs.writeFileSync(outputPath, 'failed symlink residue', { flag: 'wx' });
      throw permissionError();
    });

    await expectPlainOutput();
    expect(symlink).toHaveBeenCalledTimes(2);
  });

  // 【補足】失敗扱いなのに壊れたリンク（dangling symlink）だけ残るケース。これを辿って書き込むと
  // リンク先（存在しない transcript）を作ってしまうため、リンクを消してから通常ファイルを作ることを確認する。
  // Windows では symlink 作成に権限が要るためスキップする。
  it.skipIf(process.platform === 'win32')(
    'replaces a dangling symlink left by a rejected symlink operation',
    async () => {
      vi.mocked(symlink).mockImplementation(async () => {
        await fs.promises.symlink(targetPath, outputPath);
        throw permissionError();
      });

      await expectPlainOutput();
      expect(fs.existsSync(targetPath)).toBe(false);
    },
  );

  // 【補足】処理の途中で出力ディレクトリ設定が変わっても、関数冒頭で確定したパスを使い続けることを確認する
  // （途中で新しいディレクトリを作ったり別パスへ書いたりしない）。
  it('keeps the captured output path when the configured directory changes', async () => {
    vi.mocked(symlink).mockImplementation(async () => {
      fs.writeFileSync(outputPath, 'residue', { flag: 'wx' });
      setTaskOutputDir(path.join(tmpDir, 'later-session'));
      throw permissionError();
    });

    await expectPlainOutput();
    expect(fs.existsSync(path.join(tmpDir, 'later-session'))).toBe(false);
  });

  // 【補足】残骸の削除が ENOENT 以外（ここでは EACCES）で失敗したら、そのエラーを呼び出し元へ投げ、
  // 残骸ファイルを開いて上書きしないことを確認する。unlink は 1 回目（リトライ前の掃除）だけ本物、2 回目を失敗させている。
  it('propagates cleanup errors without trying to open the leftover path', async () => {
    const cleanupError = Object.assign(new Error('cannot remove residue'), {
      code: 'EACCES',
    });
    vi.mocked(symlink).mockImplementation(async () => {
      fs.writeFileSync(outputPath, 'residue', { flag: 'wx' });
      throw permissionError();
    });
    vi.mocked(unlink)
      .mockImplementationOnce(fs.promises.unlink)
      .mockRejectedValueOnce(cleanupError);

    await expect(initTaskOutputAsSymlink('task', targetPath)).rejects.toBe(
      cleanupError,
    );
    expect(open).not.toHaveBeenCalled();
    expect(fs.readFileSync(outputPath, 'utf8')).toBe('residue');
  });

  // 【補足】掃除の直後に別の誰かが同じパスへファイルを作った競合（race）を open のモックで再現する。
  // 排他作成なので EEXIST で失敗し、相手のファイルを上書き・切り詰めしないことを確認する。
  it('does not overwrite a file that appears after fallback cleanup', async () => {
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      fs.writeFileSync(outputPath, 'concurrent file', { flag: 'wx' });
      return fs.promises.open(...args);
    });

    await expect(initTaskOutputAsSymlink('task', targetPath)).rejects.toMatchObject({
      code: 'EEXIST',
    });
    expect(fs.readFileSync(outputPath, 'utf8')).toBe('concurrent file');
  });
});
