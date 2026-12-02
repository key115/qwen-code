/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CoreToolScheduler,
  type CompletedToolCall,
  type ToolCall,
} from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import type {
  ToolCallRequestInfo,
  ToolCallResponseInfo,
} from '@qwen-code/qwen-code-core/core/turn.js';
import {
  captureHookExecutionOwner,
  runWithHookExecutionOwner,
} from '@qwen-code/qwen-code-core/hooks/hook-execution-context.js';
import {
  executeModTool,
  modToolRequest,
} from '@qwen-code/qwen-code-core/mods/tool-execution.js';
import type { ModToolCheck } from '@qwen-code/qwen-code-core/mods/tool-events.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { raceWithAbort } from '@qwen-code/qwen-code-core/utils/race-with-abort.js';
import { getInteractiveModSession } from './interactive-mod-session.js';

// 【補足】このファイルの役割: core の CoreToolScheduler（ツール実行・承認待ち・キャンセルを管理）を
// ラップし、Mods の tool.call ミドルウェアがある場合だけ、ツール呼び出しを 1 件ずつ Mod 経由で実行する。
// - Mods が無い/ミドルウェアが無い/クライアント起点のツールだけ → 従来どおり CoreToolScheduler に一括で任せる。
// - ミドルウェアあり → core の executeModTool()（packages/core/src/mods/tool-execution.ts）に Mod を通させ、
//   Mod が next() するたびに使い捨ての CoreToolScheduler で「実試行（native attempt）」を 1 回実行する。
//   Mod が書き換えた最終応答を、元のリクエストに対する「論理的な完了」として上位へ返す。
// 呼び出し元: packages/cli/src/ui/hooks/useReactToolScheduler.ts、
// packages/cli/src/ui/opentui/live-session.ts、packages/cli/src/ui/commands/restoreCommand.ts
// （いずれも `new InteractiveModToolScheduler({...})`）。

// 【補足】上位（use-llm-stream.ts 等）に渡す「完了済みツール呼び出し」の型。
// core の CompletedToolCall に加え、Mod が実ツールを実行せずに応答した場合などのために
// tool/invocation を持たない成功形も許すユニオン型にしている。
export type InteractiveCompletedToolCall =
  | CompletedToolCall
  | {
      status: 'success';
      request: ToolCallRequestInfo;
      response: ToolCallResponseInfo;
      tool?: CompletedToolCall['tool'];
      invocation?: CompletedToolCall['invocation'];
      durationMs?: number;
    };

// 【補足】Mod 経由の実行を待っている（まだ実試行が始まっていない）呼び出しを表示するための型。
// InteractiveToolCall は表示用の全状態のユニオンに、nativeAttemptsObserved（実試行の観察
// = onNativeAttempt の呼び出しをこのスケジューラが済ませたか）フラグを交差型 `&` で足したもの。
export type InteractivePendingToolCall = {
  status: 'scheduled';
  request: ToolCallRequestInfo;
  tool?: undefined;
  invocation?: undefined;
};
export type InteractiveToolCall = (
  | ToolCall
  | InteractiveCompletedToolCall
  | InteractivePendingToolCall
) & {
  nativeAttemptsObserved?: boolean;
};

// 【補足】Mod 処理後の最終応答（response）と最後の実試行（completed）から、元リクエストに対する
// 論理的な完了を作る。実試行がキャンセルなら cancelled を維持し（Mod がキャンセルを成功に
// 見せかけられないように）、応答にエラーがあれば error、それ以外は success とする。
function logicalCompletion(
  request: ToolCallRequestInfo,
  response: ToolCallResponseInfo,
  completed?: CompletedToolCall,
): InteractiveCompletedToolCall & { nativeAttemptsObserved: true } {
  if (completed?.status === 'cancelled')
    return { ...completed, request, response, nativeAttemptsObserved: true };
  if (response.error)
    return {
      ...completed,
      status: 'error',
      request,
      response,
      nativeAttemptsObserved: true,
    };
  return {
    ...completed,
    status: 'success',
    request,
    response,
    nativeAttemptsObserved: true,
  };
}

const logger = createDebugLogger('INTERACTIVE_MOD_TOOLS');

// 【補足】`ConstructorParameters<typeof X>[0]` は「X のコンストラクタの第 1 引数の型」を取り出すユーティリティ型。
// Options はそれを土台に、完了・更新コールバックを Interactive 版の型に差し替え、
// 入れ子ツールの放棄通知（onNestedToolsAbandoned）と実試行の観察（onNativeAttempt）を追加したもの。
// onNativeAttempt には use-llm-stream.ts（useReactToolScheduler 経由）や opentui/live-session.ts から
// interactive-mod-tool-observer.ts の observeInteractiveModTool を呼ぶ関数が渡される。
type NativeOptions = ConstructorParameters<typeof CoreToolScheduler>[0];
type Options = Omit<
  NativeOptions,
  'onAllToolCallsComplete' | 'onToolCallsUpdate'
