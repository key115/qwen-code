/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import {
  DEFERRED_TOOL_CALL_REFUSAL_PREFIX,
  DEFERRED_TOOL_CALL_CANCELLATION_PREFIX,
} from '@qwen-code/qwen-code-core/tools/tool-call.js';
import type {
  Config,
  ToolCallRequestInfo,
  ExecutingToolCall,
  ScheduledToolCall,
  ValidatingToolCall,
  WaitingToolCall,
  CompletedToolCall,
  CancelledToolCall,
  OutputUpdateHandler,
  Status as CoreStatus,
  EditorType,
} from '@qwen-code/qwen-code-core';
import {
  compactToolResultDisplayForHistory,
  convertToFunctionErrorResponse,
  createDebugLogger,
  getToolResponseDisplayText,
  isAnyAutoMemPath,
  isShellProgressData,
  ToolErrorType,
} from '@qwen-code/qwen-code-core';
import type { ResolvedGeneratorForModel } from '@qwen-code/qwen-code-core/core/baseLlmClient.js';
import type { ProjectMemoryOwner } from '@qwen-code/qwen-code-core/memory/paths.js';
import * as path from 'node:path';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  HistoryItemToolGroup,
  IndividualToolCallDisplay,
} from '../types.js';
import { ToolCallStatus } from '../types.js';
import { isCollapsibleTool } from '../utils/tool-group-summary.js';
import { collectInlineImages } from '../utils/inline-image-parts.js';

import {
  InteractiveModToolScheduler,
  type InteractiveCompletedToolCall,
  type InteractiveToolCall,
  type InteractivePendingToolCall,
} from '../../services/interactive-mod-tool-scheduler.js';

import {
  captureHookExecutionOwner,
  runWithHookExecutionOwner,
} from '@qwen-code/qwen-code-core/hooks/hook-execution-context.js';
import { getInteractiveModSession } from '../../services/interactive-mod-session.js';

// 【補足】このファイルの役割: LLM が要求したツール呼び出し（Tool Calling）を実行する
// スケジューラーを React（Ink の TUI）から使うためのフック useReactToolScheduler と、
// ツール呼び出しの状態を履歴表示用の HistoryItemToolGroup に変換する mapToDisplay を提供する。
// - 呼び出し元: packages/cli/src/ui/hooks/use-llm-stream.ts（LLM ストリーム処理の中心フック。
//   モデル応答中の functionCall を schedule() に渡し、完了したら onComplete で結果をモデルへ返す）。
//   mapToDisplay は use-llm-stream.ts と packages/cli/src/ui/opentui/live-session.ts からも使われる。
// - 実際の実行・承認待ち・キャンセル処理は core の CoreToolScheduler
//   （packages/core/src/core/coreToolScheduler.ts）が行い、CLI 側の
//   packages/cli/src/services/interactive-mod-tool-scheduler.ts（InteractiveModToolScheduler）が
//   それをラップしている。このフックはその状態変化を React の state（toolCallsForDisplay）に写す。
// - ツール呼び出しの状態遷移（core の Status）:
//   validating → scheduled → (awaiting_approval) → executing → success / error / cancelled
// - 戻り値はタプル [表示用ツール呼び出し一覧, schedule 関数, 送信済みマーク関数]。

const debugLogger = createDebugLogger('REACT_TOOL_SCHEDULER');

// 【補足】ツール呼び出しを実行キューに積む関数の型。
// - request: 1 件または複数件（同一バッチ）のツール呼び出し要求
// - signal: ユーザーの中断（Esc 等）を伝える中断シグナル（AbortSignal）
// - modelOverride: 末尾が '\0' の場合は「ターン全体用モデル」の指定で、そのモデルを解決してから
//   実行する（下の schedule 実装を参照）。use-llm-stream.ts の modelOverrideRef と同じ印。
export type ScheduleFn = (
  request: ToolCallRequestInfo | ToolCallRequestInfo[],
  signal: AbortSignal,
  modelOverride?: string,
  /**
   * Receives this batch's completed calls in place of the hook's
   * `onComplete`, for a caller that awaits the batch.
   *
   * 日本語
   * バッチを await する呼び出し側のために、フックの `onComplete` の代わりに
   * このバッチの完了したツール呼び出しを受け取る。
   */
  onBatchComplete?: (tools: InteractiveToolCall[]) => Promise<void>,
  /** Fires when the kernel stops waiting for this cancelled batch. （カーネルがこのキャンセル済みバッチを待つのをやめたときに発火する。） */
  abandoned?: AbortSignal,
) => void;
export type MarkToolsAsSubmittedFn = (callIds: string[]) => void;

