/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./gitIgnoreParser.ts の GitIgnoreParser（`.gitignore` 群と
// `.git/info/exclude` を自前で解析し、パスが無視対象かを判定するクラス）のユニットテスト。
// - 本体は packages/core/src/services/fileDiscoveryService.ts から使われ、glob / read_many_files 等の
//   ツールが「どのファイルを LLM に見せるか」を決める。誤判定するとビルド成果物や秘密情報（.env）が
//   読み込まれたり、逆に必要なファイルが見えなくなったりする。
// - 各テストは一時ディレクトリに実ファイルを作り、本物の git（`git check-ignore`）と同じ結果になるかを確認する。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { GitIgnoreParser } from './gitIgnoreParser.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';

// 【補足】パーサーは生成時に渡したプロジェクトルートを基準に判定し、.gitignore はディレクトリ単位で遅延読み込み・キャッシュする。
// テストごとに新しいインスタンスを作るので、キャッシュが前のテストの結果を持ち越すことはない。
describe('GitIgnoreParser', () => {
  let parser: GitIgnoreParser;
  let projectRoot: string;

  // 【補足】プロジェクトルート相対のパスに、親ディレクトリごとファイルを作るヘルパー。
  async function createTestFile(filePath: string, content = '') {
    const fullPath = path.join(projectRoot, filePath);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content);
  }

  // 【補足】空の .git ディレクトリを作り、ここが Git リポジトリのルートであることを示す。
  async function setupGitRepo() {
    await fs.mkdir(path.join(projectRoot, '.git'), { recursive: true });
  }

  beforeEach(async () => {
    // 【補足】テストごとに新しい一時ディレクトリとパーサーを作り、キャッシュ等の状態を持ち越さない。
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gitignore-test-'));
    parser = new GitIgnoreParser(projectRoot);
  });

  afterEach(async () => {
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  // 【補足】基本動作: .gitignore が無い場合、ルートの .gitignore、.git/info/exclude（共有されない個人用の除外設定）。
  describe('Basic ignore behaviors', () => {
    beforeEach(async () => {
      await setupGitRepo();
    });

    it('should not ignore files when no .gitignore exists', async () => {
      expect(parser.isIgnored('file.txt')).toBe(false);
    });

    it('should ignore files based on a root .gitignore', async () => {
      const gitignoreContent = `
# Comment
node_modules/
*.log
/dist
.env
`;
      await createTestFile('.gitignore', gitignoreContent);

      expect(parser.isIgnored(path.join('node_modules', 'some-lib'))).toBe(
        true,
      );
      expect(parser.isIgnored(path.join('src', 'app.log'))).toBe(true);
      expect(parser.isIgnored(path.join('dist', 'index.js'))).toBe(true);
      expect(parser.isIgnored('.env')).toBe(true);
      expect(parser.isIgnored('src/index.js')).toBe(false);
    });

    it('should handle git exclude file', async () => {
      await createTestFile(
        path.join('.git', 'info', 'exclude'),
        'temp/\n*.tmp',
      );

      expect(parser.isIgnored(path.join('temp', 'file.txt'))).toBe(true);
      expect(parser.isIgnored(path.join('src', 'file.tmp'))).toBe(true);
      expect(parser.isIgnored('src/file.js')).toBe(false);
    });
  });

  // 【補足】isIgnored に渡すパスの形（相対・絶対・ルート外・先頭スラッシュ・バックスラッシュ等）の扱いと、
  // 典型的なパターン（ディレクトリ指定 `x/`、ワイルドカード、ルート固定 `/x`、否定 `!x`）の判定を確認する。
  describe('isIgnored path handling', () => {
    beforeEach(async () => {
      await setupGitRepo();
      const gitignoreContent = `
node_modules/
*.log
/dist
/.env
src/*.tmp
!src/important.tmp
`;
      await createTestFile('.gitignore', gitignoreContent);
    });

    // 【補足】.gitignore に書かなくても .git 配下は常に無視される（git の内部データを LLM に見せないため）。
    it('should always ignore .git directory', () => {
      expect(parser.isIgnored('.git')).toBe(true);
      expect(parser.isIgnored(path.join('.git', 'config'))).toBe(true);
      expect(parser.isIgnored(path.join(projectRoot, '.git', 'HEAD'))).toBe(
        true,
      );
    });

    it('should ignore files matching patterns', () => {
      expect(
        parser.isIgnored(path.join('node_modules', 'package', 'index.js')),
      ).toBe(true);
      expect(parser.isIgnored('app.log')).toBe(true);
      expect(parser.isIgnored(path.join('logs', 'app.log'))).toBe(true);
      expect(parser.isIgnored(path.join('dist', 'bundle.js'))).toBe(true);
      expect(parser.isIgnored('.env')).toBe(true);
      expect(parser.isIgnored(path.join('config', '.env'))).toBe(false); // .env is anchored to root （/.env はルートに固定されたパターンなので、サブディレクトリの .env は無視されない）
    });

    it('should ignore files with path-specific patterns', () => {
      expect(parser.isIgnored(path.join('src', 'temp.tmp'))).toBe(true);
      expect(parser.isIgnored(path.join('other', 'temp.tmp'))).toBe(false);
    });

    it('should handle negation patterns', () => {
      expect(parser.isIgnored(path.join('src', 'important.tmp'))).toBe(false);
    });

    it('should not ignore files that do not match patterns', () => {
      expect(parser.isIgnored(path.join('src', 'index.ts'))).toBe(false);
      expect(parser.isIgnored('README.md')).toBe(false);
    });

    it('should handle absolute paths correctly', () => {
      const absolutePath = path.join(projectRoot, 'node_modules', 'lib');
      expect(parser.isIgnored(absolutePath)).toBe(true);
    });

    // 【補足】プロジェクトルートの外にあるパスは判定対象外なので false（無視しない）を返す。
    it('should handle paths outside project root by not ignoring them', () => {
      const outsidePath = path.resolve(projectRoot, '..', 'other', 'file.txt');
      expect(parser.isIgnored(outsidePath)).toBe(false);
    });

    // 【補足】`..secret.log` は `..` で始まるが親ディレクトリ参照ではない。「ルート外」と誤判定しないことの確認。
    it('should still evaluate files whose names start with two dots', async () => {
      await createTestFile('.gitignore', '..secret.log');

      expect(parser.isIgnored('..secret.log')).toBe(true);
    });

    it('should handle relative paths correctly', () => {
      expect(parser.isIgnored(path.join('node_modules', 'some-package'))).toBe(
        true,
      );
      expect(
        parser.isIgnored(path.join('..', 'some', 'other', 'file.txt')),
      ).toBe(false);
    });

    it('should normalize path separators on Windows', () => {
      expect(parser.isIgnored(path.join('node_modules', 'package'))).toBe(true);
      expect(parser.isIgnored(path.join('src', 'temp.tmp'))).toBe(true);
    });

    // 【補足】以下はルート外を指す絶対パス風の入力や、`\` で始まる名前で例外にならないこと（堅牢性）の確認。
    // 本体が使う `ignore` パッケージは不正な相対パスを渡すと例外を投げるため、事前に弾く必要がある。
    it('should handle root path "/" without throwing error', () => {
      expect(() => parser.isIgnored('/')).not.toThrow();
      expect(parser.isIgnored('/')).toBe(false);
    });

    it('should handle absolute-like paths without throwing error', () => {
      expect(() => parser.isIgnored('/some/path')).not.toThrow();
      expect(parser.isIgnored('/some/path')).toBe(false);
    });

    it('should handle paths that start with forward slash', () => {
      expect(() => parser.isIgnored('/node_modules')).not.toThrow();
      expect(parser.isIgnored('/node_modules')).toBe(false);
    });

    it('should handle backslash-prefixed files without crashing', () => {
      expect(() => parser.isIgnored('\\backslash-file-test.txt')).not.toThrow();
      expect(parser.isIgnored('\\backslash-file-test.txt')).toBe(false);
    });

    it('should handle files with absolute-like names', () => {
      expect(() => parser.isIgnored('/backslash-file-test.txt')).not.toThrow();
      expect(parser.isIgnored('/backslash-file-test.txt')).toBe(false);
    });
  });

  // 【補足】サブディレクトリに置かれた .gitignore は、そのディレクトリ配下にだけ効く。
  // 本体はネストしたパターンをプロジェクトルート基準に書き換えて評価するので、その変換が正しいかを確認する。
  describe('nested .gitignore files', () => {
    beforeEach(async () => {
      await setupGitRepo();
      // Root .gitignore
      // ルートの .gitignore
      await createTestFile('.gitignore', 'root-ignored.txt');
      // Nested .gitignore 1
      // ネストした .gitignore その 1
      await createTestFile('a/.gitignore', '/b\nc');
      // Nested .gitignore 2
      // ネストした .gitignore その 2
      await createTestFile('a/d/.gitignore', 'e.txt\nf/g');
    });

    it('should handle nested .gitignore files correctly', async () => {
      // From root .gitignore
      // ルートの .gitignore 由来
      expect(parser.isIgnored('root-ignored.txt')).toBe(true);
      expect(parser.isIgnored('a/root-ignored.txt')).toBe(true);

      // From a/.gitignore: /b
      // a/.gitignore の `/b` 由来（先頭スラッシュなので a/ 直下の b のみ）
      expect(parser.isIgnored('a/b')).toBe(true);
      expect(parser.isIgnored('b')).toBe(false);
      expect(parser.isIgnored('a/x/b')).toBe(false);

      // From a/.gitignore: c
      // a/.gitignore の `c` 由来（スラッシュを含まないので a/ 配下の任意の深さの c）
      expect(parser.isIgnored('a/c')).toBe(true);
      expect(parser.isIgnored('a/x/y/c')).toBe(true);
      expect(parser.isIgnored('c')).toBe(false);

      // From a/d/.gitignore: e.txt
      // a/d/.gitignore の `e.txt` 由来
      expect(parser.isIgnored('a/d/e.txt')).toBe(true);
      expect(parser.isIgnored('a/d/x/e.txt')).toBe(true);
      expect(parser.isIgnored('a/e.txt')).toBe(false);

      // From a/d/.gitignore: f/g
      // a/d/.gitignore の `f/g` 由来（途中にスラッシュがあるので a/d/ 基準に固定）
      expect(parser.isIgnored('a/d/f/g')).toBe(true);
      expect(parser.isIgnored('a/f/g')).toBe(false);
    });
  });

  // In gitignore syntax `/` is always the separator and `\` is an escape
  // character, so a pattern's backslashes are content, not path separators.
  // Every expectation here was read off `git check-ignore` in a real
  // repository.
  // gitignore の構文では `/` が常に区切り文字で `\` はエスケープ文字なので、パターン中の
  // バックスラッシュはパス区切りではなく内容の一部。ここの期待値はすべて実際のリポジトリで
  // `git check-ignore` を実行して得たもの。
  // 【補足】Windows 向けに `\` を `/` へ変換する処理をパターンにまで適用してしまうと、
  // エスケープが壊れる。その回帰を防ぐテスト群。
  describe('backslash escapes in patterns', () => {
    beforeEach(async () => {
      await setupGitRepo();
    });

    it('honours an escaped space', async () => {
      await createTestFile('.gitignore', 'foo\\ bar.txt\n');

      expect(parser.isIgnored('foo bar.txt')).toBe(true);
    });

    it('honours an escaped leading hash', async () => {
      // `\#hash.txt` escapes the comment marker. Rewriting the backslash to
      // `/` turned it into `/#hash.txt`, which additionally anchored the
      // pattern to the repository root — so the rule both stopped matching
      // and changed scope.
      // `\#hash.txt` はコメント記号をエスケープしている。バックスラッシュを `/` に書き換えると
      // `/#hash.txt` になり、さらにパターンがリポジトリルートに固定されてしまう。
      // つまり、ルールがマッチしなくなるうえに適用範囲まで変わっていた。
      await createTestFile('.gitignore', '\\#hash.txt\n');

      expect(parser.isIgnored('#hash.txt')).toBe(true);
      expect(parser.isIgnored('sub/#hash.txt')).toBe(true);
    });

    it('honours escaped glob metacharacters', async () => {
      await createTestFile('.gitignore', 'a\\[b\\].txt\nlit\\*.txt\n');

      expect(parser.isIgnored('a[b].txt')).toBe(true);
      expect(parser.isIgnored('lit*.txt')).toBe(true);
      // The escape must still suppress the wildcard.
      // エスケープによってワイルドカードの意味は打ち消されたままでなければならない。
      expect(parser.isIgnored('litX.txt')).toBe(false);
    });

    it('honours an escape inside a nested .gitignore', async () => {
      // The nested path is where the prefix is assembled, so it is the case
      // that would break if the pattern were passed through a path function.
      // プレフィックスを組み立てるのはネストしたパスの場合なので、パターンをパス関数
      // （path.join 等）に通してしまうと壊れるのはこのケース。
      await createTestFile('.gitignore', '');
      await createTestFile('a/b/.gitignore', 'foo\\ bar.txt\n');

      expect(parser.isIgnored('a/b/foo bar.txt')).toBe(true);
      expect(parser.isIgnored('a/b/x/foo bar.txt')).toBe(true);
    });

    it('still expands nested patterns the documented way', async () => {
      // The guard against over-correcting: the three rules in the comment
      // above the prefix assembly must survive it unchanged.
      // 修正のしすぎを防ぐガード: プレフィックス組み立て部分のコメントにある 3 つの規則が、
      // 変わらず保たれていなければならない。
      await createTestFile('.gitignore', '');
      await createTestFile('a/b/.gitignore', 'c\nd/e\n/f\n');

      // `c` -> /a/b/**/c
      // `c` → /a/b/**/c（配下の任意の深さ）
      expect(parser.isIgnored('a/b/c')).toBe(true);
      expect(parser.isIgnored('a/b/x/c')).toBe(true);
      // `d/e` -> /a/b/d/e
      // `d/e` → /a/b/d/e（途中にスラッシュがあるので固定）
      expect(parser.isIgnored('a/b/d/e')).toBe(true);
      expect(parser.isIgnored('a/b/x/d/e')).toBe(false);
      // `/f` -> /a/b/f
      // `/f` → /a/b/f（先頭スラッシュで固定）
      expect(parser.isIgnored('a/b/f')).toBe(true);
      expect(parser.isIgnored('a/b/x/f')).toBe(false);
    });
  });

  // A trailing `/` means "directories only"; it is not a separator that
  // anchors the pattern. Every expectation here was read off `git
  // check-ignore` in a real repository. This needs its own setup because the
  // suite above ignores `a/b` outright, which would stop `a/b/.gitignore`
  // from being consulted at all.
  // 末尾の `/` は「ディレクトリのみ」を意味し、パターンを固定する区切り文字ではない。
  // ここの期待値はすべて実際のリポジトリで `git check-ignore` を実行して得たもの。
  // 上のスイートは `a/b` 自体を無視するため `a/b/.gitignore` がそもそも参照されなくなる。
  // そのためこのスイートは独自のセットアップが必要。
  describe('directory-only patterns in a nested .gitignore', () => {
    beforeEach(async () => {
      await setupGitRepo();
      await createTestFile('.gitignore', '');
    });

    it('applies below the nested ignore file, not only beside it', async () => {
      // git expands `foo/` in `a/b/.gitignore` to `/a/b/**/foo/`.
      // git は `a/b/.gitignore` 内の `foo/` を `/a/b/**/foo/` に展開する。
      await createTestFile('a/b/.gitignore', 'foo/');

      expect(parser.isIgnored('a/b/foo/f')).toBe(true);
      expect(parser.isIgnored('a/b/x/foo/f')).toBe(true);
      expect(parser.isIgnored('a/b/x/y/foo/f')).toBe(true);
      // Still scoped to the ignore file's own directory.
      // それでも適用範囲は ignore ファイル自身のディレクトリ配下に限られる。
      expect(parser.isIgnored('a/foo/f')).toBe(false);
    });

    it('still matches directories only', async () => {
      await createTestFile('a/b/.gitignore', 'foo/');

      // `foo` here is a file, not a directory, so git leaves it alone. The
      // `**/` prefix must not cost the trailing slash its meaning.
      // ここの `foo` はディレクトリでなくファイルなので、git は無視しない。
      // `**/` プレフィックスを付けたせいで末尾スラッシュの意味が失われてはならない。
      expect(parser.isIgnored('a/b/x/foo')).toBe(false);
    });

    it('leaves an anchored directory-only pattern anchored', async () => {
      // The guard against over-correcting: `/foo/` has a leading slash, so it
      // matches `a/b/foo/` alone and must not gain the `**/` prefix.
      // 修正のしすぎを防ぐガード: `/foo/` は先頭スラッシュがあるので `a/b/foo/` だけにマッチし、
      // `**/` プレフィックスを付けてはならない。
      await createTestFile('a/b/.gitignore', '/foo/');

      expect(parser.isIgnored('a/b/foo/f')).toBe(true);
      expect(parser.isIgnored('a/b/x/foo/f')).toBe(false);
    });

    it('leaves a mid-path directory-only pattern anchored', async () => {
      // `c/d/` has a real interior separator, so the trailing slash is not
      // the only slash and the pattern stays anchored.
      // `c/d/` には本当の途中区切りがあり、末尾スラッシュが唯一のスラッシュではないので、
      // パターンは固定されたままになる。
      await createTestFile('a/b/.gitignore', 'c/d/');

      expect(parser.isIgnored('a/b/c/d/f')).toBe(true);
      expect(parser.isIgnored('a/b/x/c/d/f')).toBe(false);
    });
  });

  // 【補足】優先順位: git では「より深い（具体的な）場所のルールが勝つ」。
  // .git/info/exclude < ルート .gitignore < ネストした .gitignore の順に後から評価され、後のルールが優先される。
  describe('precedence rules', () => {
    beforeEach(async () => {
      await setupGitRepo();
    });

    it('should prioritize nested .gitignore over root .gitignore', async () => {
      await createTestFile('.gitignore', '*.log');
      await createTestFile('a/b/.gitignore', '!special.log');

      expect(parser.isIgnored('a/b/any.log')).toBe(true);
      expect(parser.isIgnored('a/b/special.log')).toBe(false);
    });

    it('should prioritize .gitignore over .git/info/exclude', async () => {
      // Exclude all .log files
      // すべての .log ファイルを除外する
      await createTestFile(path.join('.git', 'info', 'exclude'), '*.log');
      // But make an exception in the root .gitignore
      // ただしルートの .gitignore で例外を作る
      await createTestFile('.gitignore', '!important.log');

      expect(parser.isIgnored('some.log')).toBe(true);
      expect(parser.isIgnored('important.log')).toBe(false);
      expect(parser.isIgnored(path.join('subdir', 'some.log'))).toBe(true);
      expect(parser.isIgnored(path.join('subdir', 'important.log'))).toBe(
        false,
      );
    });
  });

  // Every expectation below was read off `git check-ignore` in a real
  // repository rather than off the documentation.
  // 以下の期待値はすべて、ドキュメントからではなく実際のリポジトリで `git check-ignore` を実行して得たもの。
  // 【補足】行の前後の空白・CRLF・インデントされた `#` の扱いは、安易に trim() すると git と食い違う。
  describe('pattern whitespace', () => {
    beforeEach(async () => {
      await setupGitRepo();
    });

    it('keeps leading whitespace as part of the pattern', async () => {
      await createTestFile('.gitignore', ' leading.txt\n');

      // Both directions matter. `trim()` did not merely fail to ignore the
      // right file, it ignored the wrong one instead, so an assertion on the
      // first line alone would also pass for the broken implementation.
      // 両方向の確認が重要。`trim()` していた実装は正しいファイルを無視し損ねただけでなく、
      // 代わりに間違ったファイルを無視していた。そのため 1 行目のアサーションだけでは、
      // 壊れた実装でもテストが通ってしまう。
      expect(parser.isIgnored(' leading.txt')).toBe(true);
      expect(parser.isIgnored('leading.txt')).toBe(false);
    });

    it('still drops unescaped trailing whitespace', async () => {
      await createTestFile('.gitignore', 'trail.txt   \n');

      expect(parser.isIgnored('trail.txt')).toBe(true);
    });

    it('still skips blank and whitespace-only lines', async () => {
      await createTestFile('.gitignore', '\n   \n\t\nkept.txt\n');

      expect(parser.isIgnored('kept.txt')).toBe(true);
      // A whitespace-only line must not survive as a pattern of its own.
      // 空白だけの行が独立したパターンとして残ってはならない。
      expect(parser.isIgnored('other.txt')).toBe(false);
    });

    it('treats an indented # as a pattern rather than a comment', async () => {
      // git honours `#` as a comment only as the first character of the line.
      // Trimming first hid that: `  #hash.txt` was discarded as a comment.
      // git が `#` をコメントとみなすのは行頭の文字であるときだけ。
      // 先に trim していたためにそれが隠れ、`  #hash.txt` がコメントとして捨てられていた。
      await createTestFile('.gitignore', '  #hash.txt\n# real comment\n');

      expect(parser.isIgnored('  #hash.txt')).toBe(true);
      expect(parser.isIgnored('real comment')).toBe(false);
    });

    // 【補足】Windows の改行（CRLF）で書かれた .gitignore でも、行末の \r がパターンに混ざらないことの確認。
    it('reads patterns from a CRLF .gitignore', async () => {
      await createTestFile('.gitignore', 'crlf.txt\r\nsecond.txt\r\n');

      expect(parser.isIgnored('crlf.txt')).toBe(true);
      expect(parser.isIgnored('second.txt')).toBe(true);
    });
  });
});
