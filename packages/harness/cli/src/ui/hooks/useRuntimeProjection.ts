/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CoreToolCallStatus,
  Kind,
  UPDATE_TOPIC_DISPLAY_NAME,
  UPDATE_TOPIC_TOOL_NAME,
  buildToolStatusResult,
  isPayloadResult,
  isSubagentProgress,
  shouldHideToolCall,
  parseThought,
} from '@qwen-code/core';
import type {
  ModelMessage,
  ModelStreamEvent,
  ModelToolUseBlock,
  Config,
  ThoughtSummary,
  SubagentProgress,
  Message,
} from '@qwen-code/core';
import type { LoadedSettings } from '../../config/settings.js';
import {
  MessageType,
  StreamingState,
  mapCoreStatusToDisplayStatus,
  ToolCallStatus,
} from '../types.js';
import type {
  HistoryItemWithoutId,
  HistoryItemInfo,
  HistoryItemThinking,
  IndividualToolCallDisplay,
} from '../types.js';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import {
  useToolScheduler,
  type TrackedToolCall,
  type TrackedWaitingToolCall,
} from './useToolScheduler.js';
import { calculateStreamingState } from './streamingUtils.js';
import {
  createStreamDeltaBatcher,
  type StreamDeltaBatcher,
  type StreamDeltaKind,
} from './streamDeltaBatcher.js';
import { FRAME_INTERVAL_MS } from '../../ink/constants.js';
import { useStateAndRef } from './useStateAndRef.js';
import { mapToDisplay as mapTrackedToolCallsToDisplay } from './toolMapping.js';
import { isCompactTool } from '../components/messages/ToolGroupMessage.js';
import { getToolGroupBorderAppearance } from '../utils/borderStyles.js';
import { projectToolCallDisplay } from '../utils/toolDisplayProjection.js';
import {
  createAssistantTextProjectionState,
  markAssistantTextCommitted,
  markAssistantTextStreamed,
  resetAssistantTextProjection,
  shouldProjectFinalAssistantText,
} from './runtimeProjectionTextState.js';
import type {
  RuntimeProjectionController,
  RuntimeProjectionSnapshot,
  TurnEnd,
} from './localSession.shared.js';

// 【補足】このファイルの役割: ローカルで動くエージェント実行（モデル応答のストリーム、ツール呼び出し、ターンの開始・終了・取り消し）を
// TUI の表示用データへ「投影（projection）」するフック。主な出力は次の 2 つ:
//   - 確定済みの履歴（addItem で history に追加される: アシスタントのテキスト、思考、ツール結果グループ）
//   - 未確定の表示（pendingHistoryItems: ストリーミング中のテキスト、実行中のツール群）
// - 呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx（localProjection）。返す controller を
//   packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts が操作し、
//   startTurn → handleRequestStart → handleStreamEvent/handleAssistantBlock … → finishTurn（または cancelTurn）の順に呼ぶ。
// - ツールの状態管理は ./useToolScheduler.js、ストリーム差分のまとめ処理は ./streamDeltaBatcher.js に委譲する。
// - `useStateAndRef` は「state と、同じ値を同期的に読める ref」を同時に持つ自作フック。コールバック内で
//   最新値を読む必要がある箇所（再レンダー前に連続でイベントが届く）で使う。
// 【補足】フック呼び出し側から受け取る依存（設定、履歴追加関数、外部エディターの種類を返す関数）。
interface UseRuntimeProjectionOptions {
  config: Config;
  settings: LoadedSettings;
  addItem: UseHistoryManagerReturn['addItem'];
  getPreferredEditor: () =>
    | import('@qwen-code/core').EditorType
    | undefined;
}

// 【補足】以下の文字列定数は、コア側が「モデル応答が拒否（refusal）で終わり、ツールの実行結果が確認できない」
// 場合に生成するツール結果と完全一致で照合するためのもの。文言を変えると照合が外れる点に注意。
const USER_CANCELLED_SUMMARY = 'User cancelled.';
const REFUSAL_UNKNOWN_TOOL_SUMMARY = 'Tool execution status unknown';
const REFUSAL_UNKNOWN_TOOL_PAYLOAD =
  'The model response ended in refusal before the tool result could be confirmed. ' +
  'The tool may not have run, may have partially completed, or may have completed. ' +
  'Inspect the current state before retrying or continuing.';

function isRefusalUnknownToolDisplay(value: unknown): boolean {
  return (
    isPayloadResult(value) &&
    value.summary === REFUSAL_UNKNOWN_TOOL_SUMMARY &&
    value.payload === REFUSAL_UNKNOWN_TOOL_PAYLOAD
  );
}

// 【補足】ツール呼び出しが終端状態（成功・エラー・取り消し）に達しているか。
function isTerminalToolCall(call: TrackedToolCall): boolean {
  return (
    call.status === CoreToolCallStatus.Success ||
    call.status === CoreToolCallStatus.Error ||
    call.status === CoreToolCallStatus.Cancelled
  );
}

// 【補足】サブエージェント呼び出しの表示名を引数（subagent_name → name の順）から取り出す。無ければツールの表示名。
// args は型が緩い（Record<string, unknown> 相当）ため、typeof で文字列か確認してから使う。
function getAgentName(call: TrackedToolCall): string {
  const args = call.request.args;
  if (args && typeof args === 'object') {
    const subagentName = args['subagent_name'];
    if (typeof subagentName === 'string' && subagentName.trim()) {
      return subagentName;
    }
    const name = args['name'];
    if (typeof name === 'string' && name.trim()) {
      return name;
    }
  }
  return call.tool?.displayName ?? call.request.name;
}

