import type {
  DaemonSessionAgentTaskStatus,
  DaemonSessionTaskStatus,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall, TodoItem } from '../../adapters/types';
import { isSubAgentToolCall } from '../../adapters/toolClassification';
import { getAgentDisplayStatus, isAgentCancelled } from './toolFormatting';

/**
 * Shared task-execution lookups for the plan surfaces. Extracted from
 * `PlanExecutionView` so the workflow projection (`session-workflow-model`)
 * and the graph (`PlanExecutionView`) both depend on this module instead of
 * on each other, and so one build of the index can be threaded from the
 * projection into every consumer in a single render.
 *
 * 日本語
 * プラン（計画）表示面で共有する、タスク実行の検索ロジック。`PlanExecutionView` から切り出したもの。
 * これによりワークフロー射影（`session-workflow-model`）とグラフ（`PlanExecutionView`）が
 * 互いに依存せず、どちらもこのモジュールに依存する形になる。また、1 回の描画の中で
 * 射影から各利用側へ、一度だけ構築したインデックスを受け渡せる。
 *
 * 【補足】このファイルの役割（全体像）:
 * - 入力は 2 系統: (a) トランスクリプト上のツール呼び出し（ACPToolCall。Agent ツールでサブエージェントを起動した記録）、
 *   (b) デーモンからポーリングしたライブのタスク一覧（DaemonSessionTaskStatus）。
 * - 両者を toolUseId（= ツール呼び出しの callId）で突き合わせ、プランの各ステップ（todo）や
 *   エージェントの状態（実行中・一時停止・失敗・要注意など）を算出する。
 * - 呼び出し元: ./PlanExecutionView.tsx、../workflow/session-workflow-model.ts。
 *
 * 以下の PlanNodeStatus はプランのノード（todo 1 件）の表示状態を表す文字列リテラルのユニオン型。
 */
export type PlanNodeStatus =
  | 'running'
  | 'paused'
  | 'completed'
  | 'blocked'
  | 'in_progress'
  | 'ready';

// 【補足】タスク一覧から作る検索用インデックス:
// - rootByToolCallId: 親を持たない（最上位の）エージェントタスクを、起動したツール呼び出し ID で引く表。
// - childrenByParentId: 親エージェント ID → 子エージェントタスクの配列。
// - nestedByRootId: nestedTasksFromIndex() の計算結果キャッシュ（ルート ID → 子孫一覧）。
//   ReadonlyMap ではなく可変 Map なのは、後から遅延的に書き込むため。
export interface TaskExecutionIndex {
  rootByToolCallId: ReadonlyMap<string, DaemonSessionAgentTaskStatus>;
  childrenByParentId: ReadonlyMap<string, DaemonSessionAgentTaskStatus[]>;
  nestedByRootId: Map<
    string,
    Array<{ task: DaemonSessionAgentTaskStatus; depth: number }>
  >;
}

// 【補足】O(タスク数) でインデックスを構築する。エージェント以外のタスク（シェル等）は無視。
// 最上位タスクは toolUseId が無いもの・同じ toolUseId の 2 件目以降を捨てる（先勝ち）。
export function createTaskExecutionIndex(
  tasks: readonly DaemonSessionTaskStatus[],
): TaskExecutionIndex {
  const rootByToolCallId = new Map<string, DaemonSessionAgentTaskStatus>();
  const childrenByParentId = new Map<string, DaemonSessionAgentTaskStatus[]>();
  for (const task of tasks) {
    if (task.kind !== 'agent') continue;
    if (task.parentAgentId == null) {
      if (!task.toolUseId || rootByToolCallId.has(task.toolUseId)) continue;
      rootByToolCallId.set(task.toolUseId, task);
      continue;
    }
    const siblings = childrenByParentId.get(task.parentAgentId) ?? [];
    siblings.push(task);
    childrenByParentId.set(task.parentAgentId, siblings);
  }
  return {
    rootByToolCallId,
    childrenByParentId,
    nestedByRootId: new Map(),
  };
}

export function taskForTool(
  tool: ACPToolCall,
  taskIndex: TaskExecutionIndex,
): DaemonSessionAgentTaskStatus | undefined {
  return taskIndex.rootByToolCallId.get(tool.callId);
}

