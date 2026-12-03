/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The digest must cover exactly the review sources the bundle contains.
//
// Deciding that by filename has now been wrong four times: `.test.ts` files,
// then `__fixtures__/`, then `lib/test-utils.ts` (test support with a
// production-looking name), then `.DS_Store`. Each was found by a reviewer
// after it shipped, and each produced the same failure — a warning that a
// review command changed, fired by an edit to a file the bundle cannot
// contain, which is the one thing this check must never do.
//
// So the rule stops being a list somebody remembers to extend. This asserts
// the property the list is trying to approximate: every file the digest folds
// in is reachable from production code, and nothing reachable is left out.
//
// The walk is over the real working tree, so it needs a full checkout: a
// sparse or partial clone fails this test without anything being wrong.
// ダイジェストには実際にバンドルに含まれるレビュー用ソースだけを過不足なく含める。
// ファイル名による判定では、テスト本体、フィクスチャ、本番風の名前のテスト用ヘルパー、.DS_Store を誤って含める問題が続き、4回とも出荷後のレビューで見つかった。
// いずれもバンドルに入らないファイルの編集で警告していた。
// 除外リストを人が覚えて追加することに頼らず、含めた全ファイルが本番コードから到達でき、到達できるファイルが漏れていないことを検証する。
// 実際の作業ツリーをたどるので完全なチェックアウトが必要。
// 部分クローンでは製品に問題がなくてもこのテストは失敗する。
//
// 【補足】このファイルの役割: stale-bundle.ts が計算する「レビュー用ソースのダイジェスト（SHA-256）」の対象範囲を検証するテスト。
// stale-bundle.ts は、/review が実行するビルド済みバンドル（dist/cli.js）が作業ツリーのレビュー用ソースからビルドされたものかを、
// packages/cli/src/commands/review/ 配下などのソースのハッシュで判定し、古ければ警告する。対象の絞り込みには
// DIGESTED_EXTENSIONS（拡張子の許可リスト。.DS_Store などはここで落ちる）、NOT_BUNDLED_RE（.test. / .spec. のファイル名）、
// NOT_BUNDLED_DIR（__fixtures__ / __snapshots__）、NOT_BUNDLED_FILE（test-utils.ts）を使う。このテストは、それらで選んだ集合が
// 「review.ts から import をたどって到達できるファイル（＝esbuild がバンドルに入れるもの）」と一致することを、
// 簡易的な import スキャナー（localImports()）で双方向に検証する。

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import {
  basename,
  dirname,
  extname,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  DIGESTED_EXTENSIONS,
  NOT_BUNDLED_DIR,
  NOT_BUNDLED_FILE,
  NOT_BUNDLED_RE,
} from './stale-bundle.js';
import { stripComments } from './js-source.js';

// 【補足】import.meta.dirname は ESM で現在のファイルのディレクトリを表す（CommonJS の __dirname 相当）。
// lib/ から 6 階層上がリポジトリのルート。
const repoRoot = resolve(
  import.meta.dirname,
  '..',
  '..',
  '..',
  '..',
  '..',
  '..',
);
const reviewDir = join(
  repoRoot,
  'packages',
  'cli',
  'src',
  'commands',
  'review',
);

/** Every file under `dir`, tests and fixtures included. */
// テストやフィクスチャを含む dir 配下の全ファイル。
// 【補足】function* はジェネレーター関数で、yield で 1 件ずつ値を返す（Java の Iterator を手書きせずに書ける）。
// yield* は再帰呼び出しの結果をそのまま流す。呼び出し側は [...allFiles(dir)] で配列にしている。
function* allFiles(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) yield* allFiles(full);
    else if (e.isFile()) yield full;
  }
}

/**
 * Whether a static `import`/`export … from` clause is a statement-level
 * type-only form esbuild erases wholesale: a leading `type` with a clause of
 * type-import shape — `type {…}`, `type *…`, or `type` plus exactly one
 * identifier. Under this repo's `verbatimModuleSyntax` a specifier-level
 * `type` prefix is NOT that form: esbuild erases only the specifier and keeps
 * the statement as a side-effect import, so `import { type T } from './b.js'`
 * still puts `b.js` in the bundle, and every named clause is an edge.
 * Counting an erased statement as an edge would fold a never-bundled module
 * into what production imports — a file the digest hashes but the bundle
 * cannot contain passing the guard that exists to reject it.
 */
