/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box } from 'ink';
import {
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
  type ReactNode,
} from 'react';
import { useConfig } from '../contexts/ConfigContext.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { useInputState } from '../contexts/InputContext.js';
import { useUIActions } from '../contexts/UIActionsContext.js';
import { useVimMode } from '../contexts/VimModeContext.js';
import { useAlternateBuffer } from '../hooks/useAlternateBuffer.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { isNarrowWidth } from '../utils/isNarrowWidth.js';
import { DetailedMessagesDisplay } from './DetailedMessagesDisplay.js';
import { ShortcutsHelp } from './ShortcutsHelp.js';
import { InputPrompt, type InputPromptProps } from './InputPrompt.js';
import {
  SuggestionsDisplay,
  type SuggestionsDisplayProps,
} from './SuggestionsDisplay.js';
import { StatusRow, type StatusRowProps } from './StatusRow.js';
import { StatusLine } from './StatusLine.js';
import type { WorkflowKeywordStatus } from './StatusRow.js';
import { ShowMoreLines } from './ShowMoreLines.js';
import { OverflowProvider } from '../contexts/OverflowContext.js';
import { useComposerStatus } from '../hooks/useComposerStatus.js';
import { appEvents, AppEvent } from '../../utils/events.js';
import {
  isAgentSessionsEnabled,
  isCommandStyleUserPromptText,
  isWorkflowTask,
  type PastedContent,
} from '@qwen-code/core';
import type { SlashCommandSource } from '../commands/types.js';
import { AgentSessionRail } from './AgentSessionRail.js';
import { WorkflowPanel } from './WorkflowPanel.js';
import { useTaskRegistry } from '../contexts/TaskRegistryContext.js';
import { useTaskRegistryVersion } from '../hooks/useTaskRegistryState.js';
import { ComposerActivityTray } from './ComposerActivityTray.js';
import { StreamingState } from '../types.js';
import { useKeyBindingConfig } from '../hooks/useKeyMatchers.js';
import { getSendNowShortcut } from '../utils/sendNowShortcut.js';
import { parseSlashCommand } from '../../utils/commands.js';
import { useI18nService } from '../i18n/index.js';

// 【補足】このファイルの役割: 画面下部の「入力エリア（Composer）」全体の組み立て。
// MainControls.tsx から <Composer /> として描画される。上から順に:
//   作業中トレイ（送信待ちキュー・TODO 等）→ ショートカット一覧 → StatusRow（状態行）
//   → エラー詳細（デバッグコンソール）→ 入力欄 InputPrompt → フッター（補完候補 or StatusLine）
//   → セッションレール（AgentSessionRail）
// ロジックは useComposerContent() フックに集め、Composer コンポーネントはその結果を並べるだけにしている
// （画面ごとに並べ方を変えたい場合にロジックを再利用できるようにするための分離）。

// 【補足】useComposerContent の戻り値。
// - 'replacement': 通常の入力エリアの代わりに element（null なら何も表示しない）を出す。
//   例: ツール実行の承認待ち中に入力エリアを畳む場合や、ワークフロー詳細パネルを表示する場合。
// - 'composer': 通常の入力エリアを構成する各パーツ。
export type ComposerContent =
  | { kind: 'replacement'; element: ReactNode }
  | {
      kind: 'composer';
      terminalWidth: number;
      statusRowProps: StatusRowProps;
      beforeStatus: ReactNode;
      beforeInput: ReactNode;
      inputPromptProps: InputPromptProps | undefined;
      afterInput: ReactNode;
    };

