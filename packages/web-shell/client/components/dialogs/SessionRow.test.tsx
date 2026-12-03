// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionSummary } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { dp } from './dialogStyles';
import { SessionRow } from './SessionRow';

// 【補足】このファイルの役割: SessionRow.tsx（セッション一覧の 1 行を描画する共通コンポーネント）のテスト。
// SessionRow は ResumeDialog.tsx・DeleteSessionDialog.tsx・ReleaseSessionDialog.tsx から使われるため、
// 行の基本表示（タイトル・メタ情報）、紐付いた PR バッジ、WAI-ARIA 属性（aria-selected / aria-current）、
// 現在セッションの表示、leading/trailing スロット、クリック/マウス移動のコールバックを個別に検証する。

// 【補足】act() 前提の環境であることを React に伝える。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】テスト用のセッション概要。clientCount=2（接続中クライアント数）はメタ情報行に表示される。
const session = {
  sessionId: 'sess-1234abcd',
  displayName: 'My Session',
  updatedAt: '2026-01-01T00:00:00.000Z',
  clientCount: 2,
  hasActivePrompt: true,
} as unknown as DaemonSessionSummary;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】任意の JSX を I18nProvider（英語）で包んで描画するヘルパー。
function mount(node: React.ReactNode) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<I18nProvider language="en">{node}</I18nProvider>);
  });
}

// 【補足】描画された行要素（role="option"）を取得する。
function row(): HTMLElement {
  return container!.querySelector('[role="option"]')!;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe('SessionRow', () => {
  // 【補足】行が role="option" で描画され、表示名とメタ情報（クライアント数）を含むことを検証する。
  it('renders an option with the title and metadata', () => {
    mount(
      <SessionRow
        session={session}
        active={false}
        current={false}
        onClick={vi.fn()}
        onActivate={vi.fn()}
      />,
    );
    expect(row().getAttribute('role')).toBe('option');
    expect(row().textContent).toContain('My Session');
    // clientCount surfaces in the meta line.
    // clientCount はメタ情報行に表示される。
    expect(row().textContent).toContain('2');
  });

  // 【補足】セッションに PR が複数紐付いている場合、最新の PR（#9517）へのリンクと残り件数（+1）のバッジを表示し、
  // バッジのクリックが行の選択（onClick）を発火しないことを検証する（リンクを開くだけでセッションが切り替わらないように）。
  it('renders the bound PR badge (latest + overflow) without triggering row selection', () => {
    const onClick = vi.fn();
    const withPrs = {
      ...session,
      prs: [
        { number: 9500, url: 'https://github.com/o/r/pull/9500' },
        { number: 9517, url: 'https://github.com/o/r/pull/9517' },
      ],
    } as unknown as DaemonSessionSummary;
    mount(
      <SessionRow
        session={withPrs}
        active={false}
        current={false}
        onClick={onClick}
        onActivate={vi.fn()}
      />,
    );
    const badge = row().querySelector<HTMLAnchorElement>(
      'a[href="https://github.com/o/r/pull/9517"]',
    );
    expect(badge).not.toBeNull();
    expect(badge!.textContent).toBe('#9517 +1');
    act(() => {
      badge!.click();
    });
    expect(onClick).not.toHaveBeenCalled();
  });

  // 【補足】PR が紐付いていなければリンク（バッジ）を描画しないことを検証する。
  it('renders no badge when the session has no bound PR', () => {
    mount(
      <SessionRow
        session={session}
        active={false}
        current={false}
        onClick={vi.fn()}
        onActivate={vi.fn()}
      />,
    );
    expect(row().querySelector('a')).toBeNull();
  });

  // 【補足】aria-selected の既定値はハイライト位置（active）ではなく現在セッション（current）に従い、
  // 明示的な ariaSelected prop があればそれが優先されることを、3 パターンを順に描画し直して検証する。
  it('defaults aria-selected to `current` (not the roving highlight), explicit value wins', () => {
    // The roving highlight must NOT be announced as "selected" — per WAI-ARIA
    // it is conveyed by aria-activedescendant, while aria-selected marks the
    // chosen value (here: the current session, also exposed via aria-current).
    //
    // 日本語
    // 移動するハイライトを「選択済み」として読み上げさせてはならない。WAI-ARIA ではハイライトは
    // aria-activedescendant で伝え、aria-selected は選ばれた値（ここでは現在のセッション。aria-current でも公開）を示す。
    mount(
      <SessionRow
        session={session}
        active={true}
        current={false}
        onClick={vi.fn()}
        onActivate={vi.fn()}
      />,
    );
    expect(row().getAttribute('aria-selected')).toBe('false');
    expect(row().getAttribute('aria-current')).toBeNull();

    act(() => root?.unmount());
    container?.remove();
    mount(
      <SessionRow
        session={session}
        active={false}
        current={true}
        onClick={vi.fn()}
        onActivate={vi.fn()}
      />,
    );
    expect(row().getAttribute('aria-selected')).toBe('true');
    expect(row().getAttribute('aria-current')).toBe('true');

    act(() => root?.unmount());
    container?.remove();
    // Multi-select: an explicit ariaSelected (checked state) wins over current.
    // 複数選択: 明示的な ariaSelected（チェック状態）が current より優先される。
    mount(
      <SessionRow
        session={session}
        active={true}
        ariaSelected={false}
        current={true}
        onClick={vi.fn()}
        onActivate={vi.fn()}
      />,
    );
    expect(row().getAttribute('aria-selected')).toBe('false');
  });

  // 【補足】現在セッションの行に 'dialog-current' クラスが付き、currentLabel が title 属性（ツールチップ）になることを検証する。
  it('marks the current session and exposes the label as a tooltip', () => {
    mount(
      <SessionRow
        session={session}
        active={false}
        current={true}
        currentLabel="current"
        onClick={vi.fn()}
        onActivate={vi.fn()}
      />,
    );
    expect(row().className).toContain(dp('dialog-current'));
    expect(row().getAttribute('title')).toBe('current');
  });

  // 【補足】ダイアログごとの差分を差し込む leading（例: チェックボックス）/ trailing（例: 状態表示）スロットが描画されることを検証する。
  it('renders leading and trailing slots', () => {
    mount(
      <SessionRow
        session={session}
        active={false}
        current={false}
        leading={<span data-testid="lead">[x]</span>}
        trailing={<span data-testid="trail">inactive</span>}
        onClick={vi.fn()}
        onActivate={vi.fn()}
      />,
    );
    expect(container!.querySelector('[data-testid="lead"]')).not.toBeNull();
    expect(container!.querySelector('[data-testid="trail"]')).not.toBeNull();
  });

  // 【補足】クリックで onClick（選択）、マウス移動で onActivate（ハイライト移動）がそれぞれ 1 回呼ばれることを検証する。
  it('fires onClick and onActivate', () => {
    const onClick = vi.fn();
    const onActivate = vi.fn();
    mount(
      <SessionRow
        session={session}
        active={false}
        current={false}
        onClick={onClick}
        onActivate={onActivate}
      />,
    );
    act(() => {
      row().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    act(() => {
      row().dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    });
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onActivate).toHaveBeenCalledTimes(1);
  });
});
