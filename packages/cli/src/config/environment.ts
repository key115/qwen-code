/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as dotenv from 'dotenv';
import { getErrorMessage, QWEN_DIR, Storage } from '@qwen-code/qwen-code-core';
import { isWorkspaceTrusted } from './trustedFolders.js';
import {
  DEFAULT_EXCLUDED_ENV_VARS,
  HOME_ENV_BOOTSTRAP_KEYS,
  isHardcodedProjectEnvExclusion,
  isLoaderEnvKey,
  isPrivateProvenanceEnvKey,
  keepsEmptyHomeEnvValue,
  PRIVATE_RELAUNCH_ENV_PROVENANCE,
  PROJECT_ENV_HARDCODED_EXCLUSIONS,
  reportRejectedLoaderKeys,
  resetLoaderKeyRejectionReportingForTesting,
} from './shared-env-keys.js';
import { VERIFY_PR_COORDINATE_ENV } from './verify-pr-coordinates.js';
import { isWithinRoot } from './path-comparison.js';
import { publishPendingCompileCache } from './compile-cache.js';
import { writeStderrLineSafe } from '../utils/stdioHelpers.js';
import {
  captureEnvironmentBeforeLoad,
  resetEnvironmentSnapshotForTesting,
} from './environment-snapshot.js';
export {
  DEFAULT_EXCLUDED_ENV_VARS,
  ENV_CORRUPTED_PATH,
  ENV_WAS_RECOVERED,
} from './shared-env-keys.js';
import type { Settings } from './settingsSchema.js';

export const SETTINGS_DIRECTORY_NAME = QWEN_DIR;

const RELOAD_EXCLUDED_KEYS = new Set([
  ...PROJECT_ENV_HARDCODED_EXCLUSIONS,
  // QWEN_SERVER_TOKEN is covered by the spread above: the serve daemon bearer
  // must never come from repository content on any load path — initial or
  // reload — so it lives in the hardcoded project-.env tier.
  // Loader-class keys are rejected by the isLoaderEnvKey guard before this
  // Set is consulted, so they are not spread here. These three keep their
  // pre-denylist reload-only exclusion: too compatibility-heavy for the
  // inherited-env scrub (mainstream toolchain/app conventions), but a
  // mid-session .env edit must still not apply them.
  //
  // 日本語
  // QWEN_SERVER_TOKEN は上の展開に含まれる。serve デーモンのベアラートークンを
  // リポジトリ内の設定から受け取ってはいけない。初回読み込みと再読み込みの両方に適用するため、
  // プロジェクトの .env に対するハードコード済みの除外条件に含める。
  // ローダーに関わるキーは、この Set を参照する前に isLoaderEnvKey が拒否するため、
  // ここには展開しない。次の 3 つは拒否リスト導入前と同様、再読み込み時だけ除外する。
  // 一般的なツールチェーンやアプリケーションの規約に関わるため、継承した環境から
  // 除去すると互換性への影響が大きい。
  // ただし、セッション中に .env を編集しても適用してはいけない。
  'LD_LIBRARY_PATH',
  'DYLD_LIBRARY_PATH',
  'ENV',
  'PATH',
  'HOME',
]);

// Windows env lookup is case-insensitive, so a reload matching only the
// exact spellings would let `path`/`qwen_server_token`/... case variants
// through on the platform where they name the same variable. Same treatment
// as the hardcoded tier (isHardcodedProjectEnvExclusion).
//
// 日本語
// Windows の環境変数検索は大文字と小文字を区別しない。
// 完全一致だけで再読み込みを判定すると、`path` や `qwen_server_token` など、
// 同じ変数を指す表記が通過してしまう。ハードコード済みの除外条件
// （isHardcodedProjectEnvExclusion）と同様に扱う。
const RELOAD_EXCLUDED_KEYS_CASEFOLDED: ReadonlySet<string> = new Set(
  [...RELOAD_EXCLUDED_KEYS].map((key) => key.toLowerCase()),
);

function isReloadExcludedKey(key: string): boolean {
  return (
    RELOAD_EXCLUDED_KEYS_CASEFOLDED.has(key.toLowerCase()) ||
    // The hardcoded tier's pattern-matched keys (numbered
    // GIT_CONFIG_KEY_<n>/GIT_CONFIG_VALUE_<n> pairs) must freeze on reload
    // together with their literal sibling GIT_CONFIG_COUNT — one mechanism,
    // one gate. The literal hardcoded exclusions are already spread into
    // RELOAD_EXCLUDED_KEYS, so this adds exactly the pattern coverage.
    //
    // 日本語
    // ハードコード済みの除外条件でパターンに一致するキー（番号付きの
    // GIT_CONFIG_KEY_<n> と GIT_CONFIG_VALUE_<n> の組）は、
    // 同じ機能の固定キー GIT_CONFIG_COUNT と一緒に再読み込み時の値を固定する。
    // 固定名で指定した除外条件はすでに RELOAD_EXCLUDED_KEYS に展開しているため、
    // ここではパターンで照合するキーだけを追加する。
    isHardcodedProjectEnvExclusion(key)
  );
}

const dotEnvSourcedKeys = new Set<string>();
const settingsEnvSourcedKeys = new Set<string>();
// Inherited provenance marks trust, not ownership of this process's reload scope.
//
// 日本語
// 継承した出所は信頼を示す。現在のプロセスの再読み込み範囲を決めるものではない。
const inheritedDotEnvKeys = new Set<string>();
const inheritedSettingsEnvKeys = new Set<string>();

// Validate inherited metadata before loading files, then preserve it for child CLIs.
//
// 日本語
// ファイルを読む前に継承したメタデータを検証し、CLI の子プロセスにも引き継ぐ。
const inheritedProvenance = process.env[PRIVATE_RELAUNCH_ENV_PROVENANCE];
delete process.env[PRIVATE_RELAUNCH_ENV_PROVENANCE];
if (inheritedProvenance) {
  const sources: unknown = JSON.parse(inheritedProvenance);
  if (
    !sources ||
    typeof sources !== 'object' ||
    !('dotEnv' in sources) ||
    !('settingsEnv' in sources) ||
    !Array.isArray(sources.dotEnv) ||
    !Array.isArray(sources.settingsEnv) ||
    !sources.dotEnv.every((key) => typeof key === 'string') ||
    !sources.settingsEnv.every((key) => typeof key === 'string')
  ) {
    throw new Error('Invalid inherited environment provenance.');
  }
  for (const key of sources.dotEnv) inheritedDotEnvKeys.add(key);
  for (const key of sources.settingsEnv) inheritedSettingsEnvKeys.add(key);
  Object.assign(process.env, getRelaunchEnvProvenance());
}

