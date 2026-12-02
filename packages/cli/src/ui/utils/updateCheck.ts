/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import semver from 'semver';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getPackageJson } from '../../utils/package.js';
import {
  getInstallationInfo,
  getNpmCliPath,
} from '../../utils/installationInfo.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import { isBunRuntime } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import { t } from '../../i18n/index.js';
import { getGlobalNpmRegistryConfig } from '../../utils/npm-registry-config.js';
import { getNpmNodePath } from '../../utils/npm-runtime.js';

// 【補足】このファイルの役割: npm レジストリに問い合わせて Qwen Code の新しいバージョンがあるかを確認する。
// 呼び出し元: startup/startup-prefetch.ts（起動時の先読み）、ui/commands/update-command.ts（/update コマンド）、
// ui/update-relaunch.ts（更新後の再起動）。いずれも checkForUpdatesDetailed() を使い、失敗時は
// describeUpdateCheckFailure() で理由をユーザー向けの短い文に変える。
// 問い合わせ方法は 2 通り: 通常は `npm view <pkg> dist-tags.<tag>` を子プロセスで実行し、
// Bun 製スタンドアロン版（npm が無い）ではレジストリの dist-tags API を fetch で直接呼ぶ。
const debugLogger = createDebugLogger('UPDATE_CHECK');

/**
 * Result of an update lookup. Mirrors the subset of update-notifier's
 * UpdateInfo that the CLI consumes — kept local so version checking no longer
 * depends on update-notifier at all (#7515).
 *
 * 日本語
 * 更新確認の結果。update-notifier の UpdateInfo のうち CLI が使う部分だけを写したもの —
 * バージョン確認が update-notifier に一切依存しないよう、ここで独自に定義している（#7515）。
 * 【補足】latest = レジストリ上の最新版、current = 現在のバージョン、type = 種別（常に 'latest'）、name = パッケージ名。
 */
export interface UpdateInfo {
  latest: string;
  current: string;
  type: string;
  name: string;
}

// 5s matches comparable CLIs (e.g. Claude Code's autoUpdater uses
// AbortSignal.timeout(5000)) and gives slow mirrors and corporate proxies a
// realistic budget. Related: #7049.
//
// 日本語
// 5 秒は同種の CLI に合わせた値（例: Claude Code の autoUpdater は AbortSignal.timeout(5000) を使う）で、
// 遅いミラーや企業プロキシにも現実的な猶予を与える。関連: #7049。
export const FETCH_TIMEOUT_MS = 5000;

/**
 * Sentinel error thrown when `fetchInfo()` does not resolve within
 * `FETCH_TIMEOUT_MS`. `npm view` is bounded by the `timeout` option passed to
 * `execFile` (see `runGlobalNpm`), but we still race it here as a second,
 * independent bound so a slow / unreachable registry (corporate proxy,
 * offline network, DNS failure) can never hang the check indefinitely. Race
 * the call against a bounded timer and surface a real error so `/update` can
 * report "check failed" instead of silently returning "up to date". The
 * `distTag` is carried on the message so an oncall reading logs can tell
 * which registry endpoint stalled — the nightly path fires two concurrent
 * fetches, and only one of them may be blocked (e.g. a corporate proxy that
 * lets `nightly` through but not `latest`). Related: #6857.
 *
 * 日本語
 * `fetchInfo()` が `FETCH_TIMEOUT_MS` 以内に解決しなかったときに投げる目印（sentinel）のエラー。
 * `npm view` は `execFile` に渡す `timeout` オプション（`runGlobalNpm` を参照）で既に制限されているが、
 * 遅い/到達できないレジストリ（企業プロキシ、オフライン、DNS 障害）で確認が無期限に止まることが決して無いよう、
 * ここでも独立した 2 つ目の上限として競争（race）させる。呼び出しを上限付きタイマーと競争させて本物のエラーを
 * 出すことで、`/update` が黙って「最新です」と返すのではなく「確認に失敗した」と報告できる。
 * ログを読む当番（oncall）がどのレジストリエンドポイントで止まったか分かるよう、`distTag` をメッセージに含める —
 * nightly 経路では 2 つの取得を同時に行い、片方だけが止められていることがある（例: `nightly` は通すが `latest` は通さない企業プロキシ）。
 * 関連: #6857。
 */
