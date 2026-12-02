import { type ReactNode } from 'react';
import { type DaemonSessionSummary } from '@qwen-code/web-shell/daemon-react-sdk';
import { dp } from './dialogStyles';
import { useI18n } from '../../i18n';
import { SessionPrBadge } from '../SessionPrBadge';
import { formatRelativeTime } from '../../utils/formatRelativeTime';

// 【補足】このファイルの役割: セッション一覧の 1 行を描画する共通コンポーネント。
// 呼び出し元は同じディレクトリの ResumeDialog.tsx（再開）、DeleteSessionDialog.tsx（削除・複数選択）、
// ReleaseSessionDialog.tsx（解放）。行の外枠（ハイライト・現在セッション表示・無効状態）と
// メタ情報行（相対時刻・接続クライアント数・実行中プロンプトの有無）を共通化し、
// ダイアログごとの違いは leading / trailing スロットで差し込む。
// データ型 DaemonSessionSummary はデーモン（daemon）から取得したセッション概要。

interface SessionRowProps {
  session: DaemonSessionSummary;
  /** Roving keyboard/hover highlight. （キーボード/ホバーで移動するハイライト位置にあるか） */
  active: boolean;
  /** The user's current session — marks it with the accent bar + ✓. （ユーザーが現在使用中のセッション。アクセントバーと ✓ で示す） */
  current: boolean;
  /** Confirmed target for a destructive action (release), distinct from cursor. （解放などの破壊的操作の対象として確定済みか。カーソル位置とは別） */
  confirmed?: boolean;
  /** Non-actionable row (e.g. the current session, or an inactive one). （操作できない行。例: 現在のセッションや非アクティブなセッション） */
  disabled?: boolean;
  /** Tooltip shown when `current` (the pseudo-element ✓ can't carry text). （`current` のときに表示するツールチップ。✓ は CSS 疑似要素なのでテキストを持てないため） */
  currentLabel?: string;
  /** Stable id so the listbox can point `aria-activedescendant` at this row. （listbox が `aria-activedescendant` でこの行を指せるようにする安定した id） */
  optionId?: string;
  /**
   * `aria-selected` value. Per WAI-ARIA this marks the chosen value, not the
   * roving highlight (which `aria-activedescendant` conveys) — so it defaults
   * to `current`. Multi-select (delete) passes the checked state and release
   * passes its confirmed target instead.
   *
   * 日本語
   * `aria-selected` の値。WAI-ARIA ではこれは「選ばれた値」を表し、移動するハイライト
   * （それは `aria-activedescendant` が伝える）ではない。そのため既定値は `current`。
   * 複数選択（削除）ではチェック状態を、解放ダイアログでは確定済みの対象を代わりに渡す。
   */
  ariaSelected?: boolean;
  /** Leading slot, e.g. a multi-select checkbox. （先頭スロット。例: 複数選択用チェックボックス） */
  leading?: ReactNode;
  /** Trailing slot in the title row, e.g. a status badge. （タイトル行の末尾スロット。例: 状態バッジ） */
  trailing?: ReactNode;
  /** Test-only selector for the resume dialog's session options. （再開ダイアログのセッション選択肢を特定するテスト専用セレクタ） */
  resumeSelector?: boolean;
  onClick: () => void;
  /**
   * Pointer moved over the row (real movement — see useListboxKeyboard). This
   * updates the roving cursor only; callers that separate cursor from confirmed
   * target (e.g. release/rewind) still keep the destructive action behind an
   * explicit Enter/click + button flow.
   *
   * 日本語
   * ポインタが行の上を移動した（実際に動いた。useListboxKeyboard を参照）ときに呼ばれる。
   * 更新するのは移動カーソルだけで、カーソルと確定対象を分けている呼び出し元
   * （例: 解放・巻き戻し）は、破壊的操作を明示的な Enter/クリック＋ボタン操作の後ろに置いたままにする。
   */
  onActivate?: () => void;
}

/**
 * A session list row shared by the resume / delete / release dialogs. Owns the
 * common shell (roving highlight, current marker, disabled state) and the
 * identical metadata line (relative time · client count · active prompt);
 * per-dialog affordances go through the `leading`/`trailing` slots.
 *
 * 日本語
 * 再開 / 削除 / 解放ダイアログで共有されるセッション一覧の行。共通の外枠（移動ハイライト、
 * 現在セッションのマーカー、無効状態）と、共通のメタ情報行（相対時刻 · クライアント数 ·
 * 実行中プロンプト）を受け持つ。ダイアログ固有の UI は `leading`/`trailing` スロット経由で渡す。
 */
export function SessionRow({
  session,
  active,
  current,
  confirmed,
  disabled,
  currentLabel,
  optionId,
  ariaSelected,
  leading,
  trailing,
  resumeSelector,
  onClick,
  onActivate,
}: SessionRowProps) {
  const { t } = useI18n();
  // 【補足】表示する時刻は更新時刻を優先し、無ければ作成時刻。`||` は空文字なども偽として扱う。
  // `??`（Null 合体演算子）は null/undefined のときだけ右辺を使う。PR 情報が無ければ空配列にする。
  const timestamp = session.updatedAt || session.createdAt;
  const prs = session.prs ?? [];

  // 【補足】下の JSX にある PR バッジ前のコメントの訳: role="option" の行は roving tabindex 方式の
  // キーボード操作を自前で持つため、バッジがタブ移動の停止位置（tab stop）を奪ってはならない
  // （そのため tabIndex={-1} を渡す）。
  // 表示名が無いセッションは sessionId の先頭 8 文字で代用する。
  // `aria-disabled={disabled || undefined}` は false のとき属性自体を出力しないための書き方。
  return (
    <div
      id={optionId}
      role="option"
      aria-selected={ariaSelected ?? current}
      aria-current={current ? 'true' : undefined}
      aria-disabled={disabled || undefined}
      className={dp(
        'picker-item',
        'picker-session-item',
        active ? 'selected' : undefined,
        current ? 'dialog-current' : undefined,
        confirmed ? 'picker-item-confirmed' : undefined,
        disabled ? 'disabled' : undefined,
      )}
      title={current ? currentLabel : undefined}
      data-web-shell-resume-session={resumeSelector ? '' : undefined}
      data-session-id={resumeSelector ? session.sessionId : undefined}
      onClick={onClick}
      onMouseMove={onActivate}
    >
      <div className={dp('picker-item-row')}>
        {leading}
        <span className={dp('picker-item-title')}>
          {session.displayName || session.sessionId.slice(0, 8)}
        </span>
        {/* role="option" rows own roving-tabindex keyboard navigation, so
            the badge must not steal a tab stop. */}
        <SessionPrBadge prs={prs} tabIndex={-1} />
        {trailing}
      </div>
      <div className={dp('picker-item-meta')}>
        <span>{timestamp && formatRelativeTime(timestamp, t)}</span>
        <span className={dp('picker-item-detail')}>
          {t('common.clients', { count: session.clientCount ?? 0 })}
        </span>
        {session.hasActivePrompt && (
          <span className={dp('picker-item-detail')}>
            {t('resume.activePrompt')}
          </span>
        )}
      </div>
    </div>
  );
}
