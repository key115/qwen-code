/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { recordScopedCredits } from '../usage/conversation-metering.js';
import type { NonNullableUsage } from '../protocol/schemas/common.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import { sessionStatsService } from '../services/session-stats.js';
import { runLogger } from '../utils/runLogger.js';
import type {
  SessionStatePayload,
  SessionStateStore,
} from './session-state-store.js';

// 【補足】このファイルの役割: セッション単位の「トークン使用量（usage）」と「クレジット（credits:
// サーバー側が計算する課金量）」を集計し、セッション状態ファイル（./session-state-store.ts）の
// セグメント 's0' に暗号化して保存/復元する。
// - トークン使用量: LLM 応答ごとの input/output/キャッシュのトークン数。最新値（latest）は
//   セッション再開時のコンテキスト使用量の基準（anchor）に、合計（total）は統計表示に使う。
//   読み出し側: packages/harness/core/src/event-bus/llm/request-preparation.ts、
//   packages/harness/cli/src/services/contextUsage/contextUsageCollector.ts など。
// - クレジット: リクエストごとにサーバーが返す計量（metering）情報を、プロセス内メモリ
//   （sessionCreditsById）で重複なく累計し、バインドされたストアに書き出す。
//   バインド: packages/harness/cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts の
//   bindSessionCreditsPersistence() 呼び出し。
// - 書き込みはメモリ上のキャッシュ（WeakMap）に溜めて flushSessionUsage() でまとめて永続化する
//   （応答ごとにファイルを書くと I/O が多すぎるため）。

// 【補足】使用量を保存するセグメント名。短い名前にしてファイル上で中身を推測されにくくしている【推測】。
export const SESSION_USAGE_SEGMENT_KEY = 's0';

// 【補足】UI などに渡すクレジット集計のスナップショット（コピー）。observed は「一度でも計量を観測したか」
// （false なら「0 クレジット」ではなく「不明/未計測」と表示できる）。byModel はモデル名ごとの内訳。
export interface SessionCreditsSnapshot {
  observed: boolean;
  /** Historical usage could not be restored; totals cover only new requests. （過去の使用量を復元できなかった。合計は新しいリクエスト分だけ） */
  historyIncomplete?: true;
  totalCredits: number;
  byModel: Record<string, { credits: number }>;
}

// 【補足】ファイルに保存するクレジット集計の形。
export interface PersistedSessionCredits {
  total: number;
  byModel: Record<string, { credits: number }>;
}

// 【補足】保存するトークン数カウンタ。キー名は Anthropic API の usage 形式（snake_case）に合わせている。
// cache_creation / cache_read はプロンプトキャッシュの書き込み/読み込みに使われたトークン数。
export interface SessionUsageCounters {
  input_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  output_tokens: number;
}

// 【補足】セグメント 's0' に保存される内容全体。latest = 直近 1 応答の使用量、total = 累計、
// credits = クレジット集計、historyIncomplete = 過去分が失われた印（session-state-store.ts の復旧処理参照）。
export interface SessionUsageState {
  updatedAt: string;
  latest?: SessionUsageCounters;
  historyIncomplete?: true;
  /** Identifies the response whose private usage may anchor a resumed request. （再開後のリクエストで、その使用量を基準点（anchor）として使ってよい応答を識別する） */
  latestRequestId?: string;
  total: SessionUsageCounters;
  credits?: PersistedSessionCredits;
}

// 【補足】セッションごとのプロセス内追跡状態。recordedRequestIds は「計上済みリクエスト ID → 計上額」で、
// 同じリクエストを二重に計上しないために使う。
interface SessionCreditsTrackerState {
  snapshot: SessionCreditsSnapshot;
  recordedRequestIds: Map<string, number>;
  /** 服务端完整计量字段，供 transcript 恢复消息级 usage。 */
  // サーバーが返した計量フィールドをそのまま保持したもの。トランスクリプトでメッセージ単位の usage を復元するために使う。
  recordedRequestMetering: Map<string, MeteredRequestUsage>;
  /** 逻辑请求 ID → 最终落地的物理请求 ID（排队/重试会更换物理 ID）。 */
  // 論理リクエスト ID → 最終的に確定した物理リクエスト ID の対応表（キュー再投入やリトライで物理 ID が変わるため）。
  meteringAliases: Map<string, string>;
}

interface BoundCreditsStore {
  store: SessionStateStore;
  sessionId: string;
}

