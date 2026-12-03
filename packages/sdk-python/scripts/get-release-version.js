#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getArgs,
  isExpectedMissingGitHubRelease,
  validateVersion,
} from '../../../scripts/lib/release-helpers.js';

// 【補足】このファイルの役割:
// Python SDK（PyPI パッケージ qwen-code-sdk）のリリース時に、次に公開するバージョン番号を決めるスクリプト。
// .github/workflows/release-sdk-python.yml から
//   node packages/sdk-python/scripts/get-release-version.js --type=nightly|preview|stable ...
// のように実行され、結果の JSON（releaseTag / packageVersion / publishChannel など）を標準出力に出す。
// ポイント: GitHub 上のタグ名は npm 風（例: 0.2.0-preview.1）だが、PyPI のバージョンは
// PEP 440 形式（例: 0.2.0rc1、0.2.0.dev20260101120000）なので、両方を対応付けて管理する。
// PyPI・git タグ・GitHub Release の 3 か所を確認し、既存バージョンとの衝突を避ける。

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// 【補足】PyPI 上のパッケージ名と、git タグの接頭辞（例: sdk-python-v0.2.0）。
// 外部コマンド（gh / PyPI 通信）とローカル git コマンドにはそれぞれタイムアウトを設け、CI が固まるのを防ぐ。
const PACKAGE_NAME = 'qwen-code-sdk';
const TAG_PREFIX = 'sdk-python-v';
const NETWORK_COMMAND_TIMEOUT_MS = 30_000;
const LOCAL_COMMAND_TIMEOUT_MS = 10_000;

// 【補足】packages/sdk-python/pyproject.toml の `version = "x.y.z"` 行を正規表現で読み取る。
// TOML パーサーを使わず、行頭一致（m フラグ）で最初の version 行を拾う簡易実装。
function readPyprojectVersion() {
  const pyprojectPath = join(__dirname, '..', 'pyproject.toml');
  const content = readFileSync(pyprojectPath, 'utf8');
  const match = content.match(/^version = "([^"]+)"$/m);
  if (!match) {
    throw new Error(`Could not find version in ${pyprojectPath}`);
  }
  return match[1];
}

// 【補足】PEP 440 形式のバージョン文字列を分解する。対応する形式は 3 種類のみ:
//   1.2.3        → stage 'stable'（安定版）
//   1.2.3rc4     → stage 'preview'（リリース候補、stageNumber=4）
//   1.2.3.dev20260101120000 → stage 'nightly'（開発版、stageNumber=タイムスタンプ）
// それ以外（1.2.3a1 など）は null を返し、呼び出し側で無視または例外にする。
function parseVersion(version) {
  let match = version.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (match) {
    return {
      major: Number(match[1]),
      minor: Number(match[2]),
      patch: Number(match[3]),
      stage: 'stable',
      stageNumber: 0,
      raw: version,
    };
  }

  match = version.match(/^(\d+)\.(\d+)\.(\d+)rc(\d+)$/);
  if (match) {
    return {
      major: Number(match[1]),
      minor: Number(match[2]),
      patch: Number(match[3]),
      stage: 'preview',
      stageNumber: Number(match[4]),
      raw: version,
    };
  }

  match = version.match(/^(\d+)\.(\d+)\.(\d+)\.dev(\d+)$/);
  if (match) {
    return {
      major: Number(match[1]),
      minor: Number(match[2]),
      patch: Number(match[3]),
      stage: 'nightly',
      stageNumber: Number(match[4]),
      raw: version,
    };
  }

  return null;
}

