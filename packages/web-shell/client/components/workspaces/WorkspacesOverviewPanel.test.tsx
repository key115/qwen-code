// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonCapabilities,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import {
  SESSION_LIST_PAGE_SIZE,
  WEB_SHELL_SESSION_SOURCE_TYPE,
} from '../../constants/sessions';
import { WorkspacesOverviewPanel } from './WorkspacesOverviewPanel';

// 【補足】このファイルの役割: ./WorkspacesOverviewPanel.tsx のテスト。
// このパネルは登録済みワークスペースを 1 行ずつ表（DataTable）で一覧し、セッション数・MCP 接続状況・
// Git ブランチ・最終アクティビティと、操作（新規セッション／信頼付与／削除）を提供する（client/App.tsx から開く）。
// 外部依存（daemon-react-sdk のフック、セッションカタログ、MCP 概要フック）はすべてモックに差し替え、
// モジュールレベルの変数（connectionState / workspaceCapabilities / sessionPages / overviews など）を
// テストごとに書き換えて条件を作る。主な検証観点:
// 1. 表示内容（Live ランタイムを除外、件数・MCP・Git・最終活動の書式、不明値は 0 ではなく「—」）。
// 2. 未信頼ワークスペースには一切問い合わせない（セキュリティ境界）。信頼付与の流れとタイムアウト。
// 3. 削除フロー（./useWorkspaceRemoval.ts と共有）、使用中（busy）時の強制削除の可否。
// 4. 新規セッション作成の二重クリック防止、再描画でセルを作り直さないこと（無駄な Git 取得の防止）。

// 【補足】React に act() 対応のテスト環境であることを知らせるフラグ。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// DataTable measures its viewport; jsdom has no ResizeObserver.
// DataTable は表示領域のサイズを測るが、jsdom には ResizeObserver が無いので何もしない空実装を入れておく。
if (!globalThis.ResizeObserver) {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

// 【補足】モックが参照する可変の状態（beforeEach で既定値に戻す）。
// - connectionState: 現在接続中のセッション/ワークスペースと、daemon が広告する機能（features）。
// - workspaceCapabilities: 登録済みワークスペース一覧を含む capabilities（表の行の元データ）。
// - sessionPages: cwd → セッション一覧ページ（セッション数・最終活動の元データ）。
// - sessionQueryOptions / overviewCalls: 各行がどんなクエリ・有効フラグで取得しようとしたかの記録。
// - overviews: cwd → MCP 接続状況の概要。
let connectionState: {
  sessionId?: string;
  workspaceCwd?: string;
  capabilities?: DaemonCapabilities;
};
let workspaceCapabilities: DaemonCapabilities | undefined;
let sessionPages: Record<
  string,
  | {
      sessions: DaemonSessionSummary[];
      truncated?: boolean;
      nextCursor?: string;
    }
  | undefined
>;
let sessionQueryOptions: Array<{
  cwd: string;
  enabled: boolean;
  query: unknown;
}>;
let overviews: Record<string, { mcp?: Record<string, unknown> } | undefined>;
let overviewCalls: Array<{
  cwd: string;
  enabled: boolean;
  items: unknown;
}>;
// 【補足】daemon 操作のモック群。workspaceByCwd(cwd) はワークスペース単位のクライアントを返し、
// その workspaceGit / grantWorkspaceTrust 呼び出しを cwd 付きで記録する（どの cwd に問い合わせたか検証できる）。
const refreshCapabilities = vi.fn();
const invalidateWorkspace = vi.fn();
const workspaceGit = vi.fn();
const grantWorkspaceTrust = vi.fn();
const workspaceByCwd = vi.fn((cwd: string) => ({
  workspaceGit: (options?: unknown) => workspaceGit(cwd, options),
  grantWorkspaceTrust: () => grantWorkspaceTrust(cwd),
}));
const removeWorkspace = vi.fn();
const workspaceClient = { workspaceByCwd };

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => connectionState,
  useWorkspace: () => ({
    client: workspaceClient,
    capabilities: workspaceCapabilities,
    refreshCapabilities,
  }),
  useWorkspaceActions: () => ({ removeWorkspace }),
}));