// 【補足】ツール呼び出し 1 件の実行状態を決める優先順位:
// 1. ライブのデーモンタスクがあればその status（running / paused / completed / failed など）。
// 2. 永続化された rawOutput.status が 'paused' ならそれ（再生時に一時停止を復元するため）。
// 3. キャンセル済みなら 'cancelled'、それ以外は ./toolFormatting.ts の getAgentDisplayStatus() の結果。
// 戻り値は string なので、呼び出し側は 'running' / 'in_progress' / 'paused' / 'failed' / 'cancelled' 等を文字列比較する。
export function executionStatus(
  tool: ACPToolCall,
  taskIndex: TaskExecutionIndex,
): string {
  const liveStatus = taskForTool(tool, taskIndex)?.status;
  if (liveStatus) return liveStatus;
  const persistedStatus =
    tool.rawOutput && typeof tool.rawOutput === 'object'
      ? (tool.rawOutput as Record<string, unknown>)['status']
      : undefined;
  if (persistedStatus === 'paused') return persistedStatus;
  return isAgentCancelled(tool) ? 'cancelled' : getAgentDisplayStatus(tool);
}

/**
 * Whether an executionStatus counts toward the overview strip's "Active
 * agents". Deliberately the same statuses that make
 * `getPlanNodeStateFromIndex` render a node running/paused: the live task
 * statuses ('running' / 'paused') plus the transcript 'in_progress' that
 * `executionStatus` reports for an in-flight tool call with no live daemon
 * task — so the strip and the node badges never contradict each other.
 *
 * 日本語
 * executionStatus が、概要ストリップの「アクティブなエージェント」に数えられる状態かどうか。
 * `getPlanNodeStateFromIndex` がノードを実行中/一時停止として描画する状態と意図的に同じにしている。
 * すなわち、ライブタスクの状態（'running' / 'paused'）に加え、ライブのデーモンタスクが無い
 * 進行中のツール呼び出しに対して `executionStatus` が返すトランスクリプト由来の 'in_progress'。
 * これにより、ストリップとノードのバッジが食い違うことがない。
 */
function isAgentExecutionActive(status: string): boolean {
  return (
    status === 'running' || status === 'in_progress' || status === 'paused'
  );
}

// 【補足】ツール呼び出しに対応するルートタスク配下の子孫タスクを、深さ（depth: 子=1, 孫=2…）付きで
// 深さ優先・兄弟は元の順序で列挙する。再帰の代わりに明示的なスタックを使い、
// 子を逆順に積むことで pop 時に元の順序で取り出せるようにしている。
// visited により親子関係の循環があっても無限ループしない。結果は nestedByRootId にキャッシュする。
// `stack.pop()!` の `!` は「空でないことは while 条件で保証済み」という非 null アサーション。
export function nestedTasksFromIndex(
  tool: ACPToolCall,
  taskIndex: TaskExecutionIndex,
): Array<{ task: DaemonSessionAgentTaskStatus; depth: number }> {
  const root = taskForTool(tool, taskIndex);
  if (!root) return [];
  const cached = taskIndex.nestedByRootId.get(root.id);
  if (cached) return cached;

  const nested: Array<{
    task: DaemonSessionAgentTaskStatus;
    depth: number;
  }> = [];
  const visited = new Set([root.id]);
  const stack = (taskIndex.childrenByParentId.get(root.id) ?? [])
    .slice()
    .reverse()
    .map((task) => ({ task, depth: 1 }));
  while (stack.length > 0) {
    const entry = stack.pop()!;
    if (visited.has(entry.task.id)) continue;
    visited.add(entry.task.id);
    nested.push(entry);
    const descendants = taskIndex.childrenByParentId.get(entry.task.id) ?? [];
    for (let index = descendants.length - 1; index >= 0; index--) {
      stack.push({ task: descendants[index], depth: entry.depth + 1 });
    }
  }
  taskIndex.nestedByRootId.set(root.id, nested);
  return nested;
}

