/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Centralized error taxonomy for ACP bridge operations.
 *
 * Each class is a structurally-distinct subclass of `Error` that the
 * HTTP route layer (and embedded callers) can `instanceof`-branch on
 * to map to a specific status code without text-matching the message.
 * The fields on each class (`sessionId`, `bound`/`requested`, `limit`,
 * etc.) are the structured payload that `sendBridgeError` surfaces in
 * the JSON body, so SDK consumers can render typed prompts (e.g.
 * "session limit reached, retry after N seconds") without parsing
 * free-form text.
 *
 *
 * The bridge package owns the error contract directly. The
 * 7 error classes server.ts imports + 1 each from workspace-agents.ts
 * and workspace-memory.ts continue to resolve through the
 * httpAcpBridge.ts re-export shim.
 *
 * 日本語
 * ACP ブリッジ（ACP bridge）操作のエラー分類（error taxonomy）を一か所に集めたもの。
 *
 * 各クラスは `Error` の構造的に区別できるサブクラスで、HTTP ルート層（や組み込みの
 * 呼び出し元）がメッセージ文字列を照合せずに `instanceof` で分岐し、特定のステータス
 * コードへ対応付けられるようにしている。各クラスのフィールド（`sessionId`、
 * `bound`/`requested`、`limit` など）は `sendBridgeError` が JSON ボディに載せる
 * 構造化ペイロードであり、SDK の利用側は自由形式のテキストを解析せずに型付きの案内
 * （例:「セッション上限に達しました。N 秒後に再試行してください」）を表示できる。
 *
 * エラーの契約（contract）はブリッジパッケージが直接所有する。server.ts が import
 * する 7 つのエラークラスと、workspace-agents.ts・workspace-memory.ts からの各 1 つは、
 * 引き続き httpAcpBridge.ts の再エクスポート用シム（re-export shim）経由で解決される。
 *
 * 【注意: 実装との差異】基準コミット時点で `httpAcpBridge.ts` というファイルは
 * リポジトリ内に見当たらない。実際には packages/cli 側の各ファイルが
 * `@qwen-code/acp-bridge/bridgeErrors` を直接 import している
 * （例: packages/cli/src/serve/server/error-response.ts、
 * packages/cli/src/serve/acp-session-bridge.ts）。上記の説明は過去の構成の名残と思われる【推測】。
 */

// 【補足】このファイルの役割: デーモン（`qwen serve`）と ACP ブリッジが投げる「型付きエラー」の定義集。
// - 投げる側: packages/acp-bridge/src/session-control-plane.ts（セッション操作全般）、
//   spawnChannel.ts（子プロセス容量）、bridgeClient.ts / permissionMediator.ts（権限投票）など。
// - 受ける側: packages/cli/src/serve/server/error-response.ts の sendBridgeError() /
//   sendPermissionVoteError() が `instanceof` の長い連鎖でクラスを判定し、HTTP ステータス
//   （400/403/404/409/501/502/503 など）と JSON の `code` に変換する。
// - Java でいえば「業務例外クラス群」と「@ExceptionHandler での例外→ステータス変換」の
//   前者に相当する。TypeScript の `instanceof` はクラスの同一性で判定するため、同じモジュールから
//   import しないと一致しない点に注意（packages/cli/src/serve/acp-http/dispatch.ts のコメント参照）。
// - フィールドに `readonly` を付けたコンストラクタ引数（パラメータプロパティ）は、
//   Java の final フィールド＋コンストラクタ代入をまとめて書く TypeScript の省略記法。

import { RequestError } from '@agentclientprotocol/sdk';
import { MAX_WORKSPACE_PATH_LENGTH } from './workspacePaths.js';

// 【補足】ACP エージェント（CLI 側）が「生成中でないのに cancel された」ときに投げるメッセージ本文。
// packages/cli/src/acp-integration/session/Session.ts がこの定数で投げ、
// 下の isNotCurrentlyGeneratingCancelError() が受け側で照合する。
// `as const` は型を string ではなくリテラル型 'Not currently generating' に固定する指定。
export const NOT_CURRENTLY_GENERATING_CANCEL_MESSAGE =
  'Not currently generating' as const;

// 【補足】ACP 子プロセス（エージェント）の同時起動数が上限に達したことを表す構造化データ。
// `code` はリテラル型なので、JSON 化して返しても SDK 側で判別可能なユニオン（discriminated union）
// として扱える。error-response.ts で 503 + この 3 フィールドとして返される。
export interface AcpChildCapacity {
  code: 'acp_child_capacity_exhausted';
  maxConcurrentChildren: number;
  committedAcpChildren: number;
}

// 【補足】ACP 子プロセスの同時実行上限（maxConcurrentChildren）超過エラー。
// packages/acp-bridge/src/spawnChannel.ts が子プロセス起動前の容量確認で投げる。
// `implements AcpChildCapacity` により、エラー自体が上のインターフェースの形を満たす。
export class AcpChildCapacityExceededError
  extends Error
  implements AcpChildCapacity
{
  override readonly name = 'AcpChildCapacityExceededError';
  readonly code = 'acp_child_capacity_exhausted' as const;

  constructor(
    readonly maxConcurrentChildren: number,
    readonly committedAcpChildren: number,
  ) {
    super(
      'The service has reached its concurrent process limit. Try again later or cancel this operation.',
    );
  }
}

// 【補足】デーモン所有のスタンドアロンセッション作成に失敗したことを表す。
// `dispatched` は「子プロセスへ作成要求が送られた後の失敗か」を示し、
// packages/cli/src/serve/conversations/standalone-session-service.ts が後始末や
// 再試行可否の判断に使う。`{ cause }` は ES2022 の Error cause（Java の例外チェーン相当）。
export class StandaloneSessionSpawnError extends Error {
  override readonly name = 'StandaloneSessionSpawnError';

  constructor(
    readonly dispatched: boolean,
    cause: unknown,
  ) {
    super('Daemon-owned standalone session creation failed', { cause });
  }
}

/**
 * ACP idle-cancel compatibility contract.
 *
 * The current CLI agent throws `NOT_CURRENTLY_GENERATING_CANCEL_MESSAGE`
 * when a client sends `cancel` while no prompt is active. Older ACP
 * surfaces may wrap that text in either `message` or `data.details`.
 * Treat harmless wording extensions such as
 * "Not currently generating (session idle)" as the same no-op cancel,
 * but keep this matcher narrow so unrelated cancel failures still
 * propagate to callers.
 *
 * 日本語
 * ACP のアイドル時 cancel に関する互換性の約束事。
 *
 * 現在の CLI エージェントは、プロンプトが実行中でないときにクライアントが `cancel` を送ると
 * `NOT_CURRENTLY_GENERATING_CANCEL_MESSAGE` を投げる。古い ACP 実装はこの文言を
 * `message` か `data.details` のどちらかに包んで返すことがある。
 * "Not currently generating (session idle)" のような無害な文言の拡張は同じ「何もしない cancel」
 * として扱うが、無関係な cancel 失敗は呼び出し元へ伝播するよう、この判定は狭く保つ。
 *
 * 【補足】packages/cli/src/acp-integration/acpAgent.ts などから呼ばれ、true なら
 * cancel 失敗をエラー扱いせず握りつぶす。`err: unknown` を受け取り、`typeof` と
 * 型アサーション（`as { ... }`）で安全にプロパティを覗くのは、TypeScript で
 * 型の分からない例外を扱う定番の書き方（Java の catch (Exception e) と違い、JS では
 * 何でも throw できるため）。
 */
