/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` の高速起動経路（fast path）向けの「軽量な設定ローダー」。
// 通常の CLI 起動では config/settings.ts の loadSettings() が全設定を読み込むが、デーモン起動を
// 速くするため、serve に必要な一部のキー（env / general / advanced / security / tools /
// context / policy / serve）だけを system・system-defaults・user・workspace の各
// settings.json から直接読み、マージして返す。あわせて .env ファイルの読み込みも行う。
// - 主な呼び出し元: packages/cli/src/serve/fast-path.ts（起動前の設定・環境読み込み）、
//   packages/cli/src/serve/run-qwen-serve.ts（boundWorkspace の設定、チャネル設定、
//   consumeServeFastPathRejectedLoaderKeys による拒否キーのログ出力）。
// - 本来のローダー（config/settings.ts、config/environment.ts）の挙動を「鏡写し（mirror）」
//   するように書かれており、フォルダー信頼（folder trust）、除外環境変数、旧 v1 形式キーの
//   扱いなどを揃えている。挙動がずれると serve と対話 CLI で結果が変わるので注意。
// - セキュリティ要点: ローダーに影響する環境変数（isLoaderEnvKey）は process.env に入れない、
//   workspace の settings.json からは運用者専用キー（serve.tokenQr 等）を採用しない。

import {
  readOperatorSandboxSettings,
  stripUtf8Bom,
} from '../config/execution-sandbox-settings.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as dotenv from 'dotenv';
import stripJsonComments from 'strip-json-comments';
import { V1_INDICATOR_KEYS } from '../config/migration/versions/v1-to-v2-shared.js';
import {
  DEFAULT_EXCLUDED_ENV_VARS,
  HOME_ENV_BOOTSTRAP_KEYS,
  isHardcodedProjectEnvExclusion,
  isLoaderEnvKey,
  isPrivateProvenanceEnvKey,
  keepsEmptyHomeEnvValue,
  reportRejectedLoaderKeys,
} from '../config/shared-env-keys.js';
import {
  getGlobalQwenDirLite,
  getSystemDefaultsPath,
  getSystemSettingsPath,
  SETTINGS_DIRECTORY_NAME,
} from '../config/storage-paths-lite.js';
import { getPathComparisonVariants } from '../config/path-comparison.js';
import {
  buildTrustPrecedenceRules,
  resolveTrustDecision,
  type TrustPrecedenceRule,
} from '../config/trust-precedence.js';
import { publishPendingCompileCache } from '../config/compile-cache.js';
import { captureEnvironmentBeforeLoad } from '../config/environment-snapshot.js';
import type { Settings } from '../config/settingsSchema.js';
import { resolveEnvVarsInObject } from '@qwen-code/qwen-code-core/envVarResolver';

// 【補足】`Pick<T, K>` は型 T から指定キーだけを抜き出すユーティリティ型、`NonNullable<T>` は
// undefined/null を除いた型。ServeFastPathPolicyInput は「同じキーを持つが値は未検証（unknown）」
// というマップ型（mapped type）で、検証は消費側に任せるためにこうしている。
type ServeFastPathPolicy = Pick<
  NonNullable<Settings['policy']>,
  'consensusQuorum' | 'permissionStrategy'
>;
type ServeFastPathPolicyInput = {
  [Key in keyof ServeFastPathPolicy]?: unknown;
};
export type ServeFastPathSettings = Pick<
  Settings,
  'advanced' | 'context' | 'env' | 'security' | 'tools'
> & {
  general?: Pick<
    NonNullable<Settings['general']>,
    'chatRecording' | 'language'
  >;
  policy?: ServeFastPathPolicyInput;
  serve?: {
    channels?: unknown;
    tokenQr?: unknown;
    maxSessions?: unknown;
    sessionPrWatch?: unknown;
  };
  /**
   * Report-only: keys a workspace settings file set that only
   * operator-owned scopes may set (`serve.tokenQr`, `serve.maxSessions` and
   * `serve.sessionPrWatch` are the restricted keys this reader would
   * otherwise honor). The values never enter the summary; the serve boot
   * names the drop on stderr, matching the warning the interactive CLI
   * raises through getSettingsWarnings.
   *
   * 日本語
   * 報告専用: ワークスペースの設定ファイルが設定していたが、運用者（operator）が所有する
   * スコープでしか設定できないキーの一覧（このリーダーが本来採用するキーのうち、制限付きなのは
   * `serve.tokenQr`、`serve.maxSessions`、`serve.sessionPrWatch`）。値そのものは要約に
   * 一切入らない。serve の起動処理が stderr に「破棄した」と名前を出し、対話 CLI が
   * getSettingsWarnings で出す警告と揃える。
   */
  ignoredWorkspaceKeys?: string[];
};
// 【補足】モジュールレベルの状態（Java の static フィールドに相当）。
// - homeEnvBootstrapped: ホームの .env からの初期読み込みを一度だけ行うためのラッチ
// - cachedTrustedFolders*: trustedFolders.json の解析結果キャッシュ（パスが変わったら再読込）
const V2_SETTINGS_VERSION = 2;
type CachedTrustRule = TrustPrecedenceRule<string>;
let homeEnvBootstrapped = false;
let cachedTrustedFoldersPath: string | undefined;
let cachedTrustedFolderRules: CachedTrustRule[] | undefined;

function getTrustedFoldersPathFastPath(): string {
  return (
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] ??
    path.join(getGlobalQwenDirLite(), 'trustedFolders.json')
  );
}

// 【補足】「ユーザーレベル」とみなす .env のパス集合（~/.env、グローバル Qwen ディレクトリの .env、
// ~/.qwen/.env）。これらはフォルダー信頼の判定なしで常に読み込み対象になる。
function getUserLevelEnvPathsFastPath(): Set<string> {
  const homeDir = os.homedir();
  const globalQwenDir = getGlobalQwenDirLite();
  return new Set([
    path.normalize(path.join(homeDir, '.env')),
    path.normalize(path.join(globalQwenDir, '.env')),
    path.normalize(path.join(homeDir, SETTINGS_DIRECTORY_NAME, '.env')),
  ]);
}

// 【補足】設定ファイルの場所そのものを決める環境変数（HOME_ENV_BOOTSTRAP_KEYS。例: QWEN_HOME）を、
// 設定読み込みより前にホームの .env から process.env に取り込む（一度だけ実行）。
// 手順:
// 1. 対象キーが全部すでに process.env にあれば何もしない
// 2. 現在のグローバル Qwen ディレクトリの .env を読む（QWEN_HOME 未設定なら親ディレクトリの .env も）
// 3. .env で QWEN_HOME が新たに見つかりディレクトリが変わったら、その新ディレクトリの .env も読む
// 呼び出し元: fast-path.ts と run-qwen-serve.ts、および本ファイルの loadServeFastPathSettings()。
export function preResolveServeFastPathHomeEnvOverrides(): void {
  if (homeEnvBootstrapped) return;
  homeEnvBootstrapped = true;

  if (HOME_ENV_BOOTSTRAP_KEYS.every((key) => process.env[key])) {
    return;
  }

  const initialQwenHome = process.env['QWEN_HOME'];
  const initialQwenDir = getGlobalQwenDirLite();
  readHomeEnvIntoFastPath(path.join(initialQwenDir, '.env'));
  if (!initialQwenHome) {
    readHomeEnvIntoFastPath(path.join(path.dirname(initialQwenDir), '.env'));
  }

  const discoveredQwenHome = process.env['QWEN_HOME'];
  if (discoveredQwenHome && discoveredQwenHome !== initialQwenHome) {
    const discoveredDir = getGlobalQwenDirLite();
    if (discoveredDir !== initialQwenDir) {
      readHomeEnvIntoFastPath(path.join(discoveredDir, '.env'));
    }
  }
}

// 【補足】指定の .env を解析し、ブートストラップ対象キーのうち process.env に未設定のものだけを
// 書き込む（既存の環境変数は上書きしない）。空文字列を保持すべきキーは keepsEmptyHomeEnvValue で判定。
function readHomeEnvIntoFastPath(file: string): void {
  if (!fs.existsSync(file)) return;
  try {
    const parsed = dotenv.parse(fs.readFileSync(file, 'utf8'));
    for (const key of HOME_ENV_BOOTSTRAP_KEYS) {
      if (
        (parsed[key] ||
          (keepsEmptyHomeEnvValue(key) && parsed[key] !== undefined)) &&
        !Object.hasOwn(process.env, key)
      ) {
        process.env[key] = parsed[key];
      }
    }
  } catch {
    // Match dotenv quiet-mode behavior used by the full environment loader.
    // 完全版の環境ローダーが使う dotenv の quiet モード（エラーを黙って無視）の挙動に合わせる。
  }
}

/** Test-only: reset the home-env bootstrap latch. （テスト専用。ホームの環境変数を初期化済みとするフラグをリセットする。） */
export function resetServeFastPathHomeEnvBootstrapForTesting(): void {
  homeEnvBootstrapped = false;
  cachedTrustedFoldersPath = undefined;
  cachedTrustedFolderRules = undefined;
}

// 【補足】settings.json 内の `$VAR` 参照を展開するときの補助変数表を作る。ホームの .env にあって
// process.env に無いキーを集める（process.env にあるものはそちらが優先されるので不要）。
// `??=` は「左辺が null/undefined のときだけ代入」で、先に見つかった候補を優先している。
function getHomeEnvFallbackVarsFastPath(): Record<string, string> {
  const globalQwenDir = getGlobalQwenDirLite();
  const candidates = [path.join(globalQwenDir, '.env')];
  if (!process.env['QWEN_HOME']) {
    candidates.push(path.join(path.dirname(globalQwenDir), '.env'));
  }

  const result: Record<string, string> = {};
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const parsed = dotenv.parse(fs.readFileSync(candidate, 'utf8'));
      for (const key in parsed) {
        if (Object.hasOwn(parsed, key) && !Object.hasOwn(process.env, key)) {
          result[key] ??= parsed[key]!;
        }
      }
    } catch {
      // Ignore home .env read failures on the fast path; full loader reports.
      // 高速経路ではホームの .env の読み込み失敗を無視する。報告は完全版ローダーが行う。
    }
  }
  return result;
}

// 【補足】読み込むべき .env ファイルを探す（config/environment.ts の findEnvFiles() と同じ規則）。
// 手順:
// 1. 起動ディレクトリを realpath で正規化し、そこから親へ向かって 1 階層ずつ遡る
// 2. 各階層で `.qwen/.env` → `.env` の順に探し、最初に見つかった（かつ使用可の）ものを採用
// 3. 見つかった時点、またはホームディレクトリ到達時、ルート到達時に、ホーム側の候補
//    （グローバル Qwen ディレクトリ、旧 ~/.qwen、~/.env）を追加して終了
// 使用可否（canUseEnvFile）: ユーザーレベルの .env は常に可。それ以外はワークスペースが
// 信頼されている場合のみ可で、さらにその祖先ディレクトリに明示的な「信頼しない」規則があれば不可。
// 戻り値は優先度順の .env パス配列（先頭が最優先。process.env に未設定のキーだけ書くため）。
function findEnvFilesFastPath(
  settings: ServeFastPathSettings,
  startDir: string,
  userLevelPaths: Set<string> = getUserLevelEnvPathsFastPath(),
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
  const globalQwenDir = getGlobalQwenDirLite();
  const legacyQwenDir = path.normalize(
    path.join(homeDir, SETTINGS_DIRECTORY_NAME),
  );
  const hasCustomConfigDir = path.normalize(globalQwenDir) !== legacyQwenDir;
  const found: string[] = [];
  const seen = new Set<string>();

  // Mirror findEnvFiles() in config/environment.ts: decide trust once for the
  // workspace, then only reject an ancestor that carries its own explicit
  // untrusted rule. Re-resolving per ancestor would drop every .env above a
  // TRUST_FOLDER rule — and on this path the value would also never reach the
  // daemon's frozen base environment.
  //
  // 日本語
  // config/environment.ts の findEnvFiles() と同じ挙動にする: 信頼の判定はワークスペースに対して
  // 一度だけ行い、その後は「自分自身に明示的な untrusted 規則を持つ祖先」だけを拒否する。
  // 祖先ごとに判定し直すと TRUST_FOLDER 規則より上にあるすべての .env が落ちてしまい、
  // しかもこの経路ではその値がデーモンの凍結されたベース環境に決して届かなくなる。
  // 【補足】isWorkspaceTrustedFastPath() は true / false / undefined（規則なし）の 3 値を返す。
  // ここでは `=== true`（明示的に信頼）だけを信頼扱いにし、祖先の判定では `!== false`
  // （明示的に拒否されていなければ可）としている。
  const workspaceIsTrusted =
    isWorkspaceTrustedFastPath(settings, realStartDir) === true;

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
    return isWorkspaceTrustedFastPath(settings, workspaceDir) !== false;
  };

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

  let currentDir = realStartDir;
  let visitedHomeDir = false;
  while (true) {
    if (currentDir === homeDir) {
      visitedHomeDir = true;
      pushHomeCandidates();
      return found;
    } else {
      const qwenEnvPath = path.join(
        currentDir,
        SETTINGS_DIRECTORY_NAME,
        '.env',
      );
      if (pushCandidate(qwenEnvPath)) {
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

// 【補足】Google Cloud Shell 上（CLOUD_SHELL=true）での特別扱い。.env に GOOGLE_CLOUD_PROJECT が
// あればそれを、なければ既定値 'cloudshell-gca' を process.env に設定する
// （完全版ローダー config/environment.ts の同名処理を鏡写ししたもの）。
function setUpCloudShellEnvironmentFromFilesFastPath(
  envFilePaths: readonly string[],
): void {
  for (const envFilePath of envFilePaths) {
    if (!fs.existsSync(envFilePath)) continue;
    const parsedEnv = dotenv.parse(fs.readFileSync(envFilePath));
    if (parsedEnv['GOOGLE_CLOUD_PROJECT']) {
      process.env['GOOGLE_CLOUD_PROJECT'] = parsedEnv['GOOGLE_CLOUD_PROJECT'];
      return;
    }
  }
  process.env['GOOGLE_CLOUD_PROJECT'] = 'cloudshell-gca';
}

// Loader-affecting keys must never enter process.env here: this fast path
// runs before runQwenServeImpl freezes daemonRuntimeBaseEnv, so anything it
// writes is baked into the base env distributed to every workspace's session
// subprocesses — the exact #8653 vector the daemon-side scrub closes.
// Rejected keys are stashed for the daemon to persist via
// consumeServeFastPathRejectedLoaderKeys() once its durable log exists.
//
// The declaration sits above its writers: this module is imported early in
// the CLI bootstrap, and a future import cycle that reaches a writer during
// module evaluation must not hit a TDZ ReferenceError.
//
// 日本語
// ローダーに影響するキー（loader-affecting keys）は、ここで決して process.env に入れてはならない。
// この高速経路は runQwenServeImpl が daemonRuntimeBaseEnv を凍結する前に動くため、ここで書いた
// ものはすべて、各ワークスペースのセッション子プロセスに配られるベース環境に焼き込まれる。
// これはまさにデーモン側の除去処理（scrub）が塞いでいる #8653 の攻撃経路である。
// 拒否したキーは退避しておき、デーモンが永続ログを用意できた時点で
// consumeServeFastPathRejectedLoaderKeys() 経由で記録する。
//
// 宣言を書き込み側の関数より上に置いている理由: このモジュールは CLI の起動処理の早い段階で
// import されるため、将来 import の循環が生じてモジュール評価中に書き込み側が呼ばれても、
// TDZ（Temporal Dead Zone: let/const の宣言前アクセス）の ReferenceError にならないようにする。
let serveFastPathRejectedLoaderKeys: readonly string[] = [];

// 【補足】見つかった .env と settings.env を process.env に反映する。
// - 既に process.env にあるキーは上書きしない（シェルで設定された値が最優先）
// - ローダー関連キー・非公開の来歴マーカーはどのスコープでも拒否
// - プロジェクトの .env では固定の除外キー（isHardcodedProjectEnvExclusion）を拒否
// - Qwen スコープ外の .env では advanced.excludedEnvVars（既定 DEFAULT_EXCLUDED_ENV_VARS）を除外
// 呼び出し元: fast-path.ts（loadServeFastPathSettings の結果を渡す）。

export function loadServeFastPathEnvironment(
  settings: ServeFastPathSettings,
  startDir: string = process.cwd(),
): void {
  captureEnvironmentBeforeLoad();
  const userLevelPaths = getUserLevelEnvPathsFastPath();
  const envFilePaths = findEnvFilesFastPath(settings, startDir, userLevelPaths);
  const rejectedLoaderKeys: string[] = [];

  if (process.env['CLOUD_SHELL'] === 'true') {
    setUpCloudShellEnvironmentFromFilesFastPath(envFilePaths);
  }

  for (const envFilePath of envFilePaths) {
    try {
      const parsedEnv = dotenv.parse(fs.readFileSync(envFilePath, 'utf8'));
      const excludedVars =
        settings.advanced?.excludedEnvVars ?? DEFAULT_EXCLUDED_ENV_VARS;
      const normalizedEnvFilePath = path.normalize(envFilePath);
      const isHomeScopedEnvFile = userLevelPaths.has(normalizedEnvFilePath);
      const isQwenScopedEnvFile =
        isHomeScopedEnvFile ||
        path.basename(path.dirname(normalizedEnvFilePath)) ===
          SETTINGS_DIRECTORY_NAME;

      for (const key in parsedEnv) {
        if (!Object.hasOwn(parsedEnv, key)) continue;
        if (isLoaderEnvKey(key)) continue;
        // Home-scoped files are exempt from the hardcoded exclusions below,
        // so the private Conversations provenance marker — which the daemon
        // would otherwise freeze into daemonRuntimeBaseEnv and hand to every
        // spawned session — needs its own every-scope rejection here.
        // ホームスコープのファイルは下の固定除外の対象外なので、非公開の Conversations 来歴マーカー
        // （provenance marker）はここで全スコープ共通に拒否する必要がある。そうしないとデーモンが
        // daemonRuntimeBaseEnv に凍結し、起動するすべてのセッションに渡してしまう。
        if (isPrivateProvenanceEnvKey(key)) continue;
        if (!isHomeScopedEnvFile && isHardcodedProjectEnvExclusion(key)) {
          continue;
        }
        if (!isQwenScopedEnvFile && excludedVars.includes(key)) {
          continue;
        }
        if (!Object.hasOwn(process.env, key)) {
          process.env[key] = parsedEnv[key];
        }
      }
      rejectedLoaderKeys.push(
        ...reportRejectedLoaderKeys(
          // Raw candidate path, matching the source label environment.ts
          // reports — the warn-once dedup is keyed on this string.
          // environment.ts が報告するソース名と同じく、生の候補パスを使う。
          // 「一度だけ警告」の重複排除はこの文字列をキーにしているため。
          `.env file ${envFilePath}`,
          Object.keys(parsedEnv),
        ),
      );
    } catch {
      // Errors are ignored to match dotenv quiet-mode behavior.
      // dotenv の quiet モードの挙動に合わせ、エラーは無視する。
    }
  }

  if (settings.env) {
    for (const [key, value] of Object.entries(settings.env)) {
      if (isHardcodedProjectEnvExclusion(key)) continue;
      if (isLoaderEnvKey(key)) continue;
      if (!Object.hasOwn(process.env, key) && typeof value === 'string') {
        process.env[key] = value;
      }
    }
    rejectedLoaderKeys.push(
      ...reportRejectedLoaderKeys(
        `settings.env (${startDir})`,
        Object.keys(settings.env),
      ),
    );
  }
  // 【補足】環境変数の確定後に、保留中の Node.js コンパイルキャッシュ用ディレクトリを
  // NODE_COMPILE_CACHE として公開する（config/compile-cache.ts）。.env 側で NODE_COMPILE_CACHE や
  // NODE_DISABLE_COMPILE_CACHE=1 が設定されていればそちらを尊重するため、この時点まで遅らせている。
  // 拒否キーは Set で重複を除いて累積する。
  publishPendingCompileCache();
  serveFastPathRejectedLoaderKeys = [
    ...new Set([...serveFastPathRejectedLoaderKeys, ...rejectedLoaderKeys]),
  ];
}

// The fast path rejects loader keys before initDaemonLogger exists, and the
// warn-once map dedupes any later daemon-side warning for the same file+key,
// so stash the rejections for the daemon to persist once its durable log is
// up — boot stderr rarely survives systemd/desktop launches.
//
// 日本語
// 高速経路は initDaemonLogger が存在する前にローダーキーを拒否する。また「一度だけ警告」の
// マップが、同じファイル＋キーに対する後続のデーモン側警告を重複排除してしまう。そこで拒否内容を
// 退避しておき、デーモンの永続ログが立ち上がってから記録させる。systemd やデスクトップからの
// 起動では、起動時の stderr はほとんど残らないためである。
// 【補足】取り出すと同時に空に戻す「consume（消費）」型の API。run-qwen-serve.ts から一度呼ばれる。
export function consumeServeFastPathRejectedLoaderKeys(): readonly string[] {
  const keys = serveFastPathRejectedLoaderKeys;
  serveFastPathRejectedLoaderKeys = [];
  return keys;
}

// 【補足】trustedFolders.json（パス → 信頼レベル）を読み、優先順位付きの規則一覧に変換する。
// 同じパスなら前回の結果を再利用し、ファイルが無ければ空規則。壊れた JSON は例外にして、
// 呼び出し側（fast-path.ts）が完全版ローダーにフォールバックできるようにしている。
function readTrustedFolderRulesFastPath(): readonly CachedTrustRule[] {
  const trustedFoldersPath = getTrustedFoldersPathFastPath();
  if (
    cachedTrustedFolderRules &&
    cachedTrustedFoldersPath === trustedFoldersPath
  ) {
    return cachedTrustedFolderRules;
  }
  if (!fs.existsSync(trustedFoldersPath)) {
    cachedTrustedFoldersPath = trustedFoldersPath;
    cachedTrustedFolderRules = [];
    return cachedTrustedFolderRules;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(
      stripJsonComments(fs.readFileSync(trustedFoldersPath, 'utf8')),
    );
  } catch (err) {
    throw new Error(
      `Failed to read serve fast path trusted folders from ${trustedFoldersPath}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(
      `Serve fast path trusted folders file ${trustedFoldersPath} must be a JSON object.`,
    );
  }
  const out: Record<string, string> = {};
  for (const [rulePath, trustLevel] of Object.entries(parsed)) {
    if (typeof trustLevel === 'string') {
      out[rulePath] = trustLevel;
    }
  }
  cachedTrustedFoldersPath = trustedFoldersPath;
  cachedTrustedFolderRules = buildTrustedFolderRules(out);
  return cachedTrustedFolderRules;
}

