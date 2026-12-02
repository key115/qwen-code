/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロジェクト内の `.gitignore` 群と `.git/info/exclude` を
// プロセス内で解析し、あるパスが Git の無視対象かを判定する GitIgnoreParser を提供する。
// - 実際のパターンマッチは npm パッケージ `ignore` に任せ、ここでは「ネストした .gitignore の
//   パターンをプロジェクトルート基準に書き換える」処理と、ディレクトリ単位のキャッシュを担う。
// - 主な呼び出し元: packages/core/src/services/fileDiscoveryService.ts（ファイル探索・
//   read_many_files / glob などのツールが使う無視判定）。
// - 関連: ./qwenIgnoreParser.ts（.qwenignore 用の同種パーサー）、./git-ignore.ts（git 本体を使う別実装）。
import * as fs from 'node:fs';
import * as path from 'node:path';
import ignore from 'ignore';
import { isPathWithinRoot } from './workspaceContext.js';

// 【補足】無視判定の最小インターフェース。fileDiscoveryService はこの型で受け取るので、
// テストではモックに差し替えやすい（TypeScript の interface は構造的型付けで、
// Java と違い implements を書かなくても形が合えば代入できる）。
export interface GitIgnoreFilter {
  isIgnored(filePath: string): boolean;
}

export class GitIgnoreParser implements GitIgnoreFilter {
  // 【補足】判定の基準となるプロジェクトルート（絶対パス）。
  private projectRoot: string;
  // 【補足】ディレクトリの絶対パス → そのディレクトリの .gitignore から読んだ（書き換え済み）パターン。
  // .gitignore が無い場合は空配列をキャッシュして再読込を避ける。
  private cache: Map<string, string[]> = new Map();
  // 【補足】.git/info/exclude のパターン。undefined は「まだ読んでいない」を表す遅延初期化用。
  private globalPatterns: string[] | undefined;
  // Compiled ignore matcher memoized per directory chain — see getIgnorerForDir.
  // ディレクトリの連なりごとにメモ化した、コンパイル済みの ignore マッチャー（getIgnorerForDir 参照）。
  // 【補足】ReturnType<typeof ignore> は「ignore() 関数の戻り値の型」を取り出す型演算。
  private ignorerCache: Map<string, ReturnType<typeof ignore>> = new Map();

  constructor(projectRoot: string) {
    this.projectRoot = path.resolve(projectRoot);
  }

