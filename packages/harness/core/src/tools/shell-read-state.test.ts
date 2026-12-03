/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: shell.ts の recordShellFileReads() のテスト。
// Shell ツールで `cat file.txt` のような「ファイルを読むだけのコマンド」が成功したとき、
// その内容をファイル状態キャッシュ（FileStateCache、utils/fileStateCache.ts）に
// 「モデルが既に読んだファイル」として登録する機能を検証する。
// このキャッシュは後で Edit/Write ツールが「未読ファイルを書き換えようとしていないか」を
// 判定する根拠になるため、確実に読んだと言えるコマンドだけを登録する必要がある。
// 呼び出し元: shell.ts の ShellToolInvocation の実行完了後（コマンド終了コードを渡す）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createToolFileStateCache,
  isFullFileRead,
} from '../utils/fileStateCache.js';
import { recordShellFileReads } from './shell.js';
// 【補足】各テストごとに一時ディレクトリ（mkdtempSync）を作り、3 行の file.txt を置く。
// 実ファイルを使うのは、recordShellFileReads() が実際にディスクを読んでキャッシュ内容を作るため。
let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'shell-read-'));
  writeFileSync(join(cwd, 'file.txt'), 'first\nsecond\nthird');
});
afterEach(() => rmSync(cwd, { force: true, recursive: true }));
describe('Shell read-state sources', () => {
  // 【補足】it.each は JUnit の @ParameterizedTest 相当。%s に各コマンド文字列が入る。
  // cat / cat -n / bat -p / nl のような「ファイル全体をそのまま表示する」コマンドは
  // ファイル全文がキャッシュに登録されることを確認する。
  // 第 4 引数 0 はコマンドの終了コード（exit code）、第 5 引数は中断シグナル（AbortSignal）。
  it.each([
    'cat file.txt',
    'cat -n file.txt',
    'bat -p file.txt',
    'nl file.txt',
  ])('registers %s', async (command) => {
    const cache = createToolFileStateCache();
    await recordShellFileReads(
      command,
      cwd,
      cache,
      0,
      new AbortController().signal,
    );
    expect(cache.get(join(cwd, 'file.txt'))?.content).toBe(
      'first\nsecond\nthird',
    );
  });
  // 【補足】出力をパイプ・リダイレクトした場合、変数展開（$FILE）、複数コマンド（;）、
  // ファイルを書き換える sed -i、ワイルドカード（*.txt）などは「モデルが実際に何を見たか」を
  // 確定できないので登録しない（キャッシュが空のまま）ことを確認する。
  // 誤って登録すると、モデルが見ていない内容を「読んだ」と扱い、Edit の安全確認をすり抜けてしまう。
  it.each([
    'cat file.txt | head',
    'cat file.txt > out',
    'cat $FILE',
    'cat file.txt; echo other',
    'sed -i x file.txt',
    'cat *.txt',
  ])('ignores unconfirmed reads: %s', async (command) => {
    const cache = createToolFileStateCache();
    await recordShellFileReads(
      command,
      cwd,
      cache,
      0,
      new AbortController().signal,
    );
    expect(cache.size).toBe(0);
  });
  // 【補足】sed -n '2,3p' は 2〜3 行目だけを表示する。キャッシュには実際に表示された範囲
  // （'second\nthird'）だけが入り、isFullFileRead() は false（部分読み）になることを確認する。
  // 部分読みを全文読みと扱うと、未表示部分を含むファイル全体の書き換えが許可されてしまう。
  it('records actual ranges without claiming a full read', async () => {
    const cache = createToolFileStateCache();
    await recordShellFileReads(
      "sed -n '2,3p' file.txt",
      cwd,
      cache,
      0,
      new AbortController().signal,
    );
    const record = cache.get(join(cwd, 'file.txt'))!;
    expect(record.content).toBe('second\nthird');
    expect(isFullFileRead(record)).toBe(false);
  });
  // 【補足】rg / grep による検索の扱いを検証する。
  // 1. 終了コード 1（マッチなし／失敗）なら何も登録しない。
  // 2. 終了コード 0（成功）なら登録するが、モデルが見たのはマッチ行だけなので
  //    contentNotInModelContext=true（ディスク上の内容の大半はモデルのコンテキストに無い）とする。
  // 3. 既に登録済みのファイルは、後から cat しても上書きしない（同じレコードのまま）。
  it('requires successful search and marks the extra disk contents unseen', async () => {
    const cache = createToolFileStateCache();
    const signal = new AbortController().signal;
    await recordShellFileReads('rg -n first file.txt', cwd, cache, 1, signal);
    expect(cache.size).toBe(0);
    await recordShellFileReads('rg -n first file.txt', cwd, cache, 0, signal);
    expect(cache.get(join(cwd, 'file.txt'))?.contentNotInModelContext).toBe(
      true,
    );
    const previous = cache.get(join(cwd, 'file.txt'));
    await recordShellFileReads('cat file.txt', cwd, cache, 0, signal);
    expect(cache.get(join(cwd, 'file.txt'))).toBe(previous);
  });
  // 【補足】中断済み（abort 済み）のシグナルを渡した場合と、10 MiB を超える巨大ファイルの場合は
  // キャッシュに登録しないことを確認する。巨大ファイルをメモリに読み込むのを避けるための上限。
  it('does not seed cancelled or oversized files', async () => {
    const cache = createToolFileStateCache();
    const abort = new AbortController();
    abort.abort();
    await recordShellFileReads('cat file.txt', cwd, cache, 0, abort.signal);
    expect(cache.size).toBe(0);
    writeFileSync(join(cwd, 'large'), 'x'.repeat(10 * 1024 * 1024 + 1));
    await recordShellFileReads(
      'cat large',
      cwd,
      cache,
      0,
      new AbortController().signal,
    );
    expect(cache.size).toBe(0);
  });
});
