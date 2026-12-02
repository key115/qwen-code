/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フッター（packages/cli/src/ui/components/Footer.tsx）に表示される
// 「· 2 shells, 1 local agent」のようなバックグラウンドタスクの要約表示（pill）コンポーネントと、
// その周辺の純粋関数群。pill にフォーカスがある状態で Enter / ↓ を押すと
// BackgroundTasksDialog（タスク一覧ダイアログ）が開く。
// 承認待ちツール呼び出しの一覧（getPendingBackgroundApprovals）は AppContainer.tsx から呼ばれ、
// その型 PendingBackgroundApproval は useAttentionNotifications.ts（通知）でも使われる。
// 状態は BackgroundTaskViewContext（React Context）から取得する。
import type React from 'react';
import { useCallback } from 'react';
import { Text } from 'ink';
import {
  useBackgroundTaskViewState,
  useBackgroundTaskViewActions,
} from '../../contexts/BackgroundTaskViewContext.js';
import { useKeypress, type Key } from '../../hooks/useKeypress.js';
import { theme } from '../../semantic-colors.js';
import type { DialogEntry } from '../../hooks/useBackgroundTaskView.js';
import { t } from '../../../i18n/index.js';
import { isActiveWorkflowStatus } from '@qwen-code/qwen-code-core/agents/workflow-run-registry.js';

// 【補足】タスク種別ごとの単数形/複数形の表示名。`as const` を付けると各値が string ではなく
// リテラル型（'local agent' など）の読み取り専用として推論され、`keyof typeof KIND_NAMES` で
// 'agent' | 'shell' | ... というキーのユニオン型を取り出せる（formatCount の引数型で利用）。
const KIND_NAMES = {
  agent: { singular: 'local agent', plural: 'local agents' },
  shell: { singular: 'shell', plural: 'shells' },
  monitor: { singular: 'monitor', plural: 'monitors' },
  workflow: { singular: 'workflow', plural: 'workflows' },
  dream: { singular: 'dream', plural: 'dreams' },
} as const;

/**
 * True if any background agent or workflow has a tool call parked awaiting user
 * approval (permission bubbling). Drives the pill's "needs approval"
 * marker so the user is nudged to open the dialog and answer.
 *
 * 日本語
 * バックグラウンドのエージェントまたはワークフローのどれかに、ユーザー承認待ちで保留中の
 * ツール呼び出しがあれば true（権限確認の伝播、permission bubbling）。pill の
 * 「needs approval」マーカー表示を制御し、ユーザーにダイアログを開いて回答するよう促す。
 */
export function hasPendingApproval(entries: readonly DialogEntry[]): boolean {
  return entries.some(
    (e) =>
      (e.kind === 'agent' || e.kind === 'workflow') &&
      (e.pendingApprovals?.length ?? 0) > 0,
  );
}

/** A tool call a background agent or workflow has parked for approval. （バックグラウンドのエージェント/ワークフローが承認待ちで保留しているツール呼び出し） */
export interface PendingBackgroundApproval {
  /** Stable across snapshots; unique among all parked approvals. （スナップショットをまたいで不変で、保留中の全承認の中で一意なキー） */
  key: string;
  toolName: string;
  /** Emission timestamp (ms). （承認要求が発行された時刻、ミリ秒） */
  at: number;
}

/**
 * Every approval {@link hasPendingApproval} sees, oldest first. Workflow
 * approvals carry their own id; agent tool-call ids are scoped to the
 * originating runtime, including nested agents that share a parent entry.
 *
 * 日本語
 * {@link hasPendingApproval} が見ているすべての承認要求を、古い順に返す。ワークフローの承認は
 * 自身の ID（approvalId）を持つ。エージェントのツール呼び出し ID は発行元のランタイム内でしか
 * 一意でない（親エントリを共有するネストしたエージェントも含む）ため、スコープ情報と組み合わせてキーにする。
 *
 * 【補足】エージェントのキーは ['agent', agentId, subagentId, callId] を JSON.stringify した文字列。
 * 配列を JSON 化することで、ID に区切り文字が含まれても衝突しない一意キーになる。
 * AppContainer.tsx から呼ばれ、結果は useAttentionNotifications に渡されて承認待ちの通知に使われる。
 */
