/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデル（LLM）リクエストの「物理送信」（実際の fetch 1 回ごと）を観測イベントとして
// 発行する仕組み。論理的な Provider リクエスト（再試行を含む 1 単位）に対し、ネットワーク上で何回・どの経路で
// 送ったか・応答ヘッダーまで何 ms かかったかを、model-request/request-scope.ts の購読者へ通知する。
// 使い方の流れ:
//   1. registerModelRequestPhysicalObservation(): 実リクエスト ID と Provider スコープを対応付けて登録（解除関数を返す）。
//   2. bindModelRequestPhysicalObservation(): CustomRequest オブジェクトに登録情報を結び付ける（WeakMap）。
//   3. transport/httpTransport.ts が送信ごとに begin → finish / fail を呼ぶ。
// 【補足】Grep した範囲では register/bind を呼ぶ本番コードは無く（httpTransport.test.ts のみ）、現状は begin が常に
// undefined を返し何も発行しない。すべての関数が try/catch で例外を握りつぶすのは、観測の失敗が本来の送信を
// 妨げないようにするため。
import {
  hasModelRequestObservationListeners,
  publishModelRequestObservation,
  type ModelRequestProgressIdentity,
} from '../../model-request/request-scope.js';
import {
  observationElapsedMs,
  observationMonotonicNow,
  observationWaitFailureStatus,
} from '../../utils/observation-clock.js';
import type { CustomRequest } from '../request/customRequest.js';

// 【補足】実際にネットワークへ出たリクエストの識別子（再試行ごとに requestId が変わり得る）。
interface ActualRequestIdentity {
  readonly sessionId: string;
  readonly requestSetId?: string;
  readonly requestId: string;
}

export interface ModelRequestPhysicalObservationContext {
  /** The initial Provider scope; a retry's current request ID is not its key. （最初の Provider スコープ。再試行時の現在のリクエスト ID はこのキーにならない。） */
  readonly identity: ModelRequestProgressIdentity;
  readonly model: string;
  readonly attempt?: number;
}

interface Registration extends ModelRequestPhysicalObservationContext {
  readonly requestId: string;
}

interface RequestState {
  readonly registration: Registration;
  attemptIndex: number;
}

export interface ModelPhysicalSendObservation {
  readonly registration: Registration;
  readonly data: Record<string, unknown>;
  readonly startedAt?: number;
}

// 【補足】registrations: 実リクエスト識別子（JSON 文字列キー）→ 登録情報。モジュールレベルの共有状態。
// requests: CustomRequest → 状態。WeakMap なのでリクエストオブジェクトが GC されれば自動的に消える
// （Java の WeakHashMap に近い）。attemptIndex は同じリクエストでの送信回数のカウンター。
const registrations = new Map<string, Registration>();
const requests = new WeakMap<CustomRequest, RequestState>();

function key(identity: ActualRequestIdentity): string {
  return JSON.stringify([
    identity.sessionId,
    identity.requestSetId ?? identity.requestId,
    identity.requestId,
  ]);
}

/** Register one actual Provider submission without changing its request object. （リクエストオブジェクトを変更せずに、実際の Provider 送信 1 件を登録する。戻り値は登録解除関数。購読者がいなければ何もしない。） */
export function registerModelRequestPhysicalObservation(
  actualIdentity: ActualRequestIdentity,
  context: ModelRequestPhysicalObservationContext,
): () => void {
  try {
    if (!hasModelRequestObservationListeners(context.identity)) return () => {};
    const identity = { ...context.identity };
    const registration: Registration = {
      identity,
      requestId: actualIdentity.requestId,
      model: context.model,
      attempt: context.attempt,
    };
    const id = key(actualIdentity);
    registrations.set(id, registration);
    return () => {
      if (registrations.get(id) === registration) registrations.delete(id);
    };
  } catch {
    return () => {};
  }
}

/** Capture the immutable Provider scope before Client valves mutate the route. （Client のバルブが経路を書き換える前に、不変の Provider スコープを捕捉しておく。） */
export function bindModelRequestPhysicalObservation(
  request: CustomRequest,
  actualIdentity: ActualRequestIdentity,
): void {
  try {
    const registration = registrations.get(key(actualIdentity));
    if (registration) requests.set(request, { registration, attemptIndex: 0 });
  } catch {
    // Optional metadata must not prevent Client dispatch.
    // 任意のメタデータ処理が Client の送信を妨げてはならない。
  }
}

// 【補足】購読者がいる場合だけ観測イベント（kind='physical'）を発行する。data は遅延評価の関数で、
// 購読者がいないときに無駄な計算をしないようにしている。
function emit(
  registration: Registration,
  data: () => Record<string, unknown>,
): void {
  try {
    if (!hasModelRequestObservationListeners(registration.identity)) return;
    publishModelRequestObservation(registration.identity, {
      kind: 'physical',
      request_id: registration.requestId,
      initial_request_id: registration.identity.requestId,
      model: registration.model,
      at_ms: Date.now(),
      ...(registration.attempt === undefined
        ? {}
        : { attempt: registration.attempt }),
      data: data(),
    });
  } catch {
    // Metadata, clock and subscriber failures never replace a network result.
    // メタデータ・時計・購読者の失敗が、ネットワークの結果を置き換えることは決してない。
  }
}

