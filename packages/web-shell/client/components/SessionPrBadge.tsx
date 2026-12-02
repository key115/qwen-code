/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { useI18n } from '../i18n';
import { useExternalLinkOpener } from '../hooks/useExternalLinkOpener';
import { isExternalOpenUrl } from '../utils/externalOpen';
import {
  isPrOpenForAutofix,
  summarizeSessionPrWatchStatus,
} from '../utils/autofixPrWatches';
import { useAutofixPrOptional } from './autofixPr/AutofixPrContext';
import { SessionPrStateIcon, sessionPrStateLabel } from './SessionPrStateIcon';
import styles from './SessionPrBadge.module.css';

// 【補足】このファイルの役割: セッションに紐付いた GitHub の Pull Request を `#123 +2` のような
// 小さなリンクバッジとして表示する。最新 PR の状態アイコン（SessionPrStateIcon.tsx）と、
// Autofix PR 監視（PR のレビューコメントや CI 失敗を自動修正する機能）の状態ドットも併せて出す。
// 呼び出し元: components/sidebar/WebShellSidebar.tsx（サイドバーのセッション行）、
// components/SessionOverviewPanel.tsx（セッション一覧カード）、components/dialogs/SessionRow.tsx
// （セッション選択ダイアログ）。PR 情報（DaemonSessionPrInfo）はデーモンから届く。

interface SessionPrBadgeProps {
  /** Bound PRs in binding order (last = latest). （紐付けられた順の PR 一覧。末尾が最新。） */
  prs: DaemonSessionPrInfo[];
  /**
   * Override when the badge sits inside a listbox `role="option"` row that
   * owns roving-tabindex keyboard navigation (e.g. picker dialogs).
   *
   * 日本語
   * バッジが、ロービング tabindex（roving tabindex: リスト内で 1 要素だけを Tab 到達可能にし、
   * 矢印キーで移動させる方式）のキーボード操作を持つ listbox の `role="option"` 行の中にある場合
   * （例: 選択ダイアログ）に上書き指定する。
   */
  tabIndex?: number;
  /** Uses less spacing and no pill background in sidebar session rows. （サイドバーのセッション行用に、余白を詰めて錠剤形の背景を付けない表示にする。） */
  compact?: boolean;
}

/**
 * The bound PRs the badge can open, in the order given. Bindings whose URL
 * the external opener refuses are filtered out as a defense-in-depth measure
 * on top of the daemon-side validators. Callers that lay out around the badge
 * use this to know whether it renders, and the session details tooltip lists
 * the same set.
 *
 * 日本語
 * バッジから開ける紐付け PR を、与えられた順のまま返す。外部リンクを開く仕組みが拒否する URL の
 * 紐付けは、デーモン側の検証に加えた多層防御（defense-in-depth）として除外する。
 * バッジの周りをレイアウトする呼び出し側は、これでバッジが描画されるかどうかを判断し、
 * セッション詳細ツールチップも同じ集合を一覧表示する。
 * 【補足】isExternalOpenUrl（utils/externalOpen.ts）は http:/https:/mailto: スキームだけを許可し、
 * javascript: などの危険な URL をリンクにしない。
 */
export function openableSessionPrs(
  prs: DaemonSessionPrInfo[],
): DaemonSessionPrInfo[] {
  return prs.filter((pr) => isExternalOpenUrl(pr.url));
}

/**
 * The `#N (+M)` pull-request badge shared by the sidebar session row, the
 * session overview card, and the picker dialogs. Renders the latest bound
 * PR with an overflow count and opens it through the desktop-aware
 * external-link opener.
 *
 * 日本語
 * サイドバーのセッション行、セッション一覧カード、選択ダイアログで共用する `#N (+M)` 形式の
 * Pull Request バッジ。最新の紐付け PR を、残り件数（overflow）付きで表示し、
 * デスクトップアプリ対応の外部リンクオープナー経由で開く。
 */
