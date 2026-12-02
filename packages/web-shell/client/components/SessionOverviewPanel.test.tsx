// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonCapabilities,
  DaemonSessionClient,
  DaemonSessionSummary,
  DaemonStandaloneSessionSummary,
  DaemonStatusReportSession,
} from '@qwen-code/sdk/daemon';
import type { DaemonProductSessionContext } from '../daemon/session/types';
import { I18nProvider } from '../i18n';
import {
  McpAppGeneratedUiOwnerContext,
  type McpAppGeneratedUiOwner,
} from '../mcpAppHostContext';

// 【補足】このファイルの役割: SessionOverviewPanel.tsx（Web Shell の「セッション一覧」パネル）のテスト。
// デーモン上の全セッション（主ワークスペース・他ワークスペース・スタンドアロン）を表形式で一覧し、状態フィルター、
// 検索、並べ替え、ページ送り、一括操作（アーカイブ / 削除 / 分割表示で開く）、名前変更、PR 紐付け、エクスポート、
// worktree スナップショット復元を行うパネルの振る舞いを、jsdom 上で実際に React 描画して DOM 経由で検証する。
// デーモン通信部分（@qwen-code/web-shell/daemon-react-sdk のフック、useScopedSessions、ライブ状態チャネル、
// セッションカタログ制御）はすべて vi.mock で差し替え、下の「可変モック状態」をテストごとに書き換えて
// 様々なデーモン応答を再現する。テスト対象のパネル本体は App.tsx から使われる。
// 【補足】IS_REACT_ACT_ENVIRONMENT: React に「act() を使うテスト環境である」と知らせるグローバルフラグ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// jsdom lacks PointerEvent; radix popovers/dropdowns dispatch pointer events
// to open, so the test helper needs a usable constructor (mirrors the sidebar
// tests).
// 日本語
// jsdom には PointerEvent が無い。radix（UI 部品ライブラリ）のポップオーバーやドロップダウンは開く際に
// pointer イベントを発火するため、テスト用ヘルパーが使えるコンストラクターが必要（サイドバーのテストと同じ対処）。
// 【補足】MouseEvent で代用する。`as typeof PointerEvent` は型だけを合わせる型アサーション（Java のキャストと違い実行時の変換はしない）。
if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
// radix Select calls hasPointerCapture during pointer handling; jsdom does not
// implement it (mirrors the sidebar tests).
// radix の Select は pointer 処理中に hasPointerCapture を呼ぶが、jsdom は実装していない（サイドバーのテストと同じ対処）。
// 【補足】常に false を返すスタブを Element のプロトタイプに追加する。
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

// --- Mutable mock state, reset in beforeEach ---
// 可変のモック状態。beforeEach で毎回初期化する。
// 【補足】vi.mock のファクトリーはこれらの変数を「呼び出し時点の値」で参照するので、各テストは変数を
// 書き換えるだけでデーモンの応答を切り替えられる。
//   connectionState: 現在の接続（開いているセッション ID・機能フラグ capabilities・ワークスペース cwd など）
//   workspaceCapabilities: useWorkspace が返す capabilities（未設定なら connectionState のものを使う）
//   generatedUiOwner: MCP App が生成した UI の所有者（削除時の後片付けの検証用）
//   sessionsState: 主ワークスペースのセッション一覧（useScopedSessions の戻り値）
//   statusState: /status レポート（旧デーモン互換の状態補完に使われる）
let connectionState: {
  sessionId?: string;
  clientId?: string;
  capabilities?: DaemonCapabilities;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
};
let workspaceCapabilities: DaemonCapabilities | undefined;
let generatedUiOwner: McpAppGeneratedUiOwner | undefined;
let sessionsState: {
  sessions: DaemonSessionSummary[];
  loading: boolean;
  error?: Error;
};
let statusState: {
  report?: { full?: { sessions: DaemonStatusReportSession[] } };
};
// Live sessions the mock daemon returns per non-primary workspace cwd.
// 主ワークスペース以外のワークスペース cwd ごとに、モックのデーモンが返すアクティブなセッション。
let otherWorkspaceSessions: Record<string, DaemonSessionSummary[]>;
// Standalone pages queued (FIFO) for the mocked listStandaloneSessionsPage.
// モック化した listStandaloneSessionsPage が返すスタンドアロンセッションのページを、先入れ先出し（FIFO）で積んだキュー。
// 【補足】スタンドアロンセッション: どのワークスペースにも属さない会話セッション（内部の Conversations ランタイムに置かれる）。
let standalonePages: {
  sessions: DaemonStandaloneSessionSummary[];
  nextCursor?: string;
}[];
const standaloneListPage = vi.fn();
// Options captured from the (mocked) useScopedSessions call, so tests can
// assert the live-state vs catalog-poll fallback.
// （モック化した）useScopedSessions に渡されたオプションを記録し、テストからライブ状態方式か
// カタログのポーリング方式（フォールバック）かを検証できるようにする。
// 【補足】workspaceLiveStateOptions は useWorkspaceSessionLiveState に、statusReportOptions は useStatusReport に
// 渡されたオプションの記録。sessionCatalogController はサイドバーと共有するセッションカタログ制御のモックで、
// vi.hoisted() により vi.mock より先に（巻き上げて）初期化される。
let scopedSessionsOptions: { pollIntervalMs?: number };
let workspaceLiveStateOptions: {
  enabled: boolean;
  pollIntervalMs?: number;
  workspaceCwds?: string[];
};
let statusReportOptions: { autoLoad?: boolean; detail?: string };
const sessionCatalogController = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
}));
// Stable client object (per test) so the other-workspace hook's load callback
// keeps a stable identity and its effect doesn't loop.
// （テストごとに）安定したクライアントオブジェクト。他ワークスペース用フックの読み込みコールバックの同一性を保ち、
// その useEffect が無限ループしないようにする。
// 【補足】workspaceByCwd(cwd) はワークスペース限定（qualified）クライアントを返す。他ワークスペースのセッション操作が
// これを経由するかどうか（ルーティング）を多くのテストが検証する。
let workspaceClient: {
  listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
  workspaceByCwd: ReturnType<typeof vi.fn>;
  archiveSessionsData: ReturnType<typeof vi.fn>;
  deleteSessionsData: ReturnType<typeof vi.fn>;
  listStandaloneSessionsPage: ReturnType<typeof vi.fn>;
  renameStandaloneSession: ReturnType<typeof vi.fn>;
  exportStandaloneSession: ReturnType<typeof vi.fn>;
  archiveStandaloneSessions: ReturnType<typeof vi.fn>;
  deleteStandaloneSessions: ReturnType<typeof vi.fn>;
  detachSession: ReturnType<typeof vi.fn>;
  updateSessionMetadata: ReturnType<typeof vi.fn>;
};
// Primary-workspace actions surfaced by useWorkspace / useActions.
// useWorkspace / useActions が公開する主ワークスペース向けの操作。
// 【補足】「現在開いているセッション」の名前変更・PR 紐付け・エクスポート・worktree 復元はこちらの経路を通る。
let workspaceActions: {
  deleteSession: ReturnType<typeof vi.fn>;
  archiveSession: ReturnType<typeof vi.fn>;
  renameSession: ReturnType<typeof vi.fn>;
  bindSessionPr: ReturnType<typeof vi.fn>;
  exportSession: ReturnType<typeof vi.fn>;
  restoreWorktreeSession: ReturnType<typeof vi.fn>;
};

// 【補足】一覧とステータスの再読み込み関数のモック。既定では現在のモック状態をそのまま返す。
const sessionsReload = vi.fn(async () => sessionsState.sessions);
const statusReload = vi.fn(async () => statusState.report);

// 【補足】daemon-react-sdk のフック群をモック化する。各フックは上の可変状態を返すだけ。
// useStatusReport は渡されたオプションを statusReportOptions に記録する。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => connectionState,
  useActions: () => workspaceActions,
  useStatusReport: (options: { autoLoad?: boolean; detail?: string } = {}) => {
    statusReportOptions = options;
    return { ...statusState, reload: statusReload };
  },
  useWorkspace: () => ({
    client: workspaceClient,
    actions: workspaceActions,
    capabilities: workspaceCapabilities ?? connectionState.capabilities,
    workspaceCwd: connectionState.workspaceCwd,
  }),
}));

// 【補足】useScopedSessions（主ワークスペースのセッション一覧取得フック）のモック。本物と同様に
// pollIntervalMs が指定されたときだけ setInterval で定期的に reload し、タブ非表示中（document.hidden）や
// 前回の reload が未完了（inFlight）のときはその回を飛ばす。ポーリング関連のテストはこの挙動に依存する。
vi.mock('../hooks/useScopedSessions', () => ({
  useScopedSessions: (
    _workspaceCwd: string | undefined,
    options: { pollIntervalMs?: number } = {},
  ) => {
    scopedSessionsOptions = options;
    const inFlight = React.useRef(false);
    React.useEffect(() => {
      if (options.pollIntervalMs === undefined) return;
      const timer = setInterval(() => {
        if (document.hidden || inFlight.current) return;
        inFlight.current = true;
        void sessionsReload().finally(() => {
          inFlight.current = false;
        });
      }, options.pollIntervalMs);
      return () => clearInterval(timer);
    }, [options.pollIntervalMs]);
    return { ...sessionsState, reload: sessionsReload };
  },
}));

// The live-state channel itself is exercised by the session-catalog tests;
// the panel just needs its group-catalog return (always empty here).
// ライブ状態チャネル自体はセッションカタログのテストで検証している。パネルに必要なのは
// グループカタログの戻り値だけ（ここでは常に空）。
// 【補足】渡されたオプション（enabled / workspaceCwds / pollIntervalMs）は workspaceLiveStateOptions に記録する。
vi.mock('../session-catalog/workspace-session-live-state', () => ({
  useWorkspaceSessionLiveState: (
    _client: unknown,
    options: {
      enabled: boolean;
      workspaceCwds?: string[];
      pollIntervalMs?: number;
    },
  ) => {
    workspaceLiveStateOptions = options;
    return new Map();
  },
}));

// 【補足】session-catalog-hooks は本物を読み込み（importOriginal）、useSessionCatalogController だけを差し替える。
// これでパネルが refreshWorkspace / renamed を正しい引数で呼ぶかを検証できる。
vi.mock('../session-catalog/session-catalog-hooks', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../session-catalog/session-catalog-hooks')
  >()),
  useSessionCatalogController: () => sessionCatalogController,
}));

// 【補足】vi.mock の後で動的 import（トップレベル await）してテスト対象を読み込む。モックを確実に効かせるための書き方。
const { SessionOverviewPanel, deriveSessionCards } = await import(
  './SessionOverviewPanel'
);

// 【補足】テストデータのファクトリー群:
//   session(): ワークスペース '/w' の通常セッション要約（DaemonSessionSummary）
//   standaloneSession(): スタンドアロンセッション（sourceType: 'standalone'）
//   statusSession(): /status レポートのセッション行（カウンター類はすべて 0）
// Partial<T>（全プロパティを省略可能にした型）で一部のプロパティだけを上書きできる。
function session(
  id: string,
  extra: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/w',
    updatedAt: '2026-07-06T10:00:00.000Z',
    ...extra,
  };
}

function standaloneSession(
  id: string,
  extra: Partial<DaemonStandaloneSessionSummary> = {},
): DaemonStandaloneSessionSummary {
  return {
    ...session(id, { workspaceCwd: '/standalone' }),
    sourceType: 'standalone',
    context: { kind: 'standalone' },
    ...extra,
  };
}

function statusSession(
  id: string,
  extra: Partial<DaemonStatusReportSession> = {},
): DaemonStatusReportSession {
  return {
    sessionId: id,
    workspaceCwd: '/w',
    createdAt: '2026-07-06T09:00:00.000Z',
    clientCount: 0,
    subscriberCount: 0,
    attachCount: 0,
    pendingPromptCount: 0,
    pendingPermissionCount: 0,
    hasActivePrompt: false,
    lastEventId: 0,
    eventRingCount: 0,
    eventRingBytes: 0,
    eventRingEvictedEvents: 0,
    eventRingEvictedBytes: 0,
    availableCommandsSnapshotBytes: 0,
    ...extra,
  };
}

// 【補足】描画先とコールバックのモック。onOpenSession はセッションを開く要求、onCurrentSessionRemoved は
// 開いているセッションが削除/アーカイブされたときの通知。window.open と a 要素の click は、
// 新しいタブを開く処理とファイルのダウンロード処理を検証するために差し替える。
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let onOpenSession: ReturnType<typeof vi.fn>;
let onCurrentSessionRemoved: ReturnType<typeof vi.fn>;
let openSpy: ReturnType<typeof vi.fn>;
let anchorClick: ReturnType<typeof vi.fn>;
const originalOpen = window.open;
const originalAnchorClick = HTMLAnchorElement.prototype.click;

// 【補足】各テストの前に全モック状態を既定値へ戻す。既定は「主ワークスペース '/w' のみ、
// 現在のセッションは 's-run'、アーカイブとワークスペース限定 REST の機能あり」。
// URL.createObjectURL はエクスポートのダウンロード処理用のスタブ。
beforeEach(() => {
  window.localStorage.clear();
  connectionState = {
    sessionId: 's-run',
    capabilities: {
      features: ['session_archive', 'workspace_qualified_rest_core'],
      workspaceCwd: '/w',
    },
    workspaceCwd: '/w',
  };
  workspaceCapabilities = undefined;
  generatedUiOwner = undefined;
  sessionsState = { sessions: [], loading: false };
  statusState = { report: { full: { sessions: [] } } };
  otherWorkspaceSessions = {};
  standalonePages = [];
  standaloneListPage.mockReset();
  standaloneListPage.mockImplementation(
    async () => standalonePages.shift() ?? { sessions: [] },
  );
  scopedSessionsOptions = {};
  workspaceLiveStateOptions = { enabled: false };
  statusReportOptions = {};
  sessionCatalogController.refreshWorkspace.mockReset();
  sessionCatalogController.renamed.mockReset();
  workspaceActions = {
    deleteSession: vi.fn(async () => true),
    archiveSession: vi.fn(async () => true),
    renameSession: vi.fn(async () => ({ displayName: 'Renamed' })),
    bindSessionPr: vi.fn(async () => ({ prs: [] })),
    exportSession: vi.fn(async () => ({
      content: '<html></html>',
      filename: 'session.html',
      mimeType: 'text/html',
      format: 'html',
    })),
    restoreWorktreeSession: vi.fn(),
  };
  workspaceClient = {
    listWorkspaceSessionsPage: vi.fn(async (cwd: string) => ({
      sessions: otherWorkspaceSessions[cwd] ?? [],
    })),
    workspaceByCwd: vi.fn((cwd: string) => ({
      listWorkspaceSessionsPage: vi.fn(async () => ({
        sessions: otherWorkspaceSessions[cwd] ?? [],
      })),
      archiveSessionsData: vi.fn(async (ids: string[]) => ({
        archived: ids,
        alreadyArchived: [],
        notFound: [],
        errors: [],
      })),
      deleteSessionsData: vi.fn(async (ids: string[]) => ({
        removed: ids,
        notFound: [],
        errors: [],
      })),
      updateSessionMetadata: vi.fn(async () => ({ displayName: 'Renamed' })),
      workspaceGitHubPullRequests: vi.fn(async () => ({
        v: 1,
        workspaceCwd: cwd,
        available: true,
        pullRequests: [],
      })),
      exportSession: vi.fn(async () => ({
        content: '<html></html>',
        filename: 'session.html',
        mimeType: 'text/html',
        format: 'html',
      })),
    })),
    archiveSessionsData: vi.fn(async (ids: string[]) => ({
      archived: ids,
      alreadyArchived: [],
      notFound: [],
      errors: [],
    })),
    deleteSessionsData: vi.fn(async (ids: string[]) => ({
      removed: ids,
      notFound: [],
      errors: [],
    })),
    listStandaloneSessionsPage: standaloneListPage,
    renameStandaloneSession: vi.fn(async () => {}),
    exportStandaloneSession: vi.fn(async () => ({
      content: '<html></html>',
      filename: 'session.html',
      mimeType: 'text/html',
    })),
    archiveStandaloneSessions: vi.fn(async (ids: string[]) => ({
      archived: ids,
      alreadyArchived: [],
      notFound: [],
      errors: [],
    })),
    deleteStandaloneSessions: vi.fn(async (ids: string[]) => ({
      removed: ids,
      notFound: [],
      errors: [],
      fileCleanupPending: [],
    })),
    detachSession: vi.fn(async () => {}),
    updateSessionMetadata: vi.fn(async () => ({ prs: [] })),
  };
  sessionsReload.mockClear();
  statusReload.mockClear();
  onOpenSession = vi.fn();
  onCurrentSessionRemoved = vi.fn(async () => {});
  openSpy = vi.fn().mockReturnValue({ focus: vi.fn() });
  window.open = openSpy as unknown as typeof window.open;
  anchorClick = vi.fn();
  HTMLAnchorElement.prototype.click = anchorClick;
  URL.createObjectURL = vi.fn(() => 'blob:test');
  URL.revokeObjectURL = vi.fn();
});

// 【補足】各テストの後でアンマウントして DOM を片付け、差し替えたグローバルを元に戻す。
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  window.open = originalOpen;
  HTMLAnchorElement.prototype.click = originalAnchorClick;
});

// 【補足】パネルを I18nProvider（英語）と MCP App 生成 UI 所有者のコンテキストで包んで描画する。
// rerender() は同じ root に再描画し、モック状態の変化（ライブ更新など）を反映させるために使う。
function render(
  props: {
    onOpenSplit?: (ids: string[]) => void;
    onCurrentSessionRemoved?: (session: {
      sessionId: string;
      workspaceCwd: string;
    }) => Promise<boolean | void> | boolean | void;
    manageLiveState?: boolean;
    workspaceCwd?: string;
    onLiveStateWorkspaceCwdsChange?: (cwds: readonly string[]) => void;
  } = {},
): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <I18nProvider language="en">
        <McpAppGeneratedUiOwnerContext.Provider value={generatedUiOwner}>
          <SessionOverviewPanel onOpenSession={onOpenSession} {...props} />
        </McpAppGeneratedUiOwnerContext.Provider>
      </I18nProvider>,
    ),
  );
}

function rerender(
  props: {
    onOpenSplit?: (ids: string[]) => void;
    onCurrentSessionRemoved?: (session: {
      sessionId: string;
      workspaceCwd: string;
    }) => Promise<boolean | void> | boolean | void;
    manageLiveState?: boolean;
    workspaceCwd?: string;
    onLiveStateWorkspaceCwdsChange?: (cwds: readonly string[]) => void;
  } = {},
): void {
  act(() =>
    root!.render(
      <I18nProvider language="en">
        <McpAppGeneratedUiOwnerContext.Provider value={generatedUiOwner}>
          <SessionOverviewPanel onOpenSession={onOpenSession} {...props} />
        </McpAppGeneratedUiOwnerContext.Provider>
      </I18nProvider>,
    ),
  );
}

// Flush the other-workspace hook's async fan-out (Promise.allSettled + the
// effect's `.then` setState). Three ticks so the state update lands in `act`.
// 他ワークスペース用フックの非同期な一斉取得（Promise.allSettled と effect 内の `.then` での setState）を
// 完了させる。状態更新が act の中で反映されるよう、マイクロタスクを 3 回進める。
async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

// 【補足】DOM 検索用の小さなヘルパー群（表の行、行のタイトル、全選択チェックボックス、行の操作ボタン、
// フッターのボタンなど）。data-* 属性や aria-label でコンポーネントの要素を特定する。
function rows(): HTMLElement[] {
  return Array.from(container!.querySelectorAll('tbody tr'));
}
function rowTitles(): string[] {
  return rows().map((tr) => {
    const title = tr.querySelector('[data-web-shell-session-title]');
    return title?.textContent?.trim() ?? '';
  });
}
function selectAllCheckbox(): HTMLElement {
  return container!.querySelector(
    'thead [data-slot="checkbox"]',
  ) as HTMLElement;
}
function rowCheckbox(row: HTMLElement): HTMLElement {
  return row.querySelector('td [data-slot="checkbox"]') as HTMLElement;
}
function rowActionButton(row: HTMLElement, label: string): HTMLButtonElement {
  return row.querySelector(
    `button[aria-label="${label}"]`,
  ) as HTMLButtonElement;
}
function titleTrigger(row: HTMLElement): HTMLElement {
  return row.querySelector('[data-web-shell-session-title]') as HTMLElement;
}
function footerButton(label: string): HTMLButtonElement | null {
  const footer = container!.querySelector('[data-web-shell-session-footer]');
  return (
    Array.from(footer?.querySelectorAll('button') ?? []).find((button) =>
      button.textContent?.includes(label),
    ) ??
    Array.from(container!.querySelectorAll('button')).find((button) =>
      button.textContent?.includes(label),
    ) ??
    null
  );
}

