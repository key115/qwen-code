/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import type { Socket } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { Duplex } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_AGENT_VIEW_ATTACH_LEASE_TTL_MS } from './attach-lease.js';
import { AGENT_VIEW_PROTOCOL_VERSION } from './protocol.js';
import type {
  AgentViewLaunchFile,
  AgentViewSessionStateFile,
  AgentViewWorkerFile,
} from './protocol.js';
import {
  createAgentViewSupervisorHandler,
  getAgentViewSupervisorSocketPath,
} from './supervisor-process.js';
import {
  clearAgentViewWorkerPids,
  getAgentViewSessionPaths,
  readAgentViewActivity,
  readAgentViewLaunch,
  readAgentViewRoster,
  readAgentViewSessionState,
  readAgentViewWorker,
  upsertAgentViewRosterEntry,
  writeAgentViewActivity,
  writeAgentViewLaunch,
  writeAgentViewWorker,
  writeAgentViewSessionState,
} from './supervisor-store.js';
import * as supervisorStore from './supervisor-store.js';
import type {
  AgentViewPtyHostExit,
  AgentViewPtyHostHandle,
} from './pty-host.js';
import { BoundedOutputRing } from './pty-host.js';
import { createAgentViewPtyHostServer } from './pty-host-process.js';

// 【補足】このファイルの役割: ./supervisor-process.ts の createAgentViewSupervisorHandler()
// （Agent View supervisor のハンドラー本体）と getAgentViewSupervisorSocketPath() の単体テスト。
// - 実プロセスは起動しない。launchPtyHost を差し替え、下部の fakePtyHost()（PTY ホストの偽物）を返すことで、
//   dispatch / adopt / attachStream / send / answer / stop / kill / respawn / remove / shutdown などの
//   状態遷移を、一時ディレクトリ上の本物のストア（./supervisor-store.ts の JSON ファイル）で検証する。
// - ワーカーからの通知は handler.workerEvent()、ワーカーへの指示の取得は handler.workerControl() を
//   テストから直接呼んで再現する（本来は ./worker-sideband.ts 経由のサイドバンド通信）。
// - 「デーモン再起動」は同じ globalDir で新しいハンドラーを作り直すことで再現する（状態はディスクから復元される）。
// - 競合状態（race）の検証では vi.spyOn でストア関数を差し替え、Promise のゲートで処理の途中に割り込む。
// - 多くのテストが「fail-closed（不確かなら危険な操作をしない）」を確認している。例: 本人確認できない PID には
//   シグナルを送らない、古いトークンのワーカー要求は拒否する。
describe('Agent View supervisor process helpers', () => {
  // 【補足】Unix 系では、ストア配下の daemon/supervisor.sock という固定パスになること
  // （クライアントとサーバーが同じ計算で同じソケットを見つけられる必要があるため）。
  it('computes a stable Unix socket path under the Agent View store', () => {
    const globalDir = path.join(os.tmpdir(), 'qwen-agent-view-paths');

    expect(
      getAgentViewSupervisorSocketPath({
        globalDir,
        platform: 'linux',
      }),
    ).toBe(path.join(globalDir, 'daemon', 'supervisor.sock'));
  });

  // 【補足】Unix ドメインソケットのパスには長さ制限（Linux で約 108 バイト）がある。ストアのパスが長すぎる場合は
  // ランタイムディレクトリ配下の短いパス（100 バイト未満）に切り替わることを検証する。
  it('falls back to a short runtime socket path when the store path is long', () => {
    const runtimeDir = os.tmpdir();
    const socketPath = getAgentViewSupervisorSocketPath({
      globalDir: path.join(runtimeDir, 'a'.repeat(140)),
      platform: 'linux',
      runtimeDir,
    });

    expect(path.dirname(socketPath)).toEqual(
      expect.stringMatching(
        new RegExp(`^${escapeRegExp(runtimeDir)}${escapeRegExp(path.sep)}`),
      ),
    );
    expect(path.basename(socketPath)).toMatch(/^[a-z0-9-]+\.sock$/);
    expect(Buffer.byteLength(socketPath)).toBeLessThan(100);
  });

  // 【補足】フォールバック先は /tmp 直下ではなく、ユーザーごとの専用ディレクトリ（qwen-agent-view-<uid>）になること。
  // 共有の /tmp で他ユーザーとソケットが衝突したり乗っ取られたりするのを防ぐ。uid が取れない環境（Windows）ではハッシュ名。
  it('uses a private runtime fallback directory by default', () => {
    const runtimeDir = '/tmp';
    const socketPath = getAgentViewSupervisorSocketPath({
      globalDir: path.join(runtimeDir, 'a'.repeat(140)),
      platform: 'linux',
      runtimeDir,
    });
    if (process.getuid === undefined) {
      expect(path.basename(path.dirname(socketPath))).toMatch(
        /^qwen-agent-view-[a-f0-9]{12}$/,
      );
    } else {
      expect(path.dirname(socketPath)).toBe(
        path.join(runtimeDir, `qwen-agent-view-${process.getuid()}`),
      );
    }
    expect(path.basename(socketPath)).toMatch(/^[a-z0-9-]+\.sock$/);
    expect(Buffer.byteLength(socketPath)).toBeLessThan(100);
  });

  // 【補足】ランタイムディレクトリ自体も長い場合は、さらに短い形式（qav-<uid>/<12 桁ハッシュ>.sock）に切り替わること。
  it('uses the compact runtime tier when the fallback path is too long', () => {
    const runtimeDir = path.join('/tmp', 'r'.repeat(50));
    const socketPath = getAgentViewSupervisorSocketPath({
      globalDir: path.join(runtimeDir, 'a'.repeat(60)),
      platform: 'linux',
      runtimeDir,
    });

    const uid = process.getuid?.();
    if (uid === undefined) {
      expect(path.basename(path.dirname(socketPath))).toMatch(
        /^qav-[a-f0-9]{8}$/,
      );
    } else {
      expect(path.dirname(socketPath)).toBe(
        path.join(runtimeDir, `qav-${uid}`),
      );
    }
    expect(path.basename(socketPath)).toMatch(/^[a-f0-9]{12}\.sock$/);
    expect(Buffer.byteLength(socketPath)).toBeLessThan(100);
  });

  // 【補足】Windows ではファイルパスではなく名前付きパイプ（\\.\pipe\...）を使うこと。
  it('computes a Windows named pipe path', () => {
    expect(
      getAgentViewSupervisorSocketPath({
        globalDir: 'C:\\Users\\test\\.qwen',
        platform: 'win32',
      }),
    ).toMatch(/^\\\\\.\\pipe\\qwen-agent-view-[a-f0-9]{12}$/);
  });

  // 【補足】launchPtyHost などを指定しない最小構成でも、必須の status / list / shutdown が動くこと。
  // status はプロトコル版と pid を返し、セッションが無ければ list は空、shutdown は onShutdown を 1 回呼ぶ。
  it('creates a minimal default handler for status/list/shutdown', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const onShutdown = vi.fn();
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      onShutdown,
    });

    expect(await handler.status()).toMatchObject({
      protocolVersion: AGENT_VIEW_PROTOCOL_VERSION,
      pid: process.pid,
    });
    await expect(handler.list()).resolves.toEqual([]);
    await expect(handler.shutdown()).resolves.toEqual({
      shuttingDown: true,
      workersStopped: 0,
    });
    expect(onShutdown).toHaveBeenCalledOnce();

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】dispatch（新しい管理セッションの起動）の基本経路。次をまとめて検証する:
  // 1. セッション状態（managed / starting）・アクティビティ（要約 = プロンプト）・起動情報（argv）・
  //    ロスター（一覧）・ワーカー PID がストアに書かれること
  // 2. list / peek が同じ情報を返し、peek は ID の先頭 8 文字（大文字でも可）の前方一致でも引けること
  // 3. プロンプトは '--prompt-interactive=<text>' の連結形式で worker の argv に渡ること
  it('dispatches a managed session into the Agent View store', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    let launchedArgv: string[] | undefined;
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async (launch) => {
        launchedArgv = launch.argv;
        return fakePtyHost();
      },
    });

    const result = await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    });

    expect(result).toMatchObject({ state: 'created' });
    const sessionId = (result as { sessionId: string }).sessionId;
    await expect(
      readAgentViewSessionState(sessionId, { globalDir }),
    ).resolves.toMatchObject({
      sessionId,
      ownership: 'managed',
      sessionState: 'starting',
      processState: 'starting',
    });
    await expect(
      readAgentViewActivity(sessionId, { globalDir }),
    ).resolves.toMatchObject({
      summary: 'write tests',
    });
    await expect(
      readAgentViewLaunch(sessionId, { globalDir }),
    ).resolves.toMatchObject({
      argv: expect.arrayContaining([
        '--session-id',
        sessionId,
        // Attached-value form: a bare token would be re-parsed by yargs
        // when the prompt starts with '-'.
        //
        // 日本語
        // フラグと値を連結する。プロンプトが '-' で始まるときに別の引数で渡すと、
        // yargs がその引数を再解釈してしまう。
        '--prompt-interactive=write tests',
      ]),
    });
    await expect(readAgentViewRoster({ globalDir })).resolves.toMatchObject({
      sessions: [expect.objectContaining({ sessionId })],
    });
    await expect(
      readAgentViewWorker(sessionId, { globalDir }),
    ).resolves.toMatchObject({
      hostPid: 999_999_001,
      workerPid: 999_999_002,
    });
    await expect(handler.list()).resolves.toEqual([
      expect.objectContaining({
        sessionId,
        state: expect.objectContaining({
          sessionId,
          sessionState: 'starting',
        }),
        activity: expect.objectContaining({
          summary: 'write tests',
        }),
        worker: expect.objectContaining({
          workerPid: 999_999_002,
        }),
      }),
    ]);
    await expect(handler.peek?.({ sessionId })).resolves.toMatchObject({
      sessionId,
      state: expect.objectContaining({
        sessionId,
        sessionState: 'starting',
      }),
      activity: expect.objectContaining({
        summary: 'write tests',
      }),
      worker: expect.objectContaining({
        workerPid: 999_999_002,
      }),
      live: true,
    });
    await expect(
      handler.peek?.({ sessionId: sessionId.slice(0, 8) }),
    ).resolves.toMatchObject({
      sessionId,
      state: expect.objectContaining({ sessionId }),
    });
    await expect(
      handler.peek?.({ sessionId: sessionId.slice(0, 8).toUpperCase() }),
    ).resolves.toMatchObject({
      sessionId,
      state: expect.objectContaining({ sessionId }),
    });
    expect(launchedArgv).toEqual(
      expect.arrayContaining([
        '--session-id',
        sessionId,
        '--prompt-interactive=write tests',
      ]),
    );

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】シンボリックリンク経由のパスで起動したセッションが、リンク側のディレクトリで list(cwd) しても
  // 見つかること（パスを実体に正規化してから比較していることの確認）。Windows ではジャンクションを使う。
  it('lists sessions scoped through a symlinked project path', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const linksDir = path.join(globalDir, 'links');
    const realProject = path.join(globalDir, 'real-project');
    const linkedProject = path.join(linksDir, 'project');
    await fs.mkdir(linksDir);
    await fs.mkdir(realProject);
    await fs.symlink(
      realProject,
      linkedProject,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: linkedProject,
    })) as { sessionId: string };
    await handler.workerEvent?.({
      type: 'ready',
      sessionId: result.sessionId,
      token: await readWorkerTokenForTest(result.sessionId, globalDir),
      cwd: realProject,
    });

    await expect(handler.list({ cwd: linksDir })).resolves.toEqual([
      expect.objectContaining({ sessionId: result.sessionId }),
    ]);

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】waitForWorkerReady: true のとき、dispatch はワーカーの 'ready' 通知を待ってから完了すること。
  // 偽ホスト起動直後に setImmediate で 'ready' を送り、完了後のセッションが idle / alive になることを確認する。
  // また、このモードではプロンプトを argv に含めず、ready 後に workerControl の 'prompt' 制御として渡すことも検証する。
  // 【補足】expect(launchedArgv).not.toContain('write tests') は要素の完全一致で判定するため、
  // '--prompt-interactive=write tests' という要素があっても通ってしまう弱い検証。実装側
  // （dispatch() の promptInArgv: !shouldWaitForWorkerReady(...)）で argv に入らないことは確認済み。
  it('waits for worker ready before completing dispatch when enabled', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    let launchedArgv: string[] | undefined;
    let token = '';
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      waitForWorkerReady: true,
      // 15s is the product default; 1s was the developer-machine figure and
      // it is a deadline the test does not otherwise care about. On the
      // shared pool a worker takes longer than that to report ready, and
      // release run 33713579913 failed three of these on it, each three
      // times over, with --retry=2 already on. The cases that DO assert the
      // timeout keep their 1ms.
      //
      // 日本語
      // 製品の既定値は 15 秒。1 秒は開発機で使っていた値で、
      // このテストは期限自体を検証しない。
      // 共有実行環境では、ワーカーが準備完了を通知するまでに 1 秒以上かかる。
      // リリースの実行 33713579913 では、--retry=2 を指定済みでも
      // これらのテストのうち 3 件がそれぞれ 3 回失敗した。
      // タイムアウト自体を検証するケースは引き続き 1 ms を使う。
      workerReadyTimeoutMs: 15_000,
      launchPtyHost: async (launch) => {
        launchedArgv = launch.argv;
        token = launch.env['QWEN_AGENT_VIEW_TOKEN'] ?? '';
        setImmediate(() => {
          void Promise.resolve(
            handler.workerEvent?.({
              type: 'ready',
              sessionId: launch.sessionId,
              token,
              cwd: launch.activeCwd,
              at: '2026-07-17T00:00:00.000Z',
            }),
          ).catch(() => {});
        });
        return fakePtyHost();
      },
    });

    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };

    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      sessionState: 'idle',
      processState: 'alive',
      activeCwd: globalDir,
      updatedAt: '2026-07-17T00:00:00.000Z',
    });
    expect(launchedArgv).not.toContain('write tests');
    await expect(
      handler.workerControl?.({ sessionId: result.sessionId, token }),
    ).resolves.toMatchObject({
      events: [
        expect.objectContaining({
          type: 'prompt',
          text: 'write tests',
        }),
      ],
    });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】ready 待ちの間にホストが終了したら、タイムアウト（15 秒）を待たずに即座に失敗すること。
  it('fails the ready wait as soon as the launched host exits', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      waitForWorkerReady: true,
      workerReadyTimeoutMs: 15_000,
      launchPtyHost: async () => {
        const host = fakePtyHost();
        setImmediate(() => host.resolveExit(1));
        return host;
      },
    });

    await expect(
      handler.dispatch?.({ prompt: 'write tests', cwd: globalDir }),
    ).rejects.toThrow('exited before ready');

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】競合状態のテスト。古いワーカー（旧トークン）の 'ready' 処理が遅れて届いても、
  // respawn で起動した新しいワーカーの ready 待ちを解決してはいけないことを検証する。手順:
  // 1. 旧トークンの 'ready' を送り、その中のセッション状態読み込みを spy のゲートで止める
  // 2. その間に respawn を開始し、新しいホストが起動するまで待つ
  // 3. ゲートを開けて古い ready を完了させても、respawn はまだ解決しないこと
  // 4. 新トークンの 'ready' を送ると respawn が解決すること
  // `let x!: T` の `!` は「後で必ず代入する」と型チェッカーに伝える明確な代入アサーション（definite assignment）。
  it('does not let a stale ready event resolve a replacement waiter', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const seedHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const { sessionId } = (await seedHandler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const oldToken = await readWorkerTokenForTest(sessionId, globalDir);
    await patchSessionStateForTest(sessionId, globalDir, {
      sessionState: 'completed',
      processState: 'exited',
    });

    let replacementLaunched!: () => void;
    const launched = new Promise<void>((resolve) => {
      replacementLaunched = resolve;
    });
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      waitForWorkerReady: true,
      workerReadyTimeoutMs: 15_000,
      launchPtyHost: async () => {
        replacementLaunched();
        return fakePtyHost();
      },
    });
    const readState = supervisorStore.readAgentViewSessionState;
    let staleReadStarted!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      staleReadStarted = resolve;
    });
    let releaseStaleRead!: () => void;
    const staleReadGate = new Promise<void>((resolve) => {
      releaseStaleRead = resolve;
    });
    const readSpy = vi
      .spyOn(supervisorStore, 'readAgentViewSessionState')
      .mockImplementationOnce(async (...args) => {
        staleReadStarted();
        await staleReadGate;
        return readState(...args);
      });
    try {
      const staleReady = handler.workerEvent?.({
        type: 'ready',
        sessionId,
        token: oldToken,
        cwd: globalDir,
      });
      await readStarted;
      const respawn = Promise.resolve(handler.respawn?.({ sessionId }));
      await launched;
      releaseStaleRead();
      await expect(staleReady).resolves.toMatchObject({ accepted: true });
      const settled = vi.fn();
      void respawn.then(settled, settled);
      await new Promise((resolve) => setImmediate(resolve));
      expect(settled).not.toHaveBeenCalled();

      const newToken = await readWorkerTokenForTest(sessionId, globalDir);
      await handler.workerEvent?.({
        type: 'ready',
        sessionId,
        token: newToken,
        cwd: globalDir,
      });
      await expect(respawn).resolves.toMatchObject({ respawned: true });
    } finally {
      releaseStaleRead();
      readSpy.mockRestore();
    }

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】ready がタイムアウト（ここでは 1ms）した場合、dispatch は失敗し、セッションは
  // failed / exited（lastError.code = 'pty_launch_failed'）として記録され、起動したホストは停止されること。
  it('marks dispatch failed when the worker never reports ready', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    let sessionId = '';
    let host: FakePtyHost | undefined;
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      waitForWorkerReady: true,
      workerReadyTimeoutMs: 1,
      launchPtyHost: async (launch) => {
        sessionId = launch.sessionId;
        host = fakePtyHost();
        return host;
      },
    });

    await expect(
      handler.dispatch?.({
        prompt: 'write tests',
        cwd: globalDir,
      }),
    ).rejects.toThrow('did not report ready');
    await expect(
      readAgentViewSessionState(sessionId, { globalDir }),
    ).resolves.toMatchObject({
      sessionState: 'failed',
      processState: 'exited',
      lastError: {
        code: 'pty_launch_failed',
        message: expect.stringContaining('did not report ready'),
      },
    });
    expect(host?.shutdowns).toBe(1);
    await expect(handler.peek?.({ sessionId })).resolves.toMatchObject({
      live: false,
    });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】同じディレクトリで既存セッションが idle でも、新しいセッションを dispatch できること
  // （同一ディレクトリでの複数セッション共存を許可する仕様の確認）。
  it('dispatches another shared-directory session when the previous session is idle', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });

    const first = (await handler.dispatch?.({
      prompt: 'first',
      cwd: globalDir,
    })) as { sessionId: string };
    await writeSessionStateForTest(first.sessionId, globalDir, 'idle');
    await expect(
      handler.dispatch?.({
        prompt: 'second',
        cwd: globalDir,
      }),
    ).resolves.toMatchObject({
      state: 'created',
    });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】既存セッションが作業中（working）でも、同じディレクトリに別セッションを dispatch できること。
  it('dispatches another shared-directory session while a previous session is working', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });

    const first = (await handler.dispatch?.({
      prompt: 'first',
      cwd: globalDir,
    })) as { sessionId: string };
    await writeSessionStateForTest(first.sessionId, globalDir, 'working');
    await expect(
      handler.dispatch?.({
        prompt: 'second',
        cwd: globalDir,
      }),
    ).resolves.toMatchObject({
      state: 'created',
    });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】既存セッションがユーザー所有の git worktree を使っていても、新しい dispatch が拒否されないこと。
  it('dispatches another session even when an existing session uses a user-owned worktree', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const result = (await handler.dispatch?.({
      prompt: 'first',
      cwd: globalDir,
    })) as { sessionId: string };
    const state = await readAgentViewSessionState(result.sessionId, {
      globalDir,
    });
    if (!state) {
      throw new Error('Missing test session state.');
    }
    await writeAgentViewSessionState(
      {
        ...state,
        activeCwd: path.join(globalDir, '.qwen', 'worktrees', 'topic'),
        worktree: {
          mode: 'worktree',
          path: path.join(globalDir, '.qwen', 'worktrees', 'topic'),
          owner: 'user',
        },
      },
      { globalDir },
    );

    await expect(
      handler.dispatch?.({
        prompt: 'second',
        cwd: globalDir,
      }),
    ).resolves.toMatchObject({
      state: 'created',
    });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】adopt（ユーザーが前面で使っていた通常の qwen セッションを Agent View の管理下へ移す）の基本経路。
  // --resume=<id> と承認モードを付けたワーカーが起動され、サンドボックス設定は環境変数 QWEN_SANDBOX* に展開されること、
  // セッション状態・起動情報・アクティビティ・ロスター・ワーカー PID が正しく記録されることを検証する。
  it('adopts an existing idle session through a resumed native worker', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const sessionId = '123e4567-e89b-12d3-a456-426614174000';
    let launched: AgentViewLaunchFile | undefined;
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async (launch) => {
        launched = launch;
        return fakePtyHost();
      },
    });

    await expect(
      handler.adopt?.({
        sessionId,
        projectCwd: path.join(globalDir, 'project'),
        activeCwd: path.join(globalDir, 'project', 'src'),
        approvalMode: 'yolo',
        sandbox: JSON.stringify({ command: 'docker', image: 'test-image' }),
        terminal: { columns: 100, rows: 40 },
      }),
    ).resolves.toEqual({ sessionId, adopted: true });

    expect(launched).toMatchObject({
      argv: [
        process.execPath,
        process.argv[1],
        `--resume=${sessionId}`,
        '--approval-mode=yolo',
      ],
      env: expect.objectContaining({
        QWEN_SANDBOX: 'docker',
        QWEN_SANDBOX_IMAGE: 'test-image',
      }),
    });
    await expect(
      readAgentViewSessionState(sessionId, { globalDir }),
    ).resolves.toMatchObject({
      sessionId,
      ownership: 'managed',
      sessionState: 'starting',
      processState: 'starting',
      attachState: 'detached',
      activeCwd: path.join(globalDir, 'project', 'src'),
      projectCwd: path.join(globalDir, 'project'),
      worktree: { mode: 'none' },
    });
    await expect(
      readAgentViewLaunch(sessionId, { globalDir }),
    ).resolves.toMatchObject({
      sessionId,
      argv: launched?.argv,
      activeCwd: path.join(globalDir, 'project', 'src'),
      projectCwd: path.join(globalDir, 'project'),
      approvalMode: 'yolo',
      terminal: { columns: 100, rows: 40 },
    });
    await expect(
      readAgentViewActivity(sessionId, { globalDir }),
    ).resolves.toMatchObject({
      summary: 'Backgrounded from native session',
    });
    await expect(readAgentViewRoster({ globalDir })).resolves.toMatchObject({
      sessions: [
        expect.objectContaining({
          sessionId,
          activeCwd: path.join(globalDir, 'project', 'src'),
          projectCwd: path.join(globalDir, 'project'),
        }),
      ],
    });
    await expect(
      readAgentViewWorker(sessionId, { globalDir }),
    ).resolves.toMatchObject({
      hostPid: 999_999_001,
      workerPid: 999_999_002,
    });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】競合状態のテスト。adopt の確定処理（ワーカー情報の書き込み）の直後にワーカーの 'ready' が割り込んでも、
  // adopt の後続処理がその ready 状態（idle / alive）を starting で上書きしないことを検証する。
  // writeAgentViewWorker を spy で包み、書き込み直後に ready イベントを注入して割り込みを再現している。
  it('preserves ready state when it races the adoption commit', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const sessionId = '123e4567-e89b-12d3-a456-426614174000';
    let handler!: ReturnType<typeof createAgentViewSupervisorHandler>;
    let readyInjected = false;
    const writeWorker = supervisorStore.writeAgentViewWorker;
    const writeSpy = vi
      .spyOn(supervisorStore, 'writeAgentViewWorker')
      .mockImplementation(async (...args) => {
        await writeWorker(...args);
        const [writtenSessionId, worker] = args;
        if (
          !readyInjected &&
          writtenSessionId === sessionId &&
          worker.hostPid !== undefined
        ) {
          readyInjected = true;
          await handler.workerEvent?.({
            type: 'ready',
            sessionId,
            token: await readWorkerTokenForTest(sessionId, globalDir),
            cwd: globalDir,
          });
        }
      });
    try {
      handler = createAgentViewSupervisorHandler({
        globalDir,
        platform: 'linux',
        waitForWorkerReady: true,
        launchPtyHost: async () => fakePtyHost(),
      });

      await expect(
        handler.adopt?.({
          sessionId,
          projectCwd: globalDir,
          activeCwd: globalDir,
          terminal: { columns: 80, rows: 24 },
        }),
      ).resolves.toEqual({ sessionId, adopted: true });
      await expect(
        readAgentViewSessionState(sessionId, { globalDir }),
      ).resolves.toMatchObject({
        ownership: 'managed',
        sessionState: 'idle',
        processState: 'alive',
      });
    } finally {
      writeSpy.mockRestore();
      await fs.rm(globalDir, { recursive: true, force: true });
    }
  });

  // 【補足】既に管理下にあるセッションを adopt しても、新しいワーカーを起動せず
  // { adopted: false, alreadyManaged: true } を返す（冪等）こと。セッション数も増えない。
  it('treats adoption of an already managed session as idempotent', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const sessionsBefore = (await handler.list()) as unknown[];

    await expect(
      handler.adopt?.({
        sessionId: result.sessionId,
        projectCwd: globalDir,
        activeCwd: globalDir,
        terminal: { columns: 80, rows: 24 },
      }),
    ).resolves.toEqual({
      sessionId: result.sessionId,
      adopted: false,
      alreadyManaged: true,
    });
    await expect(handler.list()).resolves.toHaveLength(sessionsBefore.length);

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】'adopting'（取り込み途中）のレコードが残っていて、記録された PID が生きているが本人確認できない場合、
  // 古いレコード（60 秒前）でも新しいレコードでも、上書きや PID へのシグナル送信をせず alreadyManaged として扱うこと。
  // PID は再利用されうるため、無関係なプロセスを kill しないよう安全側（fail-closed）に倒す。
  // process.kill は spy で差し替え、生存確認（signal 0）以外のシグナルが送られていないことを確認する。
  it('fails closed on adopting records with live unverified pids', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const staleId = '123e4567-e89b-12d3-a456-426614174000';
    const liveId = '223e4567-e89b-12d3-a456-426614174000';
    const now = new Date().toISOString();
    const adoptingState = (sessionId: string): AgentViewSessionStateFile => ({
      schemaVersion: 1,
      sessionId,
      ownership: 'adopting',
      sessionState: 'idle',
      processState: 'starting',
      attachState: 'detached',
      projectCwd: path.join(globalDir, 'project'),
      originalCwd: path.join(globalDir, 'project'),
      activeCwd: path.join(globalDir, 'project'),
      createdAt: now,
      updatedAt: now,
      worktree: { mode: 'none' },
    });
    await writeAgentViewSessionState(
      {
        ...adoptingState(staleId),
        updatedAt: new Date(Date.now() - 60_000).toISOString(),
      },
      { globalDir },
    );
    await writeAgentViewSessionState(adoptingState(liveId), { globalDir });
    await writeAgentViewWorker(
      staleId,
      {
        schemaVersion: 1,
        hostPid: process.pid,
        protocolVersion: AGENT_VIEW_PROTOCOL_VERSION,
        platform: process.platform,
        recentOutputBytes: 0,
      },
      { globalDir },
    );
    await writeAgentViewWorker(
      liveId,
      {
        schemaVersion: 1,
        hostPid: process.pid,
        protocolVersion: AGENT_VIEW_PROTOCOL_VERSION,
        platform: process.platform,
        recentOutputBytes: 0,
      },
      { globalDir },
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });

    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      await expect(
        handler.adopt?.({
          sessionId: staleId,
          projectCwd: path.join(globalDir, 'project'),
          activeCwd: path.join(globalDir, 'project'),
          terminal: { columns: 80, rows: 24 },
        }),
      ).resolves.toEqual({
        sessionId: staleId,
        adopted: false,
        alreadyManaged: true,
      });
      await expect(
        readAgentViewSessionState(staleId, { globalDir }),
      ).resolves.toMatchObject({ ownership: 'adopting' });
      expect(killSpy.mock.calls.filter(([, signal]) => signal !== 0)).toEqual(
        [],
      );
    } finally {
      killSpy.mockRestore();
    }

    await expect(
      handler.adopt?.({
        sessionId: liveId,
        projectCwd: path.join(globalDir, 'project'),
        activeCwd: path.join(globalDir, 'project'),
        terminal: { columns: 80, rows: 24 },
      }),
    ).resolves.toEqual({
      sessionId: liveId,
      adopted: false,
      alreadyManaged: true,
    });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】adopt でワーカー起動に失敗したら、セッションを unmanaged / exited（lastError = adoption_failed）に
  // 戻し、ロスターと list からも消える（取り込み前の状態に巻き戻す）こと。
  it('rolls back adoption when the resumed worker cannot be launched', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const sessionId = '123e4567-e89b-12d3-a456-426614174000';
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        throw new Error('spawn failed');
      },
    });

    await expect(
      handler.adopt?.({
        sessionId,
        projectCwd: path.join(globalDir, 'project'),
        activeCwd: path.join(globalDir, 'project'),
        terminal: { columns: 80, rows: 24 },
      }),
    ).rejects.toThrow('spawn failed');

    await expect(
      readAgentViewSessionState(sessionId, { globalDir }),
    ).resolves.toMatchObject({
      ownership: 'unmanaged',
      processState: 'exited',
      lastError: {
        code: 'adoption_failed',
        message: 'spawn failed',
      },
    });
    await expect(readAgentViewRoster({ globalDir })).resolves.toMatchObject({
      sessions: [],
    });
    await expect(handler.list()).resolves.toEqual([]);

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】'adopting' のレコードが残った状態で再 adopt し、それも起動失敗した場合に、
  // 'adopting' のまま残らず終端状態（unmanaged / exited）になることを検証する。
  it('fails a stale adopting re-adoption into a terminal state', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const sessionId = '123e4567-e89b-12d3-a456-426614174000';
    const now = new Date().toISOString();
    await writeAgentViewSessionState(
      {
        schemaVersion: 1,
        sessionId,
        ownership: 'adopting',
        sessionState: 'idle',
        processState: 'starting',
        attachState: 'detached',
        projectCwd: path.join(globalDir, 'project'),
        originalCwd: path.join(globalDir, 'project'),
        activeCwd: path.join(globalDir, 'project'),
        createdAt: now,
        updatedAt: now,
        worktree: { mode: 'none' },
      },
      { globalDir },
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        throw new Error('spawn failed');
      },
    });

    await expect(
      handler.adopt?.({
        sessionId,
        projectCwd: path.join(globalDir, 'project'),
        activeCwd: path.join(globalDir, 'project'),
        terminal: { columns: 80, rows: 24 },
      }),
    ).rejects.toThrow('spawn failed');

    // The stale 'adopting' record must not be restored: the session lands in
    // a terminal unmanaged state so a later adopt can retry.
    //
    // 日本語
    // 古い 'adopting' レコードを復元してはいけない。セッションを
    // 管理対象外の終端状態に移し、後から adopt を再試行できるようにする。
    await expect(
      readAgentViewSessionState(sessionId, { globalDir }),
    ).resolves.toMatchObject({
      ownership: 'unmanaged',
      processState: 'exited',
      lastError: {
        code: 'adoption_failed',
        message: 'spawn failed',
      },
    });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】再開したワーカーが ready で報告した作業ディレクトリ（cwd）が期待と違う場合、
  // 取り違えたセッションを管理下に置かないよう adopt を失敗させ、巻き戻してホストを停止すること。
  it('rolls back adoption when the resumed worker reports a different cwd', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const sessionId = '123e4567-e89b-12d3-a456-426614174000';
    let host: FakePtyHost | undefined;
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      waitForWorkerReady: true,
      workerReadyTimeoutMs: 15_000,
      launchPtyHost: async (launch) => {
        setImmediate(() => {
          void Promise.resolve(
            handler.workerEvent?.({
              type: 'ready',
              sessionId: launch.sessionId,
              token: launch.env['QWEN_AGENT_VIEW_TOKEN'],
              cwd: path.join(globalDir, 'other'),
            }),
          ).catch(() => {});
        });
        host = fakePtyHost();
        return host;
      },
    });

    await expect(
      handler.adopt?.({
        sessionId,
        projectCwd: path.join(globalDir, 'project'),
        activeCwd: path.join(globalDir, 'project'),
        terminal: { columns: 80, rows: 24 },
      }),
    ).rejects.toThrow('reported cwd');

    await expect(
      readAgentViewSessionState(sessionId, { globalDir }),
    ).resolves.toMatchObject({
      ownership: 'unmanaged',
      processState: 'exited',
      lastError: {
        code: 'adoption_failed',
        message: expect.stringContaining('reported cwd'),
      },
    });
    await expect(readAgentViewRoster({ globalDir })).resolves.toMatchObject({
      sessions: [],
    });
    expect(host?.shutdowns).toBe(1);

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】ワーカーからのサイドバンドイベント（workerEvent）がストアに反映されることを検証する:
  // - 'ready': idle / alive・要約・capabilities・心拍時刻（lastHeartbeatAt）を記録
  // - 'state': needs_input と待ち対象（waitingFor: 'approval'）を記録
  // - 再度の 'ready': 古い lastError・waitingFor・inputKind・lastResult を消す一方、
  //   キュー済みプロンプト数（queuedPromptCount）は消さずに残す（未配信のプロンプトを失わないため）
  it('applies worker sideband events to session state', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);

    await expect(
      handler.workerEvent?.({
        type: 'ready',
        sessionId: result.sessionId,
        token,
        cwd: globalDir,
        capabilities: ['ready'],
        summary: 'ready summary',
        at: '2026-07-17T00:00:00.000Z',
      }),
    ).resolves.toEqual({
      sessionId: result.sessionId,
      accepted: true,
    });
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      sessionState: 'idle',
      processState: 'alive',
      activeCwd: globalDir,
      updatedAt: '2026-07-17T00:00:00.000Z',
    });
    await expect(
      readAgentViewActivity(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      summary: 'ready summary',
      capabilities: ['ready'],
      lastActivityAt: '2026-07-17T00:00:00.000Z',
    });
    await expect(
      readAgentViewWorker(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      lastHeartbeatAt: '2026-07-17T00:00:00.000Z',
    });

    await handler.workerEvent?.({
      type: 'state',
      sessionId: result.sessionId,
      token,
      sessionState: 'needs_input',
      waitingFor: 'approval',
      at: '2026-07-17T00:00:01.000Z',
    });
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      sessionState: 'needs_input',
      processState: 'alive',
      updatedAt: '2026-07-17T00:00:01.000Z',
    });
    await expect(
      readAgentViewActivity(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      waitingFor: 'approval',
      lastActivityAt: '2026-07-17T00:00:01.000Z',
    });

    const blockedState = await readAgentViewSessionState(result.sessionId, {
      globalDir,
    });
    if (!blockedState) {
      throw new Error('expected blocked state');
    }
    await writeAgentViewSessionState(
      {
        ...blockedState,
        lastError: {
          code: 'stale_worker',
          message: 'old failure',
          at: '2026-07-17T00:00:01.000Z',
        },
      },
      { globalDir },
    );
    await writeAgentViewActivity(
      result.sessionId,
      {
        schemaVersion: 1,
        waitingFor: 'approval',
        inputKind: 'blocking',
        lastResult: 'old result',
        queuedPromptCount: 1,
        queuedPromptPreview: 'old prompt',
        lastQueuedPromptAt: '2026-07-17T00:00:01.000Z',
        lastActivityAt: '2026-07-17T00:00:01.000Z',
        capabilities: ['ready'],
      },
      { globalDir },
    );
    await handler.workerEvent?.({
      type: 'ready',
      sessionId: result.sessionId,
      token,
      cwd: globalDir,
      capabilities: ['ready'],
      at: '2026-07-17T00:00:02.000Z',
    });
    const readyState = await readAgentViewSessionState(result.sessionId, {
      globalDir,
    });
    const readyActivity = await readAgentViewActivity(result.sessionId, {
      globalDir,
    });
    expect(readyState).not.toHaveProperty('lastError');
    expect(readyActivity).not.toHaveProperty('waitingFor');
    expect(readyActivity).not.toHaveProperty('inputKind');
    expect(readyActivity).not.toHaveProperty('lastResult');
    expect(readyActivity).toMatchObject({ queuedPromptCount: 1 });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】サイドバンドの認証: トークン無し・不一致の workerEvent / workerControl は拒否され、
  // セッション状態も変わらないこと（別プロセスが偽の状態を注入するのを防ぐ）。
  it('rejects worker sideband calls with missing or invalid tokens', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };

    await expect(
      handler.workerEvent?.({
        type: 'state',
        sessionId: result.sessionId,
        sessionState: 'idle',
      }),
    ).rejects.toThrow('worker token is required');
    await expect(
      handler.workerEvent?.({
        type: 'state',
        sessionId: result.sessionId,
        token: 'wrong-token',
        sessionState: 'idle',
      }),
    ).rejects.toThrow('worker token is invalid');
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      sessionState: 'starting',
    });
    await expect(
      handler.workerControl?.({
        sessionId: result.sessionId,
        token: 'wrong-token',
      }),
    ).rejects.toThrow('worker token is invalid');

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】未接続（detached）で稼働中のセッションへの追加入力（send）の流れを検証する長いテスト:
  // 1. send は PTY へ直接書き込まず（host.input は空のまま）、workerControl の 'prompt' 制御として
  //    sequence・promptId 付きでキューに積まれ、アクティビティにキュー件数とプレビューが記録される
  // 2. ワーカーがそのプロンプトで作業中（working）の間の次の send は「前の応答待ち」で拒否される
  // 3. completed になると次の send が受理され sequence が 2 になる
  // 4. promptId 付きの needs_input 通知でキューが消化される。promptId の無い古い形式のキュー記録は
  //    peek で見せない（配信できない記録を残さない）
  // 5. answer（入力待ちへの回答）が受理され、capabilities は保持される
  // 第 3 引数の 20_000 はこのテスト個別のタイムアウト（ミリ秒）。
  it('queues follow-up text for detached live sessions', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const hosts: FakePtyHost[] = [];
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        const host = fakePtyHost();
        hosts.push(host);
        return host;
      },
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    await handler.workerEvent?.({
      type: 'ready',
      sessionId: result.sessionId,
      token,
      cwd: globalDir,
      capabilities: ['reply', 'hibernate'],
    });

    await expect(
      handler.send?.({ sessionId: result.sessionId, text: 'next step' }),
    ).resolves.toEqual({ sessionId: result.sessionId, sent: true });
    expect(hosts[0]?.input).toBe('');
    await expect(
      handler.workerControl?.({ sessionId: result.sessionId, token }),
    ).resolves.toMatchObject({
      sessionId: result.sessionId,
      events: [
        {
          type: 'prompt',
          sequence: 1,
          promptId: expect.any(String),
          text: 'next step',
          at: expect.any(String),
        },
      ],
    });
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({ sessionState: 'idle' });
    await expect(
      readAgentViewActivity(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      summary: 'write tests',
      queuedPromptCount: 1,
      queuedPromptPreview: 'next step',
      capabilities: ['reply', 'hibernate'],
    });
    const firstPromptId = (
      await readAgentViewActivity(result.sessionId, { globalDir })
    )?.queuedPromptId;
    if (!firstPromptId) throw new Error('Missing queued prompt id.');
    await handler.workerEvent?.({
      type: 'state',
      sessionId: result.sessionId,
      token,
      sessionState: 'working',
      promptId: firstPromptId,
    });
    await expect(
      handler.send?.({ sessionId: result.sessionId, text: 'queued follow-up' }),
    ).rejects.toThrow('is waiting for the previous response');

    await handler.workerEvent?.({
      type: 'state',
      sessionId: result.sessionId,
      token,
      sessionState: 'completed',
      lastResult: 'done',
      promptId: firstPromptId,
    });
    await expect(
      handler.send?.({ sessionId: result.sessionId, text: 'continue' }),
    ).resolves.toEqual({ sessionId: result.sessionId, sent: true });
    expect(hosts[0]?.input).toBe('');
    await expect(
      handler.workerControl?.({ sessionId: result.sessionId, token }),
    ).resolves.toMatchObject({
      sessionId: result.sessionId,
      events: [
        {
          type: 'prompt',
          sequence: 2,
          promptId: expect.any(String),
          text: 'continue',
          at: expect.any(String),
        },
      ],
    });
    const secondPromptId = (
      await readAgentViewActivity(result.sessionId, { globalDir })
    )?.queuedPromptId;
    if (!secondPromptId) throw new Error('Missing queued prompt id.');
    await handler.workerEvent?.({
      type: 'state',
      sessionId: result.sessionId,
      token,
      sessionState: 'needs_input',
      inputKind: 'soft',
      lastResult: 'Anything else?',
      promptId: secondPromptId,
    });
    await expect(
      readAgentViewActivity(result.sessionId, { globalDir }),
    ).resolves.not.toMatchObject({ queuedPromptCount: 1 });
    await writeAgentViewActivity(
      result.sessionId,
      {
        schemaVersion: 1,
        inputKind: 'soft',
        queuedPromptCount: 1,
        queuedPromptPreview: 'legacy prompt',
        queuedPromptId: undefined,
        queuedPromptText: undefined,
        queuedPromptDeliveredAt: undefined,
        lastQueuedPromptAt: '2026-07-17T00:00:00.000Z',
        lastActivityAt: '2026-07-17T00:00:01.000Z',
        capabilities: ['reply', 'hibernate'],
      },
      { globalDir },
    );
    await expect(
      handler.peek?.({ sessionId: result.sessionId }),
    ).resolves.not.toMatchObject({
      activity: { queuedPromptCount: 1 },
    });
    await expect(
      handler.answer?.({ sessionId: result.sessionId, text: 'no' }),
    ).resolves.toEqual({ sessionId: result.sessionId, answered: true });
    await expect(
      readAgentViewActivity(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      capabilities: ['reply', 'hibernate'],
    });

    await fs.rm(globalDir, { recursive: true, force: true });
  }, 20_000);

  // 【補足】同じセッションへ同時に 2 つの send を投げても、受理されるのは片方だけで、もう片方は
  // 「前の応答待ち」で拒否されること（セッション単位で直列化されていることの確認）。
  // kill で停止させた状態から始め、send による再起動を伴う経路でも二重キューにならないことを見ている。
  // Promise.allSettled は成功・失敗の両方を待って結果を配列で返す（1 つ失敗しても reject しない）。
  it('serializes concurrent follow-up prompts for the same session', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };

    await handler.kill?.({ sessionId: result.sessionId });
    const settled = await Promise.allSettled([
      handler.send?.({ sessionId: result.sessionId, text: 'first' }),
      handler.send?.({ sessionId: result.sessionId, text: 'second' }),
    ]);

    expect(settled.filter((item) => item.status === 'fulfilled')).toHaveLength(
      1,
    );
    const rejected = settled.find((item) => item.status === 'rejected');
    expect(
      rejected && rejected.status === 'rejected' ? rejected.reason : undefined,
    ).toMatchObject({
      message: expect.stringContaining('waiting for the previous response'),
    });
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    const controls = (await handler.workerControl?.({
      sessionId: result.sessionId,
      token,
    })) as { events: Array<{ type: string; text?: string }> };
    expect(controls.events).toEqual([
      expect.objectContaining({
        type: 'prompt',
        text: expect.stringMatching(/^(first|second)$/),
      }),
    ]);

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】入力待ち（needs_input）のセッションへ同時に 2 つの answer を送っても、受理は 1 件だけで、
  // ワーカーへの 'answer' 制御も 1 件だけ積まれること（承認に 2 回答えてしまうのを防ぐ）。
  it('serializes concurrent answers for the same session', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    await handler.workerEvent?.({
      type: 'ready',
      sessionId: result.sessionId,
      token,
      cwd: globalDir,
    });
    await handler.workerEvent?.({
      type: 'state',
      sessionId: result.sessionId,
      token,
      sessionState: 'needs_input',
      waitingFor: 'approval',
    });

    const settled = await Promise.allSettled([
      handler.answer?.({ sessionId: result.sessionId, text: 'yes' }),
      handler.answer?.({ sessionId: result.sessionId, text: 'no' }),
    ]);

    expect(settled.filter((item) => item.status === 'fulfilled')).toHaveLength(
      1,
    );
    const rejected = settled.find((item) => item.status === 'rejected');
    expect(
      rejected && rejected.status === 'rejected' ? rejected.reason : undefined,
    ).toMatchObject({
      message: expect.stringContaining('waiting for the previous response'),
    });
    const controls = (await handler.workerControl?.({
      sessionId: result.sessionId,
      token,
    })) as { events: Array<{ type: string; text?: string }> };
    expect(controls.events).toEqual([
      expect.objectContaining({
        type: 'answer',
        text: expect.stringMatching(/^(yes|no)$/),
      }),
    ]);

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】kill するとワーカーへの未配信の制御（send で積んだプロンプト）が破棄されること。
  // 次のワーカーが古い指示を実行してしまうのを防ぐ。
  it('clears pending worker controls when a session is killed', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };

    await handler.kill?.({ sessionId: result.sessionId });
    await handler.send?.({ sessionId: result.sessionId, text: 'follow up' });
    await handler.kill?.({ sessionId: result.sessionId });
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);

    await expect(
      handler.workerControl?.({ sessionId: result.sessionId, token }),
    ).resolves.toMatchObject({
      sessionId: result.sessionId,
      events: [],
    });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】send の永続化順序のテスト。アクティビティファイルの位置にディレクトリを置いて書き込みを
  // EISDIR で失敗させ、send が失敗したときに制御メッセージだけが残る（ディスクに記録の無いプロンプトが
  // 配信される）ことがないかを確認する。ストア復旧後の再試行では 1 回だけ届くこと。
  it('does not queue a control when the queued-prompt marker write fails', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    await handler.workerEvent?.({
      type: 'ready',
      sessionId: result.sessionId,
      token,
      cwd: globalDir,
    });

    // The marker write surfaces EISDIR; with the marker persisted before
    // the control push, the failed send leaves no control behind.
    //
    // 日本語
    // マーカーの書き込みで EISDIR が発生する。制御メッセージの追加より先に
    // マーカーを永続化するため、送信に失敗しても制御メッセージは残らない。
    const activityPath = getAgentViewSessionPaths(result.sessionId, {
      globalDir,
    }).activityPath;
    await fs.rm(activityPath);
    await fs.mkdir(activityPath);
    await expect(
      handler.send?.({ sessionId: result.sessionId, text: 'task A' }),
    ).rejects.toThrow();
    await expect(
      handler.workerControl?.({ sessionId: result.sessionId, token }),
    ).resolves.toMatchObject({ events: [] });

    // A retry after the store recovers delivers the prompt exactly once.
    //
    // 日本語
    // ストアの復旧後に再試行すると、プロンプトはちょうど 1 回届く。
    await fs.rm(activityPath, { recursive: true, force: true });
    await expect(
      handler.send?.({ sessionId: result.sessionId, text: 'task A' }),
    ).resolves.toEqual({ sessionId: result.sessionId, sent: true });
    await expect(
      handler.workerControl?.({ sessionId: result.sessionId, token }),
    ).resolves.toMatchObject({
      events: [expect.objectContaining({ type: 'prompt', text: 'task A' })],
    });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】キュー済みプロンプトの永続化（durable）を検証する:
  // 1. send したプロンプト全文はアクティビティファイルに保存されるが、list / peek の API 応答には含めない
  //    （700 文字超の長文でも同様。外部に全文を漏らさない）
  // 2. デーモン（ハンドラー）を作り直しても、同じ promptId で再配信される
  // 3. promptId 無しの idle 通知では受け取り確認にならず、再配信が続く
  // 4. promptId 付きの working 通知で配信済み（queuedPromptDeliveredAt）になり、completed でキューが空になる
  it('delivers a durable queued prompt after the daemon restarts', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const firstDaemon = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const result = (await firstDaemon.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    await firstDaemon.workerEvent?.({
      type: 'ready',
      sessionId: result.sessionId,
      token,
      cwd: globalDir,
    });
    const prompt = `first prompt ${'x'.repeat(700)}`;
    await expect(
      firstDaemon.send?.({
        sessionId: result.sessionId,
        text: prompt,
      }),
    ).resolves.toEqual({ sessionId: result.sessionId, sent: true });
    await expect(
      readAgentViewActivity(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({ queuedPromptCount: 1 });

    // The durable prompt remains private at the supervisor API boundary.
    //
    // 日本語
    // 永続化したプロンプトは監視プロセスの API には公開しない。
    await expect(firstDaemon.list()).resolves.not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          activity: expect.objectContaining({ queuedPromptText: prompt }),
        }),
      ]),
    );
    await expect(
      firstDaemon.peek?.({ sessionId: result.sessionId }),
    ).resolves.not.toMatchObject({
      activity: { queuedPromptText: prompt },
    });
    await expect(
      readAgentViewActivity(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      queuedPromptCount: 1,
      queuedPromptId: expect.any(String),
      queuedPromptText: prompt,
    });

    // A restarted daemon re-serves the prompt until the worker reports that
    // processing began. The pre-submit idle report must not acknowledge it.
    //
    // 日本語
    // 再起動したデーモンは、ワーカーから処理開始の報告が来るまでプロンプトを配信し直す。
    // 送信前の待機状態の通知を、プロンプトの受け取り確認として扱ってはいけない。
    const restartedDaemon = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const control = (await restartedDaemon.workerControl?.({
      sessionId: result.sessionId,
      token,
    })) as { events: Array<{ type: string; promptId?: string }> };
    expect(control).toMatchObject({
      events: [
        expect.objectContaining({
          type: 'prompt',
          promptId: expect.any(String),
          text: prompt,
        }),
      ],
    });
    const queuedActivity = await readAgentViewActivity(result.sessionId, {
      globalDir,
    });
    expect(control.events[0]?.promptId).toBe(queuedActivity?.queuedPromptId);
    await restartedDaemon.workerEvent?.({
      type: 'state',
      sessionId: result.sessionId,
      token,
      sessionState: 'idle',
    });
    await expect(
      restartedDaemon.workerControl?.({ sessionId: result.sessionId, token }),
    ).resolves.toMatchObject({
      events: [
        expect.objectContaining({ promptId: control.events[0]?.promptId }),
      ],
    });
    await expect(
      restartedDaemon.workerEvent?.({
        type: 'state',
        sessionId: result.sessionId,
        token,
        sessionState: 'working',
        promptId: control.events[0]?.promptId,
      }),
    ).resolves.toMatchObject({ accepted: true });
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({ sessionState: 'working' });
    await expect(
      readAgentViewActivity(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({ queuedPromptDeliveredAt: expect.any(String) });
    const completedAt = (
      await readAgentViewActivity(result.sessionId, { globalDir })
    )?.lastQueuedPromptAt;
    await restartedDaemon.workerEvent?.({
      type: 'state',
      sessionId: result.sessionId,
      token,
      sessionState: 'completed',
      promptId: control.events[0]?.promptId,
      at: completedAt,
    });
    await expect(
      restartedDaemon.workerControl?.({ sessionId: result.sessionId, token }),
    ).resolves.toMatchObject({ events: [] });
    await expect(
      readAgentViewActivity(result.sessionId, { globalDir }),
    ).resolves.not.toMatchObject({ queuedPromptCount: 1 });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】プロンプトの受け取り確認（acknowledgement）がデーモン再起動をまたいで保持されること、
  // および読み込みが一時的に失敗しても（spy で 2 回目の readAgentViewActivity だけ undefined を返す）
  // 配信済みのプロンプトが再配信されないことを検証する。二重実行の防止が目的。
  it('persists prompt acknowledgements across restarts and transient reads', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const firstDaemon = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const { sessionId } = (await firstDaemon.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(sessionId, globalDir);
    await firstDaemon.workerEvent?.({
      type: 'ready',
      sessionId,
      token,
      cwd: globalDir,
    });
    await firstDaemon.send?.({ sessionId, text: 'create the PR' });
    const firstControl = (await firstDaemon.workerControl?.({
      sessionId,
      token,
    })) as { events: Array<{ type: string; promptId?: string }> };
    expect(firstControl).toMatchObject({
      events: [
        expect.objectContaining({ type: 'prompt', text: 'create the PR' }),
      ],
    });
    const firstPromptId = firstControl.events[0]?.promptId;
    if (!firstPromptId) throw new Error('Missing prompt id.');
    await expect(
      readAgentViewActivity(sessionId, { globalDir }),
    ).resolves.not.toMatchObject({
      queuedPromptDeliveredAt: expect.any(String),
    });
    await firstDaemon.workerEvent?.({
      type: 'state',
      sessionId,
      token,
      sessionState: 'working',
      promptId: firstPromptId,
    });
    await expect(
      readAgentViewActivity(sessionId, { globalDir }),
    ).resolves.toMatchObject({ queuedPromptDeliveredAt: expect.any(String) });

    const restartedDaemon = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    await restartedDaemon.workerEvent?.({
      type: 'state',
      sessionId,
      token,
      sessionState: 'completed',
      lastResult: 'done',
      promptId: firstPromptId,
    });
    await expect(
      readAgentViewActivity(sessionId, { globalDir }),
    ).resolves.not.toMatchObject({ queuedPromptCount: 1 });
    await expect(
      restartedDaemon.workerControl?.({ sessionId, token }),
    ).resolves.toMatchObject({ events: [] });

    await firstDaemon.send?.({ sessionId, text: 'task A' });
    const secondControl = (await firstDaemon.workerControl?.({
      sessionId,
      token,
    })) as { events: Array<{ type: string; promptId?: string }> };
    expect(secondControl).toMatchObject({
      events: [expect.objectContaining({ type: 'prompt', text: 'task A' })],
    });
    await firstDaemon.workerEvent?.({
      type: 'state',
      sessionId,
      token,
      sessionState: 'working',
      promptId: secondControl.events[0]?.promptId,
    });
    const readActivity = supervisorStore.readAgentViewActivity;
    let activityReads = 0;
    const readSpy = vi
      .spyOn(supervisorStore, 'readAgentViewActivity')
      .mockImplementation((...args) =>
        ++activityReads === 2
          ? Promise.resolve(undefined)
          : readActivity(...args),
      );
    try {
      await expect(
        firstDaemon.workerEvent?.({
          type: 'state',
          sessionId,
          token,
          sessionState: 'working',
        }),
      ).resolves.toMatchObject({ accepted: true });
    } finally {
      readSpy.mockRestore();
    }

    await expect(
      firstDaemon.workerControl?.({ sessionId, token }),
    ).resolves.toMatchObject({ events: [] });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】作業中にホストが予期せず終了（exit code 1）した場合、セッションは failed / exited になるが、
  // 受理済みプロンプトはキューに残り、respawn 後の新しいワーカー（新トークン）に同じ promptId で再配信されること。
  it('preserves a queued prompt across an unplanned host exit and respawn', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const hosts: FakePtyHost[] = [];
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        const host = fakePtyHost(999_999_002 + hosts.length);
        hosts.push(host);
        return host;
      },
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    await handler.workerEvent?.({
      type: 'ready',
      sessionId: result.sessionId,
      token,
      cwd: globalDir,
    });
    await expect(
      handler.send?.({ sessionId: result.sessionId, text: 'follow up' }),
    ).resolves.toEqual({ sessionId: result.sessionId, sent: true });
    const firstControl = (await handler.workerControl?.({
      sessionId: result.sessionId,
      token,
    })) as { events: Array<{ type: string; promptId?: string }> };
    expect(firstControl).toMatchObject({
      events: [expect.objectContaining({ type: 'prompt', text: 'follow up' })],
    });
    const promptId = firstControl.events[0]?.promptId;
    if (!promptId) throw new Error('Missing prompt id.');
    await handler.workerEvent?.({
      type: 'state',
      sessionId: result.sessionId,
      token,
      sessionState: 'working',
      promptId,
    });

    hosts[0]?.resolveExit(1);
    await waitForSessionState(
      result.sessionId,
      globalDir,
      (state) =>
        state.sessionState === 'failed' && state.processState === 'exited',
    );
    // The crash is unplanned, so the accepted prompt stays queued for the
    // next worker instead of being destroyed with the dead host.
    //
    // 日本語
    // 予期しないクラッシュなので、受理済みのプロンプトは
    // 終了したホストとともに削除せず、次のワーカーに備えてキューに残す。
    await expect(
      readAgentViewActivity(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({ queuedPromptCount: 1 });

    await expect(
      handler.respawn?.({ sessionId: result.sessionId }),
    ).resolves.toEqual({ sessionId: result.sessionId, respawned: true });
    const nextToken = await readWorkerTokenForTest(result.sessionId, globalDir);
    const replacementControl = (await handler.workerControl?.({
      sessionId: result.sessionId,
      token: nextToken,
    })) as { events: Array<{ type: string; promptId?: string }> };
    expect(replacementControl).toMatchObject({
      events: [expect.objectContaining({ type: 'prompt', text: 'follow up' })],
    });
    expect(replacementControl.events[0]?.promptId).toBe(promptId);

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】respawn はワーカートークンを新しく発行し直す（ローテーション）。その途中（旧ホストの停止待ち）に
  // 旧トークンで届いた workerControl は、認証処理が始まっていても最終的に拒否されること、
  // そして未処理のプロンプトは新トークンのワーカーへ同じ promptId で渡ることを検証する。
  // 旧ホストの shutdown をゲートで止め、その間に旧トークンの要求を割り込ませて競合を再現している。
  // `hosts[0]!` の `!` は非 null アサーション（null/undefined でないと型チェッカーに断言する。実行時チェックは無い）。
  it('rejects an old worker control request after respawn rotates its token', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const hosts: FakePtyHost[] = [];
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        const host = fakePtyHost(999_999_002 + hosts.length);
        hosts.push(host);
        return host;
      },
    });
    const { sessionId } = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const oldToken = await readWorkerTokenForTest(sessionId, globalDir);
    await handler.workerEvent?.({
      type: 'ready',
      sessionId,
      token: oldToken,
      cwd: globalDir,
    });
    await handler.send?.({ sessionId, text: 'follow up' });
    const control = (await handler.workerControl?.({
      sessionId,
      token: oldToken,
    })) as { events: Array<{ promptId?: string }> };
    const promptId = control.events[0]?.promptId;
    if (!promptId) throw new Error('Missing prompt id.');
    await patchSessionStateForTest(sessionId, globalDir, {
      sessionState: 'completed',
      processState: 'exited',
    });

    let shutdownReached!: () => void;
    const reached = new Promise<void>((resolve) => {
      shutdownReached = resolve;
    });
    let releaseShutdown!: () => void;
    const shutdownGate = new Promise<void>((resolve) => {
      releaseShutdown = resolve;
    });
    hosts[0]!.shutdown = async () => {
      shutdownReached();
      await shutdownGate;
      hosts[0]!.resolveExit(0);
    };

    const respawn = handler.respawn?.({ sessionId });
    await reached;
    const readWorker = supervisorStore.readAgentViewWorker;
    let oldRequestAuthenticated!: () => void;
    const authenticated = new Promise<void>((resolve) => {
      oldRequestAuthenticated = resolve;
    });
    const readSpy = vi
      .spyOn(supervisorStore, 'readAgentViewWorker')
      .mockImplementation(async (...args) => {
        const worker = await readWorker(...args);
        oldRequestAuthenticated();
        return worker;
      });
    try {
      const staleControl = handler.workerControl?.({
        sessionId,
        token: oldToken,
      });
      await Promise.race([
        authenticated,
        new Promise((resolve) => setTimeout(resolve, 25)),
      ]);
      releaseShutdown();
      await expect(respawn).resolves.toMatchObject({ respawned: true });
      await expect(staleControl).rejects.toThrow('worker token is invalid');
    } finally {
      releaseShutdown();
      readSpy.mockRestore();
    }

    const newToken = await readWorkerTokenForTest(sessionId, globalDir);
    await expect(
      handler.workerControl?.({ sessionId, token: newToken }),
    ).resolves.toMatchObject({
      events: [expect.objectContaining({ type: 'prompt', promptId })],
    });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】answer（入力待ちへの回答）の挙動を検証する:
  // 1. 入力待ちでないセッションへの answer は拒否される
  // 2. needs_input のときは PTY へ直接書かず 'answer' 制御としてワーカーへ渡る
  // 3. 実際の接続が無いのに attachState: 'attached' が残っている（古いマーカー）場合も、回答は受理される
  //    （デーモン再起動などで残った印を、生きた接続が無いことから回復する）
  // 4. 同じ質問への 2 回目の回答は「前の応答待ち」で拒否される
  it('answers needs-input sessions and recovers stale attach markers', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const hosts: FakePtyHost[] = [];
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        const host = fakePtyHost();
        hosts.push(host);
        return host;
      },
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    await handler.workerEvent?.({
      type: 'ready',
      sessionId: result.sessionId,
      token,
      cwd: globalDir,
    });

    await expect(
      handler.answer?.({ sessionId: result.sessionId, text: 'yes' }),
    ).rejects.toThrow('is not waiting for input');

    await handler.workerEvent?.({
      type: 'state',
      sessionId: result.sessionId,
      token,
      sessionState: 'needs_input',
      waitingFor: 'approval',
    });
    await expect(
      handler.answer?.({ sessionId: result.sessionId, text: 'yes' }),
    ).resolves.toEqual({ sessionId: result.sessionId, answered: true });
    expect(hosts[0]?.input).toBe('');
    await expect(
      handler.workerControl?.({ sessionId: result.sessionId, token }),
    ).resolves.toMatchObject({
      sessionId: result.sessionId,
      events: [
        {
          type: 'answer',
          sequence: 1,
          text: 'yes',
          at: expect.any(String),
        },
      ],
    });
    await expect(
      readAgentViewActivity(result.sessionId, { globalDir }),
    ).resolves.not.toMatchObject({ queuedPromptCount: 1 });

    await handler.workerEvent?.({
      type: 'state',
      sessionId: result.sessionId,
      token,
      sessionState: 'needs_input',
      waitingFor: 'approval',
    });
    await patchSessionStateForTest(result.sessionId, globalDir, {
      attachState: 'attached',
    });
    await expect(
      handler.answer?.({ sessionId: result.sessionId, text: 'yes' }),
    ).resolves.toEqual({ sessionId: result.sessionId, answered: true });
    await handler.workerControl?.({
      sessionId: result.sessionId,
      token,
    });

    await patchSessionStateForTest(result.sessionId, globalDir, {
      attachState: 'detached',
    });
    await handler.workerEvent?.({
      type: 'state',
      sessionId: result.sessionId,
      token,
      sessionState: 'needs_input',
      waitingFor: 'response',
    });
    await expect(
      handler.answer?.({ sessionId: result.sessionId, text: 'src/index.ts' }),
    ).resolves.toEqual({ sessionId: result.sessionId, answered: true });
    await expect(
      handler.answer?.({ sessionId: result.sessionId, text: 'src/app.ts' }),
    ).rejects.toThrow('is waiting for the previous response');

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】競合状態のテスト。answer の処理中（アクティビティ読み込みを spy で止めている間）に、
  // ワーカー側の質問が approval-a から approval-b に変わった場合、古い質問への回答を新しい質問に
  // 誤って適用せず「同じ入力をもう待っていない」で拒否し、制御も積まないこと。
  it('does not answer a different question that appears during reconnect', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const { sessionId } = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(sessionId, globalDir);
    await handler.workerEvent?.({
      type: 'state',
      sessionId,
      token,
      sessionState: 'needs_input',
      waitingFor: 'approval-a',
    });

    const readActivity = supervisorStore.readAgentViewActivity;
    let activityReads = 0;
    let releaseRead = () => {};
    const readBlocked = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let markReadStarted = () => {};
    const readStarted = new Promise<void>((resolve) => {
      markReadStarted = resolve;
    });
    const readSpy = vi
      .spyOn(supervisorStore, 'readAgentViewActivity')
      .mockImplementation(async (...args) => {
        if (++activityReads === 2) {
          markReadStarted();
          await readBlocked;
        }
        return readActivity(...args);
      });
    try {
      const answer = handler.answer?.({ sessionId, text: 'yes' });
      await readStarted;
      const state = await readAgentViewSessionState(sessionId, { globalDir });
      const activity = await readAgentViewActivity(sessionId, { globalDir });
      if (!state || !activity) throw new Error('Missing test session.');
      const changedAt = new Date(
        Date.parse(state.updatedAt) + 1000,
      ).toISOString();
      await writeAgentViewSessionState(
        { ...state, updatedAt: changedAt },
        { globalDir },
      );
      await writeAgentViewActivity(
        sessionId,
        {
          ...activity,
          waitingFor: 'approval-b',
          lastActivityAt: changedAt,
        },
        { globalDir },
      );
      releaseRead();
      await expect(answer).rejects.toThrow(
        'is no longer waiting for the same input',
      );
    } finally {
      releaseRead();
      readSpy.mockRestore();
    }
    await expect(
      handler.workerControl?.({ sessionId, token }),
    ).resolves.toMatchObject({ events: [] });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】接続（attachStream）の手続き途中（attachState の書き込みをゲートで止めている間）に stop された場合、
  // その間の respawn や send がセッションを勝手に再起動しないこと（「接続中」として拒否され、ホストは 1 つのまま）。
  // FakeAttachSocket はクライアント接続の代用品で、`as unknown as Socket` で net.Socket として渡している。
  it('does not revive a stopped session during an attach handshake', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const hosts: FakePtyHost[] = [];
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        const host = fakePtyHost();
        hosts.push(host);
        return host;
      },
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const originalPatch = supervisorStore.patchAgentViewSessionState;
    let releaseAttachWrite = () => {};
    const attachWriteBlocked = new Promise<void>((resolve) => {
      releaseAttachWrite = resolve;
    });
    let markAttachWriteStarted = () => {};
    const attachWriteStarted = new Promise<void>((resolve) => {
      markAttachWriteStarted = resolve;
    });
    const patchSpy = vi
      .spyOn(supervisorStore, 'patchAgentViewSessionState')
      .mockImplementation(async (sessionId, patch, options) => {
        if (patch.attachState === 'attached') {
          markAttachWriteStarted();
          await attachWriteBlocked;
        }
        return originalPatch(sessionId, patch, options);
      });
    const socket = new FakeAttachSocket();
    const attached = handler.attachStream?.(
      { sessionId: result.sessionId },
      socket as unknown as Socket,
      'request-1',
    );
    await attachWriteStarted;

    await handler.stop?.({ sessionId: result.sessionId });
    await expect(
      handler.respawn?.({ sessionId: result.sessionId }),
    ).rejects.toThrow('currently attached');
    await expect(
      handler.send?.({ sessionId: result.sessionId, text: 'follow up' }),
    ).rejects.toThrow('currently attached elsewhere');
    expect(hosts).toHaveLength(1);

    releaseAttachWrite();
    await socket.waitForOutput('request-1');
    socket.closeInput();
    await attached;
    patchSpy.mockRestore();
    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】接続準備（attachState の書き込み）が失敗した場合、attachStream はエラーで reject するが、
  // ソケットは閉じない（writableEnded が false）。エラー応答の送信やソケットの後始末は
  // 呼び出し側（./supervisor-server.ts）の責務であることの確認。
  it('leaves the stream open when attach setup fails', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const patchState = supervisorStore.patchAgentViewSessionState;
    const patchSpy = vi
      .spyOn(supervisorStore, 'patchAgentViewSessionState')
      .mockImplementation((sessionId, patch, options) => {
        if (patch.attachState === 'attached') {
          throw new Error('attach state write failed');
        }
        return patchState(sessionId, patch, options);
      });
    const socket = new FakeAttachSocket();

    try {
      await expect(
        handler.attachStream?.(
          { sessionId: result.sessionId },
          socket as unknown as Socket,
          'request-1',
        ),
      ).rejects.toThrow('attach state write failed');
      expect(socket.writableEnded).toBe(false);
    } finally {
      patchSpy.mockRestore();
      socket.closeInput();
      await fs.rm(globalDir, { recursive: true, force: true });
    }
  });

  // 【補足】ユーザーが端末を接続（attach）して直接操作している間は、send / answer を
  // 「他で接続中」として拒否すること（端末入力とキュー経由の入力が混ざるのを防ぐ）。
  it('rejects send and answer while a live attach is open', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    await handler.workerEvent?.({
      type: 'state',
      sessionId: result.sessionId,
      token,
      sessionState: 'needs_input',
      waitingFor: 'approval',
    });
    const socket = new FakeAttachSocket();
    const attached = handler.attachStream?.(
      { sessionId: result.sessionId },
      socket as unknown as Socket,
      'request-1',
    );
    await socket.waitForOutput('request-1');

    await expect(
      handler.send?.({ sessionId: result.sessionId, text: 'follow up' }),
    ).rejects.toThrow('currently attached elsewhere');
    await expect(
      handler.answer?.({ sessionId: result.sessionId, text: 'yes' }),
    ).rejects.toThrow('currently attached elsewhere');

    socket.closeInput();
    await attached;

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】attach の基本経路と排他（リース）を検証する:
  // 1. 接続成功の応答行（id / ok / sessionId）が返り、attachState が 'attached' になる
  // 2. ワーカーへ画面再描画（'redraw'）の制御が 1 回だけ積まれる
  // 3. ソケット入力は PTY へ、PTY 出力はソケットへ双方向に中継される
  // 4. 2 本目の attach は 'already_attached' で拒否される（同時に 1 つだけ。リース = 期限付きの専有権）
  // 5. 切断すると attachState が 'detached' に戻る
  it('attaches a stream to a running PTY host with a single lease', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const hosts: FakePtyHost[] = [];
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        const host = fakePtyHost();
        hosts.push(host);
        return host;
      },
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    const socket = new FakeAttachSocket();

    const attached = handler.attachStream?.(
      { sessionId: result.sessionId },
      socket as unknown as Socket,
      'request-1',
    );
    await socket.waitForOutput('request-1');

    expect(JSON.parse(socket.outputLine())).toMatchObject({
      id: 'request-1',
      ok: true,
      result: { sessionId: result.sessionId },
    });
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({ attachState: 'attached' });
    await expect(
      handler.workerControl?.({ sessionId: result.sessionId, token }),
    ).resolves.toMatchObject({
      sessionId: result.sessionId,
      events: [
        {
          type: 'redraw',
          sequence: 1,
          at: expect.any(String),
        },
      ],
    });
    await expect(
      handler.workerControl?.({ sessionId: result.sessionId, token }),
    ).resolves.toEqual({
      sessionId: result.sessionId,
      events: [],
    });

    socket.pushInput('hello');
    await waitFor(() => hosts[0]?.input === 'hello');
    hosts[0]?.emitData('world');
    await socket.waitForOutput('world');

    const secondSocket = new FakeAttachSocket();
    await handler.attachStream?.(
      { sessionId: result.sessionId },
      secondSocket as unknown as Socket,
      'request-2',
    );
    expect(JSON.parse(secondSocket.outputLine())).toMatchObject({
      id: 'request-2',
      ok: false,
      error: { code: 'already_attached' },
    });

    socket.closeInput();
    await attached;
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({ attachState: 'detached' });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】停止中（kill 済み）のセッションへ同時に 2 本の attach が来た場合、セットアップロックで直列化され、
  // 一方だけが成功し、他方は 'already_attached' になることを検証する（launchCount はディスパッチ分を含めて 2）。
  it('serializes concurrent attach recovery for the same inactive session', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    let launchCount = 0;
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        launchCount++;
        return fakePtyHost();
      },
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    await handler.kill?.({ sessionId: result.sessionId });
    const firstSocket = new FakeAttachSocket();
    const secondSocket = new FakeAttachSocket();

    const firstAttached = handler.attachStream?.(
      { sessionId: result.sessionId },
      firstSocket as unknown as Socket,
      'request-1',
    );
    const secondAttached = handler.attachStream?.(
      { sessionId: result.sessionId },
      secondSocket as unknown as Socket,
      'request-2',
    );
    await Promise.all([
      firstSocket.waitForOutput('request-1'),
      secondSocket.waitForOutput('request-2'),
    ]);

    expect(launchCount).toBe(2);
    // The winner is whichever attach acquires the setup lock first, which
    // is nondeterministic; assert the pair of outcomes, not the order.
    //
    // 日本語
    // 先にセットアップのロックを取得した接続が成功するが、その順序は確定しない。
    // 使用する検証は、順序に依存せず 2 件の結果を照合する。
    const outcomes = [
      JSON.parse(firstSocket.outputLine()) as {
        id: string;
        ok: boolean;
        error?: { code?: string };
      },
      JSON.parse(secondSocket.outputLine()) as {
        id: string;
        ok: boolean;
        error?: { code?: string };
      },
    ];
    expect(outcomes.map((o) => o.id).sort()).toEqual([
      'request-1',
      'request-2',
    ]);
    expect(outcomes.find((o) => o.ok)).toMatchObject({ ok: true });
    expect(outcomes.find((o) => !o.ok)).toMatchObject({
      ok: false,
      error: { code: 'already_attached' },
    });

    firstSocket.closeInput();
    secondSocket.closeInput();
    await firstAttached;
    await secondAttached;
    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】偽タイマー（vi.useFakeTimers）で時間をリースの TTL 以上進めても、接続中はハートビートで
  // リースが延長され続け、別の attach は拒否されること。切断後は再接続できることも確認する。
  // advanceTimersByTimeAsync はタイマーを進めつつ、その間の Promise の処理も進める。
  it('keeps an active attach lease alive with heartbeats', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-17T00:00:00.000Z'));
    try {
      const socket = new FakeAttachSocket();
      const attached = handler.attachStream?.(
        { sessionId: result.sessionId },
        socket as unknown as Socket,
        'request-1',
      );
      await socket.waitForOutput('request-1');

      await vi.advanceTimersByTimeAsync(
        DEFAULT_AGENT_VIEW_ATTACH_LEASE_TTL_MS + 5_000,
      );

      const secondSocket = new FakeAttachSocket();
      await handler.attachStream?.(
        { sessionId: result.sessionId },
        secondSocket as unknown as Socket,
        'request-2',
      );
      expect(JSON.parse(secondSocket.outputLine())).toMatchObject({
        id: 'request-2',
        ok: false,
        error: { code: 'already_attached' },
      });

      socket.closeInput();
      await attached;

      const reattachSocket = new FakeAttachSocket();
      const reattached = handler.attachStream?.(
        { sessionId: result.sessionId },
        reattachSocket as unknown as Socket,
        'request-3',
      );
      await reattachSocket.waitForOutput('request-3');
      expect(JSON.parse(reattachSocket.outputLine())).toMatchObject({
        id: 'request-3',
        ok: true,
        result: { sessionId: result.sessionId },
      });
      reattachSocket.closeInput();
      await reattached;
    } finally {
      vi.useRealTimers();
      await fs.rm(globalDir, { recursive: true, force: true });
    }
  });

  // 【補足】デーモン再起動後（新しいハンドラーはメモリ上にホストを持たない）、停止済み（exited）の管理セッションへ
  // attach すると、新しいホストを 1 つ起動して接続できること。ワーカー PID も新しいもので記録し直される。
  it('respawns an inactive managed session on attach when no live PTY host is loaded', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const seedHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(999_999_002),
    });
    const result = (await seedHandler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    await seedHandler.stop?.({ sessionId: result.sessionId });
    const state = await readAgentViewSessionState(result.sessionId, {
      globalDir,
    });
    if (!state) {
      throw new Error('Missing test session state.');
    }
    await writeAgentViewSessionState(
      {
        ...state,
        sessionState: 'idle',
        processState: 'exited',
        attachState: 'detached',
      },
      { globalDir },
    );
    const hosts: FakePtyHost[] = [];
    const recoveredHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        const host = fakePtyHost(999_999_004 + hosts.length);
        hosts.push(host);
        return host;
      },
    });
    const socket = new FakeAttachSocket();

    const attached = recoveredHandler.attachStream?.(
      { sessionId: result.sessionId },
      socket as unknown as Socket,
      'request-1',
    );
    await socket.waitForOutput('request-1');

    expect(hosts).toHaveLength(1);
    expect(JSON.parse(socket.outputLine())).toMatchObject({
      id: 'request-1',
      ok: true,
      result: { sessionId: result.sessionId },
    });
    await expect(
      readAgentViewWorker(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      workerPid: 999_999_004,
    });

    socket.closeInput();
    await attached;
    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】attach に伴う再起動でワーカーが ready を報告しない（タイムアウト 1ms）場合、attach は
  // ok: false のエラー応答を返し、セッションは failed / exited になること。
  it('returns an attach error when respawned worker does not become ready', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const seedHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(999_999_002),
    });
    const result = (await seedHandler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    await seedHandler.stop?.({ sessionId: result.sessionId });
    const recoveredHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      waitForWorkerReady: true,
      workerReadyTimeoutMs: 1,
      launchPtyHost: async () => fakePtyHost(999_999_004),
    });
    const socket = new FakeAttachSocket();

    await recoveredHandler.attachStream?.(
      { sessionId: result.sessionId },
      socket as unknown as Socket,
      'request-1',
    );
    await socket.waitForOutput('request-1');

    expect(JSON.parse(socket.outputLine())).toMatchObject({
      id: 'request-1',
      ok: false,
      error: {
        message: expect.stringContaining('did not report ready'),
      },
    });
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      sessionState: 'failed',
      processState: 'exited',
    });
    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】セッションが starting（稼働中扱い）で、記録されたホストの接続先（hostEndpoint）に誰も待ち受けていない場合、
  // attach は新しいホストを起動せず（launchPtyHost は呼ばれない）、'is still starting' で素早く失敗すること。
  // 古いホストがまだ生きている可能性があるので、二重起動しないよう安全側に倒す。状態も変更しない。
  it('fails attach quickly for an active session with a stale persisted PTY host', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const seedHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(999_999_002),
    });
    const result = (await seedHandler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const worker = await readAgentViewWorker(result.sessionId, { globalDir });
    if (!worker) {
      throw new Error('Missing worker state.');
    }
    const hostEndpoint = shortHostSocketPath();
    await writeAgentViewWorker(
      result.sessionId,
      {
        ...worker,
        hostEndpoint: hostEndpoint.path,
      },
      { globalDir },
    );
    const launchPtyHost = vi.fn(async () => fakePtyHost(999_999_005));
    const recoveredHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost,
    });
    const socket = new FakeAttachSocket();

    await recoveredHandler.attachStream?.(
      { sessionId: result.sessionId },
      socket as unknown as Socket,
      'request-1',
    );

    expect(launchPtyHost).not.toHaveBeenCalled();
    expect(JSON.parse(socket.outputLine())).toMatchObject({
      id: 'request-1',
      ok: false,
      error: {
        code: 'pty_launch_failed',
        message: expect.stringContaining('is still starting'),
      },
    });
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      sessionState: 'starting',
      processState: 'starting',
    });

    await fs.rm(globalDir, { recursive: true, force: true });
    if (hostEndpoint.dir) {
      await fs.rm(hostEndpoint.dir, { recursive: true, force: true });
    }
  });

  // 【補足】failed / stopped のセッションへの attach では、新しいワーカーを --resume=<id> で起動して
  // 会話を再開すること。新規セッション用の --session-id や初回プロンプト（--prompt-interactive）は付けない。
  // `as const` は配列要素をリテラル型（'failed' | 'stopped'）として扱わせる TypeScript の指定。
  it('respawns failed or stopped sessions on attach', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const seedHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(999_999_002),
    });
    const result = (await seedHandler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const state = await readAgentViewSessionState(result.sessionId, {
      globalDir,
    });
    if (!state) {
      throw new Error('Missing test session state.');
    }
    const hosts: FakePtyHost[] = [];
    const launchedArgv: string[][] = [];
    const launchPtyHost = vi.fn(async (launch: AgentViewLaunchFile) => {
      launchedArgv.push(launch.argv);
      const host = fakePtyHost(999_999_005 + hosts.length);
      hosts.push(host);
      return host;
    });

    for (const sessionState of ['failed', 'stopped'] as const) {
      await writeAgentViewSessionState(
        {
          ...state,
          sessionState,
          processState: 'exited',
          attachState: 'detached',
        },
        { globalDir },
      );
      const recoveredHandler = createAgentViewSupervisorHandler({
        globalDir,
        platform: 'linux',
        launchPtyHost,
      });
      const socket = new FakeAttachSocket();

      const attached = recoveredHandler.attachStream?.(
        { sessionId: result.sessionId },
        socket as unknown as Socket,
        `request-${sessionState}`,
      );
      await socket.waitForOutput(`request-${sessionState}`);

      expect(JSON.parse(socket.outputLine())).toMatchObject({
        id: `request-${sessionState}`,
        ok: true,
        result: { sessionId: result.sessionId },
      });
      socket.closeInput();
      await attached;
    }
    expect(launchPtyHost).toHaveBeenCalledTimes(2);
    expect(hosts).toHaveLength(2);
    for (const argv of launchedArgv) {
      expect(argv).toEqual(
        expect.arrayContaining([`--resume=${result.sessionId}`]),
      );
      expect(argv).not.toContain('--session-id');
      expect(argv).not.toContain('--prompt-interactive');
    }

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】stopped なのに attachState: 'attached' が残っている（接続中にデーモンが落ちた名残）場合でも、
  // その古い印を「接続中」とみなして拒否せず、消してから再起動・接続できること。
  it('clears a stale persisted attach before respawning a stopped session on attach', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const seedHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(999_999_002),
    });
    const result = (await seedHandler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const state = await readAgentViewSessionState(result.sessionId, {
      globalDir,
    });
    if (!state) {
      throw new Error('Missing test session state.');
    }
    // A daemon restart during an attach leaves this flag behind.
    //
    // 日本語
    // 接続処理の途中でデーモンが再起動すると、このフラグが残る。
    await writeAgentViewSessionState(
      {
        ...state,
        sessionState: 'stopped',
        processState: 'exited',
        attachState: 'attached',
      },
      { globalDir },
    );
    const recoveredHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(999_999_005),
    });
    const socket = new FakeAttachSocket();

    const attached = recoveredHandler.attachStream?.(
      { sessionId: result.sessionId },
      socket as unknown as Socket,
      'request-1',
    );
    await socket.waitForOutput('request-1');

    expect(JSON.parse(socket.outputLine())).toMatchObject({
      id: 'request-1',
      ok: true,
      result: { sessionId: result.sessionId },
    });

    socket.closeInput();
    await attached;
    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】stop 直後（stopped だがホストはまだ alive）に attach した場合、停止要求済みの古いホストへ
  // 中継するのではなく、古いホストを停止して新しいホストを起動し、入力は新しいホストにだけ届くこと。
  it('respawns a stopped session on attach instead of bridging to the old host', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const hosts: FakePtyHost[] = [];
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        const host = fakePtyHost(999_999_002 + hosts.length);
        hosts.push(host);
        return host;
      },
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };

    await expect(
      handler.stop?.({ sessionId: result.sessionId }),
    ).resolves.toEqual({
      sessionId: result.sessionId,
      stopped: true,
    });
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      sessionState: 'stopped',
      processState: 'alive',
    });

    const socket = new FakeAttachSocket();
    const attached = handler.attachStream?.(
      { sessionId: result.sessionId },
      socket as unknown as Socket,
      'request-1',
    );
    await socket.waitForOutput('request-1');

    expect(hosts).toHaveLength(2);
    expect(hosts[0]?.shutdowns).toBe(1);
    expect(JSON.parse(socket.outputLine())).toMatchObject({
      id: 'request-1',
      ok: true,
      result: { sessionId: result.sessionId },
    });
    socket.pushInput('hello after stop');
    await waitFor(() => hosts[1]?.input === 'hello after stop');
    expect(hosts[0]?.input).toBe('');

    socket.closeInput();
    await attached;
    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】デーモン再起動後でも、記録された hostEndpoint で本物の PTY ホストサーバー
  // （createAgentViewPtyHostServer）が待ち受けていれば、再起動せずにそのホストへ再接続して中継すること。
  // ワーカーはデーモンとは独立したプロセスとして生き続けられる設計（デーモン再起動で作業が失われない）。
  it('reconnects a persisted PTY host before respawning on attach', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const seedHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(999_999_002),
    });
    const result = (await seedHandler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const liveHost = fakePtyHost(999_999_005);
    const hostEndpoint = shortHostSocketPath();
    const hostServer = createAgentViewPtyHostServer(
      liveHost,
      hostEndpoint.path,
    );
    await hostServer.listen();
    const worker = await readAgentViewWorker(result.sessionId, { globalDir });
    if (!worker) {
      throw new Error('Missing worker state.');
    }
    await writeAgentViewWorker(
      result.sessionId,
      {
        ...worker,
        hostEndpoint: hostEndpoint.path,
      },
      { globalDir },
    );
    const launchPtyHost = vi.fn(async () => {
      throw new Error('should not respawn');
    });
    const recoveredHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost,
    });
    const socket = new FakeAttachSocket();

    const attached = recoveredHandler.attachStream?.(
      { sessionId: result.sessionId },
      socket as unknown as Socket,
      'request-1',
    );
    await socket.waitForOutput('request-1');
    socket.pushInput('hello');
    await waitFor(() => liveHost.input === 'hello');

    expect(launchPtyHost).not.toHaveBeenCalled();
    await expect(
      readAgentViewWorker(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      workerPid: 999_999_005,
      hostEndpoint: hostEndpoint.path,
    });

    socket.closeInput();
    await attached;
    await hostServer.close();
    await fs.rm(globalDir, { recursive: true, force: true });
    if (hostEndpoint.dir) {
      await fs.rm(hostEndpoint.dir, { recursive: true, force: true });
    }
  });

  // 【補足】再起動後のデーモンでも、記録されたホストへ再接続して logs（出力バッファ）を取得でき、
  // stop はホストを kill せず、ワーカーへの 'stop' 制御として積まれる（正常終了を依頼する）こと。
  // その制御は永続化されており、さらに別のハンドラーを作っても workerControl で取得できる。
  it('reconnects a persisted PTY host for logs and stop', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const seedHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(999_999_002),
    });
    const result = (await seedHandler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const liveHost = fakePtyHost(999_999_005);
    liveHost.output.append('hello logs');
    const hostEndpoint = shortHostSocketPath();
    const hostServer = createAgentViewPtyHostServer(
      liveHost,
      hostEndpoint.path,
    );
    await hostServer.listen();
    const worker = await readAgentViewWorker(result.sessionId, { globalDir });
    if (!worker) {
      throw new Error('Missing worker state.');
    }
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    await writeAgentViewWorker(
      result.sessionId,
      {
        ...worker,
        hostEndpoint: hostEndpoint.path,
      },
      { globalDir },
    );
    const recoveredHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        throw new Error('should not respawn');
      },
    });

    await expect(
      recoveredHandler.logs?.({ sessionId: result.sessionId }),
    ).resolves.toMatchObject({
      sessionId: result.sessionId,
      output: 'hello logs',
      live: true,
    });
    await expect(
      recoveredHandler.stop?.({ sessionId: result.sessionId }),
    ).resolves.toEqual({
      sessionId: result.sessionId,
      stopped: true,
    });
    expect(liveHost.killedWith).toBeUndefined();
    const restartedHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
    });
    await restartedHandler.list();
    await expect(
      restartedHandler.workerControl?.({
        sessionId: result.sessionId,
        token,
      }),
    ).resolves.toMatchObject({
      events: [
        {
          type: 'stop',
          sequence: 1,
          at: expect.any(String),
        },
      ],
    });

    await hostServer.close();
    await fs.rm(globalDir, { recursive: true, force: true });
    if (hostEndpoint.dir) {
      await fs.rm(hostEndpoint.dir, { recursive: true, force: true });
    }
  });

  // 【補足】ワーカー側（端末内のユーザー操作）からの 'detach' サイドバンドイベントで、
  // 現在の attach ストリームが終了し attachState が 'detached' に戻り、再接続も可能になること。
  it('detaches the active attach stream from a worker sideband event', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    const socket = new FakeAttachSocket();

    const attached = handler.attachStream?.(
      { sessionId: result.sessionId },
      socket as unknown as Socket,
      'request-1',
    );
    await socket.waitForOutput('request-1');
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({ attachState: 'attached' });

    await expect(
      handler.workerEvent?.({
        type: 'detach',
        sessionId: result.sessionId,
        token,
      }),
    ).resolves.toEqual({
      sessionId: result.sessionId,
      accepted: true,
    });
    await attached;
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({ attachState: 'detached' });

    const secondSocket = new FakeAttachSocket();
    const secondAttached = handler.attachStream?.(
      { sessionId: result.sessionId },
      secondSocket as unknown as Socket,
      'request-2',
    );
    await secondSocket.waitForOutput('request-2');
    expect(JSON.parse(secondSocket.outputLine())).toMatchObject({
      id: 'request-2',
      ok: true,
    });
    secondSocket.closeInput();
    await secondAttached;

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】resize 要求が PTY ホストの端末サイズ変更に伝わること、および不正なサイズ（0 列）は拒否されること。
  it('resizes the running PTY host through supervisor IPC', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const hosts: FakePtyHost[] = [];
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        const host = fakePtyHost();
        hosts.push(host);
        return host;
      },
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };

    await expect(
      handler.resize?.({
        sessionId: result.sessionId,
        columns: 120,
        rows: 40,
      }),
    ).resolves.toEqual({
      sessionId: result.sessionId,
      resized: true,
    });
    expect(hosts[0]?.resizes).toEqual([{ columns: 120, rows: 40 }]);

    await expect(
      handler.resize?.({
        sessionId: result.sessionId,
        columns: 0,
        rows: 40,
      }),
    ).rejects.toThrow('Agent View columns must be a positive integer.');

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】正常停止の途中で supervisor が落ち、stopped なのに processState: 'alive' のまま残ったレコードを
  // 再起動後に respawn するケース。respawn の途中で状態の修復（refresh）が updatedAt を書き換えても、
  // それを「ユーザーが新たに停止した」と誤認して新しいホストを kill せず、1 回目の試行で成功すること。
  // spy で「新ホスト起動後の最初の状態読み込み時点」のワーカー記録を捕まえ、新しい workerPid が既に記録済みであることも確認する。
  it('respawns a refreshed stopped session on the first attempt', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const seedHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(999_999_002),
    });
    const result = (await seedHandler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const state = await readAgentViewSessionState(result.sessionId, {
      globalDir,
    });
    if (!state) {
      throw new Error('Missing test session state.');
    }
    // A supervisor dying inside the graceful-stop window leaves the record
    // claiming the worker is still alive.
    //
    // 日本語
    // 正常停止の猶予期間に監視プロセスが終了すると、
    // レコード上はワーカーが稼働中のままになる。
    await writeAgentViewSessionState(
      {
        ...state,
        sessionState: 'stopped',
        processState: 'alive',
        attachState: 'detached',
      },
      { globalDir },
    );
    const hosts: FakePtyHost[] = [];
    const readState = supervisorStore.readAgentViewSessionState;
    let spawned = false;
    let workerAtFirstPostSpawnRead: AgentViewWorkerFile | undefined;
    const readSpy = vi
      .spyOn(supervisorStore, 'readAgentViewSessionState')
      .mockImplementation(async (...args) => {
        if (spawned && !workerAtFirstPostSpawnRead) {
          workerAtFirstPostSpawnRead = await readAgentViewWorker(
            result.sessionId,
            { globalDir },
          );
        }
        return readState(...args);
      });
    const recoveredHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        const host = fakePtyHost(999_999_005);
        hosts.push(host);
        spawned = true;
        return host;
      },
    });

    try {
      await expect(
        recoveredHandler.respawn?.({ sessionId: result.sessionId }),
      ).resolves.toEqual({ sessionId: result.sessionId, respawned: true });
    } finally {
      readSpy.mockRestore();
    }
    expect(workerAtFirstPostSpawnRead).toMatchObject({
      hostPid: 999_999_001,
      workerPid: 999_999_005,
    });
    // The refresh repairs the record with a new updatedAt; the respawn must
    // not mistake that rewrite for a user stop and kill the fresh host.
    //
    // 日本語
    // 更新処理は新しい updatedAt を書いてレコードを修復する。再起動処理で
    // この書き換えをユーザーによる停止と誤認し、新しいホストを強制終了してはいけない。
    expect(hosts).toHaveLength(1);
    expect(hosts[0]?.killedWith).toBeUndefined();
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      sessionState: 'starting',
      processState: 'starting',
    });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】再起動後のデーモンが、メモリ上に持たないホストの PID をディスクの記録から読んだ場合、
  // その PID が生きているように見えても（process.kill を spy で常に成功させている）本人確認できないので、
  // stop / respawn は拒否し、生存確認（signal 0）以外のシグナルを一切送らないこと。
  // PID が再利用されて無関係なプロセスを kill する事故を防ぐ fail-closed 設計。状態も書き換えない。
  it('fails closed instead of signaling unauthenticated stored pids', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const seedHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(999_999_002, 999_999_001),
    });
    const result = (await seedHandler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      const recoveredHandler = createAgentViewSupervisorHandler({
        globalDir,
        platform: 'linux',
        launchPtyHost: async () => fakePtyHost(999_999_003, 999_999_004),
      });
      await expect(
        recoveredHandler.stop?.({ sessionId: result.sessionId }),
      ).rejects.toThrow('identity cannot be verified');
      await expect(
        recoveredHandler.respawn?.({ sessionId: result.sessionId }),
      ).rejects.toThrow();
      const signalled = killSpy.mock.calls
        .filter(([, signal]) => signal !== 0)
        .map(([pid]) => pid);
      expect(signalled).toEqual([]);
      await expect(
        readAgentViewSessionState(result.sessionId, { globalDir }),
      ).resolves.toMatchObject({
        sessionState: 'starting',
        processState: 'starting',
      });
    } finally {
      killSpy.mockRestore();
    }

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】ワーカー記録ファイル（worker.json）が壊れて読めない場合、生死を判断できないので
  // stop を「一時的に読めない」で拒否し、状態を勝手に終了扱いにしないこと。
  it('fails closed when worker liveness data is unreadable', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const seedHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const result = (await seedHandler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const workerPath = getAgentViewSessionPaths(result.sessionId, {
      globalDir,
    }).workerPath;
    await fs.writeFile(workerPath, '{ invalid json');
    const recoveredHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
    });

    await expect(
      recoveredHandler.stop?.({ sessionId: result.sessionId }),
    ).rejects.toThrow('temporarily unreadable');
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({ processState: 'starting' });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】記録上は working / alive だが、記録された PID がもう存在しない（偽の PID 999_999_xxx。
  // process.kill はモックしていないので生存確認に失敗する）場合、list 時の修復（heal）で
  // failed / exited の終端状態にし、ワーカー記録から古い hostPid / workerPid を消すこと
  // （後で再利用された PID を誤って操作しないため）。
  it('clears stale worker pids with the terminal heal', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const seedHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(999_999_002, 999_999_001),
    });
    const result = (await seedHandler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    await patchSessionStateForTest(result.sessionId, globalDir, {
      sessionState: 'working',
      processState: 'alive',
    });
    const recoveredHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
    });

    await recoveredHandler.list();

    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      sessionState: 'failed',
      processState: 'exited',
    });
    const worker = JSON.parse(
      await fs.readFile(
        getAgentViewSessionPaths(result.sessionId, { globalDir }).workerPath,
        'utf8',
      ),
    ) as Record<string, unknown>;
    expect(worker).not.toHaveProperty('hostPid');
    expect(worker).not.toHaveProperty('workerPid');

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】プロンプトを積んだ後に stop し、次の send がセッションを復帰（revive）させるケース。
  // 復帰後も最初のプロンプトはキューに残り、2 つ目の send は拒否され、
  // 新しいワーカーには古い 'stop' 制御を含まず最初のプロンプトだけが届くこと。
  it('preserves a queued prompt across a stop and a send-triggered revive', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const hosts: FakePtyHost[] = [];
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        const host = fakePtyHost();
        hosts.push(host);
        return host;
      },
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    await handler.workerEvent?.({
      type: 'ready',
      sessionId: result.sessionId,
      token,
      cwd: globalDir,
    });
    await expect(
      handler.send?.({ sessionId: result.sessionId, text: 'first prompt' }),
    ).resolves.toEqual({ sessionId: result.sessionId, sent: true });
    await expect(
      handler.stop?.({ sessionId: result.sessionId }),
    ).resolves.toEqual({ sessionId: result.sessionId, stopped: true });

    // The revive keeps the accepted prompt queued (and its persisted
    // marker), so the follow-up send must reject instead of silently
    // dropping the first prompt.
    //
    // 日本語
    // 復帰時は受理済みのプロンプトを永続化したマーカーとともにキューに残す。
    // そのため、後続の送信を拒否して、
    // 最初のプロンプトが通知なしに失われることを防ぐ。
    await expect(
      handler.send?.({ sessionId: result.sessionId, text: 'second prompt' }),
    ).rejects.toThrow('is waiting for the previous response');

    // The replacement worker receives only the accepted prompt: the
    // superseded stop control was filtered before launch.
    //
    // 日本語
    // 後継ワーカーには受理済みのプロンプトだけが届く。
    // 無効になった停止の制御メッセージは起動前に取り除かれている。
    const nextToken = await readWorkerTokenForTest(result.sessionId, globalDir);
    await expect(
      handler.workerControl?.({
        sessionId: result.sessionId,
        token: nextToken,
      }),
    ).resolves.toMatchObject({
      events: [
        expect.objectContaining({ type: 'prompt', text: 'first prompt' }),
      ],
    });
    expect(hosts).toHaveLength(2);
    expect(hosts[0]?.shutdowns).toBe(1);

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】競合状態のテスト。respawn が旧ホストの退役（shutdown）をゲートで止めている間に list が走り、
  // その修復処理が旧ホスト向けの 'stop' 制御を再びキューに積み直してしまわないこと。
  // 積み直すと新しいワーカーが起動直後に停止してしまう。最終的に新ワーカーの制御キューは空であること。
  it('does not requeue a predecessor stop during respawn healing', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const hosts: FakePtyHost[] = [];
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        const host = fakePtyHost(999_999_002 + hosts.length);
        hosts.push(host);
        return host;
      },
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    await expect(
      handler.stop?.({ sessionId: result.sessionId }),
    ).resolves.toEqual({ sessionId: result.sessionId, stopped: true });

    let retireReached!: () => void;
    const reached = new Promise<void>((resolve) => {
      retireReached = resolve;
    });
    let releaseRetire!: () => void;
    const retireGate = new Promise<void>((resolve) => {
      releaseRetire = resolve;
    });
    const predecessor = hosts[0];
    predecessor!.shutdown = async () => {
      retireReached();
      await retireGate;
      predecessor!.shutdowns += 1;
      predecessor!.resolveExit(0);
    };

    const respawn = handler.respawn?.({ sessionId: result.sessionId });
    await reached;
    const listSnapshots = supervisorStore.listAgentViewSessionSnapshots;
    let snapshotsRead!: () => void;
    const read = new Promise<void>((resolve) => {
      snapshotsRead = resolve;
    });
    const snapshotSpy = vi
      .spyOn(supervisorStore, 'listAgentViewSessionSnapshots')
      .mockImplementation(async (...args) => {
        const snapshots = await listSnapshots(...args);
        snapshotsRead();
        return snapshots;
      });
    const list = handler.list();
    await read;
    await expect(list).resolves.toHaveLength(1);
    snapshotSpy.mockRestore();
    releaseRetire();

    await expect(respawn).resolves.toEqual({
      sessionId: result.sessionId,
      respawned: true,
    });
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    await expect(
      handler.workerControl?.({ sessionId: result.sessionId, token }),
    ).resolves.toMatchObject({ events: [] });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】本人確認できない記録上のワーカーに対する stop は拒否され、'stop' 制御もキューに積まれないこと
  // （後から同じトークンで接続してきたワーカーが停止してしまうのを防ぐ）。シグナルも送らない。
  it('does not queue a stop control for an unauthenticated stored worker', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const seedHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(999_999_002, 999_999_001),
    });
    const result = (await seedHandler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      const recoveredHandler = createAgentViewSupervisorHandler({
        globalDir,
        platform: 'linux',
        launchPtyHost: async () => fakePtyHost(999_999_003, 999_999_004),
      });
      await expect(
        recoveredHandler.stop?.({ sessionId: result.sessionId }),
      ).rejects.toThrow('identity cannot be verified');
      await expect(
        recoveredHandler.workerControl?.({
          sessionId: result.sessionId,
          token,
        }),
      ).resolves.toMatchObject({ events: [] });
      expect(killSpy.mock.calls.filter(([, signal]) => signal !== 0)).toEqual(
        [],
      );
    } finally {
      killSpy.mockRestore();
    }

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】kill（SIGKILL 送信後、ホスト終了待ち）の最中に respawn が来ても、kill が完了する
  // （ホストが終了する）までは新しいホストを起動しないこと。終了後に respawn が進み、ホストは 2 つになる。
  it('serializes kill with a concurrent respawn', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const hosts: FakePtyHost[] = [];
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        const host = fakePtyHost(999_999_002 + hosts.length);
        hosts.push(host);
        return host;
      },
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const first = hosts[0];
    if (!first) throw new Error('Missing first PTY host.');
    first.kill = (signal) => {
      first.killedWith = signal;
    };

    const killing = handler.kill?.({ sessionId: result.sessionId });
    await waitFor(() => first.killedWith === 'SIGKILL');
    const respawning = handler.respawn?.({ sessionId: result.sessionId });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(hosts).toHaveLength(1);

    first.resolveExit(1);
    await expect(killing).resolves.toMatchObject({ killed: true });
    await expect(respawning).resolves.toMatchObject({ respawned: true });
    expect(hosts).toHaveLength(2);
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      sessionState: 'starting',
      processState: 'starting',
    });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】kill してもホストが終了しない場合、終了待ちが無期限にならず、約 10 秒で
  // 'Timed out waiting' のエラーになること。偽タイマーで 10_001ms 進めて確認する。
  it('bounds the wait when a killed host never exits', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const host = fakePtyHost();
    let markKillCalled = () => {};
    const killCalled = new Promise<void>((resolve) => {
      markKillCalled = resolve;
    });
    host.kill = (signal) => {
      host.killedWith = signal;
      markKillCalled();
    };
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => host,
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };

    vi.useFakeTimers();
    try {
      const killing = handler.kill?.({
        sessionId: result.sessionId,
      }) as Promise<unknown>;
      await killCalled;
      const outcome = killing?.then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(10_001);
      await expect(outcome).resolves.toMatchObject({
        message: expect.stringContaining('Timed out waiting'),
      });
    } finally {
      vi.useRealTimers();
    }

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】管理操作をまとめて検証する長いテスト:
  // 1. 起動中（starting）は respawn を拒否し、respawn({ all: true }) ではスキップ理由を返す
  // 2. logs は PTY ホストの出力バッファを返す
  // 3. stop は kill せず 'stop' 制御を積み（正常終了の依頼）、状態は stopped / alive
  // 4. kill 後の respawn は、記録に残る古い実行ファイルパス（/old/qwen）ではなく現在の CLI のパスで
  //    --resume=<id> 付きで起動し直し、起動記録も更新する（CLI の更新後も新しい版で再開するため）
  // 5. rename は前後の空白を除去し、空白のみなら表示名を消す。pin で固定/解除できる
  // 6. remove でロスターから消え、ownership が unmanaged になり、以後の操作は「管理対象外」で拒否される
  it('manages logs, stop, respawn, and remove for a dispatched session', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const hosts: FakePtyHost[] = [];
    const launches: AgentViewLaunchFile[] = [];
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async (launch) => {
        launches.push(launch);
        const host = fakePtyHost(999_999_002 + hosts.length);
        hosts.push(host);
        return host;
      },
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    hosts[0]?.output.append('hello from worker');

    await expect(
      handler.respawn?.({ sessionId: result.sessionId }),
    ).rejects.toThrow(
      `Agent View session ${result.sessionId} cannot be respawned: its process is starting.`,
    );
    await expect(handler.respawn?.({ all: true })).resolves.toEqual({
      all: true,
      results: [
        {
          sessionId: result.sessionId,
          skipped: true,
          reason: 'its process is starting',
        },
      ],
    });

    await expect(
      handler.logs?.({ sessionId: result.sessionId }),
    ).resolves.toMatchObject({
      sessionId: result.sessionId,
      output: 'hello from worker',
      live: true,
    });

    await expect(
      handler.stop?.({ sessionId: result.sessionId }),
    ).resolves.toEqual({
      sessionId: result.sessionId,
      stopped: true,
    });
    expect(hosts[0]?.killedWith).toBeUndefined();
    await expect(
      handler.workerControl?.({ sessionId: result.sessionId, token }),
    ).resolves.toMatchObject({
      events: [
        {
          type: 'stop',
          sequence: 1,
          at: expect.any(String),
        },
      ],
    });
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      sessionState: 'stopped',
      processState: 'alive',
    });
    const staleLaunch = await readAgentViewLaunch(result.sessionId, {
      globalDir,
    });
    if (!staleLaunch) {
      throw new Error('expected launch record');
    }
    await writeAgentViewLaunch(
      {
        ...staleLaunch,
        entrypoint: '/old/qwen',
        argv: ['/old/node', '/old/qwen', '--resume', result.sessionId],
      },
      { globalDir },
    );
    await handler.kill?.({ sessionId: result.sessionId });
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      sessionState: 'stopped',
      processState: 'exited',
    });

    await expect(
      handler.respawn?.({ sessionId: result.sessionId }),
    ).resolves.toEqual({
      sessionId: result.sessionId,
      respawned: true,
    });
    expect(hosts).toHaveLength(2);
    expect(launches[1]).toMatchObject({
      entrypoint: process.argv[1],
      argv: [process.execPath, process.argv[1], `--resume=${result.sessionId}`],
    });
    await expect(
      readAgentViewLaunch(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      entrypoint: process.argv[1],
      argv: [process.execPath, process.argv[1], `--resume=${result.sessionId}`],
    });
    await expect(
      readAgentViewWorker(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      workerPid: 999_999_003,
    });

    await expect(
      handler.rename?.({
        sessionId: result.sessionId,
        displayName: '  Build Fix  ',
      }),
    ).resolves.toEqual({
      sessionId: result.sessionId,
      displayName: 'Build Fix',
    });
    await expect(
      handler.pin?.({ sessionId: result.sessionId }),
    ).resolves.toEqual({
      sessionId: result.sessionId,
      pinned: true,
    });
    await expect(readAgentViewRoster({ globalDir })).resolves.toMatchObject({
      sessions: [
        expect.objectContaining({
          sessionId: result.sessionId,
          displayName: 'Build Fix',
          pinned: true,
        }),
      ],
    });

    await expect(
      handler.pin?.({ sessionId: result.sessionId, pinned: false }),
    ).resolves.toEqual({
      sessionId: result.sessionId,
      pinned: false,
    });
    await expect(
      handler.rename?.({ sessionId: result.sessionId, displayName: '   ' }),
    ).resolves.toEqual({
      sessionId: result.sessionId,
      displayName: '',
    });
    const renamedRoster = await readAgentViewRoster({ globalDir });
    expect(renamedRoster.sessions[0]).toMatchObject({
      sessionId: result.sessionId,
      pinned: false,
    });
    expect(renamedRoster.sessions[0]?.displayName).toBeUndefined();

    await expect(
      handler.remove?.({ sessionId: result.sessionId }),
    ).resolves.toEqual({
      sessionId: result.sessionId,
      removed: true,
    });
    await expect(readAgentViewRoster({ globalDir })).resolves.toMatchObject({
      sessions: [],
    });
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      ownership: 'unmanaged',
    });
    await expect(handler.list()).resolves.toEqual([]);
    await expect(
      handler.respawn?.({ sessionId: result.sessionId }),
    ).rejects.toThrow(`Agent View session ${result.sessionId} is not managed.`);
    await expect(
      handler.logs?.({ sessionId: result.sessionId }),
    ).rejects.toThrow(`Agent View session ${result.sessionId} is not managed.`);
    await expect(handler.respawn?.({ all: true })).resolves.toEqual({
      all: true,
      results: [],
    });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】稼働中のホストが予期せず非ゼロ終了コードで終了したら、セッションを failed / exited にすること。
  // ホストの終了監視（exited Promise）は非同期なので、waitForSessionState でポーリングして待つ。
  it('maps an unplanned non-zero exit of a live session to failed', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const hosts: FakePtyHost[] = [];
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        const host = fakePtyHost();
        hosts.push(host);
        return host;
      },
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    await handler.workerEvent?.({
      type: 'ready',
      sessionId: result.sessionId,
      token,
      cwd: globalDir,
    });

    hosts[0]?.resolveExit(1);
    await waitForSessionState(
      result.sessionId,
      globalDir,
      (state) =>
        state.sessionState === 'failed' && state.processState === 'exited',
    );

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】稼働中のホストが終了コード 0 で終了したら、正常完了として completed / exited にすること。
  it('maps a clean exit of a live session to completed', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const hosts: FakePtyHost[] = [];
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        const host = fakePtyHost();
        hosts.push(host);
        return host;
      },
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    await handler.workerEvent?.({
      type: 'ready',
      sessionId: result.sessionId,
      token,
      cwd: globalDir,
    });

    hosts[0]?.resolveExit(0);
    await waitForSessionState(
      result.sessionId,
      globalDir,
      (state) =>
        state.sessionState === 'completed' && state.processState === 'exited',
    );

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】ホストへの接続が切れた（'unreachable'）だけでは、ホストが死んだとは断定できない。
  // peek の live は false になるが、セッション状態は idle / alive のまま終端状態にせず、
  // ホストの PID にシグナルも送らないこと（再接続で復帰できる余地を残す）。
  it('does not turn an unreachable remote host into a terminal verdict', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const host = fakePtyHost();
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => host,
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    await handler.workerEvent?.({
      type: 'ready',
      sessionId: result.sessionId,
      token,
      cwd: globalDir,
    });

    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      host.resolveUnreachable();
      await vi.waitFor(async () => {
        await expect(
          handler.peek?.({ sessionId: result.sessionId }),
        ).resolves.toMatchObject({ live: false });
      });
      await expect(
        readAgentViewSessionState(result.sessionId, { globalDir }),
      ).resolves.toMatchObject({
        sessionState: 'idle',
        processState: 'alive',
      });
      expect(killSpy.mock.calls.filter(([, signal]) => signal !== 0)).toEqual(
        [],
      );
    } finally {
      killSpy.mockRestore();
    }

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】キュー済みプロンプトの記録時刻と同じミリ秒のワーカーイベント（needs_input）が来ても、
  // それは送信受理より前に発生した可能性があるので、キューを消化済みとみなさないこと（取りこぼし防止）。
  it('keeps a queued prompt marker that is newer than the worker event', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    await handler.workerEvent?.({
      type: 'ready',
      sessionId: result.sessionId,
      token,
      cwd: globalDir,
    });
    await expect(
      handler.send?.({ sessionId: result.sessionId, text: 'queued prompt' }),
    ).resolves.toEqual({ sessionId: result.sessionId, sent: true });
    await expect(
      readAgentViewActivity(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({ queuedPromptCount: 1 });

    const queuedAt = (
      await readAgentViewActivity(result.sessionId, { globalDir })
    )?.lastQueuedPromptAt;
    if (!queuedAt) throw new Error('Missing queued prompt timestamp.');
    // Millisecond-equal events can still predate the accepted send, so they
    // must not dequeue the fresh marker.
    //
    // 日本語
    // ミリ秒の値が同じイベントでも、送信を受理する前に発生した可能性がある。
    // そのイベントで新しいマーカーをキューから外してはいけない。
    await handler.workerEvent?.({
      type: 'state',
      sessionId: result.sessionId,
      token,
      sessionState: 'needs_input',
      waitingFor: 'response',
      at: queuedAt,
    });
    await expect(
      readAgentViewActivity(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      queuedPromptCount: 1,
      queuedPromptPreview: 'queued prompt',
    });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】休止処理中（processState: 'hibernating'）にホストが非ゼロ終了した場合は、
  // 正常な休止完了（hibernated）ではなく failed / exited として記録すること。
  it('labels a host crash while hibernating as failed', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const hosts: FakePtyHost[] = [];
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        const host = fakePtyHost();
        hosts.push(host);
        return host;
      },
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    await handler.workerEvent?.({
      type: 'ready',
      sessionId: result.sessionId,
      token,
      cwd: globalDir,
    });
    await patchSessionStateForTest(result.sessionId, globalDir, {
      processState: 'hibernating',
    });

    hosts[0]?.resolveExit(1);
    // A crash mid-hibernation is a failure, not a clean hibernation.
    //
    // 日本語
    // 休止処理の途中でクラッシュした場合は、休止完了ではなく失敗として扱う。
    await waitForSessionState(
      result.sessionId,
      globalDir,
      (state) =>
        state.sessionState === 'failed' && state.processState === 'exited',
    );

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】respawn 後に旧ホストの終了通知が遅れて届いても、新しいセッション状態（starting）や
  // 新しいワーカー PID の記録を上書きしないこと。一定時間ポーリングして一度も上書きされないことを確認する。
  it('ignores stale host exits after a session respawns', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const hosts: FakePtyHost[] = [];
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        const host = fakePtyHost(999_999_002 + hosts.length);
        hosts.push(host);
        return host;
      },
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const state = await readAgentViewSessionState(result.sessionId, {
      globalDir,
    });
    if (!state) {
      throw new Error('expected session state');
    }
    await writeAgentViewSessionState(
      {
        ...state,
        sessionState: 'completed',
        processState: 'exited',
      },
      { globalDir },
    );

    await expect(
      handler.respawn?.({ sessionId: result.sessionId }),
    ).resolves.toEqual({
      sessionId: result.sessionId,
      respawned: true,
    });
    hosts[0]?.resolveExit(1);
    // Poll across a bounded window: the stale host exit must never clobber
    // the respawned session's state.
    //
    // 日本語
    // 時間を区切ってポーリングし、旧ホストが終了しても
    // 再起動したセッションの状態が上書きされないことを確認する。
    for (let attempt = 0; attempt < 20; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      await expect(
        readAgentViewSessionState(result.sessionId, { globalDir }),
      ).resolves.toMatchObject({
        sessionState: 'starting',
        processState: 'starting',
      });
    }
    await expect(
      readAgentViewWorker(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      workerPid: 999_999_003,
    });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】管理対象外（unmanaged）になった終了済みセッションの記録（墓標 = tombstone）は、
  // 保持期限を過ぎたものだけ list 時に削除されること。now を注入して現在時刻を固定し、
  // 20 日前の記録は消え、1 日前の記録は残ることを確認する。
  it('garbage collects only expired unmanaged tombstones', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    await writeAgentViewSessionState(
      managedSessionStateForTest('expired', globalDir, {
        ownership: 'unmanaged',
        processState: 'exited',
        updatedAt: '2026-08-01T00:00:00.000Z',
      }),
      { globalDir },
    );
    await writeAgentViewSessionState(
      managedSessionStateForTest('recent', globalDir, {
        ownership: 'unmanaged',
        processState: 'exited',
        updatedAt: '2026-08-20T00:00:00.000Z',
      }),
      { globalDir },
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      now: () => new Date('2026-08-21T00:00:00.000Z'),
    });

    await expect(handler.list()).resolves.toEqual([]);
    await expect(
      readAgentViewSessionState('expired', { globalDir }),
    ).resolves.toBeUndefined();
    await expect(
      readAgentViewSessionState('recent', { globalDir }),
    ).resolves.toMatchObject({ ownership: 'unmanaged' });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】remove はホストを（kill ではなく）正常停止し、ロスターから外して ownership を unmanaged にするが、
  // セッション記録の worktree 情報は書き換えないこと（worktree の後始末は Agent View の remove の責務外）。
  it('removes Agent View ownership without touching legacy worktree metadata', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const hosts: FakePtyHost[] = [];
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => {
        const host = fakePtyHost(999_999_002 + hosts.length);
        hosts.push(host);
        return host;
      },
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const state = await readAgentViewSessionState(result.sessionId, {
      globalDir,
    });
    if (!state) {
      throw new Error('Missing test session state.');
    }
    await writeAgentViewSessionState(
      {
        ...state,
        worktree: {
          mode: 'worktree',
          path: '/workspace/project/.qwen/worktrees/agent-1234567',
          owner: 'agent-view',
        },
      },
      { globalDir },
    );

    await expect(
      handler.remove?.({ sessionId: result.sessionId }),
    ).resolves.toEqual({
      sessionId: result.sessionId,
      removed: true,
    });
    expect(hosts[0]?.killedWith).toBeUndefined();
    expect(hosts[0]?.shutdowns).toBe(1);
    await expect(readAgentViewRoster({ globalDir })).resolves.toMatchObject({
      sessions: [],
    });
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      ownership: 'unmanaged',
      processState: 'exited',
      worktree: {
        mode: 'worktree',
        owner: 'agent-view',
      },
    });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】remove の途中（ownership: 'removing'）でデーモンが落ちた場合、再起動後の list で
  // 残りの処理を完了させ、ロスターから消して unmanaged / exited にすること。
  it('finishes an interrupted remove after a daemon restart', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const seedHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const { sessionId } = (await seedHandler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const state = await readAgentViewSessionState(sessionId, { globalDir });
    if (!state) throw new Error('Missing test session.');
    await writeAgentViewSessionState(
      { ...state, ownership: 'removing' },
      { globalDir },
    );
    const restarted = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
    });

    await expect(restarted.list()).resolves.toEqual([]);
    await expect(readAgentViewRoster({ globalDir })).resolves.toMatchObject({
      sessions: [],
    });
    await expect(
      readAgentViewSessionState(sessionId, { globalDir }),
    ).resolves.toMatchObject({
      ownership: 'unmanaged',
      processState: 'exited',
    });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】存在しないセッション ID への管理操作は「見つからない」エラーで拒否されること。
  it('rejects unknown session management requests', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
    });

    await expect(
      handler.remove?.({ sessionId: 'missing-session' }),
    ).rejects.toThrow('No Agent View session found for missing-session.');

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】空白だけのプロンプトでの dispatch は拒否されること（入力検証）。
  it('rejects a dispatch with a blank prompt', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });

    await expect(
      handler.dispatch?.({ prompt: '   ', cwd: globalDir }),
    ).rejects.toThrow('Agent View dispatch prompt cannot be empty.');

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】空白だけ・空文字の send / answer は拒否されること（入力検証）。
  it('rejects send and answer with blank text', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const sessionId = '123e4567-e89b-12d3-a456-426614174000';
    await writeAgentViewSessionState(
      managedSessionStateForTest(sessionId, globalDir),
      { globalDir },
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });

    await expect(handler.send?.({ sessionId, text: '   ' })).rejects.toThrow(
      'Agent View message text is required.',
    );
    await expect(handler.answer?.({ sessionId, text: '' })).rejects.toThrow(
      'Agent View message text is required.',
    );

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】ID の前方一致で複数のセッションに該当する場合は、どちらかを推測せず
  // 「曖昧なのでもっと長い ID を使う」ように拒否すること（誤ったセッションへの送信を防ぐ）。
  it('rejects an ambiguous session id prefix', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    await writeAgentViewSessionState(
      managedSessionStateForTest(
        'aaaaaaaa-0000-0000-0000-000000000001',
        globalDir,
      ),
      { globalDir },
    );
    await writeAgentViewSessionState(
      managedSessionStateForTest(
        'aaaaaaaa-0000-0000-0000-000000000002',
        globalDir,
      ),
      { globalDir },
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });

    await expect(
      handler.send?.({ sessionId: 'aaaaaaaa', text: 'hello' }),
    ).rejects.toThrow(
      'Agent View session id aaaaaaaa is ambiguous. Use a longer id.',
    );

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】subscribe したクライアント（Agent View の一覧画面など）に、dispatch やワーカーの状態通知の
  // たびに 'changed' イベントの行が送られること。購読応答 1 回 + 変更通知が累計 2 回以上届くまで待つ。
  it('notifies subscribers when session state changes', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const socket = new FakeAttachSocket();

    await handler.subscribe?.(undefined, socket as unknown as Socket, 'sub-1');
    await socket.waitForOutput('sub-1');

    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    await socket.waitForOutput('"type":"changed"');
    await handler.workerEvent?.({
      type: 'state',
      sessionId: result.sessionId,
      token,
      sessionState: 'idle',
    });
    await waitFor(
      () => socket.output().split('"type":"changed"').length >= 3,
      (notify) => {
        setTimeout(notify, 10);
      },
    );

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】休止（hibernation: アイドルなワーカーを停止して資源を解放し、後で --resume で復帰させる）の対象条件を検証する。
  // now を 00:00:10 に固定し idleMs: 1000 にしているので、最終活動（00:00:00）から十分時間が経った扱いになる。
  // - 心拍（heartbeat）は lastHeartbeatAt だけを更新し、最終活動時刻（lastActivityAt）は延長しない
  // - idle → 休止される（ホストは kill ではなく shutdown で正常停止され、状態は idle / hibernated）
  // - working と（ブロッキングな）needs_input は休止しない。応答待ちでも inputKind: 'soft'（任意の追加入力待ち）なら休止する
  // - 端末接続中（attached）と固定（pinned）のセッションは休止しない
  // - completed は休止する
  it('hibernates only idle or completed detached unpinned live sessions', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const hosts: FakePtyHost[] = [];
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      hibernationPolicy: { idleMs: 1000, autoExit: false },
      now: () => new Date('2026-07-17T00:00:10.000Z'),
      launchPtyHost: async () => {
        const host = fakePtyHost(999_999_002 + hosts.length);
        hosts.push(host);
        return host;
      },
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);

    await handler.workerEvent?.({
      type: 'ready',
      sessionId: result.sessionId,
      token,
      cwd: globalDir,
      at: '2026-07-17T00:00:00.000Z',
    });
    await handler.workerEvent?.({
      type: 'heartbeat',
      sessionId: result.sessionId,
      token,
      at: '2026-07-17T00:00:05.000Z',
    });
    await expect(
      readAgentViewActivity(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      lastActivityAt: '2026-07-17T00:00:00.000Z',
    });
    await expect(
      readAgentViewWorker(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      lastHeartbeatAt: '2026-07-17T00:00:05.000Z',
    });
    await expect(handler.hibernateIdleSessions()).resolves.toEqual({
      hibernated: [result.sessionId],
    });
    expect(hosts[0]?.shutdowns).toBe(1);
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({ processState: 'hibernated' });
    await new Promise((resolve) => setImmediate(resolve));
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      sessionState: 'idle',
      processState: 'hibernated',
    });

    await handler.respawn?.({ sessionId: result.sessionId });
    await writeSessionStateForTest(result.sessionId, globalDir, 'working');
    await expect(handler.hibernateIdleSessions()).resolves.toEqual({
      hibernated: [],
    });
    expect(hosts[1]?.killedWith).toBeUndefined();

    await writeSessionStateForTest(result.sessionId, globalDir, 'needs_input');
    await expect(handler.hibernateIdleSessions()).resolves.toEqual({
      hibernated: [],
    });
    expect(hosts[1]?.killedWith).toBeUndefined();

    await writeAgentViewActivity(
      result.sessionId,
      {
        schemaVersion: 1,
        waitingFor: 'response',
        inputKind: 'soft',
        lastActivityAt: '2026-07-17T00:00:00.000Z',
        capabilities: [],
      },
      { globalDir },
    );
    await expect(handler.hibernateIdleSessions()).resolves.toEqual({
      hibernated: [result.sessionId],
    });
    expect(hosts[1]?.shutdowns).toBe(1);

    await handler.respawn?.({ sessionId: result.sessionId });
    await writeSessionStateForTest(result.sessionId, globalDir, 'idle');
    await patchSessionStateForTest(result.sessionId, globalDir, {
      attachState: 'attached',
    });
    await expect(handler.hibernateIdleSessions()).resolves.toEqual({
      hibernated: [],
    });
    expect(hosts[2]?.killedWith).toBeUndefined();

    await patchSessionStateForTest(result.sessionId, globalDir, {
      attachState: 'detached',
    });
    await handler.pin?.({ sessionId: result.sessionId, pinned: true });
    await expect(handler.hibernateIdleSessions()).resolves.toEqual({
      hibernated: [],
    });
    expect(hosts[2]?.killedWith).toBeUndefined();

    await handler.pin?.({ sessionId: result.sessionId, pinned: false });
    await writeSessionStateForTest(result.sessionId, globalDir, 'completed');
    await expect(handler.hibernateIdleSessions()).resolves.toEqual({
      hibernated: [result.sessionId],
    });
    expect(hosts[2]?.shutdowns).toBe(1);

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】競合状態のテスト。休止の巡回（sweep）がスナップショットを読んだ後、そのセッションに休止の印を付ける前に
  // send が届いた場合、そのセッション（first）は休止されず alive のまま残り、プロンプトもワーカーに届くこと。
  // 巡回は updatedAt の新しい順に処理するので、second の shutdown をゲートで止めると、first の処理前で巡回が止まる。
  // その隙に first へ send し、ゲート解放後の結果で second だけが休止されたことを確認する。
  it('restores alive when a prompt lands inside the hibernation mark window', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const hosts: FakePtyHost[] = [];
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      hibernationPolicy: { idleMs: 1000, autoExit: false },
      now: () => new Date('2026-07-17T00:00:10.000Z'),
      launchPtyHost: async () => {
        const host = fakePtyHost(999_999_002 + hosts.length);
        hosts.push(host);
        return host;
      },
    });
    const first = (await handler.dispatch?.({
      prompt: 'task A',
      cwd: globalDir,
    })) as { sessionId: string };
    const second = (await handler.dispatch?.({
      prompt: 'task B',
      cwd: globalDir,
    })) as { sessionId: string };
    await writeSessionStateForTest(first.sessionId, globalDir, 'idle');
    await writeSessionStateForTest(second.sessionId, globalDir, 'idle');
    // The sweep processes snapshots newest-updatedAt first: second (:03)
    // before first (:02), so gating second's shutdown suspends the sweep
    // ahead of first's mark.
    //
    // 日本語
    // 休止対象の巡回では、updatedAt が新しい順にスナップショットを処理する。
    // 2 番目（:03）が 1 番目（:02）より先なので、2 番目の停止処理を保留すると
    // 1 番目に休止の印を付ける前に巡回が止まる。
    await patchSessionStateForTest(second.sessionId, globalDir, {
      updatedAt: '2026-07-17T00:00:03.000Z',
    });
    await patchSessionStateForTest(first.sessionId, globalDir, {
      updatedAt: '2026-07-17T00:00:02.000Z',
    });

    let gateReached!: () => void;
    const reached = new Promise<void>((resolve) => {
      gateReached = resolve;
    });
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const gatedHost = hosts[1];
    gatedHost!.shutdown = async () => {
      gateReached();
      await gate;
      // The sweep now confirms the exit before the hibernated verdict: the
      // gated drain must settle the exit like a real drain completing.
      //
      // 日本語
      // 巡回処理は休止を確定する前に終了を確認する。
      // 保留していた終了前処理でも、実際に完了したときと同様に終了を確定させる必要がある。
      gatedHost!.shutdowns += 1;
      gatedHost!.resolveExit(0);
    };

    const sweep = handler.hibernateIdleSessions();
    await reached;
    // A real send lands on first after the sweep's snapshot read. The prompt
    // lock serializes its durable write ahead of hibernation's final gate.
    //
    // 日本語
    // 巡回処理がスナップショットを読み取った後、1 番目に実際の送信が届く。
    // プロンプトのロックにより、休止の最終確認より先にその送信内容を永続化する。
    await expect(
      handler.send?.({ sessionId: first.sessionId, text: 'late prompt' }),
    ).resolves.toEqual({ sessionId: first.sessionId, sent: true });
    releaseGate();

    await expect(sweep).resolves.toEqual({ hibernated: [second.sessionId] });
    await expect(
      readAgentViewSessionState(first.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      sessionState: 'idle',
      processState: 'alive',
    });
    await expect(
      readAgentViewSessionState(second.sessionId, { globalDir }),
    ).resolves.toMatchObject({ processState: 'hibernated' });
    expect(hosts[0]?.killedWith).toBeUndefined();
    const firstToken = await readWorkerTokenForTest(first.sessionId, globalDir);
    await expect(
      handler.workerControl?.({
        sessionId: first.sessionId,
        token: firstToken,
      }),
    ).resolves.toMatchObject({
      events: [
        expect.objectContaining({ type: 'prompt', text: 'late prompt' }),
      ],
    });

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】supervisor の自動終了条件: 全管理セッションが休止済みで、かつ購読者（subscribe 中のクライアント）が
  // いなくなったら、tickIdleHibernation が shutdownRequested: true を返し onShutdown を呼ぶこと。
  // 購読者がいる間は休止だけ行い、終了しない。autoExitGraceMs: 0 で猶予期間なし。
  it('auto-exits after every managed worker is hibernated and subscribers leave', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const onShutdown = vi.fn();
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      onShutdown,
      hibernationPolicy: { idleMs: 1000, autoExitGraceMs: 0 },
      now: () => new Date('2026-07-17T00:00:10.000Z'),
      launchPtyHost: async () => fakePtyHost(),
    });
    const socket = new FakeAttachSocket();
    await handler.subscribe?.(undefined, socket as unknown as Socket, 'sub-1');
    await socket.waitForOutput('sub-1');
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    await handler.workerEvent?.({
      type: 'ready',
      sessionId: result.sessionId,
      token,
      cwd: globalDir,
      at: '2026-07-17T00:00:00.000Z',
    });

    await expect(handler.tickIdleHibernation()).resolves.toEqual({
      hibernated: [result.sessionId],
      shutdownRequested: false,
    });
    expect(onShutdown).not.toHaveBeenCalled();

    socket.closeInput();
    await expect(handler.tickIdleHibernation()).resolves.toEqual({
      hibernated: [],
      shutdownRequested: true,
    });
    expect(onShutdown).toHaveBeenCalledOnce();

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】自動終了しない 3 つのケースをまとめて検証する:
  // 1. 管理セッションが 1 つも無い（空）: 起動直後に即終了しないため
  // 2. まだ稼働中（休止していない）のワーカーがある
  // 3. autoExit: false で無効化されている（休止は行うが終了はしない）
  it('does not auto-exit when disabled, empty, or a worker is still alive', async () => {
    const emptyDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const emptyShutdown = vi.fn();
    const emptyHandler = createAgentViewSupervisorHandler({
      globalDir: emptyDir,
      platform: 'linux',
      onShutdown: emptyShutdown,
      hibernationPolicy: { idleMs: 1000, autoExitGraceMs: 0 },
      now: () => new Date('2026-07-17T00:00:10.000Z'),
    });
    await expect(emptyHandler.tickIdleHibernation()).resolves.toEqual({
      hibernated: [],
      shutdownRequested: false,
    });
    expect(emptyShutdown).not.toHaveBeenCalled();
    await fs.rm(emptyDir, { recursive: true, force: true });

    const activeDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const activeShutdown = vi.fn();
    const activeHandler = createAgentViewSupervisorHandler({
      globalDir: activeDir,
      platform: 'linux',
      onShutdown: activeShutdown,
      hibernationPolicy: { idleMs: 1000, autoExitGraceMs: 0 },
      now: () => new Date('2026-07-17T00:00:10.000Z'),
      launchPtyHost: async () => fakePtyHost(),
    });
    await activeHandler.dispatch?.({
      prompt: 'write tests',
      cwd: activeDir,
    });
    await expect(activeHandler.tickIdleHibernation()).resolves.toEqual({
      hibernated: [],
      shutdownRequested: false,
    });
    expect(activeShutdown).not.toHaveBeenCalled();
    await fs.rm(activeDir, { recursive: true, force: true });

    const disabledDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const disabledShutdown = vi.fn();
    const disabledHandler = createAgentViewSupervisorHandler({
      globalDir: disabledDir,
      platform: 'linux',
      onShutdown: disabledShutdown,
      hibernationPolicy: {
        idleMs: 1000,
        autoExit: false,
        autoExitGraceMs: 0,
      },
      now: () => new Date('2026-07-17T00:00:10.000Z'),
      launchPtyHost: async () => fakePtyHost(),
    });
    const result = (await disabledHandler.dispatch?.({
      prompt: 'write tests',
      cwd: disabledDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, disabledDir);
    await disabledHandler.workerEvent?.({
      type: 'ready',
      sessionId: result.sessionId,
      token,
      cwd: disabledDir,
      at: '2026-07-17T00:00:00.000Z',
    });
    await expect(disabledHandler.tickIdleHibernation()).resolves.toEqual({
      hibernated: [result.sessionId],
      shutdownRequested: false,
    });
    expect(disabledShutdown).not.toHaveBeenCalled();
    await fs.rm(disabledDir, { recursive: true, force: true });
  });

  // 【補足】既定の自動終了猶予期間（10 分）を検証する。購読者が去った直後や 10 分 - 1ms の時点では終了せず、
  // ちょうど 10 分経過した時点で shutdownRequested: true になること。now を関数で注入して時刻を動かしている。
  it('waits through the default supervisor auto-exit grace period', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const onShutdown = vi.fn();
    let nowMs = Date.parse('2026-07-17T00:00:10.000Z');
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      onShutdown,
      hibernationPolicy: { idleMs: 1000 },
      now: () => new Date(nowMs),
      launchPtyHost: async () => fakePtyHost(),
    });
    const socket = new FakeAttachSocket();
    await handler.subscribe?.(undefined, socket as unknown as Socket, 'sub-1');
    await socket.waitForOutput('sub-1');
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    await handler.workerEvent?.({
      type: 'ready',
      sessionId: result.sessionId,
      token,
      cwd: globalDir,
      at: '2026-07-17T00:00:00.000Z',
    });

    await expect(handler.tickIdleHibernation()).resolves.toEqual({
      hibernated: [result.sessionId],
      shutdownRequested: false,
    });

    socket.closeInput();
    await expect(handler.tickIdleHibernation()).resolves.toEqual({
      hibernated: [],
      shutdownRequested: false,
    });
    nowMs += 10 * 60 * 1000 - 1;
    await expect(handler.tickIdleHibernation()).resolves.toEqual({
      hibernated: [],
      shutdownRequested: false,
    });
    nowMs += 1;
    await expect(handler.tickIdleHibernation()).resolves.toEqual({
      hibernated: [],
      shutdownRequested: true,
    });
    expect(onShutdown).toHaveBeenCalledOnce();

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】最後の管理セッションが remove された（＝管理対象が空になった）場合は、自動終了すること。
  // 起動直後の「空」とは区別され、管理対象が居なくなった後は supervisor を残す理由が無い。
  it('auto-exits after the last managed session is removed', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const onShutdown = vi.fn();
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      onShutdown,
      hibernationPolicy: { idleMs: 1000, autoExitGraceMs: 0 },
      now: () => new Date('2026-07-17T00:00:10.000Z'),
      launchPtyHost: async () => fakePtyHost(),
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };

    await expect(
      handler.remove?.({ sessionId: result.sessionId }),
    ).resolves.toMatchObject({
      removed: true,
    });
    await expect(handler.tickIdleHibernation()).resolves.toEqual({
      hibernated: [],
      shutdownRequested: true,
    });
    expect(onShutdown).toHaveBeenCalledOnce();

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】自動終了の猶予期間（ここでは 60 秒）の途中でセッションが再び稼働（alive）した場合、
  // 猶予期間のカウントはリセットされ、再び全休止になってから改めて 60 秒待つこと。
  // ワーカー記録の hostPid をテストプロセス自身の PID にして「生きているホスト」と判定させている。
  it('restarts the auto-exit grace period after a session becomes alive again', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const onShutdown = vi.fn();
    let nowMs = Date.parse('2026-07-17T00:00:10.000Z');
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      onShutdown,
      hibernationPolicy: { idleMs: 1000, autoExitGraceMs: 60_000 },
      now: () => new Date(nowMs),
      launchPtyHost: async () => fakePtyHost(),
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    const token = await readWorkerTokenForTest(result.sessionId, globalDir);
    await handler.workerEvent?.({
      type: 'ready',
      sessionId: result.sessionId,
      token,
      cwd: globalDir,
      at: '2026-07-17T00:00:00.000Z',
    });

    await expect(handler.tickIdleHibernation()).resolves.toEqual({
      hibernated: [result.sessionId],
      shutdownRequested: false,
    });

    nowMs += 60_000;
    await patchSessionStateForTest(result.sessionId, globalDir, {
      processState: 'alive',
    });
    // Simulate a real respawn: update the worker record with a running
    // PID so refreshMissingWorkerState recognizes the session as alive.
    //
    // 日本語
    // 実際の再起動を模して、稼働中のプロセスの PID でワーカーのレコードを更新する。
    // これで refreshMissingWorkerState がセッションを稼働中と認識する。
    const worker = await readAgentViewWorker(result.sessionId, {
      globalDir,
    });
    if (worker) {
      await writeAgentViewWorker(
        result.sessionId,
        { ...worker, hostPid: process.pid },
        { globalDir },
      );
    }
    await expect(handler.tickIdleHibernation()).resolves.toEqual({
      hibernated: [],
      shutdownRequested: false,
    });

    await patchSessionStateForTest(result.sessionId, globalDir, {
      processState: 'hibernated',
    });
    await expect(handler.tickIdleHibernation()).resolves.toEqual({
      hibernated: [],
      shutdownRequested: false,
    });

    nowMs += 60_000;
    await expect(handler.tickIdleHibernation()).resolves.toEqual({
      hibernated: [],
      shutdownRequested: true,
    });
    expect(onShutdown).toHaveBeenCalledOnce();

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】adopt の途中（ownership: 'adopting'）のセッションがある間は、他が全部休止済みでも自動終了しないこと
  // （取り込み中のセッションを supervisor ごと失わないため）。
  it('does not auto-exit while an adoption is in flight', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const onShutdown = vi.fn();
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      onShutdown,
      hibernationPolicy: { idleMs: 1000, autoExitGraceMs: 0 },
      now: () => new Date('2026-07-17T00:00:10.000Z'),
      launchPtyHost: async () => fakePtyHost(),
    });
    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    await patchSessionStateForTest(result.sessionId, globalDir, {
      processState: 'hibernated',
    });
    const adoptingId = '223e4567-e89b-12d3-a456-426614174000';
    const now = new Date().toISOString();
    await writeAgentViewSessionState(
      {
        schemaVersion: 1,
        sessionId: adoptingId,
        ownership: 'adopting',
        sessionState: 'idle',
        processState: 'starting',
        attachState: 'detached',
        projectCwd: globalDir,
        originalCwd: globalDir,
        activeCwd: globalDir,
        createdAt: now,
        updatedAt: now,
        worktree: { mode: 'none' },
      },
      { globalDir },
    );

    await expect(handler.tickIdleHibernation()).resolves.toEqual({
      hibernated: [],
      shutdownRequested: false,
    });
    expect(onShutdown).not.toHaveBeenCalled();

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】古い 'adopting' レコードの PID（テストプロセス自身なので生存判定される）が本人確認できない場合、
  // メンテナンス処理はレコード・ワーカー PID・ロスターを消したり終端状態にしたりせず、そのまま残すこと。
  // また、そのセッションがあるため自動終了もしない（fail-closed）。
  it('keeps a stale adoption with live unverified pids fail-closed', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const sessionId = '223e4567-e89b-12d3-a456-426614174000';
    const staleAt = '2026-07-17T00:00:00.000Z';
    const onShutdown = vi.fn();
    await writeAgentViewSessionState(
      {
        schemaVersion: 1,
        sessionId,
        ownership: 'adopting',
        sessionState: 'idle',
        processState: 'starting',
        attachState: 'detached',
        projectCwd: globalDir,
        originalCwd: globalDir,
        activeCwd: globalDir,
        createdAt: staleAt,
        updatedAt: staleAt,
        worktree: { mode: 'none' },
      },
      { globalDir },
    );
    await writeAgentViewWorker(
      sessionId,
      {
        schemaVersion: 1,
        hostPid: process.pid,
        workerPid: process.pid,
        protocolVersion: AGENT_VIEW_PROTOCOL_VERSION,
        platform: process.platform,
        recentOutputBytes: 0,
      },
      { globalDir },
    );
    await upsertAgentViewRosterEntry(
      {
        sessionId,
        projectCwd: globalDir,
        activeCwd: globalDir,
        createdAt: staleAt,
        updatedAt: staleAt,
      },
      { globalDir },
    );
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      onShutdown,
      hibernationPolicy: { idleMs: 1000, autoExitGraceMs: 0 },
      now: () => new Date('2026-07-17T00:00:20.000Z'),
      launchPtyHost: async () => fakePtyHost(),
    });

    await expect(handler.tickIdleHibernation()).resolves.toEqual({
      hibernated: [],
      shutdownRequested: false,
    });
    await expect(
      readAgentViewSessionState(sessionId, { globalDir }),
    ).resolves.toMatchObject({
      ownership: 'adopting',
      processState: 'starting',
    });
    await expect(
      readAgentViewWorker(sessionId, { globalDir }),
    ).resolves.toMatchObject({
      hostPid: expect.any(Number),
      workerPid: expect.any(Number),
    });
    await expect(readAgentViewRoster({ globalDir })).resolves.toMatchObject({
      sessions: [expect.objectContaining({ sessionId })],
    });
    expect(onShutdown).not.toHaveBeenCalled();

    await fs.rm(globalDir, { recursive: true, force: true });
  });

  // 【補足】ディスク上の状態が古い（'adopting' / starting や hibernating のまま）でも、記録された hostEndpoint の
  // PTY ホストに再接続できれば、状態を managed / alive に修復すること。手順:
  // 1. adopt 再実行は新しいホストを起動せず alreadyManaged を返し、list で managed / alive に直る
  // 2. hibernating のまま残った状態も、再接続できれば alive に修復される。条件付き書き込み
  //    （patchAgentViewSessionStateIf）が一時的に失敗しても、次の list で修復が再試行される
  // 3. 修復後は send が受理される
  it('repairs stale lifecycle state when its persisted host reconnects', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const seedHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      launchPtyHost: async () => fakePtyHost(),
    });
    const result = (await seedHandler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };
    await patchSessionStateForTest(result.sessionId, globalDir, {
      ownership: 'adopting',
      processState: 'starting',
      updatedAt: '2026-07-17T00:00:00.000Z',
    });
    const liveHost = fakePtyHost();
    const hostEndpoint = shortHostSocketPath();
    const hostServer = createAgentViewPtyHostServer(
      liveHost,
      hostEndpoint.path,
    );
    await hostServer.listen();
    const worker = await readAgentViewWorker(result.sessionId, { globalDir });
    if (!worker) throw new Error('Missing worker state.');
    await writeAgentViewWorker(
      result.sessionId,
      { ...worker, hostEndpoint: hostEndpoint.path },
      { globalDir },
    );
    await clearAgentViewWorkerPids(result.sessionId, { globalDir });
    const launchPtyHost = vi.fn(async () => {
      throw new Error('must not spawn');
    });
    const recoveredHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      now: () => new Date('2026-07-17T00:01:00.000Z'),
      hibernationPolicy: { autoExit: false },
      launchPtyHost,
    });

    await expect(
      recoveredHandler.adopt?.({
        sessionId: result.sessionId,
        projectCwd: globalDir,
        activeCwd: globalDir,
        terminal: { columns: 80, rows: 24 },
      }),
    ).resolves.toMatchObject({ adopted: false, alreadyManaged: true });
    expect(launchPtyHost).not.toHaveBeenCalled();
    await expect(recoveredHandler.list()).resolves.toEqual([
      expect.objectContaining({
        sessionId: result.sessionId,
        state: expect.objectContaining({
          ownership: 'managed',
          processState: 'alive',
        }),
      }),
    ]);
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      ownership: 'managed',
      processState: 'alive',
    });

    await patchSessionStateForTest(result.sessionId, globalDir, {
      sessionState: 'idle',
      processState: 'hibernating',
    });
    const restartedHandler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      hibernationPolicy: { autoExit: false },
    });
    await expect(
      restartedHandler.logs?.({ sessionId: result.sessionId }),
    ).resolves.toMatchObject({ live: true });
    const patchSpy = vi
      .spyOn(supervisorStore, 'patchAgentViewSessionStateIf')
      .mockRejectedValueOnce(new Error('transient write failure'));
    await expect(restartedHandler.list()).resolves.toEqual([
      expect.objectContaining({
        state: expect.objectContaining({ processState: 'hibernating' }),
      }),
    ]);
    await expect(restartedHandler.list()).resolves.toEqual([
      expect.objectContaining({
        state: expect.objectContaining({ processState: 'alive' }),
      }),
    ]);
    patchSpy.mockRestore();
    await expect(
      restartedHandler.send?.({
        sessionId: result.sessionId,
        text: 'follow up',
      }),
    ).resolves.toMatchObject({ sent: true });

    await hostServer.close();
    await fs.rm(globalDir, { recursive: true, force: true });
    if (hostEndpoint.dir) {
      await fs.rm(hostEndpoint.dir, { recursive: true, force: true });
    }
  });

  // 【補足】shutdown の 2 つのモードを検証する:
  // - 既定: 管理中のワーカーをすべて正常停止し（workersStopped: 1）、セッションは stopped / exited
  // - keepWorkers: true: ワーカーを止めずに supervisor だけ終了する（ワーカーは独立して動き続け、
  //   次に起動した supervisor が hostEndpoint 経由で再接続できる）
  // どちらも onShutdown が呼ばれる。
  it('stops workers on shutdown unless workers are kept', async () => {
    const globalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-agent-view-store-'),
    );
    const onShutdown = vi.fn();
    const hosts: FakePtyHost[] = [];
    const handler = createAgentViewSupervisorHandler({
      globalDir,
      platform: 'linux',
      onShutdown,
      launchPtyHost: async () => {
        const host = fakePtyHost();
        hosts.push(host);
        return host;
      },
    });

    const result = (await handler.dispatch?.({
      prompt: 'write tests',
      cwd: globalDir,
    })) as { sessionId: string };

    await expect(handler.shutdown()).resolves.toEqual({
      shuttingDown: true,
      workersStopped: 1,
    });
    expect(hosts[0]?.shutdowns).toBe(1);
    await expect(
      readAgentViewSessionState(result.sessionId, { globalDir }),
    ).resolves.toMatchObject({
      sessionState: 'stopped',
      processState: 'exited',
    });
    expect(onShutdown).toHaveBeenCalledOnce();

    await handler.respawn?.({ sessionId: result.sessionId });
    await expect(handler.shutdown({ keepWorkers: true })).resolves.toEqual({
      shuttingDown: true,
      keepWorkers: true,
    });
    expect(hosts).toHaveLength(2);
    expect(hosts[1]?.killedWith).toBeUndefined();
    expect(onShutdown).toHaveBeenCalledTimes(2);

    await fs.rm(globalDir, { recursive: true, force: true });
  });
});

