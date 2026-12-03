/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import type { DialogEntry } from '../../hooks/useBackgroundTaskView.js';
import {
  getPendingBackgroundApprovals,
  getPillLabel,
  hasLargeWorkflow,
  hasPendingApproval,
} from './BackgroundTasksPill.js';
import type {
  BackgroundApproval,
  WorkflowApproval,
} from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割:
// - ./BackgroundTasksPill.tsx の純粋関数群のテスト。pill はフッターに出る
//   「· 2 shells, 1 local agent」のようなバックグラウンドタスクの要約表示。
//   - getPillLabel: 種別ごとの件数を単数/複数形で並べたラベル文字列を作る。
//   - hasPendingApproval / getPendingBackgroundApprovals: バックグラウンドのエージェントや
//     ワークフローが、ユーザー承認待ち（permission bubbling）のツール呼び出しを抱えているか／その一覧。
//   - hasLargeWorkflow: 規模が大きいと警告されたワークフローが実行中か。
// - コンポーネントの描画ではなく関数の入出力だけを検証するので、Ink の描画は使っていない。
// - 以下の *Entry / approval 系関数は、各種別（agent / shell / dream / monitor / workflow）の
//   一覧項目 DialogEntry を最小限のフィールドで作るテスト用ファクトリ。

// 【補足】エージェントが抱える承認待ちツール呼び出し（BackgroundApproval）を 1 件作る。
// respond は承認/拒否の回答を受け取るコールバックだが、ここでは何もしない。
function approval(callId: string): BackgroundApproval {
  return {
    callId,
    name: 'Shell',
    description: `run ${callId}`,
    confirmationDetails: {
      type: 'exec',
    } as BackgroundApproval['confirmationDetails'],
    respond: async () => {},
    at: 0,
  };
}

function agentEntry(overrides: Partial<DialogEntry> = {}): DialogEntry {
  return {
    kind: 'agent',
    agentId: 'a',
    description: 'desc',
    status: 'running',
    startTime: 0,
    abortController: new AbortController(),
    ...overrides,
  } as DialogEntry;
}

function shellEntry(overrides: Partial<DialogEntry> = {}): DialogEntry {
  return {
    kind: 'shell',
    shellId: 'bg_x',
    command: 'sleep 60',
    cwd: '/tmp',
    status: 'running',
    startTime: 0,
    outputPath: '/tmp/x.out',
    abortController: new AbortController(),
    ...overrides,
  } as DialogEntry;
}

function dreamEntry(overrides: Partial<DialogEntry> = {}): DialogEntry {
  return {
    kind: 'dream',
    dreamId: 'd-1',
    status: 'running',
    startTime: 0,
    sessionCount: 5,
    ...overrides,
  } as DialogEntry;
}

function monitorEntry(overrides: Partial<DialogEntry> = {}): DialogEntry {
  return {
    kind: 'monitor',
    monitorId: 'mon-1',
    command: 'tail -f app.log',
    description: 'watch app logs',
    status: 'running',
    startTime: 0,
    abortController: new AbortController(),
    eventCount: 0,
    lastEventTime: 0,
    maxEvents: 1000,
    idleTimeoutMs: 300_000,
    droppedLines: 0,
    ...overrides,
  } as DialogEntry;
}

function workflowEntry(overrides: Partial<DialogEntry> = {}): DialogEntry {
  return {
    kind: 'workflow',
    runId: 'wf-1',
    description: 'demo',
    meta: null,
    status: 'running',
    startTime: 0,
    pendingApprovals: [],
    ...overrides,
  } as DialogEntry;
}

// 【補足】ワークフローが抱える承認待ち（WorkflowApproval）を 1 件作る。こちらは approvalId で識別する。
function workflowApproval(approvalId: string): WorkflowApproval {
  return {
    approvalId,
    subagentId: 'sub-1',
    callId: 'call-1',
    name: 'Shell',
    description: 'run',
    confirmationDetails: {
      type: 'exec',
    } as WorkflowApproval['confirmationDetails'],
    at: 0,
  };
}

