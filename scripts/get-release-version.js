#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI 本体（@qwen-code/qwen-code）のリリース時に、
// 次に公開するバージョン番号・npm の dist-tag・前回の安定版タグを計算し、
// JSON として標準出力に出す。.github/scripts/run-release-step.sh が
// `node scripts/get-release-version.js --type=...` として呼び出し、結果を
// リリースワークフローの後続ステップ（パッケージのバージョン書き換え、npm publish、
// GitHub Release 作成）に渡す。
// 【補足】リリース種別（--type）:
// - nightly: package.json のバージョン + 日付 + git の短縮ハッシュ（毎晩のビルド）
// - promote-nightly: 現在の nightly のマイナー版を 1 つ上げた新しい nightly
// - preview: 最新 nightly のベースから X.Y.Z-preview.0 を作る（週次のプレビュー）
// - stable: 最新 preview から -preview.N を外した X.Y.Z を作る（正式版）
// - patch: 現行の stable/preview の末尾番号を 1 つ上げる（修正リリース）
// 判断材料として npm レジストリ（npm view）、ローカルの git タグ、GitHub Releases
// （gh コマンド）を参照する。ログは stderr、結果 JSON は stdout に出す使い分けをしている。
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import {
  getArgs,
  isExpectedMissingGitHubRelease,
  readJson,
  validateVersion,
} from './lib/release-helpers.js';
import { PUBLISHED_PACKAGES } from './assert-release-version.mjs';

export { PUBLISHED_PACKAGES };

// 【補足】指定した dist-tag（latest / preview / nightly）が現在指しているバージョンを
// npm レジストリから取得する。パッケージが未公開（E404）なら空文字を返す。
function getVersionFromNPM(distTag) {
  const command = `npm view @qwen-code/qwen-code version --tag=${distTag}`;
  try {
    return execSync(command).toString().trim();
  } catch (error) {
    if (error.message?.includes('E404')) {
      return '';
    }
    throw error;
  }
}

// 【補足】npm に公開済みの全バージョンを配列で取得する（未公開なら空配列）。
function getAllVersionsFromNPM() {
  const command = `npm view @qwen-code/qwen-code versions --json`;
  try {
    const versionsJson = execSync(command).toString().trim();
    return JSON.parse(versionsJson);
  } catch (error) {
    if (error.message?.includes('E404')) {
      return [];
    }
    throw error;
  }
}

// 【補足】そのバージョンが npm 上で deprecate（非推奨化）されているかを返す。
// `npm view ... deprecated` は非推奨メッセージがあれば出力し、なければ空になる。
// 不具合で取り下げたバージョンを、次のバージョン計算の基準にしないために使う。
function isVersionDeprecated(version) {
  const command = `npm view @qwen-code/qwen-code@${version} deprecated`;
  try {
    const output = execSync(command).toString().trim();
    return output.length > 0;
  } catch (error) {
    // This command shouldn't fail for existing versions, but as a safeguard:
    // 既存のバージョンならこのコマンドは失敗しないはずだが、念のための保険:
    console.error(
      `Failed to check deprecation status for ${version}: ${error.message}`,
    );
    return false; // Assume not deprecated on error to avoid breaking the release. （エラー時はリリースを止めないよう、非推奨ではないとみなす）
  }
}

