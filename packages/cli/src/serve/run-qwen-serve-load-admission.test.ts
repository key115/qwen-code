/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: run-qwen-serve.ts の runQwenServe()（`qwen serve` デーモンの起動処理）が、
// 負荷に基づく新規セッション受け入れ制御（load admission）のモニター（load-admission.ts の
// createLoadAdmissionMonitor()）を正しく生成・破棄・配線しているかを検証するテスト。
//   - デーモン終了（close）時にモニターがちょうど 1 回 dispose される（タイマー・計測器のリーク防止）
//   - loadAdmission: false 指定時や、ブリッジ（HttpAcpBridge）を外部から注入した場合はモニターを作らない
//   - モニターの判定がブリッジの freshSessionAdmission フックと GET /daemon/status に反映される
// ACP ブリッジ本体（createAcpSessionBridge）は偽物に差し替え、実際のエージェント子プロセスは起動しない。
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runQwenServe } from './run-qwen-serve.js';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import type {
  BridgeDaemonStatusSnapshot,
  HttpAcpBridge,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { BridgeOptions } from '@qwen-code/acp-bridge/bridgeOptions';

// 【補足】モニターの生成回数・破棄回数を数え、overloaded=true で「過負荷」スナップショットを強制するためのスパイ。
// vi.hoisted() で作るのは vi.mock() のファクトリから参照するため（vi.mock はファイル先頭へ巻き上げられる）。
const loadMonitorSpy = vi.hoisted(() => ({
  creations: 0,
  disposes: 0,
  overloaded: false,
}));
// 【補足】createAcpSessionBridge に渡されたオプションを捕まえておき、受け入れフックが渡されたかを検証する。
const bridgeOptionsSpy = vi.hoisted(() => ({
  captured: undefined as Record<string, unknown> | undefined,
}));

// 【補足】load-admission.js の本物の実装を残しつつ、createLoadAdmissionMonitor だけを包んで
// 生成・破棄を数え、overloaded フラグが立っていれば固定の過負荷スナップショット（cpu_load）を返すようにする。
vi.mock('./load-admission.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./load-admission.js')>();
  return {
    ...actual,
    createLoadAdmissionMonitor: (
      ...args: Parameters<typeof actual.createLoadAdmissionMonitor>
    ) => {
      loadMonitorSpy.creations += 1;
      const monitor = actual.createLoadAdmissionMonitor(...args);
      return {
        snapshot: () =>
          loadMonitorSpy.overloaded
            ? {
                enabled: true,
                overloaded: true,
                reason: 'cpu_load' as const,
                loadRatio: 3,
                eventLoopLagP99Ms: 1,
                sampledAtMs: 1,
              }
            : monitor.snapshot(),
        dispose: () => {
          loadMonitorSpy.disposes += 1;
          monitor.dispose();
        },
      };
    },
  };
});

// Same isolation as run-qwen-serve.test.ts: keep the SessionService chain
// out of this suite's runtime build.
// run-qwen-serve.test.ts と同じ分離: SessionService の依存チェーンを、このテストスイートの
// ランタイム構築から外しておく。
// 【補足】モジュール読み込み時に例外を投げるモックにして、session-pr-refresh を import できない状態にする。
// run-qwen-serve.ts はこれを動的 import しており、読み込み失敗は「session-pr-refresh load failed」として
// 記録されるだけでデーモン起動は続行される。
vi.mock('./server/session-pr-refresh.js', () => {
  throw new Error('Cannot find module session-pr-refresh (test isolation)');
});

// 【補足】偽ブリッジが getDaemonStatusSnapshot() で返す固定の状態（各種上限値・セッション 0 件）。
// GET /daemon/status がブリッジ状態を組み立てるのに必要な最小限の値。
const BASE_BRIDGE_SNAPSHOT: BridgeDaemonStatusSnapshot = {
  limits: {
    maxSessions: 20,
    maxPendingPromptsPerSession: 5,
    eventRingSize: 8_000,
    eventRingMaxBytes: 8 * 1024 * 1024,
    compactedReplayMaxBytes: 4 * 1024 * 1024,
    maxJournalEvents: 10_000,
    maxJournalBytes: 8 * 1024 * 1024,
    journalGrowth: null,
    channelIdleTimeoutMs: 0,
    sessionIdleTimeoutMs: 1_800_000,
    sessionPromptSettledCloseGraceMs: 0,
  },
  sessionCount: 0,
  pendingPermissionCount: 0,
  channelLive: true,
  permissionPolicy: 'first-responder',
  sessions: [],
};

// 【補足】HttpAcpBridge の偽物。runQwenServe() の起動・終了処理で呼ばれるメソッドだけを vi.fn() で用意し、
// `as unknown as HttpAcpBridge` で型を合わせている。
function makeFakeBridge(): HttpAcpBridge {
  return {
    spawnOrAttach: vi.fn(),
    shutdown: vi.fn().mockResolvedValue(undefined),
    killAllSync: vi.fn(),
    getSession: vi.fn(),
    getAllSessions: vi.fn().mockReturnValue([]),
    publishWorkspaceEvent: vi.fn(),
    getEventRing: vi.fn().mockReturnValue({ getAll: () => [] }),
    resume: vi.fn(),
    preheat: vi.fn().mockResolvedValue(undefined),
    isChannelLive: vi.fn().mockReturnValue(true),
    getDaemonStatusSnapshot: vi.fn().mockReturnValue(BASE_BRIDGE_SNAPSHOT),
  } as unknown as HttpAcpBridge;
}

