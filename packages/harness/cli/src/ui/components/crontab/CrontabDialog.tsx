/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * @fileoverview /crontab dialog — interactive TUI for managing scheduled
 * loops, cron jobs, and ScheduleWakeup timers. Renders directly without
 * LLM involvement, similar to /permissions.
 */

import type React from 'react';
import { useState, useCallback, useMemo, useEffect } from 'react';
import { Box, Text, useInput } from 'ink';
import { BaseTabDialog, type TabItem } from '../shared/BaseTabDialog.js';
import {
  RadioButtonSelect,
  type RadioSelectItem,
} from '../shared/RadioButtonSelect.js';
import { useConfig } from '../../contexts/ConfigContext.js';
import { useRegisterKeyboardContext } from '../../contexts/KeyboardContextRegistry.js';
import type { ShortcutHint } from '../../hooks/useContainerKeyboard.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { theme } from '../../semantic-colors.js';
import {
  type CronTask,
  type CronManager,
  readCronTasks,
  nextCronRunMs,
  cronToHuman,
  CONFIG_DIR,
} from '@qwen-code/core';

// ── Types ────────────────────────────────────────────────────────────────────
// ── 型 ────────────────────────────────────────────────────────────────────

type CrontabTab = 'session' | 'persistent' | 'wakeup';

interface CrontabDialogProps {
  onExit: (result?: string) => void;
}

/**
 * The cron manager of the session this dialog is open in.
 *
 * Every read and write in this file goes through it. The dialog used to call
 * module-level functions that named no session, which is fine while one process
 * shows one /crontab and wrong the moment a second session shares the process:
 * the panel would list, edit, claim and delete whichever session's in-memory
 * tasks and wakeup timer happened to be in the shared slot.
 */
// この画面を開いたセッションの cron マネージャーを使い、すべての読み書きをそこに通す。
// 以前のモジュール関数はセッションを指定しないため、1プロセスで2つのセッションを扱うと、共有先に入っていた方のタスクや起動タイマーを一覧表示、編集、取得、削除してしまった。
function useCronManager(): CronManager {
  return useConfig().getCronManager();
}

// ── Helpers ──────────────────────────────────────────────────────────────────
// ── 補助関数 ──────────────────────────────────────────────────────────────────

const SENTINEL_RE =
  /<<(?:loop\.md(?:-dynamic)?|autonomous-loop(?:-dynamic)?)>>[\n]?/g;

/** Strip sentinel markers for display/editing. */
// 表示や編集のために内部の目印を取り除く。
function stripSentinels(str: string): string {
  return str.replace(SENTINEL_RE, '').trim();
}

/** Extract sentinel prefix from a prompt (if any). */
// プロンプトの先頭に内部の目印があれば取り出す。
function extractSentinelPrefix(str: string): string {
  const match = str.match(
    /^(<<(?:loop\.md(?:-dynamic)?|autonomous-loop(?:-dynamic)?)>>[\n]?)/,
  );
  return match ? match[1] : '';
}

function truncate(str: string, max: number): string {
  const cleaned = stripSentinels(str);
  return cleaned.length > max ? cleaned.slice(0, max - 1) + '\u2026' : cleaned;
}

/** Convert human interval (5m, 2h, 30s, 1d) to cron expression. */
// 5m、2h、30s、1d などの間隔指定を cron 式に変換する。
function intervalToCron(interval: string): string | null {
  const match = interval.trim().match(/^(\d+)\s*([smhd])$/);
  if (!match) return null;
  const n = parseInt(match[1], 10);
  const unit = match[2];
  if (n <= 0) return null;
  switch (unit) {
    case 's':
      return `*/${Math.max(1, Math.ceil(n / 60))} * * * *`;
    case 'm':
      return n <= 59 ? `*/${n} * * * *` : `0 */${Math.round(n / 60)} * * *`;
    case 'h':
      return `0 */${n} * * *`;
    case 'd':
      return `0 0 */${n} * *`;
    default:
      return null;
  }
}

