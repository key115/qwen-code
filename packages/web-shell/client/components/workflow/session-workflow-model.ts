// 【補足】このファイルの役割: セッションの「プラン（todo 一覧）」「ツール呼び出し（ACPToolCall）」
// 「デーモンが報告するタスク（サブエージェント実行など）」の 3 つを突き合わせ、
// ワークフロー表示用の派生データ（projection）を 1 回の計算でまとめて作る純粋ロジック。
// - buildSessionWorkflowProjection() の呼び出し元: client/App.tsx、
//   client/components/messages/PlanExecutionView.tsx。
// - 結果（SessionWorkflowProjection）の利用先: ./SessionWorkflowCockpit.tsx、
//   ./SessionWorkflowInspector.tsx、client/components/artifacts/ArtifactPanel.tsx。
// - タスク索引（TaskExecutionIndex）の構築は ../messages/taskExecutionIndex.ts。
// React に依存しないため、描画コンポーネント側は結果を読むだけでよい。
import type {
  DaemonSessionAgentTaskStatus,
  DaemonSessionTaskStatus,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall, TodoItem } from '../../adapters/types';
import { isSubAgentToolCall } from '../../adapters/toolClassification';
import {
  createTaskExecutionIndex,
  getActiveAgentsFromIndex,
  getPlanNodeStateFromIndex,
  nestedTasksFromIndex,
  todoIdOf,
  type PlanNodeStatus,
  type TaskExecutionIndex,
} from '../messages/taskExecutionIndex';

// 【補足】ワークフロー画面が必要とする派生データ一式。Map はすべて ReadonlyMap 型で公開し、
// 利用側（描画コンポーネント）が誤って書き換えないようにしている（実体は通常の Map）。
export interface SessionWorkflowProjection {
  /**
   * The task execution index this projection was built from, so a surface
   * rendering per-tool live status (the graph's executions) reuses the one
   * build instead of raising its own.
   *
   * 日本語
   * この projection の元になったタスク実行索引。ツールごとのライブ状態を描画する画面
   * （グラフ上の各実行）が自前で索引を作り直さず、この 1 回分の構築結果を再利用できるようにする。
   */
  taskIndex: TaskExecutionIndex;
  // 【補足】todo ID から todo 本体を引く対応表。
  todosById: ReadonlyMap<string, TodoItem>;
  // 【補足】エージェントタスク ID → それを起動したツール呼び出し（サブエージェント起動ツール）。
  toolsByTaskId: ReadonlyMap<string, ACPToolCall>;
  // 【補足】todo ID → その todo に紐づくツール呼び出し群（最上位のツールのみ）。
  toolsByTodo: ReadonlyMap<string, readonly ACPToolCall[]>;
  /** Tool calls whose `todo_id` is missing or points outside the plan. （`todo_id` が無い、またはプラン外を指しているツール呼び出し） */
  unassignedTools: readonly ACPToolCall[];
  // 【補足】todo ID → その配下（入れ子の subTools 含む）にあるサブエージェント起動ツール。
  agentToolsByTodo: ReadonlyMap<string, readonly ACPToolCall[]>;
  // 【補足】ツール呼び出しオブジェクト自体をキーにした逆引き（参照の同一性で比較される）。
  tasksByTool: ReadonlyMap<ACPToolCall, DaemonSessionAgentTaskStatus>;
  // 【補足】todo ID → プランノードの状態（実行状態 + 要対応フラグ attention）。
  states: ReadonlyMap<string, { status: PlanNodeStatus; attention: boolean }>;
  /**
   * Steps each step unblocks. Derived here so the inspector does not rescan
   * every todo's `blockedBy` to answer the same question the graph already
   * answers for its edges.
   *
   * 日本語
   * 各ステップが「ブロック解除する」ステップ一覧（依存の逆向き）。ここで導出しておくことで、
   * グラフが辺（edge）の描画で既に答えている問いに対し、インスペクターが全 todo の
   * `blockedBy` を再走査しなくて済む。
   */
  dependentsByTodo: ReadonlyMap<string, readonly TodoItem[]>;
  // 【補足】要対応（失敗・許可待ち等）の todo、実行中エージェント、
  // 紐づいた全エージェントの開始時刻降順リスト（activity）、完了数と進捗率、
  // 全体ステータスの i18n キーと表示トーン。
  attentionTodos: readonly TodoItem[];
  activeAgents: readonly DaemonSessionAgentTaskStatus[];
  activity: readonly DaemonSessionAgentTaskStatus[];
  completedCount: number;
  progressPercent: number;
  // 【補足】文字列リテラルのユニオン型にしておくと、t() に渡すキーのタイプミスを型で防げる。
  taskStatusI18nKey:
    | 'workflow.task.attention'
    | 'workflow.task.running'
    | 'workflow.task.completed'
    | 'workflow.task.waitingExecution';
  taskStatusTone: 'attention' | 'running' | 'completed' | 'waiting';
}

