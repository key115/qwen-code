// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import { ModelRefreshControl, ModelRefreshError } from './ModelRefreshControl';

// 【補足】このファイルの役割: ModelRefreshControl.tsx のテスト。モデル一覧の「再取得」アイコンボタン
// （ModelRefreshControl）と、再取得失敗時のエラー表示（ModelRefreshError）を検証する。
// state.refresh はモデル一覧を取り直す関数、refreshing は取得中フラグ、error は失敗メッセージ。
// refresh 関数は vi.fn() のモックで、呼ばれたかどうかだけを確認する。

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: ReactNode) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<I18nProvider language="en">{node}</I18nProvider>);
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe('ModelRefreshControl', () => {
  // 【補足】文字ラベルを持たないアイコンボタンなので、スクリーンリーダー用の aria-label が必須であることを確認する。
  it('renders an icon button labeled for refresh', () => {
    const refresh = vi.fn();
    mount(<ModelRefreshControl state={{ refresh, refreshing: false }} />);

    const button = container!.querySelector('button');
    expect(button).not.toBeNull();
    expect(button!.getAttribute('aria-label')).toBe('Refresh models');
    expect(button!.textContent).toBe('');
    expect(button!.querySelector('svg')).not.toBeNull();
  });

  // 【補足】取得中は二重実行を防ぐため disabled になり、アイコンが回転（animate-spin）すること。
  it('spins and disables the icon while refreshing', () => {
    mount(
      <ModelRefreshControl state={{ refresh: vi.fn(), refreshing: true }} />,
    );

    const button = container!.querySelector('button');
    expect(button!.disabled).toBe(true);
    expect(button!.getAttribute('aria-label')).toBe('Refreshing models…');
    expect(button!.querySelector('.animate-spin')).not.toBeNull();
  });

  it('invokes refresh from the icon button', () => {
    const refresh = vi.fn();
    mount(<ModelRefreshControl state={{ refresh, refreshing: false }} />);

    act(() => container!.querySelector('button')!.click());
    expect(refresh).toHaveBeenCalledOnce();
  });

  // 【補足】refresh 関数が渡されない（再取得非対応の環境）ならボタンを描画しないこと。
  it('does not render when refresh is unavailable', () => {
    mount(<ModelRefreshControl state={{ refreshing: false }} />);
    expect(container!.querySelector('button')).toBeNull();
  });
});

describe('ModelRefreshError', () => {
  // 【補足】error があれば role="alert"（読み上げ対象）として原因付きメッセージを出すこと。
  it('shows the failure after an icon refresh', () => {
    mount(
      <ModelRefreshError
        state={{
          refresh: vi.fn(),
          refreshing: false,
          error: 'Catalog offline',
        }}
      />,
    );

    const alert = container!.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe(
      'Unable to refresh models: Catalog offline',
    );
  });
});
