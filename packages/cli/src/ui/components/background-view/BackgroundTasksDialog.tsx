/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * BackgroundTasksDialog — overlay with two modes (`list`, `detail`).
 * Key handling is scoped to this component; the composer is muted via
 * the `bgDialogOpen` branch in InputPrompt while the dialog is open.
 *
 * 日本語
 * BackgroundTasksDialog — 2 つのモード（`list` 一覧、`detail` 詳細）を持つオーバーレイ。
 * キー処理はこのコンポーネント内に閉じている。ダイアログが開いている間、コンポーザー（入力欄）は
 * InputPrompt の `bgDialogOpen` 分岐によって入力を受け付けないようになっている。
 *
 * 【補足】このファイルの役割: バックグラウンドタスク（サブエージェント / シェル / モニター /
 * ワークフロー / dream）の一覧と詳細を表示し、キャンセル・一時停止/再開・承認・ワークフロー保存などの
 * 操作を受け付けるダイアログ。フッターの BackgroundTasksPill.tsx で Enter / ↓ を押すと開く。
 * 状態（エントリ一覧・選択位置・モード）は BackgroundTaskViewContext から取得し、
 * エージェントの詳細や活動は Config のレジストリ（getBackgroundTaskRegistry 等）から直接読み直す。
 * ツリー表示や [blocking] 判定は agent-forest.ts、ワークフロー保存 UI は workflow-save-overlay.tsx に委譲する。
 * 描画元は packages/cli/src/ui/components/DialogManager.tsx。
 */

import type React from 'react';
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Box, Text } from 'ink';
import stringWidth from 'string-width';
import {
  useBackgroundTaskViewState,
  useBackgroundTaskViewActions,
} from '../../contexts/BackgroundTaskViewContext.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { keyMatchers, Command } from '../../keyMatchers.js';
import { MaxSizedBox } from '../shared/MaxSizedBox.js';
import { theme } from '../../semantic-colors.js';
import { useConfig } from '../../contexts/ConfigContext.js';
import {
  buildBackgroundEntryLabel,
  MAX_RECENT_ACTIVITIES,
} from '@qwen-code/qwen-code-core/agents/background-tasks.js';
import type {
  AgentTask,
  BackgroundApproval,
} from '@qwen-code/qwen-code-core/agents/background-tasks.js';
import {
  isActiveWorkflowStatus,
  isTerminalWorkflowStatus,
} from '@qwen-code/qwen-code-core/agents/workflow-run-registry.js';
import type {
  WorkflowApproval,
  WorkflowTask,
} from '@qwen-code/qwen-code-core/agents/workflow-run-registry.js';
import type { MonitorTask } from '@qwen-code/qwen-code-core/services/monitorRegistry.js';
import type { ToolCallConfirmationDetails } from '@qwen-code/qwen-code-core/tools/tools.js';
import { ToolConfirmationMessage } from '../messages/ToolConfirmationMessage.js';
import { WorkflowSaveOverlay } from './workflow-save-overlay.js';
import { formatDuration, formatTokenCount } from '../../utils/formatters.js';
import {
  escapeAnsiCtrlCodes,
  getCachedStringWidth,
  sanitizeMultilineForDisplay,
} from '../../utils/textUtils.js';
import { TOOL_DISPLAY_BY_NAME } from '../../utils/tool-display-map.js';
import {
  type AgentDialogEntry,
  type DialogEntry,
  type DreamDialogEntry,
  compareActiveThenTerminal,
  entryId,
} from '../../hooks/useBackgroundTaskView.js';
import { localizeToolDisplayName, t } from '../../../i18n/index.js';
import {
  ancestorChain,
  computeAgentTreeInfo,
  computeUserBlockingIds,
  statusGlyph,
  treeRowPrefix,
} from './agent-forest.js';

// `DialogEntry['status']` widens the shared terminal states with the active
// states used by agents and workflows.
// `DialogEntry['status']` は、共通の終了状態に、エージェントとワークフローが使う
// アクティブ状態を加えた広いユニオン型になる。
// 【補足】`T['prop']` はインデックスアクセス型（indexed access type）で、ユニオン型の各メンバーの
// status プロパティの型をまとめて取り出す。
type EntryStatus = DialogEntry['status'];

// Bounds MaxSizedBox's per-tick layout work when a live activity carries a
// pathological description (e.g. a heredoc script). A very large terminal
// could in principle display more than this, so on such a description the
// live row is truncated with an ellipsis; the cap trades that rare edge for
// a hard ceiling on wrap-layout cost.
// ライブの活動に異常に長い説明（例: ヒアドキュメントのスクリプト）が含まれているとき、
// MaxSizedBox がタイマーごとに行うレイアウト処理の量を抑えるための上限。非常に大きなターミナルなら
// 原理的にはこれ以上表示できるので、そのような説明ではライブ行が省略記号付きで切り詰められる。
// このまれなケースと引き換えに、折り返しレイアウトのコストに確実な上限を設けている。
const MAX_LIVE_LABEL_CHARS = 4096;

// 【補足】活動の表示ラベルを「表示名(説明)」の形にする（説明の改行は空白 1 つにまとめる）。
function formatActivityLabel(name: string, description: string | undefined) {
  const display = localizeToolDisplayName(TOOL_DISPLAY_BY_NAME[name] ?? name);
  const singleLineDesc = description
    ? description.replace(/\s*\n\s*/g, ' ').trim()
    : '';
  return singleLineDesc ? `${display}(${singleLineDesc})` : display;
}

// 【補足】ステータスを表示用の動詞（多言語化済み）に変換する。default 節の `never` 型への代入は
// 網羅性チェック（exhaustiveness check）で、EntryStatus に新しい値が増えて case が漏れると
// コンパイルエラーになる。Java の switch 式で enum を網羅させるのに近い仕組み。
function statusVerb(status: EntryStatus): string {
  switch (status) {
    case 'running':
      return t('Running');
    case 'pausing':
      return t('Pausing');
    case 'paused':
      return t('Paused');
    case 'completed':
      return t('Completed');
    case 'failed':
      return t('Failed');
    case 'cancelled':
      return t('Stopped');
    default: {
      const _exhaustive: never = status;
      throw new Error(`statusVerb: unknown status: ${String(_exhaustive)}`);
    }
  }
}

function formatSessionCount(count: number): string {
  return count === 1
    ? t('{{count}} session', { count: String(count) })
    : t('{{count}} sessions', { count: String(count) });
}

function formatTopicCount(count: number): string {
  return count === 1
    ? t('{{count}} topic', { count: String(count) })
    : t('{{count}} topics', { count: String(count) });
}

function formatToolUseCount(count: number): string {
  return count === 1
    ? t('{{count}} tool call', { count: String(count) })
    : t('{{count}} tool calls', { count: String(count) });
}

function formatEventCount(count: number): string {
  return count === 1
    ? t('{{count}} event', { count: String(count) })
    : t('{{count}} events', { count: String(count) });
}

function formatDreamRowLabel(entry: DreamDialogEntry): string {
  if (entry.sessionCount === undefined) {
    return t('[dream] memory consolidation');
  }

  return entry.sessionCount === 1
    ? t('[dream] memory consolidation (reviewing {{count}} session)', {
        count: String(entry.sessionCount),
      })
    : t('[dream] memory consolidation (reviewing {{count}} sessions)', {
        count: String(entry.sessionCount),
      });
}

interface StatusPresentation {
  icon: string;
  color: string;
  labelColor: string;
}

// 【補足】ステータスごとのアイコン（…, ⏸, ✔, ✖）と色。running は null を返し、呼び出し側で
// 別の表示（アイコンなし等）にする。
function statusPresentation(status: EntryStatus): StatusPresentation | null {
  switch (status) {
    case 'pausing':
      return {
        icon: '\u2026',
        color: theme.status.warning,
        labelColor: theme.status.warningDim,
      };
    case 'paused':
      return {
        icon: '\u23F8',
        color: theme.status.warning,
        labelColor: theme.status.warningDim,
      };
    case 'completed':
      return {
        icon: '\u2714',
        color: theme.status.success,
        labelColor: theme.text.secondary,
      };
    case 'failed':
      return {
        icon: '\u2716',
        color: theme.status.error,
        labelColor: theme.status.errorDim,
      };
    case 'cancelled':
      return {
        icon: '\u2716',
        color: theme.status.warning,
        labelColor: theme.status.warningDim,
      };
    default:
      return null;
  }
}

// 【補足】停止（キャンセル）操作の対象にできるか。実行中のもの、またはアクティブな状態
// （pausing / paused を含む）のワークフローが対象。
function isStoppableEntry(entry: DialogEntry): boolean {
  return (
    entry.status === 'running' ||
    (entry.kind === 'workflow' && isActiveWorkflowStatus(entry.status))
  );
}

function workflowPauseHint(entry: DialogEntry | null): string | undefined {
  if (entry?.kind !== 'workflow' || !entry.isBackgrounded) return undefined;
  // 'pausing' deliberately gets no footer hint: it is a status, not a
  // keybinding; the detail body's Pausing explainer already carries it.
  // 'pausing' には意図的にフッターのヒントを出さない。これはキー操作ではなく状態であり、
  // 詳細本体の Pausing の説明が既にそれを伝えているため。
  switch (entry.status) {
    case 'running':
      return 'p pause (cooperative)';
    case 'paused':
      return 'p resume (cooperative)';
    default:
      return undefined;
  }
}

// Foreground agent rows get this prefix so users can tell at a glance
// that cancelling one will unblock — and end — the parent's current
// turn, a much heavier consequence than cancelling a truly async
// background entry. `[blocking]` reads more directly than the earlier
// `[in turn]` (which was widely misread as "queued / sequential" —
// the opposite meaning).
// フォアグラウンドのエージェント行にはこのプレフィックスを付け、それをキャンセルすると親の
// 現在のターンのブロックが解除され、そしてターンが終わる — 本当に非同期なバックグラウンドの
// エントリをキャンセルするよりずっと重い結果になる — ことが一目で分かるようにする。
// `[blocking]` は以前の `[in turn]` より直接的に読める（`[in turn]` は「キュー待ち / 順番待ち」
// という正反対の意味に広く誤読されていた）。
const FOREGROUND_ROW_PREFIX = '[blocking]';
const SHELL_ROW_PREFIX = '[shell]';

// 【補足】一覧の 1 行に表示するラベル文字列を、エントリの種類（kind）ごとに組み立てる。
// userBlocking は computeUserBlockingIds（agent-forest.ts）の判定結果を呼び出し側から渡す。
function rowLabel(entry: DialogEntry, userBlocking: boolean): string {
  switch (entry.kind) {
    case 'agent': {
      const label = buildBackgroundEntryLabel(entry, { includePrefix: false });
      // `[blocking]` warns that cancelling ends the USER's turn. That is
      // only true when the whole ancestor chain is foreground — a nested
      // foreground child awaited by a background parent blocks that
      // parent, not the user. The caller resolves the verdict via
      // computeUserBlockingIds.
      // `[blocking]` は、キャンセルすると「ユーザーの」ターンが終わることを警告するもの。これが
      // 正しいのは祖先チェーン全体がフォアグラウンドの場合だけで、バックグラウンドの親に待たれている
      // ネストしたフォアグラウンドの子は、ユーザーではなくその親をブロックしている。
      // 判定は呼び出し側が computeUserBlockingIds で行う。
      const base = userBlocking ? `${FOREGROUND_ROW_PREFIX} ${label}` : label;
      // Flag agents with a parked approval so the user can spot which row to
      // open from the list without entering each detail view.
      // 承認待ちで保留中の呼び出しがあるエージェントに印を付け、各詳細ビューに入らなくても
      // 一覧からどの行を開けばよいか分かるようにする。
      return entry.pendingApprovals?.length
        ? `${base} ⚠ ${t('needs approval')}`
        : base;
    }
    case 'shell':
      // Shell / monitor prefixes mirror the dialog's "section" visual hint
      // without needing per-kind section headers (which would complicate
      // the windowing math). Long commands / descriptions wrap (ListBody
      // renders rows with plain `<Text>`, no truncation helper), which
      // is acceptable for the dialog's information-density profile —
      // adding `wrap="truncate-end"` here would hide context the user
      // explicitly opened the dialog to see.
      // shell / monitor のプレフィックスは、種類ごとのセクション見出し（ウィンドウ計算を複雑にする）
      // を使わずに、ダイアログの「セクション」という見た目の手がかりを再現するもの。長いコマンドや
      // 説明は折り返される（ListBody は行を素の `<Text>` で描画し、切り詰めヘルパーを使わない）が、
      // ダイアログの情報密度の方針としては許容範囲。ここに `wrap="truncate-end"` を足すと、ユーザーが
      // まさに見るためにダイアログを開いた情報が隠れてしまう。
      return `${SHELL_ROW_PREFIX} ${entry.command}`;
    case 'monitor':
      return `[monitor] ${entry.description}`;
    case 'workflow': {
      const label = entry.meta?.name ?? entry.runId;
      const phase = entry.currentPhase ? ` · ${entry.currentPhase}` : '';
      const counts =
        entry.agentsDispatched > 0
          ? ` (${entry.agentsCompleted}/${entry.agentsDispatched})`
          : '';
      const approval = entry.pendingApprovals.length
        ? ` ⚠ ${t('needs approval')}`
        : '';
      return `[workflow] ${label}${phase}${counts}${approval}`;
    }
    case 'dream':
      return formatDreamRowLabel(entry);
    default: {
      const _exhaustive: never = entry;
      throw new Error(
        `rowLabel: unknown DialogEntry kind: ${JSON.stringify(_exhaustive)}`,
      );
    }
  }
}

