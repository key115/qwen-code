/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import * as path from 'node:path';
import { isSlowTestHost } from '../test-utils/slow-test-host.js';
import { comparableBridgeOptions } from '../test-utils/bridge-options.js';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
  type BridgeFreshSessionAdmission,
  type BridgeOptions,
  type BridgeSessionSummary,
} from './acp-session-bridge.js';
import type { WorkspaceRegistry } from './workspace-registry.js';
import type { WorkspaceFileSystemFactory } from './fs/workspace-file-system.js';
import { Storage } from '@qwen-code/qwen-code-core';
import { MAX_SESSION_RESTORE_TIMEOUT_MS } from '@qwen-code/acp-bridge/sessionRestoreTimeout';
import { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import { createChildHeapPolicy } from '@qwen-code/acp-bridge/childHeapPolicy';
import { resolveDaemonMemoryBudget } from '@qwen-code/acp-bridge/daemonMemoryBudget';
import type { StartScheduledTaskKeepaliveOptions } from './scheduled-task-keepalive.js';

// 【補足】このファイルの役割: createServeApp()（packages/cli/src/serve/server.ts）が、外部からブリッジや
// ワークスペースレジストリを注入されない「既定（default）」の経路で、内部生成する ACP セッションブリッジ
// （createAcpSessionBridge）へ渡すオプションの結線を検証する。主な観点:
// - セッションのライフサイクル通知 → ワークスペースレジストリのライブセッション所有者索引
// - ファイルシステムの書き込み境界（未信頼ワークスペース・注入された FS ファクトリ）
// - ペア実行エンジン（Legacy / Managed）の有効化と他オプションの保持
// - 総セッション数の上限、負荷による受付制御（load admission）、復元タイムアウトの導出
// - 不正設定で失敗したときの負荷モニターの後片付け
// 各テストは vi.doMock() + 動的 import で server.js を読み直し、afterEach で vi.resetModules() によりモジュールキャッシュを破棄する。
// 【補足】vi.mock() と違い vi.doMock() は巻き上げられないので、テストごとに異なるモックを差し込める。

// 【補足】テストで使う「バインド済みワークスペース」のパス。path.resolve で OS ごとの絶対パス形式にする。
const WS_BOUND = path.resolve('/work/bound');

// 【補足】AcpSessionBridge の最小スタブ。createServeApp と /daemon/status が参照するプロパティだけを持つ。
// liveSessionIds を渡すと、そこに含まれないセッションの getSessionSummary は SessionNotFoundError を投げ、
// 「ライブなセッションか」の判定を制御できる。`as unknown as` は型チェックを迂回する二段キャスト。
function makeBridge(
  sessionCount = 0,
  liveSessionIds?: ReadonlySet<string>,
): AcpSessionBridge {
  const getSessionSummary = (sessionId: string): BridgeSessionSummary => {
    if (liveSessionIds && !liveSessionIds.has(sessionId)) {
      throw new SessionNotFoundError(sessionId);
    }
    return {
      sessionId,
      workspaceCwd: WS_BOUND,
      createdAt: '2026-05-17T12:00:00.000Z',
      clientCount: 1,
      hasActivePrompt: false,
    };
  };

  return {
    get sessionCount() {
      return sessionCount;
    },
    getSessionSummary,
    getDaemonStatusSnapshot: () => ({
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
      sessionCount,
      pendingPermissionCount: 0,
      channelLive: true,
      permissionPolicy: 'first-responder',
      sessions: [],
    }),
    activePromptCount: 0,
    lastActivityAt: null,
    isChannelLive: () => true,
    spawnOrAttach: vi.fn(),
    async shutdown() {},
    killAllSync() {},
  } as unknown as AcpSessionBridge;
}

// The ecs-qwen pool runs several jobs at once; under that contention these
// tests pass alone in milliseconds but blow the 15s ceiling without any
// real hang. Give that pool the raised budget its other suites already use.
// ecs-qwen のプール（CI ランナー群）は複数のジョブを同時に走らせる。その競合下では、単独なら数ミリ秒で通るこれらの
// テストが、実際には何も固まっていないのに 15 秒の上限を超えてしまう。そのプールには、他のスイートが既に使っている
// 引き上げた時間予算を与える。
// 【補足】vi.setConfig でこのファイル内のテストとフックのタイムアウトを上書きする。
const timeoutMs = isSlowTestHost() ? 60_000 : 30_000;
vi.setConfig({ testTimeout: timeoutMs, hookTimeout: timeoutMs });

describe('createServeApp default bridge wiring', () => {
  afterEach(() => {
    vi.doUnmock('./acp-session-bridge.js');
    vi.doUnmock('./scheduled-task-keepalive.js');
    vi.doUnmock('./server/session-restore.js');
    vi.resetModules();
    vi.restoreAllMocks();
  });

  // 【補足】内部生成ブリッジに渡される sessionLifecycle コールバックが、ワークスペースレジストリの
  // ライブセッション所有者索引に結線されていること（'registered' で found、'removed' で not_found）を確認する。
  // あわせて、既定では信頼されていないワークスペース外への書き込み（/var/tmp/...）が
  // 'untrusted_workspace' で拒否されること、クライアントへのファイル読み取り委譲が無効であることも確認する。
  it('wires the internally-created bridge lifecycle into the workspace registry', async () => {
    let sessionLifecycle: BridgeOptions['sessionLifecycle'];
    let bridgeOptions: BridgeOptions | undefined;
    const liveSessionIds = new Set<string>();
    const bridge = makeBridge(0, liveSessionIds);
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn((opts: BridgeOptions) => {
          bridgeOptions = opts;
          sessionLifecycle = opts.sessionLifecycle;
          return bridge;
        }),
      };
    });

    const { createServeApp } = await import('./server.js');
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: WS_BOUND,
      } as Parameters<typeof createServeApp>[0],
      () => 0,
    );
    const locals = app.locals as { workspaceRegistry?: WorkspaceRegistry };

    expect(sessionLifecycle).toBeDefined();
    expect(bridgeOptions).toMatchObject({
      delegateReadTextFileToClient: false,
      artifactSnapshotRuntimeBaseDir: Storage.getRuntimeBaseDir(),
    });
    await expect(
      bridgeOptions!.fileSystem!.writeText({
        path: '/var/tmp/qwen-default-embed-external.txt',
        content: 'must-not-write',
        sessionId: 'session-default-embed',
        _meta: {
          'qwen-code/tool-write-origin': {
            version: 1,
            source: 'write_file',
          },
        },
      }),
    ).rejects.toMatchObject({ kind: 'untrusted_workspace' });
    liveSessionIds.add('session-indexed');
    sessionLifecycle!({
      type: 'registered',
      sessionId: 'session-indexed',
      workspaceCwd: WS_BOUND,
      reason: 'spawn',
    });
    expect(
      locals.workspaceRegistry!.resolveLiveSessionOwner('session-indexed'),
    ).toEqual({
      kind: 'found',
      runtime: locals.workspaceRegistry!.primary,
    });
    liveSessionIds.delete('session-indexed');
    sessionLifecycle!({
      type: 'removed',
      sessionId: 'session-indexed',
      workspaceCwd: WS_BOUND,
      reason: 'client_close',
    });
    expect(
      locals.workspaceRegistry!.resolveLiveSessionOwner('session-indexed'),
    ).toEqual({
      kind: 'not_found',
    });
  });

  // 【補足】FS ファクトリが注入された場合でも、ブリッジの writeText は通常のパス解決（resolve）を経由して
  // 境界エラー（path_outside_workspace）で拒否され、同一ホスト用の直接書き込み経路（writeSameHostToolText）は
  // 使われないことを確認する。`satisfies` は値がその型を満たすか検査しつつ、推論された具体的な型を保つ TypeScript の構文。
  it('keeps the same-host write route disabled for an injected filesystem factory', async () => {
    let bridgeOptions: BridgeOptions | undefined;
    const bridge = makeBridge();
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn((opts: BridgeOptions) => {
          bridgeOptions = opts;
          return bridge;
        }),
      };
    });
    const boundaryError = Object.assign(new Error('outside workspace'), {
      kind: 'path_outside_workspace',
    });
    const writeSameHostToolText = vi.fn(async () => undefined);
    const fsFactory = {
      assertCanWrite: vi.fn(),
      writeSameHostToolText,
      forRequest: () =>
        ({
          resolve: vi.fn(async () => {
            throw boundaryError;
          }),
        }) as never,
    } satisfies WorkspaceFileSystemFactory;

    const { createServeApp } = await import('./server.js');
    createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: WS_BOUND,
      } as Parameters<typeof createServeApp>[0],
      () => 0,
      { fsFactory },
    );

    await expect(
      bridgeOptions!.fileSystem!.writeText({
        path: '/var/tmp/qwen-injected-factory-external.txt',
        content: 'must-not-write',
        sessionId: 'session-injected-factory',
        _meta: {
          'qwen-code/tool-write-origin': {
            version: 1,
            source: 'write_file',
          },
        },
      }),
    ).rejects.toBe(boundaryError);
    expect(writeSameHostToolText).not.toHaveBeenCalled();
  });

  // 【補足】ペア実行エンジン（Legacy: 従来の qwen --acp 子プロセス／Managed: 管理された実行エンジン）は
  // experimentalPairedEngines を有効にしたときだけ使われ、その場合も channelFactory が executionEngines に
  // 置き換わるだけで、他のブリッジオプションは変わらないことを確認する。
  // 手順: build() で様々なオプションの組み合わせのブリッジを作り、「ペアなし」と「ペアあり」を
  // comparableBridgeOptions（比較用に正規化するテスト用ヘルパー）で突き合わせる。
  // 最後に select() が、Managed が無ければ 'legacy'、Managed があり互換性 OK なら 'managed' を返すことを確認する。
  it('pairs the default Bridge only when opted in, keeping its factory and other options', async () => {
    const bridgeOptions: BridgeOptions[] = [];
    const spawnFactories: Array<{ extraArgs?: string[]; factory: unknown }> =
      [];
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createSpawnChannelFactory: vi.fn(
          (options: Parameters<typeof actual.createSpawnChannelFactory>[0]) => {
            const factory = actual.createSpawnChannelFactory(options);
            spawnFactories.push({ extraArgs: options?.extraArgs, factory });
            return factory;
          },
        ),
        createAcpSessionBridge: vi.fn((opts: BridgeOptions) => {
          bridgeOptions.push(opts);
          return makeBridge();
        }),
      };
    });
    const { createServeApp } = await import('./server.js');
    const { defaultSpawnChannelFactory } = await import(
      './acp-session-bridge.js'
    );
    const managed = {
      factory: vi.fn(),
      evaluate: vi.fn(() => ({ status: 'compatible' as const })),
    };
    // The spawn factories each build created.
    // 各 build が作成した spawn ファクトリ。
    const spawnedBy = new Map<BridgeOptions, unknown[]>();
    const build = (
      extra: Record<string, unknown>,
      deps: Parameters<typeof createServeApp>[2] = {},
    ): BridgeOptions => {
      const before = bridgeOptions.length;
      const spawnedBefore = spawnFactories.length;
      createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: WS_BOUND,
          ...extra,
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        deps,
      );
      expect(bridgeOptions).toHaveLength(before + 1);
      const built = bridgeOptions[before]!;
      spawnedBy.set(
        built,
        spawnFactories.slice(spawnedBefore).map((created) => created.factory),
      );
      return built;
    };
    const managedChildProcesses = {
      registry: new ProcessRegistry(),
      policy: createChildHeapPolicy({
        budget: resolveDaemonMemoryBudget({ availableMemoryMb: 2048 }),
        mode: 'admit',
      }),
    };
    const plain = build({});
    const plainWithArgs = build({ experimentalLsp: true });
    const engineOnly = build({}, { managedExecutionEngine: managed });
    const paired = build({ experimentalPairedEngines: true });
    const pairedWithArgs = build({
      experimentalPairedEngines: true,
      experimentalLsp: true,
    });
    const pairedWithEngine = build(
      { experimentalPairedEngines: true },
      { managedExecutionEngine: managed },
    );
    const plainWithChildren = build({}, { managedChildProcesses });
    const pairedWithChildren = build(
      { experimentalPairedEngines: true },
      { managedChildProcesses },
    );
    // Options that are off or unset by default, so a paired Bridge that reset
    // one would differ.
    // 既定では無効または未設定のオプション。ペア Bridge がこのどれかをリセットしてしまうと差異が出る。
    const enabled = {
      token: 'secret',
      enableSessionShell: true,
      restoreAskUserQuestion: true,
      maxSessions: 7,
      maxPendingPromptsPerSession: 8,
      eventRingSize: 1234,
      eventRingMaxBytes: 1_234_567,
      compactedReplayMaxBytes: 2_345_678,
      maxJournalEvents: 3456,
      maxJournalBytes: 4_567_890,
      initializeTimeoutMs: 12_345,
      permissionResponseTimeoutMs: 56_789,
    };
    const plainEnabled = build(enabled);
    const pairedEnabled = build({
      ...enabled,
      experimentalPairedEngines: true,
    });
    expect(plain.eventRingMaxBytes).toBeUndefined();
    expect(plainEnabled).toMatchObject({
      eventRingMaxBytes: 1_234_567,
      sessionShellCommandEnabled: true,
      initializeTimeoutMs: 12_345,
      permissionResponseTimeoutMs: 56_789,
    });
    const withArgs = spawnFactories.filter((created) =>
      created.extraArgs?.includes('--experimental-lsp'),
    );
    expect(withArgs).toHaveLength(2);
    for (const options of [plainWithChildren, pairedWithChildren]) {
      expect(spawnedBy.get(options)).toHaveLength(1);
    }

    // Without the opt-in the Bridge is built as before, even with an engine.
    // オプトインしなければ、エンジンが渡されていても Bridge は従来どおりに構築される。
    for (const options of [
      plain,
      plainWithArgs,
      engineOnly,
      plainWithChildren,
    ]) {
      expect(options.executionEngines).toBeUndefined();
    }
    expect(plain.channelFactory).toBeUndefined();
    expect(engineOnly.channelFactory).toBeUndefined();
    expect(plainWithArgs.channelFactory).toBe(withArgs[0]!.factory);
    expect(plainWithChildren.channelFactory).toBe(
      spawnedBy.get(plainWithChildren)![0],
    );
    expect(managed.evaluate).not.toHaveBeenCalled();

    // With it, only the channel factory is replaced by the pair.
    // オプトインすると、チャネルファクトリだけがペアに置き換わる。
    expect(comparableBridgeOptions([paired])).toEqual(
      comparableBridgeOptions([plain]),
    );
    expect(comparableBridgeOptions([pairedWithArgs])).toEqual(
      comparableBridgeOptions([plainWithArgs]),
    );
    expect(comparableBridgeOptions([pairedWithEngine])).toEqual(
      comparableBridgeOptions([engineOnly]),
    );
    expect(comparableBridgeOptions([pairedWithChildren])).toEqual(
      comparableBridgeOptions([plainWithChildren]),
    );
    expect(comparableBridgeOptions([pairedEnabled])).toEqual(
      comparableBridgeOptions([plainEnabled]),
    );
    for (const options of [
      paired,
      pairedWithArgs,
      pairedWithEngine,
      pairedWithChildren,
      pairedEnabled,
    ]) {
      expect(options.channelFactory).toBeUndefined();
    }
    expect(paired.executionEngines!.legacy).toBe(defaultSpawnChannelFactory);
    expect(pairedWithArgs.executionEngines!.legacy).toBe(withArgs[1]!.factory);
    expect(pairedWithChildren.executionEngines!.legacy).toBe(
      spawnedBy.get(pairedWithChildren)![0],
    );
    await expect(paired.executionEngines!.managed(WS_BOUND)).rejects.toThrow(
      'No Managed execution engine is available in this host.',
    );
    const spawn = {
      operation: 'spawn' as const,
      request: { workspaceCwd: WS_BOUND },
      daemonOwnedStandalone: false,
    };
    await expect(paired.executionEngines!.select(spawn)).resolves.toBe(
      'legacy',
    );
    expect(pairedWithEngine.executionEngines!.managed).toBe(managed.factory);
    await expect(
      pairedWithEngine.executionEngines!.select(spawn),
    ).resolves.toBe('managed');
    expect(managed.evaluate).toHaveBeenCalledTimes(1);
  });

  // 【補足】maxTotalSessions（全ワークスペース合計のセッション上限）が、内部生成ブリッジの freshSessionAdmission
  // （新規セッション受付の判定フック）に結線され、上限到達時に TotalSessionLimitExceededError を投げることを確認する。
  // makeBridge(1) で既に 1 セッションある状態にしている。
  it('wires total admission into the internally-created bridge', async () => {
    let freshSessionAdmission: BridgeFreshSessionAdmission | undefined;
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn((opts: BridgeOptions) => {
          freshSessionAdmission = opts.freshSessionAdmission;
          return makeBridge(1);
        }),
      };
    });

    const { createServeApp } = await import('./server.js');
    createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: WS_BOUND,
        maxTotalSessions: 1,
      } as Parameters<typeof createServeApp>[0],
      () => 0,
    );

    expect(freshSessionAdmission).toBeDefined();
    let rejection: unknown;
    try {
      freshSessionAdmission!({
        operation: 'spawn',
        workspaceCwd: WS_BOUND,
      });
    } catch (err) {
      rejection = err;
    }
    expect(rejection).toMatchObject({
      name: 'TotalSessionLimitExceededError',
      limit: 1,
      scope: 'total',
      operation: 'spawn',
      workspaceCwd: WS_BOUND,
    });
  });

  // 【補足】loadAdmission: false（負荷による受付制御を無効化）のとき、/daemon/status が無効状態のスナップショットを返すこと。
  // supertest の request(app) で実際に HTTP リクエストを投げている（Host ヘッダーはホスト検証を通すため）。
  it('reports disabled load admission on the default-bridge path when opted out', async () => {
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn(() => makeBridge()),
      };
    });

    const { createServeApp } = await import('./server.js');
    const { DISABLED_LOAD_ADMISSION_SNAPSHOT } = await import(
      './load-admission.js'
    );
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: WS_BOUND,
        loadAdmission: false,
      } as Parameters<typeof createServeApp>[0],
      () => 0,
    );
    const res = await request(app)
      .get('/daemon/status')
      .set('Host', '127.0.0.1:0');
    expect(res.status).toBe(200);
    expect(res.body.runtime.loadAdmission).toEqual(
      DISABLED_LOAD_ADMISSION_SNAPSHOT,
    );
  });

  // 【補足】既定では負荷による受付制御が有効で、/daemon/status に enabled: true が出ること。
  it('enables load admission by default on the default-bridge path', async () => {
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn(() => makeBridge()),
      };
    });

    const { createServeApp } = await import('./server.js');
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: WS_BOUND,
      } as Parameters<typeof createServeApp>[0],
      () => 0,
    );
    const res = await request(app)
      .get('/daemon/status')
      .set('Host', '127.0.0.1:0');
    expect(res.status).toBe(200);
    expect(res.body.runtime.loadAdmission).toMatchObject({
      enabled: true,
      overloaded: false,
    });
  });

  // 【補足】セッション復元のタイムアウト（sessionRestoreTimeoutMs）は、初期化タイムアウトが既定（60 秒）より長ければ
  // それに合わせて引き上げられる（90 秒 → 90 秒）ことを確認する。
  it('wires the effective restore timeout into the direct bridge', async () => {
    const bridgeOptions: BridgeOptions[] = [];
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn((opts: BridgeOptions) => {
          bridgeOptions.push(opts);
          return makeBridge();
        }),
      };
    });

    const { createServeApp } = await import('./server.js');
    createServeApp({
      port: 0,
      hostname: '127.0.0.1',
      mode: 'http-bridge',
      workspace: WS_BOUND,
      initializeTimeoutMs: 90_000,
    });

    expect(bridgeOptions).toHaveLength(1);
    expect(bridgeOptions[0]).toMatchObject({
      initializeTimeoutMs: 90_000,
      sessionRestoreTimeoutMs: 90_000,
    });
  });

  // 【補足】逆に初期化タイムアウトが短くても（10 秒）、復元タイムアウトは既定の 60 秒より下がらないこと。
  it('does not let a short initialize timeout lower the restore budget', async () => {
    const bridgeOptions: BridgeOptions[] = [];
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn((opts: BridgeOptions) => {
          bridgeOptions.push(opts);
          return makeBridge();
        }),
      };
    });

    const { createServeApp } = await import('./server.js');
    createServeApp({
      port: 0,
      hostname: '127.0.0.1',
      mode: 'http-bridge',
      workspace: WS_BOUND,
      initializeTimeoutMs: 10_000,
    });

    expect(bridgeOptions).toHaveLength(1);
    expect(bridgeOptions[0]).toMatchObject({
      initializeTimeoutMs: 10_000,
      sessionRestoreTimeoutMs: 60_000,
    });
  });

  it.each([
    {
      label: 'derives the scheduled-task budget from the restore budget',
      sessionRestoreTimeoutMs: 90_000,
      expected: 100_000,
    },
    {
      label: 'passes the disable sentinel when the derived value overflows',
      sessionRestoreTimeoutMs: MAX_SESSION_RESTORE_TIMEOUT_MS,
      expected: MAX_SESSION_RESTORE_TIMEOUT_MS + 1,
    },
  ])('$label', async ({ sessionRestoreTimeoutMs, expected }) => {
    // Without this, deleting the `loadTimeoutMs` / `reviveTimeoutMs` arguments
    // ships green and both helpers silently fall back to their own 70s
    // defaults — so boot rehydrate and keepalive revive would preempt a
    // longer in-flight restore while the non-abortable bridge restore keeps
    // running.
    //
    // 日本語
    // このテストが無いと、`loadTimeoutMs` / `reviveTimeoutMs` の引数を削除しても green のまま出荷され、両ヘルパーが
    // 黙って自前の既定値 70 秒にフォールバックしてしまう ―― その結果、起動時の再水和（rehydrate）と keepalive の復帰が、
    // 中断不能なブリッジの復元が走り続けている間に、より長い実行中の復元を先取りして打ち切ってしまう。
    // 【補足】スケジュールタスク用の予算は「復元タイムアウト + 10 秒」（90 秒 → 100 秒）。
    // 復元タイムアウトが setTimeout の上限値（MAX_SESSION_RESTORE_TIMEOUT_MS）のときは、上限 + 1 という
    // 「監視タイマー無効化」の番兵値（sentinel）が渡される。
    // あわせて、rehydrate と keepalive に渡される restoreSession コールバックが、プライマリランタイムで
    // restoreSessionCore（worktree 対応の復元処理）を action: 'resume' で呼ぶこと、
    // ランタイムの世代（generation）が閉じられた後は workspace_generation_closed で拒否されることを確認する。
    type RestoreSession = StartScheduledTaskKeepaliveOptions['restoreSession'];
    let rehydrateOpts:
      | { loadTimeoutMs?: number; restoreSession?: RestoreSession }
      | undefined;
    let keepaliveOpts:
      | { reviveTimeoutMs?: number; restoreSession?: RestoreSession }
      | undefined;
    const restoredSession = { sessionId: 'task-session' };
    const restoreSessionCore = vi
      .fn()
      .mockResolvedValue({ kind: 'restored', session: restoredSession });
    vi.doMock('./server/session-restore.js', async () => ({
      ...(await vi.importActual<typeof import('./server/session-restore.js')>(
        './server/session-restore.js',
      )),
      restoreSessionCore,
    }));
    vi.doMock('./scheduled-task-keepalive.js', async () => {
      const actual = await vi.importActual<
        typeof import('./scheduled-task-keepalive.js')
      >('./scheduled-task-keepalive.js');
      return {
        ...actual,
        rehydrateScheduledTaskSessions: vi.fn(
          async (opts: NonNullable<typeof rehydrateOpts>) => {
            rehydrateOpts = opts;
            return { attempted: 0, restored: 0, failed: 0 };
          },
        ),
        startScheduledTaskKeepalive: vi.fn(
          (opts: NonNullable<typeof keepaliveOpts>) => {
            keepaliveOpts = opts;
            return { stop: () => {} };
          },
        ),
      };
    });
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn(() => makeBridge()),
      };
    });

    const { createServeApp } = await import('./server.js');
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: WS_BOUND,
        sessionRestoreTimeoutMs,
      },
      undefined,
      // Keepalive and rehydrate only run when the daemon manages task sessions
      // and the workspace is trusted.
      // keepalive と rehydrate は、デーモンがタスクのセッションを管理し、かつワークスペースが信頼されているときだけ動く。
      { manageScheduledTaskSessions: true, primaryWorkspaceTrusted: true },
    );
    await vi.waitFor(() => expect(rehydrateOpts).toBeDefined());

    expect(rehydrateOpts?.loadTimeoutMs).toBe(expected);
    expect(keepaliveOpts?.reviveTimeoutMs).toBe(expected);
    const registry = (app.locals as { workspaceRegistry: WorkspaceRegistry })
      .workspaceRegistry;
    const runtime = registry.primary;
    for (const callback of [
      rehydrateOpts?.restoreSession,
      keepaliveOpts?.restoreSession,
    ]) {
      expect(callback).toBeTypeOf('function');
      await expect(
        callback!({
          sessionId: 'task-session',
          workspaceCwd: WS_BOUND,
          sourceType: 'scheduled_task',
          sourceId: 'task-1',
        }),
      ).resolves.toBe(restoredSession);
      expect(restoreSessionCore).toHaveBeenLastCalledWith(
        expect.objectContaining({
          action: 'resume',
          runtime,
          workspaceCwd: WS_BOUND,
          sessionId: 'task-session',
          restoreSource: { sourceType: 'scheduled_task', sourceId: 'task-1' },
          assertRuntimeGenerationOpen: expect.any(Function),
        }),
      );
    }
    registry.primaryEntry.current!.guard.close();
    await expect(
      keepaliveOpts!.restoreSession!({
        sessionId: 'task-session',
        workspaceCwd: WS_BOUND,
      }),
    ).rejects.toMatchObject({ code: 'workspace_generation_closed' });
    expect(restoreSessionCore).toHaveBeenCalledTimes(2);
  });
});

