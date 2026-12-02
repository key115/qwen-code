/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: DaemonTodoStopGuard（./daemon-todo-stop-guard.ts）の単体テスト。
// このガードは、デーモン（ACP サーバー）モードでモデルが「Todo リストに未完了項目を残したままターンを
// 終えようとした」ときに、自動で継続ターン（continuation）を最大 TODO_STOP_GUARD_MAX_ATTEMPTS（2）回まで
// 走らせて作業を最後まで進めさせる仕組みの状態機械（state machine）。
// Session.ts のコンストラクタで `new DaemonTodoStopGuard(todoStopGuardEnabled)` として生成され、
// プロンプト開始・Todo 書き込み・停止判定・中断などの各所から呼ばれる。
// 主な判定結果（decide() の戻り値 TodoStopGuardDecision、判別可能ユニオン型）:
//   inactive（何もしない）/ deferred（バックグラウンド作業待ちで保留）/
//   continue（attempt 回目の継続を行う）/ exhausted（上限到達、継続しない）
// 【補足】ガードが働くのは「信頼できる（trusted）」Todo 状態だけ。ユーザーの通常プロンプト開始で信頼はリセットされ、
// 中断（suspend）されたチェーンは次の通常プロンプトまで復活しない。

import { describe, expect, it } from 'vitest';
import {
  DaemonTodoStopGuard,
  TODO_STOP_GUARD_MAX_ATTEMPTS,
} from './daemon-todo-stop-guard.js';

// 【補足】未完了（pending）項目を 1 つ持つ、正しい形式の Todo 結果（TodoWrite ツールの resultDisplay）。
const pendingResult = {
  type: 'todo_list',
  todos: [{ id: '1', content: 'finish', status: 'pending' }],
};

