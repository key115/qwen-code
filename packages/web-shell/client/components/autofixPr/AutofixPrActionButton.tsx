/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: PR 一覧 UI に置く `/autofix-pr` 起動ボタン（状態に応じて見た目と動作が変わる）。
// - PR の自動修正ウォッチ（watch）の状態を AutofixPrContext（App.tsx が Provider を提供）から引き、
//   「監視中ピル」「Resume ボタン」「Autofix ボタン」のいずれかを描画する。
// - 主な利用元: components/dialogs/GitHubPrsDialog.tsx、components/dialogs/GitDialog.tsx、
//   components/sidebar/SessionDetailsTooltip.tsx。
// - コマンド文字列の組み立てや PR URL の正規化は utils/autofixPrWatches.ts に委譲している。
// - Context が無い（Provider 外）・PR がマージ/クローズ済みなどの場合は null を返して何も描画しない。
import { useEffect, useRef, useState } from 'react';
import {
  AlertCircleIcon,
  EyeIcon,
  RotateCwIcon,
  WrenchIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  buildAutofixPrRestartCommand,
  buildAutofixPrStartCommand,
  findWatchForPr,
  isPrOpenForAutofix,
  isWatchActivePhase,
  nonEmptyCwd,
  parseAutofixPrInput,
  resumeCommand,
} from '../../utils/autofixPrWatches';
import {
  isAutofixWatchStateReady,
  useAutofixPrOptional,
} from './AutofixPrContext';
import styles from './AutofixPrActionButton.module.css';

// 【補足】ボタンの props。prState は GitHub 上の PR 状態（'open' / 'merged' / 'closed' 等）の文字列で、
// workspaceCwd はこの PR 一覧を表示しているワークスペースのディレクトリ（新規セッションの起動先候補）。
// `?:` はオプショナルプロパティ（Java でいう null 許容フィールドに近いが、未指定時は undefined）。
export interface AutofixPrActionButtonProps {
  prNumber: number;
  prUrl: string;
  prState?: string;
  workspaceCwd?: string;
  /** Highlight unwatched open PRs that already need attention (e.g. failing CI). （未監視のオープン PR で、既に対応が必要なもの（例: CI 失敗）を強調表示する） */
  prominent?: boolean;
  /** Slightly tighter padding for dense hover tooltips. （情報が詰まったホバーツールチップ向けに余白を少し詰める） */
  compact?: boolean;
  tabIndex?: number;
  /** Called immediately when the user activates the button (e.g. close popover/dialog). （ユーザーがボタンを押した直後に呼ばれる（例: ポップオーバー/ダイアログを閉じる）） */
  onTriggered?: () => void;
}

/**
 * State-aware `/autofix-pr` trigger shared by PR list surfaces:
 * - active watch → status pill that jumps to the watch session / PR watches page
 * - idle watch → Resume button running `/autofix-pr resume <n>`
 * - unwatched or ended open PR → Autofix button running `/autofix-pr <url>`
 *
 * 日本語
 * PR 一覧系の画面で共有する、状態に応じて変化する `/autofix-pr` 起動ボタン:
 * - ウォッチが稼働中 → 状態ピルを表示し、押すとウォッチのセッション / PR ウォッチ一覧ページへ移動
 * - ウォッチが idle（停止中） → `/autofix-pr resume <n>` を実行する Resume ボタン
 * - 未監視、または終了済みのオープン PR → `/autofix-pr <url>` を実行する Autofix ボタン
 *
 * 【補足】判定順序: (1) Context 無し/PR がクローズ → 非表示、(2) 稼働中フェーズ → 状態ピル、
 * (3) ウォッチ側で merged/closed → 非表示、(4) idle → Resume、(5) それ以外 → Autofix（新規/再起動）。
 */