export class UpdateCheckTimeoutError extends Error {
  readonly distTag?: string;
  constructor(timeoutMs: number, distTag?: string) {
    const suffix = distTag ? ` for ${distTag}` : '';
    super(`update check timed out after ${timeoutMs}ms${suffix}`);
    this.name = 'UpdateCheckTimeoutError';
    this.distTag = distTag;
  }
}

// 【補足】失敗理由の分類: timeout = 時間切れ、offline = ネットワーク不通、registry = それ以外（レジストリ側のエラーなど）。
export type UpdateCheckFailureReason = 'timeout' | 'offline' | 'registry';

const NETWORK_ERROR_CODES = [
  'ENOTFOUND',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'ENETUNREACH',
];

/**
 * Buckets an update-check failure so callers can tell the user what actually
 * happened instead of a generic "check your network" message. Matches error
 * codes both on the `code` property and inside the message text, because the
 * global-npm path surfaces network failures only through `npm` child-process
 * stderr embedded in the error message. Related: #7049.
 *
 * 日本語
 * 更新確認の失敗を分類し、呼び出し側が一般的な「ネットワークを確認してください」ではなく、実際に何が起きたかを
 * ユーザーに伝えられるようにする。エラーコードは `code` プロパティとメッセージ本文の両方で照合する。
 * グローバル npm 経路では、ネットワーク障害が `npm` 子プロセスの stderr としてエラーメッセージに埋め込まれる形でしか現れないため。
 * 関連: #7049。
 *
 * 【補足】timeout と判定する条件: 独自の UpdateCheckTimeoutError、AbortSignal.timeout() による TimeoutError、
 * execFile の timeout で子プロセスが SIGTERM で kill された場合。`'killed' in error` は in 演算子による型の絞り込み。
 * error.cause（原因として包まれたエラー）も 1 段だけ調べる。
 */
export function classifyUpdateCheckError(
  error: unknown,
): UpdateCheckFailureReason {
  if (error instanceof UpdateCheckTimeoutError) return 'timeout';
  if (error instanceof Error) {
    if (error.name === 'TimeoutError') return 'timeout';
    if (
      'killed' in error &&
      error.killed === true &&
      'signal' in error &&
      error.signal === 'SIGTERM'
    ) {
      return 'timeout';
    }
    const errors = [error];
    if (error.cause instanceof Error) errors.push(error.cause);
    const matchesCode = (code: string) =>
      errors.some(
        (error) =>
          (error as NodeJS.ErrnoException).code === code ||
          error.message.includes(code),
      );

    if (NETWORK_ERROR_CODES.some(matchesCode)) return 'offline';
  }
  return 'registry';
}

/**
 * Short human-readable reason for an update-check failure, for embedding in
 * status messages, e.g. "registry did not respond within 5s".
 *
 * 日本語
 * 更新確認が失敗した理由の、人が読める短い説明。状態メッセージに埋め込む用途（例: "registry did not respond within 5s"）。
 * 文言は t() で翻訳される。
 */
export function describeUpdateCheckFailure(
  error: unknown,
  timeoutMs: number = FETCH_TIMEOUT_MS,
): string {
  switch (classifyUpdateCheckError(error)) {
    case 'timeout':
      return t('registry did not respond within {{seconds}}s', {
        seconds: String(Math.round(timeoutMs / 1000)),
      });
    case 'offline':
      return t('registry unreachable');
    default:
      return t('registry error');
  }
}