  // 【補足】1 つのパターンファイル（.gitignore または .git/info/exclude）を読み、
  // `ignore` ライブラリにそのまま渡せる「プロジェクトルート基準」のパターン配列に変換する。
  // ファイルが読めなければ空配列。
  private loadPatternsForFile(patternsFilePath: string): string[] {
    let content: string;
    try {
      content = fs.readFileSync(patternsFilePath, 'utf-8');
    } catch (_error) {
      return [];
    }

    const isExcludeFile = patternsFilePath.endsWith(
      path.join('.git', 'info', 'exclude'),
    );

    // 【補足】.git/info/exclude はルートの .gitignore と同じ扱い（基準ディレクトリ '.'）。
    // それ以外は「その .gitignore があるディレクトリ」のルートからの相対パスが基準になる。

    const relativeBaseDir = isExcludeFile
      ? '.'
      : path.dirname(path.relative(this.projectRoot, patternsFilePath));

    // Git strips a trailing CR, so that CRLF files work, and nothing else.
    // Leading whitespace is part of the pattern, and trailing whitespace is
    // stripped only when it is not backslash-escaped — both rules the `ignore`
    // library already applies to the raw pattern text. `trim()` overrode them
    // and inverted the match: a pattern ` leading.txt` stopped matching
    // ` leading.txt` and started matching `leading.txt` instead. A comment is
    // likewise a line whose FIRST character is `#`, so `  #foo` is a pattern to
    // git rather than a comment, and testing the untrimmed line reproduces that.
    //
    // 日本語
    // Git は CRLF のファイルでも動くよう末尾の CR を取り除くだけで、それ以外は何もしない。
    // 先頭の空白はパターンの一部であり、末尾の空白はバックスラッシュでエスケープされて
    // いない場合にのみ取り除かれる。この 2 つのルールは `ignore` ライブラリが生のパターン文字列に
    // 対してすでに適用している。以前の `trim()` はそれを上書きしてマッチを逆転させていた。
    // パターン ` leading.txt` が ` leading.txt` にマッチしなくなり、代わりに `leading.txt` に
    // マッチするようになっていた。同様に、コメントは「最初の文字が `#`」の行なので、
    // `  #foo` は git にとってコメントではなくパターンであり、trim しない行で判定すればそれを再現できる。
    // 【補足】処理の流れ: 行分割 → 末尾 CR 除去 → 空行・コメント行を除外 → 各パターンを書き換え → 空を除外。
    return content
      .split('\n')
      .map((p) => (p.endsWith('\r') ? p.slice(0, -1) : p))
      .filter((p) => p.trim() !== '' && !p.startsWith('#'))
      .map((p) => {
        const isNegative = p.startsWith('!');
        if (isNegative) {
          p = p.substring(1);
        }

        const isAnchoredInFile = p.startsWith('/');
        if (isAnchoredInFile) {
          p = p.substring(1);
        }

        // An empty pattern can result from a negated pattern like `!`,
        // which we can ignore.
        // `!` のような否定パターンからは空のパターンが生じ得るが、それは無視してよい。
        if (p === '') {
          return '';
        }

        let newPattern = p;
        if (relativeBaseDir && relativeBaseDir !== '.') {
          // Only in nested .gitignore files, the patterns need to be modified according to:
          // - If `a/b/.gitignore` defines `/c` then it needs to be changed to `/a/b/c`
          // - If `a/b/.gitignore` defines `c` then it needs to be changed to `/a/b/**/c`
          // - If `a/b/.gitignore` defines `c/d` then it needs to be changed to `/a/b/c/d`
          //
          // 日本語
          // ネストした .gitignore の場合に限り、パターンを次のように書き換える必要がある:
          // - `a/b/.gitignore` が `/c` を定義していたら `/a/b/c` に変える
          // - `a/b/.gitignore` が `c` を定義していたら `/a/b/**/c` に変える
          // - `a/b/.gitignore` が `c/d` を定義していたら `/a/b/c/d` に変える
          // 【補足】`ignore` ライブラリは 1 つのルートに対するパターン集合しか扱えないため、
          // 各ディレクトリの .gitignore をプロジェクトルート基準のパターンに変換して 1 つにまとめている。

          // A trailing `/` is not a separator for this test — it only means
          // "directories only". Git anchors a pattern when a `/` appears at
          // the start or in the middle, so `foo/` in `a/b/.gitignore` means
          // `/a/b/**/foo/` and still matches `a/b/x/foo/`, while `c/d` stays
          // anchored as `/a/b/c/d`. Counting the trailing slash made every
          // directory-only rule in a nested ignore file stop applying below
          // its own directory.
          //
          // 日本語
          // 末尾の `/` はこの判定上の区切り文字ではなく、「ディレクトリのみ」を意味するだけ。
          // Git は先頭または途中に `/` があるパターンをアンカー（固定位置）扱いにするので、
          // `a/b/.gitignore` 内の `foo/` は `/a/b/**/foo/` を意味し `a/b/x/foo/` にもマッチする。
          // 一方 `c/d` は `/a/b/c/d` としてアンカーされたままになる。末尾スラッシュも数えていた
          // 以前の実装では、ネストした ignore ファイル内のディレクトリ限定ルールがすべて、
          // 自身のディレクトリより下で効かなくなっていた。
          const withoutDirSuffix = p.endsWith('/') ? p.slice(0, -1) : p;
          // The prefix is assembled by hand rather than with path.join so the
          // pattern text is never passed through a platform path function.
          // `relativeBaseDir` comes from path.relative and is the only piece
          // that can hold a platform separator, so it is the only piece that
          // is normalised.
          //
          // 日本語
          // パターン文字列がプラットフォーム依存のパス関数を通らないよう、接頭辞は path.join を
          // 使わず手で組み立てる。`relativeBaseDir` は path.relative 由来で、プラットフォームの
          // 区切り文字（Windows の `\`）を含み得る唯一の部分なので、正規化するのはそこだけ。
          const baseDir = relativeBaseDir.replace(/\\/g, '/');
          // If no slash and not anchored in file, it matches files in any
          // subdirectory.
          // スラッシュを含まず、ファイル内でアンカーもされていなければ、任意の深さの
          // サブディレクトリのファイルにマッチする。
          const anyDepth =
            !isAnchoredInFile && !withoutDirSuffix.includes('/') ? '**/' : '';
          newPattern = `/${baseDir}/${anyDepth}${p}`;
        }

        // Anchor the pattern if originally anchored
        // 元がアンカー付きなら、書き換え後のパターンもアンカーする
        if (isAnchoredInFile && !newPattern.startsWith('/')) {
          newPattern = '/' + newPattern;
        }

        if (isNegative) {
          newPattern = '!' + newPattern;
        }

        // No blanket backslash rewrite here. In gitignore syntax `/` is always
        // the separator and `\` is an escape character, so rewriting every
        // backslash to `/` corrupted the pattern instead of normalising it:
        // `foo\ bar.txt` became `foo/ bar.txt`, `\#hash.txt` became
        // `/#hash.txt` (a comment escape turned into a root anchor) and
        // `a\[b\].txt` became `a/[b/].txt`. Windows separators can only enter
        // through `relativeBaseDir`, which is normalised at its source above.
        //
        // 日本語
        // ここではバックスラッシュを一括で書き換えない。gitignore の構文では `/` が常に区切り文字で
        // `\` はエスケープ文字なので、すべてのバックスラッシュを `/` に変えると正規化ではなく
        // パターンの破壊になる: `foo\ bar.txt` は `foo/ bar.txt` に、`\#hash.txt` は
        // `/#hash.txt`（コメントのエスケープがルートアンカーに化ける）に、`a\[b\].txt` は
        // `a/[b/].txt` になっていた。Windows の区切り文字は `relativeBaseDir` からしか
        // 入り込まず、それは上で発生源において正規化済み。
        return newPattern;
      })
      .filter((p) => p !== '');
  }

