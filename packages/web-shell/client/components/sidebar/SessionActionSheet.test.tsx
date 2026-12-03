// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  SessionActionSheet,
  type SessionActionSheetGroupPicker,
  type SessionActionSheetItem,
} from './SessionActionSheet';

// 【補足】このファイルの役割: SessionActionSheet.tsx（タッチ端末でセッション行から開く、下からせり上がる
// アクションシート。vaul の Drawer ベース）のテスト。
// 検証の柱:
// 1. シートがポータルルート（WebShellPortalRootContext で指定した要素）内に描画され、セッション詳細とアクションが並ぶ
// 2. 「グループ」アクションでシート内のサブページに遷移し、グループ/色を割り当てられる
// 3. ダイアログを開くアクション（名前変更・削除）は、シートを閉じてから実行される（引き継ぎ handoff）
// 4. Escape で閉じたときのフォーカス復帰、無効化理由の表示、閉じかけのシートがタップを横取りしない CSS 規則
// 呼び出し元は WebShellSidebar.tsx。

// 【補足】各テストで使う描画先。portalRoot は Web Shell のポータル描画先（Radix/vaul の portal container）を模したもの。
let container: HTMLDivElement;
let portalRoot: HTMLDivElement;
let root: Root;

// 【補足】詳細表示の検証に使うセッション要約。ワークスペース・ブランチ・PR 番号などを含む。
const baseSession: DaemonSessionSummary = {
  sessionId: 'sess-mobile-001',
  workspaceCwd: '/repo/demo',
  displayName: 'Fix touch sidebar menu on iPad',
  updatedAt: '2026-11-28T10:00:00Z',
  clientCount: 1,
  branch: { name: 'feat/touch-sidebar' },
  prs: [
    {
      number: 42,
      url: 'https://github.com/example/repo/pull/42',
      state: 'open',
    },
  ],
};

beforeEach(() => {
  container = document.createElement('div');
  portalRoot = document.createElement('div');
  document.body.append(container, portalRoot);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  portalRoot.remove();
});

// 【補足】シートを描画するヘルパー。内側の Wrapper コンポーネントが open 状態を useState で持ち、
// 実際のアプリと同じく「onOpenChange(false) で閉じる」制御されたコンポーネント（controlled component）として動かす。
// WebShellPortalRootContext.Provider でポータル先を portalRoot に差し替えているので、シートは portalRoot 内に出る。
function renderSheet(props: {
  open?: boolean;
  showDetails?: boolean;
  actions: SessionActionSheetItem[];
  groupPicker?: SessionActionSheetGroupPicker;
  onOpenChange?: (open: boolean) => void;
}) {
  function Wrapper() {
    const [open, setOpen] = useState(props.open ?? true);
    return (
      <I18nProvider initialLanguage="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <SessionActionSheet
            open={open}
            onOpenChange={(next) => {
              setOpen(next);
              props.onOpenChange?.(next);
            }}
            session={baseSession}
            label={baseSession.displayName!}
            time="2m ago"
            completedUnread={false}
            showDetails={props.showDetails ?? true}
            actions={props.actions}
            groupPicker={props.groupPicker}
          />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>
    );
  }
  act(() => {
    root.render(<Wrapper />);
  });
}

