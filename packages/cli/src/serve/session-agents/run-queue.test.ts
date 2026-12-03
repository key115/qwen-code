/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./run-queue.ts（セッションエージェントの run キュー。I/O の無い純粋ロジック）の単体テスト。
// 規則「エージェントごとに実行中 run は最大 1、待機中（queued）run も最大 1。それ以上のトリガーは待機中 run に
// まとめる（coalesce）」が守られるかを確認する。run 配列は関数がその場で変更するので、
// テストでは status を直接書き換えて「実行中」「完了」などの状態を作る。

import { describe, expect, it } from 'vitest';
import type { SessionAgentRun } from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import { enqueueTrigger, nextRunnable, queuePosition } from './run-queue.js';

// 【補足】決定的な run ID（sr_1, sr_2, ...）を順に返す生成関数を作る。クロージャで連番を保持する。
// enqueueTrigger は新規 run を作るときだけこれを呼ぶので、ID の番号から「新規作成されたか」も分かる。
function ids() {
  let next = 0;
  return () => `sr_${++next}`;
}

describe('session agent run queue', () => {
  // 【補足】アイドルなエージェントへの最初のトリガーで queued run が作られ（kind: 'created'）、
  // nextRunnable がそれを次に起動すべき run として返し、待ち順位が 1 であることを確認する。
  it('creates a queued run for an idle agent and starts it', () => {
    const runs: SessionAgentRun[] = [];
    const outcome = enqueueTrigger(runs, {
      agentId: 'ag_a',
      recordId: 'r1',
      chainDepth: 0,
      now: 1,
      newRunId: ids(),
    });
    expect(outcome.kind).toBe('created');
    expect(nextRunnable(runs, 'ag_a')?.id).toBe('sr_1');
    expect(queuePosition(runs, outcome.run)).toBe(1);
  });

  // 【補足】キューの中核規則の検証。手順:
  // 1. 1 件目を作成し status を 'running' にして実行中にする。
  // 2. 2 件目は待機中 run が無いので新規作成（created）。ただし実行中があるため nextRunnable は undefined。
  // 3. 3 件目は既存の待機中 run に合流（coalesced）し、triggerRecordIds が ['r2','r3'] になる。
  //    chainDepth は浅い方（0 = 人間起点）が採用される。run の総数は 2 のまま。
  // 4. 1 件目を完了にすると、待機中だった 2 件目が次に起動可能になる。
  it('allows one executing and one queued run per agent, coalescing the rest', () => {
    const runs: SessionAgentRun[] = [];
    const newRunId = ids();
    const first = enqueueTrigger(runs, {
      agentId: 'ag_a',
      recordId: 'r1',
      chainDepth: 2,
      now: 1,
      newRunId,
    });
    first.run.status = 'running';

    const second = enqueueTrigger(runs, {
      agentId: 'ag_a',
      recordId: 'r2',
      chainDepth: 2,
      now: 2,
      newRunId,
    });
    expect(second.kind).toBe('created');
    expect(nextRunnable(runs, 'ag_a')).toBeUndefined();

    const third = enqueueTrigger(runs, {
      agentId: 'ag_a',
      recordId: 'r3',
      chainDepth: 0,
      now: 3,
      newRunId,
    });
    expect(third.kind).toBe('coalesced');
    expect(third.run.id).toBe(second.run.id);
    expect(third.run.triggerRecordIds).toEqual(['r2', 'r3']);
    // A human trigger among the coalesced ones resets the chain.
    // まとめられたトリガーの中に人間からのトリガーがあれば、連鎖の深さはリセットされる。
    expect(third.run.chainDepth).toBe(0);
    expect(runs).toHaveLength(2);

    first.run.status = 'completed';
    expect(nextRunnable(runs, 'ag_a')?.id).toBe(second.run.id);
  });

  // 【補足】同じレコード ID のトリガーが再送されても run が増えない（冪等）ことを確認する。
  // 再接続やリトライで同じトリガーが二重に届いてもエージェントが 2 回走らないために必要。
  it('treats a repeated record as a duplicate', () => {
    const runs: SessionAgentRun[] = [];
    const newRunId = ids();
    enqueueTrigger(runs, {
      agentId: 'ag_a',
      recordId: 'r1',
      chainDepth: 0,
      now: 1,
      newRunId,
    });
    const again = enqueueTrigger(runs, {
      agentId: 'ag_a',
      recordId: 'r1',
      chainDepth: 0,
      now: 2,
      newRunId,
    });
    expect(again.kind).toBe('duplicate');
    expect(runs).toHaveLength(1);
  });

  // 【補足】キューはエージェント単位であることの確認。ag_a が承認待ち（awaiting_approval＝実行中扱い）でも、
  // 同じレコード r1 で起動された別エージェント ag_b は独立して起動可能（duplicate 扱いにもならない）。
  it('keeps agents independent', () => {
    const runs: SessionAgentRun[] = [];
    const newRunId = ids();
    const a = enqueueTrigger(runs, {
      agentId: 'ag_a',
      recordId: 'r1',
      chainDepth: 0,
      now: 1,
      newRunId,
    });
    a.run.status = 'awaiting_approval';
    enqueueTrigger(runs, {
      agentId: 'ag_b',
      recordId: 'r1',
      chainDepth: 0,
      now: 1,
      newRunId,
    });
    expect(nextRunnable(runs, 'ag_a')).toBeUndefined();
    expect(nextRunnable(runs, 'ag_b')?.agentId).toBe('ag_b');
  });

  // 【補足】squadId（スクワッド＝エージェントのチームのリーダーとして走らせる指定）の引き継ぎ規則:
  // - squadId なしで作った run は squadId を持たない。
  // - squadId 付きトリガーが合流すると、まだ squad の無い待機中 run に設定される（`??=` による初回のみの代入）。
  // - 既に squad を持つ run に別の squadId が合流しても上書きされない。
  // - 別エージェントの新規 run には指定どおりの squadId が付く。
  // `{ ...base, recordId: 'r1' }` はスプレッド構文で共通引数をコピーして一部だけ差し替える書き方。
  it('carries a squad onto a new or coalesced run without overriding one', () => {
    const runs: SessionAgentRun[] = [];
    const newRunId = ids();
    const base = { agentId: 'ag_lead', chainDepth: 0, now: 1, newRunId };
    const plain = enqueueTrigger(runs, { ...base, recordId: 'r1' });
    expect(plain.run.squadId).toBeUndefined();
    enqueueTrigger(runs, { ...base, recordId: 'r2', squadId: 'sq_1' });
    expect(plain.run.squadId).toBe('sq_1');
    enqueueTrigger(runs, { ...base, recordId: 'r3', squadId: 'sq_2' });
    expect(plain.run.squadId).toBe('sq_1');
    expect(plain.run.triggerRecordIds).toEqual(['r1', 'r2', 'r3']);
    const other = enqueueTrigger(runs, {
      ...base,
      agentId: 'ag_other',
      recordId: 'r4',
      squadId: 'sq_3',
    });
    expect(other.run.squadId).toBe('sq_3');
  });
});