// Radix popovers/dropdowns/selects open on pointerdown and Tabs activate on
// mousedown; the native click alone is not enough in jsdom (mirrors the
// sidebar's test helper, extended with the mousedown radix needs).
// radix のポップオーバー/ドロップダウン/セレクトは pointerdown で開き、Tabs は mousedown で切り替わる。
// jsdom ではネイティブの click だけでは足りない（サイドバーのテスト用ヘルパーと同じものに、
// radix が必要とする mousedown を追加した）。
// 【補足】実ブラウザでのクリック順（pointerdown → mousedown → pointerup → click）を再現する。
function click(element: HTMLElement): void {
  element.dispatchEvent(
    new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
  );
  element.dispatchEvent(
    new MouseEvent('mousedown', { bubbles: true, button: 0 }),
  );
  element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

// 【補足】React 管理下の input に値を入れるヘルパー。value を直接代入すると React が変更を検知しないため、
// HTMLInputElement.prototype の setter を呼んでから input イベントを発火する（React のテストでよく使う手法）。
function setInputValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

// 【補足】状態フィルター（すべて / 対応が必要 / 実行中 / アイドル）のボタンを表示名の前方一致で探す。
function statusFilterButton(label: string): HTMLButtonElement {
  return Array.from(
    container!.querySelectorAll<HTMLButtonElement>(
      '[aria-label="Filter by session status"] button',
    ),
  ).find((button) => button.textContent?.startsWith(label))!;
}

// 【補足】MCP App 生成 UI の所有者モック。captureSessionDeletion は削除リクエストの「前」に呼ばれ、
// 削除確定後に呼ぶ無効化関数を返す、という契約を削除系のテストで検証する。
function deletionOwner(
  captureSessionDeletion: McpAppGeneratedUiOwner['captureSessionDeletion'],
): McpAppGeneratedUiOwner {
  return {
    scopeId: 'overview-owner',
    workspaceCwd: '/w',
    subscribeInvalidation: () => () => {},
    invalidate: vi.fn(),
    captureSessionDeletion,
  };
}

// 【補足】deriveSessionCards()（セッション要約 → 一覧表示用カードへの変換と並べ替え）の純粋関数テスト。
// 状態の判定優先度（承認待ち > 質問待ち > 実行中 > アイドル）と「現在のセッション」の判定を確認する。
describe('deriveSessionCards', () => {
  // 【補足】状態の優先順位で並び、同じ状態なら新しい順になることを確認する。
  it('ranks needs-approval above user-input above running above idle, then by recency', () => {
    const sessions = [
      session('s-idle', { displayName: 'idle' }),
      session('s-run', { displayName: 'run', hasActivePrompt: true }),
      session('s-q', { displayName: 'q', isWaitingForUserQuestion: true }),
      session('s-appr', { displayName: 'appr', isWaitingForPermission: true }),
    ];
    const cards = deriveSessionCards(sessions, 's-run');
    expect(cards.map((c) => c.sessionId)).toEqual([
      's-appr',
      's-q',
      's-run',
      's-idle',
    ]);
    expect(cards.map((c) => c.status)).toEqual([
      'needsApproval',
      'askUserQuestion',
      'running',
      'idle',
    ]);
  });

  // 【補足】状態が同じなら updatedAt が新しいものを先にする。
  it('ranks newer sessions first when status is equal', () => {
    const cards = deriveSessionCards([
      session('older', { updatedAt: '2026-01-01T00:00:00.000Z' }),
      session('newer', { updatedAt: '2026-01-02T00:00:00.000Z' }),
    ]);
    expect(cards.map((card) => card.sessionId)).toEqual(['newer', 'older']);
  });

  // 【補足】実行中と承認待ちのフラグが両方立っていても、承認待ち（ターンが権限確認で止まっている）を優先する。
  it('needs-approval wins even when the prompt is also active (blocked turn)', () => {
    const cards = deriveSessionCards(
      [session('s', { hasActivePrompt: true, isWaitingForPermission: true })],
      undefined,
    );
    expect(cards[0].status).toBe('needsApproval');
  });

  // 【補足】実行中と質問待ちのフラグが両方立っていれば、質問待ち（askUserQuestion）を優先する。
  it('user-input wins over a running turn when both flags are set', () => {
    const cards = deriveSessionCards(
      [session('s', { hasActivePrompt: true, isWaitingForUserQuestion: true })],
      undefined,
    );
    expect(cards[0].status).toBe('askUserQuestion');
  });

  // 【補足】ライブ状態のフラグが何も無いセッションはアイドル扱い。
  it('treats sessions without live flags as idle', () => {
    const cards = deriveSessionCards([session('cold')], undefined);
    expect(cards[0].status).toBe('idle');
  });

  // 【補足】ラベルは displayName（前後の空白を除去）、無ければ ID の先頭 8 文字。現在のセッションに isCurrent が立つ。
  it('labels with displayName, falling back to a short id, and flags current', () => {
    const cards = deriveSessionCards(
      [
        session('abcdef1234567890', {}),
        session('named', { displayName: '  Named  ' }),
      ],
      'named',
    );
    const byId = new Map(cards.map((c) => [c.sessionId, c]));
    expect(byId.get('abcdef1234567890')!.label).toBe('abcdef12');
    expect(byId.get('named')!.label).toBe('Named');
    expect(byId.get('named')!.isCurrent).toBe(true);
    expect(byId.get('abcdef1234567890')!.isCurrent).toBe(false);
  });

  // 【補足】同じセッション ID が別ワークスペースにあっても、ID とワークスペースの組で現在のセッションを特定する。
  it('uses workspace and id together to identify the current session', () => {
    const cards = deriveSessionCards(
      [
        session('same', { workspaceCwd: '/w' }),
        session('same', { workspaceCwd: '/other' }),
      ],
      'same',
      [],
      '/other',
    );
    expect(cards.find((card) => card.workspaceCwd === '/w')?.isCurrent).toBe(
      false,
    );
    expect(
      cards.find((card) => card.workspaceCwd === '/other')?.isCurrent,
    ).toBe(true);
  });

  // 【補足】スタンドアロンの現在セッションは、cwd ではなくコンテキスト種別（'standalone'）で照合する。
  it('matches a standalone current session by context kind, not cwd', () => {
    const cards = deriveSessionCards(
      [
        {
          ...session('st1', { workspaceCwd: '/conversations' }),
          sourceType: 'standalone',
        },
        session('st1', { workspaceCwd: '/w' }),
      ],
      'st1',
      [],
      '/w',
      'standalone',
    );
    expect(
      cards.find((card) => card.workspaceCwd === '/conversations')?.isCurrent,
    ).toBe(true);
    expect(cards.find((card) => card.workspaceCwd === '/w')?.isCurrent).toBe(
      false,
    );
  });

  // 【補足】旧デーモン互換: セッション要約にフラグが無くても、/status の保留中権限数から承認待ちと判定する。
  it('uses status-report approval details as a compatibility fallback', () => {
    const cards = deriveSessionCards([session('s')], undefined, [
      statusSession('s', {
        pendingPermissionCount: 1,
      }),
    ]);
    expect(cards[0].status).toBe('needsApproval');
  });

  // 【補足】同じく /status の hasActivePrompt から実行中と判定する。
  it('uses status-report running details as a compatibility fallback', () => {
    const cards = deriveSessionCards([session('s')], undefined, [
      statusSession('s', { hasActivePrompt: true }),
    ]);
    expect(cards[0].status).toBe('running');
  });

  // 【補足】別ワークスペースにある同じ ID のセッションの /status 情報は混ぜない。
  it('does not merge status from another workspace with the same session id', () => {
    const cards = deriveSessionCards(
      [session('s', { workspaceCwd: '/a' })],
      undefined,
      [
        statusSession('s', {
          workspaceCwd: '/b',
          pendingPermissionCount: 1,
        }),
      ],
    );
    expect(cards[0].status).toBe('idle');
  });

  // 【補足】紐付けられた PR をそのままカードに渡し、無ければ undefined のままにする。
  it('passes bound PRs through to the card', () => {
    const prs = [
      { number: 9500, url: 'https://github.com/o/r/pull/9500' },
      { number: 9517, url: 'https://github.com/o/r/pull/9517' },
    ];
    const cards = deriveSessionCards([session('s', { prs })], undefined);
    expect(cards[0].prs).toEqual(prs);
    const bare = deriveSessionCards([session('bare')], undefined);
    expect(bare[0].prs).toBeUndefined();
  });
});

// 【補足】パネル本体の表示と操作の検証（最大のテスト群）。主な観点: 操作の可否、検索/フィルター、行クリック、
// インラインの名前変更、詳細ポップオーバー、一括操作、分割表示、複数ワークスペース間のルーティング、
// アーカイブ/削除のバッチ処理とエラー報告、PR 紐付け、エクスポート。
describe('SessionOverviewPanel', () => {
  // 【補足】Qwen Live タスク（sourceType: 'qwen-live'）はアイドルでも単体・一括のアーカイブ/削除を無効にし、API も呼ばないことを確認する。
  it('disables single and batch cleanup of idle Qwen Live tasks', () => {
    sessionsState.sessions = [
      session('live', {
        displayName: 'Live task',
        sourceType: 'qwen-live',
        clientCount: 1,
        hasActivePrompt: false,
      }),
    ];
    render();
    expect(rowTitles()).toEqual(['Live task']);
    for (const action of ['Archive', 'Delete']) {
      expect(rowActionButton(rows()[0]!, action).disabled).toBe(true);
    }
    act(() => click(selectAllCheckbox()));
    expect(footerButton('Archive')!.disabled).toBe(true);
    expect(footerButton('Delete')!.disabled).toBe(true);
    expect(workspaceClient.deleteSessionsData).not.toHaveBeenCalled();
    expect(workspaceClient.archiveSessionsData).not.toHaveBeenCalled();
  });

  // 【補足】バックグラウンド作業だけが動いているセッション（カード上はアイドル）も、削除系の操作を無効にする。
  it('disables cleanup for a session whose only activity is background work', () => {
    // The card grades this session idle, so the grade alone would offer both
    // destructive actions while the sidebar refuses them.
    // カードはこのセッションをアイドルと判定するので、その判定だけに頼ると、サイドバーでは拒否される
    // 破壊的操作を両方とも提示してしまう。
    sessionsState.sessions = [
      session('background-only', {
        displayName: 'Background task',
        clientCount: 1,
        hasActivePrompt: false,
        hasRunningBackgroundTasks: true,
        activeWorkState: 'idle',
      }),
    ];
    render();
    expect(rowTitles()).toEqual(['Background task']);
    for (const action of ['Archive', 'Delete']) {
      expect(rowActionButton(rows()[0]!, action).disabled).toBe(true);
    }
    act(() => click(selectAllCheckbox()));
    expect(footerButton('Archive')!.disabled).toBe(true);
    expect(footerButton('Delete')!.disabled).toBe(true);
    expect(workspaceClient.archiveSessionsData).not.toHaveBeenCalled();
    expect(workspaceClient.deleteSessionsData).not.toHaveBeenCalled();
  });

  // 【補足】検索語がブランチ名・PR 番号（# の有無どちらも）・セッション ID に大文字小文字を区別せず一致することを、
  // it.each でパラメータ化して確認する。
  it.each(['FEATURE/TOPIC', '1234', '#1234', 'SESSION-SEARCH'])(
    'searches branch, PR and ID metadata: %s',
    (query) => {
      sessionsState.sessions = [
        session('session-search', {
          displayName: 'Match',
          branch: { name: 'feature/topic', baseBranch: 'main' },
          prs: [{ number: 1234, url: 'https://github.com/o/r/pull/1234' }],
        }),
        session('other', { displayName: 'Other' }),
      ];
      render();
      act(() => setInputValue(container!.querySelector('input')!, query));
      expect(rowTitles()).toEqual(['Match']);
    },
  );

  // 【補足】「対応が必要」フィルターが承認待ちと質問待ちをまとめて表示し、ライブ更新で条件から外れた行の選択が外れることを確認する。
  it('groups approval and question sessions as needing attention and drops stale selections', () => {
    sessionsState.sessions = [
      session('approval', {
        displayName: 'Approval',
        isWaitingForPermission: true,
      }),
      session('question', {
        displayName: 'Question',
        isWaitingForUserQuestion: true,
      }),
      session('running', { displayName: 'Run', hasActivePrompt: true }),
      session('idle', { displayName: 'Idle' }),
    ];
    render();
    act(() => click(statusFilterButton('Needs attention')));
    expect(rowTitles()).toEqual(['Approval', 'Question']);
    expect(
      statusFilterButton('Needs attention').getAttribute('aria-pressed'),
    ).toBe('true');
    act(() => click(rowCheckbox(rows()[0]!)));
    sessionsState.sessions = sessionsState.sessions.map((s) =>
      s.sessionId === 'approval'
        ? { ...s, isWaitingForPermission: false, hasActivePrompt: true }
        : s,
    );
    rerender();
    expect(rowTitles()).toEqual(['Question']);
    expect(footerButton('Open in new tab')).toBeNull();
    expect(statusFilterButton('Running').textContent).toContain('2');
  });

  // 【補足】状態フィルターを変えるとページと選択がリセットされ、検索語とも AND で組み合わさることを確認する
  // （ページサイズは localStorage で 10 に設定）。
  it('resets page and selection on status changes and combines them with search', () => {
    window.localStorage.setItem(
      'qwen-web-shell-session-overview-page-size',
      '10',
    );
    sessionsState.sessions = [
      ...Array.from({ length: 12 }, (_, i) =>
        session(`run-${i}`, { displayName: `Run ${i}`, hasActivePrompt: true }),
      ),
      session('idle', { displayName: 'Idle match' }),
    ];
    render();
    act(() => click(footerButton('Next')!));
    act(() => click(rowCheckbox(rows()[0]!)));
    act(() => click(statusFilterButton('Idle')));
    expect(rowTitles()).toEqual(['Idle match']);
    expect(container!.textContent).toContain('Page 1 of 1');
    expect(footerButton('Open in new tab')).toBeNull();
    act(() => setInputValue(container!.querySelector('input')!, 'Run'));
    expect(container!.textContent).toContain('No data');
    act(() => click(statusFilterButton('Running')));
    expect(rowTitles()).toHaveLength(10);
    expect(statusFilterButton('Idle').textContent).toContain('0');
  });

  // 【補足】セッションが無いとき、表の tbody の中に空状態を表示し、更新ボタンは残すことを確認する。
  it('renders an empty state when there are no sessions', () => {
    render();
    const empty = container!.querySelector('[data-slot="data-table-empty"]');
    expect(empty?.closest('tbody')).not.toBeNull();
    expect(empty?.textContent).toContain('No sessions yet');
    expect(footerButton('Refresh')).not.toBeNull();
  });

  // 【補足】初回の読み込みが失敗しても、手動更新ボタンで reload できることを確認する。
  it('keeps manual refresh available when the initial load fails', async () => {
    sessionsState.error = new Error('offline');
    render();
    act(() => click(footerButton('Refresh')!));
    await flushAsync();
    expect(sessionsReload).toHaveBeenCalledOnce();
  });

  // 【補足】/status の保留中権限によって承認待ちになった行が先頭に並ぶことを確認する。
  it('renders rows ranked with needs-approval first', () => {
    sessionsState.sessions = [
      session('s-idle', { displayName: 'Bravo' }),
      session('s-run', { displayName: 'Alpha', hasActivePrompt: true }),
      session('s-appr', { displayName: 'Charlie' }),
    ];
    statusState.report = {
      full: {
        sessions: [statusSession('s-appr', { pendingPermissionCount: 1 })],
      },
    };
    render();
    expect(rowTitles()).toEqual(['Charlie', 'Alpha', 'Bravo']);
  });

  // 【補足】各状態の表示文言とアイコンを区別し、スピナーは実行中だけに出すこと、
  // 行頭の注意キュー（status cue）と状態列のアイコンが一致することを確認する。
  it('distinguishes actionable states and only spins for running turns', () => {
    sessionsState.sessions = [
      session('s-run', { displayName: 'Run', hasActivePrompt: true }),
      session('s-appr', {
        displayName: 'Approval',
        isWaitingForPermission: true,
        hasActivePrompt: true,
      }),
      session('s-q', {
        displayName: 'Question',
        isWaitingForUserQuestion: true,
        hasActivePrompt: true,
      }),
      session('s-idle', { displayName: 'Still' }),
    ];
    render();
    const states = rows().map((row) =>
      row.querySelector('[data-web-shell-session-status]'),
    );
    expect(states.map((state) => state?.textContent)).toEqual([
      'Needs approval',
      'User input needed',
      'Running',
      'Idle',
    ]);
    expect(
      states.map(
        (state) => !!state?.querySelector('[data-web-shell-session-loading]'),
      ),
    ).toEqual([false, false, true, false]);
    expect(
      states[0]?.querySelector('svg.lucide-shield-question-mark'),
    ).not.toBeNull();
    expect(
      states[1]?.querySelector('svg.lucide-circle-question-mark'),
    ).not.toBeNull();
    expect(states[3]?.querySelector('svg.lucide-circle')).not.toBeNull();
    // The attention cue and the status column pick their icon twice; pin
    // them to the same glyph so the mappings cannot drift apart.
    // 注意キューと状態列はそれぞれ別々にアイコンを選んでいるので、同じグリフに固定して
    // 対応表がずれないようにする。
    for (const index of [0, 1]) {
      const cueIcon = rows()[index]!.querySelector(
        '[data-web-shell-session-status-cue] svg',
      );
      expect(cueIcon?.outerHTML).toBe(
        states[index]?.querySelector('svg')?.outerHTML,
      );
    }
    const runningCue = rows()[2]!.querySelector(
      '[data-web-shell-session-status-cue="running"]',
    )?.firstElementChild;
    const statusSpinner = states[2]?.querySelector(
      '[data-web-shell-session-loading]',
    );
    expect(runningCue).toBeInstanceOf(HTMLSpanElement);
    expect(statusSpinner).toBeInstanceOf(HTMLSpanElement);
    expect(runningCue?.className).toBe(statusSpinner?.className);
    // An idle row renders no attention cue at all.
    // アイドル行には注意キューを一切表示しない。
    expect(
      rows()[3]!.querySelector('[data-web-shell-session-status-cue]'),
    ).toBeNull();
  });

  // 【補足】activeWorkState: 'active'（バックグラウンド作業中）はアクティブなプロンプトが無くても実行中に数え、削除系の操作も無効にする。
  it('counts background work as running even without an active prompt', () => {
    sessionsState.sessions = [
      session('s-bg', {
        displayName: 'Background',
        hasActivePrompt: false,
        activeWorkState: 'active',
      }),
      session('s-idle', { displayName: 'Plain idle' }),
    ];
    render();
    const state = rows()[0]!.querySelector('[data-web-shell-session-status]');
    expect(state?.textContent).toBe('Running');
    expect(
      state?.querySelector('[data-web-shell-session-loading]'),
    ).not.toBeNull();
    expect(statusFilterButton('Running').textContent).toContain('1');
    expect(statusFilterButton('Idle').textContent).toContain('1');
    // A session with live background work is not safe to archive or delete.
    // バックグラウンド作業が動いているセッションは、アーカイブや削除をしても安全ではない。
    expect(rowActionButton(rows()[0]!, 'Archive').disabled).toBe(true);
    expect(rowActionButton(rows()[0]!, 'Delete').disabled).toBe(true);
  });

  // 【補足】行（セル）のクリックでそのセッションを所属ワークスペース付きで開き、選択はチェックボックスでのみ行われることを確認する。
  it('opens the owning session on row click and selects only with the checkbox', () => {
    sessionsState.sessions = [session('s-run', { displayName: 'Alpha' })];
    render();
    act(() => click(rows()[0]!.querySelectorAll('td')[2] as HTMLElement));
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
      's-run',
      '/w',
      undefined,
    );
    expect(rowCheckbox(rows()[0]!).getAttribute('data-state')).toBe(
      'unchecked',
    );
    onOpenSession.mockClear();
    act(() => click(rowCheckbox(rows()[0]!)));
    expect(rowCheckbox(rows()[0]!).getAttribute('data-state')).toBe('checked');
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  // 【補足】テキストを選択している間のクリックでは画面遷移しない（文字列をコピーしたい利用者のため）。
  // タイトルのボタンは detail=0 の click（title.click() のようなキーボード等による起動）なら開く。選択を解除すれば通常どおり開く。
  it('keeps text selection in the overview without navigating', () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    const cell = rows()[0]!.querySelectorAll('td')[2]!;
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(cell);
    selection.addRange(range);
    try {
      act(() => click(cell));
      expect(onOpenSession).not.toHaveBeenCalled();
      const title = titleTrigger(rows()[0]!);
      act(() =>
        title.dispatchEvent(
          new MouseEvent('click', { bubbles: true, detail: 1 }),
        ),
      );
      expect(onOpenSession).not.toHaveBeenCalled();
      act(() => title.click());
      expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
        's1',
        '/w',
        undefined,
      );
      onOpenSession.mockClear();
    } finally {
      selection.removeAllRanges();
    }
    act(() => click(cell));
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
      's1',
      '/w',
      undefined,
    );
  });

  // 【補足】インライン名前変更の最中に行の普通のセルをクリックしても、下書きが失われず、セッションも開かないことを確認する。
  // mousedown の既定動作を抑止してフォーカス移動（blur による編集取り消し）を防ぐ仕組みの検証。
  it('keeps an inline rename draft when clicking a plain row cell', () => {
    connectionState.sessionId = 's1';
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Rename')));
    const input = container!.querySelector<HTMLInputElement>(
      'input[aria-label="Rename: One"]',
    )!;
    act(() => setInputValue(input, 'Renamed'));
    // The editor keeps native mousedown so the caret can be placed.
    // 入力欄自体ではキャレットを置けるよう、ネイティブの mousedown をそのまま通す。
    const editorMouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      button: 0,
    });
    act(() => input.dispatchEvent(editorMouseDown));
    expect(editorMouseDown.defaultPrevented).toBe(false);
    // In-row controls get a prevented mousedown instead: no blur-cancel may
    // remount the pressed node before mouseup, so their click still lands.
    // 行内の他のコントロールでは mousedown の既定動作を抑止する。blur による取り消しで、押したノードが
    // mouseup より前に再マウントされることが無いので、その click が確実に届く。
    const actionMouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      button: 0,
    });
    act(() =>
      rowActionButton(rows()[0]!, 'Rename').dispatchEvent(actionMouseDown),
    );
    expect(actionMouseDown.defaultPrevented).toBe(true);
    expect(input.value).toBe('Renamed');
    const cell = rows()[0]!.querySelectorAll('td')[2]!;
    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      cell.dispatchEvent(mouseDown);
      if (!mouseDown.defaultPrevented) input.blur();
    });
    expect(mouseDown.defaultPrevented).toBe(true);
    act(() => click(cell));
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(input.isConnected).toBe(true);
    expect(input.value).toBe('Renamed');
    expect(document.activeElement).toBe(input);
  });

  // 【補足】名前変更中は詳細ボタンを無効化し、押しても下書きやフォーカスが失われないことを確認する。
  it('keeps an inline rename draft when clicking the details button', () => {
    connectionState.sessionId = 's1';
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Rename')));
    const input = container!.querySelector<HTMLInputElement>(
      'input[aria-label="Rename: One"]',
    )!;
    act(() => setInputValue(input, 'Renamed'));
    const details = rowActionButton(rows()[0]!, 'Details for One');
    expect(details.disabled).toBe(true);
    // Native activation: a click on the disabled button fires nothing, so
    // the popover cannot steal focus and blur-cancel the draft.
    // ネイティブの起動動作: 無効化されたボタンへの click は何も発火しないので、ポップオーバーが
    // フォーカスを奪って下書きを blur で取り消すことはない。
    act(() => details.click());
    expect(input.isConnected).toBe(true);
    expect(input.value).toBe('Renamed');
    expect(document.activeElement).toBe(input);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  // 【補足】名前変更中に「Time」列の並べ替えヘッダーを押すと、編集を（保存せずに）終了し、フォーカスが並べ替えボタンに
  // 移ることを、1 ページに収まる件数（4）と収まらない件数（11）で確認する。
  it.each([4, 11])(
    'ends rename and focuses the sort header with %i sessions',
    async (count) => {
      connectionState.sessionId = 's0';
      window.localStorage.setItem(
        'qwen-web-shell-session-overview-page-size',
        '10',
      );
      sessionsState.sessions = Array.from({ length: count }, (_, index) =>
        session(`s${index}`, {
          displayName: `Session ${index}`,
          updatedAt: new Date(Date.UTC(2026, 8, 20 - index)).toISOString(),
        }),
      );
      render();
      act(() => click(rowActionButton(rows()[0]!, 'Rename')));
      const input = container!.querySelector<HTMLInputElement>(
        'input[aria-label="Rename: Session 0"]',
      )!;
      act(() => setInputValue(input, 'Unsaved name'));
      const sortButton = () =>
        container!.querySelector<HTMLButtonElement>(
          'thead th:nth-child(4) button',
        )!;
      act(() => click(sortButton()));
      await flushAsync();
      expect(
        container!.querySelector('input[aria-label="Rename: Session 0"]'),
      ).toBeNull();
      expect(
        container!
          .querySelector('thead th:nth-child(4)')
          ?.getAttribute('aria-sort'),
      ).toBe('ascending');
      expect(document.activeElement).toBe(sortButton());
      expect(rowTitles().includes('Session 0')).toBe(count === 4);
      expect(workspaceActions.renameSession).not.toHaveBeenCalled();
    },
  );

  // 【補足】クリックで詳細ポップオーバーを固定表示した後に、同じ行/別の行のタイトルへホバーしても、
  // ポップオーバーは常に 1 つだけになることを確認する。偽タイマー（vi.useFakeTimers）でホバー遅延 300ms を進める。
  it.each([false, true])(
    'keeps only one details popover when hovering after click (same row: %s)',
    async (sameRow) => {
      sessionsState.sessions = [
        session('a', { displayName: 'Alpha' }),
        session('b', { displayName: 'Bravo' }),
      ];
      vi.useFakeTimers();
      try {
        render();
        await act(async () =>
          click(rowActionButton(rows()[0]!, 'Details for Alpha')),
        );
        const target = titleTrigger(rows()[sameRow ? 0 : 1]!);
        await act(async () => {
          target.dispatchEvent(new Event('pointerover', { bubbles: true }));
          vi.advanceTimersByTime(300);
        });
        await act(async () => vi.advanceTimersByTime(0));
        const dialogs = document.querySelectorAll('[role="dialog"]');
        expect(dialogs).toHaveLength(1);
        expect(dialogs[0]?.getAttribute('aria-label')).toBe(
          sameRow ? 'Alpha' : 'Bravo',
        );
        expect(dialogs[0]?.getAttribute('data-state')).toBe('open');
        expect(document.activeElement).toBe(target);
        await act(async () => {
          target.dispatchEvent(new Event('pointerout', { bubbles: true }));
          vi.advanceTimersByTime(100);
        });
        expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(0);
        expect(document.activeElement).toBe(target);
        expect(onOpenSession).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // 【補足】ホバー詳細の表示中に名前変更を始め、Escape または blur で取り消した後に、ホバー詳細が勝手に再表示されないことを確認する。
  it.each(['Escape', 'blur'])(
    'does not reopen hover details after cancelling rename with %s',
    async (dismissal) => {
      connectionState.sessionId = 'a';
      sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
      vi.useFakeTimers();
      try {
        render();
        const title = titleTrigger(rows()[0]!);
        await act(async () => {
          title.dispatchEvent(new Event('pointerover', { bubbles: true }));
          vi.advanceTimersByTime(300);
        });
        expect(document.querySelector('[role="dialog"]')).not.toBeNull();
        await act(async () => {
          title.dispatchEvent(new Event('pointerout', { bubbles: true }));
          vi.advanceTimersByTime(50);
          click(rowActionButton(rows()[0]!, 'Rename'));
        });
        const input = container!.querySelector<HTMLInputElement>(
          'input[aria-label="Rename: Alpha"]',
        )!;
        expect(input).not.toBeNull();
        expect(document.querySelector('[role="dialog"]')).toBeNull();
        await act(async () => {
          if (dismissal === 'blur') input.blur();
          else
            input.dispatchEvent(
              new KeyboardEvent('keydown', {
                key: 'Escape',
                bubbles: true,
              }),
            );
        });
        await act(async () => vi.advanceTimersByTime(300));
        expect(
          container!.querySelector('input[aria-label="Rename: Alpha"]'),
        ).toBeNull();
        expect(document.querySelector('[role="dialog"]')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // 【補足】一覧が縮んでページが最終ページに丸められても、まだ表示されている行の詳細ポップオーバー / 名前変更の下書きが
  // 保たれることを確認する。
  it.each(['details', 'rename'])(
    'preserves %s when a catalog shrink clamps its still-visible row to the last page',
    async (mode) => {
      connectionState.sessionId = 's12';
      window.localStorage.setItem(
        'qwen-web-shell-session-overview-page-size',
        '10',
      );
      sessionsState.sessions = Array.from({ length: 15 }, (_, i) =>
        session(`s${i}`, { displayName: `Session ${i}` }),
      );
      render();
      act(() => click(footerButton('Next')!));
      const row = rows().find(
        (entry) => titleTrigger(entry).textContent === 'Session 12',
      )!;
      await act(async () =>
        click(
          rowActionButton(
            row,
            mode === 'details' ? 'Details for Session 12' : 'Rename',
          ),
        ),
      );
      if (mode === 'rename')
        act(() =>
          setInputValue(
            container!.querySelector<HTMLInputElement>(
              'input[aria-label="Rename: Session 12"]',
            )!,
            'Preserved draft',
          ),
        );
      sessionsState.sessions = sessionsState.sessions.slice(5);
      rerender();
      await flushAsync();
      expect(container!.textContent).toContain('Page 1 of 1');
      if (mode === 'details') {
        expect(rowTitles()).toContain('Session 12');
        expect(
          document.querySelector('[role="dialog"]')?.getAttribute('aria-label'),
        ).toBe('Session 12');
      } else {
        expect(
          container!.querySelector<HTMLInputElement>(
            'input[aria-label="Rename: Session 12"]',
          )?.value,
        ).toBe('Preserved draft');
      }
    },
  );

  // 【補足】ライブ更新で編集中の行がフィルター外やページ外に移って見えなくなったら名前変更を取り消し、
  // その後の行クリックが通常どおり動くこと、行が戻っても編集が復活しないことを確認する。
  it.each(['filter', 'page'])(
    'cancels an invisible rename after a live update changes its %s',
    async (mode) => {
      connectionState.sessionId = 'target';
      window.localStorage.setItem(
        'qwen-web-shell-session-overview-page-size',
        '10',
      );
      const target = session('target', {
        displayName: 'Target',
        isWaitingForPermission: true,
      });
      sessionsState.sessions = [
        session('question', {
          displayName: 'Question',
          isWaitingForUserQuestion: true,
        }),
        ...Array.from({ length: 9 }, (_, i) => session(`idle-${i}`)),
        target,
      ];
      render();
      if (mode === 'filter')
        act(() => click(statusFilterButton('Needs attention')));
      const row = rows().find(
        (entry) => titleTrigger(entry).textContent === 'Target',
      )!;
      act(() => click(rowActionButton(row, 'Rename')));
      act(() =>
        setInputValue(
          container!.querySelector<HTMLInputElement>(
            'input[aria-label="Rename: Target"]',
          )!,
          'Hidden draft',
        ),
      );
      sessionsState.sessions = sessionsState.sessions.map((entry) =>
        entry.sessionId === 'target'
          ? { ...entry, isWaitingForPermission: false }
          : entry,
      );
      rerender();
      await flushAsync();
      expect(
        container!.querySelector('input[aria-label="Rename: Target"]'),
      ).toBeNull();
      const cell = rows()[0]!.querySelectorAll('td')[2]!;
      const mouseDown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
        button: 0,
      });
      act(() => cell.dispatchEvent(mouseDown));
      expect(mouseDown.defaultPrevented).toBe(false);
      act(() => click(cell));
      expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
        'question',
        '/w',
        undefined,
      );
      sessionsState.sessions = sessionsState.sessions.map((entry) =>
        entry.sessionId === 'target' ? target : entry,
      );
      rerender();
      await flushAsync();
      expect(rowTitles()).toContain('Target');
      expect(
        container!.querySelector('input[aria-label="Rename: Target"]'),
      ).toBeNull();
      expect(workspaceActions.renameSession).not.toHaveBeenCalled();
    },
  );

  // 【補足】ライブ更新で詳細ポップオーバーの基準行（アンカー）が消えたら閉じ、フォーカスを <body> ではなくパネルへ移すことを確認する。
  it.each(['filter', 'page'])(
    'closes details when live state removes its anchor through a %s',
    async (mode) => {
      window.localStorage.setItem(
        'qwen-web-shell-session-overview-page-size',
        '10',
      );
      const target = session('target', {
        displayName: 'Target',
        isWaitingForPermission: true,
      });
      sessionsState.sessions = [
        ...Array.from({ length: 10 }, (_, i) =>
          session(`idle-${i}`, { displayName: `Idle ${i}` }),
        ),
        target,
      ];
      render();
      if (mode === 'filter')
        act(() => click(statusFilterButton('Needs attention')));
      const row = rows().find((candidate) =>
        candidate.textContent?.includes('Target'),
      )!;
      await act(async () => click(rowActionButton(row, 'Details for Target')));
      const dialog = document.querySelector('[role="dialog"]');
      expect(dialog).not.toBeNull();
      expect(dialog!.contains(document.activeElement)).toBe(true);
      sessionsState.sessions = sessionsState.sessions.map((entry) =>
        entry.sessionId === 'target'
          ? { ...entry, isWaitingForPermission: false }
          : entry,
      );
      rerender();
      await flushAsync();
      expect(rowTitles()).not.toContain('Target');
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      // The pinned popover held focus when its row left; the handoff must
      // land on the panel, not <body> or a detached node.
      // 固定表示のポップオーバーは、行が消えた時点でフォーカスを持っていた。その移し先は <body> や
      // 切り離されたノードではなく、パネルでなければならない。
      expect(document.activeElement).toBe(
        container!.querySelector('[data-web-shell-session-panel]'),
      );
      sessionsState.sessions = sessionsState.sessions.map((entry) =>
        entry.sessionId === 'target' ? target : entry,
      );
      rerender();
      await flushAsync();
      expect(rowTitles()).toContain('Target');
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    },
  );

  // 【補足】タイトルは button 要素（キーボードでフォーカス可能）で、押すとセッションを開き、行は選択しないことを確認する。
  it('keeps the title keyboard-focusable for opening a session', () => {
    sessionsState.sessions = [session('s-run', { displayName: 'Alpha' })];
    render();
    const title = titleTrigger(rows()[0]!);
    expect(title.tagName).toBe('BUTTON');
    act(() => click(title));
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
      's-run',
      '/w',
      undefined,
    );
    expect(rowCheckbox(rows()[0]!).getAttribute('data-state')).toBe(
      'unchecked',
    );
  });

  // 【補足】タイトルに 300ms ホバーすると詳細（タイトル・パス・ブランチ・PR・Issue・承認待ち状態）が表示され、
  // 299ms ではまだ出ないことを偽タイマーで確認する。承認待ちは互換用の /status レポートから判定される。
  it('shows full session details on title hover including compatibility approval state', async () => {
    sessionsState.sessions = [
      session('session-details', {
        displayName: 'A long session title',
        workspaceCwd: '/workspace/long/path',
        branch: { name: 'feature/details', baseBranch: 'main' },
        prs: [
          {
            number: 123,
            url: 'https://github.com/o/r/pull/123',
            issues: [
              {
                number: 45,
                url: 'https://github.com/o/r/issues/45',
                state: 'open',
              },
            ],
          },
        ],
      }),
    ];
    statusState.report = {
      full: {
        sessions: [
          statusSession('session-details', {
            workspaceCwd: '/workspace/long/path',
            pendingPermissionCount: 1,
          }),
        ],
      },
    };
    vi.useFakeTimers();
    try {
      render();
      await act(async () => {
        titleTrigger(rows()[0]!).dispatchEvent(
          new Event('pointerover', { bubbles: true }),
        );
        vi.advanceTimersByTime(299);
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      await act(async () => {
        vi.advanceTimersByTime(1);
        await Promise.resolve();
      });
      const details = document.querySelector('[role="dialog"]');
      for (const text of [
        'A long session title',
        '/workspace/long/path',
        'feature/details',
        'session-details',
        'Pull Request #123',
        'Issue #45',
        'Needs approval',
      ]) {
        expect(details?.textContent).toContain(text);
      }
      expect(onOpenSession).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】互換用の /status レポートの実行中情報が、行と詳細の両方に反映されることを確認する。
  it('uses compatibility status reports for running details', async () => {
    sessionsState.sessions = [
      session('report-run', { displayName: 'Report run' }),
    ];
    statusState.report = {
      full: {
        sessions: [statusSession('report-run', { hasActivePrompt: true })],
      },
    };
    render();
    await act(async () =>
      click(rowActionButton(rows()[0]!, 'Details for Report run')),
    );
    expect(
      rows()[0]!.querySelector('[data-web-shell-session-status]')?.textContent,
    ).toBe('Running');
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('Running');
    expect(dialog?.textContent).not.toContain('Idle');
  });

  // 【補足】セッション ID は表の列に出さず、詳細ボタンのポップオーバーの中だけに出すことを確認する。
  it('keeps the session ID out of the table and offers a details button', async () => {
    sessionsState.sessions = [
      session('session-id-for-details', { displayName: 'Details' }),
    ];
    render();
    expect(container!.querySelector('[data-web-shell-session-id]')).toBeNull();
    expect(
      Array.from(container!.querySelectorAll('thead th')).map(
        (header) => header.textContent,
      ),
    ).not.toContain('Session ID');
    await act(async () =>
      click(rowActionButton(rows()[0]!, 'Details for Details')),
    );
    expect(
      document.querySelector('[role="dialog"] [data-web-shell-session-id]')
        ?.textContent,
    ).toBe('session-id-for-details');
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(rowCheckbox(rows()[0]!).getAttribute('data-state')).toBe(
      'unchecked',
    );
  });

  // 【補足】詳細ボタンからワークスペースの完全なパスを確認できることを検証する。
  it('shows the full workspace path through the explicit details entry', async () => {
    sessionsState.sessions = [
      session('s1', {
        displayName: 'One',
        workspaceCwd: '/workspace/with/a/long/path',
      }),
    ];
    render();
    await act(async () =>
      click(rowActionButton(rows()[0]!, 'Details for One')),
    );
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      '/workspace/with/a/long/path',
    );
  });

  // 【補足】列構成（選択・タイトル・状態・時間・操作）と、タイトルの下にワークスペース名・ブランチ・PR バッジ（#123 +2）を
  // まとめて省略表示（truncate）することを確認する。
  it('keeps workspace, branch and PR together below the session title', () => {
    sessionsState.sessions = [
      session('s1', {
        displayName: 'One',
        worktree: {
          slug: 'one',
          path: '/wt/one',
          branch: 'feature/a-very-long-branch-name',
        },
        prs: [
          { number: 121, url: 'https://github.com/o/r/pull/121' },
          { number: 122, url: 'https://github.com/o/r/pull/122' },
          { number: 123, url: 'https://github.com/o/r/pull/123' },
        ],
      }),
      session('s2', { displayName: 'Two' }),
    ];
    render();
    const headers = Array.from(container!.querySelectorAll('thead th'));
    expect(headers.map((header) => header.textContent)).toEqual([
      '',
      'Title',
      'Status',
      'Time',
      'Actions',
    ]);
    const titleCell = titleTrigger(rows()[0]!).closest('td');
    expect(
      titleCell?.querySelector('[data-web-shell-session-git]')?.textContent,
    ).toBe('feature/a-very-long-branch-name');
    expect(
      titleCell?.querySelector('[data-web-shell-session-workspace]')
        ?.textContent,
    ).toBe('w');
    expect(
      titleCell
        ?.querySelector('[data-web-shell-session-workspace]')
        ?.getAttribute('title'),
    ).toBe('/w');
    expect(
      titleCell
        ?.querySelector('[data-web-shell-session-git]')
        ?.getAttribute('title'),
    ).toBe('feature/a-very-long-branch-name');
    expect(titleCell?.querySelector('a')?.textContent).toBe('#123 +2');
    for (const selector of [
      '[data-web-shell-session-git]',
      '[data-web-shell-session-workspace]',
    ]) {
      expect(titleCell?.querySelector(selector)?.className).toContain(
        'truncate',
      );
    }
    expect(rows()[1]?.querySelector('[data-web-shell-session-git]')).toBeNull();
  });

  // 【補足】worktree のブランチが空文字なら、worktree のスラッグを表示することを確認する。
  it('falls back to the worktree slug when the branch is empty', () => {
    // A detached managed worktree reports branch:''; the slug must display
    // explicitly (an absent branch would not distinguish || from ??).
    // 切り離し状態（detached）の管理 worktree は branch:'' を報告する。スラッグを明示的に表示しなければならない
    // （branch が未定義のケースでは || と ?? の違いを区別できないので、あえて空文字で試す）。
    // 【補足】`??` は null/undefined のときだけ右辺を使い、`||` は空文字などの偽値でも右辺を使う。
    sessionsState.sessions = [
      session('s1', {
        displayName: 'One',
        worktree: { slug: 'detached-slug', path: '/wt/one', branch: '' },
      }),
    ];
    render();
    const titleCell = titleTrigger(rows()[0]!).closest('td');
    expect(
      titleCell?.querySelector('[data-web-shell-session-git]')?.textContent,
    ).toBe('detached-slug');
  });

  // 【補足】PR バッジのクリックではセッションを開かず、行も選択しない（バッジ側で stopPropagation している）。
  it('does not open the session when a PR badge is clicked', async () => {
    sessionsState.sessions = [
      session('s1', {
        displayName: 'One',
        prs: [{ number: 123, url: 'https://github.com/o/r/pull/123' }],
      }),
    ];
    render();
    const badge = rows()[0]!.querySelector('a')!;
    await act(async () =>
      badge.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      ),
    );
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(rowCheckbox(rows()[0]!).getAttribute('data-state')).toBe(
      'unchecked',
    );
  });

  // 【補足】Git 情報が無いセッションでも詳細（ID・状態）を表示できることを確認する。
  it('provides details even when a session has no Git metadata', async () => {
    sessionsState.sessions = [
      session('no-worktree', { displayName: 'No worktree' }),
    ];
    render();
    await act(async () =>
      click(rowActionButton(rows()[0]!, 'Details for No worktree')),
    );
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'no-worktree',
    );
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'Idle',
    );
  });

  // 【補足】詳細のコピーボタンでセッション ID をクリップボードに書き込み、チェックマーク表示が 2 秒後にコピーアイコンへ戻ること、
  // 行を開いたり選択したりしないことを確認する。navigator.clipboard はテスト用に差し替える。
  it('copies the session ID from details without opening or selecting the row', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    try {
      sessionsState.sessions = [
        session('session-to-copy', { displayName: 'Copy' }),
      ];
      render();
      await act(async () =>
        click(rowActionButton(rows()[0]!, 'Details for Copy')),
      );
      const copy = document.querySelector(
        '[data-web-shell-session-id-copy]',
      ) as HTMLButtonElement;
      expect(copy.tabIndex).toBe(0);
      await act(async () => copy.click());
      expect(writeText).toHaveBeenCalledWith('session-to-copy');
      expect(copy.querySelector('.lucide-check')).not.toBeNull();
      expect(onOpenSession).not.toHaveBeenCalled();
      expect(rowCheckbox(rows()[0]!).getAttribute('data-state')).toBe(
        'unchecked',
      );
      act(() => vi.advanceTimersByTime(2000));
      expect(copy.querySelector('.lucide-copy')).not.toBeNull();
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard');
      vi.useRealTimers();
    }
  });

  // 【補足】他ワークスペースのセッションをクリックしたら、そのワークスペースの cwd（'/wsB'）付きで開くことを確認する。
  it("passes the owning workspace cwd when clicking another workspace's session", async () => {
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('s-run', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync();
    const beta = rows().find((tr) => tr.textContent?.includes('Beta'))!;
    act(() => click(titleTrigger(beta)));
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
      'b1',
      '/wsB',
      undefined,
    );
  });

  // 【補足】同じセッション ID が別ワークスペースにある場合、「現在」表示・選択・操作がそれぞれ独立することを確認する。
  // 副ワークスペース側のアーカイブはその限定クライアント経由で行い、主側の現在セッションの通知は起きない。
  // 同じ ID を含む選択では、まとめて開くボタンも無効になる。
  it('keeps equal session ids in different workspaces independent', async () => {
    connectionState.sessionId = 'same';
    connectionState.workspaceCwd = '';
    connectionState.capabilities = {
      features: ['session_archive', 'workspace_qualified_rest_core'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [
      session('same', { workspaceCwd: '/w', displayName: 'Primary' }),
    ];
    otherWorkspaceSessions['/wsB'] = [
      session('same', { workspaceCwd: '/wsB', displayName: 'Secondary' }),
    ];
    render({ onOpenSplit: vi.fn(), onCurrentSessionRemoved });
    await flushAsync();

    expect(rowTitles()).toEqual(['Primary', 'Secondary']);
    const primary = rows().find((row) => row.textContent?.includes('Primary'))!;
    const secondary = rows().find((row) =>
      row.textContent?.includes('Secondary'),
    )!;
    expect(primary.textContent).toContain('Current');
    expect(secondary.textContent).not.toContain('Current');

    act(() => click(rowCheckbox(secondary)));
    expect(rowCheckbox(primary).getAttribute('data-state')).toBe('unchecked');
    expect(rowCheckbox(secondary).getAttribute('data-state')).toBe('checked');
    expect(footerButton('Open in new tab')?.disabled).toBe(true);
    expect(footerButton('Open in split')?.disabled).toBe(true);

    act(() => click(rowActionButton(secondary, 'Archive')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(workspaceClient.workspaceByCwd).toHaveBeenCalledWith('/wsB');
    const qualified = workspaceClient.workspaceByCwd.mock.results.at(-1)!.value;
    expect(qualified.archiveSessionsData).toHaveBeenCalledWith(['same']);
    expect(workspaceActions.archiveSession).not.toHaveBeenCalled();
    expect(onCurrentSessionRemoved).not.toHaveBeenCalled();
  });

  // 【補足】一括操作のボタンは行を選択している間だけ表示し、ページ送りは常に使えることを確認する。
  it('shows batch actions only while selected and keeps pagination available', () => {
    sessionsState.sessions = [session('s-run', { displayName: 'Alpha' })];
    render({ onOpenSplit: vi.fn() });
    const labels = ['Archive', 'Delete', 'Open in new tab', 'Open in split'];
    expect(labels.map(footerButton)).toEqual([null, null, null, null]);
    expect(container!.textContent).toContain('1 session(s)');
    expect(footerButton('Next')).not.toBeNull();
    act(() => click(rowCheckbox(rows()[0]!)));
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(container!.textContent).toContain('1 of 1 row(s) selected.');
    for (const label of labels) {
      const button = footerButton(label);
      expect(button).not.toBeNull();
      expect(button!.disabled).toBe(false);
    }
    act(() => click(rowCheckbox(rows()[0]!)));
    expect(labels.map(footerButton)).toEqual([null, null, null, null]);
    expect(container!.textContent).toContain('1 session(s)');
    expect(footerButton('Next')).not.toBeNull();
  });

  // 【補足】選択したセッションを「新しいタブで開く」と、並べ替え済みの順（承認待ちが先）の ?split=... を持つ URL を
  // 1 つのタブで開くことを確認する。
  it('opens the selected sessions as a split in ONE new tab (?split=…)', () => {
    sessionsState.sessions = [
      session('s-idle', { displayName: 'Bravo' }),
      session('s-appr', {
        displayName: 'Charlie',
        isWaitingForPermission: true,
      }),
    ];
    render();
    act(() => click(selectAllCheckbox()));
    const openInTab = footerButton('Open in new tab') as HTMLButtonElement;
    act(() =>
      openInTab.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    // A single new tab whose URL carries the ranked split (needs-approval
    // first).
    // 新しいタブは 1 つだけで、その URL には並べ替え済みの分割指定（承認待ちが先頭）が入る。
    expect(openSpy).toHaveBeenCalledTimes(1);
    const [url, target] = openSpy.mock.calls[0];
    expect(target).toBe('_blank');
    expect(decodeURIComponent(String(url))).toContain('split=s-appr,s-idle');
  });

  // 【補足】開いたタブの window.opener を null にして、元のページを操作されないようにすることを確認する（URL に認証トークンを含むため）。
  it('severs window.opener on the new split tab (token is in its URL)', () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    const opened = { focus: vi.fn(), opener: {} as unknown };
    openSpy.mockReturnValue(opened);
    render();
    act(() => click(selectAllCheckbox()));
    const openInTab = footerButton('Open in new tab') as HTMLButtonElement;
    act(() =>
      openInTab.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    // The opener link is cut so the authenticated split tab can't script us.
    // 認証済みの分割タブから元のページをスクリプトで操作されないよう、opener の参照を切る。
    expect(opened.opener).toBeNull();
    expect(opened.focus).toHaveBeenCalledTimes(1);
  });

  // 【補足】分割表示には、利用者が並べ替えた表示順（時間の昇順）でセッション ID を渡すことを確認する。
  it('opens the selected sessions in the visible sort order', () => {
    sessionsState.sessions = [
      session('s-idle', {
        displayName: 'Bravo',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
      session('s-appr', {
        displayName: 'Charlie',
        isWaitingForPermission: true,
        updatedAt: '2026-01-02T00:00:00.000Z',
      }),
    ];
    const onOpenSplit = vi.fn();
    render({ onOpenSplit });
    const timeHeader = Array.from(container!.querySelectorAll('th')).find(
      (header) => header.textContent?.includes('Time'),
    )!;
    act(() => click(timeHeader.querySelector('button')!));
    act(() => click(selectAllCheckbox()));
    const splitButton = footerButton('Open in split') as HTMLButtonElement;
    act(() =>
      splitButton.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    expect(onOpenSplit).toHaveBeenCalledWith(['s-idle', 's-appr']);
  });

  // 【補足】window.open が null（ポップアップブロック）を返したら、ブロックされた旨の案内を出すことを確認する。
  it('surfaces the popup-blocked notice when window.open is blocked', () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    openSpy.mockReturnValue(null); // browser blocked the pop-up （ブラウザがポップアップをブロックした）
    render();
    act(() => click(selectAllCheckbox()));
    const openInTab = footerButton('Open in new tab') as HTMLButtonElement;
    act(() =>
      openInTab.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    expect(container!.textContent).toContain('Pop-up blocked');
  });

  // 【補足】再読み込みが失敗しても、直前の正常な行を残したままエラーを表示することを確認する。
  it('surfaces a refresh failure inline while keeping the last-good rows', () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    sessionsState.error = new Error('daemon unreachable');
    render();
    // The rows stay on screen (not replaced by the empty/error-only state)…
    // 行は画面に残したまま（空状態やエラーだけの表示に置き換えない）…
    expect(rowTitles()).toEqual(['One']);
    // …and the failure is still visible rather than silently swallowed.
    // …失敗も握りつぶさずに表示し続ける。
    expect(container!.textContent).toContain('daemon unreachable');
  });

  // 【補足】更新ボタンは通常アイコンを表示し、更新中は無効化してスピナーを回すことを確認する（reload の完了をテスト側で制御する）。
  it('shows a refresh icon and spins while refreshing', async () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    let finishReload: (() => void) | undefined;
    sessionsReload.mockImplementationOnce(
      () =>
        new Promise<DaemonSessionSummary[]>((resolve) => {
          finishReload = () => resolve(sessionsState.sessions);
        }),
    );
    render();
    const refreshButton = footerButton('Refresh') as HTMLButtonElement;

    expect(refreshButton.querySelector('[data-slot="spinner"]')).toBeNull();
    expect(refreshButton.querySelector('svg')).not.toBeNull();

    act(() => click(refreshButton));
    expect(refreshButton.disabled).toBe(true);
    expect(refreshButton.querySelector('[data-slot="spinner"]')).not.toBeNull();

    await act(async () => {
      finishReload?.();
      await Promise.resolve();
    });
    expect(refreshButton.disabled).toBe(false);
    expect(refreshButton.querySelector('[data-slot="spinner"]')).toBeNull();
  });

  // 【補足】一覧から消えたセッションの選択は外し、残っているセッションの選択は保つ。消えた行が戻っても選択は復活しない。
  it('drops removed session ids while preserving remaining selections', () => {
    sessionsState.sessions = [
      session('a', { displayName: 'A' }),
      session('b', { displayName: 'B' }),
    ];
    render();
    act(() => click(selectAllCheckbox()));
    expect(selectAllCheckbox().getAttribute('data-state')).toBe('checked');

    // 'a' leaves the list, but the still-present 'b' remains selected.
    // 'a' は一覧から消えるが、まだ存在する 'b' は選択されたまま。
    sessionsState.sessions = [session('b', { displayName: 'B' })];
    rerender();
    expect(selectAllCheckbox().getAttribute('data-state')).toBe('checked');
    expect(container!.textContent).toContain('1 of 1 row(s) selected.');

    sessionsState.sessions = [
      session('a', { displayName: 'A' }),
      session('b', { displayName: 'B' }),
    ];
    rerender();
    expect(container!.textContent).toContain('1 of 2 row(s) selected.');
    const a = rows().find((row) => row.textContent?.includes('A'))!;
    expect(rowCheckbox(a).getAttribute('data-state')).toBe('unchecked');
  });

  // 【補足】ライブ更新で状態が変わっても選択が保たれることを確認する。
  it('preserves selection across live status updates', () => {
    sessionsState.sessions = [
      session('a', { displayName: 'A' }),
      session('b', { displayName: 'B' }),
    ];
    render();
    act(() => click(rowCheckbox(rows()[0]!)));
    sessionsState.sessions = [
      session('a', { displayName: 'A', hasActivePrompt: true }),
      session('b', { displayName: 'B' }),
    ];
    rerender();
    expect(container!.textContent).toContain('1 of 2 row(s) selected.');
  });

  // 【補足】分割表示の上限（MAX_SPLIT_PANES = 6）を超えて選択すると、まとめて開く操作を無効にし、理由をツールチップで示す。
  it('disables split actions when more than 6 sessions are selected', () => {
    sessionsState.sessions = Array.from({ length: 8 }, (_, i) =>
      session(`s${i}`, { displayName: `S${i}` }),
    );
    const onOpenSplit = vi.fn();
    render({ onOpenSplit });
    act(() => click(selectAllCheckbox())); // all rows selected （全行を選択）
    const openInTab = footerButton('Open in new tab') as HTMLButtonElement;
    const splitButton = footerButton('Open in split') as HTMLButtonElement;
    expect(openInTab.disabled).toBe(true);
    expect(splitButton.disabled).toBe(true);
    expect(openInTab.title).toBe(
      'Select at most 6 sessions to open them together',
    );
    expect(openSpy).not.toHaveBeenCalled();
    expect(onOpenSplit).not.toHaveBeenCalled();
  });

  // 【補足】ちょうど 6 件なら、新しいタブ・分割表示のどちらでも全件を開けることを確認する。
  it('opens all 6 sessions at the split limit', () => {
    const expectedIds = Array.from({ length: 6 }, (_, i) => `s${i}`);
    sessionsState.sessions = expectedIds.map((id, i) =>
      session(id, { displayName: `S${i}` }),
    );
    const onOpenSplit = vi.fn();
    render({ onOpenSplit });
    act(() => click(selectAllCheckbox()));
    const openInTab = footerButton('Open in new tab') as HTMLButtonElement;
    const splitButton = footerButton('Open in split') as HTMLButtonElement;
    expect(openInTab.disabled).toBe(false);
    expect(splitButton.disabled).toBe(false);

    act(() => click(openInTab));
    const split = new URL(String(openSpy.mock.calls[0][0])).searchParams.get(
      'split',
    );
    expect(split?.split(',').sort()).toEqual(expectedIds);
    act(() => click(splitButton));
    expect([...onOpenSplit.mock.calls[0][0]].sort()).toEqual(expectedIds);
  });

  // 【補足】狭い画面向けに、検索欄とページ送りがレスポンシブなクラス（w-full / flex-wrap など）を持つことを確認する。
  it('keeps the toolbar and pagination responsive on narrow screens', () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();

    const search = container!.querySelector(
      'input[aria-label="Search title, branch, PR or ID…"]',
    ) as HTMLInputElement;
    expect(search.parentElement?.className).toContain('w-full');
    expect(search.parentElement?.className).toContain('max-w-[300px]');

    const rowsPerPage = Array.from(container!.querySelectorAll('span')).find(
      (element) => element.textContent === 'Rows per page',
    );
    expect(rowsPerPage?.parentElement?.className).toContain('flex-wrap');
    expect(rowsPerPage?.parentElement?.className).toContain('min-w-0');
  });

  // 【補足】ライブ更新でデータが変わっても、現在のページ（2 ページ目）を維持することを確認する。
  it('keeps the current page when live session data changes', async () => {
    window.localStorage.setItem(
      'qwen-web-shell-session-overview-page-size',
      '10',
    );
    sessionsState.sessions = Array.from({ length: 15 }, (_, i) =>
      session(`s${i}`, {
        displayName: `S${i}`,
        updatedAt: new Date(2026, 0, 15 - i).toISOString(),
      }),
    );
    render();
    act(() => click(footerButton('Next')!));
    expect(container!.textContent).toContain('Page 2 of 2');
    expect(rows()).toHaveLength(5);

    sessionsState.sessions = sessionsState.sessions.map((item) =>
      item.sessionId === 's0' ? { ...item, hasActivePrompt: true } : item,
    );
    rerender();
    await flushAsync();

    expect(container!.textContent).toContain('Page 2 of 2');
    expect(rows()).toHaveLength(5);
  });

  // 【補足】件数が減って現在のページが存在しなくなったら、最終ページへ丸めることを確認する。
  it('clamps the current page when the session list shrinks', async () => {
    window.localStorage.setItem(
      'qwen-web-shell-session-overview-page-size',
      '10',
    );
    sessionsState.sessions = Array.from({ length: 15 }, (_, i) =>
      session(`s${i}`, { displayName: `S${i}` }),
    );
    render();
    act(() => click(footerButton('Next')!));
    expect(container!.textContent).toContain('Page 2 of 2');

    sessionsState.sessions = sessionsState.sessions.slice(0, 10);
    rerender();
    await flushAsync();
    expect(container!.textContent).toContain('Page 1 of 1');
    expect(rows()).toHaveLength(10);
  });

  // 【補足】全選択チェックボックスは、表示中のページだけでなく全ページの行を選択する（旧一覧と同じ挙動）。
  // 60 件を描画するので、第 3 引数でタイムアウトを 15 秒に延ばしている。
  it('selects every session across pages like the old overview', () => {
    sessionsState.sessions = Array.from({ length: 60 }, (_, i) =>
      session(`s${i}`, { displayName: `S${i}` }),
    );
    render();
    expect(rows()).toHaveLength(50);
    act(() => click(selectAllCheckbox()));
    expect(container!.textContent).toContain('60 of 60 row(s) selected.');
  }, 15000);

  // 【補足】他ワークスペース（信頼済み）のセッションも行として表示され、ワークスペースの表示名が出ること、
  // ワークスペース絞り込みボタンが現れることを確認する。
  it('lists an other-workspace session as a row with its folder', async () => {
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/w',
    };
    workspaceCapabilities = {
      features: [],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        {
          id: 'w1',
          cwd: '/wsB',
          displayName: 'Payments API',
          primary: false,
          trusted: true,
        },
      ],
    };
    sessionsState.sessions = [session('s-run', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync(); // let the other-workspace fan-out resolve （他ワークスペースへの一斉取得を完了させる）
    // The non-primary session shows up as its own row…
    // 主ワークスペース以外のセッションが独立した行として表示され…
    expect(rowTitles()).toContain('Beta');
    // …with its workspace display name in the folder column.
    // …フォルダー欄にそのワークスペースの表示名が出る。
    expect(container!.textContent).toContain('Payments API');
    const primary = rows().find((row) => row.textContent?.includes('Alpha'))!;
    expect(
      primary.querySelector('[data-web-shell-session-workspace]')?.textContent,
    ).toBe('w');
    expect(
      container!.querySelector('button[aria-label^="Filter by workspace:"]'),
    ).not.toBeNull();
  });

  // 【補足】ワークスペースが 1 つだけのデーモンでは、他ワークスペースへ問い合わせない。
  it('does not query other workspaces on a single-workspace daemon', async () => {
    sessionsState.sessions = [session('s-run', { displayName: 'Alpha' })];
    render();
    await flushAsync();
    expect(workspaceClient.listWorkspaceSessionsPage).not.toHaveBeenCalled();
  });

  // 【補足】検索で行を絞り込み、一致なしなら「No data」の空状態を出すことを確認する。
  it('filters rows by search query and shows a no-match state', () => {
    sessionsState.sessions = [
      session('a', { displayName: 'Alpha' }),
      session('b', { displayName: 'Beta' }),
    ];
    render();
    const input = container!.querySelector(
      '[aria-label="Search title, branch, PR or ID…"]',
    ) as HTMLInputElement;
    act(() => {
      setInputValue(input, 'Alpha');
    });
    expect(rowTitles()).toEqual(['Alpha']);
    act(() => {
      setInputValue(input, 'zzz');
    });
    const empty = container!.querySelector('[data-slot="data-table-empty"]');
    expect(empty?.closest('tbody')).not.toBeNull();
    expect(empty?.textContent).toContain('No data');
  });

  // 【補足】ワークスペース絞り込みのポップオーバー（「すべて」+ 各ワークスペースのチェックボックス）で行を絞り込み、
  // ボタンの表示（1/2 workspaces など）と aria-label が連動することを確認する。
  it('filters rows by workspace via the multi-select panel', async () => {
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/w',
      workspaces: [
        {
          id: 'w0',
          cwd: '/w',
          displayName: 'Main',
          primary: true,
          trusted: true,
        },
        {
          id: 'w1',
          cwd: '/wsB',
          displayName: 'Payments',
          primary: false,
          trusted: true,
        },
      ],
    };
    sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync();
    expect(rowTitles()).toContain('Alpha');
    expect(rowTitles()).toContain('Beta');
    const trigger = container!.querySelector(
      'button[aria-label^="Filter by workspace:"]',
    ) as HTMLElement;
    expect(trigger.closest('th')).toBeNull();
    expect(trigger.textContent).toContain('All workspaces');
    expect(trigger.getAttribute('aria-label')).toContain(trigger.textContent);
    expect(trigger.querySelector('.lucide-funnel')).not.toBeNull();
    act(() => click(trigger));
    const filterPanel = document.querySelector(
      '[role="dialog"][aria-label="Filter by workspace"]',
    ) as HTMLElement;
    expect(filterPanel).not.toBeNull();
    expect(filterPanel.querySelectorAll('[role="checkbox"]')).toHaveLength(3);
    expect(filterPanel.textContent).toContain('All');
    expect(filterPanel.textContent).toContain('Main');
    expect(filterPanel.textContent).toContain('Payments');
    const main = filterPanel.querySelector(
      '#session-overview-workspace-0',
    ) as HTMLElement;
    act(() => click(main));
    expect(rowTitles()).toEqual(['Beta']);
    expect(trigger.textContent).toContain('1/2 workspaces');
    expect(trigger.getAttribute('aria-label')).toContain(trigger.textContent);

    const payments = document.querySelector(
      '#session-overview-workspace-1',
    ) as HTMLElement;
    act(() => click(payments));
    expect(
      container!.querySelector('[data-slot="data-table-empty"]')?.textContent,
    ).toContain('No data');
    expect(
      container!.querySelector('button[aria-label^="Filter by workspace:"]'),
    ).not.toBeNull();

    const all = document.querySelector(
      '#session-overview-workspace-all',
    ) as HTMLElement;
    act(() => click(all));
    expect(rowTitles()).toEqual(['Alpha', 'Beta']);
  });

  // 【補足】ホストが特定のワークスペースに固定した（workspaceCwd prop を渡した）場合は、ワークスペース絞り込みを隠す。
  it('hides the workspace filter when the panel is locked to a workspace', () => {
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
    render({ onOpenSplit: undefined });
    // Re-render locked to a single workspace — the filter disappears.
    // 単一のワークスペースに固定して再描画すると、絞り込みが消える。
    act(() =>
      root!.render(
        <I18nProvider language="en">
          <SessionOverviewPanel
            onOpenSession={onOpenSession}
            workspaceCwd="/w"
          />
        </I18nProvider>,
      ),
    );
    expect(
      container!.querySelector('button[aria-label^="Filter by workspace:"]'),
    ).toBeNull();
  });

  // 【補足】除外中のワークスペースにパネルが固定された場合、見えなくなった古い除外設定を破棄して行を表示することを確認する。
  it('drops stale workspace exclusions when the panel locks to the excluded workspace', async () => {
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync();
    // Exclude /wsB through the funnel filter.
    // 漏斗（funnel）アイコンの絞り込みで /wsB を除外する。
    const trigger = container!.querySelector(
      'button[aria-label^="Filter by workspace:"]',
    ) as HTMLElement;
    act(() => click(trigger));
    const payments = document.querySelector(
      '#session-overview-workspace-1',
    ) as HTMLElement;
    act(() => click(payments));
    expect(rowTitles()).toEqual(['Alpha']);

    // The host locks the shell to the excluded workspace while the panel
    // stays mounted: the filter UI disappears with the lock, so the stale
    // exclusion must be reconciled away instead of hiding every row.
    // パネルをマウントしたまま、ホストがシェルを除外中のワークスペースに固定する。固定に伴って絞り込み UI が消えるので、
    // 古い除外設定は整合させて捨てなければならない（さもないと全行が隠れてしまう）。
    sessionsState.sessions = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    act(() =>
      root!.render(
        <I18nProvider language="en">
          <SessionOverviewPanel
            onOpenSession={onOpenSession}
            workspaceCwd="/wsB"
          />
        </I18nProvider>,
      ),
    );
    await flushAsync();
    expect(
      container!.querySelector('button[aria-label^="Filter by workspace:"]'),
    ).toBeNull();
    expect(rowTitles()).toEqual(['Beta']);
  });

  // 【補足】ワークスペースの信頼が外れて選択肢が 1 つになり、絞り込み UI が消えた場合も除外設定を破棄することを確認する。
  it('drops exclusions when the option set shrinks below the funnel threshold', async () => {
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync();
    // Exclude the primary workspace through the funnel filter.
    // 漏斗の絞り込みで主ワークスペースを除外する。
    const trigger = container!.querySelector(
      'button[aria-label^="Filter by workspace:"]',
    ) as HTMLElement;
    act(() => click(trigger));
    const main = document.querySelector(
      '#session-overview-workspace-0',
    ) as HTMLElement;
    act(() => click(main));
    expect(rowTitles()).toEqual(['Beta']);

    // /wsB loses trust (capabilities hot-reload): the option set shrinks to
    // the lone primary, and the funnel — the only control that manages
    // exclusions — renders only for two or more options. The exclusion the
    // user can no longer see or change must drop, not hide every row.
    // /wsB が信頼を失う（capabilities のホットリロード）と、選択肢は主ワークスペースだけに縮む。除外を管理できる
    // 唯一のコントロールである漏斗は、選択肢が 2 つ以上のときにしか表示されない。利用者がもう見ることも変えることも
    // できない除外は、全行を隠すのではなく破棄しなければならない。
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: false },
      ],
    };
    rerender();
    await flushAsync();
    expect(
      container!.querySelector('button[aria-label^="Filter by workspace:"]'),
    ).toBeNull();
    expect(rowTitles()).toEqual(['Alpha']);
  });

  // 【補足】使える行操作（名前変更・エクスポート・アーカイブ・削除）をメニューに隠さずアイコンボタンで並べ、配色クラスも正しいことを確認する。
  it('shows all available row actions without a menu', () => {
    connectionState.capabilities = {
      features: ['workspace_session_metadata', 'session_export'],
      workspaceCwd: '/w',
    };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    const row = rows()[0]!;
    expect(rowActionButton(row, 'Rename')).not.toBeNull();
    expect(rowActionButton(row, 'Export conversation record')).not.toBeNull();
    expect(rowActionButton(row, 'Archive')).not.toBeNull();
    expect(rowActionButton(row, 'Delete')).not.toBeNull();
    expect(rowActionButton(row, 'Rename').textContent).toBe('');
    expect(rowActionButton(row, 'Rename').querySelector('svg')).not.toBeNull();
    expect(rowActionButton(row, 'Rename').className).toContain(
      'text-muted-foreground',
    );
    expect(rowActionButton(row, 'Rename').className).toContain(
      'hover:text-foreground',
    );
    expect(rowActionButton(row, 'Delete').className).toContain(
      'text-destructive',
    );
    expect(
      rowActionButton(row, 'Export conversation record').querySelector('svg'),
    ).not.toBeNull();
    expect(row.querySelector('[data-slot="dropdown-menu-trigger"]')).toBeNull();
  });

  // 【補足】実行中のセッションは、単体でも一括でもアーカイブ/削除を無効にする。
  it('disables archive and delete actions for a running session', () => {
    sessionsState.sessions = [
      session('s1', { displayName: 'Running', hasActivePrompt: true }),
    ];
    render();
    const row = rows()[0]!;
    expect(rowActionButton(row, 'Archive').disabled).toBe(true);
    expect(rowActionButton(row, 'Delete').disabled).toBe(true);

    act(() => click(rowCheckbox(row)));
    expect(footerButton('Archive')?.disabled).toBe(true);
    expect(footerButton('Delete')?.disabled).toBe(true);
  });

  // 【補足】表のレイアウトの検証: 横スクロール時の最小幅と固定レイアウト、列幅、左端（選択・タイトル）と右端（操作）の列を
  // sticky で固定して不透明な背景色を付けること、時間列の並べ替えで aria-sort が変わることなど。
  it('labels and pins opaque edge columns without borders', () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    const headers = Array.from(container!.querySelectorAll('thead th'));
    const cells = Array.from(rows()[0]!.querySelectorAll('td'));
    const renderedTable = container!.querySelector(
      '[data-slot="table"]',
    ) as HTMLTableElement;
    expect(renderedTable.dataset.layout).toBe('scroll');
    expect(renderedTable.style.minWidth).toBe('720px');
    expect(renderedTable.style.tableLayout).toBe('fixed');
    expect(renderedTable.querySelectorAll('col')).toHaveLength(headers.length);
    expect(
      (renderedTable.querySelectorAll('col')[1] as HTMLTableColElement).style
        .width,
    ).toBe('260px');
    expect(headers.at(-1)?.textContent).toContain('Actions');
    expect(headers.at(-1)?.className).toContain('text-center');
    expect((headers.at(-1) as HTMLElement).style.width).toBe('180px');
    expect((cells.at(-1) as HTMLElement).style.width).toBe('180px');
    expect(cells.at(-1)?.firstElementChild?.className).toContain(
      'justify-center',
    );
    const timeHeader = headers.find((header) =>
      header.textContent?.includes('Time'),
    );
    expect(headers.some((header) => header.textContent === 'Session ID')).toBe(
      false,
    );
    expect(headers.some((header) => header.textContent === 'Worktree')).toBe(
      false,
    );
    expect((headers[2] as HTMLElement).style.width).toBe('144px');
    expect(cells[2]?.firstElementChild?.className).toContain('truncate');
    expect((timeHeader as HTMLElement).style.width).toBe('96px');
    const timeSortButton = timeHeader?.querySelector('button');
    expect(timeSortButton?.className).toContain('px-0');
    expect(timeSortButton?.className).toContain('text-sm');
    expect(timeSortButton?.className).not.toContain('text-xs');
    expect(timeHeader?.getAttribute('aria-sort')).toBeNull();
    act(() => click(timeHeader!.querySelector('button')!));
    expect(timeHeader?.getAttribute('aria-sort')).toBe('ascending');
    expect(headers[0]?.className).toContain('sticky');
    expect((headers[0] as HTMLElement).style.left).toBe('0px');
    expect((headers[0] as HTMLElement).style.width).toBe('40px');
    expect(headers[1]?.className).toContain('sticky');
    expect((headers[1] as HTMLElement).style.left).toBe('40px');
    expect((headers[1] as HTMLElement).style.width).toBe('260px');
    expect(headers.at(-1)?.className).toContain('sticky');
    expect((headers.at(-1) as HTMLElement).style.right).toBe('0px');
    expect(cells[0]?.className).toContain('sticky');
    expect((cells[0] as HTMLElement).style.left).toBe('0px');
    expect((cells[0] as HTMLElement).style.width).toBe('40px');
    expect(cells[1]?.className).toContain('sticky');
    expect((cells[1] as HTMLElement).style.left).toBe('40px');
    expect((cells[1] as HTMLElement).style.width).toBe('260px');
    expect(titleTrigger(rows()[0]!).closest('.truncate')).not.toBeNull();
    expect(titleTrigger(rows()[0]!).className).toContain('text-sm');
    expect(cells[1]?.querySelector('.font-semibold')).not.toBeNull();
    expect(cells.at(-1)?.className).toContain('sticky');
    expect((cells.at(-1) as HTMLElement).style.right).toBe('0px');
    expect(headers.at(-1)?.className).not.toContain('border-l');
    expect(cells[0]?.className).toContain('bg-background');
    expect(cells[1]?.className).toContain('bg-background');
    expect(cells.at(-1)?.className).toContain('bg-background');
    expect(cells[0]?.className).toContain('transition-colors');
    expect(cells[1]?.className).toContain('transition-colors');
    expect(cells.at(-1)?.className).toContain('transition-colors');
    expect(cells[0]?.className).toContain(
      'group-hover:bg-[color-mix(in_srgb,var(--muted)_50%,var(--background))]',
    );
    const footer = container!.querySelector(
      '[data-web-shell-session-footer]',
    ) as HTMLElement;
    expect(footer.className).not.toContain('sticky bottom-0');
    expect(footer.className).not.toContain('border-t');
  });

  // 【補足】表が横スクロールなしで収まる幅（1200px）なら 'fluid' レイアウトに切り替え、可変列に余りの幅を配分すること
  // （列幅の合計が 1200 になる）を確認する。ResizeObserver を差し替えて、テスト側でコールバックを直接呼ぶ。
  it('distributes flexible columns only when the table fits without scrolling', () => {
    const resizeCallbacks = new Set<ResizeObserverCallback>();
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.add(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as typeof ResizeObserver;
    try {
      sessionsState.sessions = [session('s1', { displayName: 'One' })];
      render();
      const scroller = container!.querySelector(
        '[data-slot="table-container"]',
      ) as HTMLElement;
      Object.defineProperties(scroller, {
        clientWidth: { configurable: true, value: 1200 },
        scrollWidth: { configurable: true, value: 1200 },
      });
      act(() =>
        resizeCallbacks.forEach((callback) =>
          callback([], {} as ResizeObserver),
        ),
      );
      const table = container!.querySelector(
        '[data-slot="table"]',
      ) as HTMLTableElement;
      const headers = Array.from(container!.querySelectorAll('thead th'));
      expect(table.dataset.layout).toBe('fluid');
      expect(table.style.tableLayout).toBe('fixed');
      expect(
        parseFloat((headers[1] as HTMLElement).style.width),
      ).toBeGreaterThan(260);
      expect((headers[1] as HTMLElement).style.minWidth).toBe('260px');
      expect((headers.at(-1) as HTMLElement).style.width).toBe('180px');
      const columnWidth = Array.from(table.querySelectorAll('col')).reduce(
        (total, column) => total + parseFloat(column.style.width),
        0,
      );
      expect(columnWidth).toBeCloseTo(1200);
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  // 【補足】内容がビューポートより高いときフッターを画面下に sticky 固定し（縦スクロールを表の中に移さない）、
  // 内容が収まれば解除することを確認する。要素の寸法は Object.defineProperties で偽装する。
  it('sticks the footer without moving vertical scrolling into the table', () => {
    const resizeCallbacks = new Set<ResizeObserverCallback>();
    const observedTargets = new Set<Element>();
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.add(callback);
      }
      observe(target: Element) {
        observedTargets.add(target);
      }
      unobserve() {}
      disconnect() {}
    } as typeof ResizeObserver;
    try {
      sessionsState.sessions = [session('s1', { displayName: 'One' })];
      render();
      const panel = container!.querySelector(
        '[data-web-shell-session-panel]',
      ) as HTMLElement;
      const viewport = panel.parentElement!;
      const footer = container!.querySelector(
        '[data-web-shell-session-footer]',
      ) as HTMLElement;
      const tableViewport = container!.querySelector(
        '[data-web-shell-session-table-viewport]',
      ) as HTMLElement;
      const horizontalScroller = container!.querySelector(
        '[data-slot="table-container"]',
      ) as HTMLElement;
      expect(observedTargets.has(tableViewport)).toBe(true);
      Object.defineProperties(panel, {
        scrollHeight: { configurable: true, value: 380 },
      });
      Object.defineProperties(tableViewport, {
        clientHeight: { configurable: true, value: 200 },
        scrollHeight: { configurable: true, value: 200 },
      });
      Object.defineProperties(horizontalScroller, {
        scrollLeft: { configurable: true, writable: true, value: 0 },
        clientWidth: { configurable: true, value: 500 },
        scrollWidth: { configurable: true, value: 900 },
      });
      Object.defineProperties(viewport, {
        clientHeight: { configurable: true, value: 400 },
      });
      viewport.style.paddingTop = '16px';
      viewport.style.paddingBottom = '16px';
      act(() =>
        resizeCallbacks.forEach((callback) =>
          callback([], {} as ResizeObserver),
        ),
      );
      expect(footer.className).toContain('sticky bottom-0');
      expect(footer.className).toContain('shadow-[0_16px_0_var(--background)]');
      expect(footer.className).toContain('border-t');
      expect(footer.className).toContain('bg-background');
      expect(footer.className).not.toContain('-mb-4');
      expect(panel.className).not.toContain('panelOverflowing');
      expect(tableViewport.className).not.toContain('tableViewportOverflowing');
      const headers = Array.from(container!.querySelectorAll('thead th'));
      expect(headers[1]?.className).not.toContain('after:shadow-');
      expect(headers.at(-1)?.className).toContain(
        'after:shadow-[inset_-10px_0_8px_-8px_var(--border)]',
      );

      Object.defineProperties(panel, {
        scrollHeight: { configurable: true, value: 300 },
      });
      act(() =>
        resizeCallbacks.forEach((callback) =>
          callback([], {} as ResizeObserver),
        ),
      );
      expect(footer.className).not.toContain('sticky bottom-0');
      expect(footer.className).not.toContain('border-t');
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  // 【補足】sticky 化によって増える自身の装飾分の高さ（13px）でフッターの判定がばたつかない（ヒステリシスを持つ）ことを確認する。
  it('holds the sticky footer through its own mode-switch height delta', () => {
    const resizeCallbacks = new Set<ResizeObserverCallback>();
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.add(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as typeof ResizeObserver;
    try {
      sessionsState.sessions = [session('s1', { displayName: 'One' })];
      render();
      const panel = container!.querySelector(
        '[data-web-shell-session-panel]',
      ) as HTMLElement;
      const viewport = panel.parentElement!;
      const footer = container!.querySelector(
        '[data-web-shell-session-footer]',
      ) as HTMLElement;
      const tableViewport = container!.querySelector(
        '[data-web-shell-session-table-viewport]',
      ) as HTMLElement;
      Object.defineProperties(tableViewport, {
        clientHeight: { configurable: true, value: 200 },
        scrollHeight: { configurable: true, value: 200 },
      });
      Object.defineProperties(viewport, {
        clientHeight: { configurable: true, value: 400 },
      });
      // Content is viewport+2 tall in the non-sticky layout: engage.
      // sticky でない配置では内容の高さがビューポート +2px: sticky を有効にする。
      Object.defineProperties(panel, {
        scrollHeight: { configurable: true, value: 402 },
      });
      act(() =>
        resizeCallbacks.forEach((callback) =>
          callback([], {} as ResizeObserver),
        ),
      );
      expect(footer.className).toContain('sticky bottom-0');
      // Sticky mode's own decorations add 13px to the measured natural
      // height. The decision must hold through that self-inflicted delta.
      // sticky モード自身の装飾で、測定される本来の高さが 13px 増える。この自ら生じた差分を挟んでも判定は維持されなければならない。
      Object.defineProperties(panel, {
        scrollHeight: { configurable: true, value: 415 },
      });
      act(() =>
        resizeCallbacks.forEach((callback) =>
          callback([], {} as ResizeObserver),
        ),
      );
      expect(footer.className).toContain('sticky bottom-0');
      // Once the content genuinely fits again, release.
      // 内容が本当に再び収まったら、解除する。
      Object.defineProperties(panel, {
        scrollHeight: { configurable: true, value: 411 },
      });
      act(() =>
        resizeCallbacks.forEach((callback) =>
          callback([], {} as ResizeObserver),
        ),
      );
      expect(footer.className).not.toContain('sticky bottom-0');
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  // 【補足】横スクロール中は固定列（タイトル列の右側、操作列の左側）に内向きの影を付けることを確認する。
  it('adds inward shadows to fixed columns while horizontally scrolled', () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    const scrollContainer = container!.querySelector(
      '[data-slot="table-container"]',
    ) as HTMLElement;
    Object.defineProperties(scrollContainer, {
      scrollLeft: { configurable: true, value: 100 },
      clientWidth: { configurable: true, value: 500 },
      scrollWidth: { configurable: true, value: 900 },
    });
    act(() => scrollContainer.dispatchEvent(new Event('scroll')));
    const cells = Array.from(rows()[0]!.querySelectorAll('td'));
    expect(cells[0]?.className).not.toContain('after:shadow-');
    expect(cells[1]?.className).toContain(
      'after:shadow-[inset_10px_0_8px_-8px_var(--border)]',
    );
    expect(cells.at(-1)?.className).toContain(
      'after:shadow-[inset_-10px_0_8px_-8px_var(--border)]',
    );
  });

  // 【補足】主ワークスペースのセッションを行のアーカイブボタン → 確認ダイアログ経由でアーカイブし、
  // 共有カタログの更新（refreshWorkspace）も行うことを確認する。
  it('archives a primary-workspace session from its row action', async () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Archive')));
    expect(document.body.textContent).toContain('Archive session?');
    expect(workspaceActions.archiveSession).not.toHaveBeenCalled();
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(workspaceClient.archiveSessionsData).toHaveBeenCalledWith(['s1']);
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/w',
    );
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  // 【補足】現在開いているセッションもアーカイブでき、成功後に onCurrentSessionRemoved で親に通知する（親は別のセッションへ切り替える）。
  it('archives the current session and clears it after success', async () => {
    connectionState.sessionId = 's1';
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render({ onCurrentSessionRemoved });
    expect(rowActionButton(rows()[0]!, 'Archive').disabled).toBe(false);
    expect(rowActionButton(rows()[0]!, 'Delete').disabled).toBe(false);
    act(() => click(rowActionButton(rows()[0]!, 'Archive')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(workspaceClient.archiveSessionsData).toHaveBeenCalledWith(['s1']);
    expect(onCurrentSessionRemoved).toHaveBeenCalledOnce();
  });

  // 【補足】アーカイブ時に notFound（既に存在しない）と返された現在セッションも、アーカイブ済みとして通知し、エラーは表示しない。
  it('treats an already-missing current session as archived', async () => {
    connectionState.sessionId = 's1';
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    workspaceClient.archiveSessionsData.mockResolvedValueOnce({
      archived: [],
      alreadyArchived: [],
      notFound: ['s1'],
      errors: [],
    });
    render({ onCurrentSessionRemoved });
    act(() => click(rowActionButton(rows()[0]!, 'Archive')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();

    expect(onCurrentSessionRemoved).toHaveBeenCalledOnce();
    expect(container!.textContent).not.toContain('Failed to archive session');
  });

  // 【補足】現在のセッションを削除した場合も、成功後に通知し、カタログを更新する。
  it('deletes the current session and clears it after success', async () => {
    connectionState.sessionId = 's1';
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render({ onCurrentSessionRemoved });
    act(() => click(rowActionButton(rows()[0]!, 'Delete')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledWith(['s1']);
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/w',
    );
    expect(onCurrentSessionRemoved).toHaveBeenCalledOnce();
  });

  // 【補足】アーカイブ/削除の API が失敗したら現在セッションの通知はせず、エラーを表示する。失敗時もカタログは更新する。
  it.each([
    ['Archive', 'archiveSessionsData', 'Failed to archive session'],
    ['Delete', 'deleteSessionsData', 'Failed to delete session'],
  ] as const)(
    'does not clear the current session when %s fails',
    async (label, action, error) => {
      connectionState.sessionId = 's1';
      sessionsState.sessions = [session('s1', { displayName: 'One' })];
      workspaceClient[action].mockRejectedValueOnce(new Error('daemon busy'));
      render({ onCurrentSessionRemoved });

      act(() => click(rowActionButton(rows()[0]!, label)));
      const confirm = document.querySelector(
        '[data-slot="alert-dialog-action"]',
      ) as HTMLElement;
      act(() => click(confirm));
      await flushAsync();

      expect(onCurrentSessionRemoved).not.toHaveBeenCalled();
      expect(container!.textContent).toContain(`${error}: daemon busy`);
      // A rejected mutation still refreshes the owning catalog workspace so
      // the overview doesn't sit on stale rows.
      // 変更操作が拒否された（失敗した）後でも、一覧が古い行のまま放置されないよう、所属するカタログのワークスペースを更新する。
      expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
        '/w',
      );
    },
  );

  // 【補足】アーカイブ/削除の完了を待つ間に別のセッションへ切り替えた場合、完了時に新しい現在セッションを誤って
  // 「削除された」と通知しないことを確認する。
  it.each([
    [
      'Archive',
      'archiveSessionsData',
      { archived: ['s1'], alreadyArchived: [], notFound: [], errors: [] },
    ],
    [
      'Delete',
      'deleteSessionsData',
      { removed: ['s1'], notFound: [], errors: [] },
    ],
  ] as const)(
    'does not clear a newly selected session when %s finishes',
    async (label, action, result) => {
      connectionState.sessionId = 's1';
      sessionsState.sessions = [
        session('s1', { displayName: 'One' }),
        session('s2', { displayName: 'Two' }),
      ];
      let resolveMutation!: (value: typeof result) => void;
      workspaceClient[action].mockReturnValueOnce(
        new Promise<typeof result>((resolve) => {
          resolveMutation = resolve;
        }),
      );
      render({ onCurrentSessionRemoved });

      const one = rows().find((row) => row.textContent?.includes('One'))!;
      act(() => click(rowActionButton(one, label)));
      const confirm = document.querySelector(
        '[data-slot="alert-dialog-action"]',
      ) as HTMLElement;
      act(() => click(confirm));
      expect(workspaceClient[action]).toHaveBeenCalledWith(['s1']);

      connectionState.sessionId = 's2';
      rerender({ onCurrentSessionRemoved });
      await act(async () => resolveMutation(result));
      await flushAsync();

      expect(onCurrentSessionRemoved).not.toHaveBeenCalled();
    },
  );

  // 【補足】機能フラグに応じて操作を無効化する: session_archive が無ければアーカイブ不可、
  // workspace_qualified_rest_core が無ければ他ワークスペースの変更操作は不可。
  it('disables unsupported archive and qualified workspace mutations', async () => {
    connectionState.capabilities = {
      features: ['session_archive'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync();
    const alpha = rows().find((row) => row.textContent?.includes('Alpha'))!;
    const beta = rows().find((row) => row.textContent?.includes('Beta'))!;
    expect(rowActionButton(alpha, 'Archive').disabled).toBe(false);
    expect(rowActionButton(beta, 'Archive').disabled).toBe(true);
    expect(rowActionButton(beta, 'Delete').disabled).toBe(true);

    connectionState.capabilities = {
      ...connectionState.capabilities,
      features: ['workspace_qualified_rest_core'],
    };
    rerender();
    expect(rowActionButton(rows()[0]!, 'Archive').disabled).toBe(true);
  });

  // 【補足】未知のワークスペース（capabilities に無い）や未信頼のワークスペースのセッションには、すべての変更操作を無効にする（セキュリティ上の境界）。
  it('rejects mutations for unknown and untrusted workspace scopes', () => {
    connectionState.sessionId = 'untrusted';
    connectionState.capabilities = {
      features: [
        'session_archive',
        'workspace_qualified_rest_core',
        'workspace_session_metadata',
        'workspace_session_export',
      ],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/untrusted', primary: false, trusted: false },
      ],
    };
    sessionsState.sessions = [
      session('unknown', {
        workspaceCwd: '/unknown',
        displayName: 'Unknown',
      }),
      session('untrusted', {
        workspaceCwd: '/untrusted',
        displayName: 'Untrusted',
      }),
    ];
    render();

    for (const title of ['Unknown', 'Untrusted']) {
      const row = rows().find((item) => item.textContent?.includes(title))!;
      for (const action of [
        'Rename',
        'Export conversation record',
        'Archive',
        'Delete',
      ]) {
        expect(rowActionButton(row, action).disabled).toBe(true);
      }
    }
  });

  // 【補足】他ワークスペースのアーカイブは workspaceByCwd('/wsB') の限定クライアント経由で行い、そのワークスペースのカタログを更新することを確認する。
  it('routes archive for an other-workspace session through the qualified client', async () => {
    connectionState.capabilities = {
      features: ['session_archive', 'workspace_qualified_rest_core'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync();
    const beta = rows().find((tr) => tr.textContent?.includes('Beta'))!;
    act(() => click(rowActionButton(beta, 'Archive')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(workspaceClient.workspaceByCwd).toHaveBeenCalledWith('/wsB');
    // The mutation used the client returned by workspaceByCwd; grab that same
    // instance from the mock results (each call builds a fresh object).
    // 変更操作は workspaceByCwd が返したクライアントで行われた。モックの呼び出し結果から同じインスタンスを取り出す
    // （呼び出しのたびに新しいオブジェクトが作られるため）。
    const qualified = workspaceClient.workspaceByCwd.mock.results.at(-1)!.value;
    expect(qualified.archiveSessionsData).toHaveBeenCalledWith(['b1']);
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/wsB',
    );
  });

  // 【補足】削除は確認ダイアログを経由して実行されることを確認する。
  it('deletes a session through the confirm dialog', async () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Delete')));
    // The destructive confirm dialog is shown with the session name.
    // セッション名を含む、破壊的操作の確認ダイアログが表示される。
    expect(document.body.textContent).toContain('Delete session?');
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledWith(['s1']);
  });

  // 【補足】MCP App 生成 UI の後片付け: 削除リクエストの「前」に所有者（captureSessionDeletion）を捕捉し、
  // 削除完了（removed / notFound）後にその捕捉済みの無効化関数を呼ぶこと。途中で所有者が置き換わっても、
  // 新しい所有者は使わないことを確認する。
  it.each(['removed', 'notFound'] as const)(
    'cleans up a %s background session using the owner captured before deletion',
    async (outcome) => {
      sessionsState.sessions = [session('background', { displayName: 'Old' })];
      const deleted = vi.fn();
      const capture = vi.fn(() => deleted);
      generatedUiOwner = deletionOwner(capture);
      const result = {
        removed: outcome === 'removed' ? ['background'] : [],
        notFound: outcome === 'notFound' ? ['background'] : [],
        errors: [],
      };
      let resolveDeletion!: (value: typeof result) => void;
      workspaceClient.deleteSessionsData.mockImplementationOnce(
        () =>
          new Promise<typeof result>((resolve) => {
            resolveDeletion = resolve;
          }),
      );
      render();
      act(() => click(rowActionButton(rows()[0]!, 'Delete')));
      expect(capture).not.toHaveBeenCalled();
      act(() =>
        click(
          document.querySelector<HTMLElement>(
            '[data-slot="alert-dialog-action"]',
          )!,
        ),
      );
      expect(workspaceClient.deleteSessionsData).toHaveBeenCalledWith([
        'background',
      ]);
      expect(capture).toHaveBeenCalledExactlyOnceWith('/w');
      expect(capture.mock.invocationCallOrder[0]).toBeLessThan(
        workspaceClient.deleteSessionsData.mock.invocationCallOrder[0]!,
      );
      expect(deleted).not.toHaveBeenCalled();

      const nextDeleted = vi.fn();
      const nextCapture = vi.fn(() => nextDeleted);
      generatedUiOwner = {
        ...deletionOwner(nextCapture),
        scopeId: 'replacement-owner',
        workspaceCwd: '/replacement',
      };
      rerender();
      await act(async () => resolveDeletion(result));
      await flushAsync();

      expect(deleted).toHaveBeenCalledExactlyOnceWith(['background']);
      expect(nextCapture).not.toHaveBeenCalled();
      expect(nextDeleted).not.toHaveBeenCalled();
    },
  );

  // 【補足】一括削除で、ワークスペースごとに削除が確定した（removed / notFound の）セッションだけを後片付けし、
  // 失敗分（errors）は除外し、エラーを表示することを確認する。
  it('cleans up only confirmed batch deletions in each owning workspace', async () => {
    connectionState.capabilities = {
      features: ['session_archive', 'workspace_qualified_rest_core'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [
      session('same', { displayName: 'Primary same' }),
      session('missing', { displayName: 'Primary missing' }),
      session('failed', { displayName: 'Primary failed' }),
    ];
    otherWorkspaceSessions['/wsB'] = [
      session('same', { workspaceCwd: '/wsB', displayName: 'Secondary same' }),
      session('other', {
        workspaceCwd: '/wsB',
        displayName: 'Secondary other',
      }),
    ];
    const primaryDeleted = vi.fn();
    const secondaryDeleted = vi.fn();
    const capture = vi.fn((cwd: string | undefined) =>
      cwd === '/w' ? primaryDeleted : secondaryDeleted,
    );
    generatedUiOwner = deletionOwner(capture);
    workspaceClient.deleteSessionsData.mockResolvedValueOnce({
      removed: ['same'],
      notFound: ['missing'],
      errors: [{ sessionId: 'failed', error: 'primary locked' }],
    });
    const qualified = workspaceClient.workspaceByCwd('/wsB');
    qualified.deleteSessionsData.mockResolvedValueOnce({
      removed: ['other'],
      notFound: [],
      errors: [{ sessionId: 'same', error: 'secondary locked' }],
    });
    workspaceClient.workspaceByCwd.mockReturnValue(qualified);

    render();
    await flushAsync();
    expect(rows()).toHaveLength(5);
    act(() => click(selectAllCheckbox()));
    act(() => click(footerButton('Delete')!));
    act(() =>
      click(
        document.querySelector<HTMLElement>(
          '[data-slot="alert-dialog-action"]',
        )!,
      ),
    );
    await flushAsync();

    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledWith([
      'same',
      'missing',
      'failed',
    ]);
    expect(qualified.deleteSessionsData).toHaveBeenCalledWith([
      'same',
      'other',
    ]);
    expect(capture.mock.calls).toEqual([['/w'], ['/wsB']]);
    expect(primaryDeleted).toHaveBeenCalledExactlyOnceWith(['same', 'missing']);
    expect(secondaryDeleted).toHaveBeenCalledExactlyOnceWith(['other']);
    expect(container!.textContent).toContain(
      'Failed to delete session: primary locked',
    );
  });

  // 【補足】削除リクエスト自体が失敗したら、後片付けを呼ばずにセッションを残し、エラーを表示する。
  it('keeps retained sessions when the overview delete request rejects', async () => {
    sessionsState.sessions = [session('background', { displayName: 'Old' })];
    const deleted = vi.fn();
    const capture = vi.fn(() => deleted);
    generatedUiOwner = deletionOwner(capture);
    workspaceClient.deleteSessionsData.mockRejectedValueOnce(
      new Error('daemon unavailable'),
    );
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Delete')));
    act(() =>
      click(
        document.querySelector<HTMLElement>(
          '[data-slot="alert-dialog-action"]',
        )!,
      ),
    );
    await flushAsync();

    expect(capture).toHaveBeenCalledExactlyOnceWith('/w');
    expect(deleted).not.toHaveBeenCalled();
    expect(container!.textContent).toContain(
      'Failed to delete session: daemon unavailable',
    );
  });

  // 【補足】一括アーカイブが選択した全 ID を 1 回のリクエストで送り、notFound はエラーとしないことを確認する。
  it('batch-archives the selected sessions', async () => {
    workspaceClient.archiveSessionsData.mockResolvedValueOnce({
      archived: ['a'],
      alreadyArchived: [],
      notFound: ['b'],
      errors: [],
    });
    sessionsState.sessions = [
      session('a', { displayName: 'A' }),
      session('b', { displayName: 'B' }),
    ];
    render();
    act(() => click(selectAllCheckbox()));
    act(() => click(footerButton('Archive')!));
    expect(document.body.textContent).toContain('Archive 2 sessions?');
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(workspaceClient.archiveSessionsData).toHaveBeenCalledOnce();
    expect(workspaceClient.archiveSessionsData).toHaveBeenCalledWith([
      'a',
      'b',
    ]);
    expect(container!.textContent).not.toContain('Failed to archive session');
  });

  // 【補足】ルートの上限（1 リクエスト 100 件: SESSION_ARCHIVE_BATCH_SIZE）を超える選択は、100 件ずつ分割して送ることを確認する。
  it('splits archive batches at the route limit when more than 100 sessions are selected', async () => {
    const many = Array.from({ length: 101 }, (_, index) =>
      session(`bulk-${index}`, { displayName: `Bulk ${index}` }),
    );
    sessionsState.sessions = many;
    render();
    await flushAsync();

    act(() => click(selectAllCheckbox()));
    act(() => click(footerButton('Archive')!));
    expect(document.body.textContent).toContain('Archive 101 sessions?');
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();

    expect(workspaceClient.archiveSessionsData).toHaveBeenCalledTimes(2);
    expect(workspaceClient.archiveSessionsData).toHaveBeenNthCalledWith(
      1,
      many.slice(0, 100).map((item) => item.sessionId),
    );
    expect(workspaceClient.archiveSessionsData).toHaveBeenNthCalledWith(
      2,
      many.slice(100).map((item) => item.sessionId),
    );
  });

  // 【補足】一括操作の実行中から、その後の一覧の再読み込みが終わるまで、行の操作（名前変更・エクスポート）を無効にすることを確認する。
  it('disables row actions while a batch mutation is running', async () => {
    connectionState.sessionId = 's1';
    connectionState.capabilities = {
      features: ['session_archive', 'session_export'],
      workspaceCwd: '/w',
    };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    let resolveArchive!: (value: {
      archived: string[];
      alreadyArchived: string[];
      notFound: string[];
      errors: [];
    }) => void;
    workspaceClient.archiveSessionsData.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveArchive = resolve;
      }),
    );
    let resolveReload!: (value: DaemonSessionSummary[]) => void;
    sessionsReload.mockReturnValueOnce(
      new Promise<DaemonSessionSummary[]>((resolve) => {
        resolveReload = resolve;
      }),
    );
    render();
    act(() => click(rowCheckbox(rows()[0]!)));
    act(() => click(footerButton('Archive')!));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));

    expect(rowActionButton(rows()[0]!, 'Rename').disabled).toBe(true);
    expect(
      rowActionButton(rows()[0]!, 'Export conversation record').disabled,
    ).toBe(true);

    await act(async () =>
      resolveArchive({
        archived: ['s1'],
        alreadyArchived: [],
        notFound: [],
        errors: [],
      }),
    );
    await flushAsync();
    expect(rowActionButton(rows()[0]!, 'Rename').disabled).toBe(true);
    await act(async () => resolveReload(sessionsState.sessions));
    await flushAsync();
    expect(rowActionButton(rows()[0]!, 'Rename').disabled).toBe(false);
    expect(
      rowActionButton(rows()[0]!, 'Export conversation record').disabled,
    ).toBe(false);
  });

  // 【補足】一括削除が（件数を示す）確認ダイアログを経て、選択した全 ID を送ることを確認する。
  it('batch-deletes the selected sessions after confirmation', async () => {
    workspaceClient.deleteSessionsData.mockResolvedValueOnce({
      removed: ['a'],
      notFound: ['b'],
      errors: [],
    });
    sessionsState.sessions = [
      session('a', { displayName: 'A' }),
      session('b', { displayName: 'B' }),
    ];
    render();
    act(() => click(selectAllCheckbox()));
    act(() => click(footerButton('Delete')!));
    // The bulk confirm dialog names the count.
    // 一括の確認ダイアログには件数が表示される。
    expect(document.body.textContent).toContain('Delete 2 sessions?');
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledOnce();
    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledWith(['a', 'b']);
    expect(container!.textContent).not.toContain('Failed to delete session');
  });

  // 【補足】削除も 100 件ごとに分割し（100 / 101 / 201 件で検証）、前のバッチの完了後に次のバッチを送ること、
  // 各バッチの前に所有者を捕捉し、完了後にそのバッチの ID で後片付けすること、カタログ更新は最後に 1 回だけであることを確認する。
  it.each([
    { count: 100, batchSizes: [100] },
    { count: 101, batchSizes: [100, 1] },
    { count: 201, batchSizes: [100, 100, 1] },
  ])(
    'keeps delete requests within the route limit for $count selected sessions',
    async ({ count, batchSizes }) => {
      const many = Array.from({ length: count }, (_, index) =>
        session(`bulk-${index}`, { displayName: `Bulk ${index}` }),
      );
      sessionsState.sessions = many;
      const invalidators = batchSizes.map(() => vi.fn());
      const capture = vi.fn();
      for (const invalidate of invalidators) {
        capture.mockReturnValueOnce(invalidate);
      }
      generatedUiOwner = deletionOwner(capture);
      const completeBatches: Array<() => void> = [];
      workspaceClient.deleteSessionsData.mockImplementation(
        async (ids: string[]) => {
          if (ids.length > 100) throw new Error('max 100 session IDs');
          await new Promise<void>((resolve) => completeBatches.push(resolve));
          return { removed: ids, notFound: [], errors: [] };
        },
      );
      render();
      act(() => click(selectAllCheckbox()));
      act(() => click(footerButton('Delete')!));
      expect(document.body.textContent).toContain(`Delete ${count} sessions?`);
      const confirm = document.querySelector(
        '[data-slot="alert-dialog-action"]',
      ) as HTMLElement;
      act(() => click(confirm));
      await flushAsync();

      for (let index = 0; index < batchSizes.length; index += 1) {
        expect(workspaceClient.deleteSessionsData).toHaveBeenCalledTimes(
          index + 1,
        );
        expect(completeBatches).toHaveLength(index + 1);
        expect(capture).toHaveBeenCalledTimes(index + 1);
        expect(capture).toHaveBeenNthCalledWith(index + 1, '/w');
        expect(capture.mock.invocationCallOrder[index]).toBeLessThan(
          workspaceClient.deleteSessionsData.mock.invocationCallOrder[index]!,
        );
        expect(invalidators[index]).not.toHaveBeenCalled();
        await act(async () => completeBatches[index]!());
        await flushAsync();
        expect(invalidators[index]).toHaveBeenCalledExactlyOnceWith(
          many
            .slice(index * 100, (index + 1) * 100)
            .map((item) => item.sessionId),
        );
      }
      for (const invalidate of invalidators) {
        expect(invalidate).toHaveBeenCalledOnce();
      }

      const batches = workspaceClient.deleteSessionsData.mock.calls.map(
        ([ids]) => ids as string[],
      );
      expect(batches.map((ids) => ids.length)).toEqual(batchSizes);
      expect(batches.flat()).toEqual(many.map((item) => item.sessionId));
      expect(container!.textContent).not.toContain('Failed to delete session');
      expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledOnce();
      expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
        '/w',
      );
    },
  );

  // 【補足】分割は各ワークスペースの中で行い、主と副のセッション ID を同じリクエストに混ぜないことを確認する。
  it('splits qualified delete batches without mixing workspace scopes', async () => {
    connectionState.capabilities = {
      features: ['workspace_qualified_rest_core'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('primary')];
    const many = Array.from({ length: 101 }, (_, index) =>
      session(`secondary-${index}`, { workspaceCwd: '/wsB' }),
    );
    otherWorkspaceSessions['/wsB'] = many;
    const qualified = workspaceClient.workspaceByCwd('/wsB');
    workspaceClient.workspaceByCwd.mockReturnValue(qualified);
    render();
    await flushAsync();
    act(() => click(selectAllCheckbox()));
    act(() => click(footerButton('Delete')!));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();

    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledOnce();
    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledWith([
      'primary',
    ]);
    expect(qualified.deleteSessionsData).toHaveBeenCalledTimes(2);
    expect(qualified.deleteSessionsData).toHaveBeenNthCalledWith(
      1,
      many.slice(0, 100).map((item) => item.sessionId),
    );
    expect(qualified.deleteSessionsData).toHaveBeenNthCalledWith(2, [
      many[100]!.sessionId,
    ]);
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledTimes(2);
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/w',
    );
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/wsB',
    );
  });

  // 【補足】ワークスペースをまたぐ一括削除で、先のワークスペースが失敗（リクエスト全体の失敗 / セッション単位の失敗）しても
  // 次のワークスペースの削除を続け、両方の失敗を表示することを確認する。
  it.each(['request', 'per-session'])(
    'retains cross-workspace delete failures when the first is %s',
    async (firstFailure) => {
      connectionState.capabilities = {
        features: ['workspace_qualified_rest_core'],
        workspaceCwd: '/w',
        workspaces: [
          { id: 'w0', cwd: '/w', primary: true, trusted: true },
          { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
        ],
      };
      sessionsState.sessions = [
        session('primary', { updatedAt: '2026-01-02T00:00:00.000Z' }),
      ];
      otherWorkspaceSessions['/wsB'] = [
        session('secondary', {
          workspaceCwd: '/wsB',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }),
      ];
      const qualified = workspaceClient.workspaceByCwd('/wsB');
      workspaceClient.workspaceByCwd.mockReturnValue(qualified);
      let completePrimary!: () => void;
      workspaceClient.deleteSessionsData.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            completePrimary = () => {
              if (firstFailure === 'request') {
                reject(new Error('request failed'));
              } else {
                resolve({
                  removed: [],
                  notFound: [],
                  errors: [{ sessionId: 'primary', error: 'locked' }],
                });
              }
            };
          }),
      );
      if (firstFailure === 'request') {
        qualified.deleteSessionsData.mockResolvedValueOnce({
          removed: [],
          notFound: [],
          errors: [{ sessionId: 'secondary', error: 'locked' }],
        });
      } else {
        qualified.deleteSessionsData.mockRejectedValueOnce(
          new Error('request failed'),
        );
      }
      render();
      await flushAsync();
      act(() => click(selectAllCheckbox()));
      act(() => click(footerButton('Delete')!));
      act(() =>
        click(
          document.querySelector(
            '[data-slot="alert-dialog-action"]',
          ) as HTMLElement,
        ),
      );
      await flushAsync();
      expect(workspaceClient.deleteSessionsData).toHaveBeenCalledOnce();
      expect(workspaceClient.deleteSessionsData).toHaveBeenCalledWith([
        'primary',
      ]);
      expect(qualified.deleteSessionsData).not.toHaveBeenCalled();
      await act(async () => completePrimary());
      await flushAsync();
      expect(qualified.deleteSessionsData).toHaveBeenCalledOnce();
      expect(qualified.deleteSessionsData).toHaveBeenCalledWith(['secondary']);
      expect(container!.textContent).toContain('locked');
      expect(container!.textContent).toContain('request failed');
      expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledTimes(
        2,
      );
      expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
        '/w',
      );
      expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
        '/wsB',
      );
    },
  );

  // 【補足】連続するバッチで起きたセッション単位の失敗メッセージを「;」区切りですべて表示し、削除に成功した現在セッションは通知することを確認する。
  it('reports distinct per-session failures from consecutive delete batches', async () => {
    const many = Array.from({ length: 101 }, (_, index) =>
      session(`review-${index}`),
    );
    sessionsState.sessions = many;
    connectionState.sessionId = many[0]!.sessionId;
    workspaceClient.deleteSessionsData
      .mockResolvedValueOnce({
        removed: many.slice(0, 98).map((item) => item.sessionId),
        notFound: [],
        errors: [
          { sessionId: many[98]!.sessionId, error: 'locked' },
          { sessionId: many[99]!.sessionId, error: 'permission denied' },
        ],
      })
      .mockResolvedValueOnce({
        removed: [],
        notFound: [],
        errors: [{ sessionId: many[100]!.sessionId, error: 'busy' }],
      });
    render({ onCurrentSessionRemoved });
    act(() => click(selectAllCheckbox()));
    act(() => click(footerButton('Delete')!));
    act(() =>
      click(
        document.querySelector(
          '[data-slot="alert-dialog-action"]',
        ) as HTMLElement,
      ),
    );
    await flushAsync();
    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledTimes(2);
    expect(workspaceClient.deleteSessionsData).toHaveBeenNthCalledWith(
      1,
      many.slice(0, 100).map((item) => item.sessionId),
    );
    expect(workspaceClient.deleteSessionsData).toHaveBeenNthCalledWith(2, [
      many[100]!.sessionId,
    ]);
    expect(container!.textContent).toContain(
      'Failed to delete session: locked; permission denied; busy',
    );
    expect(onCurrentSessionRemoved).toHaveBeenCalledOnce();
    expect(onCurrentSessionRemoved).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: many[0]!.sessionId }),
    );
  });

  // 【補足】途中のバッチに失敗があっても残りのバッチを続け、後のバッチで削除された現在セッションを通知することを確認する。
  it('keeps partial delete results and clears a current session removed in a later batch', async () => {
    const many = Array.from({ length: 201 }, (_, index) =>
      session(`bulk-${index}`, { displayName: `Bulk ${index}` }),
    );
    sessionsState.sessions = many;
    connectionState.sessionId = many[200]!.sessionId;
    workspaceClient.deleteSessionsData.mockResolvedValueOnce({
      removed: many.slice(0, 98).map((item) => item.sessionId),
      notFound: [many[98]!.sessionId],
      errors: [{ sessionId: many[99]!.sessionId, error: 'locked' }],
    });
    render({ onCurrentSessionRemoved });
    act(() => click(selectAllCheckbox()));
    act(() => click(footerButton('Delete')!));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();

    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledTimes(3);
    expect(onCurrentSessionRemoved).toHaveBeenCalledOnce();
    expect(onCurrentSessionRemoved).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: many[200]!.sessionId }),
    );
    expect(container!.textContent).toContain(
      'Failed to delete session: locked',
    );
    expect(sessionsReload).toHaveBeenCalled();
  });

  // 【補足】後のバッチのリクエストが失敗しても、先に成功した削除（現在セッションを含む）の結果は保つことを確認する。
  it('keeps a successful deletion when a later batch request fails', async () => {
    const many = Array.from({ length: 101 }, (_, index) =>
      session(`bulk-${index}`, { displayName: `Bulk ${index}` }),
    );
    sessionsState.sessions = many;
    connectionState.sessionId = many[0]!.sessionId;
    workspaceClient.deleteSessionsData
      .mockResolvedValueOnce({
        removed: many.slice(0, 100).map((item) => item.sessionId),
        notFound: [],
        errors: [],
      })
      .mockRejectedValueOnce(new Error('request failed'));
    render({ onCurrentSessionRemoved });
    act(() => click(selectAllCheckbox()));
    act(() => click(footerButton('Delete')!));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();

    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledTimes(2);
    expect(onCurrentSessionRemoved).toHaveBeenCalledOnce();
    expect(container!.textContent).toContain(
      'Failed to delete session: request failed',
    );
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/w',
    );
    expect(sessionsReload).toHaveBeenCalled();
  });

  // 【補足】セッション単位の失敗の後にリクエスト全体の失敗が起きると、それ以降のバッチは送らず（呼び出しは 2 回）、両方のエラーを表示することを確認する。
  it('reports a later delete request failure after a per-session error', async () => {
    const many = Array.from({ length: 201 }, (_, index) =>
      session(`bulk-${index}`, { displayName: `Bulk ${index}` }),
    );
    sessionsState.sessions = many;
    connectionState.sessionId = many[0]!.sessionId;
    workspaceClient.deleteSessionsData
      .mockResolvedValueOnce({
        removed: many.slice(0, 99).map((item) => item.sessionId),
        notFound: [],
        errors: [{ sessionId: many[99]!.sessionId, error: 'locked' }],
      })
      .mockRejectedValueOnce(new Error('live_session_active'));
    render({ onCurrentSessionRemoved });
    act(() => click(selectAllCheckbox()));
    act(() => click(footerButton('Delete')!));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();

    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledTimes(2);
    expect(workspaceClient.deleteSessionsData).toHaveBeenNthCalledWith(
      2,
      many.slice(100, 200).map((item) => item.sessionId),
    );
    expect(onCurrentSessionRemoved).toHaveBeenCalledOnce();
    expect(onCurrentSessionRemoved).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: many[0]!.sessionId }),
    );
    expect(container!.textContent).toContain(
      'Failed to delete session: locked',
    );
    expect(container!.textContent).toContain('live_session_active');
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/w',
    );
  });

  // 【補足】一部のワークスペースで失敗しても、削除された現在セッションは通知し、一覧を再読み込みすることを確認する。
  it('clears a deleted current session after a partial batch failure', async () => {
    connectionState.sessionId = 'current';
    connectionState.capabilities = {
      features: ['session_archive', 'workspace_qualified_rest_core'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [
      session('current', {
        displayName: 'Current',
        updatedAt: '2026-01-02T00:00:00.000Z',
      }),
    ];
    otherWorkspaceSessions['/wsB'] = [
      session('secondary', {
        workspaceCwd: '/wsB',
        displayName: 'Secondary',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
    ];
    const qualified = workspaceClient.workspaceByCwd('/wsB');
    qualified.deleteSessionsData.mockResolvedValue({
      removed: [],
      notFound: [],
      errors: [{ sessionId: 'secondary', error: 'locked' }],
    });
    workspaceClient.workspaceByCwd.mockReturnValue(qualified);

    render({ onCurrentSessionRemoved });
    await flushAsync();
    act(() => click(selectAllCheckbox()));
    act(() => click(footerButton('Delete')!));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    sessionsReload.mockClear();
    act(() => click(confirm));
    await flushAsync();

    expect(workspaceClient.deleteSessionsData).toHaveBeenCalledWith([
      'current',
    ]);
    expect(onCurrentSessionRemoved).toHaveBeenCalledOnce();
    expect(sessionsReload).toHaveBeenCalled();
    expect(container!.textContent).toContain(
      'Failed to delete session: locked',
    );
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledTimes(2);
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/w',
    );
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/wsB',
    );
  });

  // 【補足】削除後の現在セッションの切り替え（onCurrentSessionRemoved）が false を返したら「新しいセッションの作成に失敗」と表示し、
  // 削除の失敗とは表示しないことを確認する。
  it('surfaces a failure to clear the deleted current session', async () => {
    connectionState.sessionId = 's1';
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    onCurrentSessionRemoved.mockResolvedValue(false);
    render({ onCurrentSessionRemoved });
    act(() => click(rowActionButton(rows()[0]!, 'Delete')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(container!.textContent).toContain('Failed to create a new session');
    expect(container!.textContent).not.toContain('Failed to delete session');
  });

  // 【補足】アーカイブの場合も同様であることを確認する。
  it('surfaces a failure to clear the archived current session', async () => {
    connectionState.sessionId = 's1';
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    onCurrentSessionRemoved.mockResolvedValue(false);
    render({ onCurrentSessionRemoved });
    act(() => click(rowActionButton(rows()[0]!, 'Archive')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(container!.textContent).toContain('Failed to create a new session');
    expect(container!.textContent).not.toContain('Failed to archive session');
  });

  // 【補足】現在のセッションの名前変更はインライン入力欄から行い、自身のセッション操作（renameSession）経由で送ること、
  // カタログにも反映すること、再読み込みが終わるまで名前変更ボタンを無効にすることを確認する。
  it('renames the current session inline from its row action', async () => {
    connectionState.sessionId = 's1';
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/w',
    };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    let resolveReload!: (value: DaemonSessionSummary[]) => void;
    sessionsReload.mockReturnValueOnce(
      new Promise<DaemonSessionSummary[]>((resolve) => {
        resolveReload = resolve;
      }),
    );
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Rename')));
    const input = container!.querySelector(
      'input[aria-label="Rename: One"]',
    ) as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.closest('.truncate')).toBeNull();
    act(() => setInputValue(input, 'Renamed'));
    const form = input.closest('form')!;
    act(() =>
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      ),
    );
    await flushAsync();
    // The current session renames through its own session actions.
    // 現在のセッションは、自身のセッション操作経由で名前を変更する。
    expect(workspaceActions.renameSession).toHaveBeenCalledWith('Renamed');
    expect(sessionCatalogController.renamed).toHaveBeenCalledWith(
      '/w',
      's1',
      'Renamed',
    );
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/w',
    );
    expect(rowActionButton(rows()[0]!, 'Rename').disabled).toBe(true);
    await act(async () => resolveReload(sessionsState.sessions));
    await flushAsync();
    expect(rowActionButton(rows()[0]!, 'Rename').disabled).toBe(false);
  });

  // 【補足】名前変更の応答にメタデータが無ければ、入力した名前でカタログを更新することを確認する。
  it('falls back to the typed name when a rename resolves no metadata', async () => {
    connectionState.sessionId = 's1';
    connectionState.capabilities = {
      features: ['workspace_session_metadata'],
      workspaceCwd: '/w',
    };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    workspaceActions.renameSession.mockResolvedValueOnce(undefined);
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Rename')));
    const input = container!.querySelector(
      'input[aria-label="Rename: One"]',
    ) as HTMLInputElement;
    act(() => setInputValue(input, 'Void Name'));
    const form = input.closest('form')!;
    act(() =>
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      ),
    );
    await flushAsync();
    expect(sessionCatalogController.renamed).toHaveBeenCalledWith(
      '/w',
      's1',
      'Void Name',
    );
  });

  // 【補足】全体一覧から、信頼済みの副ワークスペースにある現在セッションの名前を変更できる（現在セッションなので自身の操作経由）。
  it('renames the current trusted secondary session from the global overview', async () => {
    connectionState.sessionId = 'b1';
    connectionState.workspaceCwd = '/wsB';
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync();

    const beta = rows().find((row) => row.textContent?.includes('Beta'))!;
    const rename = rowActionButton(beta, 'Rename');
    expect(rename.disabled).toBe(false);
    act(() => click(rename));
    const input = container!.querySelector(
      'input[aria-label="Rename: Beta"]',
    ) as HTMLInputElement;
    act(() => setInputValue(input, 'Renamed Beta'));
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();

    expect(workspaceActions.renameSession).toHaveBeenCalledWith('Renamed Beta');
  });

  // 【補足】旧来の（接続に cwd を持たない）副ワークスペースに固定された表示でも、現在セッションの名前を変更できる。
  it('renames the current session in a locked legacy secondary workspace', async () => {
    connectionState.sessionId = 'b1';
    connectionState.workspaceCwd = '';
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render({ workspaceCwd: '/wsB' });

    const rename = rowActionButton(rows()[0]!, 'Rename');
    expect(rename.disabled).toBe(false);
    act(() => click(rename));
    const input = container!.querySelector(
      'input[aria-label="Rename: Beta"]',
    ) as HTMLInputElement;
    act(() => setInputValue(input, 'Renamed Beta'));
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();

    expect(workspaceActions.renameSession).toHaveBeenCalledWith('Renamed Beta');
  });

  // 【補足】編集中に現在セッションが別のものへ切り替わったら、古い編集欄からの確定で新しい現在セッションの名前を変えない。
  it('does not rename a new current session from a stale editor', async () => {
    connectionState.sessionId = 's1';
    connectionState.capabilities = { features: [], workspaceCwd: '/w' };
    sessionsState.sessions = [
      session('s1', { displayName: 'One' }),
      session('s2', { displayName: 'Two' }),
    ];
    render();
    const one = rows().find((row) => row.textContent?.includes('One'))!;
    act(() => click(rowActionButton(one, 'Rename')));
    const input = container!.querySelector(
      'input[aria-label="Rename: One"]',
    ) as HTMLInputElement;
    act(() => setInputValue(input, 'Renamed One'));

    connectionState.sessionId = 's2';
    rerender();
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();

    expect(workspaceActions.renameSession).not.toHaveBeenCalled();
  });

  // 【補足】他ワークスペースのセッションの名前変更は限定クライアントの updateSessionMetadata で行い、カタログを更新する。
  it('renames an other-workspace session through the qualified client', async () => {
    connectionState.capabilities = {
      features: ['workspace_session_metadata', 'workspace_qualified_rest_core'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync();
    const beta = rows().find((tr) => tr.textContent?.includes('Beta'))!;
    act(() => click(rowActionButton(beta, 'Rename')));
    const input = container!.querySelector(
      'input[aria-label="Rename: Beta"]',
    ) as HTMLInputElement;
    act(() => setInputValue(input, 'Renamed Beta'));
    const form = input.closest('form')!;
    act(() =>
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      ),
    );
    await flushAsync();
    const qualified = workspaceClient.workspaceByCwd.mock.results.at(-1)!.value;
    expect(qualified.updateSessionMetadata).toHaveBeenCalledWith('b1', {
      displayName: 'Renamed Beta',
    });
    expect(sessionCatalogController.renamed).toHaveBeenCalledWith(
      '/wsB',
      'b1',
      'Renamed',
    );
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/wsB',
    );
  });

  // 【補足】現在のセッションへの PR 紐付けは自身の操作（bindSessionPr）で行い、成功後にダイアログを閉じることを確認する。
  it('binds a PR to the current session through its own actions', async () => {
    connectionState.sessionId = 's1';
    connectionState.capabilities = { features: [], workspaceCwd: '/w' };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Bind PR')));
    const input = document.querySelector(
      'input[aria-label="Bind PR"]',
    ) as HTMLInputElement;
    expect(input).not.toBeNull();
    const url = 'https://github.com/QwenLM/qwen-code/pull/16865';
    act(() => setInputValue(input, url));
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();
    expect(workspaceActions.bindSessionPr).toHaveBeenCalledWith({
      number: 16865,
      url,
    });
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/w',
    );
    expect(document.querySelector('input[aria-label="Bind PR"]')).toBeNull();
  });

  // 【補足】PR 番号だけを入力した場合、ワークスペースの PR 一覧（workspaceGitHubPullRequests）から URL を解決して紐付けることを確認する。
  it('binds a PR number resolved through the workspace PR list', async () => {
    connectionState.sessionId = 's1';
    connectionState.capabilities = { features: [], workspaceCwd: '/w' };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    const prUrl = 'https://github.com/QwenLM/qwen-code/pull/16865';
    workspaceClient.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessionsPage: vi.fn(async () => ({
        sessions: otherWorkspaceSessions[cwd] ?? [],
      })),
      updateSessionMetadata: vi.fn(async () => ({})),
      workspaceGitHubPullRequests: vi.fn(async () => ({
        v: 1,
        workspaceCwd: cwd,
        available: true,
        pullRequests: [{ number: 16865, url: prUrl, title: 'feat' }],
      })),
    }));
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Bind PR')));
    const input = document.querySelector(
      'input[aria-label="Bind PR"]',
    ) as HTMLInputElement;
    act(() => setInputValue(input, '16865'));
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();
    // Pin the workspaceCwd the panel handed the bind dialog: the bare-number
    // resolution fetches the PR list through that cwd, so routing the dialog
    // at the wrong workspace would be caught here.
    // パネルが紐付けダイアログに渡した workspaceCwd を検証で固定する。番号だけの解決ではその cwd 経由で PR 一覧を取得するので、
    // ダイアログを誤ったワークスペースに向けた場合はここで検出できる。
    expect(workspaceClient.workspaceByCwd).toHaveBeenCalledWith('/w');
    expect(workspaceActions.bindSessionPr).toHaveBeenCalledWith({
      number: 16865,
      url: prUrl,
      state: 'open',
    });
  });

  // 【補足】他ワークスペースのセッションへの PR 紐付けは、そのワークスペースの限定クライアントの updateSessionMetadata で行う。
  it('binds a PR to an other-workspace session through the qualified client', async () => {
    connectionState.capabilities = {
      features: ['workspace_session_metadata', 'workspace_qualified_rest_core'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync();
    const beta = rows().find((tr) => tr.textContent?.includes('Beta'))!;
    act(() => click(rowActionButton(beta, 'Bind PR')));
    const input = document.querySelector(
      'input[aria-label="Bind PR"]',
    ) as HTMLInputElement;
    const url = 'https://github.com/QwenLM/qwen-code/pull/42';
    act(() => setInputValue(input, url));
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();
    // Pin the cwd the qualified client was opened for, not just "the last
    // object": routing through the primary workspace must be caught.
    // 「最後に作られたオブジェクト」というだけでなく、限定クライアントがどの cwd 用に開かれたかを検証する。
    // 主ワークスペース経由のルーティングを検出しなければならない。
    expect(workspaceClient.workspaceByCwd).toHaveBeenCalledWith('/wsB');
    const qualified = workspaceClient.workspaceByCwd.mock.results.at(-1)!.value;
    expect(qualified.updateSessionMetadata).toHaveBeenCalledWith('b1', {
      pr: { number: 42, url },
    });
    expect(workspaceActions.bindSessionPr).not.toHaveBeenCalled();
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/wsB',
    );
  });

  // 【補足】cwd を持たない旧来の主ワークスペースのセッション（現在セッションではない）への紐付けは、最上位クライアントの updateSessionMetadata で行う。
  it('binds a legacy primary session without a workspace cwd through the top-level client', async () => {
    connectionState.sessionId = 'current';
    connectionState.workspaceCwd = '';
    connectionState.capabilities = {
      features: ['workspace_session_metadata'],
      workspaceCwd: '',
    };
    sessionsState.sessions = [
      session('legacy', { workspaceCwd: '', displayName: 'Legacy' }),
    ];
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Bind PR')));
    const input = document.querySelector(
      'input[aria-label="Bind PR"]',
    ) as HTMLInputElement;
    const url = 'https://github.com/QwenLM/qwen-code/pull/7';
    act(() => setInputValue(input, url));
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();
    expect(workspaceClient.updateSessionMetadata).toHaveBeenCalledWith(
      'legacy',
      { pr: { number: 7, url } },
    );
    expect(workspaceActions.bindSessionPr).not.toHaveBeenCalled();
  });

  // 【補足】紐付けが失敗したら、ダイアログを開いたままエラーを表示する。
  it('keeps the bind dialog open with an error when the bind fails', async () => {
    connectionState.sessionId = 's1';
    connectionState.capabilities = { features: [], workspaceCwd: '/w' };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    workspaceActions.bindSessionPr.mockRejectedValue(new Error('locked'));
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Bind PR')));
    const input = document.querySelector(
      'input[aria-label="Bind PR"]',
    ) as HTMLInputElement;
    act(() =>
      setInputValue(input, 'https://github.com/QwenLM/qwen-code/pull/1'),
    );
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();
    expect(
      document.querySelector('input[aria-label="Bind PR"]'),
    ).not.toBeNull();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'Bind PR failed',
    );
  });

  // 【補足】書き込み中にダイアログを閉じ、その後で失敗した場合は、パネルの通知欄にエラーを表示する。
  it('reports a late bind failure on the panel notice after the dialog is dismissed', async () => {
    connectionState.sessionId = 's1';
    connectionState.capabilities = { features: [], workspaceCwd: '/w' };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    let rejectBind!: (err: Error) => void;
    workspaceActions.bindSessionPr.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectBind = reject;
        }),
    );
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Bind PR')));
    const input = document.querySelector(
      'input[aria-label="Bind PR"]',
    ) as HTMLInputElement;
    act(() =>
      setInputValue(input, 'https://github.com/QwenLM/qwen-code/pull/1'),
    );
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();
    // Dismiss the dialog while the write is in flight.
    // 書き込みが完了する前にダイアログを閉じる。
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'cancel');
    act(() => click(cancel!));
    await flushAsync();
    expect(document.querySelector('input[aria-label="Bind PR"]')).toBeNull();
    // The write now fails; with the dialog gone the panel notice is the only
    // report path (the settle-time else arm), so it must carry the error.
    // ここで書き込みが失敗する。ダイアログが無い今、報告経路はパネルの通知だけ（完了時の else 分岐）なので、
    // そこにエラーが出なければならない。
    await act(async () => {
      rejectBind(new Error('locked'));
    });
    await flushAsync();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'Bind PR failed',
    );
  });

  // 【補足】メタデータ変更の機能が無い場合、現在でないセッションには「Bind PR」ボタンを出さない。
  it('hides Bind PR on a non-current card when metadata mutation is unavailable', async () => {
    connectionState.sessionId = 'someone-else';
    connectionState.capabilities = { features: [], workspaceCwd: '/w' };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('One'))!;
    expect(rowActionButton(row, 'Bind PR')).toBeNull();
  });

  // 【補足】cwd の無い旧来カードでは番号からの解決を拒否し、完全な PR URL を求めることを確認する。
  it('refuses number resolution for a cwd-less legacy card', async () => {
    connectionState.sessionId = 'current';
    connectionState.workspaceCwd = '';
    connectionState.capabilities = {
      features: ['workspace_session_metadata'],
      workspaceCwd: '',
    };
    sessionsState.sessions = [
      session('legacy', { workspaceCwd: '', displayName: 'Legacy' }),
    ];
    const prList = vi.fn(async () => ({
      v: 1,
      workspaceCwd: '',
      available: true,
      pullRequests: [],
    }));
    workspaceClient.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessionsPage: vi.fn(async () => ({
        sessions: otherWorkspaceSessions[cwd] ?? [],
      })),
      updateSessionMetadata: vi.fn(async () => ({})),
      workspaceGitHubPullRequests: prList,
    }));
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Bind PR')));
    const input = document.querySelector(
      'input[aria-label="Bind PR"]',
    ) as HTMLInputElement;
    act(() => setInputValue(input, '42'));
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();
    // The card's own (empty) cwd is passed to the dialog, so it refuses the
    // lookup and asks for the URL instead of resolving against a workspace.
    // カード自身の（空の）cwd がダイアログに渡されるので、ダイアログは検索を拒否し、ワークスペースに対して解決する
    // 代わりに URL の入力を求める。
    expect(prList).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'full PR URL',
    );
  });

  // 【補足】あるカードの紐付けが遅れて完了しても、その間に開いた別カードのダイアログを閉じないことを確認する。
  it('does not close another card dialog when a bind completes late', async () => {
    connectionState.sessionId = 's1';
    connectionState.capabilities = {
      features: ['workspace_session_metadata'],
      workspaceCwd: '/w',
    };
    sessionsState.sessions = [
      session('s1', { displayName: 'One' }),
      session('s2', { displayName: 'Two' }),
    ];
    let resolveBind!: (value: { prs: never[] }) => void;
    workspaceActions.bindSessionPr.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveBind = resolve;
        }),
    );
    render();
    await flushAsync();
    const one = rows().find((tr) => tr.textContent?.includes('One'))!;
    act(() => click(rowActionButton(one, 'Bind PR')));
    const input = document.querySelector(
      'input[aria-label="Bind PR"]',
    ) as HTMLInputElement;
    act(() =>
      setInputValue(input, 'https://github.com/QwenLM/qwen-code/pull/1'),
    );
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();
    // Dismiss One's dialog while its bind is still in flight, then open Two's.
    // One の紐付けが処理中のままそのダイアログを閉じ、続けて Two のダイアログを開く。
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'cancel');
    act(() => click(cancel!));
    await flushAsync();
    const two = rows().find((tr) => tr.textContent?.includes('Two'))!;
    act(() => click(rowActionButton(two, 'Bind PR')));
    await flushAsync();
    expect(
      document.querySelector('input[aria-label="Bind PR"]'),
    ).not.toBeNull();
    // One's bind now completes; it must not close Two's dialog.
    // ここで One の紐付けが完了する。Two のダイアログを閉じてはならない。
    await act(async () => {
      resolveBind({ prs: [] });
    });
    await flushAsync();
    expect(
      document.querySelector('input[aria-label="Bind PR"]'),
    ).not.toBeNull();
  });

  // 【補足】エクスポートで HTML を取得し、Blob URL を作って a 要素のクリックでダウンロードさせることを確認する。
  it('exports a session as an html download', async () => {
    connectionState.capabilities = {
      features: ['session_export'],
      workspaceCwd: '/w',
    };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Export conversation record')));
    await flushAsync();
    expect(workspaceActions.exportSession).toHaveBeenCalledWith('s1', 'html');
    expect(URL.createObjectURL).toHaveBeenCalled();
    expect(anchorClick).toHaveBeenCalled();
  });

  // 【補足】他ワークスペース用のエクスポート機能（workspace_session_export）だけがある場合、主ワークスペースの行は無効、
  // 信頼済みの他ワークスペースの行は限定クライアント経由でエクスポートできることを確認する。
  it('exports a trusted other-workspace session when supported', async () => {
    connectionState.capabilities = {
      features: ['workspace_session_export'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('a', { displayName: 'Alpha' })];
    otherWorkspaceSessions['/wsB'] = [
      session('b1', { workspaceCwd: '/wsB', displayName: 'Beta' }),
    ];
    render();
    await flushAsync();
    const alpha = rows().find((row) => row.textContent?.includes('Alpha'))!;
    const beta = rows().find((row) => row.textContent?.includes('Beta'))!;
    expect(rowActionButton(alpha, 'Export conversation record').disabled).toBe(
      true,
    );
    const exportBeta = rowActionButton(beta, 'Export conversation record');
    expect(exportBeta.disabled).toBe(false);
    act(() => click(exportBeta));
    await flushAsync();
    const qualified = workspaceClient.workspaceByCwd.mock.results.at(-1)!.value;
    expect(qualified.exportSession).toHaveBeenCalledWith('b1', {
      format: 'html',
    });
  });

  // 【補足】アーカイブの失敗を通知欄に出し、再試行が成功したら通知を消すことを確認する。
  it('surfaces an archive failure in the notice area', async () => {
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    workspaceClient.archiveSessionsData.mockRejectedValueOnce(
      new Error('daemon busy'),
    );
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Archive')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(container!.textContent).toContain('Failed to archive session');
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/w',
    );

    workspaceClient.archiveSessionsData.mockResolvedValueOnce({
      archived: ['s1'],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    });
    act(() => click(rowActionButton(rows()[0]!, 'Archive')));
    const retryConfirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(retryConfirm));
    await flushAsync();
    expect(container!.textContent).not.toContain('Failed to archive session');
  });

  // 【補足】名前変更の失敗を通知欄に出し、カタログにキャッシュされた表示名は上書きしないことを確認する。
  it('surfaces a rename failure in the notice area', async () => {
    connectionState.sessionId = 's1';
    connectionState.capabilities = {
      features: ['workspace_session_metadata'],
      workspaceCwd: '/w',
    };
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    workspaceActions.renameSession.mockRejectedValue(new Error('locked'));
    render();
    act(() => click(rowActionButton(rows()[0]!, 'Rename')));
    const input = container!.querySelector(
      'input[aria-label="Rename: One"]',
    ) as HTMLInputElement;
    act(() => setInputValue(input, 'Renamed'));
    const form = input.closest('form')!;
    act(() =>
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      ),
    );
    await flushAsync();
    expect(container!.textContent).toContain('Failed to rename session');
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/w',
    );
    // The rejected name must not overwrite the catalog's cached display name.
    // 拒否された名前で、カタログにキャッシュされた表示名を上書きしてはならない。
    expect(sessionCatalogController.renamed).not.toHaveBeenCalled();
  });
});