/**
 * The detail view's Parent line for a nested agent: a breadcrumb of the
 * present ancestor chain (`main › researcher — <description>`), rooted at
 * '…' when the chain breaks before the top level, or the launch-time
 * `parentName` when the immediate parent is already gone. Undefined for
 * top-level agents (they get no Parent section).
 *
 * 日本語
 * ネストしたエージェントの詳細ビューに表示する Parent 行。存在する祖先チェーンのパンくずリスト
 * （`main › researcher — <説明>`）で、トップレベルに届く前にチェーンが途切れた場合は先頭を '…' にし、
 * 直接の親が既に消えている場合は起動時の `parentName` を使う。トップレベルのエージェントでは
 * undefined を返す（Parent セクション自体を表示しない）。
 */
function formatParentBreadcrumb(
  entry: AgentDialogEntry,
  lookup: (id: string) => AgentTask | undefined,
): string | undefined {
  if (entry.parentAgentId == null) return undefined;
  const { chain, terminatedBy } = ancestorChain(entry, lookup);
  if (chain.length === 0) {
    return `${entry.parentName ?? t('unknown agent')} · ${t('no longer running')}`;
  }
  // ancestorChain returns nearest-first; the breadcrumb reads root-first.
  // ancestorChain は近い順（直接の親が先頭）で返すが、パンくずリストはルートから読むので反転する。
  const rootFirst = [...chain].reverse();
  const crumbs = [
    terminatedBy === 'root' ? 'main' : '…',
    ...rootFirst.map((p) => p.subagentType ?? 'agent'),
  ].join(' › ');
  const immediateParent = chain[0];
  const desc = immediateParent.description
    ? ` — ${immediateParent.description}`
    : '';
  return `${crumbs}${desc}`;
}

function elapsedFor(entry: { startTime: number; endTime?: number }): string {
  const elapsedMs = Math.max(
    0,
    (entry.endTime ?? Date.now()) - entry.startTime,
  );
  // Round down to whole seconds — the detail subtitle is a glanceable
  // indicator, not a stopwatch, and sub-second precision flickers distract
  // from the actual status change.
  // 秒単位に切り捨てる。詳細のサブタイトルは一目で見る指標でありストップウォッチではないので、
  // 1 秒未満の精度によるちらつきは実際の状態変化から注意をそらすだけ。
  const wholeSeconds = Math.floor(elapsedMs / 1000);
  return formatDuration(wholeSeconds * 1000, { hideTrailingZeros: true });
}

// Manually truncate to an exact cell width so each row lines up with the
// others regardless of content length. Relying on Ink's `wrap="truncate-end"`
// inside MaxSizedBox produced inconsistent row widths when some rows fit and
// others needed ellipsis, breaking the left-column alignment of the prefix.
// 正確なセル幅で手動で切り詰め、内容の長さに関係なく各行が揃うようにする。MaxSizedBox の中で
// Ink の `wrap="truncate-end"` に頼ると、収まる行と省略記号が必要な行が混在したときに行幅が
// ばらつき、プレフィックスの左列の揃えが崩れた。
// 【補足】「セル幅」はターミナル上の表示幅で、全角文字や絵文字は 2 セル分になる。そのため
// 文字数（length）ではなく string-width で幅を測る。
function truncateToWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  // Cache the full-string measurement: the detail view re-renders every
  // second and this runs once per (unchanged) history row. The per-char
  // loop below only executes on the rare row that actually needs an
  // ellipsis, so it stays on the uncached primitive.
  // 文字列全体の幅の計測はキャッシュする: 詳細ビューは毎秒再描画され、この処理は（変化しない）
  // 履歴の行ごとに 1 回ずつ走るため。下の 1 文字ずつのループは、実際に省略記号が必要なまれな行で
  // しか実行されないので、キャッシュなしの基本関数のままにしている。
  if (getCachedStringWidth(text) <= maxWidth) return text;
  const ellipsis = '…';
  const ellipsisWidth = stringWidth(ellipsis);
  const target = Math.max(0, maxWidth - ellipsisWidth);
  let width = 0;
  let result = '';
  for (const char of text) {
    const charWidth = stringWidth(char);
    if (width + charWidth > target) break;
    width += charWidth;
    result += char;
  }
  return result + ellipsis;
}

// ─── List mode ─────────────────────────────────────────────
// ─── 一覧モード ───

// 【補足】一覧モードの本体。selectedIndex を中心に maxRows 行分のウィンドウを切り出して表示し、
// 隠れた分は「^ N more above」「v N more below」で示す。
const ListBody: React.FC<{
  entries: readonly DialogEntry[];
  selectedIndex: number;
  maxRows: number;
}> = ({ entries, selectedIndex, maxRows }) => {
  // Keep the "Background tasks (N)" section header rendered even when the
  // list is empty, so the overlay doesn't collapse into a single line of
  // empty-state text when the last task finishes while the dialog is open.
  // 一覧が空でも「Background tasks (N)」の見出しは描画し続ける。ダイアログを開いている間に
  // 最後のタスクが終わったとき、オーバーレイが空状態のテキスト 1 行に縮んでしまわないようにするため。
  if (entries.length === 0) {
    return (
      <Box flexDirection="column">
        <Box paddingX={1}>
          <Text bold>{t('Background tasks')}</Text>
          <Text color={theme.text.secondary}> (0)</Text>
        </Box>
        <Box paddingX={1}>
          <Text color={theme.text.secondary}>
            {t('No tasks currently running')}
          </Text>
        </Box>
      </Box>
    );
  }

  // Window entries around selectedIndex. When the list fits, show
  // everything; otherwise centre the selection and clamp to the ends.
  // "+N more above/below" lines consume one row each on the respective
  // side, so subtract them from the available row budget.
  // selectedIndex の周辺でエントリのウィンドウを切る。一覧が収まるなら全部表示し、収まらなければ
  // 選択行を中央に置き、両端でクランプ（はみ出さないよう制限）する。「+N more above/below」の行は
  // それぞれ 1 行を使うので、利用可能な行数からその分を引く。
  // 【補足】例: 30 件・maxRows=10・selectedIndex=15 なら effectiveRows=8、windowStart=11 で
  // インデックス 11〜18（0 始まり）を表示し、上に 11 件・下に 11 件隠れる。
  const fits = entries.length <= maxRows;
  const effectiveRows = Math.max(1, fits ? maxRows : maxRows - 2);
  const windowStart = fits
    ? 0
    : Math.max(
        0,
        Math.min(
          selectedIndex - Math.floor(effectiveRows / 2),
          entries.length - effectiveRows,
        ),
      );
  const windowEnd = fits
    ? entries.length
    : Math.min(entries.length, windowStart + effectiveRows);
  const hiddenAbove = windowStart;
  const hiddenBelow = entries.length - windowEnd;
  const visible = entries.slice(windowStart, windowEnd);

  // Nested-agent affordances, computed over the FULL roster (not the
  // window) so indent and the [blocking] verdict don't change as the
  // selection scrolls a parent out of view. The entries arrive already
  // grouped depth-first (useBackgroundTaskView applies
  // reorderChildrenUnderParents), so indentation lines up with position.
  // ネストしたエージェント用の表示情報は、ウィンドウではなく「全体の」一覧に対して計算する。
  // そうすれば、選択のスクロールで親が見えなくなってもインデントや [blocking] 判定が変わらない。
  // エントリは既に深さ優先でグループ化された状態で届く（useBackgroundTaskView が
  // reorderChildrenUnderParents を適用済み）ので、インデントと位置が揃う。
  const treeInfo = computeAgentTreeInfo(entries);
  const blockingIds = computeUserBlockingIds(entries);

  return (
    <Box flexDirection="column">
      <Box paddingX={1}>
        <Text bold>{t('Background tasks')}</Text>
        <Text color={theme.text.secondary}> ({entries.length})</Text>
      </Box>
      <Box flexDirection="column">
        {hiddenAbove > 0 && (
          <Box paddingX={1}>
            <Text color={theme.text.secondary}>
              {`  ^ ${t('{{count}} more above', { count: String(hiddenAbove) })}`}
            </Text>
          </Box>
        )}
        {visible.map((entry, visibleIdx) => {
          const idx = windowStart + visibleIdx;
          const isSelected = idx === selectedIndex;
          const presentation = statusPresentation(entry.status);
          const labelColor = isSelected
            ? theme.text.accent
            : presentation
              ? presentation.labelColor
              : theme.text.primary;
          const treePrefix =
            entry.kind === 'agent'
              ? treeRowPrefix(entry, treeInfo.get(entry.agentId))
              : '';
          return (
            <Box key={entryId(entry)} flexDirection="row" paddingX={1}>
              <Text color={isSelected ? theme.text.accent : undefined}>
                {isSelected ? '> ' : '  '}
              </Text>
              {treePrefix !== '' && (
                <Text color={theme.text.secondary}>{treePrefix}</Text>
              )}
              <Text color={labelColor}>
                {escapeAnsiCtrlCodes(
                  rowLabel(
                    entry,
                    entry.kind === 'agent' && blockingIds.has(entry.agentId),
                  ),
                )}
              </Text>
            </Box>
          );
        })}
        {hiddenBelow > 0 && (
          <Box paddingX={1}>
            <Text color={theme.text.secondary}>
              {`  v ${t('{{count}} more below', { count: String(hiddenBelow) })}`}
            </Text>
          </Box>
        )}
      </Box>
    </Box>
  );
};

// ─── Detail mode ───────────────────────────────────────────
// ─── 詳細モード ───

// 【補足】詳細モードの振り分け。エントリの kind に応じて種類別の詳細コンポーネントを描画する。
// switch で kind を判定すると、TypeScript が各 case 内で entry の型を自動で絞り込む
// （判別可能なユニオン型、discriminated union）。
const DetailBody: React.FC<{
  entry: DialogEntry;
  maxHeight: number;
  maxWidth: number;
}> = ({ entry, maxHeight, maxWidth }) => {
  switch (entry.kind) {
    case 'agent':
      return (
        <AgentDetailBody
          entry={entry}
          maxHeight={maxHeight}
          maxWidth={maxWidth}
        />
      );
    case 'shell':
      return (
        <ShellDetailBody
          entry={entry}
          maxHeight={maxHeight}
          maxWidth={maxWidth}
        />
      );
    case 'monitor':
      return (
        <MonitorDetailBody
          entry={entry}
          maxHeight={maxHeight}
          maxWidth={maxWidth}
        />
      );
    case 'workflow':
      return (
        <WorkflowDetailBody
          entry={entry}
          maxHeight={maxHeight}
          maxWidth={maxWidth}
        />
      );
    case 'dream':
      return (
        <DreamDetailBody
          entry={entry}
          maxHeight={maxHeight}
          maxWidth={maxWidth}
        />
      );
    default: {
      const _exhaustive: never = entry;
      throw new Error(
        `DetailBody: unknown DialogEntry kind: ${JSON.stringify(_exhaustive)}`,
      );
    }
  }
};

