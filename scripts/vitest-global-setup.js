/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Vitest globalSetup guard for package-local unit tests.
 *
 * In a fresh clone or a new worktree, workspace packages such as
 * `@qwen-code/acp-bridge`, `@qwen-code/web-templates` and the channel
 * packages have no `dist/` output until `npm run build` has run, and
 * `src/generated/git-commit.ts` does not exist until `npm run generate`
 * has run. Unit tests that import them then fail during collection with
 * module-resolution errors that name neither the cause nor the fix.
 *
 * This guard checks those prerequisites up front and fails with a message
 * that names both the missing pieces and the command that creates them.
 * See https://github.com/QwenLM/qwen-code/issues/9149.
 *
 * 日本語
 * パッケージ単位のユニットテスト用の Vitest globalSetup ガード。
 *
 * 新規クローンや新しい worktree では、`@qwen-code/acp-bridge`、
 * `@qwen-code/web-templates`、各 channel パッケージなどのワークスペースパッケージに
 * `npm run build` を実行するまで `dist/` 出力が無く、`src/generated/git-commit.ts` も
 * `npm run generate` を実行するまで存在しない。それらを import するユニットテストは
 * テスト収集（collection）の段階でモジュール解決エラーになるが、そのエラーは原因も
 * 対処法も示さない。
 *
 * このガードは前提条件を最初にまとめて確認し、足りないものとそれを作るコマンドの
 * 両方を示すメッセージで失敗させる。
 * 詳細は上記の issue #9149 を参照。
 *
 * 【補足】このファイルの役割:
 * - packages/cli/vitest.config.ts と packages/core/vitest.config.ts の `globalSetup` に
 *   登録され、Vitest がテストファイルを読み込む前に 1 回だけ default export を実行する
 *   （Java でいう JUnit の @BeforeAll をテストスイート全体に掛けるイメージ）。
 * - チェック内容は「dist/ のビルド成果物があるか」「生成ファイルがあるか」の 2 種類。
 * - テストは scripts/tests/vitest-global-setup.test.js。
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(__dirname, '..');

// Per-package prerequisites: for each key, the workspace packages whose
// built `dist/` output that package's tests import through package.json
// `main`/`exports` entries — i.e. packages that are NOT fully aliased to
// TypeScript source in that package's vitest.config.ts. `packages/core`
// lists itself: several core test files import the bare
// `@qwen-code/qwen-code-core` specifier, which resolves through the
// package's own exports to `dist/index.js`.
// Verified against a clean checkout: each missing entry below produces a
// "Failed to resolve" collection error. When you add a cross-package import
// that is not source-aliased, add its package here as well; the sync test in
// scripts/tests/vitest-global-setup.test.js asserts the builtin channels of
// channel-registry.ts stay covered.
//
// 日本語
// パッケージごとの前提条件: 各キー（テストを実行するパッケージ）について、そのテストが
// package.json の `main`/`exports` 経由でビルド済み `dist/` を import するワークスペース
// パッケージの一覧。つまり、そのパッケージの vitest.config.ts で TypeScript ソースへ完全に
// エイリアスされていないパッケージ。`packages/core` は自分自身も含む: core のいくつかの
// テストはパッケージ名そのもの `@qwen-code/qwen-code-core` を import し、それは自パッケージの
// exports を通って `dist/index.js` に解決されるため。
// クリーンなチェックアウトで検証済み: 下の各項目が欠けると "Failed to resolve" の収集エラーになる。
// ソースエイリアスされていないパッケージ間 import を追加したら、ここにも追加すること。
// scripts/tests/vitest-global-setup.test.js の同期テストが、channel-registry.ts の
// 組み込みチャネルがここで網羅されていることを検証する。
export const DIST_PREREQUISITES = {
  'packages/core': ['packages/core', 'packages/network-policy'],
  'packages/cli': [
    'packages/acp-bridge',
    'packages/web-templates',
    'packages/channels/base',
    'packages/channels/dingtalk',
    'packages/channels/dws',
    'packages/channels/email',
    'packages/channels/feishu',
    'packages/channels/generic-webhook',
    'packages/network-policy',
    'packages/channels/github',
    'packages/channels/gitlab',
    'packages/channels/qqbot',
    'packages/channels/telegram',
    'packages/channels/wecom',
    'packages/channels/weixin',
  ],
};

