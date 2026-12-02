/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyChildHeapLimit } from './child-heap-args.js';

// 【補足】このファイルの役割: child-heap-args.ts の applyChildHeapLimit()（ACP 子プロセスの V8 ヒープ上限
// `--max-old-space-size` を強制するため、起動引数と環境変数 NODE_OPTIONS から既存のヒープ指定を
// 取り除き、デーモンが決めた上限値と `--expose-gc` を付け直す関数）の単体テスト。
// 本番では spawnChannel.ts の createSpawnChannelFactory がヒープポリシー 'enforce' のときに呼ぶ。
// 文字列比較だけでなく、実際に Node の子プロセスを execFileSync で起動し、
// 「Node 自身が NODE_OPTIONS をどう解釈するか」「ヒープ上限が本当に下がるか」まで確かめている。

describe('applyChildHeapLimit', () => {
  // 【補足】argv と NODE_OPTIONS の両方から、`-`/`_` 区切り・`=` 形式/値が次要素の形式のヒープ指定を
  // すべて除去し、無関係なオプション（--trace-warnings, --require, --conditions）は残すことを確認。
  // 戻り値の末尾には上限 544MB と --expose-gc が付く。NODE_OPTIONS は各引数をダブルクォートで
  // 囲み直した形で書き戻される（引用符・エスケープを含むパスも壊さない）。
  it('removes fixed flags from both sources and preserves unrelated Node options', () => {
    const env = {
      NODE_OPTIONS:
        '--max_old_space_size=8192 --require "a \\"quote\\" file.cjs" --max-old-space-size 4096 --conditions=kept',
    };
    expect(
      applyChildHeapLimit(
        [
          '--max-old-space-size',
          '8192',
          '--trace-warnings',
          '--max_old_space_size=4096',
        ],
        env,
        544,
      ),
    ).toEqual(['--trace-warnings', '--max-old-space-size=544', '--expose-gc']);
    expect(env.NODE_OPTIONS).toBe(
      '"--require" "a \\"quote\\" file.cjs" "--conditions=kept"',
    );
  });

  // 【補足】Windows 風パス（バックスラッシュを含む）の NODE_OPTIONS を書き換えた後も、実際の Node が
  // 読み取る値（process.report.filename）が書き換え前と同じであることを、子プロセスを起動して確認する。
  // 引用符あり/二重エスケープ/引用符なしの 3 パターン。Node 独自のエスケープ規則を正しく再現しているかの検証。
  it.each([
    '--report-filename="C:\\tools\\hook.cjs"',
    '--report-filename="C:\\\\tools\\\\hook.cjs"',
    '--report-filename=C:\\tools\\hook.cjs',
  ])('rewrites NODE_OPTIONS to the value Node itself reads: %s', (value) => {
    const read = (nodeOptions: string) =>
      execFileSync(
        process.execPath,
        ['-e', 'process.stdout.write(process.report.filename)'],
        {
          env: { ...process.env, NODE_OPTIONS: nodeOptions },
          encoding: 'utf8',
          timeout: 10_000,
        },
      );
    const env = { NODE_OPTIONS: value };
    applyChildHeapLimit([], env, 544);
    expect(read(env.NODE_OPTIONS)).toBe(read(value));
  });

  // 【補足】割合指定のヒープフラグ（--max-old-space-size-percentage）は固定上限と両立できないので、
  // argv・NODE_OPTIONS のどちらにあっても 'percentage' を含むエラーで拒否されることを確認。
  // `(...args)` は残余引数で、it.each の各行（配列）の要素を引数として受け取る。
  it.each([
    ['--max-old-space-size-percentage=50'],
    ['--max_old_space_size_percentage', '50'],
  ])('rejects percentage flags in argv and NODE_OPTIONS: %j', (...args) => {
    expect(() => applyChildHeapLimit(args, {}, 544)).toThrow('percentage');
    expect(() =>
      applyChildHeapLimit([], { NODE_OPTIONS: args.join(' ') }, 544),
    ).toThrow('percentage');
  });

  // 【補足】閉じていない引用符や末尾のエスケープを含む不正な NODE_OPTIONS はエラーで拒否され、
  // 環境変数は書き換えられずに元のまま残ることを確認（黙って値を壊さない）。
  it.each(['--require "unfinished', '--require "unfinished\\'])(
    'rejects malformed NODE_OPTIONS without silently changing it: %s',
    (value) => {
      const env = { NODE_OPTIONS: value };
      expect(() => applyChildHeapLimit([], env, 544)).toThrow('NODE_OPTIONS');
      expect(env.NODE_OPTIONS).toBe(value);
    },
  );

  // 【補足】`--max-old-space-size` の直後に値ではなく別のオプション（--require=x）が来た場合、
  // それを値として飲み込んで消してしまわず、'Missing value' エラーにすることを確認。
  it('rejects a missing split value without swallowing another option', () => {
    expect(() =>
      applyChildHeapLimit(['--max-old-space-size', '--require=x'], {}, 544),
    ).toThrow('Missing value');
  });

  // 【補足】統合的な確認: 一時ディレクトリに空白入りファイル名のプリロードスクリプトを作り、
  // 大きなヒープ指定（4096/8192）を含む引数・NODE_OPTIONS に applyChildHeapLimit を適用して
  // 実際に Node 子プロセスを起動する。その結果、
  // - ヒープ上限が直接 `--max-old-space-size=544` で起動した場合と同じ値になる（1GB 未満）
  // - 空白入りパスの --require が保持され、プリロードが実行される
  // - --expose-gc により globalThis.gc が関数として使える
  // ことを確認する。finally で一時ディレクトリを必ず削除する。
  it('actually lowers a Node child limit and retains a preload with spaces', () => {
    const directory = mkdtempSync(join(tmpdir(), 'qwen-heap-args-'));
    try {
      const preload = join(directory, 'preload with spaces.cjs');
      writeFileSync(preload, 'globalThis.heapTestPreloaded = true;');
      const env = {
        ...process.env,
        NODE_OPTIONS: `--max-old-space-size=4096 --require "${preload.replaceAll('\\', '\\\\')}"`,
      };
      const args = applyChildHeapLimit(
        ['--max_old_space_size', '8192'],
        env,
        544,
      );
      const result = JSON.parse(
        execFileSync(
          process.execPath,
          [
            ...args,
            '-e',
            'console.log(JSON.stringify({heap:require("node:v8").getHeapStatistics().heap_size_limit,preloaded:globalThis.heapTestPreloaded,gc:typeof globalThis.gc}))',
          ],
          { env, encoding: 'utf8', timeout: 10_000 },
        ),
      );
      const expectedLimit = Number(
        execFileSync(
          process.execPath,
          [
            '--max-old-space-size=544',
            '-e',
            'console.log(require("node:v8").getHeapStatistics().heap_size_limit)',
          ],
          {
            env: { ...process.env, NODE_OPTIONS: '' },
            encoding: 'utf8',
            timeout: 10_000,
          },
        ),
      );
      expect(result).toEqual({
        heap: expectedLimit,
        preloaded: true,
        gc: 'function',
      });
      expect(expectedLimit).toBeLessThan(1024 * 1024 * 1024);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
