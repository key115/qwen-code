// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDaemonTranscriptStore,
  DaemonHttpError,
  type DaemonTranscriptStore,
} from '@qwen-code/sdk/daemon';
import type { Message } from '../adapters/types';
import { McpAppGeneratedUiOwnerContext } from '../mcpAppHostContext';
import { useMessageDeletion } from './useMessageDeletion';

// 【補足】このファイルの役割: useMessageDeletion.ts（トランスクリプトのメッセージ選択削除フック）の単体テスト。
// 特に「Generated UI（MCP App が生成した UI）の無効化（invalidate）」が、削除が実際に
// 永続化されたときだけ行われることと、ローカルコマンド出力だけの削除では daemon を呼ばないことを検証する。
// daemon との通信（getMessageGroups / deleteMessageGroups）とセッション再読み込みはモックで置き換え、
// トランスクリプトストアだけは本物（createDaemonTranscriptStore）を使ってブロックの増減を確認する。

// 【補足】vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られて import より先に実行されるため、
// そこで参照する共有モックは vi.hoisted() で作っておく必要がある。
// store=トランスクリプトストア、client=daemon の HTTP クライアント、actions=セッション操作（reloadSession）。
const mocks = vi.hoisted(() => ({
  store: undefined as unknown as DaemonTranscriptStore,
  client: {
    getMessageGroups: vi.fn(),
    deleteMessageGroups: vi.fn(),
  },
  actions: { reloadSession: vi.fn() },
}));

// 【補足】daemon 接続系のフックを固定値に置き換える。接続済み・セッション ID 'original-session'・
// メッセージ削除機能（session_message_deletion）が使える状態を想定している。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => ({
    status: 'connected',
    sessionId: 'original-session',
    clientId: 'client-1',
    workspaceCwd: '/workspace',
    capabilities: { features: ['session_message_deletion'] },
  }),
  useActions: () => mocks.actions,
  useTranscriptStore: () => mocks.store,
  useWorkspace: () => ({ client: mocks.client }),
}));
// 【補足】i18n は翻訳キーをそのまま返す形に、操作ブロッカー（削除中の他操作抑止）は何もしない関数に置き換える。
vi.mock('../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('../interactionBlockContext', () => ({
  useInteractionBlocker: () => () => () => undefined,
}));

let root: Root;
let container: HTMLDivElement;
const message: Message = {
  id: 'message-1',
  role: 'user',
  content: 'create a view',
  promptId: 'prompt-1',
};

// 【補足】各テスト前に新しいストアを作り、モックを既定の成功応答にリセットする。
// getMessageGroups は prompt-1 に対応するグループ 1 件を返す（＝ message は削除可能な永続化メッセージ）。
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mocks.store = createDaemonTranscriptStore();
  mocks.client.getMessageGroups.mockReset().mockResolvedValue({
    snapshot: 'snapshot-1',
    groups: [{ id: 'group-1', promptId: 'prompt-1', recordIds: [] }],
  });
  mocks.client.deleteMessageGroups.mockReset().mockResolvedValue({});
  mocks.actions.reloadSession.mockReset().mockResolvedValue(undefined);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

