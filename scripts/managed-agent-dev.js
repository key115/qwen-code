#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * One-shot development launcher for the Managed Agent dual-path Web Shell.
 *
 * Starts, from TypeScript source, with each stage serialized:
 *   - an ordinary `qwen serve` daemon (existing WebShell panels),
 *   - a private Hosted Harness (`--profile hosted-harness`),
 * then waits for the Spring Managed Agent Server (started separately with
 * Maven — see the env file it writes) and finally opens the Web Shell Vite
 * dev server with the Managed panel selected.
 *
 * Usage: npm run dev:managed-agent -- [--daemon-port N] [--harness-port N]
 *        [--java-url URL] [--tenant ID] [--workspace PATH] [--skip-java-wait]
 *
 * 日本語
 * Managed Agent の「デュアルパス」Web Shell 用の、ワンショット開発ランチャー。
 *
 * TypeScript ソースから、各段階を順番に（直列に）起動する:
 *   - 通常の `qwen serve` デーモン（既存の WebShell パネル用）
 *   - 非公開の Hosted Harness（`--profile hosted-harness`）
 * 次に Spring 製の Managed Agent Server（Maven で別途起動する。このスクリプトが
 * 書き出す env ファイルを参照）の起動を待ち、最後に Managed パネルを選択した状態で
 * Web Shell の Vite 開発サーバーを開く。
 *
 * 使い方: 上記 Usage のとおり（npm run dev:managed-agent -- [オプション]）。
 *
 * 【補足】登場する 4 つのプロセスの関係:
 *   ブラウザ ─ Web Shell（Vite, :5174）─┬─ 通常デーモン（qwen serve, :4170）
 *                                      └─ Java の Spring サーバー（:8080）
 *                                              └─ Hosted Harness（qwen serve, :4270）
 * Spring サーバーは Harness をトークン（QWEN_MANAGED_AGENT_HARNESS_TOKEN）と
 * capability digest で認証して呼び出す。これらの秘密値は毎回ランダム生成され、
 * spring.env ファイル経由で Spring 側に渡される。
 * 起動したすべての子プロセスは、終了時（Ctrl+C 等）にまとめて停止される。
 */

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { platform, tmpdir } from 'node:os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const args = process.argv.slice(2);
const isWin = platform() === 'win32';

const HOST = '127.0.0.1';
// Vite binds 'localhost' (IPv6-first hosts resolve it to ::1 only), and the
// web banner must spell the same host Vite bound.
// Vite は 'localhost' にバインドする（IPv6 優先のホストでは ::1 だけに解決される）ため、
// 画面に表示する Web の URL も Vite がバインドしたのと同じホスト名にしなければならない。
const WEB_HOST = 'localhost';
const DEFAULT_DAEMON_PORT = 4170;
const DEFAULT_HARNESS_PORT = 4270;
const DEFAULT_WEB_PORT = 5174;
const DEFAULT_JAVA_URL = 'http://127.0.0.1:8080';
const DEFAULT_TENANT = 'local-java-demo';
const MAX_PORT_ATTEMPTS = 10;
// Identical to TenantContextFilter.java TENANT_PATTERN — the value becomes
// the X-Qwen-Tenant-Id header, which Spring rejects with 400 invalid_tenant.
// TenantContextFilter.java の TENANT_PATTERN と同一。この値は X-Qwen-Tenant-Id
// ヘッダーになり、形式が違うと Spring が 400 invalid_tenant で拒否する。
const TENANT_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
// Since #12754 the Hosted Harness answers 400 invalid_managed_session_store to
// any POST /session without a managedSessionStore descriptor, and Spring only
// sends one when its HTTP Session Store is enabled — without it every Managed
// Turn fails with hosted_harness_rejected. The Harness calls the Store back on
// the Spring URL, i.e. the same --java-url the web proxy uses.
// #12754 以降、Hosted Harness は managedSessionStore 記述子を持たない POST /session に
// 400 invalid_managed_session_store を返す。Spring がその記述子を送るのは HTTP Session
// Store が有効な場合だけで、無効だとすべての Managed Turn が hosted_harness_rejected で
// 失敗する。Harness は Spring の URL（Web プロキシが使うのと同じ --java-url）に
// Store のコールバックをかける。
// 【補足】そのため renderSpringEnv() で SESSION_STORE_ENABLED と WORKSPACE_ID を
// 必ず出力している。DEV_WORKSPACE_ID はそのワークスペース ID の固定値。
const DEV_WORKSPACE_ID = 'local-dev-workspace';

// 【補足】値を bash 用のシングルクォート文字列にする。中の ' は '\'' に置換する
// （クォートを閉じ、エスケープした ' を挟み、再度開く bash の定番手法）。
function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// 【補足】PowerShell 用のシングルクォート文字列にする（' は '' と重ねてエスケープ）。
function ps1Quote(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

// 【補足】値を取るオプション、値を取らないフラグ、オプション名→結果オブジェクトの
// キー名の対応表。parseLauncherArgs() が使う。
const VALUE_OPTIONS = new Set([
  '--daemon-port',
  '--harness-port',
  '--java-url',
  '--tenant',
  '--workspace',
]);
const FLAG_OPTIONS = new Set(['--skip-java-wait']);

const OPTION_KEYS = {
  '--daemon-port': 'daemonPort',
  '--harness-port': 'harnessPort',
  '--java-url': 'javaUrl',
  '--tenant': 'tenant',
  '--workspace': 'workspace',
  '--skip-java-wait': 'skipJavaWait',
};

function parsePortOption(name, raw) {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `${name} must be an integer 1–65535 (0 is not supported; the launcher needs a fixed port to poll for health), got "${raw}".`,
    );
  }
  return port;
}

