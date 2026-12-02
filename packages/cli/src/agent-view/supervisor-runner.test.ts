/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./supervisor-runner.ts（Agent View の supervisor 常駐プロセスの
// 起動・接続・サーバー実行ループ）の単体テスト。
// - クライアント側: connectExistingAgentViewSupervisor() / ensureAgentViewSupervisor() が
//   既存 supervisor への接続、子プロセス起動（spawnProcess を差し替えて実プロセスは起動しない）、
//   起動失敗時の即時 reject、各 RPC メソッドのパラメーター変換を正しく行うかを検証する。
// - サーバー側: runAgentViewSupervisor() を同じテストプロセス内で実際に動かし、shutdown RPC や
//   休止（hibernation）による自動終了、ストアのメタデータ（supervisor-store.ts）の扱いを検証する。
// - 偽 supervisor は本物のソケットサーバー（./supervisor-server.ts の createAgentViewSupervisorServer）に
//   テスト用ハンドラーを渡して作るため、IPC（Unix ドメインソケット上の JSON 行プロトコル）は実物を通る。
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { callAgentViewSupervisor } from './supervisor-client.js';
import { getAgentViewSupervisorSocketPath } from './supervisor-process.js';
import {
  connectExistingAgentViewSupervisor,
  INTERNAL_AGENT_VIEW_SUPERVISOR_ARG,
  ensureAgentViewSupervisor,
  runAgentViewSupervisor,
  type RunAgentViewSupervisorOptions,
} from './supervisor-runner.js';
import type {
  AgentViewSupervisorHandler,
  AgentViewSupervisorServerHandle,
} from './supervisor-server.js';
import { createAgentViewSupervisorServer } from './supervisor-server.js';
import {
  readAgentViewSupervisor,
  writeAgentViewSupervisor,
  writeAgentViewSessionState,
} from './supervisor-store.js';

// 【補足】各テストで作った一時ディレクトリ・ソケットサーバー・supervisor を記録しておき、
// afterEach でまとめて後片付けする。supervisor を先に止めてからディレクトリを消す順序が重要
// （止める前に消すとソケットやストアファイルが消えて終了処理が失敗するため）。
const cleanupDirs: string[] = [];
const cleanupServers: AgentViewSupervisorServerHandle[] = [];
const cleanupSupervisors: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanupSupervisors.splice(0).map((cleanup) => cleanup()));
  await Promise.allSettled(
    cleanupServers.splice(0).map((server) => server.close()),
  );
  await Promise.all(
    cleanupDirs
      .splice(0)
      .map((entry) => fs.rm(entry, { recursive: true, force: true })),
  );
});

