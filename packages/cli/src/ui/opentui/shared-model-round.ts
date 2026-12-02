/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenTUI のライブセッション（live-session.ts）が、core の共有エージェントループ
// （packages/core/src/core/agent-loop.ts の runAgentLoop、設定 `experimental.unifiedAgentLoop`）を使って
// 「モデルへの 1 回のリクエスト（ラウンド）＋そのツール呼び出しのバッチ実行」を行うための橋渡し。
// 主な呼び出し元: live-session.ts のターン処理（共有ループ有効時に sharedModelRound() を呼ぶ）。
// 難しい点: runAgentLoop は「ループが主導権を持ってイベントを host に押し付ける（push）」設計だが、
// ターン側は「イベントを 1 つずつ取りに行く（pull、非同期イテレーター）」設計。両者を、
// 1 イベントずつ受け渡しを待ち合わせる（ハンドシェイク）ことで接続している。
import type {
  Config,
  LlmClient,
  ServerLlmStreamEvent,
  ToolCallRequestInfo,
  ToolCallResponseInfo,
} from '@qwen-code/qwen-code-core';
import {
  runAgentLoop,
  type AgentLoopDuplicateState,
  type AgentLoopResult,
  type AgentLoopRound,
  type AgentLoopStopReason,
  type AgentLoopToolExecutor,
  type ToolBatchResult,
} from '@qwen-code/qwen-code-core/core/agent-loop.js';

/** What a shared model round leaves for the turn once its events ran out. （共有モデルラウンドのイベントが尽きた後、ターンに残す結果） */
export interface SharedModelRoundResult {
  /** The calls to run: those of the attempt no retry or fallback replaced. （実行すべきツール呼び出し。リトライやフォールバックで置き換えられなかった試行のもの） */
  calls: ToolCallRequestInfo[];
  /** Set when the round must not run its calls, e.g. a detected loop. （ラウンドが呼び出しを実行してはならない場合に設定される。例: ループ検出） */
  stop?: AgentLoopStopReason;
}

// 【補足】sharedModelRound() のオプション。
export interface SharedRoundOptions {
  config: Config;
  /** The calls history and the turn already answered. （呼び出し履歴と、ターンがすでに応答済みのもの。重複呼び出しの検出に使う） */
  duplicates: AgentLoopDuplicateState;
  /** Run the round on the event-bus kernel. （ラウンドをイベントバス方式のカーネルで実行するか） */
  useEventBus: boolean;
  /**
   * After the turn hands off its executor, before the batch reads `duplicates`.
   *
   * 日本語
   * ターンが実行器（executor）を引き渡した後、バッチが `duplicates` を読む前に呼ばれるフック。
   */
  beforeBatch(): void;
}

/** The live turn ended the round before its events ran out. （イベントが尽きる前に、ライブのターン側がラウンドを終了させたことを表すエラー） */
class SharedModelRoundClosed extends Error {
  constructor() {
    super('The live turn closed the shared model round');
  }
}

/**
 * A round on the shared agent loop (`experimental.unifiedAgentLoop`), its
 * model request and its tool batch in one `runAgentLoop` call, on the
 * event-bus kernel under `experimental.eventBusAgentLoop`. The turn reads
 * the model round as an event stream: the loop sends the round, collects its
 * tool calls, drops those of an attempt a retry or fallback replaced, and
 * turns the client's terminal events into a stop reason.
 *
 * Each event waits until the turn took it, as the client's own stream does,
 * so the turn handles the round at the same pace as before. A turn that
 * stops reading ends the round, which closes the client's stream. `result`
 * is set once the events ran out.
 *
 * The batch waits for the turn to hand off its scheduler with `runBatch`
 * before processing any calls, including replays. A turn that leaves
 * before handing it off must `close` the round to skip the batch.
 *
 * 日本語
 * 共有エージェントループ（`experimental.unifiedAgentLoop`）上の 1 ラウンド。モデルへのリクエストと
 * そのツールバッチを 1 回の `runAgentLoop` 呼び出しで行い、`experimental.eventBusAgentLoop` 下では
 * イベントバス方式のカーネルで動く。ターンはモデルのラウンドをイベントストリームとして読む。
 * ループはラウンドを送信し、ツール呼び出しを集め、リトライやフォールバックで置き換えられた試行の呼び出しを捨て、
 * クライアントの終端イベントを停止理由（stop reason）に変換する。
 *
 * 各イベントは、クライアント自身のストリームと同様に、ターンが受け取るまで待つ。したがってターンは
 * 以前と同じペースでラウンドを処理する。読むのをやめたターンはラウンドを終わらせ、それによって
 * クライアントのストリームも閉じられる。`result` はイベントが尽きた時点で設定される。
 *
 * バッチは、ターンが `runBatch` で自分のスケジューラーを引き渡すまで、リプレイも含めどの呼び出しも
 * 処理せずに待つ。引き渡す前に離脱するターンは、`close` でラウンドを閉じてバッチを飛ばさなければならない。
 *
 * 【補足】戻り値:
 *   - events: モデルのストリームイベント（for await で読む）
 *   - result: イベントが尽きた後のツール呼び出し一覧・停止理由（それまでは undefined）
 *   - answered: 実行せずに応答された呼び出し（リプレイ・重複など）の一覧
 *   - runBatch: ターン側の実行器を渡してツールバッチを走らせ、その結果を返す
 *   - close: ラウンドを途中で閉じる（バッチを実行しない）
 */
