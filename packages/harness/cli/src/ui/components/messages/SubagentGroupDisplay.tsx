/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useEffect, useId, useLayoutEffect, useMemo, useRef } from 'react';
import { Box, Text, useApp } from 'ink';
import { theme } from '../../semantic-colors.js';
import type { IndividualToolCallDisplay } from '../../types.js';
import {
  CoreToolCallStatus,
  formatMaxTurnsReachedSummary,
  isSubagentProgress,
  checkExhaustive,
  type SubagentActivityItem,
  type TaskStatus,
  isAgentTask,
} from '@qwen-code/core';
import { formatCommand } from '../../key/keybindingUtils.js';
import { Command } from '../../key/keyBindings.js';
import {
  SubagentProgressDisplay,
  SubagentRunningStatusIndicator,
  formatToolArgs,
  getSubagentTerminationNotice,
} from './SubagentProgressDisplay.js';
import { ToolResultDisplay } from './ToolResultDisplay.js';
import { useOverflowActions } from '../../contexts/OverflowContext.js';
import { resolveAgentColor, AgentNameBadge } from '../../utils/agentColors.js';
import { getBorderStyle } from '../../utils/borderStyles.js';
import { FEED_MARKER } from '../../constants/feedGrammar.js';
import { INDENT } from '../../constants/messageLayout.js';
import {
  isAgentBackgroundLaunchDisplay,
  isAgentTeammateSpawnDisplay,
} from '../../utils/agentToolResultDisplay.js';
import { useTaskRegistry } from '../../contexts/TaskRegistryContext.js';
import { useTaskRegistryVersion } from '../../hooks/useTaskRegistryState.js';
import {
  useAgentTranscript,
  type AgentTranscriptSource,
} from '../../hooks/useAgentTranscript.js';
import { useConfig } from '../../contexts/ConfigContext.js';
import { projectSubagentRecentActivity } from '../../../utils/subagentTraceProjection.js';

// 【補足】このファイルの役割: 1 つのツールグループ内のサブエージェント（agent ツール）呼び出しをまとめて表示する枠。
// 呼び出し元: ToolGroupMessage.tsx（グループ内のツールがサブエージェント呼び出しのとき）。
// 表示は 2 モード:
// - 折りたたみ（availableTerminalHeight あり）: エージェントごとに「状態アイコン 名前 · 直近の活動」の 1 行
// - 展開（availableTerminalHeight が undefined）: エージェントごとに ExpandedSubagentProgress で活動履歴全体を表示
// 見出しには件数と状態（Running Agent... / 3 Agents Completed / Teammate Launched など）を出す。
// 展開時はディスク上の完全な会話記録（transcript）を読み込み、それまでは進捗イベントに含まれる直近の活動で代用する。
// 【補足】サブエージェントの状態は 2 系統の情報から決まる: ツール呼び出し自体の状態（toolCall.status）と、
// ツール結果として流れてくる進捗データ（SubagentProgress の state / backgrounded）。バックグラウンド起動や
// チームメイト起動の場合は、ツールはすぐ成功で返るがエージェント自体は動き続ける。

export interface SubagentGroupDisplayProps {
  toolCalls: IndividualToolCallDisplay[];
  availableTerminalHeight?: number;
  terminalWidth: number;
  borderColor?: string;
  borderDimColor?: boolean;
  isFirst?: boolean;
  isExpandable?: boolean;
}

// 【補足】ツール結果が「チームメイト起動」の表示データなら、表示名（@名前）と文字色を返す。それ以外は undefined。
export function getTeammateLaunchIdentity(
  resultDisplay: IndividualToolCallDisplay['resultDisplay'],
  fallbackName: string,
): { name: string; textColor?: string } | undefined {
  if (!isAgentTeammateSpawnDisplay(resultDisplay)) return undefined;
  return {
    name: `@${resultDisplay.name || fallbackName || 'agent'}`,
    textColor: resolveAgentColor(resultDisplay.color),
  };
}

