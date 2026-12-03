/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - `npm run check:lockfile`（package.json）で実行される、依存ロックファイル pnpm-lock.yaml の静的検査。
// - 検査 1: lockfile の全パッケージに完全性ハッシュ（sha512 integrity）か、git/tarball の出所があるか。
// - 検査 2: Playwright（ブラウザ自動操作ライブラリ）のバージョン一致（parity）。ルートの
//   `playwright` と Web Shell の `@playwright/test` が同じ版に固定され、lockfile 上も同じ版に
//   解決されているかを、マニフェスト・snapshots・importers の 3 段階で確認する。
// - pnpm install 自体が検査しない部分を補うゲート。メタテストは scripts/tests/check-lockfile.test.js。
// - 問題があれば process.exitCode = 1（途中で止めず、全検査の結果をまとめて出す）。
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse as parseYaml } from 'yaml';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Tests point the gate at a fixture root; the default stays the repository.
// Truthiness, not `??`: an exported-but-empty variable would otherwise make
// every path below cwd-relative, and the gate would report on whatever
// lockfiles happen to sit in that directory as if they were the repository's.
// 日本語: テストではこのゲートをフィクスチャのルートに向ける。既定はリポジトリ自身。
// `??` ではなく真偽値で判定する: 変数が export されているが空文字の場合、`??` だと空文字が
// 採用されて以下のパスがすべてカレントディレクトリ相対になり、たまたまそこにある lockfile を
// リポジトリのものとして報告してしまうため。
// 【補足】`??`（null 合体演算子）は null/undefined のときだけ右辺を使い、空文字 '' はそのまま通す。
const envRoot = process.env.CHECK_LOCKFILE_ROOT?.trim();
const root = envRoot ? envRoot : join(__dirname, '..');

function readJsonFile(filePath) {
  try {
    const fileContent = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(fileContent);
  } catch (error) {
    console.error(`Error reading or parsing ${filePath}:`, error);
    return null;
  }
}

// pnpm enforces build approvals itself: strictDepBuilds (on by default in
// pnpm 11) fails any install in which a dependency's install script has no
// decision in pnpm-workspace.yaml's allowBuilds, and every CI install is a
// --frozen-lockfile one, which also rejects a lockfile that no longer matches
// the manifests. This gate covers what an install does not check.
// 日本語: ビルド承認は pnpm 自身が強制する。strictDepBuilds（pnpm 11 では既定で有効）は、依存の
// install スクリプトについて pnpm-workspace.yaml の allowBuilds に判断が書かれていなければ
// インストールを失敗させる。また CI のインストールはすべて --frozen-lockfile で、マニフェストと
// 一致しなくなった lockfile も拒否する。このゲートは、インストールが検査しない部分をカバーする。
console.log('Checking pnpm lockfile...');

const pnpmLockfilePath = join(root, 'pnpm-lock.yaml');
let pnpmLockfile;
try {
  pnpmLockfile = parseYaml(fs.readFileSync(pnpmLockfilePath, 'utf-8'));
} catch (error) {
  console.error(`Error reading or parsing ${pnpmLockfilePath}:`, error);
  process.exit(1);
}

const pnpmPackages = pnpmLockfile?.packages ?? {};
if (Object.keys(pnpmPackages).length === 0) {
  console.error(
    '\nError: pnpm-lock.yaml has no packages section; regenerate it with `corepack pnpm install`.',
  );
  process.exit(1);
}

const invalidPnpmPackages = [];
for (const [key, details] of Object.entries(pnpmPackages)) {
  const resolution = details?.resolution ?? {};
  // Registry packages carry a sha512 integrity hash; git and tarball
  // resolutions identify their source directly.
  // 日本語: レジストリ由来のパッケージは sha512 の integrity ハッシュを持つ。git や tarball の
  // 解決はソースそのものを直接指しているので integrity がなくてよい。
  // 【補足】integrity は改ざん検知用のハッシュ。欠けていると、ダウンロード内容の検証ができない。
  const hasIntegrity =
    typeof resolution.integrity === 'string' &&
    resolution.integrity.startsWith('sha512-');
  const isGitOrTarball =
    resolution.type === 'git' || typeof resolution.tarball === 'string';
  if (!hasIntegrity && !isGitOrTarball) {
    invalidPnpmPackages.push(key);
  }
}