// 【補足】負荷モニター（CPU 負荷・イベントループ遅延を監視して過負荷かを判定する）のファクトリ注入の検証。
describe('createServeApp load admission factory injection', () => {
  // 【補足】注入したファクトリがちょうど 1 回呼ばれ、その「過負荷」判定が freshSessionAdmission（新規セッションの
  // 受付拒否 'System overloaded'）と /daemon/status の表示の両方に反映されることを確認する。
  it('uses the injected monitor factory and wires its verdict into admission', async () => {
    const factory = vi.fn(() => ({
      snapshot: () => ({
        enabled: true,
        overloaded: true,
        reason: 'cpu_load' as const,
        loadRatio: 3,
        eventLoopLagP99Ms: 1,
        sampledAtMs: 1,
      }),
      dispose: vi.fn(),
    }));
    let captured: Record<string, unknown> | undefined;
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn((opts: Record<string, unknown>) => {
          captured = opts;
          return makeBridge();
        }),
      };
    });

    const { createServeApp } = await import('./server.js');
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: WS_BOUND,
      } as Parameters<typeof createServeApp>[0],
      () => 0,
      { createLoadAdmissionMonitor: factory },
    );
    expect(factory).toHaveBeenCalledTimes(1);

    const admission = captured?.['freshSessionAdmission'] as
      | ((ctx: { operation: string; workspaceCwd: string }) => unknown)
      | undefined;
    expect(admission).toBeTypeOf('function');
    expect(() =>
      admission!({ operation: 'spawn', workspaceCwd: WS_BOUND }),
    ).toThrow('System overloaded');

    // The fake bridge does not enforce admission internally, so the HTTP
    // refusal is pinned by the real-bridge E2E rig; here the status verdict
    // proves the injected monitor reaches the app's status projection.
    // 偽のブリッジは内部で受付制御を行わないので、HTTP での拒否は本物のブリッジを使う E2E の仕組みで確認している。
    // ここではステータスの判定結果によって、注入したモニターがアプリのステータス表示まで届くことを証明する。
    const res = await request(app)
      .get('/daemon/status')
      .set('Host', '127.0.0.1:0');
    expect(res.status).toBe(200);
    expect(res.body.runtime.loadAdmission).toMatchObject({
      enabled: true,
      overloaded: true,
      reason: 'cpu_load',
    });
  });

  // 【補足】createServeApp が設定エラーで例外を投げたとき、負荷モニターがリーク（タイマーが残る）しないことの検証。
  // ここでは本物のブリッジを使うため vi.doUnmock() と vi.resetModules() でモックを外している。
  describe('createServeApp load admission failure cleanup', () => {
    // 【補足】不正な eventRingSize（0）でブリッジ生成が失敗した場合、作成済みのモニターが dispose され、
    // そのサンプリング用 setInterval（2000 ms 間隔）が clearInterval で止められることを確認する。
    it('disposes the monitor when the default bridge rejects an invalid ring', async () => {
      vi.doUnmock('./acp-session-bridge.js');
      vi.resetModules();
      const [intervalSpy, clearIntervalSpy] = [
        vi.spyOn(globalThis, 'setInterval'),
        vi.spyOn(globalThis, 'clearInterval'),
      ];
      const [{ createLoadAdmissionMonitor }, { createServeApp }] =
        await Promise.all([
          import('./load-admission.js'),
          import('./server.js'),
        ]);
      const monitor = createLoadAdmissionMonitor();
      const dispose = vi.spyOn(monitor, 'dispose');
      const factory = vi.fn(() => monitor);
      try {
        expect(() =>
          createServeApp(
            {
              workspace: WS_BOUND,
              hostname: '127.0.0.1',
              eventRingSize: 0,
            } as Parameters<typeof createServeApp>[0],
            () => 0,
            { createLoadAdmissionMonitor: factory },
          ),
        ).toThrow(/Invalid eventRingSize: 0/);
        expect(factory).toHaveBeenCalledTimes(1);
        expect(dispose).toHaveBeenCalledTimes(1);
        const timer = intervalSpy.mock.results.find(
          (result, index) => intervalSpy.mock.calls[index]?.[1] === 2000,
        )?.value;
        expect(timer).toBeDefined();
        expect(clearIntervalSpy).toHaveBeenCalledWith(timer);
      } finally {
        monitor.dispose();
      }
    });

    // 【補足】危険な CORS 設定（--allow-origin '*'）はモニター作成より前に拒否され、モニターが作られないこと。
    it('rejects unsafe origins before creating the default monitor', async () => {
      vi.doUnmock('./acp-session-bridge.js');
      vi.resetModules();
      const [{ createLoadAdmissionMonitor }, { createServeApp }] =
        await Promise.all([
          import('./load-admission.js'),
          import('./server.js'),
        ]);
      const monitor = createLoadAdmissionMonitor();
      const dispose = vi.spyOn(monitor, 'dispose');
      const factory = vi.fn(() => monitor);
      try {
        expect(() =>
          createServeApp(
            {
              workspace: WS_BOUND,
              hostname: '127.0.0.1',
              allowOrigins: ['*'],
            } as Parameters<typeof createServeApp>[0],
            () => 0,
            { createLoadAdmissionMonitor: factory },
          ),
        ).toThrow(/Refusing to start with --allow-origin/);
        expect(factory).not.toHaveBeenCalled();
        expect(dispose).not.toHaveBeenCalled();
      } finally {
        monitor.dispose();
      }
    });

    it.each([
      {
        scenario: 'missing authentication',
        requireAuth: false,
        token: undefined,
        javaUrl: 'http://127.0.0.1:1',
        error: /requires an authenticated loopback daemon/,
      },
      {
        scenario: 'invalid Java URL',
        requireAuth: true,
        token: 'test-token',
        javaUrl: 'invalid-url',
        error: /Invalid URL/,
      },
      {
        scenario: 'non-loopback Java URL',
        requireAuth: true,
        token: 'test-token',
        javaUrl: 'https://example.com',
        error: /Managed local Java URL must be a loopback HTTP origin/,
      },
      {
        scenario: 'Java URL with non-root path',
        requireAuth: true,
        token: 'test-token',
        javaUrl: 'http://127.0.0.1:8080/prefix',
        error: /Managed local Java URL must be a loopback HTTP origin/,
      },
    ])(
      // 【補足】managedLocalWeb（ローカルの Java サービスと連携する管理 Web 設定）の検証エラー
      // （認証なし、URL 不正、ループバック以外、ルート以外のパス）が、モニター作成前に検出されることを確認する。
      'rejects invalid managed local Web settings before creating a monitor: $scenario',
      async ({ requireAuth, token, javaUrl, error }) => {
        vi.doUnmock('./acp-session-bridge.js');
        vi.resetModules();
        const [{ createLoadAdmissionMonitor }, { createServeApp }] =
          await Promise.all([
            import('./load-admission.js'),
            import('./server.js'),
          ]);
        const monitor = createLoadAdmissionMonitor();
        const dispose = vi.spyOn(monitor, 'dispose');
        const factory = vi.fn(() => monitor);
        try {
          expect(() =>
            createServeApp(
              {
                workspace: WS_BOUND,
                hostname: '127.0.0.1',
                requireAuth,
                token,
              } as Parameters<typeof createServeApp>[0],
              () => 0,
              {
                managedLocalWeb: {
                  javaUrl,
                  signingKey: 'fixture-key',
                  tenantId: 'fixture-tenant',
                  actorId: 'fixture-actor',
                  productScope: 'qwen-code',
                  agentId: 'fixture-agent',
                },
                createLoadAdmissionMonitor: factory,
              },
            ),
          ).toThrow(error);
          expect(factory).not.toHaveBeenCalled();
          expect(dispose).not.toHaveBeenCalled();
        } finally {
          monitor.dispose();
        }
      },
    );

    // 【補足】loadAdmission: false なら、ブリッジ生成が失敗する設定でもモニター自体を作らないこと。
    it('does not construct a monitor for an opted-out invalid bridge', async () => {
      vi.doUnmock('./acp-session-bridge.js');
      vi.resetModules();
      const [{ createLoadAdmissionMonitor }, { createServeApp }] =
        await Promise.all([
          import('./load-admission.js'),
          import('./server.js'),
        ]);
      const factory = vi.fn(() => createLoadAdmissionMonitor());
      try {
        expect(() =>
          createServeApp(
            {
              workspace: WS_BOUND,
              hostname: '127.0.0.1',
              eventRingSize: 0,
              loadAdmission: false,
            } as Parameters<typeof createServeApp>[0],
            () => 0,
            { createLoadAdmissionMonitor: factory },
          ),
        ).toThrow(/Invalid eventRingSize: 0/);
        expect(factory).not.toHaveBeenCalled();
      } finally {
        factory.mock.results.forEach((result) => {
          if (result.type === 'return') result.value.dispose();
        });
      }
    });
  });
});