const EXPAND_HINT_KEY = formatCommand(Command.SHOW_MORE_LINES);
const USER_CANCELLED_DISPLAY = 'User cancelled.';

// 【補足】ここから下の TranscriptLoadBatch 関連は、展開表示で会話記録を読み込んだ後の「全画面の再描画」を
// 1 回にまとめるための仕組み（詳しくは ExpandedSubagentProgress 内の英語コメント参照）。
// 同じ描画先（Ink インスタンス = requestTranscriptReplacement 関数）を共有する全ビューアを 1 つのバッチとして扱う。
// viewers = 登録中のビューア、active = 読み込み中のビューア、generation = 状態が変わるたびに増える世代番号、
// initialHydrationComplete = 初回読み込みの再描画を済ませたか。
interface TranscriptLoadBatch {
  viewers: Set<symbol>;
  active: Set<symbol>;
  generation: number;
  initialHydrationComplete: boolean;
}

// 【補足】WeakMap はキー（ここでは関数オブジェクト）が他から参照されなくなると、エントリーごと GC で回収される Map。
// Ink インスタンスが破棄されたときにバッチ情報が残り続けない（メモリーリークしない）ようにしている。
const transcriptLoadBatches = new WeakMap<() => void, TranscriptLoadBatch>();

// 【補足】ビューアの読み込み状態をバッチに反映する。処理の流れ:
// 1. バッチがなければ作り、このビューアを viewers に登録する
// 2. 初回の再描画を済ませたバッチなら何もしない（以後は通常の差分描画）
// 3. 読み込み開始なら active に入れて世代を進める
// 4. 読み込み完了で、かつ他に読み込み中のビューアがなければ世代を進め、queueMicrotask で少し後に確認する
// 5. その時点でも状態が変わっていなければ（同じ世代・読み込み中なし）、requestTranscriptReplacement() で全体を 1 回再描画する
// queueMicrotask は現在の処理の直後（次のイベントより前）にコールバックを実行する API。同じ描画サイクル内で
// 他のビューアが読み込みを始めた場合に、再描画を何度も行わないための待ち合わせになっている。
// 【補足】symbol はビューアごとの一意な識別子として使う（Symbol('x') は毎回異なる値になる）。
function updateTranscriptLoadBatch(
  requestTranscriptReplacement: (() => void) | undefined,
  viewerToken: symbol,
  loading: boolean,
): void {
  if (!requestTranscriptReplacement) return;

  let batch = transcriptLoadBatches.get(requestTranscriptReplacement);
  if (!batch) {
    batch = {
      viewers: new Set(),
      active: new Set(),
      generation: 0,
      initialHydrationComplete: false,
    };
    transcriptLoadBatches.set(requestTranscriptReplacement, batch);
  }
  batch.viewers.add(viewerToken);

  if (batch.initialHydrationComplete) return;

  if (loading) {
    if (!batch.active.has(viewerToken)) {
      batch.active.add(viewerToken);
      batch.generation += 1;
    }
    return;
  }

  if (!batch.active.delete(viewerToken) || batch.active.size > 0) return;

  const settledGeneration = ++batch.generation;
  queueMicrotask(() => {
    const latest = transcriptLoadBatches.get(requestTranscriptReplacement);
    if (
      latest !== batch ||
      latest.active.size > 0 ||
      latest.generation !== settledGeneration
    ) {
      return;
    }
    latest.initialHydrationComplete = true;
    requestTranscriptReplacement();
  });
}

// 【補足】ビューアのアンマウント時に登録を外す。世代を進めて保留中の再描画判定を無効化し、
// 誰もいなくなればバッチ自体を削除する。
function unregisterTranscriptViewer(
  requestTranscriptReplacement: (() => void) | undefined,
  viewerToken: symbol,
): void {
  if (!requestTranscriptReplacement) return;
  const batch = transcriptLoadBatches.get(requestTranscriptReplacement);
  if (!batch) return;
  batch.viewers.delete(viewerToken);
  batch.active.delete(viewerToken);
  batch.generation += 1;
  if (batch.viewers.size === 0) {
    transcriptLoadBatches.delete(requestTranscriptReplacement);
  }
}