// 【補足】テスト用の偽 PTY ホスト。本物のハンドル型（AgentViewPtyHostHandle）に、テストから状態を観察・操作するための
// フィールド（受け取った入力・リサイズ履歴・停止回数・kill シグナル）とメソッド（出力の発火・終了の発火）を足したもの。
// `A & B` は交差型（intersection type）で、両方のメンバーを持つ型（Java のインターフェース多重実装に近い）。
type FakePtyHost = AgentViewPtyHostHandle & {
  killedWith?: string;
  shutdowns: number;
  input: string;
  resizes: Array<{ columns: number; rows: number }>;
  emitData(data: string): void;
  resolveExit(exitCode: number): void;
  resolveUnreachable(): void;
};

// 【補足】偽 PTY ホストを作る。exited は Promise で、resolveExit / resolveUnreachable / shutdown /
// SIGKILL の kill で解決される（＝ホスト終了をテストから任意のタイミングで起こせる）。
// PID は実在しないであろう大きな値（999_999_001 など。`_` は数値の桁区切り）を既定にしている。
function fakePtyHost(
  workerPid = 999_999_002,
  hostPid = 999_999_001,
): FakePtyHost {
  let resolveExit: (exit: AgentViewPtyHostExit) => void = () => {};
  let dataCallbacks: Array<(data: string) => void> = [];
  const host: FakePtyHost = {
    pid: hostPid,
    workerPid,
    command: ['fake'],
    output: new BoundedOutputRing(100),
    input: '',
    resizes: [],
    shutdowns: 0,
    exited: new Promise((resolve) => {
      resolveExit = resolve;
    }),
    write: (data) => {
      host.input += data.toString('utf8');
    },
    onData: (callback) => {
      dataCallbacks.push(callback);
      return {
        dispose: () => {
          dataCallbacks = dataCallbacks.filter((item) => item !== callback);
        },
      };
    },
    resize: (size) => {
      host.resizes.push(size);
    },
    kill: (signal) => {
      host.killedWith = signal;
      if (signal === 'SIGKILL') {
        resolveExit({ kind: 'confirmed-kill' });
      }
    },
    shutdown: () => {
      host.shutdowns += 1;
      resolveExit({ kind: 'exited', exitCode: 0 });
    },
    resolveExit: (exitCode) => {
      resolveExit({ kind: 'exited', exitCode });
    },
    resolveUnreachable: () => {
      resolveExit({ kind: 'unreachable' });
    },
    emitData: (data) => {
      for (const callback of dataCallbacks) {
        callback(data);
      }
    },
    dispose: () => {},
  };
  return host;
}

