#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// TypeScript SDK（npm パッケージ @qwen-code/sdk）のリリース時に、次に公開するバージョン番号を決めるスクリプト。
// .github/workflows/release-sdk.yml から `node packages/sdk-typescript/scripts/get-release-version.js --type=...`
// のように実行され、結果の JSON（releaseTag / releaseVersion / npmTag / previousReleaseTag）を標準出力に出す。
// リリース種別（type）は 3 つ:
//   nightly: 次のパッチ版 + 日付 + コミットハッシュ（例: 0.1.6-nightly.20260101.abc1234）
//   preview: 次のパッチ版の preview.N（例: 0.1.6-preview.0）
//   stable : 最新 preview から -preview 部分を外したもの（例: 0.1.6）
// npm・git タグ・GitHub Release の 3 か所を確認し、既存バージョンと衝突しないようにする。
// 共通処理（引数解析 getArgs など）は scripts/lib/release-helpers.js にある。
// Python SDK 版は packages/sdk-python/scripts/get-release-version.js（PEP 440 対応のため別実装）。
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  getArgs,
  isExpectedMissingGitHubRelease,
  readJson,
  validateVersion,
} from '../../../scripts/lib/release-helpers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// 【補足】npm 上のパッケージ名と、git タグの接頭辞（例: sdk-typescript-v0.1.6）。
const PACKAGE_NAME = '@qwen-code/sdk';
const TAG_PREFIX = 'sdk-typescript-v';

// 【補足】npm の dist-tag（latest / preview / nightly などの「チャネル名 → バージョン」の対応）が
// 指しているバージョンを取得する。失敗したら空文字を返す（初回リリースなどでタグが無い場合を想定）。
function getVersionFromNPM(distTag) {
  const command = `npm view ${PACKAGE_NAME} version --tag=${distTag}`;
  try {
    return execSync(command).toString().trim();
  } catch (error) {
    console.error(
      `Failed to get NPM version for dist-tag "${distTag}": ${error.message}`,
    );
    return '';
  }
}

// 【補足】npm に公開済みの全バージョンを配列で取得する。
function getAllVersionsFromNPM() {
  const command = `npm view ${PACKAGE_NAME} versions --json`;
  try {
    const versionsJson = execSync(command).toString().trim();
    const result = JSON.parse(versionsJson);
    // npm returns a string if there's only one version, array otherwise
    // npm はバージョンが 1 つだけなら文字列、複数なら配列を返すので、配列にそろえる
    return Array.isArray(result) ? result : [result];
  } catch (error) {
    console.error(`Failed to get all NPM versions: ${error.message}`);
    return [];
  }
}

// 【補足】指定バージョンが npm で非推奨（deprecated）にされているかを調べる。
// `npm view ... deprecated` は非推奨メッセージがあればそれを出力し、無ければ空になる。
function isVersionDeprecated(version) {
  const command = `npm view ${PACKAGE_NAME}@${version} deprecated`;
  try {
    const output = execSync(command).toString().trim();
    return output.length > 0;
  } catch (error) {
    console.error(
      `Failed to check deprecation status for ${version}: ${error.message}`,
    );
    return false;
  }
}

// 【補足】セマンティックバージョニング（semver）の簡易比較。a が新しければ正、古ければ負、同じなら 0
// （Java の Comparator.compare と同じ規約）。major → minor → patch → プレリリース部分の順に比べる。
// 注意: プレリリース部分は文字列比較（localeCompare）なので、"preview.10" と "preview.9" のような
// 桁数の違う番号は数値順にならない（"preview.10" の方が小さいと判定される）。
function semverCompare(a, b) {
  const parseVersion = (v) => {
    const [main, prerelease] = v.split('-');
    const [major, minor, patch] = main.split('.').map(Number);
    return { major, minor, patch, prerelease: prerelease || '' };
  };

  const va = parseVersion(a);
  const vb = parseVersion(b);

  if (va.major !== vb.major) return va.major - vb.major;
  if (va.minor !== vb.minor) return va.minor - vb.minor;
  if (va.patch !== vb.patch) return va.patch - vb.patch;

  // Handle prerelease comparison
  // プレリリース部分の比較
  if (!va.prerelease && vb.prerelease) return 1; // stable > prerelease （安定版はプレリリースより新しい）
  if (va.prerelease && !vb.prerelease) return -1; // prerelease < stable （プレリリースは安定版より古い）
  if (va.prerelease && vb.prerelease) {
    return va.prerelease.localeCompare(vb.prerelease);
  }
  return 0;
}

