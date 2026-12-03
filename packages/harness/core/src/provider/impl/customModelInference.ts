/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: カスタムプロバイダー（OpenAI 互換 / Anthropic / Gemini 等）への 1 回の
// 推論リクエストを「失敗したら安全な範囲で再試行（replay）する」ストリームとしてラップする。
// - 呼び出し元: customModelProvider.ts の CustomModelProvider.stream()、qoder/qoderProvider.ts。
// - transport（provider/transport/impl/*）は「1 回分のプロトコル変換」しか担当しない。再試行の判断・
//   指数バックオフ・最初のペイロード待ちタイムアウト・空応答の再送はすべてこのファイルが担う。
// - 重要な設計: 利用者（UI やエージェントループ）に一度でも本文やツール呼び出しを見せた後は、
//   再試行すると出力が二重になるため再試行しない。思考（reasoning）だけ見せた段階なら限定回数だけ再試行する。

import {
  ClientError,
  INCOMPLETE_STREAM_CODE,
  toClientError,
} from '../../client/clientError.js';
import { createModelStreamFirstPayloadTimeoutError } from '../../client/utils/modelStreamTimeouts.js';
import type { CustomClient } from '../../client/customClient.js';
import {
  isTlsCertificateValidationFailure,
  readNetworkFailurePhase,
} from '../../client/utils/networkUtils.js';
import {
  EmptyAssistantCompletionError,
  validateAssistantCompletion,
} from '../../model-request/empty-assistant-completion.js';
import { SINGLE_REQUEST_FORK } from '../../model-request/request-scope.js';
import { nextRetryDelay } from '../../utils/backoff.js';
import { delay } from '../../utils/delay.js';
import { isAbortErrorDeep } from '../../utils/errors.js';
import { composeAbortSignals, disableKeepAlive } from '../../utils/fetch.js';
import { isProtocolLimitError } from '../../utils/protocol-limits.js';
import { isStaleConnectionError } from '../../utils/retry.js';
import { runLogger } from '../../utils/runLogger.js';
import type { ModelPartialMessage } from '../aggregate/modelPartialMessage.js';
import type {
  ModelCompleteEvent,
  ModelMessage,
} from '../event/modelCompleteEvent.js';
import type { ModelStreamEvent } from '../event/modelStreamEvent.js';
import {
  ModelInferenceError,
  type ModelInferenceErrorClassifier,
  type ModelInferenceErrorDetail,
} from '../modelInferenceError.js';
import type { ModelStreamRequest } from '../modelStreamRequest.js';
import type { ModelStreamResponse } from '../modelStreamResponse.js';
import { createModelStreamResponse } from '../modelStreamResponseFactory.js';
import type { ModelTransport } from '../transport/modelTransport.js';

type Event = ModelStreamEvent | ModelCompleteEvent;
// 【補足】利用者向けキュー（items）に積む要素。通常イベント / 終端エラー / 正常終了の 3 種類。
type Item = { event: Event } | { error: unknown } | { done: true };

// 【補足】再試行回数の上限。全体の試行回数、「思考だけ出た後」の再試行回数、空応答の再送回数を個別に制限する。
const MAX_INFERENCE_ATTEMPTS = 5;
const MAX_REASONING_ONLY_RETRIES = 2;
const MAX_EMPTY_COMPLETION_REPLAYS = 2;