// 【補足】モジュールレベルの状態（Java の static フィールドに相当。プロセス内で共有される）:
// - sessionCreditsById: セッション ID → クレジット追跡状態
// - boundCreditsStores: クレジットの変化を書き出す先として紐付けられたストアの集合
// - activeCreditsRequestsBySession: 計量結果待ちの実行中リクエスト（symbol で 1 件ずつ識別）
// - activeCreditsRequestWaiters: 「実行中リクエストが無くなる」のを待っているコールバック
const sessionCreditsById = new Map<string, SessionCreditsTrackerState>();
const boundCreditsStores = new Set<BoundCreditsStore>();
const activeCreditsRequestsBySession = new Map<string, Set<symbol>>();
const activeCreditsRequestWaiters = new Map<
  string,
  Set<(settled: boolean) => void>
>();
// 【補足】終了時に実行中リクエストの計量結果を待つ最大時間（30 秒）。数値中の _ は桁区切り（Java と同じ）。
export const CREDITS_REQUEST_SETTLE_TIMEOUT_MS = 30_000;
/**
 * Interactive session swaps (rewind, `/resume`, history reloads) must not stall
 * the TUI while credits settle. The full budget above stays reserved for
 * process shutdown, where losing in-flight metering actually matters.
 *
 * 日本語
 * 対話中のセッション切り替え（巻き戻し rewind、`/resume`、履歴の再読み込み）では、クレジットの
 * 確定待ちで TUI を止めてはならない。上の長い待ち時間はプロセス終了時のために取っておく。
 * 終了時こそ、実行中の計量を失うことが実際に問題になるからである。
 */
export const INTERACTIVE_CREDITS_REQUEST_SETTLE_TIMEOUT_MS = 1_500;
export const INTERACTIVE_USAGE_REQUEST_SETTLE_TIMEOUT_MS =
  INTERACTIVE_CREDITS_REQUEST_SETTLE_TIMEOUT_MS;

export interface SessionCreditsDisposeOptions {
  /** Defaults to {@link CREDITS_REQUEST_SETTLE_TIMEOUT_MS}. （既定値は CREDITS_REQUEST_SETTLE_TIMEOUT_MS） */
  settleTimeoutMs?: number;
}

// 【補足】バインド解除関数の型。呼ぶと実行中リクエストの完了を待ってから最終 flush し、バインドを外す。
// SessionUsage* は同じものの旧名（互換のための別名）。
export type SessionCreditsPersistenceDisposer = (
  options?: SessionCreditsDisposeOptions,
) => Promise<void>;
export type SessionUsagePersistenceDisposer =
  SessionCreditsPersistenceDisposer;

function emptySessionCreditsSnapshot(): SessionCreditsSnapshot {
  return {
    observed: false,
    totalCredits: 0,
    byModel: {},
  };
}

// 【補足】スナップショットの深いコピー。外部に渡した値を書き換えられても内部状態が壊れないようにする。
function cloneSessionCreditsSnapshot(
  snapshot: SessionCreditsSnapshot,
): SessionCreditsSnapshot {
  return {
    observed: snapshot.observed,
    ...(snapshot.historyIncomplete ? { historyIncomplete: true } : {}),
    totalCredits: snapshot.totalCredits,
    byModel: Object.fromEntries(
      Object.entries(snapshot.byModel).map(([model, usage]) => [
        model,
        { credits: usage.credits },
      ]),
    ),
  };
}

function getOrCreateSessionCreditsState(
  sessionId: string,
): SessionCreditsTrackerState {
  let state = sessionCreditsById.get(sessionId);
  if (!state) {
    state = {
      snapshot: emptySessionCreditsSnapshot(),
      recordedRequestIds: new Map<string, number>(),
      recordedRequestMetering: new Map<string, MeteredRequestUsage>(),
      meteringAliases: new Map<string, string>(),
    };
    sessionCreditsById.set(sessionId, state);
  }
  return state;
}

// 【補足】現在のクレジット集計のコピーを返す（未追跡のセッションなら空のスナップショット）。
export function getSessionCreditsSnapshot(
  sessionId: string,
): SessionCreditsSnapshot {
  const state = sessionCreditsById.get(sessionId);
  return state
    ? cloneSessionCreditsSnapshot(state.snapshot)
    : emptySessionCreditsSnapshot();
}

