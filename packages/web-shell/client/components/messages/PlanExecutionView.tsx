import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import type { DaemonSessionTaskStatus } from '@qwen-code/sdk/daemon';
import type { ACPToolCall, TodoItem } from '../../adapters/types';
import { isSubAgentToolCall } from '../../adapters/toolClassification';
import { useI18n } from '../../i18n';
import { useTranscriptRenderMode } from '../../transcriptRenderMode';
import { formatRuntime } from '../../utils/formatRuntime';
import {
  getAgentDescription,
  getSubagentDetailsUnavailableReason,
  sanitizeControlChars,
} from './toolFormatting';
import {
  executionStatus,
  nestedAgentToolsForTool,
  nestedTasksFromIndex,
  taskForTool,
  toolForNestedTask,
  type PlanNodeStatus,
} from './taskExecutionIndex';
import type { SessionWorkflowProjection } from '../workflow/session-workflow-model';
import { buildSessionWorkflowProjection } from '../workflow/session-workflow-model';
import styles from './PlanExecutionView.module.css';

// 【補足】このファイルの役割: エージェントが立てた「計画（plan）」の TODO 一覧を、依存関係付きの
// DAG（有向非巡回グラフ）として描画する UI。各ステップ（ノード）に、そのステップを実行している
// サブエージェント（subagent）のツール呼び出しや実行状況（実行時間・トークン数など）を重ねて表示する。
// - 呼び出し元:
//   - packages/web-shell/client/components/messages/TasksStatusMessage.tsx（タスク状況メッセージ内）
//   - packages/web-shell/client/components/messages/ToolApproval.tsx（計画承認時のプレビュー。tools/tasks は空）
//   - packages/web-shell/client/components/workflow/SessionWorkflowCockpit.tsx（ワークフロー画面。projection と selection を共有）
// - ステップの状態や集計は ../workflow/session-workflow-model.ts の buildSessionWorkflowProjection() と
//   ./taskExecutionIndex.ts が算出し、このファイルは主に「層（layer）分け」「辺（edge）の SVG 経路計算」
//   「選択・ホバーのハイライト」「詳細パネル」を担う。
// - 依存関係が無い計画は単純なリスト（flatList）として表示し、依存がある場合のみグラフ表示する。

// The task-execution lookups this view used to own now live in
// `taskExecutionIndex` so the workflow projection can share them without a
// circular import. Re-exported here to keep this module's public surface
// stable for its existing importers (tests included).
//
// 日本語
// 以前このビューが持っていたタスク実行の検索関数群は、ワークフローのプロジェクション（projection）が
// 循環 import なしで共有できるよう `taskExecutionIndex` に移した。既存の import 元（テストを含む）に
// 対してこのモジュールの公開 API を変えないため、ここで再エクスポート（re-export）している。
export {
  createTaskExecutionIndex,
  getActiveAgents,
  getActiveAgentsFromIndex,
  getAttentionAgentStatuses,
  getAttentionAgentTool,
  getPlanNodeState,
  getPlanNodeStateFromIndex,
  nestedAgentToolsForTool,
  nestedTasksFromIndex,
  nestedTasksForTool,
  todoIdOf,
} from './taskExecutionIndex';
export type { PlanNodeStatus, TaskExecutionIndex } from './taskExecutionIndex';

// 【補足】描画する 1 本の依存辺。from は依存先（先に終わるべきステップ）、to は依存元のステップ ID、
// d は SVG <path> の d 属性（描画コマンド文字列）。
interface PlanEdgePath {
  from: string;
  to: string;
  d: string;
}

interface PlanGraphLayout {
  width: number;
  height: number;
  edges: PlanEdgePath[];
  /**
   * How many stacked return lanes the layer-spanning edges needed. The canvas
   * reserves bottom padding for them so a lane never runs under a node.
   *
   * 日本語
   * 層をまたぐ（2 層以上離れた）辺のために必要になった、積み重ねの迂回レーン数。
   * キャンバスはこの分だけ下側に余白を確保し、レーンがノードの下を通らないようにする。
   */
  lanes: number;
}

// 【補足】実測前の初期レイアウト（幅・高さ 1、辺なし）。useLayoutEffect 内の measure() が実測値で置き換える。
const EMPTY_GRAPH_LAYOUT: PlanGraphLayout = {
  width: 1,
  height: 1,
  edges: [],
  lanes: 0,
};

/** Vertical distance between two stacked layer-spanning return lanes. （積み重なった層またぎの迂回レーン同士の縦方向の間隔） */
const EDGE_LANE_HEIGHT = 9;
/** Corner radius where an orthogonal edge turns. （直角に曲がる辺の角の丸め半径） */
const EDGE_CORNER = 6;
/**
 * Widest horizontal shoulder a layer-spanning edge runs before turning down
 * into its return lane. It is a ceiling, never a floor: a narrow gutter takes
 * half of its own run instead. See the router for why.
 *
 * 日本語
 * 層をまたぐ辺が、迂回レーンへ向けて下に曲がる前に水平に進む「肩（shoulder）」の最大幅。
 * これは上限であって下限ではない: 狭い隙間（gutter）では、その隙間の水平距離の半分を代わりに使う。
 * 理由は経路計算（measure 内のルーター）側のコメントを参照。
 */
const EDGE_SHOULDER = 24;

// 【補足】描画する依存辺の上限。これを超えると SVG を丸ごと省略し（描画コスト対策）、
// 代わりに「辺を非表示にした」旨の通知と、各ノード上の依存チップで依存関係を示す。
const MAX_RENDERED_PLAN_EDGES = 500;

/**
 * Status is carried by a glyph as well as a colour so the graph survives
 * colour-blindness, high-contrast mode, and a greyscale screenshot. Every
 * surface showing plan status uses the same glyph for the same status.
 *
 * 日本語
 * 状態は色だけでなく記号（glyph）でも表すことで、色覚多様性、ハイコントラストモード、
 * グレースケールのスクリーンショットでもグラフが読めるようにする。計画の状態を表示する
 * すべての画面で、同じ状態には同じ記号を使う。
 * 【補足】⋯=「⋯」(blocked)、○=「○」(ready)、◐=「◐」(実行中)、‖=「‖」(一時停止)、✓=「✓」(完了)。
 */
export const PLAN_STATUS_GLYPH: Record<PlanNodeStatus, string> = {
  blocked: '\u22ef',
  ready: '\u25cb',
  in_progress: '\u25d0',
  running: '\u25d0',
  paused: '\u2016',
  completed: '\u2713',
};

// 【補足】TODO を依存関係（blockedBy）に基づいて「層（layer）」に分ける。グラフの列に相当する。
// アルゴリズムは Kahn 法によるトポロジカルソート（topological sort）:
// 1. 自己参照や存在しない ID を除いた依存集合から、各ノードの入次数（indegree = 未完了の依存数）と
//    逆向きの依存リスト（dependents: このノードに依存しているノード）を作る。
// 2. 入次数 0 のノードをキューに入れ、取り出すたびに依存先の深さを「自分の深さ + 1」以上に更新し、
//    入次数を 1 減らして 0 になったらキューに追加する（最長経路の深さ = 層番号になる）。
// 3. 循環依存などで入次数が 0 にならなかったノードは、最大深さ + 1 の最後の層にまとめる。
// 4. 元の todos の順序を保ったまま、深さごとの配列に振り分けて返す。
// 例: A, B(blockedBy A), C(blockedBy A, B) → [[A], [B], [C]]
export function layerPlanTodos(todos: readonly TodoItem[]): TodoItem[][] {
  const byId = new Map(todos.map((todo) => [todo.id, todo]));
  const indegrees = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  const depths = new Map<string, number>();

  for (const todo of byId.values()) {
    const dependencies = new Set(
      (todo.blockedBy ?? []).filter(
        (dependencyId) => dependencyId !== todo.id && byId.has(dependencyId),
      ),
    );
    indegrees.set(todo.id, dependencies.size);
    depths.set(todo.id, 0);
    for (const dependencyId of dependencies) {
      const children = dependents.get(dependencyId) ?? [];
      children.push(todo.id);
      dependents.set(dependencyId, children);
    }
  }

  const queue = [...byId.keys()].filter((id) => indegrees.get(id) === 0);
  for (let index = 0; index < queue.length; index++) {
    const id = queue[index];
    const nextDepth = (depths.get(id) ?? 0) + 1;
    for (const dependentId of dependents.get(id) ?? []) {
      depths.set(
        dependentId,
        Math.max(depths.get(dependentId) ?? 0, nextDepth),
      );
      const remaining = (indegrees.get(dependentId) ?? 1) - 1;
      indegrees.set(dependentId, remaining);
      if (remaining === 0) queue.push(dependentId);
    }
  }

  let maxDepth = 0;
  for (const depth of depths.values()) maxDepth = Math.max(maxDepth, depth);
  for (const [id, remaining] of indegrees) {
    if (remaining > 0) depths.set(id, maxDepth + 1);
  }

  const layers: TodoItem[][] = [];
  for (const todo of todos) {
    const depth = depths.get(todo.id) ?? 0;
    // 【補足】`??=` は「左辺が null/undefined のときだけ代入」する演算子。層の配列を遅延生成している。
    (layers[depth] ??= []).push(todo);
  }
  return layers;
}

