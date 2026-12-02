/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Which of a suite's tests run: all of them, or only the ones the diff can
// reach.
//
// A suite that cannot finish inside its deadline reports a timeout and
// nothing else. Measured on this repo at 8 CPUs: `packages/cli`'s suite takes
// 724s (4214 CPU-s) against a 540s deadline, so on such a machine its test
// phase has only ever said "infrastructure". `vitest related <files>` runs
// the tests whose import graph reaches one of the files; on four merged PRs
// whose diff stayed narrow it ran 127–364 of the suite's 1351 files, in
// 326–439s and 1200–2087 CPU-s. Two more touched a manifest, or core modules
// nearly everything imports, and ran close to the whole suite either way.
//
// vitest follows imports, and that is all it follows. What it cannot see:
//
// - A file read by name — a doc a contract test checks, a bundled SKILL.md
//   the skill loader opens, a source file a test asserts the text of. Every
//   module that names a changed file's basename joins the list, so the tests
//   that import it run.
// - A change that reaches every test without being imported by any — the
//   vitest/vite config and the setup files it names, a workspace manifest,
//   the lockfile, a tsconfig, a dependency patch, a `__mocks__` module — or a
//   file the diff deletes or renames away, which takes the old edges with it.
//   Each of these runs every suite whole. The list is the conventions this
//   module knows, not every way a file can reach a test.
// - A snapshot: vitest binds `__snapshots__/<test>.snap` to `<test>` by name,
//   so the test joins the list.
// - A path the graph spells differently from the diff: vitest resolves the
//   list against its configured `root`, so a suite whose config moves it
//   runs whole; and a package imported by name is its build output in the
//   graph, so a changed file of a package whose entry is not its source
//   brings that build output with it (`buildOutputOf`).
// - A suite whose npm `pretest`/`posttest` must run: `npm exec` runs neither.
//   It runs whole, as does one whose `vitest` npm exec would not find.
// - A test that lists a directory, or builds the file's name at run time,
//   without naming the file. Nothing here finds that one; the report says so
//   (`relatedTestsSentence`).
// スイート内で全テストを実行するか、差分からたどれるテストだけを実行するかを決める。
// 期限に間に合わないスイートからはタイムアウト以外の結果を得られない。
// このリポジトリを 8 CPU で計測したところ、packages/cli のスイートは期限 540 秒に対して 724 秒（4,214 CPU 秒）かかり、テストでは環境要因としか報告できなかった。
// vitest related <files> はインポートをたどって対象ファイルに行き着くテストを実行する。
// 差分が狭いマージ済み PR 4 件では全 1,351 ファイル中 127～364 件を実行し、326～439 秒、1,200～2,087 CPU 秒で済んだ。
// マニフェストやほぼすべてから読み込まれる core の変更を含む別の 2 件では、いずれの方法でもほぼ全体が対象だった。
// Vitest のインポート探索で見えないものは次のように扱う。
// ① 文書、同梱の SKILL.md、テストが本文を検査するソースなど、名前から直接読むファイルについては、変更されたベース名に言及するモジュールも加え、それをインポートするテストを実行する。
// ② Vitest/Vite 設定とそのセットアップファイル、ワークスペースのマニフェスト、ロックファイル、tsconfig、依存パッチ、__mocks__ のモジュールは、直接インポートされずに全テストに影響しうる。
// 削除や名前変更でも旧パスの依存関係が消える。
// このような既知のケースでは全スイートを実行する。
// ③ スナップショットは __snapshots__/<test>.snap から名前で対応するテストを追加する。
// ④ Vitest の root 指定でグラフ内のパスが変わるスイートは全体を実行する。
// また名前で読み込むパッケージのエントリーがソースでない場合は、変更ソースに対応するビルド出力を加える（buildOutputOf）。
// ⑤ npm exec は npm の pretest と posttest を実行しないので、それらを必要とするスイートや、同じ Vitest を発見できないスイートは全体を実行する。
// ⑥ ディレクトリ一覧や動的に組み立てたファイル名から読むテストは、この仕組みでも発見できない。
// その制限をレポートに記す（relatedTestsSentence）。
//
// 【補足】このファイルの役割: レビュー時のテスト実行（build-test）で、各ワークスペースのテストスイートを
// 「全体実行」するか「差分に関連するテストだけ `vitest related <paths>` で実行」するかを決める純粋関数群。
// - 主な呼び出し元: commands/review/lib/npm-toolchain.ts（relatedTests() で選択を作り、wholeSuiteReason をレポートに残す）。
// - 公開関数: relatedTests()（入口）、wholeSuiteReason()、vitestRunConfig()、filesNaming()。
// - 方針は一貫して「確信できないときは全体実行（安全側）」。絞り込みを止めた理由は bailReason として報告される。
// 処理全体の流れ:
//   1. 差分全体で全体実行が必要か判定（wholeSuiteReason: ファイル数過多、名前変更、ロックファイル・設定・セットアップ・削除など）。
//   2. スイート（ワークスペース）ごとに、test スクリプトが単純な vitest 実行か、pretest の有無、vitest の同一性、
//      設定ファイルの内容（root/projects/ローカル import/setupFiles）を確認。
//   3. 変更ファイル＋その名前を参照するファイル＋スナップショットの対応テスト＋ビルド出力をパス一覧にまとめる。

