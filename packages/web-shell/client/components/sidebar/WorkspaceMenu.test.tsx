// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReactNode } from 'react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import {
  WorkspaceMenu,
  hasWorkspaceMenuActions,
  type WorkspaceMenuActions,
} from './WorkspaceMenu';

// 【補足】このファイルの役割: WorkspaceMenu.tsx（サイドバーのワークスペース見出しにある「…」ボタンから開く
// 操作メニュー。Radix UI の DropdownMenu を使用）の単体テスト。actions に渡された操作だけが決まった順序で
// 並ぶこと、選択時のコールバック呼び出し、開閉状態の通知、管理（MCP/Skills 等）グループの表示を検証する。
// 呼び出し元は WorkspaceSection.tsx（ワークスペースごとのセクション見出し）。
//
// 【補足】jsdom には PointerEvent やポインターキャプチャ関連 API、scrollIntoView が実装されていないが、
// Radix UI はこれらを呼ぶ。存在しない場合だけ何もしないダミー（ポリフィル）を入れて、テスト中に例外が出ないようにする。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}
if (!Element.prototype.setPointerCapture) {
  Element.prototype.setPointerCapture = () => {};
}
if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture = () => {};
}
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// 【補足】テスト用のワークスペース（信頼済み・削除可能）。
const workspace: DaemonWorkspaceCapability = {
  id: 'ws-api',
  cwd: '/tmp/qwen-api-service',
  primary: false,
  trusted: true,
  removable: true,
};

let root: Root;
let container: HTMLDivElement;

// 【補足】各テストごとに新しいコンテナと React ルートを用意し、終了時に片付ける。
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

// 【補足】英語の I18nProvider で包んで描画する（メニュー項目のラベルを英語で検証するため）。
async function render(node: ReactNode): Promise<void> {
  await act(async () => {
    root.render(<I18nProvider language="en">{node}</I18nProvider>);
  });
}

// 【補足】実際のマウスクリックと同じ順序（pointerdown → pointerup → click）でイベントを発火する。
// Radix の DropdownMenu は pointerdown で開くため、click だけでは開かない。
function click(element: HTMLElement): void {
  element.dispatchEvent(
    new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
  );
  element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

// 【補足】「Workspace actions」ボタンを押してメニューを開き、表示されたメニュー項目（role="menuitem"）を返す。
// メニューはポータルで body 直下に描画されるので document.body から探す。
// `await Promise.resolve()` はマイクロタスクを 1 回進めて、開く処理の後続の state 更新を反映させるため。
async function open(): Promise<HTMLElement[]> {
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Workspace actions"]',
  );
  expect(trigger).not.toBeNull();
  await act(async () => {
    click(trigger!);
    await Promise.resolve();
  });
  return Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  );
}

// 【補足】メニュー項目の表示テキストの配列を返す（並び順の比較用）。
function labels(items: HTMLElement[]): string[] {
  return items.map((item) => item.textContent ?? '');
}

