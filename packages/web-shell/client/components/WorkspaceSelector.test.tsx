// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { WorkspaceSelector } from './WorkspaceSelector';

// 【補足】このファイルの役割: 送信先ワークスペースを選ぶドロップダウン WorkspaceSelector
// （client/components/WorkspaceSelector.tsx、ChatEditor.tsx や App.tsx から使われる）の単体テスト。
// - 選択肢が 1 つしか無いときは非表示、ワークスペース無し（standalone）や作成機能があれば表示
// - 未信頼ワークスペースの無効化、新規作成サブメニュー
// - 複数ホストのグループ表示と、別ホストのワークスペース選択時のルーティング
// - トリガーのツールチップとメニュー開閉の相互作用、メニューの表示位置
// Radix の DropdownMenu はマウスの pointerdown（button: 0）で開くため、click ではなく pointerdown を送っている。

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
});

// 【補足】既定では「信頼済みの主ワークスペース」と「未信頼のワークスペース」の 2 件、
// ゼロから作成・既存フォルダ利用の両機能ありで描画する。overrides で任意の props を上書きできる。
// `Partial<React.ComponentProps<typeof WorkspaceSelector>>` はコンポーネントの props 型を取り出し、全項目を省略可能にした型。
function renderSelector(
  overrides: Partial<React.ComponentProps<typeof WorkspaceSelector>> = {},
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <I18nProvider language="en">
        <WorkspaceSelector
          workspaces={[
            {
              id: 'primary',
              cwd: '/primary',
              label: 'primary',
              primary: true,
              trusted: true,
            },
            {
              id: 'locked',
              cwd: '/locked',
              label: 'locked',
              primary: false,
              trusted: false,
            },
          ]}
          scratchSupported
          existingFolderSupported
          onSelectWorkspace={vi.fn()}
          onCreateScratch={vi.fn()}
          onOpenExistingFolder={vi.fn()}
          {...overrides}
        />
      </I18nProvider>,
    );
  });
  return container;
}