// Model credentials and endpoints that the docs name for each auth type
// (docs/users/configuration/auth.md). Providers read them when a request is
// made, never while a module loads.
//
// 日本語
// 認証種別ごとに文書（docs/users/configuration/auth.md）で挙げている
// モデルの認証情報とエンドポイント。プロバイダーはリクエスト時に読み、
// モジュール読み込み時には参照しない。
const DOCUMENTED_MODEL_ENV_KEYS = [
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'OPENAI_WIRE_API',
  'QWEN_MODEL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'GEMINI_API_KEY',
  'GEMINI_MODEL',
  'GOOGLE_API_KEY',
  'GOOGLE_MODEL',
];
// Keys whose values are only read per request: the documented ones above plus
// the `envKey` of every configured model provider, which is what `/auth` writes
// to `settings.env`. Filled by loadEnvironment().
//
// 日本語
// 値をリクエストごとに読み取るキー。上記の文書にあるキーに加え、
// 設定済みの各モデルプロバイダーの `envKey` を含む。`/auth` が
// `settings.env` に書き、loadEnvironment() が一覧に追加する。
const requestTimeEnvKeys = new Set<string>();

function rememberRequestTimeEnvKeys(settings: Settings): void {
  requestTimeEnvKeys.clear();
  for (const key of DOCUMENTED_MODEL_ENV_KEYS) requestTimeEnvKeys.add(key);
  for (const models of Object.values(settings.modelProviders ?? {})) {
    if (!Array.isArray(models)) continue;
    for (const model of models) {
      const envKey = model?.envKey;
      // A provider entry may name any variable; never let it exempt a key
      // that Node or the loader treats specially.
      //
      // 日本語
      // プロバイダーの項目は任意の環境変数を指定できる。Node.js やローダーが
      // 特別扱いするキーを、この指定で除外対象から外してはいけない。
      if (
        typeof envKey === 'string' &&
        envKey &&
        !isHardcodedProjectEnvExclusion(envKey) &&
        !isLoaderEnvKey(envKey)
      ) {
        requestTimeEnvKeys.add(envKey);
      }
    }
  }
}

/**
 * Whether `.env` files or `settings.env` put a value into this process's
 * environment that something may have read before those files loaded. Modules
 * imported earlier captured the old values (and Node itself reads variables
 * such as `NODE_EXTRA_CA_CERTS` only at boot), so only a fresh image sees
 * such values. Model credentials and endpoints do not count: providers read
 * them per request, so a process that keeps running sees them too.
 *
 * 日本語
 * `.env` や `settings.env` がこのプロセスの環境に値を追加する前に、どこかでその値が
 * すでに読み込まれた可能性があるかを示す。先にインポートされたモジュールは古い値を保持する。
 * Node.js 自身も `NODE_EXTRA_CA_CERTS` などを起動時にしか読まないため、
 * 追加した値は新しいプロセスイメージからしか見えない。モデルの認証情報とエンドポイントは対象外。
 * プロバイダーはリクエストごとに値を読むため、このプロセスのままでも新しい値が見える。
 */
export function hasLoadedEnvironmentValues(): boolean {
  for (const keys of [dotEnvSourcedKeys, settingsEnvSourcedKeys]) {
    for (const key of keys) {
      if (!requestTimeEnvKeys.has(key)) return true;
    }
  }
  return false;
}

export function getRelaunchEnvProvenance(): Record<string, string> {
  return {
    [PRIVATE_RELAUNCH_ENV_PROVENANCE]: JSON.stringify({
      dotEnv: [...new Set([...inheritedDotEnvKeys, ...dotEnvSourcedKeys])],
      settingsEnv: [
        ...new Set([...inheritedSettingsEnvKeys, ...settingsEnvSourcedKeys]),
      ],
    }),
  };
}

const lastReloadSnapshot = new Map<string, string>();
let lastReloadSnapshotSeeded = false;

/**
 * Returns the set of normalized .env file paths that count as user-level.
 *
 * User-level paths cover the home `.env` and the global Qwen config dir
 * `.env` (which respects `QWEN_HOME`). When `QWEN_HOME` redirects elsewhere,
 * the legacy `<homedir>/.qwen/.env` is also included so credentials users
 * left there continue to load (and the trust check in untrusted workspaces
 * still allows reading it).
 *
 * 日本語
 * ユーザーレベルとみなす正規化済み .env ファイルのパスを集合で返す。
 * ホームの `.env` と、グローバルの Qwen 設定ディレクトリ（`QWEN_HOME` を考慮）の `.env` が対象。
 * `QWEN_HOME` が別の場所を指す場合は、従来の `<homedir>/.qwen/.env` も含める。
 * そこに保存した認証情報をユーザーが引き続き読み込めるようにするため。
 * 信頼していないワークスペースでも、信頼のチェックはこのファイルの読み取りを許可する。
 */
function getUserLevelEnvPaths(): Set<string> {
  const homeDir = os.homedir();
  const globalQwenDir = Storage.getGlobalQwenDir();
  const paths = new Set([
    path.normalize(path.join(homeDir, '.env')),
    path.normalize(path.join(globalQwenDir, '.env')),
  ]);
  const legacyQwenEnv = path.normalize(path.join(homeDir, QWEN_DIR, '.env'));
  paths.add(legacyQwenEnv);
  return paths;
}

/**
 * Pre-resolves QWEN_HOME and QWEN_RUNTIME_DIR from user-level `.env` files
 * before any settings or storage paths are read. Required because
 * module-load `Storage.getGlobalQwenDir()` would otherwise snapshot legacy
 * paths for settings.json, OAuth tokens, installation_id, etc., while the
 * regular `.env` load only runs later — splitting global state between
 * `~/.qwen/...` and `<QWEN_HOME>/...`.
 *
 * 日本語
 * 設定やストレージのパスを読む前に、ユーザーレベルの `.env` ファイルから
 * QWEN_HOME と QWEN_RUNTIME_DIR を先に解決する。これがないと、モジュール読み込み時の
 * `Storage.getGlobalQwenDir()` が settings.json、OAuth トークン、installation_id などの
 * 旧パスを保持してしまう。その後で通常の `.env` を読むと、グローバルの状態が
 * `~/.qwen/...` と `<QWEN_HOME>/...` に分かれる。
 */
let homeEnvBootstrapped = false;
export function preResolveHomeEnvOverrides(): void {
  if (homeEnvBootstrapped) {
    return;
  }
  homeEnvBootstrapped = true;

  if (HOME_ENV_BOOTSTRAP_KEYS.every((key) => process.env[key])) {
    return;
  }

  // Storage.getGlobalQwenDir() shares the same homedir resolution as the
  // rest of the storage layer; when QWEN_HOME is unset it equals
  // `<homedir>/.qwen`, so path.dirname() recovers `<homedir>`.
  //
  // 日本語
  // Storage.getGlobalQwenDir() はストレージ層のほかの箇所と同じ方法でホームディレクトリを解決する。
  // QWEN_HOME が未設定なら `<homedir>/.qwen` になるため、
  // path.dirname() で `<homedir>` を取り出せる。
  const initialQwenHome = process.env['QWEN_HOME'];
  const initialQwenDir = Storage.getGlobalQwenDir();
  const candidates: string[] = [path.join(initialQwenDir, '.env')];
  if (!initialQwenHome) {
    candidates.push(path.join(path.dirname(initialQwenDir), '.env'));
  }

  for (const candidate of candidates) {
    readHomeEnvInto(candidate);
  }

  // If QWEN_HOME was just discovered, also read <new QWEN_HOME>/.env so
  // QWEN_RUNTIME_DIR can be sourced from there.
  //
  // 日本語
  // QWEN_HOME が今回新たに見つかった場合は、<new QWEN_HOME>/.env も読み、
  // そこから QWEN_RUNTIME_DIR を取得できるようにする。
  const discoveredQwenHome = process.env['QWEN_HOME'];
  if (discoveredQwenHome && discoveredQwenHome !== initialQwenHome) {
    const discoveredDir = Storage.getGlobalQwenDir();
    if (discoveredDir !== initialQwenDir) {
      readHomeEnvInto(path.join(discoveredDir, '.env'));
    }
  }
}