import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, join, posix } from 'node:path';

/**
 * The test scripts `vitest related` stands in for: vitest's one-shot run,
 * naming at most its config. Anything else — another runner, a wrapper, an
 * env prefix, a filter or a flag — keeps its whole suite, as written.
 */
// vitest related で代用できるのは、設定ファイルの指定だけを任意に含む Vitest の単発実行スクリプト。
// それ以外のランナー、ラッパー、環境変数指定、フィルター、フラグが含まれる場合は、記述されたとおりスイート全体を実行する。
// 【補足】一致例: `vitest run`、`vitest --run --config vitest.unit.ts`。不一致例: `cross-env X=1 vitest run`、`vitest run src`。
// 捕捉グループ 1 が --config の値になる（`(?![-/])` で `-` や `/` 始まりの値を除外）。
const VITEST_RUN_RE =
  /^vitest(?: run| --run)?(?: --config(?:=| )((?![-/])[\w@./-]+))?$/;

/**
 * A path the command can carry: nothing a shell expands inside double
 * quotes, nothing vitest would read as a flag, and nothing absolute.
 */
// コマンドに渡せるパス。
// 二重引用符の中でシェルが展開する文字を含まず、Vitest がフラグと解釈せず、絶対パスでもないもの。
const PATH_TOKEN_RE = /^(?![-/])[\w@./-]+$/;

/**
 * Changes that reach every test without being imported by one, by name.
 * A workspace manifest is matched apart (`isManifest`): a `package.json`
 * under a fixture or an example is no workspace's.
 */
// インポートされなくてもすべてのテストに影響しうる変更を、名前で識別する。
// ワークスペースのマニフェストは isManifest で別途確認する。
// フィクスチャやサンプルの下の package.json はワークスペース自身のものではない。
// 【補足】String.raw`…` はエスケープを解釈しない生文字列のテンプレートリテラル。正規表現の `\.` をそのまま書けるので、
// `new RegExp('...')` 用の文字列で `\\.` と二重に書く手間を省ける。各要素を `|` でつないで 1 つの正規表現にしている。
const WHOLE_SUITE_TRIGGER_RE = new RegExp(
  [
    String.raw`(?:^|/)(?:pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|pnpm-workspace\.yaml|\.npmrc|\.yarnrc(?:\.yml)?|\.pnpmfile\.[cm]?js)$`,
    String.raw`(?:^|/)tsconfig[^/]*\.json$`,
    String.raw`(?:^|/)vite(?:st)?(?:\.[\w-]+)*\.(?:config|workspace|projects)\.[cm]?[jt]s$`,
    String.raw`^patches/`,
    String.raw`(?:^|/)__mocks__/`,
  ].join('|'),
  'i',
);

/**
 * A setup file by the convention of its name — the whole stem a setup word
 * (`test-setup.ts`, `setupTests.ts`, `globalSetup.ts`,
 * `vitest-global-setup.js`, `client/test/setup.ts`), never a module that
 * merely contains one (`setupGithubCommand.ts`, `useLiveVoiceSetup.ts`), nor
 * a test of a setup (`globalSetup.test.ts`). Not under `src/`, where a
 * `setup.ts` is as likely ordinary code: a setup file there is caught by its
 * config naming it (`setupNamesOf`).
 */
// 名前の慣例からセットアップファイルを識別する。
// test-setup.ts、setupTests.ts、globalSetup.ts、vitest-global-setup.js、client/test/setup.ts のように、拡張子を除く名前全体がセットアップを示すものを扱う。
// 単語が含まれるだけの setupGithubCommand.ts や useLiveVoiceSetup.ts、セットアップ自体のテスト globalSetup.test.ts は除く。
// src/ の setup.ts は通常コードの可能性もあるため、そこは設定に記載された名前（setupNamesOf）で検出する。
const SETUP_FILE_RE =
  /(?:^|\/)(?:test[-_.]?setup|setup[-_.]?tests?|(?:vitest[-_.]?)?(?:global[-_.]?)?setup)\.[cm]?[jt]sx?$/i;

/** Snapshot files vitest binds to their test by name. */
// Vitest が名前でテストに対応付けるスナップショットファイル。
const SNAPSHOT_RE = /^(.*\/)?__snapshots__\/([^/]+)\.snap$/;

/** A JavaScript or TypeScript module, by extension. */
// 拡張子で判定する JavaScript または TypeScript モジュール。
const SCRIPT_RE = /\.[cm]?[jt]sx?$/;

/** A test file vitest's default `include` collects. */
// Vitest 既定の include で収集されるテストファイル。
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

/** The config files vitest looks for, in its order, when none is named. */
// 設定ファイルが明示されていないときに Vitest が探すファイルを探索順に並べたもの。
const DEFAULT_CONFIGS = ['vitest', 'vite'].flatMap((stem) =>
  ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map(
    (ext) => `${stem}.config.${ext}`,
  ),
);