// 【補足】インデックスを持たない呼び出し元向けの簡易版（毎回インデックスを作り直す）。
export function nestedTasksForTool(
  tool: ACPToolCall,
  tasks: readonly DaemonSessionTaskStatus[],
): Array<{ task: DaemonSessionAgentTaskStatus; depth: number }> {
  return nestedTasksFromIndex(tool, createTaskExecutionIndex(tasks));
}

/**
 * Deliberately uncached. Keying on the tool object would be wrong the moment
 * a reused object gains a sub-tool — `appendSubTool` mutates `subTools` in
 * place — and the only thing standing between that and a stale render is
 * `useMessages`' prefix-reuse rule in another module. The callers' own
 * derivations are memoized, so the repetition this would remove is bounded to
 * a single derivation; a silent wrong subtree is not worth that.
 *
 * 日本語
 * あえてキャッシュしない。ツールオブジェクトをキーにすると、再利用されたオブジェクトに
 * サブツールが追加された瞬間に誤りになる（`appendSubTool` は `subTools` をその場で書き換える）。
 * しかも、それが古い描画につながるのを防いでいるのは別モジュールにある `useMessages` の
 * 先頭部分再利用ルールだけである。呼び出し側の導出処理はそれぞれメモ化されているので、
 * キャッシュで省ける重複は 1 回の導出分に限られる。黙って誤ったサブツリーを出すリスクに見合わない。
 *
 * 【補足】処理: トランスクリプト上のツール呼び出しの subTools を再帰的にたどり、
 * サブエージェント起動（isSubAgentToolCall）だけを深さ付きで集める（ライブタスクではなく記録側の木）。
 */
export function nestedAgentToolsForTool(
  tool: ACPToolCall,
): Array<{ tool: ACPToolCall; depth: number }> {
  const result: Array<{ tool: ACPToolCall; depth: number }> = [];
  const visit = (parent: ACPToolCall, depth: number) => {
    for (const child of parent.subTools ?? []) {
      if (!isSubAgentToolCall(child)) continue;
      result.push({ tool: child, depth });
      visit(child, depth + 1);
    }
  };
  visit(tool, 1);
  return result;
}

/**
 * The execution status observed for every agent under one tool: the tool's
 * own execution, every nested live task, and every nested transcript agent.
 * An agent observed through BOTH a live task and a persisted transcript tool
 * (a nested task whose toolUseId matches the nested tool's callId) counts
 * once, keeping the actionable observation: getAttentionAgentTool opens the
 * failed/cancelled surface when either reports one, so the tally must agree
 * with the affordance. getPlanNodeStateFromIndex decides attention on
 * exactly these statuses and the cockpit's attention stats tally them, so
 * the triage strip and the queue can never contradict each other.
 *
 * 日本語
 * 1 つのツール配下の全エージェントについて観測された実行状態を返す。対象はツール自身の実行、
 * 入れ子のすべてのライブタスク、入れ子のすべてのトランスクリプト上のエージェント。
 * ライブタスクと永続化されたトランスクリプトのツールの *両方* で観測されたエージェント
 * （入れ子タスクの toolUseId が入れ子ツールの callId と一致するもの）は 1 回だけ数え、
 * 対処が必要な方の観測を残す。getAttentionAgentTool はどちらか一方でも失敗/キャンセルを
 * 報告していればその画面を開くので、集計もその操作と一致していなければならない。
 * getPlanNodeStateFromIndex はちょうどこれらの状態で「要注意（attention）」を判定し、
 * コックピットの要注意統計もこれを集計するので、トリアージ用ストリップとキューが食い違うことはない。
 *
 * 【補足】record() は同じエージェントキーに複数の観測がある場合、最初の値を基本としつつ、
 * 後から failed / cancelled が来たらそれで上書きする（失敗・キャンセルを優先して残す）。
 * キーは 'task:<タスクID>' または 'tool:<callId>' で、ライブタスクがあるものはタスク ID に寄せて重複を防ぐ。
 */
