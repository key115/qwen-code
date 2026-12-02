/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: a2a-contract.ts（デーモンが外部に提供する A2A (Agent-to-Agent) プロトコルの
// 語彙と対応関係を固定するモジュール）の単体テスト。ネットワーク通信は伴わない。
// A2A では外部のエージェント（呼び出し元）がこのワークスペースのエージェントに Task を依頼する。
// A2A の Task 1 件 = チャットセッション内のエージェント実行 (run) 1 回、contextId = チャットセッション ID に対応する。
// 本体の利用者: packages/core/src/agents/workspace-agents/a2a-server.ts、external-intake.ts、
// packages/cli/src/serve/routes/a2a.ts（HTTP ルート）。
import { describe, expect, it } from 'vitest';
import type { SessionAgentRunStatus } from '../session-agents/contract.js';
import {
  a2aMentionText,
  externalRequestKey,
  isTerminalA2ATaskState,
  toA2ATaskState,
} from './a2a-contract.js';
import { parseMentions } from './mentions.js';
import type { WorkspaceAgent } from './types.js';

// 【補足】テスト用の名簿。中国語名のエージェント (迁移助手) は、空白で区切られない言語でのメンション解析の確認用。
const roster: WorkspaceAgent[] = [
  { id: 'ag_lead', name: 'lead', createdAt: 1 },
  { id: 'ag_other', name: 'other', createdAt: 1 },
  { id: 'ag_cn', name: '迁移助手', createdAt: 1 },
];

describe('A2A contract', () => {
  // 【補足】検証内容: 外部リクエストの重複排除キー（呼び出し元・対象エージェント・メッセージ ID の組）が、
  // 区切り文字を含む ID でも衝突しないこと。単純に ':' で連結すると 'a:b' + 'c' と 'a' + 'b:c' が
  // 同じ 'a:b:c' になってしまうため、別のリクエストが重複扱いされる危険がある。
  it('scopes opaque message ids without delimiter collisions', () => {
    const first = externalRequestKey({
      callerId: 'a:b',
      targetAgentId: 'c',
      messageId: 'd',
    });
    const second = externalRequestKey({
      callerId: 'a',
      targetAgentId: 'b:c',
      messageId: 'd',
    });

    expect(first).not.toBe(second);
  });

  // 【補足】検証内容: 内部の run 状態 (SessionAgentRunStatus) をすべて A2A の TaskState に対応付けること。
  // 承認待ちは INPUT_REQUIRED（非終端）、offline は FAILED、cancelled は CANCELED（終端）になる。
  it('maps every run status to a task state', () => {
    const cases: Array<[SessionAgentRunStatus, string]> = [
      ['queued', 'TASK_STATE_SUBMITTED'],
      ['running', 'TASK_STATE_WORKING'],
      ['awaiting_approval', 'TASK_STATE_INPUT_REQUIRED'],
      ['completed', 'TASK_STATE_COMPLETED'],
      ['failed', 'TASK_STATE_FAILED'],
      ['offline', 'TASK_STATE_FAILED'],
      ['cancelled', 'TASK_STATE_CANCELED'],
    ];
    for (const [status, state] of cases) {
      expect(toA2ATaskState(status)).toBe(state);
    }
    expect(isTerminalA2ATaskState('TASK_STATE_INPUT_REQUIRED')).toBe(false);
    expect(isTerminalA2ATaskState('TASK_STATE_CANCELED')).toBe(true);
  });

  // 【補足】検証内容: 将来追加された未知の状態は、黙って適当な状態にせず例外で知らせること。
  it('refuses an unmapped run status', () => {
    expect(() => toA2ATaskState('future' as SessionAgentRunStatus)).toThrow(
      'Unmapped run status: future',
    );
  });

  // 【補足】検証内容: 外部からのメッセージを会話に投稿するとき、先頭に許可された (granted) エージェントへの
  // @メンションを付け、本文中の他のエージェントへのメンションは解析上メンションにならないよう無害化すること。
  // 外部の呼び出し元が、許可されていない別エージェントを本文のメンションで起動できないようにするセキュリティ対策。
  it('addresses the granted agent only', () => {
    const text = a2aMentionText(
      'lead',
      'Ask @other and 请@迁移助手看一下, then mail ops@example.com about @scope/pkg.',
      roster,
    );

    expect(text.startsWith('@lead ')).toBe(true);
    expect(parseMentions(text, roster)).toEqual({
      ids: ['ag_lead'],
      unknown: [],
    });
    // Addresses that were never mentions are left alone.
    //
    // 日本語
    // もともとメンションではなかった宛先表記は、そのまま保ちます。
    expect(text).toContain('ops@example.com');
    // A caller naming the granted agent again does not change who answers.
    //
    // 日本語
    // 呼び出し元が許可済みのエージェントの名前をもう一度書いても、応答する相手は変わりません。
    const repeated = a2aMentionText('lead', '@lead hi', roster);
    expect(parseMentions(repeated, roster).ids).toEqual(['ag_lead']);
  });

  // 【補足】検証内容: エージェント名に一致しない @word（デコレーター、CSS の @media、npm スコープ等）は
  // 書き換えずにそのまま投稿すること。
  it('posts every other @word exactly as written', () => {
    const prose =
      'Add @staticmethod, keep @media print, run npm i @scope/pkg, see @param.';
    expect(a2aMentionText('lead', prose, roster)).toBe(`@lead ${prose}`);
  });

  // 【補足】検証内容: 空白を含むなどメンションとして解析できない名前は例外にすること
  // （宛先を付けたつもりで誰にも届かない事態を防ぐ）。
  it('refuses a name that would not parse as a mention', () => {
    expect(() => a2aMentionText('two words', 'hi', roster)).toThrow(
      'Invalid agent name',
    );
  });
});
