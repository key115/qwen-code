/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./current-cli-argv.ts の buildCurrentQwenCliArgv() の単体テスト。
// 「今動いている qwen CLI 自身」を子プロセス（Agent View の supervisor や PTY ホスト）として再起動するための
// argv を、通常のビルド済み JS・エントリポイント不明・開発時（DEV=true で .ts を tsx 経由で実行）の
// 各パターンで正しく組み立てられるかを検証する。
// process.argv と環境変数 DEV はプロセス全体で共有されるグローバル状態なので、テスト前の値を保存し afterEach で戻す。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCurrentQwenCliArgv } from './current-cli-argv.js';

// 【補足】テストが書き換えるグローバル状態の退避（スプレッド構文 [...] で配列をコピー）。
const originalArgv = [...process.argv];
const originalDev = process.env['DEV'];

describe('buildCurrentQwenCliArgv', () => {
  // 【補足】process.argv は再代入せず splice で中身を入れ替えて元に戻す（同じ配列参照を保つため）。
  // DEV は元々未設定なら delete で消す（undefined を代入すると文字列 'undefined' になってしまう）。
  afterEach(() => {
    process.argv.splice(0, process.argv.length, ...originalArgv);
    if (originalDev === undefined) {
      delete process.env['DEV'];
    } else {
      process.env['DEV'] = originalDev;
    }
  });

  // 【補足】通常時は [現在の node 実行ファイル, エントリポイントの JS, ...追加引数] になる。
  it('uses the current JavaScript entrypoint by default', () => {
    process.argv[1] = '/tmp/qwen/dist/index.js';
    delete process.env['DEV'];

    expect(buildCurrentQwenCliArgv(['agents'])).toEqual([
      process.execPath,
      '/tmp/qwen/dist/index.js',
      'agents',
    ]);
  });

  // 【補足】process.argv[1]（実行中スクリプトのパス）が無い場合は PATH 上の 'qwen' にフォールバックする。
  it('falls back to qwen when process.argv[1] is undefined', () => {
    process.argv.splice(1, 1);
    delete process.env['DEV'];

    expect(buildCurrentQwenCliArgv(['agents'])).toEqual(['qwen', 'agents']);
  });

  // 【補足】開発時（DEV=true かつ .ts エントリポイント）は、エントリポイントの 2 階層上（リポジトリルート相当）の
  // node_modules/tsx/dist/cli.mjs を経由して TypeScript を直接実行する argv になる。
  it('uses local tsx for dev TypeScript entrypoints', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-dev-argv-'));
    const entrypoint = path.join(root, 'packages', 'cli', 'index.ts');
    const tsxCli = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    await fs.mkdir(path.dirname(entrypoint), { recursive: true });
    await fs.mkdir(path.dirname(tsxCli), { recursive: true });
    await fs.writeFile(tsxCli, '');
    process.argv[1] = entrypoint;
    process.env['DEV'] = 'true';

    try {
      expect(buildCurrentQwenCliArgv(['--bg', 'hello'])).toEqual([
        process.execPath,
        tsxCli,
        entrypoint,
        '--bg',
        'hello',
      ]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // 【補足】tsx はエントリポイント基準でのみ探し、カレントディレクトリ（cwdRoot）にある tsx へは
  // フォールバックしないこと、見つからなければ分かりやすいエラーを投げることを検証する
  // （無関係なディレクトリの tsx で起動してしまうのを防ぐ）。process.chdir も finally で必ず戻す。
  it('throws when DEV=true with a TypeScript entrypoint but tsx is missing', async () => {
    const entryRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-entry-argv-'),
    );
    const cwdRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-cwd-argv-'));
    const entrypoint = path.join(entryRoot, 'packages', 'cli', 'index.ts');
    const cwdTsxCli = path.join(
      cwdRoot,
      'node_modules',
      'tsx',
      'dist',
      'cli.mjs',
    );
    await fs.mkdir(path.dirname(entrypoint), { recursive: true });
    await fs.mkdir(path.dirname(cwdTsxCli), { recursive: true });
    await fs.writeFile(cwdTsxCli, '');
    process.argv[1] = entrypoint;
    process.env['DEV'] = 'true';
    const originalCwd = process.cwd();

    try {
      process.chdir(cwdRoot);

      expect(() => buildCurrentQwenCliArgv(['agents'])).toThrow(
        /tsx was not found/,
      );
    } finally {
      process.chdir(originalCwd);
      await fs.rm(entryRoot, { recursive: true, force: true });
      await fs.rm(cwdRoot, { recursive: true, force: true });
    }
  });
});