// 【補足】次のバージョンを計算する基準（baseline）を決める中核関数。
// 「ロールバック」とは、不具合などで dist-tag（例: latest）を古いバージョンに
// 付け替えた状態のこと。この場合 dist-tag の値をそのまま基準にすると、既に公開済みの
// 新しいバージョンと番号が衝突するため、公開済みの中で最も高い（非推奨でない）
// バージョンを基準にする。
// 例: 0.5.3 まで公開済みで latest を 0.5.2 に戻した → baseline は 0.5.3、isRollback=true。
// 戻り値: { baseline, isRollback, distTagVersion?, highestExistingVersion? }。
// baseline が空文字なら基準を決められなかったことを意味する。
function detectRollbackAndGetBaseline(npmDistTag) {
  // Get the current dist-tag version
  // 現在 dist-tag が指しているバージョンを取得する
  const distTagVersion = getVersionFromNPM(npmDistTag);

  // Get all published versions
  // 公開済みの全バージョンを取得する
  // 【補足】一覧取得に失敗しても dist-tag の値が取れていれば、それを基準に続行する。
  let allVersions;
  try {
    allVersions = getAllVersionsFromNPM();
  } catch (error) {
    if (distTagVersion) {
      console.error(
        `Could not fetch versions list, proceeding with dist-tag: ${error.message}`,
      );
      return { baseline: distTagVersion, isRollback: false };
    }
    throw error;
  }

  if (!distTagVersion) {
    // Dist-tag is missing — try to derive baseline from published versions
    // dist-tag が存在しない場合は、公開済みバージョンの一覧から基準を導き出す
    // 【補足】下の「dist-tag がある場合」の処理とほぼ同じフィルタ・ソートを行う。
    if (allVersions.length === 0) return { baseline: '', isRollback: false };

    let matchingVersions;
    if (npmDistTag === 'latest') {
      matchingVersions = allVersions.filter(
        (v) => semver.valid(v) && !semver.prerelease(v),
      );
    } else if (npmDistTag === 'preview') {
      matchingVersions = allVersions.filter(
        (v) => semver.valid(v) && v.includes('-preview'),
      );
    } else if (npmDistTag === 'nightly') {
      matchingVersions = allVersions.filter(
        (v) => semver.valid(v) && v.includes('-nightly'),
      );
    } else {
      return { baseline: '', isRollback: false };
    }

    if (matchingVersions.length === 0)
      return { baseline: '', isRollback: false };

    matchingVersions.sort((a, b) => semver.rcompare(a, b));

    let highestExistingVersion = '';
    for (const version of matchingVersions) {
      if (!isVersionDeprecated(version)) {
        highestExistingVersion = version;
        break;
      } else {
        console.error(`Ignoring deprecated version: ${version}`);
      }
    }

    if (!highestExistingVersion) return { baseline: '', isRollback: false };

    return {
      baseline: highestExistingVersion,
      isRollback: false,
      highestExistingVersion,
    };
  }

  if (allVersions.length === 0)
    return { baseline: distTagVersion, isRollback: false };

  // Filter versions by type to match the dist-tag
  // dist-tag の種類に合うバージョンだけに絞り込む
  let matchingVersions;
  if (npmDistTag === 'latest') {
    // Stable versions: no prerelease identifiers
    // 安定版: プレリリース識別子（-preview 等）を持たないもの
    matchingVersions = allVersions.filter(
      (v) => semver.valid(v) && !semver.prerelease(v),
    );
  } else if (npmDistTag === 'preview') {
    // Preview versions: contain -preview
    // プレビュー版: -preview を含むもの
    matchingVersions = allVersions.filter(
      (v) => semver.valid(v) && v.includes('-preview'),
    );
  } else if (npmDistTag === 'nightly') {
    // Nightly versions: contain -nightly
    // ナイトリー版: -nightly を含むもの
    matchingVersions = allVersions.filter(
      (v) => semver.valid(v) && v.includes('-nightly'),
    );
  } else {
    // For other dist-tags, just use the dist-tag version
    // それ以外の dist-tag では、dist-tag のバージョンをそのまま使う
    return { baseline: distTagVersion, isRollback: false };
  }

  if (matchingVersions.length === 0)
    return { baseline: distTagVersion, isRollback: false };

  // Sort by semver to get a list from highest to lowest
  // semver（セマンティックバージョニング）順で高い順に並べる
  // 【補足】文字列ソートだと "0.10.0" < "0.9.0" になってしまうため semver.rcompare を使う。
  matchingVersions.sort((a, b) => semver.rcompare(a, b));

  // Find the highest non-deprecated version
  // 非推奨でない最も高いバージョンを探す
  let highestExistingVersion = '';
  for (const version of matchingVersions) {
    if (!isVersionDeprecated(version)) {
      highestExistingVersion = version;
      break; // Found the one we want （目的のバージョンが見つかった）
    } else {
      console.error(`Ignoring deprecated version: ${version}`);
    }
  }

  // If all matching versions were deprecated, fall back to the dist-tag version
  // 該当バージョンがすべて非推奨なら、dist-tag のバージョンにフォールバックする
  if (!highestExistingVersion) {
    highestExistingVersion = distTagVersion;
  }

  // Check if we're in a rollback scenario
  // ロールバック状態かどうか（dist-tag より高いバージョンが既に公開済みか）を判定する
  const isRollback = semver.gt(highestExistingVersion, distTagVersion);

  return {
    baseline: isRollback ? highestExistingVersion : distTagVersion,
    isRollback,
    distTagVersion,
    highestExistingVersion,
  };
}