// 【補足】セッションの追跡状態を破棄し、統計サービス（./session-stats.ts）にも空を通知する。
export function clearSessionCredits(sessionId: string): void {
  sessionCreditsById.delete(sessionId);
  sessionStatsService.setSessionCreditsSnapshot(
    sessionId,
    emptySessionCreditsSnapshot(),
  );
}

/** Authoritative charge for a request observed in this process; missing is unknown. （このプロセスで観測したリクエストの確定課金額。無い場合は「不明」を意味する） */
export function getRequestCredits(
  sessionId: string,
  requestId: string,
): number | undefined {
  return sessionCreditsById.get(sessionId)?.recordedRequestIds.get(requestId);
}

function buildSessionCreditsSnapshot(
  persisted?: PersistedSessionCredits | null,
  historyIncomplete = false,
): SessionCreditsSnapshot {
  const snapshot: SessionCreditsSnapshot = persisted
    ? {
        observed: true,
        totalCredits: persisted.total,
        byModel: Object.fromEntries(
          Object.entries(persisted.byModel).map(([model, usage]) => [
            model,
            { credits: usage.credits },
          ]),
        ),
      }
    : emptySessionCreditsSnapshot();
  if (historyIncomplete) snapshot.historyIncomplete = true;
  return snapshot;
}

// 【補足】保存済みのクレジット集計からメモリ上の追跡状態を復元（hydrate）する。
// 計上済みリクエスト ID などはプロセスをまたいで保存していないのでクリアする。
export function hydrateSessionCredits(
  sessionId: string,
  persisted?: PersistedSessionCredits | null,
  historyIncomplete = false,
): void {
  const state = getOrCreateSessionCreditsState(sessionId);
  state.snapshot = buildSessionCreditsSnapshot(persisted, historyIncomplete);
  state.recordedRequestIds.clear();
  state.recordedRequestMetering.clear();
  state.meteringAliases.clear();
  sessionStatsService.setSessionCreditsSnapshot(sessionId, state.snapshot);
}

/** Server-provided metering for one completed request. （完了した 1 リクエストについてサーバーが返した計量情報） */
// 【補足】credits = 実際の課金額、originalCredits = 割引等の適用前の額、billable = 課金対象か。
export interface MeteredRequestUsage {
  credits?: number;
  originalCredits?: number;
  billable?: boolean;
}

// 【補足】完了したリクエストのクレジットを計上する。計上したら true を返す。
// 手順:
// 1. 計量フィールドを（検証済みの値だけ）メッセージ単位の usage 復元用に保存
// 2. billable が無い・課金対象なのに credits が不正、などの不完全な計量は計上しない
// 3. 同じリクエスト ID が既に計上済みなら何もしない（二重計上防止）
// 4. 課金対象なら credits を、そうでなければ 0 を合計とモデル別内訳に加算
// 5. バインド済みストアのキャッシュと統計サービスに最新スナップショットを反映
export function recordCompletedRequest(params: {
  sessionId: string;
  requestId: string;
  model: string;
  usage?: MeteredRequestUsage;
}): boolean {
  const { sessionId, requestId, model, usage } = params;
  if (!usage) {
    return false;
  }
  // 先逐字段保留服务端计费事实，供 transcript 恢复消息级 usage；
  // 是否纳入累计扣费仍由下方严格校验单独决定。同一物理请求的重发以最后一次为准。
  //
  // 日本語
  // まずサーバーの課金事実をフィールド単位で保存し、トランスクリプトでメッセージ単位の usage を復元できるようにする。
  // 累計の課金に含めるかどうかは、この下の厳格なチェックで別途判断する。同じ物理リクエストの再送は最後のものを正とする。
  const metering = sanitizeMeteredRequestUsage(usage);
  if (metering) {
    getOrCreateSessionCreditsState(sessionId).recordedRequestMetering.set(
      requestId,
      metering,
    );
  }
  if (typeof usage.billable !== 'boolean') {
    if (usage.credits !== undefined || usage.originalCredits !== undefined) {
      runLogger.debug(
        `[session.credits] ignored incomplete metering request=${requestId}: billable is missing`,
      );
    }
    return false;
  }
  if (
    usage.billable &&
    (typeof usage.credits !== 'number' ||
      !Number.isFinite(usage.credits) ||
      usage.credits < 0)
  ) {
    runLogger.debug(
      `[session.credits] ignored incomplete metering request=${requestId}: billable request has no valid credits`,
    );
    return false;
  }
  if (
    usage.billable === false &&
    typeof usage.credits === 'number' &&
    Number.isFinite(usage.credits) &&
    usage.credits > 0
  ) {
    runLogger.debug(
      `[session.credits] ignored non-zero credits for non-billable request=${requestId}`,
    );
  }
  if (
    typeof usage.credits === 'number' &&
    typeof usage.originalCredits === 'number' &&
    Number.isFinite(usage.credits) &&
    Number.isFinite(usage.originalCredits) &&
    usage.originalCredits < usage.credits
  ) {
    runLogger.debug(
      `[session.credits] original credits are below actual credits request=${requestId}`,
    );
  }

  const state = getOrCreateSessionCreditsState(sessionId);
  if (state.recordedRequestIds.has(requestId)) {
    return false;
  }

  const delta = usage.billable ? (usage.credits ?? 0) : 0;
  state.recordedRequestIds.set(requestId, delta);
  recordScopedCredits(
    sessionId,
    requestId,
    delta
  );
  state.snapshot.observed = true;
  state.snapshot.totalCredits += delta;
  const modelUsage = state.snapshot.byModel[model] ?? { credits: 0 };
  modelUsage.credits += delta;
  state.snapshot.byModel[model] = modelUsage;

  const snapshot = cloneSessionCreditsSnapshot(state.snapshot);
  for (const binding of boundCreditsStores) {
    if (binding.sessionId === sessionId) {
      recordSessionCreditsInMemory(binding.store, snapshot);
    }
  }
  sessionStatsService.setSessionCreditsSnapshot(sessionId, snapshot);
  return true;
}

