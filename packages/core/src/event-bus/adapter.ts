/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
// Runtime cycle: agent-loop.ts imports runAgentLoopOnBus from this module, and
// this module (plus llm.ts/tool.ts) imports values back from agent-loop.ts. It
// is safe only because every cross-module use sits inside a function body, so
// ESM live bindings resolve lazily after both modules evaluate. Keep it that
// way — no module-scope use of an agent-loop value here, or the cycle becomes a
// TDZ error. (import/no-cycle is not configured to guard this.)
//
// 日本語
// 実行時に循環参照があります。agent-loop.ts はこのモジュールの runAgentLoopOnBus をインポートし、
// このモジュールと llm.ts、tool.ts は agent-loop.ts から値をインポートします。
// モジュールをまたぐ参照はすべて関数本体の中にあるため、
// ESM のライブバインディングによる値の解決は、両モジュールの評価後に行われます。
// ここで agent-loop の値をモジュール直下から参照すると、
// 初期化前の参照でエラー（TDZ）になります。import/no-cycle はこの循環を検査する設定になっていません。
import {
  createSchedulerExecutor,
  defaultDuplicates,
  type AgentLoopOptions,
  type AgentLoopResult,
} from '../core/agent-loop.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { createBusEvent } from './bus.js';
import { createLoopEventRuntime } from './runtime.js';

const debugLogger = createDebugLogger('EVENT_BUS');

/**
 * The event-driven implementation of `runAgentLoop`. It creates the run
 * state, submits `loop.started`, and resolves with the run's result when
 * Conversation publishes `loop.finished` (or rejects when a handler fails,
 * matching the procedural loop's thrown errors). The host callbacks fire
 * from the handlers at the same points as the procedural loop, so surfaces
 * observe no difference.
 *
 * 日本語
 * runAgentLoop のイベント駆動実装です。実行状態を作り、loop.started を発行します。
 * Conversation が loop.finished を発行すると実行結果で解決します。ハンドラーが失敗した場合は、手続き型ループの例外と同じ値で拒否します。
 * ホストのコールバックは手続き型ループと同じ時点でハンドラーから呼ばれるため、利用側から見た挙動は一致します。
 */
export async function runAgentLoopOnBus(
  options: AgentLoopOptions,
): Promise<AgentLoopResult> {
  const { config } = options;
  const duplicates = options.duplicates ?? defaultDuplicates(options.client);
  const executor =
    options.executor ??
    createSchedulerExecutor(config, options.scheduler, options.runtimeView);
  const runId = randomUUID();
  // Execution marker: with QWEN_DEBUG_LOG_FILE on, this line proves a run
  // took the bus path rather than the procedural loop.
  //
  // 日本語
  // QWEN_DEBUG_LOG_FILE が有効なときの実行マーカーです。
  // この行から、手続き型ループを通らずイベントバス経由で実行したことが分かります。
  debugLogger.debug(
    'runAgentLoopOnBus started',
    runId,
    `(prompt ${options.first.promptId})`,
  );
  const runtime = createLoopEventRuntime();
  const state = runtime.store.create({
    runId,
    promptId: options.first.promptId,
    input: options,
    duplicates,
    executor,
    current: options.first,
  });

  let resolve!: (result: AgentLoopResult) => void;
  let reject!: (error: unknown) => void;
  const result = new Promise<AgentLoopResult>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const off = runtime.bus.subscribe(
    'loop',
    ['loop.finished', 'handler.failed'],
    (event) => {
      if (event.type === 'loop.finished') {
        resolve(event.data.result);
      } else if (event.type === 'handler.failed') {
        // Reject with the original value, as the procedural loop throws it.
        // Wrapping it (e.g. new Error(String(error))) can itself throw for a
        // null-prototype or non-stringifiable value and leave the run pending.
        //
        // 日本語
        // 手続き型ループが例外として投げるのと同じ値で拒否します。
        // new Error(String(error)) などで包むと、プロトタイプが null の値や
        // 文字列化できない値では変換自体が失敗し、実行結果が保留のままになります。
        reject(event.data.error);
      }
    },
    { runId },
  );

  const { signal } = options;
  const onAbort = () =>
    runtime.bus.publish(
      createBusEvent('loop.cancelled', state, { reason: 'abort' }),
    );
  try {
    runtime.bus.publish(
      createBusEvent('loop.started', state, { promptId: state.promptId }),
    );
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    return await result;
  } finally {
    signal.removeEventListener('abort', onAbort);
    clearTimeout(state.settleTimer);
    off();
    runtime.store.delete(runId);
    runtime.dispose();
  }
}