function buildTrustedFolderRules(
  trustedFolders: Record<string, string>,
): CachedTrustRule[] {
  return buildTrustPrecedenceRules(
    Object.entries(trustedFolders).map(([rulePath, trustLevel]) => ({
      path: rulePath,
      trustLevel,
    })),
  );
}

function isPathTrustedFastPath(location: string): boolean | undefined {
  const rules = readTrustedFolderRulesFastPath();
  return resolveTrustDecision(rules, getPathComparisonVariants(location));
}

// 【補足】ワークスペースが信頼されているかの判定。security.folderTrust.enabled が true でなければ
// フォルダー信頼機能自体が無効なので常に true。有効なら trustedFolders.json の規則で判定し、
// 該当規則が無ければ undefined を返す（呼び出し側で既定の扱いを決める）。
function isWorkspaceTrustedFastPath(
  settings: ServeFastPathSettings,
  realWorkspaceDir: string,
): boolean | undefined {
  if (settings.security?.folderTrust?.enabled !== true) {
    return true;
  }
  return isPathTrustedFastPath(realWorkspaceDir);
}

// 【補足】1 つの settings.json を読み、fast path に必要なキーだけの要約を返す。
// - includeServe: serve.channels を採用するか（信頼されたワークスペースのみ true）
// - includeOperatorServe: 運用者専用キー（serve.tokenQr 等）を採用するか（system/system-defaults/user のみ true）
// - ignoredKeys: 渡された場合、workspace が運用者専用キーを設定していたら名前だけを記録する
// JSONC（コメント付き JSON）と UTF-8 BOM を許容し、解析失敗やオブジェクト以外は例外。
function readSettingsSummary(
  filePath: string,
  includeServe = false,
  includeOperatorServe = false,
  ignoredKeys?: string[],
): ServeFastPathSettings {
  if (!fs.existsSync(filePath)) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(
      stripJsonComments(stripUtf8Bom(fs.readFileSync(filePath, 'utf8'))),
    );
  } catch (err) {
    throw new Error(
      `Failed to read serve fast path settings from ${filePath}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(
      `Serve fast path settings file ${filePath} must be a JSON object.`,
    );
  }
  // serve.tokenQr, serve.maxSessions and serve.sessionPrWatch are honored
  // from operator-owned scopes only (see pickFastPathSettings); a workspace
  // file that sets any of them gets the drop reported, never the value.
  // serve.tokenQr、serve.maxSessions、serve.sessionPrWatch は運用者所有のスコープからのみ
  // 採用する（pickFastPathSettings 参照）。これらを設定したワークスペースのファイルについては
  // 「破棄した」ことだけを報告し、値は決して報告しない。
  const serveSection = parsed['serve'];
  if (
    ignoredKeys !== undefined &&
    !includeOperatorServe &&
    isPlainObject(serveSection)
  ) {
    if (serveSection['tokenQr'] !== undefined) {
      ignoredKeys.push('serve.tokenQr');
    }
    if (serveSection['maxSessions'] !== undefined) {
      ignoredKeys.push('serve.maxSessions');
    }
    if (serveSection['sessionPrWatch'] !== undefined) {
      ignoredKeys.push('serve.sessionPrWatch');
    }
  }
  return pickFastPathSettings(parsed, includeServe, includeOperatorServe);
}

// 【補足】旧形式（v1: トップレベルに approvalMode などを平置き）の設定かどうかを判定する。
// `$version` が 2 以上なら v2 形式。そうでなければ、v1 の目印キーがオブジェクト以外の値で
// トップレベルに存在する場合に v1 とみなし、旧キーからも値を拾う。
function shouldUseLegacyFastPathKeys(value: Record<string, unknown>): boolean {
  const version = value['$version'];
  if (typeof version === 'number' && version >= V2_SETTINGS_VERSION) {
    return false;
  }
  return V1_INDICATOR_KEYS.some((key) => {
    if (!(key in value)) return false;
    const item = value[key];
    return !(typeof item === 'object' && item !== null && !Array.isArray(item));
  });
}

// 【補足】解析済みの設定オブジェクトから必要なキーだけを型を確認しながら抜き出す。
// 型が不正な場合、重要なキー（chatRecording、excludedEnvVars 等）は例外、それ以外は黙って無視する。
// v1 形式なら、v2 の位置に値が無いときに限り旧キー（excludedProjectEnvVars、folderTrust、
// approvalMode、sandbox、contextFileName、fileFiltering）から補う。
function pickFastPathSettings(
  value: Record<string, unknown>,
  includeServe = false,
  includeOperatorServe = false,
): ServeFastPathSettings {
  const out: ServeFastPathSettings = {};
  const useLegacyKeys = shouldUseLegacyFastPathKeys(value);
  const env = value['env'];
  if (isPlainObject(env)) {
    out.env = pickStringRecord(env);
  }

  const general = value['general'];
  if (isPlainObject(general)) {
    const chatRecording = general['chatRecording'];
    if (chatRecording !== undefined && typeof chatRecording !== 'boolean') {
      throw new Error(
        'Serve fast path settings general.chatRecording must be a boolean.',
      );
    }
    // Tolerated, not thrown: resolveChannelLocale already reads a non-string
    // as English, and throwing here would discard the whole summary — taking
    // the PR-watch subscription and the permission policy with it.
    // 例外にはせず許容する: resolveChannelLocale は文字列以外を既に英語として扱うし、ここで
    // 例外を投げると要約全体が破棄され、PR 監視の購読や権限ポリシーまで一緒に失われてしまう。
    const language =
      typeof general['language'] === 'string' ? general['language'] : undefined;
    if (chatRecording !== undefined || language !== undefined) {
      out.general = {
        ...(chatRecording !== undefined ? { chatRecording } : {}),
        ...(language !== undefined ? { language } : {}),
      };
    }
  }

  const advanced = value['advanced'];
  if (isPlainObject(advanced)) {
    const pickedAdvanced: NonNullable<ServeFastPathSettings['advanced']> = {};
    const excludedEnvVars = advanced['excludedEnvVars'];
    if (excludedEnvVars !== undefined && !isStringArray(excludedEnvVars)) {
      throw new Error(
        'Serve fast path settings advanced.excludedEnvVars must be a string array.',
      );
    }
    if (excludedEnvVars !== undefined) {
      pickedAdvanced.excludedEnvVars = excludedEnvVars;
    }
    const runtimeOutputDir = advanced['runtimeOutputDir'];
    if (
      runtimeOutputDir !== undefined &&
      typeof runtimeOutputDir !== 'string'
    ) {
      throw new Error(
        'Serve fast path settings advanced.runtimeOutputDir must be a string.',
      );
    }
    if (runtimeOutputDir !== undefined) {
      pickedAdvanced.runtimeOutputDir = runtimeOutputDir;
    }
    if (Object.keys(pickedAdvanced).length > 0) {
      out.advanced = pickedAdvanced;
    }
  }
  if (useLegacyKeys && out.advanced?.excludedEnvVars === undefined) {
    const legacyExcludedEnvVars = value['excludedProjectEnvVars'];
    if (isStringArray(legacyExcludedEnvVars)) {
      out.advanced = {
        ...(out.advanced ?? {}),
        excludedEnvVars: legacyExcludedEnvVars,
      };
    }
  }

  const security = value['security'];
  if (isPlainObject(security)) {
    const folderTrust = security['folderTrust'];
    if (isPlainObject(folderTrust)) {
      const enabled = folderTrust['enabled'];
      if (enabled !== undefined && typeof enabled !== 'boolean') {
        throw new Error(
          'Serve fast path settings security.folderTrust.enabled must be a boolean.',
        );
      }
      if (enabled !== undefined) {
        out.security = { folderTrust: { enabled } };
      }
    }
  }
  if (
    useLegacyKeys &&
    out.security === undefined &&
    Object.hasOwn(value, 'folderTrust')
  ) {
    const legacyFolderTrust = value['folderTrust'];
    if (
      legacyFolderTrust !== undefined &&
      typeof legacyFolderTrust !== 'boolean'
    ) {
      throw new Error(
        'Serve fast path settings folderTrust must be a boolean.',
      );
    }
    if (legacyFolderTrust !== undefined) {
      out.security = { folderTrust: { enabled: legacyFolderTrust } };
    }
  }

  const tools = value['tools'];
  if (isPlainObject(tools)) {
    const pickedTools: NonNullable<ServeFastPathSettings['tools']> = {};
    const approvalMode = tools['approvalMode'];
    if (typeof approvalMode === 'string') {
      pickedTools.approvalMode = approvalMode as NonNullable<
        ServeFastPathSettings['tools']
      >['approvalMode'];
    }
    const sandbox = tools['sandbox'];
    if (typeof sandbox === 'boolean' || typeof sandbox === 'string') {
      pickedTools.sandbox = sandbox;
    }
    if (Object.keys(pickedTools).length > 0) {
      out.tools = pickedTools;
    }
  }
  const legacyApprovalMode = value['approvalMode'];
  if (
    useLegacyKeys &&
    out.tools?.approvalMode === undefined &&
    typeof legacyApprovalMode === 'string'
  ) {
    out.tools = {
      ...(out.tools ?? {}),
      approvalMode: legacyApprovalMode as NonNullable<
        ServeFastPathSettings['tools']
      >['approvalMode'],
    };
  }
  const legacySandbox = value['sandbox'];
  if (
    useLegacyKeys &&
    out.tools?.sandbox === undefined &&
    (typeof legacySandbox === 'boolean' || typeof legacySandbox === 'string')
  ) {
    out.tools = {
      ...(out.tools ?? {}),
      sandbox: legacySandbox,
    };
  }

  const context = value['context'];
  if (isPlainObject(context)) {
    const pickedContext: NonNullable<ServeFastPathSettings['context']> = {};
    const fileName = context['fileName'];
    if (typeof fileName === 'string' || isStringArray(fileName)) {
      pickedContext.fileName = fileName;
    }
    const fileFiltering = context['fileFiltering'];
    if (isPlainObject(fileFiltering)) {
      const customIgnoreFiles = fileFiltering['customIgnoreFiles'];
      if (isStringArray(customIgnoreFiles)) {
        pickedContext.fileFiltering = { customIgnoreFiles };
      }
    }
    if (Object.keys(pickedContext).length > 0) {
      out.context = pickedContext;
    }
  }
  const legacyContextFileName = value['contextFileName'];
  if (
    useLegacyKeys &&
    out.context?.fileName === undefined &&
    (typeof legacyContextFileName === 'string' ||
      isStringArray(legacyContextFileName))
  ) {
    out.context = {
      ...(out.context ?? {}),
      fileName: legacyContextFileName,
    };
  }
  const legacyFileFiltering = value['fileFiltering'];
  if (
    useLegacyKeys &&
    out.context?.fileFiltering === undefined &&
    isPlainObject(legacyFileFiltering)
  ) {
    const customIgnoreFiles = legacyFileFiltering['customIgnoreFiles'];
    if (isStringArray(customIgnoreFiles)) {
      out.context = {
        ...(out.context ?? {}),
        fileFiltering: { customIgnoreFiles },
      };
    }
  }

  const policy = value['policy'];
  if (isPlainObject(policy)) {
    const pickedPolicy: NonNullable<ServeFastPathSettings['policy']> = {};
    if (Object.hasOwn(policy, 'permissionStrategy')) {
      pickedPolicy.permissionStrategy = policy['permissionStrategy'];
    }
    if (Object.hasOwn(policy, 'consensusQuorum')) {
      pickedPolicy.consensusQuorum = policy['consensusQuorum'];
    }
    out.policy = pickedPolicy;
  }

  const serve = value['serve'];
  if (isPlainObject(serve)) {
    const channels = includeServe ? serve['channels'] : undefined;
    // serve.tokenQr pushes the operator's stable bearer into captured
    // stdout, and serve.maxSessions is a daemon-wide resource cap, so only
    // operator-owned scopes (user/system/system-defaults) may set either —
    // never a workspace file, trusted or not. Values are passed through
    // untyped on purpose: this reader is shared with policy.* and
    // serve.channels, and throwing here would discard the whole summary —
    // downgrading permission mediation to its default — because of one bad
    // value. The consumers validate and warn.
    //
    // 日本語
    // serve.tokenQr は運用者の固定 Bearer トークンを取得される stdout に出力し、serve.maxSessions は
    // デーモン全体のリソース上限である。そのため、どちらも運用者所有のスコープ
    // （user / system / system-defaults）からのみ設定でき、ワークスペースのファイルからは
    // 信頼の有無にかかわらず設定できない。値は意図的に型検証せずに素通しする: このリーダーは
    // policy.* や serve.channels と共有されており、ここで例外を投げると 1 つの不正値のせいで
    // 要約全体が破棄され、権限の仲裁（permission mediation）が既定値に格下げされてしまうため。
    // 検証と警告は消費側が行う。
    const tokenQr = includeOperatorServe ? serve['tokenQr'] : undefined;
    const maxSessions = includeOperatorServe ? serve['maxSessions'] : undefined;
    // serve.sessionPrWatch spends daemon-wide gh budget and injects prompts
    // into sessions across workspaces, so a repository must not switch it on
    // for the whole daemon. The trust-gated channel alias is the per-workspace
    // path.
    // serve.sessionPrWatch はデーモン全体の gh（GitHub CLI）呼び出し予算を消費し、複数の
    // ワークスペースにまたがるセッションへプロンプトを注入する。したがって 1 つのリポジトリが
    // デーモン全体に対してこれを有効化してはならない。ワークスペース単位で有効にする経路は、
    // 信頼判定付きのチャネル側のエイリアスである。
    const sessionPrWatch = includeOperatorServe
      ? serve['sessionPrWatch']
      : undefined;
    if (
      channels !== undefined ||
      tokenQr !== undefined ||
      maxSessions !== undefined ||
      sessionPrWatch !== undefined
    ) {
      out.serve = {
        ...(channels !== undefined ? { channels } : {}),
        ...(tokenQr !== undefined ? { tokenQr } : {}),
        ...(maxSessions !== undefined ? { maxSessions } : {}),
        ...(sessionPrWatch !== undefined ? { sessionPrWatch } : {}),
      };
    }
  }

  return out;
}

// 【補足】複数スコープの要約を順にマージする（後の引数ほど優先＝上書き）。
// - excludedEnvVars は上書きではなく和集合（重複除去）
// - security.folderTrust と context.fileFiltering は 1 段深くマージ
// - serve は運用者専用キー（tokenQr/maxSessions/sessionPrWatch）のみマージし、channels は
//   ここでは扱わない（loadServeFastPathSettings で信頼判定後に別途設定する）
// `...sources` は可変長引数（Java の `T... sources` に相当）。
function mergeFastPathSettings(
  ...sources: readonly ServeFastPathSettings[]
): ServeFastPathSettings {
  const merged: ServeFastPathSettings = {};
  for (const source of sources) {
    if (source.env) {
      merged.env = { ...(merged.env ?? {}), ...source.env };
    }
    if (source.general) {
      merged.general = { ...(merged.general ?? {}), ...source.general };
    }
    if (source.advanced?.excludedEnvVars) {
      merged.advanced = {
        ...(merged.advanced ?? {}),
        excludedEnvVars: unique([
          ...(merged.advanced?.excludedEnvVars ?? []),
          ...source.advanced.excludedEnvVars,
        ]),
      };
    }
    if (source.advanced?.runtimeOutputDir !== undefined) {
      merged.advanced = {
        ...(merged.advanced ?? {}),
        runtimeOutputDir: source.advanced.runtimeOutputDir,
      };
    }
    if (source.security?.folderTrust) {
      merged.security = {
        ...(merged.security ?? {}),
        folderTrust: {
          ...(merged.security?.folderTrust ?? {}),
          ...source.security.folderTrust,
        },
      };
    }
    if (source.tools) {
      merged.tools = { ...(merged.tools ?? {}), ...source.tools };
    }
    if (source.context) {
      merged.context = {
        ...(merged.context ?? {}),
        ...source.context,
        ...(source.context.fileFiltering
          ? {
              fileFiltering: {
                ...(merged.context?.fileFiltering ?? {}),
                ...source.context.fileFiltering,
              },
            }
          : {}),
      };
    }
    if (source.policy) {
      merged.policy = { ...(merged.policy ?? {}), ...source.policy };
    }
    if (source.serve) {
      const { tokenQr, maxSessions, sessionPrWatch } = source.serve;
      if (
        tokenQr !== undefined ||
        maxSessions !== undefined ||
        sessionPrWatch !== undefined
      ) {
        merged.serve = {
          ...(merged.serve ?? {}),
          ...(tokenQr !== undefined ? { tokenQr } : {}),
          ...(maxSessions !== undefined ? { maxSessions } : {}),
          ...(sessionPrWatch !== undefined ? { sessionPrWatch } : {}),
        };
      }
    }
  }
  return merged;
}

export interface ServeFastPathLoadOptions {
  /**
   * Reports a workspace settings document that exists but cannot be read.
   * Operator scopes are already read by then; a repo-local file must not be
   * able to discard them (and with them `serve.maxSessions`).
   *
   * 日本語
   * 存在するが読み込めないワークスペースの設定ドキュメントを報告する。その時点で運用者スコープは
   * すでに読み込み済みであり、リポジトリ内のファイルがそれら（とそれに含まれる
   * `serve.maxSessions`）を破棄させることはできてはならない。
   * 【補足】未指定なら従来どおり例外を投げる。run-qwen-serve.ts の boundWorkspace 読み込みで指定される。
   */
  onWorkspaceSettingsError?: (error: Error) => void;
}

// 【補足】fast path の設定読み込みの入口。手順:
// 1. ホームの .env からブートストラップ用環境変数を取り込む
// 2. system / system-defaults / user の settings.json を読む（運用者スコープ）
// 3. 運用者スコープだけで workspace の信頼を判定（workspace 自身に自分の信頼を決めさせない）
// 4. workspace がホームディレクトリと異なる場合のみ workspace の settings.json を読む
//    （信頼されていなければ結果は捨てる）
// 5. systemDefaults < user < workspace < system の優先順でマージ
//    （system が最優先。config/settings.ts の通常のマージ順と同じ）
// 6. 運用者のサンドボックス設定（executionSandbox）を上書きで反映し、
//    信頼済みなら workspace の serve.channels を採用
// 7. `$VAR` 形式の環境変数参照を展開して返す
// 主な呼び出し元: fast-path.ts、run-qwen-serve.ts。
export function loadServeFastPathSettings(
  workspaceDir: string,
  options: ServeFastPathLoadOptions = {},
): ServeFastPathSettings {
  preResolveServeFastPathHomeEnvOverrides();
  const operator = readOperatorSandboxSettings();
  const resolvedWorkspaceDir = path.resolve(workspaceDir);
  const resolvedHomeDir = path.resolve(os.homedir());
  let realWorkspaceDir = resolvedWorkspaceDir;
  try {
    realWorkspaceDir = fs.realpathSync(resolvedWorkspaceDir);
  } catch {
    // Match loadSettings(): use the resolved path when realpath is unavailable.
    //
    // 日本語
    // loadSettings() と同じ扱い。realpath が得られなければ解決済みのパスを使う。
  }

  const system = readSettingsSummary(getSystemSettingsPath(), false, true);
  const systemDefaults = readSettingsSummary(
    getSystemDefaultsPath(),
    false,
    true,
  );
  const user = readSettingsSummary(
    path.join(getGlobalQwenDirLite(), 'settings.json'),
    false,
    true,
  );
  // `system-defaults` participates so an operator enabling
  // `security.folderTrust` there reaches the same answer the merged settings
  // use; the workspace scope stays out, since a workspace file that only a
  // trusted workspace may contribute cannot decide its own trust.
  // `system-defaults` も判定に参加させ、運用者がそこで `security.folderTrust` を有効にした場合に
  // マージ後の設定と同じ結論になるようにする。ワークスペースのスコープは除外する。信頼された
  // ワークスペースしか寄与できないはずのファイルが、自分自身の信頼を決めることはできないからである。
  // 【補足】isTrusted は undefined（規則なし）を false 扱い、startupChannelsTrusted は
  // `=== true` で判定しており、実質的に同じ結論になる。
  const initialTrustCheckSettings = mergeFastPathSettings(
    systemDefaults,
    user,
    system,
  );
  const trustDecision = isWorkspaceTrustedFastPath(
    initialTrustCheckSettings,
    realWorkspaceDir,
  );
  const isTrusted = trustDecision ?? false;
  const startupChannelsTrusted =
    isWorkspaceTrustedFastPath(
      mergeFastPathSettings(systemDefaults, user, system),
      realWorkspaceDir,
    ) === true;
  let realHomeDir = resolvedHomeDir;
  try {
    realHomeDir = fs.realpathSync(resolvedHomeDir);
  } catch {
    // Match loadSettings(): fall back to the resolved path if unavailable.
    // loadSettings() と同じ扱い。realpath が得られなければ解決済みのパスにフォールバックする。
  }

  const workspaceSettingsPath = path.join(
    realWorkspaceDir,
    SETTINGS_DIRECTORY_NAME,
    'settings.json',
  );
  const workspaceSettingsActive = realWorkspaceDir !== realHomeDir;
  const ignoredWorkspaceKeys: string[] = [];
  let workspaceFromDisk: ServeFastPathSettings = {};
  if (workspaceSettingsActive) {
    try {
      workspaceFromDisk = readSettingsSummary(
        workspaceSettingsPath,
        startupChannelsTrusted,
        false,
        ignoredWorkspaceKeys,
      );
    } catch (err) {
      // Default contract: throw so the fast-path launcher can fall back to the
      // full settings loader. Callers that must preserve already-read operator
      // settings (the serve boot) pass onWorkspaceSettingsError to skip only
      // this scope and report it.
      // 既定の約束: 例外を投げ、fast path の起動側が完全版の設定ローダーにフォールバック
      // できるようにする。読み込み済みの運用者設定を保持しなければならない呼び出し元
      // （serve の起動処理）は onWorkspaceSettingsError を渡し、このスコープだけを飛ばして報告する。
      if (!options.onWorkspaceSettingsError) throw err;
      options.onWorkspaceSettingsError(
        err instanceof Error ? err : new Error(String(err)),
      );
    }
  }
  const workspace = isTrusted ? workspaceFromDisk : {};

  const merged = mergeFastPathSettings(systemDefaults, user, workspace, system);
  if (operator.tools?.executionSandbox !== undefined) {
    merged.tools = {
      ...merged.tools,
      executionSandbox: operator.tools.executionSandbox as NonNullable<
        Settings['tools']
      >['executionSandbox'],
    };
  }
  if (startupChannelsTrusted && workspaceFromDisk.serve) {
    merged.serve = {
      ...(merged.serve ?? {}),
      channels: workspaceFromDisk.serve.channels,
    };
  }
  const resolved = resolveEnvVarsInObject(
    merged as Settings,
    getHomeEnvFallbackVarsFastPath(),
  ) as ServeFastPathSettings;
  if (ignoredWorkspaceKeys.length > 0) {
    resolved.ignoredWorkspaceKeys = ignoredWorkspaceKeys;
  }
  return resolved;
}

// 【補足】以下は小さな型ガード/ユーティリティ。isPlainObject は配列・null を除くオブジェクト判定、
// isStringArray は文字列配列判定、pickStringRecord は値が文字列のエントリだけ残す、
// unique は Set を使った重複除去（挿入順は保持される）。
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

function pickStringRecord(
  value: Record<string, unknown>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') {
      out[key] = item;
    }
  }
  return out;
}

function unique(values: readonly string[]): string[] {
  return Array.from(new Set(values));
}
