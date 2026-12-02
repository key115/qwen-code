/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from '../utils/random-uuid.js';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  DaemonSessionProvider,
  useConnection,
  useSession,
  useWorkspace,
  type DaemonSessionActions,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  STANDALONE_SESSIONS_CAPABILITY,
  DaemonHttpError,
  isStandaloneSessionNotFoundError,
  type DaemonSessionArtifact,
  type DaemonSessionMonitorTaskStatus,
  type DaemonSessionSummary,
  type DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import type { WebShellSlashCommandHandler } from '../App';
import type { WebShellModelManagementOptions } from '../modelManagement';
import type {
  WebShellUnavailableModel,
  WebShellUnavailableModelTooltipMount,
} from '../unavailableModels';
import type { RegisterContextUsageControls } from '../hooks/useContextUsageControls';
import { useI18n } from '../i18n';
import { ChatPane, type PaneHeaderActionsRenderer } from './ChatPane';
import { ErrorBoundary } from './ErrorBoundary';
import { MAX_SPLIT_PANES } from '../utils/splitUrl';
import type {
  TurnOutputKind,
  TurnOutputOpenRequest,
} from './artifacts/TurnOutputs';
import {
  SESSION_LIST_PAGE_SIZE,
  SESSION_ORGANIZATION_FEATURE,
  WEB_SHELL_HISTORY_PAGE_SIZE,
  WEB_SHELL_MAX_TRANSCRIPT_BLOCKS,
} from '../constants/sessions';
import { isSessionArchivedHttpError } from '../daemon/session/DaemonSessionProvider';
import { useOtherWorkspaceSessions } from '../hooks/useOtherWorkspaceSessions';
import { useScopedSessions } from '../hooks/useScopedSessions';
import {
  hasMultipleWorkspaces,
  mergeSessionsById,
  workspaceLabelForCwd,
} from '../utils/workspace';
import { isEditableTarget } from '../utils/dom';
import { AssistantTurnSettlementObserver } from '../assistant-turn-settlement';
import type { WebShellAssistantTurnSettledEvent } from '../customization';
import styles from './SplitView.module.css';

// 【補足】このファイルの役割: 複数（最大 MAX_SPLIT_PANES = 6）のチャットセッションを 1 画面に
// 横並びで表示する「分割ビュー（split view）」。各ペインは独立した DaemonSessionProvider
// （セッションごとの SSE 接続・トランスクリプト・承認状態）を持ち、中身は ChatPane.tsx で描画する。
// 呼び出し元: App.tsx（`?split=` の URL やセッション一覧からの分割表示）。
// 主な責務:
// - ペイン集合の管理（追加・削除・最大化・承認待ちペインへの移動）。props の sessionIds があれば
//   親が状態を持つ「制御モード（controlled）」、無ければ内部 state で持つ「非制御モード」。
// - アーカイブ/削除されたセッションのペインの自動削除（prune）。一覧に無いだけでは消さず、
//   一覧が「確実に完全」なときか、デーモンへの個別確認（probe）で不在が確定したときだけ消す。
// - 複数ワークスペース構成で、各ペインをそのセッションが属するワークスペースに接続する。

const MAX_PANES = MAX_SPLIT_PANES;

// A deterministic 409 that is not the not-found answer: the daemon knows the
// id but refuses to serve it as a standalone session (a session-id case
// conflict, or a stored/live shape mismatch). The pane is kept on this
// outcome — the id exists somewhere — and the verdict is cached so the round
// stops re-probing it. A conflict the daemon marks `retryable` (a pending
// deletion journal) is transient: it caches nothing, so a later round asks
// again.
//
// 日本語
// 「見つからない（not-found）」ではない、確定的な 409 かどうかを判定する。デーモンはその ID を
// 知っているが、スタンドアロンセッションとしての提供を拒否している状態（セッション ID の大文字小文字の
// 衝突や、保存済みとライブの形の不一致）。この結果ではペインを残し（ID はどこかに存在するため）、
// 判定をキャッシュして以後の確認ラウンドで再確認しないようにする。デーモンが `retryable` と
// 印を付けた衝突（削除ジャーナルが保留中）は一時的なものなので、何もキャッシュせず次のラウンドで再確認する。
// 【補足】スタンドアロンセッション: デーモンの /standalone/sessions API（SDK の
// DaemonClient.getStandaloneSession() 等）で扱われる、ワークスペースの一覧に現れないセッション。
// 分割ビューでは主に ID 直指定（ディープリンク）で開かれる【推測】。
function isStandaloneSessionConflictError(error: unknown): boolean {
  if (!(error instanceof DaemonHttpError) || error.status !== 409) {
    return false;
  }
  const body: unknown = error.body;
  if (typeof body !== 'object' || body === null) return false;
  const record = body as Record<string, unknown>;
  return (
    record['code'] === 'standalone_session_conflict' &&
    record['retryable'] !== true
  );
}

/**
 * Reports, from inside a pane's own provider, the moment the connection
 * parks on the daemon's terminal `session_archived` answer (409). SplitView
 * acts on it whether or not the catalog page is complete: it is the pane's
 * own authoritative answer.
 *
 * 日本語
 * ペイン自身の Provider の内側から、接続がデーモンの終端的な `session_archived` 応答（409）で
 * 停止した瞬間を報告する。SplitView はカタログ（セッション一覧）のページが完全かどうかに関係なく
 * これに基づいて動く。ペイン自身による信頼できる（authoritative）答えだからである。
 * 【補足】何も描画しない（null を返す）「観測専用」コンポーネント。useSession() は最も近い
 * DaemonSessionProvider の値を読むため、ペインの Provider の内側に置く必要がある。
 * アーカイブ状態が解除されたりアンマウントされたりすると、クリーンアップで false を報告し直す。
 */
function TerminalArchivedReporter({
  sessionId,
  onReport,
}: {
  sessionId: string;
  onReport: (sessionId: string, archived: boolean) => void;
}) {
  const { connection } = useSession();
  const archived =
    connection.sessionArchived === true &&
    connection.status === 'disconnected' &&
    connection.sessionId === undefined;
  useEffect(() => {
    if (!archived) return;
    onReport(sessionId, true);
    return () => onReport(sessionId, false);
  }, [archived, onReport, sessionId]);
  return null;
}

