/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークフロー（Workflow: JavaScript のスクリプトで複数のサブエージェントを
// フェーズ（phase）ごとに並列・順次実行する仕組み。core/src/workflows/）の実行状況を表示・操作するパネル。
// - 呼び出し元: UnifiedTaskPanel.tsx（/tasks の詳細画面、fullscreen モード）、Composer.tsx（入力欄の位置に埋め込む inline モード）
// - 画面は 2 種類: 「overview」（左列=フェーズ一覧、右列=選択フェーズのエージェント一覧）と
//   「agent-detail」（左列=エージェント一覧、右列=選択エージェントのプロンプト・最近のツール呼び出し・結果）
// - 表示用データは workflows/workflowPanelSelectors.ts の buildWorkflowRunView でタスクから組み立てる
// - キー操作: ↑↓ 選択 / ←→ 列の移動・戻る / Enter 詳細・プロンプト展開 / k ワークフロー停止（詳細ではスクロール）/
//   j スクロール / r エージェント再実行 / f 状態フィルター切替 / p 一時停止・再開 / s スクリプトをプロジェクトに保存 /
//   キーバインドの WORKFLOW_AGENT_SKIP でエージェントを止める（skip）
import type React from 'react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Box, Text, useStdout } from 'ink';
import {
  getAssistantTextBlocks,
  buildWorkflowResumePrompt,
  getDisplayableUserText,
  getProjectWorkflowsDir,
  getToolUseDisplayMetadata,
  isTerminalStatus,
  normalizeToolInput,
  slugifyWorkflowName,
  WORKFLOW_STRUCTURED_OUTPUT_TOOL_NAME,
  type Message,
  type WorkflowUnifiedTask,
} from '@qwen-code/core';
import { theme } from '../semantic-colors.js';
import { figures } from '../utils/figures.js';
import { BaseTabDialog } from './shared/BaseTabDialog.js';
import { SHORTCUT_HINTS } from '../constants/shortcuts.js';
import {
  useRegisterActionHandlers,
  useRegisterFallbackHandler,
  type ActionHandler,
} from '../contexts/ActionHandlerRegistry.js';
import wrapText from '../../ink/wrap-text.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { useTaskRegistry } from '../contexts/TaskRegistryContext.js';
import { useUIActions } from '../contexts/UIActionsContext.js';
import { dismissTask } from '../utils/taskActions.js';
import { useWorkflowAgentTranscript } from '../hooks/useWorkflowAgentTranscript.js';
import {
  buildWorkflowRunView,
  filterWorkflowAgentsByPhase,
  formatWorkflowDuration,
  workflowAllPhaseId,
  type WorkflowAgentView,
  type WorkflowPhaseView,
  type WorkflowRunView,
} from '../workflows/workflowPanelSelectors.js';
import { getCachedStringWidth } from '../utils/textUtils.js';
import { calculateCenteredWindow } from '../utils/calculateCenteredWindow.js';
import {
  useKeyBindingConfig,
  useKeyMatchers,
} from '../hooks/useKeyMatchers.js';
import { Command } from '../key/keyBindings.js';
import { formatCommand } from '../key/keybindingUtils.js';

// 【補足】'inline' は Composer の中に埋め込む表示（タイトルなし）、'fullscreen' はダイアログとして表示する。
export type WorkflowPanelMode = 'inline' | 'fullscreen';

export interface WorkflowPanelProps {
  task?: WorkflowUnifiedTask;
  mode?: WorkflowPanelMode;
  onBack: () => void;
}

// 【補足】FocusColumn: overview 画面でどちらの列にカーソルがあるか。PanelMode: 今どちらの画面か。
// WorkflowAgentStatusFilter: エージェント一覧の絞り込み条件（f キーで WORKFLOW_AGENT_STATUS_FILTERS の順に巡回）。
type FocusColumn = 'phases' | 'agents';
type PanelMode = 'overview' | 'agent-detail';
type WorkflowAgentStatusFilter =
  | 'all'
  | 'running'
  | 'failed'
  | 'done'
  | 'skipped'
  | 'cached';

const WORKFLOW_AGENT_STATUS_FILTERS: WorkflowAgentStatusFilter[] = [
  'all',
  'running',
  'failed',
  'done',
  'skipped',
  'cached',
];

// 【補足】表示上の上限値。プロンプトは折りたたみ時 4 行まで、最近のツール呼び出しは 3 件まで、
// 各列の表示行数（これを超えると選択行を中心に一部だけ表示し「... N more」を出す）、列の幅（文字数）。
const MAX_AGENT_DETAIL_PROMPT_LINES = 4;
const RECENT_AGENT_ACTIVITY_LIMIT = 3;
const OVERVIEW_PHASE_ROW_LIMIT = 8;
const OVERVIEW_AGENT_ROW_LIMIT = 22;
const DETAIL_AGENT_ROW_LIMIT = 16;
const DETAIL_CONTENT_ROW_LIMIT = 16;
const PHASES_COLUMN_WIDTH = 26;
const DETAIL_AGENT_COLUMN_WIDTH = 38;

