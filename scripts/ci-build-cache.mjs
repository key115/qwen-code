/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Incremental `prepare` build for CI.
//
//   key [--at <commit>]  print a hash of every workspace's build inputs, in
//                 the worktree or, with --at, in a commit's tree (the cache key
//                 a pull request's base saved under)
//   build <dir>   build the tree, reusing what <dir> holds from an earlier
//                 run: only workspaces whose inputs changed rebuild
//   pack <dir>    store the built tree and its input hashes in <dir>
//   paths         print the built paths, NUL-separated, for `tar -T -`
//   host-assets   after unpacking a tree built on another host, recopy the
//                 bundle's platform-specific assets for this host
//
// A workspace's hash covers its tracked files (tests excluded: no build
// reads them), the global inputs every build shares, and the hashes of the
// workspaces it depends on, so a change rebuilds its dependents too.
//
// 日本語
// CI 用のインクリメンタルな `prepare` ビルド。
//
//   key [--at <commit>]  各ワークスペースのビルド入力のハッシュを出力する。対象は作業ツリー、
//                 または --at 指定時はそのコミットのツリー（PR の base が保存したキャッシュのキー）
//   build <dir>   ツリーをビルドする。<dir> に以前の実行で保存したものを再利用し、
//                 入力が変わったワークスペースだけを再ビルドする
//   pack <dir>    ビルド済みツリーとその入力ハッシュを <dir> に保存する
//   paths         ビルド成果物のパスを NUL 区切りで出力する（`tar -T -` 用）
//   host-assets   別ホストでビルドしたツリーを展開した後、バンドルのプラットフォーム依存アセットを
//                 このホスト用にコピーし直す
//
// ワークスペースのハッシュは、その追跡ファイル（テストは除く: どのビルドも読まないため）、
// 全ビルド共通のグローバル入力、依存先ワークスペースのハッシュから計算する。したがって
// ある変更はその依存元（dependents）の再ビルドも引き起こす。
//
// 【補足】このファイルの役割:
// - .github/workflows/ci.yml から呼ばれ、actions/cache 等で保存したビルド成果物を再利用して
//   CI のビルド時間を短縮する。キャッシュキー（key モード）→ 復元 → build モードで差分ビルド →
//   pack モードで保存、という流れで使われる。
// - ハッシュには git の blob ID（ファイル内容のハッシュ）を使うので、ファイルを読み直さずに高速に計算できる。
// - メタテストは scripts/tests/ci-build-cache.test.js（CI_BUILD_CACHE_ROOT でフィクスチャに向ける）。

