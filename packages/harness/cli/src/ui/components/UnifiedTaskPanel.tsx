/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /tasks（別名 /bg）で開く「バックグラウンドタスク一覧」パネル。
// シェルコマンド・ワークフロー・内部エージェント・サブエージェント（通常/チームメイト）・動画生成といった
// 種類の異なるタスク（core の UnifiedTask、ユニオン型）を 1 つの一覧にまとめ、種類ごとに見出しを付けて表示する。
// - 呼び出し元: ui/commands/tasksCommand.tsx、AppContainer.tsx（LiveUnifiedTaskPanel）
// - Enter で種類別の詳細画面へ（シェル出力 / AgentTaskDetailView / WorkflowPanel / 内部エージェント詳細）
// - k キーで選択中タスクを停止（実行中）またはクリア（終了済み）。実処理は呼び出し元の onDismissTask
// - 詳細表示中のタスクには TaskRegistry の retainReason を付け、終了後の自動削除（evictTerminal）から守る
import type React from 'react';
import { useState, useCallback, useMemo, useEffect } from 'react';
import { Box, Text } from 'ink';
import * as fsp from 'node:fs/promises';
import {
  type UnifiedTask,
  type BashUnifiedTask,
  type InternalAgentUnifiedTask,
  type WorkflowUnifiedTask,
  type WorkflowProgressItem,
  isBashTask,
  isAgentTask,
  isInternalAgentTask,
  isWorkflowTask,
  isVideoGenTask,
  isTerminalStatus,
  VIDEO_GEN_TOOL_NAME,
  ShellExecutionService,
  tildeifyPath,
} from '@qwen-code/core';
import { theme } from '../semantic-colors.js';
import { figures } from '../utils/figures.js';
import { BaseTabDialog } from './shared/BaseTabDialog.js';
import { HorizontalLine } from './shared/HorizontalLine.js';
import {
  useRegisterActionHandlers,
  useRegisterFallbackHandler,
  type ActionHandler,
} from '../contexts/ActionHandlerRegistry.js';
import { SHORTCUT_HINTS } from '../constants/shortcuts.js';
import { AgentTaskDetailView } from './AgentTaskDetailView.js';
import { agentTaskSectionLabel } from '../utils/agentTaskDisplay.js';
import { useTaskRegistry } from '../contexts/TaskRegistryContext.js';
import { WorkflowPanel } from './WorkflowPanel.js';

// ── Helpers ──
// ── 補助関数（ヘルパー） ──

// 【補足】バックグラウンドのシェルコマンドは終了コード取得等のため「(\n<元のコマンド>\n); __code=$?; ...」の形に
// 包まれて保存される（ui/utils/backgroundTaskStatus.ts にも同じ処理がある）。正規表現で元のコマンド部分だけを取り出し、
// 形式が合わなければそのまま返す。`[\s\S]*?` は改行も含む任意の文字列への最短一致。
function extractOriginalCommand(command: string): string {
  const match = command.match(/^\(\n([\s\S]*?)\n\); __code=\$\?;/);
  return match ? match[1] : command;
}

function formatCommandFirstLine(command: string): string {
  return extractOriginalCommand(command).split('\n')[0];
}

// 【補足】実行時間を「42s」「3m 5s」の形式にする。終了済みなら終了時刻まで、実行中なら現在時刻までの差を使う。
function formatRuntime(task: BashUnifiedTask): string {
  const end = task.endTime ?? Date.now();
  const elapsed = Math.max(0, Math.floor((end - task.startTime) / 1000));
  if (elapsed < 60) return `${elapsed}s`;
  const m = Math.floor(elapsed / 60);
  const s = elapsed % 60;
  return `${m}m ${s}s`;
}