function readHomeEnvInto(file: string): void {
  if (!fs.existsSync(file)) {
    return;
  }
  try {
    const parsed = dotenv.parse(fs.readFileSync(file, 'utf-8'));
    for (const key of HOME_ENV_BOOTSTRAP_KEYS) {
      if (
        (parsed[key] ||
          (keepsEmptyHomeEnvValue(key) && parsed[key] !== undefined)) &&
        !Object.hasOwn(process.env, key)
      ) {
        process.env[key] = parsed[key];
      }
    }
  } catch (_e) {
    // Match the dotenv quiet-mode behavior used by loadEnvironment below.
    //
    // 日本語
    // 下の loadEnvironment で使う dotenv の静かな読み込みと同じ動作にする。
  }
}

/** Test-only: reset the home-env bootstrap latch. （テスト専用。ホームの環境変数を初期化済みとするフラグをリセットする。） */
export function resetHomeEnvBootstrapForTesting(): void {
  homeEnvBootstrapped = false;
}

/** Test-only: reset environment reload provenance between tests. （テスト専用。再読み込み時の環境変数の出所情報をテスト間でリセットする。） */
export function resetEnvironmentTrackingForTesting(): void {
  resetLoaderKeyRejectionReportingForTesting();
  resetEnvironmentSnapshotForTesting();
  dotEnvSourcedKeys.clear();
  settingsEnvSourcedKeys.clear();
  inheritedDotEnvKeys.clear();
  inheritedSettingsEnvKeys.clear();
  requestTimeEnvKeys.clear();
  delete process.env[PRIVATE_RELAUNCH_ENV_PROVENANCE];
  lastReloadSnapshot.clear();
  lastReloadSnapshotSeeded = false;
}

/**
 * True when `key`'s current value in `process.env` was written by a FILE the
 * loader read — a `.env` on the way up from cwd, or a settings `env` block —
 * rather than by the process's actual environment.
 *
 * The distinction matters wherever a value decides something the file's author
 * must not decide. `<repo>/.qwen/.env` is repository content: it is read from
 * the checkout under review, and folder trust defaults off, so a fresh runner
 * admits it. A setting that a repository is deliberately barred from making
 * through `settings.json` (see `operatorReviewSettings`, which skips the
 * workspace scope) is barred for nothing if the same value can arrive through
 * the env layer that outranks it.
 *
 * Callers that consult this are saying: an operator may set this, a repository
 * may not. The operator's routes remain their settings file and their real
 * shell environment — including a workflow's `env:` block, which is a process
 * variable and not file-sourced.
 *
 * 日本語
 * `process.env` の `key` の現在値が、実際のプロセス環境ではなく、ローダーが読み込んだ
 * ファイル（cwd から上にたどった `.env` や設定の `env` ブロック）から書かれた場合に true を返す。
 * ファイルの作成者に決定させてはいけない設定でこの区別が重要になる。`<repo>/.qwen/.env` は
 * レビュー対象のチェックアウトから読まれるリポジトリ内の設定であり、フォルダーの信頼機能は
 * 既定で無効なので、新しい実行環境では読み込まれる。`settings.json` 経由でリポジトリの指定を
 * 意図的に禁止していても（ワークスペースのスコープを無視する `operatorReviewSettings` を参照）、
 * 優先度の高い環境変数層から同じ値が届けば、禁止の意味がない。
 * この判定を使う呼び出し元では、運用者に設定を許可し、リポジトリには許可しない。
 * 運用者は自身の設定ファイルか、実際のシェル環境から指定できる。ワークフローの `env:` ブロックも、
 * ファイル由来として読み込む値ではなくプロセスの環境変数になる。
 */
export function isFileSourcedEnvKey(key: string): boolean {
  const sources = [
    dotEnvSourcedKeys,
    settingsEnvSourcedKeys,
    inheritedDotEnvKeys,
    inheritedSettingsEnvKeys,
  ];
  if (sources.some((keys) => keys.has(key))) {
    return true;
  }
  // Case-INSENSITIVELY on Windows, where env lookup is: a `.env` committed as
  // `docker_host=…` writes that spelling into the tracking set and reaches the
  // child exactly as `DOCKER_HOST` would, so an exact-case membership test
  // answers "not from a file" about a value that is. `config/shared-env-keys.ts`
  // folds case for the same reason, and this file's own callers ask a security
  // question rather than a bookkeeping one.
  //
  // 日本語
  // Windows では環境変数検索と同様、大文字と小文字を区別せず比較する。
  // コミットした `.env` に `docker_host=…` と書くと、その表記のまま追跡用の集合に入り、
  // `DOCKER_HOST` と同様に子プロセスに届く。表記の完全一致だけで調べると、
  // ファイル由来の値を別の出所と誤判定する。`config/shared-env-keys.ts` も
  // 同じ理由で大文字と小文字をそろえる。ここでの判定は記録のためだけでなく、
  // 呼び出し元の安全性の判断に使われる。
  if (process.platform !== 'win32') return false;
  const lower = key.toLowerCase();
  for (const keys of sources) {
    for (const tracked of keys) {
      if (tracked.toLowerCase() === lower) return true;
    }
  }
  return false;
}

/**
 * Collects environment variables from user-level `.env` files and returns
 * them as a plain dictionary **without** mutating `process.env`.
 *
 * Candidates are iterated most-specific-first (`~/.qwen/.env` before
 * `~/.env`). `??=` ensures the first file to define a key wins, matching
 * dotenv's first-occurrence-wins semantics used elsewhere.
 *
 * 日本語
 * ユーザーレベルの `.env` ファイルから環境変数を集め、`process.env` を**変更せず**、
 * 通常の辞書として返す。
 * 対象は個別性の高い順（`~/.qwen/.env`、次に `~/.env`）に処理する。`??=` により、
 * 最初にキーを定義したファイルが優先される。ほかの箇所で使う dotenv の最初の値を優先する規則に合わせる。
 */
export function getHomeEnvFallbackVars(
  onReadError?: (message: string) => void,
): Record<string, string> {
  const globalQwenDir = Storage.getGlobalQwenDir();
  const candidates = [path.join(globalQwenDir, '.env')];
  // When QWEN_HOME is set, skip ~/.env to avoid surprise cross-contamination
  // from a shared home .env. getUserLevelEnvPaths() always includes ~/.env
  // because loadEnvironment() populates process.env independently — the two
  // scopes are intentionally different.
  //
  // 日本語
  // QWEN_HOME が設定されていれば、共有のホーム .env の値が意図せず混ざらないよう ~/.env は省く。
  // getUserLevelEnvPaths() は常に ~/.env を含む。
  // loadEnvironment() は独立に process.env を設定するためであり、
  // 2 つの範囲は意図的に異なる。
  if (!process.env['QWEN_HOME']) {
    candidates.push(path.join(path.dirname(globalQwenDir), '.env'));
  }

  const result: Record<string, string> = {};
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) {
      continue;
    }
    try {
      const parsed = dotenv.parse(fs.readFileSync(candidate, 'utf-8'));
      for (const key in parsed) {
        if (Object.hasOwn(parsed, key) && !Object.hasOwn(process.env, key)) {
          result[key] ??= parsed[key]!;
        }
      }
    } catch (e) {
      onReadError?.(
        `Failed to read home .env candidate ${candidate}: ${getErrorMessage(e)}`,
      );
    }
  }
  return result;
}