// 【補足】2 つのバージョンを比較し、a が新しければ正、古ければ負、同じなら 0 を返す
// （Java の Comparator.compare と同じ規約）。major → minor → patch → stage → stageNumber の順に比べ、
// 同じ x.y.z なら nightly < preview < stable の順に新しいとみなす（PEP 440 の順序と一致）。
function compareVersions(a, b) {
  const parsedA = parseVersion(a);
  const parsedB = parseVersion(b);
  if (!parsedA || !parsedB) {
    throw new Error(`Cannot compare unsupported versions: ${a}, ${b}`);
  }

  if (parsedA.major !== parsedB.major) {
    return parsedA.major - parsedB.major;
  }
  if (parsedA.minor !== parsedB.minor) {
    return parsedA.minor - parsedB.minor;
  }
  if (parsedA.patch !== parsedB.patch) {
    return parsedA.patch - parsedB.patch;
  }

  const stageOrder = {
    nightly: 0,
    preview: 1,
    stable: 2,
  };

  if (stageOrder[parsedA.stage] !== stageOrder[parsedB.stage]) {
    return stageOrder[parsedA.stage] - stageOrder[parsedB.stage];
  }

  return parsedA.stageNumber - parsedB.stageNumber;
}

function sortDescending(versions) {
  return [...versions].sort((a, b) => compareVersions(b, a));
}

// 【補足】rc や dev の部分を落として x.y.z（基準バージョン）だけを取り出す。例: 1.2.3rc4 → 1.2.3
function toBaseVersion(version) {
  const parsed = parseVersion(version);
  if (!parsed) {
    throw new Error(`Unsupported version format: ${version}`);
  }
  return `${parsed.major}.${parsed.minor}.${parsed.patch}`;
}

// 【補足】PyPI の JSON API（https://pypi.org/pypi/<name>/json）から公開済みバージョン一覧を取得する。
// 404 は「まだ一度も公開していない」ことを意味するので空配列を返す。
// 戻り値の versions は計算用（取り下げ済みを除く）、allVersions は衝突検出用（取り下げ済みも含む）。
async function getAllVersionsFromPyPI() {
  const response = await fetch(`https://pypi.org/pypi/${PACKAGE_NAME}/json`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(NETWORK_COMMAND_TIMEOUT_MS),
  });

  if (response.status === 404) {
    return { versions: [], allVersions: [] };
  }

  if (!response.ok) {
    throw new Error(
      `Failed to fetch PyPI metadata: ${response.status} ${response.statusText}`,
    );
  }

  const payload = await response.json();
  const releases = payload.releases ?? {};
  const allVersions = Object.keys(releases).filter(
    (version) => parseVersion(version) !== null,
  );
  // Yanked versions still occupy PyPI slots (re-upload fails), so allVersions
  // includes them for conflict detection. The filtered list excludes yanked
  // versions so base-version computation uses only live releases.
  // 取り下げられたバージョンも PyPI では再アップロードできないため、競合を検出する
  // allVersions には含める。基準バージョンの計算に使う一覧からは除き、公開中のリリースだけ
  // を対象とする。
  const versions = allVersions.filter((version) => {
    const files = releases[version];
    if (Array.isArray(files) && files.length > 0) {
      return !files.every((file) => file.yanked === true);
    }
    return true;
  });
  return { versions, allVersions };
}

function getCurrentPackageBaseVersion() {
  return toBaseVersion(readPyprojectVersion());
}

function getLatestStableVersion(versions) {
  const stableVersions = versions.filter(
    (version) => parseVersion(version)?.stage === 'stable',
  );

  if (stableVersions.length === 0) {
    return '';
  }

  return sortDescending(stableVersions)[0];
}

function getLatestPreviewBaseVersion(versions) {
  const previewVersions = versions.filter(
    (version) => parseVersion(version)?.stage === 'preview',
  );

  if (previewVersions.length === 0) {
    return '';
  }

  return toBaseVersion(sortDescending(previewVersions)[0]);
}

function getLatestNightlyBaseVersion(versions) {
  const nightlyVersions = versions.filter(
    (version) => parseVersion(version)?.stage === 'nightly',
  );

  if (nightlyVersions.length === 0) {
    return '';
  }

  return toBaseVersion(sortDescending(nightlyVersions)[0]);
}

function incrementPatchVersion(version) {
  const parsed = parseVersion(version);
  if (!parsed) {
    throw new Error(`Unsupported baseline version: ${version}`);
  }
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
}

