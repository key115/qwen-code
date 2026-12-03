/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createExecutionLifecycleState,
  createToolLifecycleState,
  createHookLifecycleState,
  extractHookLifecycle,
  reduceHookLifecycle,
  type HookLifecycleState,
  extractExecutionLifecycle,
  extractToolLifecycle,
  getSessionUpdatePayload,
  reduceExecutionLifecycle,
  reduceToolLifecycle,
  type DaemonEvent,
  type ExecutionLifecycleState,
  type ToolLifecycleState,
} from '@qwen-code/sdk/daemon';

// 【補足】このファイルの役割: デーモンのイベントストリーム（SSE）から、LLM リクエスト・ツール実行・
// フックの「ライフサイクル（開始/終了/実行中）」を取り出して蓄積する、セッション単位のライブストア。
// トラジェクトリの「最近の実行」パネルで、実行中のものをリアルタイム表示するために使う。
// - daemon/session/DaemonSessionProvider.tsx が createTrajectoryLiveStore() で作り、
//   セッション接続時に begin()、イベント受信ごとに ingest()、再接続時に reconnect()、
//   ストリーム切断時に invalidate()、セッション解除時に clear() を呼ぶ。
// - 状態の集約（reduce）自体は SDK（@qwen-code/sdk/daemon）の reduceExecutionLifecycle 等に任せている。
// - スナップショットは不変（immutable）オブジェクトで、変更時は新しいオブジェクトを作る（React が参照比較で変化を検知するため）。

// 【補足】ストアの公開状態。status の意味:
// - 'catching-up': 過去イベントのリプレイ中（まだ最新に追いついていない）。
// - 'live': リプレイ完了、リアルタイム受信中。
// - 'stale': 切断・エポック変更などで信頼できなくなった（reason に理由）。
// - 'unavailable': 未接続、またはエポックが不明。
// epoch はイベントバスの世代 ID（デーモン再起動等で変わる）、lastEventId は処理済みの最後のイベント ID。
// hookPromptIds はイベントの promptId → フックの promptId の対応表。
// incomplete は一部のイベントを処理できなかった、truncated は上限（256 件）超過で古いものが捨てられた印。
export interface TrajectoryLiveSnapshot {
  readonly sessionId?: string;
  readonly scope?: string;
  readonly epoch?: string;
  readonly lastEventId?: number;
  readonly status: 'catching-up' | 'live' | 'stale' | 'unavailable';
  readonly reason?: string;
  readonly requests: ExecutionLifecycleState;
  readonly tools: ToolLifecycleState;
  readonly hooks: HookLifecycleState;
  readonly hookPromptIds: ReadonlyMap<string, string>;
  readonly incomplete: boolean;
  readonly truncated: boolean;
}

// 【補足】begin() に渡す初期データ。events は接続時に取得済みの過去イベント（リプレイ対象）。
export interface TrajectoryLiveInput {
  sessionId: string;
  scope: string;
  epoch?: string;
  lastEventId?: number;
  events: readonly DaemonEvent[];
  incomplete: boolean;
}

// 【補足】ストアの操作。owner は「どのセッション接続に属する呼び出しか」を示すオブジェクトで、
// 古い接続からの遅れて届いた呼び出しを無視するために、全メソッドで現在の owner と一致するか確認する。
export interface TrajectoryLiveStore {
  getSnapshot(): TrajectoryLiveSnapshot;
  subscribe(listener: () => void): () => void;
  begin(owner: object, input: TrajectoryLiveInput): void;
  reconnect(owner: object, liveOnly?: boolean): void;
  ingest(owner: object, event: DaemonEvent, epoch?: string): void;
  invalidate(owner: object, reason: string): void;
  clear(): void;
}

function emptySnapshot(): TrajectoryLiveSnapshot {
  return {
    status: 'unavailable',
    requests: createExecutionLifecycleState(),
    tools: createToolLifecycleState(),
    hooks: createHookLifecycleState(),
    hookPromptIds: new Map(),
    incomplete: false,
    truncated: false,
  };
}

// 【補足】'running' のエントリをすべて 'unknown' に変える。切断や再接続で「まだ実行中か」が
// 確かめられなくなったとき、誤って実行中と表示し続けないようにするため。
function unknownRunning(state: TrajectoryLiveSnapshot): TrajectoryLiveSnapshot {
  return {
    ...state,
    hooks: {
      entries: new Map(
        [...state.hooks.entries].map(([key, entry]) => [
          key,
          entry.status === 'running'
            ? { ...entry, status: 'unknown' as const }
            : entry,
        ]),
      ),
    },
    requests: {
      entries: new Map(
        [...state.requests.entries].map(([key, entry]) => [
          key,
          entry.status === 'running'
            ? { ...entry, status: 'unknown' as const }
            : entry,
        ]),
      ),
    },
    tools: {
      entries: new Map(
        [...state.tools.entries].map(([key, entry]) => [
          key,
          entry.status === 'running'
            ? { ...entry, status: 'unknown' as const }
            : entry,
        ]),
      ),
    },
  };
}

