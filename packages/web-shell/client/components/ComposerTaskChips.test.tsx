// @vitest-environment jsdom
// 【補足】このファイルの役割: ComposerTaskChips.tsx（入力欄の上に、未完了のバックグラウンド作業 ― ワークフロー・
// シェル・他セッションへ送ったメッセージなど ― を種類ごとの「チップ」として並べるコンポーネント。App.tsx から使われる）のテスト。
// 主な検証観点:
// 1. 未完了タスクだけを種類ごとに数えてチップにすること（完了・失敗は除外、paused / pausing は未完了扱い）
// 2. 1 件のチップはタスクを直接開き、複数件のチップは一覧を開いて選ばせること
// 3. 「?」（説明ボタン）の出し分けと、押してもタスクを開かないこと
// 4. フォーカス管理: 一覧を開くと先頭へ、更新でフォーカスを奪わない、タスク完了で要素が消えたらチップや入力欄へ戻す
// 5. 一覧を閉じる条件: 外側クリック、フォーカスが外へ出る、ウィンドウの blur、Escape。
//    逆に、内側を押している最中（ブラウザによって relatedTarget: null の blur が先に来る）には閉じないこと
// 6. キーボード操作（左右矢印でチップ間移動、下矢印や文字入力で入力欄へ戻る）と予定タスク（scheduled）チップ
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionSubSessionTaskStatus,
  DaemonSessionTaskWithWorkflowStatus,
} from '@qwen-code/sdk/daemon';
import type { ComposerChipTask } from '../utils/composerTasks';
import { I18nProvider } from '../i18n';
import {
  ComposerTaskChips,
  type ComposerTaskChipsHandle,
} from './ComposerTaskChips';

// 【補足】act() 用のテスト環境フラグ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】タスクの状態（running / paused / completed など）のユニオン型を、SDK の型定義から取り出して使う。
type Status = DaemonSessionTaskWithWorkflowStatus['status'];

// 【補足】テスト用タスクのファクトリ関数群。
// - workflow(): ワークフロー実行（runtimeMs 65 秒 = 表示上「1m 5s」）
// - shell(): バックグラウンドで動くシェルコマンド（npm run dev）
// - sent(): 他のセッションへ送ったメッセージ（kind: 'session'。送り先で処理中の間はチップに出る）
function workflow(
  id: string,
  status: Status = 'running',
): DaemonSessionTaskWithWorkflowStatus {
  return {
    kind: 'workflow',
    id,
    label: `run ${id}`,
    description: `run ${id}`,
    status,
    startTime: 1_000,
    runtimeMs: 65_000,
    isBackgrounded: true,
    currentPhase: null,
    phaseVisits: [],
    dispatches: [],
    agentsDispatched: 0,
    agentsCompleted: 0,
    tokensSpent: 0,
    tokenBudgetTotal: null,
    recentLogs: [],
    pendingApprovalCount: 0,
  };
}

function shell(
  id: string,
  status: Status = 'running',
): DaemonSessionTaskWithWorkflowStatus {
  return {
    kind: 'shell',
    id,
    label: 'npm run dev',
    description: 'npm run dev',
    status,
    startTime: 1_000,
    runtimeMs: 1_000,
    command: 'npm run dev',
    cwd: '/workspace',
  };
}

function sent(
  id: string,
  status: DaemonSessionSubSessionTaskStatus['status'] = 'running',
): DaemonSessionSubSessionTaskStatus {
  return {
    kind: 'session',
    id,
    sessionId: id,
    workspaceCwd: '/work/b',
    label: `look at ${id}`,
    status,
    startTime: 1_000,
    runtimeMs: 2_000,
    byPerson: true,
  };
}