export function isNotCurrentlyGeneratingCancelError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const maybe = err as { message?: unknown; data?: unknown };
  if (isNotCurrentlyGeneratingText(maybe.message)) return true;
  if (!maybe.data || typeof maybe.data !== 'object') return false;
  return isNotCurrentlyGeneratingText(
    (maybe.data as { details?: unknown }).details,
  );
}

// 【補足】文字列であり、単語境界（\b）付きで大文字小文字を無視して
// "not currently generating" を含むかを判定する。
function isNotCurrentlyGeneratingText(value: unknown): boolean {
  return (
    typeof value === 'string' && /\bnot currently generating\b/i.test(value)
  );
}

// 【補足】指定 ID のセッションが存在しない（または終了処理中）ことを表す。
// error-response.ts で 404 に変換される。`code` が 'session_closing' のときは
// 「存在はしたが閉じている途中」を区別できる。`extra` はメッセージへの追記用。
export class SessionNotFoundError extends Error {
  readonly sessionId: string;
  readonly code: 'session_not_found' | 'session_closing';
  constructor(
    sessionId: string,
    extra?: string,
    code: 'session_not_found' | 'session_closing' = 'session_not_found',
  ) {
    super(`No session with id "${sessionId}"` + (extra ? `. ${extra}` : ''));
    this.name = 'SessionNotFoundError';
    this.sessionId = sessionId;
    this.code = code;
  }
}

/**
 * A caller-supplied session ID that a paired Bridge rejects before dispatch.
 * Direct ACP callers still see invalid params (-32602); hosts map `errorKind`
 * to 400 `invalid_session_id` or 409 `session_id_conflict`. An invalid ID is
 * not echoed back.
 *
 * 日本語
 * 呼び出し元が指定したセッション ID を、ペアになった Bridge（paired Bridge）がディスパッチ前に
 * 拒否したことを表す。ACP を直接呼ぶ側には従来どおり invalid params（-32602）として見え、
 * ホストは `errorKind` を 400 `invalid_session_id` または 409 `session_id_conflict` に
 * 対応付ける。不正な ID はメッセージに含めて返さない（エコーしない）。
 *
 * 【補足】`RequestError` は ACP SDK の JSON-RPC エラー型。-32602 は JSON-RPC 2.0 で
 * 「Invalid params」を表す標準コード。不正 ID を返さないのは、攻撃者が送った任意文字列を
 * レスポンスに反射させないため（ログ・UI への注入対策）と考えられる【推測】。
 */
export class RequestedSessionIdRejectedError extends RequestError {
  override readonly name = 'RequestedSessionIdRejectedError';

  constructor(
    readonly errorKind: 'invalid_session_id' | 'session_id_conflict',
    readonly sessionId?: string,
  ) {
    super(
      -32602,
      errorKind === 'invalid_session_id'
        ? 'Invalid params: Requested session ID is invalid'
        : `Invalid params: Session ${sessionId} is already live`,
      errorKind === 'invalid_session_id'
        ? { errorKind }
        : { errorKind, sessionId },
    );
  }
}

/** Managed sessions cannot be branched or forked into side tasks. （Managed 実行エンジン上のセッションは、分岐（branch）やサイドタスクへのフォークができない。） */
export class ManagedSessionBranchUnsupportedError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(
      `Session ${sessionId} runs on the Managed execution engine, which does not support branching`,
    );
    this.name = 'ManagedSessionBranchUnsupportedError';
    this.sessionId = sessionId;
  }
}

// 【補足】アーカイブ済みセッションを読み込もうとした（先にアーカイブ解除が必要）。409 に変換される。
export class SessionArchivedError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(`Session "${sessionId}" is archived. Unarchive it before loading.`);
    this.name = 'SessionArchivedError';
    this.sessionId = sessionId;
  }
}

// Used by daemon archived-export routes; ACP itself does not throw this error.
// デーモンのアーカイブ済みエクスポート用ルートで使う。ACP 自体はこのエラーを投げない。
// 【補足】アクティブなセッションを「アーカイブ領域から」エクスポートしようとした場合に 409 となる。
export class SessionNotArchivedError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(
      `Session "${sessionId}" is active. Archive it before exporting from archived storage.`,
    );
    this.name = 'SessionNotArchivedError';
    this.sessionId = sessionId;
  }
}

// 【補足】同じセッション ID がアクティブ領域とアーカイブ領域の両方に存在する不整合状態。
// どちらを読むべきか決められないため読み込みを拒否し、削除を促す（409）。
export class SessionConflictError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(
      `Session "${sessionId}" exists in both active and archived directories. ` +
        `Delete the session with POST /sessions/delete before loading.`,
    );
    this.name = 'SessionConflictError';
    this.sessionId = sessionId;
  }
}

// 【補足】アーカイブ／アーカイブ解除の最中でセッションがロックされている（後で再試行、409）。
// `lockKind` は保持されているロックが排他（exclusive）か共有（shared）かを示す。
export class SessionArchivingError extends Error {
  readonly sessionId: string;
  readonly lockKind: 'exclusive' | 'shared';

  constructor(
    sessionId: string,
    lockKind: 'exclusive' | 'shared' = 'exclusive',
  ) {
    super(
      `Session "${sessionId}" is being archived or unarchived; retry later.`,
    );
    this.name = 'SessionArchivingError';
    this.sessionId = sessionId;
    this.lockKind = lockKind;
  }
}

/**
 * Why a restore of this id is fenced.
 *
 * `restore_in_progress` is the ordinary case: a restore is running and the
 * caller can retry shortly. `awaiting_abandoned_cleanup` means the public
 * caller already received a timeout or registration failure, but registration
 * or cleanup has not settled yet. Its conservative backoff is not an estimate
 * of when cleanup will complete.
 *
 * 日本語
 * この ID の復元（restore）が柵（fence）で止められている理由。
 *
 * `restore_in_progress` は通常のケースで、復元が実行中なので呼び出し元は少し待って再試行できる。
 * `awaiting_abandoned_cleanup` は、公開側の呼び出し元はすでにタイムアウトや登録失敗を
 * 受け取っているが、登録または後始末がまだ確定していない状態。その控えめな待機時間
 * （backoff）は、後始末がいつ終わるかの見積もりではない。
 *
 * 【補足】TypeScript の文字列リテラルのユニオン型（`'a' | 'b'`）は、Java の enum に近い
 * 役割を持つが、実行時には単なる文字列としてそのまま JSON に載せられる。
 */
export type RestoreInProgressReason =
  | 'restore_in_progress'
  | 'awaiting_abandoned_cleanup';

/** Fallback retry hint, in seconds, for an ordinary in-flight restore. （通常の進行中の復元に対する、既定の再試行待ち時間（秒）。） */
export const RESTORE_IN_PROGRESS_RETRY_AFTER_SECONDS = 5;

/**
 * A session-id registration operation. `requestedAction` is the caller's
 * operation; `activeAction` is the operation that already owns the id.
 * `spawn` means a fresh `POST /session` carrying a caller-supplied id.
 *
 * 日本語
 * セッション ID の登録操作の種類。`requestedAction` は呼び出し元が要求した操作、
 * `activeAction` はすでにその ID を所有している（実行中の）操作。
 * `spawn` は、呼び出し元指定の ID を持つ新規の `POST /session` を意味する。
 */