// 【補足】セッションカタログ（セッション一覧の共有キャッシュ）のフックのモック。呼び出しを記録し、
// enabled:false のときはデータを返さない（本物と同じく取得しない）ようにして、未信頼ワークスペースの扱いを検証できるようにする。
vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogController: () => ({ invalidateWorkspace }),
  useSessionCatalogQuery: (
    _client: unknown,
    query: { workspaceCwd: string },
    options: { enabled?: boolean },
  ) => {
    sessionQueryOptions.push({
      cwd: query.workspaceCwd,
      enabled: options.enabled !== false,
      query,
    });
    const page =
      options.enabled === false ? undefined : sessionPages[query.workspaceCwd];
    return {
      page: page
        ? { sessions: page.sessions, truncated: page.truncated === true }
        : undefined,
      sessions: page?.sessions ?? [],
      truncated: page?.truncated === true,
      nextCursor: page?.nextCursor,
      loading: false,
      stale: false,
      reload: vi.fn(),
    };
  },
}));

// 【補足】MCP 接続状況などの概要を取るフックのモック。同じく呼び出しを記録し、enabled のときだけ overviews を返す。
vi.mock('../sidebar/useWorkspaceOverview', () => ({
  useWorkspaceOverview: (
    _client: unknown,
    cwd: string,
    options: { enabled: boolean; items?: unknown },
  ) => {
    overviewCalls.push({ cwd, enabled: options.enabled, items: options.items });
    return { overview: options.enabled ? overviews[cwd] : undefined };
  },
}));

let root: Root;
let container: HTMLDivElement;

// 【補足】パネルを描画（同じ root で再度呼べば再描画）するヘルパー。必須 props は既定のモックで埋め、
// 必要なものだけ上書きできる（Partial<...> は全プロパティを省略可能にした型）。
async function render(
  props: Partial<Parameters<typeof WorkspacesOverviewPanel>[0]> = {},
): Promise<HTMLDivElement> {
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <WorkspacesOverviewPanel
          onClose={vi.fn()}
          onNewSession={vi.fn().mockResolvedValue(true)}
          {...props}
        />
      </I18nProvider>,
    );
  });
  return container;
}

// 【補足】ランダムな ID のセッション要約を作るヘルパー（実行中・権限待ちなどは overrides で指定）。
function session(
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: `s-${Math.random().toString(36).slice(2)}`,
    ...overrides,
  } as DaemonSessionSummary;
}

// 【補足】指定文字列を含む表の行（tbody tr）を探す。見つからなければ 'row <label>' というメッセージで失敗させる。
function rowByLabel(label: string): HTMLTableRowElement {
  const row = Array.from(container.querySelectorAll('tbody tr')).find((tr) =>
    tr.textContent?.includes(label),
  );
  expect(row, `row ${label}`).toBeDefined();
  return row as HTMLTableRowElement;
}

