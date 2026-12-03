/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AcpSessionBridge,
  BridgePendingInteraction,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import type { SessionListItem } from '@qwen-code/qwen-code-core';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  LIVE_SESSION_SOURCE_PREFIX,
  LiveSessionCoordinator,
  type LiveSessionHostControl,
} from './live-session-coordinator.js';
import {
  QwenRealtimeError,
  type QwenRealtimeCallbacks,
  type QwenRealtimeSession,
  type RealtimeTranscriptEntry,
} from './qwen-realtime-session.js';
import { LiveHostCoordinator } from './live-host-coordinator.js';
import {
  LIVE_HOST_PROTOCOL_VERSION,
  LIVE_WEB_HOST_BUNDLE_ID,
} from './types.js';

// 【補足】このファイルの役割: Live Voice の 1 回の通話（call）を管理する LiveSessionCoordinator
// （./live-session-coordinator.ts）のテスト。本番では server.ts が Host（ブラウザ/ネイティブ）からの
// 開始・停止・音声入力を受けてこのクラスを操作する。
// 登場人物（すべてフェイクで置き換える）:
// - Realtime セッション: DashScope Realtime API（音声モデル）。テストでは callbacks を直接呼んで
//   「音声認識完了」「応答開始」「委任（delegate）ツール呼び出し」などのイベントを擬似的に発生させる
// - コーディネーターセッション: ACP ブリッジ上の Qwen Code セッション。委任された作業を実行する
// - Host（LiveSessionHostControl）: 状態表示・字幕・音声出力・失敗通知の受け手
// 主な検証観点:
// - 通話開始時に projectless な Live セッションを作り、Realtime をつなぐ流れ
// - 委任（handoff）: 音声モデルの依頼をコーディネーターに送り、途中経過と完了を音声モデルへ返す
// - ステアリング（steering）: 作業中の追加指示を実行中ターンへ割り込ませる／次ターンとして送る
// - 通話停止時に最後の発話の確定を待つ（drain）処理、古い応答・古い入力イベントの無視
// - 会話記録（トランスクリプト）の保存、失敗時のロールバック
// 【補足】テスト中の中国語文字列は、主要ユーザーの言語での実際の会話を模したサンプル入力。

// 【補足】vi.mock のファクトリから参照するモックは vi.hoisted で先に作る（巻き上げ対策）。
// - readPersistedParentSessionId: 保存済みセッションの親 ID 読み取り（再開時の判定用）
// - buildRealtimeStartupContext: 通話開始時に音声モデルへ渡す初期コンテキストの生成（固定文字列を返す）
const readPersistedParentSessionId = vi.hoisted(() => vi.fn());
const buildRealtimeStartupContext = vi.hoisted(() =>
  vi.fn(async () => '<startup_context>test context</startup_context>'),
);

// 【補足】core の SessionService を、一覧は空・削除は常に成功・親 ID は上のモックを返すフェイクに差し替える。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    SessionService: class {
      async listSessions() {
        return { items: [], hasMore: false };
      }

      async removeSession() {
        return true;
      }

      readParentSessionId(sessionId: string) {
        return readPersistedParentSessionId(sessionId);
      }
    },
  };
});

vi.mock('./realtime-startup-context.js', () => ({
  buildRealtimeStartupContext,
}));

// 【補足】フェイクブリッジの subscribeEvents の購読者 1 件分。queue に溜まったイベントを順に返し、
// 空のときは wake（Promise の resolve 関数）を保存して次のイベントが来るまで待つ。
interface Subscriber {
  queue: BridgeEvent[];
  wake?: () => void;
}

// 【補足】sendPrompt で始まり、まだ終わっていないコーディネーターのターン。
// テストが finishTurn() で resolve を呼ぶまで完了しない（ターン終了のタイミングをテスト側で制御するため）。
interface PendingTurn {
  promptId: string;
  resolve: () => void;
}

// 【補足】QwenRealtimeSession の各メソッドを vi.fn に置き換えた型。`&`（交差型）で
// 元の型に「モック関数でもある」ことを足し、mock.calls などに型安全にアクセスできるようにしている。
type FakeRealtimeSession = QwenRealtimeSession & {
  pushAudio: ReturnType<typeof vi.fn>;
  pushImage: ReturnType<typeof vi.fn>;
  commitInputAudio: ReturnType<typeof vi.fn>;
  clearInputAudio: ReturnType<typeof vi.fn>;
  cancelResponse: ReturnType<typeof vi.fn>;
  sendHandoffUpdate: ReturnType<typeof vi.fn>;
  completeHandoff: ReturnType<typeof vi.fn>;
  sendBackendContext: ReturnType<typeof vi.fn>;
  speakToUser: ReturnType<typeof vi.fn>;
  takeTranscriptTail: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
};

// 【補足】非同期処理の完了を待つ共通ヘルパー。条件が満たされるまで最大 2 秒リトライする。
function waitFor(assertion: () => void): Promise<void> {
  return vi.waitFor(assertion, { timeout: 2_000 });
}

// 【補足】LiveSessionCoordinator とフェイク一式を組み立てるハーネス。
// options:
// - recent: 「最近のセッション」一覧（再開モード用）
// - enqueueAccepted: 実行中ターンへの割り込みメッセージ（enqueueMidTurnMessage）を受理するか
// - providerError: Realtime 接続時に投げるエラー
// - transcriptTail: 停止時に Realtime から取り出す未保存の会話末尾
// - transcriptPersistenceError: 会話記録の保存（appendSessionLiveTranscript）で投げるエラー
// - pendingInteractions: セッション概要に含める「ユーザーの応答待ち（権限確認など）」
// - gracefulStopDrainMs: 停止時に最後の発話確定を待つ最大時間
// - voice: Realtime の声
// 主な仕組み:
// - publish(): 全購読者にブリッジイベントを配る（エージェントの出力を擬似的に流す）
// - bridge.sendPrompt: リクエスト内容を promptRequests に記録し、受理通知後に pendingTurns に積んで待機
// - openRealtimeSession: 渡された callbacks を保存し、すぐ onReady を呼んでフェイクの realtime を返す
// - finishTurn(index, events): index 番目のターンについて、メッセージ・ツール呼び出し・ツール完了の
//   イベントを流し、turn_complete を出してからターンを完了させる
function makeHarness(
  options: {
    recent?: SessionListItem[];
    enqueueAccepted?: boolean;
    providerError?: unknown;
    transcriptTail?: RealtimeTranscriptEntry[];
    transcriptPersistenceError?: Error;
    pendingInteractions?: BridgePendingInteraction[];
    gracefulStopDrainMs?: number;
    voice?: string;
  } = {},
) {
  const subscribers = new Set<Subscriber>();
  const pendingTurns: PendingTurn[] = [];
  const promptRequests: Array<{
    sessionId: string;
    prompt: string;
    modelPrompt?: string;
    deadlineMs?: number;
  }> = [];
  let settleQueuedMidTurn: (() => void) | undefined;
  const publish = (event: Omit<BridgeEvent, 'v'>) => {
    for (const subscriber of subscribers) {
      subscriber.queue.push({ v: 1, ...event });
      subscriber.wake?.();
      subscriber.wake = undefined;
    }
  };

  const bridge = {
    spawnOrAttach: vi.fn(async () => ({
      sessionId: 'live-new',
      attached: false,
      sourcePersisted: true,
    })),
    resumeSession: vi.fn(async () => ({
      sessionId: 'live-old',
      attached: false,
    })),
    updateSessionMetadata: vi.fn(),
    setSessionLiveConversationActive: vi.fn(async () => undefined),
    appendSessionLiveTranscript: vi.fn(async () => {
      if (options.transcriptPersistenceError) {
        throw options.transcriptPersistenceError;
      }
    }),
    changeSessionCwd: vi.fn(
      async (sessionId: string, request: { path: string }) => ({
        sessionId,
        previousCwd: '/conversations',
        newCwd: request.path,
        warnings: [],
      }),
    ),
    killSession: vi.fn(async () => true),
    detachClient: vi.fn(async () => undefined),
    // Present so a rollback mark cannot fail silently inside its swallowing
    // catch — the production bridge always implements it.
    // ロールバック時の印付けが、例外を握りつぶす catch の中で黙って失敗しないよう用意しておく
    // （本番のブリッジは常にこのメソッドを実装している）。
    markSessionCatalogChanged: vi.fn(),
    getSessionLastEventId: vi.fn(() => 0),
    getSessionSummary: vi.fn(() => ({
      pendingInteractions: options.pendingInteractions ?? [],
    })),
    enqueueMidTurnMessage: vi.fn(
      (
        _sessionId: string,
        _message: string,
        _context: unknown,
        _messageId: string | undefined,
        enqueueOptions?: { onSettledWithoutDrain?: () => void },
      ) => {
        settleQueuedMidTurn = enqueueOptions?.onSettledWithoutDrain;
        return {
          accepted: options.enqueueAccepted ?? true,
          queued: options.enqueueAccepted ?? true,
        };
      },
    ),
    async *subscribeEvents(
      _sessionId: string,
      request?: { signal?: AbortSignal },
    ) {
      const subscriber: Subscriber = { queue: [] };
      subscribers.add(subscriber);
      const onAbort = () => {
        subscriber.wake?.();
        subscriber.wake = undefined;
      };
      request?.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        while (!request?.signal?.aborted) {
          const next = subscriber.queue.shift();
          if (next) {
            yield next;
            continue;
          }
          await new Promise<void>((resolve) => {
            subscriber.wake = resolve;
          });
        }
      } finally {
        request?.signal?.removeEventListener('abort', onAbort);
        subscribers.delete(subscriber);
      }
    },
    sendPrompt: vi.fn(
      async (
        sessionId: string,
        request: { prompt: Array<{ text?: string }> },
        _signal: AbortSignal,
        context: {
          promptId: string;
          modelPrompt?: string;
          deadlineMs?: number;
          onPromptAdmitted?: () => void;
        },
      ) => {
        promptRequests.push({
          sessionId,
          prompt: request.prompt.map((part) => part.text ?? '').join(''),
          modelPrompt: context.modelPrompt,
          deadlineMs: context.deadlineMs,
        });
        context.onPromptAdmitted?.();
        await new Promise<void>((resolve) => {
          pendingTurns.push({ promptId: context.promptId, resolve });
        });
        return { stopReason: 'end_turn' };
      },
    ),
  } as unknown as AcpSessionBridge;

  const runtime = {
    workspaceId: 'conversations-workspace',
    workspaceCwd: '/conversations',
    bridge,
  } as WorkspaceRuntime;
  const workspaceRegistry = {
    list: () => [runtime],
  } as unknown as WorkspaceRegistry;
  const host = {
    setScreenFeedState: vi.fn(() => true),
    setCallState: vi.fn<LiveSessionHostControl['setCallState']>(() => true),
    setCoordinator: vi.fn<LiveSessionHostControl['setCoordinator']>(() => true),
    setPendingPermission: vi.fn(() => true),
    setWorkers: vi.fn(() => true),
    sendOutputAudio: vi.fn(() => true),
    clearOutput: vi.fn(),
    failCall: vi.fn<LiveSessionHostControl['failCall']>(() => true),
    setProviderReachability:
      vi.fn<LiveSessionHostControl['setProviderReachability']>(),
    setTranscript: vi.fn(() => true),
    setCaption: vi.fn(() => true),
    setStatusText: vi.fn(() => true),
  } satisfies LiveSessionHostControl;
  let callbacks: QwenRealtimeCallbacks | undefined;
  let resolveClosed!: (value: { reason: 'client' }) => void;
  const realtime = {
    callEpoch: 1,
    closed: new Promise<{ reason: 'client' }>((resolve) => {
      resolveClosed = resolve;
    }),
    pushAudio: vi.fn(() => true),
    pushImage: vi.fn(() => true),
    commitInputAudio: vi.fn(() => true),
    clearInputAudio: vi.fn(() => true),
    cancelResponse: vi.fn(() => true),
    sendHandoffUpdate: vi.fn(() => true),
    completeHandoff: vi.fn(() => true),
    sendBackendContext: vi.fn(() => true),
    speakToUser: vi.fn(() => true),
    takeTranscriptTail: vi.fn(() => options.transcriptTail ?? []),
    close: vi.fn(() => resolveClosed({ reason: 'client' })),
  } satisfies FakeRealtimeSession;
  const openRealtimeSession = vi.fn(
    async (
      _config: unknown,
      nextCallbacks: QwenRealtimeCallbacks,
    ): Promise<QwenRealtimeSession> => {
      if (options.providerError) throw options.providerError;
      callbacks = nextCallbacks;
      nextCallbacks.onReady?.({ callEpoch: 1, sessionId: 'realtime-1' });
      return realtime;
    },
  );
  const coordinator = new LiveSessionCoordinator({
    host,
    ensureConversationRuntime: vi.fn(async () => runtime),
    workspaceRegistry,
    getProviderCredential: vi.fn(
      () =>
        ({
          endpoint: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
          apiKey: 'secret',
          realtimeModel: 'qwen3.5-omni-plus-realtime',
          voice: options.voice ?? 'Tina',
        }) as never,
    ),
    openRealtimeSession: openRealtimeSession as never,
    materializeConversationDirectory: vi.fn(
      async (sessionId: string) => '/conversations/conversation-' + sessionId,
    ),
    discardEmptyConversationDirectory: vi.fn(async () => true),
    listRecentSessions: vi.fn(async () => options.recent ?? []),
    gracefulStopDrainMs: options.gracefulStopDrainMs,
  });

  const finishTurn = async (
    index: number,
    events: Array<
      | { type: 'message'; text: string }
      | { type: 'tool'; title: string }
      | {
          type: 'tool_update';
          rawOutput: string;
          toolName: string;
          taskId?: string;
        }
    >,
  ) => {
    const turn = pendingTurns[index];
    if (!turn) throw new Error('No pending turn at index ' + index);
    for (const event of events) {
      if (event.type === 'message') {
        publish({
          type: 'session_update',
          promptId: turn.promptId,
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { text: event.text },
            },
          },
        });
      } else if (event.type === 'tool') {
        publish({
          type: 'session_update',
          promptId: turn.promptId,
          data: {
            update: { sessionUpdate: 'tool_call', title: event.title },
          },
        });
      } else {
        publish({
          type: 'session_update',
          promptId: turn.promptId,
          data: {
            update: {
              sessionUpdate: 'tool_call_update',
              status: 'completed',
              rawOutput: event.rawOutput,
              _meta: {
                source: 'builtin',
                toolName: event.toolName,
                ...(event.taskId
                  ? { backgroundTask: { taskId: event.taskId } }
                  : {}),
                provenance: 'builtin',
              },
            },
          },
        });
      }
    }
    publish({
      type: 'turn_complete',
      promptId: turn.promptId,
      data: { promptId: turn.promptId, stopReason: 'end_turn' },
    });
    turn.resolve();
    await Promise.resolve();
  };

  return {
    coordinator,
    bridge,
    host,
    realtime,
    openRealtimeSession,
    promptRequests,
    pendingTurns,
    settleQueuedMidTurn: () => settleQueuedMidTurn?.(),
    publish,
    get callbacks() {
      if (!callbacks) throw new Error('Realtime callbacks are unavailable.');
      return callbacks;
    },
    finishTurn,
  };
}