describe('DaemonTodoStopGuard', () => {
  // 【補足】厳密な形式（type: 'todo_list' かつ各項目に id・content・status）の Todo 結果でのみ有効化（arm）される。
  // type 無し・JSON 文字列・id/content 欠落の結果は無視（false）され、decide() は inactive のまま。
  it('arms only from a strict successful Todo result', () => {
    const guard = new DaemonTodoStopGuard(true);

    expect(guard.observeTodoWrite({ todos: pendingResult.todos }, true)).toBe(
      false,
    );
    expect(guard.observeTodoWrite(JSON.stringify(pendingResult), true)).toBe(
      false,
    );
    expect(
      guard.observeTodoWrite(
        { type: 'todo_list', todos: [{ status: 'pending' }] },
        true,
      ),
    ).toBe(false);
    expect(guard.decide(false)).toEqual({ kind: 'inactive' });

    expect(guard.observeTodoWrite(pendingResult, true)).toBe(true);
    expect(guard.decide(false)).toMatchObject({
      kind: 'continue',
      attempt: 1,
      unfinishedCount: 1,
    });
  });

  // 【補足】最新の Todo リストが全完了、または空になったら無効化（disarm）される。
  it('disarms when the latest Todo list is completed or empty', () => {
    const guard = new DaemonTodoStopGuard(true);
    guard.observeTodoWrite(pendingResult, true);

    guard.observeTodoWrite(
      {
        type: 'todo_list',
        todos: [{ id: '1', content: 'finish', status: 'completed' }],
      },
      true,
    );
    expect(guard.decide(false)).toEqual({ kind: 'inactive' });

    guard.observeTodoWrite(pendingResult, true);
    guard.observeTodoWrite({ type: 'todo_list', todos: [] }, true);
    expect(guard.decide(false)).toEqual({ kind: 'inactive' });
  });

  // 【補足】decide() は判定するだけで回数を消費しない（同じ attempt: 1 が続く）。commitContinuation(n) で
  // 明示的に確定したときだけ回数が進み、2 回確定した後は exhausted になる。
  it('commits exactly two attempts only when explicitly told', () => {
    const guard = new DaemonTodoStopGuard(true);
    guard.observeTodoWrite(pendingResult, true);

    expect(guard.decide(false)).toMatchObject({ attempt: 1 });
    expect(guard.decide(false)).toMatchObject({ attempt: 1 });
    guard.commitContinuation(1);
    expect(guard.decide(false)).toMatchObject({ attempt: 2 });
    guard.commitContinuation(2);
    expect(guard.decide(false)).toEqual({
      kind: 'exhausted',
      attempt: 2,
      maxAttempts: TODO_STOP_GUARD_MAX_ATTEMPTS,
      unfinishedCount: 1,
    });
  });

  // 【補足】in_progress（実行中）の項目も未完了として数える。
  it('treats in-progress Todo items as unfinished', () => {
    const guard = new DaemonTodoStopGuard(true);
    guard.observeTodoWrite(
      {
        type: 'todo_list',
        todos: [{ id: '1', content: 'finish', status: 'in_progress' }],
      },
      true,
    );

    expect(guard.decide(false)).toMatchObject({
      kind: 'continue',
      unfinishedCount: 1,
    });
  });

  // 【補足】上限到達の報告（markExhaustionReported）は 1 回だけ true を返し、同時にチェーンを強制中断
  // （hard-suspended）する。その後に未完了の Todo が書かれても再び有効化されない。
  it('reports exhaustion once and keeps the chain hard-suspended', () => {
    const guard = new DaemonTodoStopGuard(true);
    guard.observeTodoWrite(pendingResult, true);
    guard.commitContinuation(1);
    guard.commitContinuation(2);

    expect(guard.markExhaustionReported()).toBe(true);
    expect(guard.markExhaustionReported()).toBe(false);
    guard.observeTodoWrite(pendingResult, true);

    expect(guard.isHardSuspended).toBe(true);
    expect(guard.decide(false)).toEqual({ kind: 'inactive' });
  });

  // 【補足】継続 1 回目の中で Todo が全完了した場合、残りの 1 回を「ツールの後始末（toolClosure）」用の
  // 継続に使える。ただしキュー待ちのプロンプトがある間（awaitQueuedPrompt）は inactive、
  // バックグラウンド入力があれば deferred、確定後（attempt 2）は inactive になる。
  it('uses the remaining attempt to close tools after Todo completion', () => {
    const guard = new DaemonTodoStopGuard(true);
    guard.observeTodoWrite(pendingResult, true);
    expect(guard.commitContinuation(1)).toBe(true);
    expect(guard.hasCommittedContinuation).toBe(true);
    guard.observeTodoWrite({ type: 'todo_list', todos: [] }, true);

    expect(guard.awaitQueuedPrompt()).toBe(true);
    expect(guard.decideToolClosure(1, false)).toEqual({ kind: 'inactive' });
    guard.resumeTrustedPrompt();
    expect(guard.decideToolClosure(1, true)).toEqual({ kind: 'deferred' });
    expect(guard.decideToolClosure(1, false)).toEqual({
      kind: 'continue',
      attempt: 2,
      maxAttempts: TODO_STOP_GUARD_MAX_ATTEMPTS,
      unfinishedCount: 0,
      toolClosure: true,
    });
    expect(guard.commitContinuation(2)).toBe(true);
    expect(guard.decideToolClosure(2, false)).toEqual({ kind: 'inactive' });
  });

  // 【補足】強制中断（suspend）後は、ツール後始末の継続もキュー待ちも継続の確定も行わない。
  it('does not close completed Todo tools after a hard stop', () => {
    const guard = new DaemonTodoStopGuard(true);
    guard.observeTodoWrite(pendingResult, true);
    expect(guard.commitContinuation(1)).toBe(true);
    guard.observeTodoWrite({ type: 'todo_list', todos: [] }, true);

    guard.suspend();

    expect(guard.decideToolClosure(1, false)).toEqual({ kind: 'inactive' });
    expect(guard.awaitQueuedPrompt()).toBe(false);
    expect(guard.commitContinuation(2)).toBe(false);
  });

  // 【補足】信頼済みプロンプトの再開（resumeTrustedPrompt、例: 再試行）では継続回数を引き継ぐが、
  // ユーザーの通常プロンプト（startOrdinaryPrompt）では信頼をリセットして inactive に戻る。
  it('resets trust for an ordinary prompt but preserves it for retry', () => {
    const guard = new DaemonTodoStopGuard(true);
    guard.observeTodoWrite(pendingResult, true);
    guard.commitContinuation(1);

    guard.resumeTrustedPrompt();
    expect(guard.decide(false)).toMatchObject({ attempt: 2 });

    guard.startOrdinaryPrompt();
    expect(guard.decide(false)).toEqual({ kind: 'inactive' });
  });

  // 【補足】API 失敗時は一時停止（pauseForTrustedRetry）し、信頼済みの再試行で再開すると次の回数から続ける。
  it('pauses API failures until a trusted retry resumes the chain', () => {
    const guard = new DaemonTodoStopGuard(true);
    guard.observeTodoWrite(pendingResult, true);
    guard.commitContinuation(1);
    guard.pauseForTrustedRetry();
    expect(guard.decide(false)).toEqual({ kind: 'inactive' });

    guard.resumeTrustedPrompt();
    expect(guard.decide(false)).toMatchObject({ kind: 'continue', attempt: 2 });
  });

  // 【補足】置き換えられた（superseded）古いプロンプトから遅れて届いた Todo 書き込みは、
  // blockUntilOrdinaryPromptStarts() により無視される。次の通常プロンプトが始まっても古い状態は復活しない。
  it('rejects late writes from a superseded prompt', () => {
    const guard = new DaemonTodoStopGuard(true);
    guard.blockUntilOrdinaryPromptStarts();
    guard.observeTodoWrite(pendingResult, true);
    expect(guard.decide(false)).toEqual({ kind: 'inactive' });
    expect(guard.hasTrustedUnfinishedState).toBe(false);

    guard.startOrdinaryPrompt();
    expect(guard.decide(false)).toEqual({ kind: 'inactive' });
  });

  // 【補足】ターン途中のユーザー入力は有効状態を保ったまま継続回数（予算）を 0 に戻す。
  it('lets mid-turn user input retain activation and reset the budget', () => {
    const guard = new DaemonTodoStopGuard(true);
    guard.observeTodoWrite(pendingResult, true);
    guard.commitContinuation(1);
    guard.acceptMidTurnUserInput();

    expect(guard.decide(false)).toMatchObject({ attempt: 1 });
  });

  // 【補足】Todo 完了後にターン途中の入力で再び未完了 Todo が書かれた場合も、回数は 1 からやり直し。
  it('gives a mid-turn reactivation a fresh budget after completion', () => {
    const guard = new DaemonTodoStopGuard(true);
    guard.observeTodoWrite(pendingResult, true);
    guard.commitContinuation(1);
    guard.observeTodoWrite({ type: 'todo_list', todos: [] }, true);

    guard.acceptMidTurnUserInput();
    guard.observeTodoWrite(pendingResult, true);

    expect(guard.decide(false)).toMatchObject({ attempt: 1 });
  });

  // 【補足】強制中断されたチェーンは、ターン途中のユーザー入力でも復活しない。
  it('does not let mid-turn user input revive a hard-suspended chain', () => {
    const guard = new DaemonTodoStopGuard(true);
    guard.observeTodoWrite(pendingResult, true);
    guard.commitContinuation(1);
    guard.suspend();
    guard.acceptMidTurnUserInput();

    expect(guard.decide(false)).toEqual({ kind: 'inactive' });
    expect(guard.isHardSuspended).toBe(true);
  });

  // 【補足】Todo が有効でないときの強制中断も記録され、その後の Todo 書き込みで有効化されない。
  // 次の通常プロンプト開始でリセットされ、改めて有効化できる。
  it('records a hard stop even when no Todo is currently active', () => {
    const guard = new DaemonTodoStopGuard(true);

    guard.suspend();
    guard.observeTodoWrite(pendingResult, true);

    expect(guard.isHardSuspended).toBe(true);
    expect(guard.decide(false)).toEqual({ kind: 'inactive' });

    guard.startOrdinaryPrompt();
    guard.observeTodoWrite(pendingResult, true);
    expect(guard.decide(false)).toMatchObject({ kind: 'continue', attempt: 1 });
  });

  // 【補足】関連するバックグラウンド作業の入力待ちがあれば deferred（後回し）。中断後は inactive で、
  // 無関係な自動ターンもブロックしない。
  it('defers for background work and locks a suspended work chain', () => {
    const guard = new DaemonTodoStopGuard(true);
    guard.observeTodoWrite(pendingResult, true);
    expect(guard.decide(true)).toEqual({ kind: 'deferred' });

    guard.suspend();
    guard.observeTodoWrite(pendingResult, true);
    expect(guard.decide(false)).toEqual({ kind: 'inactive' });
    expect(guard.blocksUnrelatedAutomaticTurns).toBe(false);
  });

  // 【補足】再開可能なチェーンがある間（再試行待ちの一時停止中も含む）は、無関係な自動ターン
  // （例: cron やバックグラウンド通知による自動プロンプト【推測】）をブロックする。
  it('blocks unrelated automatic turns while a chain can still resume', () => {
    const guard = new DaemonTodoStopGuard(true);
    guard.observeTodoWrite(pendingResult, true);
    expect(guard.blocksUnrelatedAutomaticTurns).toBe(true);

    guard.pauseForTrustedRetry();
    expect(guard.blocksUnrelatedAutomaticTurns).toBe(true);
  });

  // 【補足】キュー済みプロンプトを待っているチェーンは、自動ターン中の Todo 書き込みでは復活しない。
  it('does not let automatic Todo writes revive a chain awaiting a prompt', () => {
    const guard = new DaemonTodoStopGuard(true);
    guard.observeTodoWrite(pendingResult, true);
    guard.awaitQueuedPrompt();
    guard.observeTodoWrite(pendingResult, true);

    expect(guard.decide(false)).toEqual({ kind: 'inactive' });
  });

  // 【補足】待っていたキュー済みプロンプトが消えたら（clearTrust）、チェーンを終了しブロックも解除する。
  it('terminates an awaiting chain when the queued prompt disappears', () => {
    const guard = new DaemonTodoStopGuard(true);
    guard.observeTodoWrite(pendingResult, true);
    expect(guard.awaitQueuedPrompt()).toBe(true);

    expect(guard.blocksUnrelatedAutomaticTurns).toBe(true);
    guard.clearTrust();
    expect(guard.blocksUnrelatedAutomaticTurns).toBe(false);
    expect(guard.decide(false)).toEqual({ kind: 'inactive' });
    expect(guard.awaitQueuedPrompt()).toBe(false);
    expect(guard.blocksUnrelatedAutomaticTurns).toBe(false);
  });

  // 【補足】現在のモード（承認モード等）がガードを許さない場合（allowArm=false）の Todo 書き込みは、
  // 結果を「処理済み（true）」として返しつつチェーンを封鎖する。次の通常プロンプトまで有効化されない。
  it('does not arm while the current mode disallows the guard', () => {
    const guard = new DaemonTodoStopGuard(true);
    expect(guard.observeTodoWrite(pendingResult, false)).toBe(true);
    expect(guard.decide(false)).toEqual({ kind: 'inactive' });

    guard.observeTodoWrite(pendingResult, true);
    expect(guard.decide(false)).toEqual({ kind: 'inactive' });

    guard.startOrdinaryPrompt();
    guard.observeTodoWrite(pendingResult, true);
    expect(guard.decide(false)).toMatchObject({ kind: 'continue', attempt: 1 });
  });

  // 【補足】設定で無効（enabled=false）なら何もしない。
  it('stays inert when disabled', () => {
    const guard = new DaemonTodoStopGuard(false);
    expect(guard.observeTodoWrite(pendingResult, true)).toBe(false);
    expect(guard.decide(false)).toEqual({ kind: 'inactive' });
  });
});