// 【補足】pill のラベル文字列の組み立て規則を網羅する:
// 単数/複数形、種別の並び順（shell → agent → monitor → dream）、実行中のみを数える、
// 一時停止のみなら「paused」、全件終了なら「N task(s) done」。
describe('getPillLabel', () => {
  it('uses singular form for one running agent', () => {
    expect(getPillLabel([agentEntry({ agentId: 'a' })])).toBe('1 local agent');
  });

  it('uses plural form for multiple running agents', () => {
    expect(
      getPillLabel([
        agentEntry({ agentId: 'a' }),
        agentEntry({ agentId: 'b' }),
        agentEntry({ agentId: 'c' }),
      ]),
    ).toBe('3 local agents');
  });

  it('uses singular form for one running shell', () => {
    expect(getPillLabel([shellEntry({ shellId: 'bg_a' })])).toBe('1 shell');
  });

  it('uses plural form for multiple running shells', () => {
    expect(
      getPillLabel([
        shellEntry({ shellId: 'bg_a' }),
        shellEntry({ shellId: 'bg_b' }),
      ]),
    ).toBe('2 shells');
  });

  // 【補足】複数種別が混在するときは種別ごとにまとめ、シェルを先に並べる。
  it('groups by kind when both kinds are running, shells first', () => {
    expect(
      getPillLabel([
        agentEntry({ agentId: 'a' }),
        shellEntry({ shellId: 'bg_a' }),
        shellEntry({ shellId: 'bg_b' }),
      ]),
    ).toBe('2 shells, 1 local agent');
  });

  it('uses singular form for one running monitor', () => {
    expect(getPillLabel([monitorEntry({ monitorId: 'mon-a' })])).toBe(
      '1 monitor',
    );
  });

  it('uses plural form for multiple running monitors', () => {
    expect(
      getPillLabel([
        monitorEntry({ monitorId: 'mon-a' }),
        monitorEntry({ monitorId: 'mon-b' }),
      ]),
    ).toBe('2 monitors');
  });

  it('groups all three kinds with shells → agents → monitors order', () => {
    expect(
      getPillLabel([
        agentEntry({ agentId: 'a' }),
        shellEntry({ shellId: 'bg_a' }),
        monitorEntry({ monitorId: 'mon-a' }),
        monitorEntry({ monitorId: 'mon-b' }),
      ]),
    ).toBe('1 shell, 1 local agent, 2 monitors');
  });

  // 【補足】終了済み（completed / cancelled）が混ざっていても、ラベルには実行中の件数だけを出す。
  it('counts only running entries when monitors mix with terminal entries', () => {
    expect(
      getPillLabel([
        monitorEntry({ monitorId: 'mon-a', status: 'running' }),
        monitorEntry({ monitorId: 'mon-b', status: 'completed' }),
        monitorEntry({ monitorId: 'mon-c', status: 'cancelled' }),
      ]),
    ).toBe('1 monitor');
  });

  it('counts only running entries when running and terminal mix', () => {
    expect(
      getPillLabel([
        agentEntry({ agentId: 'a', status: 'running' }),
        agentEntry({ agentId: 'b', status: 'completed' }),
        shellEntry({ shellId: 'bg_a', status: 'cancelled' }),
      ]),
    ).toBe('1 local agent');
  });

  // 【補足】実行中がなく一時停止中だけ残っている場合は「paused」を付けた表記になる。
  it('uses paused form when only paused entries remain', () => {
    expect(getPillLabel([agentEntry({ agentId: 'a', status: 'paused' })])).toBe(
      '1 local agent paused',
    );
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。%s に各値が入る。
  // 一時停止中（中・済）のワークフローはまだアクティブなので、「done」には数えず「1 workflow」と出す。
  it.each(['pausing', 'paused'] as const)(
    'keeps an active %s workflow out of the done tally',
    (status) => {
      expect(getPillLabel([workflowEntry({ status })])).toBe('1 workflow');
    },
  );

  // 【補足】全件が終了状態なら種別を問わず「N task(s) done」の汎用表記にまとめる。
  it('uses generic done form when all entries are terminal', () => {
    expect(
      getPillLabel([agentEntry({ agentId: 'a', status: 'completed' })]),
    ).toBe('1 task done');
    expect(
      getPillLabel([
        agentEntry({ agentId: 'a', status: 'completed' }),
        shellEntry({ shellId: 'bg_a', status: 'failed' }),
      ]),
    ).toBe('2 tasks done');
  });

  it('uses singular form for one running dream', () => {
    expect(getPillLabel([dreamEntry({ dreamId: 'd-1' })])).toBe('1 dream');
  });

  it('uses plural form for multiple running dreams', () => {
    expect(
      getPillLabel([
        dreamEntry({ dreamId: 'd-1' }),
        dreamEntry({ dreamId: 'd-2' }),
      ]),
    ).toBe('2 dreams');
  });

  it('places dream last in the kind ordering (shell, agent, monitor, dream)', () => {
    // Ordering is asserted explicitly because it's a UX choice — dream
    // is system-initiated (not user-triggered) and the user is least
    // likely to need it at a glance, so it sits to the right of the
    // user-launched kinds.
    //
    // 日本語
    // 並び順は UX 上の選択なので明示的に検証している。dream はシステムが自発的に起動するもので
    // （ユーザーの操作で起動したものではない）、ユーザーが一目で確認する必要性が最も低いため、
    // ユーザーが起動した種別の右側に置く。
    // 【補足】dream は、過去のセッションを振り返ってメモリ（記憶）ファイルへ統合するバックグラウンド処理
    // （MemoryManager が起動。useBackgroundTaskView.ts の DreamDialogEntry 参照）。
    expect(
      getPillLabel([
        dreamEntry({ dreamId: 'd-1' }),
        agentEntry({ agentId: 'a' }),
        shellEntry({ shellId: 'bg_a' }),
        monitorEntry({ monitorId: 'mon-a' }),
      ]),
    ).toBe('1 shell, 1 local agent, 1 monitor, 1 dream');
  });

  it('counts only running dreams when terminal dreams mix in', () => {
    // Mirrors the existing monitor + agent terminal-mix tests so dream
    // gets the same coverage profile.
    // 既存の monitor・agent の「終了済み混在」テストと同じ形にし、dream も同等の網羅性を持たせる。
    expect(
      getPillLabel([
        dreamEntry({ dreamId: 'd-a', status: 'running' }),
        dreamEntry({ dreamId: 'd-b', status: 'completed' }),
        dreamEntry({ dreamId: 'd-c', status: 'failed' }),
      ]),
    ).toBe('1 dream');
  });
});

// 【補足】承認待ち（parked approval）の有無の判定。pill の「承認が必要」表示を駆動する。
// 承認を持てるのは agent と workflow だけで、shell / dream は対象外。
describe('hasPendingApproval', () => {
  it('is false when no agent has a parked approval', () => {
    expect(hasPendingApproval([])).toBe(false);
    expect(hasPendingApproval([agentEntry({ agentId: 'a' })])).toBe(false);
    expect(hasPendingApproval([agentEntry({ pendingApprovals: [] })])).toBe(
      false,
    );
  });

  it('is true when an agent has at least one parked approval', () => {
    expect(
      hasPendingApproval([agentEntry({ pendingApprovals: [approval('c1')] })]),
    ).toBe(true);
  });

  it('is true when a workflow has at least one parked approval', () => {
    expect(
      hasPendingApproval([
        workflowEntry({
          pendingApprovals: [workflowApproval('wfap-1')],
        }),
      ]),
    ).toBe(true);
  });

  it('ignores kinds that cannot carry approvals', () => {
    expect(
      hasPendingApproval([
        shellEntry({ shellId: 'bg_a' }),
        dreamEntry({ dreamId: 'd-a' }),
      ]),
    ).toBe(false);
  });
});

// 【補足】承認待ちの一覧（AppContainer.tsx が通知に使う）の生成規則のテスト。
describe('getPendingBackgroundApprovals', () => {
  // 【補足】エージェント・ワークフロー由来の承認を混ぜて、発行時刻 at の古い順に並ぶことを確認。
  // スプレッド構文 `{ ...approval('c1'), at: 30 }` は、元オブジェクトをコピーして一部だけ上書きする。
  it('lists agent and workflow approvals oldest first', () => {
    const late = { ...approval('c1'), at: 30 };
    const early = { ...workflowApproval('wfap-1'), name: 'Edit', at: 10 };
    const middle = { ...approval('c2'), name: 'Grep', at: 20 };
    expect(
      getPendingBackgroundApprovals([
        agentEntry({ agentId: 'a', pendingApprovals: [late] }),
        workflowEntry({ pendingApprovals: [early] }),
        agentEntry({ agentId: 'b', pendingApprovals: [middle] }),
        shellEntry({ shellId: 'bg_a' }),
        dreamEntry({ dreamId: 'd-a' }),
      ]).map(({ toolName, at }) => ({ toolName, at })),
    ).toEqual([
      { toolName: 'Edit', at: 10 },
      { toolName: 'Grep', at: 20 },
      { toolName: 'Shell', at: 30 },
    ]);
  });

  // 【補足】ネストした子エージェント同士で callId が同じでも、キーが衝突しないこと（3 件とも別キー）、
  // かつ承認が追加されても既存 2 件のキーが変わらないこと（安定性）を確認する。
  // キーが変わると、通知側で同じ承認を「新しいもの」と誤認して重複通知してしまうため。
  it('keeps distinct, stable keys when nested agents share a call ID', () => {
    const own = approval('call_qwen_1');
    const firstChild = { ...own, subagentId: 'child-a' };
    const secondChild = { ...own, subagentId: 'child-b' };
    const initial = getPendingBackgroundApprovals([
      agentEntry({ pendingApprovals: [own, firstChild] }),
    ]);
    const updated = getPendingBackgroundApprovals([
      agentEntry({ pendingApprovals: [own, firstChild, secondChild] }),
    ]);

    expect(new Set(updated.map(({ key }) => key)).size).toBe(3);
    expect(updated.slice(0, 2)).toEqual(initial);
  });

  it('is empty when nothing is parked', () => {
    expect(
      getPendingBackgroundApprovals([agentEntry(), workflowEntry()]),
    ).toEqual([]);
  });
});

// 【補足】規模が大きい（エージェント数やトークン見込みが上限超え）と判定された sizeWarning 付き
// ワークフローの検出テスト。sizeWarning はその判定結果（axis = どの軸で超えたか、各上限値など）。
describe('hasLargeWorkflow', () => {
  const sizeWarning = {
    axis: 'agents' as const,
    scheduledAgents: 40,
    totalTokens: 0,
    projectedTokens: 2_800_000,
    agentCap: 15,
    tokenCap: 1_500_000,
    capFromGuideline: true,
    at: 0,
  };

  it('is true for an active workflow flagged as large', () => {
    expect(hasLargeWorkflow([workflowEntry({ sizeWarning })])).toBe(true);
    expect(
      hasLargeWorkflow([workflowEntry({ status: 'paused', sizeWarning })]),
    ).toBe(true);
  });

  // The marker asks the user to consider stopping a run; a settled run has
  // nothing left to stop.
  // このマーカーはユーザーに実行の停止を検討するよう促すもの。終了済みの実行には止めるものが残っていない。
  it('is false once the flagged run settled, and without a flag', () => {
    expect(
      hasLargeWorkflow([workflowEntry({ status: 'completed', sizeWarning })]),
    ).toBe(false);
    expect(hasLargeWorkflow([workflowEntry(), agentEntry()])).toBe(false);
  });
});