// 【補足】削除結果ごとに Generated UI の無効化とセッション再読み込みが正しく行われるかを検証するグループ。
describe('Generated UI message deletion invalidation', () => {
  // 【補足】it.each で 4 パターンを同じ手順で検証する（%s に outcome が入る）:
  //   1. success: 削除成功 → 無効化 + 再読み込みする
  //   2. persisted-context-failure: 409 だが persisted=true（履歴からは削除済み）→ 無効化 + 再読み込みする
  //   3. not-persisted-context-failure: 409 で persisted=false（削除されていない）→ 何もしない
  //   4. refused: session_busy で拒否 → 何もしない
  // 「削除を試みた」ではなく「実際に削除された」かで判断していることを確かめるのが目的。
  // 無効化しないと、削除済みメッセージに紐づく Generated UI が古いまま残ってしまう。
  it.each([
    'success',
    'persisted-context-failure',
    'not-persisted-context-failure',
    'refused',
  ] as const)(
    'uses the real deletion result before invalidating: %s',
    async (outcome) => {
      if (outcome !== 'success') {
        mocks.client.deleteMessageGroups.mockRejectedValue(
          new DaemonHttpError(
            409,
            {
              code: outcome.endsWith('context-failure')
                ? 'message_deletion_context_unavailable'
                : 'session_busy',
              persisted: outcome === 'persisted-context-failure',
            },
            'deletion failed',
          ),
        );
      }
      const invalidate = vi.fn();
      let controls: ReturnType<typeof useMessageDeletion>;
      function Harness() {
        controls = useMessageDeletion([message], false);
        return null;
      }
      // 【補足】Generated UI の所有者コンテキストを Provider で与える。invalidate だけ vi.fn() で監視する。
      act(() =>
        root.render(
          <McpAppGeneratedUiOwnerContext.Provider
            value={{
              scopeId: 'original-scope',
              workspaceCwd: '/workspace',
              subscribeInvalidation: () => () => undefined,
              captureSessionDeletion: () => () => undefined,
              invalidate,
            }}
          >
            <Harness />
          </McpAppGeneratedUiOwnerContext.Provider>,
        ),
      );
      await act(async () => {
        await controls!.start(message);
      });
      // 【補足】削除モードを開始しただけ（start）では無効化しないことを確認してから submit する。
      expect(invalidate).not.toHaveBeenCalled();
      await act(async () => {
        await controls!.submit();
      });
      expect(mocks.client.deleteMessageGroups).toHaveBeenCalledOnce();
      if (
        outcome === 'refused' ||
        outcome === 'not-persisted-context-failure'
      ) {
        expect(invalidate).not.toHaveBeenCalled();
        expect(mocks.actions.reloadSession).not.toHaveBeenCalled();
      } else {
        expect(invalidate).toHaveBeenCalledWith({
          scopeId: 'original-scope',
          sessionId: 'original-session',
          reason: 'deleted',
        });
        expect(mocks.actions.reloadSession).toHaveBeenCalledOnce();
      }
    },
  );

  // 【補足】ローカルコマンド（例: /stats）の出力はクライアント内にしか存在しないため、削除時に
  // daemon の deleteMessageGroups も再読み込みも Generated UI の無効化も行わず、
  // ストアから該当ブロックを取り除くだけで済むことを確認する。永続化済みメッセージは残る。
  it('deletes only local command output without invalidating Generated UI', async () => {
    mocks.client.getMessageGroups.mockResolvedValue({
      snapshot: '',
      groups: [],
    });
    mocks.store = createDaemonTranscriptStore({
      blocks: [
        {
          id: 'local-output',
          kind: 'user',
          text: '/stats',
          promptId: 'local-command:stats',
          meta: { localCommandId: 'local-1' },
          clientReceivedAt: 0,
          createdAt: 0,
          updatedAt: 0,
        },
        {
          id: 'persisted-output',
          kind: 'user',
          text: 'Keep this message',
          promptId: 'persisted-prompt',
          clientReceivedAt: 0,
          createdAt: 0,
          updatedAt: 0,
        },
      ],
    });
    const localMessage: Message = {
      id: 'local-message',
      role: 'user',
      content: '/stats',
      localCommandId: 'local-1',
      sourceBlockIds: ['local-output'],
    };
    const invalidate = vi.fn();
    let controls: ReturnType<typeof useMessageDeletion>;
    function Harness() {
      controls = useMessageDeletion([localMessage], false);
      return null;
    }
    await act(async () =>
      root.render(
        <McpAppGeneratedUiOwnerContext.Provider
          value={{
            scopeId: 'original-scope',
            workspaceCwd: '/workspace',
            subscribeInvalidation: () => () => undefined,
            captureSessionDeletion: () => () => undefined,
            invalidate,
          }}
        >
          <Harness />
        </McpAppGeneratedUiOwnerContext.Provider>,
      ),
    );
    await act(async () => {
      await controls!.start(localMessage);
    });
    expect(controls!.active).toBe(true);
    expect(controls!.selected.size).toBe(1);
    await act(async () => {
      await controls!.submit();
    });
    expect(mocks.store.getSnapshot().blocks.map((block) => block.id)).toEqual([
      'persisted-output',
    ]);
    expect(controls!.active).toBe(false);
    expect(controls!.error).toBeUndefined();
    expect(mocks.client.deleteMessageGroups).not.toHaveBeenCalled();
    expect(mocks.actions.reloadSession).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });
});