export const WorkflowPanel: React.FC<WorkflowPanelProps> = ({
  task: activeTask,
  mode = 'fullscreen',
  onBack,
}) => {
  const config = useConfig();
  const registry = useTaskRegistry();
  const uiActions = useUIActions();
  const keyMatchers = useKeyMatchers();
  const keyBindingConfig = useKeyBindingConfig();
  const [focusColumn, setFocusColumn] = useState<FocusColumn>('phases');
  const [panelMode, setPanelMode] = useState<PanelMode>('overview');
  const [selectedPhaseIndex, setSelectedPhaseIndex] = useState(0);
  const [selectedAgentIndex, setSelectedAgentIndex] = useState(0);
  const [statusFilter, setStatusFilter] =
    useState<WorkflowAgentStatusFilter>('all');
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [detailScrollOffset, setDetailScrollOffset] = useState(0);
  const detailMaxScrollOffsetRef = useRef(0);
  const [message, setMessage] = useState<string | undefined>(undefined);
  const [currentTimeMs, setCurrentTimeMs] = useState(() => Date.now());
  const { stdout } = useStdout();
  // 【補足】isLiveTask: タスクがまだ TaskRegistry に登録されている（＝停止・クリア操作の対象にできる）か。
  // 終了後に自動削除されたタスクを表示している場合は false になり、k キーは効かない。
  const isLiveTask = Boolean(activeTask && registry?.get(activeTask.id));

  // 【補足】実行中は 1 秒ごとに現在時刻を更新し、経過時間の表示を進める（終了したらタイマー停止）。
  const hasRunningTask = activeTask?.status === 'running';
  useEffect(() => {
    if (!hasRunningTask) return undefined;
    const timer = setInterval(() => setCurrentTimeMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasRunningTask]);

  const view = useMemo(
    () =>
      activeTask ? buildWorkflowRunView(activeTask, currentTimeMs) : undefined,
    [activeTask, currentTimeMs],
  );
  // 【補足】フェーズ一覧の先頭に、全エージェントを対象にする疑似フェーズ「All」を追加する。
  // `satisfies WorkflowPhaseView` は「この値が型に合っているか検査するが、推論された型はそのまま保つ」TypeScript 4.9 以降の構文
  // （`as` と違い、型が合わなければコンパイルエラーになる）。
  const phaseRows = useMemo(() => {
    if (!view) return [];
    return [
      {
        id: workflowAllPhaseId(),
        index: 0,
        title: 'All',
        totalAgents: view.agentCount,
        doneAgents: view.agentDoneCount,
        status:
          view.agentCount > 0 && view.agentDoneCount >= view.agentCount
            ? 'done'
            : view.agentCount > 0
              ? 'running'
              : 'pending',
      } satisfies WorkflowPhaseView,
      ...view.phases,
    ];
  }, [view]);
  const selectedPhase =
    phaseRows[clampIndex(selectedPhaseIndex, phaseRows.length)];
  const phaseAgents = useMemo(
    () => (view ? filterWorkflowAgentsByPhase(view, selectedPhase?.id) : []),
    [view, selectedPhase?.id],
  );
  const visibleAgents = useMemo(
    () => filterWorkflowAgentsByStatus(phaseAgents, statusFilter),
    [phaseAgents, statusFilter],
  );
  const selectedAgent =
    visibleAgents[clampIndex(selectedAgentIndex, visibleAgents.length)];
  // 【補足】選択中エージェントを個別に止められるか。実行中のワークフローで、そのエージェントの制御用コントローラー
  // （agentControllers[id]）が存在するときだけ true。キー操作ヒントの表示と skip 操作の可否に使う。
  const selectedAgentControllable = Boolean(
    activeTask?.status === 'running' &&
      selectedAgent &&
      activeTask.agentControllers?.[selectedAgent.id],
  );
  const skipAgentKey = formatCommand(
    Command.WORKFLOW_AGENT_SKIP,
    keyBindingConfig,
  ).toLowerCase();

  // 【補足】以下の 3 つの effect: 一覧の件数が変わったら選択位置を範囲内に収め直し、画面やエージェントが変わったら
  // プロンプトの展開状態とスクロール位置をリセットする。
  useEffect(() => {
    setSelectedPhaseIndex((value) => clampIndex(value, phaseRows.length));
  }, [phaseRows.length]);

  useEffect(() => {
    setSelectedAgentIndex((value) => clampIndex(value, visibleAgents.length));
  }, [visibleAgents.length]);

  useEffect(() => {
    setPromptExpanded(false);
    setDetailScrollOffset(0);
  }, [panelMode, selectedAgent?.id]);

  // 【補足】詳細画面（AgentDetail）が計算した最大スクロール量を受け取る。ref に保存するのは、j キーの処理で
  // 再描画を待たずに最新の上限を参照するため。現在のスクロール位置も上限内に収め直す。
  const updateDetailMaxScrollOffset = useCallback((maxOffset: number) => {
    detailMaxScrollOffsetRef.current = maxOffset;
    setDetailScrollOffset((value) => clampScrollOffset(value, maxOffset));
  }, []);

  const moveSelection = useCallback(
    (delta: number) => {
      if (focusColumn === 'phases') {
        setSelectedPhaseIndex((value) =>
          clampIndex(value + delta, phaseRows.length),
        );
      } else {
        setSelectedAgentIndex((value) =>
          clampIndex(value + delta, visibleAgents.length),
        );
      }
    },
    [focusColumn, phaseRows.length, visibleAgents.length],
  );

  // 【補足】k キー（overview）: 実行中/一時停止中なら停止を要求し、終了済みなら一覧からクリアする。
  // 実際の処理は utils/taskActions.ts の dismissTask が状態に応じて行う。戻り値 true は「キーを処理した」の意味。
  const stopWorkflow = useCallback(() => {
    if (!activeTask || !isLiveTask) return false;
    const terminal = isTerminalStatus(activeTask.status);
    if (
      !terminal &&
      activeTask.status !== 'running' &&
      activeTask.status !== 'paused'
    ) {
      return false;
    }
    dismissTask(registry, activeTask);
    setMessage(
      terminal
        ? `Cleared ${activeTask.workflowName}.`
        : `Stop requested for ${activeTask.workflowName}.`,
    );
    return true;
  }, [activeTask, isLiveTask, registry]);

  // 【補足】r キー: 選択中のエージェントを再実行するよう TaskRegistry に依頼する（実行中のワークフローのみ）。
  const retryAgent = useCallback(() => {
    if (!activeTask || activeTask.status !== 'running' || !selectedAgent) {
      return false;
    }
    const ok = registry?.retryWorkflowAgent(activeTask.id, selectedAgent.id);
    setMessage(
      ok
        ? `Restart requested for ${selectedAgent.label}.`
        : 'Workflow agent is no longer controllable.',
    );
    return true;
  }, [activeTask, registry, selectedAgent]);

  // 【補足】WORKFLOW_AGENT_SKIP キー: 選択中のエージェントを止めて「skipped」扱いにするよう依頼する。
  const skipAgent = useCallback(() => {
    if (!activeTask || !selectedAgent || !selectedAgentControllable) {
      return false;
    }
    const ok = registry?.skipWorkflowAgent(activeTask.id, selectedAgent.id);
    setMessage(
      ok
        ? `Skip requested for ${selectedAgent.label}.`
        : 'Workflow agent is no longer controllable.',
    );
    return true;
  }, [activeTask, registry, selectedAgent, selectedAgentControllable]);

  // 【補足】f キー: 絞り込み条件を all → running → failed → done → skipped → cached → all… の順に切り替える
  // （`%` で配列の末尾から先頭に戻す）。切り替えたら選択位置を先頭に戻す。
  const toggleStatusFilter = useCallback(() => {
    const currentIndex = WORKFLOW_AGENT_STATUS_FILTERS.indexOf(statusFilter);
    const next =
      WORKFLOW_AGENT_STATUS_FILTERS[
        (currentIndex + 1) % WORKFLOW_AGENT_STATUS_FILTERS.length
      ] ?? 'all';
    setStatusFilter(next);
    setSelectedAgentIndex(0);
    setMessage(`Agent filter: ${next}.`);
    return true;
  }, [statusFilter]);

  // 【補足】フェーズ列からエージェント列へカーソルを移す（→ キーや Enter）。フィルターは all に戻す。
  const enterAgents = useCallback(() => {
    if (phaseAgents.length === 0) return false;
    setSelectedAgentIndex(0);
    setStatusFilter('all');
    setFocusColumn('agents');
    return true;
  }, [phaseAgents.length]);

  // 【補足】p キー:
  // - 実行中 → TaskRegistry.pauseWorkflow で一時停止
  // - 一時停止中 → 「一時停止したワークフローを再開せよ（完了済みエージェントはキャッシュ結果を返す）」という
  //   プロンプト（core の buildWorkflowResumePrompt）を作り、パネルを閉じて通常のユーザー入力として AI に送信する。
  //   つまり再開は UI が直接行うのではなく、AI がワークフローツールを呼び直すことで実現している。
  const pauseOrResumeWorkflow = useCallback(() => {
    if (!activeTask) return false;
    if (activeTask.status === 'running') {
      const paused = registry?.pauseWorkflow(activeTask.id) ?? false;
      setMessage(
        paused
          ? `Paused ${activeTask.workflowName}.`
          : 'Workflow is no longer controllable.',
      );
      return true;
    }
    if (activeTask.status === 'paused') {
      const prompt = buildWorkflowResumePrompt({
        scriptPath: activeTask.scriptPath,
        runId: activeTask.workflowRunId,
        args: activeTask.args,
      });
      onBack();
      void uiActions.handleFinalSubmit(prompt);
      return true;
    }
    return false;
  }, [activeTask, onBack, registry, uiActions]);

  // 【補足】s キー: 実行したワークフローのスクリプトをプロジェクトの <CONFIG_DIR>/workflows/ に保存し、
  // 次回から再利用できるようにする。保存後に config.reloadSkills() を呼ぶのは、保存済みワークフローが
  // スキルとしても公開される（core/src/workflows/workflow-skills.ts）ため、一覧を読み直すため。非同期処理の結果は message 欄に表示する。
  const saveWorkflowScript = useCallback(() => {
    if (!activeTask) return false;
    void saveWorkflowScriptToProject(
      config.getSessionArtifactProjectRoot(),
      activeTask,
    )
      .then(async (savedPath) => {
        await config.reloadSkills();
        setMessage(`Saved workflow script: ${savedPath}`);
      })
      .catch((error) => {
        setMessage(
          `Failed to save workflow script: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    return true;
  }, [activeTask, config]);

  const togglePromptExpanded = useCallback(() => {
    if (panelMode !== 'agent-detail') return false;
    setPromptExpanded((expanded) => {
      const next = !expanded;
      setDetailScrollOffset(0);
      setMessage(next ? 'Prompt expanded.' : 'Prompt collapsed.');
      return next;
    });
    return true;
  }, [panelMode]);

  // 【補足】方向キーと Enter の処理（ActionHandlerRegistry の 'Dialog' コンテキストに登録）。
  // ← は「詳細 → overview → エージェント列からフェーズ列 → パネルを閉じる」の順に 1 段ずつ戻る。
  // Enter は詳細画面ならプロンプトの展開/折りたたみ、エージェント列なら詳細画面へ、フェーズ列ならエージェント列へ。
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
      'dialog:navigate:left': () => {
        if (panelMode === 'agent-detail') {
          setPanelMode('overview');
        } else if (focusColumn === 'agents') {
          setFocusColumn('phases');
        } else {
          onBack();
        }
        return true;
      },
      'dialog:navigate:right': () => {
        if (panelMode === 'overview' && focusColumn === 'phases') {
          enterAgents();
        }
        return true;
      },
      'dialog:confirm': () => {
        if (panelMode === 'agent-detail') {
          return togglePromptExpanded();
        }
        if (focusColumn === 'agents') {
          if (selectedAgent) {
            setPanelMode('agent-detail');
          }
          return true;
        }
        enterAgents();
        return true;
      },
    }),
    [
      focusColumn,
      enterAgents,
      moveSelection,
      onBack,
      panelMode,
      selectedAgent,
      togglePromptExpanded,
    ],
  );
  useRegisterActionHandlers('Dialog', actionHandlers, activeTask !== undefined);

  // 【補足】文字キーの処理。判定の順番が重要で、詳細画面では k を「上スクロール」として先に処理するため、
  // ワークフロー停止（k）は overview 画面でしか働かない。
  const fallbackHandler = useCallback<ActionHandler>(
    (key) => {
      if (
        (panelMode === 'agent-detail' || focusColumn === 'agents') &&
        keyMatchers[Command.WORKFLOW_AGENT_SKIP](key)
      ) {
        return skipAgent();
      }
      if (
        panelMode === 'agent-detail' &&
        (key.sequence === 'j' || key.sequence === 'J')
      ) {
        setDetailScrollOffset((value) =>
          clampScrollOffset(value + 1, detailMaxScrollOffsetRef.current),
        );
        return true;
      }
      if (
        panelMode === 'agent-detail' &&
        (key.sequence === 'k' || key.sequence === 'K')
      ) {
        setDetailScrollOffset((value) => Math.max(0, value - 1));
        return true;
      }
      if (key.sequence === 'k' || key.sequence === 'K') {
        return stopWorkflow();
      }
      if (key.sequence === 'r' || key.sequence === 'R') {
        return retryAgent();
      }
      if (key.sequence === 'f' || key.sequence === 'F') {
        return toggleStatusFilter();
      }
      if (key.sequence === 'p' || key.sequence === 'P') {
        return pauseOrResumeWorkflow();
      }
      if (key.sequence === 's' || key.sequence === 'S') {
        return saveWorkflowScript();
      }
      return false;
    },
    [
      panelMode,
      focusColumn,
      keyMatchers,
      retryAgent,
      saveWorkflowScript,
      skipAgent,
      stopWorkflow,
      toggleStatusFilter,
      pauseOrResumeWorkflow,
    ],
  );
  useRegisterFallbackHandler(
    'Dialog',
    fallbackHandler,
    activeTask !== undefined,
  );

  if (!view || !activeTask) {
    return (
      <BaseTabDialog title="Workflows" onClose={onBack}>
        <Box marginTop={1}>
          <Text color={theme.text.secondary} dimColor>
            No workflow tasks.
          </Text>
        </Box>
      </BaseTabDialog>
    );
  }

  // 【補足】画面下部のキー操作ヒントを、画面の種類とタスクの状態に応じて組み立てる（order は表示順）。
  const pauseResumeHint =
    activeTask.status === 'running'
      ? 'p pause'
      : activeTask.status === 'paused'
        ? 'p resume'
        : undefined;
  const footerHints =
    panelMode === 'agent-detail'
      ? [
          { label: 'j/k scroll', order: 10 },
          { label: 'Enter prompt', order: 20 },
          ...(selectedAgentControllable && skipAgentKey
            ? [{ label: `${skipAgentKey} stop`, order: 30 }]
            : []),
          ...(activeTask.status === 'running'
            ? [{ label: SHORTCUT_HINTS.R_RESTART, order: 40 }]
            : []),
          { label: `f filter: ${statusFilter}`, order: 60 },
          ...(pauseResumeHint ? [{ label: pauseResumeHint, order: 70 }] : []),
          { label: 's save script', order: 80 },
          { label: SHORTCUT_HINTS.GO_BACK, order: 90 },
        ]
      : [
          { label: '↑↓ select', order: 10 },
          { label: '←→ focus', order: 20 },
          { label: 'Enter details', order: 30 },
          ...(focusColumn === 'agents' &&
          selectedAgentControllable &&
          skipAgentKey
            ? [{ label: `${skipAgentKey} stop`, order: 35 }]
            : []),
          ...(activeTask.status === 'running' || activeTask.status === 'paused'
            ? [{ label: 'k stop workflow', order: 40 }]
            : isLiveTask && isTerminalStatus(activeTask.status)
              ? [{ label: 'k clear', order: 40 }]
              : []),
          { label: `f filter: ${statusFilter}`, order: 50 },
          ...(pauseResumeHint ? [{ label: pauseResumeHint, order: 60 }] : []),
          { label: 's save script', order: 70 },
          { label: SHORTCUT_HINTS.GO_BACK, order: 90 },
        ];
  const terminalWidth = stdout?.columns ?? 120;
  // 【補足】詳細画面の右列の幅 = 端末幅 − 左列の幅 − 枠線・余白（8）。最低でも 24 文字は確保する。
  const agentDetailContentWidth = Math.max(
    24,
    terminalWidth - DETAIL_AGENT_COLUMN_WIDTH - 8,
  );

  return (
    <BaseTabDialog
      title={mode === 'inline' ? undefined : 'Workflows'}
      onClose={onBack}
      extraHints={footerHints}
    >
      <Box flexDirection="column" marginTop={mode === 'inline' ? 0 : 1}>
        <WorkflowHeader view={view} />
        {panelMode === 'agent-detail' ? (
          <WorkflowAgentDetailLayout
            task={activeTask}
            agents={visibleAgents}
            selectedAgent={selectedAgent}
            contentWidth={agentDetailContentWidth}
            promptExpanded={promptExpanded}
            detailScrollOffset={detailScrollOffset}
            onDetailMaxScrollOffsetChange={updateDetailMaxScrollOffset}
          />
        ) : (
          <WorkflowOverviewLayout
            view={view}
            phases={phaseRows}
            selectedPhase={selectedPhase}
            selectedAgent={selectedAgent}
            agents={visibleAgents}
            focusColumn={focusColumn}
            statusFilter={statusFilter}
          />
        )}
        {message ? (
          <Box marginTop={1}>
            <Text color={theme.text.secondary}>{message}</Text>
          </Box>
        ) : null}
      </Box>
    </BaseTabDialog>
  );
};

// 【補足】パネル上部の見出し。左にワークフロー名、右に「完了数/総数 agents · 経過時間 · 状態」、下の行に説明文。
function WorkflowHeader({ view }: { view: WorkflowRunView }) {
  const right = `${view.agentDoneCount}/${view.agentCount} agents · ${formatWorkflowDuration(view.elapsedMs)} · ${view.status}`;
  return (
    <Box flexDirection="column">
      <Box justifyContent="space-between">
        <Text bold color={theme.ui.focus}>
          {view.name}
        </Text>
        <Text color={statusColor(view.status)}>{right}</Text>
      </Box>
      <Text color={theme.text.secondary} wrap="truncate">
        {view.description}
      </Text>
    </Box>
  );
}

// 【補足】overview 画面の 2 列レイアウト。左列にフェーズ一覧、右列に選択フェーズのエージェント一覧を表示する。
// どちらの列も windowRows で選択行の周辺だけを表示し、隠れた行数を「... N previous / ... N more」で示す。
function WorkflowOverviewLayout({
  view,
  phases,
  selectedPhase,
  selectedAgent,
  agents,
  focusColumn,
  statusFilter,
}: {
  view: WorkflowRunView;
  phases: WorkflowPhaseView[];
  selectedPhase?: WorkflowPhaseView;
  selectedAgent?: WorkflowAgentView;
  agents: WorkflowAgentView[];
  focusColumn: FocusColumn;
  statusFilter: WorkflowAgentStatusFilter;
}) {
  const selectedPhaseIndex = Math.max(
    0,
    phases.findIndex((phase) => phase.id === selectedPhase?.id),
  );
  const selectedAgentIndex = Math.max(
    0,
    agents.findIndex((agent) => agent.id === selectedAgent?.id),
  );
  const phaseWindow = windowRows(
    phases,
    selectedPhaseIndex,
    OVERVIEW_PHASE_ROW_LIMIT,
  );
  const agentWindow = windowRows(
    agents,
    selectedAgentIndex,
    OVERVIEW_AGENT_ROW_LIMIT,
  );

  return (
    <Box
      marginTop={1}
      flexDirection="row"
      borderStyle="single"
      borderColor={theme.border.default}
      borderDimColor
      minHeight={12}
    >
      <Box
        width={PHASES_COLUMN_WIDTH}
        flexDirection="column"
        paddingX={1}
        borderStyle="single"
        borderTop={false}
        borderBottom={false}
        borderLeft={false}
        borderRight
        borderColor={theme.border.default}
        borderDimColor
      >
        <Text
          bold
          color={focusColumn === 'phases' ? theme.ui.focus : theme.text.primary}
        >
          Phases
        </Text>
        {phaseWindow.hiddenBefore > 0 ? (
          <HiddenRows count={phaseWindow.hiddenBefore} label="previous" />
        ) : null}
        {phaseWindow.rows.map((phase) => (
          <PhaseRow
            key={phase.id}
            phase={phase}
            selected={selectedPhase?.id === phase.id}
            focused={focusColumn === 'phases'}
          />
        ))}
        {phaseWindow.hiddenAfter > 0 ? (
          <HiddenRows count={phaseWindow.hiddenAfter} label="more" />
        ) : null}
      </Box>
      <Box flexGrow={1} flexShrink={1} flexDirection="column" paddingX={1}>
        <Text
          bold
          color={focusColumn === 'agents' ? theme.ui.focus : theme.text.primary}
        >
          {selectedPhase?.title ?? 'All'} · {agents.length} agents
          {statusFilter !== 'all' ? ` · ${statusFilter}` : ''}
        </Text>
        {agents.length === 0 ? (
          <Text color={theme.text.secondary} dimColor>
            No agents in this phase.
          </Text>
        ) : (
          <>
            {agentWindow.hiddenBefore > 0 ? (
              <HiddenRows count={agentWindow.hiddenBefore} label="previous" />
            ) : null}
            {agentWindow.rows.map((agent) => (
              <AgentRow
                key={agent.id}
                agent={agent}
                selected={selectedAgent?.id === agent.id}
                focused={focusColumn === 'agents'}
                showMeta
              />
            ))}
            {agentWindow.hiddenAfter > 0 ? (
              <HiddenRows count={agentWindow.hiddenAfter} label="more" />
            ) : null}
          </>
        )}
        {view.error ? (
          <Box marginTop={1}>
            <Text color={theme.status.error} wrap="truncate">
              {view.error}
            </Text>
          </Box>
        ) : null}
      </Box>
    </Box>
  );
}

// 【補足】agent-detail 画面の 2 列レイアウト。左列はエージェント名だけの一覧、右列は選択エージェントの詳細（AgentDetail）。
function WorkflowAgentDetailLayout({
  task,
  agents,
  selectedAgent,
  contentWidth,
  promptExpanded,
  detailScrollOffset,
  onDetailMaxScrollOffsetChange,
}: {
  task: WorkflowUnifiedTask;
  agents: WorkflowAgentView[];
  selectedAgent?: WorkflowAgentView;
  contentWidth: number;
  promptExpanded: boolean;
  detailScrollOffset: number;
  onDetailMaxScrollOffsetChange: (maxOffset: number) => void;
}) {
  const selectedAgentIndex = Math.max(
    0,
    agents.findIndex((agent) => agent.id === selectedAgent?.id),
  );
  const agentWindow = windowRows(
    agents,
    selectedAgentIndex,
    DETAIL_AGENT_ROW_LIMIT,
  );

  return (
    <Box
      marginTop={1}
      flexDirection="row"
      borderStyle="single"
      borderColor={theme.border.default}
      borderDimColor
      minHeight={12}
    >
      <Box
        width={DETAIL_AGENT_COLUMN_WIDTH}
        flexDirection="column"
        paddingX={1}
        borderStyle="single"
        borderTop={false}
        borderBottom={false}
        borderLeft={false}
        borderRight
        borderColor={theme.border.default}
        borderDimColor
      >
        <Text bold>Agents</Text>
        {agentWindow.hiddenBefore > 0 ? (
          <HiddenRows count={agentWindow.hiddenBefore} label="previous" />
        ) : null}
        {agentWindow.rows.map((agent) => (
          <AgentRow
            key={agent.id}
            agent={agent}
            selected={selectedAgent?.id === agent.id}
            focused
            showMeta={false}
          />
        ))}
        {agentWindow.hiddenAfter > 0 ? (
          <HiddenRows count={agentWindow.hiddenAfter} label="more" />
        ) : null}
      </Box>
      <Box
        flexGrow={1}
        flexShrink={1}
        flexDirection="column"
        paddingX={1}
        overflow="hidden"
        width={contentWidth}
      >
        {selectedAgent ? (
          <AgentDetail
            task={task}
            agent={selectedAgent}
            contentWidth={contentWidth}
            promptExpanded={promptExpanded}
            scrollOffset={detailScrollOffset}
            onMaxScrollOffsetChange={onDetailMaxScrollOffsetChange}
          />
        ) : (
          <Text color={theme.text.secondary} dimColor>
            No agent selected.
          </Text>
        )}
      </Box>
    </Box>
  );
}

// 【補足】フェーズ 1 行: 状態記号（✓ 完了 / × エラー / ○ 実行中）またはカーソル、フェーズ名、「完了数/総数」。
function PhaseRow({
  phase,
  selected,
  focused,
}: {
  phase: WorkflowPhaseView;
  selected: boolean;
  focused: boolean;
}) {
  const active = selected && focused;
  return (
    <Box height={1} overflow="hidden">
      <Box width={2}>
        <Text color={active ? theme.ui.focus : undefined}>
          {active ? figures.pointer : phaseStatusMarker(phase.status)}
        </Text>
      </Box>
      <Box flexGrow={1} flexShrink={1} overflow="hidden">
        <Text
          color={active ? theme.ui.focus : undefined}
          dimColor={!selected && phase.status === 'pending'}
          wrap="truncate"
        >
          {phase.title}
        </Text>
      </Box>
      <Text color={active ? theme.ui.focus : theme.text.secondary}>
        {phase.doneAgents}/{phase.totalAgents}
      </Text>
    </Box>
  );
}

// 【補足】エージェント 1 行: 状態記号またはカーソル、ラベル（キャッシュ結果なら「· cached」）、
// showMeta が true なら右側に「モデル名 · 実行中のツール · ツール呼び出し回数」。
function AgentRow({
  agent,
  selected,
  focused,
  showMeta = true,
}: {
  agent: WorkflowAgentView;
  selected: boolean;
  focused: boolean;
  showMeta?: boolean;
}) {
  const active = selected && focused;
  return (
    <Box height={1} overflow="hidden">
      <Box width={2}>
        <Text color={active ? theme.ui.focus : agentStatusColor(agent.status)}>
          {active ? figures.pointer : agentStatusMarker(agent.status)}
        </Text>
      </Box>
      <Box flexGrow={1} flexShrink={1} overflow="hidden">
        <Text
          color={active ? theme.ui.focus : undefined}
          dimColor={!selected && agent.status === 'pending'}
          wrap="truncate"
        >
          {agent.label}
          {agent.cached ? ' · cached' : ''}
        </Text>
      </Box>
      {showMeta ? (
        <Box flexShrink={0} marginLeft={1} overflow="hidden">
          <Text color={theme.text.secondary} wrap="truncate">
            {formatAgentMeta(agent)}
          </Text>
        </Box>
      ) : null}
    </Box>
  );
}

// 【補足】エージェントの詳細表示。上から「名前」「概要（state, type, model, 試行回数, 時間, トークン数…）」
// 「Prompt（エージェントへの指示）」「Activity（最近のツール呼び出し）」「Outcome（結果）」を並べる。
// 情報源は 2 つあり、優先順位を付けて使う:
// 1. 会話記録（transcript）: useWorkflowAgentTranscript がエージェントの会話ログ（Message 配列）を読み込む
// 2. ワークフローの進捗情報（agent: WorkflowAgentView）: 実行中にリアルタイムで更新される要約
// 行を React 要素の配列 detailRows に積み上げ、最後に j/k のスクロール位置に応じて DETAIL_CONTENT_ROW_LIMIT 行だけ表示する。
function AgentDetail({
  task,
  agent,
  contentWidth,
  promptExpanded,
  scrollOffset,
  onMaxScrollOffsetChange,
}: {
  task: WorkflowUnifiedTask;
  agent: WorkflowAgentView;
  contentWidth: number;
  promptExpanded: boolean;
  scrollOffset: number;
  onMaxScrollOffsetChange: (maxOffset: number) => void;
}) {
  const transcript = useWorkflowAgentTranscript({ task, agent });
  const {
    transcriptPrompt,
    structuredOutcome,
    transcriptOutcome,
    transcriptActivity,
  } = useMemo(
    () => ({
      transcriptPrompt: firstUserPrompt(transcript.messages),
      structuredOutcome: finalStructuredOutput(transcript.messages),
      transcriptOutcome: finalAssistantText(transcript.messages),
      transcriptActivity: recentToolActivities(transcript.messages),
    }),
    [transcript.messages],
  );
  // 【補足】プロンプトは「進捗情報の全文 → 会話記録の最初のユーザー発言 → 進捗情報のプレビュー」の順で採用する。
  // 結果（outcome）は「構造化出力ツールの結果 → 最後のアシスタント発言 → 結果プレビュー → エラー → 状態」の順。
  // outcomeIsErrorFallback は、本来の結果が無くエラー情報を代わりに表示している場合（エラー色で表示する）。
  const promptText =
    agent.prompt ?? transcriptPrompt ?? agent.promptPreview ?? '';
  const promptLines = wrapWorkflowDetailLines(promptText, contentWidth);
  const outcome =
    structuredOutcome ??
    transcriptOutcome ??
    agent.resultPreview ??
    agent.error ??
    (agent.status === 'running' ? 'Still running...' : agent.state);
  const outcomeIsErrorFallback =
    structuredOutcome === undefined &&
    transcriptOutcome === undefined &&
    agent.resultPreview === undefined &&
    (agent.error !== undefined || agent.status === 'error');
  const outcomeLines = wrapWorkflowDetailLines(outcome, contentWidth);
  // 【補足】最近のツール呼び出しは、実行中なら進捗情報（ライブ）を優先し、終了後は会話記録から集計したものを使う
  // （ライブ情報しか無ければそれを使う）。
  const liveActivity = liveToolActivity(agent);
  const useLiveActivity =
    liveActivity.recent.length > 0 &&
    (agent.status === 'running' || transcriptActivity.recent.length === 0);
  const activity = useLiveActivity ? liveActivity : transcriptActivity;
  const totalToolCalls = agent.toolCalls ?? activity.total;
  const summary = formatAgentDetailSummary(agent);
  const detailRows: React.ReactNode[] = [
    <Text key="title" bold wrap="truncate">
      {truncateWorkflowDisplayText(agent.label, contentWidth)}
    </Text>,
    <Text key="summary" color={theme.text.secondary} wrap="wrap">
      {summary}
    </Text>,
    <Box key="prompt-gap" height={1} />,
    <Text key="prompt-title" color={theme.text.secondary}>
      Prompt{promptLines.length > 0 ? ` · ${promptLines.length} lines` : ''}
      {promptLines.length > MAX_AGENT_DETAIL_PROMPT_LINES
        ? promptExpanded
          ? ' · expanded'
          : ' · ↵ expand'
        : ''}
    </Text>,
  ];

  if (promptLines.length > 0) {
    const visiblePromptLines = promptExpanded
      ? promptLines
      : promptLines.slice(0, MAX_AGENT_DETAIL_PROMPT_LINES);
    visiblePromptLines.forEach((line, index) => {
      detailRows.push(
        <Text
          key={`prompt-${index}`}
          color={theme.text.secondary}
          wrap="truncate"
        >
          {line}
        </Text>,
      );
    });
    if (!promptExpanded && promptLines.length > MAX_AGENT_DETAIL_PROMPT_LINES) {
      detailRows.push(
        <Text key="prompt-more" color={theme.text.secondary} dimColor>
          ... {promptLines.length - MAX_AGENT_DETAIL_PROMPT_LINES} more lines
        </Text>,
      );
    }
  } else {
    detailRows.push(
      <Text key="prompt-empty" color={theme.text.secondary} dimColor>
        Not available yet.
      </Text>,
    );
  }

  detailRows.push(
    <Box key="activity-gap" height={1} />,
    <Text key="activity-title" color={theme.text.secondary}>
      Activity
      {totalToolCalls > 0
        ? ` · last ${
            activity.recent.length > 0
              ? activity.recent.length
              : Math.min(RECENT_AGENT_ACTIVITY_LIMIT, totalToolCalls)
          } of ${totalToolCalls} tool calls`
        : ''}
    </Text>,
  );

  if (activity.recent.length > 0) {
    activity.recent.forEach((item, index) => {
      detailRows.push(
        <Text
          key={`activity-${index}`}
          color={theme.text.secondary}
          wrap="truncate"
        >
          {truncateWorkflowDisplayText(item, contentWidth)}
        </Text>,
      );
    });
  } else if (transcript.loading) {
    detailRows.push(
      <Text key="activity-loading" color={theme.text.secondary}>
        Loading transcript...
      </Text>,
    );
  } else {
    detailRows.push(
      <Text key="activity-fallback" wrap="truncate">
        {agent.toolCalls !== undefined
          ? `${agent.toolCalls} tool call${agent.toolCalls === 1 ? '' : 's'}`
          : agent.status === 'running'
            ? 'Running...'
            : 'No recent activity.'}
      </Text>,
    );
    if (transcript.error) {
      detailRows.push(
        <Text key="activity-error" color={theme.status.error} wrap="truncate">
          {truncateWorkflowDisplayText(
            `Transcript unavailable: ${transcript.error}`,
            contentWidth,
          )}
        </Text>,
      );
    }
  }

  detailRows.push(
    <Box key="outcome-gap" height={1} />,
    <Text key="outcome-title" color={theme.text.secondary}>
      Outcome
    </Text>,
  );
  if (outcomeLines.length > 0) {
    outcomeLines.forEach((line, index) => {
      detailRows.push(
        <Text
          key={`outcome-${index}`}
          color={outcomeIsErrorFallback ? theme.status.error : undefined}
          wrap="truncate"
        >
          {line}
        </Text>,
      );
    });
  } else {
    detailRows.push(
      <Text key="outcome-empty" color={theme.text.secondary} dimColor>
        Not available yet.
      </Text>,
    );
  }

  // 【補足】スクロールできる最大量 = 全行数 − 表示行数。useLayoutEffect（描画直後・画面反映前に同期的に走る effect）で
  // 親に通知し、親側の j キー処理がこの上限を使えるようにする。
  const maxScrollOffset = Math.max(
    0,
    detailRows.length - DETAIL_CONTENT_ROW_LIMIT,
  );
  const effectiveScrollOffset = clampScrollOffset(
    scrollOffset,
    maxScrollOffset,
  );
  useLayoutEffect(() => {
    onMaxScrollOffsetChange(maxScrollOffset);
  }, [maxScrollOffset, onMaxScrollOffsetChange]);

  const detailWindow = windowRowsByOffset(
    detailRows,
    effectiveScrollOffset,
    DETAIL_CONTENT_ROW_LIMIT,
  );

  return (
    <Box flexDirection="column" overflow="hidden">
      {detailWindow.hiddenBefore > 0 ? (
        <HiddenRows count={detailWindow.hiddenBefore} label="previous" />
      ) : null}
      {detailWindow.rows}
      {detailWindow.hiddenAfter > 0 ? (
        <HiddenRows count={detailWindow.hiddenAfter} label="more" />
      ) : null}
    </Box>
  );
}

// 【補足】状態フィルターでエージェントを絞り込む。'failed' は内部状態 'error'、'cached' はキャッシュ結果フラグで判定し、
// それ以外はフィルター名と状態名が一致するものを残す。
function filterWorkflowAgentsByStatus(
  agents: WorkflowAgentView[],
  filter: WorkflowAgentStatusFilter,
): WorkflowAgentView[] {
  if (filter === 'all') return agents;
  if (filter === 'failed') {
    return agents.filter((agent) => agent.status === 'error');
  }
  if (filter === 'cached') {
    return agents.filter((agent) => agent.cached);
  }
  return agents.filter((agent) => agent.status === filter);
}

// 【補足】以下 3 つは会話記録（Message 配列）から情報を取り出す関数。
// firstUserPrompt: 最初のユーザー発言（＝ワークフローがエージェントに与えた指示）。
// finalAssistantText: 末尾から探した最後のアシスタントの文章（＝エージェントの最終回答）。
function firstUserPrompt(messages: Message[]): string | undefined {
  for (const message of messages) {
    if (message.type !== 'user') continue;
    const text = getDisplayableUserText(message) ?? '';
    if (text.trim()) return text;
  }
  return undefined;
}

function finalAssistantText(messages: Message[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.type !== 'assistant') continue;
    const text = getAssistantTextBlocks(message).join('\n').trim();
    if (text) return text;
  }
  return undefined;
}

// 【補足】ワークフローのエージェントは、結果を構造化データとして返す専用ツール（WORKFLOW_STRUCTURED_OUTPUT_TOOL_NAME）を
// 呼ぶことがある。その最後の結果を取り出す手順:
// 1. アシスタントの tool_use ブロックを走査し「ツール呼び出し ID → ツール名」の対応表を作る
// 2. ユーザーメッセージ（ツール結果はユーザー側のメッセージとして記録される）を末尾から走査し、
//    構造化出力ツールに対する tool_result を見つける
// 3. メッセージに toolUseResult（元の値）があればそれを、無ければ tool_result の content を文字列化して返す
function finalStructuredOutput(messages: Message[]): string | undefined {
  const toolNames = new Map<string, string>();
  for (const message of messages) {
    if (message.type !== 'assistant') continue;
    const content = message.message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block.type === 'tool_use') {
        toolNames.set(block.id, block.name);
      }
    }
  }

  for (
    let messageIndex = messages.length - 1;
    messageIndex >= 0;
    messageIndex--
  ) {
    const message = messages[messageIndex];
    if (message?.type !== 'user') continue;
    const content = message.message.content;
    if (!Array.isArray(content)) continue;
    for (let blockIndex = content.length - 1; blockIndex >= 0; blockIndex--) {
      const block = content[blockIndex];
      if (
        block?.type !== 'tool_result' ||
        toolNames.get(block.tool_use_id) !==
          WORKFLOW_STRUCTURED_OUTPUT_TOOL_NAME
      ) {
        continue;
      }
      const toolUseResult = (message as { toolUseResult?: unknown })
        .toolUseResult;
      if (toolUseResult !== undefined) {
        return stringifyWorkflowOutcome(toolUseResult);
      }
      return stringifyWorkflowOutcome(block.content);
    }
  }
  return undefined;
}

// 【補足】会話記録から全ツール呼び出しを「表示名(説明)」の形で集め、総数と最新 3 件を返す（構造化出力ツールは除外）。
// 表示名と説明は core の getToolUseDisplayMetadata がツール名と引数から作る（例: 「ReadFile(src/index.ts)」）。
function recentToolActivities(messages: Message[]): {
  total: number;
  recent: string[];
} {
  const activities: string[] = [];
  for (const message of messages) {
    if (message.type !== 'assistant') continue;
    const content = message.message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block.type !== 'tool_use') continue;
      if (block.name === WORKFLOW_STRUCTURED_OUTPUT_TOOL_NAME) continue;
      const input = normalizeToolInput(block.input);
      const metadata = getToolUseDisplayMetadata(block.name, input);
      const displayName = metadata.displayName || block.name;
      const description = metadata.description?.trim();
      activities.push(
        description ? `${displayName}(${description})` : `${displayName}()`,
      );
    }
  }
  return {
    total: activities.length,
    recent: activities.slice(-RECENT_AGENT_ACTIVITY_LIMIT),
  };
}

// 【補足】進捗情報から最近のツール呼び出しを作る。最近の一覧があればそれを、無ければ最後のツール名と要約から 1 件だけ作る。
function liveToolActivity(agent: WorkflowAgentView): {
  total: number;
  recent: string[];
} {
  if (agent.recentToolActivities && agent.recentToolActivities.length > 0) {
    return {
      total: agent.toolCalls ?? agent.recentToolActivities.length,
      recent: agent.recentToolActivities.slice(-RECENT_AGENT_ACTIVITY_LIMIT),
    };
  }
  if (!agent.lastToolName) {
    return { total: agent.toolCalls ?? 0, recent: [] };
  }
  const activity = agent.lastToolSummary
    ? `${agent.lastToolName}(${agent.lastToolSummary})`
    : `${agent.lastToolName}()`;
  return {
    total: agent.toolCalls ?? 1,
    recent: [activity],
  };
}

// 【補足】結果の値を表示用文字列にする。文字列はそのまま（空なら undefined）、それ以外は整形した JSON
// （JSON.stringify の第 3 引数 2 はインデント幅）。循環参照などで JSON 化に失敗したら String() で文字列化する。
function stringifyWorkflowOutcome(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value.trim() || undefined;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

// 【補足】ワークフローのスクリプトをプロジェクトの workflows ディレクトリへコピーする。
// 1. ディレクトリを作成（mode 0o700 = 所有者のみ読み書き実行可）
// 2. 「<ワークフロー名を slug 化>.js」に書き込む。flag 'wx' は「ファイルが既にあれば失敗する」排他的作成で、上書きを防ぐ
// 3. 既に存在した（EEXIST）場合だけ「<名前>-<実行 ID>.js」で書き込み直す。それ以外のエラーは呼び出し元へ投げる
async function saveWorkflowScriptToProject(
  projectRoot: string,
  task: WorkflowUnifiedTask,
): Promise<string> {
  const script = await readFile(task.scriptPath, 'utf8');
  const workflowsDir = getProjectWorkflowsDir(projectRoot);
  await mkdir(workflowsDir, { recursive: true, mode: 0o700 });
  const baseName = slugifyWorkflowName(task.workflowName);
  const preferredPath = path.join(workflowsDir, `${baseName}.js`);
  try {
    await writeFile(preferredPath, script, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    return preferredPath;
  } catch (error) {
    if (!isFileExistsError(error)) throw error;
  }

  const fallbackPath = path.join(
    workflowsDir,
    `${baseName}-${task.workflowRunId}.js`,
  );
  await writeFile(fallbackPath, script, {
    encoding: 'utf8',
    mode: 0o600,
    flag: 'wx',
  });
  return fallbackPath;
}

// 【補足】Node.js のファイル操作エラーは code プロパティ（'EEXIST' 等）で種類を表す。unknown 型から安全に読むための判定。
function isFileExistsError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'EEXIST'
  );
}

// 【補足】連続する空白・改行を 1 つの空白にまとめ、表示幅 maxWidth に収まらなければ末尾を「...」にして切り詰める。
// 幅は文字数ではなく端末上の表示幅（全角文字は 2 桁）で数えるため getCachedStringWidth を使い、
// Array.from(text) でサロゲートペア（絵文字など）を 1 文字として扱う。
export function truncateWorkflowDisplayText(
  value: string,
  maxWidth: number,
): string {
  const text = value.replace(/\s+/g, ' ').trim();
  if (maxWidth <= 0 || text.length === 0) return '';
  if (getCachedStringWidth(text) <= maxWidth) return text;
  if (maxWidth <= 3) return '.'.repeat(maxWidth);

  const suffix = '...';
  const targetWidth = maxWidth - getCachedStringWidth(suffix);
  let result = '';
  let width = 0;

  for (const char of Array.from(text)) {
    const nextWidth = getCachedStringWidth(char);
    if (width + nextWidth > targetWidth) break;
    result += char;
    width += nextWidth;
  }

  return `${result}${suffix}`;
}

function HiddenRows({ count, label }: { count: number; label: string }) {
  return (
    <Box height={1} overflow="hidden">
      <Text color={theme.text.secondary} dimColor>
        ... {count} {label}
      </Text>
    </Box>
  );
}

// 【補足】ジェネリクス関数（`<T>` は Java の `<T>` と同じ型パラメーター）。行数が maxRows を超える場合、
// 選択行がなるべく中央に来るような範囲（calculateCenteredWindow）を切り出し、前後に隠れた行数も返す。
function windowRows<T>(
  rows: T[],
  selectedIndex: number,
  maxRows: number,
): { rows: T[]; hiddenBefore: number; hiddenAfter: number } {
  if (rows.length <= maxRows) {
    return { rows, hiddenBefore: 0, hiddenAfter: 0 };
  }
  const start = calculateCenteredWindow(selectedIndex, rows.length, maxRows);
  const end = start + maxRows;
  return {
    rows: rows.slice(start, end),
    hiddenBefore: start,
    hiddenAfter: rows.length - end,
  };
}

// 【補足】windowRows のスクロール位置版。先頭から offset 行目以降の maxRows 行を返す（範囲外にならないよう補正）。
function windowRowsByOffset<T>(
  rows: T[],
  offset: number,
  maxRows: number,
): { rows: T[]; hiddenBefore: number; hiddenAfter: number } {
  if (rows.length <= maxRows) {
    return { rows, hiddenBefore: 0, hiddenAfter: 0 };
  }
  const start = Math.max(0, Math.min(offset, rows.length - maxRows));
  const end = start + maxRows;
  return {
    rows: rows.slice(start, end),
    hiddenBefore: start,
    hiddenAfter: rows.length - end,
  };
}

// 【補足】長い文章を表示幅で折り返して行の配列にする（同梱 Ink の wrap-text を使用）。空行は捨てる。
function wrapWorkflowDetailLines(text: string, maxWidth: number): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  return wrapText(trimmed, Math.max(1, maxWidth), 'wrap')
    .split('\n')
    .filter((line) => line.length > 0);
}

// 【補足】詳細画面の概要行を「state: running · type: … · model: … · attempt 2/3 · 12s · 1500 tokens · 4 tool calls」の形で作る。
function formatAgentDetailSummary(agent: WorkflowAgentView): string {
  const parts = [`state: ${agent.state}`];
  if (agent.agentType) parts.push(`type: ${agent.agentType}`);
  if (agent.model) parts.push(`model: ${agent.model}`);
  if (agent.attempt && agent.maxAttempts) {
    parts.push(`attempt ${agent.attempt}/${agent.maxAttempts}`);
  } else if (agent.attempt) {
    parts.push(`attempt ${agent.attempt}`);
  }
  if (agent.durationMs !== undefined) {
    parts.push(formatWorkflowDuration(agent.durationMs));
  }
  if (agent.tokens !== undefined) {
    parts.push(`${agent.tokens} token${agent.tokens === 1 ? '' : 's'}`);
  }
  if (agent.toolCalls !== undefined) {
    parts.push(
      `${agent.toolCalls} tool call${agent.toolCalls === 1 ? '' : 's'}`,
    );
  }
  if (agent.cached) parts.push('cached');
  if (agent.skipped || agent.status === 'skipped') parts.push('skipped');
  if (agent.error || agent.status === 'error') parts.push('error');
  return parts.join(' · ');
}

// 【補足】overview のエージェント行の右側に出す短い情報。`.filter(Boolean)` は undefined や空文字を取り除く慣用句。
function formatAgentMeta(agent: WorkflowAgentView): string {
  if (agent.status === 'pending') return agent.state;
  const parts = [agent.model ?? agent.agentType].filter(Boolean);
  if (agent.status === 'running' && agent.lastToolName) {
    parts.push(agent.lastToolName);
  }
  if (agent.toolCalls !== undefined) {
    parts.push(`${agent.toolCalls} tool`);
  }
  return parts.length > 0 ? parts.join(' · ') : agent.state;
}

// 【補足】選択位置を 0〜length-1 の範囲に収める（要素が無ければ 0）。
function clampIndex(index: number, length: number): number {
  if (length <= 0) return 0;
  return Math.max(0, Math.min(length - 1, index));
}

function clampScrollOffset(offset: number, maxOffset: number): number {
  return Math.max(0, Math.min(offset, maxOffset));
}

// 【補足】以下は状態ごとの色と記号の対応表。`WorkflowUnifiedTask['status']` は「その型の status プロパティの型」
// （インデックスアクセス型）で、状態の文字列ユニオンを再定義せずに参照できる。
function statusColor(status: WorkflowUnifiedTask['status']): string {
  switch (status) {
    case 'running':
      return theme.status.warning;
    case 'completed':
      return theme.status.success;
    case 'failed':
    case 'killed':
      return theme.status.error;
    default:
      return theme.text.secondary;
  }
}

function phaseStatusMarker(status: WorkflowPhaseView['status']): string {
  switch (status) {
    case 'done':
      return '✓';
    case 'error':
      return '×';
    case 'running':
      return '○';
    case 'pending':
    default:
      return ' ';
  }
}

function agentStatusMarker(status: WorkflowAgentView['status']): string {
  switch (status) {
    case 'done':
      return '✓';
    case 'error':
      return '×';
    case 'skipped':
      return '-';
    case 'running':
      return '○';
    case 'pending':
    default:
      return ' ';
  }
}

function agentStatusColor(status: WorkflowAgentView['status']): string {
  switch (status) {
    case 'done':
      return theme.status.success;
    case 'error':
      return theme.status.error;
    case 'skipped':
      return theme.text.secondary;
    case 'running':
      return theme.status.warning;
    case 'pending':
    default:
      return theme.text.secondary;
  }
}
