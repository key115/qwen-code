// 【補足】このファイルの役割: セッションの詳細情報（ワークスペース・ブランチ・紐付く PR/Issue・状態・セッション ID）を
// 表示する部品と、それをホバー/クリックでポップオーバー表示するラッパー。
// - SessionDetailsContent: 詳細の中身。ポップオーバー（variant='popover'）とモバイルのアクションシート
//   （SessionActionSheet.tsx から variant='sheet'）の両方で使われる。
// - SessionDetailsTooltip: サイドバー行（WebShellSidebar.tsx / WorkspaceSection.tsx）、SessionOverviewPanel.tsx、
//   ChatPane.tsx などで、子要素にホバー（300ms 遅延）またはクリックで詳細ポップオーバーを付ける。
// - PR 行には自動修正ボタン（autofixPr/AutofixPrActionButton.tsx）を置ける。
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  CheckIcon,
  Clock3Icon,
  CopyIcon,
  FolderClosedIcon,
  GitBranchIcon,
  RadioTowerIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { writeClipboardText } from '../../utils/clipboard';
import { isExternalOpenUrl } from '../../utils/externalOpen';
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from '../ui/popover';
import {
  SessionIssueStateIcon,
  SessionPrStateIcon,
  sessionIssueStateLabel,
  sessionPrStateLabel,
} from '../SessionPrStateIcon';
import { openableSessionPrs } from '../SessionPrBadge';
import { AutofixPrActionButton } from '../autofixPr/AutofixPrActionButton';
import styles from './WebShellSidebar.module.css';
import { resolveSessionDetailsCollisionBoundary } from './sessionDetailsCollisionBoundary';
import { SidebarHoverSuppressionContext } from './sidebar-hover-suppression';

// 【補足】主な props:
// - time: 表示用に整形済みの時刻文字列。completedUnread: 完了済みだが未読か。
// - statusLabel: 状態表示の上書き（指定時は自動判定の status の代わりに使う）。
// - details: 追加で差し込む任意の内容。readOnly: true なら自動修正ボタン等の操作を出さない。
// - actionTabIndex / copyButtonTabIndex: ホバー表示時は -1 にして Tab 移動の対象から外す。
// - resetSignal: 値が変わるとコピー状態をリセットする（ポップオーバーの開閉に連動させる）。
// - onActionTriggered: 自動修正などの操作実行後に呼ばれ、親がポップオーバー/シートを閉じる。
export interface SessionDetailsContentProps {
  session: DaemonSessionSummary;
  label: string;
  time: string;
  completedUnread: boolean;
  statusLabel?: string;
  workspaceLabel?: string;
  details?: ReactNode;
  readOnly?: boolean;
  variant?: 'popover' | 'sheet';
  actionTabIndex?: number;
  copyButtonTabIndex?: number;
  copyButtonRef?: RefObject<HTMLButtonElement | null>;
  resetSignal?: boolean;
  onActionTriggered?: () => void;
}