// 【補足】core のツール呼び出し状態型に、UI 側だけの情報 responseSubmittedToLlm
// （結果をすでに LLM に送ったか）を `&`（交差型 intersection）で付け足した型群。
// Java でいえば既存クラスを継承してフィールドを足すのに近いが、TypeScript では型の合成で表す。
export type TrackedScheduledToolCall = ScheduledToolCall & {
  responseSubmittedToLlm?: boolean;
};
export type TrackedValidatingToolCall = ValidatingToolCall & {
  responseSubmittedToLlm?: boolean;
};
export type TrackedWaitingToolCall = WaitingToolCall & {
  responseSubmittedToLlm?: boolean;
};
/**
 * NOTE on inherited fields: `pid?` and `promoteAbortController?` come
 * from the core `ExecutingToolCall` type via the `&` intersection —
 * we do NOT redeclare them here. `promoteAbortController` is set by
 * `coreToolScheduler` when the shell tool's
 * `setPromoteAbortControllerCallback` fires, and is read by the
 * Ctrl+B keybind handler in `AppContainer.handleGlobalKeypress`.
 * Aborting with reason `{ kind: 'background' }` triggers the
 * `ShellExecutionService` promote handoff; `shell.ts` then registers
 * a `BackgroundShellEntry` and the child keeps running. The optional
 * `shellId` field on the abort reason is generated downstream by
 * `handlePromotedForeground` — callers leave it unset.
 *
 * The compile-time assertions below pin the inheritance: if a future
 * core change renames or removes `pid` / `promoteAbortController` from
 * `ExecutingToolCall`, these assertions break the React-side build
 * (loud + local) instead of silently breaking the Ctrl+B handler at
 * runtime. Cheaper than re-declaring the fields here (which the
 * earlier review flagged as redundant noise on top of the
 * intersection).
 *
 * 日本語
 * 継承されるフィールドについての注意: `pid?` と `promoteAbortController?` は `&` の交差型を
 * 通じて core の `ExecutingToolCall` 型から来ており、ここでは再宣言しない。
 * `promoteAbortController` は、シェルツールの `setPromoteAbortControllerCallback` が発火したときに
 * `coreToolScheduler` が設定し、`AppContainer.handleGlobalKeypress` の Ctrl+B キー割り当ての
 * ハンドラーが読む。理由 `{ kind: 'background' }` で中断すると `ShellExecutionService` の
 * 昇格（promote）の引き渡しが起こり、`shell.ts` が `BackgroundShellEntry` を登録して子プロセスは
 * 実行を続ける。中断理由の任意フィールド `shellId` は下流の `handlePromotedForeground` が
 * 生成する — 呼び出し側は設定しない。
 *
 * 下のコンパイル時アサーションがこの継承を固定する: 将来 core の変更で `ExecutingToolCall` から
 * `pid` / `promoteAbortController` が改名・削除された場合、実行時に Ctrl+B ハンドラーが黙って
 * 壊れるのではなく、これらのアサーションが React 側のビルドを壊す（目立ち、かつ局所的）。
 * ここでフィールドを再宣言する（以前のレビューで交差型に上乗せした冗長なノイズと指摘された）
 * より安上がりである。
 *
 * 【補足】仕組み: 条件型 `'pid' extends keyof ExecutingToolCall ? true : never` は、
 * フィールドがあれば true 型、なければ never 型になる。never 型の変数に true を代入すると
 * コンパイルエラーになるので、フィールド消失を型チェックで検出できる。
 */
type _AssertExecutingHasPid = 'pid' extends keyof ExecutingToolCall
  ? true
  : never;
type _AssertExecutingHasPromoteAc =
  'promoteAbortController' extends keyof ExecutingToolCall ? true : never;
// Construct so the type-only assertion above isn't dead code.
// 上の型だけのアサーションが使われないコードにならないよう、値を構築する。
// 【補足】`void 式` は値を捨てる演算子で、未使用変数の lint 警告を避けるために使っている。
const _ASSERT_INHERITED_FIELDS_PRESENT: _AssertExecutingHasPid &
  _AssertExecutingHasPromoteAc = true;
void _ASSERT_INHERITED_FIELDS_PRESENT;

export type TrackedExecutingToolCall = ExecutingToolCall & {
  responseSubmittedToLlm?: boolean;
};
export type TrackedCompletedToolCall = InteractiveCompletedToolCall & {
  nativeAttemptsObserved?: boolean;
  responseSubmittedToLlm?: boolean;
};
export type TrackedCancelledToolCall = CancelledToolCall & {
  nativeAttemptsObserved?: boolean;
  responseSubmittedToLlm?: boolean;
};

// 【補足】UI が扱うツール呼び出しの全状態のユニオン型。`status` フィールドで判別でき、
// switch (tc.status) で各状態の型に絞り込める（判別共用体）。
export type TrackedToolCall =
  | (InteractivePendingToolCall & { responseSubmittedToLlm?: boolean })
  | TrackedScheduledToolCall
  | TrackedValidatingToolCall
  | TrackedWaitingToolCall
  | TrackedExecutingToolCall
  | TrackedCompletedToolCall
  | TrackedCancelledToolCall;

