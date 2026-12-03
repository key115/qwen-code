/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type WorkflowProgressItem,
  type WorkflowUnifiedTask,
} from '@qwen-code/core';

// 【補足】このファイルの役割: ワークフロー（複数のサブエージェントをフェーズ単位で動かす仕組み）の
// 実行状態 WorkflowUnifiedTask を、TUI 表示用のビューモデル（WorkflowRunView など）に変換する
// 「セレクター」関数群。React コンポーネントから直接イベント列を解釈させず、ここで集計する。
// - task.progress は「フェーズ開始」「エージェントの start/progress/done…」というイベントの時系列ログ。
//   これを index ごとに畳み込み（後のイベントで上書き）して、最新の状態だけを持つ配列にする。
// - 主な呼び出し元: ui/components/WorkflowPanel.tsx（詳細パネル）、ui/components/AgentSessionRail.tsx
//   （サイドのレール要約）、ui/hooks/useWorkflowAgentTranscript.ts。
// 【補足】TypeScript の `type X = {...}` は Java の DTO クラスに近いが、実行時には存在しない型だけの定義。
// `field?: T` は「省略可能（undefined になりうる）」を表す。

// 【補足】1 フェーズ分の表示情報。totalAgents/doneAgents はエージェントイベントから後で集計される。
export type WorkflowPhaseView = {
  id: string;
  index: number;
  title: string;
  detail?: string;
  totalAgents: number;
  doneAgents: number;
  status: 'pending' | 'running' | 'done' | 'error';
};

// 【補足】1 エージェント（ワークフロー内の 1 回の agent() 呼び出し）の表示情報。
// state は core 側イベントの生の状態（start/progress/retry/done/error/skipped）、
// status は UI 用に 5 種へ丸めたもの（start/progress/retry はすべて 'running'）。
// `Extract<Union, {type: 'workflow_agent'}>` はユニオン型から該当メンバーだけを取り出す型演算
// （Java には無い。sealed interface の特定サブクラスを型レベルで選ぶイメージ）。
export type WorkflowAgentView = {
  id: string;
  index: number;
  label: string;
  phaseId?: string;
  phaseTitle?: string;
  state: Extract<WorkflowProgressItem, { type: 'workflow_agent' }>['state'];
  status: 'pending' | 'running' | 'done' | 'error' | 'skipped';
  agentId?: string;
  agentType?: string;
  model?: string;
  promptPreview?: string;
  resultPreview?: string;
  error?: string;
  cached?: boolean;
  skipped?: boolean;
  attempt?: number;
  maxAttempts?: number;
  prompt?: string;
  journalKey?: string;
  tokens?: number;
  toolCalls?: number;
  lastToolName?: string;
  lastToolSummary?: string;
  recentToolActivities?: string[];
  outputPath?: string;
  transcriptPath?: string;
  attemptTranscriptPaths?: string[];
  startedAt?: number;
  lastProgressAt?: number;
  durationMs?: number;
};

// 【補足】ワークフロー 1 実行分の表示用ビュー全体。buildWorkflowRunView() の戻り値。
export type WorkflowRunView = {
  taskId: string;
  runId: string;
  name: string;
  description: string;
  status: WorkflowUnifiedTask['status'];
  elapsedMs: number;
  phases: WorkflowPhaseView[];
  agents: WorkflowAgentView[];
  agentDoneCount: number;
  agentCount: number;
  logs: string[];
  result?: unknown;
  error?: string;
  transcriptDir: string;
};

// 【補足】サイドレール（AgentSessionRail）に 1 行で出す要約。elapsed は "1m05s" のような整形済み文字列。
export type WorkflowRailSummary = {
  label: string;
  description: string;
  status: WorkflowUnifiedTask['status'];
  elapsed: string;
  doneAgents: number;
  agentCount: number;
};

type AgentEvent = Extract<WorkflowProgressItem, { type: 'workflow_agent' }>;
type PhaseEvent = Extract<WorkflowProgressItem, { type: 'workflow_phase' }>;

// 【補足】フェーズ絞り込み UI で「全フェーズ」を表す特殊 ID。実フェーズ ID（"1","2"…）と衝突しない値にしている。
const WORKFLOW_ALL_PHASE_ID = '__all__';