// 【補足】イベント 1 件をスナップショットに適用する（例外を投げうる版）。処理:
//   1. history_truncated なら incomplete/truncated を立てるだけ。session_update 以外は無視。
//   2. ペイロードからリクエスト/ツール/フックのライフサイクル情報を抽出。
//   3. hookUpdates 配列が渡された場合（begin() のリプレイ時）はフック更新を溜めて最後にまとめて reduce する。
//   4. 既に知っているエントリへの更新は 'replay' 扱いにして reduce（重複適用で状態が壊れないように）。
//   5. 何も変わらなければ同じ参照を返す（publish で通知を省くため）。
//   6. 上限 256 件に達した状態で新しいエントリが来たら、古いものが追い出されたとして truncated を立てる。
function applyLifecycleUnchecked(
  state: TrajectoryLiveSnapshot,
  event: DaemonEvent,
  source: 'live' | 'replay',
  hookUpdates?: unknown[],
): TrajectoryLiveSnapshot {
  if (event.type === 'history_truncated') {
    return { ...state, incomplete: true, truncated: true };
  }
  if (event.type !== 'session_update') return state;
  const update = getSessionUpdatePayload(event.data);
  const request = extractExecutionLifecycle(update);
  const tool = extractToolLifecycle(update);
  const hook = extractHookLifecycle(update);
  if (hookUpdates && hook) hookUpdates.push({ _meta: { hookLifecycle: hook } });
  const hooks = hookUpdates
    ? state.hooks
    : reduceHookLifecycle(state.hooks, update, { source });
  let hookPromptIds = state.hookPromptIds;
  if (
    hook?.phase === 'started' &&
    event.promptId &&
    hook.sessionId === state.sessionId &&
    !hookPromptIds.has(event.promptId)
  ) {
    hookPromptIds = new Map(hookPromptIds).set(event.promptId, hook.promptId);
  }
  const keyOf = (item: {
    sessionId: string;
    subagentId?: string;
    executionId: string;
  }) =>
    JSON.stringify([item.sessionId, item.subagentId ?? null, item.executionId]);
  const requests = reduceExecutionLifecycle(state.requests, update, {
    source:
      request && state.requests.entries.has(keyOf(request)) ? 'replay' : source,
  });
  const tools = reduceToolLifecycle(state.tools, update, {
    source: tool && state.tools.entries.has(keyOf(tool)) ? 'replay' : source,
  });
  if (
    requests === state.requests &&
    tools === state.tools &&
    hooks === state.hooks &&
    hookPromptIds === state.hookPromptIds
  )
    return state;
  const evicted =
    !state.truncated &&
    ((request !== undefined &&
      state.requests.entries.size === 256 &&
      !state.requests.entries.has(keyOf(request))) ||
      (tool !== undefined &&
        state.tools.entries.size === 256 &&
        !state.tools.entries.has(keyOf(tool))));
  return {
    ...state,
    requests,
    tools,
    hooks,
    hookPromptIds,
    truncated: state.truncated || evicted,
  };
}

function applyLifecycle(
  state: TrajectoryLiveSnapshot,
  event: DaemonEvent,
  source: 'live' | 'replay',
  hookUpdates?: unknown[],
): TrajectoryLiveSnapshot {
  try {
    return applyLifecycleUnchecked(state, event, source, hookUpdates);
  } catch {
    // Match transcript replay's per-frame isolation: bad metadata must not
    // prevent later replay or the shared chat subscription from being consumed.
    // （トランスクリプトのリプレイと同じく、フレーム単位で失敗を隔離する。不正なメタデータがあっても、
    //  後続のリプレイや共有チャット購読の処理を止めてはならない）
    return { ...state, incomplete: true };
  }
}

