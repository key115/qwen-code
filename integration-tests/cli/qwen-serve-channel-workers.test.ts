/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` daemon の「チャネルワーカー」機能の結合テスト。
// チャネルとは Slack/Telegram のような外部チャットからエージェントを操作する仕組みで、
// daemon はワークスペースごとにチャネルワーカー（子プロセス）を起動して外部サービスと接続する。
// - 外部サービスの代わりに packages/channels/plugin-example の createMockServer
//   （WebSocket のモックサーバー）を立て、同パッケージを拡張機能として QWEN_HOME/extensions に
//   シンボリックリンクで配置してワーカーに読み込ませる。
// - 検証対象の HTTP ルート: `GET/PUT/DELETE /workspace/channel`（実行時のチャネル制御）、
//   `GET /daemon/status`（ワーカー状態）、`POST /workspaces`（起動後のワークスペース登録）。
// - モデルは OPENAI_BASE_URL に到達不能な 127.0.0.1:9 を指定した偽物で、LLM 通信は行わない。
// - 各テストは dist/cli.js（または TEST_CLI_PATH）を `serve` サブコマンドで直接 spawn する。

import { spawn, type ChildProcess } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createMockServer,
  type MockServerHandle,
} from '../../packages/channels/plugin-example/src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const CLI_BIN =
  process.env['TEST_CLI_PATH'] ?? path.join(REPO_ROOT, 'dist', 'cli.js');
const TOKEN = 'multi-workspace-channel-test-token';
// The 10s production handshake budget is a desktop budget, not a shared-runner
// one: macOS E2E shards died on it in #11030 and reddened again in #11034.
// This fixture was matched to qwen-serve-routes.test.ts until #14584. It also
// starts the nested Docker-sandbox ACP session that loads the linked channel
// extension (#10318), and that start is what stretches: #14584's run
// 39121969242 burned 139.9s across three attempts of the channel-less-boot
// scenario below, whose healthy sandbox:docker cost is 16.3s, while the same
// job's sandboxed CLI starts took 22-26s each. That scenario's per-test
// ceiling is 300s: two full budgets (240s) plus the scenario's fixed cost. It
// creates two tasks before the daemon restart and reloads both after, so two
// slow starts, not four, are what the budget has to absorb.
//
// 日本語
// 本番の 10 秒のハンドシェイク予算はデスクトップ向けの値で、共有 CI ランナー向けではない。
// macOS の E2E シャードは #11030 でこれが原因で落ち、#11034 でも再び赤くなった。このフィクスチャは
// #14584 までは qwen-serve-routes.test.ts と同じ値にしていた。さらにこのテストはリンクした
// チャネル拡張を読み込む Docker サンドボックス内のネストした ACP セッションも起動し（#10318）、
// 時間が伸びるのはその起動部分である。#14584 の実行 39121969242 では、下にある
// 「チャネル無しで起動」シナリオの 3 回の試行で計 139.9 秒を消費した。健全時の sandbox:docker での
// コストは 16.3 秒だが、同じジョブのサンドボックス化された CLI 起動はそれぞれ 22〜26 秒かかっていた。
// そのシナリオのテストごとの上限は 300 秒で、予算 2 回分（240 秒）+ シナリオ固定コストに相当する。
// daemon 再起動の前に 2 つのタスクを作り、再起動後に両方を再読み込みするので、予算が吸収すべき
// 遅い起動は 4 回ではなく 2 回である。
// 【補足】この値は `serve --initialize-timeout-ms` に渡され、ACP 子プロセスの initialize 待ち時間の上限になる。
const ACP_INITIALIZE_TIMEOUT_MS = 120_000;

// 【補足】テストごとに作り直す共有状態。afterEach でまとめて停止・削除し undefined に戻す。
let daemon: ChildProcess | undefined;
let primaryServer: MockServerHandle | undefined;
let secondaryServer: MockServerHandle | undefined;
let testRoot: string | undefined;

// 【補足】以下 3 つの interface は daemon の HTTP 応答のうちテストで参照する部分だけを
// 表した型。`GET /daemon/status` の runtime 部分、起動失敗の詳細、`/workspace/channel` の状態。
// selection の `{ mode: 'all' } | { mode: 'names'; names: string[] } | null` はユニオン型で、
// mode の値によって形が変わる（Java の sealed interface に近い表現）。
interface ChannelWorkersStatus {
  runtime?: {
    channelWorker?: {
      workspaceCwd?: string;
      state: string;
      channels: string[];
      startupFailures?: ChannelStartupFailure[];
    };
    channelWorkers?: Array<{
      workspaceCwd: string;
      state: string;
      channels: string[];
    }>;
  };
}

interface ChannelStartupFailure {
  workspaceCwd?: string;
  channel: string;
  phase: string;
  code?: string;
  message: string;
}

interface ChannelControlState {
  enabled: boolean;
  selection: { mode: 'all' } | { mode: 'names'; names: string[] } | null;
  transition: string;
  workers: Array<{
    workspaceCwd: string;
    state: string;
    channels: string[];
    pid?: number;
    startupFailures?: ChannelStartupFailure[];
    startupFailuresTruncated?: boolean;
  }>;
}

// 【補足】「接続を拒否される」WebSocket URL を作る。ポート 0 で一度 listen して OS に空き
// ポートを割り当てさせ、すぐ close することで、誰も待ち受けていないポートを得る。
// これをチャネルの serverWsUrl に使うと、ワーカーの接続が ECONNREFUSED で失敗する。
async function createClosedWebSocketUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('failed to allocate a closed test port');
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return `ws://127.0.0.1:${address.port}`;
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
}