if (invalidPnpmPackages.length > 0) {
  console.error(
    '\nError: The following dependencies in pnpm-lock.yaml are missing "resolution.integrity":',
  );
  invalidPnpmPackages.forEach((pkg) => console.error(`- ${pkg}`));
  process.exitCode = 1;
} else {
  console.log('pnpm lockfile check passed.');
}

console.log('Checking Playwright parity...');

// The root `playwright` and Web Shell's `@playwright/test` both drive the
// chromium revision the capture harness launches, so they must stay on one
// version. Both manifests carry an exact pin: a range on either side lets a
// regeneration resolve the pair apart and re-nest a second tree, which leaves
// the installed browser one the harness cannot launch.
//
// Three other Playwright declarations are deliberately outside this invariant:
//   - `packages/mobile-mcp` declares `@playwright/test` as a range directly.
//     pnpm satisfies it from the single hoisted copy at the pinned version
//     today, and the harness never resolves into that workspace, so it stays
//     out of scope here — but it is the only in-workspace range on a name this
//     check pins, which makes it the first manifest to look at when the
//     resolved-version assertion below fires. Do NOT append it to
//     `playwrightManifests` as it stands: the exactness check rejects its range
//     and would turn `check:lockfile` red immediately.
//   - `packages/mobile-mcp` also depends on `mobilewright`, which pins
//     `playwright` and `playwright-core` to an exact older revision no manifest
//     edit here can dedupe. That tree hoists the older `playwright-core` to the
//     root, so the root `playwright-core` bin is NOT part of this parity — only
//     the `playwright` CLIs are.
//   - `integration-tests/terminal-capture` declares a `playwright` range but is
//     not a workspace member, so it does not enter the lockfile. Bringing it inside
//     the invariant takes three steps, not one: pin it exact, list the directory
//     in BOTH the root `workspaces` and `pnpm-workspace.yaml`'s `packages:`
//     (scripts/tests/package-scripts.test.js asserts the two lists are equal),
//     then append it below and regenerate the lockfile. Two test-side edits
//     ride with the append: `scripts/tests/check-lockfile.test.js` copies only
//     the manifests its fixtures perturb, so the new one joins its `FILES`, and
//     its third-manifest arm builds a third entry by rewriting a literal copy
//     of the list below — with a real third entry present that arm asserts on a
//     list the file no longer has, so retire it or repoint it at a fourth.
//
// 日本語
// ルートの `playwright` と Web Shell の `@playwright/test` は、どちらもキャプチャ用ハーネスが
// 起動する chromium のリビジョンを決めるので、同じバージョンに揃えておく必要がある。
// 両マニフェストとも完全一致のバージョン指定（exact pin）にする: どちらかが範囲指定だと、
// lockfile 再生成時に 2 つが別々の版に解決され、2 つ目の依存ツリーがネストされてしまい、
// インストールされたブラウザがハーネスから起動できないものになる。
//
// 次の 3 つの Playwright 宣言は意図的にこの不変条件の対象外にしている:
//   - `packages/mobile-mcp` は `@playwright/test` を範囲指定で直接宣言している。現状 pnpm は
//     固定版のホイストされた 1 コピーでそれを満たし、ハーネスもそのワークスペースを参照しない
//     ので対象外とする。ただし、このチェックが固定する名前に対してワークスペース内で範囲指定を
//     しているのはここだけなので、下の「解決バージョン」アサーションが発火したら最初に疑う
//     マニフェストである。現状のまま `playwrightManifests` に追加しないこと: 完全一致チェックが
//     その範囲指定を拒否し、`check:lockfile` が即座に赤くなる。
//   - `packages/mobile-mcp` は `mobilewright` にも依存しており、これは `playwright` と
//     `playwright-core` を古い版に完全固定しているため、ここでマニフェストをどう編集しても
//     重複排除できない。そのツリーが古い `playwright-core` をルートにホイストするので、ルートの
//     `playwright-core` の bin はこの一致検査の対象ではなく、`playwright` の CLI だけが対象。
//   - `integration-tests/terminal-capture` は `playwright` を範囲指定で宣言しているが、
//     ワークスペースのメンバーではないので lockfile に入らない。これを不変条件に含めるには
//     1 手順ではなく 3 手順が必要: 完全一致に固定し、ルートの `workspaces` と
//     `pnpm-workspace.yaml` の `packages:` の「両方」にディレクトリを追加し
//     （scripts/tests/package-scripts.test.js が 2 つのリストの一致を検査する）、そのうえで下に
//     追加して lockfile を再生成する。追加に伴ってテスト側も 2 か所編集する:
//     `scripts/tests/check-lockfile.test.js` はフィクスチャで書き換えるマニフェストだけをコピーするので
//     新しいものを `FILES` に加えること。また同テストの「3 つ目のマニフェスト」分岐は下のリストの
//     リテラルのコピーを書き換えて 3 つ目を作っているので、本物の 3 つ目が入るとこのファイルに
//     もう存在しないリストを検査することになる。その分岐は廃止するか 4 つ目に向け直すこと。
// 【補足】EXACT_VERSION は `1.2.3` や `1.2.3-beta.1` のような完全一致指定だけを受け付ける正規表現
// （`^1.2.3` や `~1.2.3` の範囲指定は不一致になる）。
const EXACT_VERSION = /^\d+\.\d+\.\d+(-[\w.-]+)?$/;
const playwrightManifests = [
  { manifest: 'package.json', name: 'playwright' },
  { manifest: 'packages/web-shell/package.json', name: '@playwright/test' },
];