// 【補足】候補バージョンが既に「使用済み」かを 3 か所で確認する:
// 1. npm（公開対象の全パッケージ PUBLISHED_PACKAGES のどれかに存在するか）
// 2. ローカルの git タグ v<version>
// 3. GitHub Release v<version>
// どれかに存在すれば true。getVersion() はこれを使って番号の衝突を避ける。
function doesVersionExist(version) {
  // Check NPM across all published packages
  // 公開対象の全パッケージについて npm を確認する
  for (const pkg of PUBLISHED_PACKAGES) {
    try {
      const command = `npm view ${pkg}@${version} version 2>/dev/null`;
      const output = execSync(command).toString().trim();
      if (output === version) {
        console.error(`Version ${version} already exists on NPM (${pkg}).`);
        return true;
      }
    } catch {
      // Missing packages and transient registry failures are best effort here.
      // パッケージ未公開や一時的なレジストリ障害は、ここではベストエフォートで無視する。
    }
  }

  // Check local Git tags.
  // ローカルの git タグを確認する。
  try {
    const command = `git tag -l 'v${version}'`;
    const tagOutput = execSync(command).toString().trim();
    if (tagOutput === `v${version}`) {
      console.error(`Git tag v${version} already exists.`);
      return true;
    }
  } catch (error) {
    console.error(`Failed to check git tags for conflicts: ${error.message}`);
  }

  // Check GitHub releases
  // GitHub Releases を確認する
  // 【補足】「リリースが存在しない」エラーは正常系なのでログを出さない。
  try {
    const command = `gh release view "v${version}" --json tagName --jq .tagName`;
    const output = execSync(command).toString().trim();
    if (output === `v${version}`) {
      console.error(`GitHub release v${version} already exists.`);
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

// 【補足】dist-tag から基準バージョンを求め、{ latestVersion, latestTag } を返す。
// 基準が見つからなければ null。`_gitTagPattern` は現在未使用
// （先頭の `_` は未使用引数であることを示す慣習）。
function getAndVerifyTags(npmDistTag, _gitTagPattern) {
  // Detect rollback scenarios and get the correct baseline
  // ロールバック状態を検出し、正しい基準バージョンを得る
  const rollbackInfo = detectRollbackAndGetBaseline(npmDistTag);
  const baselineVersion = rollbackInfo.baseline;

  if (!baselineVersion) {
    console.error(
      `No baseline version found for dist-tag "${npmDistTag}" — returning null`,
    );
    return null;
  }

  if (rollbackInfo.isRollback) {
    // Rollback scenario: warn about the rollback but don't fail
    // ロールバック状態: 警告は出すが失敗にはしない
    console.error(
      `Rollback detected! NPM ${npmDistTag} tag is ${rollbackInfo.distTagVersion}, but using ${baselineVersion} as baseline for next version calculation (highest existing version).`,
    );
  }

  // Not verifying against git tags or GitHub releases as per user request.
  // 要望により、ここでは git タグや GitHub Releases との照合は行わない。

  return {
    latestVersion: baselineVersion,
    latestTag: `v${baselineVersion}`,
  };
}

// 【補足】ローカルにある安定版タグ（vX.Y.Z 形式）を新しい順に返す。
function listExistingStableTags() {
  const output = execSync(`git tag -l 'v*'`).toString();
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag) && semver.valid(tag))
    .sort(semver.rcompare);
}

// 【補足】リリースノートの比較起点となる「前回の安定版タグ」を求める
// （結果 JSON の previousReleaseTag になる）。npm から導いたタグが git に
// 実在するかを確認し、無ければ実在する最新の安定版タグに切り替える。
// 失敗しても空文字を返すだけで、リリース自体は止めない。
function getLatestStableReleaseTag() {
  try {
    const result = getAndVerifyTags('latest', 'v[0-9].[0-9].[0-9]');
    if (!result) return '';
    const npmDerivedTag = result.latestTag;
    let existingTags;
    try {
      existingTags = listExistingStableTags();
    } catch (gitError) {
      // Without a tag listing we cannot verify; keep the npm-derived tag as
      // before rather than dropping the release-notes anchor entirely.
      // タグ一覧が取れないと検証できない。リリースノートの起点を完全に失うよりは、
      // 従来どおり npm から導いたタグを使う。
      console.error(
        `Could not list git tags to verify ${npmDerivedTag} (${gitError.message}); using the npm-derived tag as-is.`,
      );
      return npmDerivedTag;
    }
    if (existingTags.includes(npmDerivedTag)) return npmDerivedTag;
    // A half-shipped release can leave the npm baseline ahead of any git tag
    // (npm publish succeeded, tag creation failed). Anchoring the release
    // notes at a tag that does not exist makes GitHub fall back to the entire
    // branch history, so anchor at the latest stable tag that does exist.
    // リリースが中途半端に終わると（npm publish は成功、タグ作成は失敗）、npm 上の基準が
    // どの git タグよりも先に進んだ状態になりうる。存在しないタグを起点にすると、GitHub は
    // ブランチの全履歴をリリースノートに含めてしまうため、実在する最新の安定版タグを起点にする。
    const fallbackTag = existingTags[0] ?? '';
    console.error(
      `npm-derived previous tag ${npmDerivedTag} does not exist in git; falling back to ${fallbackTag || '<none>'}.`,
    );
    return fallbackTag;
  } catch (error) {
    console.error(
      `Failed to determine latest stable release tag: ${error.message}`,
    );
    return '';
  }
}

// 【補足】promote-nightly: 現在の nightly のマイナー番号を 1 上げた nightly を作る。
// 例: 0.5.0-nightly.20260101.abc → 0.6.0-nightly.<今日の日付>.<HEAD の短縮ハッシュ>。
// 安定版を切った後、開発ラインを次のマイナーへ進めるために使う【推測】。
function promoteNightlyVersion() {
  const result = getAndVerifyTags('nightly', 'v*-nightly*');
  if (!result) {
    throw new Error(
      'Unable to determine baseline version for nightly (required for promote-nightly)',
    );
  }
  const baseVersion = result.latestVersion.split('-')[0];
  const versionParts = baseVersion.split('.');
  const major = versionParts[0];
  const minor = versionParts[1] ? parseInt(versionParts[1]) : 0;
  const nextMinor = minor + 1;
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const gitShortHash = execSync('git rev-parse --short HEAD').toString().trim();
  return {
    releaseVersion: `${major}.${nextMinor}.0-nightly.${date}.${gitShortHash}`,
    npmTag: 'nightly',
  };
}

// 【補足】nightly: package.json の X.Y.Z に日付とコミットハッシュを付ける。
// 例: 0.6.0-nightly.20261203.1a2b3c4
function getNightlyVersion() {
  const packageJson = readJson('package.json');
  const baseVersion = packageJson.version.split('-')[0];
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const gitShortHash = execSync('git rev-parse --short HEAD').toString().trim();
  const releaseVersion = `${baseVersion}-nightly.${date}.${gitShortHash}`;
  return {
    releaseVersion,
    npmTag: 'nightly',
  };
}

// A channel base at or below the published stable would repeat a shipped
// version or move the `latest` tag backwards, so target the next patch after
// `latest` instead. Returns the base unchanged when no bump is needed.
// Read through the rollback-aware lookup so a rolled-back dist-tag can never
// become the base.
//
// 日本語
// チャネルの基準バージョンが公開済みの安定版以下だと、既に出したバージョンを
// 繰り返すか、`latest` タグを後退させることになる。そこで代わりに `latest` の
// 次のパッチ版を目標にする。上げる必要がなければ基準をそのまま返す。
// ロールバックを考慮した検索（getAndVerifyTags）経由で latest を読むので、
// ロールバックされた dist-tag が基準になることはない。
// 【補足】引数: baseVersion=候補の X.Y.Z、label/target=ログ用の文言、
// refBase=チェックアウトしたリリース ref の package.json のバージョン（省略可）。
// 例: latest=0.5.3、候補=0.5.3 → 0.5.4 を返す。候補=0.6.0 → そのまま 0.6.0。
// refBase との比較で、古い／別系列のブランチから誤って安定版を出す事故を例外で防ぐ。
function bumpPastPublishedLatest(baseVersion, label, target, refBase) {
  const latestStable =
    getAndVerifyTags('latest', 'v[0-9].[0-9].[0-9]')?.latestVersion ?? '';
  // A ref behind the published stable would publish its own content
  // under a version it never contained, whether the preview base is ahead of
  // latest (a release/0.25 dispatch mid-cycle) or behind it. Check before the
  // no-bump early return so both states are caught.
  // ref が公開済み安定版より古いと、そのブランチの内容を、実際には含んでいない
  // バージョン番号で公開してしまう。preview の基準が latest より先にある場合
  // （サイクル途中での release/0.25 からのディスパッチ）も後ろにある場合もあるので、
  // 「上げ不要」の早期 return より前で確認して両方を捕まえる。
  if (
    refBase &&
    semver.valid(latestStable) &&
    semver.lt(refBase, latestStable)
  ) {
    throw new Error(
      `Published latest ${latestStable} is ahead of the checked-out package.json version ${refBase}. Refusing a stale or cross-line stable release.`,
    );
  }
  // When the preview base already leads `latest`, no bump is computed below,
  // so the bumped-version check cannot fire. Only a base on another release
  // line is refused here: a patch ahead on the ref's own line is the ordinary
  // next release.
  // preview の基準が既に `latest` より先にある場合は下で上げ幅を計算しないため、
  // 上げた後のバージョンに対するチェックが働かない。ここでは別のリリース系列にある
  // 基準だけを拒否する。ref と同じ系列で 1 パッチ先なのは通常の次リリースなので許可する。
  // 【補足】semver.diff は 2 バージョンの差が 'major' / 'minor' / 'patch' 等のどれかを返す。
  if (
    refBase &&
    semver.valid(baseVersion) &&
    semver.lt(refBase, baseVersion) &&
    semver.diff(refBase, baseVersion) !== 'patch'
  ) {
    throw new Error(
      `Derived base ${baseVersion} is on a different release line than the checked-out package.json version ${refBase}. Refusing a cross-line stable release.`,
    );
  }
  if (
    !semver.valid(latestStable) ||
    !semver.valid(baseVersion) ||
    semver.lt(latestStable, baseVersion)
  ) {
    return baseVersion;
  }
  const bumped = semver.inc(latestStable, 'patch');
  if (refBase && semver.lt(bumped, refBase)) {
    throw new Error(
      `Bumping to ${bumped} would publish the checked-out ${refBase} content on an older release line. Refusing a cross-line stable release.`,
    );
  }
  console.error(
    `${label} ${baseVersion} is at or below published latest ${latestStable}; bumping ${target} ${bumped}.`,
  );
  return bumped;
}

// 【補足】stable: 次の正式版のバージョンを決める。優先順位は
// 1. --stable_version_override で明示指定された値
// 2. 現在の preview の X.Y.Z 部分（-preview.N を除去）
// 3. どちらも無ければ package.json の X.Y.Z
// 2 と 3 は bumpPastPublishedLatest() で公開済み latest 以下にならないよう補正する。
function getStableVersion(args) {
  const tagResult = getAndVerifyTags('preview', 'v*-preview*');
  let releaseVersion;
  if (args.stable_version_override) {
    const overrideVersion = args.stable_version_override.replace(/^v/, '');
    validateVersion(overrideVersion, 'X.Y.Z', 'stable_version_override');
    releaseVersion = overrideVersion;
  } else if (tagResult) {
    releaseVersion = tagResult.latestVersion.replace(/-preview.*/, '');
    validateVersion(releaseVersion, 'X.Y.Z', 'derived from preview dist-tag');
    const refBase = readJson('package.json').version.split('-')[0];
    releaseVersion = bumpPastPublishedLatest(
      releaseVersion,
      'Preview baseline',
      'the stable base to at least',
      refBase,
    );
  } else {
    const packageJson = readJson('package.json');
    releaseVersion = packageJson.version.split('-')[0];
    validateVersion(releaseVersion, 'X.Y.Z', 'package.json version');
    releaseVersion = bumpPastPublishedLatest(
      releaseVersion,
      'Package version',
      'the stable base to at least',
      releaseVersion,
    );
  }

  return {
    releaseVersion,
    npmTag: 'latest',
  };
}

// 【補足】preview: 次のプレビュー版のバージョンを決める。優先順位は
// 1. --preview_version_override、2. 現在の nightly のベース + -preview.0、
// 3. package.json のベース + -preview.0。
function getPreviewVersion(args) {
  const tagResult = getAndVerifyTags('nightly', 'v*-nightly*');
  let releaseVersion;
  if (args.preview_version_override) {
    const overrideVersion = args.preview_version_override.replace(/^v/, '');
    validateVersion(
      overrideVersion,
      'X.Y.Z-preview.N',
      'preview_version_override',
    );
    releaseVersion = overrideVersion;
  } else if (tagResult) {
    let baseVersion = tagResult.latestVersion.replace(/-nightly.*/, '');
    // When the nightly base is already published as stable, the preview must
    // target the next patch — otherwise the scheduled Tuesday release derives
    // a version whose channel packages already exist on npm (E403).
    // nightly のベースが既に安定版として公開済みなら、preview は次のパッチ版を
    // 目標にしなければならない。そうしないと、火曜日の定期リリースが導くバージョンの
    // チャネル用パッケージが既に npm に存在し、公開が E403 で失敗する。
    baseVersion = bumpPastPublishedLatest(
      baseVersion,
      'Nightly base',
      'preview base to',
    );
    releaseVersion = baseVersion + '-preview.0';
    validateVersion(
      releaseVersion,
      'X.Y.Z-preview.N',
      'derived from nightly dist-tag',
    );
  } else {
    const packageJson = readJson('package.json');
    const baseVersion = packageJson.version.split('-')[0];
    releaseVersion = baseVersion + '-preview.0';
    validateVersion(baseVersion, 'X.Y.Z', 'package.json version');
  }

  return {
    releaseVersion,
    npmTag: 'preview',
  };
}

// 【補足】patch: 既存の stable または preview を元に修正リリースのバージョンを作る。
// --patch-from=stable なら Z を +1、--patch-from=preview なら preview 番号 N を +1。
function getPatchVersion(patchFrom) {
  if (!patchFrom || (patchFrom !== 'stable' && patchFrom !== 'preview')) {
    throw new Error(
      'Patch type must be specified with --patch-from=stable or --patch-from=preview',
    );
  }
  const distTag = patchFrom === 'stable' ? 'latest' : 'preview';
  const pattern = distTag === 'latest' ? 'v[0-9].[0-9].[0-9]' : 'v*-preview*';
  const tagResult = getAndVerifyTags(distTag, pattern);
  if (!tagResult) {
    throw new Error(
      `Unable to determine baseline version for ${distTag} (required for patch)`,
    );
  }
  const { latestVersion } = tagResult;

  if (patchFrom === 'stable') {
    // For stable versions, increment the patch number: 0.5.4 -> 0.5.5
    // 安定版の場合はパッチ番号を 1 上げる: 0.5.4 -> 0.5.5
    const versionParts = latestVersion.split('.');
    const major = versionParts[0];
    const minor = versionParts[1];
    const patch = versionParts[2] ? parseInt(versionParts[2]) : 0;
    const releaseVersion = `${major}.${minor}.${patch + 1}`;
    return {
      releaseVersion,
      npmTag: distTag,
    };
  } else {
    // For preview versions, increment the preview number: 0.6.0-preview.2 -> 0.6.0-preview.3
    // プレビュー版の場合はプレビュー番号を 1 上げる: 0.6.0-preview.2 -> 0.6.0-preview.3
    // 【補足】`const [a, b] = ...` は配列の分割代入（destructuring）。
    const [version, prereleasePart] = latestVersion.split('-');
    if (!prereleasePart || !prereleasePart.startsWith('preview.')) {
      throw new Error(
        `Invalid preview version format: ${latestVersion}. Expected format like "0.6.0-preview.2"`,
      );
    }

    const previewNumber = parseInt(prereleasePart.split('.')[1]);
    if (isNaN(previewNumber)) {
      throw new Error(`Could not parse preview number from: ${prereleasePart}`);
    }

    const releaseVersion = `${version}-preview.${previewNumber + 1}`;
    return {
      releaseVersion,
      npmTag: distTag,
    };
  }
}

// 【補足】公開エントリ。CLI 引数（getArgs）と options（テストからの指定）をマージし、
// 種別ごとのバージョン計算 → 衝突回避 → 前回安定版タグの付与を行って結果を返す。
// 戻り値の例:
//   { releaseTag: 'v0.6.0', releaseVersion: '0.6.0', npmTag: 'latest',
//     previousReleaseTag: 'v0.5.4' }
// 【補足】`{ ...a, ...b }` はスプレッド構文によるオブジェクトのマージで、後勝ち
// （options の値が CLI 引数より優先される）。
export function getVersion(options = {}) {
  const args = { ...getArgs(), ...options };
  const type = args.type || 'nightly';

  let versionData;
  switch (type) {
    case 'nightly':
      versionData = getNightlyVersion();
      // Nightly versions include a git hash, so conflicts are highly unlikely
      // and indicate a problem. We'll still validate but not auto-increment.
      // nightly はコミットハッシュを含むので衝突はまず起きず、起きたら異常事態である。
      // 検証は行うが、自動で番号を上げることはしない（例外で止める）。
      if (doesVersionExist(versionData.releaseVersion)) {
        throw new Error(
          `Version conflict! Nightly version ${versionData.releaseVersion} already exists.`,
        );
      }
      break;
    case 'promote-nightly':
      versionData = promoteNightlyVersion();
      break;
    case 'stable':
      versionData = getStableVersion(args);
      break;
    case 'preview':
      versionData = getPreviewVersion(args);
      break;
    case 'patch':
      versionData = getPatchVersion(args['patch-from']);
      break;
    default:
      throw new Error(`Unknown release type: ${type}`);
  }

  // For patchable versions, check for existence and increment if needed.
  // 番号を上げられる種別（stable/preview/patch）では、既存か確認し、必要なら番号を上げる。
  // 【補足】使用済みでない番号が見つかるまで繰り返す。
  if (type === 'stable' || type === 'preview' || type === 'patch') {
    let releaseVersion = versionData.releaseVersion;
    while (doesVersionExist(releaseVersion)) {
      console.error(`Version ${releaseVersion} exists, incrementing.`);
      if (releaseVersion.includes('-preview.')) {
        // Increment preview number: 0.6.0-preview.2 -> 0.6.0-preview.3
        // プレビュー番号を上げる: 0.6.0-preview.2 -> 0.6.0-preview.3
        const [version, prereleasePart] = releaseVersion.split('-');
        const previewNumber = parseInt(prereleasePart.split('.')[1]);
        releaseVersion = `${version}-preview.${previewNumber + 1}`;
      } else {
        // Increment patch number: 0.5.4 -> 0.5.5
        // パッチ番号を上げる: 0.5.4 -> 0.5.5
        const versionParts = releaseVersion.split('.');
        const major = versionParts[0];
        const minor = versionParts[1];
        const patch = parseInt(versionParts[2]);
        releaseVersion = `${major}.${minor}.${patch + 1}`;
      }
    }
    versionData.releaseVersion = releaseVersion;
  }

  // All checks are done, construct the final result.
  // すべての確認が済んだので、最終結果を組み立てる。
  const result = {
    releaseTag: `v${versionData.releaseVersion}`,
    ...versionData,
  };

  result.previousReleaseTag = getLatestStableReleaseTag();

  return result;
}

/**
 * CLI dispatch, exported for tests: prints the version JSON and returns the
 * exit code.
 *
 * The push-time guard is deliberately *not* reachable from here. This file is
 * supplied by the operator-selected release ref, while the guard must run from
 * the workflow-pinned SHA — `release.yml` invokes
 * `.release-workflow/scripts/assert-release-version.mjs` directly, and
 * `scripts/tests/release-workflow.test.js` forbids the
 * `node scripts/get-release-version.js --assert-unreleased=` spelling. Adding a
 * dispatch back here would let a ref that has already shipped supply its own
 * relaxed guard and force-push over a published version.
 *
 * 日本語
 * CLI としての入口。テスト用に export している。バージョン情報の JSON を出力し、
 * 終了コードを返す。
 *
 * push 時のガード（未リリースであることの確認）は、意図的にここからは呼べないように
 * している。このファイルはオペレーターが選んだリリース ref から供給されるが、ガードは
 * ワークフローが固定した SHA のものを実行しなければならない。`release.yml` は
 * `.release-workflow/scripts/assert-release-version.mjs` を直接呼び出し、
 * `scripts/tests/release-workflow.test.js` は
 * `node scripts/get-release-version.js --assert-unreleased=` という呼び方を禁止している。
 * ここにディスパッチを戻すと、既にリリース済みの ref が自分用に緩めたガードを持ち込み、
 * 公開済みバージョンを force-push で上書きできてしまう。
 */
export function runCli(args) {
  console.log(JSON.stringify(getVersion(args), null, 2));
  return 0;
}

// 【補足】直接実行されたとき（import されたときではない）だけ CLI を動かす。
// Java の main メソッドに相当する ESM での定番イディオム。
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const exitCode = runCli(getArgs());
  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}