// 【補足】ワークフロータスクから表示用ビューを組み立てる中心関数。手順:
//  1. task.phases（事前宣言されたフェーズ一覧）があれば 1 始まりの番号で仮登録する。
//  2. task.progress のイベントを先頭から順に処理する。
//     - workflow_phase イベント: そのフェーズを登録／上書き（実行時に確定したタイトル等で置き換え）。
//     - workflow_agent イベント: 同じ index のエージェントについて mergeAgentView() で前回値と合成。
//       イベントにしか現れないフェーズ（phaseIndex + phaseTitle）があれば補完登録する。
//  3. エージェントをフェーズごとに振り分け、完了数を数え、derivePhaseStatus() でフェーズ状態を決める。
//  4. 経過時間は、実行中なら now、終了済みなら endTime を基準に startTime からの差で求める。
// now を引数にしているのはテストで時刻を固定するため（既定値は Date.now()）。
export function buildWorkflowRunView(
  task: WorkflowUnifiedTask,
  now = Date.now(),
): WorkflowRunView {
  const phaseByIndex = new Map<number, WorkflowPhaseView>();

  // 【補足】`?? []` は左辺が null/undefined のときだけ右辺を使う演算子（Null 合体演算子）。
  for (const seed of task.phases ?? []) {
    const index = phaseByIndex.size + 1;
    phaseByIndex.set(index, {
      id: String(index),
      index,
      title: seed.title,
      detail: seed.detail,
      totalAgents: 0,
      doneAgents: 0,
      status: 'pending',
    });
  }

  const agentByIndex = new Map<number, WorkflowAgentView>();
  for (const item of task.progress) {
    if (isWorkflowPhaseEvent(item)) {
      phaseByIndex.set(item.index, {
        id: String(item.index),
        index: item.index,
        title: item.title,
        detail: item.detail,
        totalAgents: 0,
        doneAgents: 0,
        status: 'pending',
      });
      continue;
    }
    if (!isWorkflowAgentEvent(item)) continue;
    const previous = agentByIndex.get(item.index);
    agentByIndex.set(item.index, mergeAgentView(previous, agentEventToView(item)));
    if (
      item.phaseIndex !== undefined &&
      item.phaseTitle &&
      !phaseByIndex.has(item.phaseIndex)
    ) {
      phaseByIndex.set(item.phaseIndex, {
        id: String(item.phaseIndex),
        index: item.phaseIndex,
        title: item.phaseTitle,
        totalAgents: 0,
        doneAgents: 0,
        status: 'pending',
      });
    }
  }

  const agents = [...agentByIndex.values()].sort((a, b) => a.index - b.index);
  const phases = [...phaseByIndex.values()].sort((a, b) => a.index - b.index);
  const phaseById = new Map(phases.map((phase) => [phase.id, phase]));
  const agentsByPhase = new Map<string, WorkflowAgentView[]>();

  for (const agent of agents) {
    if (!agent.phaseId) continue;
    const phase = phaseById.get(agent.phaseId);
    if (!phase) continue;
    phase.totalAgents += 1;
    if (agent.status === 'done' || agent.status === 'skipped') {
      phase.doneAgents += 1;
    }
    const bucket = agentsByPhase.get(agent.phaseId);
    if (bucket) bucket.push(agent);
    else agentsByPhase.set(agent.phaseId, [agent]);
  }

  for (const phase of phases) {
    phase.status = derivePhaseStatus(agentsByPhase.get(phase.id) ?? []);
  }

  // 【補足】task.agentCount（core 側の宣言値）とイベントから見えた実数の大きい方を総数とする。
  // まだ開始イベントが届いていないエージェントがあっても総数が過小表示にならないようにするため。
  const fallbackAgentCount = agents.length;
  const agentCount = Math.max(task.agentCount, fallbackAgentCount);
  const agentDoneCount = agents.filter(
    (agent) => agent.status === 'done' || agent.status === 'skipped',
  ).length;

  return {
    taskId: task.id,
    runId: task.workflowRunId,
    name: task.title ?? task.workflowName,
    description: task.description,
    status: task.status,
    elapsedMs: Math.max(
      0,
      (task.status === 'running' || task.status === 'pending'
        ? now
        : task.endTime ?? now) - task.startTime,
    ),
    phases,
    agents,
    agentDoneCount,
    agentCount,
    logs: task.logs,
    result: task.result,
    error: task.error,
    transcriptDir: task.transcriptDir,
  };
}

// 【補足】同じエージェントの前回ビューと新しいイベントから作ったビューを合成する。
// 単純なスプレッド `{...previous, ...next}` だと、next 側で undefined のフィールドが
// 前回の値を消してしまう（progress イベントには prompt 等が載らないことがある）。
// そこで各フィールドを `next.x ?? previous.x` で個別に合成し、「新しい値があれば採用、なければ維持」にしている。
function mergeAgentView(
  previous: WorkflowAgentView | undefined,
  next: WorkflowAgentView,
): WorkflowAgentView {
  if (!previous) return next;
  return {
    ...previous,
    ...next,
    phaseId: next.phaseId ?? previous.phaseId,
    phaseTitle: next.phaseTitle ?? previous.phaseTitle,
    agentId: next.agentId ?? previous.agentId,
    agentType: next.agentType ?? previous.agentType,
    model: next.model ?? previous.model,
    promptPreview: next.promptPreview ?? previous.promptPreview,
    resultPreview: next.resultPreview ?? previous.resultPreview,
    error: next.error ?? previous.error,
    cached: next.cached ?? previous.cached,
    skipped: next.skipped ?? previous.skipped,
    attempt: next.attempt ?? previous.attempt,
    maxAttempts: next.maxAttempts ?? previous.maxAttempts,
    prompt: next.prompt ?? previous.prompt,
    journalKey: next.journalKey ?? previous.journalKey,
    tokens: next.tokens ?? previous.tokens,
    toolCalls: next.toolCalls ?? previous.toolCalls,
    lastToolName: next.lastToolName ?? previous.lastToolName,
    lastToolSummary: next.lastToolSummary ?? previous.lastToolSummary,
    recentToolActivities:
      next.recentToolActivities ?? previous.recentToolActivities,
    outputPath: next.outputPath ?? previous.outputPath,
    transcriptPath: next.transcriptPath ?? previous.transcriptPath,
    attemptTranscriptPaths:
      next.attemptTranscriptPaths ?? previous.attemptTranscriptPaths,
    startedAt: next.startedAt ?? previous.startedAt,
    lastProgressAt: next.lastProgressAt ?? previous.lastProgressAt,
    durationMs: next.durationMs ?? previous.durationMs,
  };
}

