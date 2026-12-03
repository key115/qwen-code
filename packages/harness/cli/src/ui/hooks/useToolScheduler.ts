/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type Config,
  type ToolCall,
  type CompletedToolCall,
  ROOT_TOOL_CALL_SCOPE_ID,
  type EditorType,
  type ToolCallSnapshot,
  CoreToolCallStatus,
  type SubagentActivityItem,
} from '@qwen-code/core';
import { useCallback, useMemo, useState, useEffect, useRef } from 'react';

// 【補足】このファイルの役割: LLM が要求したツール呼び出し（ファイル読み取り、シェル実行など）の状態を、
// TUI（端末 UI）に表示できる形で保持するフック。名前は useToolScheduler だが、現在は自分でツールを
// スケジュール・実行するわけではなく、core 側の各エージェントの実行器（tool-executor/state-manager.ts の
// ToolCallStateManager）が発行する「ツール呼び出しのスナップショット」を購読して UI 用の状態に変換するだけ。
// 呼び出し元: ui/hooks/useRuntimeProjection.ts（ここで得た toolCalls からストリーミング状態の計算や履歴への反映を行う）。
// 戻り値は 6 要素のタプル: [ツール一覧, 送信済みマーク関数, 一覧の更新関数, 全キャンセル関数, 最後の出力時刻, 退役関数]。

// 【補足】戻り値として返す関数の型。
// - MarkToolsAsSubmittedFn: ツールの結果を LLM に送信済みとして印を付ける。
// - CancelAllFn: 現在のツールをすべてキャンセル扱いにする。
// - RetireToolCallsFn: 履歴に確定済みのツールを、この一時表示用の状態から外す（退役させる）。
export type MarkToolsAsSubmittedFn = (callIds: string[]) => void;
export type CancelAllFn = (signal: AbortSignal) => void;
export type RetireToolCallsFn = (callIds: readonly string[]) => void;

// 【補足】退役済み callId を覚えておく上限。無制限に溜めるとメモリを消費し続けるため、古いものから捨てる（LRU 方式）。
const MAX_RETIRED_TOOL_CALL_IDS = 512;

/**
 * The shape expected by the TUI projection layer.
 * It matches the Core ToolCall structure + the UI metadata flag.
 */
// TUI の表示変換層が受け取る形。
// コアの ToolCall に UI のメタデータのフラグを加えた構造に対応する。
// 【補足】`A & B` は交差型（intersection type）で、A と B の両方のプロパティを持つ型。
// Java でいえばクラスを継承してフィールドを足すのに近い。responseSubmittedToAssistant は
// 「このツールの結果を LLM へ送信済みか」、subagentHistory はサブエージェントの活動記録。
export type TrackedToolCall = ToolCall & {
  responseSubmittedToAssistant?: boolean;
  subagentHistory?: SubagentActivityItem[];
};

// Narrowed types for specific statuses
// 各状態に絞り込んだ型。
// 【補足】Extract<T, U> は、ユニオン型 T のうち U に代入できるものだけを取り出す組み込みの型。
// ToolCall は status ごとに形が異なるユニオン型なので、例えば status が 'awaiting_approval' のものだけの型を作れる。
export type TrackedWaitingToolCall = Extract<
  TrackedToolCall,
  { status: 'awaiting_approval' }
>;
export type TrackedCompletedToolCall = Extract<
  TrackedToolCall,
  { status: 'success' | 'error' }
>;
export type TrackedCancelledToolCall = Extract<
  TrackedToolCall,
  { status: 'cancelled' }
>;

/**
 * Projects tool-call snapshots published by the per-agent executors.
 */
