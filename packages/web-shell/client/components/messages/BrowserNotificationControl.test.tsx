// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useBrowserNotificationSettings } from '../../browser-notification-settings-context';
import { I18nProvider } from '../../i18n';
import { BrowserNotificationControl } from './BrowserNotificationControl';
import { ToolApproval } from './ToolApproval';

// 【補足】このファイルの役割: ブラウザ通知（タスク完了などを OS 通知で知らせる機能）の
// ヘルプポップアップ付きボタン BrowserNotificationControl の DOM テスト。
// このボタンはツール実行承認カード（ToolApproval.tsx）に showBrowserNotifications 指定時のみ表示される。
// 主な検証観点:
//   - ホバー/キーボードでの開閉、Escape でのクローズとフォーカス復帰（アクセシビリティ）
//   - 通知の有効状態・エラー・永続化不可の表示
//   - 権限リクエスト中（pending）にポップアップが勝手に閉じないこと
//   - 承認カードのグローバルショートカット（Escape で拒否など）を邪魔しないこと
// 通知設定のコンテキスト（useBrowserNotificationSettings）はモックし、settings オブジェクトで状態を操作する。
// フェイクタイマー（vi.useFakeTimers）で、ポインタ離脱後の閉じる遅延（約 250ms）を即座に進めている。

// 【補足】通知設定フックをモック化し、各テストで返す値を差し替えられるようにする。
vi.mock('../../browser-notification-settings-context', () => ({
  useBrowserNotificationSettings: vi.fn(),
}));