// 【補足】引数:
// - onComplete: バッチ内の全ツールが終わったときに呼ばれる（use-llm-stream.ts で結果を LLM に返す）
// - config: core の設定。スケジューラーの生成とモデル解決に使う
// - getPreferredEditor / onEditorClose: 編集内容を外部エディターで修正する承認フロー用
// - onToolResultFullTurnModel: ツール結果に応じてターン全体のモデルを切り替えてよいか判定する
// - onNativeAttempt: ツールのミドルウェア（Mod）経由で実行する際、core で実際にツールを実行した
//   各試行（native attempt）の完了を通知する（use-llm-stream.ts は observeInteractiveModTool を渡す）
export function useReactToolScheduler(
  onComplete: (tools: InteractiveToolCall[]) => Promise<void>,
  config: Config,
  getPreferredEditor: () => EditorType | undefined,
  onEditorClose: () => void,
  onToolResultFullTurnModel?: (model: string) => boolean,
  onNativeAttempt?: (call: CompletedToolCall) => Promise<void>,
): [TrackedToolCall[], ScheduleFn, MarkToolsAsSubmittedFn] {
  const [toolCallsForDisplay, setToolCallsForDisplay] = useState<
    TrackedToolCall[]
  >([]);

  // useLlmStream passes inline callbacks, so identities change every render.
  // Recreating CoreToolScheduler then would drop an in-flight batch's queue
  // and let a later schedule() run in parallel on a fresh idle instance.
  // useLlmStream はインラインのコールバックを渡すので、レンダリングのたびに参照が変わる。
  // そのたびに CoreToolScheduler を作り直すと、実行中バッチのキューが失われ、後の schedule() が
  // 新しい待機中インスタンス上で並行して走ってしまう。
  // 【補足】そこでコールバックは ref に入れ、スケジューラー（useMemo）の依存から外している。
  // useLayoutEffect で毎回最新の関数を ref に書き戻す（「最新 ref」パターン）。
  const onCompleteRef = useRef(onComplete);
  const onNativeAttemptRef = useRef(onNativeAttempt);
  const getPreferredEditorRef = useRef(getPreferredEditor);
  const onEditorCloseRef = useRef(onEditorClose);
  const onToolResultFullTurnModelRef = useRef(onToolResultFullTurnModel);

  useLayoutEffect(() => {
    onCompleteRef.current = onComplete;
    onNativeAttemptRef.current = onNativeAttempt;
    getPreferredEditorRef.current = getPreferredEditor;
    onEditorCloseRef.current = onEditorClose;
    onToolResultFullTurnModelRef.current = onToolResultFullTurnModel;
  }, [
    onComplete,
    onNativeAttempt,
    getPreferredEditor,
    onEditorClose,
    onToolResultFullTurnModel,
  ]);

  const outputUpdateHandler: OutputUpdateHandler = useCallback(
    (toolCallId, outputChunk) => {
      // Shell liveness heartbeats are for headless consumers; the TUI
      // already shows a spinner and must not replace accumulated live
      // output with a stats object.
      // シェルの生存確認ハートビートはヘッドレス（非対話）の利用者向けである。TUI はすでに
      // スピナーを表示しており、蓄積したライブ出力を統計オブジェクトで置き換えてはならない。
      // 【補足】それ以外の出力チャンクは履歴向けに圧縮し、実行中の該当ツールの liveOutput に入れる
      // （ストリーミング表示）。
      if (isShellProgressData(outputChunk)) {
        return;
      }
      const compactOutput = compactToolResultDisplayForHistory(outputChunk);
      setToolCallsForDisplay((prevCalls) =>
        prevCalls.map((tc) => {
          if (tc.request.callId === toolCallId && tc.status === 'executing') {
            const executingTc = tc as TrackedExecutingToolCall;
            return { ...executingTc, liveOutput: compactOutput };
          }
          return tc;
        }),
      );
    },
    [],
  );

  // The batches whose caller takes their completion, by call id.
  // 呼び出し側が完了を自分で受け取るバッチ（call id ごと）。
  // 【補足】schedule() に onBatchComplete が渡されたバッチは、callId → そのコールバック として登録する。
  // 全ツール完了時、該当バッチのコールバックがあればそれを、なければフックの onComplete を呼ぶ。
  const batchCompletionsRef = useRef(
    new Map<string, (tools: InteractiveToolCall[]) => Promise<void>>(),
  );
  const allToolCallsCompleteHandler = useCallback(
    async (completedToolCalls: InteractiveToolCall[]) => {
      const completions = batchCompletionsRef.current;
      const onBatchComplete = completedToolCalls
        .map(({ request }) => completions.get(request.callId))
        .find((completion) => completion !== undefined);
      for (const { request } of completedToolCalls) {
        if (completions.get(request.callId) === onBatchComplete) {
          completions.delete(request.callId);
        }
      }
      await (onBatchComplete ?? onCompleteRef.current)(completedToolCalls);
    },
    [],
  );

  const toolCallsUpdateHandler = useCallback(
    (updatedCoreToolCalls: InteractiveToolCall[]) => {
      setToolCallsForDisplay((prevTrackedCalls) =>
        updatedCoreToolCalls.map((coreTc) => {
          const existingTrackedCall = prevTrackedCalls.find(
            (ptc) => ptc.request.callId === coreTc.request.callId,
          );
          // Start with the new core state, then layer on the existing UI state
          // to ensure UI-only properties like pid are preserved.
          // 新しい core の状態を土台にし、その上に既存の UI 状態を重ねて、pid のような
          // UI 専用のプロパティが保たれるようにする。
          const responseSubmittedToLlm =
            existingTrackedCall?.responseSubmittedToLlm ?? false;

          if (coreTc.status === 'executing') {
            // `...coreTc` already spreads `pid` and
            // `promoteAbortController` from the core `ExecutingToolCall`
            // — no need to re-project. `liveOutput` is the only React-
            // side state we need to carry over from the previous tracked
            // version of this call.
            // `...coreTc` が core の `ExecutingToolCall` から `pid` と `promoteAbortController` を
            // すでに展開している — 再度写す必要はない。この呼び出しの前回の追跡版から引き継ぐ
            // 必要がある React 側の状態は `liveOutput` だけである。
            return {
              ...coreTc,
              responseSubmittedToLlm,
              liveOutput: (existingTrackedCall as TrackedExecutingToolCall)
                ?.liveOutput,
            };
          }

          // For non-executing statuses, explicitly clear liveOutput so
          // it doesn't leak across an executing → completed transition.
          // `pid` / `promoteAbortController` are also explicitly set to
          // `undefined` here as defense-in-depth: today they're not on
          // `coreTc` for non-executing statuses so `...coreTc` doesn't
          // carry them, but if a future core change adds either field
          // to a non-executing status type the explicit clearing
          // prevents stale executing-state leakage into the React tree
          // (which would surface as a stuck PID display or a Ctrl+B
          // handler that incorrectly matches a no-longer-executing
          // tool call).
          // 実行中以外の状態では、executing → completed の遷移をまたいで漏れないよう liveOutput を
          // 明示的に消す。`pid` / `promoteAbortController` も多重防御としてここで明示的に `undefined`
          // にしている: 現状これらは実行中以外の状態の `coreTc` には無いので `...coreTc` では運ばれないが、
          // 将来 core の変更で実行中以外の状態型にどちらかが追加されても、明示的な消去により実行中の
          // 古い状態が React ツリーに漏れるのを防げる（漏れると PID 表示が残り続けたり、もう実行中でない
          // ツール呼び出しに Ctrl+B ハンドラーが誤って一致したりする）。
          return {
            ...coreTc,
            responseSubmittedToLlm,
            liveOutput: undefined,
            pid: undefined,
            promoteAbortController: undefined,
          };
        }),
      );
    },
    [setToolCallsForDisplay],
  );

  // 【補足】指定 callId とその子（parentCallId が一致するネストしたツール呼び出し）を表示から消す。
  // 放棄されたバッチやネストしたツールの後始末に使う。
  const clearToolCallDisplay = useCallback((callIds: ReadonlySet<string>) => {
    setToolCallsForDisplay((calls) =>
      calls.filter(
        ({ request }) =>
          !callIds.has(request.callId) &&
          (request.parentCallId === undefined ||
            !callIds.has(request.parentCallId)),
      ),
    );
  }, []);

  // 【補足】スケジューラー本体。依存配列の値（config と安定した useCallback 群）が変わらない限り
  // 同じインスタンスを使い続ける。waitForNestedToolSettlement は統一エージェントループと
  // イベントバス方式のループが両方有効なとき、ネストしたツール（code mode のツールから呼ばれる
  // 入れ子のツール呼び出し。core の coreToolScheduler.ts の pendingNestedTools）の決着を待つ設定。
  const scheduler = useMemo(
    () =>
      new InteractiveModToolScheduler({
        config,
        waitForNestedToolSettlement:
          config.isUnifiedAgentLoopEnabled?.('ink') === true &&
          config.isEventBusAgentLoopEnabled?.('ink') === true,
        onNativeAttempt: (call) =>
          onNativeAttemptRef.current?.(call) ?? Promise.resolve(),
        outputUpdateHandler,
        onAllToolCallsComplete: allToolCallsCompleteHandler,
        onToolCallsUpdate: toolCallsUpdateHandler,
        onNestedToolsAbandoned: clearToolCallDisplay,
        getPreferredEditor: () => getPreferredEditorRef.current(),
        onEditorClose: () => onEditorCloseRef.current(),
        // Always wrap: Core treats a missing callback as false, and a later
        // render may introduce onToolResultFullTurnModel on the same instance.
        // 常にラップする: core はコールバックが無いと false として扱うが、後のレンダリングで
        // 同じインスタンスに onToolResultFullTurnModel が導入される可能性がある。
        onToolResultFullTurnModel: (model: string) =>
          onToolResultFullTurnModelRef.current?.(model) ?? false,
      }),
    [
      config,
      outputUpdateHandler,
      allToolCallsCompleteHandler,
      toolCallsUpdateHandler,
      clearToolCallDisplay,
    ],
  );

  // 【補足】ツール呼び出しの登録処理。手順:
  // 1. フック実行の所有者（owner）を捕捉し、セッション単位の中断シグナルがあれば
  //    AbortSignal.any で呼び出し元の signal と合成する（どちらかが中断されれば中断）。
  // 2. onBatchComplete があれば callId ごとに登録する。
  // 3. modelOverride が '\0' で終わらない通常ケース: そのまま scheduler.schedule() を呼ぶ。
  //    キュー内でのキャンセルなら「キャンセル済み」として完了させ、他のエラーはログのみ。
  // 4. '\0' 付き（ターン全体用モデル）の場合: 非同期タスク内でモデルを解決（failClosed）してから
  //    schedule() する。解決や登録に失敗したら「エラー」として完了させ、LLM に失敗を返す。
  const schedule: ScheduleFn = useCallback(
    (
      request: ToolCallRequestInfo | ToolCallRequestInfo[],
      signal: AbortSignal,
      modelOverride?: string,
      onBatchComplete?: (tools: InteractiveToolCall[]) => Promise<void>,
      abandoned?: AbortSignal,
    ) => {
      const owner = captureHookExecutionOwner(config);
      const sessionSignal =
        getInteractiveModSession(config)?.captureToolSignal();
      if (sessionSignal) signal = AbortSignal.any([signal, sessionSignal]);
      const requests = Array.isArray(request) ? request : [request];
      if (onBatchComplete) {
        for (const { callId } of requests) {
          batchCompletionsRef.current.set(callId, onBatchComplete);
        }
      }
      // A batch that ends without completing still releases its callback,
      // with no calls, so its caller stops waiting and a later batch that
      // reuses a call id is not routed to it.
      // 完了せずに終わったバッチも、空のツール呼び出しでコールバックを解放する。これにより呼び出し側は
      // 待つのをやめ、同じ call id を再利用する後のバッチがそこへ振り分けられることもない。
      const abandonBatchCompletion = (clearDisplay = false) => {
        if (!onBatchComplete) return;
        const released = new Set<string>();
        for (const { callId } of requests) {
          if (batchCompletionsRef.current.get(callId) === onBatchComplete) {
            batchCompletionsRef.current.delete(callId);
            released.add(callId);
          }
        }
        if (released.size === 0) return;
        if (clearDisplay) clearToolCallDisplay(released);
        void onBatchComplete([]).catch((error: unknown) => {
          debugLogger.error('Tool batch release failed:', error);
        });
      };
      abandoned?.addEventListener('abort', () => abandonBatchCompletion(true), {
        once: true,
      });
      // 【補足】core の CoreToolScheduler.schedule() がキュー待ち中に中断されたときの reject
      // （メッセージ文字列で完全一致判定）かどうか。単に signal.aborted なだけでは判定しない。
      const isQueuedCancellation = (error: unknown) =>
        signal.aborted &&
        error instanceof Error &&
        error.message === 'Tool call cancelled while in queue.';
      // 【補足】実行前にキャンセルされたツール呼び出しを、LLM へ返す「キャンセル済み」応答として
      // 合成して完了させる（関数応答 functionResponse がないと会話が不整合になるため）。
      // セッション自体が中断された場合は応答を作らずバッチを放棄するだけ。
      // TOOL_CALL（遅延ツール呼び出し）には専用の接頭辞を付ける。
      const completeAsCancelled = async () => {
        if (sessionSignal?.aborted) {
          abandonBatchCompletion();
          return;
        }
        const reason =
          '[Operation Cancelled] Reason: Tool call cancelled before execution.';
        const cancelledCalls: CompletedToolCall[] = requests.map(
          (toolRequest) => {
            const message =
              toolRequest.name === ToolNames.TOOL_CALL
                ? `${DEFERRED_TOOL_CALL_CANCELLATION_PREFIX}${reason}`
                : reason;
            return {
              status: 'cancelled',
              request: toolRequest,
              response: {
                callId: toolRequest.callId,
                responseParts: convertToFunctionErrorResponse(
                  toolRequest.name,
                  toolRequest.callId,
                  message,
                  message,
                ),
                resultDisplay: undefined,
                error: undefined,
                errorType: undefined,
                executionStatus: 'not_started',
                contentLength: message.length,
              },
              durationMs: 0,
            };
          },
        );
        await allToolCallsCompleteHandler(cancelledCalls);
      };

      if (!modelOverride?.endsWith('\0')) {
        void runWithHookExecutionOwner(owner, () =>
          scheduler.schedule(request, signal, undefined, abandoned),
        ).catch((error: unknown) => {
          if (abandoned?.aborted) return;
          if (isQueuedCancellation(error)) {
            void completeAsCancelled().catch((completionError: unknown) => {
              debugLogger.error(
                'Tool cancellation completion failed:',
                completionError,
              );
            });
            return;
          }
          abandonBatchCompletion();
          if (signal.aborted) return;
          debugLogger.error(
            `Tool scheduling failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
        return;
      }
      // Declared outside the detached task so the terminal handler below can
      // name the batch it failed to complete.
      // 下の終端ハンドラーが完了に失敗したバッチを名指しできるよう、切り離されたタスクの外で宣言する。
      // 【補足】`void (async () => {...})()` は即時実行の非同期関数（結果の Promise は待たない）。
      void (async () => {
        const completeAsSchedulingError = async (error: unknown) => {
          if (sessionSignal?.aborted || abandoned?.aborted) {
            abandonBatchCompletion();
            return;
          }
          debugLogger.error(
            `Full-turn tool scheduling failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          const message =
            'Full-turn tool scheduling failed. The tool was not executed.';
          const completedCalls: CompletedToolCall[] = requests.map(
            (toolRequest) => {
              const toolError = new Error(message);
              const modelFacingMessage =
                toolRequest.name === ToolNames.TOOL_CALL
                  ? `${DEFERRED_TOOL_CALL_REFUSAL_PREFIX}${message}`
                  : message;
              const responseParts = convertToFunctionErrorResponse(
                toolRequest.name,
                toolRequest.callId,
                modelFacingMessage,
                modelFacingMessage,
              );
              return {
                status: 'error',
                request: toolRequest,
                response: {
                  callId: toolRequest.callId,
                  responseParts,
                  resultDisplay: message,
                  error: toolError,
                  errorType: ToolErrorType.UNHANDLED_EXCEPTION,
                  executionStatus: 'not_started',
                  contentLength: modelFacingMessage.length,
                },
              };
            },
          );
          setToolCallsForDisplay((prev) => [...prev, ...completedCalls]);
          await allToolCallsCompleteHandler(completedCalls);
        };

        // A fail-closed runtime-model resolution is a scheduling failure,
        // never a user cancellation, so it gets its own `try`: even when the
        // signal aborts in the same window it must still land on the error
        // path (and its log line) rather than vanish into the cancellation
        // branch below.
        // フェイルクローズ（失敗時は安全側に倒す）での実行時モデル解決の失敗はスケジューリングの
        // 失敗であって、ユーザーによるキャンセルでは決してないので、独自の `try` を持つ: 同じ時間帯に
        // シグナルが中断されたとしても、下のキャンセルの分岐に消えるのではなく、エラーの経路
        // （とそのログ行）に必ず着地しなければならない。
        // 【補足】modelOverride.slice(0, -1) で末尾の '\0' 印を取り除いた実際のモデル ID を渡す。
        let runtimeView: ResolvedGeneratorForModel;
        try {
          runtimeView = await config
            .getBaseLlmClient()
            .resolveForModel(modelOverride.slice(0, -1), {
              failClosed: true,
            });
        } catch (error) {
          await completeAsSchedulingError(error);
          return;
        }

        try {
          await runWithHookExecutionOwner(owner, () =>
            scheduler.schedule(request, signal, runtimeView, abandoned),
          );
        } catch (error) {
          if (abandoned?.aborted) return;
          // The busy scheduler rejects a queued request once its signal
          // aborts, which is a cancellation rather than a scheduling failure.
          // Completing it as `cancelled` — instead of returning early — still
          // runs the caller's completion path, the only place that releases
          // the batch and continuation ownership registered for these
          // callIds. An aborted signal alone is not enough: any other
          // rejection is a real scheduling failure and must keep its
          // `errorType`, so this matches the exact Core queue rejection
          // (see `CoreToolScheduler.schedule`).
          // 処理中のスケジューラーは、キューに積まれた要求のシグナルが中断されるとそれを reject する。
          // これはスケジューリングの失敗ではなくキャンセルである。早期 return せずに `cancelled` として
          // 完了させることで、呼び出し側の完了処理 — これらの callId に登録されたバッチと継続の所有権を
          // 解放する唯一の場所 — が実行される。シグナルが中断されているだけでは不十分: それ以外の
          // reject は本当のスケジューリング失敗であり `errorType` を保つ必要があるので、core のキューの
          // reject と厳密に一致させている（`CoreToolScheduler.schedule` を参照）。
          if (isQueuedCancellation(error)) {
            await completeAsCancelled();
            return;
          }
          await completeAsSchedulingError(error);
        }
      })().catch((error: unknown) => {
        // Terminal handler for the detached task: the completion callbacks
        // above are caller-supplied and may reject. Containing that here
        // keeps a rejected completion from surfacing as an unhandled
        // rejection, and deliberately does not retry or complete the batch a
        // second time. Keep the stack and the callIds in the line: they are
        // the only way to tie it back to a turn.
        // 切り離されたタスクの終端ハンドラー: 上の完了コールバックは呼び出し側が提供するもので、
        // reject する可能性がある。ここで受け止めることで、reject された完了処理が未処理の reject
        // （unhandled rejection）として表に出るのを防ぎ、意図的に再試行もバッチの二重完了もしない。
        // スタックと callId をログ行に残すこと: それらがターンと結びつける唯一の手段である。
        const detail =
          error instanceof Error
            ? (error.stack ?? error.message)
            : String(error);
        debugLogger.error(
          `Full-turn tool completion failed for callIds ${requests
            .map((toolRequest) => toolRequest.callId)
            .join(', ')}: ${detail}`,
        );
      });
    },
    [allToolCallsCompleteHandler, clearToolCallDisplay, config, scheduler],
  );

  // 【補足】指定 callId のツール結果を「LLM に送信済み」としてマークする。use-llm-stream.ts が
  // 結果をモデルへ送った後に呼び、同じ結果の二重送信を防ぐ。
  const markToolsAsSubmitted: MarkToolsAsSubmittedFn = useCallback(
    (callIdsToMark: string[]) => {
      setToolCallsForDisplay((prevCalls) =>
        prevCalls.map((tc) =>
          callIdsToMark.includes(tc.request.callId)
            ? { ...tc, responseSubmittedToLlm: true }
            : tc,
        ),
      );
    },
    [],
  );

  return [toolCallsForDisplay, schedule, markToolsAsSubmitted];
}

/**
 * Maps a CoreToolScheduler status to the UI's ToolCallStatus enum.
 *
 * 日本語
 * CoreToolScheduler の状態を UI の ToolCallStatus 列挙型に対応づける。
 * 【補足】validating は UI 上は Executing（実行中）、scheduled は Pending（待機）として表示する。
 */
function mapCoreStatusToDisplayStatus(coreStatus: CoreStatus): ToolCallStatus {
  switch (coreStatus) {
    case 'validating':
      return ToolCallStatus.Executing;
    case 'awaiting_approval':
      return ToolCallStatus.Confirming;
    case 'executing':
      return ToolCallStatus.Executing;
    case 'success':
      return ToolCallStatus.Success;
    case 'cancelled':
      return ToolCallStatus.Canceled;
    case 'error':
      return ToolCallStatus.Error;
    case 'scheduled':
      return ToolCallStatus.Pending;
    default: {
      const exhaustiveCheck: never = coreStatus;
      debugLogger.warn(`Unknown core status encountered: ${exhaustiveCheck}`);
      return ToolCallStatus.Error;
    }
  }
}

/**
 * Returns 'read' or 'write' if the tool call operates on a managed-auto-memory
 * file; returns undefined otherwise.
 *
 * 日本語
 * ツール呼び出しが管理対象の自動メモリ（auto-memory）ファイルを操作する場合は 'read' か 'write' を、
 * そうでなければ undefined を返す。
 * 【補足】write_file / edit は書き込み、read_file は読み込みとみなす。結果は表示側で
 * 「メモリを N 件更新/参照した」といった集計表示（memoryWriteCount / memoryReadCount）に使われる。
 */
function detectMemoryOp(
  toolName: string,
  args: Record<string, unknown>,
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): 'read' | 'write' | undefined {
  const WRITE_TOOLS = new Set(['write_file', 'edit']);
  const READ_TOOLS = new Set(['read_file']);
  const filePath = args?.['file_path'] as string | undefined;
  if (!filePath) return undefined;
  const resolved = path.resolve(filePath);
  if (!isAnyAutoMemPath(resolved, projectRoot, owner)) return undefined;
  if (WRITE_TOOLS.has(toolName)) return 'write';
  if (READ_TOOLS.has(toolName)) return 'read';
  return undefined;
}

/**
 * Transforms `TrackedToolCall` objects into `HistoryItemToolGroup` objects for UI display.
 *
 * 日本語
 * UI 表示用に、`TrackedToolCall` オブジェクトを `HistoryItemToolGroup` オブジェクトへ変換する。
 * 【補足】1 件でも配列でも受け付け、各ツール呼び出しを IndividualToolCallDisplay に変換して
 * 'tool_group' 型の履歴項目にまとめる。状態ごとに表示内容（結果・承認詳細・ライブ出力・画像）が異なる。
 */
export function mapToDisplay(
  toolOrTools: TrackedToolCall[] | TrackedToolCall,
  projectRoot?: string,
  owner?: ProjectMemoryOwner,
): HistoryItemToolGroup {
  const toolCalls = Array.isArray(toolOrTools) ? toolOrTools : [toolOrTools];

  const toolDisplays = toolCalls.map(
    (trackedCall): IndividualToolCallDisplay => {
      let displayName: string;
      let description: string;
      let renderOutputAsMarkdown = false;

      // 【補足】エラー（ADVISOR ツールを除く）や、ツール定義・invocation が無い場合は、
      // ツールの説明文を生成できないので引数の JSON をそのまま説明として表示する。
      if (
        (trackedCall.status === 'error' &&
          trackedCall.request.name !== ToolNames.ADVISOR) ||
        trackedCall.tool === undefined ||
        !('invocation' in trackedCall) ||
        trackedCall.invocation === undefined
      ) {
        displayName =
          trackedCall.tool === undefined
            ? trackedCall.request.name
            : trackedCall.tool.displayName;
        description = JSON.stringify(trackedCall.request.args);
      } else {
        displayName = trackedCall.tool.displayName;
        description = trackedCall.invocation.getDescription();
        renderOutputAsMarkdown = trackedCall.tool.isOutputMarkdown;
      }

      const baseDisplayProperties: Omit<
        IndividualToolCallDisplay,
        'status' | 'resultDisplay' | 'confirmationDetails'
      > = {
        callId: trackedCall.request.callId,
        name: displayName,
        description,
        // Same object reference the scheduler already holds — rendered only
        // when `ui.showToolCallArgs` is on (see ToolMessage's args row).
        // スケジューラーがすでに保持しているのと同じオブジェクト参照 — `ui.showToolCallArgs` が
        // 有効なときだけ描画される（ToolMessage の args 行を参照）。
        args: trackedCall.request.args as Record<string, unknown>,
        renderOutputAsMarkdown,
        isMemoryOp:
          projectRoot && trackedCall.status !== 'error'
            ? detectMemoryOp(
                trackedCall.request.name,
                trackedCall.request.args as Record<string, unknown>,
                projectRoot,
                owner,
              )
            : undefined,
      };

      // 【補足】完了済み（success / error / cancelled）のツール応答に含まれるインライン画像を集める。
      const inlineImageCollection =
        trackedCall.status === 'success' ||
        trackedCall.status === 'error' ||
        trackedCall.status === 'cancelled'
          ? collectInlineImages(trackedCall.response.responseParts)
          : null;

      switch (trackedCall.status) {
        case 'success': {
          return {
            ...baseDisplayProperties,
            status: mapCoreStatusToDisplayStatus(trackedCall.status),
            resultDisplay: compactToolResultDisplayForHistory(
              trackedCall.response.resultDisplay,
            ),
            ...(trackedCall.response.visionBridgeNotice !== undefined
              ? {
                  visionBridgeNotice: trackedCall.response.visionBridgeNotice,
                }
              : {}),
            // Full detail for the Ctrl+O transcript (§4.9): derived from the
            // already-persisted functionResponse parts; NOT char-capped (the
            // bound is whatever core already applied). Consumed ONLY by the
            // transcript's fullDetail render for collapsible (read/search/list)
            // tools whose summary resultDisplay is just a count — so gate the
            // extraction on `isCollapsibleTool(displayName)` to avoid storing a
            // large (~25K char) string on every edit/write/command/agent call
            // that the renderer would never use. Mirrors ToolMessage's
            // `usingDetailedDisplay` gate, which also keys off the display name.
            // Ctrl+O のトランスクリプト用の完全な詳細（§4.9）: すでに永続化された functionResponse
            // パーツから導出する。文字数の上限はかけない（上限は core がすでに適用したもの）。
            // 要約の resultDisplay が件数だけになる折りたたみ可能な（read/search/list 系）ツールの、
            // トランスクリプトの fullDetail 描画でのみ使われる — そのため `isCollapsibleTool(displayName)`
            // で抽出を制限し、描画側が決して使わない大きな（約 25K 文字の）文字列を edit/write/command/agent
            // の呼び出しごとに保存しないようにする。表示名で判定する ToolMessage の `usingDetailedDisplay`
            // の制限と対応している。
            detailedDisplay: isCollapsibleTool(displayName)
              ? getToolResponseDisplayText(trackedCall.response.responseParts)
              : undefined,
            ...(inlineImageCollection?.images.length
              ? { images: inlineImageCollection.images }
              : {}),
            ...(inlineImageCollection?.omittedImageCount
              ? {
                  omittedImageCount: inlineImageCollection.omittedImageCount,
                }
              : {}),
            confirmationDetails: undefined,
          };
        }
        case 'error':
        case 'cancelled': {
          return {
            ...baseDisplayProperties,
            status: mapCoreStatusToDisplayStatus(trackedCall.status),
            resultDisplay: compactToolResultDisplayForHistory(
              trackedCall.response.resultDisplay,
            ),
            ...(trackedCall.response.visionBridgeNotice !== undefined
              ? {
                  visionBridgeNotice: trackedCall.response.visionBridgeNotice,
                }
              : {}),
            ...(inlineImageCollection?.images.length
              ? { images: inlineImageCollection.images }
              : {}),
            ...(inlineImageCollection?.omittedImageCount
              ? {
                  omittedImageCount: inlineImageCollection.omittedImageCount,
                }
              : {}),
            confirmationDetails: undefined,
          };
        }
        case 'awaiting_approval':
          return {
            ...baseDisplayProperties,
            status: mapCoreStatusToDisplayStatus(trackedCall.status),
            resultDisplay: undefined,
            confirmationDetails: trackedCall.confirmationDetails,
          };
        case 'executing':
          // React stores compacted live output when handling raw update chunks.
          // 生の更新チャンクを処理する際に、React 側が圧縮したライブ出力を保存している。
          return {
            ...baseDisplayProperties,
            status: mapCoreStatusToDisplayStatus(trackedCall.status),
            resultDisplay:
              (trackedCall as TrackedExecutingToolCall).liveOutput ?? undefined,
            confirmationDetails: undefined,
            ptyId: (trackedCall as TrackedExecutingToolCall).pid,
            executionStartTime: (trackedCall as TrackedExecutingToolCall)
              .executionStartTime,
          };
        case 'validating': // Fallthrough （次の case へそのまま進む）
        case 'scheduled':
          return {
            ...baseDisplayProperties,
            status: mapCoreStatusToDisplayStatus(trackedCall.status),
            resultDisplay: undefined,
            confirmationDetails: undefined,
          };
        default: {
          // 【補足】網羅性チェック。全状態を処理していれば到達しない（never 型）。
          const exhaustiveCheck: never = trackedCall;
          return {
            callId: (exhaustiveCheck as TrackedToolCall).request.callId,
            name: 'Unknown Tool',
            description: 'Encountered an unknown tool call state.',
            status: ToolCallStatus.Error,
            resultDisplay: 'Unknown tool call state',
            confirmationDetails: undefined,
            renderOutputAsMarkdown: false,
          };
        }
      }
    },
  );

  return {
    type: 'tool_group',
    tools: toolDisplays,
    // 【補足】`|| undefined` で 0 件のときはプロパティを undefined にし、表示を省略させる。
    memoryWriteCount:
      toolDisplays.filter((t) => t.isMemoryOp === 'write').length || undefined,
    memoryReadCount:
      toolDisplays.filter((t) => t.isMemoryOp === 'read').length || undefined,
  };
}
