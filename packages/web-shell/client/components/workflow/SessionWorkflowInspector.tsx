// 【補足】このファイルの役割: ワークフロー（プラン実行）の詳細パネル（インスペクター）を描画する
// React コンポーネント。全体サマリー（進捗バー・実行中エージェント数・要対応数）、要対応ステップ、
// 全ステップ一覧、選択中ステップの詳細（上流/下流の依存・紐づくサブエージェント）、
// 最近のアクティビティ、成果物（artifacts）を表示する。
// - 呼び出し元: client/components/artifacts/ArtifactPanel.tsx（右側パネルの 'workflow' タブで
//   <SessionWorkflowInspector {...workflow} /> として描画）。props は client/App.tsx が組み立てる。
// - canvasMode（App.tsx で mainView === 'cockpit' のとき true）では、中央の ./SessionWorkflowCockpit.tsx が
//   グラフを表示しているため、ここでは選択ステップの詳細だけを出す。
// - 派生データ（projection）は ./session-workflow-model.ts で計算する。
import { useEffect, useMemo, useState } from 'react';
import type {
  DaemonSessionArtifact,
  DaemonSessionTaskStatus,
} from '@qwen-code/sdk/daemon';
import {
  AlertCircleIcon,
  ArrowUpRightIcon,
  ChevronRightIcon,
  GitBranchIcon,
} from 'lucide-react';
import type { ACPToolCall, TodoItem } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { artifactDisplayName } from '../artifacts/artifactUtils';
import { getSubagentDetailsUnavailableReason } from '../messages/toolFormatting';
import { formatRuntime } from '../../utils/formatRuntime';
import {
  buildSessionWorkflowProjection,
  getDefaultWorkflowTodoId,
  workflowClock,
  workflowInitials,
  workflowTaskStatusKey,
  type SessionWorkflowProjection,
} from './session-workflow-model';
import styles from './SessionWorkflowInspector.module.css';

/**
 * Activity rows shown before the list asks to be expanded. The summary beside
 * it reports the true total, so the remainder must stay reachable.
 *
 * 日本語
 * 一覧の展開を求める前に表示するアクティビティ行数。横の要約は本当の総数を表示するので、
 * 残りの行にも（「すべて表示」ボタンで）到達できなければならない。
 */
const ACTIVITY_PREVIEW_COUNT = 6;

// 【補足】props の主な意味:
// - selectedTodoId / onSelectedTodoIdChange: 選択中ステップ（親が状態を持つ制御コンポーネント形式）。
// - onExpandGraph: コックピット（グラフ全画面表示）へ切り替える。
// - onOpenSubagent / onOpenArtifact: サブエージェント詳細・成果物を開く。onOpenArtifact 未指定なら成果物ボタンは無効。
// - canvasMode: true なら選択ステップの詳細だけを表示する簡易モード。
export interface SessionWorkflowInspectorProps {
  todos: readonly TodoItem[];
  tools: readonly ACPToolCall[];
  tasks: readonly DaemonSessionTaskStatus[];
  /**
   * The projection shared by every workflow surface for this render. The app
   * derives it once and hands the same object to the cockpit, the embedded
   * graph and this inspector; when absent it is derived from the raw props.
   *
   * 日本語
   * この描画ですべてのワークフロー画面が共有する projection。アプリはこれを 1 回だけ導出し、
   * 同じオブジェクトをコックピット、埋め込みグラフ、このインスペクターに渡す。
   * 指定がない場合は生の props から導出する。
   */
  projection?: SessionWorkflowProjection;
  artifacts: readonly DaemonSessionArtifact[];
  selectedTodoId?: string;
  onSelectedTodoIdChange: (todoId: string | undefined) => void;
  onExpandGraph: () => void;
  onOpenSubagent: (tool: ACPToolCall) => void;
  onOpenArtifact?: (artifactId: string) => void;
  canvasMode?: boolean;
}

