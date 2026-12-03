// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { SessionGroupSection } from './SessionGroupSection';

// 【補足】このファイルの役割: SessionGroupSection.tsx（サイドバーでセッションをグループごとに
// 折りたたみ表示する共通セクション）のテスト。
// 見出しアイコンの差し替え、「さらに表示（Show N more）」による段階的展開、件数制限の無効化、
// タッチ端末向けの操作メニュー（名前変更/削除）とその開閉通知を検証する。
// 呼び出し元は WebShellSidebar.tsx / WorkspaceSection.tsx / ActivityDateSessions.tsx。

// 【補足】React に act() を使うテスト環境であることを知らせるフラグ（未設定だと警告が出る）。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

describe('SessionGroupSection', () => {
  // 【補足】icon を渡すと（例: スケジュールタスク由来のグループ）、通常の色ドットの代わりにそのアイコンを表示すること。
  it('renders a supplied source icon instead of a color dot', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionGroupSection
            id="scheduled-task:task-1"
            label="Review PRs"
            count={1}
            expanded
            icon={<svg data-testid="scheduled-task-icon" />}
            onToggle={() => {}}
          >
            <div>Run 1</div>
          </SessionGroupSection>
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-testid="scheduled-task-icon"]'),
    ).not.toBeNull();
    expect(container.querySelector('[class*="sessionGroupDot"]')).toBeNull();
    act(() => root.unmount());
    container.remove();
  });

  // 【補足】16 件のセッションがある場合の段階的展開を検証する。手順:
  // 1. 初期表示は先頭 5 件（Session 1〜5）だけ、ボタンは「Show 10 more」
  // 2. 押すと 10 件増えて 15 件表示、残り 1 件なので「Show 1 more」
  // 3. もう一度押すと全 16 件表示となり、ボタンは消える
  // 4. いったん折りたたんで（expanded=false）再展開すると、初期の 5 件表示に戻る
  // 大量のセッションでサイドバーが長くなりすぎるのを防ぐための仕様。
  it('expands ten sessions at a time and resets after collapsing', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (expanded: boolean) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionGroupSection
              id="group"
              label="Group"
              count={16}
              expanded={expanded}
              onToggle={() => {}}
            >
              {Array.from({ length: 16 }, (_, index) => (
                <div key={index}>Session {index + 1}</div>
              ))}
            </SessionGroupSection>
          </I18nProvider>,
        );
      });
    };
    // 【補足】「Show 数字 more」という文言のボタンを探す。見つからなければ undefined。
    const expandButton = () =>
      Array.from(container.querySelectorAll('button')).find((button) =>
        /^Show \d+ more$/.test(button.textContent ?? ''),
      );

    render(true);
    expect(container.textContent).toContain('Session 5');
    expect(container.textContent).not.toContain('Session 6');
    expect(expandButton()?.textContent).toBe('Show 10 more');
    act(() => expandButton()?.click());
    expect(container.textContent).toContain('Session 15');
    expect(container.textContent).not.toContain('Session 16');
    expect(expandButton()?.textContent).toBe('Show 1 more');
    act(() => expandButton()?.click());
    expect(container.textContent).toContain('Session 16');
    expect(expandButton()).toBeUndefined();

    render(false);
    render(true);
    expect(container.textContent).not.toContain('Session 6');
    expect(expandButton()?.textContent).toBe('Show 10 more');

    act(() => root.unmount());
    container.remove();
  });

  // 【補足】limitSessions={false} を指定すると件数制限を行わず、全件を表示して「さらに表示」ボタンも出さないこと。
  it('shows every session when preview limiting is disabled', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionGroupSection
            id="group"
            label="Group"
            count={6}
            expanded
            limitSessions={false}
            onToggle={() => {}}
          >
            {Array.from({ length: 6 }, (_, index) => (
              <div key={index}>Session {index + 1}</div>
            ))}
          </SessionGroupSection>
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('Session 6');
    expect(container.textContent).not.toMatch(/Show \d+ more/);
    act(() => root.unmount());
    container.remove();
  });

  // 【補足】タッチ端末（isTouchActions）ではホバーで出る個別ボタンの代わりに、常時表示の「…」メニューボタンを 1 つだけ出し、
  // その中に「名前変更」「削除」が並ぶこと、名前変更を選ぶと onRename が呼ばれることを確認する。
  // メニューは Radix UI の DropdownMenu で、pointerdown → click の順に発火しないと開かないため両方を送っている。
  // メニュー項目はポータル（portal）経由で body 直下に描画されるので document.body から探している。
  it('renders a single always-visible overflow menu for rename/delete on touch', async () => {
    const onRename = vi.fn();
    const onDelete = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionGroupSection
            id="group-touch"
            label="Sprint"
            count={1}
            expanded
            isTouchActions
            onToggle={() => {}}
            onRename={onRename}
            onDelete={onDelete}
            renameLabel="Rename group"
            deleteLabel="Delete group"
          >
            <div>Session 1</div>
          </SessionGroupSection>
        </I18nProvider>,
      );
    });

    const actionsWrapper = container.querySelector(
      '[data-touch-actions="true"]',
    );
    expect(actionsWrapper).not.toBeNull();
    const triggers = actionsWrapper!.querySelectorAll('button');
    expect(triggers).toHaveLength(1);

    await act(async () => {
      triggers[0]!.dispatchEvent(
        new MouseEvent('pointerdown', {
          bubbles: true,
          button: 0,
          ctrlKey: false,
        }),
      );
      triggers[0]!.click();
      await Promise.resolve();
    });

    const menuItems = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    );
    expect(menuItems.map((el) => el.textContent?.trim())).toEqual([
      'Rename group',
      'Delete group',
    ]);
    act(() => {
      menuItems[0]!.click();
    });
    expect(onRename).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
    container.remove();
  });

  // 【補足】タッチ用メニューを開いた状態で isTouchActions が false に切り替わる（例: 画面幅やポインター種別の変化）と、
  // メニュー要素自体が消えるため、親へ「閉じた」（onMenuOpenChange(false)）を通知すること。
  // 通知が無いと、親側が「メニューが開いている」と思い込んだままになり、行のハイライト等が残ってしまう。
  it('reports menu close when isTouchActions flips false while the touch group menu is open', async () => {
    const onMenuOpenChange = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const renderGroup = (isTouchActions: boolean) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionGroupSection
              id="group-flip"
              label="Sprint"
              count={1}
              expanded
              isTouchActions={isTouchActions}
              onToggle={() => {}}
              onRename={() => {}}
              onDelete={() => {}}
              onMenuOpenChange={onMenuOpenChange}
            >
              <div>Session 1</div>
            </SessionGroupSection>
          </I18nProvider>,
        );
      });
    };

    renderGroup(true);
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-touch-actions="true"] button',
    )!;
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', {
          bubbles: true,
          button: 0,
          ctrlKey: false,
        }),
      );
      trigger.click();
      await Promise.resolve();
    });
    expect(onMenuOpenChange).toHaveBeenLastCalledWith(true);

    renderGroup(false);
    expect(onMenuOpenChange).toHaveBeenLastCalledWith(false);

    act(() => root.unmount());
    container.remove();
  });
});