// 【補足】useBrowserNotificationSettings() が返す設定状態のモック。
// enabled: 通知 ON / permission: ブラウザの通知許可状態（unavailable は API 非対応）/
// pending: 許可リクエスト中 / persistent: 設定を保存できるか / error: 通知の表示に失敗したか。
const settings = {
  enabled: true,
  permission: 'granted' as NotificationPermission | 'unavailable',
  pending: false,
  persistent: true,
  error: false,
  setEnabled: vi.fn(async () => {}),
  requestPermissionOnce: vi.fn(),
  refreshPermission: vi.fn(),
  syncLanguage: vi.fn(),
};
let root: Root;
let container: HTMLDivElement;
// 【補足】selector はトリガーボタン、popup はポータル（document.body 直下）に描画されるヘルプの要素。
const selector = '[aria-label="Task notifications"]';
const popup = '[data-web-shell-notification-help]';
function render(node: ReactNode = <BrowserNotificationControl />) {
  act(() => root.render(<I18nProvider language="en">{node}</I18nProvider>));
}
function trigger() {
  return container.querySelector<HTMLButtonElement>(selector)!;
}
// 【補足】hover / leave はポインタの出入りを再現するヘルパー。leave は閉じるまでの遅延タイマーを
// 250ms 進めるところまで行う。escape は指定要素で Escape キーを押す。
function hover() {
  act(() =>
    trigger().dispatchEvent(new MouseEvent('pointerover', { bubbles: true })),
  );
}
function leave() {
  act(() =>
    trigger().dispatchEvent(
      new MouseEvent('pointerout', {
        bubbles: true,
        relatedTarget: document.body,
      }),
    ),
  );
  act(() => vi.advanceTimersByTime(250));
}
function escape(target: Element = trigger()) {
  act(() =>
    target.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  Object.assign(settings, {
    enabled: true,
    permission: 'granted',
    pending: false,
    persistent: true,
    error: false,
  });
  settings.setEnabled.mockReset().mockResolvedValue(undefined);
  vi.mocked(useBrowserNotificationSettings).mockReturnValue(settings);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// 【補足】このボタンはトグル（aria-pressed）ではなく、ダイアログ型ポップアップを開くボタン
// （aria-haspopup="dialog"）としてスクリーンリーダーに伝わることを検証する。
it('describes a help popup rather than a settings toggle', () => {
  render();
  expect(trigger().hasAttribute('aria-pressed')).toBe(false);
  expect(trigger().getAttribute('aria-haspopup')).toBe('dialog');
  hover();
  expect(trigger().getAttribute('aria-expanded')).toBe('true');
});

// 【補足】ポップアップ内にフォーカスがある状態で Escape → 閉じてトリガーにフォーカスを戻す。
// その後再ホバーで開いたものは、ポインタ離脱で正しく閉じる（前回の状態が残らない）ことを検証する。
it('restores focus on Escape and still closes a re-hovered popup on pointer leave', () => {
  render();
  hover();
  const help = document.querySelector<HTMLElement>(popup)!;
  act(() => help.focus());
  escape(help);
  expect(document.querySelector(popup)).toBeNull();
  expect(document.activeElement).toBe(trigger());
  hover();
  expect(document.querySelector(popup)).not.toBeNull();
  leave();
  expect(document.querySelector(popup)).toBeNull();
  expect(document.activeElement).toBe(trigger());
});

// 【補足】キーボード操作でトリガーやポップアップにフォーカスがある間は、ポインタが離れても閉じない
// （キーボード利用者が読んでいる途中で消えないようにするため）。
it('keeps keyboard-focused trigger and content open across the close timer', () => {
  render();
  act(() => trigger().focus());
  leave();
  expect(document.querySelector(popup)).not.toBeNull();
  const help = document.querySelector<HTMLElement>(popup)!;
  act(() => help.focus());
  leave();
  expect(document.querySelector(popup)).not.toBeNull();
});

// 【補足】フォーカスが無い通常のホバーなら、ポインタ離脱で閉じる。
it('closes on pointer leave when neither trigger nor content has focus', () => {
  render();
  hover();
  leave();
  expect(document.querySelector(popup)).toBeNull();
});

// 【補足】通知の表示に失敗（error=true）しても「有効」状態の表示は維持し、エラーは別の文言で出す。
it('keeps enabled status and separately reports a delivery error', () => {
  settings.error = true;
  render();
  hover();
  const help = document.querySelector(popup)!;
  expect(help.querySelector('[role="status"]')?.textContent).toBe(
    'Enabled for this site.',
  );
  expect(help.textContent).toContain('Unable to enable or show notifications.');
});

// 【補足】設定を保存できない環境（persistent=false）では「現在のページのみ有効」と説明する。
it('explains when the preference cannot persist', () => {
  settings.persistent = false;
  render();
  hover();
  expect(document.querySelector(popup)?.textContent).toContain(
    'This setting is saved for the current page only.',
  );
});

// 【補足】通知が未許可（permission='default'）の状態で「許可」ボタンを押した場合の流れを検証する。
//   1. setEnabled 内で pending=true にして再描画し、ボタンが disabled になる
//   2. ブラウザの許可ダイアログ表示でフォーカスが外れ（blur）、ポインタが離れても閉じない
//   3. grant() で許可が下りたら、トリガーにフォーカスを戻し「有効」と表示する
// mockImplementation で毎回 settings のコピーを返し、React が状態変化を検知できるようにしている。
it('keeps authorization help open through pending blur and restores focus after grant', async () => {
  settings.enabled = false;
  settings.permission = 'default';
  vi.mocked(useBrowserNotificationSettings).mockImplementation(() => ({
    ...settings,
  }));
  let grant!: () => void;
  settings.setEnabled.mockImplementation(async () => {
    settings.pending = true;
    render();
    await new Promise<void>((resolve) => {
      grant = resolve;
    });
    settings.pending = false;
    settings.enabled = true;
    settings.permission = 'granted';
    render();
  });
  render();
  hover();
  const allow = document.querySelector<HTMLButtonElement>(`${popup} button`)!;
  act(() => allow.focus());
  act(() => allow.click());
  expect(allow.disabled).toBe(true);
  act(() => allow.blur());
  act(() =>
    document.querySelector(popup)!.dispatchEvent(
      new MouseEvent('pointerout', {
        bubbles: true,
        relatedTarget: document.body,
      }),
    ),
  );
  act(() => vi.advanceTimersByTime(250));
  expect(document.querySelector(popup)).not.toBeNull();
  await act(async () => grant());
  expect(document.activeElement).toBe(trigger());
  expect(document.querySelector('[role="status"]')?.textContent).toBe(
    'Enabled for this site.',
  );
});

// 【補足】Enter / Space / ↓ キーでヘルプを開き、ポータル先のポップアップ本体にフォーカスを移す。
// キーの既定動作は preventDefault される。
it.each(['Enter', ' ', 'ArrowDown'])(
  'opens help with %s and focuses the portaled content',
  (key) => {
    render();
    act(() => trigger().focus());
    const event = new KeyboardEvent('keydown', {
      key,
      bubbles: true,
      cancelable: true,
    });
    act(() => trigger().dispatchEvent(event));
    act(() => vi.advanceTimersByTime(20));
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(document.querySelector(popup));
  },
);

// 【補足】トリガーにフォーカスがあっても、Ctrl+B などのグローバルショートカットの keydown が
// window まで伝播する（stopPropagation で握りつぶさない）ことを、開いた状態・閉じた状態の両方で検証する。
it('preserves global shortcuts from the trigger with help open and closed', () => {
  render();
  act(() => trigger().focus());
  const listener = vi.fn();
  window.addEventListener('keydown', listener);
  try {
    for (const open of [true, false]) {
      if (!open) escape();
      listener.mockClear();
      act(() =>
        trigger().dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'b',
            ctrlKey: true,
            bubbles: true,
          }),
        ),
      );
      expect(listener).toHaveBeenCalledOnce();
    }
  } finally {
    window.removeEventListener('keydown', listener);
  }
});

