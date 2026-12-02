// 【補足】このファイルの役割: サイドバーのワークスペース見出し行にポインターを乗せる（またはフォーカスする）と
// 右側に出る詳細ポップオーバー。フルパス、git ブランチと状態、セッション数（要対応・実行中・合計）、
// MCP/スキル/拡張機能/チャネル/コンテキスト/フックの件数を表示する。
// ブランチ行からはブランチピッカー（BranchPickerPopover.tsx）を入れ子のポップオーバーとして開ける。
// 呼び出し元: WorkspaceSection.tsx（見出し行を children として包む）。
// 開閉はホバー/フォーカスの遅延タイマーで制御し、入れ子のピッカーやポータル（DOM 上は別の場所に描画される要素）
// をまたぐポインター移動で誤って閉じないよう、多くの ref で状態を追跡している。
import type { DaemonWorkspaceGitStatus } from '@qwen-code/sdk/daemon';
import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactElement,
} from 'react';
import {
  BlocksIcon,
  CheckIcon,
  ChevronRightIcon,
  FileTextIcon,
  FolderClosedIcon,
  FolderOpenIcon,
  GitBranchIcon,
  MessageSquareIcon,
  PlugIcon,
  RadioTowerIcon,
  SparklesIcon,
  SquareTerminalIcon,
  WebhookIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { BranchPickerPopover } from '../BranchPickerPopover';
import {
  deriveStatus,
  gitBranchAriaLabel,
  gitBranchBadgeTone,
  gitStatusPhrases,
  hasComputedTreeSummary,
} from '../GitBranchIndicator';
import { Popover, PopoverAnchor, PopoverContent } from '../ui/popover';
import {
  formatOverviewValue,
  overviewDetail,
  overviewFacetHasIssue,
  type WorkspaceOverviewItem,
  type WorkspaceOverviewSnapshot,
  type WorkspaceSessionStats,
} from './workspaceOverviewModel';
import { resolveSessionDetailsCollisionBoundary } from './sessionDetailsCollisionBoundary';
import { SidebarHoverSuppressionContext } from './sidebar-hover-suppression';
import sidebarStyles from './WebShellSidebar.module.css';

// 【補足】条件付きで CSS クラス名を連結する小さなヘルパー（false/undefined は除外）。`...classes` は可変長引数。
function cx(...classes: Array<string | false | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

// 【補足】概要項目ごとのアイコン。Record<K, V> 型なので、WorkspaceOverviewItem の全キーを網羅しないとコンパイルエラーになる。
const ICONS: Record<WorkspaceOverviewItem, ComponentType<{ size?: number }>> = {
  mcp: PlugIcon,
  skills: SparklesIcon,
  extensions: BlocksIcon,
  channels: RadioTowerIcon,
  context: FileTextIcon,
  hooks: WebhookIcon,
};

interface WorkspaceDetailsTooltipProps {
  label: string;
  /** Real filesystem path; undefined for a synthetic fallback workspace. （実際のファイルシステムパス。合成されたフォールバック用ワークスペースでは undefined） */
  cwd?: string;
  branch?: string | null;
  gitStatus?: DaemonWorkspaceGitStatus;
  /** Session counts lifted out of the header into this popover. （見出し行からこのポップオーバーに移したセッション数） */
  sessions?: WorkspaceSessionStats;
  overview: WorkspaceOverviewSnapshot | undefined;
  items: readonly WorkspaceOverviewItem[];
  /**
   * Open the workspace folder in the daemon host's file manager. Only wired
   * when the daemon advertises `workspace_local_open` and the browser is on
   * the same machine; rejects when the host could not open it.
   *
   * 日本語
   * デーモンホストのファイルマネージャーでワークスペースのフォルダを開く。デーモンが `workspace_local_open` を
   * 公開しており、ブラウザが同じマシン上にある場合のみ設定される。ホストが開けなかった場合は reject する。
   */
  onOpenPathLocally?: () => Promise<void>;
  /**
   * Open a terminal at the workspace path on the daemon host. Only wired
   * when the daemon advertises `workspace_local_terminal` and the browser is
   * on the same machine; rejects when the host could not open it.
   *
   * 日本語
   * デーモンホスト上でワークスペースのパスを開いた端末（ターミナル）を起動する。デーモンが
   * `workspace_local_terminal` を公開しており、ブラウザが同じマシン上にある場合のみ設定される。
   * ホストが開けなかった場合は reject する。
   */
  onOpenTerminalLocally?: () => Promise<void>;
  /**
   * Interactive Git for this workspace's branch row. Wired only for trusted
   * workspaces with a real cwd and a known branch; a row without it keeps the
   * plain-text summary the demand-loading pass left behind.
   *
   * 日本語
   * このワークスペースのブランチ行で使う対話的な Git 操作。実際の cwd と既知のブランチを持つ信頼済み
   * ワークスペースにだけ設定される。これが無い行は、オンデマンド読み込みで得たプレーンテキストの要約のままになる。
   */
  gitActions?: {
    workspaceCwd: string;
    onOpenDiff: () => void;
    onOpenCommit?: () => void;
    onStatusRefreshed: (status: DaemonWorkspaceGitStatus) => void;
    /** A checkout creates no SSE event, so the row must re-read the branch. （チェックアウトでは SSE イベントが発生しないので、行側でブランチを読み直す必要がある） */
    onBranchChanged: () => void;
  };
  onOpenChange?: (open: boolean) => void;
  /**
   * Optional handler invoked when the user clicks a manageable overview row
   * (MCP, skills, extensions, channels, context, hooks). Rows without a
   * handler or excluded by `manageableItems` stay read-only.
   *
   * 日本語
   * 管理可能な概要行（MCP、スキル、拡張機能、チャネル、コンテキスト、フック）をクリックしたときに呼ぶ
   * ハンドラ（省略可）。ハンドラが無い行や `manageableItems` で除外された行は読み取り専用のまま。
   */
  onOpenOverviewItem?: (item: WorkspaceOverviewItem) => void;
  /**
   * Subset of overview facets that render as clickable management rows when
   * `onOpenOverviewItem` is provided. Defaults to all items when omitted.
   *
   * 日本語
   * `onOpenOverviewItem` が指定されているとき、クリック可能な管理行として描画する概要項目の部分集合。
   * 省略時はすべての項目。
   */
  manageableItems?: ReadonlySet<WorkspaceOverviewItem>;
  children: ReactElement;
}

/** Icon button with a 2 s check confirmation, for the local-open actions. （ローカルで開く操作用のアイコンボタン。成功すると 2 秒間チェックマークで確認表示する） */
function OpenLocallyButton({
  label,
  announcement,
  icon: Icon,
  onOpen,
  testId,
}: {
  label: string;
  /** Spoken via the live region on success; failures toast via onError. （成功時にライブリージョン経由で読み上げる文言。失敗は onError 経由のトースト通知で知らせる） */
  announcement: string;
  icon: ComponentType<{ size?: number }>;
  onOpen: () => Promise<void>;
  testId: string;
}) {
  // 【補足】opened: チェックマーク表示中、pending: 処理中（連打防止）、announced: スクリーンリーダー向け通知中。
  // アンマウント時にリセット用タイマーを確実に止める。
  const [opened, setOpened] = useState(false);
  const [pending, setPending] = useState(false);
  const [announced, setAnnounced] = useState(false);
  const resetTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(resetTimerRef.current), []);
  return (
    <>
      <button
        type="button"
        className={sidebarStyles.sessionDetailsCopyButton}
        aria-label={label}
        title={label}
        disabled={pending}
        {...{ [`data-web-shell-open-workspace-${testId}`]: true }}
        onClick={(event) => {
          event.stopPropagation();
          // One window per click: the daemon spawns unconditionally per call.
          // 1 クリックにつき 1 ウィンドウ: デーモンは呼び出しのたびに無条件でプロセスを起動するため、処理中は無視する。
          if (pending) return;
          setPending(true);
          void onOpen()
            .then(() => {
              setOpened(true);
              setAnnounced(true);
              window.clearTimeout(resetTimerRef.current);
              resetTimerRef.current = window.setTimeout(() => {
                setOpened(false);
                setAnnounced(false);
              }, 2000);
            })
            // The sidebar already surfaces the failure via onError; the
            // button simply keeps its idle icon.
            // 失敗はサイドバーがすでに onError で表示しているので、ボタンは通常のアイコンのままにするだけ。
            .catch(() => undefined)
            .finally(() => setPending(false));
        }}
      >
        {opened ? (
          <CheckIcon aria-hidden="true" />
        ) : (
          <Icon aria-hidden="true" />
        )}
      </button>
      <span className="sr-only" aria-live="polite">
        {announced ? announcement : ''}
      </span>
    </>
  );
}

/**
 * Hover details for a workspace header row: full path, git branch and the
 * facet counts that used to sit as chips under the expanded row. The popover
 * takes no persistent space, so known facets show even when their count is
 * zero; only unknown (unreported) facets stay hidden.
 *
 * 日本語
 * ワークスペース見出し行のホバー詳細: フルパス、git ブランチ、そして以前は展開した行の下にチップとして
 * 並んでいた各項目の件数を表示する。ポップオーバーは常設のスペースを取らないので、既知の項目は件数が 0 でも
 * 表示する。隠すのは未知（未報告）の項目だけ。
 *
 * 【補足】開閉の流れ:
 * - 見出し行へのポインター進入/フォーカスで 300ms 後に開く（タッチでは開かない）。
 * - ポインター離脱/フォーカス喪失で 100ms 後に閉じる（その間にポップオーバー内へ移動すれば取り消し）。
 * - 行の押下・クリックや、メニュー表示中（SidebarHoverSuppressionContext が true）は即座に閉じる。
 * - ブランチピッカーが開いている間は、ポインターが外れても閉じない。
 */
export function WorkspaceDetailsTooltip({
  label,
  cwd,
  branch,
  gitStatus,
  sessions,
  overview,
  items,
  onOpenPathLocally,
  onOpenTerminalLocally,
  gitActions,
  onOpenChange,
  onOpenOverviewItem,
  manageableItems,
  children,
}: WorkspaceDetailsTooltipProps) {
  const { t } = useI18n();
  const hoverSuppressed = useContext(SidebarHoverSuppressionContext);
  const [open, setOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const openTimerRef = useRef<number | undefined>(undefined);
  const closeTimerRef = useRef<number | undefined>(undefined);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const hoverSuppressedRef = useRef(hoverSuppressed);
  hoverSuppressedRef.current = hoverSuppressed;
  // The picker's state is mirrored in a ref because Radix focuses the picker
  // as it opens: the focus/blur handlers that follow must already see it as
  // open, or they close the details out from under the picker.
  // ピッカーの開閉状態を ref にも複製しているのは、Radix がピッカーを開く際にフォーカスを移すため。
  // その直後に走るフォーカス/ブラーのハンドラは、すでに「開いている」と認識できていなければならない。
  // そうでないと、ピッカーの足元で詳細ポップオーバーを閉じてしまう。
  const pickerOpenRef = useRef(false);
  // Hover is read from the row button, not from this popover's content. The
  // picker's content is portaled out of the DOM but stays a *React* child of
  // this content, and React computes enter/leave over the React tree — so a
  // pointer crossing onto the picker fires no leave here, while a crossing
  // from anywhere into the picker fires an enter. The row button and the
  // picker content are siblings in that tree, so its own leave does fire.
  // ホバー状態は、このポップオーバーのコンテンツではなく行のボタンから読み取る。ピッカーのコンテンツは
  // DOM 上はポータルで外に出ているが、React ツリー上はこのコンテンツの子のままで、React は enter/leave を
  // React ツリーに基づいて計算する。そのため、ピッカーへポインターが移ってもここでは leave が発生せず、
  // 逆にどこからでもピッカーへ入ると enter が発生する。行ボタンとピッカーのコンテンツはそのツリー上で
  // 兄弟なので、行ボタン自身の leave は正しく発生する。
  const rowHoverRef = useRef(false);
  const lastPointerDownTypeRef = useRef<string | null>(null);
  // 【補足】ポップオーバーをはみ出させない境界要素（Web Shell のルート要素、なければサイドバーの <aside>）。
  const collisionBoundary = open
    ? resolveSessionDetailsCollisionBoundary(
        anchorRef.current?.closest<HTMLElement>('aside') ?? null,
      )
    : null;

  useEffect(() => {
    return () => {
      window.clearTimeout(openTimerRef.current);
      window.clearTimeout(closeTimerRef.current);
    };
  }, []);

  // 【補足】開閉状態を親（WorkspaceSection.tsx）に通知する。アンマウント時は閉じたことにする。
  useEffect(() => {
    onOpenChange?.(open);
    return () => onOpenChange?.(false);
  }, [open, onOpenChange]);

  const gitSummary =
    gitStatusPhrases(deriveStatus(gitStatus), t).join(' · ') ||
    (hasComputedTreeSummary(gitStatus) ? t('git.clean') : '');
  // The compact chip's badge dot, lifted beside the branch name: the same
  // blue/amber/red severity read at a glance, without the icon overlay.
  // コンパクトなチップのバッジの点を、ブランチ名の横に持ってきたもの。アイコンの重ね表示なしで、
  // 同じ青/黄/赤の深刻度が一目でわかる。
  const gitDotTone = gitBranchBadgeTone(deriveStatus(gitStatus));
  const branchRowContent = (
    <>
      <GitBranchIcon aria-hidden="true" />
      <span className={sidebarStyles.sessionDetailsBranch}>
        <span title={branch ?? undefined}>{branch}</span>
        {gitDotTone && (
          <span
            className={sidebarStyles.sessionDetailsGitDot}
            data-tone={gitDotTone}
            aria-hidden="true"
          />
        )}
      </span>
      <span
        className={sidebarStyles.sessionDetailsRowValue}
        title={gitSummary || undefined}
      >
        {gitSummary}
      </span>
    </>
  );

  const cancelClose = useCallback(
    () => window.clearTimeout(closeTimerRef.current),
    [],
  );
  // 【補足】300ms 後に開く。ホバー抑止中やすでに開いている場合は何もしない。
  const openAfterDelay = () => {
    cancelClose();
    if (hoverSuppressedRef.current || open) return;
    window.clearTimeout(openTimerRef.current);
    openTimerRef.current = window.setTimeout(() => {
      if (!hoverSuppressedRef.current) setOpen(true);
    }, 300);
  };
  const close = useCallback(
    (restoreFocus = true) => {
      window.clearTimeout(openTimerRef.current);
      cancelClose();
      // This popover is anchored, not triggered, so Radix has no triggerRef to
      // restore to and suppresses its own fallback restore. Anything focused
      // inside either layer — the row, or the picker's own field — is about to
      // unmount with the content, so hand focus to the folder row rather than
      // let it fall to <body>. Focus anywhere else (a pointer user's composer)
      // is left alone, and facet navigation to a management panel skips restore.
      // このポップオーバーはトリガーではなくアンカーに紐づいているので、Radix には復帰先の triggerRef が無く、
      // 自前のフォールバック復帰も抑止している。どちらかのレイヤー内（行、またはピッカー自身の入力欄）に
      // フォーカスがあると、それはコンテンツと一緒にアンマウントされるので、<body> に落ちるのではなく
      // フォルダ行にフォーカスを渡す。それ以外の場所（ポインター利用者の入力欄など）のフォーカスはそのままにし、
      // 管理パネルへ移動する項目クリックでは復帰をスキップする。
      const active = document.activeElement;
      const focusInsideLayers =
        active instanceof HTMLElement &&
        (contentRef.current?.contains(active) === true ||
          active.closest('[data-slot="popover-content"]') !== null);
      pickerOpenRef.current = false;
      rowHoverRef.current = false;
      setPickerOpen(false);
      setOpen(false);
      if (focusInsideLayers && restoreFocus) {
        anchorRef.current?.querySelector<HTMLElement>('button')?.focus();
      }
    },
    [cancelClose],
  );

  // 【補足】ホバー抑止（サイドバーでメニュー等が開いた）になったら、保留中のタイマーを止め、
  // ピッカーが開いていなければ詳細を閉じる。
  useEffect(() => {
    if (hoverSuppressed) {
      window.clearTimeout(openTimerRef.current);
      cancelClose();
    }
    if (!hoverSuppressed || !open || pickerOpenRef.current) return;
    close(false);
  }, [cancelClose, close, hoverSuppressed, open]);
  const closeAfterDelay = () => {
    window.clearTimeout(openTimerRef.current);
    cancelClose();
    // Pinned: the branch picker is a separate layer the pointer reaches by
    // crossing out of this popover, so leaving must not tear it down.
    // 固定: ブランチピッカーは別レイヤーで、ポインターはこのポップオーバーの外へ出てからそこに到達するので、
    // 離脱によってピッカーを壊してはならない。
    if (pickerOpenRef.current) return;
    closeTimerRef.current = window.setTimeout(() => {
      if (!pickerOpenRef.current) close(!hoverSuppressedRef.current);
    }, 100);
  };
  // Closing the picker collapses the details, with one exception: the pointer
  // is still on the row that opened it. The collapse is not deferred — Radix
  // returns focus to the row as the picker unmounts, and that focus event
  // cancels a pending close, stranding the details after View Changes, Commit
  // or a checkout.
  // ピッカーを閉じると詳細も閉じる。ただし例外として、ピッカーを開いた行の上にまだポインターがある場合は閉じない。
  // この閉じる処理は遅延させない。Radix はピッカーのアンマウント時に行へフォーカスを戻し、そのフォーカス
  // イベントが保留中のクローズを取り消してしまうため、「変更を表示」「コミット」やチェックアウトの後に
  // 詳細が取り残されてしまう。
  const handlePickerOpenChange = (nextOpen: boolean) => {
    pickerOpenRef.current = nextOpen;
    setPickerOpen(nextOpen);
    if (nextOpen) cancelClose();
    else if (!rowHoverRef.current) close(!hoverSuppressed);
  };
  // The picker unmounts with `branch` or `gitActions` going away, which Radix
  // reports to no one: a controlled `open` has no unmount callback. The row
  // can go the same way, and neither reports the leave it owed. Without this,
  // a stale `pickerOpenRef` pins the details open for good and a stale
  // `rowHoverRef` swallows the next collapse.
  // `branch` や `gitActions` が無くなるとピッカーはアンマウントされるが、Radix はそれを誰にも通知しない
  // （制御された `open` にはアンマウント時のコールバックが無い）。行も同様に消えうるが、どちらも本来
  // 発生すべき leave を通知しない。この処理が無いと、古い `pickerOpenRef` が詳細を永久に開いたまま固定し、
  // 古い `rowHoverRef` が次のクローズを握りつぶしてしまう。
  const pickerAvailable = Boolean(branch && gitActions);
  useEffect(() => {
    if (pickerAvailable) return;
    pickerOpenRef.current = false;
    rowHoverRef.current = false;
    setPickerOpen(false);
  }, [pickerAvailable]);
  // The content is portaled, so "focus stayed inside" spans two trees: the
  // anchor (header row) and the popover content.
  // コンテンツはポータルで描画されるので、「フォーカスが内側に留まった」の判定は 2 つのツリーにまたがる:
  // アンカー（見出し行）とポップオーバーのコンテンツ。
  const containsFocusTarget = (node: EventTarget | null): boolean =>
    node instanceof Node &&
    (anchorRef.current?.contains(node) === true ||
      contentRef.current?.contains(node) === true);

  // 【補足】セッション数の内訳テキスト（例: 「要対応 1 · 実行中 2 · 合計 10+」）。title/aria-label に使う。
  const sessionsBreakdown =
    sessions && sessions.total > 0
      ? [
          sessions.attention > 0
            ? t('sidebar.sessionsAttention', { count: sessions.attention })
            : undefined,
          sessions.running > 0
            ? t('sidebar.sessionsRunning', { count: sessions.running })
            : undefined,
          t('sidebar.sessionsTotal', {
            count: sessions.total,
            truncated: sessions.truncated ? 1 : 0,
          }),
        ]
          .filter(Boolean)
          .join(' · ')
      : undefined;

  // 【補足】描画構造: Popover（制御モード）の中に、PopoverAnchor（children = 見出し行）と PopoverContent（詳細本体）。
  // 詳細本体は 見出し → パス行（ローカルで開くボタン）→ ブランチ行（ピッカー付きまたはテキスト）→ セッション数 →
  // 概要項目（クリック可能な管理行または読み取り専用行）の順に並ぶ。
  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) =>
        nextOpen ? !hoverSuppressed && setOpen(true) : close(!hoverSuppressed)
      }
    >
      <PopoverAnchor
        ref={anchorRef}
        asChild
        onPointerEnter={(event) => {
          if (event.pointerType === 'touch') return;
          if (event.currentTarget.contains(event.target as Node)) {
            openAfterDelay();
          }
        }}
        onPointerLeave={() => {
          if (!containsFocusTarget(document.activeElement)) {
            closeAfterDelay();
          }
        }}
        // Keyboard parity with hover: focusing the header button opens the
        // details after the same delay; moving focus out closes them.
        // ホバーと同等のキーボード操作: 見出しボタンにフォーカスすると同じ遅延の後に詳細を開き、
        // フォーカスを外すと閉じる。（直前の押下がタッチなら開かない）
        onFocus={(event) => {
          const pointerType = lastPointerDownTypeRef.current;
          lastPointerDownTypeRef.current = null;
          if (pointerType === 'touch') return;
          if (event.currentTarget.contains(event.target as Node)) {
            openAfterDelay();
          }
        }}
        onBlur={(event) => {
          if (!containsFocusTarget(event.relatedTarget)) {
            lastPointerDownTypeRef.current = null;
            closeAfterDelay();
          }
        }}
        onKeyDownCapture={() => {
          lastPointerDownTypeRef.current = null;
        }}
        onPointerDownCapture={(event) => {
          lastPointerDownTypeRef.current = event.pointerType || null;
          close();
        }}
        onClick={() => close()}
      >
        {children}
      </PopoverAnchor>
      <PopoverContent
        ref={contentRef}
        side="right"
        align="start"
        sideOffset={0}
        collisionBoundary={collisionBoundary ?? undefined}
        collisionPadding={8}
        updatePositionStrategy="always"
        showArrow
        role="dialog"
        aria-label={label}
        onOpenAutoFocus={(event) => event.preventDefault()}
        // Belt-and-braces for the nested picker. Radix already keeps a press
        // inside a React descendant off this layer's own outside path, so this
        // covers a dismissal arriving by some other route (a focus move) while
        // the picker is open.
        // 入れ子のピッカー向けの念のための保険。Radix は React 上の子孫内での押下をこのレイヤーの
        // 「外側」扱いにしないが、ピッカーが開いている間に別の経路（フォーカス移動）で閉じる要求が来た場合に備える。
        onInteractOutside={(event) => {
          if (pickerOpenRef.current) event.preventDefault();
        }}
        onPointerEnter={() => {
          cancelClose();
        }}
        onPointerLeave={() => {
          // Keyboard parity: while focus lives inside the content the
          // pointer leaving is not a dismiss signal.
          // キーボード操作との整合: フォーカスがコンテンツ内にある間は、ポインターが離れても閉じる合図とみなさない。
          if (!containsFocusTarget(document.activeElement)) {
            closeAfterDelay();
          }
        }}
        onFocus={cancelClose}
        onBlur={(event) => {
          if (!containsFocusTarget(event.relatedTarget)) {
            closeAfterDelay();
          }
        }}
        className={sidebarStyles.sessionDetailsTooltip}
      >
        <div className={sidebarStyles.sessionDetailsHeader}>
          <span className={sidebarStyles.sessionDetailsTitle} title={label}>
            {label}
          </span>
        </div>
        {cwd && (
          <div className={sidebarStyles.sessionDetailsRow}>
            <FolderClosedIcon aria-hidden="true" />
            <span
              className={sidebarStyles.sessionDetailsPath}
              title={cwd}
              data-web-shell-workspace-path
            >
              {cwd}
            </span>
            {(onOpenPathLocally || onOpenTerminalLocally) && (
              <span className={sidebarStyles.sessionDetailsRowActions}>
                {onOpenPathLocally && (
                  <OpenLocallyButton
                    label={t('sidebar.openWorkspaceFolder')}
                    announcement={t('sidebar.openWorkspaceFolderOpened')}
                    icon={FolderOpenIcon}
                    onOpen={onOpenPathLocally}
                    testId="folder"
                  />
                )}
                {onOpenTerminalLocally && (
                  <OpenLocallyButton
                    label={t('sidebar.openWorkspaceTerminal')}
                    announcement={t('sidebar.openWorkspaceTerminalOpened')}
                    icon={SquareTerminalIcon}
                    onOpen={onOpenTerminalLocally}
                    testId="terminal"
                  />
                )}
              </span>
            )}
          </div>
        )}
        {branch &&
          (gitActions ? (
            // Nested layer: both contents carry the same popover z-index, and
            // the picker's portal mounts after this popover's, so it paints on
            // top by document order alone. Portal something between the two
            // and that order no longer holds.
            // 入れ子のレイヤー: 両方のコンテンツは同じポップオーバー用 z-index を持ち、ピッカーのポータルは
            // このポップオーバーより後にマウントされるので、文書順だけで上に描画される。間に別のものを
            // ポータル表示すると、この順序は成り立たなくなる。
            <BranchPickerPopover
              open={pickerOpen}
              onOpenChange={handlePickerOpenChange}
              workspaceCwd={gitActions.workspaceCwd}
              side="right"
              status={gitStatus}
              onBranchChanged={gitActions.onBranchChanged}
              onStatusRefreshed={gitActions.onStatusRefreshed}
              onOpenDiff={gitActions.onOpenDiff}
              onOpenCommit={gitActions.onOpenCommit}
            >
              <button
                type="button"
                className={cx(
                  sidebarStyles.sessionDetailsRow,
                  sidebarStyles.sessionDetailsRowButton,
                )}
                aria-label={gitBranchAriaLabel(branch, gitStatus, t)}
                data-web-shell-workspace-git
                onPointerEnter={() => {
                  rowHoverRef.current = true;
                }}
                onPointerLeave={() => {
                  rowHoverRef.current = false;
                }}
              >
                {branchRowContent}
                <ChevronRightIcon aria-hidden="true" />
              </button>
            </BranchPickerPopover>
          ) : (
            <div className={sidebarStyles.sessionDetailsRow}>
              {branchRowContent}
            </div>
          ))}
        {sessions && sessions.total > 0 && (
          <div
            className={sidebarStyles.sessionDetailsRow}
            title={sessionsBreakdown}
            aria-label={sessionsBreakdown}
            data-web-shell-workspace-sessions
          >
            <MessageSquareIcon size={14} aria-hidden="true" />
            <span>{t('sidebar.overview.sessions')}</span>
            <span className={sidebarStyles.sessionDetailsSessionCounts}>
              {sessions.attention > 0 && (
                <span
                  className={cx(
                    sidebarStyles.sessionDetailsSessionCount,
                    sidebarStyles.sessionDetailsSessionCountAttention,
                  )}
                >
                  {sessions.attention}
                </span>
              )}
              {sessions.running > 0 && (
                <span
                  className={cx(
                    sidebarStyles.sessionDetailsSessionCount,
                    sidebarStyles.sessionDetailsSessionCountRunning,
                  )}
                >
                  {sessions.running}
                </span>
              )}
              <span
                className={cx(
                  sidebarStyles.sessionDetailsSessionCount,
                  sidebarStyles.sessionDetailsSessionCountTotal,
                )}
              >
                {sessions.total}
                {sessions.truncated ? '+' : ''}
              </span>
            </span>
          </div>
        )}
        {overview &&
          items.map((item) => {
            const value = formatOverviewValue(overview, item);
            const issue = overviewFacetHasIssue(overview, item);
            // Only an unknown facet (not reported yet, or unavailable on
            // this daemon) earns no row; a known zero is real information.
            // 行を出さないのは未知の項目（まだ報告されていない、またはこのデーモンで利用できない）だけ。
            // 既知の 0 は意味のある情報として表示する。
            if (value === undefined) return null;
            const Icon = ICONS[item];
            const facetLabel = t(`sidebar.overview.${item}`);
            const detail = overviewDetail(t, overview, item);
            const title = `${facetLabel}: ${detail}`;
            const interactive =
              Boolean(onOpenOverviewItem) &&
              (!manageableItems || manageableItems.has(item));
            const rowContent = (
              <>
                <Icon size={14} aria-hidden="true" />
                <span>{facetLabel}</span>
                <span className={sidebarStyles.sessionDetailsRowValue}>
                  {value}
                </span>
                {interactive && <ChevronRightIcon aria-hidden="true" />}
              </>
            );
            if (interactive) {
              return (
                <button
                  key={item}
                  type="button"
                  className={cx(
                    sidebarStyles.sessionDetailsRow,
                    sidebarStyles.sessionDetailsRowButton,
                    issue && sidebarStyles.sessionDetailsRowIssue,
                  )}
                  title={title}
                  aria-label={t('sidebar.overview.openFacet', {
                    facet: facetLabel,
                    workspace: label,
                    detail,
                  })}
                  data-web-shell-workspace-overview={item}
                  onClick={() => {
                    close(false);
                    onOpenOverviewItem?.(item);
                  }}
                >
                  {rowContent}
                </button>
              );
            }
            return (
              <div
                key={item}
                className={cx(
                  sidebarStyles.sessionDetailsRow,
                  issue && sidebarStyles.sessionDetailsRowIssue,
                )}
                title={title}
                aria-label={title}
                data-web-shell-workspace-overview={item}
              >
                {rowContent}
              </div>
            );
          })}
      </PopoverContent>
    </Popover>
  );
}
