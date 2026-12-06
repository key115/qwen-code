/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CallableTool } from '@google/genai';
import {
  DiscoveredMCPTool,
  type McpDirectClient,
} from '@qwen-code/qwen-code-core/tools/mcp-tool.js';
import { describe, expect, it, vi } from 'vitest';
import { mapToDisplay } from '../hooks/useReactToolScheduler.js';
import type { TodoItem } from '../components/TodoDisplay.js';
import type { HistoryItem, HistoryItemToolGroup } from '../types.js';
import { getStickyTodos } from './todoSnapshot.js';

// 【補足】このファイルの役割: MCP（Model Context Protocol）サーバーのツールが返した TODO リスト
// （structuredContent の type: 'todo_list'）が、画面上部に固定表示される「sticky TODO」として
// 正しく扱われるかを、実際の DiscoveredMCPTool → mapToDisplay → getStickyTodos の経路で検証する結合寄りのテスト。
// getStickyTodos() は ./todoSnapshot.ts にあり、packages/cli/src/ui/AppContainer.tsx から呼ばれる。
// 主な仕様:
//   1. 履歴（history）の最新 todo_list スナップショットを探す。unchanged: true のものは無視して更に古いものを探す。
//   2. 保留中（pending）の項目に新しい todo_list があれば、まだ確定していないので sticky 表示しない（null）。
//   3. スナップショットの後に履歴が 2 件以上積まれて初めて表示する（直後は本文中に TODO が見えているため）。
//   4. スナップショットの後に新しいユーザー発話があれば、前ターンの古い TODO なので表示しない。

const todos: TodoItem[] = [
  { id: 'task-1', content: 'Run checks', status: 'in_progress' },
];

// 【補足】MCP の応答形式 2 種類。'structured only' は structuredContent のみで content が空、
// 'compatibility JSON text' は古いクライアント互換のため同じ JSON を text content にも入れる形式。
// どちらでも同じ挙動になることを describe.each で両方検証する。
type ContentMode = 'structured only' | 'compatibility JSON text';

// This is a controlled MCP protocol result, not a captured third-party server
// response. The client boundary is stubbed; serialization, display mapping, and
// sticky-snapshot selection use their production implementations.
//
// 日本語
// これは制御された MCP プロトコルの結果であり、実在のサードパーティサーバーの応答を記録したものではない。
// スタブにしているのはクライアントとの境界だけで、シリアライズ、表示用マッピング、sticky スナップショットの選択は
// 本番の実装をそのまま使う。
// 【補足】引数 unchanged=true のとき structuredContent に unchanged: true を付ける（「前回から変更なし」の意味）。
// 戻り値は UI 履歴に入るツールグループ項目（HistoryItemToolGroup）。
async function executeMcpSnapshot(
  mode: ContentMode,
  snapshotTodos: TodoItem[],
  unchanged = false,
): Promise<HistoryItemToolGroup> {
  const structuredContent = {
    type: 'todo_list',
    todos: snapshotTodos,
    ...(unchanged ? { unchanged: true } : {}),
  };
  const serialized = JSON.stringify(structuredContent);
  const client: McpDirectClient = {
    callTool: vi.fn(async () => ({
      content:
        mode === 'structured only'
          ? []
          : [{ type: 'text' as const, text: serialized }],
      structuredContent,
    })),
  };
  // 【補足】旧経路の CallableTool は呼ばれてはいけない（直接クライアント McpDirectClient 経由で呼ばれることを保証）ため、呼ばれたら例外を投げる。
  const callable: CallableTool = {
    tool: async () => ({ functionDeclarations: [] }),
    callTool: async () => {
      throw new Error('Expected the direct MCP client');
    },
  };
  const tool = new DiscoveredMCPTool(
    callable,
    'task-server',
    'tasks',
    'Return a task snapshot',
    { type: 'object', properties: {} },
    true,
    undefined,
    undefined,
    client,
  );
  const invocation = tool.build({});
  const result = await invocation.execute(new AbortController().signal);

  expect(client.callTool).toHaveBeenCalledOnce();
  expect(result.error).toBeUndefined();
  expect(result.returnDisplay).toBe(serialized);
  // Reproduce the scheduler's completed-call handoff of returnDisplay into
  // resultDisplay, then use the real UI mapper rather than constructing an
  // already-serialized history item. This does not run the full scheduler.
  // スケジューラが完了したツール呼び出しの returnDisplay を resultDisplay へ受け渡す処理を再現し、
  // シリアライズ済みの履歴項目を手作りする代わりに本物の UI マッパー（mapToDisplay）を使う。
  // ただしスケジューラ全体は動かさない。
  const display = mapToDisplay({
    status: 'success',
    request: {
      callId: 'mcp-tasks',
      name: tool.name,
      args: {},
      isClientInitiated: false,
      prompt_id: 'prompt-1',
    },
    tool,
    invocation,
    response: {
      callId: 'mcp-tasks',
      responseParts: [],
      resultDisplay: result.returnDisplay,
      error: undefined,
      errorType: undefined,
    },
  });
  expect(display.tools[0].resultDisplay).toBe(serialized);
  return display;
}