export function sharedModelRound(
  client: LlmClient,
  round: AgentLoopRound,
  signal: AbortSignal,
  options: SharedRoundOptions,
): {
  events: AsyncIterable<ServerLlmStreamEvent>;
  result: () => SharedModelRoundResult | undefined;
  answered: Array<{
    request: ToolCallRequestInfo;
    response: ToolCallResponseInfo;
  }>;
  runBatch: (executor: AgentLoopToolExecutor) => Promise<ToolBatchResult>;
  close: () => Promise<void>;
} {
  // 【補足】イベントバス方式のときだけ、ターン側が読むのをやめたことをループに伝えるための
  // 専用 AbortController（consumer）を作り、外部の signal と AbortSignal.any で合成する。
  const consumer = options.useEventBus ? new AbortController() : undefined;
  const runSignal = consumer
    ? AbortSignal.any([signal, consumer.signal])
    : signal;
  let result: SharedModelRoundResult | undefined;
  let run: Promise<AgentLoopResult> | undefined;
  let runSettled = false;
  // 【補足】executor は「ターンが runBatch で実行器を渡すまで解決しない」Promise（deferred パターン）。
  // `let supply!:` の `!` は「後で必ず代入される」ことを TypeScript に伝える明確な代入アサーション。
  // undefined が渡されたら「バッチを実行しない」の意味になる。
  let supply!: (executor: AgentLoopToolExecutor | undefined) => void;
  const executor = new Promise<AgentLoopToolExecutor | undefined>(
    (resolve) => (supply = resolve),
  );
  const answered: Array<{
    request: ToolCallRequestInfo;
    response: ToolCallResponseInfo;
  }> = [];
  const abortConsumer = (error: SharedModelRoundClosed) => {
    if (run && !runSettled && !result) consumer?.abort(error);
  };
  // 【補足】ループからの push をターンへの pull に変換する非同期ジェネレーター。
  //   - ループの onModelEvent が呼ばれると、イベントを offered に置き、待機中のジェネレーターを wake で起こす。
  //     onModelEvent が返す Promise は、ジェネレーターがイベントを yield し終えて take() するまで解決しない
  //     （＝ターンが受け取るまでループが次へ進まない背圧（backpressure））。
  //   - ラウンド終了（onRoundEnd）で result を設定し done にする。
  //   - ターンが途中で読むのをやめると finally でラウンドを閉じ、保留中のイベントを refuse する。
  async function* events(): AsyncGenerator<ServerLlmStreamEvent> {
    interface Offer {
      event: ServerLlmStreamEvent;
      take: () => void;
      refuse: (error: Error) => void;
    }
    let offered: Offer | undefined;
    let wake: (() => void) | undefined;
    let closed = false;
    let done = false;
    let failure: { error: unknown } | undefined;
    run = runAgentLoop({
      client,
      config: options.config,
      signal: runSignal,
      toolSignal: signal,
      first: round,
      maxRounds: 1,
      duplicates: options.duplicates,
      // Esc keeps the results, which the turn pairs into history.
      // Esc で中断しても結果は保持する。ターンがそれを（呼び出しと対にして）履歴に入れる。
      keepCancelledResults: true,
      // The turn records the results only while it is current.
      // 結果の記録はターン側が行い、それも自分が現在のターンである間だけ行う。
      deferRecording: true,
      useEventBus: options.useEventBus,
      executor: {
        run: async (requests, runSignal, hooks) =>
          (await executor)?.run(requests, runSignal, hooks) ?? [],
      },
      host: {
        onModelEvent: (event) =>
          new Promise<void>((take, refuse) => {
            if (closed || consumer?.signal.aborted) {
              refuse(new SharedModelRoundClosed());
              return;
            }
            offered = { event, take, refuse };
            wake?.();
          }),
        // 【補足】ラウンド終了時: ターン側が既に読むのをやめていれば（consumer が中断済み）'surface_ended' で打ち切る。
        // そうでなければ呼び出し一覧と停止理由を result に保存し、停止理由があるか呼び出しが無ければそのまま終了。
        // ターンが実行器を渡さなかった（undefined）かループの実行が既に終了していれば 'surface_ended' で打ち切り、
        // それ以外は beforeBatch() を呼んでバッチ実行へ進む。
        onRoundEnd: async (_round, model) => {
          if (consumer?.signal.aborted) return 'surface_ended';
          result = {
            calls: [...model.calls],
            ...(model.stop ? { stop: model.stop } : {}),
          };
          done = true;
          wake?.();
          if (model.stop || model.calls.length === 0) return;
          if (!(await executor) || runSettled) return 'surface_ended';
          options.beforeBatch();
          return undefined;
        },
        // 【補足】実行（executed）以外の結果（replayed/skipped/duplicate）だけを answered に積む。
        // 【推測】実行されたものはターン側の実行器が自分で把握しているため。
        onToolResult: ({ request, response, origin }) => {
          if (origin !== 'executed') answered.push({ request, response });
        },
      },
    });
    const settled = () => {
      runSettled = true;
      done = true;
      wake?.();
    };
    // 【補足】`void` は Promise を意図的に待たない（floating promise の lint 回避）ことを示す。
    // ラウンド終了前にループ自体が失敗した場合だけ failure に保存し、後でジェネレーターから throw する。
    void run.then(settled, (error: unknown) => {
      if (!result && !(error instanceof SharedModelRoundClosed))
        failure = { error };
      settled();
    });
    let taking: Offer | undefined;
    try {
      for (;;) {
        if (!offered && !done)
          await new Promise<void>((resolve) => (wake = resolve));
        wake = undefined;
        if (offered) {
          taking = offered;
          offered = undefined;
          yield taking.event;
          taking.take();
          taking = undefined;
          continue;
        }
        // The round ended; its batch waits for the turn.
        // ラウンドが終わった。バッチはターン側（runBatch の呼び出し）を待っている。
        if (result) return;
        // The run settled before the round ended.
        // ラウンドが終わる前にループの実行自体が終了した。
        await run.catch(() => {});
        if (failure) throw failure.error;
        return;
      }
    } finally {
      // 【補足】ラウンドが終わる前にジェネレーターを抜けた（ターンが break した・例外）場合の後始末:
      // 以後のイベントを拒否し、ループを中断し、受け渡し途中のイベントを refuse し、バッチを実行しないよう
      // supply(undefined) してから、ループの終了を待つ。
      if (!result) {
        closed = true;
        const error = new SharedModelRoundClosed();
        abortConsumer(error);
        (taking ?? offered)?.refuse(error);
        supply(undefined);
        await run.catch(() => {});
      }
    }
  }
  const stream = events();
  return {
    events: consumer
      ? {
          [Symbol.asyncIterator]: () => ({
            next: () => stream.next(),
            return: () => {
              // A generator's return waits behind any pending next call.
              // ジェネレーターの return は、保留中の next 呼び出しの後ろで待たされる。
              // 【補足】そのため return を呼ぶ前に consumer を abort し、ループ側から待機を解除させる。
              abortConsumer(new SharedModelRoundClosed());
              return stream.return(undefined);
            },
          }),
        }
      : stream,
    result: () => result,
    answered,
    // 【補足】ターンの実行器を渡してバッチを開始し、ループ全体の結果を ToolBatchResult 形式に変換して返す。
    // 'next_round' や 'completed' は正常終了なので stop を付けない。
    runBatch: (batchExecutor) => {
      supply(batchExecutor);
      return run!.then(({ reason, parts, responses, hookStopReason }) => ({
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
      if (consumer && run && !result) {
        abortConsumer(new SharedModelRoundClosed());
        await stream.return(undefined);
      }
      await run?.catch(() => {});
    },
  };
}