/** 消息级 transcript usage 使用的计费字段（服务端 snake_case 口径）。 */
// メッセージ単位のトランスクリプト usage で使う課金フィールド（サーバー側の snake_case 表記に合わせる）。
export interface RequestUsageBilling {
  credits?: number;
  original_credits?: number;
  billable?: boolean;
}

/**
 * 读取本进程为该逻辑请求记录的服务端计费字段。
 * 排队重投或重试会更换物理请求 ID，由 linkRequestMeteringId 完成映射。
 * 缺少计量时返回 undefined，不根据 token 或价格推算。
 *
 * 日本語
 * このプロセスがその論理リクエストについて記録したサーバーの課金フィールドを読む。
 * キューへの再投入やリトライで物理リクエスト ID が変わるので、その対応付けは linkRequestMeteringId が行う。
 * 計量が無い場合は undefined を返し、トークン数や単価から推定はしない。
 */
export function getRequestUsageBilling(
  sessionId: string,
  requestId: string,
): RequestUsageBilling | undefined {
  const state = sessionCreditsById.get(sessionId);
  if (!state) return undefined;
  const aliasedRequestId = state.meteringAliases.get(requestId);
  // 逻辑 ID 可能恰好是首次尝试的物理 ID；结算后的映射优先于旧尝试计量。
  // 論理 ID がたまたま初回試行の物理 ID と同じこともある。確定後の対応付けを古い試行の計量より優先する。
  const metering = aliasedRequestId
    ? state.recordedRequestMetering.get(aliasedRequestId)
    : state.recordedRequestMetering.get(requestId);
  if (!metering) return undefined;
  return {
    ...(metering.credits !== undefined ? { credits: metering.credits } : {}),
    ...(metering.originalCredits !== undefined
      ? { original_credits: metering.originalCredits }
      : {}),
    ...(metering.billable !== undefined ? { billable: metering.billable } : {}),
  };
}

/** 记录逻辑请求 ID 与最终物理请求 ID 的对应关系，供 transcript 读回计费字段。 */
// 論理リクエスト ID と最終的な物理リクエスト ID の対応を記録し、トランスクリプトが課金フィールドを読み戻せるようにする。
export function linkRequestMeteringId(
  sessionId: string,
  logicalRequestId: string,
  physicalRequestId: string,
): void {
  if (!physicalRequestId || logicalRequestId === physicalRequestId) return;
  getOrCreateSessionCreditsState(sessionId).meteringAliases.set(
    logicalRequestId,
    physicalRequestId,
  );
}