/**
 * Index lookup in place of a linear scan per tool. `rootByToolCallId` holds
 * exactly the parent-less agent tasks keyed by `toolUseId`, and
 * `childrenByParentId` preserves task order within a parent, so both branches
 * return what the previous `tasks.find` over the whole list returned.
 *
 * 日本語
 * ツールごとに線形探索する代わりに索引で引く。`rootByToolCallId` は親を持たないエージェント
 * タスクだけを `toolUseId` をキーに保持し、`childrenByParentId` は親ごとにタスクの順序を保つので、
 * どちらの分岐も以前のリスト全体への `tasks.find` と同じ結果を返す。
 * 【補足】parentAgentId が undefined なら最上位ツール（ルート）として、そうでなければ
 * 親エージェントの子タスクの中から toolUseId が一致するものを探す。
 */
function taskForTool(
  tool: ACPToolCall,
  taskIndex: TaskExecutionIndex,
  parentAgentId: string | undefined,
): DaemonSessionAgentTaskStatus | undefined {
  if (parentAgentId === undefined) {
    return taskIndex.rootByToolCallId.get(tool.callId);
  }
  return taskIndex.childrenByParentId
    .get(parentAgentId)
    ?.find((task) => task.toolUseId === tool.callId);
}

// 【補足】入れ子のツール呼び出し（subTools）を深さ優先で平坦な配列にする（自分自身も含む）。
function flattenTools(tools: readonly ACPToolCall[]): ACPToolCall[] {
  const result: ACPToolCall[] = [];
  const visit = (tool: ACPToolCall) => {
    result.push(tool);
    for (const child of tool.subTools ?? []) visit(child);
  };
  for (const tool of tools) visit(tool);
  return result;
}

// 【補足】ツール群に紐づくエージェントタスク（ルート + 子孫）を ID で重複排除して集める。
function linkedAgentTasks(
  tools: readonly ACPToolCall[],
  taskIndex: TaskExecutionIndex,
): DaemonSessionAgentTaskStatus[] {
  const linked = new Map<string, DaemonSessionAgentTaskStatus>();
  for (const tool of tools) {
    const root = taskForTool(tool, taskIndex, undefined);
    if (root) linked.set(root.id, root);
    for (const { task } of nestedTasksFromIndex(tool, taskIndex)) {
      linked.set(task.id, task);
    }
  }
  return [...linked.values()];
}

// 【補足】ツールツリーを再帰的にたどり、サブエージェント起動ツールとデーモンのタスクを双方向に対応付ける。
// 子ツールを訪問するときは「直近の祖先エージェントのタスク ID」を親として渡すので、
// サブエージェントの中で起動されたサブエージェント（入れ子）も正しく親子で照合できる。
function linkAgentTools(
  tools: readonly ACPToolCall[],
  taskIndex: TaskExecutionIndex,
): {
  toolsByTaskId: Map<string, ACPToolCall>;
  tasksByTool: Map<ACPToolCall, DaemonSessionAgentTaskStatus>;
} {
  const toolsByTaskId = new Map<string, ACPToolCall>();
  const tasksByTool = new Map<ACPToolCall, DaemonSessionAgentTaskStatus>();
  const visit = (tool: ACPToolCall, parentAgentId: string | undefined) => {
    const task = isSubAgentToolCall(tool)
      ? taskForTool(tool, taskIndex, parentAgentId)
      : undefined;
    if (task) {
      toolsByTaskId.set(task.id, tool);
      tasksByTool.set(tool, task);
    }
    for (const child of tool.subTools ?? []) {
      visit(child, task?.id ?? parentAgentId);
    }
  };
  for (const tool of tools) visit(tool, undefined);
  return { toolsByTaskId, tasksByTool };
}