// 【補足】SplitView の props。多くはそのまま各 ChatPane へ渡されるコールバック・設定値で、
// 分割ビュー固有なのは sessionIds / onPanesChange / onExit / includeOtherWorkspaces / workspaceCwd など。
export interface SplitViewProps {
  showResponseTokensPerSecond?: boolean;
  /** Sessions to show in the split view. （分割ビューに表示するセッション。指定すると制御モードになる。） */
  sessionIds?: string[];
  /** Respect the host's session-details action allowlist. （ホストが許可したセッション詳細アクションの一覧に従う。） */
  showSessionDetails?: boolean;
  /**
   * Report the live pane set (after every add / remove) up to the parent so it
   * survives this view unmounting. Switching away from the split and back must
   * restore exactly the panes the user had, not reseed from a stale selection.
   * Must be referentially stable (e.g. a `useState` setter) — a fresh callback
   * each render would re-fire the reporting effect and loop.
   *
   * 日本語
   * 現在のペイン集合を（追加・削除のたびに）親へ報告し、このビューがアンマウントされても残るようにする。
   * 分割ビューから離れて戻ったとき、古い選択から再構成するのではなく、利用者が開いていたペインを
   * そのまま復元しなければならない。参照が安定している必要がある（例: `useState` のセッター）。
   * 毎回新しいコールバックを渡すと、報告用エフェクトが再実行されて無限ループになる。
   */
  onPanesChange?: (sessionIds: string[]) => void;
  /** Report the resolved owners of mounted panes for the app-level poller. （マウント中のペインが属する（解決済みの）ワークスペースを、アプリ全体のポーリング処理へ報告する。） */
  onPaneWorkspacesChange?: (cwds: readonly string[]) => void;
  onAssistantTurnSettled?: (event: WebShellAssistantTurnSettledEvent) => void;
  /**
   * Report panes surfacing approvals, including hidden panes. Keep stable while
   * consumer inputs are unchanged; a new callback receives the current list.
   *
   * 日本語
   * 承認待ち（approval）を表示しているペインを、非表示のペインも含めて報告する。利用側の入力が
   * 変わらない間は参照を安定させること。新しいコールバックには現在の一覧が渡される。
   */
  onPendingPanesChange?: (sessionIds: string[]) => void;
  /** Leave the split view (back to the single-session chat). （分割ビューを抜けて単一セッションのチャットに戻る。） */
  onExit: () => void;
  onError?: (error: unknown, fallback: string) => void;
  onImageIngestionNotice?: (tone: 'warning' | 'error', message: string) => void;
  onSlashCommand?: WebShellSlashCommandHandler;
  modelManagement?: WebShellModelManagementOptions;
  unavailableModels?: readonly WebShellUnavailableModel[];
  mountUnavailableModelTooltip?: WebShellUnavailableModelTooltipMount;
  onOpenGoals?: () => void;
  onRightPanelOpen?: (request: TurnOutputOpenRequest) => void;
  onOpenMonitor?: (
    task: DaemonSessionMonitorTaskStatus,
    sessionId: string,
    sessionActions: DaemonSessionActions,
  ) => void;
  registerContextUsageControls?: RegisterContextUsageControls;
  onBeforeContextCompress?: (sessionId: string) => void;
  onOpenContextUsage?: (
    sessionId: string,
    sessionActions: DaemonSessionActions,
  ) => void;
  onPaneArtifactsChange?: (
    sessionId: string,
    artifacts: readonly DaemonSessionArtifact[],
  ) => void;
  messageTurnOutputs?: readonly TurnOutputKind[];
  /**
   * Extra actions rendered in each pane header, before the built-in close
   * button. See `ChatPaneProps.renderHeaderActions`.
   *
   * 日本語
   * 各ペインのヘッダーで、組み込みの閉じるボタンの前に描画する追加アクション。
   * `ChatPaneProps.renderHeaderActions` を参照。
   */
  renderPaneHeaderActions?: PaneHeaderActionsRenderer;
  /** Include active sessions from every trusted registered workspace. （信頼済みとして登録されたすべてのワークスペースのアクティブなセッションを含める。） */
  includeOtherWorkspaces?: boolean;
  /** Limit session discovery and pane attachment to this workspace. （セッションの探索とペインの接続をこのワークスペースに限定する。） */
  workspaceCwd?: string;
  /** Restart each pane's SSE event stream after an accepted prompt. （プロンプトが受理された後、各ペインの SSE イベントストリームを張り直す。） */
  restartSseOnPrompt?: boolean;
  /** Persisted transcript records requested per page by each pane. （各ペインが 1 ページあたりに要求する、保存済みトランスクリプトのレコード数。） */
  historyPageSize?: number;
  voiceUserRevision?: number;
  voiceWorkspaceRevisions?: Readonly<Record<string, number>>;
  voiceWorkspaces?: readonly DaemonWorkspaceCapability[];
  sessionWorkflowEnabled?: boolean;
  planControlVisible?: boolean;
}

/**
 * Shows 2+ independent interactive chats side by side in one window. Each pane
 * is its own `DaemonSessionProvider` (own session, SSE, transcript, approvals),
 * all sharing the one `DaemonWorkspaceProvider` above the app. Browser focus
 * naturally scopes the keyboard to the pane the user clicks into, so panes never
 * fight over which session an approval or Enter belongs to.
 *
 * 日本語
 * 2 つ以上の独立した対話チャットを 1 つのウィンドウに横並びで表示する。各ペインはそれぞれ独自の
 * `DaemonSessionProvider`（独自のセッション、SSE、トランスクリプト、承認）であり、すべてがアプリの上位に
 * ある 1 つの `DaemonWorkspaceProvider` を共有する。ブラウザのフォーカスによって、キーボード操作は
 * 自然と利用者がクリックしたペインに限定されるので、承認や Enter がどのセッションのものかをペイン同士で
 * 取り合うことはない。
 */