// 【補足】進捗データの state を、タスクレジストリの TaskStatus に変換する（cancelled→killed、error→failed）。
// default 節の checkExhaustive() は、state の候補が将来増えたのに case を追加し忘れたらコンパイルエラーにする
// 網羅性チェック（state がここで never 型になっていることを利用する TypeScript の定番テクニック）。
function progressStateToTaskStatus(
  state: Extract<
    IndividualToolCallDisplay['resultDisplay'],
    { isSubagentProgress: true }
  >['state'],
): TaskStatus {
  switch (state) {
    case 'running':
    case undefined:
      return 'running';
    case 'completed':
      return 'completed';
    case 'cancelled':
      return 'killed';
    case 'error':
      return 'failed';
    default:
      return checkExhaustive(state);
  }
}

// 【補足】ディスクから読み込んだ活動履歴（loaded）を基本とし、まだそこに含まれない新しい活動（fallback 側だけにある ID）を後ろに足す。
// 読み込み前（loaded が空）は fallback だけを使う。
function mergeLoadedAndFallbackActivity(
  loaded: SubagentActivityItem[],
  fallback: SubagentActivityItem[],
): SubagentActivityItem[] {
  if (loaded.length === 0) return fallback;

  const loadedIds = new Set(loaded.map((item) => item.id));
  const fallbackOnly = fallback.filter((item) => !loadedIds.has(item.id));
  return fallbackOnly.length === 0 ? loaded : [...loaded, ...fallbackOnly];
}

