/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { escape, Glob, globSync, Ignore } from 'glob';
import { afterEach, beforeEach, expect, it } from 'vitest';

// 【補足】このファイルの役割: 依存ライブラリ glob（npm パッケージ）自体のセキュリティ上の挙動を固定する
// 回帰テスト。glob.ts / glob-search.ts はこのライブラリでファイル検索するため、バージョン更新で
// 以下の性質が失われると、悪意あるパターンによる DoS（展開の爆発）や検索漏れにつながる。
//  - braceExpandMax（パターン展開数の上限）が `**/..` を含む最適化経路や Ignore でも効くこと
//  - `#`・`[]`・`!`・`()` を含むファイル名が通常検索でも escape() 後の完全一致検索でも見つかること

// 【補足】各テスト用に作る一時ディレクトリ。beforeEach で作成し afterEach で削除する。
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'qwen-glob-security-'));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

// 【補足】`**/../a/b/` を 8 回繰り返すと、glob 内部の globstar 親ディレクトリ最適化で
// 展開候補が指数的に増える。上限 32 を超えた時点で RangeError を投げ、処理が止まることを確認する。
it('enforces the expansion budget during globstar parent optimization', () => {
  const pattern = '**/../a/b/'.repeat(8) + 'target';

  expect(
    () => new Glob(pattern, { cwd: directory, braceExpandMax: 32 }),
  ).toThrow(RangeError);
});

// 【補足】同じ爆発的パターンを除外（ignore）側に渡した場合も上限が効くことを確認する。
it('enforces the expansion budget in ignore matchers', () => {
  const pattern = '**/../a/b/'.repeat(8) + 'target';
  expect(() => new Ignore([pattern], { braceExpandMax: 32 })).toThrow(
    RangeError,
  );
});

// 【補足】glob の特殊文字（# [ ] ! ( )）を含むファイル名でも、`*.ts` で列挙でき、
// escape() でエスケープしたリテラル名指定ならそのファイルだけが一致することを確認する。
it('finds ordinary and escaped literal names with the installed matcher', async () => {
  const names = ['normal.ts', '#note[1].ts', '!report(1).ts'];
  await Promise.all(
    names.map((name) => writeFile(path.join(directory, name), '')),
  );

  expect(globSync('*.ts', { cwd: directory }).sort()).toEqual(
    [...names].sort(),
  );
  for (const name of names) {
    expect(globSync(escape(name), { cwd: directory })).toEqual([name]);
  }
});