// ─── Dream detail body ─────────────────────────────────────
//
// Shows what the agent is reviewing (session count), what it has
// touched (topic files, only populated on completion), and the latest
// progress text from MemoryManager. Cancellation is wired through the
// shared `x stop` keystroke (handled by `cancelSelected` in the
// context, which routes dream entries to `MemoryManager.cancelTask`).
// In-flight progress is still static — the dream's fork agent reports
// only at schedule + completion via MemoryManager.update; live
// per-turn phase reporting requires extending runForkedAgent's
// AgentPathParams with an onAssistantMessage callback (separate PR).
//
// Layout follows the Shell/Monitor convention — flat children of
// MaxSizedBox separated by empty `<Box />` spacers (nesting a
// `flexDirection="column"` container inside MaxSizedBox eats the
// children silently).
//
// 日本語
// ─── dream（記憶の整理）の詳細本体 ───
// エージェントが何をレビューしているか（セッション数）、何に手を付けたか（トピックファイル。
// 完了時にのみ設定される）、MemoryManager からの最新の進捗テキストを表示する。キャンセルは共通の
// `x stop` キー操作でつながっている（コンテキストの `cancelSelected` が処理し、dream のエントリは
// `MemoryManager.cancelTask` に振り分けられる）。実行中の進捗はまだ静的 — dream のフォークエージェントは
// MemoryManager.update 経由でスケジュール時と完了時にしか報告しない。ターンごとのフェーズをライブで
// 報告するには、runForkedAgent の AgentPathParams に onAssistantMessage コールバックを追加する
// 拡張が必要（別 PR）。
//
// レイアウトは Shell/Monitor の慣例に従う — MaxSizedBox の子をフラットに並べ、空の `<Box />` で
// 区切る（MaxSizedBox の中に `flexDirection="column"` のコンテナをネストすると、子が黙って消えてしまう）。
//
// 【補足】下の JSX 内コメント（lockReleaseError の前）の訳: 正常に完了した dream での、ロック解放 /
// メタデータ書き込みの警告。エラーではなく警告として表示するので終了状態は Completed のまま。
// 後続の dream が 'locked' として黙ってスキップされ得る理由（ロック解放の失敗）や、スケジューラの
// 判定が最新の実行を拾わない理由（メタデータ書き込みの失敗）を説明する。
const DreamDetailBody: React.FC<{
  entry: DreamDialogEntry;
  maxHeight: number;
  maxWidth: number;
}> = ({ entry, maxHeight, maxWidth }) => {
  const title = t('Dream');
  const presentation = statusPresentation(entry.status);
  const dimSubtitleParts: string[] = [elapsedFor(entry)];
  if (entry.sessionCount !== undefined) {
    dimSubtitleParts.push(formatSessionCount(entry.sessionCount));
  }
  if (entry.touchedTopics && entry.touchedTopics.length > 0) {
    dimSubtitleParts.push(formatTopicCount(entry.touchedTopics.length));
  }

  // Topic file lists can grow for an active session sweep; cap the
  // displayed slice and add a "+N more" tail rather than letting the
  // dialog body push the hint footer off-screen.
  // トピックファイルの一覧は、アクティブなセッションを一通り処理すると増えることがある。表示する
  // 件数に上限を設けて「+N more」の末尾を付け、ダイアログ本体がヒントのフッターを画面外に押し出さないようにする。
  const MAX_TOPICS = 8;
  const topics = entry.touchedTopics ?? [];
  const visibleTopics = topics.slice(0, MAX_TOPICS);
  const hiddenTopicCount = Math.max(0, topics.length - visibleTopics.length);
  const hasError = Boolean(entry.error);

  return (
    <MaxSizedBox
      maxHeight={maxHeight}
      maxWidth={maxWidth}
      overflowDirection="bottom"
    >
      <Box>
        <Text bold color={theme.text.accent}>
          {title}
        </Text>
      </Box>
      <Box>
        {presentation && (
          <Text color={presentation.color}>
            {`${presentation.icon} ${statusVerb(entry.status)} · `}
          </Text>
        )}
        <Text color={theme.text.secondary}>{dimSubtitleParts.join(' · ')}</Text>
      </Box>

      {entry.sessionCount !== undefined && (
        <Fragment>
          <Box />
          <Box>
            <Text bold dimColor>
              {t('Sessions reviewing')}
            </Text>
          </Box>
          <Box>
            <Text>{String(entry.sessionCount)}</Text>
          </Box>
        </Fragment>
      )}

      {entry.progressText && (
        <Fragment>
          <Box />
          <Box>
            <Text bold dimColor>
              {t('Progress')}
            </Text>
          </Box>
          <Box>
            <Text wrap="wrap">{entry.progressText}</Text>
          </Box>
        </Fragment>
      )}

      {topics.length > 0 && (
        <Fragment>
          <Box />
          <Box>
            <Text bold dimColor>
              {t('Topics touched ({{count}})', {
                count: String(topics.length),
              })}
            </Text>
          </Box>
          {visibleTopics.map((topic) => (
            <Box key={topic}>
              <Text>{`  · ${topic}`}</Text>
            </Box>
          ))}
          {hiddenTopicCount > 0 && (
            <Box>
              <Text
                color={theme.text.secondary}
              >{`  · +${t('{{count}} more', { count: String(hiddenTopicCount) })}`}</Text>
            </Box>
          )}
        </Fragment>
      )}

      {hasError && (
        <Fragment>
          <Box />
          <Box>
            <Text bold color={theme.status.error}>
              {t('Error')}
            </Text>
          </Box>
          <Box>
            <Text color={theme.status.error} wrap="wrap">
              {entry.error}
            </Text>
          </Box>
        </Fragment>
      )}

      {/*
        Lock-release / metadata-write warnings on a successfully-
        completed dream. Rendered as warnings (not errors) so the
        terminal status stays Completed; explains why subsequent
        dreams may be silently skipped as 'locked' (lock release
        failure) or why the scheduler gate isn't picking up the
        latest run (metadata write failure).
      */}
      {entry.lockReleaseError && (
        <Fragment>
          <Box />
          <Box>
            <Text bold color={theme.status.warning}>
              {t('Lock release warning')}
            </Text>
          </Box>
          <Box>
            <Text color={theme.status.warning} wrap="wrap">
              {entry.lockReleaseError}
            </Text>
          </Box>
          <Box>
            <Text color={theme.text.secondary} wrap="wrap">
              {t(
                "Subsequent dreams may be skipped as locked until the next session's staleness sweep cleans the file.",
              )}
            </Text>
          </Box>
        </Fragment>
      )}
      {entry.metadataWriteError && (
        <Fragment>
          <Box />
          <Box>
            <Text bold color={theme.status.warning}>
              {t('Metadata write warning')}
            </Text>
          </Box>
          <Box>
            <Text color={theme.status.warning} wrap="wrap">
              {entry.metadataWriteError}
            </Text>
          </Box>
          <Box>
            <Text color={theme.text.secondary} wrap="wrap">
              {t(
                "The scheduler gate did not see this dream's timestamp; the next dream cycle may re-fire sooner than usual.",
              )}
            </Text>
          </Box>
        </Fragment>
      )}
    </MaxSizedBox>
  );
};