// 【補足】サブエージェントの進捗情報（SubagentProgress）を、ツール呼び出しの中の複数の候補場所から探す。
// `'response' in call` は「call にそのプロパティがあるか」で型を絞り込む TypeScript の型ガード（in 演算子による narrowing）。
function getExistingSubagentProgress(
  call: TrackedToolCall,
): SubagentProgress | undefined {
  const responseResultDisplay =
    'response' in call ? call.response.resultDisplay : undefined;
  if (isSubagentProgress(responseResultDisplay)) {
    return responseResultDisplay;
  }

  const liveOutput = 'liveOutput' in call ? call.liveOutput : undefined;
  if (isSubagentProgress(liveOutput)) {
    return liveOutput;
  }

  const responseToolUseResult =
    'response' in call ? call.response.toolUseResult : undefined;
  if (isSubagentProgress(responseToolUseResult)) {
    return responseToolUseResult;
  }

  return undefined;
}

function isTerminalSubagentProgress(progress: SubagentProgress): boolean {
  return (
    progress.state === 'completed' ||
    progress.state === 'error' ||
    progress.state === 'cancelled'
  );
}

// 【補足】ユーザーがターンを取り消したとき、未完了のツール呼び出しを「取り消し済み」の表示用データに作り替える。
//   - 既に終端状態ならそのまま返す。
//   - 通常ツールは status=Cancelled と "User cancelled." の結果を持たせる。
//   - サブエージェント（Kind.Agent）は進捗表示を残したいので、既存の進捗に cancelled 状態と
//     「Request cancelled.」の活動記録を加え、status=Error として返す（サブエージェント用 UI で描画させるため【推測】）。
// 末尾の `as TrackedToolCall` は型アサーション（Java のキャストに近いが実行時チェックは無い）。
function buildCancelledDisplayCall(call: TrackedToolCall): TrackedToolCall {
  if (isTerminalToolCall(call)) {
    return call;
  }

  const statusResult = buildToolStatusResult(
    'cancelled',
    USER_CANCELLED_SUMMARY,
  );
  const statusData: Record<string, unknown> = { ...statusResult };

  if (call.tool?.kind !== Kind.Agent) {
    return {
      ...call,
      status: CoreToolCallStatus.Cancelled,
      response: {
        callId: call.request.callId,
        responseParts: [],
        resultDisplay: USER_CANCELLED_SUMMARY,
        error: new Error(USER_CANCELLED_SUMMARY),
        errorType: undefined,
        data: statusData,
        toolUseResult: statusResult,
      },
    } as TrackedToolCall;
  }

  const existingProgress = getExistingSubagentProgress(call);

  const progress =
    existingProgress && isTerminalSubagentProgress(existingProgress)
      ? existingProgress
      : {
          ...existingProgress,
          isSubagentProgress: true as const,
          agentName: existingProgress?.agentName ?? getAgentName(call),
          recentActivity: existingProgress?.recentActivity?.length
            ? existingProgress.recentActivity
            : [
                {
                  id: `${call.request.callId}-cancelled`,
                  type: 'thought' as const,
                  status: 'cancelled' as const,
                  content: 'Request cancelled.',
                },
              ],
          state: 'cancelled' as const,
          result: USER_CANCELLED_SUMMARY,
        };

  return {
    ...call,
    status: CoreToolCallStatus.Error,
    response: {
      callId: call.request.callId,
      responseParts: [],
      resultDisplay: progress,
      error: new Error(USER_CANCELLED_SUMMARY),
      errorType: undefined,
      data: statusData,
      toolUseResult: progress,
    },
  } as TrackedToolCall;
}

// 【補足】会話の話題（トピック）を更新する内部ツールかどうか。枠線（border）の付け方を決める際に特別扱いする。
const isTopicTool = (name: string): boolean =>
  name === UPDATE_TOPIC_TOOL_NAME || name === UPDATE_TOPIC_DISPLAY_NAME;

function makeThinkingItem(thought: ThoughtSummary): HistoryItemThinking {
  return { type: 'thinking', thought } as HistoryItemThinking;
}