// 【補足】次のリリースに使う基準バージョン（x.y.z）を決める。
// 1. 安定版の基準 = 「PyPI 上の最新安定版」と「pyproject.toml の値」のうち新しい方。
// 2. preview / nightly がその基準以上の x.y.z で既に出ていれば、それを引き継ぐ
//    （例: 0.2.0rc1 が出ているなら次の nightly/preview も 0.2.0 系にする）。
// 3. 安定版が一度も出ていない初回は pyproject.toml の値をそのまま使う。
// 4. それ以外は安定版の基準の patch を +1 する（例: 0.1.5 → 0.1.6）。
function getNextBaseVersion(versions) {
  const stableVersions = versions.filter(
    (version) => parseVersion(version)?.stage === 'stable',
  );
  const stableBaseline = sortDescending([
    ...stableVersions,
    getCurrentPackageBaseVersion(),
  ])[0];
  const latestPrereleaseBase = sortDescending(
    [
      getLatestPreviewBaseVersion(versions),
      getLatestNightlyBaseVersion(versions),
    ].filter(Boolean),
  )[0];

  if (
    latestPrereleaseBase &&
    compareVersions(latestPrereleaseBase, stableBaseline) >= 0
  ) {
    return latestPrereleaseBase;
  }

  // On first release (no stable versions on PyPI), use the pyproject.toml
  // version directly instead of incrementing it.
  // PyPI に安定版がまだない初回リリースでは、pyproject.toml のバージョンを繰り上げず、
  // そのまま使う。
  if (stableVersions.length === 0) {
    return stableBaseline;
  }

  return incrementPatchVersion(stableBaseline);
}

// 【補足】nightly 版の番号に使う UTC タイムスタンプ（YYYYMMDDHHMMSS の 14 桁）を作る。
function getUtcTimestamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return [
    now.getUTCFullYear(),
    pad(now.getUTCMonth() + 1),
    pad(now.getUTCDate()),
    pad(now.getUTCHours()),
    pad(now.getUTCMinutes()),
    pad(now.getUTCSeconds()),
  ].join('');
}

function getGitShortHash() {
  try {
    return execSync('git rev-parse --short HEAD', {
      timeout: LOCAL_COMMAND_TIMEOUT_MS,
    })
      .toString()
      .trim();
  } catch (error) {
    if (isTimeoutError(error)) {
      throw new Error(
        `git rev-parse timed out after ${LOCAL_COMMAND_TIMEOUT_MS / 1000}s — local git may be unresponsive`,
      );
    }
    throw error;
  }
}

function isTimeoutError(error) {
  // Node.js execSync timeout: `code` is 'ETIMEDOUT' on POSIX; on some
  // versions/platforms `killed` is true with signal 'SIGTERM' or null.
  // Match the pattern used in packages/core/src/utils/pdf.ts.
  // Node.js の execSync がタイムアウトした場合、POSIX では code が 'ETIMEDOUT' となる。
  // 一部のバージョンやプラットフォームでは killed が true で、signal が 'SIGTERM' または
  // null となる。packages/core/src/utils/pdf.ts と同じ判定を使う。
  return (
    error.code === 'ETIMEDOUT' ||
    (error.killed === true &&
      (error.signal === 'SIGTERM' ||
        error.signal === undefined ||
        error.signal === null))
  );
}

