// @vitest-environment jsdom

import {
  act,
  createRef,
  forwardRef,
  useState,
  type ComponentProps,
} from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { SessionDetailsTooltip } from './SessionDetailsTooltip';
import { Button } from '../ui/button';
import { WebShellPortalRootContext } from '../../portalRoot';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from '../autofixPr/AutofixPrContext';
import styles from '../SessionPrStateIcon.module.css';
import { SidebarHoverSuppressionContext } from './sidebar-hover-suppression';

// 【補足】このファイルの役割: SessionDetailsTooltip.tsx（セッション詳細をホバー/クリックでポップオーバー表示する部品）のテスト。
// 検証の柱:
// 1. 状態ラベルの優先順位: 「承認待ち」「入力待ち」などのブロック状態 > 実行中 > 完了（未読）> アイドル、
//    およびバックグラウンドタスク実行中を示す「· Background tasks running」接尾辞がちょうど 1 回だけ付くこと
//    （サイドバー行の状態ドットと同じ優先順位になっているか）
// 2. 開閉の挙動: ホバー（300ms 遅延）/クリック、キーボードでの閉じ方、ポータル、別オーナーのホバーとの干渉、フォーカス復帰
// 3. 表示内容: ワークスペース・ブランチ/worktree・PR リンクと状態アイコン・PR が閉じる Issue 一覧
// 4. セッション ID のコピー（クリップボード）、タッチ入力の無視、PR 自動修正（autofix）ボタン
// 呼び出し元は WebShellSidebar.tsx / WorkspaceSection.tsx / SessionOverviewPanel.tsx / ChatPane.tsx など。

// 【補足】PopoverContent をスパイ付きのラッパーに差し替える。importOriginal() で本物のモジュールを取得し、
// PopoverContent だけ「受け取った props を popoverContentProps に記録してから本物を描画する」ものに置き換える。
// これで本物の挙動を保ったまま、どんな props（フォーカス制御のコールバック等）が渡されたかをテストから検査できる。
// forwardRef で ref も本物へ転送している（Radix が ref を必要とするため）。
const popoverContentProps = vi.hoisted(() => vi.fn());
vi.mock('../ui/popover', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../ui/popover')>();
  return {
    ...actual,
    PopoverContent: forwardRef<
      HTMLDivElement,
      ComponentProps<typeof actual.PopoverContent>
    >(function ObservedPopoverContent(props, ref) {
      popoverContentProps(props);
      return <actual.PopoverContent {...props} ref={ref} />;
    }),
  };
});

// 【補足】React に act() を使うテスト環境であることを知らせるフラグ。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】外部から resolve / reject できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// クリップボード書き込みなどの非同期処理の完了タイミングをテスト側で制御するために使う。
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

// 【補足】トリガーボタンに pointerover（ホバー開始）を送り、偽タイマーで 300ms 進めてポップオーバーを開くヘルパー。
// 実装はホバー後 300ms 待ってから開く（マウスが通過しただけで開かないようにするため）。呼ぶ前に vi.useFakeTimers() が必要。
async function openDetails(container: HTMLElement) {
  const trigger = container.querySelector('button');
  if (!trigger) throw new Error('trigger was not rendered');
  await act(async () => {
    trigger.dispatchEvent(new Event('pointerover', { bubbles: true }));
    vi.advanceTimersByTime(300);
    await Promise.resolve();
  });
}

// 【補足】各テスト後に本物のタイマーへ戻し、テストで差し込んだ navigator.clipboard を削除し、body を空にする。
afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, 'clipboard');
  document.body.replaceChildren();
});