// 【補足】コマンドライン引数をパースして設定オブジェクトを返す。不正な値は例外。
// `--name=value` と `--name value` の両形式に対応し、ポート番号の範囲、
// テナント ID の形式、--java-url が http(s) の URL であること、デーモンと
// Harness のポートが異なることを検証する。export しているのはテストのため。
export function parseLauncherArgs(argv) {
  const result = {
    daemonPort: undefined,
    harnessPort: undefined,
    javaUrl: DEFAULT_JAVA_URL,
    tenant: DEFAULT_TENANT,
    workspace: undefined,
    skipJavaWait: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    // First `=` only: values themselves may contain `=` (e.g. a workspace
    // path), which split('=', 2) would silently truncate.
    // 最初の `=` だけで分割する。値自体に `=` が含まれることがあり（例: ワークスペースの
    // パス）、split('=', 2) だとそこで黙って切り捨てられてしまう。
    const eqIndex = arg.indexOf('=');
    const name = eqIndex === -1 ? arg : arg.slice(0, eqIndex);
    if (FLAG_OPTIONS.has(name)) {
      if (arg !== name) {
        throw new Error(`${name} does not take a value.`);
      }
      result[OPTION_KEYS[name]] = true;
      continue;
    }
    if (!VALUE_OPTIONS.has(name)) {
      throw new Error(`Unsupported managed-agent-dev option: ${arg}`);
    }
    let value;
    if (eqIndex !== -1) {
      value = arg.slice(eqIndex + 1);
      if (!value) throw new Error(`${name} requires a value.`);
    } else {
      value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error(`${arg} requires a value.`);
      }
      i += 1;
    }
    if (name === '--tenant' && !TENANT_PATTERN.test(value)) {
      throw new Error(
        `--tenant must match ^[A-Za-z0-9._:-]{1,128}$ (Spring rejects anything else with invalid_tenant), got "${value}".`,
      );
    }
    const key = OPTION_KEYS[name];
    result[key] =
      name === '--daemon-port' || name === '--harness-port'
        ? parsePortOption(name, value)
        : value;
  }
  if (
    result.daemonPort !== undefined &&
    result.daemonPort === result.harnessPort
  ) {
    throw new Error('--daemon-port and --harness-port must differ.');
  }
  let javaUrl;
  try {
    result.javaUrl = result.javaUrl.trim();
    javaUrl = new URL(result.javaUrl);
  } catch {
    throw new Error(`--java-url must be a valid URL, got "${result.javaUrl}".`);
  }
  if (javaUrl.protocol !== 'http:' && javaUrl.protocol !== 'https:') {
    throw new Error(
      `--java-url must be an http(s) URL, got "${result.javaUrl}".`,
    );
  }
  // Health checks append '/actuator/health'; a trailing slash would double it.
  // ヘルスチェックでは '/actuator/health' を後ろに付けるので、末尾にスラッシュが
  // あると二重になってしまう。そのため末尾のスラッシュを除去する。
  result.javaUrl = result.javaUrl.replace(/\/+$/, '');
  return result;
}

// SERVER_PORT follows the Java URL when that URL is a plain-http loopback
// one — otherwise Spring binds 8080 no matter what --java-url said, and the
// launcher waits on a port nothing serves. Skipped for https (TLS lives at
// the ingress, not in this env file) and for non-loopback hosts.
// Java の URL が平文 http のループバック URL の場合、SERVER_PORT をその URL の
// ポートに合わせる。そうしないと --java-url の指定に関係なく Spring は 8080 に
// バインドし、ランチャーは誰も応答しないポートを待ち続けることになる。
// https（TLS はこの env ファイルではなく ingress 側で終端する）や、ループバック以外の
// ホストの場合は設定しない（undefined を返す）。
export function loopbackHttpPort(javaUrl) {
  try {
    const parsed = new URL(javaUrl);
    if (parsed.protocol !== 'http:') return undefined;
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
      return undefined;
    }
    return parsed.port || '80';
  } catch {
    return undefined;
  }
}

// 【補足】Spring サーバー起動前に `source` する bash 用 env ファイルの内容を生成する。
// Harness の URL・トークン・capability digest・Session Store の設定などを export する。
export function renderSpringEnv({
  harnessPort,
  harnessToken,
  capabilityDigest,
  javaUrl = DEFAULT_JAVA_URL,
}) {
  const serverPort = loopbackHttpPort(javaUrl);
  return [
    '# Generated by scripts/managed-agent-dev.js on launch. The harness token',
    '# and capability digest rotate on every run: start Spring with this file,',
    '# and restart Spring whenever the launcher restarts.',
    `export QWEN_MANAGED_AGENT_HARNESS_ENABLED='true'`,
    `export QWEN_MANAGED_AGENT_HARNESS_BASE_URL='http://${HOST}:${harnessPort}'`,
    `export QWEN_MANAGED_AGENT_HARNESS_TOKEN='${harnessToken}'`,
    `export QWEN_MANAGED_AGENT_CAPABILITY_DIGEST='${capabilityDigest}'`,
    `export QWEN_MANAGED_AGENT_SESSION_STORE_ENABLED='true'`,
    `export QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL=${shellQuote(javaUrl)}`,
    `export QWEN_MANAGED_AGENT_WORKSPACE_ID='${DEV_WORKSPACE_ID}'`,
    ...(serverPort === undefined
      ? []
      : [`export SERVER_PORT=${shellQuote(serverPort)}`]),
    '',
  ].join('\n');
}

// PowerShell sibling for Windows developers: `source` and bash `export` do
// not exist there, while Windows CI does build this stack.
// Windows の開発者向けの PowerShell 版。Windows には `source` も bash の `export` も
// ないが、Windows の CI でもこのスタックはビルドされる。
export function renderSpringPs1Env({
  harnessPort,
  harnessToken,
  capabilityDigest,
  javaUrl = DEFAULT_JAVA_URL,
}) {
  const serverPort = loopbackHttpPort(javaUrl);
  return [
    '# Generated by scripts/managed-agent-dev.js on launch. The harness token',
    '# and capability digest rotate on every run: start Spring with this file,',
    '# and restart Spring whenever the launcher restarts.',
    `$env:QWEN_MANAGED_AGENT_HARNESS_ENABLED='true'`,
    `$env:QWEN_MANAGED_AGENT_HARNESS_BASE_URL='http://${HOST}:${harnessPort}'`,
    `$env:QWEN_MANAGED_AGENT_HARNESS_TOKEN='${harnessToken}'`,
    `$env:QWEN_MANAGED_AGENT_CAPABILITY_DIGEST='${capabilityDigest}'`,
    `$env:QWEN_MANAGED_AGENT_SESSION_STORE_ENABLED='true'`,
    `$env:QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL=${ps1Quote(javaUrl)}`,
    `$env:QWEN_MANAGED_AGENT_WORKSPACE_ID='${DEV_WORKSPACE_ID}'`,
    ...(serverPort === undefined
      ? []
      : [`$env:SERVER_PORT=${ps1Quote(serverPort)}`]),
    '',
  ].join('\n');
}

// 【補足】現在のユーザー ID（POSIX のみ）。Windows では getuid が無いので 'nouid'。
function currentUid() {
  return typeof process.getuid === 'function'
    ? String(process.getuid())
    : 'nouid';
}

// Outside any served workspace (the ordinary daemon exposes workspace files,
// including .gitignored ones, through its file routes) and keyed by owner +
// checkout: a fixed host-global name would let a local user pre-plant the
// path, and two worktrees would truncate each other's credentials. The path
// must stay stable across runs of the same checkout, or R1-12's
// stale-Spring reuse warning (existsSync before write) never fires.
// 配信対象のどのワークスペースにも含まれない場所に置き（通常のデーモンはファイル系の
// ルートで、.gitignore 対象も含むワークスペースのファイルを公開する）、所有者と
// チェックアウトの組でキーを付ける。ホスト全体で固定の名前にすると、ローカルの別ユーザーが
// 先にそのパスを仕込めてしまい、また 2 つの worktree が互いの認証情報を上書きしてしまう。
// 同じチェックアウトでは実行をまたいでパスが変わらない必要がある。そうでないと、
// R1-12 の「古い Spring を使い回している」警告（書き込み前の existsSync）が出なくなる。
// 【補足】例: /tmp/qwen-managed-agent-dev-1000-a1b2c3d4/spring.env
export function springEnvDir(rootPath) {
  const checkoutHash = crypto
    .createHash('sha256')
    .update(rootPath)
    .digest('hex')
    .slice(0, 8);
  return join(
    tmpdir(),
    `qwen-managed-agent-dev-${currentUid()}-${checkoutHash}`,
  );
}

