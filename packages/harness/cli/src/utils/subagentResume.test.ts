/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: subagentResume.ts のユニットテスト。
// セッション再開（resume）時に、サブエージェント（親が Agent ツールで起動した子エージェント）の
// トランスクリプト（会話記録）をディスクから読み、TUI のツール呼び出し表示用データへ復元する処理を検証する。
// 本体の主な呼び出し元は ui/hooks/useSessionResume.ts。
// ディスク読み込み関数（loadAllSubagentTranscripts / reconcileAgentTaskRecords）はモックし、
// 用意したメッセージ配列から期待どおりの表示データが作られるかだけを確認する。
import { describe, expect, it, vi } from 'vitest';
import type {
  LoadedSubagentTranscript,
  Message,
} from '@qwen-code/core';
import * as core from '@qwen-code/core';
import { modelMessageToAssistantPayload } from '@qwen-code/core';
import {
  buildResumedSubagentToolCall,
  loadResumedSubagentHistory,
} from './subagentResume.js';

// 【補足】core の実装はそのまま使い（importOriginal）、ディスク I/O を伴う 2 関数だけ vi.fn() に差し替える。
// Java の Mockito でいう「部分モック（spy）」に近い使い方。
vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    loadAllSubagentTranscripts: vi.fn(),
    reconcileAgentTaskRecords: vi.fn(),
  };
});

describe('loadResumedSubagentHistory', () => {
  // 【補足】1 体のサブエージェントの会話記録から、次が正しく復元されることを確認する:
  //   - parent_tool_use_id（親の会話でこのサブエージェントを起動したツール呼び出し ID）
  //   - Read / Grep の 2 つのツール呼び出しが「最近のアクティビティ」として、人が読める説明文
  //     （例: 'package.json · lines 11-15'。offset=10, limit=5 は 1 始まりの 11〜15 行目に変換される）付きで並ぶこと
  //   - タスク記録の status 'completed' と result が進捗状態に反映されること
  //   - 表示名は invocationName（'repo-check'）が使われること
  // 会話の流れ: user（指示）→ assistant（ツール 2 つ呼び出し）→ user（ツール結果）→ assistant（最終回答）。
  it('loads transcript-backed subagent traces for tool-group resume', async () => {
    const transcriptMessages: Message[] = [
      {
        type: 'user',
        uuid: 'user-1',
        timestamp: new Date().toISOString(),
        parent_tool_use_id: 'toolu-agent-1',
        message: {
          role: 'user',
          content: 'Inspect the repository root',
        },
      },
      {
        type: 'assistant',
        uuid: 'assistant-tools',
        timestamp: new Date().toISOString(),
        message: modelMessageToAssistantPayload({
          messageId: 'resp-tools',

          model: 'test-model',
          stopReason: 'tool_use',

          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cacheCreationInputTokens: 0,
            cacheReadInputTokens: 0,
          },
          blocks: [
            {
              type: 'tool_use',
              id: 'tool-read',
              name: 'Read',
              input: { file_path: 'package.json', offset: 10, limit: 5 },
            },
            {
              type: 'tool_use',
              id: 'tool-grep',
              name: 'Grep',
              input: { pattern: 'render', path: 'src', glob: '*.ts' },
            },
          ],
        }),
      },
      {
        type: 'user',
        uuid: 'user-tools',
        timestamp: new Date().toISOString(),
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tool-grep',
              content: 'src/render.ts',
              is_error: false,
            },
            {
              type: 'tool_result',
              tool_use_id: 'tool-read',
              content: 'file contents',
              is_error: false,
            },
          ],
        },
      },
      {
        type: 'assistant',
        uuid: 'assistant-1',
        timestamp: new Date().toISOString(),
        message: modelMessageToAssistantPayload({
          messageId: 'resp-1',

          model: 'test-model',
          stopReason: 'end_turn',

          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cacheCreationInputTokens: 0,
            cacheReadInputTokens: 0,
          },
          blocks: [
            {
              type: 'text',
              text: 'Repository root inspected.',
            },
          ],
        }),
      },
    ];

    const transcripts: LoadedSubagentTranscript[] = [
      {
        agentId: 'agent-test',
        metadata: {
          agentType: 'research',
          invocationName: 'repo-check',
        },
        messages: transcriptMessages,
        leafUuid: transcriptMessages.at(-1)!.uuid,
      },
    ];

    // 【補足】ディスクから読んだことにするトランスクリプトと、永続化されたタスク記録をモックで返す。
    vi.mocked(core.loadAllSubagentTranscripts).mockResolvedValueOnce(
      transcripts,
    );
    vi.mocked(core.reconcileAgentTaskRecords).mockResolvedValueOnce([
      {
        taskId: 'agent-test',
        sessionId: 'session-1',
        agentId: 'agent-test',
        agentType: 'research',
        description: 'Inspect the repository root',
        status: 'completed',
        result: 'Repository root inspected.',
        createdAt: 1,
        updatedAt: 2,
      },
    ]);

    const items = await loadResumedSubagentHistory('/tmp/project', 'session-1');

    const expectedActivities = [
      {
        id: 'tool-read',
        type: 'tool_call',
        content: 'Read',
        displayName: 'Read',
        description: 'package.json · lines 11-15',
        args: JSON.stringify({
          description: 'package.json · lines 11-15',
        }),
        status: 'completed',
      },
      {
        id: 'tool-grep',
        type: 'tool_call',
        content: 'Grep',
        displayName: 'Grep',
        description: "'render' in *.ts within src",
        args: JSON.stringify({
          description: "'render' in *.ts within src",
        }),
        status: 'completed',
      },
    ];
    expect(items).toEqual([
      {
        agentName: 'repo-check',
        parentToolUseId: 'toolu-agent-1',
        progress: {
          isSubagentProgress: true,
          agentName: 'repo-check',
          agentId: 'agent-test',
          color: undefined,
          toolUseCount: 2,
          recentActivity: expectedActivities,
          state: 'completed',
          result: 'Repository root inspected.',
        },
      },
    ]);
  });
});

// 【補足】復元済みのサブエージェント情報を、通常のツール呼び出し表示と同じ形
// （IndividualToolCallDisplay）に変換する関数のテスト。再開後の画面でも、ライブ実行時と同じ
// 表示経路（toolDisplayProjection）を通ることを、callId・kind（Agent）・status（Success）・
// resultDisplay・subagentHistory の中身で確認している。
describe('buildResumedSubagentToolCall', () => {
  it('projects transcript-backed subagent progress through the shared tool display path', () => {
    const toolCall = buildResumedSubagentToolCall({
      agentName: 'repo-check',
      parentToolUseId: 'toolu-agent-1',
      progress: {
        isSubagentProgress: true,
        agentName: 'repo-check',
        recentActivity: [
          {
            id: 'activity-1',
            type: 'thought',
            content: 'Inspected repository root.',
            status: 'completed',
          },
        ],
        state: 'completed',
        result: 'Repository root inspected.',
      },
    });

    expect(toolCall).toEqual(
      expect.objectContaining({
        callId: 'toolu-agent-1',
        name: 'repo-check',
        description: '',
        status: core.CoreToolCallStatus.Success,
        kind: core.Kind.Agent,
      }),
    );
    expect(toolCall.resultDisplay).toEqual(
      expect.objectContaining({
        isSubagentProgress: true,
        agentName: 'repo-check',
      }),
    );
    expect(toolCall.subagentHistory).toHaveLength(1);
  });
});