/**
 * Finds the .env files to load, respecting workspace trust settings.
 *
 * When workspace is untrusted (or has no recorded trust decision yet), only
 * allow user-level .env files at:
 * - ~/.qwen/.env
 * - ~/.env
 * - <QWEN_HOME>/.env (when set)
 *
 * When the workspace IS trusted, the upward walk also accepts ancestor .env
 * files: trust is a decision about the workspace, and re-resolving it per
 * ancestor would reject every ancestor above a `TRUST_FOLDER` rule (the rule
 * is keyed on the workspace path, so it cannot match a directory above it).
 * An ancestor carrying its own explicit `DO_NOT_TRUST` rule still blocks its
 * own .env.
 *
 * Exported so `settings-cache.ts` can re-run the exact same discovery when
 * validating its fingerprint; keep the discovery semantics in this single
 * implementation.
 *
 * 日本語
 * ワークスペースの信頼設定に従い、読み込む .env ファイルを探す。
 * ワークスペースが信頼されていないか、信頼の判断がまだ記録されていない場合は、
 * 次のユーザーレベルの .env ファイルだけを許可する。
 * - <QWEN_HOME>/.env（設定されている場合）
 * ワークスペースが信頼済みなら、ディレクトリを上へたどって祖先の .env も受け付ける。
 * 信頼されるかはワークスペース単位で決まる。`TRUST_FOLDER` はワークスペースのパスをキーとするため、
 * 祖先ごとに調べ直すと、ルールより上にあるすべての祖先を拒否してしまう。
 * ただし、祖先自身に明示的な `DO_NOT_TRUST` があれば、その祖先の .env を拒否する。
 * `settings-cache.ts` がフィンガープリントの検証時に同じ探索を再実行できるよう公開する。
 * 探索の規則はこの実装に集約する。
 */
export function findEnvFiles(
  settings: Settings,
  startDir: string,
  userLevelPaths: Set<string> = getUserLevelEnvPaths(),
  workspaceTrusted?: boolean,
): string[] {
  const homeDir = os.homedir();
  let realStartDir = path.resolve(startDir);
  try {
    realStartDir = fs.realpathSync(realStartDir);
  } catch {
    // Match loadSettings(): use the resolved path when realpath is unavailable.
    //
    // 日本語
    // loadSettings() と同じ扱い。realpath が得られなければ解決済みのパスを使う。
  }
  const globalQwenDir = Storage.getGlobalQwenDir();
  const legacyQwenDir = path.normalize(path.join(homeDir, QWEN_DIR));
  const hasCustomConfigDir = path.normalize(globalQwenDir) !== legacyQwenDir;
  const found: string[] = [];
  const seen = new Set<string>();

  // Resolve the workspace's own decision once. An ancestor .env is inside the
  // workspace's trust boundary: re-resolving trust against the ancestor itself
  // would return `undefined` for every directory above a TRUST_FOLDER rule and
  // silently drop values the user's explicit decision was meant to keep.
  //
  // 日本語
  // ワークスペース自体の信頼の判断は 1 回だけ解決する。祖先の .env は
  // ワークスペースの信頼境界の内側にある。祖先自身に対して信頼を再解決すると、
  // TRUST_FOLDER ルールより上の全ディレクトリで `undefined` が返り、
  // ユーザーが明示的に許可した値を通知なしに失う。
  const workspaceIsTrusted =
    workspaceTrusted ??
    isWorkspaceTrusted(settings, undefined, realStartDir).isTrusted === true;

  const canUseEnvFile = (filePath: string): boolean => {
    const normalized = path.normalize(filePath);
    if (userLevelPaths.has(normalized)) return true;
    if (!workspaceIsTrusted) return false;
    const dirPath = path.dirname(normalized);
    const workspaceDir =
      path.basename(dirPath) === SETTINGS_DIRECTORY_NAME
        ? path.dirname(dirPath)
        : dirPath;
    if (workspaceDir === realStartDir) return true;
    // Ancestor: honour an explicit untrusted rule of its own, but do not treat
    // "no rule recorded for this directory" as a refusal.
    //
    // 日本語
    // 祖先自身に信頼しないという明示ルールがあれば適用する。
    // そのディレクトリにルールが記録されていないことだけで拒否しない。
    return (
      isWorkspaceTrusted(settings, undefined, workspaceDir).isTrusted !== false
    );
  };

  // Home-dir candidates in priority order: globalQwenDir/.env, then legacy
  // ~/.qwen/.env (only when QWEN_HOME redirects), then ~/.env.
  //
  // 日本語
  // ホーム側の候補は優先順に globalQwenDir/.env、従来の ~/.qwen/.env
  // （QWEN_HOME が別の場所を指す場合だけ）、~/.env。
  const pushCandidate = (filePath: string): boolean => {
    const normalized = path.normalize(filePath);
    if (
      !seen.has(normalized) &&
      fs.existsSync(filePath) &&
      canUseEnvFile(filePath)
    ) {
      seen.add(normalized);
      found.push(filePath);
      return true;
    }
    return false;
  };

  const pushHomeCandidates = (): void => {
    const candidates = [path.join(globalQwenDir, '.env')];
    if (hasCustomConfigDir) {
      candidates.push(path.join(legacyQwenDir, '.env'));
    }
    candidates.push(path.join(homeDir, '.env'));
    for (const candidate of candidates) {
      pushCandidate(candidate);
    }
  };

  if (path.resolve(startDir) === path.resolve(homeDir)) {
    pushHomeCandidates();
    return found;
  }

  let currentDir = realStartDir;
  let visitedHomeDir = false;
  while (true) {
    if (currentDir === homeDir) {
      visitedHomeDir = true;
      pushHomeCandidates();
      return found;
    } else {
      // Workspace step: prefer .qwen/.env, then plain .env.
      //
      // 日本語
      // ワークスペース側の探索では .qwen/.env を優先し、次に通常の .env を見る。
      const geminiEnvPath = path.join(currentDir, QWEN_DIR, '.env');
      if (pushCandidate(geminiEnvPath)) {
        pushHomeCandidates();
        return found;
      }
      const envPath = path.join(currentDir, '.env');
      if (pushCandidate(envPath)) {
        pushHomeCandidates();
        return found;
      }
    }

    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir || !parentDir) {
      if (!visitedHomeDir) {
        pushHomeCandidates();
      }
      return found;
    }
    currentDir = parentDir;
  }
}

