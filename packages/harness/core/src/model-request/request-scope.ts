/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { SystemMessage } from '../protocol/transcript/message.js';
import type { ModelRequestObservation, ModelRequestObserver } from './types.js';

// 【補足】このファイルの役割:
// 1 回のモデルリクエスト（sessionId / requestSetId / requestId の 3 つ組で識別）ごとに、
// プロセス内の「イベント配信路（pub/sub）」を提供する。LLM への通信そのものには一切関与せず、
// 観測・進捗表示・後片付けのための制御面（control plane）だけを担う。
//   - observation: リクエストの計測記録の購読/発行（onModelRequestObservation / publish...）。
//     発行側は core/model-request-execution.ts など、購読側は event-bus/llm/inference-round.ts など。
//   - recovery: リトライ待ち・再送などの回復イベントの購読/発行。
//   - progress: 推論待ち中に UI へ流す SystemMessage（進捗）の発行と、推論ストリームへの合流
//     （mergeModelRequestProgress。event-bus/llm/inference-round.ts から呼ばれる）。
//   - scope end: ターンやセッションの終了時の後片付け通知（endModelRequestScope。
//     event-bus/conversation/conversation-handler.ts などから呼ばれる）。
// 共通方針: 購読者のバグや例外が、推論や他の購読者に影響しないようにすべて握りつぶす。

/** In-process only. The provider may copy the request, but JSON transports never serialize symbol keys. （プロセス内専用。プロバイダーがリクエストをコピーすることはあるが、JSON の通信では Symbol キーは決してシリアライズされない） */
// 【補足】「1 回だけ試行する単発フォーク（例: プロンプト候補の予測）」のリクエストに付ける目印。
// Symbol.for はグローバルな Symbol レジストリから同じ名前の Symbol を取得するので、
// 別モジュールで作っても同一になる。Symbol キーのプロパティは JSON.stringify で消えるため、
// 外部 API に漏れない。`SINGLE_REQUEST_FORK in request` で判定する。
export const SINGLE_REQUEST_FORK = Symbol.for(
  'cli.prompt_suggestion.single_attempt',
);
/** @deprecated Use SINGLE_REQUEST_FORK. Both exports identify the same request. （非推奨: SINGLE_REQUEST_FORK を使うこと。どちらも同じリクエストを識別する） */
export { SINGLE_REQUEST_FORK as PREDICTION_FORK_REQUEST };

/** In-process control plane; never part of provider messages or wire JSON. （プロセス内の制御用。プロバイダーへのメッセージや通信 JSON には決して含めない） */
// 【補足】リクエストを識別する 3 つ組: セッション ID / リクエストセット ID（1 ターン分など、
// リトライを含む一連のリクエストのまとまり）/ リクエスト ID。
export interface ModelRequestProgressIdentity {
  readonly sessionId: string;
  readonly requestSetId: string;
  readonly requestId: string;
}

// 【補足】識別子キー → 購読者集合 の Map。キーは key() が作る JSON 文字列。
const observationListeners = new Map<string, Set<ModelRequestObserver>>();

/** The key uses the initial scope IDs; records may contain later attempt IDs. （キーには最初のスコープ ID を使う。記録自体には後続の試行（リトライ）の ID が入ることがある） */
// 【補足】購読を登録し、購読解除用の関数を返す（Java のリスナー登録 + Closeable に近い）。
// 例外が起きても登録処理は失敗を外に出さず、何もしない解除関数を返す。
export function onModelRequestObservation(
  identity: ModelRequestProgressIdentity,
  observer: ModelRequestObserver,
): () => void {
  try {
    const id = key(identity);
    const subscribers = observationListeners.get(id) ?? new Set();
    // Each registration owns its unsubscribe, even for the same observer.
    // （同じ observer を 2 回登録しても、登録ごとに独立した解除ができるよう、毎回ラッパー関数を作る。
    // Set は同一参照を 1 つにまとめてしまうため）
    const listener: ModelRequestObserver = (record) => observer(record);
    subscribers.add(listener);
    observationListeners.set(id, subscribers);
    return () => {
      subscribers.delete(listener);
      if (!subscribers.size) observationListeners.delete(id);
    };
  } catch {
    return () => {};
  }
}

// 【補足】購読者がいるかどうか。いなければ発行側は記録の組み立て自体を省略できる。
export function hasModelRequestObservationListeners(
  identity: ModelRequestProgressIdentity,
): boolean {
  try {
    return (observationListeners.get(key(identity))?.size ?? 0) > 0;
  } catch {
    return false;
  }
}