// Generated files that unit tests import but that a fresh checkout does
// not contain (`scripts/generate-git-commit-info.js` produces them; the
// root `npm run build` runs it).
// ユニットテストが import するが、新規チェックアウトには含まれない生成ファイル
// （`scripts/generate-git-commit-info.js` が生成し、ルートの `npm run build` がそれを実行する）。
export const GENERATED_PREREQUISITES = {
  'packages/cli': ['packages/cli/src/generated/git-commit.ts'],
};

// Normalize win32 backslash separators so keys derived from Windows paths
// match the forward-slash keys above instead of silently disabling the guard.
// win32 のバックスラッシュ区切りを正規化し、Windows パス由来のキーが上記の "/" 区切りキーに
// 一致するようにする。そうしないとキーが見つからず、ガードが黙って無効になってしまう。
// 【補足】例: "packages\\cli\\" → "packages/cli"（末尾の "/" も除去）。
export function normalizePackageKey(relPath) {
  return relPath.split(/[\\/]/).join('/').replace(/\/+$/, '');
}

function readManifest(packageDir) {
  return JSON.parse(
    readFileSync(path.join(packageDir, 'package.json'), 'utf8'),
  );
}

// Specifiers aliased to TypeScript source in a consumer's vitest config
// (keys of `resolve.alias`, e.g. `'@qwen-code/acp-bridge/bridgeErrors'`).
// Dist targets behind an aliased specifier are never resolved from dist/
// during test collection, so probing them would block runs that pass.
// Alias keys are matched as quoted object keys containing a `/` — the only
// such keys in these configs are specifier aliases. An unreadable config
// yields an empty set (probe everything).
//
// 日本語
// テストを実行する側（consumer）の vitest config で TypeScript ソースにエイリアスされている
// import 指定子（`resolve.alias` のキー。例: `'@qwen-code/acp-bridge/bridgeErrors'`）を集める。
// エイリアスされた指定子の dist ターゲットはテスト収集中に dist/ から解決されることがないため、
// それを調べてしまうと本来通るテスト実行をブロックしてしまう。
// エイリアスのキーは「`/` を含むクォート付きオブジェクトキー」として照合する。これらの config で
// そのようなキーは指定子エイリアスしかないため。config が読めない場合は空集合を返す
// （＝すべて調べる、安全側に倒す）。
// 【補足】config を import して評価するのではなく、ファイルを文字列として読み正規表現で拾う
// 簡易パーサー。戻り値は Set（重複なしの集合）で、findMissingPrerequisites() が除外判定に使う。
export function aliasedSpecifiers(configPath) {
  let source;
  try {
    source = readFileSync(configPath, 'utf8');
  } catch {
    return new Set();
  }
  // ponytail: lexical comment strip for checked-in vitest configs; use a TS
  // parser if generated configs or exotic string literals need support.
  // チェックイン済み vitest config 向けの字句レベルのコメント除去。生成された config や
  // 特殊な文字列リテラルに対応する必要が出たら TS パーサーを使うこと。
  // 【補足】コメントアウトされたエイリアス行を誤って拾わないよう、先に /* */ と // を消している。
  const uncommented = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  return new Set(
    [...uncommented.matchAll(/'([^']*\/[^']*)':/g)].map((match) => match[1]),
  );
}