export function getPendingBackgroundApprovals(
  entries: readonly DialogEntry[],
): PendingBackgroundApproval[] {
  const approvals: PendingBackgroundApproval[] = [];
  for (const entry of entries) {
    if (entry.kind === 'agent') {
      for (const approval of entry.pendingApprovals ?? []) {
        approvals.push({
          key: JSON.stringify([
            'agent',
            entry.agentId,
            approval.subagentId ?? null,
            approval.callId,
          ]),
          toolName: approval.name,
          at: approval.at,
        });
      }
    } else if (entry.kind === 'workflow') {
      for (const approval of entry.pendingApprovals ?? []) {
        approvals.push({
          key: `workflow:${approval.approvalId}`,
          toolName: approval.name,
          at: approval.at,
        });
      }
    }
  }
  return approvals.sort((a, b) => a.at - b.at);
}

/**
 * True if a workflow that is still active has been flagged as large. Settled
 * runs are left out: the marker is a nudge to stop something, and they have
 * stopped.
 *
 * 日本語
 * まだアクティブなワークフローのうち、「大きい（large）」と判定されたもの（sizeWarning あり）が
 * あれば true。終了済みの実行は除外する。このマーカーは何かを止めるよう促すためのもので、
 * 終了済みのものは既に止まっているから。
 */
export function hasLargeWorkflow(entries: readonly DialogEntry[]): boolean {
  return entries.some(
    (e) =>
      e.kind === 'workflow' &&
      isActiveWorkflowStatus(e.status) &&
      e.sizeWarning !== undefined,
  );
}

/**
 * Pill label: prefer live running counts and active workflows, then paused resumable agent counts;
 * once everything is terminal, switch to a generic "done" form so the pill
 * still invites reopening the dialog to inspect final state.
 *
 * 日本語
 * pill のラベル文字列。実行中の件数とアクティブなワークフロー（pausing/paused 含む）を優先し、
 * 次に一時停止中で再開可能なエージェントの件数を表示する。すべて終了状態になったら汎用の
 * 「done」形式に切り替え、最終状態を確認するためにダイアログを再度開くよう促し続ける。
 */
export function getPillLabel(entries: readonly DialogEntry[]): string {
  if (entries.length === 0) return '';

  const live = entries.filter(
    (e) =>
      e.status === 'running' ||
      (e.kind === 'workflow' &&
        (e.status === 'pausing' || e.status === 'paused')),
  );
  if (live.length > 0) {
    return groupAndFormat(live);
  }
  const pausedAgents = entries.filter(
    (e): e is Extract<DialogEntry, { kind: 'agent' }> =>
      e.kind === 'agent' && e.status === 'paused',
  );
  if (pausedAgents.length > 0) {
    return pausedAgents.length === 1
      ? '1 local agent paused'
      : `${pausedAgents.length} local agents paused`;
  }
  // All terminal — collapse into a single tally; per-kind detail isn't
  // useful at this point and would clutter the footer.
  // すべて終了状態: 1 つの合計件数にまとめる。この時点で種別ごとの内訳は役に立たず、
  // フッターを散らかすだけなので。
  return entries.length === 1 ? '1 task done' : `${entries.length} tasks done`;
}

// 【補足】種別ごとに件数を数え、「2 shells, 1 local agent」のような文字列に整形する。
function groupAndFormat(entries: readonly DialogEntry[]): string {
  const counts = { agent: 0, shell: 0, monitor: 0, workflow: 0, dream: 0 };
  for (const e of entries) counts[e.kind]++;
  const parts: string[] = [];
  // Order: shell first (matches Claude Code's pill convention), then
  // agent, then monitor, then workflow (user-initiated multi-phase
  // orchestration), then dream. Dream sits last because it is
  // system-initiated (not user-triggered) and the user is least likely
  // to need it at a glance; workflows are user-triggered so they sit
  // immediately after monitors and before dream.
  //
  // 日本語
  // 並び順: shell を先頭（Claude Code の pill の慣例に合わせる）、次に agent、monitor、
  // workflow（ユーザーが起動する複数フェーズのオーケストレーション）、最後に dream。
  // dream が最後なのは、システムが起動するもの（ユーザー起動ではない）で、ユーザーが一目で
  // 確認する必要が最も低いため。workflow はユーザー起動なので monitor の直後、dream の前に置く。
  if (counts.shell > 0) parts.push(formatCount('shell', counts.shell));
  if (counts.agent > 0) parts.push(formatCount('agent', counts.agent));
  if (counts.monitor > 0) parts.push(formatCount('monitor', counts.monitor));
  if (counts.workflow > 0) parts.push(formatCount('workflow', counts.workflow));
  if (counts.dream > 0) parts.push(formatCount('dream', counts.dream));
  return parts.join(', ');
}