// 【補足】ホバーで開いただけのヘルプを Escape で閉じた場合、入力中のテキストエリアから
// フォーカスを奪わない（トリガーへ戻すのはフォーカスがポップアップ側にあったときだけ）。
it('keeps unrelated input focus when Escape closes hover-opened help', () => {
  render();
  const input = document.createElement('textarea');
  container.append(input);
  act(() => input.focus());
  hover();
  escape(input);
  expect(document.querySelector(popup)).toBeNull();
  expect(document.activeElement).toBe(input);
});

// 【補足】ヘルプがホバーで開いている間も、承認カード内の操作要素（data-plan-interactive /
// data-approval-shortcuts-ignore 属性付き）で Enter / Space を押したときの本来の動作を
// 妨げない（preventDefault しない）ことを検証する。
it.each(['data-plan-interactive', 'data-approval-shortcuts-ignore'])(
  'preserves native activation of %s controls while help is hover-open',
  (attribute) => {
    render(
      <ToolApproval
        request={{
          id: 'diff',
          content: [
            { type: 'diff', path: 'test.ts', oldText: 'a', newText: 'b' },
          ],
          options: [{ id: 'cancel', label: 'Reject', kind: 'reject_once' }],
        }}
        onConfirm={vi.fn()}
        showBrowserNotifications
      />,
    );
    const target = container.querySelector<HTMLElement>(
      '[data-plan-interactive]',
    )!;
    target.removeAttribute('data-plan-interactive');
    target.setAttribute(attribute, '');
    target.tabIndex = 0;
    act(() => target.focus());
    hover();
    for (const key of ['Enter', ' ']) {
      const event = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      });
      act(() => target.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
    }
  },
);

// 【補足】通知ボタンは showBrowserNotifications 指定時（デーモン接続の承認カード）のみ表示される。
// 1 回目の Escape はヘルプを閉じるだけで、2 回目の Escape で承認カード本来の「拒否（cancel）」が
// 実行されることを検証する（Escape を二重に消費しない）。
it('exposes the control only on daemon-backed approval cards and preserves a second Escape', () => {
  const onConfirm = vi.fn();
  const request = {
    id: 'request',
    content: [],
    options: [{ id: 'cancel', label: 'Reject', kind: 'reject_once' as const }],
  };
  render(<ToolApproval request={request} onConfirm={onConfirm} />);
  expect(trigger()).toBeNull();
  render(
    <ToolApproval
      request={request}
      onConfirm={onConfirm}
      showBrowserNotifications
    />,
  );
  act(() => trigger().focus());
  escape();
  expect(onConfirm).not.toHaveBeenCalled();
  expect(document.querySelector(popup)).toBeNull();
  escape();
  expect(onConfirm).toHaveBeenCalledWith('request', 'cancel');
});