describe('Agent View supervisor runner', () => {
  // 【補足】ソケットに誰も待ち受けていない場合、connectExisting は起動を試みず undefined を返すこと。
  it('returns undefined when no existing supervisor is reachable', async () => {
    const { globalDir } = await makeSupervisorPath();

    await expect(
      connectExistingAgentViewSupervisor({ globalDir }),
    ).resolves.toBeUndefined();
  });

  // 【補足】既に supervisor が待ち受けている場合はハンドルを返すこと。自分で起動していないので
  // startedProcess は undefined になり、status() は IPC 経由で偽ハンドラーの値を返す。
  it('connects to an existing supervisor handle', async () => {
    const { globalDir, socketPath } = await makeSupervisorPath();
    const server = createFakeSupervisor(socketPath, {
      status: () => ({ state: 'ready' }),
      list: () => [],
      shutdown: () => ({ shuttingDown: true }),
    });
    await server.listen();
    cleanupServers.push(server);

    const handle = await connectExistingAgentViewSupervisor({ globalDir });

    expect(handle).toBeDefined();
    if (!handle) throw new Error('Expected existing supervisor handle.');
    expect(handle.socketPath).toBe(socketPath);
    expect(handle.startedProcess).toBeUndefined();
    await expect(handle.status()).resolves.toEqual({ state: 'ready' });
  });

  // 【補足】ensureAgentViewSupervisor の高速経路: 既存 supervisor に到達できれば spawnProcess を
  // 一度も呼ばずに接続すること（不要な二重起動を防ぐ）。
  it('connects to an existing supervisor without spawning a process', async () => {
    const { globalDir, socketPath } = await makeSupervisorPath();
    const server = createFakeSupervisor(socketPath, {
      status: () => ({ state: 'ready' }),
      list: () => [],
      shutdown: () => ({ shuttingDown: true }),
    });
    await server.listen();
    cleanupServers.push(server);
    const spawnProcess = vi.fn(() => createFakeProcess());

    const handle = await ensureAgentViewSupervisor({
      globalDir,
      spawnProcess,
    });

    expect(spawnProcess).not.toHaveBeenCalled();
    expect(handle.socketPath).toBe(socketPath);
    expect(handle.startedProcess).toBeUndefined();
    await expect(handle.status()).resolves.toEqual({ state: 'ready' });
  });

  // 【補足】supervisor がいない場合の起動経路。注入した spawnProcess が内部フラグ
  // INTERNAL_AGENT_VIEW_SUPERVISOR_ARG だけを引数に呼ばれ、unref()（親プロセスの終了を妨げない）が
  // 呼ばれ、ソケットが応答するまで待ってから startedProcess 付きのハンドルを返すことを検証する。
  // spawnProcess の中でサーバーの listen を始めることで「起動後しばらくして準備完了になる」状況を再現している。
  it('spawns through the injected process factory and waits for readiness', async () => {
    const { globalDir, socketPath } = await makeSupervisorPath();
    const startedProcess = createFakeProcess();
    const server = createFakeSupervisor(socketPath, {
      status: () => ({ state: 'spawned' }),
      list: () => [],
      shutdown: () => ({ shuttingDown: true }),
    });
    const spawnProcess = vi.fn((args: readonly string[]) => {
      expect(args).toEqual([INTERNAL_AGENT_VIEW_SUPERVISOR_ARG]);
      void server.listen();
      cleanupServers.push(server);
      return startedProcess;
    });

    const handle = await ensureAgentViewSupervisor({
      globalDir,
      spawnProcess,
    });

    expect(spawnProcess).toHaveBeenCalledOnce();
    expect(startedProcess.unref).toHaveBeenCalledOnce();
    expect(handle.socketPath).toBe(socketPath);
    expect(handle.startedProcess).toBe(startedProcess);
    await expect(handle.status()).resolves.toEqual({ state: 'spawned' });
  });

  // 【補足】起動した子プロセスが 'error' イベントを出したら、準備完了待ち（最大約 30 秒）を待たずに
  // そのエラーで即座に reject すること。setImmediate で spawn 直後の非同期発火を再現している。
  it('rejects promptly when the spawned supervisor emits an error', async () => {
    const { globalDir } = await makeSupervisorPath();
    const startedProcess = createFakeProcess();
    const spawnError = new Error('spawn failed');

    const result = ensureAgentViewSupervisor({
      globalDir,
      spawnProcess: vi.fn(() => {
        setImmediate(() => startedProcess.emit('error', spawnError));
        return startedProcess;
      }),
    });

    await expect(result).rejects.toThrow('spawn failed');
    expect(startedProcess.unref).toHaveBeenCalledOnce();
  });

  // 【補足】子プロセスが準備完了前に終了（exit code 1）した場合も即座に reject し、
  // 終了コードを含むメッセージ（formatSupervisorStartupExit）になること。
  it('rejects promptly when the spawned supervisor exits before readiness', async () => {
    const { globalDir } = await makeSupervisorPath();
    const startedProcess = createFakeProcess();

    const result = ensureAgentViewSupervisor({
      globalDir,
      spawnProcess: vi.fn(() => {
        setImmediate(() => startedProcess.emit('exit', 1, null));
        return startedProcess;
      }),
    });

    await expect(result).rejects.toThrow(
      'Agent View supervisor exited before becoming ready with code 1.',
    );
    expect(startedProcess.unref).toHaveBeenCalledOnce();
  });

  // 【補足】クライアントハンドルの全メソッドが、対応する op 名と期待どおりのパラメーター形で
  // サーバー側ハンドラーに届くことを網羅的に検証する（createSupervisorHandle の薄いラッパーの検証）。
  // 特に次の変換に注意:
  // - list(cwd) → { cwd }、respawn() 引数なし → { all: true }、pin(id) → pinned を含めない
  // - shutdown(true) → { keepWorkers: true }
  // - subscribe はストリーミング接続で、サーバーが書いた 'changed' イベントがコールバックに届く
  // 最後の shutdown(false) で handler.shutdown が 1 回のままなのは、サーバーのゲート
  // （supervisor-server.ts の SupervisorOperationGate）が 2 回目以降の shutdown を最初の Promise に
  // まとめるため。`satisfies` は「型に適合するか検査しつつ、変数の型は vi.fn の具体型のまま残す」
  // TypeScript の構文（Java のキャストと違い型を広げない）で、handler.status.mockClear() などを使えるようにしている。
  it('routes handle status/list/dispatch/shutdown calls through IPC', async () => {
    const { globalDir, socketPath } = await makeSupervisorPath();
    const handler = {
      status: vi.fn(() => ({ state: 'ok' })),
      list: vi.fn(() => [{ sessionId: 'session-1' }]),
      subscribe: vi.fn((_params, socket: import('node:net').Socket) => {
        socket.write(
          `${JSON.stringify({
            id: 'subscription',
            ok: true,
            result: { subscribed: true },
          })}\n`,
        );
        socket.write(
          `${JSON.stringify({
            type: 'changed',
            at: '2026-07-17T00:00:00.000Z',
          })}\n`,
        );
      }),
      dispatch: vi.fn(() => ({ sessionId: 'session-2' })),
      adopt: vi.fn(() => ({ sessionId: 'session-2', adopted: true })),
      peek: vi.fn(() => ({ sessionId: 'session-3' })),
      send: vi.fn(() => ({ sent: true })),
      answer: vi.fn(() => ({ answered: true })),
      logs: vi.fn(() => ({ logs: ['line-1'] })),
      stop: vi.fn(() => ({ stopped: true })),
      kill: vi.fn(() => ({ killed: true })),
      remove: vi.fn(() => ({ removed: true })),
      respawn: vi.fn(() => ({ respawned: true })),
      pin: vi.fn(() => ({ sessionId: 'session-3', pinned: true })),
      rename: vi.fn(() => ({
        sessionId: 'session-3',
        displayName: 'Build Fix',
      })),
      shutdown: vi.fn(() => ({ shuttingDown: true })),
    } satisfies AgentViewSupervisorHandler;
    const server = createFakeSupervisor(socketPath, handler);
    await server.listen();
    cleanupServers.push(server);

    const handle = await ensureAgentViewSupervisor({
      globalDir,
      spawnProcess: vi.fn(() => createFakeProcess()),
    });
    handler.status.mockClear();

    await expect(handle.status()).resolves.toEqual({ state: 'ok' });
    expect(handler.status).toHaveBeenCalledWith(undefined);

    await expect(handle.list('/workspace/project')).resolves.toEqual([
      { sessionId: 'session-1' },
    ]);
    expect(handler.list).toHaveBeenCalledWith({ cwd: '/workspace/project' });

    const eventCallback = vi.fn();
    const subscription = handle.subscribe(eventCallback);
    await waitFor(() => handler.subscribe.mock.calls.length === 1);
    await waitFor(() => eventCallback.mock.calls.length === 1);
    expect(eventCallback).toHaveBeenCalledWith({
      type: 'changed',
      at: '2026-07-17T00:00:00.000Z',
    });
    subscription.dispose();

    await expect(
      handle.dispatch('write tests', '/workspace/project'),
    ).resolves.toEqual({ sessionId: 'session-2' });
    expect(handler.dispatch).toHaveBeenCalledWith({
      prompt: 'write tests',
      cwd: '/workspace/project',
    });

    await expect(
      handle.adopt({
        sessionId: 'session-2',
        projectCwd: '/workspace/project',
        activeCwd: '/workspace/project',
        approvalMode: 'default',
        terminal: { columns: 80, rows: 24 },
      }),
    ).resolves.toEqual({ sessionId: 'session-2', adopted: true });
    expect(handler.adopt).toHaveBeenCalledWith({
      sessionId: 'session-2',
      projectCwd: '/workspace/project',
      activeCwd: '/workspace/project',
      approvalMode: 'default',
      terminal: { columns: 80, rows: 24 },
    });

    await expect(handle.peek('session-3')).resolves.toEqual({
      sessionId: 'session-3',
    });
    expect(handler.peek).toHaveBeenCalledWith({ sessionId: 'session-3' });

    await expect(handle.send('session-3', 'next')).resolves.toEqual({
      sent: true,
    });
    expect(handler.send).toHaveBeenCalledWith({
      sessionId: 'session-3',
      text: 'next',
    });

    await expect(handle.answer('session-3', 'yes')).resolves.toEqual({
      answered: true,
    });
    expect(handler.answer).toHaveBeenCalledWith({
      sessionId: 'session-3',
      text: 'yes',
    });

    await expect(handle.logs('session-3')).resolves.toEqual({
      logs: ['line-1'],
    });
    expect(handler.logs).toHaveBeenCalledWith({ sessionId: 'session-3' });

    await expect(handle.stop('session-3')).resolves.toEqual({
      stopped: true,
    });
    expect(handler.stop).toHaveBeenCalledWith({ sessionId: 'session-3' });

    await expect(handle.kill('session-3')).resolves.toEqual({
      killed: true,
    });
    expect(handler.kill).toHaveBeenCalledWith({ sessionId: 'session-3' });

    await expect(handle.remove('session-3')).resolves.toEqual({
      removed: true,
    });
    expect(handler.remove).toHaveBeenCalledWith({ sessionId: 'session-3' });

    await expect(handle.respawn('session-3')).resolves.toEqual({
      respawned: true,
    });
    expect(handler.respawn).toHaveBeenCalledWith({ sessionId: 'session-3' });

    await expect(handle.respawn()).resolves.toEqual({ respawned: true });
    expect(handler.respawn).toHaveBeenCalledWith({ all: true });

    await expect(handle.pin('session-3')).resolves.toEqual({
      sessionId: 'session-3',
      pinned: true,
    });
    expect(handler.pin).toHaveBeenCalledWith({ sessionId: 'session-3' });

    await expect(handle.pin('session-3', false)).resolves.toEqual({
      sessionId: 'session-3',
      pinned: true,
    });
    expect(handler.pin).toHaveBeenCalledWith({
      sessionId: 'session-3',
      pinned: false,
    });

    await expect(handle.rename('session-3', 'Build Fix')).resolves.toEqual({
      sessionId: 'session-3',
      displayName: 'Build Fix',
    });
    expect(handler.rename).toHaveBeenCalledWith({
      sessionId: 'session-3',
      displayName: 'Build Fix',
    });

    await expect(handle.shutdown(true)).resolves.toEqual({
      shuttingDown: true,
    });
    expect(handler.shutdown).toHaveBeenCalledWith({ keepWorkers: true });

    await expect(handle.shutdown(false)).resolves.toEqual({
      shuttingDown: true,
    });
    expect(handler.shutdown).toHaveBeenCalledOnce();
  });

  // 【補足】runAgentViewSupervisor を実際に動かすテスト。起動時にストアへ pid・ソケットパス・
  // 認証トークン・プロトコル版が書き出され、shutdown RPC で実行ループが終了しソケットが閉じることを検証する。
  // 終了後もメタデータは消されずに残る（runner は終了時にメタデータを削除しない）ことも確認している。
  it('closes the supervisor server when shutdown is requested', async () => {
    const { globalDir, socketPath } = await makeSupervisorPath();
    const { supervisorPromise, authToken } = await runTestSupervisor({
      globalDir,
    });
    await expect(readAgentViewSupervisor({ globalDir })).resolves.toMatchObject(
      {
        pid: process.pid,
        socketPath,
        authToken: expect.any(String),
        protocolVersion: 1,
      },
    );
    await expect(
      callAgentViewSupervisor(socketPath, 'shutdown', undefined, {
        authToken,
      }),
    ).resolves.toEqual({
      shuttingDown: true,
      workersStopped: 0,
    });
    await supervisorPromise;

    await expectSupervisorUnreachable(socketPath, authToken);
    await expect(readAgentViewSupervisor({ globalDir })).resolves.toMatchObject(
      {
        pid: process.pid,
        authToken,
      },
    );
  });

  // 【補足】稼働中に別の（後継の）supervisor がメタデータを上書きした場合、古い supervisor の
  // 終了処理がその新しいメタデータを消したり書き戻したりしないことを検証する。
  // 消してしまうとクライアントが後継の supervisor を発見できなくなる。
  it('does not remove metadata written by a replacement supervisor', async () => {
    const { globalDir, socketPath } = await makeSupervisorPath();
    const { supervisorPromise, authToken } = await runTestSupervisor({
      globalDir,
    });
    const replacement = {
      schemaVersion: 1 as const,
      pid: process.pid + 1,
      socketPath: `${socketPath}.replacement`,
      authToken: 'replacement-token',
      startedAt: '2026-08-20T00:00:00.000Z',
      updatedAt: '2026-08-20T00:00:00.000Z',
      protocolVersion: 1,
    };
    await writeAgentViewSupervisor(replacement, { globalDir });
    await callAgentViewSupervisor(socketPath, 'shutdown', undefined, {
      authToken,
    });
    await supervisorPromise;

    await expect(readAgentViewSupervisor({ globalDir })).resolves.toEqual(
      replacement,
    );
  });

  // 【補足】定期メンテナンス（maintenanceIntervalMs ごとの tickIdleHibernation）が、
  // 管理対象セッションが休止（hibernated）状態のものしかないと判断したら supervisor が自動終了することを検証する。
  // autoExitGraceMs: 0 で猶予なしにし、間隔 10ms で素早く判定させている。
  it('auto-exits when maintenance sees only hibernated managed sessions', async () => {
    const { globalDir, socketPath } = await makeSupervisorPath();
    const { supervisorPromise, authToken } = await runTestSupervisor({
      globalDir,
      maintenanceIntervalMs: 10,
      hibernationPolicy: { autoExitGraceMs: 0 },
    });

    await writeHibernatedSessionForTest(globalDir, 'session-1');
    await supervisorPromise;

    await expectSupervisorUnreachable(socketPath, authToken);
  });
});