export function SessionWorkflowInspector({
  todos,
  tools,
  tasks,
  projection: sharedProjection,
  artifacts,
  selectedTodoId,
  onSelectedTodoIdChange,
  onExpandGraph,
  onOpenSubagent,
  onOpenArtifact,
  canvasMode = false,
}: SessionWorkflowInspectorProps) {
  const { language, t } = useI18n();
  // Fallback only: with the app's shared projection this returns the
  // passed-in object without rebuilding.
  // あくまでフォールバック: アプリの共有 projection があれば、渡されたオブジェクトを作り直さずに返す。
  const projection = useMemo(
    () =>
      sharedProjection ?? buildSessionWorkflowProjection(todos, tools, tasks),
    [sharedProjection, tasks, todos, tools],
  );
  const defaultTodoId = getDefaultWorkflowTodoId(todos, projection);
  // Dependencies are stated as Todo ids, which are addresses, not labels. The
  // step number is what the list and the graph both show, so carry it into
  // every dependency reference.
  // 依存関係は todo ID で表現されるが、ID は「宛先」であってラベルではない。一覧とグラフの両方が
  // 表示しているのはステップ番号なので、すべての依存参照にその番号を付けて表示する。
  // 【補足】todo ID → 1 始まりのステップ番号の対応表。todos が変わったときだけ作り直す。
  const stepNumberById = useMemo(() => {
    const numbers = new Map<string, number>();
    todos.forEach((todo, index) => numbers.set(todo.id, index + 1));
    return numbers;
  }, [todos]);
  // 【補足】アクティビティ一覧を全件表示するか（初期は先頭 ACTIVITY_PREVIEW_COUNT 件のみ）。
  const [showAllActivity, setShowAllActivity] = useState(false);
  // 【補足】親から渡された選択 ID が現在のプランに無ければ、既定の todo を「実効的な選択」とみなす。
  // 描画はこの値で即座に行い、下の useEffect で親の状態も同期させる（1 フレームのちらつきを防ぐ）。
  const effectiveSelectedTodoId = projection.todosById.has(selectedTodoId ?? '')
    ? selectedTodoId
    : defaultTodoId;
  const selectedTodo = projection.todosById.get(effectiveSelectedTodoId ?? '');

  useEffect(() => {
    if (effectiveSelectedTodoId !== selectedTodoId) {
      onSelectedTodoIdChange(effectiveSelectedTodoId);
    }
  }, [effectiveSelectedTodoId, onSelectedTodoIdChange, selectedTodoId]);

  // 【補足】詳細を開けない理由（サブエージェントのセッションが未準備 subagentSessionReady === false など。
  // 戻り値は i18n キー）が無い場合だけサブエージェント詳細を開く。
  // ボタンは aria-disabled で見た目上無効にしているだけなので、クリック時にもここで再確認する。
  const openSubagentDetails = (tool: ACPToolCall) => {
    if (!getSubagentDetailsUnavailableReason(tool)) onOpenSubagent(tool);
  };

  // 【補足】プランが無い場合は空状態を表示する（以降の Hook 呼び出しより後なので Hook の順序規則に違反しない）。
  if (todos.length === 0) {
    return (
      <div className={styles.empty} data-testid="workflow-inspector-empty">
        <GitBranchIcon aria-hidden="true" />
        <strong>{t('workflow.empty.title')}</strong>
        <p>{t('workflow.empty.copy')}</p>
      </div>
    );
  }

  const selectedState = selectedTodo
    ? projection.states.get(selectedTodo.id)
    : undefined;
  const selectedTools = selectedTodo
    ? (projection.agentToolsByTodo.get(selectedTodo.id) ?? [])
    : [];
  // blockedBy is model-authored and can repeat an id — or name the todo
  // itself. Dedup before mapping so a repeated reference cannot emit a
  // duplicate key or a second link, and drop self-references with the same
  // rule the projection's dependentsByTodo builder applies, so the
  // inspector never shows a step blocked by itself.
  // blockedBy はモデル（LLM）が書くもので、同じ ID を繰り返したり todo 自身を指したりし得る。
  // マッピング前に重複を除き、繰り返し参照が重複した key や 2 つ目のリンクを生まないようにする。
  // さらに projection の dependentsByTodo 構築と同じ規則で自己参照を除外し、
  // インスペクターが「自分自身にブロックされたステップ」を表示しないようにする。
  // 【補足】プランに存在しない ID も除外している。
  const upstream = selectedTodo
    ? [...new Set(selectedTodo.blockedBy ?? [])].filter(
        (id) => id !== selectedTodo.id && projection.todosById.has(id),
      )
    : undefined;
  // The projection already derives this for the graph's edges; recomputing it
  // here rescanned every todo's `blockedBy` for the same answer. It also drops
  // a todo that lists itself in `blockedBy`, which the previous filter kept as
  // its own downstream step.
  // projection はグラフの辺のために既にこれを導出している。ここで再計算すると同じ答えのために
  // 全 todo の `blockedBy` を再走査していた。また、`blockedBy` に自分自身を挙げた todo も除外する
  // （以前のフィルターは、それを自分自身の下流ステップとして残していた）。
  const downstream = selectedTodo
    ? (projection.dependentsByTodo.get(selectedTodo.id) ?? [])
    : [];

  // A dependency reference selects the step it names: the list of ids was
  // read-only text, so following an edge meant finding the row by eye.
  // 依存参照をクリックすると、その参照先のステップを選択する。以前は ID の一覧が読み取り専用の
  // テキストだったため、依存の辺をたどるには目視で行を探す必要があった。
  const dependencyLink = (todoId: string) => {
    const target = projection.todosById.get(todoId);
    const number = stepNumberById.get(todoId);
    return (
      <li key={todoId}>
        <button
          className={styles.dependencyLink}
          data-plan-interactive
          data-testid={`workflow-dependency-${todoId}`}
          onClick={() => onSelectedTodoIdChange(todoId)}
          title={target?.content}
          type="button"
        >
          {number !== undefined && (
            <span className={styles.dependencyNumber}>{number}</span>
          )}
          <span>{target?.content ?? todoId}</span>
        </button>
      </li>
    );
  };

  // 【補足】選択ステップの詳細セクション。selectedTodo と selectedState が両方ある場合だけ JSX になり、
  // それ以外は falsy 値（undefined 等）になって React は何も描画しない（`&&` による条件付きレンダリング）。
  // サブエージェント行には、タスクがあれば実行時間・ツール呼び出し数・トークン数を metrics として表示する
  // （startTime が 0 以下ならまだ開始していないので実行時間は出さない）。
  const detail = selectedTodo && selectedState && (
    <section className={styles.detail} data-testid="workflow-step-detail">
      <div className={styles.sectionHeading}>
        <div>
          <span>{t('workflow.inspector.selectedStep')}</span>
          <h2>{selectedTodo.content}</h2>
        </div>
        <span className={styles.status} data-status={selectedState.status}>
          {t(`planExecution.status.${selectedState.status}`)}
        </span>
      </div>
      <code className={styles.stepId}>{selectedTodo.id}</code>
      <dl className={styles.dependencies}>
        <div>
          <dt>{t('workflow.dependencies.upstream')}</dt>
          <dd>
            {upstream?.length ? (
              <ul className={styles.dependencyList}>
                {upstream.map((id) => dependencyLink(id))}
              </ul>
            ) : (
              t('workflow.dependencies.none')
            )}
          </dd>
        </div>
        <div>
          <dt>{t('workflow.dependencies.unblocks')}</dt>
          <dd>
            {downstream.length ? (
              <ul className={styles.dependencyList}>
                {downstream.map((todo) => dependencyLink(todo.id))}
              </ul>
            ) : (
              t('workflow.dependencies.noDownstream')
            )}
          </dd>
        </div>
      </dl>
      <div className={styles.linkedAgents}>
        <h3>{t('planExecution.subagents')}</h3>
        {selectedTools.length ? (
          selectedTools.map((tool) => {
            const task = projection.tasksByTool.get(tool);
            const metrics = task
              ? [
                  task.startTime > 0 ? formatRuntime(task.runtimeMs) : '',
                  task.stats?.toolUses === undefined
                    ? ''
                    : t('planExecution.toolCalls', {
                        count: task.stats.toolUses,
                      }),
                  task.stats?.totalTokens === undefined
                    ? ''
                    : t('planExecution.tokens', {
                        count: task.stats.totalTokens.toLocaleString(),
                      }),
                ].filter(Boolean)
              : [];
            return (
              <button
                key={tool.callId}
                aria-disabled={
                  !!getSubagentDetailsUnavailableReason(tool) || undefined
                }
                title={t(
                  getSubagentDetailsUnavailableReason(tool) ??
                    'planExecution.openDetails',
                )}
                onClick={() => openSubagentDetails(tool)}
                type="button"
              >
                <span className={styles.itemText}>
                  <strong>
                    {tool.title || String(tool.args?.description ?? 'Agent')}
                  </strong>
                  {task && (
                    <small>
                      {task.recentActivities?.at(-1)?.description ||
                        task.description}
                    </small>
                  )}
                  {metrics.length > 0 && (
                    <small className={styles.metrics}>
                      {metrics.map((metric) => (
                        <span key={metric}>{metric}</span>
                      ))}
                    </small>
                  )}
                </span>
                {task && (
                  <span className={styles.stateLabel} data-status={task.status}>
                    {t(workflowTaskStatusKey(task.status))}
                  </span>
                )}
                <ArrowUpRightIcon aria-hidden="true" />
              </button>
            );
          })
        ) : (
          <p>{t('planExecution.noSubagents')}</p>
        )}
      </div>
    </section>
  );

  // 【補足】コックピット表示中はグラフが中央にあるので、ヒントと選択ステップの詳細だけを返す。
  if (canvasMode) {
    return (
      <div className={styles.inspector} data-testid="workflow-canvas-detail">
        <div className={styles.canvasHint}>
          <GitBranchIcon aria-hidden="true" />
          <span>{t('workflow.inspector.canvasHint')}</span>
        </div>
        {detail}
      </div>
    );
  }

  // 【補足】通常のインスペクター表示。上から順に:
  //   1. サマリー（全体ステータス、完了数/総数、進捗バー role="progressbar"、グラフ展開ボタン）
  //   2. 要対応ステップ（あれば）
  //   3. 全ステップ一覧（aria-pressed で選択状態を支援技術に伝える）
  //   4. 選択ステップの詳細（detail）
  //   5. 最近のアクティビティ（終了時刻、無ければ開始時刻を表示。起動ツールが分かる行はボタンにして詳細を開ける）
  //   6. 成果物（artifacts。1 件以上あるときだけ初期状態で展開）
  return (
    <div className={styles.inspector} data-testid="workflow-inspector">
      <section className={styles.summary}>
        <div className={styles.summaryHeading}>
          <div>
            <span>{t('workflow.inspector.summary')}</span>
            <strong>{t(projection.taskStatusI18nKey)}</strong>
          </div>
          <span
            className={styles.summaryCount}
            data-status={projection.taskStatusTone}
          >
            {projection.completedCount}/{todos.length}
          </span>
        </div>
        <div
          className={styles.progress}
          role="progressbar"
          aria-label={t('planExecution.overallProgress')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={projection.progressPercent}
        >
          <span style={{ width: `${projection.progressPercent}%` }} />
        </div>
        <div className={styles.summaryMeta}>
          <span>
            {t('workflow.inspector.activeAgents', {
              count: projection.activeAgents.length,
            })}
          </span>
          <span>
            {t('workflow.inspector.attentionCount', {
              count: projection.attentionTodos.length,
            })}
          </span>
        </div>
        <button
          className={styles.expandButton}
          onClick={onExpandGraph}
          type="button"
        >
          <GitBranchIcon aria-hidden="true" />
          {t('workflow.inspector.expandGraph')}
          <ChevronRightIcon aria-hidden="true" />
        </button>
      </section>

      {projection.attentionTodos.length > 0 && (
        <section className={styles.attention}>
          <div className={styles.compactHeading}>
            <h2>{t('workflow.tabs.attention')}</h2>
            <span>{projection.attentionTodos.length}</span>
          </div>
          {projection.attentionTodos.map((todo) => (
            <button
              aria-pressed={effectiveSelectedTodoId === todo.id}
              key={todo.id}
              onClick={() => onSelectedTodoIdChange(todo.id)}
              type="button"
            >
              <AlertCircleIcon
                aria-hidden="true"
                className={styles.attentionGlyph}
              />
              <span>{todo.content}</span>
              <ChevronRightIcon aria-hidden="true" />
            </button>
          ))}
        </section>
      )}

      <section className={styles.steps} data-testid="workflow-step-list">
        <div className={styles.compactHeading}>
          <h2>{t('workflow.inspector.allSteps')}</h2>
          <span>{todos.length}</span>
        </div>
        <div className={styles.stepList}>
          {todos.map((todo, index) => {
            const state = projection.states.get(todo.id);
            return (
              <button
                aria-pressed={effectiveSelectedTodoId === todo.id}
                key={todo.id}
                onClick={() => onSelectedTodoIdChange(todo.id)}
                type="button"
              >
                <span className={styles.stepIndex} data-status={state?.status}>
                  {index + 1}
                </span>
                <span className={styles.itemText}>
                  <strong>{todo.content}</strong>
                  <small>{todo.id}</small>
                </span>
                {state && (
                  <span
                    className={styles.stateLabel}
                    data-status={state.status}
                  >
                    {t(`planExecution.status.${state.status}`)}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </section>

      {detail}

      <details className={styles.collapsible} open>
        <summary>
          <span>{t('workflow.inspector.recentActivity')}</span>
          <small>{projection.activity.length}</small>
        </summary>
        <div className={styles.activityList}>
          {(showAllActivity
            ? projection.activity
            : projection.activity.slice(0, ACTIVITY_PREVIEW_COUNT)
          ).map((task) => {
            const tool = projection.toolsByTaskId.get(task.id);
            const at = task.endTime ?? task.startTime;
            const content = (
              <>
                <time dateTime={at ? new Date(at).toISOString() : undefined}>
                  {workflowClock(at, language)}
                </time>
                <span className={styles.activityAvatar}>
                  {workflowInitials(task.subagentType || task.label)}
                </span>
                <span className={styles.itemText}>
                  <strong>{task.label}</strong>
                  <small>
                    {task.recentActivities?.at(-1)?.description ||
                      task.description}
                  </small>
                </span>
                <span className={styles.stateLabel} data-status={task.status}>
                  {t(workflowTaskStatusKey(task.status))}
                </span>
              </>
            );
            return tool ? (
              <button
                key={task.id}
                aria-disabled={
                  !!getSubagentDetailsUnavailableReason(tool) || undefined
                }
                title={t(
                  getSubagentDetailsUnavailableReason(tool) ??
                    'planExecution.openDetails',
                )}
                onClick={() => openSubagentDetails(tool)}
                type="button"
              >
                {content}
              </button>
            ) : (
              <div key={task.id}>{content}</div>
            );
          })}
          {projection.activity.length === 0 && (
            <p>{t('workflow.activity.empty')}</p>
          )}
          {!showAllActivity &&
            projection.activity.length > ACTIVITY_PREVIEW_COUNT && (
              <button
                className={styles.showAllActivity}
                data-plan-interactive
                data-testid="workflow-activity-show-all"
                onClick={() => setShowAllActivity(true)}
                type="button"
              >
                {t('workflow.activity.showAll', {
                  count: projection.activity.length,
                })}
              </button>
            )}
        </div>
      </details>

      <details className={styles.collapsible} open={artifacts.length > 0}>
        <summary>
          <span>{t('workflow.deliverables.title')}</span>
          <small>{artifacts.length}</small>
        </summary>
        <div className={styles.deliverables}>
          {artifacts.map((artifact) => (
            <button
              disabled={!onOpenArtifact}
              key={artifact.id}
              onClick={() => onOpenArtifact?.(artifact.id)}
              type="button"
            >
              <span className={styles.itemText}>
                <strong>{artifactDisplayName(artifact)}</strong>
                <small className={styles.metrics}>
                  <span>{artifact.kind}</span>
                  <span>{artifact.status}</span>
                </small>
              </span>
              <ArrowUpRightIcon aria-hidden="true" />
            </button>
          ))}
          {artifacts.length === 0 && <p>{t('workflow.deliverables.none')}</p>}
        </div>
      </details>
    </div>
  );
}