// 【補足】テスト中に作った本物の LiveHostCoordinator。afterEach で dispose（タイマー等の解放）する。
const liveHosts: LiveHostCoordinator[] = [];

// 【補足】フェイクの host の代わりに本物の LiveHostCoordinator をつなぎ、Host 側から通話を開始・停止する
// 経路（Host → onStart/onStop → coordinator.start/stop）を通しで検証するためのヘルパー。
// 1. LiveHostCoordinator を作り、onStart/onStop ハンドラーで coordinator に委ねる
// 2. harness.host の主要メソッドを本物の実装に差し替える（mockImplementation + bind）
// 3. フェイク WebSocket をブラウザ Host として接続し、host.hello（マイク許可・自己診断 OK）を受信させる
// 4. マイク等の要件が ready になっていることを確認（ブラウザ Host には accessibility 要件が無い）
// 戻り値の start() は Host 側から新規通話を開始し、coordinator.start の完了まで待つ。
function connectLiveHost(harness: ReturnType<typeof makeHarness>) {
  let starting: Promise<void> | undefined;
  const onStop = vi.fn((call: { epoch: number; callId: string }) =>
    harness.coordinator.stop(call),
  );
  const liveHost = new LiveHostCoordinator({
    getProviderReadiness: () => ({ state: 'ready' }),
    handlers: {
      onStart: (call) => (starting = harness.coordinator.start(call)),
      onStop,
    },
  });
  liveHosts.push(liveHost);
  harness.host.failCall.mockImplementation(liveHost.failCall.bind(liveHost));
  harness.host.setCallState.mockImplementation(
    liveHost.setCallState.bind(liveHost),
  );
  harness.host.setCoordinator.mockImplementation(
    liveHost.setCoordinator.bind(liveHost),
  );
  harness.host.setProviderReachability.mockImplementation(
    liveHost.setProviderReachability.bind(liveHost),
  );
  liveHost.setAppshotReadiness({ state: 'ready' });
  const socket = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN as number,
    bufferedAmount: 0,
    send: vi.fn(),
    close(this: EventEmitter & { readyState: number }) {
      this.readyState = WebSocket.CLOSED;
      this.emit('close');
    },
  });
  liveHost.attachBrowserHost(socket as unknown as WebSocket);
  socket.emit(
    'message',
    Buffer.from(
      JSON.stringify({
        type: 'host.hello',
        kind: 'browser',
        protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
        hostVersion: '1.0.0',
        bundleId: LIVE_WEB_HOST_BUNDLE_ID,
        instanceNonce: 'host_instance_nonce_0001',
        permissions: {
          microphone: 'granted',
        },
        selfChecks: {
          audioInput: true,
          audioOutput: true,
        },
      }),
    ),
    false,
  );
  expect(liveHost.getStatus().requirements).toMatchObject({
    microphone: 'ready',
    audioInput: 'ready',
    audioOutput: 'ready',
  });
  expect(liveHost.getStatus().requirements).not.toHaveProperty('accessibility');
  return {
    liveHost,
    onStop,
    async start() {
      const call = liveHost.start('new');
      await starting;
      return call;
    },
  };
}

// 【補足】各テスト後に Host を破棄し、フェイクタイマーを本物に戻し、モックの状態をリセットする。
afterEach(() => {
  for (const liveHost of liveHosts.splice(0)) liveHost.dispose();
  vi.useRealTimers();
  readPersistedParentSessionId.mockReset();
});

