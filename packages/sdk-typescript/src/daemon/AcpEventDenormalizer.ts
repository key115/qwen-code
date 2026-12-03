/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP（Agent Client Protocol: JSON-RPC 2.0 ベースのエージェント通信プロトコル）の
// 通知メッセージを、SDK 共通のイベント型 DaemonEvent に変換（denormalize）する。
// REST の SSE では daemon がすでに DaemonEvent 形式で送ってくるが、ACP（WebSocket / HTTP）では
// JSON-RPC 通知として届くため、この変換が必要になる。
// 主な呼び出し元: AcpWsTransport.ts と AcpHttpTransport.ts（受信した通知ごとに denormalizeAcpNotification を呼ぶ）。
import type { DaemonEvent } from './types.js';

// ---------------------------------------------------------------------------
// JSON-RPC notification shape
// JSON-RPC 通知の形
// ---------------------------------------------------------------------------

/**
 * A JSON-RPC 2.0 notification (no `id` field). ACP transports receive
 * these on the wire and must convert them to `DaemonEvent`.
 *
 * 日本語
 * JSON-RPC 2.0 の通知（notification。`id` フィールドを持たない）。ACP トランスポートは
 * これを通信路上で受け取り、`DaemonEvent` に変換しなければならない。
 * 【補足】id を持つものは「リクエスト／レスポンス」で、応答を待つ。id の無い通知は一方通行。
 */
export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// AcpEventDenormalizer
// AcpEventDenormalizer（ACP イベントの変換処理）
// ---------------------------------------------------------------------------

/**
 * Monotonic id generator for ACP-sourced events. ACP notifications do
 * not carry a per-session monotonic id the way REST SSE frames do.
 * The denormalizer stamps a local monotonic id so the SDK's
 * `reduceDaemonSessionEvent` / `advanceLastEventId` contract is
 * satisfied. These ids are NOT compatible with the REST daemon's
 * `Last-Event-ID` replay — `AcpWsTransport.supportsReplay = false`
 * reflects this.
 *
 * 日本語
 * ACP 由来のイベント用の単調増加（monotonic）ID 生成器。ACP 通知には、REST の SSE フレームのような
 * セッションごとの単調増加 ID が付いていない。そこで変換器がローカルで単調増加 ID を付け、
 * SDK の `reduceDaemonSessionEvent` / `advanceLastEventId` の約束事（契約）を満たす。
 * この ID は REST daemon の `Last-Event-ID` による再送（replay）とは互換性がない —
 * `AcpWsTransport.supportsReplay = false` はそれを反映している。
 * 【補足】モジュールスコープの変数なので、プロセス内のすべての ACP 接続・セッションで共有される。
 */
let nextSyntheticId = 1;

/**
 * Convert an ACP JSON-RPC notification into a `DaemonEvent`.
 *
 * Mapping rules:
 *   - `session/update` notification → `DaemonEvent` with the `type`
 *     field read from `params.type`. The full `params` object becomes
 *     `data`.
 *   - `_qwen/notify` notification → `DaemonEvent` with `type` and
 *     `data` read from `params`.
 *   - Notifications with `method` matching a known daemon event type
 *     directly (e.g. `memory_changed`, `agent_changed`) are passed
 *     through with `params` as `data`.
 *
 * Returns `undefined` for notifications that don't map to any known
 * `DaemonEvent` shape (the caller silently drops them).
 *
 * 日本語
 * ACP の JSON-RPC 通知を `DaemonEvent` に変換する。
 *
 * 対応付けの規則:
 *   - `session/update` 通知 → `params.type` から読んだ `type` を持つ `DaemonEvent`。
 *     `params` 全体が `data` になる。
 *     【補足】下の実装では現行形式（params.update.sessionUpdate が型）を優先し、
 *     この記述は旧形式の説明になっている。
 *   - `_qwen/notify` 通知 → `params` から読んだ `type` と `data` を持つ `DaemonEvent`。
 *   - `method` が既知の daemon イベント種別（例: `memory_changed`, `agent_changed`）に直接一致する
 *     通知は、`params` を `data` としてそのまま通す。
 *     【注意: 実装との差異】実装は既知の種別リストと照合しておらず、method に `_` か `/` を含めば
 *     何でもイベントとして通す。
 *
 * 既知の `DaemonEvent` の形に当てはまらない通知には `undefined` を返す（呼び出し側は黙って捨てる）。
 */