/** One call for every real fetch, including same-ID Client route/auth replays. （実際の fetch 1 回ごとに 1 回呼ぶ。同じ ID での Client の経路/認証による再送（RetryValve・BearerValve の 401 再実行）も含む。） */
export function beginModelPhysicalSend(
  request: CustomRequest,
): ModelPhysicalSendObservation | undefined {
  try {
    const state = requests.get(request);
    if (
      !state ||
      !hasModelRequestObservationListeners(state.registration.identity)
    ) {
      return undefined;
    }
    const data = {
      request_id: state.registration.requestId,
      attempt_index: ++state.attemptIndex,
      host: new URL(request.url).host,
      route_kind: request.ip ? 'resolved-ip' : 'domain',
    };
    emit(state.registration, () => ({ stage: 'physical_send', ...data }));
    return {
      registration: state.registration,
      data,
      startedAt: observationMonotonicNow(),
    };
  } catch {
    return undefined;
  }
}

// 【補足】応答ヘッダー受信時（fetch が resolve した時点）に呼ばれ、所要時間とステータスコードを発行する。
export function finishModelPhysicalSend(
  observation: ModelPhysicalSendObservation | undefined,
  statusCode: () => number | undefined,
): void {
  if (!observation) return;
  emit(observation.registration, () => ({
    ...observation.data,
    stage: 'physical_response_headers',
    duration_ms: observationElapsedMs(observation.startedAt),
    status_code: statusCode(),
  }));
}

/** Capture an existing Client route wait; the caller still owns its delay. （既存の Client 経路の再試行待ちを記録する。待機自体は呼び出し側が行う。） */
export function beginModelPhysicalRetry(
  request: CustomRequest,
  plannedDelayMs: number,
  details?: { readonly statusCode?: number; readonly failurePhase?: string },
): ModelPhysicalSendObservation | undefined {
  try {
    const state = requests.get(request);
    if (
      !state ||
      !hasModelRequestObservationListeners(state.registration.identity)
    ) {
      return undefined;
    }
    const data = {
      request_id: state.registration.requestId,
      attempt_index: state.attemptIndex,
      retry_kind: 'route',
      planned_delay_ms: plannedDelayMs,
      delay_source: 'backoff',
      ...(details?.statusCode === undefined
        ? {}
        : { status_code: details.statusCode }),
      ...(details?.failurePhase === undefined
        ? {}
        : { failure_phase: details.failurePhase }),
    };
    emit(state.registration, () => ({
      stage: 'physical_retry_scheduled',
      ...data,
    }));
    return {
      registration: state.registration,
      data,
      startedAt: observationMonotonicNow(),
    };
  } catch {
    return undefined;
  }
}

// 【補足】再試行待ちの終わり方: 'ready'（待機完了）/ 'interrupted'（中断）/ エラーオブジェクト付き（失敗）。
// TypeScript のユニオン型で、文字列リテラルとオブジェクト型を混在させている（Java なら sealed interface 相当）。
export type ModelPhysicalRetryStatus =
  | 'ready'
  | 'interrupted'
  | { readonly error: unknown; readonly signal?: AbortSignal };

export function finishModelPhysicalRetry(
  observation: ModelPhysicalSendObservation | undefined,
  status: ModelPhysicalRetryStatus,
): void {
  if (!observation) return;
  emit(observation.registration, () => ({
    ...observation.data,
    stage: 'physical_retry_finished',
    actual_wait_ms: observationElapsedMs(observation.startedAt),
    wait_status:
      typeof status === 'string'
        ? status
        : observationWaitFailureStatus(status.error, status.signal),
  }));
}

// 【補足】任意の値から安全にプロパティを読む（getter が例外を投げても undefined を返す）。
function read(error: unknown, field: string): unknown {
  try {
    return error !== null && typeof error === 'object'
      ? (error as Record<string, unknown>)[field]
      : undefined;
  } catch {
    return undefined;
  }
}

// 【補足】送信失敗時に呼ばれ、エラー名とコード（128 文字に切り詰め）を発行する。メッセージ本文は機密を含み得るため送らない【推測】。
export function failModelPhysicalSend(
  observation: ModelPhysicalSendObservation | undefined,
  error: unknown,
): void {
  if (!observation) return;
  emit(observation.registration, () => {
    const errorType = read(error, 'name');
    const errorCode = read(error, 'code');
    return {
      ...observation.data,
      stage: 'physical_send_error',
      duration_ms: observationElapsedMs(observation.startedAt),
      ...(typeof errorType === 'string'
        ? { error_type: errorType.slice(0, 128) }
        : {}),
      ...(typeof errorCode === 'string' || typeof errorCode === 'number'
        ? { error_code: String(errorCode).slice(0, 128) }
        : {}),
    };
  });
}