// 【補足】各テストは実在の一時ディレクトリ（realpath 済み）をワークスペースにし、ポート 0（空きポート）で
// 実際にデーモンを起動する。createAcpSessionBridge は spyOn で偽ブリッジを返すようにし、渡されたオプションを記録する。
describe('runQwenServe load admission monitor lifecycle', () => {
  let tmpDir: string;

  beforeEach(() => {
    loadMonitorSpy.creations = 0;
    loadMonitorSpy.disposes = 0;
    loadMonitorSpy.overloaded = false;
    bridgeOptionsSpy.captured = undefined;
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-load-admission-')),
    );
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      (options: BridgeOptions) => {
        bridgeOptionsSpy.captured = options as unknown as Record<
          string,
          unknown
        >;
        return makeFakeBridge() as ReturnType<
          typeof acpBridge.createAcpSessionBridge
        >;
      },
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 【補足】通常起動ではランタイム構築時にモニターが 1 回だけ作られ、close() で 1 回だけ破棄されることを検証する。
  it('creates the monitor and disposes it exactly once on close', async () => {
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: tmpDir,
        maxSessions: 1,
        serveWebShell: false,
      },
      { resolveOnListen: true },
    );
    // resolveOnListen only waits for the listener; the runtime build (which
    // creates the monitor) finishes at runtimeReady.
    // resolveOnListen はリスナーの待ち受け開始までしか待たない。モニターを作るランタイム構築は
    // runtimeReady の時点で完了する。
    await handle.runtimeReady;
    expect(loadMonitorSpy.creations).toBe(1);
    expect(loadMonitorSpy.disposes).toBe(0);

    await handle.close();

    expect(loadMonitorSpy.disposes).toBe(1);
  });

  // 【補足】loadAdmission: false（CLI の --no-load-admission に相当）なら、モニターを一切作らないことを検証する。
  it('never creates the monitor when loadAdmission is false', async () => {
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: tmpDir,
        maxSessions: 1,
        serveWebShell: false,
        loadAdmission: false,
      },
      { resolveOnListen: true },
    );
    await handle.runtimeReady;
    expect(loadMonitorSpy.creations).toBe(0);

    await handle.close();

    expect(loadMonitorSpy.creations).toBe(0);
    expect(loadMonitorSpy.disposes).toBe(0);
  });

  // 【補足】ブリッジを外部から注入した場合（テストや組み込み利用）はモニターを作らず、/daemon/status の
  // loadAdmission が「無効」の既定値（すべて 0 / false / null）になることを検証する。
  it('never creates the monitor when a bridge is injected', async () => {
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: tmpDir,
        maxSessions: 1,
        serveWebShell: false,
      },
      { resolveOnListen: true, bridge: makeFakeBridge() },
    );
    await handle.runtimeReady;
    expect(loadMonitorSpy.creations).toBe(0);

    const res = await fetch(new URL('daemon/status', handle.url));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      runtime: { loadAdmission: unknown };
    };
    expect(body.runtime.loadAdmission).toEqual({
      enabled: false,
      overloaded: false,
      reason: null,
      loadRatio: 0,
      eventLoopLagP99Ms: 0,
      sampledAtMs: 0,
    });

    await handle.close();
  });

  // 【補足】過負荷状態のモニターが、ブリッジへ渡す freshSessionAdmission フック（新規セッション受け入れ判定）
  // に配線され、'System overloaded' 例外で新規 spawn を拒否すること、そして /daemon/status にも過負荷状態が
  // 反映されることを検証する。
  it('wires the monitor into admission so fresh sessions get 503 under overload', async () => {
    loadMonitorSpy.overloaded = true;
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: tmpDir,
        maxSessions: 1,
        serveWebShell: false,
      },
      { resolveOnListen: true },
    );
    await handle.runtimeReady;

    // The bridge factory must have received the admission hook, and the
    // hook must refuse while the monitor reports overload.
    // ブリッジのファクトリは受け入れフックを受け取っていなければならず、
    // そのフックはモニターが過負荷を報告している間は拒否しなければならない。
    const admission = bridgeOptionsSpy.captured?.['freshSessionAdmission'] as
      | ((ctx: { operation: string; workspaceCwd: string }) => unknown)
      | undefined;
    expect(admission).toBeTypeOf('function');
    expect(() =>
      admission!({ operation: 'spawn', workspaceCwd: tmpDir }),
    ).toThrow('System overloaded');

    // The fake bridge does not enforce admission internally; the HTTP 503
    // contract is pinned by the real-bridge E2E rig. Here the status verdict
    // proves the monitor reaches the daemon's status projection.
    // 偽ブリッジは内部で受け入れ判定を行わない。HTTP 503 の契約は本物のブリッジを使う E2E 環境で
    // 固定（検証）されている。ここでは status の判定結果によって、モニターがデーモンの状態表示まで
    // 届いていることを確認する。
    const res = await fetch(new URL('daemon/status', handle.url));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      runtime: {
        loadAdmission: {
          enabled: true,
          overloaded: true,
          reason: 'cpu_load',
        },
      },
    });

    await handle.close();
  });
});
