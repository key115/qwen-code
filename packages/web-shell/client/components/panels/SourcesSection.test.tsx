// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { SourcesSection, type SourcesState } from './SourcesSection';

// 【補足】このファイルの役割: SourcesSection.tsx（環境パネル EnvironmentPanel.tsx 内に表示される、
// セッションの参照ソース一覧セクション）の「ソース追加」ボタンの表示条件を検証する。
// - ソース追加ボタンは既定で隠されており、URL に ?addSource=1 を付けたときだけ表示される
//   （SourcesSection.tsx の isAddSourceEnabled()）。この「隠し機能」が誤って常時表示に
//   戻ったり、URL パラメータで出せなくなったりする回帰を防ぐ。

// 【補足】IS_REACT_ACT_ENVIRONMENT=true は「このテスト環境では act() を使う」と React に伝える
// グローバルフラグ。設定しないと act() 使用時に警告が出る。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】各テスト後に描画を片付け、URL を '/' に戻す。URL を戻さないと ?addSource=1 が
// 次のテストに残り、「既定では非表示」の検証が誤って失敗する。
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  window.history.replaceState({}, '', '/');
});

// 【補足】SourcesState（useSessionSources フックの戻り値型）の最小構成のスタブ。
// ソース機能が使える（supported: true）・読み込み済み・ソース 0 件の状態を表し、
// 操作関数（refresh / upsert / remove）は呼ばれても何もしない vi.fn() にしている。
function supportedState(): SourcesState {
  return {
    supported: true,
    sources: [],
    owner: { isCurrent: () => true },
    revision: 1,
    hydrated: true,
    loading: false,
    error: null,
    refresh: vi.fn(),
    upsert: vi.fn(),
    remove: vi.fn(),
  };
}

// 【補足】英語 UI で SourcesSection を描画し、検索用にコンテナ要素を返すヘルパー。
// URL パラメータは描画時に読まれるため、テスト側は mount() の前に URL を設定する。
function mount(): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <SourcesSection state={supportedState()} />
      </I18nProvider>,
    );
  });
  return container;
}

// 【補足】ソース追加ボタン（aria-label="Add source"）の表示/非表示を、URL パラメータの有無で確認する。
describe('SourcesSection add-source button', () => {
  it('is hidden by default', () => {
    const el = mount();
    expect(el.querySelector('button[aria-label="Add source"]')).toBeNull();
  });

  it('appears when the addSource URL parameter is set', () => {
    window.history.replaceState({}, '', '/?addSource=1');
    const el = mount();
    expect(el.querySelector('button[aria-label="Add source"]')).not.toBeNull();
  });
});
