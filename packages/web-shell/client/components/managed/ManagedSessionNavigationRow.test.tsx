// @vitest-environment jsdom

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { ManagedSessionNavigationRow } from './ManagedSessionNavigationRow';

// 【補足】このファイルの役割: マネージドモードのセッション一覧（サイドバー等）の 1 行を表す
// ManagedSessionNavigationRow.tsx のテスト。行のクリック/Enter/Space でセッションを開くこと、
// 行内のアクションボタン操作が行の選択に伝播しないこと、ホバーで詳細ポップオーバー（作成日時・
// ワークスペース・状態・worktree 情報・セッション ID のコピー）をホストのポータルに表示することを検証する。
// 呼び出し元は ManagedWorkspaceNavigation.tsx と ManagedSessionsPage.tsx。
describe('Managed session navigation row', () => {
  let container: HTMLDivElement;
  let portal: HTMLDivElement;
  let root: Root;
  let props: ComponentProps<typeof ManagedSessionNavigationRow>;

  // 【補足】ホバー表示の遅延をテストで制御するためフェイクタイマーを使う。props は各テストで書き換えられる既定値。
  // ComponentProps<typeof X> はコンポーネント X のプロップ型を取り出す React の型ユーティリティ。
  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);
    props = {
      session: {
        sessionId: 'session-one',
        title: 'Task one',
        workspace: { workspaceId: 'workspace-one', cwdRelative: 'src' },
        phase: 'completed',
        createdAt: Date.parse('2026-10-16T08:00:00Z'),
        admittedAt: Date.parse('2026-10-16T08:00:00Z'),
        updatedAt: Date.parse('2026-10-16T08:30:00Z'),
        runtimeReady: true,
        runtimeState: 'ready',
        capabilities: { canSend: true, canCancel: false },
      },
      active: true,
      workspaceLabel: 'Project',
      onSelect: vi.fn(),
    };
  });

  // 【補足】テストで追加した navigator.clipboard を削除し、実タイマーに戻す。
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    portal.remove();
    Reflect.deleteProperty(navigator, 'clipboard');
    vi.useRealTimers();
  });

  async function render() {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSessionNavigationRow {...props} />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      ),
    );
  }

  function row() {
    return container.querySelector<HTMLElement>('[role="button"]')!;
  }

  // 【補足】行に pointerover を発火させ、ホバー表示の遅延（300ms）分だけフェイクタイマーを進める。
  async function hover() {
    await act(async () => {
      row().dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
  }

  // 【補足】行内アクションボタンのクリック/Enter は onSelect を呼ばず（イベント伝播の遮断）、
  // 行自体のクリック・Enter・Space ではそれぞれ onSelect が呼ばれる（計 3 回）こと、
  // アクティブ行に aria-current="page" が付くことを検証。
  it('keeps mouse and keyboard actions independent from opening the session', async () => {
    const action = vi.fn();
    props.actions = <button onClick={action}>Action</button>;
    await render();
    await act(async () => {
      container.querySelector('button')!.click();
      container
        .querySelector('button')!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
    });
    expect(action).toHaveBeenCalledOnce();
    expect(props.onSelect).not.toHaveBeenCalled();
    expect(row().getAttribute('aria-current')).toBe('page');
    await act(async () => {
      row().click();
      for (const key of ['Enter', ' ']) {
        row().dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true }),
        );
      }
    });
    expect(props.onSelect).toHaveBeenCalledTimes(3);
  });

  // 【補足】worktree 情報は行には表示せずホバー詳細にだけ表示すること、詳細の内容（タイトル・日付・
  // ワークスペース / サブディレクトリ・状態・worktree・ベースコミット先頭 12 文字）と、
  // ID コピーボタンが clipboard.writeText を呼びつつ行の選択は起こさないことを検証。
  it('shows available Managed metadata in the host portal and copies its ID', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    props.session.worktree = {
      id: 'worktree-a',
      sessionId: 'session-one',
      workspaceId: 'workspace-one',
      state: 'ready',
      branch: 'worktree-managed-a',
      baseCommit: 'a'.repeat(40),
      cwdRelative: '.qwen-managed-worktrees/a',
      operationId: 'operation-a',
      revision: 1,
    };
    await render();
    expect(container.textContent).not.toContain('worktree-managed-a');
    expect(container.querySelector('[class*="sessionGitIcon"]')).toBeNull();
    await hover();
    const details = portal.querySelector('[role="dialog"]')!;
    expect(details.textContent).toContain('Task one');
    expect(details.textContent).toContain('2026-10-16');
    expect(details.textContent).toContain('Project / src');
    expect(details.textContent).toContain('Completed');
    expect(details.textContent).not.toContain('clients');
    expect(details.textContent).toContain('Worktree ready');
    expect(details.textContent).toContain('worktree-managed-a');
    expect(details.textContent).toContain('Base commit: aaaaaaaaaaaa');
    await act(async () =>
      details
        .querySelector<HTMLButtonElement>('[data-web-shell-session-id-copy]')!
        .click(),
    );
    expect(writeText).toHaveBeenCalledWith('session-one');
    expect(props.onSelect).not.toHaveBeenCalled();
  });

  // 【補足】ワークスペース未割り当てでライフサイクルが closed のセッションでは、フェーズ（Completed）より
  // ライフサイクル状態（Closed）を優先し、「No workspace」と表示することを検証。
  it('shows the lifecycle state and no-workspace label for an unbound session', async () => {
    props.session = {
      ...props.session,
      workspace: undefined,
      lifecycleStatus: 'closed',
    };
    await render();
    await hover();
    const details = portal.querySelector('[role="dialog"]')!;
    expect(details.textContent).toContain('Closed');
    expect(details.textContent).toContain('No workspace');
    expect(details.textContent).not.toContain('Completed');
    expect(details.textContent).not.toContain('clients');
  });
});