// 【補足】展開表示でサブエージェント 1 件の活動履歴全体を表示するコンポーネント。
// タスクレジストリ（実行中のバックグラウンドタスクを管理する core の TaskRegistry）にこのエージェントのタスクがあれば、
// その最新の進捗を優先して使う。タスク ID は `a-<agentId>` という命名規約。
// useAgentTranscript() でディスク上の会話記録を読み込み、進捗データの直近活動とマージして SubagentProgressDisplay に渡す。
const ExpandedSubagentProgress: React.FC<{
  progress: Extract<
    IndividualToolCallDisplay['resultDisplay'],
    { isSubagentProgress: true }
  >;
  toolCall: IndividualToolCallDisplay;
  terminalWidth: number;
  availableTerminalHeight?: number;
}> = ({ progress, toolCall, terminalWidth, availableTerminalHeight }) => {
  const registry = useTaskRegistry();
  const config = useConfig();
  const { requestTranscriptReplacement } = useApp();
  const registryVersion = useTaskRegistryVersion(registry);
  const registryTaskId = progress.agentId
    ? `a-${progress.agentId}`
    : undefined;
  void registryVersion;
  const registryTask = registryTaskId
    ? registry?.get(registryTaskId)
    : undefined;
  const agentTask = registryTask && isAgentTask(registryTask)
    ? registryTask
    : undefined;
  const effectiveProgress = agentTask?.progress ?? progress;
  const hasRegistryTask = agentTask !== undefined;

  // Start retaining the live suffix before the disk-read effect below runs.
  // This closes the window where a message could arrive after the snapshot but
  // before the expanded view subscribes to live task updates.
  // 後続のディスク読み込みエフェクトより先に、新しく届く末尾のメッセージを保持し始める。
  // スナップショット取得後、展開表示がタスクの更新を購読するまでの到着分も取りこぼさないようにする。
  useEffect(() => {
    if (!registry || !registryTaskId || !hasRegistryTask) return undefined;
    return registry.acquireTranscriptViewer(registryTaskId);
  }, [registry, registryTaskId, hasRegistryTask]);

  const transcriptSource = useMemo<AgentTranscriptSource | undefined>(() => {
    if (agentTask) return agentTask;
    if (!effectiveProgress.agentId || !registryTaskId) return undefined;
    return {
      id: registryTaskId,
      agentId: effectiveProgress.agentId,
      status: progressStateToTaskStatus(effectiveProgress.state),
    };
  }, [agentTask, effectiveProgress, registryTaskId]);
  // 【補足】useRef は再描画をまたいで値を保持する入れ物（変更しても再描画は起きない）。
  // ここでは「初回読み込みが始まった/終わった」を記録し、2 回目以降の読み込みを初回扱いしないために使う。
  const transcript = useAgentTranscript(transcriptSource);
  const shouldLoadTranscript = effectiveProgress.agentId !== undefined;
  const transcriptViewerTokenRef = useRef<symbol>(Symbol('transcript-viewer'));
  const initialTranscriptLoadStartedRef = useRef(false);
  const initialTranscriptLoadCompleteRef = useRef(false);
  const isInitialTranscriptLoading =
    shouldLoadTranscript &&
    !initialTranscriptLoadCompleteRef.current &&
    transcript.loading;

  // The expanded fallback can already be taller than the terminal. Once its
  // complete transcript arrives, rows above the viewport are native scrollback
  // and cannot be patched in place. Track all viewers sharing this renderer and
  // replay once after their initial load batch settles. Terminal refreshes,
  // newly added viewers, and live messages stay on the normal diff path.
  // 展開時の仮表示だけですでに端末より高くなることがある。
  // 完全な記録が届いたとき、画面より上の行は端末のスクロール履歴に入っており、その場では書き換えられない。
  // 同じ描画先を使うビューをすべて追跡し、一連の初回読み込みが落ち着いた後で一度だけ再描画する。
  // 端末の再表示、新たに追加したビュー、新着メッセージは通常の差分経路を使う。
  useLayoutEffect(() => {
    if (!shouldLoadTranscript || initialTranscriptLoadCompleteRef.current) {
      return;
    }
    if (transcript.loading) {
      initialTranscriptLoadStartedRef.current = true;
    } else if (initialTranscriptLoadStartedRef.current) {
      initialTranscriptLoadCompleteRef.current = true;
    }
    updateTranscriptLoadBatch(
      requestTranscriptReplacement,
      transcriptViewerTokenRef.current,
      transcript.loading,
    );
  }, [
    requestTranscriptReplacement,
    shouldLoadTranscript,
    transcript.loading,
  ]);
  useLayoutEffect(
    () => () => {
      unregisterTranscriptViewer(
        requestTranscriptReplacement,
        transcriptViewerTokenRef.current,
      );
    },
    [requestTranscriptReplacement],
  );
  // 【補足】useLayoutEffect は描画結果を画面に反映する直前に同期的に実行されるエフェクト。
  // 上の 2 つ目はアンマウント時の後始末（バッチからの登録解除）だけを行う。
  const loadedActivity = useMemo(
    () =>
      transcript.messages.length === 0
        ? []
        : projectSubagentRecentActivity(transcript.messages, {
            targetDir: config.getTargetDir(),
          }),
    [config, transcript.messages],
  );
  const fallbackActivity = useMemo(
    () =>
      effectiveProgress.recentActivity.length > 0
        ? effectiveProgress.recentActivity
        : (toolCall.subagentHistory ?? []),
    [effectiveProgress.recentActivity, toolCall.subagentHistory],
  );
  const history = useMemo(
    () => mergeLoadedAndFallbackActivity(loadedActivity, fallbackActivity),
    [fallbackActivity, loadedActivity],
  );

  return (
    <Box flexDirection="column">
      {isInitialTranscriptLoading && (
        <Text color={theme.text.secondary}>Loading transcript...</Text>
      )}
      {shouldLoadTranscript && transcript.error && (
        <Text color={theme.status.error}>
          Unable to load full transcript: {transcript.error}
        </Text>
      )}
      <SubagentProgressDisplay
        progress={effectiveProgress}
        terminalWidth={terminalWidth}
        historyOverrides={history}
        renderToolResult={(tool) => (
          <ToolResultDisplay
            resultDisplay={tool.resultDisplay}
            availableTerminalHeight={availableTerminalHeight}
            terminalWidth={Math.max(20, terminalWidth - 2)}
            renderOutputAsMarkdown={tool.renderOutputAsMarkdown}
          />
        )}
      />
    </Box>
  );
};

