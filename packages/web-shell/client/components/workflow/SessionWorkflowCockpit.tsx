// 【補足】このファイルの役割: チャット画面から切り替えて表示する「ワークフロー（コックピット）」画面の
// メイン領域を描画する React コンポーネント。ヘッダー（チャットへ戻るボタン・セッション名・
// ワークスペース名・接続状態）と、プラン実行グラフ（../messages/PlanExecutionView.tsx）で構成される。
// - 呼び出し元: client/App.tsx（<SessionWorkflowCockpit ... />）。
// - 右側の詳細パネル ./SessionWorkflowInspector.tsx と、同じ projection・選択中 todo を共有する。
// - 派生データの計算は ./session-workflow-model.ts に委譲している。
import { useEffect, useMemo, useRef } from 'react';
import type { DaemonSessionTaskStatus } from '@qwen-code/sdk/daemon';
import { ArrowLeftIcon, GitBranchIcon } from 'lucide-react';
import type { ACPToolCall, TodoItem } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { PlanExecutionView } from '../messages/PlanExecutionView';
import {
  buildSessionWorkflowProjection,
  getDefaultWorkflowTodoId,
  type SessionWorkflowProjection,
} from './session-workflow-model';
import styles from './SessionWorkflowCockpit.module.css';

// 【補足】props の主な意味:
// - todos / tools / tasks: プランの todo、ツール呼び出し、デーモンのタスク状態（projection の材料）。
// - selectedTodoId / onSelectedTodoIdChange: 選択中の todo を親（App.tsx）が管理する「制御コンポーネント」形式。
// - onBackToChat: チャット表示へ戻る。onOpenSubagent: サブエージェントの詳細を開く。
interface SessionWorkflowCockpitProps {
  sessionId: string;
  connected: boolean;
  sessionName?: string;
  workspaceCwd?: string;
  todos: readonly TodoItem[];
  tools: readonly ACPToolCall[];
  tasks: readonly DaemonSessionTaskStatus[];
  /**
   * The projection shared by every workflow surface for this render. The app
   * derives it once (it also feeds the inspector beside this cockpit); when
   * absent — a standalone mount, a test — it is derived from the raw props.
   *
   * 日本語
   * この描画ですべてのワークフロー画面が共有する projection。アプリはこれを 1 回だけ導出する
   * （このコックピットの横にあるインスペクターにも渡される）。指定がない場合（単独マウントや
   * テスト）は、生の props から導出する。
   */
  projection?: SessionWorkflowProjection;
  selectedTodoId?: string;
  onSelectedTodoIdChange: (todoId: string | undefined) => void;
  onBackToChat: () => void;
  onOpenSubagent: (tool: ACPToolCall) => void;
}

export function SessionWorkflowCockpit({
  sessionId,
  connected,
  sessionName,
  workspaceCwd,
  todos,
  tools,
  tasks,
  projection: sharedProjection,
  selectedTodoId,
  onSelectedTodoIdChange,
  onBackToChat,
  onOpenSubagent,
}: SessionWorkflowCockpitProps) {
  const { t } = useI18n();
  const backButtonRef = useRef<HTMLButtonElement>(null);
  // Fallback only: with a shared projection this memo returns the passed-in
  // object without rebuilding, and the embedded graph reuses it too, so one
  // render of the whole workflow surface derives the projection once.
  // あくまでフォールバック: 共有 projection があればこの memo は渡されたオブジェクトを作り直さずに返し、
  // 埋め込まれたグラフもそれを再利用するので、ワークフロー画面全体の 1 回の描画で projection の導出は 1 回で済む。
  // 【補足】useMemo は依存配列の値が変わったときだけ再計算する React のメモ化フック。
  const projection = useMemo(
    () =>
      sharedProjection ?? buildSessionWorkflowProjection(todos, tools, tasks),
    [sharedProjection, tasks, todos, tools],
  );
  const defaultTodoId = getDefaultWorkflowTodoId(todos, projection);

  // 【補足】選択中の todo が存在しない（未選択・プラン更新で消えた）場合は、
  // 既定の todo（要対応 → 実行中 → 未完了 → 先頭）を自動選択して親に通知する。
  useEffect(() => {
    if (!projection.todosById.has(selectedTodoId ?? '')) {
      onSelectedTodoIdChange(defaultTodoId);
    }
  }, [
    defaultTodoId,
    onSelectedTodoIdChange,
    projection.todosById,
    selectedTodoId,
  ]);

  // 【補足】マウント時に一度だけ「チャットへ戻る」ボタンへフォーカスを移す（キーボード操作・アクセシビリティ用）。
  // 依存配列が [] なので初回描画後のみ実行される。
  useEffect(() => {
    backButtonRef.current?.focus();
  }, []);

  // 【補足】プランがまだ無い場合は空状態の案内とチャットへ戻るボタンだけを表示する。
  if (todos.length === 0) {
    return (
      <div className={styles.emptyCockpit} data-testid="cockpit-empty">
        <GitBranchIcon aria-hidden="true" />
        <h1>{t('workflow.empty.title')}</h1>
        <p>{t('workflow.empty.copy')}</p>
        <button onClick={onBackToChat} ref={backButtonRef} type="button">
          {t('workflow.empty.action')}
        </button>
      </div>
    );
  }

  // 【補足】通常表示: ワークスペース名はパスの末尾ディレクトリ名、セッション ID は先頭 8 文字だけ表示する。
  // PlanExecutionView には showStepDetails={false} を渡し、ステップ詳細は右側のインスペクターに任せる。
  return (
    <div className={styles.cockpit} data-testid="session-workflow-cockpit">
      <header className={styles.header}>
        <div className={styles.identity}>
          <button
            className={styles.backButton}
            data-testid="workflow-back-to-chat"
            onClick={onBackToChat}
            ref={backButtonRef}
            type="button"
          >
            <ArrowLeftIcon aria-hidden="true" />
            {t('workflow.chatTitle')}
          </button>
          <div>
            <h1 title={sessionName}>
              {sessionName || t('workflow.session.defaultTitle')}
            </h1>
            <small>
              <span>{t('workflow.inspector.graphCanvas')}</span>
              <span
                className={styles.workspaceName}
                title={workspaceCwd || undefined}
              >
                {workspaceCwd?.split('/').at(-1) ||
                  t('workflow.session.workspace')}
              </span>
              <span className={styles.sessionRef}>{sessionId.slice(0, 8)}</span>
            </small>
          </div>
        </div>
        <div className={styles.headerStatus}>
          <span data-status={projection.taskStatusTone}>
            {t(projection.taskStatusI18nKey)}
          </span>
          <span data-connected={connected || undefined}>
            <span className={styles.connectionDot} />
            {t(
              connected
                ? 'workflow.connection.connected'
                : 'workflow.connection.reconnecting',
            )}
          </span>
        </div>
      </header>
      <main className={styles.canvas}>
        <PlanExecutionView
          hideTitle
          projection={projection}
          todos={todos}
          tools={tools}
          tasks={tasks}
          onOpenSubagent={onOpenSubagent}
          selection={{
            value: selectedTodoId,
            onChange: onSelectedTodoIdChange,
          }}
          showStepDetails={false}
        />
      </main>
    </div>
  );
}