// 【補足】データ更新方式の検証。デーモンがライブ状態（workspace_session_live_state）に対応していれば
// プッシュ型のライブ状態チャネルを使い、非対応や対象外ならカタログを 3 秒間隔でポーリングする（フォールバック）。
// 旧来の /status 完全レポートは約 10 秒間隔で更新される。サイドバーとのチャネル共有や、親への購読対象の報告も扱う。
describe('SessionOverviewPanel polling', () => {
  // 【補足】ワークスペースのデーモンが通知したポーリング間隔（sessionLiveStatePollIntervalMs）をライブ状態チャネルに渡す。
  it('uses the polling interval advertised by the workspace daemon', () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
    };
    workspaceCapabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      sessionLiveStatePollIntervalMs: 10_000,
    };
    render();
    expect(workspaceLiveStateOptions.enabled).toBe(true);
    expect(workspaceLiveStateOptions.pollIntervalMs).toBe(10_000);
  });

  // 【補足】ライブ状態が無い場合、旧来の /status 詳細は 3.1 秒時点ではまだ更新せず、約 10 秒で 1 回更新する。
  it('keeps the old status-report details fresh', async () => {
    sessionsState.sessions = [session('s')];
    vi.useFakeTimers();
    try {
      render();
      statusReload.mockClear();
      await vi.advanceTimersByTimeAsync(3100);
      expect(statusReload).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(7000);
      expect(statusReload).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ライブ状態が無ければ、一覧を約 3 秒間隔でポーリングする。
  it('polls the session list on an interval when live-state is unavailable', async () => {
    sessionsState.sessions = [session('s')];
    vi.useFakeTimers();
    try {
      render();
      sessionsReload.mockClear();
      await vi.advanceTimersByTimeAsync(3100);
      expect(sessionsReload).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】単一ワークスペースでライブ状態に対応していれば、カタログのポーリングをせず、/status も自動読み込みしない。
  it('skips the catalog poll for a single-workspace live-state daemon', () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
    };
    sessionsState.sessions = [session('s')];
    render();
    expect(scopedSessionsOptions.pollIntervalMs).toBeUndefined();
    expect(statusReportOptions).toEqual({ autoLoad: false, detail: 'full' });
  });

  // 【補足】ライブ状態があれば、/status 完全レポートをポーリングしない。
  it('does not poll full status when live-state is available', async () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
    };
    sessionsState.sessions = [session('s')];
    vi.useFakeTimers();
    try {
      render();
      statusReload.mockClear();
      await vi.advanceTimersByTimeAsync(20000);
      expect(statusReload).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】サイドバーがライブ状態チャネルを持つ場合（manageLiveState=false）、パネルは重複したチャネルを開かない。ただしカタログのポーリングは続ける。
  it('uses sidebar-owned live state without starting a duplicate channel', () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
    };
    sessionsState.sessions = [session('s')];
    render({ manageLiveState: false });
    expect(workspaceLiveStateOptions.enabled).toBe(false);
    // No duplicate live-state channel — but the panel keeps its own catalog
    // poll, because the sidebar's channel only covers trusted workspaces and
    // must not freeze the rest of the overview.
    // ライブ状態チャネルは重複して開かない。ただしパネルは自前のカタログポーリングを続ける。サイドバーのチャネルは
    // 信頼済みワークスペースしか扱わず、一覧の他の部分を止めてはならないため。
    expect(scopedSessionsOptions.pollIntervalMs).toBe(3000);
    expect(statusReportOptions).toEqual({ autoLoad: true, detail: 'full' });
  });

  // 【補足】サイドバーが有効で主ワークスペースが未信頼の場合も、自前のポーリングに戻ることを確認する。
  it('keeps its own catalog poll when it does not own the live-state channel', () => {
    // Sidebar enabled (manageLiveState=false) and the primary workspace is
    // not trusted: the sidebar's trusted-only channel cannot cover it, so the
    // panel must fall back to its own polling instead of freezing.
    // サイドバーが有効（manageLiveState=false）で主ワークスペースが未信頼: サイドバーの信頼済み限定チャネルでは
    // カバーできないので、パネルは止まらずに自前のポーリングへ戻らなければならない。
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [{ id: 'w0', cwd: '/w', primary: true, trusted: false }],
    };
    sessionsState.sessions = [session('s')];
    render({ manageLiveState: false });
    expect(workspaceLiveStateOptions.enabled).toBe(false);
    expect(scopedSessionsOptions.pollIntervalMs).toBe(3000);
    expect(statusReportOptions).toEqual({ autoLoad: true, detail: 'full' });
  });

  // 【補足】パネル自身がチャネルを持つ場合でも、未信頼の主ワークスペースはライブ状態でカバーできないのでポーリングを続ける。
  it('keeps polling when live state cannot cover an untrusted primary', () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [{ id: 'w0', cwd: '/w', primary: true, trusted: false }],
    };
    sessionsState.sessions = [session('s')];
    render();
    expect(workspaceLiveStateOptions.enabled).toBe(false);
    expect(scopedSessionsOptions.pollIntervalMs).toBe(3000);
    expect(statusReportOptions).toEqual({ autoLoad: true, detail: 'full' });
  });

  // 【補足】Live 種別（kind: 'live'）のワークスペースにはセッションのライブ状態ルートが無いので、ライブ状態を使わずポーリングを続ける。
  it('keeps polling when a Live workspace has no session live-state route', async () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        {
          id: 'live',
          cwd: '/conversations/live',
          primary: false,
          trusted: true,
          kind: 'live',
        },
      ],
    };
    render();
    await flushAsync();
    expect(workspaceLiveStateOptions.enabled).toBe(false);
    expect(scopedSessionsOptions.pollIntervalMs).toBe(3000);
    expect(statusReportOptions).toEqual({ autoLoad: true, detail: 'full' });
  });

  // 【補足】表示対象のすべてのワークスペースをライブ状態の購読対象にする。
  it('subscribes live state for every visible workspace', async () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    render();
    await flushAsync();
    expect(workspaceLiveStateOptions.workspaceCwds).toEqual(['/w', '/wsB']);
  });

  // 【補足】ワークスペースに固定されているときは、そのワークスペースだけを購読する。
  it('subscribes live state only for a locked workspace', () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    render({ workspaceCwd: '/wsB' });
    expect(workspaceLiveStateOptions.workspaceCwds).toEqual(['/wsB']);
  });

  // 【補足】表示中のライブ状態対象ワークスペース集合を onLiveStateWorkspaceCwdsChange で親（アプリ全体のポーラー）に報告し、
  // アンマウント時に空集合を報告して消すことを確認する（Issue #16355）。
  it('reports its displayed live-state workspace set and clears it on unmount (#16355)', () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    const onLiveStateWorkspaceCwdsChange = vi.fn();
    render({ onLiveStateWorkspaceCwdsChange });

    // All entries are pollable here, so the reported subset coincides with
    // what the panel would poll when it owns the channel.
    // ここでは全エントリがポーリング可能なので、報告される部分集合は、パネルがチャネルを持つ場合にポーリングする集合と一致する。
    expect(workspaceLiveStateOptions.workspaceCwds).toEqual(['/w', '/wsB']);
    expect(onLiveStateWorkspaceCwdsChange).toHaveBeenLastCalledWith([
      '/w',
      '/wsB',
    ]);

    act(() => root?.unmount());
    root = null;
    expect(onLiveStateWorkspaceCwdsChange).toHaveBeenLastCalledWith([]);
  });

  // 【補足】capabilities の変化でワークスペース集合が変わったら、その変化を親に報告する。
  it('reports live-state workspace set changes to the host poller', () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [{ id: 'w0', cwd: '/w', primary: true, trusted: true }],
    };
    const onLiveStateWorkspaceCwdsChange = vi.fn();
    render({ onLiveStateWorkspaceCwdsChange });
    expect(onLiveStateWorkspaceCwdsChange).toHaveBeenLastCalledWith(['/w']);

    connectionState.capabilities = {
      ...connectionState.capabilities,
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    rerender({ onLiveStateWorkspaceCwdsChange });
    expect(onLiveStateWorkspaceCwdsChange).toHaveBeenLastCalledWith([
      '/w',
      '/wsB',
    ]);
  });

  // 【補足】Live ワークスペースが混ざるとパネル自身はライブ状態を使わない（全部か無しか）が、
  // 親にはポーリング可能な部分集合（Live 以外）を報告することを確認する。
  it('reports the pollable subset when a live workspace shares the catalog (#16355)', () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        {
          id: 'live',
          cwd: '/conversations/live',
          primary: false,
          trusted: true,
          kind: 'live',
        },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    const onLiveStateWorkspaceCwdsChange = vi.fn();
    render({ onLiveStateWorkspaceCwdsChange });

    // The panel's own adoption stays all-or-nothing: a live entry in the
    // visible set keeps it on the catalog fallback.
    // パネル自身の採用判断は「全部か無しか」のまま: 表示集合に Live のエントリがあれば、カタログのフォールバックのままにする。
    expect(workspaceLiveStateOptions.enabled).toBe(false);
    // ...but the app-level poller still receives the pollable subset.
    // …ただしアプリ全体のポーラーには、ポーリング可能な部分集合を渡す。
    expect(onLiveStateWorkspaceCwdsChange).toHaveBeenLastCalledWith([
      '/w',
      '/wsB',
    ]);
  });

  // 【補足】未信頼のワークスペースや絶対パスでない cwd は報告から除外する。
  it('reports the displayed set without untrusted or non-absolute entries', () => {
    connectionState.capabilities = {
      features: ['workspace_session_live_state'],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: false },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
        { id: 'w2', cwd: 'relative/path', primary: false, trusted: true },
      ],
    };
    const onLiveStateWorkspaceCwdsChange = vi.fn();
    render({ onLiveStateWorkspaceCwdsChange });

    expect(workspaceLiveStateOptions.enabled).toBe(false);
    expect(onLiveStateWorkspaceCwdsChange).toHaveBeenLastCalledWith(['/wsB']);
  });

  // 【補足】ライブ状態が無ければ、カタログのポーリング（3000ms）に戻る。
  it('falls back to the catalog poll without live-state', () => {
    sessionsState.sessions = [session('s')];
    render();
    expect(scopedSessionsOptions.pollIntervalMs).toBe(3000);
  });

  // 【補足】タブが非表示（document.hidden = true）の間はポーリングしない。finally で hidden を元に戻す。
  it('skips polling while the tab is hidden', async () => {
    sessionsState.sessions = [session('s')];
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => true,
    });
    vi.useFakeTimers();
    try {
      render();
      sessionsReload.mockClear();
      await vi.advanceTimersByTimeAsync(6200);
      expect(sessionsReload).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => false,
      });
    }
  });

  // 【補足】前回のポーリングが完了していなければ次の周期を飛ばし、重複したリクエストを出さないことを確認する。
  it('does not overlap polls while one is still in flight', async () => {
    sessionsState.sessions = [session('s')];
    // A never-resolving reload keeps the in-flight guard set.
    // 決して解決しない reload によって、実行中フラグを立てたままにする。
    sessionsReload.mockImplementation(() => new Promise<never>(() => {}));
    vi.useFakeTimers();
    try {
      render();
      sessionsReload.mockClear();
      await vi.advanceTimersByTimeAsync(9300); // three list ticks （一覧の周期 3 回分）
      expect(sessionsReload).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      sessionsReload.mockReset();
      sessionsReload.mockImplementation(async () => sessionsState.sessions);
    }
  });

  // 【補足】複数ワークスペースでは、一覧のポーリングのたびに他ワークスペースも（archiveState: 'active' で）再取得する。
  it('re-queries other workspaces on each list poll (multi-workspace)', async () => {
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        { id: 'w1', cwd: '/wsB', primary: false, trusted: true },
      ],
    };
    sessionsState.sessions = [session('a')];
    otherWorkspaceSessions['/wsB'] = [session('b1', { workspaceCwd: '/wsB' })];
    vi.useFakeTimers();
    try {
      render();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10); // settle the initial fan-out （最初の一斉取得を落ち着かせる）
      });
      workspaceClient.listWorkspaceSessionsPage.mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100); // one list-poll tick （一覧ポーリングの 1 周期分）
      });
      expect(workspaceClient.listWorkspaceSessionsPage).toHaveBeenCalledWith(
        '/wsB',
        expect.objectContaining({ archiveState: 'active' }),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

// 【補足】スタンドアロンセッション（ワークスペースに属さない会話）の検証。standalone_sessions_v1 機能があるときだけ
// 全ページを取得して一覧に統合し、開く・名前変更・エクスポート・アーカイブ・削除を、スタンドアロン専用の
// クライアントルート（renameStandaloneSession など）へ振り分けることを確認する。
describe('SessionOverviewPanel standalone sessions', () => {
  // 【補足】スタンドアロン機能だけを持つ最小の capabilities を設定するヘルパー。
  function useStandaloneCapabilities(): void {
    connectionState.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaceCwd: '/w',
    };
  }

  // Production shape (wire-observed): the daemon advertises its internal
  // Conversations runtime as a trusted non-primary live workspace, and every
  // standalone card carries that cwd — so the capability gates pass and the
  // routing, not the gating, decides which client serves the action.
  // 本番と同じ形（通信で実際に観測したもの）: デーモンは内部の Conversations ランタイムを、信頼済みで主でない Live
  // ワークスペースとして通知し、すべてのスタンドアロンカードはその cwd を持つ。そのため機能による制限はすべて通過し、
  // どのクライアントが操作を担当するかは、制限ではなくルーティングで決まる。
  // 【補足】つまり cwd が '/conv' だからといって workspaceByCwd('/conv') に流してしまう誤りを検出するための設定。
  function useConversationsRuntimeCapabilities(): void {
    connectionState.capabilities = {
      features: [
        'standalone_sessions_v1',
        'workspace_qualified_rest_core',
        'workspace_session_metadata',
        'workspace_session_export',
        'session_archive',
      ],
      workspaceCwd: '/w',
      workspaces: [
        { id: 'w0', cwd: '/w', primary: true, trusted: true },
        {
          id: 'conv',
          cwd: '/conv',
          displayName: 'Conversations',
          primary: false,
          trusted: true,
          kind: 'live',
        },
      ],
    };
  }

  // 【補足】機能フラグが無ければ、スタンドアロン一覧を要求しない。
  it('does not request standalone sessions without the capability', async () => {
    render();
    await flushAsync();
    expect(standaloneListPage).not.toHaveBeenCalled();
  });

  // 【補足】ホストがワークスペースに固定したシェルでは、スタンドアロン一覧を取得も表示もしない。
  it('keeps the standalone catalog hidden on a host-locked shell', async () => {
    useStandaloneCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
    ];
    render({ workspaceCwd: '/w' });
    await flushAsync();
    expect(standaloneListPage).not.toHaveBeenCalled();
    // No standalone row is merged (only the empty-state row remains).
    // スタンドアロンの行は統合されない（空状態の行だけが残る）。
    expect(rowTitles()).not.toContain('Solo');
  });

  // 【補足】機能があればスタンドアロンセッションを取得（ページサイズ 50）して一覧に統合し、新しい順に並べる。
  it('merges standalone sessions into the overview when advertised', async () => {
    useStandaloneCapabilities();
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
    ];
    render();
    await flushAsync();
    expect(standaloneListPage).toHaveBeenCalledWith({
      archiveState: 'active',
      pageSize: 50,
    });
    expect(rowTitles()).toEqual(['Solo', 'One']);
  });

  // 【補足】nextCursor をたどって全ページを取得してから描画することを確認する。
  it('collects every standalone page before rendering', async () => {
    useStandaloneCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            displayName: 'First',
            updatedAt: '2026-07-06T12:00:00.000Z',
          }),
        ],
        nextCursor: 'c1',
      },
      {
        sessions: [
          standaloneSession('st2', {
            displayName: 'Second',
            updatedAt: '2026-07-06T11:30:00.000Z',
          }),
        ],
      },
    ];
    render();
    await flushAsync();
    expect(standaloneListPage).toHaveBeenCalledTimes(2);
    expect(standaloneListPage).toHaveBeenLastCalledWith({
      archiveState: 'active',
      pageSize: 50,
      cursor: 'c1',
    });
    expect(rowTitles()).toEqual(['First', 'Second']);
  });

  // 【補足】ワークスペース側の一覧にも出ている同じセッションは重複して表示しない。
  it('deduplicates a standalone session a workspace already lists', async () => {
    useStandaloneCapabilities();
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    standalonePages = [
      {
        sessions: [
          standaloneSession('s1', {
            workspaceCwd: '/w',
            displayName: 'One',
          }),
        ],
      },
    ];
    render();
    await flushAsync();
    expect(rowTitles()).toEqual(['One']);
  });

  // 【補足】スタンドアロン一覧の取得が失敗しても console.warn を出すだけで、一覧の表示は継続する。
  it('warns and keeps the overview when the standalone list fails', async () => {
    useStandaloneCapabilities();
    standaloneListPage.mockRejectedValue(new Error('offline'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      render();
      await flushAsync();
      expect(warn).toHaveBeenCalledWith(
        '[web-shell] overview standalone sessions list failed:',
        expect.any(Error),
      );
    } finally {
      warn.mockRestore();
    }
  });

  // 【補足】スタンドアロンの行をクリックすると、コンテキスト { kind: 'standalone' } 付きで開く。
  it('opens a standalone row with the standalone context', async () => {
    useStandaloneCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
    ];
    render();
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    act(() => click(row.querySelectorAll('td')[2] as HTMLElement));
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
      'st1',
      '/standalone',
      { kind: 'standalone' },
    );
  });

  // 【補足】タイトルから開いた場合も同様にスタンドアロンのコンテキスト付きで開く。
  it('opens a standalone row from its title with the standalone context', async () => {
    useStandaloneCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
    ];
    render();
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    act(() => click(titleTrigger(row)));
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
      'st1',
      '/standalone',
      { kind: 'standalone' },
    );
  });

  // 【補足】ワークスペースの行は、スタンドアロンのコンテキストなしで開く。
  it('opens a workspace row without a standalone context', async () => {
    useStandaloneCapabilities();
    sessionsState.sessions = [session('s1', { displayName: 'One' })];
    render();
    await flushAsync();
    act(() => click(rows()[0]!.querySelectorAll('td')[2] as HTMLElement));
    expect(onOpenSession).toHaveBeenCalledWith('s1', '/w', undefined);
  });

  // 【補足】cwd が空でも、スタンドアロン一覧から来たものでなければスタンドアロン扱いしない（分類は取得元のカタログで決まる）。
  it('classifies standalone rows by catalog, not by an empty cwd', async () => {
    useStandaloneCapabilities();
    sessionsState.sessions = [
      session('e1', { displayName: 'Empty', workspaceCwd: '' }),
    ];
    render();
    await flushAsync();
    act(() => click(rows()[0]!.querySelectorAll('td')[2] as HTMLElement));
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith('e1', '', undefined);
  });

  // 【補足】スタンドアロンのセッションは分割表示や新しいタブでは開けないので、選択してもそれらのボタンは無効。
  it('keeps the split and tab buttons disabled for a standalone selection', async () => {
    useStandaloneCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
    ];
    render({ onOpenSplit: vi.fn() });
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    act(() => click(rowCheckbox(row)));
    expect(footerButton('Open in split')?.disabled).toBe(true);
    expect(footerButton('Open in new tab')?.disabled).toBe(true);
  });

  // 【補足】スタンドアロン一覧の取得（全ページの巡回: walk）が終わっていない間は、3 秒周期のポーリングで重複して開始しない。
  it('skips poll ticks while a standalone walk is still in flight', async () => {
    useStandaloneCapabilities();
    let resolveFirstPage!: (value: {
      sessions: DaemonStandaloneSessionSummary[];
    }) => void;
    const firstPage = new Promise<{
      sessions: DaemonStandaloneSessionSummary[];
    }>((resolve) => {
      resolveFirstPage = resolve;
    });
    standaloneListPage.mockImplementation(async () => firstPage);
    vi.useFakeTimers();
    try {
      render();
      // The initial walk is still in flight when the 3s cadence fires:
      // the ticks must be skipped, not started as duplicate walks.
      // 初回の巡回がまだ実行中のうちに 3 秒周期が来る: その周期は飛ばさなければならず、重複した巡回として開始してはならない。
      await vi.advanceTimersByTimeAsync(3000);
      expect(standaloneListPage).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3000);
      expect(standaloneListPage).toHaveBeenCalledTimes(1);
      resolveFirstPage({
        sessions: [standaloneSession('st1', { displayName: 'Solo' })],
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(rowTitles()).toEqual(['Solo']);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】取得中にホストがワークスペース固定に切り替わったら、遅れて届いたページを一覧に反映しない（古い結果の破棄）。
  it('drops a standalone walk superseded by a host lock', async () => {
    useStandaloneCapabilities();
    let resolvePage!: (value: {
      sessions: DaemonStandaloneSessionSummary[];
    }) => void;
    standaloneListPage.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePage = resolve;
        }),
    );
    render();
    await flushAsync();
    expect(standaloneListPage).toHaveBeenCalledTimes(1);
    // The lock lands while the walk's page is still pending: the walk's
    // effect is gone, so its page must not repopulate the hidden catalog.
    // 巡回のページがまだ保留中のうちに固定が適用される。巡回の effect は既に無いので、そのページで非表示のカタログを再び埋めてはならない。
    rerender({ workspaceCwd: '/w' });
    await flushAsync();
    resolvePage({
      sessions: [standaloneSession('st1', { displayName: 'LeakedSolo' })],
    });
    await flushAsync();
    expect(rowTitles()).not.toContain('LeakedSolo');
  });

  // 【補足】スタンドアロンの名前変更とエクスポートは専用ルート（renameStandaloneSession / exportStandaloneSession）を使い、
  // ワークスペース限定クライアントの API は呼ばないことを確認する。
  it('routes standalone rename and export to the standalone client routes', async () => {
    useConversationsRuntimeCapabilities();
    // Page 1 feeds the initial walk; page 2 feeds the post-rename refresh.
    // 1 ページ目は初回の巡回、2 ページ目は名前変更後の再取得に使われる。
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
      {
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Solo Two',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
    ];
    render();
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    act(() => click(rowActionButton(row, 'Rename')));
    const input = container!.querySelector(
      'input[aria-label="Rename: Solo"]',
    ) as HTMLInputElement;
    act(() => setInputValue(input, 'Solo Two'));
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();
    expect(workspaceClient.renameStandaloneSession).toHaveBeenCalledWith(
      'st1',
      'Solo Two',
    );
    for (const call of workspaceClient.workspaceByCwd.mock.results) {
      expect(call.value.updateSessionMetadata).not.toHaveBeenCalled();
    }
    const row2 = rows().find((tr) => tr.textContent?.includes('Solo Two'))!;
    act(() => click(rowActionButton(row2, 'Export conversation record')));
    await flushAsync();
    expect(workspaceClient.exportStandaloneSession).toHaveBeenCalledWith(
      'st1',
      { format: 'html' },
    );
    for (const call of workspaceClient.workspaceByCwd.mock.results) {
      expect(call.value.exportSession).not.toHaveBeenCalled();
    }
    expect(anchorClick).toHaveBeenCalled();
  });

  // 【補足】スタンドアロンのカードには「Bind PR」を出さない。
  it('does not offer Bind PR on a standalone card', async () => {
    useConversationsRuntimeCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
    ];
    render();
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    // Rename is available on the standalone card, but Bind PR is not: the
    // standalone metadata route only accepts displayName.
    // スタンドアロンのカードでは名前変更はできるが、PR の紐付けはできない。スタンドアロンのメタデータ用ルートは displayName しか受け付けないため。
    expect(rowActionButton(row, 'Rename')).not.toBeNull();
    expect(rowActionButton(row, 'Bind PR')).toBeNull();
  });

  // 【補足】スタンドアロンのアーカイブは archiveStandaloneSessions を使い、ワークスペース用の API は呼ばない。
  it('routes standalone archive through the standalone client route', async () => {
    useConversationsRuntimeCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
      { sessions: [] },
    ];
    render();
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    act(() => click(rowActionButton(row, 'Archive')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(workspaceClient.archiveStandaloneSessions).toHaveBeenCalledWith([
      'st1',
    ]);
    expect(workspaceClient.archiveSessionsData).not.toHaveBeenCalled();
    for (const call of workspaceClient.workspaceByCwd.mock.results) {
      expect(call.value.archiveSessionsData).not.toHaveBeenCalled();
    }
  });

  // 【補足】開いているスタンドアロンセッションをアーカイブする場合、先に自分のクライアントを切り離して（detachSession）から
  // アーカイブする（接続中だと session_busy で拒否されるため）。成功後に親へ通知する。
  it('detaches the selected standalone session before archive succeeds', async () => {
    useConversationsRuntimeCapabilities();
    connectionState.sessionId = 'st1';
    connectionState.sessionContext = { kind: 'standalone' };
    connectionState.clientId = 'client-st1';
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Solo',
          }),
        ],
      },
      { sessions: [] },
    ];
    let detached = false;
    workspaceClient.detachSession.mockImplementation(
      async (id: string, clientId: string) => {
        expect(id).toBe('st1');
        expect(clientId).toBe('client-st1');
        detached = true;
      },
    );
    workspaceClient.archiveStandaloneSessions.mockImplementation(
      async (ids: string[]) => ({
        archived: detached ? ids : [],
        alreadyArchived: [],
        notFound: [],
        errors: detached
          ? []
          : [
              {
                sessionId: 'st1',
                code: 'session_busy',
                message: 'The standalone session is busy.',
              },
            ],
      }),
    );
    render({ onCurrentSessionRemoved });
    await flushAsync();

    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    act(() => click(rowActionButton(row, 'Archive')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    expect(confirm).not.toBeNull();
    act(() => click(confirm));

    await vi.waitFor(() => {
      expect(onCurrentSessionRemoved).toHaveBeenCalledOnce();
    });
    expect(workspaceClient.detachSession).toHaveBeenCalledExactlyOnceWith(
      'st1',
      'client-st1',
    );
    expect(
      workspaceClient.detachSession.mock.invocationCallOrder[0],
    ).toBeLessThan(
      workspaceClient.archiveStandaloneSessions.mock.invocationCallOrder[0],
    );
  });

  // 【補足】開いていない別のセッションをアーカイブするときは、切り離しも親への通知もしない。
  it('does not detach a different session during standalone archive', async () => {
    useConversationsRuntimeCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st2', {
            workspaceCwd: '/conv',
            displayName: 'Other idle session',
          }),
        ],
      },
      { sessions: [] },
    ];
    render({ onCurrentSessionRemoved });
    await flushAsync();

    const row = rows().find((tr) =>
      tr.textContent?.includes('Other idle session'),
    )!;
    act(() => click(rowActionButton(row, 'Archive')));
    act(() =>
      click(
        document.querySelector(
          '[data-slot="alert-dialog-action"]',
        ) as HTMLElement,
      ),
    );

    await vi.waitFor(() => {
      expect(workspaceClient.archiveStandaloneSessions).toHaveBeenCalledOnce();
    });
    expect(workspaceClient.archiveStandaloneSessions).toHaveBeenCalledWith([
      'st2',
    ]);
    expect(workspaceClient.detachSession).not.toHaveBeenCalled();
    expect(onCurrentSessionRemoved).not.toHaveBeenCalled();
  });

  // 【補足】スタンドアロンの削除は deleteStandaloneSessions を使い、ワークスペース用の API は呼ばない。
  it('routes standalone delete through the standalone client route', async () => {
    useConversationsRuntimeCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
      { sessions: [] },
    ];
    render();
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    act(() => click(rowActionButton(row, 'Delete')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(workspaceClient.deleteStandaloneSessions).toHaveBeenCalledWith([
      'st1',
    ]);
    expect(workspaceClient.deleteSessionsData).not.toHaveBeenCalled();
    for (const call of workspaceClient.workspaceByCwd.mock.results) {
      expect(call.value.deleteSessionsData).not.toHaveBeenCalled();
    }
  });

  // 【補足】ワークスペースとスタンドアロンが混在する一括削除で、両方の失敗（セッション単位 / リクエスト全体）を連結して表示し、行は残ることを確認する。
  it.each(['per-session', 'request'] as const)(
    'retains workspace and standalone delete failures for %s failures',
    async (failure) => {
      useConversationsRuntimeCapabilities();
      sessionsState.sessions = [
        session('primary', { displayName: 'Workspace row' }),
      ];
      standaloneListPage.mockResolvedValue({
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Standalone one',
          }),
          standaloneSession('st2', {
            workspaceCwd: '/conv',
            displayName: 'Standalone two',
          }),
        ],
      });
      workspaceClient.deleteSessionsData.mockResolvedValueOnce({
        removed: [],
        notFound: [],
        errors: [{ sessionId: 'primary', error: 'workspace locked' }],
      });
      if (failure === 'request') {
        workspaceClient.deleteStandaloneSessions.mockRejectedValueOnce(
          new Error('solo unavailable'),
        );
      } else {
        workspaceClient.deleteStandaloneSessions.mockResolvedValueOnce({
          removed: [],
          notFound: [],
          errors: [
            { sessionId: 'st1', message: 'solo locked' },
            { sessionId: 'st2', message: 'solo busy' },
          ],
          fileCleanupPending: [],
        });
      }
      render();
      await flushAsync();
      expect(rows()).toHaveLength(3);
      act(() => click(selectAllCheckbox()));
      act(() => click(footerButton('Delete')!));
      act(() =>
        click(
          document.querySelector<HTMLElement>(
            '[data-slot="alert-dialog-action"]',
          )!,
        ),
      );
      await flushAsync();

      expect(
        workspaceClient.deleteSessionsData,
      ).toHaveBeenCalledExactlyOnceWith(['primary']);
      expect(
        workspaceClient.deleteStandaloneSessions,
      ).toHaveBeenCalledExactlyOnceWith(['st1', 'st2']);
      expect(container!.textContent).toContain(
        `Failed to delete session: workspace locked; ${
          failure === 'request' ? 'solo unavailable' : 'solo locked; solo busy'
        }`,
      );
      expect(rows()).toHaveLength(3);
    },
  );

  // 【補足】スタンドアロンの行は内部のルート（'/conv'）ではなく「No workspace」と表示し、詳細にも内部パスを出さない。
  it('labels a standalone row "No workspace" instead of the internal root', async () => {
    useConversationsRuntimeCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
    ];
    render();
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    const workspaceCell = row.querySelector(
      '[data-web-shell-session-workspace]',
    )!;
    expect(workspaceCell.textContent).toBe('No workspace');
    expect(workspaceCell.getAttribute('title')).toBe('No workspace');
    await act(async () => click(rowActionButton(row, 'Details for Solo')));
    const details = document.querySelector(
      '[role="dialog"][aria-label="Solo"]',
    ) as HTMLElement;
    expect(details).not.toBeNull();
    expect(details.textContent).toContain('No workspace');
    expect(details.innerHTML).not.toContain('/conv');
  });

  // 【補足】ワークスペース絞り込みでも Conversations ランタイムを「No workspace」と表示する。
  it('labels the Conversations runtime facet "No workspace" in the workspace filter', async () => {
    useConversationsRuntimeCapabilities();
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
    ];
    render();
    await flushAsync();
    const trigger = container!.querySelector(
      'button[aria-label^="Filter by workspace:"]',
    ) as HTMLElement;
    act(() => click(trigger));
    const filterPanel = document.querySelector(
      '[role="dialog"][aria-label="Filter by workspace"]',
    ) as HTMLElement;
    expect(filterPanel.textContent).toContain('No workspace');
    expect(filterPanel.textContent).not.toContain('Conversations');
  });

  // 【補足】開いているスタンドアロンセッションの名前変更も、自身の操作（renameSession）ではなくスタンドアロン用ルートを使う。
  it('renames the open standalone session through the standalone route', async () => {
    useConversationsRuntimeCapabilities();
    connectionState.sessionId = 'st1';
    connectionState.workspaceCwd = undefined;
    connectionState.sessionContext = { kind: 'standalone' };
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
    ];
    render();
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    expect(row.textContent).toContain('Current');
    act(() => click(rowActionButton(row, 'Rename')));
    const input = container!.querySelector(
      'input[aria-label="Rename: Solo"]',
    ) as HTMLInputElement;
    act(() => setInputValue(input, 'Solo Two'));
    act(() =>
      input
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    await flushAsync();
    expect(workspaceClient.renameStandaloneSession).toHaveBeenCalledWith(
      'st1',
      'Solo Two',
    );
    expect(workspaceActions.renameSession).not.toHaveBeenCalled();
  });

  // 【補足】スタンドアロンの一括アーカイブ/削除も 100 件ごとに分割して送る。
  it.each([
    ['Archive', 'archiveStandaloneSessions'],
    ['Delete', 'deleteStandaloneSessions'],
  ] as const)(
    'splits standalone %s batches at the route limit of 100 ids',
    async (label, method) => {
      useConversationsRuntimeCapabilities();
      const many = Array.from({ length: 101 }, (_, index) =>
        standaloneSession(`st-${index}`, {
          workspaceCwd: '/conv',
          displayName: `Solo ${index}`,
        }),
      );
      standalonePages = [{ sessions: many }, { sessions: [] }];
      render();
      await flushAsync();
      act(() => click(selectAllCheckbox()));
      act(() => click(footerButton(label)!));
      const confirm = document.querySelector(
        '[data-slot="alert-dialog-action"]',
      ) as HTMLElement;
      act(() => click(confirm));
      await flushAsync();
      expect(workspaceClient[method]).toHaveBeenCalledTimes(2);
      expect(workspaceClient[method]).toHaveBeenNthCalledWith(
        1,
        many.slice(0, 100).map((item) => item.sessionId),
      );
      expect(workspaceClient[method]).toHaveBeenNthCalledWith(
        2,
        many.slice(100).map((item) => item.sessionId),
      );
    },
  );

  // 【補足】開いているスタンドアロンセッションを「Current」と表示し、削除したら親へ通知する。
  it('marks the open standalone session as current and clears it on delete', async () => {
    useConversationsRuntimeCapabilities();
    connectionState.sessionId = 'st1';
    connectionState.workspaceCwd = undefined;
    connectionState.sessionContext = { kind: 'standalone' };
    standalonePages = [
      {
        sessions: [
          standaloneSession('st1', {
            workspaceCwd: '/conv',
            displayName: 'Solo',
            updatedAt: '2026-07-06T11:00:00.000Z',
          }),
        ],
      },
      { sessions: [] },
    ];
    render({ onCurrentSessionRemoved });
    await flushAsync();
    const row = rows().find((tr) => tr.textContent?.includes('Solo'))!;
    expect(row.textContent).toContain('Current');
    act(() => click(rowActionButton(row, 'Delete')));
    const confirm = document.querySelector(
      '[data-slot="alert-dialog-action"]',
    ) as HTMLElement;
    act(() => click(confirm));
    await flushAsync();
    expect(workspaceClient.deleteStandaloneSessions).toHaveBeenCalledWith([
      'st1',
    ]);
    expect(onCurrentSessionRemoved).toHaveBeenCalledOnce();
  });
});