export function springEnvFilePath(rootPath) {
  return join(springEnvDir(rootPath), 'spring.env');
}

export function springEnvPs1FilePath(rootPath) {
  return join(springEnvDir(rootPath), 'spring.env.ps1');
}

// 【補足】lstat（シンボリックリンクを辿らない stat）を行い、存在しなければ null を返す。
function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ENOENT') return null;
    throw err;
  }
}

// Thrown messages carry no `[managed-agent-dev]` prefix: every catch site in
// main() prepends it once, and a prefixed throw would print it twice.
// 投げるメッセージには `[managed-agent-dev]` 接頭辞を付けない。main() の catch 側で
// 1 回付けるため、ここで付けると二重に表示されてしまう。
// 【補足】自分以外のユーザーが所有するファイル/ディレクトリへの書き込みを拒否する。
function refuseUnlessOwned(path, stat) {
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(
      `${path} is owned by another user — refusing to write credentials over it`,
    );
  }
}

function refuseUnlessOwnedRegularFile(path, stat) {
  if (!stat.isFile()) {
    throw new Error(
      `${path} exists and is not a regular file — refusing to write credentials over it`,
    );
  }
  refuseUnlessOwned(path, stat);
}

// Fail-closed credential write. Nothing in it resolves through symlinks:
// stat() and existsSync() would follow a planted link at the directory or at
// a (possibly dangling) target, so every check reads lstat and refuses the
// link itself, never follows it. The directory must be ours and 0700, each
// target absent or a regular file we own, and 0600 is applied by chmod so it
// also holds on the overwrite path where writeFileSync's mode is a no-op.
// Mode/chmod enforcement is POSIX-only: on Windows stat().mode masks
// privilege bits from ACLs and chmod 0600 sets the read-only attribute;
// NTFS already scopes the per-user TEMP directory by ACL.
// 「失敗したら閉じる」（fail-closed）方式の認証情報の書き込み。この処理ではどこも
// シンボリックリンクを辿らない。stat() や existsSync() は、ディレクトリや（リンク切れの
// 可能性もある）ターゲットに仕込まれたリンクを辿ってしまうので、すべての確認で lstat を
// 使い、リンク自体を拒否して決して辿らない。ディレクトリは自分の所有かつ 0700、
// 各ターゲットは存在しないか自分が所有する通常ファイルでなければならない。0600 は
// chmod で適用するので、writeFileSync の mode 指定が効かない上書き時にも保たれる。
// mode/chmod による強制は POSIX のみ。Windows では stat().mode が ACL 由来の権限ビットを
// 隠し、chmod 0600 は読み取り専用属性を付けるだけになる。NTFS ではユーザーごとの
// TEMP ディレクトリが既に ACL で保護されている。
// 【補足】トークンを含むファイルを他ユーザーに読まれたり、シンボリックリンク攻撃で
// 別のファイルを上書きさせられたりしないための防御である。
export function writeSpringEnvFiles({
  directory,
  springEnv,
  springPs1Env,
  isWinPlatform,
}) {
  const dirLstat = lstatOrNull(directory);
  if (dirLstat && dirLstat.isSymbolicLink()) {
    throw new Error(
      `${directory} is a symlink — refusing to write credentials through it`,
    );
  }
  if (dirLstat === null) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  const dirStat = dirLstat ?? lstatSync(directory);
  refuseUnlessOwned(directory, dirStat);
  if (!isWinPlatform && (dirStat.mode & 0o077) !== 0) {
    throw new Error(
      `${directory} must be 0700 (found ${(dirStat.mode & 0o777).toString(8)})`,
    );
  }
  const writeOne = (filePath, content, applyChmod) => {
    const targetLstat = lstatOrNull(filePath);
    if (targetLstat !== null) {
      refuseUnlessOwnedRegularFile(filePath, targetLstat);
    }
    writeFileSync(filePath, content, { mode: 0o600 });
    if (applyChmod) chmodSync(filePath, 0o600);
  };
  writeOne(join(directory, 'spring.env'), springEnv, !isWinPlatform);
  if (isWinPlatform) {
    writeOne(join(directory, 'spring.env.ps1'), springPs1Env, false);
  }
}

// 【補足】spring.env が既に存在した（＝前回の実行で起動した Spring が古いトークンを
// 持っている可能性がある）場合に表示する警告文を返す。
export function springEnvReuseWarning(existed) {
  return existed
    ? '[managed-agent-dev] spring.env already existed: a Spring started from a previous run still holds the old harness token and capability digest — restart it (source the new file first).'
    : null;
}

// 【補足】Spring サーバーの起動手順（MySQL の準備、Java SDK のビルド、env の読み込み、
// mvn spring-boot:run）を、OS に合わせたコマンド行の配列として返す。画面に表示するだけで
// 実行はしない（Spring は開発者が別ターミナルで起動する）。
export function buildSpringRecipeLines({
  isWinPlatform,
  springEnvPath,
  springPs1Path,
}) {
  const lines = [
    `  # one-time DB/user: mysql -u root -e "CREATE DATABASE qwen_managed_agent CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; CREATE USER 'qwen'@'localhost' IDENTIFIED BY 'replace-me'; CREATE USER 'qwen'@'127.0.0.1' IDENTIFIED BY 'replace-me'; GRANT ALL ON qwen_managed_agent.* TO 'qwen'@'localhost'; GRANT ALL ON qwen_managed_agent.* TO 'qwen'@'127.0.0.1'; GRANT SELECT ON performance_schema.user_variables_by_thread TO 'qwen'@'localhost'; GRANT SELECT ON performance_schema.user_variables_by_thread TO 'qwen'@'127.0.0.1';"`,
    `  # (official MySQL images enable skip-name-resolve, so 'qwen'@'localhost' alone never matches TCP clients; a containerized MySQL sees the gateway address — grant at 'qwen'@'%' or the container-visible host instead)`,
    '  # once per clone, and re-run after pulling Java SDK changes:',
    '  #           mvn -f packages/sdk-java/qwencode/pom.xml -DskipTests -Dgpg.skip=true install',
  ];
  if (isWinPlatform) {
    // `#` starts a comment in PowerShell too, so actionable lines must not
    // carry that prefix; dot-sourcing a .ps1 also needs the process-scoped
    // policy bypass under Windows PowerShell's default Restricted policy.
    // PowerShell でも `#` はコメントの開始なので、実行すべき行にこの接頭辞を付けてはならない。
    // また Windows PowerShell の既定の Restricted ポリシーでは、.ps1 をドットソースするには
    // プロセス単位でのポリシー回避（Bypass）も必要になる。
    lines.push(
      `  Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force; . "${springPs1Path}"`,
      "  $env:SPRING_DATASOURCE_URL='jdbc:mysql://127.0.0.1:3306/qwen_managed_agent'",
      "  $env:SPRING_DATASOURCE_USERNAME='qwen'",
      "  $env:SPRING_DATASOURCE_PASSWORD='replace-me'",
      '  mvn -f packages/managed-agent-server/pom.xml -pl server -am -DskipTests install; mvn -f packages/managed-agent-server/server/pom.xml spring-boot:run',
    );
  } else {
    lines.push(
      `  source "${springEnvPath}"`,
      "  export SPRING_DATASOURCE_URL='jdbc:mysql://127.0.0.1:3306/qwen_managed_agent'",
      "  export SPRING_DATASOURCE_USERNAME='qwen'",
      "  export SPRING_DATASOURCE_PASSWORD='replace-me'",
      '  mvn -f packages/managed-agent-server/pom.xml -pl server -am -DskipTests install && mvn -f packages/managed-agent-server/server/pom.xml spring-boot:run',
    );
  }
  return lines;
}

