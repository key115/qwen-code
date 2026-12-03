/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ui/session/useSession.ts の React フック useSession() のテスト。
// useSession は「セッション（SessionHandle: モデルとの対話を進める本体）」を UI に結び付け、
// 履歴・ストリーミング状態・権限承認キュー・モデル/権限モードの楽観的更新などを React の state として公開する。
// バインディング（createSessionUiBinding, ui/session/prepareSessionUi.ts）には kind があり、
// - 'local': 同じ CLI プロセス内のセッション（ui/AppContainer.tsx から作られる）。履歴や承認はセッション側が UI に直接書くので、フックは二重に書かない。
// - 未指定（= 'external'）: 外部セッション。フックが履歴追加・承認キュー登録などを代行する。
// この違いが多くのテストで it.each([undefined, 'local']) として両方検証されている。
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  coreEvents,
  type Config,
  type PastedContent,
  type QueuedCommand,
} from '@qwen-code/core';
import type {
  SessionHandle,
  SessionState,
  SessionSettings,
  SessionUpdate,
} from '../../session/session.js';
import { createSessionMessageChannel } from '../../session/sessionMessageChannel.js';
import { createSessionUiBinding } from './prepareSessionUi.js';
import { useSession } from './useSession.js';
import { createSessionConfig } from './sessionConfig.js';
import { usePermissionModeIndicator } from '../hooks/usePermissionModeIndicator.js';
import { renderHook } from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';
import { StreamingState } from '../types.js';
import { createPermissionQueueStore } from '../permissions/permissionQueueStore.js';
import { PermissionQueueProvider } from '../permissions/PermissionQueueContext.js';

// 【補足】テスト用のフェイク一式を作るヘルパー。
// - channel: セッションのメッセージ通知路（observe/applyEvent）。submitMessage を呼ぶと
//   input_prepared → send_started → send_finished のイベントを流し、送信が完了したように見せる。
// - state: SessionState の固定値。テスト中に Object.assign で書き換えて「セッション側の状態が変わった」ことを表現する。
// - changes: observeUpdates() に登録されたリスナー集合。テストはここに直接 SessionUpdate を流し込み、
//   セッションから更新が届いた状況を再現する。
// - config: core の Config の必要最小限だけを持つスタブ（as unknown as で型を合わせている。Java でいう無理なキャスト）。
function fixture(kind?: 'local') {
  const channel = createSessionMessageChannel({
    pendingAssistantText: '',
    activityStatus: 'idle',
  });
  const state: SessionState = {
    model: 'local-test',
    permissionMode: 'default',
    title: null,
    models: [],
    modeChoices: [],
    approvals: [],
    initialMessages: { pendingAssistantText: '', activityStatus: 'idle' },
    access: { status: 'connected', sessionId: 'local', error: null },
    pendingHistory: null,
    historyAvailable: false,
  };
  const changes = new Set<(change: SessionUpdate) => void>();
  const release = vi.fn(async () => {});
  const start = vi.fn(async () => {});
  const restore = vi.fn(async (_input: unknown) => {});
  const submitMessage = vi.fn<SessionHandle['submitMessage']>(
    async (message) => {
      channel.applyEvent({ type: 'input_prepared', message });
      channel.applyEvent({ type: 'send_started', messageId: message.id });
      channel.applyEvent({ type: 'send_finished', messageId: message.id });
    },
  );
  const session = {
    observe: channel.observe,
    getState: () => state,
    start,
    restore,
    release,
    submitMessage,
    observeUpdates: (listener: (change: SessionUpdate) => void) => {
      changes.add(listener);
      listener({ type: 'snapshot', state, reason: 'observe' });
      return () => {
        changes.delete(listener);
      };
    },
    describeOperationError: (_operation: string, message: string) => message,
  } as unknown as SessionHandle;
  const binding = createSessionUiBinding(session, kind);
  const config = {
    getModel: () => 'config-model',
    getModelRequestIdentity: () => 'account',
    getModelProviderManager: () => ({
      getModel: async () => undefined,
      getModelConfig: () => undefined,
    }),
    getPermissionMode: () => 'default',
    getSessionId: () => 'local',
  } as unknown as Config;
  return {
    state,
    channel,
    changes,
    binding,
    config,
    start,
    restore,
    release,
    submitMessage,
  };
}

