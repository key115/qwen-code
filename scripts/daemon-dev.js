/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `npm run dev:daemon`（ルート package.json）の本体。開発用に
// 次の 2 つをまとめて起動するランチャー:
//   1. qwen デーモン（HTTP サーバー）: `node scripts/dev.js serve ...` を子プロセスで起動
//      （dev.js 経由なので TypeScript ソースを tsx でそのまま実行する）
//   2. Web Shell（packages/web-shell の Vite 開発サーバー）: デーモンの /health が応答してから起動し、
//      ブラウザを認証トークン付き URL で開く
// どちらかの子プロセスが終了したら、もう一方も止めてランチャー自身も終了する（shutdown()）。
// 受け付ける引数は `qwen serve` のオプションのうち serveOptionNames に列挙したものだけ。
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { platform } from 'node:os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const args = process.argv.slice(2);
const isWin = platform() === 'win32';
// 【補足】`qwen serve` にそのまま転送してよいオプション名の許可リスト。これ以外の引数は
// validateLauncherArgs() でエラーにする（タイプミスを黙って無視しないため）。
// --require-auth だけは値を取らないフラグ。
const serveOptionNames = new Set([
  '--port',
  '--hostname',
  '--token',
  '--max-sessions',
  '--workspace',
  '--max-connections',
  '--require-auth',
  '--event-ring-size',
  '--event-ring-max-bytes',
  '--compacted-replay-max-bytes',
  '--initialize-timeout-ms',
]);

// 【補足】`--name value` と `--name=value` の両形式からオプション値を読む。値が無い・
// 次が別のオプション（`--` 始まり）の場合は undefined。
function readOption(name) {
  const prefix = `${name}=`;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === name) {
      const value = args[i + 1];
      return value && !value.startsWith('--') ? value : undefined;
    }
    if (arg.startsWith(prefix)) return arg.slice(prefix.length) || undefined;
  }
  return undefined;
}

function hasOption(name) {
  return readOption(name) !== undefined;
}

// 【補足】引数をすべて走査し、未知のオプションや値の欠落があれば例外を投げる。
// 値を取るオプションは次の要素を値として消費するため i を 1 進める。
function validateLauncherArgs() {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const [name, inlineValue] = arg.split('=', 2);
    if (!serveOptionNames.has(name)) {
      throw new Error(`Unsupported daemon-dev option: ${arg}`);
    }
    if (arg === '--require-auth') continue;
    if (arg.includes('=')) {
      if (!inlineValue) throw new Error(`${name} requires a value.`);
      continue;
    }
    const value = args[i + 1];
    if (!value || value.startsWith('--')) {
      throw new Error(`${arg} requires a value.`);
    }
    i += 1;
  }
}

// 【補足】ランチャーの引数を `serve` サブコマンドの引数列に変換する
// （例: ['--port', '5000'] → ['serve', '--port', '5000']）。
function serveArgsFromLauncherArgs() {
  const result = ['serve'];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const name = arg.split('=', 1)[0];
    if (!serveOptionNames.has(name)) continue;
    result.push(arg);
    if (!arg.includes('=') && arg !== '--require-auth') {
      result.push(args[i + 1]);
      i += 1;
    }
  }
  return result;
}

// 【補足】ホスト名とポートから URL を組み立てる。IPv6 アドレス（':' を含む）は URL 中では
// `[::1]` のように角括弧で囲む必要があるため、未付与なら付ける。
function daemonUrl(hostname, port) {
  const host =
    hostname.includes(':') && !hostname.startsWith('[')
      ? `[${hostname}]`
      : hostname;
  return `http://${host}:${port}`;
}

const MAX_PORT_ATTEMPTS = 10;

// 【補足】startPort から順に最大 MAX_PORT_ATTEMPTS 個のポートを試し、空いている最初のポートを返す。
// 手順: (1) net.createServer() で一時的に listen を試す → (2) EADDRINUSE（使用中）なら次の番号へ
// → (3) listen 成功ならすぐ close して、その番号で Promise を解決する。
// 使用中以外のエラー（権限不足など）は即座に reject。
// 【注意】確認後に close するので、実際にデーモンが bind するまでの間に他のプロセスに取られる
// 可能性はゼロではない（開発用途なので許容）。
function findAvailablePort(host, startPort) {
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
      const probe = net.createServer();
      probe.once('error', (err) => {
        probe.close();
        if (err.code === 'EADDRINUSE') {
          console.log(
            `[daemon-dev] port ${port} is in use, trying ${port + 1}...`,
          );
          attempt++;
          tryNext();
        } else {
          rejectFind(err);
        }
      });
      probe.listen(port, host, () => {
        probe.close(() => resolveFind(port));
      });
    };
    tryNext();
  });
}