// 【補足】フック本体。主な状態:
//   - isResponding: ターン処理中か。isModelTurnActive: そのターンにモデルが関わっているか。
//   - thought: 表示中の思考要約。pendingHistoryItem: ストリーミング中で未確定の 1 項目（テキスト or 思考）。
//   - pushedToolCallIds: 既に確定履歴へ追加したツール呼び出しの ID 集合（二重追加防止）。
//   - isFirstToolInGroup: 次に追加するツール結果がグループの先頭か（上枠線を付けるか）の判定用。
export function useRuntimeProjection(
  options: UseRuntimeProjectionOptions,
): RuntimeProjectionSnapshot & { controller: RuntimeProjectionController } {
  const { config, settings, addItem, getPreferredEditor } = options;

  const [isResponding, isRespondingRef, setIsResponding] =
    useStateAndRef<boolean>(false);
  const [isModelTurnActive, , setIsModelTurnActive] =
    useStateAndRef<boolean>(false);
  const [lastTurnEnd, setLastTurnEnd] = useState<TurnEnd>(null);
  // Outcome of the in-flight turn; committed to lastTurnEnd by finishTurn().
  // 進行中のターンの結果。
  // finishTurn() が lastTurnEnd に確定する。
  const pendingTurnEndRef = useRef<TurnEnd>(null);
  // Whether the model took part in the in-flight turn. A turn it never
  // joined (local slash command) ends as null rather than 'completed'.
  // 進行中のターンにモデルが参加したか。
  // ローカルのスラッシュコマンドなど、参加していないターンは completed ではなく null で終える。
  const modelJoinedTurnRef = useRef(false);
  const [thought, thoughtRef, setThought] =
    useStateAndRef<ThoughtSummary | null>(null);
  const [pendingHistoryItem, pendingHistoryItemRef, setPendingHistoryItem] =
    useStateAndRef<HistoryItemWithoutId | null>(null);
  const [pushedToolCallIds, pushedToolCallIdsRef, setPushedToolCallIds] =
    useStateAndRef<Set<string>>(new Set());
  const [_isFirstToolInGroup, isFirstToolInGroupRef, setIsFirstToolInGroup] =
    useStateAndRef<boolean>(true);

  // Accumulates raw thinking text across thinking_delta events so we can
  // parse the full thought rather than individual fragments. Only mutated
  // when the delta batcher applies (and at the lifecycle resets below), so
  // buffered-but-unapplied thinking never leaks into a text transition.
  // thinking_delta ごとの生の思考テキストを蓄積し、断片ではなく思考全体を解析できるようにする。
  // 差分の一括処理を適用するときと後述のライフサイクルのリセット時にだけ変更し、まだ適用していない内容がテキストへの切り替えに混ざるのを防ぐ。
  const accumulatedThinkingRef = useRef<string>('');
  const textProjectionStateRef = useRef(createAssistantTextProjectionState());
  const streamedToolUsesRef = useRef(new Map<string, ModelToolUseBlock>());

  // Ref flag: when true, the projected streaming state always returns Idle.
  // This breaks the race condition where post-cancel scheduler events
  // re-populate toolCallsMap before React processes the batch clear.
  // true なら、表示用のストリーミング状態が常に Idle を返す ref のフラグ。
  // 取り消し後に React が一括クリアを処理する前に、スケジューラーのイベントが toolCallsMap を再び埋める競合を防ぐ。
  const turnCancelledRef = useRef(false);

  // 【補足】useToolScheduler はツール呼び出しの承認待ち・実行中・完了などの状態を管理する。
  // 戻り値は配列で、分割代入（destructuring）で必要なものだけ取り出している（`,` だけの位置は使わない要素を飛ばす書き方）。
  // ここではツール完了時のコールバックは不要なので空関数を渡している。
  const handleToolComplete = useCallback(async () => {}, []);
  const [
    toolCalls,
    markToolsAsSubmitted,
    setToolCallsForDisplay,
    cancelAllToolCalls,
    ,
    retireToolCalls,
  ] = useToolScheduler(handleToolComplete, config, getPreferredEditor);
  // 【補足】コールバック内から最新の toolCalls を読むための ref。描画のたびに上書きしている。
  const toolCallsRef = useRef(toolCalls);
  toolCallsRef.current = toolCalls;

  // When the turn is cancelled, force Idle state regardless of lingering
  // tool-call events that may arrive after cancellation.
  // ターンを取り消した後にツール呼び出しのイベントが遅れて届いても、強制的に Idle にする。
  const streamingState = useMemo(
    () =>
      turnCancelledRef.current
        ? StreamingState.Idle
        : calculateStreamingState(isResponding, toolCalls),
    [isResponding, toolCalls],
  );

  // 【補足】ツール呼び出しの新しいまとまり（バッチ）が始まったか判定する。既に追加済みの ID を 1 つも含まなければ新バッチとみなし、
  // 追加済み集合とグループ先頭フラグをリセットする。ツールが無く Idle になったときも同様にリセットする。
  useEffect(() => {
    if (toolCalls.length > 0) {
      const isNewBatch = !toolCalls.some((tc) =>
        pushedToolCallIdsRef.current.has(tc.request.callId),
      );
      if (isNewBatch) {
        setPushedToolCallIds(new Set());
        setIsFirstToolInGroup(true);
      }
    } else if (streamingState === StreamingState.Idle) {
      setPushedToolCallIds(new Set());
      setIsFirstToolInGroup(true);
    }
  }, [
    toolCalls,
    pushedToolCallIdsRef,
    setPushedToolCallIds,
    setIsFirstToolInGroup,
    streamingState,
  ]);

  useEffect(() => {
    // 【補足】完了したツール呼び出しを、先頭から順番に「確定履歴」へ移す effect。手順:
    //   1. 未追加のツールを先頭から見て、終端状態のものを toolsToPush に集める。未完了のものに当たったら止める
    //      （表示順を崩さないため、途中が未完了なら後ろが完了していても待つ）。
    //   2. サブエージェントは連続して並ぶもの全体が完了するまで待つ（並列実行中のエージェント群をまとめて表示するため）。
    //   3. ストリーム中の未確定項目があれば先に確定させる。
    //   4. 連続するサブエージェントは 1 グループに、それ以外は 1 ツール 1 グループにして addItem する。
    //   5. コンパクト表示（compactToolOutput）の有無と前後のツールに応じて、上下の枠線を付けるか決める。
    const toolsToPush: TrackedToolCall[] = [];
    for (let i = 0; i < toolCalls.length; i++) {
      const tc = toolCalls[i];
      if (pushedToolCallIdsRef.current.has(tc.request.callId)) continue;

      if (
        tc.status === 'success' ||
        tc.status === 'error' ||
        tc.status === 'cancelled'
      ) {
        const isAgent = tc.tool?.kind === Kind.Agent;
        if (isAgent) {
          let contigAgentsComplete = true;
          for (let j = i + 1; j < toolCalls.length; j++) {
            const nextTc = toolCalls[j];
            if (nextTc.tool?.kind === Kind.Agent) {
              if (
                nextTc.status !== 'success' &&
                nextTc.status !== 'error' &&
                nextTc.status !== 'cancelled'
              ) {
                contigAgentsComplete = false;
                break;
              }
            } else {
              break;
            }
          }

          if (!contigAgentsComplete) {
            break;
          }
        }

        toolsToPush.push(tc);
      } else {
        break;
      }
    }

    if (toolsToPush.length === 0) {
      return;
    }

    // Keep this below the early return: flushing on every liveOutput tick
    // would defeat the batching.
    // 早期 return の後に置く。
    // liveOutput の更新ごとにフラッシュすると、一括処理の効果が失われる。
    streamBatcherRef.current?.flush();
    const currentPending = pendingHistoryItemRef.current;
    if (currentPending) {
      addItem(currentPending);
      setPendingHistoryItem(null);
    }

    const newPushed = new Set(pushedToolCallIdsRef.current);
    const isFirstInThisPush = isFirstToolInGroupRef.current;
    const isCompactModeEnabled = settings.merged.ui?.compactToolOutput === true;

    const groups: TrackedToolCall[][] = [];
    let currentGroup: TrackedToolCall[] = [];

    for (const tc of toolsToPush) {
      newPushed.add(tc.request.callId);

      if (tc.tool?.kind === Kind.Agent) {
        currentGroup.push(tc);
      } else {
        if (currentGroup.length > 0) {
          groups.push(currentGroup);
          currentGroup = [];
        }
        groups.push([tc]);
      }
    }
    if (currentGroup.length > 0) {
      groups.push(currentGroup);
    }

    const stubActiveShellPtyId: number | undefined = undefined;

    for (let i = 0; i < groups.length; i++) {
      const group = groups[i];
      const isFirstInBatch = i === 0 && isFirstInThisPush;
      const lastTcInGroup = group[group.length - 1];
      const tcIndexInBatch = toolCalls.indexOf(lastTcInGroup);
      const isLastInBatch = tcIndexInBatch === toolCalls.length - 1;

      const nextTcInBatch =
        tcIndexInBatch < toolCalls.length - 1
          ? toolCalls[tcIndexInBatch + 1]
          : null;
      const prevTcInBatch =
        toolCalls.indexOf(group[0]) > 0
          ? toolCalls[toolCalls.indexOf(group[0]) - 1]
          : null;

      const historyItem = mapTrackedToolCallsToDisplay(group, {
        ...getToolGroupBorderAppearance(
          { type: 'tool_group', tools: toolCalls },
          stubActiveShellPtyId,
          [],
        ),
      });

      const currentIsCompact =
        historyItem.tools.length === 1 &&
        isCompactTool(historyItem.tools[0], isCompactModeEnabled);

      let nextIsCompact = false;
      if (nextTcInBatch) {
        const nextHistoryItem = mapTrackedToolCallsToDisplay(nextTcInBatch);
        nextIsCompact =
          nextHistoryItem.tools.length === 1 &&
          isCompactTool(nextHistoryItem.tools[0], isCompactModeEnabled);
      }

      let prevWasCompact = false;
      if (prevTcInBatch) {
        const prevHistoryItem = mapTrackedToolCallsToDisplay(prevTcInBatch);
        prevWasCompact =
          prevHistoryItem.tools.length === 1 &&
          isCompactTool(prevHistoryItem.tools[0], isCompactModeEnabled);
      }

      historyItem.borderTop =
        isFirstInBatch || (!currentIsCompact && prevWasCompact);
      historyItem.borderBottom = currentIsCompact
        ? isLastInBatch && !nextIsCompact
        : isLastInBatch || nextIsCompact;

      addItem(historyItem);
    }

    setPushedToolCallIds(newPushed);

    if (
      isFirstToolInGroupRef.current &&
      toolsToPush.every((tc) => isTopicTool(tc.request.name))
    ) {
      return;
    }
    setIsFirstToolInGroup(false);
  }, [
    toolCalls,
    pushedToolCallIdsRef,
    pendingHistoryItemRef,
    setPendingHistoryItem,
    isFirstToolInGroupRef,
    setPushedToolCallIds,
    setIsFirstToolInGroup,
    addItem,
    settings.merged.ui?.compactToolOutput,
  ]);

  // 【補足】まだ確定していないツール呼び出しを「進行中の表示」として組み立てる。
  //   - 未確定ツールを 1 つのツールグループとして表示する（直前が全部トピックツールなら上枠線を付ける）。
  //   - さらに、全部が完了・確定済みでなく、表示対象のツールがあり、最後の表示ツールがコンパクトでなければ、
  //     下枠線だけを描く空のツールグループを足してグループの枠を閉じる。
  // isToolVisible は、非表示にすべきツール（shouldHideToolCall）や承認待ち（Confirming、別の確認 UI で表示）を除外する。
  const pendingToolGroupItems = useMemo((): HistoryItemWithoutId[] => {
    const remainingTools = toolCalls.filter(
      (tc) => !pushedToolCallIds.has(tc.request.callId),
    );

    const items: HistoryItemWithoutId[] = [];
    const stubActiveShellPtyId: number | undefined = undefined;

    const appearance = getToolGroupBorderAppearance(
      { type: 'tool_group', tools: toolCalls },
      stubActiveShellPtyId,
      [],
    );

    if (remainingTools.length > 0) {
      let needsTopBorder = pushedToolCallIds.size === 0;
      if (!needsTopBorder) {
        const allPushedWereTopics = toolCalls
          .filter((tc) => pushedToolCallIds.has(tc.request.callId))
          .every((tc) => isTopicTool(tc.request.name));
        if (allPushedWereTopics) {
          needsTopBorder = true;
        }
      }

      items.push(
        mapTrackedToolCallsToDisplay(remainingTools, {
          borderTop: needsTopBorder,
          borderBottom: false,
          ...appearance,
        }),
      );
    }

    const allTerminal =
      toolCalls.length > 0 &&
      toolCalls.every(
        (tc) =>
          tc.status === 'success' ||
          tc.status === 'error' ||
          tc.status === 'cancelled',
      );

    const allPushed =
      toolCalls.length > 0 &&
      toolCalls.every((tc) => pushedToolCallIds.has(tc.request.callId));

    const isToolVisible = (tc: TrackedToolCall) => {
      let hasResultDisplay = false;
      if (
        tc.status === CoreToolCallStatus.Success ||
        tc.status === CoreToolCallStatus.Error ||
        tc.status === CoreToolCallStatus.Cancelled
      ) {
        hasResultDisplay =
          !!mapTrackedToolCallsToDisplay(tc).tools[0]?.resultDisplay;
      } else if (tc.status === CoreToolCallStatus.Executing) {
        hasResultDisplay = !!tc.liveOutput;
      }

      if (
        shouldHideToolCall({
          toolName: tc.request.name,
          status: tc.status,
          planModeActive: tc.planModeActive,
          hasResultDisplay,
          parentCallId: tc.request.parentCallId,
          input: tc.request.args,
        })
      ) {
        return false;
      }

      const displayStatus = mapCoreStatusToDisplayStatus(tc.status);
      if (displayStatus === ToolCallStatus.Confirming) {
        return false;
      }

      return true;
    };

    let lastVisibleIsCompact = false;
    const isCompactModeEnabled = settings.merged.ui?.compactToolOutput === true;
    for (let i = toolCalls.length - 1; i >= 0; i--) {
      if (isToolVisible(toolCalls[i])) {
        const mapped = mapTrackedToolCallsToDisplay(toolCalls[i]);
        lastVisibleIsCompact = mapped.tools[0]
          ? isCompactTool(mapped.tools[0], isCompactModeEnabled)
          : false;
        break;
      }
    }

    if (
      toolCalls.length > 0 &&
      !(allTerminal && allPushed) &&
      toolCalls.some(isToolVisible) &&
      !lastVisibleIsCompact
    ) {
      items.push({
        type: 'tool_group',
        tools: [] as IndividualToolCallDisplay[],
        borderTop: false,
        borderBottom: true,
        ...appearance,
      });
    }

    return items;
  }, [toolCalls, pushedToolCallIds, settings.merged.ui?.compactToolOutput]);

  // 【補足】`(item): item is HistoryItemWithoutId => ...` はユーザー定義の型ガード。filter 後の配列から null/undefined を
  // 除いた型として扱えるようにする（Java の Stream.filter(Objects::nonNull) と違い、型も絞り込まれる）。
  const pendingHistoryItems = useMemo(
    () =>
      [pendingHistoryItem, ...pendingToolGroupItems].filter(
        (item): item is HistoryItemWithoutId =>
          item !== null && item !== undefined,
      ),
    [pendingHistoryItem, pendingToolGroupItems],
  );
  const snapshot = useMemo<RuntimeProjectionSnapshot>(
    () => ({
      streamingState,
      isModelTurnActive,
      thought,
      pendingHistoryItems,
      pendingToolCalls: toolCalls,
      lastTurnEnd,
    }),
    [
      streamingState,
      isModelTurnActive,
      thought,
      pendingHistoryItems,
      toolCalls,
      lastTurnEnd,
    ],
  );
  // 【補足】controller.getSnapshot() から常に最新のスナップショットを返すための ref。
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  // 【補足】バッチャー（後述）がまとめた差分を実際の state に反映する関数。
  //   - text: 思考項目が保留中なら確定させ、テキスト項目（type: 'gemini'）に追記する。
  //   - thinking: 生の思考テキストを蓄積し、parseThought() で要約（件名・本文）に解析できたら思考項目を更新する。
  // 型名 'gemini' は上流（Gemini CLI）由来の名前で、実際にはアシスタントの応答テキスト全般を表す。
  const applyStreamDeltas = useCallback(
    (kind: StreamDeltaKind, text: string) => {
      if (kind === 'text') {
        // Flush any pending thinking item before switching to text
        // テキストに切り替える前に、保留中の思考項目を確定する。
        const prev = pendingHistoryItemRef.current;
        if (prev && prev.type === 'thinking') {
          addItem(prev);
          setPendingHistoryItem(null);
        }
        // Reset accumulated thinking for the next thinking block
        // 次の思考ブロックに備えて、蓄積していた思考テキストをリセットする。
        accumulatedThinkingRef.current = '';
        setPendingHistoryItem((prev) => {
          if (!prev || prev.type !== 'gemini') {
            return { type: 'gemini', text };
          }
          return { ...prev, text: (prev.text ?? '') + text };
        });
        if (thoughtRef.current !== null) {
          setThought(null);
        }
      } else {
        // Accumulate raw thinking text across deltas
        // 複数の差分にまたがる生の思考テキストを蓄積する。
        accumulatedThinkingRef.current += text;
        const parsed = parseThought(accumulatedThinkingRef.current);
        if (parsed) {
          setThought(parsed);
          // Update the pending thinking history item with the full accumulated text
          // ここまでに蓄積した全文で、履歴の保留中の思考項目を更新する。
          setPendingHistoryItem((prev) => {
            if (prev && prev.type === 'thinking') {
              return makeThinkingItem(parsed);
            }
            // Flush non-thinking pending item if present
            // 保留中に思考以外の項目があれば確定する。
            if (prev) {
              addItem(prev);
            }
            return makeThinkingItem(parsed);
          });
        }
      }
    },
    [
      addItem,
      setPendingHistoryItem,
      pendingHistoryItemRef,
      thoughtRef,
      setThought,
    ],
  );

  // 【補足】バッチャーは一度だけ作るので、常に最新の applyStreamDeltas を呼べるよう ref 経由で参照させる。
  const applyStreamDeltasRef = useRef(applyStreamDeltas);
  useEffect(() => {
    applyStreamDeltasRef.current = applyStreamDeltas;
  }, [applyStreamDeltas]);

  // Coalesces per-delta state updates: each delta event is its own React
  // commit and every commit runs a full yoga layout, so a backlogged stream
  // pays one layout per overdue delta. Half the paint interval so the apply
  // cadence cannot phase-alias against ink's own frame throttle.
  // 差分ごとの状態更新をまとめる。
  // 各差分イベントで React がコミットし、そのたびに Yoga がレイアウト全体を計算するので、入力が滞ると遅れた差分の数だけレイアウト計算が必要になる。
  // 適用周期が Ink 自身の描画間引きと重なって偏らないよう、描画間隔の半分を使う。
  const streamBatcherRef = useRef<StreamDeltaBatcher | null>(null);
  if (streamBatcherRef.current === null) {
    streamBatcherRef.current = createStreamDeltaBatcher({
      windowMs: FRAME_INTERVAL_MS / 2,
      // Late-bound so fake timers installed after mount still govern it.
      // マウント後に設定したテスト用タイマーも反映できるよう、使用時にタイマーを参照する。
      now: () => Date.now(),
      onApply: (kind, text) => applyStreamDeltasRef.current(kind, text),
    });
  }
  const streamBatcher = streamBatcherRef.current;

  useEffect(() => () => streamBatcher.discard(), [streamBatcher]);

  // 【補足】モデルのストリーミングイベント（content_block_delta）を受け取り、テキスト／思考の差分をバッチャーに積む。
  // ここでは state を直接更新せず、まとめて onApply（applyStreamDeltas）で反映する。
  const handleStreamEvent = useCallback(
    (event: ModelStreamEvent) => {
      // A late provider event after cancelTurn must not resurrect the
      // pending item (the batcher timer would widen that race past
      // teardown otherwise).
      // cancelTurn 後に遅れて届くプロバイダーのイベントで、保留項目を復活させてはいけない。
      // 一括処理のタイマーがあるため、そうしないと後片付けの後まで競合が及ぶ。
      if (turnCancelledRef.current) return;
      if (event.type !== 'content_block_delta') return;

      const { delta } = event;
      if (delta.type === 'text_delta') {
        markAssistantTextStreamed(textProjectionStateRef.current);
        streamBatcher.push('text', delta.text);
      } else if (delta.type === 'thinking_delta') {
        streamBatcher.push('thinking', delta.thinking);
      }
    },
    [streamBatcher],
  );

  // 【補足】ストリームが 1 つのコンテンツブロックを確定したときに呼ばれる。テキストブロックは確定履歴に追加し、
  // tool_use ブロックは後でツール名や引数を引けるよう streamedToolUsesRef に記録する。
  const handleAssistantBlock = useCallback(
    (message: ModelMessage, _index: number) => {
      // Cancellation already committed the pending output before its notice.
      // 取り消し通知の前に、保留していた出力はすでに確定している。
      if (turnCancelledRef.current) return;
      streamBatcher.flush();
      const block = message.blocks[0];
      if (!block) return;

      if (block.type === 'text' && block.text) {
        markAssistantTextCommitted(textProjectionStateRef.current);
        const prev = pendingHistoryItemRef.current;
        if (prev && prev.type === 'thinking') {
          addItem(prev);
        }
        addItem({ type: 'gemini', text: block.text });
        setPendingHistoryItem(null);
      }
      if (block.type === 'tool_use') {
        streamedToolUsesRef.current.set(block.id, block);
      }
      // Thinking blocks are handled by handleStreamEvent during streaming;
      // no action needed here to avoid duplicate thinking history items.
      // 思考ブロックはストリーミング中に handleStreamEvent が処理する。
      // 履歴への重複登録を避けるため、ここでは何もしない。
    },
    [addItem, setPendingHistoryItem, pendingHistoryItemRef, streamBatcher],
  );

  // 【補足】ツール結果メッセージ（user ロールの tool_result）のうち、「拒否で終わり実行状況が不明」というエラー結果だけを特別に処理する。
  // 該当ツールはスケジューラー上では完了扱いにならないため、ここで表示用データを作って確定履歴へ追加し、
  // retireToolCalls() でスケジューラーから外す。ツール名や引数は実行中のツール呼び出し、なければストリームで記録した tool_use から取る。
  // `Extract<Message, { type: 'user' }>` は「Message ユニオンのうち type が 'user' のもの」を取り出すユーティリティ型。
  const handleToolResultMessage = useCallback(
    (message: Extract<Message, { type: 'user' }>) => {
      if (!Array.isArray(message.message.content)) return;
      const resultBlocks = message.message.content.filter(
        (block) => block.type === 'tool_result',
      );
      const structuredResults = Array.isArray(message.toolUseResult)
        ? message.toolUseResult
        : [message.toolUseResult];
      const displays: IndividualToolCallDisplay[] = [];
      const retiredCallIds: string[] = [];
      const newPushed = new Set(pushedToolCallIdsRef.current);

      for (let index = 0; index < resultBlocks.length; index++) {
        const block = resultBlocks[index];
        const structuredResult = structuredResults[index];
        if (
          block.is_error !== true ||
          !isRefusalUnknownToolDisplay(structuredResult) ||
          newPushed.has(block.tool_use_id)
        ) {
          continue;
        }

        const runtimeCall = toolCallsRef.current.find(
          (call) => call.request.callId === block.tool_use_id,
        );
        const streamedToolUse = streamedToolUsesRef.current.get(
          block.tool_use_id,
        );
        const toolName = runtimeCall?.request.name ?? streamedToolUse?.name;
        if (!toolName) continue;

        displays.push(
          projectToolCallDisplay({
            toolUse: {
              id: block.tool_use_id,
              name: toolName,
              input: runtimeCall?.request.args ?? streamedToolUse?.input ?? {},
              parentCallId: runtimeCall?.request.parentCallId,
              originalRequestName: runtimeCall?.request.originalRequestName,
            },
            toolResult: {
              content: block.content,
              isError: true,
              toolUseResult: structuredResult,
            },
            runtime: runtimeCall
              ? {
                  kind: runtimeCall.tool?.kind,
                }
              : undefined,
          }),
        );
        retiredCallIds.push(block.tool_use_id);
        newPushed.add(block.tool_use_id);
      }

      if (displays.length === 0) return;
      retireToolCalls(retiredCallIds);
      const currentPending = pendingHistoryItemRef.current;
      if (currentPending) {
        addItem(currentPending);
        setPendingHistoryItem(null);
      }
      const historyItem: HistoryItemWithoutId = {
        type: 'tool_group',
        tools: displays,
        borderTop: true,
        borderBottom: true,
      };
      addItem(historyItem);
      setPushedToolCallIds(newPushed);
    },
    [
      addItem,
      pendingHistoryItemRef,
      pushedToolCallIdsRef,
      setPendingHistoryItem,
      setPushedToolCallIds,
      retireToolCalls,
    ],
  );

  // 【補足】アシスタントのメッセージ全体が確定したときに呼ばれる。ストリーミングで既に表示・確定済みのテキストを
  // 二重に追加しないよう、shouldProjectFinalAssistantText()（./runtimeProjectionTextState.js）で追加要否を判定する。
  const handleAssistantMessage = useCallback(
    (message: Parameters<RuntimeProjectionController['handleAssistantMessage']>[0]) => {
      // The loop still emits partial assistant messages while draining an abort.
      // 中止の処理が完了するまで、ループからはアシスタントのメッセージの断片が届く。
      if (turnCancelledRef.current) return;
      streamBatcher.flush();
      let fullText = '';
      for (const block of message.content) {
        if (block.type === 'text') {
          fullText += block.text;
        }
      }

      if (fullText) {
        if (shouldProjectFinalAssistantText(textProjectionStateRef.current)) {
          addItem({ type: 'gemini', text: fullText });
        }
        setPendingHistoryItem(null);
      }
      setThought(null);
    },
    [addItem, setPendingHistoryItem, setThought, streamBatcher],
  );

  // 【補足】未確定の項目を確定履歴へ移す。skipEmptyAssistant 指定時は、空のテキスト項目は追加せず捨てる。
  const flushPendingToHistory = useCallback(
    (options?: { skipEmptyAssistant?: boolean }) => {
      streamBatcher.flush();
      const currentPending = pendingHistoryItemRef.current;
      if (!currentPending) {
        return;
      }
      if (
        options?.skipEmptyAssistant &&
        currentPending.type === 'gemini' &&
        !currentPending.text
      ) {
        setPendingHistoryItem(null);
        return;
      }
      addItem(currentPending);
      setPendingHistoryItem(null);
    },
    [addItem, pendingHistoryItemRef, setPendingHistoryItem, streamBatcher],
  );

  // 【補足】オーケストレーター（useLocalTuiSessionOrchestrator.ts）に渡す操作インターフェース。各メソッドの役割:
  //   - startTurn: ターン開始。前ターンの残りをすべてリセットする。
  //   - handleInputResolved: 入力がモデルへ送られるか（スラッシュコマンドだけで終わるか）確定したときに呼ぶ。
  //   - handleRequestStart: モデルへの 1 回の要求の開始（1 ターン内でツール実行のたびに複数回起きる）。
  //   - recordTurnEnd / finishTurn: ターンの結果を記録し、終了処理を行う。
  //   - cancelTurn: ユーザーによる取り消し。未完了ツールを取り消し表示にして確定する。
  //   - getStreamingState / getToolCalls / getAwaitingApprovalCalls: 現在状態の問い合わせ。
  // `({ modelTurnActive = false } = {})` は「引数オブジェクトを分割代入し、省略時は既定値」を表す書き方。
  const controller = useMemo<RuntimeProjectionController>(
    () => ({
      getSnapshot: () => snapshotRef.current,
      startTurn: ({ modelTurnActive = false } = {}) => {
        // Pending state is reset below, so buffered deltas from a dead
        // stream are dropped rather than applied.
        // 下で保留状態をリセットするので、終了したストリームに残る差分は適用せず捨てる。
        streamBatcher.discard();
        turnCancelledRef.current = false;
        accumulatedThinkingRef.current = '';
        resetAssistantTextProjection(textProjectionStateRef.current);
        setThought(null);
        setPendingHistoryItem(null);
        setToolCallsForDisplay([]);
        streamedToolUsesRef.current.clear();
        pendingTurnEndRef.current = null;
        modelJoinedTurnRef.current = modelTurnActive;
        setIsModelTurnActive(modelTurnActive);
        setIsResponding(true);
      },
      handleInputResolved: (shouldQuery) => {
        modelJoinedTurnRef.current = shouldQuery;
        setIsModelTurnActive(shouldQuery);
      },
      handleRequestStart: () => {
        streamBatcher.flush();
        modelJoinedTurnRef.current = true;
        // Keep model participation active for the entire agentic turn. A
        // provider request ends before its tools execute, but the model-owned
        // turn continues until finishTurn() or cancelTurn().
        // モデルが参加している状態は、エージェントが処理するターン全体にわたって保持する。
        // プロバイダーへの要求はツールの実行前に終了するが、モデルのターン自体は finishTurn() または cancelTurn() まで続く。
        setIsModelTurnActive(true);
        const prev = pendingHistoryItemRef.current;
        const isPrevEmpty = prev?.type === 'gemini' && !prev.text;
        if (prev && !isPrevEmpty) {
          addItem(prev);
        }
        // Reset accumulated thinking so a new model call doesn't
        // stack onto thinking text from the previous call in the
        // same turn (e.g. after compaction or tool-use iterations).
        // 同じターンでも、圧縮後やツール利用の繰り返しなどで次のモデル呼び出しが始まったら、前の呼び出しの思考テキストに追加しないよう蓄積内容をリセットする。
        accumulatedThinkingRef.current = '';
        resetAssistantTextProjection(textProjectionStateRef.current);
        setThought(null);
        setPendingHistoryItem({ type: 'gemini', text: '' });
        // Reset the throttle clock so the new request's first delta takes
        // the leading edge even when requests are < one window apart
        // (fast tool loops).
        // 速いツール呼び出しの繰り返しで前回から1周期もたっていなくても、新しい要求の最初の差分をすぐ適用できるよう、間引き用タイマーの基準時刻をリセットする。
        streamBatcher.discard();
      },
      handleStreamEvent,
      handleAssistantBlock,
      handleAssistantMessage,
      handleToolResultMessage,
      markToolResultsSubmitted: (toolUseIds: string[]) => {
        if (toolUseIds.length > 0) {
          markToolsAsSubmitted(toolUseIds);
        }
      },
      flushPendingToHistory,
      recordTurnEnd: (outcome) => {
        pendingTurnEndRef.current = outcome;
      },
      finishTurn: () => {
        // The orchestrator always runs flushPendingToHistory before
        // finishTurn, so anything still buffered here is intentionally
        // dropped instead of resurrecting a pending item post-turn.
        // オーケストレーターは finishTurn の前に必ず flushPendingToHistory を呼ぶ。
        // ここにまだ残る内容は意図して捨て、ターン後に保留項目を復活させない。
        streamBatcher.discard();
        if (!turnCancelledRef.current) {
          setLastTurnEnd(
            pendingTurnEndRef.current ??
              (modelJoinedTurnRef.current ? 'completed' : null),
          );
        }
        pendingTurnEndRef.current = null;
        setIsModelTurnActive(false);
        setIsResponding(false);
        setThought(null);
        setToolCallsForDisplay([]);
        accumulatedThinkingRef.current = '';
      },
      // 【補足】取り消し処理の手順:
      //   1. 二重実行を防ぐため turnCancelledRef を立てる（以後の遅延イベントは無視され、状態は強制的に Idle になる）。
      //   2. バッファ中の差分を反映し、未確定項目を確定させる。
      //   3. 未確定のツール呼び出しを取り消し表示に作り替えて 1 グループとして追加する。無ければ「Request cancelled.」を表示する。
      //   4. 応答中フラグや思考表示などをリセットする。
      cancelTurn: () => {
        if (turnCancelledRef.current) {
          return;
        }
        turnCancelledRef.current = true;
        pendingTurnEndRef.current = null;
        setLastTurnEnd('cancelled');
        streamBatcher.flush();
        const unpushedToolCalls = toolCalls.filter(
          (tc) => !pushedToolCallIdsRef.current.has(tc.request.callId),
        );
        const cancelledToolCalls = unpushedToolCalls.map(
          buildCancelledDisplayCall,
        );
        flushPendingToHistory();
        if (cancelledToolCalls.length > 0) {
          const stubActiveShellPtyId: number | undefined = undefined;
          addItem(
            mapTrackedToolCallsToDisplay(cancelledToolCalls, {
              ...getToolGroupBorderAppearance(
                { type: 'tool_group', tools: cancelledToolCalls },
                stubActiveShellPtyId,
                [],
              ),
              borderTop: true,
              borderBottom: true,
            }),
          );
        }
        setToolCallsForDisplay([]);
        if (cancelledToolCalls.length === 0) {
          addItem({ type: MessageType.INFO, text: 'Request cancelled.' });
        }
        setIsResponding(false);
        setIsModelTurnActive(false);
        setThought(null);
        accumulatedThinkingRef.current = '';
        streamBatcher.discard();
      },
      getStreamingState: () =>
        turnCancelledRef.current
          ? StreamingState.Idle
          : calculateStreamingState(isRespondingRef.current, toolCalls),
      getToolCalls: () => toolCalls,
      // 【補足】ユーザーの承認待ちツール呼び出しを返す。forcedAsk（強制確認）のものは別経路で扱うため除外する【推測】。
      getAwaitingApprovalCalls: () =>
        toolCalls.filter(
          (tc): tc is TrackedWaitingToolCall =>
            tc.status === 'awaiting_approval' && !tc.request.forcedAsk,
        ),
      cancelAllToolCalls,
    }),
    [
      addItem,
      cancelAllToolCalls,
      flushPendingToHistory,
      handleAssistantBlock,
      handleAssistantMessage,
      handleToolResultMessage,
      handleStreamEvent,
      isRespondingRef,
      markToolsAsSubmitted,
      pendingHistoryItemRef,
      pushedToolCallIdsRef,
      setIsResponding,
      setIsModelTurnActive,
      setPendingHistoryItem,
      setThought,
      setToolCallsForDisplay,
      streamBatcher,
      toolCalls,
    ],
  );

  return {
    controller,
    ...snapshot,
  };
}

// 【補足】フック（hooks 設定のスクリプト）などが出した補足情報を "hook=<出所> event=<イベント> 本文" の 1 行に整形する。
// 呼び出し元: packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts。
function formatSupplementarySystemContent(item: HistoryItemInfo): string {
  const segments = [];
  if (item.source) {
    segments.push(`hook=${item.source}`);
  }
  if (item.secondaryText) {
    segments.push(`event=${item.secondaryText}`);
  }
  segments.push(item.text);
  return segments.join(' ');
}

export { formatSupplementarySystemContent };