// 【補足】既定のテストデータ:
// - ワークスペース 4 件: /w（主、信頼済み）、/other（表示名 API、削除可能）、/locked（未信頼）、
//   live:demo（kind:'live' の音声会話用ランタイム。表には出ない想定）。
// - daemon 機能: workspace_runtime_removal（削除可能）。信頼付与（workspace_trust_grant）は既定では無し。
// - /w のセッション: 実行中 1 件（直近更新）＋権限待ち 1 件。MCP は 4 件中 3 接続・1 失敗。
// - Git: どの cwd も main ブランチ、未ステージ変更 2 件。
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  sessionQueryOptions = [];
  overviewCalls = [];
  refreshCapabilities.mockReset().mockResolvedValue(undefined);
  invalidateWorkspace.mockReset();
  grantWorkspaceTrust.mockReset().mockResolvedValue({
    v: 1,
    workspaceCwd: '/locked',
    folderTrustEnabled: true,
    effective: { state: 'trusted', source: 'file' },
    explicitTrustLevel: 'TRUST_FOLDER',
    requiresDaemonRestartForChanges: false,
  });
  removeWorkspace.mockReset().mockResolvedValue({ removed: true });
  workspaceGit.mockReset().mockImplementation((cwd: string) =>
    Promise.resolve({
      v: 2,
      workspaceCwd: cwd,
      branch: 'main',
      staged: 0,
      unstaged: 2,
      untracked: 0,
      conflicted: 0,
    }),
  );
  workspaceByCwd.mockClear();
  connectionState = {
    capabilities: {
      qwenCodeVersion: '1.2.3',
      features: ['workspace_runtime_removal'],
    } as DaemonCapabilities,
  };
  workspaceCapabilities = {
    qwenCodeVersion: '1.2.3',
    features: ['workspace_runtime_removal'],
    workspaces: [
      { id: 'primary', cwd: '/w', primary: true, trusted: true },
      {
        id: 'other',
        cwd: '/other',
        displayName: 'API',
        primary: false,
        trusted: true,
        removable: true,
      },
      {
        id: 'locked',
        cwd: '/locked',
        primary: false,
        trusted: false,
      },
      {
        id: 'live',
        cwd: 'live:demo',
        primary: false,
        trusted: true,
        kind: 'live',
      },
    ],
  } as DaemonCapabilities;
  sessionPages = {
    '/w': {
      sessions: [
        session({
          hasActivePrompt: true,
          updatedAt: new Date().toISOString(),
        }),
        session({ isWaitingForPermission: true }),
      ],
    },
    '/other': { sessions: [] },
  };
  overviews = {
    '/w': {
      mcp: {
        initialized: true,
        configured: 4,
        connected: 3,
        failed: 1,
        disabled: 0,
      },
    },
  };
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