// 【補足】「意味的（semantic）セッション UI」= 具体的なプロトコルに依存せず、SessionHandle の抽象 API だけで動く UI 層のテスト群。
describe('semantic session UI', () => {
  // 【補足】確定済み履歴（kind: 'append'）は、UI が書き込み先を持つ external の場合だけ addHistoryItem で書く。
  // local ではセッション自身が書くので 0 回（書くと履歴が二重になる）。
  // 一方、ストリーミング中の未確定履歴（kind: 'pending'）はどちらでも pendingHistoryItems に出ることを確認する。
  it.each([undefined, 'local'] as const)(
    'writes committed history only when the UI owns its destination (%s)',
    async (kind) => {
      const h = fixture(kind);
      const history = vi.fn();
      const rendered = await renderHook(() =>
        useSession({
          enabled: true,
          config: h.config,
          binding: h.binding,
          addHistoryItem: history,
        }),
      );
      try {
        await rendered.waitUntilReady();
        await act(async () => {
          for (const listener of h.changes)
            listener({
              type: 'history',
              kind: 'append',
              record: { type: 'gemini', text: 'already committed' },
            });
        });
        expect(history).toHaveBeenCalledTimes(kind === 'local' ? 0 : 1);
        await act(async () => {
          for (const listener of h.changes)
            listener({
              type: 'history',
              kind: 'pending',
              records: [{ type: 'gemini', text: 'still streaming' }],
            });
        });
        expect(rendered.result.current.pendingHistoryItems).toContainEqual({
          type: 'gemini',
          text: 'still streaming',
        });
      } finally {
        rendered.unmount();
      }
    },
  );

  // 【補足】セッションから渡された実行状態（activity）をそのまま使い、
  // 「UI がビジーだからモデルのターン中だろう」と推測しないことを検証する。
  // isResponding=true でも isModelTurnActive=false ならそのまま false を返すべき。
  // また getIsResponding() は React の再描画を待たずに最新のハンドル状態を読む（ガード処理で使うため）。
  it.each([undefined, 'local'] as const)(
    'uses supplied execution facts without inferring a model turn from busy UI (%s)',
    async (kind) => {
      const h = fixture(kind);
      const thought = { subject: 'Current thought' };
      Object.assign(h.state, {
        activity: {
          status: 'responding',
          isModelTurnActive: false,
          isResponding: true,
          thought,
        },
      });
      const rendered = await renderHook(() =>
        useSession({
          enabled: true,
          config: h.config,
          binding: h.binding,
          addHistoryItem: vi.fn(),
        }),
      );
      try {
        await rendered.waitUntilReady();
        expect(h.start).toHaveBeenCalledTimes(kind === 'local' ? 0 : 1);
        expect(rendered.result.current.streamingState).toBe(
          StreamingState.Responding,
        );
        expect(rendered.result.current.isModelTurnActive).toBe(false);
        expect(rendered.result.current.thought).toBe(thought);
        // A guard reads the handle even before the next observation/render.
        // 次の観測・描画の前でも、条件判定はハンドルを参照する。
        Object.assign(h.state.activity!, { isResponding: false });
        expect(rendered.result.current.getIsResponding()).toBe(false);
        Object.assign(h.state, {
          activity: {
            status: 'waiting_for_confirmation',
            isModelTurnActive: true,
            isResponding: true,
            thought: null,
          },
        });
        await act(async () => {
          for (const listener of h.changes)
            listener({ type: 'snapshot', state: h.state, reason: 'observe' });
        });
        expect(rendered.result.current.streamingState).toBe(
          StreamingState.WaitingForConfirmation,
        );
        expect(rendered.result.current.isModelTurnActive).toBe(true);
        expect(rendered.result.current.thought).toBeNull();
      } finally {
        rendered.unmount();
        await h.binding.dispose();
      }
    },
  );
  // 【補足】local セッションで setModel が false（保存失敗）を返した場合、その false を呼び出し元に返し、
  // 「選択したモデル」を先回りで表示（楽観的更新）しないことを検証する。空文字のモデル名も同じ扱い。
  it.each(['next', ''])(
    'returns native model save failure for %s without publishing an optimistic model',
    async (model) => {
      const h = fixture('local');
      const select = vi.fn<SessionHandle['setModel']>(async () => false);
      h.binding.session.setModel = select;
      const rendered = await renderHook(() =>
        useSession({
          enabled: true,
          binding: h.binding,
          config: h.config,
          addHistoryItem: vi.fn(),
        }),
      );
      try {
        await rendered.waitUntilReady();
        await act(async () => {
          await expect(
            rendered.result.current.sessionHandle!.setModel(
              model,
              undefined,
              undefined,
              { sessionOnly: false },
            ),
          ).resolves.toBe(false);
        });
        expect(select).toHaveBeenCalledExactlyOnceWith(
          model,
          undefined,
          undefined,
          { sessionOnly: false },
        );
        expect(rendered.result.current.currentModel).toBe('local-test');
      } finally {
        rendered.unmount();
        await h.binding.dispose();
      }
    },
  );
  // 【補足】local セッションのスナップショットに承認待ち（approvals）が含まれていても、
  // フックが権限キューに代理（proxied）の承認を登録したり pending 行を作ったりしないこと。
  // local では承認 UI をセッション側が直接出すため、ここで出すと承認ダイアログが二重になる。
  it('does not invent proxied approvals or pending rows for a native snapshot', async () => {
    const h = fixture('local');
    const store = createPermissionQueueStore();
    const present = vi.spyOn(store, 'presentProxied');
    const rendered = await renderHook(
      () =>
        useSession({
          enabled: true,
          binding: h.binding,
          config: h.config,
          addHistoryItem: vi.fn(),
        }),
      {
        wrapper: ({ children }) => (
          <PermissionQueueProvider store={store}>
            {children}
          </PermissionQueueProvider>
        ),
      },
    );
    try {
      await rendered.waitUntilReady();
      const approval = {
        id: 'native-tool',
        callId: 'native-tool',
        name: 'Read',
        description: 'Read file',
        prompt: { reason: 'Read file', skippable: true },
      };
      await act(async () => {
        for (const listener of h.changes)
          listener({
            type: 'snapshot',
            state: { ...h.state, approvals: [approval] },
            reason: 'restore',
          });
      });
      expect(present).not.toHaveBeenCalled();
      expect(rendered.result.current.pendingHistoryItems).toEqual([]);
      expect(store.size).toBe(0);
    } finally {
      rendered.unmount();
      await h.binding.dispose();
    }
  });
  // 【補足】キューに積まれていたコマンド（queuedCommands）の再送時に、貼り付け内容（pastedContents）や
  // キュー情報を同じオブジェクト参照のまま submitMessage に渡すこと、メッセージ ID はキューの uuid を引き継ぐことを検証する。
  // 画像の読み込み準備はセッション側で行うので、フック側で二度準備しない（sourcePath を読まない）ことも意図している。
  it('preserves local paste and queue context without preparing images a second time', async () => {
    const h = fixture('local');
    const pastedContents: Record<number, PastedContent> = {
      1: {
        id: 1,
        type: 'image',
        content: '',
        sourcePath: '/unread/local-image.png',
      },
    };
    const queuedCommands: QueuedCommand[] = [
      {
        prompt: 'read [Image #1]',
        commandMode: 'prompt',
        uuid: 'original-queued-id',
      },
    ];
    const options = {
      pastedContents,
      queuedCommands,
      commandMode: 'prompt' as const,
      suppressWorkflowKeyword: true,
    };
    const rendered = await renderHook(() =>
      useSession({
        enabled: true,
        binding: h.binding,
        config: h.config,
        addHistoryItem: vi.fn(),
      }),
    );
    try {
      await rendered.waitUntilReady();
      await act(async () =>
        rendered.result.current.submitQuery('read [Image #1]', options),
      );
      expect(h.submitMessage).toHaveBeenCalledExactlyOnceWith(
        {
          id: 'original-queued-id',
          text: 'read [Image #1]',
          content: [{ type: 'text', text: 'read [Image #1]' }],
        },
        expect.objectContaining(options),
      );
      expect(h.submitMessage.mock.calls[0][1]?.pastedContents).toBe(
        pastedContents,
      );
      expect(h.submitMessage.mock.calls[0][1]?.queuedCommands).toBe(
        queuedCommands,
      );
    } finally {
      rendered.unmount();
      await h.binding.dispose();
    }
  });

  // 【補足】呼び出し元が指定したメッセージ ID（uuid）・タイムスタンプ・明示的なコンテンツブロックが
  // そのまま submitMessage に渡ることを検証する（フックが勝手に ID を振り直さない）。
  it('preserves local caller message identity, timestamp and explicit content blocks', async () => {
    const h = fixture('local');
    const contentBlocks = [{ type: 'text' as const, text: 'explicit input' }];
    const rendered = await renderHook(() =>
      useSession({
        enabled: true,
        binding: h.binding,
        config: h.config,
        addHistoryItem: vi.fn(),
      }),
    );
    try {
      await rendered.waitUntilReady();
      await act(async () =>
        rendered.result.current.submitQuery('original', {
          userMessage: {
            uuid: 'original-id',
            timestamp: '2026-11-02T12:00:00Z',
          },
          contentBlocks,
        }),
      );
      expect(h.submitMessage).toHaveBeenCalledWith(
        { id: 'original-id', text: 'explicit input', content: contentBlocks },
        expect.objectContaining({ timestamp: '2026-11-02T12:00:00Z' }),
      );
    } finally {
      rendered.unmount();
      await h.binding.dispose();
    }
  });

  // 【補足】local の場合、権限モードの設定はセッション側が持つので、スナップショットで 'yolo' に変わっても
  // フックは表示値を更新するだけで coreEvents.emitPermissionModeChanged を再発火しない（イベント二重発火の防止）。
  it('does not emit a second permission-mode event for locally owned configuration', async () => {
    const h = fixture('local');
    const emit = vi.spyOn(coreEvents, 'emitPermissionModeChanged');
    const rendered = await renderHook(() =>
      useSession({
        enabled: true,
        binding: h.binding,
        config: h.config,
        addHistoryItem: vi.fn(),
      }),
    );
    try {
      await rendered.waitUntilReady();
      await act(async () => {
        for (const listener of h.changes)
          listener({
            type: 'snapshot',
            reason: 'observe',
            state: { ...h.state, permissionMode: 'yolo' },
          });
      });
      expect(rendered.result.current.currentPermissionMode).toBe('yolo');
      expect(emit).not.toHaveBeenCalled();
    } finally {
      rendered.unmount();
      await h.binding.dispose();
      emit.mockRestore();
    }
  });
  // 【補足】external セッションで、フックが自分で権限キューに登録した承認だけを管理することを検証する。手順:
  // 1. 'approval' 更新で登録 → スナップショットに同じ承認があっても重複登録しない。
  // 2. replace: true の更新で入力内容が差し替わる（件数は 1 のまま）。
  // 3. 承認すると respondToApproval が 1 回呼ばれ、キューから消える。
  // 4. スナップショットから消えた／approvals_cleared／アンマウント のいずれでもキューから片付けられる。
  // 5. アンマウントしてもセッション自体は release されない（バインディングの所有者が後で dispose する）。
  it('owns only the proxied approvals that this UI creates', async () => {
    const h = fixture();
    const store = createPermissionQueueStore();
    const respond = vi.fn(async () => {});
    h.binding.session.respondToApproval = respond;
    const approval = {
      id: 'remote-tool',
      callId: 'remote-tool',
      name: 'Read',
      input: { path: 'first' },
      description: 'Read file',
      prompt: { reason: 'Read file', skippable: true },
    };
    const rendered = await renderHook(
      () =>
        useSession({
          enabled: true,
          binding: h.binding,
          config: h.config,
          addHistoryItem: vi.fn(),
        }),
      {
        wrapper: ({ children }) => (
          <PermissionQueueProvider store={store}>
            {children}
          </PermissionQueueProvider>
        ),
      },
    );
    const emit = async (update: SessionUpdate) =>
      act(async () => {
        for (const listener of h.changes) listener(update);
      });
    try {
      await rendered.waitUntilReady();
      await emit({ type: 'approval', approval, replace: false });
      const original = store.getById(approval.id);
      expect(store.getSnapshot()).toEqual([original]);
      await emit({
        type: 'snapshot',
        state: { ...h.state, approvals: [approval] },
        reason: 'observe',
      });
      expect(store.getSnapshot()).toEqual([original]);
      await emit({
        type: 'approval',
        approval: { ...approval, input: { path: 'second' } },
        replace: true,
      });
      expect(store.getSnapshot()).toHaveLength(1);
      expect(store.getById(approval.id)?.input).toEqual({ path: 'second' });
      await act(async () => store.getById(approval.id)!.approve());
      expect(respond).toHaveBeenCalledOnce();
      expect(store.size).toBe(0);

      await emit({ type: 'approval', approval, replace: false });
      await emit({ type: 'snapshot', state: h.state, reason: 'observe' });
      expect(store.size).toBe(0);
      await emit({ type: 'approval', approval, replace: false });
      await emit({ type: 'approvals_cleared' });
      expect(store.size).toBe(0);
      await emit({ type: 'approval', approval, replace: false });
      await act(async () => rendered.unmount());
      expect(store.size).toBe(0);
      expect(respond).toHaveBeenCalledOnce();
      expect(h.release).not.toHaveBeenCalled();
    } finally {
      await act(async () => rendered.unmount());
      await h.binding.dispose();
    }
  });
  // 【補足】キューに既に別経路（presentProxied）で登録済みの承認がある場合、
  // フックはそれを読んで「確認待ち」状態を表示するだけで、差し替えたりアンマウント時に削除したりしない。
  // 自分が作っていないエントリを消すと、元の登録者の承認フローが壊れるため。
  it('reads an existing approval without replacing or removing its local queue entry', async () => {
    const h = fixture();
    const store = createPermissionQueueStore();
    const approve = vi.fn();
    const dismiss = store.presentProxied(
      {
        toolUseId: 'local-tool',
        toolName: 'Read',
        input: { path: 'file' },
        reason: {
          message: 'Read file',
          attribution: { type: 'other', reason: 'test' },
        },
        skippable: true,
      },
      { approve, reject: vi.fn(), abort: vi.fn() },
    );
    const original = store.getById('local-tool');
    const state: SessionState = {
      ...h.state,
      approvals: [
        {
          id: 'local-tool',
          callId: 'local-tool',
          name: 'Read',
          description: 'Read file',
          prompt: { reason: 'Read file', skippable: true },
        },
      ],
    };
    h.binding.session.getState = () => state;
    const rendered = await renderHook(
      () =>
        useSession({
          enabled: true,
          binding: h.binding,
          config: h.config,
          addHistoryItem: vi.fn(),
        }),
      {
        wrapper: ({ children }) => (
          <PermissionQueueProvider store={store}>
            {children}
          </PermissionQueueProvider>
        ),
      },
    );
    try {
      await rendered.waitUntilReady();
      await act(async () => {
        for (const listener of h.changes)
          listener({ type: 'snapshot', state, reason: 'observe' });
      });
      expect(store.getSnapshot()).toEqual([original]);
      expect(rendered.result.current.streamingState).toBe(
        StreamingState.WaitingForConfirmation,
      );
      await act(async () => rendered.unmount());
      expect(store.getSnapshot()).toEqual([original]);
      original!.approve();
      expect(approve).toHaveBeenCalledOnce();
    } finally {
      await act(async () => rendered.unmount());
      dismiss();
      await h.binding.dispose();
    }
  });
  // 【補足】setModel の楽観的更新（optimistic update）とロールバックの検証。
  // 呼び出した直後は UI 上の currentModel が 'selected' になるが、セッション本体の state はまだ元のまま。
  // setModel の Promise が reject されたら UI 表示を元の 'local-test' に戻す。
  it('keeps optimistic settings and rollback in the UI operation handle', async () => {
    const h = fixture();
    // 【補足】`let reject!:` の `!` は「後で必ず代入される」と TypeScript に伝える明確な代入アサーション（definite assignment assertion）。
    let reject!: (error: Error) => void;
    const apply = vi.fn(
      () =>
        new Promise<void>((_resolve, fail) => {
          reject = fail;
        }),
    );
    h.binding.session.setModel = apply;
    const rendered = await renderHook(() =>
      useSession({
        enabled: true,
        binding: h.binding,
        config: h.config,
        addHistoryItem: vi.fn(),
      }),
    );
    await rendered.waitUntilReady();
    let pending!: ReturnType<SessionHandle['setModel']>;
    try {
      await act(async () => {
        pending = rendered.result.current.sessionHandle!.setModel('selected');
      });
      expect(rendered.result.current.currentModel).toBe('selected');
      expect(rendered.result.current.sessionHandle!.getState().model).toBe(
        'local-test',
      );
      await act(async () => {
        reject(new Error('rejected'));
        await expect(pending).rejects.toThrow('rejected');
      });
      expect(rendered.result.current.currentModel).toBe('local-test');
      expect(apply).toHaveBeenCalledOnce();
    } finally {
      rendered.unmount();
      await h.binding.dispose();
    }
  });
  // 【補足】/model コマンド以外（プログラム）からモデルが切り替わっても、coreEvents の modelChanged イベントを
  // 受けて Config の最新値を表示に反映することを検証する。
  it('follows programmatic model changes from the live config', async () => {
    const h = fixture();
    let liveModel = 'local-test';
    (h.config as unknown as { getModel: () => string }).getModel = () =>
      liveModel;
    const rendered = await renderHook(() =>
      useSession({
        enabled: true,
        binding: h.binding,
        config: h.config,
        addHistoryItem: vi.fn(),
      }),
    );
    try {
      await rendered.waitUntilReady();
      expect(rendered.result.current.currentModel).toBe('local-test');

      liveModel = 'switched-model';
      await act(async () => {
        coreEvents.emitModelChanged(h.config.getSessionId(), 'switched-model');
      });
      expect(rendered.result.current.currentModel).toBe('switched-model');
    } finally {
      rendered.unmount();
      await h.binding.dispose();
    }
  });
  // 【補足】権限モード変更の経路全体の検証: createSessionConfig（UI 用 Config ビュー）→ useSession のハンドル → セッション。
  // setPermissionMode('yolo') を呼ぶと即座に UI・インジケーター・ビューが 'yolo' になり、
  // リクエストが成功ならそのまま、失敗なら reportError でエラー表示し 'default' に巻き戻す。
  // どちらの場合もセッションへのリクエストは 1 回だけ（再送や二重送信がない）。
  it.each(['accepted', 'rejected'] as const)(
    'keeps uiConfig permission updates and indicator rollback with one %s request',
    async (outcome) => {
      const h = fixture();
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const setPermissionMode = vi.fn(
        () =>
          new Promise<void>((ok, fail) => {
            resolve = ok;
            reject = fail;
          }),
      );
      h.binding.session.setPermissionMode = setPermissionMode;
      // 【補足】configBinding.current はフックの描画ごとに最新のハンドル・設定で上書きされる（下の renderHook 内）。
      // createSessionConfig はこれを参照するので、常に UI と同じ値を返せる。
      const configBinding = {
        current: {
          session: h.binding.session,
          settings: {
            model: 'local-test',
            permissionMode: 'default',
          } as SessionSettings,
        },
      };
      const reportError = vi.fn();
      const view = createSessionConfig(h.config, configBinding, reportError);
      const rendered = await renderHook(() => {
        const ui = useSession({
          enabled: true,
          binding: h.binding,
          config: h.config,
          addHistoryItem: vi.fn(),
        });
        configBinding.current = {
          session: ui.sessionHandle!,
          settings: {
            model: ui.currentModel,
            permissionMode: ui.currentPermissionMode,
          },
        };
        const indicator = usePermissionModeIndicator({ config: view });
        return { ui, indicator };
      });
      try {
        await rendered.waitUntilReady();
        expect(rendered.result.current.indicator).toBe('default');
        await act(async () => {
          view.setPermissionMode('yolo');
        });
        expect(setPermissionMode).toHaveBeenCalledExactlyOnceWith('yolo');
        expect(rendered.result.current.ui.currentPermissionMode).toBe('yolo');
        expect(rendered.result.current.indicator).toBe('yolo');
        expect(view.getPermissionMode()).toBe('yolo');
        await act(async () => {
          if (outcome === 'rejected') reject(new Error('permission rejected'));
          else resolve();
        });
        if (outcome === 'rejected') {
          await waitFor(() =>
            expect(reportError).toHaveBeenCalledExactlyOnceWith(
              'Failed to set permission mode: permission rejected',
            ),
          );
          expect(rendered.result.current.ui.currentPermissionMode).toBe(
            'default',
          );
          expect(rendered.result.current.indicator).toBe('default');
          expect(view.getPermissionMode()).toBe('default');
        } else {
          expect(reportError).not.toHaveBeenCalled();
          expect(rendered.result.current.indicator).toBe('yolo');
        }
        expect(setPermissionMode).toHaveBeenCalledOnce();
      } finally {
        rendered.unmount();
        await h.binding.dispose();
      }
    },
  );

  // 【補足】UI のハンドル経由で submitMessage を呼んだ時、メッセージオブジェクトとオプション（timestamp, hideFromDisplay）が
  // 加工されず同じ参照のまま元のセッションに転送されることを検証する。
  it('forwards submission metadata through the UI operation handle', async () => {
    const h = fixture();
    let rendered!: Awaited<
      ReturnType<typeof renderHook<ReturnType<typeof useSession>, void>>
    >;
    try {
      await act(async () => {
        rendered = await renderHook(() =>
          useSession({
            enabled: true,
            binding: h.binding,
            config: h.config,
            addHistoryItem: vi.fn(),
          }),
        );
        await rendered.waitUntilReady();
      });
      const message = {
        id: 'existing-uuid',
        text: 'retry',
        content: [{ type: 'text', text: 'retry' }],
      };
      const options = {
        timestamp: '2026-10-29T02:00:00.000Z',
        hideFromDisplay: true,
      };
      await act(async () => {
        await rendered.result.current.sessionHandle!.submitMessage(
          message,
          options,
        );
      });
      expect(h.submitMessage).toHaveBeenCalledExactlyOnceWith(message, options);
      expect(h.submitMessage.mock.calls[0]![0]).toBe(message);
    } finally {
      await act(async () => rendered.unmount());
      await h.binding.dispose();
    }
  });

  // 【補足】enabled: false のときはバインディングが渡されていても一切触らない（start/submit/release を呼ばない）。
  // 複数のセッション UI を切り替えて使う場面で、非アクティブ側が誤ってセッションを動かさないため。
  it('does not touch a supplied binding while inactive', async () => {
    const h = fixture();
    const history = vi.fn();
    const rendered = await renderHook(() =>
      useSession({
        enabled: false,
        binding: h.binding,
        config: h.config,
        addHistoryItem: history,
      }),
    );
    try {
      await rendered.waitUntilReady();
      await rendered.result.current.submitQuery('ignored');
      rendered.result.current.cancelOngoingRequest();
      rendered.result.current.releaseSession();
      expect(h.start).not.toHaveBeenCalled();
      expect(h.submitMessage).not.toHaveBeenCalled();
      expect(history).not.toHaveBeenCalled();
      expect(h.release).not.toHaveBeenCalled();
      expect(rendered.result.current.sessionHandle).toBeUndefined();
    } finally {
      await act(async () => rendered.unmount());
      await h.binding.dispose();
    }
  });
  // 【補足】製品固有の役割やプロトコル固有メソッドを持たない最小限のセッション実装でも UI が動くことを検証する一連の流れ:
  // 起動（start）→ 送信（ユーザー履歴が追加される）→ assistant_message イベントで回答履歴（type: 'gemini'）が追加
  // → アンマウントで購読解除（changes が空）→ release はバインディングの dispose 時に初めて呼ばれる。
  it('renders a session implementation with no product role or protocol methods', async () => {
    const h = fixture();
    const history = vi.fn();
    let rendered!: Awaited<
      ReturnType<typeof renderHook<ReturnType<typeof useSession>, void>>
    >;
    try {
      await act(async () => {
        rendered = await renderHook(() =>
          useSession({
            enabled: true,
            binding: h.binding,
            config: h.config,
            addHistoryItem: history,
          }),
        );
        await rendered.waitUntilReady();
      });
      expect(h.start).toHaveBeenCalledOnce();
      await act(async () => rendered.result.current.submitQuery('hello'));
      expect(h.submitMessage).toHaveBeenCalledOnce();
      expect(history).toHaveBeenCalledWith({ type: 'user', text: 'hello' });
      await act(async () =>
        h.channel.applyEvent({
          type: 'assistant_message',
          content: { text: 'answer', thinkingTexts: [] },
          endsTurn: true,
          source: { delivery: 'live', hasDisplayHistory: false },
        }),
      );
      await waitFor(() =>
        expect(history).toHaveBeenCalledWith({
          type: 'gemini',
          text: 'answer',
        }),
      );
      await act(async () => rendered.unmount());
      expect(h.changes.size).toBe(0);
      expect(h.release).not.toHaveBeenCalled();
      await h.binding.dispose();
      expect(h.release).toHaveBeenCalledOnce();
    } finally {
      if (rendered) await act(async () => rendered.unmount());
      await h.binding.dispose();
    }
  });
  // 【補足】restoreData（セッション復元用の入力）が変わったら同じセッションの restore() に中身を解釈せずそのまま渡すこと。
  // 初回描画では restore しない。入力の形はプロバイダーごとに違うので UI 側は不透明（opaque）な値として扱う。
  it('restores through the same semantic session while leaving its input opaque', async () => {
    const h = fixture();
    const first = { initial: true };
    const next = { differentProviderShape: ['value'] };
    let rendered!: Awaited<
      ReturnType<typeof renderHook<ReturnType<typeof useSession>, unknown>>
    >;
    try {
      await act(async () => {
        rendered = await renderHook<ReturnType<typeof useSession>, unknown>(
          (input: unknown) =>
            useSession({
              enabled: true,
              binding: h.binding,
              config: h.config,
              restoreData: input,
              addHistoryItem: vi.fn(),
            }),
          { initialProps: first },
        );
        await rendered.waitUntilReady();
      });
      expect(h.restore).not.toHaveBeenCalled();
      await act(async () => rendered.rerender(next));
      expect(h.restore).toHaveBeenCalledExactlyOnceWith(next);
      expect(h.start).toHaveBeenCalledTimes(2);
    } finally {
      if (rendered) await act(async () => rendered.unmount());
      await h.binding.dispose();
    }
  });
  // 【補足】無効なエントリは何もせず、表示上も Idle・応答中でない・Config のモデル名、という安全な既定値を返すことを検証する。
  it('keeps a disabled entry inert even if a binding is supplied', async () => {
    const h = fixture();
    let rendered!: Awaited<
      ReturnType<typeof renderHook<ReturnType<typeof useSession>, void>>
    >;
    try {
      await act(async () => {
        rendered = await renderHook(() =>
          useSession({
            enabled: false,
            binding: h.binding,
            config: h.config,
            addHistoryItem: vi.fn(),
          }),
        );
        await rendered.waitUntilReady();
      });
      await rendered.result.current.submitQuery('ignored');
      rendered.result.current.cancelOngoingRequest();
      rendered.result.current.releaseSession();
      expect(h.start).not.toHaveBeenCalled();
      expect(h.submitMessage).not.toHaveBeenCalled();
      expect(h.release).not.toHaveBeenCalled();
      expect(rendered.result.current.getIsResponding()).toBe(false);
      expect(rendered.result.current.streamingState).toBe(StreamingState.Idle);
      expect(rendered.result.current.currentModel).toBe('config-model');
    } finally {
      if (rendered) await act(async () => rendered.unmount());
      await h.binding.dispose();
    }
  });
});
