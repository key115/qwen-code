/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionArtifactRuntime } from '../../session/artifacts/sessionArtifactRuntime.js';
import {
  makeFakeConfig,
  ASK_USER_TOOL_NAME,
  runLogger,
  createUserMessage,
  ToolConfirmationOutcome,
  type Model,
  type QueryEvent,
} from '@qwen-code/core';
import type {
  SessionExecutionState,
  SessionExecutionUpdate,
} from '../../session/localSession.js';
import type {
  SessionChange,
  SessionMessageInput,
  SessionSubmitOptions,
} from '../../session/sessionPort.js';
import type { SessionState, SessionUpdate } from '../../session/session.js';
import { createPermissionQueueStore } from '../permissions/permissionQueueStore.js';
import { createSessionUiBinding } from './prepareSessionUi.js';
import { StreamingState, type HistoryItemWithoutId } from '../types.js';
import { NOOP_RUNTIME_PROJECTION } from '../hooks/localSession.shared.js';
import { testProviderModel } from '../../../../core/src/test-utils/model-resolution.js';
import {
  LocalTuiSessionAdapter,
  type LocalTuiSessionSource,
} from './localTuiSessionAdapter.js';

// 【補足】このファイルの役割: localTuiSessionAdapter.ts の LocalTuiSessionAdapter を検証する。
// このアダプターは、同じ CLI プロセス内で動く既存の TUI 実行器（runtime・Config・権限キュー）を、
// リモートセッションと同じ共通セッション API（SessionPort / SessionHandle）として見せる Adapter パターンの実装。
// 主な検証観点:
//   - タイトル・モデル・権限モード・設定などの操作が、元の Config / Provider / runtime に正しく委譲されるか
//   - 入力送信の経路（人手のキーボード入力 → submitUserInput、ブリッジ経由 → submitQuery）と、
//     メッセージ ID・添付内容・オプションが加工されずに渡るか
//   - セッションの解放・再バインド・復元・所有者変更の後で、遅れて完了した非同期処理の結果を捨てるか
//   - observe（メッセージの出来事）/ observeUpdates（状態の差分）/ observeExecution（実行イベント）の
//     購読と通知の順序・回数
//   - 権限確認（パーミッション）とアーティファクト登録のセッション切り替え時の扱い
//
// 【補足】fixture(): テスト用の偽の実行環境一式を作るヘルパー。
//   - config: makeFakeConfig() で作る本物に近い Config。getModel 等を vi.spyOn で owner.state から読むよう差し替える
//   - runtime: 実行器の各メソッドを vi.fn() のスパイにしたもの（呼び出し引数を検証する）
//   - operations: Config / ModelProviderManager のメソッドへのスパイ（モデル変更、権限モード変更など）
//   - owner: 「現在の TUI の所有者が持つ状態」。update() で差し替えることで、TUI 側の状態変化を模擬する
//   - readSource(): アダプターが毎回呼び出して最新のソース（実行器や状態）を読む関数
// アダプターは new した直後に start() まで行う。
function fixture(overrides: Partial<LocalTuiSessionSource> = {}) {
  const config = makeFakeConfig();
  const permissionQueue = createPermissionQueueStore();
  const messages = [createUserMessage('existing', { uuid: 'existing' })];
  const runtime = {
    submitUserInput: vi.fn<LocalTuiSessionSource['runtime']['submitUserInput']>(
      async () => {},
    ),
    submitQuery: vi.fn<LocalTuiSessionSource['runtime']['submitQuery']>(
      async () => {},
    ),
    dispose: vi.fn(async () => {}),
    cancelOngoingRequest: vi.fn(),
    handlePermissionModeChange: vi.fn(async () => {}),
    getIsResponding: (): boolean =>
      owner.state.activity?.isResponding ?? owner.execution.isResponding,
    activeModelQueue: null,
    getMessages: vi.fn(() => messages),
    getConversationMessages: vi.fn(() => messages),
    setMessages: vi.fn(),
    replaceMessages: vi.fn<LocalTuiSessionSource['runtime']['replaceMessages']>(
      async () => {},
    ),
  };
  const manager = config.getModelProviderManager();
  const operations = {
    restore: vi.fn(async (_input: unknown) => true),
    interrupt: runtime.cancelOngoingRequest,
    setModel: vi.spyOn(config, 'setModel').mockImplementation(async (model) => {
      owner.state = { ...owner.state, model };
      return true;
    }),
    setPermissionMode: vi
      .spyOn(config, 'setPermissionMode')
      .mockImplementation((mode) => {
        owner.state = { ...owner.state, permissionMode: mode };
      }),
    setTitle: vi
      .spyOn(config, 'persistSessionTitle')
      .mockImplementation(async (title) => {
        owner.state = { ...owner.state, title };
      }),
    refreshModels: vi
      .spyOn(manager, 'listModels')
      .mockResolvedValue([testProviderModel('m')]),
    setContextWindow: vi.spyOn(manager, 'setModelConfig').mockReturnValue(true),
  };
  let owner: {
    config: typeof config;
    runtime: typeof runtime;
    state: Omit<SessionState, 'access' | 'models' | 'approvals'>;
    execution: SessionExecutionState;
  } = {
    config,
    runtime,
    state: {
      model: 'initial',
      permissionMode: 'default',
      title: null,
      modeChoices: ['default'],
      initialMessages: { pendingAssistantText: '', activityStatus: 'idle' },
      initialHistory: [],
      pendingHistory: [],
      historyAvailable: true,
    },
    execution: {
      canSubmitMessage: true,
      isResponding: false,
      pendingToolCalls: [],
    },
  };
  vi.spyOn(config, 'getModel').mockImplementation(() => owner.state.model);
  vi.spyOn(config, 'getPermissionMode').mockImplementation(
    () => owner.state.permissionMode,
  );
  vi.spyOn(config.topicState, 'getTopic').mockImplementation(
    () => owner.state.title ?? undefined,
  );
  vi.spyOn(manager, 'getModel').mockImplementation(async (key) =>
    testProviderModel(key),
  );
  vi.spyOn(manager, 'getModelConfig').mockImplementation(() => ({
    reasoning: { effort: owner.state.reasoningEffort },
    context: { contextWindow: owner.state.contextWindow },
  }));
  const readSource = (): LocalTuiSessionSource => ({
    config: owner.config,
    runtime: { ...owner.runtime, toolRegistry: owner.config.toolRegistry },
    permissionQueue,
    isReadyForInput: () => owner.execution.canSubmitMessage,
    isClosed: () => false,
    restoreSession: operations.restore,
    model: testProviderModel(owner.state.model),
    history: owner.state
      .initialHistory as unknown as LocalTuiSessionSource['history'],
    projection: {
      ...NOOP_RUNTIME_PROJECTION,
      getStreamingState: () =>
        (owner.state.activity?.status as StreamingState) ??
        (owner.state.initialMessages.activityStatus === 'running'
          ? StreamingState.Responding
          : StreamingState.Idle),
      getToolCalls: () =>
        owner.execution.pendingToolCalls as ReturnType<
          LocalTuiSessionSource['projection']['getToolCalls']
        >,
      getSnapshot: () => ({
        lastTurnEnd: null,
        streamingState:
          (owner.state.activity?.status as StreamingState) ??
          (owner.state.initialMessages.activityStatus === 'running'
            ? StreamingState.Responding
            : StreamingState.Idle),
        isModelTurnActive:
          owner.state.activity?.isModelTurnActive ??
          owner.execution.isResponding,
        thought: owner.state.activity?.thought ?? null,
        pendingHistoryItems: owner.state
          .pendingHistory as unknown as HistoryItemWithoutId[],
        pendingToolCalls: owner.execution.pendingToolCalls as ReturnType<
          LocalTuiSessionSource['projection']['getToolCalls']
        >,
      }),
    },
    ...overrides,
  });
  const adapter = new LocalTuiSessionAdapter(config, readSource);
  void adapter.start();
  return {
    config,
    runtime,
    operations,
    permissionQueue,
    adapter,
    readSource,
    get owner() {
      return owner;
    },
    update(next: Partial<typeof owner>) {
      owner = { ...owner, ...next };
    },
  };
}
// 【補足】テスト共通の入力メッセージ（テキスト＋base64 画像）。リモートから届いた想定で ID を持つ。
const message: SessionMessageInput = {
  id: 'remote-original',
  text: 'look',
  content: [
    { type: 'text', text: 'look' },
    {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' },
    },
  ],
};
// 【補足】ブリッジ（リモート操作）経由の送信であることを示すオプション。この場合は submitQuery 経路になる。
const bridgeOptions: SessionSubmitOptions = { origin: { kind: 'bridge' } };
// 【補足】core のクエリイベントの例: モデル応答テキストのストリーミング差分（'answer'）。
const event: QueryEvent = {
  type: 'stream_event',
  event: {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: 'answer' },
  },
};
// 【補足】fixture 内の vi.spyOn を各テスト後に元へ戻す。
afterEach(() => vi.restoreAllMocks());