// 【補足】fetchInfo() とタイマーを Promise.race で競争させ、先に終わった方の結果を採用する。
// `Promise.resolve(...)` で同期の戻り値も Promise に揃える。finally でタイマーを必ず解除する（プロセス終了を妨げないため）。
async function fetchInfoWithTimeout(
  notifier: { fetchInfo(): UpdateInfo | Promise<UpdateInfo> },
  timeoutMs: number,
  distTag?: string,
): Promise<UpdateInfo> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(notifier.fetchInfo()),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new UpdateCheckTimeoutError(timeoutMs, distTag)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// 【補足】promisify はコールバック形式の execFile を Promise を返す関数に変換する（async/await で使えるようにする）。
const execFileAsync = promisify(execFile);

// 【補足】グローバル npm を「node <npm-cli.js> <args>」の形で直接実行し、標準出力を返す。シェルを経由しない
// execFile なので引数がシェル解釈されない。run / platform / nodePath / resolveNpmCliPath はテストで差し替えるための既定値付き引数。
export async function runGlobalNpm(
  args: string[],
  run: typeof execFileAsync = execFileAsync,
  platform = process.platform,
  nodePath = getNpmNodePath(),
  resolveNpmCliPath = getNpmCliPath,
): Promise<string> {
  const { stdout } = await run(
    nodePath,
    [resolveNpmCliPath(nodePath, platform), ...args],
    {
      encoding: 'utf8',
      timeout: FETCH_TIMEOUT_MS,
    },
  );
  return String(stdout).trim();
}

// 【補足】指定 dist-tag（'latest' = 安定版 / 'nightly' = 毎晩ビルド）の最新バージョンを取得する。
// Bun スタンドアロン版の場合の手順:
//   1. npm 設定からレジストリ URL と認証ヘッダーを得て `-/package/<pkg>/dist-tags` を fetch（5 秒で AbortSignal.timeout）
//   2. リダイレクトは手動（redirect: 'manual'）で最大 5 回まで追う。http/https 以外や URL 内の認証情報を含む行き先は拒否し、
//      別オリジンへ移るときは Authorization ヘッダーを外す（認証情報を第三者に送らないためのセキュリティ対策）
//   3. 応答 JSON から該当タグのバージョンを取り出す（無ければ現在のバージョン＝更新なし扱い）
// それ以外は `npm view` の出力を解析する。
export async function fetchGlobalNpmUpdateInfo(
  packageName: string,
  currentVersion: string,
  distTag: 'latest' | 'nightly',
  run: typeof execFileAsync = execFileAsync,
): Promise<UpdateInfo> {
  if (isBunRuntime() && getInstallationInfo('', false).isStandalone) {
    const { registry, authorization } = getGlobalNpmRegistryConfig(packageName);
    let url = new URL(
      `-/package/${encodeURIComponent(packageName)}/dist-tags`,
      registry,
    );
    const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    let auth = authorization;
    let response: Response;
    for (let redirects = 0; ; redirects++) {
      response = await fetch(url, {
        signal,
        headers: auth ? { Authorization: auth } : undefined,
        redirect: 'manual',
      });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location || redirects === 5) {
        throw new Error('Invalid npm registry redirect');
      }
      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        throw new Error('Invalid npm registry redirect');
      }
      if (
        !['https:', 'http:'].includes(next.protocol) ||
        next.username ||
        next.password
      ) {
        throw new Error('Invalid npm registry redirect');
      }
      if (next.origin !== url.origin) auth = undefined;
      url = next;
    }
    if (!response.ok)
      throw new Error(`Registry returned HTTP ${response.status}`);
    const tags: unknown = await response.json();
    if (typeof tags !== 'object' || tags === null || Array.isArray(tags)) {
      throw new Error('Invalid registry dist-tags response');
    }
    const latest = Reflect.get(tags, distTag);
    if (latest !== undefined && typeof latest !== 'string') {
      throw new Error(`Invalid registry ${distTag} version response`);
    }
    return {
      latest: latest ?? currentVersion,
      current: currentVersion,
      type: 'latest',
      name: packageName,
    };
  }
  const output = await runGlobalNpm(
    ['view', packageName, `dist-tags.${distTag}`, '--json', '--global'],
    run,
  );
  if (output === '') {
    // `npm view <pkg> dist-tags.<tag> --json` exits 0 with empty stdout when the
    // configured registry/mirror publishes no version under this dist-tag (e.g.
    // a private mirror that doesn't carry `nightly`). Treat that as "no newer
    // version for this tag" instead of throwing — otherwise the empty result
    // reaches JSON.parse and, via the Promise.all in checkForUpdatesDetailed,
    // fails the whole check and discards the other tag's result.
    //
    // 日本語
    // 設定されたレジストリ/ミラーがこの dist-tag のバージョンを公開していない場合（例: `nightly` を持たない
    // プライベートミラー）、`npm view <pkg> dist-tags.<tag> --json` は終了コード 0 で空の標準出力を返す。
    // これを例外にせず「このタグに新しいバージョンは無い」として扱う — そうしないと空の結果が JSON.parse に渡って失敗し、
    // checkForUpdatesDetailed の Promise.all 経由で確認全体が失敗して、もう一方のタグの結果まで捨てられてしまう。
    return {
      latest: currentVersion,
      current: currentVersion,
      type: 'latest',
      name: packageName,
    };
  }
  // npm ≤11 prints the field as a bare JSON string ("0.20.1"); npm 12+ wraps
  // single `view` field results in an array (["0.20.1"]). Accept both.
  //
  // 日本語
  // npm 11 以下はフィールドを裸の JSON 文字列（"0.20.1"）で出力し、npm 12 以降は `view` の単一フィールドの結果を
  // 配列（["0.20.1"]）で包む。両方を受け付ける。
  const parsed: unknown = JSON.parse(output);
  const latest =
    typeof parsed === 'string'
      ? parsed
      : Array.isArray(parsed) &&
          parsed.length === 1 &&
          typeof parsed[0] === 'string'
        ? parsed[0]
        : undefined;
  if (latest === undefined) {
    throw new Error(`Invalid npm ${distTag} version response`);
  }
  return {
    latest,
    current: currentVersion,
    type: 'latest',
    name: packageName,
  };
}

