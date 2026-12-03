/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { Config, WorkflowTask } from '@qwen-code/qwen-code-core';
import {
  BackgroundTaskViewActionsContext,
  BackgroundTaskViewProvider,
  BackgroundTaskViewStateContext,
  useBackgroundTaskViewActions,
  useBackgroundTaskViewState,
} from './BackgroundTaskViewContext.js';

// 【補足】このファイルの役割: BackgroundTaskViewContext.tsx（「バックグラウンドタスク」ダイアログの状態管理）の
// 単体テスト。主にワークフローの承認待ち（pendingApprovals）を検出してダイアログを自動で開く
// 「承認の浮上（approval surfacing）」の挙動と、一覧が並び替わっても選択中のタスクを見失わないことを検証する。
// ワークフローの承認は詳細ビューからしか答えられないため、気づかれないと実行が永久に止まる。
// その一方で、閉じたダイアログが何度も開き直す・誤った Enter で承認してしまう、といった逆方向の不具合も防ぐ必要がある。
// （#16432 などは元 PR のレビュー指摘番号）

// 【補足】テスト用のワークフロー（WorkflowTask）を作るファクトリー。引数の ID ごとに承認待ちエントリを付ける。
// startTime=100 なので、一覧（startTime の新しい順）では startTime=200 のエージェントより下に並ぶ。
const workflowEntry = (pendingApprovalIds: string[] = []): WorkflowTask =>
  ({
    id: 'wf-1',
    kind: 'workflow',
    runId: 'wf-1',
    description: 'demo',
    meta: null,
    status: 'running',
    startTime: 100,
    pendingApprovals: pendingApprovalIds.map((approvalId) => ({
      approvalId,
      subagentId: 'sub-1',
      callId: `call-${approvalId}`,
      name: 'Shell',
      description: 'run',
      confirmationDetails: { type: 'exec' },
      at: 1_700_000_000_000,
    })),
  }) as unknown as WorkflowTask;

// 【補足】バックグラウンドで動くサブエージェントのタスク（startTime=200）。一覧に常に 1 件存在する固定エントリ。
const agentTask = () =>
  ({
    id: 'a1',
    kind: 'agent',
    agentId: 'a1',
    description: 'desc',
    isBackgrounded: true,
    status: 'running',
    startTime: 200,
    abortController: new AbortController(),
    outputFile: '/tmp/a.jsonl',
    outputOffset: 0,
    notified: false,
  }) as unknown as Record<string, unknown>;

// 【補足】Provider が参照する各レジストリだけを持つ Config のスタブを作る。
// - ワークフローレジストリは、登録された承認要求／承認変更コールバックを変数に保持し、
//   fireApprovalRequest / fireApprovalChange でテストから任意のタイミングで発火できるようにする。
// - list は引数の関数を毎回呼ぶので、テスト内で workflows 変数を差し替えれば「レジストリ更新」を再現できる。
// - サブエージェント以外のレジストリ（シェル・モニター）は空。
function makeConfig(workflows: () => WorkflowTask[]) {
  let approvalRequestCb: (() => void) | undefined;
  let approvalChangeCb: (() => void) | undefined;
  const workflowReg = {
    setStatusChangeCallback: vi.fn(),
    setApprovalChangeCallback: vi.fn((next: (() => void) | undefined) => {
      approvalChangeCb = next;
    }),
    setApprovalRequestCallback: vi.fn((next: (() => void) | undefined) => {
      approvalRequestCb = next;
    }),
    list: workflows,
    cancel: vi.fn(),
  };
  const emptyReg = () => ({
    setStatusChangeCallback: vi.fn(),
    setApprovalChangeCallback: vi.fn(),
    getAll: () => [],
  });
  const config = {
    getBackgroundTaskRegistry: () => ({
      ...emptyReg(),
      getAll: () => [agentTask()],
    }),
    getBackgroundShellRegistry: emptyReg,
    getMonitorRegistry: emptyReg,
    getWorkflowRunRegistry: () => workflowReg,
    getMemoryManager: () => ({
      subscribe: vi.fn(() => vi.fn()),
      listTasksByType: () => [],
    }),
    getProjectRoot: () => '/test/project',
  } as unknown as Config;
  return {
    config,
    fireApprovalRequest: () => approvalRequestCb?.(),
    fireApprovalChange: () => approvalChangeCb?.(),
  };
}