export function denormalizeAcpNotification(
  notification: JsonRpcNotification,
): DaemonEvent | undefined {
  const params = notification.params ?? {};

  // Primary path: session/update carries the event payload inside
  // params.update.sessionUpdate.  The daemon's `translateEvent` sends:
  //   { method: "session/update", params: { sessionId, update: { sessionUpdate: "<type>", ...fields } } }
  // The `update` object (or `update.sessionUpdate` string for the type)
  // is the canonical event data.
  //
  // 日本語
  // 主経路: session/update はイベントの中身を params.update.sessionUpdate に入れて運ぶ。
  // daemon の `translateEvent` は次の形で送る:
  //   { method: "session/update", params: { sessionId, update: { sessionUpdate: "<type>", ...fields } } }
  // `update` オブジェクト（型は `update.sessionUpdate` 文字列）が正規のイベントデータである。
  if (notification.method === 'session/update') {
    const rawUpdate = isRecord(params['update']) ? params['update'] : undefined;

    // New format (current daemon): type at update.sessionUpdate, data
    // is the update object itself.
    // Legacy format: type at params.type, data at params.data.
    //
    // 日本語
    // 新形式（現行 daemon）: 型は update.sessionUpdate、データは update オブジェクト自身。
    // 旧形式（legacy）: 型は params.type、データは params.data。
    // 【補足】ネストした三項演算子: rawUpdate があれば新形式の読み方、なければ旧形式の読み方をする。
    const type = rawUpdate
      ? typeof rawUpdate['sessionUpdate'] === 'string'
        ? rawUpdate['sessionUpdate']
        : undefined
      : typeof params['type'] === 'string'
        ? params['type']
        : undefined;
    if (!type || type.length === 0) return undefined;

    // Build the event data payload. For the new format, spread the
    // update object and inject sessionId so the WS transport's
    // per-session filter (event.data.sessionId) works. For the
    // legacy format, use params.data or fall back to params itself.
    //
    // 日本語
    // イベントのデータ部分を組み立てる。新形式では update オブジェクトを展開（spread）し、
    // sessionId を注入する。こうすると WS トランスポートのセッション別フィルター
    // （event.data.sessionId を見る）が機能する。旧形式では params.data、なければ params 自体を使う。
    let data: unknown;
    if (rawUpdate) {
      const d: Record<string, unknown> = { ...rawUpdate };
      if (typeof params['sessionId'] === 'string') {
        d['sessionId'] = params['sessionId'];
      }
      data = d;
    } else {
      data = params['data'] ?? params;
    }

    // _meta may live inside the update object or at params level.
    // _meta は update オブジェクトの中にある場合と、params の階層にある場合がある。
    const meta = rawUpdate
      ? isRecord(rawUpdate['_meta'])
        ? rawUpdate['_meta']
        : isRecord(params['_meta'])
          ? params['_meta']
          : undefined
      : isRecord(params['_meta'])
        ? params['_meta']
        : undefined;

    return {
      id: nextSyntheticId++,
      v: 1,
      type,
      data,
      _meta: meta,
      originatorClientId:
        typeof params['originatorClientId'] === 'string'
          ? params['originatorClientId']
          : undefined,
    };
  }

  // Extension path: _qwen/notify is a generic notification envelope. The
  // daemon's session-stream `translateEvent` stamps the event name under
  // `kind` (e.g. `state_resync_required`, `replay_complete`, `stream_error`),
  // while other producers use `type`. Accept either — preferring `type` — so a
  // `kind`-tagged notify isn't silently dropped (which would, e.g., starve the
  // SDK of the ring-overflow `state_resync_required` signal during a resume).
  //
  // 日本語
  // 拡張経路: _qwen/notify は汎用の通知の封筒（envelope）である。daemon のセッションストリームの
  // `translateEvent` はイベント名を `kind`（例: `state_resync_required`, `replay_complete`, `stream_error`）
  // に入れるが、他の送信元は `type` を使う。どちらも受け付け（`type` を優先）、`kind` 付きの
  // notify を黙って捨てないようにする（捨てると、例えば再開中にリングバッファ溢れを知らせる
  // `state_resync_required` 信号が SDK に届かなくなる）。
  if (notification.method === '_qwen/notify') {
    // Prefer a NON-EMPTY `type`; otherwise fall back to `kind`. An empty-string
    // `type` (e.g. a proxy that strips it to '') must not win over a valid
    // `kind` and drop the event on the length guard below — that would starve
    // the SDK of state_resync_required/replay_complete/stream_error on resume.
    //
    // 日本語
    // 空でない `type` を優先し、なければ `kind` にフォールバックする。空文字の `type`
    // （例: プロキシが '' に削ってしまった場合）が有効な `kind` に勝って、下の長さチェックで
    // イベントが捨てられてはならない — 再開時に state_resync_required/replay_complete/stream_error が
    // SDK に届かなくなるため。
    const type =
      typeof params['type'] === 'string' && params['type'].length > 0
        ? params['type']
        : params['kind'];
    if (typeof type !== 'string' || type.length === 0) return undefined;
    return {
      id: nextSyntheticId++,
      v: 1,
      type,
      data: params['data'] ?? params,
      _meta: isRecord(params['_meta']) ? params['_meta'] : undefined,
      originatorClientId:
        typeof params['originatorClientId'] === 'string'
          ? params['originatorClientId']
          : undefined,
    };
  }

  // Workspace events arrive as top-level methods matching the event
  // type name directly (e.g. `memory_changed`, `agent_changed`,
  // `auth_device_flow_started`).
  //
  // 日本語
  // ワークスペースのイベントは、イベント種別名そのものをトップレベルのメソッド名として届く
  // （例: `memory_changed`, `agent_changed`, `auth_device_flow_started`）。
  if (notification.method.includes('_') || notification.method.includes('/')) {
    // Extract the event type: for `namespace/event` use the event
    // part; for `snake_case` names use the full method.
    //
    // 日本語
    // イベント種別を取り出す: `namespace/event` 形式なら event 部分、`snake_case` 名ならメソッド名全体を使う。
    // 【補足】split('/').pop()! の `!` は「pop() は undefined を返さない」という非 null アサーション。
    const type = notification.method.includes('/')
      ? notification.method.split('/').pop()!
      : notification.method;

    return {
      id: nextSyntheticId++,
      v: 1,
      type,
      data: params,
      _meta: isRecord(params['_meta']) ? params['_meta'] : undefined,
      originatorClientId:
        typeof params['originatorClientId'] === 'string'
          ? params['originatorClientId']
          : undefined,
    };
  }

  return undefined;
}