export interface UpdateObject {
  message: string;
  update: UpdateInfo;
}

// 【補足】判別可能なユニオン型（discriminated union）。status の値で他のプロパティの有無が決まり、
// `if (result.status === 'update')` と書くとその分岐内で result.info が使えるよう型が絞り込まれる
// （Java の sealed interface + パターンマッチに近い）。
export type UpdateCheckResult =
  | { status: 'update'; info: UpdateObject }
  | { status: 'up-to-date'; currentVersion: string }
  | { status: 'skipped'; reason: string; currentVersion?: string }
  | { status: 'error'; error: Error; currentVersion?: string };

/**
 * From a nightly and stable update, determines which is the "best" one to offer.
 * The rule is to always prefer nightly if the base versions are the same.
 *
 * 日本語
 * nightly と安定版の更新情報から、提示すべき「最良」の方を決める。
 * 規則: 基本バージョンが同じなら常に nightly を優先する。
 * 【補足】semver.coerce() は "0.20.1-nightly.xxx" のような文字列から "0.20.1" 部分を取り出す。
 * 基本バージョンが異なれば、semver で大きい方を選ぶ。
 */
function getBestAvailableUpdate(
  nightly?: UpdateInfo,
  stable?: UpdateInfo,
): UpdateInfo | null {
  if (!nightly) return stable || null;
  if (!stable) return nightly || null;

  const nightlyVer = nightly.latest;
  const stableVer = stable.latest;

  if (
    semver.coerce(stableVer)?.version === semver.coerce(nightlyVer)?.version
  ) {
    return nightly;
  }

  return semver.gt(stableVer, nightlyVer) ? stable : nightly;
}