// 【補足】サブエージェントの詳細本体。タイトル・サブタイトル（経過時間 / トークン / ツール呼び出し数 /
// ネスト段数）、Parent（パンくず）、Sub-agents（子エージェント）、Progress（活動履歴とライブ行）、
// 承認待ち、出力ファイル、プロンプト、エラーなどを、端末の高さ（maxHeight）に収まるよう配分して描画する。
const AgentDetailBody: React.FC<{
  entry: AgentDialogEntry;
  maxHeight: number;
  maxWidth: number;
}> = ({ entry, maxHeight, maxWidth }) => {
  const config = useConfig();
  const title = escapeAnsiCtrlCodes(
    `${entry.subagentType ?? 'Agent'} \u203A ${buildBackgroundEntryLabel(entry, { includePrefix: false })}`,
  );

  const presentation = statusPresentation(entry.status);
  const dimSubtitleParts: string[] = [elapsedFor(entry)];
  if (entry.stats?.outputTokens) {
    dimSubtitleParts.push(
      t('{{count}} tokens', {
        count: formatTokenCount(entry.stats.outputTokens),
      }),
    );
  }
  if (entry.stats?.toolUses !== undefined) {
    dimSubtitleParts.push(formatToolUseCount(entry.stats.toolUses));
  }
  // Nesting badge: launch depth is 0-based, user-facing levels are 1-based
  // (a top-level sub-agent is level 1 and gets no badge).
  // ネスト段数のバッジ: 起動時の depth は 0 始まりだが、ユーザーに見せるレベルは 1 始まり
  // （トップレベルのサブエージェントはレベル 1 で、バッジは付かない）。
  if ((entry.depth ?? 0) > 0) {
    dimSubtitleParts.push(
      t('nested \u00B7 level {{level}} of {{max}}', {
        level: String((entry.depth ?? 0) + 1),
        max: String(config.getMaxSubagentDepth()),
      }),
    );
  }

  // Parent breadcrumb + live children, resolved from the registry at
  // render time (the detail body re-renders on activity ticks, so both
  // stay current). Every lookup tolerates eviction: a missing ancestor
  // truncates the breadcrumb with '\u2026', a fully-gone parent falls back to
  // the launch-time parentName captured at registration.
  // 親のパンくずリストと実行中の子は、描画時にレジストリから解決する（詳細本体は活動のタイマーごとに
  // 再描画されるので、どちらも最新に保たれる）。すべての参照は evict（一覧からの削除）を許容する:
  // 祖先が欠けていればパンくずを '…' で切り、親が完全に消えていれば登録時に記録した起動時の
  // parentName にフォールバックする。
  const registry = config.getBackgroundTaskRegistry();
  const parentLine = formatParentBreadcrumb(entry, (id) => registry.get(id));
  // Same active-first / newest-first ordering as the main roster: getAll()
  // is insertion-ordered, so without the sort a parent with more than five
  // children would hide its still-running newest child behind its oldest
  // completed ones.
  // メインの一覧と同じ「アクティブ優先 / 新しい順」の並び: getAll() は挿入順なので、ソートしないと
  // 子が 5 つより多い親では、まだ実行中の最新の子が古い完了済みの子の陰に隠れてしまう。
  const childAgents = registry
    .getAll()
    .filter((task) => task.parentAgentId === entry.agentId)
    .sort(compareActiveThenTerminal);
  const visibleChildAgents = childAgents.slice(0, 5);
  const hiddenChildCount = childAgents.length - visibleChildAgents.length;

  // Registry stores activities newest-last; keep that order so the live
  // row sits at the bottom of the Progress block. Re-cap defensively in
  // case a resume path ever restores an oversized buffer.
  // レジストリは活動を新しいものが末尾になる順で保持している。その順序を保ち、ライブ行が Progress
  // ブロックの一番下に来るようにする。再開（resume）経路が大きすぎるバッファを復元した場合に備え、
  // 防御的に上限（MAX_RECENT_ACTIVITIES）で切り直す。
  const activities = (entry.recentActivities ?? []).slice(
    -MAX_RECENT_ACTIVITIES,
  );
  const blockedReason = entry.resumeBlockedReason;
  const hasError = Boolean(entry.error);
  const hasBlockedReason = Boolean(blockedReason);

  // Prompt: show at most 5 newline-delimited segments, each row truncated
  // to one visual line. Append an ellipsis if the source had more.
  // プロンプト: 改行区切りで最大 5 セグメントまで表示し、各行は見た目上 1 行に切り詰める。
  // 元の文がそれより長ければ省略記号を付ける。
  const promptLines = entry.prompt ? entry.prompt.split('\n') : [];
  const visiblePromptLines = promptLines.slice(0, 5);
  const promptTruncated = promptLines.length > visiblePromptLines.length;
  if (promptTruncated && visiblePromptLines.length > 0) {
    const lastIdx = visiblePromptLines.length - 1;
    visiblePromptLines[lastIdx] =
      `${visiblePromptLines[lastIdx].trimEnd()}\u2026`;
  }

  // The live row (the newest activity) is the whole reason to open this
  // view, so it always renders in full and wraps. The older history rows
  // are one-line context. `MaxSizedBox` clips from the *bottom*, so a full
  // 10-row history would push the live command \u2014 and the Transcript pointer
  // below it \u2014 off a short terminal, inverting what this view is for. Budget
  // the always-valuable sections first, then give what's left to the history,
  // dropping the OLDEST rows first so the live row survives (issue #6569).
  //
  // 日本語
  // ライブ行（最新の活動）こそがこのビューを開く理由なので、常に全文を折り返して表示する。古い履歴の
  // 行は 1 行ずつの文脈情報。`MaxSizedBox` は「下から」切り取るので、10 行の履歴がフルにあると、
  // 低いターミナルではライブのコマンド — とその下の Transcript への案内 — が画面外に押し出され、
  // このビューの目的が逆転してしまう。常に価値のあるセクションの高さを先に確保し、残りを履歴に
  // 割り当て、ライブ行が残るよう「古い」行から先に落とす（issue #6569）。
  // 【補足】手順: 1) 履歴以外の各セクションが使う行数を reservedLines に積算 →
  // 2) historyBudget = maxHeight - reservedLines → 3) 履歴の末尾（新しい方）から historyBudget 行だけ残す。
  const liveActivity =
    activities.length > 0 ? activities[activities.length - 1] : undefined;
  const historyActivities = activities.slice(0, -1);
  const liveFullLabel = liveActivity
    ? sanitizeMultilineForDisplay(
        formatActivityLabel(liveActivity.name, liveActivity.description),
      )
    : '';
  const liveLabel =
    liveFullLabel.length > MAX_LIVE_LABEL_CHARS
      ? `${liveFullLabel.slice(0, MAX_LIVE_LABEL_CHARS)}\u2026`
      : liveFullLabel;
  const wrappedRows = (text: string) =>
    maxWidth > 0
      ? Math.max(1, Math.ceil(getCachedStringWidth(text) / maxWidth))
      : 1;
  // Reserve height for every section that is NOT a history row. Each
  // `<Box />` spacer is one line, each bold header is one line.
  // 履歴の行「以外」のすべてのセクションの高さを確保する。`<Box />` の区切りは 1 行、
  // 太字の見出しも 1 行。
  let reservedLines = 2; // title + subtitle (no leading spacer) （タイトル + サブタイトル。先頭の区切りなし）
  if (parentLine !== undefined) reservedLines += 3; // spacer + header + path （区切り + 見出し + パス）
  if (visibleChildAgents.length > 0) {
    reservedLines +=
      2 + visibleChildAgents.length + (hiddenChildCount > 0 ? 1 : 0);
  }
  if (liveActivity) reservedLines += 2 + wrappedRows(`> ${liveLabel}`);
  if (entry.outputFile) {
    reservedLines += 2 + wrappedRows(`  ${entry.outputFile}`);
  }
  if (visiblePromptLines.length > 0) {
    reservedLines += 2 + visiblePromptLines.length;
  }
  // Terminal-state sections (rare, and mutually exclusive with an active
  // live command); a small fixed reserve keeps the estimate conservative.
  // 終了状態のセクション（まれで、アクティブなライブコマンドとは同時に出ない）。小さな固定値を
  // 確保しておき、見積もりを控えめ（安全側）にする。
  if (hasBlockedReason) reservedLines += 3;
  if (hasError) reservedLines += 3;
  const historyBudget = Math.max(0, maxHeight - reservedLines);
  const shownHistory = historyActivities.slice(
    Math.max(0, historyActivities.length - historyBudget),
  );

  // 【補足】下の JSX 内コメントの訳:
  // (1) liveActivity の前: ライブ行は、ユーザーが「このコマンドは止まっているのか、まだ妥当に動いて
  //     いるのか」を確かめるためにこのビューを開く対象なので、全文を折り返して表示する。上の高さ配分で
  //     古い履歴から先に削ることで、ライブ行と Transcript への案内を画面内に残す。プレフィックスと
  //     ラベルは「1 つの」文字列の子でなければならない。別々のセグメントで渡すと MaxSizedBox の
  //     折り返しレイアウトがプレフィックス末尾の空白を落としてしまう（`> Shell` → `>Shell`）。
  // (2) Transcript の前: `truncate-end` ではなく `wrap="wrap"` にする。実際のトランスクリプトのパスは
  //     約 130 文字あり、コピーしたり `tail -f` したりするためだけに存在するので、切り詰めると
  //     このセクションの存在理由である唯一の文字列を隠してしまう。
  return (
    <MaxSizedBox
      maxHeight={maxHeight}
      maxWidth={maxWidth}
      overflowDirection="bottom"
    >
      <Box>
        <Text bold color={theme.text.accent}>
          {title}
        </Text>
      </Box>
      <Box>
        {presentation && (
          <Text color={presentation.color}>
            {`${presentation.icon} ${statusVerb(entry.status)} \u00B7 `}
          </Text>
        )}
        <Text color={theme.text.secondary}>
          {dimSubtitleParts.join(' \u00B7 ')}
        </Text>
      </Box>

      {parentLine !== undefined && (
        <Fragment>
          <Box />
          <Box>
            <Text bold dimColor>
              {t('Parent')}
            </Text>
          </Box>
          <Box>
            <Text color={theme.text.secondary} wrap="truncate-end">
              {`  ${escapeAnsiCtrlCodes(parentLine)}`}
            </Text>
          </Box>
        </Fragment>
      )}

      {visibleChildAgents.length > 0 && (
        <Fragment>
          <Box />
          <Box>
            <Text bold dimColor>
              {t('Sub-agents')}
              <Text
                color={theme.text.secondary}
              >{` (${childAgents.length})`}</Text>
            </Text>
          </Box>
          {visibleChildAgents.map((child) => (
            <Box key={child.agentId}>
              <Text color={theme.text.secondary} wrap="truncate-end">
                {`  ${statusGlyph(child.status)} ${escapeAnsiCtrlCodes(
                  `${child.subagentType ?? 'agent'} \u2014 ${child.description}`,
                )} \u00B7 ${elapsedFor(child)}`}
              </Text>
            </Box>
          ))}
          {hiddenChildCount > 0 && (
            <Box>
              <Text color={theme.text.secondary}>
                {`  \u2026 ${t('{{count}} more', { count: String(hiddenChildCount) })}`}
              </Text>
            </Box>
          )}
        </Fragment>
      )}

      {activities.length > 0 && (
        <Fragment>
          <Box />
          <Box>
            <Text bold dimColor>
              {t('Progress')}
            </Text>
          </Box>
          {shownHistory.map((a, i) => {
            // ASCII `>` is unambiguously one cell wide in every terminal
            // font, so `> ` (2 cells) aligns with the two-space indent on
            // the history rows. Unicode chevrons rendered with inconsistent
            // width broke alignment in some fonts. History rows stay one
            // line; only the live row below wraps.
            // ASCII の `>` はどのターミナルフォントでも確実に 1 セル幅なので、`> `（2 セル）が履歴行の
            // 2 文字分のインデントと揃う。Unicode の山括弧は幅の描画が一定せず、一部のフォントで揃えが
            // 崩れた。履歴行は 1 行のままで、折り返すのは下のライブ行だけ。
            const prefix = '  ';
            // `sanitizeMultilineForDisplay` (not just `escapeAnsiCtrlCodes`)
            // because bare C0 controls (\r, BS, BEL, DEL) pass through the
            // ANSI-sequence escape and could still corrupt the row.
            // `escapeAnsiCtrlCodes` だけでなく `sanitizeMultilineForDisplay` を使う。裸の C0 制御文字
            // （\r, BS, BEL, DEL）は ANSI シーケンスのエスケープを素通りし、行を壊し得るため。
            const fullLabel = sanitizeMultilineForDisplay(
              formatActivityLabel(a.name, a.description),
            );
            const label = truncateToWidth(
              fullLabel,
              Math.max(0, maxWidth - getCachedStringWidth(prefix)),
            );
            return (
              <Box key={`${a.at}-${i}`}>
                <Text color={theme.text.secondary}>
                  {prefix}
                  {label}
                </Text>
              </Box>
            );
          })}
          {liveActivity && (
            // The live row is the one the user opens this view to inspect
            // ("is this command stuck or still reasonable?"), so it renders
            // in full and wraps; the height budget above keeps it and the
            // Transcript pointer on-screen by trimming older history first.
            // Prefix and label must be ONE string child: MaxSizedBox's wrap
            // layout drops the prefix's trailing space when they arrive as
            // separate segments (`> Shell` → `>Shell`).
            <Box key="live">
              <Text color={theme.text.primary}>{`> ${liveLabel}`}</Text>
            </Box>
          )}
        </Fragment>
      )}

      {entry.outputFile && (
        <Fragment>
          <Box />
          <Box>
            <Text bold dimColor>
              {t('Transcript')}
            </Text>
          </Box>
          <Box>
            {/* `wrap="wrap"`, not `truncate-end`: a real transcript path is
                ~130 chars and only exists to be copied / `tail -f`'d, so
                truncating it withholds the one string the section is for. */}
            <Text color={theme.text.secondary} wrap="wrap">
              {`  ${escapeAnsiCtrlCodes(entry.outputFile)}`}
            </Text>
          </Box>
        </Fragment>
      )}

      {visiblePromptLines.length > 0 && (
        <Fragment>
          <Box />
          <Box>
            <Text bold dimColor>
              {t('Prompt')}
            </Text>
          </Box>
          {visiblePromptLines.map((line, i) => (
            <Box key={`prompt-${i}`}>
              <Text wrap="truncate-end">
                {escapeAnsiCtrlCodes(line) || ' '}
              </Text>
            </Box>
          ))}
        </Fragment>
      )}

      {hasBlockedReason && (
        <Fragment>
          <Box />
          <Box>
            <Text bold color={theme.status.error}>
              {t('Resume blocked')}
            </Text>
          </Box>
          <Box>
            <Text color={theme.status.error} wrap="wrap">
              {blockedReason}
            </Text>
          </Box>
        </Fragment>
      )}

      {hasError && (
        <Fragment>
          <Box />
          <Box>
            <Text bold color={theme.status.error}>
              {t('Error')}
            </Text>
          </Box>
          <Box>
            <Text color={theme.status.error} wrap="wrap">
              {entry.error}
            </Text>
          </Box>
        </Fragment>
      )}
    </MaxSizedBox>
  );
};

// 【補足】バックグラウンドシェルの詳細本体（コマンド、pid、終了コード、作業ディレクトリ、出力ファイル、エラー）。
// `import('...').ShellTask` はインライン import 型で、ファイル先頭に import を書かずに型だけ参照する構文。
const ShellDetailBody: React.FC<{
  entry: import('@qwen-code/qwen-code-core').ShellTask;
  maxHeight: number;
  maxWidth: number;
}> = ({ entry, maxHeight, maxWidth }) => {
  const title = `${t('Shell')} \u203A ${entry.command}`;

  const presentation = statusPresentation(entry.status);
  const dimSubtitleParts: string[] = [elapsedFor(entry)];
  if (entry.pid !== undefined) {
    dimSubtitleParts.push(t('pid {{pid}}', { pid: String(entry.pid) }));
  }
  if (entry.status === 'completed' && entry.exitCode !== undefined) {
    dimSubtitleParts.push(
      t('exit {{exitCode}}', { exitCode: String(entry.exitCode) }),
    );
  }

  const hasError = entry.status === 'failed' && Boolean(entry.error);

  return (
    <MaxSizedBox
      maxHeight={maxHeight}
      maxWidth={maxWidth}
      overflowDirection="bottom"
    >
      <Box>
        <Text bold color={theme.text.accent}>
          {title}
        </Text>
      </Box>
      <Box>
        {presentation && (
          <Text color={presentation.color}>
            {`${presentation.icon} ${statusVerb(entry.status)} \u00B7 `}
          </Text>
        )}
        <Text color={theme.text.secondary}>
          {dimSubtitleParts.join(' \u00B7 ')}
        </Text>
      </Box>

      <Box />
      <Box>
        <Text bold dimColor>
          {t('Working dir')}
        </Text>
      </Box>
      <Box>
        <Text wrap="truncate-end">{entry.cwd}</Text>
      </Box>

      <Box />
      <Box>
        <Text bold dimColor>
          {t('Output file')}
        </Text>
      </Box>
      <Box>
        <Text wrap="truncate-end">{entry.outputFile}</Text>
      </Box>

      {hasError && (
        <Fragment>
          <Box />
          <Box>
            <Text bold color={theme.status.error}>
              {t('Error')}
            </Text>
          </Box>
          <Box>
            <Text color={theme.status.error} wrap="wrap">
              {entry.error}
            </Text>
          </Box>
        </Fragment>
      )}
    </MaxSizedBox>
  );
};

// 【補足】モニター（コマンドの出力を監視してイベントとして通知するタスク）の詳細本体。
// イベント数・取りこぼした行数（dropped）・終了コード・停止理由を表示する。
const MonitorDetailBody: React.FC<{
  entry: MonitorTask;
  maxHeight: number;
  maxWidth: number;
}> = ({ entry, maxHeight, maxWidth }) => {
  const title = `${t('Monitor')} › ${entry.description}`;

  const presentation = statusPresentation(entry.status);
  const dimSubtitleParts: string[] = [elapsedFor(entry)];
  if (entry.pid !== undefined) {
    dimSubtitleParts.push(t('pid {{pid}}', { pid: String(entry.pid) }));
  }
  dimSubtitleParts.push(formatEventCount(entry.eventCount));
  if (entry.droppedLines > 0) {
    dimSubtitleParts.push(
      t('{{count}} dropped', { count: String(entry.droppedLines) }),
    );
  }
  if (entry.exitCode !== undefined) {
    dimSubtitleParts.push(
      t('exit {{exitCode}}', { exitCode: String(entry.exitCode) }),
    );
  }

  // `entry.error` is set on `failed` (spawn error) and on `completed`
  // when the monitor was auto-stopped (max events / idle timeout). Worth
  // surfacing whenever it exists, regardless of terminal status.
  // `entry.error` は `failed`（起動エラー）のときと、モニターが自動停止した（最大イベント数 /
  // アイドルタイムアウト）`completed` のときに設定される。終了状態に関係なく、存在すれば表示する価値がある。
  // 【補足】failed なら赤（Error）、それ以外は黄色の「Stopped because」見出しで表示する。
  const hasError = Boolean(entry.error);
  const errorIsFailure = entry.status === 'failed';
  const errorColor = errorIsFailure ? theme.status.error : theme.status.warning;

  return (
    <MaxSizedBox
      maxHeight={maxHeight}
      maxWidth={maxWidth}
      overflowDirection="bottom"
    >
      <Box>
        <Text bold color={theme.text.accent}>
          {title}
        </Text>
      </Box>
      <Box>
        {presentation && (
          <Text color={presentation.color}>
            {`${presentation.icon} ${statusVerb(entry.status)} · `}
          </Text>
        )}
        <Text color={theme.text.secondary}>{dimSubtitleParts.join(' · ')}</Text>
      </Box>

      <Box />
      <Box>
        <Text bold dimColor>
          {t('Command')}
        </Text>
      </Box>
      <Box>
        <Text wrap="truncate-end">{entry.command}</Text>
      </Box>

      {hasError && (
        <Fragment>
          <Box />
          <Box>
            <Text bold color={errorColor}>
              {errorIsFailure ? t('Error') : t('Stopped because')}
            </Text>
          </Box>
          <Box>
            <Text color={errorColor} wrap="wrap">
              {entry.error}
            </Text>
          </Box>
        </Fragment>
      )}
    </MaxSizedBox>
  );
};