// 【補足】子プロセスを起動し、children に登録する共通関数。
// - stdio: 'inherit' で子の出力をそのまま端末に流す。
// - detached: Windows 以外では新しいプロセスグループを作る。これにより killChild() で
//   `process.kill(-pid)`（負の PID = プロセスグループ全体）を送り、孫プロセス
//   （npm → vite など）までまとめて止められる。
// - 子が起動失敗・異常終了したら shutdown() でもう一方の子も道連れに終了する。
function spawnDevProcess(label, command, commandArgs, options) {
  const child = spawn(command, commandArgs, {
    stdio: 'inherit',
    shell: options.shell ?? false,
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

// 【補足】子プロセス（とその子孫）に SIGTERM を送る。グループへの送信に失敗した場合は
// 子プロセス単体の kill() にフォールバックする。
function killChild(child) {
  if (child.killed) return;
  try {
    if (!isWin && child.pid) {
      process.kill(-child.pid, 'SIGTERM');
    } else {
      child.kill();
    }
  } catch {
    child.kill();
  }
}

// 【補足】デーモンの `/health` を 250ms 間隔でポーリングし、2xx が返ったら resolve する。
// 30 秒以内に応答しなければ reject。各リクエストは 1 秒でタイムアウト。
// retryOnce() は、同じリクエストで error と timeout が両方発火しても再試行を 1 回にするためのガード。
// Web Shell はデーモン起動後でないと接続できないので、この待機が終わってから起動する。
function waitForDaemon(url) {
  const healthUrl = new URL('/health', url);
  const deadline = Date.now() + 30_000;

  return new Promise((resolve, reject) => {
    const check = () => {
      let retried = false;
      const retryOnce = () => {
        if (retried) return;
        retried = true;
        retry();
      };
      const req = http.get(healthUrl, (res) => {
        res.resume();
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
          resolve();
          return;
        }
        retryOnce();
      });
      req.on('error', retryOnce);
      req.setTimeout(1_000, () => {
        req.destroy();
        retryOnce();
      });
    };

    const retry = () => {
      if (shuttingDown) return;
      if (Date.now() >= deadline) {
        reject(new Error(`Timed out waiting for ${healthUrl.href}`));
        return;
      }
      setTimeout(check, 250);
    };

    check();
  });
}

// 【補足】全子プロセスを停止してから終了コード code でプロセスを終える。
// 1. shuttingDown フラグで二重実行を防ぐ（子の close イベントから再度呼ばれるため）
// 2. まだ生きている子に SIGTERM を送り、全員の close を待って process.exit()
// 3. 子が応答しない場合に備え 5 秒後に強制終了。unref() でこのタイマー自体が
//    プロセスの終了を妨げないようにしている
function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;

  let pending = 0;
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    pending += 1;
    child.on('close', () => {
      pending -= 1;
      if (pending <= 0) process.exit(code);
    });
    killChild(child);
  }
  if (pending === 0) process.exit(code);
  setTimeout(() => process.exit(code), 5_000).unref();
}

// 【補足】関数より後ろで宣言しているが、関数が実際に呼ばれるのはこれ以降なので問題ない
// （let/const は宣言前に参照すると TDZ エラーになる点が Java と異なる）。
const children = [];
let shuttingDown = false;