export function SplitView({
  sessionIds,
  showSessionDetails = true,
  onPanesChange,
  onPaneWorkspacesChange,
  onAssistantTurnSettled,
  onPendingPanesChange,
  onExit,
  onError,
  onImageIngestionNotice,
  onSlashCommand,
  modelManagement,
  unavailableModels,
  mountUnavailableModelTooltip,
  onOpenGoals,
  onRightPanelOpen,
  onOpenMonitor,
  onPaneArtifactsChange,
  registerContextUsageControls,
  onBeforeContextCompress,
  onOpenContextUsage,
  messageTurnOutputs,
  renderPaneHeaderActions,
  includeOtherWorkspaces = true,
  workspaceCwd,
  restartSseOnPrompt,
  historyPageSize = WEB_SHELL_HISTORY_PAGE_SIZE,
  voiceUserRevision = 0,
  voiceWorkspaceRevisions = {},
  voiceWorkspaces,
  sessionWorkflowEnabled = false,
  showResponseTokensPerSecond = false,
  planControlVisible = false,
}: SplitViewProps) {
  const { t } = useI18n();
  const connection = useConnection();
  const currentSessionId = connection.sessionId;
  // The provider clears `connection.sessionId` when the current session parks
  // on a terminal answer (archived, deleted). The seed pane must keep its
  // prune exemption and its workspace through that park, so it is keyed on
  // the last defined id.
  //
  // 日本語
  // 現在のセッションが終端的な応答（アーカイブ済み・削除済み）で停止すると、Provider は
  // `connection.sessionId` を消してしまう。起点（seed）ペインはその後も削除対象外という扱いと
  // ワークスペースを保つ必要があるので、最後に定義されていた ID をキーにする。
  // 【補足】レンダー中に ref を更新するパターン（useRef は再レンダーを起こさない）。
  const seedSessionIdRef = useRef(currentSessionId);
  if (currentSessionId !== undefined) {
    seedSessionIdRef.current = currentSessionId;
  }
  const seedSessionId = seedSessionIdRef.current;
  // 【補足】デーモンがセッション整理（グループ分け等）機能に対応していれば、一覧を organized 表示で取得する。
  const organizationEnabled =
    connection.capabilities?.features?.includes(SESSION_ORGANIZATION_FEATURE) ??
    false;
  const workspace = useWorkspace();
  const {
    sessions,
    reload,
    // Defined only once the active list has loaded at least once — the
    // readiness signal for pruning panes whose session left the catalog.
    // （アクティブ一覧が少なくとも 1 回読み込まれてから定義される。カタログから消えたセッションの
    // ペインを削除してよいかの「準備完了」シグナル。）
    data: activeSessionPage,
    // Page-completeness markers: a bounded page (more results than were
    // fetched) or a merge that failed partway means "not in this page" is not
    // "gone", so the prune guard waits for all three to be clean before
    // trusting an absence.
    // （ページが完全かどうかの目印。上限付きのページ（取得件数より結果が多い）や途中で失敗したマージでは
    // 「このページに無い」は「消えた」を意味しないので、削除の判定は 3 つすべてが問題ないことを待ってから
    // 不在を信用する。）
    nextCursor: activeSessionNextCursor,
    liveMergeFailed: activeSessionLiveMergeFailed,
    truncated: activeSessionTruncated,
    // A page retained after a failed refresh is not a fresh answer: absence
    // from it proves nothing, so the prune guard waits for it too.
    // （更新失敗後に保持されている古いページは新しい答えではない。そこに無いことは何も証明しないので、
    // 削除判定はこれも待つ。）
    error: activeSessionError,
    stale: activeSessionStale,
    // 【補足】`data: activeSessionPage` のような分割代入時の名前変更は、
    // 取り出したプロパティを別名の変数に入れる構文（Java には無い）。
  } = useScopedSessions(workspaceCwd, {
    autoLoad: true,
    pageSize: SESSION_LIST_PAGE_SIZE,
    archiveState: 'active',
    ...(organizationEnabled
      ? { view: 'organized' as const, group: 'all' }
      : {}),
  });
  // Live sessions from the daemon's other workspaces, so the picker can offer —
  // and a pane can attach to — sessions that aren't in the primary workspace.
  // Empty (a no-op) on a single-workspace daemon.
  //
  // 日本語
  // デーモンの他のワークスペースにあるライブセッション。これにより、主ワークスペースに無いセッションを
  // 選択肢に出し、ペインを接続できる。ワークスペースが 1 つだけのデーモンでは空（何もしない）。
  const {
    sessions: otherSessions,
    loading: otherSessionsLoading,
    // The workspaces the fan-out actually queries. A pane whose workspace is
    // not among them is outside the catalog's coverage — its absence from the
    // merged list proves nothing.
    // （ファンアウト（並列問い合わせ）で実際に問い合わせたワークスペース。ここに含まれないワークスペースの
    // ペインはカタログの対象範囲外であり、マージ後の一覧に無いことは何も証明しない。）
    queriedCwds: otherQueriedCwds,
    // The queried workspaces where absence can't be proven right now (errored,
    // never landed, or an incomplete page): a pane whose workspace is here
    // must not be pruned on catalog absence.
    // （問い合わせたが、現時点では不在を証明できないワークスペース（エラー、未到着、不完全なページ）。
    // ここに属するペインは、カタログに無いことを理由に削除してはならない。）
    notReadyCwds: otherNotReadyCwds,
    reload: reloadOther,
  } = useOtherWorkspaceSessions(includeOtherWorkspaces && !workspaceCwd);
  const allSessions = useMemo(
    () => mergeSessionsById(sessions, otherSessions),
    [sessions, otherSessions],
  );
  const knownSessionIds = useMemo(
    () => new Set(allSessions.map((session) => session.sessionId)),
    [allSessions],
  );
  // 【補足】非同期の probe 完了後に「最新の」既知セッション集合を参照するための ref。
  const knownSessionIdsRef = useRef(knownSessionIds);
  knownSessionIdsRef.current = knownSessionIds;
  // The workspaces where the catalog can *prove* a session is gone: the
  // primary workspace when its page landed fresh and complete, plus each
  // fan-out workspace whose page is ready. Everything else — a workspace the
  // daemon no longer advertises, a page that never landed, or one that landed
  // incomplete — is not proof of anything, so a pane living there is a
  // candidate for the probe, never for direct pruning.
  //
  // 日本語
  // カタログがセッションの消失を「証明」できるワークスペースの集合: ページが新しく完全な状態で届いた
  // 主ワークスペースと、ページの準備ができた各ファンアウト先ワークスペース。それ以外（デーモンがもう
  // 公開していないワークスペース、ページが届かなかったもの、不完全に届いたもの）は何の証明にもならないので、
  // そこに属するペインは個別確認（probe）の候補にはなるが、直接削除の対象には決してならない。
  const provenCwds = useMemo(() => {
    const set = new Set<string>();
    const primaryCwd = workspaceCwd ?? workspace.workspaceCwd;
    const primaryReady =
      activeSessionPage !== undefined &&
      activeSessionError === undefined &&
      !activeSessionStale &&
      !activeSessionTruncated &&
      activeSessionNextCursor === undefined &&
      !activeSessionLiveMergeFailed;
    if (primaryCwd !== undefined && primaryReady) set.add(primaryCwd);
    for (const cwd of otherQueriedCwds) {
      if (!otherNotReadyCwds.includes(cwd)) set.add(cwd);
    }
    return set;
  }, [
    workspaceCwd,
    workspace.workspaceCwd,
    activeSessionPage,
    activeSessionError,
    activeSessionStale,
    activeSessionTruncated,
    activeSessionNextCursor,
    activeSessionLiveMergeFailed,
    otherQueriedCwds,
    otherNotReadyCwds,
  ]);
  // Sessions a pane's own provider has already answered terminal: parked on
  // the daemon's 409 session_archived. Authoritative per pane, so it prunes
  // whether or not the catalog page is complete.
  //
  // 日本語
  // ペイン自身の Provider がすでに終端的な答え（デーモンの 409 session_archived で停止）を得たセッション。
  // ペインごとに信頼できる情報なので、カタログのページが完全かどうかに関係なく削除する。
  // 【補足】ReadonlySet を使い、更新時は新しい Set を作って差し替える（React の state は不変に扱う）。
  // 変化が無ければ同じ参照を返して不要な再レンダーを避けている。
  const [terminalArchivedIds, setTerminalArchivedIds] = useState<
    ReadonlySet<string>
  >(new Set());
  const reportTerminalArchived = useCallback(
    (sessionId: string, archived: boolean) => {
      setTerminalArchivedIds((current) => {
        if (current.has(sessionId) === archived) return current;
        const next = new Set(current);
        if (archived) next.add(sessionId);
        else next.delete(sessionId);
        return next;
      });
    },
    [],
  );
  // 【補足】複数ワークスペースを扱うかどうか。true なら各ペインを所属ワークスペースごとに接続し、
  // React の key にもワークスペースを含める（後述）。
  const multiWorkspace =
    !workspaceCwd &&
    includeOtherWorkspaces &&
    hasMultipleWorkspaces(connection.capabilities);
  const scopePanesByWorkspace = Boolean(workspaceCwd) || multiWorkspace;
  const sessionIdsControlled = sessionIds !== undefined;
  // 【補足】props の sessionIds を正規化: 空文字を除き、Set で重複を除いて、最大ペイン数で切り詰める。
  const normalizedSessionIds = useMemo(
    () =>
      Array.from(new Set((sessionIds ?? []).filter(Boolean))).slice(
        0,
        MAX_PANES,
      ),
    [sessionIds],
  );

  const [statePaneIds, setStatePaneIds] = useState<string[]>(() => {
    if (normalizedSessionIds.length > 0) return normalizedSessionIds;
    return currentSessionId ? [currentSessionId] : [];
  });
  // In controlled mode the prop is the authoritative pane set. Deriving from
  // it directly (a state mirror synced by an effect could lag a commit) keeps
  // the derived state and the async prune continuation on the same set.
  //
  // 日本語
  // 制御モードでは prop が信頼できるペイン集合である。そこから直接導出することで（エフェクトで同期する
  // state のミラーはコミットより遅れることがある）、導出された状態と非同期の削除処理の続きが同じ集合を見る。
  const paneIds = sessionIdsControlled ? normalizedSessionIds : statePaneIds;
  const [pickerOpen, setPickerOpen] = useState(false);
  const [activePaneId, setActivePaneId] = useState(paneIds[0]);
  const [pendingPaneIds, setPendingPaneIds] = useState<Set<string>>(new Set());
  const [paneFocusId, setPaneFocusId] = useState<string | null>(null);
  const panesRef = useRef<HTMLDivElement>(null);
  const previousPaneIdsRef = useRef(paneIds);
  // 【補足】アクティブなペイン ID の決定。現在のアクティブがペイン集合に残っていればそれを使い、
  // 消えていたら（閉じられた等）、前回の集合での位置に近いペインを選ぶ（範囲外は端に丸める）。
  // その結果を useLayoutEffect で state に反映し、フォーカスが body に落ちていればそのペインへ移す。
  const activeId = paneIds.includes(activePaneId ?? '')
    ? activePaneId
    : paneIds[
        Math.min(
          Math.max(previousPaneIdsRef.current.indexOf(activePaneId ?? ''), 0),
          paneIds.length - 1,
        )
      ];
  useLayoutEffect(() => {
    if (previousPaneIdsRef.current === paneIds) return;
    previousPaneIdsRef.current = paneIds;
    if (activeId === activePaneId) return;
    setActivePaneId(activeId);
    if (document.activeElement === document.body) {
      setPaneFocusId(activeId ?? null);
    }
  }, [paneIds, activeId, activePaneId]);
  // Keep report identity stable across parent renders: consumers may store it
  // in state, which would otherwise retrigger the reporting effect below.
  // （親の再レンダーをまたいで報告する配列の参照を安定させる。利用側がそれを state に保存すると、
  // そうしなければ下の報告エフェクトが再度発火してしまう。）
  const pendingIds = useMemo(
    () => paneIds.filter((id) => pendingPaneIds.has(id)),
    [paneIds, pendingPaneIds],
  );
  useEffect(() => {
    onPendingPanesChange?.(pendingIds);
  }, [pendingIds, onPendingPanesChange]);
  // 【補足】`() => () => …` はクリーンアップだけを持つエフェクト。アンマウント時に空の一覧を報告する。
  useEffect(() => () => onPendingPanesChange?.([]), [onPendingPanesChange]);
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const pendingButtonRef = useRef<HTMLButtonElement | null>(null);
  // 【補足】コールバック ref: 「承認待ちへ移動」ボタンが消える（承認待ちが 0 件になる）とき、
  // そのボタンにフォーカスがあれば戻るボタンへフォーカスを逃がす（フォーカスが行方不明になるのを防ぐ）。
  const setPendingButtonRef = useCallback(
    (button: HTMLButtonElement | null) => {
      if (!button && pendingButtonRef.current === document.activeElement) {
        backButtonRef.current?.focus();
      }
      pendingButtonRef.current = button;
    },
    [],
  );
  // 【補足】各 ChatPane から「承認待ちが発生/解消した」と通知を受け、承認待ちペインの集合を更新する。
  const handleApprovalChange = useCallback(
    (sessionId: string, pending: boolean) => {
      setPendingPaneIds((current) => {
        if (current.has(sessionId) === pending) return current;
        const next = new Set(current);
        if (pending) next.add(sessionId);
        else next.delete(sessionId);
        return next;
      });
    },
    [],
  );
  // Which pane, if any, is maximized to fill the whole split. Purely visual and
  // ephemeral (not deep-linked via `?split=`, like the dialog fullscreen toggle
  // it mirrors): the other panes stay mounted and streaming, just hidden.
  //
  // 日本語
  // 分割全体を埋めるよう最大化されているペイン（無ければ null）。見た目だけの一時的な状態で
  // （同様のダイアログ全画面切替と同じく `?split=` のディープリンクには含めない）、他のペインは
  // マウントされたままストリーミングを続け、非表示になるだけ。
  const [maximizedPaneId, setMaximizedPaneId] = useState<string | null>(null);
  const addWrapRef = useRef<HTMLDivElement | null>(null);
  // A per-tab/per-mount nonce: two browser tabs opening the same split must not
  // register the same daemon client id, or suppressOwnUserEcho would treat one
  // tab's prompt as the other's own echo and drop it from the transcript.
  //
  // 日本語
  // タブ/マウントごとの使い捨て値（nonce）。同じ分割を開いた 2 つのブラウザタブが同じデーモンの
  // クライアント ID を登録してはならない。そうなると suppressOwnUserEcho が一方のタブのプロンプトを
  // もう一方の「自分のエコー」とみなし、トランスクリプトから落としてしまう。
  // 【補足】useState の初期化関数（遅延初期化）なので randomUUID() は初回マウント時に 1 回だけ実行される。
  const [instanceId] = useState(() => randomUUID());

  const paneIdsRef = useRef(paneIds);
  paneIdsRef.current = paneIds;
  // Parent-appended panes (controlled mode): reveal and focus the new one.
  // paneIds derives from the prop, so by the time this runs the render-time
  // ref above is already current — track the previous commit here instead.
  //
  // 日本語
  // 親が追加したペイン（制御モード）: 新しいペインを表示してフォーカスする。paneIds は prop から導出されるので、
  // これが実行される時点で上の（レンダー中に更新される）ref はすでに最新になっている。そのため、
  // ここでは前回のコミット時の値を別に追跡する。
  const prevControlledIdsRef = useRef(normalizedSessionIds);
  useEffect(() => {
    if (!sessionIdsControlled) return;
    const prev = prevControlledIdsRef.current;
    const addedSessionId = normalizedSessionIds.find(
      (id) => !prev.includes(id),
    );
    prevControlledIdsRef.current = normalizedSessionIds;
    if (addedSessionId) {
      setMaximizedPaneId(null);
      setActivePaneId(addedSessionId);
    }
  }, [normalizedSessionIds, sessionIdsControlled]);

  // Probe verdicts per session id, recorded for the lifetime of the pane set.
  // Only definitive outcomes are recorded: a successful probe of a live
  // standalone session, a not-found or archived answer (nothing a pane can
  // load), and a non-retryable conflict 409 (the daemon knows the id but
  // refuses to serve it standalone — keep the pane and stop re-probing). A
  // transient failure, including a retryable conflict, records nothing, so
  // the next round re-probes. A pane's own terminal answer is checked before
  // this cache, so a cached verdict never outvotes it. Without the cache,
  // every catalog commit (the 5s live-state poll, every invalidation) would
  // re-ask the daemon a question whose answer cannot change.
  //
  // 日本語
  // セッション ID ごとの確認（probe）結果。ペイン集合が存続する間記録する。記録するのは確定的な結果だけ:
  // ライブなスタンドアロンセッションの確認成功（alive）、not-found またはアーカイブ済みの応答
  // （ペインが読み込めるものは無い: absent）、再試行不可の衝突 409（デーモンは ID を知っているが
  // スタンドアロンとしての提供を拒否 — ペインを残して再確認をやめる: conflict）。再試行可能な衝突を含む
  // 一時的な失敗は何も記録せず、次のラウンドで再確認する。ペイン自身の終端的な答えはこのキャッシュより
  // 先に確認するので、キャッシュ済みの判定がそれを覆すことはない。キャッシュが無いと、カタログの
  // 更新（5 秒ごとのライブ状態ポーリング、各種無効化）のたびに、答えが変わり得ない質問をデーモンに
  // 繰り返すことになる。
  const probeVerdictsRef = useRef(
    new Map<string, 'alive' | 'absent' | 'conflict'>(),
  );
  // One in-flight probe per id: a catalog commit landing mid-probe joins the
  // running request instead of firing a duplicate.
  // （ID ごとに実行中の確認は 1 つだけ。確認中にカタログ更新が来たら、重複して送らず実行中のリクエスト
  // （Promise）の完了を待つ。）
  const probeInFlightRef = useRef(new Map<string, Promise<void>>());

  // Dismiss the "add session" picker on Escape or a click outside it.
  // （「セッション追加」の選択リストを Escape か外側のクリックで閉じる。）
  useEffect(() => {
    if (!pickerOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!addWrapRef.current?.contains(event.target as Node)) {
        setPickerOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPickerOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [pickerOpen]);

  // Refresh the list the moment the picker opens so it includes sessions
  // created since the split was first entered.
  // （選択リストを開いた瞬間に一覧を再読み込みし、分割ビューに入った後に作られたセッションも含める。
  // 【補足】`.catch(() => undefined)` で失敗は握りつぶす。void は「Promise を待たない」ことの明示。）
  useEffect(() => {
    if (pickerOpen) {
      void reload().catch(() => undefined);
      void reloadOther().catch(() => undefined);
    }
  }, [pickerOpen, reload, reloadOther]);

  // Last-seen summary per session id (refreshed on every render). A pane the
  // prune guard keeps can temporarily leave the merged catalog — e.g. its
  // workspace flips untrusted and the fan-out stops querying it, dropping its
  // snapshot — and its entries must stay resolvable or the pane renders with
  // an empty title and remounts under the primary workspace. Kept as the full
  // summary so the pane's session-details target survives too.
  //
  // 日本語
  // セッション ID ごとに最後に見た概要（毎レンダーで更新）。削除判定で残されたペインが、一時的に
  // マージ済みカタログから消えることがある（例: そのワークスペースが「信頼されていない」に変わって
  // ファンアウトの問い合わせ対象から外れ、スナップショットが消える）。その場合でもエントリを解決できる
  // ようにしないと、ペインが空のタイトルで描画され、主ワークスペースの下で再マウントされてしまう。
  // ペインのセッション詳細の対象も保てるよう、概要全体を保持する。
  const lastKnownById = useRef(new Map<string, DaemonSessionSummary>());
  for (const session of allSessions) {
    lastKnownById.current.set(session.sessionId, session);
  }

  // 【補足】ペインの見出し用タイトル: 表示名（displayName）があればそれ、無ければ ID の先頭 8 文字。
  const titleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const session of allSessions) {
      map.set(
        session.sessionId,
        session.displayName?.trim() || session.sessionId.slice(0, 8),
      );
    }
    for (const id of paneIds) {
      if (!map.has(id)) {
        const known = lastKnownById.current.get(id);
        if (known) {
          map.set(id, known.displayName?.trim() || known.sessionId.slice(0, 8));
        }
      }
    }
    return map;
  }, [allSessions, paneIds]);

  const sessionById = useMemo(() => {
    const map = new Map(
      allSessions.map((session) => [session.sessionId, session]),
    );
    for (const id of paneIds) {
      if (!map.has(id)) {
        const known = lastKnownById.current.get(id);
        if (known) map.set(id, known);
      }
    }
    return map;
  }, [allSessions, paneIds]);

  // The workspace each session lives in, so a pane attaches under its owning
  // workspace (a non-primary session 409s if loaded with the primary cwd). The
  // seed pane is the current session, whose workspace the connection already
  // knows before the lists finish loading — cover it so it attaches correctly
  // on first paint.
  //
  // 日本語
  // 各セッションが属するワークスペース。これにより、ペインはそのセッションを所有するワークスペースの下で
  // 接続される（主ワークスペース以外のセッションを主ワークスペースの cwd で読み込むと 409 になる）。
  // 起点ペインは現在のセッションで、そのワークスペースは一覧の読み込み完了前に接続情報から分かっているので、
  // 最初の描画で正しく接続できるようそれも含める。
  const workspaceCwdById = useMemo(() => {
    const map = new Map<string, string>();
    for (const session of allSessions) {
      map.set(session.sessionId, session.workspaceCwd);
    }
    for (const id of paneIds) {
      if (!map.has(id)) {
        const known = lastKnownById.current.get(id);
        if (known) map.set(id, known.workspaceCwd);
      }
    }
    if (seedSessionId && connection.workspaceCwd && !map.has(seedSessionId)) {
      map.set(seedSessionId, connection.workspaceCwd);
    }
    return map;
  }, [allSessions, seedSessionId, connection.workspaceCwd, paneIds]);

  // 【補足】ペインが属するワークスペースの集合を親（App.tsx）へ報告する。【推測】アプリ全体の
  // ポーリング（セッション状態の更新など）の対象ワークスペースを決めるため。
  useEffect(() => {
    if (!onPaneWorkspacesChange) return;
    const cwds = new Set<string>();
    for (const id of paneIds) {
      const cwd = workspaceCwdById.get(id) ?? workspaceCwd;
      if (cwd) cwds.add(cwd);
    }
    onPaneWorkspacesChange([...cwds]);
  }, [onPaneWorkspacesChange, paneIds, workspaceCwd, workspaceCwdById]);
  useEffect(() => () => onPaneWorkspacesChange?.([]), [onPaneWorkspacesChange]);

  // 【補足】ペインを追加する。既に開いている、または上限に達しているなら選択リストを閉じるだけ。
  // 制御モードでは親へ新しい集合を通知し（実際の更新は親が行う）、非制御モードでは自分の state を更新する。
  // 最新のペイン集合は paneIdsRef から読む（useCallback の依存を減らし、古い値を掴まないため）。
  const addPane = useCallback(
    (sessionId: string) => {
      const currentPaneIds = paneIdsRef.current;
      if (
        currentPaneIds.includes(sessionId) ||
        currentPaneIds.length >= MAX_PANES
      ) {
        setPickerOpen(false);
        return;
      }
      const next = [...currentPaneIds, sessionId];
      // Reveal the freshly added pane rather than leaving it hidden behind a
      // still-maximized one.
      // （追加したばかりのペインを、最大化されたままの別ペインの陰に隠さず表示する。）
      setMaximizedPaneId(null);
      setActivePaneId(sessionId);
      if (sessionIdsControlled) {
        onPanesChange?.(next);
      } else {
        setStatePaneIds(next);
      }
      setPickerOpen(false);
    },
    [onPanesChange, sessionIdsControlled],
  );

  // Closing the last pane is a natural "I'm done" gesture — return to the
  // overview instead of stranding the user on an empty split. Guarded so an
  // initial empty seed (no current session) doesn't bounce straight back out.
  //
  // 日本語
  // 最後のペインを閉じるのは自然な「終わり」の操作なので、空の分割画面に利用者を取り残さず一覧に戻す。
  // 初期状態が空（現在のセッションが無い）の場合にすぐ抜けてしまわないよう、一度でもペインがあったかを確認する。
  const hadPanesRef = useRef(false);
  useEffect(() => {
    if (paneIds.length > 0) {
      hadPanesRef.current = true;
    } else if (hadPanesRef.current) {
      onExit();
    }
  }, [paneIds, onExit]);

  // Mirror the live pane set up to the parent so it outlives this component
  // unmounting when the user switches views. On re-entry the parent reseeds
  // `sessionIds` from it, restoring the exact panes instead of clearing.
  //
  // 日本語
  // 現在のペイン集合を親へ反映し、利用者がビューを切り替えてこのコンポーネントがアンマウントされても
  // 残るようにする。再表示時は親がそこから `sessionIds` を設定し直し、ペインを消さずにそのまま復元する。
  useEffect(() => {
    if (!sessionIdsControlled) onPanesChange?.(paneIds);
  }, [paneIds, onPanesChange, sessionIdsControlled]);

  // 【補足】ペインを閉じる。addPane と同様に、制御モードなら親へ通知、非制御なら state を更新する。
  const removePane = useCallback(
    (sessionId: string) => {
      const currentPaneIds = paneIdsRef.current;
      if (!currentPaneIds.includes(sessionId)) return;
      const next = currentPaneIds.filter((id) => id !== sessionId);
      if (sessionIdsControlled) {
        onPanesChange?.(next);
      } else {
        setStatePaneIds(next);
      }
    },
    [onPanesChange, sessionIdsControlled],
  );

  // Reconcile the live pane set with the settled active catalog: a pane whose
  // session has left it (archived or deleted) has nothing left to load — the
  // provider parks on a terminal error with an empty transcript, and the
  // parent re-seeds the stale id from the persisted pane set on every entry
  // into the split view.
  //
  // Pruning is only safe when the catalog can *prove* a session is gone. An
  // absence from a bounded page (the daemon clamps the page size, so a busy
  // workspace can have more sessions than were fetched), a merge that failed
  // partway, an errored or stale-retained page, or a fan-out workspace whose
  // page never landed is not proof of removal — a session may simply be
  // missing from what we saw. A pane whose workspace the daemon no longer
  // advertises is outside the catalog's coverage entirely: it is a candidate
  // for the standalone probe, never for direct pruning. The seed pane (the
  // current session) is never pruned. Standalone panes (deep-linked) never
  // appear in a workspace list: probe them and keep them on any non-not-found
  // outcome — a transient probe failure must not close a live pane. A pane
  // whose own provider parked on the terminal `session_archived` answer is
  // pruned on that answer alone, whatever the page state.
  //
  // 日本語
  // 現在のペイン集合を、確定したアクティブカタログと突き合わせる。セッションがカタログから消えた
  // （アーカイブ・削除された）ペインには読み込むものが残っていない。Provider は空のトランスクリプトのまま
  // 終端エラーで停止し、親は分割ビューに入るたびに保存済みのペイン集合から古い ID を再設定してしまう。
  //
  // 削除が安全なのは、カタログがセッションの消失を「証明」できるときだけ。上限付きページ（デーモンは
  // ページサイズを制限するので、忙しいワークスペースには取得した数より多くのセッションがあり得る）、
  // 途中で失敗したマージ、エラーや古い保持ページ、ページが届かなかったファンアウト先ワークスペースに
  // 無いことは、削除の証明にならない。見えた範囲に無かっただけかもしれない。デーモンがもう公開していない
  // ワークスペースのペインはカタログの対象範囲外なので、スタンドアロン確認（probe）の候補にはなるが
  // 直接削除の対象にはならない。起点ペイン（現在のセッション）は決して削除しない。スタンドアロンペイン
  // （ディープリンク）はワークスペースの一覧に現れないので、確認を行い、not-found 以外の結果ではすべて
  // 残す。一時的な確認失敗でライブなペインを閉じてはならない。ペイン自身の Provider が終端的な
  // `session_archived` 応答で停止した場合は、ページの状態に関係なくその応答だけを根拠に削除する。
  //
  // 【補足】処理の流れ:
  // 1. 一覧の初回読み込みと他ワークスペースの読み込みが済むまで何もしない。
  // 2. terminalIds: ペイン自身がアーカイブ済みと報告したもの（起点ペインを除く）→ 無条件で削除。
  // 3. staleIds: 一覧が完全なときに限り、既知セッションに無く、所属ワークスペースが「証明可能」なペイン。
  // 4. staleIds の各 ID について、キャッシュ済み判定 → 無ければ getStandaloneSession() で確認（probe）。
  //    スタンドアロン機能が無いデーモンでは確認できないので即削除候補にする。
  // 5. 非同期完了後、最新のペイン集合・既知セッションで再確認してから削除（その間にアーカイブ解除された
  //    セッションは残す）。エフェクトが再実行されたら cancelled で古い結果を捨てる。
  useEffect(() => {
    if (activeSessionPage === undefined || otherSessionsLoading) return;
    const terminalIds = paneIds.filter(
      (id) => id !== seedSessionId && terminalArchivedIds.has(id),
    );
    const listInferenceOff =
      activeSessionTruncated ||
      activeSessionNextCursor !== undefined ||
      activeSessionLiveMergeFailed ||
      activeSessionError !== undefined ||
      activeSessionStale;
    const staleIds = listInferenceOff
      ? []
      : paneIds.filter((id) => {
          if (id === seedSessionId || terminalArchivedIds.has(id)) {
            return false;
          }
          if (knownSessionIds.has(id)) return false;
          const cwd = workspaceCwdById.get(id);
          // A pane of unknown workspace (cold mount, deep link) is settled
          // only while every fan-out workspace can prove absence: the probe's
          // not-found means "not a standalone session", which a live
          // workspace session answers too.
          // （所属ワークスペースが不明なペイン（コールドマウント、ディープリンク）は、すべてのファンアウト先
          // ワークスペースが不在を証明できる間だけ確定扱いにする。確認（probe）の not-found は「スタンドアロン
          // セッションではない」という意味で、ライブなワークスペースセッションも同じ答えを返すため。）
          if (cwd === undefined) return otherNotReadyCwds.length === 0;
          return provenCwds.has(cwd);
        });
    if (staleIds.length === 0) {
      if (terminalIds.length === 0) return;
      const next = paneIds.filter((id) => !terminalIds.includes(id));
      if (sessionIdsControlled) onPanesChange?.(next);
      else setStatePaneIds(next);
      return;
    }
    let cancelled = false;
    const standaloneSessionsEnabled =
      connection.capabilities?.features?.includes(
        STANDALONE_SESSIONS_CAPABILITY,
      ) === true;
    void (async () => {
      const toPrune: string[] = [];
      await Promise.all(
        staleIds.map(async (id) => {
          const verdict = probeVerdictsRef.current.get(id);
          if (verdict === 'alive' || verdict === 'conflict') {
            return; // a kept pane — stop re-probing （残すペイン。再確認をやめる）
          }
          if (verdict === 'absent') {
            toPrune.push(id);
            return;
          }
          if (!standaloneSessionsEnabled) {
            toPrune.push(id);
            return;
          }
          const inFlight = probeInFlightRef.current.get(id);
          if (inFlight) {
            await inFlight;
          } else {
            const probe = (async () => {
              try {
                const lookup = await workspace.client.getStandaloneSession(id);
                // An archived standalone session still answers 200 with its
                // summary: readable, but nothing a pane can load.
                // （アーカイブ済みのスタンドアロンセッションも 200 で概要を返す。読めはするが、
                // ペインで読み込めるものではない。）
                // 【補足】`'isArchived' in lookup` は、ユニオン型のうちそのプロパティを持つ型に
                // 絞り込む TypeScript の型ガード（in 演算子による narrowing）。
                probeVerdictsRef.current.set(
                  id,
                  'isArchived' in lookup && lookup.isArchived === true
                    ? 'absent'
                    : 'alive',
                );
              } catch (error) {
                if (
                  isStandaloneSessionNotFoundError(error) ||
                  isSessionArchivedHttpError(error)
                ) {
                  probeVerdictsRef.current.set(id, 'absent');
                } else if (isStandaloneSessionConflictError(error)) {
                  probeVerdictsRef.current.set(id, 'conflict');
                }
                // transient: records nothing, next round re-probes
                // （一時的な失敗: 何も記録せず、次のラウンドで再確認する）
              } finally {
                probeInFlightRef.current.delete(id);
              }
            })();
            probeInFlightRef.current.set(id, probe);
            await probe;
          }
          const settled = probeVerdictsRef.current.get(id);
          if (settled === 'absent') toPrune.push(id);
        }),
      );
      if (cancelled) return;
      // The probes may have taken a moment: re-check against the freshest
      // pane set and catalog before removing, so a re-unarchived session
      // survives the round trip. paneIdsRef tracks the prop-derived set in
      // controlled mode too, so a stale mirror can't resurrect a pane the
      // parent just closed.
      //
      // 日本語
      // 確認には少し時間がかかったかもしれないので、削除前に最新のペイン集合とカタログで再確認し、
      // その間にアーカイブ解除されたセッションが生き残るようにする。paneIdsRef は制御モードでも
      // prop から導出された集合を追跡しているので、古いミラーが、親が閉じたばかりのペインを復活させることはない。
      const currentPaneIds = paneIdsRef.current;
      const next = currentPaneIds.filter(
        (id) =>
          !terminalIds.includes(id) &&
          (!toPrune.includes(id) || knownSessionIdsRef.current.has(id)),
      );
      if (next.length === currentPaneIds.length) return;
      if (sessionIdsControlled) onPanesChange?.(next);
      else setStatePaneIds(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [
    activeSessionPage,
    activeSessionTruncated,
    activeSessionNextCursor,
    activeSessionLiveMergeFailed,
    activeSessionError,
    activeSessionStale,
    otherSessionsLoading,
    provenCwds,
    paneIds,
    knownSessionIds,
    workspaceCwdById,
    seedSessionId,
    terminalArchivedIds,
    otherNotReadyCwds,
    connection.capabilities,
    workspace.client,
    sessionIdsControlled,
    onPanesChange,
  ]);

  // 【補足】ペインの最大化を切り替える（同じペインならタイル表示に戻す）。
  const toggleMaximize = useCallback((sessionId: string) => {
    setActivePaneId(sessionId);
    setMaximizedPaneId((current) => (current === sessionId ? null : sessionId));
  }, []);

  // 【補足】ツールバーの「次の承認待ちへ」ボタン: 現在のアクティブペインより右にある最初の承認待ちペイン、
  // 無ければ先頭の承認待ちペインへ移動する（巡回）。最大化中なら最大化対象も切り替える。
  const goToPendingPane = () => {
    const activeIndex = paneIds.indexOf(activeId ?? '');
    const nextId =
      pendingIds.find((id) => paneIds.indexOf(id) > activeIndex) ??
      pendingIds[0];
    if (!nextId) return;
    setActivePaneId(nextId);
    if (maximizedPaneId) setMaximizedPaneId(nextId);
    setPaneFocusId(nextId);
  };

  // 【補足】paneFocusId が設定されたら、そのペインを表示範囲までスクロールし、ペインの枠
  // （tabIndex=-1 の div）にフォーカスを移す。一度処理したら null に戻す。
  useLayoutEffect(() => {
    if (!paneFocusId) return;
    const pane = Array.from(panesRef.current?.children ?? []).find(
      (element) => element.getAttribute('data-pane-session-id') === paneFocusId,
    );
    pane?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    // Approval panels submit on Escape, Enter, and digits. Navigation must
    // stop outside those keyboard scopes until the user deliberately enters.
    // （承認パネルは Escape・Enter・数字キーで確定してしまう。ペイン移動ではそれらのキーボード範囲の
    // 外側（ペインの枠）でフォーカスを止め、利用者が意図して中に入るまで待つ必要がある。）
    if (pane instanceof HTMLElement) pane.focus({ preventScroll: true });
    setPaneFocusId(null);
  }, [paneFocusId]);

  // Maximize only makes sense against another pane, so drop it whenever it no
  // longer can hold: the maximized pane left the set (closed here, or removed by
  // a controlled-mode sync), or the split shrank to a lone pane. Without the
  // length guard a surviving maximized pane would keep a stale `maximizedPaneId`
  // that silently re-hides the next pane a controlled parent adds back.
  //
  // 日本語
  // 最大化は他のペインがあってこそ意味があるので、成り立たなくなったら解除する: 最大化中のペインが集合から
  // 消えた（ここで閉じた、または制御モードの同期で取り除かれた）、または分割が 1 ペインに縮んだ場合。
  // ペイン数の確認が無いと、生き残った最大化ペインが古い `maximizedPaneId` を持ち続け、制御モードの親が
  // 次に戻したペインを黙って隠してしまう。
  useEffect(() => {
    if (
      maximizedPaneId &&
      (paneIds.length < 2 || !paneIds.includes(maximizedPaneId))
    ) {
      setMaximizedPaneId(null);
    }
  }, [paneIds, maximizedPaneId]);

  // Escape restores the tiled layout, but only when the key is otherwise unused:
  // defer to an open picker (its own Escape closes it first), and never steal
  // Escape from the composer — it cancels the in-flight turn / closes its menus —
  // or from an open dialog. `isEditableTarget` covers `.cm-editor` and dialog
  // keyboard scopes, so a maximized pane's composer keeps its Escape.
  //
  // 日本語
  // Escape でタイル表示に戻す。ただし、そのキーが他で使われていない場合だけ。開いている選択リストには
  // 譲り（そちらの Escape が先に閉じる）、入力欄（コンポーザー: 実行中のターンのキャンセルやメニューを
  // 閉じるのに使う）や開いているダイアログから Escape を奪わない。`isEditableTarget` は `.cm-editor` と
  // ダイアログのキーボード範囲を含むので、最大化ペインのコンポーザーは Escape を保てる。
  useEffect(() => {
    if (!maximizedPaneId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (pickerOpen || isEditableTarget(event.target)) return;
      setMaximizedPaneId(null);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [maximizedPaneId, pickerOpen]);

  // 【補足】選択リストに出す候補: 既にペインとして開いていないセッション。
  const available = useMemo(
    () => allSessions.filter((session) => !paneIds.includes(session.sessionId)),
    [allSessions, paneIds],
  );
  // The cached catalog may lag behind sessions created elsewhere, so the button
  // must stay clickable whenever another pane fits. The picker reloads on open
  // and reports an empty list itself.
  // （キャッシュされたカタログは他所で作られたセッションに追いついていないことがあるので、もう 1 ペイン
  // 入る限りボタンは押せるままにする。選択リストは開いたときに再読み込みし、空なら自ら空と表示する。）
  const canAdd = paneIds.length < MAX_PANES;
  // Only offer per-pane maximize once there's another pane to maximize against —
  // a lone pane already fills the split.
  // （ペインごとの最大化は、比べる他のペインがあるときだけ提供する。1 ペインならすでに全体を埋めている。）
  const canMaximize = paneIds.length > 1;

  return (
    <div className={styles.split} data-testid="split-view">
      <header className={styles.toolbar}>
        <button
          type="button"
          className={styles.backButton}
          ref={backButtonRef}
          onClick={onExit}
          aria-label={t('common.back')}
          title={t('common.back')}
        >
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path
              d="M15 18l-6-6 6-6"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
        <span className={styles.title}>{t('splitView.title')}</span>
        <span className={styles.count}>
          {t('splitView.count', { count: paneIds.length })}
        </span>
        <span className="sr-only" role="status">
          {pendingIds.length > 0
            ? t('splitView.pendingCount', { count: pendingIds.length })
            : ''}
        </span>
        {pendingIds.length > 0 && (
          <button
            type="button"
            className={styles.pendingButton}
            onClick={goToPendingPane}
            ref={setPendingButtonRef}
            title={t('splitView.nextPending')}
            aria-label={`${t('splitView.pendingCount', {
              count: pendingIds.length,
            })} — ${t('splitView.nextPending')}`}
          >
            {t('splitView.pendingCount', { count: pendingIds.length })}
          </button>
        )}
        <div className={styles.addWrap} ref={addWrapRef}>
          <button
            type="button"
            className={styles.addButton}
            disabled={!canAdd}
            aria-haspopup="listbox"
            aria-expanded={pickerOpen}
            onClick={() => setPickerOpen((open) => !open)}
          >
            + {t('splitView.addPane')}
          </button>
          {pickerOpen && (
            <ul className={styles.picker} role="listbox">
              {available.length === 0 && (
                <li className={styles.pickerEmpty} role="presentation">
                  {t('splitView.noOtherSessions')}
                </li>
              )}
              {available.map((session) => (
                <li key={session.sessionId} role="option" aria-selected="false">
                  <button
                    type="button"
                    className={styles.pickerItem}
                    onClick={() => addPane(session.sessionId)}
                  >
                    <span className={styles.pickerItemLabel}>
                      {titleById.get(session.sessionId) ??
                        session.sessionId.slice(0, 8)}
                    </span>
                    {multiWorkspace && (
                      <span
                        className={styles.pickerItemWorkspace}
                        title={session.workspaceCwd}
                      >
                        {workspaceLabelForCwd(
                          session.workspaceCwd,
                          connection.capabilities?.workspaces,
                        )}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </header>

      <div className={styles.panes} ref={panesRef}>
        {paneIds.length === 0 ? (
          <div className={styles.empty}>{t('splitView.empty')}</div>
        ) : (
          paneIds.map((sessionId) => {
            const paneWorkspaceCwd = workspaceCwdById.get(sessionId);
            const isMaximized = maximizedPaneId === sessionId;
            // When one pane is maximized, the rest stay mounted (their sessions
            // keep streaming) but are hidden via CSS — a purely visual solo.
            // （1 つのペインを最大化しても他のペインはマウントされたまま（セッションのストリーミングは
            // 継続）で、CSS で隠すだけ。見た目だけの単独表示。）
            const isHidden = maximizedPaneId !== null && !isMaximized;
            // 【補足】以下の JSX 内にある既存コメント（ErrorBoundary の前）の訳: 描画時のクラッシュを
            // そのペイン内に閉じ込める。あるセッションの不正なブロックで分割全体が真っ白になってはならない。
            // 【補足】ペインの構成: ErrorBoundary（ペイン単位の例外隔離）→ DaemonSessionProvider（セッション
            // ごとの接続）→ TerminalArchivedReporter（アーカイブ通知）・AssistantTurnSettlementObserver
            // （応答完了通知）・ChatPane（実際のチャット UI）。
            // onPointerDownCapture / onFocusCapture はキャプチャフェーズ（子より先に親で受ける）で、
            // ペイン内のどこを触ってもそのペインをアクティブにする。
            return (
              <div
                className={styles.paneSlot}
                data-pane-session-id={sessionId}
                data-pane-hidden={isHidden ? '' : undefined}
                role="group"
                aria-label={titleById.get(sessionId) ?? sessionId.slice(0, 8)}
                tabIndex={-1}
                onPointerDownCapture={(event) => {
                  if (event.currentTarget.contains(event.target as Node)) {
                    setActivePaneId(sessionId);
                  }
                }}
                onFocusCapture={(event) => {
                  if (event.currentTarget.contains(event.target as Node)) {
                    setActivePaneId(sessionId);
                  }
                }}
                // Include the resolved workspace in the key on a multi-workspace
                // daemon so a pane whose workspace resolves only after mount (e.g.
                // a `?split=` deep link) remounts under the right workspace rather
                // than staying attached with the primary cwd.
                // （複数ワークスペース構成のデーモンでは、解決済みのワークスペースを key に含める。これにより、
                // マウント後にワークスペースが判明したペイン（例: `?split=` のディープリンク）は、主ワークスペースの
                // cwd で接続されたままにならず、正しいワークスペースで再マウントされる。
                // 【補足】React は key が変わると要素を別物とみなして作り直す。）
                key={
                  scopePanesByWorkspace
                    ? `${sessionId}:${paneWorkspaceCwd ?? ''}`
                    : sessionId
                }
              >
                {/* Contain a render crash to its own pane — a malformed block in
                  one session must not white-screen the whole split. */}
                <ErrorBoundary
                  label={`split-pane:${sessionId}`}
                  resetKeys={[sessionId]}
                  fallback={(error) => (
                    <div className={styles.paneError} role="alert">
                      <div className={styles.paneErrorTitle}>
                        {titleById.get(sessionId) ?? sessionId.slice(0, 8)}
                      </div>
                      <div className={styles.paneErrorMessage}>
                        {t('splitView.paneError')}: {error.message}
                      </div>
                      <button
                        type="button"
                        className={styles.paneErrorClose}
                        onClick={() => removePane(sessionId)}
                      >
                        {t('splitView.closePane')}
                      </button>
                    </div>
                  )}
                >
                  <DaemonSessionProvider
                    sessionId={sessionId}
                    // Attach the pane under its session's own workspace. Only on
                    // a multi-workspace daemon — passing it on a single-workspace
                    // daemon would flip a deep-linked pane's prop from undefined
                    // to the primary cwd once the list resolves, needlessly
                    // re-attaching it. Undefined falls back to the provider's
                    // primary cwd, i.e. today's behavior.
                    // （ペインをそのセッション自身のワークスペースの下に接続する。複数ワークスペース構成のときだけ。
                    // 単一ワークスペースのデーモンで渡すと、一覧が解決した時点でディープリンクのペインの prop が
                    // undefined から主ワークスペースの cwd に変わり、不要な再接続を招く。undefined なら Provider の
                    // 主ワークスペースの cwd、つまり従来どおりの動作になる。）
                    workspaceCwd={
                      scopePanesByWorkspace
                        ? (paneWorkspaceCwd ?? workspaceCwd)
                        : undefined
                    }
                    // Distinct from the main view's client (and from any other
                    // tab's panes) for the same session, so the attachments don't
                    // collide on one client identity.
                    // （同じセッションでも、メインビューのクライアント（および他タブのペイン）とは異なる ID にして、
                    // 接続が 1 つのクライアント ID 上で衝突しないようにする。）
                    clientId={`split-pane:${instanceId}:${sessionId}`}
                    historyPageSize={historyPageSize}
                    subagentTranscriptMode="summary"
                    maxBlocks={WEB_SHELL_MAX_TRANSCRIPT_BLOCKS}
                    suppressOwnUserEcho
                    restartEventStreamOnPrompt={restartSseOnPrompt}
                  >
                    <TerminalArchivedReporter
                      sessionId={sessionId}
                      onReport={reportTerminalArchived}
                    />
                    {onAssistantTurnSettled ? (
                      <AssistantTurnSettlementObserver
                        onAssistantTurnSettled={onAssistantTurnSettled}
                      />
                    ) : null}
                    <ChatPane
                      showResponseTokensPerSecond={showResponseTokensPerSecond}
                      title={titleById.get(sessionId)}
                      sessionSummary={sessionById.get(sessionId)}
                      showSessionDetails={showSessionDetails}
                      isActive={activeId === sessionId}
                      onApprovalChange={handleApprovalChange}
                      workspaceCwd={paneWorkspaceCwd}
                      reportCatalogTurnCompletion={
                        sessionId !== currentSessionId ||
                        paneWorkspaceCwd !== connection.workspaceCwd
                      }
                      renderHeaderActions={renderPaneHeaderActions}
                      hidden={isHidden}
                      voiceUserRevision={voiceUserRevision}
                      voiceWorkspaceRevisions={voiceWorkspaceRevisions}
                      voiceWorkspaces={voiceWorkspaces}
                      onClose={() => removePane(sessionId)}
                      onToggleMaximize={
                        canMaximize
                          ? () => toggleMaximize(sessionId)
                          : undefined
                      }
                      isMaximized={isMaximized}
                      onError={onError}
                      onImageIngestionNotice={onImageIngestionNotice}
                      onSlashCommand={onSlashCommand}
                      modelManagement={modelManagement}
                      unavailableModels={unavailableModels}
                      mountUnavailableModelTooltip={
                        mountUnavailableModelTooltip
                      }
                      onOpenGoals={onOpenGoals}
                      onRightPanelOpen={onRightPanelOpen}
                      onOpenMonitor={onOpenMonitor}
                      onPaneArtifactsChange={onPaneArtifactsChange}
                      registerContextUsageControls={
                        registerContextUsageControls
                      }
                      onBeforeContextCompress={onBeforeContextCompress}
                      onOpenContextUsage={onOpenContextUsage}
                      messageTurnOutputs={messageTurnOutputs}
                      sessionWorkflowEnabled={sessionWorkflowEnabled}
                      planControlVisible={planControlVisible}
                    />
                  </DaemonSessionProvider>
                </ErrorBoundary>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
