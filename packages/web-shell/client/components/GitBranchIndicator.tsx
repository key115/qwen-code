/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 現在の Git ブランチ名と作業ツリーの状態（ステージ済み・未ステージ・
// 未追跡・コンフリクト・ahead/behind・stash・進行中の merge/rebase など）を小さな「チップ」として表示する。
// デーモン（qwen serve）から届く DaemonWorkspaceGitStatus を正規化する deriveStatus() などの
// ヘルパーも export しており、ChatEditor.tsx（入力欄ツールバー）、GitModePopover.tsx、
// BranchPickerPopover.tsx、sidebar/WebShellSidebar.tsx、sidebar/WorkspaceDetailsTooltip.tsx から使われる。
import type { DaemonWorkspaceGitStatus } from '@qwen-code/sdk/daemon';
import {
  CircleDotIcon,
  GitForkIcon,
  LayersIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import { useI18n } from '../i18n';
import styles from './ChatEditor.module.css';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './ui/tooltip';

// 【補足】通常ブランチ用の自前 SVG アイコン（lucide の GitBranch と見た目を変えるため独自定義している【推測】）。
function GitBranchIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="6" cy="5" r="2.5" stroke="currentColor" strokeWidth="1.8" />
      <circle cx="18" cy="6" r="2.5" stroke="currentColor" strokeWidth="1.8" />
      <circle cx="6" cy="19" r="2.5" stroke="currentColor" strokeWidth="1.8" />
      <path
        d="M6 7.5v9M8.5 12h3.25A6.25 6.25 0 0 0 18 5.75"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Tone of the compact badge dot, by descending severity. （コンパクト表示のバッジ点の色調。重大度の高い順） */
type BadgeTone = 'error' | 'warning' | 'accent';

// 【補足】deriveStatus() の戻り値。省略可能なフィールドをすべて 0 / false で埋めた「扱いやすい」形。
// operation は merge・rebase・cherry-pick などの進行中操作（無ければ undefined）。
// `DaemonWorkspaceGitStatus['operation']` はインデックスアクセス型で、元の型の該当プロパティ型をそのまま参照する。
export interface DerivedStatus {
  detached: boolean;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  ahead: number;
  behind: number;
  stashCount: number;
  operation?: DaemonWorkspaceGitStatus['operation'];
  dirty: boolean;
}

/**
 * Normalise a (possibly v1, possibly absent) status into zero-defaulted
 * counters. Shared with the branch picker so both surfaces read the same
 * numbers from the same object.
 *
 * 日本語
 * （v1 形式かもしれず、存在しないかもしれない）ステータスを、既定値 0 のカウンタ群に正規化する。
 * ブランチピッカーとも共有し、両方の画面が同じオブジェクトから同じ数値を読むようにする。
 * 【補足】`status?.staged ?? 0` は「status が undefined なら undefined、さらに undefined/null なら 0」
 * という意味（`?.` はオプショナルチェーン、`??` は null 合体演算子）。
 */
export function deriveStatus(status?: DaemonWorkspaceGitStatus): DerivedStatus {
  const staged = status?.staged ?? 0;
  const unstaged = status?.unstaged ?? 0;
  const untracked = status?.untracked ?? 0;
  const conflicted = status?.conflicted ?? 0;
  return {
    detached: status?.detached ?? false,
    staged,
    unstaged,
    untracked,
    conflicted,
    ahead: status?.ahead ?? 0,
    behind: status?.behind ?? 0,
    stashCount: status?.stashCount ?? 0,
    operation: status?.operation,
    // Conflicted entries are uncommitted changes too — a merge where every
    // changed file is conflicted (staged=unstaged=untracked=0) is still dirty.
    // コンフリクト中のエントリも未コミットの変更に含める。変更ファイルがすべてコンフリクト
    // （staged=unstaged=untracked=0）のマージでも、作業ツリーは dirty とみなす。
    dirty: staged + unstaged + untracked + conflicted > 0,
  };
}

/**
 * True once the daemon has actually computed the enriched (v2) fields;
 * `computedAt` is stamped only on that path, so its absence means the counters
 * above are defaults rather than a clean tree.
 *
 * 日本語
 * デーモンが拡張（v2）フィールドを実際に計算済みなら true。`computedAt` はその経路でのみ
 * 付与されるため、これが無い場合、上記カウンタは「クリーンな作業ツリー」ではなく単なる既定値である。
 * 【補足】このため「変更なし（clean）」の表示は、この関数が true のときだけ行う。
 */
export function hasComputedTreeSummary(
  status?: DaemonWorkspaceGitStatus,
): boolean {
  return status?.computedAt !== undefined;
}

/**
 * Severity tone for a status dot. The compact chip's badge and the sidebar
 * details row both read it; null when there is nothing to flag.
 *
 * 日本語
 * ステータス点の重大度トーン。コンパクトチップのバッジとサイドバーの詳細行の両方が参照する。
 * 示すべきものが無ければ null。
 * 【補足】優先順位: コンフリクト（error）> 進行中操作・detached HEAD（warning）> 未コミット変更（accent）。
 */
export function gitBranchBadgeTone(s: DerivedStatus): BadgeTone | null {
  if (s.conflicted > 0) return 'error';
  if (s.operation) return 'warning';
  if (s.detached) return 'warning';
  if (s.dirty) return 'accent';
  return null;
}

// 【補足】i18n の翻訳関数 t の型を、useI18n フックの戻り値型から取り出している
// （ReturnType<typeof f> は関数 f の戻り値型を得る TypeScript のユーティリティ型）。
type TranslateFn = ReturnType<typeof useI18n>['t'];

// 【補足】ステータスを翻訳済みの短い文言の配列に変換する（例: ["3 staged", "2 ahead"]）。
// ツールチップの行とアクセシブルラベル（aria-label）の両方の元データになる。

export function gitStatusPhrases(s: DerivedStatus, t: TranslateFn): string[] {
  const phrases: string[] = [];
  if (s.operation) phrases.push(t(`git.operation.${s.operation}`));
  if (s.detached) phrases.push(t('git.detached'));
  if (s.conflicted > 0)
    phrases.push(t('git.conflicted', { count: s.conflicted }));
  if (s.staged > 0) phrases.push(t('git.staged', { count: s.staged }));
  if (s.unstaged > 0) phrases.push(t('git.unstaged', { count: s.unstaged }));
  if (s.untracked > 0) phrases.push(t('git.untracked', { count: s.untracked }));
  if (s.ahead > 0) phrases.push(t('git.ahead', { count: s.ahead }));
  if (s.behind > 0) phrases.push(t('git.behind', { count: s.behind }));
  if (s.stashCount > 0) phrases.push(t('git.stash', { count: s.stashCount }));
  return phrases;
}

/**
 * Composed accessible label for a git branch chip, e.g.
 * "Current branch: main — 3 staged, 2 ahead". Shared by the indicator and any
 * wrapper button so the accessible name never drifts from the tooltip phrases.
 *
 * 日本語
 * Git ブランチチップ用に組み立てたアクセシブルラベル。例: "Current branch: main — 3 staged, 2 ahead"。
 * インジケーター本体とそれを包むボタンの両方で共有し、アクセシブル名がツールチップの文言とずれないようにする。
 */
export function gitBranchAriaLabel(
  branch: string,
  status: DaemonWorkspaceGitStatus | undefined,
  t: TranslateFn,
): string {
  const phrases = gitStatusPhrases(deriveStatus(status), t);
  if (phrases.length > 0) {
    return `${t('git.currentBranch', { branch })} — ${phrases.join(', ')}`;
  }
  return hasComputedTreeSummary(status)
    ? `${t('git.currentBranch', { branch })} — ${t('git.clean')}`
    : t('git.currentBranch', { branch });
}

/**
 * The chip's inner content (icon + branch + status indicators), shared by the
 * interactive {@link GitBranchIndicator} and the toolbar's hidden measurement
 * replica. The replica must render the same indicators or it under-measures the
 * expanded chip, which makes the responsive compact/expanded toggle oscillate.
 *
 * 日本語
 * チップの内側の内容（アイコン + ブランチ名 + 状態インジケーター）。操作可能な {@link GitBranchIndicator} と、
 * ツールバーの不可視の計測用レプリカの両方で共有する。レプリカが同じインジケーターを描画しないと、
 * 展開時のチップ幅を小さく見積もってしまい、レスポンシブなコンパクト/展開の切り替えが振動（行ったり来たり）する。
 * 【補足】compact=true ではブランチ名とバッジ点のみ、showDetails=false では詳細インジケーターを隠す。
 * worktree=true のときは Git worktree 上のセッションであることをフォークアイコンで示す。
 */
export function GitBranchChipContent({
  branch,
  status,
  compact,
  showDetails = true,
  worktree = false,
}: {
  branch: string;
  status?: DaemonWorkspaceGitStatus;
  compact: boolean;
  showDetails?: boolean;
  worktree?: boolean;
}) {
  const { t } = useI18n();
  const s = deriveStatus(status);
  const tone = gitBranchBadgeTone(s);
  return (
    <>
      <span className={styles.gitBranchIconWrap}>
        <span className={styles.gitBranchIcon} data-web-shell-git-branch-icon>
          {worktree ? (
            <GitForkIcon size={14} strokeWidth={1.5} />
          ) : s.detached ? (
            <CircleDotIcon />
          ) : (
            <GitBranchIcon />
          )}
        </span>
        {tone && (
          <span
            className={styles.gitBranchBadgeDot}
            data-tone={tone}
            data-compact={compact ? 'true' : undefined}
            data-details-collapsed={
              !compact && !showDetails ? 'true' : undefined
            }
            aria-hidden="true"
          />
        )}
      </span>
      <span
        className={styles.gitBranchText}
        data-web-shell-git-branch-label
        data-compact={compact ? 'true' : undefined}
      >
        {branch}
      </span>
      {!compact && showDetails && (
        <span className={styles.gitBranchIndicators} aria-hidden="true">
          {s.operation && (
            <span className={styles.gitBranchOperation}>
              {t(`git.operation.${s.operation}`)}
            </span>
          )}
          {s.conflicted > 0 && (
            <span className={styles.gitBranchConflicted}>
              <TriangleAlertIcon />
              {s.conflicted}
            </span>
          )}
          {s.dirty && <span className={styles.gitBranchDirtyDot} />}
          {s.ahead > 0 && (
            <span className={styles.gitBranchAheadBehind}>↑{s.ahead}</span>
          )}
          {s.behind > 0 && (
            <span className={styles.gitBranchAheadBehind}>↓{s.behind}</span>
          )}
          {s.stashCount > 0 && (
            <span className={styles.gitBranchStash}>
              <LayersIcon />
              {s.stashCount}
            </span>
          )}
        </span>
      )}
    </>
  );
}

// 【補足】ツールチップ付きのブランチチップ本体。onOpenDiff が渡されればクリック可能な <button>
// （差分ビューを開く）、無ければ読み取り専用の <output> 要素として描画する。
// data-* 属性は CSS のスタイル切り替えと E2E テストのセレクタに使われる。
export function GitBranchIndicator({
  branch,
  status,
  compact = false,
  showDetails = true,
  onOpenDiff,
  worktree = false,
}: {
  branch: string;
  status?: DaemonWorkspaceGitStatus;
  compact?: boolean;
  showDetails?: boolean;
  onOpenDiff?: () => void;
  worktree?: boolean;
}) {
  const { t } = useI18n();
  const s = deriveStatus(status);

  // Localized state phrases drive both the accessible label and the tooltip,
  // so the two never drift apart.
  // ローカライズ済みの状態文言をアクセシブルラベルとツールチップの両方に使い、
  // 両者が食い違わないようにする。
  const phrases = gitStatusPhrases(s, t);
  const ariaLabel = gitBranchAriaLabel(branch, status, t);

  const chipClassName = `${styles.gitBranchChip} ${
    compact ? styles.gitBranchChipCompact : ''
  } ${onOpenDiff ? styles.gitBranchChipButton : ''}`;

  // 【補足】`as const` はリテラル型のまま読み取り専用として推論させる指定（Java の final より強い、型レベルの不変化）。
  const chipDataAttrs = {
    'data-web-shell-git-branch': true,
    'data-detached': s.detached ? 'true' : undefined,
    'data-dirty': s.dirty ? 'true' : undefined,
    'data-operation': s.operation ?? undefined,
    'data-clickable': onOpenDiff ? 'true' : undefined,
    'data-worktree': worktree ? 'true' : undefined,
  } as const;

  const chipInner = (
    <GitBranchChipContent
      branch={branch}
      status={status}
      compact={compact}
      showDetails={showDetails}
      worktree={worktree}
    />
  );

  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          {onOpenDiff ? (
            <button
              type="button"
              className={chipClassName}
              aria-label={ariaLabel}
              onClick={onOpenDiff}
              {...chipDataAttrs}
            >
              {chipInner}
            </button>
          ) : (
            <output
              className={chipClassName}
              aria-label={ariaLabel}
              {...chipDataAttrs}
            >
              {chipInner}
            </output>
          )}
        </TooltipTrigger>
        <TooltipContent side="top">
          <div className={styles.gitBranchTooltip}>
            <div className={styles.gitBranchTooltipTitle}>
              {s.detached ? `${t('git.detached')} (${branch})` : branch}
            </div>
            {phrases.length > 0 ? (
              phrases.map((phrase) => (
                <div key={phrase} className={styles.gitBranchTooltipRow}>
                  {phrase}
                </div>
              ))
            ) : hasComputedTreeSummary(status) ? (
              <div className={styles.gitBranchTooltipRow}>{t('git.clean')}</div>
            ) : null}
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