// Every file under `dist/` that the manifest's `exports`/`main` entries
// point at, each paired with the import specifier it serves. Checking all
// of them (not only the '.' entry) also covers unaliased subpath imports
// such as `@qwen-code/acp-bridge/sessionRestoreTimeout`; a package whose
// dist is missing any listed file would still break test collection. Note
// that dist files reachable only through a root-index re-export are not
// listed in `exports` and remain outside this probe.
//
// 日本語
// マニフェスト（package.json）の `exports`/`main` が指す `dist/` 配下の全ファイルを、それが
// 提供する import 指定子と組にして返す。'.' エントリだけでなく全部を確認するので、
// `@qwen-code/acp-bridge/sessionRestoreTimeout` のようなエイリアスされていないサブパス
// import もカバーできる。列挙されたファイルのどれか 1 つでも dist に無ければテスト収集は
// 失敗するため。なお、ルートの index からの再エクスポート経由でしか到達しない dist ファイルは
// `exports` に載っていないので、このチェックの対象外になる。
// 【補足】戻り値の例: [{ specifier: '@qwen-code/acp-bridge', file: '<dir>/dist/index.js' }, ...]
export function distEntryFiles(manifest, packageDir) {
  const files = [];
  const name = manifest.name;
  const collect = (specifier, target) => {
    // Wildcard pattern entries (`"./dist/*": "./dist/*"`) name no individual
    // file and cannot be enumerated here; skip them. Normalize targets without
    // a leading `./` — all guarded manifests spell `"main": "dist/index.js"`.
    // ワイルドカードのパターンエントリ（`"./dist/*": "./dist/*"`）は個別ファイルを指さず
    // ここでは列挙できないのでスキップする。先頭に `./` の無いターゲットは正規化する —
    // 対象のマニフェストはすべて `"main": "dist/index.js"` と書いているため。
    if (typeof target !== 'string' || target.includes('*')) return;
    const normalized = target.startsWith('./') ? target : `./${target}`;
    if (normalized.startsWith('./dist/')) {
      files.push({ specifier, file: path.join(packageDir, normalized) });
    }
  };
  // 【補足】exports のキー '.' はパッケージ名そのもの、'./foo' は "<name>/foo" に対応する。
  // 値は文字列か、{ import, default, ... } の条件付き（conditional exports）オブジェクト。
  // ESM としてテストが読むのは import 条件なので、それを優先し無ければ default を見る。
  for (const [key, entry] of Object.entries(manifest.exports ?? {})) {
    const specifier =
      key === '.' ? name : `${name}/${key.replace(/^\.\//, '')}`;
    if (typeof entry === 'string') collect(specifier, entry);
    else if (entry && typeof entry === 'object')
      collect(specifier, entry.import ?? entry.default);
  }
  collect(name, manifest.main);
  return files;
}

/**
 * Returns human-readable lines describing the missing prerequisites for
 * `packageRelPath` (e.g. `packages/cli`) under `root`, or an empty array
 * when everything is in place (or the package has no known prerequisites).
 *
 * 日本語
 * `root` 配下の `packageRelPath`（例: `packages/cli`）について、不足している前提条件を
 * 人が読める行の配列で返す。すべて揃っている場合（または既知の前提条件が無いパッケージの
 * 場合）は空配列を返す。
 *
 * 【補足】処理の流れ:
 * 1. DIST_PREREQUISITES / GENERATED_PREREQUISITES から対象パッケージの前提を引く
 * 2. vitest.config.ts からエイリアス済み指定子を集める（それらはチェック対象外）
 * 3. 依存パッケージごとに package.json を読み、dist エントリファイルの存在を確認
 *    - 全く無い → 「未ビルド」、一部だけある → 「ビルド不完全 or exports の誤り」と区別
 * 4. 生成ファイル（git-commit.ts 等）の存在を確認
 */
