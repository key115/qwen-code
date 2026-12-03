// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell のサイドバー（WebShellSidebar）下部フッターにある
// バージョン表示（例: "v1.2.3"）と、設定・デーモン状態・折りたたみなどのアクションボタンの
// レイアウトを検証する UI テスト。
// - サイドバーの幅（localStorage に保存された値）を変えて何度もマウントし、
//   狭い幅ではボタンがアイコンのみ（ラベル非表示）になっても、バージョン表示がボタン行と
//   別の行に分かれて押し出されないことを確認する。
// - 依存するデーモン接続用 React フック（daemon-react-sdk）やセッションカタログのフックは
//   ../../test/sidebarHarness.ts の共通モックで置き換え、実際のデーモンなしで描画できるようにしている。
// - 先頭の `@vitest-environment jsdom` 指定により、ブラウザ DOM を模した jsdom 上で実行される。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type Root } from 'react';
import { createRoot } from 'react-dom/client';
import {
  DAEMON_APPROVAL_MODES,
  createSidebarMocks,
  installSidebarDomShims,
  sidebarSessionPage,
  staticSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

// 【補足】サイドバーが参照するデーモン状態のモック一式。接続情報（capabilities）に
// qwenCodeVersion '1.2.3' を入れることで、フッターに "v1.2.3" が表示される前提を作る。
const mocks = createSidebarMocks({
  connectionCapabilities: { qwenCodeVersion: '1.2.3', features: [] },
});

// 【補足】vi.mock() はモジュールの差し替え（Java でいう Mockito のモックを、import 単位で行うイメージ）。
// vitest が import より前に巻き上げ（hoist）て実行する。各フックは `() => mocks.xxx` のように
// 描画時に参照する遅延アロー関数にしており、毎回同じオブジェクトを返す。描画のたびに新しい
// オブジェクトを返すと、jsdom 上で Radix のポップアップ位置計算が無限ループする既知問題があるため。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
}));

// 【補足】セッション一覧（セッションカタログ）取得フックのモック。ポーリングや再取得は
// このテストの関心外なので、空の静的な結果と vi.fn() のダミーを返すだけにしている。
vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
  useSessionCatalogController: () => ({
    refreshQueries: mocks.refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: () => staticSidebarSessionCatalogQuery(),
  useSessionCatalogQueries: mocks.useSessionCatalogQueries,
}));

// 【補足】トップレベル await による動的 import（ESM の機能）。vi.mock() の登録後に
// 読み込むことで、テスト対象がモック済みモジュールを確実に参照するようにしている。
const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

// 【補足】サイドバー幅を保存する localStorage のキー。テストではここへ幅を書き込んでから
// マウントし、その幅で描画された状態を作る。以下はアサーションで探す表示文字列・aria-label。
const SIDEBAR_WIDTH_STORAGE_KEY = 'qwen-code-web-shell-sidebar-width';
const VERSION_BADGE_TITLE = 'Qwen Code v1.2.3';
const SETTINGS_LABEL = 'Settings';
const COLLAPSE_LABEL = 'Collapse';
const DAEMON_STATUS_LABEL = 'Daemon Status';

// 【補足】マウントした React ルートを記録し、afterEach でまとめてアンマウント・DOM 除去する。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

/**
 * The sidebar reads its persisted width on mount, so each width under test
 * needs its own mount.
 *
 * 日本語
 * サイドバーは保存済みの幅をマウント時に読み込むため、テストする幅ごとに個別にマウントが必要。
 * 【補足】onOpenSettings などのコールバックはこのテストでは使わないので空関数を渡している。
 * act() は React の更新（描画・effect）を同期的に完了させてから次へ進むためのラッパー。
 */
function mountAtWidth(width: number): HTMLElement {
  window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(width));
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellSidebar
          collapsed={false}
          onCollapsedChange={() => {}}
          onOpenSettings={() => {}}
          onOpenDaemonStatus={() => {}}
          onOpenScheduledTasks={() => {}}
          onOpenWorkflows={() => {}}
          onOpenGoals={() => {}}
          onOpenSessions={() => {}}
          onOpenSplitView={() => {}}
          onNewSession={() => false}
          onLoadSession={vi.fn()}
          onError={() => {}}
        />
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

// 【補足】title 属性 "Qwen Code v1.2.3" を持つ要素をバージョンバッジとして取得する。
function versionBadge(container: HTMLElement): Element | null {
  return container.querySelector(`[title="${VERSION_BADGE_TITLE}"]`);
}

function settingsButton(container: HTMLElement): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>(
    `button[aria-label="${SETTINGS_LABEL}"]`,
  );
}

// 【補足】各テスト前に localStorage を消し、Tauri（デスクトップアプリ版）のグローバルを
// 削除してブラウザ版として描画させる。前のテストの状態が漏れ込まないようにするため。
beforeEach(() => {
  window.localStorage.clear();
  delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
});

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => {
      entry.root.unmount();
    });
    entry.container.remove();
  }
});

// 【補足】フッターのバージョン行のレイアウト検証。
describe('WebShellSidebar footer version row', () => {
  // 【補足】it.each は配列の各値でテストを繰り返すパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
  // 220〜343px の狭い幅では:
  // 1. 設定ボタンはアイコン（svg）のみでラベル文字 "Settings" を含まない
  // 2. バージョンバッジは "v1.2.3" を表示し、設定ボタンと同じ親要素（同じ行）に入っていない
  // 3. デーモン状態ボタン・折りたたみボタンも消えずに存在する
  // ことを確認する。狭い幅でバージョン表示がボタンと競合して崩れる回帰を防ぐ目的。
  it.each([220, 250, 260, 280, 300, 330, 343])(
    'keeps the version separate from compact action buttons at %spx',
    (width) => {
      const container = mountAtWidth(width);
      const settings = settingsButton(container);
      const badge = versionBadge(container);
      expect(settings?.querySelector('svg')).not.toBeNull();
      expect(settings?.textContent).not.toContain(SETTINGS_LABEL);
      expect(badge?.textContent).toBe('v1.2.3');
      expect(badge?.parentElement).not.toBe(settings?.parentElement);
      expect(
        container.querySelector(`button[aria-label="${DAEMON_STATUS_LABEL}"]`),
      ).not.toBeNull();
      expect(
        container.querySelector(`button[aria-label="${COLLAPSE_LABEL}"]`),
      ).not.toBeNull();
    },
  );

  // 【補足】十分に広い幅（360px）では設定ボタンにラベル文字が表示されることを確認する。
  it('shows the settings label on a wide sidebar', () => {
    const container = mountAtWidth(360);
    expect(settingsButton(container)?.textContent).toContain(SETTINGS_LABEL);
    expect(versionBadge(container)?.textContent).toBe('v1.2.3');
  });
});