describe('SessionActionSheet', () => {
  // 【補足】シートがポータルルート内に描画され、セッション名・ワークスペース・ブランチ・セッション ID・PR 番号、
  // セッション ID のコピーボタンが含まれること、通常アクション（Pin）を押すと即座に onSelect が呼ばれることを確認する。
  it('renders embedded session details and action items inside the portal root', () => {
    const onPin = vi.fn();
    const onDelete = vi.fn();
    renderSheet({
      actions: [
        { id: 'pin', label: 'Pin', onSelect: onPin },
        {
          id: 'delete',
          label: 'Delete',
          destructive: true,
          opensDialog: true,
          onSelect: onDelete,
        },
      ],
    });

    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    );
    expect(sheet).not.toBeNull();
    expect(sheet?.textContent).toContain('Fix touch sidebar menu on iPad');
    expect(sheet?.textContent).toContain('/repo/demo');
    expect(sheet?.textContent).toContain('feat/touch-sidebar');
    expect(sheet?.textContent).toContain('sess-mobile-001');
    expect(sheet?.textContent).toContain('#42');
    expect(
      sheet?.querySelector('[data-web-shell-session-id-copy]'),
    ).not.toBeNull();

    const pinButton = Array.from(sheet!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Pin'),
    );
    expect(pinButton).toBeDefined();
    act(() => {
      pinButton!.click();
    });
    expect(onPin).toHaveBeenCalledTimes(1);
  });

  // 【補足】opensGroupSubpage のアクションを押すと、シート内の「グループ選択」サブページに切り替わり、
  // その際 onLoad（グループ一覧の読み込み）が 1 回呼ばれること、グループを選ぶと onAssignGroup('g1') が呼ばれることを確認する。
  // onLoad は Promise を返すので、mockResolvedValue で「読み込み成功（true）」を返すモックにしている。
  it('navigates to the in-sheet group picker and assigns group or color', async () => {
    const onAssignGroup = vi.fn();
    const onAssignColor = vi.fn();
    const onCreateGroup = vi.fn();
    const onLoad = vi.fn().mockResolvedValue(true);

    renderSheet({
      actions: [
        {
          id: 'group',
          label: 'Group',
          opensGroupSubpage: true,
          onSelect: () => undefined,
        },
      ],
      groupPicker: {
        loading: false,
        groups: [{ id: 'g1', name: 'Work', color: 'blue' }],
        colorOptions: ['red', 'blue'],
        selectedGroupId: null,
        selectedColor: null,
        onLoad,
        onAssignGroup,
        onAssignColor,
        onCreateGroup,
      },
    });

    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    )!;
    const groupButton = Array.from(sheet.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Group'),
    )!;

    await act(async () => {
      groupButton.click();
      await Promise.resolve();
    });

    expect(onLoad).toHaveBeenCalledTimes(1);
    const workItem = Array.from(
      sheet.querySelectorAll('[role="menuitemradio"]'),
    ).find((el) => el.textContent?.includes('Work')) as HTMLButtonElement;
    expect(workItem).toBeDefined();

    act(() => {
      workItem.click();
    });
    expect(onAssignGroup).toHaveBeenCalledWith('g1');
  });

  // 【補足】ダイアログを開くアクション（opensDialog: true）は、まずシートを閉じ（onOpenChange(false)）、
  // タイマー経過後（閉じアニメーション後）に onSelect を実行すること。
  // シートが開いたままダイアログを出すと、フォーカスやオーバーレイが競合してダイアログを操作できなくなるため。
  // vi.useFakeTimers() で setTimeout を偽の時計に置き換え、vi.runAllTimers() で即座に進めている。
  it('hands off dialog-opening actions cleanly when closing', async () => {
    vi.useFakeTimers();
    try {
      const onRename = vi.fn();
      const onOpenChange = vi.fn();
      renderSheet({
        onOpenChange,
        actions: [
          {
            id: 'rename',
            label: 'Rename',
            opensDialog: true,
            onSelect: onRename,
          },
        ],
      });

      const sheet = portalRoot.querySelector(
        '[data-web-shell-session-action-sheet]',
      )!;
      const renameButton = Array.from(sheet.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('Rename'),
      )!;

      act(() => {
        renameButton.click();
      });
      expect(onOpenChange).toHaveBeenCalledWith(false);

      act(() => {
        vi.runAllTimers();
      });
      expect(onRename).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】Escape で閉じたとき、フォーカスがシートを開いたボタン（trigger）に戻ること（アクセシビリティ要件）。
  // 親が閉じると同時に returnFocusEl を null にする実装（Controlled コンポーネント）でも戻せることがポイント。
  // また、シートに touch-action: pan-y が付いている（縦スクロールは許可しつつ横方向のジェスチャーを抑える）ことも確認する。
  it('restores focus to the triggering element on Escape even when returnFocusEl clears on close', async () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'Trigger';
    document.body.appendChild(trigger);

    function Controlled() {
      const [targetEl, setTargetEl] = useState<HTMLElement | null>(trigger);
      return (
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <SessionActionSheet
              open={targetEl !== null}
              onOpenChange={(next) => {
                if (!next) setTargetEl(null);
              }}
              session={baseSession}
              label={baseSession.displayName!}
              time="2m ago"
              completedUnread={false}
              showDetails={false}
              actions={[{ id: 'pin', label: 'Pin', onSelect: vi.fn() }]}
              returnFocusEl={targetEl}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>
      );
    }

    act(() => {
      root.render(<Controlled />);
    });

    const sheet = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-session-action-sheet]',
    )!;
    expect(sheet).not.toBeNull();
    expect(sheet.style.touchAction).toBe('pan-y');

    await act(async () => {
      sheet.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(
      portalRoot.querySelector('[data-web-shell-session-action-sheet]'),
    ).toBeNull();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  // 【補足】無効化されたアクションは、理由（disabledTitle）をツールチップではなく画面上のテキストとして表示すること。
  // タッチ端末にはホバーが無いので、title 属性だけでは理由が伝わらないため。
  it('renders disabled reasons visibly for disabled standard and destructive items', () => {
    renderSheet({
      actions: [
        {
          id: 'archive',
          label: 'Archive',
          disabled: true,
          disabledTitle: 'Cannot archive the active session',
          onSelect: vi.fn(),
        },
        {
          id: 'delete',
          label: 'Delete',
          destructive: true,
          disabled: true,
          disabledTitle: 'Stop the active turn before deleting',
          onSelect: vi.fn(),
        },
      ],
    });

    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    )!;
    const reasons = Array.from(
      sheet.querySelectorAll('[data-web-shell-action-disabled-reason]'),
    ).map((el) => el.textContent);
    expect(reasons).toEqual([
      'Cannot archive the active session',
      'Stop the active turn before deleting',
    ]);
  });

  // 【補足】シートとオーバーレイが「閉じかけ（data-state=closed）」の間、
  // pointer-events-none でタップを受けず、z-index をダイアログより下に下げる CSS（Tailwind のクラス）を持つことを確認する。
  // これが無いと、閉じアニメーション中のシートが、引き継いだダイアログへのタップを横取りしてしまう。
  it('pins the closed-state handoff rules on the sheet and its overlay', () => {
    renderSheet({
      actions: [
        { id: 'pin', label: 'Pin', onSelect: vi.fn() },
        { id: 'delete', label: 'Delete', destructive: true, onSelect: vi.fn() },
      ],
    });

    const sheet = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-session-action-sheet]',
    )!;
    const overlay = portalRoot.querySelector<HTMLElement>(
      '[data-slot="drawer-overlay"]',
    )!;
    expect(sheet.getAttribute('data-state')).toBe('open');

    // Derived from the rendered classes rather than asserted verbatim so a
    // wholesale class rename cannot silently drop the handoff behavior.
    // クラス名を文字列そのままで検査するのではなく、描画されたクラスから規則を抽出して確認する。
    // こうしておけば、クラスを一括で書き換えても引き継ぎの挙動が黙って失われることはない。
    const closedStateClasses = (el: HTMLElement) =>
      el.className
        .split(/\s+/)
        .filter((cls) => /^data-\[state=closed\]:/.test(cls));
    const sheetClosedRules = closedStateClasses(sheet);
    const overlayClosedRules = closedStateClasses(overlay);

    // A closing sheet must stop hit-testing immediately, and drop behind modal
    // dialogs, so a dialog it hands off to is interactive on the same gesture.
    // 閉じかけのシートは即座にヒットテスト（タップ判定）の対象外になり、モーダルダイアログより背面に下がる必要がある。
    // そうすれば、引き継いだダイアログを同じタップ操作の流れで操作できる。
    // 【補足】開いている間の z-index は「基準 + 2」、閉じかけは「基準 - 1」の calc() になっていることを正規表現で確認している。
    expect(
      sheetClosedRules.some((cls) => cls.endsWith(':pointer-events-none')),
    ).toBe(true);
    const sheetClosedZ = sheetClosedRules.find((cls) =>
      /^data-\[state=closed\]:z-\[calc\(/.test(cls),
    );
    const sheetOpenZ = sheet.className
      .split(/\s+/)
      .find((cls) => /^z-\[calc\(/.test(cls));
    expect(sheetClosedZ).toBeDefined();
    expect(sheetOpenZ).toBeDefined();
    expect(sheetClosedZ).toMatch(/-1\)\]$/);
    expect(sheetOpenZ).toMatch(/\+2\)\]$/);

    // The overlay is the full-viewport layer behind the sheet; the same rules
    // are required there or the closing overlay still eats the dialog's taps.
    // オーバーレイはシートの背後にある画面全体の層。ここにも同じ規則が必要で、
    // 無いと閉じかけのオーバーレイがダイアログへのタップを吸い込んでしまう。
    expect(
      overlayClosedRules.some((cls) => cls.endsWith(':pointer-events-none')),
    ).toBe(true);
    expect(
      overlayClosedRules.some((cls) =>
        /^data-\[state=closed\]:z-\[calc\(/.test(cls),
      ),
    ).toBe(true);
  });
});
