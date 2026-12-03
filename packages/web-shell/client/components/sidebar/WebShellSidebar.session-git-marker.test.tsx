// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type Root } from 'react';
import { createRoot } from 'react-dom/client';
import {
  DAEMON_APPROVAL_MODES,
  createSidebarMocks,
  installSidebarDomShims,
  makeSidebarSession,
  sidebarSessionPage,
  staticSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

// 【補足】このファイルの役割: Web Shell（ブラウザ版 UI）のサイドバー WebShellSidebar.tsx で、
// セッション行に表示される「Git マーカー」（ブランチアイコン）の出し分けを検証するテスト。
// - ブランチセッション（session.branch あり）→ GitBranchIcon を表示（aria-label はブランチ名）
// - worktree セッション / 通常セッション → マーカーなし
// 実装は WebShellSidebar.tsx 内の `const gitIcon = session.branch ? ... : null`。
// デーモン（qwen のバックエンドプロセス）との通信部分は test/sidebarHarness.ts の共通モックで置き換え、
// 実際のネットワーク通信なしに jsdom（Node 上の疑似ブラウザ DOM）で描画だけを確認する。
//
// 【補足】createSidebarMocks はモック用の共有オブジェクト一式（接続状態・セッション一覧など）を作る。
// 各テストは mocks.active.sessions を書き換えてから描画することで「サーバーが返すセッション一覧」を差し替える。
const mocks = createSidebarMocks({
  connectionCapabilities: { qwenCodeVersion: '1.2.3', features: [] },
});

// 【補足】vi.mock はモジュールの import 自体を差し替える（Java の Mockito より強力で、import 文ごと置換）。
// vi.mock はファイル先頭に巻き上げ（hoist）られるため、ファクトリ内では mocks を「呼ばれた時点で読む」
// アロー関数経由でのみ参照する（sidebarHarness.ts のコメント参照）。
// daemon-react-sdk はデーモン接続・セッション一覧などを提供する React フック群。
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

// 【補足】セッションカタログ（セッション一覧のキャッシュ/ポーリング層）のフックもモック化し、
// 定期ポーリングや再読込を無効化して、テスト内で設定したセッション一覧だけが返るようにする。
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

// 【補足】モック登録後にテスト対象を動的 import（トップレベル await。ESM のみ可能な構文）し、
// モック済みの依存で WebShellSidebar が読み込まれることを保証する。
const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

let root: Root;
let container: HTMLDivElement;

// 【補足】サイドバーを英語ロケールで描画する。コールバック props はこのテストでは使わないので空実装。
// act() は React の状態更新・エフェクトを同期的に反映させてから戻るためのラッパー。
function renderSidebar(): void {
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
}

// 【補足】表示名からセッション行の DOM 要素を探す。CSS Modules はクラス名にハッシュが付くため
// `[class*="sessionRow"]`（部分一致）で検索している。`!` は TypeScript の非 null アサーション。
function sessionRow(displayName: string): HTMLElement {
  const title = Array.from(
    container.querySelectorAll('[data-web-shell-session-title]'),
  ).find((node) => node.textContent === displayName);
  expect(title).toBeDefined();
  const row = title!.closest<HTMLElement>('[class*="sessionRow"]');
  expect(row).not.toBeNull();
  return row!;
}

// 【補足】各テストの前に localStorage（折りたたみ状態などの永続設定）とセッション一覧を初期化し、
// テスト間で状態が漏れないようにする。afterEach で React ツリーをアンマウントして後片付けする。
beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  mocks.active.sessions = [];
  mocks.active.data = mocks.active.sessions;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
});

describe('WebShellSidebar session git marker', () => {
  // 【補足】worktree セッション（git worktree で別ディレクトリに切り出した作業場所）の行には
  // Git アイコンも「New worktree session」ラベルも出ないことを確認する。
  // worktree 情報だけでは branch が無いので gitIcon は null になる、という実装の境界を固定する。
  it('renders no worktree marker on a worktree session row', () => {
    mocks.active.sessions = [
      makeSidebarSession('wt', {
        displayName: 'Worktree session',
        worktree: {
          slug: 'feat-a',
          path: '/tmp/project/.qwen/worktrees/feat-a',
          branch: 'worktree-feat-a',
        },
      }),
    ];
    mocks.active.data = mocks.active.sessions;
    renderSidebar();
    const row = sessionRow('Worktree session');
    expect(row.querySelector('[class*="sessionGitIcon"]')).toBeNull();
    expect(row.querySelector('[aria-label="New worktree session"]')).toBeNull();
  });

  // 【補足】ブランチセッションではマーカーが残り、アイコンの aria-label（読み上げ名）がブランチ名
  // 'feat/b' になっていることを確認する。worktree マーカー削除の巻き添えで消えないことの回帰テスト。
  it('keeps the branch marker on a branch session row', () => {
    mocks.active.sessions = [
      makeSidebarSession('br', {
        displayName: 'Branch session',
        branch: { name: 'feat/b', baseBranch: 'main' },
      }),
    ];
    mocks.active.data = mocks.active.sessions;
    renderSidebar();
    const row = sessionRow('Branch session');
    const marker = row.querySelector('[class*="sessionGitIcon"]');
    expect(marker).not.toBeNull();
    expect(marker!.querySelector('[aria-label="feat/b"]')).not.toBeNull();
  });

  // 【補足】ブランチ指定も worktree も無い通常セッション（現在のブランチで動く）にはマーカーが無いこと。
  it('renders no git marker on a current-branch session row', () => {
    mocks.active.sessions = [
      makeSidebarSession('plain', { displayName: 'Plain session' }),
    ];
    mocks.active.data = mocks.active.sessions;
    renderSidebar();
    const row = sessionRow('Plain session');
    expect(row.querySelector('[class*="sessionGitIcon"]')).toBeNull();
  });
});