/** Provider 层重放同一请求；Transport 只负责单次协议映射，每次尝试独立聚合。 */
// （上の中国語コメントの訳）同じリクエストの再送は Provider 層で行う。Transport は 1 回分のプロトコル変換
// だけを担当し、各試行の結果は独立して集約する。
// 【補足】戻り値 ModelStreamResponse は次の 4 つを持つ:
//   - events: 利用者が `for await` で読むイベント列（再試行の境界は隠蔽され、1 本のストリームに見える）
//   - completed: 最終メッセージで解決する Promise（失敗時は reject）
//   - partial: 失敗・中断時点までの途中結果で解決する Promise
//   - cancel(): 呼び出し側からの中断
// 処理の流れ:
//   1. 呼び出し元の AbortSignal と内部 controller を合成した signal を作る
//   2. drive() を非同期で起動し、試行ごとに transport.stream() を呼んで集約する
//   3. 最初のペイロード（中身のあるイベント）が来るまではイベントを pending に溜めて外に出さない
//   4. 失敗時は「外に出した内容」に応じて再試行可否を判定し、可能ならバックオフ後に 2 へ戻る
//   5. 成功時は溜めたイベント → 終端イベントの順に流し、completed/partial を解決する
export function createRetryingCustomInference(
  transport: ModelTransport,
  client: CustomClient,
  request: ModelStreamRequest,
  classify: ModelInferenceErrorClassifier,
  {
    firstPayloadTimeoutMs,
    canRetry,
  }: {
    firstPayloadTimeoutMs?: number;
    /** Returning false vetoes a retry allowed by the default policy. （false を返すと、既定ポリシーで許可された再試行を拒否できる） */
    canRetry?: (failure: ModelInferenceErrorDetail) => boolean;
  } = {},
): ModelStreamResponse {
  // 【補足】すでに中断済みなら即座に例外を投げる（無駄な通信をしない）。
  request.control?.signal?.throwIfAborted();
  const controller = new AbortController();
  // 【補足】呼び出し元の signal と、cancel() 用の内部 controller のどちらが abort されても止まるよう合成する。
  const combined = composeAbortSignals(
    request.control?.signal
      ? [request.control.signal, controller.signal]
      : [controller.signal],
  );
  const signal = combined.signal;
  // 【補足】producer（drive）と consumer（events イテレーター）をつなぐ簡易キュー。
  // wake は consumer が待機中のときに起こすためのコールバック（Java の wait/notify に近い役割）。
  const items: Item[] = [];
  let wake: (() => void) | undefined;
  let current: ModelStreamResponse | undefined;
  // 【補足】settled=全体が成功/失敗で確定したか、exposed=利用者に一度でもイベントを渡したか
  // （エラーの phase を before_output / after_output に分けるのに使う）。
  let settled = false;
  let exposed = false;
  let reasoningRetries = 0;
  let emptyRetries = 0;
  // 【補足】`!`（definite assignment assertion）は「Promise コンストラクタ内で必ず代入される」ことを
  // コンパイラに伝える記法。resolve/reject を外から呼べるよう変数に取り出している（Deferred パターン）。
  let resolveCompleted!: (message: ModelMessage) => void;
  let rejectCompleted!: (error: unknown) => void;
  let resolvePartial!: (message: ModelPartialMessage) => void;
  const completed = new Promise<ModelMessage>((resolve, reject) => {
    resolveCompleted = resolve;
    rejectCompleted = reject;
  });
  const partial = new Promise<ModelPartialMessage>((resolve) => {
    resolvePartial = resolve;
  });
  const publish = (item: Item) => {
    items.push(item);
    wake?.();
  };
  const forward = (event: Event) => {
    exposed = true;
    publish({ event });
  };
  // 【補足】任意のエラーを、上位が扱える ModelInferenceError に正規化する。中断（AbortError）はそのまま返す。
  // phase には「利用者に出力を見せる前/後どちらで失敗したか」を記録し、上位の再試行判断に使わせる。
  const contractError = (error: unknown): unknown => {
    if (isAbortErrorDeep(error)) return error;
    const detail: ModelInferenceErrorDetail =
      error instanceof ModelInferenceError
        ? error
        : error instanceof EmptyAssistantCompletionError
          ? { kind: 'unknown' as const, code: error.code }
          : classify(
              toClientError(error, { operation: 'inference.custom.stream' }),
            );
    return new ModelInferenceError(
      detail.message ??
        (error instanceof Error ? error.message : String(error)),
      {
        ...detail,
        phase: exposed ? 'after_output' : 'before_output',
        cause:
          error instanceof ModelInferenceError ? (error.cause ?? error) : error,
      },
    );
  };
  const cleanup = () => {
    signal.removeEventListener('abort', onAbort);
    combined.cleanup();
  };
  // 【補足】全体を失敗で確定させる。一度だけ実行され（settled で二重実行を防止）、進行中の試行を
  // キャンセルし、completed を reject、キューにエラーを積み、partial には途中結果（無ければ空）を渡す。
  // direct=true は中断理由をそのまま伝える場合（ModelInferenceError に包まない）。
  const fail = async (error: unknown, direct = false) => {
    if (settled) return;
    settled = true;
    cleanup();
    void current?.cancel?.(error);
    const terminal = direct ? error : contractError(error);
    rejectCompleted(terminal);
    publish({ error: terminal });
    resolvePartial(
      current
        ? await current.partial
        : {
            messageId: '',
            model: request.resolution.model.key,
            blocks: [],
            openBlocks: new Map(),
          },
    );
  };
  const onAbort = () => {
    void fail(signal.reason, true);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();

  // 【補足】試行ループ本体。戻り値を待たずに `void drive()` で起動し、結果はキューと Promise で伝える。
  const drive = async () => {
    try {
      for (let attempt = 1; !settled; attempt++) {
        signal.throwIfAborted();
        // 【補足】試行ごとの状態:
        //   sourceEnded  = transport のストリームが（エラーなく）最後まで流れたか
        //   sawStop      = message_stop を受け取ったか（無ければ途中切断とみなす）
        //   hadPayload   = 中身のあるイベントを受け取ったか
        //   unsafePayload= 本文・ツール呼び出し・拒否など「再試行すると重複する」内容を受け取ったか
        //   deliveredTool= 完成した tool_use ブロックを渡したか（ツールが実行され得るので再試行不可）
        let sourceEnded = false;
        let sawStop = false;
        let hadPayload = false;
        let unsafePayload = false;
        let deliveredTool = false;
        // 【補足】pending=最初のペイロードまで溜めておくイベント、terminals=成功確定まで保留する終端イベント。
        const pending: Event[] = [];
        const terminals: Event[] = [];
        // 【補足】最初のペイロード待ちタイムアウト専用の AbortController。全体の signal と合成して試行に渡す。
        const startup = new AbortController();
        const attemptSignal = composeAbortSignals([signal, startup.signal]);
        const input = {
          ...request,
          control: { ...request.control, signal: attemptSignal.signal },
        };
        const timer =
          firstPayloadTimeoutMs === undefined
            ? undefined
            : setTimeout(() => {
                startup.abort(
                  createModelStreamFirstPayloadTimeoutError(
                    'inference.custom.stream',
                  ),
                );
              }, firstPayloadTimeoutMs);
        // 【補足】unref() は「このタイマーだけが残っていても Node.js プロセスの終了を妨げない」設定。
        timer?.unref?.();
        // 【補足】transport のストリームを包む async generator。最後まで流れ切ったら sourceEnded を立てる。
        const source = (async function* () {
          yield* transport.stream(client, input);
          sourceEnded = true;
        })();
        current = createModelStreamResponse(source, undefined, (error) =>
          classify(
            toClientError(error, { operation: 'inference.custom.stream' }),
          ),
        );
        // 【補足】未処理の Promise rejection 警告を防ぐため、空の catch を付けておく（実際の扱いは下の try 内）。
        void current.completed.catch(() => undefined);
        try {
          for await (const event of current.events) {
            if (settled) return;
            const payload = classifyPayload(event);
            if (payload) {
              hadPayload = true;
              clearTimeout(timer);
            }
            if (payload === 'unsafe') unsafePayload = true;
            if (
              event.type === 'content_block_complete' &&
              event.block.type === 'tool_use'
            )
              deliveredTool = true;
            if (event.type === 'message_stop') sawStop = true;
            if (
              event.type === 'message_delta' ||
              event.type === 'message_complete' ||
              event.type === 'message_stop'
            )
              terminals.push(event);
            else pending.push(event);
            // 【補足】ペイロードが来るまでは外に出さない（空振りの試行で message_start などを
            // 利用者に見せないため）。一度来たら溜めた分も含めて逐次流す。
            if (hadPayload) while (pending.length) forward(pending.shift()!);
          }
          // 【補足】ストリーム終了後の検証: message_stop と停止理由が揃っていなければ途中切断扱い、
          // さらに validateAssistantCompletion で「空の応答」でないかを確認する（空なら例外 → 再送候補）。
          const result = await current.completed;
          if (!sawStop || !result.stopReason) throw incompleteStream();
          validateAssistantCompletion(input, result, transport.protocol);
          while (pending.length) forward(pending.shift()!);
          for (const event of terminals) forward(event);
          settled = true;
          cleanup();
          resolvePartial(await current.partial);
          resolveCompleted(result);
          publish({ done: true });
          return;
        } catch (caught) {
          clearTimeout(timer);
          if (settled) return;
          const snapshot = await current.partial;
          // 正常 EOF 缺少终态属于截断；其他聚合/解析错误仍按 protocol 处理。
          // （上の中国語コメントの訳）正常に EOF まで来たのに終端状態が無いのは「途中切断」とみなす。
          // それ以外の集約/パースエラーは従来どおり protocol エラーとして扱う。
          // 【補足】エラーの決定順: 最初のペイロード待ちタイムアウト → 途中切断 → 捕まえた例外そのもの。
          const error = startup.signal.aborted
            ? startup.signal.reason
            : sourceEnded && (!sawStop || !snapshot.stopReason)
              ? incompleteStream()
              : caught;
          // Single-request forks get one attempt, including empty completions.
          // 単発リクエストのフォーク（SINGLE_REQUEST_FORK）は、空応答を含めて 1 回しか試行しない。
          if (SINGLE_REQUEST_FORK in input) {
            await fail(error);
            return;
          }
          // 【補足】再送して安全か（replaySafe）の判定:
          //   - ツール呼び出しを既に渡していたら不可
          //   - 空応答なら空応答再送の上限内なら可
          //   - それ以外は「何も出していない」か「思考だけ出した（上限内）」なら可
          // さらに試行回数上限・拒否/上限停止・エラー種別・待ち時間の有無で最終判断する。
          const empty = error instanceof EmptyAssistantCompletionError;
          const reasoningOnly = hadPayload && !unsafePayload;
          const replaySafe =
            !deliveredTool &&
            (empty
              ? emptyRetries < MAX_EMPTY_COMPLETION_REPLAYS
              : !hadPayload ||
                (reasoningOnly &&
                  reasoningRetries < MAX_REASONING_ONLY_RETRIES));
          const waitMs = nextRetryDelay(error, attempt);
          if (
            attempt >= MAX_INFERENCE_ATTEMPTS ||
            !replaySafe ||
            snapshot.stopReason === 'refusal' ||
            snapshot.stopReason === 'max_tokens' ||
            !isRetryable(error, classify, canRetry) ||
            waitMs === undefined
          ) {
            await fail(error);
            return;
          }
          if (empty) emptyRetries++;
          else if (reasoningOnly) reasoningRetries++;
          // 【補足】使い回した古い Keep-Alive 接続が原因のエラーなら、以降は Keep-Alive を無効化して新規接続させる。
          if (isStaleConnectionError(error)) disableKeepAlive();
          runLogger.debug('[custom-model-retry] replaying inference', {
            attempt,
            reasoningRetries,
            emptyRetries,
            delayMs: waitMs,
          });
          // 分段等待，避免服务端的大 Retry-After 溢出运行时定时器。
          // （上の中国語コメントの訳）分割して待機し、サーバーが返す大きな Retry-After 値で
          // ランタイムのタイマーがオーバーフローしないようにする。
          // 【補足】setTimeout は約 24.8 日（2^31-1 ms）を超えると即時発火してしまうため、30 秒刻みで待つ。
          for (let remaining = waitMs; remaining > 0; ) {
            const chunk = Math.min(remaining, 30_000);
            await delay(chunk, signal);
            remaining -= chunk;
          }
        } finally {
          clearTimeout(timer);
          attemptSignal.cleanup();
        }
      }
    } catch (error) {
      await fail(error);
    }
  };
  void drive();
  // 【補足】利用者向けのイベント列。キューが空なら wake で起こされるまで待ち、エラー要素なら throw、
  // done 要素なら終了する。`[Symbol.asyncIterator]` を実装すると `for await` で回せる（Java の Iterable 相当）。
  return {
    events: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          while (!items.length) {
            if (settled) return;
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
          wake = undefined;
          const item = items.shift()!;
          if ('error' in item) throw item.error;
          if ('done' in item) return;
          yield item.event;
        }
      },
    },
    completed,
    partial,
    cancel(reason = new DOMException('Aborted', 'AbortError')) {
      if (!settled) controller.abort(reason);
    },
  };
}

