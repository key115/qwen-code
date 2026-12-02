/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: core の共有エージェントループ（core/agent-loop.ts の runAgentLoop）を
// 「1 ラウンド分（モデル要求 1 回 + そのツールバッチ 1 回）」だけ走らせ、UI 側のターン処理と
// 段階的に連携できるようにするラッパー。モデル応答の完了（model）と、ツールバッチの実行
// （runBatch）を別々の Promise / 関数として公開するのが特徴。
// 主な呼び出し元: ui/hooks/use-llm-stream.ts（Ink TUI）、acp-integration/session/Session.ts（ACP）。
// ツール実行器は TUI では ink-tool-executor.ts の createInkToolExecutor が供給する。

import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  Config,
  LlmClient,
  ToolCallRequestInfo,
} from '@qwen-code/qwen-code-core';
import {
  runAgentLoop,
  type AgentLoopHost,
  type AgentLoopResult,
  type AgentLoopRound,
  type AgentLoopStopReason,
  type AgentLoopToolExecutor,
  type ToolBatchResult,
} from '@qwen-code/qwen-code-core/core/agent-loop.js';

export interface SharedLoopRoundOptions {
  config: Config;
  /** Cancels the round. （ラウンドを中止するシグナル。） */
  signal: AbortSignal;
  /** The signal the batch's tools run under, unless the batch brings one. （バッチ側で指定がない場合に、ツールが実行時に使う中断シグナル。） */
  toolSignal?: AbortSignal;
  /** Leave each result for the turn to record when it sends it. （各結果の記録をループでは行わず、ターン側が送信時に記録するよう任せる。） */
  deferRecording: boolean;
  /** Run the round on the event-bus kernel. （ラウンドをイベントバス方式のカーネル上で実行する。） */
  useEventBus: boolean;
  onModelEvent: NonNullable<AgentLoopHost['onModelEvent']>;
}

/** What the turn hands the round's batch. （ターンがラウンドのバッチに引き渡すもの。） */
export interface SharedLoopBatch {
  executor: AgentLoopToolExecutor;
  /** The provider calls history and the turn already answered. （履歴とターンがすでに応答済みのプロバイダー呼び出し。） */
  handled: Map<string, string>;
  /** The provider ids already answered, which the batch adds to. （応答済みのプロバイダー ID。バッチがここに追記する。） */
  responded: Set<string>;
  /**
   * The signal the batch's tools run under, for a turn that makes one per
   * batch.
   *
   * 日本語
   * バッチごとにシグナルを作るターンのための、バッチ内ツールが実行時に使うシグナル。
   */
  toolSignal?: AbortSignal;
  beforeToolLaunch?: AgentLoopHost['beforeToolLaunch'];
  onToolResult: NonNullable<AgentLoopHost['onToolResult']>;
  getPendingToolSettlement?: () => Promise<void> | undefined;
}

// 【補足】ReturnType<typeof f> は関数 f の戻り値型を取り出す TS のユーティリティ型。
// 戻り値の型を別途宣言せずに再利用できる。
export type SharedLoopRound = ReturnType<typeof startSharedLoopRound>;

/**
 * A round on the shared agent loop (`experimental.unifiedAgentLoop`), its
 * model request and its tool batch in one `runAgentLoop` call, on the
 * event-bus kernel under `experimental.eventBusAgentLoop`.
 *
 * `model` settles once the model round ended, with its calls and stop. The
 * batch waits for the turn to hand it its scheduler with `runBatch` before
 * it processes any call, replays included. A turn that leaves before then
 * must `close` the round, which skips the batch; the first of the two wins.
 * The batch's tools run in the async context of the `runBatch` call, not in
 * the one the round started in.
 *
 * 日本語
 * 共有エージェントループ（`experimental.unifiedAgentLoop`）上の 1 ラウンド。モデル要求とツールバッチを
 * 1 回の `runAgentLoop` 呼び出しで行い、`experimental.eventBusAgentLoop` 有効時はイベントバス方式の
 * カーネル上で実行する。
 *
 * `model` はモデルのラウンドが終わった時点で、その呼び出し一覧と停止理由とともに確定する。
 * バッチは、ターンが `runBatch` でスケジューラーを引き渡すまで、リプレイを含むどの呼び出しも処理しない。
 * それより前に抜けるターンは必ずラウンドを `close` すること（バッチはスキップされる）。
 * `runBatch` と `close` は先に呼ばれた方が優先される。バッチのツールは、ラウンド開始時ではなく
 * `runBatch` を呼んだ時点の非同期コンテキストで実行される。
 *
 * 【補足】処理の流れ:
 * 1. runAgentLoop を maxRounds: 1 で即座に開始する（モデルへのストリーミング要求が走る）。
 * 2. モデル応答が終わると host.onRoundEnd が呼ばれ、endRound で `model` Promise を解決する。
 *    停止理由がある、またはツール呼び出しがなければそこで終了。
 * 3. ツール呼び出しがあれば handedOff（runBatch / close による引き渡し）を待つ。
 *    close により undefined が渡されたら 'surface_ended' を返してループを終わらせる。
 * 4. runBatch で渡された executor がループから呼ばれ、ツールが実行される。
 * 5. runBatch の戻り値は、ループ結果を ToolBatchResult 形式（parts / responses / stop など）に変換したもの。
 */