describe('SessionDetailsTooltip', () => {
  // 【補足】未読でない場合の状態ラベルの優先順位を検証する（%s にはフラグの組み合わせが入る）:
  // - 承認待ち（Needs approval）> ユーザー入力待ち（User input needed）> 実行中（Running）
  // - ブロック状態にバックグラウンドタスクがあれば「· Background tasks running」を付ける
  // - ターンが無くても activeWorkState が 'active' なら「Active work」、'unknown' なら「Background activity unknown」
  it.each([
    [
      {
        hasActivePrompt: true,
        isWaitingForPermission: true,
        isWaitingForUserQuestion: true,
      },
      'Needs approval',
    ],
    [
      { hasActivePrompt: true, isWaitingForUserQuestion: true },
      'User input needed',
    ],
    [{ hasActivePrompt: true, activeWorkState: 'active' as const }, 'Running'],
    // A plain running turn must not claim background work: `toContain` alone
    // cannot catch an unconditional composition, so this row also rejects it.
    // 単なる実行中のターンは、バックグラウンド作業ありと表示してはならない。`toContain` だけでは
    // 「常に接尾辞を付けてしまう」実装を検出できないので、このケースでは接尾辞が無いことも確認する。
    [{ hasActivePrompt: true, hasRunningBackgroundTasks: false }, 'Running'],
    [
      { isWaitingForPermission: true, hasRunningBackgroundTasks: true },
      'Needs approval · Background tasks running',
    ],
    [
      { isWaitingForUserQuestion: true, hasRunningBackgroundTasks: true },
      'User input needed · Background tasks running',
    ],
    [{ activeWorkState: 'active' as const }, 'Active work'],
    [{ activeWorkState: 'unknown' as const }, 'Background activity unknown'],
  ])(
    'prioritizes blocked states over an active prompt: %s',
    async (flags, expected) => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        act(() =>
          root.render(
            <I18nProvider language="en">
              <SessionDetailsTooltip
                session={{
                  sessionId: 'status',
                  workspaceCwd: '/workspace',
                  ...flags,
                }}
                label="Session"
                time=""
                completedUnread={false}
              >
                <button type="button">Session</button>
              </SessionDetailsTooltip>
            </I18nProvider>,
          ),
        );
        await openDetails(container);
        const details = document.querySelector('[role="dialog"]');
        expect(details?.textContent).toContain(expected);
        if (expected !== 'Running')
          expect(details?.textContent).not.toContain('Running');
        if (flags.hasRunningBackgroundTasks === false)
          expect(details?.textContent).not.toContain('Background');
      } finally {
        act(() => root.unmount());
      }
    },
  );

  // 【補足】完了未読（completedUnread）の場合の優先順位。サイドバー行の状態ドットと同じ規則になっていることを確認する。
  // 第 2 要素が表示されるべきラベル、第 3 要素が表示されてはいけないラベル。
  it.each([
    // The row shows the unread dot instead of the running dot once a turn
    // completes unread, even if a new prompt is already in flight.
    // ターンが未読のまま完了したら、新しいプロンプトが既に実行中でも、行には実行中ドットではなく未読ドットを出す。
    [{ hasActivePrompt: true }, 'Finished', 'Running'],
    [{ activeWorkState: 'active' as const }, 'Finished', 'Active work'],
    [
      { activeWorkState: 'unknown' as const },
      'Finished',
      'Background activity unknown',
    ],
    // The background dot outranks the unread dot on the row.
    // 行の表示では、バックグラウンドのドットが未読ドットより優先される。
    [
      { hasRunningBackgroundTasks: true },
      'Background tasks running',
      'Finished',
    ],
    // Unread dot with a turn in flight: the hidden background dot is named
    // by the suffix, exactly as in the running arm.
    // 未読ドット表示中にターンが実行中の場合: 隠れたバックグラウンドのドットは、実行中の場合と同じく接尾辞で示す。
    [
      { hasActivePrompt: true, hasRunningBackgroundTasks: true },
      'Finished · Background tasks running',
      undefined,
    ],
    // Blocked states stay pinned above the unread dot.
    // ブロック状態（承認待ち・入力待ち）は常に未読ドットより上位に固定される。
    [{ isWaitingForPermission: true }, 'Needs approval', 'Finished'],
    [{ isWaitingForUserQuestion: true }, 'User input needed', 'Finished'],
    [{}, 'Finished', 'Idle'],
  ])(
    'mirrors the row unread-dot precedence: %s',
    async (flags, expected, rejected) => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        act(() =>
          root.render(
            <I18nProvider language="en">
              <SessionDetailsTooltip
                session={{
                  sessionId: 'status',
                  workspaceCwd: '/workspace',
                  ...flags,
                }}
                label="Session"
                time=""
                completedUnread
              >
                <button type="button">Session</button>
              </SessionDetailsTooltip>
            </I18nProvider>,
          ),
        );
        await openDetails(container);
        const details = document.querySelector('[role="dialog"]');
        expect(details?.textContent).toContain(expected);
        if (rejected) expect(details?.textContent).not.toContain(rejected);
      } finally {
        act(() => root.unmount());
      }
    },
  );

  // 【補足】呼び出し側が statusLabel で独自ラベル（'Custom'）を指定しても、バックグラウンド実行中なら接尾辞は付けること。
  it.each([
    [true, 'Custom · Background tasks running'],
    [false, 'Custom'],
  ])(
    'override label keeps the hidden-background suffix (background=%s)',
    async (background, expected) => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        act(() =>
          root.render(
            <I18nProvider language="en">
              <SessionDetailsTooltip
                session={{
                  sessionId: 'override',
                  workspaceCwd: '/workspace',
                  hasRunningBackgroundTasks: background,
                }}
                label="Session"
                time=""
                completedUnread={false}
                statusLabel="Custom"
              >
                <button type="button">Session</button>
              </SessionDetailsTooltip>
            </I18nProvider>,
          ),
        );
        await openDetails(container);
        const details = document.querySelector('[role="dialog"]');
        expect(details?.textContent).toContain(expected);
        if (!background)
          expect(details?.textContent).not.toContain(
            'Background tasks running',
          );
      } finally {
        act(() => root.unmount());
      }
    },
  );

  // 【補足】バックグラウンドタスクだけが動いている場合は「Background tasks running」が主ラベルになり、
  // 「· Background tasks running」のように接尾辞として重複表示しないこと（文字列を分割して出現回数を数えている）。
  it('names the background-only arm exactly once', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              session={{
                sessionId: 'background-only',
                workspaceCwd: '/workspace',
                hasRunningBackgroundTasks: true,
              }}
              label="Session"
              time=""
              completedUnread={false}
            >
              <button type="button">Session</button>
            </SessionDetailsTooltip>
          </I18nProvider>,
        ),
      );
      await openDetails(container);
      const details = document.querySelector('[role="dialog"]');
      expect(details?.textContent).toContain('Background tasks running');
      expect(details?.textContent).not.toContain('· Background tasks running');
      expect(
        (details?.textContent ?? '').split('Background tasks running').length -
          1,
      ).toBe(1);
    } finally {
      act(() => root.unmount());
    }
  });

  // 【補足】接尾辞が付く各状態（承認待ち・入力待ち・実行中・完了未読）で、接尾辞がちょうど 1 回だけ付くこと。
  it.each([
    [{ isWaitingForPermission: true }, false, 'Needs approval'],
    [{ isWaitingForUserQuestion: true }, false, 'User input needed'],
    [{ hasActivePrompt: true }, false, 'Running'],
    [{ hasActivePrompt: true }, true, 'Finished'],
  ])(
    'composes the background suffix exactly once on every suffixed arm: %s',
    async (flags, unread, label) => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        act(() =>
          root.render(
            <I18nProvider language="en">
              <SessionDetailsTooltip
                session={{
                  sessionId: 'suffix-count',
                  workspaceCwd: '/workspace',
                  hasRunningBackgroundTasks: true,
                  ...flags,
                }}
                label="Session"
                time=""
                completedUnread={unread}
              >
                <button type="button">Session</button>
              </SessionDetailsTooltip>
            </I18nProvider>,
          ),
        );
        await openDetails(container);
        const details = document.querySelector('[role="dialog"]');
        expect(details?.textContent).toContain(
          `${label} · Background tasks running`,
        );
        expect(
          (details?.textContent ?? '').split('Background tasks running')
            .length - 1,
        ).toBe(1);
      } finally {
        act(() => root.unmount());
      }
    },
  );

  // 【補足】独自ラベル指定時も接尾辞はちょうど 1 回だけであること。
  it('composes the background suffix exactly once under an override label', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              session={{
                sessionId: 'override-count',
                workspaceCwd: '/workspace',
                hasRunningBackgroundTasks: true,
              }}
              label="Session"
              time=""
              completedUnread={false}
              statusLabel="Custom"
            >
              <button type="button">Session</button>
            </SessionDetailsTooltip>
          </I18nProvider>,
        ),
      );
      await openDetails(container);
      const details = document.querySelector('[role="dialog"]');
      expect(details?.textContent).toContain(
        'Custom · Background tasks running',
      );
      expect(
        (details?.textContent ?? '').split('Background tasks running').length -
          1,
      ).toBe(1);
    } finally {
      act(() => root.unmount());
    }
  });

  // 【補足】ターン実行中かつバックグラウンドタスク実行中なら「Running · Background tasks running」と両方を示すこと。
  it('names background work alongside a running turn', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              session={{
                sessionId: 'status',
                workspaceCwd: '/workspace',
                hasActivePrompt: true,
                hasRunningBackgroundTasks: true,
                activeWorkState: 'active',
              }}
              label="Session"
              time=""
              completedUnread={false}
            >
              <button type="button">Session</button>
            </SessionDetailsTooltip>
          </I18nProvider>,
        ),
      );
      await openDetails(container);
      const details = document.querySelector('[role="dialog"]');
      expect(details?.textContent).toContain(
        'Running · Background tasks running',
      );
    } finally {
      act(() => root.unmount());
    }
  });

  // 【補足】クリックで開くモード（openOnClick）の総合検証:
  // 1. 子要素の Button に渡した ref がそのまま実 DOM のボタンを指す（ref 転送 forwardRef が壊れていない）
  // 2. クリックで開くと aria-expanded が true になり、ポップオーバーは Web Shell のポータル先（portal）に描画される
  // 3. 開いた直後はセッション ID のコピーボタンにフォーカスが移る（キーボード操作しやすくするため）
  // 4. ポインターが外れても（pointerout）クリックで開いたものは閉じず、コピーボタンでクリップボードに ID が書かれ、
  //    クリックが親の行（onRowClick）へ伝播しない（行クリックでセッションが開いてしまうのを防ぐ）
  // 5. Escape で閉じると、フォーカスがトリガーボタンに戻る
  // navigator.clipboard は jsdom に無いので Object.defineProperty でモックを差し込んでいる（afterEach で削除）。
  it('supports a ref-forwarding click trigger, keyboard dismissal and the host portal', async () => {
    const container = document.createElement('div');
    container.setAttribute('data-web-shell-root', '');
    const portal = document.createElement('div');
    document.body.append(container, portal);
    const root = createRoot(container);
    const ref = createRef<HTMLButtonElement>();
    const onRowClick = vi.fn();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    try {
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portal}>
              <div onClick={onRowClick}>
                <SessionDetailsTooltip
                  session={{
                    sessionId: 'click-details',
                    workspaceCwd: '/workspace',
                  }}
                  label="Session"
                  time=""
                  completedUnread={false}
                  openOnClick
                >
                  <Button ref={ref}>Details</Button>
                </SessionDetailsTooltip>
              </div>
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        ),
      );
      expect(ref.current).toBe(container.querySelector('button'));
      expect(ref.current?.getAttribute('aria-expanded')).toBe('false');
      await act(async () => ref.current!.click());
      onRowClick.mockClear();
      const details = portal.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(details).not.toBeNull();
      expect(ref.current?.getAttribute('aria-expanded')).toBe('true');
      const copy = details.querySelector<HTMLButtonElement>(
        '[data-web-shell-session-id-copy]',
      )!;
      expect(copy.tabIndex).toBe(0);
      expect(document.activeElement).toBe(copy);
      await act(async () => {
        details.dispatchEvent(new Event('pointerout', { bubbles: true }));
        copy.click();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
      });
      expect(writeText).toHaveBeenCalledExactlyOnceWith('click-details');
      expect(onRowClick).not.toHaveBeenCalled();
      expect(portal.querySelector('[role="dialog"]')).not.toBeNull();
      await act(async () => {
        copy.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(portal.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(ref.current);
    } finally {
      act(() => root.unmount());
    }
  });

  // 【補足】クリックで固定表示した Alpha の詳細を開いている間に、別のオーナー（別のツールチップ）の Bravo にホバーしても、
  // Alpha は閉じず、フォーカスも Alpha のコピーボタンに残ること。Bravo のホバー表示は別に開いてよい。
  it("leaves another owner's pinned details open and focused on hover", async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              session={{ sessionId: 'a', workspaceCwd: '/w' }}
              label="Alpha"
              time=""
              completedUnread={false}
              openOnClick
            >
              <button type="button">Alpha details</button>
            </SessionDetailsTooltip>
            <SessionDetailsTooltip
              session={{ sessionId: 'b', workspaceCwd: '/w' }}
              label="Bravo"
              time=""
              completedUnread={false}
            >
              <button type="button">Bravo title</button>
            </SessionDetailsTooltip>
          </I18nProvider>,
        ),
      );
      const [detailsButton, hoverTitle] = container.querySelectorAll('button');
      await act(async () => detailsButton!.click());
      const alpha = document.querySelector(
        '[role="dialog"][aria-label="Alpha"]',
      );
      const copy = alpha?.querySelector('[data-web-shell-session-id-copy]');
      expect(document.activeElement).toBe(copy);
      await act(async () => {
        hoverTitle!.dispatchEvent(new Event('pointerover', { bubbles: true }));
        vi.advanceTimersByTime(300);
      });
      await act(async () => vi.advanceTimersByTime(0));
      // A hover from a different owner must not steal focus from — or
      // dismiss — this pinned popover.
      // 別オーナーからのホバーが、この固定表示されたポップオーバーのフォーカスを奪ったり閉じたりしてはならない。
      expect(
        document.querySelector('[role="dialog"][aria-label="Bravo"]'),
      ).not.toBeNull();
      expect(alpha?.getAttribute('data-state')).toBe('open');
      expect(document.activeElement).toBe(copy);
    } finally {
      act(() => root.unmount());
    }
  });

  // 【補足】同じ ownerToken（'overview'）を共有する 2 つのツールチップ（同時に 1 つしか開かない）の検証。手順:
  // 1. Alpha をクリックで開く → Escape で閉じる → フォーカスは Alpha のボタンに戻る
  // 2. もう一度 Alpha を開く
  // 3. 直近の Alpha の PopoverContent に渡された onCloseAutoFocus を直接呼び、preventDefault されること
  //    （＝閉じたときの自動フォーカス復帰を抑止する仕組みが働く）を確認する
  // 4. Bravo にホバーすると、開いているのは Bravo だけになり、フォーカスは古い Alpha のボタンへ引き戻されずホバー元に残る
  // 共有オーナー間で開閉が切り替わると、古いポップオーバーの「閉じたらフォーカスを戻す」処理が遅れて働き、
  // ユーザーが操作中の場所からフォーカスを奪ってしまう問題を防ぐためのテスト。
  it('suppresses stale focus restoration after reopening shared-owner details', async () => {
    vi.useFakeTimers();
    popoverContentProps.mockClear();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    function SharedDetails() {
      const [open, setOpen] = useState<string | null>(null);
      return (
        <I18nProvider language="en">
          {['Alpha', 'Bravo'].map((label) => (
            <SessionDetailsTooltip
              key={label}
              session={{ sessionId: label, workspaceCwd: '/w' }}
              label={label}
              time=""
              completedUnread={false}
              ownerToken="overview"
              openOnClick={label === 'Alpha'}
              open={open === label}
              onOpenChange={(next) =>
                setOpen((current) =>
                  next ? label : current === label ? null : current,
                )
              }
            >
              <button type="button">
                {label === 'Alpha' ? 'Alpha details' : 'Bravo title'}
              </button>
            </SessionDetailsTooltip>
          ))}
        </I18nProvider>
      );
    }
    try {
      await act(async () => root.render(<SharedDetails />));
      const [detailsButton, hoverTitle] = container.querySelectorAll('button');
      await act(async () => detailsButton!.click());
      const copy = document.querySelector<HTMLElement>(
        '[role="dialog"] [data-web-shell-session-id-copy]',
      )!;
      expect(document.activeElement).toBe(copy);
      await act(async () =>
        copy.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        ),
      );
      await act(async () => vi.advanceTimersByTime(0));
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(detailsButton);
      await act(async () => detailsButton!.click());
      expect(document.activeElement).toBe(
        document.querySelector('[data-web-shell-session-id-copy]'),
      );
      const outgoingProps = popoverContentProps.mock.calls
        .filter(([props]) => props['aria-label'] === 'Alpha')
        .at(-1)![0];
      // Check our cancellation independently of Radix's outside-focus guard.
      // Radix 側の「外部フォーカス時のガード」とは独立に、こちらの実装による取り消しが効いているかを確認する。
      const closeEvent = new Event('closeAutoFocus', { cancelable: true });
      outgoingProps.onCloseAutoFocus(closeEvent);
      expect(closeEvent.defaultPrevented).toBe(true);
      await act(async () => {
        hoverTitle!.dispatchEvent(new Event('pointerover', { bubbles: true }));
        vi.advanceTimersByTime(300);
      });
      await act(async () => vi.advanceTimersByTime(0));
      expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
      expect(
        document.querySelector('[role="dialog"]')?.getAttribute('aria-label'),
      ).toBe('Bravo');
      expect(document.activeElement).toBe(hoverTitle);
    } finally {
      act(() => root.unmount());
    }
  });

  // 【補足】ホバーで開いた詳細の内容: 右側（side: 'right'）に表示され、タイトル・相対時刻・ワークスペース名
  // （title 属性にフルパス）・ブランチ名・接続クライアント数・吹き出しの矢印（svg）が含まれること。
  it('shows the same structured details on row hover', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{
              sessionId: 'session-1',
              workspaceCwd: '/work/qwen-code',
              clientCount: 2,
              branch: { name: 'codex/sidebar', baseBranch: 'main' },
            }}
            label="Improve sidebar"
            time="2 weeks ago"
            completedUnread={false}
          >
            <button type="button">Improve sidebar</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    await openDetails(container);

    expect(popoverContentProps).toHaveBeenLastCalledWith(
      expect.objectContaining({ side: 'right' }),
    );
    const details = document.querySelector('[role="dialog"]');
    expect(details?.textContent).toContain('Improve sidebar');
    expect(details?.textContent).toContain('2 weeks ago');
    expect(details?.textContent).toContain('qwen-code');
    expect(details?.querySelector('[title="/work/qwen-code"]')).not.toBeNull();
    expect(details?.textContent).toContain('codex/sidebar');
    expect(details?.textContent).toContain('2 client(s)');
    expect(details?.querySelector('svg path.fill-popover')).not.toBeNull();

    act(() => root.unmount());
  });

  // 【補足】git worktree がブランチなし（detached HEAD）の場合は、ブランチ名の代わりに worktree の識別名（slug）を表示すること。
  it('shows the worktree slug when a detached worktree has no branch', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              session={{
                sessionId: 'session-wt',
                workspaceCwd: '/work/repo',
                worktree: {
                  slug: 'swift-fox',
                  path: '/wt/swift-fox',
                  branch: '',
                },
              }}
              label="Detached worktree"
              time=""
              completedUnread={false}
            >
              <button type="button">Detached worktree</button>
            </SessionDetailsTooltip>
          </I18nProvider>,
        );
      });

      await openDetails(container);

      const details = document.querySelector('[role="dialog"]');
      expect(details?.textContent).toContain('swift-fox');
    } finally {
      act(() => root.unmount());
    }
  });

  // 【補足】サイドバーから workspaceLabel（例: 「No workspace」）が渡されたら、内部的な cwd（/internal/fallback）ではなく
  // そのラベルを表示すること（スタンドアロンセッションに内部パスを見せないため）。
  it('preserves the standalone workspace label from the sidebar', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SessionDetailsTooltip
              session={{
                sessionId: 'standalone',
                workspaceCwd: '/internal/fallback',
              }}
              label="Standalone"
              time=""
              completedUnread={false}
              workspaceLabel="No workspace"
            >
              <button type="button">Standalone</button>
            </SessionDetailsTooltip>
          </I18nProvider>,
        ),
      );
      await openDetails(container);
      const details = document.querySelector('[role="dialog"]');
      expect(details?.textContent).toContain('No workspace');
      expect(details?.textContent).not.toContain('/internal/fallback');
    } finally {
      act(() => root.unmount());
    }
  });

  // 【補足】セッションに紐付く PR を新しいリンクから順に表示し（配列の後ろほど新しい）、別タブ（target=_blank）で開くこと。
  // javascript: のような http(s) 以外の URL は除外すること（XSS 防止。PR バッジ側 SessionPrBadge と同じ規則）。
  it('shows the bound pull request as a link', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{
              sessionId: 'session-1',
              workspaceCwd: '/work/qwen-code',
              clientCount: 1,
              prs: [
                { number: 9500, url: 'https://github.com/o/r/pull/9500' },
                { number: 9517, url: 'https://github.com/o/r/pull/9517' },
                // A hand-edited sidecar can carry non-openable schemes; the
                // tooltip must filter them exactly like SessionPrBadge does.
                // 手で編集されたサイドカー（sidecar）ファイルには開けないスキームが入り得るので、
                // ツールチップでも SessionPrBadge と全く同じように除外しなければならない。
                { number: 9999, url: 'javascript:alert(1)' },
              ],
            }}
            label="Fix CI"
            time=""
            completedUnread={false}
          >
            <button type="button">Fix CI</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    await openDetails(container);

    const details = document.querySelector('[role="dialog"]');
    expect(details?.textContent).toContain('Pull Request #9517');
    expect(details?.textContent).toContain('Pull Request #9500');
    const link = details?.querySelector(
      'a[href="https://github.com/o/r/pull/9517"]',
    );
    expect(link).not.toBeNull();
    expect(link?.getAttribute('target')).toBe('_blank');
    // Latest binding listed first.
    // 最後に紐付けられたものが先頭に並ぶ。
    const links = details?.querySelectorAll('a[href*="/pull/"]');
    expect(links?.[0]?.getAttribute('href')).toBe(
      'https://github.com/o/r/pull/9517',
    );
    // Non-http(s) bindings are dropped, matching the badge surface.
    // http(s) 以外の紐付けは、バッジ表示と同じく除外される。
    expect(details?.querySelector('a[href="javascript:alert(1)"]')).toBeNull();
    expect(details?.textContent).not.toContain('#9999');

    act(() => root.unmount());
  });

  // 【補足】PR の状態（merged / closed / open / 不明）を GitHub 風のアイコンと色クラスで示すこと。
  // 画面上の文字は「Pull Request #番号」だけで、状態はスクリーンリーダー専用（sr-only）の「 · Merged」等で伝えること。
  // styles は CSS Modules（クラス名がビルド時に一意化される）なので、styles.xxx で実際のクラス名を参照して比較している。
  it('marks pull request state with GitHub-style icons', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{
              sessionId: 'session-1',
              workspaceCwd: '/work/qwen-code',
              clientCount: 1,
              prs: [
                {
                  number: 9500,
                  url: 'https://github.com/o/r/pull/9500',
                  state: 'merged',
                },
                {
                  number: 9501,
                  url: 'https://github.com/o/r/pull/9501',
                  state: 'closed',
                },
                {
                  number: 9502,
                  url: 'https://github.com/o/r/pull/9502',
                  state: 'open',
                },
                { number: 9503, url: 'https://github.com/o/r/pull/9503' },
              ],
            }}
            label="Fix CI"
            time=""
            completedUnread={false}
          >
            <button type="button">Fix CI</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    await openDetails(container);

    const details = document.querySelector('[role="dialog"]');
    const byNumber = (number: number) =>
      details?.querySelector(`a[href="https://github.com/o/r/pull/${number}"]`);
    const rowIcon = (number: number) =>
      byNumber(number)?.parentElement?.querySelector('svg');
    expect(rowIcon(9500)?.classList.contains('lucide-git-merge')).toBe(true);
    expect(rowIcon(9500)?.classList.contains(styles.sessionPrStateMerged)).toBe(
      true,
    );
    expect(
      rowIcon(9501)?.classList.contains('lucide-git-pull-request-closed'),
    ).toBe(true);
    expect(rowIcon(9501)?.classList.contains(styles.sessionPrStateClosed)).toBe(
      true,
    );
    expect(rowIcon(9502)?.classList.contains('lucide-git-pull-request')).toBe(
      true,
    );
    expect(rowIcon(9502)?.classList.contains(styles.sessionPrStateOpen)).toBe(
      true,
    );
    // A state-less binding keeps the neutral icon without a state color;
    // swapped or dropped state branches are the exact regression this pins.
    // 状態の無い紐付けは中立のアイコンのままで、状態色を付けない。
    // 状態の分岐が入れ替わったり抜け落ちたりする不具合こそ、このテストが防ぐ回帰（regression）である。
    expect(rowIcon(9503)?.classList.contains('lucide-git-pull-request')).toBe(
      true,
    );
    expect(rowIcon(9503)?.className).not.toContain('sessionPrState');

    // State lives in the icon; visible text stays the bare PR label, with an
    // sr-only " · State" suffix so screen readers keep the information.
    // 状態はアイコンで表し、見える文字は PR ラベルだけにする。ただしスクリーンリーダー向けに
    // sr-only の「 · 状態」接尾辞を付けて情報を失わないようにする。
    expect(byNumber(9500)?.textContent).toBe('Pull Request #9500 · Merged');
    expect(byNumber(9501)?.textContent).toBe('Pull Request #9501 · Closed');
    expect(byNumber(9502)?.textContent).toBe('Pull Request #9502');

    act(() => root.unmount());
  });

  // 【補足】紐付く PR が「閉じる（close する）」Issue の一覧表示を検証する:
  // 1. 新しい PR の Issue から順に並べ、同じ URL の Issue は新しい PR 側の情報（状態）を優先して 1 回だけ表示（重複除去）
  // 2. 番号が同じでも別リポジトリの Issue は別物として扱う（URL で判定）
  // 3. javascript: の PR は、その PR に属する Issue ごと除外。javascript: の Issue も除外
  // 4. 状態アイコン: completed=チェック、not_planned=斜線、open=緑の丸、状態不明=色なしの丸
  // 5. Issue のリンクは PR のリンクより後ろに並ぶ
  it('lists the issues the bound pull requests close, once each, with state icons', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{
              sessionId: 'session-1',
              workspaceCwd: '/work/qwen-code',
              clientCount: 1,
              // Binding order, not number order: the lower-numbered PR
              // was bound last and is therefore the newest.
              // 番号順ではなく紐付け順: 番号の小さい PR が最後に紐付けられたので、それが最も新しい。
              prs: [
                {
                  number: 9517,
                  url: 'https://github.com/o/r/pull/9517',
                  state: 'open',
                  issues: [
                    // The older PR's copy of #7 carries a stale state.
                    // 古い PR 側の #7 は古い状態を持っている。
                    {
                      number: 7,
                      url: 'https://github.com/o/r/issues/7',
                      state: 'open',
                    },
                    // Same number in another repository: a distinct issue.
                    // 別リポジトリの同じ番号: 別の Issue として扱う。
                    {
                      number: 7,
                      url: 'https://github.com/other-org/other-repo/issues/7',
                    },
                    {
                      number: 8,
                      url: 'https://github.com/o/r/issues/8',
                      state: 'not_planned',
                    },
                    { number: 9, url: 'https://github.com/o/r/issues/9' },
                    {
                      number: 10,
                      url: 'https://github.com/o/r/issues/10',
                      state: 'open',
                    },
                  ],
                },
                // A hand-edited sidecar can carry non-openable schemes; a
                // filtered PR takes its issues with it.
                // 手で編集されたサイドカーには開けないスキームが入り得る。除外された PR は、その Issue も道連れで除外される。
                {
                  number: 9998,
                  url: 'javascript:alert(1)',
                  issues: [
                    {
                      number: 5,
                      url: 'https://github.com/o/r/issues/5',
                      state: 'open',
                    },
                  ],
                },
                {
                  number: 9500,
                  url: 'https://github.com/o/r/pull/9500',
                  state: 'merged',
                  issues: [
                    // Newest PR: its copy of #7 wins the dedupe.
                    // 最新の PR: 重複除去ではこちらの #7 が採用される。
                    {
                      number: 7,
                      url: 'https://github.com/o/r/issues/7',
                      state: 'completed',
                    },
                    { number: 99, url: 'javascript:alert(1)' },
                    {
                      number: 11,
                      url: 'https://github.com/o/r/issues/11',
                      state: 'completed',
                    },
                  ],
                },
              ],
            }}
            label="Fix CI"
            time=""
            completedUnread={false}
          >
            <button type="button">Fix CI</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    await openDetails(container);

    const details = document.querySelector('[role="dialog"]');
    const issueLinks = details?.querySelectorAll('a[href*="/issues/"]');
    // Newest PR's issues first (binding order, not number order), then the
    // older PR's, minus the url-deduped copy of #7.
    // 最新の PR の Issue が先（番号順ではなく紐付け順）、次に古い PR の Issue。ただし URL で重複除去された #7 は除く。
    expect(
      [...(issueLinks ?? [])].map((link) => link.getAttribute('href')),
    ).toEqual([
      'https://github.com/o/r/issues/7',
      'https://github.com/o/r/issues/11',
      'https://github.com/other-org/other-repo/issues/7',
      'https://github.com/o/r/issues/8',
      'https://github.com/o/r/issues/9',
      'https://github.com/o/r/issues/10',
    ]);
    expect(details?.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(details?.textContent).not.toContain('Issue #99');
    expect(details?.textContent).not.toContain('Issue #5');
    const byNumber = (number: number) =>
      details?.querySelector(
        `a[href="https://github.com/o/r/issues/${number}"]`,
      );
    const rowIcon = (number: number) =>
      byNumber(number)?.parentElement?.querySelector('svg');
    expect(rowIcon(7)?.classList.contains('lucide-circle-check')).toBe(true);
    expect(
      rowIcon(7)?.classList.contains(styles.sessionIssueStateCompleted),
    ).toBe(true);
    expect(rowIcon(8)?.classList.contains('lucide-circle-slash')).toBe(true);
    expect(
      rowIcon(8)?.classList.contains(styles.sessionIssueStateNotPlanned),
    ).toBe(true);
    // State-less: the neutral glyph with no state color (an SVG's
    // className is an SVGAnimatedString in jsdom, so check the token list).
    // 状態なし: 中立のアイコンで状態色なし（jsdom では SVG の className が文字列ではなく SVGAnimatedString なので、
    // classList のトークン一覧で確認する）。
    expect(rowIcon(9)?.classList.contains('lucide-circle-dot')).toBe(true);
    for (const stateClass of [
      styles.sessionIssueStateOpen,
      styles.sessionIssueStateCompleted,
      styles.sessionIssueStateNotPlanned,
    ]) {
      expect(rowIcon(9)?.classList.contains(stateClass)).toBe(false);
    }
    // Open is the dominant live state: green circle-dot, no sr-only suffix.
    // open は最も一般的な進行中の状態: 緑の丸アイコンで、sr-only の接尾辞は付けない。
    expect(rowIcon(10)?.classList.contains('lucide-circle-dot')).toBe(true);
    expect(rowIcon(10)?.classList.contains(styles.sessionIssueStateOpen)).toBe(
      true,
    );
    expect(byNumber(7)?.textContent).toBe('Issue #7 · Completed');
    expect(byNumber(8)?.textContent).toBe('Issue #8 · Not planned');
    expect(byNumber(9)?.textContent).toBe('Issue #9');
    expect(byNumber(10)?.textContent).toBe('Issue #10');
    expect(byNumber(11)?.textContent).toBe('Issue #11 · Completed');
    // Issues follow the PR rows.
    // Issue は PR の行の後に続く。
    const links = [...(details?.querySelectorAll('a[href^="https://"]') ?? [])];
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      'https://github.com/o/r/pull/9500',
      'https://github.com/o/r/pull/9517',
      'https://github.com/o/r/issues/7',
      'https://github.com/o/r/issues/11',
      'https://github.com/other-org/other-repo/issues/7',
      'https://github.com/o/r/issues/8',
      'https://github.com/o/r/issues/9',
      'https://github.com/o/r/issues/10',
    ]);

    act(() => root.unmount());
  });

  // 【補足】SidebarHoverSuppressionContext が true の間（例: サイドバーのスクロール中やドラッグ中）のホバー抑止を検証する。手順:
  // 1. ホバー開始後、300ms 経つ前に抑止が始まったら、待機中（queued）のホバー表示は開かない
  // 2. 待機中に一瞬でも抑止されたら、抑止解除後に残り時間が経っても開かない（タイマーをやり直させる）
  // 3. 既にホバーで開いている詳細は、抑止が始まったら閉じる
  // 4. ただしクリックで開くモード（openOnClick）は抑止中でもクリックで開ける（明示的な操作は妨げない）
  it('suppresses queued and existing hover without blocking click details', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = async (suppressed: boolean, clickTriggered = false) => {
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <SidebarHoverSuppressionContext.Provider value={suppressed}>
              <SessionDetailsTooltip
                session={{
                  sessionId: 'hover-suppression',
                  workspaceCwd: '/workspace',
                }}
                label="Session"
                time=""
                completedUnread={false}
                openOnClick={clickTriggered}
              >
                <button type="button">Session row</button>
              </SessionDetailsTooltip>
            </SidebarHoverSuppressionContext.Provider>
          </I18nProvider>,
        ),
      );
    };
    try {
      await render(false);
      const row = container.querySelector('button')!;
      act(() => {
        row.dispatchEvent(new Event('pointerover', { bubbles: true }));
      });
      await render(true);
      await act(async () => {
        vi.advanceTimersByTime(300);
        await Promise.resolve();
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();

      await render(false);
      act(() => {
        row.dispatchEvent(new Event('pointerover', { bubbles: true }));
      });
      await render(true);
      await act(async () => {
        vi.advanceTimersByTime(100);
        await Promise.resolve();
      });
      await render(false);
      await act(async () => {
        vi.advanceTimersByTime(200);
        await Promise.resolve();
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();

      await openDetails(container);
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();

      await render(true);
      expect(document.querySelector('[role="dialog"]')).toBeNull();

      await render(true, true);
      act(() => {
        container.querySelector('button')!.click();
      });
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  // 【補足】行の中の操作ボタン（「More」）を押すと詳細は閉じ、その後ポータル内のメニュー項目（Rename）にホバーしても
  // 再び開かないこと。React のポータル内のイベントは React ツリー上の親（ツールチップ）へバブリングするため、
  // 対策しないとメニュー操作中に詳細ポップオーバーが重なって出てしまう。
  it('does not reopen after a row action opens its menu', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    const portalRoot = document.createElement('div');
    document.body.appendChild(container);
    document.body.appendChild(portalRoot);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{ sessionId: 'session-1', workspaceCwd: '/work/repo' }}
            label="Session"
            time=""
            completedUnread={false}
          >
            <div>
              <button
                type="button"
                onClick={(event) => event.stopPropagation()}
              >
                More
              </button>
              {createPortal(<button type="button">Rename</button>, portalRoot)}
            </div>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    const row = container.firstElementChild;
    const action = container.querySelector('button');
    const menuItem = portalRoot.querySelector('button');
    act(() => {
      row?.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    act(() => {
      action?.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      action?.click();
      vi.advanceTimersByTime(100);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    act(() => {
      menuItem?.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    act(() => root.unmount());
  });

  // 【補足】ホバーで開くパネルはポインター専用（キーボードのフォーカスだけでは開かない）で、
  // コピーボタンは tabIndex=-1（Tab 移動の対象外）、フォーカスはトリガーに残ること。
  // コピーを押すとセッション ID 全体がクリップボードに書かれ、アイコンがチェックに変わり（読み上げ用の aria-live 領域は sr-only）、
  // 2 秒後にコピーアイコンへ戻ることを確認する。
  it('copies the complete session ID from the pointer-only panel', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{
              sessionId: 'complete-session-id',
              workspaceCwd: '/work/qwen-code',
            }}
            label="Session"
            time=""
            completedUnread={false}
          >
            <button type="button">Session</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('button');
    await act(async () => {
      trigger?.focus();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    await openDetails(container);
    const copy = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy session ID"]',
    );
    expect(copy?.tabIndex).toBe(-1);
    expect(document.activeElement).toBe(trigger);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    await act(async () => {
      copy?.click();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith('complete-session-id');
    expect(copy?.querySelector('.lucide-check')).not.toBeNull();
    expect(document.querySelector('[aria-live="polite"]')?.className).toBe(
      'sr-only',
    );
    act(() => vi.advanceTimersByTime(2000));
    expect(copy?.querySelector('.lucide-copy')).not.toBeNull();
    act(() => root.unmount());
  });

  // 【補足】コピーを 2 回連続で押し、2 回目が先に成功、1 回目が後から失敗した場合でも、
  // 最新（2 回目）の結果である「成功」表示を保つこと（古い結果で表示を上書きしない競合状態対策）。
  it('keeps only the latest copy result', async () => {
    vi.useFakeTimers();
    const first = deferred<void>();
    const second = deferred<void>();
    const writeText = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{ sessionId: 'session-id', workspaceCwd: '/work/repo' }}
            label="Session"
            time=""
            completedUnread={false}
          >
            <button type="button">Session</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });
    await openDetails(container);
    const copy = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy session ID"]',
    );
    await act(async () => {
      copy?.click();
      copy?.click();
      second.resolve(undefined);
      await second.promise;
    });
    expect(copy?.querySelector('.lucide-check')).not.toBeNull();

    await act(async () => {
      first.reject(new Error('stale failure'));
      await first.promise.catch(() => undefined);
    });
    expect(copy?.querySelector('.lucide-check')).not.toBeNull();
    act(() => root.unmount());
  });

  // 【補足】コピー処理の完了前に詳細を閉じた場合、後から完了しても詳細を再表示しないこと。
  it('ignores a pending copy result after the details close', async () => {
    vi.useFakeTimers();
    const pending = deferred<void>();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockReturnValue(pending.promise) },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{ sessionId: 'session-id', workspaceCwd: '/work/repo' }}
            label="Session"
            time=""
            completedUnread={false}
          >
            <button type="button">Session</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });
    await openDetails(container);
    const trigger = container.querySelector<HTMLButtonElement>('button');
    const copy = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy session ID"]',
    );
    await act(async () => {
      copy?.click();
      trigger?.click();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    await act(async () => {
      pending.resolve(undefined);
      await pending.promise;
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    act(() => root.unmount());
  });

  // 【補足】navigator.clipboard が無い（またはコピーに失敗した）場合、「Failed to copy session ID」と表示すること。
  // このテストでは clipboard を定義しないので、失敗経路を通る。
  it('reports clipboard failures', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{ sessionId: 'session-id', workspaceCwd: '/work/repo' }}
            label="Session"
            time=""
            completedUnread={false}
          >
            <button type="button">Session</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    await openDetails(container);
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Copy session ID"]',
        )
        ?.click();
    });

    expect(document.body.textContent).toContain('Failed to copy session ID');
    act(() => root.unmount());
  });

  // 【補足】タッチ（pointerType='touch'）のホバー相当イベントでは開かず、ペンとマウスのホバーでは開くこと。
  // タッチ端末ではタップ時に pointerover も発生するため、そのまま開くとタップのたびに詳細が出てしまう。
  // jsdom の MouseEvent には pointerType が無いので Object.defineProperty で後付けしている。
  it('ignores touch pointerenter while keeping pen and mouse hover working', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionDetailsTooltip
            session={{ sessionId: 'touch-session', workspaceCwd: '/work/repo' }}
            label="Touch Session"
            time=""
            completedUnread={false}
          >
            <button type="button">Touch Session</button>
          </SessionDetailsTooltip>
        </I18nProvider>,
      );
    });

    const trigger = container.querySelector('button')!;
    const touchEnter = new MouseEvent('pointerover', { bubbles: true });
    Object.defineProperty(touchEnter, 'pointerType', { value: 'touch' });
    await act(async () => {
      trigger.dispatchEvent(touchEnter);
      vi.advanceTimersByTime(400);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    const penEnter = new MouseEvent('pointerover', { bubbles: true });
    Object.defineProperty(penEnter, 'pointerType', { value: 'pen' });
    await act(async () => {
      trigger.dispatchEvent(penEnter);
      vi.advanceTimersByTime(300);
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    // Close and confirm mouse hover also opens.
    // いったん閉じて、マウスのホバーでも開くことを確認する。
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    const mouseEnter = new MouseEvent('pointerover', { bubbles: true });
    Object.defineProperty(mouseEnter, 'pointerType', { value: 'mouse' });
    await act(async () => {
      trigger.dispatchEvent(mouseEnter);
      vi.advanceTimersByTime(300);
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    act(() => root.unmount());
    container.remove();
  });

  // 【補足】PR 自動修正（autofix-pr）ボタンの表示条件と動作:
  // 1. open の PR 行にだけボタンを出し、merged の PR には出さない（3 件中 2 件）
  // 2. 既に監視（watch）中の PR #9517 は「Watching」、未監視の #9501 は「Autofix」と表示する
  // 3. 「Autofix」を押すと '/autofix-pr <PR URL>' を実行する新しいセッションを開始し、詳細を閉じる
  // 4. 「Watching」を押すと監視画面を開く（openWatch）
  // 5. readOnly（閲覧専用）の場合はボタンを一切出さない
  // AutofixPrContext.Provider で、監視一覧（lists）とその索引（indexAutofixPrWatches の結果）を持つ偽のコンテキストを渡している。
  it('shows autofix-pr actions on open PR rows and hides them for merged or read-only rows', async () => {
    vi.useFakeTimers();
    const startInNewSession = vi.fn().mockResolvedValue(undefined);
    const openWatch = vi.fn().mockResolvedValue(undefined);
    const lists = new Map([
      [
        '',
        {
          available: true,
          watches: [
            {
              pr: 9517,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/9517',
              headRefName: 'feat',
              headSha: 'a'.repeat(40),
              pushes: 1,
              maxPushes: 10,
              session: 'watch-session',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: true,
              lastRound: null,
              stopped: null,
              watch: {
                every: 2,
                reply: true,
                instructions: '',
                task: 'feedc0ffee12',
              },
              ended: null,
              needsHuman: [],
              worktreeExists: true,
              fix: null,
            },
          ],
        },
      ],
    ]);
    const ctx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(
        lists,
        new Map([['', '/work/qwen-code']]),
      ),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession,
      openWatch,
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={ctx}>
            <SessionDetailsTooltip
              session={{
                sessionId: 'session-1',
                workspaceCwd: '/work/qwen-code',
                clientCount: 1,
                prs: [
                  {
                    number: 9500,
                    url: 'https://github.com/o/r/pull/9500',
                    state: 'merged',
                  },
                  {
                    number: 9501,
                    url: 'https://github.com/o/r/pull/9501',
                    state: 'open',
                  },
                  {
                    number: 9517,
                    url: 'https://github.com/o/r/pull/9517',
                    state: 'open',
                  },
                ],
              }}
              label="Fix CI"
              time=""
              completedUnread={false}
            >
              <button type="button">Fix CI</button>
            </SessionDetailsTooltip>
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });

    await openDetails(container);
    const actions = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-testid="autofix-pr-action"]',
      ),
    );
    expect(actions).toHaveLength(2);
    expect(actions[0]?.textContent).toBe('Watching');
    expect(actions[1]?.textContent).toBe('Autofix');

    await act(async () => {
      actions[1]!.click();
      await Promise.resolve();
    });
    expect(startInNewSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/o/r/pull/9501',
      workspaceCwd: '/work/qwen-code',
      sessionTitle: 'Autofix PR #9501',
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    await openDetails(container);
    const watchPill = document.querySelector<HTMLButtonElement>(
      '[data-testid="autofix-pr-action"][data-autofix-pr-state="watching"]',
    );
    await act(async () => {
      watchPill!.click();
      await Promise.resolve();
    });
    expect(openWatch).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'watching' }),
    );

    act(() => {
      root.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={ctx}>
            <SessionDetailsTooltip
              session={{
                sessionId: 'session-1',
                workspaceCwd: '/work/qwen-code',
                clientCount: 1,
                prs: [
                  {
                    number: 9501,
                    url: 'https://github.com/o/r/pull/9501',
                    state: 'open',
                  },
                ],
              }}
              label="Fix CI"
              time=""
              completedUnread={false}
              readOnly
            >
              <button type="button">Fix CI</button>
            </SessionDetailsTooltip>
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });
    await openDetails(container);
    expect(
      document.querySelector('[data-testid="autofix-pr-action"]'),
    ).toBeNull();

    act(() => root.unmount());
  });

  // 【補足】クリックで開いたとき、DOM 上でコピーボタンより前に自動修正ボタンがあっても、
  // 初期フォーカスは「最初のフォーカス可能要素」ではなくコピーボタンに当たること。
  it('keeps click-opened focus on Copy Session ID even when open PR autofix buttons precede it', () => {
    const lists = new Map([['', { available: true, watches: [] }]]);
    const ctx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(
        lists,
        new Map([['', '/work/qwen-code']]),
      ),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      openWatch: vi.fn().mockResolvedValue(undefined),
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={ctx}>
            <SessionDetailsTooltip
              session={{
                sessionId: 'session-focus-1',
                workspaceCwd: '/work/qwen-code',
                clientCount: 1,
                prs: [
                  {
                    number: 9501,
                    url: 'https://github.com/o/r/pull/9501',
                    state: 'open',
                  },
                ],
              }}
              label="Fix CI"
              time=""
              completedUnread={false}
              openOnClick
            >
              <button type="button">Fix CI</button>
            </SessionDetailsTooltip>
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('button')!;
    act(() => {
      trigger.click();
    });
    expect(
      document.querySelector('[data-testid="autofix-pr-action"]'),
    ).not.toBeNull();
    expect(
      document.activeElement?.hasAttribute('data-web-shell-session-id-copy'),
    ).toBe(true);
    expect(document.activeElement?.getAttribute('aria-label')).toBe(
      'Copy session ID',
    );
    act(() => root.unmount());
  });
});
