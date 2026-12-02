/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 実 Chrome + Qwen 拡張機能を使った CDP トンネルの E2E 受け入れテストの
// 統括スクリプト。packages/chrome-extension/package.json の `test:e2e:chrome` から実行される。
// 前提: `npm run build && npm run bundle` 済み、Chrome に拡張機能（既定 ID または
// QWEN_CHROME_EXTENSION_ID）が読み込まれていてデーモンへ接続できる状態、QWEN_CDP_MCP_COMMAND が設定済み。
// 手順:
//  1. 一時 QWEN_HOME を作成し、ポートの空きを確認、fixture-server.mjs を起動。
//  2. アダプター無しでデーモンを起動 → 拡張機能が CDP ブリッジ登録するのを待ち、
//     /capabilities と /workspace/mcp で「縮退モード（DEGRADED-MODE）」を確認。
//  3. アダプター有りで 2 回起動し、chrome-devtools MCP サーバーが `/cdp` 宛てで connected になることを確認
//     （RUNTIME-MCP / コールドリスタート）。
//  4. アダプター無しで再起動し full-tools-smoke.mjs を実行、さらに再起動して cdp-mcp-smoke.mjs（再接続確認）を実行。
//  5. finally ですべての子プロセスを止め、一時ディレクトリを削除する。

import { spawn } from 'node:child_process';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stopChild, waitForJson } from './acceptance-helpers.mjs';

// 【補足】ESM には CommonJS の __dirname が無いので、import.meta.url から自ファイルのディレクトリを求める。
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../../../..');
const cli = resolve(repoRoot, 'packages/cli/dist/index.js');
await access(cli).catch(() => {
  console.error(
    `CLI bundle not found: ${cli}\nRun "npm run build && npm run bundle" first.`,
  );
  process.exit(2);
});
const fixture = resolve(here, 'fixture-server.mjs');
const fullSmoke = resolve(here, 'full-tools-smoke.mjs');
const reconnectSmoke = resolve(here, 'cdp-mcp-smoke.mjs');
const adapter = process.env.QWEN_CDP_MCP_COMMAND;
const extensionId =
  process.env.QWEN_CHROME_EXTENSION_ID || 'idkijaaipeeinemigojbjkmfmabokbdk';
const port = Number(process.env.PORT || 4170);
const fixturePort = Number(process.env.FIXTURE_PORT || 4180);
const baseUrl = `http://127.0.0.1:${port}`;

if (!adapter) {
  console.error('Set QWEN_CDP_MCP_COMMAND to an external adapter binary.');
  process.exit(2);
}

// 【補足】起動した子プロセスを children に記録し、終了時に除去する。finally で取りこぼしなく停止するため。
// collect: 子の stdout/stderr を文字列に貯め、取得関数を返す。
// waitForExit: 終了コード／シグナルを返す Promise（spawn 失敗時は reject）。
// assertPortFree: 接続できたら「使用中」としてエラー、接続失敗／タイムアウトなら空きと判断する。
// waitFor: 同期の述語が true になるまで 250ms 間隔で待つ。
// runScript: Node で別スクリプトを実行し、出力を表示して終了コード 0 以外なら例外にする。
const children = new Set();
const spawnChild = (command, args, options = {}) => {
  const child = spawn(command, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  });
  child.on('error', (error) => {
    console.error(`Child process failed (${command}): ${error.message}`);
  });
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
};
const collect = (child) => {
  let output = '';
  child.stdout?.on('data', (chunk) => (output += chunk));
  child.stderr?.on('data', (chunk) => (output += chunk));
  return () => output;
};
const waitForExit = (child) => {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({
      code: child.exitCode,
      signal: child.signalCode,
    });
  }
  return new Promise((resolveExit, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolveExit({ code, signal }));
  });
};
const assertPortFree = (portToCheck) =>
  new Promise((resolveCheck, reject) => {
    const socket = net.createConnection({
      host: '127.0.0.1',
      port: portToCheck,
    });
    socket.once('connect', () => {
      socket.destroy();
      reject(new Error(`Port ${portToCheck} is already in use`));
    });
    socket.once('error', () => resolveCheck());
    socket.setTimeout(1_000, () => {
      socket.destroy();
      resolveCheck();
    });
  });
const waitFor = async (predicate, timeoutMs = 30_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  }
  throw new Error('Timed out waiting for condition');
};
const runScript = async (script, env) => {
  const child = spawnChild(process.execPath, [script], { env });
  const getOutput = collect(child);
  const result = await waitForExit(child);
  process.stdout.write(getOutput());
  if (result.code !== 0) {
    throw new Error(`${script} exited with ${result.code ?? result.signal}`);
  }
};