try {
  validateLauncherArgs();
} catch (err) {
  console.error(
    `[daemon-dev] ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
}

const hostname = readOption('--hostname') || '127.0.0.1';
const rawPort = readOption('--port') || '4170';
const startPort = parseInt(rawPort, 10);
if (!Number.isInteger(startPort) || startPort < 0 || startPort > 65535) {
  console.error(
    `daemon-dev: --port must be an integer 0–65535, got "${rawPort}".`,
  );
  process.exit(1);
}
if (startPort === 0) {
  console.error(
    'daemon-dev: --port 0 is not supported; the launcher needs a fixed port to poll for health.',
  );
  process.exit(1);
}
// 【補足】空きポート探索用には角括弧を外した素の IPv6 アドレスを使う（listen() は角括弧なしを要求する）。
const probeHostname =
  hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
// 【補足】--port が明示されたらその番号をそのまま使い（使用中ならデーモン側でエラー）、
// 省略時のみ既定 4170 から空きポートを自動探索する。
let port;
try {
  port = hasOption('--port')
    ? String(startPort)
    : String(await findAvailablePort(probeHostname, startPort));
} catch (err) {
  console.error(
    `[daemon-dev] ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
}
// 【補足】デーモン API の認証トークン。優先順位は --token → 環境変数 QWEN_SERVER_TOKEN →
// ランダム生成（16 バイトの 16 進文字列）。Web Shell には URL クエリ `?token=` で渡す。
const token =
  readOption('--token') ||
  process.env.QWEN_SERVER_TOKEN ||
  crypto.randomBytes(16).toString('hex');
const workspace = resolve(readOption('--workspace') || process.cwd());

const serveArgs = serveArgsFromLauncherArgs();
if (!hasOption('--port')) serveArgs.push('--port', port);
if (!hasOption('--workspace')) serveArgs.push('--workspace', workspace);

// 【補足】NODE_OPTIONS に `--import <tsx のローダー>` を追加し、デーモンが起動する Node プロセス
// （その子プロセスを含む）でも .ts ファイルを直接 import できるようにする。既存の NODE_OPTIONS は残す。
const tsxLoaderUrl = pathToFileURL(
  join(root, 'node_modules', 'tsx', 'dist', 'esm', 'index.mjs'),
).href;
const nodeOptions = [process.env.NODE_OPTIONS, `--import ${tsxLoaderUrl}`]
  .filter(Boolean)
  .join(' ');

const serveEnv = {
  ...process.env,
  QWEN_SERVER_TOKEN: token,
  QWEN_CODE_NO_RELAUNCH: 'true',
  NODE_OPTIONS: nodeOptions,
  // QWEN_CODE_CLI — the entry a `qwen …` subprocess should call to reach this
  // build — is NOT set here: `scripts/dev.js`, which the daemon below is launched
  // through, stamps it unconditionally. Setting it here too gave it two writers,
  // and this one deferred to an inherited value (`??`) — so a daemon started from
  // inside another qwen session's shell pointed every subprocess at the OUTER
  // session's CLI: the exact skew the variable exists to prevent, one level up.
  //
  // 日本語
  // QWEN_CODE_CLI（`qwen …` を呼ぶサブプロセスが、このビルドに到達するために使うエントリー）は
  // ここでは設定しない。下でデーモンを起動する経路である `scripts/dev.js` が無条件に設定するため。
  // 以前はここでも設定しており、書き込み元が 2 つになっていた。しかもこちらは継承済みの値を
  // 優先（`??`）していたので、別の qwen セッションのシェル内からデーモンを起動すると、すべての
  // サブプロセスが「外側」のセッションの CLI を指してしまった。これはこの変数が防ぐために
  // 存在するまさにそのズレ（バージョン不一致）が、1 階層上で起きたということ。
  // 【補足】QWEN_CODE_NO_RELAUNCH: CLI が起動時にメモリ設定などのため自分自身を再起動する処理を抑止する。
};

// 【補足】Web Shell（Vite）側には接続先デーモンの URL だけを環境変数で渡す。
const webEnv = {
  ...process.env,
  QWEN_DAEMON_URL: daemonUrl(hostname, port),
};

console.log(`qwen daemon dev`);
console.log(`  daemon:   ${webEnv.QWEN_DAEMON_URL}`);
console.log(`  workspace: ${workspace}`);
console.log(
  `  web-shell: opening in browser (auto-increments from 5173 if busy — see Vite output for the actual URL, token: ${token.slice(0, 4)}...)`,
);
console.log('');

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

spawnDevProcess('daemon', 'node', ['scripts/dev.js', ...serveArgs], {
  cwd: root,
  env: serveEnv,
});

// 【補足】デーモンの起動完了を待ってから Web Shell を起動する。`--open` で Vite がブラウザを
// `/?token=...` 付きで開く。Windows では npm が npm.cmd なので shell: true が必要。
waitForDaemon(webEnv.QWEN_DAEMON_URL)
  .then(() => {
    spawnDevProcess(
      'web-shell',
      'npm',
      [
        'run',
        'dev',
        '--workspace=packages/web-shell',
        '--',
        '--open',
        `/?token=${encodeURIComponent(token)}`,
      ],
      {
        cwd: root,
        env: webEnv,
        shell: isWin,
      },
    );
  })
  .catch((err) => {
    console.error(`[daemon] ${err.message}`);
    shutdown(1);
  });