// 【補足】指定バージョンが既に「PyPI」「git タグ」「GitHub Release」のどこに存在するかを調べる。
// - PyPI は事前に取得した allVersions で判定（取り下げ済みも衝突扱い）。
// - git タグは `git tag -l` でローカルの取得済みタグを確認する。
// - GitHub Release は `gh release view` で確認し、「存在しない」エラーだけは正常系として扱う。
// どれかの確認自体が失敗した場合は、誤って重複公開しないよう例外で止める。
async function getReleaseState(
  { packageVersion, releaseVersion },
  allVersions,
) {
  const state = {
    packageVersionExistsOnPyPI: allVersions.includes(packageVersion),
    gitTagExists: false,
    githubReleaseExists: false,
  };
  const fullTag = `${TAG_PREFIX}${releaseVersion}`;
  try {
    const tagOutput = execSync(`git tag -l '${fullTag}'`, {
      timeout: LOCAL_COMMAND_TIMEOUT_MS,
    })
      .toString()
      .trim();
    if (tagOutput === fullTag) {
      state.gitTagExists = true;
    }
  } catch (error) {
    if (isTimeoutError(error)) {
      throw new Error(
        `git tag -l timed out after ${LOCAL_COMMAND_TIMEOUT_MS / 1000}s — local git may be unresponsive`,
      );
    }
    throw new Error(`Failed to check git tags for conflicts: ${error.message}`);
  }

  try {
    const output = execSync(
      `gh release view "${fullTag}" --json tagName --jq .tagName`,
      { timeout: NETWORK_COMMAND_TIMEOUT_MS },
    )
      .toString()
      .trim();
    if (output === fullTag) {
      state.githubReleaseExists = true;
    }
  } catch (error) {
    // Timeout check must precede isExpectedMissingGitHubRelease — a timed-out
    // process may emit partial stderr matching "release not found".
    // タイムアウトしたプロセスの不完全な標準エラー出力が "release not found" に一致すること
    // がある。isExpectedMissingGitHubRelease を呼ぶ前にタイムアウトを確認する。
    if (isTimeoutError(error)) {
      throw new Error(
        `gh release view timed out after ${NETWORK_COMMAND_TIMEOUT_MS / 1000}s checking "${fullTag}" — GitHub API may be unavailable`,
      );
    }
    if (!isExpectedMissingGitHubRelease(error)) {
      throw new Error(
        `Failed to check GitHub releases for conflicts: ${error.message}`,
      );
    }
  }

  return state;
}

// 【補足】nightly 版のバージョンを作る。同じ値を 2 つの表記で返す:
//   releaseVersion（タグ用）: 0.2.0-nightly.20260101120000.abc1234
//   packageVersion（PyPI 用）: 0.2.0.dev20260101120000
function getNightlyVersion(versions) {
  const baseVersion = getNextBaseVersion(versions);
  const timestamp = getUtcTimestamp();
  const gitShortHash = getGitShortHash();

  return {
    releaseVersion: `${baseVersion}-nightly.${timestamp}.${gitShortHash}`,
    packageVersion: `${baseVersion}.dev${timestamp}`,
    publishChannel: 'nightly',
  };
}

// 【補足】preview 版のバージョンを作る。手動指定（preview_version_override、例: 0.2.0-preview.3）が
// あればそれを PyPI 形式（0.2.0rc3）に変換して使い、なければ次の基準バージョンの preview.0 / rc0 にする。
// 既に存在する場合は getVersion() のループで bumpVersion() により番号を繰り上げる。
function getPreviewVersion(args, versions) {
  if (args.preview_version_override) {
    const overrideVersion = args.preview_version_override.replace(/^v/, '');
    validateVersion(
      overrideVersion,
      'X.Y.Z-preview.N',
      'preview_version_override',
    );
    const match = overrideVersion.match(/^(\d+\.\d+\.\d+)-preview\.(\d+)$/);
    if (!match) {
      throw new Error(`Invalid preview override: ${overrideVersion}`);
    }
    return {
      releaseVersion: overrideVersion,
      packageVersion: `${match[1]}rc${match[2]}`,
      publishChannel: 'preview',
    };
  }

  const baseVersion = getNextBaseVersion(versions);
  return {
    releaseVersion: `${baseVersion}-preview.0`,
    packageVersion: `${baseVersion}rc0`,
    publishChannel: 'preview',
  };
}