function formatTime(ms: number): string {
  return new Date(ms).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatRelative(ms: number): string {
  const diff = ms - Date.now();
  if (diff <= 0) return 'now';
  const secs = Math.round(diff / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m`;
  return `${Math.round(mins / 60)}h ${mins % 60}m`;
}

// ── Component ────────────────────────────────────────────────────────────────
// ── コンポーネント ────────────────────────────────────────────────────────────────

export function CrontabDialog({
  onExit,
}: CrontabDialogProps): React.JSX.Element {
  useRegisterKeyboardContext('Dialog', true);
  const cronManager = useCronManager();

  const [activeTab, setActiveTab] = useState<CrontabTab>('session');
  const [sessionTasks, setSessionTasks] = useState<CronTask[]>([]);
  const [persistentTasks, setPersistentTasks] = useState<CronTask[]>([]);
  const [wakeupTime, setWakeupTime] = useState<number | null>(null);
  const [changes, setChanges] = useState<string[]>([]);
  const [selectedTask, setSelectedTask] = useState<CronTask | undefined>();
  const [viewingWakeup, setViewingWakeup] = useState(false);

  // Load tasks on mount and after mutations
  // 画面の初回表示時とデータを変更した後にタスクを読み込む。
  const refreshTasks = useCallback(async () => {
    const session = cronManager.getSessionTasks();
    const persistent = await readCronTasks();
    const wakeup = cronManager.getPendingWakeupTime();
    setSessionTasks(session);
    setPersistentTasks(persistent);
    setWakeupTime(wakeup);
  }, [cronManager]);

  useEffect(() => {
    void refreshTasks();
  }, [refreshTasks]);

  // Delete a task
  // タスクを削除する。
  const handleDeleteTask = useCallback(
    async (task: CronTask) => {
      await cronManager.removeTasks([task.id]);
      setChanges((prev) => [
        ...prev,
        `Deleted: ${task.id} (${truncate(task.prompt, 40)})`,
      ]);
      setSelectedTask(undefined);
      await refreshTasks();
    },
    [cronManager, refreshTasks],
  );

  // Cancel wakeup
  // 予約した起動を取り消す。
  const handleCancelWakeup = useCallback(() => {
    const cancelled = cronManager.cancelWakeup();
    if (cancelled) {
      setChanges((prev) => [...prev, 'Cancelled pending ScheduleWakeup timer']);
    }
    setWakeupTime(null);
  }, [cronManager]);

  // Close handler
  // 画面を閉じる処理
  const handleClose = useCallback(() => {
    const result =
      changes.length > 0
        ? `Crontab changes:\n${changes.map((c) => `  • ${c}`).join('\n')}`
        : undefined;
    onExit(result);
  }, [changes, onExit]);

  // Tab definitions
  // タブの定義
  const tabs: TabItem[] = useMemo(
    () => [
      { key: 'session', label: `Session (${sessionTasks.length})` },
      { key: 'persistent', label: `Persistent (${persistentTasks.length})` },
      { key: 'wakeup', label: wakeupTime ? 'Wakeup (1)' : 'Wakeup (0)' },
    ],
    [sessionTasks.length, persistentTasks.length, wakeupTime],
  );

  // Keyboard hints
  // キー操作のヒント
  const extraHints: ShortcutHint[] = useMemo(
    () => [
      { label: '↑↓ navigate', order: 10 },
      { label: 'Enter view details', order: 20 },
    ],
    [],
  );

  // Task detail sub-screen
  // タスクの詳細画面
  if (selectedTask) {
    return (
      <TaskDetailView
        task={selectedTask}
        isSessionTask={sessionTasks.some((t) => t.id === selectedTask.id)}
        onDelete={() => void handleDeleteTask(selectedTask)}
        onBack={() => setSelectedTask(undefined)}
        onExpiryChanged={() => {
          setSelectedTask(undefined);
          void refreshTasks();
        }}
      />
    );
  }

  // Wakeup detail sub-screen
  // 予約した起動の詳細画面
  if (viewingWakeup) {
    return (
      <WakeupDetailView
        onCancel={() => {
          handleCancelWakeup();
          setViewingWakeup(false);
        }}
        onBack={() => setViewingWakeup(false)}
      />
    );
  }

  return (
    <BaseTabDialog
      title="Crontab"
      tabs={tabs}
      activeKey={activeTab}
      onTabChange={(key) => setActiveTab(key as CrontabTab)}
      onClose={handleClose}
      isActive={true}
      showSeparator={true}
      showContent={true}
      extraHints={extraHints}
    >
      {activeTab === 'session' && (
        <CrontabTabContent
          tasks={sessionTasks}
          onSelect={setSelectedTask}
          onDelete={handleDeleteTask}
          isSessionTab={true}
          emptyMessage="No session-only tasks. Tasks created without durable:true live here."
        />
      )}
      {activeTab === 'persistent' && (
        <CrontabTabContent
          tasks={persistentTasks}
          onSelect={setSelectedTask}
          onDelete={handleDeleteTask}
          showExpiry={true}
          emptyMessage={`No persistent tasks. Tasks in ${CONFIG_DIR}/scheduled_tasks.json appear here.`}
        />
      )}
      {activeTab === 'wakeup' && (
        <WakeupTabContent
          wakeupTime={wakeupTime}
          onSelect={() => setViewingWakeup(true)}
        />
      )}
    </BaseTabDialog>
  );
}

// ── Sub-components ───────────────────────────────────────────────────────────
// ── 子コンポーネント ───────────────────────────────────────────────────────────

interface CrontabTabContentProps {
  tasks: CronTask[];
  onSelect: (task: CronTask) => void;
  onDelete: (task: CronTask) => void;
  emptyMessage: string;
  showExpiry?: boolean;
  /** True for the Session tab — suppresses ownership tags and grouping. */
  // セッションタブでは真になる。
  // 所有者の表示と所有者別のグループ分けを省く。
  isSessionTab?: boolean;
}

function getShortExpiry(task: CronTask): string {
  if (task.permanent) return '∞';
  if (task.expiresAt) {
    const diff = task.expiresAt - Date.now();
    if (diff <= 0) return 'expired';
    const days = Math.ceil(diff / (24 * 60 * 60 * 1000));
    return `${days}d`;
  }
  // Default: 7 days from creation
  // 既定の有効期限は作成から7日後。
  const remaining = Math.ceil(
    (task.createdAt + 7 * 24 * 60 * 60 * 1000 - Date.now()) /
      (24 * 60 * 60 * 1000),
  );
  return remaining > 0 ? `${remaining}d` : 'expired';
}

/**
 * Ownership group for display ordering. Lower sorts first.
 * 0 = this session (actionable), 1 = unclaimed (needs a decision),
 * 2 = another session (read-only, sinks to the bottom).
 *
 * Session-only tasks are exempt: they live in this session's own store, always
 * fire, and never carry createdBySessionId — classifying them would label
 * every one of them 'unclaimed', which is both wrong and unactionable.
 */
// 表示用の所有者グループ。
// 数値の小さい順に、0はこのセッションに属し操作可能、1は未割り当てで引き受けるか判断できるもの、2は別セッションが所有する読み取り専用のもの。
// セッション限定タスクは専用ストアにあり、常に実行対象で createdBySessionId を持たないため、この分類を行わない。
// 分類すると全件が誤って「未割り当て」と表示され、引き受ける操作もできない。
function ownershipRank(
  task: CronTask,
  isSessionTask: boolean,
  ownerSessionId: string,
): number {
  if (isSessionTask) return 0;
  if (task.createdBySessionId === ownerSessionId) return 0;
  if (!task.createdBySessionId) return 1;
  return 2;
}

/** Next fire time for sorting; tasks that never fire sort last within their group. */
// 並べ替えに使う次回実行時刻。
// 今後実行されないタスクは同じグループの末尾に置く。
function nextFireForSort(task: CronTask): number {
  const anchor = task.lastFiredAt ?? task.createdAt;
  return nextCronRunMs(task.cron, anchor) ?? Number.POSITIVE_INFINITY;
}

/**
 * Shorten a session UUID for list rows. 8 chars matches the width of the
 * task ids shown in the same column layout; the full id is on the detail page.
 */
// 一覧ではセッションの UUID をタスク ID と同じ8文字に短縮する。
// 詳細画面では完全な ID を表示する。
function shortSessionId(id: string): string {
  return id.slice(0, 8);
}

/**
 * Column widths for the task table, in terminal columns.
 *
 * Alignment is done with fixed-width ink Boxes rather than padEnd, because
 * padEnd counts JS characters while a terminal lays out by display width — CJK
 * and emoji are double-width, so a padded string of 24 characters can occupy
 * 48 columns and drag every later column out of line. ink measures display
 * width, so a Box of width N is genuinely N columns wide whatever it contains.
 */
// タスク一覧の幅は端末の桁数で指定し、固定幅の Ink の Box で列をそろえる。
// padEnd は JavaScript の文字数で埋めるため、たとえば幅2の文字を24個並べると端末上では48桁になり、後続の列がずれる。
// Ink は表示幅を測るため、内容にかかわらず幅 N の Box を N 桁に保てる。
const COL_SCHEDULE = 24;
const COL_EXPIRY = 8;
/**
 * Fits "3/10 turns · 12.5/50 credits" (28 columns), the shape this cell takes for
 * ordinary numbers. Three-digit ceilings run a little longer and truncate, which
 * is the right trade: widening for them would cost the prompt column on every row.
 */
// 通常の数値なら「3/10 turns · 12.5/50 credits」のような表示が28桁に収まる。
// 上限が3桁で収まらない場合は末尾を省く。
// まれなケースのために全行のプロンプト欄を狭めずに済む。
const COL_USAGE = 30;
const COL_OWNER = 24;
/** Prompt never shrinks below this before wider columns start dropping. */
// プロンプトがこの最小幅に達したら、さらに狭める前に他の広い列を省く。
const COL_PROMPT_MIN = 20;

/**
 * Widest gutter BaseSelectionList can draw before our content. Used only for
 * the fit calculation below.
 */
// BaseSelectionList が内容の左に描く余白の最大幅。
// 下の表示可否の計算にだけ使う。
const LEFT_GUTTER_MAX = 8;

/**
 * Which optional columns fit the current terminal. Dropped right-to-left so the
 * prompt, the only column carrying task-specific content, keeps its room.
 *
 * The owner column is suppressed on the Session tab regardless of width:
 * session tasks belong to this process by definition and never carry an owner,
 * so the column would be a permanently blank heading.
 *
 * Usage is shown on both tabs. A session task's counters live in memory and die
 * with the process, but so does the task, and while it is running its cost is as
 * worth knowing as any other's.
 */
// 端末幅に収まる任意の列を選ぶ。
// タスク固有の内容を示すプロンプト欄の広さを確保するため、右側の列から省く。
// セッションタブのタスクはこのプロセスに属し、所有者の値が常に空なので、端末幅にかかわらず所有者欄を省く。
// 使用量は両方のタブに表示する。
// セッションのカウンターはプロセスとともに失われるが、タスク自体も同様であり、稼働中は他のタスクと同じように費用を確認できる。
function visibleColumns(
  terminalWidth: number,
  showExpiry: boolean,
  isSessionTab: boolean,
): { expiry: boolean; usage: boolean; owner: boolean } {
  const base = LEFT_GUTTER_MAX + COL_SCHEDULE + COL_PROMPT_MIN;
  let budget = terminalWidth - base;
  const expiry = showExpiry && budget >= COL_EXPIRY;
  if (expiry) budget -= COL_EXPIRY;
  const usage = budget >= COL_USAGE;
  if (usage) budget -= COL_USAGE;
  const owner = !isSessionTab && budget >= COL_OWNER;
  return { expiry, usage, owner };
}

/**
 * Spend against ceiling, or empty when there is nothing to say.
 *
 * A ceiling is shown even before the task has fired, because a limit the user set
 * should be visible from the list rather than only in the detail view. Cost is
 * omitted rather than zeroed when no turn was metered: "0 credits" reads as free,
 * which is a different claim from unmeasured.
 *
 * "credits" is spelled out. The column is wide enough for it, and an abbreviation
 * saves a few characters at the cost of making the reader decode the unit of the
 * one number here that is money.
 */
// 消費量を上限と並べて表示し、示す値がなければ空にする。
// ユーザーが設定した上限は、初回実行前でも一覧で確認できるようにする。
// どのターンも未計測なら、無料だったように見える「0 credits」の代わりに金額を省く。
// 列幅に余裕があるので、お金を表す単位は省略せず「credits」と書く。
function usageCell(task: CronTask): string {
  const parts: string[] = [];
  const fires = task.fireCount ?? 0;
  if (task.maxTurns !== undefined) {
    parts.push(`${fires}/${task.maxTurns} turns`);
  } else if (fires > 0) {
    parts.push(`${fires} turn${fires === 1 ? '' : 's'}`);
  }
  if (task.maxCredits !== undefined) {
    // Em dash, not 0, and the same glyph the detail view uses. A task with a
    // ceiling it has not been metered against has an unknown spend; "0/50" would
    // report it as having cost nothing, which is a different claim.
    // 上限が設定されていても未計測なら、消費量は不明。
    // 「0/50」では無料だったように読めるため、詳細画面と同じダッシュを使う。
    const spent =
      task.creditsUsed !== undefined ? formatCredits(task.creditsUsed) : '—';
    parts.push(`${spent}/${task.maxCredits} credits`);
  } else if (task.creditsUsed !== undefined) {
    // Compared on the number, not the formatted string: formatCredits(1) is
    // "1.00", which never equals "1", so a string comparison here would spell
    // "1.00 credits" and never reach the singular at all.
    // 単数形は書式設定前の数値で判定する。
    // formatCredits(1) が返す「1.00」は文字列の「1」と一致しないため、文字列で比較すると単数でも「1.00 credits」と表示されてしまう。
    const spent = formatCredits(task.creditsUsed);
    parts.push(`${spent} credit${task.creditsUsed === 1 ? '' : 's'}`);
  }
  return parts.join(' · ');
}

function CrontabTabContent({
  tasks,
  onSelect,
  emptyMessage,
  showExpiry = false,
  isSessionTab = false,
}: CrontabTabContentProps): React.JSX.Element {
  const { columns: terminalWidth } = useTerminalSize();
  const ownerSessionId = useCronManager().getSessionId();

  if (tasks.length === 0) {
    return (
      <Box paddingX={1} paddingY={1}>
        <Text dimColor>{emptyMessage}</Text>
      </Box>
    );
  }

  // Display order: ownership group, then soonest fire first. Purely a view
  // concern — the on-disk task order is left untouched.
  // 所有者のグループごとに、次の実行が早い順に表示する。
  // この順序は画面上にのみ適用し、ディスク上の並び順は保持する。
  const ordered = [...tasks].sort((a, b) => {
    const rankDiff =
      ownershipRank(a, isSessionTab, ownerSessionId) -
      ownershipRank(b, isSessionTab, ownerSessionId);
    if (rankDiff !== 0) return rankDiff;
    return nextFireForSort(a) - nextFireForSort(b);
  });

  const items: Array<RadioSelectItem<CronTask>> = ordered.map((t) => ({
    key: t.id,
    // Kept as a plain-text digest for accessibility and for any consumer that
    // reads label rather than the rendered tree; the visible row comes from
    // renderTaskRow below.
    // アクセシビリティと、描画ツリーではなく label を読む利用側のために、プレーンテキストの要約を残す。
    // 実際の表示行は下の renderTaskRow が作る。
    label: `${t.cron} ${cronToHuman(t.cron)} ${stripSentinels(t.prompt)}`,
    value: t,
  }));

  const cols = visibleColumns(terminalWidth, showExpiry, isSessionTab);
  const numberColWidth = String(ordered.length).length + 1;
  // Indent that puts the header above the values. BaseSelectionList draws
  // 1 padding space + a 2-column indicator + the item number + its 1 margin
  // before handing us a row, and numberColWidth already carries the number's
  // trailing dot, so that gutter is numberColWidth + 4. The enclosing panel
  // offsets the header line and the rows equally, so matching this one number
  // is enough. Pinned by the layout test.
  // 見出しと値をそろえる字下げ。
  // BaseSelectionList の行には左の空白1桁、選択記号2桁、項目番号、右の余白1桁があり、番号末尾の点は numberColWidth に含まれるので、左の余白は numberColWidth + 4 桁になる。
  // 外側のパネルは見出しと行に等しく余白を加えるため、この値をそろえればよい。
  // 配置テストで位置を確認する。
  const gutter = numberColWidth + 4;
  // The task column gets an explicit width rather than flexGrow. The header and
  // the rows live in different flex parents (rows are nested inside
  // BaseSelectionList's own row Box), so a grow factor resolves to different
  // widths in each and the columns drift apart. One computed number used by
  // both keeps them locked together.
  // タスク欄は flexGrow ではなく見出しと共通の計算済み幅を使う。
  // データ行は BaseSelectionList の Box の中にあり、見出しと親の要素が異なるので、伸長係数を同じにしても最終的な幅が異なり列がずれる。
  const promptWidth = Math.max(
    COL_PROMPT_MIN,
    terminalWidth -
      gutter -
      COL_SCHEDULE -
      (cols.expiry ? COL_EXPIRY : 0) -
      (cols.usage ? COL_USAGE : 0) -
      (cols.owner ? COL_OWNER : 0) -
      1,
  );

  const renderTaskRow = (
    item: RadioSelectItem<CronTask>,
    { titleColor, isSelected }: { titleColor?: string; isSelected?: boolean },
  ): React.ReactNode => {
    const t = item.value;
    const rank = ownershipRank(t, isSessionTab, ownerSessionId);
    // No warning glyph here: U+26A0 has ambiguous width, so ink measures it as
    // one column while many terminals draw it as two. That shifts everything
    // after it and breaks the very column alignment this table exists for.
    // U+26A0 の警告記号は Ink が1桁と測っても多くの端末で2桁に描画される。
    // 後の列の位置がずれるため、ここでは使わない。
    const owner =
      rank === 0
        ? 'this session'
        : rank === 1
          ? 'unclaimed'
          : `other session: ${shortSessionId(t.createdBySessionId!)}`;
    const human = cronToHuman(t.cron);
    // Every expression is phraseable now, but stay defensive: never print the
    // expression twice if cronToHuman ever falls back again.
    // 現在はすべての式を言葉で表せる。
    // 将来 cronToHuman が変換できない式をそのまま返しても、同じ式を二度表示しないようにする。
    const humanReads = human !== t.cron ? human : '';
    // The whole row takes the selection colour, the reading line included.
    // Leaving it dim made a selected row look half-highlighted.
    // 説明文の行にも同じ選択色を付ける。
    // 薄く表示したままだと、選択行が途中までしか強調されていないように見える。
    const secondary = isSelected ? titleColor : theme.text.secondary;

    return (
      <Box flexDirection="column">
        {/* First line: the aligned columns. Only the raw expression sits in the
            schedule column; the human reading gets its own line below.（1行目に位置をそろえた各列を表示する。予定欄には式だけを置き、言葉による説明は次の行に回す。） */}
        <Box flexDirection="row" overflow="hidden">
          <Box width={COL_SCHEDULE} flexShrink={0}>
            <Text color={titleColor} wrap="truncate">
              {t.cron}
            </Text>
          </Box>

          {/* Task prompt. An explicit width, shared with the header, is what
              keeps the columns to its right aligned across rows. ink truncates by
              display width, so a CJK prompt fills the column rather than being
              cut at a character count.（タスクのプロンプト。見出しと同じ固定幅を割り当て、右側の列を各行でそろえる。Ink は表示幅で切り詰めるので、CJK 文字を含んでも文字数で早く打ち切らず、欄の幅まで使える。） */}
          <Box
            width={promptWidth}
            flexShrink={0}
            paddingRight={1}
            overflow="hidden"
          >
            <Text color={titleColor} wrap="truncate">
              {stripSentinels(t.prompt)}
              {t.permanent ? ' ●' : ''}
            </Text>
          </Box>

          {cols.expiry && (
            <Box width={COL_EXPIRY} flexShrink={0}>
              <Text color={secondary} wrap="truncate">
                {getShortExpiry(t)}
              </Text>
            </Box>
          )}

          {cols.usage && (
            <Box width={COL_USAGE} flexShrink={0}>
              <Text color={secondary} wrap="truncate">
                {usageCell(t)}
              </Text>
            </Box>
          )}

          {cols.owner && (
            <Box width={COL_OWNER} flexShrink={0}>
              <Text
                color={
                  isSelected
                    ? titleColor
                    : rank === 0
                      ? theme.status.success
                      : rank === 1
                        ? theme.status.warning
                        : theme.status.error
                }
                wrap="truncate"
              >
                {owner}
              </Text>
            </Box>
          )}
        </Box>

        {/* Second line: the human reading, on its own row. Nothing is to its
            right on this line, so it is free to run the full width instead of
            being clipped to the schedule column.（2行目は予定の説明文だけに使う。右側には他の列がなく、予定欄の幅に制限されず行全体を使える。） */}
        {humanReads !== '' && (
          <Text color={secondary} wrap="truncate">
            {humanReads}
          </Text>
        )}
      </Box>
    );
  };

  return (
    <Box flexDirection="column">
      {/* Header rendered as one pre-padded line rather than a row of Boxes.
          padEnd is exact here because every title is ASCII — the double-width
          problem this feature fixes only arises in the data rows — and a single
          Text sidesteps the flex interactions that made a spacer sibling land
          a column off. Offsets mirror the Box widths used by renderTaskRow, so
          the titles sit above their values.（見出しは Box を並べず、空白で位置をそろえた1行の Text で描く。見出しはすべて ASCII なので padEnd で正確に位置を合わせられ、余白の要素と他の要素の伸縮で1桁ずれることもない。各見出しを renderTaskRow の Box と同じ位置に置き、値の真上にそろえる。） */}
      <Text bold color={theme.text.secondary}>
        {' '.repeat(gutter) +
          'SCHEDULE'.padEnd(COL_SCHEDULE) +
          'TASK'.padEnd(promptWidth) +
          (cols.expiry ? 'EXPIRY'.padEnd(COL_EXPIRY) : '') +
          (cols.usage ? 'USAGE'.padEnd(COL_USAGE) : '') +
          (cols.owner ? 'OWNER' : '')}
      </Text>

      <RadioButtonSelect<CronTask>
        items={items}
        onSelect={onSelect}
        isFocused={true}
        maxItemsToShow={8}
        renderItem={renderTaskRow}
      />
    </Box>
  );
}

interface WakeupTabContentProps {
  onSelect: () => void;
  wakeupTime: number | null;
}

function WakeupTabContent({
  onSelect,
  wakeupTime,
}: WakeupTabContentProps): React.JSX.Element {
  const { columns: terminalWidth } = useTerminalSize();
  const cronManager = useCronManager();

  if (!wakeupTime) {
    return (
      <Box paddingX={1} paddingY={1}>
        <Text dimColor>No pending ScheduleWakeup timer.</Text>
      </Box>
    );
  }

  // A wakeup has no cron expression, but it has the same two ideas: an exact
  // firing point and a reading of it. Rendering them the way the task tabs do
  // keeps all three tabs consistent.
  // 予約した起動には cron 式がないが、正確な起動時刻と読みやすい説明の両方がある。
  // タスクのタブと同じ方法で表示し、3つのタブの表記をそろえる。
  const details = cronManager.getWakeupDetails();
  const prompt = details?.prompt ? stripSentinels(details.prompt) : '';
  const gutter = 1 + 4;
  const promptWidth = Math.max(
    COL_PROMPT_MIN,
    terminalWidth - gutter - COL_SCHEDULE - 1,
  );

  const items: Array<RadioSelectItem<string>> = [
    {
      key: 'wakeup-timer',
      label: `${formatTime(wakeupTime)} in ${formatRelative(wakeupTime)} ${prompt}`,
      value: 'view',
    },
  ];

  const renderWakeupRow = (
    _item: RadioSelectItem<string>,
    { titleColor, isSelected }: { titleColor?: string; isSelected?: boolean },
  ): React.ReactNode => (
    <Box flexDirection="row" overflow="hidden">
      <Box width={COL_SCHEDULE} flexShrink={0} flexDirection="column">
        <Text color={titleColor} wrap="truncate">
          {formatTime(wakeupTime)}
        </Text>
        <Text
          color={isSelected ? titleColor : theme.text.secondary}
          wrap="truncate"
        >
          in {formatRelative(wakeupTime)}
        </Text>
      </Box>
      <Box
        width={promptWidth}
        flexShrink={0}
        paddingRight={1}
        overflow="hidden"
      >
        <Text color={titleColor} wrap="truncate">
          {prompt !== '' ? prompt : 'Loop wakeup'}
        </Text>
      </Box>
    </Box>
  );

  return (
    <Box flexDirection="column">
      <Text bold color={theme.text.secondary}>
        {' '.repeat(gutter) +
          'NEXT FIRE'.padEnd(COL_SCHEDULE) +
          'TASK'.padEnd(promptWidth)}
      </Text>
      <RadioButtonSelect<string>
        items={items}
        onSelect={() => onSelect()}
        isFocused={true}
        renderItem={renderWakeupRow}
      />
    </Box>
  );
}

// ── Wakeup Detail View ─────────────────────────────────────────────────────
// 予約した起動の詳細画面

const WAKEUP_DELAY_OPTIONS = [
  { label: '30 seconds', seconds: 30 },
  { label: '1 minute', seconds: 60 },
  { label: '2 minutes', seconds: 120 },
  { label: '5 minutes', seconds: 300 },
  { label: '10 minutes', seconds: 600 },
  { label: '30 minutes', seconds: 1800 },
  { label: '1 hour', seconds: 3600 },
] as const;

interface WakeupDetailViewProps {
  onCancel: () => void;
  onBack: () => void;
}

function WakeupDetailView({
  onCancel,
  onBack,
}: WakeupDetailViewProps): React.JSX.Element {
  const cronManager = useCronManager();
  const details = cronManager.getWakeupDetails();
  const [editMode, setEditMode] = useState<'none' | 'delay' | 'prompt'>('none');
  const [selectionIdx, setSelectionIdx] = useState(0);
  const [editBuffer, setEditBuffer] = useState('');

  useInput((input, key) => {
    // Delay selection mode
    // 起動までの待ち時間を選ぶモード
    if (editMode === 'delay') {
      if (key.upArrow) setSelectionIdx((i) => Math.max(0, i - 1));
      else if (key.downArrow)
        setSelectionIdx((i) =>
          Math.min(WAKEUP_DELAY_OPTIONS.length - 1, i + 1),
        );
      else if (key.return) {
        const choice = WAKEUP_DELAY_OPTIONS[selectionIdx];
        cronManager.updateWakeup({ delaySeconds: choice.seconds });
        setEditMode('none');
      } else if (key.escape) setEditMode('none');
      return;
    }

    // Prompt edit mode
    // プロンプトを編集するモード
    if (editMode === 'prompt') {
      if (key.return) {
        if (editBuffer.trim()) {
          cronManager.updateWakeup({ prompt: editBuffer.trim() });
        }
        setEditMode('none');
      } else if (key.escape) {
        setEditMode('none');
      } else if (key.backspace || key.delete) {
        setEditBuffer((b) => b.slice(0, -1));
      } else if (input && !key.ctrl && !key.meta) {
        setEditBuffer((b) => b + input);
      }
      return;
    }

    // Normal mode
    // 通常の操作モード
    if (input === 'd' || input === 'D') {
      onCancel();
    } else if (input === 's' || input === 'S') {
      setSelectionIdx(0);
      setEditMode('delay');
    } else if (input === 'p' || input === 'P') {
      setEditBuffer(details?.prompt ?? '');
      setEditMode('prompt');
    } else if (key.escape) {
      onBack();
    }
  });

  if (!details) {
    return (
      <Box paddingX={1} paddingY={1}>
        <Text dimColor>Wakeup timer already fired or was cancelled.</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" paddingX={1} paddingY={1}>
      <Box marginBottom={1}>
        <Text bold color="cyan">
          ┌─ ScheduleWakeup Timer
        </Text>
      </Box>
      <Text>
        <Text color="gray">│</Text> <Text bold>Next Fire</Text>{' '}
        {formatTime(details.scheduledAt)}{' '}
        <Text dimColor>(in {formatRelative(details.scheduledAt)})</Text>
      </Text>
      <Text>
        <Text color="gray">│</Text> <Text bold>Prompt</Text>{' '}
        {truncate(details.prompt, 100)}
      </Text>

      {editMode === 'delay' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color="yellow">
            │ Reschedule wakeup:
          </Text>
          {WAKEUP_DELAY_OPTIONS.map((opt, i) => (
            <Text key={opt.seconds}>
              <Text color="gray">│</Text>{' '}
              {i === selectionIdx ? (
                <Text color="cyan" bold>
                  ▸ {opt.label}
                </Text>
              ) : (
                <Text dimColor> {opt.label}</Text>
              )}
            </Text>
          ))}
          <Text>
            <Text color="gray">│</Text>{' '}
            <Text dimColor>Enter confirm · Esc cancel</Text>
          </Text>
        </Box>
      ) : editMode === 'prompt' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color="yellow">
            │ Edit prompt:
          </Text>
          <Text>
            <Text color="gray">│</Text> <Text color="cyan">{editBuffer}</Text>
            <Text color="gray">█</Text>
          </Text>
          <Text>
            <Text color="gray">│</Text>{' '}
            <Text dimColor>Enter save · Esc cancel · Backspace delete</Text>
          </Text>
        </Box>
      ) : (
        <Box marginTop={1}>
          <Text>
            <Text color="gray">└─</Text>{' '}
            <Text color="red" bold>
              d
            </Text>
            <Text dimColor> cancel</Text>{' '}
            <Text color="blue" bold>
              s
            </Text>
            <Text dimColor> reschedule</Text>{' '}
            <Text color="magenta" bold>
              p
            </Text>
            <Text dimColor> prompt</Text>{' '}
            <Text color="yellow" bold>
              Esc
            </Text>
            <Text dimColor> back</Text>
          </Text>
        </Box>
      )}
    </Box>
  );
}

// ── Task Detail View (with keyboard handling) ────────────────────────────────
// キー操作を備えたタスク詳細画面

interface TaskDetailViewProps {
  task: CronTask;
  /** True when the task lives in this process's session store (not on disk). */
  // タスクがこのプロセスのセッションストアにある場合は真。
  // ディスクに保存するタスクは対象外。
  isSessionTask?: boolean;
  onDelete: () => void;
  onBack: () => void;
  onExpiryChanged: () => void;
}

function getExpiryLabel(task: CronTask): string {
  if (task.permanent) return 'Permanent (no expiry)';
  if (task.expiresAt)
    return `Expires ${formatTime(task.expiresAt)} (in ${formatRelative(task.expiresAt)})`;
  // Default: 7 days from creation
  // 既定の有効期限は作成から7日後。
  const defaultExpiry = task.createdAt + 7 * 24 * 60 * 60 * 1000;
  return `Default 7d (${formatTime(defaultExpiry)})`;
}

const EXPIRY_OPTIONS = ['1d', '7d', '14d', '30d', '90d', 'permanent'] as const;

// Predefined schedule intervals (cron expressions)
// あらかじめ用意した実行間隔を表す cron 式。
const SCHEDULE_OPTIONS = [
  { label: 'Every 1 min', cron: '*/1 * * * *' },
  { label: 'Every 2 min', cron: '*/2 * * * *' },
  { label: 'Every 5 min', cron: '*/5 * * * *' },
  { label: 'Every 10 min', cron: '*/10 * * * *' },
  { label: 'Every 15 min', cron: '*/15 * * * *' },
  { label: 'Every 30 min', cron: '*/30 * * * *' },
  { label: 'Every 1 hour', cron: '0 */1 * * *' },
  { label: 'Every 2 hours', cron: '0 */2 * * *' },
  { label: 'Every 6 hours', cron: '0 */6 * * *' },
  { label: 'Every 12 hours', cron: '0 */12 * * *' },
  { label: 'Every day', cron: '0 0 * * *' },
] as const;

/**
 * Credits at a precision that suits the magnitude.
 *
 * A fractional cost has to stay distinguishable from no cost, so small values
 * keep their decimals; large ones do not need them.
 */
// 金額の大きさに合わせてクレジットの表示精度を調整する。
// 少額は無料と区別できるよう小数を残し、大きな額は小数を省く。
function formatCredits(credits: number): string {
  if (credits === 0) return '0';
  if (credits < 0.01) return '<0.01';
  if (credits < 10) return credits.toFixed(2);
  if (credits < 100) return credits.toFixed(1);
  return String(Math.round(credits));
}

/**
 * What the task has spent, against whatever ceilings it carries.
 *
 * Rendered even with no ceilings set, because the spend is worth knowing on its
 * own; the row is dropped only when there is nothing at all to say, so a task
 * that has never fired adds no noise.
 *
 * Spend and ceiling are deliberately on the same line per dimension. Showing a
 * total without its limit invites the reader to guess how much room is left.
 */
// タスクの消費量を、設定されている上限と並べて表示する。
// 上限がなくても消費量自体に意味があるため、表示できる値が何もない場合だけ行を省く。
// 項目ごとに消費量と上限を同じ行に置くと、どれだけ余裕が残っているかを確認できる。
function BudgetRows({ task }: { task: CronTask }): React.JSX.Element | null {
  const fires = task.fireCount ?? 0;
  const credits = task.creditsUsed;
  const hasTurnInfo = fires > 0 || task.maxTurns !== undefined;
  const hasCreditInfo = credits !== undefined || task.maxCredits !== undefined;
  if (!hasTurnInfo && !hasCreditInfo) return null;

  const turns =
    task.maxTurns !== undefined ? `${fires} / ${task.maxTurns}` : `${fires}`;
  // An unmetered task shows a dash rather than 0: nothing was measured, which is
  // a different claim from having cost nothing.
  // 未計測のタスクにはダッシュを表示する。
  // ゼロと表示すると、実測した結果、費用がかからなかったように読める。
  const spend = credits !== undefined ? formatCredits(credits) : '—';
  const cost =
    task.maxCredits !== undefined ? `${spend} / ${task.maxCredits}` : spend;

  return (
    <Box flexDirection="column">
      {hasTurnInfo && (
        <Text>
          <Text color="gray">│</Text> <Text bold>Turns</Text> {turns}
          {task.maxTurns !== undefined ? (
            <Text dimColor> (stops at the limit)</Text>
          ) : (
            ''
          )}
        </Text>
      )}
      {hasCreditInfo && (
        <Text>
          <Text color="gray">│</Text> <Text bold>Credits</Text> {cost}
          {task.maxCredits !== undefined ? (
            <Text dimColor> (stops at the limit)</Text>
          ) : (
            ''
          )}
        </Text>
      )}
    </Box>
  );
}

function TaskDetailView({
  task,
  isSessionTask = false,
  onDelete,
  onBack,
  onExpiryChanged,
}: TaskDetailViewProps): React.JSX.Element {
  const cronManager = useCronManager();
  const ownerSessionId = cronManager.getSessionId();
  const [editMode, setEditMode] = useState<
    | 'none'
    | 'expiry'
    | 'schedule'
    | 'schedule-custom'
    | 'prompt'
    | 'max-turns'
    | 'max-credits'
  >('none');
  const [selectionIdx, setSelectionIdx] = useState(0);
  const [editBuffer, setEditBuffer] = useState('');
  // Preserve sentinel prefix for prompt editing
  // プロンプトの編集時に先頭の内部マーカーを保持する。
  const sentinelPrefix = extractSentinelPrefix(task.prompt);

  useInput((input, key) => {
    // Expiry selection mode
    // 有効期限を選ぶモード
    if (editMode === 'expiry') {
      if (key.upArrow) setSelectionIdx((i) => Math.max(0, i - 1));
      else if (key.downArrow)
        setSelectionIdx((i) => Math.min(EXPIRY_OPTIONS.length - 1, i + 1));
      else if (key.return) {
        const choice = EXPIRY_OPTIONS[selectionIdx];
        if (choice === 'permanent') {
          void cronManager
            .updateTask(task.id, { permanent: true, expiresAt: undefined })
            .then(onExpiryChanged);
        } else {
          const days = parseInt(choice, 10);
          const expiresAt = Date.now() + days * 24 * 60 * 60 * 1000;
          void cronManager
            .updateTask(task.id, { permanent: false, expiresAt })
            .then(onExpiryChanged);
        }
        setEditMode('none');
      } else if (key.escape) setEditMode('none');
      return;
    }

    // Schedule selection mode (interactive picker)
    // 選択肢から実行予定を選ぶモード
    if (editMode === 'schedule') {
      if (key.upArrow) setSelectionIdx((i) => Math.max(0, i - 1));
      else if (key.downArrow)
        setSelectionIdx((i) => Math.min(SCHEDULE_OPTIONS.length, i + 1)); // +1 for "Custom" option（「Custom」の選択肢を1件分加える。）
      else if (key.return) {
        if (selectionIdx === SCHEDULE_OPTIONS.length) {
          // "Custom" selected → switch to text input
          // 「Custom」が選ばれたらテキスト入力に切り替える。
          setEditBuffer('');
          setEditMode('schedule-custom');
        } else {
          const choice = SCHEDULE_OPTIONS[selectionIdx];
          void cronManager
            .updateTask(task.id, { cron: choice.cron })
            .then(onExpiryChanged);
          setEditMode('none');
        }
      } else if (key.escape) setEditMode('none');
      return;
    }

    // Schedule custom input mode (e.g. "5m", "2h", "30s")
    // 5m、2h、30s などの間隔を直接入力するモード。
    if (editMode === 'schedule-custom') {
      if (key.return) {
        const cron = intervalToCron(editBuffer);
        if (cron) {
          void cronManager.updateTask(task.id, { cron }).then(onExpiryChanged);
          setEditMode('none');
        }
        // Invalid input — stay in edit mode (user can Esc to cancel)
        // 無効な入力なら編集モードにとどまる。
        // Esc で取り消せる。
      } else if (key.escape) {
        setEditMode('none');
      } else if (key.backspace || key.delete) {
        setEditBuffer((b) => b.slice(0, -1));
      } else if (input && !key.ctrl && !key.meta) {
        setEditBuffer((b) => b + input);
      }
      return;
    }

    // Ceiling entry. An empty value clears the ceiling rather than being rejected,
    // which is the only way to undo a limit from here.
    // 上限を入力する。
    // 空欄は入力エラーにせず、設定済みの上限を解除する。
    // この画面で上限を取り消すにはこの操作を使う。
    if (editMode === 'max-turns' || editMode === 'max-credits') {
      if (key.return) {
        const raw = editBuffer.trim();
        const field = editMode === 'max-turns' ? 'maxTurns' : 'maxCredits';
        if (raw === '') {
          void cronManager
            .updateTask(task.id, { [field]: undefined })
            .then(onExpiryChanged);
          setEditMode('none');
        } else {
          const value =
            editMode === 'max-turns' ? parseInt(raw, 10) : parseFloat(raw);
          if (Number.isFinite(value) && value > 0) {
            void cronManager
              .updateTask(task.id, { [field]: value })
              .then(onExpiryChanged);
            setEditMode('none');
          }
          // Anything else leaves the field open rather than silently accepting a
          // ceiling that would retire the task immediately. Esc cancels.
          // 他の入力が来た場合は項目を開いたままにし、タスクを直ちに終了させるような上限を受理しない。
          // Esc で取り消せる。
        }
      } else if (key.escape) {
        setEditMode('none');
      } else if (key.backspace || key.delete) {
        setEditBuffer((b) => b.slice(0, -1));
      } else if (input && !key.ctrl && !key.meta) {
        setEditBuffer((b) => b + input);
      }
      return;
    }

    // Prompt text edit mode (pre-filled with CLEAN content, sentinel preserved on save)
    // プロンプトの編集欄には内部マーカーを取り除いた本文を入れ、保存時にマーカーを戻す。
    if (editMode === 'prompt') {
      if (key.return) {
        if (editBuffer.trim()) {
          // Re-prepend sentinel prefix so loop.md injection keeps working
          // loop.md の内容を引き続き挿入できるよう、先頭の内部マーカーを戻す。
          const newPrompt = sentinelPrefix + editBuffer.trim();
          void cronManager
            .updateTask(task.id, { prompt: newPrompt })
            .then(onExpiryChanged);
        }
        setEditMode('none');
      } else if (key.escape) {
        setEditMode('none');
      } else if (key.backspace || key.delete) {
        setEditBuffer((b) => b.slice(0, -1));
      } else if (input && !key.ctrl && !key.meta) {
        setEditBuffer((b) => b + input);
      }
      return;
    }

    // Normal mode
    // 通常の操作モード
    if (input === 'd' || input === 'D') onDelete();
    else if (input === 'e' || input === 'E') {
      setSelectionIdx(0);
      setEditMode('expiry');
    } else if (input === 's' || input === 'S') {
      // Find closest match to current cron
      // 現在の cron 式に最も近い選択肢を探す。
      const currentIdx = SCHEDULE_OPTIONS.findIndex(
        (o) => o.cron === task.cron,
      );
      setSelectionIdx(currentIdx >= 0 ? currentIdx : 0);
      setEditMode('schedule');
    } else if (input === 'p' || input === 'P') {
      // Strip sentinels for editing — user shouldn't see internal markers
      // 編集中に内部マーカーが見えないよう、取り除いて表示する。
      setEditBuffer(stripSentinels(task.prompt));
      setEditMode('prompt');
    } else if (input === 't' || input === 'T') {
      setEditBuffer(task.maxTurns !== undefined ? String(task.maxTurns) : '');
      setEditMode('max-turns');
    } else if (input === 'b' || input === 'B') {
      setEditBuffer(
        task.maxCredits !== undefined ? String(task.maxCredits) : '',
      );
      setEditMode('max-credits');
    } else if (input === 'c' || input === 'C') {
      // Claim this task for the current session. Session-only tasks are
      // already private to this session, so claiming them is meaningless.
      // このセッションがタスクを引き受ける。
      // セッション限定のタスクはすでにそのセッション専用なので、引き受ける操作は必要ない。
      if (isSessionTask) return;
      if (task.createdBySessionId !== ownerSessionId) {
        void cronManager.claimTask(task.id).then(onExpiryChanged);
      }
    } else if (key.escape) onBack();
  });

  return (
    <Box flexDirection="column" paddingX={1} paddingY={1}>
      <Box marginBottom={1}>
        <Text bold color="cyan">
          ┌─ Task {task.id}
        </Text>
      </Box>

      {/* Schedule follows the same convention as the list: the expression
         first, its reading underneath. The reading is dropped when cronToHuman
         has nothing to add beyond the expression itself.（一覧と同じく、予定には先に式を、その下に説明文を表示する。cronToHuman が式と同じ文字列を返す場合は説明文を省く。） */}
      <Text>
        <Text color="gray">│</Text> <Text bold>Schedule</Text> {task.cron}
      </Text>
      {cronToHuman(task.cron) !== task.cron && (
        <Text>
          <Text color="gray">│</Text>{' '}
          <Text dimColor>{cronToHuman(task.cron)}</Text>
        </Text>
      )}
      <Text>
        <Text color="gray">│</Text> <Text bold>Prompt</Text>{' '}
        {truncate(task.prompt, 100)}
      </Text>
      <Text>
        <Text color="gray">│</Text> <Text bold>Created</Text>{' '}
        {formatTime(task.createdAt)}
      </Text>
      {task.lastFiredAt && (
        <Text>
          <Text color="gray">│</Text> <Text bold>Last Fire</Text>{' '}
          {formatTime(task.lastFiredAt)}
        </Text>
      )}
      <Text>
        <Text color="gray">│</Text> <Text bold>Type</Text>{' '}
        {task.recurring ? 'Recurring' : 'One-shot'}
      </Text>
      <Text>
        <Text color="gray">│</Text> <Text bold>Expiry</Text>{' '}
        {getExpiryLabel(task)}
      </Text>
      <Text>
        <Text color="gray">│</Text> <Text bold>Owner</Text>{' '}
        {(() => {
          if (isSessionTask)
            return <Text color="green">This session (in-memory)</Text>;
          if (!task.createdBySessionId)
            return <Text color="yellow">⚠ Unclaimed (not auto-fired)</Text>;
          if (task.createdBySessionId === ownerSessionId)
            return <Text color="green">This session ✓</Text>;
          return (
            <Text color="red">
              other session: {task.createdBySessionId}
              {task.createdByPid !== undefined
                ? ` (pid ${task.createdByPid})`
                : ''}
            </Text>
          );
        })()}
      </Text>

      <BudgetRows task={task} />

      {editMode === 'expiry' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color="yellow">
            │ Set expiry:
          </Text>
          {EXPIRY_OPTIONS.map((opt, i) => (
            <Text key={opt}>
              <Text color="gray">│</Text>{' '}
              {i === selectionIdx ? (
                <Text color="cyan" bold>
                  ▸ {opt}
                </Text>
              ) : (
                <Text dimColor> {opt}</Text>
              )}
            </Text>
          ))}
          <Text>
            <Text color="gray">│</Text>{' '}
            <Text dimColor>Enter confirm · Esc cancel</Text>
          </Text>
        </Box>
      ) : editMode === 'schedule' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color="yellow">
            │ Set interval:
          </Text>
          {SCHEDULE_OPTIONS.map((opt, i) => (
            <Text key={opt.cron}>
              <Text color="gray">│</Text>{' '}
              {i === selectionIdx ? (
                <Text color="cyan" bold>
                  ▸ {opt.label}
                </Text>
              ) : (
                <Text dimColor> {opt.label}</Text>
              )}
            </Text>
          ))}
          <Text>
            <Text color="gray">│</Text>{' '}
            {selectionIdx === SCHEDULE_OPTIONS.length ? (
              <Text color="cyan" bold>
                ▸ Custom (type e.g. 5m, 2h, 30s)
              </Text>
            ) : (
              <Text dimColor> Custom (type e.g. 5m, 2h, 30s)</Text>
            )}
          </Text>
          <Text>
            <Text color="gray">│</Text>{' '}
            <Text dimColor>Enter confirm · Esc cancel</Text>
          </Text>
        </Box>
      ) : editMode === 'schedule-custom' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color="yellow">
            │ Custom interval (e.g. 5m, 2h, 30s, 1d):
          </Text>
          <Text>
            <Text color="gray">│</Text> <Text color="cyan">{editBuffer}</Text>
            <Text color="gray">█</Text>
          </Text>
          <Text>
            <Text color="gray">│</Text>{' '}
            <Text dimColor>Enter confirm · Esc cancel</Text>
          </Text>
        </Box>
      ) : editMode === 'prompt' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color="yellow">
            │ Edit prompt:
          </Text>
          <Text>
            <Text color="gray">│</Text> <Text color="cyan">{editBuffer}</Text>
            <Text color="gray">█</Text>
          </Text>
          <Text>
            <Text color="gray">│</Text>{' '}
            <Text dimColor>Enter save · Esc cancel · Backspace delete</Text>
          </Text>
        </Box>
      ) : editMode === 'max-turns' || editMode === 'max-credits' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color="yellow">
            │ {editMode === 'max-turns' ? 'Max turns:' : 'Max credits:'}
          </Text>
          <Text>
            <Text color="gray">│</Text> <Text color="cyan">{editBuffer}</Text>
            <Text color="gray">█</Text>
          </Text>
          <Text>
            <Text color="gray">│</Text>{' '}
            <Text dimColor>
              Enter save · empty clears the limit · Esc cancel
            </Text>
          </Text>
        </Box>
      ) : (
        <Box marginTop={1}>
          <Text>
            <Text color="gray">└─</Text>{' '}
            <Text color="red" bold>
              d
            </Text>
            <Text dimColor> del</Text>{' '}
            <Text color="green" bold>
              e
            </Text>
            <Text dimColor> expiry</Text>{' '}
            <Text color="blue" bold>
              s
            </Text>
            <Text dimColor> schedule</Text>{' '}
            <Text color="magenta" bold>
              p
            </Text>
            <Text dimColor> prompt</Text>{' '}
            <Text color="yellow" bold>
              t
            </Text>
            <Text dimColor> turns</Text>{' '}
            <Text color="yellow" bold>
              b
            </Text>
            <Text dimColor> credits</Text>
            {isSessionTask ? (
              ''
            ) : (
              <>
                <Text>{'  '}</Text>
                <Text color="cyan" bold>
                  c
                </Text>
                <Text dimColor> claim</Text>
              </>
            )}{' '}
            <Text color="yellow" bold>
              Esc
            </Text>
            <Text dimColor> back</Text>
          </Text>
        </Box>
      )}
    </Box>
  );
}
