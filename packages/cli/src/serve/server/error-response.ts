/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isSessionStartupConfigError } from '@qwen-code/acp-bridge/sessionStartupConfig';
import { SessionAttachmentUploadError } from '@qwen-code/acp-bridge/sessionAttachments';
import {
  emitDaemonLog,
  InvalidSessionTranscriptCursorError,
  InvalidSessionTranscriptTurnAnchorError,
  recordDaemonBridgeError,
  recordDaemonError,
  SessionIdCaseConflictError,
  SessionTranscriptPageTooLargeError,
  SessionTranscriptSnapshotUnavailableError,
  SessionTranscriptTooLargeError,
  SessionWriterError,
  SessionSourceError,
  TrustGateError,
} from '@qwen-code/qwen-code-core';
import type { Response } from 'express';
import { restoreRetryAfterSeconds } from '@qwen-code/acp-bridge/sessionRestoreTimeout';
import { SessionExecutionEngineError } from '@qwen-code/qwen-code-core/services/session-execution-engine.js';
import { GeneratedUiStateError } from '@qwen-code/qwen-code-core/services/generated-ui-state.js';
import {
  SessionArtifactLibraryError,
  SessionStorageEntryError,
} from '@qwen-code/qwen-code-core/services/sessionService.js';
import { InvalidWorktreeRootError } from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  AcpChildCapacityExceededError,
  BranchWhilePromptActiveError,
  BridgeChannelQuarantinedError,
  BridgeTimeoutError,
  CancelSentinelCollisionError,
  CdWhilePromptActiveError,
  InvalidClientIdError,
  InvalidPermissionOptionError,
  InvalidRewindTargetError,
  InvalidSessionMetadataError,
  InvalidSessionScopeError,
  ManagedSessionBranchUnsupportedError,
  McpAuthenticationInProgressError,
  McpServerNotFoundError,
  McpServerRestartFailedError,
  PermissionForbiddenError,
  PermissionPolicyNotImplementedError,
  PromptQueueFullError,
  RequestedSessionIdRejectedError,
  RestoreInProgressError,
  SessionRestoreTimeoutError,
  SessionArtifactAuthorizationError,
  SessionArchivedError,
  SessionArchivingError,
  SessionBusyError,
  SessionConflictError,
  SessionLimitExceededError,
  SessionNotArchivedError,
  SessionNotFoundError,
  SessionResetPendingError,
  SessionShellClientRequiredError,
  SessionShellDisabledError,
  WorkspaceInitConflictError,
  WorkspaceInitPathEscapeError,
  WorkspaceInitRaceError,
  WorkspaceInitSymlinkError,
  WorkspaceMismatchError,
  WorkspaceDrainingError,
  TotalSessionLimitExceededError,
  SystemOverloadedError,
} from '../acp-session-bridge.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { workflowRequestErrorStatus } from '../workflow-errors.js';
import { mapWorkspaceSkillToggleError } from '../workspace-service/types.js';
import { sendGenerationClosedError } from '../workspace-route-runtime.js';
import {
  WorkspaceRuntimeInitializationError,
  WorkspaceRuntimeStillStartingError,
} from '../workspace-runtime-coordinator.js';
import { DaemonDrainingError } from './session-archive.js';
import { StandaloneSessionServiceError } from '../conversations/standalone-session-service.js';
import { ConversationRuntimeOwnershipError } from '../conversations/conversation-runtime-errors.js';
import {
  WorktreeMarkerMissingError,
  WorktreeResetActiveError,
  WorktreeResetInterruptedError,
  WorktreeResetInvalidStateError,
  WorktreeResetUnsupportedError,
  WorktreeSessionSupersededError,
} from './worktree-reset-errors.js';
import { WorktreeRestoreUnavailableError } from './worktree-restore-errors.js';

// 【補足】このファイルの役割: qwen serve の各ルートで発生した例外を、HTTP ステータスコードと
// 構造化 JSON ボディ（`{ error, code, ... }`）に変換する「例外 → HTTP 応答」の一元マッピング。
//   - sendBridgeError(): 主関数。既知のエラークラス（instanceof）と、ACP 子プロセス由来の
//     `data.errorKind` を順に判定し、該当しなければ 500 として記録・応答する
//   - sendPermissionVoteError(): 権限投票（permission vote）ルート固有のエラーを先に処理する
//   - errorMessage() / errorPayload(): 任意の throw 値から表示用文字列・5xx ボディを作る
// 呼び出し元: packages/cli/src/serve/routes/session.ts、routes/permission.ts、server.ts など多数の
// ルートハンドラーの catch 節（`sendBridgeError(res, err, { route, sessionId })`）。
// 【補足】設計上の約束: クライアント（SDK）は `code` で分岐する前提なので、code の値は安定した
// 契約として扱われる。Retry-After ヘッダーや retryable は「再試行してよいか」の合図。
// 予期されたエラー（4xx 等）は recordExpectedBridgeError() で warn、予期しない 5xx は
// reportBridgeError() で error として記録する。
// Java でいえば、Spring の @ExceptionHandler 群を 1 つの長い if/instanceof 連鎖で書いたもの。

// 【補足】ログ用の文脈情報。route と sessionId は既知のキー、それ以外の任意キー（インデックス
// シグネチャ `[key: string]: ...`）は追加の文脈としてログに出る（bridgeErrorExtraContext 参照）。
export type BridgeErrorContext = {
  route?: string;
  sessionId?: string;
  /**
   * The caller asserts that, on this request path, the channel-initialize
   * handshake strictly precedes every durable mutation (git branch/worktree
   * prep, committed forks, dispatched ACP requests). Only then may the
   * `init_timeout` response promise `sideEffectPossible: false`. Routes
   * that mutate before or around initialization must leave it unset so the
   * response reports an unknown outcome instead.
   *
   * 日本語
   * 呼び出し元が「このリクエスト経路では、チャネル初期化（initialize）のハンドシェイクが、
   * あらゆる永続的な変更（git ブランチ/ワークツリーの準備、確定したフォーク、送信済みの ACP
   * リクエスト）より厳密に先に行われる」と表明するフラグ。この場合に限り、`init_timeout` 応答で
   * `sideEffectPossible: false`（副作用なし）を約束できる。初期化の前や途中で変更を行うルートは
   * 未設定のままにし、応答では結果不明として報告させること。
   */
  initPrecedesMutations?: boolean;
  [key: string]: string | number | boolean | undefined;
};

// 【補足】sendBridgeError と同じ形の関数型。ルート登録関数に依存注入で渡すときに使う【推測】。
export type SendBridgeError = (
  res: Response,
  err: unknown,
  ctx?: BridgeErrorContext,
) => void;

