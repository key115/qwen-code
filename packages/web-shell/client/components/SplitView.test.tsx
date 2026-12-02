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
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { MAX_SPLIT_PANES } from '../utils/splitUrl';

// 【補足】このファイルの役割: SplitView.tsx（複数セッションを横並びに表示する分割ビュー）の単体テスト。
// 各ペインの中身 ChatPane と、daemon-react-sdk のフック、セッション一覧取得フック
// （useScopedSessions / useOtherWorkspaceSessions）をすべてモックし、SplitView 自身の責務を検証する:
// - ペインの追加（セッション選択ピッカー）・削除・最大化・承認待ちペインへの移動
// - アーカイブ/削除されたセッションのペインの自動削除（prune）が「一覧が確実に完全なとき」や
//   「デーモンへの個別確認で不在が確定したとき」だけ起きること
// - 複数ワークスペース構成で各ペインを正しいワークスペースに接続すること
// - ChatPane へ渡す props（モデル管理・スラッシュコマンド・音声入力用の情報など）の受け渡し
// モックはモジュールスコープの変数（connectionState, sessionsState など）を読むので、
// テストはそれらを書き換えてから描画・再描画して状況を再現する。

// 【補足】React に act() 対応のテスト環境であることを知らせるグローバルフラグ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/* eslint-disable @typescript-eslint/no-explicit-any */
let connectionState: any;
let sessionsState: any[];
// Sessions per secondary workspace cwd, keyed by cwd — drives the
// workspace-locked branch of the mocked `useScopedSessions`.
// （副ワークスペースの cwd ごとのセッション一覧。cwd をキーとする。モック化した
// `useScopedSessions` のうち、ワークスペースを固定した分岐の結果を決める。）
// 【補足】上 2 つ: connectionState=useConnection() が返す主接続の状態、sessionsState=主ワークスペースの
// セッション一覧（useSessions / useScopedSessions のモックが読む）。
let otherWorkspaceSessions: Record<string, any[]>;
// Stable client object (assigned once per test) so the prune effect, which
// depends on its identity, doesn't re-fire on every render.
// （テストごとに 1 回だけ代入する安定したクライアントオブジェクト。prune 用の effect は
// このオブジェクトの同一性に依存しているので、描画のたびに再実行されないようにする。）
let workspaceClient: {
  getStandaloneSession: ReturnType<typeof vi.fn>;
};
// Stable across renders (assigned once per test) so SplitView's reload effects,
// which depend on `reload`'s identity, don't re-fire on every render.
// （描画をまたいで安定（テストごとに 1 回だけ代入）。SplitView の再読み込み用 effect は
// `reload` の同一性に依存しているので、描画のたびに再実行されないようにする。）
let reloadMock: ReturnType<typeof vi.fn>;
// 【補足】承認待ち（ツール実行の許可待ち）状態にしたいセッション ID の集合。モックの ChatPane が読む。
let waitingSessions: Set<string>;
// Session ids whose pane provider is parked on the terminal session_archived
// answer (409) — drives the mocked `useSession` per pane.
// （ペインのプロバイダーが終端的な session_archived 応答（409）で止まっているセッション ID の集合。
// ペインごとにモック化した `useSession` の結果を決める。）
let terminalArchived: Set<string>;
const scrollPaneIntoView = vi.fn();
const confirmApproval = vi.fn();
// 【補足】モックの DaemonSessionProvider が、その配下（モックの ChatPane / useSession）へ
// 「このペインのセッション ID」を伝えるためのテスト専用 Context。
const PaneSessionContext = React.createContext<string | undefined>(undefined);

// 【補足】daemon-react-sdk のモック。DaemonSessionProvider は受け取った props を data-* 属性として
// 書き出す div になり、テストからセッション ID・clientId・ワークスペース・SSE 再起動設定を検査できる。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: (props: any) => (
    <PaneSessionContext.Provider value={props.sessionId}>
      <div
        data-session={props.sessionId}
        data-clientid={props.clientId}
        data-workspace={props.workspaceCwd}
        data-restart-sse={props.restartEventStreamOnPrompt ? 'true' : 'false'}
      >
        {props.children}
      </div>
    </PaneSessionContext.Provider>
  ),
  useConnection: () => connectionState,
  // `client` is a stable object; `capabilities` mirrors the connection so a test
  // that sets `capabilities.workspaces` drives both the picker labels and the
  // other-workspace fan-out from one place.
  //
  // 日本語
  // `client` は安定したオブジェクト。`capabilities` は接続状態をそのまま映すので、
  // `capabilities.workspaces` を設定したテストは、ピッカーのラベルと他ワークスペースへの
  // 一括問い合わせ（fan-out）の両方を 1 か所から制御できる。
  useWorkspace: () => ({
    client: workspaceClient,
    capabilities: connectionState.capabilities,
    workspaceCwd: connectionState.workspaceCwd,
  }),
  // Per-pane connection state (each pane's DaemonSessionProvider). A test can
  // park a pane on the daemon's terminal session_archived answer (409): add
  // the id to `terminalArchived` and re-render. The parked shape is the one
  // the real provider emits (pinned in DaemonSessionProvider.test.tsx).
  //
  // 日本語
  // ペインごとの接続状態（各ペインの DaemonSessionProvider）。テストはペインを、デーモンの終端的な
  // session_archived 応答（409）で止まった状態にできる: ID を `terminalArchived` に加えて再描画する。
  // その停止状態の形は本物のプロバイダーが出すもの（DaemonSessionProvider.test.tsx で固定済み）と同じ。
  useSession: () => {
    const sessionId = React.useContext(PaneSessionContext);
    const archived = sessionId !== undefined && terminalArchived.has(sessionId);
    return {
      connection: archived
        ? {
            status: 'disconnected',
            sessionId: undefined,
            error: `Session "${sessionId}" is archived. Unarchive it before loading.`,
            errorStatus: 409,
            sessionArchived: true,
          }
        : { status: 'connected', sessionId, error: undefined },
    };
  },
  // Stateful, like the real hook: reload() re-renders with the CURRENT module
  // store. This lets a test prove the picker renders sessions that appeared
  // only after the reload — not merely that reload() was called.
  //
  // 日本語
  // 本物のフックと同様に状態を持つ: reload() はその時点のモジュール内ストアで再描画する。
  // これにより「reload() が呼ばれた」だけでなく、「再読み込み後に初めて現れたセッションを
  // ピッカーが表示する」ことまでテストで証明できる。
  useSessions: () => {
    const [sessions, setSessions] = React.useState<any[]>(() => sessionsState);
    const reload = React.useCallback(async () => {
      reloadMock();
      setSessions([...sessionsState]);
      return sessionsState;
    }, []);
    return { sessions, reload };
  },
}));

// Catalog-store push simulator: once the primary list has settled, a test can
// push an updated page (the daemon invalidation after an archive/delete) and
// every mounted hook re-renders with it.
//
// 日本語
// カタログストアからのプッシュを模擬する仕組み。主ワークスペースの一覧が確定した後、テストは
// 更新後のページ（アーカイブ/削除後のデーモンによる無効化通知）をプッシュでき、マウント中の
// フックはすべてそれで再描画される。
let pushSettledPrimarySessions: ((next: any[]) => void) | undefined;
// Page-completeness markers the settle page reports. The mock returns these
// straight through (undefined by default = a complete page), so a test can
// mark the settled page truncated / cursor-pending / merge-degraded and prove
// the prune guard waits for a complete page.
//
// 日本語
// 確定したページが報告する「ページの完全性」の目印。モックはこれをそのまま返す（既定は undefined
// ＝完全なページ）。テストは確定ページを「切り詰め（truncated）」「続きのカーソルあり」
// 「ライブ情報との統合に失敗」としてマークでき、prune のガードが完全なページを待つことを証明できる。
let primaryPageMeta: {
  truncated?: boolean;
  nextCursor?: string;
  liveMergeFailed?: boolean;
  stale?: boolean;
  error?: unknown;
} = {};

// 【補足】useScopedSessions（ワークスペース単位のセッション一覧取得）のモック。最初の取得が
// 1 マイクロタスク後に「確定（settled）」し、そこで初めて data が返る点を本物と合わせている。
// workspaceCwd が指定されれば副ワークスペースの一覧、無ければ主ワークスペースの一覧を返す。
vi.mock('../hooks/useScopedSessions', () => ({
  useScopedSessions: (workspaceCwd: string | undefined) => {
    const [settled, setSettled] = React.useState(false);
    const [sessions, setSessions] = React.useState<any[]>(() =>
      workspaceCwd ? [] : sessionsState,
    );
    React.useEffect(() => {
      // Mirror the catalog store: the page (and thus `data`) exists only once
      // the first fetch has settled — that is the readiness signal the prune
      // effect waits for.
      //
      // 日本語
      // カタログストアと同じ振る舞いにする: ページ（したがって `data`）は最初の取得が確定して
      // 初めて存在する。それが、prune 用 effect が待つ「準備完了」の合図である。
      let cancelled = false;
      void Promise.resolve().then(() => {
        if (cancelled) return;
        if (workspaceCwd) {
          setSessions([...(otherWorkspaceSessions[workspaceCwd] ?? [])]);
        }
        setSettled(true);
        if (!workspaceCwd) {
          pushSettledPrimarySessions = (next: any[]) => {
            sessionsState = next;
            setSessions([...next]);
          };
        }
      });
      return () => {
        cancelled = true;
      };
    }, [workspaceCwd]);
    const reload = React.useCallback(async () => {
      reloadMock();
      const next = workspaceCwd
        ? (otherWorkspaceSessions[workspaceCwd] ?? [])
        : sessionsState;
      setSessions([...next]);
      return next;
    }, [workspaceCwd]);
    return {
      sessions,
      reload,
      data: settled ? sessions : undefined,
      // Completeness markers (undefined by default = a complete page).
      // （完全性の目印。既定は undefined ＝完全なページ。）
      nextCursor: primaryPageMeta.nextCursor,
      liveMergeFailed: primaryPageMeta.liveMergeFailed,
      truncated: primaryPageMeta.truncated,
      // A page retained after a failed refresh is not a fresh answer.
      // （更新に失敗した後に保持されているページは、最新の回答ではない。）
      stale: primaryPageMeta.stale,
      error: primaryPageMeta.error,
    };
  },
}));

// The other-workspace fan-out, mocked as a stateful seam: SplitView-level
// cases drive what the fan-out reports (queried / not-ready cwds) instead of
// the real catalog store — which page state makes a cwd not-ready is pinned
// in the hook's own suite against the real store.
//
// 日本語
// 他ワークスペースへの一括問い合わせ（fan-out）を、状態を持つ差し替え口（seam）としてモック化する。
// SplitView レベルのテストは、本物のカタログストアの代わりに fan-out の報告内容（問い合わせ済みの
// cwd / 未準備の cwd）を直接制御する。どのページ状態で cwd が未準備になるかは、フック自身の
// テストで本物のストアに対して固定済み。
// 【補足】forceOtherWorkspace はモックフックを強制再描画する関数、reloadOtherMock は reload 呼び出しの記録。
let otherWorkspaceState: {
  sessions: Record<string, any[]>;
  loading: boolean;
  queriedCwds: string[];
  notReadyCwds: string[];
} = {
  sessions: {},
  loading: false,
  queriedCwds: [],
  notReadyCwds: [],
};
let forceOtherWorkspace: (() => void) | undefined;
let reloadOtherMock: ReturnType<typeof vi.fn>;

vi.mock('../hooks/useOtherWorkspaceSessions', () => ({
  useOtherWorkspaceSessions: (enabled = true) => {
    const [, force] = React.useReducer((n: number) => n + 1, 0);
    forceOtherWorkspace = force;
    const reload = React.useCallback(async () => {
      reloadOtherMock();
    }, []);
    // Stable while the test leaves `sessions` alone, like the real hook's
    // memoized list; replacing it (setOtherWorkspace) yields a new identity.
    // （本物のフックのメモ化された一覧と同様、テストが `sessions` に触れない限り安定している。
    // 置き換える（setOtherWorkspace）と新しい同一性になる。）
    const sessions = React.useMemo(
      () => (enabled ? Object.values(otherWorkspaceState.sessions).flat() : []),
      // eslint-disable-next-line react-hooks/exhaustive-deps -- module test state: replacing `sessions` is the change signal
      [enabled, otherWorkspaceState.sessions],
    );
    if (!enabled) {
      // A disabled fan-out certifies nothing about the other workspaces.
      // （無効化された fan-out は、他ワークスペースについて何も保証しない。）
      return {
        sessions,
        loading: false,
        queriedCwds: [],
        notReadyCwds: [],
        reload,
      };
    }
    return {
      sessions,
      loading: otherWorkspaceState.loading,
      queriedCwds: otherWorkspaceState.queriedCwds,
      notReadyCwds: otherWorkspaceState.notReadyCwds,
      reload,
    };
  },
}));

// 【補足】fan-out の報告内容を部分的に書き換え、モックフックを再描画させるヘルパー。
function setOtherWorkspace(partial: Partial<typeof otherWorkspaceState>): void {
  Object.assign(otherWorkspaceState, partial);
  act(() => forceOtherWorkspace?.());
}

// 【補足】ChatPane のモック。受け取った props の有無や値を data-* 属性に書き出して検査可能にし、
// waitingSessions に含まれるセッションなら承認ボタンを出して onApprovalChange で承認待ちを親に通知する。
// ヘッダー操作（目標・最大化・閉じる）は props にコールバックがあればボタンとして出す。
vi.mock('./ChatPane', () => ({
  ChatPane: (props: any) => {
    const sessionId = React.useContext(PaneSessionContext);
    const pending = !!sessionId && waitingSessions.has(sessionId);
    const { onApprovalChange } = props;
    React.useEffect(() => {
      if (!sessionId) return;
      onApprovalChange?.(sessionId, pending);
      return () => onApprovalChange?.(sessionId, false);
    }, [sessionId, pending, onApprovalChange]);
    // Let a test force a render crash to exercise the per-pane ErrorBoundary.
    // （テストが描画時のクラッシュを起こせるようにし、ペインごとの ErrorBoundary を検証する。）
    if (props.title === 'BOOM') throw new Error('pane exploded');
    return (
      <div
        data-testid="chat-pane"
        data-plan-visible={String(props.planControlVisible)}
        data-model-management={JSON.stringify(props.modelManagement)}
        data-pane-workspace={props.workspaceCwd}
        data-session-details={
          props.showSessionDetails !== false
            ? props.sessionSummary?.sessionId
            : undefined
        }
        data-execution-worktree={props.sessionSummary?.worktree?.path}
        data-maximized={props.isMaximized ? 'true' : 'false'}
        data-pane-active={props.isActive ? '' : undefined}
        data-slash-handler={props.onSlashCommand ? 'true' : 'false'}
        data-context-controls={
          props.registerContextUsageControls ? 'true' : 'false'
        }
        data-open-context-usage={props.onOpenContextUsage ? 'true' : 'false'}
        data-before-context-compress={
          props.onBeforeContextCompress ? 'true' : 'false'
        }
        data-hidden={props.hidden ? 'true' : 'false'}
        data-open-goals={props.onOpenGoals ? 'true' : 'false'}
        data-report-catalog-turn-completion={
          props.reportCatalogTurnCompletion ? 'true' : 'false'
        }
        data-voice-user-revision={String(props.voiceUserRevision ?? 0)}
        data-voice-workspace-count={String(props.voiceWorkspaces?.length ?? 0)}
      >
        <span data-testid="pane-title">{props.title}</span>
        <input aria-label={`Draft ${props.title}`} />
        {pending && (
          <div data-testid="pane-approval">
            <button tabIndex={0} onClick={confirmApproval}>
              Approve
            </button>
          </div>
        )}
        {props.renderHeaderActions && (
          <span data-testid="pane-header-slot">
            {props.renderHeaderActions({
              sessionId: 'from-props',
              workspaceCwd: props.workspaceCwd,
            })}
          </span>
        )}
        {props.onOpenGoals && (
          <button data-testid="pane-open-goals" onClick={props.onOpenGoals}>
            goals
          </button>
        )}
        {props.onToggleMaximize && (
          <button data-testid="pane-maximize" onClick={props.onToggleMaximize}>
            max
          </button>
        )}
        {props.onClose && (
          <button data-testid="pane-close" onClick={props.onClose}>
            x
          </button>
        )}
      </div>
    );
  },
}));

