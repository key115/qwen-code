/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { webcrypto } from 'node:crypto';
import {
  act,
  useContext,
  useLayoutEffect,
  useState,
  type ContextType,
  type ReactNode,
} from 'react';
import {
  TrajectoryLiveContext,
  useTrajectoryLiveSnapshot,
} from '../../trajectory/trajectory-live-context.js';
import {
  McpAppToolsContext,
  McpAppGeneratedUiContext,
  McpAppGeneratedUiOwnerContext,
  type McpAppGeneratedUiInvalidation,
} from '../../mcpAppHostContext.js';
import { BrowserTurnNotifications } from '../../browser-turn-notifications';
import { I18nProvider } from '../../i18n.js';
import { SessionRecoveryBanner } from '../../components/SessionRecoveryBanner.js';
import { ModRowAskerContext } from '../../components/messages/mod-rows.js';
import type { McpAppDisplay } from '../../components/messages/McpApp.js';
import {
  GeneratedUiInstanceStore,
  instanceKey,
  resourceKey,
  type InstanceSlot,
} from '../../generated-ui/instance-store.js';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonEvent,
  DaemonModRow,
  DaemonModRowAnswer,
  DaemonSessionContextStatus,
  NonBlockingPromptAccepted,
  DaemonSseConnectReason,
  DaemonTranscriptBlock,
  DaemonTranscriptStore,
  DaemonUiSessionActions,
  DaemonUnrecognizedDiagnostic,
  GoalStateResponse,
  PromptResult,
} from '@qwen-code/sdk/daemon';
import {
  DaemonCapabilityMissingError,
  DaemonHttpError,
  DaemonStandaloneCreationOutcomeUnknownError,
  createDaemonTranscriptStore,
  estimateDaemonTranscriptBlockBytes,
  normalizeDaemonEvent,
  UNRECOGNIZED_DIAGNOSTICS_LIMIT,
} from '@qwen-code/sdk/daemon';
import {
  DaemonSessionProvider,
  useDaemonActions,
  useDaemonSessionOwnerGuard,
  useDaemonConnection,
  useDaemonSessionNotices,
  useDaemonPendingPermissions,
  useDaemonPromptSettled,
  useOptionalDaemonPromptSettled,
  useDaemonPromptStatus,
  useDaemonStreamingState,
  useDaemonTranscriptBlocks,
  useDaemonTranscriptHistory,
  useDaemonTranscriptState,
  useDaemonTranscriptStore,
  useDaemonTurnNavigationState,
  useDaemonTurnNavigationStore,
  useDaemonHistoryNavigationStore,
  useDaemonWorkspaceEventSignals,
  type DaemonSessionProviderProps,
  type DaemonConnectionState,
  type DaemonPromptSettledEvent,
  type DaemonSessionActions,
  type DaemonSessionNotice,
  type DaemonTurnNavigationSnapshot,
  type DaemonWorkspaceEventSignals,
} from './DaemonSessionProvider.js';
import {
  DaemonWorkspaceProvider,
  useOptionalDaemonWorkspace,
} from '../workspace/DaemonWorkspaceProvider.js';
import {
  clearSidechannelMidTurnInjected,
  getSidechannelMidTurnInjected,
} from '../midTurnInjectedSidechannel.js';
import {
  createTurnNotificationObserver,
  TurnNotificationContext,
  type TurnNotificationObserver,
} from './turn-notification-context.js';
import { persistStableClientId } from './clientLifecycle.js';
import { DaemonAvailability } from '../availability.js';
import { DaemonAvailabilityContext } from '../availability-context.js';

// 【補足】このファイルの役割: DaemonSessionProvider.tsx（Web Shell とローカルデーモン `qwen serve` の
// 1 セッション分の接続を管理する React プロバイダー）の大規模な統合テスト。
// - SDK（@qwen-code/sdk/daemon）の DaemonClient / DaemonSessionClient を vi.mock で偽物に差し替え、
//   本物のプロバイダーを jsdom 上に描画して、フック（useDaemonConnection など）が返す状態を検証する。
// - 主な検証対象: セッションの作成・ロード・復元、SSE（Server-Sent Events）購読と再接続、
//   replay スナップショット注入、transcript（会話ログ）のバッチ反映とページング、保持容量（ブロック数/バイト数）、
//   プロンプト送信と決着（settlement）通知、ハートビート、認証エラー、Generated UI（MCP App）の所有者管理、
//   Goal 状態、Workflow モード同期など。
// - テストの基本形: `sdkMocks.sessions.push(createMockSession(...))` で「次にロードされるセッション」を予約し、
//   `renderWithProvider(<Harness />, props)` で描画、Harness コンポーネント内でフックの戻り値を
//   外側の変数に書き出してから expect で検査する（React Testing Library を使わない素朴な方式）。
// - `events` には async generator（`async function*`）を渡し、SSE で届くイベント列を擬似的に流す。
// 関連: ./DaemonSessionProvider.tsx（本体）, ./actions.ts, ../../trajectory/trajectory-live-context.ts,
// ../../generated-ui/instance-store.ts
//
// 【補足】MockSession は SDK の DaemonSessionClient（1 セッションへの接続ハンドル）の偽物の型。
// プロバイダーが呼び出すメソッド（prompt / submitPrompt / cancel / heartbeat / context / events など）と、
// ロード時にデーモンが返すスナップショット情報（replaySnapshot, lastEventId, eventEpoch など）を持つ。
// `?` 付きのプロパティは TypeScript のオプショナルプロパティ（Java でいう「null 可能なフィールド」に近い）。
interface MockSession {
  backgroundTurn?: import('@qwen-code/sdk/daemon').DaemonBackgroundTurn;
  restoredArtifacts?: import('@qwen-code/sdk/daemon').DaemonSessionArtifact[];
  sessionId: string;
  workspaceCwd: string;
  clientId: string;
  state?: Record<string, unknown>;
  hasActivePrompt?: boolean;
  historyHasMore?: boolean;
  historyAnchorRecordId?: string;
  replayProjectionWatermark?: number;
  replayDegraded?: boolean;
  replaySnapshotComplete?: boolean;
  replayPartial?: boolean;
  replayError?: string;
  eventEpoch?: string;
  askModRow?: (row: DaemonModRow) => Promise<DaemonModRowAnswer>;
  session?: Record<string, unknown>;
  client?: MockClient;
  lastEventId?: number;
  setLastEventId: (lastEventId: number | undefined) => void;
  prompt: (
    req: unknown,
    signal?: AbortSignal,
  ) => Promise<PromptResult | NonBlockingPromptAccepted>;
  submitPrompt: (
    req: unknown,
    signal?: AbortSignal,
  ) => Promise<NonBlockingPromptAccepted>;
  removePendingPrompt: (promptId: string) => Promise<{ removed: boolean }>;
  removeMidTurnMessage: (messageId: string) => Promise<{ removed: boolean }>;
  cancel: () => Promise<void>;
  setModel: (modelId: string) => Promise<{ modelId: string }>;
  heartbeat: () => Promise<{ ok: boolean }>;
  shellCommand: (command: string, signal?: AbortSignal) => Promise<unknown>;
  goal: () => Promise<GoalStateResponse>;
  controlGoal: (request: unknown) => Promise<GoalStateResponse>;
  context: () => Promise<{
    v: 1;
    sessionId: string;
    workspaceCwd: string;
    state: Record<string, unknown>;
    recovery?: NonNullable<DaemonConnectionState['context']>['recovery'];
  }>;
  subscribeGeneratedUiRevocation?: (
    listener: (revision: number) => void,
  ) => () => void;
  supportedCommands: () => Promise<{
    v: 1;
    sessionId: string;
    availableCommands: unknown[];
    availableSkills: string[];
  }>;
  respondToSessionPermission: () => Promise<boolean>;
  close: () => Promise<void>;
  detach: () => Promise<void>;
  updateMetadata: (metadata: {
    displayName?: string;
  }) => Promise<{ displayName?: string }>;
  getTranscriptPage: (opts: unknown) => Promise<{
    events: DaemonEvent[];
    hasMore: boolean;
    nextCursor?: string;
    partial?: true;
    replayError?: string;
  }>;
  getTurnIndexPage: (opts: unknown) => Promise<{
    v: 1;
    sessionId: string;
    snapshot: string;
    totalTurns: number;
    start: number;
    turns: Array<{
      ordinal: number;
      turnId: string;
      kind: 'prompt';
      label: string;
    }>;
  }>;
  replaySnapshot: {
    compactedReplay: DaemonEvent[];
    liveJournal: DaemonEvent[];
    lifecycleReplay?: DaemonEvent[];
    lifecycleReplayIncomplete?: boolean;
  };
  consumeReplaySnapshot: () => {
    compactedReplay: DaemonEvent[];
    liveJournal: DaemonEvent[];
  };
  events: (opts?: {
    signal?: AbortSignal;
    maxQueued?: number;
    sseConnectReason?: DaemonSseConnectReason;
    onEpoch?: (epoch: string) => void;
  }) => AsyncGenerator<DaemonEvent, void, unknown>;
}

// 【補足】MockClient は SDK の DaemonClient（デーモン全体への HTTP クライアント）の偽物の型。
// ワークスペース単位の API（skills / MCP / git / runtime など）とセッション横断の API
// （pending prompt の削除、セッション分岐 branchSession、transcript ページ取得など）を持つ。
interface MockClient {
  createOrAttachSession: (req: unknown) => Promise<MockSession>;
  capabilities: () => Promise<unknown>;
  brand: () => Promise<unknown>;
  workspaceProviders: () => Promise<unknown>;
  listWorkspaceSessions: () => Promise<unknown[]>;
  listStandaloneSessions: () => Promise<unknown[]>;
  getStandaloneSessionOptions: () => Promise<unknown>;
  closeSession: () => Promise<void>;
  setSessionApprovalMode: () => Promise<{ mode: string }>;
  workspaceMcp: () => Promise<unknown>;
  workspaceMcpTools: () => Promise<unknown>;
  restartMcpServer: () => Promise<unknown>;
  workspaceSkills: () => Promise<unknown>;
  workspaceConfigSkills: () => Promise<unknown>;
  workspaceRuntimeSkills: () => Promise<unknown>;
  ensureRuntime: () => Promise<unknown>;
  runtimeStatus: () => Promise<unknown>;
  workspaceAcpStatus: () => Promise<unknown>;
  workspaceAcpPreheat: () => Promise<unknown>;
  workspaceGit: () => Promise<unknown>;
  workspaceByCwd: (
    workspaceCwd: string,
  ) => Pick<
    MockClient,
    | 'workspaceGit'
    | 'workspaceConfigSkills'
    | 'workspaceRuntimeSkills'
    | 'ensureRuntime'
    | 'runtimeStatus'
  >;
  workspaceTools: () => Promise<unknown>;
  setWorkspaceToolEnabled: () => Promise<unknown>;
  workspaceMemory: () => Promise<unknown>;
  readWorkspaceFile: () => Promise<unknown>;
  writeWorkspaceMemory: () => Promise<unknown>;
  listWorkspaceAgents: () => Promise<unknown>;
  getWorkspaceAgent: () => Promise<unknown>;
  createWorkspaceAgent: () => Promise<unknown>;
  deleteWorkspaceAgent: () => Promise<void>;
  getPendingPrompts: (
    sessionId: string,
    opts?: { clientId?: string },
  ) => Promise<unknown>;
  removePendingPrompt: (
    sessionId: string,
    promptId: string,
    opts?: { clientId?: string },
  ) => Promise<{ removed: boolean }>;
  removeMidTurnMessage: (
    sessionId: string,
    messageId: string,
    opts?: { clientId?: string },
  ) => Promise<{ removed: boolean }>;
  branchSession: (
    sessionId: string,
    req: { name?: string; atRecordId?: string },
    clientId?: string,
  ) => Promise<{
    sessionId: string;
    displayName: string;
    clientId?: string;
  }>;
  getSessionTranscriptPage: (
    sessionId: string,
    opts: unknown,
  ) => Promise<unknown>;
}

// 【補足】vi.hoisted() は、vi.mock() のファクトリ（ファイル先頭へ巻き上げられて import より先に実行される）から
// 参照できるようにモックを先に生成するための仕組み。ここで作った vi.fn() 群を各テストから
// `sdkMocks.xxx.mockResolvedValue(...)` のように差し替えて、デーモンの応答を制御する。
// - sessions: 次に作成/ロードされるセッションのキュー（takeSession が先頭から 1 つずつ取り出す）
// - daemonClientOptions: DaemonClient のコンストラクタに渡されたオプションの記録（baseUrl / token の検証用）
const sdkMocks = vi.hoisted(() => {
  const sessions: MockSession[] = [];
  const daemonClientOptions: unknown[] = [];
  const capabilities = vi.fn();
  const brand = vi.fn();
  const workspaceProviders = vi.fn();
  const listWorkspaceSessions = vi.fn();
  const listStandaloneSessions = vi.fn();
  const getStandaloneSessionOptions = vi.fn();
  const closeSession = vi.fn();
  const setSessionApprovalMode = vi.fn();
  const workspaceMcp = vi.fn();
  const workspaceMcpTools = vi.fn();
  const restartMcpServer = vi.fn();
  const workspaceSkills = vi.fn();
  const workspaceConfigSkills = vi.fn();
  const workspaceRuntimeSkills = vi.fn();
  const ensureRuntime = vi.fn();
  const runtimeStatus = vi.fn();
  const workspaceAcpStatus = vi.fn();
  const workspaceAcpPreheat = vi.fn();
  const workspaceGit = vi.fn();
  const workspaceByCwd = vi.fn((_workspaceCwd: string) => ({
    workspaceGit,
    workspaceConfigSkills,
    workspaceRuntimeSkills,
    ensureRuntime,
    runtimeStatus,
  }));
  const workspaceTools = vi.fn();
  const setWorkspaceToolEnabled = vi.fn();
  const workspaceMemory = vi.fn();
  const readWorkspaceFile = vi.fn();
  const writeWorkspaceMemory = vi.fn();
  const listWorkspaceAgents = vi.fn();
  const getWorkspaceAgent = vi.fn();
  const createWorkspaceAgent = vi.fn();
  const deleteWorkspaceAgent = vi.fn();
  const getPendingPrompts = vi.fn();
  const removePendingPrompt = vi.fn();
  const removeMidTurnMessage = vi.fn();
  const branchSession = vi.fn();
  const getSessionTranscriptPage = vi.fn();

  // 【補足】SDK の DaemonClient の代わりに使われるクラス。ワークスペース系 API は共有の vi.fn() を指し、
  // createOrAttachSession は MockDaemonSessionClient.createOrAttach 経由で予約済みセッションを返す。
  class MockDaemonClient {
    constructor(opts: unknown) {
      daemonClientOptions.push(opts);
    }

    createOrAttachSession = vi.fn((req: unknown) =>
      MockDaemonSessionClient.createOrAttach(this, req),
    );
    capabilities = capabilities;
    brand = brand;
    workspaceProviders = workspaceProviders;
    listWorkspaceSessions = listWorkspaceSessions;
    listStandaloneSessions = listStandaloneSessions;
    getStandaloneSessionOptions = getStandaloneSessionOptions;
    closeSession = closeSession;
    setSessionApprovalMode = setSessionApprovalMode;
    workspaceMcp = workspaceMcp;
    workspaceMcpTools = workspaceMcpTools;
    restartMcpServer = restartMcpServer;
    workspaceSkills = workspaceSkills;
    workspaceConfigSkills = workspaceConfigSkills;
    workspaceRuntimeSkills = workspaceRuntimeSkills;
    ensureRuntime = ensureRuntime;
    runtimeStatus = runtimeStatus;
    workspaceAcpStatus = workspaceAcpStatus;
    workspaceAcpPreheat = workspaceAcpPreheat;
    workspaceGit = workspaceGit;
    workspaceByCwd = workspaceByCwd;
    workspaceTools = workspaceTools;
    setWorkspaceToolEnabled = setWorkspaceToolEnabled;
    workspaceMemory = workspaceMemory;
    readWorkspaceFile = readWorkspaceFile;
    writeWorkspaceMemory = writeWorkspaceMemory;
    listWorkspaceAgents = listWorkspaceAgents;
    getWorkspaceAgent = getWorkspaceAgent;
    createWorkspaceAgent = createWorkspaceAgent;
    deleteWorkspaceAgent = deleteWorkspaceAgent;
    getPendingPrompts = getPendingPrompts;
    removePendingPrompt = removePendingPrompt;
    removeMidTurnMessage = removeMidTurnMessage;
    branchSession = branchSession;
    getSessionTranscriptPage = getSessionTranscriptPage;
    dispose = vi.fn();
  }

  // 【補足】予約キューから次のセッションを取り出し、呼び出し元クライアントを紐付けて返す。
  // キューが空のときは例外にして「想定外のロード」がテスト失敗として見えるようにしている。
  function takeSession(client: unknown): MockSession {
    const session = sessions.shift();
    if (!session) throw new Error('No mock daemon session queued');
    session.client = client as MockClient;
    return session;
  }

  // 【補足】SDK の DaemonSessionClient の静的ファクトリ（createOrAttach / load / resume / restoreWorktree /
  // createStandalone / loadStandalone / resumeStandalone）を偽装する。どの経路で接続したか
  // （ワークスペースのロードか、standalone セッションの再開か等）を、各 vi.fn() の呼び出し記録で検証できる。
  class MockDaemonSessionClient {
    static createOrAttach = vi.fn(
      async (client: unknown, _req: unknown): Promise<MockSession> =>
        takeSession(client),
    );
    static load = vi.fn(
      async (
        client: unknown,
        _sessionId: string,
        _opts?: unknown,
        _clientId?: string,
      ): Promise<MockSession> => takeSession(client),
    );
    static resume = vi.fn(
      async (
        client: unknown,
        _sessionId: string,
        _opts?: unknown,
        _clientId?: string,
      ): Promise<MockSession> => takeSession(client),
    );
    static restoreWorktree = vi.fn(
      async (
        client: unknown,
        _sessionId: string,
        _opts?: unknown,
        _clientId?: string,
      ): Promise<MockSession> => takeSession(client),
    );
    static createStandalone = vi.fn(
      async (client: unknown, _opts?: unknown): Promise<MockSession> =>
        takeSession(client),
    );
    static loadStandalone = vi.fn(
      async (
        client: unknown,
        _sessionId: string,
        _opts?: unknown,
        _clientId?: string,
      ): Promise<MockSession> => takeSession(client),
    );
    static resumeStandalone = vi.fn(
      async (
        client: unknown,
        _sessionId: string,
        _opts?: unknown,
        _clientId?: string,
      ): Promise<MockSession> => takeSession(client),
    );
  }

  return {
    sessions,
    daemonClientOptions,
    capabilities,
    brand,
    workspaceProviders,
    workspaceSkills,
    workspaceConfigSkills,
    workspaceRuntimeSkills,
    ensureRuntime,
    runtimeStatus,
    listStandaloneSessions,
    getStandaloneSessionOptions,
    workspaceAcpStatus,
    workspaceAcpPreheat,
    workspaceGit,
    workspaceByCwd,
    MockDaemonClient,
    MockDaemonSessionClient,
    workspaceMcpTools,
    closeSession,
    getPendingPrompts,
    removePendingPrompt,
    removeMidTurnMessage,
    branchSession,
    getSessionTranscriptPage,
    // 【補足】各テスト前（beforeEach）に呼ばれ、全モックを既定の応答に戻す。
    // 既定値は「初期化済みで空のワークスペース」（providers / skills / tools などが空配列）を表す。
    // mockReset() は呼び出し履歴と実装の両方を消すので、直後に mockResolvedValue で既定応答を入れ直している。
    reset() {
      sessions.length = 0;
      daemonClientOptions.length = 0;
      capabilities.mockReset();
      capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: [],
      });
      brand.mockReset();
      brand.mockResolvedValue({});
      workspaceProviders.mockReset();
      workspaceProviders.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        providers: [],
      });
      listWorkspaceSessions.mockReset();
      listWorkspaceSessions.mockResolvedValue([]);
      listStandaloneSessions.mockReset();
      listStandaloneSessions.mockResolvedValue([]);
      getStandaloneSessionOptions.mockReset();
      getStandaloneSessionOptions.mockResolvedValue({
        v: 1,
        initialized: true,
        providers: [],
      });
      closeSession.mockReset();
      closeSession.mockResolvedValue(undefined);
      setSessionApprovalMode.mockReset();
      setSessionApprovalMode.mockResolvedValue({ mode: 'default' });
      workspaceMcp.mockReset();
      workspaceMcp.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        servers: [],
      });
      workspaceMcpTools.mockReset();
      workspaceMcpTools.mockResolvedValue({
        v: 1,
        serverName: 'mock',
        tools: [],
      });
      restartMcpServer.mockReset();
      restartMcpServer.mockResolvedValue({ restarted: true });
      workspaceSkills.mockReset();
      workspaceSkills.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        skills: [],
      });
      workspaceConfigSkills.mockReset();
      workspaceConfigSkills.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        skills: [],
      });
      workspaceRuntimeSkills.mockReset();
      workspaceRuntimeSkills.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        runtimeEpoch: 1,
        skills: [],
      });
      ensureRuntime.mockReset();
      ensureRuntime.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        state: 'idle',
        runtimeLive: true,
        runtimeEpoch: 1,
        capabilities: {
          skills: { state: 'ready', revision: 0, runtimeEpoch: 1 },
        },
      });
      runtimeStatus.mockReset();
      runtimeStatus.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        state: 'idle',
        runtimeLive: true,
        runtimeEpoch: 1,
        capabilities: {
          skills: { state: 'ready', revision: 0, runtimeEpoch: 1 },
        },
      });
      workspaceAcpStatus.mockReset();
      workspaceAcpStatus.mockResolvedValue({ channelLive: true });
      workspaceAcpPreheat.mockReset();
      workspaceAcpPreheat.mockResolvedValue({
        ready: true,
        channelLive: true,
        durationMs: 1,
      });
      workspaceGit.mockReset();
      workspaceGit.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        branch: 'main',
      });
      workspaceByCwd.mockReset();
      workspaceByCwd.mockImplementation((_workspaceCwd: string) => ({
        workspaceGit,
        workspaceConfigSkills,
        workspaceRuntimeSkills,
        ensureRuntime,
        runtimeStatus,
      }));
      workspaceTools.mockReset();
      workspaceTools.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        acpChannelLive: true,
        tools: [],
      });
      setWorkspaceToolEnabled.mockReset();
      setWorkspaceToolEnabled.mockResolvedValue({ ok: true });
      workspaceMemory.mockReset();
      workspaceMemory.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        files: [],
      });
      readWorkspaceFile.mockReset();
      readWorkspaceFile.mockResolvedValue({ path: 'QWEN.md', text: '' });
      writeWorkspaceMemory.mockReset();
      writeWorkspaceMemory.mockResolvedValue({ ok: true });
      listWorkspaceAgents.mockReset();
      listWorkspaceAgents.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        agents: [],
      });
      getWorkspaceAgent.mockReset();
      getWorkspaceAgent.mockResolvedValue({ agent: undefined });
      createWorkspaceAgent.mockReset();
      createWorkspaceAgent.mockResolvedValue({ ok: true });
      deleteWorkspaceAgent.mockReset();
      deleteWorkspaceAgent.mockResolvedValue(undefined);
      getPendingPrompts.mockReset();
      getPendingPrompts.mockResolvedValue({ pendingPrompts: [] });
      removePendingPrompt.mockReset();
      removePendingPrompt.mockResolvedValue({ removed: true });
      removeMidTurnMessage.mockReset();
      removeMidTurnMessage.mockResolvedValue({ removed: true });
      branchSession.mockReset();
      branchSession.mockResolvedValue({
        sessionId: 'branch-session',
        displayName: 'Branch Session',
      });
      getSessionTranscriptPage.mockReset();
      MockDaemonSessionClient.createOrAttach.mockReset();
      MockDaemonSessionClient.createOrAttach.mockImplementation(
        async (client: unknown, _req: unknown): Promise<MockSession> =>
          takeSession(client),
      );
      MockDaemonSessionClient.load.mockReset();
      MockDaemonSessionClient.load.mockImplementation(
        async (client: unknown, _sessionId: string): Promise<MockSession> =>
          takeSession(client),
      );
      MockDaemonSessionClient.resume.mockReset();
      MockDaemonSessionClient.resume.mockImplementation(
        async (client: unknown, _sessionId: string): Promise<MockSession> =>
          takeSession(client),
      );
      MockDaemonSessionClient.restoreWorktree.mockReset();
      MockDaemonSessionClient.restoreWorktree.mockImplementation(
        async (client: unknown, _sessionId: string): Promise<MockSession> =>
          takeSession(client),
      );
      MockDaemonSessionClient.createStandalone.mockReset();
      MockDaemonSessionClient.createStandalone.mockImplementation(
        async (client: unknown): Promise<MockSession> => takeSession(client),
      );
      MockDaemonSessionClient.loadStandalone.mockReset();
      MockDaemonSessionClient.loadStandalone.mockImplementation(
        async (client: unknown): Promise<MockSession> => takeSession(client),
      );
      MockDaemonSessionClient.resumeStandalone.mockReset();
      MockDaemonSessionClient.resumeStandalone.mockImplementation(
        async (client: unknown): Promise<MockSession> => takeSession(client),
      );
    },
  };
});

// 【補足】@qwen-code/sdk/daemon をモジュールごと差し替える。importOriginal で本物を読み込み、
// DaemonClient / DaemonSessionClient だけを偽物に置き換え、それ以外（normalizeDaemonEvent や
// createDaemonTranscriptStore などの純粋なユーティリティ）は本物をそのまま使う。
vi.mock('@qwen-code/sdk/daemon', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qwen-code/sdk/daemon')>();
  return {
    ...actual,
    STANDALONE_SESSION_OPTIONS_CAPABILITY: 'standalone_session_options_v1',
    DaemonClient: sdkMocks.MockDaemonClient,
    DaemonSessionClient: sdkMocks.MockDaemonSessionClient,
  };
});

// 【補足】DaemonSessionProvider 全体のテストスイート。前半は個別の it、途中にテーマ別の入れ子 describe がある。
describe('DaemonSessionProvider', () => {
  // 【補足】trajectory（ツール実行やモデル要求の実行ライフサイクル）を表す SSE フレームを作るヘルパー。
  // kind='tool' ならツール呼び出し（tool_call_update + _meta.toolLifecycle）、
  // kind='request' ならモデル要求（agent_message_chunk + _meta.executionLifecycle）として、
  // phase='started'（実行中）/'ended'（成功で終了）のイベントを生成する。
  const lifecycleFrame = (
    id: number,
    phase: 'started' | 'ended',
    executionId = 'tool-1',
    kind: 'request' | 'tool' = 'tool',
  ): DaemonEvent => ({
    id,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate:
          kind === 'tool' ? 'tool_call_update' : 'agent_message_chunk',
        ...(kind === 'tool'
          ? { toolCallId: 'call-1' }
          : { content: { type: 'text', text: '' } }),
        _meta: {
          [kind === 'tool' ? 'toolLifecycle' : 'executionLifecycle']: {
            v: 1,
            kind,
            executionId,
            sessionId: 'session-1',
            ...(kind === 'tool'
              ? { callId: 'call-1', toolName: 'read_file' }
              : { promptId: 'prompt-1', model: 'qwen-test' }),
            phase,
            startedAt: 100,
            ...(phase === 'ended'
              ? {
                  executionStatus: 'success',
                  endedAt: 120,
                  executionDurationMs: 20,
                  durationMs: 20,
                  outcome: 'success',
                }
              : { executionStatus: 'running' }),
          },
        },
      },
    },
  });
  // 【補足】replay_complete は「再接続時の履歴再送（replay）が追いついた」ことを示す番兵（sentinel）イベント。
  const replayComplete: DaemonEvent = {
    v: 1,
    type: 'replay_complete',
    data: {},
  };
  // 【補足】AbortSignal が中断されるまで待つ Promise。async generator をここで待機させると、
  // 「ストリームが開いたまま何も届かない」状態を再現できる（ファイル末尾の同名関数のコメントも参照）。
  const untilAborted = (signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (signal?.aborted) resolve();
      else signal?.addEventListener('abort', () => resolve(), { once: true });
    });

  // 【補足】Mod rows（拡張機能がメッセージ行を書き換える仕組み）の検証。保存済みセッションをクリアして開き直すと、
  // ModRowAskerContext が新しいインスタンスに置き換わり、以前の回答や「unhooked（フックなし）」状態を持ち越さないことを確認する。
  // 持ち越すと、別のロードで得た書き換え結果が誤って表示されるおそれがある。
  it('discards Mod row answers and unhooked state when a saved session reopens', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_mod_rows'],
    });
    const beforeClose = vi.fn(async () => ({ status: 'unhooked' as const }));
    const afterReopen = vi.fn(async () => ({
      status: 'answered' as const,
      props: { text: 'Rewritten' },
    }));
    sdkMocks.sessions.push(createMockSession({ askModRow: beforeClose }));
    let current: ContextType<typeof ModRowAskerContext>;
    let actions: DaemonSessionActions | undefined;
    // 【補足】Harness はフックの戻り値を外側の変数へ書き出すだけのテスト用コンポーネント（何も描画しない）。
    // プロバイダーの状態が変わって再レンダーされるたびに current / actions が最新値に更新される。
    function Harness() {
      current = useContext(ModRowAskerContext);
      actions = useDaemonActions();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    const row: DaemonModRow = {
      component: 'AssistantMessage',
      props: { text: 'Original', isFirstOfReply: true },
    };
    const before = requireActions(current);
    before.watch(row, () => {});
    await flushPromises();
    expect(beforeClose).toHaveBeenCalledWith(row);

    await act(async () => requireActions(actions).clearSession());
    expect(current).toBeUndefined();
    sdkMocks.sessions.push(
      createMockSession({ eventEpoch: 'epoch-2', askModRow: afterReopen }),
    );
    // 【補足】act() は React の状態更新・effect をまとめて実行させるテスト用の関数。loadSession の Promise を
    // act の外で await するため、いったん変数に受け取ってから次の act の中で完了を待っている。
    let reload!: Promise<void>;
    act(() => {
      reload = requireActions(actions).loadSession('session-1');
    });
    await act(async () => {
      await reload;
      await flushPromises();
    });

    const reopened = requireActions(current);
    expect(reopened).not.toBe(before);
    reopened.watch(row, () => {});
    await flushPromises();
    expect(afterReopen).toHaveBeenCalledWith(row);
    expect(reopened.answer(row)).toEqual({ text: 'Rewritten' });
  });

  // 【補足】trajectory（ツール/モデル要求の実行状況）について、ロード時の replay スナップショットと、その後の SSE で届く
  // メタデータだけのイベント（transcript ブロックを作らないライフサイクルフレーム）が、同じ購読の上で途切れずにつながることを確認する。
  // replay 中は 'catching-up'、replay_complete 後は 'live' になり、状態が unknown → success/running に更新されること、
  // SSE の購読（events()）が 1 回だけで済むことを検証する。request / tool の両方の種類で実行する（%s に入る）。
  it.each(['request', 'tool'] as const)(
    'bridges trajectory replay and metadata-only events on the existing subscription (%s)',
    async (kind) => {
      const frame = (
        id: number,
        phase: 'started' | 'ended',
        executionId = 'tool-1',
      ) => lifecycleFrame(id, phase, executionId, kind);
      const release = createDeferred<void>();
      const seen = createDeferred<void>();
      // 【補足】events は SSE ストリームの代役となる async generator。release が解決されるまで待ってから
      // ended フレーム → replay_complete → 新しい started フレームの順に yield し、最後は中断まで待機する。
      const events = vi.fn(async function* (
        opts: { signal?: AbortSignal } = {},
      ) {
        await release.promise;
        yield frame(2, 'ended');
        yield replayComplete;
        yield frame(3, 'started', 'tool-2');
        seen.resolve();
        await untilAborted(opts.signal);
      });
      sdkMocks.sessions.push(
        createMockSession({
          lastEventId: 1,
          replaySnapshot: {
            compactedReplay: [frame(1, 'started')],
            liveJournal: [],
          },
          events,
        }),
      );
      let snapshot: ReturnType<typeof useTrajectoryLiveSnapshot> | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      function Harness() {
        snapshot = useTrajectoryLiveSnapshot();
        blocks = useDaemonTranscriptBlocks();
        return null;
      }
      await renderWithProvider(<Harness />, { autoConnect: true });
      expect(snapshot?.status).toBe('catching-up');
      expect(
        [
          ...snapshot![kind === 'tool' ? 'tools' : 'requests'].entries.values(),
        ].map((entry) => entry.status),
      ).toEqual(['unknown']);
      await act(async () => {
        release.resolve();
        await seen.promise;
        await flushPromises();
      });
      expect(events).toHaveBeenCalledTimes(1);
      expect(snapshot).toMatchObject({
        status: 'live',
        epoch: 'epoch-1',
        lastEventId: 3,
      });
      expect(
        [
          ...snapshot![kind === 'tool' ? 'tools' : 'requests'].entries.values(),
        ].map((entry) => entry.status),
      ).toEqual(['success', 'running']);
      expect(blocks).toEqual([]);
    },
  );

  // 【補足】ページング対応のデーモンで、ページング可能な履歴がまだ永続化されていないとき、
  // lifecycleReplay（メモリ上の補助データ）から trajectory を初期化することを確認する。incomplete=true が付き、
  // transcript ブロックは作らない（trajectory 表示専用のデータであるため）。
  it.each(['request', 'tool'] as const)(
    'seeds trajectory from the memory supplement while paged history is not yet persisted (%s)',
    async (kind) => {
      const frame = (
        id: number,
        phase: 'started' | 'ended',
        executionId = 'tool-1',
      ) => lifecycleFrame(id, phase, executionId, kind);
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: ['session_transcript_pagination'],
      });
      sdkMocks.sessions.push(
        createMockSession({
          lastEventId: 2,
          replaySnapshot: {
            compactedReplay: [frame(1, 'started')],
            liveJournal: [],
            lifecycleReplay: [frame(1, 'started'), frame(2, 'ended')],
            lifecycleReplayIncomplete: true,
          },
          async *events(opts = {}) {
            yield replayComplete;
            await untilAborted(opts.signal);
          },
        }),
      );
      let snapshot: ReturnType<typeof useTrajectoryLiveSnapshot> | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      function Harness() {
        snapshot = useTrajectoryLiveSnapshot();
        blocks = useDaemonTranscriptBlocks();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        historyPageSize: 100,
      });
      expect(snapshot).toMatchObject({
        status: 'live',
        lastEventId: 2,
        incomplete: true,
      });
      expect(
        [
          ...snapshot![kind === 'tool' ? 'tools' : 'requests'].entries.values(),
        ].map((entry) => entry.status),
      ).toEqual(['success']);
      expect(blocks).toEqual([]);
    },
  );

  // 【補足】再開カーソル（lastEventId）なしで attach した場合、デーモンは replay_complete を送らない。
  // それでも最初のライフサイクルイベントで 'live' になり、ストリームから学習した epoch を使うことを確認する。
  it('tracks live lifecycle events on a cursorless attachment without replay_complete', async () => {
    const session = createMockSession({
      lastEventId: undefined,
      async *events(opts = {}) {
        session.eventEpoch = 'learned-epoch';
        yield lifecycleFrame(1, 'started', 'request-1', 'request');
        await untilAborted(opts.signal);
      },
    });
    session.eventEpoch = undefined;
    sdkMocks.sessions.push(session);
    let snapshot: ReturnType<typeof useTrajectoryLiveSnapshot> | undefined;
    function Harness() {
      snapshot = useTrajectoryLiveSnapshot();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    expect(snapshot).toMatchObject({ status: 'live', epoch: 'learned-epoch' });
    expect([...snapshot!.requests.entries.values()]).toEqual([
      expect.objectContaining({ status: 'running' }),
    ]);
  });

  // 【補足】短い切断の後、同じセッションに再購読して trajectory が復旧することを確認する。
  // 実行中だったツールの終了イベントが再購読後に届けば success に更新され、状態は 'live' に戻る。
  it('retains trajectory terminals and recovers a short disconnect on the same session', async () => {
    const drop = createDeferred<void>();
    const connected = createDeferred<void>();
    const resumed = createDeferred<void>();
    let subscriptions = 0;
    sdkMocks.sessions.push(
      createMockSession({
        lastEventId: 0,
        async *events(opts = {}) {
          subscriptions++;
          if (subscriptions === 1) {
            yield replayComplete;
            yield lifecycleFrame(1, 'started');
            connected.resolve();
            await drop.promise;
            return;
          }
          yield lifecycleFrame(2, 'ended');
          yield replayComplete;
          resumed.resolve();
          await untilAborted(opts.signal);
        },
      }),
    );
    let snapshot: ReturnType<typeof useTrajectoryLiveSnapshot> | undefined;
    function Harness() {
      snapshot = useTrajectoryLiveSnapshot();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await connected.promise;
    expect([...snapshot!.tools.entries.values()][0]?.status).toBe('running');
    await act(async () => {
      drop.resolve();
      await resumed.promise;
      await flushPromises();
    });
    expect(subscriptions).toBe(2);
    expect(snapshot?.status).toBe('live');
    expect(
      [...snapshot!.tools.entries.values()].map((entry) => entry.status),
    ).toEqual(['success']);
  });

  // 【補足】同じセッション ID のまま別ワークスペースへ切り替える読み込み中は、前の trajectory を 'stale'（古い）にし、
  // 実行中の項目を unknown として扱うことを確認する。読み込み完了後は新しいワークスペースのスコープになる。
  it('invalidates the previous trajectory while a same-id workspace switch is loading', async () => {
    sdkMocks.sessions.push(
      createMockSession({
        async *events(opts = {}) {
          yield replayComplete;
          yield lifecycleFrame(1, 'started');
          await untilAborted(opts.signal);
        },
      }),
    );
    let snapshot: ReturnType<typeof useTrajectoryLiveSnapshot> | undefined;
    let actions: DaemonSessionActions | undefined;
    function Harness() {
      snapshot = useTrajectoryLiveSnapshot();
      actions = useDaemonActions();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    expect([...snapshot!.tools.entries.values()][0]?.status).toBe('running');
    const pendingLoad = createDeferred<MockSession>();
    sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
      async () => pendingLoad.promise,
    );
    let switched!: Promise<void>;
    await act(async () => {
      switched = requireActions(actions).loadSession('session-1', {
        workspaceCwd: '/other-workspace',
      });
      await flushPromises();
    });
    expect(snapshot).toMatchObject({ status: 'stale' });
    expect([...snapshot!.tools.entries.values()]).toEqual([
      expect.objectContaining({
        event: expect.objectContaining({ executionId: 'tool-1' }),
        status: 'unknown',
      }),
    ]);
    await act(async () => {
      pendingLoad.resolve(
        createMockSession({
          workspaceCwd: '/other-workspace',
          events: createIdleEvents(),
        }),
      );
      await switched;
      await flushPromises();
    });
    expect(snapshot?.scope).toContain('/other-workspace');
  });

  // 【補足】リングバッファ追い出し（ring_evicted）で state_resync_required が届いたとき、新しいスナップショットを再ロードして
  // trajectory を作り直すことを確認する（lastEventId も新しい値になる）。
  it('rebuilds trajectory from a fresh snapshot after ring eviction', async () => {
    const gap = createDeferred<void>();
    const loaded = createDeferred<void>();
    sdkMocks.sessions.push(
      createMockSession({
        lastEventId: 0,
        async *events() {
          yield replayComplete;
          yield lifecycleFrame(1, 'started');
          await gap.promise;
          yield {
            v: 1,
            type: 'state_resync_required',
            data: { reason: 'ring_evicted' },
          };
        },
      }),
      createMockSession({
        lastEventId: 10,
        replaySnapshot: {
          compactedReplay: [lifecycleFrame(10, 'ended')],
          liveJournal: [],
        },
        async *events(opts = {}) {
          yield replayComplete;
          loaded.resolve();
          await untilAborted(opts.signal);
        },
      }),
    );
    let snapshot: ReturnType<typeof useTrajectoryLiveSnapshot> | undefined;
    function Harness() {
      snapshot = useTrajectoryLiveSnapshot();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      gap.resolve();
      await loaded.promise;
      await flushPromises();
    });
    expect(snapshot).toMatchObject({ status: 'live', lastEventId: 10 });
    expect(
      [...snapshot!.tools.entries.values()].map((entry) => entry.status),
    ).toEqual(['success']);
  });

  // 【補足】maxBlocks（保持ブロック数の上限）に達した後でも、ビューポート境界（captureLiveBoundary）が
  // 永続化済みのレコード ID を指し続け、ページングで到達可能なままであることを確認する。
  it('retains a persisted viewport boundary after the legacy live window reaches capacity', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replay = (id: number): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: `turn-${id}` },
          _meta: {
            'qwen.session.recordId': `record-${id}`,
            qwenTranscript: { sourceRecordIds: [`record-${id}`] },
          },
        },
      },
    });
    sdkMocks.sessions.push(
      createMockSession({
        replaySnapshot: {
          compactedReplay: [replay(1), replay(2), replay(3)],
          liveJournal: [],
        },
      }),
    );
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let navigation:
      | ReturnType<typeof useDaemonHistoryNavigationStore>
      | undefined;
    function Harness() {
      history = useDaemonTranscriptHistory();
      navigation = useDaemonHistoryNavigationStore();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true, maxBlocks: 2 });
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      events: [replay(0)],
      hasMore: false,
    });
    expect(navigation?.captureLiveBoundary()).toMatchObject({
      beforeRecordId: 'record-2',
      reachable: true,
    });
    await act(async () => {
      await history?.loadMore();
    });
    expect(history).toMatchObject({ hasMore: false, capacityReached: true });
    expect(navigation?.captureLiveBoundary()).toMatchObject({
      beforeRecordId: 'record-2',
      reachable: true,
    });
  });

  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  // 【補足】React の act() 警告を抑えるため IS_REACT_ACT_ENVIRONMENT を立て、SDK モックを初期化する。
  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    sdkMocks.reset();
  });

  // 【補足】各テスト後に描画したルートをアンマウントし（プロバイダー側の購読停止・後始末が走る）、
  // DOM コンテナを除去し、vi.stubGlobal で差し替えた fetch などのグローバルを元に戻す。
  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
    vi.unstubAllGlobals();
  });

  // 【補足】autoConnect なしで描画した場合、接続状態は 'idle' で transcript は空であること（勝手に接続しない）を確認する。
  it('exposes idle connection state without auto connect', async () => {
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] | undefined;

    function Harness() {
      connection = useDaemonConnection();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />);

    expect(connection).toEqual({ status: 'idle' });
    expect(blocks).toEqual([]);
  });

  // 【補足】ヘッドレスのターンメタデータ（ターン一覧などのナビゲーション情報）は、デーモンが対応 capability を
  // 宣言しているときだけ読み込むことを確認する。
  it('loads headless turn metadata only when the capability is present', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_turn_navigation'],
    });
    const getTurnIndexPage = vi.fn(async () => ({
      v: 1 as const,
      sessionId: 'session-navigation',
      snapshot: 'snapshot-1',
      totalTurns: 300,
      start: 299,
      turns: [
        {
          ordinal: 299,
          turnId: 'turn-299',
          kind: 'prompt' as const,
          label: 'Newest turn',
        },
      ],
    }));
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-navigation',
        getTurnIndexPage,
      }),
    );
    let navigation: DaemonTurnNavigationSnapshot | undefined;

    function Harness() {
      navigation = useDaemonTurnNavigationState();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await vi.waitFor(() => expect(navigation?.mode).toBe('ready'));
    });

    expect(getTurnIndexPage).toHaveBeenCalledWith({ limit: 200 });
    expect(navigation).toMatchObject({
      sessionId: 'session-navigation',
      totalTurns: 300,
      effectiveTurnCount: 300,
    });
  });

  // 【補足】古い（legacy）デーモンにはターンメタデータを要求しないこと（未対応 API を叩いてエラーにしない）を確認する。
  it('does not read turn metadata from a legacy daemon', async () => {
    const getTurnIndexPage = vi.fn();
    sdkMocks.sessions.push(
      createMockSession({ sessionId: 'session-legacy', getTurnIndexPage }),
    );
    let navigation: DaemonTurnNavigationSnapshot | undefined;

    function Harness() {
      navigation = useDaemonTurnNavigationState();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });

    expect(navigation).toMatchObject({
      sessionId: 'session-legacy',
      mode: 'legacy',
      fallbackReason: 'unsupported',
    });
    expect(getTurnIndexPage).not.toHaveBeenCalled();
  });

  // 【補足】最初のターンメタデータ取得が失敗しても、セッション自体は connected のままであることを確認する（補助情報の失敗で接続を落とさない）。
  it('keeps the session connected when initial turn metadata fails', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_turn_navigation'],
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-navigation',
        getTurnIndexPage: vi.fn(async () => {
          throw new Error('metadata unavailable');
        }),
      }),
    );
    let connection: DaemonConnectionState | undefined;
    let navigation: DaemonTurnNavigationSnapshot | undefined;

    function Harness() {
      connection = useDaemonConnection();
      navigation = useDaemonTurnNavigationState();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await vi.waitFor(() => expect(navigation?.mode).toBe('degraded'));
    });

    expect(connection?.status).toBe('connected');
    expect(navigation?.error).toMatchObject({
      operation: 'index',
      message: 'metadata unavailable',
      retryable: true,
    });
  });

  // 【補足】プロンプトがデーモンに受理（admission）された直後に、ターンナビゲーション用の暫定ターンが
  // 正確な prompt id で追加されることを確認する。
  it('adds an exact provisional turn after prompt admission', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_turn_navigation'],
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-navigation',
        getTurnIndexPage: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'session-navigation',
          snapshot: 'snapshot-1',
          totalTurns: 0,
          start: 0,
          turns: [],
        })),
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let navigation: DaemonTurnNavigationSnapshot | undefined;

    function Harness() {
      actions = useDaemonActions();
      navigation = useDaemonTurnNavigationState();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await vi.waitFor(() => expect(navigation?.mode).toBe('ready'));
      await requireActions(actions).submitPrompt('A precise prompt');
    });

    expect(navigation?.provisionalTurns).toMatchObject([
      {
        provisionalId: 'live:prompt-1',
        promptId: 'prompt-1',
        label: 'A precise prompt',
      },
    ]);
  });

  // 【補足】永続化済みイベントに壊れたもの（malformed）が混ざっていても、それを読み飛ばして健全な過去のターンを特定できることを確認する。
  it('skips malformed persisted events while locating a healthy historical turn', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_turn_navigation'],
    });
    const malformedEvent = {
      v: 1,
      id: { toString: null, valueOf: null },
      type: 'session_update',
      data: { update: { sessionUpdate: 'plan', entries: [] } },
    } as unknown as DaemonEvent;
    sdkMocks.sessions.push(
      createMockSession({
        getTurnIndexPage: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'session-1',
          snapshot: 'snapshot-1',
          totalTurns: 1,
          start: 0,
          turns: [
            {
              ordinal: 0,
              turnId: 'turn-0',
              kind: 'prompt' as const,
              label: 'Healthy prompt',
            },
          ],
        })),
        getTranscriptPage: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'session-1',
          hasMore: false,
          targetRecordId: 'turn-0',
          events: [
            malformedEvent,
            {
              v: 1,
              id: 2,
              type: 'session_update',
              data: {
                update: {
                  sessionUpdate: 'user_message_chunk',
                  content: { type: 'text', text: 'Healthy prompt' },
                  _meta: { qwenTranscript: { sourceRecordIds: ['turn-0'] } },
                },
              },
            } as DaemonEvent,
          ],
        })),
      }),
    );
    let navigationStore:
      | ReturnType<typeof useDaemonTurnNavigationStore>
      | undefined;
    let navigation: DaemonTurnNavigationSnapshot | undefined;
    let liveBlocks: readonly DaemonTranscriptBlock[] = [];
    function Harness() {
      navigationStore = useDaemonTurnNavigationStore();
      navigation = useDaemonTurnNavigationState();
      liveBlocks = useDaemonTranscriptBlocks();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await vi.waitFor(() => expect(navigation?.mode).toBe('ready'));
      await expect(navigationStore!.locateOrdinal(0)).resolves.toMatchObject({
        turnId: 'turn-0',
        view: 'historical',
      });
    });
    expect(navigation?.error).toBeUndefined();
    expect(
      [...navigation!.historicalPages.values()].flatMap((page) => page.blocks),
    ).toContainEqual(
      expect.objectContaining({ kind: 'user', text: 'Healthy prompt' }),
    );
    expect(liveBlocks).toEqual([]);
  });

  // 【補足】「プロンプト削除」のブロードキャストが、そのプロンプトの受理応答より先に届く競合を扱えることを確認する。
  // 削除済みであることを覚えておき、後から届いた受理応答でターンを復活させない。
  it('remembers a removed prompt broadcast that precedes its admission response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_turn_navigation'],
    });
    const accepted = createDeferred<NonBlockingPromptAccepted>();
    const removal = createDeferred<void>();
    const removalDelivered = createDeferred<void>();
    const session = createMockSession({
      submitPrompt: vi.fn(() => accepted.promise),
      async *events(opts = {}) {
        await removal.promise;
        yield {
          v: 1,
          id: 1,
          type: 'pending_prompt_completed',
          originatorClientId: 'client-1',
          data: {
            sessionId: 'session-1',
            promptId: 'removed-prompt',
            state: 'removed',
          },
        } as DaemonEvent;
        removalDelivered.resolve();
        yield* createIdleEvents()(opts);
      },
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;
    let navigation: DaemonTurnNavigationSnapshot | undefined;
    let navigationStore:
      | ReturnType<typeof useDaemonTurnNavigationStore>
      | undefined;
    function Harness() {
      actions = useDaemonActions();
      navigation = useDaemonTurnNavigationState();
      navigationStore = useDaemonTurnNavigationStore();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    let submission: Promise<{ promptId: string }> | undefined;
    await act(async () => {
      await vi.waitFor(() => expect(navigation?.mode).toBe('ready'));
      submission = requireActions(actions).submitPrompt('Never executed', {
        optimisticUserMessage: false,
      });
      await vi.waitFor(() =>
        expect(session.submitPrompt).toHaveBeenCalledOnce(),
      );
      removal.resolve();
      await removalDelivered.promise;
    });
    await act(async () => {
      accepted.resolve({ promptId: 'removed-prompt', lastEventId: 0 });
      await submission;
      await navigationStore!.refreshHead();
    });
    expect(navigation?.provisionalTurns).toEqual([]);
    expect(navigation?.effectiveTurnCount).toBe(navigation?.totalTurns);
  });

  // 【補足】受理されたプロンプトが、楽観的に追加された（optimistic）ユーザーブロックと正確に対応付けられることを確認する。
  it('associates an admitted prompt with the exact optimistic user block', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_turn_navigation'],
    });
    sdkMocks.sessions.push(createMockSession());
    let actions: DaemonSessionActions | undefined;
    let navigation: DaemonTurnNavigationSnapshot | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    function Harness() {
      actions = useDaemonActions();
      navigation = useDaemonTurnNavigationState();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await vi.waitFor(() => expect(navigation?.mode).toBe('ready'));
      await requireActions(actions).submitPrompt('Exact optimistic prompt', {
        optimisticUserMessage: true,
      });
    });
    const optimistic = blocks.find(
      (block) =>
        block.kind === 'user' && block.text === 'Exact optimistic prompt',
    );
    expect(optimistic).toBeDefined();
    expect(optimistic?.promptId).toBe('prompt-1');
    expect(navigation?.provisionalTurns).toMatchObject([
      { promptId: 'prompt-1', blockId: optimistic!.id },
    ]);
  });

  // 【補足】ライブの transcript 範囲の外にある（ページングで遡る必要がある）アンカー付きのターンを、
  // full / summary の両 transcript モードで実体化（materialize）できることを確認する。
  it.each(['full', 'summary'] as const)(
    'materializes an anchored turn outside the live transcript in %s mode',
    async (subagentTranscriptMode) => {
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: ['session_turn_navigation'],
      });
      const liveOverlapEvent = {
        v: 1,
        id: 2,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'Live prompt' },
            _meta: {
              qwenTranscript: { sourceRecordIds: ['live-turn'] },
            },
          },
        },
      } as DaemonEvent;
      const session = createMockSession({
        sessionId: 'session-navigation',
        replaySnapshot: {
          compactedReplay: [],
          liveJournal: [liveOverlapEvent],
        },
        getTurnIndexPage: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'session-navigation',
          snapshot: 'snapshot-1',
          totalTurns: 1,
          start: 0,
          turns: [
            {
              ordinal: 0,
              turnId: 'turn-0',
              kind: 'prompt' as const,
              label: 'Historical prompt',
            },
          ],
        })),
        getTranscriptPage: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'session-navigation',
          events: [
            {
              v: 1,
              id: 1,
              type: 'session_update',
              data: {
                update: {
                  sessionUpdate: 'user_message_chunk',
                  content: { type: 'text', text: 'Historical prompt' },
                  _meta: {
                    qwenTranscript: { sourceRecordIds: ['turn-0'] },
                  },
                },
              },
            },
            liveOverlapEvent,
          ],
          hasMore: false,
          targetRecordId: 'turn-0',
          hasOlder: false,
        })),
      });
      sdkMocks.sessions.push(session);
      let navigationStore:
        | ReturnType<typeof useDaemonTurnNavigationStore>
        | undefined;
      let navigation: DaemonTurnNavigationSnapshot | undefined;

      function Harness() {
        navigationStore = useDaemonTurnNavigationStore();
        navigation = useDaemonTurnNavigationState();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        subagentTranscriptMode,
      });
      await act(async () => {
        await vi.waitFor(() => expect(navigation?.mode).toBe('ready'));
      });

      let location: Awaited<
        ReturnType<
          ReturnType<typeof useDaemonTurnNavigationStore>['locateOrdinal']
        >
      >;
      await act(async () => {
        location = await navigationStore!.locateOrdinal(0);
      });

      expect(location!).toMatchObject({
        turnId: 'turn-0',
        view: 'historical',
      });
      expect(navigation?.historicalPages.size).toBe(1);
      expect(navigation?.historicalRanges).toHaveLength(1);
      const historicalPage = [...navigation!.historicalPages.values()][0];
      expect([...historicalPage!.recordIds]).toEqual(['turn-0']);
      expect(navigation?.historicalRanges[0]?.newer).toEqual({ kind: 'live' });
      expect(session.getTranscriptPage).toHaveBeenCalledWith({
        atRecordId: 'turn-0',
        snapshot: 'snapshot-1',
        limit: 200,
        ...(subagentTranscriptMode === 'summary'
          ? { compactedReplayMode: 'summary' }
          : {}),
      });
    },
  );

  // 【補足】内容が同等な transcript 更新ではストリーミング状態のフック利用者を再レンダーしないこと（不要な再描画の抑制）を確認する。
  it('does not rerender streaming state consumers for equivalent transcript updates', async () => {
    let store: DaemonTranscriptStore | undefined;
    let renderCount = 0;

    function Harness() {
      store = useDaemonTranscriptStore();
      useDaemonStreamingState();
      renderCount += 1;
      return null;
    }

    await renderWithProvider(<Harness />);
    const initialRenderCount = renderCount;

    act(() => {
      store?.appendLocalUserMessage('first');
      store?.appendLocalUserMessage('second');
    });

    expect(renderCount).toBe(initialRenderCount);
  });

  // 【補足】capabilities ハンドシェイクの失敗を transcript（会話ログ）にエラーブロックとして混ぜないことを確認する。
  it('keeps capabilities handshake failures out of the transcript', async () => {
    sdkMocks.capabilities.mockRejectedValue(
      Object.assign(new Error('GET /capabilities: HTTP 400'), { status: 400 }),
    );
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      connection = useDaemonConnection();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });

    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'error',
      error: 'GET /capabilities: HTTP 400',
    });
    expect(blocks).toEqual([]);
  });

  // 【補足】既定では、接続時にセッションを作成しない（最初のプロンプトまで作成を遅らせる）ことを確認する。
  it('connects without creating a session by default', async () => {
    sdkMocks.workspaceProviders.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      approvalMode: 'yolo',
      providers: [],
    });
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'connected',
      workspaceCwd: '/mock-workspace',
      currentMode: 'yolo',
      gitBranch: 'main',
    });
    expect(connection).not.toHaveProperty('sessionId');
  });

  // 【補足】standalone セッション（ワークスペースに属さない単独セッション）のロードでは、ワークスペースへのフォールバックや
  // ワークスペース用メタデータ API の呼び出しをしないことを確認する。
  it('loads standalone sessions without workspace fallback or metadata calls', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/primary',
          primary: true,
          trusted: true,
        },
      ],
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-1',
        workspaceCwd: '/private/standalone-1',
        session: {
          sessionId: 'standalone-1',
          workspaceCwd: '/private/standalone-1',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-1',
          workingDirectory: { state: 'ready' },
        },
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'standalone-1',
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });

    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).toHaveBeenCalledWith(
      expect.anything(),
      'standalone-1',
      { timeoutMs: 70_000 },
      expect.any(String),
    );
    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceProviders).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceSkills).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceByCwd).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      sessionContext: { kind: 'standalone' },
      workspaceCwd: undefined,
      standaloneSession: {
        projectlessOutputDirectory: '/output/standalone-1',
        workingDirectory: { state: 'ready' },
      },
    });

    await act(async () => {
      await actions?.listSessions();
    });
    expect(sdkMocks.listStandaloneSessions).toHaveBeenCalledOnce();
  });

  // 【補足】standalone セッションの再開（resume）は専用ルート（resumeStandalone）を通ることを確認する。
  it('resumes standalone sessions through the dedicated route', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-resumed',
        workspaceCwd: '/private/standalone-resumed',
        session: {
          sessionId: 'standalone-resumed',
          workspaceCwd: '/private/standalone-resumed',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-resumed',
          workingDirectory: { state: 'ready' },
        },
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => flushPromises());
    let resume!: Promise<void>;
    act(() => {
      resume = requireActions(actions).resumeSession('standalone-resumed', {
        sessionContext: { kind: 'standalone' },
      });
    });
    await act(async () => flushPromises());
    await expect(resume).resolves.toBeUndefined();

    expect(
      sdkMocks.MockDaemonSessionClient.resumeStandalone,
    ).toHaveBeenCalledWith(
      expect.anything(),
      'standalone-resumed',
      { timeoutMs: 70_000 },
      expect.any(String),
    );
    expect(sdkMocks.MockDaemonSessionClient.resume).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'standalone-resumed',
      sessionContext: { kind: 'standalone' },
      workspaceCwd: undefined,
    });
  });

  // 【補足】standalone セッションの作業ディレクトリに関する失敗は、その対象セッションだけに閉じ込め、他へ波及させないことを確認する。
  it('keeps standalone working-directory failures target-scoped', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    sdkMocks.MockDaemonSessionClient.loadStandalone.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        { code: 'working_directory_compromised', retryable: false },
        'working directory compromised',
      ),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'standalone-broken',
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('error'));
    });

    expect(connection).toMatchObject({
      sessionId: 'standalone-broken',
      sessionContext: { kind: 'standalone' },
      standaloneSession: {
        errorCode: 'working_directory_compromised',
      },
    });
    expect(connection?.workspaceCwd).toBeUndefined();
    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).toHaveBeenCalledOnce();
    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
  });

  // 【補足】standalone セッションの復元で、書き込み権の競合（409 session_writer_conflict など）や一時的利用不可（503）が返ったら、
  // 自動で再試行し続けず、ユーザーが明示的に再試行するまで一時停止することを確認する。
  it.each([
    [409, 'session_writer_conflict'],
    [503, 'session_writer_unavailable'],
    [409, 'session_writer_lost'],
    [409, 'session_transcript_changed'],
  ] as const)(
    'pauses standalone restore on %s %s until explicit retry',
    async (status, code) => {
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/primary',
        features: ['standalone_sessions_v1'],
      });
      sdkMocks.MockDaemonSessionClient.loadStandalone.mockRejectedValue(
        new DaemonHttpError(status, { code, retryable: true }, 'writer fenced'),
      );
      let connection: DaemonConnectionState | undefined;
      let actions: DaemonSessionActions | undefined;
      function Harness() {
        connection = useDaemonConnection();
        actions = useDaemonActions();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        autoReconnect: true,
        reconnectDelayMs: 1,
        sessionId: 'fenced',
        sessionContext: { kind: 'standalone' },
      });
      await act(async () => {
        await vi.waitFor(() => expect(connection?.status).toBe('error'));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      expect(connection).toMatchObject({
        sessionId: 'fenced',
        standaloneSession: { errorCode: code },
        error: 'writer fenced',
      });
      expect(
        sdkMocks.MockDaemonSessionClient.loadStandalone,
      ).toHaveBeenCalledOnce();
      sdkMocks.MockDaemonSessionClient.loadStandalone.mockReset();
      sdkMocks.MockDaemonSessionClient.loadStandalone.mockRejectedValue(
        new DaemonHttpError(status, { code, retryable: true }, 'writer fenced'),
      );
      let retry!: Promise<void>;
      act(() => {
        retry = requireActions(actions).loadSession('fenced', {
          sessionContext: { kind: 'standalone' },
        });
        void retry.catch(() => undefined);
      });
      await act(async () => {
        await vi.waitFor(() =>
          expect(
            sdkMocks.MockDaemonSessionClient.loadStandalone,
          ).toHaveBeenCalledOnce(),
        );
      });
      await expect(retry).rejects.toMatchObject({ status });
      expect(
        sdkMocks.MockDaemonSessionClient.loadStandalone,
      ).toHaveBeenCalledOnce();
      expect(
        sdkMocks.MockDaemonSessionClient.createStandalone,
      ).not.toHaveBeenCalled();
      expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
    },
  );

  // 【補足】Live セッション（実行中のランタイムに属するセッション）を、一意に特定できる信頼済みランタイム経由でロードし、
  // そのランタイムの cwd（作業ディレクトリ）を UI 側に露出しないことを確認する。
  it('loads Live sessions through the unique trusted runtime without exposing its cwd', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['multi_workspace_sessions'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/primary',
          primary: true,
          trusted: true,
        },
        {
          id: 'live',
          cwd: '/conversations',
          kind: 'live',
          primary: false,
          trusted: true,
        },
      ],
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'live-1',
        workspaceCwd: '/conversations',
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'live-1',
      sessionContext: { kind: 'live' },
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      'live-1',
      expect.objectContaining({ workspaceCwd: '/conversations' }),
      expect.anything(),
    );
    expect(sdkMocks.workspaceProviders).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceSkills).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceByCwd).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      sessionContext: { kind: 'live' },
      workspaceCwd: undefined,
    });
  });

  // 【補足】ランタイムの所有者が曖昧（候補が複数）な場合、Live セッションのロードを 1 回だけ失敗させる（再試行ループしない、主ランタイムへフォールバックしない）ことを確認する。
  it('fails a Live load once when runtime ownership is ambiguous', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['multi_workspace_sessions'],
      workspaces: [
        {
          id: 'live-a',
          cwd: '/conversations/a',
          kind: 'live',
          primary: false,
          trusted: true,
        },
        {
          id: 'live-b',
          cwd: '/conversations/b',
          kind: 'live',
          primary: false,
          trusted: true,
        },
      ],
    });
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: true,
      sessionId: 'live-ambiguous',
      sessionContext: { kind: 'live' },
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('error'));
      await flushPromises();
    });
    await act(async () => {
      await wait(20);
      await flushPromises();
    });

    expect(connection).toMatchObject({
      error: 'Daemon advertises multiple Live session runtimes',
      sessionContext: { kind: 'live' },
    });
    expect(sdkMocks.capabilities).toHaveBeenCalledOnce();
    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).not.toHaveBeenCalled();
  });

  // 【補足】ワークスペース以外のセッションコンテキストと workspaceCwd が同時に指定された矛盾した props は、接続前に拒否することを確認する。
  it('rejects a non-workspace context combined with workspaceCwd before connecting', async () => {
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      workspaceCwd: '/primary',
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'error',
      error: 'standalone session context cannot include workspaceCwd',
    });
    expect(sdkMocks.capabilities).not.toHaveBeenCalled();

    await act(async () => {
      await expect(requireActions(actions).createSession()).rejects.toThrow(
        'standalone session context cannot include workspaceCwd',
      );
    });
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).not.toHaveBeenCalled();
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'error',
      error: 'standalone session context cannot include workspaceCwd',
    });
  });

  // 【補足】矛盾したコンテキスト props では、controlled（props で sessionId を指定する方式）のロードを開始しないことを確認する。
  it('does not start a controlled load for conflicting context props', async () => {
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'standalone-conflict',
      workspaceCwd: '/primary',
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => flushPromises());

    expect(connection).toMatchObject({
      status: 'error',
      error: 'standalone session context cannot include workspaceCwd',
    });
    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).not.toHaveBeenCalled();
    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
  });

  // 【補足】既に接続済みのセッションは、後から controlled props が矛盾した値になっても切断されず attach されたままであることを確認する。
  it('keeps a connected session attached when controlled props become conflicting', async () => {
    const activeSession = createMockSession({
      sessionId: 'workspace-active',
      workspaceCwd: '/workspace/active',
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(activeSession);
    let trajectoryStore: ContextType<typeof TrajectoryLiveContext>;
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      trajectoryStore = useContext(TrajectoryLiveContext);
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'workspace-active',
      sessionContext: { kind: 'workspace', cwd: '/workspace/active' },
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });
    const invalidation = vi.spyOn(trajectoryStore!, 'invalidate');
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionId="standalone-conflict"
          workspaceCwd="/workspace/active"
          sessionContext={{ kind: 'standalone' }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => flushPromises());

    expect(
      invalidation.mock.calls.filter(
        ([, reason]) => reason === 'stream_closed',
      ),
    ).toHaveLength(2);
    expect(connection).toMatchObject({
      status: 'error',
      error: 'standalone session context cannot include workspaceCwd',
    });
    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).not.toHaveBeenCalled();
    expect(activeSession.detach).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/session/workspace-active/detach'),
      expect.anything(),
    );

    await act(async () => {
      await expect(requireActions(actions).createSession()).rejects.toThrow(
        'standalone session context cannot include workspaceCwd',
      );
    });
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'error',
      error: 'standalone session context cannot include workspaceCwd',
    });
    expect(activeSession.detach).not.toHaveBeenCalled();

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionId="workspace-active"
          sessionContext={{ kind: 'workspace', cwd: '/workspace/active' }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });

    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/session/workspace-active/detach'),
      expect.anything(),
    );
  });

  // 【補足】セッション未接続（空）の controlled プロバイダーで、セッションコンテキストが変わったら状態を更新することを確認する。
  it('updates an empty controlled provider when its session context changes', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'workspace', cwd: '/primary' },
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(connection).toMatchObject({
          status: 'connected',
          sessionContext: { kind: 'workspace', cwd: '/primary' },
        }),
      );
    });

    sdkMocks.workspaceProviders.mockClear();
    sdkMocks.workspaceSkills.mockClear();
    sdkMocks.workspaceByCwd.mockClear();
    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionContext={{ kind: 'standalone' }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(connection).toMatchObject({
          status: 'connected',
          sessionContext: { kind: 'standalone' },
          workspaceCwd: undefined,
        }),
      );
    });

    expect(sdkMocks.workspaceProviders).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceSkills).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceByCwd).not.toHaveBeenCalled();
    expect(connection?.commands).toBeUndefined();
    expect(connection?.skills).toBeUndefined();
    expect(connection?.models).toBeUndefined();
    expect(connection?.providers).toBeUndefined();
    expect(connection?.currentModel).toBeUndefined();
    expect(connection?.currentMode).toBeUndefined();
    expect(connection?.gitBranch).toBeUndefined();
    expect(connection?.gitStatus).toBeUndefined();
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).not.toHaveBeenCalled();
  });

  // 【補足】遅延（deferred）standalone セッションを繰り返しクリアした後でも、モデル一覧が再取得（rehydrate）されることを確認する。
  it('rehydrates models after repeatedly clearing a deferred standalone session', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1', 'standalone_session_options_v1'],
    });
    sdkMocks.getStandaloneSessionOptions.mockResolvedValue({
      v: 1,
      initialized: true,
      current: {
        authType: 'USE_OPENAI',
        modelId: 'qwen3.8-max(USE_OPENAI)',
      },
      approvalMode: 'default',
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'USE_OPENAI',
          models: [
            {
              modelId: 'qwen3.8-max(USE_OPENAI)',
              name: 'Qwen 3.8 Max',
              isCurrent: true,
              contextLimit: 65_536,
            },
          ],
        },
      ],
    });
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(connection).toMatchObject({
          status: 'connected',
          sessionContext: { kind: 'standalone' },
          currentModel: 'qwen3.8-max(USE_OPENAI)',
          currentMode: 'default',
          contextWindow: 65_536,
        }),
      );
    });

    expect(connection?.models).toEqual([
      expect.objectContaining({
        id: 'qwen3.8-max(USE_OPENAI)',
        label: 'Qwen 3.8 Max',
        contextWindow: 65_536,
      }),
    ]);
    expect(connection?.workspaceCwd).toBeUndefined();
    expect(connection?.providers).toBeUndefined();
    expect(sdkMocks.getStandaloneSessionOptions).toHaveBeenCalledOnce();
    expect(sdkMocks.workspaceProviders).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceSkills).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceByCwd).not.toHaveBeenCalled();

    await act(async () => {
      await actions?.clearSession();
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(sdkMocks.getStandaloneSessionOptions).toHaveBeenCalledTimes(2);
        expect(connection?.currentModel).toBe('qwen3.8-max(USE_OPENAI)');
        expect(connection?.models).toHaveLength(1);
      });
    });

    await act(async () => {
      await actions?.clearSession();
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(sdkMocks.getStandaloneSessionOptions).toHaveBeenCalledTimes(3);
        expect(connection?.currentModel).toBe('qwen3.8-max(USE_OPENAI)');
        expect(connection?.models).toHaveLength(1);
      });
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).not.toHaveBeenCalled();
  });

  // 【補足】standalone の下書き（未作成セッション）状態で、オプション取得リクエストが失敗しても UI が使える状態であることを確認する。
  it('keeps a standalone draft usable when its options request fails', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1', 'standalone_session_options_v1'],
    });
    sdkMocks.getStandaloneSessionOptions.mockRejectedValue(
      new Error('options unavailable'),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });

    expect(connection?.models).toBeUndefined();
    expect(sdkMocks.getStandaloneSessionOptions).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('standalone session options failed'),
      expect.any(Error),
    );
    warn.mockRestore();
  });

  // 【補足】コンテキストを切り替えた後に、前のコンテキスト向けの古い standalone オプション応答が届いても公開しないこと（競合対策）を確認する。
  it('does not publish stale standalone options after switching contexts', async () => {
    const options = createDeferred<{
      v: 1;
      initialized: true;
      providers: never[];
    }>();
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1', 'standalone_session_options_v1'],
    });
    sdkMocks.getStandaloneSessionOptions.mockReturnValue(options.promise);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
    });
    await vi.waitFor(() =>
      expect(sdkMocks.getStandaloneSessionOptions).toHaveBeenCalledOnce(),
    );

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionContext={{ kind: 'workspace', cwd: '/primary' }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });
    await act(async () => {
      options.resolve({ v: 1, initialized: true, providers: [] });
      await flushPromises();
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(connection).toMatchObject({
          status: 'connected',
          sessionContext: { kind: 'workspace', cwd: '/primary' },
          workspaceCwd: '/primary',
        }),
      );
    });

    expect(connection?.currentModel).toBeUndefined();
    expect(sdkMocks.workspaceProviders).toHaveBeenCalled();
  });

  // 【補足】セッションが attach された後に遅れて届いた standalone オプションで、attach 済みセッションの状態を上書きしないことを確認する。
  it('does not publish late standalone options over an attached session', async () => {
    const options = createDeferred<{
      v: 1;
      initialized: true;
      providers: Array<Record<string, unknown>>;
    }>();
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1', 'standalone_session_options_v1'],
    });
    sdkMocks.getStandaloneSessionOptions.mockReturnValue(options.promise);
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-fresh',
        workspaceCwd: '/private/standalone-fresh',
        session: {
          sessionId: 'standalone-fresh',
          workspaceCwd: '/private/standalone-fresh',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-fresh',
          workingDirectory: { state: 'ready' },
        },
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
    });
    await vi.waitFor(() =>
      expect(sdkMocks.getStandaloneSessionOptions).toHaveBeenCalledOnce(),
    );

    await act(async () => {
      await actions?.createSession();
    });
    await vi.waitFor(() =>
      expect(connection?.sessionId).toBe('standalone-fresh'),
    );

    await act(async () => {
      options.resolve({
        v: 1,
        initialized: true,
        providers: [
          {
            kind: 'model_provider',
            status: 'ok',
            authType: 'USE_OPENAI',
            models: [
              {
                modelId: 'qwen-options-late(USE_OPENAI)',
                name: 'Late Options Model',
                baseModelId: 'qwen-options-late',
                isCurrent: true,
                isRuntime: false,
                contextLimit: 65_536,
              },
            ],
          },
        ],
      });
      await flushPromises();
    });

    expect(connection?.sessionId).toBe('standalone-fresh');
    expect(
      connection?.models?.some((m) => m.id === 'qwen-options-late(USE_OPENAI)'),
    ).not.toBe(true);
  });

  // 【補足】内容が同じ（参照だけ違う）インラインのセッションコンテキストを渡し直しても再接続しないことを確認する。
  it('does not reconnect for an equivalent inline session context', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });

    function Harness() {
      useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => {
      await flushPromises();
    });
    expect(sdkMocks.capabilities).toHaveBeenCalledOnce();

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionContext={{ kind: 'standalone' }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });

    expect(sdkMocks.capabilities).toHaveBeenCalledOnce();
  });

  // 【補足】baseUrl だけを渡したプロバイダーで、接続済みの id が prop として返ってきても（同じ値なので）セッションを維持することを確認する。
  it('keeps a baseUrl-only session when its connected id is echoed as a prop', async () => {
    const keepConnected = createDeferred<void>();
    const createdSession = createMockSession({
      sessionId: 'session-echo',
      events: createPendingEvents(keepConnected),
    });
    sdkMocks.sessions.push(createdSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    await act(async () => requireActions(actions).newSession());
    await act(async () => {
      await vi.waitFor(() =>
        expect(connection).toMatchObject({
          status: 'connected',
          sessionId: 'session-echo',
        }),
      );
    });

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionId={connection?.sessionId}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => flushPromises());

    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).toHaveBeenCalledOnce();
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-echo',
    });
    expect(createdSession.detach).not.toHaveBeenCalled();
    keepConnected.resolve();
  });

  // 【補足】baseUrl が変わったとき、controlled の standalone セッションを 1 回だけ再ロードすることを確認する。
  it('reloads a controlled standalone session once after a baseUrl change', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-controlled',
        workspaceCwd: '/private/standalone-controlled',
        session: {
          sessionId: 'standalone-controlled',
          workspaceCwd: '/private/standalone-controlled',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          workingDirectory: { state: 'ready' },
        },
      }),
      createMockSession({
        sessionId: 'standalone-controlled',
        workspaceCwd: '/private/standalone-controlled',
        session: {
          sessionId: 'standalone-controlled',
          workspaceCwd: '/private/standalone-controlled',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          workingDirectory: { state: 'ready' },
        },
      }),
    );

    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'standalone-controlled',
      sessionContext: { kind: 'standalone' },
    });
    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).toHaveBeenCalledTimes(1);

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4171"
          autoConnect
          sessionId="standalone-controlled"
          sessionContext={{ kind: 'standalone' }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => flushPromises());

    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).toHaveBeenCalledTimes(2);
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'standalone-controlled',
      sessionContext: { kind: 'standalone' },
    });
    expect(sdkMocks.daemonClientOptions).toContainEqual({
      baseUrl: 'http://127.0.0.1:4171',
      token: undefined,
    });
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).not.toHaveBeenCalled();
  });

  // 【補足】デーモンが正規化した（canonical な）cwd を返した場合でも、ワークスペースのロードを完了扱いにすることを確認する
  // （例: シンボリックリンク解決後のパスが返るケース）。
  it('settles a workspace load when the daemon reports a canonical cwd', async () => {
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'workspace-canonical',
        workspaceCwd: '/private/tmp',
        events: createIdleEvents(),
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    let loadPromise!: Promise<void>;
    await act(async () => {
      loadPromise = requireActions(actions).loadSession('workspace-canonical', {
        workspaceCwd: '/tmp',
      });
      await flushPromises();
    });
    await expect(loadPromise).resolves.toBeUndefined();

    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'workspace-canonical',
      sessionContext: { kind: 'workspace', cwd: '/private/tmp' },
      workspaceCwd: '/private/tmp',
    });
  });

  // 【補足】ワークスペースセッションの restore 時に、ホスト（例: VS Code 拡張）の source type を転送することを確認する。
  it('forwards the host source type on workspace session restore', async () => {
    // The VS Code companion claims its pre-attribution sessions back through
    // this: the daemon fills in missing source metadata from the restore
    // request instead of leaving the session invisible to the host's catalog.
    // 日本語
    // VS Code コンパニオン（拡張機能）は、送信元情報（attribution）を付ける前に作ったセッションを
    // この経路で取り戻す。デーモンは欠けている source メタデータを restore リクエストから補完し、
    // セッションがホスト側のカタログから見えなくなるのを防ぐ。
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'legacy-unattributed',
        workspaceCwd: '/mock-workspace',
        events: createIdleEvents(),
      }),
    );
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionSourceType: 'vscode',
    });
    let loadPromise!: Promise<void>;
    await act(async () => {
      loadPromise = requireActions(actions).loadSession('legacy-unattributed');
      await flushPromises();
    });
    await expect(loadPromise).resolves.toBeUndefined();

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenLastCalledWith(
      expect.anything(),
      'legacy-unattributed',
      {
        workspaceCwd: '/mock-workspace',
        timeoutMs: 70_000,
        sourceType: 'vscode',
      },
      expect.any(String),
    );
  });

  // 【補足】standalone セッションの restore では、restore 時の送信元情報（attribution）を送らないことを確認する。
  it('omits restore-time attribution for standalone sessions', async () => {
    // BridgeStandaloneRestoreSessionRequest deliberately omits sourceType; the
    // host's restore-time attribution must not leak into that path.
    // 日本語
    // BridgeStandaloneRestoreSessionRequest は意図的に sourceType を持たない。
    // ホスト側の restore 時の送信元情報がこの経路へ漏れてはならない。
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-target',
        workspaceCwd: '/private/standalone-target',
        session: {
          sessionId: 'standalone-target',
          workspaceCwd: '/private/standalone-target',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-target',
          workingDirectory: { state: 'ready' },
        },
        events: createIdleEvents(),
      }),
    );
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
      sessionSourceType: 'vscode',
    });
    let loadPromise!: Promise<void>;
    await act(async () => {
      loadPromise = requireActions(actions).loadSession('standalone-target', {
        sessionContext: { kind: 'standalone' },
      });
      await flushPromises();
    });
    await expect(loadPromise).resolves.toBeUndefined();

    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).toHaveBeenLastCalledWith(
      expect.anything(),
      'standalone-target',
      expect.not.objectContaining({ sourceType: expect.anything() }),
      expect.any(String),
    );
  });

  // 【補足】baseUrl だけのプロバイダーが、失敗した controlled の対象セッションを引き継がないことを確認する。
  it('does not inherit a failed controlled target in a baseUrl-only provider', async () => {
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new Error('load failed'),
    );
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    let failedLoad!: Promise<void>;
    await act(async () => {
      failedLoad = requireActions(actions).loadSession('failed-target', {
        workspaceCwd: '/failed-target',
      });
      void failedLoad.catch(() => undefined);
      await flushPromises();
    });
    await expect(failedLoad).rejects.toThrow('load failed');

    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'primary-target',
        workspaceCwd: '/mock-workspace',
        events: createIdleEvents(),
      }),
    );
    let primaryLoad!: Promise<void>;
    await act(async () => {
      primaryLoad = requireActions(actions).loadSession('primary-target');
      await flushPromises();
    });
    await expect(primaryLoad).resolves.toBeUndefined();

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenLastCalledWith(
      expect.anything(),
      'primary-target',
      { workspaceCwd: '/mock-workspace', timeoutMs: 70_000 },
      expect.any(String),
    );
  });

  // 【補足】新しい standalone セッションは汎用ルート（createOrAttachSession）ではなく createStandalone で作ることを確認する。
  it('creates a fresh standalone session without the generic route', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-fresh',
        workspaceCwd: '/private/standalone-fresh',
        session: {
          sessionId: 'standalone-fresh',
          workspaceCwd: '/private/standalone-fresh',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-fresh',
          workingDirectory: { state: 'ready' },
        },
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => {
      await actions?.createSession({
        modelServiceId: 'qwen3.8-max(USE_OPENAI)',
      });
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledOnce();
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledWith(expect.anything(), {
      modelServiceId: 'qwen3.8-max(USE_OPENAI)',
    });
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      sessionId: 'standalone-fresh',
      sessionContext: { kind: 'standalone' },
      workspaceCwd: undefined,
      standaloneSession: {
        projectlessOutputDirectory: '/output/standalone-fresh',
        workingDirectory: { state: 'ready' },
      },
    });
  });

  // 【補足】standalone 作成時、保存済みの作成リクエストより、呼び出しごとに渡した modelServiceId（使用するモデルサービス）を優先することを確認する。
  it('prefers the per-call modelServiceId over the stored create request', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-fresh',
        workspaceCwd: '/private/standalone-fresh',
        session: {
          sessionId: 'standalone-fresh',
          workspaceCwd: '/private/standalone-fresh',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-fresh',
          workingDirectory: { state: 'ready' },
        },
      }),
    );
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
      createSessionRequest: { modelServiceId: 'stored-model' },
    });
    await act(async () => {
      await actions?.createSession({ modelServiceId: 'per-call-model' });
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledOnce();
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledWith(expect.anything(), {
      modelServiceId: 'per-call-model',
    });
  });

  // 【補足】attach 済みの standalone セッションを置き換える（新規作成する）際にも modelServiceId を転送することを確認する。
  it('forwards modelServiceId when replacing an attached standalone session', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-a',
        workspaceCwd: '/private/standalone-a',
        session: {
          sessionId: 'standalone-a',
          workspaceCwd: '/private/standalone-a',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-a',
          workingDirectory: { state: 'ready' },
        },
      }),
      createMockSession({
        sessionId: 'standalone-b',
        workspaceCwd: '/private/standalone-b',
        session: {
          sessionId: 'standalone-b',
          workspaceCwd: '/private/standalone-b',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-b',
          workingDirectory: { state: 'ready' },
        },
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'standalone-a',
      sessionContext: { kind: 'standalone' },
    });
    await vi.waitFor(() => expect(connection?.sessionId).toBe('standalone-a'));
    sdkMocks.MockDaemonSessionClient.createStandalone.mockClear();

    await act(async () => {
      await actions?.createSession({
        sessionContext: { kind: 'standalone' },
        modelServiceId: 'qwen-next(USE_OPENAI)',
      });
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledOnce();
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledWith(expect.anything(), {
      modelServiceId: 'qwen-next(USE_OPENAI)',
    });
  });

  // 【補足】standalone の直接作成で「作成されたかどうか不明」（DaemonStandaloneCreationOutcomeUnknownError）になった場合、
  // 重複作成を避けるため自動再試行せず、復旧手段を UI に表示することを確認する。
  it('surfaces direct standalone create recovery without retrying', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    const sessionId = '019cf000-0000-7000-8000-000000000003';
    const originalError = new DaemonHttpError(
      503,
      { code: 'standalone_session_creating' },
      'outcome unknown',
    );
    sdkMocks.MockDaemonSessionClient.createStandalone.mockRejectedValueOnce(
      new DaemonStandaloneCreationOutcomeUnknownError(
        sessionId,
        { state: 'creating', sessionId },
        originalError,
      ),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => flushPromises());
    await act(async () => {
      await requireActions(actions).newSession();
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('error'));
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledOnce();
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'error',
      sessionId,
      sessionContext: { kind: 'standalone' },
      workspaceCwd: undefined,
      standaloneSession: {
        creationRecovery: { state: 'creating', sessionId },
        errorCode: 'standalone_session_creating',
      },
    });

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionContext={{ kind: 'standalone' }}
          createSessionRequest={{ modelServiceId: 'next-model' }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => flushPromises());

    expect(connection).toMatchObject({
      status: 'error',
      sessionId,
      sessionContext: { kind: 'standalone' },
      standaloneSession: {
        creationRecovery: { state: 'creating', sessionId },
      },
    });
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledOnce();

    const recoveredSession = createMockSession({
      sessionId,
      workspaceCwd: '/private/recovered-standalone',
      session: {
        sessionId,
        workspaceCwd: '/private/recovered-standalone',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        projectlessOutputDirectory: '/output/recovered-standalone',
        workingDirectory: { state: 'ready' },
      },
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(recoveredSession);
    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionId={sessionId}
          sessionContext={{ kind: 'standalone' }}
          createSessionRequest={{ modelServiceId: 'next-model' }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await wait(50);
      await flushPromises();
    });
    expect(connection?.status).toBe('connected');

    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).toHaveBeenCalledOnce();
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId,
      sessionContext: { kind: 'standalone' },
      standaloneSession: {
        projectlessOutputDirectory: '/output/recovered-standalone',
      },
    });
  });

  // 【補足】アクションで作成した standalone の復旧情報が、baseUrl だけの依存値の変化（再レンダー）で消えないことを確認する。
  it('preserves action-created standalone recovery across baseUrl-only dependency churn', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    const sessionId = '019cf000-0000-7000-8000-000000000004';
    const originalError = new DaemonHttpError(
      503,
      { code: 'standalone_session_creating' },
      'outcome unknown',
    );
    sdkMocks.MockDaemonSessionClient.createStandalone.mockRejectedValueOnce(
      new DaemonStandaloneCreationOutcomeUnknownError(
        sessionId,
        { state: 'creating', sessionId },
        originalError,
      ),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });
    await act(async () => {
      await expect(
        requireActions(actions).createSession({
          sessionContext: { kind: 'standalone' },
        }),
      ).rejects.toBeInstanceOf(DaemonStandaloneCreationOutcomeUnknownError);
    });

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          createSessionRequest={{ modelServiceId: 'next-model' }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => flushPromises());

    expect(connection).toMatchObject({
      status: 'error',
      sessionId,
      sessionContext: { kind: 'standalone' },
      standaloneSession: {
        creationRecovery: { state: 'creating', sessionId },
      },
    });
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledOnce();
  });

  // 【補足】通常の新規作成失敗の後は、古い standalone の識別情報をクリアすることを確認する。
  it('clears stale standalone identity after a plain fresh-create failure', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    const activeSession = createMockSession({
      sessionId: 'standalone-active',
      workspaceCwd: '/private/standalone-active',
      session: {
        sessionId: 'standalone-active',
        workspaceCwd: '/private/standalone-active',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        projectlessOutputDirectory: '/output/standalone-active',
        workingDirectory: { state: 'ready' },
      },
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(activeSession);
    sdkMocks.MockDaemonSessionClient.createStandalone.mockRejectedValueOnce(
      new Error('create failed'),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'standalone-active',
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });
    await act(async () => requireActions(actions).newSession());
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('error'));
    });

    expect(connection).toMatchObject({
      status: 'error',
      sessionContext: { kind: 'standalone' },
      error: 'create failed',
    });
    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.displayName).toBeUndefined();
    expect(connection?.standaloneSession?.creationRecovery).toBeUndefined();

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionId="standalone-active"
          sessionContext={{ kind: 'standalone' }}
          createSessionRequest={{ modelServiceId: 'next-model' }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => flushPromises());

    expect(connection).toMatchObject({
      status: 'error',
      sessionContext: { kind: 'standalone' },
      error: 'create failed',
      standaloneSession: { errorCode: undefined },
    });
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledOnce();
  });

  // 【補足】standalone 作成の capability がデーモンにない場合、別経路にフォールバックせずエラーを表に出すことを確認する。
  it('surfaces a standalone create capability failure without fallback', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    sdkMocks.MockDaemonSessionClient.createStandalone.mockRejectedValueOnce(
      new DaemonCapabilityMissingError(
        'standalone_sessions_v1',
        'standalone sessions are unavailable',
      ),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => requireActions(actions).newSession());
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('error'));
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledOnce();
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'error',
      sessionContext: { kind: 'standalone' },
      standaloneSession: { errorCode: 'standalone_sessions_v1' },
    });
    expect(connection?.workspaceCwd).toBeUndefined();
  });

  // 【補足】capability がない場合、standalone のロードを 1 回だけ失敗させる（再試行ループしない）ことを確認する。
  it('fails a standalone load once when its capability is unavailable', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    sdkMocks.MockDaemonSessionClient.loadStandalone.mockRejectedValueOnce(
      new DaemonCapabilityMissingError(
        'standalone_sessions_v1',
        'standalone sessions are unavailable',
      ),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: true,
      sessionId: 'standalone-missing-capability',
      sessionContext: { kind: 'standalone' },
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('error'));
    });
    await act(async () => {
      await wait(20);
      await flushPromises();
    });

    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).toHaveBeenCalledOnce();
    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'error',
      sessionContext: { kind: 'standalone' },
      standaloneSession: { errorCode: 'standalone_sessions_v1' },
    });
    expect(connection?.workspaceCwd).toBeUndefined();
  });

  // 【補足】ライブの reasoning（推論設定）コンテキストが権威を持つまで、ワークスペース由来のモデルプレビューを別扱いにしておくことを確認する。
  it('keeps model preview separate until live reasoning context is authoritative', async () => {
    sdkMocks.workspaceProviders.mockResolvedValueOnce(
      workspaceProvidersWithReasoningPreview(),
    );
    const session = createMockSession({
      sessionId: 'lazy-session',
      context: vi.fn(async () => ({
        v: 1 as const,
        sessionId: 'lazy-session',
        workspaceCwd: '/mock-workspace',
        state: { configOptions: reasoningConfigOptions('medium') },
      })),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });

    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.context).toBeUndefined();
    expect(connection?.reasoning).toBeUndefined();
    expect(connection?.models?.[0]?.reasoningPreview).toEqual({
      enabled: true,
      effort: 'xhigh',
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
    });

    const providerActions = requireActions(actions);
    await act(async () => {
      await providerActions.createSession();
    });
    expect(connection?.sessionId).toBe('lazy-session');
    expect(connection?.context).toBeUndefined();
    expect(connection?.reasoning).toBeUndefined();

    let attach: Promise<void> | undefined;
    act(() => {
      attach = providerActions.attachSession();
    });
    await act(async () => {
      await flushPromises();
    });
    await attach;

    expect(connection?.context?.sessionId).toBe('lazy-session');
    expect(connection?.reasoning).toEqual({
      enabled: true,
      effort: 'medium',
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
    });
  });

  // 【補足】最初のプロンプト用の attach が controlled な切り替えで置き換えられた後、元のセッションへ戻したら再 attach（新規ロード）することを確認する。
  it('reattaches a first-prompt session after its attach is superseded by a controlled switch', async () => {
    const createdSession = createMockSession({ sessionId: 'session-created' });
    const existingSession = createMockSession({
      sessionId: 'session-existing',
    });
    const restoredSession = createMockSession({
      sessionId: 'session-created',
      replaySnapshot: createTextReplaySnapshot('restored after supersede'),
    });
    sdkMocks.sessions.push(createdSession, existingSession, restoredSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });

    const providerActions = requireActions(actions);
    await act(async () => {
      await providerActions.createSession();
    });
    expect(connection?.sessionId).toBe('session-created');

    await act(async () => {
      const attach = providerActions.attachSession();
      // A controlled switch to another session arrives while the first-prompt
      // attach is still pending — before the attach's own bootstrap epoch has
      // resolved it. The latest-wins load must supersede the attach with a
      // benign abort. This mirrors the controlled effect firing loadSession
      // in the window between the attach starting and its state commit.
      // 日本語
      // 最初のプロンプトのための attach がまだ保留中（attach 自身の bootstrap epoch で確定する前）に、
      // 制御された（controlled）別セッションへの切り替えが届く。「最後の要求が勝つ」ロードは、
      // attach を無害な中断（abort）として置き換えなければならない。これは attach 開始から
      // 状態のコミットまでの間に、controlled effect が loadSession を発火させる状況を再現している。
      void providerActions.loadSession('session-existing').catch(() => {
        // Assertion failures below surface any real load error.
        // 以下の assertion が失敗すれば、実際のロードエラーが表に出る。
      });
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionId="session-existing"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
      await expect(attach).rejects.toThrow(
        'Session load superseded by a newer request',
      );
      await flushPromises();
    });

    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });
    expect(connection).toMatchObject({
      sessionId: 'session-existing',
      error: undefined,
    });
    expect(sdkMocks.closeSession).not.toHaveBeenCalledWith(
      expect.anything(),
      'session-created',
    );

    // Returning the controlled sessionId to the superseded session must run a
    // fresh load instead of reusing the aborted first-prompt attach.
    // 日本語
    // controlled sessionId を置き換えられた側のセッションへ戻すときは、中断された最初のプロンプト用
    // attach を使い回さず、新しくロードし直さなければならない。
    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionId="session-created"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });
    expect(connection).toMatchObject({
      sessionId: 'session-created',
      error: undefined,
      loadingTranscript: undefined,
    });
    expect(
      sdkMocks.MockDaemonSessionClient.load.mock.calls.some(
        (call) => call[1] === 'session-created',
      ),
    ).toBe(true);
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'restored after supersede' },
    ]);
  });

  // 【補足】ライブのコンテキストに reasoning capability がない場合、モデルプレビューを復元しないことを確認する。
  it('does not restore model preview when live context lacks reasoning capability', async () => {
    sdkMocks.workspaceProviders.mockResolvedValueOnce(
      workspaceProvidersWithReasoningPreview(),
    );
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'lazy-session',
        context: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'lazy-session',
          workspaceCwd: '/mock-workspace',
          state: { configOptions: [] },
        })),
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    const providerActions = requireActions(actions);
    await act(async () => {
      await providerActions.createSession();
    });
    let attach: Promise<void> | undefined;
    act(() => {
      attach = providerActions.attachSession();
    });
    await act(async () => {
      await flushPromises();
    });
    await attach;

    expect(connection?.context?.sessionId).toBe('lazy-session');
    expect(connection?.reasoning).toBeUndefined();
    expect(connection?.models?.[0]?.reasoningPreview?.effort).toBe('xhigh');
  });

  // 【補足】ライブのコンテキストのモデルをクリアした後、ワークスペースの reasoning プレビューを復元することを確認する。
  it('restores workspace reasoning preview after clearing live context models', async () => {
    sdkMocks.workspaceProviders.mockResolvedValue(
      workspaceProvidersWithReasoningPreview(),
    );
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'lazy-session',
        context: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'lazy-session',
          workspaceCwd: '/mock-workspace',
          state: {
            configOptions: reasoningConfigOptions('medium'),
            models: {
              currentModelId: 'qwen3.8-max',
              availableModels: [
                {
                  modelId: 'qwen3.8-max',
                  baseModelId: 'qwen3.8-max',
                  name: 'Qwen 3.8 Max',
                  contextLimit: 131_072,
                },
              ],
            },
          },
        })),
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'lazy-session',
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.context?.sessionId).toBe('lazy-session');
    expect(connection?.models?.[0]?.reasoningPreview).toBeUndefined();

    await act(async () => {
      await actions?.clearSession();
    });

    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.context).toBeUndefined();
    expect(connection?.models?.[0]?.reasoningPreview).toEqual({
      enabled: true,
      effort: 'xhigh',
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
    });
  });

  // 【補足】アクティブなセッションのワークスペースから git ブランチ名を取得して接続状態に入れることを確認する。
  it('populates git branch from the active session workspace', async () => {
    sdkMocks.sessions.push(createMockSession());
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-1',
      workspaceCwd: '/mock-workspace',
      gitBranch: 'main',
    });
    expect(sdkMocks.workspaceByCwd).toHaveBeenCalledWith('/mock-workspace');
  });

  // 【補足】遅延接続中（最初のプロンプト前、セッション未作成）でも、skill のスラッシュコマンドを取得して補完に使えることを確認する。
  it('populates skill slash commands during deferred connect (before first prompt)', async () => {
    sdkMocks.workspaceProviders.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      providers: [],
    });
    sdkMocks.workspaceSkills.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      skills: [
        {
          kind: 'skill',
          status: 'ok',
          name: 'review',
          description: 'Review a GitHub pull request',
          level: 'bundled',
          modelInvocable: true,
        },
      ],
    });
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
    expect(connection?.status).toBe('connected');
    expect(connection).not.toHaveProperty('sessionId');
    expect(connection?.skills).toEqual(['review']);
    expect(connection?.commands).toEqual([
      expect.objectContaining({
        name: 'review',
        description: 'Review a GitHub pull request',
      }),
    ]);
  });

  // 【補足】ACP（Agent Client Protocol、エージェント子プロセスとの通信チャネル）が動いていない場合、
  // 事前起動（preheat）してから遅延状態の skills を再取得することを確認する。
  it('preheats ACP and refreshes deferred skills when ACP is not running', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['workspace_acp_preheat', 'workspace_acp_status'],
    });
    sdkMocks.workspaceAcpStatus.mockResolvedValue({ channelLive: false });
    sdkMocks.workspaceSkills
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        skills: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'review',
            description: 'Review code',
            level: 'bundled',
            modelInvocable: true,
          },
        ],
      })
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        skills: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'review',
            description: 'Review code',
            level: 'bundled',
            modelInvocable: true,
          },
          {
            kind: 'skill',
            status: 'ok',
            name: 'pdf',
            description: 'Work with PDFs',
            level: 'extension',
            modelInvocable: true,
          },
        ],
      });
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    await act(async () => {
      await flushPromises();
      await flushPromises();
    });

    expect(sdkMocks.workspaceAcpPreheat).toHaveBeenCalledWith(5000);
    expect(sdkMocks.workspaceSkills).toHaveBeenCalledTimes(2);
    expect(connection?.skills).toEqual(['review', 'pdf']);
  });

  // 【補足】prefetch（事前取得）が無効なら、Skills runtime API の有無にかかわらず skill の準備処理を一切しないことを確認する。
  it.each([false, true])(
    'skips all Skill preparation when prefetch is disabled (runtime API: %s)',
    async (splitRuntime) => {
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: [
          'workspace_acp_preheat',
          'workspace_acp_status',
          ...(splitRuntime ? ['workspace_skills_config_runtime'] : []),
        ],
      });
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        connection = useDaemonConnection();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        prefetchSkills: false,
      });
      expect(connection?.status).toBe('connected');
      expect(sdkMocks.workspaceSkills).not.toHaveBeenCalled();
      expect(sdkMocks.workspaceConfigSkills).not.toHaveBeenCalled();
      expect(sdkMocks.workspaceRuntimeSkills).not.toHaveBeenCalled();
      expect(sdkMocks.ensureRuntime).not.toHaveBeenCalled();
      expect(sdkMocks.workspaceAcpStatus).not.toHaveBeenCalled();
      expect(sdkMocks.workspaceAcpPreheat).not.toHaveBeenCalled();
    },
  );

  // 【補足】デーモンが Skills runtime API を宣言していれば、新しいタスクではそれを使って skills を取得することを確認する。
  it('uses the Skills runtime API for a new task when advertised', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: [
        'workspace_skills_config_runtime',
        'workspace_acp_preheat',
        'workspace_acp_status',
      ],
    });
    sdkMocks.workspaceConfigSkills.mockResolvedValue({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      skills: [
        {
          kind: 'skill',
          status: 'ok',
          name: 'review',
          description: 'Review code',
          level: 'bundled',
          modelInvocable: true,
        },
      ],
    });
    sdkMocks.workspaceRuntimeSkills.mockResolvedValue({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      runtimeEpoch: 1,
      skills: [
        {
          kind: 'skill',
          status: 'ok',
          name: 'review',
          description: 'Review code',
          level: 'bundled',
          modelInvocable: true,
        },
        {
          kind: 'skill',
          status: 'ok',
          name: 'pdf',
          description: 'Work with PDFs',
          level: 'extension',
          modelInvocable: true,
        },
      ],
    });
    sdkMocks.ensureRuntime.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/mock-workspace',
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: 1,
      capabilities: {
        skills: { state: 'starting', revision: 0, runtimeEpoch: 1 },
      },
    });
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    await act(async () => {
      await flushPromises();
      await flushPromises();
    });

    expect(sdkMocks.workspaceConfigSkills).toHaveBeenCalledOnce();
    expect(sdkMocks.ensureRuntime).toHaveBeenCalledOnce();
    expect(sdkMocks.runtimeStatus).toHaveBeenCalledOnce();
    expect(sdkMocks.workspaceRuntimeSkills).toHaveBeenCalledOnce();
    expect(sdkMocks.workspaceSkills).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceAcpStatus).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceAcpPreheat).not.toHaveBeenCalled();
    expect(connection?.skills).toEqual(['review', 'pdf']);
  });

  // 【補足】ACP の再取得で空のリストが返ったら、遅延状態の skills をクリアすることを確認する（空の成功応答は権威ある結果）。
  it('clears deferred skills when ACP refresh returns an empty list', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['workspace_acp_preheat', 'workspace_acp_status'],
    });
    sdkMocks.workspaceAcpStatus.mockResolvedValue({ channelLive: false });
    sdkMocks.workspaceSkills
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        skills: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'review',
            description: 'Review code',
            level: 'bundled',
            modelInvocable: true,
          },
        ],
      })
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        skills: [],
      });
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    await act(async () => {
      await flushPromises();
      await flushPromises();
    });

    expect(connection?.skills).toEqual([]);
    expect(connection?.commands).toEqual([]);
  });

  // 【補足】デーモンが対応 capability を持たない場合、ACP 関連のワークスペースルートを呼ばないことを確認する。
  it('skips ACP workspace routes when the daemon lacks their capabilities', async () => {
    function Harness() {
      useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });

    expect(sdkMocks.workspaceAcpStatus).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceAcpPreheat).not.toHaveBeenCalled();
  });

  // 【補足】セカンダリ（主ではない）ワークスペースでは、主ワークスペース用の ACP ルートを呼ばないことを確認する。
  it('skips primary ACP workspace routes for a secondary workspace', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['workspace_acp_preheat', 'workspace_acp_status'],
    });

    function Harness() {
      useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      workspaceCwd: '/secondary-workspace',
    });

    expect(sdkMocks.workspaceAcpStatus).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceAcpPreheat).not.toHaveBeenCalled();
  });

  // 【補足】preheat だけが宣言されている場合、status を問い合わせずに preheat することを確認する。
  it('preheats without probing status when only preheat is advertised', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['workspace_acp_preheat'],
    });

    function Harness() {
      useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(sdkMocks.workspaceAcpStatus).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceAcpPreheat).toHaveBeenCalledWith(5000);
  });

  // 【補足】ACP の status が live（動作中）なら preheat しないことを確認する。
  it('does not preheat when the advertised ACP status is live', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['workspace_acp_preheat', 'workspace_acp_status'],
    });

    function Harness() {
      useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });

    expect(sdkMocks.workspaceAcpStatus).toHaveBeenCalledOnce();
    expect(sdkMocks.workspaceAcpPreheat).not.toHaveBeenCalled();
  });

  // 【補足】ACP の status 取得が失敗しても、preheat は実行することを確認する。
  it('still preheats when the advertised ACP status request fails', async () => {
    const statusError = new Error('status unavailable');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['workspace_acp_preheat', 'workspace_acp_status'],
    });
    sdkMocks.workspaceAcpStatus.mockRejectedValue(statusError);

    function Harness() {
      useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(warn).toHaveBeenCalledWith(
      '[DaemonSessionProvider] workspaceAcpStatus failed in deferred connect:',
      statusError,
    );
    expect(sdkMocks.workspaceAcpPreheat).toHaveBeenCalledWith(5000);
  });

  // 【補足】preheat が失敗しても、遅延接続はそのまま使える状態であることを確認する。
  it('keeps the deferred connection usable when preheat fails', async () => {
    const preheatError = new Error('preheat unavailable');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['workspace_acp_preheat'],
    });
    sdkMocks.workspaceAcpPreheat.mockRejectedValue(preheatError);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'connected',
      workspaceCwd: '/mock-workspace',
    });
    expect(connection).not.toHaveProperty('sessionId');
    expect(warn).toHaveBeenCalledWith(
      '[DaemonSessionProvider] ACP preheat for workspace skills failed:',
      preheatError,
    );
  });

  // 【補足】遅延接続中にワークスペースのプロバイダー取得が失敗したら警告を出すことを確認する。
  it('warns when deferred workspace providers fail', async () => {
    const error = new Error('providers unavailable');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    sdkMocks.workspaceProviders.mockRejectedValueOnce(error);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });

    expect(connection).toMatchObject({
      status: 'connected',
      workspaceCwd: '/mock-workspace',
      models: [],
    });
    expect(warn).toHaveBeenCalledWith(
      '[DaemonSessionProvider] workspaceProviders failed in deferred connect:',
      error,
    );
  });

  // 【補足】遅延接続中にワークスペースの skills 取得が失敗したら警告を出すことを確認する。
  it('warns when deferred workspace skills fail', async () => {
    const error = new Error('skills unavailable');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    sdkMocks.workspaceSkills.mockRejectedValueOnce(error);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });

    // Skills failing must not block the deferred connect: providers still
    // resolve and the connection reports connected, without clearing any
    // previous skill commands.
    // 日本語
    // skills の取得失敗で遅延接続（deferred connect）が止まってはならない。プロバイダー一覧は解決され、
    // 接続は connected を報告し、以前の skill コマンドも消さない。
    expect(connection).toMatchObject({
      status: 'connected',
      workspaceCwd: '/mock-workspace',
    });
    expect(connection?.commands).toBeUndefined();
    expect(connection?.skills).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      '[DaemonSessionProvider] workspaceSkills failed in deferred connect:',
      error,
    );
  });

  // 【補足】遅延接続の処理中に並行して作られたセッションを、遅延接続の完了処理で上書き・破棄しないことを確認する。
  it('preserves a concurrently created session during deferred connect', async () => {
    const providers = createDeferred<unknown>();
    sdkMocks.workspaceProviders.mockReturnValueOnce(providers.promise);
    sdkMocks.sessions.push(createMockSession({ sessionId: 'created-session' }));
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    await act(async () => {
      await actions?.createSession();
    });
    expect(connection).toMatchObject({ sessionId: 'created-session' });

    providers.resolve({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      providers: [],
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'created-session',
      clientId: 'client-1',
    });
  });

  // 【補足】attach のメタデータ取得中に確定した reasoning 設定の書き込みが、反映されることを確認する（#16065 の回帰テスト）。
  it('applies a reasoning write confirmed while the attach metadata is in flight', async () => {
    // attachSession() resolves before the load's metadata settles, so a
    // first-prompt reasoning write runs inside that window. The config-sync
    // domain must already exist by then: recreating it once the metadata
    // landed invalidated the write's ownership token, dropping both the
    // daemon-confirmed value and its reconciliation, and the composer stayed
    // on the pre-write choice (#16065).
    // 日本語
    // attachSession() はロードのメタデータが確定する前に解決するので、最初のプロンプトでの
    // reasoning 設定の書き込みはその隙間で実行される。config-sync ドメインはその時点で既に
    // 存在していなければならない。メタデータ到着時にドメインを作り直すと書き込みの所有権トークンが
    // 無効になり、デーモンが確定した値とその照合（reconciliation）の両方が捨てられ、
    // 入力欄（composer）は書き込み前の選択のままになっていた（#16065）。
    const sessionId = 'lazy-reasoning-session';
    const lateMetadata = createDeferred<unknown>();
    sdkMocks.workspaceProviders.mockReturnValue(lateMetadata.promise);
    // A daemon that confirmed the write reports it on every later context
    // read. Every read issued from the write onwards is held open, so the
    // assertion below can only be satisfied by the write's own apply — a
    // reconciliation that merely republishes the value cannot rescue it.
    // 日本語
    // 書き込みを確定したデーモンは、その後のすべての context 読み取りでその値を報告する。
    // 書き込み以降に発行された読み取りはすべて保留させておくので、下の assertion を満たせるのは
    // 書き込み自身による反映だけである。値を再公開するだけの照合処理では救えない。
    let sessionReasoning = 'none';
    let holdContextReads = false;
    const contextAnswer = () => ({
      v: 1 as const,
      sessionId,
      workspaceCwd: '/mock-workspace',
      state: { configOptions: reasoningConfigOptions(sessionReasoning) },
    });
    const postWriteRead = createDeferred<ReturnType<typeof contextAnswer>>();
    const session = createMockSession({
      sessionId,
      context: vi.fn(() =>
        holdContextReads
          ? postWriteRead.promise
          : Promise.resolve(contextAnswer()),
      ),
    });
    session.setConfigOption = vi.fn(async () => {
      sessionReasoning = 'medium';
      return {
        configOptions: reasoningConfigOptions('medium'),
        persisted: true,
      };
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId,
    });
    expect(connection?.sessionId).toBe(sessionId);
    // Pin the window itself: the session is attached and usable while its
    // metadata read is still outstanding, which is exactly where a
    // first-prompt config write lands.
    // 日本語
    // この隙間そのものを固定する: セッションは attach 済みで利用可能だが、メタデータ読み取りは
    // まだ未完了。まさに最初のプロンプトの設定書き込みが着地するタイミングである。
    expect(sdkMocks.workspaceProviders).toHaveBeenCalled();
    const readsBeforeWrite = vi.mocked(session.context).mock.calls.length;
    expect(readsBeforeWrite).toBeGreaterThan(0);

    let writing!: Promise<void>;
    act(() => {
      holdContextReads = true;
      writing = requireActions(actions).setReasoningEffort('medium', {
        persist: true,
      });
    });
    await act(async () => {
      lateMetadata.resolve(workspaceProvidersWithReasoningPreview());
      await writing;
      await flushPromises();
    });

    // The reconciliation was scheduled but has not answered, so this value
    // came from the confirmed write itself.
    // 日本語
    // 照合（reconciliation）は予約されたがまだ応答していないので、この値は確定した書き込みそのものから来ている。
    expect(vi.mocked(session.context).mock.calls.length).toBeGreaterThan(
      readsBeforeWrite,
    );
    expect(connection?.reasoning).toMatchObject({
      enabled: true,
      effort: 'medium',
    });

    await act(async () => {
      postWriteRead.resolve(contextAnswer());
      await flushPromises();
    });
    expect(connection?.reasoning).toMatchObject({
      enabled: true,
      effort: 'medium',
    });
  });

  // 【補足】空の状態から接続した後、セッションを作成できることを確認する。
  it('can create a session after connecting from the empty state', async () => {
    sdkMocks.sessions.push(
      createMockSession({ sessionId: 'lazy-session' }),
      createMockSession({ sessionId: 'lazy-session' }),
    );
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();

    await act(async () => {
      await actions?.createSession();
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionScope: 'thread',
        workspaceCwd: '/mock-workspace',
      }),
      expect.any(String),
    );
  });

  // 【補足】明示した standalone コンテキストが、切り離し（detached）作成と attach を通して維持されることを確認する。
  it('keeps an explicit standalone context through detached create and attach', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    const standaloneSession = createMockSession({
      sessionId: 'standalone-created',
      workspaceCwd: '/private/standalone-created',
      session: {
        sessionId: 'standalone-created',
        workspaceCwd: '/private/standalone-created',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        projectlessOutputDirectory: '/output/standalone-created',
        workingDirectory: { state: 'ready' },
      },
    });
    sdkMocks.sessions.push(standaloneSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
      createSessionRequest: { approvalMode: 'yolo' },
    });
    sdkMocks.workspaceProviders.mockClear();
    sdkMocks.workspaceSkills.mockClear();
    sdkMocks.workspaceByCwd.mockClear();

    const providerActions = requireActions(actions);
    await act(async () => {
      await providerActions.createSession({
        sessionContext: { kind: 'standalone' },
      });
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).toHaveBeenCalledWith(expect.anything(), { approvalMode: 'yolo' });
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'standalone-created',
      sessionContext: { kind: 'standalone' },
      workspaceCwd: undefined,
      standaloneSession: {
        projectlessOutputDirectory: '/output/standalone-created',
        workingDirectory: { state: 'ready' },
      },
    });

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          createSessionRequest={{
            approvalMode: 'yolo',
            modelServiceId: 'next-model',
          }}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => flushPromises());

    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'standalone-created',
      sessionContext: { kind: 'standalone' },
      workspaceCwd: undefined,
      standaloneSession: {
        projectlessOutputDirectory: '/output/standalone-created',
      },
    });
    expect(sdkMocks.workspaceProviders).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceSkills).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceByCwd).not.toHaveBeenCalled();

    let attach: Promise<void> | undefined;
    act(() => {
      attach = providerActions.attachSession();
    });
    await act(async () => {
      await flushPromises();
    });
    await attach;

    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'standalone-created',
      sessionContext: { kind: 'standalone' },
      workspaceCwd: undefined,
    });
    expect(sdkMocks.workspaceProviders).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceSkills).not.toHaveBeenCalled();
    expect(sdkMocks.workspaceByCwd).not.toHaveBeenCalled();
    expect(standaloneSession.supportedCommands).toHaveBeenCalledOnce();
  });

  // 【補足】standalone の restore をクリアした後は、props で指定されたワークスペースに戻ることを確認する。
  it('returns to the workspace prop after clearing a standalone restore', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(undefined, { status: 204 })),
    );
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/workspace',
      features: ['standalone_sessions_v1'],
    });
    const initialWorkspace = createMockSession({
      sessionId: 'workspace-initial',
      workspaceCwd: '/workspace',
      events: createIdleEvents(),
    });
    const loadedStandalone = createMockSession({
      sessionId: 'standalone-loaded',
      workspaceCwd: '/private/standalone-loaded',
      session: {
        sessionId: 'standalone-loaded',
        workspaceCwd: '/private/standalone-loaded',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        projectlessOutputDirectory: '/output/standalone-loaded',
        workingDirectory: { state: 'ready' },
      },
      events: createIdleEvents(),
    });
    const createdWorkspace = createMockSession({
      sessionId: 'workspace-created',
      workspaceCwd: '/workspace',
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(initialWorkspace);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'workspace-initial',
      sessionContext: { kind: 'workspace', cwd: '/workspace' },
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
    });
    sdkMocks.sessions.push(loadedStandalone, createdWorkspace);
    let loadStandalone!: Promise<void>;
    act(() => {
      loadStandalone = requireActions(actions).loadSession(
        'standalone-loaded',
        {
          sessionContext: { kind: 'standalone' },
        },
      );
    });
    await act(async () => {
      await wait(5);
      await flushPromises();
    });
    await expect(loadStandalone).resolves.toBeUndefined();
    await act(async () => {
      await vi.waitFor(() =>
        expect(connection?.sessionContext).toEqual({ kind: 'standalone' }),
      );
    });
    let newWorkspaceSession!: Promise<void>;
    act(() => {
      newWorkspaceSession = requireActions(actions).newSession();
    });
    await act(async () => {
      await wait(5);
      await flushPromises();
    });
    await expect(newWorkspaceSession).resolves.toBeUndefined();
    await act(async () => {
      await vi.waitFor(() =>
        expect(connection).toMatchObject({
          status: 'connected',
          sessionId: 'workspace-created',
          sessionContext: { kind: 'workspace', cwd: '/workspace' },
        }),
      );
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).toHaveBeenCalledOnce();
    expect(
      sdkMocks.MockDaemonSessionClient.createStandalone,
    ).not.toHaveBeenCalled();
  });

  // 【補足】空の状態からセッションを作成した直後に、すぐプロンプトを送れることを確認する。
  it('can send immediately after creating a session from the empty state', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      workspaceCwd: '/mock-workspace',
      features: ['client_heartbeat'],
    });
    const createdSession = createMockSession({
      sessionId: 'lazy-session',
      supportedCommands: vi.fn(async () => ({
        v: 1 as const,
        sessionId: 'lazy-session',
        availableCommands: [
          {
            name: '/context',
            description: 'Show context',
            input: null,
          },
        ],
        availableSkills: ['review'],
      })),
      events: async function* createdSessionEvents() {
        yield {
          v: 1,
          id: 1,
          type: 'turn_complete',
          timestamp: '2025-01-01T00:00:00.000Z',
          sessionId: 'lazy-session',
          data: { promptId: 'prompt-1', stopReason: 'end_turn' },
        };
      },
    });
    sdkMocks.sessions.push(createdSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });
    const providerActions = requireActions(actions);

    let result: Promise<PromptResult> | undefined;
    await act(async () => {
      await providerActions.createSession();
    });
    let attach: Promise<void> | undefined;
    act(() => {
      attach = providerActions.attachSession();
    });
    await act(async () => {
      await flushPromises();
    });
    await attach;
    expect(connection?.commands?.map((command) => command.name)).toContain(
      '/context',
    );
    expect(connection?.skills).toContain('review');
    expect(connection?.capabilities).toMatchObject({
      features: ['client_heartbeat'],
    });
    expect(createdSession.detach).not.toHaveBeenCalled();

    await act(async () => {
      result = providerActions.sendPrompt('hello');
      await flushPromises();
    });

    expect(createdSession.submitPrompt).toHaveBeenCalledTimes(1);
    result?.catch(() => {});
  });

  // 【補足】DaemonWorkspaceProvider の中に入れ子にした場合、ワークスペースが取得済みの capabilities を再利用し、重複リクエストしないことを確認する。
  it('reuses the workspace capabilities request when nested in a workspace provider', async () => {
    sdkMocks.sessions.push(createMockSession());
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(
        <DaemonWorkspaceProvider baseUrl="http://127.0.0.1:4170">
          <DaemonSessionProvider suppressOwnUserEcho>
            <Harness />
          </DaemonSessionProvider>
        </DaemonWorkspaceProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.status).toBe('connected');
    expect(sdkMocks.capabilities).toHaveBeenCalledTimes(1);
  });

  // 【補足】ワークスペースの再取得（refresh）後、セッション接続状態の capabilities も更新されることを確認する。
  it('updates session connection capabilities after a workspace refresh', async () => {
    sdkMocks.sessions.push(createMockSession());
    let connection: DaemonConnectionState | undefined;
    let refreshCapabilities: (() => Promise<unknown>) | undefined;

    function Harness() {
      connection = useDaemonConnection();
      refreshCapabilities = useOptionalDaemonWorkspace()?.refreshCapabilities;
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <DaemonWorkspaceProvider baseUrl="http://127.0.0.1:4170">
          <DaemonSessionProvider suppressOwnUserEcho>
            <Harness />
          </DaemonSessionProvider>
        </DaemonWorkspaceProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.capabilities.mockResolvedValueOnce({
      workspaceCwd: '/mock-workspace',
      features: ['workspace_runtime_removal'],
    });

    await act(async () => {
      await refreshCapabilities?.();
    });

    expect(connection?.capabilities?.features).toContain(
      'workspace_runtime_removal',
    );
  });

  // 【補足】モデル一覧は、ワークスペースのプロバイダーの既定値よりセッションの context が返すモデルを優先することを確認する。
  it('uses session context models over workspace provider defaults', async () => {
    sdkMocks.workspaceProviders.mockResolvedValue({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      current: {
        authType: 'USE_OPENAI',
        modelId: 'workspace-default(USE_OPENAI)',
      },
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'USE_OPENAI',
          current: true,
          models: [
            {
              modelId: 'workspace-default(USE_OPENAI)',
              baseModelId: 'workspace-default',
              name: 'Workspace Default',
              contextLimit: 10_000,
              isCurrent: true,
              isRuntime: false,
            },
          ],
        },
      ],
    });
    sdkMocks.sessions.push(
      createMockSession({
        context: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'session-1',
          workspaceCwd: '/mock-workspace',
          state: {
            models: {
              currentModelId: 'session-current(USE_OPENAI)',
              availableModels: [
                {
                  modelId: 'session-current(USE_OPENAI)',
                  name: 'Session Current',
                  description: 'Session-scoped model',
                  _meta: { contextLimit: 20_000 },
                },
              ],
            },
          },
        })),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.currentModel).toBe('session-current(USE_OPENAI)');
    expect(connection?.contextWindow).toBe(20_000);
    expect(connection?.models).toEqual([
      expect.objectContaining({
        id: 'session-current(USE_OPENAI)',
        label: 'Session Current',
        contextWindow: 20_000,
      }),
    ]);
  });

  // 【補足】セッションの context のモデルにコンテキストウィンドウ（扱えるトークン数）がなければ、プロバイダー側の値で補うことを確認する。
  it('falls back to provider context window for session context models', async () => {
    sdkMocks.workspaceProviders.mockResolvedValue({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      current: {
        authType: 'USE_OPENAI',
        modelId: 'workspace-default(USE_OPENAI)',
      },
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'USE_OPENAI',
          current: true,
          models: [
            {
              modelId: 'workspace-default(USE_OPENAI)',
              baseModelId: 'workspace-default',
              name: 'Workspace Default',
              contextLimit: 10_000,
              isCurrent: true,
              isRuntime: false,
            },
            {
              modelId: 'session-current(USE_OPENAI)',
              baseModelId: 'session-current',
              name: 'Session Current',
              contextLimit: 20_000,
              isCurrent: false,
              isRuntime: false,
            },
          ],
        },
      ],
    });
    sdkMocks.sessions.push(
      createMockSession({
        context: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'session-1',
          workspaceCwd: '/mock-workspace',
          state: {
            models: {
              currentModelId: 'session-current(USE_OPENAI)',
              availableModels: [
                {
                  modelId: 'session-current(USE_OPENAI)',
                  name: 'Session Current',
                },
              ],
            },
          },
        })),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.currentModel).toBe('session-current(USE_OPENAI)');
    expect(connection?.contextWindow).toBe(20_000);
    expect(connection?.models).toEqual([
      expect.objectContaining({
        id: 'session-current(USE_OPENAI)',
        label: 'Session Current',
      }),
    ]);
    expect(connection?.models?.[0]?.contextWindow).toBeUndefined();
  });

  // 【補足】セッションの context が現在のモデルしか持たない場合、プロバイダーのモデル一覧にフォールバックすることを確認する。
  it('falls back to provider models when session context only has current model', async () => {
    sdkMocks.workspaceProviders.mockResolvedValue({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      current: {
        authType: 'USE_OPENAI',
        modelId: 'workspace-default(USE_OPENAI)',
      },
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'USE_OPENAI',
          current: true,
          models: [
            {
              modelId: 'workspace-default(USE_OPENAI)',
              baseModelId: 'workspace-default',
              name: 'Workspace Default',
              contextLimit: 10_000,
              isCurrent: true,
              isRuntime: false,
            },
            {
              modelId: 'session-current(USE_OPENAI)',
              baseModelId: 'session-current',
              name: 'Session Current',
              contextLimit: 20_000,
              isCurrent: false,
              isRuntime: false,
            },
          ],
        },
      ],
    });
    sdkMocks.sessions.push(
      createMockSession({
        context: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'session-1',
          workspaceCwd: '/mock-workspace',
          state: {
            models: {
              currentModelId: 'session-current(USE_OPENAI)',
            },
          },
        })),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.currentModel).toBe('session-current(USE_OPENAI)');
    expect(connection?.contextWindow).toBe(20_000);
    expect(connection?.models?.map((model) => model.id)).toEqual([
      'workspace-default(USE_OPENAI)',
      'session-current(USE_OPENAI)',
    ]);
  });

  // 【補足】セッションのモデルがプロバイダーのモデルと一致しない場合は、プロバイダーのコンテキストウィンドウを流用しないことを確認する。
  it('does not use provider context window for an unmatched session model', async () => {
    sdkMocks.workspaceProviders.mockResolvedValue({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      current: {
        authType: 'USE_OPENAI',
        modelId: 'workspace-default(USE_OPENAI)',
      },
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'USE_OPENAI',
          current: true,
          models: [
            {
              modelId: 'workspace-default(USE_OPENAI)',
              baseModelId: 'workspace-default',
              name: 'Workspace Default',
              contextLimit: 10_000,
              isCurrent: true,
              isRuntime: false,
            },
          ],
        },
      ],
    });
    sdkMocks.sessions.push(
      createMockSession({
        context: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'session-1',
          workspaceCwd: '/mock-workspace',
          state: {
            models: {
              currentModelId: 'runtime-only(USE_OPENAI)',
            },
          },
        })),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.currentModel).toBe('runtime-only(USE_OPENAI)');
    expect(connection?.contextWindow).toBeUndefined();
  });

  // 【補足】デーモンの Goal（長期目標機能）の設定・一時停止のステータスを、transcript のメタデータとして追加することを確認する。
  it('adds daemon goal set and paused status metadata to the transcript', async () => {
    const session = createMockSession({
      events: async function* goalStatusEvents() {
        yield {
          id: 11,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                goalState: {
                  v: 2,
                  activity: 'running',
                  goal: {
                    goalId: 'goal-sync',
                    revision: 1,
                    objective: 'ship goal sync',
                    status: 'active',
                    evidenceCursor: { recordId: 'goal-record' },
                    turnCount: 0,
                    activeTimeMs: 0,
                    createdAt: 1234,
                    updatedAt: 1234,
                  },
                },
                goalStatus: {
                  kind: 'set',
                  condition: 'ship goal sync',
                  setAt: 1234,
                },
              },
            },
          },
        };
        yield {
          id: 12,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                goalStatus: {
                  kind: 'paused',
                  condition: 'ship goal sync',
                  lastReason: 'waiting for review',
                },
              },
            },
          },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toEqual([
      expect.objectContaining({
        kind: 'status',
        text: '',
        source: 'goal',
        data: {
          kind: 'set',
          condition: 'ship goal sync',
          setAt: 1234,
        },
      }),
      expect.objectContaining({
        kind: 'status',
        text: '',
        source: 'goal',
        data: {
          kind: 'paused',
          condition: 'ship goal sync',
          lastReason: 'waiting for review',
        },
      }),
    ]);
    expect(connection?.goalState).toMatchObject({
      v: 2,
      activity: 'running',
      goal: {
        goalId: 'goal-sync',
        revision: 1,
        objective: 'ship goal sync',
      },
    });
  });

  // 【補足】正規の Goal 状態メタデータから「利用上限に達した（usage-limited）」の意味を復元することを確認する。
  it('restores usage-limited semantics from canonical goal state metadata', async () => {
    const session = createMockSession({
      events: async function* goalStatusEvents() {
        yield {
          id: 13,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                goalState: {
                  v: 2,
                  activity: 'idle',
                  goal: {
                    goalId: 'goal-limited',
                    revision: 2,
                    objective: 'finish the evaluation',
                    status: 'usage_limited',
                    limitKind: 'token_budget',
                    evidenceCursor: { recordId: 'goal-record' },
                    turnCount: 4,
                    activeTimeMs: 5000,
                    tokensUsed: 1000,
                    createdAt: 1234,
                    updatedAt: 2345,
                    lastReason: 'token budget reached',
                  },
                },
                goalStatus: {
                  kind: 'aborted',
                  condition: 'finish the evaluation',
                  iterations: 4,
                  durationMs: 5000,
                  lastReason: 'token budget reached',
                },
              },
            },
          },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toContainEqual(
      expect.objectContaining({
        kind: 'status',
        source: 'goal',
        data: {
          kind: 'usage_limited',
          condition: 'finish the evaluation',
          iterations: 4,
          durationMs: 5000,
          lastReason: 'token budget reached',
        },
      }),
    );
  });

  // 【補足】「blocked」の意味を復元しつつ、他の古い（legacy）種別は書き換えないことを確認する。
  it('restores blocked semantics without rewriting other legacy kinds', async () => {
    const session = createMockSession({
      events: async function* goalStatusEvents() {
        yield {
          id: 14,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                goalState: {
                  v: 2,
                  activity: 'idle',
                  goal: {
                    goalId: 'goal-blocked',
                    revision: 2,
                    objective: 'wait for approval',
                    status: 'blocked',
                    evidenceCursor: { recordId: 'goal-record' },
                    turnCount: 4,
                    activeTimeMs: 5000,
                    createdAt: 1234,
                    updatedAt: 2345,
                    lastReason: 'approval required',
                  },
                },
                goalStatus: {
                  kind: 'aborted',
                  condition: 'wait for approval',
                  lastReason: 'approval required',
                },
              },
            },
          },
        };
        yield {
          id: 15,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                goalStatus: {
                  kind: 'aborted',
                  condition: 'stop the legacy run',
                },
              },
            },
          },
        };
        yield {
          id: 16,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                goalState: {
                  v: 2,
                  activity: 'idle',
                  goal: {
                    goalId: 'goal-limited-edit',
                    revision: 3,
                    objective: 'revise the evaluation',
                    status: 'usage_limited',
                    limitKind: 'token_budget',
                    evidenceCursor: { recordId: 'goal-record' },
                    turnCount: 4,
                    activeTimeMs: 5000,
                    tokensUsed: 1000,
                    createdAt: 1234,
                    updatedAt: 3456,
                  },
                },
                goalStatus: {
                  kind: 'set',
                  condition: 'revise the evaluation',
                },
              },
            },
          },
        };
        yield {
          id: 17,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                goalState: {
                  v: 2,
                  activity: 'idle',
                  goal: {
                    goalId: 'goal-complete-edit',
                    revision: 4,
                    objective: 'finish the aborted run',
                    status: 'complete',
                    evidenceCursor: { recordId: 'goal-record' },
                    turnCount: 5,
                    activeTimeMs: 6000,
                    tokensUsed: 1200,
                    createdAt: 1234,
                    updatedAt: 4567,
                  },
                },
                goalStatus: {
                  kind: 'aborted',
                  condition: 'finish the aborted run',
                },
              },
            },
          },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toEqual([
      expect.objectContaining({
        kind: 'status',
        source: 'goal',
        data: {
          kind: 'blocked',
          condition: 'wait for approval',
          lastReason: 'approval required',
        },
      }),
      expect.objectContaining({
        kind: 'status',
        source: 'goal',
        data: {
          kind: 'aborted',
          condition: 'stop the legacy run',
        },
      }),
      expect.objectContaining({
        kind: 'status',
        source: 'goal',
        data: {
          kind: 'set',
          condition: 'revise the evaluation',
        },
      }),
      expect.objectContaining({
        kind: 'status',
        source: 'goal',
        data: {
          kind: 'aborted',
          condition: 'finish the aborted run',
        },
      }),
    ]);
  });

  // 【補足】SSE で届いた Goal 更新を、セッションロード時のスナップショット（より古い可能性がある）で上書きしないことを確認する。
  it('does not overwrite a streamed goal update with the session-load snapshot', async () => {
    const pendingGoal = createDeferred<GoalStateResponse>();
    const streamedGoal: GoalStateResponse['snapshot'] = {
      v: 2,
      activity: 'idle',
      goal: {
        goalId: 'goal-sync',
        revision: 2,
        objective: 'newer objective',
        status: 'paused',
        evidenceCursor: { recordId: 'goal-record' },
        turnCount: 1,
        activeTimeMs: 10,
        createdAt: 1234,
        updatedAt: 2345,
      },
    };
    sdkMocks.sessions.push(
      createMockSession({
        goal: vi.fn(() => pendingGoal.promise),
        controlGoal: vi.fn(async () => ({ snapshot: streamedGoal })),
      }),
    );
    let connection: DaemonConnectionState | undefined;
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      connection = useDaemonConnection();
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });
    await act(async () => {
      await actions?.controlGoal({
        action: 'pause',
        expectedGoalId: 'goal-sync',
        expectedRevision: 1,
      });
    });
    expect(connection?.goalState).toBe(streamedGoal);

    pendingGoal.resolve({
      snapshot: {
        ...streamedGoal,
        activity: 'running',
        goal: { ...streamedGoal.goal!, revision: 1, status: 'active' },
      },
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.goalState).toBe(streamedGoal);
  });

  // 【補足】セッションロード時の「クリア済み」Goal スナップショットを、古いアクティブな Goal より優先して適用することを確認する。
  it('applies a cleared session-load Goal snapshot over a stale active one', async () => {
    // The load-time `goal()` is issued before the state below is installed, so
    // a reference-equality guard would discard its authoritative cleared
    // snapshot — and install no tombstone, leaving the stale goal to come back.
    // 日本語
    // ロード時の `goal()` は下の状態がセットされる前に発行される。そのため参照の同一性で判定するガードだと、
    // 権威あるクリア済みスナップショットを捨ててしまい、tombstone（削除済みの印）も入らず、古い Goal が復活してしまう。
    const pendingGoal = createDeferred<GoalStateResponse>();
    const staleActive: GoalStateResponse['snapshot'] = {
      v: 2,
      activity: 'running',
      goal: {
        goalId: 'goal-stale',
        revision: 1,
        objective: 'stale objective',
        status: 'active',
        evidenceCursor: { recordId: 'goal-record' },
        turnCount: 1,
        activeTimeMs: 10,
        createdAt: 1234,
        updatedAt: 2345,
      },
    };
    sdkMocks.sessions.push(
      createMockSession({
        goal: vi.fn(() => pendingGoal.promise),
        controlGoal: vi.fn(async () => ({ snapshot: staleActive })),
      }),
    );
    let connection: DaemonConnectionState | undefined;
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      connection = useDaemonConnection();
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });
    await act(async () => {
      await actions?.controlGoal({
        action: 'pause',
        expectedGoalId: 'goal-stale',
        expectedRevision: 1,
      });
    });
    expect(connection?.goalState).toBe(staleActive);

    pendingGoal.resolve({
      snapshot: {
        v: 2,
        goal: null,
        activity: 'idle',
        clearedGoal: { goalId: 'goal-stale', revision: 3, updatedAt: 4567 },
      },
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.goalState?.goal).toBeNull();
  });

  // 【補足】ロード時の古い bare-null（tombstone なしの null）Goal 読み取りで、その間に作られた Goal を消さないことを確認する。
  it('does not let a stale bare-null session-load Goal read wipe a Goal created meanwhile', async () => {
    // Mirrors actions.test.ts's `getGoal` case for the OTHER `goal()` reader.
    // The load issues its read while the session is goal-less, so the response
    // carries no `clearedGoal` tombstone; a goal created inside the load window
    // (Web Shell allocates the session, then creates the goal on it) would
    // otherwise be accepted as the clear target — wiping it AND tombstoning its
    // identity, after which its own frames at the same revision are rejected as
    // superseded and the composer stops holding prompts for the Goal queue.
    // 日本語
    // actions.test.ts の `getGoal` ケースを、もう一方の `goal()` 読み取り経路について再現したもの。
    // ロードは Goal のないセッション状態で読み取りを発行するので、応答には `clearedGoal` tombstone が無い。
    // ロードの隙間に作られた Goal（Web Shell がセッションを確保し、その上に Goal を作る）を
    // クリア対象として受け入れてしまうと、その Goal を消した上に ID を tombstone 化してしまい、
    // 同じ revision の後続フレームが「置き換え済み」として拒否され、入力欄が Goal キューへの
    // プロンプト保留をやめてしまう。
    const pendingGoal = createDeferred<GoalStateResponse>();
    const created: GoalStateResponse['snapshot'] = {
      v: 2,
      activity: 'running',
      goal: {
        goalId: 'goal-new',
        revision: 1,
        objective: 'ship safely',
        status: 'active',
        evidenceCursor: { recordId: 'goal-record' },
        turnCount: 0,
        activeTimeMs: 0,
        createdAt: 1234,
        updatedAt: 2345,
      },
    };
    sdkMocks.sessions.push(
      createMockSession({ goal: vi.fn(() => pendingGoal.promise) }),
    );
    let connection: DaemonConnectionState | undefined;
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      connection = useDaemonConnection();
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    const sessionId = connection?.sessionId;
    expect(sessionId).toBeDefined();
    await act(async () => {
      actions?.applyGoalSnapshot(sessionId!, created);
      pendingGoal.resolve({
        snapshot: { v: 2, goal: null, activity: 'idle' },
      });
      await flushPromises();
    });

    expect(connection?.goalState).toBe(created);
  });

  // 【補足】Goal が既知の状態でセッションロード時の Goal 取得が失敗しても、既知の状態を保つことを確認する。
  it('keeps a known Goal state when the session-load Goal request fails', async () => {
    // Only the fresh-connection branch synthesizes an idle snapshot; once a
    // state is known, a transient `goal()` failure must not replace a live goal
    // with idle — that would drop the strip and the composer gating while the
    // daemon still considers the goal live.
    // 日本語
    // idle スナップショットを合成するのは新規接続の分岐だけである。状態が既知になった後は、
    // 一時的な `goal()` 失敗でライブな Goal を idle に置き換えてはならない。そうすると、
    // デーモン側ではまだ Goal が生きているのに、Goal 表示帯（strip）と入力欄の制御が消えてしまう。
    const pendingGoal = createDeferred<GoalStateResponse>();
    const knownGoal: GoalStateResponse['snapshot'] = {
      v: 2,
      activity: 'running',
      goal: {
        goalId: 'goal-known',
        revision: 2,
        objective: 'keep me',
        status: 'active',
        evidenceCursor: { recordId: 'goal-record' },
        turnCount: 1,
        activeTimeMs: 10,
        createdAt: 1234,
        updatedAt: 2345,
      },
    };
    sdkMocks.sessions.push(
      createMockSession({
        goal: vi.fn(() => pendingGoal.promise),
        controlGoal: vi.fn(async () => ({ snapshot: knownGoal })),
      }),
    );
    let connection: DaemonConnectionState | undefined;
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      connection = useDaemonConnection();
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });
    await act(async () => {
      await actions?.controlGoal({
        action: 'resume',
        expectedGoalId: 'goal-known',
        expectedRevision: 1,
      });
    });
    expect(connection?.goalState).toBe(knownGoal);

    pendingGoal.reject(new Error('goal route unavailable'));
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.goalState).toBe(knownGoal);
  });

  // 【補足】Goal の状態が未知のまま Goal 取得が失敗した場合は、未知状態を解放する（idle として扱う）ことを確認する。
  it('releases unknown Goal state when the session-load Goal request fails', async () => {
    sdkMocks.sessions.push(
      createMockSession({
        goal: vi.fn().mockRejectedValue(new Error('goal route unavailable')),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.goalState).toEqual({
      v: 2,
      goal: null,
      activity: 'idle',
    });
  });

  // 【補足】mid_turn_message_injected（ターン途中にユーザーメッセージを差し込んだ通知）フレームを、
  // 重複排除用サイドチャネルと transcript の両方へ振り分けることを確認する。
  it('routes mid_turn_message_injected frames to the sidechannel and transcript', async () => {
    // The frame seeds the dedupe sidechannel and also normalizes into a
    // transcript status block so consumers can show the inserted message.
    // 日本語
    // このフレームは重複排除用のサイドチャネルに登録されるとともに、transcript のステータスブロックにも
    // 正規化され、利用側が挿入されたメッセージを表示できるようにする。
    clearSidechannelMidTurnInjected();
    const session = createMockSession({
      events: async function* midTurnEvents() {
        yield {
          id: 21,
          v: 1,
          type: 'mid_turn_message_injected',
          originatorClientId: 'client-mt',
          data: { sessionId: 'mt-session', messages: ['also check the tests'] },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    // Seeded the dedupe sidechannel (with the envelope-level originatorClientId).
    // （エンベロープ階層の originatorClientId 付きで）重複排除用サイドチャネルに登録された。
    expect(getSidechannelMidTurnInjected()).toEqual([
      {
        sessionId: 'mt-session',
        messages: ['also check the tests'],
        originatorClientId: 'client-mt',
      },
    ]);
    expect(blocks).toMatchObject([
      {
        kind: 'status',
        text: 'also check the tests',
        source: 'mid_turn_message_injected',
        data: {
          sessionId: 'mt-session',
          messages: ['also check the tests'],
        },
      },
    ]);
    clearSidechannelMidTurnInjected();
  });

  // 【補足】セッション未接続でアクションを呼んだ場合、例外ではなくエラー通知（notice）として公開することを確認する。
  it('publishes action error notices when no session is connected', async () => {
    let actions: DaemonUiSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />);
    const providerActions = actions;
    if (!providerActions) throw new Error('actions were not initialized');

    await act(async () => {
      await expect(providerActions.sendPrompt('hi')).rejects.toThrow(
        'Daemon session is not connected',
      );
    });
    expect(blocks).toEqual([]);
    expect(notices).toMatchObject([
      {
        category: 'user_action',
        operation: 'send_prompt',
        message: 'Prompt failed: Daemon session is not connected',
      },
    ]);

    await act(async () => {
      await expect(providerActions.cancel()).rejects.toThrow(
        'Daemon session is not connected',
      );
    });
    expect(blocks).toEqual([]);
    expect(notices).toMatchObject([
      { operation: 'send_prompt' },
      {
        category: 'user_action',
        operation: 'cancel_prompt',
        message: 'Cancel failed: Daemon session is not connected',
      },
    ]);

    await act(async () => {
      await expect(providerActions.setModel('qwen-plus')).rejects.toThrow(
        'Daemon session is not connected',
      );
    });
    expect(blocks).toEqual([]);
    expect(notices).toMatchObject([
      { operation: 'send_prompt' },
      { operation: 'cancel_prompt' },
      {
        category: 'user_action',
        operation: 'switch_model',
        message: 'Set model failed: Daemon session is not connected',
      },
    ]);

    await act(async () => {
      await expect(
        providerActions.respondToPermission('perm-1', {
          outcome: {
            outcome: 'selected',
            optionId: 'allow',
          },
        }),
      ).rejects.toThrow('Daemon session is not connected');
    });
    expect(blocks).toEqual([]);
    expect(notices).toMatchObject([
      { operation: 'send_prompt' },
      { operation: 'cancel_prompt' },
      { operation: 'switch_model' },
      {
        category: 'user_action',
        operation: 'submit_permission',
        message: 'Permission response failed: Daemon session is not connected',
      },
    ]);
  });

  // 【補足】プロンプト実行中は二重送信（double submit）を防ぐことを確認する。
  it('prevents double submit while a prompt is running', async () => {
    const accepted = createDeferred<NonBlockingPromptAccepted>();
    const turnComplete = createDeferred<void>();
    const session = createMockSession({
      submitPrompt: vi.fn(() => accepted.promise),
      events: createTurnCompleteEvents(turnComplete),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    const providerActions = requireActions(actions);

    let firstPrompt: Promise<unknown> | undefined;
    await act(async () => {
      firstPrompt = providerActions.sendPrompt('first');
      await flushPromises();
    });

    await act(async () => {
      await expect(providerActions.sendPrompt('second')).rejects.toThrow(
        'A prompt is already in progress',
      );
    });

    accepted.resolve({ promptId: 'prompt-1', lastEventId: 10 });
    turnComplete.resolve();
    const runningPrompt = firstPrompt;
    if (!runningPrompt) throw new Error('prompt was not started');
    await act(async () => {
      await expect(runningPrompt).resolves.toEqual({ stopReason: 'end_turn' });
    });
    expect(session.submitPrompt).toHaveBeenCalledTimes(1);
  });

  // 【補足】submitPrompt（非ブロッキング送信）がデーモンの返した prompt id を返すことを確認する。
  it('returns the prompt id from submitPrompt', async () => {
    const session = createMockSession({
      submitPrompt: vi.fn(async () => ({
        promptId: 'pending-1',
        lastEventId: 10,
      })),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    await expect(
      providerActions.submitPrompt('queued prompt'),
    ).resolves.toEqual({ promptId: 'pending-1' });
  });

  // 【補足】submitPrompt が既に中断（abort）されていた場合、デーモンに受理された保留中プロンプトを削除して後始末することを確認する。
  it('removes an accepted pending prompt when submitPrompt was already aborted', async () => {
    const controller = new AbortController();
    controller.abort(createAbortError());
    const removePendingPrompt = vi.fn(async () => ({ removed: true }));
    const session = createMockSession({
      submitPrompt: vi.fn(async () => ({
        promptId: 'pending-1',
        lastEventId: 10,
      })),
      removePendingPrompt,
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    await act(async () => {
      await expect(
        providerActions.submitPrompt('queued prompt', {
          signal: controller.signal,
          optimisticUserMessage: false,
        }),
      ).resolves.toEqual({
        promptId: 'pending-1',
        removedAfterAbort: true,
      });
    });

    expect(removePendingPrompt).toHaveBeenCalledWith('pending-1');
  });

  // 【補足】submitPrompt の処理中に中断された場合も、受理済みの保留中プロンプトを削除することを確認する。
  it('removes an accepted pending prompt when submitPrompt is aborted', async () => {
    const controller = new AbortController();
    const submitPrompt = vi.fn(async (_req: unknown, signal?: AbortSignal) => {
      expect(signal).toBeUndefined();
      controller.abort(createAbortError());
      return { promptId: 'pending-1', lastEventId: 10 };
    });
    const removePendingPrompt = vi.fn(async () => ({ removed: true }));
    const session = createMockSession({
      submitPrompt,
      removePendingPrompt,
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    await act(async () => {
      await expect(
        providerActions.submitPrompt('queued prompt', {
          signal: controller.signal,
          optimisticUserMessage: false,
        }),
      ).resolves.toEqual({
        promptId: 'pending-1',
        removedAfterAbort: true,
      });
    });

    expect(removePendingPrompt).toHaveBeenCalledWith('pending-1');
  });

  // 【補足】中断された submitPrompt の後始末（保留中プロンプトの削除）が失敗したら、通知（notice）で知らせることを確認する。
  it('reports a notice when aborted submitPrompt cleanup fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const controller = new AbortController();
    const removeError = new Error('delete failed');
    const session = createMockSession({
      submitPrompt: vi.fn(async () => {
        controller.abort(createAbortError());
        return { promptId: 'pending-1', lastEventId: 10 };
      }),
      removePendingPrompt: vi.fn(async () => {
        throw removeError;
      }),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      actions = useDaemonActions();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    await act(async () => {
      await expect(
        providerActions.submitPrompt('queued prompt', {
          signal: controller.signal,
          optimisticUserMessage: false,
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
    });

    expect(warn).toHaveBeenCalledWith(
      '[submitPrompt] removePendingPrompt failed after abort',
      removeError,
    );
    expect(notices).toMatchObject([
      {
        category: 'user_action',
        operation: 'send_prompt',
        code: 'daemon.send_prompt.pending_cleanup_failed',
      },
    ]);
    warn.mockRestore();
  });

  // 【補足】セッション未接続時の保留中プロンプト操作は、例外ではなく安全な既定値を返すことを確認する。
  it('returns safe pending prompt results when no session is connected', async () => {
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />);
    const providerActions = requireActions(actions);

    await expect(providerActions.getPendingPrompts()).resolves.toEqual({
      pendingPrompts: [],
    });
    await expect(
      providerActions.removePendingPrompt('pending-1'),
    ).resolves.toEqual({ removed: false });
  });

  // 【補足】現在のセッションではない（古い）セッションの保留中プロンプト削除は、デーモンクライアント（セッション横断 API）経由で行うことを確認する。
  it('routes stale-session pending prompt removal through the daemon client', async () => {
    const session = createMockSession({
      sessionId: 'session-current',
      clientId: 'client-current',
      removePendingPrompt: vi.fn(async () => ({ removed: true })),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    await expect(
      providerActions.removePendingPrompt('pending-old', {
        sessionId: 'session-old',
      }),
    ).resolves.toEqual({ removed: true });

    expect(session.removePendingPrompt).not.toHaveBeenCalled();
    expect(sdkMocks.removePendingPrompt).toHaveBeenCalledWith(
      'session-old',
      'pending-old',
    );
  });

  // 【補足】古いセッションに対する削除を、現在のセッションのターンナビゲーションに記録しないことを確認する。
  it('does not record a stale-session removal in the current session turn navigation', async () => {
    // A stale-session removal resolves against a foreign session, so its
    // prompt id must never be written into the current session's
    // turn-navigation store: recording it there would drop the current
    // session's own turn from turn navigation. Deleting the
    // `sessionId === undefined` guard on the `recordPromptRemoved` call makes
    // this assertion fail.
    // 日本語
    // 古いセッションに対する削除は別セッションに対して解決されるので、その prompt id を現在のセッションの
    // ターンナビゲーションストアへ書き込んではならない。書き込むと現在のセッション自身のターンが
    // ターンナビゲーションから消えてしまう。`recordPromptRemoved` 呼び出しの
    // `sessionId === undefined` ガードを消すと、この assertion が失敗する。
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_turn_navigation'],
    });
    const session = createMockSession({
      sessionId: 'session-current',
      clientId: 'client-current',
      removePendingPrompt: vi.fn(async () => ({ removed: true })),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;
    let navigationStore:
      | ReturnType<typeof useDaemonTurnNavigationStore>
      | undefined;
    let navigation: DaemonTurnNavigationSnapshot | undefined;
    function Harness() {
      actions = useDaemonActions();
      navigationStore = useDaemonTurnNavigationStore();
      navigation = useDaemonTurnNavigationState();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await vi.waitFor(() => expect(navigation?.mode).toBe('ready'));
    });

    const recordPromptRemoved = vi.spyOn(
      navigationStore!,
      'recordPromptRemoved',
    );

    await expect(
      requireActions(actions).removePendingPrompt('pending-old', {
        sessionId: 'session-old',
      }),
    ).resolves.toEqual({ removed: true });

    expect(recordPromptRemoved).not.toHaveBeenCalled();
  });

  // 【補足】ターン途中メッセージ（mid-turn message）の削除を、そのメッセージを所有するセッション経由で行うことを確認する。
  it('routes mid-turn message removal through the matching session owner', async () => {
    const removeMidTurnMessage = vi.fn(async () => ({ removed: true }));
    const session = createMockSession({
      sessionId: 'session-current',
      clientId: 'client-current',
      removeMidTurnMessage,
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    await expect(
      providerActions.removeMidTurnMessage('mid-current'),
    ).resolves.toEqual({ removed: true });
    await expect(
      providerActions.removeMidTurnMessage('mid-old', {
        sessionId: 'session-old',
      }),
    ).resolves.toEqual({ removed: true });

    expect(removeMidTurnMessage).toHaveBeenCalledWith('mid-current');
    // The cross-session branch must forward an id attached to the target
    // session so the bridge authorizes the mutation.
    // 日本語
    // セッションをまたぐ分岐では、ブリッジが変更を認可できるよう、対象セッションに attach 済みの id を転送しなければならない。
    expect(sdkMocks.removeMidTurnMessage).toHaveBeenCalledWith(
      'session-old',
      'mid-old',
      { clientId: 'client-current' },
    );
  });

  // 【補足】セッションをまたぐ削除では、対象セッションに永続化された client id を転送する（ブリッジの認可を通すため）ことを確認する。
  it('forwards the persisted client id of the target session on cross-session removal', async () => {
    window.sessionStorage.clear();
    const removeMidTurnMessage = vi.fn(async () => ({ removed: true }));
    const session = createMockSession({
      sessionId: 'session-current',
      clientId: 'client-current',
      removeMidTurnMessage,
    });
    sdkMocks.sessions.push(session);
    // After switching sessions, forward session-old's persisted id because the
    // current session's id is not attached to the target session.
    // 日本語
    // セッション切り替え後は、現在のセッションの id は対象セッションに attach されていないため、
    // session-old に永続化された id を転送する。
    persistStableClientId('client-old', 'session-old');
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    await expect(
      providerActions.removeMidTurnMessage('mid-old', {
        sessionId: 'session-old',
      }),
    ).resolves.toEqual({ removed: true });

    expect(sdkMocks.removeMidTurnMessage).toHaveBeenCalledWith(
      'session-old',
      'mid-old',
      { clientId: 'client-old' },
    );
    window.sessionStorage.clear();
  });

  // 【補足】古いセッションの保留中プロンプトの再取得要求は拒否することを確認する。
  it('rejects stale-session pending prompt refreshes', async () => {
    const session = createMockSession({ sessionId: 'session-current' });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    await expect(
      providerActions.getPendingPrompts({ sessionId: 'session-old' }),
    ).rejects.toThrow('Session changed before pending prompts refresh');
  });

  // 【補足】既定では、プロンプト受理後に SSE イベントストリームを張り直さないことを確認する。
  it('does not restart the event stream after prompt acceptance by default', async () => {
    const turnComplete = createDeferred<void>();
    const eventSignals: AbortSignal[] = [];
    const events = vi.fn(async function* defaultPromptEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      if (opts.signal) eventSignals.push(opts.signal);
      await Promise.race([
        turnComplete.promise,
        new Promise<void>((resolve) =>
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        ),
      ]);
      if (opts.signal?.aborted) return;
      yield {
        v: 1,
        id: 1,
        type: 'turn_complete',
        data: { promptId: 'prompt-1', stopReason: 'end_turn' },
      } satisfies DaemonEvent;
    });
    const session = createMockSession({ events });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    let prompt: Promise<unknown> | undefined;
    await act(async () => {
      prompt = requireActions(actions).sendPrompt('hello');
      await flushPromises();
    });

    expect(events).toHaveBeenCalledTimes(1);
    expect(eventSignals[0]?.aborted).toBe(false);

    turnComplete.resolve();
    const pendingPrompt = prompt;
    if (!pendingPrompt) throw new Error('prompt was not started');
    await act(async () => {
      await expect(pendingPrompt).resolves.toEqual({
        stopReason: 'end_turn',
      });
    });
  });

  // 【補足】非ブロッキングのプロンプト受理後も、ターン完了までローディング表示を維持することを確認する。
  it('keeps prompt loading active after non-blocking prompt acceptance', async () => {
    const turnComplete = createDeferred<void>();
    const secondSubscriptionStarted = createDeferred<void>();
    const eventSignals: AbortSignal[] = [];
    const events = vi.fn(async function* acceptedPromptEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      if (opts.signal) eventSignals.push(opts.signal);
      if (events.mock.calls.length === 2) secondSubscriptionStarted.resolve();
      await Promise.race([
        turnComplete.promise,
        new Promise<void>((resolve) =>
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        ),
      ]);
      if (opts.signal?.aborted) return;
      yield {
        v: 1,
        id: 11,
        type: 'turn_complete',
        data: { promptId: 'prompt-1', stopReason: 'end_turn' },
      } satisfies DaemonEvent;
    });
    const session = createMockSession({
      submitPrompt: vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 10,
      })),
      events,
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      streamingState = useDaemonStreamingState();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      restartEventStreamOnPrompt: true,
    });
    const providerActions = requireActions(actions);
    const providersCalls = sdkMocks.workspaceProviders.mock.calls.length;
    const gitCalls = sdkMocks.workspaceGit.mock.calls.length;
    const supportedCommandsCalls = vi.mocked(session.supportedCommands).mock
      .calls.length;
    const contextCalls = vi.mocked(session.context).mock.calls.length;

    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('hello');
      await secondSubscriptionStarted.promise;
    });
    expect(events).toHaveBeenCalledTimes(2);
    expect(events.mock.calls[1]?.[0]).toMatchObject({
      sseConnectReason: 'prompt_restart',
    });
    expect(eventSignals[0]?.aborted).toBe(true);
    expect(eventSignals[1]?.aborted).toBe(false);
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    expect(sdkMocks.workspaceProviders).toHaveBeenCalledTimes(providersCalls);
    expect(sdkMocks.workspaceGit).toHaveBeenCalledTimes(gitCalls);
    expect(session.supportedCommands).toHaveBeenCalledTimes(
      supportedCommandsCalls,
    );
    expect(session.context).toHaveBeenCalledTimes(contextCalls);
    expect(streamingState).not.toBe('idle');

    turnComplete.resolve();
    const pendingPrompt = promptResult;
    if (!pendingPrompt) throw new Error('prompt was not started');
    await act(async () => {
      await expect(pendingPrompt).resolves.toEqual({
        stopReason: 'end_turn',
      });
    });
    expect(streamingState).toBe('idle');
    expect(
      blocks.some((block) => block.kind === 'user' && block.text === 'hello'),
    ).toBe(true);
    expect(
      blocks.some(
        (block) =>
          block.kind === 'debug' &&
          block.text.includes('turn_complete (unrecognized daemon event)'),
      ),
    ).toBe(false);
  });

  // 【補足】プロンプトによるストリーム再起動でメタデータを再利用する場合に、Plan 実行モードが維持されることを確認する。
  it('preserves the Plan execution mode when prompt restart reuses metadata', async () => {
    const turnComplete = createDeferred<void>();
    const secondSubscriptionStarted = createDeferred<void>();
    const turnEvents = createTurnCompleteEvents(turnComplete);
    const events = vi.fn(async function* planEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      if (events.mock.calls.length === 2) secondSubscriptionStarted.resolve();
      yield* turnEvents(opts);
    });
    const session = createMockSession({
      context: vi.fn(async () => ({
        v: 1 as const,
        sessionId: 'session-1',
        workspaceCwd: '/mock-workspace',
        state: {
          modes: {
            currentModeId: 'plan',
            _meta: { planExecutionMode: 'yolo' },
          },
        },
      })),
      events,
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      restartEventStreamOnPrompt: true,
    });
    expect(connection).toMatchObject({
      currentMode: 'plan',
      planExecutionMode: 'yolo',
    });
    const contextCalls = vi.mocked(session.context).mock.calls.length;
    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = requireActions(actions).sendPrompt('execute the plan');
      await secondSubscriptionStarted.promise;
    });
    const connectionAfterRestart = connection;
    expect(events.mock.calls[1]?.[0]).toMatchObject({
      sseConnectReason: 'prompt_restart',
    });
    expect(session.context).toHaveBeenCalledTimes(contextCalls);
    turnComplete.resolve();
    await act(async () => {
      await expect(promptResult).resolves.toEqual({ stopReason: 'end_turn' });
    });
    expect(connectionAfterRestart).toMatchObject({
      currentMode: 'plan',
      planExecutionMode: 'yolo',
    });
  });

  // 【補足】context の状態とワークスペースのモードの組み合わせごとに、ライブの Plan ポリシーが保たれることを確認する。
  it.each([
    ['rejected', 'default'],
    ['missing modes', 'plan'],
  ])(
    'preserves live Plan policy when context is %s and workspace mode is %s',
    async (contextResult, workspaceMode) => {
      sdkMocks.workspaceProviders.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        approvalMode: workspaceMode,
        providers: [],
      });
      const restart = createDeferred<void>();
      const reconnected = createDeferred<void>();
      const idleEvents = createIdleEvents();
      const events = vi.fn(async function* reconnectEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        if (events.mock.calls.length === 1) {
          await restart.promise;
          return;
        }
        reconnected.resolve();
        yield* idleEvents(opts);
      });
      const session = createMockSession({ events });
      vi.mocked(session.context).mockResolvedValueOnce({
        v: 1,
        sessionId: session.sessionId,
        workspaceCwd: session.workspaceCwd,
        state: {
          modes: {
            currentModeId: 'plan',
            _meta: { planExecutionMode: 'yolo' },
          },
        },
      });
      if (contextResult === 'rejected') {
        vi.mocked(session.context).mockRejectedValue(
          new Error('context failed'),
        );
      }
      sdkMocks.sessions.push(session);
      let connection: DaemonConnectionState | undefined;

      function Harness() {
        connection = useDaemonConnection();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      expect(connection).toMatchObject({
        currentMode: 'plan',
        planExecutionMode: 'yolo',
      });
      await act(async () => {
        restart.resolve();
        await reconnected.promise;
      });
      expect(session.context).toHaveBeenCalledTimes(2);
      expect(sdkMocks.workspaceProviders).toHaveBeenCalledTimes(2);
      expect(connection).toMatchObject({
        currentMode: 'plan',
        planExecutionMode: 'yolo',
      });
    },
  );

  // 【補足】購読の中断処理が例外を投げても、イベントストリームを再起動できることを確認する。
  it('restarts the event stream when aborting the subscription throws', async () => {
    const turnComplete = createDeferred<void>();
    const secondSubscriptionStarted = createDeferred<void>();
    const eventSignals: AbortSignal[] = [];
    const events = vi.fn(async function* throwingAbortEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      if (opts.signal) eventSignals.push(opts.signal);
      const subscription = events.mock.calls.length;
      if (subscription === 2) secondSubscriptionStarted.resolve();
      await Promise.race([
        turnComplete.promise,
        new Promise<void>((resolve) =>
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        ),
      ]);
      if (opts.signal?.aborted) {
        if (subscription === 1) throw createAbortError();
        return;
      }
      yield {
        v: 1,
        id: 11,
        type: 'turn_complete',
        data: { promptId: 'prompt-1', stopReason: 'end_turn' },
      } satisfies DaemonEvent;
    });
    const session = createMockSession({
      submitPrompt: vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 10,
      })),
      events,
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      restartEventStreamOnPrompt: true,
    });
    const providerActions = requireActions(actions);
    const providersCalls = sdkMocks.workspaceProviders.mock.calls.length;
    const gitCalls = sdkMocks.workspaceGit.mock.calls.length;
    const supportedCommandsCalls = vi.mocked(session.supportedCommands).mock
      .calls.length;
    const contextCalls = vi.mocked(session.context).mock.calls.length;

    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('hello');
      await secondSubscriptionStarted.promise;
    });

    expect(events).toHaveBeenCalledTimes(2);
    expect(events.mock.calls[1]?.[0]).toMatchObject({
      sseConnectReason: 'prompt_restart',
    });
    expect(eventSignals[0]?.aborted).toBe(true);
    expect(eventSignals[1]?.aborted).toBe(false);
    expect(sdkMocks.workspaceProviders).toHaveBeenCalledTimes(providersCalls);
    expect(sdkMocks.workspaceGit).toHaveBeenCalledTimes(gitCalls);
    expect(session.supportedCommands).toHaveBeenCalledTimes(
      supportedCommandsCalls,
    );
    expect(session.context).toHaveBeenCalledTimes(contextCalls);

    turnComplete.resolve();
    const pendingPrompt = promptResult;
    if (!pendingPrompt) throw new Error('prompt was not started');
    await act(async () => {
      await expect(pendingPrompt).resolves.toEqual({
        stopReason: 'end_turn',
      });
    });
  });

  // 【補足】ストリームが落ちて再接続のバックオフ中にプロンプトが送信されたら、バックオフを待たずに SSE ストリームを
  // 即座に再構築することを確認する（応答を取りこぼさないため）。
  it('rebuilds the SSE stream immediately when a prompt is submitted while the stream is down', async () => {
    const turnComplete = createDeferred<void>();
    const secondSubscriptionStarted = createDeferred<void>();
    const eventSignals: AbortSignal[] = [];
    const events = vi.fn(async function* downStreamEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      if (opts.signal) eventSignals.push(opts.signal);
      const subscription = events.mock.calls.length;
      // First subscription ends immediately: the stream is down and the
      // provider enters reconnect backoff.
      // 日本語
      // 最初の購読はすぐに終了する: ストリームが落ち、プロバイダーは再接続のバックオフに入る。
      if (subscription === 1) {
        yield* [];
        return;
      }
      secondSubscriptionStarted.resolve();
      await Promise.race([
        turnComplete.promise,
        new Promise<void>((resolve) =>
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        ),
      ]);
    });
    const session = createMockSession({
      submitPrompt: vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 10,
      })),
      events,
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      // Long backoff: the rebuild must be triggered by the prompt admission,
      // not by the reconnect timer elapsing.
      // 日本語
      // 長いバックオフ: 再構築のきっかけは再接続タイマーの経過ではなく、プロンプトの受理（admission）でなければならない。
      reconnectDelayMs: 60_000,
      maxReconnectDelayMs: 60_000,
    });
    const providerActions = requireActions(actions);

    // The first subscription has ended; the provider is now in backoff.
    // 最初の購読は終了し、プロバイダーは現在バックオフ中。
    await vi.waitFor(() => expect(events).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(connection?.status).toBe('disconnected'));

    // Submitting a prompt rebuilds the stream immediately (no backoff wait).
    // プロンプトを送信すると、（バックオフを待たずに）ストリームが即座に再構築される。
    await act(async () => {
      void providerActions.sendPrompt('hello');
      await secondSubscriptionStarted.promise;
    });

    expect(events).toHaveBeenCalledTimes(2);
    // The session handle is preserved: no full reload, direct SSE resume.
    // セッションハンドルは維持される: フルリロードはせず、SSE を直接再開する。
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    expect(eventSignals[1]?.aborted).toBe(false);

    turnComplete.resolve();
    await act(async () => {
      await flushPromises();
    });
  });

  // 【補足】キューに入っていたプロンプトが開始し、アシスタントの出力がまだない間は「待機中（waiting）」状態を表示することを確認する。
  it('shows waiting state when a queued prompt starts before assistant output', async () => {
    const turnComplete = createDeferred<void>();
    const session = createMockSession({
      events: async function* queuedPromptEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          v: 1,
          id: 11,
          type: 'pending_prompt_started',
          timestamp: '2025-01-01T00:00:00.000Z',
          sessionId: 'session-1',
          data: {
            sessionId: 'session-1',
            promptId: 'prompt-queued',
            text: 'queued hello',
          },
        };
        await Promise.race([
          turnComplete.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          v: 1,
          id: 12,
          type: 'turn_complete',
          timestamp: '2025-01-01T00:00:01.000Z',
          sessionId: 'session-1',
          data: { promptId: 'prompt-queued', stopReason: 'end_turn' },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';

    function Harness() {
      streamingState = useDaemonStreamingState();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    expect(streamingState).toBe('waiting');

    await act(async () => {
      turnComplete.resolve();
      await flushPromises();
    });
    expect(streamingState).toBe('idle');
  });

  // 【補足】他のクライアントから届いたイベント（ユーザーメッセージ/回答など）を、種類に応じて waiting / responding などの
  // ストリーミング状態として読み取ることを確認する。
  it.each([
    [
      'a message from another client',
      'user_message_chunk',
      'waiting',
      undefined,
    ],
    [
      'an answer from another client',
      'agent_message_chunk',
      'responding',
      undefined,
    ],
    [
      'a /send message recorded here',
      'user_message_chunk',
      'idle',
      {
        qwenAgentMessage: {
          kind: 'agent_mention',
          mentionedAgentIds: [],
          sentTo: { sessionId: 'kid', workspaceCwd: '/work/b' },
        },
      },
    ],
  ] as const)(
    'reads %s (%s) as %s',
    async (_name, sessionUpdate, expected, meta) => {
      const hold = createDeferred<void>();
      const session = createMockSession({
        events: async function* observedMessage(
          opts: { signal?: AbortSignal } = {},
        ) {
          // This session's own earlier turn, settled: the page is idle.
          // このセッション自身の以前のターンで、決着済み: ページはアイドル状態。
          yield {
            v: 1,
            id: 8,
            type: 'session_update',
            promptId: 'prompt-0',
            sessionId: 'session-1',
            data: {
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'hello' },
              },
            },
          };
          yield {
            v: 1,
            id: 9,
            type: 'session_update',
            promptId: 'prompt-0',
            sessionId: 'session-1',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'hi' },
              },
            },
          };
          yield {
            v: 1,
            id: 10,
            type: 'turn_complete',
            promptId: 'prompt-0',
            sessionId: 'session-1',
            data: { promptId: 'prompt-0', stopReason: 'end_turn' },
          };
          yield {
            v: 1,
            id: 11,
            type: 'session_update',
            timestamp: '2025-01-01T00:00:00.000Z',
            sessionId: 'session-1',
            data: {
              update: {
                sessionUpdate,
                content: { type: 'text', text: 'look at this' },
                ...(meta ? { _meta: meta } : {}),
              },
            },
          };
          await Promise.race([
            hold.promise,
            new Promise<void>((resolve) =>
              opts.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              }),
            ),
          ]);
        },
      });
      sdkMocks.sessions.push(session);
      let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';

      function Harness() {
        streamingState = useDaemonStreamingState();
        return null;
      }

      await renderWithProvider(<Harness />, { autoConnect: true });
      await act(async () => {
        await flushPromises();
      });
      expect(streamingState).toBe(expected);
      hold.resolve();
    },
  );

  // 【補足】受理応答が返る前にターン完了イベントが届いた場合でも、非ブロッキングのプロンプトを決着させることを確認する。
  it('settles non-blocking prompts when turn completion arrives before acceptance returns', async () => {
    const accepted = createDeferred<NonBlockingPromptAccepted>();
    const turnComplete = createDeferred<void>();
    const session = createMockSession({
      submitPrompt: vi.fn(() => accepted.promise),
      events: async function* acceptedPromptEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          turnComplete.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          v: 1,
          id: 11,
          type: 'turn_complete',
          timestamp: '2025-01-01T00:00:00.000Z',
          sessionId: 'session-1',
          data: { promptId: 'prompt-1', stopReason: 'end_turn' },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';

    function Harness() {
      actions = useDaemonActions();
      streamingState = useDaemonStreamingState();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('hello');
      await flushPromises();
    });
    expect(streamingState).toBe('waiting');

    await act(async () => {
      turnComplete.resolve();
      await flushPromises();
    });
    expect(streamingState).not.toBe('idle');

    const pendingPrompt = promptResult;
    if (!pendingPrompt) throw new Error('prompt was not started');
    await act(async () => {
      accepted.resolve({ promptId: 'prompt-1', lastEventId: 10 });
      await expect(pendingPrompt).resolves.toEqual({
        stopReason: 'end_turn',
      });
    });
    expect(streamingState).toBe('idle');
  });

  // 【補足】早期の終端イベントを受理応答で照合した後、次のプロンプトを送れる状態になることを確認する。
  it('allows the next prompt after acceptance reconciles an early terminal', async () => {
    const firstAccepted = createDeferred<NonBlockingPromptAccepted>();
    const secondAccepted = createDeferred<NonBlockingPromptAccepted>();
    const firstTurnComplete = createDeferred<void>();
    const secondTurnComplete = createDeferred<void>();
    const submitPrompt = vi
      .fn()
      .mockReturnValueOnce(firstAccepted.promise)
      .mockReturnValueOnce(secondAccepted.promise);
    const session = createMockSession({
      submitPrompt,
      events: async function* acceptedPromptEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          firstTurnComplete.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          v: 1,
          id: 11,
          type: 'turn_complete',
          timestamp: '2025-01-01T00:00:00.000Z',
          sessionId: 'session-1',
          data: { promptId: 'prompt-1', stopReason: 'end_turn' },
        };
        await Promise.race([
          secondTurnComplete.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          v: 1,
          id: 12,
          type: 'turn_complete',
          timestamp: '2025-01-01T00:00:01.000Z',
          sessionId: 'session-1',
          data: { promptId: 'prompt-2', stopReason: 'end_turn' },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';

    function Harness() {
      actions = useDaemonActions();
      streamingState = useDaemonStreamingState();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    let firstPrompt: Promise<unknown> | undefined;
    await act(async () => {
      firstPrompt = providerActions.sendPrompt('/directory');
      await flushPromises();
    });
    expect(streamingState).toBe('waiting');

    await act(async () => {
      firstTurnComplete.resolve();
      await flushPromises();
    });
    expect(streamingState).not.toBe('idle');

    const pendingFirstPrompt = firstPrompt;
    if (!pendingFirstPrompt) throw new Error('first prompt was not started');
    await act(async () => {
      firstAccepted.resolve({ promptId: 'prompt-1', lastEventId: 10 });
      await expect(pendingFirstPrompt).resolves.toEqual({
        stopReason: 'end_turn',
      });
    });
    expect(streamingState).toBe('idle');

    let secondPrompt: Promise<unknown> | undefined;
    await act(async () => {
      secondPrompt = providerActions.sendPrompt('next prompt');
      await flushPromises();
    });
    expect(submitPrompt).toHaveBeenCalledTimes(2);

    expect(streamingState).toBe('waiting');

    await act(async () => {
      secondTurnComplete.resolve();
      await flushPromises();
    });
    const pendingSecondPrompt = secondPrompt;
    if (!pendingSecondPrompt) throw new Error('second prompt was not started');
    await act(async () => {
      secondAccepted.resolve({ promptId: 'prompt-2', lastEventId: 11 });
      await expect(pendingSecondPrompt).resolves.toEqual({
        stopReason: 'end_turn',
      });
    });
    expect(streamingState).toBe('idle');
  });

  // 【補足】受理応答が返る前に turn_error が届いた場合、プロンプトを reject（失敗）させることを確認する。
  it('rejects the prompt when turn_error arrives before acceptance returns', async () => {
    const accepted = createDeferred<NonBlockingPromptAccepted>();
    const turnError = createDeferred<void>();
    const submitPrompt = vi.fn().mockReturnValueOnce(accepted.promise);
    const session = createMockSession({
      submitPrompt,
      events: async function* acceptedPromptEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          turnError.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          v: 1,
          id: 11,
          type: 'turn_error',
          timestamp: '2025-01-01T00:00:00.000Z',
          sessionId: 'session-1',
          data: {
            promptId: 'prompt-1',
            message: 'Something went wrong',
            code: 'internal_error',
          },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';

    function Harness() {
      actions = useDaemonActions();
      streamingState = useDaemonStreamingState();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('fail me');
      await flushPromises();
    });
    expect(streamingState).toBe('waiting');

    await act(async () => {
      turnError.resolve();
      await flushPromises();
    });
    expect(streamingState).not.toBe('idle');

    const pending = promptResult;
    if (!pending) throw new Error('prompt was not started');
    await act(async () => {
      accepted.resolve({ promptId: 'prompt-1', lastEventId: 10 });
      await expect(pending).rejects.toThrow('Something went wrong');
    });
    expect(streamingState).toBe('idle');
  });

  // 【補足】画像を含むプロンプトを full / summary の両 transcript モードでデーモンのアクション経由で送れることを確認する。
  it.each(['full', 'summary'] as const)(
    'sends image prompt content through the daemon action in %s mode',
    async (subagentTranscriptMode) => {
      const turnComplete = createDeferred<void>();
      const submitPrompt = vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 10,
      }));
      const session = createMockSession({
        submitPrompt,
        events: createTurnCompleteEvents(turnComplete),
      });
      sdkMocks.sessions.push(session);
      let actions: DaemonSessionActions | undefined;

      function Harness() {
        actions = useDaemonActions();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        subagentTranscriptMode,
      });
      const providerActions = actions;
      if (!providerActions) throw new Error('actions were not initialized');

      await act(async () => {
        const promptResult = providerActions.sendPrompt('describe', {
          optimisticUserMessage: false,
          images: [{ data: 'base64-image', mimeType: 'image/png' }],
        });
        await flushPromises();
        turnComplete.resolve();
        await expect(promptResult).resolves.toEqual({ stopReason: 'end_turn' });
      });

      expect(submitPrompt).toHaveBeenCalledWith(
        {
          eventDetailMode: subagentTranscriptMode,
          prompt: [
            { type: 'text', text: 'describe' },
            { type: 'image', data: 'base64-image', mimeType: 'image/png' },
          ],
        },
        expect.any(AbortSignal),
      );
    },
  );

  // 【補足】リトライ（再試行）プロンプトがデーモンのアクションを通して送られることを確認する。
  it('passes retry prompts through the daemon action', async () => {
    const turnComplete = createDeferred<void>();
    const submitPrompt = vi.fn(async () => ({
      promptId: 'prompt-1',
      lastEventId: 10,
    }));
    const session = createMockSession({
      submitPrompt,
      events: createTurnCompleteEvents(turnComplete),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = actions;
    if (!providerActions) throw new Error('actions were not initialized');

    await act(async () => {
      const promptResult = providerActions.sendPrompt('retry this', {
        optimisticUserMessage: false,
        retry: true,
      });
      await flushPromises();
      turnComplete.resolve();
      await expect(promptResult).resolves.toEqual({ stopReason: 'end_turn' });
    });

    expect(submitPrompt).toHaveBeenCalledWith(
      {
        eventDetailMode: 'full',
        prompt: [{ type: 'text', text: 'retry this' }],
        retry: true,
      },
      expect.any(AbortSignal),
    );
  });

  // 【補足】パーミッション（ツール実行許可）の選択を、任意の回答（answers）付きで送信できることを確認する。
  it('submits permission selections with optional answers', async () => {
    const respondToSessionPermission = vi.fn(async () => true);
    const session = createMockSession({
      respondToSessionPermission,
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = actions;
    if (!providerActions) throw new Error('actions were not initialized');

    await act(async () => {
      await expect(
        providerActions.submitPermission('permission-1', 'proceed_once', {
          name: 'Alice',
        }),
      ).resolves.toBe(true);
    });

    expect(respondToSessionPermission).toHaveBeenCalledWith('permission-1', {
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
      answers: { name: 'Alice' },
    });
  });

  // 【補足】保留中のパーミッション要求ブロックを useDaemonPendingPermissions で取得できることを確認する。
  it('exposes pending permission blocks', async () => {
    const session = createMockSession({
      events: async function* permissionEvents() {
        yield {
          id: 12,
          v: 1,
          type: 'permission_request',
          data: {
            requestId: 'permission-1',
            sessionId: 'session-1',
            title: 'Ask user 1 question',
            toolCall: {
              toolCallId: 'tool-1',
              rawInput: {
                questions: [
                  {
                    header: 'Name',
                    question: 'Student name?',
                    options: [{ label: 'Alice' }],
                  },
                ],
              },
            },
            options: [
              {
                optionId: 'proceed_once',
                name: 'Submit',
                kind: 'allow_once',
              },
            ],
          },
        };
        await Promise.resolve();
      },
    });
    sdkMocks.sessions.push(session);
    let requests: ReturnType<typeof useDaemonPendingPermissions> = [];

    function Harness() {
      requests = useDaemonPendingPermissions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      requestId: 'permission-1',
      sessionId: 'session-1',
      title: 'Tool permission',
      toolCall: {
        toolCallId: 'tool-1',
      },
    });
  });

  // 【補足】デーモンのセッションイベント（設定変更など）からワークスペースイベントシグナルを公開することを確認する
  // （他の UI がこれを見て再取得するため）。
  it('exposes workspace event signals from daemon session events', async () => {
    const session = createMockSession({
      events: async function* workspaceEvents() {
        yield {
          id: 21,
          v: 1,
          type: 'memory_changed',
          data: {
            scope: 'workspace',
            filePath: '/mock-workspace/QWEN.md',
            mode: 'append',
            bytesWritten: 12,
          },
        };
        yield {
          id: 22,
          v: 1,
          type: 'agent_changed',
          data: {
            change: 'updated',
            name: 'reviewer',
            level: 'project',
          },
        };
        yield {
          id: 23,
          v: 1,
          type: 'tool_toggled',
          data: {
            toolName: 'Bash',
            enabled: false,
          },
        };
        yield {
          id: 24,
          v: 1,
          type: 'settings_changed',
          data: {
            key: 'ui.theme',
            scope: 'workspace',
            value: 'Qwen Dark',
          },
        };
        yield {
          id: 25,
          v: 1,
          type: 'mcp_server_restarted',
          data: {
            serverName: 'chrome-devtools',
            durationMs: 42,
          },
        };
        yield {
          id: 26,
          v: 1,
          type: 'artifact_changed',
          data: {
            sessionId: 'session-1',
            change: {
              action: 'created',
              artifactId: 'artifact-1',
              artifact: {
                id: 'artifact-1',
                kind: 'html',
                storage: 'workspace',
                source: 'tool',
                status: 'available',
                title: 'Report',
                workspacePath: 'report.html',
                createdAt: '2026-07-09T00:00:00.000Z',
                updatedAt: '2026-07-09T00:00:00.000Z',
              },
            },
          },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let signals: DaemonWorkspaceEventSignals | undefined;

    function Harness() {
      signals = useDaemonWorkspaceEventSignals();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(signals).toMatchObject({
      memoryVersion: 1,
      agentsVersion: 1,
      toolsVersion: 1,
      settingsVersion: 1,
      mcpVersion: 1,
      artifactsVersion: 1,
      initVersion: 0,
      authVersion: 0,
    });
  });

  // 【補足】セッション成果物（artifacts）の無効化は、該当種別（standalone / live）のセッションイベントからだけ行うことを確認する。
  it.each(['standalone', 'live'] as const)(
    'only invalidates session artifacts from %s session events',
    async (kind) => {
      const sessionId = `${kind}-signals`;
      const workspaceCwd = `/private/${sessionId}`;
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/primary',
        features: ['standalone_sessions_v1', 'multi_workspace_sessions'],
        workspaces: [
          { id: 'primary', cwd: '/primary', primary: true, trusted: true },
          {
            id: 'live',
            cwd: workspaceCwd,
            kind: 'live',
            primary: false,
            trusted: true,
          },
        ],
      });
      sdkMocks.sessions.push(
        createMockSession({
          sessionId,
          workspaceCwd,
          ...(kind === 'standalone'
            ? {
                session: {
                  sessionId,
                  workspaceCwd,
                  sourceType: 'standalone',
                  context: { kind: 'standalone' as const },
                  workingDirectory: { state: 'ready' as const },
                },
              }
            : {}),
          events: async function* standaloneWorkspaceEvents() {
            yield {
              id: 21,
              v: 1,
              type: 'memory_changed',
              data: {
                scope: 'workspace',
                filePath: `${workspaceCwd}/QWEN.md`,
                mode: 'append',
                bytesWritten: 12,
              },
            } satisfies DaemonEvent;
            yield {
              id: 22,
              v: 1,
              type: 'settings_changed',
              data: {
                key: 'ui.theme',
                scope: 'workspace',
                value: 'Qwen Dark',
              },
            } satisfies DaemonEvent;
            yield {
              id: 23,
              v: 1,
              type: 'artifact_changed',
              data: {
                sessionId,
                change: {
                  action: 'created',
                  artifactId: 'artifact-1',
                  artifact: {
                    id: 'artifact-1',
                    kind: 'html',
                    storage: 'workspace',
                    source: 'tool',
                    status: 'available',
                    title: 'Report',
                    workspacePath: 'report.html',
                    createdAt: '2026-09-02T00:00:00.000Z',
                    updatedAt: '2026-09-02T00:00:00.000Z',
                  },
                },
              },
            } satisfies DaemonEvent;
          },
        }),
      );
      let signals: DaemonWorkspaceEventSignals | undefined;

      function Harness() {
        signals = useDaemonWorkspaceEventSignals();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        sessionId,
        sessionContext: { kind },
      });
      await act(async () => flushPromises());

      expect(signals).toMatchObject({
        memoryVersion: 0,
        agentsVersion: 0,
        toolsVersion: 0,
        settingsVersion: 0,
        skillsVersion: 0,
        mcpVersion: 0,
        artifactsVersion: 1,
        initVersion: 0,
        authVersion: 0,
      });
    },
  );

  // 【補足】skill の有効/無効切り替えの設定イベントを、汎用の設定シグナルと重複させずに扱うことを確認する。
  it('deduplicates skill toggle settings events from the generic settings signal', async () => {
    const mutation = {
      id: 'skill-toggle-1',
      kind: 'skill_toggle' as const,
      skills: [{ name: 'web-search', enabled: false }],
      activation: 'applied' as const,
      sessionsRefreshed: 1,
      sessionsFailed: 0,
    };
    const laterMutation = {
      id: 'skill-toggle-2',
      kind: 'skill_toggle' as const,
      skills: [{ name: 'review', enabled: false }],
      activation: 'partial' as const,
      sessionsRefreshed: 0,
      sessionsFailed: 1,
    };
    const session = createMockSession({
      events: async function* skillToggleEvents() {
        yield {
          id: 27,
          v: 1,
          type: 'settings_changed',
          data: {
            key: 'skills.disabled',
            scope: 'workspace',
            value: ['web-search'],
            mutation,
          },
        };
        yield {
          id: 28,
          v: 1,
          type: 'settings_changed',
          data: {
            key: 'skills.enabled',
            scope: 'workspace',
            value: undefined,
            mutation,
          },
        };
        yield {
          id: 29,
          v: 1,
          type: 'settings_changed',
          data: {
            key: 'ui.theme',
            scope: 'workspace',
            value: 'Qwen Dark',
          },
        };
        yield {
          id: 30,
          v: 1,
          type: 'settings_changed',
          data: {
            key: 'skills.disabled',
            scope: 'workspace',
            value: ['web-search', 'review'],
            mutation: laterMutation,
          },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let signals: DaemonWorkspaceEventSignals | undefined;

    function Harness() {
      signals = useDaemonWorkspaceEventSignals();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(signals).toMatchObject({
      settingsVersion: 1,
      skillsVersion: 2,
      lastSkillMutation: laterMutation,
      skillMutationsByCwd: {
        '/mock-workspace': [mutation, laterMutation],
      },
    });
  });

  // 【補足】1 回の replay バッチに含まれる、別個の skill 変更をすべて保持する（まとめすぎて取りこぼさない）ことを確認する。
  it('retains every distinct skill mutation from one replay batch', async () => {
    const partialMutation = {
      id: 'replay-skill-toggle-1',
      kind: 'skill_toggle' as const,
      skills: [{ name: 'web-search', enabled: false }],
      activation: 'partial' as const,
      sessionsRefreshed: 0,
      sessionsFailed: 1,
    };
    const appliedMutation = {
      id: 'replay-skill-toggle-2',
      kind: 'skill_toggle' as const,
      skills: [{ name: 'review', enabled: false }],
      activation: 'applied' as const,
      sessionsRefreshed: 1,
      sessionsFailed: 0,
    };
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            id: 27,
            v: 1,
            type: 'settings_changed',
            data: {
              key: 'skills.disabled',
              scope: 'workspace',
              value: ['web-search'],
              mutation: partialMutation,
            },
          },
          {
            id: 28,
            v: 1,
            type: 'settings_changed',
            data: {
              key: 'skills.disabled',
              scope: 'workspace',
              value: ['web-search', 'review'],
              mutation: appliedMutation,
            },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    let signals: DaemonWorkspaceEventSignals | undefined;

    function Harness() {
      signals = useDaemonWorkspaceEventSignals();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(signals).toMatchObject({
      skillsVersion: 2,
      lastSkillMutation: appliedMutation,
      skillMutationsByCwd: {
        '/mock-workspace': [partialMutation, appliedMutation],
      },
    });
  });

  // 【補足】設定の再読み込みはログに記録するだけで、デーモンの debug ブロックを transcript に挿入しないことを確認する。
  it('logs settings reloads without inserting daemon debug blocks', async () => {
    const debug = vi
      .spyOn(console, 'debug')
      .mockImplementation(() => undefined);
    const session = createMockSession({
      events: async function* settingsReloadEvents() {
        yield {
          id: 31,
          v: 1,
          type: 'settings_reloaded',
          data: {
            env: { updatedKeys: ['OPENAI_API_KEY'], removedKeys: [] },
            changedKeys: ['env', 'hooks'],
            childReloaded: true,
            sessionsRefreshed: ['session-1'],
            sessionsSkipped: [],
          },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let signals: DaemonWorkspaceEventSignals | undefined;
    let blocks: readonly DaemonTranscriptBlock[] | undefined;

    function Harness() {
      signals = useDaemonWorkspaceEventSignals();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(signals?.settingsVersion).toBe(1);
    expect(blocks).not.toContainEqual(
      expect.objectContaining({
        kind: 'debug',
        text: expect.stringContaining(
          'settings_reloaded (unrecognized daemon event)',
        ) as string,
      }),
    );
    expect(debug).toHaveBeenCalledWith(
      '[DaemonSessionProvider] settings reloaded:',
      expect.objectContaining({
        childReloaded: true,
        changedKeys: ['env', 'hooks'],
        env: { updatedKeys: ['OPENAI_API_KEY'], removedKeys: [] },
        sessionsRefreshed: ['session-1'],
        sessionsSkipped: [],
      }),
    );
    debug.mockRestore();
  });

  // 【補足】キャンセル中のプロンプト中断はキャンセルとして扱い、キャンセル完了までは busy 状態を保つことを確認する。
  it('treats prompt abort during cancel as cancellation and keeps busy until cancel completes', async () => {
    const cancel = createDeferred<void>();
    const assistantChunk = createDeferred<void>();
    const secondTurnComplete = createDeferred<void>();
    let submitPromptCalls = 0;
    const session = createMockSession({
      submitPrompt: vi.fn((_req: unknown, signal?: AbortSignal) => {
        submitPromptCalls += 1;
        if (submitPromptCalls > 1) {
          return Promise.resolve({ promptId: 'prompt-2', lastEventId: 11 });
        }
        return new Promise<NonBlockingPromptAccepted>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(createAbortError()), {
            once: true,
          });
        });
      }),
      cancel: vi.fn(() => cancel.promise),
      events: async function* assistantThenIdleEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        await assistantChunk.promise;
        yield {
          id: 10,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'streaming' },
            },
          },
        };
        await Promise.race([
          secondTurnComplete.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          v: 1,
          id: 12,
          type: 'turn_complete',
          timestamp: '2025-01-01T00:00:00.000Z',
          sessionId: 'session-1',
          data: { promptId: 'prompt-2', stopReason: 'end_turn' },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    let promptResult: Promise<unknown> | undefined;
    let cancelResult: Promise<void> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('cancel me');
      await flushPromises();
      assistantChunk.resolve();
      await flushPromises();
      await flushTranscriptDispatch();
    });
    expect(blocks).toMatchObject([
      { kind: 'user', text: 'cancel me' },
      { kind: 'assistant', text: 'streaming', streaming: true },
    ]);

    await act(async () => {
      cancelResult = providerActions.cancel();
      await flushPromises();
    });

    const cancelledPrompt = promptResult;
    if (!cancelledPrompt) throw new Error('prompt was not started');
    await expect(cancelledPrompt).resolves.toEqual({
      stopReason: 'cancelled',
    });
    await act(async () => {
      await expect(providerActions.sendPrompt('blocked')).rejects.toThrow(
        'A prompt is already in progress',
      );
    });

    cancel.resolve();
    const pendingCancel = cancelResult;
    if (!pendingCancel) throw new Error('cancel was not started');
    await act(async () => {
      await pendingCancel;
    });
    expect(session.cancel).toHaveBeenCalledTimes(1);
    expect(blocks[0]).toMatchObject({ kind: 'user', text: 'cancel me' });
    expect(blocks[1]).toMatchObject({
      kind: 'assistant',
      text: 'streaming',
      streaming: false,
    });
    await act(async () => {
      const afterCancelPrompt = providerActions.sendPrompt('after cancel');
      await flushPromises();
      secondTurnComplete.resolve();
      await expect(afterCancelPrompt).resolves.toEqual({
        stopReason: 'end_turn',
      });
    });
    expect(session.submitPrompt).toHaveBeenCalledTimes(2);
    expect(
      blocks.some(
        (block) => block.kind === 'error' && block.text.includes('AbortError'),
      ),
    ).toBe(false);
  });

  // 【補足】プロンプトが中断以外のエラーで失敗した場合、アシスタントのストリーミング表示を終了させることを確認する。
  it('ends assistant streaming when prompt fails with a non-abort error', async () => {
    const prompt = createDeferred<NonBlockingPromptAccepted>();
    const assistantChunk = createDeferred<void>();
    const session = createMockSession({
      submitPrompt: vi.fn(() => prompt.promise),
      events: async function* assistantThenIdleEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        await assistantChunk.promise;
        yield {
          id: 11,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'partial' },
            },
          },
        };
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);

    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('fail later');
      await flushPromises();
      assistantChunk.resolve();
      await flushPromises();
      await flushTranscriptDispatch();
    });
    expect(blocks).toMatchObject([
      { kind: 'user', text: 'fail later' },
      { kind: 'assistant', text: 'partial', streaming: true },
    ]);

    prompt.reject(new Error('network down'));
    const failedPrompt = promptResult;
    if (!failedPrompt) throw new Error('prompt was not started');
    await act(async () => {
      await expect(failedPrompt).rejects.toThrow('network down');
    });

    expect(blocks).toMatchObject([
      { kind: 'user', text: 'fail later' },
      { kind: 'assistant', text: 'partial', streaming: false },
    ]);
    expect(notices).toMatchObject([
      {
        category: 'user_action',
        operation: 'send_prompt',
        message: 'Prompt failed: network down',
      },
    ]);
  });

  // 【補足】連続して届いたストリーミングチャンクを、欠落・順序入れ替えなしの 1 つの transcript にまとめることを確認する。
  it('coalesces a burst of streamed chunks into one complete ordered transcript', async () => {
    // A burst of buffered SSE events — e.g. the stream catching up after the
    // tab was hidden — must drain into a complete, correctly-ordered
    // transcript even though transcript dispatch is batched onto a macrotask.
    // Regression guard for the batched-dispatch path losing or reordering
    // events.
    // 日本語
    // バッファされた SSE イベントの連続到着（例: タブが非表示だった間のストリームの追い上げ）は、
    // transcript のディスパッチがマクロタスクにバッチ化されていても、完全かつ正しい順序の transcript に
    // 反映されなければならない。バッチ化ディスパッチ経路でイベントが失われたり順序が入れ替わったり
    // しないことを守る回帰テスト。
    const CHUNK_COUNT = 100;
    const burstDrained = createDeferred<void>();
    // Spy on the store factory to record how many events each dispatch
    // receives. Batched dispatch must hand the whole burst to a single reducer
    // pass; a regression to per-event dispatch would surface as many
    // single-event dispatches and fail the batch-size assertion below.
    // 日本語
    // ストアのファクトリをスパイし、各ディスパッチが何件のイベントを受け取ったかを記録する。
    // バッチ化ディスパッチは連続到着の全体を 1 回の reducer 処理に渡さなければならない。
    // イベントごとのディスパッチに退行すると 1 件ずつのディスパッチが多数発生し、下のバッチサイズの assertion で失敗する。
    const sdk = await import('@qwen-code/sdk/daemon');
    const realCreateStore = sdk.createDaemonTranscriptStore;
    const dispatchBatchSizes: number[] = [];
    const createStoreSpy = vi
      .spyOn(sdk, 'createDaemonTranscriptStore')
      .mockImplementation((seed) => {
        const store = realCreateStore(seed);
        const realDispatch = store.dispatch.bind(store);
        store.dispatch = (event) => {
          dispatchBatchSizes.push(Array.isArray(event) ? event.length : 1);
          return realDispatch(event);
        };
        return store;
      });
    const session = createMockSession({
      events: async function* burstEvents(opts: { signal?: AbortSignal } = {}) {
        for (let i = 0; i < CHUNK_COUNT; i += 1) {
          yield {
            id: i + 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: `chunk-${i} ` },
              },
            },
          };
        }
        burstDrained.resolve();
        // Stay alive so the consumer loop does not end (which would flush
        // synchronously) — exercise the batched macrotask flush instead.
        // 日本語
        // 消費ループを終わらせない（終わると同期的に flush される）よう生かしておき、マクロタスクによるバッチ flush の方を検証する。
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await burstDrained.promise;
      await flushPromises();
      await flushTranscriptDispatch();
    });

    const assistant = blocks.find((block) => block.kind === 'assistant');
    const text = (assistant as { text?: string } | undefined)?.text ?? '';
    // No chunk lost, and all in order.
    // チャンクの欠落がなく、すべて順序どおり。
    let lastIndex = -1;
    for (let i = 0; i < CHUNK_COUNT; i += 1) {
      const idx = text.indexOf(`chunk-${i} `);
      expect(idx).toBeGreaterThan(lastIndex);
      lastIndex = idx;
    }
    // The whole burst reached the store in a single dispatch — the coalescing
    // property this fix exists to provide. `toContain` alone would still pass
    // if a regression also emitted redundant per-event dispatches; pin that the
    // burst is the only dispatch (one reducer pass, nothing duplicated).
    // 日本語
    // 連続到着の全体が 1 回のディスパッチでストアに届いた — この修正が提供する「まとめ上げ（coalescing）」の性質。
    // `toContain` だけだと、退行してイベントごとの冗長なディスパッチが追加で起きても通ってしまうので、
    // 連続到着が唯一のディスパッチであること（reducer 1 回、重複なし）を固定する。
    expect(dispatchBatchSizes).toEqual([CHUNK_COUNT]);
    createStoreSpy.mockRestore();
  });

  // 【補足】ディスパッチのバッチ期間内に届いたチャンクが 1 回の反映にまとめられることを確認する。
  it('coalesces streamed chunks arriving within the dispatch window', async () => {
    vi.useFakeTimers();
    const sdk = await import('@qwen-code/sdk/daemon');
    const realCreateStore = sdk.createDaemonTranscriptStore;
    const dispatchBatchSizes: number[] = [];
    const createStoreSpy = vi
      .spyOn(sdk, 'createDaemonTranscriptStore')
      .mockImplementation((seed) => {
        const store = realCreateStore(seed);
        const realDispatch = store.dispatch.bind(store);
        store.dispatch = (event) => {
          dispatchBatchSizes.push(Array.isArray(event) ? event.length : 1);
          return realDispatch(event);
        };
        return store;
      });
    try {
      const firstQueued = createDeferred<void>();
      const secondQueued = createDeferred<void>();
      const event = (id: number, text: string): DaemonEvent => ({
        id,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
          },
        },
      });
      const session = createMockSession({
        events: async function* spacedEvents(
          opts: { signal?: AbortSignal } = {},
        ) {
          yield event(1, 'first ');
          firstQueued.resolve();
          await new Promise((resolve) => setTimeout(resolve, 5));
          yield event(2, 'second');
          secondQueued.resolve();
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        },
      });
      sdkMocks.sessions.push(session);

      await renderWithProvider(null, { autoConnect: true });
      await act(async () => {
        await firstQueued.promise;
        await flushPromises();
        await vi.advanceTimersByTimeAsync(5);
        await secondQueued.promise;
        await flushPromises();
      });
      expect(dispatchBatchSizes).toEqual([]);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(11);
        await flushPromises();
      });
      expect(dispatchBatchSizes).toEqual([2]);
    } finally {
      createStoreSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】アンマウント時、バッファ内の transcript イベントを捨てずに flush することを確認する。
  it('flushes buffered transcript events on unmount instead of dropping them', async () => {
    // The SSE client advances lastSeenEventId as each event is yielded, before
    // the batched dispatch runs. If teardown dropped the pending buffer, a
    // same-session incremental resume would skip those events. The cleanup must
    // flush, not drop — assert a still-buffered event lands in the store on
    // unmount. Fake timers keep the batched macrotask flush from racing the
    // pre-unmount assertion (otherwise the setTimeout(0) sometimes fires first).
    // 日本語
    // SSE クライアントは、バッチ化ディスパッチが走る前、各イベントを yield した時点で lastSeenEventId を進める。
    // 後始末（teardown）が保留中のバッファを捨てると、同一セッションの差分再開でそれらのイベントが飛ばされる。
    // 後始末は捨てずに flush しなければならない — アンマウント時にまだバッファ内のイベントがストアに届くことを確認する。
    // 偽タイマー（fake timers）を使い、マクロタスクのバッチ flush がアンマウント前の assertion と競合しないようにする
    // （そうしないと setTimeout(0) が先に発火することがある）。
    vi.useFakeTimers();
    try {
      const eventBuffered = createDeferred<void>();
      const session = createMockSession({
        events: async function* oneChunkThenIdle(
          opts: { signal?: AbortSignal } = {},
        ) {
          yield {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'buffered-chunk' },
              },
            },
          };
          eventBuffered.resolve();
          // Stay alive so the event sits in the pending buffer (no loop-end
          // flush) until the test unmounts the provider.
          // 日本語
          // （ループ終了時の flush が起きないよう）生かしておき、テストがプロバイダーをアンマウントするまでイベントを保留バッファに留める。
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        },
      });
      sdkMocks.sessions.push(session);
      let store: DaemonTranscriptStore | undefined;
      function Harness() {
        store = useDaemonTranscriptStore();
        return null;
      }

      await renderWithProvider(<Harness />, { autoConnect: true });
      await act(async () => {
        await eventBuffered.promise;
        await flushPromises();
      });

      expect(store).toBeDefined();
      // The macrotask flush has not run (timer not advanced), so the event is
      // still only in the pending buffer.
      // 日本語
      // マクロタスクの flush は（タイマーを進めていないので）まだ走っておらず、イベントは保留バッファの中にだけある。
      expect(
        store?.getSnapshot().blocks.some((block) => block.kind === 'assistant'),
      ).toBe(false);

      await act(async () => {
        root?.unmount();
        root = null;
      });

      // Unmount flushed the buffered event into the store rather than dropping
      // it. flushTranscriptSync runs synchronously, independent of timers.
      // 日本語
      // アンマウントはバッファ内のイベントを捨てずにストアへ flush した。flushTranscriptSync はタイマーに関係なく同期的に動く。
      const assistant = store
        ?.getSnapshot()
        .blocks.find((block) => block.kind === 'assistant') as
        | { text?: string }
        | undefined;
      expect(assistant?.text ?? '').toContain('buffered-chunk');
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】observer モードで、アシスタントの連続チャンクの間に debug イベントが挟まっても、1 つのブロックに保つことを確認する。
  it('keeps an observer assistant burst in one block when a debug event interleaves', async () => {
    // Regression for the batched-dispatch debug guard (ytahdn, PR #7012 review).
    // In observer mode a `debug` event (an unrecognized daemon event)
    // interleaved between two assistant chunks must be filtered so the chunks
    // stay in ONE assistant block. Batching leaves the first chunk in the
    // pending buffer (not yet committed to the store), so the guard must flush
    // before reading `activeAssistantBlockId` — otherwise the debug event is
    // not filtered and splits the assistant block.
    // 日本語
    // バッチ化ディスパッチのデバッグ用ガードの回帰テスト（ytahdn, PR #7012 のレビュー）。
    // observer モードでは、2 つのアシスタントチャンクの間に挟まった `debug` イベント（認識できないデーモンイベント）を
    // 除外し、チャンクを 1 つのアシスタントブロックに保たなければならない。バッチ化により最初のチャンクは
    // 保留バッファに残っている（ストアにまだコミットされていない）ので、ガードは `activeAssistantBlockId` を
    // 読む前に flush しなければならない。そうしないと debug イベントが除外されず、アシスタントブロックが分割される。
    const burstDrained = createDeferred<void>();
    const session = createMockSession({
      events: async function* observerDebugBurst(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'first ' },
            },
          },
        };
        // An unrecognized daemon event normalizes to a `debug` UI event.
        // 認識できないデーモンイベントは `debug` UI イベントに正規化される。
        yield {
          id: 2,
          v: 1,
          type: 'mystery_unrecognized_event',
          data: {
            note: 'should be filtered while an assistant block is active',
          },
        };
        yield {
          id: 3,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'second' },
            },
          },
        };
        burstDrained.resolve();
        // Stay alive so the burst rides the batched macrotask flush rather than
        // a synchronous loop-end flush.
        // 日本語
        // （ループ終了時の同期 flush ではなく）マクロタスクのバッチ flush に乗るよう、生かしておく。
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let diagnostics: readonly DaemonUnrecognizedDiagnostic[] = [];
    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      diagnostics = useDaemonTranscriptState().unrecognizedDiagnostics;
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await burstDrained.promise;
      await flushPromises();
      await flushTranscriptDispatch();
    });

    // One assistant block with both chunks merged, and no debug block splitting
    // it. Without the flush-before-guard fix this is
    // `[assistant("first "), debug, assistant("second")]`.
    // 日本語
    // 両チャンクが結合された 1 つのアシスタントブロックで、間を分割する debug ブロックがない。
    // 「ガード前に flush する」修正がなければ `[assistant("first "), debug, assistant("second")]` になる。
    const assistantBlocks = blocks.filter((b) => b.kind === 'assistant');
    expect(assistantBlocks).toHaveLength(1);
    expect((assistantBlocks[0] as { text?: string }).text).toBe('first second');
    expect(blocks.some((b) => b.kind === 'debug')).toBe(false);
    // The narrowed guard (#8823 review) lets `unrecognized_*` debug events
    // through to the reducer: they route onto the sidechannel instead of
    // `blocks[]`, so they cannot split the burst and must not be dropped
    // before dispatch.
    // 日本語
    // 絞り込まれたガード（#8823 レビュー）は `unrecognized_*` debug イベントを reducer まで通す。
    // それらは `blocks[]` ではなくサイドチャネルへ送られるので連続到着を分割できず、ディスパッチ前に捨ててもいけない。
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toEqual(
      expect.objectContaining({ debugReason: 'unrecognized_event' }),
    );
  });

  // 【補足】malformed_payload（壊れたペイロード）の debug イベントが挟まった場合でも、連続チャンクを 1 つのブロックに保つことを確認する。
  it('keeps the burst in one block when a malformed_payload debug event interleaves', async () => {
    // Sibling of the test above for the stimulus that STILL takes the block
    // path: unrecognized_* diagnostics now route to the sidechannel without
    // `clearActiveText`, so they can no longer discriminate the
    // flush-before-guard fix (#7012) — deleting the guard leaves that test
    // green. `malformed_payload` still appends a status block (with
    // `clearActiveText`), so this interleaved frame splits the assistant
    // burst unless the guard flushes first (#8823 review).
    // 日本語
    // 上のテストの兄弟で、今でもブロック経路を通る入力についてのもの。unrecognized_* の診断は
    // `clearActiveText` なしでサイドチャネルへ送られるようになったので、「ガード前に flush」修正（#7012）の有無を
    // もう判別できない（ガードを消しても上のテストは通ってしまう）。`malformed_payload` は今も
    // （`clearActiveText` 付きで）ステータスブロックを追加するので、ガードが先に flush しない限り、
    // 間に挟まったこのフレームがアシスタントの連続チャンクを分割する（#8823 レビュー）。
    const burstDrained = createDeferred<void>();
    const session = createMockSession({
      events: async function* observerMalformedBurst(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'first ' },
            },
          },
        };
        // An unusable session_update discriminator normalizes to a `debug`
        // UI event with `debugReason: 'malformed_payload'`.
        // 日本語
        // 使えない session_update 判別子は、`debugReason: 'malformed_payload'` 付きの `debug` UI イベントに正規化される。
        yield {
          id: 2,
          v: 1,
          type: 'session_update',
          data: { update: { sessionUpdate: 42 } },
        };
        yield {
          id: 3,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'second' },
            },
          },
        };
        burstDrained.resolve();
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await burstDrained.promise;
      await flushPromises();
      await flushTranscriptDispatch();
    });

    const assistantBlocks = blocks.filter((b) => b.kind === 'assistant');
    expect(assistantBlocks).toHaveLength(1);
    expect((assistantBlocks[0] as { text?: string }).text).toBe('first second');
  });

  // 【補足】シェルコマンドの中断（AbortError）を transcript にエラーとして挿入しないことを確認する。
  it('does not insert abort errors from shell commands into the transcript', async () => {
    const session = createMockSession({
      events: createIdleEvents(),
      shellCommand: vi.fn(async () => {
        throw createAbortError();
      }),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    await act(async () => {
      await expect(
        requireActions(actions).sendShellCommand('echo ok'),
      ).rejects.toMatchObject({ name: 'AbortError' });
    });
    expect(blocks.some((block) => block.kind === 'error')).toBe(false);
  });

  // 【補足】キャンセルによる turn_error は transcript に残すことを確認する。
  it('keeps cancellation turn errors in the transcript', async () => {
    const session = createMockSession({
      events: async function* cancellationTurnErrorEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 11,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'working' },
            },
          },
        };
        yield {
          id: 12,
          v: 1,
          type: 'turn_error',
          data: {
            promptId: 'prompt-1',
            message: 'Request was aborted.',
          },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toEqual([
      expect.objectContaining({
        kind: 'assistant',
        text: 'working',
        streaming: false,
      }),
      expect.objectContaining({
        kind: 'error',
        text: 'Request was aborted.',
        source: 'turn_error',
      }),
    ]);
  });

  // 【補足】プロンプトのキャンセルイベントを transcript ブロックとして公開することを確認する。
  it('exposes prompt cancellation events as transcript blocks', async () => {
    const session = createMockSession({
      events: async function* promptCancelledEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 11,
          v: 1,
          type: 'prompt_cancelled',
          data: {
            sessionId: 'session-1',
            reason: 'user_cancel',
          },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toMatchObject([
      {
        kind: 'prompt_cancelled',
        reason: 'user_cancel',
      },
    ]);
  });

  // 【補足】キャンセルの目印（marker）ブロックを、終端イベントの内容で更新することを確認する。
  it('updates the cancellation marker from the terminal event', async () => {
    sdkMocks.sessions.push(
      createMockSession({
        async *events() {
          yield {
            id: 11,
            v: 1,
            type: 'prompt_cancelled',
            promptId: 'p1',
            data: { sessionId: 'session-1' },
          };
          yield {
            id: 12,
            v: 1,
            type: 'turn_complete',
            promptId: 'p1',
            data: {
              sessionId: 'session-1',
              promptId: 'p1',
              stopReason: 'cancelled',
              promptCancelled: { elapsedMs: 10999, cancelledAt: 12000 },
            },
          };
        },
      }),
    );
    let blocks: readonly DaemonTranscriptBlock[] = [];
    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    expect(blocks).toEqual([
      expect.objectContaining({
        kind: 'prompt_cancelled',
        promptId: 'p1',
        elapsedMs: 10999,
        serverTimestamp: 12000,
      }),
    ]);
  });

  // 【補足】デーモンへの転送に失敗したプロンプトキャンセルは、transcript ブロックに入れないことを確認する。
  it('keeps forward-failed prompt cancellations out of blocks', async () => {
    const session = createMockSession({
      events: async function* forwardFailedPromptCancelledEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 11,
          v: 1,
          type: 'prompt_cancelled',
          data: {
            sessionId: 'session-1',
            reason: 'forward_failed',
          },
        };
        yield {
          id: 12,
          v: 1,
          type: 'turn_error',
          data: {
            sessionId: 'session-1',
            message: '无效的api key',
            code: '-32603',
          },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toEqual([
      expect.objectContaining({
        kind: 'error',
        text: '无效的api key',
        source: 'turn_error',
      }),
    ]);
  });

  // 【補足】再開時（Last-Event-ID あり）に catchingUp（追い上げ中）を立て、replay_complete で解除することを確認する。
  it('exposes catchingUp on resume and clears it on replay_complete', async () => {
    // Resume subscriptions (session carries a Last-Event-ID) get a
    // deterministic catch-up indicator: `catchingUp` arms on connect and
    // clears when the daemon's `replay_complete` sentinel arrives.
    // 日本語
    // 再開の購読（セッションが Last-Event-ID を持つ）には確定的な追い上げ表示がある:
    // `catchingUp` は接続時に立ち、デーモンの `replay_complete` 番兵が届くと解除される。
    const replayDrained = createDeferred<void>();
    const session = createMockSession({
      lastEventId: 5,
      events: async function* resumeThenIdle(
        opts: { signal?: AbortSignal } = {},
      ) {
        // First a replayed history frame, then the sentinel, then idle.
        // まず再送された履歴フレーム、次に番兵、その後はアイドル。
        yield {
          id: 6,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'replayed' },
            },
          },
        };
        yield {
          v: 1,
          type: 'replay_complete',
          data: { replayedCount: 1, lastReplayedEventId: 6 },
        };
        replayDrained.resolve();
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    sdkMocks.sessions.push(session);

    const states: DaemonConnectionState[] = [];
    function Harness() {
      const connection = useDaemonConnection();
      states.push(connection);
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await replayDrained.promise;
      await flushPromises();
    });

    // While catching up we surface catchingUp:true; after replay_complete
    // it clears to a plain connected state.
    // 日本語
    // 追い上げ中は catchingUp:true を見せ、replay_complete の後は単なる connected 状態に戻る。
    expect(states.some((s) => s.status === 'connected' && s.catchingUp)).toBe(
      true,
    );
    const last = states[states.length - 1];
    expect(last?.status).toBe('connected');
    expect(last?.catchingUp).toBeFalsy();
  });

  // 【補足】再開セッションに replay を注入した後に、catchingUp を再び立てないことを確認する。
  it('does not re-arm catchingUp after injecting replay for a resumed session', async () => {
    const session = createMockSession({
      lastEventId: 5,
      replaySnapshot: createTextReplaySnapshot('replayed transcript'),
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(session);

    const states: DaemonConnectionState[] = [];
    let blocks: readonly DaemonTranscriptBlock[] = [];
    function Harness() {
      const connection = useDaemonConnection();
      states.push(connection);
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'replayed transcript' },
    ]);
    expect(states.every((s) => !s.catchingUp)).toBe(true);
    expect(states[states.length - 1]).toMatchObject({
      status: 'connected',
      sessionId: 'session-1',
      catchingUp: undefined,
    });
  });

  // 【補足】新規購読（Last-Event-ID なし）では catchingUp を立てないことを確認する（replay_complete が来ないため）。
  it('never sets catchingUp on a fresh subscription (no Last-Event-ID)', async () => {
    // A first-time attach has no resume cursor → the daemon emits no
    // replay_complete → arming catchingUp would stick forever. The Provider
    // only arms it when session.lastEventId is defined.
    // 日本語
    // 初回の attach には再開カーソルがない → デーモンは replay_complete を送らない → catchingUp を立てると
    // 永遠に残ってしまう。プロバイダーは session.lastEventId が定義されているときだけ立てる。
    const session = createMockSession({
      lastEventId: undefined, // fresh subscribe, live tail （新規購読、ライブの末尾から）
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(session);

    const states: DaemonConnectionState[] = [];
    function Harness() {
      states.push(useDaemonConnection());
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(states.some((s) => s.status === 'connected')).toBe(true);
    expect(states.every((s) => !s.catchingUp)).toBe(true);
  });

  // 【補足】ロードに埋め込まれた成果物（artifact）スナップショットを、replay の注入より前にコミットすることを確認する（順序の検証）。
  it('commits the load-embedded artifact snapshot before the replay injects', async () => {
    // The initial autoConnect session has an empty transcript; the load target
    // carries the embedded snapshot plus a replay that must NOT be injected at
    // the early commit. Ordering is the assertion: a test that only checks the
    // settled connection state passes with the flushSync removed.
    // 日本語
    // 最初の autoConnect セッションの transcript は空。ロード対象は埋め込みスナップショットと、
    // 早期コミット時に注入してはならない replay を持つ。検証の要点は順序である: 確定後の接続状態だけを
    // 見るテストは、flushSync を消しても通ってしまう。
    sdkMocks.sessions.push(
      createMockSession({ sessionId: 'session-1', events: createIdleEvents() }),
      createMockSession({
        sessionId: 'session-2',
        restoredArtifacts: [
          {
            id: 'a1',
            kind: 'link',
            storage: 'external_url',
            source: 'client',
            status: 'available',
            title: 'Early artifact',
            url: 'https://example.com/early',
            retention: 'restorable',
            clientRetained: true,
            createdAt: '2026-09-07T00:00:00.000Z',
            updatedAt: '2026-09-07T00:00:00.000Z',
          },
        ],
        replaySnapshot: createTextReplaySnapshot('replayed transcript'),
        events: createIdleEvents(),
      }),
    );
    const frames: Array<{
      connection: DaemonConnectionState;
      blocks: readonly DaemonTranscriptBlock[];
    }> = [];
    let actions: DaemonSessionActions | undefined;
    function Harness() {
      const connection = useDaemonConnection();
      const blocks = useDaemonTranscriptBlocks();
      frames.push({ connection, blocks });
      actions = useDaemonActions();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await requireActions(actions).loadSession('session-2', {
        workspaceCwd: '/mock-workspace',
        artifactCountHint: 7,
      });
      await flushPromises();
    });

    // The click-time hint rides the optimistic switch, keyed to the target.
    // クリック時のヒントは楽観的な切り替えに乗り、対象セッションをキーにしている。
    const hinted = frames.find(
      (frame) => frame.connection.artifactCountHint !== undefined,
    );
    expect(hinted?.connection.artifactCountHint).toBe(7);
    expect(hinted?.connection.artifactCountHintSessionId).toBe('session-2');

    const early = frames.find(
      (frame) => frame.connection.restoredArtifacts !== undefined,
    );
    expect(early).toBeTruthy();
    expect(early!.connection.sessionId).toBe('session-2');
    expect(early!.connection.restoredArtifactsSessionId).toBe('session-2');
    // Authoritative data landed: the early commit retires the hint.
    // 権威あるデータが届いた: 早期コミットがヒントを退役させる。
    expect(early!.connection.artifactCountHint).toBeUndefined();
    expect(early!.connection.artifactCountHintSessionId).toBeUndefined();
    // The replay has not injected yet at the early commit.
    // 早期コミットの時点では、replay はまだ注入されていない。
    expect(
      early!.blocks.some(
        (block) =>
          block.kind === 'assistant' && block.text === 'replayed transcript',
      ),
    ).toBe(false);
    // …and it injects afterwards.
    // …そしてその後に注入される。
    expect(frames[frames.length - 1]!.blocks).toMatchObject([
      { kind: 'assistant', text: 'replayed transcript' },
    ]);
    expect(
      frames[frames.length - 1]!.connection.artifactCountHint,
    ).toBeUndefined();
  });

  // 【補足】restore に成果物がない場合、成果物キーの早期コミットをしないことを確認する。
  it('does not early-commit the artifact key when the restore has no artifacts', async () => {
    sdkMocks.sessions.push(
      createMockSession({ sessionId: 'session-1', events: createIdleEvents() }),
      createMockSession({
        sessionId: 'session-2',
        replaySnapshot: createTextReplaySnapshot('replayed transcript'),
        events: createIdleEvents(),
      }),
    );
    const frames: Array<{
      connection: DaemonConnectionState;
      blocks: readonly DaemonTranscriptBlock[];
    }> = [];
    let actions: DaemonSessionActions | undefined;
    function Harness() {
      const connection = useDaemonConnection();
      const blocks = useDaemonTranscriptBlocks();
      frames.push({ connection, blocks });
      actions = useDaemonActions();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await requireActions(actions).loadSession('session-2', {
        workspaceCwd: '/mock-workspace',
        artifactCountHint: 7,
      });
      await flushPromises();
    });

    // With no embedded snapshot the early commit must not run: no recorded
    // connection state ever carries restoredArtifacts.
    // 日本語
    // 埋め込みスナップショットがない場合、早期コミットは走ってはならない: 記録されたどの接続状態にも restoredArtifacts は載らない。
    expect(
      frames.every((frame) => frame.connection.restoredArtifacts === undefined),
    ).toBe(true);
    // The hint bridges the whole load window when no early commit runs, and
    // the attach retires it once the session is bound.
    // 日本語
    // 早期コミットが走らないとき、ヒントはロード期間全体を橋渡しし、セッションが結び付いた時点で attach がそれを退役させる。
    expect(
      frames.some(
        (frame) =>
          frame.connection.sessionId === 'session-2' &&
          frame.connection.artifactCountHint === 7,
      ),
    ).toBe(true);
    expect(
      frames[frames.length - 1]!.connection.artifactCountHint,
    ).toBeUndefined();
    expect(
      frames[frames.length - 1]!.connection.artifactCountHintSessionId,
    ).toBeUndefined();
    expect(frames[frames.length - 1]!.blocks).toMatchObject([
      { kind: 'assistant', text: 'replayed transcript' },
    ]);
    // Ordering, not field absence: the attach update legitimately sets the key
    // alongside an undefined snapshot, but only AFTER the replay injects. With
    // the guard relaxed to `true`, flushSync would commit sessionId + key for
    // session-2 in its own synchronous render before the store is reset, i.e.
    // a frame carrying both before the replayed transcript appears.
    // 日本語
    // フィールドの有無ではなく順序を見る: attach の更新は正当にキーを（未定義のスナップショットと共に）設定するが、
    // それは replay の注入「後」だけである。ガードを `true` に緩めると、flushSync がストアのリセット前に
    // session-2 の sessionId とキーを単独の同期レンダーでコミットしてしまう。つまり replay された transcript が
    // 出る前に、両方を持つフレームが現れてしまう。
    const replayIdx = frames.findIndex((frame) =>
      frame.blocks.some(
        (block) =>
          block.kind === 'assistant' && block.text === 'replayed transcript',
      ),
    );
    expect(replayIdx).toBeGreaterThan(-1);
    expect(
      frames
        .slice(0, replayIdx)
        .some(
          (frame) =>
            frame.connection.sessionId === 'session-2' &&
            frame.connection.restoredArtifactsSessionId === 'session-2',
        ),
    ).toBe(false);
  });

  // 【補足】再接続で別のセッションが attach された場合、プロンプト状態と transcript をクリアすることを確認する。
  it('clears prompt state and transcript when reconnect attaches a different session', async () => {
    const firstEvents = createClosableEvents();
    const firstSession = createMockSession({
      sessionId: 'session-a',
      submitPrompt: vi.fn(
        (_req: unknown, signal?: AbortSignal) =>
          new Promise<NonBlockingPromptAccepted>((_resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => reject(createAbortError()),
              { once: true },
            );
          }),
      ),
      events: async function* missingSessionEvents() {
        await firstEvents.closed.promise;
        yield* [];
        throw Object.assign(new Error('missing session'), { status: 404 });
      },
    });
    const secondTurnComplete = createDeferred<void>();
    const secondSession = createMockSession({
      sessionId: 'session-b',
      submitPrompt: vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 10,
      })),
      events: createTurnCompleteEvents(secondTurnComplete),
    });
    sdkMocks.sessions.push(firstSession, secondSession);
    let actions: DaemonUiSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    const providerActions = requireActions(actions);

    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('old prompt');
      await flushPromises();
    });
    expect(blocks).toMatchObject([{ kind: 'user', text: 'old prompt' }]);

    firstEvents.close();
    await act(async () => {
      await wait(20);
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'disconnected',
      error: 'missing session',
    });
    expect(connection?.missingSession).not.toBe(true);
    expect(connection?.sessionId).toBeUndefined();
    const abortedPrompt = promptResult;
    if (!abortedPrompt) throw new Error('prompt was not started');
    await expect(abortedPrompt).resolves.toEqual({ stopReason: 'cancelled' });

    await act(async () => {
      await expect(providerActions.sendPrompt('new prompt')).rejects.toThrow(
        'Daemon session is not connected',
      );
    });
    expect(secondSession.submitPrompt).not.toHaveBeenCalled();
  });

  // 【補足】通常の SSE ストリーム終了の後は、同じセッションクライアントを再利用して再購読することを確認する（フルリロードしない）。
  it('reuses the same session client after a normal SSE stream end', async () => {
    const events = vi.fn(async function* reusableEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      if (events.mock.calls.length === 1) {
        const event: DaemonEvent = {
          id: 5,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'hello' },
            },
          },
        };
        yield event;
        return;
      }
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) {
          resolve();
          return;
        }
        opts.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
      yield* [];
    });
    const session = createMockSession({ events });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(5);
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    expect(events).toHaveBeenCalledTimes(2);
    expect(events.mock.calls[1]?.[0]).toMatchObject({
      sseConnectReason: 'stream_end',
    });
    expect(connection?.error).toBeUndefined();
    expect(blocks).toMatchObject([{ kind: 'assistant', text: 'hello' }]);
  });

  // 【補足】summary transcript モードでは、ライブと圧縮 replay の両方を summary 形式で要求することを確認する。
  it('requests summary live and compacted replay for summary transcript mode', async () => {
    sdkMocks.sessions.push(createMockSession());

    await renderWithProvider(null, {
      autoConnect: true,
      subagentTranscriptMode: 'summary',
    });
    await act(async () => {
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      expect.objectContaining({
        liveReplayMode: 'summary',
        compactedReplayMode: 'summary',
      }),
      expect.any(String),
    );
  });

  // 【補足】通常のストリーム終了後の再購読で、replay スナップショットを再度注入しない（二重表示しない）ことを確認する。
  it('does not inject replay snapshot again after a normal SSE stream end', async () => {
    const events = vi.fn(async function* replayThenReusableEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      if (events.mock.calls.length === 1) {
        return;
      }
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) {
          resolve();
          return;
        }
        opts.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
      yield* [];
    });
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            originatorClientId: 'client-1',
            data: {
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'replayed prompt' },
              },
            },
          },
          {
            id: 2,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'replayed answer' },
              },
            },
          },
          {
            id: 3,
            v: 1,
            type: 'turn_complete',
            data: { stopReason: 'end_turn' },
          },
        ],
        liveJournal: [],
      },
      events,
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(5);
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    expect(events).toHaveBeenCalledTimes(2);
    expect(blocks.filter((block) => block.kind === 'user')).toHaveLength(1);
    expect(blocks.filter((block) => block.kind === 'assistant')).toHaveLength(
      1,
    );
    expect(blocks).toMatchObject([
      { kind: 'user', text: 'replayed prompt' },
      { kind: 'assistant', text: 'replayed answer', streaming: false },
    ]);
  });

  // 【補足】初回のセッションロードで replay スナップショットを transcript に注入することを確認する。
  it('injects replay snapshot on initial session load', async () => {
    const sdk = await import('@qwen-code/sdk/daemon');
    const realCreateStore = sdk.createDaemonTranscriptStore;
    const replayDispatchBatchSizes: number[] = [];
    // The first store created is the provider's main store; every later
    // store in this flow is the replay rebuild store (replay now rebuilds
    // under the same maxBlocks cap, so the seed no longer identifies it).
    // 日本語
    // 最初に作られたストアはプロバイダーのメインストア。この流れで後から作られるストアはすべて replay 再構築用のストア
    // （replay は今では同じ maxBlocks 上限で再構築されるので、初期値ではもう区別できない）。
    let createStoreCalls = 0;
    const createStoreSpy = vi
      .spyOn(sdk, 'createDaemonTranscriptStore')
      .mockImplementation((seed) => {
        const store = realCreateStore(seed);
        createStoreCalls += 1;
        if (createStoreCalls > 1) {
          const realDispatch = store.dispatch.bind(store);
          store.dispatch = (event) => {
            replayDispatchBatchSizes.push(
              Array.isArray(event) ? event.length : 1,
            );
            return realDispatch(event);
          };
        }
        return store;
      });
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'initial replay' },
              },
            },
          },
          {
            id: 2,
            v: 1,
            type: 'turn_complete',
            data: { stopReason: 'end_turn' },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'initial replay', streaming: false },
    ]);
    expect(replayDispatchBatchSizes).toEqual([2]);
    createStoreSpy.mockRestore();
  });

  // 【補足】上限付きの replay 切り詰め情報をページングに使い、スコープを誤って隠さないことを確認する。
  it.each([
    [undefined, false],
    ['future_scope', true],
  ] as const)(
    'uses bounded replay truncation for pagination without hiding scope %s incorrectly',
    async (scope, markerVisible) => {
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: ['session_transcript_pagination'],
      });
      const session = createMockSession({
        replaySnapshot: {
          compactedReplay: [
            {
              v: 1,
              type: 'history_truncated',
              data: {
                reason: 'replay_window_exceeded',
                ...(scope ? { scope } : {}),
                truncatedEvents: 4,
                retainedEvents: 2,
                maxBytes: 512,
                fullTranscriptAvailable: true,
              },
            },
            {
              id: 5,
              v: 1,
              type: 'session_update',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'retained replay' },
                  _meta: { 'qwen.session.recordId': 'record-retained' },
                },
              },
            },
          ],
          liveJournal: [],
        },
      });
      sdkMocks.sessions.push(session);
      sdkMocks.getSessionTranscriptPage.mockResolvedValue({
        v: 1,
        sessionId: session.sessionId,
        events: [],
        hasMore: false,
      });
      let blocks: readonly DaemonTranscriptBlock[] = [];
      let awaitingResync = false;
      let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

      function Harness() {
        blocks = useDaemonTranscriptBlocks();
        awaitingResync = useDaemonTranscriptState().awaitingResync;
        history = useDaemonTranscriptHistory();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
        historyPageSize: 25,
      });
      await act(async () => {
        await flushPromises();
      });

      expect(awaitingResync).toBe(false);
      expect(blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'assistant',
            text: 'retained replay',
          }),
        ]),
      );
      expect(
        blocks.some(
          (block) =>
            block.kind === 'status' && block.source === 'history_truncated',
        ),
      ).toBe(markerVisible);
      expect(history?.hasMore).toBe(true);
      await act(async () => history?.loadMore());
      expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledWith(
        session.sessionId,
        {
          beforeRecordId: 'record-retained',
          limit: 25,
          clientId: session.clientId,
        },
      );
    },
  );

  // 【補足】同一セッションの再接続をまたいで、replay から導いたページング状態を保持することを確認する。
  it('keeps replay-derived pagination state across a same-session reconnect', async () => {
    // Regression coverage: once consumeReplaySnapshot() releases the
    // snapshot, a same-session reconnect (stream-end resubscribe) recomputes
    // the history inputs empty — firstPersistedRecordId degrades to
    // historyAnchorRecordId and replayHistoryWasTruncated to false. The
    // history state the original injection initialized (hasMore /
    // beforeRecordId derived from the replay window) must survive instead of
    // being clobbered with the degraded recomputation, which would make
    // older history unloadable until a page reload.
    // 日本語
    // 回帰テスト: consumeReplaySnapshot() がスナップショットを手放した後、同一セッションの再接続
    // （ストリーム終了による再購読）では履歴の入力が空として再計算される — firstPersistedRecordId は
    // historyAnchorRecordId に、replayHistoryWasTruncated は false に劣化する。元の注入で初期化された
    // 履歴状態（replay の範囲から導いた hasMore / beforeRecordId）は、劣化した再計算で上書きされずに
    // 残らなければならない。上書きされると、ページを再読み込みするまで古い履歴を読み込めなくなる。
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const events = vi.fn(async function* endOnceThenIdle(
      opts: { signal?: AbortSignal } = {},
    ) {
      if (events.mock.calls.length === 1) {
        return;
      }
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) {
          resolve();
          return;
        }
        opts.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
      yield* [];
    });
    const session = createMockSession({
      sessionId: 'session-pagination-reconnect',
      // historyHasMore / historyAnchorRecordId stay at their defaults
      // (false / undefined): pagination state derives solely from the replay
      // window, so a clobbering recomputation would drop both.
      // 日本語
      // historyHasMore / historyAnchorRecordId は既定値（false / undefined）のまま:
      // ページング状態は replay の範囲だけから導かれるので、上書きする再計算が起きると両方とも失われる。
      replaySnapshot: {
        compactedReplay: [
          {
            v: 1,
            type: 'history_truncated',
            data: {
              reason: 'replay_window_exceeded',
              truncatedEvents: 4,
              retainedEvents: 2,
              maxBytes: 512,
              fullTranscriptAvailable: true,
            },
          },
          {
            id: 5,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'retained replay' },
                _meta: { 'qwen.session.recordId': 'record-retained' },
              },
            },
          },
        ],
        liveJournal: [],
      },
      events,
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [],
      hasMore: false,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
      historyPageSize: 25,
    });
    await act(async () => {
      await wait(5);
      await flushPromises();
    });

    // The stream ended once and the provider resubscribed the same session...
    // ストリームが一度終了し、プロバイダーは同じセッションに再購読した...
    expect(events).toHaveBeenCalledTimes(2);
    expect(events.mock.calls[1]?.[0]).toMatchObject({
      sseConnectReason: 'stream_end',
    });
    // ...and the pagination state initialized by the replay injection
    // survives the reconnect even though the snapshot was consumed.
    // 日本語
    // ...そして replay 注入で初期化されたページング状態は、スナップショットが消費済みでも再接続をまたいで残る。
    expect(history?.hasMore).toBe(true);
    await act(async () => history?.loadMore());
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledWith(
      session.sessionId,
      {
        beforeRecordId: 'record-retained',
        limit: 25,
        clientId: session.clientId,
      },
    );
  });

  // 【補足】ページングで得た履歴由来の未認識診断（unrecognized diagnostics）を、ブロックではなくサイドチャネルに保持することを確認する（#8823）。
  it('keeps history-sourced unrecognized diagnostics on the sidechannel when paging (#8823)', async () => {
    // A session recorded by a newer daemon is exactly the forward-compat
    // case the sidechannel exists for: unknown persisted session_update
    // kinds normalize to `unrecognized_session_update` debug events in the
    // throwaway history store, and applyTranscriptHistory must merge them
    // onto the live store instead of dropping them.
    // 日本語
    // 新しいバージョンのデーモンが記録したセッションは、まさにサイドチャネルが存在する理由である
    // 前方互換（forward-compat）のケース。未知の永続化済み session_update 種別は、使い捨ての履歴ストアで
    // `unrecognized_session_update` debug イベントに正規化され、applyTranscriptHistory はそれを捨てずに
    // ライブのストアへ統合しなければならない。
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            v: 1,
            type: 'history_truncated',
            data: {
              reason: 'replay_window_exceeded',
              truncatedEvents: 4,
              retainedEvents: 1,
              maxBytes: 512,
              fullTranscriptAvailable: true,
            },
          },
          {
            id: 5,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'retained tail' },
                _meta: {
                  'qwen.session.recordId': 'record-retained',
                  qwenTranscript: { sourceRecordIds: ['record-retained'] },
                },
              },
            },
          },
        ],
        liveJournal: [],
      },
      events: async function* liveDiagnostics(
        opts: { signal?: AbortSignal } = {},
      ) {
        // LIMIT-2 live events so the post-merge total (live + the two
        // fresh history entries, the overlap deduped away) lands exactly
        // on the cap without newest-wins eviction.
        // 日本語
        // ライブイベントを LIMIT-2 件にして、統合後の合計（ライブ + 新しい履歴 2 件、重なりは重複排除）が
        // 新しいもの優先の追い出し（eviction）なしにちょうど上限に達するようにする。
        for (
          let index = 0;
          index < UNRECOGNIZED_DIAGNOSTICS_LIMIT - 2;
          index++
        ) {
          if (index === 0) {
            yield {
              id: 100,
              v: 1,
              type: 'session_update',
              data: {
                update: {
                  sessionUpdate: 'mystery_kind_from_newer_daemon_overlap',
                  // Production replay frames stamp BOTH keys (acp-bridge
                  // buildUpdateMeta); the normalizer's dedupe reads
                  // qwenTranscript.sourceRecordIds.
                  // 日本語
                  // 本番の replay フレームは両方のキーを付与する（acp-bridge の buildUpdateMeta）。
                  // 正規化処理の重複排除は qwenTranscript.sourceRecordIds を読む。
                  _meta: {
                    'qwen.session.recordId': 'record-overlap',
                    qwenTranscript: { sourceRecordIds: ['record-overlap'] },
                  },
                },
              },
            };
            continue;
          }
          yield {
            id: 100 + index,
            v: 1,
            type: `mystery_live_event_${index}`,
            data: { label: `live-${index}` },
          };
        }
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [
        ...[1, 2].map((id) => ({
          id,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: `mystery_kind_from_newer_daemon_${id}`,
              _meta: {
                'qwen.session.recordId': `record-old-${id}`,
                qwenTranscript: { sourceRecordIds: [`record-old-${id}`] },
              },
            },
          },
        })),
        {
          id: 5,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'mystery_kind_from_newer_daemon_overlap',
              _meta: {
                'qwen.session.recordId': 'record-overlap',
                qwenTranscript: { sourceRecordIds: ['record-overlap'] },
              },
            },
          },
        },
      ],
      hasMore: false,
    });
    let diagnostics: readonly DaemonUnrecognizedDiagnostic[] = [];
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      diagnostics = useDaemonTranscriptState().unrecognizedDiagnostics;
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
      historyPageSize: 25,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(history?.hasMore).toBe(true);
    await vi.waitFor(() =>
      expect(diagnostics).toHaveLength(UNRECOGNIZED_DIAGNOSTICS_LIMIT - 2),
    );

    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });

    // Merge order: history entries first (older), then the live ones; the
    // page's duplicate of the live overlap record is deduped away, so the
    // two fresh history entries plus the live stream land exactly on the
    // cap.
    // 日本語
    // 統合の順序: 履歴（古い方）が先、ライブが後。ページ内のライブと重なるレコードの重複は排除されるので、
    // 新しい履歴 2 件とライブストリームでちょうど上限に達する。
    expect(diagnostics).toHaveLength(UNRECOGNIZED_DIAGNOSTICS_LIMIT);
    expect(diagnostics[0]).toEqual(
      expect.objectContaining({
        debugReason: 'unrecognized_session_update',
        sourceRecordIds: ['record-old-1'],
      }),
    );
    expect(diagnostics[1]).toEqual(
      expect.objectContaining({
        debugReason: 'unrecognized_session_update',
        sourceRecordIds: ['record-old-2'],
      }),
    );
    expect(diagnostics[2]).toEqual(
      expect.objectContaining({
        debugReason: 'unrecognized_session_update',
        sourceRecordIds: ['record-overlap'],
      }),
    );
    expect(
      diagnostics.filter((entry) =>
        entry.sourceRecordIds?.includes('record-overlap'),
      ),
    ).toHaveLength(1);
    expect(
      diagnostics.filter((entry) =>
        entry.sourceRecordIds?.includes('record-old-1'),
      ),
    ).toHaveLength(1);
    expect(diagnostics[3]).toEqual(
      expect.objectContaining({ debugReason: 'unrecognized_event' }),
    );
  });

  // 【補足】session_update に recordId がない場合、history_truncated マーカーの recordId をページングのアンカーに使うことを確認する。
  it('uses history_truncated marker recordId as pagination anchor when session_updates lack one', async () => {
    // Regression coverage: a live-journal truncation during a single long
    // in-flight turn can leave the retained window with no
    // `session_update` carrying a `qwen.session.recordId`. The daemon's
    // compaction engine now stamps the last-seen recordId on the
    // `history_truncated` marker itself; the client must fall back to
    // that anchor so `loadMore()` keeps working instead of rendering the
    // banner with no recovery path.
    // 日本語
    // 回帰テスト: 1 つの長い進行中ターンの最中に live-journal が切り詰められると、保持範囲に
    // `qwen.session.recordId` を持つ `session_update` が 1 つも残らないことがある。デーモンの圧縮エンジンは
    // 最後に見た recordId を `history_truncated` マーカー自体に付与するようになったので、クライアントは
    // そのアンカーにフォールバックし、復旧手段のないバナーを出すのではなく `loadMore()` が動き続けるようにしなければならない。
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [],
        liveJournal: [
          {
            v: 1,
            type: 'history_truncated',
            data: {
              reason: 'replay_window_exceeded',
              scope: 'live_journal',
              truncatedEvents: 7602,
              retainedEvents: 10000,
              maxBytes: 8 * 1024 * 1024,
              maxEvents: 10000,
              fullTranscriptAvailable: true,
              recordId: 'record-anchor',
            },
          },
          {
            id: 9001,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'streaming chunk 1' },
              },
            },
          },
          {
            id: 9002,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'streaming chunk 2' },
              },
            },
          },
        ],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [],
      hasMore: false,
    });
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await flushPromises();
    });

    // Live journal loss stays visible even when persisted history can page.
    // 永続化された履歴をページングできる場合でも、live journal の欠損は見える状態に保つ。
    expect(history?.hasMore).toBe(true);
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'status',
          text: expect.stringContaining('History truncated'),
        }),
      ]),
    );
    await act(async () => history?.loadMore());
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledWith(
      session.sessionId,
      {
        beforeRecordId: 'record-anchor',
        limit: 25,
        clientId: session.clientId,
      },
    );
  });

  // 【補足】ページングのアンカーには、マーカーの recordId より session_update の recordId を優先することを確認する。
  it('prefers session_update recordId over marker recordId for pagination anchor', async () => {
    // Critical regression: when the retained window has session_updates
    // carrying an earlier recordId than the marker's stamped anchor, the
    // client must use the session_update's recordId — otherwise
    // `beforeRecordId` re-fetches records already displayed.
    // 日本語
    // 重大な回帰: 保持範囲に、マーカーのアンカーより前の recordId を持つ session_update がある場合、
    // クライアントは session_update の recordId を使わなければならない。そうしないと `beforeRecordId` が
    // すでに表示済みのレコードを再取得してしまう。
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [],
        liveJournal: [
          {
            v: 1,
            type: 'history_truncated',
            data: {
              reason: 'replay_window_exceeded',
              scope: 'live_journal',
              truncatedEvents: 100,
              retainedEvents: 3,
              maxBytes: 8 * 1024 * 1024,
              maxEvents: 10000,
              fullTranscriptAvailable: true,
              recordId: 'record-recent',
            },
          },
          {
            id: 9001,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'earlier turn' },
                _meta: { 'qwen.session.recordId': 'record-earlier' },
              },
            },
          },
          {
            id: 9002,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'streaming chunk' },
              },
            },
          },
        ],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [],
      hasMore: false,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(history?.hasMore).toBe(true);
    await act(async () => history?.loadMore());
    // Uses the session_update's earlier recordId, NOT the marker's.
    // マーカーのものではなく、session_update のより前の recordId を使う。
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledWith(
      session.sessionId,
      {
        beforeRecordId: 'record-earlier',
        limit: 25,
        clientId: session.clientId,
      },
    );
  });

  // 【補足】ページングのアンカーがない場合は、上限付き replay の切り詰め表示（バナー）を描画することを確認する。
  it('renders bounded replay truncation when no pagination anchor is available', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            v: 1,
            type: 'history_truncated',
            data: {
              reason: 'replay_window_exceeded',
              truncatedEvents: 4,
              retainedEvents: 1,
              maxBytes: 512,
              fullTranscriptAvailable: true,
            },
          },
          {
            id: 5,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'retained replay' },
              },
            },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(history?.hasMore).toBe(false);
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'status',
          text: expect.stringContaining('History truncated'),
        }),
      ]),
    );
  });

  // 【補足】マーカーにも session_update にも recordId がない場合、デーモンの historyAnchorRecordId を使うことを確認する。
  it('uses daemon historyAnchorRecordId when neither marker nor session_updates carry a recordId', async () => {
    // Regression for the live-session case: an in-flight turn caps the
    // journal before any turn boundary fires, so the retained window has
    // no recordId-bearing session_update AND the marker ships without
    // one (recordId is only stamped during transcript replay, never on
    // the live stream). The daemon backfills `historyAnchorRecordId`
    // from the persisted transcript; the client must use it as the
    // pagination anchor so loadMore keeps working.
    // 日本語
    // ライブセッションのケースの回帰テスト: 進行中のターンがターン境界の前に journal を上限まで埋めるため、
    // 保持範囲には recordId 付きの session_update がなく、マーカーにも recordId がない
    // （recordId は transcript replay 中にだけ付与され、ライブストリームには付かない）。デーモンは永続化された
    // transcript から `historyAnchorRecordId` を補うので、クライアントはそれをページングのアンカーとして使い、loadMore を動かし続けなければならない。
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const session = createMockSession({
      historyAnchorRecordId: 'record-daemon-anchor',
      replaySnapshot: {
        compactedReplay: [],
        liveJournal: [
          {
            v: 1,
            type: 'history_truncated',
            data: {
              reason: 'replay_window_exceeded',
              scope: 'live_journal',
              truncatedEvents: 1259,
              retainedEvents: 10000,
              maxBytes: 8 * 1024 * 1024,
              maxEvents: 10000,
              fullTranscriptAvailable: true,
            },
          },
          {
            id: 9001,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'streaming chunk' },
              },
            },
          },
        ],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [],
      hasMore: false,
    });
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await flushPromises();
    });

    // Live journal loss stays visible even when the daemon supplied an anchor.
    // デーモンがアンカーを提供した場合でも、live journal の欠損は見える状態に保つ。
    expect(history?.hasMore).toBe(true);
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'status',
          text: expect.stringContaining('History truncated'),
        }),
      ]),
    );
    await act(async () => history?.loadMore());
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledWith(
      session.sessionId,
      {
        beforeRecordId: 'record-daemon-anchor',
        limit: 25,
        clientId: session.clientId,
      },
    );
  });

  // 【補足】live journal が切り詰められたターンに対し、一致する終端イベントが届いたら修復（再取得）することを確認する。
  it.each([
    ['complete', 'turn_complete', 'end_turn'],
    ['cancelled', 'turn_complete', 'cancelled'],
    ['error', 'turn_error', undefined],
  ] as const)(
    'repairs a truncated live turn after a matching %s terminal',
    async (_label, terminalType, stopReason) => {
      clearSidechannelMidTurnInjected();
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: ['session_transcript_pagination'],
      });
      const terminalGate = createDeferred<void>();
      const localPromptAcceptance = createDeferred<NonBlockingPromptAccepted>();
      const terminalEvent: DaemonEvent = {
        id: 11,
        v: 1,
        type: terminalType,
        promptId: 'prompt-live',
        data:
          terminalType === 'turn_complete'
            ? { promptId: 'prompt-live', stopReason }
            : { promptId: 'prompt-live', message: 'model failed' },
      };
      const observedMidTurnEvent: DaemonEvent = {
        id: 10,
        v: 1,
        type: 'mid_turn_message_injected',
        promptId: 'prompt-live',
        originatorClientId: 'client-live',
        data: {
          sessionId: 'session-live-repair',
          messages: ['observed queued message'],
          messageIds: ['observed-message'],
        },
      };
      const followupUserEvent: DaemonEvent = {
        id: 12,
        v: 1,
        type: 'session_update',
        promptId: 'prompt-next',
        data: {
          update: {
            sessionUpdate: 'user_message_chunk',
            content: {
              type: 'text',
              text: 'follow-up created during reload',
            },
          },
        },
      };
      const metadataEvent: DaemonEvent = {
        id: 13,
        v: 1,
        type: 'session_metadata_updated',
        promptId: 'prompt-next',
        data: {
          sessionId: 'session-live-repair',
          displayName: 'Updated during repair',
        },
      };
      const prefix: DaemonEvent[] = [
        {
          id: 1,
          v: 1,
          type: 'session_update',
          promptId: 'prompt-old',
          data: {
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'older prompt' },
              _meta: { 'qwen.session.recordId': 'record-old' },
            },
          },
        },
        {
          id: 2,
          v: 1,
          type: 'session_update',
          promptId: 'prompt-old',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'older answer' },
            },
          },
        },
        {
          id: 3,
          v: 1,
          type: 'turn_complete',
          promptId: 'prompt-old',
          data: { promptId: 'prompt-old', stopReason: 'end_turn' },
        },
      ];
      const initialSession = createMockSession({
        sessionId: 'session-live-repair',
        hasActivePrompt: true,
        historyHasMore: true,
        lastEventId: 9,
        replaySnapshot: {
          compactedReplay: prefix,
          liveJournal: [
            {
              v: 1,
              type: 'history_truncated',
              promptId: 'prompt-live',
              data: {
                reason: 'replay_window_exceeded',
                scope: 'live_journal',
                truncatedEvents: 8,
                retainedEvents: 1,
                maxBytes: 1024,
                maxEvents: 1,
                fullTranscriptAvailable: true,
                recordId: 'record-old',
              },
            },
            {
              id: 8,
              v: 1,
              type: 'memory_changed',
              promptId: 'prompt-live',
              data: {
                scope: 'workspace',
                filePath: '/mock-workspace/QWEN.md',
                mode: 'append',
                bytesWritten: 12,
              },
            },
            {
              id: 9,
              v: 1,
              type: 'session_update',
              promptId: 'prompt-live',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'partial tail' },
                },
              },
            },
          ],
        },
        events: async function* terminalEvents(
          options: { signal?: AbortSignal } = {},
        ) {
          await Promise.race([
            terminalGate.promise,
            new Promise<void>((resolve) =>
              options.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              }),
            ),
          ]);
          if (options.signal?.aborted) return;
          yield observedMidTurnEvent;
          yield terminalEvent;
          await new Promise<void>((resolve) =>
            options.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          );
        },
        submitPrompt: vi.fn(() => localPromptAcceptance.promise),
        supportedCommands: vi.fn(async () => {
          throw new Error('commands unavailable');
        }),
      });
      const targetTurn: DaemonEvent[] = [
        {
          id: 4,
          v: 1,
          type: 'session_update',
          promptId: 'prompt-live',
          data: {
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'long prompt' },
            },
          },
        },
        {
          id: 5,
          v: 1,
          type: 'session_update',
          promptId: 'prompt-live',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `complete ${_label} answer` },
            },
          },
        },
        {
          id: 6,
          v: 1,
          type: 'mid_turn_message_injected',
          promptId: 'prompt-live',
          originatorClientId: 'client-live',
          data: {
            sessionId: 'session-live-repair',
            messages: ['evicted queued message'],
            messageIds: ['evicted-message'],
          },
        },
        {
          id: 8,
          v: 1,
          type: 'memory_changed',
          promptId: 'prompt-live',
          data: {
            scope: 'workspace',
            filePath: '/mock-workspace/QWEN.md',
            mode: 'append',
            bytesWritten: 12,
          },
        },
        observedMidTurnEvent,
        terminalEvent,
      ];
      const repairedSession = createMockSession({
        sessionId: 'session-live-repair',
        hasActivePrompt: true,
        lastEventId: 13,
        replaySnapshot: {
          compactedReplay: [...prefix, ...targetTurn],
          liveJournal: [followupUserEvent, metadataEvent],
        },
        supportedCommands: vi.fn(async () => {
          throw new Error('commands unavailable');
        }),
      });
      sdkMocks.sessions.push(initialSession, repairedSession);
      const historyPageGate = createDeferred<unknown>();
      const historyPage = {
        v: 1,
        sessionId: initialSession.sessionId,
        events: [
          {
            id: 0,
            v: 1,
            type: 'session_update',
            promptId: 'prompt-earliest',
            data: {
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'earliest loaded prompt' },
                _meta: { 'qwen.session.recordId': 'record-earliest' },
              },
            },
          },
        ],
        hasMore: true,
      };
      sdkMocks.getSessionTranscriptPage.mockReturnValue(
        historyPageGate.promise,
      );
      let blocks: readonly DaemonTranscriptBlock[] = [];
      let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
      let signals: DaemonWorkspaceEventSignals | undefined;
      let connection: DaemonConnectionState | undefined;
      let actions: DaemonSessionActions | undefined;

      function Harness() {
        blocks = useDaemonTranscriptBlocks();
        history = useDaemonTranscriptHistory();
        signals = useDaemonWorkspaceEventSignals();
        connection = useDaemonConnection();
        actions = useDaemonActions();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        historyPageSize: 25,
        loadWarnings: { commands: 'Commands are temporarily unavailable.' },
      });
      await act(async () => flushPromises());
      expect(blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'status',
            source: 'history_truncated',
          }),
        ]),
      );
      const prefixBlockId = blocks.find(
        (block) => block.kind === 'user' && block.text === 'older prompt',
      )?.id;
      let historyLoad: Promise<void> | undefined;
      await act(async () => {
        historyLoad = history?.loadMore();
        await flushPromises();
      });
      expect(historyLoad).toBeDefined();
      expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledOnce();

      await act(async () => {
        terminalGate.resolve();
        await flushPromises();
      });
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
      let localPrompt: Promise<unknown> | undefined;
      if (_label === 'complete') {
        await act(async () => {
          localPrompt = requireActions(actions).sendPrompt(
            'next local prompt',
            { optimisticUserMessage: false },
          );
          await vi.waitFor(() =>
            expect(initialSession.submitPrompt).toHaveBeenCalledOnce(),
          );
        });
      }

      await act(async () => {
        historyPageGate.resolve(historyPage);
        await historyLoad;
        await flushPromises();
      });
      const loadedHistoryBlockId = blocks.find(
        (block) =>
          block.kind === 'user' && block.text === 'earliest loaded prompt',
      )?.id;
      expect(loadedHistoryBlockId).toBeDefined();
      if (_label === 'complete') {
        expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
        await act(async () => {
          localPromptAcceptance.reject(new Error('next prompt rejected'));
          await expect(localPrompt).rejects.toThrow('next prompt rejected');
          await flushPromises();
        });
      }

      await act(async () => {
        await vi.waitFor(() =>
          expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(
            2,
          ),
        );
        await vi.waitFor(() =>
          expect(JSON.stringify(blocks)).toContain(`complete ${_label} answer`),
        );
        await flushPromises();
      });

      expect(
        blocks.find(
          (block) => block.kind === 'user' && block.text === 'older prompt',
        )?.id,
      ).toBe(prefixBlockId);
      expect(
        blocks.find(
          (block) =>
            block.kind === 'user' && block.text === 'earliest loaded prompt',
        )?.id,
      ).toBe(loadedHistoryBlockId);
      expect(history?.hasMore).toBe(true);
      expect(signals?.memoryVersion).toBe(1);
      expect(connection?.displayName).toBe('Updated during repair');
      expect(JSON.stringify(blocks)).not.toContain('partial tail');
      expect(JSON.stringify(blocks)).toContain(
        'follow-up created during reload',
      );
      expect(
        blocks.filter(
          (block) =>
            block.kind === 'assistant' &&
            block.text === `complete ${_label} answer`,
        ),
      ).toHaveLength(1);
      expect(blocks).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ source: 'history_truncated' }),
        ]),
      );
      expect(
        blocks.filter(
          (block) =>
            block.kind === 'status' &&
            block.text === 'Commands are temporarily unavailable.',
        ),
      ).toHaveLength(1);
      expect(
        sdkMocks.MockDaemonSessionClient.load.mock.calls[1]?.[2],
      ).not.toHaveProperty('historyPageSize');
      expect(initialSession.prompt).not.toHaveBeenCalled();
      expect(repairedSession.prompt).not.toHaveBeenCalled();
      const midTurnInjected = getSidechannelMidTurnInjected();
      clearSidechannelMidTurnInjected();
      expect(midTurnInjected).toEqual([
        {
          sessionId: 'session-live-repair',
          messages: ['observed queued message'],
          messageIds: ['observed-message'],
          originatorClientId: 'client-live',
        },
        {
          sessionId: 'session-live-repair',
          messages: ['evicted queued message'],
          messageIds: ['evicted-message'],
          originatorClientId: 'client-live',
        },
      ]);
    },
  );

  // 【補足】キューにある別プロンプトの終端イベントでは、ライブのマーカーを修復しないことを確認する。
  it('does not repair a live marker for a non-matching queued terminal', async () => {
    const terminalGate = createDeferred<void>();
    const session = createMockSession({
      sessionId: 'session-live-mismatch',
      hasActivePrompt: true,
      lastEventId: 5,
      replaySnapshot: {
        compactedReplay: [],
        liveJournal: [
          {
            v: 1,
            type: 'history_truncated',
            promptId: 'prompt-live',
            data: {
              reason: 'replay_window_exceeded',
              scope: 'live_journal',
              truncatedEvents: 2,
              retainedEvents: 1,
              maxBytes: 512,
              maxEvents: 1,
              fullTranscriptAvailable: true,
            },
          },
          {
            id: 5,
            v: 1,
            type: 'session_update',
            promptId: 'prompt-live',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'retained tail' },
              },
            },
          },
        ],
      },
      events: async function* mismatchedTerminal(
        options: { signal?: AbortSignal } = {},
      ) {
        await terminalGate.promise;
        yield {
          id: 6,
          v: 1,
          type: 'turn_complete',
          promptId: 'prompt-queued',
          data: { promptId: 'prompt-queued', stopReason: 'end_turn' },
        } satisfies DaemonEvent;
        await new Promise<void>((resolve) =>
          options.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      terminalGate.resolve();
      await flushPromises();
      await flushTranscriptDispatch();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'history_truncated' }),
      ]),
    );
  });

  // 【補足】マーカーブロックが切り詰めで消えた後は、上限付きのフルスナップショットにフォールバックすることを確認する。
  it('uses a bounded full-snapshot fallback after the marker block is trimmed', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    sdkMocks.getSessionTranscriptPage
      .mockResolvedValueOnce({
        v: 1,
        sessionId: 'session-live-trimmed-marker',
        events: [],
        nextCursor: 'stale-cursor',
        hasMore: true,
      })
      .mockResolvedValueOnce({
        v: 1,
        sessionId: 'session-live-trimmed-marker',
        events: [],
        hasMore: false,
      });
    const toolGate = createDeferred<void>();
    const terminalGate = createDeferred<void>();
    const toolEvent: DaemonEvent = {
      id: 6,
      v: 1,
      type: 'session_update',
      promptId: 'prompt-live',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-live',
          title: 'long tool',
          status: 'running',
        },
      },
    };
    const secondToolEvent: DaemonEvent = {
      id: 7,
      v: 1,
      type: 'session_update',
      promptId: 'prompt-live',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-live-2',
          title: 'another long tool',
          status: 'running',
        },
      },
    };
    const terminalEvent: DaemonEvent = {
      id: 8,
      v: 1,
      type: 'turn_complete',
      promptId: 'prompt-live',
      data: { promptId: 'prompt-live', stopReason: 'end_turn' },
    };
    const initialSession = createMockSession({
      sessionId: 'session-live-trimmed-marker',
      hasActivePrompt: true,
      lastEventId: 5,
      replaySnapshot: {
        compactedReplay: [],
        liveJournal: [
          {
            v: 1,
            type: 'history_truncated',
            promptId: 'prompt-live',
            data: {
              reason: 'replay_window_exceeded',
              scope: 'live_journal',
              truncatedEvents: 4,
              retainedEvents: 1,
              maxBytes: 512,
              maxEvents: 1,
              fullTranscriptAvailable: true,
              recordId: 'record-stale-anchor',
            },
          },
          {
            id: 5,
            v: 1,
            type: 'session_update',
            promptId: 'prompt-live',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'partial tail' },
              },
            },
          },
        ],
      },
      events: async function* trimMarkerThenFinish(
        options: { signal?: AbortSignal } = {},
      ) {
        await toolGate.promise;
        if (options.signal?.aborted) return;
        yield toolEvent;
        yield secondToolEvent;
        await terminalGate.promise;
        if (options.signal?.aborted) return;
        yield terminalEvent;
        await new Promise<void>((resolve) =>
          options.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
      },
    });
    const repairedSession = createMockSession({
      sessionId: initialSession.sessionId,
      lastEventId: 8,
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            promptId: 'prompt-live',
            data: {
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'complete prompt' },
                _meta: { 'qwen.session.recordId': 'record-fresh-anchor' },
              },
            },
          },
          toolEvent,
          secondToolEvent,
          {
            id: 2,
            v: 1,
            type: 'session_update',
            promptId: 'prompt-live',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'complete bounded answer' },
              },
            },
          },
          terminalEvent,
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(initialSession, repairedSession);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      maxBlocks: 3,
    });
    await act(async () => {
      await vi.waitFor(() => expect(history?.hasMore).toBe(true));
      await history?.loadMore();
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenNthCalledWith(
      1,
      initialSession.sessionId,
      {
        beforeRecordId: 'record-stale-anchor',
        limit: 100,
        clientId: initialSession.clientId,
      },
    );
    await act(async () => {
      toolGate.resolve();
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(
          blocks.some(
            (block) =>
              'source' in block && block.source === 'history_truncated',
          ),
        ).toBe(false),
      );
    });
    await act(async () => {
      terminalGate.resolve();
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(2),
      );
      await vi.waitFor(() =>
        expect(JSON.stringify(blocks)).toContain('complete bounded answer'),
      );
    });

    expect(blocks.length).toBeLessThanOrEqual(3);
    expect(JSON.stringify(blocks)).not.toContain('partial tail');
    // R11-12: the bounded rebuild evicts the fresh snapshot's anchor record
    // (record-fresh-anchor), and no retained block carries a recordId, so the
    // re-anchor is uncomputable. Anchoring to the evicted record would leave
    // it silently unreachable (exclusive-before never returns the anchor), so
    // the affordance fails closed instead of paging from a stale anchor.
    // 日本語
    // R11-12: 上限付き再構築で新しいスナップショットのアンカーレコード（record-fresh-anchor）が追い出され、
    // 保持ブロックに recordId を持つものがないため、再アンカーを計算できない。追い出されたレコードを
    // アンカーにすると（exclusive-before はアンカー自身を返さないため）そのレコードが黙って到達不能になるので、
    // 古いアンカーからページングするのではなく、読み込み操作を「安全側に閉じる（fail closed）」。
    expect(history?.hasMore).toBe(false);
    expect(history?.capacityReached).toBe(true);
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(1);
  });

  // 【補足】修復できない各種ケース（入力欠落、終端欠落、劣化、通信エラー、認証エラー、セッション欠落など）で、
  // 保持している transcript を残し、修復失敗を 1 回だけ報告することを確認する。
  it.each([
    'missing input',
    'missing terminal',
    'degraded',
    'network error',
    'auth error',
    'missing session',
    'server error',
  ] as const)(
    'keeps the retained transcript and reports one repair failure for %s',
    async (invalidCase) => {
      const terminalGate = createDeferred<void>();
      let streamAttempt = 0;
      const terminalEvent: DaemonEvent = {
        id: 6,
        v: 1,
        type: 'turn_complete',
        promptId: 'prompt-live',
        data: { promptId: 'prompt-live', stopReason: 'end_turn' },
      };
      const session = createMockSession({
        sessionId: 'session-live-invalid-repair',
        hasActivePrompt: true,
        lastEventId: 5,
        replaySnapshot: {
          compactedReplay: [],
          liveJournal: [
            {
              v: 1,
              type: 'history_truncated',
              promptId: 'prompt-live',
              data: {
                reason: 'replay_window_exceeded',
                scope: 'live_journal',
                truncatedEvents: 2,
                retainedEvents: 1,
                maxBytes: 512,
                maxEvents: 1,
                fullTranscriptAvailable: true,
              },
            },
            {
              id: 5,
              v: 1,
              type: 'session_update',
              promptId: 'prompt-live',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'retained tail' },
                },
              },
            },
          ],
        },
        events: async function* matchingTerminal(
          options: { signal?: AbortSignal } = {},
        ) {
          streamAttempt += 1;
          if (streamAttempt > 1) {
            yield {
              id: 7,
              v: 1,
              type: 'session_update',
              promptId: 'prompt-live',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'old SSE resumed' },
                },
              },
            } satisfies DaemonEvent;
            await new Promise<void>((resolve) =>
              options.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              }),
            );
            return;
          }
          await terminalGate.promise;
          if (options.signal?.aborted) return;
          yield terminalEvent;
          await new Promise<void>((resolve) =>
            options.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          );
        },
      });
      const freshUserEvent: DaemonEvent = {
        id: 4,
        v: 1,
        type: 'session_update',
        promptId: 'prompt-live',
        data: {
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'complete prompt' },
          },
        },
      };
      const invalidFreshSession = createMockSession({
        sessionId: session.sessionId,
        lastEventId: 6,
        replayDegraded: invalidCase === 'degraded',
        replaySnapshot: {
          compactedReplay:
            invalidCase === 'missing input'
              ? [terminalEvent]
              : invalidCase === 'missing terminal'
                ? [freshUserEvent]
                : [freshUserEvent, terminalEvent],
          liveJournal: [],
        },
      });
      sdkMocks.sessions.push(session, invalidFreshSession);
      let blocks: readonly DaemonTranscriptBlock[] = [];
      let notices: readonly DaemonSessionNotice[] = [];
      let connection: DaemonConnectionState | undefined;

      function Harness() {
        blocks = useDaemonTranscriptBlocks();
        notices = useDaemonSessionNotices().notices;
        connection = useDaemonConnection();
        return null;
      }

      await renderWithProvider(<Harness />, { autoConnect: true });
      if (invalidCase === 'network error') {
        sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
          new Error('repair load unavailable'),
        );
      } else if (invalidCase === 'auth error') {
        sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
          new DaemonHttpError(401, undefined, 'Unauthorized'),
        );
      } else if (invalidCase === 'missing session') {
        sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
          new DaemonHttpError(404, undefined, 'Session not found'),
        );
      } else if (invalidCase === 'server error') {
        sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
          new DaemonHttpError(500, undefined, 'Server unavailable'),
        );
      }
      await act(async () => {
        terminalGate.resolve();
      });
      await act(async () => {
        await vi.waitFor(() =>
          expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(
            2,
          ),
        );
        await vi.waitFor(() =>
          expect(
            notices.some(
              (notice) => notice.code === 'daemon.live_journal_repair.failed',
            ),
          ).toBe(true),
        );
        if (invalidCase !== 'auth error' && invalidCase !== 'missing session') {
          await vi.waitFor(() =>
            expect(JSON.stringify(blocks)).toContain('old SSE resumed'),
          );
        }
      });

      expect(JSON.stringify(blocks)).toContain('retained tail');
      expect(
        notices.filter(
          (notice) => notice.code === 'daemon.live_journal_repair.failed',
        ),
      ).toHaveLength(1);
      if (
        invalidCase === 'network error' ||
        invalidCase === 'auth error' ||
        invalidCase === 'missing session' ||
        invalidCase === 'server error'
      ) {
        expect(invalidFreshSession.detach).not.toHaveBeenCalled();
      } else {
        expect(invalidFreshSession.detach).toHaveBeenCalledOnce();
      }
      if (invalidCase === 'auth error') {
        expect(connection).toMatchObject({
          status: 'error',
          sessionId: undefined,
          missingSession: false,
        });
      } else if (invalidCase === 'missing session') {
        expect(connection).toMatchObject({
          status: 'disconnected',
          sessionId: undefined,
          missingSession: true,
        });
      }
    },
  );

  // 【補足】replay されたターン以外のイベントで、プロンプトを「待機中」扱いにしないことを確認する。
  it('keeps replayed non-turn events from marking a prompt as waiting', async () => {
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'initial replay' },
              },
            },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(promptStatus).toBe('idle');
  });

  // 【補足】復元されたアクティブなプロンプトは、replay 完了後もストリーミング中のままであることを確認する。
  it('keeps restored active prompts streaming after replay completes', async () => {
    const replayDrained = createDeferred<void>();
    const session = createMockSession({
      hasActivePrompt: true,
      lastEventId: 5,
      events: async function* restoredPromptThenReplayComplete(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          v: 1,
          type: 'replay_complete',
          data: { replayedCount: 0, lastReplayedEventId: 5 },
        };
        replayDrained.resolve();
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    sdkMocks.sessions.push(session);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await replayDrained.promise;
      await flushPromises();
    });

    expect(promptStatus).toBe('streaming');
  });

  // 【補足】復元されたアクティブなプロンプトは、SSE ストリーム終了後もストリーミング中のままであることを確認する。
  it('keeps restored active prompts streaming after an SSE stream end', async () => {
    const streamEnded = createDeferred<void>();
    const events = vi.fn(async function* restoredPromptThenStreamEnd(
      opts: { signal?: AbortSignal } = {},
    ) {
      for (const event of [] as DaemonEvent[]) yield event;
      if (events.mock.calls.length === 1) {
        streamEnded.resolve();
        return;
      }
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) {
          resolve();
          return;
        }
        opts.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
    });
    const session = createMockSession({
      hasActivePrompt: true,
      events,
    });
    sdkMocks.sessions.push(session);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1000,
      maxReconnectDelayMs: 1000,
    });
    await act(async () => {
      await streamEnded.promise;
      await flushPromises();
    });

    expect(promptStatus).toBe('streaming');
  });

  // 【補足】復元されたプロンプトが完了しても、ローカルで送信したプロンプトはアクティブなままであることを確認する。
  it('keeps local prompts active when a restored prompt completes', async () => {
    const accepted = createDeferred<NonBlockingPromptAccepted>();
    const releaseRestoredComplete = createDeferred<void>();
    const restoredCompleteDelivered = createDeferred<void>();
    const releaseLocalComplete = createDeferred<void>();
    const localCompleteDelivered = createDeferred<void>();
    const session = createMockSession({
      hasActivePrompt: true,
      submitPrompt: vi.fn(() => accepted.promise),
      events: async function* restoredPromptCompleteDuringLocalPrompt(
        opts: { signal?: AbortSignal } = {},
      ) {
        await releaseRestoredComplete.promise;
        yield {
          id: 6,
          v: 1,
          type: 'turn_complete',
          data: { promptId: 'restored-prompt', stopReason: 'end_turn' },
        } satisfies DaemonEvent;
        restoredCompleteDelivered.resolve();
        await releaseLocalComplete.promise;
        yield {
          id: 7,
          v: 1,
          type: 'turn_complete',
          data: { promptId: 'local-prompt', stopReason: 'end_turn' },
        } satisfies DaemonEvent;
        localCompleteDelivered.resolve();
        await untilAborted(opts.signal);
      },
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      actions = useDaemonActions();
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = requireActions(actions).sendPrompt('local prompt');
      accepted.resolve({ promptId: 'local-prompt', lastEventId: 10 });
      await flushPromises();
      releaseRestoredComplete.resolve();
      await restoredCompleteDelivered.promise;
      await flushPromises();
    });

    expect(promptStatus).not.toBe('idle');

    await act(async () => {
      releaseLocalComplete.resolve();
      await localCompleteDelivered.promise;
      await flushPromises();
    });
    await expect(promptResult).resolves.toEqual({ stopReason: 'end_turn' });
  });

  // 【補足】シェルコマンド終了後も、復元されたアクティブなプロンプトは busy のままであることを確認する。
  it('keeps restored active prompts busy after shell commands finish', async () => {
    const session = createMockSession({
      hasActivePrompt: true,
      shellCommand: vi.fn(async () => undefined),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      actions = useDaemonActions();
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await requireActions(actions).sendShellCommand('echo ok');
      await flushPromises();
    });

    expect(promptStatus).not.toBe('idle');
  });

  // 【補足】バックグラウンドへの引き継ぎ（handoff）をまたいで、ローカル入力の決着を正しく行うことを確認する（終了タイミングの組み合わせで実行）。
  it.each([
    [false, false, 'turn_complete'],
    [false, true, 'turn_complete'],
    [true, false, 'turn_complete'],
    [true, true, 'turn_complete'],
    [false, true, 'turn_error'],
  ] as const)(
    'settles local input across a background handoff (old end: %s, early terminal: %s, %s)',
    async (deliverOldTerminal, earlyTerminal, terminalType) => {
      const accepted = createDeferred<NonBlockingPromptAccepted>();
      const oldEnd = createDeferred<void>();
      const newEnd = createDeferred<void>();
      const oldSeen = createDeferred<void>();
      const session = createMockSession({
        hasActivePrompt: true,
        backgroundTurn: {
          turnId: 'old-auto',
          taskId: 'old-task',
          kind: 'agent',
          startedAt: 1,
        },
        submitPrompt: vi.fn(() => accepted.promise),
        async *events(opts = {}) {
          await oldEnd.promise;
          if (opts.signal?.aborted) return;
          if (deliverOldTerminal)
            yield {
              v: 1,
              id: 6,
              type: 'turn_complete',
              data: { promptId: 'old-auto', stopReason: 'end_turn' },
            } as DaemonEvent;
          oldSeen.resolve();
          await newEnd.promise;
          if (opts.signal?.aborted) return;
          yield {
            v: 1,
            id: 7,
            type: terminalType,
            data: {
              promptId: 'local-P',
              stopReason: 'end_turn',
              message: 'Local prompt failed',
              code: 'internal_error',
            },
          } as DaemonEvent;
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) resolve();
            else
              opts.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              });
          });
        },
      });
      sdkMocks.sessions.push(session);
      let actions: DaemonUiSessionActions | undefined;
      let status = 'idle';
      function Harness() {
        actions = useDaemonActions();
        status = useDaemonPromptStatus();
        return null;
      }
      await renderWithProvider(<Harness />, { autoConnect: true });
      let pending!: Promise<unknown>;
      let settled = false;
      await act(async () => {
        pending = requireActions(actions)
          .sendPrompt('Local user P')
          .then(
            (result) => {
              settled = true;
              return result;
            },
            (error: unknown) => {
              settled = true;
              return error;
            },
          );
        await flushPromises();
        oldEnd.resolve();
        await oldSeen.promise;
        await flushPromises();
      });
      expect(settled).toBe(false);
      expect(status).not.toBe('idle');
      await act(async () => {
        if (earlyTerminal) {
          newEnd.resolve();
          await flushPromises();
        }
        accepted.resolve({ promptId: 'local-P', lastEventId: 6 });
        await flushPromises();
      });
      expect(settled).toBe(earlyTerminal);
      await act(async () => {
        newEnd.resolve();
        if (terminalType === 'turn_complete') {
          expect(await pending).toEqual({ stopReason: 'end_turn' });
        } else {
          expect(await pending).toMatchObject({
            message: 'Local prompt failed',
          });
        }
        await flushPromises();
      });
      expect(settled).toBe(true);
      expect(status).toBe('idle');
    },
  );

  // 【補足】他のプロンプトの終端イベントで、紐付いていないローカルのプロンプトを決着させず保留中のままにすることを確認する。
  it('keeps an unbound local prompt pending after a foreign terminal', async () => {
    const accepted = createDeferred<NonBlockingPromptAccepted>();
    const foreignEnd = createDeferred<void>();
    const foreignSeen = createDeferred<void>();
    const localEnd = createDeferred<void>();
    const session = createMockSession({
      hasActivePrompt: true,
      backgroundTurn: {
        turnId: 'old-auto',
        taskId: 'old-task',
        kind: 'agent',
        startedAt: 1,
      },
      submitPrompt: vi.fn(() => accepted.promise),
      async *events(opts = {}) {
        await foreignEnd.promise;
        yield {
          v: 1,
          id: 6,
          type: 'turn_complete',
          data: { promptId: 'stale-F', stopReason: 'end_turn' },
        } as DaemonEvent;
        foreignSeen.resolve();
        await localEnd.promise;
        yield {
          v: 1,
          id: 7,
          type: 'turn_complete',
          data: { promptId: 'local-P', stopReason: 'end_turn' },
        } as DaemonEvent;
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) resolve();
          else
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
        });
      },
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let status = 'idle';
    function Harness() {
      actions = useDaemonActions();
      status = useDaemonPromptStatus();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    let pending!: Promise<unknown>;
    let settled = false;
    await act(async () => {
      pending = requireActions(actions)
        .sendPrompt('Local user P')
        .then((result) => {
          settled = true;
          return result;
        });
      await flushPromises();
      foreignEnd.resolve();
      await foreignSeen.promise;
      await flushPromises();
    });
    expect(settled).toBe(false);
    expect(status).not.toBe('idle');
    await act(async () => {
      accepted.resolve({ promptId: 'local-P', lastEventId: 6 });
      await flushPromises();
    });
    expect(settled).toBe(false);
    expect(status).not.toBe('idle');
    await act(async () => {
      localEnd.resolve();
      expect(await pending).toEqual({ stopReason: 'end_turn' });
      await flushPromises();
    });
    expect(settled).toBe(true);
    expect(status).toBe('idle');
  });

  // 【補足】バックグラウンド実行がある状態で、observer の終端エラーを保持することを確認する。
  it.each([false, true])(
    'retains an observer terminal error with background execution: %s',
    async (withBackground) => {
      const seen = createDeferred<void>();
      const release = createDeferred<void>();
      const session = createMockSession({
        hasActivePrompt: true,
        backgroundTurn: withBackground
          ? { turnId: 'old-auto', taskId: 'task', kind: 'agent', startedAt: 1 }
          : undefined,
        lastEventId: 5,
        async *events(opts = {}) {
          await release.promise;
          yield {
            id: 6,
            v: 1,
            type: 'turn_error',
            data: {
              promptId: 'other-X',
              message: 'Boom X',
              code: 'internal_error',
            },
          } as DaemonEvent;
          seen.resolve();
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) resolve();
            else
              opts.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              });
          });
        },
      });
      sdkMocks.sessions.push(session);
      let blocks: readonly DaemonTranscriptBlock[] = [];
      let notices: readonly DaemonSessionNotice[] = [];
      let status = 'idle';
      function Harness() {
        blocks = useDaemonTranscriptBlocks();
        notices = useDaemonSessionNotices().notices;
        status = useDaemonPromptStatus();
        return null;
      }
      await renderWithProvider(<Harness />, { autoConnect: true });
      await act(async () => {
        release.resolve();
        await seen.promise;
        await flushPromises();
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      expect(blocks).toMatchObject([
        {
          kind: 'error',
          text: 'Boom X',
          promptId: 'other-X',
          source: 'turn_error',
        },
      ]);
      expect(notices).toEqual([]);
      expect(status === 'idle').toBe(!withBackground);
    },
  );

  // 【補足】再ロードでクリアされたバックグラウンド実行を復活させないことを確認する。
  it('does not revive a background execution cleared by reload', async () => {
    const resync = createDeferred<void>();
    const reloaded = createDeferred<void>();
    const replay = createDeferred<void>();
    const replaySeen = createDeferred<void>();
    const backgroundTurn = {
      turnId: 'auto-1',
      taskId: 'task-1',
      kind: 'agent' as const,
      startedAt: 1,
    };
    const sessionId = 'background-resync';
    const firstSession = createMockSession({
      sessionId,
      hasActivePrompt: true,
      backgroundTurn,
      async *events() {
        await resync.promise;
        yield {
          id: 6,
          v: 1,
          type: 'state_resync_required',
          data: { reason: 'ring_evicted' },
        } satisfies DaemonEvent;
      },
    });
    const secondSession = createMockSession({
      sessionId,
      hasActivePrompt: false,
      backgroundTurn: undefined,
      async *events(opts = {}) {
        reloaded.resolve();
        await replay.promise;
        yield {
          id: 7,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                source: 'background_notification_turn_started',
                backgroundTurn,
              },
            },
          },
        } satisfies DaemonEvent;
        replaySeen.resolve();
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) resolve();
          else
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
        });
      },
    });
    sdkMocks.sessions.push(firstSession, secondSession);
    let connection: ReturnType<typeof useDaemonConnection> | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    expect(connection?.backgroundTurn).toEqual(backgroundTurn);
    await act(async () => {
      resync.resolve();
      await reloaded.promise;
      await flushPromises();
    });
    expect(connection?.backgroundTurn).toBeUndefined();
    await act(async () => {
      replay.resolve();
      await replaySeen.promise;
      await flushPromises();
    });
    expect(connection?.backgroundTurn).toBeUndefined();
    expect(connection?.finishedBackgroundTurnId).toBe('auto-1');
  });

  // 【補足】バックグラウンド実行を復元し、自身の完了より前に届いた古い終端イベントは無視することを確認する。
  it('restores background execution and ignores a stale terminal before its own completion', async () => {
    const staleSeen = createDeferred<void>();
    const finish = createDeferred<void>();
    const finished = createDeferred<void>();
    const backgroundTurn = {
      turnId: 'auto-1',
      taskId: 'task-1',
      kind: 'agent' as const,
      startedAt: 100,
    };
    const session = createMockSession({
      hasActivePrompt: true,
      backgroundTurn,
      lastEventId: 5,
      async *events(opts: { signal?: AbortSignal } = {}) {
        yield {
          id: 6,
          v: 1,
          type: 'turn_complete',
          data: { promptId: 'old-user', stopReason: 'end_turn' },
        };
        staleSeen.resolve();
        await finish.promise;
        yield {
          id: 7,
          v: 1,
          type: 'turn_complete',
          data: { promptId: 'auto-1', stopReason: 'end_turn' },
        };
        finished.resolve();
        await untilAborted(opts.signal);
      },
    });
    sdkMocks.sessions.push(session);
    let connection: ReturnType<typeof useDaemonConnection> | undefined;
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';
    function Harness() {
      connection = useDaemonConnection();
      promptStatus = useDaemonPromptStatus();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await staleSeen.promise;
      await flushPromises();
    });
    expect(connection?.backgroundTurn).toEqual(backgroundTurn);
    expect(promptStatus).not.toBe('idle');
    await act(async () => {
      finish.resolve();
      await finished.promise;
      await flushPromises();
    });
    expect(connection?.backgroundTurn).toBeUndefined();
    expect(promptStatus).toBe('idle');
  });

  // 【補足】デーモンが活動中と報告している間は、バックグラウンドの終端イベントで復元されたフォアグラウンドのプロンプトを決着させないことを確認する。
  it('does not settle a restored foreground prompt on a background terminal while the daemon reports activity', async () => {
    const eventsGate = createDeferred<void>();
    const backgroundSeen = createDeferred<void>();
    const finish = createDeferred<void>();
    const finished = createDeferred<void>();
    const backgroundTurn = {
      turnId: 'auto-1',
      taskId: 'task-1',
      kind: 'agent' as const,
      startedAt: 100,
    };
    const session = createMockSession({
      hasActivePrompt: true,
      backgroundTurn,
      lastEventId: 5,
      async *events() {
        await eventsGate.promise;
        yield {
          id: 6,
          v: 1,
          type: 'turn_complete',
          data: { promptId: 'auto-1', stopReason: 'end_turn' },
        };
        backgroundSeen.resolve();
        await finish.promise;
        yield {
          id: 7,
          v: 1,
          type: 'turn_complete',
          data: { promptId: 'user-1', stopReason: 'end_turn' },
        };
        finished.resolve();
      },
    });
    sdkMocks.sessions.push(session);
    let connection: ReturnType<typeof useDaemonConnection> | undefined;
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';
    let actions: DaemonSessionActions | undefined;
    function Harness() {
      connection = useDaemonConnection();
      promptStatus = useDaemonPromptStatus();
      actions = useDaemonActions();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection?.backgroundTurn).toEqual(backgroundTurn);
    expect(promptStatus).not.toBe('idle');
    // The live-state authority reports the restored foreground prompt still
    // in flight: the background execution's own terminal must not settle it.
    // (The bridge re-supplies the tracked descriptor on every publish, the
    // way useDaemonSessionActivityBridge does from the live-state response.)
    // 日本語
    // ライブ状態の権威（live-state authority）は、復元されたフォアグラウンドのプロンプトがまだ進行中だと報告している:
    // バックグラウンド実行自身の終端イベントでそれを決着させてはならない。
    // （ブリッジは公開のたびに追跡中の記述子を再供給する。useDaemonSessionActivityBridge がライブ状態の応答から行うのと同じ。）
    await act(async () => {
      actions?.setDaemonActivePrompt(true, undefined, backgroundTurn);
      eventsGate.resolve();
      await backgroundSeen.promise;
      await flushPromises();
    });
    // The background bookkeeping completes (the descriptor is consumed) while
    // the restored foreground prompt keeps the pane streaming.
    // 日本語
    // バックグラウンド側の管理は完了する（記述子は消費される）が、復元されたフォアグラウンドのプロンプトによりペインはストリーミング中のまま。
    expect(connection?.backgroundTurn).toBeUndefined();
    expect(promptStatus).not.toBe('idle');
    await act(async () => {
      finish.resolve();
      await finished.promise;
      await flushPromises();
    });
    expect(promptStatus).toBe('idle');
  });

  // 【補足】turn_complete が届いたら、復元されたアクティブなプロンプトを決着させることを確認する。
  it('settles restored active prompts when turn_complete arrives', async () => {
    const turnCompleted = createDeferred<void>();
    const session = createMockSession({
      hasActivePrompt: true,
      lastEventId: 5,
      events: async function* restoredPromptThenTurnComplete() {
        yield {
          id: 6,
          v: 1,
          type: 'turn_complete',
          data: { promptId: 'restored-prompt', stopReason: 'end_turn' },
        };
        turnCompleted.resolve();
      },
    });
    sdkMocks.sessions.push(session);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await turnCompleted.promise;
      await flushPromises();
    });

    expect(promptStatus).toBe('idle');
  });

  // 【補足】ライブの分岐点（branch point）を、復元されたプロンプトの応答にだけ付けることを確認する。
  it('attaches a live branch point only to its restored prompt response', async () => {
    const turnCompleted = createDeferred<void>();
    const session = createMockSession({
      hasActivePrompt: true,
      lastEventId: 5,
      events: async function* restoredPromptThenBranchPoint() {
        yield {
          id: 6,
          v: 1,
          type: 'session_update',
          promptId: 'restored-prompt',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'completed answer' },
            },
          },
        };
        yield {
          id: 7,
          v: 1,
          type: 'turn_complete',
          promptId: 'restored-prompt',
          data: {
            promptId: 'restored-prompt',
            stopReason: 'end_turn',
            branchPoint: {
              assistantRecordUuid: 'a1b2c3d4-e5f6-1a2b-8c3d-4e5f6a7b8c9d',
              checkpointUuid: 'f9e8d7c6-b5a4-1f2e-9a3b-4c5d6e7f8a9b',
            },
          },
        };
        turnCompleted.resolve();
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await turnCompleted.promise;
      await flushPromises();
    });

    expect(blocks).toMatchObject([
      {
        kind: 'assistant',
        text: 'completed answer',
        promptId: 'restored-prompt',
        sourceRecordIds: ['a1b2c3d4-e5f6-1a2b-8c3d-4e5f6a7b8c9d'],
        branchRecordId: 'f9e8d7c6-b5a4-1f2e-9a3b-4c5d6e7f8a9b',
        streaming: false,
      },
    ]);
  });

  // 【補足】turn_error が届いたら、復元されたアクティブなプロンプトを決着させることを確認する。
  it('settles restored active prompts when turn_error arrives', async () => {
    const turnErrored = createDeferred<void>();
    const session = createMockSession({
      hasActivePrompt: true,
      lastEventId: 5,
      events: async function* restoredPromptThenTurnError() {
        yield {
          id: 6,
          v: 1,
          type: 'turn_error',
          data: {
            promptId: 'restored-prompt',
            message: 'failed',
            code: 'error',
          },
        } satisfies DaemonEvent;
        turnErrored.resolve();
      },
    });
    sdkMocks.sessions.push(session);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await turnErrored.promise;
      await flushPromises();
    });

    expect(promptStatus).toBe('idle');
  });

  // 【補足】prompt_cancelled が届いたら、復元されたアクティブなプロンプトを決着させることを確認する。
  it('settles restored active prompts when prompt_cancelled arrives', async () => {
    const promptCancelled = createDeferred<void>();
    const session = createMockSession({
      hasActivePrompt: true,
      lastEventId: 5,
      events: async function* restoredPromptThenPromptCancelled() {
        yield {
          id: 6,
          v: 1,
          type: 'prompt_cancelled',
          originatorClientId: 'client-1',
          data: {
            sessionId: 'session-1',
            reason: 'user_cancel',
          },
        } satisfies DaemonEvent;
        promptCancelled.resolve();
      },
    });
    sdkMocks.sessions.push(session);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await promptCancelled.promise;
      await flushPromises();
    });

    expect(promptStatus).toBe('idle');
  });

  // 【補足】復元されたプロンプトがキャンセルされても、ローカルのプロンプトはアクティブなままであることを確認する。
  it.each([false, true])(
    'keeps local prompts active when a restored prompt is cancelled (timed terminal: %s)',
    async (timedTerminal) => {
      const accepted = createDeferred<NonBlockingPromptAccepted>();
      const releaseRestoredCancel = createDeferred<void>();
      const restoredCancelDelivered = createDeferred<void>();
      const releaseLocalComplete = createDeferred<void>();
      const localCompleteDelivered = createDeferred<void>();
      const session = createMockSession({
        hasActivePrompt: true,
        submitPrompt: vi.fn(() => accepted.promise),
        events: async function* restoredPromptCancelDuringLocalPrompt() {
          await releaseRestoredCancel.promise;
          yield {
            id: 6,
            v: 1,
            type: 'prompt_cancelled',
            promptId: 'restored-prompt',
            originatorClientId: 'client-2',
            data: { sessionId: 'session-1', reason: 'user_cancel' },
          } satisfies DaemonEvent;
          if (timedTerminal) {
            yield {
              id: 7,
              v: 1,
              type: 'turn_complete',
              promptId: 'restored-prompt',
              originatorClientId: 'client-2',
              data: {
                promptId: 'restored-prompt',
                stopReason: 'cancelled',
                promptCancelled: { cancelledAt: 12000, elapsedMs: 11000 },
              },
            } satisfies DaemonEvent;
          }
          restoredCancelDelivered.resolve();
          await releaseLocalComplete.promise;
          yield {
            id: 8,
            v: 1,
            type: 'turn_complete',
            data: { promptId: 'local-prompt', stopReason: 'end_turn' },
          } satisfies DaemonEvent;
          localCompleteDelivered.resolve();
        },
      });
      sdkMocks.sessions.push(session);
      let actions: DaemonUiSessionActions | undefined;
      let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

      function Harness() {
        actions = useDaemonActions();
        promptStatus = useDaemonPromptStatus();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      let promptResult: Promise<unknown> | undefined;
      await act(async () => {
        promptResult = requireActions(actions).sendPrompt('local prompt');
        accepted.resolve({ promptId: 'local-prompt', lastEventId: 10 });
        await flushPromises();
        releaseRestoredCancel.resolve();
        await restoredCancelDelivered.promise;
        await flushPromises();
      });

      expect(promptStatus).not.toBe('idle');

      await act(async () => {
        releaseLocalComplete.resolve();
        await localCompleteDelivered.promise;
        await flushPromises();
      });
      await expect(promptResult).resolves.toEqual({ stopReason: 'end_turn' });
    },
  );

  // 【補足】決着済みの復元プロンプトを、SSE 再接続で復活させないことを確認する。
  it('does not revive settled restored active prompts after SSE reconnect', async () => {
    const turnCompleted = createDeferred<void>();
    const reconnected = createDeferred<void>();
    const events = vi.fn(async function* restoredPromptThenReconnect(
      opts: { signal?: AbortSignal } = {},
    ) {
      if (events.mock.calls.length === 1) {
        yield {
          id: 6,
          v: 1,
          type: 'turn_complete',
          data: { promptId: 'restored-prompt', stopReason: 'end_turn' },
        } satisfies DaemonEvent;
        turnCompleted.resolve();
        return;
      }
      reconnected.resolve();
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) {
          resolve();
          return;
        }
        opts.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
    });
    const session = createMockSession({
      hasActivePrompt: true,
      events,
    });
    sdkMocks.sessions.push(session);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await turnCompleted.promise;
      await reconnected.promise;
      await flushPromises();
    });

    expect(promptStatus).toBe('idle');
  });

  // 【補足】活動の観測範囲（coverage）を失った後、各種スナップショット（active/idle/completed/error）で observer を正しく再調整することを確認する。
  it.each(['active', 'idle', 'completed', 'error'] as const)(
    'reconciles an observer after activity coverage is lost (%s snapshot)',
    async (result) => {
      const owner = {
        workspaceCwd: '/mock-workspace',
        sessionId: 'session-activity-recovery',
      };
      const reloadEntered = createDeferred<void>();
      const snapshot = createDeferred<MockSession>();
      let sentPromptChunk = false;
      const firstSession = createMockSession({
        sessionId: owner.sessionId,
        hasActivePrompt: false,
        events: async function* observedPrompt(opts = {}) {
          if (!sentPromptChunk) {
            sentPromptChunk = true;
            yield {
              id: 9,
              v: 1,
              type: 'session_update',
              originatorClientId: 'client-other',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Still working' },
                },
              },
            } satisfies DaemonEvent;
          }
          yield* createIdleEvents()(opts);
        },
      });
      sdkMocks.sessions.push(firstSession);
      let actions: DaemonUiSessionActions | undefined;
      let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';
      let connection: ReturnType<typeof useDaemonConnection> | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      function Harness() {
        actions = useDaemonActions();
        promptStatus = useDaemonPromptStatus();
        connection = useDaemonConnection();
        blocks = useDaemonTranscriptBlocks();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      await act(async () => {
        await wait(20);
        actions?.setDaemonActivePrompt(true, owner);
        await flushPromises();
      });
      expect(promptStatus).toBe('streaming');
      sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(async () => {
        reloadEntered.resolve();
        return snapshot.promise;
      });

      await act(async () => {
        actions?.setDaemonActivePrompt(undefined, owner);
        await flushPromises();
      });
      expect(promptStatus).toBe('streaming');
      expect(
        blocks.some(
          (block) =>
            block.kind === 'assistant' && block.text === 'Still working',
        ),
      ).toBe(true);
      if (result === 'completed') {
        await act(async () => {
          await reloadEntered.promise;
          actions?.setDaemonActivePrompt(false, owner);
          await flushPromises();
        });
        expect(promptStatus).toBe('idle');
      }
      await act(async () => {
        await reloadEntered.promise;
        if (result === 'idle' || result === 'completed') {
          actions?.setDaemonActivePrompt(true, owner);
        }
        if (result === 'error') {
          snapshot.reject(new Error('Activity recovery unavailable'));
        } else {
          snapshot.resolve(
            createMockSession({
              sessionId: owner.sessionId,
              hasActivePrompt: result === 'active' || result === 'completed',
              events: createIdleEvents(),
            }),
          );
        }
        await wait(20);
        await flushPromises();
      });
      expect(promptStatus).toBe(result === 'active' ? 'streaming' : 'idle');
      if (result === 'error') {
        expect(connection?.error).toContain('Activity recovery unavailable');
      } else {
        expect(connection?.error).toBeUndefined();
      }
      if (result === 'idle' || result === 'completed') {
        await act(async () => {
          actions?.setDaemonActivePrompt(true, owner);
          await flushPromises();
        });
        expect(promptStatus).toBe('idle');
      }
    },
  );

  // 【補足】無関係な所有者が公開した値で、observer の活動状態を変えないことを確認する。
  it.each([
    { workspaceCwd: '/other-workspace', sessionId: 'session-owner-check' },
    { workspaceCwd: '/mock-workspace', sessionId: 'other-session' },
  ])(
    'keeps observer activity when an unrelated owner publishes %j',
    async (otherOwner) => {
      const streamEnd = createDeferred<void>();
      const reconnected = createDeferred<void>();
      let subscriptions = 0;
      const session = createMockSession({
        sessionId: 'session-owner-check',
        hasActivePrompt: false,
        events: async function* observedThenCut(opts = {}) {
          subscriptions += 1;
          if (subscriptions === 1) {
            yield {
              id: 9,
              v: 1,
              type: 'session_update',
              originatorClientId: 'client-other',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Still working' },
                },
              },
            } satisfies DaemonEvent;
            await streamEnd.promise;
            return;
          }
          reconnected.resolve();
          yield* createIdleEvents()(opts);
        },
      });
      sdkMocks.sessions.push(session);
      let actions: DaemonUiSessionActions | undefined;
      let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';
      function Harness() {
        actions = useDaemonActions();
        promptStatus = useDaemonPromptStatus();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      await act(async () => {
        await wait(20);
        actions?.setDaemonActivePrompt(true, {
          workspaceCwd: '/mock-workspace',
          sessionId: session.sessionId,
        });
        await flushPromises();
      });
      expect(promptStatus).toBe('streaming');
      const loadsBeforeResume =
        sdkMocks.MockDaemonSessionClient.load.mock.calls.length;
      await act(async () => {
        actions?.setDaemonActivePrompt(true, otherOwner);
        streamEnd.resolve();
        await reconnected.promise;
        await flushPromises();
      });
      expect(promptStatus).toBe('streaming');
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(
        loadsBeforeResume,
      );
    },
  );

  // 【補足】epoch リセット（デーモン再起動などでイベント番号体系が変わる）の後、復元されたアクティブなプロンプトを再ロードすることを確認する。
  it('reloads restored active prompts after epoch reset', async () => {
    const reloaded = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-epoch-active',
      hasActivePrompt: true,
      events: async function* restoredPromptEpochReset() {
        yield {
          id: 6,
          v: 1,
          type: 'state_resync_required',
          data: { reason: 'epoch_reset' },
        } satisfies DaemonEvent;
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-epoch-active',
      hasActivePrompt: true,
      events: createPendingEvents(reloaded),
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await reloaded.promise;
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      'session-epoch-active',
      { workspaceCwd: '/mock-workspace', timeoutMs: 70_000 },
      expect.any(String),
    );
    expect(promptStatus).toBe('streaming');
  });

  // 【補足】resync 後、standalone セッションは standalone 用ルートで再ロードすることを確認する。
  it('reloads standalone sessions through the standalone route after resync', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    const reloaded = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'standalone-resync',
      workspaceCwd: '/private/standalone-resync',
      session: {
        sessionId: 'standalone-resync',
        workspaceCwd: '/private/standalone-resync',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        projectlessOutputDirectory: '/output/standalone-resync',
        workingDirectory: { state: 'ready' },
      },
      events: async function* standaloneEpochReset() {
        yield {
          id: 6,
          v: 1,
          type: 'state_resync_required',
          data: { reason: 'epoch_reset' },
        } satisfies DaemonEvent;
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'standalone-resync',
      workspaceCwd: '/private/standalone-resync',
      session: {
        sessionId: 'standalone-resync',
        workspaceCwd: '/private/standalone-resync',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        projectlessOutputDirectory: '/output/standalone-resync',
        workingDirectory: { state: 'ready' },
      },
      events: createPendingEvents(reloaded),
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'standalone-resync',
      sessionContext: { kind: 'standalone' },
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await reloaded.promise;
      await flushPromises();
    });

    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).toHaveBeenCalledTimes(2);
    expect(
      sdkMocks.MockDaemonSessionClient.loadStandalone,
    ).toHaveBeenLastCalledWith(
      expect.anything(),
      'standalone-resync',
      { timeoutMs: 70_000 },
      expect.any(String),
    );
    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'standalone-resync',
      sessionContext: { kind: 'standalone' },
      workspaceCwd: undefined,
      standaloneSession: {
        workingDirectory: { state: 'ready' },
      },
    });
  });

  // 【補足】epoch による再ロードの結果がアイドルなら、復元されたアクティブなプロンプトをクリアすることを確認する。
  it('clears restored active prompts when epoch reload is idle', async () => {
    const reloaded = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-epoch-idle',
      hasActivePrompt: true,
      events: async function* restoredPromptEpochReset() {
        yield {
          id: 6,
          v: 1,
          type: 'state_resync_required',
          data: { reason: 'epoch_reset' },
        } satisfies DaemonEvent;
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-epoch-idle',
      hasActivePrompt: false,
      events: createPendingEvents(reloaded),
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await reloaded.promise;
      await flushPromises();
    });

    expect(promptStatus).toBe('idle');
  });

  // 【補足】再試行可能な SSE エラーの後も、復元されたアクティブなプロンプトはストリーミング中のままであることを確認する。
  it('keeps restored active prompts streaming after retriable SSE errors', async () => {
    const streamFailed = createDeferred<void>();
    const session = createMockSession({
      hasActivePrompt: true,
      events: async function* restoredPromptThenRetriableError() {
        for (const event of [] as DaemonEvent[]) yield event;
        streamFailed.resolve();
        throw new Error('network reset');
      },
    });
    sdkMocks.sessions.push(session);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1000,
      maxReconnectDelayMs: 1000,
    });
    await act(async () => {
      await streamFailed.promise;
      await flushPromises();
    });

    expect(promptStatus).toBe('streaming');
  });

  // 【補足】再試行可能な SSE エラーの後も、ローカルで送信したプロンプトはアクティブなままであることを確認する。
  it('keeps locally submitted prompts active after retriable SSE errors', async () => {
    const accepted = createDeferred<NonBlockingPromptAccepted>();
    const streamFailed = createDeferred<void>();
    let callCount = 0;
    const events = vi.fn(async function* localPromptThenRetriableError(
      opts: { signal?: AbortSignal } = {},
    ) {
      callCount += 1;
      if (callCount === 1) {
        yield {
          id: 5,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'working' },
            },
          },
        } satisfies DaemonEvent;
        streamFailed.resolve();
        throw new Error('network reset');
      }
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) {
          resolve();
          return;
        }
        opts.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
    });
    const session = createMockSession({
      submitPrompt: vi.fn(() => accepted.promise),
      events,
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      actions = useDaemonActions();
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    const providerActions = requireActions(actions);

    await act(async () => {
      void providerActions.sendPrompt('keep running');
      accepted.resolve({ promptId: 'prompt-1', lastEventId: 10 });
      await streamFailed.promise;
      await wait(20);
      await flushPromises();
    });

    expect(events).toHaveBeenCalledTimes(2);
    expect(events.mock.calls[1]?.[0]).toMatchObject({
      sseConnectReason: 'transport_error',
    });
    expect(promptStatus).not.toBe('idle');
  });

  // 【補足】resync 要求の後も、復元されたアクティブなプロンプトはストリーミング中のままであることを確認する。
  it('keeps restored active prompts streaming after resync requests', async () => {
    const resyncSeen = createDeferred<void>();
    const reloaded = createDeferred<void>();
    const reloadedEvents = vi.fn(createPendingEvents(reloaded));
    const session = createMockSession({
      sessionId: 'session-restored-resync',
      hasActivePrompt: true,
      events: async function* restoredPromptThenResync() {
        resyncSeen.resolve();
        yield {
          id: 6,
          v: 1,
          type: 'state_resync_required',
          data: { reason: 'epoch_reset' },
        } satisfies DaemonEvent;
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-restored-resync',
      hasActivePrompt: true,
      events: reloadedEvents,
    });
    sdkMocks.sessions.push(session, reloadedSession);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1000,
      maxReconnectDelayMs: 1000,
    });
    await act(async () => {
      await resyncSeen.promise;
      await reloaded.promise;
      await flushPromises();
    });

    expect(promptStatus).toBe('streaming');
    expect(reloadedEvents.mock.calls[0]?.[0]).toMatchObject({
      sseConnectReason: 'state_resync',
    });
  });

  // 【補足】終端イベントのない replay されたユーザーターンから、アクティブなプロンプトを推測しないことを確認する。
  it('does not infer active prompts from replayed user turns without terminal events', async () => {
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'replayed prompt' },
              },
            },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(promptStatus).toBe('idle');
  });

  // 【補足】replay が turn_error で終わる場合、replay されたアシスタントのストリーミング表示を終了させることを確認する。
  it('finishes replayed assistant streaming when replay ends with turn_error', async () => {
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'partial replay' },
              },
            },
          },
          {
            id: 2,
            v: 1,
            type: 'turn_error',
            data: { message: 'model overloaded' },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      streamingState = useDaemonStreamingState();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(streamingState).toBe('idle');
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'partial replay', streaming: false },
      {
        kind: 'error',
        text: 'model overloaded',
        source: 'turn_error',
      },
    ]);
  });

  // 【補足】replay スナップショット内の完了済みターンを、それぞれ終了状態にすることを確認する。
  it('finishes each completed turn in replay snapshots', async () => {
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'first done' },
              },
            },
          },
          {
            id: 2,
            v: 1,
            type: 'turn_complete',
            data: { stopReason: 'end_turn' },
          },
          {
            id: 3,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'second done' },
              },
            },
          },
          {
            id: 4,
            v: 1,
            type: 'turn_complete',
            data: { stopReason: 'end_turn' },
          },
        ],
        liveJournal: [
          {
            id: 5,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'still running' },
              },
            },
          },
        ],
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks.filter((block) => block.kind === 'assistant')).toMatchObject([
      { text: 'first done', streaming: false },
      { text: 'second done', streaming: false },
      { text: 'still running', streaming: true },
    ]);
  });

  // 【補足】紐付いたプロンプトが replay された終端イベントで決着したとき、決着（settlement）を公開することを確認する。
  it('publishes a settlement when a replayed terminal settles a bound prompt', async () => {
    // A ring eviction mid-turn reloads the session; the turn's terminal then
    // arrives through the replay snapshot instead of the live stream. The
    // snapshot is released after injection and SSE resumes from `lastEventId`,
    // so the replay branch is the only place this settlement can be published.
    // 日本語
    // ターン途中のリングバッファ追い出し（ring eviction）でセッションが再ロードされ、ターンの終端イベントは
    // ライブストリームではなく replay スナップショット経由で届く。スナップショットは注入後に解放され、
    // SSE は `lastEventId` から再開するので、この決着を公開できる場所は replay の分岐だけである。
    const { sessions, resyncGate, reloaded } = createResyncReplayFixture({
      sessionId: 'session-settle-replay',
      reason: 'ring_evicted',
      terminalStopReason: 'end_turn',
    });
    sdkMocks.sessions.push(...sessions);
    const settlements: DaemonPromptSettledEvent[] = [];
    let actions: DaemonUiSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      useDaemonPromptSettled((event) => {
        settlements.push(event);
      });
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });

    let prompt: Promise<unknown> | undefined;
    await act(async () => {
      prompt = requireActions(actions).sendPrompt('hello');
      await flushPromises();
    });
    expect(settlements).toEqual([]);

    await act(async () => {
      resyncGate.resolve();
      await reloaded.promise;
      await flushPromises();
    });

    const pending = prompt;
    if (!pending) throw new Error('prompt was not started');
    await act(async () => {
      await expect(pending).resolves.toEqual({ stopReason: 'end_turn' });
      await flushPromises();
    });

    expect(settlements).toEqual([
      {
        sessionId: 'session-settle-replay',
        promptId: 'prompt-1',
        outcome: 'completed',
        stopReason: 'end_turn',
      },
    ]);
  });

  // 【補足】epoch リセットで紐付けが破棄された場合でも、replay された終端イベントの決着を公開することを確認する。
  it('publishes the replayed terminal when an epoch reset discards the binding', async () => {
    // `requestEpochResetReload` deletes the ActivePrompt before the reload, so
    // `settleActivePromptFromTurnEvent` returns false for the replayed
    // terminal; the admission-key gate must still publish it.
    // 日本語
    // `requestEpochResetReload` は再ロード前に ActivePrompt を削除するので、replay された終端に対して
    // `settleActivePromptFromTurnEvent` は false を返す。それでも受理キー（admission key）のゲートは決着を公開しなければならない。
    const { sessions, resyncGate, reloaded } = createResyncReplayFixture({
      sessionId: 'session-settle-epoch',
      reason: 'epoch_reset',
      terminalStopReason: 'end_turn',
    });
    sdkMocks.sessions.push(...sessions);
    const settlements: DaemonPromptSettledEvent[] = [];
    let actions: DaemonUiSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      useDaemonPromptSettled((event) => {
        settlements.push(event);
      });
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });

    let prompt: Promise<unknown> | undefined;
    await act(async () => {
      prompt = requireActions(actions).sendPrompt('hello');
      await flushPromises();
    });
    expect(settlements).toEqual([]);

    await act(async () => {
      resyncGate.resolve();
      await reloaded.promise;
      await flushPromises();
    });

    // The epoch reset aborts the local binding, so the submitter's promise
    // resolves as `cancelled` while the replayed terminal publishes a
    // `completed` settlement. Pin the cancelled resolution so the
    // contradiction is observable instead of silently discarded.
    // 日本語
    // epoch リセットはローカルの紐付けを中断するので、送信側の Promise は `cancelled` で解決する一方、
    // replay された終端は `completed` の決着を公開する。この矛盾が黙って捨てられず観測できるよう、cancelled での解決を固定する。
    const pending = prompt;
    if (!pending) throw new Error('prompt was not started');
    await act(async () => {
      await expect(pending).resolves.toEqual({ stopReason: 'cancelled' });
      await flushPromises();
    });

    expect(settlements).toEqual([
      {
        sessionId: 'session-settle-epoch',
        promptId: 'prompt-1',
        outcome: 'completed',
        stopReason: 'end_turn',
      },
    ]);
  });

  // 【補足】プロンプトをキャンセルした後に replay で届いた cancelled 終端イベントの決着を公開することを確認する。
  it('publishes a replayed cancelled terminal after the prompt was cancelled', async () => {
    // `cancel()` removes the ActivePrompt (deletes it in `finally`) but the
    // admission key survives; a `turn_complete{stopReason:'cancelled'}` that
    // only reaches the client through replay must still be published.
    // 日本語
    // `cancel()` は ActivePrompt を取り除く（`finally` で削除する）が受理キーは残る。
    // replay 経由でしかクライアントに届かない `turn_complete{stopReason:'cancelled'}` も公開されなければならない。
    const resyncGate = createDeferred<void>();
    const reloaded = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-settle-cancel',
      submitPrompt: vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 9,
      })),
      events: async function* cancelThenResync(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          resyncGate.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          id: 10,
          v: 1,
          type: 'state_resync_required',
          data: { reason: 'ring_evicted' },
        } satisfies DaemonEvent;
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-settle-cancel',
      events: createPendingEvents(reloaded),
      replaySnapshot: {
        compactedReplay: [
          {
            id: 11,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'replayed answer' },
              },
            },
          },
          {
            id: 12,
            v: 1,
            type: 'turn_complete',
            data: { promptId: 'prompt-1', stopReason: 'cancelled' },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);
    const settlements: DaemonPromptSettledEvent[] = [];
    let actions: DaemonUiSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      useDaemonPromptSettled((event) => {
        settlements.push(event);
      });
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });

    let prompt: Promise<unknown> | undefined;
    await act(async () => {
      prompt = requireActions(actions).sendPrompt('hello');
      await flushPromises();
    });
    await act(async () => {
      await requireActions(actions).cancel();
      await flushPromises();
    });
    expect(settlements).toEqual([]);

    await act(async () => {
      resyncGate.resolve();
      await reloaded.promise;
      await flushPromises();
    });

    // `cancel()` aborts the local binding, so the submitter's promise resolves
    // `cancelled` — matching the replayed `cancelled` settlement below. Observe
    // the promise to keep this consistent with the resync siblings above.
    // 日本語
    // `cancel()` はローカルの紐付けを中断するので、送信側の Promise は `cancelled` で解決する — 下の replay された
    // `cancelled` 決着と一致する。上の resync 系の兄弟テストと揃えるため、この Promise も観測する。
    const pending = prompt;
    if (!pending) throw new Error('prompt was not started');
    await act(async () => {
      await expect(pending).resolves.toEqual({ stopReason: 'cancelled' });
      await flushPromises();
    });

    expect(settlements).toEqual([
      {
        sessionId: 'session-settle-cancel',
        promptId: 'prompt-1',
        outcome: 'cancelled',
        stopReason: 'cancelled',
      },
    ]);
  });

  // 【補足】初回 attach で完了済みターンが replay されても、決着を公開しないことを確認する（通常の履歴読み込みは静か）。
  it('does not publish settlements when a first attach replays a finished turn', async () => {
    // Ordinary history loading stays silent: with no locally bound prompt the
    // replay branch settles nothing, so it must not publish either.
    // 日本語
    // 通常の履歴読み込みは静かなまま: ローカルに紐付いたプロンプトがなければ replay の分岐は何も決着させないので、公開もしてはならない。
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'already finished' },
              },
            },
          },
          {
            id: 2,
            v: 1,
            type: 'turn_complete',
            data: { promptId: 'prompt-1', stopReason: 'end_turn' },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    const settlements: DaemonPromptSettledEvent[] = [];

    function Harness() {
      useDaemonPromptSettled((event) => {
        settlements.push(event);
      });
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(settlements).toEqual([]);
  });

  // 【補足】turn_error フレームにエラーコードがない場合、決着のエラーコードを既定値 turn_error にすることを確認する。
  it('defaults the settlement error code when a turn_error frame omits it', async () => {
    // `matchTurnEvent` rejects the submitter's promise with
    // `DaemonHttpError(500, data.code ?? 'turn_error', …)`. The published
    // settlement reports the same failure, so it must apply the same default
    // rather than dropping the field.
    // 日本語
    // `matchTurnEvent` は送信側の Promise を `DaemonHttpError(500, data.code ?? 'turn_error', …)` で reject する。
    // 公開される決着も同じ失敗を報告するので、フィールドを落とさず同じ既定値を適用しなければならない。
    const turnError = createDeferred<void>();
    const session = createMockSession({
      submitPrompt: vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 10,
      })),
      events: async function* codelessTurnError(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          turnError.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          v: 1,
          id: 11,
          type: 'turn_error',
          timestamp: '2025-01-01T00:00:00.000Z',
          sessionId: 'session-1',
          data: { promptId: 'prompt-1', message: 'Loop detected' },
        };
      },
    });
    sdkMocks.sessions.push(session);
    const settlements: DaemonPromptSettledEvent[] = [];
    let actions: DaemonUiSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      useDaemonPromptSettled((event) => {
        settlements.push(event);
      });
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });

    let rejection: unknown;
    await act(async () => {
      // Attach the handler up front: the terminal below rejects this promise
      // inside the provider's own flush, before any assertion can await it.
      // 日本語
      // ハンドラを先に付けておく: 下の終端イベントはプロバイダー自身の flush の中でこの Promise を reject するため、
      // assertion が await するより前に reject が起きる。
      const prompt = requireActions(actions).sendPrompt('hello');
      void prompt.catch((error: unknown) => {
        rejection = error;
      });
      await flushPromises();
    });

    await act(async () => {
      turnError.resolve();
      await flushPromises();
    });

    // One failure, two reports: the submitter's `DaemonHttpError` exposes the
    // code as `body`, the host's settlement as `error.code`. Both default to
    // `turn_error` when the frame carries no code.
    // 日本語
    // 1 つの失敗に 2 つの報告: 送信側の `DaemonHttpError` はコードを `body` として、ホスト向けの決着は
    // `error.code` として公開する。フレームにコードがなければ、どちらも既定値 `turn_error` になる。
    expect(rejection).toBeInstanceOf(DaemonHttpError);
    expect((rejection as DaemonHttpError).message).toBe('Loop detected');
    expect((rejection as DaemonHttpError).body).toBe('turn_error');
    expect(settlements).toEqual([
      {
        sessionId: 'session-1',
        promptId: 'prompt-1',
        outcome: 'failed',
        error: { message: 'Loop detected', code: 'turn_error' },
      },
    ]);
  });

  // 【補足】同じライブの終端イベントが 2 回届いても、決着は 1 回だけ公開することを確認する。
  it('publishes one settlement when the same live terminal is delivered twice', async () => {
    // The wire can hand the same terminal over twice: a resumed stream
    // re-delivering its last frame, or a proxy re-emitting one. The live
    // publish is not gated on local admission — `promptSettledFromTurnEvent`
    // builds a settlement for any terminal carrying a prompt id — so the
    // published-key set in `publishPromptSettlement` is the only thing keeping
    // one terminal from reaching hosts twice. Deleting its
    // `publishedPromptSettlementsRef.current.has(key)` early return turns this
    // red with two identical settlements.
    // 日本語
    // 同じ終端イベントが 2 回届くことがある: 再開したストリームが最後のフレームを再送する場合や、プロキシが再発行する場合。
    // ライブでの公開はローカルの受理に依存しない — `promptSettledFromTurnEvent` は prompt id を持つ任意の終端から
    // 決着を作る — ので、1 つの終端がホストへ 2 回届くのを防いでいるのは `publishPromptSettlement` の公開済みキー集合だけ。
    // その `publishedPromptSettlementsRef.current.has(key)` による早期 return を消すと、同一の決着 2 件でこのテストが失敗する。
    const terminalGate = createDeferred<void>();
    const session = createMockSession({
      sessionId: 'session-settle-dedupe',
      submitPrompt: vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 10,
      })),
      events: async function* duplicatedTerminal(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          terminalGate.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          id: 11,
          v: 1,
          type: 'turn_complete',
          promptId: 'prompt-1',
          data: { promptId: 'prompt-1', stopReason: 'end_turn' },
        } satisfies DaemonEvent;
        yield {
          id: 12,
          v: 1,
          type: 'turn_complete',
          promptId: 'prompt-1',
          data: { promptId: 'prompt-1', stopReason: 'end_turn' },
        } satisfies DaemonEvent;
        await new Promise<void>((resolve) =>
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
      },
    });
    sdkMocks.sessions.push(session);
    const settlements: DaemonPromptSettledEvent[] = [];
    let actions: DaemonUiSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      useDaemonPromptSettled((event) => {
        settlements.push(event);
      });
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });

    let prompt: Promise<unknown> | undefined;
    await act(async () => {
      prompt = requireActions(actions).sendPrompt('hello');
      await flushPromises();
    });
    expect(settlements).toEqual([]);

    await act(async () => {
      terminalGate.resolve();
      await flushPromises();
    });

    const pending = prompt;
    if (!pending) throw new Error('prompt was not started');
    await act(async () => {
      await expect(pending).resolves.toEqual({ stopReason: 'end_turn' });
      await flushPromises();
    });

    // Both frames settled the same `(sessionId, promptId)`; only one is
    // published, and the submitter's own promise resolves once.
    // 日本語
    // 両方のフレームは同じ `(sessionId, promptId)` を決着させる。公開されるのは 1 件だけで、送信側自身の Promise も 1 回だけ解決する。
    expect(settlements).toEqual([
      {
        sessionId: 'session-settle-dedupe',
        promptId: 'prompt-1',
        outcome: 'completed',
        stopReason: 'end_turn',
      },
    ]);
  });

  // 【補足】決着に終端フレームの送信元（originatorClientId）を載せることを確認する。
  it('carries the terminal frame originator on the settlement', async () => {
    // The composer's take-back of a cancelled prompt recognises its own turn
    // by this stamp when the cancel cut the admission response short, so the
    // envelope's `originatorClientId` must survive into the settlement.
    // 日本語
    // キャンセルされたプロンプトを入力欄に取り戻す処理は、キャンセルで受理応答が途中で切れた場合、
    // この刻印で自分のターンを識別する。そのためエンベロープの `originatorClientId` は決着まで引き継がれなければならない。
    const terminalGate = createDeferred<void>();
    const session = createMockSession({
      sessionId: 'session-settle-originator',
      submitPrompt: vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 10,
      })),
      events: async function* stampedTerminal(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          terminalGate.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          id: 11,
          v: 1,
          type: 'turn_complete',
          promptId: 'prompt-1',
          originatorClientId: 'client-submitter',
          data: { promptId: 'prompt-1', stopReason: 'cancelled' },
        } satisfies DaemonEvent;
        await new Promise<void>((resolve) =>
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
      },
    });
    sdkMocks.sessions.push(session);
    const settlements: DaemonPromptSettledEvent[] = [];
    let actions: DaemonUiSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      useDaemonPromptSettled((event) => {
        settlements.push(event);
      });
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });

    let prompt: Promise<unknown> | undefined;
    await act(async () => {
      prompt = requireActions(actions).sendPrompt('hello');
      await flushPromises();
    });
    await act(async () => {
      terminalGate.resolve();
      await flushPromises();
    });
    const pending = prompt;
    if (!pending) throw new Error('prompt was not started');
    await act(async () => {
      await expect(pending).resolves.toEqual({ stopReason: 'cancelled' });
      await flushPromises();
    });

    expect(settlements).toEqual([
      {
        sessionId: 'session-settle-originator',
        promptId: 'prompt-1',
        originatorClientId: 'client-submitter',
        outcome: 'cancelled',
        stopReason: 'cancelled',
      },
    ]);
  });

  // 【補足】同じプロンプトを対象に journal 修復が進行中の間は、ライブの決着公開を保留することを確認する。
  it('withholds the live settlement while a journal repair targets the same prompt', async () => {
    // The load arms a live-journal repair for `prompt-live` and the same
    // prompt's terminal then arrives on the live stream. Publishing there
    // would certify the truncated projection as the turn's final message, and
    // the key burn makes it uncorrectable, so the live path withholds it until
    // the repair resolves. Dropping `!repairTargetsTerminal` from the publish
    // condition turns this red.
    // 日本語
    // ロードは `prompt-live` に対する live-journal 修復を準備し、その後同じプロンプトの終端がライブストリームで届く。
    // そこで公開すると切り詰められた投影（projection）をターンの最終メッセージとして確定させてしまい、
    // キーが消費済みになるため訂正もできない。そのためライブ経路は修復が完了するまで公開を保留する。
    // 公開条件から `!repairTargetsTerminal` を外すとこのテストは失敗する。
    const terminalGate = createDeferred<void>();
    const initialSession = createMockSession({
      sessionId: 'session-settle-repair',
      hasActivePrompt: true,
      lastEventId: 5,
      replaySnapshot: {
        compactedReplay: [],
        liveJournal: [
          {
            v: 1,
            type: 'history_truncated',
            promptId: 'prompt-live',
            data: {
              reason: 'replay_window_exceeded',
              scope: 'live_journal',
              truncatedEvents: 2,
              retainedEvents: 1,
              maxBytes: 512,
              maxEvents: 1,
              fullTranscriptAvailable: true,
            },
          },
          {
            id: 5,
            v: 1,
            type: 'session_update',
            promptId: 'prompt-live',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'retained tail' },
              },
            },
          },
        ],
      },
      events: async function* matchingTerminal(
        options: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          terminalGate.promise,
          new Promise<void>((resolve) =>
            options.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (options.signal?.aborted) return;
        yield {
          id: 6,
          v: 1,
          type: 'turn_complete',
          promptId: 'prompt-live',
          data: { promptId: 'prompt-live', stopReason: 'end_turn' },
        } satisfies DaemonEvent;
        await new Promise<void>((resolve) =>
          options.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
      },
    });
    // The repair reload reads the whole turn back. Its replay publishes
    // nothing here either — the prompt was never locally bound — so the
    // assertion below cannot be satisfied by a second, post-repair publish.
    // 日本語
    // 修復のための再ロードはターン全体を読み戻す。その replay もここでは何も公開しない — このプロンプトは
    // ローカルに紐付いていない — ので、下の assertion が修復後の 2 回目の公開で満たされることはない。
    const repairedSession = createMockSession({
      sessionId: 'session-settle-repair',
      lastEventId: 7,
      replaySnapshot: {
        compactedReplay: [
          {
            id: 4,
            v: 1,
            type: 'session_update',
            promptId: 'prompt-live',
            data: {
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'long prompt' },
              },
            },
          },
          {
            id: 5,
            v: 1,
            type: 'session_update',
            promptId: 'prompt-live',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'repaired answer' },
              },
            },
          },
          {
            id: 6,
            v: 1,
            type: 'turn_complete',
            promptId: 'prompt-live',
            data: { promptId: 'prompt-live', stopReason: 'end_turn' },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(initialSession, repairedSession);
    const settlements: DaemonPromptSettledEvent[] = [];

    function Harness() {
      useDaemonPromptSettled((event) => {
        settlements.push(event);
      });
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      terminalGate.resolve();
      await flushPromises();
      await flushTranscriptDispatch();
    });

    expect(settlements).toEqual([]);
    // Positive control: the episode really was armed for this prompt, and the
    // terminal really did trigger the repair reload rather than being ignored.
    // 日本語
    // 陽性対照（positive control）: このエピソードは確かにこのプロンプト向けに準備され、終端は無視されたのではなく確かに修復の再ロードを引き起こした。
    await act(async () => {
      await vi.waitFor(() =>
        expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(2),
      );
      await flushPromises();
    });
    // Current behavior, not desired, pinned deliberately: the replay publish is
    // gated on local admission and this prompt was never admitted, so the
    // settlement the live path withheld is never re-published (#12230).
    // 日本語
    // 望ましい挙動ではなく現在の挙動を意図的に固定している: replay の公開はローカルの受理を条件とし、
    // このプロンプトは受理されていないので、ライブ経路が保留した決着は二度と公開されない（#12230）。
    expect(settlements).toEqual([]);
  });

  // 【補足】useOptionalDaemonPromptSettled フックの検証: プロバイダー外では何もしない（例外にしない）、内側では決着を届ける、
  // リスナーを差し替えたら最新のリスナーに届ける。
  it('useOptionalDaemonPromptSettled is a no-op outside a provider, delivers inside one, and tracks updated listeners', async () => {
    // 1) Outside DaemonSessionProvider: must not throw.
    // 1) DaemonSessionProvider の外: 例外を投げてはならない。
    const orphanContainer = document.createElement('div');
    document.body.append(orphanContainer);
    const orphanRoot = createRoot(orphanContainer);
    function OrphanHarness() {
      useOptionalDaemonPromptSettled(() => {});
      return null;
    }
    try {
      await act(async () => {
        orphanRoot.render(<OrphanHarness />);
      });
    } finally {
      await act(async () => {
        orphanRoot.unmount();
      });
      orphanContainer.remove();
    }

    // 2) Inside DaemonSessionProvider: receives fired settlement, and after
    // re-rendering with a new listener, the latest listener receives the next.
    // 日本語
    // 2) DaemonSessionProvider の内側: 発火した決着を受け取り、新しいリスナーで再レンダーした後は、最新のリスナーが次の決着を受け取る。
    const firstBatch: DaemonPromptSettledEvent[] = [];
    const secondBatch: DaemonPromptSettledEvent[] = [];
    let currentListener = (event: DaemonPromptSettledEvent) => {
      firstBatch.push(event);
    };
    let rerenderHarness!: () => void;
    let actions: DaemonUiSessionActions | undefined;
    const firstGate = createDeferred<void>();
    const secondGate = createDeferred<void>();
    let submitCount = 0;
    const session = createMockSession({
      sessionId: 'session-optional-settled',
      submitPrompt: vi.fn(async () => {
        submitCount += 1;
        return {
          promptId: `prompt-${submitCount}`,
          lastEventId: submitCount * 10 - 1,
        };
      }),
      events: async function* twoSettlements(
        opts: { signal?: AbortSignal } = {},
      ) {
        const waitGate = (gate: Promise<void>) =>
          Promise.race([
            gate,
            new Promise<void>((resolve) =>
              opts.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              }),
            ),
          ]);
        await waitGate(firstGate.promise);
        if (opts.signal?.aborted) return;
        yield {
          id: 10,
          v: 1,
          type: 'turn_complete' as const,
          data: { promptId: 'prompt-1', stopReason: 'end_turn' },
        };
        await waitGate(secondGate.promise);
        if (opts.signal?.aborted) return;
        yield {
          id: 20,
          v: 1,
          type: 'turn_complete' as const,
          data: { promptId: 'prompt-2', stopReason: 'end_turn' },
        };
      },
    });
    sdkMocks.sessions.push(session);

    function ProviderHarness() {
      const [, bump] = useState(0);
      rerenderHarness = () => bump((n) => n + 1);
      actions = useDaemonActions();
      useOptionalDaemonPromptSettled(currentListener);
      return null;
    }

    await renderWithProvider(<ProviderHarness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });

    let firstPrompt: Promise<unknown> | undefined;
    await act(async () => {
      firstPrompt = requireActions(actions).sendPrompt('first');
      await flushPromises();
    });
    await act(async () => {
      firstGate.resolve();
      await expect(firstPrompt).resolves.toEqual({ stopReason: 'end_turn' });
      await flushPromises();
    });
    expect(firstBatch).toEqual([
      {
        sessionId: 'session-optional-settled',
        promptId: 'prompt-1',
        outcome: 'completed',
        stopReason: 'end_turn',
      },
    ]);

    // Swap listener and trigger a second settlement.
    // リスナーを差し替えて、2 回目の決着を発生させる。
    currentListener = (event: DaemonPromptSettledEvent) => {
      secondBatch.push(event);
    };
    await act(async () => {
      rerenderHarness();
    });
    let secondPrompt: Promise<unknown> | undefined;
    await act(async () => {
      secondPrompt = requireActions(actions).sendPrompt('second');
      await flushPromises();
    });
    await act(async () => {
      secondGate.resolve();
      await expect(secondPrompt).resolves.toEqual({ stopReason: 'end_turn' });
      await flushPromises();
    });
    expect(firstBatch).toHaveLength(1);
    expect(secondBatch).toEqual([
      {
        sessionId: 'session-optional-settled',
        promptId: 'prompt-2',
        outcome: 'completed',
        stopReason: 'end_turn',
      },
    ]);
  });

  // 【補足】replay の状態イベントで、新しい接続ステータスを上書きしないことを確認する。
  it('does not let replay state events overwrite fresh connection status', async () => {
    sdkMocks.workspaceProviders.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      current: { authType: 'openai', modelId: 'provider-model' },
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'openai',
          current: true,
          models: [
            {
              modelId: 'provider-model',
              name: 'Provider Model',
              contextLimit: 1000,
              isCurrent: true,
            },
            {
              modelId: 'fresh-model',
              name: 'Fresh Model',
              contextLimit: 2000,
              isCurrent: false,
            },
          ],
        },
      ],
    });
    const session = createMockSession({
      context: vi.fn(async () => ({
        v: 1 as const,
        sessionId: 'session-1',
        workspaceCwd: '/mock-workspace',
        state: {
          modes: { currentModeId: 'fresh-mode' },
          models: { currentModelId: 'fresh-model' },
        },
      })),
      supportedCommands: vi.fn(async () => ({
        v: 1 as const,
        sessionId: 'session-1',
        availableCommands: [
          {
            name: 'fresh-command',
            description: 'Fresh command',
            input: null,
            _meta: { source: 'builtin' },
          },
        ],
        availableSkills: ['fresh-skill'],
      })),
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'approval_mode_changed',
            data: { next: 'stale-mode' },
          },
          {
            id: 2,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'available_commands_update',
                availableCommands: [
                  {
                    name: 'stale-command',
                    description: 'Stale command',
                    input: null,
                    _meta: { source: 'builtin' },
                  },
                ],
                availableSkills: ['stale-skill'],
              },
            },
          },
          {
            id: 3,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'replayed answer' },
              },
            },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      connection = useDaemonConnection();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'assistant',
          text: 'replayed answer',
        }),
      ]),
    );
    expect(connection).toMatchObject({
      currentMode: 'fresh-mode',
      currentModel: 'fresh-model',
      contextWindow: 2000,
      skills: ['fresh-skill'],
    });
    expect(connection?.commands?.map((command) => command.name)).toEqual([
      'fresh-command',
      'fresh-skill',
    ]);
  });

  // 【補足】セッションの context にモデルがない場合、プロバイダーの現在のモデルを使うことを確認する。
  it('uses providers current model when session context has no model', async () => {
    sdkMocks.workspaceProviders.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      current: { authType: 'openai', modelId: 'provider-default' },
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'openai',
          current: true,
          models: [
            {
              modelId: 'provider-default',
              name: 'Provider Default',
              contextLimit: 4096,
              isCurrent: true,
            },
          ],
        },
      ],
    });
    const session = createMockSession({
      context: vi.fn(async () => ({
        v: 1 as const,
        sessionId: 'session-1',
        workspaceCwd: '/mock-workspace',
        state: { modes: { currentModeId: 'default' } },
      })),
    });
    sdkMocks.sessions.push(session);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      currentModel: 'provider-default',
      contextWindow: 4096,
    });
  });

  // 【補足】attach 時に、replay 内の最新の使用量（usage）から tokenCount（使用トークン数）を初期化することを確認する。
  it('seeds tokenCount from the latest replay usage on attach', async () => {
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'old answer' },
                _meta: { usage: { inputTokens: 11_000, totalTokens: 12_000 } },
              },
            },
          },
          {
            id: 2,
            v: 1,
            type: 'turn_complete',
            data: { stopReason: 'end_turn' },
          },
          {
            id: 3,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'latest answer' },
                _meta: { usage: { inputTokens: 23_000, totalTokens: 25_000 } },
              },
            },
          },
          {
            id: 4,
            v: 1,
            type: 'turn_complete',
            data: { stopReason: 'end_turn' },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection?.tokenCount).toBe(23_000);
    expect(connection?.tokenUsage).toEqual({
      inputTokens: 23_000,
      totalTokens: 25_000,
    });
  });

  // 【補足】replay に使用量がない SSE 再購読をまたいで、メモリ上の tokenCount を保持することを確認する。
  it('keeps the in-memory tokenCount across SSE re-subscribe when replay has no usage', async () => {
    const events = vi.fn(async function* usageThenReusableEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      if (events.mock.calls.length === 1) {
        const event: DaemonEvent = {
          id: 5,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'counted' },
              _meta: { usage: { inputTokens: 7_000, totalTokens: 7_500 } },
            },
          },
        };
        yield event;
        return;
      }
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) {
          resolve();
          return;
        }
        opts.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
      yield* [];
    });
    const session = createMockSession({ events });
    sdkMocks.sessions.push(session);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(5);
      await flushPromises();
    });

    // The stream ended once and the provider re-subscribed on the same
    // session object; its (empty) original replay snapshot must not reset
    // the live count.
    // 日本語
    // ストリームが一度終了し、プロバイダーは同じセッションオブジェクトに再購読した。
    // その（空の）元の replay スナップショットがライブのカウントをリセットしてはならない。
    expect(events).toHaveBeenCalledTimes(2);
    expect(connection?.tokenCount).toBe(7_000);
    expect(connection?.tokenUsage).toEqual({
      inputTokens: 7_000,
      totalTokens: 7_500,
    });
  });

  // 【補足】再接続で別のセッションが attach され、replay に使用量がない場合は tokenCount をリセットすることを確認する。
  it('resets tokenCount when reconnect attaches a different session without replay usage', async () => {
    const firstEvents = createClosableEvents();
    const firstSession = createMockSession({
      sessionId: 'session-usage-a',
      events: async function* usageThenGoneEvents() {
        const event: DaemonEvent = {
          id: 5,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'counted' },
              _meta: { usage: { inputTokens: 7_000, totalTokens: 7_500 } },
            },
          },
        };
        yield event;
        await firstEvents.closed.promise;
        yield* [];
        throw Object.assign(new Error('missing session'), { status: 404 });
      },
    });
    const secondSession = createMockSession({
      sessionId: 'session-usage-b',
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(firstSession, secondSession);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection?.tokenCount).toBe(7_000);
    expect(connection?.tokenUsage).toEqual({
      inputTokens: 7_000,
      totalTokens: 7_500,
    });

    firstEvents.close();
    await act(async () => {
      await wait(20);
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'disconnected',
      error: 'missing session',
    });
    expect(connection?.missingSession).not.toBe(true);
    expect(connection?.sessionId).toBeUndefined();
  });

  // 【補足】replay スナップショット内のイベントからも、ワークスペースイベントシグナルを更新することを確認する。
  it('bumps workspace event signals from replay snapshot events', async () => {
    const session = createMockSession({
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'memory_changed',
            data: {
              scope: 'workspace',
              filePath: '/mock-workspace/QWEN.md',
              mode: 'append',
              bytesWritten: 12,
            },
          },
          {
            id: 2,
            v: 1,
            type: 'agent_changed',
            data: {
              change: 'updated',
              name: 'reviewer',
              level: 'project',
            },
          },
          {
            id: 3,
            v: 1,
            type: 'artifact_changed',
            data: {
              sessionId: 'session-1',
              change: { action: 'removed', artifactId: 'artifact-1' },
            },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    let signals: DaemonWorkspaceEventSignals | undefined;

    function Harness() {
      signals = useDaemonWorkspaceEventSignals();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(signals).toMatchObject({
      memoryVersion: 1,
      agentsVersion: 1,
      toolsVersion: 0,
      mcpVersion: 0,
      artifactsVersion: 0,
      initVersion: 0,
      authVersion: 0,
    });
  });

  // 【補足】モデルの活動（request の実行状況）を、ツール更新（callId ごと）と混同せずに別々に扱うことを確認する。
  it.each([
    {
      callId: 'mcp-app-success',
      terminalStatus: 'completed',
      expectedPrompt: 'idle',
    },
    {
      callId: 'mcp-app-error',
      terminalStatus: 'failed',
      expectedPrompt: 'idle',
    },
    {
      callId: 'model-tool-call',
      terminalStatus: 'completed',
      expectedPrompt: 'streaming',
    },
  ])(
    'keeps model activity separate from $callId tool updates',
    async ({ callId, terminalStatus, expectedPrompt }) => {
      const startTool = createDeferred<void>();
      const finishTool = createDeferred<void>();
      const session = createMockSession({
        replaySnapshot: createTextReplaySnapshot('Model answer completed'),
        events: async function* appToolEvents(
          opts: { signal?: AbortSignal } = {},
        ) {
          await startTool.promise;
          if (opts.signal?.aborted) return;
          yield {
            id: 3,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: callId,
                title: 'Get embed token',
                status: 'in_progress',
              },
            },
          };
          await finishTool.promise;
          if (opts.signal?.aborted) return;
          yield {
            id: 4,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: callId,
                status: terminalStatus,
              },
            },
          };
          yield* createPendingEvents(createDeferred<void>())(opts);
        },
      });
      sdkMocks.sessions.push(session);
      let promptStatus: ReturnType<typeof useDaemonPromptStatus> | undefined;
      let streaming: ReturnType<typeof useDaemonStreamingState> | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      function Harness() {
        promptStatus = useDaemonPromptStatus();
        streaming = useDaemonStreamingState();
        blocks = useDaemonTranscriptBlocks();
        return null;
      }
      await renderWithProvider(<Harness />, { autoConnect: true });
      expect(promptStatus).toBe('idle');
      await act(async () => {
        startTool.resolve();
        await flushPromises();
        await flushTranscriptDispatch();
      });
      expect(blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'tool',
            toolCallId: callId,
            status: 'in_progress',
          }),
        ]),
      );
      expect(promptStatus).toBe(expectedPrompt);
      if (expectedPrompt === 'idle') expect(streaming).toBe('idle');
      else expect(streaming).not.toBe('idle');
      await act(async () => {
        finishTool.resolve();
        await flushPromises();
        await flushTranscriptDispatch();
      });
      expect(blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'tool',
            toolCallId: callId,
            status: terminalStatus,
          }),
        ]),
      );
      expect(promptStatus).toBe(expectedPrompt);
      if (expectedPrompt === 'idle') expect(streaming).toBe('idle');
    },
  );

  // 【補足】プロンプトのアクションが動いていない（受動的に受信しているだけの）場合、アシスタントのストリーミング表示を終了させることを確認する。
  it('finishes passive assistant streaming when no prompt action is active', async () => {
    vi.useFakeTimers();
    try {
      const session = createMockSession({
        events: async function* passiveAssistantEvents(
          opts: { signal?: AbortSignal } = {},
        ) {
          yield {
            id: 9,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'passive' },
              },
            },
          };
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        },
      });
      sdkMocks.sessions.push(session);
      let blocks: readonly DaemonTranscriptBlock[] = [];

      function Harness() {
        blocks = useDaemonTranscriptBlocks();
        return null;
      }

      await renderWithProvider(<Harness />, { autoConnect: true });
      await act(async () => {
        await flushPromises();
        // Advance through the transcript batching window so the passive
        // assistant chunk lands before asserting.
        // 日本語
        // transcript のバッチ化期間を進め、受動的なアシスタントチャンクが反映されてから assert する。
        await vi.advanceTimersByTimeAsync(20);
        await flushPromises();
      });
      expect(blocks).toMatchObject([
        { kind: 'assistant', text: 'passive', streaming: true },
      ]);

      await act(async () => {
        vi.advanceTimersByTime(3000);
        await flushPromises();
      });

      expect(blocks).toMatchObject([
        { kind: 'assistant', text: 'passive', streaming: false },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】#9487 の回帰テスト群: 他クライアントが実行中のターンを観測するだけのペイン（observer）で、
  // 長く沈黙するツール実行中もローディング表示を維持し、デーモンのライブ状態などの正しい合図でだけ決着させることを検証する。
  describe('observed turn loading across silent tool gaps (#9487)', () => {
    // An observer pane is one that did not submit the running prompt — a
    // refreshed page, a second tab, a split pane, or a turn driven by a
    // scheduler. It only has the event stream to go on, and a single tool call
    // routinely runs far longer than the passive settle window without
    // emitting anything.
    // 日本語
    // observer ペインとは、実行中のプロンプトを自分では送信していないペインのこと — 再読み込みしたページ、
    // 2 つ目のタブ、分割ペイン、スケジューラーが駆動するターンなど。手がかりはイベントストリームだけであり、
    // 1 回のツール呼び出しが何も出力しないまま、受動的な決着判定の待ち時間（passive settle window）より
    // ずっと長く走ることはよくある。
    // 【補足】ユーザーメッセージとアシスタントの最初のチャンクを流した後、silentToolGap が解決するまで沈黙し、
    // その後 turn_complete を流すセッションを作る（他クライアント client-other が送信したターンを観測する状況）。
    function createObservedSparseTurnSession(
      silentToolGap: { promise: Promise<void> },
      sessionId?: string,
    ) {
      return createMockSession({
        sessionId,
        events: async function* observedSparseTurn(
          opts: { signal?: AbortSignal } = {},
        ) {
          yield {
            id: 9,
            v: 1,
            type: 'session_update',
            originatorClientId: 'client-other',
            data: {
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'run long task' },
              },
            },
          };
          yield {
            id: 10,
            v: 1,
            type: 'session_update',
            originatorClientId: 'client-other',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'starting' },
              },
            },
          };
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
            void silentToolGap.promise.then(() => resolve());
          });
          if (opts.signal?.aborted) return;
          yield {
            id: 11,
            v: 1,
            type: 'turn_complete',
            timestamp: '2025-01-01T00:00:00.000Z',
            sessionId: 'session-1',
            data: { stopReason: 'end_turn' },
          };
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        },
      });
    }

    let promptStatus: ReturnType<typeof useDaemonPromptStatus> = 'idle';
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';
    let actions: DaemonSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      promptStatus = useDaemonPromptStatus();
      streamingState = useDaemonStreamingState();
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    const streamingAssistantBlocks = () =>
      blocks.filter(
        (block) => block.kind === 'assistant' && block.streaming === true,
      );

    beforeEach(() => {
      promptStatus = 'idle';
      streamingState = 'idle';
      actions = undefined;
      blocks = [];
    });

    // 【補足】デーモンがターンを決着させた時点でまだバッファ内にあるチャンクを、閉じるブロックへ取り込むことを確認する。
    it('closes a chunk still buffered when the daemon settles the turn', async () => {
      vi.useFakeTimers();
      try {
        // The backstop reads the store to decide what to close, but transcript
        // events are batched for TRANSCRIPT_DISPATCH_BATCH_MS. A chunk burst
        // still inside that window when live state flips must be folded into
        // the block this settle closes — otherwise it lands after the
        // `assistant.done`, the reducer mints a fresh streaming block, and
        // nothing is left to close it: the message keeps a streaming cursor
        // for the life of the pane.
        // 日本語
        // バックストップ（最終手段の決着処理）は、何を閉じるかをストアを読んで決めるが、transcript イベントは
        // TRANSCRIPT_DISPATCH_BATCH_MS の間バッチ化される。ライブ状態が切り替わった時点でまだその期間内にある
        // チャンクの連続は、この決着が閉じるブロックへ畳み込まなければならない。そうしないと `assistant.done` の後に届き、
        // reducer が新しいストリーミングブロックを作り、それを閉じるものが何もなくなる: メッセージがペインの寿命の間
        // ずっとストリーミング中のカーソルを持ち続けることになる。
        const tailGate = createDeferred<void>();
        const chunk = (id: number, text: string) => ({
          id,
          v: 1,
          type: 'session_update',
          originatorClientId: 'client-other',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text },
            },
          },
        });
        sdkMocks.sessions.push(
          createMockSession({
            events: async function* bufferedTail(
              opts: { signal?: AbortSignal } = {},
            ) {
              yield chunk(9, 'starting');
              await tailGate.promise;
              yield chunk(10, ' tail');
              await new Promise<void>((resolve) => {
                if (opts.signal?.aborted) {
                  resolve();
                  return;
                }
                opts.signal?.addEventListener('abort', () => resolve(), {
                  once: true,
                });
              });
            },
          }),
        );

        await renderWithProvider(<Harness />, { autoConnect: true });
        await act(async () => {
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(streamingAssistantBlocks()).toHaveLength(1);

        await act(async () => {
          actions?.setDaemonActivePrompt(true);
          await flushPromises();
        });

        // Release the tail chunk but do not advance the batch window, so it is
        // still buffered when the daemon reports the turn finished.
        // 日本語
        // 末尾のチャンクを放出するがバッチ期間は進めない。デーモンがターン終了を報告した時点でまだバッファにある状態にする。
        await act(async () => {
          tailGate.resolve();
          await flushPromises();
          actions?.setDaemonActivePrompt(false);
          await flushPromises();
        });

        await act(async () => {
          await vi.advanceTimersByTimeAsync(60_000);
          await flushPromises();
        });

        expect(promptStatus).toBe('idle');
        expect(streamingAssistantBlocks()).toEqual([]);
        // Folded, not discarded: a settle that dropped the pending batch
        // instead of flushing it would also leave no streaming block, while
        // silently losing the tail of the final assistant message.
        // 日本語
        // 捨てるのではなく畳み込む: 保留中のバッチを flush せずに捨てる決着処理でもストリーミングブロックは残らないが、
        // 最終アシスタントメッセージの末尾が黙って失われてしまう。
        expect(
          blocks.some(
            (block) =>
              block.kind === 'assistant' && block.text.includes(' tail'),
          ),
        ).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】デーモンがプロンプト進行中と報告している間は、沈黙が続いてもペインをローディングのままにすることを確認する。
    it('keeps the pane loading while the daemon reports the prompt in flight', async () => {
      vi.useFakeTimers();
      try {
        const silentToolGap = createDeferred<void>();
        sdkMocks.sessions.push(createObservedSparseTurnSession(silentToolGap));

        await renderWithProvider(<Harness />, { autoConnect: true });
        await act(async () => {
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        // The workspace live-state poll says the turn is still running.
        // ワークスペースのライブ状態ポーリングは、ターンがまだ実行中だと言っている。
        await act(async () => {
          actions?.setDaemonActivePrompt(true);
          await flushPromises();
        });

        // A long tool call goes quiet well past the passive settle window.
        // 長いツール呼び出しが、受動的な決着判定の待ち時間を大きく超えて沈黙する。
        await act(async () => {
          vi.advanceTimersByTime(10_000);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');
        expect(streamingState).not.toBe('idle');

        await act(async () => {
          silentToolGap.resolve();
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(promptStatus).toBe('idle');
        expect(streamingState).toBe('idle');
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】終端イベントがなくても、デーモンがプロンプト終了を報告したら決着させることを確認する。
    it('settles on the daemon reporting the prompt finished without a terminal event', async () => {
      vi.useFakeTimers();
      try {
        // Backstop for terminal events that never arrive (dropped stream,
        // daemon restart mid-turn): the turn never emits turn_complete here.
        // 日本語
        // 届かない終端イベントに対するバックストップ（ストリーム切断、ターン途中のデーモン再起動）: ここではターンは turn_complete を出さない。
        const silentToolGap = createDeferred<void>();
        sdkMocks.sessions.push(createObservedSparseTurnSession(silentToolGap));

        await renderWithProvider(<Harness />, { autoConnect: true });
        await act(async () => {
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        await act(async () => {
          actions?.setDaemonActivePrompt(true);
          await flushPromises();
        });
        await act(async () => {
          vi.advanceTimersByTime(10_000);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        await act(async () => {
          actions?.setDaemonActivePrompt(false);
          await flushPromises();
        });
        expect(promptStatus).toBe('idle');
        expect(streamingState).toBe('idle');
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】ターン途中に replay_complete が届いても、ローディング表示を維持することを確認する。
    it('survives a replay_complete that lands mid-turn', async () => {
      vi.useFakeTimers();
      try {
        // Reconnecting mid-turn replays history and ends with
        // replay_complete. That means "history caught up", not "turn
        // finished" — and inside a long silent tool call there is no next
        // event to revive the indicator, so settling here would drop it for
        // the rest of the turn.
        // 日本語
        // ターン途中で再接続すると履歴が replay され、最後に replay_complete が来る。これは「履歴が追いついた」の意味であって
        // 「ターンが終わった」ではない — そして長い沈黙中のツール呼び出しの中では表示を復活させる次のイベントがないので、
        // ここで決着させるとターンの残りの間ずっと表示が消えてしまう。
        const silentToolGap = createDeferred<void>();
        const replayGate = createDeferred<void>();
        const session = createMockSession({
          events: async function* replayThenSilence(
            opts: { signal?: AbortSignal } = {},
          ) {
            yield {
              id: 9,
              v: 1,
              type: 'session_update',
              originatorClientId: 'client-other',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'starting' },
                },
              },
            };
            // Hold the sentinel until the test has published the daemon's
            // live prompt state, so replay_complete lands with the turn
            // already known to be in flight.
            // 日本語
            // テストがデーモンのライブなプロンプト状態を公開するまで番兵を止めておき、ターンが進行中と分かった状態で replay_complete が届くようにする。
            await replayGate.promise;
            yield {
              v: 1,
              type: 'replay_complete',
              data: { lastEventId: 9, replayedCount: 1 },
            };
            await new Promise<void>((resolve) => {
              if (opts.signal?.aborted) {
                resolve();
                return;
              }
              opts.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              });
              void silentToolGap.promise.then(() => resolve());
            });
          },
        });
        sdkMocks.sessions.push(session);

        await renderWithProvider(<Harness />, { autoConnect: true });
        await act(async () => {
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');
        await act(async () => {
          actions?.setDaemonActivePrompt(true);
          replayGate.resolve();
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        await act(async () => {
          vi.advanceTimersByTime(10_000);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');
        expect(streamingState).not.toBe('idle');
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】ターン途中に epoch 以外の resync が届いても、ローディング表示を維持することを確認する。
    it('survives a non-epoch resync that lands mid-turn', async () => {
      // A ring eviction asks the client to rebuild transcript state. It is a
      // recovery signal, not a prompt terminal signal — settling here drops an
      // observer pane's indicator for the rest of a silent tool call, with no
      // event left to revive it.
      // 日本語
      // リング追い出しは、クライアントに transcript 状態の再構築を求める。これは復旧のシグナルであってプロンプトの終端シグナルではない —
      // ここで決着させると、沈黙中のツール呼び出しの残りの間、observer ペインの表示が消え、復活させるイベントも残らない。
      const resyncGate = createDeferred<void>();
      const reloaded = createDeferred<void>();
      const firstSession = createMockSession({
        sessionId: 'session-resync-active',
        events: async function* observedThenResync() {
          yield {
            id: 9,
            v: 1,
            type: 'session_update',
            originatorClientId: 'client-other',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'starting' },
              },
            },
          };
          await resyncGate.promise;
          yield {
            id: 10,
            v: 1,
            type: 'state_resync_required',
            data: { reason: 'ring_evicted' },
          } satisfies DaemonEvent;
        },
      });
      const reloadedSession = createMockSession({
        sessionId: 'session-resync-active',
        events: createPendingEvents(reloaded),
      });
      sdkMocks.sessions.push(firstSession, reloadedSession);

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      await act(async () => {
        await flushPromises();
      });
      expect(promptStatus).not.toBe('idle');

      await act(async () => {
        actions?.setDaemonActivePrompt(true, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-resync-active',
        });
        await flushPromises();
      });

      await act(async () => {
        resyncGate.resolve();
        await reloaded.promise;
        await flushPromises();
      });

      expect(promptStatus).not.toBe('idle');
    });

    // 【補足】バックストップで決着した復元プロンプトを、再接続で復活させないことを確認する。
    it('does not revive a backstop-settled restored prompt on reconnect', async () => {
      // The /load snapshot's `hasActivePrompt` is one-shot: once something
      // consumes it, a reconnect on the same session client must not recompute
      // it as still running. The backstop is one of those consumers — without
      // it marking the snapshot settled, an ordinary Last-Event-ID resume
      // flips the pane back to streaming for a turn the daemon already
      // finished.
      // 日本語
      // /load スナップショットの `hasActivePrompt` は 1 回限り: 何かが消費したら、同じセッションクライアントでの
      // 再接続でまだ実行中だと再計算してはならない。バックストップもその消費者の 1 つ — バックストップがスナップショットを
      // 決着済みとして印を付けないと、通常の Last-Event-ID による再開で、デーモンがすでに終えたターンについて
      // ペインがストリーミング中に戻ってしまう。
      const streamEnd = createDeferred<void>();
      const reattached = createDeferred<void>();
      let attach = 0;
      const session = createMockSession({
        sessionId: 'session-restored-backstop',
        hasActivePrompt: true,
        events: async function* restoredThenReconnect(
          opts: { signal?: AbortSignal } = {},
        ) {
          attach += 1;
          if (attach === 1) {
            await streamEnd.promise;
            return;
          }
          reattached.resolve();
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
          yield* [];
        },
      });
      // The same client instance on both attaches: a PATH-A resume, which is
      // what makes the one-shot snapshot recomputable.
      // 日本語
      // 両方の attach で同じクライアントインスタンス: PATH-A の再開であり、これが 1 回限りのスナップショットを再計算可能にしてしまう。
      sdkMocks.sessions.push(session, session);

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      await act(async () => {
        await flushPromises();
      });
      expect(promptStatus).toBe('streaming');

      await act(async () => {
        actions?.setDaemonActivePrompt(true, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-restored-backstop',
        });
        actions?.setDaemonActivePrompt(false);
        await flushPromises();
      });
      expect(promptStatus).toBe('idle');

      await act(async () => {
        streamEnd.resolve();
        await reattached.promise;
        await flushPromises();
      });

      expect(attach).toBe(2);
      expect(promptStatus).toBe('idle');
    });

    // 【補足】replay スナップショット付きの同一セッション再ロードをまたいで、ローディング表示を維持することを確認する。
    it('survives a same-session reload that carries a replay snapshot', async () => {
      // A ring-evicted reload rebuilds the store from a fresh replay snapshot.
      // That reset is not a turn boundary, and it runs before the episode-start
      // updater — so if it flattens the state unconditionally there is nothing
      // left for the updater to preserve, and an observer pane mid-turn loses
      // the indicator with no event left to revive it.
      // 日本語
      // リング追い出し後の再ロードは、新しい replay スナップショットからストアを再構築する。このリセットはターンの境界ではなく、
      // エピソード開始の更新処理より前に走る — そのため無条件に状態を平らにすると、更新処理が保持すべきものが何も残らず、
      // ターン途中の observer ペインは表示を失い、復活させるイベントもない。
      const resyncGate = createDeferred<void>();
      const reloaded = createDeferred<void>();
      const firstSession = createMockSession({
        sessionId: 'session-replay-reload',
        events: async function* observedThenResync() {
          yield {
            id: 9,
            v: 1,
            type: 'session_update',
            originatorClientId: 'client-other',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'starting' },
              },
            },
          };
          await resyncGate.promise;
          yield {
            id: 10,
            v: 1,
            type: 'state_resync_required',
            data: { reason: 'ring_evicted' },
          } satisfies DaemonEvent;
        },
      });
      const reloadedSession = createMockSession({
        sessionId: 'session-replay-reload',
        // Non-empty, and with no terminal in it: the turn is still running.
        // 空ではなく、終端も含まない: ターンはまだ実行中。
        replaySnapshot: {
          compactedReplay: [
            {
              id: 1,
              v: 1,
              type: 'session_update',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'starting' },
                },
              },
            },
          ],
          liveJournal: [],
        },
        events: createPendingEvents(reloaded),
      });
      sdkMocks.sessions.push(firstSession, reloadedSession);

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      await act(async () => {
        await flushPromises();
      });
      expect(promptStatus).not.toBe('idle');

      await act(async () => {
        actions?.setDaemonActivePrompt(true, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-replay-reload',
        });
        await flushPromises();
      });

      await act(async () => {
        resyncGate.resolve();
        await reloaded.promise;
        await flushPromises();
      });

      expect(promptStatus).not.toBe('idle');
    });

    // 【補足】デーモンのプロンプト状態が得られない場合は、従来どおり沈黙（時間経過）で決着させることを確認する。
    it('still settles on silence when no daemon prompt state is available', async () => {
      vi.useFakeTimers();
      try {
        // Hosts that never publish live state (or daemons without
        // workspace_session_live_state) keep the pre-existing silence
        // heuristic, so an observer pane cannot be left spinning forever.
        // 日本語
        // ライブ状態を公開しないホスト（あるいは workspace_session_live_state 非対応のデーモン）では、従来の沈黙ヒューリスティックを維持し、
        // observer ペインが永遠に回り続けることがないようにする。
        const silentToolGap = createDeferred<void>();
        sdkMocks.sessions.push(createObservedSparseTurnSession(silentToolGap));

        await renderWithProvider(<Harness />, { autoConnect: true });
        await act(async () => {
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        await act(async () => {
          vi.advanceTimersByTime(10_000);
          await flushPromises();
        });
        expect(promptStatus).toBe('idle');
        expect(streamingState).toBe('idle');
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】デーモンがターン終了を報告したら、復元されたプロンプトも決着させることを確認する。
    it('settles a restored prompt when the daemon reports the turn finished', async () => {
      vi.useFakeTimers();
      try {
        // Refreshing mid-turn re-attaches to the running prompt via /load. If
        // the terminal event then never arrives (dropped stream, daemon
        // restart mid-turn), the daemon's live-state flip is the only settle
        // signal left — it must settle the restored prompt too, not just the
        // pure-observer case (#9487).
        // 日本語
        // ターン途中で再読み込みすると /load 経由で実行中のプロンプトに再接続する。その後終端イベントが届かなければ
        // （ストリーム切断、ターン途中のデーモン再起動）、残る決着シグナルはデーモンのライブ状態の切り替わりだけ —
        // 純粋な observer の場合だけでなく、復元されたプロンプトもそれで決着させなければならない（#9487）。
        const session = createMockSession({
          hasActivePrompt: true,
          events: async function* restoredTurnNeverCompletes(
            opts: { signal?: AbortSignal } = {},
          ) {
            yield {
              id: 9,
              v: 1,
              type: 'session_update',
              originatorClientId: 'client-other',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'starting' },
                },
              },
            };
            await new Promise<void>((resolve) => {
              if (opts.signal?.aborted) {
                resolve();
                return;
              }
              opts.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              });
            });
          },
        });
        sdkMocks.sessions.push(session);

        await renderWithProvider(<Harness />, { autoConnect: true });
        await act(async () => {
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        await act(async () => {
          actions?.setDaemonActivePrompt(true);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        await act(async () => {
          actions?.setDaemonActivePrompt(false);
          await flushPromises();
        });
        expect(promptStatus).toBe('idle');
        expect(streamingState).toBe('idle');
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】別の実行中ターンへ切り替えても、デーモンの権威（ライブ状態）を引き継いで保つことを確認する。
    it('keeps daemon authority across a switch to another running turn', async () => {
      vi.useFakeTimers();
      try {
        // The host bridge republishes the same live value with the target
        // owner. The provider must retain that target-scoped authority while
        // the new session is still attaching (#9487).
        // 日本語
        // ホストのブリッジは同じライブ値を対象の所有者付きで再公開する。新しいセッションがまだ attach 中の間も、
        // プロバイダーはその対象に限定された権威を保持しなければならない（#9487）。
        const gapA = createDeferred<void>();
        const gapB = createDeferred<void>();
        sdkMocks.sessions.push(
          createObservedSparseTurnSession(gapA, 'session-a'),
        );

        await renderWithProvider(<Harness />, { autoConnect: true });
        await act(async () => {
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');
        await act(async () => {
          actions?.setDaemonActivePrompt(true, {
            workspaceCwd: '/mock-workspace',
            sessionId: 'session-a',
          });
          await flushPromises();
        });

        // Session B is running too. Its `true` can arrive before the load
        // finishes, so the signal must carry B's identity instead of reading
        // the still-transitioning Provider ref.
        // 日本語
        // セッション B も実行中。その `true` はロード完了前に届きうるので、シグナルは切り替え途中のプロバイダーの ref を読むのではなく、B の識別情報を持たなければならない。
        sdkMocks.sessions.push(
          createObservedSparseTurnSession(gapB, 'session-b'),
        );
        let switched: Promise<void> | undefined;
        act(() => {
          switched = requireActions(actions).loadSession('session-b');
        });
        if (!switched) throw new Error('Session switch was not started');
        await act(async () => {
          actions?.setDaemonActivePrompt(true, {
            workspaceCwd: '/mock-workspace',
            sessionId: 'session-b',
          });
          await switched;
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        // A silent tool gap long past the passive settle window on B.
        // B で、受動的な決着判定の待ち時間を大きく超える沈黙したツールの隙間。
        await act(async () => {
          vi.advanceTimersByTime(10_000);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');
        expect(streamingState).not.toBe('idle');
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】前のセッションのシグナルで、新しいセッションを決着させないことを確認する。
    it('does not settle a new session from the previous session signal', async () => {
      vi.useFakeTimers();
      try {
        const gapA = createDeferred<void>();
        const gapB = createDeferred<void>();
        sdkMocks.sessions.push(
          createObservedSparseTurnSession(gapA, 'session-a'),
        );

        await renderWithProvider(<Harness />, { autoConnect: true });
        await act(async () => {
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          actions?.setDaemonActivePrompt(true);
          await flushPromises();
        });

        const sessionB = createObservedSparseTurnSession(gapB, 'session-b');
        sessionB.hasActivePrompt = true;
        sdkMocks.sessions.push(sessionB);
        let switched: Promise<void> | undefined;
        act(() => {
          switched = requireActions(actions).loadSession('session-b');
        });
        if (!switched) throw new Error('Session switch was not started');
        await act(async () => {
          await switched;
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(streamingAssistantBlocks()).toHaveLength(1);

        await act(async () => {
          actions?.setDaemonActivePrompt(undefined);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');
        expect(streamingAssistantBlocks()).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】新しくロードしたセッションで、古い idle の権威情報を消費しないことを確認する。
    it('does not consume stale idle authority for a newly loaded session', async () => {
      const sessionA = createMockSession({ sessionId: 'session-a' });
      const sessionB = createMockSession({
        sessionId: 'session-b',
        hasActivePrompt: true,
      });
      sdkMocks.sessions.push(sessionA);

      await renderWithProvider(<Harness />, { autoConnect: true });
      await act(async () => {
        await flushPromises();
        actions?.setDaemonActivePrompt(true, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-a',
        });
        actions?.setDaemonActivePrompt(false, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-a',
        });
      });

      sdkMocks.sessions.push(sessionB);
      await act(async () => {
        await requireActions(actions).loadSession('session-b');
        await flushPromises();
      });

      expect(promptStatus).not.toBe('idle');
      expect(streamingState).not.toBe('idle');
    });

    // 【補足】最初の新しい idle 観測で、復元されたプロンプトを決着させることを確認する。
    it('settles a restored prompt from the first fresh idle observation', async () => {
      const pendingLoad = createDeferred<MockSession>();
      sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));

      await renderWithProvider(<Harness />, { autoConnect: true });
      sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
        async () => pendingLoad.promise,
      );

      let switched: Promise<void> | undefined;
      act(() => {
        switched = requireActions(actions).loadSession('session-b');
      });
      if (!switched) throw new Error('Session switch was not started');
      await act(async () => {
        await flushPromises();
        actions?.setDaemonActivePrompt(undefined, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-b',
        });
        pendingLoad.resolve(
          createMockSession({
            sessionId: 'session-b',
            hasActivePrompt: true,
          }),
        );
        await switched;
        await flushPromises();
      });

      expect(promptStatus).not.toBe('idle');
      expect(streamingState).not.toBe('idle');

      await act(async () => {
        actions?.setDaemonActivePrompt(false, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-b',
        });
        await flushPromises();
      });

      expect(promptStatus).toBe('idle');
      expect(streamingState).toBe('idle');
    });

    // 【補足】セッションに戻ってきたとき、古い idle の権威情報を再利用しないことを確認する。
    it('does not reuse stale idle authority after returning to a session', async () => {
      sdkMocks.sessions.push(createMockSession({ sessionId: 'session-b' }));
      await renderWithProvider(<Harness />, { autoConnect: true });

      await act(async () => {
        actions?.setDaemonActivePrompt(false, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-b',
        });
        sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
        await requireActions(actions).loadSession('session-a');
        await flushPromises();
      });

      const pendingLoad = createDeferred<MockSession>();
      sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
        async () => pendingLoad.promise,
      );
      let switched: Promise<void> | undefined;
      act(() => {
        switched = requireActions(actions).loadSession('session-b');
      });
      if (!switched) throw new Error('Session switch was not started');
      await act(async () => {
        pendingLoad.resolve(
          createMockSession({
            sessionId: 'session-b',
            hasActivePrompt: true,
          }),
        );
        await switched;
        await flushPromises();
      });

      expect(promptStatus).not.toBe('idle');
      expect(streamingState).not.toBe('idle');
    });

    // 【補足】セッションのロード完了前に始まった権威情報でも決着できることを確認する。
    it('settles authority that starts before the session finishes loading', async () => {
      const pendingLoad = createDeferred<MockSession>();
      const streamEnd = createDeferred<void>();
      const reattached = createDeferred<void>();
      let attach = 0;
      sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
        async () => pendingLoad.promise,
      );

      let switched: Promise<void> | undefined;
      act(() => {
        switched = requireActions(actions).loadSession('session-b');
      });
      if (!switched) throw new Error('Session switch was not started');
      await act(async () => {
        await flushPromises();
        actions?.setDaemonActivePrompt(true, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-b',
        });
        pendingLoad.resolve(
          createMockSession({
            sessionId: 'session-b',
            hasActivePrompt: true,
            events: async function* reconnectAfterLateLoad(
              opts: { signal?: AbortSignal } = {},
            ) {
              attach += 1;
              if (attach === 1) {
                await streamEnd.promise;
                return;
              }
              reattached.resolve();
              await new Promise<void>((resolve) => {
                if (opts.signal?.aborted) {
                  resolve();
                  return;
                }
                opts.signal?.addEventListener('abort', () => resolve(), {
                  once: true,
                });
              });
              yield* [];
            },
          }),
        );
        await switched;
        await flushPromises();
      });

      expect(promptStatus).not.toBe('idle');
      expect(streamingState).not.toBe('idle');

      await act(async () => {
        actions?.setDaemonActivePrompt(false, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-b',
        });
        await flushPromises();
      });

      expect(promptStatus).toBe('idle');
      expect(streamingState).toBe('idle');

      await act(async () => {
        actions?.setDaemonActivePrompt(undefined, {
          workspaceCwd: '/mock-workspace',
          sessionId: 'session-b',
        });
        streamEnd.resolve();
        await reattached.promise;
        await flushPromises();
      });
      expect(promptStatus).toBe('idle');
      expect(streamingState).toBe('idle');
    });

    // 【補足】通信切断（transport close）をまたいで、観測中のターンのローディング表示を維持することを確認する。
    it('keeps an observed turn loading across a transport close', async () => {
      vi.useFakeTimers();
      try {
        // A proxy idle timeout can drop the SSE stream inside a long silent
        // tool gap. While the daemon reports the turn in flight, the close
        // must not settle the pane — the resume finds no events inside the
        // gap to revive a settled indicator (#9487).
        // 日本語
        // プロキシのアイドルタイムアウトにより、長い沈黙したツールの隙間の中で SSE ストリームが落ちることがある。
        // デーモンがターン進行中と報告している間は、この切断でペインを決着させてはならない —
        // 再開しても隙間の中には決着済みの表示を復活させるイベントがない（#9487）。
        const streamEnded = createDeferred<void>();
        const releaseStreamEnd = createDeferred<void>();
        const releaseResumedChunk = createDeferred<void>();
        const events = vi.fn(async function* observedTurnThenStreamEnd(
          opts: { signal?: AbortSignal } = {},
        ) {
          if (events.mock.calls.length === 1) {
            yield {
              id: 9,
              v: 1,
              type: 'session_update',
              originatorClientId: 'client-other',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'starting' },
                },
              },
            };
            // Hold the close until the test has published the daemon's live
            // prompt state, so the settle check runs with authority known.
            // 日本語
            // テストがデーモンのライブなプロンプト状態を公開するまで切断を止めておき、権威が分かった状態で決着判定が走るようにする。
            await new Promise<void>((resolve) => {
              if (opts.signal?.aborted) {
                resolve();
                return;
              }
              opts.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              });
              void releaseStreamEnd.promise.then(() => resolve());
            });
            if (opts.signal?.aborted) return;
            streamEnded.resolve();
            return;
          }
          await releaseResumedChunk.promise;
          if (opts.signal?.aborted) return;
          yield {
            id: 10,
            v: 1,
            type: 'session_update',
            originatorClientId: 'client-other',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: ' resumed' },
              },
            },
          };
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        });
        sdkMocks.sessions.push(createMockSession({ events }));

        await renderWithProvider(<Harness />, {
          autoConnect: true,
          reconnectDelayMs: 1000,
          maxReconnectDelayMs: 1000,
        });
        await act(async () => {
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        await act(async () => {
          actions?.setDaemonActivePrompt(true);
          await flushPromises();
        });

        await act(async () => {
          releaseStreamEnd.resolve();
          await streamEnded.promise;
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        // The passive settle window passes while the stream is down.
        // ストリームが落ちている間に、受動的な決着判定の待ち時間が過ぎる。
        await act(async () => {
          vi.advanceTimersByTime(10_000);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        await act(async () => {
          releaseResumedChunk.resolve();
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(
          blocks.filter((block) => block.kind === 'assistant'),
        ).toMatchObject([{ text: 'starting resumed', streaming: true }]);

        // Coverage loss is not completion. A fresh inactive load releases the
        // observer without depending on a terminal event from the old stream.
        // 日本語
        // 観測範囲（coverage）の喪失は完了ではない。新しい非アクティブなロードは、古いストリームの終端イベントに頼らずに observer を解放する。
        const reloaded = createDeferred<void>();
        sdkMocks.sessions.push(
          createMockSession({
            hasActivePrompt: false,
            events: createPendingEvents(reloaded),
          }),
        );
        await act(async () => {
          actions?.setDaemonActivePrompt(undefined);
          await flushPromises();
        });
        await act(async () => {
          await reloaded.promise;
          await flushPromises();
        });
        expect(promptStatus).toBe('idle');
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】再試行可能な接続エラーをまたいで、観測中のターンのローディング表示を維持することを確認する。
    it('keeps an observed turn loading across a retriable connect error', async () => {
      vi.useFakeTimers();
      try {
        // A retriable transport failure inside a silent gap is not a prompt
        // terminal either: while the daemon reports the turn in flight, the
        // pane must stay loading until the reconnect catches up (#9487).
        // 日本語
        // 沈黙中の隙間で起きた再試行可能な通信失敗もプロンプトの終端ではない: デーモンがターン進行中と報告している間、
        // 再接続が追いつくまでペインはローディングのままでなければならない（#9487）。
        const releaseTransportError = createDeferred<void>();
        const releaseResumedChunk = createDeferred<void>();
        const events = vi.fn(async function* observedTurnThenTransportError(
          opts: { signal?: AbortSignal } = {},
        ) {
          if (events.mock.calls.length === 1) {
            yield {
              id: 9,
              v: 1,
              type: 'session_update',
              originatorClientId: 'client-other',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'starting' },
                },
              },
            };
            // Hold the failure until the test has published the daemon's live
            // prompt state, so the settle check runs with authority known.
            // 日本語
            // テストがデーモンのライブなプロンプト状態を公開するまで失敗を止めておき、権威が分かった状態で決着判定が走るようにする。
            await new Promise<void>((resolve) => {
              if (opts.signal?.aborted) {
                resolve();
                return;
              }
              opts.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              });
              void releaseTransportError.promise.then(() => resolve());
            });
            if (opts.signal?.aborted) return;
            throw new Error('network blip');
          }
          await releaseResumedChunk.promise;
          if (opts.signal?.aborted) return;
          yield {
            id: 10,
            v: 1,
            type: 'session_update',
            originatorClientId: 'client-other',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: ' resumed' },
              },
            },
          };
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        });
        sdkMocks.sessions.push(createMockSession({ events }));

        await renderWithProvider(<Harness />, {
          autoConnect: true,
          reconnectDelayMs: 1000,
          maxReconnectDelayMs: 1000,
        });
        await act(async () => {
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        await act(async () => {
          actions?.setDaemonActivePrompt(true);
          await flushPromises();
        });

        // Let the thrown transport error propagate through the settle check.
        // 投げられた通信エラーを決着判定まで伝播させる。
        await act(async () => {
          releaseTransportError.resolve();
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        // The passive settle window passes while reconnecting.
        // 再接続中に、受動的な決着判定の待ち時間が過ぎる。
        await act(async () => {
          await vi.advanceTimersByTimeAsync(10_000);
          await flushPromises();
        });
        expect(promptStatus).not.toBe('idle');

        await act(async () => {
          releaseResumedChunk.resolve();
          await flushPromises();
          await vi.advanceTimersByTimeAsync(20);
          await flushPromises();
        });
        expect(
          blocks.filter((block) => block.kind === 'assistant'),
        ).toMatchObject([{ text: 'starting resumed', streaming: true }]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // 【補足】replay 完了時に、replay されたアシスタントのストリーミング表示を終了させることを確認する。
  it('finishes replayed assistant streaming when replay completes', async () => {
    vi.useFakeTimers();
    try {
      const session = createMockSession({
        events: async function* replayEvents(
          opts: { signal?: AbortSignal } = {},
        ) {
          yield {
            id: 9,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'replayed' },
              },
            },
          };
          yield {
            v: 1,
            type: 'replay_complete',
            data: { lastEventId: 9, replayedCount: 1 },
          };
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        },
      });
      sdkMocks.sessions.push(session);
      let blocks: readonly DaemonTranscriptBlock[] = [];
      let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';

      function Harness() {
        blocks = useDaemonTranscriptBlocks();
        streamingState = useDaemonStreamingState();
        return null;
      }

      await renderWithProvider(<Harness />, { autoConnect: true });
      await act(async () => {
        await flushPromises();
      });

      expect(streamingState).toBe('idle');
      expect(blocks).toMatchObject([
        { kind: 'assistant', text: 'replayed', streaming: false },
      ]);

      await act(async () => {
        vi.advanceTimersByTime(3000);
        await flushPromises();
      });

      expect(streamingState).toBe('idle');
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】新しいスレッド用セッションを作っても、前のセッションの実行をキャンセルしないことを確認する。
  it('creates a fresh thread session without cancelling the previous session', async () => {
    const firstSession = createMockSession({ sessionId: 'session-a' });
    const secondSession = createMockSession({ sessionId: 'session-b' });
    sdkMocks.sessions.push(firstSession, secondSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({ sessionId: 'session-a' });

    await act(async () => {
      await actions?.newSession();
      await wait(5);
      await flushPromises();
    });

    expect(connection).toMatchObject({ sessionId: 'session-b' });
    expect(firstSession.cancel).not.toHaveBeenCalled();
    expect(firstSession.close).not.toHaveBeenCalled();
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).toHaveBeenCalledTimes(1);
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach.mock.calls[0]?.[1],
    ).toMatchObject({
      workspaceCwd: '/mock-workspace',
      sessionScope: 'thread',
    });
  });

  // 【補足】既に attach 済みの場合、アクティブなセッションクライアントからセッションを作ることを確認する。
  it('creates a session from the active session client when already attached', async () => {
    const firstSession = createMockSession({ sessionId: 'session-a' });
    const secondSession = createMockSession({ sessionId: 'session-b' });
    sdkMocks.sessions.push(firstSession, secondSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({ sessionId: 'session-a' });
    const activeClient = firstSession.client;
    if (!activeClient) throw new Error('session client was not attached');
    sdkMocks.MockDaemonSessionClient.createOrAttach.mockClear();

    await act(async () => {
      await actions?.createSession();
      await flushPromises();
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).toHaveBeenCalledTimes(1);
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach.mock.calls[0]?.[0],
    ).toBe(activeClient);
    expect(connection).toMatchObject({ sessionId: 'session-a' });
  });

  // 【補足】現在のセッションをクリアしても、代わりのセッションを自動作成しないことを確認する。
  it('clears the current session without creating a replacement session', async () => {
    const firstSession = createMockSession({ sessionId: 'session-a' });
    sdkMocks.sessions.push(firstSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({ sessionId: 'session-a' });
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();

    await act(async () => {
      await actions?.clearSession();
    });

    for (let i = 0; i < 10 && connection?.status !== 'connected'; i++) {
      await act(async () => {
        await wait(5);
        await flushPromises();
      });
    }

    expect(connection).toMatchObject({ status: 'connected' });
    expect(connection).not.toHaveProperty('sessionId');
    expect(blocks).toEqual([]);
    expect(firstSession.detach).toHaveBeenCalledTimes(1);
    expect(firstSession.close).not.toHaveBeenCalled();
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
  });

  // 【補足】クリア後もワークスペースの skill スラッシュコマンドを保持し、/review の補完が続くことを確認する。
  it('keeps workspace skill slash commands after clearing so /review still autocompletes', async () => {
    const firstSession = createMockSession({
      sessionId: 'session-a',
      supportedCommands: vi.fn(async () => ({
        v: 1 as const,
        sessionId: 'session-a',
        availableCommands: [],
        availableSkills: ['review'],
      })),
    });
    sdkMocks.sessions.push(firstSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection?.commands?.map((command) => command.name)).toContain(
      'review',
    );
    expect(connection?.skills).toContain('review');

    await act(async () => {
      await actions?.clearSession();
    });
    for (let i = 0; i < 10 && connection?.sessionId !== undefined; i++) {
      await act(async () => {
        await wait(5);
        await flushPromises();
      });
    }

    // Clearing returns to the deferred pre-first-prompt state (no sessionId),
    // but the workspace-scoped skill command must survive so '/rev' + Tab keeps
    // completing '/review' in the new session before its first prompt creates a
    // session (matches the initial deferred-connect guarantee from #6153).
    // 日本語
    // クリアすると、最初のプロンプト前の遅延状態（sessionId なし）に戻るが、ワークスペース単位の skill コマンドは残らなければならない。
    // そうすれば、最初のプロンプトでセッションが作られる前でも、新しいセッションで '/rev' + Tab が '/review' を補完し続ける
    // （#6153 の初期遅延接続の保証と同じ）。
    expect(connection).not.toHaveProperty('sessionId');
    expect(connection?.commands?.map((command) => command.name)).toContain(
      'review',
    );
    expect(connection?.skills).toContain('review');
    // The session-scoped raw snapshots are still dropped so the next session
    // refetches instead of reusing stale metadata.
    // 日本語
    // セッション単位の生スナップショットは引き続き破棄されるので、次のセッションは古いメタデータを使い回さず取り直す。
    expect(connection).not.toHaveProperty('supportedCommands');
    expect(connection).not.toHaveProperty('context');
  });

  // 【補足】次のセッションが空のコマンド一覧を報告したら、保持していたコマンドを捨てることを確認する。
  it('drops preserved commands when the next session reports an empty list', async () => {
    const firstSession = createMockSession({
      sessionId: 'session-a',
      supportedCommands: vi.fn(async () => ({
        v: 1 as const,
        sessionId: 'session-a',
        availableCommands: [
          { name: 'cmd-a', description: 'Command A', input: null },
        ],
        availableSkills: ['review'],
      })),
    });
    const emptySession = createMockSession({
      sessionId: 'session-b',
      supportedCommands: vi.fn(async () => ({
        v: 1 as const,
        sessionId: 'session-b',
        availableCommands: [],
        availableSkills: [],
      })),
    });
    // session-a loads on mount; the detached session created after the clear
    // pops session-b next.
    // 日本語
    // session-a はマウント時にロードされ、クリア後に作られる切り離し（detached）セッションでは次に session-b が取り出される。
    sdkMocks.sessions.push(firstSession, emptySession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection?.commands?.map((command) => command.name)).toContain(
      'cmd-a',
    );

    await act(async () => {
      await actions?.clearSession();
    });
    // The preserved list keeps autocompleting through the clear (commands is
    // still present here)...
    // 日本語
    // 保持されたリストはクリアをまたいで補完を続ける（ここでは commands はまだある）...
    expect(connection?.commands?.map((command) => command.name)).toContain(
      'cmd-a',
    );

    // ...but once the next session's supported-commands fetch comes back empty,
    // that fulfilled snapshot is authoritative — the stale commands must not
    // survive it.
    // 日本語
    // ...しかし次のセッションの supported-commands 取得が空で返ってきたら、その成功したスナップショットが権威であり、
    // 古いコマンドはそれを越えて残ってはならない。
    const providerActions = requireActions(actions);
    await act(async () => {
      await providerActions.createSession();
    });
    let attach: Promise<void> | undefined;
    act(() => {
      attach = providerActions.attachSession();
    });
    await act(async () => {
      await flushPromises();
    });
    await attach;

    expect(connection).toMatchObject({ sessionId: 'session-b' });
    expect(connection?.commands).toEqual([]);
    expect(connection?.skills).toEqual([]);
  });

  // 【補足】次の supported-commands 取得が失敗した場合は、保持していたコマンドを残すことを確認する。
  it('keeps preserved commands when the next supported-commands fetch fails', async () => {
    const firstSession = createMockSession({
      sessionId: 'session-a',
      supportedCommands: vi.fn(async () => ({
        v: 1 as const,
        sessionId: 'session-a',
        availableCommands: [
          { name: 'cmd-a', description: 'Command A', input: null },
        ],
        availableSkills: ['review'],
      })),
    });
    const failingSession = createMockSession({
      sessionId: 'session-b',
      supportedCommands: vi.fn(async () => {
        throw new Error('supported-commands unavailable');
      }),
    });
    sdkMocks.sessions.push(firstSession, failingSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection?.commands?.map((command) => command.name)).toContain(
      'cmd-a',
    );

    await act(async () => {
      await actions?.clearSession();
    });

    // A skipped or failed fetch is not authoritative — unlike a fulfilled empty
    // snapshot it must not clobber the preserved list. supportedCommands()
    // rejecting here leaves supportedCommands === undefined, so the commands
    // survive rather than being wiped.
    // 日本語
    // スキップまたは失敗した取得は権威ではない — 成功した空スナップショットとは違い、保持されたリストを上書きしてはならない。
    // ここでは supportedCommands() が reject するので supportedCommands === undefined のままとなり、コマンドは消されずに残る。
    const providerActions = requireActions(actions);
    await act(async () => {
      await providerActions.createSession();
    });
    let attach: Promise<void> | undefined;
    act(() => {
      attach = providerActions.attachSession();
    });
    await act(async () => {
      await flushPromises();
    });
    await attach;

    expect(connection).toMatchObject({ sessionId: 'session-b' });
    expect(connection?.commands?.map((command) => command.name)).toContain(
      'cmd-a',
    );
    expect(connection?.skills).toContain('review');
  });

  // 【補足】クリアしたセッションからストリーミングで届いたイベントを無視することを確認する。
  it('ignores streamed events from a session after it is cleared', async () => {
    const streamStarted = createDeferred<void>();
    const releaseOldEvent = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-a',
      events: async function* staleEvents() {
        streamStarted.resolve();
        await releaseOldEvent.promise;
        yield {
          id: 1,
          v: 1,
          type: 'session_update',
          sessionId: 'session-a',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'stale output' },
            },
          },
        };
      },
    });
    sdkMocks.sessions.push(firstSession);
    let actions: DaemonSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => {
      await streamStarted.promise;
      await flushPromises();
    });

    await act(async () => {
      await actions?.clearSession();
    });
    releaseOldEvent.resolve();
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toEqual([]);
  });

  // 【補足】同じ ID で置き換えられた古い attach からのイベントを無視することを確認する。
  it('ignores streamed events from a replaced same-id attachment', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    const streamStarted = createDeferred<void>();
    const releaseOldEvent = createDeferred<void>();
    const source = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-a',
      events: async function* staleEvents() {
        streamStarted.resolve();
        await releaseOldEvent.promise;
        yield {
          id: 1,
          v: 1,
          type: 'session_update',
          sessionId: 'session-a',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'stale output' },
            },
          },
        };
      },
    });
    const target = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-b',
      replaySnapshot: createTextReplaySnapshot('replacement transcript'),
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(source, target);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
      clientId: 'client-a',
    });
    await act(async () => {
      await streamStarted.promise;
      await flushPromises();
    });

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          sessionId="session-a"
          clientId="client-b"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({
      sessionId: 'session-a',
      clientId: 'client-b',
    });
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'replacement transcript' },
    ]);

    releaseOldEvent.resolve();
    await act(async () => {
      await flushPromises();
      await flushTranscriptDispatch();
    });

    expect(JSON.stringify(blocks)).not.toContain('stale output');
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'replacement transcript' },
    ]);
  });

  // 【補足】同じ ID で置き換えられた古い attach からの session_closed を無視することを確認する。
  it('ignores session_closed from a replaced same-id attachment', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    const streamStarted = createDeferred<void>();
    const releaseOldEvent = createDeferred<void>();
    const source = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-a',
      events: async function* staleEvents() {
        streamStarted.resolve();
        await releaseOldEvent.promise;
        yield {
          id: 1,
          v: 1,
          type: 'session_closed',
          sessionId: 'session-a',
          data: { reason: 'client_close' },
        };
      },
    });
    const target = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-b',
      replaySnapshot: createTextReplaySnapshot('replacement transcript'),
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(source, target);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
      clientId: 'client-a',
    });
    await act(async () => {
      await streamStarted.promise;
      await flushPromises();
    });

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          sessionId="session-a"
          clientId="client-b"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });

    releaseOldEvent.resolve();
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-a',
      clientId: 'client-b',
    });
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'replacement transcript' },
    ]);
  });

  // 【補足】detach（切り離し）の完了を待たずに、接続状態をクリアすることを確認する。
  it('clears connection state before detach resolves', async () => {
    const detached = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-a',
      detach: vi.fn(() => detached.promise),
    });
    sdkMocks.sessions.push(firstSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({ sessionId: 'session-a' });

    let clearPromise: Promise<void> | undefined;
    act(() => {
      clearPromise = actions?.clearSession();
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({ status: 'connected' });
    expect(connection).not.toHaveProperty('sessionId');
    detached.resolve();
    await act(async () => {
      await clearPromise;
      await flushPromises();
    });
    expect(firstSession.detach).toHaveBeenCalledTimes(1);
  });

  // 【補足】ローカルで起きた TypeError（load / replay / iterator 段階）では、正常なデーモンの可用性ゲートを閉じないことを確認する。
  it.each(['load', 'replay', 'iterator'] as const)(
    'does not close a healthy daemon gate for a local %s TypeError',
    async (mode) => {
      let releaseHealth!: (response: Response) => void;
      const native = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              releaseHealth = resolve;
            }),
        )
        .mockResolvedValueOnce(Response.json({ features: [] }));
      const availability = new DaemonAvailability(
        'https://healthy.example',
        undefined,
        native,
      );
      const session = createMockSession();
      if (mode === 'load') {
        sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
          new TypeError('Local metadata decode failed'),
        );
      } else {
        if (mode === 'replay')
          session.replaySnapshot.compactedReplay =
            null as unknown as DaemonEvent[];
        if (mode === 'iterator')
          session.events = async function* () {
            throw new TypeError('Local event decode failed');
            yield* [];
          };
        sdkMocks.sessions.push(session);
      }
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        connection = useDaemonConnection();
        return null;
      }
      try {
        await renderWithProvider(
          <Harness />,
          { autoConnect: true, autoReconnect: false, sessionId: 'session-1' },
          undefined,
          availability,
        );
        await act(async () => {
          for (let i = 0; i < 10; i++) await flushPromises();
        });
        expect(connection?.error).toBeDefined();
        expect(native).toHaveBeenCalledOnce();
        expect(availability.getSnapshot()).toBe('available');
        expect(availability.getGeneration()).toBe(0);
        releaseHealth(Response.json({ status: 'ok' }));
        await act(async () => availability.check());
        expect(availability.getSnapshot()).toBe('available');
        expect(availability.getGeneration()).toBe(0);
        expect(native).toHaveBeenCalledTimes(2);
      } finally {
        act(() => availability.dispose());
      }
    },
  );

  // 【補足】ワークスペース可用性コントローラーがない場合でも、後始末の detach 失敗を警告として出すことを確認する。
  it('warns about cleanup detach failure without a workspace availability controller', async () => {
    const detachFetch = vi.fn(async () => new Response(null, { status: 500 }));
    vi.stubGlobal('fetch', detachFetch);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    sdkMocks.sessions.push(
      createMockSession({
        clientId: 'cleanup-client',
        events: createIdleEvents(),
      }),
    );
    await renderWithProvider(null, {
      autoConnect: true,
      sessionId: 'session-1',
    });
    await act(async () => {
      root?.unmount();
      root = undefined;
      await flushPromises();
    });
    expect(detachFetch).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      '[DaemonSessionProvider] detach failed:',
      expect.any(Error),
    );
  });

  // 【補足】現在のセッションの detach が失敗しても、接続状態はクリアすることを確認する。
  it('clears connection state when detaching the current session fails', async () => {
    const detachError = new Error('detach failed');
    const firstSession = createMockSession({
      sessionId: 'session-a',
      detach: vi.fn(async () => {
        throw detachError;
      }),
    });
    sdkMocks.sessions.push(firstSession);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({ sessionId: 'session-a' });

    await act(async () => {
      await expect(actions?.clearSession()).resolves.toBeUndefined();
    });

    expect(connection).toMatchObject({ status: 'connected' });
    expect(connection).not.toHaveProperty('sessionId');
    expect(blocks).toEqual([]);
    expect(firstSession.detach).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(
      '[DaemonSessionActions] detach on clear failed:',
      detachError,
    );
  });

  // 【補足】ハイドレート（事前取得）済みの worktree restore 結果を、追加のロードや登録なしでそのまま使うことを確認する。
  it('consumes a hydrated worktree restore without another load or registration', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    let registrations = 0;
    const restored = createMockSession({
      sessionId: 'session-b',
      workspaceCwd: '/secondary',
      clientId: 'legacy-host',
      state: { displayName: 'Restored worktree', mode: 'replay-ready' },
      lastEventId: 27,
      eventEpoch: 'epoch-restore',
      replaySnapshot: createTextReplaySnapshot('restored replay'),
      replayDegraded: true,
      replayPartial: true,
      historyHasMore: true,
      historyAnchorRecordId: 'anchor-restore-1',
      replayProjectionWatermark: 17,
      restoredArtifacts: [
        {
          id: 'a1',
          kind: 'link',
          storage: 'external_url',
          source: 'client',
          status: 'available',
          title: 'Restored artifact',
          url: 'https://example.com/restored',
          retention: 'restorable',
          clientRetained: true,
          createdAt: '2026-09-07T00:00:00.000Z',
          updatedAt: '2026-09-07T00:00:00.000Z',
        },
      ],
      detach: vi.fn(async () => {
        registrations -= 1;
      }),
    });
    sdkMocks.MockDaemonSessionClient.restoreWorktree.mockImplementationOnce(
      async (client: unknown) => {
        registrations += 1;
        restored.client = client as MockClient;
        return restored;
      },
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let trajectory: ReturnType<typeof useTrajectoryLiveSnapshot> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let artifactHintSeen = false;
    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      history = useDaemonTranscriptHistory();
      trajectory = useTrajectoryLiveSnapshot();
      blocks = useDaemonTranscriptBlocks();
      artifactHintSeen ||=
        connection.artifactCountHint === 6 &&
        connection.artifactCountHintSessionId === 'session-b';
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      clientId: 'legacy-host',
      sessionSourceType: 'fixture-source',
      historyPageSize: 50,
      subagentTranscriptMode: 'summary',
    });

    await act(async () => {
      const restoredSession = await requireActions(
        actions,
      ).restoreWorktreeSession('session-b', { workspaceCwd: '/secondary' });
      expect(registrations).toBe(1);
      await requireActions(actions).loadSession('session-b', {
        workspaceCwd: '/secondary',
        sessionContext: { kind: 'workspace', cwd: '/secondary' },
        artifactCountHint: 6,
        restoredSession,
      });
      await flushPromises();
    });

    expect(
      sdkMocks.MockDaemonSessionClient.restoreWorktree,
    ).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      'session-b',
      {
        workspaceCwd: '/secondary',
        timeoutMs: 70_000,
        sourceType: 'fixture-source',
        liveReplayMode: 'summary',
        compactedReplayMode: 'summary',
        historyPageSize: 50,
      },
      'legacy-host',
    );
    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
    expect(registrations).toBe(1);
    expect(restored.detach).not.toHaveBeenCalled();
    expect(artifactHintSeen).toBe(true);
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'restored replay' },
    ]);
    expect(connection).toMatchObject({
      sessionId: 'session-b',
      clientId: 'legacy-host',
      workspaceCwd: '/secondary',
      displayName: 'Restored worktree',
      restoredArtifacts: restored.restoredArtifacts,
      restoredArtifactsSessionId: 'session-b',
    });
    expect(connection?.artifactCountHint).toBeUndefined();
    expect(history?.hasMore).toBe(true);
    expect(trajectory).toMatchObject({
      epoch: 'epoch-restore',
      lastEventId: 27,
      incomplete: true,
    });
    expect(restored.historyAnchorRecordId).toBe('anchor-restore-1');
    expect(restored.replayProjectionWatermark).toBe(17);

    await act(async () => requireActions(actions).clearSession());
    expect(restored.detach).toHaveBeenCalledOnce();
    expect(registrations).toBe(0);
    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
  });

  // 【補足】restore したクライアントを受け取る前にプロバイダーがアンマウントされた場合、そのクライアントを解放する（リーク防止）ことを確認する。
  it('releases a restored client when the provider unmounts before accepting it', async () => {
    const restored = createMockSession({ sessionId: 'session-b' });
    sdkMocks.MockDaemonSessionClient.restoreWorktree.mockResolvedValueOnce(
      restored,
    );
    let actions: DaemonSessionActions | undefined;
    function Harness() {
      actions = useDaemonActions();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: false });

    let loading!: Promise<void>;
    await act(async () => {
      const restoredSession = await requireActions(
        actions,
      ).restoreWorktreeSession('session-b', {
        workspaceCwd: '/mock-workspace',
      });
      loading = requireActions(actions).loadSession('session-b', {
        workspaceCwd: '/mock-workspace',
        sessionContext: { kind: 'workspace', cwd: '/mock-workspace' },
        restoredSession,
      });
      root?.unmount();
      await expect(loading).rejects.toMatchObject({ name: 'AbortError' });
    });
    root = null;

    expect(restored.detach).toHaveBeenCalledOnce();
    expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
  });

  // 【補足】ロード済みセッション間を切り替えるとき、セッションごとの client ID を使うことを確認する。
  it('uses session-scoped client IDs when switching between loaded sessions', async () => {
    const firstSession = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-a',
    });
    const secondSession = createMockSession({
      sessionId: 'session-b',
      clientId: 'client-b',
    });
    const firstSessionReloaded = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-a',
    });
    sdkMocks.sessions.push(firstSession, secondSession, firstSessionReloaded);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockClear();

    const loadB = requireActions(actions)
      .loadSession('session-b')
      .catch(() => undefined);
    await act(async () => {
      await wait(5);
      await flushPromises();
    });
    await loadB;

    const loadA = requireActions(actions)
      .loadSession('session-a')
      .catch(() => undefined);
    await act(async () => {
      await wait(5);
      await flushPromises();
    });
    await loadA;

    const loadCalls = sdkMocks.MockDaemonSessionClient.load.mock.calls;
    expect(loadCalls[0]?.[1]).toBe('session-b');
    expect(loadCalls[0]?.[3]).not.toBe('client-a');
    expect(loadCalls[1]?.[1]).toBe('session-a');
    expect(loadCalls[1]?.[3]).toBe('client-a');
  });

  // 【補足】セッション切り替え後、セッションメタデータを待たずに Goal 状態を反映することを確認する。
  it('hydrates Goal state without waiting for session metadata after a switch', async () => {
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    const providers = createDeferred<unknown>();
    const commands =
      createDeferred<Awaited<ReturnType<MockSession['supportedCommands']>>>();
    const context =
      createDeferred<Awaited<ReturnType<MockSession['context']>>>();
    sdkMocks.workspaceProviders.mockReturnValueOnce(providers.promise);
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-b',
        supportedCommands: vi.fn(() => commands.promise),
        context: vi.fn(() => context.promise),
      }),
    );

    let loadSession: Promise<void> | undefined;
    act(() => {
      loadSession = requireActions(actions).loadSession('session-b');
    });
    await act(async () => {
      await wait(5);
      await loadSession;
      await flushPromises();
    });
    const goalStateBeforeMetadata = connection?.goalState;

    providers.resolve({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      providers: [],
    });
    commands.resolve({
      v: 1,
      sessionId: 'session-b',
      availableCommands: [],
      availableSkills: [],
    });
    context.resolve({
      v: 1,
      sessionId: 'session-b',
      workspaceCwd: '/mock-workspace',
      state: {},
    });
    await act(async () => {
      await flushPromises();
    });

    expect(goalStateBeforeMetadata).toEqual({
      v: 2,
      goal: null,
      activity: 'idle',
    });
    expect(connection?.goalState).toEqual({
      v: 2,
      goal: null,
      activity: 'idle',
    });
  });

  // 【補足】イベントストリーム開始時に、ハイドレート済みの Goal 状態を保持する（上書きしない）ことを確認する。
  it('preserves hydrated Goal state when the event stream starts', async () => {
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
    const goal = createDeferred<GoalStateResponse>();
    const eventApplied = createDeferred<void>();
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-b',
        goal: vi.fn(() => goal.promise),
        events: async function* events(opts = {}) {
          yield {
            v: 1,
            type: 'git_branch_changed',
            data: { branch: 'feature' },
          };
          eventApplied.resolve();
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        },
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    act(() => {
      void requireActions(actions).loadSession('session-b');
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection?.goalState).toBeUndefined();

    await act(async () => {
      goal.resolve({
        snapshot: { v: 2, goal: null, activity: 'idle' },
      });
      await eventApplied.promise;
      await flushPromises();
    });

    expect(connection).toMatchObject({
      sessionId: 'session-b',
      gitBranch: 'feature',
      goalState: { v: 2, goal: null, activity: 'idle' },
    });
  });

  // 【補足】切り替え先のセッションがクローズ処理中の場合、セッション切り替えを再試行することを確認する。
  it('retries a session switch while the target session is closing', async () => {
    const firstSession = createMockSession({ sessionId: 'session-a' });
    const secondSession = createMockSession({ sessionId: 'session-b' });
    sdkMocks.sessions.push(firstSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
      historyPageSize: 100,
      reconnectDelayMs: 10,
      maxReconnectDelayMs: 100,
    });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    const closingError = new DaemonHttpError(
      404,
      {
        code: 'session_closing',
        error:
          'No session with id "session-b". The session is closing; retry after close completes',
        sessionId: 'session-b',
      },
      'POST /session/:id/load: No session with id "session-b". The session is closing; retry after close completes',
    );
    sdkMocks.MockDaemonSessionClient.load
      .mockRejectedValueOnce(closingError)
      .mockRejectedValueOnce(closingError);
    sdkMocks.sessions.push(secondSession);

    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    vi.useFakeTimers();
    try {
      let switched: Promise<void> | undefined;
      act(() => {
        switched = requireActions(actions).loadSession('session-b');
      });
      if (!switched) throw new Error('Session switch was not started');
      await act(async () => {
        await flushPromises();
      });
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
        await flushPromises();
      });
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
        await flushPromises();
      });
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(3);

      await act(async () => {
        await expect(switched).resolves.toBeUndefined();
        await flushPromises();
      });
      expect(connection).toMatchObject({
        status: 'connected',
        sessionId: 'session-b',
        missingSession: false,
      });
      expect(notices).toEqual([]);
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】容量不足（acp_child_capacity_exhausted）で拒否された場合、自動ロードの再試行を止めることを確認する。
  it.each([
    { code: 'acp_child_capacity_exhausted' },
    { data: { errorKind: 'acp_child_capacity_exhausted', httpStatus: 503 } },
  ])('stops automatic load retries on capacity rejection %j', async (body) => {
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => flushPromises());
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValue(
      new DaemonHttpError(503, body, 'capacity reached'),
    );
    vi.useFakeTimers();
    try {
      const switched = requireActions(actions)
        .loadSession('session-b')
        .catch(() => undefined);
      await act(async () => {
        await flushPromises();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
        await flushPromises();
      });
      await switched;
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();
      expect(connection).toMatchObject({
        status: 'error',
        sessionId: 'session-b',
        missingSession: false,
        error: 'capacity reached',
        capacityRecovery: { sessionId: 'session-b', mode: 'load' },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】i18n プロバイダーがなくても、自動ロード時に読める容量不足の理由を表示することを確認する。
  it('shows a readable capacity reason on automatic load without an i18n provider', async () => {
    let connection: DaemonConnectionState | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new DaemonHttpError(
        503,
        { code: 'acp_child_capacity_exhausted' },
        'capacity reached',
      ),
    );
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'cold-session',
    });
    await act(async () => flushPromises());
    expect(connection).toMatchObject({
      status: 'error',
      missingSession: false,
      error:
        'The service has reached its concurrent capacity limit and cannot start this session. Try again later or cancel this operation.',
    });
  });

  // 【補足】restore_in_progress（復元処理中）でロードが失敗したら、デーモンが示した遅延の後に再試行することを確認する。
  it('retries restore_in_progress loads after the advertised delay', async () => {
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => flushPromises());
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          code: 'restore_in_progress',
          reason: 'restore_in_progress',
          retryable: true,
          retryAfterSeconds: 2,
          sessionId: 'session-b',
        },
        'Session restore is already in progress',
      ),
    );
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-b' }));

    vi.useFakeTimers();
    try {
      const switched = requireActions(actions).loadSession('session-b');
      await act(async () => flushPromises());
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_999);
        await flushPromises();
      });
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
        await switched;
        await flushPromises();
      });
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】restore_in_progress の再試行遅延が大きすぎる場合は上限で切り詰めることを確認する。
  it('caps an oversized restore_in_progress retry delay', async () => {
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => flushPromises());
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          code: 'restore_in_progress',
          reason: 'restore_in_progress',
          retryable: true,
          retryAfterSeconds: 100_000,
          sessionId: 'session-b',
        },
        'Session restore is already in progress',
      ),
    );
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-b' }));

    vi.useFakeTimers();
    try {
      const switched = requireActions(actions).loadSession('session-b');
      await act(async () => flushPromises());
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(59_999);
        await flushPromises();
      });
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
        await switched;
        await flushPromises();
      });
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】自動再接続が無効なら、クローズ中のセッションを再試行しないことを確認する。
  it('does not retry a closing session when auto-reconnect is disabled', async () => {
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new DaemonHttpError(
        404,
        {
          code: 'session_closing',
          error:
            'No session with id "session-b". The session is closing; retry after close completes',
          sessionId: 'session-b',
        },
        'POST /session/:id/load: No session with id "session-b". The session is closing; retry after close completes',
      ),
    );

    await expect(
      requireActions(actions).loadSession('session-b'),
    ).rejects.toThrow();
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
  });

  // 【補足】存在しないセッションへの再試行はしないことを確認する。
  it('does not retry a missing session', async () => {
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new DaemonHttpError(
        404,
        {
          code: 'session_not_found',
          error: 'No session with id "session-b"',
          sessionId: 'session-b',
        },
        'POST /session/:id/load: No session with id "session-b"',
      ),
    );

    await expect(
      requireActions(actions).loadSession('session-b'),
    ).rejects.toThrow();
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
  });

  // 【補足】より新しい切り替えが行われた後は、クローズ中だった古いセッションを再試行しないことを確認する。
  it('does not retry a closing session after a newer switch', async () => {
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
      reconnectDelayMs: 50,
      maxReconnectDelayMs: 50,
    });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new DaemonHttpError(
        404,
        {
          code: 'session_closing',
          error:
            'No session with id "session-b". The session is closing; retry after close completes',
          sessionId: 'session-b',
        },
        'POST /session/:id/load: No session with id "session-b". The session is closing; retry after close completes',
      ),
    );
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-c' }));

    vi.useFakeTimers();
    try {
      const loadB = requireActions(actions)
        .loadSession('session-b')
        .catch(() => undefined);
      await act(async () => {
        await flushPromises();
      });
      const loadC = requireActions(actions).loadSession('session-c');
      await act(async () => {
        await flushPromises();
      });
      await expect(loadC).resolves.toBeUndefined();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
        await flushPromises();
      });
      await loadB;

      expect(
        sdkMocks.MockDaemonSessionClient.load.mock.calls.map((call) => call[1]),
      ).toEqual(['session-b', 'session-c']);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】セッション分岐（branch）でチェックポイントを転送し、永続化された分岐セッションを別途ロードすることを確認する。
  it('forwards the checkpoint and loads the persisted branch separately', async () => {
    window.sessionStorage.clear();
    const sourceSession = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-a',
    });
    const branchedSession = createMockSession({
      sessionId: 'session-b',
      clientId: 'client-b',
    });
    sdkMocks.branchSession.mockResolvedValue({
      sessionId: 'session-b',
      displayName: 'Branch 1',
    });
    sdkMocks.sessions.push(sourceSession, branchedSession);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockClear();

    const branch = requireActions(actions).branchSession({
      name: 'Branch 1',
      atRecordId: 'checkpoint-1',
    });
    await act(async () => {
      await wait(5);
      await flushPromises();
    });
    await expect(branch).resolves.toEqual({
      sessionId: 'session-b',
      displayName: 'Branch 1',
      switchStarted: true,
      switchCompleted: expect.any(Promise),
    });
    await expect((await branch).switchCompleted).resolves.toBe(true);
    expect(sdkMocks.branchSession).toHaveBeenCalledWith(
      'session-a',
      { name: 'Branch 1', atRecordId: 'checkpoint-1' },
      'client-a',
    );
    const loadCalls = sdkMocks.MockDaemonSessionClient.load.mock.calls;
    expect(loadCalls[0]?.[1]).toBe('session-b');
    expect(loadCalls[0]?.[3]).toMatch(/^webui_/);
  });

  // 【補足】並行した 2 つ目の分岐要求は拒否し、最初の分岐を開くことを確認する。
  it('rejects a concurrent branch and opens the first branch', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      workspaceCwd: '/mock-workspace',
      features: ['client_identity'],
      modelServices: [],
    });
    const sourceSession = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-a',
    });
    const branchedSession = createMockSession({
      sessionId: 'session-b',
      clientId: 'client-b',
    });
    const firstBranch = createDeferred<{
      sessionId: string;
      displayName: string;
      clientId: string;
    }>();
    sdkMocks.branchSession.mockReturnValueOnce(firstBranch.promise);
    sdkMocks.sessions.push(sourceSession, branchedSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockClear();

    let first!: Promise<{
      sessionId: string;
      displayName: string;
      switchStarted: boolean;
    }>;
    let second!: Promise<unknown>;
    await act(async () => {
      first = requireActions(actions).branchSession({ name: 'First' });
      second = requireActions(actions)
        .branchSession({ name: 'Second' })
        .catch((error: unknown) => error);
      await flushPromises();
    });
    await expect(second).resolves.toMatchObject({ name: 'InvalidStateError' });
    expect(sdkMocks.branchSession).toHaveBeenCalledOnce();
    let firstResult:
      | {
          sessionId: string;
          displayName: string;
          switchStarted: boolean;
          switchCompleted?: Promise<boolean>;
        }
      | undefined;
    await act(async () => {
      firstBranch.resolve({
        sessionId: 'session-b',
        displayName: 'First',
        clientId: 'client-b',
      });
      firstResult = await first;
      await flushPromises();
    });
    expect(firstResult).toEqual({
      sessionId: 'session-b',
      displayName: 'First',
      switchStarted: true,
      switchCompleted: expect.any(Promise),
    });
    await expect(firstResult!.switchCompleted).resolves.toBe(true);
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();
    expect(sdkMocks.MockDaemonSessionClient.load.mock.calls[0]?.[1]).toBe(
      'session-b',
    );
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-b',
      clientId: 'client-b',
    });
  });
  // 【補足】デーモンの capabilities を接続状態に公開することを確認する。
  it('exposes daemon capabilities on the connection state', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: ['client_heartbeat', 'workspace_memory'],
      modelServices: ['qwen'],
      workspaceCwd: '/mock-workspace',
    });
    sdkMocks.sessions.push(createMockSession());
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });

    expect(connection?.capabilities).toMatchObject({
      features: ['client_heartbeat', 'workspace_memory'],
      workspaceCwd: '/mock-workspace',
    });
  });

  // 【補足】復元されたセッションの表示名を接続状態に公開することを確認する。
  it('exposes the restored session display name on the connection state', async () => {
    sdkMocks.sessions.push(
      createMockSession({ state: { displayName: 'Named session' } }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });

    expect(connection).toMatchObject({
      sessionId: 'session-1',
      displayName: 'Named session',
    });
  });

  // 【補足】メタデータイベントから接続状態の表示名を更新することを確認する。
  it('updates the connection display name from metadata events', async () => {
    sdkMocks.sessions.push(
      createMockSession({
        events: async function* metadataEvents(
          opts: { signal?: AbortSignal } = {},
        ) {
          yield {
            id: 9,
            v: 1,
            type: 'session_metadata_updated',
            data: {
              sessionId: 'session-1',
              displayName: 'Updated session',
            },
          };
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      sessionId: 'session-1',
      displayName: 'Updated session',
      goalState: { v: 2, goal: null, activity: 'idle' },
    });
  });

  // 【補足】デーモンが状態の resync を要求したら、内部で復旧する（ユーザー操作なしで再ロードする）ことを確認する。
  it('recovers internally when the daemon requests a state resync', async () => {
    const firstSession = createMockSession({
      sessionId: 'session-resync',
      events: async function* resyncEvents() {
        yield {
          id: 11,
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'slow_client',
            lastDeliveredId: 10,
            earliestAvailableId: 15,
          },
        };
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-resync',
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      connection = useDaemonConnection();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(20);
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      'session-resync',
      { workspaceCwd: '/mock-workspace', timeoutMs: 70_000 },
      expect.any(String),
    );
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-resync',
    });
    expect(blocks).toEqual([]);
  });

  // 【補足】ハートビート（生存確認）が繰り返し失敗したら、接続を unhealthy（不健全）にすることを確認する。
  it('marks the connection unhealthy after repeated heartbeat failures', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: ['client_heartbeat'],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    const heartbeat = vi.fn(async () => {
      throw new Error('heartbeat lost');
    });
    sdkMocks.sessions.push(
      createMockSession({
        heartbeat,
        events: createIdleEvents(),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      heartbeatIntervalMs: 1,
      heartbeatFailureThreshold: 2,
    });

    await act(async () => {
      await wait(50);
      await flushPromises();
    });

    expect(heartbeat.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(connection).toMatchObject({
      status: 'disconnected',
      error: 'heartbeat lost',
    });
  });

  // 【補足】一時的なハートビート失敗の後も、standalone の識別情報を保持することを確認する。
  it('retains standalone identity after transient heartbeat failures', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: ['client_heartbeat', 'standalone_sessions_v1'],
      modelServices: [],
      workspaceCwd: '/primary',
    });
    const heartbeat = vi.fn(async () => {
      throw new Error('heartbeat lost');
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-heartbeat',
        workspaceCwd: '/private/standalone-heartbeat',
        session: {
          sessionId: 'standalone-heartbeat',
          workspaceCwd: '/private/standalone-heartbeat',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-heartbeat',
          workingDirectory: { state: 'ready' },
        },
        heartbeat,
        events: createIdleEvents(),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'standalone-heartbeat',
      sessionContext: { kind: 'standalone' },
      heartbeatIntervalMs: 1,
      heartbeatFailureThreshold: 1,
    });
    await act(async () => {
      await wait(50);
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'disconnected',
      sessionId: 'standalone-heartbeat',
      sessionContext: { kind: 'standalone' },
      standaloneSession: { workingDirectory: { state: 'ready' } },
      error: 'heartbeat lost',
    });
  });

  // 【補足】終端的なハートビート失敗の後は、standalone の識別情報をクリアすることを確認する。
  it('clears standalone identity after a terminal heartbeat failure', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: ['client_heartbeat', 'standalone_sessions_v1'],
      modelServices: [],
      workspaceCwd: '/primary',
    });
    const heartbeat = vi.fn(async () => {
      throw Object.assign(new Error('session gone'), { status: 410 });
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-gone',
        workspaceCwd: '/private/standalone-gone',
        session: {
          sessionId: 'standalone-gone',
          workspaceCwd: '/private/standalone-gone',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-gone',
          workingDirectory: { state: 'ready' },
        },
        heartbeat,
        events: createIdleEvents(),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'standalone-gone',
      sessionContext: { kind: 'standalone' },
      heartbeatIntervalMs: 1,
      heartbeatFailureThreshold: 1,
    });
    await act(async () => {
      await wait(50);
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'disconnected',
      missingSession: true,
    });
    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.sessionContext).toEqual({ kind: 'standalone' });
    expect(connection?.workspaceCwd).toBeUndefined();
    expect(connection?.standaloneSession).toBeUndefined();
  });

  // 【補足】同じ ID で置き換えられた古い attach の遅れたハートビート失敗を無視することを確認する。
  it('ignores a late heartbeat failure from a replaced same-id attachment', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: ['client_heartbeat'],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    const releaseHeartbeat = createDeferred<void>();
    const sourceHeartbeat = vi.fn(async () => {
      await releaseHeartbeat.promise;
      throw Object.assign(new Error('source session gone'), { status: 410 });
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-a',
        clientId: 'client-a',
        heartbeat: sourceHeartbeat,
        events: createIdleEvents(),
      }),
      createMockSession({
        sessionId: 'session-a',
        clientId: 'client-b',
        events: createIdleEvents(),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
      clientId: 'client-a',
      heartbeatIntervalMs: 20,
      heartbeatFailureThreshold: 1,
    });
    await vi.waitFor(() => expect(sourceHeartbeat).toHaveBeenCalled());

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          sessionId="session-a"
          clientId="client-b"
          heartbeatIntervalMs={20}
          heartbeatFailureThreshold={1}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-a',
      clientId: 'client-b',
    });

    releaseHeartbeat.resolve();
    await act(async () => {
      await wait(30);
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-a',
      clientId: 'client-b',
      missingSession: false,
    });
    expect(connection?.error).toBeUndefined();
  });

  // 【補足】ハートビートで終端的な HTTP エラー（セッション消滅など）が返ったら、古いセッションをクリアすることを確認する。
  it('clears stale sessions on terminal HTTP heartbeat errors', async () => {
    sdkMocks.workspaceProviders.mockResolvedValue(
      workspaceProvidersWithReasoningPreview(),
    );
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: ['client_heartbeat'],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    const heartbeat = vi.fn(async () => {
      throw Object.assign(new Error('session gone'), { status: 410 });
    });
    sdkMocks.sessions.push(
      createMockSession({
        heartbeat,
        context: vi.fn(async () => sessionContextWithModels('session-1')),
        events: createIdleEvents(),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      heartbeatIntervalMs: 20,
      heartbeatFailureThreshold: 1,
    });

    await act(async () => {
      await wait(50);
      await flushPromises();
    });

    expect(heartbeat).toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'disconnected',
      error: 'session gone',
      errorStatus: 410,
      missingSession: true,
      capabilities: {
        workspaceCwd: '/mock-workspace',
        features: ['client_heartbeat'],
      },
    });
    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.context).toBeUndefined();
    expect(connection?.reasoning).toBeUndefined();
    expect(connection?.models?.[0]?.reasoningPreview).toEqual({
      enabled: true,
      effort: 'xhigh',
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
    });
  });

  // 【補足】ハートビート失敗の閾値が通信失敗で終わった場合、直近の HTTP ステータスを使って判定することを確認する。
  it('uses recent HTTP status when heartbeat threshold ends with transport failure', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: ['client_heartbeat'],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    const heartbeat = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('session gone'), { status: 410 }),
      )
      .mockRejectedValue(new Error('heartbeat lost'));
    sdkMocks.sessions.push(
      createMockSession({
        heartbeat,
        events: createIdleEvents(),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      heartbeatIntervalMs: 1,
      heartbeatFailureThreshold: 2,
    });

    await vi.waitFor(() =>
      expect(heartbeat.mock.calls.length).toBeGreaterThanOrEqual(2),
    );
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({
      status: 'disconnected',
      error: 'session gone',
      errorStatus: 410,
      missingSession: true,
    });
    expect(connection?.sessionId).toBeUndefined();
  });

  // 【補足】セッション欠落のハートビートステータスを、後の別の HTTP 失敗で上書きせず保持することを確認する。
  it('preserves missing-session heartbeat status across later HTTP failures', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: ['client_heartbeat'],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    const heartbeat = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('session gone'), { status: 410 }),
      )
      .mockRejectedValue(
        Object.assign(new Error('server error'), { status: 500 }),
      );
    sdkMocks.sessions.push(
      createMockSession({
        heartbeat,
        events: createIdleEvents(),
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      heartbeatIntervalMs: 1,
      heartbeatFailureThreshold: 2,
    });

    await vi.waitFor(() =>
      expect(heartbeat.mock.calls.length).toBeGreaterThanOrEqual(2),
    );
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'disconnected',
      error: 'session gone',
      errorStatus: 410,
      missingSession: true,
    });
    expect(connection?.sessionId).toBeUndefined();
  });

  // 【補足】ハートビートで終端的な HTTP エラーが返ったら、プロンプト状態もクリアすることを確認する。
  it('clears prompt state on terminal HTTP heartbeat errors', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: ['client_heartbeat'],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    const releaseHeartbeatFailure = createDeferred<void>();
    const heartbeat = vi.fn(async () => {
      await releaseHeartbeatFailure.promise;
      throw Object.assign(new Error('session gone'), { status: 410 });
    });
    const submitStarted = createDeferred<void>();
    const session = createMockSession({
      heartbeat,
      submitPrompt: vi.fn((_req: unknown, signal?: AbortSignal) => {
        submitStarted.resolve();
        return new Promise<NonBlockingPromptAccepted>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(createAbortError()), {
            once: true,
          });
        });
      }),
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';

    function Harness() {
      actions = useDaemonActions();
      streamingState = useDaemonStreamingState();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      heartbeatIntervalMs: 1,
      heartbeatFailureThreshold: 1,
    });
    const providerActions = requireActions(actions);

    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('still running');
      await submitStarted.promise;
      await flushPromises();
    });

    await act(async () => {
      releaseHeartbeatFailure.resolve();
      await wait(50);
      await flushPromises();
    });

    expect(streamingState).toBe('idle');
    const runningPrompt = promptResult;
    if (!runningPrompt) throw new Error('prompt was not started');
    await expect(runningPrompt).resolves.toEqual({
      stopReason: 'cancelled',
    });
  });

  // 【補足】ハートビートで認証失敗（401/403）が返ったら、auth-error 状態に入ることを確認する。
  it.each([401, 403])(
    'enters auth-error state on %d heartbeat auth failures',
    async (status) => {
      sdkMocks.capabilities.mockResolvedValue({
        v: 1,
        mode: 'http-bridge',
        features: ['client_heartbeat'],
        modelServices: [],
        workspaceCwd: '/mock-workspace',
      });
      const heartbeat = vi.fn(async () => {
        throw Object.assign(new Error('Unauthorized'), { status });
      });
      sdkMocks.sessions.push(
        createMockSession({
          heartbeat,
          async *events(opts = {}) {
            yield replayComplete;
            yield lifecycleFrame(1, 'started');
            await untilAborted(opts.signal);
          },
        }),
      );
      let connection: DaemonConnectionState | undefined;
      let trajectory: ReturnType<typeof useTrajectoryLiveSnapshot> | undefined;

      function Harness() {
        connection = useDaemonConnection();
        trajectory = useTrajectoryLiveSnapshot();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        autoReconnect: true,
        heartbeatIntervalMs: 1,
        heartbeatFailureThreshold: 1,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });

      await act(async () => {
        await wait(20);
        await flushPromises();
      });

      expect(heartbeat).toHaveBeenCalled();
      expect(trajectory).toMatchObject({
        status: 'stale',
        reason: 'auth_failure',
      });
      expect([...trajectory!.tools.entries.values()][0]?.status).toBe(
        'unknown',
      );
      expect(connection).toMatchObject({
        status: 'error',
        error: 'Unauthorized',
        errorStatus: status,
      });
      expect(connection?.sessionId).toBeUndefined();
      expect(connection?.context).toBeUndefined();
      expect(connection?.reasoning).toBeUndefined();
    },
  );

  // 【補足】プロバイダーの props が変わった後は、古い接続試行の結果を無視することを確認する。
  it('ignores stale connect attempts after provider props change', async () => {
    const staleLoad = createDeferred<MockSession>();
    const staleSession = createMockSession({ sessionId: 'session-a' });
    const activeSession = createMockSession({ sessionId: 'session-b' });
    sdkMocks.MockDaemonSessionClient.load
      .mockImplementationOnce(async () => staleLoad.promise)
      .mockImplementationOnce(async () => activeSession);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          sessionId="session-a"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4171"
          autoConnect={true}
          sessionId="session-b"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({ sessionId: 'session-b' });

    staleLoad.resolve(staleSession);
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({ sessionId: 'session-b' });
  });

  // 【補足】後始末中に中断されたセッションロードを AbortError として reject することを確認する。
  it('rejects interrupted session loads as AbortError during cleanup', async () => {
    const session = createMockSession({ events: createIdleEvents() });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(async () => {
      throw createAbortError();
    });

    await act(async () => {
      const loadPromise = requireActions(actions).loadSession('session-b');
      await expect(loadPromise).rejects.toMatchObject({
        name: 'AbortError',
      });
      await flushPromises();
    });
    expect(blocks).toEqual([]);
  });

  // 【補足】ロードの監視タイマー（watchdog）が期限切れになった後は、セッションを attach しないことを確認する。
  it('does not attach a session after its load watchdog expires', async () => {
    const firstSession = createMockSession({ sessionId: 'session-a' });
    const lateSession = createMockSession({ sessionId: 'session-b' });
    const lateLoad = createDeferred<MockSession>();
    sdkMocks.sessions.push(firstSession);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
      async () => lateLoad.promise,
    );

    vi.useFakeTimers();
    try {
      const loadPromise = requireActions(actions).loadSession('session-b');
      const rejection = loadPromise.catch((error: unknown) => error);
      await act(async () => {
        await flushPromises();
        await vi.advanceTimersByTimeAsync(75_000);
      });
      const loadError = await rejection;
      expect(loadError).toBeInstanceOf(Error);
      expect((loadError as Error).message).toContain('Session load timed out');
      expect(connection).toMatchObject({ sessionId: undefined });

      lateLoad.resolve(lateSession);
      await act(async () => {
        await flushPromises();
      });
      expect(connection).toMatchObject({ sessionId: undefined });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】restore が 504（ゲートウェイタイムアウト）を返した場合、セッションが存在しないとは扱わずにエラーを表示することを確認する。
  it('surfaces a restore 504 without treating the session as missing', async () => {
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new DaemonHttpError(
        504,
        {
          code: 'session_restore_timeout',
          errorKind: 'restore_timeout',
          retryable: true,
        },
        'AcpSessionBridge session/load timed out after 60000ms',
      ),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
      sessionId: 'large-session',
    });

    expect(connection).toMatchObject({
      status: 'error',
      error: 'AcpSessionBridge session/load timed out after 60000ms',
      errorStatus: 504,
      missingSession: false,
    });
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      'large-session',
      { workspaceCwd: '/mock-workspace', timeoutMs: 70_000 },
      expect.any(String),
    );
  });

  // 【補足】ログアウト後、プロバイダーを再読み込みせずに observer のモデル表示を同期することを確認する（モデル ID の各パターンで実行）。
  it.each(['', 'bailian', 'qwen3.8-max', 'standalone'])(
    'synchronizes an observer model after logout without a provider reload (model: %s)',
    async (testCase) => {
      const standalone = testCase === 'standalone';
      const modelId = standalone ? 'qwen3.8-max' : testCase;
      if (standalone)
        sdkMocks.capabilities.mockResolvedValue({
          workspaceCwd: '/primary',
          features: ['standalone_sessions_v1'],
        });
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      const changed = createDeferred<void>();
      let signedOut = false;
      const context = vi.fn(
        async (): Promise<DaemonSessionContextStatus> => ({
          v: 1,
          sessionId: 'observer',
          workspaceCwd: '/mock-workspace',
          state: {
            models: {
              currentModelId: signedOut ? modelId : 'qwen3.8-max',
              availableModels: (signedOut
                ? modelId && modelId !== 'qwen3.8-max'
                  ? [modelId]
                  : []
                : ['qwen3.8-max']
              ).map((id) => ({ modelId: id })),
            },
          },
        }),
      );
      const session = createMockSession({
        sessionId: 'observer',
        ...(standalone
          ? {
              session: {
                sessionId: 'observer',
                workspaceCwd: '/mock-workspace',
                sourceType: 'standalone',
                context: { kind: 'standalone' },
                projectlessOutputDirectory: '/output/observer',
                workingDirectory: { state: 'ready' },
              },
            }
          : {}),
        context,
        async *events(opts) {
          await changed.promise;
          yield {
            v: 1,
            id: 1,
            type: 'model_switched',
            data: {
              sessionId: 'observer',
              modelId,
              subscriptionSignedOut: true,
            },
          } as DaemonEvent;
          yield* createIdleEvents()(opts);
        },
      });
      sdkMocks.sessions.push(session);
      const originalWorkspace =
        sdkMocks.workspaceByCwd.getMockImplementation()!;
      const reload = vi.fn();
      sdkMocks.workspaceByCwd.mockImplementation((cwd) => ({
        ...originalWorkspace(cwd),
        reloadModelProviders: reload,
        workspaceProviders: sdkMocks.workspaceProviders,
      }));
      let connection: DaemonConnectionState | undefined;
      let transcript: readonly DaemonTranscriptBlock[] = [];
      function Harness() {
        connection = useDaemonConnection();
        transcript = useDaemonTranscriptBlocks();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        ...(standalone
          ? {
              sessionId: 'observer',
              sessionContext: { kind: 'standalone' as const },
            }
          : {}),
      });
      expect(connection?.currentModel).toBe('qwen3.8-max');
      sdkMocks.workspaceByCwd.mockClear();
      sdkMocks.workspaceProviders.mockResolvedValue({
        v: 1,
        initialized: true,
        workspaceCwd: '/mock-workspace',
        providers: [],
      });
      await act(async () => {
        signedOut = true;
        changed.resolve();
        await flushPromises();
      });
      expect(connection?.currentModel).toBe(modelId || undefined);
      expect(connection?.models?.map((model) => model.id)).toEqual(
        modelId && modelId !== 'qwen3.8-max' ? [modelId] : [],
      );
      expect(connection?.providers?.current?.authType).toBeUndefined();
      expect(connection?.sessionId).toBe('observer');
      expect(reload).not.toHaveBeenCalled();
      if (standalone) expect(sdkMocks.workspaceByCwd).not.toHaveBeenCalled();
      expect(
        transcript.some(
          (block) =>
            block.kind === 'status' && block.source === 'model_switched',
        ),
      ).toBe(false);
    },
  );

  // 【補足】より古い同一セッションのロードが後から確定しても、更新済みのモデルカタログを保持することを確認する。
  it.each([false, true])(
    'keeps a refreshed model catalog when an older same-session load settles (read only: %s)',
    async (readOnly) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      const catalog = (modelId: string): DaemonSessionContextStatus => ({
        v: 1,
        sessionId: 'session-a',
        workspaceCwd: '/mock-workspace',
        state: {
          models: {
            currentModelId: readOnly ? modelId : 'catalog-a0',
            availableModels: [{ modelId }],
          },
        },
      });
      const initial = createMockSession({
        sessionId: 'session-a',
        context: vi.fn(async () => catalog('catalog-a0')),
      });
      sdkMocks.sessions.push(initial);
      let actions: DaemonSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        return null;
      }
      await renderWithProvider(<Harness />, { autoConnect: true });
      expect(connection?.models?.map((m) => m.id)).toEqual(['catalog-a0']);
      const goal = createDeferred<GoalStateResponse>();
      const subscribed = createDeferred<void>();
      const context = vi
        .fn()
        .mockResolvedValueOnce(catalog('catalog-a'))
        .mockResolvedValue(catalog('catalog-b'));
      const replacement = createMockSession({
        sessionId: 'session-a',
        context,
        goal: vi.fn(() => goal.promise),
        events: createPendingEvents(subscribed),
      });
      replacement.client = initial.client;
      sdkMocks.MockDaemonSessionClient.load.mockResolvedValueOnce(replacement);
      const originalWorkspace =
        sdkMocks.workspaceByCwd.getMockImplementation()!;
      const reloadModelProviders = vi.fn(async () => ({
        status: 'applied' as const,
      }));
      sdkMocks.workspaceByCwd.mockImplementation((cwd) => ({
        ...originalWorkspace(cwd),
        reloadModelProviders,
        workspaceProviders: sdkMocks.workspaceProviders,
      }));
      let reload: Promise<void> | undefined;
      act(() => {
        reload = requireActions(actions).reloadSession(
          new AbortController().signal,
        );
      });
      await act(async () => {
        await flushPromises();
      });
      expect(context).toHaveBeenCalledOnce();
      await act(async () => {
        await requireActions(actions).refreshModels(
          undefined,
          readOnly ? { reloadProviders: false } : undefined,
        );
      });
      expect(connection?.models?.map((m) => m.id)).toEqual(['catalog-b']);
      await act(async () => {
        goal.resolve({ snapshot: { v: 2, goal: null, activity: 'idle' } });
        await reload;
        await subscribed.promise;
        await flushPromises();
      });
      expect(connection?.models?.map((m) => m.id)).toEqual(['catalog-b']);
      expect(connection?.currentModel).toBe(
        readOnly ? 'catalog-b' : 'catalog-a0',
      );
      expect(reloadModelProviders).toHaveBeenCalledTimes(readOnly ? 0 : 1);
    },
  );

  // 【補足】同一セッションの再ロードが中断された場合、現在の transcript を保持することを確認する。
  it('keeps the current transcript when a same-session reload is aborted', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    const replacement = createDeferred<MockSession>();
    const currentSession = createMockSession({
      sessionId: 'session-a',
      replaySnapshot: createTextReplaySnapshot('current transcript'),
    });
    sdkMocks.sessions.push(currentSession);
    let actions: DaemonSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
      async () => replacement.promise,
    );
    const controller = new AbortController();
    let reloadOutcome: Promise<unknown> | undefined;
    act(() => {
      reloadOutcome = requireActions(actions)
        .reloadSession(controller.signal)
        .then(
          () => undefined,
          (error: unknown) => error,
        );
    });
    await act(async () => {
      await flushPromises();
    });

    const refreshedSession = createMockSession({
      sessionId: 'session-a',
      replaySnapshot: createTextReplaySnapshot('replacement transcript'),
    });
    let outcome: unknown;
    await act(async () => {
      controller.abort();
      replacement.resolve(refreshedSession);
      outcome = await reloadOutcome;
      await flushPromises();
    });
    expect(outcome).toMatchObject({ name: 'AbortError' });

    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'current transcript' },
    ]);
    expect(currentSession.detach).not.toHaveBeenCalled();
    expect(refreshedSession.detach).toHaveBeenCalledOnce();

    await act(async () => {
      root?.unmount();
      root = null;
      await flushPromises();
    });
  });

  // 【補足】同一セッションの再ロード後、元の attach を 1 回だけ detach することを確認する。
  it('detaches the source attachment once after a same-session reload', async () => {
    const detachFetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(null, { status: 204 }),
    );
    vi.stubGlobal('fetch', detachFetch);
    const currentSession = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-a',
      events: createIdleEvents(),
    });
    const replacementSession = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-b',
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(currentSession);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    sdkMocks.MockDaemonSessionClient.load.mockResolvedValueOnce(
      replacementSession,
    );

    let reload: Promise<void> | undefined;
    act(() => {
      reload = requireActions(actions).reloadSession(
        new AbortController().signal,
      );
    });
    await act(async () => {
      await flushPromises();
    });
    await expect(reload).resolves.toBeUndefined();

    await act(async () => {
      root?.unmount();
      root = null;
      await flushPromises();
    });

    expect(currentSession.detach).toHaveBeenCalledOnce();
    expect(detachFetch).toHaveBeenCalledOnce();
    expect(
      new Headers(detachFetch.mock.calls[0][1]?.headers).get(
        'X-Qwen-Client-Id',
      ),
    ).toBe('client-b');
  });

  // 【補足】同一セッションの再ロード中にアンマウントされた場合、両方の attach を退役させることを確認する。
  it('retires both attachments when unmounted during a same-session reload', async () => {
    const detachFetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(null, { status: 204 }),
    );
    vi.stubGlobal('fetch', detachFetch);
    const replacement = createDeferred<MockSession>();
    const source = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-a',
      events: createIdleEvents(),
    });
    const target = createMockSession({
      sessionId: 'session-a',
      clientId: 'client-b',
      events: createIdleEvents(),
    });
    sdkMocks.sessions.push(source);
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
      async () => replacement.promise,
    );
    let reloadOutcome: Promise<unknown> | undefined;
    act(() => {
      reloadOutcome = requireActions(actions)
        .reloadSession(new AbortController().signal)
        .then(
          () => undefined,
          (error: unknown) => error,
        );
    });
    await act(async () => {
      await flushPromises();
    });
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();

    await act(async () => {
      root?.unmount();
      root = null;
    });
    await expect(reloadOutcome).resolves.toMatchObject({ name: 'AbortError' });

    replacement.resolve(target);
    await act(async () => {
      await flushPromises();
    });

    const detachedClientIds = detachFetch.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get('X-Qwen-Client-Id'),
    );
    expect(detachedClientIds).toEqual(
      expect.arrayContaining(['client-a', 'client-b']),
    );
  });

  // 【補足】既定のセッション切り替えでは、transcript を即座にクリアすることを確認する。
  it('clears transcript immediately for default session switches', async () => {
    const nextSession = createDeferred<MockSession>();
    const currentSession = createMockSession({
      replaySnapshot: createTextReplaySnapshot('old transcript'),
    });
    sdkMocks.sessions.push(currentSession);
    let actions: DaemonSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      await flushPromises();
    });
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'old transcript' },
    ]);
    sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
      async () => nextSession.promise,
    );

    const loadPromise = requireActions(actions)
      .loadSession('session-b')
      .catch(() => undefined);
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toEqual([]);
    nextSession.resolve(
      createMockSession({
        sessionId: 'session-b',
        replaySnapshot: createTextReplaySnapshot('new transcript'),
      }),
    );
    await act(async () => {
      await loadPromise;
      await flushPromises();
    });
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'new transcript' },
    ]);
  });

  // 【補足】ロードが失敗しても、クリア済みの対象を保持し、エラーを公開することを確認する。
  it('keeps the cleared target and exposes the error when load fails', async () => {
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-a',
        workspaceCwd: '/work/a',
        replaySnapshot: createTextReplaySnapshot('old transcript'),
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => flushPromises());
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new Error('load failed'),
    );

    await act(async () => {
      await expect(
        requireActions(actions).loadSession('session-b', {
          workspaceCwd: '/work/b',
        }),
      ).rejects.toThrow('load failed');
      await flushPromises();
    });

    expect(blocks).toEqual([]);
    expect(connection).toMatchObject({
      sessionId: 'session-b',
      workspaceCwd: '/work/b',
      error: 'load failed',
    });
  });

  // 【補足】controlled の sessionId が変わったら、そのセッションをロードすることを確認する。
  it('loads controlled sessionId changes', async () => {
    const nextSession = createDeferred<MockSession>();
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-a',
        replaySnapshot: createTextReplaySnapshot('old transcript'),
      }),
    );
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    expect(connection).toMatchObject({ sessionId: 'session-a' });
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'old transcript' },
    ]);
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
      async () => nextSession.promise,
    );

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          sessionId="session-b"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      sessionId: 'session-b',
      loadingTranscript: true,
    });
    expect(blocks).toEqual([]);
    nextSession.resolve(
      createMockSession({
        sessionId: 'session-b',
        replaySnapshot: createTextReplaySnapshot('new transcript'),
      }),
    );
    await act(async () => {
      await wait(5);
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      'session-b',
      { workspaceCwd: '/mock-workspace', timeoutMs: 70_000 },
      expect.any(String),
    );
    expect(connection).toMatchObject({ sessionId: 'session-b' });
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'new transcript' },
    ]);
  });

  // 【補足】controlled のワークスペース props が後から追いついても、命令的に（アクションで）ロードしたセッションを維持することを確認する。
  it('keeps an imperatively loaded session when controlled workspace props catch up', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(undefined, { status: 204 })),
    );
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-a',
        workspaceCwd: '/work/a',
      }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
      workspaceCwd: '/work/a',
    });
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-b',
        workspaceCwd: '/work/b',
      }),
    );

    let loadSession: Promise<void> | undefined;
    act(() => {
      loadSession = requireActions(actions).loadSession('session-b', {
        workspaceCwd: '/work/b',
      });
    });
    await act(async () => {
      await wait(5);
      await flushPromises();
    });
    await act(async () => {
      await loadSession;
      await flushPromises();
    });
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-b',
      workspaceCwd: '/work/b',
    });

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          sessionId="session-b"
          workspaceCwd="/work/b"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-b',
      workspaceCwd: '/work/b',
      missingSession: false,
    });
  });

  // 【補足】メタデータの取得完了前でも、replay の後に transcript のローディング表示を解除することを確認する。
  it('clears transcript loading after replay before metadata finishes', async () => {
    const providers = createDeferred<unknown>();
    const commands =
      createDeferred<Awaited<ReturnType<MockSession['supportedCommands']>>>();
    const context =
      createDeferred<Awaited<ReturnType<MockSession['context']>>>();
    sdkMocks.workspaceProviders.mockReturnValueOnce(providers.promise);
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-a',
        replaySnapshot: createTextReplaySnapshot('restored transcript'),
        supportedCommands: vi.fn(() => commands.promise),
        context: vi.fn(() => context.promise),
      }),
    );
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'restored transcript' },
    ]);
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-a',
      loadingTranscript: undefined,
    });

    providers.resolve({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      providers: [],
    });
    commands.resolve({
      v: 1,
      sessionId: 'session-a',
      availableCommands: [],
      availableSkills: [],
    });
    context.resolve({
      v: 1,
      sessionId: 'session-a',
      workspaceCwd: '/mock-workspace',
      state: {},
    });
    await act(async () => {
      await flushPromises();
    });
  });

  // 【補足】同じ ID で置き換えられた古い attach の古いメタデータを無視することを確認する。
  it('ignores stale metadata from a replaced same-id attachment', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    const providersA = createDeferred<unknown>();
    const commandsA =
      createDeferred<Awaited<ReturnType<MockSession['supportedCommands']>>>();
    const contextA =
      createDeferred<Awaited<ReturnType<MockSession['context']>>>();
    sdkMocks.workspaceProviders.mockReturnValueOnce(providersA.promise);
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-a',
        clientId: 'client-a',
        replaySnapshot: createTextReplaySnapshot('session a transcript'),
        supportedCommands: vi.fn(() => commandsA.promise),
        context: vi.fn(() => contextA.promise),
      }),
      createMockSession({
        sessionId: 'session-a',
        clientId: 'client-b',
        replaySnapshot: createTextReplaySnapshot('replacement transcript'),
      }),
    );
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
      clientId: 'client-a',
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({ sessionId: 'session-a' });
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'session a transcript' },
    ]);

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          sessionId="session-a"
          clientId="client-b"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({
      sessionId: 'session-a',
      clientId: 'client-b',
      loadingTranscript: undefined,
    });
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'replacement transcript' },
    ]);

    providersA.resolve({
      v: 1,
      workspaceCwd: '/mock-workspace',
      initialized: true,
      providers: [],
    });
    commandsA.resolve({
      v: 1,
      sessionId: 'session-a',
      availableCommands: [],
      availableSkills: [],
    });
    contextA.resolve({
      v: 1,
      sessionId: 'session-a',
      workspaceCwd: '/mock-workspace',
      state: { models: { currentModel: 'stale-model' } },
    });
    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      sessionId: 'session-a',
      clientId: 'client-b',
    });
    expect(connection?.currentModel).not.toBe('stale-model');
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'replacement transcript' },
    ]);
  });

  // 【補足】マウント時に controlled の sessionId をロードし、新しいセッションは作らないことを確認する。
  it('loads controlled sessionId on mount without creating a session', async () => {
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      'session-a',
      { workspaceCwd: '/mock-workspace', timeoutMs: 70_000 },
      expect.any(String),
    );
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
    expect(connection).toMatchObject({ sessionId: 'session-a' });
  });

  // 【補足】主ワークスペースへのフォールバックではなく、実際にロードされたワークスペースを公開することを確認する。
  it('publishes the loaded workspace instead of the primary fallback', async () => {
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-a',
        workspaceCwd: '/secondary-workspace',
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });

    expect(connection).toMatchObject({
      sessionId: 'session-a',
      sessionContext: {
        kind: 'workspace',
        cwd: '/secondary-workspace',
      },
      workspaceCwd: '/secondary-workspace',
    });
  });

  // 【補足】ワークスペースが設定されている場合でも、初回の controlled ロードを重複させないことを確認する。
  it('does not duplicate the initial controlled load when workspace is set', async () => {
    sdkMocks.sessions.push(
      createMockSession({ sessionId: 'session-a', clientId: 'client-a' }),
    );

    await renderWithProvider(null, {
      autoConnect: true,
      sessionId: 'session-a',
      workspaceCwd: '/mock-workspace',
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();
  });

  // 【補足】controlled の sessionId のロードでは、ロードが返る前から transcript をローディング中にすることを確認する。
  it('marks controlled sessionId load as loading transcript before load returns', async () => {
    const pendingSession = createDeferred<MockSession>();
    sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
      async () => pendingSession.promise,
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });

    expect(connection).toMatchObject({
      status: 'connecting',
      sessionId: 'session-a',
      loadingTranscript: true,
    });

    pendingSession.resolve(createMockSession({ sessionId: 'session-a' }));
    await act(async () => {
      await flushPromises();
    });
  });

  // 【補足】プロンプトを送っていなくても、観測した turn_complete / turn_error の後に復旧（recovery）情報を再取得することを確認する。
  it.each(['turn_complete', 'turn_error'] as const)(
    'refreshes recovery after an observed %s without submitting a prompt',
    async (terminalType) => {
      const start = createDeferred<void>();
      const finish = createDeferred<void>();
      const initial = {
        v: 1 as const,
        sessionId: 'session-1',
        workspaceCwd: '/mock-workspace',
        state: {},
        recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
      };
      const recovery =
        terminalType === 'turn_complete'
          ? { kind: 'clean' as const, canContinue: false }
          : initial.recovery;
      const context = vi
        .fn()
        .mockResolvedValueOnce(initial)
        .mockResolvedValue({ ...initial, recovery });
      const session = createMockSession({
        context,
        lastEventId: 10,
        async *events(opts) {
          yield {
            v: 1,
            id: 9,
            type: 'turn_complete',
            data: { promptId: 'old', stopReason: 'end_turn' },
          };
          await start.promise;
          yield {
            v: 1,
            id: 11,
            type: 'pending_prompt_started',
            data: { promptId: 'observed' },
          };
          await finish.promise;
          yield {
            v: 1,
            id: 12,
            type: terminalType,
            data: {
              promptId: 'observed',
              stopReason: 'end_turn',
              message: 'interrupted',
            },
          };
          yield* createIdleEvents()(opts);
        },
      });
      sdkMocks.sessions.push(session);
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        connection = useDaemonConnection();
        return null;
      }
      await renderWithProvider(<Harness />, { autoConnect: true });
      expect(connection?.context?.recovery).toEqual(initial.recovery);
      expect(context).toHaveBeenCalledOnce();
      await act(async () => {
        start.resolve();
        await flushPromises();
      });
      expect(connection?.context?.recovery?.canContinue).toBe(false);
      await act(async () => {
        finish.resolve();
        await flushPromises();
      });
      expect(context).toHaveBeenCalledTimes(2);
      expect(connection?.context?.recovery).toEqual(recovery);
      expect(session.submitPrompt).not.toHaveBeenCalled();
    },
  );

  // 【補足】巻き戻し（rewind）で中断されたターンが消えた後、復旧情報を再取得することを確認する。
  it('refreshes recovery after a rewind drops the interrupted turn', async () => {
    const rewind = createDeferred<void>();
    const initial = {
      v: 1 as const,
      sessionId: 'session-1',
      workspaceCwd: '/mock-workspace',
      state: {},
      recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
    };
    const clean = { kind: 'clean' as const, canContinue: false };
    const context = vi
      .fn()
      .mockResolvedValueOnce(initial)
      .mockResolvedValue({ ...initial, recovery: clean });
    const session = createMockSession({
      context,
      lastEventId: 10,
      async *events(opts) {
        await rewind.promise;
        yield {
          v: 1,
          id: 11,
          type: 'session_rewound',
          data: {
            sessionId: 'session-1',
            promptId: 'session-1########2',
            targetTurnIndex: 1,
          },
        };
        yield* createIdleEvents()(opts);
      },
    });
    sdkMocks.sessions.push(session);
    let connection: DaemonConnectionState | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    expect(connection?.context?.recovery).toEqual(initial.recovery);
    expect(context).toHaveBeenCalledOnce();
    await act(async () => {
      rewind.resolve();
      await flushPromises();
    });
    expect(context).toHaveBeenCalledTimes(2);
    expect(connection?.context?.recovery).toEqual(clean);
  });

  // 【補足】ストリーム終了や通信エラーの後、前の購読からの復旧情報の読み取り結果を無視することを確認する。
  it.each(['stream_end', 'transport_error'] as const)(
    'ignores recovery reads from a previous subscription after %s',
    async (ending) => {
      const finish = createDeferred<void>();
      const close = createDeferred<void>();
      const resubscribed = createDeferred<void>();
      const delayed =
        createDeferred<Awaited<ReturnType<MockSession['context']>>>();
      const sessionId = `recovery-${ending}`;
      const current = {
        v: 1 as const,
        sessionId,
        workspaceCwd: '/mock-workspace',
        state: {},
        recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
      };
      const stale = {
        ...current,
        recovery: { kind: 'clean' as const, canContinue: false },
      };
      const context = vi
        .fn()
        .mockResolvedValueOnce(current)
        .mockReturnValueOnce(delayed.promise)
        .mockResolvedValue(current);
      const events = vi.fn(async function* reconnectEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        if (events.mock.calls.length === 1) {
          await finish.promise;
          yield {
            v: 1 as const,
            id: 11,
            type: 'turn_complete' as const,
            data: { promptId: 'finished', stopReason: 'end_turn' },
          };
          await close.promise;
          if (ending === 'transport_error') throw new TypeError('fetch failed');
          return;
        }
        resubscribed.resolve();
        yield* createIdleEvents()(opts);
      });
      const session = createMockSession({ sessionId, context, events });
      sdkMocks.sessions.push(session);
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        connection = useDaemonConnection();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      await act(async () => {
        finish.resolve();
        await flushPromises();
      });
      expect(context).toHaveBeenCalledTimes(3);
      await act(async () => {
        close.resolve();
        await resubscribed.promise;
        await flushPromises();
      });
      expect(events).toHaveBeenCalledTimes(2);
      expect(context).toHaveBeenCalledTimes(4);
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();
      expect(connection?.context?.recovery).toEqual(current.recovery);
      await act(async () => {
        delayed.resolve(stale);
        await flushPromises();
      });
      expect(connection?.context?.recovery).toEqual(current.recovery);
    },
  );

  // 【補足】ステータス読み取り中に別のターンが始まった場合、古い復旧情報を復元しないことを確認する。
  it('does not restore stale recovery when another turn starts during the status read', async () => {
    const finish = createDeferred<void>();
    const startAgain = createDeferred<void>();
    const delayed =
      createDeferred<Awaited<ReturnType<MockSession['context']>>>();
    const initial = {
      v: 1 as const,
      sessionId: 'session-1',
      workspaceCwd: '/mock-workspace',
      state: {},
      recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
    };
    const context = vi
      .fn()
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(delayed.promise)
      .mockResolvedValue(initial);
    sdkMocks.sessions.push(
      createMockSession({
        context,
        async *events(opts) {
          await finish.promise;
          yield {
            v: 1,
            id: 11,
            type: 'turn_error',
            data: { promptId: 'old', message: 'interrupted' },
          };
          await startAgain.promise;
          yield {
            v: 1,
            id: 12,
            type: 'pending_prompt_started',
            data: { promptId: 'new' },
          };
          yield* createIdleEvents()(opts);
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    await act(async () => {
      finish.resolve();
      await flushPromises();
      startAgain.resolve();
      await flushPromises();
    });
    expect(context).toHaveBeenCalledTimes(3);
    await act(async () => {
      delayed.resolve(initial);
      await flushPromises();
    });
    expect(connection?.context?.recovery?.canContinue).toBe(false);
  });

  // 【補足】モデル更新より前に取得したセッションメタデータを適用しないことを確認する（古い値で戻さない）。
  it('does not apply session metadata captured before a model update', async () => {
    const staleContext =
      createDeferred<Awaited<ReturnType<MockSession['context']>>>();
    const session = createMockSession({
      sessionId: 'session-a',
      context: vi
        .fn()
        .mockReturnValueOnce(staleContext.promise)
        .mockResolvedValueOnce({
          v: 1,
          sessionId: 'session-a',
          workspaceCwd: '/mock-workspace',
          state: { models: { currentModelId: 'model-b' } },
        }),
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    await vi.waitFor(() => expect(session.context).toHaveBeenCalledOnce());

    await act(async () => {
      await requireActions(actions).setModel('model-b');
      await flushPromises();
    });
    expect(connection?.currentModel).toBe('model-b');

    await act(async () => {
      staleContext.resolve({
        v: 1,
        sessionId: 'session-a',
        workspaceCwd: '/mock-workspace',
        state: { models: { currentModelId: 'model-a' } },
      });
      await flushPromises();
    });

    expect(connection?.currentModel).toBe('model-b');
    expect(connection?.context?.state).toEqual({
      models: { currentModelId: 'model-b' },
    });
  });

  // 【補足】UI 側が読み込みを担当している場合は、Git 情報の事前取得をしないことを確認する。
  it.each([undefined, 'session-a'])(
    'skips Git prefetch when the UI owns loading (session: %s)',
    async (sessionId) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      if (sessionId) {
        sdkMocks.sessions.push(
          createMockSession({
            sessionId,
            events: async function* events(opts) {
              yield {
                v: 1,
                type: 'git_branch_changed',
                data: { branch: 'feature' },
              };
              yield* createIdleEvents()(opts);
            },
          }),
        );
      }
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        connection = useDaemonConnection();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        sessionId,
        prefetchGitBranch: false,
      });
      expect(connection?.status).toBe('connected');
      expect(sdkMocks.workspaceGit).not.toHaveBeenCalled();
      if (sessionId) expect(connection?.gitBranch).toBe('feature');
    },
  );

  // 【補足】sessionId が undefined のときはセッションを作成しないことを確認する。
  it('does not create a session when sessionId is undefined', async () => {
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });

    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
    expect(connection).toMatchObject({
      status: 'connected',
      workspaceCwd: '/mock-workspace',
    });
    expect(connection).not.toHaveProperty('sessionId');
  });

  // 【補足】クリア後も同じワークスペースのカスタムコマンドを保持することを確認する（prefetch の有無で実行）。
  it.each([true, false])(
    'retains same-workspace custom commands after clearing (prefetch: %s)',
    async (prefetchSkills) => {
      const session = createMockSession({
        sessionId: 'session-a',
        supportedCommands: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'session-a',
          availableCommands: [
            {
              name: 'custom-review',
              description: 'Custom command',
              input: null,
              _meta: { source: 'custom-command' },
            },
          ],
          availableSkills: [],
        })),
      });
      sdkMocks.sessions.push(session);
      sdkMocks.workspaceSkills.mockResolvedValue({
        v: 1,
        workspaceCwd: '/mock-workspace',
        initialized: true,
        skills: [],
      });
      let connection: DaemonConnectionState | undefined;
      let actions: DaemonSessionActions | undefined;
      function Harness() {
        connection = useDaemonConnection();
        actions = useDaemonActions();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        sessionId: 'session-a',
        prefetchSkills,
      });
      expect(connection?.commands?.map((c) => c.name)).toContain(
        'custom-review',
      );
      await act(async () => {
        await actions?.clearSession();
        await flushPromises();
      });
      expect(connection?.commands?.map((c) => c.name)).toEqual([
        'custom-review',
      ]);
      act(() => {
        root?.render(
          <DaemonSessionProvider
            baseUrl="http://127.0.0.1:4170"
            autoConnect={true}
            sessionId={undefined}
            prefetchSkills={prefetchSkills}
          >
            <Harness />
          </DaemonSessionProvider>,
        );
      });
      await act(async () => {
        await flushPromises();
        await flushPromises();
      });
      expect(connection?.sessionId).toBeUndefined();
      expect(connection?.status).toBe('connected');
      expect(connection?.commands?.map((c) => c.name)).toEqual([
        'custom-review',
      ]);
      await act(async () => {
        root?.render(
          <DaemonSessionProvider
            baseUrl="http://127.0.0.1:4170"
            autoConnect={true}
            sessionId={undefined}
            workspaceCwd="/other-workspace"
            prefetchSkills={prefetchSkills}
          >
            <Harness />
          </DaemonSessionProvider>,
        );
        await flushPromises();
        await flushPromises();
      });
      expect(connection?.commands?.map((c) => c.name) ?? []).not.toContain(
        'custom-review',
      );
    },
  );

  // 【補足】sessionId が undefined になったら、現在のセッションをクリアすることを確認する。
  it('clears the current session when sessionId becomes undefined', async () => {
    const session = createMockSession({ sessionId: 'session-a' });
    sdkMocks.sessions.push(session);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
    });
    expect(connection).toMatchObject({ sessionId: 'session-a' });

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          sessionId={undefined}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });

    expect(session.detach).toHaveBeenCalledOnce();
    expect(connection).not.toHaveProperty('sessionId');
  });

  // 【補足】空の controlled レンダーの後に作られた遅延セッションをクリアしないことを確認する。
  it('does not clear a deferred session created after an empty controlled render', async () => {
    sdkMocks.sessions.push(
      createMockSession({ sessionId: 'created-session' }),
      createMockSession({ sessionId: 'created-session' }),
    );
    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: undefined,
    });

    await act(async () => {
      await actions?.createSession();
      await flushPromises();
    });

    expect(connection).toMatchObject({ sessionId: 'created-session' });
    expect(sdkMocks.MockDaemonSessionClient.createOrAttach).toHaveBeenCalled();
  });

  // 【補足】controlled セッションのロード失敗は、ホストが値を変えるまで再試行しないことを確認する。
  it('does not retry a failed controlled session load until the host changes it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    sdkMocks.sessions.push(createMockSession({ sessionId: 'session-a' }));
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
      sessionId: 'session-a',
    });
    expect(connection).toMatchObject({ sessionId: 'session-a' });
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      new Error('not found'),
    );

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          autoReconnect={false}
          sessionId="missing-session"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          autoReconnect={false}
          sessionId="missing-session"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
  });

  // 【補足】イベント処理のオプションが変わっただけでは再接続しないことを確認する。
  it('does not reconnect when event processing options change', async () => {
    const session = createMockSession({ events: createIdleEvents() });
    sdkMocks.sessions.push(session);

    function Harness() {
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          sessionId="session-1"
          includeRawEvent={false}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });

    act(() => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect={true}
          sessionId="session-1"
          includeRawEvent={true}
          suppressOwnUserEcho={false}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });
    await act(async () => {
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    expect(
      sdkMocks.MockDaemonSessionClient.createOrAttach,
    ).not.toHaveBeenCalled();
  });

  // 【補足】SSE ストリーム終了後、再接続が無効ならセッションをクリアすることを確認する。
  it('clears the session when reconnect is disabled after SSE stream end', async () => {
    const session = createMockSession({ events: createClosedEvents() });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    const providerActions = requireActions(actions);

    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({ status: 'disconnected' });
    expect(blocks).toEqual([]);
    await act(async () => {
      await expect(providerActions.cancel()).rejects.toThrow(
        'Daemon session is not connected',
      );
    });
  });

  // 【補足】SSE ストリームで終端的な HTTP エラーが返ったら、古いセッションをクリアすることを確認する。
  it('clears stale sessions on terminal HTTP stream errors', async () => {
    sdkMocks.workspaceProviders.mockResolvedValue(
      workspaceProvidersWithReasoningPreview(),
    );
    const session = createMockSession({
      context: vi.fn(async () => sessionContextWithModels('session-1')),
      events: async function* terminalErrorEvents() {
        await Promise.resolve();
        yield* [];
        throw Object.assign(new Error('session gone'), { status: 410 });
      },
    });
    sdkMocks.sessions.push(session);
    let actions: DaemonUiSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    const providerActions = requireActions(actions);

    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'disconnected',
      error: 'session gone',
    });
    expect(connection?.missingSession).not.toBe(true);
    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.context).toBeUndefined();
    expect(connection?.reasoning).toBeUndefined();
    expect(connection?.models?.[0]?.reasoningPreview).toEqual({
      enabled: true,
      effort: 'xhigh',
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
    });
    await act(async () => {
      await expect(providerActions.cancel()).rejects.toThrow(
        'Daemon session is not connected',
      );
    });
  });

  // 【補足】アーカイブ済みセッション（409 session_archived）は再試行せず、そのエラーで停止することを確認する。
  it('parks an archived session on its 409 session_archived error instead of retrying', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: [],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    let eventsCalls = 0;
    const archived = new DaemonHttpError(
      409,
      {
        error: 'Session "archived-1" is archived. Unarchive it before loading.',
        code: 'session_archived',
        sessionId: 'archived-1',
      },
      'Session "archived-1" is archived. Unarchive it before loading.',
    );
    sdkMocks.sessions.push(
      createMockSession({
        events: async function* archivedEvents() {
          eventsCalls += 1;
          await Promise.resolve();
          yield* [];
          throw archived;
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(50);
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'disconnected',
      error: 'Session "archived-1" is archived. Unarchive it before loading.',
      errorStatus: 409,
    });
    // 409 is not a missing-session status: the pane must not render the
    // session-deleted empty state, it shows the archived error.
    // 日本語
    // 409 は「セッションが存在しない」ステータスではない: ペインはセッション削除済みの空状態を出さず、アーカイブ済みのエラーを表示する。
    expect(connection?.missingSession).not.toBe(true);
    expect(connection?.sessionId).toBeUndefined();
    // The structured signal a Split View pane reports from: `error` is a
    // display string, so the archived park must be readable without it.
    // 日本語
    // Split View のペインが報告に使う構造化シグナル: `error` は表示用の文字列なので、それに頼らずにアーカイブで停止した状態を読めなければならない。
    expect(connection?.sessionArchived).toBe(true);
    // Terminal: the reconnect loop stops instead of hammering the daemon
    // with 409s forever.
    // 日本語
    // 終端扱い: 再接続ループは、デーモンに 409 を永遠に送り続けるのではなく停止する。
    expect(eventsCalls).toBe(1);
  });

  // 【補足】413 transcript_too_large（transcript が大きすぎる）では再接続を止め、エラーを表示することを確認する。
  it('stops reconnecting and surfaces the error on 413 transcript_too_large', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: [],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    let eventsCalls = 0;
    const tooLarge = new DaemonHttpError(
      413,
      {
        error:
          'Transcript snapshot for session big-1 is too large to index (1073741825 bytes, max 1073741824 bytes)',
        code: 'transcript_too_large',
        sessionId: 'big-1',
        snapshotSize: 1073741825,
        maxBytes: 1073741824,
      },
      'Transcript snapshot for session big-1 is too large to index (1073741825 bytes, max 1073741824 bytes)',
    );
    sdkMocks.sessions.push(
      createMockSession({
        events: async function* tooLargeEvents() {
          eventsCalls += 1;
          await Promise.resolve();
          yield* [];
          throw tooLarge;
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(50);
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'disconnected',
      error:
        'Transcript snapshot for session big-1 is too large to index (1073741825 bytes, max 1073741824 bytes)',
      errorStatus: 413,
    });
    expect(connection?.missingSession).not.toBe(true);
    expect(connection?.sessionId).toBeUndefined();
    expect(eventsCalls).toBe(1);
  });

  // 【補足】メモリ逼迫による 413 は一時的なので、セッションを捨てずに再試行することを確認する。
  it('retries a memory-pressure 413 rather than dropping the session', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: [],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    let eventsCalls = 0;
    const memoryPressure = new DaemonHttpError(
      413,
      {
        error: 'Insufficient daemon heap to index the snapshot',
        code: 'transcript_too_large',
        sessionId: 'large-session',
        dimension: 'index',
        measuredBytes: 128 * 1024 * 1024,
        retryable: true,
      },
      'Insufficient daemon heap to index the snapshot',
    );
    sdkMocks.sessions.push(
      createMockSession({
        events: async function* memoryPressureEvents() {
          eventsCalls += 1;
          if (eventsCalls === 1) throw memoryPressure;
          yield* [];
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(50);
      await flushPromises();
    });

    expect(eventsCalls).toBeGreaterThan(1);
    expect(connection?.missingSession).not.toBe(true);
  });

  // 【補足】再試行可能な 413 が続く場合、無限ループせず再試行回数に上限を設けることを確認する。
  it('caps retries on persistent retryable 413 responses instead of looping forever', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: [],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    let eventsCalls = 0;
    const persistentPressure = new DaemonHttpError(
      413,
      {
        error: 'Insufficient daemon heap to index the snapshot',
        code: 'transcript_too_large',
        sessionId: 'dense-543m',
        dimension: 'index',
        measuredBytes: 326_447_504,
        maxBytes: 326_446_972,
        retryable: true,
      },
      'Insufficient daemon heap to index the snapshot',
    );
    sdkMocks.sessions.push(
      createMockSession({
        events: async function* persistentPressureEvents() {
          eventsCalls += 1;
          await Promise.resolve();
          yield* [];
          throw persistentPressure;
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(120);
      await flushPromises();
    });

    expect(eventsCalls).toBe(4);
    expect(connection).toMatchObject({
      status: 'disconnected',
      error: 'Insufficient daemon heap to index the snapshot',
      errorStatus: 413,
    });
    expect(connection?.missingSession).not.toBe(true);
  });

  // 【補足】ストリームイベントを受信したら、再試行可能な 413 の試行カウンターをリセットすることを確認する。
  it('resets the retryable 413 attempt counter after receiving a stream event', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: [],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    let eventsCalls = 0;
    const pressure = new DaemonHttpError(
      413,
      {
        error: 'Insufficient daemon heap to index the snapshot',
        code: 'transcript_too_large',
        sessionId: 'dense-reset-event',
        dimension: 'index',
        measuredBytes: 326_447_504,
        maxBytes: 326_446_972,
        retryable: true,
      },
      'Insufficient daemon heap to index the snapshot',
    );
    sdkMocks.sessions.push(
      createMockSession({
        events: async function* resetAfterEvent() {
          eventsCalls += 1;
          await Promise.resolve();
          if (eventsCalls === 3) {
            yield {
              id: 1,
              v: 1,
              type: 'session_update',
              data: {
                update: {
                  sessionUpdate: 'agent_thought_chunk',
                  content: { type: 'text', text: 'ok' },
                },
              },
            };
          }
          throw pressure;
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(160);
      await flushPromises();
    });

    expect(eventsCalls).toBe(6);
    expect(connection).toMatchObject({
      status: 'disconnected',
      errorStatus: 413,
    });
  });

  // 【補足】ストリームが正常にクローズしたら、再試行可能な 413 の試行カウンターをリセットすることを確認する。
  it('resets the retryable 413 attempt counter after a clean stream close', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: [],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    let eventsCalls = 0;
    const pressure = new DaemonHttpError(
      413,
      {
        error: 'Insufficient daemon heap to index the snapshot',
        code: 'transcript_too_large',
        sessionId: 'dense-reset-close',
        dimension: 'index',
        measuredBytes: 326_447_504,
        maxBytes: 326_446_972,
        retryable: true,
      },
      'Insufficient daemon heap to index the snapshot',
    );
    sdkMocks.sessions.push(
      createMockSession({
        events: async function* resetAfterCleanClose() {
          eventsCalls += 1;
          await Promise.resolve();
          if (eventsCalls === 3) {
            yield* [];
            return;
          }
          throw pressure;
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(160);
      await flushPromises();
    });

    expect(eventsCalls).toBe(7);
    expect(connection).toMatchObject({
      status: 'disconnected',
      errorStatus: 413,
    });
  });

  // 【補足】間に挟まる 413 以外の通信エラーでは、再試行可能な 413 のカウンターをリセットしないことを確認する。
  it('does not reset the retryable 413 counter on intervening non-413 transport errors', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: [],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    let eventsCalls = 0;
    const pressure = new DaemonHttpError(
      413,
      {
        error: 'Insufficient daemon heap to index the snapshot',
        code: 'transcript_too_large',
        sessionId: 'dense-alternating-502',
        dimension: 'index',
        measuredBytes: 326_447_504,
        maxBytes: 326_446_972,
        retryable: true,
      },
      'Insufficient daemon heap to index the snapshot',
    );
    const badGateway = new DaemonHttpError(
      502,
      { error: 'Bad Gateway' },
      'Bad Gateway',
    );
    sdkMocks.sessions.push(
      createMockSession({
        events: async function* alternatingErrors() {
          eventsCalls += 1;
          await Promise.resolve();
          yield* [];
          // Odd calls return retryable 413, even calls return 502. The 4th 413
          // (call 7) must still terminate instead of resetting on each 502.
          // 日本語
          // 奇数回目の呼び出しは再試行可能な 413、偶数回目は 502 を返す。4 回目の 413（7 回目の呼び出し）は、
          // 502 のたびにリセットされることなく、終了させなければならない。
          throw eventsCalls % 2 === 1 ? pressure : badGateway;
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await wait(160);
      await flushPromises();
    });

    expect(eventsCalls).toBe(7);
    expect(connection).toMatchObject({
      status: 'disconnected',
      errorStatus: 413,
    });
  });

  // 【補足】通常の 409 conflict は終端扱いにせず、再試行可能のままにすることを確認する。
  it('keeps a plain 409 conflict error retriable (not terminal)', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: [],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    const retryStarted = createDeferred<void>();
    let eventsCalls = 0;
    const conflict = new DaemonHttpError(
      409,
      {
        error: 'Session "conflict-1" is open in another Qwen process.',
        code: 'session_conflict',
        sessionId: 'conflict-1',
      },
      'Session "conflict-1" is open in another Qwen process.',
    );
    sdkMocks.sessions.push(
      createMockSession({
        events: async function* conflictEvents(
          opts: { signal?: AbortSignal } = {},
        ) {
          if (++eventsCalls > 1) {
            retryStarted.resolve();
            await untilAborted(opts.signal);
            return;
          }
          await Promise.resolve();
          yield* [];
          throw conflict;
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await retryStarted.promise;
      await flushPromises();
    });

    // A generic 409 can clear on its own, so the provider keeps retrying.
    // 一般的な 409 は自然に解消しうるので、プロバイダーは再試行を続ける。
    expect(eventsCalls).toBeGreaterThanOrEqual(2);
    expect(connection?.errorStatus).toBe(409);
    expect(connection?.sessionArchived).not.toBe(true);
  });

  // 【補足】認証失敗でストリームがクリアされた後、ワークスペースの reasoning プレビューを復元することを確認する。
  it('restores the workspace reasoning preview after an auth failure clears the stream', async () => {
    sdkMocks.workspaceProviders.mockResolvedValue(
      workspaceProvidersWithReasoningPreview(),
    );
    const session = createMockSession({
      context: vi.fn(async () => sessionContextWithModels('session-1')),
      events: async function* authErrorEvents() {
        await Promise.resolve();
        yield* [];
        throw Object.assign(new Error('Unauthorized'), { status: 401 });
      },
    });
    sdkMocks.sessions.push(session);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });

    await act(async () => {
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'error',
      error: 'Unauthorized',
      errorStatus: 401,
    });
    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.context).toBeUndefined();
    expect(connection?.reasoning).toBeUndefined();
    expect(connection?.models?.[0]?.reasoningPreview).toEqual({
      enabled: true,
      effort: 'xhigh',
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
    });
  });

  // 【補足】認証失敗（401/403）では、autoReconnect が true でも再接続ループを抜けることを確認する。
  it.each([401, 403])(
    'breaks out of the reconnect loop on %d auth failures even when autoReconnect is true (wenshao CRIT #1)',
    async (status) => {
      let loadAttempts = 0;
      sdkMocks.MockDaemonSessionClient.load.mockImplementation(async () => {
        loadAttempts += 1;
        throw Object.assign(new Error('Unauthorized'), { status });
      });

      let connection: DaemonConnectionState | undefined;
      function Harness() {
        connection = useDaemonConnection();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        autoReconnect: true, // ← critical: must NOT loop （重要: ループしてはならない）
        sessionId: 'session-auth',
        reconnectDelayMs: 1, // keep timing tight in case it does loop （万一ループしても時間が短く済むようタイミングを詰めておく）
        maxReconnectDelayMs: 1,
      });

      await act(async () => {
        await flushPromises();
      });
      // Give any potential reconnect timer a window to fire.
      // 再接続タイマーが発火しうる猶予を与える。
      await act(async () => {
        await wait(20);
        await flushPromises();
      });

      expect(connection).toMatchObject({
        status: 'error',
        error: 'Unauthorized',
      });
      // No sessionId on auth-failure terminal state.
      // 認証失敗による終端状態では sessionId はない。
      expect(connection?.sessionId).toBeUndefined();
      expect(loadAttempts).toBe(1);
      expect(
        sdkMocks.MockDaemonSessionClient.createOrAttach,
      ).not.toHaveBeenCalled();
    },
  );

  // 【補足】要求した sessionId が 404/410（存在しない/消滅）を返しても、代わりのセッションを作らないことを確認する。
  it.each([404, 410])(
    'does not create a replacement session when requested sessionId returns %d',
    async (status) => {
      sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
        Object.assign(new Error('session gone'), { status }),
      );

      let connection: DaemonConnectionState | undefined;
      function Harness() {
        connection = useDaemonConnection();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        autoReconnect: true,
        sessionId: 'missing-session',
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });

      await act(async () => {
        await wait(30);
        await flushPromises();
      });

      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();
      expect(
        sdkMocks.MockDaemonSessionClient.createOrAttach,
      ).not.toHaveBeenCalled();
      expect(connection).toMatchObject({
        status: 'disconnected',
        error: 'session gone',
        errorStatus: status,
        missingSession: true,
        capabilities: {
          workspaceCwd: '/mock-workspace',
          features: [],
        },
      });
      expect(connection?.sessionId).toBeUndefined();
    },
  );

  // 【補足】新しいセッションを開始するとき、セッション欠落状態をクリアすることを確認する。
  it('clears missing-session state when starting a new session', async () => {
    sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(
      Object.assign(new Error('session gone'), { status: 410 }),
    );
    sdkMocks.sessions.push(createMockSession({ sessionId: 'new-session' }));

    let actions: DaemonSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
      sessionId: 'missing-session',
    });

    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({
      status: 'disconnected',
      error: 'session gone',
      errorStatus: 410,
      missingSession: true,
    });

    await act(async () => {
      await actions?.newSession();
      await wait(5);
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'new-session',
    });
    expect(connection?.error).toBeUndefined();
    expect(connection?.errorStatus).toBeUndefined();
    expect(connection?.missingSession).not.toBe(true);
  });

  // 【補足】SSE ストリームで認証失敗（401/403）が起きても transcript は保持し、プロンプト状態はクリアすることを確認する。
  it.each([401, 403])(
    'preserves transcript and clears prompt state on %d auth failures from the SSE stream',
    async (status) => {
      const streamFailure = createDeferred<void>();
      const session = createMockSession({
        submitPrompt: vi.fn(
          (_req: unknown, signal?: AbortSignal) =>
            new Promise<NonBlockingPromptAccepted>((_resolve, reject) => {
              signal?.addEventListener(
                'abort',
                () => reject(createAbortError()),
                { once: true },
              );
            }),
        ),
        events: async function* authFailureEvents() {
          await streamFailure.promise;
          yield* [];
          throw Object.assign(new Error('Unauthorized'), { status });
        },
      });
      sdkMocks.sessions.push(session);
      let actions: DaemonUiSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];

      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        blocks = useDaemonTranscriptBlocks();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        autoReconnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      const providerActions = requireActions(actions);

      let promptResult: Promise<unknown> | undefined;
      await act(async () => {
        promptResult = providerActions.sendPrompt('keep transcript');
        await flushPromises();
      });
      expect(blocks).toMatchObject([{ kind: 'user', text: 'keep transcript' }]);

      streamFailure.resolve();
      await act(async () => {
        await wait(20);
        await flushPromises();
      });

      const runningPrompt = promptResult;
      if (!runningPrompt) throw new Error('prompt was not started');
      await expect(runningPrompt).resolves.toEqual({
        stopReason: 'cancelled',
      });
      expect(connection).toMatchObject({
        status: 'error',
        error: 'Unauthorized',
        errorStatus: status,
        missingSession: false,
        capabilities: {
          workspaceCwd: '/mock-workspace',
          features: [],
        },
      });
      expect(connection?.sessionId).toBeUndefined();
      expect(connection?.context).toBeUndefined();
      expect(connection?.reasoning).toBeUndefined();
      expect(blocks[0]).toMatchObject({
        kind: 'user',
        text: 'keep transcript',
      });
      expect(blocks).not.toContainEqual(
        expect.objectContaining({
          kind: 'error',
          text: 'Unauthorized',
        }) as DaemonTranscriptBlock,
      );
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
      await act(async () => {
        await expect(providerActions.sendPrompt('after auth')).rejects.toThrow(
          'Daemon session is not connected',
        );
      });
    },
  );

  // 【補足】認証失敗の後、standalone セッションのメタデータをクリアすることを確認する。
  it('clears standalone session metadata after an auth failure', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/primary',
      features: ['standalone_sessions_v1'],
    });
    const streamFailure = createDeferred<void>();
    const streamStarted = createDeferred<void>();
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'standalone-auth',
        workspaceCwd: '/private/standalone-auth',
        session: {
          sessionId: 'standalone-auth',
          workspaceCwd: '/private/standalone-auth',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/output/standalone-auth',
          workingDirectory: { state: 'ready' },
        },
        context: vi.fn(async () => sessionContextWithModels('standalone-auth')),
        supportedCommands: vi.fn(async () => ({
          v: 1 as const,
          sessionId: 'standalone-auth',
          availableCommands: [
            { name: '/context', description: 'Show context', input: null },
          ],
          availableSkills: ['review'],
        })),
        events: async function* authFailureEvents() {
          streamStarted.resolve();
          await streamFailure.promise;
          yield* [];
          throw new DaemonHttpError(401, {}, 'Unauthorized');
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: true,
      sessionId: 'standalone-auth',
      sessionContext: { kind: 'standalone' },
    });
    await act(async () => {
      await vi.waitFor(() => expect(connection?.status).toBe('connected'));
      await streamStarted.promise;
    });
    expect(connection?.commands?.length).toBeGreaterThan(0);
    expect(connection?.models).toHaveLength(1);

    streamFailure.resolve();
    await act(async () => {
      await wait(20);
      await flushPromises();
    });

    expect(connection).toMatchObject({
      status: 'error',
      sessionContext: { kind: 'standalone' },
      error: 'Unauthorized',
      errorStatus: 401,
    });
    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.commands).toBeUndefined();
    expect(connection?.skills).toBeUndefined();
    expect(connection?.models).toBeUndefined();
    expect(connection?.supportedCommands).toBeUndefined();
    expect(connection?.context).toBeUndefined();
    expect(connection?.standaloneSession).toBeUndefined();
  });

  // 【補足】応答が返らずハングしたアクション（cancel / setModel / respondToPermission など）がタイムアウトすることを確認する。
  it.each([
    [
      'cancel',
      (actions: DaemonUiSessionActions) => actions.cancel(),
      'Cancel failed: Cancel timed out after 30000ms',
    ],
    [
      'setModel',
      (actions: DaemonUiSessionActions) => actions.setModel('qwen-plus'),
      'Set model failed: Set model timed out after 30000ms',
    ],
    [
      'respondToPermission',
      (actions: DaemonUiSessionActions) =>
        actions.respondToPermission('perm-1', {
          outcome: { outcome: 'selected', optionId: 'allow' },
        }),
      'Permission response failed: Permission response timed out after 30000ms',
    ],
  ])('times out hung %s actions', async (_name, invoke, expectedError) => {
    vi.useFakeTimers();
    try {
      const session = createMockSession({
        cancel: vi.fn(() => new Promise<void>(() => {})),
        setModel: vi.fn(() => new Promise<{ modelId: string }>(() => {})),
        respondToSessionPermission: vi.fn(() => new Promise<boolean>(() => {})),
        events: createIdleEvents(),
      });
      sdkMocks.sessions.push(session);
      let actions: DaemonUiSessionActions | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      let notices: readonly DaemonSessionNotice[] = [];

      function Harness() {
        actions = useDaemonActions();
        blocks = useDaemonTranscriptBlocks();
        notices = useDaemonSessionNotices().notices;
        return null;
      }

      await renderWithProvider(<Harness />, { autoConnect: true });
      const providerActions = requireActions(actions);

      let actionResult: Promise<unknown> | undefined;
      let actionError: Promise<unknown> | undefined;
      await act(async () => {
        actionResult = invoke(providerActions);
        actionError = actionResult.catch((error: unknown) => error);
        await flushPromises();
      });
      await act(async () => {
        vi.advanceTimersByTime(30_000);
        await flushPromises();
      });

      const pendingAction = actionResult;
      if (!pendingAction) throw new Error('action was not started');
      const observedError = await actionError;
      expect(observedError).toBeInstanceOf(Error);
      expect((observedError as Error).message).toBe(
        expectedError.replace(/^.*?: /, ''),
      );
      expect(blocks.some((block) => block.kind === 'error')).toBe(false);
      expect(notices.at(-1)).toMatchObject({ message: expectedError });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】Generated UI（MCP App が生成する UI カード）の「保持された所有者（retained owner）」のライフサイクルのテスト群。
  // セッションの切り替え・復元失敗・認証失敗などで、保持していた UI インスタンス（入力途中の状態を持つ DOM）を
  // 正しく保持/解放し、別のスコープへ権限が漏れないことを検証する。
  describe('Generated UI retained owner lifecycle', () => {
    // 【補足】restore（復元）失敗時の挙動を中心にしたテスト群。GeneratedUiInstanceStore と Probe コンポーネントで、
    // 各スコープの所有者・レシート（receipt）・接続状態を観察する。
    describe('restore failures', () => {
      const providerProps = {
        baseUrl: 'http://127.0.0.1:4170',
        token: 'token-a',
        workspaceCwd: '/mock-workspace',
        sessionId: 'session-a',
        autoConnect: true,
        autoReconnect: false,
      };
      const display: McpAppDisplay = {
        type: 'mcp_app',
        requiredFeature: 'generated-ui',
        serverName: 'qwen-code-generated-ui',
        resourceUri: 'ui://qwen-code-generated-ui/view-v1.html',
        html: '<main>Retained parameters</main>',
        toolResult: { content: [{ type: 'text', text: 'Ready' }] },
        fallbackText: 'Retained parameters',
      };
      let retained: GeneratedUiInstanceStore;
      let parking: HTMLDivElement;
      let slotElement: HTMLDivElement;
      let probes: Record<
        string,
        {
          owner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
          actions: DaemonSessionActions;
          connection: DaemonConnectionState;
          receipt: ContextType<typeof McpAppGeneratedUiContext>;
        }
      >;

      beforeEach(() => {
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => new Response(null, { status: 204 })),
        );
        retained = new GeneratedUiInstanceStore();
        parking = document.createElement('div');
        parking.hidden = true;
        slotElement = document.createElement('div');
        document.body.append(parking, slotElement);
        retained.parking = parking;
        probes = {};
        const load = async (
          client: unknown,
          sessionId: string,
          request?: unknown,
        ) => {
          const session = createMockSession({
            sessionId,
            workspaceCwd: (request as { workspaceCwd?: string } | undefined)
              ?.workspaceCwd,
            session: { generatedUi: { version: 1, enabled: true } },
          });
          session.client = client as MockClient;
          return session;
        };
        sdkMocks.MockDaemonSessionClient.load.mockImplementation(load);
        sdkMocks.MockDaemonSessionClient.resume.mockImplementation(load);
      });

      afterEach(() => {
        retained.clear();
        parking.remove();
        slotElement.remove();
      });

      // 【補足】Probe は指定名で各種コンテキスト（所有者、アクション、接続、レシート）を probes に記録するテスト用コンポーネント。
      // 'main' の場合は所有者の無効化通知を retained ストアの invalidate に購読させる。
      function Probe({
        name,
        children,
      }: {
        name: string;
        children?: ReactNode;
      }) {
        const owner = useContext(McpAppGeneratedUiOwnerContext);
        probes[name] = {
          owner,
          actions: useDaemonActions(),
          connection: useDaemonConnection(),
          receipt: useContext(McpAppGeneratedUiContext),
        };
        const subscribe = owner?.subscribeInvalidation;
        useLayoutEffect(
          () =>
            name === 'main' ? subscribe?.(retained.invalidate) : undefined,
          [name, subscribe],
        );
        return children ?? null;
      }

      // 【補足】retainedSlot は保持ストアへ登録する UI スロット情報を作る。park は一度 attach してから release し、
      // インスタンスを非表示の parking 要素へ退避（park）させる。dirtyInput は「入力途中の状態」を模した目印。
      function retainedSlot(name: string): InstanceSlot {
        const source = requireActions(probes[name]?.owner?.source);
        return {
          key: instanceKey(source, 'call-a', display),
          resourceKey: resourceKey(display, source.eventEpoch),
          display,
          source,
          receipt: requireActions(probes[name].receipt),
          baseUrl: providerProps.baseUrl,
          token: {},
          element: slotElement,
          visible: true,
          reset: vi.fn(),
        };
      }

      function park(name: string) {
        const slot = retainedSlot(name);
        const entry = requireActions(retained.attach(slot));
        entry.container.dataset.dirtyInput = '9';
        retained.release(slot.key, slot.token);
        expect(entry.container.parentElement).toBe(parking);
        return entry;
      }

      // 【補足】switchSession はアクション経由でセッションを load / resume し、失敗時はエラーを戻り値として返す（例外で落とさない）。
      async function switchSession(
        name: string,
        sessionId: string,
        mode: 'load' | 'resume' = 'load',
        options?: Parameters<DaemonSessionActions['loadSession']>[1],
      ) {
        let pending!: Promise<unknown>;
        act(() => {
          const actions = requireActions(probes[name]).actions;
          pending = (
            mode === 'resume'
              ? actions.resumeSession(sessionId, options)
              : actions.loadSession(sessionId, options)
          ).catch((error: unknown) => error);
        });
        let result: unknown;
        await act(async () => {
          result = await pending;
          await flushPromises();
        });
        return result;
      }

      // 【補足】useSdkContextReader は本物の SDK の DaemonSessionClient を使って context() を読む偽セッションを 1 回分仕込む。
      // Generated UI の有効/無効レシートの扱いを本物に近い形で検証するため。
      async function useSdkContextReader(
        sessionContext: MockSession['context'],
        enabled = true,
      ) {
        const sdk = await vi.importActual<
          typeof import('@qwen-code/sdk/daemon')
        >('@qwen-code/sdk/daemon');
        sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
          async (client, sessionId) => {
            Object.assign(client as MockClient, { sessionContext });
            const reader = new sdk.DaemonSessionClient({
              client: client as InstanceType<typeof sdk.DaemonClient>,
              session: {
                sessionId,
                workspaceCwd: providerProps.workspaceCwd,
                clientId: 'client-1',
                generatedUi: { version: 1, enabled },
              },
            });
            const session = createMockSession({
              sessionId,
              workspaceCwd: providerProps.workspaceCwd,
              session: reader.session as unknown as Record<string, unknown>,
              context: vi.fn(() => reader.context()),
              subscribeGeneratedUiRevocation:
                reader.subscribeGeneratedUiRevocation?.bind(reader),
            });
            session.client = client as MockClient;
            return session;
          },
        );
      }

      // 【補足】空のセッションへのナビゲーション（アクション / controlled 両方）をまたいで、保持していたカードを維持することを確認する。
      it.each(['action', 'controlled'] as const)(
        'retains a card across %s empty-session navigation',
        async (mode) => {
          await renderWithProvider(<Probe name="main" />, providerProps);
          const slot = retainedSlot('main');
          const entry = requireActions(retained.attach(slot));
          entry.container.dataset.dirtyInput = '9';
          const signal = entry.runtime.getSignal();
          if (mode === 'action') {
            const detached = createDeferred<void>();
            const session =
              await sdkMocks.MockDaemonSessionClient.load.mock.results[0].value;
            session.detach = vi.fn(() => detached.promise);
            let clearing!: Promise<void>;
            act(() => {
              clearing = probes.main.actions.clearSession();
            });
            expect(signal.aborted).toBe(true);
            expect(entry.container.parentElement).toBe(parking);
            detached.resolve();
            await act(async () => {
              await clearing;
              await flushPromises();
            });
          } else {
            await act(async () => {
              root!.render(
                <DaemonSessionProvider {...providerProps} sessionId={undefined}>
                  <Probe name="main" />
                </DaemonSessionProvider>,
              );
              await flushPromises();
            });
          }
          expect(signal.aborted).toBe(true);
          expect(probes.main.owner?.source).toBeUndefined();
          expect(retained.getEntries()).toEqual([entry]);
          expect(
            await entry.messages.requestMessage({
              serverName: display.serverName,
              resourceUri: display.resourceUri,
              text: 'Hidden request',
              signal: new AbortController().signal,
            }),
          ).toEqual({ isError: true });
          if (mode === 'controlled') {
            await act(async () => {
              root!.render(
                <DaemonSessionProvider {...providerProps}>
                  <Probe name="main" />
                </DaemonSessionProvider>,
              );
              await flushPromises();
            });
          } else {
            expect(await switchSession('main', 'session-a')).toBeUndefined();
          }
          expect(retained.attach(retainedSlot('main'))).toBe(entry);
          expect(entry.container.dataset.dirtyInput).toBe('9');
          expect(entry.runtime.getSignal().aborted).toBe(false);
        },
      );

      // 【補足】ロードのレシートで Generated UI が無効だった場合、退避中のカードを解放し、再有効化後は開き直しが必要になることを確認する。
      it('releases a parked card on a disabled load receipt and requires reopening after re-enable', async () => {
        await renderWithProvider(<Probe name="main" />, providerProps);
        const entry = park('main');
        await switchSession('main', 'session-b');
        sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
          async (client) => {
            const session = createMockSession({
              sessionId: 'session-a',
              session: { generatedUi: { version: 1, enabled: false } },
            });
            session.client = client as MockClient;
            return session;
          },
        );
        await switchSession('main', 'session-a');
        expect(retained.getEntries()).toEqual([]);
        expect(entry.container.isConnected).toBe(false);
        expect(retained.getRecord(entry.key)?.reason).toBe('policy');
        await switchSession('main', 'session-b');
        await switchSession('main', 'session-a');
        const returned = retainedSlot('main');
        expect(retained.attach(returned)).toBeUndefined();
        expect(retained.attach(returned, true)?.runtime.reopened).toBe(true);
      });

      // 【補足】クリアが永続化された reasoning の完了待ちをしている間に、権限を再付与できないことを確認する。
      it('cannot regrant authority while clearing waits for persisted reasoning', async () => {
        await renderWithProvider(<Probe name="main" />, providerProps);
        const session: MockSession =
          await sdkMocks.MockDaemonSessionClient.load.mock.results[0].value;
        const persisted = createDeferred<{
          configOptions: ReturnType<typeof reasoningConfigOptions>;
          persisted: boolean;
        }>();
        session.setConfigOption = vi.fn(() => persisted.promise);
        const slot = retainedSlot('main');
        const entry = requireActions(retained.attach(slot));
        const signal = entry.runtime.getSignal();
        const captured = slot.source.captureOwner();
        let reasoning!: Promise<void>;
        let clearing!: Promise<void>;
        act(() => {
          reasoning = probes.main.actions.setReasoningEffort('medium', {
            persist: true,
          });
          clearing = probes.main.actions.clearSession();
        });
        expect(signal.aborted).toBe(true);
        expect(entry.container.parentElement).toBe(parking);
        expect(captured.isCurrent()).toBe(false);
        expect(slot.source.captureOwner().isCurrent()).toBe(false);
        await act(async () => {
          persisted.resolve({
            configOptions: reasoningConfigOptions('medium'),
            persisted: true,
          });
          await reasoning;
          await clearing;
          await flushPromises();
        });
        expect(retained.getEntries()).toEqual([entry]);
        await switchSession('main', 'session-a');
        expect(retained.attach(retainedSlot('main'))).toBe(entry);
      });

      // 【補足】無効の SDK レシートの後に有効のレシートが来る順序を、別々のコミット / 1 回のコミットの両方で正しく観測することを確認する。
      it.each(['separate commits', 'one commit'])(
        'observes disabled SDK receipts followed by enabled receipts in %s',
        async (commits) => {
          let enabled: boolean | undefined = true;
          const sessionContext = vi.fn(async () => ({
            v: 1 as const,
            sessionId: 'session-a',
            workspaceCwd: providerProps.workspaceCwd,
            state: {
              _meta:
                enabled === undefined
                  ? {}
                  : { generatedUi: { version: 1, enabled } },
            },
          }));
          await useSdkContextReader(sessionContext);
          await renderWithProvider(<Probe name="main" />, providerProps);
          const entry = park('main');
          const scopeId = probes.main.owner!.scopeId;
          const session: MockSession =
            await sdkMocks.MockDaemonSessionClient.load.mock.results[0].value;
          enabled = undefined;
          await act(async () => {
            await probes.main.actions.getContext();
          });
          expect(retained.getEntries()).toEqual([entry]);
          sessionContext.mockRejectedValueOnce(
            new DaemonHttpError(503, undefined, 'Context unavailable'),
          );
          await act(async () => {
            await expect(probes.main.actions.getContext()).rejects.toThrow(
              'Context unavailable',
            );
          });
          expect(retained.getEntries()).toEqual([entry]);
          enabled = false;
          await act(async () => {
            await probes.main.actions.getContext();
            expect(session.session!['generatedUi']).toMatchObject({
              enabled: false,
            });
            if (commits === 'one commit') {
              expect(retained.getEntries()).toEqual([]);
              enabled = true;
              await probes.main.actions.getContext();
            }
          });
          expect(sessionContext).toHaveBeenCalled();
          expect(session.session!['generatedUi']).toMatchObject({
            enabled: commits === 'one commit',
          });
          expect(retained.getEntries()).toEqual([]);
          expect(entry.container.isConnected).toBe(false);
          expect(retained.getRecord(entry.key)?.reason).toBe('policy');
          if (commits === 'separate commits') {
            enabled = true;
            await act(async () => {
              await probes.main.actions.getContext();
            });
          }
          expect(probes.main.owner!.scopeId).toBe(scopeId);
          const returned = retainedSlot('main');
          expect(retained.attach(returned)).toBeUndefined();
          const reopened = retained.attach(returned, true);
          expect(reopened?.runtime.reopened).toBe(true);
          expect(reopened).not.toBe(entry);
        },
      );

      // 【補足】有効なメタデータ読み取りより前に、無効の SDK ロードレシートを観測することを確認する。
      it('observes a disabled SDK load receipt before an enabled metadata read', async () => {
        await renderWithProvider(<Probe name="main" />, providerProps);
        const entry = park('main');
        const scopeId = probes.main.owner!.scopeId;
        await switchSession('main', 'session-b');
        await useSdkContextReader(
          async () => ({
            v: 1,
            sessionId: 'session-a',
            workspaceCwd: providerProps.workspaceCwd,
            state: { _meta: { generatedUi: { version: 1, enabled: true } } },
          }),
          false,
        );
        await switchSession('main', 'session-a');
        expect(probes.main.receipt?.status.enabled).toBe(true);
        expect(probes.main.owner!.scopeId).toBe(scopeId);
        expect(retained.getEntries()).toEqual([]);
        expect(entry.container.isConnected).toBe(false);
        expect(retained.getRecord(entry.key)?.reason).toBe('policy');
        const returned = retainedSlot('main');
        expect(retained.attach(returned)).toBeUndefined();
        expect(retained.attach(returned, true)?.runtime.reopened).toBe(true);
      });

      // 【補足】アクションによる作成が attach 前にコミットされても、正規化されたスコープ（/tmp と /private/tmp のようなエイリアス）で所有者を保つことを確認する。
      it.each(['/tmp', '/private/tmp'])(
        'keeps a canonical owner after action creation commits before attachment from %s',
        async (requested) => {
          const session = createMockSession({
            sessionId: 'created-session',
            workspaceCwd: '/private/tmp',
            session: { generatedUi: { version: 1, enabled: true } },
          });
          sdkMocks.MockDaemonSessionClient.createOrAttach.mockImplementationOnce(
            async (client) => {
              session.client = client as MockClient;
              return session;
            },
          );
          await renderWithProvider(<Probe name="main" />, {
            ...providerProps,
            sessionId: undefined,
            workspaceCwd: requested,
          });
          await act(async () => {
            await probes.main.actions.createSession({
              workspaceCwd: requested,
            });
            await flushPromises();
          });
          expect(probes.main.connection).toMatchObject({
            status: 'connected',
            sessionId: session.sessionId,
            workspaceCwd: '/private/tmp',
          });

          let attaching!: Promise<void>;
          act(() => {
            attaching = probes.main.actions.attachSession();
          });
          await act(async () => {
            await attaching;
            await flushPromises();
          });
          expect(probes.main.owner?.source).toBeDefined();
          expect(probes.main.owner?.workspaceCwd).toBe('/private/tmp');
          const entry = park('main');
          const scopeId = probes.main.owner!.scopeId;
          await act(async () => {
            await probes.main.actions.submitPrompt('first prompt');
            await flushPromises();
          });
          expect(session.submitPrompt).toHaveBeenCalledTimes(1);
          expect(probes.main.owner?.scopeId).toBe(scopeId);
          expect(probes.main.owner?.source?.captureOwner().isCurrent()).toBe(
            true,
          );
          expect(retained.attach(retainedSlot('main'))).toBe(entry);
          expect(entry.container.dataset.dirtyInput).toBe('9');
          expect(entry.runtime.reopened).toBe(false);
          expect(
            sdkMocks.MockDaemonSessionClient.createOrAttach,
          ).toHaveBeenCalledTimes(1);
          expect(sdkMocks.MockDaemonSessionClient.load).not.toHaveBeenCalled();
        },
      );

      // 【補足】エイリアスのパスを要求した場合でも、再接続や切り離しをまたいで正規スコープを保つことを確認する。
      it.each(['/tmp', '/private/tmp'])(
        'keeps canonical scope through reconnect and detachment when requesting %s',
        async (requested) => {
          const disconnected = createDeferred<void>();
          let subscriptions = 0;
          sdkMocks.MockDaemonSessionClient.load.mockImplementation(
            async (client) => {
              const session = createMockSession({
                sessionId: 'session-a',
                workspaceCwd: '/private/tmp',
                session: { generatedUi: { version: 1, enabled: true } },
                async *events(opts) {
                  subscriptions++;
                  if (subscriptions === 1) {
                    await disconnected.promise;
                    throw new Error('Transient SSE disconnect');
                  }
                  yield* createIdleEvents()(opts);
                },
              });
              session.client = client as MockClient;
              return session;
            },
          );
          await renderWithProvider(<Probe name="main" />, {
            ...providerProps,
            workspaceCwd: requested,
            autoReconnect: true,
            reconnectDelayMs: 10,
            maxReconnectDelayMs: 10,
          });
          const entry = park('main');
          const scope = probes.main.owner!.scopeId;
          await act(async () => {
            disconnected.resolve();
            await flushPromises();
          });
          expect(probes.main.owner!.scopeId).toBe(scope);
          await act(async () => {
            await wait(30);
            await flushPromises();
          });
          expect(subscriptions).toBe(2);
          expect(probes.main.connection.status).toBe('connected');
          expect(probes.main.owner!.scopeId).toBe(scope);
          expect(retained.attach(retainedSlot('main'))).toBe(entry);
          await act(async () => {
            await probes.main.actions.clearSession();
            await flushPromises();
          });
          expect(probes.main.owner!.scopeId).toBe(scope);
          expect(await switchSession('main', 'session-a')).toBeUndefined();
          expect(retained.attach(retainedSlot('main'))).toBe(entry);
          expect(entry.container.dataset.dirtyInput).toBe('9');
        },
      );

      // 【補足】2 つ目のエイリアスが確定した後は、正規スコープを対象にすることを確認する。
      it('targets the canonical scope after a second requested alias is confirmed', async () => {
        sdkMocks.MockDaemonSessionClient.load.mockImplementation(
          async (client, sessionId) => {
            const session = createMockSession({
              sessionId,
              workspaceCwd: '/private/tmp',
              session: { generatedUi: { version: 1, enabled: true } },
            });
            session.client = client as MockClient;
            return session;
          },
        );
        await renderWithProvider(<Probe name="main" />, {
          ...providerProps,
          workspaceCwd: '/tmp',
        });
        const first = park('main');
        await switchSession('main', 'session-b', 'load', {
          workspaceCwd: '/tmp/.',
        });
        const second = park('main');
        expect(second.scopeId).toBe(first.scopeId);
        const error = new DaemonHttpError(401, undefined, 'Unauthorized');
        sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(error);
        expect(
          await switchSession('main', 'session-a', 'load', {
            workspaceCwd: '/tmp/.',
          }),
        ).toBe(error);
        expect(retained.getEntries()).toEqual([]);
        for (const entry of [first, second]) {
          expect(entry.container.isConnected).toBe(false);
          expect(retained.getRecord(entry.key)?.reason).toBe('auth-failed');
        }
      });

      // 【補足】controlled props が確定したエイリアスに追いついても、正規スコープを保持することを確認する。
      it('preserves a canonical scope when controlled props catch up to a confirmed alias', async () => {
        sdkMocks.MockDaemonSessionClient.load.mockImplementation(
          async (client, sessionId) => {
            const session = createMockSession({
              sessionId,
              workspaceCwd: '/private/tmp',
              session: { generatedUi: { version: 1, enabled: true } },
            });
            session.client = client as MockClient;
            return session;
          },
        );
        await renderWithProvider(<Probe name="main" />, {
          ...providerProps,
          workspaceCwd: '/tmp',
        });
        await switchSession('main', 'session-b', 'load', {
          workspaceCwd: '/tmp/.',
        });
        const entry = park('main');
        await act(async () => {
          root!.render(
            <DaemonSessionProvider
              {...providerProps}
              workspaceCwd="/tmp/."
              sessionId="session-b"
            >
              <Probe name="main" />
            </DaemonSessionProvider>,
          );
          await flushPromises();
        });
        expect(probes.main.owner!.scopeId).toBe(entry.scopeId);
        expect(retained.attach(retainedSlot('main'))).toBe(entry);
        expect(entry.container.dataset.dirtyInput).toBe('9');
      });

      // 【補足】未確定の境界の変化で再利用される前に、正規スコープを退役させることを確認する。
      it.each([
        { boundary: 'workspace', props: { workspaceCwd: '/workspace-b' } },
        { boundary: 'host', props: { baseUrl: 'http://127.0.0.1:4171' } },
        { boundary: 'credentials', props: { token: 'token-b' } },
      ])(
        'retires a canonical scope before an unconfirmed $boundary change can reuse it',
        async ({ props }) => {
          sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
            async (client) => {
              const session = createMockSession({
                sessionId: 'session-a',
                workspaceCwd: '/private/tmp',
                session: { generatedUi: { version: 1, enabled: true } },
              });
              session.client = client as MockClient;
              return session;
            },
          );
          await renderWithProvider(<Probe name="main" />, {
            ...providerProps,
            workspaceCwd: '/tmp',
          });
          const entry = park('main');
          const pending = createDeferred<MockSession>();
          sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
            () => pending.promise,
          );
          await act(async () => {
            root!.render(
              <DaemonSessionProvider
                {...providerProps}
                workspaceCwd="/tmp"
                {...props}
                sessionId="session-b"
              >
                <Probe name="main" />
              </DaemonSessionProvider>,
            );
            await flushPromises();
          });
          expect(probes.main.owner!.scopeId).not.toBe(entry.scopeId);
          expect(entry.container.isConnected).toBe(false);
          await act(async () => {
            pending.reject(new DaemonHttpError(401, undefined, 'Unauthorized'));
            await flushPromises();
          });
          expect(probes.main.connection.errorStatus).toBe(401);
          expect(retained.getRecord(entry.key)).toBeUndefined();
        },
      );

      // 【補足】各経路が各ステータスを返した後、attach されたワークスペースのインスタンスを解放することを確認する。
      it.each([
        { path: 'stream', status: 401 },
        { path: 'stream', status: 403 },
        { path: 'stream', status: 404 },
        { path: 'heartbeat', status: 401 },
        { path: 'heartbeat', status: 403 },
        { path: 'heartbeat', status: 404 },
      ] as const)(
        'releases attached workspace instances after $path returns $status',
        async ({ path, status }) => {
          const failure = createDeferred<void>();
          const heartbeat = vi.fn(async () => {
            await failure.promise;
            throw new DaemonHttpError(status, undefined, 'Access failed');
          });
          sdkMocks.capabilities.mockResolvedValue({
            workspaceCwd: '/mock-workspace',
            features: ['client_heartbeat'],
          });
          const children = (
            <Probe name="main">
              <DaemonSessionProvider {...providerProps} workspaceCwd="/foreign">
                <Probe name="foreign" />
              </DaemonSessionProvider>
            </Probe>
          );
          await renderWithProvider(children, providerProps);
          const sibling = park('main');
          const foreign = park('foreign');
          sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
            async (client) => {
              const session = createMockSession({
                sessionId: 'session-b',
                session: { generatedUi: { version: 1, enabled: true } },
                heartbeat: path === 'heartbeat' ? heartbeat : undefined,
                async *events(opts) {
                  if (path === 'stream') {
                    await failure.promise;
                    throw new DaemonHttpError(
                      status,
                      undefined,
                      'Access failed',
                    );
                  }
                  yield* createIdleEvents()(opts);
                },
              });
              session.client = client as MockClient;
              return session;
            },
          );
          await switchSession('main', 'session-b');
          const target = park('main');
          const slot = retainedSlot('main');
          if (path === 'heartbeat') {
            await act(async () => {
              root!.render(
                <DaemonSessionProvider
                  {...providerProps}
                  sessionId="session-b"
                  heartbeatIntervalMs={1}
                  heartbeatFailureThreshold={1}
                >
                  {children}
                </DaemonSessionProvider>,
              );
              await flushPromises();
            });
            await act(async () => {
              await vi.waitFor(() => expect(heartbeat).toHaveBeenCalled());
            });
          }
          await act(async () => {
            failure.resolve();
            await flushPromises();
            await wait(5);
          });
          const auth = status !== 404;
          expect(target.container.isConnected).toBe(false);
          expect(retained.getRecord(target.key)?.reason).toBe(
            auth ? 'auth-failed' : 'deleted',
          );
          expect(retained.getEntries().includes(sibling)).toBe(!auth);
          expect(sibling.container.isConnected).toBe(!auth);
          if (auth)
            expect(retained.getRecord(sibling.key)?.reason).toBe('auth-failed');
          expect(retained.getEntries()).toContain(foreign);
          expect(foreign.container.isConnected).toBe(true);
          expect(await switchSession('main', 'session-b')).toBeUndefined();
          const returned = retainedSlot('main');
          expect(returned.key).toBe(slot.key);
          expect(retained.attach(returned)).toBeUndefined();
          expect(retained.attach(returned, true)?.runtime.reopened).toBe(true);
        },
      );

      // 【補足】各モードが各ステータスを返した後、正しい（対象の）保持インスタンスだけを解放することを確認する。
      it.each([
        { mode: 'load', status: 404 },
        { mode: 'load', status: 410 },
        { mode: 'load', status: 401 },
        { mode: 'load', status: 403 },
        { mode: 'load', status: 503 },
        { mode: 'resume', status: 404 },
        { mode: 'resume', status: 401 },
      ] as const)(
        'releases the correct retained instances after $mode returns $status',
        async ({ mode, status }) => {
          await renderWithProvider(
            <Probe name="main">
              <DaemonSessionProvider {...providerProps} workspaceCwd="/foreign">
                <Probe name="foreign" />
              </DaemonSessionProvider>
            </Probe>,
            providerProps,
          );
          const target = park('main');
          const foreign = park('foreign');
          expect(target.sessionId).toBe(foreign.sessionId);
          expect(target.scopeId).not.toBe(foreign.scopeId);
          expect(await switchSession('main', 'session-c')).toBeUndefined();
          const sibling = park('main');
          expect(sibling.scopeId).toBe(target.scopeId);
          expect(await switchSession('main', 'session-b')).toBeUndefined();
          expect(retained.getEntries()).toHaveLength(3);

          const error = new DaemonHttpError(
            status,
            undefined,
            'Restore failed',
          );
          sdkMocks.MockDaemonSessionClient[mode].mockRejectedValueOnce(error);
          expect(await switchSession('main', 'session-a', mode)).toBe(error);
          expect(probes.main?.connection.errorStatus).toBe(status);
          expect(probes.main?.owner?.scopeId).toBe(target.scopeId);
          const authFailure = status === 401 || status === 403;
          const temporaryFailure = status === 503;
          expect(retained.getEntries().includes(target)).toBe(temporaryFailure);
          expect(target.container.isConnected).toBe(temporaryFailure);
          expect(retained.getEntries().includes(sibling)).toBe(!authFailure);
          expect(sibling.container.isConnected).toBe(!authFailure);
          expect(retained.getEntries()).toContain(foreign);
          expect(foreign.container.isConnected).toBe(true);
          expect(foreign.container.dataset.dirtyInput).toBe('9');
          if (!temporaryFailure) {
            expect(retained.getRecord(target.key)?.reason).toBe(
              authFailure ? 'auth-failed' : 'deleted',
            );
            expect(await switchSession('main', 'session-a')).toBeUndefined();
            const returned = retainedSlot('main');
            expect(returned.key).toBe(target.key);
            expect(retained.attach(returned)).toBeUndefined();
            expect(retained.attach(returned, true)?.runtime.reopened).toBe(
              true,
            );
          }
        },
      );

      // 【補足】restore 失敗時に、保持された祖先（外側スコープ）のインスタンスを隔離することを確認する。
      it.each([
        {
          boundary: 'matching ancestor',
          baseUrl: providerProps.baseUrl,
          token: 'token-a',
          workspaceCwd: '/ancestor',
          releases: true,
        },
        {
          boundary: 'different workspace',
          baseUrl: providerProps.baseUrl,
          token: 'token-a',
          workspaceCwd: '/other',
          releases: false,
        },
        {
          boundary: 'different daemon',
          baseUrl: 'http://127.0.0.1:4171',
          token: 'token-a',
          workspaceCwd: '/ancestor',
          releases: false,
        },
        {
          boundary: 'different credentials',
          baseUrl: providerProps.baseUrl,
          token: 'token-b',
          workspaceCwd: '/ancestor',
          releases: false,
        },
      ])(
        'isolates retained ancestor instances on failed restore: $boundary',
        async ({ baseUrl, token, workspaceCwd, releases }) => {
          await renderWithProvider(
            <Probe name="main">
              <DaemonSessionProvider
                {...providerProps}
                baseUrl={baseUrl}
                token={token}
                workspaceCwd="/child"
                sessionId="child-a"
              >
                <Probe name="child" />
              </DaemonSessionProvider>
            </Probe>,
            { ...providerProps, workspaceCwd: '/ancestor' },
          );
          const ancestor = park('main');
          const child = park('child');
          expect(child.scopeId).not.toBe(ancestor.scopeId);
          const error = new DaemonHttpError(401, undefined, 'Unauthorized');
          sdkMocks.MockDaemonSessionClient.load.mockRejectedValueOnce(error);
          expect(
            await switchSession('child', 'session-a', 'load', { workspaceCwd }),
          ).toBe(error);
          expect(probes.child?.connection.errorStatus).toBe(401);
          expect(retained.getEntries().includes(ancestor)).toBe(!releases);
          expect(ancestor.container.isConnected).toBe(!releases);
          expect(retained.getEntries()).toContain(child);
          expect(child.container.isConnected).toBe(true);
        },
      );

      // 【補足】restore が認証で失敗しても、ワークスペースのインスタンスを保持することを確認する（standalone / live）。
      it.each(['standalone', 'live'] as const)(
        'keeps workspace instances when a %s restore fails authentication',
        async (kind) => {
          sdkMocks.capabilities.mockResolvedValue({
            workspaceCwd: '/primary',
            features: ['standalone_sessions_v1', 'multi_workspace_sessions'],
            workspaces: [
              {
                id: 'primary',
                cwd: '/primary',
                primary: true,
                trusted: true,
              },
              {
                id: 'live',
                cwd: '/mock-workspace',
                kind: 'live',
                primary: false,
                trusted: true,
              },
            ],
          });
          sdkMocks.MockDaemonSessionClient.loadStandalone.mockImplementation(
            async (client, sessionId) => {
              const session = createMockSession({
                sessionId,
                session: {
                  generatedUi: { version: 1, enabled: true },
                  sourceType: 'standalone',
                  context: { kind: 'standalone' },
                  projectlessOutputDirectory: '/output/non-workspace',
                  workingDirectory: { state: 'ready' },
                },
              });
              session.client = client as MockClient;
              return session;
            },
          );
          await renderWithProvider(
            <Probe name="main">
              <DaemonSessionProvider
                baseUrl={providerProps.baseUrl}
                token={providerProps.token}
                sessionId="non-workspace"
                sessionContext={{ kind }}
                autoConnect
                autoReconnect={false}
              >
                <Probe name="child" />
              </DaemonSessionProvider>
            </Probe>,
            providerProps,
          );
          const workspace = park('main');
          expect(probes.child?.connection).toMatchObject({
            status: 'connected',
            sessionContext: { kind },
            workspaceCwd: undefined,
          });
          expect(probes.child?.owner?.source).toBeUndefined();
          const error = new DaemonHttpError(401, undefined, 'Unauthorized');
          (kind === 'standalone'
            ? sdkMocks.MockDaemonSessionClient.loadStandalone
            : sdkMocks.MockDaemonSessionClient.load
          ).mockRejectedValueOnce(error);
          expect(
            await switchSession('child', 'non-workspace-next', 'load', {
              sessionContext: { kind },
            }),
          ).toBe(error);
          expect(probes.child?.connection.errorStatus).toBe(401);
          expect(retained.getEntries()).toContain(workspace);
          expect(workspace.container.isConnected).toBe(true);
        },
      );

      // 【補足】別の restore が effect を所有した後に遅れて届いた認証失敗を無視することを確認する。
      it('ignores a late auth failure after another restore owns the effect', async () => {
        await renderWithProvider(<Probe name="main" />, providerProps);
        const old = park('main');
        expect(await switchSession('main', 'session-b')).toBeUndefined();
        const delayed = createDeferred<MockSession>();
        sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
          () => delayed.promise,
        );
        let replaced!: Promise<unknown>;
        await act(async () => {
          replaced = requireActions(probes.main)
            .actions.loadSession('session-a')
            .catch((error: unknown) => error);
          await flushPromises();
        });
        expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenLastCalledWith(
          expect.anything(),
          'session-a',
          expect.anything(),
          expect.any(String),
        );
        expect(await switchSession('main', 'session-c')).toBeUndefined();
        expect(await replaced).toMatchObject({ name: 'AbortError' });
        const current = park('main');
        expect(current.scopeId).toBe(old.scopeId);
        await act(async () => {
          delayed.reject(
            new DaemonHttpError(401, undefined, 'Late auth failure'),
          );
          await flushPromises();
        });
        expect(probes.main?.connection).toMatchObject({
          status: 'connected',
          sessionId: 'session-c',
        });
        expect(retained.getEntries()).toEqual(
          expect.arrayContaining([old, current]),
        );
        expect(old.container.isConnected).toBe(true);
        expect(current.container.isConnected).toBe(true);
      });
    });

    // 【補足】次のセッションがポリシーイベントを受け取ったら、退避中のアクティベーションを破棄することを確認する。
    it.each(['immediate', 'after-render'] as const)(
      'disposes a parked activation when the next session receives a policy event %s',
      async (timing) => {
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => new Response(null, { status: 204 })),
        );
        const retained = new GeneratedUiInstanceStore();
        const parking = document.createElement('div');
        parking.hidden = true;
        document.body.appendChild(parking);
        retained.parking = parking;
        const slotElement = document.createElement('div');
        document.body.appendChild(slotElement);
        const delayedPolicy = createDeferred<DaemonEvent>();
        const invalidations: McpAppGeneratedUiInvalidation[] = [];
        let owner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
        let actions: DaemonSessionActions | undefined;
        function Harness() {
          owner = useContext(McpAppGeneratedUiOwnerContext);
          actions = useDaemonActions();
          const subscribe = owner?.subscribeInvalidation;
          useLayoutEffect(
            () =>
              subscribe?.((event) => {
                invalidations.push(event);
                retained.invalidate(event);
              }),
            [subscribe],
          );
          return null;
        }
        try {
          sdkMocks.sessions.push(
            createMockSession({
              sessionId: 'session-a',
              session: { generatedUi: { version: 1, enabled: true } },
            }),
          );
          await renderWithProvider(<Harness />, {
            autoConnect: true,
            workspaceCwd: '/mock-workspace',
          });
          const initialOwner = requireActions(owner?.source);
          const display: McpAppDisplay = {
            type: 'mcp_app',
            requiredFeature: 'generated-ui',
            serverName: 'qwen-code-generated-ui',
            resourceUri: 'ui://qwen-code-generated-ui/view-v1.html',
            html: '<main>retained parameters</main>',
            toolResult: { content: [{ type: 'text', text: 'Ready' }] },
            toolArguments: { rate: 7 },
            fallbackText: 'Retained parameters',
          };
          const initialSlot: InstanceSlot = {
            key: instanceKey(initialOwner, 'call-a', display),
            resourceKey: resourceKey(display, initialOwner.eventEpoch),
            display,
            source: initialOwner,
            receipt: {
              sessionId: 'session-a',
              status: { version: 1, enabled: true },
            },
            baseUrl: 'http://127.0.0.1:4170',
            token: {},
            element: slotElement,
            visible: true,
            reset: vi.fn(),
          };
          const activation = requireActions(retained.attach(initialSlot));
          activation.container.dataset.dirtyInput = '9';
          retained.release(initialSlot.key, initialSlot.token);
          expect(activation.container.parentElement).toBe(parking);
          invalidations.length = 0;

          const policy: DaemonEvent = {
            v: 1,
            type: 'settings_reloaded',
            data: {},
          };
          sdkMocks.sessions.push(
            createMockSession({
              sessionId: 'session-b',
              session: { generatedUi: { version: 1, enabled: true } },
              async *events(opts) {
                yield timing === 'immediate'
                  ? policy
                  : await delayedPolicy.promise;
                yield* createIdleEvents()(opts);
              },
            }),
          );
          let switchToB!: Promise<void>;
          act(() => {
            switchToB = requireActions(actions).loadSession('session-b');
          });
          await act(async () => {
            await switchToB;
            await flushPromises();
          });
          if (timing === 'after-render') {
            expect(retained.getEntries()).toContain(activation);
            await act(async () => {
              delayedPolicy.resolve(policy);
              await flushPromises();
            });
          }
          expect(invalidations).toContainEqual({
            scopeId: initialOwner.scopeId,
            reason: 'policy',
          });
          expect(retained.getEntries()).not.toContain(activation);
          expect(activation.container.isConnected).toBe(false);

          sdkMocks.sessions.push(
            createMockSession({
              sessionId: 'session-a',
              session: { generatedUi: { version: 1, enabled: true } },
            }),
          );
          let switchToA!: Promise<void>;
          act(() => {
            switchToA = requireActions(actions).loadSession('session-a');
          });
          await act(async () => {
            await switchToA;
            await flushPromises();
          });
          const returnedOwner = requireActions(owner?.source);
          expect(returnedOwner.scopeId).toBe(initialOwner.scopeId);
          const returnedSlot: InstanceSlot = {
            ...initialSlot,
            source: returnedOwner,
            token: {},
            key: instanceKey(returnedOwner, 'call-a', display),
            resourceKey: resourceKey(display, returnedOwner.eventEpoch),
          };
          expect(retained.attach(returnedSlot)).toBeUndefined();
          const reopened = requireActions(retained.attach(returnedSlot, true));
          expect(reopened).not.toBe(activation);
          expect(reopened.runtime.reopened).toBe(true);
          expect(reopened.container.dataset.dirtyInput).toBeUndefined();
        } finally {
          retained.clear();
          parking.remove();
          slotElement.remove();
        }
      },
    );

    // 【補足】入れ子のワークスペース切り替えをまたいで、最初のポリシーイベントを正しいスコープに紐付けることを確認する。
    it.each([
      {
        boundary: 'matching ancestor',
        baseUrl: 'http://127.0.0.1:4170',
        token: 'token-a',
        workspaceCwd: '/ancestor',
        inherits: true,
      },
      {
        boundary: 'different workspace',
        baseUrl: 'http://127.0.0.1:4170',
        token: 'token-a',
        workspaceCwd: '/other',
        inherits: false,
      },
      {
        boundary: 'different daemon',
        baseUrl: 'http://127.0.0.1:4171',
        token: 'token-a',
        workspaceCwd: '/ancestor',
        inherits: false,
      },
      {
        boundary: 'different credentials',
        baseUrl: 'http://127.0.0.1:4170',
        token: 'token-b',
        workspaceCwd: '/ancestor',
        inherits: false,
      },
    ])(
      'binds the first policy event across a nested workspace switch: $boundary',
      async ({ baseUrl, token, workspaceCwd, inherits }) => {
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => new Response(null, { status: 204 })),
        );
        let outer: ContextType<typeof McpAppGeneratedUiOwnerContext>;
        let inner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
        let actions: DaemonSessionActions | undefined;
        let connection: DaemonConnectionState | undefined;
        const invalidations: McpAppGeneratedUiInvalidation[] = [];
        function Inner() {
          inner = useContext(McpAppGeneratedUiOwnerContext);
          actions = useDaemonActions();
          connection = useDaemonConnection();
          return null;
        }
        function Outer() {
          outer = useContext(McpAppGeneratedUiOwnerContext);
          const subscribe = outer?.subscribeInvalidation;
          useLayoutEffect(
            () => subscribe?.((event) => invalidations.push(event)),
            [subscribe],
          );
          return (
            <DaemonSessionProvider
              baseUrl={baseUrl}
              token={token}
              workspaceCwd="/child"
              sessionId="child-a"
              autoConnect={true}
            >
              <Inner />
            </DaemonSessionProvider>
          );
        }
        sdkMocks.sessions.push(
          createMockSession({
            sessionId: 'child-a',
            workspaceCwd: '/child',
            session: { generatedUi: { version: 1, enabled: true } },
          }),
        );
        await renderWithProvider(<Outer />, {
          workspaceCwd: '/ancestor',
          token: 'token-a',
        });
        const ancestorScopeId = requireActions(outer).scopeId;
        const childScopeId = requireActions(inner?.source).scopeId;
        expect(childScopeId).not.toBe(ancestorScopeId);
        invalidations.length = 0;
        let receivedPolicy = false;
        sdkMocks.sessions.push(
          createMockSession({
            sessionId: 'child-b',
            workspaceCwd,
            session: { generatedUi: { version: 1, enabled: true } },
            async *events(opts) {
              receivedPolicy = true;
              yield { v: 1, type: 'settings_reloaded', data: {} };
              yield* createIdleEvents()(opts);
            },
          }),
        );
        let switched!: Promise<void>;
        act(() => {
          switched = requireActions(actions).loadSession('child-b', {
            workspaceCwd,
          });
        });
        await act(async () => {
          await switched;
          await flushPromises();
        });
        expect(receivedPolicy).toBe(true);
        expect(connection).toMatchObject({
          status: 'connected',
          sessionId: 'child-b',
          workspaceCwd,
        });
        const connectedSource = requireActions(inner?.source);
        expect(connectedSource.scopeId === ancestorScopeId).toBe(inherits);
        expect(connectedSource.scopeId).not.toBe(childScopeId);
        expect(
          invalidations.filter(
            (event) =>
              event.reason === 'policy' && event.scopeId === ancestorScopeId,
          ),
        ).toEqual(
          inherits ? [{ scopeId: ancestorScopeId, reason: 'policy' }] : [],
        );
      },
    );

    // 【補足】最初のポリシーイベントを、SDK の cwd が同じ祖先プロバイダーへ誤って紐付けないことを確認する。
    it.each(['standalone', 'live'] as const)(
      'does not bind a first policy event in %s to an ancestor with the same SDK cwd',
      async (kind) => {
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => new Response(null, { status: 204 })),
        );
        sdkMocks.capabilities.mockResolvedValue({
          workspaceCwd: '/primary',
          features: ['standalone_sessions_v1', 'multi_workspace_sessions'],
          workspaces: [
            { id: 'primary', cwd: '/primary', primary: true, trusted: true },
            {
              id: 'live',
              cwd: '/ancestor',
              kind: 'live',
              primary: false,
              trusted: true,
            },
          ],
        });
        let inner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
        let connection: DaemonConnectionState | undefined;
        let receivedPolicy = false;
        const invalidations: McpAppGeneratedUiInvalidation[] = [];
        function Inner() {
          inner = useContext(McpAppGeneratedUiOwnerContext);
          connection = useDaemonConnection();
          return null;
        }
        function Outer() {
          const owner = useContext(McpAppGeneratedUiOwnerContext);
          const subscribe = owner?.subscribeInvalidation;
          useLayoutEffect(
            () => subscribe?.((event) => invalidations.push(event)),
            [subscribe],
          );
          return (
            <DaemonSessionProvider
              baseUrl="http://127.0.0.1:4170"
              token="token-a"
              sessionContext={{ kind }}
              sessionId="non-workspace"
              autoConnect={true}
            >
              <Inner />
            </DaemonSessionProvider>
          );
        }
        sdkMocks.sessions.push(
          createMockSession({
            sessionId: 'non-workspace',
            workspaceCwd: '/ancestor',
            session: {
              generatedUi: { version: 1, enabled: true },
              ...(kind === 'standalone'
                ? {
                    sourceType: 'standalone',
                    context: { kind: 'standalone' },
                    projectlessOutputDirectory: '/output/non-workspace',
                    workingDirectory: { state: 'ready' },
                  }
                : {}),
            },
            async *events(opts) {
              receivedPolicy = true;
              yield { v: 1, type: 'settings_reloaded', data: {} };
              yield* createIdleEvents()(opts);
            },
          }),
        );
        await renderWithProvider(<Outer />, {
          workspaceCwd: '/ancestor',
          token: 'token-a',
        });
        expect(receivedPolicy).toBe(true);
        expect(connection).toMatchObject({
          status: 'connected',
          sessionId: 'non-workspace',
          sessionContext: { kind },
          workspaceCwd: undefined,
        });
        expect(inner?.source).toBeUndefined();
        expect(
          invalidations.filter((event) => event.reason === 'policy'),
        ).toEqual([]);
      },
    );

    // 【補足】削除スコープを、応答前にワークスペース・デーモン・認証情報で確定させることを確認する。
    it('captures deletion scopes by workspace, daemon and credentials before the response', async () => {
      const owners: Record<
        string,
        ContextType<typeof McpAppGeneratedUiOwnerContext>
      > = {};
      const invalidations: McpAppGeneratedUiInvalidation[] = [];
      let targetKey = 'initial';
      let showInherited = true;
      function Probe({ name }: { name: string }) {
        owners[name] = useContext(McpAppGeneratedUiOwnerContext);
        return null;
      }
      function Outer() {
        owners.outer = useContext(McpAppGeneratedUiOwnerContext);
        const subscribe = owners.outer?.subscribeInvalidation;
        useLayoutEffect(
          () => subscribe?.((event) => invalidations.push(event)),
          [subscribe],
        );
        return [
          ['target', '/target', 'http://127.0.0.1:4170', 'token-a'],
          ['same-primary', '/primary', 'http://127.0.0.1:4170', 'token-a'],
          ['other-workspace', '/other', 'http://127.0.0.1:4170', 'token-a'],
          ['other-daemon', '/target', 'http://127.0.0.1:4171', 'token-a'],
          ['other-credentials', '/target', 'http://127.0.0.1:4170', 'token-b'],
        ]
          .filter(([name]) => showInherited || name !== 'same-primary')
          .map(([name, workspaceCwd, baseUrl, token]) => (
            <DaemonSessionProvider
              key={name === 'target' ? targetKey : name}
              baseUrl={baseUrl}
              token={token}
              workspaceCwd={workspaceCwd}
              autoConnect={false}
            >
              <Probe name={name!} />
            </DaemonSessionProvider>
          ));
      }
      await renderWithProvider(<Outer />, {
        workspaceCwd: '/primary',
        token: 'token-a',
      });
      const rerender = async () => {
        await act(async () => {
          root?.render(
            <DaemonSessionProvider
              baseUrl="http://127.0.0.1:4170"
              token="token-a"
              workspaceCwd="/primary"
              autoConnect={false}
            >
              <Outer />
            </DaemonSessionProvider>,
          );
          await flushPromises();
        });
      };
      const outer = requireActions(owners.outer);
      const originalTarget = requireActions(owners.target).scopeId;
      expect(owners['same-primary']?.scopeId).toBe(outer.scopeId);
      const deleted = outer.captureSessionDeletion('/target');
      deleted(['removed', 'not-found']);
      expect(invalidations).toEqual(
        ['removed', 'not-found'].map((sessionId) => ({
          scopeId: originalTarget,
          sessionId,
          reason: 'deleted',
        })),
      );
      invalidations.length = 0;
      outer.captureSessionDeletion('/primary')(['same-session-id']);
      expect(invalidations).toEqual([
        {
          scopeId: outer.scopeId,
          sessionId: 'same-session-id',
          reason: 'deleted',
        },
      ]);
      invalidations.length = 0;
      outer.captureSessionDeletion(undefined)(['same-session-id']);
      outer.captureSessionDeletion('/unknown')(['same-session-id']);
      expect(invalidations).toEqual([]);

      targetKey = 'replacement';
      showInherited = false;
      await rerender();
      const replacement = requireActions(owners.target).scopeId;
      expect(replacement).not.toBe(originalTarget);
      invalidations.length = 0;
      deleted(['late-result']);
      expect(invalidations).toEqual([
        {
          scopeId: originalTarget,
          sessionId: 'late-result',
          reason: 'deleted',
        },
      ]);
      invalidations.length = 0;
      requireActions(owners.outer).captureSessionDeletion('/target')(['fresh']);
      expect(invalidations).toEqual([
        { scopeId: replacement, sessionId: 'fresh', reason: 'deleted' },
      ]);
      invalidations.length = 0;
      outer.captureSessionDeletion('/primary')(['after-inherited-unmount']);
      expect(invalidations).toEqual([
        {
          scopeId: outer.scopeId,
          sessionId: 'after-inherited-unmount',
          reason: 'deleted',
        },
      ]);
    });

    // 【補足】Generated UI が無効な間、randomUUID / crypto がない環境でも、別個のスコープを作れることを確認する。
    it.each(['randomUUID', 'crypto'])(
      'creates distinct scopes without %s while Generated UI is disabled',
      async (missing) => {
        vi.stubGlobal(
          'crypto',
          missing === 'crypto'
            ? undefined
            : { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) },
        );
        let owner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
        let connection: DaemonConnectionState | undefined;
        function Harness() {
          owner = useContext(McpAppGeneratedUiOwnerContext);
          connection = useDaemonConnection();
          return null;
        }
        await renderWithProvider(<Harness />, {
          clientId: 'http-client',
          workspaceCwd: '/workspace-a',
        });
        expect(connection?.status).toBe('idle');
        expect(owner?.source).toBeUndefined();
        const firstScope = requireActions(owner).scopeId;
        for (const workspaceCwd of ['/workspace-a', '/workspace-b']) {
          await act(async () => {
            root?.render(
              <DaemonSessionProvider
                baseUrl="http://127.0.0.1:4170"
                clientId="http-client"
                workspaceCwd={workspaceCwd}
                autoConnect={false}
              >
                <Harness />
              </DaemonSessionProvider>,
            );
          });
          expect(requireActions(owner).scopeId === firstScope).toBe(
            workspaceCwd === '/workspace-a',
          );
        }
      },
    );

    // 【補足】入れ子のプロバイダーが閉じるとき、自分が所有するスコープだけを解放することを確認する。
    it.each(['/workspace-a', '/workspace-b'])(
      'releases only an owned scope when a nested provider closes: %s',
      async (workspaceCwd) => {
        let outer: ContextType<typeof McpAppGeneratedUiOwnerContext>;
        let inner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
        let show = true;
        const invalidations: McpAppGeneratedUiInvalidation[] = [];
        const makeSession = () =>
          createMockSession({
            sessionId: 'nested-session',
            workspaceCwd,
            session: { generatedUi: { version: 1, enabled: true } },
          });
        sdkMocks.sessions.push(makeSession());
        function Inner() {
          inner = useContext(McpAppGeneratedUiOwnerContext);
          return null;
        }
        function Outer() {
          outer = useContext(McpAppGeneratedUiOwnerContext);
          const subscribe = outer?.subscribeInvalidation;
          useLayoutEffect(
            () => subscribe?.((event) => invalidations.push(event)),
            [subscribe],
          );
          return show ? (
            <DaemonSessionProvider
              baseUrl="http://127.0.0.1:4170"
              workspaceCwd={workspaceCwd}
              sessionId="nested-session"
              autoConnect
            >
              <Inner />
            </DaemonSessionProvider>
          ) : null;
        }
        const tree = () => (
          <DaemonSessionProvider
            baseUrl="http://127.0.0.1:4170"
            workspaceCwd="/workspace-a"
            autoConnect={false}
          >
            <Outer />
          </DaemonSessionProvider>
        );
        await renderWithProvider(<Outer />, { workspaceCwd: '/workspace-a' });
        const first = requireActions(inner?.source);
        expect(first.captureOwner().isCurrent()).toBe(true);
        const shared = first.scopeId === requireActions(outer).scopeId;
        expect(shared).toBe(workspaceCwd === '/workspace-a');
        invalidations.length = 0;
        show = false;
        await act(async () => {
          root?.render(tree());
          await flushPromises();
        });
        expect(first.captureOwner().isCurrent()).toBe(false);
        expect(invalidations).toEqual(
          shared ? [] : [{ scopeId: first.scopeId, reason: 'scope-changed' }],
        );
        show = true;
        sdkMocks.sessions.push(makeSession());
        await act(async () => {
          root?.render(tree());
          await flushPromises();
        });
        const reopened = requireActions(inner?.source);
        expect(reopened.scopeId === first.scopeId).toBe(shared);
        expect(reopened.captureOwner().isCurrent()).toBe(true);
      },
    );

    // 【補足】同じワークスペースの入れ子スコープと、その無効化チャネルを共有することを確認する。
    it('shares a same-workspace nested scope and its invalidation channel', async () => {
      let outer: ContextType<typeof McpAppGeneratedUiOwnerContext>;
      let inner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
      const invalidations: McpAppGeneratedUiInvalidation[] = [];
      function Inner() {
        inner = useContext(McpAppGeneratedUiOwnerContext);
        return null;
      }
      function Outer() {
        outer = useContext(McpAppGeneratedUiOwnerContext);
        const subscribe = outer?.subscribeInvalidation;
        useLayoutEffect(
          () => subscribe?.((event) => invalidations.push(event)),
          [subscribe],
        );
        return (
          <DaemonSessionProvider
            baseUrl="http://127.0.0.1:4170"
            workspaceCwd="/same-workspace"
            autoConnect={false}
          >
            <Inner />
          </DaemonSessionProvider>
        );
      }
      await renderWithProvider(<Outer />, { workspaceCwd: '/same-workspace' });
      expect(inner?.scopeId).toBe(outer?.scopeId);
      const event = {
        scopeId: requireActions(inner).scopeId,
        sessionId: 'nested-session',
        reason: 'deleted' as const,
      };
      inner?.invalidate(event);
      expect(invalidations).toContainEqual(event);
    });

    // 【補足】セッション切り替えをまたいでスコープを保ち、前の所有者を取り消す（revoke）ことを確認する。
    it('keeps the scope across session switches and revokes the previous owner', async () => {
      sdkMocks.sessions.push(
        createMockSession({
          session: { generatedUi: { version: 1, enabled: true } },
        }),
      );
      let owner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
      let actions: DaemonSessionActions | undefined;
      const invalidations: McpAppGeneratedUiInvalidation[] = [];
      function Harness() {
        owner = useContext(McpAppGeneratedUiOwnerContext);
        actions = useDaemonActions();
        const subscribe = owner?.subscribeInvalidation;
        useLayoutEffect(
          () => subscribe?.((event) => invalidations.push(event)),
          [subscribe],
        );
        return null;
      }
      await renderWithProvider(<Harness />, { autoConnect: true });
      const first = requireActions(owner?.source);
      const captured = first.captureOwner();
      expect(first).toMatchObject({
        sessionId: 'session-1',
        clientId: 'client-1',
        workspaceCwd: '/mock-workspace',
        eventEpoch: 'epoch-1',
      });
      expect(captured.isCurrent()).toBe(true);
      invalidations.length = 0;
      sdkMocks.sessions.push(
        createMockSession({
          sessionId: 'session-2',
          session: { generatedUi: { version: 1, enabled: true } },
        }),
      );
      let switched!: Promise<void>;
      act(() => {
        switched = requireActions(actions).loadSession('session-2');
      });
      await act(async () => {
        await switched;
        await flushPromises();
      });
      expect(owner?.source?.scopeId).toBe(first.scopeId);
      expect(owner?.source?.sessionId).toBe('session-2');
      expect(captured.isCurrent()).toBe(false);
      expect(invalidations).toEqual([]);
      await act(async () => {
        await requireActions(actions).clearSession();
      });
      expect(owner?.source).toBeUndefined();
      expect(invalidations).toEqual([
        { scopeId: first.scopeId, sessionId: 'session-2', reason: 'cleared' },
      ]);
    });

    // 【補足】client / epoch / receipt がその場で変わった直後に、捕捉済みの保持所有者を拒否することを確認する。
    it.each(['client', 'epoch', 'receipt'] as const)(
      'rejects a captured retained owner immediately after in-place %s changes',
      async (change) => {
        const session = createMockSession({
          session: { generatedUi: { version: 1, enabled: true } },
        });
        sdkMocks.sessions.push(session);
        let owner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
        function Harness() {
          owner = useContext(McpAppGeneratedUiOwnerContext);
          return null;
        }
        await renderWithProvider(<Harness />, { autoConnect: true });
        const captured = requireActions(owner?.source).captureOwner();
        expect(captured.isCurrent()).toBe(true);
        if (change === 'client') session.clientId = 'reattached-client';
        if (change === 'epoch') session.eventEpoch = 'epoch-2';
        if (change === 'receipt') session.session!['generatedUi'] = undefined;
        expect(captured.isCurrent()).toBe(false);
      },
    );

    // 【補足】実際のセッションイベント（削除、epoch 変化、ランタイム停止など）から無効化を公開することを確認する。
    it.each([
      ['policy', { v: 1, type: 'settings_reloaded', data: {} }, false],
      [
        'deleted',
        {
          v: 1,
          type: 'session_messages_deleted',
          originatorClientId: 'client-1',
          data: {
            deletedGroupIds: ['group-1'],
            deletedPromptIds: ['prompt-1'],
          },
        },
        true,
      ],
      ['rewound', { v: 1, type: 'session_rewound', data: {} }, true],
      [
        'epoch',
        {
          v: 1,
          type: 'state_resync_required',
          data: { reason: 'epoch_reset' },
        },
        false,
      ],
      [
        'deleted',
        { v: 1, type: 'session_closed', data: { reason: 'client_close' } },
        true,
      ],
      [
        'runtime-stopped',
        {
          v: 1,
          type: 'session_closed',
          data: { reason: 'client_close', cause: 'workspace_runtime_stop' },
        },
        false,
      ],
    ] satisfies Array<
      [McpAppGeneratedUiInvalidation['reason'], DaemonEvent, boolean]
    >)(
      'publishes %s invalidation from the actual session event: %j',
      async (reason, event, sessionOnly) => {
        const change = createDeferred<DaemonEvent>();
        sdkMocks.sessions.push(
          createMockSession({
            session: { generatedUi: { version: 1, enabled: true } },
            async *events(opts) {
              yield await change.promise;
              yield* createIdleEvents()(opts);
            },
          }),
        );
        let owner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
        const invalidations: McpAppGeneratedUiInvalidation[] = [];
        function Harness() {
          owner = useContext(McpAppGeneratedUiOwnerContext);
          const subscribe = owner?.subscribeInvalidation;
          useLayoutEffect(
            () =>
              subscribe?.((invalidation) => invalidations.push(invalidation)),
            [subscribe],
          );
          return null;
        }
        await renderWithProvider(<Harness />, { autoConnect: true });
        const scopeId = requireActions(owner?.source).scopeId;
        invalidations.length = 0;
        await act(async () => {
          change.resolve(event);
          await flushPromises();
        });
        expect(invalidations).toContainEqual({
          scopeId,
          ...(sessionOnly ? { sessionId: 'session-1' } : {}),
          reason,
        });
      },
    );

    // 【補足】確定した baseUrl / token / workspaceCwd が変わったら、元のスコープを無効化することを確認する。
    it.each(['baseUrl', 'token', 'workspaceCwd'] as const)(
      'invalidates the original scope when the confirmed %s changes',
      async (field) => {
        let owner: ContextType<typeof McpAppGeneratedUiOwnerContext>;
        const invalidations: McpAppGeneratedUiInvalidation[] = [];
        function Harness() {
          owner = useContext(McpAppGeneratedUiOwnerContext);
          const subscribe = owner?.subscribeInvalidation;
          useLayoutEffect(
            () => subscribe?.((event) => invalidations.push(event)),
            [subscribe],
          );
          return null;
        }
        const props = {
          baseUrl: 'http://127.0.0.1:4170',
          token: 'first-token',
          workspaceCwd: '/first-workspace',
          autoConnect: false,
        };
        await renderWithProvider(<Harness />, props);
        const scopeId = requireActions(owner).scopeId;
        act(() => {
          root?.render(
            <DaemonSessionProvider {...props} {...{ [field]: 'changed' }}>
              <Harness />
            </DaemonSessionProvider>,
          );
        });
        expect(owner?.scopeId).not.toBe(scopeId);
        expect(invalidations).toContainEqual({
          scopeId,
          reason: 'scope-changed',
        });
      },
    );
  });

  // 【補足】Generated UI は attach されたセッションからだけ公開し、所有者とともにクリアすることを確認する。
  it('exposes Generated UI only from the attached session and clears it with the owner', async () => {
    const session = createMockSession({
      session: { generatedUi: { version: 1, enabled: true } },
    });
    sdkMocks.sessions.push(session);
    let capability: ContextType<typeof McpAppGeneratedUiContext>;
    let actions: DaemonSessionActions | undefined;
    function Harness() {
      capability = useContext(McpAppGeneratedUiContext);
      actions = useDaemonActions();
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    expect(capability).toEqual({
      sessionId: session.sessionId,
      status: { version: 1, enabled: true },
    });
    await act(async () => {
      await requireActions(actions).clearSession();
    });
    expect(capability).toBeUndefined();
  });

  // 【補足】context の再取得でレシートを失ったら、Generated UI をクリアすることを確認する（成功/失敗/所有者違いの各ケース）。
  it.each(['success', 'failure', 'wrong owner'] as const)(
    'clears Generated UI after a %s context refresh loses its receipt',
    async (outcome) => {
      const start = createDeferred<void>();
      const refresh = createDeferred<DaemonSessionContextStatus>();
      const initial = {
        v: 1 as const,
        sessionId: 'session-1',
        workspaceCwd: '/mock-workspace',
        state: {},
        recovery: { kind: 'clean' as const, canContinue: false },
      };
      const context = vi
        .fn()
        .mockResolvedValueOnce(initial)
        .mockImplementation(async () => {
          try {
            return await refresh.promise;
          } finally {
            // Match DaemonSessionClient.context()'s receipt invalidation.
            // DaemonSessionClient.context() のレシート（receipt）無効化と同じ動きをさせる。
            session.session!['generatedUi'] = undefined;
          }
        });
      const session = createMockSession({
        session: { generatedUi: { version: 1, enabled: true } },
        context,
        lastEventId: 10,
        async *events(opts) {
          await start.promise;
          yield {
            v: 1,
            id: 11,
            type: 'turn_complete',
            data: { promptId: 'observed', stopReason: 'end_turn' },
          };
          yield* createIdleEvents()(opts);
        },
      });
      sdkMocks.sessions.push(session);
      let capability: ContextType<typeof McpAppGeneratedUiContext>;
      function Harness() {
        capability = useContext(McpAppGeneratedUiContext);
        return null;
      }
      await renderWithProvider(<Harness />, { autoConnect: true });
      expect(capability?.status.enabled).toBe(true);
      await act(async () => {
        start.resolve();
        await flushPromises();
      });
      expect(context).toHaveBeenCalledTimes(2);
      expect(capability?.status.enabled).toBe(true);
      await act(async () => {
        if (outcome === 'failure') refresh.reject(new Error('context failed'));
        else
          refresh.resolve({
            ...initial,
            sessionId:
              outcome === 'wrong owner' ? 'other-session' : initial.sessionId,
          });
        await flushPromises();
      });
      expect(capability).toBeUndefined();
    },
  );

  // 【補足】アイドル状態での Generated UI ポリシー再取得のテスト群。本物の SDK の DaemonSessionClient に偽の fetch を渡し、
  // 設定変更イベント（settings_changed）を受けたときの context 再読み込みと capability 公開の順序を検証する。
  describe('idle Generated UI policy refresh', () => {
    const reply = (enabled: boolean, sessionId = 'session-1') =>
      new Response(
        JSON.stringify({
          v: 1,
          sessionId,
          workspaceCwd: '/mock-workspace',
          state: { _meta: { generatedUi: { version: 1, enabled } } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    const policyEvent = {
      v: 1,
      type: 'settings_changed',
      data: { key: 'mcp.allowed', scope: 'workspace', value: [] },
    } satisfies DaemonEvent;

    // 【補足】setupPolicySession: 最初の 2 回の context 読み取りは有効（enabled=true）を返し、3 回目以降は
    // テスト側が解決する Deferred の応答を返す。changes を解決するとポリシーイベントが SSE で流れる。
    async function setupPolicySession(eventCount = 1) {
      const sdk = await vi.importActual<typeof import('@qwen-code/sdk/daemon')>(
        '@qwen-code/sdk/daemon',
      );
      const responses = Array.from({ length: eventCount }, () =>
        createDeferred<Response>(),
      );
      const changes = Array.from({ length: eventCount }, () =>
        createDeferred<DaemonEvent>(),
      );
      let reads = 0;
      const owner = new sdk.DaemonSessionClient({
        client: new sdk.DaemonClient({
          baseUrl: 'http://daemon',
          fetch: async () =>
            reads++ < 2 ? reply(true) : responses[reads - 3]!.promise,
        }),
        session: {
          sessionId: 'session-1',
          workspaceCwd: '/mock-workspace',
          attached: false,
          clientId: 'client-1',
          generatedUi: { version: 1, enabled: true },
        },
      });
      const context = vi.fn(() => owner.context());
      sdkMocks.sessions.push(
        createMockSession({
          session: owner.session as unknown as Record<string, unknown>,
          context,
          async *events(opts) {
            opts?.onEpoch?.('epoch-1');
            for (const change of changes) {
              const event = await change.promise;
              if (opts?.signal?.aborted) return;
              yield event;
            }
            yield* createIdleEvents()(opts);
          },
        }),
      );
      let capability: ContextType<typeof McpAppGeneratedUiContext>;
      let actions: DaemonSessionActions | undefined;
      function Harness() {
        capability = useContext(McpAppGeneratedUiContext);
        actions = useDaemonActions();
        return null;
      }
      await renderWithProvider(<Harness />, { autoConnect: true });
      expect(capability?.status.enabled).toBe(true);
      expect(context).toHaveBeenCalledTimes(2);
      return {
        context,
        responses,
        changes,
        capability: () => capability,
        actions: () => requireActions(actions),
      };
    }

    // 【補足】アイドルの所有者がポリシーイベントを確認するまで、キャッシュ済みの capability を公開しないことを確認する。
    it.each([
      policyEvent,
      {
        ...policyEvent,
        data: {
          key: 'tools.disabled',
          scope: 'workspace',
          value: ['generated_ui_show'],
        },
      },
      { v: 1, type: 'settings_reloaded', data: {} },
      {
        v: 1,
        type: 'mcp_server_changed',
        data: { serverName: 'generated-ui', action: 'disable' },
      },
      {
        v: 1,
        type: 'mcp_server_restarted',
        data: { serverName: 'generated-ui', durationMs: 1 },
      },
      {
        v: 1,
        type: 'tool_toggled',
        data: { toolName: 'generated_ui_show', enabled: false },
      },
      { v: 1, type: 'extensions_changed', data: { refreshed: 1, failed: 0 } },
    ] satisfies DaemonEvent[])(
      'withholds the cached capability until the idle owner confirms a policy event: %j',
      async (event) => {
        const fixture = await setupPolicySession();
        await act(async () => {
          fixture.changes[0]!.resolve(event);
          await flushPromises();
        });
        expect(fixture.context).toHaveBeenCalledTimes(3);
        expect(fixture.capability()).toBeUndefined();
        await act(async () => {
          fixture.responses[0]!.resolve(reply(false));
          await flushPromises();
        });
        expect(fixture.capability()?.status.enabled).toBe(false);
      },
    );

    // 【補足】ポリシー以外の設定（ui.theme など）の変更では、ライブの所有者を無効化しないことを確認する。
    it.each(['ui.theme', 'experimental.generatedUi'])(
      'does not invalidate the live owner for a non-policy setting: %s',
      async (key) => {
        const fixture = await setupPolicySession();
        await act(async () => {
          fixture.changes[0]!.resolve({
            ...policyEvent,
            data: { key, scope: 'workspace', value: false },
          });
          await flushPromises();
        });
        expect(fixture.context).toHaveBeenCalledTimes(2);
        expect(fixture.capability()?.status.enabled).toBe(true);
      },
    );

    // 【補足】新しいポリシーがアイドル所有者を無効にした後に、古い有効の読み取り結果が届いても無視することを確認する。
    it('ignores an older enabled read after a newer policy disables the idle owner', async () => {
      const fixture = await setupPolicySession(2);
      await act(async () => {
        fixture.changes[0]!.resolve(policyEvent);
        await flushPromises();
        fixture.changes[1]!.resolve(policyEvent);
        await flushPromises();
      });
      expect(fixture.context).toHaveBeenCalledTimes(4);
      expect(fixture.capability()).toBeUndefined();
      await act(async () => {
        fixture.responses[1]!.resolve(reply(false));
        await flushPromises();
      });
      expect(fixture.capability()?.status.enabled).toBe(false);
      await act(async () => {
        fixture.responses[0]!.resolve(reply(true));
        await flushPromises();
      });
      expect(fixture.capability()?.status.enabled).toBe(false);
    });

    // 【補足】別の所有者へ切り替えた後は、アイドル時のポリシー読み取り結果を公開しないことを確認する。
    it('does not publish an idle policy read after switching to a different owner', async () => {
      const fixture = await setupPolicySession();
      await act(async () => {
        fixture.changes[0]!.resolve(policyEvent);
        await flushPromises();
      });
      sdkMocks.sessions.push(
        createMockSession({
          sessionId: 'next-owner',
          session: { generatedUi: { version: 1, enabled: false } },
        }),
      );
      let switched!: Promise<void>;
      act(() => {
        switched = fixture.actions().loadSession('next-owner');
      });
      await act(async () => {
        await switched;
        await flushPromises();
      });
      expect(fixture.capability()).toMatchObject({
        sessionId: 'next-owner',
        status: { enabled: false },
      });
      await act(async () => {
        fixture.responses[0]!.resolve(reply(true));
        await flushPromises();
      });
      expect(fixture.capability()).toMatchObject({
        sessionId: 'next-owner',
        status: { enabled: false },
      });
    });
  });

  // 【補足】その場での再 attach の後、現在の client id を使うことを確認する。
  it('uses the current client id after an in-place session reattach', async () => {
    const session = createMockSession({});
    sdkMocks.sessions.push(session);
    let tools: ContextType<typeof McpAppToolsContext>;
    function Harness() {
      tools = useContext(McpAppToolsContext);
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    const callback = requireActions(tools).callTool;
    const request = {
      serverName: 'tableau',
      resourceUri: 'ui://tableau/app',
      name: 'get-embed-token',
      arguments: {},
    };
    const signal = new AbortController().signal;
    const callMcpAppTool = vi.fn().mockResolvedValue({ content: [] });
    Object.assign(session.client!, { callMcpAppTool });
    Object.assign(session, { clientId: 'reattached-client' });
    await callback(request, signal);
    expect(callMcpAppTool).toHaveBeenCalledWith(
      session.sessionId,
      request,
      'reattached-client',
      signal,
    );
    Object.assign(session, { clientId: undefined });
    await expect(callback(request, signal)).rejects.toThrow('not attached');
    expect(callMcpAppTool).toHaveBeenCalledOnce();
  });

  // 【補足】セッション ID と client ID が同じ attach に置き換えた後でも、MCP App のツールを結び直すことを確認する。
  it('rebinds MCP App tools after replacing an attachment with the same session and client ids', async () => {
    const fixture = createResyncReplayFixture({
      sessionId: 'session-app-reload',
      reason: 'ring_evicted',
      terminalStopReason: 'end_turn',
    });
    const [firstSession, nextSession] = fixture.sessions;
    sdkMocks.sessions.push(...fixture.sessions);
    let tools: ContextType<typeof McpAppToolsContext>;
    function Harness() {
      tools = useContext(McpAppToolsContext);
      return null;
    }
    await renderWithProvider(<Harness />, { autoConnect: true });
    const originalTools = requireActions(tools);
    const request = {
      serverName: 'tableau',
      resourceUri: 'ui://tableau/app',
      name: 'get-embed-token',
      arguments: {},
    };
    const signal = new AbortController().signal;
    const raw = { content: [{ type: 'text', text: 'app result' }] };
    const callMcpAppTool = vi.fn().mockResolvedValue(raw);
    Object.assign(firstSession!.client!, { callMcpAppTool });
    await expect(originalTools.callTool(request, signal)).resolves.toEqual(raw);
    await act(async () => {
      fixture.resyncGate.resolve();
      await fixture.reloaded.promise;
      await flushPromises();
    });
    expect(nextSession!.sessionId).toBe(firstSession!.sessionId);
    expect(nextSession!.clientId).toBe(firstSession!.clientId);
    expect(tools).not.toBe(originalTools);
    await expect(originalTools.callTool(request, signal)).rejects.toThrow(
      'session changed',
    );
    Object.assign(nextSession!.client!, { callMcpAppTool });
    await expect(
      requireActions(tools).callTool(request, signal),
    ).resolves.toEqual(raw);
    expect(callMcpAppTool).toHaveBeenLastCalledWith(
      'session-app-reload',
      request,
      'client-1',
      signal,
    );
    expect(callMcpAppTool).toHaveBeenCalledTimes(2);
  });

  // 【補足】epoch リセットによる resync の後、古い transcript を再ロードすることを確認する。
  it('reloads stale transcript after epoch-reset resync', async () => {
    const startEpochReset = createDeferred<void>();
    const epochResetDelivered = createDeferred<void>();
    const reloaded = createDeferred<void>();
    const sessionRef: { current?: MockSession } = {};
    const setLastEventId = vi.fn((lastEventId: number | undefined) => {
      if (sessionRef.current) {
        sessionRef.current.lastEventId = lastEventId;
      }
    });

    const session = createMockSession({
      lastEventId: 50,
      setLastEventId,
      events: async function* epochResetThenReplay(
        opts: { signal?: AbortSignal } = {},
      ) {
        await startEpochReset.promise;
        if (opts.signal?.aborted) return;
        epochResetDelivered.resolve();
        yield {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'epoch_reset',
            lastDeliveredId: 50,
            earliestAvailableId: 1,
          },
        };
      },
    });
    const reloadedSession = createMockSession({
      sessionId: session.sessionId,
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'fresh replayed' },
              },
            },
          },
          {
            id: 2,
            v: 1,
            type: 'turn_complete',
            data: { promptId: 'prompt-1', stopReason: 'end_turn' },
          },
        ],
        liveJournal: [],
      },
      events: createPendingEvents(reloaded),
    });
    sessionRef.current = session;
    sdkMocks.sessions.push(session, reloadedSession);

    let actions: DaemonUiSessionActions | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let awaitingResync = false;
    function Harness() {
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      awaitingResync = useDaemonTranscriptState().awaitingResync;
      return null;
    }

    await renderWithProvider(<Harness />, { autoConnect: true });
    const providerActions = requireActions(actions);
    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('stale local');
      await flushPromises();
    });
    expect(blocks).toMatchObject([{ kind: 'user', text: 'stale local' }]);

    await act(async () => {
      startEpochReset.resolve();
      await epochResetDelivered.promise;
      await flushPromises();
    });

    expect(setLastEventId).toHaveBeenCalledWith(0);

    await act(async () => {
      await reloaded.promise;
      await flushPromises();
    });

    expect(awaitingResync).toBe(false);
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'fresh replayed' },
    ]);
    const pendingPrompt = promptResult;
    if (!pendingPrompt) throw new Error('prompt was not started');
    await expect(pendingPrompt).resolves.toEqual({
      stopReason: 'cancelled',
    });
  });

  // 【補足】リング追い出しによる resync の後、セッションスナップショットを再ロードすることを確認する。
  it('reloads the session snapshot after ring-evicted resync', async () => {
    const reloaded = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-ring-evicted',
      lastEventId: 10,
      events: async function* ringEvictedEvents() {
        yield {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 10,
            earliestAvailableId: 12,
          },
        };
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-ring-evicted',
      replaySnapshot: {
        compactedReplay: [
          {
            id: 12,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'loaded history' },
              },
            },
          },
        ],
        liveJournal: [],
      },
      events: async function* reloadedIdleEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        reloaded.resolve();
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);

    let blocks: readonly DaemonTranscriptBlock[] = [];
    let awaitingResync = false;
    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      awaitingResync = useDaemonTranscriptState().awaitingResync;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await reloaded.promise;
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      'session-ring-evicted',
      { workspaceCwd: '/mock-workspace', timeoutMs: 70_000 },
      expect.any(String),
    );
    expect(awaitingResync).toBe(false);
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'assistant',
          text: 'loaded history',
        }),
      ]),
    );
    expect(blocks).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'error',
          text: expect.stringContaining('State resync required'),
        }),
      ]),
    );
  });

  // 【補足】リング追い出し後の replay スナップショットから、アクティブなプロンプトを決着させることを確認する。
  it('settles active prompts from replay snapshot after ring eviction', async () => {
    const ringEvicted = createDeferred<void>();
    const reloaded = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-ring-active-prompt',
      lastEventId: 10,
      submitPrompt: vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 10,
      })),
      events: async function* ringEvictedEvents() {
        await ringEvicted.promise;
        yield {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 10,
            earliestAvailableId: 12,
          },
        };
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-ring-active-prompt',
      replaySnapshot: {
        compactedReplay: [
          {
            id: 12,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'replayed answer' },
              },
            },
          },
          {
            id: 13,
            v: 1,
            type: 'turn_complete',
            data: { promptId: 'prompt-1', stopReason: 'end_turn' },
          },
        ],
        liveJournal: [],
      },
      events: async function* reloadedIdleEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        reloaded.resolve();
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);

    let actions: DaemonUiSessionActions | undefined;
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';
    let blocks: readonly DaemonTranscriptBlock[] = [];
    function Harness() {
      actions = useDaemonActions();
      streamingState = useDaemonStreamingState();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    const providerActions = requireActions(actions);

    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('ring prompt');
      await flushPromises();
    });
    expect(streamingState).toBe('waiting');

    await act(async () => {
      ringEvicted.resolve();
      await reloaded.promise;
      await flushPromises();
    });

    const pendingPrompt = promptResult;
    if (!pendingPrompt) throw new Error('prompt was not started');
    await act(async () => {
      await expect(pendingPrompt).resolves.toEqual({
        stopReason: 'end_turn',
      });
    });
    expect(streamingState).toBe('idle');
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'assistant',
          text: 'replayed answer',
          streaming: false,
        }),
      ]),
    );
  });

  // 【補足】リング追い出し後の replay に turn_error があれば、アクティブなプロンプトを reject することを確認する。
  it('rejects active prompts from replay turn_error after ring eviction', async () => {
    const ringEvicted = createDeferred<void>();
    const reloaded = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-ring-active-error',
      lastEventId: 10,
      submitPrompt: vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 10,
      })),
      events: async function* ringEvictedEvents() {
        await ringEvicted.promise;
        yield {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 10,
            earliestAvailableId: 12,
          },
        };
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-ring-active-error',
      replaySnapshot: {
        compactedReplay: [
          {
            id: 12,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'partial error replay' },
              },
            },
          },
          {
            id: 13,
            v: 1,
            type: 'turn_error',
            data: {
              promptId: 'prompt-1',
              message: 'model overloaded',
              code: 'overloaded',
            },
          },
        ],
        liveJournal: [],
      },
      events: async function* reloadedIdleEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        reloaded.resolve();
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);

    let actions: DaemonUiSessionActions | undefined;
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';
    let blocks: readonly DaemonTranscriptBlock[] = [];
    function Harness() {
      actions = useDaemonActions();
      streamingState = useDaemonStreamingState();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    const providerActions = requireActions(actions);

    let promptResult: Promise<unknown> | undefined;
    let promptError: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('ring prompt');
      promptError = promptResult.catch((error: unknown) => error);
      await flushPromises();
    });
    expect(streamingState).toBe('waiting');

    await act(async () => {
      ringEvicted.resolve();
      await reloaded.promise;
      await flushPromises();
    });

    const pendingPrompt = promptResult;
    const observedPromptError = promptError;
    if (!pendingPrompt) throw new Error('prompt was not started');
    if (!observedPromptError) throw new Error('prompt was not observed');
    await act(async () => {
      await expect(observedPromptError).resolves.toMatchObject({
        message: 'model overloaded',
      });
    });
    expect(streamingState).toBe('idle');
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'assistant',
          text: 'partial error replay',
          streaming: false,
        }),
        expect.objectContaining({
          kind: 'error',
          text: 'model overloaded',
          code: 'overloaded',
          promptId: 'prompt-1',
          source: 'turn_error',
        }),
      ]),
    );
  });

  // 【補足】過去の replay ターンから、未受理のプロンプトを決着させないことを確認する。
  it('does not settle unaccepted prompts from historical replay turns', async () => {
    const accepted = createDeferred<NonBlockingPromptAccepted>();
    const ringEvicted = createDeferred<void>();
    const reloaded = createDeferred<void>();
    const realTurnComplete = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-ring-unaccepted-prompt',
      lastEventId: 10,
      submitPrompt: vi.fn(() => accepted.promise),
      events: async function* ringEvictedEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        await ringEvicted.promise;
        yield {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 10,
            earliestAvailableId: 12,
          },
        };
        await untilAborted(opts.signal);
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-ring-unaccepted-prompt',
      replaySnapshot: {
        compactedReplay: [
          {
            id: 12,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'old replay answer' },
              },
            },
          },
          {
            id: 13,
            v: 1,
            type: 'turn_complete',
            data: { promptId: 'prompt-old', stopReason: 'end_turn' },
          },
        ],
        liveJournal: [],
      },
      events: async function* reloadedEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        reloaded.resolve();
        await Promise.race([
          realTurnComplete.promise,
          new Promise<void>((resolve) =>
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (opts.signal?.aborted) return;
        yield {
          id: 14,
          v: 1,
          type: 'turn_complete',
          data: { promptId: 'prompt-new', stopReason: 'end_turn' },
        };
        await untilAborted(opts.signal);
      },
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);

    let actions: DaemonUiSessionActions | undefined;
    let streamingState: ReturnType<typeof useDaemonStreamingState> = 'idle';
    function Harness() {
      actions = useDaemonActions();
      streamingState = useDaemonStreamingState();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    const providerActions = requireActions(actions);

    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('ring prompt');
      await flushPromises();
    });
    expect(streamingState).toBe('waiting');

    await act(async () => {
      ringEvicted.resolve();
      await reloaded.promise;
      await flushPromises();
    });
    expect(streamingState).toBe('responding');

    const pendingPrompt = promptResult;
    if (!pendingPrompt) throw new Error('prompt was not started');
    await act(async () => {
      accepted.resolve({ promptId: 'prompt-new', lastEventId: 10 });
      await flushPromises();
      realTurnComplete.resolve();
      await expect(pendingPrompt).resolves.toEqual({
        stopReason: 'end_turn',
      });
    });
    expect(streamingState).toBe('idle');
  });

  // 【補足】ring_evicted / epoch_reset の復旧中も表示中のメッセージを保ち、replay から再構築することを確認する。
  it.each(['ring_evicted', 'epoch_reset'])(
    'keeps visible messages during %s recovery and rebuilds from replay',
    async (reason) => {
      const gap = createDeferred<void>();
      const loadStarted = createDeferred<void>();
      const allowLoad = createDeferred<void>();
      const reloaded = createDeferred<void>();
      const firstSession = createMockSession({
        sessionId: 'session-own-user-replay',
        lastEventId: 10,
        replaySnapshot: {
          compactedReplay: [
            {
              id: 9,
              v: 1,
              type: 'session_update',
              data: {
                update: {
                  sessionUpdate: 'user_message_chunk',
                  content: { type: 'text', text: 'message before recovery' },
                },
              },
            },
          ],
          liveJournal: [],
        },
        events: async function* resyncEvents() {
          await gap.promise;
          yield {
            v: 1,
            type: 'state_resync_required',
            data: {
              reason,
              lastDeliveredId: 10,
              earliestAvailableId: 12,
            },
          };
        },
      });
      const reloadedSession = createMockSession({
        sessionId: 'session-own-user-replay',
        clientId: 'client-1',
        replaySnapshot: {
          compactedReplay: [
            {
              id: 12,
              v: 1,
              type: 'session_update',
              originatorClientId: 'client-1',
              data: {
                update: {
                  sessionUpdate: 'user_message_chunk',
                  content: { type: 'text', text: 'own replayed prompt' },
                },
              },
            },
          ],
          liveJournal: [],
        },
        events: async function* reloadedIdleEvents(
          opts: { signal?: AbortSignal } = {},
        ) {
          reloaded.resolve();
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
          yield* [];
        },
      });
      sdkMocks.sessions.push(firstSession);

      let blocks: readonly DaemonTranscriptBlock[] = [];
      function Harness() {
        blocks = useDaemonTranscriptBlocks();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        suppressOwnUserEcho: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(async () => {
        loadStarted.resolve();
        await allowLoad.promise;
        return reloadedSession;
      });
      await act(async () => {
        gap.resolve();
        await loadStarted.promise;
      });
      try {
        expect(blocks).toEqual([
          expect.objectContaining({
            kind: 'user',
            text: 'message before recovery',
          }),
        ]);
      } finally {
        allowLoad.resolve();
      }
      await act(async () => {
        await reloaded.promise;
        await flushPromises();
      });

      expect(blocks).toEqual([
        expect.objectContaining({
          kind: 'user',
          text: 'own replayed prompt',
        }),
      ]);
    },
  );

  // 【補足】壊れた replay イベントを読み飛ばしても、後続の replay 履歴を失わないことを確認する。
  it('skips malformed replay events without dropping later replay history', async () => {
    const reloaded = createDeferred<void>();
    const malformedReplayEvent = {
      id: 12,
      v: 1,
      type: 'session_update',
    } as DaemonEvent;
    Object.defineProperty(malformedReplayEvent, 'data', {
      get() {
        throw new Error('bad replay payload');
      },
    });

    const firstSession = createMockSession({
      sessionId: 'session-bad-replay',
      lastEventId: 10,
      events: async function* ringEvictedEvents() {
        yield {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 10,
            earliestAvailableId: 12,
          },
        };
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-bad-replay',
      replaySnapshot: {
        compactedReplay: [
          malformedReplayEvent,
          {
            id: 13,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'after malformed replay' },
              },
            },
          },
        ],
        liveJournal: [],
      },
      events: async function* reloadedIdleEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        reloaded.resolve();
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);

    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];
    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await reloaded.promise;
      await flushPromises();
    });

    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'assistant',
          text: 'after malformed replay',
        }),
      ]),
    );
    expect(blocks.some((block) => block.kind === 'error')).toBe(false);
    expect(notices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category: 'protocol',
          operation: 'normalize_event',
          code: 'daemon.replay_event_malformed',
          message: 'Skipped malformed replay event',
        }),
      ]),
    );
  });

  // 【補足】リング追い出し後の再ロードが 1 回失敗したら再試行することを確認する。
  it('retries when ring-evicted reload fails once', async () => {
    const reloaded = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-ring-retry',
      lastEventId: 10,
      events: async function* ringEvictedEvents() {
        yield {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 10,
            earliestAvailableId: 12,
          },
        };
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-ring-retry',
      replaySnapshot: {
        compactedReplay: [
          {
            id: 12,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'history after retry' },
              },
            },
          },
        ],
        liveJournal: [],
      },
      events: async function* reloadedIdleEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        reloaded.resolve();
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(firstSession, reloadedSession);
    sdkMocks.MockDaemonSessionClient.load
      .mockRejectedValueOnce(new Error('temporary load failure'))
      .mockImplementation(
        async (client: unknown, _sessionId: string): Promise<MockSession> => {
          const session = sdkMocks.sessions.shift();
          if (!session) throw new Error('No mock daemon session queued');
          session.client = client as MockClient;
          return session;
        },
      );

    let blocks: readonly DaemonTranscriptBlock[] = [];
    let awaitingResync = false;
    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      awaitingResync = useDaemonTranscriptState().awaitingResync;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await reloaded.promise;
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(3);
    expect(awaitingResync).toBe(false);
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'assistant',
          text: 'history after retry',
        }),
      ]),
    );
  });

  // 【補足】リング追い出し後の再ロード・再接続の後、ライブイベントを受け付けることを確認する。
  it('accepts live events after ring-evicted reload reconnects', async () => {
    const reattachDelivered = createDeferred<void>();
    const firstSession = createMockSession({
      sessionId: 'session-reattach',
      lastEventId: 10,
      events: async function* ringEvictedThenReload() {
        yield {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 10,
            earliestAvailableId: 12,
          },
        };
      },
    });
    const secondSession = createMockSession({
      sessionId: 'session-reattach',
      lastEventId: 10,
      events: async function* reattachedLive(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 12,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'after reattach' },
            },
          },
        };
        reattachDelivered.resolve();
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    sdkMocks.sessions.push(firstSession, secondSession);

    let blocks: readonly DaemonTranscriptBlock[] = [];
    let awaitingResync = false;
    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      awaitingResync = useDaemonTranscriptState().awaitingResync;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await reattachDelivered.promise;
      await flushPromises();
      await flushTranscriptDispatch();
    });
    expect(blocks).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'error',
          text: expect.stringContaining('State resync required'),
        }),
      ]),
    );

    expect(awaitingResync).toBe(false);
    expect(blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'assistant',
          text: 'after reattach',
        }),
      ]),
    );
  });

  // 【補足】再試行可能な SSE エラーの後、セッションを保持して差分再開（delta resume）することを確認する。
  it('preserves session and uses delta resume after a retriable SSE error', async () => {
    const resumeDelivered = createDeferred<void>();
    let callCount = 0;
    const events = vi.fn(async function* retriableEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      callCount += 1;
      if (callCount === 1) {
        yield {
          id: 5,
          v: 1 as const,
          type: 'session_update' as const,
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'before error' },
            },
          },
        } satisfies DaemonEvent;
        throw new Error('network timeout');
      }
      // Second call: delta resume succeeds with new content
      // 2 回目の呼び出し: 差分再開（delta resume）が成功し、新しい内容が届く
      yield {
        id: 6,
        v: 1 as const,
        type: 'session_update' as const,
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: ' after resume' },
          },
        },
      } satisfies DaemonEvent;
      resumeDelivered.resolve();
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) {
          resolve();
          return;
        }
        opts.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
    });
    const session = createMockSession({ events });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    await act(async () => {
      await resumeDelivered.promise;
      await flushPromises();
      await flushTranscriptDispatch();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    // events() was called twice: first threw, second succeeded
    // events() は 2 回呼ばれた: 1 回目は例外、2 回目は成功
    expect(events).toHaveBeenCalledTimes(2);
    // Transcript preserved content from before the error and appended delta
    // transcript はエラー前の内容を保持し、差分を追記した
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'before error after resume' },
    ]);
  });

  // 【補足】autoReconnect のバックオフ中に、既存のエラー表示をクリアすることを確認する。
  it('clears an existing error during autoReconnect backoff', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      v: 1,
      mode: 'http-bridge',
      features: ['client_heartbeat'],
      modelServices: [],
      workspaceCwd: '/mock-workspace',
    });
    let callCount = 0;
    const firstAttempt = createDeferred<void>();
    const secondAttempt = createDeferred<void>();
    const events = vi.fn(async function* retriableEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      callCount += 1;
      if (callCount === 1) {
        await firstAttempt.promise;
        throw new Error('network timeout');
      }
      await secondAttempt.promise;
      if (opts.signal?.aborted) return;
      yield* [];
    });
    const laterHeartbeat = createDeferred<void>();
    const heartbeat = vi
      .fn()
      .mockRejectedValueOnce(new Error('heartbeat lost'))
      .mockImplementation(async () => {
        await laterHeartbeat.promise;
        return { ok: true };
      });
    const session = createMockSession({ events, heartbeat });
    sdkMocks.sessions.push(session);
    let connection: DaemonConnectionState | undefined;

    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
      heartbeatIntervalMs: 1,
      heartbeatFailureThreshold: 1,
    });
    await vi.waitFor(() => expect(connection?.error).toBe('heartbeat lost'));

    firstAttempt.resolve();
    await vi.waitFor(() => expect(events).toHaveBeenCalledTimes(2));

    expect(connection?.error).toBeUndefined();

    secondAttempt.resolve();
    laterHeartbeat.resolve();
  });

  // 【補足】session_died（セッション終了）エラーを transcript ではなく通知（notice）へ振り分けることを確認する。
  it('routes session_died errors to notices, not transcript', async () => {
    const session = createMockSession({
      events: async function* sessionDiedEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 11,
          v: 1,
          type: 'session_died',
          data: {
            message: 'Session terminated unexpectedly',
          },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    // session_died should be a notice, not a transcript error block
    // session_died は transcript のエラーブロックではなく通知（notice）になるべき
    expect(blocks.some((b) => b.kind === 'error')).toBe(false);
    expect(notices).toMatchObject([
      {
        category: 'connection',
        code: 'daemon.session_died',
      },
    ]);
  });

  // 【補足】ライブとスナップショットの両方から来る「記録の劣化（recording degradation）」通知を重複排除することを確認する。
  it('deduplicates live and snapshot recording degradation notices', async () => {
    const session = createMockSession({
      events: async function* recordingDegradedEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 12,
          v: 1,
          type: 'session_recording_degraded',
          data: { sessionId: 'recording-session', reason: 'write_failed' },
        };
        yield {
          id: 13,
          v: 1,
          type: 'session_snapshot',
          data: {
            sessionId: 'recording-session',
            recordingDegraded: true,
          },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks.some((block) => block.kind === 'error')).toBe(false);
    expect(notices).toEqual([
      expect.objectContaining({
        id: 'daemon.session_recording_degraded:recording-session',
        severity: 'warning',
        category: 'system',
        operation: 'record_session',
        code: 'daemon.session_recording_degraded',
        recoverable: true,
      }),
    ]);
  });

  // 【補足】権威ある健全なスナップショットを受けたら、劣化通知をクリアすることを確認する。
  it('clears a degraded notice after an authoritative healthy snapshot', async () => {
    const session = createMockSession({
      events: async function* recordingRecoveredEvents() {
        yield {
          id: 14,
          v: 1,
          type: 'session_recording_degraded',
          data: { sessionId: 'recording-session', reason: 'write_failed' },
        };
        yield {
          id: 15,
          v: 1,
          type: 'session_snapshot',
          data: {
            sessionId: 'recording-session',
            recordingDegraded: false,
          },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(notices).toEqual([]);
  });

  // 【補足】ユーザーが閉じた劣化通知でも、後の劣化スナップショットで再表示できることを確認する。
  it('allows a later degraded snapshot to restore a dismissed notice', async () => {
    const releaseSnapshot = createDeferred<void>();
    const session = createMockSession({
      events: async function* recordingDegradedThenSnapshot() {
        yield {
          id: 14,
          v: 1,
          type: 'session_recording_degraded',
          data: { sessionId: 'recording-session', reason: 'write_failed' },
        };
        await releaseSnapshot.promise;
        yield {
          id: 15,
          v: 1,
          type: 'session_snapshot',
          data: {
            sessionId: 'recording-session',
            recordingDegraded: true,
          },
        };
      },
    });
    sdkMocks.sessions.push(session);
    let notices: readonly DaemonSessionNotice[] = [];
    let dismissNotice: ((id: string) => void) | undefined;

    function Harness() {
      const noticeState = useDaemonSessionNotices();
      notices = noticeState.notices;
      dismissNotice = noticeState.dismissNotice;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await vi.waitFor(() => expect(notices).toHaveLength(1));

    act(() => {
      dismissNotice?.('daemon.session_recording_degraded:recording-session');
    });
    expect(notices).toHaveLength(0);

    await act(async () => {
      releaseSnapshot.resolve();
      await flushPromises();
    });
    await vi.waitFor(() => expect(notices).toHaveLength(1));
    expect(notices[0]).toMatchObject({
      id: 'daemon.session_recording_degraded:recording-session',
      code: 'daemon.session_recording_degraded',
    });
  });

  // 【補足】停止したワークスペースセッションは、明示的に再開されるまで選択されたままであることを確認する。
  it('keeps a stopped workspace session selected until an explicit resume', async () => {
    sdkMocks.sessions.push(
      createMockSession({
        async *events() {
          yield {
            id: 1,
            v: 1,
            type: 'session_closed',
            data: {
              reason: 'client_close',
              cause: 'workspace_runtime_stop',
              persistenceUnconfirmed: true,
            },
          };
        },
      }),
    );
    let connection: DaemonConnectionState | undefined;
    let actions: DaemonSessionActions | undefined;
    function Harness() {
      connection = useDaemonConnection();
      actions = useDaemonActions();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: true,
      reconnectDelayMs: 1,
    });
    await act(async () => {
      await flushPromises();
      await wait(50);
    });
    expect(connection).toMatchObject({
      status: 'disconnected',
      sessionId: 'session-1',
      runtimeStopped: true,
      runtimeStopPersistenceUnconfirmed: true,
    });
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    await act(async () => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          sessionId="session-1"
          autoConnect
          autoReconnect
          token="refreshed-token"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
      await flushPromises();
    });
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    expect(connection?.runtimeStopped).toBe(true);
    sdkMocks.sessions.push(createMockSession());
    let loading!: Promise<void>;
    await act(async () => {
      loading = requireActions(actions).loadSession('session-1');
      await flushPromises();
    });
    await loading;
    expect(connection).toMatchObject({
      status: 'connected',
      sessionId: 'session-1',
      runtimeStopped: false,
    });
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(2);
  });

  // 【補足】ユーザーがセッションを削除した（session_closed）場合、autoReconnect が true でも再接続ループを止めることを確認する。
  it('stops reconnect loop on session_closed (user deleted session) even when autoReconnect is true', async () => {
    // When the user deletes a running session, the server publishes
    // session_closed on SSE. The provider must NOT auto-reconnect and
    // create a new session — that would undo the user's delete action.
    // 日本語
    // ユーザーが実行中のセッションを削除すると、サーバーは SSE で session_closed を発行する。
    // プロバイダーは自動再接続して新しいセッションを作ってはならない — それはユーザーの削除操作を取り消すことになる。
    sdkMocks.workspaceProviders.mockResolvedValue(
      workspaceProvidersWithReasoningPreview(),
    );
    const session = createMockSession({
      context: vi.fn(async () => sessionContextWithModels('session-1')),
      events: async function* sessionClosedEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 1,
          v: 1,
          type: 'session_closed',
          data: { reason: 'client_close' },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);

    let connection: DaemonConnectionState | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });

    await act(async () => {
      await flushPromises();
    });
    // Give any potential reconnect timer a window to fire and
    // React state updates to flush.
    // 日本語
    // 再接続タイマーが発火しうる猶予と、React の状態更新が反映される猶予を与える。
    await act(async () => {
      await wait(100);
      await flushPromises();
    });
    await act(async () => {
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    // Connection should be disconnected with no sessionId.
    // 接続は sessionId なしの disconnected になっているべき。
    expect(connection?.status).toBe('disconnected');
    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.context).toBeUndefined();
    expect(connection?.reasoning).toBeUndefined();
    // The close must re-project models from the retained provider snapshot:
    // the attached context's models carry no reasoningPreview, so keeping
    // them would drop the welcome preview.
    // 日本語
    // クローズでは保持しているプロバイダースナップショットからモデルを再投影しなければならない:
    // attach 中の context のモデルには reasoningPreview がないので、それを残すとウェルカム画面のプレビューが消える。
    expect(connection?.models?.[0]?.reasoningPreview).toEqual({
      enabled: true,
      effort: 'xhigh',
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
    });
  });

  // 【補足】ストリーミング中に session_closed が届いたら、進行中のプロンプトを中断することを確認する。
  it('aborts in-flight prompt when session_closed arrives mid-stream', async () => {
    // Exercises the most complex new code path: session_closed with
    // reason 'client_close' arriving while a prompt is actively streaming.
    // Verifies the abort path fires, the prompt rejects, and no
    // auto-recreate happens.
    // 日本語
    // 新しいコードの中で最も複雑な経路を検証する: プロンプトがストリーミング中に、reason 'client_close' の session_closed が届く。
    // 中断経路が発火し、プロンプトが reject され、自動再作成が起きないことを確認する。
    const promptBlocked = createDeferred<void>();
    const session = createMockSession({
      submitPrompt: vi.fn(
        (_req: unknown, signal?: AbortSignal) =>
          new Promise<NonBlockingPromptAccepted>((_resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => reject(createAbortError()),
              {
                once: true,
              },
            );
            promptBlocked.resolve();
          }),
      ),
      events: async function* midStreamCloseEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        // Wait for the prompt to start, then yield session_closed
        // プロンプトの開始を待ってから session_closed を yield する
        await promptBlocked.promise;
        yield {
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              _meta: {
                goalState: {
                  v: 2,
                  activity: 'running',
                  goal: {
                    goalId: 'goal-before-close',
                    revision: 1,
                    objective: 'must disappear',
                    status: 'active',
                    evidenceCursor: { recordId: 'goal-record' },
                    turnCount: 0,
                    activeTimeMs: 0,
                    createdAt: 1,
                    updatedAt: 1,
                  },
                },
              },
            },
          },
        };
        yield {
          id: 2,
          v: 1,
          type: 'session_closed',
          data: { reason: 'client_close' },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);

    let actions: DaemonUiSessionActions | undefined;
    let connection: DaemonConnectionState | undefined;
    let promptStatus: string | undefined;
    function Harness() {
      actions = useDaemonActions();
      connection = useDaemonConnection();
      promptStatus = useDaemonPromptStatus();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });
    const providerActions = requireActions(actions);

    // Fire a prompt — it will block until abort
    // プロンプトを発行する — 中断されるまでブロックする
    let promptResult: Promise<unknown> | undefined;
    await act(async () => {
      promptResult = providerActions.sendPrompt('long task');
      await flushPromises();
    });

    // Wait for the session_closed event to arrive and be processed
    // session_closed イベントが届き処理されるのを待つ
    await act(async () => {
      await flushPromises();
    });
    await act(async () => {
      await wait(100);
      await flushPromises();
    });

    // The prompt should have been aborted
    // プロンプトは中断されているべき
    await expect(promptResult).resolves.toEqual({ stopReason: 'cancelled' });
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    expect(connection?.status).toBe('disconnected');
    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.goalState).toBeUndefined();
    // Teardown set promptStatus to 'idle' — without the explicit
    // setPromptStatus('idle') in the userDeletedSession block, this
    // would remain 'waiting' (sendPrompt's own handler is blocked
    // because sessionRef.current was cleared before the catch runs).
    // 日本語
    // 後始末で promptStatus が 'idle' に設定された — userDeletedSession ブロックで明示的に setPromptStatus('idle') しないと、
    // これは 'waiting' のままになる（catch が走る前に sessionRef.current がクリアされるため、sendPrompt 自身のハンドラは処理を進められない）。
    expect(promptStatus).toBe('idle');
  });

  // 【補足】epoch リセット後は、同じストリームの session_closed を消費せずに再ロードすることを確認する。
  it('reloads after epoch reset instead of consuming same-stream session_closed', async () => {
    const epochResetDelivered = createDeferred<void>();
    const reloaded = createDeferred<void>();
    const session = createMockSession({
      sessionId: 'session-epoch-closed-tail',
      events: async function* epochResetThenClose() {
        epochResetDelivered.resolve();
        yield {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'epoch_reset',
            lastDeliveredId: 50,
            earliestAvailableId: 1,
          },
        };
        yield {
          id: 1,
          v: 1,
          type: 'session_closed',
          data: { reason: 'client_close' },
        };
      },
    });
    const reloadedSession = createMockSession({
      sessionId: 'session-epoch-closed-tail',
      events: createPendingEvents(reloaded),
    });
    sdkMocks.sessions.push(session, reloadedSession);

    let connection: DaemonConnectionState | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: true,
      subagentTranscriptMode: 'summary',
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });

    await act(async () => {
      await epochResetDelivered.promise;
      await reloaded.promise;
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(2);
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      'session-epoch-closed-tail',
      {
        workspaceCwd: '/mock-workspace',
        timeoutMs: 70_000,
        liveReplayMode: 'summary',
        compactedReplayMode: 'summary',
      },
      expect.any(String),
    );
    expect(connection?.status).toBe('connected');
    expect(connection?.sessionId).toBe('session-epoch-closed-tail');
  });

  // 【補足】サーバー起因のクローズ（idle_timeout / last_client_detached）では再接続を止めないことを確認する。
  it.each(['idle_timeout', 'last_client_detached'] as const)(
    'does NOT stop reconnect on session_closed with reason "%s"',
    async (reason) => {
      const onReconnect = createDeferred<void>();
      let subscriptions = 0;
      // session_closed with idle_timeout or last_client_detached should
      // NOT prevent reconnection — these are server-initiated closes,
      // not user deletions. The provider should preserve the session
      // handle and attempt to resume on the next iteration.
      // 日本語
      // idle_timeout や last_client_detached の session_closed は再接続を妨げてはならない — これらはユーザーの削除ではなく
      // サーバー起因のクローズである。プロバイダーはセッションハンドルを保持し、次の反復で再開を試みるべき。
      const session = createMockSession({
        events: async function* nonClientCloseEvents(
          opts: { signal?: AbortSignal } = {},
        ) {
          if (subscriptions++ > 0) {
            onReconnect.resolve();
            await untilAborted(opts.signal);
            return;
          }
          yield {
            id: 1,
            v: 1,
            type: 'session_closed',
            data: { reason },
          };
        },
      });
      sdkMocks.sessions.push(session);

      let connection: DaemonConnectionState | undefined;
      function Harness() {
        connection = useDaemonConnection();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        autoReconnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });

      await act(async () => {
        await flushPromises();
      });
      await act(async () => {
        await onReconnect.promise;
        await flushPromises();
      });

      // Connection should still have the original sessionId — the
      // provider did NOT exit the loop, it preserved the session
      // for delta resume.
      // 日本語
      // 接続は元の sessionId を持ったままのはず — プロバイダーはループを抜けず、差分再開のためにセッションを保持した。
      expect(connection?.sessionId).toBe('session-1');
    },
  );

  // 【補足】reason フィールドのない session_closed では再接続を止めないことを確認する（古いデーモン対策）。
  it('does NOT stop reconnect on session_closed without reason field', async () => {
    // Defensive: if the server sends session_closed without a reason
    // field (older daemon versions), treat it as non-client_close and
    // let the normal reconnect path handle it.
    // 日本語
    // 防御的処理: サーバーが reason フィールドなしの session_closed を送ってきた場合（古いデーモン）、
    // client_close 以外として扱い、通常の再接続経路に任せる。
    const onReconnect = createDeferred<void>();
    let subscriptions = 0;
    const session = createMockSession({
      events: async function* noReasonEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        if (subscriptions++ > 0) {
          onReconnect.resolve();
          await untilAborted(opts.signal);
          return;
        }
        yield {
          id: 1,
          v: 1,
          type: 'session_closed',
          data: {},
        };
      },
    });
    sdkMocks.sessions.push(session);

    let connection: DaemonConnectionState | undefined;
    function Harness() {
      connection = useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: true,
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 1,
    });

    await act(async () => {
      await flushPromises();
    });
    await act(async () => {
      await onReconnect.promise;
      await flushPromises();
    });

    // Session preserved — not treated as user deletion.
    // セッションは保持される — ユーザーによる削除としては扱われない。
    expect(connection?.sessionId).toBe('session-1');
  });

  // 【補足】stream_error を connection カテゴリの通知へ振り分けることを確認する。
  it('routes stream_error to notices with connection category', async () => {
    const session = createMockSession({
      events: async function* streamErrorEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 11,
          v: 1,
          type: 'stream_error',
          data: {
            message: 'Upstream provider disconnected',
          },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks.some((b) => b.kind === 'error')).toBe(false);
    expect(notices).toMatchObject([
      {
        category: 'connection',
        code: 'daemon.stream_error',
      },
    ]);
  });

  // 【補足】model_switch_failed（モデル切り替え失敗）を user_action カテゴリの通知へ振り分けることを確認する。
  it('routes model_switch_failed to notices with user_action category', async () => {
    const session = createMockSession({
      events: async function* modelSwitchFailedEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 11,
          v: 1,
          type: 'model_switch_failed',
          data: {
            message: 'Model not found',
          },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks.some((b) => b.kind === 'error')).toBe(false);
    expect(notices).toMatchObject([
      {
        category: 'user_action',
        operation: 'switch_model',
        code: 'daemon.switch_model.failed',
      },
    ]);
  });

  // 【補足】turn_error は通知に回さず transcript に残すことを確認する。
  it('keeps turn_error in transcript instead of routing to notices', async () => {
    const session = createMockSession({
      events: async function* turnErrorEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 11,
          v: 1,
          type: 'turn_error',
          data: {
            promptId: 'prompt-1',
            message: 'API rate limit exceeded',
          },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    // turn_error should stay in transcript as an error block
    // turn_error はエラーブロックとして transcript に残るべき
    expect(blocks).toMatchObject([
      {
        kind: 'error',
        text: 'API rate limit exceeded',
        source: 'turn_error',
      },
    ]);
    // Should not create a notice
    // 通知は作られないはず
    expect(notices).toEqual([]);
  });

  // 【補足】client_evicted（クライアントの追い出し）を connection カテゴリの通知へ振り分けることを確認する。
  it('routes client_evicted to notices with connection category', async () => {
    const session = createMockSession({
      events: async function* clientEvictedEvents(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield {
          id: 11,
          v: 1,
          type: 'client_evicted',
          data: {
            reason: 'Another client connected',
          },
        };
        if (opts.signal?.aborted) return;
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      autoReconnect: false,
    });
    await act(async () => {
      await flushPromises();
    });

    expect(blocks.some((b) => b.kind === 'error')).toBe(false);
    expect(notices).toMatchObject([
      {
        category: 'connection',
        code: 'daemon.client_evicted',
      },
    ]);
  });

  // 【補足】サーバーが履歴ページングを宣言していなければ、ページングを無効のままにすることを確認する。
  it('keeps history pagination disabled when the server does not advertise it', async () => {
    const session = createMockSession({
      sessionId: 'session-history-unsupported',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [
          {
            id: 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'complete history' },
                _meta: { 'qwen.session.recordId': 'record-1' },
              },
            },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });

    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      session.sessionId,
      { workspaceCwd: '/mock-workspace', timeoutMs: 70_000 },
      expect.any(String),
    );
    expect(history?.hasMore).toBe(false);
    await act(async () => history?.loadMore());
    expect(sdkMocks.getSessionTranscriptPage).not.toHaveBeenCalled();
  });

  // 【補足】最初の replay レコードを起点に、より古い transcript ページを先頭に追加することを確認する。
  it('prepends an older transcript page from the first replay record', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (
      id: number,
      text: string,
      recordId?: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          ...(recordId ? { _meta: { 'qwen.session.recordId': recordId } } : {}),
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-history-page',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [replayEvent(2, 'recent prompt', 'record-2')],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [replayEvent(1, 'older prompt')],
      hasMore: false,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledWith(
      expect.anything(),
      session.sessionId,
      {
        workspaceCwd: '/mock-workspace',
        historyPageSize: 25,
        timeoutMs: 70_000,
      },
      expect.any(String),
    );
    expect(history?.hasMore).toBe(true);
    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });

    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledWith(
      session.sessionId,
      {
        beforeRecordId: 'record-2',
        limit: 25,
        clientId: session.clientId,
      },
    );
    expect(
      blocks.map((block) => ('text' in block ? block.text : undefined)),
    ).toEqual(['older prompt', 'recent prompt']);
    expect(history?.hasMore).toBe(false);
  });

  // 【補足】先頭に追加した履歴ページを、保持バイト数の見積もりに加算することを確認する。
  it('counts prepended history pages against the retention byte estimate', async () => {
    // Pagination prepends blocks carrying raw tool payloads; the running
    // retained-bytes estimate must grow with them or later live growth trims
    // against an undercounted counter and exceeds the retention budget.
    // 日本語
    // ページングで先頭に追加されるブロックはツールの生ペイロードを含む。保持バイト数の見積もりもそれに合わせて
    // 増えなければならない。そうしないと、後のライブ増加による切り詰めが過小な見積もりを基準にして、保持予算を超えてしまう。
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (
      id: number,
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          _meta: { 'qwen.session.recordId': recordId },
        },
      },
    });
    const toolEvent = (
      id: number,
      toolCallId: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId,
          title: `Tool ${toolCallId}`,
          status: 'completed',
          rawInput: { payload: 'P'.repeat(100_000) },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-history-bytes',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [replayEvent(2, 'recent prompt', 'record-2')],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [
        toolEvent(0, 'tool-older-0', 'record-0'),
        toolEvent(1, 'tool-older-1', 'record-1'),
      ],
      hasMore: false,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let retainedBytes = 0;

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      retainedBytes = useDaemonTranscriptState().retainedBytes;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    const retainedBefore = retainedBytes;
    expect(retainedBefore).toBeGreaterThan(0);

    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });

    expect(blocks).toHaveLength(3);
    const expected = blocks.reduce(
      (total, block) => total + estimateDaemonTranscriptBlockBytes(block),
      0,
    );
    expect(retainedBytes).toBeGreaterThan(retainedBefore);
    expect(retainedBytes).toBe(expected);
  });

  // 【補足】保持バイト予算を超えてしまう履歴ページは拒否することを確認する。
  it('rejects a history page that would overflow the retention byte budget', async () => {
    // Pagination admission must be byte-budget-aware, not just block-count
    // aware: merging a page that pushes the retained estimate over the
    // budget leaves it over budget while the session is idle, and the next
    // live trim evicts the freshly prepended oldest records, which the
    // exclusive pagination anchor can never re-fetch — a permanent silent
    // gap. The whole page is rejected atomically instead, mirroring the
    // block-cap rejection.
    // 日本語
    // ページングの受け入れはブロック数だけでなくバイト予算も考慮しなければならない: 保持見積もりを予算超えに押し上げる
    // ページを統合すると、セッションがアイドルの間ずっと予算超過のままになり、次のライブの切り詰めで先頭に追加したばかりの
    // 最も古いレコードが追い出される。それらは排他的なページングアンカーでは二度と取得できない — 永続的な無言の欠落になる。
    // 代わりにブロック上限による拒否と同様、ページ全体をまとめて（atomic に）拒否する。
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (
      id: number,
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          _meta: { 'qwen.session.recordId': recordId },
        },
      },
    });
    // ~10 MB estimated per block; 14 of them cross the default 128 MiB
    // retention budget, so admitting the page would overflow it.
    // 日本語
    // 1 ブロックあたり約 10 MB と見積もられ、14 個で既定の 128 MiB 保持予算を超えるので、このページを受け入れると予算超過になる。
    const heavyToolEvent = (id: number, index: number): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: `tool-${index}`,
          title: `Tool ${index}`,
          status: 'completed',
          rawInput: { payload: `page-${index}-` + 'A'.repeat(5_000_000) },
          _meta: {
            'qwen.session.recordId': `record-${index}`,
            qwenTranscript: { sourceRecordIds: [`record-${index}`] },
          },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-history-heavy-page',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [replayEvent(20, 'recent prompt', 'record-recent')],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: Array.from({ length: 14 }, (_, index) =>
        heavyToolEvent(index + 1, index),
      ),
      hasMore: true,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let retainedBytes = 0;

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      retainedBytes = useDaemonTranscriptState().retainedBytes;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    const retainedBefore = retainedBytes;
    expect(retainedBefore).toBeGreaterThan(0);
    // The page alone (~140 MB estimated) exceeds the whole 128 MiB byte
    // budget, so it can never be admitted in any occupancy state — a
    // terminal pagination failure rather than a re-openable capacity latch
    // (which would re-offer the same doomed page on every trim and hide
    // everything older than it).
    // 日本語
    // ページ単体（約 140 MB と見積もり）が 128 MiB のバイト予算全体を超えるので、どの占有状態でも受け入れられない —
    // 再び開きうる容量ラッチ（latch）ではなく、終端的なページング失敗とする（ラッチだと切り詰めのたびに同じ見込みのない
    // ページを再提示し、それより古いものをすべて隠してしまう）。
    await act(async () => {
      await expect(history?.loadMore()).rejects.toThrow(
        'Earlier history page exceeds the transcript retention window',
      );
      await flushPromises();
    });

    // Nothing from the page merges, the byte counter is untouched, and the
    // failure latches as a terminal pagination error.
    // 日本語
    // ページの内容は何も統合されず、バイトカウンターも変わらず、失敗は終端的なページングエラーとしてラッチされる。
    expect(blocks.filter((block) => block.kind === 'tool')).toHaveLength(0);
    expect(blocks).toHaveLength(1);
    expect(retainedBytes).toBe(retainedBefore);
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: false,
      paginationError: true,
    });
  });

  // 【補足】重なりのある履歴ページ内のキャンセルマーカーを統合することを確認する。
  it.each([true, false])(
    'merges cancellation markers in overlapping history pages (timed: %s)',
    async (timed) => {
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: ['session_transcript_pagination'],
      });
      const cancelled = (promptId: string, recordId: string): DaemonEvent => ({
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '' },
            _meta: {
              'qwen.session.recordId': recordId,
              qwenTranscript: { sourceRecordIds: [recordId] },
              promptCancelled: {
                promptId,
                cancelledAt: 12000,
                elapsedMs: 11000,
              },
            },
          },
        },
      });
      const session = createMockSession({
        sessionId: 'session-cancellation-history-dedup',
        historyHasMore: true,
        replaySnapshot: {
          compactedReplay: [
            {
              v: 1,
              type: 'history_truncated',
              data: { recordId: 'newer-anchor', fullTranscriptAvailable: true },
            },
          ],
          liveJournal: [
            {
              v: 1,
              type: timed ? 'turn_complete' : 'prompt_cancelled',
              promptId: 'current-cancel',
              data: {
                promptId: 'current-cancel',
                stopReason: 'cancelled',
                ...(timed
                  ? {
                      promptCancelled: { cancelledAt: 12000, elapsedMs: 11000 },
                    }
                  : {}),
              },
            },
          ],
        },
      });
      sdkMocks.sessions.push(session);
      sdkMocks.getSessionTranscriptPage.mockResolvedValue({
        v: 1,
        sessionId: session.sessionId,
        events: [
          cancelled('older-cancel', 'older-record'),
          cancelled('current-cancel', 'current-record'),
        ],
        hasMore: false,
      });
      let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      let retainedBytes = 0;
      function Harness() {
        history = useDaemonTranscriptHistory();
        blocks = useDaemonTranscriptBlocks();
        retainedBytes = useDaemonTranscriptState().retainedBytes;
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        historyPageSize: 25,
      });
      const live = blocks.find((block) => block.kind === 'prompt_cancelled');
      expect(live).toMatchObject({
        promptId: 'current-cancel',
        ...(timed ? { elapsedMs: 11000 } : {}),
      });
      if (!timed) expect(live).not.toHaveProperty('elapsedMs');
      await act(async () => {
        await history?.loadMore();
        await flushPromises();
      });
      const cancellations = blocks.filter(
        (block) => block.kind === 'prompt_cancelled',
      );
      expect(cancellations.map((block) => block.promptId)).toEqual([
        'older-cancel',
        'current-cancel',
      ]);
      expect(cancellations[1]).toMatchObject({
        id: live?.id,
        elapsedMs: 11000,
        serverTimestamp: 12000,
        sourceRecordIds: ['current-record'],
      });
      expect(retainedBytes).toBe(
        blocks.reduce(
          (total, block) => total + estimateDaemonTranscriptBlockBytes(block),
          0,
        ),
      );
    },
  );

  // 【補足】既に表示中のレコードを含む取得済み transcript イベントを捨てる（重複表示しない）ことを確認する。
  it('drops fetched transcript events whose records are already displayed', async () => {
    // The pagination anchor can sit inside the retained window (e.g. the
    // daemon's transcript backfill for a live-journal overflow returns the
    // latest recordId), so a fetched page may include records the client
    // already shows. prepend must dedup by sourceRecordId or those records
    // render twice.
    // 日本語
    // ページングのアンカーは保持範囲の内側にあることがある（例: live-journal あふれに対するデーモンの transcript 補完が
    // 最新の recordId を返す）ので、取得したページにクライアントが既に表示しているレコードが含まれうる。
    // prepend は sourceRecordId で重複排除しなければならず、そうしないとそれらのレコードが 2 回描画される。
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (
      id: number,
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-history-dedup',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [replayEvent(3, 'displayed prompt', 'record-2')],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    // The page overlaps the retained window: 'record-2' is already
    // displayed; only 'record-1' is genuinely older.
    // 日本語
    // ページは保持範囲と重なっている: 'record-2' は既に表示されており、本当に古いのは 'record-1' だけ。
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [
        replayEvent(1, 'older prompt', 'record-1'),
        replayEvent(2, 'displayed prompt', 'record-2'),
      ],
      hasMore: false,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });

    // 'record-2' is NOT duplicated; only the genuinely older 'record-1'
    // is prepended.
    // 日本語
    // 'record-2' は重複せず、本当に古い 'record-1' だけが先頭に追加される。
    expect(
      blocks.map((block) => ('text' in block ? block.text : undefined)),
    ).toEqual(['older prompt', 'displayed prompt']);
  });

  // 【補足】一時的な transcript ページ取得の失敗は、再試行可能なままにすることを確認する。
  it('keeps transient transcript page failures retryable', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (id: number, text: string): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          _meta: { 'qwen.session.recordId': `record-${id}` },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-retry-history-page',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [replayEvent(2, 'recent prompt')],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage
      .mockRejectedValueOnce(new Error('temporary network failure'))
      .mockResolvedValueOnce({
        v: 1,
        sessionId: session.sessionId,
        events: [replayEvent(1, 'older prompt')],
        hasMore: false,
      });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await expect(history?.loadMore()).rejects.toThrow(
        'temporary network failure',
      );
      await flushPromises();
    });
    expect(history?.hasMore).toBe(true);

    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });

    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(2);
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenNthCalledWith(
      1,
      session.sessionId,
      {
        beforeRecordId: 'record-2',
        limit: 25,
        clientId: session.clientId,
      },
    );
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenNthCalledWith(
      2,
      session.sessionId,
      {
        beforeRecordId: 'record-2',
        limit: 25,
        clientId: session.clientId,
      },
    );
    expect(
      blocks.map((block) => ('text' in block ? block.text : undefined)),
    ).toEqual(['older prompt', 'recent prompt']);
    expect(history?.hasMore).toBe(false);
  });

  // 【補足】再試行不能な transcript ページ取得の失敗はラッチ（固定）することを確認する。
  it('latches a non-retryable transcript page failure', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (id: number, text: string): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          _meta: { 'qwen.session.recordId': `record-${id}` },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-forbidden-history-page',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [replayEvent(2, 'recent prompt')],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockRejectedValue(
      new DaemonHttpError(403, undefined, 'Forbidden'),
    );
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    function Harness() {
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await expect(history?.loadMore()).rejects.toThrow('Forbidden');
      await flushPromises();
    });

    expect(history?.paginationError).toBe(true);
    expect(history?.hasMore).toBe(false);

    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(1);
  });

  // 【補足】loadMore を強制実行した場合は、ラッチされたページング失敗でも再試行することを確認する。
  it('retries a latched pagination failure when loadMore is forced', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (id: number, text: string): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          _meta: { 'qwen.session.recordId': `record-${id}` },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-retried-history-page',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [replayEvent(2, 'recent prompt')],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage
      .mockRejectedValueOnce(new DaemonHttpError(403, undefined, 'Forbidden'))
      .mockResolvedValueOnce({
        v: 1,
        sessionId: session.sessionId,
        events: [replayEvent(1, 'older prompt')],
        hasMore: false,
      });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    function Harness() {
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await expect(history?.loadMore()).rejects.toThrow('Forbidden');
      await flushPromises();
    });
    expect(history?.paginationError).toBe(true);
    expect(history?.hasMore).toBe(false);

    await act(async () => {
      await history?.loadMore({ force: true });
      await flushPromises();
    });

    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(2);
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenNthCalledWith(
      2,
      session.sessionId,
      {
        beforeRecordId: 'record-2',
        limit: 25,
        clientId: session.clientId,
      },
    );
    expect(history?.paginationError).toBe(false);
    expect(history?.hasMore).toBe(false);
  });

  // 【補足】古いページ内の壊れたイベントを読み飛ばし、レコード境界で次へ進むことを確認する。
  it('skips malformed older-page events and advances by record boundary', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (id: number, text: string): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          _meta: { 'qwen.session.recordId': `record-${id}` },
        },
      },
    });
    const malformedEvent = {
      id: 1,
      v: 1,
      type: 'session_update',
    } as DaemonEvent;
    Object.defineProperty(malformedEvent, 'data', {
      get() {
        throw new Error('malformed history event');
      },
    });
    const session = createMockSession({
      sessionId: 'session-malformed-history-page',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [replayEvent(3, 'recent prompt')],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage
      .mockResolvedValueOnce({
        v: 1,
        sessionId: session.sessionId,
        events: [malformedEvent, replayEvent(2, 'older prompt')],
        nextCursor: 'next-page',
        hasMore: true,
      })
      .mockResolvedValueOnce({
        v: 1,
        sessionId: session.sessionId,
        events: [replayEvent(1, 'oldest prompt')],
        hasMore: false,
      });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });

    expect(history?.hasMore).toBe(true);
    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });

    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(2);
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenNthCalledWith(
      2,
      session.sessionId,
      {
        beforeRecordId: 'record-2',
        limit: 25,
        clientId: session.clientId,
      },
    );
    expect(
      blocks.map((block) => ('text' in block ? block.text : undefined)),
    ).toEqual(['oldest prompt', 'older prompt', 'recent prompt']);
    expect(history?.hasMore).toBe(false);
    expect(notices).toContainEqual(
      expect.objectContaining({
        code: 'daemon.replay_event_malformed',
        message: 'Skipped malformed history event',
        debugMessage: 'malformed history event',
      }),
    );
  });

  // 【補足】ページにレコード境界がない場合は、サーバーのカーソルにフォールバックすることを確認する。
  it('falls back to the server cursor when a page has no record boundary', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (
      id: number,
      text: string,
      recordId?: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          ...(recordId ? { _meta: { 'qwen.session.recordId': recordId } } : {}),
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-history-cursor-fallback',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [replayEvent(3, 'recent prompt', 'recent-record')],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage
      .mockResolvedValueOnce({
        v: 1,
        sessionId: session.sessionId,
        events: [replayEvent(2, 'older prompt')],
        nextCursor: 'next-page',
        hasMore: true,
      })
      .mockResolvedValueOnce({
        v: 1,
        sessionId: session.sessionId,
        events: [replayEvent(1, 'oldest prompt')],
        hasMore: false,
      });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await history?.loadMore();
      await history?.loadMore();
      await flushPromises();
    });

    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenNthCalledWith(
      2,
      session.sessionId,
      {
        cursor: 'next-page',
        limit: 25,
        clientId: session.clientId,
      },
    );
  });

  // 【補足】部分的（partial）な古いページは、transcript を変えずに報告することを確認する。
  it('reports a partial older page without changing the transcript', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (
      id: number,
      text: string,
      recordId?: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          ...(recordId ? { _meta: { 'qwen.session.recordId': recordId } } : {}),
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-partial-history-page',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [replayEvent(2, 'recent prompt', 'record-2')],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [replayEvent(1, 'partial older prompt')],
      hasMore: false,
      partial: true,
      replayError: 'Replay conversion failed for this page',
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let notices: readonly DaemonSessionNotice[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      notices = useDaemonSessionNotices().notices;
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });
    await act(async () => {
      await expect(history?.loadMore()).rejects.toThrow(
        'Replay conversion failed for this page',
      );
      await flushPromises();
    });

    expect(
      blocks.map((block) => ('text' in block ? block.text : undefined)),
    ).toEqual(['recent prompt']);
    expect(history?.hasMore).toBe(false);
    expect(history?.paginationError).toBe(true);
    expect(notices.at(-1)).toBeUndefined();
  });

  // 【補足】replay された Mod ログの容量（件数/バイト）を取り戻しながら、古いレコードの読み込みを続けられることを確認する。
  it.each(['count', 'bytes'])(
    'keeps loading older records by reclaiming replayed Mod log %s capacity',
    async (limit) => {
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: ['session_transcript_pagination'],
      });
      const sessionId = 'session-paged-with-mod-logs';
      const modLogText = (id: number) => `log ${id} while generating an answer`;
      const compactedReplay: DaemonEvent[] = [
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Recent answer' },
            _meta: {
              'qwen.session.recordId': 'record-1',
              qwenTranscript: { sourceRecordIds: ['record-1'] },
            },
          },
        },
        ...[1, 2, 3].map(
          (id): DaemonEvent => ({
            v: 1,
            id,
            type: 'mod_log',
            data: { sessionId, plugin: 'mod', text: modLogText(id) },
          }),
        ),
      ];
      const replayStore = createDaemonTranscriptStore();
      replayStore.dispatch(
        compactedReplay.flatMap((event) => normalizeDaemonEvent(event)),
      );
      const replay = replayStore.getSnapshot();
      const byteCap =
        replay.retainedBytes -
        estimateDaemonTranscriptBlockBytes(replay.blocks[1]!);
      const session = createMockSession({
        sessionId,
        historyHasMore: true,
        lastEventId: 3,
        replaySnapshot: { compactedReplay, liveJournal: [] },
      });
      sdkMocks.sessions.push(session);
      const page = (recordId: string, content: string, hasMore: boolean) => ({
        v: 1,
        sessionId,
        events: [
          {
            v: 1,
            type: 'session_update',
            data: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: content },
              _meta: {
                'qwen.session.recordId': recordId,
                qwenTranscript: { sourceRecordIds: [recordId] },
              },
            },
          },
        ],
        hasMore,
      });
      sdkMocks.getSessionTranscriptPage
        .mockResolvedValueOnce(page('record-0', 'Older prompt', true))
        .mockResolvedValueOnce(page('record-before', 'Oldest prompt', false));
      let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
      let state: ReturnType<typeof useDaemonTranscriptState> | undefined;

      function Harness() {
        history = useDaemonTranscriptHistory();
        state = useDaemonTranscriptState();
        return null;
      }

      await renderWithProvider(<Harness />, {
        autoConnect: true,
        historyPageSize: 25,
        maxBlocks: limit === 'count' ? 3 : 8,
        maxRetainedBytes: limit === 'bytes' ? byteCap : undefined,
      });

      expect(state?.blocks).toMatchObject([
        { kind: 'assistant', text: 'Recent answer' },
        { kind: 'status', text: `[Mod mod] ${modLogText(2)}` },
        { kind: 'status', text: `[Mod mod] ${modLogText(3)}` },
      ]);
      if (limit === 'bytes') expect(state?.retainedBytes).toBe(byteCap);
      expect(history).toMatchObject({ hasMore: true, capacityReached: false });

      await act(async () => {
        await history?.loadMore();
        await flushPromises();
      });
      expect(sdkMocks.getSessionTranscriptPage).toHaveBeenNthCalledWith(
        1,
        sessionId,
        { beforeRecordId: 'record-1', limit: 25, clientId: session.clientId },
      );
      expect(state?.blocks).toMatchObject([
        { kind: 'user', text: 'Older prompt' },
        { kind: 'assistant', text: 'Recent answer' },
        { kind: 'status', text: `[Mod mod] ${modLogText(3)}` },
      ]);
      expect(history).toMatchObject({ hasMore: true, capacityReached: false });

      await act(async () => {
        await history?.loadMore();
        await flushPromises();
      });
      expect(sdkMocks.getSessionTranscriptPage).toHaveBeenNthCalledWith(
        2,
        sessionId,
        { beforeRecordId: 'record-0', limit: 25, clientId: session.clientId },
      );
      expect(state?.blocks).toMatchObject([
        { kind: 'user', text: 'Oldest prompt' },
        { kind: 'user', text: 'Older prompt' },
        { kind: 'assistant', text: 'Recent answer' },
      ]);
      expect(state!.blockIndexById).toEqual(
        Object.fromEntries(
          state!.blocks.map((block, index) => [block.id, index]),
        ),
      );
      expect(state!.retainedBytes).toBe(
        state!.blocks.reduce(
          (total, block) => total + estimateDaemonTranscriptBlockBytes(block),
          0,
        ),
      );
      expect(state?.lastEventId).toBe(3);
      expect(history?.hasMore).toBe(false);
    },
  );

  // 【補足】大きすぎる初回 replay をブロック上限まで切り詰め、古い履歴のページングのアンカーを付け替えることを確認する。
  it('trims an oversized initial replay to the block cap and re-anchors older pagination', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const event = (
      id: number,
      kind: 'user_message_chunk' | 'agent_message_chunk',
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-oversized-initial-page',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [
          event(1, 'user_message_chunk', 'recent prompt', 'record-1'),
          event(2, 'agent_message_chunk', 'recent answer', 'record-2'),
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [],
      hasMore: false,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
      maxBlocks: 1,
    });

    // The rebuild keeps the most recent blocks within the cap instead of
    // ratcheting the cap up to the replay size (which retained unbounded
    // history and exhausted renderer memory on busy sessions). The trim is
    // surfaced via capacityReached, and the anchor re-bases to the oldest
    // RETAINED record: the pre-trim anchor (record-1) was evicted, and an
    // exclusive anchor pointing at it could never re-fetch the trimmed
    // stretch.
    // 日本語
    // 再構築は、上限を replay の大きさまで引き上げる（無制限に履歴を保持し、忙しいセッションでレンダラーのメモリを
    // 使い果たしていた）のではなく、上限内で最新のブロックを残す。切り詰めは capacityReached で知らされ、アンカーは
    // 最も古い「保持された」レコードに付け替えられる: 切り詰め前のアンカー（record-1）は追い出されており、
    // それを指す排他アンカーでは切り詰められた範囲を二度と取得できない。
    expect(blocks).toMatchObject([
      { kind: 'assistant', text: 'recent answer' },
    ]);
    expect(history).toMatchObject({
      hasMore: true,
      loading: false,
      capacityReached: true,
    });
    expect(sdkMocks.getSessionTranscriptPage).not.toHaveBeenCalled();

    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledWith(
      session.sessionId,
      {
        beforeRecordId: 'record-2',
        limit: 25,
        clientId: session.clientId,
      },
    );
  });

  // 【補足】ライブセッションの再構築で件数による切り詰めが起きたら、容量到達を通知しアンカーを付け替えることを確認する。
  it('surfaces capacity and re-anchors pagination when the rebuild count-trims a live session', async () => {
    // Count corner: live (non-restored) sessions report historyHasMore=false,
    // so the capacity latch must not be gated on it — the trimmed stretch is
    // persisted daemon-side and fetchable through pagination. Pre-fix the
    // trim stayed silent (no indicator, no load-older affordance) and the
    // anchor pointed inside the trimmed span.
    // 日本語
    // 件数のコーナーケース: ライブ（復元ではない）セッションは historyHasMore=false を報告するので、容量ラッチは
    // それを条件にしてはならない — 切り詰められた範囲はデーモン側に永続化されており、ページングで取得できる。
    // 修正前は切り詰めが無言で起き（表示も「古いものを読み込む」操作もない）、アンカーは切り詰め範囲の内側を指していた。
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const event = (
      id: number,
      kind: 'user_message_chunk' | 'agent_message_chunk',
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-rebuild-count-trim',
      // historyHasMore stays at its false default: live session shape.
      // historyHasMore は既定値 false のまま: ライブセッションの形。
      replaySnapshot: {
        compactedReplay: [
          event(1, 'user_message_chunk', 'turn one prompt', 'record-1'),
          event(2, 'agent_message_chunk', 'turn one answer', 'record-2'),
          event(3, 'user_message_chunk', 'turn two prompt', 'record-3'),
          event(4, 'agent_message_chunk', 'turn two answer', 'record-4'),
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [event(0, 'user_message_chunk', 'older prompt', 'record-0')],
      hasMore: false,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
      maxBlocks: 2,
    });

    expect(blocks).toMatchObject([
      { kind: 'user', text: 'turn two prompt' },
      { kind: 'assistant', text: 'turn two answer' },
    ]);
    expect(history).toMatchObject({
      hasMore: true,
      loading: false,
      capacityReached: true,
    });

    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });
    // Anchored at the oldest RETAINED record, not the evicted pre-trim one
    // (record-1): pagination is exclusive of the anchor. The page does not
    // fit the saturated window, so the atomic rejection re-latches.
    // 日本語
    // 追い出された切り詰め前のもの（record-1）ではなく、最も古い「保持された」レコードをアンカーにする: ページングはアンカーを含まない（exclusive）。
    // ページは飽和した範囲に収まらないので、atomic な拒否が再びラッチする。
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledWith(
      session.sessionId,
      {
        beforeRecordId: 'record-3',
        limit: 25,
        clientId: session.clientId,
      },
    );
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: true,
    });
  });

  // 【補足】再構築でバイト予算による切り詰めが起きた場合も、容量到達を通知しアンカーを付け替えることを確認する。
  it('surfaces capacity and re-anchors when the rebuild trims on the byte budget', async () => {
    // Byte corner: the rebuild store runs under the default 128 MiB budget.
    // Two heavy replay blocks cross it INSIDE the block cap, so a
    // count-only saturation check never fires; the eviction is observable
    // only through the truncation listener.
    // 日本語
    // バイト数のコーナーケース: 再構築用のストアは既定の 128 MiB 予算で動く。重い replay ブロック 2 つがブロック上限「内」で
    // 予算を超えるので、件数だけの飽和チェックは発火しない。追い出しは切り詰めリスナー（truncation listener）経由でしか観測できない。
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    // ~90 MB estimated per block; the second crosses the 128 MiB budget.
    // 1 ブロックあたり約 90 MB と見積もられ、2 つ目で 128 MiB 予算を超える。
    const heavyToolEvent = (id: number, recordId: string): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: recordId,
          title: `Heavy ${recordId}`,
          status: 'completed',
          rawInput: { payload: 'A'.repeat(45_000_000) },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-rebuild-byte-trim',
      replaySnapshot: {
        compactedReplay: [
          heavyToolEvent(1, 'record-heavy-0'),
          heavyToolEvent(2, 'record-heavy-1'),
          {
            id: 3,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'recent prompt' },
                _meta: { 'qwen.session.recordId': 'record-recent' },
              },
            },
          },
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [],
      hasMore: false,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
    });

    // The oldest heavy block was evicted mid-rebuild while the block count
    // stayed far below the cap...
    // 日本語
    // 最も古い重いブロックは再構築中に追い出されたが、ブロック数は上限よりずっと少ないまま...
    expect(blocks.filter((block) => block.kind === 'tool')).toHaveLength(1);
    expect(blocks).toMatchObject([
      { kind: 'tool' },
      { kind: 'user', text: 'recent prompt' },
    ]);
    // ...and the trim surfaced with the anchor re-based to the oldest
    // retained record.
    // 日本語
    // ...そして切り詰めが通知され、アンカーは最も古い保持レコードに付け替えられた。
    expect(history).toMatchObject({
      hasMore: true,
      loading: false,
      capacityReached: true,
    });

    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledWith(
      session.sessionId,
      {
        beforeRecordId: 'record-heavy-1',
        limit: 25,
        clientId: session.clientId,
      },
    );
  });

  // 【補足】権威ある巻き戻し（rewind）の後、拒否された履歴ページを再び開けることを確認する（同じアンカー/古い前半部分/Mod ログありの各ケース）。
  it.each([
    'same anchor',
    'older prefix',
    'same anchor with Mod logs',
  ] as const)(
    'reopens a rejected history page after authoritative rewind with %s',
    async (replacement) => {
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/mock-workspace',
        features: ['session_transcript_pagination'],
      });
      const chunk = (
        id: number,
        kind: 'user_message_chunk' | 'agent_message_chunk',
        recordId: string,
      ): DaemonEvent => ({
        v: 1,
        id,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: kind,
            content: { type: 'text', text: recordId },
            _meta: {
              'qwen.session.recordId': recordId,
              qwenTranscript: { sourceRecordIds: [recordId] },
            },
          },
        },
      });
      const turn = (id: number, name: string) => [
        chunk(id, 'user_message_chunk', `${name}-user`),
        chunk(id + 1, 'agent_message_chunk', `${name}-answer`),
      ];
      const sessionId = 'rewind-capacity';
      const withModLogs = replacement === 'same anchor with Mod logs';
      const modLogs = (firstId: number): DaemonEvent[] =>
        withModLogs
          ? ['first', 'second'].map((text, index) => ({
              v: 1,
              id: firstId + index,
              type: 'mod_log',
              data: { sessionId, plugin: 'mod', text },
            }))
          : [];
      const rewind = createDeferred<void>();
      const prefixName = replacement === 'older prefix' ? 'earlier' : 'root';
      const prefix = [...turn(50, prefixName), ...modLogs(52)];
      const session = createMockSession({
        sessionId,
        historyHasMore: true,
        replaySnapshot: {
          compactedReplay: [
            ...turn(1, 'root'),
            ...modLogs(3),
            ...turn(5, 'target'),
          ],
          liveJournal: [],
        },
        async *events(opts) {
          await rewind.promise;
          yield {
            v: 1,
            id: 100,
            type: 'session_rewound',
            data: {
              sessionId,
              promptId: 'native-target',
              targetTurnIndex: 1,
              filesChanged: [],
              filesFailed: [],
              replay: prefix,
            },
          };
          yield* createIdleEvents()(opts);
        },
      });
      sdkMocks.sessions.push(session);
      sdkMocks.getSessionTranscriptPage.mockResolvedValue({
        v: 1,
        sessionId: session.sessionId,
        events: turn(10, 'older-page'),
        hasMore: false,
      });
      let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
      let blocks: readonly DaemonTranscriptBlock[] = [];
      function Harness() {
        history = useDaemonTranscriptHistory();
        blocks = useDaemonTranscriptBlocks();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        historyPageSize: 2,
        maxBlocks: 5,
      });
      await act(async () => {
        await history?.loadMore();
        await flushPromises();
      });
      expect(history).toMatchObject({ capacityReached: true, hasMore: false });
      expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(1);
      await act(async () => {
        rewind.resolve();
        await flushTranscriptDispatch();
      });
      expect(blocks.map((block) => block.sourceRecordIds?.[0])).toEqual([
        `${prefixName}-user`,
        `${prefixName}-answer`,
        ...(withModLogs ? [undefined, undefined] : []),
      ]);
      expect(history).toMatchObject({ capacityReached: false, hasMore: true });
      await act(async () => {
        await history?.loadMore();
        await flushPromises();
      });
      expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(2);
      expect(sdkMocks.getSessionTranscriptPage.mock.calls[1]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ beforeRecordId: `${prefixName}-user` }),
        ]),
      );
      expect(blocks.map((block) => block.sourceRecordIds?.[0])).toEqual([
        'older-page-user',
        'older-page-answer',
        `${prefixName}-user`,
        `${prefixName}-answer`,
        ...(withModLogs ? [undefined] : []),
      ]);
    },
  );

  // 【補足】巻き戻しの再構築で範囲が空いたら、容量ラッチを再び開くことを確認する。
  it('re-opens the capacity latch after a rewind rebuild frees the window', async () => {
    // A rewind rebuild frees retention capacity, which must re-open the
    // capacity latch so the surviving prefix stays pageable. The latch's ref
    // fields (`capacityReached` / `hasMore` / `rejectedPage`) flip
    // synchronously and the React state publish follows on the same drain; a
    // regression that keeps the latch closed across a rewind — e.g. dropping
    // the truncation reconciliation on the rebuild's `store.reset()` — turns
    // this red even though the pre-rewind latch assertions stay green.
    // 日本語
    // 巻き戻し（rewind）の再構築は保持容量を空けるので、容量ラッチを再び開き、残った前半部分をページング可能に保たなければならない。
    // ラッチの ref フィールド（`capacityReached` / `hasMore` / `rejectedPage`）は同期的に切り替わり、React の状態公開も同じ drain で続く。
    // 巻き戻しをまたいでラッチを閉じたままにする退行（例: 再構築の `store.reset()` で切り詰めの照合処理を落とす）は、
    // 巻き戻し前のラッチの assertion が通っていても、このテストを失敗させる。
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const chunk = (
      id: number,
      kind: 'user_message_chunk' | 'agent_message_chunk',
      recordId: string,
    ): DaemonEvent => ({
      v: 1,
      id,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text: recordId },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const turn = (id: number, name: string) => [
      chunk(id, 'user_message_chunk', `${name}-user`),
      chunk(id + 1, 'agent_message_chunk', `${name}-answer`),
    ];
    const rewind = createDeferred<void>();
    const session = createMockSession({
      sessionId: 'rewind-deferral',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [...turn(1, 'root'), ...turn(3, 'target')],
        liveJournal: [],
      },
      async *events(opts) {
        await rewind.promise;
        yield {
          v: 1,
          id: 100,
          type: 'session_rewound',
          data: {
            sessionId: 'rewind-deferral',
            promptId: 'native-target',
            targetTurnIndex: 1,
            filesChanged: [],
            filesFailed: [],
            replay: turn(50, 'root'),
          },
        };
        yield* createIdleEvents()(opts);
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: turn(10, 'older-page'),
      hasMore: false,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 2,
      maxBlocks: 5,
    });
    // Saturate the window and latch the capacity rejection, as in the
    // rewind-reopen matrix above.
    // 日本語
    // 上の rewind 再オープンの組み合わせテストと同様に、範囲を飽和させて容量による拒否をラッチさせる。
    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });
    expect(history).toMatchObject({ capacityReached: true, hasMore: false });

    // Commit the rewind and drain the batched dispatch. The rewind rebuild
    // frees retention capacity, which must re-open the capacity latch — a
    // regression that keeps the latch closed across a rewind (e.g. clearing
    // the reconciliation callback on the rebuild's `store.reset()`) turns this
    // red even though the pre-rewind latch assertions above stay green.
    // 日本語
    // 巻き戻しをコミットし、バッチ化ディスパッチを吐き出させる。巻き戻しの再構築は保持容量を空けるので、
    // 容量ラッチを再び開かなければならない — 巻き戻しをまたいでラッチを閉じたままにする退行（例: 再構築の
    // `store.reset()` で照合コールバックをクリアする）は、上の巻き戻し前の assertion が通っていてもこのテストを失敗させる。
    await act(async () => {
      rewind.resolve();
      await flushTranscriptDispatch();
    });
    expect(blocks.map((block) => block.sourceRecordIds?.[0])).toEqual([
      'root-user',
      'root-answer',
    ]);
    expect(history).toMatchObject({ capacityReached: false, hasMore: true });
  });

  // 【補足】再アンカーを伴う切り詰めで追い出された帯域分だけ、ラッチした拒否ページの footprint を大きくし、ラッチを閉じたままにすることを確認する。
  it('grows the latched rejected-page footprint by a re-anchoring trim’s evicted band and keeps the latch closed', async () => {
    // A byte-budget rejection stores the rejected page's footprint. A later
    // re-anchoring eviction trim re-serves the evicted band on the next fetch,
    // so the latched footprint must grow by that band; when the grown page no
    // longer fits, the latch stays closed (no fetch/reject churn, no spurious
    // terminal failure).
    // 日本語
    // バイト予算による拒否は、拒否したページの大きさ（footprint）を保存する。後で再アンカーを伴う追い出しの切り詰めが起きると、
    // 次の取得では追い出された帯域が再送されるので、ラッチした footprint もその分だけ大きくしなければならない。
    // 大きくなったページがもう収まらないなら、ラッチは閉じたまま（取得/拒否の空回りも、誤った終端失敗もない）。
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (
      id: number,
      kind: 'user_message_chunk' | 'agent_message_chunk',
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const liveGate = createDeferred<void>();
    const session = createMockSession({
      sessionId: 'session-live-trim-anchor',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [
          replayEvent(1, 'user_message_chunk', 'a'.repeat(1100), 'record-1'),
          replayEvent(2, 'agent_message_chunk', 'b'.repeat(100), 'record-2'),
        ],
        liveJournal: [],
      },
      events: async function* liveEventsAfterGate(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          liveGate.promise,
          new Promise<void>((resolve) => {
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          }),
        ]);
        if (opts.signal?.aborted) return;
        yield replayEvent(
          3,
          'user_message_chunk',
          'z'.repeat(450),
          'record-live-1',
        );
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(session);
    const olderPage = {
      v: 1 as const,
      sessionId: session.sessionId,
      events: [
        replayEvent(10, 'user_message_chunk', 'p'.repeat(400), 'record-a'),
      ],
      hasMore: false,
    };
    sdkMocks.getSessionTranscriptPage.mockResolvedValue(olderPage);
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
      maxBlocks: 8,
      maxRetainedBytes: 3600,
    });

    // The page alone fits the budget, but not on top of the current window:
    // rejected, with its footprint recorded.
    // 日本語
    // ページ単体は予算に収まるが、現在の範囲に足すと収まらない: 拒否され、その footprint が記録される。
    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });
    expect(blocks.map((block) => block.sourceRecordIds?.[0])).toEqual([
      'record-1',
      'record-2',
    ]);
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: true,
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(1);

    // Live growth crosses the budget; the trim evicts record-1 and re-anchors
    // to record-2. A faithful daemon re-serves the evicted record-1 on the next
    // exclusive-before fetch (it is persisted and now before the anchor), so
    // the re-anchored page is record-1 + record-a — larger than the latched
    // footprint. The fix grows the latched footprint by the evicted band, so the
    // re-open gate sees that grown page no longer fits and keeps the latch
    // closed instead of re-opening into a fetch/reject churn (or misclassifying
    // the now-larger page as a terminal failure).
    // 日本語
    // ライブの増加が予算を超え、切り詰めで record-1 が追い出されて record-2 に再アンカーされる。忠実なデーモンは次の
    // exclusive-before 取得で追い出された record-1 を再送する（永続化されており、今はアンカーより前にある）ので、
    // 再アンカー後のページは record-1 + record-a となり、ラッチした footprint より大きい。修正ではラッチした footprint を
    // 追い出された帯域分だけ大きくするので、再オープン判定はその大きくなったページがもう収まらないと分かり、
    // 取得/拒否の空回りに入る（あるいは大きくなったページを終端失敗と誤分類する）のではなく、ラッチを閉じたままにする。
    await act(async () => {
      liveGate.resolve();
      await flushTranscriptDispatch();
    });
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: true,
      paginationError: false,
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(1);
  });

  // 【補足】ページングが使えない場合、ライブの切り詰めで容量ラッチを開かないことを確認する。
  it('keeps the capacity latch closed on live trims when pagination is unavailable', async () => {
    // The eviction re-open of the load-older affordance must apply the same
    // gates as the sibling paths: without the pagination feature (or without
    // an anchor) a re-opened affordance would call a route the daemon does
    // not serve and latch a pagination error instead of the terminal
    // capacity state.
    // 日本語
    // 追い出しによる「古いものを読み込む」操作の再オープンには、兄弟の経路と同じ条件を適用しなければならない:
    // ページング機能がない（あるいはアンカーがない）のに操作を再オープンすると、デーモンが提供しないルートを呼び、
    // 終端的な容量状態ではなくページングエラーをラッチしてしまう。
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: [],
    });
    const chunk = (
      id: number,
      kind: 'user_message_chunk' | 'agent_message_chunk',
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const liveGate = createDeferred<void>();
    const session = createMockSession({
      sessionId: 'session-latch-no-pagination',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [
          chunk(1, 'user_message_chunk', 'replay prompt', 'record-1'),
          chunk(2, 'agent_message_chunk', 'replay answer', 'record-2'),
        ],
        liveJournal: [],
      },
      events: async function* liveEventAfterGate(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          liveGate.promise,
          new Promise<void>((resolve) => {
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          }),
        ]);
        if (opts.signal?.aborted) return;
        yield chunk(3, 'user_message_chunk', 'live one', 'record-live-1');
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(session);
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
      maxBlocks: 2,
    });

    // Saturated replay on a non-pagination daemon latches the capacity
    // state with the affordance closed.
    // 日本語
    // ページング非対応デーモンで replay が飽和すると、操作が閉じた状態で容量状態がラッチされる。
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: true,
    });

    // Live growth count-trims; the re-open must stay gated.
    // ライブの増加で件数による切り詰めが起きる。再オープンは条件付きのままでなければならない。
    await act(async () => {
      liveGate.resolve();
      await flushTranscriptDispatch();
    });
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: true,
    });
    expect(sdkMocks.getSessionTranscriptPage).not.toHaveBeenCalled();
  });

  // 【補足】取得途中に切り詰めでアンカーが付け替えられたら、進行中の履歴ページを捨てることを確認する。
  it('drops an in-flight history page when a trim re-anchors pagination mid-fetch', async () => {
    // A byte/count trim firing while a load-older page is in flight
    // re-anchors the exclusive `beforeRecordId`; merging the stale page
    // afterwards would advance the anchor below the evicted band and make
    // evicted-but-persisted records unreachable. The page must be dropped
    // losslessly instead.
    // 日本語
    // 古いものを読み込むページの取得中にバイト/件数の切り詰めが起きると、排他的な `beforeRecordId` が付け替えられる。
    // その後に古いページを統合すると、アンカーが追い出された帯域より下に進み、追い出されたが永続化されているレコードに
    // 到達できなくなる。ページは損失なく捨てなければならない。
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const chunk = (
      id: number,
      kind: 'user_message_chunk' | 'agent_message_chunk',
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const firstLiveGate = createDeferred<void>();
    const secondLiveGate = createDeferred<void>();
    const session = createMockSession({
      sessionId: 'session-inflight-page-trim',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [
          chunk(1, 'user_message_chunk', 'replay prompt', 'record-1'),
          chunk(2, 'agent_message_chunk', 'replay answer', 'record-2'),
        ],
        liveJournal: [],
      },
      events: async function* liveEventsAfterGates(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          firstLiveGate.promise,
          new Promise<void>((resolve) => {
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          }),
        ]);
        if (opts.signal?.aborted) return;
        yield chunk(3, 'user_message_chunk', 'live one', 'record-live-1');
        await Promise.race([
          secondLiveGate.promise,
          new Promise<void>((resolve) => {
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          }),
        ]);
        if (opts.signal?.aborted) return;
        yield chunk(4, 'agent_message_chunk', 'live two', 'record-live-2');
        yield chunk(5, 'user_message_chunk', 'live three', 'record-live-3');
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(session);
    // Page 1 merges (window 3 of 4, still paging room); page 2 resolves
    // only when the test triggers it — after the mid-fetch trim.
    // 日本語
    // ページ 1 は統合される（範囲は 4 中 3、まだページングの余地あり）。ページ 2 はテストが起動したとき、つまり取得途中の切り詰めの後にだけ解決する。
    const stalePage = createDeferred<{
      v: 1;
      sessionId: string;
      events: DaemonEvent[];
      hasMore: boolean;
    }>();
    sdkMocks.getSessionTranscriptPage
      .mockResolvedValueOnce({
        v: 1,
        sessionId: session.sessionId,
        events: [chunk(10, 'user_message_chunk', 'older prompt', 'record-a')],
        hasMore: true,
      })
      .mockReturnValueOnce(stalePage.promise)
      .mockResolvedValueOnce({
        v: 1,
        sessionId: session.sessionId,
        events: [],
        hasMore: false,
      });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
      maxBlocks: 4,
    });

    // Admit the older page; the window is 3 of 4, paging stays available.
    // 古いページを受け入れる。範囲は 4 中 3 で、ページングは引き続き可能。
    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });
    expect(blocks.map((block) => block.sourceRecordIds?.[0])).toEqual([
      'record-a',
      'record-1',
      'record-2',
    ]);
    expect(history).toMatchObject({
      hasMore: true,
      loading: false,
      capacityReached: false,
    });

    // One live block fills the window (4 of 4)...
    // ライブのブロック 1 つで範囲が埋まる（4 中 4）...
    await act(async () => {
      firstLiveGate.resolve();
      await flushTranscriptDispatch();
    });

    // ...then the next fetch (against record-a, the merged page's oldest
    // record) starts, still in flight...
    // 日本語
    // ...続いて次の取得（統合したページの最古レコード record-a に対するもの）が始まり、まだ進行中...
    let pendingLoad: Promise<void> | undefined;
    await act(async () => {
      pendingLoad = history?.loadMore();
      await flushPromises();
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenNthCalledWith(
      2,
      session.sessionId,
      {
        beforeRecordId: 'record-a',
        limit: 25,
        clientId: session.clientId,
      },
    );

    // ...while two more live blocks overflow the window; the trim evicts
    // record-a AND record-1, re-anchoring to record-2.
    // 日本語
    // ...その間にライブのブロックがさらに 2 つ範囲をあふれさせ、切り詰めで record-a と record-1 が追い出され、record-2 に再アンカーされる。
    await act(async () => {
      secondLiveGate.resolve();
      await flushTranscriptDispatch();
    });

    // The stale page (fetched against the evicted record-a anchor) now
    // resolves; it must be dropped, not merged.
    // 日本語
    // 古いページ（追い出された record-a アンカーに対して取得したもの）がここで解決する。統合せず捨てなければならない。
    await act(async () => {
      stalePage.resolve({
        v: 1,
        sessionId: session.sessionId,
        events: [chunk(11, 'agent_message_chunk', 'older answer', 'record-b')],
        hasMore: true,
      });
      await pendingLoad;
      await flushPromises();
    });
    expect(blocks.map((block) => block.sourceRecordIds?.[0])).toEqual([
      'record-2',
      'record-live-1',
      'record-live-2',
      'record-live-3',
    ]);
    expect(history).toMatchObject({
      hasMore: true,
      loading: false,
    });

    // A retry fetches against the re-anchored anchor; nothing was lost.
    // 再試行は付け替え後のアンカーに対して取得する。何も失われていない。
    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenNthCalledWith(
      3,
      session.sessionId,
      {
        beforeRecordId: 'record-2',
        limit: 25,
        clientId: session.clientId,
      },
    );
  });

  // 【補足】件数で飽和した切り詰めで余地がゼロのままなら、取得/拒否を空回りさせないことを確認する。
  it('does not churn fetch/reject while count-saturated trims leave zero headroom', async () => {
    // A count trim restores the window to exactly maxBlocks, so a rejected
    // page still cannot fit afterwards; the eviction re-open must stay gated
    // on admission headroom instead of re-offering the doomed page on every
    // live block.
    // 日本語
    // 件数による切り詰めは範囲をちょうど maxBlocks に戻すので、拒否されたページはその後も収まらない。
    // 追い出しによる再オープンは、ライブブロックのたびに見込みのないページを再提示するのではなく、受け入れ余地（headroom）を条件にしなければならない。
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const chunk = (
      id: number,
      kind: 'user_message_chunk' | 'agent_message_chunk',
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const liveGate = createDeferred<void>();
    const session = createMockSession({
      sessionId: 'session-churn-guard',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [
          chunk(1, 'user_message_chunk', 'replay prompt', 'record-1'),
          chunk(2, 'agent_message_chunk', 'replay answer', 'record-2'),
        ],
        liveJournal: [],
      },
      events: async function* liveEventAfterGate(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          liveGate.promise,
          new Promise<void>((resolve) => {
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          }),
        ]);
        if (opts.signal?.aborted) return;
        yield chunk(3, 'user_message_chunk', 'live one', 'record-live-1');
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(session);
    // A single-block page cannot join the saturated 2/2 window (count), but a
    // lone block is below the block cap, so it routes to the re-openable
    // latch rather than the terminal branch; the latch records its footprint.
    // 日本語
    // 1 ブロックのページは飽和した 2/2 の範囲に（件数として）入れないが、1 ブロックはブロック上限未満なので、
    // 終端の分岐ではなく再オープン可能なラッチへ回り、ラッチがその footprint を記録する。
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [chunk(10, 'user_message_chunk', 'older prompt', 'record-a')],
      hasMore: true,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
      maxBlocks: 2,
    });

    // The two-block page cannot join the saturated 2/2 window; the latch
    // records its footprint.
    // 日本語
    // 2 ブロックのページは飽和した 2/2 の範囲に入れない。ラッチがその footprint を記録する。
    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: true,
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(1);

    // Live growth count-trims back to exactly maxBlocks — zero headroom —
    // so the latch must NOT re-open into another doomed fetch.
    // 日本語
    // ライブの増加で件数による切り詰めが起き、ちょうど maxBlocks に戻る — 余地はゼロ — ので、ラッチはまた見込みのない取得へ再オープンしてはならない。
    await act(async () => {
      liveGate.resolve();
      await flushTranscriptDispatch();
    });
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: true,
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(1);
  });

  // 【補足】空いた穴が拒否されたページより小さい間は、容量ラッチを保つことを確認する。
  it('keeps the capacity latch while the freed hole is smaller than the rejected page', async () => {
    // A byte-budget rejection must not be re-offered on every later trim:
    // trimming stops as soon as the estimate is back under budget, so the
    // freed hole is typically smaller than the rejected page. The re-open
    // gate checks the rejected footprint against the post-trim occupancy.
    // 日本語
    // バイト予算による拒否を、後の切り詰めのたびに再提示してはならない: 切り詰めは見積もりが予算を下回った時点で止まるので、
    // 空いた穴は通常、拒否されたページより小さい。再オープン判定は、拒否された footprint を切り詰め後の占有量と比較する。
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const chunk = (
      id: number,
      kind: 'user_message_chunk' | 'agent_message_chunk',
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const liveGate = createDeferred<void>();
    const session = createMockSession({
      sessionId: 'session-byte-hole-guard',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [
          chunk(1, 'user_message_chunk', 'replay prompt', 'record-1'),
        ],
        liveJournal: [],
      },
      events: async function* liveEventAfterGate(
        opts: { signal?: AbortSignal } = {},
      ) {
        await Promise.race([
          liveGate.promise,
          new Promise<void>((resolve) => {
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          }),
        ]);
        if (opts.signal?.aborted) return;
        yield chunk(3, 'user_message_chunk', 'z'.repeat(1800), 'record-live-1');
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(session);
    // Page estimate lands between "current + page over budget" and "page
    // alone over budget": rejectable, but not terminally impossible.
    // 日本語
    // ページの見積もりは「現在 + ページ > 予算」と「ページ単体 > 予算」の間に収まる: 拒否はされるが、終端的に不可能ではない。
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [chunk(10, 'user_message_chunk', 'y'.repeat(1700), 'record-a')],
      hasMore: true,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
      maxBlocks: 8,
      maxRetainedBytes: 3900,
    });

    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: true,
      paginationError: false,
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(1);

    // Live growth crosses the budget; the trim evicts the small replay
    // block, freeing far less than the rejected page's footprint, so the
    // latch must stay closed.
    // 日本語
    // ライブの増加が予算を超え、切り詰めで小さな replay ブロックが追い出されるが、空く量は拒否されたページの footprint よりずっと小さいので、ラッチは閉じたままでなければならない。
    await act(async () => {
      liveGate.resolve();
      await flushTranscriptDispatch();
    });
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: true,
      paginationError: false,
    });
    expect(sdkMocks.getSessionTranscriptPage).toHaveBeenCalledTimes(1);
  });

  // 【補足】単一の履歴ページが保持予算を超える場合は、終端的な失敗にすることを確認する。
  it('fails terminally when a single history page exceeds the retention budget', async () => {
    // A page that alone exceeds the whole byte budget can never be admitted
    // in any window state; re-offering it forever would hide everything
    // older than it. Surface a terminal pagination failure instead.
    // 日本語
    // 単体でバイト予算全体を超えるページは、どの範囲状態でも受け入れられない。永遠に再提示すると、それより古いものがすべて隠れてしまう。
    // 代わりに終端的なページング失敗を表に出す。
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const chunk = (
      id: number,
      kind: 'user_message_chunk' | 'agent_message_chunk',
      text: string,
      recordId: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text },
          _meta: {
            'qwen.session.recordId': recordId,
            qwenTranscript: { sourceRecordIds: [recordId] },
          },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-oversized-page',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [
          chunk(1, 'user_message_chunk', 'replay prompt', 'record-1'),
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [chunk(10, 'user_message_chunk', 'y'.repeat(600), 'record-a')],
      hasMore: true,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;

    function Harness() {
      history = useDaemonTranscriptHistory();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
      maxBlocks: 8,
      maxRetainedBytes: 1000,
    });

    await act(async () => {
      await expect(history?.loadMore()).rejects.toThrow(
        'Earlier history page exceeds the transcript retention window',
      );
      await flushPromises();
    });
    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: false,
      paginationError: true,
    });
  });

  // 【補足】注入後に replay スナップショットを解放し、ブロック上限を引き上げないことを確認する。
  it('releases the replay snapshot after injection and never raises the block cap', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: [],
    });
    const chunk = (
      id: number,
      kind: 'user_message_chunk' | 'agent_message_chunk',
      text: string,
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text },
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-consume-replay',
      lastEventId: 3,
      replaySnapshot: {
        compactedReplay: [
          chunk(1, 'user_message_chunk', 'replayed prompt'),
          chunk(2, 'agent_message_chunk', 'replayed answer'),
          {
            id: 3,
            v: 1,
            type: 'turn_complete',
            data: { stopReason: 'end_turn' },
          },
        ],
        liveJournal: [],
      },
      events: async function* oneLiveEventThenIdle(
        opts: { signal?: AbortSignal } = {},
      ) {
        yield chunk(4, 'user_message_chunk', 'live follow-up');
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        yield* [];
      },
    });
    sdkMocks.sessions.push(session);
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      maxBlocks: 1,
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(blocks).toMatchObject([
          { kind: 'user', text: 'live follow-up' },
        ]),
      );
    });

    // The oversized replay was trimmed to the cap on injection...
    // 大きすぎる replay は注入時に上限まで切り詰められた...
    expect(blocks).toHaveLength(1);
    // ...the raw snapshot was released from the session client...
    // ...生のスナップショットはセッションクライアントから解放された...
    expect(session.consumeReplaySnapshot).toHaveBeenCalledTimes(1);
    expect(session.replaySnapshot.compactedReplay).toHaveLength(0);
    expect(session.replaySnapshot.liveJournal).toHaveLength(0);
    // ...and later live growth still trims at the configured cap, i.e. the
    // replay did not ratchet maxBlocks up to its own size.
    // 日本語
    // ...そして後のライブの増加でも設定された上限で切り詰められる。つまり replay が maxBlocks を自分の大きさまで引き上げていない。
  });

  // 【補足】まとめて収まらない古いページ（終端ページ）を、部分的に追加せず拒否することを確認する。
  it('rejects a terminal older page that does not fit atomically', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: ['session_transcript_pagination'],
    });
    const replayEvent = (
      id: number,
      text: string,
      recordId?: string,
      kind: 'user_message_chunk' | 'agent_message_chunk' = 'user_message_chunk',
    ): DaemonEvent => ({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: kind,
          content: { type: 'text', text },
          ...(recordId ? { _meta: { 'qwen.session.recordId': recordId } } : {}),
        },
      },
    });
    const session = createMockSession({
      sessionId: 'session-history-capacity',
      historyHasMore: true,
      replaySnapshot: {
        compactedReplay: [
          replayEvent(1, 'replay prompt', 'record-1'),
          replayEvent(2, 'replay answer', 'record-2', 'agent_message_chunk'),
        ],
        liveJournal: [],
      },
    });
    sdkMocks.sessions.push(session);
    // Three older blocks (alternating kinds so they do not merge): with the
    // two retained blocks they overflow the cap (2 + 3 > 4), but the page
    // alone is below the cap, so it is rejected atomically into the
    // re-openable latch rather than partially prepended.
    // 日本語
    // 古いブロック 3 つ（結合されないよう種類を交互にする）: 保持している 2 ブロックと合わせると上限を超える（2 + 3 > 4）が、
    // ページ単体は上限未満なので、部分的に先頭追加されるのではなく、まとめて拒否されて再オープン可能なラッチへ回る。
    sdkMocks.getSessionTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: session.sessionId,
      events: [
        replayEvent(10, 'older prompt'),
        replayEvent(11, 'older answer', undefined, 'agent_message_chunk'),
        replayEvent(12, 'older follow-up'),
      ],
      hasMore: false,
    });
    let history: ReturnType<typeof useDaemonTranscriptHistory> | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];

    function Harness() {
      history = useDaemonTranscriptHistory();
      blocks = useDaemonTranscriptBlocks();
      return null;
    }

    // maxBlocks 4 keeps the 3-block page below the cap (so the rejection is
    // count-based, not the terminal impossible branch) while the merged total
    // still overflows the cap.
    // 日本語
    // maxBlocks 4 にすると、3 ブロックのページは上限未満のまま（拒否は件数ベースで、終端の「不可能」分岐ではない）でありながら、統合後の合計は上限を超える。
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      historyPageSize: 25,
      maxBlocks: 4,
    });
    await act(async () => {
      await history?.loadMore();
      await flushPromises();
    });

    expect(history).toMatchObject({
      hasMore: false,
      loading: false,
      capacityReached: true,
    });
    expect(blocks).toMatchObject([
      { kind: 'user', text: 'replay prompt' },
      { kind: 'assistant', text: 'replay answer' },
    ]);
  });

  // 【補足】古い方式の controlled clientId の再紐付けでは、フルロードを使うことを確認する。
  it('uses a full load for a legacy controlled clientId rebind', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/mock-workspace',
      features: [],
    });
    sdkMocks.sessions.push(
      createMockSession({
        sessionId: 'session-a',
        clientId: 'client-a',
        replaySnapshot: createTextReplaySnapshot('A transcript'),
      }),
    );
    let actions: DaemonSessionActions | undefined;

    function Harness() {
      actions = useDaemonActions();
      useDaemonConnection();
      return null;
    }

    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
      clientId: 'client-a',
      subagentTranscriptMode: 'summary',
    });
    sdkMocks.MockDaemonSessionClient.resume.mockResolvedValueOnce(
      createMockSession({
        sessionId: 'session-a',
        clientId: 'client-a',
        lastEventId: 2,
      }),
    );
    let resume!: Promise<void>;
    act(() => {
      resume = requireActions(actions).resumeSession('session-a');
    });
    await act(async () => flushPromises());
    await expect(resume).resolves.toBeUndefined();
    expect(
      sdkMocks.MockDaemonSessionClient.resume.mock.calls[0]?.[2],
    ).not.toHaveProperty('liveReplayMode');
    sdkMocks.MockDaemonSessionClient.load.mockClear();
    sdkMocks.MockDaemonSessionClient.resume.mockClear();
    sdkMocks.MockDaemonSessionClient.load.mockResolvedValueOnce(
      createMockSession({
        sessionId: 'session-a',
        clientId: 'client-b',
        replaySnapshot: createTextReplaySnapshot('reloaded transcript'),
      }),
    );

    await act(async () => {
      root?.render(
        <DaemonSessionProvider
          baseUrl="http://127.0.0.1:4170"
          autoConnect
          sessionId="session-a"
          clientId="client-b"
        >
          <Harness />
        </DaemonSessionProvider>,
      );
      await flushPromises();
    });

    expect(sdkMocks.MockDaemonSessionClient.resume).not.toHaveBeenCalled();
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();
    expect(sdkMocks.MockDaemonSessionClient.load.mock.calls[0]?.[3]).toBe(
      'client-b',
    );
  });

  // 【補足】ライブの終端イベントの後、対象のセッションコンテキスト種別と現在のメタデータ（表示名）を捕捉することを確認する。
  it.each([
    {
      displayName: 'Renamed session',
      sessionContext: { kind: 'workspace' as const, cwd: '/mock-workspace' },
    },
    {
      displayName: '',
      sessionContext: { kind: 'workspace' as const, cwd: '/mock-workspace' },
    },
    {
      displayName: 'Standalone title',
      sessionContext: { kind: 'standalone' as const },
    },
    { displayName: 'Live title', sessionContext: { kind: 'live' as const } },
  ])(
    'captures $sessionContext.kind target and current metadata ($displayName) after a live terminal',
    async ({ displayName, sessionContext }) => {
      if (sessionContext.kind === 'live') {
        sdkMocks.capabilities.mockResolvedValue({
          workspaceCwd: '/primary',
          features: ['multi_workspace_sessions'],
          workspaces: [
            { id: 'primary', cwd: '/primary', primary: true, trusted: true },
            {
              id: 'live',
              cwd: '/mock-workspace',
              kind: 'live',
              primary: false,
              trusted: true,
            },
          ],
        });
      }
      const terminal: DaemonEvent = {
        id: 2,
        v: 1,
        type: 'turn_complete',
        data: {
          sessionId: 'session-1',
          promptId: 'live',
          stopReason: 'end_turn',
        },
      };
      const go = createDeferred<void>();
      let store: DaemonTranscriptStore | undefined;
      let actions: DaemonUiSessionActions | undefined;
      let snapshotAtNotification: unknown;
      const notify = vi.fn(() => {
        snapshotAtNotification = store?.getSnapshot();
      });
      const observer = createTurnNotificationObserver(notify);
      sdkMocks.sessions.push(
        createMockSession({
          state: { displayName: 'Original title' },
          submitPrompt: vi.fn(async () => ({
            promptId: 'live',
            lastEventId: 2,
          })),
          replaySnapshot: {
            compactedReplay: [
              {
                ...terminal,
                data: { ...(terminal.data as object), promptId: 'history' },
              },
            ],
            liveJournal: [],
          },
          async *events(opts) {
            await go.promise;
            yield {
              id: 3,
              v: 1,
              type: 'session_update',
              promptId: 'live',
              data: {
                sessionId: 'session-1',
                promptId: 'live',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'final answer' },
                },
              },
            };
            yield {
              id: 4,
              v: 1,
              type: 'session_metadata_updated',
              data: { sessionId: 'session-1', displayName },
            };
            yield { ...terminal, id: 5 };
            yield { ...terminal, id: 6 };
            yield* createIdleEvents()(opts);
          },
        }),
      );
      function Harness() {
        store = useDaemonTranscriptStore();
        actions = useDaemonActions();
        return null;
      }
      await renderWithProvider(
        <Harness />,
        { autoConnect: true, suppressOwnUserEcho: true, sessionContext },
        observer,
      );
      expect(notify).not.toHaveBeenCalled();
      let submitted: Promise<unknown> | undefined;
      await act(async () => {
        submitted = requireActions(actions).sendPrompt(
          'Local request\nExtra context',
        );
        await flushPromises();
      });
      expect(
        store?.getSnapshot().blocks.find((block) => block.kind === 'user')
          ?.promptId,
      ).toBe('live');
      await act(async () => {
        go.resolve();
        await flushPromises();
      });
      await submitted;
      expect(notify).toHaveBeenCalledOnce();
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: 'completed',
          sessionTitle: displayName || 'Local request',
          promptText: 'Local request\nExtra context',
          responseText: 'final answer',
          target: {
            sessionId: 'session-1',
            sessionContext,
          },
        }),
      );
      expect(JSON.stringify(snapshotAtNotification)).toContain('final answer');
    },
  );

  // 【補足】epoch リセットをまたいでライブで受理されたプロンプトを保持し、replay から決着させることを確認する。
  it('retains a live admitted prompt across epoch reset and settles it from replay', async () => {
    const reloaded = createDeferred<void>();
    const notify = vi.fn();
    const observer = createTurnNotificationObserver(notify);
    sdkMocks.sessions.push(
      createMockSession({
        state: { displayName: 'Previous title' },
        hasActivePrompt: true,
        async *events() {
          yield {
            id: 1,
            v: 1,
            type: 'pending_prompt_started',
            data: {
              sessionId: 'session-1',
              promptId: 'known',
              text: 'request',
            },
          };
          yield {
            id: 2,
            v: 1,
            type: 'state_resync_required',
            data: { reason: 'epoch_reset' },
          };
        },
      }),
      createMockSession({
        state: { displayName: 'Restored title' },
        replaySnapshot: {
          compactedReplay: [
            {
              id: 2,
              v: 1,
              type: 'session_update',
              promptId: 'known',
              data: {
                sessionId: 'session-1',
                promptId: 'known',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Recovered answer' },
                },
              },
            },
            {
              id: 3,
              v: 1,
              type: 'turn_complete',
              data: {
                sessionId: 'session-1',
                promptId: 'unknown',
                stopReason: 'end_turn',
              },
            },
            {
              id: 4,
              v: 1,
              type: 'turn_complete',
              data: {
                sessionId: 'session-1',
                promptId: 'known',
                stopReason: 'end_turn',
              },
            },
          ],
          liveJournal: [],
        },
        events: createPendingEvents(reloaded),
      }),
    );
    await renderWithProvider(
      null,
      { autoConnect: true, reconnectDelayMs: 1, maxReconnectDelayMs: 1 },
      observer,
    );
    await act(async () => {
      await reloaded.promise;
      await flushPromises();
    });
    expect(notify).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'completed',
        sessionTitle: 'Restored title',
        promptText: 'request',
        responseText: 'Recovered answer',
      }),
    );
    expect(notify.mock.calls[0]?.[0].key).toContain('known');
    expect(notify.mock.calls[0]?.[0].key).not.toContain('unknown');
  });

  // 【補足】継続（continuation: 中断されたターンの続きを実行する機能）の復旧情報と通知に関するテスト群。
  // fetch をスタブし、ブラウザ通知などの外部呼び出しを無害化している。
  describe('continuation recovery and notifications', () => {
    beforeEach(() => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
    });

    // 【補足】setModel / getContext の context 応答が遅れても、終端後の復旧情報を保持することを確認する。
    it.each(['setModel', 'getContext'] as const)(
      'preserves terminal recovery after delayed %s context',
      async (action) => {
        const sessionId = `recovery-context-${action}`;
        const finish = createDeferred<void>();
        const delayed =
          createDeferred<Awaited<ReturnType<MockSession['context']>>>();
        const initial = {
          v: 1 as const,
          sessionId,
          workspaceCwd: '/mock-workspace',
          state: { models: { currentModelId: 'model-a' }, configOptions: [] },
          recovery: { kind: 'clean' as const, canContinue: false },
        };
        const latest = {
          kind: 'interrupted_prompt' as const,
          canContinue: true,
        };
        const context = vi
          .fn()
          .mockResolvedValueOnce(initial)
          .mockReturnValueOnce(delayed.promise)
          .mockResolvedValue({
            ...initial,
            state: { models: { currentModelId: 'model-b' }, configOptions: [] },
            recovery: latest,
          });
        sdkMocks.sessions.push(
          createMockSession({
            sessionId,
            context,
            async *events(opts) {
              await finish.promise;
              yield {
                v: 1,
                id: 11,
                type: 'pending_prompt_started',
                data: { sessionId, promptId: 'new-turn' },
              };
              yield {
                v: 1,
                id: 12,
                type: 'turn_error',
                data: {
                  sessionId,
                  promptId: 'new-turn',
                  message: 'interrupted',
                },
              };
              yield* createIdleEvents()(opts);
            },
          }),
        );
        let actions: DaemonSessionActions | undefined;
        let connection: DaemonConnectionState | undefined;
        function Harness() {
          actions = useDaemonActions();
          connection = useDaemonConnection();
          return null;
        }
        await renderWithProvider(<Harness />, { autoConnect: true });
        let pending!: Promise<unknown>;
        await act(async () => {
          pending =
            action === 'setModel'
              ? requireActions(actions).setModel('model-b')
              : requireActions(actions).getContext();
          await flushPromises();
        });
        expect(context).toHaveBeenCalledTimes(2);
        await act(async () => {
          finish.resolve();
          await flushPromises();
        });
        expect(context).toHaveBeenCalledTimes(4);
        expect(connection?.context?.recovery).toEqual(latest);
        await act(async () => {
          delayed.resolve({
            ...initial,
            state: { models: { currentModelId: 'model-b' }, configOptions: [] },
          });
          await pending;
          await flushPromises();
        });
        expect(connection?.currentModel).toBe('model-b');
        expect(connection?.context?.state).toEqual({
          models: { currentModelId: 'model-b' },
          configOptions: [],
        });
        expect(connection?.context?.recovery).toEqual(latest);
      },
    );

    // 【補足】受理のタイミング（resync 前・再接続中・スナップショット後など）と終端の種類の組み合わせで、
    // 継続の決着と通知が正しく行われることを確認する。
    it.each(
      (
        [
          'before-resync',
          'before-resync-newer-turn',
          'during-reconnect',
          'during-reconnect-newer-turn',
          'after-snapshot',
          'after-history',
          'after-newer-turn',
          'after-newer-terminal',
          'after-live-terminal',
        ] as const
      ).flatMap((timing) =>
        (['turn_complete', 'turn_error'] as const).map((terminalType) => ({
          timing,
          terminalType,
        })),
      ),
    )(
      'settles and notifies continuation with $timing admission and $terminalType',
      async ({ timing, terminalType }) => {
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => new Response(null, { status: 204 })),
        );
        const newerTerminal = timing === 'after-newer-terminal';
        const earlyAck =
          timing === 'before-resync' || timing === 'before-resync-newer-turn';
        const reconnectAck =
          timing === 'during-reconnect' ||
          timing === 'during-reconnect-newer-turn';
        const newerTurn =
          timing === 'after-newer-turn' ||
          timing === 'before-resync-newer-turn' ||
          timing === 'during-reconnect-newer-turn' ||
          newerTerminal;
        const sessionId = `notification-probe-${timing}-${terminalType}`;
        const accepted = {
          accepted: true as const,
          interruption: 'interrupted_prompt' as const,
          promptId: 'continued',
          lastEventId: 10,
          eventEpoch: 'epoch-1',
        };
        const admission = createDeferred<typeof accepted>();
        const resync = createDeferred<void>();
        const reloadStarted = createDeferred<void>();
        const allowReload = createDeferred<void>();
        const reloaded = createDeferred<void>();
        const liveTerminal = createDeferred<void>();
        const notify = vi.fn();
        const observer = createTurnNotificationObserver(notify);
        const admitted = vi.spyOn(observer, 'admit');
        const context: DaemonSessionContextStatus = {
          v: 1,
          sessionId,
          workspaceCwd: '/mock-workspace',
          state: {},
          recovery: { kind: 'interrupted_prompt', canContinue: true },
        };
        const continued = vi.fn(() => admission.promise);
        const terminal = (promptId: string, id: number): DaemonEvent => ({
          v: 1,
          id,
          type: terminalType,
          data: {
            sessionId,
            promptId,
            stopReason: 'end_turn',
            message: 'interrupted',
          },
        });
        const firstSession = Object.assign(
          createMockSession({
            sessionId,
            lastEventId: 10,
            context: vi.fn(async () => ({ ...context })),
            async *events(opts) {
              yield {
                v: 1,
                type: 'replay_complete',
                data: { sessionId, lastEventId: 10 },
              };
              await resync.promise;
              if (opts?.signal?.aborted) return;
              yield {
                v: 1,
                type: 'state_resync_required',
                data: {
                  reason: 'ring_evicted',
                  lastDeliveredId: 10,
                  earliestAvailableId: 12,
                },
              };
            },
          }),
          { continueSession: continued },
        );
        const secondSession = createMockSession({
          sessionId,
          lastEventId: newerTurn ? 16 : 14,
          hasActivePrompt: newerTurn,
          context: vi.fn(async () => ({
            ...context,
            recovery:
              terminalType === 'turn_complete'
                ? { kind: 'clean' as const, canContinue: false }
                : { kind: 'interrupted_prompt' as const, canContinue: true },
          })),
          replaySnapshot: {
            compactedReplay: [
              terminal('history', 12),
              ...(timing === 'after-history' || timing === 'after-live-terminal'
                ? []
                : [terminal('continued', 13), terminal('continued', 14)]),
            ],
            liveJournal: newerTurn
              ? [
                  {
                    v: 1,
                    id: 15,
                    type: 'pending_prompt_started',
                    data: { sessionId, promptId: 'queued-Q' },
                  },
                  {
                    v: 1,
                    id: 16,
                    type: 'session_update',
                    data: {
                      sessionId,
                      promptId: 'queued-Q',
                      update: {
                        sessionUpdate: 'agent_message_chunk',
                        content: { type: 'text', text: 'Q still streaming' },
                      },
                    },
                  },
                ]
              : [],
          },
          async *events(opts) {
            reloaded.resolve();
            await liveTerminal.promise;
            if (opts?.signal?.aborted) return;
            yield terminal(newerTurn ? 'queued-Q' : 'continued', 17);
            yield terminal(newerTurn ? 'queued-Q' : 'continued', 18);
            yield* createIdleEvents()(opts);
          },
        });
        sdkMocks.capabilities.mockResolvedValue({
          workspaceCwd: '/mock-workspace',
          features: ['session_turn_navigation'],
        });
        sdkMocks.sessions.push(firstSession);
        let actions: DaemonSessionActions | undefined;
        let connection: DaemonConnectionState | undefined;
        let streaming: ReturnType<typeof useDaemonStreamingState> | undefined;
        let store: DaemonTranscriptStore | undefined;
        let navigation: DaemonTurnNavigationSnapshot | undefined;
        let result: 'pending' | 'resolved' | 'rejected' = 'pending';
        let errorMessage: string | undefined;
        let pending: Promise<void> | undefined;
        function Harness() {
          actions = useDaemonActions();
          connection = useDaemonConnection();
          streaming = useDaemonStreamingState();
          store = useDaemonTranscriptStore();
          navigation = useDaemonTurnNavigationState();
          return (
            <I18nProvider language="en">
              <SessionRecoveryBanner />
            </I18nProvider>
          );
        }
        try {
          await renderWithProvider(
            <Harness />,
            { autoConnect: true, reconnectDelayMs: 1, maxReconnectDelayMs: 1 },
            observer,
          );
          expect(container!.querySelector('button')?.textContent).toBe(
            'Continue execution',
          );
          const appendUser = vi.spyOn(store!, 'appendLocalUserMessage');
          sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
            async () => {
              reloadStarted.resolve();
              await allowReload.promise;
              secondSession.client = firstSession.client;
              return secondSession;
            },
          );
          await act(async () => {
            pending = requireActions(actions)
              .continueSession()
              .then(
                () => {
                  result = 'resolved';
                },
                (error: unknown) => {
                  result = 'rejected';
                  errorMessage =
                    error instanceof Error ? error.message : String(error);
                },
              );
            await flushPromises();
            if (earlyAck) {
              admission.resolve(accepted);
              await flushPromises();
            }
          });
          expect(continued).toHaveBeenCalledOnce();
          await act(async () => {
            resync.resolve();
            await reloadStarted.promise;
            await flushPromises();
          });
          expect(connection?.status).toBe('connecting');
          if (reconnectAck) {
            await act(async () => {
              admission.resolve(accepted);
              await flushPromises();
            });
          }
          await act(async () => {
            allowReload.resolve();
            await reloaded.promise;
            await flushPromises();
          });
          expect(secondSession.consumeReplaySnapshot).toHaveBeenCalledOnce();
          if (newerTerminal || timing === 'after-live-terminal') {
            await act(async () => {
              liveTerminal.resolve();
              await flushPromises();
            });
            expect(result).toBe('pending');
          }
          const activeBeforeAck = store!.getSnapshot().activeAssistantBlockId;
          if (newerTurn && !newerTerminal) {
            expect(activeBeforeAck).toBeDefined();
            expect(streaming).toBe('responding');
          }
          if (
            timing === 'after-snapshot' ||
            timing === 'after-history' ||
            timing === 'after-live-terminal' ||
            (newerTurn && !earlyAck && !reconnectAck)
          ) {
            await act(async () => {
              admission.resolve(accepted);
              await flushPromises();
            });
          }
          if (timing === 'after-history') {
            expect(result).toBe('pending');
            expect(streaming).toBe('responding');
            expect(notify).not.toHaveBeenCalled();
            await act(async () => {
              liveTerminal.resolve();
              await flushPromises();
            });
          }
          expect(appendUser).not.toHaveBeenCalled();
          expect(firstSession.submitPrompt).not.toHaveBeenCalled();
          expect(secondSession.submitPrompt).not.toHaveBeenCalled();
          expect(navigation?.provisionalTurns).toEqual([]);
          expect(continued).toHaveBeenCalledOnce();
          expect(admitted).toHaveBeenCalledOnce();
          expect(errorMessage).toBe(
            terminalType === 'turn_error' ? 'interrupted' : undefined,
          );
          expect(result).toBe(
            terminalType === 'turn_complete' ? 'resolved' : 'rejected',
          );
          expect(streaming).toBe(
            newerTurn && !newerTerminal ? 'responding' : 'idle',
          );
          if (newerTurn && !newerTerminal) {
            expect(store!.getSnapshot().activeAssistantBlockId).toBe(
              activeBeforeAck,
            );
            expect(
              store!
                .getSnapshot()
                .blocks.find((block) => block.id === activeBeforeAck),
            ).toMatchObject({ streaming: true });
          }
          const ownNotifications = notify.mock.calls
            .map(([notification]) => notification)
            .filter(
              (notification) => JSON.parse(notification.key)[1] === 'continued',
            );
          expect(ownNotifications).toHaveLength(1);
          expect(ownNotifications[0]).toMatchObject({
            outcome: terminalType === 'turn_complete' ? 'completed' : 'failed',
          });
          if (!newerTerminal) expect(notify).toHaveBeenCalledOnce();
          if (newerTurn) {
            await act(async () => {
              liveTerminal.resolve();
              await flushPromises();
            });
            expect(streaming).toBe('idle');
            expect(store!.getSnapshot().activeAssistantBlockId).toBeUndefined();
          }
        } finally {
          await act(async () => {
            if (result === 'pending') await requireActions(actions).cancel();
            root?.unmount();
            root = null;
            resync.resolve();
            allowReload.resolve();
            liveTerminal.resolve();
            admission.resolve(accepted);
            await flushPromises();
          });
          await pending;
        }
      },
    );
  });

  // 【補足】継続の失敗を、各タイミング（resync なし/再 attach 後/再接続中）で、幻のアクティブターンを残さずに決着させることを確認する。
  it.each(['no-resync', 'after-reattach', 'during-reconnect'] as const)(
    'settles a continuation failure at %s without a phantom active turn',
    async (timing) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      const sessionId = `reconnect-probe-${timing}`;
      const admission = createDeferred<never>();
      const resync = createDeferred<void>();
      const reloadStarted = createDeferred<void>();
      const allowReload = createDeferred<void>();
      const reloaded = createDeferred<void>();
      const initial: DaemonSessionContextStatus = {
        v: 1,
        sessionId,
        workspaceCwd: '/mock-workspace',
        state: {},
        recovery: { kind: 'interrupted_prompt', canContinue: true },
      };
      const firstContext = vi.fn(async () => ({ ...initial }));
      const nextContext = vi.fn(async () => ({ ...initial }));
      const continued = vi.fn(() => admission.promise);
      const firstSession = Object.assign(
        createMockSession({
          sessionId,
          lastEventId: 10,
          context: firstContext,
          async *events(opts) {
            yield {
              v: 1,
              type: 'replay_complete',
              data: { sessionId, lastEventId: 10 },
            };
            await resync.promise;
            if (opts?.signal?.aborted) return;
            yield {
              v: 1,
              type: 'state_resync_required',
              data: {
                reason: 'ring_evicted',
                lastDeliveredId: 10,
                earliestAvailableId: 12,
              },
            };
          },
        }),
        { continueSession: continued },
      );
      const secondSession = createMockSession({
        sessionId,
        lastEventId: 12,
        hasActivePrompt: false,
        context: nextContext,
        async *events(opts) {
          yield {
            v: 1,
            type: 'replay_complete',
            data: { sessionId, lastEventId: 12 },
          };
          reloaded.resolve();
          yield* createIdleEvents()(opts);
        },
      });
      sdkMocks.sessions.push(firstSession);
      let connection: DaemonConnectionState | undefined;
      let notices: ReturnType<typeof useDaemonSessionNotices> | undefined;
      let streaming: ReturnType<typeof useDaemonStreamingState> | undefined;
      function Harness() {
        connection = useDaemonConnection();
        notices = useDaemonSessionNotices();
        streaming = useDaemonStreamingState();
        return (
          <I18nProvider language="en">
            <SessionRecoveryBanner />
          </I18nProvider>
        );
      }
      try {
        await renderWithProvider(<Harness />, {
          autoConnect: true,
          reconnectDelayMs: 1,
          maxReconnectDelayMs: 1,
        });
        expect(container!.querySelector('button')?.textContent).toBe(
          'Continue execution',
        );
        sdkMocks.MockDaemonSessionClient.load.mockImplementationOnce(
          async () => {
            reloadStarted.resolve();
            await allowReload.promise;
            secondSession.client = firstSession.client;
            return secondSession;
          },
        );
        await act(async () => {
          container!.querySelector('button')!.click();
          await flushPromises();
        });
        expect(continued).toHaveBeenCalledOnce();
        if (timing !== 'no-resync') {
          await act(async () => {
            resync.resolve();
            await reloadStarted.promise;
            if (timing === 'after-reattach') {
              allowReload.resolve();
              await reloaded.promise;
            }
            await flushPromises();
          });
        }
        await act(async () => {
          admission.reject(new TypeError('Admission response lost'));
          await flushPromises();
        });
        if (timing === 'during-reconnect') {
          await act(async () => {
            allowReload.resolve();
            await reloaded.promise;
            await flushPromises();
          });
        }
        expect(streaming).toBe('idle');
        expect(notices?.notices).toEqual([
          expect.objectContaining({
            operation: 'continue_session',
            severity: 'error',
          }),
        ]);
        expect(connection?.status).toBe('connected');
        expect(continued).toHaveBeenCalledOnce();
        expect(firstSession.submitPrompt).not.toHaveBeenCalled();
        expect(secondSession.submitPrompt).not.toHaveBeenCalled();
        if (timing !== 'no-resync') {
          expect(container!.querySelector('button')?.textContent).toBe(
            'Continue execution',
          );
        } else {
          expect(container!.querySelector('[role="alert"]')).not.toBeNull();
        }
      } finally {
        // Nothing observes the continuation promise once the banner unmounts,
        // so the cleanup rejection needs its own handler.
        // 日本語
        // バナーがアンマウントされると継続（continuation）の Promise を観測するものがなくなるので、後始末での reject には専用のハンドラが必要。
        admission.promise.catch(() => undefined);
        await act(async () => {
          root?.unmount();
          root = null;
          resync.resolve();
          allowReload.resolve();
          admission.reject(new TypeError('probe cleanup'));
          await flushPromises();
        });
      }
    },
  );

  // 【補足】継続の復旧情報の順序（競合）に関するテスト群。
  describe('continuation recovery ordering', () => {
    beforeEach(() => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
    });

    // 【補足】終端イベントとメタデータ取得が競合しても、別セッションの復旧情報をコピーしないことを確認する。
    it.each([true, false])(
      'does not copy recovery from another session when a terminal races metadata (%s)',
      async (immediateTerminal) => {
        const first: DaemonSessionContextStatus = {
          v: 1,
          sessionId: 'recoverable-session',
          workspaceCwd: '/mock-workspace',
          state: {},
          recovery: { kind: 'interrupted_prompt', canContinue: true },
        };
        const second: DaemonSessionContextStatus = {
          ...first,
          sessionId: 'completed-session',
          recovery: { kind: 'clean', canContinue: false },
        };
        const terminalRead = createDeferred<DaemonSessionContextStatus>();
        const context = vi
          .fn()
          .mockResolvedValueOnce(second)
          .mockImplementation(() => terminalRead.promise);
        const continued = vi.fn();
        sdkMocks.sessions.push(
          createMockSession({
            sessionId: first.sessionId,
            context: vi.fn(async () => first),
          }),
          Object.assign(
            createMockSession({
              sessionId: second.sessionId,
              lastEventId: 10,
              context,
              async *events(opts) {
                if (immediateTerminal) {
                  yield {
                    v: 1,
                    id: 11,
                    type: 'turn_complete',
                    data: {
                      sessionId: second.sessionId,
                      promptId: 'completed',
                      stopReason: 'end_turn',
                    },
                  };
                }
                yield {
                  v: 1,
                  type: 'replay_complete',
                  data: { sessionId: second.sessionId },
                };
                yield* createIdleEvents()(opts);
              },
            }),
            { continueSession: continued },
          ),
        );
        let actions: DaemonSessionActions | undefined;
        let connection: DaemonConnectionState | undefined;
        function Harness() {
          actions = useDaemonActions();
          connection = useDaemonConnection();
          return (
            <I18nProvider language="en">
              <SessionRecoveryBanner />
            </I18nProvider>
          );
        }
        try {
          await renderWithProvider(<Harness />, { autoConnect: true });
          expect(container!.querySelector('button')?.textContent).toBe(
            'Continue execution',
          );
          let switched!: Promise<void>;
          await act(async () => {
            switched = requireActions(actions).loadSession(second.sessionId);
            await flushPromises();
          });
          await switched;
          expect(context).toHaveBeenCalledTimes(immediateTerminal ? 3 : 2);
          expect(connection?.context?.sessionId).toBe(second.sessionId);
          expect(connection?.context?.recovery).toEqual(second.recovery);
          expect(
            container!.querySelector('[data-testid="session-recovery-banner"]'),
          ).toBeNull();
          expect(continued).not.toHaveBeenCalled();
        } finally {
          await act(async () => {
            terminalRead.resolve(second);
            await flushPromises();
          });
        }
      },
    );

    // 【補足】承認設定の取得が保留中でも、再接続時の復旧情報を保持することを確認する。
    it('retains reconnect recovery while approval configuration is pending', async () => {
      const sessionId = 'recovery-reconnect-config';
      const finish = createDeferred<void>();
      const close = createDeferred<void>();
      const resubscribed = createDeferred<void>();
      const replay = createDeferred<void>();
      const oldRead =
        createDeferred<Awaited<ReturnType<MockSession['context']>>>();
      const config = createDeferred<{ mode: string }>();
      const initial = {
        v: 1 as const,
        sessionId,
        workspaceCwd: '/mock-workspace',
        state: { modes: { currentModeId: 'default' } },
        recovery: { kind: 'clean' as const, canContinue: false },
      };
      const latest = {
        ...initial,
        recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
      };
      const context = vi
        .fn()
        .mockResolvedValueOnce(initial)
        .mockReturnValueOnce(oldRead.promise)
        .mockResolvedValue(latest);
      const events = vi.fn(async function* (
        opts: { signal?: AbortSignal } = {},
      ) {
        if (events.mock.calls.length === 1) {
          await finish.promise;
          yield {
            v: 1 as const,
            id: 11,
            type: 'turn_error' as const,
            data: { sessionId, promptId: 'failed', message: 'interrupted' },
          };
          await close.promise;
          return;
        }
        resubscribed.resolve();
        await replay.promise;
        yield {
          v: 1 as const,
          type: 'replay_complete' as const,
          data: { sessionId },
        };
        yield* createIdleEvents()(opts);
      });
      const session = createMockSession({ sessionId, context, events });
      sdkMocks.sessions.push(session);
      let actions: DaemonSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      vi.mocked(session.client!.setSessionApprovalMode).mockReturnValueOnce(
        config.promise,
      );
      let changing!: Promise<unknown>;
      await act(async () => {
        changing = requireActions(actions).setApprovalMode('auto-edit');
        finish.resolve();
        await flushPromises();
      });
      expect(context).toHaveBeenCalledTimes(2);
      await act(async () => {
        close.resolve();
        await resubscribed.promise;
        await flushPromises();
      });
      expect(context).toHaveBeenCalledTimes(3);
      expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledOnce();
      await act(async () => {
        config.resolve({ mode: 'auto-edit' });
        await changing;
        oldRead.resolve(latest);
        await flushPromises();
      });
      expect(connection?.currentMode).toBe('default');
      expect(connection?.context?.recovery).toEqual(latest.recovery);
      context.mockResolvedValue({
        ...latest,
        state: { modes: { currentModeId: 'auto-edit' } },
      });
      await act(async () => {
        replay.resolve();
        await flushPromises();
      });
      expect(context).toHaveBeenCalledTimes(4);
      expect(connection?.currentMode).toBe('auto-edit');
      expect(connection?.context?.recovery).toEqual(latest.recovery);
    });

    // 【補足】古い終端の読み取りが解決した後も、未知の受理状態を無効のままにすることを確認する。
    it('keeps unknown admission disabled after an older terminal read resolves', async () => {
      const sessionId = 'recovery-old-terminal';
      const finish = createDeferred<void>();
      const oldRead =
        createDeferred<Awaited<ReturnType<MockSession['context']>>>();
      const initial = {
        v: 1 as const,
        sessionId,
        workspaceCwd: '/mock-workspace',
        state: { models: { currentModelId: 'model-a' } },
        recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
      };
      const latest = {
        ...initial,
        state: { models: { currentModelId: 'model-b' } },
        recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
      };
      const context = vi
        .fn()
        .mockResolvedValueOnce(initial)
        .mockReturnValueOnce(oldRead.promise)
        .mockResolvedValue(latest);
      const continued = vi
        .fn()
        .mockRejectedValue(new TypeError('fetch failed'));
      sdkMocks.sessions.push(
        Object.assign(
          createMockSession({
            sessionId,
            context,
            async *events(opts) {
              await finish.promise;
              yield {
                v: 1,
                id: 11,
                type: 'turn_error',
                data: { sessionId, promptId: 'failed', message: 'interrupted' },
              };
              yield* createIdleEvents()(opts);
            },
          }),
          { continueSession: continued },
        ),
      );
      let actions: DaemonSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        return null;
      }
      await renderWithProvider(<Harness />, { autoConnect: true });
      await act(async () => {
        finish.resolve();
        await flushPromises();
      });
      expect(context).toHaveBeenCalledTimes(3);
      await act(async () => {
        await requireActions(actions).setModel('model-b');
      });
      expect(connection?.context?.recovery?.canContinue).toBe(true);
      await act(async () => {
        await expect(requireActions(actions).continueSession()).rejects.toThrow(
          'fetch failed',
        );
      });
      expect(connection?.context?.recovery?.canContinue).toBe(false);
      await act(async () => {
        oldRead.resolve(latest);
        await flushPromises();
      });
      const recoveryAfterOldRead = connection?.context?.recovery;
      let second: unknown;
      await act(async () => {
        second = await requireActions(actions)
          .continueSession()
          .catch((error: unknown) => error);
      });
      expect(recoveryAfterOldRead?.canContinue).toBe(false);
      expect(continued).toHaveBeenCalledOnce();
      expect(second).toMatchObject({
        message: expect.stringContaining('no resumable interrupted turn'),
      });
    });
    // 【補足】reject と終端のどちらが先に完了しても、後の終端の復旧情報を保持することを確認する。
    it.each(['rejection-first', 'terminal-first'] as const)(
      'keeps the later terminal recovery when %s completes',
      async (order) => {
        const sessionId = 'recovery-rejection-order';
        const finish = createDeferred<void>();
        const rejectedRead =
          createDeferred<Awaited<ReturnType<MockSession['context']>>>();
        const terminalRead =
          createDeferred<Awaited<ReturnType<MockSession['context']>>>();
        const initial = {
          v: 1 as const,
          sessionId,
          workspaceCwd: '/mock-workspace',
          state: {},
          recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
        };
        const context = vi
          .fn()
          .mockResolvedValueOnce(initial)
          .mockReturnValueOnce(rejectedRead.promise)
          .mockReturnValueOnce(terminalRead.promise)
          .mockResolvedValue(initial);
        const continued = vi.fn(async () => ({
          accepted: false,
          interruption: 'none',
        }));
        sdkMocks.sessions.push(
          Object.assign(
            createMockSession({
              sessionId,
              context,
              async *events(opts) {
                await finish.promise;
                yield {
                  v: 1,
                  id: 11,
                  type: 'turn_error',
                  data: {
                    sessionId,
                    promptId: 'failed',
                    message: 'interrupted',
                  },
                };
                yield* createIdleEvents()(opts);
              },
            }),
            { continueSession: continued },
          ),
        );
        let actions: DaemonSessionActions | undefined;
        let connection: DaemonConnectionState | undefined;
        function Harness() {
          actions = useDaemonActions();
          connection = useDaemonConnection();
          return null;
        }
        await renderWithProvider(<Harness />, { autoConnect: true });
        let pending!: Promise<unknown>;
        await act(async () => {
          pending = requireActions(actions).continueSession();
          await flushPromises();
        });
        expect(context).toHaveBeenCalledTimes(2);
        await act(async () => {
          finish.resolve();
          await flushPromises();
        });
        expect(context).toHaveBeenCalledTimes(4);
        if (order === 'terminal-first') {
          await act(async () => {
            terminalRead.resolve(initial);
            await flushPromises();
          });
          expect(connection?.context?.recovery).toEqual(initial.recovery);
        }
        await act(async () => {
          rejectedRead.resolve({
            ...initial,
            recovery: { kind: 'clean', canContinue: false },
          });
          await pending;
          await flushPromises();
        });
        if (order === 'rejection-first') {
          expect(connection?.context?.recovery?.canContinue).toBe(false);
          await act(async () => {
            terminalRead.resolve(initial);
            await flushPromises();
          });
        }
        expect(connection?.context?.recovery).toEqual(initial.recovery);
        expect(continued).toHaveBeenCalledOnce();
      },
    );
  });

  // 【補足】初回購読時の復旧情報に関するテスト群。
  describe('initial subscription recovery', () => {
    beforeEach(() => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
    });

    // 【補足】購読直後に届く終端（turn_error / turn_complete）を、履歴の有無と承認保留の有無の組み合わせで正しく扱うことを確認する。
    it.each([
      { terminalType: 'turn_error', history: false, approvalPending: false },
      { terminalType: 'turn_complete', history: false, approvalPending: false },
      { terminalType: 'turn_error', history: true, approvalPending: false },
      { terminalType: 'turn_error', history: false, approvalPending: true },
    ] as const)(
      'handles immediate $terminalType history=$history approvalPending=$approvalPending',
      async ({ terminalType, history, approvalPending }) => {
        const sessionId = `initial-recovery-${terminalType}-${history}-${approvalPending}`;
        const initial = {
          v: 1 as const,
          sessionId,
          workspaceCwd: '/mock-workspace',
          state: { modes: { currentModeId: 'default' } },
          recovery:
            terminalType === 'turn_error'
              ? { kind: 'clean' as const, canContinue: false }
              : { kind: 'interrupted_prompt' as const, canContinue: true },
        };
        const latest = {
          ...initial,
          recovery:
            terminalType === 'turn_error'
              ? { kind: 'interrupted_prompt' as const, canContinue: true }
              : { kind: 'clean' as const, canContinue: false },
        };
        const metadata = createDeferred<typeof initial>();
        const approval = createDeferred<{ mode: string }>();
        const replay = createDeferred<void>();
        // A daemon that confirmed an approval-mode write reports that mode on
        // every later context read. Reading this at call time (rather than
        // re-mocking after the write settles) keeps the post-write
        // reconciliation honest: it must not republish the pre-write mode.
        // 日本語
        // 承認モード（approval-mode）の書き込みを確定したデーモンは、その後のすべての context 読み取りでそのモードを報告する。
        // （書き込み確定後にモックを差し替えるのではなく）呼び出し時点でこれを読むことで、書き込み後の照合を厳密にする:
        // 照合は書き込み前のモードを再公開してはならない。
        let confirmedMode = 'default';
        const context = vi
          .fn()
          .mockImplementationOnce(() =>
            approvalPending ? metadata.promise : Promise.resolve(initial),
          )
          .mockImplementation(async () => ({
            ...latest,
            state: { modes: { currentModeId: confirmedMode } },
          }));
        let actions: DaemonSessionActions | undefined;
        let connection: DaemonConnectionState | undefined;
        let firstEventSeen = false;
        const session = createMockSession({
          sessionId,
          lastEventId: 10,
          context,
          async *events(opts) {
            firstEventSeen = true;
            yield {
              v: 1,
              id: history ? 10 : 11,
              type: terminalType,
              data: {
                sessionId,
                promptId: 'first-terminal',
                stopReason: 'end_turn',
                message: 'interrupted',
              },
            };
            if (approvalPending) {
              await replay.promise;
              yield {
                v: 1,
                type: 'replay_complete',
                data: { sessionId },
              };
            }
            yield* createIdleEvents()(opts);
          },
        });
        sdkMocks.sessions.push(session);
        function Harness() {
          actions = useDaemonActions();
          connection = useDaemonConnection();
          return null;
        }
        await renderWithProvider(<Harness />, { autoConnect: true });
        if (approvalPending) {
          expect(context).toHaveBeenCalledOnce();
          expect(firstEventSeen).toBe(false);
          vi.mocked(session.client!.setSessionApprovalMode).mockReturnValueOnce(
            approval.promise,
          );
          let changing!: Promise<unknown>;
          await act(async () => {
            changing = requireActions(actions).setApprovalMode('auto-edit');
            metadata.resolve(initial);
            await flushPromises();
          });
          await act(async () => {
            confirmedMode = 'auto-edit';
            approval.resolve({ mode: 'auto-edit' });
            await changing;
            await flushPromises();
          });
          // The confirmed write must survive the load's late metadata: neither
          // the stale snapshot nor the post-write reconciliation may republish
          // the pre-write mode (#16065).
          // 日本語
          // 確定した書き込みは、ロードの遅れて届くメタデータを越えて残らなければならない: 古いスナップショットも書き込み後の照合も、書き込み前のモードを再公開してはならない（#16065）。
          expect(connection?.currentMode).toBe('auto-edit');
          expect(connection?.context?.recovery).toEqual(latest.recovery);
          await act(async () => {
            replay.resolve();
            await flushPromises();
          });
          expect(connection?.currentMode).toBe('auto-edit');
        }
        expect(firstEventSeen).toBe(true);
        // The confirmed approval write now also gets its post-write
        // reconciliation read: the config-sync domain survives the load's late
        // metadata instead of being recreated underneath it (#16065).
        // 日本語
        // 確定した承認設定の書き込みは、書き込み後の照合読み取りも受けるようになった: config-sync ドメインは、ロードの遅れたメタデータの下で作り直されることなく残る（#16065）。
        expect(context).toHaveBeenCalledTimes(
          (history ? 1 : 2) + (approvalPending ? 2 : 0),
        );
        expect(connection?.context?.recovery).toEqual(
          history ? initial.recovery : latest.recovery,
        );
      },
    );
    // 【補足】即時開始と、後の再接続での終端の後も、復旧サポートを維持することを確認する。
    it('keeps recovery support after an immediate start and later reconnect terminal', async () => {
      const sessionId = 'initial-recovery-start-reconnect';
      const close = createDeferred<void>();
      const resubscribed = createDeferred<void>();
      const initial = {
        v: 1 as const,
        sessionId,
        workspaceCwd: '/mock-workspace',
        state: {},
        recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
      };
      const active = {
        ...initial,
        recovery: { ...initial.recovery, canContinue: false },
      };
      const context = vi
        .fn()
        .mockResolvedValueOnce(initial)
        .mockResolvedValueOnce(active)
        .mockResolvedValue(initial);
      const events = vi.fn(async function* (
        opts: { signal?: AbortSignal } = {},
      ) {
        if (events.mock.calls.length === 1) {
          yield {
            v: 1 as const,
            id: 11,
            type: 'pending_prompt_started' as const,
            data: { sessionId, promptId: 'first-turn' },
          };
          await close.promise;
          return;
        }
        resubscribed.resolve();
        yield {
          v: 1 as const,
          id: 12,
          type: 'turn_error' as const,
          data: { sessionId, promptId: 'first-turn', message: 'interrupted' },
        };
        yield* createIdleEvents()(opts);
      });
      sdkMocks.sessions.push(
        createMockSession({ sessionId, lastEventId: 10, context, events }),
      );
      let connection: DaemonConnectionState | undefined;
      function Harness() {
        connection = useDaemonConnection();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        reconnectDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      const recoveryAfterStart = connection?.context?.recovery;
      expect(context).toHaveBeenCalledOnce();
      await act(async () => {
        close.resolve();
        await resubscribed.promise;
        await flushPromises();
      });
      expect(recoveryAfterStart).toEqual(active.recovery);
      expect(context).toHaveBeenCalledTimes(3);
      expect(connection?.context?.recovery).toEqual(initial.recovery);
    });
  });

  // 【補足】継続失敗のフィードバックを、各イベント順序（バッチ/分割/新規作業なし/明確な拒否/まとめられた失敗）の後に整合させることを確認する。
  it.each([
    'batched',
    'split',
    'no-new-work',
    'definite-rejection',
    'coalesced-failure',
  ] as const)(
    'reconciles continuation failure feedback after %s events',
    async (mode) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      const sessionId = `banner-${mode}`;
      const start = createDeferred<void>();
      const finish = createDeferred<void>();
      const drained = createDeferred<void>();
      const admission = createDeferred<never>();
      const initial: DaemonSessionContextStatus = {
        v: 1,
        sessionId,
        workspaceCwd: '/mock-workspace',
        state: {},
        recovery: { kind: 'interrupted_prompt', canContinue: true },
      };
      const clean: DaemonSessionContextStatus = {
        ...initial,
        recovery: { kind: 'clean', canContinue: false },
      };
      const context = vi
        .fn()
        .mockResolvedValueOnce(initial)
        .mockResolvedValue(
          mode === 'definite-rejection'
            ? { ...initial, recovery: { ...initial.recovery! } }
            : clean,
        );
      const continued = vi.fn(() => admission.promise);
      const session = Object.assign(
        createMockSession({
          sessionId,
          lastEventId: 10,
          context,
          async *events(opts) {
            yield {
              v: 1,
              type: 'replay_complete',
              data: { sessionId, lastEventId: 10 },
            };
            await start.promise;
            yield {
              v: 1,
              id: 11,
              type: 'pending_prompt_started',
              originatorClientId: 'other-client',
              data: { sessionId, promptId: 'next-turn' },
            };
            if (mode === 'split') await finish.promise;
            yield {
              v: 1,
              id: 12,
              type: 'session_update',
              originatorClientId: 'other-client',
              data: {
                sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Reconciled result' },
                },
              },
            };
            yield {
              v: 1,
              id: 13,
              type: 'turn_complete',
              originatorClientId: 'other-client',
              data: {
                sessionId,
                promptId: 'next-turn',
                stopReason: 'end_turn',
              },
            };
            drained.resolve();
            yield* createIdleEvents()(opts);
          },
        }),
        { continueSession: continued },
      );
      sdkMocks.sessions.push(session);
      let ownerGuard: ReturnType<typeof useDaemonSessionOwnerGuard> | undefined;
      let captureSpy: { mockRestore(): void } | undefined;
      let catchObserved = false;
      let connection: DaemonConnectionState | undefined;
      let streaming: ReturnType<typeof useDaemonStreamingState> | undefined;
      const committedStreaming: Array<typeof streaming> = [];
      function Harness() {
        ownerGuard = useDaemonSessionOwnerGuard();
        connection = useDaemonConnection();
        streaming = useDaemonStreamingState();
        const blocks = useDaemonTranscriptBlocks();
        useLayoutEffect(() => {
          committedStreaming.push(streaming);
        });
        return (
          <I18nProvider language="en">
            <SessionRecoveryBanner />
            <pre data-testid="reconciled-result">{JSON.stringify(blocks)}</pre>
          </I18nProvider>
        );
      }
      try {
        await renderWithProvider(<Harness />, { autoConnect: true });
        expect(continued).not.toHaveBeenCalled();
        if (mode === 'coalesced-failure') {
          const capture = ownerGuard!.capture.bind(ownerGuard);
          captureSpy = vi
            .spyOn(ownerGuard!, 'capture')
            .mockImplementation((...args) => {
              const owner = capture(...args);
              return {
                isCurrent: () => {
                  const current = owner.isCurrent();
                  if (!catchObserved) {
                    catchObserved = true;
                    queueMicrotask(() => start.resolve());
                  }
                  return current;
                },
              };
            });
          await act(async () => {
            container!.querySelector('button')!.click();
            await flushPromises();
          });
          expect(catchObserved).toBe(false);
        }
        const commitsBeforeFailure = committedStreaming.length;
        await act(async () => {
          if (mode !== 'coalesced-failure')
            container!.querySelector('button')!.click();
          admission.reject(
            mode === 'definite-rejection'
              ? new DaemonHttpError(403, undefined, 'Continuation rejected')
              : new TypeError('Admission response lost'),
          );
          if (mode === 'coalesced-failure') await drained.promise;
          await flushPromises();
        });
        if (mode !== 'coalesced-failure') {
          expect(container!.querySelector('[role="alert"]')?.textContent).toBe(
            'Could not continue the conversation.',
          );
        } else {
          expect(catchObserved).toBe(true);
          expect(
            new Set(committedStreaming.slice(commitsBeforeFailure)),
          ).toEqual(new Set(['idle']));
        }
        expect(connection?.context?.recovery?.canContinue).toBe(
          mode === 'definite-rejection',
        );
        expect(streaming).toBe('idle');
        const commitsBeforeWork = committedStreaming.length;
        if (
          mode === 'batched' ||
          mode === 'split' ||
          mode === 'coalesced-failure'
        ) {
          await act(async () => {
            start.resolve();
            if (mode === 'batched') await drained.promise;
            await flushTranscriptDispatch();
          });
          if (mode === 'split') {
            expect(streaming).toBe('waiting');
            await act(async () => {
              finish.resolve();
              await drained.promise;
              await flushTranscriptDispatch();
            });
          }
          expect(streaming).toBe('idle');
          expect(connection?.context?.recovery).toEqual(clean.recovery);
          expect(
            container!.querySelector('[data-testid="reconciled-result"]')
              ?.textContent,
          ).toContain('Reconciled result');
          expect(container!.querySelector('[role="alert"]')).toBeNull();
          if (mode === 'batched') {
            expect(
              new Set(committedStreaming.slice(commitsBeforeWork)),
            ).toEqual(new Set(['idle']));
          }
        } else {
          await act(async () => {
            await flushTranscriptDispatch();
          });
          expect(container!.querySelector('[role="alert"]')).not.toBeNull();
        }
        expect(continued).toHaveBeenCalledOnce();
        expect(context).toHaveBeenCalledTimes(mode === 'no-new-work' ? 2 : 3);
        expect(container!.querySelector('button') !== null).toBe(
          mode === 'definite-rejection',
        );
      } finally {
        await act(async () => {
          root?.unmount();
          root = null;
          start.resolve();
          finish.resolve();
          await flushPromises();
        });
        captureSpy?.mockRestore();
      }
    },
  );

  // 【補足】受理前のキャンセルを 2 回行った後でも、ボタン表示を元に戻すことを確認する。
  it.each(['observed-dedup', 'fresh-event-control'] as const)(
    'restores the button after two pre-admission cancellations (%s)',
    async (mode) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      const sessionId = `cancel-${mode}`;
      const cancelled = [createDeferred<void>(), createDeferred<void>()];
      const delivered = [createDeferred<void>(), createDeferred<void>()];
      const initial = {
        v: 1 as const,
        sessionId,
        workspaceCwd: '/mock-workspace',
        state: {},
        recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
      };
      const context = vi.fn(async () => ({
        ...initial,
        recovery: { ...initial.recovery },
      }));
      const continued = vi.fn(
        (signal?: AbortSignal) =>
          new Promise<never>((_resolve, reject) => {
            if (signal?.aborted) reject(signal.reason);
            else
              signal?.addEventListener('abort', () => reject(signal.reason), {
                once: true,
              });
          }),
      );
      let cancellations = 0;
      const session = Object.assign(
        createMockSession({
          sessionId,
          lastEventId: 10,
          context,
          cancel: vi.fn(async () => {
            const index = cancellations++;
            if (index === 0 || mode === 'fresh-event-control')
              cancelled[index]!.resolve();
          }),
          async *events(opts) {
            yield {
              v: 1,
              type: 'replay_complete',
              data: { sessionId, lastEventId: 10 },
            };
            for (let i = 0; i < cancelled.length; i++) {
              await cancelled[i]!.promise;
              yield {
                v: 1,
                id: 11 + i,
                type: 'prompt_cancelled',
                data: { sessionId },
                originatorClientId: 'client-1',
              };
              delivered[i]!.resolve();
            }
            yield* createIdleEvents()(opts);
          },
        }),
        { continueSession: continued },
      );
      sdkMocks.sessions.push(session);
      let actions: DaemonSessionActions | undefined;
      let connection: DaemonConnectionState | undefined;
      let streaming: ReturnType<typeof useDaemonStreamingState> | undefined;
      function Harness() {
        actions = useDaemonActions();
        connection = useDaemonConnection();
        streaming = useDaemonStreamingState();
        return (
          <I18nProvider language="en">
            <SessionRecoveryBanner />
          </I18nProvider>
        );
      }
      try {
        await renderWithProvider(<Harness />, { autoConnect: true });
        expect(context).toHaveBeenCalledTimes(2);
        expect(continued).not.toHaveBeenCalled();
        for (let i = 0; i < 2; i++) {
          expect(container!.querySelector('button')?.textContent).toBe(
            'Continue execution',
          );
          await act(async () => {
            container!.querySelector('button')!.click();
            await flushPromises();
          });
          expect(continued).toHaveBeenCalledTimes(i + 1);
          expect(connection?.context?.recovery?.canContinue).toBe(false);
          await act(async () => {
            await requireActions(actions).cancel();
            if (i === 0 || mode === 'fresh-event-control')
              await delivered[i]!.promise;
            await flushPromises();
          });
          expect(session.submitPrompt).not.toHaveBeenCalled();
          expect(streaming).toBe('idle');
          expect(connection?.context?.recovery?.canContinue).toBe(true);
          expect(container!.querySelector('button')?.textContent).toBe(
            'Continue execution',
          );
        }
      } finally {
        await act(async () => {
          root?.unmount();
          root = null;
          for (const event of cancelled) event.resolve();
          await flushPromises();
        });
      }
    },
  );

  // 【補足】保留中のアクション投影（承認/質問）を、通知の observer がいる場合にだけ flush することを確認する。
  it.each(['approval', 'question', 'no observer'] as const)(
    'flushes pending action projections only for a notification observer (%s)',
    async (kind) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      const gate = createDeferred<void>();
      const consumed = createDeferred<void>();
      const notify = vi.fn();
      const session = createMockSession({
        sessionId: 'action-projection',
        async *events(opts) {
          yield {
            v: 1,
            type: 'replay_complete',
            data: { sessionId: 'action-projection' },
          };
          await gate.promise;
          yield {
            v: 1,
            type: 'permission_request',
            data: {
              sessionId: 'action-projection',
              requestId: 'pending-action',
              toolCall:
                kind === 'question'
                  ? {
                      _meta: { toolName: 'ask_user_question' },
                      rawInput: { questions: [{ question: 'Choose?' }] },
                    }
                  : { name: 'Bash', input: { command: 'echo hello' } },
              options: [
                { optionId: 'allow_once', label: 'Allow', kind: 'allow_once' },
              ],
            },
          };
          consumed.resolve();
          yield* createIdleEvents()(opts);
        },
      });
      sdkMocks.sessions.push(session);
      let store: DaemonTranscriptStore | undefined;
      function Harness() {
        store = useDaemonTranscriptStore();
        return null;
      }
      await renderWithProvider(
        <Harness />,
        { autoConnect: true },
        kind === 'no observer'
          ? undefined
          : createTurnNotificationObserver(notify),
      );
      vi.useFakeTimers();
      try {
        await act(async () => {
          gate.resolve();
          await consumed.promise;
          await flushPromises();
        });
        if (kind === 'no observer') {
          expect(
            store!
              .getSnapshot()
              .blocks.some((block) => block.kind === 'permission'),
          ).toBe(false);
          act(() => vi.advanceTimersByTime(16));
          expect(
            store!
              .getSnapshot()
              .blocks.some((block) => block.kind === 'permission'),
          ).toBe(true);
        } else {
          expect(notify).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ outcome: kind }),
          );
          expect(
            store!
              .getSnapshot()
              .blocks.some((block) => block.kind === 'permission'),
          ).toBe(true);
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // 【補足】ブラウザ通知の切り替えで、セッションのストリームを再起動しないことを確認する。
  it('toggles browser notifications without restarting the session stream', async () => {
    vi.stubGlobal('isSecureContext', true);
    vi.stubGlobal('crypto', webcrypto);
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const notifications = vi.fn();
    vi.stubGlobal(
      'Notification',
      Object.assign(notifications, { permission: 'granted' }),
    );
    localStorage.setItem('qwen-code-web-shell-browser-notifications', 'true');
    const offGate = createDeferred<void>(),
      onGate = createDeferred<void>();
    const events = vi.fn(async function* (opts: { signal?: AbortSignal } = {}) {
      yield {
        type: 'replay_complete',
        data: { sessionId: 'active-toggle' },
      } as DaemonEvent;
      await offGate.promise;
      yield {
        type: 'turn_complete',
        data: {
          sessionId: 'active-toggle',
          promptId: 'off',
          stopReason: 'end_turn',
        },
      } as DaemonEvent;
      await onGate.promise;
      yield {
        type: 'turn_complete',
        data: {
          sessionId: 'active-toggle',
          promptId: 'on',
          stopReason: 'end_turn',
        },
      } as DaemonEvent;
      yield* createIdleEvents()(opts);
    });
    const session = createMockSession({ sessionId: 'active-toggle', events });
    sdkMocks.sessions.push(session);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const show = async (enabled: boolean) => {
      await act(async () => {
        root!.render(
          <BrowserTurnNotifications active={enabled} language="en">
            <DaemonSessionProvider
              baseUrl="http://127.0.0.1:4170"
              autoConnect
              sessionId="active-toggle"
            >
              <span>child</span>
            </DaemonSessionProvider>
          </BrowserTurnNotifications>,
        );
        await flushPromises();
      });
    };
    await show(true);
    await show(false);
    await act(async () => {
      offGate.resolve();
      await flushPromises();
    });
    expect(notifications).not.toHaveBeenCalled();
    await show(true);
    await act(async () => {
      onGate.resolve();
      await vi.waitFor(() => expect(notifications).toHaveBeenCalledOnce());
    });
    expect(sdkMocks.MockDaemonSessionClient.load).toHaveBeenCalledTimes(1);
    expect(events).toHaveBeenCalledTimes(1);
    expect(session.detach).not.toHaveBeenCalled();
    localStorage.removeItem('qwen-code-web-shell-browser-notifications');
  });
  // 【補足】同じワークスペースの遅延クリアの後も、イベント分岐を保持することを確認する。
  it('preserves an event branch after same-workspace deferred clear', async () => {
    sdkMocks.capabilities.mockResolvedValue({
      workspaceCwd: '/workspace-a',
      features: ['multi_workspace_sessions'],
      workspaces: [
        { id: 'a', cwd: '/workspace-a', primary: true, trusted: true },
        { id: 'b', cwd: '/workspace-b', primary: false, trusted: true },
      ],
    });
    const session = createMockSession({
      sessionId: 'session-a',
      workspaceCwd: '/workspace-a',
      events: async function* events(opts) {
        yield {
          v: 1,
          type: 'git_branch_changed',
          data: { workspaceCwd: '/workspace-a', branch: 'feature/x' },
        };
        yield* createIdleEvents()(opts);
      },
    });
    sdkMocks.sessions.push(session);
    let connection: DaemonConnectionState | undefined;
    let actions: DaemonSessionActions | undefined;
    function Harness() {
      connection = useDaemonConnection();
      actions = useDaemonActions();
      return null;
    }
    await renderWithProvider(<Harness />, {
      autoConnect: true,
      sessionId: 'session-a',
      workspaceCwd: '/workspace-a',
      autoReconnect: false,
      prefetchGitBranch: false,
    });
    await act(async () => {
      await flushPromises();
    });
    expect(connection).toMatchObject({
      status: 'connected',
      workspaceCwd: '/workspace-a',
    });
    await vi.waitFor(() => expect(connection?.gitBranch).toBe('feature/x'));
    await act(async () => {
      await actions?.clearSession();
      await flushPromises();
    });
    expect(connection?.sessionId).toBeUndefined();
    expect(connection?.workspaceCwd).toBe('/workspace-a');
    expect(connection?.gitBranch).toBe('feature/x');
    expect(sdkMocks.workspaceGit).not.toHaveBeenCalled();
  });
  // 【補足】セッション切り替え（アクション/workspaceCwd/sessionContext 経由）の際、別ワークスペースのイベント分岐をクリアすることを確認する。
  it.each(['action', 'workspaceCwd', 'sessionContext'] as const)(
    'clears another workspace event branch during %s session switch',
    async (switchPath) => {
      sdkMocks.capabilities.mockResolvedValue({
        workspaceCwd: '/workspace-a',
        features: ['multi_workspace_sessions'],
        workspaces: [
          { id: 'a', cwd: '/workspace-a', primary: true, trusted: true },
          { id: 'b', cwd: '/workspace-b', primary: false, trusted: true },
        ],
      });
      const first = createMockSession({
        sessionId: 'session-a',
        workspaceCwd: '/workspace-a',
        events: async function* events(opts) {
          yield {
            v: 1,
            type: 'git_branch_changed',
            data: { workspaceCwd: '/workspace-a', branch: 'feature/x' },
          };
          yield* createIdleEvents()(opts);
        },
      });
      const second = createMockSession({
        sessionId: 'session-b',
        workspaceCwd: '/workspace-b',
      });
      sdkMocks.sessions.push(first, second);
      let connection: DaemonConnectionState | undefined;
      let actions: DaemonSessionActions | undefined;
      function Harness() {
        connection = useDaemonConnection();
        actions = useDaemonActions();
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        sessionId: 'session-a',
        workspaceCwd: '/workspace-a',
        autoReconnect: false,
        prefetchGitBranch: false,
      });
      await act(async () => {
        await flushPromises();
      });
      expect(connection).toMatchObject({
        status: 'connected',
        workspaceCwd: '/workspace-a',
      });
      await vi.waitFor(() => expect(connection?.gitBranch).toBe('feature/x'));
      if (switchPath === 'action') {
        let loaded: Promise<void> | undefined;
        act(() => {
          loaded = actions!.loadSession('session-b', {
            workspaceCwd: '/workspace-b',
          });
        });
        await act(async () => {
          await flushPromises();
        });
        await loaded;
      } else {
        await act(async () => {
          root!.render(
            <DaemonSessionProvider
              baseUrl="http://127.0.0.1:4170"
              autoConnect
              autoReconnect={false}
              prefetchGitBranch={false}
              sessionId="session-b"
              {...(switchPath === 'workspaceCwd'
                ? { workspaceCwd: '/workspace-b' }
                : {
                    sessionContext: {
                      kind: 'workspace' as const,
                      cwd: '/workspace-b',
                    },
                  })}
            >
              <Harness />
            </DaemonSessionProvider>,
          );
          await flushPromises();
        });
      }
      await act(async () => {
        await flushPromises();
      });
      expect(connection?.sessionId).toBe('session-b');
      expect(connection?.workspaceCwd).toBe('/workspace-b');
      expect(connection?.gitBranch).not.toBe('feature/x');
      expect(sdkMocks.workspaceGit).not.toHaveBeenCalled();
    },
  );

  // 【補足】Workflow モード（ワークフロー実行モード）の同期に関するテスト群。context の configOptions に含まれる
  // workflow_mode の要求値・有効性を、接続状態の workflowMode / workflowModeStatus へ正しく反映するかを検証する。
  describe('Workflow mode synchronization', () => {
    function modeOptions(requested: boolean) {
      return [
        {
          id: 'workflow_mode',
          type: 'select',
          currentValue: requested ? 'on' : 'off',
          options: [{ value: 'off' }, { value: 'on' }],
          _meta: {
            'qwen.workflowMode': { available: true, effective: requested },
          },
        },
      ];
    }

    function modeContext(requested: boolean): DaemonSessionContextStatus {
      return {
        v: 1,
        sessionId: 'session-1',
        workspaceCwd: '/mock-workspace',
        state: { configOptions: modeOptions(requested) },
      };
    }

    async function mountWorkflow(session: MockSession) {
      sdkMocks.sessions.push(session);
      let connection: DaemonConnectionState | undefined;
      let actions: DaemonSessionActions | undefined;
      const observed: Array<boolean | undefined> = [];
      function Harness() {
        connection = useDaemonConnection();
        actions = useDaemonActions();
        observed.push(connection.workflowMode?.requested);
        return null;
      }
      await renderWithProvider(<Harness />, {
        autoConnect: true,
        autoReconnect: false,
      });
      await act(async () => {
        await flushPromises();
      });
      return {
        getConnection: () => connection,
        getActions: () => requireActions(actions),
        observed,
      };
    }

    // 【補足】カーソルなしのストリームでも、replay_complete を待たずに epoch ヘッダーで ready になることを確認する。
    it('makes a cursorless stream ready from its epoch header without replay_complete', async () => {
      const context = vi.fn(async () => modeContext(true));
      const session = createMockSession({
        context,
        async *events(opts = {}) {
          opts.onEpoch?.('epoch-1');
          yield* createIdleEvents()(opts);
        },
      });
      const h = await mountWorkflow(session);
      expect(h.getConnection()).toMatchObject({
        workflowModeStatus: 'ready',
        workflowMode: { requested: true, available: true, effective: true },
      });
      expect(context).toHaveBeenCalledTimes(2);
    });

    // 【補足】ヘッダーなしの最初のフレームを使い、自分の設定の echo を受け入れ、push 前の context は拒否することを確認する。
    it('uses a headerless first frame, accepts own config echoes, and rejects a pre-push context', async () => {
      const push = createDeferred<void>();
      const snapshot = createDeferred<void>();
      const omission = createDeferred<void>();
      const context = vi.fn(async () => modeContext(false));
      const session = createMockSession({
        context,
        async *events(opts = {}) {
          yield {
            v: 1,
            id: 1,
            type: 'session_snapshot',
            data: { sessionId: 'session-1' },
          };
          await push.promise;
          yield {
            v: 1,
            id: 2,
            type: 'session_update',
            originatorClientId: 'client-1',
            data: {
              update: {
                sessionUpdate: 'config_option_update',
                configOptions: modeOptions(true),
              },
            },
          };
          await snapshot.promise;
          yield {
            v: 1,
            id: 3,
            type: 'session_snapshot',
            data: { sessionId: 'session-1' },
          };
          await omission.promise;
          yield {
            v: 1,
            id: 4,
            type: 'session_update',
            data: { sessionUpdate: 'config_option_update', configOptions: [] },
          };
          yield* createIdleEvents()(opts);
        },
      });
      const h = await mountWorkflow(session);
      expect(h.getConnection()?.workflowModeStatus).toBe('ready');
      const old = createDeferred<DaemonSessionContextStatus>();
      context.mockReturnValueOnce(old.promise);
      let read: Promise<unknown> | undefined;
      await act(async () => {
        read = h.getActions().getContext();
        push.resolve();
        await flushPromises();
      });
      expect(h.getConnection()?.workflowMode?.requested).toBe(true);
      await act(async () => {
        old.resolve(modeContext(false));
        await read;
        snapshot.resolve();
        await flushPromises();
      });
      expect(h.getConnection()).toMatchObject({
        workflowModeStatus: 'ready',
        workflowMode: { requested: true },
      });
      await act(async () => {
        omission.resolve();
        await flushPromises();
      });
      expect(h.getConnection()?.workflowModeStatus).toBe('unsupported');
      expect(h.getConnection()?.workflowMode).toBeUndefined();
      expect(h.getConnection()?.context?.state.configOptions).toEqual([]);
      expect(context).toHaveBeenCalledTimes(3);
    });

    // 【補足】ポリシー再取得の後も、投影したモードと生の config 配列が一致したままであることを確認する。
    it('keeps the projected mode and raw config array aligned after a policy refresh', async () => {
      const reload = createDeferred<void>();
      const context = vi.fn(async () => modeContext(false));
      const session = createMockSession({
        context,
        async *events(opts = {}) {
          opts.onEpoch?.('epoch-1');
          await reload.promise;
          yield { v: 1, id: 1, type: 'settings_reloaded', data: {} };
          yield* createIdleEvents()(opts);
        },
      });
      const h = await mountWorkflow(session);
      expect(h.getConnection()?.workflowMode?.requested).toBe(false);
      expect(context).toHaveBeenCalledTimes(2);
      context.mockResolvedValue(modeContext(true));
      await act(async () => {
        reload.resolve();
        await flushPromises();
      });
      expect(h.getConnection()).toMatchObject({
        workflowModeStatus: 'ready',
        workflowMode: { requested: true, effective: true },
      });
      expect(h.getConnection()?.context?.state.configOptions).toEqual(
        modeOptions(true),
      );
      expect(context).toHaveBeenCalledTimes(3);
    });

    // 【補足】より新しい復旧の後でも、ポリシー設定の読み取りを決着させることを確認する（成功/拒否/所有者違い）。
    it.each(['success', 'rejected', 'wrong owner'] as const)(
      'settles a policy config read after newer recovery on %s',
      async (outcome) => {
        const reload = createDeferred<void>();
        const terminal = createDeferred<void>();
        const initial = {
          ...modeContext(false),
          recovery: { kind: 'clean' as const, canContinue: false },
        };
        const context = vi.fn(async () => initial);
        const session = createMockSession({
          context,
          async *events(opts = {}) {
            opts.onEpoch?.('epoch-1');
            await reload.promise;
            yield { v: 1, id: 1, type: 'settings_reloaded', data: {} };
            await terminal.promise;
            yield {
              v: 1,
              id: 2,
              type: 'turn_complete',
              data: {
                sessionId: 'session-1',
                promptId: 'turn-1',
                stopReason: 'end_turn',
              },
            };
            yield* createIdleEvents()(opts);
          },
        });
        const h = await mountWorkflow(session);
        await act(async () => {
          await vi.waitFor(() => expect(context).toHaveBeenCalledTimes(2));
        });
        const older = createDeferred<DaemonSessionContextStatus>();
        const policy = createDeferred<DaemonSessionContextStatus>();
        context
          .mockReturnValueOnce(older.promise as Promise<typeof initial>)
          .mockReturnValueOnce(policy.promise as Promise<typeof initial>);
        let pending: Promise<unknown>;
        await act(async () => {
          pending = h.getActions().getContext();
          reload.resolve();
          await vi.waitFor(() => expect(context).toHaveBeenCalledTimes(4));
        });
        await act(async () => {
          terminal.resolve();
          await vi.waitFor(() => expect(context).toHaveBeenCalledTimes(5));
        });
        await act(async () => {
          if (outcome === 'rejected') policy.reject(new Error('read failed'));
          else
            policy.resolve({
              ...modeContext(true),
              ...(outcome === 'wrong owner'
                ? { sessionId: 'another-owner' }
                : {}),
            });
          older.resolve(modeContext(false));
          await pending;
          await flushPromises();
        });
        expect(h.getConnection()?.workflowModeStatus).toBe(
          outcome === 'success' ? 'ready' : 'unknown',
        );
        expect(h.getConnection()?.workflowMode?.requested).toBe(
          outcome === 'success',
        );
        expect(h.getConnection()?.context?.recovery).toEqual(initial.recovery);
      },
    );

    // 【補足】再開時の設定 replay はマーカーまで無視し、現在の値を 1 回だけ読むことを確認する。
    it('ignores resumed config replay until the marker and reads the current value once', async () => {
      const marker = createDeferred<void>();
      const context = vi.fn(async () => modeContext(true));
      const session = createMockSession({
        lastEventId: 10,
        context,
        async *events(opts = {}) {
          opts.onEpoch?.('epoch-1');
          yield {
            v: 1,
            id: 11,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'config_option_update',
                configOptions: modeOptions(false),
              },
            },
          };
          await marker.promise;
          yield {
            v: 1,
            id: 12,
            type: 'replay_complete',
            data: { sessionId: 'session-1' },
          };
          yield* createIdleEvents()(opts);
        },
      });
      const h = await mountWorkflow(session);
      expect(h.getConnection()?.workflowModeStatus).toBe('syncing');
      expect(h.observed).not.toContain(false);
      expect(context).toHaveBeenCalledTimes(1);
      await act(async () => {
        marker.resolve();
        await flushPromises();
      });
      expect(h.getConnection()).toMatchObject({
        workflowModeStatus: 'ready',
        workflowMode: { requested: true },
      });
      expect(h.observed).not.toContain(false);
      expect(context).toHaveBeenCalledTimes(2);
    });
  });

  // 【補足】テスト用の描画ヘルパー。DaemonSessionProvider（既定では autoConnect=false）で children を包み、
  // 必要なら DaemonAvailabilityContext（デーモン可用性）や TurnNotificationContext（ターン通知）でさらに包んで描画する。
  // autoConnect=true で sessionId を明示しない場合は、予約キュー先頭のセッション ID を自動で渡す。
  // 最後に Promise を数回分進めて、初期接続処理（capabilities 取得やセッションロード）を完了させる。
  // props は Partial<...>（全プロパティを任意にした型）なので、テストごとに必要な値だけ上書きできる。
  async function renderWithProvider(
    children: ReactNode,
    props: Partial<DaemonSessionProviderProps> = {},
    notifications?: TurnNotificationObserver,
    availability?: DaemonAvailability,
  ) {
    const defaultSessionId =
      props.autoConnect === true &&
      !Object.prototype.hasOwnProperty.call(props, 'sessionId') &&
      sdkMocks.sessions.length > 0
        ? sdkMocks.sessions[0]?.sessionId
        : undefined;

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const sessionProvider = (
      <DaemonSessionProvider
        baseUrl="http://127.0.0.1:4170"
        autoConnect={false}
        {...(defaultSessionId ? { sessionId: defaultSessionId } : {})}
        {...props}
      >
        {children}
      </DaemonSessionProvider>
    );
    const provider = availability ? (
      <DaemonAvailabilityContext.Provider value={availability}>
        {sessionProvider}
      </DaemonAvailabilityContext.Provider>
    ) : (
      sessionProvider
    );
    act(() => {
      root?.render(
        notifications ? (
          <TurnNotificationContext.Provider value={notifications}>
            {provider}
          </TurnNotificationContext.Provider>
        ) : (
          provider
        ),
      );
    });
    await act(async () => {
      await flushPromises();
    });
  }
});

// 【補足】フック経由で受け取った値が未初期化なら例外にする（TypeScript の undefined を外すための小さなガード）。
function requireActions<T>(actions: T | undefined): T {
  if (!actions) throw new Error('actions were not initialized');
  return actions;
}

// 【補足】「アシスタントの 1 チャンク + turn_complete」だけを含む replay スナップショットを作る。
// compactedReplay はロード時にデーモンが返す圧縮済み履歴、liveJournal は直近のライブイベント。
function createTextReplaySnapshot(text: string): MockSession['replaySnapshot'] {
  return {
    compactedReplay: [
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
          },
        },
      },
      {
        id: 2,
        v: 1,
        type: 'turn_complete',
        data: { stopReason: 'end_turn' },
      },
    ],
    liveJournal: [],
  };
}

// 【補足】reasoning_effort（推論の深さ）設定の選択肢を、デーモンが返す configOptions 形式で作る。
function reasoningConfigOptions(currentValue: string): unknown[] {
  return [
    {
      id: 'reasoning_effort',
      currentValue,
      options: [
        { value: 'none' },
        { value: 'low' },
        { value: 'medium' },
        { value: 'xhigh' },
      ],
      _meta: {
        'qwenCode/reasoning': { defaultEffort: 'xhigh' },
      },
    },
  ];
}

// 【補足】ワークスペースのプロバイダー一覧（モデルの事前表示 = reasoning preview 付き）の応答を作る。
// セッション接続前にもモデル選択 UI を出せるかを確認するテストで使う。
function workspaceProvidersWithReasoningPreview() {
  return {
    v: 1,
    workspaceCwd: '/mock-workspace',
    initialized: true,
    current: { modelId: 'qwen3.8-max' },
    providers: [
      {
        kind: 'model_provider',
        status: 'ok',
        authType: 'qwen-oauth',
        current: true,
        models: [
          {
            modelId: 'qwen3.8-max',
            baseModelId: 'qwen3.8-max',
            name: 'Qwen 3.8 Max',
            isCurrent: true,
            isRuntime: false,
            configOptions: reasoningConfigOptions('xhigh'),
          },
        ],
      },
    ],
  };
}

// 【補足】セッションの context() 応答として、利用可能モデルを含む状態を作る。
function sessionContextWithModels(sessionId: string) {
  return {
    v: 1 as const,
    sessionId,
    workspaceCwd: '/mock-workspace',
    state: {
      models: {
        currentModelId: 'qwen3.8-max',
        availableModels: [
          {
            modelId: 'qwen3.8-max',
            baseModelId: 'qwen3.8-max',
            name: 'Qwen 3.8 Max',
            contextLimit: 131_072,
          },
        ],
      },
    },
  };
}

// 【補足】MockSession を既定値付きで作るファクトリ。opts で渡した値が優先され（`??` は左辺が
// null/undefined のときだけ右辺を使う演算子）、未指定のメソッドは成功を返す vi.fn() になる。
// - events 未指定時は createIdleEvents()（中断まで何も流さない SSE）
// - consumeReplaySnapshot() は一度スナップショットを返したら空にする（本物の SDK と同じ「1 回限り」の性質）
// - getTranscriptPage() は紐付いたクライアントの getSessionTranscriptPage に委譲する
function createMockSession(opts: Partial<MockSession> = {}): MockSession {
  const session: MockSession = {
    sessionId: opts.sessionId ?? 'session-1',
    workspaceCwd: opts.workspaceCwd ?? '/mock-workspace',
    clientId: opts.clientId ?? 'client-1',
    state: opts.state ?? {},
    hasActivePrompt: opts.hasActivePrompt ?? false,
    backgroundTurn: opts.backgroundTurn,
    restoredArtifacts: opts.restoredArtifacts,
    historyHasMore: opts.historyHasMore ?? false,
    historyAnchorRecordId: opts.historyAnchorRecordId,
    replayProjectionWatermark: opts.replayProjectionWatermark,
    replayDegraded: opts.replayDegraded ?? false,
    replaySnapshotComplete: opts.replaySnapshotComplete ?? true,
    replayPartial: opts.replayPartial ?? false,
    replayError: opts.replayError,
    eventEpoch: opts.eventEpoch ?? 'epoch-1',
    askModRow: opts.askModRow,
    session:
      opts.session ??
      ({
        sessionId: opts.sessionId ?? 'session-1',
        workspaceCwd: opts.workspaceCwd ?? '/mock-workspace',
        sourceType: 'default',
      } as Record<string, unknown>),
    lastEventId: opts.lastEventId,
    setLastEventId:
      opts.setLastEventId ??
      vi.fn((lastEventId: number | undefined) => {
        session.lastEventId = lastEventId;
      }),
    prompt:
      opts.prompt ??
      vi.fn(async () => ({
        stopReason: 'end_turn',
      })),
    submitPrompt:
      opts.submitPrompt ??
      vi.fn(async () => ({
        promptId: 'prompt-1',
        lastEventId: 0,
      })),
    removePendingPrompt:
      opts.removePendingPrompt ?? vi.fn(async () => ({ removed: true })),
    removeMidTurnMessage:
      opts.removeMidTurnMessage ?? vi.fn(async () => ({ removed: true })),
    cancel: opts.cancel ?? vi.fn(async () => {}),
    setModel:
      opts.setModel ??
      vi.fn(async (modelId: string) => ({
        modelId,
      })),
    heartbeat: opts.heartbeat ?? vi.fn(async () => ({ ok: true })),
    shellCommand: opts.shellCommand ?? vi.fn(async () => undefined),
    goal:
      opts.goal ??
      vi.fn(async () => ({
        snapshot: { v: 2 as const, goal: null, activity: 'idle' as const },
      })),
    controlGoal:
      opts.controlGoal ??
      vi.fn(async () => ({
        snapshot: { v: 2 as const, goal: null, activity: 'idle' as const },
      })),
    context:
      opts.context ??
      vi.fn(async () => ({
        v: 1 as const,
        sessionId: opts.sessionId ?? 'session-1',
        workspaceCwd: opts.workspaceCwd ?? '/mock-workspace',
        state: {},
      })),
    subscribeGeneratedUiRevocation: opts.subscribeGeneratedUiRevocation,
    supportedCommands:
      opts.supportedCommands ??
      vi.fn(async () => ({
        v: 1 as const,
        sessionId: opts.sessionId ?? 'session-1',
        availableCommands: [],
        availableSkills: [],
      })),
    respondToSessionPermission:
      opts.respondToSessionPermission ?? vi.fn(async () => true),
    close: opts.close ?? vi.fn(async () => undefined),
    detach: opts.detach ?? vi.fn(async () => undefined),
    updateMetadata:
      opts.updateMetadata ??
      vi.fn(async (metadata: { displayName?: string }) => metadata),
    getTranscriptPage:
      opts.getTranscriptPage ??
      vi.fn(async (pageOpts: unknown) => {
        if (!session.client) throw new Error('Session client is unavailable');
        return (await session.client.getSessionTranscriptPage(
          session.sessionId,
          pageOpts,
        )) as {
          events: DaemonEvent[];
          hasMore: boolean;
          nextCursor?: string;
          partial?: true;
          replayError?: string;
        };
      }),
    getTurnIndexPage:
      opts.getTurnIndexPage ??
      vi.fn(async () => ({
        v: 1 as const,
        sessionId: opts.sessionId ?? 'session-1',
        snapshot: 'snapshot-1',
        totalTurns: 0,
        start: 0,
        turns: [],
      })),
    replaySnapshot: opts.replaySnapshot ?? {
      compactedReplay: [],
      liveJournal: [],
    },
    consumeReplaySnapshot: vi.fn(() => {
      const snapshot = session.replaySnapshot;
      session.replaySnapshot = { compactedReplay: [], liveJournal: [] };
      return snapshot;
    }),
    events: opts.events ?? createIdleEvents(),
  };
  return session;
}

// 【補足】中断されるまで何も流さない SSE ストリームを返す。`yield* []` は generator にするためだけの形式的な文。
function createIdleEvents(): MockSession['events'] {
  return async function* idleEvents(opts: { signal?: AbortSignal } = {}) {
    await untilAborted(opts.signal);
    yield* [];
  };
}

// A fixture stream that returns as soon as it has delivered its events leaves
// the provider's reconnect loop spinning at the fixture's reconnect delay, so a
// `wait(50)` between assertions re-subscribes tens of thousands of times and
// starves the rest of the worker. Stay-alive fixtures park on their own abort
// signal instead, which the provider raises on unmount.
// 日本語
// 渡された分のイベントを出した直後に終了するストリームだと、プロバイダーの再接続ループが
// フィクスチャの再接続遅延の間隔で回り続ける。そのため assertion の間に `wait(50)` を挟むと
// 数万回も再購読してワーカーの他の処理を飢えさせてしまう。生かし続けるフィクスチャは
// 自分の AbortSignal で待機させる。プロバイダーはアンマウント時にこのシグナルを中断する。
function untilAborted(signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    signal?.addEventListener('abort', () => resolve(), { once: true });
  });
}

// 【補足】購読が開始されたことを started で通知し、その後は中断まで待機する SSE ストリーム。
function createPendingEvents(
  started: ReturnType<typeof createDeferred<void>>,
): MockSession['events'] {
  return async function* pendingEvents(opts: { signal?: AbortSignal } = {}) {
    started.resolve();
    await untilAborted(opts.signal);
    yield* [];
  };
}

// Shared fixture for the resync-then-replay settlement tests: one submit
// bound to `prompt-1`, a live stream that reports `state_resync_required`
// once `resyncGate` resolves, and a reload whose snapshot carries the replayed
// terminal. Returning the sessions and gates together keeps the two settlement
// tests from re-inlining the snapshot literal; the submitter promise stays in
// the caller where it must be awaited.
// 日本語
// 「resync 後の replay による決着（settlement）」テスト群で共有するフィクスチャ。
// `prompt-1` に紐付く 1 回の submit、`resyncGate` の解決後に `state_resync_required` を報告する
// ライブストリーム、そして replay された終端イベント（terminal）をスナップショットに含む再ロードを用意する。
// セッションとゲートをまとめて返すことで、2 つの決着テストがスナップショットのリテラルを
// 重複して書かずに済む。submit した側の Promise は await が必要なので呼び出し元に残している。
function createResyncReplayFixture(opts: {
  sessionId: string;
  reason: string;
  terminalStopReason: 'end_turn' | 'cancelled';
}): {
  sessions: MockSession[];
  resyncGate: ReturnType<typeof createDeferred<void>>;
  reloaded: ReturnType<typeof createDeferred<void>>;
} {
  const resyncGate = createDeferred<void>();
  const reloaded = createDeferred<void>();
  const firstSession = createMockSession({
    sessionId: opts.sessionId,
    submitPrompt: vi.fn(async () => ({
      promptId: 'prompt-1',
      lastEventId: 9,
    })),
    events: async function* resyncRequiredAfterGate(
      eventOpts: { signal?: AbortSignal } = {},
    ) {
      await Promise.race([
        resyncGate.promise,
        new Promise<void>((resolve) =>
          eventOpts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        ),
      ]);
      if (eventOpts.signal?.aborted) return;
      yield {
        id: 10,
        v: 1,
        type: 'state_resync_required',
        data: { reason: opts.reason },
      } satisfies DaemonEvent;
    },
  });
  const compactedReplay: DaemonEvent[] = [
    {
      id: 11,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'replayed answer' },
        },
      },
    },
  ];
  compactedReplay.push({
    id: 12,
    v: 1,
    type: 'turn_complete',
    data: { promptId: 'prompt-1', stopReason: opts.terminalStopReason },
  });
  const reloadedSession = createMockSession({
    sessionId: opts.sessionId,
    events: createPendingEvents(reloaded),
    replaySnapshot: { compactedReplay, liveJournal: [] },
  });
  return { sessions: [firstSession, reloadedSession], resyncGate, reloaded };
}

// 【補足】turnComplete が解決されたら turn_complete（ターン完了）イベントを 1 つ流し、その後は待機する SSE ストリーム。
function createTurnCompleteEvents(
  turnComplete: ReturnType<typeof createDeferred<void>>,
  promptId = 'prompt-1',
): MockSession['events'] {
  return async function* turnCompleteEvents(
    opts: { signal?: AbortSignal } = {},
  ) {
    await Promise.race([
      turnComplete.promise,
      new Promise<void>((resolve) =>
        opts.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        }),
      ),
    ]);
    if (opts.signal?.aborted) return;
    yield {
      v: 1,
      id: 11,
      type: 'turn_complete',
      timestamp: '2025-01-01T00:00:00.000Z',
      sessionId: 'session-1',
      data: { promptId, stopReason: 'end_turn' },
    };
    await untilAborted(opts.signal);
  };
}

// 【補足】すぐに終了する SSE ストリーム（ストリーム切断 → 再接続の経路を誘発するのに使う）。
function createClosedEvents(): MockSession['events'] {
  return async function* closedEvents() {
    await Promise.resolve();
    yield* [];
  };
}

// 【補足】テスト側から close() を呼ぶまで開いたままの SSE ストリーム（closed が解決すると中断待ちに移る）。
function createClosableEvents(): {
  events: MockSession['events'];
  close: () => void;
  closed: ReturnType<typeof createDeferred<void>>;
} {
  const closed = createDeferred<void>();
  return {
    events: async function* closableEvents(
      opts: { signal?: AbortSignal } = {},
    ) {
      await closed.promise;
      await untilAborted(opts.signal);
      yield* [];
    },
    close: closed.resolve,
    closed,
  };
}

// 【補足】外から resolve/reject できる Promise（Deferred）を作る。非同期処理の進行タイミングを
// テストから細かく制御するために多用される。`let resolve!:` の `!` は「後で必ず代入される」と
// コンパイラに伝える明確な代入アサーション（definite assignment assertion）。
function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value?: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value?: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = (value) => res(value as T | PromiseLike<T>);
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 【補足】マイクロタスクを 2 回分進め、await チェーンの続きを実行させる。
async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

// Transcript dispatch is batched onto a short timer so a burst of
// SSE events coalesces into one reducer pass. Stay-alive mock generators never
// end the consumer loop (which would flush synchronously), so tests that assert
// transcript state mid-stream drain the batched dispatch here.
// Two hops are required because the dispatch timer and the first timer can be
// registered from concurrently draining microtask chains in either order.
// 日本語
// transcript へのディスパッチ（反映）は短いタイマーでまとめて行われ、SSE イベントの連続到着を
// 1 回の reducer 処理にまとめる（coalesce）。生かし続けるモック generator は消費ループを終わらせない
// （終われば同期的に flush される）ので、ストリーム途中の transcript 状態を検証するテストは
// ここでバッチ化されたディスパッチを吐き出させる。
// ディスパッチ用タイマーと最初のタイマーは、並行して進むマイクロタスクのチェーンから
// どちらの順番でも登録されうるため、2 段階の待機が必要になる。
async function flushTranscriptDispatch(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
  await Promise.resolve();
}

// 【補足】指定ミリ秒の実時間待機（再接続タイマーなどが動く余地を与えるのに使う）。
async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

// 【補足】fetch などが中断されたときと同じ形（name='AbortError'）のエラーを作る。
function createAbortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}