// 【補足】折りたたみ表示で使うエージェントの状態（アイコンと文言を決める）。
type CollapsedAgentState =
  | 'running'
  | 'backgrounded'
  | 'completed'
  | 'cancelled'
  | 'error';

// 【補足】状態の判定順:
// 1. バックグラウンド起動/チームメイト起動の結果 → backgrounded
// 2. 進捗データが終了状態（completed/cancelled/error）ならそれ、backgrounded フラグがあれば backgrounded
// 3. それ以外はツール呼び出し自体の状態から決める（実行前の各段階は running 扱い）
function getCollapsedAgentState(
  toolCall: IndividualToolCallDisplay,
): CollapsedAgentState {
  const progress = toolCall.resultDisplay;
  if (
    isAgentBackgroundLaunchDisplay(progress) ||
    isAgentTeammateSpawnDisplay(progress)
  ) {
    return 'backgrounded';
  }

  if (isSubagentProgress(progress)) {
    if (
      progress.state === 'completed' ||
      progress.state === 'cancelled' ||
      progress.state === 'error'
    ) {
      return progress.state;
    }

    if (progress.backgrounded) {
      return 'backgrounded';
    }
  }

  switch (toolCall.status) {
    case CoreToolCallStatus.Success: {
      if (isSubagentProgress(progress)) {
        return progress.state ?? 'running';
      }
      return 'completed';
    }
    case CoreToolCallStatus.Cancelled:
      return 'cancelled';
    case CoreToolCallStatus.Error:
      return 'error';
    case CoreToolCallStatus.Executing:
    case CoreToolCallStatus.Scheduled:
    case CoreToolCallStatus.Validating:
    case CoreToolCallStatus.AwaitingApproval:
      return 'running';
    default:
      return checkExhaustive(toolCall.status);
  }
}

// 【補足】状態ごとのアイコン。running と backgrounded はアニメーション付きの実行中インジケーター。
function renderCollapsedStatusIcon(state: CollapsedAgentState) {
  switch (state) {
    case 'running':
      return <SubagentRunningStatusIndicator />;
    case 'backgrounded':
      return <SubagentRunningStatusIndicator />;
    case 'completed':
      return (
        <Text color={theme.status.success}>{FEED_MARKER.subagentCompleted}</Text>
      );
    case 'cancelled':
      return (
        <Text color={theme.text.secondary}>{FEED_MARKER.subagentCanceled}</Text>
      );
    case 'error':
      return <Text color={theme.status.error}>{FEED_MARKER.subagentError}</Text>;
    default:
      return checkExhaustive(state);
  }
}