// 【補足】Web Shell を Managed パネル（Java プロバイダー）で開くための URL パスを作る。
// クエリにデーモンのトークンを含むため、秘密情報として扱う必要がある。
export function buildManagedWebShellPath({ tenant, daemonToken }) {
  const params = new URLSearchParams({
    managed: '1',
    managedProvider: 'java',
    tenant,
    token: daemonToken,
  });
  return `/?${params.toString()}`;
}

// The host is not a parameter: it must always equal Vite's bind host
// (`--host localhost` at spawn), so IPv6-first hosts never get an
// unreachable 127.0.0.1 banner.
// ホストは引数にしない。常に Vite のバインド先（起動時の `--host localhost`）と
// 同じでなければならず、こうすることで IPv6 優先のホストに到達不能な 127.0.0.1 の
// URL が表示されることがなくなる。
export function buildWebShellUrl({ port, webShellPath }) {
  return `http://${WEB_HOST}:${port}${webShellPath}`;
}

// 【補足】startPort から順に最大 MAX_PORT_ATTEMPTS 個のポートを試し、実際に listen
// できた最初のポート番号で resolve する Promise を返す。
// コールバック形式の net.Server API を Promise でラップしている（再帰的に tryNext を呼ぶ）。
export function findAvailablePort(
  startPort,
  excludedPorts = new Set(),
  probeHost = HOST,
) {
  return new Promise((resolveFind, rejectFind) => {
    let attempt = 0;
    const tryNext = () => {
      const port = startPort + attempt;
      if (port > 65535 || attempt >= MAX_PORT_ATTEMPTS) {
        rejectFind(
          new Error(
            `No available port found in range ${startPort}–${Math.min(startPort + MAX_PORT_ATTEMPTS - 1, 65535)}`,
          ),
        );
        return;
      }
      if (excludedPorts.has(port)) {
        // Probing happens before either server binds: a port another child of
        // this launcher already claimed is not free, even though nothing
        // listens on it yet.
        // 調査はどちらのサーバーもバインドする前に行う。このランチャーの別の子プロセス用に
        // 既に確保したポートは、まだ誰も listen していなくても空きではない。
        attempt++;
        tryNext();
        return;
      }
      const probe = net.createServer();
      probe.once('error', (err) => {
        probe.close();
        if (err.code === 'EADDRINUSE') {
          console.log(
            `[managed-agent-dev] port ${port} is in use, trying ${port + 1}...`,
          );
          attempt++;
          tryNext();
        } else {
          rejectFind(err);
        }
      });
      probe.listen(port, probeHost, () => {
        probe.close(() => resolveFind(port));
      });
    };
    tryNext();
  });
}

export function findWebPort(excludedPorts) {
  return findAvailablePort(DEFAULT_WEB_PORT, excludedPorts, WEB_HOST);
}

// Outside --profile hosted-harness, `qwen serve` retries EADDRINUSE by
// bumping even when the port was pinned, which would leave the launcher
// polling an address the child never bound; the hosted-harness profile exits
// instead. Either way, fail fast with a message naming the flag.
// --profile hosted-harness 以外では、`qwen serve` はポートが固定指定されていても
// EADDRINUSE のときに番号を増やして再試行するため、ランチャーは子プロセスが
// バインドしなかったアドレスをポーリングし続けることになる。hosted-harness
// プロファイルの場合は代わりに終了する。どちらにしても、フラグ名を含むメッセージで
// 早めに失敗させる。
export async function ensurePortFree(port, label) {
  const probe = net.createServer();
  try {
    await new Promise((resolveListen, rejectListen) => {
      probe.once('error', rejectListen);
      probe.listen(port, HOST, resolveListen);
    });
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'EADDRINUSE') {
      throw new Error(
        `${label} ${port} is already in use (free the port, or omit the flag to auto-increment).`,
      );
    }
    throw err;
  } finally {
    probe.close();
  }
}

// 【補足】子プロセスの終了方法を決める（副作用のない部分。テストしやすいよう分離）。
// - Windows: taskkill /T でプロセスツリーごと終了
// - POSIX: プロセスグループ全体に SIGTERM（負の PID 指定）
// - PID がない（起動失敗）: child.kill() を直接呼ぶ
export function buildKillPlan(isWinPlatform, hasPid) {
  if (isWinPlatform && hasPid) return { kind: 'taskkill' };
  if (!isWinPlatform && hasPid) return { kind: 'process-group' };
  return { kind: 'direct' };
}

// The effectful half of killChild, with the OS touchpoints injectable so a
// test can witness the real argv without signalling any real process.
// killChild の副作用を伴う側の処理。OS とのやり取りを差し替え可能にしているので、
// テストは実際のプロセスにシグナルを送らずに本物の引数を確認できる。
export function executeKillPlan(plan, pid, child, runners = {}) {
  const taskkill =
    runners.taskkill ??
    ((taskkillArgs) =>
      spawnSync('taskkill', taskkillArgs, { stdio: 'ignore' }));
  const killProcess =
    runners.killProcess ?? ((target, signal) => process.kill(target, signal));
  if (plan.kind === 'taskkill') {
    // dev.js spawns the real serve process as a grandchild and Windows
    // has no process group (detached is false there): a bare child.kill()
    // orphans the credentialed servers. taskkill /T takes the whole tree.
    // dev.js は本物の serve プロセスを孫プロセスとして起動し、Windows には
    // プロセスグループがない（detached は false）。単に child.kill() するだけでは、
    // 認証情報を持ったサーバーが孤児として残る。taskkill /T ならツリー全体を終了できる。
    taskkill(['/pid', String(pid), '/T', '/F']);
    return;
  }
  if (plan.kind === 'process-group') {
    killProcess(-pid, 'SIGTERM');
    return;
  }
  child.kill();
}

// 【補足】暗号論的に安全な乱数でトークン（128 bit の 16 進文字列）を生成する。
// generateHarnessSecrets() は Harness 用トークンと capability digest
// （sha256: + 256 bit 乱数）の組を作る。どちらも起動のたびに新しくなる。
export function generateDaemonToken() {
  return crypto.randomBytes(16).toString('hex');
}