// 【補足】worktree スナップショット復元の検証。worktree（git の作業ツリー）が削除されたセッションは、開くときに
// スナップショット（tar.gz アーカイブ）から復元し（restoreWorktreeSession）、カタログ再読み込みの後で
// 復元済みクライアントを渡して開く。失敗時やアンマウント時は復元したクライアントを detach して後始末する。
describe('worktree snapshot restore in the session overview', () => {
  const cwd = '/work/secondary';

  // 【補足】worktree が削除済み（worktreeRemoved）のセッション 1 件と復元機能フラグを設定して描画する。
  // cardCanRestore=false ならスナップショットが使えない状態になる。
  function present(cardCanRestore = true): void {
    connectionState.capabilities = {
      ...connectionState.capabilities,
      features: [
        ...(connectionState.capabilities?.features ?? []),
        'session_worktree_restore_v1',
      ],
    };
    sessionsState = {
      sessions: [
        session('removed-session', {
          workspaceCwd: cwd,
          worktree: {
            slug: 'reclaimed',
            path: `${cwd}/.qwen/worktrees/reclaimed`,
            branch: '',
            worktreeRemoved: {
              archiveKey: 'removed-session.1.1.worktree-snapshot.tar.gz',
            },
            canRestore: cardCanRestore,
          },
        }),
      ],
      loading: false,
    };
    render();
  }

  // 【補足】復元ボタンを取得する（存在することも同時に検証する）。
  function restoreButton(): HTMLButtonElement {
    const button = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-restore-worktree]',
    );
    expect(button).not.toBeNull();
    return button!;
  }

  // 【補足】restoreWorktreeSession が返す「復元済みでリプレイ準備完了」のセッションクライアントのモック。
  // detach の呼び出しで後始末を検証する。
  function restoredClient() {
    return {
      sessionId: 'removed-session',
      workspaceCwd: cwd,
      clientId: 'restore-client',
      state: { mode: 'replay-ready' },
      lastEventId: 27,
      eventEpoch: 'epoch-restore',
      replaySnapshot: {
        compactedReplay: [{ id: 1, v: 1, type: 'session_update', data: {} }],
        liveJournal: [{ id: 27, v: 1, type: 'session_update', data: {} }],
      },
      replaySnapshotComplete: true,
      historyHasMore: true,
      historyAnchorRecordId: 'anchor-restore-1',
      replayProjectionWatermark: 17,
      replayDegraded: true,
      restoredArtifacts: [],
      detach: vi.fn(async () => undefined),
    } as unknown as DaemonSessionClient & {
      detach: ReturnType<typeof vi.fn>;
    };
  }

  // 【補足】行またはタイトルのクリックで復元し、カタログの再読み込みが終わってから復元済みクライアントを渡して通常どおり開く（detach はしない）。
  it.each(['row', 'title'] as const)(
    'hands a hydrated restore to an ordinary %s open after catalog reload',
    async (surface) => {
      let finishReload = () => {};
      sessionsReload.mockReturnValueOnce(
        new Promise((resolve) => {
          finishReload = () => resolve(sessionsState.sessions);
        }),
      );
      const restored = restoredClient();
      const restore =
        workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
      present();
      const target =
        surface === 'title'
          ? titleTrigger(rows()[0]!)
          : rows()[0]!.querySelectorAll('td')[2]!;
      await act(async () => {
        click(target);
      });
      expect(restore).toHaveBeenCalledExactlyOnceWith('removed-session', {
        workspaceCwd: cwd,
      });
      expect(sessionsReload).toHaveBeenCalledOnce();
      expect(onOpenSession).not.toHaveBeenCalled();
      await act(async () => {
        finishReload();
      });
      await vi.waitFor(() =>
        expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
          'removed-session',
          cwd,
          undefined,
          restored,
        ),
      );
      expect(restored.detach).not.toHaveBeenCalled();
    },
  );

  // 【補足】カタログの再読み込みが失敗したら、復元済みクライアントを detach し、エラーを表示して開かない。
  it('detaches its restored client when the catalog reload fails', async () => {
    sessionsReload.mockRejectedValueOnce(new Error('catalog unavailable'));
    const restored = restoredClient();
    workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
    present();

    await act(async () => {
      click(rows()[0]!.querySelectorAll('td')[2]!);
    });

    await vi.waitFor(() =>
      expect(container!.textContent).toContain(
        'Snapshot restore failed: catalog unavailable',
      ),
    );
    expect(restored.detach).toHaveBeenCalledOnce();
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  // 【補足】再読み込み中にパネルがアンマウントされたら、開かずに復元済みクライアントを detach する（接続のリーク防止）。
  it('detaches a restored client instead of opening after the panel unmounts', async () => {
    let finishReload = () => {};
    sessionsReload.mockReturnValueOnce(
      new Promise((resolve) => {
        finishReload = () => resolve(sessionsState.sessions);
      }),
    );
    const restored = restoredClient();
    workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
    present();

    await act(async () => {
      click(rows()[0]!.querySelectorAll('td')[2]!);
    });
    expect(sessionsReload).toHaveBeenCalledOnce();
    act(() => root?.unmount());
    root = null;
    await act(async () => finishReload());

    await vi.waitFor(() => expect(restored.detach).toHaveBeenCalledOnce());
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  // 【補足】スナップショットが使えない削除済みセッションは、通常の方法でも開かず、案内を表示する。
  it('does not ordinary-open a removed session whose snapshot is unavailable', () => {
    workspaceClient.workspaceByCwd.mockClear();
    present(false);
    act(() => click(rows()[0]!.querySelectorAll('td')[2]!));
    expect(container!.querySelector('[role="alert"]')?.textContent).toBe(
      'Snapshot is unavailable for this workspace',
    );
    expect(workspaceClient.workspaceByCwd).not.toHaveBeenCalled();
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  // 【補足】復元中はボタンを無効化（aria-busy と「Restoring…」の表示）して重複クリックを防ぎ、完了後に開いてボタンを元に戻す。
  it('disables duplicate clicks while pending and opens the owning session after reload', async () => {
    const restored = restoredClient();
    let finish: () => void = () => {};
    const pending = new Promise<DaemonSessionClient>((resolve) => {
      finish = () => resolve(restored);
    });
    const restore =
      workspaceActions.restoreWorktreeSession.mockReturnValueOnce(pending);
    present();
    const button = restoreButton();
    expect(button.disabled).toBe(false);
    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(
      container!.querySelectorAll('[data-web-shell-session-restore-worktree]'),
    ).toHaveLength(1);
    expect(restore).toHaveBeenCalledOnce();
    expect(restoreButton().disabled).toBe(true);
    expect(restoreButton().getAttribute('aria-busy')).toBe('true');
    expect(container!.textContent).toContain('Restoring…');
    await act(async () => {
      restoreButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(restore).toHaveBeenCalledOnce();
    expect(restore).toHaveBeenCalledWith('removed-session', {
      workspaceCwd: cwd,
    });
    expect(onOpenSession).not.toHaveBeenCalled();

    await act(async () => {
      finish();
      await pending;
    });
    await vi.waitFor(() =>
      expect(onOpenSession).toHaveBeenCalledWith(
        'removed-session',
        cwd,
        undefined,
        restored,
      ),
    );
    expect(restored.detach).not.toHaveBeenCalled();
    expect(sessionsReload).toHaveBeenCalled();
    expect(restoreButton().disabled).toBe(false);
  });

  // 【補足】同じ行の無関係な操作（エクスポート）の実行中は復元ボタンを無効にするが、「復元中」とは表示しない。
  it('does not present an unrelated export as worktree restoration', async () => {
    connectionState.sessionId = 'removed-session';
    connectionState.capabilities = {
      ...connectionState.capabilities,
      features: [
        ...(connectionState.capabilities?.features ?? []),
        'session_export',
      ],
    };
    connectionState.capabilities.workspaces = [
      { id: 'primary', cwd: '/w', primary: true, trusted: true },
      { id: 'secondary', cwd, primary: false, trusted: true },
    ];
    connectionState.capabilities.features?.push('workspace_session_export');
    workspaceClient.workspaceByCwd.mockReturnValue({
      exportSession: workspaceActions.exportSession,
      listWorkspaceSessionsPage: vi.fn(async () => ({ sessions: [] })),
    });
    const exportResult = {
      content: '<html></html>',
      filename: 'session.html',
      mimeType: 'text/html',
      format: 'html' as const,
    };
    let finish: () => void = () => {};
    const pending = new Promise<typeof exportResult>((resolve) => {
      finish = () => resolve(exportResult);
    });
    workspaceActions.exportSession.mockReturnValueOnce(pending);
    present();

    await act(async () => {
      rowActionButton(rows()[0]!, 'Export conversation record').dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });

    expect(workspaceActions.exportSession).toHaveBeenCalledOnce();
    expect(restoreButton().disabled).toBe(true);
    expect(restoreButton().getAttribute('aria-busy')).toBeNull();
    expect(restoreButton().textContent).not.toContain('Restoring…');
    await act(async () => {
      finish();
      await pending;
    });
    await vi.waitFor(() => expect(restoreButton().disabled).toBe(false));
  });

  // 【補足】復元に失敗したらエラーを表示し、開いたとは扱わず、ボタンの実行中状態を解除する。
  it('shows failure without claiming the session opened, and releases busy state', async () => {
    workspaceActions.restoreWorktreeSession.mockRejectedValueOnce(
      new Error('damaged snapshot'),
    );
    present();
    const button = restoreButton();
    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await vi.waitFor(() =>
      expect(container!.textContent).toContain(
        'Snapshot restore failed: damaged snapshot',
      ),
    );
    expect(onOpenSession).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(button.disabled).toBe(false));
  });

  // 【補足】スナップショットが使えない場合はボタンを無効にし、押してもリクエストしない。
  it('keeps an unavailable archive disabled instead of issuing a request', async () => {
    workspaceClient.workspaceByCwd.mockClear();
    present(false);
    const button = restoreButton();
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-label')).toBe(
      'Snapshot is unavailable for this workspace',
    );
    act(() => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(workspaceClient.workspaceByCwd).not.toHaveBeenCalled();
  });

  // 【補足】デーモンの復元機能が無い場合はボタンを無効にし、worktree が削除されていないセッションにはボタン自体を出さない。
  it('does not enable restore without the daemon capability or without a removed state', async () => {
    present();
    connectionState.capabilities = {
      ...connectionState.capabilities,
      features: (connectionState.capabilities?.features ?? []).filter(
        (feature) => feature !== 'session_worktree_restore_v1',
      ),
    };
    rerender({ manageLiveState: true });
    const button = restoreButton();
    expect(button.disabled).toBe(true);

    sessionsState = {
      sessions: [
        session('healthy-session', {
          workspaceCwd: cwd,
          worktree: {
            slug: 'healthy',
            path: `${cwd}/.qwen/worktrees/healthy`,
            branch: '',
          },
        }),
      ],
      loading: false,
    };
    rerender();
    expect(
      container!.querySelector('[data-web-shell-session-restore-worktree]'),
    ).toBeNull();
  });
});