// 【補足】次のバージョン計算の基準（baseline）を決め、ロールバックを検出する。
// ロールバック = dist-tag が、そのチャネルで公開済みの最新版より古いバージョンを指している状態
// （問題のあった版を取り下げるため dist-tag を手動で戻した場合など）。
// 手順:
// 1. dist-tag が指すバージョンを取得（無ければ baseline なし = 初回リリース扱い）。
// 2. 全公開バージョンからチャネルに合うもの（latest なら "-" を含まない安定版、preview なら -preview 付き等）を抽出。
// 3. 新しい順に並べ、非推奨にされていない最も新しいものを探す。
// 4. それが dist-tag の指す版より新しければロールバックとみなし、そちらを基準にする
//    （既に使われた番号を再利用して衝突しないようにするため）。
function detectRollbackAndGetBaseline(npmDistTag) {
  const distTagVersion = getVersionFromNPM(npmDistTag);
  if (!distTagVersion) return { baseline: '', isRollback: false };

  const allVersions = getAllVersionsFromNPM();
  if (allVersions.length === 0)
    return { baseline: distTagVersion, isRollback: false };

  let matchingVersions;
  if (npmDistTag === 'latest') {
    matchingVersions = allVersions.filter((v) => !v.includes('-'));
  } else if (npmDistTag === 'preview') {
    matchingVersions = allVersions.filter((v) => v.includes('-preview'));
  } else if (npmDistTag === 'nightly') {
    matchingVersions = allVersions.filter((v) => v.includes('-nightly'));
  } else {
    return { baseline: distTagVersion, isRollback: false };
  }

  if (matchingVersions.length === 0)
    return { baseline: distTagVersion, isRollback: false };

  matchingVersions.sort((a, b) => -semverCompare(a, b));

  let highestExistingVersion = '';
  for (const version of matchingVersions) {
    if (!isVersionDeprecated(version)) {
      highestExistingVersion = version;
      break;
    } else {
      console.error(`Ignoring deprecated version: ${version}`);
    }
  }

  if (!highestExistingVersion) {
    highestExistingVersion = distTagVersion;
  }

  const isRollback = semverCompare(highestExistingVersion, distTagVersion) > 0;

  return {
    baseline: isRollback ? highestExistingVersion : distTagVersion,
    isRollback,
    distTagVersion,
    highestExistingVersion,
  };
}

// 【補足】指定バージョンが既に「npm」「git タグ」「GitHub Release」のどこかに存在するかを調べる。
// 1 つでも存在すれば true。確認自体に失敗した場合はログを出して「存在しない」とみなす（Python 版より緩い方針）。
function doesVersionExist(version) {
  // Check NPM
  // npm を確認する
  try {
    const command = `npm view ${PACKAGE_NAME}@${version} version 2>/dev/null`;
    const output = execSync(command).toString().trim();
    if (output === version) {
      console.error(`Version ${version} already exists on NPM.`);
      return true;
    }
  } catch (_error) {
    // This is expected if the version doesn't exist.
    // バージョンが存在しなければ失敗するのは想定どおり。
  }

  // Check Git tags
  // git タグを確認する
  try {
    const command = `git tag -l '${TAG_PREFIX}${version}'`;
    const tagOutput = execSync(command).toString().trim();
    if (tagOutput === `${TAG_PREFIX}${version}`) {
      console.error(`Git tag ${TAG_PREFIX}${version} already exists.`);
      return true;
    }
  } catch (error) {
    console.error(`Failed to check git tags for conflicts: ${error.message}`);
  }

  // Check GitHub releases
  // GitHub Release を確認する
  // 【補足】gh CLI で該当タグのリリースを取得する。「見つからない」エラーは正常系なのでログを出さない。
  try {
    const command = `gh release view "${TAG_PREFIX}${version}" --json tagName --jq .tagName`;
    const output = execSync(command).toString().trim();
    if (output === `${TAG_PREFIX}${version}`) {
      console.error(`GitHub release ${TAG_PREFIX}${version} already exists.`);
      return true;
    }
  } catch (error) {
    if (!isExpectedMissingGitHubRelease(error)) {
      console.error(
        `Failed to check GitHub releases for conflicts: ${error.message}`,
      );
    }
  }

  return false;
}