describe('BackgroundTaskViewProvider approval surfacing', () => {
  // 【補足】承認待ちが発生したら一覧モードでダイアログを開き該当行を選択すること、閉じた後に同じ承認では
  // 再度開かないこと、新しい承認なら再び開くことを確認する。
  it('surfaces a parked workflow approval in list mode exactly once', () => {
    // A workflow approval can only be answered from the detail view; a
    // footer badge the user has to hunt for leaves the run blocked
    // forever. The provider must promote the parked approval to a
    // selected row — and must not re-open the dialog every time the
    // entry refreshes after the user closed it. Auto-open stays in list
    // mode: detail would arm the tool confirmation, and a stray Enter
    // aimed at the unmounted composer would approve the command
    // (#16432 R1-2).
    //
    // 日本語
    // ワークフローの承認は詳細ビューからしか答えられない。ユーザーが探さないと見つからないフッターのバッジだけでは、
    // 実行が永久にブロックされたままになる。Provider は承認待ちを「選択された行」に格上げしなければならないが、
    // ユーザーが閉じた後にエントリが更新されるたびダイアログを開き直してはならない。自動オープンは一覧モードに留める:
    // 詳細ビューだとツール確認が有効になり、（アンマウントされた）入力欄に向けたつもりの Enter が
    // コマンドを承認してしまうため（#16432 R1-2）。
    let workflows: WorkflowTask[] = [workflowEntry()];
    const { config, fireApprovalRequest, fireApprovalChange } = makeConfig(
      () => workflows,
    );
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <BackgroundTaskViewProvider config={config}>
        {children}
      </BackgroundTaskViewProvider>
    );
    const { result } = renderHook(
      () => ({
        state: useBackgroundTaskViewState(),
        actions: useBackgroundTaskViewActions(),
      }),
      { wrapper },
    );

    expect(result.current.state.dialogMode).toBe('closed');
    // Agent (startTime 200) sorts above the workflow (100).
    // エージェント（startTime 200）はワークフロー（100）より上に並ぶ。
    expect(result.current.state.entries.map((e) => e.kind)).toEqual([
      'agent',
      'workflow',
    ]);

    workflows = [workflowEntry(['wfap-1'])];
    act(() => fireApprovalRequest());

    expect(result.current.state.dialogMode).toBe('list');
    expect(result.current.state.selectedIndex).toBe(1);
    expect(result.current.state.dialogOpen).toBe(true);

    // Closing must stick: a later refresh that still carries the same
    // parked approval cannot bounce the user back into the dialog.
    //
    // 日本語
    // 閉じた状態は維持されなければならない。同じ承認待ちを含んだままの後続の更新で、
    // ユーザーがダイアログへ引き戻されてはならない。
    act(() => result.current.actions.acknowledgeAutoOpen());
    act(() => result.current.actions.closeDialog());
    expect(result.current.state.dialogMode).toBe('closed');
    act(() => fireApprovalChange());
    expect(result.current.state.dialogMode).toBe('closed');

    // A genuinely new approval is a new prompt and surfaces again.
    // 本当に新しい承認は新たな問い合わせなので、再びダイアログに浮上する。
    act(() => {
      workflows = [
        {
          ...workflowEntry(['wfap-2']),
        } as unknown as WorkflowTask,
      ];
      fireApprovalRequest();
    });
    expect(result.current.state.dialogMode).toBe('list');
  });

  // 【補足】別のワークフローに後から承認待ちが発生した場合、先に浮上済みの承認に隠されず、
  // その行（selectedIndex=2）でダイアログが開くことを確認する。
  it('surfaces a later approval parked behind an already-surfaced one', () => {
    // R1-1: a single-id latch keyed on the first pending entry's head
    // masked every later approval while that head stayed parked. Each
    // approvalId must get its own prompt, on its own entry's row.
    //
    // 日本語
    // R1-1: 最初の承認待ちエントリの先頭だけをキーにした 1 つの ID のラッチ（latch: 一度立てたら保持するフラグ）だと、
    // その先頭が保留中の間は後続の承認がすべて隠れてしまっていた。承認 ID ごとに、それぞれのエントリの行で通知すべき。
    const newer = {
      ...workflowEntry(['wfap-new']),
      id: 'wf-new',
      runId: 'wf-new',
      startTime: 300,
    } as unknown as WorkflowTask;
    const older = {
      ...workflowEntry(),
      id: 'wf-old',
      runId: 'wf-old',
      startTime: 50,
    } as unknown as WorkflowTask;
    let workflows: WorkflowTask[] = [newer, older];
    const { config, fireApprovalRequest } = makeConfig(() => workflows);
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <BackgroundTaskViewProvider config={config}>
        {children}
      </BackgroundTaskViewProvider>
    );
    const { result } = renderHook(
      () => ({
        state: useBackgroundTaskViewState(),
        actions: useBackgroundTaskViewActions(),
      }),
      { wrapper },
    );

    // Newest-first: newer workflow (300), agent (200), older workflow (50).
    // 新しい順: 新しいワークフロー（300）、エージェント（200）、古いワークフロー（50）。
    expect(result.current.state.dialogMode).toBe('list');
    expect(result.current.state.selectedIndex).toBe(0);

    // Back out without answering; wfap-new stays parked.
    // 答えずに閉じる。wfap-new は保留のまま残る。
    act(() => result.current.actions.acknowledgeAutoOpen());
    act(() => result.current.actions.closeDialog());
    expect(result.current.state.dialogMode).toBe('closed');

    // The older run parks its own approval: it must surface on its row,
    // not stay hidden behind the latched head of the newer entry.
    //
    // 日本語
    // 古い実行が自分の承認待ちを出した: それは自分の行に浮上すべきで、
    // 新しいエントリのラッチ済みの先頭の陰に隠れてはならない。
    act(() => {
      workflows = [
        newer,
        {
          ...workflowEntry(['wfap-old']),
          id: 'wf-old',
          runId: 'wf-old',
          startTime: 50,
        } as unknown as WorkflowTask,
      ];
      fireApprovalRequest();
    });
    expect(result.current.state.dialogMode).toBe('list');
    expect(result.current.state.selectedIndex).toBe(2);
  });

  // 【補足】同じワークフロー内で承認待ちが複数あるとき、「浮上済み」として記録するのは表示可能な先頭だけで、
  // 先頭が答えられずに消えたら次の承認が改めて自動で通知されることを確認する。
  it('latches only the displayable queue head, not approvals parked behind it', () => {
    // The detail view renders pendingApprovals[0] only. Latching a later
    // approval marks it surfaced without ever displaying it: once the
    // head drains unanswered, the "already surfaced" tail never
    // auto-prompts — the exact hang this surfacing exists to remove.
    //
    // 日本語
    // 詳細ビューは pendingApprovals[0] しか描画しない。後続の承認までラッチすると、一度も表示されないまま
    // 「浮上済み」扱いになる。すると先頭が答えられずに消えた後、その「浮上済み」の後続は二度と自動通知されず、
    // この浮上処理がまさに解消しようとしているハング（実行の停止）が起きる。
    let workflows: WorkflowTask[] = [workflowEntry(['wfap-a'])];
    const { config, fireApprovalRequest, fireApprovalChange } = makeConfig(
      () => workflows,
    );
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <BackgroundTaskViewProvider config={config}>
        {children}
      </BackgroundTaskViewProvider>
    );
    const { result } = renderHook(
      () => ({
        state: useBackgroundTaskViewState(),
        actions: useBackgroundTaskViewActions(),
      }),
      { wrapper },
    );

    // a parks → auto-open; the user backs out without answering.
    // a が保留 → 自動オープン。ユーザーは答えずに閉じる。
    expect(result.current.state.dialogMode).toBe('list');
    act(() => result.current.actions.acknowledgeAutoOpen());
    act(() => result.current.actions.closeDialog());
    expect(result.current.state.dialogMode).toBe('closed');

    // b parks behind the still-parked head a: nothing new is displayable,
    // so the dialog must stay closed and b must not be latched.
    //
    // 日本語
    // b は保留中の先頭 a の後ろに並ぶ。新たに表示できるものは無いので、
    // ダイアログは閉じたままで、b をラッチしてはならない。
    act(() => {
      workflows = [workflowEntry(['wfap-a', 'wfap-b'])];
      fireApprovalRequest();
    });
    expect(result.current.state.dialogMode).toBe('closed');

    // a leaves the queue unanswered; b becomes the displayable head and
    // must get its own auto-prompt.
    //
    // 日本語
    // a が答えられないままキューから外れる。b が表示可能な先頭になり、b 自身の自動通知を受けるべき。
    act(() => {
      workflows = [workflowEntry(['wfap-b'])];
      fireApprovalChange();
    });
    expect(result.current.state.dialogMode).toBe('list');
    expect(result.current.state.selectedIndex).toBe(1);
  });

  // 【補足】it.each で 2 シナリオ（より新しい実行が追加される／より新しい実行が完了する）を同じ手順で検証する。
  // 一覧の並びが変わっても選択は承認対象のワークフロー（wf-1）を指し続け、cancelSelected() が
  // 別のタスクではなく wf-1 をキャンセルすることを確認する（誤ったタスクを止める事故の防止）。
  it.each(['insert newer run', 'complete newer run'])(
    'keeps the surfaced workflow selected when registry updates %s',
    (scenario) => {
      const target = workflowEntry(['approval-target']);
      const newer = {
        ...workflowEntry(),
        id: 'wf-newer',
        runId: 'wf-newer',
        startTime: 300,
      } as WorkflowTask;
      let workflows =
        scenario === 'complete newer run' ? [newer, target] : [target];
      const { config, fireApprovalChange } = makeConfig(() => workflows);
      const wrapper = ({ children }: { children: React.ReactNode }) => (
        <BackgroundTaskViewProvider config={config}>
          {children}
        </BackgroundTaskViewProvider>
      );
      const { result } = renderHook(
        () => ({
          state: useBackgroundTaskViewState(),
          actions: useBackgroundTaskViewActions(),
        }),
        { wrapper },
      );

      act(() => {
        workflows = [
          scenario === 'complete newer run'
            ? { ...newer, status: 'completed', endTime: 400 }
            : newer,
          target,
        ];
        fireApprovalChange();
      });

      const { entries, selectedIndex } = result.current.state;
      expect(entries[selectedIndex]).toMatchObject({ runId: 'wf-1' });
      expect(result.current.state.autoOpened).toBe(true);
      act(() => result.current.actions.acknowledgeAutoOpen());
      act(() => result.current.actions.cancelSelected());
      expect(config.getWorkflowRunRegistry().cancel).toHaveBeenCalledWith(
        'wf-1',
        expect.any(Number),
      );
    },
  );

  // 【補足】フッターからダイアログを開いた後で一覧が並び替わっても、選択はインデックスではなく
  // タスクの同一性（agentId）で追従することを確認する。
  it('keeps the task selected when opening from the footer before a reorder', () => {
    let workflows: WorkflowTask[] = [];
    const { config, fireApprovalChange } = makeConfig(() => workflows);
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <BackgroundTaskViewProvider config={config}>
        {children}
      </BackgroundTaskViewProvider>
    );
    const { result } = renderHook(
      () => ({
        state: useBackgroundTaskViewState(),
        actions: useBackgroundTaskViewActions(),
      }),
      { wrapper },
    );

    act(() => result.current.actions.openDialog());
    expect(result.current.state.selectedIndex).toBe(0);
    expect(result.current.state.entries[0]).toMatchObject({ agentId: 'a1' });

    act(() => {
      workflows = [{ ...workflowEntry(), startTime: 300 }];
      fireApprovalChange();
    });

    expect(result.current.state.selectedIndex).toBe(1);
    expect(
      result.current.state.entries[result.current.state.selectedIndex],
    ).toMatchObject({ agentId: 'a1' });
  });

  // 【補足】選択中のタスクが一覧から消えた場合、最後に表示されていた位置の近く（範囲内）に選択が戻ることを確認する。
  it('falls back near the last displayed row after a reordered task is removed', () => {
    let workflows = [workflowEntry(['approval-target'])];
    const { config, fireApprovalChange } = makeConfig(() => workflows);
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <BackgroundTaskViewProvider config={config}>
        {children}
      </BackgroundTaskViewProvider>
    );
    const { result } = renderHook(
      () => ({
        state: useBackgroundTaskViewState(),
        actions: useBackgroundTaskViewActions(),
      }),
      { wrapper },
    );
    expect(result.current.state.selectedIndex).toBe(1);

    act(() => {
      workflows = [
        ...workflows,
        ...[300, 400, 500].map((startTime) => ({
          ...workflowEntry(),
          id: `wf-${startTime}`,
          runId: `wf-${startTime}`,
          startTime,
        })),
      ];
      fireApprovalChange();
    });
    expect(result.current.state.selectedIndex).toBe(4);
    expect(result.current.state.entries[4]).toMatchObject({ runId: 'wf-1' });

    act(() => {
      workflows = workflows.filter((entry) => entry.runId !== 'wf-1');
      fireApprovalChange();
    });

    expect(result.current.state.selectedIndex).toBe(3);
    expect(result.current.state.entries[3]).toMatchObject({ agentId: 'a1' });
  });

  // 【補足】キーボードでの上下移動（moveSelectionUp/Down）や setSelectedIndex で選択を変えると、
  // 追従対象のタスクも更新されることを確認する。
  it('updates the selected identity through keyboard and explicit navigation', () => {
    let workflows = [workflowEntry(['approval-target'])];
    const { config, fireApprovalChange } = makeConfig(() => workflows);
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <BackgroundTaskViewProvider config={config}>
        {children}
      </BackgroundTaskViewProvider>
    );
    const { result } = renderHook(
      () => ({
        state: useBackgroundTaskViewState(),
        actions: useBackgroundTaskViewActions(),
      }),
      { wrapper },
    );
    const selected = () =>
      result.current.state.entries[result.current.state.selectedIndex];

    act(() => result.current.actions.acknowledgeAutoOpen());
    act(() => result.current.actions.moveSelectionUp());
    expect(selected()).toMatchObject({ agentId: 'a1' });

    act(() => {
      workflows = [
        ...workflows,
        {
          ...workflowEntry(),
          id: 'wf-newer',
          runId: 'wf-newer',
          startTime: 300,
        },
      ];
      fireApprovalChange();
    });
    expect(selected()).toMatchObject({ agentId: 'a1' });
    act(() => result.current.actions.moveSelectionDown());
    expect(selected()).toMatchObject({ runId: 'wf-1' });
    act(() => result.current.actions.setSelectedIndex(0));
    expect(selected()).toMatchObject({ runId: 'wf-newer' });

    // Removing the chosen task retains the existing in-range fallback.
    // 選択中のタスクが消えた場合は、従来どおり範囲内の位置へフォールバックする。
    act(() => {
      workflows = [workflowEntry(['approval-target'])];
      fireApprovalChange();
    });
    expect(result.current.state.selectedIndex).toBe(0);
    expect(selected()).toMatchObject({ agentId: 'a1' });
  });

  // 【補足】承認による自動オープン時に、フッターのピル（BackgroundTasksPill）のフォーカスが外れることを確認する。
  it('unfocuses the pill when an approval auto-opens the dialog', () => {
    // The pill subscribes on `pillFocused` alone: leaving it focused let its
    // Enter run openDialog() and clear the disarm the auto-open installed
    // (#16432 R3-2).
    //
    // 日本語
    // ピルは `pillFocused` だけを条件にキー入力を購読している。フォーカスを残すと、ピルの Enter が
    // openDialog() を実行し、自動オープンが仕込んだ「誤操作防止（disarm）」を解除してしまっていた（#16432 R3-2）。
    let workflows: WorkflowTask[] = [];
    const { config, fireApprovalRequest } = makeConfig(() => workflows);
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <BackgroundTaskViewProvider config={config}>
        {children}
      </BackgroundTaskViewProvider>
    );
    const { result } = renderHook(
      () => ({
        state: useBackgroundTaskViewState(),
        actions: useBackgroundTaskViewActions(),
      }),
      { wrapper },
    );

    act(() => result.current.actions.setPillFocused(true));
    act(() => {
      workflows = [workflowEntry(['wfap-pill'])];
      fireApprovalRequest();
    });

    expect(result.current.state.dialogMode).toBe('list');
    expect(result.current.state.autoOpened).toBe(true);
    expect(result.current.state.pillFocused).toBe(false);
  });

  // 【補足】承認待ちのワークフローが 2 つある状態でダイアログを閉じても、すぐに開き直さないことを確認する。
  it('stays closed after an acknowledged close while another workflow is parked', () => {
    // `dialogMode` is an effect dependency, so the close itself re-ran the
    // surfacing effect and re-opened on the next parked head in the same
    // frame — with two parked workflows Escape looked broken (#16432 R3-5).
    //
    // 日本語
    // `dialogMode` は effect の依存値なので、閉じる操作そのものが浮上用の effect を再実行させ、
    // 同じフレーム内で次の保留中の先頭に対して再オープンしていた。承認待ちのワークフローが 2 つあると、
    // Esc が効かないように見えた（#16432 R3-5）。
    let workflows: WorkflowTask[] = [];
    const { config, fireApprovalRequest, fireApprovalChange } = makeConfig(
      () => workflows,
    );
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <BackgroundTaskViewProvider config={config}>
        {children}
      </BackgroundTaskViewProvider>
    );
    const { result } = renderHook(
      () => ({
        state: useBackgroundTaskViewState(),
        actions: useBackgroundTaskViewActions(),
      }),
      { wrapper },
    );

    act(() => {
      workflows = [
        {
          ...workflowEntry(['wfap-a']),
          id: 'wf-a',
          runId: 'wf-a',
          startTime: 300,
        } as unknown as WorkflowTask,
        {
          ...workflowEntry(['wfap-b']),
          id: 'wf-b',
          runId: 'wf-b',
          startTime: 200,
        } as unknown as WorkflowTask,
      ];
      fireApprovalRequest();
    });
    expect(result.current.state.dialogMode).toBe('list');

    act(() => result.current.actions.acknowledgeAutoOpen());
    act(() => result.current.actions.closeDialog());
    expect(result.current.state.dialogMode).toBe('closed');

    // A refresh that still carries the same two parked heads must not
    // bounce the user back into the dialog.
    //
    // 日本語
    // 同じ 2 つの保留中の先頭を含んだままの更新で、ユーザーをダイアログへ引き戻してはならない。
    act(() => fireApprovalChange());
    expect(result.current.state.dialogMode).toBe('closed');
  });

  // 【補足】ユーザーが詳細ビューを読んでいる最中に新しい承認待ちが来ても、表示モードと選択を奪わないことを確認する。
  it('leaves an open detail view alone when a new approval parks', () => {
    // R2-3: pin the `dialogMode !== 'closed'` guard. Without it, any
    // registry refresh while the user is reading the dialog yanks them
    // back to the list and moves the selection out from under their next
    // keypress. Deleting the guard must turn this case red.
    //
    // 日本語
    // R2-3: `dialogMode !== 'closed'` のガードを固定するテスト。ガードが無いと、ユーザーがダイアログを読んでいる間の
    // レジストリ更新で一覧に引き戻され、次のキー入力の直前に選択が動いてしまう。ガードを消したらこのテストは失敗すべき。
    let workflows: WorkflowTask[] = [];
    const { config, fireApprovalRequest } = makeConfig(() => workflows);
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <BackgroundTaskViewProvider config={config}>
        {children}
      </BackgroundTaskViewProvider>
    );
    const { result } = renderHook(
      () => ({
        state: useBackgroundTaskViewState(),
        actions: useBackgroundTaskViewActions(),
      }),
      { wrapper },
    );

    // The user opens the dialog themselves and reads the agent's detail.
    // ユーザーが自分でダイアログを開き、エージェントの詳細を読んでいる。
    act(() => result.current.actions.openDialog());
    act(() => result.current.actions.enterDetail());
    expect(result.current.state.dialogMode).toBe('detail');
    expect(result.current.state.selectedIndex).toBe(0);

    // A workflow parks an approval mid-read: the refresh must not steal
    // the view or the selection.
    //
    // 日本語
    // 読んでいる途中でワークフローが承認待ちになる: 更新で表示や選択を奪ってはならない。
    act(() => {
      workflows = [workflowEntry(['wfap-open'])];
      fireApprovalRequest();
    });
    expect(result.current.state.dialogMode).toBe('detail');
    expect(result.current.state.selectedIndex).toBe(0);
  });

  // 【補足】状態用・操作用の 2 つの Context が export され、フック経由で値と関数が取得できることを確認する基本テスト。
  it('exposes the state and actions contexts to consumers', () => {
    const { config } = makeConfig(() => []);
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <BackgroundTaskViewProvider config={config}>
        {children}
      </BackgroundTaskViewProvider>
    );
    const { result } = renderHook(
      () => ({
        state: useBackgroundTaskViewState(),
        actions: useBackgroundTaskViewActions(),
      }),
      { wrapper },
    );
    expect(result.current.state.entries.map((e) => e.kind)).toEqual(['agent']);
    expect(result.current.actions.openDialog).toBeTypeOf('function');
    expect(BackgroundTaskViewStateContext).toBeDefined();
    expect(BackgroundTaskViewActionsContext).toBeDefined();
  });
});