function incompleteStream(): ClientError {
  return new ClientError('Model stream ended before completion', {
    code: INCOMPLETE_STREAM_CODE,
  });
}

// 【補足】エラーが再試行対象かを判定する。
//   - 中断・プロトコル上限（リクエストサイズ超過等）・TLS 証明書エラーは再試行しても無駄なので不可
//   - 空応答は可
//   - サーバーエラー（5xx）・レート制限（429）は可、protocol エラーや canRetry が false なら不可
//   - ネットワーク系はどの段階（phase）で失敗したかで判断: 接続確立前後や応答待ちの失敗は可、
//     リクエスト組み立て失敗などは不可
function isRetryable(
  error: unknown,
  classify: ModelInferenceErrorClassifier,
  canRetry?: (failure: ModelInferenceErrorDetail) => boolean,
): boolean {
  if (
    isAbortErrorDeep(error) ||
    isProtocolLimitError(error) ||
    isTlsCertificateValidationFailure(error)
  )
    return false;
  if (error instanceof EmptyAssistantCompletionError) return true;
  const detail = error instanceof ModelInferenceError ? error : classify(error);
  if (detail.kind === 'protocol' || canRetry?.(detail) === false) return false;
  if (detail.kind === 'server' || detail.kind === 'rate_limited') return true;
  if (detail.kind !== 'unknown' && detail.kind !== 'network') return false;
  const phase = readNetworkFailurePhase(error);
  if (['request_build', 'protocol', 'abort'].includes(phase)) return false;
  if (
    ['dns', 'proxy_connect', 'connect', 'tls', 'request_write'].includes(phase)
  )
    return true;
  return (
    detail.kind === 'network' ||
    [
      'response_headers',
      'first_byte',
      'first_event',
      'first_payload',
      'stream_idle',
      'body',
      'timeout',
    ].includes(phase)
  );
}

