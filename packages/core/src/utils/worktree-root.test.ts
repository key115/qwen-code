/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/core/src/utils/worktree-root.ts のユニットテスト。
// 設定 `worktree.root`（git worktree を作るリポジトリ内の相対ディレクトリ。既定は `.qwen/worktrees`）について、
//   1. 設定値の検証・正規化（validateWorktreeRoot / parseWorktreeRoot）
//   2. パス判定ヘルパー（isPathInsideWorktreeRoot / extractWorktreeFromPath など）
//   3. 実ファイルシステム上のシンボリックリンク（symlink）による「リポジトリ外への脱出」検出
// の 3 点を検証する。worktree の作成・削除はファイルを実際に作ったり消したりするため、
// 設定値の抜け穴があるとリポジトリ外や .git 内を壊しかねない。その防御が効いていることを確認するのが目的。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_WORKTREE_ROOT,
  InvalidWorktreeRootError,
  WORKTREE_ROOT_MAX_LENGTH,
  assertWorktreeRootContainment,
  assertWorktreeRootContainmentSync,
  extractWorktreeFromPath,
  getWorktreeRootPrefixes,
  isPathInsideWorktreeRoot,
  parseWorktreeRoot,
  resolveWorktreeRootPath,
  validateWorktreeRoot,
} from './worktree-root.js';