function formatCount(kind: keyof typeof KIND_NAMES, n: number): string {
  const names = KIND_NAMES[kind];
  return `${n} ${n === 1 ? names.singular : names.plural}`;
}

// 【補足】pill 本体の React コンポーネント（Footer.tsx から描画される）。
// pillFocused のときだけキー入力を受け取り、Enter/↓/Ctrl+N でダイアログを開き、
// ↑/Ctrl+P/Esc や通常の文字入力でフォーカスを外す（文字入力は入力欄に戻す意図）。
export const BackgroundTasksPill: React.FC = () => {
  const { entries, pillFocused } = useBackgroundTaskViewState();
  const { openDialog, setPillFocused } = useBackgroundTaskViewActions();

  const onKeypress = useCallback(
    (key: Key) => {
      // `return`, down, and the readline-style Ctrl+N all open the dialog.
      // This is focus-chain handling rather than selection-list handling
      // (see keyBindings.ts SELECTION_DOWN), so keep the matcher inline.
      // Down completes the focus chain Composer ↓ → AgentTabBar ↓ → Pill ↓ → Dialog,
      // so users can `↓ ↓ (↓)` their way from an empty composer
      // straight into the roster without having to remember the
      // Enter shortcut. The LiveAgentPanel's overflow callout
      // (`↓ to view all`) relies on this; without a Down handler
      // the chain dead-ends at the highlighted pill.
      //
      // 日本語
      // `return`（Enter）、↓、readline 風の Ctrl+N はすべてダイアログを開く。
      // これは選択リストの操作ではなくフォーカスチェーンの処理なので（keyBindings.ts の
      // SELECTION_DOWN を参照）、判定はここにインラインで書いておく。
      // ↓ はフォーカスチェーン「Composer ↓ → AgentTabBar ↓ → Pill ↓ → Dialog」の最後をつなぐもので、
      // ユーザーは空の入力欄から `↓ ↓ (↓)` と押すだけで、Enter のショートカットを覚えていなくても
      // 一覧に入れる。LiveAgentPanel のはみ出し表示（`↓ to view all`）もこれを前提にしており、
      // ↓ のハンドラが無いとチェーンはハイライトされた pill で行き止まりになる。
      if (
        key.name === 'return' ||
        key.name === 'down' ||
        (key.ctrl && key.name === 'n')
      ) {
        openDialog();
      } else if (
        key.name === 'up' ||
        (key.ctrl && key.name === 'p') ||
        key.name === 'escape'
      ) {
        setPillFocused(false);
      } else if (
        key.sequence &&
        key.sequence.length === 1 &&
        !key.ctrl &&
        !key.meta
      ) {
        setPillFocused(false);
      }
    },
    [openDialog, setPillFocused],
  );

  useKeypress(onKeypress, { isActive: pillFocused });

  if (entries.length === 0) return null;

  const label = getPillLabel(entries);
  const needsApproval = hasPendingApproval(entries);
  const largeWorkflow = hasLargeWorkflow(entries);

  // 【補足】下の JSX コメントの訳: すべてのノードを切り詰め表示（truncate）にする。pill はフッターの
  // 縮小可能なヒント行を共有しており、キュー件数バッジが行を圧迫したとき、デフォルトの折り返し
  // （wrap）の子があるとターンの途中でフッターの高さが伸びてしまうため（#8667）。
  return (
    <>
      {/* Truncate every node: the pill shares the footer's shrinkable hint
          row, where a default-wrap child grows the footer mid-turn once the
          queued-count badge squeezes the row (#8667). */}
      <Text color={theme.text.secondary} wrap="truncate">
        {' · '}
      </Text>
      <Text inverse={pillFocused} wrap="truncate">
        {label}
      </Text>
      {needsApproval && (
        <Text color={theme.status.warning} wrap="truncate">
          {` ⚠ ${t('needs approval')}`}
        </Text>
      )}
      {largeWorkflow && (
        <Text color={theme.status.warning} wrap="truncate">
          {` ⚠ ${t('Large workflow')}`}
        </Text>
      )}
    </>
  );
};