> & {
  onAllToolCallsComplete: (
    calls: Array<
      InteractiveCompletedToolCall & {
        nativeAttemptsObserved?: boolean;
      }
    >,
  ) => Promise<void>;
  onToolCallsUpdate?: (calls: InteractiveToolCall[]) => void;
  onNestedToolsAbandoned?: (callIds: ReadonlySet<string>) => void;
  onNativeAttempt?: (call: CompletedToolCall) => Promise<void>;
};

/** Keeps the native batch path intact unless this session has tool middleware. （このセッションにツールのミドルウェアが無い限り、ネイティブ（core 本来）の一括実行経路をそのまま保つ。） */
// 【補足】主なフィールド:
// - native: 通常経路で使う CoreToolScheduler。バッチが放棄（abandoned）されると新しいものに差し替わる。
// - tail: 直前の schedule() の完了を表す Promise。次の schedule() はこれの後に実行され、
//   Mod 経由のバッチ同士が直列化される（Promise チェーンによる簡易キュー）。
// - displayOwner: 今ツール表示を出しているバッチを識別するトークン（空オブジェクトの参照比較で判定）。
export class InteractiveModToolScheduler {
  private native: CoreToolScheduler;
  private tail: Promise<unknown> = Promise.resolve();
  private displayOwner?: object;

  constructor(private readonly options: Options) {
    this.native = this.createNativeScheduler();
  }

  // 【補足】通常経路用の CoreToolScheduler を作る。各コールバックは retired()（このインスタンスが
  // もう現役の native でない）なら何もしないようガードし、放棄後の古いスケジューラからの通知が
  // UI や上位に漏れないようにしている。
  private createNativeScheduler(): CoreToolScheduler {
    const retired = () => this.native !== scheduler;
    const scheduler: CoreToolScheduler = new CoreToolScheduler({
      ...this.options,
      isFinished: () => retired() || this.options.isFinished?.() === true,
      onToolCallsUpdate: (calls) => {
        if (!retired()) this.options.onToolCallsUpdate?.(calls);
      },
      outputUpdateHandler: (id, chunk) => {
        if (!retired()) this.options.outputUpdateHandler?.(id, chunk);
      },
      onAllToolCallsComplete: async (calls) => {
        if (!retired()) await this.options.onAllToolCallsComplete(calls);
      },
      onEditorClose: () => {
        if (!retired()) this.options.onEditorClose?.();
      },
      onToolResultFullTurnModel: (model) =>
        !retired() && this.options.onToolResultFullTurnModel?.(model) === true,
    });
    return scheduler;
  }