// 【補足】projection の構築本体。処理の流れ:
//   1. タスク索引を 1 回だけ作る。
//   2. ツールを todo_id で todo ごとにグループ化（不明なものは unassignedTools へ）。
//   3. 各 todo の状態（states）を計算。
//   4. blockedBy を逆向きにして dependentsByTodo を作る（自己参照・存在しない ID は無視）。
//   5. ツール ⇔ エージェントタスクの対応付けと、関連エージェントの収集。
//   6. 要対応・実行中・完了数から全体ステータスと進捗率を決める。
export function buildSessionWorkflowProjection(
  todos: readonly TodoItem[],
  tools: readonly ACPToolCall[],
  tasks: readonly DaemonSessionTaskStatus[],
): SessionWorkflowProjection {
  // Built once and threaded through. Every helper below used to rebuild it —
  // `getPlanNodeState` per todo, `nestedTasksForTool` per tool — which made
  // the projection O((todos + tools) x tasks) for an index that only ever
  // depends on `tasks`.
  // 一度だけ構築して各処理に引き回す。以前は下のヘルパーそれぞれが作り直しており
  // （todo ごとの `getPlanNodeState`、ツールごとの `nestedTasksForTool`）、`tasks` にしか
  // 依存しない索引のために projection 全体が O((todos + tools) x tasks) になっていた。
  const taskIndex = createTaskExecutionIndex(tasks);
  const todosById = new Map(todos.map((todo) => [todo.id, todo]));
  const toolsByTodo = new Map<string, ACPToolCall[]>();
  const agentToolsByTodo = new Map<string, ACPToolCall[]>();
  const unassignedTools: ACPToolCall[] = [];
  for (const tool of tools) {
    const todoId = todoIdOf(tool);
    if (!todoId || !todosById.has(todoId)) {
      // The graph renders these in its unassigned bucket; derived here so
      // the shared projection and the graph agree on one grouping walk.
      // グラフはこれらを「未割り当て」枠に描画する。ここで導出することで、共有 projection と
      // グラフが同じ 1 回のグルーピング走査結果で一致する。
      unassignedTools.push(tool);
      continue;
    }
    const group = toolsByTodo.get(todoId) ?? [];
    group.push(tool);
    toolsByTodo.set(todoId, group);
    // 【補足】サブエージェント起動ツールは入れ子の内側にもあり得るので平坦化してから抽出する。
    const agentTools = flattenTools([tool]).filter(isSubAgentToolCall);
    if (agentTools.length > 0) {
      agentToolsByTodo.set(todoId, [
        ...(agentToolsByTodo.get(todoId) ?? []),
        ...agentTools,
      ]);
    }
  }
  const states = new Map(
    todos.map((todo) => [
      todo.id,
      getPlanNodeStateFromIndex(
        todo,
        todosById,
        toolsByTodo.get(todo.id) ?? [],
        taskIndex,
      ),
    ]),
  );
  const dependentsByTodo = new Map<string, TodoItem[]>();
  for (const todo of todos) {
    // 【補足】new Set(...) で blockedBy の重複 ID を除いてから逆引き表に登録する。
    for (const dependencyId of new Set(todo.blockedBy ?? [])) {
      if (dependencyId === todo.id || !todosById.has(dependencyId)) continue;
      const dependents = dependentsByTodo.get(dependencyId) ?? [];
      dependents.push(todo);
      dependentsByTodo.set(dependencyId, dependents);
    }
  }
  const { toolsByTaskId, tasksByTool } = linkAgentTools(tools, taskIndex);
  // 【補足】2 つの経路（索引からの関連付けと linkAgentTools の結果）で見つかったエージェントを
  // ID をキーにした Map で統合し、重複を除く。
  const linkedAgents = new Map(
    linkedAgentTasks(tools, taskIndex).map((task) => [task.id, task]),
  );
  for (const task of tasksByTool.values()) linkedAgents.set(task.id, task);
  const agents = [...linkedAgents.values()];
  const attentionTodos = todos.filter((todo) => states.get(todo.id)?.attention);
  // The overview strip's exact tally (live tasks plus the transcript
  // fallback for in-flight tool calls with no live daemon task), so the
  // inspector summary and the strip report the same "Active agents" count
  // for the same session instead of live-only vs fallback divergence.
  // 概要ストリップと同じ正確な集計（ライブタスク + ライブなデーモンタスクを持たない実行中ツール
  // 呼び出しに対するトランスクリプト由来のフォールバック）。これにより、同じセッションについて
  // インスペクターの要約とストリップが同じ「Active agents」数を報告し、
  // 「ライブのみ」と「フォールバック込み」で食い違わない。
  const activeAgents = getActiveAgentsFromIndex(tools, taskIndex);
  const completedCount = todos.filter(
    (todo) => todo.status === 'completed',
  ).length;
  const hasActiveExecution =
    activeAgents.length > 0 ||
    todos.some((todo) => {
      const status = states.get(todo.id)?.status;
      return status === 'running' || status === 'in_progress';
    });
  // 【補足】全体ステータスの優先順位: 要対応 > 実行中 > すべて完了 > 実行待ち。
  // 注意: todos が空のとき completedCount === todos.length（0 === 0）なので 'completed' になる。
  const taskStatusI18nKey =
    attentionTodos.length > 0
      ? 'workflow.task.attention'
      : hasActiveExecution
        ? 'workflow.task.running'
        : completedCount === todos.length
          ? 'workflow.task.completed'
          : 'workflow.task.waitingExecution';
  const taskStatusTone =
    attentionTodos.length > 0
      ? 'attention'
      : hasActiveExecution
        ? 'running'
        : completedCount === todos.length
          ? 'completed'
          : 'waiting';

  return {
    taskIndex,
    todosById,
    toolsByTaskId,
    toolsByTodo,
    unassignedTools,
    agentToolsByTodo,
    tasksByTool,
    states,
    dependentsByTodo,
    attentionTodos,
    activeAgents,
    activity: [...agents].sort((a, b) => b.startTime - a.startTime),
    completedCount,
    progressPercent:
      todos.length === 0
        ? 0
        : Math.floor((completedCount / todos.length) * 100),
    taskStatusI18nKey,
    taskStatusTone,
  };
}