export type RestoreBlockedAction = 'load' | 'resume' | 'spawn';

// 【補足】同じセッション ID に対して load/resume/spawn が並行して走るのを防ぐための拒否エラー。
// error-response.ts で 409 ＋ `Retry-After: retryAfterSeconds` に変換される。
// メッセージは reason と activeAction の組み合わせで 3 通りに分岐する:
//   1. awaiting_abandoned_cleanup → 放棄された登録の後始末待ち
//   2. activeAction が spawn → 別の spawn が同じ ID を登録中
//   3. それ以外 → session/load または session/resume で復元中
export class RestoreInProgressError extends Error {
  readonly sessionId: string;
  readonly activeAction: RestoreBlockedAction;
  readonly requestedAction: RestoreBlockedAction;
  readonly reason: RestoreInProgressReason;
  readonly retryAfterSeconds: number;

  constructor(
    sessionId: string,
    activeAction: RestoreBlockedAction,
    requestedAction: RestoreBlockedAction,
    opts?: {
      reason?: RestoreInProgressReason;
      retryAfterSeconds?: number;
    },
  ) {
    const reason = opts?.reason ?? 'restore_in_progress';
    const retryTarget =
      requestedAction === 'spawn' ? 'the spawn' : `session/${requestedAction}`;
    const activeTarget =
      activeAction === 'spawn'
        ? 'a caller-supplied-id spawn'
        : `session/${activeAction}`;
    super(
      reason === 'awaiting_abandoned_cleanup'
        ? `Session "${sessionId}" has an abandoned registration from ${activeTarget} whose cleanup has not settled yet; retry ${retryTarget} once cleanup completes`
        : activeAction === 'spawn'
          ? `Session "${sessionId}" is already being registered by ${activeTarget}; retry ${retryTarget} after it completes`
          : `Session "${sessionId}" is already being restored via ${activeTarget}; retry ${retryTarget} after it completes`,
    );
    this.name = 'RestoreInProgressError';
    this.sessionId = sessionId;
    this.activeAction = activeAction;
    this.requestedAction = requestedAction;
    this.reason = reason;
    this.retryAfterSeconds =
      opts?.retryAfterSeconds ?? RESTORE_IN_PROGRESS_RETRY_AFTER_SECONDS;
  }
}

/**
 * Thrown by `spawnOrAttach` when `req.sessionScope` is set to a value
 * outside the `'single' | 'thread'` enum. The HTTP route validates the
 * body field at the boundary first (so HTTP callers get a typed
 * `400 invalid_session_scope` before ever reaching the bridge); this
 * class exists for direct callers — tests, embeds, future entry points
 * — and so the route's catch-block can translate it back to the same
 * 400 shape rather than the generic 500 every other thrown `Error`
 * collapses to. Distinct type so routes can branch without
 * text-matching the message.
 *
 * 日本語
 * `req.sessionScope` に `'single' | 'thread'` 以外の値が指定されたとき `spawnOrAttach` が投げる。
 * HTTP ルートは境界で先にボディのフィールドを検証する（そのため HTTP の呼び出し元はブリッジに
 * 届く前に型付きの `400 invalid_session_scope` を受け取る）。このクラスは直接の呼び出し元
 * （テスト、組み込み利用、将来のエントリポイント）のために存在し、ルートの catch ブロックが
 * 他の `Error` のように汎用 500 に潰さず、同じ 400 の形へ戻せるようにする。
 * 型を分けているので、ルートはメッセージ文字列を照合せずに分岐できる。
 */
export class InvalidSessionScopeError extends Error {
  readonly sessionScope: unknown;
  constructor(sessionScope: unknown) {
    super(
      `Invalid sessionScope: ${JSON.stringify(sessionScope)}. ` +
        `Expected 'single' or 'thread'.`,
    );
    this.name = 'InvalidSessionScopeError';
    this.sessionScope = sessionScope;
  }
}

/**
 * Thrown by `spawnOrAttach` when a fresh-spawn would push `sessionCount`
 * past `BridgeOptions.maxSessions`. The HTTP route maps this to 503
 * with a `Retry-After` hint. Attaches (same workspace under `single`
 * scope) never trip this — only NEW children. Distinct error type so
 * routes can branch without text-matching.
 *
 * 日本語
 * 新規起動によって `sessionCount` が `BridgeOptions.maxSessions` を超える場合に
 * `spawnOrAttach` が投げる。HTTP ルートはこれを `Retry-After` ヒント付きの 503 に変換する。
 * アタッチ（`single` スコープで同じワークスペース）はこれに引っかからず、新しい子プロセスのみが
 * 対象。型を分けているので、ルートは文字列照合なしで分岐できる。
 *
 * 【補足】上限値は bridgeOptions.ts の `BridgeOptions.maxSessions`（ワークスペース単位）。
 * デーモン全体の上限は下の TotalSessionLimitExceededError が担当する。
 */
export class SessionLimitExceededError extends Error {
  readonly limit: number;
  constructor(limit: number) {
    super(`Session limit reached (${limit})`);
    this.name = 'SessionLimitExceededError';
    this.limit = limit;
  }
}

// 【補足】デーモン全体（全ワークスペース合計）のセッション上限超過。`scope = 'total'` で
// ワークスペース単位の SessionLimitExceededError と区別できる。503 + Retry-After に変換される。
export class TotalSessionLimitExceededError extends Error {
  readonly limit: number;
  readonly scope = 'total' as const;
  constructor(limit: number) {
    super(`Total session limit reached (${limit})`);
    this.name = 'TotalSessionLimitExceededError';
    this.limit = limit;
  }
}

/**
 * Thrown by the daemon's fresh-session admission when its load monitor
 * reports sustained host saturation or daemon event-loop starvation. The
 * HTTP route maps this to 503 with a `Retry-After` hint. Only NEW children
 * are refused — live sessions and the control plane stay open. Distinct
 * error type so routes can branch without text-matching.
 *
 * 日本語
 * デーモンの負荷モニターが、ホストの持続的な飽和またはデーモンのイベントループ枯渇
 * （event-loop starvation）を報告したとき、新規セッションの受け入れ判定（admission）で投げられる。
 * HTTP ルートはこれを `Retry-After` ヒント付きの 503 に変換する。拒否されるのは新しい子プロセス
 * だけで、稼働中のセッションとコントロールプレーンは引き続き利用できる。型を分けているので、
 * ルートは文字列照合なしで分岐できる。
 *
 * 【補足】reason の意味: `cpu_load` = CPU 負荷比（loadRatio）が高い、`event_loop_lag` =
 * Node.js のイベントループ遅延の p99 が大きい、`observation_gap` = 計測自体が途切れた
 * （負荷が高すぎて監視タイマーが動けなかった可能性）。
 * packages/cli/src/serve/scheduled-task-keepalive.ts などでも instanceof 判定される。
 */
