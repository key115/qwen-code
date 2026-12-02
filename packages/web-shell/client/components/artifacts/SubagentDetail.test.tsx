import { describe, expect, it } from 'vitest';
import type { Message } from '../../adapters/types';
import { findSubagentRootTool } from './SubagentDetail';

// 【補足】このファイルの役割: SubagentDetail.tsx が公開する純粋関数 findSubagentRootTool() の単体テスト。
// この関数はチャットのメッセージ一覧から、サブエージェント（agent ツール）を起動したツール呼び出しを
// callId で探す。SubagentDetail はこれで親セッション側の最新状態（status 等）を詳細ビューに反映する。
// DOM を使わないので @vitest-environment jsdom 指定はない。

describe('findSubagentRootTool', () => {
  // 【補足】tool_group メッセージ内の agent ツール呼び出しを callId で見つけ、その中身
  // （title・status など）をそのまま返すことを確認する。中国語の文字列は実際の利用例に近い入力。
  // `as Message[]` は最小限のフィールドだけでテスト用データを Message 型として扱うための型アサーション。
  it('selects the requested agent tool', () => {
    const messages = [
      {
        id: 'tools-1',
        role: 'tool_group',
        tools: [
          {
            callId: 'agent-1',
            toolName: 'agent',
            title: 'agent: 查询阿里云官网信息',
            status: 'in_progress',
            kind: 'agent',
            args: {
              description: '查询阿里云官网信息',
              prompt: '访问官网并整理结果',
              subagent_type: 'general-purpose',
            },
          },
        ],
      },
    ] as Message[];

    expect(findSubagentRootTool(messages, 'agent-1')).toMatchObject({
      callId: 'agent-1',
      title: 'agent: 查询阿里云官网信息',
      status: 'in_progress',
    });
  });

  // 【補足】メッセージが空の場合と、tool_group 以外（assistant）しか無い場合に undefined を返す
  // ことを確認する（呼び出し元はこれを「起点ツールが見つからない」として扱う）。
  it('returns undefined when the requested tool is absent', () => {
    expect(findSubagentRootTool([], 'agent-1')).toBeUndefined();
    expect(
      findSubagentRootTool(
        [{ id: 'assistant-1', role: 'assistant', content: 'done' }],
        'agent-1',
      ),
    ).toBeUndefined();
  });
});