export function generateHarnessSecrets() {
  return {
    harnessToken: generateDaemonToken(),
    capabilityDigest: `sha256:${crypto.randomBytes(32).toString('hex')}`,
  };
}

// 【補足】Hosted Harness の起動引数・環境変数と、Spring 用 env ファイルの内容を
// まとめて組み立てる。`--require-auth` でトークン必須、`--no-web` で Web UI なし。
export function buildHarnessWiring({
  harnessPort,
  workspace,
  harnessToken,
  capabilityDigest,
  javaUrl,
}) {
  return {
    harnessPort,
    serveArgs: [
      'scripts/dev.js',
      'serve',
      '--profile',
      'hosted-harness',
      '--hostname',
      HOST,
      '--port',
      String(harnessPort),
      '--require-auth',
      '--no-web',
      '--workspace',
      workspace,
    ],
    extraEnv: {
      QWEN_SERVER_TOKEN: harnessToken,
      QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST: capabilityDigest,
    },
    springEnv: renderSpringEnv({
      harnessPort,
      harnessToken,
      capabilityDigest,
      javaUrl,
    }),
    springPs1Env: renderSpringPs1Env({
      harnessPort,
      harnessToken,
      capabilityDigest,
      javaUrl,
    }),
  };
}

// 【補足】起動する 2 段階（daemon → harness）の定義を配列で返す。各段階は
// label、起動引数、環境変数、ヘルスチェック（URL・トークン・応答本文の検証関数）、
// 固定ポート指定（あれば）を持つ。expectBody は true か、失敗理由の文字列を返す。
// 応答本文まで検証するのは、ポートを別のサーバーが占有している（取り違え）ことを
// 検出するため。
export function buildServeStages({
  workspace,
  daemonPort,
  daemonToken,
  serveEnv,
  harnessWiring,
  pinnedDaemonPort,
  pinnedHarnessPort,
}) {
  const daemonUrl = `http://${HOST}:${daemonPort}`;
  const harnessUrl = `http://${HOST}:${harnessWiring.harnessPort}`;
  const capabilityDigest =
    harnessWiring.extraEnv.QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST;
  return [
    {
      label: 'daemon',
      args: [
        'scripts/dev.js',
        'serve',
        '--hostname',
        HOST,
        '--port',
        String(daemonPort),
        '--workspace',
        workspace,
      ],
      env: { ...serveEnv, QWEN_SERVER_TOKEN: daemonToken },
      health: {
        url: `${daemonUrl}/capabilities`,
        token: daemonToken,
        // The ordinary daemon must not answer as a hosted harness: a harness
        // on this port means the two serves are cross-wired, which a bare
        // 200 from the pre-auth /health cannot see.
        // 通常のデーモンが hosted harness として応答してはならない。このポートで harness が
        // 応答するなら 2 つの serve が取り違えて接続されており、それは認証前の /health が
        // 返す単なる 200 からは分からない。
        expectBody: (body) =>
          body !== null &&
          typeof body === 'object' &&
          !('hostedHarness' in body)
            ? true
            : 'expected an ordinary daemon (no hostedHarness section)',
      },
      ...(pinnedDaemonPort === undefined
        ? {}
        : { pinnedPort: pinnedDaemonPort, pinnedLabel: '--daemon-port' }),
    },
    {
      label: 'harness',
      args: harnessWiring.serveArgs,
      env: { ...serveEnv, ...harnessWiring.extraEnv },
      health: {
        url: `${harnessUrl}/capabilities`,
        token: harnessWiring.extraEnv.QWEN_SERVER_TOKEN,
        expectBody: (body) => {
          if (
            body !== null &&
            typeof body === 'object' &&
            'hostedHarness' in body
          ) {
            return body.hostedHarness?.capabilityDigest === capabilityDigest
              ? true
              : 'capabilityDigest mismatch — a different harness owns this port';
          }
          return 'not a hosted-harness responder';
        },
      },
      ...(pinnedHarnessPort === undefined
        ? {}
        : { pinnedPort: pinnedHarnessPort, pinnedLabel: '--harness-port' }),
    },
  ];
}

// Spawns and health-gates each stage in turn. The serialized interleaving
// matters: dev.js does a destructive re-stage (rmSync + cpSync) of the
// shared browser-use runtime directory on every boot, so two concurrent
// children race and majority-silently tear the tree. preflightStage runs
// immediately before the stage's own spawn — a pinned port is re-checked
// there, not minutes earlier before an older sibling stage's boot.
// 各段階を順番に起動し、ヘルスチェックが通るまで待つ。この直列化が重要である:
// dev.js は起動のたびに共有の browser-use ランタイムディレクトリを破壊的に再配置
// （rmSync + cpSync）するので、2 つの子プロセスが並行するとレースになり、ツリーが
// ほとんど黙ったまま壊れる。preflightStage はその段階自身の起動直前に実行される。
// 固定ポートの再確認はそこで行い、前の段階の起動より何分も前に行うのではない。
// 【補足】依存処理（preflight/spawn/wait）は引数で受け取るので、テストでは偽物を渡せる。
export async function runServeStages(
  stages,
  { preflightStage, spawnStage, waitStage },
) {
  for (const stage of stages) {
    if (typeof preflightStage === 'function') await preflightStage(stage);
    spawnStage(stage);
    await waitStage(stage);
    console.log(`[${stage.label}] healthy`);
  }
}

// Java gate handling, exported so the teardown-interrupted path stays
// test-reachable: a child dying (or Ctrl-C/SIGHUP/SIGQUIT arriving) during
// the wait must print NOTHING beyond the error — the "daemon and harness
// stay up" continuation line is the misleading one on precisely that path.
// A genuine Spring timeout still prints both warnings and lets the launch
// proceed (Spring is external; its failure must never tear down children
// the launcher owns). Outcomes: 'skipped' | 'continue' | 'teardown'.
// Java（Spring）待ちゲートの処理。終了処理で中断される経路をテストから到達可能に
// するため export している。待機中に子プロセスが死んだ場合（または Ctrl-C/SIGHUP/SIGQUIT
// が届いた場合）は、エラー以外に何も表示してはならない。まさにその経路では
// 「daemon と harness は動き続ける」という続行メッセージが誤解を招くからである。
// 本当に Spring がタイムアウトした場合は両方の警告を表示して起動を続ける
// （Spring は外部のものなので、その失敗でランチャー自身が管理する子プロセスを
// 止めてはならない）。結果は 'skipped' | 'continue' | 'teardown' のいずれか。
// 【補足】TypeScript なら文字列リテラルのユニオン型にあたる。Java の enum の代わりに
// 文字列で状態を返している。
export async function runJavaGate({
  skipJavaWait,
  javaHealthUrl,
  isShuttingDownNow,
  reuseWarning,
  healthWait = waitForHttpOk,
}) {
  if (skipJavaWait) {
    console.log(
      '[java] skipping /actuator/health wait (--skip-java-wait); the Managed panel will fail until Spring is up',
    );
    return 'skipped';
  }
  console.log(
    `[java] waiting for ${javaHealthUrl} (up to 10 min; start Spring now, or pass --skip-java-wait to bypass)...`,
  );
  try {
    await healthWait(javaHealthUrl, {
      timeoutMs: 600_000,
      intervalMs: 1_000,
      expectBody: springHealthExpectBody,
    });
    console.log('[java] healthy');
    if (reuseWarning) console.warn(reuseWarning);
    return 'continue';
  } catch (err) {
    if (isShuttingDownNow()) return 'teardown';
    console.warn(`[java] ${err instanceof Error ? err.message : String(err)}`);
    console.warn(
      '[java] continuing anyway — the daemon and harness stay up; the Managed panel needs Spring (same end state as --skip-java-wait).',
    );
    return 'continue';
  }
}