export class SystemOverloadedError extends Error {
  readonly reason: 'cpu_load' | 'event_loop_lag' | 'observation_gap';
  readonly loadRatio: number;
  readonly eventLoopLagP99Ms: number;
  constructor(
    reason: 'cpu_load' | 'event_loop_lag' | 'observation_gap',
    loadRatio: number,
    eventLoopLagP99Ms: number,
  ) {
    super(
      `System overloaded (${reason}: load ratio ${loadRatio.toFixed(2)}, ` +
        `event-loop p99 ${Math.round(eventLoopLagP99Ms)} ms); ` +
        'new sessions are paused until load subsides',
    );
    this.name = 'SystemOverloadedError';
    this.reason = reason;
    this.loadRatio = loadRatio;
    this.eventLoopLagP99Ms = eventLoopLagP99Ms;
  }
}

/**
 * Thrown by `sendPrompt` when a session already has too many accepted
 * prompts waiting or running. The REST route maps this to 503 with
 * `Retry-After`; SDK clients can retry after observing a turn completion.
 * The TypeScript SDK maps the same `prompt_queue_full` wire condition to
 * `DaemonPendingPromptLimitError`.
 *
 * 日本語
 * 1 つのセッションで、受け付け済みのプロンプト（待機中または実行中）が多すぎるときに
 * `sendPrompt` が投げる。REST ルートはこれを `Retry-After` 付きの 503 に変換し、SDK クライアントは
 * ターン完了を観測した後に再試行できる。TypeScript SDK は同じ `prompt_queue_full` という
 * 通信上の状態を `DaemonPendingPromptLimitError` に対応付ける。
 */
export class PromptQueueFullError extends Error {
  readonly limit: number;
  readonly pendingCount: number;
  readonly sessionId: string;

  constructor(limit: number, pendingCount: number, sessionId: string) {
    super(
      `Prompt queue full for session "${sessionId}" ` +
        `(${pendingCount}/${limit} pending)`,
    );
    this.name = 'PromptQueueFullError';
    this.limit = limit;
    this.pendingCount = pendingCount;
    this.sessionId = sessionId;
  }
}

/**
 * Rejected by `sendPrompt` when an accepted prompt exceeds its wallclock
 * deadline (`BridgeClientRequestContext.deadlineMs`). The bridge publishes a
 * `turn_error{code:'prompt_deadline_exceeded'}` terminal, releases the FIFO,
 * and best-effort cancels the agent — the agent may still be executing.
 * Exported so tests and routes can match on the class identity.
 *
 * 日本語
 * 受け付け済みのプロンプトが実時間の締め切り（`BridgeClientRequestContext.deadlineMs`）を
 * 超えたとき、`sendPrompt` がこのエラーで reject する。ブリッジは
 * `turn_error{code:'prompt_deadline_exceeded'}` の終端イベントを発行し、FIFO（順番待ち）を解放し、
 * ベストエフォートでエージェントを cancel する — エージェント自体はまだ実行中の可能性がある。
 * テストやルートがクラスの同一性で照合できるよう export している。
 *
 * 【補足】packages/acp-bridge/src/session-control-plane.ts で生成され、AbortController の
 * `abort(reason)` の reason として渡される（`signal.reason instanceof PromptDeadlineExceededError`
 * で締め切り由来の中断かどうかを判別している）。
 */
export class PromptDeadlineExceededError extends Error {
  readonly deadlineMs: number;
  constructor(deadlineMs: number) {
    super(`prompt exceeded the ${deadlineMs}ms deadline`);
    this.name = 'PromptDeadlineExceededError';
    this.deadlineMs = deadlineMs;
  }
}

/**
 * Thrown by `spawnOrAttach` when the requested `workspaceCwd` doesn't
 * canonicalize to the bridge's bound workspace. Every bridge instance is bound
 * to exactly one runtime; a multi-workspace daemon selects a bridge before
 * dispatch. Cross-workspace requests that reach this boundary are rejected.
 * The server route translates this to a 400 response with
 * `code: 'workspace_mismatch'`
 * and both paths in the body so clients can refresh the workspace catalog,
 * register the requested workspace, or route to the correct runtime.
 *
 * 日本語
 * 要求された `workspaceCwd` を正規化（canonicalize）しても、ブリッジが紐付いている
 * （bound）ワークスペースと一致しないときに `spawnOrAttach` が投げる。各ブリッジインスタンスは
 * ちょうど 1 つのランタイムに紐付き、マルチワークスペースのデーモンはディスパッチ前にブリッジを
 * 選ぶ。この境界まで到達したワークスペース横断の要求は拒否される。
 * サーバーのルートはこれを `code: 'workspace_mismatch'` の 400 レスポンスに変換し、
 * 両方のパスをボディに含めるので、クライアントはワークスペース一覧の再取得、要求ワークスペースの
 * 登録、または正しいランタイムへのルーティングができる。
 *
 * 【補足】メッセージにある「primary workspace へフォールバックしない」は、AGENTS.md の
 * 「ワークスペース単位のルートは解決済みランタイムの外へ出てはならない」という安全規則の現れ。
 */
export class WorkspaceMismatchError extends Error {
  readonly bound: string;
  readonly requested: string;
  constructor(bound: string, requested: string) {
    // Truncate `requested` to PATH_MAX so a malicious or buggy client
    // can't amplify a multi-MB `cwd` body through this error.
    // 悪意ある／不具合のあるクライアントが数 MB の `cwd` をこのエラー経由で増幅して
    // 返させないよう、`requested` を PATH_MAX（MAX_WORKSPACE_PATH_LENGTH）で切り詰める。
    const safeRequested =
      requested.length > MAX_WORKSPACE_PATH_LENGTH
        ? `${requested.slice(0, MAX_WORKSPACE_PATH_LENGTH)}…[truncated]`
        : requested;
    super(
      `Workspace mismatch: runtime is bound to "${bound}" but ` +
        `request asked for "${safeRequested}". Select a registered ` +
        `runtime for "${safeRequested}" or register it before retrying; ` +
        `this bridge will not fall back to the primary workspace.`,
    );
    this.name = 'WorkspaceMismatchError';
    this.bound = bound;
    this.requested = safeRequested;
  }
}

/**
 * Thrown when an HTTP caller echoes a client id that this daemon did not
 * issue for the addressed live session. Create/attach calls may receive a
 * fresh id instead; state-changing session routes reject unknown ids so
 * originator metadata stays daemon-stamped rather than caller-asserted.
 *
 * 日本語
 * HTTP の呼び出し元が、対象の稼働中セッションに対してこのデーモンが発行していない
 * クライアント ID を送り返してきたときに投げる。作成／アタッチの呼び出しでは代わりに新しい ID を
 * 受け取ることがあるが、状態を変更するセッションルートは未知の ID を拒否する。これにより
 * 発信元（originator）のメタデータは、呼び出し元の自己申告ではなくデーモンが付与したものに保たれる。
 *
 * 【補足】error-response.ts で 400 に変換される。
 */
export class InvalidClientIdError extends Error {
  readonly sessionId: string;
  readonly clientId: string;
  constructor(sessionId: string, clientId: string) {
    super(`Client id "${clientId}" is not registered for session ${sessionId}`);
    this.name = 'InvalidClientIdError';
    this.sessionId = sessionId;
    this.clientId = clientId;
  }
}

/**
 * Thrown when a direct daemon shell command is attempted without the operator
 * explicitly enabling the high-risk session shell surface.
 *
 * 日本語
 * 運用者が高リスクなセッションシェル機能を明示的に有効化していないのに、デーモン経由の
 * 直接シェルコマンドが試みられたときに投げる。
 *
 * 【補足】任意コマンド実行の入口になるため既定で無効。error-response.ts で 403 に変換される。
 */
