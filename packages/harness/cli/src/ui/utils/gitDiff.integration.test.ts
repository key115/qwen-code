/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: gitDiff.ts（/diff コマンドや DiffBrowser.tsx で使う git diff 取得処理）の結合テスト。
// モックを使わず一時ディレクトリに本物の Git リポジトリを作り、実際に git コマンドを実行して確認する。
// 目的はセキュリティ: 開いているリポジトリの設定（.git/config や .gitattributes）は攻撃者が用意したものかもしれないため、
// diff を読むだけで任意のプログラムが実行されてはならない。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { fetchGitDiffFiles, fetchGitDiffString } from './gitDiff.js';

// 【補足】テストごとに作る一時リポジトリのパス。afterEach で丸ごと削除し、spyOn した process.cwd も元に戻す。
let root: string;
afterEach(async () => {
  vi.restoreAllMocks();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

// 【補足】手順:
// 1) 一時リポジトリを作り、"$(touch injected)" というシェルのコマンド置換を含む名前のファイルをコミットする。
// 2) ファイルを変更して差分を作る。
// 3) 実行されると helper-ran というファイルを作る偽プログラム monitor を用意し、
//    fsmonitor（変更監視）、diff.external（外部 diff ツール）、textconv（diff 前の変換）の 3 か所に設定する。
// 4) cwd をこのリポジトリに向けて、変更ファイル一覧と差分を取得する。
// 期待: 差分は正しく取れる（"+after" を含む）が、helper-ran も injected も作られていない。
// つまり gitDiff.ts は危険な設定を無効化して git を起動し、ファイル名をシェル経由で解釈していない。
it('reads diffs without running fsmonitor, diff drivers or shell syntax in filenames', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-diff-security-'));
  const git = (args: string[]) =>
    execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  // 【補足】テスト用の git 実行ヘルパー。execFileSync はシェルを介さず引数配列のまま実行するので、ここでのファイル名は安全に渡る。
  git(['init', '-q']);
  const filename = 'file$(touch injected).txt';
  await fs.writeFile(path.join(root, filename), 'before\n');
  // 【補足】-c でこのコマンドだけ設定を上書きし、フックや署名、開発者のグローバル設定がテストの準備に影響しないようにする。
  git(['-c', 'core.fsmonitor=false', 'add', '--', filename]);
  git([
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-qm',
    'initial',
  ]);
  await fs.writeFile(path.join(root, filename), 'after\n');
  const helper = path.join(root, 'monitor');
  await fs.writeFile(
    helper,
    '#!/bin/sh\nprintf executed > helper-ran\nprintf "token\\000"\n',
    { mode: 0o755 },
  );
  git(['config', 'core.fsmonitor', helper]);
  git(['config', 'diff.external', helper]);
  git(['config', 'diff.test.textconv', helper]);
  await fs.writeFile(path.join(root, '.gitattributes'), '*.txt diff=test\n');
  vi.spyOn(process, 'cwd').mockReturnValue(root);

  expect(
    fetchGitDiffFiles().some((file) => file.path.includes('injected')),
  ).toBe(true);
  expect(fetchGitDiffString(filename).diffString).toContain('+after');
  await expect(fs.stat(path.join(root, 'helper-ran'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
  await expect(fs.stat(path.join(root, 'injected'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});