import { execFileSync, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// The archive step in ci.yml shares `builtPaths()` with `pack` through the
// `paths` mode, so the tree the shards unpack is defined once. The override
// exists so the mode tests can point the script at a fixture repository.
// 日本語: ci.yml のアーカイブ手順は `paths` モードを通じて `pack` と `builtPaths()` を共有しているので、
// 各シャード（分割された並列ジョブ）が展開するツリーの定義は 1 か所だけになる。環境変数による
// 上書きは、モードのテストがスクリプトをフィクスチャのリポジトリに向けられるようにするためにある。
const root = resolve(
  process.env.CI_BUILD_CACHE_ROOT ?? join(import.meta.dirname, '..'),
);
const TREE = 'tree.tgz';
const HASHES = 'hashes.json';

// Not built by the root build, as in scripts/build.js.
// 日本語: scripts/build.js と同様、ルートのビルドではビルドしないワークスペース。
const UNBUILT = new Set(['@qwen-code/mobile-mcp']);

// 【補足】テスト用ファイル（*.test.ts、*.spec.js、__tests__/ や __snapshots__/ 配下）か判定する。
// これらはビルド成果物に影響しないのでハッシュから除外し、テストだけの変更で再ビルドが起きないようにする。
export const isTestFile = (file) =>
  /\.(test|spec)\.[cm]?[jt]sx?$/.test(file) ||
  /(^|\/)(__tests__|__snapshots__)\//.test(file);

// Root-level files and the shared build scripts every workspace build reads.
// 日本語: ルート直下のファイルと、どのワークスペースのビルドも読む共通ビルドスクリプト（scripts/ 配下、
// ただし scripts/tests/ は除く）、および patches/ をグローバル入力とする。
export const isGlobalInput = (file) =>
  !file.includes('/') ||
  file.startsWith('patches/') ||
  (file.startsWith('scripts/') && !file.startsWith('scripts/tests/'));

/**
 * @param {{name: string, dir: string, deps: string[]}[]} workspaces
 * @param {{path: string, blob: string}[]} files tracked files and blob ids
 * @returns {Record<string, string>} workspace name -> input hash
 *
 * 日本語
 * 【補足】ワークスペースごとの入力ハッシュを計算する。
 * @param workspaces の各要素: name = パッケージ名、dir = リポジトリ相対ディレクトリ、deps = 依存パッケージ名
 * @param files 追跡ファイルのパスと git の blob ID
 * @returns ワークスペース名 → 入力ハッシュ
 * 計算手順:
 * 1. 各ファイルを、所属するワークスペース（最も深いディレクトリが優先）の「自前ハッシュ」に加える。
 *    どのワークスペースにも属さずグローバル入力に該当するものは「グローバルハッシュ」に加える。
 * 2. 各ワークスペースの最終ハッシュ = グローバル + 自前 + （ソートした）依存先の最終ハッシュ、を再帰的に計算する
 *    （visit はメモ化付きの深さ優先探索）。依存先が変われば自分のハッシュも変わる。
 * 自前ハッシュは copy() してから digest する（digest すると元のハッシュオブジェクトは再利用できないため）。
 */
export function hashWorkspaces(workspaces, files) {
  const global = createHash('sha256');
  const own = new Map(workspaces.map((w) => [w.name, createHash('sha256')]));
  // Longest directory first, so a nested workspace claims its own files.
  // 日本語: ディレクトリが長い順に並べ、入れ子のワークスペースが自分のファイルを確実に所有するようにする。
  const byDir = [...workspaces].sort((a, b) => b.dir.length - a.dir.length);
  for (const { path, blob } of files) {
    if (isTestFile(path)) continue;
    const owner = byDir.find((w) => path.startsWith(`${w.dir}/`));
    if (owner) own.get(owner.name).update(`${path}\0${blob}\n`);
    else if (isGlobalInput(path)) global.update(`${path}\0${blob}\n`);
  }
  const globalHash = global.digest('hex');
  const byName = new Map(workspaces.map((w) => [w.name, w]));
  const hashes = {};
  const visit = (name) => {
    if (hashes[name]) return hashes[name];
    const hash = createHash('sha256')
      .update(globalHash)
      .update(own.get(name).copy().digest('hex'));
    for (const dep of [...byName.get(name).deps].sort()) {
      if (byName.has(dep)) hash.update(`${dep}\0${visit(dep)}\n`);
    }
    return (hashes[name] = hash.digest('hex'));
  };
  for (const { name } of workspaces) visit(name);
  return hashes;
}

/** Workspaces whose hash differs from the stored one, or has none. */
// 日本語: 保存済みのハッシュと異なる、または保存済みハッシュが無いワークスペースの名前一覧を返す。
export const changedWorkspaces = (current, stored) =>
  Object.keys(current).filter((name) => current[name] !== stored?.[name]);

// 【補足】`pnpm ls -r --json` でワークスペース一覧を取得し、ルート自身と UNBUILT を除いて
// { name, dir, deps } に変換する。deps には各種依存（dependencies/dev/peer/optional）の名前を全部含め、
// hashWorkspaces() でワークスペース間の依存関係を辿るのに使う。
function listWorkspaces() {
  const listed = JSON.parse(
    execSync('corepack pnpm ls -r --depth -1 --json', {
      cwd: root,
      encoding: 'utf8',
    }),
  );
  return listed
    .filter((w) => resolve(w.path) !== root && !UNBUILT.has(w.name))
    .map((w) => {
      const manifest = JSON.parse(
        readFileSync(join(w.path, 'package.json'), 'utf8'),
      );
      const deps = Object.keys({
        ...manifest.dependencies,
        ...manifest.devDependencies,
        ...manifest.peerDependencies,
        ...manifest.optionalDependencies,
      });
      const dir = w.path
        .slice(root.length + 1)
        .split('\\')
        .join('/');
      return { name: w.name, dir, deps };
    });
}

// `ls-files -s` prints `<mode> <blob> <stage>`, `ls-tree -r` prints
// `<mode> <type> <blob>`: the same blob ids, so a commit's tree hashes exactly
// as the worktree did when that commit was checked out.
// 日本語: `ls-files -s` は `<mode> <blob> <stage>`、`ls-tree -r` は `<mode> <type> <blob>` を出力する。
// blob ID は同じなので、コミットのツリーから計算したハッシュは、そのコミットをチェックアウトした
// ときの作業ツリーから計算したハッシュと完全に一致する（blobField で blob ID の列位置を切り替えている）。
// 【補足】commit を渡せばそのコミットのツリー、省略すればインデックス（作業ツリー）の追跡ファイルを返す。
function trackedFiles(commit) {
  const [args, blobField] = commit
    ? [['ls-tree', '-r', '-z', '--full-tree', commit], 2]
    : [['ls-files', '-s', '-z'], 1];
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const [meta, path] = line.split('\t');
      return { path, blob: meta.split(' ')[blobField] };
    });
}