/** A config key or shorthand that sets vitest's `root`, quoted or bare. */
// 引用符付き、引用符なし、短縮記法のいずれでも Vitest の root を設定するキー。
const ROOT_KEY_RE = /(?:\broot|['"]root['"])\s*:|[{,]\s*root\s*[,}]/;

/** An inline projects list, quoted or bare: each project may set its own root. */
// 引用符付きまたは引用符なしのインラインの projects 一覧。
// 各プロジェクトが独自のルートを設定しうる。
const PROJECTS_KEY_RE = /(?:\bprojects|['"]projects['"])\s*:/;

/** An import of a local module: what it sets, a read of this file cannot see. */
// ローカルモジュールのインポート。
// そこでの設定はこのファイルだけを読んでも分からない。
const LOCAL_IMPORT_RE =
  /\bfrom\s*['"]\.|\bimport\s*\(\s*['"]\.|\brequire\s*\(\s*['"]\.|^\s*import\s*['"]\./m;

/** A vitest workspace or projects file: each project may set its own root. */
// Vitest のワークスペースまたはプロジェクトのファイル。
// 各プロジェクトが独自のルートを持ちうる。
const PROJECTS_FILE_RE = /^vitest\.(?:workspace|projects)\.[\w.]+$/;

/** More changed files than this, and the related tests are the suite. */
// 変更ファイル数がこの値を超える場合、関連テストの対象をスイート全体とする。
const MAX_CHANGED_FILES = 200;

/**
 * More distinct basenames than this, and the name scan is not run: it reads
 * the whole tree once per name (about 40 ms each on this repo), and a diff
 * this wide relates most of a suite anyway.
 */
// 重複を除いたベース名の数がこの値を超えると名前検索を省く。
// 検索は名前ごとにツリー全体を 1 回読む（このリポジトリでは各回約 40 ms）うえ、これほど広い差分は通常スイートの大半に関係する。
const MAX_LOOKUPS = 64;

/** More paths than this on one command, and the suite runs whole instead. */
// 1 コマンドで指定するパス数がこの値を超える場合、スイート全体を実行する。
const MAX_COMMAND_PATHS = 400;

/** Past this many files the name scan stops, and every suite runs whole. */
// ファイル数がこの上限を超えたら名前検索を打ち切り、すべてのスイートを丸ごと実行する。
const MAX_SCANNED_FILES = 50_000;

/** A module larger than this is generated, not one that reads a doc. */
// このサイズを超えるモジュールは、文書を読むモジュールではなく生成物と見なす。
const MAX_SCANNED_BYTES = 8 * 1024 * 1024;

/**
 * Why every suite must run whole for this diff, or undefined when the
 * related tests can stand in for them.
 */
// この差分で全スイートを実行する必要がある理由。
// 関連テストで代用できる場合は undefined。
// 【補足】`readonly string[]` は読み取り専用配列型（呼び出し先で push 等ができないことを型で保証する）。
// ownerOf は「ファイルパス → 所属ワークスペースのディレクトリ（なければ null）」の関数で、呼び出し元から注入される。
// 戻り値は英語の理由文（例: "it changes pnpm-lock.yaml"）で、そのままレポート文に埋め込まれる。
export function wholeSuiteReason(
  root: string,
  changed: readonly string[],
  renamedFrom: readonly string[],
  ownerOf: (file: string) => string | null,
): string | undefined {
  if (changed.length > MAX_CHANGED_FILES) {
    return `it changes ${changed.length} files`;
  }
  if (renamedFrom.length > 0) return `it renames ${renamedFrom[0]}`;
  for (const file of changed) {
    if (
      WHOLE_SUITE_TRIGGER_RE.test(file) ||
      isManifest(file, ownerOf) ||
      (SETUP_FILE_RE.test(file) && !/(?:^|\/)src\//.test(file))
    ) {
      return `it changes ${file}`;
    }
    // The plan names a deleted file by its old path.
    // 削除されたファイルは、計画内では削除前のパスで表す。
    if (!existsSync(join(root, file))) return `it deletes ${file}`;
  }
  return undefined;
}

/** The root manifest, or a workspace's own: one at the dir it owns. */
// ルートのマニフェスト、またはワークスペースが所有するディレクトリ直下のマニフェスト。
function isManifest(
  file: string,
  ownerOf: (file: string) => string | null,
): boolean {
  if (posix.basename(file) !== 'package.json') return false;
  const dir = posix.dirname(file);
  return dir === '.' || ownerOf(file) === dir;
}

/**
 * The `--config` a test script names, `''` for none, or undefined when the
 * script is not one `vitest related` can stand in for.
 */
// テストスクリプトにある --config の値。
// 設定なしは空文字列、vitest related で代用できないスクリプトなら undefined。
export function vitestRunConfig(
  script: string | undefined,
): string | undefined {
  const m = VITEST_RUN_RE.exec((script ?? '').trim().replace(/\s+/g, ' '));
  return m ? (m[1] ?? '') : undefined;
}

interface Manifest {
  scripts?: Record<string, unknown>;
  main?: unknown;
  module?: unknown;
  exports?: unknown;
}

/** `dir`'s manifest, or undefined when it cannot be read. */
// dir のマニフェスト。
// 読み取れなければ undefined。
function manifestOf(root: string, dir: string): Manifest | undefined {
  try {
    const pkg: unknown = JSON.parse(
      readFileSync(join(root, dir, 'package.json'), 'utf8'),
    );
    return typeof pkg === 'object' && pkg !== null
      ? (pkg as Manifest)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The text of the config vitest reads for `dir` — the one its script names,
 * or the first it would find — `''` when there is none, or undefined when
 * the named one is missing or unreadable.
 */
// dir で Vitest が読む設定ファイルの本文。
// スクリプトが指定したもの、または検索で最初に見つかるものを使う。
// 設定なしは空文字列。
// 明示されたファイルがない、または読めない場合は undefined。
function configTextOf(
  root: string,
  dir: string,
  named: string,
): string | undefined {
  const candidates = named ? [named] : DEFAULT_CONFIGS;
  for (const name of candidates) {
    const file = join(root, dir, name);
    if (!existsSync(file)) continue;
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
  }
  return named ? undefined : '';
}

/**
 * Whether a dependency's entry is its source: every code path its manifest's
 * `main`/`module`/`exports` name is a TypeScript file or lies under `src/`.
 * Then a test importing it by package name is in the graph of its source.
 * Non-code subpaths (`"./package.json"`, a stylesheet) are not what a test
 * imports a package by, so a package that also exports them can still be
 * source.
 */
// 依存パッケージのエントリーがソースを直接指すか。
// マニフェストの main、module、exports にあるコードのパスが、すべて TypeScript ファイルまたは src/ 以下なら該当する。
// この場合、名前でインポートするテストはソースのグラフに入る。
// ./package.json やスタイルシートなどコード以外のサブパスはテストがパッケージ本体を読み込む経路ではないので、それらを追加で公開していてもよい。
function entryIsSource(manifest: Manifest | undefined): boolean {
  const paths = entryPathsOf(manifest).filter((p) => SCRIPT_RE.test(p));
  return (
    paths.length > 0 &&
    paths.every((p) => /\.[cm]?tsx?$/.test(p) || /^src\//.test(p))
  );
}

/** Every path a manifest's `main`/`module`/`exports` name, normalised. */
// マニフェストの main、module、exports が指すすべてのパスを正規化したもの。
function entryPathsOf(manifest: Manifest | undefined): string[] {
  const paths: string[] = [];
  const collect = (v: unknown): void => {
    if (typeof v === 'string') paths.push(posix.normalize(v));
    else if (Array.isArray(v)) v.forEach(collect);
    else if (typeof v === 'object' && v !== null) {
      Object.values(v).forEach(collect);
    }
  };
  collect([manifest?.main, manifest?.module, manifest?.exports]);
  return [...new Set(paths)];
}

/** A module whose build output a package's entry can carry. */
// パッケージのエントリーを通じてビルド出力を参照できるモジュール。
const BUILT_RE = /\.(?:[cm]?[jt]sx?|json)$/;

/**
 * Where a package's build put a changed file, repo-relative: its compiled
 * counterpart under the directory the entry points into (`src/x.ts` →
 * `dist/src/x.js` or `dist/x.js`), or — when none exists, as for a bundle —
 * every JavaScript entry the manifest names. `[]` for a package whose entry
 * is its source, or for a file no build carries; undefined when the build
 * output cannot be found, and then the suite runs whole. A test importing
 * the package by name has this output in its graph, not the source.
 */
// パッケージのビルドが変更ファイルをどこに出力したかを、リポジトリ相対で返す。
// エントリーが指すディレクトリのコンパイル済みファイル（src/x.ts に対する dist/src/x.js や dist/x.js）を使い、バンドルのように対応するファイルがなければマニフェストに記載された全 JavaScript エントリーを使う。
// エントリーがソース自体を指すパッケージやビルドの対象外のファイルなら空配列。
// 必要なビルド出力が見つからない場合は undefined とし、スイート全体を実行する。
// パッケージ名でインポートするテストのグラフにはソースではなくこの出力が載る。
function buildOutputOf(
  root: string,
  pkg: string,
  file: string,
): string[] | undefined {
  const manifest = manifestOf(root, pkg);
  // No entry, nothing to import it by; a source entry is in the graph as is.
  // エントリーがなければインポート先がない。
  // ソースを指すエントリーはそのままグラフに入る。
  if (
    entryPathsOf(manifest).length === 0 ||
    entryIsSource(manifest) ||
    !BUILT_RE.test(file)
  ) {
    return [];
  }
  const exists = (p: string): boolean => existsSync(join(root, pkg, p));
  const entries = entryPathsOf(manifest).filter(
    (p) => /\.[cm]?js$/.test(p) && !p.startsWith('../') && exists(p),
  );
  const rel = pkg === '.' ? file : posix.relative(pkg, file);
  const js = rel
    .replace(/\.mts$/, '.mjs')
    .replace(/\.cts$/, '.cjs')
    .replace(/\.tsx?$/, '.js');
  const outDirs = [...new Set(entries.map((p) => p.split('/')[0]))].filter(
    (d) => d !== '.' && !d.endsWith('.js'),
  );
  const counterparts = outDirs
    .flatMap((d) => [`${d}/${js}`, `${d}/${js.replace(/^src\//, '')}`])
    .filter(exists);
  const found = counterparts.length > 0 ? counterparts : entries;
  if (found.length === 0) return undefined;
  return [...new Set(found)].map((p) => (pkg === '.' ? p : `${pkg}/${p}`));
}

/**
 * The basenames a config's `setupFiles`/`globalSetup` name: what runs before
 * every test of the suite, imported by none. Read off the text after each
 * key — wider than the value at worst, which only keeps more suites whole.
 */
// 設定の setupFiles または globalSetup に記載されたベース名。
// スイートの各テスト前に実行されるが、テストからはインポートされない。
// 各キー以降のテキストを読むため、実際の値より広く拾うこともあるが、その場合はスイート全体を実行するケースが増えるだけである。
function setupNamesOf(configText: string): Set<string> {
  const names = new Set<string>();
  for (const m of configText.matchAll(/\b(?:setupFiles|globalSetup)\s*:/g)) {
    const after = configText.slice(m.index + m[0].length, m.index + 400);
    for (const q of after.matchAll(/['"\x60]([^'"\x60\n]+)['"\x60]/g)) {
      if (SCRIPT_RE.test(q[1])) names.add(posix.basename(q[1]));
    }
  }
  return names;
}

/**
 * Whether `npm exec` in `dir` runs the `vitest` its `npm test` would. npm
 * exec looks in the root's `node_modules/.bin` only — never the workspace's
 * own (measured, npm 10.9) — and with none there it wants the registry. So
 * the root must have one, and no `.bin` between the workspace and the root
 * may hold a different one.
 */
// dir で npm exec を使ったとき、npm test と同じ Vitest を起動できるか。
// npm 10.9 の実測では npm exec はルートの node_modules/.bin だけを探し、ワークスペース固有のものは探さず、なければレジストリを使おうとする。
// ルートに Vitest があり、ワークスペースからルートまでの各 .bin に別のものがないことが条件となる。
function sameVitest(root: string, dir: string): boolean {
  const binOf = (at: string): string | undefined => {
    for (const name of ['vitest', 'vitest.cmd']) {
      const file = join(root, at, 'node_modules', '.bin', name);
      if (existsSync(file)) return file;
    }
    return undefined;
  };
  const rootBin = binOf('.');
  if (!rootBin) return false;
  const rootTarget = vitestTargetOf(rootBin);
  if (rootTarget === undefined) return false;
  // 【補足】ワークスペースのディレクトリからルート方向へ 1 階層ずつ親をたどり、途中の .bin/vitest が
  // ルートと別の vitest を指していないかを確認する（例: packages/cli → packages → '.' で終了）。
  for (let at = dir; at !== '.' && at !== ''; at = posix.dirname(at)) {
    const own = binOf(at);
    if (!own) continue;
    if (vitestTargetOf(own) !== rootTarget) return false;
  }
  return true;
}

/**
 * The vitest a `.bin/vitest` runs. A symlink resolves to the module itself.
 * pnpm (and npm on some layouts) instead writes a small launcher per install
 * root, each `exec`ing its own relative path to the same `vitest.mjs`; two
 * such launchers have different real paths while running one and the same
 * vitest, so identity is the module a launcher names, not the launcher.
 */
// .bin/vitest が実行する Vitest の実体。
// シンボリックリンクなら解決先がモジュール自身になる。
// pnpm や一部の npm 配置では、各インストールルートに小さなランチャーを置き、それぞれ別の相対パスで同じ vitest.mjs を実行する。
// ランチャーの実パスが違っても同一の Vitest なので、ランチャーが指すモジュールで同一性を判断する。
function vitestTargetOf(bin: string): string | undefined {
  let real: string;
  try {
    real = realpathSync(bin);
  } catch {
    return undefined;
  }
  // The module itself: a link already resolved to it.
  // モジュール自体。
  // リンクの解決は済んでいる。
  if (SCRIPT_RE.test(real)) return real;
  let text: string;
  try {
    text = readFileSync(real, 'utf8');
  } catch {
    return real;
  }
  // pnpm appends metadata as a comment (`# cmd-shim-target=/…/vitest.mjs`):
  // it names a vitest, but not one this launcher executes. Drop comment lines,
  // and any `key=value` token — an option or a metadata field, not a path.
  // pnpm は末尾のコメントに cmd-shim-target などのメタデータを置く。
  // ここに名前が出る Vitest はランチャーが実行するものとは限らない。
  // コメント行と、パスではなくオプションやメタデータを示す key=value のトークンは外す。
  const body = text
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
  const named = [...body.matchAll(/[^\s"']*vitest[^\s"']*\.(?:mjs|cjs|js)/g)]
    .map((m) => m[0])
    .filter((p) => !p.startsWith('-') && !p.includes('='))
    .map((p) => p.replace(/^\$basedir[\\/]/, '').replace(/^%~dp0[\\/]?/i, ''));
  const last = named.at(-1);
  if (last === undefined) return real;
  try {
    return realpathSync(join(dirname(real), last));
  } catch {
    return undefined;
  }
}

// 【補足】文字列を正規表現リテラルとして安全に使うためのエスケープ（Java の Pattern.quote に相当）。
// `$&` は置換文字列内で「一致した部分全体」を表す。
const escapeRe = (s: string): string =>
  s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Every script in the tree that names one of `basenames` — as a path's last
 * segment or a quoted name, not inside a longer one — by repo-relative path,
 * or undefined when the tree is too large to read. Skips `node_modules`,
 * build output and dot-directories, and never follows a symlink: the tree is
 * the pull request's, and a link out of it is not its code.
 */
// ツリー内で basenames のいずれかに言及するスクリプトを、リポジトリ相対パスで返す。
// パスの最後の要素または引用された名前に一致するものだけを扱い、より長い名前に含まれる場合は除く。
// ツリーが大きすぎて読めない場合は undefined。
// node_modules、ビルド出力、ドットで始まるディレクトリは飛ばし、PR のコードに含まれない外部リンク先を取り込まないようシンボリックリンクはたどらない。
// 【補足】処理の流れ:
//   1. 各ベース名について「そのままの形」と「`.` をエスケープした形」を用意し、境界付きの正規表現を作る。
//   2. ツリーを再帰的に走査（walk）し、スクリプトファイルだけを読む。上限（MAX_SCANNED_FILES）を超えたら false で中断。
//   3. 高速な includes で候補を絞ってから正規表現で確認し、一致したファイルを該当ベース名の一覧に追加する。
// 戻り値の Map は「ベース名 → それを参照するファイルの一覧」。`as const` によりタプル [b, forms, re] の型が保たれる。
export function filesNaming(
  root: string,
  basenames: readonly string[],
): Map<string, string[]> | undefined {
  const found = new Map(basenames.map((b) => [b, [] as string[]]));
  if (basenames.length === 0) return found;
  if (basenames.length > MAX_LOOKUPS) return undefined;
  // The name as written, and as a regex spells it (`guide\.md`).
  // 名前をそのまま書いた形と、正規表現として書いた形（guide\.md）。
  const patterns = basenames.map((b) => {
    const escaped = b.replace(/\./g, '\\.');
    const forms = escaped === b ? [b] : [b, escaped];
    const re = new RegExp(
      String.raw`(?:^|[\\/'"\x60\s(,=^])(?:${forms.map(escapeRe).join('|')})(?![\w.-])`,
    );
    return [b, forms, re] as const;
  });
  let seen = 0;
  const walk = (dir: string): boolean => {
    let entries;
    try {
      entries = readdirSync(join(root, dir), { withFileTypes: true });
    } catch {
      return true;
    }
    for (const e of entries) {
      const rel = dir === '' ? e.name : `${dir}/${e.name}`;
      if (e.isDirectory()) {
        if (
          e.name.startsWith('.') ||
          e.name === 'node_modules' ||
          e.name === 'dist' ||
          e.name === 'coverage'
        ) {
          continue;
        }
        if (!walk(rel)) return false;
        continue;
      }
      if (!e.isFile() || !SCRIPT_RE.test(e.name)) continue;
      if (++seen > MAX_SCANNED_FILES) return false;
      let text: string;
      try {
        if (statSync(join(root, rel)).size > MAX_SCANNED_BYTES) continue;
        text = readFileSync(join(root, rel), 'utf8');
      } catch {
        continue;
      }
      for (const [b, forms, re] of patterns) {
        if (forms.some((f) => text.includes(f)) && re.test(text)) {
          found.get(b)!.push(rel);
        }
      }
    }
    return true;
  };
  return walk('') ? found : undefined;
}

/** What one suite's related run is handed. */
// 1 つのスイートの関連テスト実行に渡す情報。
export interface RelatedSelection {
  /** The `--config` its script names, `''` for none. */
  // スクリプトに指定された --config の値。
  // 指定なしなら空文字列。
  config: string;
  /** The changed files and the files that name one, relative to its dir. */
  // 変更ファイルと、そのいずれかを名前で参照するファイル。
  // スイートのディレクトリからの相対パス。
  paths: string[];
}

export interface RelatedTestsInput {
  root: string;
  /** The diff's files, repo-relative — a deletion by its old path. */
  // 差分のファイルをリポジトリ相対で列挙する。
  // 削除は元のパスで示す。
  changed: readonly string[];
  /** The old paths of the files the diff renames. */
  // 差分内で名前変更されたファイルの変更前のパス。
  renamedFrom: readonly string[];
  /** The workspace a repo-relative path lives in, or null outside them all. */
  // リポジトリ相対パスが属するワークスペース。
  // すべてのワークスペースの外なら null。
  ownerOf: (file: string) => string | null;
  /** The dirs a suite can import from: its own, and what it depends on. */
  // スイートがインポートできるディレクトリ。
  // スイート自身とその依存先。
  reachOf: (dir: string) => readonly string[];
}

export interface RelatedTests {
  /** Why every suite runs whole, when one must. */
  // 全スイートの実行が必要な場合に、その理由を示す。
  reason: string | undefined;
  /** Whether `dir`'s test script is one a related run could stand in for. */
  // dir のテストスクリプトを関連テストの実行で代用できるか。
  narrowable(dir: string): boolean;
  /** `dir`'s related run, or undefined when its whole suite runs. */
  // dir の関連テストの実行内容。
  // スイートを丸ごと実行する場合は undefined。
  select(dir: string): RelatedSelection | undefined;
  /**
   * Why `dir` runs whole, when it could have run related — the diff-level
   * `reason`, or the gate that stopped it. Undefined for a suite with no
   * vitest `test` script of its own.
   */
  // 関連テストに絞ることもできた dir でスイート全体を実行する理由。
  // 差分全体の reason か、絞り込みを妨げた個別条件を示す。
  // Vitest を使う独自の test スクリプトがなければ undefined。
  bailReason(dir: string): string | undefined;
}

/**
 * The related-test selection for one run. Pure in the tree and the plan, so
 * a `--resume` that rebuilds it picks the same tests the first call did.
 */
// 今回の実行に対する関連テストの選択。
// ツリーと計画だけで結果が決まるので、--resume で作り直しても初回と同じテストが選ばれる。
// 【補足】戻り値はメソッドを持つオブジェクト（クロージャ）。Java ならクラスのインスタンスを返すところを、
// 内部の関数が root/changed などを閉じ込めて（closure）共有する形で実装している。
// filesNaming は重いので named() で初回呼び出し時に一度だけ実行し、結果を naming に保持する（遅延評価＋メモ化）。
// naming の型 `Map | null | undefined` では null=未計算、undefined=走査上限超過、と意味を分けている。
export function relatedTests(input: RelatedTestsInput): RelatedTests {
  const { root, changed, ownerOf } = input;
  const reason = wholeSuiteReason(root, changed, input.renamedFrom, ownerOf);
  // Every changed file, source too: a test can assert a source file's text
  // (`build-budget.test.ts` reads `agent-prompt.ts`) without importing it.
  // ソースを含む全変更ファイルを扱う。
  // たとえば build-budget.test.ts は agent-prompt.ts をインポートせずに本文を読み、内容を検査する。
  const lookups = [...new Set(changed.map((f) => posix.basename(f)))];
  let naming: Map<string, string[]> | null | undefined = null;
  const named = (): Map<string, string[]> | undefined => {
    if (naming === null) naming = filesNaming(root, lookups);
    return naming;
  };
  const scriptOf = (manifest: Manifest | undefined): string | undefined => {
    const script = manifest?.scripts?.['test'];
    return typeof script === 'string' ? script : undefined;
  };
  const narrowable = (dir: string): boolean =>
    vitestRunConfig(scriptOf(manifestOf(root, dir))) !== undefined;
  // Every gate that stops a suite says so: a report that ran everything whole
  // should name the knob an operator can act on (a cap, a pretest, a config).
  // スイートの絞り込みを止めた各条件を理由として返す。
  // すべてを実行したレポートには、上限、pretest、設定など、利用者が見直せる項目を示す。
  // 【補足】selectionIn はスイートごとの判定本体。戻り値 { selection } なら関連テスト実行、{ bail } なら理由付きで全体実行、
  // {}（どちらもなし）なら理由を示さず全体実行（vitest スクリプトがない、または関連ファイルがない）。
  const selectionIn = (
    dir: string,
  ): { selection?: RelatedSelection; bail?: string } => {
    if (reason !== undefined) return { bail: reason };
    const manifest = manifestOf(root, dir);
    const config = vitestRunConfig(scriptOf(manifest));
    if (config === undefined) return {};
    // `npm test` runs these around the script; `npm exec` does not.
    // npm test は本体の前後にこれらのスクリプトを実行するが、npm exec は実行しない。
    if (manifest?.scripts?.['pretest'] || manifest?.scripts?.['posttest']) {
      return { bail: 'it runs a pretest or posttest script' };
    }
    if (!sameVitest(root, dir)) {
      return { bail: 'npm exec would run a different vitest than npm test' };
    }
    // A config named outside vitest's own names is no trigger by name.
    // Vitest 既定のファイル名以外で指定した設定は、名前だけによる検出では対象にならない。
    if (config && changed.includes(posix.join(dir, config))) {
      return { bail: 'the diff changes the config its test script names' };
    }
    const configText = configTextOf(root, dir, config);
    if (configText === undefined) {
      return { bail: 'its vitest config cannot be read' };
    }
    if (
      ROOT_KEY_RE.test(configText) ||
      PROJECTS_KEY_RE.test(configText) ||
      LOCAL_IMPORT_RE.test(configText)
    ) {
      return {
        bail:
          'its vitest config sets a root or projects, or imports a local ' +
          'module',
      };
    }
    try {
      if (readdirSync(join(root, dir)).some((n) => PROJECTS_FILE_RE.test(n))) {
        return { bail: 'a vitest workspace or projects file sits beside it' };
      }
    } catch {
      return { bail: 'its directory cannot be read' };
    }
    const setupNames = setupNamesOf(configText);
    if (changed.some((f) => setupNames.has(posix.basename(f)))) {
      return { bail: 'the diff changes a setup file its config names' };
    }
    const reach = new Set(input.reachOf(dir));
    const reachable = (file: string): boolean => {
      const owner = ownerOf(file);
      return owner === null || owner === dir || reach.has(owner);
    };
    // A path no command can carry runs the suite whole where the suite can
    // import it; outside every workspace it is only left off the list. In a
    // single-root repo every path is in reach (there is no owner to name), so
    // only the root suite — the only one — escalates.
    // コマンドに渡せないパスでもインポート可能なスイートは全体を実行する。
    // 全ワークスペースの外のパスなら一覧から省くだけである。
    // 単一ルートでは所有者として返すワークスペースがなく、全パスに到達できるため、唯一のルートスイートだけを全体実行に切り替える。
    const carried = changed.filter((f) => PATH_TOKEN_RE.test(f));
    if (
      changed.some(
        (f) =>
          !PATH_TOKEN_RE.test(f) &&
          reachable(f) &&
          (ownerOf(f) !== null || dir === '.'),
      )
    ) {
      return { bail: 'a changed path cannot be carried on the command line' };
    }
    if (carried.length > MAX_COMMAND_PATHS) {
      return { bail: 'the diff changes more paths than one command can carry' };
    }
    const byName = named();
    if (byName === undefined) {
      return {
        bail: 'the diff changes more distinct names than the lookup scans',
      };
    }
    const inDir = (file: string): boolean => {
      const owner = ownerOf(file);
      return dir === '.' ? owner === null : owner === dir;
    };
    const snapshotTests = changed.flatMap((f) => {
      const m = SNAPSHOT_RE.exec(f);
      const test = m ? `${m[1] ?? ''}${m[2]}` : undefined;
      return test && existsSync(join(root, test)) ? [test] : [];
    });
    // A test file runs only in its own suite; a module joins wherever the
    // suite can import it from. Outside every workspace counts as
    // importable: a root-level helper has no manifest to say who uses it.
    // テストファイルは所属スイートだけで実行する。
    // 通常のモジュールは、それをインポートできるすべてのスイートに加える。
    // 全ワークスペース外のルートのヘルパーには利用側を示すマニフェストがないため、インポート可能として扱う。
    const namers = [...[...byName.values()].flat(), ...snapshotTests].filter(
      (file) => (TEST_FILE_RE.test(file) ? inDir(file) : reachable(file)),
    );
    // What a test importing a package by name has in its graph: the
    // package's build output, beside the source the diff names.
    // パッケージを名前でインポートするテストのグラフに入るもの。
    // 差分にあるソースに加え、パッケージのビルド出力も渡す。
    const built: string[] = [];
    for (const file of [...carried, ...namers]) {
      // In a single-root repo every path's owner is null — the one package IS
      // the root, and `buildOutputOf(root, '.', file)` is its own build
      // output. In a multi-root repo an ownerless path belongs to the root
      // package, so only the root suite carries that output.
      // 単一ルートのリポジトリではすべてのパスの所有者が null となる。
      // 唯一のパッケージはルートなので buildOutputOf(root, '.', file) で自身のビルド出力を得る。
      // 複数ルートのリポジトリでは所有者なしのパスはルートパッケージに属し、その出力を含めるのはルートスイートだけである。
      const owner = ownerOf(file) ?? (dir === '.' ? '.' : null);
      if (owner === null || TEST_FILE_RE.test(file) || !reachable(file)) {
        continue;
      }
      const output = buildOutputOf(root, owner, file);
      if (output === undefined) {
        return { bail: 'a package it imports has no build output to name' };
      }
      built.push(...output);
    }
    const relative = (file: string): string =>
      dir === '.' ? file : posix.relative(dir, file);
    const paths = [
      ...new Set([...carried, ...namers, ...built].map(relative)),
    ].sort();
    // Nothing related: the whole suite is the honest run, not a bail anyone
    // can act on.
    // 関連するものがなければスイート全体を実行するのが妥当であり、利用者が対処すべき中止理由はない。
    if (paths.length === 0) return {};
    if (paths.length > MAX_COMMAND_PATHS) {
      return {
        bail: 'its related tests take more paths than one command can carry',
      };
    }
    if (!paths.every((p) => PATH_TOKEN_RE.test(p))) {
      return { bail: 'a related path cannot be carried on the command line' };
    }
    return { selection: { config, paths } };
  };
  const select = (dir: string): RelatedSelection | undefined =>
    selectionIn(dir).selection;
  const bailReason = (dir: string): string | undefined => selectionIn(dir).bail;
  return { reason, narrowable, select, bailReason };
}
