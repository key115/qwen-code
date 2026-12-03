// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, isValidElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';

// 【補足】このファイルの役割: daemon-status-cards.tsx の DAEMON_STATUS_CARD_RENDERERS の結合テスト。
// デーモンから届く MCP 状況・タスク状況のシステムメッセージは、本文に `web-shell:mcp-status:v1:` などの
// 接頭辞付きでシリアライズされたデータを持つ。それを解析してカード UI（McpStatusMessage /
// TasksStatusMessage）に変換すること、そして SystemMessage.tsx が DaemonStatusCardsContext 経由で
// その変換関数を使い、生のシリアライズ文字列ではなくカードを表示することを検証する。
// 1 行目の `@vitest-environment jsdom` は、このファイルを DOM が使える jsdom 環境で実行する指定。

// 【補足】カードコンポーネントが内部で使うデーモン接続用の React フック（useMcp / useActions /
// useConnection）をモックに差し替える。本物はデーモンへの HTTP 通信を行うので、テストでは
// 「データ無し・接続済み」の固定値を返すだけにして、描画だけを検証できるようにする。
// vi.mock は import より前に巻き上げられるので、下の import は差し替え後のモジュールを受け取る。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useMcp: () => ({
    status: null,
    loading: false,
    error: undefined,
    reload: vi.fn(),
    loadTools: vi.fn(),
    loadResources: vi.fn(),
    restartServer: vi.fn(),
    manageServer: vi.fn(),
  }),
  useActions: () => ({
    getTasks: vi.fn().mockResolvedValue({ sessionId: 's1', tasks: [] }),
    getWorkflowTasks: vi.fn().mockResolvedValue({ sessionId: 's1', tasks: [] }),
    cancelTask: vi.fn().mockResolvedValue({}),
  }),
  useConnection: () => ({
    sessionId: 's1',
    status: 'connected',
  }),
}));

import {
  McpStatusMessage,
  serializeMcpStatusMessage,
  type SerializedMcpStatusMessage,
} from './McpStatusMessage';
import {
  TasksStatusMessage,
  serializeTasksStatusMessage,
  type SerializedTasksMessage,
} from './TasksStatusMessage';
import { SystemMessage } from './SystemMessage';
import { DaemonStatusCardsContext } from './daemon-status-cards-context';
import { DAEMON_STATUS_CARD_RENDERERS } from './daemon-status-cards';

// 【補足】描画した React ルートと描画先を記録し、afterEach でまとめてアンマウント・削除する。
// splice(0) は配列を空にしつつ中身を取り出す書き方。
const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

describe('DAEMON_STATUS_CARD_RENDERERS', () => {
  // 【補足】最小限のテスト用データ。`as ...['status']` / `as unknown as` は型アサーション（Java のキャストに近いが
  // 実行時の検査はない）で、必須項目をすべて埋めずにテストデータを作るために使っている。
  const mcpMessage: SerializedMcpStatusMessage = {
    status: {
      servers: [],
    } as SerializedMcpStatusMessage['status'],
    toolsByServer: {},
    showDescriptions: false,
    showSchema: false,
    showTips: false,
  };

  const tasksMessage: SerializedTasksMessage = {
    snapshot: {
      sessionId: 'session-1',
      tasks: [],
    } as unknown as SerializedTasksMessage['snapshot'],
  };

  // 【補足】ただのテキストには null（＝カード化しない）を返し、serializeMcpStatusMessage で作った本文なら
  // McpStatusMessage コンポーネントの React 要素を返すこと。isValidElement は値が React 要素かを判定する。
  it('parses serialized MCP status payloads into McpStatusMessage elements and ignores plain text', () => {
    expect(DAEMON_STATUS_CARD_RENDERERS.renderMcpStatus('plain text')).toBe(
      null,
    );
    const payload = serializeMcpStatusMessage(mcpMessage);
    const element = DAEMON_STATUS_CARD_RENDERERS.renderMcpStatus(payload);
    expect(isValidElement(element)).toBe(true);
    if (isValidElement(element)) {
      expect(element.type).toBe(McpStatusMessage);
    }
  });

  // 【補足】上と同じ検証をタスク状況（TasksStatusMessage）について行う。
  it('parses serialized Tasks status payloads into TasksStatusMessage elements and ignores plain text', () => {
    expect(DAEMON_STATUS_CARD_RENDERERS.renderTasksStatus('plain text')).toBe(
      null,
    );
    const payload = serializeTasksStatusMessage(tasksMessage);
    const element = DAEMON_STATUS_CARD_RENDERERS.renderTasksStatus(payload);
    expect(isValidElement(element)).toBe(true);
    if (isValidElement(element)) {
      expect(element.type).toBe(TasksStatusMessage);
    }
  });

  // 【補足】実際に DOM へ描画し、Provider で変換関数を渡した SystemMessage が、シリアライズ文字列
  // （接頭辞 `web-shell:...-status:v1:`）を画面に出さず、カードの見出し（"Manage MCP servers" /
  // "Background tasks"）を表示することを確認する。Provider を付け忘れると生の文字列が見えてしまう。
  it('renders real MCP and Tasks status cards through SystemMessage when provided via DaemonStatusCardsContext', () => {
    const mcpPayload = serializeMcpStatusMessage(mcpMessage);
    const tasksPayload = serializeTasksStatusMessage(tasksMessage);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() =>
      root.render(
        <I18nProvider language="en">
          <DaemonStatusCardsContext.Provider
            value={DAEMON_STATUS_CARD_RENDERERS}
          >
            <SystemMessage content={mcpPayload} variant="info" />
            <SystemMessage content={tasksPayload} variant="info" />
          </DaemonStatusCardsContext.Provider>
        </I18nProvider>,
      ),
    );

    expect(container.textContent).not.toContain('web-shell:mcp-status:v1:');
    expect(container.textContent).not.toContain('web-shell:tasks-status:v1:');
    expect(container.textContent).toContain('Manage MCP servers');
    expect(container.textContent).toContain('Background tasks');
  });
});