// The build's outputs: ignored, untracked paths outside node_modules.
// 日本語: ビルド成果物 = .gitignore で無視されている未追跡のパスのうち、node_modules 以外のもの。
// 【補足】dirs を渡すとそのディレクトリ配下に限定する（変更されたワークスペースの古い成果物削除に使う）。
function builtPaths(dirs = []) {
  return execFileSync(
    'git',
    [
      'ls-files',
      '-z',
      '--others',
      '--ignored',
      '--exclude-standard',
      '--directory',
      '--',
      ...dirs.map((dir) => `${dir}/`),
    ],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
    .split('\0')
    .filter((path) => path && !/(^|\/)node_modules\/$/.test(path));
}

const run = (command) => execSync(command, { cwd: root, stdio: 'inherit' });

/** One key for the whole tree, from the per-workspace hashes. */
// 日本語: ワークスペースごとのハッシュから、ツリー全体で 1 つのキャッシュキーを作る（名前順で連結してハッシュ）。
export function combinedKey(hashes) {
  const combined = createHash('sha256');
  for (const name of Object.keys(hashes).sort()) {
    combined.update(`${name}\0${hashes[name]}\n`);
  }
  return combined.digest('hex');
}

// 【補足】モード（argv[0]）ごとの分岐。build モードの流れ:
// 1. `scripts/build.js --preflight` で ink パッチの事前検査を行う。
// 2. キャッシュ（hashes.json と tree.tgz）が無ければ全ビルド＋バンドルして終了。
// 3. あれば tree.tgz を展開し、現在のハッシュと保存済みハッシュを比べて変更ワークスペースを求める。
// 4. 変更ワークスペースの古い成果物を削除し、コード生成後にそれらだけを pnpm で再ビルドする。
// 5. 設定スキーマを生成し、最後にバンドルする。
export async function main(argv) {
  const [mode, dir] = argv;
  if (mode === 'key') {
    if (argv[1] !== undefined && (argv[1] !== '--at' || !argv[2])) {
      throw new Error('usage: ci-build-cache.mjs key [--at <commit>]');
    }
    // The workspace graph comes from the worktree either way; a commit whose
    // graph differed changed a package.json, which its own hash covers.
    // 日本語: ワークスペースの依存グラフはどちらの場合も作業ツリーから取る。グラフが異なるコミットは
    // package.json を変えているはずで、それはそのコミット自身のハッシュに反映される。
    console.log(
      combinedKey(hashWorkspaces(listWorkspaces(), trackedFiles(argv[2]))),
    );
    return;
  }
  if (mode === 'host-assets') {
    // Every built path is JavaScript except the renderer's native library,
    // which the bundle copies for the platform it was installed on.
    // 日本語: ビルド成果物はレンダラー（OpenTUI）のネイティブライブラリ以外すべて JavaScript で、
    // そのネイティブライブラリだけはバンドルがインストール先のプラットフォーム用にコピーしたものなので、
    // このホスト用にコピーし直す。
    if (existsSync(join(root, 'dist', 'cli.js'))) {
      const { copyOpenTuiAssets } = await import('./copy_bundle_assets.js');
      copyOpenTuiAssets({ root, distDir: join(root, 'dist') });
    }
    return;
  }
  if (mode === 'paths') {
    process.stdout.write(
      builtPaths()
        .map((path) => `${path}\0`)
        .join(''),
    );
    return;
  }
  if (!dir || (mode !== 'build' && mode !== 'pack')) {
    throw new Error(
      'usage: ci-build-cache.mjs key [--at <commit>] | build <dir> | pack <dir> | paths | host-assets',
    );
  }
  const cacheDir = resolve(dir);
  const workspaces = listWorkspaces();
  const hashes = hashWorkspaces(workspaces, trackedFiles());

  if (mode === 'pack') {
    mkdirSync(cacheDir, { recursive: true });
    const paths = builtPaths();
    execFileSync('tar', ['-czf', join(cacheDir, TREE), '--null', '-T', '-'], {
      cwd: root,
      input: paths.join('\0'),
      stdio: ['pipe', 'inherit', 'inherit'],
    });
    writeFileSync(join(cacheDir, HASHES), JSON.stringify(hashes, null, 2));
    return;
  }

  // `scripts/build.js` guards the ink patch its typecheck depends on, but the
  // cached branch below deliberately does not run that file — it rebuilds only
  // the changed workspaces. Without this, the same missing
  // `frame-controller.d.ts` self-heals or explains itself on a cache miss and
  // surfaces as ~50 tsc errors inside ink's declarations on a hit.
  // 日本語: `scripts/build.js` は、型チェックが依存する ink のパッチを検査しているが、下のキャッシュ利用
  // 経路は意図的にそのファイルを実行しない（変更されたワークスペースだけを再ビルドする）。
  // これが無いと、同じ `frame-controller.d.ts` の欠落が、キャッシュミス時には自己修復するか原因を
  // 説明してくれるのに、キャッシュヒット時には ink の型宣言内の約 50 件の tsc エラーとして現れてしまう。
  run('node scripts/build.js --preflight');

  const hashFile = join(cacheDir, HASHES);
  if (!existsSync(hashFile) || !existsSync(join(cacheDir, TREE))) {
    console.log('No cached build; building every workspace.');
    run('npm run build');
    run('npm run bundle');
    return;
  }
  run(`tar -xzf "${join(cacheDir, TREE)}"`);
  const changed = changedWorkspaces(
    hashes,
    JSON.parse(readFileSync(hashFile, 'utf8')),
  );
  console.log(
    `Cached build restored; ${changed.length} of ${workspaces.length} workspaces changed${changed.length ? `: ${changed.join(', ')}` : ''}.`,
  );
  // Remove a changed workspace's stale outputs, then rebuild it in
  // dependency order; the rest keep the restored outputs.
  // 日本語: 変更されたワークスペースの古い成果物を削除し、依存順に再ビルドする。それ以外は
  // 復元した成果物をそのまま使う。
  const dirs = workspaces
    .filter((w) => changed.includes(w.name))
    .map((w) => w.dir);
  const stale = dirs.length ? builtPaths(dirs) : [];
  if (stale.length) {
    execFileSync('rm', ['-rf', '--', ...stale], { cwd: root });
  }
  run('npm run generate');
  if (changed.length) {
    // By directory: the repository root shares the CLI's package name, and
    // selecting the root runs scripts/build.js, every workspace again.
    // 日本語: ディレクトリで指定する。リポジトリルートは CLI と同じパッケージ名を持っているので、
    // 名前で選ぶとルートが選ばれて scripts/build.js が走り、全ワークスペースを再ビルドしてしまうため。
    const filters = dirs.map((dir) => `--filter "{./${dir}}"`).join(' ');
    // The heap `npm run build` gives the same pnpm run.
    // 日本語: `npm run build` が与えるのと同じヒープサイズ（6 GiB）をこの pnpm 実行にも与える。
    execSync(`corepack pnpm -r ${filters} run build`, {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=6144' },
    });
  }
  run('node --import tsx/esm scripts/generate-settings-schema.ts');
  run('npm run bundle');
}

// 【補足】直接実行されたときだけ main() を呼ぶ。ESM ではトップレベル await が使えるので、ここで完了を待つ。
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main(process.argv.slice(2));
}
