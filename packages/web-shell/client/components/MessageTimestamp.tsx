import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { EllipsisVerticalIcon, Trash2Icon, WrenchIcon } from 'lucide-react';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../utils/clipboard';
import { useTranscriptRenderMode } from '../transcriptRenderMode';
import { useCopiedFlash } from '../hooks/useCopiedFlash';
import { useI18n } from '../i18n';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';
import styles from './MessageTimestamp.module.css';

// 【補足】このファイルの役割: Web Shell の会話履歴（トランスクリプト）の各メッセージを包み、
// 時刻表示（ホバー時のツールチップ、またはチャットモードでは常時表示）と、
// コピーボタン・「…」オーバーフローメニュー（ツール呼び出し一覧 / 編集 / 削除）を付与する。
// 主な呼び出し元: components/MessageItem.tsx、components/MessageList.tsx、
// components/workflows/WorkflowRunsPage.tsx、components/RestartRecoveryPanel.tsx。
// formatTimestamp() は messages/AssistantMessage.tsx などからも時刻整形に再利用されている。

// 【補足】Props の型定義。`?` 付きプロパティは省略可能（Java のオーバーロードの代わりに
// 「渡されたかどうか」で機能の有無を切り替える）。コールバック（onEdit 等）が渡されたときだけ
// 対応するメニュー項目が表示される設計。
interface MessageTimestampProps {
  /** Wall-clock epoch ms of the message; omitted for synthetic messages. （メッセージの実時刻をエポックミリ秒で表したもの。合成メッセージでは省略される） */
  timestamp?: number;
  hideTimestamp?: boolean;
  children: ReactNode;
  /** When true, show the timestamp permanently at bottom-right instead of hover tooltip. （true のとき、ホバーツールチップではなく右下に時刻を常時表示する） */
  chatMode?: boolean;
  /** Use the larger vertical rhythm for tool summaries in thinking-hidden mode. （思考非表示モードでのツール要約向けに、縦方向の余白を大きく取る） */
  toolGroupSpacing?: boolean;
  copyText?: string;
  copyTitle?: string;
  /** When set, include an edit action in the overflow menu. （指定時、オーバーフローメニューに編集アクションを含める） */
  onEdit?: () => void;
  editTitle?: string;
  onDelete?: () => void;
  deleteDisabled?: boolean;
  deleteTitle?: string;
  /** When set, render an action that opens this turn's tool-call list. （指定時、このターンのツール呼び出し一覧を開くアクションを表示する） */
  onOpenTurnCalls?: () => void;
  turnCallsTitle?: string;
}

/**
 * Wraps a rendered history message and reveals its wall-clock time as a
 * CSS-only tooltip on hover.
 *
 * 日本語
 * 描画済みの履歴メッセージを包み、ホバー時に CSS のみで実装したツールチップとして
 * 実時刻を表示する。
 * 【補足】関数コンポーネントの引数は分割代入（destructuring）で受け取り、`= 'Copy'` のように
 * デフォルト値を指定できる。Java でいうコンストラクタ引数のデフォルト値に近い。
 */