// 【補足】上記の vi.mock を適用した状態で読み込むため、トップレベル await の動的 import を使う。
const { SplitView } = await import('./SplitView');

let root: Root | null = null;
let container: HTMLDivElement | null = null;

// 【補足】各テストの初期状態: 主ワークスペース /w に s1〜s4 の 4 セッションがあり、主接続は s3。
// scrollIntoView は jsdom に無いので spy に差し替える。getStandaloneSession は既定で 404
// （＝不在確定で prune される）を返す。
beforeEach(() => {
  waitingSessions = new Set();
  confirmApproval.mockClear();
  scrollPaneIntoView.mockClear();
  Element.prototype.scrollIntoView = scrollPaneIntoView;
  connectionState = {
    sessionId: 's3',
    capabilities: { features: [] },
    workspaceCwd: '/w',
  };
  sessionsState = [
    { sessionId: 's1', workspaceCwd: '/w', displayName: 'One' },
    { sessionId: 's2', workspaceCwd: '/w', displayName: 'Two' },
    { sessionId: 's3', workspaceCwd: '/w', displayName: 'Three' },
    { sessionId: 's4', workspaceCwd: '/w', displayName: 'Four' },
  ];
  otherWorkspaceSessions = {};
  otherWorkspaceState = {
    sessions: {},
    loading: false,
    queriedCwds: [],
    notReadyCwds: [],
  };
  terminalArchived = new Set();
  primaryPageMeta = {};
  workspaceClient = {
    // A workspace session id is not a standalone session: the prune probe
    // gets a not-found and the pane is pruned (override per test otherwise).
    // （ワークスペースのセッション ID はスタンドアロンセッションではない。prune の確認は not-found を受け取り、
    // ペインは削除される（そうしたくなければテストごとに上書きする）。）
    getStandaloneSession: vi.fn(async () => {
      throw new DaemonHttpError(
        404,
        {
          error: 'standalone session not found',
          code: 'standalone_session_not_found',
        },
        'standalone session not found',
      );
    }),
  };
  pushSettledPrimarySessions = undefined;
  reloadMock = vi.fn();
  reloadOtherMock = vi.fn();
});

// Flush the other-workspace hook's async fan-out (Promise.allSettled + the
// effect's `.then` setState). Three ticks so the state update lands in `act`.
// （他ワークスペース用フックの非同期 fan-out（Promise.allSettled と effect 内の `.then` での setState）を
// 流し切る。状態更新が `act` の中で反映されるよう、マイクロタスクを 3 回進める。）
async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

// Push an updated settled primary list (the daemon catalog invalidation after
// an archive/delete) and let the reconcile effect react to it.
// （更新後の確定済み主一覧（アーカイブ/削除後のデーモンのカタログ無効化）をプッシュし、
// 突き合わせ（reconcile）用の effect に反応させる。）
async function pushCatalog(next: any[]): Promise<void> {
  await act(async () => {
    pushSettledPrimarySessions?.(next);
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

// 【補足】SplitView を新しいコンテナに描画する（render）／同じルートに props を変えて再描画する（rerender）。
function render(props: Record<string, unknown> = {}): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <I18nProvider language="en">
        <SplitView onExit={() => {}} {...props} />
      </I18nProvider>,
    ),
  );
}

function rerender(props: Record<string, unknown> = {}): void {
  act(() =>
    root!.render(
      <I18nProvider language="en">
        <SplitView onExit={() => {}} {...props} />
      </I18nProvider>,
    ),
  );
}

// 【補足】以下は DOM から状態を読み取る小さなヘルパー群（ペイン一覧・タイトル・セッション詳細・
// ピッカーの選択肢）と、ペイン追加ピッカーを開く操作。
function panes(): HTMLElement[] {
  return Array.from(container!.querySelectorAll('[data-testid="chat-pane"]'));
}
function titles(): string[] {
  return Array.from(
    container!.querySelectorAll('[data-testid="pane-title"]'),
  ).map((el) => el.textContent ?? '');
}
function sessionDetails(): string[] {
  return Array.from(
    container!.querySelectorAll('[data-testid="chat-pane"]'),
  ).map((el) => el.getAttribute('data-session-details') ?? '(none)');
}
function pickerOptions(): string[] {
  return Array.from(container!.querySelectorAll('[role="option"] button')).map(
    (el) => (el.textContent ?? '').trim(),
  );
}
function openPicker(): void {
  const addButton = container!.querySelector(
    'button[aria-haspopup="listbox"]',
  ) as HTMLButtonElement;
  act(() =>
    addButton.dispatchEvent(new MouseEvent('click', { bubbles: true })),
  );
}