// 【補足】実行中のあいだ 1 秒ごとに state（tick）を更新して再描画を起こし、経過時間表示を進めるためのフック。
// tick の値自体は使わない（`const [, setTick]` は配列の分割代入で 1 番目を読み飛ばす書き方）。
// 終了すると effect の後始末（return の関数）で clearInterval され、タイマーが止まる。
function useElapsedTime(task: BashUnifiedTask): string {
  const [, setTick] = useState(0);

  useEffect(() => {
    if (task.status !== 'running') return;
    const timer = setInterval(() => setTick((tick) => tick + 1), 1000);
    return () => clearInterval(timer);
  }, [task.status]);

  return formatRuntime(task);
}

// 【補足】以下の taskLabel / taskStatusColor / taskStatusLabel / taskInfo は、一覧の 1 行に出す「名前・状態の色・状態文字・補足情報」を
// タスクの種類ごとに決める関数。isBashTask などは型ガード関数で、true の分岐内では task がその種類の型として扱われる。
function taskLabel(task: UnifiedTask): string {
  if (isBashTask(task)) {
    return formatCommandFirstLine(task.command);
  }
  if (isWorkflowTask(task)) {
    return task.title ?? task.workflowName;
  }
  if (isInternalAgentTask(task)) {
    return task.description || task.agentName;
  }
  return task.description;
}

function taskStatusColor(task: UnifiedTask): string {
  if (isAgentTask(task) && task.isIdle) {
    return theme.text.secondary;
  }
  switch (task.status) {
    case 'running':
      return theme.status.warning;
    case 'paused':
      return theme.text.secondary;
    case 'completed':
      return theme.status.success;
    case 'failed':
    case 'killed':
      return theme.status.error;
    default:
      return theme.text.secondary;
  }
}

function taskStatusLabel(task: UnifiedTask): string {
  if (isBashTask(task)) {
    return task.status === 'running'
      ? 'running'
      : `exited (${task.exitCode ?? '?'})`;
  }
  if (isVideoGenTask(task) && task.serverStatus) {
    return task.serverStatus === 'in_progress'
      ? 'in progress'
      : task.serverStatus;
  }
  if (isAgentTask(task) && task.isIdle) {
    return 'idle';
  }
  return task.status;
}

// 【補足】右端の補足情報。例: シェル→「PID 1234」、サブエージェント→「種類 · 実行中の最後の操作」、
// ワークフロー→「3 agents · 現在のフェーズ名 · 実行中エージェント名 · 最後に使ったツール名」。
// ワークフローでは進捗配列を末尾から探す（[...arr].reverse() で元の配列を壊さずに逆順コピー）ことで最新の状態を得る。
function taskInfo(task: UnifiedTask): string {
  if (isBashTask(task)) {
    return `PID ${task.executionId}`;
  }
  if (isAgentTask(task)) {
    const parts: string[] = [task.agentType];
    const progress = task.progress;
    if (progress?.recentActivity) {
      const running = progress.recentActivity.filter(
        (a) => a.status === 'running',
      );
      if (running.length > 0) {
        const last = running[running.length - 1];
        parts.push(last.displayName ?? last.content);
      }
    }
    return parts.join(' · ');
  }
  if (isInternalAgentTask(task)) {
    return [task.agentName, task.detail ?? task.phase]
      .filter(Boolean)
      .join(' · ');
  }
  if (isWorkflowTask(task)) {
    const currentAgent = [...task.progress]
      .reverse()
      .find(
        (
          item,
        ): item is Extract<WorkflowProgressItem, { type: 'workflow_agent' }> =>
          isWorkflowAgentProgress(item) &&
          (item.state === 'start' || item.state === 'progress'),
      );
    const phase = [...task.progress]
      .reverse()
      .find(isWorkflowPhaseProgress);
    const parts = [`${task.agentCount} agents`];
    if (phase?.title) parts.push(phase.title);
    if (currentAgent?.label) parts.push(currentAgent.label);
    if (currentAgent?.lastToolName) parts.push(currentAgent.lastToolName);
    return parts.join(' · ');
  }
  if (isVideoGenTask(task)) {
    const parts = [VIDEO_GEN_TOOL_NAME];
    if (task.filePath) parts.push(task.filePath);
    return parts.join(' · ');
  }
  return '';
}