// 【補足】安定版のバージョンを決める。
// 1. 手動指定（stable_version_override）があれば、最新安定版より古くないことを確認して使う。
// 2. なければ最新の preview / nightly の基準バージョンを「昇格」させる（preview が無く nightly 由来なら警告）。
//    それが最新安定版より古ければ例外にして手動指定を求める。
// 3. プレリリースが 1 つも無ければ pyproject.toml の値を使う。
// source はどこから決めたかの記録で、衝突時のエラーメッセージの出し分けに使う。
function getStableVersion(args, versions) {
  if (args.stable_version_override) {
    const overrideVersion = args.stable_version_override.replace(/^v/, '');
    validateVersion(overrideVersion, 'X.Y.Z', 'stable_version_override');
    const latestStable = getLatestStableVersion(versions);
    if (latestStable && compareVersions(overrideVersion, latestStable) < 0) {
      throw new Error(
        `stable_version_override ${overrideVersion} is older than latest stable ${latestStable}. ` +
          `Publishing an older stable version is unusual — provide a newer version or contact a maintainer.`,
      );
    }
    return {
      releaseVersion: overrideVersion,
      packageVersion: overrideVersion,
      publishChannel: 'latest',
    };
  }

  const latestPrerelease = [
    { baseVersion: getLatestPreviewBaseVersion(versions), source: 'preview' },
    { baseVersion: getLatestNightlyBaseVersion(versions), source: 'nightly' },
  ]
    .filter(({ baseVersion }) => Boolean(baseVersion))
    .sort((a, b) => compareVersions(b.baseVersion, a.baseVersion))[0];
  const latestStable = getLatestStableVersion(versions);

  if (latestPrerelease) {
    if (latestPrerelease.source !== 'preview') {
      console.error(
        `::warning::Stable release ${latestPrerelease.baseVersion} derived from ${latestPrerelease.source} (no preview release found with this base version).`,
      );
    }
    if (
      latestStable &&
      compareVersions(latestPrerelease.baseVersion, latestStable) < 0
    ) {
      throw new Error(
        `Latest ${latestPrerelease.source} base ${latestPrerelease.baseVersion} is not newer than latest stable ${latestStable}. Provide stable_version_override to continue.`,
      );
    }
    return {
      releaseVersion: latestPrerelease.baseVersion,
      packageVersion: latestPrerelease.baseVersion,
      publishChannel: 'latest',
      source: latestPrerelease.source,
    };
  }

  const releaseVersion = getCurrentPackageBaseVersion();
  return {
    releaseVersion,
    packageVersion: releaseVersion,
    publishChannel: 'latest',
    source: 'current',
  };
}

// 【補足】衝突箇所をエラーメッセージ用に "PyPI, git tags" のような文字列にまとめる。
function getConflictSources(releaseState) {
  const sources = [];
  if (releaseState.packageVersionExistsOnPyPI) {
    sources.push('PyPI');
  }
  if (releaseState.githubReleaseExists) {
    sources.push('GitHub releases');
  }
  if (releaseState.gitTagExists) {
    sources.push('git tags');
  }
  return sources.length > 0 ? sources.join(', ') : 'unknown release state';
}

// 【補足】preview 番号を 1 つ繰り上げる（0.2.0-preview.0 / 0.2.0rc0 → 0.2.0-preview.1 / 0.2.0rc1）。
// preview 以外の形式が来たら例外（nightly / stable は繰り上げではなくエラーで止める設計）。
function bumpVersion(versionData) {
  const match = versionData.releaseVersion.match(
    /^(\d+\.\d+\.\d+)-preview\.(\d+)$/,
  );
  if (!match) {
    throw new Error(
      `Cannot bump preview version: ${versionData.releaseVersion}`,
    );
  }
  const nextNumber = Number(match[2]) + 1;
  return {
    ...versionData,
    releaseVersion: `${match[1]}-preview.${nextNumber}`,
    packageVersion: `${match[1]}rc${nextNumber}`,
  };
}

