/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Real git, real cwd. `classifyRunTarget` pins the artifact names the parent
// polls for, and the child derives ITS names by canonicalising the path
// against the repo root — so the property that matters is that every
// spelling of one file produces one pin. `run.test.ts` cannot cover it: it
// mocks `child_process`, so the git-backed canonicalisation there falls back
// to the token as typed.
//
// 日本語
// 本物の git・本物のカレントディレクトリ（cwd）を使う統合テスト。`classifyRunTarget` は
// 親プロセスがポーリング（poll）で待ち受ける成果物ファイル名を固定（pin）し、子プロセスは
// パスをリポジトリルート基準で正規化（canonicalise）して「自分の」ファイル名を導出する。
// したがって重要な性質は「同じファイルをどう表記しても、得られる pin は 1 つ」であること。
// `run.test.ts` ではこれを検証できない: そちらは `child_process` をモックしているため、
// git に依存する正規化が働かず、入力されたトークンがそのまま使われてしまう。
//
// 【補足】このファイルの役割: `qwen review run <target>` の親側（run.ts の classifyRunTarget）が
// 計算するファイル名と、子側（capture-local --file → lib/paths.ts の repoRelativeOf →
// utils/paths.ts の safeTarget）が書き出すファイル名が一致することを、一時ディレクトリに作った
// 実際の git リポジトリで確かめる。ずれると親は成果物
// （例: .qwen/tmp/qwen-review-src_foo.ts-composed.json）を永遠に見つけられず、
// レビュー自体は終わっているのに「no composed verdict was produced」で失敗扱いになる。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyRunTarget } from './run.js';
import { repoRelativeOf } from './lib/paths.js';
import { safeTarget } from '../../utils/paths.js';
import { isolateHostGitConfig } from './lib/test-utils.js';

let repo: string;
let cwd: string;
let iso: ReturnType<typeof isolateHostGitConfig>;
// 【補足】ReturnType<typeof f> は「関数 f の戻り値の型」を取り出す TypeScript の型演算子。
// Java のように戻り値の型名を別途宣言しなくても、関数定義から型を流用できる。

// 【補足】各テストの前に、空の一時 git リポジトリを作り、そこへ process.chdir() する。
// realpathSync で実パスに解決しておくのは、macOS の /tmp → /private/tmp のような
// シンボリックリンクで比較がずれないようにするため。isolateHostGitConfig() は
// 開発者マシンの ~/.gitconfig 等の影響を遮断する（lib/test-utils.ts）。
beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'run-classify-')));
  cwd = process.cwd();
  process.chdir(repo);
  iso = isolateHostGitConfig();
  execFileSync('git', ['init', '-q', '--template=', '.'], { cwd: repo });
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'pkg/deep'), { recursive: true });
});

// 【補足】chdir やグローバル git 設定の差し替えはプロセス全体に効く副作用なので、
// 必ず元に戻して後続テストへ漏らさない。
afterEach(() => {
  process.chdir(cwd);
  iso.dispose();
  rmSync(repo, { recursive: true, force: true });
});