export function findMissingPrerequisites(packageRelPath, root = repoRoot) {
  const key = normalizePackageKey(packageRelPath);
  const distPackages = DIST_PREREQUISITES[key];
  const generatedFiles = GENERATED_PREREQUISITES[key];
  if (!distPackages && !generatedFiles) {
    return [];
  }

  const aliased = aliasedSpecifiers(path.join(root, key, 'vitest.config.ts'));
  const missing = [];
  for (const rel of distPackages ?? []) {
    const packageDir = path.join(root, rel);
    let name;
    let enumerated;
    try {
      const manifest = readManifest(packageDir);
      name = manifest.name;
      enumerated = distEntryFiles(manifest, packageDir);
    } catch {
      // A missing directory or unreadable manifest is itself a missing
      // prerequisite; report it through the normal exit path instead of
      // crashing the guard with a raw filesystem stack trace.
      // ディレクトリが無い・マニフェストが読めないこと自体が前提条件の不足である。
      // 生のファイルシステムのスタックトレースでガードをクラッシュさせず、通常の終了経路で報告する。
      missing.push(
        `  - ${rel}: package directory or package.json is missing/unreadable`,
      );
      continue;
    }
    if (enumerated.length === 0) {
      // Zero enumeration means the manifest exposes no ./dist/ target the
      // probe understands (e.g. a require-only or nested-condition entry).
      // Fail loud instead of silently passing — a stale probe must not
      // resurrect the raw resolution error this guard exists to replace.
      // 列挙結果が 0 件ということは、マニフェストにこのチェックが理解できる ./dist/ ターゲットが
      // 無いということ（例: require 専用やネストした条件のエントリ）。黙って通さず大きく失敗させる —
      // 古くなったチェックのせいで、このガードが置き換えるはずの生の解決エラーを復活させてはならない。
      missing.push(
        `  - ${rel}: package.json exposes no dist/ entry files to check` +
          ' (guard probe may be stale)',
      );
      continue;
    }
    // Entries served by a source alias in the consumer's vitest config never
    // resolve from dist/ during collection; probing them would fail runs
    // whose aliased dist files simply have not been (re)built.
    // consumer の vitest config でソースエイリアスされるエントリは、収集中に dist/ から解決されない。
    // それを調べると、エイリアス対象の dist ファイルが（再）ビルドされていないだけの実行を
    // 失敗させてしまう。
    const entryFiles = enumerated
      .filter(({ specifier }) => !aliased.has(specifier))
      .map(({ file }) => file);
    if (entryFiles.length === 0) {
      continue;
    }
    const absent = entryFiles.find((file) => !existsSync(file));
    if (absent) {
      const partiallyBuilt = entryFiles.some((file) => existsSync(file));
      missing.push(
        partiallyBuilt
          ? `  - ${rel}: workspace package "${name}" build output is` +
              ' incomplete or package.json exports points at a file the' +
              ` build does not emit (missing ${path.relative(root, absent)})` +
              ' — re-run "npm run build"; if it still fails, check the' +
              " package's exports entries"
          : `  - ${rel}: workspace package "${name}" has not been built` +
              ` (missing ${path.relative(root, absent)})`,
      );
    }
  }
  for (const rel of generatedFiles ?? []) {
    if (!existsSync(path.join(root, rel))) {
      missing.push(`  - ${rel}: generated file does not exist`);
    }
  }
  return missing;
}

// 【補足】findMissingPrerequisites() の結果から、ユーザーに表示するエラーメッセージ全体を組み立てる。
// 基本は「ルートで npm run build を実行せよ」。生成ファイル不足があれば npm run generate の案内を、
// 「guard probe may be stale」行があれば「ガード自体の修正が必要で build では直らない」旨を追記する。
export function formatPrerequisiteMessage(missing) {
  const hasGenerated = missing.some((line) =>
    line.includes('generated file does not exist'),
  );
  const hasStaleProbe = missing.some((line) =>
    line.includes('guard probe may be stale'),
  );
  const lines = [
    '',
    'Unit-test build prerequisites are missing (fresh checkout detected):',
    '',
    ...missing,
    '',
    'Package-local unit tests import these workspace packages through',
    'their built dist/ output, which a fresh clone or new worktree does',
    'not have. From the repository root, run:',
    '',
    '    npm run build',
    '',
  ];
  if (hasGenerated) {
    lines.push(
      'To only regenerate git-commit.ts, run "npm run generate" instead.',
      '',
    );
  }
  if (hasStaleProbe) {
    lines.push(
      'Note: a "guard probe may be stale" line above means the guard itself',
      'needs updating to match the package manifest; "npm run build" alone',
      'will not clear it.',
      '',
    );
  }
  return lines.join('\n');
}