describe('LiveSessionCoordinator', () => {
  // 【補足】通話開始の基本形: Realtime を 1 回開き、ブリッジに Live セッション（live-new）を作って
  // Host に紐付け、表示名 'Voice chat' を設定し、状態を listening にする。
  // その後、音声モデル自身が答える直接応答（authority: 'direct'）では字幕と音声が Host に流れ、
  // コーディネーターへのプロンプト送信（sendPrompt）は起きないこと。
  it('attaches Realtime to a persistent projectless Live session before direct conversation', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    expect(harness.openRealtimeSession).toHaveBeenCalledOnce();
    expect(harness.bridge.spawnOrAttach).toHaveBeenCalledOnce();
    expect(harness.host.setCoordinator).toHaveBeenCalledWith(1, {
      workspaceCwd: '/conversations',
      workspaceId: 'conversations-workspace',
      sessionId: 'live-new',
    });
    expect(harness.bridge.updateSessionMetadata).toHaveBeenCalledWith(
      'live-new',
      { displayName: 'Voice chat', titleSource: 'auto' },
    );
    expect(harness.host.setCallState).toHaveBeenLastCalledWith(1, 'listening');

    harness.callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-1',
      authority: 'direct',
    });
    harness.callbacks.onOutputTextDone?.({
      callEpoch: 1,
      responseId: 'direct-1',
      text: '直接回答',
      source: 'audio_transcript',
    });
    harness.callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'direct-1',
      audio: new Uint8Array([1, 0]),
    });

    expect(harness.host.setCaption).toHaveBeenLastCalledWith(1, '直接回答');
    expect(harness.host.sendOutputAudio).toHaveBeenCalledWith(
      1,
      new Uint8Array([1, 0]),
    );
    expect(harness.bridge.sendPrompt).not.toHaveBeenCalled();
  });

  it('rolls back a fresh coordinator session and marks the catalog when the setup aborts before admission', async () => {
    // The coordinator session is spawned fresh, then the host admission step
    // rejects. The rollback kills the unattached session, removes its
    // transcript (mocked removal resolves true), and the removal must advance
    // the catalog clock. `start()` converts the abort into a call failure
    // rather than rejecting.
    //
    // 日本語
    // コーディネーターセッションを新規作成した後、Host への紐付け（admission）が拒否される。
    // ロールバックでは、誰も接続していないそのセッションを kill し、トランスクリプトを削除する
    // （削除のモックは true を返す）。削除したらセッション一覧（catalog）の更新時刻を進めなければならない。
    // `start()` はこの中断を reject せず、通話失敗（failCall）として扱う。
    // 【補足】catalog を進めないと、Web Shell のセッション一覧に削除済みセッションが残って見えてしまう。
    const harness = makeHarness();
    harness.host.setCoordinator.mockReturnValueOnce(false);

    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    expect(harness.host.failCall).toHaveBeenCalledWith(
      1,
      expect.stringContaining('Live call ended.'),
    );
    expect(harness.bridge.killSession).toHaveBeenCalledWith('live-new', {
      requireZeroAttaches: true,
    });
    expect(harness.bridge.markSessionCatalogChanged).toHaveBeenCalledTimes(1);
  });

  // 【補足】開始が完了した通話を、何も話さずに停止しても Live セッションは kill しない（保存して残す）こと。
  it('keeps an established voice session when the user stops before speaking', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    await harness.coordinator.stop({ epoch: 1, callId: 'call-1' });

    expect(harness.bridge.killSession).not.toHaveBeenCalled();
  });

  // 【補足】長時間の通話でメモリが増え続けないよう、完了した入力の文字起こし（completedInputTranscripts）と
  // 委任の受付記録（delegateAdmissions）が処理後に解放されること。
  // private な active フィールドを `as unknown as {...}` で無理やり覗いて内部状態を確認している。
  it('releases completed input and delegation tracking during a long call', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    const active = (
      harness.coordinator as unknown as {
        active?: {
          completedInputTranscripts: Map<string, string>;
          delegateAdmissions: Map<string, unknown>;
        };
      }
    ).active;

    harness.callbacks.onInputTranscriptDone?.({
      callEpoch: 1,
      itemId: 'input-direct',
      text: '直接回答这个问题',
    });
    harness.callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'response-direct',
      inputItemId: 'input-direct',
      authority: 'direct',
    });
    harness.callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'response-direct',
      inputItemId: 'input-direct',
      status: 'completed',
    });

    expect(active?.completedInputTranscripts.size).toBe(0);

    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-handoff',
      inputItemId: 'input-handoff',
      callId: 'handoff-1',
      request: '检查仓库',
      activeTranscript: [{ role: 'user', text: '检查仓库' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));
    await harness.finishTurn(0, [{ type: 'message', text: '检查完成。' }]);
    await waitFor(() => expect(active?.delegateAdmissions.size).toBe(0));
  });

  // 【補足】ユーザーが話をさえぎって新しい応答が始まった後、古い応答の完了（cancelled）が遅れて届いても
  // 状態表示を変えないこと（古いイベントで listening に戻ってしまうのを防ぐ）。
  // 新しい応答の音声で speaking、完了で listening に遷移する。
  it('ignores completion from an interrupted response after its replacement starts', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    harness.callbacks.onInputCommitted?.({
      callEpoch: 1,
      itemId: 'input-first',
    });
    harness.callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'response-first',
      inputItemId: 'input-first',
      authority: 'direct',
    });
    harness.callbacks.onInputCommitted?.({
      callEpoch: 1,
      itemId: 'input-second',
    });
    harness.callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'response-second',
      inputItemId: 'input-second',
      authority: 'direct',
    });
    const stateUpdatesBeforeStaleCompletion =
      harness.host.setCallState.mock.calls.length;

    harness.callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'response-first',
      inputItemId: 'input-first',
      status: 'cancelled',
    });

    expect(harness.host.setCallState).toHaveBeenCalledTimes(
      stateUpdatesBeforeStaleCompletion,
    );
    harness.callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'response-second',
      audio: new Uint8Array([2, 0]),
    });
    expect(harness.host.setCallState).toHaveBeenLastCalledWith(1, 'speaking');

    harness.callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'response-second',
      inputItemId: 'input-second',
      status: 'completed',
    });
    expect(harness.host.setCallState).toHaveBeenLastCalledWith(1, 'listening');
    await expect(
      harness.coordinator.stop({ epoch: 1, callId: 'call-1' }),
    ).resolves.toBeUndefined();
  });

  // 【補足】古い入力がキャンセルされた後に新しい発話が進行中なら、停止処理はその発話の確定を待つこと。
  // 停止時に未確定の音声を commitInputAudio で確定させ、応答完了で停止が終わる。
  // `await Promise.resolve()` でマイクロタスクを 1 回進め、停止がまだ完了していないことを確認している。
  it('keeps newer speech pending when a cancelled input transcript arrives late', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onInputCommitted?.({ callEpoch: 1, itemId: 'old' });
    harness.callbacks.onSpeechStarted?.({ callEpoch: 1, itemId: 'current' });
    harness.callbacks.onInputTranscriptDone?.({
      callEpoch: 1,
      itemId: 'old',
      text: 'Cancelled words',
    });
    harness.callbacks.onInputCancelled?.({ callEpoch: 1, itemId: 'old' });
    let stopped = false;
    const stopping = harness.coordinator
      .stop({ epoch: 1, callId: 'call-1' })
      .then(() => {
        stopped = true;
      });
    await Promise.resolve();
    expect(stopped).toBe(false);
    expect(harness.realtime.commitInputAudio).toHaveBeenCalledOnce();
    harness.callbacks.onInputCommitted?.({ callEpoch: 1, itemId: 'current' });
    harness.callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'current-response',
      inputItemId: 'current',
      status: 'completed',
    });
    await stopping;
  });

  // 【補足】停止中に古い入力がキャンセルされても、それだけを待ち対象から外し、
  // 残る入力（current）の応答完了を待ってから停止すること（drain: 処理中のものを流し切る）。
  it('retires only the cancelled input and drains the remaining turn before stopping', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onInputCommitted?.({ callEpoch: 1, itemId: 'old' });
    harness.callbacks.onInputCommitted?.({ callEpoch: 1, itemId: 'current' });
    let stopped = false;
    const stopping = harness.coordinator
      .stop({ epoch: 1, callId: 'call-1' })
      .then(() => {
        stopped = true;
      });
    harness.callbacks.onInputCancelled?.({ callEpoch: 1, itemId: 'old' });
    await Promise.resolve();
    expect(stopped).toBe(false);
    harness.callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'current-response',
      inputItemId: 'current',
      status: 'completed',
    });
    await stopping;
    expect(stopped).toBe(true);
  });

  // 【補足】委任（handoff）がコーディネーターに受理された後は、音声モデルの response.done を待たずに停止できること。
  // close() は引数なしで呼ばれ、未確定入力の破棄（discardPendingInput）はしない。
  it('stops without waiting for response.done after a handoff is admitted', async () => {
    const harness = makeHarness({ gracefulStopDrainMs: 5 });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onInputCommitted?.({
      callEpoch: 1,
      itemId: 'input-handoff',
    });
    harness.callbacks.onInputTranscriptDone?.({
      callEpoch: 1,
      itemId: 'input-handoff',
      text: '创建一个新任务',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-handoff',
      inputItemId: 'input-handoff',
      callId: 'handoff-1',
      request: '创建一个新任务',
      activeTranscript: [{ role: 'user', text: '创建一个新任务' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));

    await expect(
      harness.coordinator.stop({ epoch: 1, callId: 'call-1' }),
    ).resolves.toBeUndefined();
    expect(harness.realtime.close).toHaveBeenCalledWith();
    expect(harness.realtime.close).not.toHaveBeenCalledWith({
      discardPendingInput: true,
    });

    await harness.finishTurn(0, []);
  });

  // 【補足】委任の基本形。
  // 1. Live セッションを sourceId = Live 接頭辞 + callId で作成し、会話用ディレクトリへ cwd を移す
  // 2. sendPrompt の prompt（表示用）はユーザーの依頼そのもの、modelPrompt（モデル用）は
  //    <realtime_delegation> の XML 風エンベロープで、依頼（input）と直近の会話（transcript_delta）を含む。
  //    < > & はエスケープされる（XML 構造を壊したりタグを偽装したりする入力の防止）。
  //    締め切り（deadlineMs）は 10 分
  // 3. コーディネーターの応答テキストを sendHandoffUpdate で音声モデルへ返し、completeHandoff で委任を閉じる
  it('uses the attached Live session and sends the exact delegation envelope', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '检查 <repo> & tests',
      activeTranscript: [
        { role: 'user', text: '先聊一下' },
        { role: 'assistant', text: '好的。' },
        { role: 'user', text: '检查 <repo> & tests' },
      ],
    });

    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));
    expect(harness.bridge.spawnOrAttach).toHaveBeenCalledWith({
      workspaceCwd: '/conversations',
      sessionScope: 'thread',
      sourceType: 'default',
      sourceId: LIVE_SESSION_SOURCE_PREFIX + 'call-1',
    });
    expect(harness.promptRequests[0]).toEqual({
      sessionId: 'live-new',
      prompt: '检查 <repo> & tests',
      modelPrompt:
        '<realtime_delegation>\n  <input>检查 &lt;repo&gt; &amp; tests</input>\n  <transcript_delta>user: 先聊一下\nassistant: 好的。\nuser: 检查 &lt;repo&gt; &amp; tests</transcript_delta>\n</realtime_delegation>',
      deadlineMs: 10 * 60_000,
    });
    expect(harness.bridge.changeSessionCwd).toHaveBeenCalledWith('live-new', {
      path: '/conversations/conversation-live-new',
      allowedRoots: ['/conversations'],
      managedRelocation: 'live-conversation',
    });

    await harness.finishTurn(0, [{ type: 'message', text: '检查完成。' }]);
    await waitFor(() =>
      expect(harness.realtime.completeHandoff).toHaveBeenCalledOnce(),
    );
    expect(harness.realtime.sendHandoffUpdate).toHaveBeenCalledWith({
      callEpoch: 1,
      callId: 'handoff-1',
      output: '检查完成。',
    });
    expect(harness.realtime.completeHandoff).toHaveBeenCalledWith({
      callEpoch: 1,
      callId: 'handoff-1',
    });
  });

  // 【補足】委任の前に交わされた直接対話（音声モデルだけで完結した会話）を、委任のプロンプト送信より
  // 「先に」セッションの記録へ保存すること。invocationCallOrder（モック呼び出しの通し番号）で順序を確認する。
  // 順序が逆だと、トランスクリプトで会話の前後関係が崩れる。
  it('persists direct dialogue before admitting a following backend handoff', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    harness.callbacks.onDirectTranscript?.({
      callEpoch: 1,
      entries: [
        { role: 'user', text: '先聊一下' },
        { role: 'assistant', text: '好的。' },
      ],
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '现在检查仓库',
      activeTranscript: [{ role: 'user', text: '现在检查仓库' }],
    });

    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));
    expect(harness.bridge.appendSessionLiveTranscript).toHaveBeenCalledWith(
      'live-new',
      [
        { role: 'user', text: '先聊一下' },
        { role: 'assistant', text: '好的。' },
      ],
      'qwen3.5-omni-plus-realtime',
    );
    expect(
      vi.mocked(harness.bridge.appendSessionLiveTranscript).mock
        .invocationCallOrder[0],
    ).toBeLessThan(
      vi.mocked(harness.bridge.sendPrompt).mock.invocationCallOrder[0] ?? 0,
    );

    await harness.finishTurn(0, [{ type: 'message', text: '检查完成。' }]);
  });

  // 【補足】エージェントのメッセージは区切り（ツール呼び出し等）ごとに 1 つずつ音声モデルへ返し、
  // すべて返した後に completeHandoff すること。
  it('returns completed Agent messages at message boundaries before completing the handoff', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '执行任务',
      activeTranscript: [{ role: 'user', text: '执行任务' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));

    await harness.finishTurn(0, [
      { type: 'message', text: '正在检查。' },
      { type: 'tool', title: '运行测试' },
      { type: 'message', text: '测试通过。' },
    ]);
    await waitFor(() =>
      expect(harness.realtime.sendHandoffUpdate).toHaveBeenCalledTimes(2),
    );

    expect(harness.realtime.sendHandoffUpdate.mock.calls).toEqual([
      [
        {
          callEpoch: 1,
          callId: 'handoff-1',
          output: '正在检查。',
        },
      ],
      [
        {
          callEpoch: 1,
          callId: 'handoff-1',
          output: '测试通过。',
        },
      ],
    ]);
    expect(
      harness.realtime.sendHandoffUpdate.mock.invocationCallOrder[1],
    ).toBeLessThan(
      harness.realtime.completeHandoff.mock.invocationCallOrder[0] ?? 0,
    );
  });

  // 【補足】コーディネーターが何もテキストを返さずにターンを終えても、委任は完了扱いにすること
  // （音声モデルが返事を永遠に待ち続けないようにする）。
  it('completes the handoff when the backend turn ends without ordinary text', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '执行任务',
      activeTranscript: [{ role: 'user', text: '执行任务' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));

    await harness.finishTurn(0, []);

    await waitFor(() =>
      expect(harness.realtime.completeHandoff).toHaveBeenCalledWith({
        callEpoch: 1,
        callId: 'handoff-1',
      }),
    );
    expect(harness.realtime.sendHandoffUpdate).not.toHaveBeenCalled();
  });

  // 【補足】委任の実行中に 2 つ目の委任（ステアリング＝追加指示）が来たら、新しいターンを始めずに
  // 実行中ターンへ enqueueMidTurnMessage（queueOnly）で割り込ませること。sendPrompt は 1 回のまま。
  it('routes a second handoff into the active backend turn', async () => {
    const harness = makeHarness({ enqueueAccepted: true });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '开始检查',
      activeTranscript: [{ role: 'user', text: '开始检查' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));

    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-2',
      callId: 'handoff-steer',
      request: '只检查测试目录',
      activeTranscript: [{ role: 'user', text: '只检查测试目录' }],
    });
    await waitFor(() =>
      expect(harness.bridge.enqueueMidTurnMessage).toHaveBeenCalledWith(
        'live-new',
        '<realtime_delegation>\n  <input>只检查测试目录</input>\n  <transcript_delta>user: 只检查测试目录</transcript_delta>\n</realtime_delegation>',
        undefined,
        undefined,
        expect.objectContaining({
          queueOnly: true,
          onSettledWithoutDrain: expect.any(Function),
        }),
      ),
    );
    expect(harness.bridge.sendPrompt).toHaveBeenCalledTimes(1);

    await harness.finishTurn(0, [{ type: 'message', text: '已完成。' }]);
    await waitFor(() =>
      expect(harness.realtime.completeHandoff).toHaveBeenCalledWith({
        callEpoch: 1,
        callId: 'handoff-1',
      }),
    );
  });

  // 【補足】割り込みが受理されなかった（直前に最初のターンが終わった）場合、追加指示は同じセッションの
  // 次のターンとして sendPrompt されること。新しいセッションは作らない。
  // 2 ターン目の結果は委任が既に閉じているため、sendBackendContext（音声モデルへの裏の文脈）で伝える。
  it('starts the steering request as the next turn on the same session if the first turn just settled', async () => {
    const harness = makeHarness({ enqueueAccepted: false });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '第一步',
      activeTranscript: [{ role: 'user', text: '第一步' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-2',
      callId: 'handoff-steer',
      request: '第二步',
      activeTranscript: [{ role: 'user', text: '第二步' }],
    });

    await harness.finishTurn(0, [{ type: 'message', text: '第一步完成。' }]);
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(2));
    expect(harness.promptRequests[1]).toMatchObject({
      sessionId: 'live-new',
      prompt: '第二步',
      deadlineMs: 10 * 60_000,
    });
    expect(harness.bridge.spawnOrAttach).toHaveBeenCalledTimes(1);
    // Steering opts out of idle promotion: a promoted steering prompt would
    // run without backend-context forwarding or a turn deadline, so the
    // bridge hands the idle case back to the coordinator.
    // ステアリングは「アイドル時の昇格（idle promotion）」を使わない。ブリッジ側で通常プロンプトに
    // 昇格させると、音声モデルへの文脈転送もターンの締め切りも無しで動いてしまう。そのためアイドル時の
    // 扱いはブリッジからコーディネーターへ戻される（queueOnly: true）。
    expect(harness.bridge.enqueueMidTurnMessage).toHaveBeenCalledWith(
      'live-new',
      expect.stringContaining('第二步'),
      undefined,
      undefined,
      expect.objectContaining({
        queueOnly: true,
        onSettledWithoutDrain: expect.any(Function),
      }),
    );

    await harness.finishTurn(1, [{ type: 'message', text: '第二步完成。' }]);
    await waitFor(() =>
      expect(harness.realtime.sendBackendContext).toHaveBeenCalledWith(
        '第二步完成。',
      ),
    );
  });

  // 【補足】同じターン内で消費されたバックグラウンドタスクの完了通知（qwenDiscreteMessage 付き）は、
  // 音声モデルに返す回答テキストから除外されること。回答は 'answer' + ' tail' だけになる。
  it('excludes inline-consumed background status from the coordinator answer', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '执行任务',
      activeTranscript: [{ role: 'user', text: '执行任务' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));
    const promptId = harness.pendingTurns[0]!.promptId;

    harness.publish({
      type: 'session_update',
      promptId,
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { text: 'answer' },
        },
      },
    });
    // A same-turn background result consumed inline rides the live RPC's
    // promptId; the discrete marker is what keeps it out of the answer.
    // 同じターン内でその場で消費されたバックグラウンド結果は、実行中 RPC と同じ promptId で流れてくる。
    // 回答から除外する手がかりは discrete マーカー（qwenDiscreteMessage）だけである。
    harness.publish({
      type: 'session_update',
      promptId,
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { text: 'Background agent "worker" completed.' },
          _meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            backgroundTask: { taskId: 'worker-1' },
          },
        },
      },
    });
    await harness.finishTurn(0, [{ type: 'message', text: ' tail' }]);

    await waitFor(() =>
      expect(harness.realtime.sendHandoffUpdate).toHaveBeenLastCalledWith({
        callEpoch: 1,
        callId: 'handoff-1',
        output: 'answer tail',
      }),
    );
  });

  // 【補足】割り込みが受理されたのに、ターン終了までに取り込まれなかった（onSettledWithoutDrain が呼ばれた）
  // 場合、その追加指示を次のターンとして送り直すこと。取りこぼすとユーザーの指示が消えてしまう。
  it('starts an accepted steering request as the next turn when it misses the final drain', async () => {
    const harness = makeHarness({ enqueueAccepted: true });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '第一步',
      activeTranscript: [{ role: 'user', text: '第一步' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));

    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-2',
      callId: 'handoff-steer',
      request: '第二步',
      activeTranscript: [{ role: 'user', text: '第二步' }],
    });
    await waitFor(() =>
      expect(harness.bridge.enqueueMidTurnMessage).toHaveBeenCalledOnce(),
    );

    harness.settleQueuedMidTurn();
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(2));
    expect(harness.promptRequests[1]).toMatchObject({
      sessionId: 'live-new',
      prompt: '第二步',
      deadlineMs: 10 * 60_000,
    });

    await harness.finishTurn(0, [{ type: 'message', text: '第一步完成。' }]);
    await harness.finishTurn(1, [{ type: 'message', text: '第二步完成。' }]);
    await waitFor(() =>
      expect(harness.realtime.sendBackendContext).toHaveBeenCalledWith(
        '第二步完成。',
      ),
    );
  });

  // 【補足】エージェントの途中経過（メッセージの増分）をターン完了前でも一定間隔で音声モデルへ流すこと。
  it('streams backend message deltas into silent context on the Codex cadence', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '执行任务',
      activeTranscript: [{ role: 'user', text: '执行任务' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));
    const promptId = harness.pendingTurns[0]!.promptId;

    harness.publish({
      type: 'session_update',
      promptId,
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { text: '增量进度' },
        },
      },
    });

    await waitFor(() =>
      expect(harness.realtime.sendHandoffUpdate).toHaveBeenCalledWith({
        callEpoch: 1,
        callId: 'handoff-1',
        output: '增量进度',
      }),
    );
  });

  // 【補足】コーディネーター側の speak_to_user ツール（ユーザーへ音声で話しかける）が、
  // そのセッションを持つ通話の Realtime へ届くこと。
  // 所有する通話がある間は true、通話停止後は false（話しかける先が無い）、どの通話にも属さない
  // セッション ID からはエラー。他の通話へ音声を誤送信しないための検証。
  it('routes backend speak_to_user to the owning Realtime conversation', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    await expect(
      harness.coordinator.speakToUser('live-new', '正在检查，请稍等。'),
    ).resolves.toBe(true);

    expect(harness.realtime.speakToUser).toHaveBeenCalledWith(
      '正在检查，请稍等。',
    );
    await expect(
      harness.coordinator.speakToUser('another-session', '错误路由'),
    ).rejects.toThrow(/No active Live conversation owns/u);

    await harness.coordinator.stop({ epoch: 1, callId: 'call-1' });
    await expect(
      harness.coordinator.speakToUser('live-new', '刷新后继续的任务'),
    ).resolves.toBe(false);
    await expect(
      harness.coordinator.speakToUser('another-session', '错误路由'),
    ).rejects.toThrow(/No active Live conversation owns/u);
  });

  // 【補足】mode: 'resume'（前回の会話を再開）では、最近のセッションのうち Live 由来（sourceId が Live 接頭辞）の
  // ものだけを再開対象とし、通常の Web Shell セッション（'ordinary'）は選ばないこと。新規作成もしない。
  it('resumes only a compatible projectless Live session', async () => {
    const harness = makeHarness({
      recent: [
        {
          sessionId: 'ordinary',
          sourceType: 'default',
          sourceId: 'web-shell',
        } as SessionListItem,
        {
          sessionId: 'live-old',
          sourceType: 'default',
          sourceId: LIVE_SESSION_SOURCE_PREFIX + 'previous',
        } as SessionListItem,
      ],
    });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'resume',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '继续',
      activeTranscript: [{ role: 'user', text: '继续' }],
    });

    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));
    expect(harness.bridge.resumeSession).toHaveBeenCalledWith({
      sessionId: 'live-old',
      workspaceCwd: '/conversations',
      sourceType: 'default',
      sourceId: LIVE_SESSION_SOURCE_PREFIX + 'previous',
    });
    expect(harness.bridge.spawnOrAttach).not.toHaveBeenCalled();
    await harness.finishTurn(0, [{ type: 'message', text: '继续完成。' }]);
  });

  // 【補足】保存名が大文字の UUID でも、再開時は正規化した小文字の ID でブリッジに登録すること
  // （ID の表記揺れで同じセッションが二重に存在するのを防ぐ）。
  it('registers a mixed-case resumed Live session by its canonical id', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440000';
    const persistedSessionId = sessionId.toUpperCase();
    const sourceId = LIVE_SESSION_SOURCE_PREFIX + 'mixed-case';
    const harness = makeHarness({
      recent: [
        {
          sessionId: persistedSessionId,
          sourceType: 'default',
          sourceId,
        } as SessionListItem,
      ],
    });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'resume',
    });

    expect(harness.bridge.resumeSession).toHaveBeenCalledWith({
      sessionId,
      workspaceCwd: '/conversations',
      sourceType: 'default',
      sourceId,
    });
    expect(harness.bridge.resumeSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: persistedSessionId }),
    );
  });

  // 【補足】コーディネーターが組み込みツール create_sub_session でワーカーを作ったら、その完了結果
  // （出力中の qwen-session:// リンク）からワーカー ID を拾い、Host のワーカー一覧に表示すること。
  // 親セッションが自分（live-new）であることを保存済みメタデータで確かめてから追加する。
  it('tracks a task session only from a completed built-in create_sub_session result', async () => {
    readPersistedParentSessionId.mockResolvedValue('live-new');
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '创建任务',
      activeTranscript: [{ role: 'user', text: '创建任务' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));

    await harness.finishTurn(0, [
      {
        type: 'tool_update',
        toolName: 'create_sub_session',
        rawOutput: '[worker-1](qwen-session://worker-1) started',
      },
      { type: 'message', text: '任务已创建。' },
    ]);
    await waitFor(() =>
      expect(harness.host.setWorkers).toHaveBeenCalledWith(1, [
        {
          workspaceCwd: '/conversations',
          workspaceId: 'conversations-workspace',
          sessionId: 'worker-1',
        },
      ]),
    );
  });

  // 【補足】バックグラウンド通知キューが溢れた旨の要約（Dropped ...）と、追跡中ワーカーの完了通知の
  // 両方を、通知ターン完了時にまとめて 1 回 sendBackendContext で音声モデルへ伝えること。
  // active.workerIds に直接 'worker-1' を足して「追跡中のワーカー」の状態を作っている。
  it('forwards both an overflow summary and its surviving worker notification', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    const active = (
      harness.coordinator as unknown as {
        active?: { workerIds: Set<string> };
      }
    ).active;
    active?.workerIds.add('worker-1');

    harness.publish({
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            text: 'Dropped 1 background notification (queue full).',
          },
          _meta: {
            source: 'background_notification',
            backgroundTask: { kind: 'queue', status: 'dropped' },
          },
        },
      },
    });
    harness.publish({
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { text: 'Worker completed.' },
          _meta: {
            source: 'background_notification',
            backgroundTask: {
              taskId: 'worker-1',
              kind: 'agent',
              status: 'completed',
            },
          },
        },
      },
    });
    harness.publish({
      type: 'background_notification_turn_complete',
      data: { sessionId: 'live-new', reason: 'end_turn' },
    });

    await waitFor(() =>
      expect(harness.realtime.sendBackendContext).toHaveBeenCalledOnce(),
    );
    const spoken = (
      harness.realtime.sendBackendContext.mock.calls as unknown as Array<
        [string]
      >
    )[0]?.[0];
    expect(spoken).toContain('Dropped 1 background notification');
    expect(spoken).toContain('Worker completed.');
  });

  // 【補足】通知への応答ターンの途中で、追跡していない別タスク（worker-2）の完了通知がその場で消費されても、
  // それまでに貯めた応答テキストをリセットしないこと。最終的に 'First half. Second half.' が 1 回で送られる。
  it('keeps the executing turn reply when a second result is consumed inline', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    const active = (
      harness.coordinator as unknown as {
        active?: { workerIds: Set<string> };
      }
    ).active;
    active?.workerIds.add('worker-1');

    const chunk = (
      text: string,
      meta: Record<string, unknown>,
    ): Omit<BridgeEvent, 'v'> => ({
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { text },
          _meta: meta,
        },
      },
    });
    // The executing turn's own announcement, its first reply segment, then
    // a same-execution inline consumption of a task that is NOT a tracked
    // worker, then the remaining reply.
    // 流す順序: 実行中ターン自身の通知 → 応答の前半 → 同じ実行中にその場で消費された
    // 「追跡対象ではない」タスクの通知 → 応答の残り。
    harness.publish(
      chunk('Background agent "worker-1" completed.', {
        source: 'background_notification',
        backgroundTask: { taskId: 'worker-1', kind: 'agent' },
      }),
    );
    harness.publish(
      chunk('First half. ', { source: 'background_notification_response' }),
    );
    harness.publish(
      chunk('Background agent "worker-2" completed.', {
        source: 'background_notification',
        backgroundTask: { taskId: 'worker-2', kind: 'agent' },
      }),
    );
    harness.publish(
      chunk('Second half.', { source: 'background_notification_response' }),
    );
    harness.publish({
      type: 'background_notification_turn_complete',
      data: { sessionId: 'live-new', reason: 'end_turn' },
    });

    await waitFor(() =>
      expect(harness.realtime.sendBackendContext).toHaveBeenCalledOnce(),
    );
    // The inline consumption must not reset the accumulated reply nor re-key
    // the worker gate to the untracked task.
    // その場での消費によって、貯めた応答をリセットしたり、ワーカーの判定キーを
    // 追跡外のタスクに付け替えたりしてはならない。
    expect(harness.realtime.sendBackendContext).toHaveBeenCalledWith(
      'First half. Second half.',
    );
  });

  // 【補足】ツール実行の権限確認（permission_request）が出ている間は Host に「承認待ち」を表示し、
  // 全件が許可/拒否（cancelled）で解決したら表示を消すこと。
  // user_question（ユーザーへの質問）は権限確認として数えない。権限待ちの間も通話は切れず、
  // その後の音声応答も通常どおり Host に流れることを確認する。
  it('keeps Live usable while approved and denied tool permissions resolve', async () => {
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    harness.publish({
      type: 'permission_request',
      data: { requestId: 'permission-1', toolCall: { title: 'Run command' } },
    });
    harness.publish({
      type: 'permission_request',
      data: { requestId: 'permission-2', toolCall: { title: 'Write file' } },
    });
    await waitFor(() =>
      expect(harness.host.setPendingPermission).toHaveBeenLastCalledWith(
        1,
        true,
      ),
    );

    harness.publish({
      type: 'permission_resolved',
      data: {
        requestId: 'permission-1',
        outcome: { outcome: 'selected', optionId: 'allow' },
      },
    });
    await Promise.resolve();
    expect(harness.host.setPendingPermission).toHaveBeenLastCalledWith(1, true);

    harness.publish({
      type: 'permission_resolved',
      data: {
        requestId: 'permission-2',
        outcome: { outcome: 'cancelled' },
      },
    });
    await waitFor(() =>
      expect(harness.host.setPendingPermission).toHaveBeenLastCalledWith(
        1,
        false,
      ),
    );

    harness.publish({
      type: 'permission_request',
      data: {
        requestId: 'question-1',
        toolCall: {
          _meta: { qwenInteractionKind: 'user_question' },
        },
      },
    });
    await Promise.resolve();
    expect(harness.host.setPendingPermission).toHaveBeenLastCalledWith(
      1,
      false,
    );
    expect(harness.realtime.close).not.toHaveBeenCalled();
    expect(harness.host.failCall).not.toHaveBeenCalled();

    harness.callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'after-permission',
      authority: 'direct',
    });
    harness.callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'after-permission',
      audio: new Uint8Array([7, 0]),
    });
    expect(harness.host.sendOutputAudio).toHaveBeenLastCalledWith(
      1,
      new Uint8Array([7, 0]),
    );
  });

  // 【補足】通話開始時点で既に未解決の権限確認があれば、すぐに Host に承認待ちを表示すること。
  it('shows a permission already pending when a Live session resumes', async () => {
    const harness = makeHarness({
      pendingInteractions: [
        {
          requestId: 'permission-existing',
          kind: 'permission',
          createdAt: '2026-07-31T00:00:00.000Z',
          action: { title: 'Run command' },
          options: [],
        },
      ],
    });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    expect(harness.host.setPendingPermission).toHaveBeenCalledWith(1, true);
  });

  // 【補足】停止時に Realtime 側に残っている未保存の会話末尾（transcriptTail）を、コーディネーターの
  // ターンを起こさずにセッションへ記録すること。セッションは kill せず残す。
  it('persists the remaining realtime transcript without a backend turn on stop', async () => {
    const harness = makeHarness({
      transcriptTail: [
        { role: 'user', text: '最后一个问题' },
        { role: 'assistant', text: '最后一个回答' },
      ],
    });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    const stopped = harness.coordinator.stop({ epoch: 1, callId: 'call-1' });
    await expect(stopped).resolves.toBeUndefined();

    expect(harness.bridge.appendSessionLiveTranscript).toHaveBeenCalledWith(
      'live-new',
      [
        { role: 'user', text: '最后一个问题' },
        { role: 'assistant', text: '最后一个回答' },
      ],
      'qwen3.5-omni-plus-realtime',
    );
    expect(harness.bridge.sendPrompt).not.toHaveBeenCalled();
    expect(harness.pendingTurns).toHaveLength(0);
    expect(harness.bridge.spawnOrAttach).toHaveBeenCalledTimes(1);
    expect(harness.bridge.killSession).not.toHaveBeenCalled();
  });

  // 【補足】話し終わった直後に停止した場合、プロバイダーが発話を確定（入力確定→文字起こし→応答完了）
  // するまで接続を閉じずに待ち、その会話を保存してから close すること。
  // vi.useFakeTimers() で時間を進め、2.5 秒経っても（既定の待ち上限 5 秒未満なので）まだ待っていることも確認する。
  it('waits for the provider final before closing a just-finished utterance', async () => {
    vi.useFakeTimers();
    const harness = makeHarness();
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onSpeechStarted?.({
      callEpoch: 1,
      itemId: 'input-final',
    });

    let stopped = false;
    const stop = harness.coordinator
      .stop({ epoch: 1, callId: 'call-1' })
      .then((result) => {
        stopped = true;
        return result;
      });
    await Promise.resolve();
    expect(stopped).toBe(false);
    expect(harness.realtime.commitInputAudio).toHaveBeenCalledOnce();
    expect(harness.realtime.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_500);
    expect(stopped).toBe(false);
    expect(harness.realtime.close).not.toHaveBeenCalled();

    harness.callbacks.onInputCommitted?.({
      callEpoch: 1,
      itemId: 'input-final',
    });
    harness.callbacks.onInputTranscriptDone?.({
      callEpoch: 1,
      itemId: 'input-final',
      text: '最后一个问题',
    });
    harness.callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'response-final',
      inputItemId: 'input-final',
      authority: 'direct',
    });
    harness.callbacks.onDirectTranscript?.({
      callEpoch: 1,
      entries: [
        { role: 'user', text: '最后一个问题' },
        { role: 'assistant', text: '最后一个回答' },
      ],
    });
    harness.callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'response-final',
      inputItemId: 'input-final',
      status: 'completed',
    });

    await expect(stop).resolves.toBeUndefined();
    expect(harness.bridge.appendSessionLiveTranscript).toHaveBeenCalledWith(
      'live-new',
      [
        { role: 'user', text: '最后一个问题' },
        { role: 'assistant', text: '最后一个回答' },
      ],
      'qwen3.5-omni-plus-realtime',
    );
    expect(harness.realtime.close).toHaveBeenCalledWith();
  });

  // 【補足】確定がいつまでも来なければ、待ち上限（ここでは 5ms）で諦めて停止し、エラーを返すこと。
  // このときは未確定入力を破棄して閉じる（close({ discardPendingInput: true })）。
  it('reports a bounded stop failure when the provider final never arrives', async () => {
    const harness = makeHarness({ gracefulStopDrainMs: 5 });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onSpeechStarted?.({
      callEpoch: 1,
      itemId: 'input-final',
    });
    harness.callbacks.onInputCommitted?.({
      callEpoch: 1,
      itemId: 'input-final',
    });

    await expect(
      harness.coordinator.stop({ epoch: 1, callId: 'call-1' }),
    ).resolves.toEqual({
      error:
        'Live Voice could not confirm the final spoken input before the stop deadline.',
    });
    expect(harness.realtime.close).toHaveBeenCalledWith({
      discardPendingInput: true,
    });
  });

  // 【補足】本物の Host を接続した状態で、Realtime 接続が致命的エラーで切れた場合の停止処理。
  // エラーで onStop が呼ばれ Host は stopping になり、drain の期限（50ms）が来たら停止 Promise が
  // エラー付きで解決し、Host は error 状態（再度使用可能: available: true）になること。
  // expect.soft は失敗してもテストを中断せず、残りの検証も続けるアサーション。
  it('settles the real host stop when the drain deadline fires after a fatal teardown', async () => {
    vi.useFakeTimers();
    const harness = makeHarness({ gracefulStopDrainMs: 50 });
    const { liveHost, onStop, start } = connectLiveHost(harness);
    const call = await start();
    harness.callbacks.onSpeechStarted?.({
      callEpoch: call.epoch,
      itemId: 'input-final',
    });

    harness.callbacks.onError?.(
      new QwenRealtimeError(
        'Realtime connection ended.',
        'connection_closed',
        true,
      ),
    );
    expect(onStop).toHaveBeenCalledOnce();
    expect(harness.realtime.commitInputAudio).toHaveBeenCalledOnce();
    expect(liveHost.getStatus().state).toBe('stopping');
    let settled = false;
    let outcome: unknown;
    void onStop.mock.results[0].value.then(
      (result: void | { error: string }) => {
        settled = true;
        outcome = result;
      },
    );
    await vi.advanceTimersByTimeAsync(50);

    expect.soft(settled).toBe(true);
    expect.soft(outcome).toEqual({
      error:
        'Live Voice could not confirm the final spoken input before the stop deadline.',
    });
    expect(liveHost.getStatus()).toMatchObject({
      available: true,
      state: 'error',
      message: expect.any(String),
    });
  });

  // 【補足】Host 側から通常停止した場合、未確定入力の確定と応答完了を待ってから停止し、Host が idle に戻ること。
  it('drains ordinary pending input and returns the real host to idle', async () => {
    vi.useFakeTimers();
    const harness = makeHarness({ gracefulStopDrainMs: 50 });
    const { liveHost, onStop, start } = connectLiveHost(harness);
    const call = await start();
    harness.callbacks.onSpeechStarted?.({
      callEpoch: call.epoch,
      itemId: 'input-final',
    });
    liveHost.stop();
    expect(liveHost.getStatus().state).toBe('stopping');
    expect(harness.realtime.commitInputAudio).toHaveBeenCalledOnce();
    harness.callbacks.onInputCommitted?.({
      callEpoch: call.epoch,
      itemId: 'input-final',
    });
    harness.callbacks.onResponseDone?.({
      callEpoch: call.epoch,
      responseId: 'response-final',
      inputItemId: 'input-final',
      status: 'completed',
    });
    await expect(onStop.mock.results[0].value).resolves.toBeUndefined();
    expect(liveHost.getStatus()).toMatchObject({
      available: true,
      state: 'idle',
    });
    expect(harness.realtime.close).toHaveBeenCalledOnce();
  });

  // 【補足】接続エラーによる停止の途中で、会話記録の保存（appendSessionLiveTranscript）が長引くケース。
  // 未確定入力が無い場合／最後の確定（commit）が拒否された場合の両方で、
  // 保存が終われば停止が完了し、Live 有効マーカーが false に戻り、Host が error 状態になること。
  // 再入（reentrant）＝ 停止処理の中から再度停止が呼ばれても二重処理にならないことの確認。
  it.each(['no pending input', 'rejected final commit'] as const)(
    'settles reentrant stop after inactive transcript persistence (%s)',
    async (inputState) => {
      vi.useFakeTimers();
      const harness = makeHarness({
        gracefulStopDrainMs: 50,
        transcriptTail: [{ role: 'user', text: '最后一句' }],
      });
      let finishPersistence!: () => void;
      vi.spyOn(
        harness.bridge,
        'appendSessionLiveTranscript',
      ).mockImplementation(
        () => new Promise<void>((resolve) => (finishPersistence = resolve)),
      );
      const rejectedCommit = inputState === 'rejected final commit';
      harness.realtime.commitInputAudio.mockReturnValue(!rejectedCommit);
      const { liveHost, onStop, start } = connectLiveHost(harness);
      const call = await start();
      if (rejectedCommit) {
        harness.callbacks.onSpeechStarted?.({
          callEpoch: call.epoch,
          itemId: 'input-final',
        });
      }
      harness.callbacks.onError?.(
        new QwenRealtimeError(
          'Realtime connection ended.',
          'connection_closed',
          true,
        ),
      );
      let settled = false;
      void onStop.mock.results[0].value.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(harness.bridge.appendSessionLiveTranscript).toHaveBeenCalledOnce();
      expect(harness.realtime.commitInputAudio).toHaveBeenCalledTimes(
        rejectedCommit ? 1 : 0,
      );
      expect(
        harness.bridge.setSessionLiveConversationActive,
      ).toHaveBeenLastCalledWith('live-new', false);

      finishPersistence();
      await vi.advanceTimersByTimeAsync(0);

      expect.soft(settled).toBe(true);
      expect(liveHost.getStatus()).toMatchObject({
        available: true,
        state: 'error',
        message: expect.any(String),
      });
    },
  );

  // 【補足】古い通話の停止が完了する前に新しい通話（epoch 2）が始まった場合、古い停止の期限切れ処理が
  // 新しい通話を巻き込まないこと:
  // - 同じセッションの Live 有効マーカーを false に戻さない
  // - 新しい Realtime を close しない
  // - 新しい通話で音声送信ができ、状態は listening のまま
  // markers は setSessionLiveConversationActive の最新値をセッションごとに記録する。
  it('keeps a replacement call active when an inactive stop deadline fires', async () => {
    vi.useFakeTimers();
    const harness = makeHarness({ gracefulStopDrainMs: 50 });
    const call = { epoch: 1, callId: 'call-1', mode: 'new' as const };
    let oldStop: ReturnType<LiveSessionCoordinator['stop']> | undefined;
    harness.host.failCall.mockImplementation(() => {
      oldStop = harness.coordinator.stop(call);
      return true;
    });
    const markers = new Map<string, boolean>();
    const setActive = vi.spyOn(
      harness.bridge,
      'setSessionLiveConversationActive',
    );
    setActive.mockImplementation(async (sessionId, active) => {
      markers.set(sessionId, active);
    });
    await harness.coordinator.start(call);
    harness.callbacks.onSpeechStarted?.({
      callEpoch: 1,
      itemId: 'input-final',
    });
    harness.callbacks.onError?.(
      new QwenRealtimeError(
        'Realtime connection ended.',
        'connection_closed',
        true,
      ),
    );
    let settled = false;
    void oldStop?.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);

    const nextRealtime = {
      ...harness.realtime,
      callEpoch: 2,
      closed: new Promise<never>(() => undefined),
      close: vi.fn(),
    };
    harness.openRealtimeSession.mockResolvedValueOnce(nextRealtime);
    const nextCall = { epoch: 2, callId: 'call-2', mode: 'new' as const };
    await harness.coordinator.start(nextCall);
    expect(markers.get('live-new')).toBe(true);
    const markerWrites = setActive.mock.calls.length;

    await vi.advanceTimersByTimeAsync(50);

    expect.soft(settled).toBe(true);
    expect(markers.get('live-new')).toBe(true);
    expect(setActive.mock.calls.slice(markerWrites)).toEqual([]);
    expect(nextRealtime.close).not.toHaveBeenCalled();
    expect(
      harness.coordinator.pushAudio({
        ...nextCall,
        pcm16: Buffer.from([0, 0]),
      }),
    ).toBe(true);
    expect(harness.host.setCallState).toHaveBeenLastCalledWith(2, 'listening');
    harness.coordinator.dispose();
  });

  // 【補足】古い通話の会話記録の保存が期限後に遅れて完了しても、その後に始まった通話を壊さないこと。
  // 新しい通話では最新の設定（声 'Cherry'）が使われることも確認する（options をその場で書き換えている）。
  it('keeps a later call active when old transcript persistence resumes after its deadline', async () => {
    vi.useFakeTimers();
    const options = {
      gracefulStopDrainMs: 50,
      voice: 'Tina',
      transcriptTail: [{ role: 'user' as const, text: '最后一句' }],
    };
    const harness = makeHarness(options);
    let finishPersistence!: () => void;
    vi.spyOn(
      harness.bridge,
      'appendSessionLiveTranscript',
    ).mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishPersistence = resolve)),
    );
    const markers = new Map<string, boolean>();
    const setActive = vi.spyOn(
      harness.bridge,
      'setSessionLiveConversationActive',
    );
    setActive.mockImplementation(async (sessionId, active) => {
      markers.set(sessionId, active);
    });
    const { liveHost, onStop, start } = connectLiveHost(harness);
    await start();
    harness.callbacks.onError?.(
      new QwenRealtimeError(
        'Realtime connection ended.',
        'connection_closed',
        true,
      ),
    );
    let settled = false;
    void onStop.mock.results[0].value.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(50);
    expect(settled).toBe(true);
    expect(liveHost.getStatus().state).toBe('error');

    const nextRealtime = {
      ...harness.realtime,
      closed: new Promise<never>(() => undefined),
      close: vi.fn(),
    };
    harness.openRealtimeSession.mockResolvedValueOnce(nextRealtime);
    options.voice = 'Cherry';
    const nextCall = await start();
    expect(harness.openRealtimeSession.mock.lastCall?.[0]).toMatchObject({
      voice: 'Cherry',
    });
    expect(markers.get('live-new')).toBe(true);
    const markerWrites = setActive.mock.calls.length;

    finishPersistence();
    await vi.advanceTimersByTimeAsync(0);

    expect(markers.get('live-new')).toBe(true);
    expect(setActive.mock.calls.slice(markerWrites)).toEqual([]);
    expect(nextRealtime.close).not.toHaveBeenCalled();
    expect(
      harness.coordinator.pushAudio({
        ...nextCall,
        pcm16: Buffer.from([0, 0]),
      }),
    ).toBe(true);
    expect(liveHost.getStatus().state).toBe('listening');
  });

  // 【補足】委任の実行中に通話を止めたら、コーディネーターのターンを AbortSignal で中断しつつ、
  // Realtime 側の最後の会話は保存すること。
  it('cancels the Live coordinator turn while preserving the final realtime tail', async () => {
    const harness = makeHarness({
      transcriptTail: [{ role: 'user', text: '先停下语音' }],
    });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    harness.callbacks.onDelegateCall?.({
      callEpoch: 1,
      responseId: 'response-1',
      callId: 'handoff-1',
      request: '执行长任务',
      activeTranscript: [{ role: 'user', text: '执行长任务' }],
    });
    await waitFor(() => expect(harness.pendingTurns).toHaveLength(1));
    const turnSignal = vi.mocked(harness.bridge.sendPrompt).mock.calls[0][2];
    if (!turnSignal) throw new Error('Expected a Live turn signal.');
    expect(turnSignal.aborted).toBe(false);

    await expect(
      harness.coordinator.stop({ epoch: 1, callId: 'call-1' }),
    ).resolves.toBeUndefined();

    expect(turnSignal.aborted).toBe(true);
    expect(harness.bridge.appendSessionLiveTranscript).toHaveBeenCalledWith(
      'live-new',
      [{ role: 'user', text: '先停下语音' }],
      'qwen3.5-omni-plus-realtime',
    );
    expect(harness.pendingTurns).toHaveLength(1);
    expect(harness.realtime.close).toHaveBeenCalledOnce();

    await harness.finishTurn(0, []);
  });

  // 【補足】停止時の会話記録の保存が失敗したら、停止結果にエラーとして報告すること（黙って失わない）。
  it('reports a final transcript persistence failure while stopping', async () => {
    const harness = makeHarness({
      transcriptTail: [{ role: 'user', text: '最后一句' }],
      transcriptPersistenceError: new Error('disk unavailable'),
    });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    await expect(
      harness.coordinator.stop({ epoch: 1, callId: 'call-1' }),
    ).resolves.toEqual({
      error: 'Live Voice could not persist the final transcript.',
    });
  });

  // 【補足】保存がいつまでも終わらなくても、期限で停止を完了し（Realtime も閉じる）、エラーを返すこと。
  it('finishes stopping when final transcript persistence never settles', async () => {
    const harness = makeHarness({
      gracefulStopDrainMs: 5,
      transcriptTail: [{ role: 'user', text: '最后一句' }],
    });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    vi.spyOn(harness.bridge, 'appendSessionLiveTranscript').mockImplementation(
      () => new Promise<void>(() => undefined),
    );

    await expect(
      harness.coordinator.stop({ epoch: 1, callId: 'call-1' }),
    ).resolves.toEqual({
      error: 'Live Voice could not finish stopping before the stop deadline.',
    });
    expect(harness.realtime.close).toHaveBeenCalledOnce();
  });

  // 【補足】保存が期限を超えて停止した場合でも、Live 有効マーカーは false に戻すこと（保存が後で完了しても同様）。
  // マーカーが true のまま残ると、そのセッションが通話中に見え続けてしまう。セッション自体は kill しない。
  it('clears the retained session marker when transcript persistence outlasts the stop deadline', async () => {
    const harness = makeHarness({
      gracefulStopDrainMs: 5,
      transcriptTail: [{ role: 'user', text: '最后一句' }],
    });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    let finishPersistence!: () => void;
    vi.spyOn(harness.bridge, 'appendSessionLiveTranscript').mockImplementation(
      () => new Promise<void>((resolve) => (finishPersistence = resolve)),
    );
    expect(
      harness.bridge.setSessionLiveConversationActive,
    ).toHaveBeenCalledWith('live-new', true);

    vi.spyOn(
      harness.bridge,
      'setSessionLiveConversationActive',
    ).mockImplementation(() => new Promise<void>(() => undefined));

    await expect(
      harness.coordinator.stop({ epoch: 1, callId: 'call-1' }),
    ).resolves.toEqual({
      error: 'Live Voice could not finish stopping before the stop deadline.',
    });
    expect(
      harness.bridge.setSessionLiveConversationActive,
    ).toHaveBeenCalledWith('live-new', false);
    finishPersistence();
    await waitFor(() =>
      expect(
        harness.bridge.setSessionLiveConversationActive,
      ).toHaveBeenCalledWith('live-new', false),
    );
    expect(harness.bridge.killSession).not.toHaveBeenCalled();
    expect(harness.realtime.close).toHaveBeenCalledOnce();
  });

  // 【補足】通話の準備中（初期コンテキスト生成待ち。Host には「プロバイダー確認中（checking）」を表示中）に
  // 停止したら、その表示を消すこと。準備が後から終わっても、次の通話は正常に開始できる。
  it('clears provider checking when a call stops during preparation', async () => {
    let finishPreparation: (() => void) | undefined;
    buildRealtimeStartupContext.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finishPreparation = () =>
            resolve('<startup_context>ready</startup_context>');
        }),
    );
    const harness = makeHarness();
    const initialCalls = buildRealtimeStartupContext.mock.calls.length;
    const starting = harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    await waitFor(() =>
      expect(buildRealtimeStartupContext.mock.calls.length).toBe(
        initialCalls + 1,
      ),
    );
    expect(harness.host.setProviderReachability).toHaveBeenLastCalledWith({
      state: 'checking',
    });

    await harness.coordinator.stop({ epoch: 1, callId: 'call-1' });
    expect(harness.host.setProviderReachability).toHaveBeenLastCalledWith(
      undefined,
    );
    finishPreparation?.();
    await starting;

    await harness.coordinator.start({
      epoch: 2,
      callId: 'call-2',
      mode: 'new',
    });
    expect(harness.host.setCallState).toHaveBeenCalledWith(2, 'listening');
  });

  // 【補足】Live 有効マーカーの解除が終わらなくても、期限で停止を完了すること。
  it('finishes stopping when clearing the Live session marker never settles', async () => {
    const harness = makeHarness({ gracefulStopDrainMs: 5 });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });
    vi.spyOn(
      harness.bridge,
      'setSessionLiveConversationActive',
    ).mockImplementation(() => new Promise<void>(() => undefined));

    await expect(
      harness.coordinator.stop({ epoch: 1, callId: 'call-1' }),
    ).resolves.toEqual({
      error: 'Live Voice could not finish stopping before the stop deadline.',
    });
    expect(harness.realtime.close).toHaveBeenCalledOnce();
  });

  // 【補足】Error インスタンスではない reject 値（JSON-RPC のエラーオブジェクト等）でも、message を取り出して
  // 失敗理由として Host に表示すること。
  it('reports the message of a rejection that is not an Error', async () => {
    const harness = makeHarness({
      providerError: {
        code: -32000,
        message: 'Authentication required: authenticate first.',
      },
    });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    expect(harness.host.failCall).toHaveBeenCalledWith(
      1,
      'Live Voice failed to start: Authentication required: authenticate first.',
    );
  });

  // 【補足】message すら無い reject 値は JSON 文字列化して表示すること（原因の手がかりを失わない）。
  it('describes a rejection that carries no message at all', async () => {
    const harness = makeHarness({ providerError: { code: -32603 } });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    expect(harness.host.failCall).toHaveBeenCalledWith(
      1,
      'Live Voice failed to start: {"code":-32603}',
    );
  });

  // 【補足】API キー不正のような設定エラー（kind: 'configuration'）は再試行しても直らないので、
  // 接続を 1 回だけ試して失敗を報告し、Host には provider_config による利用不可を伝えること。
  it('reports provider configuration failures without retrying', async () => {
    const harness = makeHarness({
      providerError: new QwenRealtimeError(
        'Invalid API key.',
        'invalid_api_key',
        true,
        { kind: 'configuration' },
      ),
    });
    await harness.coordinator.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
    });

    expect(harness.openRealtimeSession).toHaveBeenCalledOnce();
    expect(harness.host.failCall).toHaveBeenCalledWith(
      1,
      'Live Voice failed to start: Invalid API key.',
    );
    expect(harness.host.setProviderReachability).toHaveBeenLastCalledWith({
      state: 'unavailable',
      blocker: 'provider_config',
      message: 'Live Voice failed to start: Invalid API key.',
    });
  });
});