// 【補足】SplitView の主要な振る舞いのテスト群。
describe('SplitView', () => {
  // 【補足】表示中ペインのワークスペース（重複なし）を onPaneWorkspacesChange で親へ報告し、
  // アンマウント時に空配列で報告を取り消すこと（一覧にあるが表示していない /unused は含めない）。
  it('reports unique resolved workspaces for mounted panes and clears them on unmount', () => {
    sessionsState = [
      { sessionId: 's1', workspaceCwd: '/w', displayName: 'One' },
      { sessionId: 's2', workspaceCwd: '/other', displayName: 'Two' },
      { sessionId: 's3', workspaceCwd: '/w', displayName: 'Three' },
      { sessionId: 's4', workspaceCwd: '/unused', displayName: 'Four' },
    ];
    const onPaneWorkspacesChange = vi.fn();
    render({ sessionIds: ['s1', 's2', 's3'], onPaneWorkspacesChange });

    expect(onPaneWorkspacesChange).toHaveBeenLastCalledWith(['/w', '/other']);

    act(() => root?.unmount());
    root = null;
    expect(onPaneWorkspacesChange).toHaveBeenLastCalledWith([]);
  });

  // 【補足】ホストから渡されたモデル管理ポリシー（追加/削除の可否）が全ペインの ChatPane に渡ること。
  it('forwards model management policy to every pane', () => {
    const modelManagement = { allowAdd: false, allowDelete: true };
    render({ sessionIds: ['s1', 's2'], modelManagement });
    const panes = container!.querySelectorAll('[data-testid="chat-pane"]');
    expect(panes).toHaveLength(2);
    for (const pane of panes) {
      expect(pane.getAttribute('data-model-management')).toBe(
        JSON.stringify(modelManagement),
      );
    }
  });

  // 【補足】制御モード（親が sessionIds を state で持つ）でピッカーからペインを追加したとき、
  // 入力欄の autofocus に頼らずとも新しいペインがアクティブになること。
  it('keeps a newly added controlled pane active without relying on composer autofocus', () => {
    function ControlledSplit() {
      const [ids, setIds] = React.useState(['s1', 's2']);
      return (
        <SplitView sessionIds={ids} onPanesChange={setIds} onExit={() => {}} />
      );
    }
    render();
    act(() =>
      root!.render(
        <I18nProvider language="en">
          <ControlledSplit />
        </I18nProvider>,
      ),
    );
    openPicker();
    const third = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('[role="option"] button'),
    ).find((button) => button.textContent === 'Three')!;
    act(() => third.click());
    expect(titles()).toEqual(['One', 'Two', 'Three']);
    expect(panes()[2].hasAttribute('data-pane-active')).toBe(true);
  });

  // 【補足】アクティブペインはクリック（pointerdown）やフォーカスで切り替わるが、
  // マウスが乗っただけ（pointerover）では切り替わらないこと。
  it('tracks pointer and keyboard activity without activating a hovered pane', () => {
    render({ sessionIds: ['s1', 's2'] });
    expect(panes()[0].hasAttribute('data-pane-active')).toBe(true);
    act(() =>
      panes()[1].dispatchEvent(new Event('pointerover', { bubbles: true })),
    );
    expect(panes()[0].hasAttribute('data-pane-active')).toBe(true);
    act(() =>
      panes()[1].dispatchEvent(new Event('pointerdown', { bubbles: true })),
    );
    expect(panes()[1].hasAttribute('data-pane-active')).toBe(true);
    act(() => panes()[0].querySelector('input')!.focus());
    expect(panes()[0].hasAttribute('data-pane-active')).toBe(true);
    expect(panes()[1].hasAttribute('data-pane-active')).toBe(false);
  });

  // 【補足】最大化で他ペインが隠れている状態で「N 件が入力待ち」ボタンを押すと、承認待ちペインを順に
  // 最大化・フォーカス・スクロールしていくこと。フォーカスは承認ボタンではなくペイン外枠に置き
  // （誤って承認しないため）、隠れたペインの入力中の下書きも DOM ごと保持されること。
  // aria-label と role=status のライブリージョンの文言も確認する。
  it('cycles hidden pending panes, focuses outside approvals and preserves drafts without confirming', () => {
    waitingSessions = new Set(['s2', 's3']);
    render({ sessionIds: ['s1', 's2', 's3'] });
    const draft = panes()[0].querySelector('input')!;
    draft.value = 'keep this draft';
    act(() =>
      panes()[0]
        .querySelector<HTMLButtonElement>('[data-testid="pane-maximize"]')!
        .click(),
    );
    const pendingButton = container!.querySelector<HTMLButtonElement>(
      '[title="Go to the next session awaiting input"]',
    )!;
    expect(pendingButton.textContent).toBe('2 awaiting input');
    expect(pendingButton.getAttribute('aria-label')).toBe(
      '2 awaiting input — Go to the next session awaiting input',
    );
    expect(pendingButton.getAttribute('aria-label')).toContain(
      pendingButton.textContent,
    );
    expect(container!.querySelector('[role="status"]')?.textContent).toBe(
      '2 awaiting input',
    );
    act(() => pendingButton.click());
    expect(panes()[1].getAttribute('data-maximized')).toBe('true');
    expect(document.activeElement).toBe(
      panes()[1].closest('[data-pane-session-id]'),
    );
    act(() => pendingButton.click());
    expect(panes()[2].getAttribute('data-maximized')).toBe('true');
    expect(document.activeElement).toBe(
      panes()[2].closest('[data-pane-session-id]'),
    );
    expect(confirmApproval).not.toHaveBeenCalled();
    expect(scrollPaneIntoView).toHaveBeenCalledTimes(2);
    expect(panes()[0].querySelector('input')).toBe(draft);
    expect(draft.value).toBe('keep this draft');
  });

  // 【補足】承認待ちでない中央のペインにいるとき、次の承認待ちへの移動が「前方（右）→先頭へ戻る」の順で
  // 進むこと。最大化中・非最大化中の両方で、最大化状態はそのまま保たれる。
  it.each([false, true])(
    'continues forward from an idle middle pane (maximized: %s)',
    (maximized) => {
      waitingSessions = new Set(['s1', 's3']);
      render({ sessionIds: ['s1', 's2', 's3'] });
      act(() => panes()[1].querySelector('input')!.focus());
      if (maximized) {
        act(() =>
          panes()[1]
            .querySelector<HTMLButtonElement>('[data-testid="pane-maximize"]')!
            .click(),
        );
      }
      const pending = container!.querySelector<HTMLButtonElement>(
        '[title="Go to the next session awaiting input"]',
      )!;
      for (const index of [2, 0]) {
        act(() => pending.click());
        expect(panes()[index].hasAttribute('data-pane-active')).toBe(true);
        expect(document.activeElement).toBe(
          panes()[index].closest('[data-pane-session-id]'),
        );
        expect(panes()[index].getAttribute('data-maximized')).toBe(
          String(maximized),
        );
      }
      expect(confirmApproval).not.toHaveBeenCalled();
    },
  );

  // 【補足】隠れているペインの承認待ちも onPendingPanesChange で親へ報告し、アンマウントで空にすること。
  it('reports pending panes while hidden and clears the report on unmount', () => {
    waitingSessions = new Set(['s1']);
    const onPendingPanesChange = vi.fn();
    render({ sessionIds: ['s1', 's2'], onPendingPanesChange });
    act(() =>
      panes()[1]
        .querySelector<HTMLButtonElement>('[data-testid="pane-maximize"]')!
        .click(),
    );
    expect(panes()[0].getAttribute('data-hidden')).toBe('true');
    expect(onPendingPanesChange).toHaveBeenLastCalledWith(['s1']);
    act(() => root!.unmount());
    root = null;
    expect(onPendingPanesChange).toHaveBeenLastCalledWith([]);
  });

  // 【補足】承認待ちの集合が増えたとき、一旦空にしてから報告し直すのではなく、新しい集合を 1 回だけ報告すること。
  it('reports changed pending panes without clearing the still-pending panes', () => {
    waitingSessions = new Set(['s1']);
    const onPendingPanesChange = vi.fn();
    const sessionIds = ['s1', 's2'];
    render({ sessionIds, onPendingPanesChange });
    expect(onPendingPanesChange).toHaveBeenLastCalledWith(['s1']);
    onPendingPanesChange.mockClear();
    waitingSessions = new Set(['s1', 's2']);
    act(() =>
      root!.render(
        <I18nProvider language="en">
          <SplitView
            sessionIds={sessionIds}
            onExit={() => {}}
            onPendingPanesChange={onPendingPanesChange}
          />
        </I18nProvider>,
      ),
    );
    expect(onPendingPanesChange).toHaveBeenCalledExactlyOnceWith(['s1', 's2']);
  });

  // 【補足】報告用コールバックが差し替えられたら、古い方に空配列を送って取り消してから新しい方へ報告すること
  // （nextReport 内の expect で呼び出し順序を検証している）。
  it('clears the old report callback before sending pending panes to its replacement', () => {
    waitingSessions = new Set(['s1']);
    const oldReport = vi.fn();
    render({ sessionIds: ['s1', 's2'], onPendingPanesChange: oldReport });
    expect(oldReport).toHaveBeenLastCalledWith(['s1']);
    oldReport.mockClear();
    const nextReport = vi.fn(() => {
      expect(oldReport).toHaveBeenCalledExactlyOnceWith([]);
    });
    act(() =>
      root!.render(
        <I18nProvider language="en">
          <SplitView
            sessionIds={['s1', 's2']}
            onExit={() => {}}
            onPendingPanesChange={nextReport}
          />
        </I18nProvider>,
      ),
    );
    expect(nextReport).toHaveBeenCalledExactlyOnceWith(['s1']);
    act(() => root!.unmount());
    root = null;
    expect(nextReport).toHaveBeenLastCalledWith([]);
  });

  // 【補足】親が報告内容を state に保存して再描画しても、報告→再描画→報告…の無限ループにならないこと。
  // 10 回を超えたら例外にして、回帰を素早く検出する。
  it('keeps pending reports stable when their parent stores them in state', () => {
    const onReport = vi.fn();
    const sessionIds = ['s1', 's2'];
    function Parent() {
      const [reportedIds, setReportedIds] = React.useState<string[]>([]);
      const handleReport = React.useCallback((ids: string[]) => {
        onReport(ids);
        // Bound a broken render/effect loop so the regression fails promptly.
        // （描画/effect の無限ループに上限を設け、回帰があればすぐに失敗させる。）
        if (onReport.mock.calls.length > 10) {
          throw new Error('Pending reports did not settle');
        }
        setReportedIds(ids);
      }, []);
      return (
        <I18nProvider language="en">
          <output>{reportedIds.length}</output>
          <SplitView
            sessionIds={sessionIds}
            onExit={() => {}}
            onPendingPanesChange={handleReport}
          />
        </I18nProvider>
      );
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root!.render(<Parent />));
    expect(onReport).toHaveBeenCalledExactlyOnceWith([]);
    act(() => root!.render(<Parent />));
    expect(onReport).toHaveBeenCalledExactlyOnceWith([]);
  });

  // 【補足】ペインが描画時に例外を出した（タイトル 'BOOM'）場合、ErrorBoundary がエラー表示に置き換えて
  // ペインの枠は残すが、そのペインの承認待ち報告は取り下げること。
  it('stops reporting a crashed pane even though its slot remains', async () => {
    waitingSessions = new Set(['s1']);
    const onPendingPanesChange = vi.fn();
    render({ sessionIds: ['s1', 's2'], onPendingPanesChange });
    expect(onPendingPanesChange).toHaveBeenLastCalledWith(['s1']);
    sessionsState = sessionsState.map((session) =>
      session.sessionId === 's1'
        ? { ...session, displayName: 'BOOM' }
        : session,
    );
    openPicker();
    await flushAsync();
    expect(container!.textContent).toContain('This session pane hit an error');
    expect(
      container!.querySelector('[data-pane-session-id="s1"]'),
    ).not.toBeNull();
    expect(onPendingPanesChange).toHaveBeenLastCalledWith([]);
  });

  // 【補足】制御モードでフォーカス中のペインが外されたら、隣のペインを選択してフォーカスを移し、
  // 承認待ちのライブリージョンを空にすること。
  it('keeps selection and focus on a neighbour when a controlled pane is removed', () => {
    waitingSessions = new Set(['s3']);
    render({ sessionIds: ['s1', 's2', 's3'] });
    act(() => panes()[2].querySelector('input')!.focus());
    act(() =>
      root!.render(
        <I18nProvider language="en">
          <SplitView sessionIds={['s1', 's2']} onExit={() => {}} />
        </I18nProvider>,
      ),
    );
    expect(panes()).toHaveLength(2);
    expect(panes()[0].hasAttribute('data-pane-active')).toBe(false);
    expect(panes()[1].hasAttribute('data-pane-active')).toBe(true);
    expect(document.activeElement).toBe(
      panes()[1].closest('[data-pane-session-id]'),
    );
    expect(container!.querySelector('[role="status"]')?.textContent).toBe('');
  });

  // 【補足】ホストが showSessionDetails: false を指定したら、タイトルの詳細（セッション ID など）を出さないが、
  // 実行中のワークツリー（worktree）情報や承認待ち表示は残ること。
  it('omits title details when the host disables them', () => {
    sessionsState[0].worktree = { path: '/tmp/project/.qwen/worktrees/one' };
    waitingSessions = new Set(['s1']);
    const onPendingPanesChange = vi.fn();
    render({
      sessionIds: ['s1', 's2'],
      showSessionDetails: false,
      onPendingPanesChange,
    });
    expect(titles()).toEqual(['One', 'Two']);
    expect(
      panes().some((pane) => pane.hasAttribute('data-session-details')),
    ).toBe(false);
    expect(panes()[0].getAttribute('data-execution-worktree')).toBe(
      '/tmp/project/.qwen/worktrees/one',
    );
    expect(
      container!.querySelector(
        '[title="Go to the next session awaiting input"]',
      )?.textContent,
    ).toBe('1 awaiting input');
    expect(container!.querySelector('[role="status"]')?.textContent).toBe(
      '1 awaiting input',
    );
    expect(onPendingPanesChange).toHaveBeenLastCalledWith(['s1']);
  });

  // 【補足】初期セッションごとに 1 ペインを、それぞれ独立した DaemonSessionProvider の下に描画すること。
  // コンテキスト使用量関連のコールバックも各ペインへ渡す。clientId は 'split-pane:<マウントごとの nonce>:<セッション ID>'
  // 形式で、メイン画面や別タブのペインと衝突しないこと。
  it('renders one pane per initial session, each under its own provider', () => {
    render({
      sessionIds: ['s1', 's2'],
      registerContextUsageControls: vi.fn(),
      onBeforeContextCompress: vi.fn(),
      onOpenContextUsage: vi.fn(),
    });
    expect(panes()).toHaveLength(2);
    for (const pane of panes()) {
      expect(pane.getAttribute('data-context-controls')).toBe('true');
      expect(pane.getAttribute('data-open-context-usage')).toBe('true');
      expect(pane.getAttribute('data-before-context-compress')).toBe('true');
    }
    expect(titles()).toEqual(['One', 'Two']);
    const providers = container!.querySelectorAll('[data-session]');
    expect(providers[0].getAttribute('data-session')).toBe('s1');
    // Panes use a distinct client id (with a per-mount nonce) so they don't
    // collide with the main view — or with another tab's panes for the session.
    // （ペインは（マウントごとの nonce を含む）別の clientId を使うので、メイン画面とも、
    // 同じセッションを表示する別タブのペインとも衝突しない。）
    const clientId = providers[0].getAttribute('data-clientid') ?? '';
    expect(clientId).toMatch(/^split-pane:.+:s1$/);
    // Both panes share this instance's nonce.
    // （両ペインはこのインスタンスの nonce を共有する。）
    const s2ClientId = providers[1].getAttribute('data-clientid') ?? '';
    const nonce = clientId.slice('split-pane:'.length, -':s1'.length);
    expect(s2ClientId).toBe(`split-pane:${nonce}:s2`);
  });

  // 【補足】ターン完了をセッション一覧（カタログ）へ報告する役は、主画面（外側）と同じセッション s3 の
  // ペインでは主画面に任せて false、それ以外のペインでは true になること（二重報告の防止）。
  it('leaves the outer session as the sole catalog turn-completion owner', () => {
    render({ sessionIds: ['s3', 's1'] });

    expect(
      panes()[0]?.getAttribute('data-report-catalog-turn-completion'),
    ).toBe('false');
    expect(
      panes()[1]?.getAttribute('data-report-catalog-turn-completion'),
    ).toBe('true');
  });

  // 【補足】主画面と同じセッション ID でも、別ワークスペース（/wsB）のセッションなら別物なので、
  // そのペインがターン完了を報告すること。
  it('reports completion for the same session id in another workspace', async () => {
    otherWorkspaceSessions['/wsB'] = [
      { sessionId: 's3', workspaceCwd: '/wsB', displayName: 'Other Three' },
    ];

    render({ sessionIds: ['s3'], workspaceCwd: '/wsB' });
    await flushAsync();

    expect(
      panes()[0]?.getAttribute('data-report-catalog-turn-completion'),
    ).toBe('true');
  });

  // 【補足】restartSseOnPrompt（プロンプト送信時に SSE 接続を張り直す設定）が各ペインのプロバイダーに渡ること。
  it('passes the prompt SSE restart option to pane providers', () => {
    render({ sessionIds: ['s1'], restartSseOnPrompt: true });
    expect(
      container!
        .querySelector('[data-session="s1"]')
        ?.getAttribute('data-restart-sse'),
    ).toBe('true');
  });

  // 【補足】ホストのスラッシュコマンド処理関数が全ペインへ渡ること。
  it('passes the host slash command handler to every pane', () => {
    render({
      sessionIds: ['s1', 's2'],
      onSlashCommand: vi.fn(),
    });

    expect(
      panes().every(
        (pane) => pane.getAttribute('data-slash-handler') === 'true',
      ),
    ).toBe(true);
  });

  // 【補足】sessionIds 未指定なら、主接続の現在のセッション（s3）1 つでペインを作ること。
  it('seeds with the current session when no session ids are given', () => {
    render();
    expect(titles()).toEqual(['Three']);
  });

  // 【補足】初期セッション ID の重複は 1 つにまとめること。
  it('dedupes initial sessions', () => {
    render({ sessionIds: ['s1', 's1', 's2'] });
    expect(titles()).toEqual(['One', 'Two']);
  });

  // 【補足】マウント後に props の sessionIds が変わったら、ペインをそれに同期すること。
  it('syncs panes when session ids change after mount', () => {
    render({ sessionIds: ['s1'] });
    expect(titles()).toEqual(['One']);

    act(() =>
      root!.render(
        <I18nProvider language="en">
          <SplitView onExit={() => {}} sessionIds={['s1', 's2']} />
        </I18nProvider>,
      ),
    );
    expect(titles()).toEqual(['One', 'Two']);

    act(() =>
      root!.render(
        <I18nProvider language="en">
          <SplitView onExit={() => {}} sessionIds={[]} />
        </I18nProvider>,
      ),
    );
    expect(panes()).toHaveLength(0);
  });

  // 【補足】制御モードでは、ペインの追加・削除を自分では行わず onPanesChange で親に依頼するだけで、
  // 親が新しい sessionIds を渡すまで表示は変わらないこと。
  it('requests pane changes without mutating local panes when controlled', () => {
    const onPanesChange = vi.fn();
    render({ sessionIds: ['s1'], onPanesChange });

    openPicker();
    const options = container!.querySelectorAll('[role="option"] button');
    act(() =>
      options[0].dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    expect(onPanesChange).toHaveBeenCalledWith(['s1', 's2']);
    expect(titles()).toEqual(['One']);

    act(() =>
      root!.render(
        <I18nProvider language="en">
          <SplitView
            onExit={() => {}}
            sessionIds={['s1', 's2']}
            onPanesChange={onPanesChange}
          />
        </I18nProvider>,
      ),
    );
    expect(titles()).toEqual(['One', 'Two']);

    const close = container!.querySelector('[data-testid="pane-close"]');
    act(() => close!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onPanesChange).toHaveBeenCalledWith(['s2']);
    expect(titles()).toEqual(['One', 'Two']);
  });

  // 【補足】ピッカーには表示済みでないセッション（s1, s2, s4）だけが並び、選ぶとペインが追加されること。
  it('adds a pane from the picker', () => {
    render();
    expect(panes()).toHaveLength(1);
    const addButton = container!.querySelector(
      'button[aria-haspopup="listbox"]',
    ) as HTMLButtonElement;
    act(() =>
      addButton.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    // Picker lists sessions not already shown (s1, s2, s4).
    // （ピッカーには、まだ表示されていないセッション（s1, s2, s4）が並ぶ。）
    const options = container!.querySelectorAll('[role="option"] button');
    expect(options).toHaveLength(3);
    act(() =>
      options[0].dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    expect(panes()).toHaveLength(2);
  });

  // 【補足】Escape キーでピッカーが閉じること（aria-expanded も false になる）。
  it('closes the picker on Escape', () => {
    render({ sessionIds: ['s1'] });
    const addButton = container!.querySelector(
      'button[aria-haspopup="listbox"]',
    ) as HTMLButtonElement;
    act(() =>
      addButton.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    expect(addButton.getAttribute('aria-expanded')).toBe('true');
    act(() =>
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ),
    );
    expect(addButton.getAttribute('aria-expanded')).toBe('false');
    expect(container!.querySelector('[role="listbox"]')).toBeNull();
  });

  // 【補足】ピッカーの外側での mousedown でピッカーが閉じること。
  it('closes the picker on a click outside it', () => {
    render({ sessionIds: ['s1'] });
    const addButton = container!.querySelector(
      'button[aria-haspopup="listbox"]',
    ) as HTMLButtonElement;
    act(() =>
      addButton.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    expect(container!.querySelector('[role="listbox"]')).not.toBeNull();
    // A mousedown anywhere outside the add-wrap dismisses it…
    // （追加ボタン周辺の外側のどこかで mousedown すると閉じる…）
    act(() =>
      document.body.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true }),
      ),
    );
    expect(addButton.getAttribute('aria-expanded')).toBe('false');
    expect(container!.querySelector('[role="listbox"]')).toBeNull();
  });

  // 【補足】ピッカー内部での mousedown では閉じないこと。
  it('keeps the picker open on a click inside it', () => {
    render({ sessionIds: ['s1'] });
    const addButton = container!.querySelector(
      'button[aria-haspopup="listbox"]',
    ) as HTMLButtonElement;
    act(() =>
      addButton.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    const listbox = container!.querySelector('[role="listbox"]') as HTMLElement;
    // A mousedown on the picker itself must not dismiss it (the click that
    // selects an option would otherwise be swallowed).
    // （ピッカー自身での mousedown で閉じてはならない。そうしないと、選択肢を選ぶクリックが握りつぶされる。）
    act(() =>
      listbox.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })),
    );
    expect(addButton.getAttribute('aria-expanded')).toBe('true');
    expect(container!.querySelector('[role="listbox"]')).not.toBeNull();
  });

  // 【補足】非制御モードでは、ペインの閉じるボタンでそのペインが直接削除されること。
  it('removes a pane via its close button', () => {
    render();
    openPicker();
    const options = container!.querySelectorAll('[role="option"] button');
    act(() =>
      options[0].dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    expect(panes()).toHaveLength(2);

    const closes = container!.querySelectorAll('[data-testid="pane-close"]');
    act(() =>
      closes[0].dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    expect(titles()).toEqual(['One']);
  });

  // 【補足】最後のペインを閉じたら onExit で分割ビューを抜け、一覧画面へ戻ること。
  it('auto-exits to the overview when the last pane is closed', () => {
    const onExit = vi.fn();
    render({ onExit });
    expect(onExit).not.toHaveBeenCalled();
    const close = container!.querySelector('[data-testid="pane-close"]');
    act(() => close!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  // 【補足】ヘッダーの戻るボタンで onExit が呼ばれること。
  it('exits via the back button', () => {
    const onExit = vi.fn();
    render({ sessionIds: ['s1'], onExit });
    // The back button is the first toolbar button (aria-label from common.back).
    // （戻るボタンはツールバーの最初のボタン。aria-label は common.back の訳語。）
    const back = container!.querySelector('header button') as HTMLButtonElement;
    act(() => back.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  // 【補足】8 セッションを指定しても上限 6 ペインまでしか表示せず、上限到達時は追加ボタンを無効にすること。
  it('caps the number of panes at MAX_PANES (6)', () => {
    sessionsState = Array.from({ length: 8 }, (_, i) => ({
      sessionId: `x${i}`,
      workspaceCwd: '/w',
      displayName: `Pane ${i}`,
    }));
    render({ sessionIds: sessionsState.map((s) => s.sessionId) });
    // Eight requested, but only six live panes mount.
    // （8 つ要求されても、実際にマウントされるペインは 6 つだけ。）
    expect(panes()).toHaveLength(6);
    // At the cap there is no room left, so the entry point is disabled.
    // （上限に達すると空きが無いので、追加の入口は無効になる。）
    const addButton = container!.querySelector(
      'button[aria-haspopup="listbox"]',
    ) as HTMLButtonElement;
    expect(addButton.disabled).toBe(true);
  });

  // 【補足】上限の 1 つ手前（5 ペイン）では追加ボタンが有効なこと（境界値の確認）。
  it('keeps the add button enabled one below MAX_PANES', () => {
    sessionsState = Array.from({ length: MAX_SPLIT_PANES + 2 }, (_, i) => ({
      sessionId: `x${i}`,
      workspaceCwd: '/w',
      displayName: `Pane ${i}`,
    }));
    // One slot spare and a session left to add, so the entry point must work.
    // （空きが 1 つあり、追加できるセッションも残っているので、追加の入口は使えなければならない。）
    render({
      sessionIds: sessionsState
        .slice(0, MAX_SPLIT_PANES - 1)
        .map((session) => session.sessionId),
    });
    expect(panes()).toHaveLength(MAX_SPLIT_PANES - 1);
    const addButton = container!.querySelector(
      'button[aria-haspopup="listbox"]',
    ) as HTMLButtonElement;
    expect(addButton.disabled).toBe(false);
  });

  // 【補足】1 つのペインが描画時に例外を出しても、そのペインだけがエラー表示になり、他のペインは表示され続けること。
  it('isolates a crashing pane so the rest of the split survives', () => {
    sessionsState = [
      { sessionId: 's1', workspaceCwd: '/w', displayName: 'BOOM' },
      { sessionId: 's2', workspaceCwd: '/w', displayName: 'Two' },
    ];
    render({ sessionIds: ['s1', 's2'] });
    // The crashing pane shows its error fallback; the healthy pane still renders.
    // （クラッシュしたペインはエラー時の代替表示になり、正常なペインは描画され続ける。）
    expect(container!.textContent).toContain('This session pane hit an error');
    expect(panes()).toHaveLength(1);
    expect(titles()).toEqual(['Two']);
  });

  // 【補足】ペインの最大化ボタン一覧と、最大化で隠されたペイン枠（data-pane-hidden）一覧を取り出すヘルパー。
  function maximizeButtons(): HTMLElement[] {
    return Array.from(
      container!.querySelectorAll('[data-testid="pane-maximize"]'),
    );
  }
  function hiddenSlots(): HTMLElement[] {
    return Array.from(container!.querySelectorAll('[data-pane-hidden]'));
  }

  // 【補足】ペインが 1 つだけなら最大化ボタンは出さず、2 つ以上になったら全ペインに出すこと。
  it('offers a maximize toggle only when more than one pane is open', () => {
    // A lone pane already fills the split — nothing to maximize against.
    // （ペインが 1 つだけなら既に全体を占めているので、最大化する意味が無い。）
    render();
    expect(maximizeButtons()).toHaveLength(0);
    // Adding a second pane makes the toggle available on both.
    // （2 つ目のペインを追加すると、両方で切替ボタンが使えるようになる。）
    openPicker();
    const options = container!.querySelectorAll('[role="option"] button');
    act(() =>
      options[0].dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    expect(maximizeButtons()).toHaveLength(2);
  });

  // 【補足】最大化すると他のペインは隠れるが、アンマウントはせず（ストリーミングを継続させるため）、
  // 最大化状態が ChatPane まで伝わること。
  it('maximizing a pane hides the others but keeps them all mounted', () => {
    render({ sessionIds: ['s1', 's2', 's3'] });
    expect(panes()).toHaveLength(3);
    expect(hiddenSlots()).toHaveLength(0);

    act(() =>
      maximizeButtons()[0].dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );
    // All three panes stay mounted (their sessions keep streaming)…
    // （3 つのペインはすべてマウントされたまま（各セッションはストリーミングを続ける）…）
    expect(panes()).toHaveLength(3);
    // …but the two non-maximized slots are hidden, leaving one visible.
    // （…ただし最大化されていない 2 つの枠は隠れ、1 つだけが見える。）
    expect(hiddenSlots()).toHaveLength(2);
    expect(container!.querySelectorAll('[data-hidden="true"]')).toHaveLength(2);
    // The maximized pane reflects its state down to ChatPane.
    // （最大化されたペインは、その状態を ChatPane まで伝える。）
    const maximized = container!.querySelector('[data-maximized="true"]');
    expect(
      maximized?.querySelector('[data-testid="pane-title"]')?.textContent,
    ).toBe('One');
  });

  // 【補足】音声入力（Voice）設定のリビジョン番号を全ペインへ渡すこと（設定変更時に各ペインが再読み込みできるように【推測】）。
  it('forwards Voice revision state to every pane', () => {
    render({
      sessionIds: ['s1', 's2'],
      voiceUserRevision: 4,
      voiceWorkspaceRevisions: { workspace: 7 },
    });

    expect(
      container!.querySelectorAll('[data-voice-user-revision="4"]'),
    ).toHaveLength(2);
  });

  // 【補足】音声入力用に統合されたワークスペース一覧を全ペインへ渡すこと。
  it('forwards the merged Voice workspace list to every pane', () => {
    render({
      sessionIds: ['s1', 's2'],
      voiceWorkspaces: [
        { id: 'primary', cwd: '/w', primary: true },
        { id: 'secondary', cwd: '/other', primary: false, trusted: true },
      ],
    });

    expect(
      container!.querySelectorAll('[data-voice-workspace-count="2"]'),
    ).toHaveLength(2);
  });

  // 【補足】最大化中のペインの最大化ボタンをもう一度押すと、タイル状の並びに戻ること。
  it('toggles back to the tiled layout when the maximized pane’s button is clicked again', () => {
    render({ sessionIds: ['s1', 's2'] });
    act(() =>
      maximizeButtons()[0].dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );
    expect(hiddenSlots()).toHaveLength(1);
    // The still-mounted maximized pane's own toggle restores the split.
    // （マウントされたままの最大化ペイン自身の切替ボタンで、分割表示に戻る。）
    act(() =>
      maximizeButtons()[0].dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );
    expect(hiddenSlots()).toHaveLength(0);
    expect(container!.querySelector('[data-maximized="true"]')).toBeNull();
  });

  // 【補足】入力欄やピッカー以外からの Escape で、最大化を解除すること。
  it('restores the tiled layout on Escape', () => {
    render({ sessionIds: ['s1', 's2'] });
    act(() =>
      maximizeButtons()[0].dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );
    expect(hiddenSlots()).toHaveLength(1);
    // A plain Escape (not aimed at the composer or picker) restores all panes.
    // （入力欄やピッカーに向けられていない単純な Escape で、全ペインが元に戻る。）
    act(() =>
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ),
    );
    expect(hiddenSlots()).toHaveLength(0);
  });

  // 【補足】入力欄で押された Escape（ターンの中止やメニューを閉じる用途）では最大化を解除しないこと。
  it('keeps a pane maximized when Escape originates from an editable field', () => {
    render({ sessionIds: ['s1', 's2'] });
    act(() =>
      maximizeButtons()[0].dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );
    expect(hiddenSlots()).toHaveLength(1);
    // Escape from the composer cancels the turn / closes its menus — it must not
    // also un-maximize. An <input> stands in for the CodeMirror editor here.
    // （入力欄での Escape はターンの中止やメニューを閉じる操作であり、ついでに最大化を解除してはならない。
    // ここでは CodeMirror エディタの代わりに <input> を使う。）
    const input = document.createElement('input');
    container!.appendChild(input);
    act(() =>
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ),
    );
    expect(hiddenSlots()).toHaveLength(1);
    input.remove();
  });

  // 【補足】あるペインを最大化中に別のペインの最大化ボタンを押すと、解除ではなく最大化がそちらへ移ること。
  it('moves maximize to another pane when its toggle is clicked', () => {
    render({ sessionIds: ['s1', 's2', 's3'] });
    // Maximize s1.
    // （s1 を最大化する。）
    act(() =>
      maximizeButtons()[0].dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );
    let maximized = container!.querySelector('[data-maximized="true"]');
    expect(
      maximized?.querySelector('[data-testid="pane-title"]')?.textContent,
    ).toBe('One');
    // Click s2's toggle while s1 is maximized — maximize MOVES to s2 (it does
    // not restore to tiled). Guards the toggle's switch branch, which a
    // "clear on any second click" regression would break.
    // （s1 を最大化中に s2 の切替ボタンを押すと、最大化は s2 へ「移る」（タイル表示には戻らない）。
    // 切替の分岐を守るテストで、「2 回目のクリックで常に解除する」ような退行があれば失敗する。）
    act(() =>
      maximizeButtons()[1].dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );
    maximized = container!.querySelector('[data-maximized="true"]');
    expect(
      maximized?.querySelector('[data-testid="pane-title"]')?.textContent,
    ).toBe('Two');
    // Exactly one pane maximized, the other two hidden.
    // （最大化されたペインはちょうど 1 つで、残り 2 つは隠れている。）
    expect(container!.querySelectorAll('[data-maximized="true"]')).toHaveLength(
      1,
    );
    expect(hiddenSlots()).toHaveLength(2);
  });

  // 【補足】ピッカーが開いているときの Escape はピッカーを閉じるだけで、最大化は解除しないこと。
  it('closes the picker on Escape without un-maximizing', () => {
    render({ sessionIds: ['s1', 's2'] });
    act(() =>
      maximizeButtons()[0].dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );
    expect(hiddenSlots()).toHaveLength(1);
    // Open the add-session picker, then press Escape: it closes the picker but
    // must NOT also un-maximize — Escape defers to the open picker first.
    // （セッション追加ピッカーを開いて Escape を押す: ピッカーは閉じるが、最大化まで解除してはならない。
    // Escape はまず開いているピッカーに譲る。）
    openPicker();
    expect(container!.querySelector('[role="listbox"]')).not.toBeNull();
    act(() =>
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ),
    );
    expect(container!.querySelector('[role="listbox"]')).toBeNull();
    expect(hiddenSlots()).toHaveLength(1);
  });

  // 【補足】最大化中のペインを閉じたら最大化状態も破棄し、残ったペインは通常表示になること。
  it('drops maximize when the maximized pane is closed', () => {
    // Uncontrolled so the close button removes the pane locally (a controlled
    // split only reports removals up via onPanesChange).
    // （非制御モードにして、閉じるボタンでペインがその場で削除されるようにする（制御モードの分割は
    // onPanesChange で削除を親に報告するだけ）。）
    render();
    openPicker();
    const options = container!.querySelectorAll('[role="option"] button');
    act(() =>
      options[0].dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    expect(panes()).toHaveLength(2); // seed 'Three' + added 'One' （初期の 'Three' と追加した 'One'）
    // Maximize the seed pane, then close it via its (visible) close button.
    // （初期ペインを最大化し、その（見えている）閉じるボタンで閉じる。）
    act(() =>
      maximizeButtons()[0].dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );
    expect(hiddenSlots()).toHaveLength(1);
    const closes = container!.querySelectorAll('[data-testid="pane-close"]');
    act(() =>
      closes[0].dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    // The lone survivor tiles normally — maximize was dropped with its pane.
    // （残った 1 つは通常表示になる。最大化はそのペインと一緒に破棄された。）
    expect(titles()).toEqual(['One']);
    expect(hiddenSlots()).toHaveLength(0);
  });

  // 【補足】制御モードで親が最大化中のペインを外した場合も、最大化状態を破棄すること。
  it('drops maximize when a controlled sync removes the maximized pane', () => {
    render({ sessionIds: ['s1', 's2'] });
    act(() =>
      maximizeButtons()[0].dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );
    expect(hiddenSlots()).toHaveLength(1);
    // The parent drops the maximized session (s1) from the split…
    // （親が最大化中のセッション（s1）を分割から外す…）
    act(() =>
      root!.render(
        <I18nProvider language="en">
          <SplitView onExit={() => {}} sessionIds={['s2']} />
        </I18nProvider>,
      ),
    );
    // …so nothing stays maximized — the lone survivor tiles normally.
    // （…ので最大化されたものは残らず、残った 1 つは通常表示になる。）
    expect(titles()).toEqual(['Two']);
    expect(hiddenSlots()).toHaveLength(0);
  });

  // 【補足】最大化中に他のペインが外れて 1 ペインになったら最大化を解除し、その後ペインが増えても
  // 以前の最大化で勝手に隠れた状態に戻らないこと。
  it('clears a stale maximize when a controlled split shrinks to one pane then regrows', () => {
    const rerender = (ids: string[]) =>
      act(() =>
        root!.render(
          <I18nProvider language="en">
            <SplitView onExit={() => {}} sessionIds={ids} />
          </I18nProvider>,
        ),
      );
    render({ sessionIds: ['s1', 's2'] });
    act(() =>
      maximizeButtons()[0].dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );
    expect(hiddenSlots()).toHaveLength(1); // s1 maximized, s2 hidden （s1 が最大化、s2 は非表示）
    // The parent drops the *other* pane, leaving the maximized one alone — the
    // stale maximize must clear (it can't hold against a single pane)…
    // （親が「もう一方の」ペインを外し、最大化中のペインだけが残る。古くなった最大化は解除されなければならない
    // （ペインが 1 つでは最大化は成り立たない）…）
    rerender(['s1']);
    expect(titles()).toEqual(['One']);
    expect(hiddenSlots()).toHaveLength(0);
    // …so re-adding a pane shows a clean tiled split, not a silently re-hidden
    // one from the earlier maximize.
    // （…ので、ペインを再追加するときれいなタイル表示になり、以前の最大化によって黙って隠れることはない。）
    rerender(['s1', 's2']);
    expect(titles()).toEqual(['One', 'Two']);
    expect(hiddenSlots()).toHaveLength(0);
  });

  // 【補足】最大化中にピッカーで新しいペインを追加したら、最大化を解除して新しいペインが隠れないようにすること。
  it('reveals a newly added pane by exiting maximize', () => {
    // Uncontrolled so the picker mounts the new pane locally.
    // （非制御モードにして、ピッカーで新しいペインがその場でマウントされるようにする。）
    render();
    openPicker();
    let options = container!.querySelectorAll('[role="option"] button');
    act(() =>
      options[0].dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    expect(panes()).toHaveLength(2);
    act(() =>
      maximizeButtons()[0].dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );
    expect(hiddenSlots()).toHaveLength(1);
    // Adding another session drops the maximize so the new pane isn't hidden
    // behind a still-maximized one.
    // （別のセッションを追加すると最大化が解除され、新しいペインが最大化中のペインの陰に隠れない。）
    openPicker();
    options = container!.querySelectorAll('[role="option"] button');
    act(() =>
      options[0].dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    expect(panes()).toHaveLength(3);
    expect(hiddenSlots()).toHaveLength(0);
  });

  // 【補足】制御モードで親が末尾にペインを追加した場合も、最大化を解除して新しいペインをアクティブにすること
  // （親への onPanesChange は呼ばない）。
  it('reveals and activates a pane appended by the parent', () => {
    const onPanesChange = vi.fn();
    render({ sessionIds: ['s1', 's2'], onPanesChange });
    act(() =>
      maximizeButtons()[0].dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );
    expect(hiddenSlots()).toHaveLength(1);
    act(() =>
      root!.render(
        <I18nProvider language="en">
          <SplitView
            onExit={() => {}}
            sessionIds={['s1', 's2', 's3']}
            onPanesChange={onPanesChange}
          />
        </I18nProvider>,
      ),
    );
    expect(titles()).toEqual(['One', 'Two', 'Three']);
    expect(hiddenSlots()).toHaveLength(0);
    expect(
      container!.querySelector('[data-pane-active]')?.textContent,
    ).toContain('Three');
    expect(onPanesChange).not.toHaveBeenCalled();
  });

  // 【補足】一覧に他のセッションが無くても追加ボタンは無効にせず、開くと「No other sessions」と表示すること。
  it('keeps the add button enabled when the catalog has no other sessions', () => {
    sessionsState = [
      { sessionId: 's3', workspaceCwd: '/w', displayName: 'Three' },
    ];
    render({ sessionIds: ['s3'] });
    const addButton = container!.querySelector(
      'button[aria-haspopup="listbox"]',
    ) as HTMLButtonElement;
    // The cached catalog is not authoritative: another session may exist
    // elsewhere, so an empty list must not disable the entry point.
    // （キャッシュされた一覧は信頼できる唯一の情報ではない。別の場所にセッションがあるかもしれないので、
    // 一覧が空でも追加の入口を無効にしてはならない。）
    expect(addButton.disabled).toBe(false);
    openPicker();
    expect(pickerOptions()).toEqual([]);
    expect(container!.querySelector('[role="listbox"]')?.textContent).toContain(
      'No other sessions',
    );
  });

  // 【補足】空のピッカーを開いた後に別の場所でセッションが作られた場合、ピッカーを開き直すと現れること。
  it('picks up a session created elsewhere after opening the empty picker', () => {
    sessionsState = [
      { sessionId: 's3', workspaceCwd: '/w', displayName: 'Three' },
    ];
    render({ sessionIds: ['s3'] });
    openPicker();
    expect(pickerOptions()).toEqual([]);
    // A session is created elsewhere while the picker was open.
    // （ピッカーを開いている間に、別の場所でセッションが作られる。）
    sessionsState = [
      ...sessionsState,
      { sessionId: 's6', workspaceCwd: '/w', displayName: 'Six' },
    ];
    act(() =>
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ),
    );
    openPicker();
    expect(pickerOptions()).toEqual(['Six']);
  });

  // 【補足】ピッカーを開くたびにセッション一覧を再取得すること（マウント時以外は勝手に再取得しない）。
  it('reloads the session list when the picker opens (never a stale list)', () => {
    render({ sessionIds: ['s1'] });
    // `useSessions` only fetches on mount; nothing reloads until the user acts.
    // （`useSessions` はマウント時にしか取得しない。利用者が操作するまで何も再読み込みしない。）
    expect(reloadMock).not.toHaveBeenCalled();
    const addButton = container!.querySelector(
      'button[aria-haspopup="listbox"]',
    ) as HTMLButtonElement;
    act(() =>
      addButton.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    expect(reloadMock).toHaveBeenCalledTimes(1);
  });

  // 【補足】開き直したピッカーには、分割ビューに入った時点のスナップショットではなく再取得後の一覧が出ること。
  it('renders the refreshed session list on reopen — not the entry snapshot', () => {
    render({ sessionIds: ['s1'] });
    // First open: the picker offers the sessions present at entry.
    // （初回: ピッカーには分割ビューに入った時点のセッションが並ぶ。）
    openPicker();
    expect(pickerOptions()).toEqual(['Two', 'Three', 'Four']);
    // A session is created elsewhere after the split was entered…
    // （分割ビューに入った後で、別の場所でセッションが作られる…）
    sessionsState = [
      ...sessionsState,
      { sessionId: 's5', workspaceCwd: '/w', displayName: 'Five' },
    ];
    // …reopening the picker reloads and the new session now appears. Without the
    // reload-on-open the list would be frozen at the entry snapshot (no 'Five').
    // （…ピッカーを開き直すと再読み込みされ、新しいセッションが現れる。開くときの再読み込みが無ければ、
    // 一覧は入った時点のスナップショットのまま固まる（'Five' が無い）。）
    act(() =>
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ),
    );
    openPicker();
    expect(pickerOptions()).toEqual(['Two', 'Three', 'Four', 'Five']);
    // The empty row is `role="presentation"`, so only a text read sees it: a
    // populated picker must not keep advertising "No other sessions".
    // （空表示の行は `role="presentation"` なので、テキストを読まないと分からない。選択肢があるピッカーが
    // 「No other sessions」を出し続けてはならない。）
    expect(
      container!.querySelector('[role="listbox"]')?.textContent,
    ).not.toContain('No other sessions');
  });

  // 【補足】非制御モードでも、現在のペイン集合をマウント時・追加時・削除時に onPanesChange で親へ報告すること
  // （画面を離れて戻ったときに復元できるように）。
  it('mirrors the live pane set up to the parent as panes change', () => {
    const onPanesChange = vi.fn();
    render({ onPanesChange });
    // Reported on mount so the parent's seed reflects the actual panes…
    // （マウント時に報告し、親の初期値が実際のペインを反映するようにする…）
    expect(onPanesChange).toHaveBeenLastCalledWith(['s3']);
    // …and after every add (so switching away and back restores it).
    // （…追加のたびにも報告する（別画面へ切り替えて戻ったときに復元されるように）。）
    const addButton = container!.querySelector(
      'button[aria-haspopup="listbox"]',
    ) as HTMLButtonElement;
    act(() =>
      addButton.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    const options = container!.querySelectorAll('[role="option"] button');
    act(() =>
      options[0].dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    expect(onPanesChange).toHaveBeenLastCalledWith(['s3', 's1']);
    // …and after every remove.
    // （…削除のたびにも報告する。）
    const close = container!.querySelector('[data-testid="pane-close"]');
    act(() => close!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onPanesChange).toHaveBeenLastCalledWith(['s1']);
  });

  // 【補足】複数ワークスペース構成のデーモンの capabilities（主ワークスペース /w と、信頼済みの副ワークスペース
  // /wsB「Payments API」）。以下のテストで connectionState.capabilities に設定して使う。
  const MULTI_WORKSPACE_CAPS = {
    features: [] as string[],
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

  // 【補足】ピッカーに主ワークスペースのセッションに加え、信頼済みの副ワークスペースのセッションを
  // ワークスペース名付きで並べること。主ワークスペース側には冗長な「Primary」タグを付けない。
  it('offers other trusted workspaces’ sessions in the picker, tagged by workspace', async () => {
    connectionState.capabilities = MULTI_WORKSPACE_CAPS;
    setOtherWorkspace({
      sessions: {
        '/wsB': [
          { sessionId: 'b1', workspaceCwd: '/wsB', displayName: 'Beta' },
        ],
      },
      queriedCwds: ['/wsB'],
      notReadyCwds: [],
    });
    render({ sessionIds: ['s1'] });
    await flushAsync(); // let the other-workspace fan-out resolve （他ワークスペースへの fan-out を完了させる）
    openPicker();
    await flushAsync(); // opening the picker re-fires reload()/reloadOther() （ピッカーを開くと reload()/reloadOther() が再実行される）
    const options = pickerOptions();
    // Primary sessions are still listed…
    // （主ワークスペースのセッションも引き続き並ぶ…）
    expect(options.some((o) => o.includes('Two'))).toBe(true);
    // …plus the non-primary session, tagged with its workspace display name.
    // （…加えて、副ワークスペースのセッションがそのワークスペースの表示名付きで並ぶ。）
    expect(
      options.some((o) => o.includes('Beta') && o.includes('Payments API')),
    ).toBe(true);
    // Primary-workspace sessions show their own basename too, not a "Primary"
    // tag — the redundant label was removed from the picker.
    // （主ワークスペースのセッションも「Primary」タグではなく自身のベース名を表示する。
    // 冗長なラベルはピッカーから削除された。）
    expect(options.some((o) => o.includes('Primary'))).toBe(false);
  });

  // 【補足】副ワークスペースのセッションを追加したペインは、そのセッションのワークスペース（/wsB）で
  // プロバイダーに接続し、ChatPane にもワークスペースを渡すこと。主ワークスペースのペインは /w のまま。
  it('attaches an added other-workspace pane under its own workspace cwd', async () => {
    connectionState.capabilities = MULTI_WORKSPACE_CAPS;
    setOtherWorkspace({
      sessions: {
        '/wsB': [
          { sessionId: 'b1', workspaceCwd: '/wsB', displayName: 'Beta' },
        ],
      },
      queriedCwds: ['/wsB'],
      notReadyCwds: [],
    });
    // Uncontrolled (no `sessionIds`) so the picker mounts panes locally; the
    // seed is the current session s3.
    // （非制御（`sessionIds` 無し）にして、ピッカーがペインをその場でマウントするようにする。初期ペインは現在のセッション s3。）
    render();
    await flushAsync();
    openPicker();
    await flushAsync(); // opening the picker re-fires reload()/reloadOther() （ピッカーを開くと reload()/reloadOther() が再実行される）
    const betaButton = Array.from(
      container!.querySelectorAll('[role="option"] button'),
    ).find((el) =>
      (el.textContent ?? '').includes('Beta'),
    ) as HTMLButtonElement;
    act(() =>
      betaButton.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    const providerFor = (id: string) =>
      Array.from(container!.querySelectorAll('[data-session]')).find(
        (el) => el.getAttribute('data-session') === id,
      );
    // The new pane binds the session's own workspace, so the daemon routes the
    // attach to /wsB instead of 409ing it against the primary cwd.
    // （新しいペインはセッション自身のワークスペースに結び付くので、デーモンは接続を /wsB へ振り分ける。
    // 主ワークスペースの cwd に対して接続して 409 になることはない。）
    expect(providerFor('b1')?.getAttribute('data-workspace')).toBe('/wsB');
    // The primary seed pane still binds the primary cwd.
    // （主ワークスペースの初期ペインは引き続き主 cwd に結び付く。）
    expect(providerFor('s3')?.getAttribute('data-workspace')).toBe('/w');
    // The pane also receives its workspace as a prop (for the composer chip),
    // not just through the provider — so dropping that pass-through fails here.
    // （ペインはプロバイダー経由だけでなく、props としてもワークスペースを受け取る（入力欄のチップ表示用）。
    // その受け渡しを削除するとここで失敗する。）
    expect(
      providerFor('b1')
        ?.querySelector('[data-testid="chat-pane"]')
        ?.getAttribute('data-pane-workspace'),
    ).toBe('/wsB');
  });

  // 【補足】ワークスペースを固定（workspaceCwd=/wsB、includeOtherWorkspaces=false）した分割ビューでは、
  // そのワークスペースのセッションだけを読み込み・接続し、ピッカーにも主ワークスペースのセッションを出さないこと。
  it('loads and attaches only the locked secondary workspace', async () => {
    connectionState.capabilities = MULTI_WORKSPACE_CAPS;
    otherWorkspaceSessions['/wsB'] = [
      { sessionId: 'b1', workspaceCwd: '/wsB', displayName: 'Beta' },
    ];

    render({
      sessionIds: ['b1'],
      includeOtherWorkspaces: false,
      workspaceCwd: '/wsB',
    });
    await flushAsync();

    expect(titles()).toEqual(['Beta']);
    expect(
      container!
        .querySelector('[data-session="b1"]')
        ?.getAttribute('data-workspace'),
    ).toBe('/wsB');
    openPicker();
    expect(pickerOptions().some((option) => option.includes('One'))).toBe(
      false,
    );
  });

  // 【補足】URL で直接指定された副ワークスペースのセッションは、最初はワークスペース不明のままマウントされるが、
  // 一覧の取得後にペインのキーが変わって /wsB に結び付き直す（再マウントされる）こと。
  it('remounts a deep-linked pane under its workspace once the session list resolves', async () => {
    connectionState.capabilities = MULTI_WORKSPACE_CAPS;
    // Deep-link straight to an other-workspace session (b1) — the pane mounts
    // before the other-workspace fan-out has resolved, so its workspace is not
    // yet known.
    // （副ワークスペースのセッション（b1）へ直接リンクする。他ワークスペースへの fan-out が完了する前に
    // ペインがマウントされるので、ワークスペースはまだ分からない。）
    render({ sessionIds: ['b1'] });
    const workspaceOf = () =>
      container!
        .querySelector('[data-session="b1"]')
        ?.getAttribute('data-workspace');
    // Before the fan-out resolves the pane can't be pinned to a workspace.
    // （fan-out が完了するまでは、ペインをワークスペースに固定できない。）
    expect(workspaceOf()).toBeNull();

    setOtherWorkspace({
      sessions: {
        '/wsB': [
          { sessionId: 'b1', workspaceCwd: '/wsB', displayName: 'Beta' },
        ],
      },
      queriedCwds: ['/wsB'],
      notReadyCwds: [],
    });
    await flushAsync();

    // Once `workspaceCwdById` populates, the pane key flips from `b1:` to
    // `b1:/wsB`, so the pane remounts bound to /wsB (never left on the primary
    // cwd, which would 409 the attach).
    // （`workspaceCwdById` が埋まると、ペインのキーが `b1:` から `b1:/wsB` に変わり、ペインは /wsB に
    // 結び付いて再マウントされる（主 cwd に残ることは無い。残ると接続が 409 になる）。）
    expect(workspaceOf()).toBe('/wsB');
  });

  // 【補足】単一ワークスペースのデーモンでは、ピッカーにワークスペース名のタグを付けないこと。
  it('keeps the picker untagged on a single-workspace daemon', async () => {
    // Default capabilities carry no `workspaces`, so the picker stays
    // untagged. That the fan-out never queries the daemon then is pinned in
    // the hook's own suite.
    // （既定の capabilities には `workspaces` が無いので、ピッカーはタグ無しのまま。その場合に fan-out が
    // デーモンへ問い合わせないことは、フック自身のテストで固定済み。）
    render({ sessionIds: ['s1'] });
    await flushAsync();
    openPicker();
    expect(pickerOptions()).toEqual(['Two', 'Three', 'Four']);
  });

  // 【補足】単一ワークスペースのデーモンでは、ペインのプロバイダーに workspaceCwd を渡さないこと。
  it('does not pin a workspace on panes for a single-workspace daemon', () => {
    // The pane provider must get no `workspaceCwd` prop (it falls back to the
    // provider's primary cwd) so a deep-linked pane never re-attaches when the
    // session list resolves — today's behavior, unchanged.
    // （ペインのプロバイダーには `workspaceCwd` を渡してはならない（プロバイダーの主 cwd が使われる）。
    // そうすれば直接リンクしたペインが一覧の取得後に接続し直すことはない。従来どおりの挙動。）
    render({ sessionIds: ['s1'] });
    const provider = container!.querySelector('[data-session="s1"]');
    expect(provider?.getAttribute('data-workspace')).toBeNull();
  });

  // 【補足】ピッカーを開いたら他ワークスペースの一覧も再取得すること。
  it('re-queries other workspaces when the picker opens', async () => {
    connectionState.capabilities = MULTI_WORKSPACE_CAPS;
    setOtherWorkspace({
      sessions: {
        '/wsB': [
          { sessionId: 'b1', workspaceCwd: '/wsB', displayName: 'Beta' },
        ],
      },
      queriedCwds: ['/wsB'],
      notReadyCwds: [],
    });
    render({ sessionIds: ['s1'] });
    await flushAsync();
    openPicker();
    await flushAsync();
    // Opening the picker reloads the other-workspace list so it never offers a
    // stale set (mirrors the primary `reload()` on picker open).
    // （ピッカーを開くと他ワークスペースの一覧を再読み込みし、古い一覧を出さないようにする
    // （ピッカーを開くときの主一覧の `reload()` と同じ）。）
    expect(reloadOtherMock).toHaveBeenCalledTimes(1);
  });

  // 【補足】プランモード操作の表示指定（未指定は false 扱い）が全ペインへそのまま渡ること。
  it.each([undefined, false, true])(
    'passes explicit Plan visibility to every pane: %s',
    (planControlVisible) => {
      render({ sessionIds: ['s1', 's2'], planControlVisible });
      const panes = container!.querySelectorAll('[data-testid="chat-pane"]');
      expect(panes).toHaveLength(2);
      for (const pane of panes) {
        expect(pane.getAttribute('data-plan-visible')).toBe(
          String(planControlVisible ?? false),
        );
      }
    },
  );

  // 【補足】ホストが渡したペインヘッダー用の描画関数 renderPaneHeaderActions が各 ChatPane へ渡ること。
  it('passes renderPaneHeaderActions through to each ChatPane', () => {
    render({
      sessionIds: ['s1', 's2'],
      renderPaneHeaderActions: (info: {
        sessionId: string;
        workspaceCwd?: string;
      }) => (
        <button type="button" data-testid={`host-${info.sessionId}`}>
          host
        </button>
      ),
    });
    expect(
      container!.querySelectorAll('[data-testid="pane-header-slot"]'),
    ).toHaveLength(2);
    // The mock ChatPane invokes the renderer with a stand-in session id; the
    // important contract is that SplitView forwards the prop at all.
    // （モックの ChatPane は代用のセッション ID で描画関数を呼ぶ。重要な契約は、SplitView がこの prop を転送することそのもの。）
    expect(
      container!.querySelectorAll('[data-testid="host-from-props"]'),
    ).toHaveLength(2);
  });

  // 【補足】onOpenGoals（目標パネルを開くコールバック）が渡されたときだけ全ペインへ転送し、
  // 渡されていなければ転送しないこと。
  it('forwards onOpenGoals to every ChatPane, and only when wired', () => {
    // ChatPane.test pins the pane-to-strip hop; this pins the SplitView hop
    // so deleting `onOpenGoals={onOpenGoals}` in SplitView reds a case.
    // （ChatPane.test はペインから帯（strip）への受け渡しを固定している。こちらは SplitView での受け渡しを固定し、
    // SplitView の `onOpenGoals={onOpenGoals}` を削除するとテストが失敗するようにする。）
    const onOpenGoals = vi.fn();
    render({ sessionIds: ['s1', 's2'], onOpenGoals });
    const wired = panes();
    expect(wired).toHaveLength(2);
    for (const pane of wired) {
      expect(pane.getAttribute('data-open-goals')).toBe('true');
    }
    const buttons = container!.querySelectorAll<HTMLButtonElement>(
      '[data-testid="pane-open-goals"]',
    );
    expect(buttons).toHaveLength(2);
    act(() => {
      buttons[0].click();
      buttons[1].click();
    });
    expect(onOpenGoals).toHaveBeenCalledTimes(2);

    rerender({ sessionIds: ['s1', 's2'] });
    for (const pane of panes()) {
      expect(pane.getAttribute('data-open-goals')).toBe('false');
    }
    expect(
      container!.querySelector('[data-testid="pane-open-goals"]'),
    ).toBeNull();
  });

  // 【補足】アーカイブ/削除されて一覧（アクティブなカタログ）から消えたセッションのペインを自動で削除する
  // （prune）機能のテスト群。現在のセッション（主接続の s3）は prune の対象外。
  describe('prunes panes whose session left the active catalog', () => {
    // 【補足】非制御モードで、一覧から消えたセッション s1 のペインだけが削除され、他は残ること。
    it('prunes the archived pane and keeps the rest (uncontrolled)', async () => {
      render(); // seeds the current session (s3) （現在のセッション s3 で初期化される）
      await flushAsync();
      openPicker();
      const option = Array.from(
        container!.querySelectorAll<HTMLButtonElement>(
          '[role="option"] button',
        ),
      ).find((button) => button.textContent === 'One')!;
      act(() => option.click());
      expect(titles()).toEqual(['Three', 'One']);
      // The daemon archives session s1 (a non-current pane): the catalog
      // invalidation drops it from the settled active list. The current
      // session (s3) is exempt from pruning — archiving it keeps its pane
      // (showing the terminal error the provider reports) rather than closing
      // the pane the user is looking at.
      //
      // 日本語
      // デーモンがセッション s1（現在のセッションではないペイン）をアーカイブする: カタログの無効化により、
      // 確定済みのアクティブ一覧から消える。現在のセッション（s3）は prune の対象外で、アーカイブされても
      // （利用者が見ているペインを閉じるのではなく）ペインを残し、プロバイダーが報告する終端エラーを表示する。
      await pushCatalog(sessionsState.filter((s) => s.sessionId !== 's1'));
      expect(titles()).toEqual(['Three']);
    });

    // 【補足】制御モードでは、prune 後のペイン集合を onPanesChange で親へ報告すること。
    it('reports the pruned pane set to the parent (controlled)', async () => {
      const onPanesChange = vi.fn();
      render({ sessionIds: ['s1', 's2'], onPanesChange });
      await flushAsync();
      await pushCatalog(sessionsState.filter((s) => s.sessionId !== 's2'));
      expect(onPanesChange).toHaveBeenLastCalledWith(['s1']);
    });

    // 【補足】最後のペインが prune されたら分割ビューを抜ける（onExit）こと。
    it('exits the split when the last pane leaves the active catalog', async () => {
      // The seed pane is the current session, which is exempt from pruning —
      // close it first, leaving a non-current pane as the last one.
      // （初期ペインは prune 対象外の現在のセッションなので、先にそれを閉じ、現在のセッションでないペインを最後の 1 つにする。）
      const onExit = vi.fn();
      render({ onExit });
      await flushAsync();
      openPicker();
      const option = Array.from(
        container!.querySelectorAll<HTMLButtonElement>(
          '[role="option"] button',
        ),
      ).find((button) => button.textContent === 'One')!;
      act(() => option.click());
      // Close the seed (current) pane: one pane remains, so no exit yet.
      // （初期（現在の）ペインを閉じる。ペインが 1 つ残るので、まだ抜けない。）
      act(() => {
        const close = container!.querySelector('[data-testid="pane-close"]');
        close!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(titles()).toEqual(['One']);
      expect(onExit).not.toHaveBeenCalled();
      // The last remaining pane is a non-current session: archiving it prunes
      // it and the split exits to the session overview.
      // （最後に残ったペインは現在のセッションではないので、アーカイブされると prune され、分割ビューはセッション一覧へ抜ける。）
      await pushCatalog(sessionsState.filter((s) => s.sessionId !== 's1'));
      expect(onExit).toHaveBeenCalledTimes(1);
    });

    // 【補足】一覧が最初に確定するまでは、未知の ID（s9）のペインでも prune しないこと。確定後に初めて prune する。
    it('waits for the active list to settle before pruning', async () => {
      const onPanesChange = vi.fn();
      render({ sessionIds: ['s9'], onPanesChange });
      // Before the first settled page an unknown id must not be pruned.
      // （最初のページが確定する前は、未知の ID を prune してはならない。）
      expect(onPanesChange).not.toHaveBeenCalled();
      await flushAsync();
      expect(onPanesChange).toHaveBeenLastCalledWith([]);
    });

    // 【補足】主一覧に無くても、他ワークスペースの一覧にあるセッションのペインは残すこと。
    it('keeps a pane whose session is listed by another workspace', async () => {
      connectionState.capabilities = MULTI_WORKSPACE_CAPS;
      setOtherWorkspace({
        sessions: {
          '/wsB': [
            { sessionId: 'b1', workspaceCwd: '/wsB', displayName: 'Beta' },
          ],
        },
        queriedCwds: ['/wsB'],
        notReadyCwds: [],
      });
      render({ sessionIds: ['s1', 'b1'] });
      await flushAsync();
      expect(titles()).toEqual(['One', 'Beta']);
      expect(panes()).toHaveLength(2);
    });

    // 【補足】他ワークスペースの一覧を読み込み中の間は、主一覧に無いというだけで prune しないこと。
    it('does not prune a pane while other-workspace lists are still loading', async () => {
      connectionState.capabilities = MULTI_WORKSPACE_CAPS;
      const onPanesChange = vi.fn();
      // b1 is not in the primary list: while the /wsB page is still in flight
      // the pane must not be pruned on that gap alone.
      // （b1 は主一覧に無い。/wsB のページを取得中の間は、その欠落だけを理由にペインを prune してはならない。）
      setOtherWorkspace({
        sessions: {},
        loading: true,
        queriedCwds: ['/wsB'],
        notReadyCwds: [],
      });
      render({ sessionIds: ['s1', 'b1'], onPanesChange });
      await flushAsync();
      expect(onPanesChange).not.toHaveBeenCalled();
      setOtherWorkspace({
        sessions: {
          '/wsB': [
            { sessionId: 'b1', workspaceCwd: '/wsB', displayName: 'Beta' },
          ],
        },
        loading: false,
        queriedCwds: ['/wsB'],
        notReadyCwds: [],
      });
      await flushAsync();
      // Settled and present: still nothing to prune.
      // （確定し、存在している: やはり prune するものは無い。）
      expect(onPanesChange).not.toHaveBeenCalled();
      expect(titles()).toEqual(['One', 'Beta']);
    });

    // 【補足】副ワークスペースの（完全な）一覧からセッションが消えたら、そのペインを prune すること。
    it('prunes a pane whose other-workspace session left that list', async () => {
      connectionState.capabilities = MULTI_WORKSPACE_CAPS;
      const onPanesChange = vi.fn();
      setOtherWorkspace({
        sessions: {
          '/wsB': [
            { sessionId: 'b1', workspaceCwd: '/wsB', displayName: 'Beta' },
          ],
        },
        queriedCwds: ['/wsB'],
        notReadyCwds: [],
      });
      render({ sessionIds: ['s1', 'b1'], onPanesChange });
      await flushAsync();
      // b1 vanishes from the /wsB list (archived there): the page settled
      // complete, so its workspace can prove absence — prune.
      // （b1 が /wsB の一覧から消える（そちらでアーカイブされた）。ページは完全な状態で確定したので、
      // そのワークスペースで不在を証明できる — prune する。）
      setOtherWorkspace({
        sessions: { '/wsB': [] },
        queriedCwds: ['/wsB'],
        notReadyCwds: [],
      });
      await flushAsync();
      expect(onPanesChange).toHaveBeenLastCalledWith(['s1']);
    });

    // 【補足】スタンドアロンセッション機能（standalone_sessions_v1）があるデーモンでは、一覧に無いセッションを
    // getStandaloneSession で個別確認し、存在すると分かればペインを残すこと。
    it('keeps a pane the standalone probe confirms alive', async () => {
      connectionState.capabilities = {
        features: ['standalone_sessions_v1'],
        workspaceCwd: '/w',
      };
      workspaceClient.getStandaloneSession.mockResolvedValue({
        sessionId: 'st1',
      });
      const onPanesChange = vi.fn();
      render({ sessionIds: ['st1'], onPanesChange });
      await flushAsync();
      expect(workspaceClient.getStandaloneSession).toHaveBeenCalledWith('st1');
      expect(onPanesChange).not.toHaveBeenCalled();
      expect(panes()).toHaveLength(1);
    });

    // 【補足】個別確認が 404（standalone_session_not_found）なら不在確定として prune すること。
    it('prunes a pane whose standalone probe answers not-found', async () => {
      connectionState.capabilities = {
        features: ['standalone_sessions_v1'],
        workspaceCwd: '/w',
      };
      // The default probe mock answers 404 standalone_session_not_found.
      // （既定の確認用モックは 404 standalone_session_not_found を返す。）
      const onPanesChange = vi.fn();
      render({ sessionIds: ['st1'], onPanesChange });
      await flushAsync();
      expect(onPanesChange).toHaveBeenLastCalledWith([]);
    });

    // 【補足】個別確認の実行中に一覧が再度更新されても、重複して確認を出さず実行中の要求に合流すること。
    it('joins an in-flight probe when another commit lands mid-probe', async () => {
      // A commit landing while the probe is still in flight must join the
      // running request, not fire a duplicate.
      // （確認がまだ実行中の間に届いた更新は、実行中の要求に合流しなければならず、重複して発行してはならない。）
      connectionState.capabilities = {
        features: ['standalone_sessions_v1'],
        workspaceCwd: '/w',
      };
      let settleProbe: (() => void) | undefined;
      const probeGate = new Promise<void>((resolve) => {
        settleProbe = resolve;
      });
      workspaceClient.getStandaloneSession = vi.fn(() => probeGate);
      const onPanesChange = vi.fn();
      render({ sessionIds: ['st1'], onPanesChange });
      await flushAsync();
      expect(workspaceClient.getStandaloneSession).toHaveBeenCalledTimes(1);
      // A second catalog commit lands mid-probe.
      // （確認の途中で 2 回目のカタログ更新が届く。）
      await pushCatalog(sessionsState.filter((s) => s.sessionId !== 's4'));
      expect(workspaceClient.getStandaloneSession).toHaveBeenCalledTimes(1);
      act(() => settleProbe!());
      await flushAsync();
      // Resolved alive: the pane is kept and nothing was reported.
      // （存在すると判明: ペインは残され、何も報告されない。）
      expect(onPanesChange).not.toHaveBeenCalled();
      expect(panes()).toHaveLength(1);
    });

    // 【補足】409 standalone_session_conflict は確定的な回答なのでペインを残し、その判定をキャッシュして再確認しないこと。
    it('keeps a pane and stops re-probing on a deterministic standalone conflict', async () => {
      // A 409 standalone_session_conflict is deterministic (the daemon knows
      // the id but refuses to serve it standalone): the pane is kept and the
      // verdict is cached, so later commits must not re-probe it.
      // （409 standalone_session_conflict は確定的な回答である（デーモンはその ID を知っているが、スタンドアロンとしての
      // 提供を拒否している）。ペインは残し、判定をキャッシュするので、以降の更新で再確認してはならない。）
      connectionState.capabilities = {
        features: ['standalone_sessions_v1'],
        workspaceCwd: '/w',
      };
      workspaceClient.getStandaloneSession = vi.fn(async () => {
        throw new DaemonHttpError(
          409,
          {
            error: 'standalone session conflict',
            code: 'standalone_session_conflict',
          },
          'standalone session conflict',
        );
      });
      const onPanesChange = vi.fn();
      render({ sessionIds: ['st1'], onPanesChange });
      await flushAsync();
      expect(onPanesChange).not.toHaveBeenCalled();
      expect(panes()).toHaveLength(1);
      await pushCatalog(sessionsState.filter((s) => s.sessionId !== 's4'));
      expect(workspaceClient.getStandaloneSession).toHaveBeenCalledTimes(1);
    });

    // 【補足】個別確認が一時的な失敗（ネットワークエラー）ならペインを残し、判定はキャッシュせず次の更新で再確認すること。
    it('keeps a pane when the standalone probe fails transiently', async () => {
      connectionState.capabilities = {
        features: ['standalone_sessions_v1'],
        workspaceCwd: '/w',
      };
      workspaceClient.getStandaloneSession.mockRejectedValue(
        new Error('network down'),
      );
      const onPanesChange = vi.fn();
      render({ sessionIds: ['st1'], onPanesChange });
      await flushAsync();
      expect(onPanesChange).not.toHaveBeenCalled();
      expect(panes()).toHaveLength(1);
      // A transient failure records no verdict: the next commit must re-probe
      // (caching the failure as 'alive' would make the pane unprunable).
      // （一時的な失敗は判定を記録しない。次の更新では再確認しなければならない
      // （失敗を「存在する」としてキャッシュすると、そのペインは二度と prune できなくなる）。）
      await pushCatalog(sessionsState.filter((s) => s.sessionId !== 's4'));
      expect(workspaceClient.getStandaloneSession).toHaveBeenCalledTimes(2);
      expect(panes()).toHaveLength(1);
    });

    // --- Page-completeness guards (R1-1): an absence from an incomplete page
    // is not proof a session is gone, so the prune must wait. Each case below
    // marks the settled page incomplete and asserts the prune does NOT fire.
    // （--- ページ完全性のガード（R1-1）: 不完全なページに無いことは、セッションが消えた証拠にならないので、
    // prune は待たなければならない。以下の各ケースは確定ページを不完全とマークし、prune が起きないことを確認する。）

    // 【補足】確定ページが件数上限で切り詰められている（truncated）間は prune しないこと。
    it('does not prune while the settled page is truncated (bounded)', async () => {
      primaryPageMeta = { truncated: true };
      const onPanesChange = vi.fn();
      render({ sessionIds: ['s1', 's2'], onPanesChange });
      await flushAsync();
      // s2 leaves the (bounded) page, but the page was truncated: a session can
      // simply have fallen off it. Absence is not proof of removal.
      // （s2 が（件数上限のある）ページから消えるが、ページは切り詰められていた。セッションが単にページから
      // こぼれただけかもしれない。不在は削除の証拠ではない。）
      await pushCatalog(sessionsState.filter((s) => s.sessionId !== 's2'));
      expect(onPanesChange).not.toHaveBeenCalled();
    });

    // 【補足】確定ページに続きのカーソル（nextCursor）がある間は prune しないこと。
    it('does not prune while the settled page has a nextCursor', async () => {
      primaryPageMeta = { nextCursor: 'cursor-2' };
      const onPanesChange = vi.fn();
      render({ sessionIds: ['s1', 's2'], onPanesChange });
      await flushAsync();
      // A nextCursor means more results exist beyond this page: absence is not
      // proof of removal.
      // （nextCursor があるということは、このページの先にも結果がある。不在は削除の証拠ではない。）
      await pushCatalog(sessionsState.filter((s) => s.sessionId !== 's2'));
      expect(onPanesChange).not.toHaveBeenCalled();
    });

    // 【補足】ライブ情報との統合に失敗したページ（liveMergeFailed）では prune しないこと。
    it('does not prune while the settled page liveMergeFailed', async () => {
      primaryPageMeta = { liveMergeFailed: true };
      const onPanesChange = vi.fn();
      render({ sessionIds: ['s1', 's2'], onPanesChange });
      await flushAsync();
      // A merge that failed partway is missing sessions for a reason other than
      // archiving: absence is not proof of removal.
      // （途中で失敗した統合では、アーカイブ以外の理由でセッションが欠けている。不在は削除の証拠ではない。）
      await pushCatalog(sessionsState.filter((s) => s.sessionId !== 's2'));
      expect(onPanesChange).not.toHaveBeenCalled();
    });

    // 【補足】副ワークスペースが信頼されなくなって一覧から消えても、そのペイン（b1）は残し（タイトル・詳細も
    // 最後に見た情報で維持）、一方で完全な主一覧から消えた s2 は prune すること。
    it('prunes a stale primary pane while a stopped-workspace pane stays resolvable', async () => {
      // /wsB is non-primary but untrusted: the fan-out never queries it, so a
      // session there could still be a live pane — but that may only protect
      // b1's pane, not block the prune of a primary-workspace pane whose
      // absence the (complete) primary page does prove.
      // （/wsB は副ワークスペースだが信頼されていない。fan-out はそこへ問い合わせないので、そこにあるセッションは
      // まだ生きたペインかもしれない。ただしそれで守れるのは b1 のペインだけであり、（完全な）主ページで不在が
      // 証明された主ワークスペースのペインの prune を妨げてはならない。）
      connectionState.capabilities = MULTI_WORKSPACE_CAPS;
      setOtherWorkspace({
        sessions: {
          '/wsB': [
            { sessionId: 'b1', workspaceCwd: '/wsB', displayName: 'Beta' },
          ],
        },
        queriedCwds: ['/wsB'],
        notReadyCwds: [],
      });
      const onPanesChange = vi.fn();
      render({ sessionIds: ['s1', 's2', 'b1'], onPanesChange });
      await flushAsync();
      expect(titles()).toEqual(['One', 'Two', 'Beta']);
      // The daemon flips /wsB untrusted: the fan-out stops querying it and the
      // merged list loses b1. Its absence from our list proves nothing (we no
      // longer cover that workspace), but s2 left the complete primary page:
      // it is pruned, while b1's pane — title and session details — survives.
      // （デーモンが /wsB を未信頼に切り替える: fan-out はそこへの問い合わせを止め、統合一覧から b1 が消える。
      // 一覧に無いことは何も証明しない（そのワークスペースはもう対象外）が、s2 は完全な主ページから消えた。
      // s2 は prune され、b1 のペイン（タイトルとセッション詳細）は残る。）
      connectionState.capabilities = {
        ...MULTI_WORKSPACE_CAPS,
        workspaces: [
          { id: 'w0', cwd: '/w', primary: true, trusted: true },
          { id: 'w1', cwd: '/wsB', primary: false, trusted: false },
        ],
      };
      setOtherWorkspace({ sessions: {}, queriedCwds: [], notReadyCwds: [] });
      await pushCatalog(sessionsState.filter((s) => s.sessionId !== 's2'));
      expect(onPanesChange).toHaveBeenLastCalledWith(['s1', 'b1']);
      // The parent acks the prune by re-seeding the pane set without s2.
      // （親は s2 を除いたペイン集合を渡し直して prune を受け入れる。）
      act(() => {
        root!.render(
          <I18nProvider language="en">
            <SplitView
              sessionIds={['s1', 'b1']}
              onPanesChange={onPanesChange}
              onExit={() => {}}
            />
          </I18nProvider>,
        );
      });
      await flushAsync();
      // b1's pane — title and session details — survives from the last-seen
      // summary even though its workspace is no longer advertised.
      // （b1 のペイン（タイトルとセッション詳細）は、そのワークスペースがもう公開されていなくても、最後に見た要約から維持される。）
      expect(titles()).toEqual(['One', 'Beta']);
      expect(sessionDetails()).toEqual(['s1', 'b1']);
    });

    // 【補足】ワークスペースが capabilities から消えた（停止中・移行中など）場合、そのワークスペースのペインは
    // 直接 prune せず残すこと（個別確認の候補にはなる）。
    it('keeps panes whose workspace stopped being advertised', async () => {
      // The daemon stops advertising /wsB (draining/transitioning/blocked
      // filters internal entries out of capabilities): the fan-out drops its
      // snapshot in the same update, so b1's absence from the merged list
      // proves nothing — outside the coverage, the pane is a probe candidate,
      // never a direct prune.
      //
      // 日本語
      // デーモンが /wsB を公開しなくなる（draining/transitioning/blocked の状態では内部エントリが capabilities から
      // 除外される）。fan-out も同じ更新でそのスナップショットを捨てるので、統合一覧に b1 が無いことは何も証明しない。
      // 対象範囲外のペインは個別確認の候補であって、直接 prune されることはない。
      connectionState.capabilities = MULTI_WORKSPACE_CAPS;
      setOtherWorkspace({
        sessions: {
          '/wsB': [
            { sessionId: 'b1', workspaceCwd: '/wsB', displayName: 'Beta' },
          ],
        },
        queriedCwds: ['/wsB'],
        notReadyCwds: [],
      });
      const onPanesChange = vi.fn();
      render({ sessionIds: ['s1', 'b1'], onPanesChange });
      await flushAsync();
      connectionState.capabilities = {
        features: [],
        workspaceCwd: '/w',
        workspaces: [{ id: 'w0', cwd: '/w', primary: true, trusted: true }],
      };
      setOtherWorkspace({ sessions: {}, queriedCwds: [], notReadyCwds: [] });
      await pushCatalog(sessionsState);
      expect(onPanesChange).not.toHaveBeenCalled();
      expect(panes()).toHaveLength(2);
    });

    // 【補足】副ワークスペースが「未準備（not-ready）」と報告されている間は、そこから消えたセッションのペインを prune しないこと。
    it('does not prune a fan-out pane whose cwd is not-ready', async () => {
      // Readiness is positive proof per cwd: a not-ready workspace cannot
      // prove absence. Which page states make a cwd not-ready (truncated,
      // nextCursor, liveMergeFailed, stale, errored, never landed) is pinned
      // in the hook's own suite against the real catalog store.
      //
      // 日本語
      // 準備完了は cwd ごとの積極的な証拠である。未準備のワークスペースでは不在を証明できない。どのページ状態で cwd が
      // 未準備になるか（truncated、nextCursor、liveMergeFailed、stale、errored、一度も届いていない）は、
      // フック自身のテストで本物のカタログストアに対して固定済み。
      connectionState.capabilities = MULTI_WORKSPACE_CAPS;
      setOtherWorkspace({
        sessions: {
          '/wsB': [
            { sessionId: 'b1', workspaceCwd: '/wsB', displayName: 'Beta' },
          ],
        },
        queriedCwds: ['/wsB'],
        notReadyCwds: [],
      });
      const onPanesChange = vi.fn();
      render({ sessionIds: ['s1', 'b1'], onPanesChange });
      await flushAsync();
      setOtherWorkspace({
        sessions: { '/wsB': [] },
        queriedCwds: ['/wsB'],
        notReadyCwds: ['/wsB'],
      });
      await flushAsync();
      expect(onPanesChange).not.toHaveBeenCalled();
      expect(panes()).toHaveLength(2);
    });

    // 【補足】主一覧のページが stale（再検証中）または errored（更新失敗後に保持）の間は prune しないこと。
    it.each([
      ['stale (mid-revalidation)', { stale: true }],
      ['errored (retained after a failed refresh)', { error: new Error('x') }],
    ])('does not prune while the settled page is %s', async (_label, meta) => {
      // A retained page is not a fresh answer from the daemon: absence from
      // it proves nothing. Stale-without-error is the common state — the
      // store marks the page stale at the start of every refresh.
      // （保持されているページはデーモンからの最新の回答ではないので、そこに無いことは何も証明しない。
      // エラー無しの stale はよくある状態で、ストアは更新を始めるたびにページを stale とマークする。）
      primaryPageMeta = meta;
      const onPanesChange = vi.fn();
      render({ sessionIds: ['s1', 's2'], onPanesChange });
      await flushAsync();
      await pushCatalog(sessionsState.filter((s) => s.sessionId !== 's2'));
      expect(onPanesChange).not.toHaveBeenCalled();
    });

    // 【補足】ページが不完全でも、ペイン自身のプロバイダーが終端的な session_archived（409）を受け取った場合は、
    // それをペイン単位の確かな証拠として prune すること。
    it.each([
      ['a nextCursor', { nextCursor: 'cursor-2' }],
      ['truncated', { truncated: true }],
      ['liveMergeFailed', { liveMergeFailed: true }],
      ['stale', { stale: true }],
      ['errored', { error: new Error('refresh failed') }],
    ])(
      'prunes a terminal-archived pane while the page has %s',
      async (_label, meta) => {
        // List-based inference is off the table, but a pane whose own
        // provider parked on the daemon's terminal session_archived answer
        // (409) is an authoritative per-pane signal: prune it.
        // （一覧に基づく推論は使えないが、自身のプロバイダーがデーモンの終端的な session_archived 応答（409）で
        // 止まったペインは、ペイン単位の信頼できる合図である: prune する。）
        primaryPageMeta = meta;
        const onPanesChange = vi.fn();
        render({ sessionIds: ['s1', 's2'], onPanesChange });
        await flushAsync();
        await pushCatalog(sessionsState.filter((s) => s.sessionId !== 's2'));
        expect(onPanesChange).not.toHaveBeenCalled();
        terminalArchived.add('s2');
        rerender({ sessionIds: ['s1', 's2'], onPanesChange });
        expect(onPanesChange).toHaveBeenLastCalledWith(['s1']);
      },
    );

    // 【補足】非制御モードでも、終端的なアーカイブ応答を受けたペインを prune すること。
    it('prunes a terminal-archived pane in an uncontrolled split', async () => {
      primaryPageMeta = { nextCursor: 'cursor-2' };
      render(); // seeds the current session (s3) （現在のセッション s3 で初期化される）
      await flushAsync();
      openPicker();
      const option = Array.from(
        container!.querySelectorAll<HTMLButtonElement>(
          '[role="option"] button',
        ),
      ).find((button) => button.textContent === 'One')!;
      act(() => option.click());
      expect(titles()).toEqual(['Three', 'One']);
      terminalArchived.add('s1');
      rerender();
      expect(titles()).toEqual(['Three']);
    });

    // 【補足】ペインが停止状態から復帰（セッションが復元）したら終端マークを外し、その後の不完全なページの更新で
    // 古いマークに基づいて prune しないこと。
    it('drops the terminal mark when the pane un-parks', async () => {
      // A parent that does not apply the prune keeps the pane mounted. Once
      // its provider leaves the parked state (the session was restored), a
      // later incomplete-page commit must not prune it on a sticky mark.
      // （prune を適用しない親ではペインがマウントされたまま残る。そのプロバイダーが停止状態を抜けたら
      // （セッションが復元された）、後の不完全なページの更新で、残ったマークを理由に prune してはならない。）
      primaryPageMeta = { nextCursor: 'cursor-2' };
      const onPanesChange = vi.fn();
      render({ sessionIds: ['s1', 's2'], onPanesChange });
      await flushAsync();
      terminalArchived.add('s2');
      rerender({ sessionIds: ['s1', 's2'], onPanesChange });
      expect(onPanesChange).toHaveBeenLastCalledWith(['s1']);
      terminalArchived.delete('s2');
      rerender({ sessionIds: ['s1', 's2'], onPanesChange });
      onPanesChange.mockClear();
      await pushCatalog(sessionsState.filter((s) => s.sessionId !== 's4'));
      expect(onPanesChange).not.toHaveBeenCalled();
    });

    // 【補足】以前の個別確認で「存在する」とキャッシュされていても、ペイン自身が終端的なアーカイブ応答を受けたら
    // そちらを優先して prune すること。
    it('prunes a terminal-archived pane on a complete page despite a cached alive verdict', async () => {
      // An archived standalone session's probe can have answered alive before
      // the archive. The pane's own terminal answer supersedes the cached
      // verdict instead of short-circuiting on it.
      // （アーカイブされたスタンドアロンセッションの確認は、アーカイブ前に「存在する」と答えていた可能性がある。
      // ペイン自身の終端的な回答は、キャッシュされた判定で打ち切られることなく、それより優先される。）
      connectionState.capabilities = {
        features: ['standalone_sessions_v1'],
        workspaceCwd: '/w',
      };
      workspaceClient.getStandaloneSession.mockResolvedValue({
        sessionId: 'st1',
      });
      const onPanesChange = vi.fn();
      render({ sessionIds: ['s1', 'st1'], onPanesChange });
      await flushAsync();
      expect(workspaceClient.getStandaloneSession).toHaveBeenCalledTimes(1);
      expect(onPanesChange).not.toHaveBeenCalled();
      terminalArchived.add('st1');
      rerender({ sessionIds: ['s1', 'st1'], onPanesChange });
      await flushAsync();
      expect(onPanesChange).toHaveBeenLastCalledWith(['s1']);
    });

    // 【補足】現在のセッション（主接続の s3）は、終端的なアーカイブ応答で停止しても、一覧が不完全でも完全でも
    // 決して prune しないこと。
    it('never prunes the current session parked on its terminal answer', async () => {
      // The provider clears `connection.sessionId` when the current session
      // parks on session_archived: the seed pane keeps its exemption through
      // the park, on an incomplete page and on a complete one.
      // （現在のセッションが session_archived で停止すると、プロバイダーは `connection.sessionId` を消す。
      // それでも初期ペインは停止中も除外対象のままであり、ページが不完全でも完全でも同じである。）
      primaryPageMeta = { nextCursor: 'cursor-2' };
      const onPanesChange = vi.fn();
      const onExit = vi.fn();
      render({ sessionIds: ['s3', 's1'], onPanesChange, onExit });
      await flushAsync();
      terminalArchived.add('s3');
      connectionState = {
        ...connectionState,
        sessionId: undefined,
        status: 'disconnected',
        errorStatus: 409,
        sessionArchived: true,
      };
      rerender({ sessionIds: ['s3', 's1'], onPanesChange, onExit });
      await flushAsync();
      expect(onPanesChange).not.toHaveBeenCalled();
      primaryPageMeta = {};
      await pushCatalog(sessionsState.filter((s) => s.sessionId !== 's3'));
      expect(onPanesChange).not.toHaveBeenCalled();
      expect(onExit).not.toHaveBeenCalled();
      expect(panes()).toHaveLength(2);
    });

    // 【補足】準備完了はワークスペースごとに判定する。/wsB が未準備でも、準備完了で空になった /wsC の c1 は prune し、
    // b1 は残すこと。
    it('prunes a ready fan-out pane while a sibling workspace is not ready', async () => {
      // Readiness is per-cwd: /wsB not being ready must not shield c1 in the
      // (ready, empty) /wsC — a fan-out-wide "any not-ready blocks everything"
      // gate would keep the pruned pane open.
      // （準備完了は cwd ごと: /wsB が未準備であることが、（準備完了で空の）/wsC にある c1 をかばってはならない。
      // fan-out 全体で「どれか 1 つでも未準備なら全部止める」ガードにすると、prune されるべきペインが残ってしまう。）
      connectionState.capabilities = {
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
          {
            id: 'w2',
            cwd: '/wsC',
            displayName: 'Ledger API',
            primary: false,
            trusted: true,
          },
        ],
      };
      setOtherWorkspace({
        sessions: {
          '/wsB': [
            { sessionId: 'b1', workspaceCwd: '/wsB', displayName: 'Beta' },
          ],
          '/wsC': [
            { sessionId: 'c1', workspaceCwd: '/wsC', displayName: 'Gamma' },
          ],
        },
        queriedCwds: ['/wsB', '/wsC'],
        notReadyCwds: [],
      });
      const onPanesChange = vi.fn();
      render({ sessionIds: ['s1', 'b1', 'c1'], onPanesChange });
      await flushAsync();
      // /wsB goes not-ready while /wsC settles empty: c1 is provably gone
      // (pruned), b1 is not provably gone (kept).
      // （/wsB は未準備になり、/wsC は空で確定する: c1 は不在が証明される（prune）、b1 は証明されない（残す）。）
      setOtherWorkspace({
        sessions: { '/wsC': [] },
        queriedCwds: ['/wsB', '/wsC'],
        notReadyCwds: ['/wsB'],
      });
      await flushAsync();
      expect(onPanesChange).toHaveBeenLastCalledWith(['s1', 'b1']);
    });

    // 【補足】制御モードで個別確認の実行中に利用者がペインを閉じた場合、確認完了後の prune 報告が
    // 古いペイン集合を基にして、閉じたペインを復活させないこと（親の state が最終的に ['s2'] になることを確認）。
    it('does not resurrect a pane the parent closed while a probe is in flight (controlled)', async () => {
      connectionState.capabilities = {
        features: ['standalone_sessions_v1'],
        workspaceCwd: '/w',
      };
      // stale1 is absent from the catalog; defer its probe so the prop can move
      // while it is in flight.
      // （stale1 はカタログに無い。その確認の完了を遅らせ、実行中に props が変わるようにする。）
      let settleProbe: ((reject: boolean) => void) | undefined;
      const probeGate = new Promise<void>((resolve, reject) => {
        settleProbe = (doReject) =>
          doReject
            ? reject(
                new DaemonHttpError(
                  404,
                  {
                    error: 'standalone session not found',
                    code: 'standalone_session_not_found',
                  },
                  'standalone session not found',
                ),
              )
            : resolve();
      });
      workspaceClient.getStandaloneSession = vi.fn(() => probeGate);
      // A stateful parent: what it holds after the round is the truth — a
      // report that resurrects a closed pane sticks, because nothing stale is
      // left to re-trigger the reconcile afterwards.
      // （状態を持つ親: 一連の処理の後に親が保持しているものが真実である。閉じたペインを復活させる報告は
      // そのまま定着してしまう。後で突き合わせを再実行させる古い要素が何も残らないからである。）
      let parentIds: string[] = ['stale1', 's2', 's3'];
      function Parent() {
        const [ids, setIds] = React.useState<string[]>(['stale1', 's2', 's3']);
        parentIds = ids;
        return (
          <SplitView
            sessionIds={ids}
            onPanesChange={setIds}
            onExit={() => {}}
          />
        );
      }
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      act(() => {
        root!.render(
          <I18nProvider language="en">
            <Parent />
          </I18nProvider>,
        );
      });
      await flushAsync();
      // The probe for stale1 is in flight. The user closes the s3 pane with a
      // real (un-act()ed) click: the prop render commits and paneIdsRef —
      // which tracks the prop-derived pane set in controlled mode — refreshes
      // before the probe's continuation microtask runs.
      //
      // 日本語
      // stale1 の確認は実行中。利用者が s3 のペインを本物の（act() で包まない）クリックで閉じる: props による描画が
      // 確定し、paneIdsRef（制御モードで props 由来のペイン集合を追跡する）が、確認の続きのマイクロタスクより先に更新される。
      const closes = container!.querySelectorAll('[data-testid="pane-close"]');
      closes[2].dispatchEvent(new MouseEvent('click', { bubbles: true }));
      settleProbe!(true);
      await flushAsync();
      // s3 must stay closed: a stale state mirror (the pre-fix read) would
      // have reported ['s2', 's3'], resurrecting the pane the user just
      // closed — permanently.
      // （s3 は閉じたままでなければならない。古い state の写し（修正前の読み取り）を使うと ['s2', 's3'] を報告し、
      // 利用者が閉じたばかりのペインを永久に復活させてしまう。）
      expect(parentIds).toEqual(['s2']);
    });

    // 【補足】デーモンにスタンドアロンセッション機能が無ければ個別確認をせず、一覧に無いペインを直接 prune すること。
    it('skips the standalone probe when the capability is absent', async () => {
      // Default capabilities carry no standalone_sessions_v1: the gate must skip
      // the probe entirely (no getStandaloneSession call) and prune the stale
      // pane directly.
      // （既定の capabilities には standalone_sessions_v1 が無い。ガードは確認を完全に省き
      // （getStandaloneSession を呼ばない）、古いペインを直接 prune しなければならない。）
      const onPanesChange = vi.fn();
      render({ sessionIds: ['st1'], onPanesChange });
      await flushAsync();
      expect(workspaceClient.getStandaloneSession).not.toHaveBeenCalled();
      expect(onPanesChange).toHaveBeenLastCalledWith([]);
    });

    // 【補足】現在のセッション s3 は一覧から消えても prune せず、タイトルと詳細も最後に見た情報で維持すること。
    it('never prunes the current session, even if it leaves the catalog', async () => {
      // connectionState.sessionId is 's3': the seed pane is the current
      // session, whose workspace the connection already knows. If it leaves
      // the catalog (archived), the provider shows the terminal error —
      // closing the pane the user is looking at is not the reconcile's job.
      //
      // 日本語
      // connectionState.sessionId は 's3'。初期ペインは現在のセッションで、そのワークスペースは接続が既に知っている。
      // それがカタログから消えた（アーカイブされた）場合はプロバイダーが終端エラーを表示する。利用者が見ている
      // ペインを閉じるのは突き合わせ処理の仕事ではない。
      const onPanesChange = vi.fn();
      render({ sessionIds: ['s3'], onPanesChange });
      await flushAsync();
      await pushCatalog(sessionsState.filter((s) => s.sessionId !== 's3'));
      expect(onPanesChange).not.toHaveBeenCalled();
      expect(panes()).toHaveLength(1);
      // The kept seed pane stays resolvable: title and session-details target
      // both survive via the last-seen summary fallback.
      // （残った初期ペインは解決可能なまま: タイトルとセッション詳細の対象は、最後に見た要約へのフォールバックで維持される。）
      expect(titles()).toEqual(['Three']);
      expect(sessionDetails()).toEqual(['s3']);
    });

    // 【補足】一度「不在」と回答された ID は判定をキャッシュし、以降の更新で再確認しない（prune の報告だけ繰り返す）こと。
    it('does not re-probe an id the probe already answered absent', async () => {
      // The absent verdict is deterministic (a workspace id is never a
      // standalone session), so a stale id that survives a round — e.g. the
      // parent does not apply the controlled prune — must not be re-probed
      // on every catalog commit (that would repeat the same 404 forever).
      //
      // 日本語
      // 不在の判定は確定的である（ワークスペースの ID がスタンドアロンセッションになることはない）。したがって、
      // 一連の処理を経ても残った古い ID（例: 親が制御モードの prune を適用しない）を、カタログ更新のたびに
      // 再確認してはならない（同じ 404 を永遠に繰り返すことになる）。
      connectionState.capabilities = {
        features: ['standalone_sessions_v1'],
        workspaceCwd: '/w',
      };
      workspaceClient.getStandaloneSession = vi.fn(async () => {
        throw new DaemonHttpError(
          404,
          {
            error: 'standalone session not found',
            code: 'standalone_session_not_found',
          },
          'standalone session not found',
        );
      });
      const onPanesChange = vi.fn();
      render({ sessionIds: ['st1'], onPanesChange });
      await flushAsync();
      expect(onPanesChange).toHaveBeenLastCalledWith([]);
      // Second catalog commit with the same absence: the verdict is cached,
      // so the prune is reported again without a second probe round trip.
      // （同じ不在を含む 2 回目のカタログ更新: 判定はキャッシュ済みなので、2 回目の確認の往復なしに prune を再報告する。）
      await pushCatalog(sessionsState.filter((s) => s.sessionId !== 's4'));
      expect(workspaceClient.getStandaloneSession).toHaveBeenCalledTimes(1);
      expect(onPanesChange).toHaveBeenCalledTimes(2);
    });

    // 【補足】存在が確認されたスタンドアロンセッションのペインは、以降の更新で再確認しないこと。
    it('does not re-probe a live standalone pane on later commits', async () => {
      // A live standalone pane is kept-but-stale (it never appears in a
      // workspace list): its successful probe is the definitive answer, so
      // later catalog commits must not re-probe it.
      // （生きているスタンドアロンのペインは「残すが一覧には無い」状態（ワークスペースの一覧に現れることはない）。
      // 確認の成功が最終的な答えなので、以降のカタログ更新で再確認してはならない。）
      connectionState.capabilities = {
        features: ['standalone_sessions_v1'],
        workspaceCwd: '/w',
      };
      workspaceClient.getStandaloneSession = vi.fn(async () => ({
        sessionId: 'st1',
      }));
      const onPanesChange = vi.fn();
      render({ sessionIds: ['st1'], onPanesChange });
      await flushAsync();
      // A live standalone pane: kept, and the verdict is recorded.
      // （生きているスタンドアロンのペイン: 残され、判定は記録される。）
      expect(onPanesChange).not.toHaveBeenCalled();
      expect(panes()).toHaveLength(1);
      await pushCatalog(sessionsState.filter((s) => s.sessionId !== 's4'));
      expect(workspaceClient.getStandaloneSession).toHaveBeenCalledTimes(1);
      expect(panes()).toHaveLength(1);
    });

    // 【補足】retryable: true 付きの 409 conflict（削除処理が保留中）は判定をキャッシュせず、次の更新で再確認し、
    // その後 404 になったら prune すること。
    it('re-probes a pane after a retryable standalone conflict', async () => {
      // A pending deletion journal answers 409 standalone_session_conflict
      // with retryable: true — "ask again". No verdict is cached: the next
      // commit re-probes, and once the journal clears the 404 prunes.
      // （保留中の削除ジャーナルは、retryable: true 付きの 409 standalone_session_conflict を返す ―「もう一度聞いて」の意味。
      // 判定はキャッシュされない: 次の更新で再確認し、ジャーナルが片付いて 404 になれば prune する。）
      connectionState.capabilities = {
        features: ['standalone_sessions_v1'],
        workspaceCwd: '/w',
      };
      const retryableConflict = new DaemonHttpError(
        409,
        {
          error: 'standalone session conflict',
          code: 'standalone_session_conflict',
          retryable: true,
        },
        'standalone session conflict',
      );
      workspaceClient.getStandaloneSession.mockRejectedValueOnce(
        retryableConflict,
      );
      const onPanesChange = vi.fn();
      render({ sessionIds: ['st1'], onPanesChange });
      await flushAsync();
      expect(onPanesChange).not.toHaveBeenCalled();
      await pushCatalog(sessionsState.filter((s) => s.sessionId !== 's4'));
      await flushAsync();
      expect(workspaceClient.getStandaloneSession).toHaveBeenCalledTimes(2);
      expect(onPanesChange).toHaveBeenLastCalledWith([]);
    });

    // 【補足】個別確認の回答が「アーカイブ済み」（200 で isArchived: true、または 409 session_archived）なら prune すること。
    it.each([
      [
        'a 200 summary marked archived',
        () =>
          workspaceClient.getStandaloneSession.mockResolvedValue({
            sessionId: 'st1',
            isArchived: true,
          }),
      ],
      [
        'a 409 session_archived',
        () =>
          workspaceClient.getStandaloneSession.mockRejectedValue(
            new DaemonHttpError(
              409,
              { error: 'session archived', code: 'session_archived' },
              'session archived',
            ),
          ),
      ],
    ])(
      'prunes a pane whose standalone probe answers %s',
      async (_label, arrange) => {
        connectionState.capabilities = {
          features: ['standalone_sessions_v1'],
          workspaceCwd: '/w',
        };
        arrange();
        const onPanesChange = vi.fn();
        render({ sessionIds: ['st1'], onPanesChange });
        await flushAsync();
        expect(onPanesChange).toHaveBeenLastCalledWith([]);
      },
    );

    // 【補足】副ワークスペースが未準備でペインのワークスペースが不明な間は、個別確認も prune もしないこと
    // （生きているワークスペースセッションも個別確認では not-found になるため、確認しても判断できない）。
    it('neither probes nor prunes an unknown-workspace pane while a fan-out workspace is not ready', async () => {
      // Cold mount: b1 lives in /wsB, whose page has not landed, so its cwd
      // is unknown. The probe cannot settle it — a live workspace session
      // answers not-found too — so it waits for the fan-out.
      // （初回マウント: b1 は /wsB にあるが、そのページはまだ届いていないので cwd が分からない。確認では決着しない
      // （生きているワークスペースのセッションも not-found を返す）ので、fan-out を待つ。）
      connectionState.capabilities = {
        ...MULTI_WORKSPACE_CAPS,
        features: ['standalone_sessions_v1'],
      };
      setOtherWorkspace({
        sessions: {},
        queriedCwds: ['/wsB'],
        notReadyCwds: ['/wsB'],
      });
      const onPanesChange = vi.fn();
      render({ sessionIds: ['b1'], onPanesChange });
      await flushAsync();
      await pushCatalog(sessionsState.filter((s) => s.sessionId !== 's4'));
      expect(workspaceClient.getStandaloneSession).not.toHaveBeenCalled();
      expect(onPanesChange).not.toHaveBeenCalled();
    });

    // 【補足】一度も一覧に出ていない（ワークスペース不明の）ペインは、主ページが不完全な間は prune しないこと。
    it.each([
      ['truncated', { truncated: true }],
      ['cursor-pending', { nextCursor: 'cursor-2' }],
      ['liveMergeFailed', { liveMergeFailed: true }],
      ['stale', { stale: true }],
      ['errored', { error: new Error('refresh failed') }],
    ])(
      'does not prune an unknown-workspace pane while the page is %s',
      async (_label, meta) => {
        // deep1 was never listed, so it has no known workspace: the page
        // completeness check is the only thing between it and a prune.
        // （deep1 は一度も一覧に出ていないので既知のワークスペースが無い。prune を防いでいるのはページの完全性チェックだけ。）
        primaryPageMeta = meta;
        const onPanesChange = vi.fn();
        render({ sessionIds: ['deep1'], onPanesChange });
        await flushAsync();
        expect(workspaceClient.getStandaloneSession).not.toHaveBeenCalled();
        expect(onPanesChange).not.toHaveBeenCalled();
      },
    );

    // 【補足】一覧に載っているセッションのペインは個別確認しないこと（不要なリクエストを出さない）。
    it('never probes panes the catalog still lists', async () => {
      connectionState.capabilities = {
        features: ['standalone_sessions_v1'],
        workspaceCwd: '/w',
      };
      workspaceClient.getStandaloneSession.mockResolvedValue({
        sessionId: 'x',
      });
      const onPanesChange = vi.fn();
      render({ sessionIds: ['s1', 's2'], onPanesChange });
      await flushAsync();
      expect(workspaceClient.getStandaloneSession).not.toHaveBeenCalled();
      await pushCatalog([...sessionsState]);
      expect(workspaceClient.getStandaloneSession).not.toHaveBeenCalled();
      expect(onPanesChange).not.toHaveBeenCalled();
    });

    // 【補足】副ワークスペース /wsB の現在のセッション x1（どの一覧にも無く、接続だけがワークスペースを知っている）が
    // 終端的なアーカイブ応答で停止しても、ペインが主ワークスペースに付け替えられて再マウントされないこと。
    it('keeps the seed pane in its workspace across a terminal park', async () => {
      // x1 is the current session in /wsB and appears in no list: only the
      // connection knows its workspace. Clearing `connection.sessionId` on
      // the park must not remount the pane under the primary workspace.
      // （x1 は /wsB の現在のセッションで、どの一覧にも現れない: そのワークスペースを知っているのは接続だけ。
      // 停止時に `connection.sessionId` が消されても、ペインを主ワークスペースで再マウントしてはならない。）
      connectionState = {
        ...connectionState,
        sessionId: 'x1',
        workspaceCwd: '/wsB',
        capabilities: MULTI_WORKSPACE_CAPS,
      };
      render({ sessionIds: ['x1'] });
      await flushAsync();
      const workspaceOfX1 = () =>
        container!
          .querySelector('[data-session="x1"]')
          ?.getAttribute('data-workspace');
      expect(workspaceOfX1()).toBe('/wsB');
      terminalArchived.add('x1');
      connectionState = {
        ...connectionState,
        sessionId: undefined,
        status: 'disconnected',
        errorStatus: 409,
        sessionArchived: true,
      };
      rerender({ sessionIds: ['x1'] });
      await flushAsync();
      expect(panes()).toHaveLength(1);
      expect(workspaceOfX1()).toBe('/wsB');
    });
  });
});