/** 将已记录的服务端计费字段补回请求级 usage。 */
// 記録済みのサーバー課金フィールドを、リクエスト単位の usage オブジェクトに書き戻す（引数 usage を直接変更する）。
// 【補足】呼び出し元: packages/harness/core/src/event-bus/llm/llm-handler.ts。
export function attachRequestUsageBilling(
  usage: NonNullableUsage,
  sessionId: string,
  requestId: string,
): void {
  const billing = getRequestUsageBilling(sessionId, requestId);
  if (!billing) return;
  if (billing.credits !== undefined) usage.credits = billing.credits;
  if (billing.original_credits !== undefined) {
    usage.original_credits = billing.original_credits;
  }
  if (billing.billable !== undefined) usage.billable = billing.billable;
}

// 【補足】セッションのクレジット追跡をストア（state.json）に紐付ける。
// 1. ストアの 's0' から保存済みの集計を読み、メモリ上の追跡状態を復元
// 2. binding を登録し、以後 recordCompletedRequest() のたびにストアのキャッシュへ反映されるようにする
// 3. 解除関数（disposer）を返す。解除時は実行中リクエストの計量を待ってから最終 flush する
export async function bindSessionCreditsPersistence(
  sessionId: string,
  store: SessionStateStore,
): Promise<SessionCreditsPersistenceDisposer> {
  const segment = await store.getSegment(SESSION_USAGE_SEGMENT_KEY);
  const state = parseSessionUsageState(segment);
  hydrateSessionCredits(sessionId, state?.credits, state?.historyIncomplete);

  const binding = { sessionId, store };
  boundCreditsStores.add(binding);
  let disposePromise: Promise<void> | undefined;
  // The first call wins, including its settle budget. A single disposer is only
  // ever reachable from one budget: interactive rebuilds dispose the previous
  // disposer and install a new one, while shutdown disposes whichever one is
  // current.
  //
  // 日本語
  // 最初の呼び出しが優先され、その待ち時間の予算（settle budget）も最初のものが使われる。
  // 1 つの disposer に届く予算は常に 1 種類だけ: 対話中の再構築では前の disposer を解除して新しいものを
  // 設置し、プロセス終了時はその時点の disposer を解除する。
  // 【補足】`??=` は「左辺が null/undefined の時だけ代入」。2 回目以降の呼び出しは同じ Promise を返す。
  return (options) => {
    const settleTimeoutMs =
      options?.settleTimeoutMs ?? CREDITS_REQUEST_SETTLE_TIMEOUT_MS;
    disposePromise ??= (async () => {
      const settled = await waitForActiveCreditsRequests(
        sessionId,
        settleTimeoutMs,
      );
      if (!settled) {
        runLogger.warn(
          `[session.credits] timed out waiting for active requests session=${sessionId} timeout_ms=${settleTimeoutMs}`,
        );
      }
      try {
        await flushSessionUsage(store);
      } catch (error) {
        runLogger.warn(
          `[session.credits] failed final persistence flush session=${sessionId}`,
          error,
        );
      } finally {
        boundCreditsStores.delete(binding);
      }
    })();
    return disposePromise;
  };
}

export const bindSessionUsagePersistence = bindSessionCreditsPersistence;

/**
 * Marks one metered request in flight so a final persistence flush waits for
 * its credits; the returned callback releases it exactly once.
 *
 * 日本語
 * 計量対象のリクエスト 1 件を「実行中」として印を付け、最終的な永続化 flush がそのクレジットを
 * 待つようにする。返されるコールバックはその印をちょうど 1 回だけ解除する。
 *
 * 【補足】Symbol は毎回一意な値なので、同じセッションの複数リクエストを区別するトークンとして使える。
 * 最後の 1 件が解除されたら、待っている waitForActiveCreditsRequests() に true を通知する。
 */
export function beginActiveCreditsRequest(sessionId: string): () => void {
  const requestToken = Symbol(sessionId);
  let activeRequests = activeCreditsRequestsBySession.get(sessionId);
  if (!activeRequests) {
    activeRequests = new Set<symbol>();
    activeCreditsRequestsBySession.set(sessionId, activeRequests);
  }
  activeRequests.add(requestToken);

  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    const currentRequests = activeCreditsRequestsBySession.get(sessionId);
    currentRequests?.delete(requestToken);
    if (currentRequests && currentRequests.size > 0) {
      return;
    }
    activeCreditsRequestsBySession.delete(sessionId);
    const waiters = activeCreditsRequestWaiters.get(sessionId);
    activeCreditsRequestWaiters.delete(sessionId);
    for (const resolve of waiters ?? []) {
      resolve(true);
    }
  };
}