// 【補足】予期しないエラー（主に 5xx）を記録する。次の 3 系統に出す:
//   1. recordDaemonBridgeError / recordDaemonError: テレメトリ（OpenTelemetry のメトリクス/span）
//   2. emitDaemonLog: OpenTelemetry のログ（メッセージは 1024 文字で切る）
//   3. daemonLog があれば構造化ロガーへ error として、無ければ stderr へスタック付きで 1 行
function reportBridgeError(
  err: unknown,
  ctx: BridgeErrorContext | undefined,
  daemonLog: DaemonLogger | undefined,
): void {
  recordDaemonBridgeError(err);
  const extraContext = bridgeErrorExtraContext(ctx);
  recordDaemonError(undefined, err, {
    ...(ctx?.route ? { 'http.route': ctx.route } : {}),
    ...(ctx?.sessionId ? { 'session.id': ctx.sessionId } : {}),
  });
  emitDaemonLog('Daemon bridge error.', {
    ...(ctx?.route ? { 'http.route': ctx.route } : {}),
    ...(ctx?.sessionId ? { 'session.id': ctx.sessionId } : {}),
    ...extraContext,
    'error.type': err instanceof Error ? err.name : typeof err,
    'error.message': (err instanceof Error ? err.message : String(err)).slice(
      0,
      1024,
    ),
  });
  if (daemonLog) {
    daemonLog.error(
      err instanceof Error ? err.message : String(err),
      err instanceof Error ? err : undefined,
      {
        ...(ctx?.route ? { route: ctx.route } : {}),
        ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
        ...extraContext,
      },
    );
    return;
  }
  const ctxParts = [
    ctx?.route,
    ctx?.sessionId ? `session=${ctx.sessionId}` : undefined,
    ...Object.entries(extraContext).map(([key, value]) => `${key}=${value}`),
  ].filter(Boolean);
  const ctxStr = ctxParts.length > 0 ? ` (${ctxParts.join(' ')})` : '';
  writeStderrLine(
    `qwen serve: bridge error${ctxStr}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
  );
}

// 【補足】セッション書き込み所有権（1 つのセッションを書き込めるのは 1 プロセスだけ）関連の
// errorKind ごとの、クライアント向け固定メッセージ。`as const` でキーと値をリテラル型として固定し、
// 下の `SESSION_WRITER_ERROR_MESSAGES[kind]` を型安全に引けるようにしている。
const SESSION_WRITER_ERROR_MESSAGES = {
  session_writer_conflict:
    'This session is already open in another Qwen process.',
  session_writer_lost: 'Write ownership for this session was lost.',
  session_transcript_changed:
    'The session transcript changed outside its active writer.',
  session_writer_unavailable: 'Session write ownership could not be verified.',
} as const;

// 【補足】ctx から既知キー（route/sessionId/initPrecedesMutations）と undefined を除いた
// 追加の文脈だけを取り出す。
function bridgeErrorExtraContext(
  ctx: BridgeErrorContext | undefined,
): Record<string, string | number | boolean> {
  const extra: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(ctx ?? {})) {
    if (
      key === 'route' ||
      key === 'sessionId' ||
      key === 'initPrecedesMutations' ||
      value === undefined
    ) {
      continue;
    }
    extra[key] = value;
  }
  return extra;
}

// 【補足】予期されたエラー（クライアント起因・一時的な混雑など）を記録する。テレメトリには
// 残すが、構造化ロガーへは error ではなく warn で出し、スタックも出さない。
function recordExpectedBridgeError(
  err: Error,
  ctx: BridgeErrorContext | undefined,
  daemonLog: DaemonLogger | undefined,
): void {
  recordDaemonBridgeError(err);
  recordDaemonError(undefined, err, {
    ...(ctx?.route ? { 'http.route': ctx.route } : {}),
    ...(ctx?.sessionId ? { 'session.id': ctx.sessionId } : {}),
  });
  emitDaemonLog('Daemon bridge request failed.', {
    ...(ctx?.route ? { 'http.route': ctx.route } : {}),
    ...(ctx?.sessionId ? { 'session.id': ctx.sessionId } : {}),
    'error.type': err.name,
    'error.message': err.message.slice(0, 1024),
  });
  daemonLog?.warn(err.message, {
    ...(ctx?.route ? { route: ctx.route } : {}),
    ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
    errorType: err.name,
  });
}

// 【補足】権限投票ルート（ツール実行の許可/拒否をクライアントが投票する API）用のエラー変換。
// 投票固有の 4 種類を先に処理し、それ以外は sendBridgeError() に委ねる。
// 呼び出し元: packages/cli/src/serve/routes/permission.ts（依存注入で受け取って呼ぶ）。
export function sendPermissionVoteError(
  res: Response,
  err: unknown,
  ctx: { route: string; sessionId?: string },
  daemonLog?: DaemonLogger,
): void {
  // BkwQI: voter's `optionId` wasn't in the option set the agent
  // originally offered (e.g. forging `ProceedAlways*` when the
  // prompt's `hideAlwaysAllow` policy suppressed it). 400, not
  // 404 — the requestId IS known, but the chosen option isn't.
  // BkwQI: 投票者の `optionId` が、エージェントが元々提示した選択肢の集合に無かった
  // （例: プロンプトの `hideAlwaysAllow` ポリシーで隠された `ProceedAlways*` を偽造した場合）。
  // 404 ではなく 400 — requestId 自体は既知だが、選ばれた選択肢が不正だから。
  if (err instanceof InvalidPermissionOptionError) {
    res.status(400).json({
      error: err.message,
      code: 'invalid_option_id',
      requestId: err.requestId,
      optionId: err.optionId,
    });
    return;
  }
  // Designated voter mismatch / `local-only` remote
  // rejection. 403 because the request is well-formed and the voter
  // was authenticated; the policy refuses their vote.
  // 指定投票者の不一致 / `local-only` によるリモートからの投票拒否。リクエストは正しい形式で
  // 投票者も認証済みだが、ポリシーがその投票を拒否するので 403。
  if (err instanceof PermissionForbiddenError) {
    res.status(403).json({
      error: err.message,
      code: 'permission_forbidden',
      requestId: err.requestId,
      sessionId: err.sessionId,
      reason: err.reason,
    });
    return;
  }
  // Operator configured a permission policy whose
  // implementation has not landed in this build yet. 501 (not 500)
  // so the SDK can render "your daemon is older than your settings
  // expect; upgrade" rather than a generic Internal Server Error.
  // 運用者が設定した権限ポリシーの実装が、このビルドにはまだ入っていない。500 ではなく 501 にして、
  // SDK が一般的な Internal Server Error ではなく「デーモンが設定の想定より古いので
  // アップグレードしてください」と表示できるようにする。
  if (err instanceof PermissionPolicyNotImplementedError) {
    res.status(501).json({
      error: err.message,
      code: 'permission_policy_not_implemented',
      policy: err.policy,
    });
    return;
  }
  // Agent declared an `allowedOptionIds` set that
  // includes the cancel-vote sentinel. This is a contract violation
  // between agent and daemon (not a client mistake), so 500 is the
  // right shape; structured `code` lets the SDK distinguish from
  // unrelated 500s.
  // エージェントが宣言した `allowedOptionIds` に、キャンセル投票用の番兵値（sentinel）が含まれていた。
  // これはクライアントの誤りではなく、エージェントとデーモン間の契約違反なので 500 が適切。
  // 構造化された `code` により、SDK は無関係な 500 と区別できる。
  if (err instanceof CancelSentinelCollisionError) {
    res.status(500).json({
      error: err.message,
      code: 'cancel_sentinel_collision',
      requestId: err.requestId,
      sentinel: err.sentinel,
    });
    return;
  }
  sendBridgeError(res, err, ctx, daemonLog);
}

/**
 * Map a thrown bridge error to an HTTP response.
 *
 * `ctx` is operator-facing: route + sessionId folded into the stderr
 * log line so a bare `ECONNRESET` / `ENOMEM` stack trace is
 * attributable to a specific session and request without having to
 * timestamp-correlate against client logs. Pass via the route handlers
 * — see how they call `sendBridgeError(res, err, { route: 'POST
 * /session/:id/prompt', sessionId })`. Optional so test/dev call
 * sites that don't care about the log can omit it.
 *
 * 日本語
 * 投げられたブリッジのエラーを HTTP 応答に対応付ける。
 *
 * `ctx` は運用者向け: route と sessionId を stderr のログ行に含めることで、素の
 * `ECONNRESET` / `ENOMEM` のスタックトレースでも、クライアントのログとタイムスタンプで突き合わせる
 * ことなく、特定のセッションとリクエストに帰属させられる。ルートハンドラーから渡す —
 * `sendBridgeError(res, err, { route: 'POST /session/:id/prompt', sessionId })` のような呼び方を参照。
 * ログを気にしないテスト/開発用の呼び出し箇所のために省略可能にしている。
 *
 * 【補足】判定の大まかな順序:
 *   1. 特定の code を持つエラー・添付アップロード・生成 UI 状態・ソース操作エラー
 *   2. タイムアウト系（initialize / restore / newSession）と ACP チャネル隔離（quarantine）
 *   3. デーモン/ランタイムの状態（draining、起動中、初期化失敗、容量超過）
 *   4. セッション・トランスクリプト・ワークスペース初期化・MCP・ワークツリー・信頼ゲート等の
 *      ドメイン固有エラー（instanceof で判定）
 *   5. 上限・過負荷・キュー満杯・ビジー（503/409 + Retry-After）
 *   6. ACP 子プロセスから JSON-RPC で返ったエラーの `data.errorKind`（文字列）による判定
 *   7. どれにも該当しなければ 500（reportBridgeError でログに残す）
 * 先に一致した分岐が勝つので、順序自体に意味がある（例: 初期化エラーの cause が容量超過なら
 * 503 の容量エラーとして返す）。
 */
export function sendBridgeError(
  res: Response,
  err: unknown,
  ctx?: BridgeErrorContext,
  daemonLog?: DaemonLogger,
): void {
  // 【補足】`'code' in err` は in 演算子による型の絞り込み（プロパティの存在確認）。
  // セッションの退役（retirement）処理で柵（fence）が張られている間の操作は 409。
  if (
    err instanceof Error &&
    'code' in err &&
    err.code === 'session_retirement_fenced'
  ) {
    recordExpectedBridgeError(err, ctx, daemonLog);
    res.status(409).json({ code: err.code, error: err.message });
    return;
  }
  if (err instanceof SessionAttachmentUploadError) {
    if (err.status >= 500) {
      reportBridgeError(err.cause ?? err, ctx, daemonLog);
    } else {
      recordExpectedBridgeError(err, ctx, daemonLog);
    }
    res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.code === 'attachment_upload_store_busy'
        ? { retryable: true }
        : {}),
    });
    return;
  }
  if (err instanceof GeneratedUiStateError) {
    const status =
      err.code === 'state_unavailable'
        ? 503
        : err.code === 'state_card_limit'
          ? 409
          : 400;
    if (status >= 500) reportBridgeError(err, ctx, daemonLog);
    else recordExpectedBridgeError(err, ctx, daemonLog);
    res.status(status).json({ error: err.message, code: err.code });
    return;
  }
  // 【補足】ソース（セッションに添付する参照元）操作のエラーは、直接投げられた SessionSourceError
  // と、ACP 子プロセス経由で data.errorKind に載って届いたものの両方を同じ表で変換する。
  const sourceErrorKind =
    err instanceof SessionSourceError
      ? err.code
      : (err as { data?: { errorKind?: unknown } } | null)?.data?.errorKind;
  const sourceErrorStatus =
    sourceErrorKind === 'invalid_source'
      ? 400
      : sourceErrorKind === 'source_limit_reached'
        ? 409
        : sourceErrorKind === 'source_persistence_unavailable'
          ? 503
          : sourceErrorKind === 'source_attachment_not_found'
            ? 404
            : undefined;
  if (sourceErrorStatus !== undefined) {
    const sourceError =
      err instanceof Error ? err : new Error('Source operation failed');
    if (sourceErrorStatus >= 500) {
      reportBridgeError(sourceError, ctx, daemonLog);
    } else {
      recordExpectedBridgeError(sourceError, ctx, daemonLog);
    }
    res.status(sourceErrorStatus).json({
      error: err instanceof Error ? err.message : 'Source operation failed',
      code: sourceErrorKind,
    });
    return;
  }
  if (err instanceof BridgeTimeoutError && err.label === 'initialize') {
    recordExpectedBridgeError(err, ctx, daemonLog);
    if (ctx?.initPrecedesMutations === true) {
      res.set('Retry-After', '5');
      // The caller asserted initialization strictly precedes every durable
      // mutation on this path (plain session creation: the initialize
      // handshake runs before the ACP newSession request is dispatched), so
      // clients that understand the structured body can safely distinguish
      // this timeout from an ambiguous mutation outcome.
      // 呼び出し元は、この経路では初期化があらゆる永続的変更より厳密に先行すると表明している
      // （単純なセッション作成: initialize ハンドシェイクは ACP の newSession リクエスト送信より前に
      // 走る）。そのため構造化ボディを理解するクライアントは、このタイムアウトを「変更結果が曖昧な
      // 失敗」と安全に区別できる。
      res.status(504).json({
        error: err.message,
        code: 'init_timeout',
        errorKind: 'init_timeout',
        retryable: true,
        sideEffectPossible: false,
        phase: 'channel.initialize',
        timeoutMs: err.timeoutMs,
      });
      return;
    }
    // Mutations may precede or interleave with initialization on this path
    // (branch/worktree preparation on POST /session, committed forks on the
    // branch and side-task restore flows). Report the timeout WITHOUT the
    // safe-retry contract: no Retry-After, no retryable, and no
    // sideEffectPossible claim — the mutation outcome is unknown, and a
    // contract-trusting client must not auto-retry.
    // この経路では、変更が初期化より前に、あるいは初期化と交互に行われうる（POST /session での
    // ブランチ/ワークツリー準備、ブランチやサイドタスクの復元フローでの確定済みフォーク）。
    // 安全な再試行の契約なしでタイムアウトを報告する: Retry-After なし、retryable なし、
    // sideEffectPossible の主張もなし — 変更の結果は不明であり、契約を信頼するクライアントが
    // 自動再試行してはならない。
    res.status(504).json({
      error: err.message,
      code: 'init_timeout',
      errorKind: 'init_timeout',
      phase: 'channel.initialize',
      timeoutMs: err.timeoutMs,
    });
    return;
  }
  if (err instanceof SessionRestoreTimeoutError) {
    recordExpectedBridgeError(err, ctx, daemonLog);
    // The state this 504 leaves behind is the abandoned-restore fence, which
    // outlives one full budget. A 5s hint here just buys one wasted round trip
    // before the 409 tells the client the real backoff.
    // この 504 が後に残す状態は「放棄された復元の柵（fence）」で、これは予算 1 回分より長く続く。
    // ここで 5 秒のヒントを出しても、409 が本当の待ち時間を伝えるまでに無駄な往復を 1 回
    // 増やすだけである（だから restoreRetryAfterSeconds() でタイムアウトから算出した値を使う）。
    res.set('Retry-After', String(restoreRetryAfterSeconds(err.timeoutMs)));
    res.status(504).json({
      error: err.message,
      code: 'session_restore_timeout',
      errorKind: 'restore_timeout',
      retryable: true,
      sessionId: err.sessionId,
      action: err.action,
      timeoutMs: err.timeoutMs,
    });
    return;
  }
  if (err instanceof BridgeTimeoutError && err.label === 'newSession') {
    recordExpectedBridgeError(err, ctx, daemonLog);
    res.set('Retry-After', String(restoreRetryAfterSeconds(err.timeoutMs)));
    res.status(504).json({
      error: err.message,
      code: 'init_timeout',
      errorKind: 'init_timeout',
      retryable: true,
      timeoutMs: err.timeoutMs,
    });
    return;
  }
  if (err instanceof BridgeChannelQuarantinedError) {
    recordExpectedBridgeError(err, ctx, daemonLog);
    // Quarantine lasts until the channel drains, which is strictly longer than
    // the fence — and a fresh-id request never reaches the 409 that carries the
    // correct hint, so this header is the only backoff signal it gets.
    // 隔離（quarantine）はチャネルが空になるまで続き、これは柵より厳密に長い — しかも新しい ID の
    // リクエストは正しいヒントを持つ 409 に到達しないので、このヘッダーが唯一の待機の合図になる。
    res.set('Retry-After', String(err.retryAfterSeconds));
    res.status(503).json({
      error: err.message,
      code: 'acp_channel_unavailable',
      errorKind: 'acp_channel_unavailable',
      retryable: true,
      reason: err.reason,
      retryAfterSeconds: err.retryAfterSeconds,
    });
    return;
  }
  if (err instanceof DaemonDrainingError) {
    res.status(503).json({
      error: err.message,
      code: err.code,
      errorKind: err.code,
    });
    return;
  }
  if (err instanceof ConversationRuntimeOwnershipError) {
    res.status(err.status).json({
      error: err.message,
      code: err.code,
      retryable: err.retryable,
    });
    return;
  }
  // 【補足】スタンドアロンセッションサービスのエラー。容量不足・隔離中は 503、不正リクエストは 400、
  // 未発見は 404、作成/削除の結果不明・ロールバック・操作失敗などは 500、それ以外は 409。
  // 500 のときは、作成診断情報（creationDiagnostic）を含むエラーをそのまま記録せず、
  // name/code/stack だけを写した安全なエラーに差し替えてから記録する（診断情報のログ流出防止【推測】）。
  if (err instanceof StandaloneSessionServiceError) {
    const status = err.capacity
      ? 503
      : err.code === 'managed_engine_quarantined'
        ? 503
        : err.code === 'invalid_request'
          ? 400
          : err.code === 'standalone_session_not_found'
            ? 404
            : err.code === 'standalone_creation_outcome_unknown' ||
                err.code === 'standalone_creation_rolled_back' ||
                err.code === 'standalone_session_operation_failed' ||
                err.code === 'transcript_deletion_failed' ||
                err.code === 'transcript_deletion_outcome_unknown' ||
                err.code === 'working_directory_recovery_failed'
              ? 500
              : 409;
    if (status === 500) {
      const safeError = err.creationDiagnostic
        ? Object.assign(new Error(err.message), {
            name: err.name,
            code: err.code,
            stack: err.stack,
          })
        : err;
      recordExpectedBridgeError(
        safeError,
        {
          ...ctx,
          sessionId:
            ctx?.sessionId ??
            err.creationDiagnostic?.sessionId ??
            err.sessionId,
        },
        daemonLog,
      );
    }
    if (err.retryable && !err.capacity) res.set('Retry-After', '5');
    res.status(status).json({
      error: err.message,
      code: err.code,
      errorKind: err.code,
      retryable: err.retryable,
      ...(err.capacity ? { capacity: err.capacity } : {}),
      ...(err.sessionId !== undefined ? { sessionId: err.sessionId } : {}),
    });
    return;
  }
  if (sendGenerationClosedError(res, err)) return;
  if (err instanceof WorkspaceRuntimeStillStartingError) {
    reportBridgeError(err, ctx, daemonLog);
    res.set('Retry-After', '5');
    res.status(503).json({
      error: err.message,
      code: 'runtime_still_starting',
    });
    return;
  }
  // 【補足】ランタイム初期化エラーの原因（cause）が ACP 子プロセス数の上限超過なら、
  // 一般的な初期化失敗ではなく容量エラーとして返す（クライアントが原因を区別できるように）。
  const capacityError =
    err instanceof WorkspaceRuntimeInitializationError ? err.cause : err;
  if (capacityError instanceof AcpChildCapacityExceededError) {
    recordExpectedBridgeError(capacityError, ctx, daemonLog);
    res.status(503).json({
      error: capacityError.message,
      code: capacityError.code,
      errorKind: capacityError.code,
      maxConcurrentChildren: capacityError.maxConcurrentChildren,
      committedAcpChildren: capacityError.committedAcpChildren,
    });
    return;
  }
  if (err instanceof WorkspaceRuntimeInitializationError) {
    reportBridgeError(err.cause ?? err, ctx, daemonLog);
    res.set('Retry-After', '5');
    res.status(503).json({
      error: err.message,
      code: 'runtime_initialization_failed',
    });
    return;
  }
  if (
    err instanceof Error &&
    'code' in err &&
    (err.code === 'session_attachment_gone' ||
      err.code === 'invalid_session_attachment_reference')
  ) {
    res
      .status(err.code === 'session_attachment_gone' ? 410 : 400)
      .json({ error: err.message, code: err.code });
    return;
  }
  if (err instanceof SessionArtifactLibraryError) {
    recordExpectedBridgeError(err, ctx, daemonLog);
    res.status(409).json({ error: err.message, code: err.code });
    return;
  }
  // 【補足】別プロジェクトのセッションを参照した場合は、存在を漏らさないよう
  // 一般的な「Session not found.」の 404 にする。
  if (err instanceof SessionStorageEntryError) {
    const foreign = err.reason === 'foreign_project';
    res.status(foreign ? 404 : 409).json({
      error: foreign ? 'Session not found.' : err.message,
      code: foreign ? 'session_not_found' : 'session_storage_conflict',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof SessionWriterError) {
    res.status(err.httpStatus).json({
      error: err.message,
      code: err.errorKind,
      errorKind: err.errorKind,
    });
    return;
  }
  if (err instanceof SessionExecutionEngineError) {
    // The response names no cause, so the log keeps it: an operator must be
    // able to tell a transcript that cannot prove its owner from an owner
    // that cannot run here.
    // 応答には原因を書かないので、ログに残す: 運用者は「所有者を証明できないトランスクリプト」と
    // 「ここでは実行できない所有者」とを区別できなければならない。
    recordExpectedBridgeError(err, ctx, daemonLog);
    res.status(409).json({
      error:
        'This session cannot be resumed with the current execution engine.',
      code: err.errorKind,
      errorKind: err.errorKind,
    });
    return;
  }
  const skillError = mapWorkspaceSkillToggleError(err);
  if (skillError) {
    res.status(404).json(skillError);
    return;
  }
  if (err instanceof InvalidSessionTranscriptCursorError) {
    res.status(400).json({
      error: err.message,
      code: 'invalid_transcript_cursor',
      ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
    });
    return;
  }
  if (err instanceof InvalidSessionTranscriptTurnAnchorError) {
    res.status(400).json({
      error: err.message,
      code: 'invalid_turn_anchor',
      ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
    });
    return;
  }
  if (err instanceof SessionTranscriptSnapshotUnavailableError) {
    res.status(409).json({
      error: err.message,
      code: 'transcript_snapshot_unavailable',
      ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
    });
    return;
  }
  if (err instanceof SessionTranscriptPageTooLargeError) {
    res.status(413).json({
      error: err.message,
      code: 'transcript_page_too_large',
      sessionId: err.sessionId,
      pageBytes: err.pageBytes,
      maxBytes: err.maxBytes,
    });
    return;
  }
  if (err instanceof SessionTranscriptTooLargeError) {
    res.status(413).json({
      error: err.message,
      code: 'transcript_too_large',
      sessionId: err.sessionId,
      snapshotSize: err.snapshotSize,
      maxBytes: err.maxBytes,
      ...(err.dimension !== 'snapshot' ? { dimension: err.dimension } : {}),
      ...(err.measuredBytes !== undefined
        ? { measuredBytes: err.measuredBytes }
        : {}),
      ...(err.retryable !== undefined ? { retryable: err.retryable } : {}),
    });
    return;
  }
  if (err instanceof WorkspaceDrainingError) {
    if (err.cause !== undefined) reportBridgeError(err.cause, ctx, daemonLog);
    res.set('Retry-After', '5');
    res.status(503).json({
      error: err.message,
      code: 'workspace_draining',
      workspaceCwd: err.workspaceCwd,
    });
    return;
  }
  if (err instanceof WorkspaceInitConflictError) {
    // The target file already exists with non-
    // whitespace content and the caller did not pass `force: true`.
    // Body carries the resolved path + size so SDK clients can render
    // a "file already exists; pass force: true to overwrite" prompt
    // without re-stat'ing the workspace.
    // 対象ファイルが空白以外の内容で既に存在し、呼び出し元が `force: true` を渡さなかった。
    // ボディに解決済みパスとサイズを載せるので、SDK クライアントはワークスペースを再度 stat せずに
    // 「ファイルが既に存在します。上書きするには force: true を渡してください」と表示できる。
    res.status(409).json({
      error: err.message,
      code: 'workspace_init_conflict',
      path: err.path,
      existingSize: err.existingSize,
    });
    return;
  }
  if (err instanceof WorkspaceInitPathEscapeError) {
    // The configured `context.fileName` resolves outside the bound
    // workspace. 400 because this is a fixable misconfiguration.
    // 設定された `context.fileName` が、バインドされたワークスペースの外を指している。
    // 修正可能な設定ミスなので 400。
    res.status(400).json({
      error: err.message,
      code: 'workspace_init_path_escape',
      filename: err.filename,
      boundWorkspace: err.boundWorkspace,
    });
    return;
  }
  if (err instanceof WorkspaceInitSymlinkError) {
    // Either the target file is a symlink, or a parent directory is
    // a symlink that escapes the workspace.
    // 対象ファイル自体がシンボリックリンクであるか、親ディレクトリがワークスペースの外へ
    // 抜けるシンボリックリンクである。
    res.status(400).json({
      error: err.message,
      code: 'workspace_init_symlink',
      target: err.target,
      kind: err.kind,
    });
    return;
  }
  if (err instanceof WorkspaceInitRaceError) {
    // Race-condition: EEXIST after absence check or ENOENT after
    // content check (concurrent writer). Distinct
    // `code: 'workspace_init_race'` for dashboard classification.
    // 競合状態: 不在確認の後に EEXIST、または内容確認の後に ENOENT（並行して書き込む者がいる）。
    // ダッシュボードで分類できるよう、専用の `code: 'workspace_init_race'` を使う。
    res.status(400).json({
      error: err.message,
      code: 'workspace_init_race',
      target: err.target,
      kind: err.kind,
    });
    return;
  }
  if (err instanceof McpAuthenticationInProgressError) {
    res.status(409).json({
      error: err.message,
      code: 'mcp_authentication_in_progress',
    });
    return;
  }
  if (err instanceof McpServerNotFoundError) {
    // Stable 404 for "MCP server name not in config".
    // 「MCP サーバー名が設定に無い」ことを表す安定した 404。
    res.status(404).json({
      error: err.message,
      code: 'mcp_server_not_found',
      serverName: err.serverName,
    });
    return;
  }
  if (err instanceof McpServerRestartFailedError) {
    // 502 because the MCP server failed to come back online.
    // MCP サーバーがオンラインに復帰できなかったので 502（上流の不良ゲートウェイ扱い）。
    res.status(502).json({
      error: err.message,
      code: 'mcp_server_restart_failed',
      errorKind: 'protocol_error',
      serverName: err.serverName,
      mcpStatus: err.mcpStatus,
    });
    return;
  }
  if (err instanceof BranchWhilePromptActiveError) {
    res.status(409).json({
      error: err.message,
      code: 'branch_while_prompt_active',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof ManagedSessionBranchUnsupportedError) {
    res.status(409).json({
      error: err.message,
      code: 'managed_session_branch_unsupported',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof RequestedSessionIdRejectedError) {
    if (err.errorKind === 'invalid_session_id') {
      res.status(400).json({ error: err.message, code: err.errorKind });
      return;
    }
    res.status(409).json({
      error: err.message,
      code: err.errorKind,
      sessionId: err.sessionId,
      conflict: 'live',
    });
    return;
  }
  if (err instanceof CdWhilePromptActiveError) {
    res.status(409).json({
      error: err.message,
      code: 'cd_while_prompt_active',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof SessionResetPendingError) {
    // The prompt barrier the worktree-reset route arms for the superseded
    // session. 409 + the shared reset code: callers that know the reset flow
    // (Channel worker) retry the task; non-Channel callers get a bounded
    // message with no path or transfer internals.
    // ワークツリーリセットのルートが、置き換えられた（superseded）セッションに対して張る
    // プロンプトの関門。409 ＋ 共通のリセット用 code: リセットの流れを知っている呼び出し元
    // （Channel ワーカー）はタスクを再試行し、Channel 以外の呼び出し元には、パスや引き継ぎの
    // 内部情報を含まない限定的なメッセージが返る。
    res.status(409).json({
      error: err.message,
      code: 'worktree_reset_active',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof WorktreeSessionSupersededError) {
    res.status(409).json({
      error: err.message,
      code: 'worktree_session_superseded',
      sessionId: err.sessionId,
      replacementSessionId: err.replacementSessionId,
    });
    return;
  }
  if (err instanceof WorktreeRestoreUnavailableError) {
    res.status(409).json({
      error: err.message,
      code: err.code,
      ...(ctx?.sessionId === undefined ? {} : { sessionId: ctx.sessionId }),
    });
    return;
  }
  if (err instanceof WorktreeMarkerMissingError) {
    res.status(409).json({
      error: err.message,
      code: 'worktree_marker_missing',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof WorktreeResetInterruptedError) {
    res.status(409).json({
      error: err.message,
      code: 'worktree_reset_interrupted',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof WorktreeResetActiveError) {
    res.status(409).json({
      error: err.message,
      code: 'worktree_reset_active',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof WorktreeResetUnsupportedError) {
    res.status(409).json({
      error: err.message,
      code: 'worktree_reset_unsupported',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof WorktreeResetInvalidStateError) {
    res.status(409).json({
      error: err.message,
      code: 'worktree_reset_invalid_state',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof InvalidWorktreeRootError) {
    res.status(400).json({
      error: err.message,
      code: err.code,
      ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
    });
    return;
  }
  if (err instanceof TrustGateError) {
    // Trust-folder rejection. 403 because the workspace's trust posture
    // forbids the privileged mode.
    // 信頼フォルダー（trusted folder）による拒否。ワークスペースの信頼状態が特権モードを
    // 禁じているので 403。
    res.status(403).json({
      error: err.message,
      code: 'trust_gate',
      errorKind: 'auth_env_error',
    });
    return;
  }
  if (err instanceof SessionNotFoundError) {
    res
      .status(404)
      .json({ error: err.message, code: err.code, sessionId: err.sessionId });
    return;
  }
  if (err instanceof SessionArchivedError) {
    res.status(409).json({
      error: err.message,
      code: 'session_archived',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof SessionNotArchivedError) {
    res.status(409).json({
      error: err.message,
      code: 'session_not_archived',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof SessionConflictError) {
    res.status(409).json({
      error: err.message,
      code: 'session_conflict',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof SessionIdCaseConflictError) {
    res.status(409).json({
      error: err.message,
      code: 'session_conflict',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof SessionArchivingError) {
    res.set('Retry-After', '5');
    res.status(409).json({
      error: err.message,
      code: 'session_archiving',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof InvalidClientIdError) {
    res.status(400).json({
      error: err.message,
      code: 'invalid_client_id',
      sessionId: err.sessionId,
      clientId: err.clientId,
    });
    return;
  }
  if (err instanceof SessionArtifactAuthorizationError) {
    res.status(403).json({
      error: err.message,
      code: 'session_artifact_forbidden',
      sessionId: err.sessionId,
      artifactId: err.artifactId,
    });
    return;
  }
  if (err instanceof SessionShellDisabledError) {
    res.status(403).json({
      error: err.message,
      code: 'session_shell_disabled',
      errorKind: 'session_shell_disabled',
    });
    return;
  }
  if (err instanceof SessionShellClientRequiredError) {
    res.status(403).json({
      error: err.message,
      code: 'client_id_required',
      errorKind: 'client_id_required',
    });
    return;
  }
  if (err instanceof WorkspaceMismatchError) {
    // Each bridge binds to one workspace runtime; a cross-workspace POST that
    // reaches the selected bridge is rejected here.
    // 400 (not 404 — the daemon is "fine", but the client selected an
    // unregistered runtime or reached a mismatched bridge). Body includes both
    // paths so clients can refresh the registry, register the workspace, or
    // select the right runtime.
    //
    // Operator log line: unlike SessionNotFoundError (per-session
    // 404 with rich URL context), workspace_mismatch indicates an
    // orchestration / deployment drift (the workspace was not registered, or
    // runtime selection and bridge dispatch disagree).
    // Without a breadcrumb the daemon's log looks healthy while
    // every client request silently 400s. Limited to requests admitted by the
    // upstream bearer/listener policy, so probing-DoS log noise stays bounded
    // by the configured deployment boundary.
    // SECURITY: `err.requested` is derived from the request body
    // (`req.workspaceCwd` → `canonicalizeWorkspace` → here). `path.resolve`
    // + `realpathSync.native` both preserve control characters inside
    // path segments — they only normalize separators / `..` / `.` and
    // walk symlinks. A body like `{"cwd": "/legit/path\nqwen serve:
    // FAKE LOG LINE"}` would otherwise emit two valid-looking daemon
    // log lines, weaponizing line-based log shippers (Splunk / Loki /
    // journald → SIEM). `JSON.stringify` escapes control chars and
    // wraps in quotes so any injection attempt surfaces as
    // visible-as-quoted-noise rather than forged-line. `err.bound` is
    // safe (canonicalized at boot from operator-controlled
    // `--workspace` / `process.cwd()`) but quoted symmetrically for
    // readability.
    //
    // 日本語
    // 各ブリッジは 1 つのワークスペースランタイムに束縛されている。選択されたブリッジに届いた
    // ワークスペース越えの POST はここで拒否する。
    // 404 ではなく 400（デーモン自体は「正常」だが、クライアントが未登録のランタイムを選んだか、
    // 不一致のブリッジに到達した）。ボディに両方のパスを含めるので、クライアントはレジストリを
    // 更新する、ワークスペースを登録する、正しいランタイムを選ぶ、のいずれかで対処できる。
    //
    // 運用者向けログ行: SessionNotFoundError（URL 文脈の豊富なセッション単位の 404）と違い、
    // workspace_mismatch はオーケストレーション/デプロイのずれ（ワークスペースが未登録、または
    // ランタイム選択とブリッジ振り分けの不一致）を示す。痕跡を残さないと、全クライアントの
    // リクエストが黙って 400 になっている間も、デーモンのログは健全に見えてしまう。上流の
    // bearer/リスナーのポリシーで受け入れられたリクエストに限られるので、探査型 DoS による
    // ログのノイズは、設定されたデプロイ境界の範囲に収まる。
    // セキュリティ: `err.requested` はリクエストボディ由来
    // （`req.workspaceCwd` → `canonicalizeWorkspace` → ここ）。`path.resolve` と
    // `realpathSync.native` は、どちらもパス要素内の制御文字を保持する — 区切り文字 / `..` / `.`
    // を正規化し、シンボリックリンクをたどるだけである。`{"cwd": "/legit/path\nqwen serve:
    // FAKE LOG LINE"}` のようなボディだと、本物らしいデーモンのログ行が 2 行出力されてしまい、
    // 行単位のログ転送（Splunk / Loki / journald → SIEM）を悪用される。`JSON.stringify` は制御文字を
    // エスケープし引用符で囲むので、注入の試みは偽造された行ではなく、引用符付きの目に見える
    // ノイズとして現れる。`err.bound` は安全（起動時に運用者が制御する `--workspace` /
    // `process.cwd()` から正規化済み）だが、読みやすさのため対称的に引用符で囲む。
    writeStderrLine(
      `qwen serve: workspace_mismatch (POST /session): ` +
        `runtime bound to ${JSON.stringify(err.bound)}, ` +
        `rejected ${JSON.stringify(err.requested)}`,
    );
    res.status(400).json({
      error: err.message,
      code: 'workspace_mismatch',
      boundWorkspace: err.bound,
      requestedWorkspace: err.requested,
    });
    return;
  }
  if (isSessionStartupConfigError(err)) {
    res.status(err.code === 'invalid_startup_config' ? 400 : 422).json({
      error: err.message,
      code: err.code,
    });
    return;
  }
  if (err instanceof InvalidSessionScopeError) {
    // Same wire shape as the route-layer 400 (`server.ts` validates
    // body['sessionScope'] before calling the bridge). A direct embed
    // / test caller bypassing the route would otherwise see a generic
    // 500 — the typed translation keeps both layers in agreement so
    // SDK clients can branch on `code` regardless of which layer
    // surfaced the rejection.
    // ルート層の 400 と同じワイヤ形式（`server.ts` はブリッジを呼ぶ前に body['sessionScope'] を
    // 検証する）。ルートを経由しない直接の組み込み/テストの呼び出し元は、そうしないと一般的な
    // 500 を見ることになる — 型付きの変換によって両層の挙動を揃え、どちらの層が拒否を表に出しても
    // SDK クライアントが `code` で分岐できるようにする。
    res.status(400).json({
      error: err.message,
      code: 'invalid_session_scope',
    });
    return;
  }
  if (err instanceof InvalidSessionMetadataError) {
    res.status(400).json({
      error: err.message,
      code: 'invalid_metadata',
      field: err.field,
    });
    return;
  }
  if (err instanceof SessionLimitExceededError) {
    // 503 Service Unavailable + `Retry-After` is the canonical
    // "we'd serve you, but we're full right now" shape. The hint
    // is intentionally conservative (5s) because a session that
    // finishes a prompt frees a slot quickly under normal load;
    // a client that backs off too aggressively wastes capacity.
    // 503 Service Unavailable ＋ `Retry-After` は「対応はできるが、今は満杯」を表す定番の形。
    // ヒントは意図的に控えめ（5 秒）にしている。通常の負荷ではプロンプトを終えたセッションが
    // すぐ枠を空けるので、待ちすぎるクライアントは容量を無駄にするため。
    res.set('Retry-After', '5');
    res.status(503).json({
      error: err.message,
      code: 'session_limit_exceeded',
      limit: err.limit,
      scope: 'workspace',
    });
    return;
  }
  // 【補足】デーモン全体のセッション総数上限。ワークスペース単位の上限と同じ 503 / code だが、
  // scope で区別でき、運用者向けに warn ログ（どの操作・どのワークスペースか）も残す。
  // `err as X & { ... }` は交差型へのアサーションで、クラス定義に無い任意プロパティを読むため。
  if (err instanceof TotalSessionLimitExceededError) {
    const totalSessionError = err as TotalSessionLimitExceededError & {
      operation?: string;
      workspaceCwd?: string;
      sourceSessionId?: string;
    };
    daemonLog?.warn('total session admission rejected', {
      ...(ctx?.route ? { route: ctx.route } : {}),
      ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
      limit: totalSessionError.limit,
      scope: totalSessionError.scope,
      ...(totalSessionError.operation
        ? { operation: totalSessionError.operation }
        : {}),
      ...(totalSessionError.workspaceCwd
        ? { workspaceCwd: totalSessionError.workspaceCwd }
        : {}),
      ...(totalSessionError.sourceSessionId
        ? { sourceSessionId: totalSessionError.sourceSessionId }
        : {}),
    });
    res.set('Retry-After', '5');
    res.status(503).json({
      error: err.message,
      code: 'session_limit_exceeded',
      limit: err.limit,
      scope: err.scope,
    });
    return;
  }
  if (err instanceof SystemOverloadedError) {
    const loadError = err as SystemOverloadedError & {
      operation?: string;
      workspaceCwd?: string;
      sessionId?: string;
      sourceSessionId?: string;
    };
    const loggedSessionId = ctx?.sessionId ?? loadError.sessionId;
    daemonLog?.warn('load admission rejected', {
      ...(ctx?.route ? { route: ctx.route } : {}),
      ...(loggedSessionId ? { sessionId: loggedSessionId } : {}),
      reason: err.reason,
      loadRatio: err.loadRatio,
      eventLoopLagP99Ms: err.eventLoopLagP99Ms,
      ...(loadError.operation ? { operation: loadError.operation } : {}),
      ...(loadError.workspaceCwd
        ? { workspaceCwd: loadError.workspaceCwd }
        : {}),
      ...(loadError.sourceSessionId
        ? { sourceSessionId: loadError.sourceSessionId }
        : {}),
    });
    // Host load drains more slowly than a session slot frees, so the hint
    // is longer than the count gates' 5s.
    // ホストの負荷は、セッション枠が空くよりゆっくり下がるので、ヒントは件数ゲートの 5 秒より長くする。
    res.set('Retry-After', '15');
    res.status(503).json({
      error: err.message,
      code: 'system_overloaded',
      reason: err.reason,
      loadRatio: err.loadRatio,
      eventLoopLagP99Ms: err.eventLoopLagP99Ms,
    });
    return;
  }
  if (err instanceof PromptQueueFullError) {
    res.set('Retry-After', '5');
    res.status(503).json({
      error: err.message,
      code: 'prompt_queue_full',
      sessionId: err.sessionId,
      limit: err.limit,
      pendingCount: err.pendingCount,
    });
    return;
  }
  if (err instanceof RestoreInProgressError) {
    // An ordinary in-flight restore matches `SessionLimitExceededError`'s 5s
    // hint (above). A fence left behind by a timed-out restore carries a much
    // longer hint from the bridge, because the late ACP request has to settle
    // before the id frees up — a 5s cadence there is a tight loop against a
    // 409 the client cannot clear. `reason` lets clients tell the two apart.
    // 通常の進行中の復元は、`SessionLimitExceededError` の 5 秒のヒント（上記）に合わせる。
    // タイムアウトした復元が残した柵は、ブリッジから遥かに長いヒントを持ってくる。遅れて届く ACP
    // リクエストが落ち着いてから ID が解放されるためで — そこで 5 秒周期にすると、クライアントには
    // 解消できない 409 に対する密なループになってしまう。`reason` でクライアントは両者を区別できる。
    res.set('Retry-After', String(err.retryAfterSeconds));
    res.status(409).json({
      error: err.message,
      code: 'restore_in_progress',
      reason: err.reason,
      retryable: true,
      sessionId: err.sessionId,
      activeAction: err.activeAction,
      requestedAction: err.requestedAction,
    });
    return;
  }
  if (err instanceof SessionBusyError) {
    res.set('Retry-After', '5');
    res.status(409).json({
      error: err.message,
      code: 'session_busy',
      errorKind: 'session_busy',
      retryable: true,
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof InvalidRewindTargetError) {
    res.status(400).json({
      error: err.message,
      code: 'invalid_rewind_target',
      sessionId: err.sessionId,
    });
    return;
  }
  // Errors from the ACP child with `data.errorKind` carry structured
  // error semantics. Map known kinds to stable HTTP status codes.
  // ACP 子プロセスから届く、`data.errorKind` を持つエラーは構造化されたエラーの意味を持つ。
  // 既知の種別を安定した HTTP ステータスコードに対応付ける。
  // 【補足】ACP（Agent Client Protocol）は JSON-RPC ベースなので、子プロセス（エージェント本体）の
  // エラーは Error のインスタンスではなく `{ code, message, data }` 形式のオブジェクトで届く。
  // そのため instanceof ではなく data.errorKind の文字列で判定する。
  if (err && typeof err === 'object') {
    const data = (err as { data?: unknown }).data;
    if (data && typeof data === 'object') {
      const kind = (data as { errorKind?: unknown }).errorKind;
      if (kind === 'invalid_mod_row') {
        res.status(400).json({ error: errorMessage(err), code: kind });
        return;
      }
      if (kind === 'auth_type_enforced') {
        res.status(403).json({ error: errorMessage(err), code: kind });
        return;
      }
      const workflowStatus = workflowRequestErrorStatus(kind);
      if (workflowStatus !== undefined) {
        res.status(workflowStatus).json({
          error: errorMessage(err),
          code: kind,
        });
        return;
      }
      if (kind === 'session_history_context_unavailable') {
        res.status(503).json({ error: errorMessage(err), code: kind });
        return;
      }
      if (kind === 'message_deletion_context_unavailable') {
        res.status(503).json({
          error: errorMessage(err),
          code: kind,
          persisted: true,
          deletedGroupIds: (data as { deletedGroupIds?: unknown })
            .deletedGroupIds,
          deletedPromptIds: (data as { deletedPromptIds?: unknown })
            .deletedPromptIds,
        });
        return;
      }
      if (
        kind === 'message_groups_conflict' ||
        kind === 'message_history_invalid' ||
        kind === 'invalid_message_groups' ||
        kind === 'session_message_deletion_unsupported'
      ) {
        res
          .status(
            kind === 'message_groups_conflict' ||
              kind === 'message_history_invalid'
              ? 409
              : kind === 'invalid_message_groups'
                ? 400
                : 422,
          )
          .json({ error: errorMessage(err), code: kind });
        return;
      }
      if (kind === 'session_busy') {
        res.set('Retry-After', '5');
        res.status(409).json({
          error: 'The session is busy.',
          code: kind,
          errorKind: kind,
          retryable: true,
          ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
        });
        return;
      }
      if (
        kind === 'working_directory_missing' ||
        kind === 'working_directory_compromised'
      ) {
        const retryable = kind === 'working_directory_missing';
        if (retryable) res.set('Retry-After', '5');
        res.status(409).json({
          error:
            kind === 'working_directory_missing'
              ? 'The standalone working directory is missing.'
              : 'The standalone working directory identity is compromised.',
          code: kind,
          errorKind: kind,
          retryable,
          ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
        });
        return;
      }
      if (
        kind === 'session_writer_conflict' ||
        kind === 'session_writer_lost' ||
        kind === 'session_transcript_changed'
      ) {
        res.status(409).json({
          error: SESSION_WRITER_ERROR_MESSAGES[kind],
          code: kind,
          errorKind: kind,
        });
        return;
      }
      if (kind === 'session_writer_unavailable') {
        res.status(503).json({
          error: SESSION_WRITER_ERROR_MESSAGES[kind],
          code: kind,
          errorKind: kind,
        });
        return;
      }
      if (kind === 'managed_engine_quarantined') {
        // A temporary refusal while a Runtime worker's stop is unproven:
        // the reason travels in the message, and 503 says "retry later",
        // never the resume-conflict 409 the engine selector's errors take.
        // Runtime ワーカーの停止が確認できていない間の一時的な拒否: 理由はメッセージに載せ、
        // 503 で「後で再試行」を伝える。実行エンジン選択のエラーが使う「再開の競合」409 には決してしない。
        recordExpectedBridgeError(
          err instanceof Error ? err : new Error(errorMessage(err)),
          ctx,
          daemonLog,
        );
        res.status(503).json({
          error: errorMessage(err),
          code: kind,
          errorKind: kind,
        });
        return;
      }
      if (kind === 'session_execution_engine_unavailable') {
        recordExpectedBridgeError(
          err instanceof Error ? err : new Error(errorMessage(err)),
          ctx,
          daemonLog,
        );
        res.status(409).json({
          error:
            'This session cannot be resumed with the current execution engine.',
          code: kind,
          errorKind: kind,
        });
        return;
      }
      if (kind === 'untrusted_workspace') {
        res.status(403).json({
          error: errorMessage(err),
          code: kind,
        });
        return;
      }
      if (
        kind === 'goal_conflict' ||
        kind === 'goal_invalid_transition' ||
        kind === 'goal_persist_failed'
      ) {
        const d = data as { current?: unknown };
        res.status(kind === 'goal_persist_failed' ? 500 : 409).json({
          error: errorMessage(err),
          code: kind,
          ...(d.current !== undefined ? { current: d.current } : {}),
        });
        return;
      }
      if (kind === 'branch_point_invalid') {
        res.status(409).json({
          error: errorMessage(err),
          code: 'branch_point_invalid',
          errorKind: kind,
        });
        return;
      }
      if (kind === 'session_not_found') {
        res.status(404).json({
          error: errorMessage(err),
          code: kind,
          errorKind: kind,
          ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
        });
        return;
      }
      if (kind === 'mcp_budget_would_exceed') {
        const d = data as { serverName?: string };
        res.status(409).json({
          error: errorMessage(err),
          code: 'mcp_budget_would_exceed',
          serverName: d.serverName,
        });
        return;
      }
      if (kind === 'mcp_server_spawn_failed') {
        const d = data as {
          errorKind: string;
          serverName?: string;
          exitCode?: number | null;
          stderr?: string;
          timeout?: boolean;
        };
        res.status(502).json({
          error: errorMessage(err),
          code: 'mcp_server_spawn_failed',
          serverName: d.serverName,
          exitCode: d.exitCode,
          stderr: d.stderr,
          ...(d.timeout !== undefined ? { timeout: d.timeout } : {}),
        });
        return;
      }
      if (kind === 'invalid_config') {
        const d = data as { serverName?: string; reason?: string };
        res.status(400).json({
          error: errorMessage(err),
          code: 'invalid_config',
          serverName: d.serverName,
          reason: d.reason,
        });
        return;
      }
      if (kind === 'acp_channel_unavailable') {
        res.status(503).json({
          error: errorMessage(err),
          code: 'acp_channel_unavailable',
        });
        return;
      }
      if (kind === 'restrictive_sandbox') {
        res.status(403).json({
          error: errorMessage(err),
          code: 'restrictive_sandbox',
        });
        return;
      }
      if (
        kind === 'directory_not_found' ||
        (kind === 'containment_violation' &&
          ctx?.route === 'POST /session/:id/cd')
      ) {
        const d = data as { path?: string };
        res.status(400).json({
          error: errorMessage(err),
          code: kind,
          path: d.path,
        });
        return;
      }
      if (kind === 'directory_not_trusted') {
        const d = data as { path?: string };
        res.status(403).json({
          error: errorMessage(err),
          code: 'directory_not_trusted',
          path: d.path,
        });
        return;
      }
      // An operation this session does not offer, such as a directory change
      // in an SSH workspace or a Managed session.
      // このセッションが提供していない操作。例えば SSH ワークスペースや Managed セッションでの
      // ディレクトリ変更（cd）。
      if (kind === 'unsupported_operation') {
        res.status(400).json({
          error: errorMessage(err),
          code: 'unsupported_operation',
        });
        return;
      }
      if (kind === 'invalid_transcript_cursor') {
        res.status(400).json({
          error: errorMessage(err),
          code: 'invalid_transcript_cursor',
        });
        return;
      }
      if (kind === 'invalid_transcript_limit') {
        res.status(400).json({
          error: errorMessage(err),
          code: 'invalid_transcript_limit',
        });
        return;
      }
      if (kind === 'invalid_turn_anchor') {
        res.status(400).json({
          error: errorMessage(err),
          code: 'invalid_turn_anchor',
        });
        return;
      }
      if (kind === 'transcript_snapshot_unavailable') {
        const d = data as { sessionId?: string };
        res.status(409).json({
          error: errorMessage(err),
          code: 'transcript_snapshot_unavailable',
          ...(d.sessionId ? { sessionId: d.sessionId } : {}),
        });
        return;
      }
      if (kind === 'transcript_too_large') {
        const d = data as {
          sessionId?: string;
          snapshotSize?: number;
          maxBytes?: number;
          dimension?: string;
          measuredBytes?: number;
          retryable?: boolean;
        };
        res.status(413).json({
          error: errorMessage(err),
          code: 'transcript_too_large',
          ...(d.sessionId ? { sessionId: d.sessionId } : {}),
          ...(typeof d.snapshotSize === 'number'
            ? { snapshotSize: d.snapshotSize }
            : {}),
          ...(typeof d.maxBytes === 'number' ? { maxBytes: d.maxBytes } : {}),
          ...(typeof d.dimension === 'string' && d.dimension !== 'snapshot'
            ? { dimension: d.dimension }
            : {}),
          ...(typeof d.measuredBytes === 'number'
            ? { measuredBytes: d.measuredBytes }
            : {}),
          ...(typeof d.retryable === 'boolean'
            ? { retryable: d.retryable }
            : {}),
        });
        return;
      }
      if (kind === 'transcript_page_too_large') {
        const d = data as {
          sessionId?: string;
          pageBytes?: number;
          maxBytes?: number;
        };
        res.status(413).json({
          error: errorMessage(err),
          code: 'transcript_page_too_large',
          ...(d.sessionId ? { sessionId: d.sessionId } : {}),
          ...(typeof d.pageBytes === 'number'
            ? { pageBytes: d.pageBytes }
            : {}),
          ...(typeof d.maxBytes === 'number' ? { maxBytes: d.maxBytes } : {}),
        });
        return;
      }
    }
  }
  // 5xx is the kind of error operators need to see in their daemon log
  // — bridge ENOMEM, agent stack trace, unexpected throw, etc. Without
  // logging here every 500 disappears once the caller consumes the
  // response body. When `daemonLog` is provided, route through the
  // structured daemon logger (which tees to stderr + log file). When
  // absent (tests, direct embeds), fall back to the legacy stderr-only
  // `writeStderrLine` path.
  // 5xx は、運用者がデーモンのログで見る必要がある種類のエラーである — ブリッジの ENOMEM、
  // エージェントのスタックトレース、想定外の throw など。ここでログに残さないと、呼び出し元が
  // レスポンスボディを消費した時点で 500 はすべて消えてしまう。`daemonLog` が渡されていれば
  // 構造化デーモンロガー（stderr とログファイルの両方に出す）を経由し、無ければ（テスト、直接の
  // 組み込み）従来の stderr のみの `writeStderrLine` 経路にフォールバックする。
  reportBridgeError(err, ctx, daemonLog);
  res.status(500).json(errorPayload(err));
}

/**
 * Coerce an arbitrary thrown value to a useful string. Plain `String(err)`
 * yields `[object Object]` for JSON-RPC-shaped errors (`{code, message,
 * data}`) which are exactly what the ACP SDK forwards from the agent. Try
 * the `message` field first, fall back to JSON-stringify, then `String`.
 *
 * 日本語
 * 任意の throw 値を役に立つ文字列に変換する。素の `String(err)` は、JSON-RPC 形式のエラー
 * （`{code, message, data}`）に対して `[object Object]` になってしまうが、これはまさに ACP SDK が
 * エージェントから転送してくる形である。まず `message` フィールドを試し、次に JSON 文字列化、
 * 最後に `String` にフォールバックする。
 * 【補足】JSON.stringify は循環参照などで例外を投げうるので try/catch で囲んでいる。
 */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object') {
    const maybe = (err as { message?: unknown }).message;
    if (typeof maybe === 'string' && maybe.length > 0) return maybe;
    try {
      return JSON.stringify(err);
    } catch {
      /* fall through */
      // （下の String(err) にフォールスルーする）
    }
  }
  return String(err);
}

/**
 * Build the JSON body for a 5xx response. The ACP SDK forwards
 * JSON-RPC-shaped errors like `{code: -32000, message: "Internal error",
 * data: {reason: "model quota exceeded"}}` — discarding `code`/`data`
 * collapses every distinct failure (quota / rate-limit / auth /
 * crash) to the same opaque `"Internal error"` string at the client.
 * Forward both fields so callers can triage from response body alone.
 * `error` stays as the human-readable string for backward compatibility
 * with clients that only consumed `error` in the original shape.
 *
 * BSA0G acknowledged: forwarding `data` verbatim leaks per-error
 * detail (file paths in upstream tool failures, partial API response
 * snippets, etc.) to every authenticated SSE subscriber that
 * observes 5xx responses. In Stage 1's single-user / small-team
 * trust model (every authenticated client is the same human or
 * collaborators they trust) this is acceptable — and the triage
 * value of the rich error is high. Stage 2 multi-tenant deployments
 * will need an opt-in `--redact-errors` flag (or per-deployment
 * policy hook) that strips `data` and replaces it with an
 * error-class identifier.
 *
 * 日本語
 * 5xx 応答の JSON ボディを組み立てる。ACP SDK は `{code: -32000, message: "Internal error",
 * data: {reason: "model quota exceeded"}}` のような JSON-RPC 形式のエラーを転送してくる —
 * `code`/`data` を捨てると、別々の失敗（クォータ / レート制限 / 認証 / クラッシュ）がクライアント側で
 * すべて同じ不透明な `"Internal error"` という文字列に潰れてしまう。両フィールドを転送し、
 * 呼び出し元がレスポンスボディだけで原因を切り分けられるようにする。`error` は、元の形で `error`
 * だけを読んでいたクライアントとの後方互換のため、人が読める文字列のまま残す。
 *
 * BSA0G（指摘）は承知のうえ: `data` をそのまま転送すると、エラーごとの詳細（上流のツール失敗に
 * 含まれるファイルパス、API 応答の断片など）が、5xx 応答を観測する認証済みの全 SSE 購読者に漏れる。
 * Stage 1 の単一ユーザー / 小規模チームの信頼モデル（認証済みクライアントはすべて同一人物か、
 * その人が信頼する協力者）ではこれは許容でき、しかも詳細なエラーの切り分け価値は高い。
 * Stage 2 のマルチテナント環境では、`data` を除去してエラー種別の識別子に置き換える、オプトインの
 * `--redact-errors` フラグ（またはデプロイ単位のポリシーフック）が必要になる。
 */
function errorPayload(err: unknown): {
  error: string;
  code?: unknown;
  data?: unknown;
} {
  const out: { error: string; code?: unknown; data?: unknown } = {
    error: errorMessage(err),
  };
  if (err && typeof err === 'object') {
    const obj = err as Record<string, unknown>;
    if ('code' in obj) out.code = obj['code'];
    if ('data' in obj) out.data = obj['data'];
  }
  return out;
}