  // 【補足】公開 API。filePath（プロジェクトルートからの相対 or 絶対パス。末尾 `/` ならディレクトリ扱い）が
  // 無視対象なら true。ルート外・ルート自身・例外発生時は false（= 無視しない）を返す安全側の設計。
  isIgnored(filePath: string): boolean {
    if (!filePath || typeof filePath !== 'string') {
      return false;
    }

    try {
      const isDir = filePath.endsWith('/');
      const resolved = path.resolve(this.projectRoot, filePath);
      const relativePath = path.relative(this.projectRoot, resolved);

      if (
        relativePath === '' ||
        !isPathWithinRoot(resolved, this.projectRoot)
      ) {
        return false;
      }

      // Even in windows, Ignore expects forward slashes.
      // Windows でも、ignore ライブラリはスラッシュ区切りを期待する。
      let normalizedPath = relativePath.replace(/\\/g, '/');
      // Preserve trailing '/' so directory-only patterns (e.g. `node_modules/`)
      // are matched correctly by the ignore library.
      // ディレクトリ限定パターン（例: `node_modules/`）が ignore ライブラリで正しく
      // マッチするよう、末尾の '/' を保持する。
      if (isDir && !normalizedPath.endsWith('/')) {
        normalizedPath += '/';
      }

      if (normalizedPath.startsWith('/') || normalizedPath === '') {
        return false;
      }

      // The applicable rules depend only on the containing directory chain,
      // so the compiled matcher is built once per directory and reused for
      // every entry in it. Previously a fresh ignore() instance (with full
      // pattern recompilation) was constructed on every call — costly when
      // glob queries thousands of entries during traversal pruning.
      //
      // 日本語
      // 適用されるルールは、そのパスを含むディレクトリの連なりだけで決まる。そのため
      // コンパイル済みマッチャーはディレクトリごとに 1 回だけ作り、中の全エントリで再利用する。
      // 以前は呼び出しのたびに新しい ignore() インスタンスを（全パターンの再コンパイル込みで）
      // 作っており、glob が走査の枝刈り（traversal pruning）中に何千ものエントリを問い合わせると高コストだった。
      const ig = this.getIgnorerForDir(path.dirname(resolved));
      return ig.ignores(normalizedPath);
    } catch (_error) {
      return false;
    }
  }