// 【補足】テスト用に runAgentViewSupervisor をこのプロセス内で起動し、ソケットが応答するまで待つ。
// 戻り値の supervisorPromise は実行ループの終了で解決する。後片付け関数は、まだ終わっていなければ
// shutdown RPC を（認証トークンをストアから読み直して）送り続け、終了を確認してから戻る。
async function runTestSupervisor(
  options: RunAgentViewSupervisorOptions & { globalDir: string },
): Promise<{
  supervisorPromise: Promise<void>;
  authToken: string | undefined;
}> {
  const socketPath = getAgentViewSupervisorSocketPath(options);
  const supervisorPromise = runAgentViewSupervisor(options);
  let settled = false;
  let authToken: string | undefined = undefined;
  // Observe startup failures immediately; cleanup still awaits the original
  // promise so errors are reported before its directory can be removed.
  //
  // 日本語
  // 起動時の失敗をすぐ監視する。後片付けでも元の Promise を待つため、
  // ディレクトリを削除する前にエラーを報告できる。
  void supervisorPromise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  cleanupSupervisors.push(async () => {
    await vi.waitFor(
      async () => {
        if (settled) return;
        await callAgentViewSupervisor(socketPath, 'shutdown', undefined, {
          authToken: authToken ?? (await readAuthToken(options.globalDir)),
          timeoutMs: 100,
        });
      },
      { timeout: 10_000, interval: 25 },
    );
    await supervisorPromise;
  });
  authToken = await waitForSupervisor(socketPath, options.globalDir);
  return { supervisorPromise, authToken };
}