// 【補足】このスクリプトの中心関数。リリース種別ごとに候補バージョンを決め、衝突を解消して結果を返す。
// 衝突チェックのループ（while (true)）の判断:
// - どこにも存在しない → その候補で確定。
// - PyPI にだけあって GitHub Release が無い → 前回の公開が途中で失敗したとみなし、
//   同じバージョンで「再開」する（resumeExistingRelease = true）。
// - stable で PyPI と GitHub Release の両方にある → 公開後処理のやり直しとして再開する。
// - 手動指定のバージョンが衝突 → 利用者の指定を勝手に変えず例外。
// - stable / nightly の衝突 → 例外（自動で別番号にはしない）。
// - preview の衝突 → bumpVersion() で番号を上げて再チェック。
// options は他スクリプトやテストから引数を差し込むためのもので、コマンドライン引数より優先される。
async function getVersion(options = {}) {
  const args = { ...getArgs(), ...options };
  const type = args.type || 'nightly';
  const { versions, allVersions } = await getAllVersionsFromPyPI();
  const hasManualOverride =
    (type === 'preview' && Boolean(args.preview_version_override)) ||
    (type === 'stable' && Boolean(args.stable_version_override));

  let versionData;
  let resumeExistingRelease = false;
  switch (type) {
    case 'nightly':
      versionData = getNightlyVersion(versions);
      break;
    case 'preview':
      versionData = getPreviewVersion(args, versions);
      break;
    case 'stable':
      versionData = getStableVersion(args, versions);
      break;
    default:
      throw new Error(`Unknown release type: ${type}`);
  }

  while (true) {
    const releaseState = await getReleaseState(
      {
        packageVersion: versionData.packageVersion,
        releaseVersion: versionData.releaseVersion,
      },
      allVersions,
    );

    const versionExists =
      releaseState.packageVersionExistsOnPyPI ||
      releaseState.gitTagExists ||
      releaseState.githubReleaseExists;
    if (!versionExists) {
      break;
    }

    if (
      !hasManualOverride &&
      releaseState.packageVersionExistsOnPyPI &&
      !releaseState.githubReleaseExists
    ) {
      console.error(
        `PyPI version ${versionData.packageVersion} already exists without a matching GitHub release. Reusing the same release version.`,
      );
      resumeExistingRelease = true;
      break;
    }

    if (
      !hasManualOverride &&
      type === 'stable' &&
      releaseState.packageVersionExistsOnPyPI &&
      releaseState.githubReleaseExists
    ) {
      console.error(
        `Stable release ${versionData.releaseVersion} already has a matching GitHub release. Reusing the same release version for post-release recovery.`,
      );
      resumeExistingRelease = true;
      break;
    }

    if (hasManualOverride) {
      throw new Error(
        `Requested ${type} release ${versionData.releaseVersion} already exists on ${getConflictSources(releaseState)}.`,
      );
    }

    if (releaseState.githubReleaseExists) {
      console.error(
        `GitHub release ${TAG_PREFIX}${versionData.releaseVersion} already exists.`,
      );
    } else if (releaseState.gitTagExists) {
      console.error(
        `::warning::Orphan git tag ${TAG_PREFIX}${versionData.releaseVersion} exists without a PyPI version or GitHub release. Skipping to next version slot.`,
      );
    } else if (releaseState.packageVersionExistsOnPyPI) {
      console.error(
        `PyPI version ${versionData.packageVersion} already exists.`,
      );
    }

    if (type === 'stable') {
      if (
        versionData.source === 'preview' ||
        versionData.source === 'nightly'
      ) {
        throw new Error(
          `Stable release ${versionData.releaseVersion} derived from the latest ${versionData.source} already exists.`,
        );
      }

      throw new Error(
        `Stable release ${versionData.releaseVersion} already exists. Provide stable_version_override to release a different stable version.`,
      );
    }

    if (type === 'nightly') {
      throw new Error(
        `Nightly version conflict for ${versionData.packageVersion}`,
      );
    }

    versionData = bumpVersion(versionData);
  }

  // 【補足】リリースノート生成で「前回の安定版からの差分」を出すために、直前の安定版タグを求める。
  // 今回出すバージョン自身（再開時は PyPI に既にある）を除外してから最新を選ぶ。
  const previousVersion =
    type === 'stable'
      ? getLatestStableVersion(
          versions.filter((v) => v !== versionData.releaseVersion),
        )
      : '';

  return {
    releaseTag: `v${versionData.releaseVersion}`,
    releaseVersion: versionData.releaseVersion,
    packageVersion: versionData.packageVersion,
    previousReleaseTag: previousVersion ? `v${previousVersion}` : '',
    publishChannel: versionData.publishChannel,
    resumeExistingRelease,
  };
}

// 【補足】`node get-release-version.js` として直接実行されたときだけ結果を出力する
// （import された場合は getVersion を export するだけ）。Python の if __name__ == '__main__' に相当。
// ESM なのでトップレベル await が使える。
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await getVersion(getArgs());
  console.log(JSON.stringify(result, null, 2));
}

export { getVersion };
