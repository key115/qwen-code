/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: バックグラウンドで実行中のタスク（シェルコマンド・サブエージェント・チームメイト・
// ワークフロー・メモリー整理などの内部エージェント）を、ステータス表示用の短い項目（種類・タイトル・詳細）に変換する。
// 主な呼び出し元: components/StatusDisplay.tsx（画面下部の状態表示）、ui/AppContainer.tsx、utils/tuiSnapshot.ts。
// UnifiedTask は core パッケージで定義される「種類の異なるタスクをまとめたユニオン型」で、
// isBashTask / isAgentTask などの型ガード関数で種類を判別してから個別のプロパティを読む。
import stripAnsi from 'strip-ansi';
import {
  isAgentTask,
  isActiveStatus,
  isBashTask,
  isInternalAgentTask,
  isWorkflowTask,
  type InternalAgentUnifiedTask,
  type UnifiedTask,
} from '@qwen-code/core';

// 【補足】表示上のタスク種別。Memory は自動メモリー更新、Dream は自動の記憶整理（auto-dream）を行う内部エージェント。
export type BackgroundTaskStatusKind =
  | 'Bash'
  | 'Subagent'
  | 'Teammate'
  | 'Workflow'
  | 'Memory'
  | 'Dream'
  | 'Task';

export interface BackgroundTaskStatusItem {
  id: string;
  kind: BackgroundTaskStatusKind;
  title: string;
  detail?: string;
}

// 【補足】excludeAgentSessionRailTasks: true なら、エージェント一覧（AgentSessionRail）側に別途表示される
// タスク（サブエージェント・ワークフロー・メモリー/ドリーム）を除外し、同じタスクの二重表示を防ぐ。
export interface BackgroundTaskStatusInput {
  tasks?: readonly UnifiedTask[];
  excludeAgentSessionRailTasks?: boolean;
}

// 【補足】内部エージェントのうち、エージェント一覧に表示する対象（自動ドリームと自動メモリー）かを判定する型ガード。
// id と agentType の両方が一致した場合だけ true にする。
export function isAgentSessionRailInternalTask(
  task: UnifiedTask,
): task is InternalAgentUnifiedTask {
  if (!isInternalAgentTask(task)) return false;
  return (
    (task.id === 'internal-auto-dream' && task.agentType === 'dream') ||
    (task.id === 'internal-auto-memory' && task.agentType === 'memory')
  );
}

function isAgentSessionRailTask(task: UnifiedTask): boolean {
  return (
    isAgentTask(task) ||
    isWorkflowTask(task) ||
    isAgentSessionRailInternalTask(task)
  );
}

// 【補足】バックグラウンド実行のシェルコマンドは、終了コードを取得するために
// 「(\n<元のコマンド>\n); __code=$?; ...」の形に包まれて保存される。表示には元のコマンドだけを使いたいので、
// 正規表現でその中身を取り出す（形が違えばそのまま返す）。
function extractOriginalCommand(command: string): string {
  const match = command.match(/^\(\n([\s\S]*?)\n\); __code=\$\?;/);
  return match ? match[1] : command;
}

function firstLine(value: string): string {
  return value.trim().split('\n')[0]?.trim() || value.trim();
}