/** Observation callbacks never participate in Provider or transport control. （観測コールバックは、プロバイダーや通信の制御には決して関与しない） */
// 【補足】購読者全員に記録を配る。配信中に購読解除されても安全なよう、Set を配列にコピーしてから回す。
// 購読者が async 関数で Promise を返した場合も、reject を catch して未処理拒否にしない。
export function publishModelRequestObservation(
  identity: ModelRequestProgressIdentity,
  observation: ModelRequestObservation,
): void {
  try {
    for (const observer of [
      ...(observationListeners.get(key(identity)) ?? []),
    ]) {
      try {
        const result = observer(observation) as unknown;
        if (result instanceof Promise) void result.catch(() => {});
      } catch {
        // A broken subscriber must not suppress another subscriber or request.
        // （壊れた購読者が、他の購読者やリクエストを止めてはならない）
      }
    }
  } catch {
    // Invalid diagnostic identity or listener access cannot change inference.
    // （診断用の識別子が不正だったりリスナーへのアクセスが失敗したりしても、推論結果を変えてはならない）
  }
}
// 【補足】リクエスト回復（リトライ）に関するイベント。kind で種類を区別する判別ユニオン
// （discriminated union）:
//   waiting    = エラーを受けて再試行待ちに入った
//   resubmitting = リクエストを再送する
//   poll       = サービスの可用性をポーリングした結果（サーバー指定の待ち時間など）
//   wait_ended = 待ちが終わった（待った時間と、次のリクエスト ID）
// `switch (event.kind)` で分岐すると、TypeScript が各ケースで使えるプロパティを自動で絞り込む。
export type ModelRequestRecoveryEvent =
  | { kind: 'waiting'; requestId: string; error: unknown }
  | { kind: 'resubmitting'; requestId: string }
  | {
      kind: 'poll';
      failed: boolean;
      serviceAvailable?: boolean;
      serverRetryAfterMs?: number;
      serverWaitTimeMs?: number;
    }
  | {
      kind: 'wait_ended';
      requestId: string;
      waitMs: number;
      nextRequestId?: string;
    };
const recoveryListeners = new Map<
  string,
  Set<(event: ModelRequestRecoveryEvent) => void>
>();
// 【補足】回復イベントの購読を登録し、解除関数を返す。
export function onModelRequestRecovery(
  identity: ModelRequestProgressIdentity,
  listener: (event: ModelRequestRecoveryEvent) => void,
): () => void {
  const id = key(identity);
  const subscribers = recoveryListeners.get(id) ?? new Set();
  subscribers.add(listener);
  recoveryListeners.set(id, subscribers);
  return () => {
    subscribers.delete(listener);
    if (!subscribers.size) recoveryListeners.delete(id);
  };
}
export function publishModelRequestRecovery(
  identity: ModelRequestProgressIdentity,
  event: ModelRequestRecoveryEvent,
): void {
  for (const listener of recoveryListeners.get(key(identity)) ?? []) {
    // Observability must never change recovery or the business result.
    // （観測処理が、回復処理や業務上の結果を変えてはならない）
    try {
      listener(event);
    } catch {
      /* best effort observer */
      /* （ベストエフォートの観測者なので例外は無視する） */
    }
  }
}
// 【補足】listeners: 進捗メッセージ（SystemMessage）の受け取り手。mergeModelRequestProgress が登録する。
// scopeListeners: スコープ終了時に呼ばれる後片付け関数の集合（識別子によらずグローバル）。
const listeners = new Map<string, Set<(message: SystemMessage) => void>>();
const scopeListeners = new Set<
  (sessionId: string, requestSetId?: string) => Promise<void>