// 【補足】各マニフェストから宣言されている版（spec）を読み、完全一致指定かどうかを記録する。
// devDependencies を優先し、無ければ dependencies を見る。どちらにも無ければ null。
const playwrightSpecs = playwrightManifests.map(({ manifest, name }) => {
  const pkg = readJsonFile(join(root, manifest));
  if (pkg === null) {
    process.exit(1);
  }
  const spec = pkg.devDependencies?.[name] ?? pkg.dependencies?.[name] ?? null;
  return { manifest, name, spec, exact: EXACT_VERSION.test(spec ?? '') };
});

const parityErrors = [];
for (const { manifest, name, spec, exact } of playwrightSpecs) {
  if (spec === null) {
    parityErrors.push(`${manifest} does not declare ${name}`);
  } else if (!exact) {
    parityErrors.push(
      `${manifest} declares ${name} as "${spec}"; expected an exact version so it cannot resolve apart from the others`,
    );
  }
}

// Every entry is compared against the first rather than the second against the
// first: `playwrightManifests` is a list a maintainer extends, and a positional
// destructure hands a third entry the exactness check while silently skipping
// the agreement check this block exists for.
// 日本語: 「2 番目を 1 番目と比べる」のではなく、全エントリを先頭と比べる。
// `playwrightManifests` はメンテナーが追加していくリストなので、位置固定の分割代入だと
// 3 つ目のエントリは完全一致チェックだけを受け、このブロックの存在理由である一致チェックを
// 黙ってすり抜けてしまうため。
const [pinEntry, ...restEntries] = playwrightSpecs;
const pinned = pinEntry.spec;
for (const { manifest, name, spec, exact } of restEntries) {
  if (exact && pinEntry.exact && spec !== pinned) {
    parityErrors.push(
      `${pinEntry.name} ${pinned} (${pinEntry.manifest}) and ${name} ${spec} (${manifest}) must declare the same version`,
    );
  }
}

// Manifest agreement is not enough on its own: a stale or hand-edited lockfile
// can still resolve the set apart. The importer check below asserts what each
// manifest resolves to; this one asserts that no pinned package pulls in
// another pinned package at a different revision, which would install a second
// chromium beside the one the harness launches. Derived from the manifest list
// in both directions, so an entry appended above is covered here too.
// 日本語: マニフェストが一致しているだけでは不十分。古い、あるいは手で編集された lockfile が
// 依然として別々の版に解決している可能性がある。下の importer チェックは各マニフェストが
// 何に解決されるかを検査し、こちらは「固定したパッケージが、別の固定パッケージを異なる
// リビジョンで引き込んでいない」ことを検査する（引き込むとハーネスが起動するものとは別の
// chromium がもう 1 つインストールされる）。マニフェスト一覧から双方向に導出するので、
// 上に追加したエントリもここで自動的にカバーされる。
// 【補足】lockfile の snapshots セクションは `パッケージ名@版(peer...)` をキーに、そのパッケージが
// 実際に依存する版を記録している。例: `@playwright/test@1.50.0` の dependencies.playwright が 1.50.0 か確認する。
if (pinEntry.exact) {
  const pinnedNames = playwrightSpecs.map(({ name }) => name);
  const snapshots = pnpmLockfile?.snapshots ?? {};
  for (const outer of pinnedNames) {
    const key = Object.keys(snapshots).find(
      (candidate) =>
        candidate === `${outer}@${pinned}` ||
        candidate.startsWith(`${outer}@${pinned}(`),
    );
    if (key === undefined) {
      parityErrors.push(
        `pnpm-lock.yaml has no snapshot for ${outer}@${pinned}; regenerate it`,
      );
      continue;
    }
    for (const inner of pinnedNames) {
      if (outer === inner) {
        continue;
      }
      const version = snapshots[key]?.dependencies?.[inner];
      // A peer-resolved version carries a `(peer@x)` suffix; the revision is
      // the part before it.
      // 日本語: peer 依存で解決された版には `(peer@x)` という接尾辞が付くので、その前の部分をリビジョンとして比較する。
      if (version !== undefined && String(version).split('(')[0] !== pinned) {
        parityErrors.push(
          `pnpm-lock.yaml resolves ${inner} under ${outer}@${pinned} to ${version}, splitting the chromium revision; regenerate the lockfile`,
        );
      }
    }
  }
}