/**
 * Filter a mixed stream of ACP notifications, yielding only
 * `DaemonEvent`s for the specified session. Events without a
 * `sessionId` field in their data are considered workspace-scoped
 *
 * 日本語
 * ACP 通知が混在したストリームを絞り込み、指定セッションの `DaemonEvent` だけを返す。
 * data に `sessionId` フィールドを持たないイベントはワークスペース単位（workspace-scoped）とみなし、
 * 常に返す（全セッションに配る）。
 * 【補足】`function*` はジェネレーター関数（Java の Iterator を手軽に書ける構文）で、yield で 1 件ずつ返す。
 * and are always yielded (they fan out to all sessions).
 */
export function* filterEventsBySession(
  events: Iterable<DaemonEvent>,
  sessionId: string,
): Generator<DaemonEvent> {
  for (const event of events) {
    const data = event.data;
    if (isRecord(data)) {
      const eventSessionId = data['sessionId'];
      // If the event has a sessionId, only yield if it matches.
      // Events without sessionId are workspace-scoped and pass through.
      //
      // 日本語
      // イベントが sessionId を持つなら、一致する場合だけ返す。
      // sessionId を持たないイベントはワークスペース単位なので素通しする。
      if (
        typeof eventSessionId === 'string' &&
        eventSessionId.length > 0 &&
        eventSessionId !== sessionId
      ) {
        continue;
      }
    }
    yield event;
  }
}

/**
 * Reset the synthetic id counter. Exposed for testing only.
 * 日本語: 合成 ID のカウンターを初期化する。テスト専用に公開している。
 * @internal
 */
export function _resetSyntheticIdCounter(): void {
  nextSyntheticId = 1;
}

// 【補足】isRecord: プレーンなオブジェクト（{} リテラルや Object.create(null)）かを判定する型ガード（type guard）。
// 戻り値の `value is Record<...>` により、true の分岐では value がその型として扱われる。
// 配列やクラスインスタンス（Date 等）は除外する。
function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}