export function MessageTimestamp({
  timestamp,
  hideTimestamp = false,
  children,
  chatMode = false,
  toolGroupSpacing = false,
  copyText,
  copyTitle = 'Copy',
  onEdit,
  editTitle = 'Edit',
  onDelete,
  deleteDisabled = false,
  deleteTitle = 'Delete messages',
  onOpenTurnCalls,
  turnCallsTitle = 'View tool calls',
}: MessageTimestampProps) {
  const { t } = useI18n();
  // 【補足】'document' 描画モード（エクスポート/印刷向けの静的表示）では時刻やボタンを一切付けない。
  const documentMode = useTranscriptRenderMode() === 'document';
  // 【補足】copied はコピー直後の一時的な「完了」表示フラグ。flashCopied() で一定時間 true になる。
  const [copied, flashCopied] = useCopiedFlash();
  const [menuOpen, setMenuOpen] = useState(false);
  // 【補足】useRef は再描画をまたいで値を保持する可変の入れ物（描画には影響しない）。
  // ここではホバーで開いたメニューを閉じる遅延タイマー、ホバーで開いたかどうか、
  // ホバー前にフォーカスしていた要素、フォーカスを戻す必要があるかを保持する。
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const openedByHover = useRef(false);
  const hoverFocus = useRef<HTMLElement | null>(null);
  const restoreHoverFocus = useRef(false);
  const cancelClose = () => clearTimeout(closeTimer.current);
  // 【補足】クリック/キー操作など「明示的な操作」があったら、ホバー起因ではないとみなし
  // ポインタが離れても自動で閉じないようにする。
  const handleDirectInteraction = () => {
    cancelClose();
    openedByHover.current = false;
  };
  // 【補足】ホバーで開いたメニューのみ、ポインタが離れて 120ms 後に閉じる
  // （トリガーからメニュー本体へポインタを移動する間に閉じてしまわないための猶予）。
  const scheduleClose = () => {
    cancelClose();
    if (openedByHover.current) {
      closeTimer.current = setTimeout(() => setMenuOpen(false), 120);
    }
  };
  // 【補足】アンマウント時にタイマーを解除する（useEffect の戻り値はクリーンアップ関数）。
  useEffect(() => () => clearTimeout(closeTimer.current), []);
  // 【補足】クリップボードへ非同期で書き込み、成功したら「コピー済み」表示を点滅させる。
  // `void` は Promise を意図的に待たないことを示す（未処理 Promise の lint 警告回避）。
  const handleCopy = useCallback(() => {
    if (!copyText) return;
    void writeClipboardText(copyText)
      .then(() => {
        flashCopied();
      })
      .catch(warnClipboardWriteFailure);
  }, [copyText, flashCopied]);
  // 【補足】フック呼び出しはすべて早期 return より前に置く必要がある（React のフック規則）。
  // 以下、表示すべきものが何もなければラッパー要素を付けずに子要素をそのまま返す。
  if (documentMode) return <>{children}</>;
  if (
    timestamp === undefined &&
    !copyText &&
    !toolGroupSpacing &&
    !onEdit &&
    !onDelete &&
    !onOpenTurnCalls
  ) {
    return <>{children}</>;
  }
  // 【補足】コピーボタン。コピー直後はチェックマークアイコンに切り替わる。
  const copyButton = copyText ? (
    <button
      type="button"
      className={styles.copyButton}
      title={copyTitle}
      aria-label={copyTitle}
      onClick={handleCopy}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
    </button>
  ) : null;
  // 【補足】「…」オーバーフローメニュー。マウスのホバーで開き（onPointerEnter）、
  // 離れると遅延して閉じる。ホバーで開いた場合はフォーカスを奪わないよう、
  // onFocusCapture で元の要素へフォーカスを戻し、onFocusOutside / onCloseAutoFocus の
  // 既定動作（Radix によるフォーカス移動）を preventDefault で抑止している。
  // onPointerDown でメニューが開いている状態の左クリックを preventDefault するのは、
  // 【推測】Radix のトリガーがクリックでメニューをトグルして閉じてしまうのを防ぎ、
  // ホバーで開いたメニューをクリックで「固定」するため。
  // modal={false} により、メニューを開いても周囲の操作がブロックされない。
  const moreActions =
    onEdit || onDelete || onOpenTurnCalls ? (
      <DropdownMenu
        open={menuOpen}
        onOpenChange={(open) => {
          cancelClose();
          setMenuOpen(open);
        }}
        modal={false}
      >
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className={styles.copyButton}
            aria-label={t('message.moreActions')}
            onPointerEnter={(event) => {
              if (event.pointerType !== 'mouse') return;
              cancelClose();
              if (!menuOpen) {
                hoverFocus.current =
                  document.activeElement instanceof HTMLElement
                    ? document.activeElement
                    : null;
                openedByHover.current = true;
                restoreHoverFocus.current = true;
                setMenuOpen(true);
              }
            }}
            onPointerLeave={scheduleClose}
            onPointerDown={(event) => {
              if (
                event.pointerType === 'mouse' &&
                event.button === 0 &&
                !event.ctrlKey &&
                menuOpen
              )
                event.preventDefault();
              handleDirectInteraction();
            }}
            onKeyDown={handleDirectInteraction}
          >
            <EllipsisVerticalIcon strokeWidth={1.6} aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-max max-w-72"
          onPointerEnter={cancelClose}
          onPointerLeave={scheduleClose}
          onKeyDown={handleDirectInteraction}
          onPointerDown={handleDirectInteraction}
          onFocusCapture={(event) => {
            if (
              openedByHover.current &&
              restoreHoverFocus.current &&
              event.target === event.currentTarget
            ) {
              restoreHoverFocus.current = false;
              hoverFocus.current?.focus({ preventScroll: true });
            }
          }}
          onFocusOutside={(event) => {
            if (openedByHover.current) event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            if (openedByHover.current) event.preventDefault();
          }}
        >
          {onOpenTurnCalls && (
            <DropdownMenuItem onSelect={onOpenTurnCalls}>
              <WrenchIcon strokeWidth={1.6} aria-hidden="true" />
              {turnCallsTitle}
            </DropdownMenuItem>
          )}
          {onEdit && (
            <DropdownMenuItem onSelect={onEdit}>
              <PencilIcon />
              {editTitle}
            </DropdownMenuItem>
          )}
          {onDelete && (
            <DropdownMenuItem
              variant="destructive"
              disabled={deleteDisabled}
              onSelect={onDelete}
            >
              <Trash2Icon strokeWidth={1.6} aria-hidden="true" />
              {deleteTitle}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    ) : null;
  // 【補足】ネストした三項演算子でレイアウト用 CSS クラスを選ぶ:
  // チャットモード → chatRow、ツール要約の余白拡大 → row + toolGroupSpacing、それ以外 → row。
  const rowClassName = chatMode
    ? styles.chatRow
    : toolGroupSpacing
      ? `${styles.row} ${styles.toolGroupSpacing}`
      : styles.row;
  // 【補足】時刻を出さない場合はボタン類だけを並べる。時刻を出す場合、チャットモードでは
  // 時刻・コピー・メニューを右下にまとめ（メニュー表示中は data-menu-open で表示を維持）、
  // 通常モードでは時刻をホバーツールチップ（styles.tip）として出す。
  // aria-hidden によりスクリーンリーダーには時刻を読ませない。
  if (timestamp === undefined || hideTimestamp) {
    return (
      <div className={rowClassName}>
        {children}
        {copyButton}
        {moreActions}
      </div>
    );
  }
  return (
    <div className={rowClassName}>
      {children}
      {chatMode ? (
        <span
          className={styles.chatActions}
          data-menu-open={menuOpen || undefined}
        >
          <span className={styles.chatTip} aria-hidden="true">
            {formatTimestamp(timestamp)}
          </span>
          {copyButton}
          {moreActions}
        </span>
      ) : (
        <span className={styles.tip} aria-hidden="true">
          {formatTimestamp(timestamp)}
        </span>
      )}
      {!chatMode && moreActions}
    </div>
  );
}

// 【補足】以下 3 つはボタン用のインライン SVG アイコン（コピー / チェック / 鉛筆）。
function CopyIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M5.2 4.4V3.2c0-.7.5-1.2 1.2-1.2h5.4c.7 0 1.2.5 1.2 1.2v5.4c0 .7-.5 1.2-1.2 1.2h-1.2"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.3"
      />
      <rect
        x="3"
        y="5.2"
        width="7.8"
        height="7.8"
        rx="1.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
      />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="m3.5 8.3 3 3L12.8 5"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.6"
      />
    </svg>
  );
}

function PencilIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M11.1 2.6a1.4 1.4 0 0 1 2 2l-7.2 7.2-2.7.7.7-2.7 7.2-7.2Z"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.3"
      />
    </svg>
  );
}

/**
 * Local-time clock, dropping the date only for same-day timestamps:
 * - same day → `HH:mm:ss`
 * - earlier  → `yyyy-MM-dd HH:mm:ss`
 *
 * Fixed order and zero-padded (unlike toLocaleString) so stacked timestamps
 * align. `now` is injectable so the branch logic is unit-testable without
 * depending on the wall clock.
 *
 * 日本語
 * ローカル時刻の時計表示。同じ日の時刻に限り日付を省略する:
 * - 同じ日 → `HH:mm:ss`
 * - それより前 → `yyyy-MM-dd HH:mm:ss`
 *
 * （toLocaleString と違い）並び順を固定しゼロ埋めするので、縦に並んだ時刻の桁が揃う。
 * `now` を注入可能にしているので、実時計に依存せず分岐ロジックを単体テストできる。
 * 【補足】getMonth() は 0 始まり（1 月 = 0）なので表示時に +1 している（Java の Calendar と同様）。
 */
export function formatTimestamp(ts: number, now: Date = new Date()): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return hms;
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hms}`;
}