export class SessionShellDisabledError extends Error {
  constructor() {
    super('Direct session shell is disabled for this daemon');
    this.name = 'SessionShellDisabledError';
  }
}

/**
 * Thrown when a direct daemon shell command has no client id bound to the
 * addressed session. Deployment policy authorizes the caller to the daemon;
 * this error means the caller has not proven ownership of the session.
 *
 * 日本語
 * デーモン経由の直接シェルコマンドに、対象セッションへ紐付いたクライアント ID が無いときに投げる。
 * デプロイメントのポリシーは呼び出し元のデーモンへのアクセスを認可するが、このエラーは
 * 呼び出し元がそのセッションの所有者であることを証明していない、という意味（認証と認可の区別）。
 * 【補足】403 に変換される。
 */
export class SessionShellClientRequiredError extends Error {
  constructor() {
    super('Direct session shell requires a session-bound client id');
    this.name = 'SessionShellClientRequiredError';
  }
}

/**
 * Thrown by `bridge.respondToPermission` when the voter's
 * `optionId` isn't in the set of options the agent originally
 * offered. Server route catches this and returns 400 (distinct from
 * 404 unknown-requestId).
 *
 * 日本語
 * 投票者（voter）の `optionId` が、エージェントが最初に提示した選択肢の集合に含まれないときに
 * `bridge.respondToPermission` が投げる。サーバーのルートはこれを捕まえて 400 を返す
 * （未知の requestId に対する 404 とは区別される）。
 *
 * 【補足】「権限要求（permission request）」はツール実行前にユーザーへ許可を求める仕組み。
 * エージェントが「許可」「常に許可」「拒否」などの選択肢を出し、クライアントがその ID で投票する。
 */
export class InvalidPermissionOptionError extends Error {
  readonly requestId: string;
  readonly optionId: string;
  constructor(requestId: string, optionId: string) {
    super(
      `Permission ${requestId}: optionId "${optionId}" is not in the ` +
        `set of options the agent offered.`,
    );
    this.name = 'InvalidPermissionOptionError';
    this.requestId = requestId;
    this.optionId = optionId;
  }
}

// 【補足】セッションのメタデータ（タイトル等）の値が不正。`field` に問題のフィールド名を持つ。400 に変換される。
export class InvalidSessionMetadataError extends Error {
  readonly field: string;
  constructor(field: string, reason: string) {
    super(`Invalid session metadata: ${field} ${reason}`);
    this.name = 'InvalidSessionMetadataError';
    this.field = field;
  }
}

/**
 * Typed error for unimplemented permission policies. Thrown by `MultiClientPermissionMediator.vote` when the
 * active policy is wired into the schema/registry but the mediator
 * implementation has not been built yet.
 *
 * **Currently unreachable in production** — the current code implements
 * all 4 policies in the frozen `PermissionPolicy` union. The class +
 * route-level 501 mapping in `server.ts:sendPermissionVoteError` are
 * RETAINED as forward-compat infrastructure: when a future PR adds a
 * 5th policy literal to `PermissionPolicy` and lands its mediator
 * implementation across multiple commits, the intermediate-build
 * stub can throw this typed error and the operator gets a clean 501
 * instead of a generic 500.
 *
 * Routes map this to HTTP 501 with a structured body so SDK clients
 * can render "your daemon is older than your settings expect;
 * upgrade".
 *
 * 日本語
 * 未実装の権限ポリシー（permission policy）を表す型付きエラー。有効なポリシーがスキーマや
 * レジストリには組み込まれているが、メディエーター（mediator）の実装がまだ無い場合に
 * `MultiClientPermissionMediator.vote` が投げる。
 *
 * **現状、本番では到達しない** — 現在のコードは凍結された `PermissionPolicy` ユニオンの
 * 4 ポリシーすべてを実装している。このクラスと `server.ts:sendPermissionVoteError` の
 * ルートレベルでの 501 対応付けは、前方互換（forward-compat）の基盤として残してある:
 * 将来の PR が `PermissionPolicy` に 5 つ目のポリシーを追加し、そのメディエーター実装を複数の
 * コミットにまたがって入れる場合、途中段階のビルドのスタブがこの型付きエラーを投げれば、
 * 運用者には汎用の 500 ではなく分かりやすい 501 が返る。
 *
 * ルートはこれを構造化ボディ付きの HTTP 501 に対応付けるので、SDK クライアントは
 * 「デーモンが設定の想定より古いのでアップグレードしてください」と表示できる。
 *
 * 【注意: 実装との差異】`sendPermissionVoteError` は現在 `server.ts` ではなく
 * packages/cli/src/serve/server/error-response.ts に定義されている（ファイル分割後の名残）。
 */
export class PermissionPolicyNotImplementedError extends Error {
  readonly policy: string;
  constructor(policy: string) {
    super(
      `Permission policy "${policy}" is declared in the contract but ` +
        'not yet implemented in this daemon build.',
    );
    this.name = 'PermissionPolicyNotImplementedError';
    this.policy = policy;
  }
}

/**
 * Collision defense. Thrown by `MultiClientPermissionMediator.request`
 * when an agent-declared `allowedOptionIds` set contains the
 * cancel-vote sentinel string. The bridge maps voter cancel intent
 * to that exact `optionId`; if the agent legitimately uses it as
 * an option label, the mediator can no longer disambiguate. We
 * fail loudly at request issue time so the operator sees a clear
 * misconfiguration rather than the silent "voter approval was
 * treated as cancel" semantic flip.
 *
 * Routes map this to HTTP 500 — it represents a contract violation
 * between agent and daemon, not a client mistake.
 *
 * 日本語
 * 衝突防御。エージェントが宣言した `allowedOptionIds` の集合に cancel 投票用の
 * 番兵（sentinel）文字列が含まれていたとき、`MultiClientPermissionMediator.request` が投げる。
 * ブリッジは投票者の「キャンセルしたい」という意図をちょうどその `optionId` に対応付けるので、
 * エージェントが正当にそれを選択肢ラベルとして使うと、メディエーターは区別できなくなる。
 * 「投票者の承認がキャンセル扱いされた」という静かな意味の反転ではなく、運用者が明確な設定ミスを
 * 見られるよう、要求発行時点で大きな音を立てて失敗させる。
 *
 * ルートはこれを HTTP 500 に対応付ける — クライアントのミスではなく、エージェントと
 * デーモンの間の契約違反を表すため。
 *
 * 【補足】packages/acp-bridge/src/bridgeClient.ts でも import されている。
 */
export class CancelSentinelCollisionError extends Error {
  readonly requestId: string;
  readonly sentinel: string;
  constructor(requestId: string, sentinel: string) {
    super(
      `Permission ${requestId}: agent-declared optionId set contains ` +
        `the cancel-vote sentinel "${sentinel}", which would prevent ` +
        'the daemon from disambiguating cancel intent from a real vote.',
    );
    this.name = 'CancelSentinelCollisionError';
    this.requestId = requestId;
    this.sentinel = sentinel;
  }
}

