// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedTaskPanel } from './ManagedTaskPanel';
import { task, taskEvent } from './managed-task.test-fixtures';
import type { ManagedTask } from './managed-agent-provider';
import type { useManagedTasks } from './use-managed-tasks';
import type { useManagedTaskCancel } from './use-managed-task-cancel';
import type { ManagedToolResultReader } from './managed-tool-result-types';
import { artifact } from './managed-tool-result.test-fixtures';

// 【補足】このファイルの役割: ManagedTaskPanel.tsx（セッション内のバックグラウンドタスク一覧／詳細パネル。
// 子エージェント・自動化実行・バックグラウンドシェル等）のテスト。呼び出し元は ManagedSessionsPage.tsx。
// 検証の柱は次のとおり:
// 1. 「停止要求済み」と「実際に終了した状態」を混同せず表示すること（キャンセル受理 ≠ タスク終了）
// 2. キャンセルボタンはタスクが actionCapabilities に 'cancel' を持ち、かつホストがキャンセル可能な場合のみ出すこと
// 3. ページング・履歴欠落（history gap）・未知イベント種別の扱い
// 4. 成果物（Artifact）の読み取りが選択中セッションのものに限られること（別セッションのメタデータを拒否）
// タスクのフィクスチャ task は managed-task.test-fixtures.ts の child_agent（running、cancel 可能）。

