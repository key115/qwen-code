/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  execFile,
  type ChildProcess,
  type ExecFileException,
} from 'node:child_process';
import { ripGrep } from './ripgrep.js';
import { decodeSearchPaths } from './searchOutput.js';

// 【補足】このファイルの役割: ripgrep.ts の ripGrep() のテスト。ripGrep() は高速検索ツール ripgrep（rg）を
// 子プロセスとして実行し、その出力を返す関数で、tools/ripGrep.ts（Grep/Glob 系ツール）から呼ばれる。
// ここでは「rg がタイムアウトで強制終了された（SIGTERM）場合でも、それまでに出力された
// 完全なパスだけを部分結果として返す」ことを検証する。

// 【補足】execFile を「本物を呼ぶ vi.fn」で包み、テスト内で mockImplementation により
// 実際に rg を起動せず任意の出力・エラーをコールバックへ返せるようにしている。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

describe('ripgrep partial output', () => {
  afterEach(() => vi.mocked(execFile).mockRestore());

  // 【補足】出力は NUL（\0）区切り（rg --null）。パス名に改行を含むファイル（'odd\nname.ts'）も
  // 正しく分割できるよう、改行ではなく NUL を区切りにしている。
  // 末尾の 'partial' は区切り文字で終わっていない＝途中で切れた不完全なパスなので捨てる。
  // execFile のコールバックは queueMicrotask で非同期に呼び、実際の子プロセスと同じタイミング特性にしている。
  it.each([
    {
      output: 'first.ts\0odd\nname.ts\0partial',
      paths: ['first.ts', 'odd\nname.ts'],
    },
    { output: 'first.ts\0', paths: ['first.ts'] },
  ])(
    'preserves complete NUL-delimited paths after a timeout: $output',
    async ({ output, paths }) => {
      vi.mocked(execFile).mockImplementation(((
        _file: string,
        _args: readonly string[],
        _options: unknown,
        callback: (
          error: ExecFileException | null,
          stdout: string,
          stderr: string,
        ) => void,
      ) => {
        queueMicrotask(() =>
          callback(
            Object.assign(new Error('timeout'), {
              signal: 'SIGTERM',
            }) as ExecFileException,
            output,
            '',
          ),
        );
        return { pid: 0 } as ChildProcess;
      }) as typeof execFile);
      const onPartialResults = vi.fn();
      const result = await ripGrep(
        ['--files', '--null'],
        '.',
        new AbortController().signal,
        {
          outputDelimiter: '\0',
          onPartialResults,
        },
      );
      expect(decodeSearchPaths(result)).toEqual(paths);
      expect(onPartialResults).toHaveBeenCalledOnce();
    },
  );
});
