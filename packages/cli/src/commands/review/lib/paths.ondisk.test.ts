/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The on-disk half of `ensureReviewTmpDir` lists a directory that concurrent
// reviews share, so the listing errors are reached through an fs spy rather
// than staged: a `cleanup` of another target racing the walk, and a
// directory this process cannot read (unstageable under uid 0).
//
// 日本語
// `ensureReviewTmpDir` のうちディスク上を調べる部分は、並行するレビューが共有するディレクトリを列挙する。
// そのため列挙時のエラーは実際に再現（stage）するのではなく、fs のスパイ経由で発生させる:
// 走査中に別対象の `cleanup` が競合して消すケースと、このプロセスが読めないディレクトリのケース
// （uid 0 = root で動くと権限エラーを再現できない）。
//
// 【補足】このファイルの役割: paths.ts の ensureReviewTmpDir() のうち、`.qwen/tmp` 配下の symlink 検査で
// readdirSync が失敗した場合の扱いを検証する。ensureReviewTmpDir() は fetch-pr.ts / submit.ts /
// capture-local.ts などがスクラッチディレクトリへ書き込む前に呼ぶ安全確認。
// ENOENT/ENOTDIR は「何もない」とみなして続行し、それ以外（EACCES など）はコマンド名付きで拒否する、という契約を確認する。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureReviewTmpDir } from './paths.js';

// 【補足】`{ spy: true }` は node:fs の実装を残したまま全関数をスパイ化する vitest の指定。
// 普段は本物の fs として動き、必要なテストでだけ readdirSync の挙動を差し替えられる。
vi.mock('node:fs', { spy: true });

let root: string;
let cwd: string;

// 【補足】各テストごとに一時ディレクトリを作って cwd をそこへ移す。REVIEW_TMP_DIR は cwd 相対なので、
// `.qwen/tmp/qwen-review-pr-8-prompts`（対象ごとのプロンプト記録ディレクトリ）を作っておけば、
// ensureReviewTmpDir() の走査がそのディレクトリの中まで列挙しに行く。
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'tmpdir-ondisk-')));
  cwd = process.cwd();
  process.chdir(root);
  fs.mkdirSync(join(root, '.qwen', 'tmp', 'qwen-review-pr-8-prompts'), {
    recursive: true,
  });
});

afterEach(() => {
  vi.mocked(fs.readdirSync).mockRestore();
  process.chdir(cwd);
  fs.rmSync(root, { recursive: true, force: true });
});

// 【補足】readdirSync を差し替え、`qwen-review-pr-8-prompts` の列挙だけを指定のエラーコードで失敗させる。
// それ以外のパスは vi.importActual で取得した本物の readdirSync に委譲する。
// Node のエラーは `code` プロパティで種類を表すので、Object.assign で Error に code を付けて投げる。
async function failInnerListing(code: string): Promise<void> {
  const { readdirSync: real } =
    await vi.importActual<typeof import('node:fs')>('node:fs');
  vi.mocked(fs.readdirSync).mockImplementation(((
    path: fs.PathLike,
    ...rest: unknown[]
  ) => {
    if (String(path).endsWith('qwen-review-pr-8-prompts')) {
      throw Object.assign(new Error(`${code}: scandir`), { code });
    }
    return (real as (...a: unknown[]) => unknown)(path, ...rest);
  }) as typeof fs.readdirSync);
}

describe('ensureReviewTmpDir — listing the shared directory', () => {
  // 【補足】走査中に別のレビューの cleanup がディレクトリを消した（ENOENT）、またはファイルに置き換えた
  // （ENOTDIR）場合は失敗ではなく「何もない」とみなし、例外を投げないことを確認する。
  it('reads an entry removed mid-walk as nothing here', async () => {
    for (const code of ['ENOENT', 'ENOTDIR']) {
      await failInnerListing(code);
      expect(() => ensureReviewTmpDir('fetch-pr')).not.toThrow();
    }
  });

  // 【補足】それ以外の列挙エラー（ここでは EACCES = 権限不足）は、安全と判断できないので
  // 呼び出しコマンド名（fetch-pr）を先頭に付けたエラーで拒否することを確認する。
  it('refuses under its own name on any other listing error', async () => {
    await failInnerListing('EACCES');
    expect(() => ensureReviewTmpDir('fetch-pr')).toThrow(
      /^fetch-pr: could not list .*qwen-review-pr-8-prompts .*EACCES/s,
    );
  });
});