// 静的な import や再エクスポートが、esbuild が文全体を消す型専用形式かを調べる。
// 先頭の type に名前付きリスト、アスタリスク、または識別子1つだけが続く形式が該当する。
// verbatimModuleSyntax では指定子単位の type はその指定子だけが消え、文は副作用のための import として残るので、名前付きの節は到達経路になる。
// 消える文まで経路に数えると、本番には入らないのにハッシュしたファイルを見逃す。
function isTypeOnlyClause(clause: string): boolean {
  return /^\s*type\s+(?:[{*]|[A-Za-z_$][\w$]*\s*$)/.test(clause);
}

// 【補足】isTest はテストファイル名（.test. / .spec.）、isFixture は review/ からの相対パスのどこかに
// __fixtures__ などの除外ディレクトリを含むかを判定する。stale-bundle.ts の除外規則をそのまま使う。
const isTest = (f: string) => NOT_BUNDLED_RE.test(basename(f));
const isFixture = (f: string) =>
  relative(reviewDir, f)
    .split(sep)
    .some((part) => NOT_BUNDLED_DIR.has(part));

/** The modules `f` imports from within this repo, resolved to real paths. */
// f がこのリポジトリ内からインポートするモジュールを実体のパスに解決したもの。
function localImports(f: string): string[] {
  // Comments dropped, which is what the scans below must read: esbuild's
  // lexer ignores comments, so a comment inside a multi-line import clause
  // must neither hide the edge (a comment carrying `;` or `'` defeats the
  // clause capture for the whole statement) nor fake one (a comment-
  // decorated `import type …` would escape `isTypeOnlyClause` and count a
  // clause esbuild erases). Literals survive — the agent prompts embed both
  // comment markers.
  // esbuild の字句解析と同じく、下の走査ではコメントを除く。
  // 複数行の import 節のコメントに区切り記号が入って経路が消えたり、型専用の節に挟んだコメントで経路があるように見えたりしてはいけない。
  // エージェント向けプロンプトのリテラルには両方のコメント記号が含まれるので、リテラルは残す。
  const src = stripComments(readFileSync(f, 'utf8'));
  const specs: string[] = [];
  // `from '…'` / `export … from '…'`, `await import('…')` — the directory
  // has nine dynamic edges, and a helper reached only that way would be
  // invisible here — and bare `import '…'`, which esbuild bundles for its
  // side effects. Statement-level type-only forms (`import type …`,
  // `export type …`) are the opposite gap: esbuild erases them wholesale, so
  // counting one folds a never-bundled file into what production imports.
  // Specifier-level `type` prefixes are edges, not that gap — see
  // `isTypeOnlyClause`.
  // 静的な import と再エクスポート、動的 import、副作用だけを目的とする import をたどる。
  // このディレクトリでは動的な経路が9つあり、それだけで到達するヘルパーもある。
  // 一方、文全体が型専用なら esbuild が完全に消すため数えない。
  // 指定子単位の type は文が残るので経路になる。
  // 詳細は isTypeOnlyClause を参照する。
  // 【補足】3 つの正規表現: (1) `import/export … from '<相対パス>'`（m[2] が節、m[3] が指定子）、
  // (2) `import('<相対パス>')` の動的 import、(3) `import '<相対パス>'` の副作用 import。いずれも '.' で始まる単一引用符の相対パスだけを対象とし、
  // パッケージ名の import（外部依存）は数えない。
  for (const m of src.matchAll(
    /\b(import|export)\b([^;'"]*)\bfrom\s+'(\.[^']+)'/g,
  )) {
    if (!isTypeOnlyClause(m[2])) specs.push(m[3]);
  }
  for (const m of src.matchAll(/\bimport\s*\(\s*'(\.[^']+)'\s*\)/g))
    specs.push(m[1]);
  for (const m of src.matchAll(/\bimport\s+'(\.[^']+)'/g)) specs.push(m[1]);

  const out: string[] = [];
  for (const raw of specs) {
    // The literal specifier first — `'./data.json'` keeps its extension, and
    // a NodeNext `.mts` module is imported as `'./foo.mjs'` — then every
    // extension the digest admits, with and without an `index` file, because
    // esbuild resolves `./sub.ts` and `./sub/index.tsx` alike. These two
    // lists must agree: a production module in an extension this closure
    // cannot resolve is digested but never lands in `reachable`, and a
    // correct change reddens this test with a wrong diagnosis.
    // まず指定子をそのまま試す。
    // JSON は拡張子を保ち、NodeNext の .mts は .mjs でインポートする。
    // 続いてダイジェスト対象の各拡張子について、そのファイルとディレクトリ内の index の両方を試す。
    // esbuild が直接のファイルも index.tsx も解決するため。
    // 解決する拡張子とダイジェストの対象がずれると、正しい本番モジュールでも到達不能と誤判定してテストが失敗する。
    const spec = raw.replace(/\.(?:m|c)?jsx?$/, '');
    const candidates = [
      resolve(dirname(f), raw),
      ...[...DIGESTED_EXTENSIONS.code].flatMap((ext) => [
        resolve(dirname(f), spec + ext),
        resolve(dirname(f), spec, `index${ext}`),
      ]),
    ];
    for (const candidate of candidates) {
      try {
        readFileSync(candidate);
        out.push(candidate);
        break;
      } catch {
        // try the next candidate
        // 次の候補を試す。
      }
    }
  }
  return out;
}

describe('the staleness digest covers only what the bundle can contain', () => {
  const files = [...allFiles(reviewDir)];
  // Exactly what the digest folds in: the code roots' walk, extension
  // allowlist first and the test/fixture exclusions on top of it.
  // ダイジェストに実際に入るファイル。
  // コードルートをたどり、拡張子の許可リストを適用して、テストとフィクスチャを除く。
  const digestedFiles = files.filter(
    (f) =>
      DIGESTED_EXTENSIONS.code.has(extname(f)) &&
      !isTest(f) &&
      !isFixture(f) &&
      !NOT_BUNDLED_FILE.has(basename(f)),
  );

  // What production reaches — the transitive closure from `review.ts`, not a
  // flat union of every file's direct imports: a mutually-importing cluster
  // of production-named files that nothing else imports passes a union while
  // never reaching the bundle. `review.ts` sits outside this directory and
  // is where every subcommand is registered; leaving it out makes each
  // command look test-only, which is what the first draft of this guard did.
  // The closure is seeded from `review/` plus `review.ts`: the day a review
  // lib is imported from outside that closure, files here read as
  // unreachable and this test fails on a change that is correct — widen the
  // closure before believing the finding.
  // review.ts から始めて間接的な import までたどり、本番から到達できるものを求める。
  // 全ファイルの直接 import を単純に合併すると、互いに参照するだけで本番から呼ばれない一群まで含んでしまう。
  // 全サブコマンドを登録する review.ts はこのディレクトリの外にあり、初稿のように除くと各コマンドがテスト専用に見える。
  // 探索の起点は review/ と review.ts。
  // その範囲外からレビュー用ライブラリを参照するようになったら、到達不能の指摘を採用する前に探索範囲を広げる。
  // 【補足】キューを使った幅優先探索（BFS）。review.ts から始め、localImports() で得た依存を順に追加し、
  // 訪問済み（reachable に入っているもの）は飛ばす。結果は本番から到達可能な全ファイルの集合。
  const reachable = new Set<string>();
  {
    const queue = [join(reviewDir, '..', 'review.ts')];
    while (queue.length > 0) {
      const from = queue.shift()!;
      if (reachable.has(from)) continue;
      reachable.add(from);
      for (const dep of localImports(from)) queue.push(dep);
    }
  }

  it('folds in no module that only tests import', () => {
    // `lib/test-utils.ts` is the one that got through: a `.ts` with no `.test.`
    // in its name, imported by two test files and nothing else. A future one
    // fails here instead of in a review.
    // Every extension, not just `.ts`: a test-only `.tsx` or `.mts` helper is
    // the same defect with a different suffix.
    // No `importedBySomeTest` conjunct: a file nothing imports at all is just
    // as unreachable from the bundle as one only tests import, and requiring a
    // test importer let an orphan through.
    // 以前はテスト2本からしか参照されない lib/test-utils.ts が、名前に .test. を含まないため通っていた。
    // 今度はレビュー前に検出する。
    // 拡張子が .tsx や .mts でも同じ。
    // どこからも参照されないファイルもテストだけが参照するものと同様バンドルに入らないので、参照元テストの存在は条件にしない。
    const entryPoints = new Set([join(reviewDir, '..', 'review.ts')]);
    const unreachable = digestedFiles.filter(
      (f) => !reachable.has(f) && !entryPoints.has(f),
    );
    expect(
      unreachable.map((f) => relative(repoRoot, f)),
      'an unimported file here is either test-only support or a scratch file — or the closure missed it: the scanner sees only single-quoted relative import literals and is seeded from review.ts, so widen the seed set before believing this finding',
    ).toEqual([]);
  });

  describe('the clause classifier reads imports the way esbuild does', () => {
    // The classifier is the oracle for what the bundle reaches; a clause
    // esbuild erases must not count as an edge, and one it keeps must.
    // バンドルへの到達性の判断基準として、esbuild が消す節は経路に数えず、残す節は数えることを検証する。
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'digest-guard-'));
      writeFileSync(join(dir, 'b.ts'), 'export const v = 1;\n');
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    // 【補足】一時ディレクトリに `<statement> from './b.js';` だけを書いた a.ts を作り、localImports() が b.ts への経路を
    // 返すかどうかを調べるヘルパー。戻り値が [b] なら経路あり、[] なら経路なし。
    const edgesOf = (statement: string): string[] => {
      const importer = join(dir, 'a.ts');
      writeFileSync(importer, `${statement} from './b.js';\n`);
      return localImports(importer);
    };

    it('drops the clauses esbuild erases wholesale', () => {
      // Statement-level forms only — `import type …` / `export type …`.
      // 文全体が型専用となる import type と export type に限る。
      expect(edgesOf('import type { T }')).toEqual([]);
      expect(edgesOf('import type D')).toEqual([]);
      expect(edgesOf('import type * as ns')).toEqual([]);
      expect(edgesOf('export type { T }')).toEqual([]);
    });

    it('keeps the clauses esbuild does not erase', () => {
      const b = join(dir, 'b.ts');
      // A specifier-level `type` prefix erases only the specifier under
      // `verbatimModuleSyntax`; the statement survives as a side-effect
      // import, so the module IS in the bundle. Pinning the opposite
      // accused a future production module reached only through such a
      // clause of being test-only scratch — and blocked the classifier fix.
      // verbatimModuleSyntax では指定子の type はその指定子だけを消し、文は副作用のために残るので対象モジュールはバンドルに入る。
      // 以前は逆を想定し、この形式だけで到達する将来の本番モジュールをテスト用と誤認し、判定の修正も妨げていた。
      expect(edgesOf('import { type T }')).toEqual([b]);
      expect(edgesOf('import { type T, type U }')).toEqual([b]);
      expect(edgesOf('export { type T }')).toEqual([b]);
      // `type` is an identifier here, not the modifier: `type` followed by
      // `as` is an import OF an export named `type`, and a bare `type`
      // before `from` (or before `, {`) is a default import named `type`.
      // この type は修飾子でなく識別子。
      // 後ろが as なら type という名前のエクスポートを取り込み、直後が from またはカンマと波括弧なら type という名前のデフォルトインポートになる。
      expect(edgesOf('import { type as v }')).toEqual([b]);
      expect(edgesOf('import type')).toEqual([b]);
      expect(edgesOf('import type, { v }')).toEqual([b]);
      expect(edgesOf('import { type T, v }')).toEqual([b]);
      expect(edgesOf('import D, { type T }')).toEqual([b]);
      expect(edgesOf('import { v }')).toEqual([b]);
    });

    it('reads through comments the way esbuild does', () => {
      const b = join(dir, 'b.ts');
      // A comment cannot rescue a clause esbuild erases…
      // コメントを挟んでも、esbuild が消す節が残ることはない。
      expect(edgesOf('import type /* note */ { T }')).toEqual([]);
      expect(edgesOf('import type /* note */ D')).toEqual([]);
      // …nor hide one it keeps.
      // 同様に、残す節がコメントのために見えなくなってはいけない。
      expect(edgesOf('import /* kept */ { v }')).toEqual([b]);
      // The clause capture stops at `;` and `'`, so a line comment inside a
      // multi-line clause carrying either drops the whole edge.
      // 節の抽出はセミコロンや単一引用符で止まるので、複数行の節の途中の行コメントにそれらがあると、経路全体を見落とす。
      const importer = join(dir, 'a.ts');
      writeFileSync(
        importer,
        `import {\n  v, // drive's copy; keep in sync\n} from './b.js';\n`,
      );
      expect(localImports(importer)).toEqual([b]);
    });

    it('does not count import-shaped text inside string literals', () => {
      // The scanner is a heuristic over single-quoted specifiers; a literal
      // quoting an import is the class of edge esbuild never follows. A
      // single-quoted literal cannot hold such a specifier without escaping
      // it, which the scans do not match.
      // 走査は単一引用符の指定子を対象とする近似。
      // import を引用しただけのリテラルは esbuild がたどらない。
      // 単一引用符のリテラル内でこの指定子を書くにはエスケープが必要で、その形は走査に一致しない。
      const importer = join(dir, 'a.ts');
      writeFileSync(importer, `const s = 'import D from "./b.js";';\n`);
      expect(localImports(importer)).toEqual([]);
    });
  });

  it('leaves out nothing production imports', () => {
    // The other direction: an exclusion that overshoots would stop the check
    // seeing a real change. Anything production imports must survive the
    // filters — so `excluded` is the exact complement of what the walk folds
    // in, not a restatement of any single rule.
    // 逆に除外が広すぎると、本当の変更を検出できない。
    // 本番の import から到達するものはすべてフィルターを通る必要がある。
    // そこで excluded は個々の規則の書き直しでなく、探索で取り込んだ集合のちょうど補集合とする。
    const digested = new Set(digestedFiles);
    const excluded = files.filter((f) => !digested.has(f));
    const wronglyExcluded = excluded.filter((f) => reachable.has(f));
    expect(wronglyExcluded.map((f) => relative(repoRoot, f))).toEqual([]);
  });
});
