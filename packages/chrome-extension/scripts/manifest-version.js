/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';

// 【補足】このファイルの役割: npm パッケージのバージョン（semver、例 '0.5.0-preview.3'）を、Chrome 拡張の
// manifest.json が要求する「最大 4 つのドット区切り整数（各 0〜65535）」形式に変換する。
// - 呼び出し元: scripts/sync-extension.js が manifest.json を出力先へコピーする際に version を書き換える
// - 4 つ目の数字（build）でチャネルを表し、Chrome が「数値が大きい方を新しい版」とみなす性質を使って
//   nightly（1〜59999）< preview（60000〜65534）< stable（65535）の順になるよう割り当てる
//   例: '1.2.3' → '1.2.3.65535'、'1.2.3-preview.4' → '1.2.3.60004'、'1.2.3-nightly.20260101.abc' → '1.2.3.<ビルド番号>'
// - テストは manifest-version.test.js

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);

// 【補足】各定数: 1 要素の上限 / stable 版の build 値 / preview 版の build 開始値 /
// 日付から build 番号を作るときの基準日（2000-01-01）を「1970 年からの日数」で表したもの（86_400_000 = 1 日のミリ秒）。
const CHROME_COMPONENT_MAX = 65535;
const STABLE_BUILD = CHROME_COMPONENT_MAX;
const PREVIEW_BUILD_START = 60000;
const NIGHTLY_FALLBACK_EPOCH_DAYS = Math.floor(
  Date.UTC(2000, 0, 1) / 86_400_000,
);

// 【補足】リポジトリの HEAD までのコミット数を返す（nightly の build 番号として使う）。
// shallow clone（履歴の一部しか無い）では件数が不正確になるので undefined を返し、git が無い・失敗した場合も undefined。
// execFileSync はシェルを介さずコマンドを同期実行する（引数のシェル解釈が起きない）。
function gitCommitCount() {
  try {
    const shallow = execFileSync(
      'git',
      ['rev-parse', '--is-shallow-repository'],
      { cwd: repoRoot, encoding: 'utf8' },
    ).trim();
    if (shallow === 'true') return undefined;
    const count = Number(
      execFileSync('git', ['rev-list', '--count', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
      }).trim(),
    );
    return Number.isInteger(count) && count > 0 ? count : undefined;
  } catch {
    return undefined;
  }
}

// Deterministic stand-in when git history is unavailable (tarball, sparse or
// shallow checkout): days since a fixed epoch, derived from the nightly date
// already embedded in the version. Monotonic across dates, but two nightlies
// built on the same day share a build number, so callers warn when using it.
//
// 日本語
// git 履歴が使えない場合（tarball、sparse/shallow チェックアウト）の決定的な代替値: バージョンに既に埋め込まれた
// nightly の日付から、固定の基準日からの日数を求める。日付が進めば単調増加するが、同じ日にビルドした
// 2 つの nightly は同じ build 番号になるため、呼び出し側はこれを使うときに警告を出す。
// 【補足】'20261303' のような存在しない日付は Date が繰り上げてしまうので、年月日が一致するか検証して弾く。
function dateDerivedBuildNumber(packageVersion) {
  const match = packageVersion.match(/-nightly\.(\d{8})(?:\.|$)/);
  if (!match) return undefined;
  const digits = Number(match[1]);
  const year = Math.floor(digits / 10000);
  const month = Math.floor((digits % 10000) / 100);
  const day = digits % 100;
  const date = new Date(Date.UTC(year, month - 1, day));
  const validDate =
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;
  if (!validDate) return undefined;
  const buildNumber =
    Math.floor(date.getTime() / 86_400_000) - NIGHTLY_FALLBACK_EPOCH_DAYS;
  return buildNumber > 0 && buildNumber < PREVIEW_BUILD_START
    ? buildNumber
    : undefined;
}