export function setUpCloudShellEnvironment(envFilePath: string | null): void {
  // Special handling for GOOGLE_CLOUD_PROJECT in Cloud Shell:
  // Because GOOGLE_CLOUD_PROJECT in Cloud Shell tracks the project
  // set by the user using "gcloud config set project" we do not want to
  // use its value. So, unless the user overrides GOOGLE_CLOUD_PROJECT in
  // one of the .env files, we set the Cloud Shell-specific default here.
  //
  // 日本語
  // Cloud Shell の GOOGLE_CLOUD_PROJECT の特別処理。
  // Cloud Shell の GOOGLE_CLOUD_PROJECT は、
  // ユーザーが "gcloud config set project" で設定したプロジェクトを追跡する。
  // その値は使わず、ユーザーがいずれかの .env で GOOGLE_CLOUD_PROJECT を上書きしない限り、
  // ここで Cloud Shell 用の既定値を設定する。
  if (envFilePath && fs.existsSync(envFilePath)) {
    const envFileContent = fs.readFileSync(envFilePath);
    const parsedEnv = dotenv.parse(envFileContent);
    if (parsedEnv['GOOGLE_CLOUD_PROJECT']) {
      // .env file takes precedence in Cloud Shell
      //
      // 日本語
      // Cloud Shell では .env ファイルの指定を優先する。
      process.env['GOOGLE_CLOUD_PROJECT'] = parsedEnv['GOOGLE_CLOUD_PROJECT'];
    } else {
      // If not in .env, set to default and override global
      //
      // 日本語
      // .env に指定がなければ、グローバルの値を既定値で上書きする。
      process.env['GOOGLE_CLOUD_PROJECT'] = 'cloudshell-gca';
    }
  } else {
    // If no .env file, set to default and override global
    //
    // 日本語
    // .env ファイルがなければ、グローバルの値を既定値で上書きする。
    process.env['GOOGLE_CLOUD_PROJECT'] = 'cloudshell-gca';
  }
}

function setUpCloudShellEnvironmentInEnv(
  env: NodeJS.ProcessEnv,
  envFiles: readonly ParsedEnvFile[],
): void {
  for (const envFile of envFiles) {
    if (envFile.parsedEnv['GOOGLE_CLOUD_PROJECT']) {
      env['GOOGLE_CLOUD_PROJECT'] = envFile.parsedEnv['GOOGLE_CLOUD_PROJECT'];
      return;
    }
  }

  env['GOOGLE_CLOUD_PROJECT'] = 'cloudshell-gca';
}

interface ParsedEnvFile {
  readonly path: string;
  readonly parsedEnv: Record<string, string>;
  readonly isHomeScopedEnvFile: boolean;
  readonly isQwenScopedEnvFile: boolean;
}

interface ParsedEnvFilesResult {
  readonly files: readonly ParsedEnvFile[];
  readonly readFailed: boolean;
  readonly readFailures: readonly EnvFileReadFailure[];
}

export interface EnvFileReadFailure {
  readonly path: string;
  readonly error: string;
}

/**
 * The parsed `.env` files `loadEnvironment` reads for `startDir` that the
 * workspace rather than the user controls; `null` for one it cannot read.
 *
 * 日本語
 * `loadEnvironment` が `startDir` 用に読む、ユーザーではなくワークスペースが管理する
 * `.env` ファイルの解析結果。読み取れなかったファイルには `null` を使う。
 */
export function readProjectEnvFiles(
  settings: Settings,
  startDir: string,
  workspaceTrusted?: boolean,
): Record<string, Record<string, string> | null> {
  const userLevelPaths = getUserLevelEnvPaths();
  // `hashProjectHooks` hashes this map, and the sandbox mounts only the
  // workspace: an ancestor `.env` the host can read does not exist inside the
  // container, so hashing it made the container-side hash disagree and
  // withheld hooks the host had approved. Keep the map to files the workspace
  // itself owns; `findEnvFiles` still discovers ancestors for the runtime env.
  //
  // 日本語
  // `hashProjectHooks` はこのマップをハッシュ化するが、サンドボックスは
  // ワークスペースだけをマウントする。ホストで読める祖先の `.env` が
  // コンテナ内に存在しないため、そのファイルを含めるとコンテナ側のハッシュと一致せず、
  // ホストで承認したフックが無効になる。マップはワークスペース自身が管理するファイルに限る。
  // 実行時環境のための `findEnvFiles` は、引き続き祖先を探索する。
  let workspaceRoot = path.resolve(startDir);
  try {
    workspaceRoot = fs.realpathSync(workspaceRoot);
  } catch {
    // Match findEnvFiles(): use the resolved path when realpath is unavailable.
    //
    // 日本語
    // findEnvFiles() と同じ扱い。realpath が得られなければ解決済みのパスを使う。
  }
  const isInsideWorkspace = (filePath: string): boolean => {
    let resolved: string;
    try {
      // Resolve the candidate's link target too: a workspace `.env` symlinked
      // outside the workspace is hashed on the host and dangles in the sandbox,
      // which is the same host/container divergence this filter removes.
      //
      // 日本語
      // 候補がシンボリックリンクならその参照先も解決する。ワークスペース外を指す `.env` は、
      // ホストでハッシュ化されてもサンドボックスでリンク切れになる。
      // このフィルターはこのようなホストとコンテナの不一致も防ぐ。
      resolved = fs.realpathSync(filePath);
    } catch {
      return false;
    }
    return isWithinRoot(resolved, workspaceRoot);
  };
  const files: Record<string, Record<string, string> | null> = {};
  for (const file of findEnvFiles(
    settings,
    startDir,
    userLevelPaths,
    workspaceTrusted,
  )) {
    if (userLevelPaths.has(path.normalize(file))) continue;
    if (!isInsideWorkspace(file)) continue;
    try {
      files[file] = dotenv.parse(fs.readFileSync(file, 'utf-8'));
    } catch {
      files[file] = null;
    }
  }
  return files;
}

function parseEnvFiles(
  envFilePaths: readonly string[],
  userLevelPaths: ReadonlySet<string>,
): ParsedEnvFilesResult {
  const files: ParsedEnvFile[] = [];
  const readFailures: EnvFileReadFailure[] = [];

  for (const envFilePath of envFilePaths) {
    try {
      const envFileContent = fs.readFileSync(envFilePath, 'utf-8');
      const parsedEnv = dotenv.parse(envFileContent);
      const normalizedEnvFilePath = path.normalize(envFilePath);
      const isHomeScopedEnvFile = userLevelPaths.has(normalizedEnvFilePath);
      const isQwenScopedEnvFile =
        isHomeScopedEnvFile ||
        path.basename(path.dirname(normalizedEnvFilePath)) === QWEN_DIR;

      files.push({
        path: envFilePath,
        parsedEnv,
        isHomeScopedEnvFile,
        isQwenScopedEnvFile,
      });
    } catch (err) {
      readFailures.push({
        path: envFilePath,
        error: getErrorMessage(err),
      });
    }
  }

  return { files, readFailed: readFailures.length > 0, readFailures };
}

