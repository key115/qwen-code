/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: programStatus.ts のテスト。端末に「作業中 / 入力待ち（blocked）/ 完了 / エラー / 待機」などの
// 状態を知らせるエスケープシーケンス（OSC 7501）で送る内容を、セッションの状態から決める純粋関数群を検証する。
// 入力は ui/AppContainer.tsx が集め、実際の送信は ui/hooks/useProgramStatus.ts が行う。
// - getProgramStatusBlocker: ユーザーの操作待ちの原因（認証・質問・権限確認）を判定する。
// - toMainProgramStatus: メイン（ルート）の状態を決める。
// - toSubagentProgramStatuses: バックグラウンドのサブエージェントなどの子レコードを作る。
import { describe, expect, it } from 'vitest';
import {
  ASK_USER_TOOL_NAME,
  CoreToolCallStatus,
  type UnifiedTask,
} from '@qwen-code/core';
import { StreamingState, type HistoryItemWithoutId } from '../types.js';
import {
  getProgramStatusBlocker,
  MAX_SUBAGENT_RECORDS,
  PROGRAM_STATUS_MESSAGES,
  toMainProgramStatus,
  toSubagentProgramStatuses,
  type ProgramStatusBlockerInput,
} from './programStatus.js';

// 【補足】「何も待っていない」状態の入力。各テストでスプレッド構文（...noBlockers）で複製し、1 項目だけ変えて使う。
const noBlockers: ProgramStatusBlockerInput = {
  signInRequired: false,
  authConsentPending: false,
  pendingHistoryItems: [],
  permissionQueueToolNames: [],
  commandConfirmationPending: false,
  otherApprovalPending: false,
};

// 【補足】指定した確認の種類で承認待ち（AwaitingApproval）になっているツールグループを作るヘルパー。
function awaitingTool(confirmationType: string): HistoryItemWithoutId {
  return {
    type: 'tool_group',
    tools: [
      {
        callId: 'c1',
        name: 'tool',
        status: CoreToolCallStatus.AwaitingApproval,
        confirmationDetails: { type: confirmationType },
      },
    ],
  } as unknown as HistoryItemWithoutId;
}

// 【補足】操作待ちの原因を 3 種類に分類する。
// - auth: サインインが必要、または認証の同意待ち。
// - question: エージェントからの質問（ask_user ツール）への回答待ち。
// - permission: ツール実行やコマンドなど、それ以外の承認待ち。
// 複数が同時にある場合は auth が最優先（認証しないと他の操作も進められないため）。
describe('getProgramStatusBlocker', () => {
  it('returns nothing when no prompt is open', () => {
    expect(getProgramStatusBlocker(noBlockers)).toBeUndefined();
  });

  it('maps sign-in and auth consent to auth', () => {
    expect(getProgramStatusBlocker({ ...noBlockers, signInRequired: true })).toEqual({
      kind: 'auth',
      msg: PROGRAM_STATUS_MESSAGES.signIn,
    });
    expect(
      getProgramStatusBlocker({ ...noBlockers, authConsentPending: true }),
    ).toMatchObject({ kind: 'auth' });
  });

  // 【補足】承認待ちの情報は「履歴上のツールグループ」と「権限確認の待ち行列（permissionQueueToolNames）」の
  // どちらから来ても同じように分類される。
  it('maps AskUser to question and other confirmations to permission', () => {
    expect(
      getProgramStatusBlocker({
        ...noBlockers,
        pendingHistoryItems: [awaitingTool(ASK_USER_TOOL_NAME)],
      }),
    ).toEqual({ kind: 'question', msg: PROGRAM_STATUS_MESSAGES.question });
    expect(
      getProgramStatusBlocker({
        ...noBlockers,
        permissionQueueToolNames: [ASK_USER_TOOL_NAME],
      }),
    ).toMatchObject({ kind: 'question' });
    expect(
      getProgramStatusBlocker({
        ...noBlockers,
        pendingHistoryItems: [awaitingTool('exec')],
      }),
    ).toEqual({ kind: 'permission', msg: PROGRAM_STATUS_MESSAGES.toolConfirmation });
    expect(
      getProgramStatusBlocker({ ...noBlockers, permissionQueueToolNames: ['Bash'] }),
    ).toMatchObject({ kind: 'permission' });
    expect(
      getProgramStatusBlocker({ ...noBlockers, commandConfirmationPending: true }),
    ).toMatchObject({ kind: 'permission' });
    expect(
      getProgramStatusBlocker({ ...noBlockers, otherApprovalPending: true }),
    ).toMatchObject({ kind: 'permission' });
  });

  it('puts auth ahead of a pending permission', () => {
    expect(
      getProgramStatusBlocker({
        ...noBlockers,
        signInRequired: true,
        permissionQueueToolNames: ['Bash'],
      }),
    ).toMatchObject({ kind: 'auth' });
  });
});