describe('WorkspaceMenu', () => {
  // 【補足】操作が 1 つも無ければメニュー自体（トリガーボタンも含めて）描画しないことを確認する。
  it('renders nothing without actions', async () => {
    expect(hasWorkspaceMenuActions({})).toBe(false);
    await render(<WorkspaceMenu workspace={workspace} actions={{}} />);
    expect(container.innerHTML).toBe('');
  });

  // 【補足】メニュー外のクリック（onPointerDownOutside）と、閉じた後のフォーカス復帰（onCloseAutoFocus）の
  // コールバックが Radix のメニューへそのまま渡され、それぞれ 1 回呼ばれてメニューが閉じることを確認する。
  // 呼び出し側（WorkspaceSection.tsx）はこれらで、閉じた後のフォーカス移動などを制御する。
  it('forwards outside-dismissal hooks to the menu content', async () => {
    const onPointerDownOutside = vi.fn();
    const onCloseAutoFocus = vi.fn((event: Event) => event.preventDefault());
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{ copyPath: vi.fn() }}
        onPointerDownOutside={onPointerDownOutside}
        onCloseAutoFocus={onCloseAutoFocus}
      />,
    );
    await open();
    // Radix registers its outside-press listener a macrotask after opening
    // (so the opening click cannot dismiss the menu); wait for it.
    //
    // 日本語
    // Radix はメニューを開いてから 1 マクロタスク後に外側クリックのリスナーを登録する
    // （開くためのクリック自体でメニューが閉じてしまわないように）。その登録を待つ。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await act(async () => {
      document.body.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      await Promise.resolve();
    });
    expect(onPointerDownOutside).toHaveBeenCalledTimes(1);
    // FocusScope dispatches the close-auto-focus event from a macrotask
    // after the content unmounts.
    //
    // 日本語
    // FocusScope は、内容がアンマウントされた後のマクロタスクで close-auto-focus イベントを発火する。
    // 【補足】そのため setTimeout で少し待ってから呼び出し回数を検証している。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(onCloseAutoFocus).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });

  // 【補足】渡した操作だけが固定の順序で並ぶこと、削除項目にはパス付きのアクセシブル名（aria-label）が付くこと、
  // 削除のような危険な操作の前に区切り線（separator）が 1 本入ることを確認する。
  it('lists only the offered actions, in a fixed order', async () => {
    const actions: WorkspaceMenuActions = {
      copyPath: vi.fn(),
      remove: vi.fn(),
    };
    await render(<WorkspaceMenu workspace={workspace} actions={actions} />);
    const items = await open();
    expect(labels(items)).toEqual(['Copy path', 'Remove workspace']);
    expect(items[1]!.getAttribute('aria-label')).toBe(
      'Remove workspace: /tmp/qwen-api-service',
    );
    expect(document.body.querySelectorAll('[role="separator"]').length).toBe(1);
  });

  // 【補足】ローカルで開く操作（フォルダーを開く・ターミナルを開く）が「Copy path」の直後に並び、
  // それぞれ選択すると対応するコールバックが呼ばれることを確認する。
  it('offers the local-open actions after Copy path and dispatches them', async () => {
    const openFolder = vi.fn();
    const openTerminal = vi.fn();
    const actions = {
      copyPath: vi.fn(),
      openFolder,
      openTerminal,
      newSession: vi.fn(),
    };
    await render(<WorkspaceMenu workspace={workspace} actions={actions} />);
    const items = await open();
    expect(labels(items)).toEqual([
      'Copy path',
      'Open folder',
      'Open terminal',
      'New session',
    ]);
    await act(async () => {
      click(items[1]!);
      await Promise.resolve();
    });
    expect(openFolder).toHaveBeenCalledTimes(1);
    // Selecting an item closes the menu; reopen for the next one.
    // （項目を選ぶとメニューが閉じるので、次の項目のために開き直す。）
    const reopened = await open();
    await act(async () => {
      click(reopened[2]!);
      await Promise.resolve();
    });
    expect(openTerminal).toHaveBeenCalledTimes(1);
  });

  // 【補足】「グループ作成」を選ぶとコールバックが呼ばれ、メニューが閉じることを確認する。
  it('opens group creation and closes the menu', async () => {
    const createGroup = vi.fn();
    await render(
      <WorkspaceMenu workspace={workspace} actions={{ createGroup }} />,
    );
    const items = await open();
    expect(labels(items)).toEqual(['Create group']);
    await act(async () => click(items[0]!));
    expect(createGroup).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });

  // 【補足】管理グループ（MCP・Skills・Extensions・Channels・Settings）が表示され、overview（ランタイム概要）が
  // あれば MCP は「接続数/設定数」、Skills は有効数のバッジが付くこと、選んだ管理先（'skills'）が
  // openManagement に渡ることを確認する。'MCP3/4' のようにラベルとバッジの文字が連結して見えるのは textContent のため。
  it('shows the management group with live counts and dispatches its target', async () => {
    const openManagement = vi.fn();
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{ rename: vi.fn(), openManagement, reload: vi.fn() }}
        overview={{
          mcp: {
            initialized: true,
            configured: 4,
            connected: 3,
            failed: 1,
            disabled: 0,
          },
          skills: { initialized: true, total: 12, enabled: 12 },
          fetchedAt: 1,
        }}
      />,
    );
    const items = await open();
    expect(labels(items)).toEqual([
      'Rename…',
      'MCP3/4',
      'Skills12',
      'Extensions',
      'Channels',
      'Settings',
      'Reload runtime',
    ]);
    expect(document.body.textContent).toContain('Manage');
    // The count is part of the item's accessible name, like the chips: the
    // badge span carries no aria-hidden (the icon SVG legitimately does).
    //
    // 日本語
    // 件数はチップと同様に項目のアクセシブル名（スクリーンリーダーが読み上げる名前）の一部になる:
    // バッジの span には aria-hidden が付かない（アイコンの SVG に付くのは正当）。
    expect(items[1]!.querySelector('span[aria-hidden]')).toBeNull();
    expect(items[1]!.textContent).toBe('MCP3/4');
    await act(async () => {
      click(items[2]!);
    });
    expect(openManagement).toHaveBeenCalledWith('skills');
  });

  // 【補足】項目を選ぶと対応する操作が実行され、メニューの開閉状態が onOpenChange(true/false) で通知されることを確認する。
  it('invokes the selected action and reports open state changes', async () => {
    const rename = vi.fn();
    const onOpenChange = vi.fn();
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{ rename, newWorktreeSession: vi.fn() }}
        onOpenChange={onOpenChange}
      />,
    );
    const items = await open();
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    expect(labels(items)).toEqual(['Rename…', 'New worktree session']);
    await act(async () => {
      click(items[0]!);
    });
    expect(rename).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  // 【補足】開いたままコンポーネントがアンマウントされても onOpenChange(false) が通知されることを確認する。
  // これが無いと、親側（WorkspaceSection 等）が「メニューが開いている」状態のまま残ってしまう。
  it('signals close when unmounted while open', async () => {
    const onOpenChange = vi.fn();
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{ copyPath: vi.fn() }}
        onOpenChange={onOpenChange}
      />,
    );
    await open();
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    await act(async () => {
      root.render(<I18nProvider language="en">{null}</I18nProvider>);
    });
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  // 【補足】管理セクションが入れ子のグループにならず、1 段の平坦なグループとして描画されることを確認する。
  it('renders the management section as one flat group', async () => {
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{ copyPath: vi.fn(), openManagement: vi.fn() }}
      />,
    );
    await open();
    expect(
      document.body.querySelectorAll('[role="group"] [role="group"]').length,
    ).toBe(0);
    expect(document.body.textContent).toContain('Manage');
  });

  // 【補足】全操作を渡したとき、ドキュメント化された順序（名前変更 → パス・ローカル操作 → 新規セッション系 →
  // グループ作成 → 管理 → 再読み込み → 削除）で並ぶことを確認する。
  it('keeps the full action set in its documented order', async () => {
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{
          rename: vi.fn(),
          copyPath: vi.fn(),
          openFolder: vi.fn(),
          openTerminal: vi.fn(),
          newSession: vi.fn(),
          newWorktreeSession: vi.fn(),
          createGroup: vi.fn(),
          openManagement: vi.fn(),
          reload: vi.fn(),
          remove: vi.fn(),
        }}
      />,
    );
    const items = await open();
    expect(labels(items)).toEqual([
      'Rename…',
      'Copy path',
      'Open folder',
      'Open terminal',
      'New session',
      'New worktree session',
      'Create group',
      'MCP',
      'Skills',
      'Extensions',
      'Channels',
      'Settings',
      'Reload runtime',
      'Remove workspace',
    ]);
  });

  // 【補足】disabled 指定時はトリガーボタン自体が無効化されることを確認する。
  it('disables the trigger', async () => {
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{ copyPath: vi.fn() }}
        disabled
      />,
    );
    expect(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Workspace actions"]',
      )?.disabled,
    ).toBe(true);
  });

  // 【補足】未信頼（trusted: false）のワークスペースでは「Trust workspace」項目が出て選ぶと trust が呼ばれること、
  // 処理中（trustPending）は「Trusting…」表示になり無効化（data-disabled 属性付き）されることを確認する。
  it('offers Trust workspace when provided and disables it while pending', async () => {
    const trust = vi.fn();
    await render(
      <WorkspaceMenu
        workspace={{ ...workspace, trusted: false }}
        actions={{ trust, remove: vi.fn() }}
      />,
    );
    const items = await open();
    expect(labels(items)).toEqual(['Trust workspace', 'Remove workspace']);

    await act(async () => {
      click(items[0]!);
    });
    expect(trust).toHaveBeenCalledTimes(1);

    await render(
      <WorkspaceMenu
        workspace={{ ...workspace, trusted: false }}
        actions={{ trust, trustPending: true, remove: vi.fn() }}
      />,
    );
    const pendingItems = await open();
    expect(labels(pendingItems)).toEqual(['Trusting…', 'Remove workspace']);
    expect(pendingItems[0]?.getAttribute('data-disabled')).not.toBeNull();
  });

  // 【補足】managementTargets で表示する管理先を絞り込めること、絞り込んだ結果が空なら管理グループ自体が
  // 無くなり、他に操作が無ければ hasWorkspaceMenuActions() が false になることを確認する。
  it('filters management entries by managementTargets and drops an empty group', async () => {
    const openManagement = vi.fn();
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{
          openManagement,
          managementTargets: ['mcp', 'extensions', 'settings'],
        }}
      />,
    );
    const items = await open();
    expect(labels(items)).toEqual(['MCP', 'Extensions', 'Settings']);

    expect(
      hasWorkspaceMenuActions({
        openManagement,
        managementTargets: [],
      }),
    ).toBe(false);
  });

  // 【補足】タッチ操作向け（touchFriendly）で summary を渡すと、メニュー上部にパス・ブランチ・git の変更概要の
  // 見出しが表示され、項目がタッチしやすい高さ（Tailwind の min-h-11 = 44px）になることを確認する。
  it('renders a path and git branch summary header when summary and touchFriendly are provided', async () => {
    await render(
      <WorkspaceMenu
        workspace={workspace}
        actions={{ newSession: vi.fn(), copyPath: vi.fn() }}
        summary={{
          path: '/repo/demo',
          branch: 'feat/touch',
          gitSummary: '2 modified',
        }}
        touchFriendly
      />,
    );
    const items = await open();
    const summary = document.body.querySelector(
      '[data-web-shell-workspace-menu-summary]',
    );
    expect(summary).not.toBeNull();
    expect(summary?.textContent).toContain('/repo/demo');
    expect(summary?.textContent).toContain('feat/touch');
    const gitSummary = summary?.querySelector(
      '[data-web-shell-workspace-menu-git-summary]',
    );
    expect(gitSummary?.textContent).toBe('2 modified');
    expect(gitSummary?.getAttribute('title')).toBe('2 modified');
    expect(items.every((item) => item.className.includes('min-h-11'))).toBe(
      true,
    );
  });
});