// 【補足】停止（kill）できるタスクか。内部エージェントで killable=false が明示されたものだけ停止不可。
function isKillableTask(task: UnifiedTask): boolean {
  return !(isInternalAgentTask(task) && task.killable === false);
}

// 【補足】`Extract<Union, { type: 'x' }>` はユニオン型から type が 'x' のメンバーだけを取り出すユーティリティ型。
// 戻り値の `item is ...` により、find の結果がその具体的な型として扱われる。
function isWorkflowAgentProgress(
  item: WorkflowProgressItem,
): item is Extract<WorkflowProgressItem, { type: 'workflow_agent' }> {
  return item.type === 'workflow_agent';
}

function isWorkflowPhaseProgress(
  item: WorkflowProgressItem,
): item is Extract<WorkflowProgressItem, { type: 'workflow_phase' }> {
  return item.type === 'workflow_phase';
}

// ── TaskRow ──
// タスク一覧の行

function UnifiedTaskRow({
  task,
  index,
  isActive,
}: {
  task: UnifiedTask;
  index: number;
  isActive: boolean;
}) {
  // 【補足】1 行の構成（下の JSX のコメント: Indicator / Label / Status / Info）:
  // 左から「選択記号または番号（3 文字幅）」「タスク名（残りの幅を使い、はみ出たら切り詰め）」
  // 「状態（14 文字幅）」「補足情報（20 文字幅）」。選択中の行は背景色を変える。
  const textColor = isActive ? theme.ui.focus : theme.text.primary;
  const bg = isActive ? theme.background.focus : undefined;

  return (
    <Box flexDirection="row" backgroundColor={bg}>
      {/* Indicator: 3 chars */}
      <Box width={3} flexShrink={0}>
        <Text color={isActive ? theme.ui.focus : theme.text.secondary}>
          {isActive ? `${figures.pointer} ` : `${index + 1}.`}
        </Text>
      </Box>
      {/* Label: fills remaining space */}
      <Box flexGrow={1} flexShrink={1} overflow="hidden" marginRight={1}>
        <Text color={textColor} wrap="truncate">
          {taskLabel(task)}
        </Text>
      </Box>
      {/* Status */}
      <Box flexShrink={0} width={14}>
        <Text color={taskStatusColor(task)}>{taskStatusLabel(task)}</Text>
      </Box>
      {/* Info */}
      <Box flexShrink={0} width={20}>
        <Text
          color={isActive ? theme.ui.focus : theme.text.secondary}
          wrap="truncate"
        >
          {taskInfo(task)}
        </Text>
      </Box>
    </Box>
  );
}

// ── Shell Output View (reused from TasksPanel pattern) ──
// TasksPanel と同じ構成のシェル出力画面

// 【補足】シェル詳細画面で表示する出力の末尾行数と、コマンド本文のプレビュー行数。
const OUTPUT_TAIL_LINES = 9;
const COMMAND_PREVIEW_LINES = 3;

function DetailRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <Box flexDirection="row">
      <Box width={10} flexShrink={0}>
        <Text color={theme.text.secondary}>{label}</Text>
      </Box>
      <Box flexGrow={1} flexShrink={1}>
        {children}
      </Box>
    </Box>
  );
}

function ShellStatusBadge({ task }: { task: BashUnifiedTask }) {
  const exitSuffix =
    task.exitCode === undefined ? '' : ` (exit ${task.exitCode})`;

  switch (task.status) {
    case 'running':
      return <Text color={theme.status.warning}>Running</Text>;
    case 'completed':
      return (
        <Text color={theme.status.success}>Completed{exitSuffix}</Text>
      );
    case 'failed':
      return <Text color={theme.status.error}>Failed{exitSuffix}</Text>;
    case 'killed':
      return <Text color={theme.text.secondary}>Killed{exitSuffix}</Text>;
    default:
      return <Text color={theme.text.secondary}>{task.status}</Text>;
  }
}