/** 与重放保护一致：正文、工具名/参数和拒绝信号都不能当作仅思考内容。 */
// （上の中国語コメントの訳）再送保護と同じ基準: 本文・ツール名/引数・拒否シグナルは「思考だけの内容」とはみなさない。
// 【補足】戻り値: 'unsafe'=再送すると重複する内容、'reasoning'=思考系のみ（限定的に再送可）、
// undefined=中身の無いイベント（message_start や空 delta など）。
function classifyPayload(event: Event): 'unsafe' | 'reasoning' | undefined {
  if (event.type === 'content_block_start') {
    const block = event.contentBlock;
    if (block.type === 'tool_use' && block.name.length > 0) return 'unsafe';
    if (
      (block.type === 'redacted_thinking' && block.data.length > 0) ||
      ((block.type === 'thinking' || block.type === 'redacted_thinking') &&
        block.reasoning !== undefined)
    )
      return 'reasoning';
  } else if (event.type === 'content_block_delta') {
    const delta = event.delta;
    if (
      (delta.type === 'text_delta' && delta.text.length > 0) ||
      (delta.type === 'input_json_delta' && delta.partial_json.length > 0)
    )
      return 'unsafe';
    if (
      (delta.type === 'thinking_delta' && delta.thinking.length > 0) ||
      (delta.type === 'signature_delta' && delta.signature.length > 0)
    )
      return 'reasoning';
  } else if (
    event.type === 'message_delta' &&
    event.delta.stopReason === 'refusal'
  )
    return 'unsafe';
  return undefined;
}