// 【補足】TODO スナップショットの後にモデル応答が 2 件続いた履歴を作る。これで sticky 表示の条件（後続 2 件以上）を満たす。
async function visibleHistory(mode: ContentMode): Promise<HistoryItem[]> {
  return [
    { ...(await executeMcpSnapshot(mode, todos)), id: 1 },
    { type: 'gemini', id: 2, text: 'Working on the task' },
    { type: 'gemini', id: 3, text: 'Checking the result' },
  ];
}

describe.each<ContentMode>(['structured only', 'compatibility JSON text'])(
  'MCP task snapshots with %s',
  (mode) => {
    // 【補足】保留中（pending）の結果が「変更なし」なら無視され、既存の sticky 表示が消えない（ちらつかない）ことを確認。
    it('keeps the visible task list for an unchanged pending result', async () => {
      const history = await visibleHistory(mode);
      expect(getStickyTodos(history, [])).toEqual(todos);

      const pending = await executeMcpSnapshot(mode, todos, true);
      expect(getStickyTodos(history, [pending])).toEqual(todos);
    });

    // 【補足】「変更なし」の結果が履歴に確定しても、それは飛ばされて元のスナップショットが表示され続けることを確認。
    it('keeps the visible task list when an unchanged result commits', async () => {
      const history = await visibleHistory(mode);
      const unchanged = await executeMcpSnapshot(mode, todos, true);

      expect(getStickyTodos([...history, { ...unchanged, id: 4 }], [])).toEqual(
        todos,
      );
    });

    // 【補足】新しいユーザー発話の後に「変更なし」結果が来ても、前ターンの古い TODO を復活させないことを確認。
    it('does not revive old tasks after a new user turn', async () => {
      const history = await visibleHistory(mode);
      const unchanged = await executeMcpSnapshot(mode, todos, true);

      expect(
        getStickyTodos(
          [
            ...history,
            { type: 'user', id: 4, text: 'A new question' },
            { ...unchanged, id: 5 },
            { type: 'gemini', id: 6, text: 'Answering the new question' },
            { type: 'gemini', id: 7, text: 'More details' },
          ],
          [],
        ),
      ).toBeNull();
    });

    // 【補足】内容が変わったスナップショットは、pending の間は null（本文側に表示中）、
    // 確定して後続 2 件が積まれると新しい TODO が sticky 表示されることを確認。
    it('still accepts a changed task snapshot', async () => {
      const history = await visibleHistory(mode);
      const nextTodos: TodoItem[] = [
        { id: 'task-2', content: 'Write the summary', status: 'pending' },
      ];
      const changed = await executeMcpSnapshot(mode, nextTodos);

      expect(getStickyTodos(history, [changed])).toBeNull();
      expect(
        getStickyTodos(
          [
            ...history,
            { ...changed, id: 4 },
            { type: 'gemini', id: 5, text: 'Preparing the summary' },
            { type: 'gemini', id: 6, text: 'Summary follows' },
          ],
          [],
        ),
      ).toEqual(nextTodos);
    });
  },
);