export function SessionDetailsContent({
  session,
  label,
  time,
  completedUnread,
  statusLabel,
  workspaceLabel,
  details,
  readOnly = false,
  variant = 'popover',
  actionTabIndex,
  copyButtonTabIndex,
  copyButtonRef,
  resetSignal = true,
  onActionTriggered,
}: SessionDetailsContentProps) {
  const { t } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>(
    'idle',
  );
  // 【補足】copyAttemptRef: コピー操作の世代番号。非同期のクリップボード書き込み完了時に
  // 最新の操作かどうかを判定し、古い結果やリセット後の結果で状態を上書きしないために使う。
  // copyResetTimerRef: 「コピーしました」表示を 2 秒後に戻すタイマー。
  const copyAttemptRef = useRef(0);
  const copyResetTimerRef = useRef<number | undefined>(undefined);

  // 【補足】アンマウント時にタイマーを解除し、世代を進めて保留中の結果を無効化する。
  useEffect(() => {
    return () => {
      window.clearTimeout(copyResetTimerRef.current);
      copyAttemptRef.current += 1;
    };
  }, []);

  // 【補足】対象セッションが変わった・開閉されたらコピー状態を初期化する。
  useEffect(() => {
    copyAttemptRef.current += 1;
    window.clearTimeout(copyResetTimerRef.current);
    setCopyStatus('idle');
  }, [session.sessionId, resetSignal]);

  // 【補足】ブランチ表示は worktree のブランチ → worktree のスラッグ → セッションのブランチ名の順に採用する。
  // PR は新しいものから表示するため配列を反転してから、外部で開ける PR だけに絞る（openableSessionPrs）。
  const folderPath = session.workspaceCwd;
  const branch =
    session.worktree?.branch || session.worktree?.slug || session.branch?.name;
  const prs = openableSessionPrs([...(session.prs ?? [])].reverse());
  // Stacked PRs can close the same issue; list it once, under its newest PR.
  // 積み重ね（stacked）PR が同じ Issue をクローズすることがあるので、最も新しい PR の分として 1 回だけ表示する。
  // 【補足】Set.add() は Set 自身（truthy）を返すため、filter 内で「未登録なら登録して true」という重複排除に使っている。
  const seenIssueUrls = new Set<string>();
  const issues = prs
    .flatMap((pr) => pr.issues ?? [])
    .filter(
      (issue) =>
        isExternalOpenUrl(issue.url) &&
        !seenIssueUrls.has(issue.url) &&
        seenIssueUrls.add(issue.url),
    );
  // A turn in flight hides the row's background dot and the blocked states
  // outrank it, so this status is where background work still gets named.
  // Blocked-state precedence is pinned. The unread arm mirrors the row's dot
  // precedence — the unread dot outranks the running/active-work dots, the
  // background dot outranks unread — and carries the suffix for the same
  // hidden-background reason. The background-only arm already names it and
  // must not repeat it.
  //
  // 日本語
  // ターン（応答生成）の実行中は行のバックグラウンド実行ドットが隠れ、ブロック状態（承認待ち等）もそれより優先されるため、
  // バックグラウンド処理の存在を伝えられるのはこのステータス表示だけになる。ブロック状態の優先順位は固定。
  // 未読の分岐は行のドットの優先順位（未読ドットは実行中/アクティブ作業のドットより優先、バックグラウンドドットは未読より優先）に
  // 合わせており、同じ「バックグラウンドが隠れる」理由で接尾辞を付ける。バックグラウンドのみの分岐は既にそれを
  // 表示しているので繰り返してはならない。
  // 【補足】判定の優先順: 承認待ち → ユーザーへの質問待ち → バックグラウンドのみ実行中 → 完了・未読 → 実行中 →
  // アクティブ作業あり → 状態不明 → 待機中（接続クライアント数付き）。
  const backgroundSuffix = session.hasRunningBackgroundTasks
    ? ` · ${t('background.running')}`
    : '';
  const status = session.isWaitingForPermission
    ? `${t('sessionsOverview.status.needsApproval')}${backgroundSuffix}`
    : session.isWaitingForUserQuestion
      ? `${t('sessionsOverview.status.askUserQuestion')}${backgroundSuffix}`
      : !session.hasActivePrompt && session.hasRunningBackgroundTasks
        ? t('background.running')
        : completedUnread
          ? `${t('sidebar.completedUnread')}${backgroundSuffix}`
          : session.hasActivePrompt
            ? `${t('sidebar.running')}${backgroundSuffix}`
            : session.activeWorkState === 'active'
              ? t('sidebar.activeWork')
              : session.activeWorkState === 'unknown'
                ? t('sidebar.activityUnknown')
                : `${t('sessionsOverview.status.idle')} · ${t('sidebar.clients', { count: session.clientCount ?? 0 })}`;
  const isSheet = variant === 'sheet';

  // 【補足】描画構成: ヘッダー（ポップオーバー時のみタイトルと時刻。シート時は時刻行のみ）、ワークスペース、ブランチ、
  // PR 行（状態アイコン・外部リンク・自動修正ボタン）、Issue 行、状態行、追加内容、セッション ID とコピーボタン。
  // リンクのクリックは stopPropagation で背後の行（セッションを開く操作）に伝播させない。
  // 状態行の JSX コメント（英語）の訳: 状態の上書き（statusLabel）は行の表示を置き換えるが、隠れたバックグラウンド処理は
  // 引き続き表示しなければならない — これらの状態では行側がそのドットを隠すため（だから backgroundSuffix を付ける）。
  // コピー結果は aria-live="polite" の領域でスクリーンリーダーにも通知する。
  return (
    <div
      className={
        isSheet
          ? 'flex flex-col gap-2 rounded-lg border border-border/60 bg-muted/40 p-3 text-xs text-muted-foreground'
          : 'flex min-h-0 flex-col gap-2.5 overflow-y-auto overscroll-contain'
      }
    >
      {!isSheet && (
        <div className={styles.sessionDetailsHeader}>
          <span
            className={`${styles.sessionDetailsTitle} !whitespace-normal break-words`}
          >
            {label}
          </span>
          {time && <span className={styles.sessionDetailsTime}>{time}</span>}
        </div>
      )}
      {isSheet && time && (
        <div className={styles.sessionDetailsRow}>
          <Clock3Icon aria-hidden="true" />
          <span>{time}</span>
        </div>
      )}
      <div className={styles.sessionDetailsRow}>
        <FolderClosedIcon aria-hidden="true" />
        <span
          className="!whitespace-normal break-all"
          title={workspaceLabel ?? folderPath}
        >
          {workspaceLabel ?? folderPath}
        </span>
      </div>
      {branch && (
        <div className={styles.sessionDetailsRow}>
          <GitBranchIcon aria-hidden="true" />
          <span className="!whitespace-normal break-all" title={branch}>
            {branch}
          </span>
        </div>
      )}
      {prs.map((pr, index) => {
        const stateLabel = sessionPrStateLabel(t, pr.state);
        return (
          // Index composite: a hand-edited sidecar can carry duplicate
          // numbers (the reader validates shape, not uniqueness), and a
          // duplicate key would reconcile rows against each other. The
          // list is a stable per-snapshot order, so index keys are safe.
          // インデックスを含む複合キー: 手で編集されたサイドカー（sidecar）ファイルには重複した PR 番号が
          // 入り得る（読み込み側は形を検証するが一意性は検証しない）。キーが重複すると行同士が誤って
          // 突き合わされてしまう。リストはスナップショットごとに安定した順序なので、インデックスキーで安全。
          <div
            className={styles.sessionDetailsRow}
            key={`${index}-${pr.number}`}
          >
            <SessionPrStateIcon state={pr.state} />
            <a
              href={pr.url}
              target="_blank"
              rel="noreferrer"
              title={pr.url}
              onClick={(event) => {
                event.stopPropagation();
                openExternalLink(event, pr.url);
              }}
            >
              {t('sidebar.sessionPr', { number: pr.number })}
              {stateLabel ? (
                <span className="sr-only">{` · ${stateLabel}`}</span>
              ) : null}
            </a>
            {!readOnly && (
              <AutofixPrActionButton
                prNumber={pr.number}
                prUrl={pr.url}
                prState={pr.state}
                workspaceCwd={session.workspaceCwd}
                compact
                tabIndex={actionTabIndex}
                onTriggered={onActionTriggered}
              />
            )}
          </div>
        );
      })}
      {issues.map((issue, index) => {
        const stateLabel = sessionIssueStateLabel(t, issue.state);
        return (
          <div
            className={styles.sessionDetailsRow}
            key={`issue-${index}-${issue.number}`}
          >
            <SessionIssueStateIcon state={issue.state} />
            <a
              href={issue.url}
              target="_blank"
              rel="noreferrer"
              title={issue.url}
              onClick={(event) => {
                event.stopPropagation();
                openExternalLink(event, issue.url);
              }}
            >
              {t('sidebar.sessionIssue', { number: issue.number })}
              {stateLabel ? (
                <span className="sr-only">{` · ${stateLabel}`}</span>
              ) : null}
            </a>
          </div>
        );
      })}
      <div className={styles.sessionDetailsRow}>
        <RadioTowerIcon aria-hidden="true" />
        {/* An override replaces the line but must keep naming hidden
            background work: the row hides that dot in these states. */}
        <span>
          {statusLabel ? `${statusLabel}${backgroundSuffix}` : status}
        </span>
      </div>
      {details}
      <div className={styles.sessionDetailsIdRow}>
        <span
          className="!whitespace-normal break-all"
          data-web-shell-session-id
          title={session.sessionId}
        >
          {session.sessionId}
        </span>
        <button
          type="button"
          ref={copyButtonRef}
          tabIndex={copyButtonTabIndex}
          className={
            isSheet
              ? `${styles.sessionDetailsCopyButton} ${styles.sessionDetailsCopyButtonSheet}`
              : styles.sessionDetailsCopyButton
          }
          data-web-shell-session-id-copy
          aria-label={t('sidebar.copySessionId')}
          title={t('sidebar.copySessionId')}
          onClick={() => {
            const copyAttempt = ++copyAttemptRef.current;
            void writeClipboardText(session.sessionId)
              .then(() => {
                if (copyAttemptRef.current === copyAttempt) {
                  setCopyStatus('copied');
                  window.clearTimeout(copyResetTimerRef.current);
                  copyResetTimerRef.current = window.setTimeout(() => {
                    if (copyAttemptRef.current === copyAttempt) {
                      setCopyStatus('idle');
                    }
                  }, 2000);
                }
              })
              .catch(() => {
                if (copyAttemptRef.current === copyAttempt) {
                  setCopyStatus('failed');
                }
              });
          }}
        >
          {copyStatus === 'copied' ? (
            <CheckIcon aria-hidden="true" />
          ) : (
            <CopyIcon aria-hidden="true" />
          )}
        </button>
        <span
          className={
            copyStatus === 'copied' ? 'sr-only' : styles.sessionDetailsCopied
          }
          aria-live="polite"
        >
          {copyStatus === 'copied'
            ? t('sidebar.sessionIdCopied')
            : copyStatus === 'failed'
              ? t('sidebar.copySessionIdFailed')
              : ''}
        </span>
      </div>
    </div>
  );
}