// 【補足】Spring Boot Actuator の /actuator/health の応答（{ status: 'UP' 等 }）らしいかを判定する。
export function springHealthExpectBody(body) {
  return body !== null &&
    typeof body === 'object' &&
    typeof body.status === 'string'
    ? true
    : 'not a Spring Boot actuator health response';
}

// 【補足】Web Shell の Vite 開発サーバーを起動するコマンド（npm run dev）と環境変数を組み立てる。
export function buildWebShellLaunch({
  webShellPath,
  webPort,
  daemonUrl,
  javaUrl,
}) {
  return {
    command: 'npm',
    // The open path carries the daemon token, so it travels by environment
    // rather than npm's argv, which npm echoes to its inherited stdio and
    // which is world-readable in /proc/<pid>/cmdline. Vite consumes it via
    // server.open in packages/web-shell/vite.config.ts. Caveat: when Vite
    // opens the tab, the full token-bearing URL rides the BROWSER launcher's
    // argv (a world-readable spawn argument on POSIX) — this transport
    // removes only the npm hop's echo; it does not make the token invisible
    // locally. --strictPort keeps Vite fail-closed on a taken port instead
    // of silently relocating past the probed value; --host pins the same
    // bind family the probe used.
    // 開くパスにはデーモンのトークンが含まれるので、npm の引数ではなく環境変数で渡す。
    // npm は引数を継承した標準入出力にそのまま表示し、また /proc/<pid>/cmdline は
    // 誰でも読めるからである。Vite は packages/web-shell/vite.config.ts の server.open で
    // これを読む。注意: Vite がタブを開くとき、トークン入りの完全な URL はブラウザ起動側の
    // 引数（POSIX では誰でも読める起動引数）に載る。この受け渡し方法で取り除けるのは
    // npm を経由する際の表示だけで、ローカルでトークンが見えなくなるわけではない。
    // --strictPort により、使用中のポートでは調査済みの番号から黙って移動せず
    // 失敗する（fail-closed）。--host は調査時と同じバインド方式に固定する。
    args: [
      'run',
      'dev',
      '--workspace=packages/web-shell',
      '--',
      '--port',
      String(webPort),
      '--host',
      WEB_HOST,
      '--strictPort',
    ],
    env: {
      ...process.env,
      QWEN_DAEMON_URL: daemonUrl,
      QWEN_MANAGED_AGENT_JAVA_URL: javaUrl,
      QWEN_WEB_SHELL_OPEN_PATH: webShellPath,
    },
  };
}

// Resolves the web port at the last moment — before the Java wait ends a
// squatter in that (up to 12-minute) window would otherwise win the probed
// port and --strictPort would turn the loss into a full teardown. Returns
// false without touching anything once teardown has begun.
// Web 用のポートは最後の瞬間に決める。Java 待ちの前に決めると、その（最大 12 分の）
// 間に別のプロセスが調査済みのポートを奪う可能性があり、--strictPort のせいでその
// 取り合いに負けると全体の終了処理になってしまう。終了処理が始まっていれば、
// 何もせずに false を返す。
export async function launchWebShell({
  isShuttingDownNow,
  isTTY,
  webShellPath,
  daemonUrl,
  javaUrl,
  excludedPorts,
  resolveWebPort = findWebPort,
  spawnShell,
}) {
  if (isShuttingDownNow()) return false;
  const webPort = await resolveWebPort(excludedPorts);
  if (isShuttingDownNow()) return false;
  if (isTTY) {
    console.log(
      `web-shell: ${buildWebShellUrl({ port: webPort, webShellPath })}`,
    );
    console.log('  (the URL contains the daemon token — treat it as secret)');
  }
  spawnShell(
    buildWebShellLaunch({ webShellPath, webPort, daemonUrl, javaUrl }),
  );
  return true;
}

// 【補足】URL が 200 系を返し、かつ expectBody の検証が通るまでポーリングする。
// - 各リクエストは 1 秒でタイムアウト（AbortSignal.timeout）、intervalMs ごとに再試行。
// - 最初の失敗状況だけを 1 回ログに出し、ログが埋まらないようにする。
// - timeoutMs を超えたら、最後の応答またはエラーを含めて例外を投げる。
// - 終了処理中（shuttingDown）になったら即座に例外で抜ける。
// `for (;;)` は無限ループ（Java の `while (true)` と同じ）。
export async function waitForHttpOk(
  url,
  { token, timeoutMs, intervalMs = 250, expectBody } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus;
  let lastDetail;
  let lastError;
  let loggedObservation = false;
  for (;;) {
    if (shuttingDown) {
      throw new Error('shutting down');
    }
    let observation;
    try {
      const response = await fetch(url, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(1_000),
      });
      lastError = undefined;
      if (response.ok) {
        if (!expectBody) return;
        const body = await response.json().catch(() => undefined);
        const verdict = expectBody(body);
        if (verdict === true) return;
        lastStatus = response.status;
        lastDetail = typeof verdict === 'string' ? verdict : undefined;
        observation = `HTTP ${response.status}${
          lastDetail ? ` (${lastDetail})` : ''
        }`;
      } else {
        lastStatus = response.status;
        lastDetail = undefined;
        observation = `HTTP ${response.status}`;
      }
    } catch (err) {
      // undici rejects with "fetch failed" and hides the real reason in
      // err.cause.code; and an error always supersedes an older response —
      // neither accumulator may survive a differently-failing attempt.
      // undici は "fetch failed" で reject し、本当の理由は err.cause.code に隠れている。
      // また、エラーは常にそれ以前の応答より優先する。別の形で失敗した試行の後に、
      // どちらの記録用変数（lastStatus / lastError）も残ってはならない。
      const causeCode =
        err instanceof Error &&
        err.cause !== null &&
        typeof err.cause === 'object' &&
        'code' in err.cause &&
        typeof err.cause.code === 'string'
          ? err.cause.code
          : undefined;
      const message = err instanceof Error ? err.message : String(err);
      lastError = causeCode ? `${message} (${causeCode})` : message;
      lastStatus = undefined;
      lastDetail = undefined;
      observation = lastError;
    }
    if (observation !== undefined && !loggedObservation) {
      loggedObservation = true;
      console.log(`[wait] ${url}: ${observation} (still waiting)`);
    }
    if (Date.now() >= deadline) {
      const suffix = lastStatus
        ? ` (last response: HTTP ${lastStatus}${
            lastDetail ? `, ${lastDetail}` : ''
          })`
        : lastError
          ? ` (last error: ${lastError})`
          : '';
      throw new Error(`Timed out waiting for ${url}${suffix}`);
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, intervalMs));
  }
}