// 【補足】設定値（文字列）の検証とパースのテスト。validateWorktreeRoot() はエラー時にメッセージ文字列、
// 正常時に undefined を返し、parseWorktreeRoot() は不正値なら InvalidWorktreeRootError を投げる。
describe('worktree-root validation and parsing', () => {
  it('defaults to .qwen/worktrees when undefined', () => {
    // 【補足】未設定（undefined）なら既定値 `.qwen/worktrees` が使われ、isDefault=true になることを確認。
    // isDefault は「既定ルートだけはリポジトリ外への symlink を許す」などの扱いの違いに使われる（後半のテスト参照）。
    expect(validateWorktreeRoot(undefined)).toBeUndefined();
    const parsed = parseWorktreeRoot(undefined);
    expect(parsed).toEqual({
      normalized: DEFAULT_WORKTREE_ROOT,
      segments: ['.qwen', 'worktrees'],
      isDefault: true,
    });
  });

  it('normalizes valid repository-relative paths', () => {
    // 【補足】有効な相対パスの正規化を確認する。具体例:
    //   - `./.worktrees/` → `.worktrees`（先頭の `./` と末尾の `/` を除去）
    //   - `tmp\qwen-wt\nested` → `tmp/qwen-wt/nested`（Windows の `\` 区切りを `/` に統一）
    //   - `.qwen\worktrees\` → 既定値と同じ表記になるので isDefault=true
    expect(parseWorktreeRoot('.worktrees')).toEqual({
      normalized: '.worktrees',
      segments: ['.worktrees'],
      isDefault: false,
    });
    expect(parseWorktreeRoot('./.worktrees/')).toEqual({
      normalized: '.worktrees',
      segments: ['.worktrees'],
      isDefault: false,
    });
    expect(parseWorktreeRoot('tmp\\qwen-wt\\nested')).toEqual({
      normalized: 'tmp/qwen-wt/nested',
      segments: ['tmp', 'qwen-wt', 'nested'],
      isDefault: false,
    });
    expect(parseWorktreeRoot('.qwen/wt')).toEqual({
      normalized: '.qwen/wt',
      segments: ['.qwen', 'wt'],
      isDefault: false,
    });
    expect(parseWorktreeRoot('.qwen\\worktrees\\')).toEqual({
      normalized: '.qwen/worktrees',
      segments: ['.qwen', 'worktrees'],
      isDefault: true,
    });
  });

  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // 各行 [ラベル, 入力値] について「検証でエラー文字列が返る」かつ「パースで例外が投げられる」ことを確認する。
  // `%s` にはラベルが入りテスト名になる。拒否すべき入力の分類:
  //   - 型違い・空文字・前後の空白・長すぎる値
  //   - NUL / 改行 / CR（ログやコマンドへの注入対策）
  //   - 絶対パス（POSIX・Windows ドライブ）、`~`（ホームディレクトリ展開）
  //   - Windows（NTFS）でファイル名に使えない文字、DOS 予約名（CON, NUL, COM1, LPT9 など）
  //   - `..` による親ディレクトリへの脱出、リポジトリルートそのもの（`.`）
  //   - `.git` やその配下（大文字小文字違い・末尾ドット `.git.` による回避も含む。Windows は末尾ドットを無視するため）
  //   - `.qwen` 自体（設定ディレクトリを丸ごと worktree 置き場にするのを防ぐ）
  it.each([
    ['non-string number', 42],
    ['non-string null', null],
    ['non-string array', ['.worktrees']],
    ['empty string', ''],
    ['whitespace only', '   '],
    ['leading space', ' .worktrees'],
    ['trailing space', '.worktrees '],
    ['over-long path', 'a'.repeat(WORKTREE_ROOT_MAX_LENGTH + 1)],
    ['NUL byte', '.worktrees\0x'],
    ['newline injection', '.worktrees\n*'],
    ['CR injection', '.worktrees\rfoo'],
    ['POSIX absolute', '/tmp/worktrees'],
    ['Windows backslash root', '\\worktrees'],
    ['Windows drive absolute', 'C:\\worktrees'],
    ['Windows drive relative', 'D:worktrees'],
    ['tilde home', '~'],
    ['tilde subpath', '~/worktrees'],
    ['colon in segment', 'wt:ads'],
    ['NTFS less-than', 'wt<a'],
    ['NTFS greater-than', 'wt>a'],
    ['NTFS double quote', 'wt"a'],
    ['NTFS pipe', 'wt|sh'],
    ['NTFS question mark', 'wt?a'],
    ['NTFS glob star', 'wt*a'],
    ['DOS reserved CON', 'CON'],
    ['DOS reserved nul lowercase', 'tmp/nul'],
    ['DOS reserved COM1 with ext', 'COM1.wt'],
    ['DOS reserved LPT9', 'tmp/LPT9'],
    ['parent traversal', '../outside'],
    ['nested traversal', 'a/../../outside'],
    ['repo root dot', '.'],
    ['repo root dot slash', './.'],
    ['.git exact', '.git'],
    ['.git uppercase', '.GIT'],
    ['inside .git', '.git/worktrees'],
    ['nested .git segment', 'tmp/.git/wt'],
    ['trailing dot bypass .git.', '.git.'],
    ['trailing dot bypass .qwen.', '.qwen.'],
    ['segment trailing whitespace', 'tmp /wt'],
    ['segment leading whitespace', 'tmp/ wt'],
    ['.qwen directly', '.qwen'],
    ['.qwen uppercase directly', '.QWEN'],
    ['.qwen with trailing slash', '.qwen/'],
  ])('rejects invalid worktree.root (%s)', (_label, candidate) => {
    expect(validateWorktreeRoot(candidate)).toBeTypeOf('string');
    expect(() => parseWorktreeRoot(candidate)).toThrow(
      InvalidWorktreeRootError,
    );
  });

  it('reports the dedicated ".." traversal diagnostic rather than trailing-dot (M5)', () => {
    // 【補足】`..` を含む値では、末尾ドット検査ではなく `..` 専用のエラーメッセージが返ることを確認する
    // （利用者に正しい原因を伝えるため。M5 はレビュー指摘の番号と思われる【推測】）。
    expect(validateWorktreeRoot('../outside')).toContain('".."');
    expect(validateWorktreeRoot('a/../../outside')).toContain('".."');
  });

  it('accepts a root at exactly WORKTREE_ROOT_MAX_LENGTH and rejects one char over', () => {
    // 【補足】境界値テスト: 最大長ちょうどは受理し、1 文字超えたら拒否する（off-by-one の防止）。
    const atBound = 'a'.repeat(WORKTREE_ROOT_MAX_LENGTH);
    expect(validateWorktreeRoot(atBound)).toBeUndefined();
    expect(parseWorktreeRoot(atBound).normalized).toBe(atBound);
    expect(validateWorktreeRoot(atBound + 'a')).toBeTypeOf('string');
  });
});