function createFakeSupervisor(
  socketPath: string,
  handler: AgentViewSupervisorHandler,
): AgentViewSupervisorServerHandle {
  return createAgentViewSupervisorServer(handler, { socketPath });
}

// 【補足】ChildProcess の代用品。EventEmitter に unref だけを足したもので、テストから
// emit('error') / emit('exit') を発火して起動失敗を再現できる。`as unknown as` は
// 型を無理やり変換する二段キャスト（Java の強制キャストに近いが、実行時チェックは一切ない）。
function createFakeProcess(): ChildProcess {
  return Object.assign(new EventEmitter(), {
    unref: vi.fn(),
  }) as unknown as ChildProcess;
}

async function makeSupervisorPath(): Promise<{
  globalDir: string;
  socketPath: string;
}> {
  const globalDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'qwen-agent-view-runner-'),
  );
  cleanupDirs.push(globalDir);
  return {
    globalDir,
    socketPath: getAgentViewSupervisorSocketPath({
      globalDir,
      platform: process.platform,
    }),
  };
}

// 【補足】休止（processState: 'hibernated'）状態の管理対象セッションのレコードをストアに直接書く。
// 自動終了テストで「休止中セッションしかない」状況を作るために使う。
async function writeHibernatedSessionForTest(
  globalDir: string,
  sessionId: string,
): Promise<void> {
  await writeAgentViewSessionState(
    {
      schemaVersion: 1,
      sessionId,
      ownership: 'managed',
      sessionState: 'idle',
      processState: 'hibernated',
      attachState: 'detached',
      projectCwd: globalDir,
      originalCwd: globalDir,
      activeCwd: globalDir,
      createdAt: '2026-07-17T00:00:00.000Z',
      updatedAt: '2026-07-17T00:00:00.000Z',
      worktree: { mode: 'none' },
    },
    { globalDir },
  );
}

async function waitForSupervisor(
  socketPath: string,
  globalDir: string,
): Promise<string | undefined> {
  return vi.waitFor(
    async () => {
      const authToken = await readAuthToken(globalDir);
      await callAgentViewSupervisor(socketPath, 'status', undefined, {
        authToken,
        timeoutMs: 100,
      });
      return authToken;
    },
    { timeout: 5_000, interval: 25 },
  );
}

async function readAuthToken(globalDir: string): Promise<string | undefined> {
  return (await readAgentViewSupervisor({ globalDir }))?.authToken;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for supervisor runner test condition.');
}

// 【補足】status RPC が失敗する（＝ソケットが閉じた）まで最大 20 回（約 0.5 秒）再試行する。
// 一度でも失敗すれば到達不能とみなして戻り、最後まで成功し続けたらテスト失敗にする。
async function expectSupervisorUnreachable(
  socketPath: string,
  authToken: string | undefined,
): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      await callAgentViewSupervisor(socketPath, 'status', undefined, {
        authToken,
        timeoutMs: 100,
      });
    } catch {
      return;
    }
    await delay(25);
  }
  throw new Error('Expected test supervisor to stop accepting connections.');
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