// ─── Workflow detail body ──────────────────────────────────
//
// Shows the workflow's declared meta (name + description + whenToUse),
// the phase tree with truncation, per-phase dispatch counts, and the
// log tail. Phase tree is capped at MAX_VISIBLE_PHASES with a "+N more
// above" header so deeply nested fan-outs don't blow the dialog body.
// Logs are the most recent tail; the registry caps at 100 lines but
// the body further truncates to fit the available height.
//
// 日本語
// ─── ワークフローの詳細本体 ───
// ワークフローが宣言したメタ情報（name + description + whenToUse）、切り詰め付きのフェーズツリー、
// フェーズごとのディスパッチ数、ログの末尾を表示する。フェーズツリーは MAX_VISIBLE_PHASES 件で
// 打ち切り「+N more above」の見出しを付けるので、深くネストした fan-out（並列展開）でもダイアログ本体が
// 破綻しない。ログは最新の末尾部分。レジストリは 100 行で上限を設けているが、本体はさらに利用可能な
// 高さに合わせて切り詰める。

const MAX_VISIBLE_PHASES = 20;
const MAX_VISIBLE_LOG_LINES = 10;

const WorkflowDetailBody: React.FC<{
  entry: WorkflowTask;
  maxHeight: number;
  maxWidth: number;
}> = ({ entry, maxHeight, maxWidth }) => {
  const title = `${t('Workflow')} › ${entry.meta?.name ?? entry.runId}`;
  const presentation = statusPresentation(entry.status);
  const dimSubtitleParts: string[] = [elapsedFor(entry)];
  if (entry.agentsDispatched > 0) {
    dimSubtitleParts.push(
      `${entry.agentsCompleted}/${entry.agentsDispatched} ${t('agents')}`,
    );
  }
  dimSubtitleParts.push(
    `${entry.phases.length} ${entry.phases.length === 1 ? t('phase') : t('phases')}`,
  );
  // P5: surface the per-run token usage when there's anything to report
  // (cap set OR tokens spent). Skipped when both are absent so legacy
  // / test runs don't show a noisy `0 tokens` chip.
  // P5 R1 (#7): apply `formatTokenCount` for consistency with
  // `statusLinePresets` and other token-bearing UI surfaces.
  // P5: 報告すべきもの（上限が設定されている、またはトークンを消費した）があれば、実行ごとの
  // トークン使用量を表示する。どちらも無い場合は省略し、旧来の実行やテスト実行で `0 tokens` という
  // 邪魔な表示が出ないようにする。
  // P5 R1 (#7): `statusLinePresets` など他のトークン数を表示する UI と揃えるため `formatTokenCount` を使う。
  if (entry.tokensSpent > 0 || entry.tokenBudgetTotal !== null) {
    dimSubtitleParts.push(
      entry.tokenBudgetTotal !== null
        ? `${formatTokenCount(entry.tokensSpent)}/${formatTokenCount(entry.tokenBudgetTotal)} ${t('tokens')}`
        : `${formatTokenCount(entry.tokensSpent)} ${t('tokens')}`,
    );
  }

  // Phase tree: collapse the head when over the visible cap, keeping
  // the most recent N entries (the user almost always wants to see the
  // current state, not the launch sequence).
  // フェーズツリー: 表示上限を超えたら先頭側をまとめて省略し、最新の N 件を残す（ユーザーが見たいのは
  // ほぼ常に起動時の流れではなく現在の状態なので）。
  const phaseOverflow = Math.max(0, entry.phases.length - MAX_VISIBLE_PHASES);
  const visiblePhases = entry.phases.slice(-MAX_VISIBLE_PHASES);

  // Log tail: similar truncation logic; show "+N more above" header if
  // the registry has more than the visible window.
  // ログの末尾: 同様の切り詰め。レジストリに表示ウィンドウより多くの行があれば
  // 「+N more above」の見出しを表示する。
  const logOverflow = Math.max(
    0,
    entry.recentLogs.length - MAX_VISIBLE_LOG_LINES,
  );
  const visibleLogs = entry.recentLogs.slice(-MAX_VISIBLE_LOG_LINES);

  const hasError = Boolean(entry.error);

  // 【補足】下の JSX 内コメント（(no phase) 行の前）の訳: P5 R1 (#6): null を番兵（sentinel）とする
  // 集計を表示する — 最初の `phase()` 呼び出しより「前」に消費したトークンは `null` キーに蓄積される。
  // この行が無いと、フェーズ開始前の消費量がすべて UI から隠れてしまう。
  // 【補足】perPhaseTokens は Map<string | null, number>。Java の HashMap と同様に null をキーにできる。
  return (
    <MaxSizedBox
      maxHeight={maxHeight}
      maxWidth={maxWidth}
      overflowDirection="bottom"
    >
      <Box>
        <Text bold color={theme.text.accent}>
          {title}
        </Text>
      </Box>
      <Box>
        {presentation && (
          <Text color={presentation.color}>
            {`${presentation.icon} ${statusVerb(entry.status)} · `}
          </Text>
        )}
        <Text color={theme.text.secondary}>{dimSubtitleParts.join(' · ')}</Text>
      </Box>

      {entry.meta?.description && (
        <Fragment>
          <Box />
          <Box>
            <Text wrap="wrap">{entry.meta.description}</Text>
          </Box>
        </Fragment>
      )}

      {(entry.status === 'pausing' || entry.status === 'paused') && (
        <Fragment>
          <Box />
          <Box>
            <Text color={theme.status.warning}>
              {entry.status === 'pausing'
                ? t(
                    'Pause is cooperative; in-flight work may finish before the workflow is paused. An agent call waiting on a tool approval keeps the run in this state and still counts against the active-time limit until the approval is answered.',
                  )
                : t(
                    'Paused: no new agents will start; script code between agent calls keeps running. Press p to resume. /clear, /branch, and switching sessions cancel paused runs.',
                  )}
            </Text>
          </Box>
        </Fragment>
      )}

      {entry.sizeWarning && (
        <Fragment>
          <Box />
          <Box>
            <Text color={theme.status.warning} wrap="wrap">
              {`⚠ ${
                entry.sizeWarning.axis === 'agents'
                  ? t(
                      'Large workflow: {{agents}} agents scheduled (warning threshold {{cap}}).',
                      {
                        agents: String(entry.sizeWarning.scheduledAgents),
                        cap: String(entry.sizeWarning.agentCap),
                      },
                    )
                  : t(
                      'Large workflow: ~{{tokens}} output tokens projected (warning threshold {{cap}}).',
                      {
                        tokens: formatTokenCount(
                          entry.sizeWarning.projectedTokens,
                        ),
                        cap: formatTokenCount(entry.sizeWarning.tokenCap),
                      },
                    )
              }`}
            </Text>
          </Box>
        </Fragment>
      )}

      <Box />
      <Box>
        <Text bold dimColor>
          {t('Phases')}
        </Text>
      </Box>
      {entry.phases.length === 0 ? (
        <Box>
          <Text dimColor>{t('(no phase recorded yet)')}</Text>
        </Box>
      ) : (
        <Fragment>
          {phaseOverflow > 0 && (
            <Box>
              <Text dimColor>{`+${phaseOverflow} ${t('more above')}`}</Text>
            </Box>
          )}
          {visiblePhases.map((phaseTitle, i) => {
            const isCurrent =
              isActiveWorkflowStatus(entry.status) &&
              i === visiblePhases.length - 1 &&
              entry.currentPhase === phaseTitle;
            const marker = isCurrent ? '▸' : '·';
            // P5: per-phase token tally appended to the phase row.
            // Skipped when no tokens attributed yet so empty phases
            // (early register, schema-mode-pending) don't render a
            // misleading `· 0` chip.
            // P5 R1 (#7): apply `formatTokenCount` for consistency.
            // P5: フェーズの行の末尾に、フェーズごとのトークン集計を付ける。まだトークンが割り当て
            // られていなければ省略し、空のフェーズ（登録直後、スキーマモード待ち）が誤解を招く
            // `· 0` の表示を出さないようにする。
            // P5 R1 (#7): 一貫性のため `formatTokenCount` を使う。
            const phaseTokens = entry.perPhaseTokens.get(phaseTitle) ?? 0;
            const tokenChip =
              phaseTokens > 0 ? ` · ${formatTokenCount(phaseTokens)}t` : '';
            return (
              <Box key={`${phaseTitle}-${i}`}>
                <Text color={isCurrent ? theme.status.success : undefined}>
                  {`  ${marker} ${phaseTitle}${tokenChip}`}
                </Text>
              </Box>
            );
          })}
          {/* P5 R1 (#6): surface null-sentinel attribution — tokens
              spent BEFORE the first `phase()` call accumulate under the
              `null` key. Without this row the entire pre-phase spend is
              hidden in the UI. */}
          {(entry.perPhaseTokens.get(null) ?? 0) > 0 && (
            <Box>
              <Text dimColor>
                {`  · ${t('(no phase)')} · ${formatTokenCount(
                  entry.perPhaseTokens.get(null) ?? 0,
                )}t`}
              </Text>
            </Box>
          )}
        </Fragment>
      )}

      {entry.recentLogs.length > 0 && (
        <Fragment>
          <Box />
          <Box>
            <Text bold dimColor>
              {t('Logs')}
            </Text>
          </Box>
          {logOverflow > 0 && (
            <Box>
              <Text dimColor>{`+${logOverflow} ${t('more above')}`}</Text>
            </Box>
          )}
          {visibleLogs.map((line, i) => (
            <Box key={`log-${i}`}>
              <Text wrap="truncate-end" dimColor>
                {line}
              </Text>
            </Box>
          ))}
        </Fragment>
      )}

      {hasError && (
        <Fragment>
          <Box />
          <Box>
            <Text bold color={theme.status.error}>
              {t('Error')}
            </Text>
          </Box>
          <Box>
            <Text color={theme.status.error} wrap="wrap">
              {entry.error}
            </Text>
          </Box>
        </Fragment>
      )}
    </MaxSizedBox>
  );
};

// ─── Dialog shell ──────────────────────────────────────────
// ─── ダイアログの外枠（状態管理・キー処理・モード切り替え） ───

// 【補足】DialogManager.tsx から渡される、ダイアログが使える端末の高さと幅。
interface BackgroundTasksDialogProps {
  availableTerminalHeight: number;
  terminalWidth: number;
}