describe('WorkspacesOverviewPanel', () => {
  // 【補足】登録済みワークスペースごとに 1 行（計 3 行）を描画し、Live ランタイムは除外する。
  // 主ワークスペースには primary、表示名がある行はパスも併記、未信頼の行には untrusted の印が付く。
  it('renders one row per registered workspace, skipping live runtimes', async () => {
    await render();
    const rows = container.querySelectorAll('tbody tr');
    expect(rows).toHaveLength(3);
    expect(container.textContent).toContain('3 workspaces');
    const primary = rowByLabel('/w');
    expect(primary.textContent).toContain('primary');
    expect(rowByLabel('API').textContent).toContain('/other');
    expect(rowByLabel('/locked').textContent).toContain('untrusted');
    expect(container.textContent).not.toContain('live:demo');
  });

  // 【補足】主ワークスペース行の各列の書式: 実行中件数・要対応（権限待ち）件数、MCP「接続数/対象数」と失敗数、
  // Git ブランチと変更件数、最終アクティビティ（相対時刻 'just now'）。
  it('shows session counts, MCP health, branch and last activity', async () => {
    await render();
    const primary = rowByLabel('/w');
    expect(primary.textContent).toContain('1 running');
    expect(primary.textContent).toContain('1 need attention');
    expect(primary.textContent).toContain('3/4');
    expect(primary.textContent).toContain('1 failed');
    expect(primary.textContent).toContain('main');
    expect(primary.textContent).toContain('2 changed');
    expect(primary.textContent).toContain('just now');
  });

  // 【補足】ランタイム（daemon の子プロセス）がまだ起動しておらず MCP が未初期化（initialized:false）なら、
  // 「0/0」ではなく不明を表す「—」を表示する。0 と表示すると「MCP サーバーが無い」と誤解させるため。
  it('keeps an uninitialized runtime as unknown, never zero', async () => {
    overviews['/other'] = {
      mcp: {
        initialized: false,
        configured: 0,
        connected: 0,
        failed: 0,
        disabled: 0,
      },
    };
    await render();
    const other = rowByLabel('API');
    // Column order: name, path, sessions, mcp, git, lastActivity, actions.
    // 列の順序: 名前、パス、セッション、MCP、Git、最終アクティビティ、操作（td のインデックスはこの順）。
    const mcpCell = other.querySelectorAll('td')[3];
    expect(mcpCell?.textContent).toBe('—');
    expect(other.textContent).not.toContain('0/0');
  });

  // 【補足】無効化（disabled）された MCP サーバーは分母から除く: 設定 4・無効 2・接続 1 なら「1/2」。
  it('excludes disabled servers from the MCP denominator', async () => {
    overviews['/w'] = {
      mcp: {
        initialized: true,
        configured: 4,
        connected: 1,
        failed: 0,
        disabled: 2,
      },
    };
    await render();
    const mcpCell = rowByLabel('/w').querySelectorAll('td')[3];
    expect(mcpCell?.textContent).toContain('1/2');
  });

  // 【補足】未信頼ワークスペース（/locked）には、セッション一覧・MCP 概要・Git のいずれも問い合わせない
  // （信頼前にそのフォルダの設定や MCP を読み込ませないためのセキュリティ上の要件）。
  // 行は表示するがデータはプレースホルダーで、「新規セッション」ボタンは無効。
  it('never fetches for an untrusted workspace and renders placeholders', async () => {
    await render();
    for (const call of sessionQueryOptions.filter(
      (entry) => entry.cwd === '/locked',
    )) {
      expect(call.enabled).toBe(false);
    }
    for (const call of overviewCalls.filter(
      (entry) => entry.cwd === '/locked',
    )) {
      expect(call.enabled).toBe(false);
    }
    expect(workspaceByCwd).not.toHaveBeenCalledWith('/locked');
    const locked = rowByLabel('/locked');
    const newTask = Array.from(locked.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('New session'),
    );
    expect(newTask?.disabled).toBe(true);
  });

  // 【補足】「信頼する（Trust）」ボタンは daemon が workspace_trust_grant 機能を広告しているときだけ、
  // しかも未信頼の行（/locked）にだけ出る。信頼済みの /w や API 行には出ない。
  it('offers a trust grant only where the daemon advertises it', async () => {
    const trustButtonIn = (row: HTMLTableRowElement) =>
      Array.from(row.querySelectorAll('button')).find((candidate) =>
        candidate.textContent?.includes('Trust'),
      );
    await render();
    expect(trustButtonIn(rowByLabel('/locked'))).toBeUndefined();

    connectionState.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['workspace_runtime_removal', 'workspace_trust_grant'],
    } as DaemonCapabilities;
    await render();
    expect(trustButtonIn(rowByLabel('/locked'))?.textContent).toContain(
      'Trust',
    );
    expect(trustButtonIn(rowByLabel('/w'))).toBeUndefined();
    expect(trustButtonIn(rowByLabel('API'))).toBeUndefined();
  });

  // 【補足】信頼付与の流れ:
  // 1. Trust を押すと grantWorkspaceTrust('/locked') と refreshCapabilities() が呼ばれる。
  // 2. capabilities にまだ反映されていない間は「Trusting」（処理中）表示のまま。
  // 3. capabilities 上で trusted:true になって再描画されると、untrusted の印が消え「新規セッション」が出る。
  it('grants trust for the untrusted workspace and refreshes capabilities', async () => {
    connectionState.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['workspace_runtime_removal', 'workspace_trust_grant'],
    } as DaemonCapabilities;
    await render();

    const trustButton = Array.from(
      rowByLabel('/locked').querySelectorAll('button'),
    ).find((candidate) => candidate.textContent?.includes('Trust'))!;
    await act(async () => {
      trustButton.click();
    });

    expect(grantWorkspaceTrust).toHaveBeenCalledWith('/locked');
    expect(refreshCapabilities).toHaveBeenCalled();

    // The runtime that reports the decision is rebuilt asynchronously, so the
    // row stays pending until the capabilities payload carries the new state.
    //
    // 日本語
    // 判定結果を報告するランタイムは非同期に作り直されるので、capabilities の内容に新しい状態が載るまで
    // 行は処理中（pending）のままになる。
    expect(
      Array.from(rowByLabel('/locked').querySelectorAll('button')).some(
        (candidate) => candidate.textContent?.includes('Trusting'),
      ),
    ).toBe(true);

    workspaceCapabilities = {
      ...workspaceCapabilities!,
      workspaces: (workspaceCapabilities!.workspaces ?? []).map((entry) =>
        entry.cwd === '/locked' ? { ...entry, trusted: true } : entry,
      ),
    };
    await render();

    const refreshed = rowByLabel('/locked');
    expect(refreshed.textContent).not.toContain('untrusted');
    expect(
      Array.from(refreshed.querySelectorAll('button')).some((candidate) =>
        candidate.textContent?.includes('New session'),
      ),
    ).toBe(true);
  });

  // 【補足】capabilities の再取得がずっと失敗して信頼状態が反映されない場合でも、30 秒のタイムアウト
  // （use-workspace-trust-grant.ts の TRUST_APPLY_TIMEOUT_MS）後に「Trusting」を解除し、Trust を再び押せる状態に戻す。
  // 偽タイマーで 31 秒進めて確認する。ボタンが永久に処理中のまま固まるのを防ぐための回帰テスト。
  it('returns the row to a clickable state when the reconcile never lands', async () => {
    vi.useFakeTimers();
    try {
      connectionState.capabilities = {
        qwenCodeVersion: '1.2.3',
        features: ['workspace_runtime_removal', 'workspace_trust_grant'],
      } as DaemonCapabilities;
      await render();
      const buttonWith = (label: string) =>
        Array.from(rowByLabel('/locked').querySelectorAll('button')).find(
          (candidate) => candidate.textContent?.includes(label),
        );

      // Every reconcile attempt fails, so the polled payload never changes.
      // 突き合わせ（reconcile）の試行はすべて失敗するので、ポーリングで得る内容は決して変わらない。
      refreshCapabilities.mockRejectedValue(new Error('offline'));
      await act(async () => {
        buttonWith('Trust')!.click();
      });
      expect(buttonWith('Trusting')).toBeDefined();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000);
      });

      expect(buttonWith('Trusting')).toBeUndefined();
      expect(buttonWith('Trust')).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】各行の「新規セッション」ボタンは、その行のワークスペースの cwd を onNewSession に渡す。
  it('starts a new task in the row workspace', async () => {
    const onNewSession = vi.fn().mockResolvedValue(true);
    await render({ onNewSession });
    const clickNewTask = async (row: HTMLTableRowElement) => {
      const button = Array.from(row.querySelectorAll('button')).find(
        (candidate) => candidate.textContent?.includes('New session'),
      )!;
      await act(async () => {
        button.click();
      });
    };
    await clickNewTask(rowByLabel('/w'));
    expect(onNewSession).toHaveBeenCalledWith('/w');
    await clickNewTask(rowByLabel('API'));
    expect(onNewSession).toHaveBeenCalledWith('/other');
  });

  // 【補足】削除ボタンはサイドバーと同じ条件（removable な行だけ。主ワークスペースや未信頼行には出ない）で表示する。
  // 押すと確認ダイアログが開き、確定で removeWorkspace('other', { force: false }) → セッションカタログの
  // キャッシュ無効化 → capabilities 再取得、という共有の削除フロー（useWorkspaceRemoval）が走る。
  it('offers Remove only where the sidebar row would, and runs the shared flow', async () => {
    await render();
    const removeIn = (row: HTMLTableRowElement) =>
      Array.from(row.querySelectorAll('button')).find(
        (button) => button.getAttribute('aria-label') === 'Remove workspace',
      );
    expect(removeIn(rowByLabel('/w'))).toBeUndefined();
    expect(removeIn(rowByLabel('/locked'))).toBeUndefined();
    const removeButton = removeIn(rowByLabel('API'));
    expect(removeButton).toBeDefined();
    await act(async () => {
      removeButton!.click();
    });
    const confirm = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent === 'Remove workspace',
    );
    expect(confirm).toBeDefined();
    await act(async () => {
      confirm!.click();
    });
    expect(removeWorkspace).toHaveBeenCalledWith('other', { force: false });
    expect(invalidateWorkspace).toHaveBeenCalledWith('/other');
    expect(refreshCapabilities).toHaveBeenCalled();
  });

  // 【補足】削除そのものは成功し、その後の capabilities 再取得だけが失敗した場合は「削除成功」として扱う
  // （onError を呼ばず、ダイアログを閉じる）。再取得の一時的な失敗で「削除に失敗した」と誤報しないため。
  it('treats a capabilities-refresh failure after removal as success', async () => {
    const onError = vi.fn();
    refreshCapabilities.mockRejectedValueOnce(new Error('refresh blip'));
    await render({ onError });
    const removeButton = Array.from(
      rowByLabel('API').querySelectorAll('button'),
    ).find(
      (button) => button.getAttribute('aria-label') === 'Remove workspace',
    )!;
    await act(async () => {
      removeButton.click();
    });
    const confirm = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent === 'Remove workspace',
    )!;
    await act(async () => {
      confirm.click();
    });
    // The daemon confirmed the removal; the refresh failure must not be
    // reported as a removal failure, and the dialog must close.
    // daemon は削除を確認済み。再取得の失敗を削除の失敗として報告してはならず、ダイアログは閉じなければならない。
    expect(removeWorkspace).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(
      Array.from(document.body.querySelectorAll('button')).some(
        (button) => button.textContent === 'Remove workspace',
      ),
    ).toBe(false);
  });

  // 【補足】daemon が workspace_runtime_removal 機能を広告していなければ、どの行にも削除ボタンを出さない。
  it('hides Remove entirely without the daemon feature', async () => {
    connectionState.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: [],
    } as DaemonCapabilities;
    await render();
    expect(
      Array.from(container.querySelectorAll('button')).filter(
        (button) => button.getAttribute('aria-label') === 'Remove workspace',
      ),
    ).toHaveLength(0);
  });

  // 【補足】各行が発行するクエリの形を固定（pin）するテスト。セッションカタログのクエリがサイドバーの
  // useOtherWorkspaceSessions とバイト単位で同一であれば、共有ストアが重複排除して二重取得しない。
  // そのため形が変わったら検知できるよう toEqual で完全一致を見る。MCP 概要は 'mcp' 項目だけ、
  // Git はサイドバーのチップと同じく { wait: true }（詳細な状態を待って取得）で呼ぶ。
  it('pins the per-row catalog query and overview facet shape', async () => {
    await render();
    const call = sessionQueryOptions.find((entry) => entry.cwd === '/other');
    expect(call?.query).toEqual({
      routeKind: 'legacy',
      workspaceCwd: '/other',
      options: {
        pageSize: SESSION_LIST_PAGE_SIZE,
        archiveState: 'active',
        sourceType: WEB_SHELL_SESSION_SOURCE_TYPE,
      },
    });
    for (const entry of overviewCalls) {
      expect(entry.items).toEqual(['mcp']);
    }
    // The branch cell keeps the sidebar chip's enriched-status contract.
    // ブランチのセルは、サイドバーのチップと同じ「詳細状態付き」の取得契約を守る。
    expect(workspaceGit).toHaveBeenCalledWith('/other', { wait: true });
  });

  // 【補足】updatedAt を持たないセッションは createdAt を最終アクティビティとして使う（列 5 = 最終アクティビティ）。
  it('falls back to createdAt for sessions without an updatedAt', async () => {
    sessionPages['/other'] = {
      sessions: [session({ createdAt: new Date().toISOString() })],
    };
    await render();
    const cell = rowByLabel('API').querySelectorAll('td')[5];
    expect(cell?.textContent).toBe('just now');
  });

  // 【補足】次ページ（nextCursor）がある場合、取得済み件数は総数ではなく下限なので「1+」と表示する（列 2 = セッション）。
  it('treats a nextCursor page as a lower bound', async () => {
    sessionPages['/other'] = {
      sessions: [session({})],
      nextCursor: 'page-2',
    };
    await render();
    const cell = rowByLabel('API').querySelectorAll('td')[2];
    expect(cell?.textContent).toContain('1+');
  });

  // 【補足】カーソルが無くても、daemon 側の走査上限で打ち切られた（truncated）なら同様に「1+」と表示する。
  it('treats a capped scan without a cursor as a lower bound too', async () => {
    sessionPages['/other'] = {
      sessions: [session({})],
      truncated: true,
    };
    await render();
    const cell = rowByLabel('API').querySelectorAll('td')[2];
    expect(cell?.textContent).toContain('1+');
  });

  // 【補足】新規セッション作成中（onNewSession の Promise が未解決）は、同じ行のボタンも他の行のボタンも無効になり、
  // 押しても onNewSession は 1 回しか呼ばれない。作成が終わるとボタンは再び有効になる。
  it('ignores a second New task click while one is creating', async () => {
    let resolveCreate: (value: boolean) => void = () => {};
    const onNewSession = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    await render({ onNewSession });
    // The columns rebuild on state changes and remount the cell, so the
    // button node must be re-queried after every click.
    // 状態が変わると列定義が作り直されセルが再マウントされるので、クリックのたびにボタン要素を探し直す必要がある。
    const newTaskButton = () =>
      Array.from(rowByLabel('API').querySelectorAll('button')).find(
        (candidate) => candidate.textContent?.includes('New session'),
      )!;
    await act(async () => {
      newTaskButton().click();
    });
    expect(newTaskButton().disabled).toBe(true);
    await act(async () => {
      newTaskButton().click();
    });
    expect(onNewSession).toHaveBeenCalledTimes(1);
    // The guard is global, not per-row: a second draft must not start from
    // another workspace while this one is still creating.
    // この抑止は行ごとではなく全体に効く: 作成中は別のワークスペースから 2 つ目の下書きを始めてはならない。
    const otherRowButton = Array.from(
      rowByLabel('/w').querySelectorAll('button'),
    ).find((candidate) => candidate.textContent?.includes('New session'))!;
    expect(otherRowButton.disabled).toBe(true);
    await act(async () => {
      otherRowButton.click();
    });
    expect(onNewSession).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveCreate(true);
      await Promise.resolve();
    });
    expect(newTaskButton().disabled).toBe(false);
  });

  // 【補足】今開いているセッション（s-live）が属するワークスペース（/other）を削除しようとして、daemon が
  // 409 workspace_busy（使用中）を返した場合: ダイアログは使用中表示のまま、強制削除ボタンは無効になる。
  // 自分が使っているワークスペースを強制削除して作業中のセッションを壊さないため。
  it('blocks the forced removal of the active session workspace', async () => {
    connectionState.sessionId = 's-live';
    connectionState.workspaceCwd = '/other';
    removeWorkspace.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          code: 'workspace_busy',
          activity: {
            sessions: 1,
            activePrompts: 1,
            pendingSessionStarts: 0,
            acpConnections: 1,
            memoryTasks: 0,
            channelWorkers: 0,
          },
        },
        'busy',
      ),
    );
    await render();
    const removeButton = Array.from(
      rowByLabel('API').querySelectorAll('button'),
    ).find(
      (button) => button.getAttribute('aria-label') === 'Remove workspace',
    )!;
    await act(async () => {
      removeButton.click();
    });
    const confirm = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent === 'Remove workspace',
    )!;
    await act(async () => {
      confirm.click();
    });
    expect(removeWorkspace).toHaveBeenCalledTimes(1);
    // The dialog stays open in the busy state with the force action
    // disabled for the workspace the active session lives in.
    // ダイアログは使用中（busy）の状態で開いたままで、アクティブなセッションがいるワークスペースに対しては強制操作が無効になる。
    expect(confirm.disabled).toBe(true);
    // A stale or programmatic invocation must be refused by the hook's
    // blockForce wiring too, not only by the disabled attribute: invoke
    // the button's handler directly, as a stale reference would.
    //
    // 日本語
    // 古い参照やプログラムからの呼び出しも、disabled 属性だけでなくフックの blockForce の配線で拒否されなければならない:
    // 古い参照がするのと同じように、ボタンのハンドラーを直接呼び出す。
    // 【補足】React は DOM 要素に `__reactProps$<乱数>` という内部プロパティで props を保持している。
    // それを探して onClick を直接呼ぶことで、disabled を迂回した呼び出しを再現している（テスト専用の手法）。
    const propsKey = Object.keys(confirm).find((key) =>
      key.startsWith('__reactProps'),
    )!;
    const props = (confirm as unknown as Record<string, unknown>)[propsKey] as {
      onClick: () => void;
    };
    await act(async () => {
      props.onClick();
      await Promise.resolve();
    });
    expect(removeWorkspace).toHaveBeenCalledTimes(1);
  });

  // 【補足】上の対になるケース: 使用中（busy）でも、今開いているセッションは別のワークスペース（/w）にあるなら
  // 強制削除ボタンは有効で、押すと removeWorkspace('other', { force: true }) が送られる。
  it('allows the forced removal when the active session lives elsewhere', async () => {
    connectionState.sessionId = 's-live';
    connectionState.workspaceCwd = '/w';
    removeWorkspace
      .mockRejectedValueOnce(
        new DaemonHttpError(
          409,
          {
            code: 'workspace_busy',
            activity: {
              sessions: 1,
              activePrompts: 0,
              pendingSessionStarts: 0,
              acpConnections: 1,
              memoryTasks: 0,
              channelWorkers: 0,
            },
          },
          'busy',
        ),
      )
      .mockResolvedValueOnce({ removed: true });
    await render();
    const removeButton = Array.from(
      rowByLabel('API').querySelectorAll('button'),
    ).find(
      (button) => button.getAttribute('aria-label') === 'Remove workspace',
    )!;
    await act(async () => {
      removeButton.click();
    });
    const confirm = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent === 'Remove workspace',
    )!;
    await act(async () => {
      confirm.click();
    });
    // Busy, but the active session is in another workspace: force stays
    // available and goes out with force: true.
    // 使用中だが、アクティブなセッションは別のワークスペースにある: 強制操作は有効のままで、force: true で送信される。
    expect(confirm.disabled).toBe(false);
    await act(async () => {
      confirm.click();
    });
    expect(removeWorkspace).toHaveBeenLastCalledWith('other', { force: true });
  });

  // 【補足】同じ props で再描画してもセルが再マウントされない（＝Git 状態の再取得が走らない）ことを確認する。
  // 列定義の useMemo の依存が不安定だと、再描画のたびに全行で Git 取得が発生し daemon に負荷がかかる。
  it('keeps row cells mounted across re-renders', async () => {
    const onNewSession = vi.fn().mockResolvedValue(true);
    const onError = vi.fn();
    await render({ onNewSession, onError });
    workspaceGit.mockClear();
    // Same prop identities: only internal hook objects change. A columns
    // rebuild would remount every cell and re-fire the git fetches.
    // props の参照は同じで、変わるのはフック内部のオブジェクトだけ。列定義が作り直されると全セルが再マウントされ、Git 取得が再発火してしまう。
    await render({ onNewSession, onError });
    expect(workspaceGit).not.toHaveBeenCalled();
  });

  // 【補足】「ワークスペースを追加」ボタンは onAddWorkspace が渡されたときだけ表示し、押すとそれを呼ぶ。
  it('shows the Add workspace action only when wired', async () => {
    const onAddWorkspace = vi.fn();
    await render({ onAddWorkspace });
    const add = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Add workspace'),
    );
    expect(add).toBeDefined();
    await act(async () => {
      add!.click();
    });
    expect(onAddWorkspace).toHaveBeenCalled();
    await render({ onAddWorkspace: undefined });
    expect(
      Array.from(container.querySelectorAll('button')).some((button) =>
        button.textContent?.includes('Add workspace'),
      ),
    ).toBe(false);
  });
});