// 【補足】シンボリックリンクを解決した実パスを返す。パスが存在しない等で失敗したら入力をそのまま返す。
function realpathOrSelf(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Checks prerequisites for `cwd` against `root`, prints the actionable
 * message when something is missing, and returns the intended exit code
 * (0 = ready, 1 = missing prerequisites).
 *
 * 日本語
 * `cwd`（テスト対象パッケージのディレクトリ）の前提条件を `root` を基準に確認し、
 * 不足があれば対処法付きのメッセージを表示して、意図した終了コード
 * （0 = 準備完了、1 = 前提条件不足）を返す。
 * 【補足】`{ cwd = ..., root = ... } = {}` は分割代入＋デフォルト値。引数省略時は空オブジェクトとして
 * 扱われ、各プロパティが未指定ならデフォルト値が入る（Java のオーバーロードの代わり）。
 */
export function checkAndReport({ cwd = process.cwd(), root = repoRoot } = {}) {
  // Realpath both ends before deriving the key: `repoRoot` descends from
  // import.meta.url, which Node resolves through symlinks, while vitest
  // resolves `root` with a plain path.resolve — comparing them raw lets a
  // symlinked ancestor spell the same directory two ways and silently
  // disable the guard.
  // キーを求める前に両端を実パス化する: `repoRoot` は import.meta.url から導出され、Node は
  // シンボリックリンクを解決済みのパスにする。一方 vitest は `root` を単純な path.resolve で
  // 解決する。そのまま比較すると、祖先ディレクトリがシンボリックリンクの場合に同じディレクトリが
  // 2 通りに表記され（相対パスが "../.." 等になり）、ガードが黙って無効化されてしまう。
  const realRoot = realpathOrSelf(root);
  const missing = findMissingPrerequisites(
    path.relative(realRoot, realpathOrSelf(cwd)),
    realRoot,
  );
  if (missing.length === 0) {
    return 0;
  }
  console.error(formatPrerequisiteMessage(missing));
  return 1;
}

export default function checkUnitTestPrerequisites(project) {
  // Vitest passes the TestProject; its resolved root stays correct even when
  // vitest is launched as `vitest run --root packages/cli` from elsewhere.
  // Fall back to process.cwd() when invoked outside vitest.
  // Vitest は TestProject を渡してくる。その解決済み root は、vitest を別の場所から
  // `vitest run --root packages/cli` のように起動した場合でも正しい値になる。
  // vitest 以外から呼ばれた場合は process.cwd() にフォールバックする。
  // 【補足】この default export が globalSetup として Vitest に呼ばれる入口関数。
  const cwd = project?.config?.root ?? process.cwd();
  // QWEN_VITEST_GUARD_ROOT lets the tests exercise this entry point against
  // a hermetic fixture checkout; production never sets it.
  // QWEN_VITEST_GUARD_ROOT により、テストがこの入口関数を外部から隔離されたフィクスチャの
  // チェックアウトに対して実行できる。本番（通常のテスト実行）では設定されない。
  // 【補足】`|| undefined` で空文字も undefined に変え、checkAndReport のデフォルト値 repoRoot を使わせる。
  const root = process.env['QWEN_VITEST_GUARD_ROOT'] || undefined;
  const exitCode = checkAndReport({ cwd, root });
  if (exitCode !== 0) {
    // Exit directly instead of throwing: a thrown error surfaces as an
    // "Unhandled Error" after vitest's reporter has already printed a
    // misleading "No test files found" line, which is exactly the confusion
    // this guard exists to remove.
    // 例外を投げずに直接終了する: 例外にすると、vitest のレポーターが誤解を招く
    // "No test files found" をすでに出力した後で "Unhandled Error" として表示されてしまい、
    // それこそこのガードが取り除こうとしている混乱そのものになるため。
    process.exit(exitCode);
  }
}
