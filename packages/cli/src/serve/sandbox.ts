/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI 本体をサンドボックス（隔離環境）の中で再起動する処理を実装する。
// 対応するサンドボックス方式は 2 系統:
// 1. macOS Seatbelt（`sandbox-exec` コマンド + .sb プロファイル）: ホスト上でプロセスを制限付きで実行
// 2. コンテナ（docker / podman）: イメージを用意し、作業ディレクトリや設定ディレクトリをマウントして
//    コンテナ内で `qwen` を起動する
// 主な呼び出し元: packages/cli/src/llm.tsx の起動処理（サンドボックス設定がある場合に start_sandbox() を呼び、
// relaunchOnExitCode() 経由で子プロセスの終了コードを使って自プロセスも終了する）。bwrap は廃止済みで、指定されると移行メッセージ付きで失敗する。
// 【補足】ファイル名は serve/ 配下だが、`qwen serve` 専用ではなく CLI 全般のサンドボックス起動処理。
// 環境変数（SANDBOX_FLAGS, SANDBOX_MOUNTS, SANDBOX_ENV, SANDBOX_PORTS, QWEN_SANDBOX_PROXY_COMMAND 等）で挙動を細かく調整できる。

import { exec, execSync, spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { quote, parse } from 'shell-quote';
import {
  getUserSettingsDir,
  SETTINGS_DIRECTORY_NAME,
} from '../config/settings.js';
import { promisify } from 'node:util';
import type {
  Config,
  SandboxConfig,
} from '@qwen-code/qwen-code-core/config/config.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { resolveBundleDir } from '@qwen-code/qwen-code-core/utils/bundlePaths.js';
import { FatalSandboxError } from '@qwen-code/qwen-code-core/utils/errors.js';
import { isSubpath } from '@qwen-code/qwen-code-core/utils/paths.js';
import { MODEL_CATALOG_ENV } from '@qwen-code/qwen-code-core/models/model-catalog.js';
import {
  MODEL_CATALOG_REFRESH_ENV,
  MODEL_CATALOG_URL_ENV,
} from '@qwen-code/qwen-code-core/models/model-catalog-refresh.js';
import { BWRAP_MIGRATION_MESSAGE } from '../config/execution-sandbox-settings.js';
import { randomBytes } from 'node:crypto';
import { writeStderrLine } from '../utils/stdioHelpers.js';
import { parseSandboxImageName } from '../utils/sandboxImageName.js';
import { isContainerPathWithinWorkdir } from '../utils/sandbox-path.js';
import { parseSandboxMountSpec } from '../utils/sandboxMounts.js';
import {
  CUSTOM_SANDBOX_IMAGE_ENV_VAR,
  HOST_UPDATE_RELAUNCH_ENV_VAR,
  SKIP_UPDATE_CHECK_ENV_VAR,
} from '../utils/processUtils.js';
import {
  QWEN_CODE_DESKTOP_ENV,
  QWEN_CODE_MANAGED_RUNTIME_ENV,
  QWEN_CODE_SERVE_ENV,
} from '../config/acp-channel-fallback.js';

// 【補足】promisify はコールバック形式の exec を Promise を返す関数に変換する（await で使えるようにする）。
const execAsync = promisify(exec);

// 【補足】ホストのパスをコンテナ内のパスに変換する。Windows 以外はそのまま。
// Windows では `C:\foo\bar` → `/c/foo/bar` のように、ドライブレターを小文字のディレクトリに変換する
// （【推測】Docker Desktop for Windows 等のマウント表記に合わせるため）。
function getContainerPath(hostPath: string): string {
  if (os.platform() !== 'win32') {
    return hostPath;
  }

  const withForwardSlashes = hostPath.replace(/\\/g, '/');
  const match = withForwardSlashes.match(/^([A-Z]):\/(.*)/i);
  if (match) {
    return `/${match[1].toLowerCase()}/${match[2]}`;
  }
  return hostPath;
}

// 【補足】ディレクトリが無ければ作成し、シンボリックリンクを解決した実パス（realpath）を返す。
// マウント元パスを正規化し、同じディレクトリを二重にマウントするのを防ぐ判定に使う。
function ensureDirectoryAndGetRealPath(dir: string): string {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return fs.realpathSync(dir);
}

// 【補足】ローカル開発用イメージ名（レジストリから pull せず、自分でビルドする前提）、
// プロキシ使用時のコンテナ内部ネットワーク名、プロキシ用コンテナ／ネットワーク名。
const LOCAL_DEV_SANDBOX_IMAGE_NAME = 'qwen-code-sandbox';
const SANDBOX_NETWORK_NAME = 'qwen-code-sandbox';
const SANDBOX_PROXY_NAME = 'qwen-code-sandbox-proxy';
/**
 * Exported so the colocation tripwire in `sandbox.test.ts` can iterate every
 * builtin profile by construction instead of pinning a hand-copied snapshot
 * that silently stops at the list as written.
 *
 * 日本語
 * `sandbox.test.ts` の同居チェック（colocation tripwire）が、手書きでコピーしたスナップショット
 * （書かれた時点のリストで黙って止まってしまう）を固定するのではなく、組み込みプロファイルを構造的に
 * すべて走査できるようにするため export している。
 * 【補足】組み込みの macOS Seatbelt プロファイル名。permissive/restrictive（書き込み制限の強さ）と
 * open/closed/proxied（ネットワーク: 許可／遮断／プロキシ経由）の組み合わせ。
 * 実体はバンドルディレクトリ内の `sandbox-macos-<名前>.sb` ファイル。
 */
export const BUILTIN_SEATBELT_PROFILES = [
  'permissive-open',
  'permissive-closed',
  'permissive-proxied',
  'restrictive-open',
  'restrictive-closed',
  'restrictive-proxied',
];

// 【補足】コンテナにそのまま引き継ぐ環境変数を `--env NAME=VALUE` 形式の引数配列にして返す。
// ホスト側で未設定（undefined）の変数は含めない。flatMap で「0 個または 2 個の要素」に展開している。
// start_sandbox() のコンテナ分岐から呼ばれる。env 引数はテストで差し替えるため。
export function getSandboxPassthroughEnvArgs(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return [
    'QWEN_DEBUG_LOG_FILE',
    'QWEN_CODE_LEGACY_MCP_BLOCKING',
    MODEL_CATALOG_ENV,
    MODEL_CATALOG_REFRESH_ENV,
    MODEL_CATALOG_URL_ENV,
    SKIP_UPDATE_CHECK_ENV_VAR,
    CUSTOM_SANDBOX_IMAGE_ENV_VAR,
    HOST_UPDATE_RELAUNCH_ENV_VAR,
    QWEN_CODE_SERVE_ENV,
    QWEN_CODE_DESKTOP_ENV,
    QWEN_CODE_MANAGED_RUNTIME_ENV,
    // Workflow enablement is an operator decision; the inner CLI would
    // otherwise read only the mounted settings and ignore the exported switch.
    // ワークフロー機能の有効化は運用者の判断である。引き継がないと内側の CLI はマウントされた設定だけを読み、
    // export されたスイッチを無視してしまう。
    'QWEN_CODE_ENABLE_WORKFLOWS',
    'QWEN_CODE_DISABLE_WORKFLOWS',
    // Same precedent for the agent-loop switches: the documented env force
    // on/off must reach the inner CLI, not be shadowed by the mounted settings.
    // エージェントループのスイッチも同じ前例に従う: ドキュメント化された環境変数による強制 ON/OFF は
    // 内側の CLI に届かなければならず、マウントされた設定に覆い隠されてはならない。
    'QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP',
    'QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP',
  ].flatMap((envVar) =>
    env[envVar] === undefined ? [] : ['--env', `${envVar}=${env[envVar]}`],
  );
}

// 【補足】Seatbelt プロファイル名から .sb ファイルのパスを決める。
// - 組み込みプロファイル: CLI バンドルのディレクトリ（resolveBundleDir）内のファイル
// - それ以外（カスタム）: プロジェクトの設定ディレクトリ（`.qwen/sandbox-macos-<名前>.sb`、相対パス）
// importMetaUrl は既定で import.meta.url（ESM で「このモジュール自身の URL」）。テストで差し替え可能。
export function resolveSeatbeltProfileFile(
  profile: string,
  importMetaUrl = import.meta.url,
): string {
  if (!BUILTIN_SEATBELT_PROFILES.includes(profile)) {
    return path.join(SETTINGS_DIRECTORY_NAME, `sandbox-macos-${profile}.sb`);
  }

  return path.join(
    resolveBundleDir(importMetaUrl),
    `sandbox-macos-${profile}.sb`,
  );
}

/**
 * Determines whether the sandbox container should be run with the current user's UID and GID.
 * This is often necessary on Linux systems when using rootful Docker without userns-remap
 * configured, to avoid permission issues with
 * mounted volumes.
 *
 * The behavior is controlled by the `SANDBOX_SET_UID_GID` environment variable:
 * - If `SANDBOX_SET_UID_GID` is "1" or "true", this function returns `true`.
 * - If `SANDBOX_SET_UID_GID` is "0" or "false", this function returns `false`.
 * - If `SANDBOX_SET_UID_GID` is not set:
 *   - On Linux, it defaults to `true`.
 *   - On other OSes, it defaults to `false`.
 *
 * For more context on running Docker containers as non-root, see:
 * https://medium.com/redbubble/running-a-docker-container-as-a-non-root-user-7d2e00f8ee15
 *
 * 日本語
 * サンドボックスコンテナを現在のユーザーの UID と GID で実行すべきかどうかを判定する。
 * userns-remap を設定していない rootful な Docker を Linux で使う場合、マウントしたボリュームの
 * 権限問題を避けるためにこれが必要になることが多い。
 *
 * 挙動は環境変数 `SANDBOX_SET_UID_GID` で制御する:
 * - "1" または "true" なら `true` を返す。
 * - "0" または "false" なら `false` を返す。
 * - 未設定の場合:
 *   - Linux では既定で `true`。
 *   - それ以外の OS では既定で `false`。
 *
 * 非 root ユーザーでの Docker コンテナ実行についての詳細は上記 URL を参照。
 *
 * @returns {Promise<boolean>} A promise that resolves to true if the current user's UID/GID should be used, false otherwise.（現在のユーザーの UID/GID を使うべきなら true、そうでなければ false に解決される Promise。）
 */
async function shouldUseCurrentUserInSandbox(): Promise<boolean> {
  const envVar = process.env['SANDBOX_SET_UID_GID']?.toLowerCase().trim();

  if (envVar === '1' || envVar === 'true') {
    return true;
  }
  if (envVar === '0' || envVar === 'false') {
    return false;
  }

  if (os.platform() === 'linux') {
    if (isDebugEnabled() || isTruthyEnvFlag(process.env['DEBUG_MODE'])) {
      // Use stderr so it doesn't clutter normal STDOUT output (e.g. in `--prompt` runs).
      // 通常の STDOUT 出力（例: `--prompt` 実行時）を汚さないよう stderr を使う。
      writeStderrLine(
        'INFO: Using current user UID/GID in Linux sandbox. Set SANDBOX_SET_UID_GID=false to disable.',
      );
    }
    return true;
  }

  return false;
}

function isTruthyEnvFlag(value: string | undefined): boolean {
  // Normalize the same way as `SANDBOX_SET_UID_GID` above, so one function
  // does not answer "is this flag on" two different ways.
  // 上の `SANDBOX_SET_UID_GID` と同じ方法で正規化し、「このフラグは ON か」に 2 通りの答え方をしないようにする。
  const normalized = value?.trim().toLowerCase();
  return normalized === 'true' || normalized === '1';
}

/**
 * `DEBUG` only enables sandbox debugging for explicit truthy values.
 *
 * qwen-code-action always exports `DEBUG=false` for non-debug runs, so the old
 * truthiness check treated every CI run as a debug run: the sandbox container
 * was started as `node --inspect-brk=...`, waited for a debugger that never
 * attached, and kept host port 9229 bound after the job timed out, which made
 * every later sandboxed job on that host fail with "port is already allocated".
 *
 * `DEBUG_MODE` stays out of this check on purpose: it controls debug logging
 * elsewhere and must not make an interactive sandbox pause at a breakpoint.
 *
 * 日本語
 * `DEBUG` は、明示的に真を表す値の場合にだけサンドボックスのデバッグを有効にする。
 *
 * qwen-code-action はデバッグでない実行でも常に `DEBUG=false` を export するため、以前の
 * 「値があれば真」という判定では CI の全実行がデバッグ実行として扱われていた: サンドボックスコンテナが
 * `node --inspect-brk=...` で起動され、決して接続されないデバッガーを待ち続け、ジョブのタイムアウト後も
 * ホストの 9229 番ポートを占有したままになり、そのホスト上の後続のサンドボックスジョブがすべて
 * "port is already allocated" で失敗していた。
 *
 * `DEBUG_MODE` は意図的にこの判定から外している: これは別の場所でデバッグログを制御するもので、
 * 対話的なサンドボックスをブレークポイントで一時停止させてはならない。
 */
function isDebugEnabled(): boolean {
  return isTruthyEnvFlag(process.env['DEBUG']);
}

// 【補足】SANDBOX_PORTS（カンマ区切り）から公開するポート番号のリストを得る。空要素は除外。
function ports(): string[] {
  return (process.env['SANDBOX_PORTS'] ?? '')
    .split(',')
    .filter((p) => p.trim())
    .map((p) => p.trim());
}

// 【補足】コンテナ内で実行するコマンド（`bash -c "<コマンド列>"`）を組み立てる。
// 1. ホストの PATH / PYTHONPATH のうち、作業ディレクトリ配下のものだけをコンテナ内の値に追加
//    （ホスト固有のバイナリパスを持ち込まないため）
// 2. プロジェクトに `.qwen/sandbox.bashrc` があれば source する
// 3. SANDBOX_PORTS の各ポートについて socat でコンテナ外向け IP → 127.0.0.1 へ転送
//    （コンテナ内で localhost にだけ bind するサーバーを外から見えるようにする）
// 4. 実行コマンド: 開発時は npm スクリプト、通常は `qwen`。DEBUG 有効時は --inspect-brk 付き
// cliArgs.slice(2) は process.argv 形式の先頭 2 要素（node 実行ファイルとスクリプトパス）を除いた CLI 引数。
// shell-quote の quote() で各引数をシェル用にエスケープしている（インジェクション防止）。
function entrypoint(workdir: string, cliArgs: string[]): string[] {
  const isWindows = os.platform() === 'win32';
  const containerWorkdir = getContainerPath(workdir);
  const shellCmds = [];
  const pathSeparator = isWindows ? ';' : ':';

  let pathSuffix = '';
  if (process.env['PATH']) {
    const paths = process.env['PATH'].split(pathSeparator);
    for (const p of paths) {
      const containerPath = getContainerPath(p);
      if (isContainerPathWithinWorkdir(containerWorkdir, containerPath)) {
        pathSuffix += `:${containerPath}`;
      }
    }
  }
  if (pathSuffix) {
    shellCmds.push(`export PATH="$PATH${pathSuffix}";`);
  }

  let pythonPathSuffix = '';
  if (process.env['PYTHONPATH']) {
    const paths = process.env['PYTHONPATH'].split(pathSeparator);
    for (const p of paths) {
      const containerPath = getContainerPath(p);
      if (isContainerPathWithinWorkdir(containerWorkdir, containerPath)) {
        pythonPathSuffix += `:${containerPath}`;
      }
    }
  }
  if (pythonPathSuffix) {
    shellCmds.push(`export PYTHONPATH="$PYTHONPATH${pythonPathSuffix}";`);
  }

  const projectSandboxBashrc = path.join(
    SETTINGS_DIRECTORY_NAME,
    'sandbox.bashrc',
  );
  if (fs.existsSync(projectSandboxBashrc)) {
    shellCmds.push(`source ${getContainerPath(projectSandboxBashrc)};`);
  }

  ports().forEach((p) =>
    shellCmds.push(
      `socat TCP4-LISTEN:${p},bind=$(hostname -i),fork,reuseaddr TCP4:127.0.0.1:${p} 2> /dev/null &`,
    ),
  );

  const quotedCliArgs = cliArgs.slice(2).map((arg) => quote([arg]));
  const cliCmd =
    process.env['NODE_ENV'] === 'development'
      ? isDebugEnabled()
        ? 'npm run debug --'
        : 'npm rebuild && npm run start --'
      : isDebugEnabled()
        ? `node --inspect-brk=0.0.0.0:${process.env['DEBUG_PORT'] || '9229'} $(which qwen)`
        : 'qwen';

  const args = [...shellCmds, cliCmd, ...quotedCliArgs];
  return ['bash', '-c', args.join(' ')];
}

// 【補足】サンドボックスを起動し、その中で CLI を実行して終了コードを返す。
// - config: サンドボックス設定（command: 'sandbox-exec' | 'docker' | 'podman' 等、image: コンテナイメージ）
// - nodeArgs: 子の Node.js に渡す追加オプション（NODE_OPTIONS に連結される）
// - cliConfig: ワークスペースの追加ディレクトリ取得に使う（Seatbelt の INCLUDE_DIR）
// - cliArgs: process.argv 形式の CLI 引数
// - childEnv: 子プロセスに追加で渡す環境変数。コンテナには `--env NAME`（値なし＝ホスト環境から継承）で伝える
// 戻り値の Promise は子プロセス終了時に終了コード（null なら 1）で解決する。
// 【補足】処理の大枠:
//   A. sandbox-exec（macOS Seatbelt）なら: プロファイル解決 → -D パラメータ組み立て → （任意）プロキシ起動 → 実行
//   B. コンテナなら: （任意）イメージビルド → イメージ確保（無ければ pull）→ docker/podman run の引数組み立て
//      （マウント、環境変数、ネットワーク、ユーザー）→ （任意）プロキシコンテナ起動 → 実行
export async function start_sandbox(
  config: SandboxConfig,
  nodeArgs: string[] = [],
  cliConfig?: Config,
  cliArgs: string[] = [],
  childEnv?: Readonly<Record<string, string>>,
): Promise<number> {
  if (config.command === 'bwrap')
    throw new FatalSandboxError(BWRAP_MIGRATION_MESSAGE);
  if (config.command === 'sandbox-exec') {
    // disallow BUILD_SANDBOX
    // BUILD_SANDBOX は許可しない（Seatbelt ではイメージをビルドしないため）
    if (process.env['BUILD_SANDBOX']) {
      throw new FatalSandboxError(
        'Cannot BUILD_SANDBOX when using macOS Seatbelt',
      );
    }

    // 【補足】`??=`（Null 合体代入）: 未設定なら既定値を環境変数に書き込みつつ、その値を使う。
    // 子プロセスにも SEATBELT_PROFILE が伝わる。
    const profile = (process.env['SEATBELT_PROFILE'] ??= 'permissive-open');
    const profileFile = resolveSeatbeltProfileFile(profile);
    if (!fs.existsSync(profileFile)) {
      throw new FatalSandboxError(
        `Missing macos seatbelt profile file '${profileFile}'`,
      );
    }
    // Log on STDERR so it doesn't clutter the output on STDOUT
    // STDOUT の出力を汚さないよう STDERR にログを出す
    writeStderrLine(`using macos seatbelt (profile: ${profile}) ...`);
    // if debugging is explicitly enabled, convert to --inspect-brk in NODE_OPTIONS
    // デバッグが明示的に有効なら、NODE_OPTIONS に --inspect-brk を入れる
    const nodeOptions = [
      ...(isDebugEnabled() ? ['--inspect-brk'] : []),
      ...nodeArgs,
    ].join(' ');

    // Canonicalize via realpathSync so seatbelt's `subpath` matcher sees the
    // same path the kernel will. mkdirSync first because realpathSync throws
    // on missing dirs and a custom QWEN_HOME / QWEN_RUNTIME_DIR may not exist
    // yet on first run.
    //
    // 日本語
    // realpathSync で正規化し、seatbelt の `subpath` マッチャーがカーネルの見るパスと同じものを見るようにする。
    // realpathSync は存在しないディレクトリで例外を投げ、カスタムの QWEN_HOME / QWEN_RUNTIME_DIR は
    // 初回実行時にまだ存在しないかもしれないので、先に mkdirSync する。
    // 【補足】macOS では /tmp → /private/tmp のようにシンボリックリンクがあるため、正規化しないと
    // プロファイルのパス許可が効かないことがある。
    const qwenDir = Storage.getGlobalQwenDir();
    const runtimeDir = Storage.getRuntimeBaseDir();
    fs.mkdirSync(qwenDir, { recursive: true });
    fs.mkdirSync(runtimeDir, { recursive: true });

    // 【補足】`-D 名前=値` は sandbox-exec のパラメータ定義。.sb プロファイル内で (param "TARGET_DIR") のように
    // 参照され、書き込みを許可するディレクトリなどを指定する。
    const args = [
      '-D',
      `TARGET_DIR=${fs.realpathSync(process.cwd())}`,
      '-D',
      `TMP_DIR=${fs.realpathSync(os.tmpdir())}`,
      '-D',
      `HOME_DIR=${fs.realpathSync(os.homedir())}`,
      '-D',
      `CACHE_DIR=${fs.realpathSync(execSync(`getconf DARWIN_USER_CACHE_DIR`).toString().trim())}`,
      '-D',
      `QWEN_DIR=${fs.realpathSync(qwenDir)}`,
      '-D',
      `RUNTIME_DIR=${fs.realpathSync(runtimeDir)}`,
    ];

    // Add included directories from the workspace context
    // Always add 5 INCLUDE_DIR parameters to ensure .sb files can reference them
    //
    // 日本語
    // ワークスペースコンテキストに含まれる追加ディレクトリを加える。
    // .sb ファイルが常に参照できるよう、INCLUDE_DIR パラメータは必ず 5 個追加する。
    // 【補足】6 個目以降の追加ディレクトリは無視される点に注意。
    const MAX_INCLUDE_DIRS = 5;
    const targetDir = fs.realpathSync(cliConfig?.getTargetDir() || '');
    const includedDirs: string[] = [];

    if (cliConfig) {
      const workspaceContext = cliConfig.getWorkspaceContext();
      const directories = workspaceContext.getDirectories();

      // Filter out TARGET_DIR
      // TARGET_DIR と同じものは除外する
      for (const dir of directories) {
        const realDir = fs.realpathSync(dir);
        if (realDir !== targetDir) {
          includedDirs.push(realDir);
        }
      }
    }

    for (let i = 0; i < MAX_INCLUDE_DIRS; i++) {
      let dirPath = '/dev/null'; // Default to a safe path that won't cause issues （問題を起こさない安全なパスを既定値にする）

      if (i < includedDirs.length) {
        dirPath = includedDirs[i];
      }

      args.push('-D', `INCLUDE_DIR_${i}=${dirPath}`);
    }

    const finalArgv = cliArgs;

    // 【補足】最終的なコマンド: sandbox-exec -D ... -f <プロファイル> sh -c "<環境変数> <CLI 引数...>"
    // SANDBOX=sandbox-exec を設定することで、子の CLI は「既にサンドボックス内」と判断し再帰起動しない
    // （packages/cli/src/llm.tsx は process.env.SANDBOX が未設定のときだけサンドボックス起動を試みる）。
    args.push(
      '-f',
      profileFile,
      'sh',
      '-c',
      [
        ...(process.env['QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE'] === '1'
          ? ['ELECTRON_RUN_AS_NODE=1']
          : []),
        `SANDBOX=sandbox-exec`,
        `NODE_OPTIONS="${nodeOptions}"`,
        ...finalArgv.map((arg) => quote([arg])),
      ].join(' '),
    );
    // start and set up proxy if QWEN_SANDBOX_PROXY_COMMAND is set
    // QWEN_SANDBOX_PROXY_COMMAND が設定されていればプロキシを起動・設定する
    // 【補足】【推測】`*-proxied` プロファイルと組み合わせ、サンドボックス内の通信をホストのプロキシ（既定 localhost:8877）経由に限定する用途。
    const proxyCommand = process.env['QWEN_SANDBOX_PROXY_COMMAND'];
    let proxyProcess: ChildProcess | undefined = undefined;
    let sandboxProcess: ChildProcess | undefined = undefined;
    const sandboxEnv = { ...process.env };
    if (proxyCommand) {
      const proxy =
        process.env['HTTPS_PROXY'] ||
        process.env['https_proxy'] ||
        process.env['HTTP_PROXY'] ||
        process.env['http_proxy'] ||
        'http://localhost:8877';
      sandboxEnv['HTTPS_PROXY'] = proxy;
      sandboxEnv['https_proxy'] = proxy; // lower-case can be required, e.g. for curl （小文字版が必要なツールもある。例: curl）
      sandboxEnv['HTTP_PROXY'] = proxy;
      sandboxEnv['http_proxy'] = proxy;
      const noProxy = process.env['NO_PROXY'] || process.env['no_proxy'];
      if (noProxy) {
        sandboxEnv['NO_PROXY'] = noProxy;
        sandboxEnv['no_proxy'] = noProxy;
      }
      // Note: CodeQL flags this as js/shell-command-injection-from-environment.
      // This is intentional - CLI tool executes user-provided proxy commands.
      // 注: CodeQL はこれを js/shell-command-injection-from-environment として検出する。
      // これは意図的なもの ―― CLI ツールとしてユーザーが指定したプロキシコマンドを実行する。
      // 【補足】detached: true で新しいプロセスグループを作り、後で process.kill(-pid) でグループごと終了できるようにしている。
      proxyProcess = spawn('bash', ['-c', proxyCommand], {
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
      // install handlers to stop proxy on exit/signal
      // 終了時・シグナル受信時にプロキシを止めるハンドラーを登録する
      const stopProxy = () => {
        writeStderrLine('stopping proxy ...');
        if (proxyProcess?.pid) {
          process.kill(-proxyProcess.pid, 'SIGTERM');
        }
      };
      process.on('exit', stopProxy);
      process.on('SIGINT', stopProxy);
      process.on('SIGTERM', stopProxy);

      // Proxy stdout is intentionally not piped — it disrupts ink rendering.
      // プロキシの stdout は意図的にパイプしない ―― ink（ターミナル UI ライブラリ）の描画を乱すため。
      proxyProcess.stderr?.on('data', (data) => {
        writeStderrLine(data.toString());
      });
      // 【補足】プロキシが終了したらサンドボックスも止めて致命的エラーにする。イベントハンドラー内の throw は
      // 呼び出し元の Promise には伝わらず、未捕捉例外（uncaughtException）としてプロセスを終わらせる。
      proxyProcess.on('close', (code, signal) => {
        if (sandboxProcess?.pid) {
          process.kill(-sandboxProcess.pid, 'SIGTERM');
        }
        throw new FatalSandboxError(
          `Proxy command '${proxyCommand}' exited with code ${code}, signal ${signal}`,
        );
      });
      writeStderrLine('waiting for proxy to start ...');
      // 【補足】プロキシが 8877 番ポートで応答するまで 0.25 秒間隔でポーリングする。
      await execAsync(
        `until timeout 0.25 curl -s http://localhost:8877; do sleep 0.25; done`,
      );
    }
    // spawn child and let it inherit stdio
    // 子プロセスを起動し、標準入出力を引き継がせる
    // 【補足】親の stdin 読み取りを一時停止し、子プロセスが端末入力を直接受け取れるようにする。終了時に resume する。
    process.stdin.pause();
    sandboxProcess = spawn(config.command, args, {
      stdio: 'inherit',
      ...(childEnv ? { env: { ...process.env, ...childEnv } } : {}),
    });
    return new Promise((resolve, reject) => {
      sandboxProcess?.on('error', reject);
      sandboxProcess?.on('close', (code) => {
        process.stdin.resume();
        resolve(code ?? 1);
      });
    });
  }

  writeStderrLine(`hopping into sandbox (command: ${config.command}) ...`);

  // determine full path for qwen-code to distinguish linked vs installed setting
  // qwen-code のフルパスを求め、リンク（npm link）されたものかインストール版かを区別する
  const gcPath = fs.realpathSync(process.argv[1]);

  const projectSandboxDockerfile = path.join(
    SETTINGS_DIRECTORY_NAME,
    'sandbox.Dockerfile',
  );
  const isCustomProjectSandbox = fs.existsSync(projectSandboxDockerfile);

  const image = config.image;
  // `image` is optional on SandboxConfig because the in-place backends never
  // pull one; `loadSandboxConfig` only emits a container command together with
  // an image. Fail loudly rather than handing `undefined` to the runtime, where
  // it would stringify into an "undefined" image reference.
  //
  // 日本語
  // インプレース型のバックエンドはイメージを pull しないので、SandboxConfig の `image` は省略可能になっている。
  // `loadSandboxConfig` はコンテナ用コマンドを出すときは必ずイメージと一緒に出す。`undefined` をランタイムに
  // 渡すと文字列化されて "undefined" というイメージ参照になってしまうので、その前に明示的に失敗させる。
  if (!image) {
    throw new FatalSandboxError(
      `Sandbox command '${config.command}' requires an image`,
    );
  }
  const workdir = path.resolve(process.cwd());
  const containerWorkdir = getContainerPath(workdir);

  // if BUILD_SANDBOX is set, then call scripts/build_sandbox.js under qwen-code repo
  //
  // note this can only be done with binary linked from qwen-code repo
  //
  // 日本語
  // BUILD_SANDBOX が設定されていれば、qwen-code リポジトリの scripts/build_sandbox.js を呼ぶ。
  //
  // これは qwen-code リポジトリからリンクされたバイナリでのみ可能である点に注意。
  if (process.env['BUILD_SANDBOX']) {
    if (!gcPath.includes('qwen-code/packages/')) {
      throw new FatalSandboxError(
        'Cannot build sandbox using installed Qwen Code binary; ' +
          'run `npm link ./packages/cli` under QwenCode-cli repo to switch to linked binary.',
      );
    } else {
      writeStderrLine('building sandbox ...');
      const gcRoot = gcPath.split('/packages/')[0];
      // if project folder has sandbox.Dockerfile under project settings folder, use that
      // プロジェクトの設定フォルダーに sandbox.Dockerfile があれば、それを使う
      let buildArgs = '';
      const projectSandboxDockerfile = path.join(
        SETTINGS_DIRECTORY_NAME,
        'sandbox.Dockerfile',
      );
      if (isCustomProjectSandbox) {
        writeStderrLine(`using ${projectSandboxDockerfile} for sandbox`);
        buildArgs += `-f ${path.resolve(projectSandboxDockerfile)} -i ${image}`;
      }
      execSync(
        `cd ${gcRoot} && node scripts/build_sandbox.js -s ${buildArgs}`,
        {
          stdio: 'inherit',
          env: {
            ...process.env,
            QWEN_SANDBOX: config.command, // in case sandbox is enabled via flags (see config.ts under cli package) （フラグでサンドボックスが有効化された場合に備える。cli パッケージの config.ts を参照）
          },
        },
      );
    }
  }

  // stop if image is missing
  // イメージが無ければ中止する
  if (!(await ensureSandboxImageIsPresent(config.command, image))) {
    const remedy =
      image === LOCAL_DEV_SANDBOX_IMAGE_NAME
        ? 'Try running `npm run build:all` or `npm run build:sandbox` under the qwen-code repo to build it locally, or check the image name and your network connection.'
        : 'Please check the image name, your network connection, or notify qwen-code-dev@service.alibaba.com if the issue persists.';
    throw new FatalSandboxError(
      `Sandbox image '${image}' is missing or could not be pulled. ${remedy}`,
    );
  }

  // use interactive mode and auto-remove container on exit
  // run init binary inside container to forward signals & reap zombies
  // 対話モードで実行し、終了時にコンテナを自動削除する。
  // コンテナ内で init バイナリを動かし、シグナル転送とゾンビプロセスの回収を行う。
  const args = ['run', '-i', '--rm', '--init', '--workdir', containerWorkdir];

  // add custom flags from SANDBOX_FLAGS
  // SANDBOX_FLAGS のカスタムフラグを追加する
  // 【補足】shell-quote の parse() でシェル風に分割し、`$VAR` は process.env で展開する。
  // 演算子（`|` など）はオブジェクトとして返るので、型ガード付き filter で文字列だけを残す。
  if (process.env['SANDBOX_FLAGS']) {
    const flags = parse(process.env['SANDBOX_FLAGS'], process.env).filter(
      (f): f is string => typeof f === 'string',
    );
    args.push(...flags);
  }

  // add TTY only if stdin is TTY as well, i.e. for piped input don't init TTY in container
  // stdin も TTY の場合にだけ TTY を割り当てる。つまりパイプ入力ならコンテナ内で TTY を初期化しない
  if (process.stdin.isTTY) {
    args.push('-t');
  }

  // allow access to host.docker.internal
  // host.docker.internal（コンテナからホストへの名前）にアクセスできるようにする
  args.push('--add-host', 'host.docker.internal:host-gateway');

  // mount current directory as working directory in sandbox (set via --workdir)
  // カレントディレクトリをサンドボックス内の作業ディレクトリとしてマウントする（--workdir で設定）
  args.push('--volume', `${workdir}:${containerWorkdir}`);

  // Mount user settings at /home/node/.qwen and at the canonical host path
  // used by QWEN_HOME, unless that host path is already covered by a broader
  // runtime-dir mount below.
  //
  // 日本語
  // ユーザー設定を /home/node/.qwen と、QWEN_HOME が使うホスト上の正規パスの両方にマウントする。
  // ただし、そのホストパスが下のより広いランタイムディレクトリのマウントで既にカバーされる場合は除く。
  // 【補足】isSubpath(a, b) は「b が a の配下か」の判定。2 つのディレクトリの包含関係で
  // 重複マウント（Docker は同じマウント先の重複を拒否する）を避けている。両方向に含む＝同一ディレクトリ。
  const userSettingsDirOnHost = getUserSettingsDir();
  const runtimeBaseDirOnHost = Storage.getRuntimeBaseDir();
  const userSettingsDirRealPath = ensureDirectoryAndGetRealPath(
    userSettingsDirOnHost,
  );
  const runtimeBaseDirRealPath =
    ensureDirectoryAndGetRealPath(runtimeBaseDirOnHost);
  const userSettingsDirInSandbox = getContainerPath(
    `/home/node/${SETTINGS_DIRECTORY_NAME}`,
  );
  const userSettingsDirContainerPath = getContainerPath(
    userSettingsDirRealPath,
  );
  const runtimeBaseDirContainerPath = getContainerPath(runtimeBaseDirRealPath);
  const runtimeCoveredByUserSettings = isSubpath(
    userSettingsDirRealPath,
    runtimeBaseDirRealPath,
  );
  const userSettingsCoveredByRuntime = isSubpath(
    runtimeBaseDirRealPath,
    userSettingsDirRealPath,
  );
  const runtimeSameAsUserSettings =
    runtimeCoveredByUserSettings && userSettingsCoveredByRuntime;

  args.push(
    '--volume',
    `${userSettingsDirRealPath}:${userSettingsDirInSandbox}`,
  );
  if (
    (!userSettingsCoveredByRuntime || runtimeSameAsUserSettings) &&
    userSettingsDirInSandbox !== userSettingsDirContainerPath
  ) {
    args.push(
      '--volume',
      `${userSettingsDirRealPath}:${userSettingsDirContainerPath}`,
    );
  }

  // Pass QWEN_HOME so the sandboxed CLI resolves the global qwen dir to the
  // same path the host did, instead of relying on the /home/node/.qwen mount
  // being the default fallback.
  // QWEN_HOME を渡し、サンドボックス内の CLI がグローバルな qwen ディレクトリをホストと同じパスに解決するようにする。
  // /home/node/.qwen のマウントが既定のフォールバックであることに頼らないため。
  args.push('--env', `QWEN_HOME=${userSettingsDirContainerPath}`);

  // Mount the runtime base dir and pass QWEN_RUNTIME_DIR when it diverges
  // from the global qwen dir; otherwise the existing user-settings mount
  // already covers it.
  // ランタイム基底ディレクトリがグローバル qwen ディレクトリと異なる場合は、それをマウントし QWEN_RUNTIME_DIR を渡す。
  // そうでなければ既存のユーザー設定マウントで既にカバーされている。
  if (!runtimeCoveredByUserSettings) {
    args.push(
      '--volume',
      `${runtimeBaseDirRealPath}:${runtimeBaseDirContainerPath}`,
    );
  }
  if (!runtimeSameAsUserSettings) {
    args.push('--env', `QWEN_RUNTIME_DIR=${runtimeBaseDirContainerPath}`);
  }

  // mount os.tmpdir() as os.tmpdir() inside container
  // ホストの os.tmpdir() をコンテナ内の同じパスにマウントする
  args.push('--volume', `${os.tmpdir()}:${getContainerPath(os.tmpdir())}`);

  // mount gcloud config directory if it exists
  // gcloud の設定ディレクトリがあれば読み取り専用（:ro）でマウントする
  const gcloudConfigDir = path.join(os.homedir(), '.config', 'gcloud');
  if (fs.existsSync(gcloudConfigDir)) {
    args.push(
      '--volume',
      `${gcloudConfigDir}:${getContainerPath(gcloudConfigDir)}:ro`,
    );
  }

  // mount ADC file if GOOGLE_APPLICATION_CREDENTIALS is set
  // GOOGLE_APPLICATION_CREDENTIALS が設定されていれば ADC（Application Default Credentials）ファイルをマウントする
  if (process.env['GOOGLE_APPLICATION_CREDENTIALS']) {
    const adcFile = process.env['GOOGLE_APPLICATION_CREDENTIALS'];
    if (fs.existsSync(adcFile)) {
      args.push('--volume', `${adcFile}:${getContainerPath(adcFile)}:ro`);
      args.push(
        '--env',
        `GOOGLE_APPLICATION_CREDENTIALS=${getContainerPath(adcFile)}`,
      );
    }
  }

  // mount paths listed in SANDBOX_MOUNTS
  // SANDBOX_MOUNTS に列挙されたパスをマウントする
  if (process.env['SANDBOX_MOUNTS']) {
    for (let mount of process.env['SANDBOX_MOUNTS'].split(',')) {
      if (mount.trim()) {
        // parse mount as from:to:opts
        // マウント指定を from:to:opts として解析する
        const { from, to, opts } = parseSandboxMountSpec(mount);
        mount = `${from}:${to}:${opts}`;
        // check that from path is absolute
        // from パスが絶対パスであることを確認する
        if (!path.isAbsolute(from)) {
          throw new FatalSandboxError(
            `Path '${from}' listed in SANDBOX_MOUNTS must be absolute`,
          );
        }
        // check that from path exists on host
        // from パスがホスト上に存在することを確認する
        if (!fs.existsSync(from)) {
          throw new FatalSandboxError(
            `Missing mount path '${from}' listed in SANDBOX_MOUNTS`,
          );
        }
        writeStderrLine(`SANDBOX_MOUNTS: ${from} -> ${to} (${opts})`);
        args.push('--volume', mount);
      }
    }
  }

  // expose env-specified ports on the sandbox
  // 環境変数で指定されたポートをサンドボックスで公開する
  ports().forEach((p) => args.push('--publish', `${p}:${p}`));

  // if debugging is explicitly enabled, expose debugging port
  // デバッグが明示的に有効なら、デバッグ用ポートを公開する
  if (isDebugEnabled()) {
    const debugPort = process.env['DEBUG_PORT'] || '9229';
    args.push(`--publish`, `${debugPort}:${debugPort}`);
  }

  // copy proxy environment variables, replacing localhost with SANDBOX_PROXY_NAME
  // copy as both upper-case and lower-case as is required by some utilities
  // QWEN_SANDBOX_PROXY_COMMAND implies HTTPS_PROXY unless HTTP_PROXY is set
  //
  // 日本語
  // プロキシ関連の環境変数をコピーし、localhost を SANDBOX_PROXY_NAME（プロキシコンテナ名）に置き換える。
  // 一部のユーティリティが要求するため、大文字・小文字の両方でコピーする。
  // QWEN_SANDBOX_PROXY_COMMAND は、HTTP_PROXY が設定されていない限り HTTPS_PROXY を意味する。
  // 【補足】実装上は HTTPS_PROXY → https_proxy → HTTP_PROXY → http_proxy → 既定値 の順で最初に見つかった値を
  // 4 つの変数すべてに設定している。
  const proxyCommand = process.env['QWEN_SANDBOX_PROXY_COMMAND'];

  if (proxyCommand) {
    let proxy =
      process.env['HTTPS_PROXY'] ||
      process.env['https_proxy'] ||
      process.env['HTTP_PROXY'] ||
      process.env['http_proxy'] ||
      'http://localhost:8877';
    proxy = proxy.replace('localhost', SANDBOX_PROXY_NAME);
    if (proxy) {
      args.push('--env', `HTTPS_PROXY=${proxy}`);
      args.push('--env', `https_proxy=${proxy}`); // lower-case can be required, e.g. for curl （小文字版が必要なツールもある。例: curl）
      args.push('--env', `HTTP_PROXY=${proxy}`);
      args.push('--env', `http_proxy=${proxy}`);
    }
    const noProxy = process.env['NO_PROXY'] || process.env['no_proxy'];
    if (noProxy) {
      args.push('--env', `NO_PROXY=${noProxy}`);
      args.push('--env', `no_proxy=${noProxy}`);
    }

    // if using proxy, switch to internal networking through proxy
    // プロキシを使う場合は、プロキシ経由の内部ネットワーク（--internal: 外部に直接出られない）に切り替える
    // 【補足】`network inspect A || network create A` は「無ければ作る」の冪等な書き方。
    if (proxy) {
      execSync(
        `${config.command} network inspect ${SANDBOX_NETWORK_NAME} || ${config.command} network create --internal ${SANDBOX_NETWORK_NAME}`,
      );
      args.push('--network', SANDBOX_NETWORK_NAME);
      // if proxy command is set, create a separate network w/ host access (i.e. non-internal)
      // we will run proxy in its own container connected to both host network and internal network
      // this allows proxy to work even on rootless podman on macos with host<->vm<->container isolation
      //
      // 日本語
      // プロキシコマンドが設定されている場合、ホストにアクセスできる別のネットワーク（internal でないもの）を作る。
      // プロキシは独自のコンテナで動かし、ホスト側ネットワークと内部ネットワークの両方に接続する。
      // これにより、ホスト↔VM↔コンテナが分離された macOS 上の rootless podman でもプロキシが動作する。
      if (proxyCommand) {
        execSync(
          `${config.command} network inspect ${SANDBOX_PROXY_NAME} || ${config.command} network create ${SANDBOX_PROXY_NAME}`,
        );
      }
    }
  }

  // name container after image, plus random suffix to avoid conflicts
  // コンテナ名はイメージ名に、衝突回避のためのランダムな接尾辞を付けたものにする
  const imageName = parseSandboxImageName(image);
  const isIntegrationTest =
    process.env['QWEN_CODE_INTEGRATION_TEST'] === 'true';
  let containerName;
  if (isIntegrationTest) {
    containerName = `qwen-code-integration-test-${randomBytes(4).toString(
      'hex',
    )}`;
    writeStderrLine(`ContainerName: ${containerName}`);
  } else {
    // Random suffix, NOT a counted index: several runner registrations can
    // share one docker daemon (the CI pool packs multiple runners per
    // host), and the old count-then-run window let concurrent launches
    // pick the same index — docker then rejects the loser's `docker run`
    // with a name Conflict (exit 125). Observed at scale: 7 of 14 legs of
    // one autofix scan lost that race in a single tick. Consumers that
    // need the name parse it from the line below rather than predicting
    // it, and cleanup tooling matches on the image-name prefix, so the
    // suffix shape is free to be collision-proof.
    //
    // 日本語
    // 連番ではなくランダムな接尾辞にしている: 複数のランナー登録が 1 つの docker デーモンを共有することがあり
    // （CI プールは 1 ホストに複数のランナーを詰め込む）、以前の「数えてから run する」方式の隙間では
    // 同時起動が同じ番号を選び得た ―― その場合 docker は負けた側の `docker run` を名前の衝突（Conflict, 終了コード 125）で
    // 拒否する。大規模環境で実際に観測された: ある autofix スキャンの 14 本中 7 本が 1 回の tick でこの競合に負けた。
    // 名前が必要な利用側は予測せず下の行から解析し、後片付けツールはイメージ名の接頭辞で照合するので、
    // 接尾辞の形は衝突しない形に自由に変えてよい。
    containerName = `${imageName}-${randomBytes(4).toString('hex')}`;
    writeStderrLine(`ContainerName (regular): ${containerName}`);
  }
  args.push('--name', containerName);
  // 【補足】ホスト名は 64 文字以下という制限（Linux の HOST_NAME_MAX）があるため、超える場合は設定しない。
  if (containerName.length <= 64) {
    args.push('--hostname', containerName);
  }

  // copy QWEN_CODE_TEST_VAR for integration tests
  // 統合テスト用に QWEN_CODE_TEST_VAR をコピーする
  if (process.env['QWEN_CODE_TEST_VAR']) {
    args.push(
      '--env',
      `QWEN_CODE_TEST_VAR=${process.env['QWEN_CODE_TEST_VAR']}`,
    );
  }
  args.push(...getSandboxPassthroughEnvArgs());
  // 【補足】以下のパス系の環境変数は、値を getContainerPath() でコンテナ内の表記に変換して渡す（Windows 以外では値はそのまま）。
  // ファイル自体がコンテナから見えるかどうかはマウント次第（下の信頼ストアのコメント参照）。
  if (process.env['QWEN_CODE_MCP_APPROVALS_PATH']) {
    args.push(
      '--env',
      `QWEN_CODE_MCP_APPROVALS_PATH=${getContainerPath(
        process.env['QWEN_CODE_MCP_APPROVALS_PATH'],
      )}`,
    );
  }
  if (process.env['QWEN_CODE_HOOK_APPROVALS_PATH']) {
    args.push(
      '--env',
      `QWEN_CODE_HOOK_APPROVALS_PATH=${getContainerPath(
        process.env['QWEN_CODE_HOOK_APPROVALS_PATH'],
      )}`,
    );
  }
  // A custom trust store is the folder-trust feature's only authority; the
  // container cannot see the host path, and its fallback (QWEN_HOME) may not
  // hold the decision either, so workspace hooks and settings stay withheld.
  //
  // 日本語
  // カスタムの信頼ストアはフォルダー信頼（folder trust）機能の唯一の判断根拠である。コンテナからはホストのパスが
  // 見えず、そのフォールバック（QWEN_HOME）も判断を保持していないかもしれないので、（渡さなければ）
  // ワークスペースのフックや設定が保留されたままになる。
  if (process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH']) {
    args.push(
      '--env',
      `QWEN_CODE_TRUSTED_FOLDERS_PATH=${getContainerPath(
        process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'],
      )}`,
    );
  }
  if (process.env['QWEN_CODE_WARNINGS_FILE']) {
    args.push(
      '--env',
      `QWEN_CODE_WARNINGS_FILE=${getContainerPath(
        process.env['QWEN_CODE_WARNINGS_FILE'],
      )}`,
    );
  }

  // copy GEMINI_API_KEY(s)
  // GEMINI_API_KEY 系をコピーする（認証情報をコンテナ内の CLI に渡す）
  if (process.env['GEMINI_API_KEY']) {
    args.push('--env', `GEMINI_API_KEY=${process.env['GEMINI_API_KEY']}`);
  }
  if (process.env['GOOGLE_API_KEY']) {
    args.push('--env', `GOOGLE_API_KEY=${process.env['GOOGLE_API_KEY']}`);
  }

  // copy OPENAI_API_KEY and related env vars for Qwen
  // Qwen 用に OPENAI_API_KEY と関連する環境変数をコピーする（OpenAI 互換 API の接続設定）
  if (process.env['OPENAI_API_KEY']) {
    args.push('--env', `OPENAI_API_KEY=${process.env['OPENAI_API_KEY']}`);
  }
  if (process.env['OPENAI_BASE_URL']) {
    args.push('--env', `OPENAI_BASE_URL=${process.env['OPENAI_BASE_URL']}`);
  }
  if (process.env['OPENAI_MODEL']) {
    args.push('--env', `OPENAI_MODEL=${process.env['OPENAI_MODEL']}`);
  }
  if (process.env['OPENAI_WIRE_API']) {
    args.push('--env', `OPENAI_WIRE_API=${process.env['OPENAI_WIRE_API']}`);
  }
  if (process.env['QWEN_MODEL']) {
    args.push('--env', `QWEN_MODEL=${process.env['QWEN_MODEL']}`);
  }

  // copy GOOGLE_GENAI_USE_VERTEXAI
  // GOOGLE_GENAI_USE_VERTEXAI をコピーする
  if (process.env['GOOGLE_GENAI_USE_VERTEXAI']) {
    args.push(
      '--env',
      `GOOGLE_GENAI_USE_VERTEXAI=${process.env['GOOGLE_GENAI_USE_VERTEXAI']}`,
    );
  }

  // copy GOOGLE_GENAI_USE_GCA
  // GOOGLE_GENAI_USE_GCA をコピーする
  if (process.env['GOOGLE_GENAI_USE_GCA']) {
    args.push(
      '--env',
      `GOOGLE_GENAI_USE_GCA=${process.env['GOOGLE_GENAI_USE_GCA']}`,
    );
  }

  // copy GOOGLE_CLOUD_PROJECT
  // GOOGLE_CLOUD_PROJECT をコピーする
  if (process.env['GOOGLE_CLOUD_PROJECT']) {
    args.push(
      '--env',
      `GOOGLE_CLOUD_PROJECT=${process.env['GOOGLE_CLOUD_PROJECT']}`,
    );
  }

  // copy GOOGLE_CLOUD_LOCATION
  // GOOGLE_CLOUD_LOCATION をコピーする
  if (process.env['GOOGLE_CLOUD_LOCATION']) {
    args.push(
      '--env',
      `GOOGLE_CLOUD_LOCATION=${process.env['GOOGLE_CLOUD_LOCATION']}`,
    );
  }

  // copy GEMINI_MODEL
  // GEMINI_MODEL をコピーする
  if (process.env['GEMINI_MODEL']) {
    args.push('--env', `GEMINI_MODEL=${process.env['GEMINI_MODEL']}`);
  }

  // copy TERM and COLORTERM to try to maintain terminal setup
  // 端末設定を維持するため TERM と COLORTERM をコピーする
  if (process.env['TERM']) {
    args.push('--env', `TERM=${process.env['TERM']}`);
  }
  if (process.env['COLORTERM']) {
    args.push('--env', `COLORTERM=${process.env['COLORTERM']}`);
  }

  // Pass through IDE mode environment variables
  // IDE モード用の環境変数を引き継ぐ
  for (const envVar of [
    'QWEN_CODE_IDE_SERVER_PORT',
    'QWEN_CODE_IDE_WORKSPACE_PATH',
    'TERM_PROGRAM',
  ]) {
    if (process.env[envVar]) {
      args.push('--env', `${envVar}=${process.env[envVar]}`);
    }
  }

  // copy VIRTUAL_ENV if under working directory
  // also mount-replace VIRTUAL_ENV directory with <project_settings>/sandbox.venv
  // sandbox can then set up this new VIRTUAL_ENV directory using sandbox.bashrc (see below)
  // directory will be empty if not set up, which is still preferable to having host binaries
  //
  // 日本語
  // VIRTUAL_ENV が作業ディレクトリ配下ならコピーする。
  // さらに VIRTUAL_ENV ディレクトリを <プロジェクト設定>/sandbox.venv でマウント置換する。
  // サンドボックスは sandbox.bashrc（上記 entrypoint 参照）でこの新しい VIRTUAL_ENV ディレクトリを準備できる。
  // 準備しなければディレクトリは空になるが、それでもホストのバイナリ（コンテナ OS で動かない可能性がある）を
  // 持ち込むよりは望ましい。
  const virtualEnv = process.env['VIRTUAL_ENV'];
  if (
    virtualEnv &&
    isContainerPathWithinWorkdir(
      getContainerPath(workdir),
      getContainerPath(virtualEnv),
    )
  ) {
    const sandboxVenvPath = path.resolve(
      SETTINGS_DIRECTORY_NAME,
      'sandbox.venv',
    );
    if (!fs.existsSync(sandboxVenvPath)) {
      fs.mkdirSync(sandboxVenvPath, { recursive: true });
    }
    args.push('--volume', `${sandboxVenvPath}:${getContainerPath(virtualEnv)}`);
    args.push('--env', `VIRTUAL_ENV=${getContainerPath(virtualEnv)}`);
  }

  // copy additional environment variables from SANDBOX_ENV
  // SANDBOX_ENV（カンマ区切りの key=value）から追加の環境変数をコピーする
  if (process.env['SANDBOX_ENV']) {
    for (let env of process.env['SANDBOX_ENV'].split(',')) {
      if ((env = env.trim())) {
        if (env.includes('=')) {
          writeStderrLine(`SANDBOX_ENV: ${env}`);
          args.push('--env', env);
        } else {
          throw new FatalSandboxError(
            'SANDBOX_ENV must be a comma-separated list of key=value pairs',
          );
        }
      }
    }
  }

  // 【補足】childEnv は `--env NAME`（値なし）で渡す。docker は値を spawn 時の環境（下で childEnv をマージ）から読むので、
  // コマンドライン（ps 等で見える）に値を出さずに済む。
  for (const name of Object.keys(childEnv ?? {})) {
    args.push('--env', name);
  }

  // copy NODE_OPTIONS
  // NODE_OPTIONS をコピーする（ホストの値と nodeArgs を連結）
  const existingNodeOptions = process.env['NODE_OPTIONS'] || '';
  const allNodeOptions = [
    ...(existingNodeOptions ? [existingNodeOptions] : []),
    ...nodeArgs,
  ].join(' ');

  if (allNodeOptions.length > 0) {
    args.push('--env', `NODE_OPTIONS="${allNodeOptions}"`);
  }

  // set SANDBOX as container name
  // SANDBOX 環境変数にコンテナ名を設定する（内側の CLI がサンドボックス内であることを認識する）
  args.push('--env', `SANDBOX=${containerName}`);

  // for podman only, use empty --authfile to skip unnecessary auth refresh overhead
  // podman の場合のみ、空の --authfile を使って不要な認証更新のオーバーヘッドを省く
  if (config.command === 'podman') {
    const emptyAuthFilePath = path.join(os.tmpdir(), 'empty_auth.json');
    fs.writeFileSync(emptyAuthFilePath, '{}', 'utf-8');
    args.push('--authfile', emptyAuthFilePath);
  }

  // Determine if the current user's UID/GID should be passed to the sandbox.
  // See shouldUseCurrentUserInSandbox for more details.
  // 現在のユーザーの UID/GID をサンドボックスに渡すべきかを判定する。詳細は shouldUseCurrentUserInSandbox を参照。
  let userFlag = '';
  const finalEntrypoint = entrypoint(workdir, cliArgs);

  // Check if we should use current user's UID/GID in sandbox
  // In integration test mode, we still respect SANDBOX_SET_UID_GID to allow
  // tests that need to access host's ~/.qwen (e.g., --resume functionality)
  // 現在のユーザーの UID/GID をサンドボックスで使うべきか確認する。
  // 統合テストモードでも SANDBOX_SET_UID_GID を尊重し、ホストの ~/.qwen にアクセスする必要があるテスト
  // （例: --resume 機能）を可能にする。
  const useCurrentUser = await shouldUseCurrentUserInSandbox();

  if (useCurrentUser) {
    // SANDBOX_SET_UID_GID is enabled: create user with host's UID/GID
    // This includes integration test mode with SANDBOX_SET_UID_GID=true,
    // allowing tests that need to access host's ~/.qwen (e.g., --resume) to work.
    // For the user-creation logic to work, the container must start as root.
    // The entrypoint script then handles dropping privileges to the correct user.
    //
    // 日本語
    // SANDBOX_SET_UID_GID が有効: ホストの UID/GID を持つユーザーを作る。
    // SANDBOX_SET_UID_GID=true の統合テストモードもここに含まれ、ホストの ~/.qwen へのアクセスが必要なテスト
    // （例: --resume）が動作するようにする。ユーザー作成ロジックが動くには、コンテナは root で起動しなければならない。
    // その後、エントリポイントのスクリプトが正しいユーザーへの権限降格を担う。
    args.push('--user', 'root');

    const uid = execSync('id -u').toString().trim();
    const gid = execSync('id -g').toString().trim();

    // Instead of passing --user to the main sandbox container, we let it
    // start as root, then create a user with the host's UID/GID, and
    // finally switch to that user to run the qwen process. This is
    // necessary on Linux to ensure the user exists within the
    // container's /etc/passwd file, which is required by os.userInfo().
    //
    // 日本語
    // メインのサンドボックスコンテナに --user を渡す代わりに、root で起動させ、ホストの UID/GID を持つ
    // ユーザーを作り、最後にそのユーザーに切り替えて qwen プロセスを実行する。Linux では、os.userInfo() が
    // 必要とするコンテナ内の /etc/passwd にユーザーが存在することを保証するため、これが必要になる。
    const username = 'qwen';
    const homeDir = getContainerPath(os.homedir());

    const setupUserCommands = [
      // Use -f with groupadd to avoid errors if the group already exists.
      // グループが既に存在してもエラーにならないよう groupadd に -f を付ける。
      `groupadd -f -g ${gid} ${username}`,
      // Create user only if it doesn't exist. Use -o for non-unique UID and
      // -m so the passed-through HOME exists inside the container.
      // ユーザーが存在しない場合だけ作る。UID の重複を許す -o と、引き継いだ HOME がコンテナ内に
      // 存在するようにする -m を付ける。
      `id -u ${username} &>/dev/null || useradd -o -m -u ${uid} -g ${gid} -d ${homeDir} -s /bin/bash ${username}`,
    ].join(' && ');

    const originalCommand = finalEntrypoint[2];
    // 【補足】シングルクォートで囲むため、コマンド内の ' を '\'' （クォートを閉じ→エスケープした ' →再度開く）に置換する。
    const escapedOriginalCommand = originalCommand.replace(/'/g, "'\\''");

    // Use `su -p` to preserve the environment.
    // 環境変数を保持するため `su -p` を使う。
    const suCommand = `su -p ${username} -c '${escapedOriginalCommand}'`;

    // The entrypoint is always `['bash', '-c', '<command>']`, so we modify the command part.
    // エントリポイントは常に `['bash', '-c', '<コマンド>']` なので、コマンド部分を書き換える。
    finalEntrypoint[2] = `${setupUserCommands} && ${suCommand}`;

    // We still need userFlag for the simpler proxy container, which does not have this issue.
    // より単純なプロキシコンテナ（この問題を持たない）用には、引き続き userFlag が必要。
    userFlag = `--user ${uid}:${gid}`;
    // When forcing a UID in the sandbox, $HOME can be reset to '/', so we copy $HOME as well.
    // サンドボックスで UID を強制すると $HOME が '/' にリセットされ得るので、$HOME もコピーする。
    args.push('--env', `HOME=${os.homedir()}`);
  } else if (isIntegrationTest) {
    // Integration test mode with UID/GID matching disabled: use root
    // UID/GID 一致が無効な統合テストモード: root を使う
    args.push('--user', 'root');
    userFlag = '--user root';
  }
  // else: non-IT mode with UID/GID matching disabled - use image default user (node)
  // それ以外: UID/GID 一致が無効な非統合テストモード ― イメージ既定のユーザー（node）を使う

  // push container image name
  // コンテナイメージ名を追加する
  args.push(image);

  // push container entrypoint (including args)
  // コンテナのエントリポイント（引数を含む）を追加する
  args.push(...finalEntrypoint);

  // start and set up proxy if QWEN_SANDBOX_PROXY_COMMAND is set
  // QWEN_SANDBOX_PROXY_COMMAND が設定されていればプロキシを起動・設定する
  let proxyProcess: ChildProcess | undefined = undefined;
  let sandboxProcess: ChildProcess | undefined = undefined;

  if (proxyCommand) {
    // run proxyCommand in its own container
    // proxyCommand を専用のコンテナで実行する（ホストの 8877 番ポートに公開）
    const proxyContainerCommand = `${config.command} run --rm --init ${userFlag} --name ${SANDBOX_PROXY_NAME} --network ${SANDBOX_PROXY_NAME} -p 8877:8877 -v ${process.cwd()}:${workdir} --workdir ${workdir} ${image} ${proxyCommand}`;
    const isWindows = os.platform() === 'win32';
    const proxyShell = isWindows ? 'cmd.exe' : 'bash';
    const proxyShellArgs = isWindows
      ? ['/c', proxyContainerCommand]
      : ['-c', proxyContainerCommand];
    // Note: CodeQL flags this as js/shell-command-injection-from-environment.
    // This is intentional - CLI tool executes user-provided proxy commands in container.
    // 注: CodeQL はこれを js/shell-command-injection-from-environment として検出する。
    // これは意図的なもの ―― CLI ツールとしてユーザーが指定したプロキシコマンドをコンテナ内で実行する。
    proxyProcess = spawn(proxyShell, proxyShellArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    // install handlers to stop proxy on exit/signal
    // 終了時・シグナル受信時にプロキシを止めるハンドラーを登録する
    const stopProxy = () => {
      writeStderrLine('stopping proxy container ...');
      execSync(`${config.command} rm -f ${SANDBOX_PROXY_NAME}`);
    };
    process.on('exit', stopProxy);
    process.on('SIGINT', stopProxy);
    process.on('SIGTERM', stopProxy);

    // Proxy stdout is intentionally not piped — it disrupts ink rendering.
    // プロキシの stdout は意図的にパイプしない ―― ink（ターミナル UI ライブラリ）の描画を乱すため。
    proxyProcess.stderr?.on('data', (data) => {
      writeStderrLine(data.toString().trim());
    });
    proxyProcess.on('close', (code, signal) => {
      if (sandboxProcess?.pid) {
        process.kill(-sandboxProcess.pid, 'SIGTERM');
      }
      throw new FatalSandboxError(
        `Proxy container command '${proxyContainerCommand}' exited with code ${code}, signal ${signal}`,
      );
    });
    writeStderrLine('waiting for proxy to start ...');
    await execAsync(
      `until timeout 0.25 curl -s http://localhost:8877; do sleep 0.25; done`,
    );
    // connect proxy container to sandbox network
    // (workaround for older versions of docker that don't support multiple --network args)
    // プロキシコンテナをサンドボックスのネットワークにも接続する
    // （複数の --network 引数に対応しない古い docker への回避策）
    await execAsync(
      `${config.command} network connect ${SANDBOX_NETWORK_NAME} ${SANDBOX_PROXY_NAME}`,
    );
  }

  // spawn child and let it inherit stdio
  // 子プロセスを起動し、標準入出力を引き継がせる
  process.stdin.pause();
  sandboxProcess = spawn(config.command, args, {
    stdio: 'inherit',
    ...(childEnv ? { env: { ...process.env, ...childEnv } } : {}),
  });

  // 【補足】子プロセスの起動失敗（コマンドが見つからない等）は reject、正常・異常終了は終了コードで resolve する。
  return new Promise<number>((resolve, reject) => {
    sandboxProcess.on('error', (err) => {
      writeStderrLine(`Sandbox process error: ${err}`);
      reject(err);
    });

    sandboxProcess?.on('close', (code, signal) => {
      process.stdin.resume();
      if (code !== 0 && code !== null) {
        writeStderrLine(
          `Sandbox process exited with code: ${code}, signal: ${signal}`,
        );
      }
      resolve(code ?? 1);
    });
  });
}

// Helper functions to ensure sandbox image is present
// サンドボックスイメージの存在を保証するためのヘルパー関数群
async function imageExists(sandbox: string, image: string): Promise<boolean> {
  return new Promise((resolve) => {
    // `images -q` lists repository:tag entries only, so a digest reference
    // (`repo@sha256:…`) lists empty even when its content is local — forcing
    // a needless registry round-trip for content already present. `image
    // inspect` resolves digest references against local content offline
    // (#9527).
    //
    // 日本語
    // `images -q` は repository:tag のエントリしか列挙しないので、ダイジェスト参照（`repo@sha256:…`）は
    // 内容がローカルにあっても空として表示される ―― その結果、既にある内容のために不要なレジストリ往復が
    // 発生する。`image inspect` はダイジェスト参照をオフラインでローカルの内容に対して解決できる（#9527）。
    const args = ['image', 'inspect', '--format', '{{.Id}}', image];
    const checkProcess = spawn(sandbox, args);

    let stdoutData = '';
    if (checkProcess.stdout) {
      checkProcess.stdout.on('data', (data) => {
        stdoutData += data.toString();
      });
    }

    checkProcess.on('error', (err) => {
      writeStderrLine(
        `Failed to start '${sandbox}' command for image check: ${err.message}`,
      );
      resolve(false);
    });

    checkProcess.on('close', () => {
      // Non-zero exit code may indicate docker daemon not running, etc.
      // The primary success indicator is non-empty stdoutData.
      // 0 以外の終了コードは docker デーモンが動いていない等を示し得る。
      // 成功の主な指標は stdoutData が空でないこと。
      resolve(stdoutData.trim() !== '');
    });
  });
}

// 【補足】`<docker|podman> pull <image>` を実行し、成功（終了コード 0）なら true。
// 出力はすべて stderr に転送して進捗を見せる。失敗時も例外を投げず false を返す。
// cleanup() で登録したリスナーを外し、リソースリークを防ぐ。
async function pullImage(sandbox: string, image: string): Promise<boolean> {
  writeStderrLine(`Attempting to pull image ${image} using ${sandbox}...`);
  return new Promise((resolve) => {
    const args = ['pull', image];
    const pullProcess = spawn(sandbox, args, { stdio: 'pipe' });

    let stderrData = '';

    const onStdoutData = (data: Buffer) => {
      writeStderrLine(data.toString().trim()); // Show pull progress （pull の進捗を表示）
    };

    const onStderrData = (data: Buffer) => {
      stderrData += data.toString();
      writeStderrLine(data.toString().trim()); // Show pull errors/info from the command itself （コマンド自身が出すエラーや情報を表示）
    };

    const onError = (err: Error) => {
      writeStderrLine(
        `Failed to start '${sandbox} pull ${image}' command: ${err.message}`,
      );
      cleanup();
      resolve(false);
    };

    const onClose = (code: number | null) => {
      if (code === 0) {
        writeStderrLine(`Successfully pulled image ${image}.`);
        cleanup();
        resolve(true);
      } else {
        writeStderrLine(
          `Failed to pull image ${image}. '${sandbox} pull ${image}' exited with code ${code}.`,
        );
        if (stderrData.trim()) {
          // Details already printed by the stderr listener above
          // 詳細は上の stderr リスナーで既に表示済み
        }
        cleanup();
        resolve(false);
      }
    };

    const cleanup = () => {
      if (pullProcess.stdout) {
        pullProcess.stdout.removeListener('data', onStdoutData);
      }
      if (pullProcess.stderr) {
        pullProcess.stderr.removeListener('data', onStderrData);
      }
      pullProcess.removeListener('error', onError);
      pullProcess.removeListener('close', onClose);
      if (pullProcess.connected) {
        pullProcess.disconnect();
      }
    };

    if (pullProcess.stdout) {
      pullProcess.stdout.on('data', onStdoutData);
    }
    if (pullProcess.stderr) {
      pullProcess.stderr.on('data', onStderrData);
    }
    pullProcess.on('error', onError);
    pullProcess.on('close', onClose);
  });
}

// 【補足】イメージを確保する: ローカルにあれば true、ローカル開発用イメージ名なら（自分でビルドすべきなので）false、
// それ以外は pull を試み、pull 後に再度存在確認して結果を返す。start_sandbox() のコンテナ分岐から呼ばれる。
async function ensureSandboxImageIsPresent(
  sandbox: string,
  image: string,
): Promise<boolean> {
  writeStderrLine(`Checking for sandbox image: ${image}`);
  if (await imageExists(sandbox, image)) {
    writeStderrLine(`Sandbox image ${image} found locally.`);
    return true;
  }

  writeStderrLine(`Sandbox image ${image} not found locally.`);
  if (image === LOCAL_DEV_SANDBOX_IMAGE_NAME) {
    // user needs to build the image themselves
    // ユーザーが自分でイメージをビルドする必要がある
    return false;
  }

  if (await pullImage(sandbox, image)) {
    // After attempting to pull, check again to be certain
    // pull を試みた後、確実を期すためにもう一度確認する
    if (await imageExists(sandbox, image)) {
      writeStderrLine(`Sandbox image ${image} is now available after pulling.`);
      return true;
    } else {
      writeStderrLine(
        `Sandbox image ${image} still not found after a pull attempt. This might indicate an issue with the image name or registry, or the pull command reported success but failed to make the image available.`,
      );
      return false;
    }
  }

  writeStderrLine(
    `Failed to obtain sandbox image ${image} after check and pull attempt.`,
  );
  return false; // Pull command failed or image still not present （pull コマンドが失敗したか、イメージがまだ存在しない）
}