// 【補足】起動した子プロセスの一覧と、終了処理中フラグ（モジュール内の共有状態）。
const children = [];
let shuttingDown = false;

// 【補足】まだ終了していない子プロセスか（終了コードもシグナルも未設定）を判定する。
export function isLiveChild(child) {
  return child.exitCode === null && child.signalCode === null;
}

// 【補足】子プロセスを起動し、children に登録する。起動失敗（'error'）や想定外の終了
// （'close'）が起きたら、ランチャー全体を shutdown() する。1 つでも落ちたら
// 全部止める方針で、中途半端に一部だけ動き続ける状態を避ける。
export function spawnDevProcess(label, command, commandArgs, options) {
  const child = spawn(command, commandArgs, {
    stdio: 'inherit',
    shell: options.shell ?? false,
    // POSIX children lead their own process group so a negative-pid kill
    // reaps the dev.js grandchild that owns the socket.
    // POSIX では子プロセスを自分のプロセスグループのリーダーにする。こうすると
    // 負の PID への kill で、ソケットを持つ dev.js の孫プロセスまで回収できる。
    detached: !isWin,
    ...options,
  });

  child.on('error', (err) => {
    console.error(`[${label}] failed to start: ${err.message}`);
    shutdown(1);
  });

  child.on('close', (code, signal) => {
    if (shuttingDown) return;
    if (signal) {
      console.error(`[${label}] exited by signal ${signal}`);
      shutdown(1);
      return;
    }
    if (code !== 0) {
      console.error(`[${label}] exited with code ${code}`);
    }
    shutdown(code ?? 0);
  });

  children.push(child);
  return child;
}

function killChild(child) {
  // shutdown() iterates every still-live child and the exit hook reaps the
  // same set. child.killed only tracks child.kill(), so a second pass on
  // the group/taskkill plans is at worst one redundant signal to an
  // already-dying tree, never a new kill of a reused pid.
  // shutdown() はまだ生きている子プロセスをすべて巡回し、exit フックも同じ集合を回収する。
  // child.killed は child.kill() しか追跡しないので、プロセスグループ/taskkill 方式で
  // 2 回目が走っても、せいぜい既に終了中のツリーへの余分なシグナル 1 回で済み、
  // 再利用された PID を新たに kill することはない。
  if (child.killed) return;
  const plan = buildKillPlan(isWin, Boolean(child.pid));
  try {
    executeKillPlan(plan, child.pid, child);
  } catch {
    child.kill();
  }
}

// 【補足】全子プロセスを止めてから指定の終了コードで終了する。二重実行は無視。
// 1. 生きている子プロセスに終了シグナルを送り、すべての 'close' を待って exit。
// 2. 5 秒以内に終わらなければ SIGKILL で強制終了してから exit。
// `.unref()` はこのタイマーだけではプロセスを生かし続けないようにする指定。
export function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;

  let pending = 0;
  for (const child of children) {
    if (!isLiveChild(child)) continue;
    pending += 1;
    child.on('close', () => {
      pending -= 1;
      if (pending <= 0) process.exit(code);
    });
    killChild(child);
  }
  if (pending === 0) process.exit(code);
  // Grace budget for those close events; whoever loses it is force-reaped
  // instead of being left credentialed and orphaned.
  // close イベントを待つ猶予時間。それに間に合わなかったものは、認証情報を持った
  // 孤児として残すのではなく強制的に回収する。
  setTimeout(() => {
    forceKillAll(children);
    process.exit(code);
  }, 5_000).unref();
}

// 【補足】生きている子プロセスを強制終了する（Windows は taskkill /F、POSIX は
// プロセスグループへの SIGKILL、それも失敗したら子プロセス単体へ SIGKILL）。
export function forceKillAll(childrenList) {
  for (const child of childrenList) {
    if (!isLiveChild(child)) continue;
    if (isWin) {
      try {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
        });
      } catch {
        // taskkill /F is already forced; nothing harder to escalate to.
        // taskkill /F は既に強制終了なので、これ以上強い手段はない。
      }
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // The process is already gone.
          // プロセスは既に存在しない。
        }
      }
    }
  }
}

// SIGHUP is what a closing terminal tab, a dropped SSH session or a killed
// tmux pane delivers, and Ctrl-\ (SIGQUIT) is the standard escalation of a
// hung Ctrl-C; without them the launcher dies via Node's default action and
// the detached children live on, credentialed. POSIX-only by design: on
// Windows the children share the console and get the console-close event
// directly, and there are no POSIX signals to trap.
// SIGHUP は、ターミナルのタブを閉じた、SSH セッションが切れた、tmux ペインを
// 閉じたときに届くシグナルであり、Ctrl-\（SIGQUIT）は Ctrl-C が効かないときの
// 標準的な次の手段である。これらを捕まえないと、ランチャーは Node の既定動作で死に、
// detached の子プロセスが認証情報を持ったまま生き残る。意図的に POSIX 専用:
// Windows では子プロセスがコンソールを共有していてコンソールを閉じるイベントを
// 直接受け取り、捕まえるべき POSIX シグナルもない。
export const TEARDOWN_SIGNALS = [
  'SIGINT',
  'SIGTERM',
  ...(isWin ? [] : ['SIGHUP', 'SIGQUIT']),
];

export function installTeardownHandlers() {
  for (const signal of TEARDOWN_SIGNALS) {
    process.on(signal, () => shutdown(0));
  }
  // Reaps on any exit path Node can run a handler for. Paths with no
  // handler — an unlisted signal, a V8 abort, SIGKILL itself — cannot be
  // covered from inside this process; the 5-second SIGKILL escalation in
  // shutdown() bounds what a handled path strands, and harder cases belong
  // to a launcher-external supervisor rather than to this script.
  // Node がハンドラーを実行できるあらゆる終了経路で回収する。ハンドラーのない経路
  // （登録していないシグナル、V8 の abort、SIGKILL そのもの）は、このプロセスの中からは
  // 対処できない。shutdown() の 5 秒後の SIGKILL へのエスカレーションが、ハンドラーのある
  // 経路で取り残されるものを抑え、それ以上に難しいケースはこのスクリプトではなく
  // ランチャーの外にある監視プロセス（supervisor）の役目である。
  process.on('exit', () => {
    forceKillAll(children);
  });
}