/**
 * Permission forbidden error. Thrown by `bridge.respondToSessionPermission` /
 * `bridge.respondToPermission` when the active permission policy
 * rejects the vote (designated voter mismatch, or remote vote under
 * `local-only`). The bridge converts the mediator's
 * `PermissionVoteOutcome { kind: 'forbidden', reason: ... }` into
 * this typed error so the route layer can map to HTTP 403 without
 * pattern-matching on the error message.
 *
 * `reason` is forwarded verbatim from the mediator's outcome so SDK
 * clients can render a precise UI ("you weren't designated to
 * approve" vs "this daemon only accepts loopback approvals").
 *
 * 日本語
 * 権限の禁止エラー。有効な権限ポリシーが投票を拒否したとき（指定された投票者と一致しない、
 * または `local-only` 下でのリモート投票）に `bridge.respondToSessionPermission` /
 * `bridge.respondToPermission` が投げる。ブリッジはメディエーターの
 * `PermissionVoteOutcome { kind: 'forbidden', reason: ... }` をこの型付きエラーに変換し、
 * ルート層がエラーメッセージのパターン照合なしに HTTP 403 へ対応付けられるようにする。
 *
 * `reason` はメディエーターの結果をそのまま転送するので、SDK クライアントは正確な UI
 * （「あなたは承認者に指定されていません」と「このデーモンはループバックからの承認のみ受け付けます」）を
 * 出し分けられる。
 *
 * 【補足】packages/acp-bridge/src/session-control-plane.ts から投げられる。
 */
export class PermissionForbiddenError extends Error {
  readonly requestId: string;
  readonly sessionId: string;
  readonly reason: 'designated_mismatch' | 'remote_not_allowed';
  constructor(
    requestId: string,
    sessionId: string,
    reason: 'designated_mismatch' | 'remote_not_allowed',
  ) {
    super(
      `Permission ${requestId} on session ${sessionId}: ` +
        `vote rejected by policy (${reason}).`,
    );
    this.name = 'PermissionForbiddenError';
    this.requestId = requestId;
    this.sessionId = sessionId;
    this.reason = reason;
  }
}

/**
 * Workspace init conflict. Thrown by `initWorkspace` when the target file
 * already exists with non-whitespace content and the caller did not
 * pass `force: true`. Translated to HTTP 409 by the route. The
 * `path` and `existingSize` fields let SDK clients render a clear
 * "file already exists; pass `force: true` to overwrite" prompt
 * without re-stat'ing the workspace.
 *
 * 日本語
 * ワークスペース初期化の衝突。対象ファイルが空白以外の内容を持って既に存在し、呼び出し元が
 * `force: true` を渡していないときに `initWorkspace` が投げる。ルートが HTTP 409 に変換する。
 * `path` と `existingSize` フィールドにより、SDK クライアントはワークスペースを再度 stat せずに
 * 「ファイルは既に存在します。上書きするには `force: true` を指定してください」と表示できる。
 *
 * 【補足】`initWorkspace` はワークスペースのコンテキストファイル（QWEN.md 等）を生成する
 * `/init` 相当の処理と思われる【推測】。
 */
export class WorkspaceInitConflictError extends Error {
  readonly path: string;
  readonly existingSize: number;
  constructor(path: string, existingSize: number) {
    super(
      `Workspace file ${path} already exists ` +
        `(${existingSize} bytes); pass {force: true} to overwrite.`,
    );
    this.name = 'WorkspaceInitConflictError';
    this.path = path;
    this.existingSize = existingSize;
  }
}

/**
 * Path escape guard. Thrown by `initWorkspace` when
 * the configured `context.fileName` resolves outside the bound
 * workspace via path arithmetic (e.g. `../outside.md`). Translated
 * to HTTP 400 by the route — distinguishable from a generic 500 so
 * an operator sees "your workspace config is wrong" rather than
 * "the daemon is broken." The `filename` and `boundWorkspace`
 * fields let clients display a precise diagnostic.
 *
 * 日本語
 * パス脱出（path escape）の防御。設定された `context.fileName` が、パス演算
 * （例: `../outside.md`）によって紐付いたワークスペースの外を指すときに `initWorkspace` が投げる。
 * ルートは HTTP 400 に変換する — 汎用の 500 と区別されるので、運用者には「デーモンが壊れている」
 * ではなく「ワークスペースの設定が間違っている」と伝わる。`filename` と `boundWorkspace`
 * フィールドにより、クライアントは正確な診断を表示できる。
 *
 * 【補足】ディレクトリトラバーサル（directory traversal）でワークスペース外のファイルを
 * 書き換えられないようにするためのセキュリティ上のガード。
 */
export class WorkspaceInitPathEscapeError extends Error {
  readonly filename: string;
  readonly boundWorkspace: string;
  constructor(filename: string, boundWorkspace: string) {
    super(
      `Configured workspace context filename ${JSON.stringify(filename)} ` +
        `resolves outside the bound workspace ${JSON.stringify(boundWorkspace)}. ` +
        `Refusing to write.`,
    );
    this.name = 'WorkspaceInitPathEscapeError';
    this.filename = filename;
    this.boundWorkspace = boundWorkspace;
  }
}

/**
 * Path escape guard. Thrown by `initWorkspace` when
 * the target file is itself a symlink, OR when the parent path
 * canonicalizes (via `realpath`) outside the bound workspace.
 * Translated to HTTP 400 by the route — same operator-clarity
 * rationale as `WorkspaceInitPathEscapeError`. `target` is the
 * resolved path the bridge attempted, `kind` distinguishes the two
 * symlink scenarios for diagnostics.
 *
 * 日本語
 * パス脱出の防御。対象ファイル自体がシンボリックリンク（symlink）である場合、または親パスを
 * （`realpath` で）正規化するとワークスペースの外になる場合に `initWorkspace` が投げる。
 * ルートは HTTP 400 に変換する — `WorkspaceInitPathEscapeError` と同じく運用者に分かりやすく
 * するため。`target` はブリッジが書き込もうとした解決済みパス、`kind` は診断用に 2 つの
 * シンボリックリンクのケース（対象そのもの／親ディレクトリ）を区別する。
 *
 * 【補足】文字列上のパスは内側でも、symlink を辿ると外側を指すケースへの対策。
 */
export class WorkspaceInitSymlinkError extends Error {
  readonly target: string;
  readonly kind: 'target' | 'parent';
  constructor(target: string, kind: 'target' | 'parent', detail: string) {
    super(detail);
    this.name = 'WorkspaceInitSymlinkError';
    this.target = target;
    this.kind = kind;
  }
}

/**
 * Race condition guard. Thrown by
 * `initWorkspace` when the target file's inode misbehaved at write
 * time IN A NON-SYMLINK WAY — typically a TOCTOU race against a
 * concurrent writer:
 *   - `'eexist'`: a regular file (or symlink) appeared at the target
 *     path between the absence check and our atomic `'wx'` create.
 *   - `'enoent'`: the target was deleted between the content check
 *     and the `O_NOFOLLOW` overwrite (concurrent git checkout, editor
 *     save, etc.).
 *
 * Split out from `WorkspaceInitSymlinkError` so the HTTP error code
 * isn't misleading: an operator chasing a `workspace_init_race`
 * code knows it's a benign concurrent-modification window, not a
 * symlink attack vector. Same 400 mapping as the sibling class —
 * the route layer still recognizes both.
 *
 * 日本語
 * 競合状態（race condition）の防御。書き込み時に対象ファイルの inode が symlink 以外の形で
 * 想定外の振る舞いをしたとき — 典型的には並行する書き込み側との TOCTOU（検査時と使用時の
 * ずれ）競合 — `initWorkspace` が投げる:
 *   - `'eexist'`: 不在確認と、アトミックな `'wx'`（存在すれば失敗する排他作成）の間に、
 *     対象パスへ通常ファイル（または symlink）が現れた。
 *   - `'enoent'`: 内容確認と `O_NOFOLLOW`（symlink を辿らない）での上書きの間に対象が削除された
 *     （並行する git checkout、エディタの保存など）。
 *
 * HTTP のエラーコードが誤解を招かないよう `WorkspaceInitSymlinkError` から分離した:
 * `workspace_init_race` コードを追う運用者には、これが symlink 攻撃の経路ではなく、無害な
 * 並行変更の隙間だと分かる。兄弟クラスと同じ 400 対応付けで、ルート層はどちらも認識する。
 */