// 【補足】ストアの実装（クロージャで状態を保持）。内部状態:
// - owner: 現在のセッション接続。cursor: 処理済みイベント ID（重複・巻き戻りを捨てる）。
// - busEpoch: イベントバスの世代。変わったら履歴の連続性が失われたとして stale にする。
// - liveOnly: 再接続時に「リプレイ無しで新着だけ受ける」モードか。
// - transient(): 'stream_closed' / 'stream_error' は一時的な切断なので reconnect で復帰を許す。
export function createTrajectoryLiveStore(): TrajectoryLiveStore {
  let owner: object | undefined;
  let snapshot = emptySnapshot();
  let cursor: number | undefined;
  let busEpoch: string | undefined;
  let liveOnly = false;
  const transient = (reason?: string) =>
    reason === 'stream_closed' || reason === 'stream_error';
  const listeners = new Set<() => void>();
  const publish = (next: TrajectoryLiveSnapshot) => {
    if (next === snapshot) return;
    snapshot = { ...next, lastEventId: cursor, epoch: busEpoch };
    listeners.forEach((listener) => listener());
  };
  const invalidate = (candidate: object, reason: string) => {
    if (candidate !== owner) return;
    if (snapshot.status === 'stale' && !transient(snapshot.reason)) return;
    publish({ ...unknownRunning(snapshot), status: 'stale', reason });
  };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    // 【補足】新しいセッション接続の開始。過去イベントをリプレイして 'catching-up' 状態で公開する。
    begin(candidate, input) {
      if (candidate === owner) return;
      owner = candidate;
      cursor = input.lastEventId;
      busEpoch = input.epoch;
      liveOnly = false;
      let next: TrajectoryLiveSnapshot = {
        ...emptySnapshot(),
        sessionId: input.sessionId,
        scope: input.scope,
        epoch: input.epoch,
        lastEventId: input.lastEventId,
        status: 'catching-up',
        incomplete: input.incomplete,
      };
      const hookUpdates: unknown[] = [];
      for (const event of input.events)
        next = applyLifecycle(next, event, 'replay', hookUpdates);
      next = {
        ...next,
        hooks: reduceHookLifecycle(next.hooks, hookUpdates, {
          source: 'replay',
        }),
      };
      publish(next);
    },
    // 【補足】一時的な切断からの再接続。実行中は不明扱いにして 'catching-up' に戻す。
    // 一時的でない理由で stale になっている場合は復帰させない。
    reconnect(candidate, nextLiveOnly = false) {
      if (
        candidate !== owner ||
        (snapshot.status === 'stale' && !transient(snapshot.reason))
      )
        return;
      liveOnly = nextLiveOnly;
      publish({
        ...unknownRunning(snapshot),
        status: 'catching-up',
        reason: undefined,
      });
    },
    // 【補足】ライブイベント 1 件の受信。判定順:
    //   1. エポックが変わった → stale（epoch_reset）。
    //   2. state_resync_required / セッション終了 / ストリームエラー → invalidate。
    //   3. stale 中は以降を無視。replay_complete → 'live'（エポック不明なら 'unavailable'）。
    //   4. 処理済み ID 以下のイベントは捨て、それ以外を適用する。
    ingest(candidate, event, epoch) {
      if (candidate !== owner) return;
      if (epoch !== undefined && busEpoch !== undefined && epoch !== busEpoch) {
        cursor = undefined;
        busEpoch = epoch;
        publish({
          ...unknownRunning(snapshot),
          status: 'stale',
          reason: 'epoch_reset',
          epoch,
          lastEventId: undefined,
        });
        return;
      }
      busEpoch = epoch ?? busEpoch;
      if (event.type === 'state_resync_required') {
        const data = event.data;
        const reason =
          data &&
          typeof data === 'object' &&
          'reason' in data &&
          typeof data.reason === 'string'
            ? data.reason
            : 'state_resync_required';
        invalidate(candidate, reason);
        return;
      }
      if (
        event.type === 'session_closed' ||
        event.type === 'session_died' ||
        event.type === 'stream_error'
      ) {
        invalidate(candidate, event.type);
        return;
      }
      if (snapshot.status === 'stale') return;
      if (event.type === 'replay_complete') {
        liveOnly = false;
        publish({
          ...snapshot,
          epoch: busEpoch,
          status: busEpoch === undefined ? 'unavailable' : 'live',
          reason: busEpoch === undefined ? 'epoch_unavailable' : undefined,
        });
        return;
      }
      if (event.id !== undefined && cursor !== undefined && event.id <= cursor)
        return;
      cursor = event.id ?? cursor;
      const state =
        liveOnly && busEpoch !== undefined
          ? { ...snapshot, status: 'live' as const, reason: undefined }
          : snapshot;
      if (state !== snapshot) liveOnly = false;
      const next = applyLifecycle(
        state,
        event,
        state.status === 'live' ? 'live' : 'replay',
      );
      publish(next);
    },
    invalidate,
    clear() {
      owner = undefined;
      cursor = undefined;
      busEpoch = undefined;
      liveOnly = false;
      publish(emptySnapshot());
    },
  };
}