export function SessionPrBadge({
  prs,
  tabIndex,
  compact = false,
}: SessionPrBadgeProps) {
  const { t } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const autofixPr = useAutofixPrOptional();
  // 【補足】useAutofixPrOptional は AutofixPrContext が無い環境（Provider の外）では null を返す。
  // そのため Autofix 機能が無い埋め込み先でもバッジ自体は表示できる。
  const openable = openableSessionPrs(prs);
  if (openable.length === 0) return null;
  const latest = openable[openable.length - 1];
  const multiple = openable.length > 1;
  const label = multiple
    ? t('sidebar.sessionPrMultiple', {
        number: latest.number,
        count: openable.length,
      })
    : t('sidebar.sessionPr', { number: latest.number });
  const stateSuffix = sessionPrStateLabel(t, latest.state);
  // 【補足】Autofix 監視状態は、最新 PR がまだ open（merged/closed でない）ときだけ集計する。
  // summarizeSessionPrWatchStatus（utils/autofixPrWatches.ts）は全 PR のうち最も優先度の高い状態
  // （ACTIVE_STATUS_PRIORITY により needsHuman（人の対応待ち）> fixing > retrying > watching）を
  // 1 つ返す。監視されていなければ null。
  const watchStatus =
    autofixPr && isPrOpenForAutofix(latest.state)
      ? summarizeSessionPrWatchStatus(autofixPr.watchIndex, openable)
      : null;
  const watchLabel = watchStatus
    ? watchStatus.status === 'needsHuman'
      ? t('autofixPr.action.needsHuman', {
          count: watchStatus.needsHumanCount,
        })
      : watchStatus.status === 'fixing'
        ? t('autofixPr.action.fixing')
        : watchStatus.status === 'retrying'
          ? t('autofixPr.action.retrying')
          : t('autofixPr.action.watching')
    : null;
  // 【補足】スクリーンリーダー向けの aria-label は「#12 · マージ済み · 修正中」のように
  // ラベル・状態・監視状態を連結する。filter(Boolean) で undefined/null/空文字を取り除く。
  const ariaParts = [label, stateSuffix, watchLabel].filter(Boolean);
  const baseTitle = multiple ? label : latest.url;
  const title = watchLabel ? `${baseTitle} · ${watchLabel}` : baseTitle;
  // 【補足】状態ドットの色クラス: watching / fixing はそれぞれ専用色、それ以外（needsHuman・retrying）は
  // 注意喚起色にする。
  const dotClass = watchStatus
    ? watchStatus.status === 'watching'
      ? styles.watchDotWatching
      : watchStatus.status === 'fixing'
        ? styles.watchDotFixing
        : styles.watchDotAttention
    : undefined;
  // 【補足】クリックは stopPropagation で親（セッション行の選択処理）へ伝えず、外部リンクとして開く。
  // ダブルクリックも親の「名前変更」等の操作を誘発しないよう止める【推測】。
  // `{...(cond ? { tabIndex } : {})}` は、指定があるときだけ属性を付ける条件付きスプレッド構文。
  return (
    <a
      className={
        compact
          ? `${styles.sessionPrBadge} ${styles.sessionPrBadgeCompact}`
          : styles.sessionPrBadge
      }
      href={latest.url}
      target="_blank"
      rel="noreferrer"
      aria-label={ariaParts.join(' · ')}
      title={title}
      {...(tabIndex !== undefined ? { tabIndex } : {})}
      onClick={(event) => {
        event.stopPropagation();
        openExternalLink(event, latest.url);
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        // Only swallow Enter — the badge must not block roving-listbox
        // navigation keys (ArrowUp/Down/Home/End/Space) in picker dialogs.
        // Enter would otherwise activate the native anchor on top of the
        // dialog's confirm handling.
        //
        // 日本語
        // Enter だけを親へ伝えないようにする。選択ダイアログのロービング listbox の操作キー
        // （ArrowUp/Down/Home/End/Space）を妨げてはならないため。
        // 止めないと、Enter でダイアログの確定処理に加えてネイティブのリンク遷移まで起きてしまう。
        if (event.key === 'Enter') event.stopPropagation();
      }}
    >
      <SessionPrStateIcon state={latest.state} />#{latest.number}
      {multiple ? ` +${openable.length - 1}` : ''}
      {watchStatus && (
        <span
          className={`${styles.watchDot} ${dotClass}`}
          data-autofix-pr-badge-state={watchStatus.status}
          aria-hidden="true"
        />
      )}
    </a>
  );
}