// 【補足】メインの状態の決め方: 操作待ち（blocked）> 応答中または入力の待ち行列あり（working）>
// 直前のターンの終わり方（完了なら done、キャンセルなら idle、エラーなら error）> 何もなければ idle。
// `as const` で base の各値をリテラル型として固定している。
describe('toMainProgramStatus', () => {
  const base = {
    streamingState: StreamingState.Idle,
    queued: false,
    blocker: undefined,
    lastTurnEnd: null,
  } as const;

  it('starts idle', () => {
    expect(toMainProgramStatus(base)).toEqual({ state: 'idle' });
  });

  it('reports working while responding or with a queued prompt', () => {
    expect(
      toMainProgramStatus({ ...base, streamingState: StreamingState.Responding }),
    ).toEqual({ state: 'working', msg: undefined });
    expect(toMainProgramStatus({ ...base, queued: true })).toMatchObject({
      state: 'working',
    });
  });

  it('lets blocked outrank working', () => {
    expect(
      toMainProgramStatus({
        ...base,
        streamingState: StreamingState.WaitingForConfirmation,
        blocker: { kind: 'permission', msg: 'Tool confirmation required' },
      }),
    ).toEqual({
      state: 'blocked',
      kind: 'permission',
      msg: 'Tool confirmation required',
    });
  });

  // 【補足】完了時の msg にはユーザーが付けたセッション名を使う。エラー時はエラーメッセージの最初の空でない行だけを使い、
  // スタックトレースなどの余計な行は送らない。
  it('maps the last turn end to done, idle or error', () => {
    expect(
      toMainProgramStatus({
        ...base,
        lastTurnEnd: 'completed',
        customSessionTitle: 'Fix login',
      }),
    ).toEqual({ state: 'done', msg: 'Fix login' });
    expect(toMainProgramStatus({ ...base, lastTurnEnd: 'cancelled' })).toEqual({
      state: 'idle',
    });
    expect(
      toMainProgramStatus({
        ...base,
        lastTurnEnd: { error: '\n[API Error: 503 overloaded]\nstack line' },
      }),
    ).toEqual({ state: 'error', msg: '[API Error: 503 overloaded]' });
  });

  // 【補足】セッション名が明示されていなければ msg は付けない（推測した題名などを送らない）。
  it('only uses the explicit session title in msg', () => {
    expect(
      toMainProgramStatus({ ...base, streamingState: StreamingState.Responding }).msg,
    ).toBeUndefined();
  });
});

// 【補足】バックグラウンドタスク（UnifiedTask）のテストデータを作るヘルパー。id と type だけ必須で、残りは既定値。
function task(overrides: Partial<UnifiedTask> & Pick<UnifiedTask, 'id' | 'type'>) {
  return {
    status: 'running',
    description: 'Explore the repo',
    startTime: 0,
    notified: false,
    executionId: 1,
    completionBehavior: 'notify',
    ...overrides,
  } as unknown as UnifiedTask;
}

// 【補足】子レコードにするのは、サブエージェント（local_agent）、同一プロセス内のチームメンバー、ワークフローのうち、
// 稼働中か一時停止中のものだけ。シェルの実行（local_bash）、完了済みのタスク、待機中のチームメンバーは除外する。
// 一時停止中は idle、それ以外は working。ワークフローは title を表示名に使う。
// 結果は id 順に並べる（毎回同じ順にして、前回の送信内容との比較を安定させるため【推測】）。
describe('toSubagentProgramStatuses', () => {
  it('reports active agents and workflows, skipping shells and finished tasks', () => {
    const records = toSubagentProgramStatuses([
      task({ id: 'a-explore-1', type: 'local_agent' }),
      task({ id: 'b-1', type: 'local_bash' }),
      task({ id: 'a-done', type: 'local_agent', status: 'completed' }),
      task({ id: 'w-1', type: 'local_workflow', title: 'Release' } as Partial<UnifiedTask> & Pick<UnifiedTask, 'id' | 'type'>),
      task({ id: 't-idle', type: 'in_process_teammate', isIdle: true } as Partial<UnifiedTask> & Pick<UnifiedTask, 'id' | 'type'>),
      task({ id: 'a-paused', type: 'local_agent', status: 'paused' }),
    ]);
    expect(records).toEqual([
      { id: 'a-explore-1', state: 'working', title: 'Explore the repo' },
      { id: 'a-paused', state: 'idle', title: 'Explore the repo' },
      { id: 'w-1', state: 'working', title: 'Release' },
    ]);
  });

  // 【補足】レコードは最大 MAX_SUBAGENT_RECORDS（32）件。大量のサブエージェントで端末への出力が膨らむのを防ぐ。
  it('caps the number of records', () => {
    const tasks = Array.from({ length: 40 }, (_, i) =>
      task({ id: `a-${String(i).padStart(2, '0')}`, type: 'local_agent' }),
    );
    expect(toSubagentProgramStatuses(tasks)).toHaveLength(MAX_SUBAGENT_RECORDS);
  });
});