function GenericStatusBadge({ task }: { task: UnifiedTask }) {
  if (isAgentTask(task) && task.isIdle) {
    return <Text color={theme.text.secondary}>Idle</Text>;
  }
  switch (task.status) {
    case 'running':
      return <Text color={theme.status.warning}>Running</Text>;
    case 'completed':
      return <Text color={theme.status.success}>Completed</Text>;
    case 'paused':
      return <Text color={theme.text.secondary}>Paused</Text>;
    case 'failed':
      return <Text color={theme.status.error}>Failed</Text>;
    case 'killed':
      return <Text color={theme.text.secondary}>Killed</Text>;
    default:
      return <Text color={theme.text.secondary}>{task.status}</Text>;
  }
}

// 【補足】シェルタスクの詳細画面。出力は ShellExecutionService が書き出すログファイルを 500ms ごとに読み直して表示する
// （ポーリング）。ファイルが読めるまでは task.output（メモリ上の出力）を使う。
// inFlight で読み込みの重複を防ぎ、cancelled で画面を閉じた後の setState（アンマウント後の更新）を防いでいる。
function ShellOutputView({
  task,
  onBack,
}: {
  task: BashUnifiedTask;
  onBack: () => void;
}) {
  const [output, setOutput] = useState<string>(task.output || '');
  const [hasFileOutput, setHasFileOutput] = useState(false);
  const logPath = ShellExecutionService.getOutputFilePath(task.executionId);

  useEffect(() => {
    if (!logPath) return;

    let cancelled = false;
    let inFlight = false;

    const readOnce = () => {
      if (inFlight) return;
      inFlight = true;
      void fsp.readFile(logPath, 'utf-8').then(
        (content) => {
          inFlight = false;
          if (cancelled) return;
          setOutput(content);
          setHasFileOutput(true);
        },
        () => {
          inFlight = false;
        },
      );
    };

    readOnce();
    const interval = setInterval(readOnce, 500);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [task.executionId, logPath]);

  useEffect(() => {
    if (!hasFileOutput) {
      setOutput(task.output || '');
    }
  }, [hasFileOutput, task.output]);

  const runtime = useElapsedTime(task);
  const displayPath = logPath ? tildeifyPath(logPath) : undefined;
  // 【補足】出力の行数を数える。末尾が改行で終わる場合の最後の空要素は数えず、出力が空なら 0 行とする。
  const { lines, lineCount } = useMemo(() => {
    const split = output.split('\n');
    const count = split[split.length - 1] === '' ? split.length - 1 : split.length;
    return { lines: split, lineCount: !output || (count === 1 && split[0] === '') ? 0 : count };
  }, [output]);
  const commandLines = useMemo(() => {
    const rawLines = extractOriginalCommand(task.command).split('\n');
    const preview = rawLines.slice(0, COMMAND_PREVIEW_LINES);
    if (rawLines.length > COMMAND_PREVIEW_LINES) {
      preview[COMMAND_PREVIEW_LINES - 1] =
        `${preview[COMMAND_PREVIEW_LINES - 1]} ${figures.ellipsis}`;
    }
    return preview;
  }, [task.command]);

  const outputInfoParts = [
    lineCount === 0
      ? 'No output'
      : lineCount > OUTPUT_TAIL_LINES
        ? `Last ${OUTPUT_TAIL_LINES} of ${lineCount} lines`
        : `${lineCount} line${lineCount === 1 ? '' : 's'}`,
  ];
  if (displayPath) {
    outputInfoParts.push(`Log: ${displayPath}`);
  }

  return (
    <BaseTabDialog
      title="Shell details"
      tabs={[]}
      activeKey=""
      onTabChange={() => {}}
      onClose={onBack}
    >
      <Box flexDirection="column" marginTop={1}>
        <DetailRow label="Status">
          <ShellStatusBadge task={task} />
        </DetailRow>
        <DetailRow label="Runtime">
          <Text>{runtime}</Text>
        </DetailRow>
        <DetailRow label="Command">
          <Box flexDirection="column">
            {commandLines.map((line, index) => (
              <Text key={index} wrap="truncate">
                {line}
              </Text>
            ))}
          </Box>
        </DetailRow>

        <Box marginTop={1} marginBottom={1}>
          <HorizontalLine />
        </Box>

        <Box flexDirection="column" height={OUTPUT_TAIL_LINES}>
          {lines.slice(-OUTPUT_TAIL_LINES).map((line, i) => (
            <Text key={i} wrap="truncate">
              {line}
            </Text>
          ))}
        </Box>
        <Box marginTop={1}>
          <Text color={theme.text.secondary} dimColor>
            {outputInfoParts.join(' · ')}
          </Text>
        </Box>
      </Box>
    </BaseTabDialog>
  );
}

// 【補足】ワークフロータスクの詳細は WorkflowPanel.tsx に丸ごと任せる薄いラッパー（export して他からも使えるようにしている）。
export function WorkflowTaskDetailView({
  task,
  onBack,
}: {
  task: WorkflowUnifiedTask;
  onBack: () => void;
}) {
  return <WorkflowPanel task={task} onBack={onBack} />;
}

// 【補足】内部エージェント（CLI 自身が裏で動かす管理用エージェント）の詳細画面。状態・名前・種類・フェーズ・結果・エラーを表示するだけで、
// 操作はできない（「Managed by the background service.」と表示）。
function InternalAgentDetailView({
  task,
  onBack,
}: {
  task: InternalAgentUnifiedTask;
  onBack: () => void;
}) {
  return (
    <BaseTabDialog
      title="Background agent details"
      tabs={[]}
      activeKey=""
      onTabChange={() => {}}
      onClose={onBack}
    >
      <Box flexDirection="column" marginTop={1}>
        <DetailRow label="Status">
          <GenericStatusBadge task={task} />
        </DetailRow>
        <DetailRow label="Agent">
          <Text>{task.agentName}</Text>
        </DetailRow>
        <DetailRow label="Type">
          <Text>{task.agentType}</Text>
        </DetailRow>
        {task.phase && (
          <DetailRow label="Phase">
            <Text>{task.phase}</Text>
          </DetailRow>
        )}
        {task.detail && (
          <DetailRow label="Detail">
            <Text wrap="truncate">{task.detail}</Text>
          </DetailRow>
        )}
        {task.result && (
          <DetailRow label="Result">
            <Text wrap="truncate">{task.result}</Text>
          </DetailRow>
        )}
        {task.error && (
          <DetailRow label="Error">
            <Text color={theme.status.error} wrap="truncate">
              {task.error}
            </Text>
          </DetailRow>
        )}
        <Box marginTop={1}>
          <Text color={theme.text.secondary} dimColor>
            Managed by the background service.
          </Text>
        </Box>
      </Box>
    </BaseTabDialog>
  );
}

// ── UnifiedTaskPanel ──
// タスクをまとめて表示するパネル

// 【補足】props: tasks=表示対象の全タスク、onDismissTask=k キー押下時の処理、filterTask=表示するタスクの絞り込み条件、
// title / emptyMessage=見出しと空のときの文言（既定は「Background tasks」「No background tasks.」）。
export interface UnifiedTaskPanelProps {
  tasks: UnifiedTask[];
  onClose?: () => void;
  onDismissTask?: (task: UnifiedTask) => void;
  filterTask?: (task: UnifiedTask) => boolean;
  title?: string;
  emptyMessage?: string;
}

export const UnifiedTaskPanel: React.FC<UnifiedTaskPanelProps> = ({
  tasks,
  onClose,
  onDismissTask,
  filterTask,
  title = 'Background tasks',
  emptyMessage = 'No background tasks.',
}) => {
  const registry = useTaskRegistry();
  // Display order: shell tasks first, then workflows, internal agents, then agent tasks.
  // Memo stabilizes the reference for downstream hook deps.
  // シェルタスク、ワークフロー、内部エージェント、エージェントのタスクの順で表示する。
  // 結果をメモ化し、後続のフックが依存する参照を安定させる。
  const {
    displayTasks,
    shellCount,
    workflowCount,
    internalAgentCount,
    agentCount,
    teammateCount,
    videoCount,
  } = useMemo(() => {
    const visibleTasks = filterTask ? tasks.filter(filterTask) : tasks;
    const shells = visibleTasks.filter(isBashTask);
    const workflows = visibleTasks.filter(isWorkflowTask);
    const internalAgents = visibleTasks.filter(isInternalAgentTask);
    const agents = visibleTasks.filter(isAgentTask);
    const videos = visibleTasks.filter(isVideoGenTask);
    const ordinaryAgents = agents.filter(
      (task) => task.type === 'local_agent',
    );
    const teammates = agents.filter(
      (task) => task.type === 'in_process_teammate',
    );
    return {
      displayTasks: [
        ...shells,
        ...workflows,
        ...internalAgents,
        ...ordinaryAgents,
        ...teammates,
        ...videos,
      ],
      shellCount: shells.length,
      workflowCount: workflows.length,
      internalAgentCount: internalAgents.length,
      agentCount: ordinaryAgents.length,
      teammateCount: teammates.length,
      videoCount: videos.length,
    };
  }, [tasks, filterTask]);

  // 【補足】画面の状態: activeIndex=一覧の選択位置、detailView=今どの画面か（一覧 or 種類別の詳細）、
  // detailTaskId=詳細表示中のタスク ID。詳細対象はオブジェクトではなく ID で持ち、毎回 displayTasks から引き直すことで
  // タスクの最新状態を表示する。タスクが消えた・種類が合わない場合は下の useEffect で一覧に戻す。
  const [activeIndex, setActiveIndex] = useState(0);
  const [detailView, setDetailView] = useState<
    | 'list'
    | 'shell-output'
    | 'agent-detail'
    | 'workflow-detail'
    | 'internal-agent-detail'
  >('list');
  const [detailTaskId, setDetailTaskId] = useState<string | undefined>(
    undefined,
  );

  const clampedIndex = Math.min(activeIndex, Math.max(0, displayTasks.length - 1));
  const selectedTask = displayTasks[clampedIndex];
  const detailTask = detailTaskId
    ? displayTasks.find((task) => task.id === detailTaskId)
    : undefined;
  const shellDetailTask =
    detailView === 'shell-output' && detailTask && isBashTask(detailTask)
      ? detailTask
      : undefined;
  const agentDetailTask =
    detailView === 'agent-detail' && detailTask && isAgentTask(detailTask)
      ? detailTask
      : undefined;
  const workflowDetailTask =
    detailView === 'workflow-detail' && detailTask && isWorkflowTask(detailTask)
      ? detailTask
      : undefined;
  const internalAgentDetailTask =
    detailView === 'internal-agent-detail' &&
    detailTask &&
    isInternalAgentTask(detailTask)
      ? detailTask
      : undefined;
  const isListView =
    detailView === 'list' ||
    (!shellDetailTask &&
      !agentDetailTask &&
      !workflowDetailTask &&
      !internalAgentDetailTask);

  useEffect(() => {
    if (displayTasks.length === 0 && detailView !== 'list') {
      setDetailView('list');
      setDetailTaskId(undefined);
    }
  }, [displayTasks.length, detailView]);

  useEffect(() => {
    if (activeIndex !== clampedIndex) {
      setActiveIndex(clampedIndex);
    }
  }, [activeIndex, clampedIndex]);

  useEffect(() => {
    if (
      detailView === 'list' ||
      shellDetailTask ||
      agentDetailTask ||
      workflowDetailTask ||
      internalAgentDetailTask
    ) {
      return;
    }
    setDetailView('list');
    setDetailTaskId(undefined);
  }, [
    detailView,
    shellDetailTask,
    agentDetailTask,
    workflowDetailTask,
    internalAgentDetailTask,
  ]);

  // 【補足】`() => () => {...}` は「後始末関数を返す effect」。詳細対象が変わる・パネルが閉じるときに、
  // 前のタスクに付けた retainReason（自動削除からの保護）を外す。
  useEffect(
    () => () => {
      if (detailTaskId) {
        registry?.update(detailTaskId, { retainReason: undefined });
      }
    },
    [detailTaskId, registry],
  );

  // 【補足】詳細画面を開く。retainReason='task-detail-view' を付けると、TaskRegistry（core/src/tasks/task-registry.ts）の
  // evictTerminal が終了済みタスクを一定時間後に削除する処理をスキップする。表示中にタスクが消えるのを防ぐため。
  const openDetail = useCallback(
    (
      task: UnifiedTask,
      nextView:
        | 'shell-output'
        | 'agent-detail'
        | 'workflow-detail'
        | 'internal-agent-detail',
    ) => {
      registry?.update(task.id, { retainReason: 'task-detail-view' });
      setDetailTaskId(task.id);
      setDetailView(nextView);
    },
    [registry],
  );

  const closeDetail = useCallback(() => {
    if (detailTaskId) {
      registry?.update(detailTaskId, { retainReason: undefined });
    }
    setDetailTaskId(undefined);
    setDetailView('list');
  }, [detailTaskId, registry]);

  const moveSelection = useCallback(
    (delta: number) => {
      setActiveIndex((prev) =>
        Math.max(0, Math.min(displayTasks.length - 1, prev + delta)),
      );
    },
    [displayTasks.length],
  );

  const isListActive = displayTasks.length > 0 && isListView;

  // 【補足】一覧表示中（isListActive）だけ有効なキー操作: ↑/↓ で選択移動、Enter で種類に応じた詳細画面を開く。
  const actionHandlers = useMemo(
    (): Record<string, ActionHandler> => ({
      'dialog:navigate:up': () => {
        moveSelection(-1);
        return true;
      },
      'dialog:navigate:down': () => {
        moveSelection(1);
        return true;
      },
      'dialog:confirm': () => {
        const task = selectedTask;
        if (!task) return false;
        if (isBashTask(task)) {
          openDetail(task, 'shell-output');
        } else if (isAgentTask(task)) {
          openDetail(task, 'agent-detail');
        } else if (isWorkflowTask(task)) {
          openDetail(task, 'workflow-detail');
        } else if (isInternalAgentTask(task)) {
          openDetail(task, 'internal-agent-detail');
        }
        return true;
      },
    }),
    [moveSelection, selectedTask, openDetail],
  );
  useRegisterActionHandlers('Dialog', actionHandlers, isListActive);

  // 【補足】k / K で選択中のタスクを停止またはクリアする。終了済みタスクは一覧から消えるので、選択位置を 1 つ上へずらす。
  const fallbackHandler = useCallback<ActionHandler>(
    (key) => {
      if (key.sequence === 'k' || key.sequence === 'K') {
        const task = selectedTask;
        if (task) {
          onDismissTask?.(task);
          if (isTerminalStatus(task.status)) {
            setActiveIndex((prev) => Math.max(0, prev - 1));
          }
        }
        return true;
      }
      return false;
    },
    [selectedTask, onDismissTask],
  );
  useRegisterFallbackHandler('Dialog', fallbackHandler, isListActive);

  // Detail views
  // タスクの詳細画面
  if (shellDetailTask) {
    return (
      <Box marginTop={1}>
        <ShellOutputView task={shellDetailTask} onBack={closeDetail} />
      </Box>
    );
  }

  if (agentDetailTask) {
    return (
      <Box marginTop={1}>
        <AgentTaskDetailView task={agentDetailTask} onBack={closeDetail} />
      </Box>
    );
  }

  if (workflowDetailTask) {
    return (
      <Box marginTop={1}>
        <WorkflowTaskDetailView
          task={workflowDetailTask}
          onBack={closeDetail}
        />
      </Box>
    );
  }

  if (internalAgentDetailTask) {
    return (
      <Box marginTop={1}>
        <InternalAgentDetailView
          task={internalAgentDetailTask}
          onBack={closeDetail}
        />
      </Box>
    );
  }

  // Summary counts (single pass)
  // 1回の走査で概要用の件数を数える。
  let runningCount = 0;
  let completedCount = 0;
  let failedCount = 0;
  let pausedCount = 0;
  for (const t of displayTasks) {
    if (t.status === 'running') runningCount++;
    else if (t.status === 'paused') pausedCount++;
    else if (t.status === 'completed') completedCount++;
    else if (t.status === 'failed' || t.status === 'killed') failedCount++;
  }

  const summaryParts: string[] = [];
  if (runningCount > 0) summaryParts.push(`${runningCount} running`);
  if (completedCount > 0) summaryParts.push(`${completedCount} completed`);
  if (failedCount > 0) summaryParts.push(`${failedCount} failed`);
  if (pausedCount > 0) summaryParts.push(`${pausedCount} paused`);
  // 【補足】画面下部のキー操作ヒント。終了済みタスクなら「k clear」、停止できる実行中タスクなら「k kill」を出す。
  const taskDetailHint =
    selectedTask && isBashTask(selectedTask)
      ? SHORTCUT_HINTS.ENTER_OUTPUT
      : 'Enter details';
  const taskDismissHint =
    selectedTask && isTerminalStatus(selectedTask.status)
      ? 'k clear'
      : selectedTask && isKillableTask(selectedTask)
        ? SHORTCUT_HINTS.K_KILL
        : undefined;

  // 【補足】一覧の描画（下の JSX のコメント: Title + summary / Rows — grouped by type with separators の訳）:
  // 見出しと集計（「2 running, 1 completed」など）を表示し、続いてタスクの行を並べる。
  // displayTasks は種類順に並んでいるので、直前の行と type が変わったところで種類の見出し（「Commands (2)」など）を差し込む。
  return (
    <BaseTabDialog
      title=""
      tabs={[]}
      activeKey=""
      onTabChange={() => {}}
      onClose={onClose}
      isActive={isListView}
      extraHints={
        displayTasks.length > 0
          ? [
              { label: SHORTCUT_HINTS.NAVIGATE, order: 20 },
              { label: taskDetailHint, order: 30 },
              ...(taskDismissHint
                ? [{ label: taskDismissHint, order: 50 }]
                : []),
            ]
          : undefined
      }
    >
      {displayTasks.length === 0 ? (
        <Box marginTop={1}>
          <Text color={theme.text.secondary} dimColor>
            {emptyMessage}
          </Text>
        </Box>
      ) : (
        <Box flexDirection="column" marginTop={1}>
          {/* Title + summary */}
          <Text bold color={theme.ui.focus}>
            {title}
          </Text>
          <Text color={theme.text.secondary}>
            {summaryParts.length > 0
              ? summaryParts.join(', ')
              : `${displayTasks.length} task${displayTasks.length > 1 ? 's' : ''}`}
          </Text>

          {/* Rows — grouped by type with separators */}
          {displayTasks.map((task, index) => {
            const prevTask = index > 0 ? displayTasks[index - 1] : null;
            const showSeparator = !prevTask || prevTask.type !== task.type;
            const sectionLabel =
              task.type === 'local_bash'
                ? `Commands (${shellCount})`
                : task.type === 'local_workflow'
                  ? `Workflows (${workflowCount})`
                  : task.type === 'local_video_gen'
                    ? `Videos (${videoCount})`
                    : task.type === 'internal_agent'
                      ? `Background agents (${internalAgentCount})`
                      : isAgentTask(task)
                        ? agentTaskSectionLabel(
                            task,
                            teammateCount,
                            agentCount,
                          )
                        : `Agents (${agentCount})`;
            return (
              <Box key={task.id} flexDirection="column">
                {showSeparator && (
                  <Box flexDirection="row" marginTop={index > 0 ? 1 : 0}>
                    <Box width={3} flexShrink={0} />
                    <Text color={theme.text.secondary} dimColor>
                      {sectionLabel}
                    </Text>
                  </Box>
                )}
                <UnifiedTaskRow
                  task={task}
                  index={index}
                  isActive={index === clampedIndex}
                />
              </Box>
            );
          })}
        </Box>
      )}
    </BaseTabDialog>
  );
};