// 【補足】セッションの実行中リクエストがすべて解除されるのを待つ。解除されたら true、
// timeoutMs 経過で false を返す（Promise とタイマーを組み合わせた「タイムアウト付き待機」）。
// waiter を登録した直後に再確認しているのは、登録前に最後の 1 件が解除された場合の取りこぼし防止。
function waitForActiveCreditsRequests(
  sessionId: string,
  timeoutMs: number,
): Promise<boolean> {
  if ((activeCreditsRequestsBySession.get(sessionId)?.size ?? 0) === 0) {
    return Promise.resolve(true);
  }

  return new Promise<boolean>((resolve) => {
    let waiters = activeCreditsRequestWaiters.get(sessionId);
    if (!waiters) {
      waiters = new Set<(settled: boolean) => void>();
      activeCreditsRequestWaiters.set(sessionId, waiters);
    }

    const finish = (settled: boolean) => {
      clearTimeout(timer);
      const currentWaiters = activeCreditsRequestWaiters.get(sessionId);
      currentWaiters?.delete(finish);
      if (currentWaiters?.size === 0) {
        activeCreditsRequestWaiters.delete(sessionId);
      }
      resolve(settled);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    waiters.add(finish);
    if ((activeCreditsRequestsBySession.get(sessionId)?.size ?? 0) === 0) {
      finish(true);
      return;
    }
  });
}

// 【補足】1 応答分の使用量を即座にストアへ書き込む（latest を更新し total に加算）。
// メモリにまとめて後で書く場合は recordSessionUsageInMemory() + flushSessionUsage() を使う。
export async function recordSessionUsage(
  store: SessionStateStore,
  usage: NonNullableUsage,
  now: Date = new Date(),
): Promise<SessionUsageState> {
  let nextState: SessionUsageState | undefined;

  await store.update((payload) => {
    const previous = parseSessionUsageState(
      payload.segments[SESSION_USAGE_SEGMENT_KEY],
    );
    const nextLatest = cloneUsageForSessionState(usage);
    nextState = {
      updatedAt: now.toISOString(),
      ...(previous?.historyIncomplete ? { historyIncomplete: true } : {}),
      latest: nextLatest,
      latestRequestId: usage.request_id,
      total: addUsageCounters(previous?.total, nextLatest),
      ...(previous?.credits ? { credits: previous.credits } : {}),
    };

    setPrivateRuntimeSegment(payload, nextState);
  });

  if (!nextState) {
    throw new Error('Session usage state update did not produce a payload.');
  }

  return nextState;
}

// 【補足】保存されている直近の使用量を Anthropic 形式の usage として返す（無ければ null）。
// セッション再開直後、まだ新しい応答が無い時点でもコンテキスト使用量を表示/判断できるようにするため。
export async function loadLatestSessionUsage(
  store?: SessionStateStore | null,
): Promise<NonNullableUsage | null> {
  if (!store) {
    return null;
  }

  const segment = await store.getSegment(SESSION_USAGE_SEGMENT_KEY);
  const state = parseSessionUsageState(segment);
  const latest = state?.latest;
  if (!latest) {
    return null;
  }

  return {
    ...usageCountersToAnthropicUsage(latest),
    request_id: state?.latestRequestId,
  };
}

/**
 * Read persisted session credits from a `SessionStateStore` without mutating
 * in-memory tracking state.
 *
 * 日本語
 * メモリ上の追跡状態を変更せずに、`SessionStateStore` から保存済みのセッションクレジットを読む。
 */
export async function loadSessionCreditsSnapshot(
  store?: SessionStateStore | null,
): Promise<SessionCreditsSnapshot> {
  if (!store) {
    return emptySessionCreditsSnapshot();
  }

  const segment = await store.getSegment(SESSION_USAGE_SEGMENT_KEY);
  const state = parseSessionUsageState(segment);
  return buildSessionCreditsSnapshot(state?.credits, state?.historyIncomplete);
}

// 【補足】まだ書き出していない使用量のキャッシュ。totalDelta は前回 flush 以降の増分、dirty は未保存の変更があるか。
interface UsageCache {
  latestRequestId?: string;
  latestUsage: SessionUsageCounters;
  totalDelta: SessionUsageCounters;
  dirty: boolean;
}

// 【補足】WeakMap はキー（ストア）が他から参照されなくなると自動的にエントリも GC される Map。
// ストアの破棄忘れでメモリリークしないよう、ストアごとのキャッシュをここに持つ。
const usageCacheMap = new WeakMap<SessionStateStore, UsageCache>();

interface CreditsCache {
  snapshot: SessionCreditsSnapshot;
  dirty: boolean;
}

const creditsCacheMap = new WeakMap<SessionStateStore, CreditsCache>();

function recordSessionCreditsInMemory(
  store: SessionStateStore,
  snapshot: SessionCreditsSnapshot,
): void {
  creditsCacheMap.set(store, {
    snapshot: cloneSessionCreditsSnapshot(snapshot),
    dirty: true,
  });
}

// 【補足】使用量をメモリ上のキャッシュに記録するだけ（ディスクには書かない）。後で flushSessionUsage() で保存する。
export function recordSessionUsageInMemory(
  store: SessionStateStore,
  usage: NonNullableUsage,
): void {
  let cache = usageCacheMap.get(store);
  if (!cache) {
    cache = { latestUsage: zeroCounters(), totalDelta: zeroCounters(), dirty: false };
    usageCacheMap.set(store, cache);
  }
  const counters = cloneUsageForSessionState(usage);
  cache.latestUsage = counters;
  cache.latestRequestId = usage.request_id;
  cache.totalDelta = addUsageCounters(cache.totalDelta, counters);
  cache.dirty = true;
}

// 【補足】メモリ上のキャッシュ（使用量・クレジット）に未保存の変更があればストアへ書き出す。
// 既存の保存値と合成する: latest は新しい値で上書き、total は増分を加算、credits はスナップショットで置換。
// 書き出し後はキャッシュの増分をリセットする。
export async function flushSessionUsage(
  store: SessionStateStore,
  now: Date = new Date(),
): Promise<void> {
  const cache = usageCacheMap.get(store);
  const creditsCache = creditsCacheMap.get(store);
  if ((!cache || !cache.dirty) && (!creditsCache || !creditsCache.dirty)) {
    return;
  }

  await store.update((payload) => {
    const previous = parseSessionUsageState(
      payload.segments[SESSION_USAGE_SEGMENT_KEY],
    );
    const nextState: SessionUsageState = {
      updatedAt: now.toISOString(),
      ...(previous?.historyIncomplete ? { historyIncomplete: true } : {}),
      latest: cache?.dirty ? cache.latestUsage : previous?.latest,
      latestRequestId: cache?.dirty
        ? cache.latestRequestId
        : previous?.latestRequestId,
      total: cache?.dirty
        ? addUsageCounters(previous?.total, cache.totalDelta)
        : (previous?.total ?? zeroCounters()),
      ...(creditsCache?.dirty
        ? { credits: snapshotToPersistedCredits(creditsCache.snapshot) }
        : previous?.credits
          ? { credits: previous.credits }
          : {}),
    };
    setPrivateRuntimeSegment(payload, nextState);
  });

  if (cache?.dirty) {
    cache.latestUsage = zeroCounters();
    cache.totalDelta = zeroCounters();
    cache.dirty = false;
  }
  if (creditsCache?.dirty) {
    creditsCache.dirty = false;
  }
}

function snapshotToPersistedCredits(
  snapshot: SessionCreditsSnapshot,
): PersistedSessionCredits {
  return {
    total: snapshot.totalCredits,
    byModel: Object.fromEntries(
      Object.entries(snapshot.byModel).map(([model, usage]) => [
        model,
        { credits: usage.credits },
      ]),
    ),
  };
}

function zeroCounters(): SessionUsageCounters {
  return {
    input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    output_tokens: 0,
  };
}

export function cloneUsageForSessionState(
  usage: NonNullableUsage,
): SessionUsageCounters {
  return {
    input_tokens: usage.input_tokens,
    cache_creation_input_tokens: usage.cache_creation_input_tokens,
    cache_read_input_tokens: usage.cache_read_input_tokens,
    output_tokens: usage.output_tokens,
  };
}

// 【補足】's0' セグメントに状態を入れ、暗号化対象のセグメント一覧にも 's0' を加える（重複は Set で除去）。
function setPrivateRuntimeSegment(
  payload: SessionStatePayload,
  state: SessionUsageState,
): void {
  payload.segments[SESSION_USAGE_SEGMENT_KEY] = state;
  payload.encryptedSegmentKeys = [
    ...new Set([...payload.encryptedSegmentKeys, SESSION_USAGE_SEGMENT_KEY]),
  ].sort();
}

// 【補足】ストアから読んだ unknown 型の値を検証して SessionUsageState にする。
// latest・credits・historyIncomplete のどれも無い、または updatedAt が無い場合は「保存値なし」として null。
// total が無い古い形式なら latest（それも無ければ 0）で代用する。
function parseSessionUsageState(value: unknown): SessionUsageState | null {
  if (!isRecord(value)) {
    return null;
  }

  const latest = parseUsage(value['latest']);
  const updatedAt = value['updatedAt'];
  const credits = parsePersistedSessionCredits(value['credits']);
  if (
    (!latest && !credits && value['historyIncomplete'] !== true) ||
    typeof updatedAt !== 'string'
  ) {
    return null;
  }
  const total = parseUsage(value['total']) ?? latest ?? zeroCounters();

  return {
    updatedAt,
    ...(latest ? { latest } : {}),
    ...(value['historyIncomplete'] === true ? { historyIncomplete: true } : {}),
    latestRequestId:
      isString(value['latestRequestId'])
        ? value['latestRequestId']
        : undefined,
    total,
    ...(credits ? { credits } : {}),
  };
}

// 【補足】保存されたクレジット集計を検証して読む。負数や非有限数のモデル別内訳は捨てる。
function parsePersistedSessionCredits(
  value: unknown,
): PersistedSessionCredits | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const total = readNonNegativeNumber(value['total']);
  const rawByModel = value['byModel'];
  if (total === undefined || !isRecord(rawByModel)) {
    return undefined;
  }

  const byModel: Record<string, { credits: number }> = {};
  for (const [model, rawUsage] of Object.entries(rawByModel)) {
    if (!isRecord(rawUsage)) continue;
    const credits = readNonNegativeNumber(rawUsage['credits']);
    if (credits !== undefined) {
      byModel[model] = { credits };
    }
  }
  return { total, byModel };
}