// 【補足】ユーザーの実設定を汚さないよう、空の settings.json を持つ一時 QWEN_HOME でデーモンを動かす。
const qwenHome = await mkdtemp(resolve(tmpdir(), 'qwen-chrome-e2e-'));
await writeFile(resolve(qwenHome, 'settings.json'), '{}\n');
let daemon;
let fixtureServer;
let getDaemonOutput = () => '';
try {
  await assertPortFree(port);
  await assertPortFree(fixturePort);
  fixtureServer = spawnChild(process.execPath, [fixture], {
    env: { ...process.env, FIXTURE_PORT: String(fixturePort) },
  });
  const fixtureOutput = collect(fixtureServer);
  await waitForJson(
    `http://127.0.0.1:${fixturePort}/health`,
    (value) => value.status === 'ok',
    10_000,
  ).catch((error) => {
    throw new Error(`${error.message}\n${fixtureOutput()}`);
  });

  // 【補足】`qwen serve` デーモンを起動する。拡張機能のオリジン（chrome-extension://<ID>）を許可し、
  // /health の応答を待つ。waitForBridge=true なら拡張機能が `/acp` で接続し
  // 'registered as CDP bridge' ログが出るまで待つ（acp-http/index.ts が出力）。
  // withAdapter=true なら QWEN_CDP_MCP_COMMAND を渡し、chrome-devtools MCP サーバーが接続済みになるまで待つ。
  const startDaemon = async ({ withAdapter, waitForBridge = false }) => {
    const daemonEnv = { ...process.env, QWEN_HOME: qwenHome };
    if (withAdapter) daemonEnv.QWEN_CDP_MCP_COMMAND = adapter;
    else delete daemonEnv.QWEN_CDP_MCP_COMMAND;
    const child = spawnChild(
      process.execPath,
      [
        cli,
        'serve',
        '--port',
        String(port),
        '--allow-origin',
        `chrome-extension://${extensionId}`,
      ],
      {
        cwd: repoRoot,
        env: daemonEnv,
      },
    );
    const getOutput = collect(child);
    getDaemonOutput = getOutput;
    await waitForJson(
      `${baseUrl}/health`,
      (value) => value.status === 'ok',
    ).catch((error) => {
      throw new Error(`${error.message}\n${getOutput()}`);
    });
    if (waitForBridge) {
      await waitFor(() =>
        getOutput().includes('registered as CDP bridge'),
      ).catch((error) => {
        throw new Error(`${error.message}\n${getOutput()}`);
      });
    }
    if (withAdapter) {
      await waitForJson(`${baseUrl}/workspace/mcp`, (value) =>
        value.servers?.some(
          (server) =>
            server.name === 'chrome-devtools' &&
            server.mcpStatus === 'connected' &&
            // Mirrors the tunnel-endpoint pattern in chrome-extension capability-status.ts.
            // chrome-extension の capability-status.ts にあるトンネルエンドポイントのパターンと同じ判定。
            server.config?.args?.some((arg) => /\/cdp(?:$|[/?#])/.test(arg)),
        ),
      ).catch((error) => {
        throw new Error(`${error.message}\n${getOutput()}`);
      });
    }
    return child;
  };

  // 【補足】縮退モードの確認: アダプター無しでは cdp_tunnel_over_ws 機能はあるが
  // browser_automation_mcp は無く、MCP サーバーも 0 件であること。
  daemon = await startDaemon({ withAdapter: false, waitForBridge: true });
  await waitForJson(
    `${baseUrl}/capabilities`,
    (value) =>
      value.features?.includes('cdp_tunnel_over_ws') &&
      !value.features?.includes('browser_automation_mcp'),
  ).catch((error) => {
    throw new Error(`${error.message}\n${getDaemonOutput()}`);
  });
  await waitForJson(
    `${baseUrl}/workspace/mcp`,
    (value) => value.servers?.length === 0,
  ).catch((error) => {
    throw new Error(`${error.message}\n${getDaemonOutput()}`);
  });
  console.log('DEGRADED-MODE: PASS');
  await stopChild(daemon);

  daemon = await startDaemon({ withAdapter: true });
  console.log('RUNTIME-MCP: PASS');
  await stopChild(daemon);
  daemon = await startDaemon({ withAdapter: true });
  console.log('RUNTIME-MCP-COLD-RESTART: PASS');
  await stopChild(daemon);

  daemon = await startDaemon({ withAdapter: false, waitForBridge: true });
  const smokeEnv = {
    ...process.env,
    PORT: String(port),
    FIXTURE_URL: `http://127.0.0.1:${fixturePort}`,
    QWEN_CDP_MCP_COMMAND: adapter,
  };
  await runScript(fullSmoke, smokeEnv).catch((error) => {
    process.stderr.write(getDaemonOutput());
    throw error;
  });

  await stopChild(daemon);
  daemon = await startDaemon({ withAdapter: false, waitForBridge: true });
  await runScript(reconnectSmoke, smokeEnv).catch((error) => {
    process.stderr.write(getDaemonOutput());
    throw error;
  });
  console.log('REAL-CHROME-E2E: PASS');
} finally {
  await stopChild(daemon);
  await stopChild(fixtureServer);
  for (const child of children) await stopChild(child);
  await rm(qwenHome, { recursive: true, force: true });
}