describe('ManagedTaskPanel', () => {
  let root: Root;
  let container: HTMLDivElement;
  let tasks: ReturnType<typeof useManagedTasks>;
  let cancel: ReturnType<typeof useManagedTaskCancel>;
  let onClose: ReturnType<typeof vi.fn>;
  let restore: ReturnType<typeof vi.fn>;
  let onOpenChild: ReturnType<typeof vi.fn>;
  let waitingSessions: ReadonlySet<string>;
  // 【補足】useManagedTasks / useManagedTaskCancel フックの戻り値を手組みのスタブで置き換える。
  // ReturnType<typeof f> は関数 f の戻り値型を取り出す TypeScript の型ユーティリティ。
  // 既定はタスク 1 件のページで、未選択（一覧表示）状態。
  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    onClose = vi.fn();
    restore = vi.fn();
    onOpenChild = vi.fn();
    waitingSessions = new Set();
    tasks = {
      page: { data: [task], hasMore: false },
      events: [],
      loading: false,
      moreEvents: false,
      historyGap: false,
      hasPrevious: false,
      refresh: vi.fn(),
      apply: vi.fn(),
      select: vi.fn(),
      next: vi.fn(),
      previous: vi.fn(),
      loadMoreEvents: vi.fn(),
      error: undefined,
      selectedId: undefined,
      task: undefined,
    };
    cancel = {
      states: {},
      pendingTaskIds: [],
      submit: vi.fn(),
      resume: vi.fn(),
    };
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });
  // 【補足】パネルを描画（再描画）するヘルパー。wide=false だと狭い画面向けのダイアログ表示になる。
  // canCancel はホストがキャンセル操作をサポートするか、reader は成果物の読み取り API、language は表示言語。
  // 同じ root に再度 render すると props 更新として扱われるので、tasks/cancel を差し替えて状態遷移を再現できる。
  async function render(
    wide = true,
    canCancel = true,
    reader?: ManagedToolResultReader,
    language: 'en' | 'zh-CN' = 'en',
  ) {
    await act(async () =>
      root.render(
        <I18nProvider language={language}>
          <ManagedTaskPanel
            wide={wide}
            tasks={tasks}
            cancel={cancel}
            canCancel={canCancel}
            clientId="client"
            sessionId="s1"
            onClose={onClose}
            restoreFocus={restore}
            reader={reader}
            waitingSessions={waitingSessions}
            onOpenChild={onOpenChild}
          />
        </I18nProvider>,
      ),
    );
  }
  // 【補足】表示テキストが text と完全一致するボタンを取得する（無ければアサーション失敗）。
  function button(text: string): HTMLButtonElement {
    const found = [...document.querySelectorAll('button')].find(
      (item) => item.textContent === text,
    );
    expect(found).toBeDefined();
    return found!;
  }

  // 【補足】stopRequested の子エージェントタスクで、停止要求中メッセージを出しつつ状態は Running のまま
  // （Cancelled にしない）こと、キャンセルボタンを再表示しないこと、アクティブ子エージェント数は
  // 現ページ件数でなく activeChildCount（4）を使うこと、承認待ち・承認モード表示、
  // 「子セッションを表示」で onOpenChild が子セッション ID 付きで呼ばれることを検証。
  it('keeps a stop request separate from termination and uses the full active child count', async () => {
    const child = {
      ...task,
      childSessionId: 'child-1',
      approvalMode: 'auto-edit' as const,
      stopRequested: true,
    };
    tasks.page = { data: [child], hasMore: true, activeChildCount: 4 };
    tasks.task = child;
    tasks.selectedId = child.taskId;
    waitingSessions = new Set(['child-1']);
    await render();
    expect(container.textContent).toContain('Active child Agents: 4');
    expect(container.textContent).toContain('Awaiting approval');
    expect(container.textContent).toContain(
      'Stop requested. Waiting for the task to end.',
    );
    expect(container.textContent).toContain('Approval mode: auto-edit');
    expect(container.textContent).toContain('Running');
    expect(container.textContent).not.toContain('Cancelled');
    expect(
      [...container.querySelectorAll('button')].some(
        (item) => item.textContent === 'Request cancellation',
      ),
    ).toBe(false);
    await act(async () => button('View child Session').click());
    expect(onOpenChild).toHaveBeenCalledWith('child-1');
  });

  // 【補足】タスク種別ごとのラベル（未知の種別は汎用の「Task」）とタスク ID 短縮表示、
  // actionCapabilities に cancel を持つタスク（shell）にだけキャンセルボタンが出ること、
  // 確認後に submit がそのタスクで呼ばれること、次ページ遷移と先頭ページでの「前へ」無効化を検証。
  it('lists every task kind with its label and offers cancel only where the task advertises it', async () => {
    tasks.page = {
      data: [
        {
          ...task,
          kind: 'automation_run',
          taskId: 'task_automation',
          actionCapabilities: [],
        },
        { ...task, kind: 'background_shell', taskId: 'task_shell' },
        {
          ...task,
          kind: 'future_kind' as ManagedTask['kind'],
          taskId: 'task_future',
          actionCapabilities: [],
        },
      ],
      hasMore: true,
      nextCursor: 'next',
    };
    await render();
    expect(container.textContent).toContain('Automation run · automati');
    expect(container.textContent).toContain('Background Shell · shell');
    expect(container.textContent).toContain('Task · future');
    expect(
      [...document.querySelectorAll('button')].filter(
        (item) => item.textContent === 'Request cancellation',
      ),
    ).toHaveLength(1);
    await act(async () => button('Request cancellation').click());
    await act(async () => button('Confirm cancellation').click());
    expect(cancel.submit).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 'task_shell' }),
    );
    await act(async () => button('Next page').click());
    expect(tasks.next).toHaveBeenCalledOnce();
    expect(button('Previous page').disabled).toBe(true);
  });

  // 【補足】ページが空でも hasMore があれば「次ページ」で先へ進めることを検証（空ページで行き止まりにしない）。
  it('keeps navigation on an empty page', async () => {
    tasks.page = { data: [], hasMore: true, nextCursor: 'next' };
    await render();
    expect(container.textContent).toContain('No tasks on this page');
    await act(async () => button('Next page').click());
    expect(tasks.next).toHaveBeenCalledOnce();
  });

  // 【補足】キャンセルは 2 段階（要求 → インライン確認）で、確認前は submit されないこと。
  // その後キャンセル受理（status: 'stopping'）状態に差し替えて再描画し、タスク自体はまだ Running と
  // 表示され Cancelled にならないことを検証（受理とタスク終了は別物）。
  it('requires inline confirmation and keeps accepted cancellation distinct from task settlement', async () => {
    await render();
    await act(async () => button('Request cancellation').click());
    expect(cancel.submit).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Stopping takes time');
    await act(async () => button('Confirm cancellation').click());
    expect(cancel.submit).toHaveBeenCalledWith(task);
    cancel = {
      ...cancel,
      pendingTaskIds: [task.taskId],
      states: { [task.taskId]: { status: 'stopping', busy: false } },
    };
    await render();
    expect(container.textContent).toContain(
      'Stop requested. Waiting for the task to end.',
    );
    expect(container.textContent).toContain('Running');
    expect(container.textContent).not.toContain('Cancelled');
    expect(
      [...document.querySelectorAll('button')].some(
        (item) => item.textContent === 'Request cancellation',
      ),
    ).toBe(false);
  });

  // 【補足】詳細表示で、タスク本体の state（completed）を正として表示すること、履歴欠落の注記、
  // 成果物が無い旨の表示、未知のイベント種別（'future'）のペイロードを描画しないこと（安全側）、
  // 「さらに読み込む」で loadMoreEvents が呼ばれることを検証。
  it('shows authoritative state, history gap and missing artifacts without rendering unknown event payloads', async () => {
    tasks = {
      ...tasks,
      selectedId: task.taskId,
      task: {
        ...task,
        state: 'completed',
        settledAt: 5,
        actionCapabilities: [],
      },
      historyGap: true,
      events: [
        taskEvent('e1'),
        { ...taskEvent('e2', 'future'), text: 'opaque future payload' },
      ],
      moreEvents: true,
    };
    await render();
    expect(container.textContent).toContain('Completed');
    expect(container.textContent).toContain('earlier events expired');
    expect(container.textContent).toContain(
      'has not provided viewable Artifacts',
    );
    expect(container.textContent).not.toContain('opaque future payload');
    await act(async () => button('Load more').click());
    expect(tasks.loadMoreEvents).toHaveBeenCalledOnce();
  });

  // 【補足】一覧のスクロール位置（144）を記録 → 詳細へ遷移 → 「タスク一覧に戻る」で select() を引数なしで
  // 呼ぶ（選択解除）→ 一覧再描画後にスクロール位置が復元されることを検証。
  it('retains list scroll when returning from detail', async () => {
    await render();
    const list = container.querySelector(
      '[data-managed-task-panel] .overflow-y-auto',
    ) as HTMLDivElement;
    list.scrollTop = 144;
    await act(async () =>
      list.dispatchEvent(new Event('scroll', { bubbles: true })),
    );
    tasks = { ...tasks, selectedId: task.taskId, task };
    await render();
    await act(async () => button('Back to tasks').click());
    expect(tasks.select).toHaveBeenCalledWith();
    tasks = { ...tasks, selectedId: undefined, task: undefined };
    await render();
    expect(
      (
        container.querySelector(
          '[data-managed-task-panel] .overflow-y-auto',
        ) as HTMLDivElement
      ).scrollTop,
    ).toBe(144);
  });

  // 【補足】ホストがキャンセル可能（canCancel=true）でも、タスク側が cancel 能力を広告していなければ
  // キャンセルボタンを出さないことを検証。
  it('requires the task cancel action even when the host supports cancellation', async () => {
    tasks.page.data = [{ ...task, actionCapabilities: [] }];
    await render();
    expect(container.textContent).not.toContain('Request cancellation');
    expect(cancel.submit).not.toHaveBeenCalled();
  });

  // 【補足】日時がブラウザ既定ではなくパネルの表示言語（zh-CN）のロケールで整形されることを検証。
  it('formats timestamps in the panel language', async () => {
    await render(true, true, undefined, 'zh-CN');
    expect(container.textContent).toContain(
      new Date(task.createdAt).toLocaleString('zh-CN'),
    );
    expect(container.textContent).not.toContain(
      new Date(task.createdAt).toLocaleString('en'),
    );
  });

  // 【補足】クライアント識別のないホスト（canCancel=false）では閲覧のみ可能でキャンセルは出ないこと、
  // 閉じるボタンで onClose とフォーカス復元（restoreFocus）が呼ばれることを検証。
  it('offers reads without cancellation in an identity-less host', async () => {
    await render(true, false);
    expect(container.textContent).toContain('Child Agent');
    expect(container.textContent).not.toContain('Request cancellation');
    await act(async () => button('Close tasks').click());
    expect(onClose).toHaveBeenCalledOnce();
    expect(restore).toHaveBeenCalledOnce();
  });

  // 【補足】タスクの成果物をクリックすると getArtifact をセッション s1・clientId 付きで呼ぶこと。
  // 返ってきたメタデータの session_id が別セッションなら内容（readRange）を読まずにエラー（role="alert"）を
  // 出し、同一セッションなら内容 'hello' を表示することを検証（セッション越境の情報漏えい防止）。
  // どちらの場合も listArtifacts（一覧取得）は使わず、参照された ID だけを読むことも確認する。
  it.each([false, true])(
    'reads only the selected public task Artifact and rejects cross-Session metadata=%s',
    async (wrongSession) => {
      tasks = {
        ...tasks,
        selectedId: task.taskId,
        task: { ...task, artifactRefs: [artifact.id] },
      };
      const reader: ManagedToolResultReader = {
        canDownload: false,
        listArtifacts: vi.fn(),
        getResult: vi.fn(),
        downloadArtifact: vi.fn(),
        getArtifact: vi.fn().mockResolvedValue({
          artifact: {
            ...artifact,
            session_id: wrongSession ? 'other-session' : 's1',
          },
          access: { can_read_content: true },
        }),
        readRange: vi.fn().mockResolvedValue(new TextEncoder().encode('hello')),
      };
      await render(true, true, reader);
      await act(async () => button(artifact.id).click());
      expect(reader.getArtifact).toHaveBeenCalledWith(
        's1',
        artifact.id,
        expect.objectContaining({ clientId: 'client' }),
      );
      if (wrongSession) {
        expect(reader.readRange).not.toHaveBeenCalled();
        expect(container.textContent).not.toContain('hello');
        expect(container.querySelector('[role="alert"]')).not.toBeNull();
      } else expect(container.textContent).toContain('hello');
      expect(reader.listArtifacts).not.toHaveBeenCalled();
    },
  );

  // 【補足】狭い表示（wide=false）では共有の Dialog コンポーネント（role="dialog"）で描画され、
  // アンマウント（ダイアログが閉じる）後に非同期でフォーカス復元が 1 回呼ばれることを検証。
  // 10ms 待つのは Dialog のクローズ処理後のフォーカス復元を待つため【推測】。
  // 最後に root を作り直すのは afterEach の unmount が二重実行にならないようにするため。
  it('uses the shared Dialog and restores focus when its narrow panel closes', async () => {
    await render(false);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(
      document.querySelector('[data-managed-task-panel="dialog"]'),
    ).not.toBeNull();
    await act(async () => root.unmount());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    root = createRoot(container);
    expect(restore).toHaveBeenCalledOnce();
  });
});