// 【補足】更新確認の本体。結果は UpdateCheckResult で返し、例外は投げない（失敗も status: 'error' として返す）。
// 1. 開発モード（DEV=true）やパッケージ情報が読めない場合は 'skipped'
// 2. 現在が nightly 版なら nightly と latest を並行取得（Promise.all）して良い方を選び、安定版なら latest だけを取得
// 3. 取得したバージョンが現在より新しければ 'update'（表示用メッセージ付き）、そうでなければ 'up-to-date'
// fetchGlobalNpm はテストで差し替えるための引数。
export async function checkForUpdatesDetailed(
  fetchGlobalNpm = fetchGlobalNpmUpdateInfo,
): Promise<UpdateCheckResult> {
  let currentVersion: string | undefined;
  try {
    // Skip update check when running from source (development mode)
    // ソースから実行している場合（開発モード）は更新確認をしない
    if (process.env['DEV'] === 'true') {
      return { status: 'skipped', reason: 'development mode' };
    }
    const packageJson = await getPackageJson();
    if (!packageJson || !packageJson.name || !packageJson.version) {
      return { status: 'skipped', reason: 'package metadata unavailable' };
    }

    const { name, version } = packageJson;
    currentVersion = version;
    const isNightly = version.includes('nightly');
    // npm view and Bun standalone's dist-tags endpoint avoid the abbreviated
    // metadata Accept header that caused update-notifier's HTTP 406 (#7515).
    //
    // 日本語
    // npm view と Bun スタンドアロン版の dist-tags エンドポイントは、update-notifier で HTTP 406 の原因となった
    // 簡略メタデータ用の Accept ヘッダーを使わない（#7515）。
    const createNotifier = (distTag: 'latest' | 'nightly') => ({
      fetchInfo: () => fetchGlobalNpm(name, version, distTag),
    });

    if (isNightly) {
      const [nightlyUpdateInfo, latestUpdateInfo] = await Promise.all([
        fetchInfoWithTimeout(
          createNotifier('nightly'),
          FETCH_TIMEOUT_MS,
          'nightly',
        ),
        fetchInfoWithTimeout(
          createNotifier('latest'),
          FETCH_TIMEOUT_MS,
          'latest',
        ),
      ]);

      debugLogger.debug(
        `fetchInfo returned nightly=${JSON.stringify(nightlyUpdateInfo)} latest=${JSON.stringify(latestUpdateInfo)} for current=${version}`,
      );

      const bestUpdate = getBestAvailableUpdate(
        nightlyUpdateInfo,
        latestUpdateInfo,
      );

      if (bestUpdate && semver.gt(bestUpdate.latest, version)) {
        return {
          status: 'update',
          info: {
            message: t(
              'A new version of Qwen Code is available! {{current}} → {{latest}}',
              { current: version, latest: bestUpdate.latest },
            ),
            update: { ...bestUpdate, current: version },
          },
        };
      }
    } else {
      const updateInfo = await fetchInfoWithTimeout(
        createNotifier('latest'),
        FETCH_TIMEOUT_MS,
        'latest',
      );

      debugLogger.debug(
        `fetchInfo returned ${JSON.stringify(updateInfo)} for current=${version}`,
      );

      if (updateInfo && semver.gt(updateInfo.latest, version)) {
        return {
          status: 'update',
          info: {
            message: t('Qwen Code update available! {{current}} → {{latest}}', {
              current: version,
              latest: updateInfo.latest,
            }),
            update: { ...updateInfo, current: version },
          },
        };
      }
    }

    return { status: 'up-to-date', currentVersion: version };
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    debugLogger.warn('Failed to check for updates: ' + error);
    return { status: 'error', error, currentVersion };
  }
}

// 【補足】簡易版: 更新があるときだけ UpdateObject を返し、それ以外（最新・スキップ・エラー）は null。
export async function checkForUpdates(
  fetchGlobalNpm = fetchGlobalNpmUpdateInfo,
): Promise<UpdateObject | null> {
  const result = await checkForUpdatesDetailed(fetchGlobalNpm);
  return result.status === 'update' ? result.info : null;
}
