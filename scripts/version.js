/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { execSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { keepManifestLayout } from './keep-manifest-layout.js';
import { INDEPENDENT_PACKAGES } from './release-packages.mjs';
import { getWorkspacePackageJsonPaths } from './workspaces.js';

// A script to handle versioning and ensure all related changes are in a single, atomic commit.
// バージョン更新を行い、関連する変更すべてを 1 つのアトミックなコミットにまとめられるようにするスクリプト。
//
// 【補足】このファイルの役割: `npm run version <version>` の実体。モノレポ全体の
// package.json などのバージョン番号を一括で書き換える（git コミット・タグ付けはしない）。
// 主な処理の流れ:
//   1. 引数（1.2.3 / patch / minor / major / prerelease）を受け取る
//   2. 全 package.json の元の内容を退避（pnpm がキー順を並べ替えるのを後で戻すため）
//   3. ルートを pnpm version で更新し、確定したバージョンを他のワークスペースへ揃える
//   4. 退避した内容をもとに、差分を「version の変更だけ」に縮める
//   5〜8. 拡張マニフェスト、sandbox イメージ URI、channel-base 依存を新バージョンに合わせる
// ルート package.json の "release:version" スクリプトや .github/workflows/desktop-release.yml
// （`node scripts/version.js <version>`）から呼ばれる。
// 関連: scripts/keep-manifest-layout.js, scripts/release-packages.mjs, scripts/workspaces.js

// 【補足】実行するコマンドを表示してから同期実行する。stdio: 'inherit' で子プロセスの
// 出力をそのまま端末に流す。失敗（非 0 終了）時は execSync が例外を投げスクリプトが止まる。
function run(command) {
  console.log(`> ${command}`);
  execSync(command, { stdio: 'inherit' });
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf-8'));
}

// 【補足】2 スペースインデント＋末尾改行で書き出す（リポジトリの JSON 書式に合わせるため）。
function writeJson(filePath, data) {
  writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n');
}

// 1. Get the version from the command line arguments.
// 1. コマンドライン引数からバージョンを取得する。
const versionType = process.argv[2];
if (!versionType) {
  console.error('Error: No version specified.');
  console.error(
    'Usage: npm run version <version> (e.g., 1.2.3 or patch|minor|major|prerelease)',
  );
  process.exit(1);
}

// `pnpm version` re-sorts every manifest it rewrites; snapshot them so the
// bump below can be reduced to a version change (see keep-manifest-layout.js).
// Enumerate with the workspace globs rather than `git ls-files`: like the
// `--no-git-checks` flags below, this script must not require a git work tree.
//
// 日本語
// `pnpm version` は書き換えたマニフェストのキーを並べ替えてしまう。そこで事前に内容を
// スナップショットしておき、後段で差分を「version の変更だけ」に縮められるようにする
// （keep-manifest-layout.js 参照）。対象の列挙には `git ls-files` ではなくワークスペースの
// glob を使う。下の `--no-git-checks` フラグと同様、このスクリプトは git 作業ツリーを
// 前提にしてはならないため。
// 【補足】originalManifests は「ファイルパス → 元のファイル文字列」の Map。
// 手順 4 と手順 8（以前の channel バージョンの参照）で使う。
const { workspaces } = readJson('package.json');
const snapshotPaths = [
  'package.json',
  ...getWorkspacePackageJsonPaths(process.cwd(), workspaces),
];
const originalManifests = new Map(
  snapshotPaths.map((file) => [file, readFileSync(file, 'utf-8')]),
);

// Resolve patch/minor/etc. once, then align all release workspaces to it.
// patch/minor などの指定を一度だけ具体的なバージョンに解決し、全リリース対象ワークスペースをそれに揃える。
// 【補足】
// - 1 回目: ルート package.json だけを更新（例: patch → 0.29.1 から 0.29.2）。
//   --no-git-tag-version でコミット/タグを作らず、--allow-same-version で同じ値でもエラーにしない。
// - 2 回目: `pnpm -r`（全ワークスペース再帰）で、確定した newVersion を明示指定する。
//   各パッケージに patch を個別適用すると元の値の違いでずれるため、具体値で揃える。
//   INDEPENDENT_PACKAGES（SDK など独自にリリースされるパッケージ）は
//   `--filter="!名前"` で除外する。
run(
  `corepack pnpm version ${versionType} --no-git-tag-version --allow-same-version --no-git-checks`,
);
const rootPackageJsonPath = resolve(process.cwd(), 'package.json');
const newVersion = readJson(rootPackageJsonPath).version;
run(
  `corepack pnpm -r ${INDEPENDENT_PACKAGES.map((name) => `--filter="!${name}"`).join(' ')} version ${newVersion} --no-git-tag-version --allow-same-version --no-git-checks`,
);

// 【補足】（手順 4 相当）pnpm が書き換えたファイルだけ、元のレイアウト（キー順・書式）を
// 保ちつつ新しい値を反映した内容に置き換える。差分レビューを読みやすくするため。
for (const [file, original] of originalManifests) {
  const updated = readFileSync(file, 'utf-8');
  if (updated !== original) {
    writeFileSync(file, keepManifestLayout(original, updated));
  }
}

// 5. Keep published extension manifests aligned with their packages.
// 5. 公開される拡張機能マニフェスト（qwen-extension.json）のバージョンをパッケージと揃える。
// 【補足】これらは package.json ではないため pnpm version の対象外。手動で更新し、
// writeJson の出力をリポジトリの書式に合わせるため prettier で整形し直す。
for (const manifestPath of [
  'integrations/external-context-mem0/qwen-extension.json',
  'packages/channels/msteams/qwen-extension.json',
]) {
  const manifest = readJson(manifestPath);
  manifest.version = newVersion;
  writeJson(manifestPath, manifest);
  run(`npx prettier --experimental-cli --write ${manifestPath}`);
}

// 6. Update the sandboxImageUri in the root package.json
// 6. ルート package.json の sandboxImageUri を更新する。
// 【補足】サンドボックス用コンテナイメージの URI 末尾のタグ（":" 以降）を新バージョンに
// 置き換える（例: ".../sandbox:0.29.1" → ".../sandbox:0.29.2"）。`config?.` は config が
// 無い場合に undefined を返すオプショナルチェーン。
const rootPackageJson = readJson(rootPackageJsonPath);
if (rootPackageJson.config?.sandboxImageUri) {
  rootPackageJson.config.sandboxImageUri =
    rootPackageJson.config.sandboxImageUri.replace(/:.*$/, `:${newVersion}`);
  console.log(`Updated sandboxImageUri in root to use version ${newVersion}`);
  writeJson(rootPackageJsonPath, rootPackageJson);
}

// 7. Update the sandboxImageUri in the cli package.json
// 7. cli パッケージの package.json の sandboxImageUri を更新する。
const cliPackageJsonPath = resolve(process.cwd(), 'packages/cli/package.json');
const cliPackageJson = readJson(cliPackageJsonPath);
if (cliPackageJson.config?.sandboxImageUri) {
  cliPackageJson.config.sandboxImageUri =
    cliPackageJson.config.sandboxImageUri.replace(/:.*$/, `:${newVersion}`);
  console.log(
    `Updated sandboxImageUri in cli package to use version ${newVersion}`,
  );
  writeJson(cliPackageJsonPath, cliPackageJson);
}

// 8. Pin channel adapters' semver dependency on @qwen-code/channel-base to
// the exact new version. A caret range like ^0.21.0 does not match a
// prerelease bump (e.g. 0.21.1-preview.0), so npm would replace the workspace
// link with the stale registry package and the release build would compile
// against outdated types.
//
// 日本語
// 8. 各チャネルアダプターの @qwen-code/channel-base への semver 依存を、新バージョンに
// 完全一致で固定する。^0.21.0 のようなキャレット範囲はプレリリース版
// （例: 0.21.1-preview.0）に一致しないため、npm がワークスペースのリンクを
// レジストリ上の古いパッケージに置き換えてしまい、リリースビルドが古い型定義で
// コンパイルされてしまう。
// 【補足】処理内容:
// - dependencies / devDependencies: "file:" 指定（ローカル参照）以外なら newVersion に置換。
// - peerDependencies: "a || b" 形式の範囲のうち、旧バージョン（退避した元の package.json の
//   version）と一致する要素だけを newVersion に差し替え、他の互換バージョン指定は残す。
const channelsDir = resolve(process.cwd(), 'packages/channels');
for (const entry of readdirSync(channelsDir)) {
  const pkgPath = join(channelsDir, entry, 'package.json');
  if (!existsSync(pkgPath)) continue;
  const pkg = readJson(pkgPath);
  let changed = false;
  for (const field of ['dependencies', 'devDependencies']) {
    const dep = pkg[field]?.['@qwen-code/channel-base'];
    if (dep && !dep.startsWith('file:')) {
      pkg[field]['@qwen-code/channel-base'] = newVersion;
      changed = true;
    }
  }
  const peer = pkg.peerDependencies?.['@qwen-code/channel-base'];
  if (peer) {
    const previousChannelVersion = JSON.parse(
      originalManifests.get(`packages/channels/${entry}/package.json`),
    ).version;
    pkg.peerDependencies['@qwen-code/channel-base'] = peer
      .split(' || ')
      .map((version) =>
        version === previousChannelVersion ? newVersion : version,
      )
      .join(' || ');
    changed = true;
  }
  if (changed) {
    writeJson(pkgPath, pkg);
    console.log(
      `Pinned @qwen-code/channel-base to ${newVersion} in ${pkg.name}`,
    );
  }
}

console.log(`Successfully bumped versions to v${newVersion}.`);
