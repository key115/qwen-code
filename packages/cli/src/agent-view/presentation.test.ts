/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./presentation.ts の deriveAgentViewPresentation() の単体テスト。
// Agent View のセッション状態ファイル（state）とアクティビティファイル（activity）から、
// 一覧表示用のグループ（working / needs_input / completed）、アイコンの形と色、サブタイトル、
// 可能な操作（返信・停止・休止・再起動など）を導出する純粋関数を検証する。
// 結果は supervisor-process.ts（追加入力・休止の可否判定）や一覧 UI で使われる。
// 入力は末尾の session() / activity() ファクトリで既定値＋差分（overrides）として作る。
import { describe, expect, it } from 'vitest';
import type {
  AgentViewActivityFile,
  AgentViewSessionStateFile,
} from './protocol.js';
import { deriveAgentViewPresentation } from './presentation.js';

describe('deriveAgentViewPresentation', () => {
  // 【補足】作業中（working）のセッションは Working グループに入り、停止はできるが返信（追加入力）はできない。
  it('maps running sessions to the Working group', () => {
    expect(
      deriveAgentViewPresentation({
        state: session({ sessionState: 'working' }),
        now: '2026-07-17T10:00:00.000Z',
      }),
    ).toMatchObject({
      taskState: 'running',
      group: 'working',
      iconShape: 'alive',
      iconTone: 'working',
      actions: {
        canReply: false,
        canStop: true,
      },
    });
  });

  // 【補足】入力待ちの区別を検証する:
  // - blocking（ツール実行の承認待ち等）: inputState='permission'。答えないと進まないので、自由な返信や休止は不可
  // - soft（モデルが応答を待っているだけ、または soft 指定の質問）: inputState='soft_question'。返信・休止とも可
  it('distinguishes blocking needs input from soft questions', () => {
    expect(
      deriveAgentViewPresentation({
        state: session({ sessionState: 'needs_input' }),
        activity: activity({ waitingFor: 'approval', inputKind: 'blocking' }),
      }),
    ).toMatchObject({
      taskState: 'waiting',
      inputState: 'permission',
      group: 'needs_input',
      actions: {
        canReply: false,
        canHibernate: false,
        needsBlockingAnswer: true,
      },
    });

    expect(
      deriveAgentViewPresentation({
        state: session({ sessionState: 'needs_input' }),
        activity: activity({ waitingFor: 'response' }),
      }),
    ).toMatchObject({
      taskState: 'waiting',
      inputState: 'soft_question',
      actions: {
        canReply: true,
        canHibernate: true,
        needsBlockingAnswer: false,
      },
    });

    expect(
      deriveAgentViewPresentation({
        state: session({ sessionState: 'needs_input' }),
        activity: activity({ waitingFor: 'question', inputKind: 'soft' }),
      }),
    ).toMatchObject({
      taskState: 'waiting',
      inputState: 'soft_question',
      group: 'needs_input',
      actions: {
        canReply: true,
        canHibernate: true,
        needsBlockingAnswer: false,
      },
    });
  });

  // 【補足】設定確認待ち（setting_confirmation）は認証・設定入力（auth_or_settings）として分類する。
  it('classifies settings confirmations as auth or settings input', () => {
    expect(
      deriveAgentViewPresentation({
        state: session({ sessionState: 'needs_input' }),
        activity: activity({
          waitingFor: 'setting_confirmation',
          inputKind: 'blocking',
        }),
      }),
    ).toMatchObject({
      inputState: 'auth_or_settings',
      group: 'needs_input',
    });
  });

  // 【補足】完了（ready）・ユーザー停止（stopped）・失敗（failed）はすべて Completed グループ。
  // 完了時のサブタイトルは最後の結果（lastResult）。プロセスが終了済み（exited）の停止・失敗セッションは
  // 再起動可能（restartable）で、アタッチ・返信・再生成（respawn）ができる。
  it('keeps ready, stopped, and failed sessions in the Completed group', () => {
    expect(
      deriveAgentViewPresentation({
        state: session({ sessionState: 'completed' }),
        activity: activity({ lastResult: 'Done' }),
      }),
    ).toMatchObject({
      taskState: 'ready',
      group: 'completed',
      iconTone: 'ready',
      subtitle: 'Done',
      actions: { canReply: true },
    });

    expect(
      deriveAgentViewPresentation({
        state: session({ sessionState: 'stopped', processState: 'exited' }),
      }),
    ).toMatchObject({
      taskState: 'stopped',
      group: 'completed',
      recoverability: 'restartable',
      iconShape: 'exited',
      iconTone: 'stopped',
      subtitle: 'Stopped by user',
      actions: {
        canAttach: true,
        canReply: true,
        canRespawn: true,
      },
    });

    expect(
      deriveAgentViewPresentation({
        state: session({ sessionState: 'failed', processState: 'exited' }),
      }),
    ).toMatchObject({
      taskState: 'failed',
      group: 'completed',
      recoverability: 'restartable',
      iconShape: 'exited',
      iconTone: 'failed',
      subtitle: 'Session failed',
      actions: {
        canAttach: true,
        canReply: true,
        canRespawn: true,
      },
    });
  });
});

// 【補足】テスト用のセッション状態ファイル（既定はアイドル・プロセス生存・未アタッチの managed セッション）。
function session(
  overrides: Partial<AgentViewSessionStateFile> = {},
): AgentViewSessionStateFile {
  return {
    schemaVersion: 1,
    sessionId: 'session-1',
    ownership: 'managed',
    sessionState: 'idle',
    processState: 'alive',
    attachState: 'detached',
    projectCwd: '/workspace/qwen-code',
    originalCwd: '/workspace/qwen-code',
    activeCwd: '/workspace/qwen-code',
    createdAt: '2026-07-17T09:00:00.000Z',
    updatedAt: '2026-07-17T09:00:00.000Z',
    worktree: { mode: 'none' },
    ...overrides,
  };
}

// 【補足】テスト用のアクティビティファイル（何を待っているか waitingFor、最後の結果 lastResult 等を上書きする）。
function activity(
  overrides: Partial<AgentViewActivityFile> = {},
): AgentViewActivityFile {
  return {
    schemaVersion: 1,
    lastActivityAt: '2026-07-17T09:00:00.000Z',
    capabilities: [],
    ...overrides,
  };
}