// 【補足】表示用にテキストを 1 行へ整える: ANSI 色コード除去 → 制御文字を空白に置換 → 連続する空白を 1 つに → 前後の空白除去。
function cleanText(value: string): string {
  return stripAnsi(value)
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// 【補足】実行中の状態で、かつバックグラウンド化されているタスクだけを対象にする。
// `'isBackgrounded' in task` はそのプロパティを持つ種類のタスクかを調べる演算子。
// プロパティを持たない種類（常にバックグラウンドで動くもの）は無条件で対象になる。
function isLiveBackgroundTask(task: UnifiedTask): boolean {
  return (
    isActiveStatus(task.status) &&
    (!('isBackgrounded' in task) || task.isBackgrounded)
  );
}

// 【補足】タスクの種類ごとに見出しに使う文字列を選ぶ。シェルならコマンドの 1 行目、
// ワークフローならタイトルかワークフロー名、エージェントなら説明文か名前。
function taskTitle(task: UnifiedTask): string {
  if (isBashTask(task)) {
    return (
      cleanText(firstLine(extractOriginalCommand(task.command))) ||
      cleanText(task.description)
    );
  }
  if (isWorkflowTask(task)) {
    return cleanText(task.title ?? task.workflowName);
  }
  if (isAgentTask(task)) {
    return cleanText(task.description || task.agentName);
  }
  if (isInternalAgentTask(task)) {
    return cleanText(task.description || task.agentName);
  }
  return cleanText(
    (task as { description?: string }).description ?? 'Background task',
  );
}

function taskKind(task: UnifiedTask): BackgroundTaskStatusKind {
  if (isBashTask(task)) return 'Bash';
  if (isWorkflowTask(task)) return 'Workflow';
  if (isAgentTask(task)) {
    return task.type === 'in_process_teammate' ? 'Teammate' : 'Subagent';
  }
  if (isInternalAgentTask(task)) {
    if (task.agentType === 'memory') return 'Memory';
    if (task.agentType === 'dream') return 'Dream';
  }
  return 'Task';
}

function taskDetail(task: UnifiedTask): string | undefined {
  if (isAgentTask(task)) return cleanText(task.agentType);
  if (isInternalAgentTask(task)) {
    return task.detail ? cleanText(task.detail) : cleanText(task.phase ?? '');
  }
  if (isWorkflowTask(task)) {
    const parts = [
      `${task.agentCount} agent${task.agentCount === 1 ? '' : 's'}`,
    ];
    if (task.totalToolCalls > 0) {
      parts.push(
        `${task.totalToolCalls} tool${task.totalToolCalls === 1 ? '' : 's'}`,
      );
    }
    return parts.join(', ');
  }
  return undefined;
}

// 【補足】メモリーとドリームが同時に動いているときは 2 行に分けず「Memory · Dreaming」の 1 項目にまとめる。
// まとめた項目は、2 つのうち先に現れた位置に置き、残りの項目の順序は保つ。
function combineMemoryAndDreamItems(
  items: BackgroundTaskStatusItem[],
): BackgroundTaskStatusItem[] {
  const memoryIndex = items.findIndex((item) => item.kind === 'Memory');
  const dreamIndex = items.findIndex((item) => item.kind === 'Dream');
  if (memoryIndex === -1 || dreamIndex === -1) {
    return items;
  }

  const memory = items[memoryIndex];
  const dream = items[dreamIndex];
  const insertAt = Math.min(memoryIndex, dreamIndex);
  const combined: BackgroundTaskStatusItem = {
    id: `${memory.id}+${dream.id}`,
    kind: 'Memory',
    title: 'Memory · Dreaming',
  };

  return [
    ...items.slice(0, insertAt),
    combined,
    ...items.filter((_, index) => index > insertAt && index !== memoryIndex && index !== dreamIndex),
  ];
}

// 【補足】外部に公開する入口。手順: 1. 実行中のバックグラウンドタスクに絞る → 2. 必要ならエージェント一覧の対象を除外
// → 3. 表示項目に変換 → 4. メモリーとドリームを統合。
// 引数の `tasks = []` は分割代入の既定値で、undefined のときに空配列を使う。
export function buildBackgroundTaskStatusItems({
  tasks = [],
  excludeAgentSessionRailTasks = false,
}: BackgroundTaskStatusInput): BackgroundTaskStatusItem[] {
  const liveTasks = tasks.filter(isLiveBackgroundTask);

  const items: BackgroundTaskStatusItem[] = liveTasks
    .filter(
      (task) =>
        !excludeAgentSessionRailTasks || !isAgentSessionRailTask(task),
    )
    .map((task) => ({
      id: task.id,
      kind: taskKind(task),
      title: taskTitle(task),
      detail: taskDetail(task),
    }));

  return combineMemoryAndDreamItems(items);
}

// 【補足】表示される項目数だけが必要な場合の簡易関数（件数バッジなどに使う）。
export function getBackgroundTaskStatusCount(
  input: BackgroundTaskStatusInput,
): number {
  return buildBackgroundTaskStatusItems(input).length;
}