describe('classifyRunTarget — canonical file pins', () => {
  it('every spelling of one file yields one pin', () => {
    // 【補足】相対表記・"./" 付き・".." を挟む表記・絶対パス・二重スラッシュのいずれでも、
    // ルート基準の "src/foo.ts" を "/"→"_" に平坦化した同一の base（src_foo.ts）になることを確認。
    const canonical = classifyRunTarget('src/foo.ts');
    expect(canonical).toEqual({ kind: 'file', base: 'src_foo.ts' });
    for (const spelling of [
      './src/foo.ts',
      'src/../src/foo.ts',
      join(repo, 'src/foo.ts'),
      `src//foo.ts`,
    ]) {
      expect(classifyRunTarget(spelling)).toEqual(canonical);
    }
  });

  it('a path typed from a SUBDIRECTORY pins the same name as from the root', () => {
    // 【補足】サブディレクトリ（pkg/）から相対パスで指定しても、ルートから指定した場合と
    // 同じ pin になること。cwd 基準ではなくリポジトリルート基準で正規化されている証拠。
    const fromRoot = classifyRunTarget('pkg/deep/x.ts');
    process.chdir(join(repo, 'pkg'));
    expect(classifyRunTarget('deep/x.ts')).toEqual(fromRoot);
    expect(classifyRunTarget('./deep/x.ts')).toEqual(fromRoot);
  });

  it('a symlinked prefix pins the same name — on disk and not yet on disk', () => {
    // macOS's `/tmp` is a symlink to `/private/tmp`, so a path typed under it
    // relativises against a `--show-toplevel` root that shares no prefix with
    // it: the pin used to fall back to the whole typed path flattened while
    // the child, which canonicalises, wrote `src_foo.ts`. The poll then never
    // matched and the run reported "no composed verdict was produced" over a
    // review that had already run.
    //
    // 日本語
    // macOS の `/tmp` は `/private/tmp` へのシンボリックリンクなので、その下で入力したパスを
    // `git rev-parse --show-toplevel` が返すルート（実パス）基準で相対化すると、共通の
    // 接頭辞がなくなる。以前は pin が「入力パス全体を平坦化したもの」にフォールバックする一方、
    // 子プロセスは正規化して `src_foo.ts` を書き出していた。その結果ポーリングが一致せず、
    // レビューは既に終わっているのに「no composed verdict was produced」と報告されていた。
    // 【補足】ここではシンボリックリンク（link → repo）を自作して同じ状況を再現している。
    const link = join(
      realpathSync(mkdtempSync(join(tmpdir(), 'rc-link-'))),
      'l',
    );
    symlinkSync(repo, link);
    try {
      writeFileSync(join(repo, 'src/foo.ts'), 'export const a = 1;\n');
      expect(classifyRunTarget(join(link, 'src/foo.ts'))).toEqual({
        kind: 'file',
        base: 'src_foo.ts',
      });
      // And a file the review is about to CREATE — `realpathSync` throws on
      // the leaf, so the canonicalisation has to resolve the ancestor that
      // exists. Reviewing a brand-new untracked file is a supported target.
      // 日本語: さらに、レビューでこれから「作成する」ファイルの場合。`realpathSync` は末端
      // （まだ存在しないファイル）で例外を投げるので、正規化は存在する祖先ディレクトリを
      // 解決する必要がある。新規の未追跡ファイルのレビューもサポート対象である。
      expect(classifyRunTarget(join(link, 'src/not-yet.ts'))).toEqual({
        kind: 'file',
        base: 'src_not-yet.ts',
      });
    } finally {
      rmSync(link, { force: true });
    }
  });

  it('a root-level ..foo.ts is inside the repo, not an escape', () => {
    // `rel.startsWith('..')` reads a perfectly ordinary filename as a walk out
    // of the repository. What escapes is `..` itself or a FIRST SEGMENT of
    // `..`.
    // 日本語: `rel.startsWith('..')` という判定だと、ごく普通のファイル名（..foo.ts）を
    // リポジトリ外への移動と誤読してしまう。外に出るのは `..` そのもの、または
    // 「最初のセグメント」が `..` の場合だけ。
    // 【補足】期待値の base が 'foo.ts' なのは、safeTarget が先頭のドットを除去するため【推測】。
    writeFileSync(join(repo, '..foo.ts'), 'export const a = 1;\n');
    expect(classifyRunTarget(join(repo, '..foo.ts'))).toEqual({
      kind: 'file',
      base: 'foo.ts',
    });
  });

  it('a path outside the repo keeps its typed spelling rather than a .. walk', () => {
    // 【補足】リポジトリ外のパスは相対化すると "../.." になるが、それを pin に含めず
    // 入力表記ベースのまま扱うこと（base に ".." が入らないこと）を確認する。
    const outside = classifyRunTarget(join(tmpdir(), 'elsewhere.ts'));
    expect(outside.kind).toBe('file');
    expect((outside as { base: string }).base).not.toContain('..');
  });
});

describe('classifyRunTarget — parent pin and child derivation agree for a backslash name', () => {
  // 【補足】期待値を子側と同じ関数（repoRelativeOf → safeTarget）で計算し、
  // 親側 classifyRunTarget の結果と突き合わせている。両者の導出経路が揃っていることの検証。
  it.skipIf(process.platform === 'win32')(
    'a file literally named `notes\\` yields one pin on both sides',
    () => {
      // On POSIX a backslash is an ordinary filename character. The child
      // (`capture-local --file`) derives its artifact stem through
      // `repoRelativeOf` → `safeTarget` and never strips trailing
      // backslashes; the parent pin must spell the file the same way or the
      // poll never matches. (On Windows a backslash IS a separator and
      // `resolve` normalizes it away — this shape is POSIX-only.)
      // 日本語: POSIX ではバックスラッシュはファイル名に使える普通の文字。子プロセス
      // （`capture-local --file`）は `repoRelativeOf` → `safeTarget` で成果物名の語幹（stem）を
      // 導出し、末尾のバックスラッシュを削らない。親の pin も同じ綴りにしないとポーリングが
      // 一致しない。（Windows ではバックスラッシュが区切り文字で `resolve` が正規化して
      // しまうため、このケースは POSIX 専用 = it.skipIf(win32)。）
      writeFileSync(join(repo, 'notes\\'), 'export const a = 1;\n');
      const classified = classifyRunTarget('notes\\');
      expect(classified).toEqual({
        kind: 'file',
        base: safeTarget(repoRelativeOf(repo, 'notes\\').rel),
      });
    },
  );
});