function canApplyParsedEnvKey(
  envFile: ParsedEnvFile,
  key: string,
  excludedVars: readonly string[],
  options: { readonly reload?: boolean } = {},
): boolean {
  if (!Object.hasOwn(envFile.parsedEnv, key)) return false;
  // Loader-affecting keys are rejected on every .env application path — the
  // initial load included — not just reloads. The daemon process hosts every
  // workspace, so an initial load writing them into process.env would
  // repopulate the slots scrubInheritedLoaderEnv() emptied and reopen the
  // #8653 cross-workspace vector.
  //
  // 日本語
  // ローダーに影響するキーは、再読み込みに限らず、初回を含め
  // .env を適用するすべての経路で拒否する。デーモンのプロセスは全ワークスペースを扱うため、
  // 初回読み込みで process.env に書き込むと、scrubInheritedLoaderEnv() が除いた
  // 変数が再設定され、
  // #8653 のワークスペースをまたぐ問題が再発する。
  if (isLoaderEnvKey(key)) return false;
  // Launcher→child provenance markers are fixed constants, so unlike the
  // hardcoded project tier they are rejected at every scope — a home `.env`
  // must not be able to forge sandbox or Conversations runtime state either.
  //
  // 日本語
  // ランチャーから子へ伝える出所マーカーは固定の定数。プロジェクト向けのハードコード済み条件とは異なり、
  // すべてのスコープで拒否する。ホームの `.env` でも、
  // サンドボックスや Conversations の実行状態を偽装できないようにする。
  if (isPrivateProvenanceEnvKey(key)) return false;
  if (options.reload && isReloadExcludedKey(key)) return false;
  if (!envFile.isHomeScopedEnvFile && isHardcodedProjectEnvExclusion(key)) {
    return false;
  }
  return envFile.isQwenScopedEnvFile || !excludedVars.includes(key);
}

export interface RuntimeEnvironmentSnapshot {
  readonly effectiveEnv: Readonly<NodeJS.ProcessEnv>;
  readonly overlayKeys: readonly string[];
  readonly envFilePaths: readonly string[];
  readonly envFileReadFailed: boolean;
  readonly envFileReadFailures: readonly EnvFileReadFailure[];
}

function isEffectivelyUnset(env: NodeJS.ProcessEnv, key: string): boolean {
  const existingValue = env[key];
  return !Object.hasOwn(env, key) || existingValue === '';
}

function setRuntimeEnvIfUnset(
  env: NodeJS.ProcessEnv,
  key: string,
  value: string,
): void {
  if (isEffectivelyUnset(env, key)) {
    env[key] = value;
  }
}

function reportRejectedSettingsEnv(
  env: Record<string, unknown>,
  startDir: string,
): void {
  const source = `settings.env (${startDir})`;
  reportRejectedLoaderKeys(source, Object.keys(env));
  if (
    Object.entries(env).some(
      ([key, value]) =>
        key.toUpperCase() === 'QWEN_AGENT_EXECUTION_BACKEND' &&
        typeof value === 'string' &&
        value.trim() !== '',
    )
  ) {
    writeStderrLineSafe(
      `qwen: ${source} cannot set QWEN_AGENT_EXECUTION_BACKEND; ignored. Export it in the launch environment instead.`,
    );
  }
  // The publishing coordinates are excluded at every settings scope: the
  // merged map carries a workspace entry indistinguishably from an operator
  // one, and only the operator may choose where evidence is published. Say so
  // instead of dropping the entry silently, and name the channel that works.
  //
  // 日本語
  // 公開先の設定は、すべての設定スコープから除外する。
  // マージ済みのマップではワークスペース由来と運用者由来を区別できず、
  // 証拠の公開先を選べるのは運用者だけ。黙って項目を捨てず、
  // 設定できない理由と、指定できる経路を通知する。
  for (const [setting, key] of Object.entries(VERIFY_PR_COORDINATE_ENV)) {
    // The gate that drops the entry folds case (Windows env lookup does), so
    // an exact-spelling lookup here would stay silent for the spellings it
    // rejects. Report whichever spelling was actually written.
    //
    // 日本語
    // 項目を除外する判定は Windows の環境変数検索と同じく、大文字と小文字を区別しない。
    // ここで完全一致だけを探すと、拒否した表記違いには診断が出ない。
    // 実際に書かれていた表記を報告する。
    const entry = Object.entries(env).find(
      ([candidate, value]) =>
        candidate.toUpperCase() === key &&
        typeof value === 'string' &&
        value.trim() !== '',
    );
    if (!entry) continue;
    writeStderrLineSafe(
      `qwen: ${source} cannot set ${entry[0]}; ignored. Set verifyPr.${setting} at user scope in settings.json, or export it in the launch environment.`,
    );
  }
  // The loop-rollout switches are operator-only. The merged settings.env map
  // carries a workspace entry indistinguishably from an operator one, so they
  // are dropped at every settings scope (a home-scoped .env still applies).
  // Say so instead of dropping the entry silently, and name the channel that
  // works. The gate folds case, so report whichever spelling was written.
  //
  // 日本語
  // ループの段階的な有効化を制御するスイッチは運用者専用。
  // マージ済みの settings.env マップでは、ワークスペースと運用者の項目を区別できない。
  // そのため、すべての設定スコープから除外する。ホームスコープの .env は引き続き適用する。
  // 黙って項目を捨てず、設定に使える経路を示す。
  // 判定は大文字と小文字を区別しないので、実際に書かれた表記を報告する。
  for (const key of [
    'QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP',
    'QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP',
  ]) {
    const entry = Object.entries(env).find(
      ([candidate, value]) =>
        candidate.toUpperCase() === key &&
        typeof value === 'string' &&
        value.trim() !== '',
    );
    if (!entry) continue;
    writeStderrLineSafe(
      `qwen: ${source} cannot set ${entry[0]}; ignored. Export it in the launch environment instead.`,
    );
  }
}

export function buildRuntimeEnvironment(
  settings: Settings,
  startDir: string = process.cwd(),
  baseEnv: Readonly<NodeJS.ProcessEnv> = process.env,
  workspaceTrusted?: boolean,
): RuntimeEnvironmentSnapshot {
  const userLevelPaths = getUserLevelEnvPaths();
  const envFilePaths = findEnvFiles(
    settings,
    startDir,
    userLevelPaths,
    workspaceTrusted,
  );
  const parsedEnvFiles = parseEnvFiles(envFilePaths, userLevelPaths);
  const effectiveEnv: NodeJS.ProcessEnv = { ...baseEnv };

  if (baseEnv['CLOUD_SHELL'] === 'true') {
    setUpCloudShellEnvironmentInEnv(effectiveEnv, parsedEnvFiles.files);
  }

  for (const envFile of parsedEnvFiles.files) {
    const excludedVars =
      settings?.advanced?.excludedEnvVars || DEFAULT_EXCLUDED_ENV_VARS;
    for (const key in envFile.parsedEnv) {
      if (!canApplyParsedEnvKey(envFile, key, excludedVars, { reload: true })) {
        continue;
      }
      setRuntimeEnvIfUnset(effectiveEnv, key, envFile.parsedEnv[key]!);
    }
    // The daemon reaches per-workspace .env files only through this loop
    // (its loadSettings calls pass skipLoadEnvironment), so the rejection
    // report must fire here too or it vanishes for those workspaces.
    //
    // 日本語
    // デーモンがワークスペースごとの .env ファイルを扱うのはこのループだけ。
    // loadSettings に skipLoadEnvironment を渡すので、
    // ここでも拒否を通知しなければ、そのワークスペースでは通知が消える。
    reportRejectedLoaderKeys(
      `.env file ${envFile.path}`,
      Object.keys(envFile.parsedEnv),
    );
  }

  if (settings.env) {
    const excludedVars =
      settings?.advanced?.excludedEnvVars || DEFAULT_EXCLUDED_ENV_VARS;
    for (const [key, value] of Object.entries(settings.env)) {
      if (isLoaderEnvKey(key)) continue;
      if (isReloadExcludedKey(key)) continue;
      if (isHardcodedProjectEnvExclusion(key)) continue;
      if (excludedVars.includes(key)) continue;
      if (typeof value !== 'string') continue;
      setRuntimeEnvIfUnset(effectiveEnv, key, value);
    }
    reportRejectedSettingsEnv(settings.env, startDir);
  }

  const overlayKeys = Object.keys(effectiveEnv)
    .filter((key) => effectiveEnv[key] !== baseEnv[key])
    .sort();
  return {
    effectiveEnv: Object.freeze({ ...effectiveEnv }),
    overlayKeys: Object.freeze(overlayKeys),
    envFilePaths: Object.freeze([...envFilePaths]),
    envFileReadFailed: parsedEnvFiles.readFailed,
    envFileReadFailures: Object.freeze([...parsedEnvFiles.readFailures]),
  };
}