function parseUsage(value: unknown): SessionUsageCounters | null {
  if (!isRecord(value)) {
    return null;
  }

  return {
    input_tokens: readNumber(value['input_tokens']),
    cache_creation_input_tokens: readNumber(
      value['cache_creation_input_tokens'],
    ),
    cache_read_input_tokens: readNumber(value['cache_read_input_tokens']),
    output_tokens: readNumber(value['output_tokens']),
  };
}

function addUsageCounters(
  previous: SessionUsageCounters | undefined,
  next: SessionUsageCounters,
): SessionUsageCounters {
  return {
    input_tokens: (previous?.input_tokens ?? 0) + next.input_tokens,
    cache_creation_input_tokens:
      (previous?.cache_creation_input_tokens ?? 0) +
      next.cache_creation_input_tokens,
    cache_read_input_tokens:
      (previous?.cache_read_input_tokens ?? 0) + next.cache_read_input_tokens,
    output_tokens: (previous?.output_tokens ?? 0) + next.output_tokens,
  };
}

// 【補足】保存用カウンタを、空の usage（cloneUsage()）をベースにした完全な usage オブジェクトへ戻す。
function usageCountersToAnthropicUsage(
  counters: SessionUsageCounters,
): NonNullableUsage {
  return {
    ...cloneUsage(),
    input_tokens: counters.input_tokens,
    cache_creation_input_tokens: counters.cache_creation_input_tokens,
    cache_read_input_tokens: counters.cache_read_input_tokens,
    output_tokens: counters.output_tokens,
  };
}

function readNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function readNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/** 逐字段保留合法的服务端计费事实；缺失或非法字段不推断。 */
// サーバーの課金事実のうち正当なものだけをフィールド単位で残す。欠けている/不正なフィールドは推定しない。
function sanitizeMeteredRequestUsage(
  usage: MeteredRequestUsage,
): MeteredRequestUsage | undefined {
  const credits = readNonNegativeNumber(usage.credits);
  const originalCredits = readNonNegativeNumber(usage.originalCredits);
  const billable =
    typeof usage.billable === 'boolean' ? usage.billable : undefined;
  if (
    credits === undefined &&
    originalCredits === undefined &&
    billable === undefined
  ) {
    return undefined;
  }
  return {
    ...(credits !== undefined ? { credits } : {}),
    ...(originalCredits !== undefined ? { originalCredits } : {}),
    ...(billable !== undefined ? { billable } : {}),
  };
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}
