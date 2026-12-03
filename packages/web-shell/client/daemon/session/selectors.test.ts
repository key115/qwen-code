/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonToolTranscriptBlock,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import {
  extractDaemonTodosFromToolBlock,
  isDaemonSubAgentToolBlock,
  selectDaemonActiveTodoList,
  selectDaemonLatestTodoList,
  selectDaemonPendingPermissions,
  selectDaemonSubAgentToolBlocks,
  selectDaemonStreamingState,
  selectDaemonTodoLists,
  selectDaemonTranscriptStreamingState,
} from './selectors.js';

// 【補足】このファイルの役割: selectors.ts（トランスクリプトブロック配列＝会話履歴を UI 表示用に
// 変換したものから、派生情報を計算する純粋関数群）のユニットテスト。
// 検証対象:
//   - 権限確認（permission）待ちブロックの抽出
//   - TodoWrite ツール / プラン更新（updated_plan）からの Todo リスト抽出と「現在アクティブなリスト」の判定
//   - サブエージェント（Agent/Task ツールで起動される子エージェント）関連ブロックの判定
//   - UI のストリーミング状態（idle / waiting / responding / thinking）の推定
// これらは DaemonSessionProvider.tsx のフック経由で、権限ダイアログ・Todo パネル・入力欄の
// 「応答中」表示などに使われる。ブロックはファイル末尾のヘルパー block() で最小限の形を作る。
describe('daemon selectors', () => {
  // 【補足】resolved が付いた（ユーザーが既に選択済みの）権限確認は除外し、未回答のものだけ返す。
  it('selects only unresolved permission blocks', () => {
    const pending = block({ kind: 'permission', requestId: 'pending' });
    const resolved = block({
      kind: 'permission',
      requestId: 'resolved',
      resolved: 'selected',
    });

    expect(selectDaemonPendingPermissions([pending, resolved])).toEqual([
      pending,
    ]);
  });

  // 【補足】Todo の 2 つの入力形式を両方扱えることを確認する:
  //   - completed: ACP のプラン形式（rawOutput.entries。項目 ID や依存関係 blockedBy は _meta.qwenTodo に入る。
  //     plan.id / sourceCallId はプランの識別情報）
  //   - active: TodoWrite ツールの呼び出し引数形式（rawInput.todos）
  // さらに一覧（selectDaemonTodoLists）・最新（Latest）・アクティブ（Active: 未完了項目を含む最新リスト）の
  // 各セレクターの結果を確認する。
  it('extracts todo lists from plan and TodoWrite tool blocks', () => {
    const completed = block({
      kind: 'tool',
      id: 'tool-block-1',
      toolCallId: 'tool-1',
      title: 'Updated Plan',
      status: 'completed',
      toolName: 'TodoWrite',
      toolKind: 'updated_plan',
      rawOutput: {
        entries: [
          {
            content: 'first',
            status: 'completed',
            priority: 'high',
            _meta: {
              qwenTodo: { id: 'todo-1', blockedBy: ['prepare'] },
            },
          },
        ],
        plan: { id: 'plan-1', sourceCallId: 'todo-call-1' },
      },
    });
    const active = block({
      kind: 'tool',
      id: 'tool-block-2',
      toolCallId: 'tool-2',
      title: 'TodoWrite',
      status: 'completed',
      toolName: 'TodoWrite',
      rawInput: {
        todos: [
          {
            id: 'todo-2',
            content: 'second',
            status: 'in_progress',
            priority: 'medium',
          },
        ],
      },
    });

    expect(extractDaemonTodosFromToolBlock(asToolBlock(active))).toEqual([
      {
        id: 'todo-2',
        content: 'second',
        status: 'in_progress',
        priority: 'medium',
      },
    ]);
    expect(selectDaemonTodoLists([completed, active])).toHaveLength(2);
    expect(selectDaemonTodoLists([completed])[0]).toMatchObject({
      planId: 'plan-1',
      sourceCallId: 'todo-call-1',
      items: [{ id: 'todo-1', blockedBy: ['prepare'] }],
    });
    expect(selectDaemonLatestTodoList([completed, active])).toMatchObject({
      toolCallId: 'tool-2',
      items: [{ content: 'second' }],
    });
    expect(selectDaemonActiveTodoList([completed, active])).toMatchObject({
      toolCallId: 'tool-2',
    });
  });

  // 【補足】最新のプラン更新が「項目 0 件」でも、プラン ID があれば空のリストとして残す。
  // これを捨てると 1 つ前の未完了リストが最新扱いになり、消したはずの Todo が UI に残り続けてしまう。
  it('keeps an empty latest plan so it clears the active list', () => {
    const active = block({
      kind: 'tool',
      id: 'active',
      toolCallId: 'active-call',
      title: 'TodoWrite',
      status: 'completed',
      toolName: 'TodoWrite',
      rawInput: {
        todos: [{ id: 'one', content: 'one', status: 'in_progress' }],
      },
    });
    const cleared = block({
      kind: 'tool',
      id: 'cleared',
      toolCallId: 'clear-call',
      title: 'Updated Plan',
      status: 'completed',
      toolName: 'TodoWrite',
      rawOutput: {
        entries: [],
        plan: { id: 'plan-1', sourceCallId: 'clear-call' },
      },
    });

    expect(selectDaemonLatestTodoList([active, cleared])).toMatchObject({
      planId: 'plan-1',
      items: [],
    });
    expect(selectDaemonActiveTodoList([active, cleared])).toBeUndefined();
  });

  // 【補足】MCP ツール（mcp__example__list）がたまたま entries/plan という形の空出力を返しても、
  // Todo ツールとは誤認しない（toolKind が 'other' で項目 0 件・プラン ID 無しなら対象外）。
  it('ignores an empty output from a non-todo tool', () => {
    const other = block({
      kind: 'tool',
      id: 'other',
      toolCallId: 'other-call',
      title: 'List records',
      status: 'completed',
      toolName: 'mcp__example__list',
      toolKind: 'other',
      rawOutput: { entries: [], plan: {} },
    });

    expect(extractDaemonTodosFromToolBlock(asToolBlock(other))).toBeUndefined();
    expect(selectDaemonTodoLists([other])).toEqual([]);
  });

  // 【補足】同じ todo-1 が後のリストで completed になったら、アクティブなリストは無し。
  // 古いリストの in_progress を「生き返らせて」表示しないこと。
  it('does not resurrect stale active todos after the latest list completes', () => {
    const active = block({
      kind: 'tool',
      id: 'tool-block-1',
      toolCallId: 'tool-1',
      title: 'TodoWrite',
      status: 'completed',
      toolName: 'TodoWrite',
      rawInput: {
        todos: [
          {
            id: 'todo-1',
            content: 'active',
            status: 'in_progress',
          },
        ],
      },
    });
    const completed = block({
      kind: 'tool',
      id: 'tool-block-2',
      toolCallId: 'tool-2',
      title: 'TodoWrite',
      status: 'completed',
      toolName: 'TodoWrite',
      rawInput: {
        todos: [
          {
            id: 'todo-1',
            content: 'active',
            status: 'completed',
          },
        ],
      },
    });

    expect(selectDaemonActiveTodoList([active, completed])).toBeUndefined();
  });

  // 【補足】項目 ID が異なっても同様。最新リストだけが判定対象で、それが全完了ならアクティブなリストは無し。
  it('ignores earlier active todo lists when the latest list is complete', () => {
    const earlierActive = block({
      kind: 'tool',
      id: 'tool-block-1',
      toolCallId: 'tool-1',
      title: 'TodoWrite',
      status: 'completed',
      toolName: 'TodoWrite',
      rawInput: {
        todos: [
          {
            id: 'todo-1',
            content: 'older active work',
            status: 'in_progress',
          },
        ],
      },
    });
    const latestCompleted = block({
      kind: 'tool',
      id: 'tool-block-2',
      toolCallId: 'tool-2',
      title: 'TodoWrite',
      status: 'completed',
      toolName: 'TodoWrite',
      rawInput: {
        todos: [
          {
            id: 'todo-2',
            content: 'newer finished work',
            status: 'completed',
          },
        ],
      },
    });

    expect(
      selectDaemonActiveTodoList([earlierActive, latestCompleted]),
    ).toBeUndefined();
  });

  // 【補足】サブエージェント判定の手がかり 3 種:
  //   - parent: ツール名が 'agent'（サブエージェントを起動する親ツール）
  //   - child: parentToolCallId を持つ（サブエージェント内部で実行されたツール）
  //   - rawTask: ツール名は 'other' だが rawOutput.type が 'task_execution'（旧形式の daemon 向け）
  it('identifies sub-agent tool blocks from daemon metadata and raw output', () => {
    const parent = block({
      kind: 'tool',
      toolCallId: 'agent-1',
      title: 'Agent',
      status: 'in_progress',
      toolName: 'agent',
    });
    const child = block({
      kind: 'tool',
      toolCallId: 'child-1',
      title: 'Read',
      status: 'completed',
      toolName: 'read_file',
      parentToolCallId: 'agent-1',
    });
    const rawTask = block({
      kind: 'tool',
      toolCallId: 'task-1',
      title: 'Task',
      status: 'completed',
      toolName: 'other',
      rawOutput: { type: 'task_execution' },
    });

    expect(isDaemonSubAgentToolBlock(asToolBlock(parent))).toBe(true);
    expect(isDaemonSubAgentToolBlock(asToolBlock(child))).toBe(true);
    expect(selectDaemonSubAgentToolBlocks([parent, child, rawTask])).toEqual([
      parent,
      child,
      rawTask,
    ]);
  });

  // 【補足】トランスクリプトだけからの推定: 思考ブロックのストリーミング中 → thinking、
  // アシスタント応答のストリーミング中・ツール実行中 → responding、ツールが失敗/完了 → idle。
  it('derives transcript streaming state from active text and tool blocks', () => {
    expect(
      selectDaemonTranscriptStreamingState([
        block({ kind: 'thought', text: 'thinking', streaming: true }),
      ]),
    ).toBe('thinking');
    expect(
      selectDaemonTranscriptStreamingState([
        block({ kind: 'assistant', text: 'answer', streaming: true }),
      ]),
    ).toBe('responding');
    expect(
      selectDaemonTranscriptStreamingState([
        block({ kind: 'tool', status: 'in_progress' }),
      ]),
    ).toBe('responding');
    expect(
      selectDaemonTranscriptStreamingState([
        block({ kind: 'tool', status: 'failed' }),
      ]),
    ).toBe('idle');
    expect(
      selectDaemonTranscriptStreamingState([
        block({ kind: 'tool', status: 'completed' }),
      ]),
    ).toBe('idle');
  });

  // 【補足】第 2 引数の promptStatus（daemon 側のプロンプト実行状態）との組み合わせ:
  //   - トランスクリプトが idle なら promptStatus を使う（waiting → waiting、streaming → responding）
  //   - promptStatus 省略時はトランスクリプトの推定のみ
  //   - promptStatus が 'idle' なら、replay で古い「実行中」ツールが残っていても idle を優先する
  //     （再開後に永遠に「応答中」表示になるのを防ぐ）
  //   - トランスクリプトが thinking なら waiting より優先する
  it('falls back to prompt status when transcript is idle', () => {
    expect(selectDaemonStreamingState([], 'waiting')).toBe('waiting');
    expect(selectDaemonStreamingState([], 'streaming')).toBe('responding');
    expect(
      selectDaemonStreamingState([block({ kind: 'tool', status: 'running' })]),
    ).toBe('responding');
    expect(
      selectDaemonStreamingState(
        [block({ kind: 'tool', status: 'running' })],
        'idle',
      ),
    ).toBe('idle');
    expect(
      selectDaemonStreamingState(
        [block({ kind: 'thought', text: 'thinking', streaming: true })],
        'waiting',
      ),
    ).toBe('thinking');
  });
});

// 【補足】テスト用ブロックのファクトリ。kind だけ必須（Pick）で、他は任意（Partial）。
// 共通フィールドに既定値を入れ、input で上書きする。種類ごとの必須項目を省くため as で型を合わせている。
function block(
  input: Partial<DaemonTranscriptBlock> & Pick<DaemonTranscriptBlock, 'kind'>,
): DaemonTranscriptBlock {
  return {
    id: 'block',
    text: '',
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    ...input,
  } as DaemonTranscriptBlock;
}

// 【補足】ツールブロック専用の関数に渡すための型キャスト（実行時には何もしない）。
function asToolBlock(block: DaemonTranscriptBlock): DaemonToolTranscriptBlock {
  return block as DaemonToolTranscriptBlock;
}