// 【補足】daemon の stdout を監視し、"listening on http://127.0.0.1:<port>" が出たら
// そのポート番号で resolve する。20 秒のタイムアウト、プロセスのエラー、listen 前の終了の
// いずれかで reject する。どの経路でも cleanup() でタイマーとイベントリスナーを外し、
// リスナーのリーク（解除漏れ）を防いでいる。
function waitForListening(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `daemon did not listen\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      );
    }, 20_000);
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off('data', onStdout);
      child.stderr?.off('data', onStderr);
      child.off('error', onError);
      child.off('exit', onExit);
    };
    const onStdout = (chunk: Buffer) => {
      stdout += chunk.toString();
      const match = stdout.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (!match) return;
      cleanup();
      resolve(Number(match[1]));
    };
    const onStderr = (chunk: Buffer) => {
      stderr += chunk.toString();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `daemon exited before listening (code=${code}, signal=${signal})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      );
    };
    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

// 【補足】daemon を SIGTERM で停止し、5 秒以内に終了しなければ SIGKILL で強制終了する。
// Promise.race で「終了イベント」と「強制終了タイマー」の早いほうを待つ。既に終了済みなら何もしない。
async function stopDaemon(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) =>
    child.once('exit', () => resolve()),
  );
  child.kill('SIGTERM');
  let forceKillTimer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      exited,
      new Promise<void>((resolve) => {
        forceKillTimer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 5_000);
      }),
    ]);
  } finally {
    if (forceKillTimer) {
      clearTimeout(forceKillTimer);
    }
  }
}