// 【補足】ファイルシステムに触れない純粋なパス計算ヘルパーのテスト。
describe('worktree-root path helpers', () => {
  it('resolves root path and prefixes for multi-segment roots', () => {
    // 【補足】resolveWorktreeRootPath はリポジトリルート＋相対ルートの絶対パスを返し、
    // getWorktreeRootPrefixes は途中の各階層（tmp → tmp/wts → tmp/wts/nested）を順に列挙する。
    // prefixes は後述の symlink 検査で「途中の階層に symlink が無いか」を 1 つずつ調べるのに使われる。
    const repo = path.resolve('/tmp/sample-repo');
    expect(resolveWorktreeRootPath(repo, '.worktrees')).toBe(
      path.join(repo, '.worktrees'),
    );
    expect(getWorktreeRootPrefixes(repo, 'tmp/wts/nested')).toEqual([
      path.join(repo, 'tmp'),
      path.join(repo, 'tmp', 'wts'),
      path.join(repo, 'tmp', 'wts', 'nested'),
    ]);
  });

  it('detects nested paths inside default and custom roots without matching top-level ancestors', () => {
    // 【補足】isPathInsideWorktreeRoot は「<ルート>/<slug> 以下か」を判定する。
    // ルートディレクトリそのもの（/repo/.worktrees）は worktree ではないので false、
    // 名前が似ているだけの別パス（/repo/src/worktrees/a は `.worktrees` ではない）も false になることを確認する。
    expect(
      isPathInsideWorktreeRoot('/repo/.worktrees/slug-1', '.worktrees'),
    ).toBe(true);
    expect(
      isPathInsideWorktreeRoot(
        '/repo/.worktrees/slug-1/packages/a',
        '.worktrees',
      ),
    ).toBe(true);
    expect(isPathInsideWorktreeRoot('/repo/.worktrees', '.worktrees')).toBe(
      false,
    );
    expect(
      isPathInsideWorktreeRoot('/repo/src/worktrees/a', '.worktrees'),
    ).toBe(false);
    expect(isPathInsideWorktreeRoot('/repo/tmp/wts/slug-2', 'tmp/wts')).toBe(
      true,
    );
    // 日本語
    // R1-1 の再現例（witness）: `/tmp/qwen-code` 直下に置かれたリポジトリが `worktree.root: "tmp"` に
    // 一致してはならず、また `/home/u/worktrees/repo` に固定された（第 3 引数 repoRoot を渡した）リポジトリが
    // `worktree.root: "worktrees"` に一致してもならない。
    // 【補足】ルートと同名の祖先ディレクトリを誤って worktree と判定すると、通常のリポジトリを
    // worktree 扱いしてしまう（例: 削除対象と誤認する）。R1-1 は過去のレビュー指摘番号と思われる【推測】。
    // R1-1 witness: a repo living directly under `/tmp/qwen-code` must not
    // match `worktree.root: "tmp"`, and an anchored repo at `/home/u/worktrees/repo`
    // must not match `worktree.root: "worktrees"`.
    expect(isPathInsideWorktreeRoot('/tmp/qwen-code', 'tmp')).toBe(false);
    expect(
      isPathInsideWorktreeRoot(
        '/home/u/worktrees/repo',
        'worktrees',
        '/home/u/worktrees/repo',
      ),
    ).toBe(false);
    expect(
      isPathInsideWorktreeRoot(
        '/home/u/worktrees/repo/worktrees/feat-1',
        'worktrees',
        '/home/u/worktrees/repo',
      ),
    ).toBe(true);
  });

  it('extracts repoRoot, slug, and worktreePath for single and multi-segment roots', () => {
    // 【補足】extractWorktreeFromPath は worktree 配下のパスから { repoRoot, slug, worktreePath } を取り出す。
    // 第 3 引数 repoRoot の有無どちらでも同じ結果になること、worktree 外なら null を返すことを確認する。
    const repo = path.resolve('/tmp/my-repo');
    const wt = path.join(repo, 'tmp', 'wts', 'feat-a');
    const nested = path.join(wt, 'src', 'index.ts');
    expect(extractWorktreeFromPath(nested, 'tmp/wts')).toEqual({
      repoRoot: repo,
      slug: 'feat-a',
      worktreePath: wt,
    });
    expect(extractWorktreeFromPath(nested, 'tmp/wts', repo)).toEqual({
      repoRoot: repo,
      slug: 'feat-a',
      worktreePath: wt,
    });
    expect(
      extractWorktreeFromPath(path.join(repo, 'src'), 'tmp/wts'),
    ).toBeNull();
    // 日本語
    // R1-1 の再現例: ファイルシステム最上位の `/tmp/qwen-code` と、固定された単独リポジトリ
    // `/home/u/worktrees/repo` はどちらも null を返す。
    // R1-1 witness: filesystem-top `/tmp/qwen-code` and anchored standalone repo
    // `/home/u/worktrees/repo` return null.
    expect(extractWorktreeFromPath('/tmp/qwen-code', 'tmp')).toBeNull();
    expect(
      extractWorktreeFromPath(
        '/home/u/worktrees/repo',
        'worktrees',
        '/home/u/worktrees/repo',
      ),
    ).toBeNull();
  });
});