/** Shared input, workflow and footer behavior for page-owned composers. */
// 各画面が持つ入力欄で共通して使う、入力、ワークフロー、フッターの動作。
export const useComposerContent = ({
  isFocused = true,
}: {
  isFocused?: boolean;
}): ComposerContent => {
  const i18n = useI18nService();
  const getUiText = i18n.get;
  const uiState = useUIState();
  const inputState = useInputState();
  const uiActions = useUIActions();
  const config = useConfig();
  const keyBindingConfig = useKeyBindingConfig();
  const registry = useTaskRegistry();
  const registryVersion = useTaskRegistryVersion(registry);
  const { vimEnabled, vimMode } = useVimMode();
  const { columns: terminalWidth } = useTerminalSize();
  const isNarrow = isNarrowWidth(terminalWidth);
  const debugConsoleMaxHeight = Math.floor(
    Math.max(uiState.terminalHeight * 0.2, 5),
  );
  const [suggestionsVisible, setSuggestionsVisible] = useState(false);
  const [footerSuggestions, setFooterSuggestions] =
    useState<SuggestionsDisplayProps | null>(null);
  const [workflowKeywordStatus, setWorkflowKeywordStatus] =
    useState<WorkflowKeywordStatus | null>(null);
  // 【補足】AgentSessionRail が「レールにフォーカスを移す関数」をここに入れる。
  // 入力欄で履歴の末尾からさらに ↓ を押した時（handleHistoryDownOverflow）に呼ばれる。
  const agentRailFocusRef = useRef<(() => boolean) | null>(null);
  // 【補足】表示中のワークフロータスクを探す。まず実行中のタスク（TaskRegistry）、
  // 無ければ過去のワークフロー履歴から探す。
  // registry.get() の結果はレジストリ内部の変化を React が検知できないため、
  // registryVersion（変更ごとに増える番号）を依存配列に入れて再計算させている。
  const viewedWorkflowTask = useMemo(() => {
    // `registryVersion` intentionally invalidates this memo when TaskRegistry emits.
    // TaskRegistry からの通知でこのメモ化結果を作り直すため、registryVersion を依存値に含める。
    void registryVersion;
    if (!uiState.viewedWorkflowTaskId) return undefined;
    const liveTask = registry?.get(uiState.viewedWorkflowTaskId);
    if (liveTask && isWorkflowTask(liveTask)) return liveTask;
    return uiState.workflowHistoryTasks?.find(
      (task) => task.id === uiState.viewedWorkflowTaskId,
    );
  }, [
    uiState.viewedWorkflowTaskId,
    uiState.workflowHistoryTasks,
    registry,
    registryVersion,
  ]);
  const liveWorkflowTasks = useMemo(
    () => (uiState.unifiedTasks ?? []).filter(isWorkflowTask),
    [uiState.unifiedTasks],
  );
  const isSelectingWorkflow = uiState.sessionRailSelectionMode === 'workflows';
  const workflowTasks = isSelectingWorkflow
    ? (uiState.workflowHistoryTasks ?? liveWorkflowTasks)
    : liveWorkflowTasks;

  // 【補足】代替バッファ（alternate buffer: vim のように画面全体を占有する表示モード）では
  // 補完候補を入力欄の上に、通常モードではフッター位置に表示する。
  // 候補を上に出している間は、場所を空けるためコンテキスト使用量の要約などを隠す。
  const isAlternateBuffer = useAlternateBuffer();
  const showUiDetails = uiState.cleanUiDetailsVisible;
  const suggestionsPosition = isAlternateBuffer ? 'above' : 'footer';
  const footerSuggestionsVisible =
    uiState.isInputVisible && !isAlternateBuffer && footerSuggestions !== null;
  const hideContextSummary =
    suggestionsVisible && suggestionsPosition === 'above';

  const {
    hasPendingActionRequired,
    shouldCollapseDuringApproval,
    atBlockingLimit,
  } = useComposerStatus();

  const isPassiveShortcutsHelpState =
    uiState.isInputActive &&
    uiState.streamingState === 'idle' &&
    !hasPendingActionRequired;

  const { setShortcutsHelpVisible } = uiActions;

  const releaseFooterReserve = useCallback(() => {
    setFooterSuggestions(null);
  }, []);

  const handleFooterSuggestionsChange = useCallback(
    (suggestions: SuggestionsDisplayProps | null) => {
      setFooterSuggestions(suggestions);
    },
    [],
  );

  const renderFooterContent = () => {
    if (footerSuggestionsVisible && footerSuggestions) {
      return <SuggestionsDisplay {...footerSuggestions} />;
    }

    return <StatusLine />;
  };

  const handleSubmitWithBlockingCheck = useCallback(
    async (
      input: string,
      imagePastedContents: Record<number, PastedContent> = {},
      preExpansionText?: string,
      slashCommandSource?: SlashCommandSource,
      suppressWorkflowKeyword?: boolean,
    ): Promise<boolean> => {
      // Past the blocking limit we warn but do not refuse here.
      //
      // Auto-compact only runs inside the agent loop, per iteration, right
      // before each model request (see agent-loop's "Per-iteration compression
      // check"). Rejecting the submission here kept the turn from ever
      // entering that loop, so the one mechanism that could free space was
      // unreachable exactly when it was needed — the user's only way out was
      // to type /compact by hand. The blocking limit sits above the
      // auto-compact threshold by construction (thresholds.ts), so letting the
      // turn through means the loop compacts first. The hard wall is checked
      // again in the loop immediately before the provider request, so a turn
      // that is still too large is rejected without dropping the user's input.
      //
      // Upstream keeps its equivalent preempt *after* auto-compaction for the
      // same reason, and its own comment warns the check "would deadlock if
      // blocked here".
      // 制限を超えると警告を出すが、入力はここで拒否しない。
      // 自動圧縮はエージェントループの各反復で、モデルへのリクエスト直前に行われる。
      // ここで拒むとそのループに入れず、容量を空けたいときほどユーザーが /compact を手動で実行するしかなくなる。
      // 送信の制限は自動圧縮のしきい値より高く設定されているため、ターンを通せばループで先に圧縮が走る。
      // それでも大きければ、プロバイダーへ送る直前の再判定で、入力を失わずに拒否できる。
      // 上流でも同じ理由で先回りの判定を自動圧縮の後に置き、ここで止めると処理が進まなくなることをコメントに記している。
      // 【補足】送信処理の流れ:
      // 1. 入力がスラッシュコマンドかどうかを判定する（既知コマンドか、コマンド一覧の読み込み済みか、も考慮）。
      // 2. コンテキスト上限（atBlockingLimit）に達していて、かつ通常のプロンプトなら警告だけ出す
      //    （/compact などのコマンドは上限でも実行したいので警告しない）。
      // 3. uiActions.handleFinalSubmit() で実際の送信（モデルへのリクエスト or コマンド実行）を行う。
      // 4. フッターに確保していた補完候補の領域を解放する。
      const trimmed = input.trim();
      const parsedCommand = parseSlashCommand(
        trimmed,
        uiState.slashCommands ?? [],
      );
      const isSlashCommand = isCommandStyleUserPromptText(trimmed, {
        isKnownCommand: Boolean(parsedCommand.commandToExecute),
        commandCatalogReady: uiState.slashCommands !== undefined,
      });
      if (atBlockingLimit && !isSlashCommand) {
        uiActions.handleWarning(getUiText('composer.warning.contextLimit'));
      }
      await uiActions.handleFinalSubmit(
        input,
        imagePastedContents,
        preExpansionText,
        slashCommandSource,
        suppressWorkflowKeyword,
      );
      releaseFooterReserve();
      return true;
    },
    [
      atBlockingLimit,
      uiActions,
      releaseFooterReserve,
      getUiText,
      uiState.slashCommands,
    ],
  );

  const handleClearScreen = useCallback(() => {
    releaseFooterReserve();
    uiActions.handleClearScreen();
  }, [releaseFooterReserve, uiActions]);

  // 【補足】入力履歴を ↓ で末尾より先に進めようとした時の処理。
  // セッションレールが表示されていればそこへフォーカスを移し、無ければ実行中のバックグラウンド
  // タスクがある場合にタスク一覧を開く。true を返すと「処理した」ことを InputPrompt に伝える。
  const handleHistoryDownOverflow = useCallback(() => {
    if (agentRailFocusRef.current?.()) {
      return true;
    }
    if (uiState.unifiedRunningCount > 0) {
      return uiActions.openBackgroundTaskList();
    }
    return false;
  }, [uiActions, uiState.unifiedRunningCount]);

  // 【補足】ユーザーの操作（ツール実行の承認など）が必要になったら、確認プロンプトが見えるよう
  // 画面を最下部にスクロールさせるイベントを発行する。
  // 次の useEffect は、入力待ちのアイドル状態でなくなったらショートカット一覧を自動で閉じる。
  useEffect(() => {
    if (hasPendingActionRequired) {
      appEvents.emit(AppEvent.ScrollToBottom);
    }
  }, [hasPendingActionRequired]);

  useEffect(() => {
    if (uiState.shortcutsHelpVisible && !isPassiveShortcutsHelpState) {
      setShortcutsHelpVisible(false);
    }
  }, [
    uiState.shortcutsHelpVisible,
    isPassiveShortcutsHelpState,
    setShortcutsHelpVisible,
  ]);

  const showShortcutsHelp =
    uiState.shortcutsHelpVisible &&
    uiState.streamingState === 'idle' &&
    !hasPendingActionRequired;
  // 【補足】入力エリアを別の表示に差し替えるケース（優先順）:
  // 1. 承認待ちで畳む設定 → 何も表示しない（承認ダイアログに場所を譲る）。
  // 2. ワークフローを表示中 → そのワークフローの詳細パネル。
  // 3. `/workflows` 選択モードなのにワークフローが 0 件 → 空のワークフローパネル。
  if (hasPendingActionRequired && shouldCollapseDuringApproval) {
    return { kind: 'replacement', element: null };
  }

  if (viewedWorkflowTask) {
    return {
      kind: 'replacement',
      element: (
        <Box
          flexDirection="column"
          width={uiState.terminalWidth}
          flexGrow={0}
          flexShrink={0}
        >
          <WorkflowPanel
            task={viewedWorkflowTask}
            mode="inline"
            onBack={uiActions.viewMainSession}
          />
        </Box>
      ),
    };
  }

  if (isSelectingWorkflow && workflowTasks.length === 0) {
    return {
      kind: 'replacement',
      element: (
        <Box
          flexDirection="column"
          width={uiState.terminalWidth}
          flexGrow={0}
          flexShrink={0}
        >
          <WorkflowPanel mode="inline" onBack={uiActions.viewMainSession} />
        </Box>
      ),
    };
  }

  const hideUiDetailsForSuggestions =
    suggestionsVisible && suggestionsPosition === 'above';

  // Mirrors the InputPrompt send-now gate: only a real model turn can be
  // interrupted (slash commands promote streamingState without one). The
  // session-binding path keeps this existing action disabled.
  // InputPrompt の即時送信と同じ判定を使う。
  // 割り込めるのは実際のモデルのターンだけで、スラッシュコマンドはそれがなくても streamingState を変え得る。
  // セッションを関連付ける経路では、これまでどおりこの操作を無効にする。
  const sendNowHint =
    uiState.streamingState === StreamingState.Responding &&
    uiState.isModelTurnActive &&
    !uiState.hasSessionBinding &&
    uiState.messageQueue.length > 0
      ? getSendNowShortcut(keyBindingConfig) || undefined
      : undefined;

  // 【補足】通常の入力エリアの各パーツを返す。inputPromptProps は入力欄を表示する時だけ設定し、
  // InputPrompt にはモデル送信・画面クリア・シェルモード切替・Esc 2 回で巻き戻しダイアログ・
  // 応答中の入力をキューに積む処理などのコールバックを渡す。
  // placeholder は Vim モード（INSERT 中なら「Esc でノーマルへ」、それ以外は「i で挿入へ」）、
  // シェルモード、通常の順で文言を選ぶ。
  // セッションレールはエージェントセッション機能が有効な時か、ワークフローがある時だけ表示する。
  return {
    kind: 'composer',
    terminalWidth: uiState.terminalWidth,
    statusRowProps: {
      showUiDetails,
      isNarrow,
      terminalWidth,
      hideContextSummary,
      hideUiDetailsForSuggestions,
      hasPendingActionRequired,
      workflowKeywordStatus,
    },
    beforeStatus: (
      <>
        <ComposerActivityTray
          config={config}
          messageQueue={uiState.messageQueue}
          sendNowHint={sendNowHint}
          showUiDetails={showUiDetails}
          hasStash={inputState.stash.hasStash}
        />

        {showShortcutsHelp && <ShortcutsHelp />}
      </>
    ),
    beforeInput: (
      <>
        {showUiDetails && uiState.showErrorDetails && (
          <OverflowProvider>
            <Box flexDirection="column">
              <DetailedMessagesDisplay
                maxHeight={
                  uiState.constrainHeight ? debugConsoleMaxHeight : undefined
                }
                width={uiState.terminalWidth}
                hasFocus={uiState.showErrorDetails}
              />
              <ShowMoreLines constrainHeight={uiState.constrainHeight} />
            </Box>
          </OverflowProvider>
        )}
      </>
    ),
    inputPromptProps: uiState.isInputVisible
      ? {
          onSubmit: handleSubmitWithBlockingCheck,
          onClearScreen: handleClearScreen,
          config,
          slashCommands: uiState.slashCommands || [],
          slashCommandCatalogReady: uiState.slashCommands !== undefined,
          commandContext: uiState.commandContext,
          setShellModeActive: uiActions.setShellModeActive,
          permissionMode: uiState.showPermissionModeIndicator,
          onEscapePromptChange: uiActions.onEscapePromptChange,
          focus: isFocused && !hasPendingActionRequired,
          onDoubleEscapeEmpty: uiActions.openRewindDialog,
          popAllMessages: uiActions.popAllMessages,
          onQueueMessage: uiActions.addMessage,
          placeholder: vimEnabled
            ? vimMode === 'INSERT'
              ? i18n.get('composer.placeholder.vimNormal', { shortcut: 'Esc' })
              : i18n.get('composer.placeholder.vimInsert', { shortcut: 'i' })
            : inputState.shellModeActive
              ? i18n.get('composer.placeholder.shell')
              : i18n.get('composer.placeholder.message'),
          setQueueErrorMessage: uiActions.setQueueErrorMessage,
          streamingState: uiState.streamingState,
          suggestionsPosition,
          onSuggestionsVisibilityChange: setSuggestionsVisible,
          onFooterSuggestionsChange: handleFooterSuggestionsChange,
          onFooterSuggestionsRelease: releaseFooterReserve,
          onHistoryDownOverflow: handleHistoryDownOverflow,
          onWorkflowKeywordStatusChange: setWorkflowKeywordStatus,
        }
      : undefined,
    afterInput: (
      <>
        {renderFooterContent()}

        {isAgentSessionsEnabled() ||
        isSelectingWorkflow ||
        workflowTasks.length > 0 ? (
          <AgentSessionRail
            onFocusRef={agentRailFocusRef}
            selectionMode={uiState.sessionRailSelectionMode ?? 'sessions'}
          />
        ) : null}
      </>
    ),
  };
};

export const Composer = ({ isFocused = true }: { isFocused?: boolean }) => {
  const content = useComposerContent({ isFocused });
  if (content.kind === 'replacement') return content.element;

  return (
    <Box
      flexDirection="column"
      width={content.terminalWidth}
      flexGrow={0}
      flexShrink={0}
    >
      {content.beforeStatus}
      <Box width="100%" flexDirection="column">
        <StatusRow {...content.statusRowProps} />
      </Box>
      {content.beforeInput}
      {content.inputPromptProps && (
        <InputPrompt {...content.inputPromptProps} />
      )}
      {content.afterInput}
    </Box>
  );
};