// 【補足】セッション状態ファイルの一部のフィールドだけを書き換える（テストで任意の状態を作るため）。
async function patchSessionStateForTest(
  sessionId: string,
  globalDir: string,
  patch: Partial<AgentViewSessionStateFile>,
): Promise<void> {
  const state = await readAgentViewSessionState(sessionId, { globalDir });
  if (!state) {
    throw new Error(`Missing state for ${sessionId}`);
  }
  await writeAgentViewSessionState({ ...state, ...patch }, { globalDir });
}

// 【補足】セッションを「alive・detached の指定状態」にし、アクティビティも最小内容で上書きする。
async function writeSessionStateForTest(
  sessionId: string,
  globalDir: string,
  sessionState: 'working' | 'needs_input' | 'idle' | 'completed',
): Promise<void> {
  const state = await readAgentViewSessionState(sessionId, { globalDir });
  if (!state) {
    throw new Error(`Missing state for ${sessionId}`);
  }
  const at = '2026-07-17T00:00:00.000Z';
  await writeAgentViewSessionState(
    {
      ...state,
      sessionState,
      processState: 'alive',
      attachState: 'detached',
      updatedAt: at,
    },
    { globalDir },
  );
  await writeAgentViewActivity(
    sessionId,
    {
      schemaVersion: 1,
      lastActivityAt: at,
      capabilities: [],
    },
    { globalDir },
  );
}