function attentionAgentStatuses(
  tool: ACPToolCall,
  taskIndex: TaskExecutionIndex,
): string[] {
  const byAgent = new Map<string, string>();
  const record = (agentKey: string, status: string) => {
    const existing = byAgent.get(agentKey);
    if (
      existing === undefined ||
      (existing !== 'failed' &&
        existing !== 'cancelled' &&
        (status === 'failed' || status === 'cancelled'))
    ) {
      byAgent.set(agentKey, status);
    }
  };
  const root = taskForTool(tool, taskIndex);
  record(
    root ? `task:${root.id}` : `tool:${tool.callId}`,
    executionStatus(tool, taskIndex),
  );
  const liveTaskIdByToolCallId = new Map<string, string>();
  for (const { task } of nestedTasksFromIndex(tool, taskIndex)) {
    record(`task:${task.id}`, task.status);
    if (task.toolUseId) liveTaskIdByToolCallId.set(task.toolUseId, task.id);
  }
  for (const { tool: nestedTool } of nestedAgentToolsForTool(tool)) {
    const liveTaskId = liveTaskIdByToolCallId.get(nestedTool.callId);
    record(
      liveTaskId ? `task:${liveTaskId}` : `tool:${nestedTool.callId}`,
      executionStatus(nestedTool, taskIndex),
    );
  }
  return [...byAgent.values()];
}

/**
 * Same agent-status walk as {@link attentionAgentStatuses}, for callers that
 * hold the raw task list instead of a prebuilt index (the cockpit's stats
 * strip, which must tally exactly what the attention queue shows).
 *
 * 日本語
 * {@link attentionAgentStatuses} と同じエージェント状態の走査を、構築済みインデックスではなく
 * 生のタスク一覧を持つ呼び出し元向けに提供する（要注意キューの表示とぴったり同じ数を
 * 集計しなければならない、コックピットの統計ストリップ）。
 */
export function getAttentionAgentStatuses(
  tool: ACPToolCall,
  tasks: readonly DaemonSessionTaskStatus[],
): string[] {
  return attentionAgentStatuses(tool, createTaskExecutionIndex(tasks));
}

// 【補足】ライブタスクが無い（例: 過去セッションの再生）進行中ツール呼び出しから、
// DaemonSessionAgentTaskStatus 形の「代役」オブジェクトを作る。id は 'tool:<callId>'。
// `...(depth === undefined ? {} : { depth })` は条件付きでプロパティを含めるスプレッド構文の慣用句
// （undefined のプロパティ自体を作らないため）。
function transcriptAgentTask(
  tool: ACPToolCall,
  status: string,
  depth?: number,
): DaemonSessionAgentTaskStatus {
  return {
    kind: 'agent',
    id: `tool:${tool.callId}`,
    label: tool.title || String(tool.args?.description ?? 'Agent'),
    description:
      typeof tool.args?.description === 'string' ? tool.args.description : '',
    status: status === 'paused' ? 'paused' : 'running',
    startTime: 0,
    runtimeMs: 0,
    isBackgrounded: false,
    toolUseId: tool.callId,
    ...(depth === undefined ? {} : { depth }),
  };
}

// 【補足】ツールがアクティブならライブタスク（あれば）か代役を返し、非アクティブなら undefined。
function activeAgentEntry(
  tool: ACPToolCall,
  taskIndex: TaskExecutionIndex,
  depth?: number,
): DaemonSessionAgentTaskStatus | undefined {
  const status = executionStatus(tool, taskIndex);
  if (!isAgentExecutionActive(status)) return undefined;
  const liveTask = taskForTool(tool, taskIndex);
  if (liveTask) return liveTask;
  return transcriptAgentTask(tool, status, depth);
}

/**
 * One entry per agent the overview strip reports as active, and the single
 * source the workflow inspector summary counts: the live daemon task when
 * one exists, otherwise a transcript-derived stand-in for an in-flight tool
 * call with no live task (the replay shape). The walk mirrors the node
 * badges (executionStatus), so the strip, the badges, and the inspector can
 * never contradict each other. An agent observed through BOTH a live task
 * and a persisted transcript tool counts once (dedup by toolUseId).
 *
 * 日本語
 * 概要ストリップがアクティブとして報告するエージェントごとに 1 エントリ。ワークフローの
 * インスペクター要約が数える唯一の情報源でもある。ライブのデーモンタスクがあればそれを、
 * 無ければライブタスクを持たない進行中ツール呼び出しから作ったトランスクリプト由来の代役
 * （再生時の形）を使う。走査はノードのバッジ（executionStatus）と同じなので、ストリップ・バッジ・
 * インスペクターが食い違うことはない。ライブタスクと永続化されたトランスクリプトのツールの
 * 両方で観測されたエージェントは 1 回だけ数える（toolUseId で重複排除）。
 */