// 【補足】パネルで選択中のフェーズに属するエージェントだけを返す。未選択または「全フェーズ」なら全件。
export function filterWorkflowAgentsByPhase(
  view: WorkflowRunView,
  phaseId: string | undefined,
): WorkflowAgentView[] {
  if (!phaseId || phaseId === WORKFLOW_ALL_PHASE_ID) return view.agents;
  return view.agents.filter((agent) => agent.phaseId === phaseId);
}

// 【補足】サイドレール用の要約を作る。内部で buildWorkflowRunView() を丸ごと呼んで必要項目だけ抜き出す。
export function getWorkflowRailSummary(
  task: WorkflowUnifiedTask,
  now = Date.now(),
): WorkflowRailSummary {
  const view = buildWorkflowRunView(task, now);
  return {
    label: view.name,
    description: view.description,
    status: view.status,
    elapsed: formatWorkflowDuration(view.elapsedMs),
    doneAgents: view.agentDoneCount,
    agentCount: view.agentCount,
  };
}

// 【補足】ミリ秒を短い表記に整形する。例: 42000 → "42s"、65000 → "1m05s"、3_900_000 → "1h05m"。
// 1 時間以上では秒を省略する。
export function formatWorkflowDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m${seconds.toString().padStart(2, '0')}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${(minutes % 60).toString().padStart(2, '0')}m`;
}

export function workflowAllPhaseId(): string {
  return WORKFLOW_ALL_PHASE_ID;
}

// 【補足】戻り値型 `item is PhaseEvent` は「型ガード」。true を返した分岐内では item が PhaseEvent 型に
// 絞り込まれ、キャストなしでフィールドにアクセスできる（Java の instanceof パターンマッチに近い）。
function isWorkflowPhaseEvent(item: WorkflowProgressItem): item is PhaseEvent {
  return item.type === 'workflow_phase';
}

function isWorkflowAgentEvent(item: WorkflowProgressItem): item is AgentEvent {
  return item.type === 'workflow_agent';
}

// 【補足】core のエージェントイベントを UI ビューに変換する。状態は done/error/skipped 以外を
// すべて 'running' として扱う（retry 中も実行中扱い）。`(() => {...})()` は即時実行関数で、
// switch の結果を const に代入するための書き方。
function agentEventToView(event: AgentEvent): WorkflowAgentView {
  const status = (() => {
    switch (event.state) {
      case 'done':
        return 'done';
      case 'error':
        return 'error';
      case 'skipped':
        return 'skipped';
      case 'start':
      case 'progress':
      case 'retry':
      default:
        return 'running';
    }
  })();

  return {
    id: String(event.index),
    index: event.index,
    label: event.label,
    phaseId:
      event.phaseIndex === undefined ? undefined : String(event.phaseIndex),
    phaseTitle: event.phaseTitle,
    state: event.state,
    status,
    agentId: event.agentId,
    agentType: event.agentType,
    model: event.model,
    promptPreview: event.promptPreview,
    resultPreview: event.resultPreview,
    error: event.error,
    cached: event.cached,
    skipped: event.skipped,
    attempt: event.attempt,
    maxAttempts: event.maxAttempts,
    prompt: event.prompt,
    journalKey: event.journalKey,
    tokens: event.tokens,
    toolCalls: event.toolCalls,
    lastToolName: event.lastToolName,
    lastToolSummary: event.lastToolSummary,
    recentToolActivities: event.recentToolActivities,
    outputPath: event.outputPath,
    transcriptPath: event.transcriptPath,
    attemptTranscriptPaths: event.attemptTranscriptPaths,
    startedAt: event.startedAt,
    lastProgressAt: event.lastProgressAt,
    durationMs: event.durationMs,
  };
}

// 【補足】フェーズの状態を所属エージェントから導出する。優先順位:
// 1 つでも error → 'error' / エージェント 0 件 → 'pending' / 全員 done か skipped → 'done' / それ以外 → 'running'。
function derivePhaseStatus(
  agents: WorkflowAgentView[],
): WorkflowPhaseView['status'] {
  if (agents.some((agent) => agent.status === 'error')) return 'error';
  if (agents.length === 0) return 'pending';
  if (
    agents.every(
      (agent) => agent.status === 'done' || agent.status === 'skipped',
    )
  ) {
    return 'done';
  }
  return 'running';
}