export class WorkspaceInitRaceError extends Error {
  readonly target: string;
  readonly kind: 'eexist' | 'enoent';
  constructor(target: string, kind: 'eexist' | 'enoent', detail: string) {
    super(detail);
    this.name = 'WorkspaceInitRaceError';
    this.target = target;
    this.kind = kind;
  }
}

/**
 * MCP server not found. Thrown by `restartMcpServer` when the
 * caller asks for a server name that isn't in the daemon's
 * `McpServers` config. Translated to HTTP 404 + structured body by
 * the route — distinguishable from a generic 500 so a bad server
 * name doesn't look like an internal daemon failure.
 *
 * 日本語
 * MCP サーバーが見つからない。呼び出し元が、デーモンの `McpServers` 設定に無いサーバー名を
 * 指定したときに `restartMcpServer` が投げる。ルートが HTTP 404 ＋ 構造化ボディに変換する —
 * 汎用の 500 と区別されるので、誤ったサーバー名がデーモン内部の障害のように見えない。
 *
 * 【補足】MCP（Model Context Protocol）は外部ツールを LLM エージェントへ提供するための
 * プロトコル。設定ファイル（settings.json の mcpServers）に登録されたサーバーを再起動する API の一部。
 */
export class McpServerNotFoundError extends Error {
  readonly serverName: string;
  constructor(serverName: string) {
    super(`MCP server not configured: ${JSON.stringify(serverName)}`);
    this.name = 'McpServerNotFoundError';
    this.serverName = serverName;
  }
}

/**
 * MCP restart failure. Thrown by `restartMcpServer` when
 * `discoverMcpToolsForServer` resolves but the MCP client fails to
 * end up `CONNECTED` post-discover. The manager catches reconnect
 * errors and returns void, so without an explicit post-check the
 * route would report `restarted: true` while the server stays
 * disconnected. Translated to HTTP 502 + `errorKind:
 * 'protocol_error'` by the route.
 *
 * 日本語
 * MCP 再起動の失敗。`discoverMcpToolsForServer` は正常に resolve したが、その後 MCP
 * クライアントが `CONNECTED` 状態にならなかったときに `restartMcpServer` が投げる。マネージャーは
 * 再接続エラーを catch して void を返すので、明示的な事後確認が無いと、サーバーが切断されたままでも
 * ルートは `restarted: true` を報告してしまう。ルートが HTTP 502 ＋
 * `errorKind: 'protocol_error'` に変換する。
 */
export class McpServerRestartFailedError extends Error {
  readonly serverName: string;
  readonly mcpStatus: string;
  constructor(serverName: string, mcpStatus: string) {
    super(
      `MCP server ${JSON.stringify(serverName)} did not reach a connected ` +
        `state after restart (status: ${mcpStatus}).`,
    );
    this.name = 'McpServerRestartFailedError';
    this.serverName = serverName;
    this.mcpStatus = mcpStatus;
  }
}

// 【補足】プロンプト実行中のため、そのセッションに対する操作を受け付けられない。409 ＋ Retry-After に変換される。
export class SessionBusyError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string, message?: string) {
    super(message ?? `Session ${sessionId} is busy (prompt running)`);
    this.name = 'SessionBusyError';
    this.sessionId = sessionId;
  }
}

// 【補足】ワークスペースが削除処理中（draining: 新規受付を止めて既存の処理を終わらせている段階）。
// packages/acp-bridge/src/channel-harness.ts などが投げ、error-response.ts で 503 ＋ Retry-After: 5 になる。
// `override readonly cause` は Error 標準の cause プロパティを型 unknown で上書き宣言している
// （`override` は Java の @Override 相当で、親クラスに同名メンバーがあることをコンパイラに検査させる）。
export class WorkspaceDrainingError extends Error {
  readonly code = 'workspace_draining';
  readonly workspaceCwd: string;
  override readonly cause: unknown;
  constructor(workspaceCwd: string, cause?: unknown) {
    super(`Workspace ${JSON.stringify(workspaceCwd)} is being removed`);
    this.name = 'WorkspaceDrainingError';
    this.workspaceCwd = workspaceCwd;
    this.cause = cause;
  }
}

/**
 * Why a channel is closed to new session work. Cleanup failures mean the
 * child's state is unknown; settlement-overdue states mean the child still
 * holds work the bridge can neither cancel nor account for. Existing sessions
 * remain usable. Cleanup-failed states last until channel recycle;
 * settlement-overdue states may clear when the abandoned request settles. On a
 * paired Bridge any of them quarantines the channel: its sessions get no new
 * work either, and the refusal lasts until the channel is gone, unless a late
 * acknowledgement ends a workspace-change quarantine first.
 *
 * 日本語
 * チャネル（ACP 子プロセスとの接続）が新しいセッション作業を受け付けない理由。
 * 後始末（cleanup）の失敗は子プロセスの状態が不明であることを意味し、確定遅延
 * （settlement-overdue）の状態は、ブリッジが cancel も把握もできない作業を子プロセスがまだ
 * 抱えていることを意味する。既存のセッションは引き続き使える。cleanup-failed 系の状態は
 * チャネルが作り直される（recycle）まで続き、settlement-overdue 系は放棄された要求が確定すれば
 * 解除されうる。ペアになった Bridge では、どれであってもチャネルを隔離（quarantine）する:
 * そのセッションにも新しい作業は渡されず、拒否はチャネルが消えるまで続く。ただし
 * ワークスペース変更による隔離は、遅れて届いた確認応答（acknowledgement）で先に終わることがある。
 *
 * 【補足】error-response.ts で 503 ＋ `Retry-After: retryAfterSeconds`、
 * `code: 'acp_channel_unavailable'` に変換される。session-control-plane.ts が型として import する。
 */
export type BridgeChannelUnavailableReason =
  | 'restore_cleanup_failed'
  | 'restore_settlement_overdue'
  | 'new_session_cleanup_failed'
  | 'new_session_settlement_overdue'
  /**
   * A paired Bridge terminated a quarantined channel but cannot confirm that
   * its process tree is gone; the engine stays closed until it can, which may
   * need an operator.
   *
   * 日本語
   * ペアになった Bridge が隔離したチャネルを終了させたが、そのプロセスツリーが消えたことを
   * 確認できない。確認できるまでエンジンは閉じたままで、運用者の対応が必要になる場合がある。
   */
  | 'channel_exit_unverified'
  /**
   * The channel of another engine did not acknowledge a session-affecting
   * workspace change. A late acknowledgement of every missing change may end
   * the quarantine before its drain deadline.
   *
   * 日本語
   * 別のエンジンのチャネルが、セッションに影響するワークスペース変更を確認応答しなかった。
   * 欠けている変更すべてに遅れて確認応答があれば、排出（drain）の期限より前に隔離が終わることがある。
   */
  | 'workspace_change_unacknowledged';