// 【補足】起動記録（launch.json）の環境変数からワーカートークンを取り出す。workerEvent / workerControl の認証に使う。
async function readWorkerTokenForTest(
  sessionId: string,
  globalDir: string,
): Promise<string> {
  const launch = await readAgentViewLaunch(sessionId, { globalDir });
  const token = launch?.env['QWEN_AGENT_VIEW_TOKEN'];
  if (!token) {
    throw new Error(`Missing worker token for ${sessionId}`);
  }
  return token;
}

// 【補足】管理中（managed / idle / alive）の最小のセッション状態オブジェクトを作る。overrides で一部を上書きできる。
function managedSessionStateForTest(
  sessionId: string,
  globalDir: string,
  overrides: Partial<AgentViewSessionStateFile> = {},
): AgentViewSessionStateFile {
  return {
    schemaVersion: 1,
    sessionId,
    ownership: 'managed',
    sessionState: 'idle',
    processState: 'alive',
    attachState: 'detached',
    projectCwd: globalDir,
    originalCwd: globalDir,
    activeCwd: globalDir,
    createdAt: '2026-07-17T00:00:00.000Z',
    updatedAt: '2026-07-17T00:00:00.000Z',
    worktree: { mode: 'none' },
    ...overrides,
  };
}

// 【補足】PTY ホストサーバー用の短いソケットパスを作る（Unix ドメインソケットのパス長制限を避けるため tmpdir 直下）。
// Windows では名前付きパイプ名を返す。dir は後片付けで消すディレクトリ。
function shortHostSocketPath(): { path: string; dir?: string } {
  const unique = `qah-${process.pid}-${Date.now()}`;
  if (process.platform === 'win32') {
    return { path: `\\\\.\\pipe\\${unique}` };
  }
  const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), `${unique}-`));
  return { path: path.join(dir, 'host.sock'), dir };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 【補足】クライアント接続（net.Socket）の代用品。Duplex（読み書き両方向のストリーム）を継承し、