// 【補足】outsideInput はチップの外にある入力欄（composer の代わり）。外側へのフォーカス移動・クリックの検証に使う。
describe('ComposerTaskChips', () => {
  let container: HTMLDivElement;
  let root: Root;
  let outsideInput: HTMLInputElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    outsideInput = document.createElement('input');
    document.body.append(outsideInput);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    outsideInput.remove();
  });

  // 【補足】ComposerTaskChips を英語 UI で（再）描画し、onSelectTask（タスクを開く）・onReturnToInput（入力欄へ戻る）の
  // モックと、命令的ハンドル（focus() を持つ ref）を返すヘルパー。同じ root に再描画すると「タスク一覧の更新」を再現できる。
  function render(
    tasks: ComposerChipTask[],
    props: Partial<Parameters<typeof ComposerTaskChips>[0]> = {},
    ref = createRef<ComposerTaskChipsHandle>(),
  ) {
    const onSelectTask = vi.fn();
    const onReturnToInput = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ComposerTaskChips
            ref={ref}
            tasks={tasks}
            includeAgents
            onSelectTask={onSelectTask}
            onReturnToInput={onReturnToInput}
            {...props}
          />
        </I18nProvider>,
      );
    });
    return { onSelectTask, onReturnToInput, ref };
  }

  // 【補足】描画中のチップ（data-kind 属性を持つボタン）をすべて取得する。
  const chips = () =>
    Array.from(container.querySelectorAll<HTMLButtonElement>('[data-kind]'));

  // 【補足】未完了タスクが無ければ何も描画せず、ref.focus() もフォーカス先が無いので false を返すことを確認する。
  it('renders nothing when no task is unfinished', () => {
    const { ref } = render([
      workflow('done', 'completed'),
      shell('failed', 'failed'),
    ]);

    expect(container.innerHTML).toBe('');
    expect(ref.current?.focus()).toBe(false);
  });

  // 【補足】種類ごとに 1 つのチップにまとめ、未完了の件数（ワークフロー 2 件 = running + paused、シェル 1 件）を表示することを確認する。
  it('shows one chip per kind of unfinished work', () => {
    render([
      shell('shell-1'),
      workflow('wf-1'),
      workflow('wf-2', 'paused'),
      workflow('wf-3', 'completed'),
    ]);

    expect(chips().map((chip) => chip.textContent)).toEqual([
      '2 workflows',
      '1 shell',
    ]);
  });

  // 【補足】他セッションへ送ったメッセージは、送り先で実行中の間だけ「1 other session」として出ること、
  // クリックで onSelectTask(タスク, true) が呼ばれることを確認する（第 2 引数 true は「チップから直接開いた（トグル）」の意）。
  it('shows a message sent to another session while it runs there', () => {
    const { onSelectTask } = render([
      shell('shell-1'),
      sent('kid-1'),
      sent('kid-2', 'completed'),
    ]);
    expect(chips().map((chip) => chip.textContent)).toEqual([
      '1 other session',
      '1 shell',
    ]);
    act(() => chips()[0]!.click());
    expect(onSelectTask).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'session', sessionId: 'kid-1' }),
      true,
    );
  });

  // 【補足】送り先のセッションがユーザーの回答待ち（waitingForInput）なら、「回答が必要」という文言と data-waiting 属性で目立たせることを確認する。
  it('says so when a session a message went to is waiting for an answer', () => {
    const { onSelectTask } = render([
      { ...sent('kid-1'), waitingForInput: true },
    ]);
    expect(chips().map((chip) => chip.textContent)).toEqual([
      '1 session needs your answer',
    ]);
    expect(chips()[0]!.hasAttribute('data-waiting')).toBe(true);
    act(() => chips()[0]!.click());
    expect(onSelectTask).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'kid-1' }),
      true,
    );
  });

  // 【補足】回答待ちと実行中が混在するときは、回答待ちの件数だけを数えた表示にすることを確認する。
  it('counts only the waiting sessions in the waiting label', () => {
    render([sent('kid-1'), { ...sent('kid-2'), waitingForInput: true }]);
    expect(chips().map((chip) => chip.textContent)).toEqual([
      '1 session needs your answer',
    ]);
    expect(sent('kid-1').waitingForInput).toBeUndefined();
    expect(chips()[0]!.hasAttribute('data-waiting')).toBe(true);
  });

  // 【補足】一時停止中（pausing）・一時停止済み（paused）のワークフローも未完了作業として表示し続けることを確認する。
  it('keeps a pausing or paused workflow as unfinished work', () => {
    render([workflow('wf-1', 'pausing')]);
    expect(chips().map((chip) => chip.textContent)).toEqual(['1 workflow']);

    render([workflow('wf-1', 'paused')]);
    expect(chips().map((chip) => chip.textContent)).toEqual(['1 workflow']);
  });

  // 【補足】チップが 1 件だけを表す場合は、一覧を出さずにそのタスクを直接開くことを確認する。
  it('opens the task directly when its chip stands for one task', () => {
    const task = workflow('wf-1');
    const { onSelectTask } = render([task]);

    act(() => chips()[0].click());

    expect(onSelectTask).toHaveBeenCalledWith(task, true);
    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();
  });

  // 【補足】チップが複数件を表す場合は、クリックで一覧を開き（aria-expanded=true）、選んだタスクを開いて一覧を閉じることを確認する。
  it('lists the tasks of a chip that stands for several, and opens the picked one', () => {
    const first = workflow('wf-1');
    const second = workflow('wf-2', 'paused');
    const { onSelectTask } = render([first, second]);

    act(() => chips()[0].click());
    expect(chips()[0].getAttribute('aria-expanded')).toBe('true');
    const list = container.querySelector(
      '[data-testid="composer-task-list"]',
    ) as HTMLElement;
    const rows = Array.from(list.querySelectorAll('button'));
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining('run wf-1'),
      // A paused run shows the runtime the snapshot recorded. （一時停止中の実行は、スナップショットに記録された実行時間を表示する。）
      'run wf-21m 5s',
    ]);

    act(() => rows[1].click());

    expect(onSelectTask).toHaveBeenCalledWith(second);
    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();
  });

  // 【補足】他セッションへ送ったメッセージには「?」（説明）ボタンを出さないこと（チップでも一覧の行でも）を確認する。
  it('offers no explain button for a message sent to another session', () => {
    const onExplainTask = vi.fn();
    render([sent('kid-1'), shell('shell-1')], { onExplainTask });
    const explains = Array.from(
      container.querySelectorAll('[data-testid="composer-task-explain"]'),
    );
    expect(
      explains.map((button) => button.getAttribute('data-explain-kind')),
    ).toEqual(['shell']);

    render([sent('kid-1'), sent('kid-2')], { onExplainTask });
    act(() => chips()[0]!.click());
    expect(
      container.querySelector(
        '[data-testid="composer-task-list"] [data-testid="composer-task-explain"]',
      ),
    ).toBeNull();
  });

  // 【補足】複数の送信先セッションの一覧は、アイコン無しで名前（ラベル）だけを並べることを確認する。
  it('lists several sessions by name alone, with no icon', () => {
    render([sent('kid-1'), sent('kid-2')]);
    act(() => chips()[0]!.click());
    const list = container.querySelector(
      '[data-testid="composer-task-list"]',
    ) as HTMLElement;
    const rows = Array.from(list.querySelectorAll('button'));
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining('look at kid-1'),
      expect.stringContaining('look at kid-2'),
    ]);
    expect(list.querySelector('svg')).toBeNull();
  });

  // 【補足】チップ・一覧の外側で pointerdown が起きたら一覧を閉じることを確認する。
  it('closes the list on a click outside the chips', () => {
    render([workflow('wf-1'), workflow('wf-2')]);
    act(() => chips()[0].click());

    act(() => {
      document.body.dispatchEvent(
        // jsdom has no PointerEvent; the listener only reads the target. （jsdom には PointerEvent が無いが、リスナーは target しか見ないので通常の Event で代用できる。）
        new Event('pointerdown', { bubbles: true }),
      );
    });

    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();
  });

  // 【補足】一覧の内側（行の中の span）で pointerdown しても一覧は閉じず、そのまま行をクリックして選べること、
  // 外側の pointerdown では閉じることを、通常 DOM と Shadow DOM の両方で確認する。
  // Shadow DOM 内ではイベントの target が書き換えられる（retarget）ため、内側判定を誤りやすい。composed: true で境界を越えて伝播させている。
  it.each([false, true])(
    'selects a task after an inside pointerdown (shadow root: %s)',
    (useShadowRoot) => {
      let scope: ParentNode = container;
      if (useShadowRoot) {
        act(() => root.unmount());
        const shadowRoot = container.attachShadow({ mode: 'open' });
        const mount = document.createElement('div');
        shadowRoot.append(mount);
        root = createRoot(mount);
        scope = shadowRoot;
      }
      const first = workflow('wf-1');
      const second = workflow('wf-2');
      const { onSelectTask } = render([first, second]);
      const chip = scope.querySelector<HTMLButtonElement>('[data-kind]')!;
      act(() => chip.click());
      const list = scope.querySelector('[data-testid="composer-task-list"]')!;
      const row = list.querySelectorAll('button')[1];

      act(() => {
        row
          .querySelector('span')!
          .dispatchEvent(
            new Event('pointerdown', { bubbles: true, composed: true }),
          );
      });
      expect(list.isConnected).toBe(true);
      act(() => row.click());
      expect(onSelectTask).toHaveBeenCalledExactlyOnceWith(second);

      act(() => chip.click());
      act(() => {
        outsideInput.dispatchEvent(
          new Event('pointerdown', { bubbles: true, composed: true }),
        );
      });
      expect(
        scope.querySelector('[data-testid="composer-task-list"]'),
      ).toBeNull();
    },
  );

  // 【補足】行や「?」ボタンの mousedown で preventDefault し、押した瞬間にフォーカスが移らない（キーボードで選んでいた行のまま）ことを確認する。
  it('preserves row focus when pressing a task button or its explanation', () => {
    render([workflow('wf-1'), workflow('wf-2')], {
      onExplainTask: vi.fn(),
    });
    act(() => chips()[0].click());
    const firstRow = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-open"]',
    )!;
    expect(document.activeElement).toBe(firstRow);
    const secondRow = container.querySelectorAll<HTMLButtonElement>(
      '[data-testid="composer-task-open"]',
    )[1]!;
    const secondExplain = container.querySelectorAll<HTMLButtonElement>(
      '[data-testid="composer-task-explain"]',
    )[1]!;

    for (const button of [secondRow, secondExplain]) {
      const event = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
      });
      act(() => button.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(firstRow);
    }
  });

  // 【補足】一覧を開いたら最初の行にフォーカスすること、タスク一覧の更新（再描画）でフォーカスを先頭に戻さないこと、
  // Escape で閉じるとチップにフォーカスが戻り、開き直すとまた先頭にフォーカスすることを確認する。
  it('focuses the first choice on opening without stealing focus on refresh', () => {
    render([workflow('wf-1'), workflow('wf-2')]);
    act(() => chips()[0].click());

    const rows = container.querySelectorAll<HTMLButtonElement>(
      '[data-testid="composer-task-list"] button',
    );
    expect(document.activeElement).toBe(rows[0]);

    rows[1].focus();
    render([workflow('wf-1'), workflow('wf-2')]);
    expect(document.activeElement).toBe(rows[1]);

    act(() => {
      rows[1].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(chips()[0]);

    act(() => chips()[0].click());
    expect(document.activeElement).toBe(
      container.querySelector('[data-testid="composer-task-list"] button'),
    );
  });

  // 【補足】タスクが完了したら、そのチップが消えることを確認する。
  it('drops a chip once its task finishes', () => {
    render([workflow('wf-1'), shell('shell-1')]);
    expect(chips()).toHaveLength(2);

    render([workflow('wf-1', 'completed'), shell('shell-1')]);

    expect(chips().map((chip) => chip.textContent)).toEqual(['1 shell']);
  });

  // 【補足】フォーカスが一覧の行やチップの間を移動しても閉じず、外側（入力欄）へ出たときだけ閉じること、
  // 閉じた後の再描画で外側のフォーカスを奪わないことを確認する。
  it('closes only when focus leaves the list and chips', () => {
    render([workflow('wf-1'), workflow('wf-2')]);
    act(() => chips()[0].click());
    const list = container.querySelector('[data-testid="composer-task-list"]');
    const rows = list!.querySelectorAll('button');

    act(() => rows[1].focus());
    expect(list!.isConnected).toBe(true);
    act(() => chips()[0].focus());
    expect(list!.isConnected).toBe(true);

    act(() => outsideInput.focus());
    expect(list!.isConnected).toBe(false);
    render([workflow('wf-1'), workflow('wf-2')]);
    expect(document.activeElement).toBe(outsideInput);
  });

  // 【補足】一覧からタスクを選ぶと、onSelectTask を呼ぶ前にフォーカスをチップへ戻す（一覧が消えてフォーカスが行方不明になるのを防ぐ）こと、
  // その後 onSelectTask 側で別の場所（タスク画面など）へフォーカスを移すのは妨げないことを確認する。
  it('returns selection focus to its chip before opening the task surface', () => {
    let focusAtSelection: Element | null = null;
    const onSelectTask = vi.fn(() => {
      focusAtSelection = document.activeElement;
      outsideInput.focus();
    });
    render([workflow('wf-1'), workflow('wf-2')], { onSelectTask });
    act(() => chips()[0].click());
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="composer-task-list"] button',
        )!
        .click();
    });

    expect(onSelectTask).toHaveBeenCalledOnce();
    expect(focusAtSelection).toBe(chips()[0]);
    expect(document.activeElement).toBe(outsideInput);
  });

  // 【補足】一覧の先頭行にフォーカスがある状態でそのタスクが完了したら、フォーカスをチップへ戻すことを確認する。
  // 2 件 → 1 件になる場合は一覧が閉じ、3 件 → 2 件なら一覧は開いたまま。
  it.each([2, 3])(
    'returns focus to the chip when a focused task finishes out of %i tasks',
    (count) => {
      const tasks = Array.from({ length: count }, (_, i) =>
        workflow(`wf-${i}`),
      );
      render(tasks);
      act(() => chips()[0].click());

      render([workflow('wf-0', 'completed'), ...tasks.slice(1)]);

      expect(document.activeElement).toBe(chips()[0]);
      expect(
        container.querySelector('[data-testid="composer-task-list"]') !== null,
      ).toBe(count > 2);
    },
  );

  // 【補足】フォーカス中の最後のチップが消えたら、onReturnToInput で入力欄へフォーカスを戻すことを確認する。
  it('returns to the composer when the last focused chip disappears', () => {
    const onReturnToInput = vi.fn(() => outsideInput.focus());
    render([workflow('wf-1')], { onReturnToInput });
    act(() => chips()[0].focus());

    render([workflow('wf-1', 'completed')], { onReturnToInput });

    expect(onReturnToInput).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(outsideInput);
  });

  // 【補足】フォーカスが既に外側にあるときは、タスクが全部完了してもフォーカスを奪い返さないことを確認する。
  it('does not reclaim outside focus when tasks finish', () => {
    const onReturnToInput = vi.fn();
    render([workflow('wf-1'), workflow('wf-2')], { onReturnToInput });
    act(() => chips()[0].click());
    act(() => outsideInput.focus());

    render([], { onReturnToInput });

    expect(onReturnToInput).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(outsideInput);
  });

  // 【補足】キーボード操作: ref.focus() で最初のチップへ、右矢印で次のチップへ、下矢印で入力欄へ戻る（引数なし）、
  // 文字キー（'a'）を押すとその文字を引数に入力欄へ戻る（入力を取りこぼさないため）ことを確認する。
  it('moves focus between chips and back to the composer from the keyboard', () => {
    const { onReturnToInput, ref } = render([
      workflow('wf-1'),
      shell('shell-1'),
    ]);

    act(() => {
      expect(ref.current?.focus()).toBe(true);
    });
    expect(document.activeElement).toBe(chips()[0]);

    act(() => {
      chips()[0].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(chips()[1]);

    act(() => {
      chips()[1].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    expect(onReturnToInput).toHaveBeenCalledWith();

    act(() => {
      chips()[1].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'a', bubbles: true }),
      );
    });
    expect(onReturnToInput).toHaveBeenLastCalledWith('a');
  });

  // 【補足】「?」（説明）ボタンのテスト群。押すとモデルにそのタスクの状況を説明させる（タスク画面は開かない）。
  // 1 件のチップでは横に「?」、複数件のチップでは一覧の各行に「?」が付く。
  describe('explain affordance', () => {
    const explainButtons = (scope: ParentNode = container) =>
      Array.from(
        scope.querySelectorAll<HTMLButtonElement>(
          '[data-testid="composer-task-explain"]',
        ),
      );

    // 【補足】1 件のチップの横に「?」が付き、aria-label と title が設定され、押すと説明だけを依頼してタスクは開かないことを確認する。
    it('offers a "?" beside a single-task chip that asks without opening', () => {
      const task = shell('shell-1');
      const onExplainTask = vi.fn();
      const { onSelectTask } = render([task], { onExplainTask });

      const explains = explainButtons();
      expect(explains).toHaveLength(1);
      expect(explains[0].getAttribute('aria-label')).toBe(
        'Explain task: npm run dev',
      );
      expect(explains[0].getAttribute('title')).toBe(
        'Explain what this task is doing',
      );

      act(() => explains[0].click());

      expect(onExplainTask).toHaveBeenCalledExactlyOnceWith(task);
      expect(onSelectTask).not.toHaveBeenCalled();
    });

    // 【補足】「?」があってもチップ本体のクリックはタスクを開く動作のままであることを確認する。
    it('keeps the chip itself opening the task', () => {
      const task = shell('shell-1');
      const onExplainTask = vi.fn();
      const { onSelectTask } = render([task], { onExplainTask });

      act(() => chips()[0].click());

      expect(onSelectTask).toHaveBeenCalledExactlyOnceWith(task, true);
      expect(onExplainTask).not.toHaveBeenCalled();
    });

    // 【補足】複数件のチップ本体には「?」が無く、一覧の各行に 1 つずつ付き、押しても一覧が閉じないことを確認する。
    it('offers one "?" per list row and keeps the list open on ask', () => {
      const first = workflow('wf-1');
      const second = workflow('wf-2');
      const onExplainTask = vi.fn();
      const { onSelectTask } = render([first, second], { onExplainTask });

      // The multi-task chip itself has no "?"; its rows do. （複数件のチップ自体には「?」は無く、行に付く。）
      expect(explainButtons()).toHaveLength(0);

      act(() => chips()[0].click());
      const list = container.querySelector(
        '[data-testid="composer-task-list"]',
      )!;
      const explains = explainButtons(list);
      expect(explains).toHaveLength(2);

      act(() => explains[1].click());

      expect(onExplainTask).toHaveBeenCalledExactlyOnceWith(second);
      expect(onSelectTask).not.toHaveBeenCalled();
      expect(
        container.querySelector('[data-testid="composer-task-list"]'),
      ).not.toBeNull();
    });

    // 【補足】ホストが onExplainTask を渡さない場合はどこにも「?」を出さないことを確認する。
    it('renders no "?" when the host does not wire explanation', () => {
      // Single-task first: with a multi-task group the `multiple` operand
      // short-circuits, leaving the opt-out operand itself untested.
      // 日本語
      // まず 1 件の場合を試す: 複数件のグループだと条件式の `multiple` 側で短絡評価（short-circuit）されてしまい、
      // 「onExplainTask 未指定なら出さない」という条件そのものが検証されないまま終わるため。
      render([workflow('wf-1')]);
      expect(explainButtons()).toHaveLength(0);

      render([workflow('wf-1'), workflow('wf-2')]);
      expect(explainButtons()).toHaveLength(0);

      act(() => chips()[0].click());
      expect(explainButtons()).toHaveLength(0);
    });

    // 【補足】一覧の行の「?」で Escape を押すと、一覧を閉じてチップへフォーカスを戻し、説明は依頼しないことを確認する。
    it('closes the list back to its chip on Escape from a row "?"', () => {
      const onExplainTask = vi.fn();
      render([workflow('wf-1'), workflow('wf-2')], { onExplainTask });
      act(() => chips()[0].click());

      act(() => {
        explainButtons()[1].dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });

      expect(
        container.querySelector('[data-testid="composer-task-list"]'),
      ).toBeNull();
      expect(document.activeElement).toBe(chips()[0]);
      expect(onExplainTask).not.toHaveBeenCalled();
    });

    // 【補足】チップ横の「?」でも、下矢印・文字キーでチップと同様に入力欄へ戻れることを確認する。
    it('drops back to the composer from the chip "?" keyboard', () => {
      const onExplainTask = vi.fn();
      const { onReturnToInput } = render([shell('shell-1')], { onExplainTask });
      const explain = explainButtons()[0];

      act(() => {
        explain.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
        );
      });
      expect(onReturnToInput).toHaveBeenCalledWith();

      act(() => {
        explain.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'a', bubbles: true }),
        );
      });
      expect(onReturnToInput).toHaveBeenLastCalledWith('a');
    });

    // 【補足】フォーカス中の「?」のタスクが完了して消えたら、入力欄へフォーカスを戻すことを確認する。
    it('returns focus to the composer when the explained task finishes', () => {
      const onExplainTask = vi.fn();
      const onReturnToInput = vi.fn(() => outsideInput.focus());
      render([workflow('wf-1')], { onExplainTask, onReturnToInput });
      act(() => explainButtons()[0].focus());

      render([workflow('wf-1', 'completed')], {
        onExplainTask,
        onReturnToInput,
      });

      expect(onReturnToInput).toHaveBeenCalledOnce();
      expect(document.activeElement).toBe(outsideInput);
    });

    // 【補足】グループが 2 件 → 1 件に減ったら一覧を閉じ、チップ横に「?」が現れ、残ったタスクについて説明を依頼できることを確認する。
    it('grows a chip "?" when its group shrinks to one task', () => {
      const remaining = workflow('wf-1');
      const onExplainTask = vi.fn();
      render([remaining, workflow('wf-2')], { onExplainTask });
      act(() => chips()[0].click());
      expect(explainButtons()).toHaveLength(2);

      render([remaining], { onExplainTask });

      expect(
        container.querySelector('[data-testid="composer-task-list"]'),
      ).toBeNull();
      const explains = explainButtons();
      expect(explains).toHaveLength(1);
      act(() => explains[0].click());
      expect(onExplainTask).toHaveBeenCalledExactlyOnceWith(remaining);
    });

    // 【補足】1 件 ↔ 2 件の境界をまたいでも、フォーカス中のチップの DOM 要素を作り直さず（同じノードのまま）フォーカスが保たれることを確認する。
    it('keeps the focused chip node across the 1↔2 task boundary', () => {
      const onExplainTask = vi.fn();
      const shellTask = shell('shell-1');
      render([workflow('wf-1'), shellTask], { onExplainTask });
      const shellChip = chips()[1];
      act(() => shellChip.focus());

      render([workflow('wf-1'), shellTask, shell('shell-2')], {
        onExplainTask,
      });
      expect(shellChip.isConnected).toBe(true);
      expect(document.activeElement).toBe(shellChip);

      render([workflow('wf-1'), shellTask], { onExplainTask });
      expect(shellChip.isConnected).toBe(true);
      expect(document.activeElement).toBe(shellChip);
    });

    // 【補足】数 KB もある長いコマンドでも、aria-label は 150 文字以内に省略（…）されることを確認する（スクリーンリーダーの読み上げが長くなりすぎないため）。
    it('keeps the aria label short for a multi-KB command label', () => {
      const onExplainTask = vi.fn();
      const command = 'echo ' + 'x'.repeat(4_000);
      render([{ ...shell('shell-1'), label: command, command }], {
        onExplainTask,
      });
      const aria = explainButtons()[0].getAttribute('aria-label') ?? '';
      expect(aria.length).toBeLessThanOrEqual(150);
      expect(aria).toContain('…');
    });

    // 【補足】簡体字中国語 UI での「?」の aria-label と title を確認する。
    it('renders the zh aria label and tooltip', () => {
      const onExplainTask = vi.fn();
      act(() => {
        root.render(
          <I18nProvider language="zh-CN">
            <ComposerTaskChips
              tasks={[shell('shell-1')]}
              includeAgents
              onSelectTask={vi.fn()}
              onExplainTask={onExplainTask}
            />
          </I18nProvider>,
        );
      });
      const explain = explainButtons()[0];
      expect(explain.getAttribute('aria-label')).toBe('解释任务：npm run dev');
      expect(explain.getAttribute('title')).toBe('解释这个任务在做什么');
    });

    // 【補足】フォーカス中の「?」が、グループが 1 件 → 2 件に増えて消えた（一覧方式になった）とき、そのグループのチップへフォーカスを移すことを確認する。
    it('reclaims focus to the owning chip when its "?" unmounts on group growth', () => {
      const onExplainTask = vi.fn();
      const shellTask = shell('shell-1');
      render([workflow('wf-1'), shellTask], { onExplainTask });
      const shellExplain = explainButtons()[1];
      act(() => shellExplain.focus());

      render([workflow('wf-1'), shellTask, shell('shell-2')], {
        onExplainTask,
      });

      expect(shellExplain.isConnected).toBe(false);
      const shellChip = chips().find((chip) =>
        chip.textContent?.includes('shells'),
      );
      expect(shellChip).toBeDefined();
      expect(document.activeElement).toBe(shellChip);
    });

    // 【補足】別のグループの一覧が開いている状態でも、上のテストと同様に、消えた「?」の持ち主のチップへフォーカスを移すことを確認する。
    it("reclaims focus to the owning chip when a different group's list is open", () => {
      const onExplainTask = vi.fn();
      const shellTask = shell('shell-1');
      render([workflow('wf-1'), workflow('wf-2'), shellTask], {
        onExplainTask,
      });
      // Open the workflow list, then stand on the shell chip's "?" — the
      // list stays open because focus remains inside the chip row root.
      // 日本語
      // ワークフローの一覧を開いてから、シェルのチップの「?」にフォーカスを置く — フォーカスがチップ行のルート要素内に
      // 留まっているので、一覧は開いたままになる。
      act(() => chips()[0].click());
      const shellExplain = explainButtons().find(
        (button) => button.getAttribute('data-explain-kind') === 'shell',
      );
      expect(shellExplain).toBeDefined();
      act(() => shellExplain!.focus());
      expect(
        container.querySelector('[data-testid="composer-task-list"]'),
      ).not.toBeNull();

      render(
        [workflow('wf-1'), workflow('wf-2'), shellTask, shell('shell-2')],
        {
          onExplainTask,
        },
      );

      expect(shellExplain!.isConnected).toBe(false);
      const shellChip = chips().find((chip) =>
        chip.textContent?.includes('shells'),
      );
      expect(shellChip).toBeDefined();
      expect(document.activeElement).toBe(shellChip);
    });

    // 【補足】「?」で左矢印を押すと、その「?」が属するチップへ戻ることを確認する。
    it('steps ArrowLeft from the chip "?" back to its own chip', () => {
      const onExplainTask = vi.fn();
      render([workflow('wf-1'), shell('shell-1')], { onExplainTask });
      const explains = explainButtons();

      act(() => explains[0].focus());
      act(() => {
        explains[0].dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }),
        );
      });
      expect(document.activeElement).toBe(chips()[0]);

      act(() => explains[1].focus());
      act(() => {
        explains[1].dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }),
        );
      });
      expect(document.activeElement).toBe(chips()[1]);

      // ArrowRight keeps the chip arithmetic: from the last "?" it wraps. （右矢印はチップ単位の計算のまま: 最後の「?」からは先頭へ折り返す。）
      act(() => explains[1].focus());
      act(() => {
        explains[1].dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
        );
      });
      expect(document.activeElement).toBe(chips()[0]);
    });
  });

  // 【補足】有効な予定タスク（scheduled task）が 1 件以上あれば予定タスクのチップを出し、クリックで予定タスク画面を開くことを確認する。
  it('renders a scheduled-task chip when activeScheduledCount > 0 and opens on click', () => {
    const onOpenScheduledTasks = vi.fn();
    render([], { activeScheduledCount: 2, onOpenScheduledTasks });

    const scheduledChip = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-scheduled-chip"]',
    );
    expect(scheduledChip).not.toBeNull();
    expect(scheduledChip?.textContent).toContain('2 scheduled tasks');
    act(() => scheduledChip?.click());
    expect(onOpenScheduledTasks).toHaveBeenCalledOnce();
  });

  // 【補足】開く手段（onOpenScheduledTasks）が無いなら、押せないチップを出すのではなく非表示にすることを確認する。
  it('hides the scheduled chip rather than showing a permanently disabled one', () => {
    render([], { activeScheduledCount: 1 });
    expect(container.textContent).toBe('');
  });

  // 【補足】予定タスクのチップしか無くても ref.focus() でフォーカスでき、右矢印を押してもそのチップに留まる（移動先が無い）ことを確認する。
  it('focuses and navigates the only scheduled chip imperatively and with arrow keys', () => {
    const ref = createRef<ComposerTaskChipsHandle>();
    const onOpenScheduledTasks = vi.fn();
    render(
      [],
      {
        activeScheduledCount: 1,
        onOpenScheduledTasks,
      },
      ref,
    );

    act(() => {
      expect(ref.current?.focus()).toBe(true);
    });
    const scheduled = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-scheduled-chip"]',
    );
    expect(document.activeElement).toBe(scheduled);

    act(() => {
      scheduled?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowRight',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(document.activeElement).toBe(scheduled);
  });

  // 【補足】開いている一覧のチップをもう一度クリックすると閉じる（トグル）ことを確認する。
  // ブラウザによってはクリックの途中で、フォーカス中の行から relatedTarget: null の blur（focusout）が発生し、
  // 「フォーカスが外へ出た」と誤判定して先に閉じてしまい、その後の click で再び開く、という不具合になり得る。それを再現している。
  it('collapses an expanded multi-task chip when clicked again, even if blur fires with null relatedTarget', () => {
    render([shell('shell-1'), shell('shell-2')]);
    const chip = chips()[0];

    act(() => chip.click());
    expect(chip.getAttribute('aria-expanded')).toBe('true');
    const firstRow = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-list"] button',
    );
    expect(firstRow).not.toBeNull();
    expect(document.activeElement).toBe(firstRow);

    // Simulate macOS/Safari/Firefox button click where pressing the chip
    // fires pointerdown, then blurs the focused row with relatedTarget: null
    // before click runs.
    // 日本語
    // macOS の Safari / Firefox でのボタンクリックを再現する: チップを押すと pointerdown が発生し、
    // click が実行される前に、フォーカス中の行が relatedTarget: null で blur される。
    act(() => {
      chip.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      const mousedown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
      });
      chip.dispatchEvent(mousedown);
      expect(mousedown.defaultPrevented).toBe(true);
      firstRow!.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: null }),
      );
      chip.dispatchEvent(new Event('pointerup', { bubbles: true }));
      chip.click();
    });

    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();
    expect(chip.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(chip);
  });

  // 【補足】一覧の中のフォーカスできない部分（見出し）を押して null の blur が起きても一覧は閉じず、
  // 内側での押下が終わった後の外側クリックではちゃんと閉じることを確認する。
  it('keeps the expanded list open when pressing a non-focusable part of the list', () => {
    render([workflow('wf-1'), workflow('wf-2')]);
    const chip = chips()[0];

    act(() => chip.click());
    const list = container.querySelector('[data-testid="composer-task-list"]')!;
    const firstRow = list.querySelector<HTMLButtonElement>('button')!;
    const title = list.firstElementChild as HTMLElement;

    act(() => {
      title.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      const mousedown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
      });
      title.dispatchEvent(mousedown);
      expect(mousedown.defaultPrevented).toBe(true);
      firstRow.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: null }),
      );
      title.dispatchEvent(new Event('pointerup', { bubbles: true }));
    });
    expect(list.isConnected).toBe(true);

    // Outside click still closes after the inside pointer interaction ends. （内側でのポインター操作が終わった後なら、外側クリックで閉じる。）
    act(() => {
      outsideInput.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();
  });

  // 【補足】押下からクリックまでの間に、定期取得でタスク一覧が更新（全オブジェクトが新しくなる）されても、
  // 内側の押下中という判定が保たれ、null の blur で閉じないこと、その後のクリックで正しく閉じることを確認する。
  it('keeps an inside pointer gesture protected when running tasks refresh between down and click', () => {
    render([workflow('wf-1'), workflow('wf-2', 'paused')]);
    const chip = chips()[0];

    act(() => chip.click());
    const firstRow = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-open"]',
    )!;
    expect(document.activeElement).toBe(firstRow);

    act(() => {
      chip.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      const mousedown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
      });
      chip.dispatchEvent(mousedown);
      expect(mousedown.defaultPrevented).toBe(true);
    });
    // A periodic tasks snapshot replaces all task objects and the open group
    // identity while the pointer is down (the real poll cadence is 3000ms).
    // 日本語
    // 定期的なタスクのスナップショットにより、ポインターを押している間に全タスクオブジェクトと開いているグループの
    // 識別子が置き換わる（実際のポーリング間隔は 3000ms）。
    render([workflow('wf-1'), workflow('wf-2', 'paused')]);

    act(() => {
      firstRow.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: null }),
      );
    });
    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).not.toBeNull();
    act(() => {
      chip.dispatchEvent(new Event('pointerup', { bubbles: true }));
      chip.click();
    });

    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();
    expect(chip.getAttribute('aria-expanded')).toBe('false');
  });

  // 【補足】内側を押している最中でも、フォーカスが実際に外側の要素へ移ったら一覧を閉じ、指を離した後もフォーカスを奪わないことを確認する。
  it('closes when keyboard focus leaves while an inside pointer is held', () => {
    render([workflow('wf-1'), workflow('wf-2', 'paused')]);
    const chip = chips()[0];

    act(() => chip.click());
    const firstRow = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-open"]',
    )!;
    act(() => {
      firstRow.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    act(() => {
      outsideInput.focus();
    });
    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();

    act(() => {
      document.dispatchEvent(new Event('pointerup', { bubbles: true }));
    });
    expect(document.activeElement).toBe(outsideInput);
  });

  // 【補足】内側を押している最中でも、ウィンドウ自体がフォーカスを失ったら（別アプリへ切り替えなど）一覧を閉じることを確認する。
  it('closes on window blur even while an inside pointer is held', () => {
    render([workflow('wf-1'), workflow('wf-2', 'paused')]);
    const chip = chips()[0];

    act(() => chip.click());
    const firstRow = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-open"]',
    )!;
    act(() => {
      firstRow.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      window.dispatchEvent(new Event('blur'));
    });

    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();
  });

  // 【補足】押下中に null の blur が起きても一覧は開いたままにし、指を離した時点でフォーカスが外側（body）にあれば閉じることを確認する。
  it('keeps the gesture open through a null blur, then closes it on release if focus is outside', () => {
    render([workflow('wf-1'), workflow('wf-2', 'paused')]);
    const chip = chips()[0];
    act(() => chip.click());
    const firstRow = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-open"]',
    )!;
    expect(document.activeElement).toBe(firstRow);

    act(() => {
      firstRow.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      firstRow.blur();
    });
    expect(document.activeElement).toBe(document.body);
    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).not.toBeNull();

    act(() => {
      document.dispatchEvent(new Event('pointerup', { bubbles: true }));
    });
    expect(
      container.querySelector('[data-testid="composer-task-list"]'),
    ).toBeNull();
  });

  // 【補足】onSelectTask の第 2 引数: 1 件のチップを直接押したときは true（トグル = 開いていれば閉じる）、
  // 一覧の行から選んだときは引数なし（常に開く）であることを確認する。
  it('marks direct chip activation as toggle but forwards list-row selection without toggle', () => {
    const first = shell('shell-first');
    const second = shell('shell-second');
    const onSelectTask = vi.fn();
    render([first, second], { onSelectTask });
    act(() => chips()[0].click());
    const row = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-open"]',
    )!;
    act(() => row.click());
    expect(onSelectTask.mock.calls).toEqual([[first]]);

    const single = shell('shell-single');
    onSelectTask.mockClear();
    render([single], { onSelectTask });
    act(() => chips()[0].click());
    expect(onSelectTask.mock.calls).toEqual([[single, true]]);
  });

  // 【補足】isTaskOpen（そのタスクの画面が開いているか）に応じて 1 件のチップの aria-expanded が切り替わること、
  // 繰り返しクリックしてもその都度 onSelectTask に転送されることを確認する。
  it('reflects single-task open state in aria-expanded and forwards repeat clicks', () => {
    const task = shell('shell-1');
    let open = false;
    const onSelectTask = vi.fn(() => {
      open = !open;
    });
    const isTaskOpen = (candidate: ComposerChipTask) =>
      open && candidate.kind === 'shell' && candidate.id === task.id;

    render([task], { onSelectTask, isTaskOpen });
    expect(chips()[0].getAttribute('aria-expanded')).toBe('false');

    act(() => chips()[0].click());
    render([task], { onSelectTask, isTaskOpen });
    expect(onSelectTask).toHaveBeenCalledTimes(1);
    expect(chips()[0].getAttribute('aria-expanded')).toBe('true');

    act(() => chips()[0].click());
    render([task], { onSelectTask, isTaskOpen });
    expect(onSelectTask).toHaveBeenCalledTimes(2);
    expect(chips()[0].getAttribute('aria-expanded')).toBe('false');
  });
});