// 【補足】dist-tag ごとの「最新バージョン」と対応する git タグ名（v 付き）を返す。
// 初回リリースで npm に何も無い場合は package.json のバージョン（プレリリース部分を除く）を使う。
function getAndVerifyTags(npmDistTag) {
  const rollbackInfo = detectRollbackAndGetBaseline(npmDistTag);
  const baselineVersion = rollbackInfo.baseline;

  if (!baselineVersion) {
    // First release for this dist-tag, use package.json version as baseline
    // この dist-tag での初回リリースなので、package.json のバージョンを基準にする
    const packageJson = readJson(join(__dirname, '..', 'package.json'));
    return {
      latestVersion: packageJson.version.split('-')[0],
      latestTag: `v${packageJson.version.split('-')[0]}`,
    };
  }

  if (rollbackInfo.isRollback) {
    console.error(
      `Rollback detected! NPM ${npmDistTag} tag is ${rollbackInfo.distTagVersion}, but using ${baselineVersion} as baseline for next version calculation.`,
    );
  }

  return {
    latestVersion: baselineVersion,
    latestTag: `v${baselineVersion}`,
  };
}

// 【補足】最新の安定版タグを返す。リリースノート生成で「前回の安定版からの差分」を出すために使う。失敗時は空文字。
function getLatestStableReleaseTag() {
  try {
    const { latestTag } = getAndVerifyTags('latest');
    return latestTag;
  } catch (error) {
    console.error(
      `Failed to determine latest stable release tag: ${error.message}`,
    );
    return '';
  }
}

// 【補足】次のパッチ版（x.y.(z+1)）を計算する。nightly と preview の基準になる。
function getNextPatchVersion() {
  // Get latest stable version from npm and increment patch
  // npm から最新の安定版を取得し、パッチ番号を 1 つ上げる
  const latestVersion = getVersionFromNPM('latest');
  if (!latestVersion) {
    // Fallback to package.json if npm fails
    // npm から取得できなければ package.json の値で代用する
    const packageJson = readJson(join(__dirname, '..', 'package.json'));
    return packageJson.version.split('-')[0];
  }
  const [major, minor, patch] = latestVersion.split('.').map(Number);
  return `${major}.${minor}.${patch + 1}`;
}

// 【補足】nightly 版のバージョンを作る。日付（YYYYMMDD、UTC）と現在のコミットの短縮ハッシュを付けて一意にする。
function getNightlyVersion() {
  const baseVersion = getNextPatchVersion();
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const gitShortHash = execSync('git rev-parse --short HEAD').toString().trim();
  const releaseVersion = `${baseVersion}-nightly.${date}.${gitShortHash}`;
  return {
    releaseVersion,
    npmTag: 'nightly',
  };
}