// 【補足】インスペクターで最初に選択する todo を決める。
// 優先順: 要対応の先頭 → 実行中の先頭 → 未完了の先頭 → 先頭の todo（空なら undefined）。
// `?.` と `??` の連鎖で「見つからなければ次の候補へ」を表現している。
export function getDefaultWorkflowTodoId(
  todos: readonly TodoItem[],
  projection: SessionWorkflowProjection,
): string | undefined {
  return (
    projection.attentionTodos[0]?.id ??
    todos.find((todo) => {
      const status = projection.states.get(todo.id)?.status;
      return status === 'running' || status === 'in_progress';
    })?.id ??
    todos.find((todo) => todo.status !== 'completed')?.id ??
    todos[0]?.id
  );
}

// 【補足】タスク状態から i18n キーを組み立てる。`as const` によりテンプレートリテラル型
// （例: 'workflow.status.running'）として推論され、t() のキー型チェックに通る。
export function workflowTaskStatusKey(
  status: DaemonSessionAgentTaskStatus['status'],
) {
  return `workflow.status.${status}` as const;
}

// 【補足】エージェント名などからアバター用のイニシャル（頭文字）を作る。
// 英数字・ひらがな/カタカナ・ハングル・CJK 漢字以外を空白に置き換えて単語分割し、
// 2 語以上なら先頭 2 語の頭文字、1 語なら先頭 3 文字（数字は除く）、何も残らなければ 'AG'。
// 例: "code reviewer" → "CR"、"planner" → "PLA"。
export function workflowInitials(value: string): string {
  const words = value
    .replace(/[^A-Za-z0-9\u3040-\u30ff\uac00-\ud7af\u4e00-\u9fff ]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length > 1) {
    return words
      .slice(0, 2)
      .map((word) => word[0])
      .join('')
      .toUpperCase();
  }
  return (
    value
      .replace(/[^A-Za-z\u3040-\u30ff\uac00-\ud7af\u4e00-\u9fff]/g, '')
      .slice(0, 3)
      .toUpperCase() || 'AG'
  );
}

// 【補足】タイムスタンプ（ミリ秒）を「時:分」表記にする。未指定や 0 は '--:--'。
export function workflowClock(timestamp?: number, language?: string): string {
  if (!timestamp) return '--:--';
  // The app's language, not the browser's: a zh UI in an en browser rendered
  // its activity timestamps in the browser's convention.
  // ブラウザではなくアプリの言語設定を使う: 以前は英語ブラウザ上の中国語 UI で、
  // アクティビティの時刻がブラウザの慣習で表示されていた。
  return new Date(timestamp).toLocaleTimeString(language ? [language] : [], {
    hour: '2-digit',
    minute: '2-digit',
  });
}
