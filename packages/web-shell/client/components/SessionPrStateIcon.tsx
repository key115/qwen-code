/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionIssueInfo,
  DaemonSessionPrInfo,
} from '@qwen-code/sdk/daemon';
import {
  CircleCheckIcon,
  CircleDotIcon,
  CircleSlashIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestIcon,
} from 'lucide-react';
import styles from './SessionPrStateIcon.module.css';

// 【補足】このファイルの役割: セッションに紐付いた PR と、その PR がクローズする Issue の状態を
// GitHub 風のアイコン（lucide-react のアイコン部品）と、支援技術向けの状態名に変換する。
// 呼び出し元: components/SessionPrBadge.tsx（PR バッジ）と
// components/sidebar/SessionDetailsTooltip.tsx（セッション詳細ツールチップの PR/Issue 一覧）。

// 【補足】PR の状態 → アイコン・色クラス・ラベルキーの対応表。
// `as const` はリテラル型を保ったまま読み取り専用にする指定、`satisfies` は「この型を満たすか」を
// 検査しつつ、推論された具体的な型（どのキーに labelKey があるか等）を失わない TypeScript 4.9 以降の構文。
// Record<NonNullable<DaemonSessionPrInfo['state']>, …> により、SDK 側に状態が追加されると
// ここに対応エントリが無い限りコンパイルエラーになる（Java の enum に対する網羅 switch に近い効果）。
// open には labelKey が無い: open はバッジの PR 番号だけで読み上げるため（下の sessionPrStateLabel 参照）。
const STATE_ICONS = {
  open: { Icon: GitPullRequestIcon, className: styles.sessionPrStateOpen },
  merged: {
    Icon: GitMergeIcon,
    className: styles.sessionPrStateMerged,
    labelKey: 'sidebar.sessionPrStateMerged',
  },
  closed: {
    Icon: GitPullRequestClosedIcon,
    className: styles.sessionPrStateClosed,
    labelKey: 'sidebar.sessionPrStateClosed',
  },
} as const satisfies Record<
  NonNullable<DaemonSessionPrInfo['state']>,
  { Icon: typeof GitPullRequestIcon; className: string; labelKey?: string }
>;

/**
 * GitHub-style PR state icon shared by the session-row badge and the session
 * details tooltip: open=green pull-request, merged=purple merge, closed=red
 * closed-pull-request. A state-less binding renders the neutral pull-request
 * glyph with no state color.
 *
 * 日本語
 * セッション行のバッジとセッション詳細ツールチップで共用する、GitHub 風の PR 状態アイコン:
 * open=緑の pull-request、merged=紫の merge、closed=赤の closed-pull-request。
 * 状態の無い紐付けは、状態色なしの中立的な pull-request アイコンで描画する。
 */
export function SessionPrStateIcon({
  state,
}: {
  state?: DaemonSessionPrInfo['state'];
}) {
  const entry = state ? STATE_ICONS[state] : undefined;
  const Icon = entry?.Icon ?? GitPullRequestIcon;
  return (
    <Icon
      aria-hidden="true"
      {...(entry ? { className: entry.className } : {})}
    />
  );
}

/**
 * Localized state name for assistive tech (badge aria-label, tooltip sr-only
 * text). Only merged/closed carry a label; open and state-less bindings read
 * as the bare PR reference. Keyed beside STATE_ICONS so a new state forces
 * both the icon and the label mapping to be updated together.
 *
 * 日本語
 * 支援技術（スクリーンリーダー等）向けのローカライズされた状態名（バッジの aria-label、
 * ツールチップの sr-only テキスト）。ラベルを持つのは merged/closed だけで、open や状態の無い紐付けは
 * PR 参照（#番号）だけで読み上げる。STATE_ICONS の隣にキーを置いているので、状態を追加すると
 * アイコンとラベルの対応を同時に更新することが強制される。
 */
export function sessionPrStateLabel(
  t: (key: string) => string,
  state?: DaemonSessionPrInfo['state'],
): string | undefined {
  if (state !== 'merged' && state !== 'closed') return undefined;
  return t(STATE_ICONS[state].labelKey);
}

// 【補足】Issue 版の対応表。考え方は STATE_ICONS と同じ（completed=完了、not_planned=対応しない）。
const ISSUE_STATE_ICONS = {
  open: { Icon: CircleDotIcon, className: styles.sessionIssueStateOpen },
  completed: {
    Icon: CircleCheckIcon,
    className: styles.sessionIssueStateCompleted,
    labelKey: 'sidebar.sessionIssueStateCompleted',
  },
  not_planned: {
    Icon: CircleSlashIcon,
    className: styles.sessionIssueStateNotPlanned,
    labelKey: 'sidebar.sessionIssueStateNotPlanned',
  },
} as const satisfies Record<
  NonNullable<DaemonSessionIssueInfo['state']>,
  { Icon: typeof CircleDotIcon; className: string; labelKey?: string }
>;

/**
 * GitHub-style issue state icon for the issues a bound PR closes:
 * open=green circle-dot, completed=purple check, not planned=muted slash. A
 * state-less issue renders the neutral circle-dot glyph.
 *
 * 日本語
 * 紐付け PR がクローズする Issue 用の GitHub 風状態アイコン:
 * open=緑の circle-dot、completed=紫のチェック、not planned=控えめな色のスラッシュ。
 * 状態の無い Issue は中立的な circle-dot アイコンで描画する。
 */
export function SessionIssueStateIcon({
  state,
}: {
  state?: DaemonSessionIssueInfo['state'];
}) {
  const entry = state ? ISSUE_STATE_ICONS[state] : undefined;
  const Icon = entry?.Icon ?? CircleDotIcon;
  return (
    <Icon
      aria-hidden="true"
      {...(entry ? { className: entry.className } : {})}
    />
  );
}

/** Issue counterpart of {@link sessionPrStateLabel}; open reads as bare. （{@link sessionPrStateLabel} の Issue 版。open は状態名なしで読み上げる。） */
export function sessionIssueStateLabel(
  t: (key: string) => string,
  state?: DaemonSessionIssueInfo['state'],
): string | undefined {
  if (state !== 'completed' && state !== 'not_planned') return undefined;
  return t(ISSUE_STATE_ICONS[state].labelKey);
}