// 【補足】ダイアログ本体のコンポーネント。主な処理:
//   1. Context から一覧・選択位置・モード（list / detail / detail-from-panel）と操作関数を取得
//   2. 端末サイズから一覧・詳細それぞれの表示可能行数を計算
//   3. 選択中エントリをレジストリから読み直し（activityTick / 1 秒タイマーで更新）
//   4. useKeypress でキー操作（移動・詳細・キャンセル・再開・一時停止・保存など）を処理
//   5. 承認待ちがあれば ToolConfirmationMessage を、保存中なら WorkflowSaveOverlay を表示
export const BackgroundTasksDialog: React.FC<BackgroundTasksDialogProps> = ({
  availableTerminalHeight,
  terminalWidth,
}) => {
  const { entries, selectedIndex, dialogOpen, dialogMode, autoOpened } =
    useBackgroundTaskViewState();
  const isDetailMode =
    dialogMode === 'detail' || dialogMode === 'detail-from-panel';
  const {
    moveSelectionUp,
    moveSelectionDown,
    closeDialog,
    enterDetail,
    exitDetail,
    acknowledgeAutoOpen,
    cancelSelected,
    resumeSelected,
    toggleSelectedWorkflowPause,
    setSelectedIndex,
  } = useBackgroundTaskViewActions();
  const config = useConfig();

  // Progress (up to 10 rows + the wrapped live row), Transcript (3 rows:
  // spacer + label + path) and Prompt (5 rows) are each bounded inside
  // DetailBody, so the body never grows unbounded. DetailBody also budgets
  // this height across those sections so the live row and Transcript survive
  // a short terminal. Pass all available height (minus the dialog chrome) as
  // the MaxSizedBox budget so nothing gets clipped just because the terminal
  // is short. Chrome = border(2) + title(1) + two marginTops(2) + hint(1) = 6
  // rows.
  // 日本語
  // Progress（最大 10 行 + 折り返されるライブ行）、Transcript（3 行: 区切り + ラベル + パス）、
  // Prompt（5 行）はそれぞれ DetailBody 内で上限があるので、本体が際限なく大きくなることはない。
  // DetailBody はさらにこの高さをそれらのセクションに配分し、低いターミナルでもライブ行と Transcript
  // が残るようにしている。ターミナルが低いというだけで何かが切り取られないよう、利用可能な高さすべて
  // （ダイアログの枠部分を除く）を MaxSizedBox の高さとして渡す。枠部分 = 枠線(2) + タイトル(1) +
  // marginTop 2 つ(2) + ヒント(1) = 6 行。
  const detailContentHeight = Math.max(10, availableTerminalHeight - 6);
  // Rounded border + paddingX=1 on the outer Box ≈ 4 horizontal cells.
  // 角丸の枠線 + 外側 Box の paddingX=1 で、横方向に約 4 セル使う。
  const detailContentWidth = Math.max(10, terminalWidth - 4);

  // List mode row budget: terminal height minus chrome (border 2 + title 1
  // + two marginTops 2 + hint 1) and list header ("N active agents" 1 +
  // marginTop 1 + "Background tasks (N)" 1) = 10.
  // 一覧モードの行数: ターミナルの高さから、枠部分（枠線 2 + タイトル 1 + marginTop 2 つで 2 +
  // ヒント 1）と一覧の見出し（「N active agents」1 + marginTop 1 + 「Background tasks (N)」1）の
  // 計 10 行を引いたもの。
  const listMaxRows = Math.max(3, availableTerminalHeight - 10);

  // Activity tick — bumped whenever the watched agent emits an activity
  // update, *and* used as a useMemo dep below to refresh the live agent
  // entry from the registry. The snapshot in useBackgroundTaskView
  // intentionally only refreshes on `statusChange` (so the footer pill
  // and AppContainer stay quiet during heavy tool traffic), but the
  // detail body must see fresh `recentActivities` / `stats` between
  // those transitions — so we re-read from the registry here.
  // 活動カウンタ — 監視中のエージェントが活動の更新を発行するたびに増やし、*かつ* 下の useMemo の
  // 依存として使い、ライブのエージェントエントリをレジストリから取得し直す。useBackgroundTaskView の
  // スナップショットは意図的に `statusChange` のときしか更新されない（ツール呼び出しが多い間、フッターの
  // pill や AppContainer を静かに保つため）が、詳細本体はその遷移の合間にも最新の `recentActivities` /
  // `stats` を見る必要がある — だからここでレジストリから読み直す。
  const [activityTick, setActivityTick] = useState(0);

  // Two-step cancel for foreground entries: cancelling one ends the
  // parent's current turn with a partial result for that subagent —
  // a much heavier consequence than cancelling a background async task.
  // `pendingCancelEntryId` records the entry that has been armed for
  // cancellation; the next `x` press confirms. Esc resets.
  // フォアグラウンドのエントリは 2 段階でキャンセルする: キャンセルすると、そのサブエージェントについては
  // 途中結果のまま親の現在のターンが終わる — バックグラウンドの非同期タスクをキャンセルするより
  // ずっと重い結果になる。`pendingCancelEntryId` はキャンセル待ち状態（armed）にしたエントリを記録し、
  // 次の `x` で確定する。Esc でリセットする。
  const [pendingCancelEntryId, setPendingCancelEntryId] = useState<
    string | null
  >(null);

  // P7b-A3: when true, the workflow save overlay owns the keyboard (the main
  // dialog handler yields). Reset whenever we leave detail mode so an armed
  // save can't bleed into the list view.
  // P7b-A3: true の間はワークフロー保存オーバーレイがキーボードを専有する（メインのダイアログの
  // ハンドラは譲る）。詳細モードを抜けるたびにリセットし、保存状態が一覧ビューに漏れないようにする。
  const [saveActive, setSaveActive] = useState(false);
  useEffect(() => {
    if (!isDetailMode) setSaveActive(false);
  }, [isDetailMode]);

  // A rejected cooperative pause/resume (the registry returns false when the
  // run's state raced away mid-request) flashes a short footer note instead
  // of being swallowed, matching the explicit error /workflows p reports.
  // The flash is keyed to the entry that produced it (moving the selection
  // away hides it); each rejection sets a fresh object, so the effect's
  // timer re-arms on a repeat rejection, and an accepted retry clears it.
  // 協調的な一時停止/再開（cooperative pause/resume）が拒否された場合（要求の途中で実行の状態が
  // 競合して変わると、レジストリは false を返す）、黙って握りつぶさずフッターに短い注記を一瞬表示する。
  // /workflows の p が明示的なエラーを報告するのと同じ扱い。この表示は発生元のエントリに紐づき
  // （選択を移すと隠れる）、拒否のたびに新しいオブジェクトを設定するので、拒否が繰り返されると
  // effect のタイマー（3 秒）が張り直され、再試行が受け付けられれば消える。
  const [pauseRejected, setPauseRejected] = useState<{
    entryKey: string;
  } | null>(null);
  useEffect(() => {
    if (!pauseRejected) return;
    const timer = setTimeout(() => setPauseRejected(null), 3000);
    return () => clearTimeout(timer);
  }, [pauseRejected]);

  const toggleWorkflowPauseWithFeedback = useCallback(() => {
    const target = entries[selectedIndex];
    const verdict = toggleSelectedWorkflowPause();
    if (verdict === false && target) {
      setPauseRejected({ entryKey: entryId(target) });
    } else if (verdict === true) {
      setPauseRejected(null);
    }
  }, [entries, selectedIndex, toggleSelectedWorkflowPause]);

  const selectedEntry = useMemo(() => {
    const fromSnapshot = entries[selectedIndex] ?? null;
    if (!fromSnapshot) return fromSnapshot;
    // Re-read the entry from the registry on each activityTick so
    // detail-body fields the registry mutates between status transitions
    // are fresh. The snapshot in useBackgroundTaskView only refreshes on
    // statusChange (so the pill / AppContainer don't churn under heavy
    // tool / event traffic), so for the detail view we have to re-resolve
    // explicitly:
    //   - agent: `recentActivities` is reassigned by `appendActivity`,
    //     which fires `activityChange` (subscribed below).
    //   - monitor: `eventCount` / `droppedLines` are mutated by
    //     `emitEvent`, which intentionally does NOT fire `statusChange`
    //     to avoid per-event refresh churn. The 1s wall-clock tick below
    //     drives the recompute instead.
    // Shells don't mutate detail-visible fields between statusChange
    // events, so the snapshot stays correct for them.
    //
    // 日本語
    // activityTick のたびにエントリをレジストリから読み直し、ステータス遷移の合間にレジストリが
    // 書き換える詳細本体のフィールドを最新にする。useBackgroundTaskView のスナップショットは
    // statusChange のときしか更新されない（ツールやイベントが多いときに pill / AppContainer が
    // 無駄に更新されないように）ので、詳細ビューでは明示的に解決し直す必要がある:
    //   - agent: `recentActivities` は `appendActivity` が再代入し、`activityChange` を発火する
    //     （下で購読している）。
    //   - monitor: `eventCount` / `droppedLines` は `emitEvent` が書き換えるが、イベントごとの更新を
    //     避けるため意図的に `statusChange` を発火しない。代わりに下の 1 秒ごとの実時間タイマーが再計算を駆動する。
    // shell はステータス変化の合間に詳細で見えるフィールドを書き換えないので、スナップショットのままで正しい。
    if (fromSnapshot.kind === 'agent') {
      const live = config.getBackgroundTaskRegistry().get(fromSnapshot.agentId);
      return live ? { ...live, kind: 'agent' as const } : fromSnapshot;
    }
    if (fromSnapshot.kind === 'monitor') {
      const live = config.getMonitorRegistry().get(fromSnapshot.monitorId);
      return live ? { ...live, kind: 'monitor' as const } : fromSnapshot;
    }
    return fromSnapshot;
    // activityTick is a dep on purpose: the registry mutation is invisible
    // to useMemo otherwise and we need to recompute on each activity.
    // activityTick は意図的に依存に入れている: そうしないとレジストリの書き換えは useMemo から
    // 見えず、活動のたびに再計算する必要があるため（本体で使っていないので lint 警告を抑制している）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, selectedIndex, config, activityTick]);

  const selectedEntryId = selectedEntry ? entryId(selectedEntry) : undefined;
  // Activity callback is agent-only — shells don't emit per-tool events.
  // 活動のコールバックはエージェント専用 — shell はツールごとのイベントを発行しない。
  const selectedAgentIdForActivity =
    selectedEntry?.kind === 'agent' ? selectedEntry.agentId : undefined;

  // Permission bubbling: the oldest tool call this background agent has
  // parked awaiting user approval. `selectedEntry` is re-read from the
  // registry above (and useBackgroundTaskView refreshes `entries` on the
  // registry's approval-change callback), so `pendingApprovals` is current.
  // When present in detail mode, the dialog renders the shared
  // ToolConfirmationMessage and yields keyboard focus to it.
  // 権限確認の伝播（permission bubbling）: このバックグラウンドエージェントがユーザー承認待ちで保留している
  // ツール呼び出しのうち最も古いもの。`selectedEntry` は上でレジストリから読み直しており
  // （useBackgroundTaskView もレジストリの承認変更コールバックで `entries` を更新する）、`pendingApprovals`
  // は最新。詳細モードで承認待ちがある場合、ダイアログは共通の ToolConfirmationMessage を描画し、
  // キーボードフォーカスをそちらに譲る。
  // 【補足】型はエージェント版とワークフロー版のユニオン型。kind フィールドでどちらかを判別する。
  const selectedApproval:
    | { kind: 'agent'; approval: BackgroundApproval; ownerId: string }
    | { kind: 'workflow'; approval: WorkflowApproval; ownerId: string }
    | undefined =
    selectedEntry?.kind === 'agent' && selectedEntry.pendingApprovals?.[0]
      ? {
          kind: 'agent',
          approval: selectedEntry.pendingApprovals[0],
          ownerId: selectedEntry.agentId,
        }
      : selectedEntry?.kind === 'workflow' && selectedEntry.pendingApprovals[0]
        ? {
            kind: 'workflow',
            approval: selectedEntry.pendingApprovals[0],
            ownerId: selectedEntry.runId,
          }
        : undefined;
  const approvalActive = isDetailMode && Boolean(selectedApproval);
  const approvalUsesQuestionDialog =
    selectedApproval?.approval.confirmationDetails.type === 'ask_user_question';

  // Reconstruct the full confirmation details (the parked approval omits
  // the runtime-owned `onConfirm`) and route the user's outcome back
  // through the registry, which invokes the parked call's `respond` to
  // resume the parked tool call.
  // 完全な確認情報を組み立て直し（保留中の承認には、ランタイムが所有する `onConfirm` が含まれていない）、
  // ユーザーの回答をレジストリ経由で戻す。レジストリは保留中の呼び出しの `respond` を呼び出し、
  // 保留していたツール呼び出しを再開させる。
  // 【補足】hideAlwaysAllow: true で「常に許可」の選択肢を隠す。onConfirm は kind に応じて
  // BackgroundTaskRegistry か WorkflowRunRegistry の resolvePendingApproval() に振り分ける。
  const approvalConfirmationDetails: ToolCallConfirmationDetails | undefined =
    selectedApproval
      ? // The spread restores every field except `onConfirm`; the cast is
        // needed because TS can't prove the discriminated-union shape across
        // an object spread.
        // スプレッドで `onConfirm` 以外の全フィールドを復元する。オブジェクトのスプレッドをまたいで
        // 判別可能なユニオン型の形を TS が証明できないため、キャスト（as）が必要。
        ({
          ...selectedApproval.approval.confirmationDetails,
          hideAlwaysAllow: true,
          onConfirm: async (
            outcome: Parameters<ToolCallConfirmationDetails['onConfirm']>[0],
            payload?: Parameters<ToolCallConfirmationDetails['onConfirm']>[1],
          ) => {
            if (selectedApproval.kind === 'agent') {
              await config
                .getBackgroundTaskRegistry()
                .resolvePendingApproval(
                  selectedApproval.ownerId,
                  selectedApproval.approval.callId,
                  outcome,
                  payload,
                  selectedApproval.approval.subagentId,
                );
              return;
            }
            await config
              .getWorkflowRunRegistry()
              .resolvePendingApproval(
                selectedApproval.ownerId,
                selectedApproval.approval.approvalId,
                outcome,
                payload,
              );
          },
        } as ToolCallConfirmationDetails)
      : undefined;
  // 【補足】詳細モードでエージェントを表示している間だけ、レジストリに活動変更コールバックを登録する。
  // 対象エージェントの活動が来たら activityTick を増やし、上の useMemo で selectedEntry を読み直させる。
  // クリーンアップで登録を解除する（コールバックは 1 つだけ保持される set 方式なので上書きされる点に注意）。
  useEffect(() => {
    if (!dialogOpen || !isDetailMode || !selectedAgentIdForActivity) return;
    const registry = config.getBackgroundTaskRegistry();
    const onActivity = (entry: AgentTask) => {
      if (entry.agentId !== selectedAgentIdForActivity) return;
      setActivityTick((n) => n + 1);
    };
    registry.setActivityChangeCallback(onActivity);
    return () => registry.setActivityChangeCallback(undefined);
  }, [
    dialogOpen,
    dialogMode,
    isDetailMode,
    config,
    selectedAgentIdForActivity,
  ]);

  // Wall-clock tick for the running agent's duration. Activity callbacks
  // fire when tools run, but duration needs to advance even when the agent
  // is quietly thinking — otherwise the "33s" line freezes between tool uses.
  // 実行中エージェントの経過時間用の実時間タイマー。活動のコールバックはツール実行時に発火するが、
  // エージェントが黙って考えている間も経過時間は進める必要がある。そうしないとツール使用の合間に
  // 「33s」の表示が止まってしまう。
  // 【補足】ワークフローはアクティブ状態（pausing / paused 含む）の間、それ以外は running の間だけ動かす。
  const selectedStatus = selectedEntry?.status;
  const selectedShouldTick =
    selectedEntry?.kind === 'workflow'
      ? isActiveWorkflowStatus(selectedEntry.status)
      : selectedStatus === 'running';
  useEffect(() => {
    if (!dialogOpen || !isDetailMode || !selectedEntryId || !selectedShouldTick)
      return;
    const id = setInterval(() => setActivityTick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [
    dialogOpen,
    dialogMode,
    isDetailMode,
    selectedEntryId,
    selectedShouldTick,
  ]);

  // Auto-fallback to the list view when the selected entry reaches a
  // terminal state while the user is watching it live. We only exit on
  // an active → terminal *transition* — if the user deliberately
  // opened an already-completed entry, they stay on it. The detail
  // view itself renders terminal state fine, so this is a UX choice
  // (return focus to the running roster) rather than a correctness fix.
  // 選択中のエントリを、ユーザーがライブで見ている間に終了状態になったら、自動で一覧ビューに戻る。
  // 抜けるのはアクティブ → 終了という「遷移」のときだけ — ユーザーが意図的に既に完了したエントリを
  // 開いた場合はそのまま留まる。詳細ビュー自体は終了状態も問題なく描画できるので、これは正しさの
  // 修正ではなく UX 上の選択（実行中の一覧にフォーカスを戻す）である。
  // 【補足】initialDetailStatusRef に「詳細を開いたときのエントリ ID とステータス」を覚えておき、
  // 再描画のたびに現在のステータスと比較して遷移を検出する。
  const initialDetailStatusRef = useRef<{
    entryId: string;
    status: EntryStatus;
  } | null>(null);
  useEffect(() => {
    if (!dialogOpen || !isDetailMode) {
      initialDetailStatusRef.current = null;
      return;
    }
    // Defensive fallback: if the viewed entry has somehow gone missing,
    // drop back to the list so we don't sit on a "No entry to show" screen.
    // Hitting this path now is unlikely — terminal entries stay in the
    // registry — but the entry could disappear if the registry is reset.
    // 防御的なフォールバック: 表示中のエントリがなぜか消えた場合は一覧に戻り、「No entry to show」の
    // 画面に留まらないようにする。今このパスに来ることはまず無い — 終了済みエントリはレジストリに
    // 残る — が、レジストリがリセットされればエントリが消えることはあり得る。
    if (!selectedEntryId) {
      initialDetailStatusRef.current = null;
      // Match every key-handler exit: leaving detail must never carry an
      // armed confirm step into list mode (stale footer hint + swallowed
      // first Esc).
      // キーハンドラによるすべての退出と同じにする: 詳細を抜けるとき、キャンセル確認待ちの状態を
      // 一覧モードに持ち込んではならない（古いフッターのヒントが残り、最初の Esc が吸われてしまう）。
      setPendingCancelEntryId(null);
      exitDetail();
      return;
    }
    const seen = initialDetailStatusRef.current;
    if (seen && seen.entryId !== selectedEntryId) {
      // The provider preserves selection by identity across roster updates.
      // Defensively restore the viewed entry if another action changed the
      // selection while detail was open; only exit when the entry is gone.
      // Provider は一覧の更新をまたいで、選択を（インデックスではなく）エントリの同一性で保持する。
      // 詳細を開いている間に別の操作で選択が変わった場合は、防御的に表示中のエントリを選び直し、
      // エントリ自体が消えたときだけ詳細を抜ける。
      const driftedIndex = entries.findIndex(
        (candidate) => entryId(candidate) === seen.entryId,
      );
      if (driftedIndex >= 0) {
        setSelectedIndex(driftedIndex);
        return;
      }
      initialDetailStatusRef.current = null;
      // Match every key-handler exit: leaving detail must never carry an
      // armed confirm step into list mode (stale footer hint + swallowed
      // first Esc).
      // （上と同じ）詳細を抜けるときはキャンセル確認待ちの状態をリセットする。
      setPendingCancelEntryId(null);
      exitDetail();
      return;
    }
    if (!seen) {
      // First render in detail mode for this entry — remember the status we
      // opened with so we can detect a transition away from 'running' later.
      // このエントリを詳細モードで初めて描画した — 開いたときのステータスを覚えておき、後で
      // 'running' からの遷移を検出できるようにする。
      // 【補足】実際の判定は running / pausing / paused のいずれかを「アクティブ」として扱う。
      if (selectedStatus) {
        initialDetailStatusRef.current = {
          entryId: selectedEntryId,
          status: selectedStatus,
        };
      }
      return;
    }
    const seenWasActive =
      seen.status === 'running' ||
      seen.status === 'pausing' ||
      seen.status === 'paused';
    const selectedIsTerminal =
      selectedStatus === 'completed' ||
      selectedStatus === 'failed' ||
      selectedStatus === 'cancelled';
    if (seenWasActive && selectedIsTerminal) {
      setPendingCancelEntryId(null);
      exitDetail();
    }
  }, [
    dialogOpen,
    dialogMode,
    isDetailMode,
    selectedEntryId,
    selectedStatus,
    exitDetail,
    entries,
    setSelectedIndex,
  ]);

  // Encapsulates the cancel flow with the foreground confirm-step.
  // Foreground entries: first `x` arms; second `x` confirms. Background
  // and shell entries: one-shot cancel (no behavior change).
  // フォアグラウンド用の確認ステップを含むキャンセル処理をまとめたもの。
  // フォアグラウンドのエントリ: 1 回目の `x` で確認待ちにし、2 回目の `x` で確定。バックグラウンドと
  // shell のエントリ: 1 回でキャンセル（従来どおりの動作）。
  const handleCancelKey = () => {
    if (!selectedEntry) return;
    // `x` only has a meaning for entries the user can still act on:
    // Active workflows and running tasks → cancel; paused agents → abandon. Terminal
    // statuses (completed/failed/cancelled) ignore the keypress so a
    // foreground entry that just settled can't display the misleading
    // "x again to confirm stop" line during the brief window before it
    // unregisters.
    // `x` が意味を持つのは、ユーザーがまだ操作できるエントリだけ:
    // アクティブなワークフローと実行中のタスク → キャンセル、一時停止中のエージェント → 破棄（abandon）。
    // 終了状態（completed/failed/cancelled）ではキー入力を無視する。そうしないと、終了したばかりの
    // フォアグラウンドのエントリが登録解除されるまでの短い間に、誤解を招く
    // 「x again to confirm stop」の行が表示されてしまう。
    const isCancelable = isStoppableEntry(selectedEntry);
    const isAbandonable =
      selectedEntry.kind === 'agent' && selectedEntry.status === 'paused';
    if (!isCancelable && !isAbandonable) return;
    const entryKey = entryId(selectedEntry);
    // Two-step confirm only when cancelling would end the USER's turn —
    // the same chain-aware verdict as the `[blocking]` row prefix. A
    // foreground child awaited by a *background* parent unblocks that
    // parent, not the user, so it cancels on the first press like any
    // background entry.
    // 2 段階の確認は、キャンセルすると「ユーザーの」ターンが終わる場合だけ行う — `[blocking]` 行
    // プレフィックスと同じ、チェーンを考慮した判定。*バックグラウンド* の親に待たれているフォアグラウンドの
    // 子は、ユーザーではなくその親のブロックを解除するだけなので、他のバックグラウンドのエントリと同様に
    // 1 回目の押下でキャンセルされる。
    const isUserBlockingAgent =
      selectedEntry.kind === 'agent' &&
      computeUserBlockingIds(entries).has(selectedEntry.agentId);
    if (isUserBlockingAgent && pendingCancelEntryId !== entryKey) {
      setPendingCancelEntryId(entryKey);
      return;
    }
    setPendingCancelEntryId(null);
    cancelSelected();
  };

  useKeypress(
    (key) => {
      if (!dialogOpen) return;
      // P7b-A3: the save overlay owns the keyboard while open — yield every
      // key to it (its own `useKeypress` handles name input / scope / save).
      // P7b-A3: 保存オーバーレイが開いている間はそちらがキーボードを専有する — すべてのキーを譲る
      // （オーバーレイ自身の `useKeypress` が名前入力 / スコープ / 保存を処理する）。
      if (saveActive) return;
      // While a parked approval is shown, the embedded ToolConfirmationMessage
      // owns the selection keys (↑/↓/numbers/Enter, Esc = deny this call).
      // Keep two escape hatches for compact approvals that don't have their
      // own free-text or tab-navigation UI:
      //   ← : back to the list (the approval stays parked; the pill keeps
      //       its "needs approval" marker)
      //   x : stop the agent entirely (also auto-rejects its parked calls)
      // Everything else yields so the dialog's own Enter/Esc handlers don't
      // double-fire against the confirmation's.
      // 保留中の承認を表示している間は、埋め込まれた ToolConfirmationMessage が選択用のキー
      // （↑/↓/数字/Enter、Esc = この呼び出しを拒否）を専有する。自由入力やタブ移動の UI を持たない
      // コンパクトな承認のために、2 つの逃げ道を残す:
      //   ← : 一覧に戻る（承認は保留されたまま。pill の「needs approval」マーカーも残る）
      //   x : エージェント自体を停止する（保留中の呼び出しも自動的に拒否される）
      // それ以外はすべて譲り、ダイアログ自身の Enter/Esc ハンドラが確認画面のものと二重に発火しないようにする。
      // 【補足】ask_user_question 型（質問ダイアログ）の承認では、逃げ道も含めすべてのキーを譲る。
      if (approvalActive && !approvalUsesQuestionDialog) {
        if (key.name === 'left') {
          exitDetail();
          return;
        }
        if (key.sequence === 'x' && !key.ctrl && !key.meta) {
          handleCancelKey();
          return;
        }
        return;
      }
      if (approvalActive && approvalUsesQuestionDialog) {
        return;
      }

      if (dialogMode === 'list') {
        // Only keys prose cannot produce acknowledge the auto-open. The
        // selection matchers also carry bare `k`/`j` and Ctrl+P/Ctrl+N, and
        // ordinary typed letters satisfy them — acknowledging on those let
        // the next letter of the same sentence cancel or pause the run
        // (#16432 R2-1). Bare k/j still move the selection; the disarm
        // simply stays armed until a real arrow key arrives.
        // 自動オープンを了承（acknowledge）扱いにするのは、文章入力では生じないキーだけ。選択用の
        // マッチャーは素の `k`/`j` や Ctrl+P/Ctrl+N も含み、普通に打った文字がそれに一致してしまう —
        // それで了承扱いにすると、同じ文の次の文字で実行がキャンセルや一時停止されてしまった
        // （#16432 R2-1）。素の k/j は引き続き選択を移動するが、本物の矢印キーが来るまで
        // 無効化（disarm）状態はそのまま残る。
        if (key.name === 'up' || key.name === 'down') {
          acknowledgeAutoOpen();
        }
        if (keyMatchers[Command.SELECTION_UP](key)) {
          moveSelectionUp();
          setPendingCancelEntryId(null);
          return;
        }
        if (keyMatchers[Command.SELECTION_DOWN](key)) {
          moveSelectionDown();
          setPendingCancelEntryId(null);
          return;
        }
        // An auto-open lands mid-keystroke and keypress dispatch is a
        // broadcast, so a letter still aimed at the unmounted composer
        // would cancel or pause the run, and Enter would arm the approval.
        // Disarm those keys until a navigation key (above) acknowledges
        // the open; user-initiated opens never carry the tag (#16432).
        // 自動オープンはキー入力の途中で起こり得て、キー入力の配信はブロードキャスト（全購読者に届く）
        // なので、アンマウントされたコンポーザーに向けて打たれた文字が実行をキャンセル/一時停止したり、
        // Enter が承認を確定させたりしかねない。ナビゲーションキー（上記）でオープンが了承されるまで、
        // それらのキーを無効化する。ユーザー自身が開いた場合はこのタグ（autoOpened）が付かない（#16432）。
        if (
          autoOpened &&
          (key.name === 'return' ||
            ((key.sequence === 'x' ||
              key.sequence === 'p' ||
              key.sequence === 'r') &&
              !key.ctrl &&
              !key.meta))
        ) {
          return;
        }
        if (key.name === 'return') {
          if (selectedEntry) enterDetail();
          return;
        }
        if (key.name === 'escape' || key.name === 'left') {
          if (pendingCancelEntryId) {
            // Esc backs out of the confirm step before closing the dialog.
            // Esc は、ダイアログを閉じる前にまずキャンセル確認ステップを取り消す。
            setPendingCancelEntryId(null);
            return;
          }
          closeDialog();
          return;
        }
        if (key.sequence === 'r' && !key.ctrl && !key.meta) {
          void resumeSelected();
          return;
        }
        if (key.sequence === 'p' && !key.ctrl && !key.meta) {
          toggleWorkflowPauseWithFeedback();
          return;
        }
        if (key.sequence === 'x' && !key.ctrl && !key.meta) {
          handleCancelKey();
          return;
        }
        // Note: the "stop all agents" chord (ctrl+x ctrl+k in claw-code)
        // is intentionally deferred. `useKeypress` fires per keystroke,
        // so collapsing the chord to plain ctrl+k makes a destructive
        // action too easy to trigger by mistake. Stop-all will land in
        // a follow-up PR once proper chord handling is in place.
        // 注記: 「全エージェント停止」のコード入力（claw-code では ctrl+x ctrl+k の 2 段キー）は意図的に
        // 先送りしている。`useKeypress` はキー 1 回ごとに発火するので、コードを単純な ctrl+k にまとめると、
        // 破壊的な操作を誤って起動しやすくなりすぎる。全停止は、きちんとしたコード入力処理が整ってから
        // 後続の PR で入る予定。
        return;
      }

      // detail mode
      // P7b-A3: `s` opens the save overlay for a completed workflow run that
      // still carries its script source. Gated to terminal workflow entries
      // so it never collides with a live run's controls.
      // （ここからは詳細モード）
      // P7b-A3: スクリプトのソースを保持している完了済みのワークフロー実行では、`s` で保存オーバーレイを
      // 開く。終了状態のワークフローエントリに限定し、実行中の操作キーと衝突しないようにしている。
      if (
        key.sequence === 's' &&
        !key.ctrl &&
        !key.meta &&
        config &&
        selectedEntry?.kind === 'workflow' &&
        isTerminalWorkflowStatus(selectedEntry.status) &&
        !!selectedEntry.script
      ) {
        setSaveActive(true);
        return;
      }
      if (key.name === 'left') {
        // Reset the foreground confirm-step before leaving detail so the
        // armed state can't carry into list mode and turn a stray `x` into
        // an unintended cancel on the same entry.
        // 詳細を抜ける前にフォアグラウンドの確認ステップをリセットし、確認待ちの状態が一覧モードに
        // 持ち込まれて、うっかり押した `x` が同じエントリの意図しないキャンセルにならないようにする。
        setPendingCancelEntryId(null);
        exitDetail();
        return;
      }
      if (
        key.name === 'escape' ||
        key.name === 'return' ||
        key.name === 'space'
      ) {
        if (pendingCancelEntryId && key.name === 'escape') {
          setPendingCancelEntryId(null);
          return;
        }
        closeDialog();
        return;
      }
      if (key.sequence === 'r' && !key.ctrl && !key.meta) {
        void resumeSelected();
        return;
      }
      if (key.sequence === 'p' && !key.ctrl && !key.meta) {
        toggleWorkflowPauseWithFeedback();
        return;
      }
      if (key.sequence === 'x' && !key.ctrl && !key.meta) {
        handleCancelKey();
        return;
      }
    },
    { isActive: dialogOpen },
  );

  if (!dialogOpen) return null;

  const selectedEntryAllowsResume =
    selectedEntry?.kind === 'agent' &&
    selectedEntry.status === 'paused' &&
    !selectedEntry.resumeBlockedReason;

  // P7b-A3: a completed workflow run that still carries its script source can
  // be saved to `.qwen/workflows/<name>.js` from the detail view.
  // P7b-A3: スクリプトのソースを保持している完了済みのワークフロー実行は、詳細ビューから
  // `.qwen/workflows/<name>.js` に保存できる。
  const workflowSaveTarget =
    config &&
    selectedEntry?.kind === 'workflow' &&
    isTerminalWorkflowStatus(selectedEntry.status) &&
    selectedEntry.script
      ? selectedEntry
      : null;

  // Hint footer — context-sensitive.
  // ヒントのフッター — 状況（承認中 / キャンセル確認中 / 一覧 / 詳細）に応じて内容を変える。
  const selectedEntryKey = selectedEntry ? entryId(selectedEntry) : null;
  const selectedWorkflowPauseHint = workflowPauseHint(selectedEntry);
  const showCancelConfirmHint =
    pendingCancelEntryId !== null && pendingCancelEntryId === selectedEntryKey;
  const hints: string[] = [];
  if (approvalActive) {
    // The embedded ToolConfirmationMessage renders its own selectable
    // options; for free-text question dialogs, yield every key to the
    // embedded dialog so typing and navigation cannot also trigger the
    // background-task dialog's shortcuts.
    // 埋め込まれた ToolConfirmationMessage は自身の選択肢を描画する。自由入力の質問ダイアログでは
    // すべてのキーを埋め込みダイアログに譲り、文字入力や移動がバックグラウンドタスクダイアログの
    // ショートカットを同時に発動させないようにする。
    hints.push(t('Approve or deny the request above'));
    if (!approvalUsesQuestionDialog) {
      hints.push('← back', 'x stop');
    }
  } else if (showCancelConfirmHint) {
    // Force the confirmation step into the hint row so the user sees
    // exactly what the next `x` will do. Phrasing matches the
    // `[blocking]` row prefix \u2014 "blocking turn" reads as "your input
    // is waiting on this", which is what the cancel actually unblocks.
    // 確認ステップをヒント行に必ず表示し、次の `x` が何をするかをユーザーが正確に分かるようにする。
    // 言い回しは `[blocking]` 行プレフィックスに合わせている — 「blocking turn」は「あなたの入力が
    // これを待っている」と読め、それこそがキャンセルで実際に解除されるものである。
    hints.push(
      'x again to confirm stop \u00b7 ends the blocking turn',
      'Esc cancel',
    );
  } else if (dialogMode === 'list') {
    if (autoOpened) {
      // Every destructive list key is swallowed until a navigation key
      // acknowledges the auto-open, so advertising `Enter view` / `x stop`
      // here would document keys that do nothing (#16432 R3-3).
      // ナビゲーションキーで自動オープンが了承されるまで、一覧の破壊的なキーはすべて吸収されるので、
      // ここで `Enter view` / `x stop` を案内すると、何もしないキーを説明することになる（#16432 R3-3）。
      hints.push('\u2191/\u2193 activate');
    } else {
      hints.push('\u2191/\u2193 select', 'Enter view');
      if (selectedEntry && isStoppableEntry(selectedEntry)) {
        hints.push('x stop');
      }
      if (selectedWorkflowPauseHint) hints.push(selectedWorkflowPauseHint);
      if (selectedEntryAllowsResume) hints.push('r resume');
      if (
        selectedEntry?.kind === 'agent' &&
        selectedEntry.status === 'paused'
      ) {
        hints.push('x abandon');
      }
      hints.push('\u2190/Esc close');
    }
  } else {
    hints.push('\u2190 back', 'Esc close');
    if (selectedEntry && isStoppableEntry(selectedEntry)) {
      hints.push('x stop');
    }
    if (selectedWorkflowPauseHint) hints.push(selectedWorkflowPauseHint);
    if (selectedEntryAllowsResume) hints.push('r resume');
    if (selectedEntry?.kind === 'agent' && selectedEntry.status === 'paused') {
      hints.push('x abandon');
    }
    if (workflowSaveTarget) hints.push('s save');
  }

  // 【補足】下の JSX 内コメントの訳:
  // (1) DetailBody の maxHeight の前: 下に承認のバナーを表示するときは、両方が収まるよう詳細本体の
  //     高さを半分にする。いずれにせよ本体は内部で自分の高さに上限を設けている。
  // (2) 「from nested agent」の前: subagentId が設定されるのは、ネストした（NESTED）エージェントから
  //     このエントリへ橋渡しされた承認だけ（AgentTool のネスト承認ブリッジを参照）。実際に待っている
  //     エージェントの名前を示し、どの子孫がブロックされているかをユーザーが分かるようにする。
  // 【補足】一番下は、ワークフロー保存オーバーレイが開いていればそれを、そうでなければ
  // 一時停止/再開の拒否通知（3 秒間）またはヒント行を表示する。
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.border.default}
      marginTop={1}
      paddingX={1}
    >
      {dialogMode === 'list' && (
        <Box paddingX={1}>
          <Text bold color={theme.text.accent}>
            {t('Background tasks')}
          </Text>
        </Box>
      )}
      <Box marginTop={dialogMode === 'list' ? 1 : 0} flexDirection="column">
        {dialogMode === 'list' ? (
          <ListBody
            entries={entries}
            selectedIndex={selectedIndex}
            maxRows={listMaxRows}
          />
        ) : selectedEntry ? (
          <DetailBody
            entry={selectedEntry}
            // Halve the detail body budget when an approval banner is shown
            // below so both fit; the body self-caps internally anyway.
            maxHeight={
              approvalActive
                ? Math.max(6, Math.floor(detailContentHeight / 2))
                : detailContentHeight
            }
            maxWidth={detailContentWidth}
          />
        ) : (
          <Box paddingX={1}>
            <Text color={theme.text.secondary}>{t('No entry to show.')}</Text>
          </Box>
        )}
        {approvalActive && approvalConfirmationDetails && (
          <Box flexDirection="column" marginTop={1} paddingX={1}>
            <Text bold color={theme.status.warning}>
              {selectedApproval?.kind === 'workflow'
                ? `[workflow] ${t('needs approval')}`
                : t('Background agent needs approval')}
            </Text>
            {/* subagentId is set only on approvals bridged from a NESTED
                agent onto this entry (see AgentTool's nested approval
                bridge). Name the actual waiter so the user knows which of
                the descendants is blocked. */}
            {selectedApproval?.kind === 'agent' &&
              selectedApproval.approval.subagentId !== undefined && (
                <Text color={theme.text.secondary}>
                  {t('from nested agent')}:{' '}
                  {selectedApproval.approval.subagentId}
                </Text>
              )}
            <ToolConfirmationMessage
              confirmationDetails={approvalConfirmationDetails}
              config={config}
              isFocused={approvalActive}
              contentWidth={detailContentWidth - 2}
              availableTerminalHeight={Math.max(
                6,
                Math.floor(detailContentHeight / 2),
              )}
              compactMode
            />
          </Box>
        )}
      </Box>
      {saveActive && workflowSaveTarget && config ? (
        <WorkflowSaveOverlay
          script={workflowSaveTarget.script}
          initialName={workflowSaveTarget.meta?.name ?? ''}
          config={config}
          isActive={saveActive}
          onClose={() => setSaveActive(false)}
        />
      ) : (
        <Box marginTop={1} paddingX={1}>
          {pauseRejected && pauseRejected.entryKey === selectedEntryKey ? (
            <Text color={theme.status.warning}>
              {t(
                'Pause/resume was rejected; the workflow state changed. Try again.',
              )}
            </Text>
          ) : (
            <Text color={theme.text.secondary}>{hints.join(' \u00B7 ')}</Text>
          )}
        </Box>
      )}
    </Box>
  );
};