// 【補足】安定版のバージョンを決める。手動指定（stable_version_override、X.Y.Z 形式）があればそれを使い、
// なければ最新の preview 版から -preview.N を外したものを「昇格」させる。
function getStableVersion(args) {
  let releaseVersion;
  if (args.stable_version_override) {
    const overrideVersion = args.stable_version_override.replace(/^v/, '');
    validateVersion(overrideVersion, 'X.Y.Z', 'stable_version_override');
    releaseVersion = overrideVersion;
  } else {
    // Try to get from preview, fallback to package.json for first release
    // preview から取得を試み、初回リリースなら package.json の値で代用する
    const { latestVersion: latestPreviewVersion } = getAndVerifyTags('preview');
    releaseVersion = latestPreviewVersion.replace(/-preview.*/, '');
  }

  return {
    releaseVersion,
    npmTag: 'latest',
  };
}

// 【補足】preview 版のバージョンを決める。手動指定（X.Y.Z-preview.N 形式）があればそれを、なければ次のパッチ版の preview.0。
function getPreviewVersion(args) {
  let releaseVersion;
  if (args.preview_version_override) {
    const overrideVersion = args.preview_version_override.replace(/^v/, '');
    validateVersion(
      overrideVersion,
      'X.Y.Z-preview.N',
      'preview_version_override',
    );
    releaseVersion = overrideVersion;
  } else {
    // Get next patch version from npm latest and add preview suffix
    // npm の latest から次のパッチ版を求め、preview の接尾辞を付ける
    const baseVersion = getNextPatchVersion();
    releaseVersion = `${baseVersion}-preview.0`;
  }

  return {
    releaseVersion,
    npmTag: 'preview',
  };
}

// 【補足】このスクリプトの中心関数。リリース種別ごとに候補バージョンを決め、衝突を解消して結果を返す。
// - nightly: 衝突したらエラー（日付 + ハッシュで一意のはずなので、衝突は異常事態）。
// - stable / preview: 衝突しなくなるまで番号を繰り上げる（preview は preview.N の N、stable はパッチ番号）。
// options はテストなどから引数を差し込むためのもので、コマンドライン引数より優先される（スプレッド構文で後勝ち）。
export function getVersion(options = {}) {
  const args = { ...getArgs(), ...options };
  const type = args.type || 'nightly';

  let versionData;
  switch (type) {
    case 'nightly':
      versionData = getNightlyVersion();
      if (doesVersionExist(versionData.releaseVersion)) {
        throw new Error(
          `Version conflict! Nightly version ${versionData.releaseVersion} already exists.`,
        );
      }
      break;
    case 'stable':
      versionData = getStableVersion(args);
      break;
    case 'preview':
      versionData = getPreviewVersion(args);
      break;
    default:
      throw new Error(`Unknown release type: ${type}`);
  }

  // For stable and preview versions, check for existence and increment if needed.
  // stable と preview は既存バージョンの有無を確認し、必要なら番号を上げる。
  if (type === 'stable' || type === 'preview') {
    let releaseVersion = versionData.releaseVersion;
    while (doesVersionExist(releaseVersion)) {
      console.error(`Version ${releaseVersion} exists, incrementing.`);
      if (releaseVersion.includes('-preview.')) {
        const [version, prereleasePart] = releaseVersion.split('-');
        const previewNumber = parseInt(prereleasePart.split('.')[1]);
        releaseVersion = `${version}-preview.${previewNumber + 1}`;
      } else {
        const versionParts = releaseVersion.split('.');
        const major = versionParts[0];
        const minor = versionParts[1];
        const patch = parseInt(versionParts[2]);
        releaseVersion = `${major}.${minor}.${patch + 1}`;
      }
    }
    versionData.releaseVersion = releaseVersion;
  }

  const result = {
    releaseTag: `v${versionData.releaseVersion}`,
    ...versionData,
  };

  result.previousReleaseTag = getLatestStableReleaseTag();

  return result;
}

// 【補足】`node get-release-version.js` として直接実行されたときだけ結果を出力する
// （import された場合は getVersion を export するだけ）。Python の if __name__ == '__main__' に相当する ESM での書き方。
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const version = JSON.stringify(getVersion(getArgs()), null, 2);
  console.log(version);
}