// 【補足】画面共有（screen feed）のフレームを Realtime へ送る処理のテスト群。
// 仕組み（live-session-coordinator.ts の handleScreenFeed / forwardScreenFrame）:
// - Host から screen_feed_start → frame（JPEG Base64）→ stop が届く。feedId で共有の世代を区別する
// - フレームはすぐ送らず「最新の 1 枚」だけを保留し、ユーザーの音声が送られたタイミングで添付する
//   （音声モデルが話していないときに画像だけ送って勝手に話し出すのを避ける）
// - 送信間隔は最低 900ms（プロバイダーへの通信量を制限）
// - 15 秒フレームが来なければ共有をエラーで止める
describe('Live screen feed call lifecycle', () => {
  const call = { epoch: 1, callId: 'call-1', mode: 'new' as const };
  const start = {
    type: 'host.screen_feed_start' as const,
    epoch: 1,
    feedId: 'feed-1',
  };
  const frame = (image: string, feedId = 'feed-1') => ({
    type: 'host.screen_feed_frame' as const,
    epoch: 1,
    feedId,
    image,
  });
  const audio = { epoch: 1, callId: 'call-1', pcm16: Buffer.alloc(4) };

  // 【補足】古い epoch の開始は無視。最新フレーム 'latest' だけが音声送信時に 1 回だけ送られ、状態が streaming になる。
  // 画像用に別接続を開かない（openRealtimeSession は 1 回）、画像送信で発話を促さないことも確認。
  it('uses the voice connection, retaining only the latest frame until audio starts', async () => {
    const harness = makeHarness();
    await harness.coordinator.start(call);
    harness.coordinator.handleScreenFeed({ ...start, epoch: 0 });
    expect(harness.host.setScreenFeedState).not.toHaveBeenCalled();
    harness.coordinator.handleScreenFeed(start);
    expect(harness.host.setScreenFeedState).toHaveBeenLastCalledWith(
      1,
      'feed-1',
      'starting',
    );
    harness.coordinator.handleScreenFeed(frame('old'));
    harness.coordinator.handleScreenFeed(frame('latest'));
    expect(harness.realtime.pushImage).not.toHaveBeenCalled();
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).toHaveBeenCalledExactlyOnceWith(
      'latest',
    );
    expect(harness.host.setScreenFeedState).toHaveBeenLastCalledWith(
      1,
      'feed-1',
      'streaming',
    );
    expect(harness.openRealtimeSession).toHaveBeenCalledOnce();
    expect(harness.realtime.speakToUser).not.toHaveBeenCalled();
    expect(harness.realtime.commitInputAudio).not.toHaveBeenCalled();
    harness.coordinator.dispose();
  });

  // 【補足】保留中のフレームが捨てられる 3 つの場面: 新しい共有（feed-2）への置き換え、共有の明示的停止、
  // 通話停止。共有停止時は「以前の画像は過去のもの（historical）」と音声モデルへ伝える。
  it('discards pending frames on replacement, explicit stop and call stop', async () => {
    const harness = makeHarness();
    await harness.coordinator.start(call);
    harness.coordinator.handleScreenFeed(start);
    harness.coordinator.handleScreenFeed(frame('old'));
    harness.coordinator.handleScreenFeed({ ...start, feedId: 'feed-2' });
    harness.coordinator.handleScreenFeed(frame('stale'));
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).not.toHaveBeenCalled();
    harness.coordinator.handleScreenFeed(frame('current', 'feed-2'));
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).toHaveBeenCalledExactlyOnceWith(
      'current',
    );
    harness.coordinator.handleScreenFeed({
      type: 'host.screen_feed_stop',
      epoch: 1,
      feedId: 'feed-2',
    });
    expect(harness.realtime.sendBackendContext).toHaveBeenLastCalledWith(
      expect.stringContaining('historical'),
    );
    harness.coordinator.handleScreenFeed(frame('after-stop', 'feed-2'));
    expect(harness.realtime.pushImage).toHaveBeenCalledOnce();
    harness.coordinator.handleScreenFeed({ ...start, feedId: 'feed-3' });
    const stopping = harness.coordinator.stop(call);
    harness.coordinator.handleScreenFeed(frame('after-call', 'feed-3'));
    expect(harness.realtime.pushImage).toHaveBeenCalledOnce();
    await stopping;
  });

  // 【補足】短時間に大量のフレームが来ても 1 枚しか送らず、1 秒経てば同じ画面（静止画）でも再送すること。
  // どちらの場合も音声モデルに発話を要求しない。
  it('bounds burst traffic and continues static frames without requesting speech', async () => {
    const harness = makeHarness();
    await harness.coordinator.start(call);
    vi.useFakeTimers();
    harness.coordinator.pushAudio(audio);
    harness.coordinator.handleScreenFeed(start);
    harness.coordinator.handleScreenFeed(frame('same'));
    harness.coordinator.pushAudio(audio);
    harness.coordinator.handleScreenFeed(frame('burst'));
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    harness.coordinator.handleScreenFeed(frame('same'));
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).toHaveBeenCalledTimes(2);
    expect(harness.realtime.speakToUser).not.toHaveBeenCalled();
    harness.coordinator.dispose();
  });

  // 【補足】共有開始前の音声ではなく、フレームの後に「新たに受理された」音声を待ってから画像を送ること。
  // pushAudio が false（未受理）の間は送らない。画像は音声の後に送られる（invocationCallOrder で確認）。
  it('waits for fresh audio even after earlier audio and keeps only the latest paused frame', async () => {
    const harness = makeHarness();
    await harness.coordinator.start(call);
    harness.coordinator.pushAudio(audio);
    harness.coordinator.handleScreenFeed(start);
    harness.coordinator.handleScreenFeed(frame('old'));
    harness.coordinator.handleScreenFeed(frame('latest'));
    expect(harness.realtime.pushImage).not.toHaveBeenCalled();
    harness.realtime.pushAudio.mockReturnValueOnce(false);
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).not.toHaveBeenCalled();
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).toHaveBeenCalledExactlyOnceWith(
      'latest',
    );
    const audioOrder =
      harness.realtime.pushAudio.mock.invocationCallOrder.at(-1)!;
    expect(
      harness.realtime.pushImage.mock.invocationCallOrder[0],
    ).toBeGreaterThan(audioOrder);
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).toHaveBeenCalledOnce();
    harness.coordinator.dispose();
  });

  // 【補足】間隔制限（900ms）で送れなかったフレームは最新のものだけ保持し、制限が明けた後の音声で送ること。
  // 500ms 時点では 'first' のみ、さらに 400ms 後（計 900ms）に 'latest' が送られる。共有停止後は送らない。
  it('retains the latest rate-limited frame until eligible audio arrives', async () => {
    const harness = makeHarness();
    await harness.coordinator.start(call);
    vi.useFakeTimers();
    harness.coordinator.handleScreenFeed(start);
    harness.coordinator.handleScreenFeed(frame('first'));
    harness.coordinator.pushAudio(audio);
    harness.coordinator.handleScreenFeed(frame('superseded'));
    harness.coordinator.pushAudio(audio);
    await vi.advanceTimersByTimeAsync(500);
    harness.coordinator.handleScreenFeed(frame('latest'));
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).toHaveBeenCalledExactlyOnceWith('first');
    await vi.advanceTimersByTimeAsync(400);
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage.mock.calls).toEqual([
      ['first'],
      ['latest'],
    ]);
    harness.coordinator.handleScreenFeed(frame('stopped'));
    harness.coordinator.handleScreenFeed({
      type: 'host.screen_feed_stop',
      epoch: 1,
      feedId: 'feed-1',
    });
    await vi.advanceTimersByTimeAsync(1000);
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).toHaveBeenCalledTimes(2);
    harness.coordinator.dispose();
  });

  // 【補足】15 秒フレームが届かなければ共有をエラー（stopped arriving）にして保留画像を捨てること。
  // 通話自体は失敗させない（failCall は呼ばれない）。
  it('clears queued image when no more frames arrive', async () => {
    const harness = makeHarness();
    await harness.coordinator.start(call);
    vi.useFakeTimers();
    harness.coordinator.handleScreenFeed(start);
    harness.coordinator.handleScreenFeed(frame('abandoned'));
    await vi.advanceTimersByTimeAsync(15000);
    expect(harness.host.setScreenFeedState).toHaveBeenLastCalledWith(
      1,
      'feed-1',
      'error',
      expect.stringContaining('stopped arriving'),
    );
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).not.toHaveBeenCalled();
    expect(harness.host.failCall).not.toHaveBeenCalled();
    harness.coordinator.dispose();
  });

  // 【補足】プロバイダーが受理しなかった（pushImage が false）フレームを、後で再送するために保持しないこと。
  it('does not retain a provider-rejected frame for later replay', async () => {
    const harness = makeHarness();
    await harness.coordinator.start(call);
    harness.coordinator.pushAudio(audio);
    harness.coordinator.handleScreenFeed(start);
    harness.realtime.pushImage.mockReturnValueOnce(false);
    harness.coordinator.handleScreenFeed(frame('dropped'));
    harness.coordinator.pushAudio(audio);
    expect(harness.realtime.pushImage).toHaveBeenCalledExactlyOnceWith(
      'dropped',
    );
    expect(harness.host.failCall).not.toHaveBeenCalled();
    harness.coordinator.dispose();
  });

  // 【補足】画像送信が例外を投げても、例外を呼び出し元へ漏らさず、画面共有だけをエラーで止めて通話は続けること。
  it('stops only the feed when image transport throws', async () => {
    const harness = makeHarness();
    await harness.coordinator.start(call);
    harness.coordinator.pushAudio(audio);
    harness.coordinator.handleScreenFeed(start);
    harness.realtime.pushImage.mockImplementation(() => {
      throw new Error('socket');
    });
    harness.coordinator.handleScreenFeed(frame('rejected'));
    expect(() => harness.coordinator.pushAudio(audio)).not.toThrow();
    expect(harness.host.setScreenFeedState).toHaveBeenLastCalledWith(
      1,
      'feed-1',
      'error',
      expect.any(String),
    );
    expect(harness.host.failCall).not.toHaveBeenCalled();
    harness.coordinator.dispose();
  });
});