describe('local TUI session adapter', () => {
  // 【補足】自動タイトル生成の ON/OFF はアダプター自身が保持し、applySettings で切り替えられる。
  // 切り替えただけでタイトルの保存（setTitle）は呼ばれない。
  it('owns automatic title settings through the native session interface', async () => {
    const h = fixture();
    expect(h.adapter.automaticTitleEnabled).toBe(true);
    await h.adapter.applySettings({ automaticTitleEnabled: false });
    expect(h.adapter.automaticTitleEnabled).toBe(false);
    expect(h.adapter.automaticTitleEnabled).toBe(false);
    await h.adapter.applySettings({ automaticTitleEnabled: true });
    expect(h.adapter.automaticTitleEnabled).toBe(true);
    expect(h.operations.setTitle).not.toHaveBeenCalled();
  });
  // 【補足】自動タイトルの上書き設定はバインド（接続）単位のもので、release で既定値（true）に戻る。
  it('clears the binding-scoped automatic title override when the native owner releases', async () => {
    const h = fixture();
    await h.adapter.applySettings({ automaticTitleEnabled: false });
    await h.adapter.release();
    expect(h.adapter.automaticTitleEnabled).toBe(true);
  });
  // 【補足】タイトル生成は core の既存関数 generateRemoteSessionTitleForMessages に会話履歴を渡して委譲する。
  // 生成結果を返すだけで、保存はしない（保存するかは呼び出し側が決める）。
  // `await import(...)` で取得したモジュールに vi.spyOn すると、そのエクスポート関数を差し替えられる。
  it('delegates title generation to the existing native generator without scheduling it', async () => {
    const core = await import('@qwen-code/core');
    const generate = vi
      .spyOn(core, 'generateRemoteSessionTitleForMessages')
      .mockResolvedValueOnce('Generated title');
    const h = fixture();
    await expect(h.adapter.generateTitle()).resolves.toBe('Generated title');
    expect(generate).toHaveBeenCalledExactlyOnceWith({
      config: h.config,
      messages: h.runtime.getConversationMessages(),
    });
    expect(h.operations.setTitle).not.toHaveBeenCalled();
  });
  // 【補足】タイトル生成中に release された場合、後から完了したタイトルは捨てて null を返す。
  // finish に Promise の resolve を保持しておき、好きなタイミングで完了させる手法。
  // `let finish!: ...` の `!` は「後で必ず代入される」とコンパイラに伝える明確な代入アサーション。
  it('discards a title generated for a released native binding', async () => {
    const core = await import('@qwen-code/core');
    let finish!: (title: string) => void;
    vi.spyOn(
      core,
      'generateRemoteSessionTitleForMessages',
    ).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const h = fixture();
    const pending = h.adapter.generateTitle();
    await h.adapter.release();
    finish('old title');
    await expect(pending).resolves.toBeNull();
  });
  // 【補足】getState() は呼ぶたびに実行器の「生の」値（getter の isResponding）を読むので、再描画を待たずに最新値が見える。
  // 一方 observeUpdates への通知は sync()（TUI が状態を確定した合図）で差分があったときだけ行い、
  // 変化がない 2 回目の sync() では通知しない（updates は 2 件のまま。1 件目は購読直後の初期通知）。
  it('publishes changed execution facts and reads the original live guard without another render', () => {
    const h = fixture();
    let responding = false;
    const activity = {
      status: 'idle' as const,
      isModelTurnActive: false,
      thought: null,
      get isResponding() {
        return responding;
      },
    };
    h.update({ state: { ...h.owner.state, activity } });
    h.adapter.sync();
    const updates: SessionUpdate[] = [];
    h.adapter.observeUpdates((update) => updates.push(update));
    const before = h.adapter.getState();
    responding = true;
    expect(h.adapter.getState().activity!.isResponding).toBe(true);
    expect(before.activity!.isResponding).toBe(false);
    h.adapter.sync();
    expect(updates).toHaveLength(2);
    h.adapter.sync();
    expect(updates).toHaveLength(2);
  });
  // 【補足】入力送信の処理が戻った時点の実際の実行状態（isResponding）を、共通 UI バインディング
  // （prepareSessionUi.ts の createSessionUiBinding）側の getIsResponding / workerStatus に反映することを検証。
  it.each([false, true])(
    'reads actual execution after input returns with responding=%s',
    async (isResponding) => {
      const h = fixture();
      const binding = createSessionUiBinding(h.adapter, 'local');
      binding.bindHistoryWriter(vi.fn());
      const stop = binding.uiSession.observeSession();
      h.runtime.submitUserInput.mockImplementationOnce(async () => {
        h.update({ execution: { ...h.owner.execution, isResponding } });
      });
      try {
        await binding.uiSession.submitMessage(message);
        expect(binding.uiSession.getIsResponding()).toBe(isResponding);
        expect(binding.uiSession.getSnapshot().workerStatus).toBe(
          isResponding ? 'running' : 'idle',
        );
      } finally {
        stop();
        await binding.dispose();
      }
    },
  );

  // 【補足】完了イベント（ターン終了など）が来なくても、TUI が確定した実行状態が running → idle と変われば
  // status の出来事を通知する。後から observe した購読者には、まず現在状態の snapshot が 1 回届く。
  it('notifies message observers when committed native activity changes without a terminal event', async () => {
    const h = fixture();
    const changes: SessionChange[] = [];
    h.adapter.observe((change) => changes.push(change));
    for (const activityStatus of ['running', 'idle']) {
      h.update({
        state: {
          ...h.owner.state,
          initialMessages: { pendingAssistantText: '', activityStatus },
        },
      });
      h.adapter.sync();
      if (activityStatus === 'running') h.adapter.handleQueryEvent(event);
    }
    expect(changes.filter((change) => change.type === 'status')).toEqual([
      { type: 'status', activityStatus: 'running', transition: true },
      { type: 'status', activityStatus: 'idle', transition: true },
    ]);
    const current = vi.fn();
    h.adapter.observe(current)();
    expect(current).toHaveBeenCalledExactlyOnceWith({
      type: 'snapshot',
      reason: 'observe',
      state: expect.objectContaining({
        pendingAssistantText: '',
        activityStatus: 'idle',
      }),
    });
  });

  // 【補足】request_start で実行中（running）になった直後に、まだ idle のままの確定状態で sync() しても
  // idle に戻さない（進行中のリクエスト表示を古い状態で上書きしない）。
  it('does not overwrite a live request with unchanged committed activity', () => {
    const h = fixture();
    const changes: SessionChange[] = [];
    h.adapter.observe((change) => changes.push(change));
    h.adapter.handleQueryEvent({ type: 'request_start' });
    h.adapter.sync();
    expect(changes.filter((change) => change.type === 'status')).toEqual([
      { type: 'status', activityStatus: 'running', transition: true },
    ]);
  });

  // 【補足】入力送信の完了前に、セッションが解放・再バインド・復元（ID 変更）・所有者（Config）変更された場合、
  // 遅れて完了した送信の status を通知しないことを検証（別のセッションの表示を乱さないため）。
  it.each(['released', 'rebound', 'restored', 'owner changed'] as const)(
    'does not publish late input activity after the session is %s',
    async (change) => {
      const h = fixture();
      let complete!: () => void;
      h.runtime.submitUserInput.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
      );
      const changes: SessionChange[] = [];
      h.adapter.observe((update) => changes.push(update));
      const submitted = h.adapter.submitMessage(message);
      if (change === 'released' || change === 'rebound') {
        await h.adapter.release();
        if (change === 'rebound') await h.adapter.start();
      } else if (change === 'restored') {
        vi.spyOn(h.config, 'getSessionId').mockReturnValue('restored-id');
        h.adapter.sync();
      } else {
        h.update({ config: makeFakeConfig() });
      }
      changes.length = 0;
      complete();
      await submitted;
      expect(changes.some((update) => update.type === 'status')).toBe(false);
    },
  );

  // 【補足】モデル変更は Config.setModel に委譲し、その保存結果（true/false）をそのまま返す。
  // sessionOnly: false は第 2 引数 false として渡る。
  it.each([true, false])(
    'preserves the native model save result %s',
    async (saved) => {
      const h = fixture();
      h.operations.setModel.mockResolvedValueOnce(saved);
      await expect(
        h.adapter.setModel('next', undefined, undefined, {
          sessionOnly: false,
        }),
      ).resolves.toBe(saved);
      expect(h.operations.setModel).toHaveBeenCalledExactlyOnceWith(
        'next',
        false,
      );
    },
  );
  // 【補足】権限モード変更の検証エラーは同期的に throw のまま呼び出し元へ伝える。
  // 一方、解放済み（released）のセッションへの変更は非同期の reject になり、Config には届かない。
  it('preserves synchronous permission validation and asynchronous binding failures', async () => {
    const h = fixture();
    h.operations.setPermissionMode.mockImplementationOnce(() => {
      throw new Error('mode unavailable');
    });
    const metadata = { trigger: 'shortcut' as const };
    expect(() => h.adapter.setPermissionMode('yolo', metadata)).toThrow(
      'mode unavailable',
    );
    expect(h.operations.setPermissionMode).toHaveBeenCalledExactlyOnceWith(
      'yolo',
      metadata,
    );
    await h.adapter.release();
    await expect(h.adapter.setPermissionMode('yolo', metadata)).rejects.toThrow(
      'released',
    );
    expect(h.operations.setPermissionMode).toHaveBeenCalledOnce();
  });
  // 【補足】ローカル入力の付帯情報（貼り付け内容、コマンドモード、キュー済みコマンドなど）を、
  // 作り直さず同じオブジェクト参照のまま submitUserInput に渡すことを検証（toBe で参照一致）。
  it('forwards the original local input context without rebuilding the queued batch', async () => {
    const h = fixture();
    const options: SessionSubmitOptions = {
      pastedContents: {
        1: {
          id: 1,
          type: 'image',
          content: '',
          sourcePath: '/local/image.png',
        },
      },
      commandMode: 'bash',
      queuedCommands: [
        { prompt: 'look', commandMode: 'bash', uuid: message.id },
      ],
      suppressWorkflowKeyword: true,
    };
    await h.adapter.submitMessage(message, options);
    expect(h.runtime.submitUserInput).toHaveBeenCalledWith(
      message.text,
      expect.objectContaining(options),
    );
    expect(h.runtime.submitUserInput.mock.calls[0][1]?.queuedCommands).toBe(
      options.queuedCommands,
    );
    expect(h.runtime.submitUserInput.mock.calls[0][1]?.pastedContents).toBe(
      options.pastedContents,
    );
  });

  // 【補足】共通 UI バインディング経由で送信しても、ローカルの入力経路（submitUserInput）が自分で
  // ユーザー入力を履歴に書くので、バインディング側で重複して書かない（履歴は 1 件だけ）。
  it('uses the original local input history when consumed by the common UI binding', async () => {
    const h = fixture();
    const binding = createSessionUiBinding(h.adapter);
    const history = vi.fn<(item: HistoryItemWithoutId) => void>();
    binding.bindHistoryWriter(history);
    const stop = binding.uiSession.observeSession();
    h.runtime.submitUserInput.mockImplementation(async (text, options) => {
      if (!options?.userMessage?.uuid) throw new Error('Missing input UUID');
      history({ type: 'user', text });
      h.adapter.handleLocalUserMessage({
        uuid: options.userMessage.uuid,
        text,
      });
    });
    try {
      await binding.uiSession.submitMessage({
        id: 'typed-original',
        text: 'typed',
        content: [{ type: 'text', text: 'typed' }],
      });
      expect(history.mock.calls).toEqual([[{ type: 'user', text: 'typed' }]]);
      expect(h.runtime.submitUserInput).toHaveBeenCalledOnce();
      expect(h.runtime.submitQuery).not.toHaveBeenCalled();
    } finally {
      stop();
      await binding.dispose();
    }
  });

  // 【補足】ローカル実行の思考・本文のストリームは表示状態として読むが、思考の履歴はローカル実行器が
  // 既に書いているため、バインディング側では履歴に書かない。
  it('reads local thinking and text without writing thinking history a second time', async () => {
    const h = fixture();
    const binding = createSessionUiBinding(h.adapter);
    const history = vi.fn<(item: HistoryItemWithoutId) => void>();
    binding.bindHistoryWriter(history);
    const stop = binding.uiSession.observeSession();
    try {
      h.adapter.handleQueryEvent({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: '**Checking**\nDetails' },
        },
      });
      h.adapter.handleQueryEvent({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'answer' },
        },
      });
      expect(binding.uiSession.getSnapshot().pendingAssistantText).toBe(
        'answer',
      );
      expect(history).not.toHaveBeenCalled();
    } finally {
      stop();
      await binding.dispose();
    }
  });
  // 【補足】origin 未指定または human（人手の入力）の場合は、ローカル入力の入口 submitUserInput を使う。
  // 画像の media_type（SessionPort 側の表記）は core 側の mediaType に変換して渡す。
  // 受付可否（canSubmitMessage）で拒否するのはブリッジ由来の入力だけなので、false でも人手の入力は渡される
  // （ローカルの入力経路は実行中でも入力をキューに積めるため）。
  it.each([undefined, { kind: 'human' } as const])(
    'routes human origin %s through the original local input entry',
    async (origin) => {
      const h = fixture();
      h.update({
        execution: { ...h.owner.execution, canSubmitMessage: false },
      });
      await h.adapter.submitMessage(message, {
        origin,
        timestamp: '2026-11-02T12:00:00Z',
      });
      expect(h.runtime.submitUserInput).toHaveBeenCalledExactlyOnceWith(
        'look',
        {
          hideFromDisplay: undefined,
          userMessage: { uuid: message.id, timestamp: '2026-11-02T12:00:00Z' },
          contentBlocks: [
            { type: 'text', text: 'look' },
            {
              type: 'image',
              source: {
                type: 'base64',
                mediaType: 'image/png',
                data: 'aW1hZ2U=',
              },
            },
          ],
        },
      );
      expect(h.runtime.submitQuery).not.toHaveBeenCalled();
    },
  );

  // 【補足】observeExecution の購読者は独立して解除でき、1 人が解除しても他の購読者や送信、接続状態に影響しない。
  // start() を 2 回目に呼んでも権限キューを二重に購読しない（fixture で既に start 済み）。
  it('starts observation once and lets consumers unsubscribe independently', async () => {
    const h = fixture();
    const first = vi.fn();
    const second = vi.fn();
    const stopFirst = h.adapter.observeExecution(first);
    const stopSecond = h.adapter.observeExecution(second);
    const subscribe = vi.spyOn(h.permissionQueue, 'subscribe');
    await h.adapter.start();
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    expect(subscribe).not.toHaveBeenCalled();
    stopFirst();
    h.adapter.handleQueryEvent(event);
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledTimes(2);
    await h.adapter.submitMessage({
      id: 'local-after-unsubscribe',
      text: 'continue',
      content: [{ type: 'text', text: 'continue' }],
    });
    expect(h.runtime.submitUserInput).toHaveBeenCalledOnce();
    stopSecond();
    expect(h.adapter.getState().access.status).toBe('connected');
    expect(h.runtime.dispose).not.toHaveBeenCalled();
  });

  // 【補足】送信処理の中でローカル入力のコールバック（handleLocalUserMessage）が同じ ID で呼ばれても、
  // input_prepared の通知は 1 回だけ（二重表示を防ぐ）。
  it('publishes input preparation once when the local input callback observes the submitted identity', async () => {
    const h = fixture();
    h.runtime.submitUserInput.mockImplementationOnce(async () => {
      h.adapter.handleLocalUserMessage({
        uuid: message.id,
        text: message.text,
      });
    });
    const changes: SessionChange[] = [];
    h.adapter.observe((change) => changes.push(change));
    await h.adapter.submitMessage(message);
    expect(h.runtime.submitUserInput).toHaveBeenCalledOnce();
    expect(
      changes.filter((change) => change.type === 'input_prepared'),
    ).toHaveLength(1);
  });
  // 【補足】start() 前のアダプターは休止状態: 権限キューを購読せず、イベントも処理せず、接続状態は disconnected、
  // 送信は 'released' で拒否する。start() 後に初めて購読し、observe すると snapshot が 1 件届く。
  it('does not observe permissions or process events before start', async () => {
    const h = fixture();
    await h.adapter.release();
    const subscribe = vi.spyOn(h.permissionQueue, 'subscribe');
    const adapter = new LocalTuiSessionAdapter(h.config, h.readSource);
    adapter.sync();
    adapter.handleQueryEvent(event);
    adapter.handleLocalUserMessage({ uuid: 'dormant', text: 'ignored' });
    expect(subscribe).not.toHaveBeenCalled();
    expect(adapter.getState().access.status).toBe('disconnected');
    await expect(adapter.submitMessage(message)).rejects.toThrow('released');
    await adapter.start();
    expect(subscribe).toHaveBeenCalledOnce();
    const changes: SessionChange[] = [];
    adapter.observe((change) => changes.push(change));
    expect(changes).toHaveLength(1);
  });
  // 【補足】ブリッジ経由の送信は submitQuery を 1 回だけ呼び、メッセージ ID・タイムスタンプ・画像・origin を保ったまま
  // キュー済みコマンド（queuedCommands）として渡す。bridgeOrigin / skipSlashCommands: true により、
  // リモートから来た '/...' 文字列をスラッシュコマンドとして実行しない（安全のため）。
  // 元の message は変更されない（structuredClone で取った複製と比較）。
  // 出来事の順序は snapshot → input_prepared → send_started → send_finished → status。
  it('uses the existing executor once and preserves remote identity, content, origin and retry options', async () => {
    const h = fixture();
    const before = structuredClone(message);
    const options = {
      ...bridgeOptions,
      timestamp: '2026-10-30T01:02:03.000Z',
      hideFromDisplay: true,
    };
    const changes: SessionChange[] = [];
    const execution: SessionExecutionUpdate[] = [];
    h.adapter.observe((change) => changes.push(change));
    h.adapter.observeExecution((update) => execution.push(update));
    await h.adapter.submitMessage(message, options);
    expect(h.runtime.submitQuery).toHaveBeenCalledExactlyOnceWith('look', {
      hideFromDisplay: true,
      emitInputEvent: false,
      userMessage: { uuid: message.id, timestamp: options.timestamp },
      contentBlocks: [
        { type: 'text', text: 'look' },
        {
          type: 'image',
          source: { type: 'base64', mediaType: 'image/png', data: 'aW1hZ2U=' },
        },
      ],
      useInputProcessor: true,
      queuedCommands: [
        {
          prompt: expect.any(Array),
          preExpansionPrompt: 'look',
          commandMode: 'prompt',
          uuid: message.id,
          origin: bridgeOptions.origin,
          bridgeOrigin: true,
          skipSlashCommands: true,
        },
      ],
    });
    expect(message).toEqual(before);
    expect(changes.map((change) => change.type)).toEqual([
      'snapshot',
      'input_prepared',
      'send_started',
      'send_finished',
      'status',
    ]);
    expect(execution.map((update) => update.type)).toEqual(['snapshot']);
  });

  // 【補足】キーボードから入力されたメッセージは、ローカル実行器が既に送信しているので再送信しない。
  // 同じ ID のまま input_prepared として通知するだけ（hasDisplayHistory: true = 表示履歴はローカル側にある）。
  it('observes prepared keyboard input without resubmitting or generating another identity', () => {
    const h = fixture();
    const changes: SessionChange[] = [];
    h.adapter.observe((change) => changes.push(change));
    const contentBlocks = [{ type: 'text' as const, text: 'typed' }];
    h.adapter.handleLocalUserMessage({
      uuid: 'typed-original',
      text: 'typed',
      contentBlocks,
    });
    expect(changes.at(-1)).toEqual({
      type: 'input_prepared',
      source: { delivery: 'live', hasDisplayHistory: true },
      message: { id: 'typed-original', text: 'typed', content: contentBlocks },
    });
    expect(h.runtime.submitQuery).not.toHaveBeenCalled();
  });

  // 【補足】既に正規化済みのコンテンツ（URL 画像やプロンプトキャッシュのヒント cacheControl）を失わずに渡す。
  it('preserves normalized content blocks including cache hints', async () => {
    const h = fixture();
    const content = [
      {
        type: 'image',
        source: { type: 'url', url: 'https://example.test/a.png' },
        cacheControl: { type: 'ephemeral', ttl: '5m' },
      },
    ];
    await h.adapter.submitMessage({ ...message, content }, bridgeOptions);
    expect(h.runtime.submitQuery.mock.calls[0]![1]!.contentBlocks).toEqual(
      content,
    );
  });

  // 【補足】テキストだけの入力は contentBlocks を付けず、従来の文字列入力経路で渡す。
  // '/compact' のような文字列でも skipSlashCommands によりコマンドとしては実行されない。
  it('keeps the original plain-text input path', async () => {
    const h = fixture();
    await h.adapter.submitMessage(
      {
        id: 'plain',
        text: '/compact',
        content: [{ type: 'text', text: '/compact' }],
      },
      bridgeOptions,
    );
    expect(h.runtime.submitQuery).toHaveBeenCalledWith(
      '/compact',
      expect.objectContaining({
        contentBlocks: undefined,
        queuedCommands: [
          expect.objectContaining({
            prompt: '/compact',
            preExpansionPrompt: '/compact',
            uuid: 'plain',
            bridgeOrigin: true,
            skipSlashCommands: true,
          }),
        ],
      }),
    );
  });

  // 【補足】実行中で受付不可のときは 'not ready'、未対応のコンテンツ（tool_result）は 'Unsupported' で拒否。
  // 空のコンテンツは何も実行しない。いずれも独自の待ち行列を新たに作らない。
  it('does not execute busy or invalid input and does not create another queue', async () => {
    const h = fixture();
    h.update({ execution: { ...h.owner.execution, canSubmitMessage: false } });
    await expect(
      h.adapter.submitMessage(message, bridgeOptions),
    ).rejects.toThrow('not ready');
    h.update({ execution: { ...h.owner.execution, canSubmitMessage: true } });
    await expect(
      h.adapter.submitMessage({
        ...message,
        content: [{ type: 'tool_result' }],
      }),
    ).rejects.toThrow('Unsupported');
    await h.adapter.submitMessage({ ...message, content: [] });
    expect(h.runtime.submitQuery).not.toHaveBeenCalled();
  });

  // 【補足】送信の失敗は元のエラーオブジェクトのまま reject し、send_failed → send_finished → status(idle) を通知する。
  // 失敗後に同じ ID の入力を受け取ったら、改めて input_prepared を通知できる（重複排除の記録を残さない）。
  it.each(['human', 'bridge'] as const)(
    'retains %s execution failures and reports the actual activity after sending',
    async (kind) => {
      const h = fixture();
      const failure = new Error('original failure');
      (kind === 'bridge'
        ? h.runtime.submitQuery
        : h.runtime.submitUserInput
      ).mockRejectedValueOnce(failure);
      const changes: SessionChange[] = [];
      h.adapter.observe((change) => changes.push(change));
      await expect(
        h.adapter.submitMessage(message, { origin: { kind } }),
      ).rejects.toBe(failure);
      expect(changes.slice(-3)).toEqual([
        {
          type: 'send_failed',
          messageId: message.id,
          errorMessage: 'original failure',
        },
        { type: 'send_finished', messageId: message.id },
        { type: 'status', activityStatus: 'idle', transition: true },
      ]);
      h.adapter.handleLocalUserMessage({
        uuid: message.id,
        text: message.text,
      });
      expect(
        changes.filter((change) => change.type === 'input_prepared'),
      ).toHaveLength(2);
    },
  );

  // 【補足】アダプターは毎回 readSource() で最新の runtime / 状態を読むので、差し替え後の submitQuery が使われる。
  // replaceMessages の失敗は同じエラーのまま伝える。Config 自体が別物に変わったら 'binding has changed' で拒否。
  // release してもアダプターは実行器を dispose しない（実行器の寿命は TUI 側が管理する）。
  it('uses the latest owner operations and preserves replacement failure promises', async () => {
    const h = fixture();
    const nextSubmit = vi.fn<LocalTuiSessionSource['runtime']['submitQuery']>(
      async () => {},
    );
    h.update({
      runtime: { ...h.runtime, submitQuery: nextSubmit },
      state: { ...h.owner.state, model: 'latest' },
    });
    await h.adapter.submitMessage(message, bridgeOptions);
    expect(nextSubmit).toHaveBeenCalledOnce();
    expect(h.runtime.submitQuery).not.toHaveBeenCalled();
    expect(h.adapter.getState().model).toBe('latest');
    const failure = new Error('replace failed');
    h.runtime.replaceMessages.mockRejectedValueOnce(failure);
    await expect(h.adapter.replaceMessages([])).rejects.toBe(failure);
    h.update({ config: makeFakeConfig() });
    await expect(h.adapter.submitMessage(message)).rejects.toThrow(
      'binding has changed',
    );
    await h.adapter.release();
    expect(h.runtime.dispose).not.toHaveBeenCalled();
  });

  // 【補足】observeExecution の購読者に、イベントオブジェクトを加工せず（同一参照で）届ける。
  // 1 人目の購読者が通知中に handleTurnComplete() を呼ぶ「再入（reentry）」が起きても、
  // 2 人目には query_event → turn_complete の正しい順で届く。解除後は届かない。
  it('keeps execution events intact, ordered during reentry, and detachable', () => {
    const h = fixture();
    const first: SessionExecutionUpdate[] = [];
    const second: SessionExecutionUpdate[] = [];
    h.adapter.observeExecution((update) => {
      first.push(update);
      if (update.type === 'query_event') h.adapter.handleTurnComplete();
    });
    const stop = h.adapter.observeExecution((update) => second.push(update));
    h.adapter.handleQueryEvent(event);
    expect(second.map((update) => update.type)).toEqual([
      'snapshot',
      'query_event',
      'turn_complete',
    ]);
    expect(second[1]).toEqual({ type: 'query_event', event });
    expect(
      (second[1] as Extract<SessionExecutionUpdate, { type: 'query_event' }>)
        .event,
    ).toBe(event);
    stop();
    h.adapter.handleQueryEvent(event);
    expect(second).toHaveLength(3);
    expect(
      first.filter((update) => update.type === 'query_event'),
    ).toHaveLength(2);
  });

  // 【補足】購読直後の初回 snapshot を配信している最中に発生したイベントも取りこぼさず、snapshot の後に届ける。
  it('does not lose events emitted while delivering the first execution snapshot', () => {
    const h = fixture();
    const changes: SessionExecutionUpdate[] = [];
    h.adapter.observeExecution((update) => {
      changes.push(update);
      if (update.type === 'snapshot') h.adapter.handleQueryEvent(event);
    });
    expect(changes).toEqual([
      { type: 'snapshot', state: h.owner.execution },
      { type: 'query_event', event },
    ]);
  });

  // 【補足】初回配信で例外を投げた購読者は登録されない（例外は呼び出し元へ伝わり、以後のイベントも届かない）。
  it('removes an observer that fails during initial delivery', () => {
    const h = fixture();
    const fail = vi.fn(() => {
      throw new Error('observer failure');
    });
    expect(() => h.adapter.observeExecution(fail)).toThrow('observer failure');
    h.adapter.handleQueryEvent(event);
    expect(fail).toHaveBeenCalledOnce();
  });

  // 【補足】observe の購読者が通知中に例外を投げても、イベントの発生元（ローカル実行器）には例外を伝えず、
  // 他の購読者への配信も続ける。例外は runLogger.warn でログに残すだけ（1 回）。
  it('keeps faulty live message observers from interrupting the local producer', () => {
    const h = fixture();
    const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    h.adapter.observe((change) => {
      if (change.type !== 'snapshot') throw new Error('consumer failed');
    });
    const next = vi.fn();
    h.adapter.observe(next);
    expect(() => h.adapter.handleQueryEvent(event)).not.toThrow();
    expect(next).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'assistant_stream' }),
    );
    expect(warn).toHaveBeenCalledOnce();
  });

  // 【補足】sync() で TUI の確定状態の差分を通知する:
  //   - 変化がなければ購読直後の初回通知だけ（updates・execution とも 1 件）
  //   - 履歴が増えたら history/append、保留表示が変わったら history/pending を通知
  //   - 実行状態（受付可否・応答中）が変わったら observeExecution に snapshot を通知
  it('publishes current readiness, history and pending snapshots without redundant state notifications', async () => {
    const h = fixture();
    await h.adapter.start();
    const updates: SessionUpdate[] = [];
    const execution: SessionExecutionUpdate[] = [];
    h.adapter.observeUpdates((update) => updates.push(update));
    h.adapter.observeExecution((update) => execution.push(update));
    h.adapter.sync();
    expect(updates).toHaveLength(1);
    expect(execution).toHaveLength(1);
    const pending = [{ type: 'gemini', text: 'pending' }];
    const history = [{ type: 'user', text: 'history' }];
    h.update({
      state: {
        ...h.owner.state,
        initialHistory: history,
        pendingHistory: pending,
      },
      execution: {
        ...h.owner.execution,
        canSubmitMessage: false,
        isResponding: true,
      },
    });
    h.adapter.sync();
    expect(updates).toContainEqual({
      type: 'history',
      kind: 'append',
      record: history[0],
    });
    expect(updates).toContainEqual({
      type: 'history',
      kind: 'pending',
      records: pending,
    });
    expect(execution.at(-1)).toEqual({
      type: 'snapshot',
      state: h.owner.execution,
    });
  });

  // 【補足】release（観測の切り離し）と end（実行器の終了）の違いを検証する:
  //   1. release 後: イベントは届かず、送信・中断は 'released' で拒否。ただし実行器は dispose も中断もしない
  //      （切り離し中もローカルでは処理が続く）
  //   2. resume 後: 再接続し、切り離し中に進んだ内容（'continued while detached'）を snapshot で受け取れる
  //   3. end 後: 実行器を 1 回だけ dispose し（2 回呼んでも 1 回）、以後は 'ended' で送信を拒否
  it('separates observation release from executor shutdown and resumes observation', async () => {
    const h = fixture();
    await h.adapter.start();
    const events: SessionExecutionUpdate[] = [];
    h.adapter.observeExecution((update) => events.push(update));
    await h.adapter.release();
    h.adapter.handleQueryEvent(event);
    expect(events).toHaveLength(1);
    expect(h.runtime.dispose).not.toHaveBeenCalled();
    expect(h.operations.interrupt).not.toHaveBeenCalled();
    expect(h.adapter.getState().access.status).toBe('disconnected');
    await expect(h.adapter.submitMessage(message)).rejects.toThrow('released');
    await expect(h.adapter.interrupt()).rejects.toThrow('released');
    expect(h.operations.interrupt).not.toHaveBeenCalled();
    h.update({
      state: {
        ...h.owner.state,
        initialMessages: {
          pendingAssistantText: 'continued while detached',
          activityStatus: 'running',
        },
        pendingHistory: [{ type: 'gemini', text: 'continued while detached' }],
      },
    });
    await expect(h.adapter.resume()).resolves.toMatchObject({
      status: 'connected',
    });
    const recovered: SessionChange[] = [];
    h.adapter.observe((change) => recovered.push(change));
    expect(recovered[0]).toMatchObject({
      type: 'snapshot',
      state: { pendingAssistantText: 'continued while detached' },
    });
    h.adapter.handleQueryEvent(event);
    expect(events.at(-1)).toEqual({ type: 'query_event', event });
    expect(h.adapter.toolCallSnapshots).toBe(h.config.toolCallSnapshots);
    await h.adapter.end();
    await h.adapter.end();
    expect(h.runtime.dispose).toHaveBeenCalledOnce();
    expect(h.adapter.getState().access.status).toBe('disconnected');
    expect(h.adapter.getExecutionState().canSubmitMessage).toBe(false);
    await expect(h.adapter.submitMessage(message)).rejects.toThrow('ended');
  });

  // 【補足】セッション復元（restore）直後は、TUI がまだ古い履歴を持っているので通知しない。
  // TUI が新しいセッションの表示を確定して sync() したときに、reason: 'restore' の snapshot を新しい履歴で通知する。
  it('waits for the committed owner view instead of publishing old history after restore', async () => {
    const h = fixture();
    let sessionId = 'before';
    vi.spyOn(h.config, 'getSessionId').mockImplementation(() => sessionId);
    const before = [{ type: 'user', text: 'before' }];
    h.update({ state: { ...h.owner.state, initialHistory: before } });
    await h.adapter.start();
    const updates: SessionUpdate[] = [];
    h.adapter.observeUpdates((update) => updates.push(update));
    h.operations.restore.mockImplementationOnce(async () => {
      sessionId = 'after';
      return true;
    });
    await h.adapter.restore({ sessionId: 'after', messages: [] });
    expect(updates).toHaveLength(1);
    const after = [{ type: 'user', text: 'after' }];
    h.update({ state: { ...h.owner.state, initialHistory: after } });
    h.adapter.sync();
    expect(updates).toContainEqual(
      expect.objectContaining({
        type: 'snapshot',
        reason: 'restore',
        state: expect.objectContaining({ initialHistory: after }),
      }),
    );
  });

  // 【補足】復元は既存の所有者の restoreSession に入力をそのまま委譲する。セッション ID が変わったら、
  // 前のセッションでストリーミング中だった応答テキストは引き継がず空にする。
  it('restores through the existing owner and clears old pending text when identity changes', async () => {
    const h = fixture();
    let sessionId = 'before';
    vi.spyOn(h.config, 'getSessionId').mockImplementation(() => sessionId);
    await h.adapter.start();
    h.adapter.handleQueryEvent(event);
    const updates: SessionUpdate[] = [];
    h.adapter.observeUpdates((update) => updates.push(update));
    h.operations.restore.mockImplementationOnce(async () => {
      sessionId = 'after';
      return true;
    });
    const input = { sessionId: 'after', messages: [] };
    await h.adapter.restore(input);
    expect(h.operations.restore).toHaveBeenCalledExactlyOnceWith(input);
    // The UI publishes its committed view separately from the restore operation.
    // UI は確定した表示内容を、復元操作と別に公開する。
    h.adapter.sync();
    expect(updates.at(-1)).toMatchObject({
      type: 'snapshot',
      reason: 'restore',
      state: { access: { sessionId: 'after' } },
    });
    const messages: SessionChange[] = [];
    h.adapter.observe((change) => messages.push(change));
    expect(messages[0]).toMatchObject({
      type: 'snapshot',
      state: { pendingAssistantText: '' },
    });
  });

  // 【補足】ソースが changeModel（ホスト側のモデル変更処理）を持つ場合、セッション限定のモデル変更はそれに委譲する。
  // 永続的な変更（sessionOnly: false）は Config.setModel(…, false) で直接行い、ホストには回さない。
  it('delegates remote model changes to the host and keeps local changes in Config', async () => {
    const changeModel = vi.fn<NonNullable<LocalTuiSessionSource['changeModel']>>(
      async (config, model) => config.setModel(model, true),
    );
    const h = fixture({ changeModel });
    await h.adapter.setModel('remote-model');
    expect(changeModel).toHaveBeenCalledExactlyOnceWith(h.config, 'remote-model');
    expect(h.operations.setModel).toHaveBeenCalledExactlyOnceWith('remote-model', true);

    await h.adapter.setModel('local-model', undefined, undefined, { sessionOnly: false });
    expect(changeModel).toHaveBeenCalledOnce();
    expect(h.operations.setModel).toHaveBeenLastCalledWith('local-model', false);
  });

  // 【補足】設定系の操作が元の Config / ModelProviderManager に正しく委譲されることをまとめて検証:
  //   - setModel(モデル, 推論強度, コンテキスト長) → Config.setModel + Provider のモデル設定更新
  //   - 未対応の設定キーは 'Unsupported session settings' で拒否
  //   - 権限モード・タイトル・中断も各委譲先へ、失敗は同じエラーのまま伝える
  //   - refreshModels の結果は sync 後に getState().models として同じ参照で保持される
  it('uses the original Config and Provider for settings, preserves failures, and retains models', async () => {
    const h = fixture();
    await h.adapter.setModel('next', 'high', 1000);
    expect(h.operations.setModel).toHaveBeenCalledExactlyOnceWith('next', true);
    expect(h.operations.setContextWindow).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'next' }),
      {
        reasoning: { effort: 'high' },
        context: { contextWindow: 1000 },
      },
      false,
    );
    await h.adapter.setContextWindow(undefined);
    expect(h.operations.setContextWindow).toHaveBeenLastCalledWith(
      expect.objectContaining({ key: 'next' }),
      { context: { contextWindow: undefined } },
      undefined,
    );
    await expect(
      h.adapter.applySettings({ unsupportedSetting: true }),
    ).rejects.toThrow('Unsupported session settings');
    await h.adapter.setPermissionMode('auto');
    await h.adapter.setTitle('title');
    await h.adapter.interrupt();
    expect(h.operations.setPermissionMode).toHaveBeenCalledExactlyOnceWith(
      'auto',
    );
    expect(h.operations.setTitle).toHaveBeenCalledExactlyOnceWith('title');
    expect(h.operations.interrupt).toHaveBeenCalledOnce();
    const failure = new Error('model failed');
    h.operations.setModel.mockRejectedValueOnce(failure);
    await expect(h.adapter.setModel('bad')).rejects.toBe(failure);
    const models = await h.adapter.refreshModels();
    h.adapter.sync();
    expect(h.adapter.getState().models).toBe(models);
  });

  // 【補足】実行状態は getter で毎回最新値を読むので、UI の再描画前でも getExecutionState() や送信可否の判定に
  // 最新の値（応答中 → 受付不可）が反映される。sync() でその状態が購読者に通知される。
  it('observes current execution facts even before another UI render', async () => {
    const h = fixture();
    let responding = false;
    h.update({
      execution: {
        get canSubmitMessage() {
          return !responding;
        },
        get isResponding() {
          return responding;
        },
        pendingToolCalls: [],
      },
    });
    await h.adapter.start();
    const updates: SessionExecutionUpdate[] = [];
    h.adapter.observeExecution((update) => updates.push(update));
    responding = true;
    expect(h.adapter.getExecutionState()).toMatchObject({
      canSubmitMessage: false,
      isResponding: true,
    });
    await expect(
      h.adapter.submitMessage(message, bridgeOptions),
    ).rejects.toThrow('not ready');
    h.adapter.sync();
    expect(updates.at(-1)).toEqual({
      type: 'snapshot',
      state: {
        canSubmitMessage: false,
        isResponding: true,
        pendingToolCalls: [],
      },
    });
  });

  // 【補足】モデル一覧の取得中に、Config・セッション ID・モデル・認証情報（identity）・バインドのどれかが
  // 変わったら、取得結果を公開せず 'session changed' で拒否する（古いアカウントのモデル一覧を表示しないため）。
  it.each(['config', 'session', 'model', 'identity', 'binding'] as const)(
    'does not publish a model list after %s changes during refresh',
    async (changed) => {
      const h = fixture();
      let identity = 'identity-before';
      let model = 'model-before';
      let sessionId = h.config.getSessionId();
      vi.spyOn(h.config, 'getModelRequestIdentity').mockImplementation(
        () => identity,
      );
      vi.spyOn(h.config, 'getModel').mockImplementation(() => model);
      vi.spyOn(h.config, 'getSessionId').mockImplementation(() => sessionId);
      let resolve!: (models: Model[]) => void;
      h.operations.refreshModels.mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
      const updates: SessionUpdate[] = [];
      h.adapter.observeUpdates((update) => updates.push(update));
      const request = h.adapter.refreshModels();
      switch (changed) {
        case 'config':
          h.update({ config: makeFakeConfig() });
          break;
        case 'session':
          sessionId = 'session-after';
          break;
        case 'model':
          model = 'model-after';
          break;
        case 'identity':
          identity = 'identity-after';
          break;
        case 'binding':
          await h.adapter.release();
          await h.adapter.resume();
          break;
        default:
          throw new Error('Unexpected model refresh target');
      }
      resolve([testProviderModel('old')]);
      await expect(request).rejects.toThrow('session changed');
      expect(updates.some((update) => update.type === 'models')).toBe(false);
    },
  );

  // 【補足】実行器が出した権限確認（askHandler）に、ローカル UI とセッション API のどちらが先に答えても:
  //   - 最初の回答だけが採用される（ここでは両パターンとも承認が先）
  //   - 表示の購読を 1 つ止めても、確認要求自体はキューに残る
  //   - 確定後はキューも approvals も空になり、実行器は dispose されない
  it.each(['local', 'session'] as const)(
    'keeps the native ask handler when %s answers first',
    async (first) => {
      const h = fixture();
      const removed = vi.fn();
      const pending = h.permissionQueue.askHandler({
        toolUseId: 'native-approval',
        toolName: 'Read',
        input: { path: '/tmp/test' },
        toolCheckResult: {
          kind: 'ask',
          reason: {
            message: 'Read?',
            attribution: { type: 'other', reason: 'test' },
          },
        },
        onToolCheckResult: () => removed,
      });
      await vi.waitFor(() =>
        expect(h.permissionQueue.getById('native-approval')).toBeDefined(),
      );
      const prompt = h.permissionQueue.getById('native-approval')!;
      const binding = createSessionUiBinding(h.adapter, 'local');
      const stop = binding.uiSession.observeSession();
      expect(h.permissionQueue.getById('native-approval')).toBe(prompt);
      stop();
      // Ending one display observation must leave the executor's prompt alive.
      // 表示の監視を一つ終了しても、実行器のプロンプトは生きている必要がある。
      expect(h.permissionQueue.getById('native-approval')).toBe(prompt);
      if (first === 'local') {
        prompt.approve();
        await h.adapter.respondToApproval(
          'native-approval',
          ToolConfirmationOutcome.Cancel,
        );
      } else {
        await h.adapter.respondToApproval(
          'native-approval',
          ToolConfirmationOutcome.ProceedOnce,
        );
        prompt.reject();
      }
      await expect(pending).resolves.toEqual({ kind: 'approved' });
      expect(removed).toHaveBeenCalledOnce();
      expect(h.permissionQueue.size).toBe(0);
      expect(h.adapter.getState().approvals).toEqual([]);
      await binding.dispose();
      expect(h.runtime.dispose).not.toHaveBeenCalled();
    },
  );

  // 【補足】presentProxied（代理表示された確認要求）でも、ローカルの承認とセッション API の回答が競合した場合に
  // 確定は 1 回だけ（approve 1 回・reject 0 回）。二重に確定するとツールが二重実行・不整合になる恐れがある。
  it('settles an existing permission prompt once when local and session answers race', async () => {
    const h = fixture();
    await h.adapter.start();
    const approve = vi.fn();
    const reject = vi.fn();
    const remove = h.permissionQueue.presentProxied(
      {
        toolUseId: 'approval',
        toolName: 'Read',
        input: { path: '/tmp/test' },
        reason: {
          message: 'Read?',
          attribution: { type: 'other', reason: 'test' },
        },
        skippable: true,
      },
      {
        approve: (...args) => {
          remove();
          approve(...args);
        },
        reject: () => {
          remove();
          reject();
        },
        abort: () => remove(),
      },
    );
    expect(h.adapter.getState().approvals).toMatchObject([
      { id: 'approval', name: 'Read' },
    ]);
    h.permissionQueue.getById('approval')!.approve();
    await h.adapter.respondToApproval(
      'approval',
      ToolConfirmationOutcome.ProceedOnce,
    );
    expect(approve).toHaveBeenCalledOnce();
    expect(reject).not.toHaveBeenCalled();
    expect(h.adapter.getState().approvals).toEqual([]);
  });
  // 【補足】AskUserQuestion への回答は、呼び出し側で正規化済みの answers を入力に追加して承認する。
  // 確定後に Cancel が来ても何も起きない（承認は 1 回のまま）。
  it('settles question answers already normalized by the caller', async () => {
    const h = fixture();
    await h.adapter.start();
    const approve = vi.fn();
    const remove = h.permissionQueue.presentProxied(
      {
        toolUseId: 'question',
        toolName: ASK_USER_TOOL_NAME,
        input: { questions: [{ question: 'Continue?' }] },
        reason: {
          message: 'Answer?',
          attribution: { type: 'other', reason: 'test' },
        },
        skippable: false,
      },
      {
        approve: (...args) => {
          remove();
          approve(...args);
        },
        reject: () => remove(),
        abort: () => remove(),
      },
    );
    await h.adapter.respondToApproval(
      'question',
      ToolConfirmationOutcome.ProceedOnce,
      { answers: { 'Continue?': 'yes' } },
    );
    expect(approve).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ answers: { 'Continue?': 'yes' } }),
      undefined,
    );
    await h.adapter.respondToApproval(
      'question',
      ToolConfirmationOutcome.Cancel,
    );
    expect(approve).toHaveBeenCalledOnce();
  });
  // 【補足】readSettings は元の Config から出力スタイル一覧や実効設定を読むだけで、クエリは実行しない。
  it('reads settings and output styles from the original native config', async () => {
    const h = fixture();
    vi.spyOn(h.config, 'getAvailableOutputStyles').mockResolvedValue({
      default: {},
      concise: {},
    } as never);
    const settings = await h.adapter.readSettings();
    expect(settings.outputStyles).toEqual(['default', 'concise']);
    expect(settings.effective).toHaveProperty('ultracode');
    expect(settings.applied).toHaveProperty('effort');
    expect(h.runtime.submitQuery).not.toHaveBeenCalled();
  });
  // 【補足】手動タイトル設定の保存処理の中で既に sync({ title }) が通知された場合、title の更新通知は 1 回だけ。
  it('emits a manual title once when persistence already notified the owner', async () => {
    const h = fixture();
    const updates: SessionUpdate[] = [];
    h.adapter.observeUpdates((update) => updates.push(update));
    h.operations.setTitle.mockImplementationOnce(async (title) => {
      h.owner.state = { ...h.owner.state, title };
      h.adapter.sync({ title });
    });
    await h.adapter.setTitle('custom title');
    expect(updates.filter((update) => update.type === 'title')).toEqual([
      { type: 'title', title: 'custom title' },
    ]);
  });
  // 【補足】初期化時の設定（モデル・推論強度・システムプロンプト・追記プロンプト）を元の Config とソースの
  // setter に適用する。設定の適用だけでクエリは実行しない。
  it('keeps canonical initialization settings on the original Config and Provider', async () => {
    const system = vi.fn();
    const append = vi.fn();
    const h = fixture({
      setSystemPrompt: system,
      setAppendSystemPrompt: append,
    });
    await h.adapter.applySettings({
      model: 'chosen',
      reasoningEffort: 'high',
      systemPrompt: 'system',
      appendSystemPrompt: 'append',
    });
    expect(h.operations.setModel).toHaveBeenCalledExactlyOnceWith(
      'chosen',
      true,
    );
    expect(system).toHaveBeenCalledExactlyOnceWith('system');
    expect(append).toHaveBeenCalledExactlyOnceWith('append');
    expect(h.adapter.getState().model).toBe('chosen');
    expect(h.runtime.submitQuery).not.toHaveBeenCalled();
  });
  // 【補足】設定適用中のモデル情報取得（非同期）の間に呼び出し元が AbortController で中断したら、
  // その後でフラグ設定（setUltracode）を書き換えない。中断された操作が後から副作用を起こさないため。
  it('does not mutate flag settings after their caller aborts during model lookup', async () => {
    const h = fixture();
    let finish!: (model: Model) => void;
    vi.spyOn(
      h.config.getModelProviderManager(),
      'getModel',
    ).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const setFlag = vi.spyOn(h.config, 'setUltracode');
    const controller = new AbortController();
    const applying = h.adapter.applySettings(
      { ultracode: true },
      { signal: controller.signal },
    );
    controller.abort();
    finish(testProviderModel('initial'));
    await expect(applying).rejects.toThrow();
    expect(setFlag).not.toHaveBeenCalled();
  });
  // 【補足】アーティファクト（セッション中に生成される成果物）管理の SessionArtifactRuntime を検証する:
  //   - getArtifacts() は同じセッションでは同じレジストリを返し、初期化は 1 回だけ
  //   - 実行イベントはアーティファクトへの登録（observeEvent）が終わるまで購読者への配信を待たせ、順序を保つ
  //   - 後から購読した late には過去のイベントは届かず snapshot だけ
  // prototype へ spyOn しているので、全インスタンスに効く。最後に mockRestore で戻す。
  it('reuses the original artifact registry and orders execution observations after registration', async () => {
    const initialize = vi
      .spyOn(SessionArtifactRuntime.prototype, 'initialize')
      .mockResolvedValue([]);
    let finish!: () => void;
    const observe = vi
      .spyOn(SessionArtifactRuntime.prototype, 'observeEvent')
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(null);
          }),
      );
    const h = fixture();
    const artifacts = await h.adapter.getArtifacts();
    expect(await h.adapter.getArtifacts()).toBe(artifacts);
    expect(initialize).toHaveBeenCalledOnce();
    const first: SessionExecutionUpdate[] = [];
    h.adapter.observeExecution((update) => first.push(update));
    h.adapter.handleQueryEvent(event);
    h.adapter.handleTurnComplete();
    const late: SessionExecutionUpdate[] = [];
    h.adapter.observeExecution((update) => late.push(update));
    await Promise.resolve();
    expect(first.map((update) => update.type)).toEqual(['snapshot']);
    finish();
    await vi.waitFor(() =>
      expect(first.map((update) => update.type)).toEqual([
        'snapshot',
        'query_event',
        'turn_complete',
      ]),
    );
    expect(late.map((update) => update.type)).toEqual(['snapshot']);
    expect(
      (first[1] as Extract<SessionExecutionUpdate, { type: 'query_event' }>)
        .event,
    ).toBe(event);
    observe.mockRestore();
    initialize.mockRestore();
  });
  // 【補足】セッション ID が変わったら、アーティファクトのレジストリを作り直す（初期化 2 回目）。
  it('rebinds artifact registration after a local session identity change', async () => {
    const initialize = vi
      .spyOn(SessionArtifactRuntime.prototype, 'initialize')
      .mockResolvedValue([]);
    const h = fixture();
    let sessionId = 'before';
    vi.spyOn(h.config, 'getSessionId').mockImplementation(() => sessionId);
    const before = await h.adapter.getArtifacts();
    sessionId = 'after';
    h.adapter.sync();
    const after = await h.adapter.getArtifacts();
    expect(after).not.toBe(before);
    expect(await h.adapter.getArtifacts()).toBe(after);
    expect(initialize).toHaveBeenCalledTimes(2);
  });

  // 【補足】古いセッション用の初期化が、セッション切り替え後に完了した場合は 'Local session changed' で拒否し、
  // 新しいセッションの取得は正常に完了する。`void before.catch(() => {})` は未処理の reject 警告を避けるため。
  it('rejects artifact initialization completed for an old session', async () => {
    let finish!: () => void;
    vi.spyOn(SessionArtifactRuntime.prototype, 'initialize')
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve([]);
          }),
      )
      .mockResolvedValue([]);
    const h = fixture();
    let sessionId = 'before';
    vi.spyOn(h.config, 'getSessionId').mockImplementation(() => sessionId);
    const before = h.adapter.getArtifacts();
    void before.catch(() => {});
    sessionId = 'after';
    h.adapter.sync();
    const after = h.adapter.getArtifacts();
    finish();
    await expect(before).rejects.toThrow('Local session changed');
    await expect(after).resolves.toBeDefined();
  });

  // 【補足】旧セッションでアーティファクト登録待ちだったイベント（event と queued）は、セッション切り替え後に
  // 配信も登録もしない。新セッションのイベント（next）だけが登録・配信される。
  // Promise.race とタイムアウトで、getArtifacts が旧セッションの処理待ちで詰まらないことも確認している。
  it('does not deliver or enqueue old artifact observations after switching sessions', async () => {
    vi.spyOn(SessionArtifactRuntime.prototype, 'initialize').mockResolvedValue(
      [],
    );
    let finish!: () => void;
    const observe = vi
      .spyOn(SessionArtifactRuntime.prototype, 'observeEvent')
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(null);
          }),
      )
      .mockResolvedValue(null);
    const h = fixture();
    let sessionId = 'before';
    vi.spyOn(h.config, 'getSessionId').mockImplementation(() => sessionId);
    await h.adapter.getArtifacts();
    const updates: SessionExecutionUpdate[] = [];
    h.adapter.observeExecution((update) => updates.push(update));
    const queued = { ...event };
    const next = { ...event };
    h.adapter.handleQueryEvent(event);
    h.adapter.handleQueryEvent(queued);
    await vi.waitFor(() => expect(observe).toHaveBeenCalledTimes(1));
    try {
      sessionId = 'after';
      h.adapter.sync();
      const after = await Promise.race([
        h.adapter.getArtifacts(),
        new Promise<undefined>((resolve) => setTimeout(resolve, 200)),
      ]);
      expect(after).toBeDefined();
      updates.length = 0;
      h.adapter.handleQueryEvent(next);
      await vi.waitFor(
        () =>
          expect(updates).toContainEqual({ type: 'query_event', event: next }),
        { timeout: 200 },
      );
      finish();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(observe).toHaveBeenCalledTimes(2);
      expect(observe.mock.calls[1]![0]).toBe(next);
      expect(updates).toHaveLength(1);
      expect(
        (updates[0] as Extract<SessionExecutionUpdate, { type: 'query_event' }>)
          .event,
      ).toBe(next);
    } finally {
      finish();
    }
  });
});