export function getActiveAgents(
  tools: readonly ACPToolCall[],
  tasks: readonly DaemonSessionTaskStatus[],
): DaemonSessionAgentTaskStatus[] {
  return getActiveAgentsFromIndex(tools, createTaskExecutionIndex(tasks));
}

/**
 * {@link getActiveAgents} for callers that already hold an index. Building the
 * index is O(tasks); doing it per todo and per tool — as the workflow
 * projection used to — makes the walk O((todos + tools) x tasks) for a result
 * that never varies with the todo or the tool.
 *
 * 日本語
 * すでにインデックスを持つ呼び出し元向けの {@link getActiveAgents}。インデックスの構築は
 * O(タスク数) かかる。以前のワークフロー射影のように todo ごと・ツールごとに構築すると、
 * todo やツールによって変わらない結果のために走査が O((todo 数 + ツール数) × タスク数) になってしまう。
 *
 * 【補足】ツールごとに: (1) ツール自身、(2) 入れ子のライブタスクのうち running / paused のもの、
 * (3) ライブタスクと対応しない入れ子のトランスクリプト上のエージェント、の順に集める。
 * `(toolUseId): toolUseId is string => ...` は filter に型ガードを渡し、結果の型を string[] に絞る書き方。
 */
export function getActiveAgentsFromIndex(
  tools: readonly ACPToolCall[],
  taskIndex: TaskExecutionIndex,
): DaemonSessionAgentTaskStatus[] {
  const active: DaemonSessionAgentTaskStatus[] = [];
  for (const tool of tools) {
    const root = activeAgentEntry(tool, taskIndex);
    if (root) active.push(root);
    const nestedLiveTasks = nestedTasksFromIndex(tool, taskIndex);
    for (const { task } of nestedLiveTasks) {
      if (task.status === 'running' || task.status === 'paused') {
        active.push(task);
      }
    }
    const liveNestedToolUseIds = new Set(
      nestedLiveTasks
        .map(({ task }) => task.toolUseId)
        .filter((toolUseId): toolUseId is string => toolUseId !== undefined),
    );
    for (const { tool: nestedTool, depth } of nestedAgentToolsForTool(tool)) {
      if (liveNestedToolUseIds.has(nestedTool.callId)) continue;
      const nested = activeAgentEntry(nestedTool, taskIndex, depth);
      if (nested) active.push(nested);
    }
  }
  return active;
}

// 【補足】プランのノード（todo 1 件）の表示状態と、要注意フラグ（配下に失敗/キャンセルがあるか）を決める。
// tools はその todo に紐づくツール呼び出し（todoIdOf() で対応付けられたもの）。判定の優先順位:
// 1. いずれかのツールが running / in_progress → 'running'
// 2. いずれかが paused → 'paused'
// 3. todo 自体が completed → 'completed'（完了済みなので attention は常に false）
// 4. blockedBy に未完了の todo がある → 'blocked'（存在しない ID は無視）
// 5. todo が in_progress → 'in_progress'、それ以外 → 'ready'
export function getPlanNodeStateFromIndex(
  todo: TodoItem,
  todosById: ReadonlyMap<string, TodoItem>,
  tools: readonly ACPToolCall[],
  taskIndex: TaskExecutionIndex,
): { status: PlanNodeStatus; attention: boolean } {
  const executionStatuses = tools.map((tool) =>
    executionStatus(tool, taskIndex),
  );
  const attention = tools.some((tool) =>
    attentionAgentStatuses(tool, taskIndex).some(
      (status) => status === 'failed' || status === 'cancelled',
    ),
  );
  if (
    executionStatuses.includes('running') ||
    executionStatuses.includes('in_progress')
  )
    return { status: 'running', attention };
  if (executionStatuses.includes('paused'))
    return { status: 'paused', attention };
  if (todo.status === 'completed')
    return { status: 'completed', attention: false };
  const blocked = (todo.blockedBy ?? []).some(
    (id) => todosById.has(id) && todosById.get(id)?.status !== 'completed',
  );
  if (blocked) return { status: 'blocked', attention };
  if (todo.status === 'in_progress')
    return { status: 'in_progress', attention };
  return { status: 'ready', attention };
}