/**
 * Loads environment variables from .env files and settings.env.
 *
 * Priority order (highest to lowest):
 * 1. CLI flags
 * 2. process.env (system/export/inline environment variables)
 * 3. .env files (no-override mode)
 * 4. settings.env (no-override mode)
 * 5. defaults
 *
 * 日本語
 * .env ファイルと settings.env から環境変数を読み込む。
 * 優先度は高い順に以下のとおり。
 * 1. CLI フラグ
 * 2. process.env（システム、エクスポート、コマンドに直接指定した環境変数）
 * 3. .env ファイル（既存の値は上書きしない）
 * 4. settings.env（既存の値は上書きしない）
 * 5. 既定値
 */
export function loadEnvironment(
  settings: Settings,
  startDir: string = process.cwd(),
): void {
  captureEnvironmentBeforeLoad();
  rememberRequestTimeEnvKeys(settings);
  const userLevelPaths = getUserLevelEnvPaths();
  const envFilePaths = findEnvFiles(settings, startDir, userLevelPaths);
  const parsedEnvFiles = parseEnvFiles(envFilePaths, userLevelPaths);

  // Cloud Shell environment variable handling
  //
  // 日本語
  // Cloud Shell の環境変数の処理
  if (process.env['CLOUD_SHELL'] === 'true') {
    setUpCloudShellEnvironmentInEnv(process.env, parsedEnvFiles.files);
  }

  // Step 1: Load from .env files (higher priority than settings.env)
  // Only set if not already present in process.env (no-override mode)
  //
  // 日本語
  // 手順 1。.env ファイルから読み込む。settings.env より優先する。
  // process.env にまだなければ設定する。既存の値は上書きしない。
  for (const envFile of parsedEnvFiles.files) {
    const excludedVars =
      settings?.advanced?.excludedEnvVars || DEFAULT_EXCLUDED_ENV_VARS;
    // homeScoped: `.env` lives under the user's home Qwen dir or `~/.env` —
    //   only these may set QWEN_HOME / QWEN_RUNTIME_DIR.
    // qwenScoped: any `.env` whose immediate parent is `.qwen` (including
    //   `<repo>/.qwen/.env`) — exempt from the user `excludedEnvVars` list.
    //
    // 日本語
    // homeScoped はユーザーのホームにある Qwen ディレクトリの `.env` または `~/.env`。
    // QWEN_HOME と QWEN_RUNTIME_DIR を設定できるのはこれらだけ。
    // qwenScoped は親が直接 `.qwen` であるすべての `.env`。
    // `<repo>/.qwen/.env` も含み、ユーザーの `excludedEnvVars` リストの対象から外す。
    for (const key in envFile.parsedEnv) {
      if (!canApplyParsedEnvKey(envFile, key, excludedVars)) continue;

      const existingValue = process.env[key];
      const isEffectivelyUnset =
        !Object.hasOwn(process.env, key) ||
        (existingValue === '' && !keepsEmptyHomeEnvValue(key));
      if (isEffectivelyUnset) {
        process.env[key] = envFile.parsedEnv[key];
        dotEnvSourcedKeys.add(key);
      }
      // Seed snapshot with ALL parsed keys (not just written ones)
      // so child processes can detect deletions on first reload.
      //
      // 日本語
      // 書き込んだキーだけでなく、解析したキーをすべてスナップショットに入れる。
      // これにより子プロセスが最初の再読み込みで削除を検出できる。
      if (!lastReloadSnapshotSeeded && !lastReloadSnapshot.has(key)) {
        lastReloadSnapshot.set(key, envFile.parsedEnv[key]!);
      }
    }
    reportRejectedLoaderKeys(
      `.env file ${envFile.path}`,
      Object.keys(envFile.parsedEnv),
    );
  }

  // Step 2: settings.env fallback (lowest priority, no-override).
  // Storage-routing vars must never come from settings.json — a workspace
  // settings.json could otherwise redirect global state after path bootstrap.
  //
  // 日本語
  // 手順 2。代わりに settings.env を使う。優先度は最も低く、既存値は上書きしない。
  // ストレージの参照先を決める変数は settings.json から取得しない。
  // 取得するとワークスペースの settings.json が、パスの初期化後にグローバル状態の場所を変えられる。
  if (settings.env) {
    for (const [key, value] of Object.entries(settings.env)) {
      if (isLoaderEnvKey(key)) {
        continue;
      }
      if (isReloadExcludedKey(key)) {
        continue;
      }
      if (isHardcodedProjectEnvExclusion(key)) {
        continue;
      }
      // Allow settings.env to fill in when process.env has the key but its
      // value is empty string — an empty export (e.g. `DASHSCOPE_API_KEY=`
      // in a Docker env file) is functionally missing yet blocks the normal
      // no-override check because Object.hasOwn returns true.
      //
      // 日本語
      // process.env にキーがあっても、値が空文字列なら settings.env で補えるようにする。
      // Docker の環境変数ファイルの `DASHSCOPE_API_KEY=` など、空の値をエクスポートしても
      // 値を指定していないのと同じ。一方 Object.hasOwn は true を返すため、
      // 通常の上書き防止チェックでは補えなくなる。
      const existingValue = process.env[key];
      const isEffectivelyUnset =
        !Object.hasOwn(process.env, key) || existingValue === '';
      if (isEffectivelyUnset && typeof value === 'string') {
        process.env[key] = value;
        settingsEnvSourcedKeys.add(key);
      }
      if (
        !lastReloadSnapshotSeeded &&
        typeof value === 'string' &&
        !lastReloadSnapshot.has(key)
      ) {
        lastReloadSnapshot.set(key, value);
      }
    }
    reportRejectedSettingsEnv(settings.env, startDir);
  }
  lastReloadSnapshotSeeded = true;
  Object.assign(process.env, getRelaunchEnvProvenance());
  publishPendingCompileCache();
}

export interface EnvReloadResult {
  updatedKeys: string[];
  removedKeys: string[];
  envFileReadFailed?: boolean;
}