export function AutofixPrActionButton({
  prNumber,
  prUrl,
  prState,
  workspaceCwd,
  prominent = false,
  compact = false,
  tabIndex,
  onTriggered,
}: AutofixPrActionButtonProps) {
  const ctx = useAutofixPrOptional();
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const aliveRef = useRef(true);

  // 【補足】aliveRef はコンポーネントがマウント中かを保持する。非同期処理の完了時に
  // アンマウント済みなら setBusy を呼ばないため（アンマウント後の state 更新を避ける）。
  // useEffect の戻り値はクリーンアップ関数で、アンマウント時に実行される。
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // 【補足】フックの呼び出し（useState/useEffect 等）は早期 return より前に済ませる必要がある
  // （React のフック規則: 呼び出し順序が毎回同じでなければならない）。
  // PR URL は parseAutofixPrInput で正規化し、URL 形式でなければ（PR 番号のみ等）ボタンを出さない。
  if (!ctx || !isPrOpenForAutofix(prState)) return null;
  const parsedPrUrl = parseAutofixPrInput(prUrl);
  if (!parsedPrUrl || parsedPrUrl.kind !== 'url') return null;
  const canonicalPrUrl = parsedPrUrl.url;

  const entry = findWatchForPr(ctx.watchIndex, canonicalPrUrl);
  const surfaceCwd = nonEmptyCwd(workspaceCwd);
  const watchCwd = nonEmptyCwd(entry?.workspaceCwd);

  // 【補足】ボタン押下時の共通処理。二重実行を busy で防ぎ、onTriggered で呼び出し元に通知した後、
  // 非同期処理 work() を「待たずに」実行する（`void` は Promise を意図的に放置する印）。
  // 失敗は catch で握りつぶす（エラー表示は Context 側の責務と思われる【推測】）。
  const runAction = (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    onTriggered?.();
    void work()
      .catch(() => undefined)
      .finally(() => {
        if (aliveRef.current) setBusy(false);
      });
  };

  // 【補足】稼働中（watching / fixing / abandonedFix）のウォッチ: 状態ピルを表示する。
  // 優先度は「人の対応待ち件数 > 0」→「修正中」→「放棄された修正の再試行待ち」→「監視中」。
  if (entry && isWatchActivePhase(entry.phase)) {
    const needsHumanCount = entry.needsHumanCount;
    let toneClass = styles.watching;
    let label = t('autofixPr.action.watching');
    let Icon = EyeIcon;
    if (needsHumanCount > 0) {
      toneClass = styles.attention;
      label = t('autofixPr.action.needsHuman', { count: needsHumanCount });
      Icon = AlertCircleIcon;
    } else if (entry.phase === 'fixing') {
      toneClass = styles.fixing;
      label = t('autofixPr.action.fixing');
      Icon = WrenchIcon;
    } else if (entry.phase === 'abandonedFix') {
      toneClass = styles.attention;
      label = t('autofixPr.action.retrying');
      Icon = RotateCwIcon;
    }
    const hint = t('autofixPr.action.openWatchHint', { number: prNumber });
    // 【補足】各ボタンの onClick にある preventDefault/stopPropagation は、ボタンが行（リンクや
    // 選択可能な要素）の中に置かれるため、親要素のクリック処理（遷移・選択）を発火させないためのもの。
    // data-autofix-pr-state はテスト（AutofixPrActionButton.test.tsx）や CSS から状態を識別するための属性。
    return (
      <button
        type="button"
        tabIndex={tabIndex}
        disabled={busy}
        className={`${styles.button} ${toneClass}${compact ? ` ${styles.compact}` : ''}`}
        data-testid="autofix-pr-action"
        data-autofix-pr-state={needsHumanCount > 0 ? 'needsHuman' : entry.phase}
        aria-label={`${label} — ${hint}`}
        title={hint}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          runAction(() => ctx.openWatch(entry));
        }}
      >
        <Icon className={styles.icon} aria-hidden="true" />
        <span>{label}</span>
      </button>
    );
  }

  // Live watch state knows the PR was merged/closed even when the session's
  // cached PR state is stale or absent.
  //
  // 日本語
  // セッションがキャッシュしている PR 状態が古い・存在しない場合でも、
  // ライブのウォッチ状態は PR がマージ/クローズされたことを知っている。
  if (entry && (entry.phase === 'merged' || entry.phase === 'closed')) {
    return null;
  }

  // 【補足】idle（ウォッチはあるが最近チェックされていない）: Resume ボタン。
  // 起動先はウォッチを持つワークスペースを優先し（`??` は左辺が null/undefined のときだけ右辺）、
  // 無ければこの画面のワークスペースを使う。そこで新規セッションを起動できなければ非表示。
  if (entry && entry.phase === 'idle') {
    const resumeCwd = watchCwd ?? surfaceCwd;
    if (!ctx.canStartInWorkspace(resumeCwd)) return null;
    const label = t('autofixPr.action.resume');
    const hint = t('autofixPr.action.resumeHint', { number: prNumber });
    return (
      <button
        type="button"
        tabIndex={tabIndex}
        disabled={busy}
        className={`${styles.button} ${styles.attention}${compact ? ` ${styles.compact}` : ''}`}
        data-testid="autofix-pr-action"
        data-autofix-pr-state="idle"
        aria-label={`${label} PR #${prNumber}`}
        title={hint}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          runAction(() =>
            ctx.startInNewSession({
              prompt: resumeCommand(entry.watch),
              workspaceCwd: resumeCwd,
              sessionTitle: t('autofixPr.sessionTitle', { number: prNumber }),
            }),
          );
        }}
      >
        <RotateCwIcon className={styles.icon} aria-hidden="true" />
        <span>{label}</span>
      </button>
    );
  }

  // 【補足】ここに来るのは「ウォッチ無し」または「ended / unscheduled のウォッチ」。
  // ウォッチ無しの場合は、ウォッチ状態の取得が完了していないと「本当に未監視か」判断できないため、
  // 準備完了（isAutofixWatchStateReady）まで表示しない（二重起動の防止）。
  // 既存ウォッチがあれば元の設定（inPlace / watch 間隔）を引き継ぐ再起動コマンド、無ければ新規開始コマンドを作る。
  const startCwd = entry ? (watchCwd ?? surfaceCwd) : surfaceCwd;
  if (!entry && !isAutofixWatchStateReady(ctx, startCwd)) return null;
  if (!ctx.canStartInWorkspace(startCwd)) return null;

  const startPrompt = entry
    ? buildAutofixPrRestartCommand({
        pr: entry.watch.pr,
        url: entry.watch.url || canonicalPrUrl,
        inPlace: entry.watch.inPlace,
        watch: entry.watch.watch,
      })
    : buildAutofixPrStartCommand({ pr: canonicalPrUrl });

  const label = t('autofixPr.action.start');
  const hint = t('autofixPr.action.startHint', { number: prNumber });
  return (
    <button
      type="button"
      tabIndex={tabIndex}
      disabled={busy}
      className={`${styles.button}${prominent ? ` ${styles.prominent}` : ''}${compact ? ` ${styles.compact}` : ''}`}
      data-testid="autofix-pr-action"
      data-autofix-pr-state="start"
      aria-label={`${label} PR #${prNumber}`}
      title={hint}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        runAction(() =>
          ctx.startInNewSession({
            prompt: startPrompt,
            workspaceCwd: startCwd,
            sessionTitle: t('autofixPr.sessionTitle', { number: prNumber }),
          }),
        );
      }}
    >
      <WrenchIcon className={styles.icon} aria-hidden="true" />
      <span>{label}</span>
    </button>
  );
}