// 【補足】主な props:
// - openOnClick: true ならクリックで開閉するポップオーバー（PopoverTrigger）。false ならホバーで開く（PopoverAnchor）。
// - ownerToken: 複数のエントリポイントで同じ詳細表示を共有するためのトークン（下の selfOwnerToken の説明参照）。
// - open / onOpenChange: 指定すると親が開閉状態を管理する「制御」モード、未指定なら内部状態で管理する。
// - side: ポップオーバーを出す方向。children: アンカーとなる要素（1 つの ReactElement）。
interface SessionDetailsTooltipProps {
  session: DaemonSessionSummary;
  label: string;
  time: string;
  completedUnread: boolean;
  statusLabel?: string;
  workspaceLabel?: string;
  details?: ReactNode;
  readOnly?: boolean;
  openOnClick?: boolean;
  ownerToken?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  side?: 'right' | 'bottom';
  children: ReactElement;
}

export function SessionDetailsTooltip({
  session,
  label,
  time,
  completedUnread,
  statusLabel,
  workspaceLabel,
  details,
  readOnly = false,
  openOnClick = false,
  ownerToken,
  open: controlledOpen,
  onOpenChange,
  side = 'right',
  children,
}: SessionDetailsTooltipProps) {
  // 【補足】制御/非制御の両対応: 親が open を渡せばそれを、渡さなければ内部状態を使う（React の一般的なパターン）。
  // 主な ref: openTimerRef/closeTimerRef（ホバーの開閉遅延タイマー）、anchorRef（アンカー要素）、
  // restoreFocusRef（閉じたときにフォーカスをアンカーへ戻すか）、hoverSuppressedRef（ホバー抑止中か）。
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = onOpenChange ?? setUncontrolledOpen;
  const openTimerRef = useRef<number | undefined>(undefined);
  const closeTimerRef = useRef<number | undefined>(undefined);
  const anchorRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const copyButtonRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);
  const hoverSuppressionActive = useContext(SidebarHoverSuppressionContext);
  const hoverSuppressedRef = useRef(hoverSuppressionActive);
  hoverSuppressedRef.current = hoverSuppressionActive;
  // 【補足】SidebarHoverSuppressionContext は WebShellSidebar.tsx が提供し、セッションメニュー・グループメニュー・
  // アクションシートが開いている間 true になる。その間はホバーでの詳細表示を抑止する。
  // The overview shares one token so its own entry points replace each
  // other; every other instance keeps its own, so a hover elsewhere (e.g.
  // the sidebar) never moves focus out of this popover.
  // 概要パネル（overview）は 1 つのトークンを共有し、パネル内の複数の入口同士で表示を置き換え合う。
  // それ以外のインスタンスは各自のトークンを持つので、別の場所（例: サイドバー）でのホバーが
  // このポップオーバーからフォーカスを奪うことはない。
  const selfOwnerToken = useId();
  const detailsOwner = ownerToken ?? selfOwnerToken;
  // 【補足】ポップオーバーがはみ出さないようにする境界要素（collision boundary）。
  // 下方向表示ではペイン（[data-pane-session-id]）と Web Shell ルート、右方向表示ではルートまたはサイドバー（aside）。
  // `.filter((element): element is HTMLElement => ...)` はユーザー定義型ガードで、null/undefined を除いた配列の型を
  // HTMLElement[] に絞り込む（Java には無い、戻り値で型を絞る仕組み）。
  const collisionBoundary = open
    ? side === 'bottom'
      ? [
          anchorRef.current?.closest<HTMLElement>('[data-pane-session-id]'),
          anchorRef.current?.closest<HTMLElement>('[data-web-shell-root]'),
        ].filter((element): element is HTMLElement => Boolean(element))
      : resolveSessionDetailsCollisionBoundary(anchorRef.current)
    : null;

  // 【補足】アンマウント時に開閉タイマーを解除する。
  useEffect(() => {
    return () => {
      window.clearTimeout(openTimerRef.current);
      window.clearTimeout(closeTimerRef.current);
    };
  }, []);

  // A click-pinned popover unmounts together with its anchor row (e.g. live
  // state re-sorts the row off the page). Layout cleanups run before the
  // row's DOM is removed, so if the popover still holds focus, hand it to
  // the panel root here — otherwise the browser drops it to <body>.
  //
  // 日本語
  // クリックで固定表示されたポップオーバーは、アンカーの行と一緒にアンマウントされる（例: ライブ状態の変化で
  // 行が並び替えられページ外に出たとき）。レイアウト effect の cleanup は行の DOM が削除される前に実行されるので、
  // ポップオーバーがまだフォーカスを持っていればここでパネルのルートに渡す。そうしないとブラウザはフォーカスを <body> に落とす。
  // 【補足】useLayoutEffect の cleanup は DOM 変更の直前に同期実行されるため、通常の useEffect では間に合わない。
  // Shadow DOM 内に埋め込まれている場合に備え、shadowRoot.activeElement をたどって実際のフォーカス要素を求める。
  useLayoutEffect(() => {
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps -- read at unmount, a mount-time copy would always be null
      const content = contentRef.current;
      if (!content) return;
      let active: Element | null = content.ownerDocument.activeElement;
      while (active?.shadowRoot?.activeElement) {
        active = active.shadowRoot.activeElement;
      }
      if (!active || !content.contains(active)) return;
      anchorRef.current
        ?.closest<HTMLElement>('[data-web-shell-session-panel]')
        ?.focus({ preventScroll: true });
    };
  }, []);

  // 【補足】閉じた（またはセッションが変わった）ときは保留中の開閉タイマーを解除する。
  useEffect(() => {
    if (!open) {
      window.clearTimeout(openTimerRef.current);
      window.clearTimeout(closeTimerRef.current);
    }
  }, [session.sessionId, open]);

  const cancelClose = useCallback(
    () => window.clearTimeout(closeTimerRef.current),
    [],
  );
  // 【補足】ホバーで 300ms 後に開く。抑止中・既に開いている場合は何もしない。タイマー発火時にも抑止状態を再確認する。
  const openAfterDelay = () => {
    cancelClose();
    if (hoverSuppressedRef.current || open) return;
    window.clearTimeout(openTimerRef.current);
    openTimerRef.current = window.setTimeout(() => {
      if (hoverSuppressedRef.current) return;
      const anchor = anchorRef.current;
      let activeElement = anchor?.ownerDocument.activeElement;
      while (activeElement?.shadowRoot?.activeElement) {
        activeElement = activeElement.shadowRoot.activeElement;
      }
      // Move focus before replacing its owner so the new hover stays open.
      // 所有者（同じトークンの別の詳細表示）を置き換える前にフォーカスを移し、新しいホバー表示が開いたままになるようにする。
      // 【補足】フォーカスが旧ポップオーバー内に残っていると、旧ポップオーバーが閉じる際のフォーカス移動で
      // 新しい表示まで閉じてしまうため、先にアンカーへフォーカスを移す【推測】。
      if (
        activeElement?.closest(
          `[data-web-shell-session-details-content="${detailsOwner}"]`,
        )
      ) {
        anchor?.focus({ preventScroll: true });
      }
      setOpen(true);
    }, 300);
  };
  // 【補足】close: 通常の閉じる操作（閉じた後アンカーへフォーカスを戻す）。
  // dismissForNavigation: 自動修正等の操作で画面遷移するときの閉じる操作（フォーカスを戻さない）。
  const close = useCallback(() => {
    window.clearTimeout(openTimerRef.current);
    cancelClose();
    restoreFocusRef.current = true;
    setOpen(false);
  }, [cancelClose, setOpen]);
  const dismissForNavigation = useCallback(() => {
    window.clearTimeout(openTimerRef.current);
    cancelClose();
    restoreFocusRef.current = false;
    setOpen(false);
  }, [cancelClose, setOpen]);

  // 【補足】ホバー抑止が有効になったら、開く予定のタイマーを取り消し、ホバーで開いていた表示は閉じる
  // （クリックで固定表示したものは閉じない）。
  useEffect(() => {
    if (hoverSuppressionActive) {
      window.clearTimeout(openTimerRef.current);
    }
    if (!hoverSuppressionActive || openOnClick || !open) return;
    close();
  }, [close, hoverSuppressionActive, open, openOnClick]);

  // 【補足】ポインターが離れたら 100ms 後に閉じる。その間にポップオーバー本体へ移動すれば cancelClose で取り消される
  // （アンカーからポップオーバーへマウスを移動する途中で閉じないための猶予）。
  const closeAfterDelay = () => {
    window.clearTimeout(openTimerRef.current);
    cancelClose();
    closeTimerRef.current = window.setTimeout(close, 100);
  };
  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      restoreFocusRef.current = false;
      setOpen(true);
    } else close();
  };

  // 【補足】描画構成:
  // - openOnClick なら PopoverTrigger（クリックで開閉）、そうでなければ PopoverAnchor にホバー系ハンドラーを付ける。
  //   タッチ操作（pointerType === 'touch'）ではホバー表示しない。押下（pointerdown）やクリックで即閉じる。
  // - PopoverContent: 開いたとき自動フォーカスを抑止し、クリック表示の場合だけコピーボタンへフォーカスする。
  //   閉じるときは restoreFocusRef が false ならフォーカス復帰を抑止する。
  //   updatePositionStrategy="always" で行の移動に追従して位置を更新し続ける。
  // - ホバー表示中は中身のボタンを tabIndex=-1 にしてキーボード移動の対象から外す。
  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      {openOnClick ? (
        <PopoverTrigger
          ref={(node) => {
            anchorRef.current = node;
          }}
          asChild
        >
          {children}
        </PopoverTrigger>
      ) : (
        <PopoverAnchor
          ref={(node) => {
            anchorRef.current = node;
          }}
          asChild
          onPointerEnter={(event) => {
            if (event.pointerType === 'touch') return;
            if (event.currentTarget.contains(event.target as Node)) {
              openAfterDelay();
            }
          }}
          onPointerLeave={closeAfterDelay}
          onPointerDownCapture={close}
          onClick={() => handleOpenChange(false)}
        >
          {children}
        </PopoverAnchor>
      )}
      <PopoverContent
        ref={contentRef}
        side={side}
        align="start"
        sideOffset={0}
        collisionBoundary={collisionBoundary ?? undefined}
        collisionPadding={8}
        updatePositionStrategy="always"
        showArrow
        role="dialog"
        data-web-shell-session-details-content={detailsOwner}
        aria-label={label}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (!openOnClick) return;
          copyButtonRef.current?.focus({ preventScroll: true });
          requestAnimationFrame(() => {
            copyButtonRef.current?.scrollIntoView({ block: 'nearest' });
          });
        }}
        onPointerEnter={openOnClick ? undefined : cancelClose}
        onCloseAutoFocus={(event) => {
          if (!restoreFocusRef.current) event.preventDefault();
        }}
        onPointerLeave={openOnClick ? undefined : closeAfterDelay}
        onClick={(event) => event.stopPropagation()}
        className={`${styles.sessionDetailsTooltip} max-h-(--radix-popover-content-available-height)`}
      >
        <SessionDetailsContent
          session={session}
          label={label}
          time={time}
          completedUnread={completedUnread}
          statusLabel={statusLabel}
          workspaceLabel={workspaceLabel}
          details={details}
          readOnly={readOnly}
          actionTabIndex={openOnClick ? undefined : -1}
          copyButtonTabIndex={openOnClick ? undefined : -1}
          copyButtonRef={copyButtonRef}
          resetSignal={open}
          onActionTriggered={dismissForNavigation}
        />
      </PopoverContent>
    </Popover>
  );
}