// pnpm's --frozen-lockfile validates specifiers only, so the resolved version
// is asserted too.
// The recorded value is not always the manifest string: pnpm-workspace.yaml's
// `overrides:` and .pnpmfile.mjs's readPackage hook both rewrite it — web-shell
// declares `typescript: ^5.3.3` while the lockfile records `5.8.3`, because
// `overrides:` pins it. Neither layer touches Playwright today, so a divergence
// here is drift, but the messages name those layers because "regenerate it" is
// a no-op when one of them is what decides the value.
//
// 日本語
// pnpm の --frozen-lockfile は指定子（specifier、例: `^1.2.3`）しか検証しないので、解決された版も
// ここでアサートする。
// 記録される値は必ずしもマニフェストの文字列と同じではない: pnpm-workspace.yaml の `overrides:` と
// .pnpmfile.mjs の readPackage フックがどちらも書き換えるため。例えば web-shell は
// `typescript: ^5.3.3` と宣言しているが、`overrides:` が固定しているので lockfile には `5.8.3` と
// 記録される。現状どちらの層も Playwright には触れないので、ここでの食い違いはドリフト（ずれ）だが、
// その層が値を決めている場合は「再生成せよ」は何の効果もないので、メッセージではそれらの層の名前を挙げている。
// 【補足】importers は lockfile 内の「ワークスペースパッケージごと（ディレクトリ名がキー）」の依存記録。
// ルートは '.'、web-shell は 'packages/web-shell' になる（dirname(manifest) で求めている）。
const pnpmImporters = pnpmLockfile?.importers ?? {};
for (const { manifest, name, spec, exact } of playwrightSpecs) {
  // A declaration that is simply gone is already an error above, and every
  // remedy this block offers — regenerate, check the importer is listed, an
  // overrides entry decides the value — presupposes the manifest still
  // declares the package. Running them anyway diagnoses one absence three
  // times and interpolates the missing spec as the string "null".
  // 日本語: 宣言そのものが消えている場合は既に上でエラーになっている。このブロックが提示する
  // 対処（再生成する、importer が列挙されているか確認する、overrides が値を決めている）はすべて
  // マニフェストがまだパッケージを宣言していることが前提。それでも実行すると、1 つの欠落を
  // 3 回診断し、存在しない spec を文字列 "null" として埋め込んでしまう。
  if (spec === null) {
    continue;
  }
  const importer = dirname(manifest);
  const entry =
    pnpmImporters[importer]?.devDependencies?.[name] ??
    pnpmImporters[importer]?.dependencies?.[name] ??
    null;
  if (entry === null) {
    parityErrors.push(
      `pnpm-lock.yaml has no ${name} entry for importer "${importer}"; importers come from pnpm-workspace.yaml's packages:, so check that ${importer} is listed there, then regenerate`,
    );
    continue;
  }
  if (entry.specifier !== spec) {
    parityErrors.push(
      `pnpm-lock.yaml records ${name} in "${importer}" as "${entry.specifier}" but ${manifest} declares "${spec}"; regenerate it — unless pnpm-workspace.yaml's overrides: or .pnpmfile.mjs rewrites this package, in which case that layer decides the value and the manifest is not the source of truth`,
    );
  }
  if (exact && entry.version !== spec) {
    parityErrors.push(
      `pnpm-lock.yaml resolves ${name} in "${importer}" to ${entry.version} instead of ${spec}; regenerate it — unless an overrides: entry pins a different version`,
    );
  }
}

if (parityErrors.length > 0) {
  console.error('\nError: Playwright version parity is broken:');
  parityErrors.forEach((message) => console.error(`- ${message}`));
  process.exitCode = 1;
} else {
  console.log('Playwright parity check passed.');
}