// - pushInput: クライアントからの入力（supervisor 側から見た読み込み）を流し込む
// - _write: supervisor が書いた出力を貯め、output() / outputLine() で参照できる
// - closeInput: 入力終了と 'close' を発火し、クライアント切断を再現する
// - waitForOutput: 出力に指定文字列が現れるまで待つ
class FakeAttachSocket extends Duplex {
  private readonly outputChunks: Buffer[] = [];
  private outputWaiters: Array<() => void> = [];

  override _read(): void {}

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.outputChunks.push(Buffer.from(chunk));
    for (const waiter of this.outputWaiters.splice(0)) {
      waiter();
    }
    callback();
  }

  pushInput(data: string): void {
    this.push(Buffer.from(data));
  }

  closeInput(): void {
    this.push(null);
    this.emit('close');
  }

  output(): string {
    return Buffer.concat(this.outputChunks).toString('utf8');
  }

  outputLine(): string {
    return this.output().split('\n')[0] ?? '';
  }

  async waitForOutput(pattern: string): Promise<void> {
    await waitFor(
      () => this.output().includes(pattern),
      (notify) => {
        this.outputWaiters.push(notify);
      },
    );
  }
}

// 【補足】条件が真になるまで最大 500 回（約 5 秒）待つ。subscribe を渡すと、出力到着などの通知で
// 10ms を待たずに早めに再判定する。
async function waitFor(
  predicate: () => boolean,
  subscribe?: (notify: () => void) => void,
): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (predicate()) return;
    await new Promise<void>((resolve) => {
      subscribe?.(resolve);
      setTimeout(resolve, 10);
    });
  }
  throw new Error('Timed out waiting for condition.');
}

// 【補足】ストアのセッション状態が条件を満たすまで最大 50 回（約 0.5 秒）ポーリングする。
// ホスト終了の監視など、非同期に状態が書き換わる処理の完了待ちに使う。
async function waitForSessionState(
  sessionId: string,
  globalDir: string,
  predicate: (state: AgentViewSessionStateFile) => boolean,
): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const state = await readAgentViewSessionState(sessionId, { globalDir });
    if (state && predicate(state)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for session state.');
}