export function startSharedLoopRound(
  client: LlmClient,
  round: AgentLoopRound,
  options: SharedLoopRoundOptions,
): {
  model: Promise<{
    calls: ToolCallRequestInfo[];
    stop?: AgentLoopStopReason;
  }>;
  runBatch: (batch: SharedLoopBatch) => Promise<ToolBatchResult>;
  close: () => Promise<void>;
} {
  // 【補足】`let x!: T` は「確定代入アサーション」。Promise コンストラクタ内で代入されることを
  // コンパイラに伝える。supply / endRound / failRound は外から Promise を解決するための関数
  // （Java の CompletableFuture.complete に近い使い方）。
  let supply!: (batch: SharedLoopBatch | undefined) => void;
  const handedOff = new Promise<SharedLoopBatch | undefined>(
    (resolve) => (supply = resolve),
  );
  let taken: SharedLoopBatch | undefined;
  // 【補足】重複呼び出し検出用の状態。最初は空で、バッチ引き渡し時にターン側の handled/responded に差し替える。
  const duplicates = {
    handled: new Map<string, string>(),
    responded: new Set<string>(),
  };
  let endRound!: (model: {
    calls: ToolCallRequestInfo[];
    stop?: AgentLoopStopReason;
  }) => void;
  let failRound!: (error: unknown) => void;
  const model = new Promise<{
    calls: ToolCallRequestInfo[];
    stop?: AgentLoopStopReason;
  }>((resolve, reject) => {
    endRound = resolve;
    failRound = reject;
  });
  const run: Promise<AgentLoopResult> = runAgentLoop({
    client,
    config: options.config,
    signal: options.signal,
    toolSignal: options.toolSignal,
    first: round,
    maxRounds: 1,
    duplicates,
    // A cancelled batch keeps its results, which the turn pairs into history.
    // キャンセルされたバッチも結果を保持し、ターン側がそれを履歴に（呼び出しと応答の組として）記録する。
    keepCancelledResults: true,
    deferRecording: options.deferRecording,
    useEventBus: options.useEventBus,
    getPendingToolSettlement: () => taken?.getPendingToolSettlement?.(),
    // 【補足】ループに渡す executor は、引き渡し済みバッチ（taken）の executor に委譲するだけの代理。
    // バッチ側の toolSignal があればそれを優先する。未引き渡しなら空配列で解決。
    executor: {
      run: (requests, signal, hooks) =>
        taken?.executor.run(requests, taken.toolSignal ?? signal, hooks) ??
        Promise.resolve([]),
    },
    host: {
      onModelEvent: options.onModelEvent,
      onRoundEnd: async (_round, { calls, stop }) => {
        endRound({ calls: [...calls], ...(stop ? { stop } : {}) });
        if (stop || calls.length === 0) return undefined;
        taken = await handedOff;
        if (!taken) return 'surface_ended';
        duplicates.handled = taken.handled;
        duplicates.responded = taken.responded;
        return undefined;
      },
      beforeToolLaunch: (request, settled) =>
        taken?.beforeToolLaunch?.(request, settled) ?? true,
      onToolResult: (result) => taken?.onToolResult(result),
    },
  });
  // The kernel can cancel before onRoundEnd if the model stream stalls.
  // モデルのストリームが停滞すると、カーネルは onRoundEnd より前にキャンセルすることがある。
  // 【補足】その場合でも `model` を必ず解決させるため、ここで stop: 'cancelled' として endRound する
  // （既に解決済みなら Promise の性質上 2 回目の resolve は無視される）。ループ自体の失敗は failRound で reject。
  void run.then(({ reason }) => {
    if (reason === 'cancelled') endRound({ calls: [], stop: reason });
  }, failRound);
  return {
    model,
    // 【補足】AsyncLocalStorage.snapshot() は現在の非同期コンテキスト（Java の ThreadLocal に近い値の集合）を
    // 捕捉し、後で同じコンテキスト内で関数を実行できるようにする。これによりツールはラウンド開始時ではなく
    // runBatch 呼び出し時のコンテキストで実行される。
    runBatch: (batch) => {
      const inTurn = AsyncLocalStorage.snapshot();
      supply({
        ...batch,
        executor: {
          run: (requests, signal, hooks) =>
            inTurn(() => batch.executor.run(requests, signal, hooks)),
        },
      });
      return run.then(({ reason, parts, responses, hookStopReason }) => ({
        parts: parts ?? [],
        ...(responses ? { responses } : {}),
        ...(reason === 'next_round' || reason === 'completed'
          ? {}
          : { stop: reason }),
        ...(hookStopReason !== undefined ? { hookStopReason } : {}),
      }));
    },
    close: async () => {
      supply(undefined);
      await run.catch(() => {});
    },
  };
}