export const SubagentGroupDisplay: React.FC<SubagentGroupDisplayProps> = ({
  toolCalls,
  availableTerminalHeight,
  terminalWidth,
  borderColor,
  borderDimColor,
  isFirst: _isFirst,
  isExpandable = true,
}) => {
  // 【補足】高さ制限が渡されていない＝全展開モード（ユーザーが展開キーを押した状態）と判断する。
  // `isFirst: _isFirst` は分割代入でのリネーム。先頭の `_` は「受け取るが使わない」ことを示す慣習。
  const isExpanded = availableTerminalHeight === undefined;
  const overflowActions = useOverflowActions();
  const uniqueId = useId();
  const overflowId = `subagent-${uniqueId}`;

  useEffect(() => {
    if (isExpandable && overflowActions) {
      // Register with the global overflow system so the detailed transcript
      // hint appears in the sticky footer.
      // 固定フッターに詳細な会話記録の案内を出すため、全体のあふれ表示の仕組みに登録する。
      overflowActions.addOverflowingId(overflowId);
    }
    return () => {
      if (overflowActions) {
        overflowActions.removeOverflowingId(overflowId);
      }
    };
  }, [isExpandable, overflowActions, overflowId]);

  if (toolCalls.length === 0) {
    return null;
  }

  const allBackgrounded = toolCalls.every(
    (toolCall) => getCollapsedAgentState(toolCall) === 'backgrounded',
  );
  const allTeammates = toolCalls.every((toolCall) =>
    isAgentTeammateSpawnDisplay(toolCall.resultDisplay),
  );

  // Progress events use the agent color for the group border and name badge.
  // 進捗イベントでは、グループの枠線と名前のバッジにエージェントの色を使う。
  const agentColor = (() => {
    for (const tc of toolCalls) {
      if (isSubagentProgress(tc.resultDisplay) && tc.resultDisplay.color) {
        return resolveAgentColor(tc.resultDisplay.color);
      }
    }
    return undefined;
  })();

  // 【補足】見出しの文言。1 件ならその状態、複数件なら全員同じ状態のときはまとめた文言、
  // 混在していれば「3 Agents (1 running, 2 completed)...」のように内訳を出す。
  let headerText = '';
  if (toolCalls.length === 1) {
    switch (getCollapsedAgentState(toolCalls[0])) {
      case 'completed':
        headerText = 'Agent Completed';
        break;
      case 'backgrounded':
        headerText = allTeammates
          ? 'Teammate Launched'
          : 'Agent Launched in Background';
        break;
      case 'cancelled':
        headerText = 'Agent Cancelled';
        break;
      case 'error':
        headerText = 'Agent Error';
        break;
      case 'running':
        headerText = 'Running Agent...';
        break;
      default:
        headerText = 'Running Agent...';
        break;
    }
  } else {
    let completedCount = 0;
    let backgroundedCount = 0;
    let runningCount = 0;
    let cancelledCount = 0;
    let errorCount = 0;
    for (const tc of toolCalls) {
      const state = getCollapsedAgentState(tc);
      if (state === 'completed') completedCount++;
      else if (state === 'backgrounded') backgroundedCount++;
      else if (state === 'running') runningCount++;
      else if (state === 'cancelled') cancelledCount++;
      else if (state === 'error') errorCount++;
      else checkExhaustive(state);
    }

    if (backgroundedCount === toolCalls.length) {
      headerText = allTeammates
        ? `${toolCalls.length} Teammates Launched`
        : `${toolCalls.length} Agents Launched in Background`;
    } else if (completedCount === toolCalls.length) {
      headerText = `${toolCalls.length} Agents Completed`;
    } else if (cancelledCount === toolCalls.length) {
      headerText = `${toolCalls.length} Agents Cancelled`;
    } else if (errorCount === toolCalls.length) {
      headerText = `${toolCalls.length} Agents Error`;
    } else if (
      runningCount > 0 ||
      backgroundedCount > 0 ||
      completedCount > 0 ||
      cancelledCount > 0 ||
      errorCount > 0
    ) {
      const stateParts = [
        runningCount > 0 ? `${runningCount} running` : undefined,
        backgroundedCount > 0
          ? `${backgroundedCount} launched in background`
          : undefined,
        completedCount > 0 ? `${completedCount} completed` : undefined,
        cancelledCount > 0 ? `${cancelledCount} cancelled` : undefined,
        errorCount > 0 ? `${errorCount} error` : undefined,
      ].filter(Boolean);
      headerText = `${toolCalls.length} Agents (${stateParts.join(', ')})...`;
    } else {
      headerText = `Running ${toolCalls.length} Agents...`;
    }
  }
  const toggleText = `(${EXPAND_HINT_KEY} to ${isExpanded ? 'collapse' : 'expand'})`;

  // 【補足】折りたたみ表示の 1 行（アイコン、エージェント名バッジ、· 、活動内容）を作る関数。
  // 2 行目以降は上に区切り線（borderTop）を引く。内容が長い場合は wrap="truncate" で末尾を切る。
  const renderCollapsedRow = (
    key: string,
    agentName: string,
    icon: React.ReactNode,
    content: string,
    options: {
      displayArgs?: string;
      agentBgColor?: string;
      agentTextColor?: string;
      isFirstRow?: boolean;
    } = {},
  ) => {
    const {
      displayArgs,
      agentBgColor,
      agentTextColor,
      isFirstRow = false,
    } = options;
    return (
      <Box
        key={key}
        flexDirection="row"
        marginLeft={0}
        marginTop={0}
        borderTop={!isFirstRow}
        borderBottom={false}
        borderLeft={false}
        borderRight={false}
        borderStyle="single"
        borderColor={theme.border.default}
        borderDimColor
      >
        <Box minWidth={2} flexShrink={0}>
          {icon}
        </Box>
        <Box flexShrink={0} marginLeft={1}>
          <AgentNameBadge
            name={agentName}
            bgColor={agentBgColor}
            textColor={agentTextColor}
            wrap="truncate"
          />
        </Box>
        <Box flexShrink={0}>
          <Text color={theme.border.default}> · </Text>
        </Box>
        <Box flexShrink={1} minWidth={0}>
          <Text color={theme.text.response} wrap="truncate">
            {content}
            {displayArgs && ` ${displayArgs}`}
          </Text>
        </Box>
      </Box>
    );
  };

  return (
    <Box
      flexDirection="column"
      width={terminalWidth}
      borderLeft={true}
      borderRight={false}
      borderTop={false}
      borderBottom={false}
      borderColor={agentColor ?? (allBackgrounded ? theme.text.primary : borderColor)}
      borderDimColor={agentColor || allBackgrounded ? false : borderDimColor}
      borderStyle={getBorderStyle('tool')}
      marginLeft={INDENT.FEED_LEFT_OFFSET}
      paddingLeft={1}
      paddingTop={0}
      paddingBottom={0}
    >
      <Box flexDirection="row" gap={1} marginBottom={isExpanded ? 1 : 0}>
        <Text color={theme.border.default}>≡</Text>
        <Text bold color={theme.text.primary}>
          {headerText}
        </Text>
        {isExpandable && <Text color={theme.border.default}>{toggleText}</Text>}
      </Box>

      {toolCalls.map((toolCall, index) => {
        const progress = toolCall.resultDisplay;

        // 【補足】進捗データを持たない呼び出し（起動直後、バックグラウンド起動、チームメイト起動など）の表示。
        // 展開時はバックグラウンド/チームメイト起動なら渡したプロンプトも表示する。
        if (!isSubagentProgress(progress)) {
          const backgroundLaunch = isAgentBackgroundLaunchDisplay(progress)
            ? progress
            : undefined;
          const teammateLaunch = isAgentTeammateSpawnDisplay(progress)
            ? progress
            : undefined;
          const teammateIdentity = getTeammateLaunchIdentity(
            progress,
            toolCall.name,
          );
          const teammateColor = teammateIdentity?.textColor;
          const agentName = teammateIdentity?.name ?? toolCall.name ?? 'agent';
          const collapsedState = getCollapsedAgentState(toolCall);
          const content =
            collapsedState === 'cancelled'
              ? USER_CANCELLED_DISPLAY
              : collapsedState === 'error'
                ? 'Error'
                : collapsedState === 'backgrounded'
                  ? teammateLaunch
                    ? 'Teammate'
                    : 'Backgrounded agent'
                  : collapsedState === 'completed'
                    ? 'Completed successfully'
                    : 'Starting...';
          if (!isExpanded) {
            return renderCollapsedRow(
              toolCall.callId,
              agentName,
              renderCollapsedStatusIcon(collapsedState),
              content,
              {
                agentTextColor: teammateColor,
                isFirstRow: index === 0,
              },
            );
          } else {
            return (
              <Box
                key={toolCall.callId}
                flexDirection="column"
                marginLeft={0}
                marginBottom={1}
              >
                <Box flexDirection="row">
                  <Box minWidth={2}>
                    {renderCollapsedStatusIcon(collapsedState)}
                  </Box>
                  <Box flexShrink={0} marginLeft={1}>
                    <AgentNameBadge
                      name={agentName}
                      bgColor={teammateLaunch ? undefined : agentColor}
                      textColor={teammateColor}
                    />
                  </Box>
                  <Box flexShrink={0}>
                    <Text color={theme.border.default}> · </Text>
                  </Box>
                  <Box flexShrink={1} minWidth={0}>
                    <Text color={theme.text.response} wrap="truncate">
                      {content}
                    </Text>
                  </Box>
                </Box>
                {(backgroundLaunch || teammateLaunch) && (
                  <Box marginLeft={3} marginTop={0}>
                    <Text color={theme.text.secondary} wrap="wrap">
                      Prompt: {(backgroundLaunch ?? teammateLaunch)!.prompt}
                    </Text>
                  </Box>
                )}
              </Box>
            );
          }
        }

        // 【補足】ここからは進捗データを持つサブエージェントの表示。直近の活動（最後の履歴項目）を 1 行表示に使う。
        const history = toolCall.subagentHistory ?? progress.recentActivity;
        const lastActivity: SubagentActivityItem | undefined =
          history[history.length - 1];
        const collapsedState = getCollapsedAgentState(toolCall);

        // Collapsed View: Show single compact line per agent
        // 折りたたみ表示では各エージェントを簡潔な 1 行で示す。
        if (!isExpanded) {
          let content = 'Starting...';
          let formattedArgs: string | undefined;

          if (collapsedState === 'cancelled') {
            content = USER_CANCELLED_DISPLAY;
          } else if (collapsedState === 'completed') {
            // 【補足】terminateReason が 'GOAL'（目的を達成して正常終了）以外なら、最大ターン数到達などの早期終了として表示する。
            const terminationNotice = getSubagentTerminationNotice(progress);
            const maxTurns = progress.terminationDetails?.maxTurns;
            if (
              progress.terminateReason &&
              progress.terminateReason !== 'GOAL'
            ) {
              if (maxTurns !== undefined) {
                content = formatMaxTurnsReachedSummary(maxTurns);
              } else {
                content =
                  terminationNotice ??
                  `Finished Early (${progress.terminateReason})`;
              }
            } else {
              content = 'Completed successfully';
            }
          } else if (collapsedState === 'backgrounded') {
            content = 'Backgrounded agent';
          } else if (lastActivity) {
            // Match expanded view logic exactly:
            // Primary text: displayName || content
            // 展開表示と同じ規則を使い、主要テキストは displayName があればそれを、なければ content を使う。
            content = lastActivity.displayName || lastActivity.content;

            // Secondary text: description || formatToolArgs(args)
            // 補足テキストは description があればそれを、なければ formatToolArgs(args) を使う。
            if (lastActivity.description) {
              formattedArgs = lastActivity.description;
            } else if (lastActivity.type === 'tool_call' && lastActivity.args) {
              formattedArgs = formatToolArgs(lastActivity.args);
            }
          } else if (collapsedState === 'error') {
            content = 'Error';
          }

          const displayArgs =
            collapsedState === 'completed' || collapsedState === 'backgrounded'
              ? ''
              : formattedArgs;

          return renderCollapsedRow(
            toolCall.callId,
            progress.agentName,
            renderCollapsedStatusIcon(collapsedState),
            collapsedState !== 'cancelled' && lastActivity?.type === 'thought'
              ? `💭 ${content}`
              : content,
            {
              displayArgs,
              agentBgColor: resolveAgentColor(progress.color),
              isFirstRow: index === 0,
            },
          );
        }

        // Expanded View: Render full history
        // 展開時は履歴全体を描画する。
        return (
          <Box
            key={toolCall.callId}
            flexDirection="column"
            marginLeft={0}
            marginBottom={1}
          >
            <ExpandedSubagentProgress
              progress={progress}
              toolCall={toolCall}
              terminalWidth={terminalWidth}
              availableTerminalHeight={availableTerminalHeight}
            />
          </Box>
        );
      })}
    </Box>
  );
};