export interface EnvReloadOptions {
  failClosedOnEnvFileReadError?: boolean;
}

/**
 * Only keys previously set by loadEnvironment() are overwritten;
 * shell-exported variables are never touched.
 * Fully synchronous — no TOCTOU window between delete and re-add.
 *
 * 日本語
 * 以前に loadEnvironment() が設定したキーだけを上書きする。
 * シェルでエクスポートした変数には触れない。
 * すべて同期処理なので、削除と再追加の間に TOCTOU の競合は起きない。
 */
export function reloadEnvironment(
  settings: Settings,
  workspaceCwd: string,
  workspaceTrusted?: boolean,
  options: EnvReloadOptions = {},
): EnvReloadResult {
  const userLevelPaths = getUserLevelEnvPaths();
  const envFilePaths = findEnvFiles(
    settings,
    workspaceCwd,
    userLevelPaths,
    workspaceTrusted,
  );
  const parsedEnvFiles = parseEnvFiles(envFilePaths, userLevelPaths);

  if (parsedEnvFiles.readFailed && options.failClosedOnEnvFileReadError) {
    return {
      updatedKeys: [],
      removedKeys: [],
      envFileReadFailed: true,
    };
  }

  if (process.env['CLOUD_SHELL'] === 'true') {
    setUpCloudShellEnvironmentInEnv(process.env, parsedEnvFiles.files);
  }

  // Build the set of new keys from .env (higher priority) + settings.env
  //
  // 日本語
  // .env（高い優先度）と settings.env を使って新しいキーの集合を作る。
  const dotEnvReadFailed = parsedEnvFiles.readFailed;
  const newDotEnvKeys = new Map<string, string>();
  const newSettingsEnvKeys = new Map<string, string>();

  for (const envFile of parsedEnvFiles.files) {
    const excludedVars =
      settings?.advanced?.excludedEnvVars || DEFAULT_EXCLUDED_ENV_VARS;
    for (const key in envFile.parsedEnv) {
      if (!canApplyParsedEnvKey(envFile, key, excludedVars, { reload: true })) {
        continue;
      }
      if (!newDotEnvKeys.has(key)) {
        newDotEnvKeys.set(key, envFile.parsedEnv[key]!);
      }
    }
    reportRejectedLoaderKeys(
      `.env file ${envFile.path}`,
      Object.keys(envFile.parsedEnv),
    );
  }

  if (settings.env) {
    for (const [key, value] of Object.entries(settings.env)) {
      if (isLoaderEnvKey(key)) continue;
      if (isReloadExcludedKey(key)) continue;
      if (isHardcodedProjectEnvExclusion(key)) continue;
      if (typeof value !== 'string') continue;
      const dotEnvValue = newDotEnvKeys.get(key);
      if (dotEnvValue !== undefined && dotEnvValue !== '') continue;
      // When .env read failed, use the snapshot as the shadow set so
      // settings.env keys that were previously shadowed by .env don't
      // accidentally overwrite the still-live .env values in process.env.
      //
      // 日本語
      // .env の読み取りに失敗した場合は、既存の .env のキーを示す集合としてスナップショットを使う。
      // これにより、それまで .env の値が優先されていたキーを
      // settings.env で上書きし、process.env に残る .env の値を失うのを防ぐ。
      if (dotEnvReadFailed && lastReloadSnapshot.has(key)) continue;
      newSettingsEnvKeys.set(key, value);
    }
    reportRejectedSettingsEnv(settings.env, workspaceCwd);
  }

  // Union of all new keys
  //
  // 日本語
  // 新しいキーすべての和集合。
  const allNewKeys = new Set([
    ...newDotEnvKeys.keys(),
    ...newSettingsEnvKeys.keys(),
  ]);

  const updatedKeys: string[] = [];
  const removedKeys: string[] = [];

  // Delete keys previously known (from tracking Sets OR the boot snapshot)
  // that are no longer in any source file. The snapshot covers keys that
  // ACP children inherited from the daemon without tracking.
  // Skip deletion entirely if the .env file became unreadable — treat as
  // transient I/O failure rather than intentional key removal.
  //
  // 日本語
  // 追跡用の Set または起動時のスナップショットにあったキーのうち、
  // どのファイルにもなくなったキーを削除する。スナップショットは、
  // ACP の子が追跡なしにデーモンから継承したキーを補う。
  // .env が読めなくなった場合は削除をすべて省く。
  // 意図的にキーを消した場合ではなく、一時的な入出力の失敗とみなす。
  if (!dotEnvReadFailed) {
    const previouslyKnown = new Set([
      ...lastReloadSnapshot.keys(),
      ...dotEnvSourcedKeys,
      ...settingsEnvSourcedKeys,
    ]);
    for (const key of previouslyKnown) {
      if (!allNewKeys.has(key) && !isReloadExcludedKey(key)) {
        delete process.env[key];
        inheritedDotEnvKeys.delete(key);
        inheritedSettingsEnvKeys.delete(key);
        removedKeys.push(key);
      }
    }
  }

  // Force-write all source keys. RELOAD_EXCLUDED_KEYS are already filtered
  // at parse time so dangerous keys (PATH, HOME, etc.) never reach here.
  // This unconditional write is necessary because ACP children inherit
  // daemon env without tracking, so the tracking-based guard would miss them.
  //
  // 日本語
  // 元のファイルにあるキーをすべて強制的に書き込む。RELOAD_EXCLUDED_KEYS は解析時に除外済みなので、
  // PATH、HOME など、上書きすると危険なキーはここに届かない。
  // ACP の子はデーモンの環境変数を追跡なしに継承するため、無条件に書き込む必要がある。
  // 追跡情報だけで判定すると、これらの値を見落とす。
  for (const [key, value] of newDotEnvKeys) {
    if (value === '' && newSettingsEnvKeys.has(key)) continue;
    if (process.env[key] !== value) {
      updatedKeys.push(key);
    }
    process.env[key] = value;
  }
  for (const [key, value] of newSettingsEnvKeys) {
    if (process.env[key] !== value) {
      updatedKeys.push(key);
    }
    process.env[key] = value;
  }

  // Frozen values and values retained after an I/O failure keep their provenance.
  //
  // 日本語
  // 起動時の値を固定したものと、入出力の失敗後に保持した値には、出所の情報も残す。
  if (!dotEnvReadFailed) {
    for (const sources of [dotEnvSourcedKeys, settingsEnvSourcedKeys]) {
      for (const key of sources) {
        if (!isReloadExcludedKey(key)) sources.delete(key);
      }
    }
    lastReloadSnapshot.clear();
    for (const [key, value] of newDotEnvKeys) {
      lastReloadSnapshot.set(key, value);
    }
    for (const [key, value] of newSettingsEnvKeys) {
      lastReloadSnapshot.set(key, value);
    }
  }
  for (const key of newDotEnvKeys.keys()) {
    dotEnvSourcedKeys.add(key);
  }
  for (const key of newSettingsEnvKeys.keys()) {
    settingsEnvSourcedKeys.add(key);
  }
  Object.assign(process.env, getRelaunchEnvProvenance());

  return {
    updatedKeys,
    removedKeys,
    ...(dotEnvReadFailed ? { envFileReadFailed: true } : {}),
  };
}