  /**
   * Builds (and memoizes) the compiled ignore matcher for a directory: the
   * union of `.git`, `.git/info/exclude`, and every `.gitignore` from the
   * project root down to `leafDir`. Honors git's rule that once an ancestor
   * directory is itself ignored, deeper `.gitignore` files are not consulted.
   *
   * 日本語
   * あるディレクトリ用のコンパイル済み ignore マッチャーを構築（してメモ化）する。
   * 内容は `.git`、`.git/info/exclude`、およびプロジェクトルートから `leafDir` までの
   * 各 `.gitignore` の和集合。祖先ディレクトリ自体が無視されたら、それより深い
   * `.gitignore` は参照しないという git のルールに従う。
   */
  private getIgnorerForDir(leafDir: string): ReturnType<typeof ignore> {
    const cached = this.ignorerCache.get(leafDir);
    if (cached) {
      return cached;
    }

    const ig = ignore();

    // Always ignore .git directory
    // .git ディレクトリは常に無視する
    ig.add('.git');

    // Load global patterns from .git/info/exclude on first use
    // 初回使用時に .git/info/exclude からグローバルパターンを読み込む
    if (this.globalPatterns === undefined) {
      const excludeFile = path.join(
        this.projectRoot,
        '.git',
        'info',
        'exclude',
      );
      this.globalPatterns = fs.existsSync(excludeFile)
        ? this.loadPatternsForFile(excludeFile)
        : [];
    }
    ig.add(this.globalPatterns);

    // Collect the directory chain root..leafDir.
    // ルートから leafDir までのディレクトリの連なりを集める。
    // 【補足】例: root=/p, leafDir=/p/a/b → ['/p', '/p/a', '/p/a/b']。浅い順に .gitignore を適用するため。
    const dirsToVisit = [this.projectRoot];
    if (leafDir !== this.projectRoot) {
      const relativeLeaf = path.relative(this.projectRoot, leafDir);
      // Guard against a leafDir outside the project root.
      // プロジェクトルート外の leafDir を防ぐ。
      if (!relativeLeaf.startsWith('..') && !path.isAbsolute(relativeLeaf)) {
        let currentAbsDir = this.projectRoot;
        for (const part of relativeLeaf.split(path.sep)) {
          currentAbsDir = path.join(currentAbsDir, part);
          dirsToVisit.push(currentAbsDir);
        }
      }
    }

    for (const dir of dirsToVisit) {
      const relativeDir = path.relative(this.projectRoot, dir);
      if (relativeDir) {
        // Append trailing '/' so directory-only patterns (e.g. `logs/`) match.
        // ディレクトリ限定パターン（例: `logs/`）がマッチするよう末尾に '/' を付ける。
        const normalizedRelativeDir = relativeDir.replace(/\\/g, '/') + '/';
        if (ig.ignores(normalizedRelativeDir)) {
          // This directory is ignored by an ancestor's .gitignore.
          // According to git behavior, we don't need to process this
          // directory's .gitignore, as nothing inside it can be un-ignored.
          //
          // 日本語
          // このディレクトリは祖先の .gitignore によって無視されている。git の挙動では、
          // 中身を「無視解除」することはできないので、このディレクトリの .gitignore を
          // 処理する必要はない。
          break;
        }
      }

      if (this.cache.has(dir)) {
        const patterns = this.cache.get(dir);
        if (patterns) {
          ig.add(patterns);
        }
      } else {
        const gitignorePath = path.join(dir, '.gitignore');
        if (fs.existsSync(gitignorePath)) {
          const patterns = this.loadPatternsForFile(gitignorePath);
          this.cache.set(dir, patterns);
          ig.add(patterns);
        } else {
          this.cache.set(dir, []); // Cache miss （.gitignore がないことをキャッシュ）
        }
      }
    }

    this.ignorerCache.set(leafDir, ig);
    return ig;
  }
}
