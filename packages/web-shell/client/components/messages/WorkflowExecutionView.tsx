// 【補足】このファイルの役割: ワークフロー（スクリプトで複数のサブエージェントを順次・並列に起動する
// 仕組み）の実行状況を、フェーズごとの縦レーン + ディスパッチ（エージェント起動 1 件）ノード + 依存関係の
// 矢印からなる DAG（有向非巡回グラフ）として描画するビュー。右側に選択ノードのインスペクター、
// 上部に実行履歴・前回実行との比較・指標ストリップを持つ。
// - buildWorkflowGraphLayout(): タスク状態から座標を計算する純粋関数（テストからも呼ばれる）。
// - WorkflowExecutionView: React コンポーネント本体。
// 主な呼び出し元: ./TasksStatusMessage.tsx（タスク詳細パネル。操作ボタンを actions で渡す）、
// ./ToolGroup.tsx（Workflow ツール呼び出しの展開表示）。
// データは DaemonSessionWorkflowTaskStatus（デーモンの GET /session/:id/tasks をポーリングして得る）で、
// ポーリングのたびに task オブジェクトが新しく置き換わる点に注意（useEffect の依存配列の設計に関わる）。
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import type {
  DaemonSessionWorkflowTaskStatus,
  DaemonWorkflowDispatchStatus,
  DaemonWorkflowDispatchStatusEntry,
} from '@qwen-code/sdk/daemon';
import {
  BanIcon,
  CheckCheckIcon,
  CheckIcon,
  CircleHelpIcon,
  ClockIcon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import type { OpenSubagentDetails } from '../../subagentDetailsContext';
import { useWorkflowAgentDetails } from './workflow-agent-details';
import { formatRuntime } from '../../utils/formatRuntime';
import { formatContextTokens } from '../../utils/formatTokenCount';
import { formatTimestamp } from '../MessageTimestamp';
import styles from './WorkflowExecutionView.module.css';

/**
 * Lanes are one phase visit each. They stretch to share the viewport width
 * between LANE_MIN_WIDTH and LANE_MAX_WIDTH so a three-phase run fills a wide
 * card instead of leaving a blank strip; nodes grow with their lane up to
 * NODE_MAX_WIDTH.
 *
 * 日本語
 * レーンはそれぞれフェーズの 1 回の訪問（phase visit）に対応する。レーンは LANE_MIN_WIDTH〜
 * LANE_MAX_WIDTH の範囲で伸縮してビューポート幅を分け合うので、3 フェーズの実行でも幅の広い
 * カードに空白の帯が残らず埋まる。ノードはレーンに合わせて NODE_MAX_WIDTH まで広がる。
 *
 * 【補足】以下はすべてピクセル単位のレイアウト定数。WORKFLOW_GRAPH_RENDER_LIMITS は描画する
 * レーン・ノード・辺の上限で、超えた分は描画せず「省略」件数として表示する（巨大ワークフローで
 * DOM / SVG が重くなるのを防ぐ）。`as const` により各値が読み取り専用のリテラル型になる。
 */
const LANE_MIN_WIDTH = 196;
const LANE_MAX_WIDTH = 336;
const LANE_HEADER_HEIGHT = 40;
const LANE_INSET = 12;
const NODE_MAX_WIDTH = 300;
const NODE_HEIGHT = 54;
const NODE_GAP = 12;
const CANVAS_PADDING = 14;
export const WORKFLOW_GRAPH_RENDER_LIMITS = {
  lanes: 64,
  nodes: 240,
  edges: 400,
} as const;
type WorkflowHistoryFilter = 'all' | 'completed' | 'failed' | 'cancelled';

// 【補足】ノード = ディスパッチ 1 件と、その左上座標。辺 = 依存元 from → 依存先 to と SVG パス文字列 d。
interface WorkflowGraphNode {
  dispatch: DaemonWorkflowDispatchStatusEntry;
  x: number;
  y: number;
}

interface WorkflowGraphEdge {
  from: string;
  to: string;
  d: string;
}

// 【補足】レイアウト計算の結果。lanes の id は phaseVisit の ID（フェーズなしレーンは null、
// 未到達の予定フェーズは 'planned:<n>'）。omitted* は描画上限で切り捨てた件数。
export interface WorkflowGraphLayout {
  width: number;
  height: number;
  laneWidth: number;
  nodeWidth: number;
  lanes: Array<{
    id: string | null;
    title: string;
    index: number;
    /** Declared in `meta.phases` and not reached yet; it has no dispatches. （`meta.phases` で宣言されているがまだ到達していないフェーズ。ディスパッチは無い） */
    planned?: { detail?: string };
  }>;
  nodes: WorkflowGraphNode[];
  edges: WorkflowGraphEdge[];
  dispatchCountByLaneId: ReadonlyMap<string | null, number>;
  dispatchStatusById: ReadonlyMap<string, DaemonWorkflowDispatchStatus>;
  omittedLanes: number;
  omittedNodes: number;
  omittedEdges: number;
}

const ACTIVE_RUN_STATUSES: ReadonlySet<
  DaemonSessionWorkflowTaskStatus['status']
> = new Set(['running', 'paused', 'pausing']);

// 【補足】ワークフローの状態から描画座標を計算する純粋関数。処理手順:
// 1. レーン幅を [LANE_MIN_WIDTH, LANE_MAX_WIDTH] に収め、ノード幅を決める。
// 2. レーンを並べる: フェーズ未所属のディスパッチがあれば先頭に「No phase」レーン、続いて訪問済みフェーズ、
//    実行中なら未到達の予定フェーズ。1 つも無ければ空の「No phase」レーンを 1 つ置く。
// 3. ディスパッチを所属レーンに上から順に積む（レーンごとの行番号 rowByLane）。上限超過や
//    描画されないレーンに属するものはスキップ。
// 4. 依存関係（dependsOn）ごとに、依存元ノードの右端中央 → 依存先ノードの左端中央へ
//    3 次ベジェ曲線（SVG の "M ... C ..."）の辺を作る。bend は曲がり具合（水平距離の半分、最低 24px）。
// 5. 全体の幅・高さと、省略件数を返す。
// 呼び出し元: 下の WorkflowExecutionView（最初は既定幅で、ビューポート幅が分かったらその幅で再計算）。
export function buildWorkflowGraphLayout(
  task: DaemonSessionWorkflowTaskStatus,
  options: { laneWidth?: number } = {},
): WorkflowGraphLayout {
  const laneWidth = Math.min(
    LANE_MAX_WIDTH,
    Math.max(LANE_MIN_WIDTH, Math.floor(options.laneWidth ?? LANE_MIN_WIDTH)),
  );
  const nodeWidth = Math.min(NODE_MAX_WIDTH, laneWidth - LANE_INSET * 2);
  const hasUnphased = task.dispatches.some(
    (dispatch) => dispatch.phaseVisitId === null,
  );
  const phaseLaneLimit = Math.max(
    0,
    WORKFLOW_GRAPH_RENDER_LIMITS.lanes - (hasUnphased ? 1 : 0),
  );
  // Declared phases the script has not reached yet, while it can still reach
  // them. A phase counts as reached once any visit carries its title.
  // スクリプトが宣言したもののまだ到達していないフェーズ（まだ到達しうる間だけ表示する）。
  // いずれかの訪問がそのタイトルを持った時点で、そのフェーズは到達済みとみなす。
  // 【補足】履歴から復元した実行や、終了済みの実行では予定フェーズは出さない（もう到達しないため）。
  const reachedTitles = new Set(task.phaseVisits.map((visit) => visit.title));
  const plannedPhases =
    !task.isHistorical && ACTIVE_RUN_STATUSES.has(task.status)
      ? (task.plannedPhases ?? []).filter(
          (phase) => !reachedTitles.has(phase.title),
        )
      : [];
  const lanes: WorkflowGraphLayout['lanes'] = [
    ...(hasUnphased ? [{ id: null, title: 'No phase', index: 0 }] : []),
    ...task.phaseVisits.slice(0, phaseLaneLimit).map((visit, index) => ({
      id: visit.id,
      title: visit.title,
      index: index + (hasUnphased ? 1 : 0),
    })),
  ];
  for (const [position, phase] of plannedPhases.entries()) {
    if (lanes.length >= WORKFLOW_GRAPH_RENDER_LIMITS.lanes) break;
    lanes.push({
      id: `planned:${position}`,
      title: phase.title,
      index: lanes.length,
      planned: phase.detail === undefined ? {} : { detail: phase.detail },
    });
  }
  if (lanes.length === 0) lanes.push({ id: null, title: 'No phase', index: 0 });

  const laneIndexById = new Map(lanes.map((lane) => [lane.id, lane.index]));
  const dispatchCountByLaneId = new Map<string | null, number>();
  const dispatchStatusById = new Map<string, DaemonWorkflowDispatchStatus>();
  for (const dispatch of task.dispatches) {
    dispatchCountByLaneId.set(
      dispatch.phaseVisitId,
      (dispatchCountByLaneId.get(dispatch.phaseVisitId) ?? 0) + 1,
    );
    dispatchStatusById.set(dispatch.id, dispatch.status);
  }
  const rowByLane = new Map<number, number>();
  const nodes: WorkflowGraphNode[] = [];
  for (const dispatch of task.dispatches) {
    if (nodes.length >= WORKFLOW_GRAPH_RENDER_LIMITS.nodes) break;
    const laneIndex = laneIndexById.get(dispatch.phaseVisitId);
    if (laneIndex === undefined && dispatch.phaseVisitId !== null) continue;
    const visibleLaneIndex = laneIndex ?? 0;
    const row = rowByLane.get(visibleLaneIndex) ?? 0;
    rowByLane.set(visibleLaneIndex, row + 1);
    nodes.push({
      dispatch,
      x: visibleLaneIndex * laneWidth + LANE_INSET,
      y: LANE_HEADER_HEIGHT + CANVAS_PADDING + row * (NODE_HEIGHT + NODE_GAP),
    });
  }
  const nodeById = new Map(nodes.map((node) => [node.dispatch.id, node]));
  const allDispatchIds = new Set(task.dispatches.map(({ id }) => id));
  let totalEdgeCount = 0;
  for (const dispatch of task.dispatches) {
    for (const dependencyId of dispatch.dependsOn) {
      if (allDispatchIds.has(dependencyId)) totalEdgeCount += 1;
    }
  }
  const edges: WorkflowGraphEdge[] = [];
  for (const target of nodes) {
    for (const dependencyId of target.dispatch.dependsOn) {
      if (edges.length >= WORKFLOW_GRAPH_RENDER_LIMITS.edges) break;
      const source = nodeById.get(dependencyId);
      if (!source) continue;
      const startX = source.x + nodeWidth;
      const startY = source.y + NODE_HEIGHT / 2;
      const endX = target.x;
      const endY = target.y + NODE_HEIGHT / 2;
      const bend = Math.max(24, Math.abs(endX - startX) * 0.5);
      edges.push({
        from: dependencyId,
        to: target.dispatch.id,
        d: `M ${startX} ${startY} C ${startX + bend} ${startY}, ${endX - bend} ${endY}, ${endX} ${endY}`,
      });
    }
  }
  const maxRows = Math.max(1, ...rowByLane.values());
  return {
    width: lanes.length * laneWidth,
    height:
      LANE_HEADER_HEIGHT +
      CANVAS_PADDING * 2 +
      maxRows * NODE_HEIGHT +
      Math.max(0, maxRows - 1) * NODE_GAP,
    laneWidth,
    nodeWidth,
    lanes,
    nodes,
    edges,
    dispatchCountByLaneId,
    dispatchStatusById,
    omittedLanes: Math.max(
      0,
      task.phaseVisits.length +
        (hasUnphased ? 1 : 0) +
        plannedPhases.length -
        lanes.length,
    ),
    omittedNodes: Math.max(0, task.dispatches.length - nodes.length),
    omittedEdges: Math.max(0, totalEdgeCount - edges.length),
  };
}

// 【補足】ディスパッチ状態の表示ラベル（i18n キー workflow.dispatch.<status>）。
// `ReturnType<typeof useI18n>['t']` は「useI18n の戻り値の t プロパティの型」を取り出す型演算。
function statusLabel(
  status: DaemonWorkflowDispatchStatus,
  t: ReturnType<typeof useI18n>['t'],
): string {
  return t(`workflow.dispatch.${status}`);
}

function statusIcon(status: DaemonWorkflowDispatchStatus): ReactNode {
  switch (status) {
    case 'completed':
      return <CheckIcon aria-hidden="true" />;
    case 'cached':
      return <CheckCheckIcon aria-hidden="true" />;
    case 'failed':
      return <XIcon aria-hidden="true" />;
    case 'cancelled':
      return <BanIcon aria-hidden="true" />;
    case 'queued':
      return <ClockIcon aria-hidden="true" />;
    default:
      // Running draws its own spinner in CSS.
      // 実行中（running）は CSS で独自のスピナーを描くのでアイコンは不要。
      return null;
  }
}

// 【補足】ディスパッチの経過時間。未開始なら '—'。未終了なら「タスク開始時刻 + タスク実行時間」を
// 現在時刻の代わりに使う（ブラウザの時計ではなくデーモンが報告した時間軸で計算し、ずれを避ける）。
function dispatchRuntime(
  task: DaemonSessionWorkflowTaskStatus,
  dispatch: DaemonWorkflowDispatchStatusEntry,
): string {
  if (dispatch.startedAt === undefined) return '—';
  const now = task.startTime + task.runtimeMs;
  return formatRuntime((dispatch.endedAt ?? now) - dispatch.startedAt);
}

// 【補足】最初に選択しておくノードを決める。ユーザーの注意が必要な順に:
// 承認待ちのエージェント → 失敗 → 実行中 → 待機中 → 先頭 → 無ければ空文字。
// `?.id ?? ...` の連鎖で「見つからなければ次の候補」を表現している。
function initialDispatchId(task: DaemonSessionWorkflowTaskStatus): string {
  const approvalSubagentIds = new Set(
    (task.pendingApprovals ?? []).map((approval) => approval.subagentId),
  );
  return (
    task.dispatches.find(
      (dispatch) =>
        dispatch.subagentId && approvalSubagentIds.has(dispatch.subagentId),
    )?.id ??
    task.dispatches.find((dispatch) => dispatch.status === 'failed')?.id ??
    task.dispatches.find((dispatch) => dispatch.status === 'running')?.id ??
    task.dispatches.find((dispatch) => dispatch.status === 'queued')?.id ??
    task.dispatches[0]?.id ??
    ''
  );
}

// 【補足】表示中の履歴実行を JSON ファイルとしてダウンロードさせる。
// 1. 必要なフィールドだけを抜き出して（プロンプトやエラー本文などは含めない）JSON 文字列化する。
// 2. Blob から一時的なオブジェクト URL を作り、非表示の <a download> を DOM に追加してクリックさせる。
// 3. finally で URL を解放（revokeObjectURL）してメモリリークを防ぐ。
// ファイル名の実行 ID は英数字と . _ - 以外を '-' に置き換えて安全にしている。
function downloadWorkflowHistory(
  task: DaemonSessionWorkflowTaskStatus,
  runs: readonly DaemonSessionWorkflowTaskStatus[],
): void {
  const content = JSON.stringify(
    {
      schemaVersion: 1,
      contextRunId: task.id,
      exportedAt: new Date().toISOString(),
      runs: runs.map((run) => ({
        id: run.id,
        toolUseId: run.toolUseId,
        sourceRunId: run.sourceRunId,
        sourceRef: run.sourceRef,
        workflowCallsTruncated: run.workflowCallsTruncated,
        workflowCalls: run.workflowCalls?.map(
          ({ id, stepId, workflowName, status, startedAt, endedAt }) => ({
            id,
            stepId,
            workflowName,
            status,
            startedAt,
            endedAt,
          }),
        ),
        startMode: run.startMode,
        status: run.status,
        startTime: run.startTime,
        endTime: run.endTime,
        runtimeMs: run.runtimeMs,
        phaseVisits: run.phaseVisits.map(
          ({ id, index, startedAt, endedAt }) => ({
            id,
            index,
            startedAt,
            endedAt,
          }),
        ),
        dispatches: run.dispatches.map(
          ({
            id,
            phaseVisitId,
            stepId,
            workflowCallId,
            status,
            dependsOn,
            queuedAt,
            startedAt,
            endedAt,
          }) => ({
            id,
            phaseVisitId,
            stepId,
            workflowCallId,
            status,
            dependsOn,
            queuedAt,
            startedAt,
            endedAt,
          }),
        ),
        agentsDispatched: run.agentsDispatched,
        agentsCompleted: run.agentsCompleted,
        tokensSpent: run.tokensSpent,
        tokenBudgetTotal: run.tokenBudgetTotal,
      })),
    },
    null,
    2,
  );
  const url = URL.createObjectURL(
    new Blob([content], { type: 'application/json' }),
  );
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = `workflow-${task.id.replace(/[^a-zA-Z0-9._-]/g, '-')}-history.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}

// 【補足】props の意味:
// - task: 表示する実行。sourceTask: 再実行/リトライ元の実行（比較用）。
// - historyTasks: 保存済みの過去実行一覧。historyActionBusy: 削除処理中はボタンを無効化。
// - onDeleteHistory: 保存済み実行の削除（2 回クリックで確定する方式）。
// - actions: 一時停止/停止/再実行などの操作ボタン（TasksStatusMessage.tsx から渡される）。
// - onOpenSubagent: ノードクリックでサブエージェント詳細を開く関数（省略時はコンテキストから取得）。
export function WorkflowExecutionView({
  task,
  sourceTask,
  historyTasks = [],
  historyActionBusy = false,
  onDeleteHistory,
  actions,
  onOpenSubagent,
}: {
  task: DaemonSessionWorkflowTaskStatus;
  sourceTask?: DaemonSessionWorkflowTaskStatus;
  historyTasks?: readonly DaemonSessionWorkflowTaskStatus[];
  historyActionBusy?: boolean;
  onDeleteHistory?: (runId: string) => void;
  /** Run controls (pause / stop / rerun …) shown at the end of the metrics strip. （指標ストリップの末尾に表示する実行操作ボタン（一時停止 / 停止 / 再実行 …）） */
  actions?: ReactNode;
  onOpenSubagent?: OpenSubagentDetails;
}) {
  const { t } = useI18n();
  const openAgentDetails = useWorkflowAgentDetails(task, onOpenSubagent);
  // 【補足】SVG の矢印マーカー用の一意な ID。同じページに複数のビューがあっても衝突しないよう
  // React の useId() を使う（':' は CSS / url(#...) 参照で扱いにくいので除去）。
  const markerId = `workflow-arrow-${useId().replaceAll(':', '')}`;
  const [viewportElement, setViewportElement] = useState<HTMLDivElement | null>(
    null,
  );
  const [viewportWidth, setViewportWidth] = useState(0);
  // 【補足】ビューポート要素の幅を ResizeObserver で監視する。useLayoutEffect は描画前（DOM 反映直後）に
  // 同期実行されるので、初回描画で幅が反映され、ちらつきを抑えられる。ref に useState のセッターを
  // 渡す（callback ref）ことで、要素が付いた時点で再実行される。
  useLayoutEffect(() => {
    if (!viewportElement || typeof ResizeObserver === 'undefined') return;
    const measure = () => setViewportWidth(viewportElement.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewportElement);
    return () => observer.disconnect();
  }, [viewportElement]);
  // 【補足】2 段階のレイアウト: まず最小レーン幅で計算してレーン数を得て、ビューポート幅をレーン数で
  // 割った幅が最小幅より大きければ、その幅で再計算する（小さければ横スクロールになる）。
  const baseLayout = useMemo(() => buildWorkflowGraphLayout(task), [task]);
  const laneWidth =
    viewportWidth > 0
      ? Math.floor(viewportWidth / baseLayout.lanes.length)
      : LANE_MIN_WIDTH;
  const layout = useMemo(
    () =>
      laneWidth <= LANE_MIN_WIDTH
        ? baseLayout
        : buildWorkflowGraphLayout(task, { laneWidth }),
    [baseLayout, laneWidth, task],
  );
  const [selectedId, setSelectedId] = useState(() => initialDispatchId(task));
  const [hoveredDispatchId, setHoveredDispatchId] = useState('');
  const [focusedDispatchId, setFocusedDispatchId] = useState('');
  const [showComparison, setShowComparison] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [historyFilter, setHistoryFilter] =
    useState<WorkflowHistoryFilter>('all');
  const [pendingDeleteRunId, setPendingDeleteRunId] = useState('');
  const [comparisonRunId, setComparisonRunId] = useState(
    () => task.sourceRunId ?? '',
  );
  // Every approval id this view has already reacted to. A single
  // last-observed id cannot tell "a new approval arrived" from "the newest
  // was settled and an older one is now last" — answering the newest of two
  // then made the next poll re-steal the inspector from whatever node the
  // user had deliberately selected. Seeded with what is pending at mount so
  // the initial selection is not re-applied on the first tick.
  //
  // 日本語
  // このビューがすでに反応済みの承認 ID すべて。「最後に観測した ID」1 つだけでは、「新しい承認が
  // 届いた」のか「最新のものが処理済みになり、古いものが末尾になった」のかを区別できない。
  // そのため 2 件のうち新しい方に回答すると、次のポーリングで、ユーザーが意図して選んでいたノードから
  // インスペクターの選択を奪い直してしまっていた。マウント時点で保留中のものを初期値として入れておき、
  // 初回の更新で初期選択が再適用されないようにしている。
  // 【補足】useRef は再描画を起こさずに値を保持する入れ物（インスタンスフィールドに近い）。
  const acknowledgedApprovalIdsRef = useRef<Set<string>>(
    new Set((task.pendingApprovals ?? []).map((a) => a.approvalId)),
  );
  // 【補足】最後のフェーズ訪問がまだ終わっていなければ、それが現在アクティブなレーン（強調表示する）。
  // `at(-1)` は配列の末尾要素（負のインデックスで後ろから数える）。
  const lastPhaseVisit = task.phaseVisits.at(-1);
  const activePhaseVisitId =
    lastPhaseVisit?.endedAt === undefined ? lastPhaseVisit?.id : undefined;

  // 【補足】選択中のディスパッチが（ポーリング結果から）消えたら、初期選択規則で選び直す。
  useEffect(() => {
    if (task.dispatches.some((dispatch) => dispatch.id === selectedId)) return;
    setSelectedId(initialDispatchId(task));
  }, [selectedId, task]);

  // 【補足】別の実行（task.id / sourceRunId が変わった）を表示し始めたら、選択・履歴表示・比較・
  // 削除確認・ホバー状態などの UI 状態をすべて初期化する。
  useEffect(() => {
    setSelectedId(initialDispatchId(task));
    setShowComparison(false);
    setShowHistory(false);
    setHistoryFilter('all');
    setPendingDeleteRunId('');
    setComparisonRunId(task.sourceRunId ?? '');
    setHoveredDispatchId('');
    setFocusedDispatchId('');
    acknowledgedApprovalIdsRef.current = new Set(
      (task.pendingApprovals ?? []).map((approval) => approval.approvalId),
    );
    // Polling replaces the task object; reset selection only when the run
    // changes.
    // ポーリングのたびに task オブジェクトは置き換わる。選択のリセットは実行そのものが変わったときだけ行う
    // （そのため依存配列は task 全体ではなく task.id と task.sourceRunId にしている）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.id, task.sourceRunId]);

  // 【補足】まだ反応していない新しい承認要求（ツール実行の許可待ちなど）が届いたら、それを出した
  // エージェントのノードを自動選択し、インスペクターに承認の案内を表示させる。
  useEffect(() => {
    const latest = task.pendingApprovals?.at(-1);
    if (!latest) return;
    const acknowledged = acknowledgedApprovalIdsRef.current;
    if (acknowledged.has(latest.approvalId)) return;
    acknowledged.add(latest.approvalId);
    const owner = task.dispatches.find(
      (dispatch) => dispatch.subagentId === latest.subagentId,
    );
    if (owner) setSelectedId(owner.id);
  }, [task.dispatches, task.pendingApprovals]);

  const selected =
    task.dispatches.find((dispatch) => dispatch.id === selectedId) ?? null;
  // 【補足】ホバー（無ければキーボードフォーカス）中のノードと、辺で直接つながったノードを強調し、
  // それ以外を薄く表示する（data-path-emphasis = active / related / dimmed）。
  const emphasizedDispatchId = hoveredDispatchId || focusedDispatchId;
  const emphasizedDispatchIds = useMemo(() => {
    const related = new Set<string>();
    if (!emphasizedDispatchId) return related;
    related.add(emphasizedDispatchId);
    for (const edge of layout.edges) {
      if (edge.from === emphasizedDispatchId) related.add(edge.to);
      if (edge.to === emphasizedDispatchId) related.add(edge.from);
    }
    return related;
  }, [emphasizedDispatchId, layout.edges]);
  const approvalBySubagentId = new Map(
    (task.pendingApprovals ?? []).map((approval) => [
      approval.subagentId,
      approval,
    ]),
  );
  const selectedApproval = selected?.subagentId
    ? approvalBySubagentId.get(selected.subagentId)
    : undefined;
  const labelById = new Map(
    task.dispatches.map((dispatch) => [dispatch.id, dispatch.label]),
  );
  const running = task.dispatches.filter(
    (dispatch) => dispatch.status === 'running',
  ).length;
  const queued = task.dispatches.filter(
    (dispatch) => dispatch.status === 'queued',
  ).length;
  const cached = task.dispatches.filter(
    (dispatch) => dispatch.status === 'cached',
  ).length;
  const tokenText = task.tokenBudgetTotal
    ? `${formatContextTokens(task.tokensSpent)} / ${formatContextTokens(task.tokenBudgetTotal)}`
    : formatContextTokens(task.tokensSpent);
  // 【補足】比較・履歴に使う過去の実行一覧。元実行と保存済み履歴を ID で重複排除し（現在の実行は除く）、
  // 開始時刻の新しい順に並べる。
  const historicalRuns = useMemo(() => {
    const byId = new Map<string, DaemonSessionWorkflowTaskStatus>();
    if (sourceTask && sourceTask.id !== task.id) {
      byId.set(sourceTask.id, sourceTask);
    }
    for (const historicalTask of historyTasks) {
      if (historicalTask.id !== task.id) {
        byId.set(historicalTask.id, historicalTask);
      }
    }
    return [...byId.values()].sort((a, b) => b.startTime - a.startTime);
  }, [historyTasks, sourceTask, task.id]);
  const filteredHistoricalRuns = historicalRuns.filter(
    (historicalTask) =>
      historyFilter === 'all' || historicalTask.status === historyFilter,
  );
  const comparableSource = historicalRuns.find(
    (historicalTask) => historicalTask.id === task.sourceRunId,
  );
  const comparisonTask =
    historicalRuns.find(
      (historicalTask) => historicalTask.id === comparisonRunId,
    ) ?? comparableSource;
  const hasLineage = Boolean(task.sourceRunId && task.startMode);
  // 【補足】履歴バー（JSX を変数に入れておき、下の 2 つの return の両方で使う）。表示条件は
  // 「履歴から復元した実行」「再実行/リトライ由来」「保存済みの過去実行がある」のいずれか。
  // 構成: 説明文と cached 件数バッジ / 削除・履歴一覧・比較ボタン / 履歴一覧（状態フィルター・
  // JSON エクスポート・各実行の比較/削除）/ 比較表（状態・実行時間・エージェント数・トークン数）。
  // 削除は 1 回目のクリックで確認状態（pendingDeleteRunId）にし、2 回目で onDeleteHistory を呼ぶ。
  // `cond && (<JSX/>)` は条件が偽なら false（何も描画しない）になる React の慣用句。
  const history = (task.isHistorical ||
    hasLineage ||
    historicalRuns.length > 0) && (
    <>
      <div className={styles.historyBar}>
        <div className={styles.historyLead}>
          <span>
            {hasLineage
              ? t(
                  task.startMode === 'retry'
                    ? 'workflow.history.retry'
                    : 'workflow.history.rerun',
                  { runId: task.sourceRunId ?? '' },
                )
              : task.isHistorical
                ? t('workflow.history.restored')
                : t('workflow.history.saved', {
                    count: historicalRuns.length,
                  })}
          </span>
          {cached > 0 && (
            <span className={styles.cachedBadge}>
              {t('workflow.history.cached', { count: cached })}
            </span>
          )}
        </div>
        <div className={styles.historyActions}>
          {task.isHistorical && onDeleteHistory && (
            <button
              type="button"
              className={
                pendingDeleteRunId === task.id
                  ? styles.confirmDeleteButton
                  : styles.compareButton
              }
              disabled={historyActionBusy}
              onClick={() => {
                if (pendingDeleteRunId !== task.id) {
                  setPendingDeleteRunId(task.id);
                  return;
                }
                onDeleteHistory(task.id);
              }}
            >
              {pendingDeleteRunId === task.id
                ? t('workflow.history.confirmDelete')
                : t('workflow.history.deleteSaved')}
            </button>
          )}
          {historicalRuns.length > 0 && (
            <button
              type="button"
              className={styles.compareButton}
              aria-expanded={showHistory}
              onClick={() => setShowHistory((visible) => !visible)}
            >
              {showHistory
                ? t('workflow.history.hideRuns')
                : t('workflow.history.showRuns', {
                    count: historicalRuns.length,
                  })}
            </button>
          )}
          {comparableSource && (
            <button
              type="button"
              className={styles.compareButton}
              aria-expanded={
                showComparison && comparisonTask?.id === comparableSource.id
              }
              onClick={() => {
                setComparisonRunId(comparableSource.id);
                setShowComparison(
                  !showComparison || comparisonTask?.id !== comparableSource.id,
                );
              }}
            >
              {showComparison && comparisonTask?.id === comparableSource.id
                ? t('workflow.history.hideComparison')
                : t('workflow.history.compare')}
            </button>
          )}
        </div>
      </div>
      {showHistory && historicalRuns.length > 0 && (
        <div className={styles.historyLedger} data-run-history>
          <div className={styles.historyTools}>
            <label>
              <span>{t('workflow.history.filter')}</span>
              <select
                value={historyFilter}
                aria-label={t('workflow.history.filter')}
                onChange={(event) =>
                  setHistoryFilter(event.target.value as WorkflowHistoryFilter)
                }
              >
                <option value="all">{t('workflow.history.filterAll')}</option>
                <option value="completed">{t('tasks.completed')}</option>
                <option value="failed">{t('tasks.failed')}</option>
                <option value="cancelled">{t('tasks.cancelled')}</option>
              </select>
            </label>
            <span>
              {t('workflow.history.visibleCount', {
                count: filteredHistoricalRuns.length,
                total: historicalRuns.length,
              })}
            </span>
            <button
              type="button"
              className={styles.compareButton}
              disabled={filteredHistoricalRuns.length === 0}
              onClick={() =>
                downloadWorkflowHistory(task, filteredHistoricalRuns)
              }
            >
              {t('workflow.history.exportVisible')}
            </button>
          </div>
          {filteredHistoricalRuns.length === 0 ? (
            <div className={styles.historyEmpty}>
              {t('workflow.history.filterEmpty')}
            </div>
          ) : (
            filteredHistoricalRuns.map((historicalTask) => (
              <div
                key={historicalTask.id}
                className={styles.historyRun}
                data-status={historicalTask.status}
                data-selected={
                  showComparison && comparisonTask?.id === historicalTask.id
                }
              >
                <button
                  type="button"
                  className={styles.historyRunSelect}
                  data-history-run={historicalTask.id}
                  aria-pressed={
                    showComparison && comparisonTask?.id === historicalTask.id
                  }
                  aria-label={t('workflow.history.compareRun', {
                    runId: historicalTask.id,
                  })}
                  onClick={() => {
                    const isCurrentComparison =
                      showComparison &&
                      comparisonTask?.id === historicalTask.id;
                    setComparisonRunId(historicalTask.id);
                    setShowComparison(!isCurrentComparison);
                  }}
                >
                  <span className={styles.historyRunIdentity}>
                    <code>{historicalTask.id}</code>
                    <small>{formatTimestamp(historicalTask.startTime)}</small>
                  </span>
                  <span className={styles.historyRunStatus}>
                    {t(`tasks.${historicalTask.status}`)}
                  </span>
                  <span>{formatRuntime(historicalTask.runtimeMs)}</span>
                  <span>
                    {historicalTask.agentsCompleted}/
                    {historicalTask.agentsDispatched}
                  </span>
                  <span>{formatContextTokens(historicalTask.tokensSpent)}</span>
                </button>
                {historicalTask.isHistorical && onDeleteHistory && (
                  <button
                    type="button"
                    className={
                      pendingDeleteRunId === historicalTask.id
                        ? styles.confirmDeleteButton
                        : styles.historyDeleteButton
                    }
                    disabled={historyActionBusy}
                    onClick={() => {
                      if (pendingDeleteRunId !== historicalTask.id) {
                        setPendingDeleteRunId(historicalTask.id);
                        return;
                      }
                      onDeleteHistory(historicalTask.id);
                    }}
                  >
                    {pendingDeleteRunId === historicalTask.id
                      ? t('workflow.history.confirmDelete')
                      : t('workflow.history.delete')}
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      )}
      {showComparison && comparisonTask && (
        <div className={styles.comparison} data-run-comparison>
          <span className={styles.comparisonMetric} />
          <div className={styles.comparisonRun}>
            <strong>
              {comparisonTask.id === task.sourceRunId
                ? t('workflow.history.source')
                : t('workflow.history.compared')}
            </strong>
            <code>{comparisonTask.id}</code>
          </div>
          <div className={styles.comparisonRun}>
            <strong>{t('workflow.history.current')}</strong>
            <code>{task.id}</code>
          </div>

          <span className={styles.comparisonMetric}>
            {t('workflow.history.status')}
          </span>
          <span
            className={styles.comparisonValue}
            data-status={comparisonTask.status}
          >
            {t(`tasks.${comparisonTask.status}`)}
          </span>
          <span className={styles.comparisonValue} data-status={task.status}>
            {t(`tasks.${task.status}`)}
          </span>

          <span className={styles.comparisonMetric}>
            {t('tasks.detail.runtime')}
          </span>
          <span className={styles.comparisonValue}>
            {formatRuntime(comparisonTask.runtimeMs)}
          </span>
          <span className={styles.comparisonValue}>
            {formatRuntime(task.runtimeMs)}
          </span>

          <span className={styles.comparisonMetric}>
            {t('workflow.history.agents')}
          </span>
          <span className={styles.comparisonValue}>
            {comparisonTask.agentsCompleted}/{comparisonTask.agentsDispatched}
          </span>
          <span className={styles.comparisonValue}>
            {task.agentsCompleted}/{task.agentsDispatched}
          </span>

          <span className={styles.comparisonMetric}>
            {t('tasks.detail.tokenCount')}
          </span>
          <span className={styles.comparisonValue}>
            {formatContextTokens(comparisonTask.tokensSpent)}
          </span>
          <span className={styles.comparisonValue}>
            {formatContextTokens(task.tokensSpent)}
          </span>
        </div>
      )}
    </>
  );

  // 【補足】ディスパッチも予定フェーズも無い場合は、グラフの代わりに「待機中」（履歴なら「記録なし」）を表示する。
  if (
    task.dispatches.length === 0 &&
    !layout.lanes.some((lane) => lane.planned)
  ) {
    return (
      <div className={styles.root} data-plan-interactive>
        {history}
        {actions && (
          <div className={styles.toolbar}>
            <div className={styles.metrics} />
            <div className={styles.toolbarActions}>{actions}</div>
          </div>
        )}
        <div className={styles.empty}>
          {task.isHistorical
            ? t('workflow.graph.notRecorded')
            : t('workflow.graph.waiting')}
        </div>
      </div>
    );
  }

  // 【補足】本体の描画構成:
  // 1. 履歴バー → 2. 指標ストリップ（完了/起動エージェント数、実行中・待機中数、トークン、承認待ち数）と操作ボタン
  // 3. 描画上限で省略した件数の通知
  // 4. ワークベンチ: 横スクロール可能なキャンバス（絶対配置のレーン、SVG の辺、ボタンとしてのノード）
  //    と、選択ノードのインスペクター（プロンプト・承認案内・実行時間・依存先・エラー）。
  // CSS カスタムプロパティ（'--workflow-...'）は通常の CSSProperties 型に無いので `as CSSProperties` でキャストしている。
  // ノードはクリックで選択 + 詳細パネルを開き、フォーカス時も選択する（キーボード操作対応）。
  return (
    <div
      className={styles.root}
      data-plan-interactive
      data-selected-dispatch={selected?.id}
    >
      {history}
      <div className={styles.toolbar} data-workflow-summary>
        <div className={styles.metrics}>
          <span>
            <strong>
              {task.agentsCompleted}/{task.agentsDispatched}
            </strong>{' '}
            {t('workflow.metric.agents')}
          </span>
          {running > 0 && (
            <span>
              <strong>{running}</strong> {t('workflow.metric.running')}
            </span>
          )}
          {queued > 0 && (
            <span>
              <strong>{queued}</strong> {t('workflow.metric.queued')}
            </span>
          )}
          <span>
            <strong>{tokenText}</strong> {t('workflow.metric.tokens')}
          </span>
          {task.pendingApprovalCount > 0 && (
            <span className={styles.approvalMetric}>
              <strong>{task.pendingApprovalCount}</strong>{' '}
              {t('workflow.approvalNeeded')}
            </span>
          )}
        </div>
        {actions && <div className={styles.toolbarActions}>{actions}</div>}
      </div>
      {(layout.omittedLanes > 0 ||
        layout.omittedNodes > 0 ||
        layout.omittedEdges > 0) && (
        <div
          className={styles.graphOmission}
          data-workflow-graph-omission
          role="status"
        >
          {t('workflow.graph.omitted', {
            lanes: layout.omittedLanes,
            nodes: layout.omittedNodes,
            edges: layout.omittedEdges,
          })}
        </div>
      )}
      <div className={styles.workbench}>
        <div className={styles.viewport} ref={setViewportElement}>
          <div
            className={styles.canvas}
            style={
              {
                minWidth: `max(100%, ${layout.width}px)`,
                height: `${layout.height}px`,
                '--workflow-lane-header-height': `${LANE_HEADER_HEIGHT}px`,
              } as CSSProperties
            }
          >
            {layout.lanes.map((lane, position) => {
              const dispatchCount =
                layout.dispatchCountByLaneId.get(lane.id) ?? 0;
              const isLast = position === layout.lanes.length - 1;
              return (
                <div
                  key={lane.id ?? 'no-phase'}
                  className={styles.lane}
                  data-workflow-lane={lane.id ?? 'no-phase'}
                  data-planned={lane.planned ? true : undefined}
                  data-active={lane.id === activePhaseVisitId || undefined}
                  data-last={isLast || undefined}
                  style={{
                    left: `${lane.index * layout.laneWidth}px`,
                    // The last lane absorbs any width the canvas has beyond
                    // the lane grid so the graph never ends in a blank column.
                    // 最後のレーンは、キャンバスがレーンの格子より広い分の幅を吸収する（right: 0 で右端まで伸ばす）。
                    // これによりグラフが空白の列で終わることがない。
                    ...(isLast
                      ? { right: 0 }
                      : { width: `${layout.laneWidth}px` }),
                  }}
                >
                  <div className={styles.laneHeading}>
                    <span className={styles.laneIndex}>
                      {String(lane.index + 1).padStart(2, '0')}
                    </span>
                    <strong>
                      {lane.id === null ? t('workflow.noPhase') : lane.title}
                    </strong>
                    <small>
                      {lane.planned
                        ? t('workflow.phase.notStarted')
                        : t('workflow.dispatchCount', { count: dispatchCount })}
                    </small>
                  </div>
                  {lane.planned?.detail && (
                    <p className={styles.plannedDetail}>
                      {lane.planned.detail}
                    </p>
                  )}
                </div>
              );
            })}
            <svg
              className={styles.edges}
              width={layout.width}
              height={layout.height}
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              aria-hidden="true"
            >
              <defs>
                <marker
                  id={markerId}
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="5"
                  markerHeight="5"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 0 L 10 5 L 0 10 z" />
                </marker>
              </defs>
              {layout.edges.map((edge) => {
                const targetStatus = layout.dispatchStatusById.get(edge.to);
                const isRelated =
                  edge.from === emphasizedDispatchId ||
                  edge.to === emphasizedDispatchId;
                return (
                  <path
                    key={`${edge.from}:${edge.to}`}
                    d={edge.d}
                    className={styles.edge}
                    data-status={targetStatus}
                    data-workflow-edge={`${edge.from}:${edge.to}`}
                    data-path-emphasis={
                      emphasizedDispatchId
                        ? isRelated
                          ? 'related'
                          : 'dimmed'
                        : undefined
                    }
                    markerEnd={`url(#${markerId})`}
                  />
                );
              })}
            </svg>
            {layout.nodes.map(({ dispatch, x, y }) => {
              const approval = dispatch.subagentId
                ? approvalBySubagentId.get(dispatch.subagentId)
                : undefined;
              const pathEmphasis = emphasizedDispatchId
                ? dispatch.id === emphasizedDispatchId
                  ? 'active'
                  : emphasizedDispatchIds.has(dispatch.id)
                    ? 'related'
                    : 'dimmed'
                : undefined;
              return (
                <button
                  key={dispatch.id}
                  type="button"
                  className={styles.node}
                  data-status={dispatch.status}
                  data-workflow-dispatch={dispatch.id}
                  data-workflow-approval={approval?.approvalId}
                  data-path-emphasis={pathEmphasis}
                  aria-pressed={dispatch.id === selected?.id}
                  onClick={() => {
                    setSelectedId(dispatch.id);
                    openAgentDetails(dispatch);
                  }}
                  onMouseEnter={() => setHoveredDispatchId(dispatch.id)}
                  onMouseLeave={() => setHoveredDispatchId('')}
                  onFocus={() => {
                    setFocusedDispatchId(dispatch.id);
                    setSelectedId(dispatch.id);
                  }}
                  onBlur={() => setFocusedDispatchId('')}
                  style={
                    {
                      left: `${x}px`,
                      top: `${y}px`,
                      '--workflow-node-width': `${layout.nodeWidth}px`,
                      '--workflow-node-height': `${NODE_HEIGHT}px`,
                    } as CSSProperties
                  }
                >
                  <span className={styles.nodeState}>
                    {approval ? (
                      <CircleHelpIcon aria-hidden="true" />
                    ) : (
                      statusIcon(dispatch.status)
                    )}
                  </span>
                  <span className={styles.nodeCopy}>
                    <strong>{dispatch.label}</strong>
                    <small>
                      <span className={styles.nodeStatus}>
                        {approval
                          ? t('workflow.approvalNeeded')
                          : statusLabel(dispatch.status, t)}
                      </span>
                      <span className={styles.nodeTime}>
                        {dispatchRuntime(task, dispatch)}
                      </span>
                    </small>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
        {selected && (
          <aside className={styles.inspector}>
            <div className={styles.inspectorHeading}>
              <span>{t('workflow.selectedDispatch')}</span>
              <strong>{selected.label}</strong>
              <small data-status={selected.status}>
                {statusLabel(selected.status, t)}
              </small>
            </div>
            <p className={styles.inspectorPrompt} data-workflow-prompt>
              {selected.prompt}
            </p>
            {selectedApproval && (
              <div className={styles.approvalCallout}>
                <strong>{t('workflow.approvalNeeded')}</strong>
                <span>{selectedApproval.description}</span>
                <small>
                  {selectedApproval.name} · {t('workflow.respondInChat')}
                </small>
              </div>
            )}
            <dl>
              <div>
                <dt>{t('tasks.detail.runtime')}</dt>
                <dd>{dispatchRuntime(task, selected)}</dd>
              </div>
              <div>
                <dt>{t('workflow.dependencies')}</dt>
                <dd>
                  {selected.dependsOn.length > 0
                    ? selected.dependsOn
                        .map((id) => labelById.get(id) ?? id)
                        .join(', ')
                    : '—'}
                </dd>
              </div>
            </dl>
            {selected.error && (
              <div className={styles.dispatchError}>{selected.error}</div>
            )}
          </aside>
        )}
      </div>
    </div>
  );
}