// 【補足】`GET /daemon/status` を 50ms 間隔でポーリングし、チャネルワーカーが期待数そろって
// すべて 'running' になるまで待つ（最大 15 秒）。ワーカーの起動は非同期なので待機が必要。
async function waitForRunningWorkers(
  baseUrl: string,
  expectedWorkers = 2,
): Promise<ChannelWorkersStatus> {
  const deadline = Date.now() + 15_000;
  let lastStatus: ChannelWorkersStatus | undefined;
  while (Date.now() < deadline) {
    const response = await fetch(`${baseUrl}/daemon/status`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(response.status).toBe(200);
    lastStatus = (await response.json()) as ChannelWorkersStatus;
    const workers = lastStatus.runtime?.channelWorkers ?? [];
    if (
      workers.length === expectedWorkers &&
      workers.every((worker) => worker.state === 'running')
    ) {
      return lastStatus;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(
    `workers did not reach running state: ${JSON.stringify(lastStatus)}`,
  );
}

// 【補足】`GET /workspace/channel` をポーリングし、チャネルが有効・遷移中でない（'idle'）・
// ワーカー 1 つが 'running' という状態になるまで待つ（最大 15 秒）。
async function waitForRunningControl(
  baseUrl: string,
): Promise<ChannelControlState> {
  const deadline = Date.now() + 15_000;
  let lastState: ChannelControlState | undefined;
  while (Date.now() < deadline) {
    const response = await fetch(`${baseUrl}/workspace/channel`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(response.status).toBe(200);
    lastState = (await response.json()) as ChannelControlState;
    if (
      lastState.enabled &&
      lastState.transition === 'idle' &&
      lastState.workers.length === 1 &&
      lastState.workers[0]?.state === 'running'
    ) {
      return lastState;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(
    `runtime channel did not reach running state: ${JSON.stringify(lastState)}`,
  );
}

// 【補足】各テスト後に daemon とモックサーバーを停止し、一時ディレクトリを削除する。
// Promise.allSettled は一部が失敗しても全部の完了を待つ（片方の close 失敗で他が漏れないように）。
afterEach(async () => {
  await stopDaemon(daemon);
  await Promise.allSettled([
    primaryServer?.close() ?? Promise.resolve(),
    secondaryServer?.close() ?? Promise.resolve(),
  ]);
  if (testRoot) rmSync(testRoot, { recursive: true, force: true });
  daemon = undefined;
  primaryServer = undefined;
  secondaryServer = undefined;
  testRoot = undefined;
});

describe('qwen serve multi-workspace channel workers', () => {
  // 【補足】チャネル指定なしで起動した daemon に対し、実行時 API でチャネルを操作するテスト。
  // 流れ:
  // 1. 起動直後は `GET /workspace/channel` が無効状態（enabled=false, workers=[]）であること
  // 2. `PUT` で 'runtime' チャネルを有効化 → 201、モックサーバーに接続され running になること
  // 3. alice/bob の 2 ユーザーからチャネル経由で `/session new|close|use|current` 等の
  //    コマンドを送り、名前付きタスク "review" が共有され、ユーザーごとに選択状態が独立していること
  // 4. 同じ selection で再度 `PUT` → 200・changed=false で、ワーカーの PID が変わらない（冪等）こと
  // 5. `DELETE` で停止 → changed=true・無効状態に戻ること
  // 6. daemon を再起動しても無効状態のまま（実行時の有効化は永続化されない）であること
  // 7. 再度有効化すると、再起動前に作ったタスク "review" を alice も bob も選び直せること
  //    （タスク情報はディスクに永続化されている）
  it('controls a real mock-plugin worker after a channel-less boot', async () => {
    testRoot = realpathSync(
      mkdtempSync(path.join(tmpdir(), 'qwen-serve-channel-runtime-')),
    );
    const qwenHome = path.join(testRoot, 'qwen-home');
    const runtimeDir = path.join(testRoot, 'runtime');
    const workspace = path.join(testRoot, 'workspace');
    mkdirSync(workspace);
    mkdirSync(runtimeDir);
    primaryServer = await createMockServer({ httpPort: 0, wsPort: 0 });

    // 【補足】テスト環境の準備（以降のテストもほぼ同じ手順）:
    // - plugin-example パッケージを拡張機能ディレクトリにシンボリックリンクする
    //   （Windows ではディレクトリジャンクション）
    // - ユーザー設定でフォルダー信頼（folderTrust）を有効にし、ワークスペースを信頼済みに登録する。
    //   信頼されていないワークスペースではチャネル等の機能が制限されるため。
    // - ワークスペースの .qwen/settings.json にチャネル定義（接続先はモックサーバー）を書く
    const extensionDir = path.join(qwenHome, 'extensions');
    mkdirSync(extensionDir, { recursive: true });
    symlinkSync(
      path.join(REPO_ROOT, 'packages', 'channels', 'plugin-example'),
      path.join(extensionDir, 'qwen-channel-plugin-example'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    writeJson(path.join(qwenHome, 'settings.json'), {
      security: { folderTrust: { enabled: true } },
    });
    const trustedFoldersPath = path.join(qwenHome, 'trustedFolders.json');
    writeJson(trustedFoldersPath, { [workspace]: 'TRUST_FOLDER' });
    writeJson(path.join(workspace, '.qwen', 'settings.json'), {
      channels: {
        runtime: {
          type: 'plugin-example',
          serverWsUrl: primaryServer.wsUrl,
          senderPolicy: 'open',
          sessionScope: 'user',
          multiSession: true,
          cwd: workspace,
        },
      },
    });
    // 【補足】`...process.env` はスプレッド構文で、現在の環境変数をコピーしたうえで一部を上書きする。
    // QWEN_HOME/QWEN_RUNTIME_DIR を一時ディレクトリに向け、開発者の実環境を汚さないようにする。
    // SANDBOX_MOUNTS はサンドボックス実行時にリポジトリをマウントさせ、シンボリックリンク先の
    // 拡張機能をコンテナ内から読めるようにするため【推測】。
    const env = {
      ...process.env,
      QWEN_HOME: qwenHome,
      QWEN_RUNTIME_DIR: runtimeDir,
      QWEN_CODE_TRUSTED_FOLDERS_PATH: trustedFoldersPath,
      SANDBOX_MOUNTS: REPO_ROOT,
      OPENAI_API_KEY: 'fake-key',
      OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
      OPENAI_MODEL: 'fake-model',
      QWEN_MODEL: 'fake-model',
    };
    const spawnDaemon = () =>
      spawn(
        process.execPath,
        [
          CLI_BIN,
          'serve',
          '--hostname',
          '127.0.0.1',
          '--port',
          '0',
          '--no-web',
          // Channel-worker contracts, not host-load admission, are under
          // test here; keep a shared runner's load out of session creation.
          // ここで検証するのはチャネルワーカーの契約であり、ホスト負荷による受付制御
          // （load admission）ではない。共有 CI ランナーの負荷がセッション作成に影響しないようにする。
          '--no-load-admission',
          '--token',
          TOKEN,
          '--workspace',
          workspace,
          '--initialize-timeout-ms',
          String(ACP_INITIALIZE_TIMEOUT_MS),
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], env },
      );

    daemon = spawnDaemon();
    let port = await waitForListening(daemon);
    let baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
    };
    const before = await fetch(`${baseUrl}/workspace/channel`, {
      headers: authHeaders,
    });
    expect(await before.json()).toMatchObject({
      enabled: false,
      selection: null,
      workers: [],
    });

    const enable = await fetch(`${baseUrl}/workspace/channel`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        selection: { mode: 'names', names: ['runtime'] },
      }),
    });
    expect(enable.status).toBe(201);
    await primaryServer.waitForConnection(15_000);
    const running = await waitForRunningControl(baseUrl);
    const firstPid = running.workers[0]?.pid;
    expect(running).toMatchObject({
      selection: { mode: 'names', names: ['runtime'] },
      workers: [
        expect.objectContaining({
          workspaceCwd: workspace,
          channels: ['runtime'],
          state: 'running',
        }),
      ],
    });

    // 【補足】同じグループチャット（group-1）にいる別ユーザー alice / bob として、モックサーバー
    // 経由でチャネルコマンドを送る。sendMessage はワーカーからの返信テキストで resolve する。
    // sessionScope: 'user' なので選択中タスクはユーザーごとに独立し、名前付きタスクは共有される。
    const aliceTarget = { senderId: 'alice', chatId: 'group-1' };
    const bobTarget = { senderId: 'bob', chatId: 'group-1' };
    await expect(
      primaryServer.sendMessage('/session new review', aliceTarget),
    ).resolves.toContain('Created and selected task "review"');
    await expect(
      primaryServer.sendMessage('/session new review', bobTarget),
    ).resolves.toContain('Created and selected task "review"');
    await expect(
      primaryServer.sendMessage('/sessions all', aliceTarget),
    ).resolves.toContain('* review (open, shared)');

    await expect(
      primaryServer.sendMessage('/session close review', aliceTarget),
    ).resolves.toContain('No task is selected');
    await expect(
      primaryServer.sendMessage('/sessions', aliceTarget),
    ).resolves.toBe('No open named tasks.');
    await expect(
      primaryServer.sendMessage('/sessions', bobTarget),
    ).resolves.toContain('* review (open, shared)');
    await expect(
      primaryServer.sendMessage('/session use review', aliceTarget),
    ).resolves.toContain('Selected task "review"');
    await expect(
      primaryServer.sendMessage('/session current', aliceTarget),
    ).resolves.toContain('Current task: review');

    // 【補足】同じ selection での再 PUT は何も変えない（200・changed=false・同じ PID）ことを確認。
    const same = await fetch(`${baseUrl}/workspace/channel`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        selection: { mode: 'names', names: ['runtime'] },
      }),
    });
    expect(same.status).toBe(200);
    expect(await same.json()).toMatchObject({
      changed: false,
      state: { workers: [expect.objectContaining({ pid: firstPid })] },
    });

    const stop = await fetch(`${baseUrl}/workspace/channel`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    expect(stop.status).toBe(200);
    expect(await stop.json()).toMatchObject({
      changed: true,
      state: { enabled: false, selection: null, workers: [] },
    });

    // 【補足】daemon を再起動。ポートは 0 指定なので再起動のたびに変わり、baseUrl を取り直す。
    await stopDaemon(daemon);
    daemon = spawnDaemon();
    port = await waitForListening(daemon);
    baseUrl = `http://127.0.0.1:${port}`;
    const afterRestart = await fetch(`${baseUrl}/workspace/channel`, {
      headers: authHeaders,
    });
    expect(await afterRestart.json()).toMatchObject({
      enabled: false,
      selection: null,
      workers: [],
    });

    const enableAfterRestart = await fetch(`${baseUrl}/workspace/channel`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        selection: { mode: 'names', names: ['runtime'] },
      }),
    });
    expect(enableAfterRestart.status).toBe(201);
    await primaryServer.waitForConnection(15_000);
    await waitForRunningControl(baseUrl);
    await expect(
      primaryServer.sendMessage('/session use review', aliceTarget),
    ).resolves.toContain('Selected task "review"');
    await expect(
      primaryServer.sendMessage('/session use review', bobTarget),
    ).resolves.toContain('Selected task "review"');
  }, 300_000);

  // 【補足】接続できるチャネル（reachable）と接続拒否されるチャネル（unreachable）を両方設定し、
  // 全チャネル有効化（mode: 'all'）したときの「部分的成功」を検証する。
  // - PUT 応答が 201・partial=true で、ワーカーは reachable だけで running、unreachable は
  //   startupFailures（phase='connect', code='ECONNREFUSED'）に記録されること
  // - 同じ失敗情報が `GET /workspace/channel` と `GET /daemon/status` の両方から取得できること
  it('returns partial startup failures from control and daemon status', async () => {
    testRoot = realpathSync(
      mkdtempSync(path.join(tmpdir(), 'qwen-serve-channel-partial-')),
    );
    const qwenHome = path.join(testRoot, 'qwen-home');
    const runtimeDir = path.join(testRoot, 'runtime');
    const workspace = path.join(testRoot, 'workspace');
    mkdirSync(workspace);
    mkdirSync(runtimeDir);
    primaryServer = await createMockServer({ httpPort: 0, wsPort: 0 });
    const unreachableWsUrl = await createClosedWebSocketUrl();

    const extensionDir = path.join(qwenHome, 'extensions');
    mkdirSync(extensionDir, { recursive: true });
    symlinkSync(
      path.join(REPO_ROOT, 'packages', 'channels', 'plugin-example'),
      path.join(extensionDir, 'qwen-channel-plugin-example'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    writeJson(path.join(qwenHome, 'settings.json'), {
      security: { folderTrust: { enabled: true } },
    });
    const trustedFoldersPath = path.join(qwenHome, 'trustedFolders.json');
    writeJson(trustedFoldersPath, { [workspace]: 'TRUST_FOLDER' });
    writeJson(path.join(workspace, '.qwen', 'settings.json'), {
      channels: {
        reachable: {
          type: 'plugin-example',
          serverWsUrl: primaryServer.wsUrl,
          senderPolicy: 'open',
          sessionScope: 'user',
          cwd: workspace,
        },
        unreachable: {
          type: 'plugin-example',
          serverWsUrl: unreachableWsUrl,
          senderPolicy: 'open',
          sessionScope: 'user',
          cwd: workspace,
        },
      },
    });
    daemon = spawn(
      process.execPath,
      [
        CLI_BIN,
        'serve',
        '--hostname',
        '127.0.0.1',
        '--port',
        '0',
        '--no-web',
        // Channel-worker contracts, not host-load admission, are under
        // test here; keep a shared runner's load out of session creation.
        // ここで検証するのはチャネルワーカーの契約であり、ホスト負荷による受付制御
        // （load admission）ではない。共有 CI ランナーの負荷がセッション作成に影響しないようにする。
        '--no-load-admission',
        '--token',
        TOKEN,
        '--workspace',
        workspace,
        '--initialize-timeout-ms',
        String(ACP_INITIALIZE_TIMEOUT_MS),
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          QWEN_HOME: qwenHome,
          QWEN_RUNTIME_DIR: runtimeDir,
          QWEN_CODE_TRUSTED_FOLDERS_PATH: trustedFoldersPath,
          OPENAI_API_KEY: 'fake-key',
          OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
          OPENAI_MODEL: 'fake-model',
          QWEN_MODEL: 'fake-model',
        },
      },
    );
    const port = await waitForListening(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
    };

    const enable = await fetch(`${baseUrl}/workspace/channel`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ selection: { mode: 'all' } }),
    });
    const enabled = (await enable.json()) as {
      partial: boolean;
      state: ChannelControlState;
    };
    expect(enable.status).toBe(201);
    expect(enabled).toMatchObject({
      partial: true,
      state: {
        workers: [
          expect.objectContaining({
            workspaceCwd: workspace,
            state: 'running',
            channels: ['reachable'],
            startupFailures: [
              expect.objectContaining({
                channel: 'unreachable',
                phase: 'connect',
                code: 'ECONNREFUSED',
                message: expect.stringMatching(/\S/u),
              }),
            ],
          }),
        ],
      },
    });
    await primaryServer.waitForConnection(15_000);

    const controlResponse = await fetch(`${baseUrl}/workspace/channel`, {
      headers: authHeaders,
    });
    const control = (await controlResponse.json()) as ChannelControlState;
    expect(control.workers[0]?.startupFailures).toEqual(
      enabled.state.workers[0]?.startupFailures,
    );

    const statusResponse = await fetch(`${baseUrl}/daemon/status`, {
      headers: authHeaders,
    });
    const status = (await statusResponse.json()) as ChannelWorkersStatus;
    expect(status.runtime?.channelWorker).toMatchObject({
      state: 'running',
      channels: ['reachable'],
      startupFailures: [
        expect.objectContaining({
          channel: 'unreachable',
          phase: 'connect',
          code: 'ECONNREFUSED',
          message: expect.stringMatching(/\S/u),
        }),
      ],
    });
  }, 60_000);

  // 【補足】接続できないチャネルだけを設定した場合、有効化が全面失敗することを検証する。
  // - PUT 応答が 502（code='channel_worker_start_failed', rolledBack=true）で、試行した失敗内容が
  //   応答の startupFailures に含まれること
  // - ロールバック後の状態は無効（enabled=false）で、失敗情報を保持し続けない
  //   （JSON 全体に 'startupFailures' が含まれない）こと
  it('returns attempted failures on 502 and does not retain them after rollback', async () => {
    testRoot = realpathSync(
      mkdtempSync(path.join(tmpdir(), 'qwen-serve-channel-failed-')),
    );
    const qwenHome = path.join(testRoot, 'qwen-home');
    const runtimeDir = path.join(testRoot, 'runtime');
    const workspace = path.join(testRoot, 'workspace');
    mkdirSync(workspace);
    mkdirSync(runtimeDir);
    const unreachableWsUrl = await createClosedWebSocketUrl();

    const extensionDir = path.join(qwenHome, 'extensions');
    mkdirSync(extensionDir, { recursive: true });
    symlinkSync(
      path.join(REPO_ROOT, 'packages', 'channels', 'plugin-example'),
      path.join(extensionDir, 'qwen-channel-plugin-example'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    writeJson(path.join(qwenHome, 'settings.json'), {
      security: { folderTrust: { enabled: true } },
    });
    const trustedFoldersPath = path.join(qwenHome, 'trustedFolders.json');
    writeJson(trustedFoldersPath, { [workspace]: 'TRUST_FOLDER' });
    writeJson(path.join(workspace, '.qwen', 'settings.json'), {
      channels: {
        unreachable: {
          type: 'plugin-example',
          serverWsUrl: unreachableWsUrl,
          senderPolicy: 'open',
          sessionScope: 'user',
          cwd: workspace,
        },
      },
    });
    daemon = spawn(
      process.execPath,
      [
        CLI_BIN,
        'serve',
        '--hostname',
        '127.0.0.1',
        '--port',
        '0',
        '--no-web',
        // Channel-worker contracts, not host-load admission, are under
        // test here; keep a shared runner's load out of session creation.
        // ここで検証するのはチャネルワーカーの契約であり、ホスト負荷による受付制御
        // （load admission）ではない。共有 CI ランナーの負荷がセッション作成に影響しないようにする。
        '--no-load-admission',
        '--token',
        TOKEN,
        '--workspace',
        workspace,
        '--initialize-timeout-ms',
        String(ACP_INITIALIZE_TIMEOUT_MS),
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          QWEN_HOME: qwenHome,
          QWEN_RUNTIME_DIR: runtimeDir,
          QWEN_CODE_TRUSTED_FOLDERS_PATH: trustedFoldersPath,
          OPENAI_API_KEY: 'fake-key',
          OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
          OPENAI_MODEL: 'fake-model',
          QWEN_MODEL: 'fake-model',
        },
      },
    );
    const port = await waitForListening(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
    };

    const enable = await fetch(`${baseUrl}/workspace/channel`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ selection: { mode: 'all' } }),
    });
    const failed = (await enable.json()) as {
      code: string;
      rolledBack?: boolean;
      state: ChannelControlState;
      startupFailures?: ChannelStartupFailure[];
    };
    expect(enable.status).toBe(502);
    expect(failed).toMatchObject({
      code: 'channel_worker_start_failed',
      rolledBack: true,
      state: { enabled: false, workers: [] },
      startupFailures: [
        expect.objectContaining({
          workspaceCwd: workspace,
          channel: 'unreachable',
          phase: 'connect',
          code: 'ECONNREFUSED',
          message: expect.stringMatching(/\S/u),
        }),
      ],
    });

    const currentResponse = await fetch(`${baseUrl}/workspace/channel`, {
      headers: authHeaders,
    });
    const current = (await currentResponse.json()) as ChannelControlState;
    expect(current).toMatchObject({
      enabled: false,
      selection: null,
      transition: 'idle',
      workers: [],
    });
    expect(JSON.stringify(current)).not.toContain('startupFailures');
  }, 60_000);

  // 【補足】`--workspace` を 2 つ、`--channel` を 2 つ指定して起動すると、ワークスペースごとに
  // 別々のチャネルワーカーが起動し、それぞれのモックサーバーに接続して running になることを検証する
  // （マルチワークスペース対応）。
  it('starts real workers for primary and secondary workspaces', async () => {
    testRoot = realpathSync(
      mkdtempSync(path.join(tmpdir(), 'qwen-serve-channel-workers-')),
    );
    const qwenHome = path.join(testRoot, 'qwen-home');
    const runtimeDir = path.join(testRoot, 'runtime');
    const primaryWorkspace = path.join(testRoot, 'primary');
    const secondaryWorkspace = path.join(testRoot, 'secondary');
    mkdirSync(primaryWorkspace);
    mkdirSync(secondaryWorkspace);
    mkdirSync(runtimeDir);

    primaryServer = await createMockServer({ httpPort: 0, wsPort: 0 });
    secondaryServer = await createMockServer({ httpPort: 0, wsPort: 0 });

    const extensionDir = path.join(qwenHome, 'extensions');
    mkdirSync(extensionDir, { recursive: true });
    symlinkSync(
      path.join(REPO_ROOT, 'packages', 'channels', 'plugin-example'),
      path.join(extensionDir, 'qwen-channel-plugin-example'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    writeJson(path.join(qwenHome, 'settings.json'), {
      security: { folderTrust: { enabled: true } },
    });
    const trustedFoldersPath = path.join(qwenHome, 'trustedFolders.json');
    writeJson(trustedFoldersPath, {
      [primaryWorkspace]: 'TRUST_FOLDER',
      [secondaryWorkspace]: 'TRUST_FOLDER',
    });
    writeJson(path.join(primaryWorkspace, '.qwen', 'settings.json'), {
      channels: {
        primary: {
          type: 'plugin-example',
          serverWsUrl: primaryServer.wsUrl,
          senderPolicy: 'open',
          sessionScope: 'user',
          cwd: primaryWorkspace,
        },
      },
    });
    writeJson(path.join(secondaryWorkspace, '.qwen', 'settings.json'), {
      channels: {
        secondary: {
          type: 'plugin-example',
          serverWsUrl: secondaryServer.wsUrl,
          senderPolicy: 'open',
          sessionScope: 'user',
          cwd: secondaryWorkspace,
        },
      },
    });

    daemon = spawn(
      process.execPath,
      [
        CLI_BIN,
        'serve',
        '--hostname',
        '127.0.0.1',
        '--port',
        '0',
        '--no-web',
        // Channel-worker contracts, not host-load admission, are under
        // test here; keep a shared runner's load out of session creation.
        // ここで検証するのはチャネルワーカーの契約であり、ホスト負荷による受付制御
        // （load admission）ではない。共有 CI ランナーの負荷がセッション作成に影響しないようにする。
        '--no-load-admission',
        '--token',
        TOKEN,
        '--workspace',
        primaryWorkspace,
        '--workspace',
        secondaryWorkspace,
        '--channel',
        'primary',
        '--channel',
        'secondary',
        '--initialize-timeout-ms',
        String(ACP_INITIALIZE_TIMEOUT_MS),
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          QWEN_HOME: qwenHome,
          QWEN_RUNTIME_DIR: runtimeDir,
          QWEN_CODE_TRUSTED_FOLDERS_PATH: trustedFoldersPath,
          OPENAI_API_KEY: 'fake-key',
          OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
          OPENAI_MODEL: 'fake-model',
          QWEN_MODEL: 'fake-model',
        },
      },
    );

    const port = await waitForListening(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;
    await fetch(`${baseUrl}/health`);

    try {
      await Promise.all([
        primaryServer.waitForConnection(15_000),
        secondaryServer.waitForConnection(15_000),
      ]);
    } catch (error) {
      throw new Error(
        `workers did not connect (daemon exitCode=${daemon.exitCode}, signal=${daemon.signalCode})`,
        { cause: error },
      );
    }

    const status = await waitForRunningWorkers(baseUrl);
    expect(status.runtime?.channelWorkers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          workspaceCwd: primaryWorkspace,
          state: 'running',
          channels: ['primary'],
        }),
        expect.objectContaining({
          workspaceCwd: secondaryWorkspace,
          state: 'running',
          channels: ['secondary'],
        }),
      ]),
    );
    expect(daemon.exitCode).toBeNull();
  }, 45_000);

  // 【補足】`--channel` フラグなしで起動しても、各ワークスペースの settings.json に保存された
  // `serve.channels` からそれぞれのチャネルワーカーが復元されることを検証する。
  it("restores each workspace's own serve.channels on a flagless boot", async () => {
    testRoot = realpathSync(
      mkdtempSync(path.join(tmpdir(), 'qwen-serve-channel-restore-')),
    );
    const qwenHome = path.join(testRoot, 'qwen-home');
    const runtimeDir = path.join(testRoot, 'runtime');
    const primaryWorkspace = path.join(testRoot, 'primary');
    const secondaryWorkspace = path.join(testRoot, 'secondary');
    mkdirSync(primaryWorkspace);
    mkdirSync(secondaryWorkspace);
    mkdirSync(runtimeDir);

    primaryServer = await createMockServer({ httpPort: 0, wsPort: 0 });
    secondaryServer = await createMockServer({ httpPort: 0, wsPort: 0 });

    const extensionDir = path.join(qwenHome, 'extensions');
    mkdirSync(extensionDir, { recursive: true });
    symlinkSync(
      path.join(REPO_ROOT, 'packages', 'channels', 'plugin-example'),
      path.join(extensionDir, 'qwen-channel-plugin-example'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    writeJson(path.join(qwenHome, 'settings.json'), {
      security: { folderTrust: { enabled: true } },
    });
    const trustedFoldersPath = path.join(qwenHome, 'trustedFolders.json');
    writeJson(trustedFoldersPath, {
      [primaryWorkspace]: 'TRUST_FOLDER',
      [secondaryWorkspace]: 'TRUST_FOLDER',
    });
    // Each workspace asks for its own channel the way the management API
    // persists it, and the daemon starts with no --channel at all.
    // 各ワークスペースは管理 API が永続化するのと同じ形式で自分のチャネルを要求しておき、
    // daemon は --channel を一切付けずに起動する。
    writeJson(path.join(primaryWorkspace, '.qwen', 'settings.json'), {
      channels: {
        primary: {
          type: 'plugin-example',
          serverWsUrl: primaryServer.wsUrl,
          senderPolicy: 'open',
          sessionScope: 'user',
          cwd: primaryWorkspace,
        },
      },
      serve: { channels: ['primary'] },
    });
    writeJson(path.join(secondaryWorkspace, '.qwen', 'settings.json'), {
      channels: {
        secondary: {
          type: 'plugin-example',
          serverWsUrl: secondaryServer.wsUrl,
          senderPolicy: 'open',
          sessionScope: 'user',
          cwd: secondaryWorkspace,
        },
      },
      serve: { channels: ['secondary'] },
    });

    daemon = spawn(
      process.execPath,
      [
        CLI_BIN,
        'serve',
        '--hostname',
        '127.0.0.1',
        '--port',
        '0',
        '--no-web',
        // Channel-worker contracts, not host-load admission, are under
        // test here; keep a shared runner's load out of session creation.
        // ここで検証するのはチャネルワーカーの契約であり、ホスト負荷による受付制御
        // （load admission）ではない。共有 CI ランナーの負荷がセッション作成に影響しないようにする。
        '--no-load-admission',
        '--token',
        TOKEN,
        '--workspace',
        primaryWorkspace,
        '--workspace',
        secondaryWorkspace,
        '--initialize-timeout-ms',
        String(ACP_INITIALIZE_TIMEOUT_MS),
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          QWEN_HOME: qwenHome,
          QWEN_RUNTIME_DIR: runtimeDir,
          QWEN_CODE_TRUSTED_FOLDERS_PATH: trustedFoldersPath,
          OPENAI_API_KEY: 'fake-key',
          OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
          OPENAI_MODEL: 'fake-model',
          QWEN_MODEL: 'fake-model',
        },
      },
    );

    const port = await waitForListening(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;
    await fetch(`${baseUrl}/health`);

    try {
      await Promise.all([
        primaryServer.waitForConnection(15_000),
        secondaryServer.waitForConnection(15_000),
      ]);
    } catch (error) {
      throw new Error(
        `restored workers did not connect (daemon exitCode=${daemon.exitCode}, signal=${daemon.signalCode})`,
        { cause: error },
      );
    }

    const status = await waitForRunningWorkers(baseUrl);
    expect(status.runtime?.channelWorkers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          workspaceCwd: primaryWorkspace,
          state: 'running',
          channels: ['primary'],
        }),
        expect.objectContaining({
          workspaceCwd: secondaryWorkspace,
          state: 'running',
          channels: ['secondary'],
        }),
      ]),
    );
    expect(daemon.exitCode).toBeNull();
  }, 45_000);
  // 【補足】起動後に `POST /workspaces` で追加登録したワークスペースについても、その
  // settings.json の `serve.channels` からチャネルワーカーが起動することを検証する。
  it('restores a workspace registered after boot from its own serve.channels', async () => {
    testRoot = realpathSync(
      mkdtempSync(path.join(tmpdir(), 'qwen-serve-channel-late-')),
    );
    const qwenHome = path.join(testRoot, 'qwen-home');
    const runtimeDir = path.join(testRoot, 'runtime');
    const primaryWorkspace = path.join(testRoot, 'primary');
    const secondaryWorkspace = path.join(testRoot, 'secondary');
    mkdirSync(primaryWorkspace);
    mkdirSync(secondaryWorkspace);
    mkdirSync(runtimeDir);

    secondaryServer = await createMockServer({ httpPort: 0, wsPort: 0 });

    const extensionDir = path.join(qwenHome, 'extensions');
    mkdirSync(extensionDir, { recursive: true });
    symlinkSync(
      path.join(REPO_ROOT, 'packages', 'channels', 'plugin-example'),
      path.join(extensionDir, 'qwen-channel-plugin-example'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    writeJson(path.join(qwenHome, 'settings.json'), {
      security: { folderTrust: { enabled: true } },
    });
    const trustedFoldersPath = path.join(qwenHome, 'trustedFolders.json');
    writeJson(trustedFoldersPath, {
      [primaryWorkspace]: 'TRUST_FOLDER',
      [secondaryWorkspace]: 'TRUST_FOLDER',
    });
    // The daemon boots knowing only the primary workspace, which hosts no
    // channels at all; the secondary workspace arrives through the API.
    // daemon はチャネルを持たない primary ワークスペースだけを知った状態で起動し、
    // secondary ワークスペースは後から API 経由で追加される。
    writeJson(path.join(secondaryWorkspace, '.qwen', 'settings.json'), {
      channels: {
        late: {
          type: 'plugin-example',
          serverWsUrl: secondaryServer.wsUrl,
          senderPolicy: 'open',
          sessionScope: 'user',
          cwd: secondaryWorkspace,
        },
      },
      serve: { channels: ['late'] },
    });

    daemon = spawn(
      process.execPath,
      [
        CLI_BIN,
        'serve',
        '--hostname',
        '127.0.0.1',
        '--port',
        '0',
        '--no-web',
        // Channel-worker contracts, not host-load admission, are under
        // test here; keep a shared runner's load out of session creation.
        // ここで検証するのはチャネルワーカーの契約であり、ホスト負荷による受付制御
        // （load admission）ではない。共有 CI ランナーの負荷がセッション作成に影響しないようにする。
        '--no-load-admission',
        '--token',
        TOKEN,
        '--workspace',
        primaryWorkspace,
        '--initialize-timeout-ms',
        String(ACP_INITIALIZE_TIMEOUT_MS),
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          QWEN_HOME: qwenHome,
          QWEN_RUNTIME_DIR: runtimeDir,
          QWEN_CODE_TRUSTED_FOLDERS_PATH: trustedFoldersPath,
          OPENAI_API_KEY: 'fake-key',
          OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
          OPENAI_MODEL: 'fake-model',
          QWEN_MODEL: 'fake-model',
        },
      },
    );

    const port = await waitForListening(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;
    await fetch(`${baseUrl}/health`);

    const registered = await fetch(`${baseUrl}/workspaces`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ cwd: secondaryWorkspace }),
    });
    expect(registered.status).toBe(201);

    try {
      await secondaryServer.waitForConnection(15_000);
    } catch (error) {
      throw new Error(
        `late workspace worker did not connect (daemon exitCode=${daemon.exitCode}, signal=${daemon.signalCode})`,
        { cause: error },
      );
    }

    const status = await waitForRunningWorkers(baseUrl, 1);
    expect(status.runtime?.channelWorkers).toEqual([
      expect.objectContaining({
        workspaceCwd: secondaryWorkspace,
        state: 'running',
        channels: ['late'],
      }),
    ]);
    expect(daemon.exitCode).toBeNull();
  }, 45_000);
});