// 【補足】nightly 版の build 番号を決める。優先順位: 1) 環境変数 QWEN_CHROME_EXTENSION_BUILD_NUMBER
// （CI から明示指定）→ 2) git のコミット数 → 3) 日付由来の値（警告付き）。どれも得られなければ例外。
// nightly 以外のバージョンでは undefined を返す（toChromeManifestVersion 側で build 番号は不要）。
export function resolveNightlyBuildNumber(packageVersion) {
  if (!packageVersion.includes('-nightly.')) return undefined;
  const configured = process.env.QWEN_CHROME_EXTENSION_BUILD_NUMBER?.trim();
  if (configured) {
    const parsed = Number(configured);
    if (
      !Number.isInteger(parsed) ||
      parsed <= 0 ||
      parsed >= PREVIEW_BUILD_START
    ) {
      throw new Error(
        `Invalid QWEN_CHROME_EXTENSION_BUILD_NUMBER "${configured}": ` +
          `expected a positive integer less than ${PREVIEW_BUILD_START}.`,
      );
    }
    return parsed;
  }
  // Monotonic within a single branch only; cross-branch ordering is not
  // guaranteed, so a nightly built on a side branch can carry a lower number
  // than one built on main. Chrome refuses to treat a lower version as an
  // upgrade. The count must stay below PREVIEW_BUILD_START (60000); beyond
  // that, toChromeManifestVersion rejects it as colliding with the preview
  // range.
  //
  // 日本語
  // 単調増加が保証されるのは 1 つのブランチ内だけで、ブランチをまたいだ順序は保証されない。そのため
  // サイドブランチでビルドした nightly が main のものより小さい番号になることがある。Chrome は小さいバージョンを
  // アップグレードとして扱わない。コミット数は PREVIEW_BUILD_START（60000）未満でなければならず、
  // それを超えると toChromeManifestVersion が preview の範囲と衝突するとして拒否する。
  const fromGit = gitCommitCount();
  if (fromGit !== undefined) return fromGit;
  const fromDate = dateDerivedBuildNumber(packageVersion);
  if (fromDate === undefined) {
    throw new Error(
      'Unable to derive the nightly extension build number from git history. ' +
        'Set QWEN_CHROME_EXTENSION_BUILD_NUMBER to an explicit build number.',
    );
  }
  console.warn(
    'warning: git history unavailable for the nightly extension build ' +
      `number; falling back to the date-derived value ${fromDate}. Set ` +
      'QWEN_CHROME_EXTENSION_BUILD_NUMBER for a monotonic value.',
  );
  return fromDate;
}

/**
 * Convert an npm package version into Chrome's numeric manifest format.
 * Chrome rejects prerelease labels such as `-alpha.1`.
 *
 * 日本語
 * npm パッケージのバージョンを Chrome の数値マニフェスト形式に変換する。
 * Chrome は `-alpha.1` のようなプレリリースラベルを受け付けない。
 *
 * 【補足】分岐:
 *   - プレリリース無し → build = 65535（stable）
 *   - `-preview.N` → build = 60000 + N（65535 に達するなら例外）
 *   - `-nightly.YYYYMMDD...` → 日付の妥当性を確認し、build = nightlyBuildNumber（1〜59999 必須）
 *   - それ以外（alpha, beta など）→ 例外
 * semver.parse の prerelease は ['nightly', 20260101, 'abc'] のように数値部分が number になる。
 */
export function toChromeManifestVersion(packageVersion, nightlyBuildNumber) {
  const parsed = semver.parse(packageVersion);
  if (!parsed) {
    throw new Error(`Invalid extension package version: ${packageVersion}`);
  }
  const core = [parsed.major, parsed.minor, parsed.patch];
  if (core.some((part) => part > CHROME_COMPONENT_MAX)) {
    throw new Error(`Invalid extension package version: ${packageVersion}`);
  }

  let build = STABLE_BUILD;
  if (parsed.prerelease.length > 0) {
    const [channel, value] = parsed.prerelease;
    if (channel === 'preview' && Number.isInteger(value)) {
      if (value < 0 || PREVIEW_BUILD_START + value >= STABLE_BUILD) {
        throw new Error(`Invalid extension package version: ${packageVersion}`);
      }
      build = PREVIEW_BUILD_START + value;
    } else if (
      channel === 'nightly' &&
      typeof value === 'number' &&
      /^\d{8}$/.test(String(value))
    ) {
      const year = Math.floor(value / 10000);
      const month = Math.floor((value % 10000) / 100);
      const day = value % 100;
      const date = new Date(Date.UTC(year, month - 1, day));
      const validDate =
        date.getUTCFullYear() === year &&
        date.getUTCMonth() === month - 1 &&
        date.getUTCDate() === day;
      if (!validDate) {
        throw new Error(`Invalid extension package version: ${packageVersion}`);
      }
      if (nightlyBuildNumber === undefined) {
        throw new Error('Nightly extension build number is required');
      }
      if (
        !Number.isInteger(nightlyBuildNumber) ||
        nightlyBuildNumber <= 0 ||
        nightlyBuildNumber >= PREVIEW_BUILD_START
      ) {
        throw new Error('Invalid nightly extension build number');
      }
      build = nightlyBuildNumber;
    } else {
      throw new Error(`Unsupported extension prerelease: ${packageVersion}`);
    }
  }
  return [...core, build].join('.');
}