// 【補足】ワークスペースレジストリが外部から注入された場合、createServeApp は負荷モニターを作らず
// （注入されたファクトリも呼ばない）、/daemon/status には無効状態のスナップショットを返すことを確認する。
// 【推測】注入側（run-qwen-serve.ts）が同等の受付制御を持つため、二重に監視しない設計。
describe('createServeApp load admission with injected workspace registry', () => {
  it('never builds a monitor and reports disabled when a registry is injected', async () => {
    const factory = vi.fn(() => ({
      snapshot: () => ({
        enabled: true,
        overloaded: true,
        reason: 'cpu_load' as const,
        loadRatio: 3,
        eventLoopLagP99Ms: 1,
        sampledAtMs: 1,
      }),
      dispose: vi.fn(),
    }));
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn(() => makeBridge()),
      };
    });

    const { createServeApp } = await import('./server.js');
    const { createWorkspaceRegistry } = await import('./workspace-registry.js');
    const { ClientMcpSenderRegistry } = await import(
      './acp-http/client-mcp-sender-registry.js'
    );
    const { DISABLED_LOAD_ADMISSION_SNAPSHOT } = await import(
      './load-admission.js'
    );
    const registry = createWorkspaceRegistry([
      {
        workspaceId: 'primary',
        workspaceCwd: WS_BOUND,
        sessionRuntimeBaseDir: '/tmp/wiring-registry-runtime',
        primary: true,
        trusted: true,
        env: { mode: 'parent-process', overlayKeys: [] },
        bridge: makeBridge(),
        workspaceService: {} as never,
        routeFileSystemFactory: {} as never,
        clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
      } as never,
    ]);
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: WS_BOUND,
      } as Parameters<typeof createServeApp>[0],
      () => 0,
      { createLoadAdmissionMonitor: factory, workspaceRegistry: registry },
    );
    expect(factory).not.toHaveBeenCalled();
    const res = await request(app)
      .get('/daemon/status')
      .set('Host', '127.0.0.1:0');
    expect(res.status).toBe(200);
    expect(res.body.runtime.loadAdmission).toEqual(
      DISABLED_LOAD_ADMISSION_SNAPSHOT,
    );
  });
});