// エージェント別の実行器が発行するツール呼び出しのスナップショットを UI 用に変換する。
// 【補足】_onComplete と _getPreferredEditor は先頭に _ が付いており、現在は使われていない引数
// （以前の実装との呼び出し互換のために残っている）。
export function useToolScheduler(
  _onComplete: (tools: CompletedToolCall[]) => Promise<void>,
  config: Config,
  _getPreferredEditor: () => EditorType | undefined,
): [
  TrackedToolCall[],
  MarkToolsAsSubmittedFn,
  React.Dispatch<React.SetStateAction<TrackedToolCall[]>>,
  CancelAllFn,
  number,
  RetireToolCallsFn,
] {
  // State stores tool calls organized by their originating toolCallScopeId
  // 呼び出し元の toolCallScopeId ごとにツール呼び出しをまとめて状態に保持する。
  const [toolCallsMap, setToolCallsMap] = useState<
    Record<string, TrackedToolCall[]>
  >({});
  // 【補足】toolCallsMap の例: { root: [ツールA, ツールB], 'subagent-123': [ツールC] }。
  // ルート（メインのエージェント）とサブエージェントごとにツール呼び出しを分けて持つ。
  // lastToolOutputTime はツールが実行中の更新を最後に受け取った時刻で、スピナー表示などに使われる。
  const [lastToolOutputTime, setLastToolOutputTime] = useState<number>(0);

  // 【補足】描画に直接使わない記録は ref で保持する。
  // - cancelledCallIdsRef: cancelAll() でキャンセル扱いにした callId（遅れて届く更新を無視するため）。
  // - retiredCallIdsRef: 履歴へ確定させて表示から外した callId（再び表示されないようにするため）。
  // - latestToolCallsRef: 最新のツール一覧（cancelAll から参照する）。
  const cancelledCallIdsRef = useRef<Set<string>>(new Set());
  const retiredCallIdsRef = useRef<Set<string>>(new Set());
  const latestToolCallsRef = useRef<TrackedToolCall[]>([]);

  const toolCallSnapshots = config.toolCallSnapshots;

  const internalAdaptToolCalls = useCallback(
    (coreCalls: ToolCall[], prevTracked: TrackedToolCall[]) =>
      adaptToolCalls(coreCalls, prevTracked),
    [],
  );

  // 【補足】スナップショットの購読。core の実行器がツールの状態を変えるたびに handler が呼ばれ、
  // event.toolCalls（そのスコープの全ツール呼び出しの現状）と event.toolCallScopeId（どのエージェントか）が届く。
  // subscribeToolCallSnapshots は購読解除関数を返すので、それを useEffect のクリーンアップとしてそのまま返している。
  useEffect(() => {
    const handler = (event: ToolCallSnapshot) => {
      const isRoot = event.toolCallScopeId === ROOT_TOOL_CALL_SCOPE_ID;
      const visibleToolCalls = event.toolCalls.filter(
        (call) => !retiredCallIdsRef.current.has(call.request.callId),
      );

      // 【補足】退役済みを除いた結果が空なら何もしない。下の英語コメントが説明している「clearBatch() による空更新の読み飛ばし」は、
      // 実際にはこの return が担っている。
      if (visibleToolCalls.length === 0) {
        return;
      }

      // Skip empty updates from Scheduler's clearBatch() in the finally block of
      // _startBatch(). These would wipe toolCallsMap before the consumer's
      // push-completed-tools useEffect can fire, causing tools to flash and
      // disappear. The schedule() function already clears state at the start of
      // each new batch via setToolCallsMap({}), so these are redundant for the UI.
      //
      // TODO(useToolScheduler): build tool state from explicit query lifecycle
      // events so empty scheduler updates can be processed without dropping UI
      // state.
      // After cancelAll(), discard late updates for the cancelled batch.
      // The UI already wrote a synthetic cancelled history item in cancelTurn();
      // accepting later success/progress updates would show the cancelled tools
      // again as running or completed.
      // _startBatch() の finally で clearBatch() が発行する空更新を読み飛ばす。
      // 受け入れると完了済みツールを追加する利用側の useEffect より先に toolCallsMap が消え、ツールが一瞬だけ表示されて消える。
      // 新規バッチの開始時には schedule() がすでに状態を空にするため UI には不要。
      // 今後は明示的な問い合わせライフサイクルのイベントから状態を組み立て、空更新でも表示を失わないようにする。
      // cancelAll() 後はキャンセル済みバッチの遅れて届く更新も破棄する。
      // cancelTurn() がすでにキャンセルを表す履歴を記録しており、後から進行や成功を受け取ると実行中や完了として再表示されるため。
      // 【注意: 実装との差異】コメント中の schedule() や _startBatch() は、このフックにも core の tool-executor にも
      // 現在は存在しない（以前の実装の名残）。core 側では ToolCallStateManager.clearBatch() が空のスナップショットを発行し得る。
      if (cancelledCallIdsRef.current.size > 0) {
        const eventCallIds = visibleToolCalls.map((tc) => tc.request.callId);
        const isCancelledBatchUpdate =
          eventCallIds.length > 0 &&
          eventCallIds.every((callId) =>
            cancelledCallIdsRef.current.has(callId),
          );
        if (isCancelledBatchUpdate) {
          return;
        }
      }

      // Update output timer for UI spinners (Side Effect)
      // UI のスピナー用に出力タイマーを更新する副作用。
      const hasExecuting = visibleToolCalls.some(
        (tc) => tc.status === CoreToolCallStatus.Executing,
      );

      if (hasExecuting) {
        setLastToolOutputTime(Date.now());
      }

      // 【補足】setState に関数を渡す形（updater 関数）。prev には直前の最新状態が入るので、
      // 連続した更新が重なっても取りこぼさない。
      setToolCallsMap((prev) => {
        const prevCalls = prev[event.toolCallScopeId] ?? [];
        const prevCallIds = new Set(prevCalls.map((tc) => tc.request.callId));

        // For non-root schedulers, we only show tool calls that:
        // 1. Are currently awaiting approval.
        // 2. Were previously shown (e.g., they are now executing or completed).
        // This prevents "thinking" tools (reads/searches) from flickering in the UI
        // unless they specifically required user interaction.
        // ルート以外のスケジューラーでは、現在承認待ちのツールと、以前表示していて現在は実行中または完了したツールだけを表示する。
        // 読み取りや検索などの思考中のツールは、明示的なユーザー操作が必要な場合だけ表示し、画面のちらつきを抑える。
        const filteredToolCalls = isRoot
          ? visibleToolCalls
          : visibleToolCalls.filter(
              (tc) =>
                tc.status === CoreToolCallStatus.AwaitingApproval ||
                prevCallIds.has(tc.request.callId),
            );

        // If this is a subagent and we have no tools to show and weren't showing any,
        // we can skip the update entirely to avoid unnecessary re-renders.
        // サブエージェントから表示するツールがなく、直前にも何も表示していなかった場合は、不要な再描画を避けるため更新全体を省ける。
        if (
          !isRoot &&
          filteredToolCalls.length === 0 &&
          prevCalls.length === 0
        ) {
          return prev;
        }

        const adapted = internalAdaptToolCalls(filteredToolCalls, prevCalls);

        return {
          ...prev,
          [event.toolCallScopeId]: adapted,
        };
      });
    };

    return toolCallSnapshots.subscribeToolCallSnapshots(handler);
  }, [toolCallSnapshots, internalAdaptToolCalls]);

  // 【補足】現在表示中のツールの callId をすべて「キャンセル済み」として記録する。
  // setToolCallsMap((previous) => previous) は状態を変えないので、実質的に再描画も起こさない。
  // 表示上のキャンセル処理は呼び出し側（useRuntimeProjection.ts の cancelTurn など）が行い、
  // ここでは「以後届くキャンセル済みバッチの更新を無視する」ための記録だけを行う。
  const cancelAll: CancelAllFn = useCallback(
    (_signal) => {
      const activeCallIds = latestToolCallsRef.current.map(
        (tc) => tc.request.callId,
      );
      cancelledCallIdsRef.current = new Set(activeCallIds);
      setToolCallsMap((previous) => previous);
    },
    [],
  );

  // 【補足】履歴に確定させたツール呼び出しを、この一時的な表示状態から取り除く。
  // 呼び出し元: useRuntimeProjection.ts（ツールの結果を履歴項目として書き込んだ後）。
  // JavaScript の Set は挿入順を保持するため、「一度消して入れ直す」と末尾（最新）に移動する。
  // 上限を超えたら values().next().value（先頭＝最も古いもの）を削除する。
  const retireToolCalls: RetireToolCallsFn = useCallback((callIds) => {
    if (callIds.length === 0) return;

    for (const callId of callIds) {
      // 删除后重新插入，把 callId 移到 Set 末尾作为最近使用项。
      // 一度削除してから入れ直し、callId を Set の末尾（最近使った項目）へ移す。
      retiredCallIdsRef.current.delete(callId);
      retiredCallIdsRef.current.add(callId);
      if (retiredCallIdsRef.current.size > MAX_RETIRED_TOOL_CALL_IDS) {
        const oldestCallId = retiredCallIdsRef.current.values().next().value;
        if (oldestCallId !== undefined) {
          retiredCallIdsRef.current.delete(oldestCallId);
        }
      }
    }

    const retired = new Set(callIds);
    setToolCallsMap((previous) => {
      const next: Record<string, TrackedToolCall[]> = {};
      for (const [toolCallScopeId, calls] of Object.entries(previous)) {
        const retained = calls.filter(
          (call) => !retired.has(call.request.callId),
        );
        if (retained.length > 0) next[toolCallScopeId] = retained;
      }
      return next;
    });
  }, []);

  // 【補足】指定した callId のツールに「結果を LLM へ送信済み」の印を付ける。
  // 呼び出し元: useRuntimeProjection.ts（ツール結果を次のリクエストとしてモデルへ送った後）。
  // これにより同じツール結果を二重に送信しないようにする。
  const markToolsAsSubmitted: MarkToolsAsSubmittedFn = useCallback(
    (callIdsToMark: string[]) => {
      setToolCallsMap((prevMap) => {
        const nextMap = { ...prevMap };
        for (const [sid, calls] of Object.entries(nextMap)) {
          nextMap[sid] = calls.map((tc) =>
            callIdsToMark.includes(tc.request.callId)
              ? { ...tc, responseSubmittedToAssistant: true }
              : tc,
          );
        }
        return nextMap;
      });
    },
    [],
  );

  // Flatten the map for the UI components that expect a single list of tools.
  // ツールを単一の一覧で受け取る UI のため、対応表を平坦化する。
  const toolCalls = useMemo(
    () => Object.values(toolCallsMap).flat(),
    [toolCallsMap],
  );
  // 【補足】描画のたびに最新の一覧を ref に記録し、cancelAll などのコールバックから参照できるようにする。
  latestToolCallsRef.current = toolCalls;

  // Provide a setter that maintains compatibility with legacy [].
  // 従来の空配列による指定との互換性を維持する更新関数を提供する。
  const setToolCallsForDisplay = useCallback(
    (action: React.SetStateAction<TrackedToolCall[]>) => {
      setToolCallsMap((prev) => {
        const currentFlattened = Object.values(prev).flat();
        const nextFlattened =
          typeof action === 'function' ? action(currentFlattened) : action;

        if (nextFlattened.length === 0) {
          return {};
        }

        // Re-group by toolCallScopeId to preserve multi-scheduler state
        // 複数のスケジューラーの状態を保つため、toolCallScopeId ごとにまとめ直す。
        const nextMap: Record<string, TrackedToolCall[]> = {};
        for (const call of nextFlattened) {
          // All tool calls should have a toolCallScopeId from the core.
          // Default to ROOT_TOOL_CALL_SCOPE_ID as a safeguard.
          // すべてのツール呼び出しにはコアから toolCallScopeId が付くはずだが、欠けていれば予備として ROOT_TOOL_CALL_SCOPE_ID を使う。
          const sid = call.toolCallScopeId ?? ROOT_TOOL_CALL_SCOPE_ID;
          if (!nextMap[sid]) {
            nextMap[sid] = [];
          }
          nextMap[sid].push(call);
        }
        return nextMap;
      });
    },
    [],
  );

  return [
    toolCalls,
    markToolsAsSubmitted,
    setToolCallsForDisplay,
    cancelAll,
    lastToolOutputTime,
    retireToolCalls,
  ];
}

/**
 * ADAPTER: Merges UI metadata (submitted flag).
 */
// UI のメタデータ（送信済みフラグ）を結合するアダプター。
// 【補足】core から届いたツール呼び出しに、前回の状態から responseSubmittedToAssistant（送信済みフラグ）を引き継ぐ。
// core のスナップショットには UI 独自のフラグが含まれないため、callId をキーに前回の値を探して付け直す。
function adaptToolCalls(
  coreCalls: ToolCall[],
  prevTracked: TrackedToolCall[],
): TrackedToolCall[] {
  const prevMap = new Map(prevTracked.map((t) => [t.request.callId, t]));

  return coreCalls.map((coreCall): TrackedToolCall => {
    const prev = prevMap.get(coreCall.request.callId);
    const responseSubmittedToAssistant =
      prev?.responseSubmittedToAssistant ?? false;
    return {
      ...coreCall,
      responseSubmittedToAssistant,
    } as TrackedToolCall;
  });
}