// 【補足】ランチャー本体。処理の流れ:
// 1. 引数をパースし、固定ポートが空いているか確認、空きポートを決める。
// 2. トークン類を生成し、spring.env（と Windows では .ps1）を安全に書き出す。
// 3. 起動情報と Spring の起動手順を表示する。
// 4. daemon → harness の順に起動し、それぞれヘルスチェックが通るまで待つ。
// 5. Spring（Java）の /actuator/health を最大 10 分待つ（--skip-java-wait で省略）。
// 6. Web Shell の Vite 開発サーバーを起動する。
// 途中で失敗したら shutdown(1) で全子プロセスを止める。
async function main() {
  const options = parseLauncherArgs(args);

  // Fail fast on a busy pinned port before anything rotates credentials or
  // the banner prints: a per-stage recheck alone would only surface this
  // after writeSpringEnvFiles already rotated the Spring wiring (R4-14).
  // 認証情報を作り直したり起動情報を表示したりする前に、固定ポートが使用中なら
  // すぐに失敗させる。段階ごとの再確認だけだと、writeSpringEnvFiles が Spring 用の
  // 接続設定を既に作り直した後でしか分からない（R4-14）。
  if (options.daemonPort !== undefined) {
    await ensurePortFree(options.daemonPort, '--daemon-port');
  }
  if (options.harnessPort !== undefined) {
    await ensurePortFree(options.harnessPort, '--harness-port');
  }
  const daemonPort =
    options.daemonPort ??
    (await findAvailablePort(
      DEFAULT_DAEMON_PORT,
      new Set(options.harnessPort !== undefined ? [options.harnessPort] : []),
    ));
  const harnessPort =
    options.harnessPort ??
    (await findAvailablePort(DEFAULT_HARNESS_PORT, new Set([daemonPort])));
  const workspace = resolve(options.workspace ?? process.cwd());
  const daemonToken = generateDaemonToken();
  const secrets = generateHarnessSecrets();
  const harnessWiring = buildHarnessWiring({
    harnessPort,
    workspace,
    harnessToken: secrets.harnessToken,
    capabilityDigest: secrets.capabilityDigest,
    javaUrl: options.javaUrl,
  });

  const envDirectory = springEnvDir(root);
  const springEnvPath = springEnvFilePath(root);
  const springPs1Path = springEnvPs1FilePath(root);
  const envExisted = existsSync(springEnvPath);
  const reuseWarning = springEnvReuseWarning(envExisted);
  if (reuseWarning) console.warn(reuseWarning);
  writeSpringEnvFiles({
    directory: envDirectory,
    springEnv: harnessWiring.springEnv,
    springPs1Env: harnessWiring.springPs1Env,
    isWinPlatform: isWin,
  });

  const daemonUrl = `http://${HOST}:${daemonPort}`;
  const harnessUrl = `http://${HOST}:${harnessPort}`;
  const webShellPath = buildManagedWebShellPath({
    tenant: options.tenant,
    daemonToken,
  });

  // 【補足】子プロセスの node に tsx のローダーを `--import` で読み込ませ、
  // TypeScript ソースをビルドせずに直接実行できるようにする（NODE_OPTIONS 経由）。
  const tsxLoaderUrl = pathToFileURL(
    join(root, 'node_modules', 'tsx', 'dist', 'esm', 'index.mjs'),
  ).href;
  const nodeOptions = [process.env.NODE_OPTIONS, `--import ${tsxLoaderUrl}`]
    .filter(Boolean)
    .join(' ');

  const serveEnv = {
    ...process.env,
    QWEN_CODE_NO_RELAUNCH: 'true',
    NODE_OPTIONS: nodeOptions,
    // QWEN_CODE_CLI is NOT set here for the same reason as in daemon-dev.js:
    // scripts/dev.js stamps it unconditionally, and honouring an inherited
    // value would re-point subprocesses at an outer session's build.
    // QWEN_CODE_CLI は daemon-dev.js と同じ理由でここでは設定しない:
    // scripts/dev.js が無条件に設定するし、継承した値を尊重すると、子孫プロセスが
    // 外側のセッションのビルドを指してしまう。
  };

  console.log('qwen managed-agent dev');
  console.log(`  daemon (ordinary panels): ${daemonUrl}`);
  console.log(`  hosted harness (private): ${harnessUrl}`);
  console.log(`  java url for web proxy:   ${options.javaUrl}`);
  console.log(`  workspace: ${workspace}`);
  console.log(`  tenant:    ${options.tenant}`);
  console.log('');
  console.log(
    'Spring Managed Agent Server runs separately (Java 21 + MySQL 8):',
  );
  for (const line of buildSpringRecipeLines({
    isWinPlatform: isWin,
    springEnvPath,
    springPs1Path,
  })) {
    console.log(line);
  }
  console.log('');

  const stages = buildServeStages({
    workspace,
    daemonPort,
    daemonToken,
    serveEnv,
    harnessWiring,
    pinnedDaemonPort: options.daemonPort,
    pinnedHarnessPort: options.harnessPort,
  });
  try {
    await runServeStages(stages, {
      preflightStage: (stage) => {
        if (stage.pinnedPort !== undefined) {
          return ensurePortFree(stage.pinnedPort, stage.pinnedLabel);
        }
        return undefined;
      },
      spawnStage: (stage) =>
        spawnDevProcess(stage.label, 'node', stage.args, {
          cwd: root,
          env: stage.env,
        }),
      waitStage: (stage) =>
        waitForHttpOk(stage.health.url, {
          token: stage.health.token,
          timeoutMs: 60_000,
          expectBody: stage.health.expectBody,
        }),
    });
  } catch (err) {
    console.error(
      `[managed-agent-dev] ${err instanceof Error ? err.message : String(err)}`,
    );
    shutdown(1);
    return;
  }

  const javaOutcome = await runJavaGate({
    skipJavaWait: options.skipJavaWait,
    javaHealthUrl: `${options.javaUrl}/actuator/health`,
    isShuttingDownNow: () => shuttingDown,
    reuseWarning,
  });
  if (javaOutcome === 'teardown' || shuttingDown) return;

  await launchWebShell({
    isShuttingDownNow: () => shuttingDown,
    isTTY: process.stdout.isTTY,
    webShellPath,
    daemonUrl,
    javaUrl: options.javaUrl,
    excludedPorts: new Set([daemonPort, harnessPort]),
    spawnShell: (launch) =>
      spawnDevProcess('web-shell', launch.command, launch.args, {
        cwd: root,
        env: launch.env,
        // npm is npm.cmd on Windows, which per Node's docs cannot be
        // launched without the shell option. The args carry no '&' (the
        // open path travels by env), so cmd's quote-stripping re-parse is
        // harmless here.
        // Windows では npm は npm.cmd であり、Node のドキュメントによれば shell オプション
        // なしでは起動できない。引数には '&' が含まれない（開くパスは環境変数で渡す）ので、
        // cmd がクォートを外して再解釈しても、ここでは問題にならない。
        shell: isWin,
      }),
  });
}

// 【補足】直接実行されたときだけ main() を動かす（テストが import した場合は動かない）。
const isMain =
  process.argv[1] !== undefined &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  // Registered here rather than at module top level: importers of the
  // helpers must not inherit these exit-0-on-signal semantics.
  // モジュールのトップレベルではなくここで登録する。ヘルパーを import する側が、
  // 「シグナルを受けたら終了コード 0 で終わる」という動作を引き継いではならないため。
  installTeardownHandlers();
  main().catch((err) => {
    console.error(
      `[managed-agent-dev] ${err instanceof Error ? err.message : String(err)}`,
    );
    shutdown(1);
  });
}