// 【補足】ステップ状態 → i18n キー。`as const` によりテンプレートリテラル型として推論され、
// t() に渡せる翻訳キー型になる。
function statusKey(status: PlanNodeStatus) {
  return `planExecution.status.${status}` as const;
}

// 【補足】サブエージェント実行（ツール呼び出し / タスク）の状態文字列 → i18n キー。未知の状態は「準備完了」扱い。
function executionStatusKey(status: string) {
  switch (status) {
    case 'running':
    case 'in_progress':
      return 'tasks.running';
    case 'paused':
      return 'tasks.paused';
    case 'completed':
      return 'tasks.completed';
    case 'failed':
      return 'tasks.failed';
    case 'cancelled':
      return 'tasks.cancelled';
    default:
      return 'planExecution.status.ready';
  }
}

// 【補足】計画実行ビュー本体。props:
// - todos: 計画のステップ一覧（blockedBy で依存を表す）
// - tools: トランスクリプト上のツール呼び出し（サブエージェント起動など）。ステップへの割り当てに使う
// - tasks: デーモンから届くライブのタスク状況（実行時間・トークン数・最近の活動など）
// - onOpenSubagent: サブエージェント詳細を開くコールバック（未指定なら実行行のボタンは無効）
// - selection: 外部（ワークフロー画面）と選択状態を同期したい場合に渡す「制御コンポーネント」用の値
export function PlanExecutionView({
  todos,
  tools,
  tasks,
  projection: sharedProjection,
  onOpenSubagent,
  hideTitle = false,
  selection,
  showStepDetails = true,
}: {
  todos: readonly TodoItem[];
  tools: readonly ACPToolCall[];
  tasks: readonly DaemonSessionTaskStatus[];
  /**
   * A host that already derives the workflow projection (the cockpit, which
   * mounts this graph beside the inspector) passes its own, so the whole
   * surface shares one projection — and one task-execution index — per
   * render instead of each component privately rebuilding both. Standalone
   * mounts derive it from `todos` / `tools` / `tasks` here.
   *
   * 日本語
   * すでにワークフローのプロジェクションを算出しているホスト（このグラフをインスペクターの隣に
   * 配置するコックピット画面）は自分のものを渡す。これにより画面全体が 1 回の描画につき 1 つの
   * プロジェクション（と 1 つのタスク実行インデックス）を共有し、各コンポーネントが個別に作り直さずに済む。
   * 単独で配置された場合は、ここで `todos` / `tools` / `tasks` から算出する。
   */
  projection?: SessionWorkflowProjection;
  onOpenSubagent?: (tool: ACPToolCall) => void;
  /**
   * Drop the "Plan execution" caption when the host already titles the region.
   * The locate control stays either way — it is an action, not a label.
   *
   * 日本語
   * ホストがすでにこの領域に見出しを付けている場合、「計画の実行」という見出しを省く。
   * 「現在位置へ移動」ボタンはどちらの場合も残す（ラベルではなく操作だから）。
   */
  hideTitle?: boolean;
  /** Lets a larger host keep graph selection in sync with an adjacent detail surface. （より大きなホストが、グラフの選択状態を隣接する詳細表示と同期できるようにする） */
  selection?: {
    value: string | undefined;
    onChange: (todoId: string | undefined) => void;
  };
  /** The full Workflow canvas renders selected-step detail in the right panel. （完全なワークフロー画面では、選択ステップの詳細を右パネルに表示する。その場合は false にしてこのビュー内の詳細パネルを出さない） */
  showStepDetails?: boolean;
}) {
  const { t } = useI18n();
  // 【補足】document モード = `/export html` などの読み取り専用トランスクリプト描画。
  // この場合はノードの選択（ボタン）を無効にし、依存関係はチップで見える形で示す。
  const documentMode = useTranscriptRenderMode() === 'document';
  const projection = useMemo(
    () =>
      sharedProjection ?? buildSessionWorkflowProjection(todos, tools, tasks),
    [sharedProjection, tasks, todos, tools],
  );
  const taskIndex = projection.taskIndex;

  // Grouping, node states, counts and dependents all come from the shared
  // projection — one derivation per render across every workflow surface.
  // Only the graph-specific layering and topology serialization are derived
  // here, so a hover — which only flips `data-focused` / `data-active` —
  // re-renders without re-running the topological sort or the serialization.
  // `todos` arrives with a stable identity from `useStableArray`, and the
  // projection rebuilds whenever the transcript does, so the memo tracks
  // content rather than defeating itself on fresh array identities.
  //
  // 日本語
  // グループ分け、ノード状態、件数、依存元（dependents）はすべて共有プロジェクションから得る。
  // これにより全ワークフロー画面で、描画 1 回につき導出は 1 回で済む。ここで導出するのは
  // グラフ固有の層分けとトポロジーのシリアライズ（文字列化）だけなので、ホバー（`data-focused` /
  // `data-active` を切り替えるだけ）による再描画ではトポロジカルソートやシリアライズを再実行しない。
  // `todos` は `useStableArray` によって安定した同一性（identity）で渡され、プロジェクションは
  // トランスクリプトが変わるたびに作り直されるので、useMemo は毎回新しい配列で無効化されることなく
  // 内容の変化を追跡できる。
  const { todosById, toolsByTodo, states: statesByTodo } = projection;
  const unassigned = projection.unassignedTools;
  const completedCount = projection.completedCount;
  const progressPercent = projection.progressPercent;
  const activeAgentCount = projection.activeAgents.length;
  const attentionCount = projection.attentionTodos.length;
  const {
    stepNumberByTodo,
    topology,
    dependencyIdsByTodo,
    topologyKey,
    dependencyCount,
    hasDependencies,
    drawsDependencyEdges,
    layers,
    layerByTodo,
    dependentsByTodo,
  } = useMemo(() => {
    // The step number addresses a step in the inspector list and in the
    // dependency chips, so the graph shows the same number or the three
    // surfaces name the same step differently.
    //
    // 日本語
    // ステップ番号は、インスペクターの一覧と依存チップでステップを指し示すのに使う。
    // グラフも同じ番号を表示しないと、3 つの画面で同じステップが別々の名前で呼ばれてしまう。
    const stepNumberByTodo = new Map(
      todos.map((todo, index) => [todo.id, index + 1]),
    );
    const topology = todos.map((todo): [string, string[]] => [
      todo.id,
      [...new Set(todo.blockedBy ?? [])].filter(
        (dependencyId) =>
          dependencyId !== todo.id && projection.todosById.has(dependencyId),
      ),
    ]);
    // 【補足】topology は [ステップID, 有効な依存ID[]] の配列（重複・自己参照・存在しない ID を除去済み）。
    // topologyKey はその JSON 文字列で、グラフ構造が実際に変わったかを判定するキー
    // （辺の再計測 useLayoutEffect や自動スクロール useEffect の依存に使う）。
    const dependencyIdsByTodo = new Map(topology);
    const topologyKey = JSON.stringify(topology);
    const dependencyCount = topology.reduce(
      (total, entry) => total + entry[1].length,
      0,
    );
    const hasDependencies = dependencyCount > 0;
    const drawsDependencyEdges =
      hasDependencies && dependencyCount <= MAX_RENDERED_PLAN_EDGES;
    const layers = hasDependencies ? layerPlanTodos(todos) : [todos.slice()];
    const layerByTodo = new Map<string, number>();
    const dependentsByTodo = new Map<string, string[]>();
    layers.forEach((layer, index) => {
      for (const todo of layer) layerByTodo.set(todo.id, index);
    });
    // Downstream step ids straight from the projection's own derivation —
    // the graph used to rebuild this from the topology it had just
    // serialized, a third copy of the same `blockedBy` walk (after the
    // projection's own and the one it replaced in the inspector).
    //
    // 日本語
    // 下流（このステップを待っている）ステップの ID は、プロジェクション自身の導出結果からそのまま得る。
    // 以前のグラフは、直前にシリアライズしたトポロジーからこれを作り直しており、同じ `blockedBy` の
    // 走査の 3 つ目のコピーになっていた（プロジェクション自身のものと、インスペクターで置き換えたものに続いて）。
    for (const [todoId, dependents] of projection.dependentsByTodo) {
      dependentsByTodo.set(
        todoId,
        dependents.map((dependent) => dependent.id),
      );
    }
    return {
      stepNumberByTodo,
      topology,
      dependencyIdsByTodo,
      topologyKey,
      dependencyCount,
      hasDependencies,
      drawsDependencyEdges,
      layers,
      layerByTodo,
      dependentsByTodo,
    };
  }, [projection, todos]);
  // 【補足】useId の値には `:` が含まれ得るため除去する（SVG の marker を `url(#id)` で参照する際に
  // 区切り文字と解釈されないようにするため）。複数のグラフが同じページにあっても ID が衝突しない。
  const graphId = useId().replaceAll(':', '');
  const markerId = `plan-arrow-${graphId}`;
  const dimMarkerId = `plan-arrow-dim-${graphId}`;
  const viewportRef = useRef<HTMLDivElement>(null);
  const graphRef = useRef<HTMLDivElement>(null);
  // 【補足】ステップ ID → ノードの DOM 要素。辺の座標計測とスクロール位置合わせに使う。
  // topologyRef / layerByTodoRef は最新値を毎回代入しておく「ref で最新値を参照する」パターン。
  // 計測処理（measure）は topologyKey が変わったときだけ作り直すが、中では常に最新の値を読める。
  const nodeRefs = useRef(new Map<string, HTMLElement>());
  const topologyRef = useRef(topology);
  topologyRef.current = topology;
  const layerByTodoRef = useRef(layerByTodo);
  layerByTodoRef.current = layerByTodo;
  const graphSignatureRef = useRef('');
  const autoLocatedTopologyRef = useRef('');
  const [graph, setGraph] = useState(EMPTY_GRAPH_LAYOUT);
  // 【補足】選択状態は「制御/非制御」の両対応。selection が渡されれば親の値と onChange を使い、
  // 無ければ内部 state を使う。
  const [internalSelectedTodoId, setInternalSelectedTodoId] =
    useState<string>();
  const selectedTodoId = selection ? selection.value : internalSelectedTodoId;
  const updateSelectedTodoId = selection?.onChange ?? setInternalSelectedTodoId;
  const [hoveredTodoId, setHoveredTodoId] = useState<string>();
  // Hovering previews a step's dependency chain, selecting pins it. Both feed
  // one focus value so the highlight never fights itself.
  // ホバーはステップの依存チェーンをプレビューし、選択はそれを固定する。両者を 1 つのフォーカス値に
  // まとめることで、ハイライト同士が競合しないようにしている（ホバーが優先）。
  const focusedTodoId = hoveredTodoId ?? selectedTodoId;
  // 【補足】「現在のステップ」（自動スクロールと「現在位置へ移動」ボタンの対象）。
  // 実行中のステップ → 未完了の最初のステップ → 先頭ステップ、の順で決める。
  const focusTodoId =
    todos.find((todo) => {
      const status = statesByTodo.get(todo.id)?.status;
      return status === 'running' || status === 'in_progress';
    })?.id ??
    todos.find((todo) => todo.status !== 'completed')?.id ??
    todos[0]?.id;
  // 【補足】現在のステップのノードがビューポート（スクロール領域）の中央に来るようスクロールする。
  // ノードとビューポートの画面上の位置差に現在のスクロール量を足し、余白の半分を引いて中央寄せ位置を求める。
  // behavior は 'auto'（即時）か 'smooth'（アニメーション）。
  const locateFocusTodo = useCallback(
    (behavior: ScrollBehavior) => {
      const viewport = viewportRef.current;
      const node = focusTodoId ? nodeRefs.current.get(focusTodoId) : undefined;
      if (!viewport || !node) return;
      const viewportRect = viewport.getBoundingClientRect();
      const nodeRect = node.getBoundingClientRect();
      const left =
        viewport.scrollLeft +
        nodeRect.left -
        viewportRect.left -
        (viewport.clientWidth - nodeRect.width) / 2;
      // Mirror the horizontal computation vertically: on the fixed-height
      // workflow page a tall graph overflows the viewport downwards, and
      // scrollTo preserves scrollTop when only `left` is passed — the focused
      // step would stay out of view.
      //
      // 日本語
      // 横方向の計算を縦方向にも同様に行う: 高さ固定のワークフロー画面では、縦に長いグラフが
      // ビューポートの下にはみ出す。scrollTo に `left` だけを渡すと scrollTop は維持されるため、
      // フォーカスすべきステップが見えないままになってしまう。
      const top =
        viewport.scrollTop +
        nodeRect.top -
        viewportRect.top -
        (viewport.clientHeight - nodeRect.height) / 2;
      // This runs inside a requestAnimationFrame, where a throw cannot be
      // caught by anything and takes the surrounding render down with it.
      // Centring the current step is a convenience; the plain assignment, or
      // skipping it, always beats an unhandled exception.
      //
      // 日本語
      // この処理は requestAnimationFrame の中で実行され、そこで投げた例外は誰にも捕捉されず、
      // 周囲の描画ごと巻き込んで落としてしまう。現在のステップを中央に寄せるのは利便機能にすぎないので、
      // 単純な代入で済ませる（あるいは省略する）ほうが、未処理の例外よりも常に良い。
      // 【補足】scrollTo が無い環境（jsdom などのテスト環境や古いブラウザ）では scrollLeft/scrollTop に直接代入する。
      if (typeof viewport.scrollTo === 'function') {
        viewport.scrollTo({ left, top, behavior });
      } else {
        viewport.scrollLeft = left;
        viewport.scrollTop = top;
      }
    },
    [focusTodoId],
  );

  // 【補足】計画が更新されて選択中のステップが消えたら、選択を解除する（詳細パネルが存在しないステップを指さないように）。
  useEffect(() => {
    if (selectedTodoId && !todos.some((todo) => todo.id === selectedTodoId)) {
      updateSelectedTodoId(undefined);
    }
  }, [selectedTodoId, todos, updateSelectedTodoId]);

  // A removed node never gets a pointerleave, so a stale hover id would keep
  // data-focused set with no edge matching it — dimming the whole graph.
  // 削除されたノードには pointerleave イベントが来ないため、古いホバー ID が残ると、どの辺にも
  // 一致しないまま data-focused が付き続け、グラフ全体が薄暗く表示されてしまう。そのため明示的に解除する。
  useEffect(() => {
    if (hoveredTodoId && !todos.some((todo) => todo.id === hoveredTodoId)) {
      setHoveredTodoId(undefined);
    }
  }, [hoveredTodoId, todos]);

  // 【補足】グラフ構造（topologyKey）が新しくなったときに 1 回だけ、現在のステップへ自動スクロールする。
  // 同じトポロジーで既に自動スクロール済みなら何もしない（ユーザーのスクロール位置を奪わないため）。
  // レイアウト確定後に測るため requestAnimationFrame で次フレームに遅らせ、クリーンアップで取り消す。
  useEffect(() => {
    if (
      !hasDependencies ||
      !focusTodoId ||
      autoLocatedTopologyRef.current === topologyKey
    ) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      locateFocusTodo('auto');
      autoLocatedTopologyRef.current = topologyKey;
    });
    return () => cancelAnimationFrame(frame);
  }, [focusTodoId, hasDependencies, locateFocusTodo, topologyKey]);

  // 【補足】依存辺の経路計算。DOM に配置された各ノードの実寸を測ってから SVG のパスを組み立てる。
  // useLayoutEffect は DOM 更新後・ブラウザの描画前に同期実行されるため、初回表示から辺が正しく描ける。
  // measure() の手順:
  // 1. グラフ要素の矩形と CSS transform による拡大率（scaleX/scaleY）を求め、各ノードの矩形を
  //    グラフ内のローカル座標（拡大前）に正規化する。同時に層ごとの左右端（layerBounds）を集計する。
  // 2. 隣接層の辺（span <= 1）は 3 次ベジェ曲線（C コマンド）で直接結ぶ。
  // 3. 2 層以上離れた辺（span > 1）は、ノード群の下側の「迂回レーン」を通る直角経路
  //    （H/V 直線 + Q 2 次ベジェの角丸）で描く。中間ノードの上を横切らないようにするため。
  // 4. 結果をシグネチャ文字列にまとめ、前回と同じなら setGraph しない（無駄な再描画の防止）。
  useLayoutEffect(() => {
    if (!drawsDependencyEdges) return;
    const graphElement = graphRef.current;
    if (!graphElement) return;

    const measure = () => {
      const graphRect = graphElement.getBoundingClientRect();
      const graphWidth = Math.max(1, graphElement.offsetWidth);
      const graphHeight = Math.max(1, graphElement.offsetHeight);
      const scaleX =
        graphElement.offsetWidth > 0
          ? graphRect.width / graphElement.offsetWidth
          : 1;
      const scaleY =
        graphElement.offsetHeight > 0
          ? graphRect.height / graphElement.offsetHeight
          : 1;
      const measuredNodes = new Map<string, DOMRect>();
      // Horizontal extent of every topological layer, so an edge that skips
      // a layer can size its shoulders from the gutter it really crosses.
      // トポロジー上の各層の横方向の範囲。層を飛ばす辺が、実際に横切る隙間（gutter）の幅から
      // 肩（shoulder）の長さを決められるようにするため。
      const layerBounds = new Map<number, { left: number; right: number }>();
      let maxNodeBottom = 0;
      for (const [todoId, node] of nodeRefs.current) {
        const rect = node.getBoundingClientRect();
        const normalizedRect = {
          ...rect,
          left: (rect.left - graphRect.left) / scaleX,
          right: (rect.right - graphRect.left) / scaleX,
          top: (rect.top - graphRect.top) / scaleY,
          bottom: (rect.bottom - graphRect.top) / scaleY,
          width: rect.width / scaleX,
          height: rect.height / scaleY,
        } as DOMRect;
        measuredNodes.set(todoId, normalizedRect);
        maxNodeBottom = Math.max(maxNodeBottom, normalizedRect.bottom);
        const layer = layerByTodoRef.current.get(todoId) ?? 0;
        const bounds = layerBounds.get(layer);
        if (bounds) {
          bounds.left = Math.min(bounds.left, normalizedRect.left);
          bounds.right = Math.max(bounds.right, normalizedRect.right);
        } else {
          layerBounds.set(layer, {
            left: normalizedRect.left,
            right: normalizedRect.right,
          });
        }
      }
      const edges: PlanEdgePath[] = [];
      const spanning: Array<{
        from: string;
        to: string;
        startX: number;
        startY: number;
        endX: number;
        endY: number;
        span: number;
      }> = [];
      for (const [todoId, dependencies] of topologyRef.current) {
        const targetRect = measuredNodes.get(todoId);
        if (!targetRect) continue;
        for (const dependencyId of dependencies) {
          const sourceRect = measuredNodes.get(dependencyId);
          if (!sourceRect) continue;
          // 【補足】辺は依存先ノードの右端中央（+4px）から、依存元ノードの左端中央（-4px）へ向かう。
          // span は両ノードの層番号の差。2 以上なら後でレーン経路を割り当てるため spanning に回す。
          const startX = sourceRect.right + 4;
          const startY = sourceRect.top + sourceRect.height / 2;
          const endX = targetRect.left - 4;
          const endY = targetRect.top + targetRect.height / 2;
          const span =
            (layerByTodoRef.current.get(todoId) ?? 0) -
            (layerByTodoRef.current.get(dependencyId) ?? 0);
          if (span > 1) {
            spanning.push({
              from: dependencyId,
              to: todoId,
              startX,
              startY,
              endX,
              endY,
              span,
            });
            continue;
          }
          // Half the run, not the old fixed 24px floor. The ≤720px gutter
          // leaves a 24px run and the ≤480px gutter a 10px one, so a 24px
          // shoulder put the control point exactly on the end point (zero
          // tangent) or past it (negative tangent) — and `orient="auto"` then
          // flips the arrowhead back at its source, which is the only
          // direction cue left now that the input port is gone. Every gutter
          // wide enough to afford the floor already resolved to run / 2, so
          // wide lanes keep their exact curve while the end tangent's x stays
          // strictly positive at every tier.
          //
          // 日本語
          // 以前の固定 24px の下限ではなく、水平距離の半分を使う。≤720px の隙間では水平距離が 24px、
          // ≤480px の隙間では 10px しかないため、24px の肩だと制御点が終点ちょうど（接線ゼロ）か
          // 終点の先（負の接線）に来てしまう。すると `orient="auto"` によって矢じりが始点側へ反転する。
          // 入力ポートが無くなった今、矢じりは向きを示す唯一の手がかりである。下限を確保できるだけ
          // 広い隙間ではもともと run / 2 になっていたので、広いレーンは曲線が完全に従来どおりのまま、
          // どの幅の段階でも終点の接線の x 成分が必ず正になる。
          const controlX = startX + (endX - startX) / 2;
          edges.push({
            from: dependencyId,
            to: todoId,
            d: `M ${startX} ${startY} C ${controlX} ${startY}, ${controlX} ${endY}, ${endX} ${endY}`,
          });
        }
      }
      // Layer-spanning edges all shared one routeY, so any plan with two long
      // dependencies drew them on top of each other. Give each its own lane,
      // ordered by span so the longest sits furthest out and the lanes nest
      // instead of crossing.
      //
      // 日本語
      // 以前は層をまたぐ辺がすべて同じ routeY を共有していたため、長い依存が 2 つある計画では
      // 線が重なって描かれていた。辺ごとに専用のレーンを与え、またぐ層数（span）の小さい順に
      // 並べることで、最も長い辺が一番外側に来て、レーン同士が交差せず入れ子になる。
      // 【補足】routeY はノード最下端 + 14px + レーン番号 × EDGE_LANE_HEIGHT。ただしグラフの高さを超えないよう制限する。
      spanning.sort((a, b) => a.span - b.span);
      spanning.forEach((edge, lane) => {
        const routeY = Math.min(
          maxNodeBottom + 14 + lane * EDGE_LANE_HEIGHT,
          Math.max(graphHeight - 6, maxNodeBottom + 14),
        );
        // Shoulders derived from the gutter each side actually has, the same
        // way the adjacent-layer edge already does it — not a fixed 24px. The
        // ≤480px gutter is 18px, so a 24px shoulder left a 10px run and put
        // the vertical segment inside the intervening lane: a dependency from
        // step 3 to step 5 looked like it entered step 4, and the SVG paints
        // under the nodes so the lane just vanished into it. Halving the run
        // centres the segment in its own gutter. EDGE_SHOULDER still wins
        // wherever the gutter can afford it (the 64px desktop tier has a 56px
        // run), so wide lanes keep the exact curve they had.
        //
        // 日本語
        // 肩の長さは固定の 24px ではなく、隣接層の辺と同じ方法で、左右それぞれに実際にある隙間から
        // 求める。≤480px の隙間は 18px なので、24px の肩では水平距離が 10px しか残らず、縦の線分が
        // 間にある層の中に入り込んでいた: ステップ 3 からステップ 5 への依存が、ステップ 4 に
        // 入っていくように見えたうえ、SVG はノードの下に描かれるので、レーンがノードに隠れて消えていた。
        // 水平距離を半分にすれば線分はその隙間の中央に来る。隙間に余裕がある場所（デスクトップの
        // 64px 段階では水平距離 56px）では引き続き EDGE_SHOULDER が採用されるので、広いレーンの曲線は従来どおり。
        const sourceLayer = layerByTodoRef.current.get(edge.from) ?? 0;
        const targetLayer = layerByTodoRef.current.get(edge.to) ?? 0;
        // An unmeasured neighbouring layer falls back to the full shoulder.
        // 計測されていない隣接層は、肩の最大長（EDGE_SHOULDER）にフォールバックする（±Infinity で上限側が採用される）。
        const nextLayerLeft =
          layerBounds.get(sourceLayer + 1)?.left ?? Number.POSITIVE_INFINITY;
        const prevLayerRight =
          layerBounds.get(targetLayer - 1)?.right ?? Number.NEGATIVE_INFINITY;
        const dropShoulder = Math.min(
          EDGE_SHOULDER,
          (nextLayerLeft - 4 - edge.startX) / 2,
        );
        const riseShoulder = Math.min(
          EDGE_SHOULDER,
          (edge.endX - prevLayerRight - 4) / 2,
        );
        // The corner has to fit inside both shoulders. At 18px the shoulder
        // is 5, so the unhalved 6px radius left a zero-length final segment
        // and the arrowhead lost its direction again.
        // 角の丸めは両方の肩の内側に収まらなければならない。18px の隙間では肩が 5 になるため、
        // 半分にしない 6px の半径だと最後の線分の長さがゼロになり、矢じりがまた向きを失っていた。
        const corner = Math.min(
          EDGE_CORNER,
          dropShoulder / 2,
          riseShoulder / 2,
        );
        const dropX = edge.startX + dropShoulder;
        const riseX = edge.endX - riseShoulder;
        // 【補足】経路: 始点 → 右へ dropX まで → 下へ routeY まで → 右へ riseX まで → 上へ終点の高さまで → 終点。
        // down / up は縦方向の向き（+1 = 下向き、-1 = 上向き）で、角の Q 曲線の向きを合わせるのに使う。
        const down = routeY > edge.startY ? 1 : -1;
        const up = edge.endY > routeY ? 1 : -1;
        edges.push({
          from: edge.from,
          to: edge.to,
          d:
            `M ${edge.startX} ${edge.startY} ` +
            `H ${dropX - corner} ` +
            `Q ${dropX} ${edge.startY} ${dropX} ${edge.startY + corner * down} ` +
            `V ${routeY - corner * down} ` +
            `Q ${dropX} ${routeY} ${dropX + corner} ${routeY} ` +
            `H ${riseX - corner} ` +
            `Q ${riseX} ${routeY} ${riseX} ${routeY + corner * up} ` +
            `V ${edge.endY - corner * up} ` +
            `Q ${riseX} ${edge.endY} ${riseX + corner} ${edge.endY} ` +
            `H ${edge.endX}`,
        });
      });
      const next = {
        width: graphWidth,
        height: graphHeight,
        edges,
        lanes: spanning.length,
      };
      // Include edge identity in the signature: a re-issued plan revision
      // that renumbers step ids while preserving every step's geometry
      // produces identical path data, but the rendered edges carry from/to
      // for highlighting — skipping the state update would leave stale
      // identities wired to the wrong steps.
      //
      // 日本語
      // シグネチャには辺の識別情報も含める: 計画の改訂版が、各ステップの配置（形状）はそのままに
      // ステップ ID だけ振り直して再発行されると、パスのデータは同一になる。しかし描画される辺は
      // ハイライト用に from/to を持っているため、状態更新を省くと古い ID が誤ったステップに
      // 結び付いたままになってしまう。
      const signature = `${next.width}:${next.height}:${next.lanes}:${edges.map((edge) => `${edge.from}>${edge.to}>${edge.d}`).join('|')}`;
      if (signature === graphSignatureRef.current) return;
      graphSignatureRef.current = signature;
      setGraph(next);
    };

    // Every node is observed and a window resize lands in the same frame as
    // the observer's own batch, so one viewport change ran `measure` many
    // times over — each run doing a getBoundingClientRect per node and
    // concatenating a signature across every edge. Coalesce to one run per
    // frame, which also lets the trailing run read a settled layout. The first
    // measure stays synchronous so the edges are present on the initial paint.
    //
    // 日本語
    // すべてのノードを監視しており、ウィンドウのリサイズも ResizeObserver 自身の通知と同じフレームに
    // 届くため、1 回のビューポート変更で `measure` が何度も実行されていた。しかも毎回、ノードごとに
    // getBoundingClientRect を呼び、全辺にわたってシグネチャ文字列を連結していた。そこで 1 フレームに
    // 1 回の実行にまとめる（coalesce）。これにより最後の実行は落ち着いた後のレイアウトを読める。
    // 初回の計測だけは同期実行のままにして、最初の描画時点で辺が表示されるようにする。
    // 【補足】pending フラグで「次フレームの measure が予約済みか」を管理し、重複予約を防いでいる。
    // ResizeObserver が無い環境（古いブラウザ・テスト環境）では window の resize だけで再計測する。
    let frame: number | undefined;
    let pending = false;
    const scheduleMeasure = () => {
      if (pending) return;
      pending = true;
      frame = requestAnimationFrame(() => {
        pending = false;
        measure();
      });
    };

    measure();
    window.addEventListener('resize', scheduleMeasure);
    const observer =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(scheduleMeasure);
    observer?.observe(graphElement);
    for (const node of nodeRefs.current.values()) observer?.observe(node);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      window.removeEventListener('resize', scheduleMeasure);
      observer?.disconnect();
    };
  }, [drawsDependencyEdges, topologyKey]);

  // 【補足】サブエージェント詳細を開く。詳細が見られない理由（getSubagentDetailsUnavailableReason）が
  // ある場合は何もしない（ボタンは aria-disabled と title で理由を示す）。
  const openSubagentDetails = (tool: ACPToolCall) => {
    if (!getSubagentDetailsUnavailableReason(tool)) onOpenSubagent?.(tool);
  };

  // 【補足】早期 return はすべてのフック呼び出しの後に置く（React のフックは毎回同じ順序で呼ぶ必要があるため）。
  if (todos.length === 0) return null;

  const selectedTodo = todosById.get(selectedTodoId ?? '');
  const selectedExecutions = selectedTodo
    ? (toolsByTodo.get(selectedTodo.id) ?? [])
    : [];
  const selectedState = selectedTodo
    ? statesByTodo.get(selectedTodo.id)
    : undefined;
  const selectedDependents = selectedTodo
    ? (dependentsByTodo.get(selectedTodo.id) ?? [])
    : [];
  // The same filtered projection the edges draw from: the topology builder
  // drops ids that name no step (and self-references), so no control here
  // can select a ghost id and hide this panel mid-navigation.
  // 辺の描画と同じ、フィルター済みのプロジェクションを使う: トポロジー構築時にどのステップも
  // 指さない ID（と自己参照）は除外されているので、ここの操作で存在しない ID を選択してしまい、
  // ナビゲーションの途中でこのパネルが消えることはない。
  const selectedDependencies = selectedTodo
    ? (dependencyIdsByTodo.get(selectedTodo.id) ?? [])
    : [];
  const detailsId = `plan-step-details-${graphId}`;
  const overallProgressId = `plan-overall-progress-${graphId}`;

  // 【補足】ステップに割り当てられたサブエージェント実行 1 件分の行を描画する。
  // - expanded=true（詳細パネル内）のときは説明・最新の活動・実行時間/ツール呼び出し数/トークン数も出す。
  // - 子孫のエージェントは 2 つの情報源から表示する:
  //   (a) nestedTasks: デーモンのライブタスク情報（taskIndex）から得た入れ子タスク
  //   (b) nestedTools: トランスクリプト上の subTools から得た入れ子ツール呼び出し
  //   同じ呼び出しを二重表示しないよう、(a) に toolUseId がある呼び出しは (b) から除く。
  // - 入れ子の深さに応じて左に字下げする（最大 3 段 = 36px）。
  const renderExecution = (tool: ACPToolCall, expanded = false) => {
    const status = executionStatus(tool, taskIndex);
    const label = tool.title || String(tool.args?.description ?? tool.toolName);
    const liveTask = taskForTool(tool, taskIndex);
    const description = liveTask?.description || getAgentDescription(tool);
    const latestActivity = liveTask?.recentActivities?.at(-1);
    const metrics = liveTask
      ? [
          liveTask.startTime > 0 ? formatRuntime(liveTask.runtimeMs) : '',
          liveTask.stats?.toolUses === undefined
            ? ''
            : t('planExecution.toolCalls', {
                count: liveTask.stats.toolUses,
              }),
          liveTask.stats?.totalTokens === undefined
            ? ''
            : t('planExecution.tokens', {
                count: liveTask.stats.totalTokens.toLocaleString(),
              }),
        ].filter(Boolean)
      : [];
    const nestedTasks = nestedTasksFromIndex(tool, taskIndex);
    const transcriptNestedTools = nestedAgentToolsForTool(tool);
    const nestedToolByCallId = new Map(
      transcriptNestedTools.map(({ tool: nestedTool }) => [
        nestedTool.callId,
        nestedTool,
      ]),
    );
    const liveNestedCallIds = new Set(
      nestedTasks.flatMap(({ task }) =>
        task.toolUseId ? [task.toolUseId] : [],
      ),
    );
    const nestedTools = transcriptNestedTools.filter(
      ({ tool: nestedTool }) => !liveNestedCallIds.has(nestedTool.callId),
    );
    return (
      <div className={styles.executionGroup} key={tool.callId}>
        <button
          type="button"
          className={`${styles.execution}${
            expanded ? ` ${styles.executionExpanded}` : ''
          }`}
          data-plan-interactive
          onClick={() => openSubagentDetails(tool)}
          disabled={!onOpenSubagent}
          aria-disabled={
            !!getSubagentDetailsUnavailableReason(tool) || undefined
          }
          title={t(
            getSubagentDetailsUnavailableReason(tool) ??
              'planExecution.openDetails',
          )}
        >
          <span className={styles.executionHeading}>
            <span className={styles.executionLabel}>{label}</span>
            <span className={styles.executionStatus}>
              {t(executionStatusKey(status))}
            </span>
          </span>
          {expanded && description && (
            <span className={styles.executionDescription}>{description}</span>
          )}
          {expanded && latestActivity && (
            <span className={styles.executionActivity}>
              <span>{t('planExecution.currentActivity')}</span>
              {sanitizeControlChars(
                latestActivity.description || latestActivity.name,
              )}
            </span>
          )}
          {expanded && metrics.length > 0 && (
            <span className={styles.executionMetrics}>
              {metrics.join(' · ')}
            </span>
          )}
          {expanded && onOpenSubagent && (
            <span className={styles.executionOpen}>
              {t('planExecution.openDetails')} →
            </span>
          )}
        </button>
        {nestedTasks.map(({ task, depth }) => {
          // 【補足】対応するツール呼び出しが見つかれば詳細を開けるボタンに、無ければ表示だけの div にする。
          // トランスクリプトに無い場合は toolForNestedTask でタスク情報から仮のツール呼び出しを作る。
          const nestedTool = task.toolUseId
            ? (nestedToolByCallId.get(task.toolUseId) ??
              toolForNestedTask(task))
            : undefined;
          const content = (
            <>
              <span className={styles.executionLabel}>↳ {task.label}</span>
              <span className={styles.executionStatus}>
                {t(executionStatusKey(task.status))}
              </span>
            </>
          );
          return nestedTool ? (
            <button
              type="button"
              className={styles.nestedExecution}
              data-plan-interactive
              key={task.id}
              style={{ paddingLeft: `${Math.min(depth, 3) * 12}px` }}
              onClick={() => openSubagentDetails(nestedTool)}
              disabled={!onOpenSubagent}
              aria-disabled={
                !!getSubagentDetailsUnavailableReason(nestedTool) || undefined
              }
              title={t(
                getSubagentDetailsUnavailableReason(nestedTool) ??
                  'planExecution.openDetails',
              )}
            >
              {content}
            </button>
          ) : (
            <div
              className={styles.nestedExecution}
              key={task.id}
              style={{ paddingLeft: `${Math.min(depth, 3) * 12}px` }}
            >
              {content}
            </div>
          );
        })}
        {nestedTools.map(({ tool: nestedTool, depth }) => (
          <button
            type="button"
            className={styles.nestedExecution}
            data-plan-interactive
            key={nestedTool.callId}
            style={{ paddingLeft: `${Math.min(depth, 3) * 12}px` }}
            onClick={() => openSubagentDetails(nestedTool)}
            disabled={!onOpenSubagent}
            aria-disabled={
              !!getSubagentDetailsUnavailableReason(nestedTool) || undefined
            }
            title={t(
              getSubagentDetailsUnavailableReason(nestedTool) ??
                'planExecution.openDetails',
            )}
          >
            <span className={styles.executionLabel}>
              ↳{' '}
              {nestedTool.title ||
                String(nestedTool.args?.description ?? nestedTool.toolName)}
            </span>
            <span className={styles.executionStatus}>
              {t(executionStatusKey(executionStatus(nestedTool, taskIndex)))}
            </span>
          </button>
        ))}
      </div>
    );
  };

  // 【補足】描画構成: 見出し行 → 概要（全体進捗バー・完了数・稼働中エージェント数・要注意数）
  // → 辺非表示の通知 → グラフ（またはフラットなリスト）→ 選択ステップの詳細パネル → 未割り当ての実行。
  //
  // 以下の JSX 内にある英語の JSX コメント（{/* */}）の訳（JSX 内には追記できないためここにまとめる）:
  // - 見出し行: 見出しを省略し、かつ「現在位置へ移動」する対象も無いなら描く行が残らない。
  //   空の行でもセクションの行間（row gap）を消費してしまうので、行自体を出さない。
  // - 辺非表示の通知: 辺の上限（予算）を超えると SVG は丸ごと省略される。ノードには依存先が引き続き
  //   表示されるが、線が説明なく消えると描画の失敗に見えるため、何が起きたかを明示する。
  // - 暗い矢じり用 marker: marker の中身は、それを参照するパスではなく marker 自身の祖先要素から
  //   スタイルを継承する。そのため薄く表示する辺には、不透明度の継承に頼らず専用の矢じりが必要。
  // - ノードの状態テキスト: 状態は言葉として支援技術（スクリーンリーダー等）に伝える。視覚的に状態を
  //   表す左端の線は色だけだから。「要注意」は状態の語の代わりではなく、その横で読み上げる。
  // - 状態記号（glyph）: 色以外で状態を伝える経路で、全状態で表示し続けることで色覚多様性・
  //   ハイコントラストモード・グレースケールのスクリーンショットでもグラフが読めるようにする。
  //   ステップ内容が先頭に来るよう 1 行目から移し、さらに控えめな表示にして、状態の「色」を
  //   担うのは左端の線だけになるようにしている。
  // - 要注意マーク「!」: 要注意を形で示す経路。一時停止中のノードでは data-attention のルールが、
  //   paused が既に使っている色トークンを再宣言するだけなので、色だけでは正常な状態と区別できない。
  // - 依存の読み上げ用テキスト: 操作可能なグラフは依存関係を文字ではなく線で描き、その線は aria-hidden。
  //   これが無いとノードのアクセシブルネームから依存先が消え、スクリーンリーダー利用者は何に
  //   ブロックされているかを知るために全ノードを開かなければならない。状態の語と同じ sr-only
  //   （画面には出さず読み上げ専用）の経路で、チップと同じ「ステップ番号 + タイトル」のラベルを使い、
  //   見える行を復活させることはない。
  // - 詳細パネルの依存リスト: このパネルはノード自身のボタンの外にあるので、ノード上のチップと違い
  //   これらの参照を操作要素にできる。それぞれが指すステップを選択するため、依存リストがグラフの
  //   ナビゲーション手段になる。
  return (
    <section className={styles.section} aria-label={t('planExecution.title')}>
      {/* With the caption suppressed and nothing to locate there is no row
          left to draw, and an empty one still costs the section's row gap. */}
      {(!hideTitle || hasDependencies) && (
        <div
          className={styles.heading}
          data-title-hidden={hideTitle || undefined}
        >
          {!hideTitle && (
            <span>
              {t('planExecution.title')}{' '}
              <span className={styles.count}>({todos.length})</span>
            </span>
          )}
          {hasDependencies && (
            <button
              type="button"
              className={styles.locateButton}
              data-plan-interactive
              onClick={() => locateFocusTodo('smooth')}
            >
              {t('planExecution.locateCurrent')}
            </button>
          )}
        </div>
      )}
      <div className={styles.overviewContainer}>
        <div
          className={styles.overview}
          role="group"
          aria-label={t('planExecution.overview')}
        >
          <div className={styles.progressCard}>
            <div className={styles.progressHeading}>
              <span id={overallProgressId}>
                {t('planExecution.overallProgress')}
              </span>
              <strong>{progressPercent}%</strong>
            </div>
            <div
              className={styles.progressTrack}
              role="progressbar"
              aria-labelledby={overallProgressId}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progressPercent}
            >
              <span style={{ width: `${progressPercent}%` }} />
            </div>
          </div>
          <div className={styles.overviewStat}>
            <strong>
              {completedCount} / {todos.length}
            </strong>
            <span>{t('planExecution.stepsCompleted')}</span>
          </div>
          <div className={styles.overviewStat}>
            <strong>{activeAgentCount}</strong>
            <span>{t('planExecution.activeAgents')}</span>
          </div>
          <div
            className={styles.overviewStat}
            data-attention={attentionCount > 0 || undefined}
          >
            <strong>{attentionCount}</strong>
            <span>{t('planExecution.needsAttention')}</span>
          </div>
        </div>
      </div>
      {/* Past the edge budget the SVG is skipped entirely. The nodes still
          list what they depend on, but the lines vanishing with no explanation
          reads as a rendering failure, so say what happened. */}
      {hasDependencies && !drawsDependencyEdges && (
        <p className={styles.edgeNotice} role="status">
          {t('planExecution.edgesHidden', { count: dependencyCount })}
        </p>
      )}
      <div
        className={hasDependencies ? styles.dagViewport : styles.flatList}
        ref={hasDependencies ? viewportRef : undefined}
        {...(hasDependencies ? { 'data-plan-workflow': true } : {})}
      >
        <div
          className={hasDependencies ? styles.dagCanvas : styles.flatCanvas}
          ref={hasDependencies ? graphRef : undefined}
          style={
            hasDependencies
              ? ({
                  '--plan-edge-lanes': graph.lanes,
                  // Publish the lane pitch so .dagCanvas reserves bottom
                  // padding from the same constant that places the lanes.
                  // レーン間隔を CSS 変数として公開し、.dagCanvas がレーンの配置と同じ定数から
                  // 下側の余白を確保できるようにする。
                  '--plan-edge-lane-height': `${EDGE_LANE_HEIGHT}px`,
                } as CSSProperties)
              : undefined
          }
        >
          {drawsDependencyEdges && graph.edges.length > 0 && (
            <svg
              className={styles.dagEdges}
              data-focused={focusedTodoId ? 'true' : undefined}
              width={graph.width}
              height={graph.height}
              viewBox={`0 0 ${graph.width} ${graph.height}`}
              aria-hidden="true"
            >
              <defs>
                <marker
                  id={markerId}
                  markerWidth="7"
                  markerHeight="7"
                  markerUnits="userSpaceOnUse"
                  refX="7"
                  refY="3.5"
                  orient="auto"
                >
                  <path
                    className={styles.edgeArrow}
                    d="M 0 0 L 7 3.5 L 0 7 z"
                  />
                </marker>
                {/* Marker contents inherit from the marker's own ancestors,
                    not from the path that references it, so a muted edge needs
                    its own arrowhead rather than inherited opacity. */}
                <marker
                  id={dimMarkerId}
                  markerWidth="7"
                  markerHeight="7"
                  markerUnits="userSpaceOnUse"
                  refX="7"
                  refY="3.5"
                  orient="auto"
                >
                  <path
                    className={styles.edgeArrowDim}
                    d="M 0 0 L 7 3.5 L 0 7 z"
                  />
                </marker>
              </defs>
              {graph.edges.map((edge) => {
                // 【補足】フォーカス中のステップに接続する辺だけを強調（active）し、それ以外は暗い矢じりで薄く表示する。
                const active =
                  focusedTodoId === undefined ||
                  edge.from === focusedTodoId ||
                  edge.to === focusedTodoId;
                return (
                  <path
                    className={styles.dagEdge}
                    data-plan-edge
                    data-active={active || undefined}
                    data-from={edge.from}
                    data-to={edge.to}
                    d={edge.d}
                    key={`${edge.from}>${edge.to}`}
                    markerEnd={`url(#${active ? markerId : dimMarkerId})`}
                  />
                );
              })}
            </svg>
          )}
          {layers.map((layer, index) => (
            <div className={styles.layer} key={index}>
              {layer.map((todo) => {
                const executions = toolsByTodo.get(todo.id) ?? [];
                const state = statesByTodo.get(todo.id)!;
                // Agent time this step has taken, summed across its root
                // agent tasks. It is the node's "is this alive" signal, so it
                // is on the face rather than only in the inspector.
                // このステップに費やされたエージェントの時間（ルートのエージェントタスクの合計）。
                // ノードが「生きているか」を示す手がかりなので、インスペクターだけでなくノード表面に表示する。
                const nodeRuntimeMs = executions.reduce(
                  (total, tool) =>
                    total + (taskForTool(tool, taskIndex)?.runtimeMs ?? 0),
                  0,
                );
                // Agents, not bare executions: a nested subagent counts too,
                // matching the rows this node renders and the inspector's
                // Subagents list for the same step. The runtime above stays
                // on roots, so nested time is not summed twice. Count from
                // the same two sources renderExecution draws the rows from —
                // live child tasks from the task index plus transcript
                // subTools, deduped by toolUseId exactly as the rows are —
                // otherwise a live child task with no transcript entry
                // renders a row the count never sees.
                //
                // 日本語
                // 数えるのは単なる実行ではなくエージェント: 入れ子のサブエージェントも数に含め、このノードが
                // 描画する行や、同じステップに対するインスペクターの「サブエージェント」一覧と一致させる。
                // 上の実行時間はルートだけを合計するので、入れ子の時間を二重に数えることはない。件数は
                // renderExecution が行を描くのと同じ 2 つの情報源（タスクインデックスのライブ子タスクと、
                // トランスクリプトの subTools。行と同じく toolUseId で重複排除）から数える。
                // そうしないと、トランスクリプトに無いライブ子タスクが、件数には入らない行として描かれてしまう。
                const agentCount = executions.reduce((count, tool) => {
                  const liveNested = nestedTasksFromIndex(tool, taskIndex);
                  const liveCallIds = new Set(
                    liveNested.flatMap(({ task }) =>
                      task.toolUseId ? [task.toolUseId] : [],
                    ),
                  );
                  const transcriptOnly = nestedAgentToolsForTool(tool).filter(
                    ({ tool: nested }) => !liveCallIds.has(nested.callId),
                  );
                  return (
                    count +
                    (isSubAgentToolCall(tool) ? 1 : 0) +
                    liveNested.length +
                    transcriptOnly.length
                  );
                }, 0);
                // blockedBy is model-authored and can repeat an id — or name
                // the todo itself. Dedup and drop self-references like the
                // topology builder; ghost ids stay, because above the edge
                // budget this row is the dependency's only statement.
                // blockedBy はモデル（LLM）が書くものなので、ID が重複したり、TODO 自身を指したりし得る。
                // トポロジー構築と同様に重複排除と自己参照の除去を行う。ただし存在しない ID は残す。
                // 辺の上限を超えた場合、この行が依存関係を示す唯一の表示になるため。
                const faceDependencies = [
                  ...new Set(todo.blockedBy ?? []),
                ].filter((id) => id !== todo.id);
                // Whether the visible chip row carries the dependency. It is
                // rendered whenever nothing else can: drawn edges are
                // aria-hidden, so they state it only visually; above
                // MAX_RENDERED_PLAN_EDGES no edges draw at all; and with the
                // details panel off (the cockpit) or selection disabled
                // (document mode) the panel never states it either. When this
                // is false the sr-only summary below carries the same fact to
                // assistive tech instead, so the dependency is stated exactly
                // once either way.
                //
                // 日本語
                // 依存関係を「見えるチップの行」で示すかどうか。他の手段で示せない場合は常に表示する:
                // 描かれた辺は aria-hidden なので視覚的にしか伝えない。MAX_RENDERED_PLAN_EDGES を超えると
                // 辺はそもそも描かれない。詳細パネルが無効（コックピット）か選択が無効（document モード）なら
                // パネルでも示されない。false の場合は、下の sr-only の要約が同じ情報を支援技術に伝えるので、
                // どちらの場合でも依存関係はちょうど 1 回だけ示される。
                const statesDependenciesVisibly =
                  !drawsDependencyEdges || !showStepDetails || documentMode;
                return (
                  <article
                    className={styles.node}
                    data-status={state.status}
                    data-attention={state.attention || undefined}
                    onPointerEnter={() => setHoveredTodoId(todo.id)}
                    onPointerLeave={() =>
                      setHoveredTodoId((current) =>
                        current === todo.id ? undefined : current,
                      )
                    }
                    // Tabbing through the graph traces the same chain a pointer
                    // does, so the highlight is not mouse-only.
                    // Tab キーでグラフを移動したときもポインターと同じ依存チェーンをたどるので、
                    // ハイライトはマウス専用ではない。
                    onFocus={() => setHoveredTodoId(todo.id)}
                    onBlur={() =>
                      setHoveredTodoId((current) =>
                        current === todo.id ? undefined : current,
                      )
                    }
                    // No input port: the left edge now carries the status
                    // rule, and an incoming edge already terminates in an
                    // arrowhead at the node — that arrowhead is the input
                    // marker. Outgoing edges leave their source unmarked, so
                    // the output port stays.
                    // 入力ポートは無い: ノードの左端は状態を示す線が担っており、入ってくる辺はノードの位置で
                    // 矢じりとして終わる — その矢じりが入力の印になる。出ていく辺は始点に印が無いので、
                    // 出力ポートは残している（依存元を持つノードだけに付ける）。
                    data-plan-output={
                      (drawsDependencyEdges &&
                        (dependentsByTodo.get(todo.id)?.length ?? 0) > 0) ||
                      undefined
                    }
                    data-selected={selectedTodoId === todo.id || undefined}
                    key={todo.id}
                    // 【補足】コールバック ref: マウント時に要素、アンマウント時に null が渡されるので、
                    // nodeRefs の Map を常に表示中のノードだけに保つ。
                    ref={(node) => {
                      if (node) nodeRefs.current.set(todo.id, node);
                      else nodeRefs.current.delete(todo.id);
                    }}
                  >
                    <button
                      type="button"
                      className={styles.nodeSummary}
                      data-plan-interactive
                      data-plan-node-id={todo.id}
                      aria-pressed={selectedTodoId === todo.id}
                      aria-expanded={
                        showStepDetails ? selectedTodoId === todo.id : undefined
                      }
                      aria-controls={
                        showStepDetails && selectedTodoId === todo.id
                          ? detailsId
                          : undefined
                      }
                      title={`${t(
                        showStepDetails && selectedTodoId === todo.id
                          ? 'todo.detail.hide'
                          : 'todo.detail.show',
                      )}: ${todo.content}`}
                      onClick={() =>
                        updateSelectedTodoId(
                          showStepDetails && selectedTodoId === todo.id
                            ? undefined
                            : todo.id,
                        )
                      }
                      disabled={documentMode}
                    >
                      {/* Status reaches assistive tech as words; the left
                          rule that carries it visually is colour only.
                          Attention is announced beside the status word,
                          never instead of it. */}
                      <span className={styles.nodeStatusText}>
                        {t(statusKey(state.status))}
                        {state.attention
                          ? `, ${t('planExecution.attention')}`
                          : ''}
                      </span>
                      <div className={styles.nodeTop}>
                        <span className={styles.nodeNumber}>
                          {(stepNumberByTodo.get(todo.id) ?? 0) || ''}
                        </span>
                        <span className={styles.nodeContent}>
                          {todo.content}
                        </span>
                      </div>
                      <div className={styles.nodeMeta}>
                        {/* The glyph is the non-colour status channel, kept
                            for every status so the graph still survives
                            colour-blindness, high-contrast mode and a
                            greyscale screenshot. It moved off the first line
                            so the step's content leads, and it is muted so
                            the left rule remains the only carrier of the
                            status *colour*. */}
                        <i aria-hidden="true" className={styles.nodeGlyph}>
                          {PLAN_STATUS_GLYPH[state.status]}
                        </i>
                        {/* Attention's shape channel: on a paused node the
                            data-attention rule re-declares the token paused
                            already wears, so colour alone cannot tell it
                            apart from healthy. */}
                        {state.attention && (
                          <i
                            aria-hidden="true"
                            className={styles.nodeAttentionMark}
                          >
                            !
                          </i>
                        )}
                        {agentCount > 0 && (
                          <span>
                            {t('planExecution.agentCount', {
                              count: agentCount,
                            })}
                          </span>
                        )}
                        {nodeRuntimeMs > 0 && (
                          <span>{formatRuntime(nodeRuntimeMs)}</span>
                        )}
                      </div>
                      {statesDependenciesVisibly &&
                        faceDependencies.length > 0 && (
                          <div className={styles.dependencies}>
                            <span>{t('planExecution.dependsOn')}</span>
                            {faceDependencies.map((id) => (
                              <span className={styles.dependencyChip} key={id}>
                                <span>
                                  {(stepNumberByTodo.get(id) ?? 0) || '?'}
                                </span>
                                <span className={styles.dependencyTitle}>
                                  {todosById.get(id)?.content ?? id}
                                </span>
                              </span>
                            ))}
                          </div>
                        )}
                      {/* The interactive graph draws the dependency instead
                          of stating it, and drawn edges are aria-hidden — so
                          without this the node's accessible name stops
                          naming its blockers and a screen-reader user has to
                          activate every node to find out what blocks it.
                          Same sr-only channel as the status word, same
                          step-number-plus-title labels as the chips, and it
                          never brings the visible row back. */}
                      {!statesDependenciesVisibly &&
                        faceDependencies.length > 0 && (
                          <span className={styles.nodeDependencyText}>
                            {t('planExecution.dependsOn')}{' '}
                            {faceDependencies
                              .map(
                                (id) =>
                                  `${(stepNumberByTodo.get(id) ?? 0) || '?'} ${
                                    todosById.get(id)?.content ?? id
                                  }`,
                              )
                              .join(', ')}
                          </span>
                        )}
                    </button>
                    {executions.length > 0 && (
                      <div className={styles.executions}>
                        {executions.map((tool) => renderExecution(tool))}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          ))}
        </div>
      </div>
      {showStepDetails && selectedTodo && selectedState && (
        <section
          className={styles.stepDetails}
          data-plan-step-details
          id={detailsId}
          aria-label={`${t('planExecution.stepDetails')}: ${selectedTodo.id}`}
        >
          <div className={styles.stepDetailsHeading}>
            <span>{t('planExecution.stepDetails')}</span>
            <span className={styles.nodeId}>{selectedTodo.id}</span>
            <span
              className={`${styles.nodeStatus} ${styles[selectedState.status]}`}
            >
              {t(statusKey(selectedState.status))}
            </span>
            {selectedState.attention && (
              <span className={styles.attention}>
                {t('planExecution.attention')}
              </span>
            )}
          </div>
          <div className={styles.nodeContent}>{selectedTodo.content}</div>
          {/* This panel is outside the node's own button, so unlike the
              chips on the node face these references can be controls: each
              one selects the step it names, which is what makes the
              dependency list the graph's navigation. */}
          {selectedDependencies.length > 0 && (
            <div className={styles.dependencies}>
              <span>{t('planExecution.dependsOn')}</span>
              {selectedDependencies.map((id) => (
                <button
                  className={styles.dependencyLink}
                  data-plan-interactive
                  data-plan-dependency={id}
                  key={id}
                  onClick={() => updateSelectedTodoId(id)}
                  title={todosById.get(id)?.content}
                  type="button"
                >
                  <span>{(stepNumberByTodo.get(id) ?? 0) || '?'}</span>
                  <span className={styles.dependencyTitle}>
                    {todosById.get(id)?.content ?? id}
                  </span>
                </button>
              ))}
            </div>
          )}
          {selectedDependents.length > 0 && (
            <div className={styles.dependencies}>
              <span>{t('planExecution.unblocks')}</span>
              {selectedDependents.map((id) => (
                <button
                  className={styles.dependencyLink}
                  data-plan-interactive
                  data-plan-dependency={id}
                  key={id}
                  onClick={() => updateSelectedTodoId(id)}
                  title={todosById.get(id)?.content}
                  type="button"
                >
                  <span>{(stepNumberByTodo.get(id) ?? 0) || '?'}</span>
                  <span className={styles.dependencyTitle}>
                    {todosById.get(id)?.content ?? id}
                  </span>
                </button>
              ))}
            </div>
          )}
          {selectedExecutions.length > 0 && (
            <div className={styles.stepExecutions}>
              <div className={styles.stepExecutionsTitle}>
                {t('planExecution.subagents')}
              </div>
              <div className={styles.executions}>
                {selectedExecutions.map((tool) => renderExecution(tool, true))}
              </div>
            </div>
          )}
          {selectedExecutions.length === 0 && (
            <div className={styles.emptyExecutions}>
              {t('planExecution.noSubagents')}
            </div>
          )}
        </section>
      )}
      {unassigned.length > 0 && (
        <div className={styles.unassigned}>
          <div className={styles.unassignedTitle}>
            {t('planExecution.unassigned')}
          </div>
          <div className={styles.executions}>
            {unassigned.map((tool) => renderExecution(tool))}
          </div>
        </div>
      )}
    </section>
  );
}