// 【補足】実際に一時ディレクトリへ symlink を作り、assertWorktreeRootContainment（非同期版）と
// assertWorktreeRootContainmentSync（同期版）が「リポジトリ外・.git・リポジトリルートを指すリンク」を
// 拒否するかを検証する。junction は Windows のディレクトリリンク。
// 引数は順に (リポジトリルート, worktree ルートの絶対パス, parse 結果, .git ディレクトリのパス)。
describe('worktree-root runtime symlink/junction containment', () => {
  const dirs: string[] = [];
  // 【補足】各テストで作った一時ディレクトリを記録し、afterEach でまとめて削除する。
  // `dirs.splice(0)` は配列の全要素を取り出しつつ配列を空にする書き方。

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('allows non-existent or in-repo custom roots', async () => {
    // 【補足】正常系: まだ存在しないルート（これから mkdir される）は許可される。
    // `.resolves.toBeUndefined()` は Promise が例外なく完了することの確認。
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wt-root-test-'));
    dirs.push(root);
    const repo = path.join(root, 'repo');
    await fs.mkdir(path.join(repo, '.git'), { recursive: true });

    const parsed = parseWorktreeRoot('.worktrees');
    await expect(
      assertWorktreeRootContainment(
        repo,
        path.join(repo, '.worktrees'),
        parsed,
        path.join(repo, '.git'),
      ),
    ).resolves.toBeUndefined();
    expect(() =>
      assertWorktreeRootContainmentSync(
        repo,
        path.join(repo, '.worktrees'),
        parsed,
        path.join(repo, '.git'),
      ),
    ).not.toThrow();
  });

  it('rejects a custom root symlink escaping outside the repository', async () => {
    // 【補足】`.worktrees` 自体がリポジトリ外を指す symlink の場合は拒否（worktree がリポジトリ外に作られるのを防ぐ）。
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wt-root-escape-'));
    dirs.push(root);
    const repo = path.join(root, 'repo');
    const outside = path.join(root, 'outside');
    await fs.mkdir(path.join(repo, '.git'), { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.symlink(outside, path.join(repo, '.worktrees'));

    const parsed = parseWorktreeRoot('.worktrees');
    await expect(
      assertWorktreeRootContainment(
        repo,
        path.join(repo, '.worktrees'),
        parsed,
        path.join(repo, '.git'),
      ),
    ).rejects.toThrow(InvalidWorktreeRootError);
    expect(() =>
      assertWorktreeRootContainmentSync(
        repo,
        path.join(repo, '.worktrees'),
        parsed,
        path.join(repo, '.git'),
      ),
    ).toThrow(InvalidWorktreeRootError);
  });

  it('rejects an intermediate prefix symlink escaping outside the repository', async () => {
    // 【補足】ルート本体ではなく途中の階層（`tmp`）が symlink でも拒否されることを確認する。
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wt-root-prefix-'));
    dirs.push(root);
    const repo = path.join(root, 'repo');
    const outside = path.join(root, 'outside');
    await fs.mkdir(path.join(repo, '.git'), { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.symlink(outside, path.join(repo, 'tmp'));

    const parsed = parseWorktreeRoot('tmp/wts');
    await expect(
      assertWorktreeRootContainment(
        repo,
        path.join(repo, 'tmp', 'wts'),
        parsed,
        path.join(repo, '.git'),
      ),
    ).rejects.toThrow(InvalidWorktreeRootError);
  });

  it('rejects a symlink resolving to .git or the repository root itself', async () => {
    // 【補足】リンク先が .git（git の内部データ）やリポジトリルート自身になる場合も拒否する。
    // .git 内に worktree を作ると git のメタデータを壊すおそれがあるため。
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wt-root-git-'));
    dirs.push(root);
    const repo = path.join(root, 'repo');
    await fs.mkdir(path.join(repo, '.git'), { recursive: true });
    await fs.symlink(path.join(repo, '.git'), path.join(repo, 'to-git'));
    await fs.symlink(repo, path.join(repo, 'to-repo'));

    await expect(
      assertWorktreeRootContainment(
        repo,
        path.join(repo, 'to-git'),
        parseWorktreeRoot('to-git'),
        path.join(repo, '.git'),
      ),
    ).rejects.toThrow(InvalidWorktreeRootError);

    await expect(
      assertWorktreeRootContainment(
        repo,
        path.join(repo, 'to-repo'),
        parseWorktreeRoot('to-repo'),
        path.join(repo, '.git'),
      ),
    ).rejects.toThrow(InvalidWorktreeRootError);
  });

  it('rejects an existing regular file along worktree.root', async () => {
    // 【補足】ルートの位置にディレクトリではなく通常ファイルがある場合も拒否する（mkdir が失敗する前に明確なエラーにする）。
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wt-root-file-'));
    dirs.push(root);
    const repo = path.join(root, 'repo');
    await fs.mkdir(path.join(repo, '.git'), { recursive: true });
    await fs.writeFile(path.join(repo, '.worktrees'), 'not a dir');

    await expect(
      assertWorktreeRootContainment(
        repo,
        path.join(repo, '.worktrees'),
        parseWorktreeRoot('.worktrees'),
        path.join(repo, '.git'),
      ),
    ).rejects.toThrow(InvalidWorktreeRootError);
  });

  it('rejects an in-repo symlinked prefix for a custom worktree.root (R1-3)', async () => {
    // 【補足】リンク先がリポジトリ内（real-build）であっても、カスタムルートの途中に symlink があれば拒否する。
    // symlink は後から付け替え可能で検査をすり抜けやすいため、カスタムルートでは symlink 自体を許さない方針。
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), 'wt-root-inrepo-sym-'),
    );
    dirs.push(root);
    const repo = path.join(root, 'repo');
    const realBuild = path.join(repo, 'real-build');
    await fs.mkdir(path.join(repo, '.git'), { recursive: true });
    await fs.mkdir(realBuild, { recursive: true });
    await fs.symlink(realBuild, path.join(repo, 'build'));

    const parsed = parseWorktreeRoot('build/wts');
    await expect(
      assertWorktreeRootContainment(
        repo,
        path.join(repo, 'build', 'wts'),
        parsed,
        path.join(repo, '.git'),
      ),
    ).rejects.toThrow(InvalidWorktreeRootError);
    expect(() =>
      assertWorktreeRootContainmentSync(
        repo,
        path.join(repo, 'build', 'wts'),
        parsed,
        path.join(repo, '.git'),
      ),
    ).toThrow(InvalidWorktreeRootError);
  });

  it('allows an operator-symlinked default .qwen/worktrees outside the repo while still rejecting .git', async () => {
    // 【補足】既定ルート `.qwen/worktrees` だけは、運用者（operator）が意図的に外部ディスクなどへ
    // symlink することを許容する。ただし .git を指すように付け替えた場合は引き続き拒否する。
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wt-root-default-'));
    dirs.push(root);
    const repo = path.join(root, 'repo');
    const external = path.join(root, 'external-wt');
    await fs.mkdir(path.join(repo, '.git'), { recursive: true });
    await fs.mkdir(path.join(repo, '.qwen'), { recursive: true });
    await fs.mkdir(external, { recursive: true });
    await fs.symlink(external, path.join(repo, '.qwen', 'worktrees'));

    await expect(
      assertWorktreeRootContainment(
        repo,
        path.join(repo, '.qwen', 'worktrees'),
        parseWorktreeRoot(undefined),
        path.join(repo, '.git'),
      ),
    ).resolves.toBeUndefined();

    // 既定の `.qwen/worktrees` を `.git` に向け直した場合は、引き続き拒否されなければならない。
    // Repointing default `.qwen/worktrees` into `.git` must still be rejected.
    await fs.unlink(path.join(repo, '.qwen', 'worktrees'));
    await fs.symlink(
      path.join(repo, '.git'),
      path.join(repo, '.qwen', 'worktrees'),
    );
    await expect(
      assertWorktreeRootContainment(
        repo,
        path.join(repo, '.qwen', 'worktrees'),
        parseWorktreeRoot(undefined),
        path.join(repo, '.git'),
      ),
    ).rejects.toThrow(InvalidWorktreeRootError);
    expect(() =>
      assertWorktreeRootContainmentSync(
        repo,
        path.join(repo, '.qwen', 'worktrees'),
        parseWorktreeRoot(undefined),
        path.join(repo, '.git'),
      ),
    ).toThrow(InvalidWorktreeRootError);
  });
});