// 【補足】チャネルが隔離中のため新しいセッション（または prompts）を受け付けられないことを表すエラー。
// コンストラクタ引数 `work` はメッセージ中の対象語（'sessions' / 'prompts'）を切り替えるだけ。
// メッセージは reason ごとの三項演算子の連鎖で決まる（Java の switch 式に相当）。
export class BridgeChannelQuarantinedError extends Error {
  readonly reason: BridgeChannelUnavailableReason;
  /**
   * How long the caller should wait before retrying fresh session work. The
   * operation-budget-derived hint avoids polling these longer-lived states at
   * the ordinary 5-second cadence.
   *
   * 日本語
   * 新しいセッション作業を再試行するまで呼び出し元が待つべき時間（秒）。操作の時間予算から
   * 導いたこのヒントにより、長く続くこれらの状態を通常の 5 秒間隔でポーリングするのを避ける。
   */
  readonly retryAfterSeconds: number;

  constructor(
    reason: BridgeChannelUnavailableReason = 'restore_cleanup_failed',
    retryAfterSeconds: number = RESTORE_IN_PROGRESS_RETRY_AFTER_SECONDS,
    work: 'sessions' | 'prompts' = 'sessions',
  ) {
    super(
      `The ACP channel is unavailable for new ${work} ` +
        (reason === 'restore_settlement_overdue'
          ? 'because an abandoned session restore did not settle in time'
          : reason === 'new_session_settlement_overdue'
            ? 'because an abandoned session initialization did not settle in time'
            : reason === 'new_session_cleanup_failed'
              ? 'while timed-out session initialization cleanup is pending'
              : reason === 'channel_exit_unverified'
                ? 'until its terminated process tree is confirmed gone; operator action may be required'
                : reason === 'workspace_change_unacknowledged'
                  ? 'because it did not acknowledge a workspace change'
                  : 'while timed-out restore cleanup is pending'),
    );
    this.name = 'BridgeChannelQuarantinedError';
    this.reason = reason;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Another live engine did not acknowledge a session-affecting workspace
 * change, so its channel is quarantined. A change the workspace-control engine
 * saved must still not be reported as applied.
 *
 * 日本語
 * 別の稼働中エンジンが、セッションに影響するワークスペース変更を確認応答しなかったため、
 * そのチャネルが隔離された。ワークスペース制御エンジンが保存した変更であっても、
 * 「適用済み」と報告してはならない。
 *
 * 【補足】複数の実行エンジン（チャネル）が同じワークスペース設定を共有するとき、全員が
 * 受け取ったと確認できない変更は「部分適用」として扱う、という分散システム的な安全策。
 * packages/cli/src/serve/workspace-service/index.ts などで使われる。
 */
export class WorkspaceChangePartiallyAppliedError extends Error {
  readonly revision: number;
  readonly kind: string;
  /** Channels that did not acknowledge the change. （変更を確認応答しなかったチャネル。） */
  readonly unacknowledgedChannelIds: readonly string[];
  /** The workspace-control engine's answer, when it applied the change. （変更を適用した場合の、ワークスペース制御エンジンの応答。） */
  readonly result: unknown;

  constructor(
    revision: number,
    kind: string,
    unacknowledgedChannelIds: readonly string[],
    result?: unknown,
    /** The workspace-control engine's own failure, if it had one. （ワークスペース制御エンジン自身の失敗があればそれ。） */
    cause?: unknown,
  ) {
    super(
      `Workspace change ${revision} (${kind}) was not acknowledged by every live ACP channel`,
    );
    this.name = 'WorkspaceChangePartiallyAppliedError';
    this.revision = revision;
    this.kind = kind;
    this.unacknowledgedChannelIds = unacknowledgedChannelIds;
    this.result = result;
    if (cause !== undefined) this.cause = cause;
  }
}

// 【補足】会話の巻き戻し（rewind）先のターンが存在しない、または圧縮（compression）済みで戻れない。400 に変換される。
export class InvalidRewindTargetError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string, message?: string) {
    super(
      message ??
        `Cannot rewind to the requested turn (compressed or does not exist)`,
    );
    this.name = 'InvalidRewindTargetError';
    this.sessionId = sessionId;
  }
}

// 【補足】プロンプト実行中はセッションを分岐（branch）できない。409 に変換される。
export class BranchWhilePromptActiveError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string) {
    super(`Cannot branch session ${sessionId}: a prompt is currently active`);
    this.name = 'BranchWhilePromptActiveError';
    this.sessionId = sessionId;
  }
}

// 【補足】プロンプト実行中はセッションの作業ディレクトリ（cwd）を変更できない。409 に変換される。
export class CdWhilePromptActiveError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string) {
    super(
      `Cannot change directory for session ${sessionId}: a prompt is currently active`,
    );
    this.name = 'CdWhilePromptActiveError';
    this.sessionId = sessionId;
  }
}

/**
 * Admission refusal for a session whose worktree ownership is being
 * transferred to a replacement session (worktree reset). The daemon arms the
 * barrier before the transfer's first side effect, so every prompt source and
 * every other writer that could reach the session's checkout or cwd fails
 * closed for its duration; the session id in the message is the superseded
 * one.
 *
 * 日本語
 * ワークツリー（git worktree）の所有権を置き換え先セッションへ移している最中（ワークツリーリセット）の
 * セッションに対する受け入れ拒否。デーモンは移譲の最初の副作用より前にこの関門（barrier）を張るので、
 * その間、セッションのチェックアウトや cwd に触れうるすべてのプロンプト送信元・書き込み側は
 * 安全側に倒れて（fail closed）失敗する。メッセージ中のセッション ID は置き換えられる側（旧）のもの。
 *
 * 【補足】error-response.ts で 409 に変換され、Channel ワーカーはタスクを再試行する。
 */
export class SessionResetPendingError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string) {
    super(
      `Session ${sessionId} is mid worktree reset; prompt admission is closed until the reset completes`,
    );
    this.name = 'SessionResetPendingError';
    this.sessionId = sessionId;
  }
}

// 【補足】別の MCP 認証（OAuth 等）が進行中のため、同時に開始できない。409 に変換される。
export class McpAuthenticationInProgressError extends Error {
  constructor() {
    super('Another MCP authentication is already in progress');
    this.name = 'McpAuthenticationInProgressError';
  }
}

// 【補足】ワークスペースのランタイム停止要求の拒否。
// - 'workspace_runtime_stop_stale': 確認後にワークスペースが変化した（楽観的並行制御での不一致に近い）
// - 'workspace_runtime_stop_blocked': 他のランタイム作業が保留中で停止できない
// packages/cli/src/serve/routes/workspace-runtime-stop.ts が使用する。
export class WorkspaceRuntimeStopError extends Error {
  constructor(
    readonly code:
      | 'workspace_runtime_stop_stale'
      | 'workspace_runtime_stop_blocked',
  ) {
    super(
      code === 'workspace_runtime_stop_stale'
        ? 'The workspace changed. Refresh and confirm the affected sessions again.'
        : 'The workspace cannot be stopped while other runtime work is pending.',
    );
    this.name = 'WorkspaceRuntimeStopError';
  }
}
