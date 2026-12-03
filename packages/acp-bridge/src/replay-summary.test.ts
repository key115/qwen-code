/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { summarizeReplay } from './replay-summary.js';
import type { BridgeEvent } from './eventBus.js';

// 【補足】このファイルの役割: packages/acp-bridge/src/replay-summary.ts の summarizeReplay()
// （セッション履歴を summary モードで再生するときの射影＝軽量化処理）の単体テスト。
// 検証する主なルール:
// - サブエージェント（agent/task ツール）の子イベント（parentToolCallId が別ツール）は捨てる
// - agent ツールの rawOutput から toolCalls・taskPrompt を、rawInput から prompt を除く
// - トークン統計は「決着済み（completed/failed/cancelled）」のタスクだけ残す
// - 入力配列は変更しない（イミュータブル）、射影は冪等（2 回適用しても同じ）
// 本番では eventBus.ts（summary モードの発行時）や packages/cli/src/serve/routes/session.ts から使われる。

// 【補足】テスト用の session_update イベント（BridgeEvent）を組み立てるファクトリ。
// id はイベント連番、update は ACP の sessionUpdate ペイロード。
const frame = (id: number, update: Record<string, unknown>): BridgeEvent => ({
  id,
  v: 1,
  type: 'session_update',
  promptId: 'prompt-1',
  data: { sessionId: 'session-1', update },
});

describe('summary replay projection', () => {
  // 【補足】総合ケース。入力は次の 6 イベント:
  // 1. nested / usage / childTool: agent-1 の子（parentToolCallId='agent-1'）→ 要約では捨てる
  // 2. result: agent-1 自身の完了イベント → 残すが、重いフィールド（toolCalls・taskPrompt・prompt）を除く
  // 3. permission: session_update 以外（権限要求）→ 同一参照のまま残す（ユーザーの操作が必要なため）
  // 4. mainUsage: 親を持たないメインエージェントの使用量 → 同一参照のまま残す
  // さらに、元配列が変更されていないこと（structuredClone で取ったディープコピーと比較）と、
  // 射影結果に再度 summarizeReplay を適用しても変わらない冪等性を確認する。
  it('preserves root results, attribution, main usage and interactions without mutating full replay', () => {
    const result = frame(4, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'agent-1',
      status: 'completed',
      _meta: { toolName: 'agent', 'qwen.session.recordId': 'record-1' },
      rawInput: { description: 'Review', prompt: 'long task prompt' },
      rawOutput: {
        type: 'task_execution',
        status: 'completed',
        result: 'final answer',
        tokenCount: 12,
        subagentSessionReady: true,
        taskPrompt: 'long task prompt',
        toolCalls: [{ output: 'nested detail' }],
        executionSummary: {
          totalToolCalls: 1,
          totalDurationMs: 200,
          inputTokens: 10,
          outputTokens: 2,
          thoughtTokens: 1,
          cachedTokens: 5,
          totalTokens: 12,
        },
      },
    });
    const nested = frame(1, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'thinking' },
      _meta: { parentToolCallId: 'agent-1' },
    });
    const usage = frame(2, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'nested answer' },
      _meta: {
        parentToolCallId: 'agent-1',
        usage: { inputTokens: 10, outputTokens: 2 },
      },
    });
    const childTool = frame(3, {
      sessionUpdate: 'tool_call',
      toolCallId: 'child-1',
      _meta: { parentToolCallId: 'agent-1' },
      rawOutput: 'detail',
    });
    const permission: BridgeEvent = {
      id: 5,
      v: 1,
      type: 'permission_request',
      data: { requestId: 'permission-1', toolCallId: 'child-1' },
    };
    const mainUsage = frame(6, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: { usage: { inputTokens: 100, outputTokens: 20 } },
    });
    const original = [nested, usage, childTool, result, permission, mainUsage];
    const before = structuredClone(original);
    const projected = summarizeReplay(original);
    expect(projected.map((e) => e.id)).toEqual([4, 5, 6]);
    expect(projected[0]).toMatchObject({
      id: 4,
      promptId: 'prompt-1',
      data: {
        sessionId: 'session-1',
        update: {
          toolCallId: 'agent-1',
          status: 'completed',
          rawInput: { description: 'Review' },
          _meta: { 'qwen.session.recordId': 'record-1' },
          rawOutput: {
            result: 'final answer',
            subagentSessionReady: true,
            executionSummary: { totalToolCalls: 1, totalDurationMs: 200 },
          },
        },
      },
    });
    expect(JSON.stringify(projected)).not.toContain('nested');
    expect(JSON.stringify(projected)).not.toContain('long task prompt');
    expect(projected[1]).toBe(permission);
    expect(projected[2]).toBe(mainUsage);
    expect(projected[0]).toHaveProperty('data.update.rawOutput.tokenCount', 12);
    expect(projected[0]).toHaveProperty(
      'data.update.rawOutput.executionSummary',
      {
        totalToolCalls: 1,
        totalDurationMs: 200,
        inputTokens: 10,
        outputTokens: 2,
        thoughtTokens: 1,
        cachedTokens: 5,
        totalTokens: 12,
      },
    );
    expect(original).toEqual(before);
    expect(summarizeReplay(projected)).toEqual(projected);
  });

  // 【補足】外側のツール状態は常に 'completed' だが、タスク側（rawOutput.status）の状態で
  // トークン統計の扱いが変わることを検証する。バックグラウンド起動ではツール呼び出しが先に完了し、
  // エージェントはまだ running のことがあるため、タスク側の状態を優先する。
  // running のときは tokenCount を除き、executionSummary からもトークン系フィールドを除く（空オブジェクト）。
  it.each(['running', 'completed', 'failed', 'cancelled'])(
    'retains aggregate usage only for settled tasks: %s',
    (status) => {
      const [event] = summarizeReplay([
        frame(1, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'agent-1',
          status: 'completed',
          rawOutput: {
            type: 'task_execution',
            status,
            tokenCount: 20,
            executionSummary: {
              inputTokens: 100,
              outputTokens: 20,
              cachedTokens: 40,
            },
          },
        }),
      ]);
      if (status === 'running') {
        expect(event).not.toHaveProperty('data.update.rawOutput.tokenCount');
        expect(event).toHaveProperty(
          'data.update.rawOutput.executionSummary',
          {},
        );
      } else {
        expect(event).toHaveProperty('data.update.rawOutput.tokenCount', 20);
        expect(event).toHaveProperty('data.update.rawOutput.executionSummary', {
          inputTokens: 100,
          outputTokens: 20,
          cachedTokens: 40,
        });
      }
    },
  );

  // 【補足】捨ててはいけないケースの確認:
  // - kind を持つ（型付きの）進捗カードで、親が自分自身（self-parented）のもの → ルートカードとして描画されるので残す
  // - agent 以外のツール（read_file）の出力 → toolCalls/taskPrompt という名前のフィールドがあっても削らない
  // 結果が入力と完全に一致する（toEqual）ことで、余計な射影が行われないことを検証する。
  it('retains typed progress cards and non-agent output, including self-parented tools', () => {
    const events = [
      frame(1, {
        sessionUpdate: 'tool_call',
        kind: 'other',
        toolCallId: 'agent-1',
        status: 'in_progress',
        _meta: { parentToolCallId: 'agent-1', subagentProgress: true },
      }),
      frame(2, {
        sessionUpdate: 'tool_call_update',
        status: 'completed',
        _meta: { toolName: 'read_file' },
        rawOutput: { toolCalls: ['file data'], taskPrompt: 'file data' },
      }),
    ];
    expect(summarizeReplay(events)).toEqual(events);
  });
});