describe('WorkspaceSelector', () => {
  // 【補足】ワークスペースが 1 つだけで作成機能も無いなら、選ぶ意味が無いのでトリガー自体を描画しないこと。
  it('hides for a single workspace without creation capabilities', () => {
    const element = renderSelector({
      workspaces: [
        {
          id: 'primary',
          cwd: '/primary',
          label: 'primary',
          primary: true,
          trusted: true,
        },
      ],
      scratchSupported: false,
      existingFolderSupported: false,
    });
    expect(element.querySelector('button')).toBeNull();
  });

  // 【補足】alwaysVisible 指定時は、主ワークスペースでない唯一の管理ワークスペースでもメニューに出し、
  // 明示的に選択すると onSelectWorkspace にその ID が 1 回だけ渡ることを検証（主ワークスペースへの暗黙の代替をしない）。
  it('allows explicit selection of a sole Managed Workspace without a primary fallback', async () => {
    const onSelectWorkspace = vi.fn();
    const element = renderSelector({
      workspaces: [
        { id: 'ws-a', cwd: 'ws-a', label: 'A', primary: false, trusted: true },
      ],
      scratchSupported: false,
      existingFolderSupported: false,
      alwaysVisible: true,
      onSelectWorkspace,
    });
    await act(async () => {
      element
        .querySelector('button')!
        .dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
    });
    const option = document.querySelector<HTMLElement>(
      '[role="menuitemradio"]',
    )!;
    expect(option.textContent).toContain('A');
    await act(async () => option.click());
    expect(onSelectWorkspace).toHaveBeenCalledExactlyOnceWith('ws-a');
  });

  // 【補足】ワークスペース ID が内部の「ワークスペース無し」の番兵値（sentinel）'__standalone__' と偶然同じでも、
  // standalone 機能が無効なら通常のワークスペースとして扱い、その ID で選択されることを検証。
  // ID はサーバーが決める不透明（opaque）な値なので、特別扱いしてはいけないため。
  it('selects an opaque Workspace ID matching the disabled standalone sentinel', async () => {
    const onSelectWorkspace = vi.fn();
    const element = renderSelector({
      workspaces: [
        {
          id: '__standalone__',
          cwd: '__standalone__',
          label: 'Managed workspace',
          primary: false,
          trusted: true,
        },
      ],
      scratchSupported: false,
      existingFolderSupported: false,
      alwaysVisible: true,
      onSelectWorkspace,
    });
    await act(async () => {
      element
        .querySelector('button')!
        .dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
    });
    const option = document.querySelector<HTMLElement>(
      '[role="menuitemradio"]',
    )!;
    expect(option.textContent).toContain('Managed workspace');
    await act(async () => option.click());
    expect(onSelectWorkspace).toHaveBeenCalledExactlyOnceWith('__standalone__');
  });

  // 【補足】作成機能があれば「New workspace」サブメニュー（右矢印キーで開く）に 2 つの作成方法が並び、
  // 未信頼のワークスペースは「untrusted」表示付きで無効化（data-disabled）されることを検証。
  // 未信頼ワークスペースはデーモン側でも拒否されるため、UI でも選べないようにして表示と認可を一致させる。
  it('gates creation actions and disables untrusted workspaces', async () => {
    const onCreateScratch = vi.fn();
    const element = renderSelector({ onCreateScratch });
    const trigger = element.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    expect(document.body.textContent).toContain('New workspace');
    expect(document.body.textContent).toContain('untrusted');
    const newWorkspace = document.querySelector(
      '[data-slot="dropdown-menu-sub-trigger"]',
    )!;
    await act(async () => {
      newWorkspace.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    expect(document.body.textContent).toContain('Start from scratch');
    expect(document.body.textContent).toContain('Use an existing folder');
    const locked = [
      ...document.querySelectorAll('[role="menuitemradio"]'),
    ].find((entry) => entry.textContent?.includes('locked'));
    expect(locked?.getAttribute('data-disabled')).not.toBeNull();
  });

  // 【補足】standalone（ワークスペース無し）がサポートされていれば、ワークスペースが 1 つでもセレクターを表示し、
  // 「No workspace」を選ぶと onSelectStandalone が 1 回呼ばれ、フォーカスがトリガーへ戻らないことを検証。
  it('offers the projectless target and reports selecting it', async () => {
    const onSelectStandalone = vi.fn();
    const element = renderSelector({
      workspaces: [
        {
          id: 'primary',
          cwd: '/primary',
          label: 'primary',
          primary: true,
          trusted: true,
        },
      ],
      scratchSupported: false,
      existingFolderSupported: false,
      standaloneSupported: true,
      onSelectStandalone,
    });
    // A single workspace hides the selector unless the projectless target
    // gives it a second choice.
    // ワークスペースが 1 つだけならセレクターは隠れるが、ワークスペース無しの選択肢が
    // 2 つ目の選択肢になる場合は表示される。
    const trigger = element.querySelector('button')!;
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    const standaloneEntry = [
      ...document.querySelectorAll('[role="menuitemradio"]'),
    ].find((entry) => entry.textContent?.includes('No workspace'));
    expect(standaloneEntry).toBeDefined();
    await act(async () => {
      standaloneEntry?.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      standaloneEntry?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    expect(onSelectStandalone).toHaveBeenCalledOnce();
    expect(document.activeElement).not.toBe(trigger);
  });

  // 【補足】standalone が選択中なら、トリガーのラベルが「No workspace」になることを検証。
  it('labels the trigger with the projectless target when selected', () => {
    const element = renderSelector({
      standaloneSupported: true,
      selectedStandalone: true,
      onSelectStandalone: vi.fn(),
    });
    expect(element.querySelector('button')?.textContent).toContain(
      'No workspace',
    );
  });

  // 【補足】別ホスト（hostOrigin 付き）のワークスペースが混ざると「Local」とホスト名の見出しでグループ化され、
  // 別ホストの項目を選ぶと onSelectWorkspace ではなく onSelectHostedWorkspace(origin, cwd) が呼ばれることを検証。
  // 別ホストのワークスペースはこのページのデーモンでは扱えず、そのホストへ切り替える必要があるため。
  it('groups workspaces by host and routes hosted selection', async () => {
    const onSelectWorkspace = vi.fn();
    const onSelectHostedWorkspace = vi.fn();
    const element = renderSelector({
      workspaces: [
        {
          id: 'primary',
          cwd: '/primary',
          label: 'primary',
          primary: true,
          trusted: true,
        },
        {
          id: 'remote',
          cwd: '/srv/remote',
          label: 'remote',
          primary: false,
          trusted: true,
          hostOrigin: 'https://b.example:4170',
        },
      ],
      onSelectWorkspace,
      onSelectHostedWorkspace,
    });
    const trigger = element.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    const headers = [
      ...document.querySelectorAll('[data-slot="dropdown-menu-label"]'),
    ];
    expect(headers.map((header) => header.textContent)).toEqual([
      'Local',
      'b.example:4170',
    ]);

    const remoteEntry = [
      ...document.querySelectorAll('[role="menuitemradio"]'),
    ].find((entry) => entry.textContent?.includes('remote'));
    await act(async () => {
      remoteEntry?.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      remoteEntry?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onSelectHostedWorkspace).toHaveBeenCalledWith(
      'https://b.example:4170',
      '/srv/remote',
    );
    expect(onSelectWorkspace).not.toHaveBeenCalled();
  });

  // 【補足】同じ表示名（qwen-code）のワークスペースがローカルと別ホストにある場合、別ホスト側だけに
  // ホスト名を併記し、title（ツールチップ）を「origin — パス」にして区別できることを検証。
  it('marks remote options with their host and disambiguates the tooltip', async () => {
    const element = renderSelector({
      workspaces: [
        {
          id: 'local-one',
          cwd: '/primary',
          label: 'qwen-code',
          primary: true,
          trusted: true,
        },
        {
          id: 'remote-one',
          cwd: '/srv/remote',
          label: 'qwen-code',
          primary: false,
          trusted: true,
          hostOrigin: 'https://b.example:4170',
        },
      ],
      onSelectHostedWorkspace: vi.fn(),
    });
    const trigger = element.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    const items = [...document.querySelectorAll('[role="menuitemradio"]')];
    const localEntry = items.find((entry) =>
      entry.textContent?.includes('qwen-code'),
    )!;
    const remoteEntry = items.find((entry) =>
      entry.textContent?.includes('b.example:4170'),
    )!;
    // A remote option shows its host next to the label…
    // 別ホストの選択肢はラベルの横にホスト名を表示する…
    expect(remoteEntry.textContent).toContain('b.example:4170');
    expect(remoteEntry.getAttribute('title')).toBe(
      'https://b.example:4170 — /srv/remote',
    );
    // …while a same-page option stays unadorned, so identical basenames
    // across hosts stay tell-apart.
    // …一方、同じページ（ローカル）の選択肢は装飾しない。これでホストをまたいで同じフォルダ名があっても見分けられる。
    expect(localEntry.getAttribute('title')).toBe('/primary');
    expect(
      items.some(
        (entry) =>
          entry !== remoteEntry &&
          entry.textContent?.includes('b.example:4170'),
      ),
    ).toBe(false);
  });

  // 【補足】すべて同じホストなら見出しを付けず、項目を平らに並べること（不要な階層を作らない）。
  it('keeps the same-host menu flat without host headers', async () => {
    const element = renderSelector();
    const trigger = element.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    expect(
      document.querySelector('[data-slot="dropdown-menu-label"]'),
    ).toBeNull();
    expect(document.querySelectorAll('[role="menuitemradio"]').length).toBe(2);
  });

  // 【補足】メニューを外側クリックで閉じた直後に、Radix がトリガーへフォーカスを戻す（focusin）ことで
  // トリガーのツールチップが勝手に開いてしまわないこと、フォーカスもトリガーに残らないことを検証。
  // 350ms 実時間で待つのは、ツールチップの表示遅延を超えても開かないことを確かめるため。
  it('keeps the trigger tooltip closed after dismissing the menu', async () => {
    const element = renderSelector();
    const trigger = element.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    expect(document.querySelector('[role="menu"]')).not.toBeNull();

    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('pointerleave', { bubbles: true }));
      document.body.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      trigger.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
    });

    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(document.activeElement).not.toBe(trigger);
  });

  // 【補足】制御コンポーネント（open / onOpenChange を親が管理）として使う場合の検証:
  // メニューが開いている間はトリガーにホバーしてもツールチップを抑止し、親が onOpenChange を経由せずに
  // open=false にして閉じた（別のメニューへ切り替えた等）後は、ツールチップの抑止が解除されて再び表示できること。
  // 抑止フラグが残り続けると、以後ツールチップが二度と出なくなる不具合になる。
  it('re-enables the trigger tooltip after a controlled close from the host', async () => {
    const onOpenChange = vi.fn();
    let currentOpen = false;
    const renderControlled = (open: boolean) => {
      currentOpen = open;
      act(() => {
        root?.render(
          <I18nProvider language="en">
            <WorkspaceSelector
              workspaces={[
                {
                  id: 'primary',
                  cwd: '/primary',
                  label: 'primary',
                  primary: true,
                  trusted: true,
                },
                {
                  id: 'other',
                  cwd: '/other',
                  label: 'other',
                  primary: false,
                  trusted: true,
                },
              ]}
              scratchSupported={false}
              existingFolderSupported={false}
              open={currentOpen}
              onOpenChange={(next) => {
                onOpenChange(next);
                renderControlled(next);
              }}
              onSelectWorkspace={vi.fn()}
              onCreateScratch={vi.fn()}
              onOpenExistingFolder={vi.fn()}
            />
          </I18nProvider>,
        );
      });
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    renderControlled(false);

    const trigger = container.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    expect(onOpenChange).toHaveBeenCalledWith(true);
    expect(document.querySelector('[role="menu"]')).not.toBeNull();

    // While the menu stays open, hovering the trigger keeps the tooltip suppressed.
    // メニューが開いている間は、トリガーにホバーしてもツールチップは抑止されたままになる。
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
      trigger.dispatchEvent(new Event('pointermove', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    // Host switches to another menu by setting open=false without onOpenChange.
    // ホスト（親コンポーネント）が onOpenChange を経由せずに open=false を設定し、別のメニューへ切り替える。
    renderControlled(false);
    expect(document.querySelector('[role="menu"]')).toBeNull();

    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('pointerout', { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
      trigger.dispatchEvent(new Event('pointermove', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
  });

  // 【補足】メニューの表示位置: 既定は入力欄の上（top）、contentSide='bottom' を指定すれば下に出ることを検証。
  it.each([
    { contentSide: undefined, expectedSide: 'top' },
    { contentSide: 'bottom' as const, expectedSide: 'bottom' },
  ])('places the menu $expectedSide', async ({ contentSide, expectedSide }) => {
    const element = renderSelector({ contentSide });
    await act(async () => {
      element
        .querySelector('button')!
        .dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
    });
    expect(
      document
        .querySelector('[data-slot="dropdown-menu-content"]')
        ?.getAttribute('data-side'),
    ).toBe(expectedSide);
  });
});