  // 【補足】ツール呼び出し（1 件または配列）を実行する入口。
  // - signal: ユーザーの中断（Esc 等）を表す中断シグナル（AbortSignal）。
  // - abandoned: 上位がこのバッチの結果を待たずに先へ進んだ（放棄した）ことを表すシグナル。
  // 処理の流れ:
  // 1) Mods セッションが無い、または全件クライアント起点 → scheduleNative で従来経路へ。
  // 2) それ以外は tail の後ろに run を連結して直列実行する。run の中で:
  //    a) Mods の起動完了（session.ready）を待つ（待機中の中断にも反応）
  //    b) ミドルウェアが無ければ従来経路へ
  //    c) あれば各リクエストを順番に、executeModTool（Mod 対象）か execute（対象外）で実行し、
  //       途中経過を publish() で UI に反映する
  //    d) 全件の論理的な完了を onAllToolCallsComplete で上位に渡す
  // 3) run が例外で終わり、まだ結果を渡していなければ、全件を error/cancelled として渡す（settled）。
  schedule(
    request: ToolCallRequestInfo | ToolCallRequestInfo[],
    signal: AbortSignal,
    runtimeView?: Parameters<CoreToolScheduler['schedule']>[2],
    abandoned?: AbortSignal,
  ): Promise<void> {
    // 【補足】従来経路での実行。abandoned が発火したら、core の handoffAfterAbandonment で
    // 放棄したバッチを古いスケジューラに残したまま、待ち行列を新しいスケジューラへ移す。
    const scheduleNative = (active: AbortSignal) => {
      if (abandoned?.aborted) return Promise.resolve();
      abandoned?.addEventListener(
        'abort',
        () => {
          this.native.handoffAfterAbandonment(request, (nestedCallIds) => {
            if (nestedCallIds.size > 0) {
              this.options.onNestedToolsAbandoned?.(nestedCallIds);
            }
            this.native = this.createNativeScheduler();
            return this.native;
          });
        },
        { once: true },
      );
      return this.native.schedule(request, active, runtimeView);
    };
    const session = getInteractiveModSession(this.options.config);
    // Client tools retain their existing scheduler, including concurrent batches.
    // クライアント起点のツールは、並行バッチも含めて既存のスケジューラをそのまま使う。
    const requests = Array.isArray(request) ? request : [request];
    if (!session || requests.every((item) => item.isClientInitiated)) {
      return scheduleNative(signal);
    }
    // 【補足】owner: 現在のフック実行の持ち主（どのターン/エージェントの文脈か）を捕まえておき、
    // 後で非同期に実行するときも runWithHookExecutionOwner で同じ文脈を復元する
    // （AsyncLocalStorage 的な文脈の受け渡し。Java の ThreadLocal を非同期に引き継ぐイメージ）【推測】。
    // active: ユーザー中断とセッション側の中断（終了・ツール集合の無効化）のどちらでも発火する合成シグナル。
    const owner = captureHookExecutionOwner(this.options.config);
    const sessionSignal = session.captureToolSignal();
    const active = AbortSignal.any([signal, sessionSignal]);
    const displayOwner = {};
    // 【補足】このバッチが表示の持ち主である場合に限り、ツール表示を空にする。
    const clearDisplay = () => {
      if (abandoned?.aborted || this.displayOwner !== displayOwner) return;
      this.displayOwner = undefined;
      this.options.onToolCallsUpdate?.([]);
    };
    sessionSignal.addEventListener('abort', clearDisplay, { once: true });
    // 【補足】delivered: onAllToolCallsComplete を既に呼んだか（二重通知の防止用）。
    let delivered = false;
    const run = () =>
      runWithHookExecutionOwner(owner, async () => {
        await new Promise<void>((resolve, reject) => {
          const cancel = () => reject(active.reason);
          if (active.aborted) return cancel();
          active.addEventListener('abort', cancel, { once: true });
          void session.ready.then(
            () => {
              active.removeEventListener('abort', cancel);
              resolve();
            },
            (error: unknown) => {
              active.removeEventListener('abort', cancel);
              reject(error);
            },
          );
        });
        active.throwIfAborted();
        const middleware = session.toolCall();
        if (!middleware) return scheduleNative(active);
        const calls: InteractiveToolCall[] = requests.map((item) => ({
          status: 'scheduled',
          request: item,
          nativeAttemptsObserved: true,
        }));
        // 【補足】attemptUpdates: リクエスト番号 → 実試行中の表示状態。実試行中はこちらを、
        // それ以外は calls の状態を表示する。publish() はセッション中断・放棄されていなければ
        // 表示の持ち主を自分にして UI へ一覧を送る。
        const attemptUpdates = new Map<number, InteractiveToolCall[]>();
        const publish = () => {
          if (!sessionSignal.aborted && !abandoned?.aborted) {
            this.displayOwner = displayOwner;
            this.options.onToolCallsUpdate?.(
              calls.flatMap(
                (call, index) => attemptUpdates.get(index) ?? [call],
              ),
            );
          }
        };
        publish();
        for (let index = 0; index < requests.length; index++) {
          const original = requests[index];
          let last: CompletedToolCall | undefined;
          // 【補足】実ツールを 1 回だけ実行する（Mod の next() ごとに呼ばれる）。
          // 毎回使い捨ての CoreToolScheduler を作り、modToolCheck（Mod の検査結果）を渡して実行する。
          // chatRecordingService を外すのは、個々の試行ではなく論理的な完了だけを記録するため【推測】。
          // 試行の完了状態（success/error/cancelled）は表示上 'scheduled' に戻し、Mod の最終判断が
          // 出るまで完了と見せない。完了時は onNativeAttempt で実試行を観察（メモリ更新等）させる。
          const executeAttempt = (
            nativeRequest: ToolCallRequestInfo,
            nativeSignal: AbortSignal,
            check?: ModToolCheck,
          ) =>
            new Promise<CompletedToolCall>((resolve, reject) => {
              nativeSignal.throwIfAborted();
              active.throwIfAborted();
              const attemptSignal = AbortSignal.any([active, nativeSignal]);
              attemptUpdates.delete(index);
              publish();
              const scheduler = new CoreToolScheduler({
                ...this.options,
                chatRecordingService: undefined,
                modToolCheck: check,
                isFinished: () =>
                  abandoned?.aborted === true ||
                  this.options.isFinished?.() === true,
                outputUpdateHandler: (id, chunk) => {
                  if (!attemptSignal.aborted)
                    this.options.outputUpdateHandler?.(id, chunk);
                },
                onToolCallsUpdate: (updates) => {
                  if (attemptSignal.aborted || !updates.length) return;
                  attemptUpdates.set(
                    index,
                    updates.map((current) => {
                      if (current.request.callId !== nativeRequest.callId)
                        return current;
                      if (
                        current.status === 'success' ||
                        current.status === 'error' ||
                        current.status === 'cancelled'
                      ) {
                        return {
                          status: 'scheduled' as const,
                          request: original,
                          nativeAttemptsObserved: true,
                        };
                      }
                      return { ...current, nativeAttemptsObserved: true };
                    }),
                  );
                  publish();
                },
                onAllToolCallsComplete: async (completed) => {
                  last = completed[0];
                  attemptUpdates.delete(index);
                  publish();
                  try {
                    if (!sessionSignal.aborted && !abandoned?.aborted)
                      await this.options.onNativeAttempt?.(last);
                    resolve(last);
                  } catch (error) {
                    logger.warn(
                      `Native tool observation failed: ${String(error)}`,
                    );
                    resolve(last);
                  }
                },
              });
              void runWithHookExecutionOwner(owner, () =>
                scheduler.schedule(nativeRequest, attemptSignal, runtimeView),
              ).catch(reject);
            });
          // 【補足】raceWithAbort: abandoned が発火したら実試行の完了を待たずに抜けられるようにする。
          const execute = (
            nativeRequest: ToolCallRequestInfo,
            nativeSignal: AbortSignal,
            check?: ModToolCheck,
          ) =>
            raceWithAbort(abandoned, () =>
              executeAttempt(nativeRequest, nativeSignal, check),
            );
          // 【補足】modToolRequest が正規化済みリクエストを返せば Mod 経由（executeModTool）、
          // undefined（内部ツール等で Mod に見せない）なら素の実行。失敗時は catch で
          // error/cancelled の応答（functionResponse に error を入れたもの）を組み立てる。
          try {
            active.throwIfAborted();
            const execution =
              !original.isClientInitiated &&
              (await modToolRequest(this.options.config, original));
            const result = execution
              ? await executeModTool(
                  original,
                  execution,
                  middleware,
                  execute,
                  active,
                )
              : {
                  completed: await execute(original, active),
                  response: undefined,
                };
            const response = result.response ?? result.completed!.response;
            const completed = result.completed;
            calls[index] = logicalCompletion(original, response, completed);
          } catch (error) {
            const message = active.aborted
              ? 'Tool call cancelled.'
              : `Mod tool scheduling failed: ${String(error)}`;
            calls[index] = {
              ...last,
              status: active.aborted ? 'cancelled' : 'error',
              request: original,
              response: {
                callId: original.callId,
                responseParts: [
                  {
                    functionResponse: {
                      id: original.callId,
                      name: original.name,
                      response: { error: message },
                    },
                  },
                ],
                error: new Error(message),
                errorType: undefined,
                resultDisplay: message,
                executionStatus:
                  last?.response.executionStatus ?? 'not_started',
                contentLength: message.length,
              },
              nativeAttemptsObserved: true,
            };
          }
          publish();
        }
        if (abandoned?.aborted) return;
        sessionSignal.throwIfAborted();
        clearDisplay();
        delivered = true;
        await this.options.onAllToolCallsComplete(
          calls.filter(
            (call): call is InteractiveCompletedToolCall =>
              call.status === 'success' ||
              call.status === 'error' ||
              call.status === 'cancelled',
          ),
        );
      });
    // 【補足】前のバッチ（tail）の後に run を繋げて直列化する。
    // settled: 想定外の失敗でも、上位が結果待ちで固まらないよう全件を error/cancelled で通知する。
    // drained: 後片付け（リスナー解除・表示の持ち主解除）を finally で必ず行う。
    // this.tail には catch で失敗を握りつぶした版を入れ、1 つの失敗が後続バッチを巻き込まないようにする。
    const task = this.tail.then(() => raceWithAbort(abandoned, run));
    const settled = task.catch(async (error: unknown) => {
      if (abandoned?.aborted) return;
      if (delivered || sessionSignal.aborted) throw error;
      clearDisplay();
      delivered = true;
      await this.options.onAllToolCallsComplete(
        requests.map((item) => ({
          status: active.aborted ? ('cancelled' as const) : ('error' as const),
          request: item,
          nativeAttemptsObserved: true,
          response: {
            callId: item.callId,
            error: new Error(String(error)),
            errorType: undefined,
            executionStatus: 'not_started' as const,
            resultDisplay: String(error),
            responseParts: [
              {
                functionResponse: {
                  id: item.callId,
                  name: item.name,
                  response: { error: String(error) },
                },
              },
            ],
          },
        })),
      );
    });
    const drained = settled.finally(() => {
      sessionSignal.removeEventListener('abort', clearDisplay);
      if (abandoned?.aborted && this.displayOwner === displayOwner) {
        this.displayOwner = undefined;
      }
    });
    this.tail = drained.catch(() => {});
    return drained;
  }
}