// 【補足】生のタスク一覧を受け取る版（内部でインデックスを作ってから getPlanNodeStateFromIndex を呼ぶ）。
export function getPlanNodeState(
  todo: TodoItem,
  todosById: ReadonlyMap<string, TodoItem>,
  tools: readonly ACPToolCall[],
  tasks: readonly DaemonSessionTaskStatus[],
): { status: PlanNodeStatus; attention: boolean } {
  return getPlanNodeStateFromIndex(
    todo,
    todosById,
    tools,
    createTaskExecutionIndex(tasks),
  );
}

/** The plan step a tool call was issued for, when it declares one. （ツール呼び出しが対象として宣言しているプランのステップ ID。宣言が無ければ undefined） */
// 【補足】ツール引数 args.todo_id が空でない文字列のときだけ採用する（LLM が生成した引数なので型を実行時に確認する）。
export function todoIdOf(tool: ACPToolCall): string | undefined {
  const value = tool.args?.todo_id;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * A clickable stand-in for a live agent task that has no transcript tool
 * call, so the graph's nested execution rows can still open its panel.
 *
 * 日本語
 * トランスクリプト上にツール呼び出しを持たないライブのエージェントタスクについて、
 * クリック可能な代役のツール呼び出しを作る。これによりグラフの入れ子実行行からも、そのパネルを開ける。
 *
 * 【補足】タスク状態 → ツール状態の変換: failed → 'failed'、running / paused → 'in_progress'、
 * それ以外 → 'completed'。toolUseId が無いと callId を作れないので undefined を返す。
 */
export function toolForNestedTask(
  task: DaemonSessionAgentTaskStatus,
): ACPToolCall | undefined {
  if (!task.toolUseId) return undefined;
  const status: ACPToolCall['status'] =
    task.status === 'failed'
      ? 'failed'
      : task.status === 'running' || task.status === 'paused'
        ? 'in_progress'
        : 'completed';
  return {
    callId: task.toolUseId,
    toolName: 'Agent',
    title: task.label,
    args: { description: task.description },
    status,
    rawOutput: { type: 'task_execution', status: task.status },
  };
}

// 【補足】要注意（失敗/キャンセル）のエージェントを開くためのツール呼び出しを選ぶ。探索順:
// 1. 入れ子のライブタスクのうち、最後に現れた failed / cancelled のもの（対応するトランスクリプトのツール、無ければ代役）。
// 2. 入れ子のトランスクリプト上のツールのうち、最後に現れた failed / cancelled のもの。
// 3. ツール自身が failed / cancelled ならツール自身。いずれも無ければ undefined。
// `[...配列].reverse()` はコピーしてから反転する（reverse は元配列を破壊的に変更するため）。
export function getAttentionAgentTool(
  tool: ACPToolCall,
  tasks: readonly DaemonSessionTaskStatus[],
): ACPToolCall | undefined {
  const taskIndex = createTaskExecutionIndex(tasks);
  const nestedTools = nestedAgentToolsForTool(tool);
  const nestedToolByCallId = new Map(
    nestedTools.map(({ tool: nestedTool }) => [nestedTool.callId, nestedTool]),
  );
  const failedTask = [...nestedTasksFromIndex(tool, taskIndex)]
    .reverse()
    .find(
      ({ task }) => task.status === 'failed' || task.status === 'cancelled',
    )?.task;
  if (failedTask?.toolUseId) {
    return (
      nestedToolByCallId.get(failedTask.toolUseId) ??
      toolForNestedTask(failedTask)
    );
  }
  const failedTool = [...nestedTools].reverse().find(({ tool: nestedTool }) => {
    const status = executionStatus(nestedTool, taskIndex);
    return status === 'failed' || status === 'cancelled';
  })?.tool;
  if (failedTool) return failedTool;
  const status = executionStatus(tool, taskIndex);
  if (status === 'failed' || status === 'cancelled') return tool;
  return undefined;
}