>();
// 【補足】3 つ組を Map のキー文字列に変換する。JSON 配列にすることで、ID に区切り文字が
// 含まれていても別の組と衝突しない（"a:b"+"c" と "a"+"b:c" の取り違えを防ぐ）。
function key(identity: ModelRequestProgressIdentity): string {
  return JSON.stringify([
    identity.sessionId,
    identity.requestSetId,
    identity.requestId,
  ]);
}
// 【補足】そのリクエストの推論ストリームを読んでいる側（mergeModelRequestProgress）に
// 進捗メッセージを送る。読んでいる側がいなければ何も起きない。
export function publishModelRequestProgress(
  identity: ModelRequestProgressIdentity,
  message: SystemMessage,
): void {
  for (const listener of listeners.get(key(identity)) ?? []) listener(message);
}
// 【補足】スコープ終了時の後片付け処理を登録する（例: プロンプト候補やセッションタイトル生成の
// サービスが、ターン終了時に自分のバックグラウンドリクエストを片付けるため【推測】）。
export function onModelRequestScopeEnd(
  listener: (sessionId: string, requestSetId?: string) => Promise<void>,
): () => void {
  scopeListeners.add(listener);
  return () => {
    scopeListeners.delete(listener);
  };
}
/** Omit the turn identity only for a session-wide disposal. （ターンの識別子（requestSetId）を省略するのは、セッション全体を破棄する場合だけ） */
// 【補足】登録済みの後片付け処理をすべて並列に実行し、全部が終わる（成功・失敗問わず）まで待つ。
// Promise.allSettled なので、1 つが失敗しても他は最後まで実行される。
export async function endModelRequestScope(
  sessionId: string,
  requestSetId?: string,
): Promise<void> {
  await Promise.allSettled(
    [...scopeListeners].map((listener) => listener(sessionId, requestSetId)),
  );
}

/** Subscribe before advancing source; progress can wake a blocked inference. （source を進める前に購読する。進捗メッセージは、ブロック中の推論待ちを起こすことができる） */
// 【補足】推論ストリーム（source）と、そのリクエスト宛ての進捗メッセージを 1 本の
// 非同期ジェネレーター（async generator）に合流させる。event-bus/llm/inference-round.ts から使われる。
// 用途の例: リトライ待ちで推論が長時間止まっている間も「再試行中…」のような進捗を UI に流す。
// 仕組み（ループ 1 周ごと）:
//   1. source.next() を（まだ待っていなければ）開始し、pending に保持する。
//   2. 進捗がキューにあれば先にそれを yield する。
//   3. 無ければ「source の次の値」と「進捗の到着（wake）」のどちらか早い方を Promise.race で待つ。
//      進捗が先なら（next が undefined）ループして進捗を出す。pending はそのまま次周に持ち越す。
//   4. source が終わったらその戻り値を return する。
// `async function*` は Java には無い構文で、await と yield の両方が使えるジェネレーター。
// 呼び出し側は `for await (const x of ...)` で値を順に受け取る。
export async function* mergeModelRequestProgress<T, R>(
  identity: ModelRequestProgressIdentity,
  source: AsyncGenerator<T, R>,
): AsyncGenerator<T | SystemMessage, R> {
  const id = key(identity);
  const queued: SystemMessage[] = [];
  let wake: (() => void) | undefined;
  const receive = (message: SystemMessage) => {
    // Progress is replaceable, not a lossless data stream. Bound stalled readers.
    // （進捗は置き換え可能な情報で、欠落の許されないデータストリームではない。読み手が止まっていても
    // 溜まり続けないよう、32 件を超えたら古いものから捨てる）
    if (queued.length === 32) queued.shift();
    queued.push(message);
    wake?.();
  };
  const subscribers = listeners.get(id) ?? new Set();
  subscribers.add(receive);
  listeners.set(id, subscribers);
  let pending: Promise<IteratorResult<T, R>> | undefined;
  let done = false;
  try {
    for (;;) {
      pending ??= source.next();
      if (queued.length) {
        yield queued.shift()!;
        continue;
      }
      const progress = new Promise<undefined>((resolve) => {
        wake = () => resolve(undefined);
      });
      const next = await Promise.race([pending, progress]);
      wake = undefined;
      if (!next) continue;
      pending = undefined;
      if (next.done) {
        done = true;
        return next.value;
      }
      try {
        yield next.value;
      } catch (error) {
        // Preserve yield* semantics: the runner handles consumer interruptions
        // at its suspended delivery point, including validated terminal frames.
        // （yield* と同じ意味論を保つ: 利用側から投げ込まれた中断（generator.throw）は、
        // source 側の、値を渡して一時停止している地点で処理させる。検証済みの終端フレームも含む）
        pending = source.throw(error);
      }
    }
  } finally {
    // 【補足】正常終了・例外・利用側の break のいずれでも、購読を解除する。source が最後まで
    // 進まなかった場合は source.return() で source 側の finally も確実に実行させる。
    subscribers.delete(receive);
    if (!subscribers.size) listeners.delete(id);
    if (!done) await source.return(undefined as R);
  }
}
