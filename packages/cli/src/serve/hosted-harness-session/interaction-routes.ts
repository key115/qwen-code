/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-harness セッションと「外部の相手」とのやり取りを、コントロールプレーン
// （中継 relay）経由でセッションのジャーナルへ反映する HTTP ルートを登録する。
//   - POST /session/:id/children/operations: 子エージェント（子セッション）の実行状態の通知
//   - POST /session/:id/messages/operations: セッション間メッセージ、およびチームのコマンド中継
//   - POST /session/:id/channels/operations: 外部チャネル（チャットプラットフォーム等）の入力・配信、PR 監視イベント
// あわせて、ターンに渡す子エージェント調整オブジェクトを作る childAgentsOf()、ターン停止時に
// 公開子エージェントの起点を止める stopPublicChildSource()、チャネル入力の厳密パーサ
// parseChannelSubmitInput() も提供する。
// 主な呼び出し元: ../hosted-harness-session.ts（registerHostedInteractionRoutes）、
// ./turn.ts と ./takeover-routes.ts（childAgentsOf）、./turn-cancellation.ts / ./takeover-routes.ts /
// ./session-open.ts / ./turn.ts（stopPublicChildSource）。
// どのルートも「再送されても二重に記録しない（replay-safe）」ことを前提に設計されている。
import {
  type ManagedSessionLifecycleAuthority,
  ManagedSessionStoreHttpError,
  ManagedSessionStoreTransportError,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  assertChannelPolicy,
  assertChannelRouteScope,
  MANAGED_CHANNEL_LIMITS,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-channel-operations.js';
import type { ChannelDelivery } from '@qwen-code/qwen-code-core/managed-runtime/managed-channel-record.js';
import type {
  PublicChildExtensionAgent,
  PublicChildModelRoute,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';
import { ManagedSessionConflictError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import {
  parseSessionCommandReply,
  type SessionCommandReply,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-command-operations.js';
import {
  MANAGED_SESSION_COMMAND_LIMITS,
  type SessionCommandKind,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-command-record.js';
import { MANAGED_SESSION_MESSAGE_LIMITS } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-message-record.js';
import {
  ManagedSessionAppendUnsettledError,
  ManagedSessionJournalFencedError,
  ManagedSessionRecordError,
  ManagedSessionWritesStoppedError,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { Application, Request, Response } from 'express';
import { createHash } from 'node:crypto';
import { writeStderrLineSafe } from '../../utils/stdioHelpers.js';
import {
  parseHostedApprovalSelection,
  readHostedTurnApprovalSelection,
} from '../hosted-approval-selection.js';
import { ChannelGenerationStaleError } from '../hosted-channel-session.js';
import { ChildMessagesPendingError } from '../hosted-child-agent-session.js';
import { HOSTED_UUID } from '../hosted-file-history.js';
import { readHostedTurnModelSelection } from '../hosted-model-selection.js';
import { settlePendingMonitorInputs } from '../hosted-monitor-wake.js';
import {
  parsePrWatchSubmitInput,
  submitPrEventInput,
} from '../hosted-pr-watch-session.js';
import {
  type HostedSessionCommandSession,
  SessionCommandBlockedError,
  SessionCommandRefusalError,
} from '../hosted-session-command-session.js';
import {
  type HostedSessionMessageSession,
  SESSION_MESSAGE_INPUT_SOURCE,
  SessionMessageNotReadyError,
} from '../hosted-session-message-session.js';
import { pendingSessionInputs } from '../hosted-wake-intake.js';
import {
  error,
  hostedTurnBusyReason,
  identity,
  object,
} from './session-http.js';
import type { HostedSession } from './session-state.js';
import { HOSTED_WAKE_PASS_WAIT_MS } from './wake-recovery.js';

// 【補足】チャネルインスタンス ID に許す文字種と長さ（1〜128 文字）。
const CHANNEL_ID = /^[A-Za-z0-9._:@+-]{1,128}$/u;

/**
 * H5b: the closed shape of a `submit_input` channel operation. Attachments
 * arrive base64-encoded and bounded; anything malformed answers 400, never
 * a partial commit. Exported for the parsing guard's own suite.
 *
 * 日本語
 * H5b: チャネル操作 `submit_input` の閉じた（余計な形を許さない）形。添付ファイルは base64 で
 * サイズ上限付きで届く。形が不正なものはすべて 400 で答え、部分的なコミットは決してしない。
 * パース用ガード自身のテストスイートのために export している。
 *
 * 【補足】戻り値が undefined なら不正入力。各 ID の長さ、世代・リビジョンが 1 以上の整数か、
 * 本文・件名・添付数の上限（MANAGED_CHANNEL_LIMITS）を検証し、scope と policy は core 側の
 * assert 関数で検証する。添付は base64 文字種を確認したうえで Buffer にデコードする。
 * 戻り値型の `import('...').X` は、import 文を書かずに型だけを参照する TypeScript の書き方。
 */
export function parseChannelSubmitInput(
  body: Record<string, unknown> | null,
): import('../hosted-channel-session.js').ChannelSubmitInputParams | undefined {
  const inputId = body?.['inputId'];
  const channelInstanceId = body?.['channelInstanceId'];
  const accountId = body?.['accountId'];
  const accountGeneration = body?.['accountGeneration'];
  const platformEventId = body?.['platformEventId'];
  const semanticRevision = body?.['semanticRevision'];
  const senderId = body?.['senderId'];
  const chatId = body?.['chatId'] ?? null;
  const threadId = body?.['threadId'] ?? null;
  const subject = body?.['subject'] ?? null;
  const text = body?.['text'];
  const attachments = body?.['attachments'] ?? [];
  // 【補足】`value is string` は型ガード（type guard）の戻り値型。true を返した分岐では
  // value が string として扱われる（Java の instanceof パターンマッチに近い効果）。
  const bounded = (value: unknown, max: number): value is string =>
    typeof value === 'string' && value.length >= 1 && value.length <= max;
  if (
    !bounded(inputId, 512) ||
    !bounded(channelInstanceId, 128) ||
    !CHANNEL_ID.test(channelInstanceId) ||
    !bounded(accountId, 512) ||
    !Number.isSafeInteger(accountGeneration) ||
    (accountGeneration as number) < 1 ||
    !bounded(platformEventId, 512) ||
    !Number.isSafeInteger(semanticRevision) ||
    (semanticRevision as number) < 1 ||
    !bounded(senderId, 512) ||
    (chatId !== null && !bounded(chatId, 512)) ||
    (threadId !== null && !bounded(threadId, 512)) ||
    (subject !== null &&
      !bounded(subject, MANAGED_CHANNEL_LIMITS.maxSubjectChars)) ||
    typeof text !== 'string' ||
    text.length > MANAGED_CHANNEL_LIMITS.maxTextChars ||
    !Array.isArray(attachments) ||
    attachments.length > MANAGED_CHANNEL_LIMITS.maxAttachments
  ) {
    return undefined;
  }
  let scope: import('@qwen-code/qwen-code-core/managed-runtime/managed-channel-record.js').ChannelRouteScope;
  let policy: import('@qwen-code/qwen-code-core/managed-runtime/managed-channel-operations.js').ChannelPolicy;
  try {
    // The Java control plane's JSON encoder drops null map values, so a
    // scope's absent senderId/chatId/threadId arrives as a missing key.
    // Java 製コントロールプレーンの JSON エンコーダーはマップの null 値を落とすので、scope の
    // senderId/chatId/threadId が無い場合は「キー自体が無い」形で届く。
    // 【補足】そのため既定値 null を先に置き、受信値をスプレッドで上書きして補完する。
    const rawScope = object(body?.['scope']);
    scope = assertChannelRouteScope(
      rawScope === null
        ? body?.['scope']
        : { senderId: null, chatId: null, threadId: null, ...rawScope },
    );
    policy = assertChannelPolicy(body?.['policy']);
  } catch {
    return undefined;
  }
  const staged: Array<{ fileName: string; mimeType: string; bytes: Buffer }> =
    [];
  for (const entry of attachments as unknown[]) {
    const attachment = object(entry);
    const fileName = attachment?.['fileName'];
    const mimeType = attachment?.['mimeType'];
    const bytesBase64 = attachment?.['bytesBase64'];
    if (
      !bounded(fileName, 128) ||
      !bounded(mimeType, 128) ||
      typeof bytesBase64 !== 'string' ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(bytesBase64)
    ) {
      return undefined;
    }
    staged.push({
      fileName,
      mimeType,
      bytes: Buffer.from(bytesBase64, 'base64'),
    });
  }
  const replyContext = body?.['replyContext'] ?? null;
  // The reply context is adapter-opaque, but the closed guard is the last
  // place that can refuse on size before staging would side-effect.
  // 返信コンテキストはアダプター固有の不透明な値だが、この閉じたガードが、ステージング（副作用）が
  // 起きる前にサイズで拒否できる最後の場所である。
  if (
    replyContext !== null &&
    Buffer.byteLength(JSON.stringify(replyContext), 'utf8') >
      MANAGED_CHANNEL_LIMITS.maxReplyContextBytes
  ) {
    return undefined;
  }
  return {
    inputId,
    channelInstanceId,
    accountId,
    accountGeneration: accountGeneration as number,
    platformEventId,
    semanticRevision: semanticRevision as number,
    scope,
    policy,
    senderId,
    chatId,
    threadId,
    subject,
    text,
    attachments: staged,
    replyContext,
  };
}

/**
 * The child orchestration a Turn of this Session gets, the same for an
 * ordinary Turn and a recovered one: its funnel, its depth, whether the
 * host serves child Workspaces (#13753 I2) and snapshots (I3), and the
 * consumption queue.
 *
 * 日本語
 * このセッションのターンが受け取る子エージェントの調整（orchestration）情報。通常のターンでも
 * 回復されたターンでも同じもの: そのファネル、深さ、ホストが子ワークスペース（#13753 I2）と
 * スナップショット（I3）を提供するか、そして消費キュー。
 *
 * 【補足】session.childAgents が無ければ undefined を返す（`a && {...}` の短絡評価）。
 * snapshot() は公開子エージェント起動時に、親ターンで受理された承認モード・モデル選択・スキル参照を
 * 子へ引き継ぐためのスナップショットを作る。承認選択がターン受理時より古い（後退した）場合は
 * 権限の取り違えを防ぐため例外を投げる。'auto' は子では 'default' に落とす。
 * 呼び出し元: ./turn.ts（通常ターン）と ./takeover-routes.ts（引き継ぎ・回復ターン）。
 */
export function childAgentsOf(session: HostedSession) {
  return (
    session.childAgents && {
      funnel: session.childAgents,
      depth: session.childDepth ?? 0,
      publicChildren: session.publicChildAgentsVersion === 1,
      launchEnabled: () => session.publicChildLaunchEnabled !== false,
      snapshot: async (
        promptId: string,
        model: string,
        route: PublicChildModelRoute,
        extensionAgent?: PublicChildExtensionAgent,
      ) => {
        const selection = parseHostedApprovalSelection(
          await session.stores!.approvalSelection(),
        );
        const admitted = await readHostedTurnApprovalSelection(
          session.managed,
          promptId,
        );
        if (
          !selection ||
          (admitted &&
            (selection.revision < admitted.revision ||
              (selection.revision === admitted.revision &&
                selection.mode !== admitted.mode)))
        )
          throw new Error(
            'Public child approval snapshot is unavailable or regressed.',
          );
        const modelSelection = await readHostedTurnModelSelection(
          session.managed,
          promptId,
        );
        return {
          version: extensionAgent ? (2 as const) : (1 as const),
          ...(extensionAgent ? { extensionAgent } : {}),
          sourcePromptId: promptId,
          approvalMode:
            selection.mode === 'auto' ? ('default' as const) : selection.mode,
          approvalRevision: selection.revision,
          modelId: model,
          modelRevision: modelSelection?.revision ?? 0,
          modelRoute: route,
          skillsRef:
            session.sessionSkillsRef ??
            session.agentDefinition?.skillsRef ??
            null,
        };
      },
      childWorkspaces: session.childWorkspaces === true,
      childSnapshots:
        session.childWorkspaces === true && session.childSnapshots === true,
      queueConsumption: (childRunId: string) =>
        session.childConsumption.add(childRunId),
    }
  );
}

// 【補足】公開子エージェント（publicChildAgentsVersion === 1）が有効なセッションで、指定 promptId を
// 起点とする子エージェントの実行を止める。コールバック内でジャーナルに cancel.requested イベントを
// 冪等なコマンド ID（hosted-cancel:<promptId>）で追記し、そのターンが実行中なら中断する。
// 呼び出し元: ./turn-cancellation.ts、./takeover-routes.ts、./session-open.ts、./turn.ts
// （ターンのキャンセルや、未清算ターンの後始末時など）。
export async function stopPublicChildSource(
  session: HostedSession,
  promptId: string,
): Promise<void> {
  if (session.publicChildAgentsVersion !== 1 || !session.childAgents) return;
  const authority = session.managed.authority;
  await session.childAgents.cancelSourcePrompt(promptId, async () => {
    const commandId = `hosted-cancel:${promptId}`;
    await authority.appendExecutionEvent(
      {
        operation: 'requestCancel',
        commandId,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: createHash('sha256').update(promptId).digest('hex'),
      },
      (sequence) => ({
        v: 1,
        sequence,
        eventId: commandId,
        sessionKey: authority.sessionHeader.sessionKey,
        kind: 'cancel.requested',
        occurredAt: Date.now(),
        payload: {
          requestId: commandId,
          target: { turnId: promptId },
          reason: 'user',
          requestedBy: 'hosted',
        },
      }),
      { class: 'trusted_entry' },
    );
    if (session.active?.promptId === promptId) session.active.abort.abort();
  });
}

export function registerHostedInteractionRoutes(
  app: Application,
  sessions: Map<string, HostedSession>,
): void {
  /**
   * H4b: the control plane's child operations onto this Session's journal.
   * Each verb maps to one funnel act; replay-safety rides the funnel's
   * derived command ids, so a retried relay never mints a second revision.
   * A turn in flight is not a refusal: on the tool arm the turn waits for
   * exactly these commits.
   *
   * 日本語
   * H4b: コントロールプレーンの子エージェント操作を、このセッションのジャーナルへ反映する。
   * 各操作は 1 つのファネル処理に対応する。再実行安全性はファネルが導出するコマンド ID に依存するので、
   * 中継の再試行で 2 つ目のリビジョンが作られることはない。実行中のターンがあっても拒否しない:
   * ツール呼び出し側（tool arm）では、ターンはまさにこれらのコミットを待っている。
   *
   * 【補足】kind ごとの意味:
   *   - dispatch_started: 子の実行がランタイムへ投入された
   *   - attach: 子セッション ID が確定した
   *   - commit_result: 子が正常完了し結果を返した
   *   - accept / mark_accepted: 結果（バックグラウンド子の通知）を親が受け取った
   *   - fail: 作成失敗・子の失敗・クォータ超過
   *   - cancel: 停止要求
   *   - recovery_blocked: ハーネス世代喪失で結果不明（#14387）
   *   - close_scope: スコープ終了によるキャンセル清算
   */
  app.post('/session/:id/children/operations', async (req, res) => {
    const session = identity(req, sessions);
    const claimedRestore = res.locals as {
      lifecycleRestoreAuthority?: ManagedSessionLifecycleAuthority;
    };
    // The claimed stamp restores on EVERY exit, including the
    // unavailable/blocked/validation returns that previously ran before
    // any try and leaked the stamp onto the shared client for good.
    // 確保（claim）済みの刻印（stamp）は、すべての出口で元に戻す。以前は try より前で実行されていた
    // 利用不可/ブロック/検証エラーの return も含む（それらは刻印を共有クライアントに永久に残していた）。
    // 【補足】刻印とは、session-open.ts の認可ミドルウェアがライフサイクル（close/delete）の
    // 確保権限をストアクライアントに一時的に設定したもの。res.locals.lifecycleRestoreAuthority に
    // 元の値が入っていれば、外側の finally でそれに戻す。
    try {
      if (!session) return error(res, 404, 'hosted_session_not_found');
      if (!session.childAgents)
        return error(res, 409, 'hosted_children_unavailable');
      if (session.blocked)
        return error(
          res,
          409,
          'hosted_turn_recovery_required',
          hostedTurnBusyReason(session),
        );
      const body = object(req.body);
      const operationId = body?.['operationId'];
      const childRunId = body?.['childRunId'];
      const kind = body?.['kind'];
      if (
        typeof operationId !== 'string' ||
        !HOSTED_UUID.test(operationId) ||
        typeof childRunId !== 'string' ||
        childRunId.length < 1 ||
        childRunId.length > 256
      ) {
        return error(res, 400, 'invalid_child_operation');
      }
      const children = session.childAgents;
      // A claimed cleanup keeps its stamped authority on this route's
      // durable writes and restores the prior stamp on every exit —
      // `try/finally` because a `return` inside any case must close too.
      // 確保済みの後片付けは、このルートの永続書き込みに刻印済みの権限を付けたままにし、
      // すべての出口で以前の刻印に戻す — どの case 内の `return` でも閉じる必要があるので `try/finally`。
      // 【補足】実際の finally は外側の try にあり、この内側の try は catch だけを持つ。
      try {
        switch (kind) {
          case 'dispatch_started': {
            const dispatchId = body?.['dispatchId'];
            const runtimeBindingId = body?.['runtimeBindingId'];
            const generationValue = body?.['generation'];
            if (
              typeof dispatchId !== 'string' ||
              dispatchId.length < 1 ||
              typeof runtimeBindingId !== 'string' ||
              runtimeBindingId.length < 1 ||
              typeof generationValue !== 'string' ||
              !/^[1-9][0-9]{0,18}$/.test(generationValue)
            ) {
              return error(res, 400, 'invalid_child_operation');
            }
            await children.dispatchStarted(childRunId, {
              dispatchId,
              runtime: {
                runtimeBindingId,
                generation: generationValue,
              },
            });
            break;
          }
          case 'attach': {
            const childSessionId = body?.['childSessionId'];
            if (
              typeof childSessionId !== 'string' ||
              !HOSTED_UUID.test(childSessionId)
            ) {
              return error(res, 400, 'invalid_child_operation');
            }
            await children.attach(childRunId, childSessionId);
            break;
          }
          case 'commit_result': {
            const result = body?.['result'];
            const receipt = body?.['receipt'];
            const messageCount = body?.['messageCount'];
            if (
              typeof result !== 'string' ||
              Buffer.byteLength(result, 'utf8') < 1 ||
              receipt === undefined ||
              !(
                messageCount === undefined ||
                (Number.isSafeInteger(messageCount) &&
                  (messageCount as number) >= 0)
              )
            ) {
              return error(res, 400, 'invalid_child_operation');
            }
            await children.settleCompleted(childRunId, {
              result: Buffer.from(result, 'utf8'),
              receipt: Buffer.from(
                typeof receipt === 'string' ? receipt : JSON.stringify(receipt),
                'utf8',
              ),
              ...(messageCount === undefined
                ? {}
                : { messageCount: messageCount as number }),
            });
            break;
          }
          case 'accept': {
            const rawNotification = body?.['notification'];
            if (
              rawNotification !== undefined &&
              rawNotification !== null &&
              typeof rawNotification !== 'object'
            ) {
              return error(res, 400, 'invalid_child_operation');
            }
            const notification = object(rawNotification);
            if (
              notification !== null &&
              notification !== undefined &&
              typeof notification['description'] !== 'string'
            ) {
              return error(res, 400, 'invalid_child_operation');
            }
            await children.accept(
              childRunId,
              notification
                ? {
                    notification: {
                      description: notification['description'] as string,
                    },
                  }
                : {},
            );
            session.monitorWake?.kick();
            break;
          }
          case 'mark_accepted':
            await children.markAccepted(childRunId);
            break;
          case 'fail': {
            const stopReason = body?.['stopReason'];
            const reason = body?.['reason'];
            const started = body?.['started'];
            const childSessionId = body?.['childSessionId'];
            const messageCount = body?.['messageCount'];
            const QUOTA = [
              'count_limit',
              'rate_limit',
              'depth_limit',
              'byte_limit',
              'budget_exhausted',
              'duration_limit',
            ];
            if (
              typeof stopReason !== 'string' ||
              !['creation_failed', 'child_failed', 'quota_exceeded'].includes(
                stopReason,
              ) ||
              typeof started !== 'boolean' ||
              !(
                reason === null ||
                reason === undefined ||
                (typeof reason === 'string' && QUOTA.includes(reason))
              ) ||
              !(
                childSessionId === null ||
                childSessionId === undefined ||
                typeof childSessionId === 'string'
              ) ||
              !(
                messageCount === undefined ||
                (Number.isSafeInteger(messageCount) &&
                  (messageCount as number) >= 0)
              )
            ) {
              return error(res, 400, 'invalid_child_operation');
            }
            await children.settleFailed(childRunId, {
              stopReason: stopReason as
                | 'creation_failed'
                | 'child_failed'
                | 'quota_exceeded',
              reason:
                (reason as
                  | 'count_limit'
                  | 'rate_limit'
                  | 'depth_limit'
                  | 'byte_limit'
                  | 'budget_exhausted'
                  | 'duration_limit') ?? null,
              started,
              ...(typeof childSessionId === 'string' ? { childSessionId } : {}),
              ...(messageCount === undefined
                ? {}
                : { messageCount: messageCount as number }),
            });
            break;
          }
          case 'cancel':
            await children.requestStop(childRunId);
            break;
          case 'recovery_blocked': {
            // #14387: the relay's honest settlement for a child whose
            // Harness generation was lost mid-run — the outcome stays
            // unwitnessed, so the record blocks instead of failing. Only
            // the lost-Runtime reason is admitted.
            // #14387: ハーネスの世代が実行途中で失われた子に対する、中継の正直な清算 — 結果は誰も
            // 見届けていないので、記録は失敗ではなくブロックになる。受け付ける理由はランタイム喪失のみ。
            const reason = body?.['reason'];
            const blockedChildSessionId = body?.['childSessionId'];
            if (
              reason !== 'runtime_lost' ||
              !(
                blockedChildSessionId === null ||
                blockedChildSessionId === undefined ||
                typeof blockedChildSessionId === 'string'
              )
            ) {
              return error(res, 400, 'invalid_child_operation');
            }
            await children.settleRecoveryBlocked(childRunId, {
              reason,
              ...(typeof blockedChildSessionId === 'string'
                ? { childSessionId: blockedChildSessionId }
                : {}),
            });
            // The blocked settlement of a background child is a committed
            // notification — kick the parent like the accept arm does, or
            // an idle Session's scheduler (which exits on an empty next())
            // never delivers it. Fires on a replay too: the kick is the
            // delivery, idempotent by the scheduler's own dedupe.
            // バックグラウンド子のブロック清算はコミット済みの通知である — accept と同様に親を起こす
            // （kick）。さもないと、アイドルなセッションのスケジューラ（next() が空なら終了する）は
            // それを配送しない。再送時にも実行する: kick が配送そのものであり、スケジューラ自身の
            // 重複排除で冪等になる。
            session.monitorWake?.kick();
            break;
          }
          case 'close_scope': {
            const started = body?.['started'];
            const childSessionId = body?.['childSessionId'];
            if (
              typeof started !== 'boolean' ||
              !(
                childSessionId === null ||
                childSessionId === undefined ||
                typeof childSessionId === 'string'
              )
            ) {
              return error(res, 400, 'invalid_child_operation');
            }
            await children.settleCancelled(childRunId, {
              started,
              ...(typeof childSessionId === 'string' ? { childSessionId } : {}),
            });
            break;
          }
          default:
            return error(res, 400, 'invalid_child_operation');
        }
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        // H4d-b: not yet, never a conflict — the relay watches again.
        // H4d-b: 「まだ」であって競合ではない — 中継は再度監視する。
        if (cause instanceof ChildMessagesPendingError) {
          return error(res, 409, 'child_messages_pending', undefined, message);
        }
        if (
          cause instanceof ManagedSessionAppendUnsettledError ||
          cause instanceof ManagedSessionJournalFencedError
        ) {
          writeStderrLineSafe(
            `qwen serve: Hosted child operation ${kind} of session ${req.params['id']} has an unknown store outcome: ${message}`,
          );
          return error(res, 503, 'child_operation_failed', undefined, message);
        }
        if (cause instanceof ManagedSessionConflictError) {
          return error(
            res,
            409,
            'child_operation_conflict',
            undefined,
            message,
          );
        }
        if (cause instanceof ManagedSessionRecordError) {
          return error(res, 409, 'child_operation_record', undefined, message);
        }
        writeStderrLineSafe(
          `qwen serve: Hosted child operation ${kind} of session ${req.params['id']} failed: ${message}`,
        );
        return error(res, 503, 'child_operation_failed', undefined, message);
      }
      res.status(202).json({ operationId, state: 'settled' });
    } finally {
      if (session && 'lifecycleRestoreAuthority' in claimedRestore) {
        session.stores!.setLifecycleAuthority(
          claimedRestore.lifecycleRestoreAuthority,
        );
      }
    }
  });

  /**
   * H4f × H4d-b: a stopped run's child takes no more message work. From
   * now on the wake pump starts none of its message inputs; a message turn
   * in flight is aborted, and its own end settles its input cancelled.
   * The waiting ones settle cancelled once no turn runs, holding the
   * Session as a close does, so neither the pump nor a prompt starts in
   * between. Idempotent: the relay repeats it until the journal shows no
   * message input owed.
   *
   * 日本語
   * H4f × H4d-b: 停止されたランの子は、もうメッセージ作業を受け付けない。以後、ウェイクポンプは
   * そのメッセージ入力を一切開始しない。実行中のメッセージターンは中断され、その終了処理が入力を
   * cancelled として清算する。待機中の入力は、ターンが走っていない時点で cancelled として清算され、
   * その間は close と同様にセッションを確保するので、ポンプもプロンプトも途中で始まらない。
   * 冪等: 中継は、ジャーナルに未処理のメッセージ入力が無くなるまでこれを繰り返す。
   *
   * 【補足】手順:
   *   1. messagesStopped を立てる
   *   2. 実行中ターンがあれば終了（それがメッセージ入力由来なら中断する。後始末はそのターンに任せる）
   *   3. 他の処理中なら何もせず終了（中継が再送する）
   *   4. mcpBusy を確保して、待機中のメッセージ入力を stop_requested で清算
   *   5. まだ残っている（過去のプロセスでクラッシュした）入力は、ポンプを排他確保して後始末する
   */
  const stopSessionMessageTurns = async (
    session: HostedSession,
    sessionId: string,
  ): Promise<void> => {
    session.messagesStopped = true;
    const active = session.active;
    if (active !== undefined) {
      const authority = session.managed.authority;
      if (
        authority
          .eventsInSequenceRange(1, authority.committedSequence)
          .some(
            (event) =>
              event.kind === 'input.accepted' &&
              event.payload['turnId'] === active.promptId &&
              event.payload['source'] === SESSION_MESSAGE_INPUT_SOURCE,
          )
      )
        active.abort.abort();
      return;
    }
    if (session.mcpBusy || session.hooksBusy || session.mcpRecovering) return;
    session.mcpBusy = true;
    try {
      await settlePendingMonitorInputs({
        authority: session.managed.authority,
        sink: session.managed.sink,
        sessionId,
        cwd: session.cwd,
        sources: [SESSION_MESSAGE_INPUT_SOURCE],
        stopReason: 'stop_requested',
      });
    } finally {
      session.mcpBusy = false;
    }
    // What is left owed is a message turn that crashed in an earlier
    // process: its aftermath, which the pump no longer picks for a stopped
    // Session, settles it. A pass that picked it before the stop runs that
    // same aftermath, holding no turn slot while it reads and classifies,
    // so this one waits for the pass (#14538).
    // まだ残っている未処理分は、以前のプロセスでクラッシュしたメッセージターンである: 停止された
    // セッションではポンプがもう選ばないので、その後始末（aftermath）が清算する。停止前にそれを選んだ
    // パスは同じ後始末を、読み取り・分類の間ターンスロットを持たずに実行するので、こちらはそのパスを待つ（#14538）。
    const authority = session.managed.authority;
    const owed = () =>
      pendingSessionInputs(
        authority.eventsInSequenceRange(1, authority.committedSequence),
      ).filter((input) => input.source === SESSION_MESSAGE_INPUT_SOURCE);
    if (owed().length === 0) return;
    await session.monitorWake?.exclusive(async () => {
      // Re-read after the wait. A pass that left the Session blocked owns
      // the crash: its blocked cycle retries the aftermath and lifts the
      // block, which this consume would leave in place. A prompt or a
      // lifecycle claim admitted meanwhile keeps the Session to itself.
      // The relay repeats the stop either way.
      // 待機後に読み直す。セッションをブロックのまま残したパスがクラッシュの所有者である: その
      // ブロックサイクルが後始末を再試行してブロックを解除するが、ここで消費するとブロックが残ってしまう。
      // 待機中に受理されたプロンプトやライフサイクルの確保は、セッションを専有し続ける。
      // いずれにせよ中継は停止を繰り返す。
      if (
        session.blocked ||
        session.active !== undefined ||
        session.mcpBusy ||
        session.hooksBusy ||
        session.mcpRecovering ||
        session.mcpClosing
      )
        return;
      for (const input of owed()) await session.wakeAftermath?.(input.turnId);
    }, HOSTED_WAKE_PASS_WAIT_MS);
  };

  // One message verb onto the Session's journal, for the route below.
  // 下のルート用に、メッセージ操作 1 つをセッションのジャーナルへ反映する。
  // 【補足】kind: stop（ラン停止）/ handover（相手セッションへ引き渡し）/ accepted（相手が入力として受理）/
  // consumed・cancelled・rejected・unknown（最終状態）/ consume（accepted のまま残った受信記録の照合。
  // 読んだターンが completed なら consumed にする）/ receive（受信側で入力として取り込む）。
  const runMessageOperation = async (
    req: Request,
    res: Response,
    session: HostedSession,
    messages: HostedSessionMessageSession,
  ): Promise<void> => {
    const body = object(req.body);
    const operationId = body?.['operationId'];
    const messageId = body?.['messageId'];
    const kind = body?.['kind'];
    if (typeof operationId !== 'string' || !HOSTED_UUID.test(operationId)) {
      return error(res, 400, 'invalid_message_operation');
    }
    if (kind === 'stop') {
      // H4f: the Session's run is stopped, and its message turns stop with
      // it (H4d-b decision 8 counts them as its work).
      // H4f: セッションのランが停止され、そのメッセージターンも一緒に止まる
      // （H4d-b の決定 8 はそれらをランの作業として数える）。
      try {
        await stopSessionMessageTurns(session, req.params['id']);
      } catch (cause) {
        writeStderrLineSafe(
          `qwen serve: Hosted message turns of session ${req.params['id']} could not be stopped: ${String(cause)}`,
        );
        return error(
          res,
          503,
          'session_message_failed',
          undefined,
          String(cause),
        );
      }
      res.status(202).json({ operationId, state: 'settled' });
      return;
    }
    if (
      typeof messageId !== 'string' ||
      messageId.length < 1 ||
      messageId.length > 320
    ) {
      return error(res, 400, 'invalid_message_operation');
    }
    let inputId: string | undefined;
    try {
      switch (kind) {
        case 'handover': {
          const targetSessionId = body?.['targetSessionId'];
          if (
            typeof targetSessionId !== 'string' ||
            !HOSTED_UUID.test(targetSessionId)
          ) {
            return error(res, 400, 'invalid_message_operation');
          }
          await messages.handover(messageId, targetSessionId);
          break;
        }
        case 'accepted': {
          const accepted = body?.['inputId'];
          if (typeof accepted !== 'string' || accepted.length < 1) {
            return error(res, 400, 'invalid_message_operation');
          }
          await messages.accepted(messageId, accepted);
          break;
        }
        case 'consumed':
        case 'cancelled':
        case 'rejected':
        case 'unknown':
          await messages.settle(messageId, kind);
          break;
        case 'consume':
          await messages.consume(messageId);
          break;
        case 'receive': {
          const route = body?.['route'];
          const childRunId = body?.['childRunId'];
          const senderSessionId = body?.['senderSessionId'];
          const content = body?.['contentBase64'];
          const contentDigest = body?.['contentDigest'];
          if (
            (route !== 'to_child' && route !== 'to_parent') ||
            typeof childRunId !== 'string' ||
            childRunId.length < 1 ||
            childRunId.length > 256 ||
            typeof senderSessionId !== 'string' ||
            !HOSTED_UUID.test(senderSessionId) ||
            typeof content !== 'string' ||
            content.length < 1 ||
            // The base64 of at most the 64 KiB content bound.
            // 最大 64 KiB の内容上限を base64 化した長さ（3 バイト → 4 文字）。
            content.length >
              Math.ceil(MANAGED_SESSION_MESSAGE_LIMITS.maxContentBytes / 3) *
                4 ||
            typeof contentDigest !== 'string' ||
            !/^[0-9a-f]{64}$/.test(contentDigest)
          ) {
            return error(res, 400, 'invalid_message_operation');
          }
          inputId = await messages.receive({
            messageId,
            route,
            childRunId,
            senderSessionId,
            content: Buffer.from(content, 'base64'),
            contentDigest,
          });
          session.monitorWake?.kick();
          break;
        }
        default:
          return error(res, 400, 'invalid_message_operation');
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (cause instanceof SessionMessageNotReadyError) {
        return error(res, 409, 'session_message_not_ready', undefined, message);
      }
      // A store that faltered or stopped writing is not the target's
      // verdict on the message: the relay retries it, never rejects.
      // ストアがつまずいた・書き込みを止めたことは、受信側がメッセージに下した判定ではない:
      // 中継はそれを再試行し、決して rejected にはしない。
      if (
        cause instanceof ManagedSessionStoreHttpError ||
        cause instanceof ManagedSessionStoreTransportError ||
        cause instanceof ManagedSessionWritesStoppedError ||
        cause instanceof ManagedSessionAppendUnsettledError ||
        cause instanceof ManagedSessionJournalFencedError
      ) {
        writeStderrLineSafe(
          `qwen serve: Hosted message operation ${kind} of session ${req.params['id']} failed in its store: ${message}`,
        );
        return error(res, 503, 'session_message_failed', undefined, message);
      }
      if (cause instanceof ManagedSessionConflictError) {
        return error(res, 409, 'session_message_conflict', undefined, message);
      }
      if (cause instanceof ManagedSessionRecordError) {
        return error(res, 409, 'session_message_record', undefined, message);
      }
      writeStderrLineSafe(
        `qwen serve: Hosted message operation ${kind} of session ${req.params['id']} failed: ${message}`,
      );
      return error(res, 503, 'session_message_failed', undefined, message);
    }
    res.status(202).json({
      operationId,
      state: 'settled',
      ...(inputId === undefined ? {} : { inputId }),
    });
  };

  // One command verb onto the Session's journal, for the route below.
  // Same replay rules as the message verbs; `execute` additionally answers
  // with the reply document so the relay can copy it back to the member.
  // 下のルート用に、コマンド操作 1 つをセッションのジャーナルへ反映する。再送のルールはメッセージ操作と
  // 同じ。`execute` は加えて返信ドキュメントも返し、中継がそれをメンバーへ書き戻せるようにする。
  // 【補足】execute はチームのメンバー（子）からリード（親）へのコマンド（board_read / board_write /
  // member_message / plan_submit）を実行する。引数は base64 の JSON で、SHA-256 digest の一致を
  // 確認してから JSON オブジェクトとしてパースする（改ざん・取り違えの検出）。
  const runCommandOperation = async (
    req: Request,
    res: Response,
    session: HostedSession,
    commands: HostedSessionCommandSession,
  ): Promise<void> => {
    const body = object(req.body);
    const operationId = body?.['operationId'];
    const commandId = body?.['commandId'];
    const kind = body?.['kind'];
    if (typeof operationId !== 'string' || !HOSTED_UUID.test(operationId)) {
      return error(res, 400, 'invalid_command_operation');
    }
    if (
      typeof commandId !== 'string' ||
      commandId.length < 1 ||
      commandId.length > 320
    ) {
      return error(res, 400, 'invalid_command_operation');
    }
    let reply: SessionCommandReply | undefined;
    try {
      switch (kind) {
        case 'handover': {
          const targetSessionId = body?.['targetSessionId'];
          if (
            typeof targetSessionId !== 'string' ||
            !HOSTED_UUID.test(targetSessionId)
          ) {
            return error(res, 400, 'invalid_command_operation');
          }
          await commands.handover(commandId, targetSessionId);
          break;
        }
        case 'answered': {
          try {
            await commands.answered(
              commandId,
              parseSessionCommandReply(body?.['reply']),
            );
          } catch (cause) {
            // A store-side append outcome is not the request's shape: let it
            // reach the outer catch, which answers the retryable 503.
            // ストア側の追記結果はリクエストの形の問題ではない: 外側の catch に渡し、
            // 再試行可能な 503 を返させる。
            // 【補足】純粋なレコード検証エラー（返信の形が不正）だけを 400 にする。
            if (
              cause instanceof ManagedSessionRecordError &&
              !(cause instanceof ManagedSessionConflictError) &&
              !(cause instanceof ManagedSessionStoreHttpError) &&
              !(cause instanceof ManagedSessionStoreTransportError) &&
              !(cause instanceof ManagedSessionWritesStoppedError) &&
              !(cause instanceof ManagedSessionAppendUnsettledError) &&
              !(cause instanceof ManagedSessionJournalFencedError)
            ) {
              return error(res, 400, 'invalid_command_operation');
            }
            throw cause;
          }
          break;
        }
        case 'cancelled':
        case 'rejected':
        case 'unknown':
          await commands.settle(commandId, kind);
          break;
        case 'execute': {
          const commandKind = body?.['commandKind'];
          const route = body?.['route'];
          const childRunId = body?.['childRunId'];
          const senderSessionId = body?.['senderSessionId'];
          const argsBase64 = body?.['argsBase64'];
          const argsDigest = body?.['argsDigest'];
          if (
            (commandKind !== 'board_read' &&
              commandKind !== 'board_write' &&
              commandKind !== 'member_message' &&
              commandKind !== 'plan_submit') ||
            route !== 'to_parent' ||
            typeof childRunId !== 'string' ||
            childRunId.length < 1 ||
            childRunId.length > 256 ||
            typeof senderSessionId !== 'string' ||
            !HOSTED_UUID.test(senderSessionId) ||
            typeof argsBase64 !== 'string' ||
            argsBase64.length < 1 ||
            // The base64 of at most the 64 KiB arguments bound.
            // 最大 64 KiB の引数上限を base64 化した長さ。
            argsBase64.length >
              Math.ceil(MANAGED_SESSION_COMMAND_LIMITS.maxArgsBytes / 3) * 4 ||
            typeof argsDigest !== 'string' ||
            !/^[0-9a-f]{64}$/.test(argsDigest)
          ) {
            return error(res, 400, 'invalid_command_operation');
          }
          const argsBytes = Buffer.from(argsBase64, 'base64');
          if (
            createHash('sha256').update(argsBytes).digest('hex') !== argsDigest
          ) {
            return error(
              res,
              409,
              'session_command_refused',
              undefined,
              `Session command ${commandId} names a digest that does not match its arguments.`,
            );
          }
          let args: Record<string, unknown>;
          try {
            const parsed: unknown = JSON.parse(argsBytes.toString('utf8'));
            if (
              typeof parsed !== 'object' ||
              parsed === null ||
              Array.isArray(parsed)
            ) {
              throw new Error('not an object');
            }
            args = parsed as Record<string, unknown>;
          } catch {
            return error(
              res,
              409,
              'session_command_refused',
              undefined,
              `Session command ${commandId} carries arguments that are not a JSON object.`,
            );
          }
          if (session.teams === undefined) {
            return error(res, 409, 'hosted_commands_unavailable');
          }
          reply = await commands.execute(session.teams, {
            commandId,
            kind: commandKind as SessionCommandKind,
            childRunId,
            senderSessionId,
            args,
          });
          break;
        }
        default:
          return error(res, 400, 'invalid_command_operation');
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      // A command whose sender has not attached yet waits for the
      // control plane's attach commit: the relay defers it untouched,
      // never toward `rejected` and never spending an attempt.
      // 送信者がまだアタッチしていないコマンドは、コントロールプレーンの attach コミットを待つ:
      // 中継はそれを手を付けずに先送りし、`rejected` に進めることも試行回数を消費することもない。
      if (cause instanceof SessionCommandBlockedError) {
        return error(res, 409, 'session_command_blocked', undefined, message);
      }
      // The lead cannot accept the command at all: the relay walks this
      // entry into `rejected`, never re-executing it.
      // リードがそのコマンドをそもそも受け付けられない: 中継はこのエントリを `rejected` に進め、
      // 再実行は決してしない。
      if (cause instanceof SessionCommandRefusalError) {
        return error(res, 409, 'session_command_refused', undefined, message);
      }
      if (
        cause instanceof ManagedSessionStoreHttpError ||
        cause instanceof ManagedSessionStoreTransportError ||
        cause instanceof ManagedSessionWritesStoppedError ||
        cause instanceof ManagedSessionAppendUnsettledError ||
        cause instanceof ManagedSessionJournalFencedError
      ) {
        writeStderrLineSafe(
          `qwen serve: Hosted command operation ${kind} of session ${req.params['id']} failed in its store: ${message}`,
        );
        return error(res, 503, 'session_command_failed', undefined, message);
      }
      if (cause instanceof ManagedSessionConflictError) {
        return error(res, 409, 'session_command_conflict', undefined, message);
      }
      if (cause instanceof ManagedSessionRecordError) {
        return error(res, 409, 'session_command_record', undefined, message);
      }
      writeStderrLineSafe(
        `qwen serve: Hosted command operation ${kind} of session ${req.params['id']} failed: ${message}`,
      );
      return error(res, 503, 'session_command_failed', undefined, message);
    }
    res.status(202).json({
      operationId,
      state: 'settled',
      ...(reply === undefined ? {} : { reply }),
    });
  };

  /**
   * H4d-b: the control plane's message relay onto this Session's journal.
   * A sender's outbox entry moves through its handover, its acceptance and
   * its last step; a target commits the receipt together with the input
   * and wake that carry the message. Every verb is replay-safe by the
   * funnel's derived command ids, so a redriven relay request never mints
   * a second input. A turn in flight is not a refusal: the input queues
   * behind it in the journal. The child result relay's `stop` (H4f) is
   * idempotent rather than replayed: it settles only what is still waiting.
   *
   * H4e-b3: the same route carries the command relay's verbs when the body
   * names a `commandId` — `handover`, `execute`, `answered` and the three
   * endings — on the Session's command funnel instead.
   *
   * 日本語
   * H4d-b: コントロールプレーンのメッセージ中継を、このセッションのジャーナルへ反映する。
   * 送信者の送信箱（outbox）のエントリは、引き渡し（handover）、受理、最終段階を順に進む。
   * 受信側は、受領と、メッセージを運ぶ入力およびウェイクを一緒にコミットする。どの操作もファネルが
   * 導出するコマンド ID により再実行安全なので、中継の要求が再送されても 2 つ目の入力は作られない。
   * 実行中のターンがあっても拒否しない: 入力はジャーナル上でその後ろに並ぶ。子の結果中継の `stop`
   * （H4f）は再送（replay）ではなく冪等: まだ待機中のものだけを清算する。
   *
   * H4e-b3: ボディが `commandId` を持つ場合、同じルートでコマンド中継の操作 — `handover`、
   * `execute`、`answered` と 3 つの終了状態 — を、代わりにセッションのコマンドファネル上で扱う。
   */
  app.post('/session/:id/messages/operations', async (req, res) => {
    const session = identity(req, sessions);
    if (!session) return error(res, 404, 'hosted_session_not_found');
    const commanding = typeof object(req.body)?.['commandId'] === 'string';
    let operation: Promise<void>;
    if (commanding) {
      if (session.commands === undefined) {
        return error(res, 409, 'hosted_commands_unavailable');
      }
      if (session.blocked)
        return error(
          res,
          409,
          'hosted_turn_recovery_required',
          hostedTurnBusyReason(session),
        );
      if (session.mcpClosing) return error(res, 409, 'hosted_session_closing');
      operation = runCommandOperation(req, res, session, session.commands);
    } else {
      if (session.messages === undefined) {
        return error(res, 409, 'hosted_messages_unavailable');
      }
      if (session.blocked)
        return error(
          res,
          409,
          'hosted_turn_recovery_required',
          hostedTurnBusyReason(session),
        );
      if (session.mcpClosing) return error(res, 409, 'hosted_session_closing');
      operation = runMessageOperation(req, res, session, session.messages);
    }
    // The close waits out an operation that passed the check above, so a
    // receipt never lands after its pass over the pending inputs.
    // close は、上のチェックを通過した操作の完了を待つ。これにより、受領が close による
    // 未処理入力の走査より後に着地することはない。
    // 【補足】session.messageOperations は、close 側（ライフサイクル処理）が await する Promise の集合。
    // catch で握りつぶした settled を入れるのは、待つ側で reject による例外を起こさないため。
    const settled = operation.catch(() => undefined);
    const operations = (session.messageOperations ??= new Set());
    operations.add(settled);
    try {
      await operation;
    } finally {
      operations.delete(settled);
    }
  });

  /**
   * H5b/H5c: the control plane's channel operations onto this Session's
   * journal. Each verb maps to one funnel act; replay-safety rides the
   * funnel's derived command ids, so a redriven adapter request never mints
   * a second input, revision or chain. A turn in flight is not a refusal:
   * an input queues behind it in the journal.
   *
   * 日本語
   * H5b/H5c: コントロールプレーンのチャネル操作を、このセッションのジャーナルへ反映する。各操作は
   * 1 つのファネル処理に対応する。再実行安全性はファネルが導出するコマンド ID に依存するので、
   * アダプター要求が再送されても 2 つ目の入力・リビジョン・チェーンは作られない。実行中のターンが
   * あっても拒否しない: 入力はジャーナル上でその後ろに並ぶ。
   *
   * 【補足】kind ごとの意味:
   *   - submit_input: チャネルからの受信メッセージを入力として投入
   *   - submit_pr_event_input: PR 監視イベントを入力として投入（チャネルセッションでなくてよい）
   *   - claim_delivery: 送信すべき返信配送を確保し、返信内容とセグメントを受け取る
   *   - segment_receipt: 各セグメントがプラットフォームに受理されたことを記録
   *   - settle_delivery: 配送を unknown/rejected で確定（reconcile 用の特別な operationId も許す）
   *   - cancel_delivery / resend_delivery: 配送の取消 / 再送（重複の可能性あり）
   */
  app.post('/session/:id/channels/operations', async (req, res) => {
    const session = identity(req, sessions);
    if (!session) return error(res, 404, 'hosted_session_not_found');
    if (session.mcpClosing) return error(res, 409, 'hosted_session_closing');
    const body = object(req.body);
    const operationId = body?.['operationId'];
    const kind = body?.['kind'];
    // A PR-watch injection targets the bound Session, which need not be a
    // channel Session; every other channel operation requires the funnel.
    // PR 監視の注入は束縛先のセッションを対象とし、それはチャネルセッションでなくてよい。
    // それ以外のチャネル操作はすべてファネルを必要とする。
    if (!session.channels && kind !== 'submit_pr_event_input')
      return error(res, 409, 'hosted_channels_unavailable');
    // 【補足】調停（reconcile）用の settle_delivery は UUID ではなく
    // 'channel-reconcile:<sha256 hex>' 形式の operationId を使うので、別途許可する。
    const reconciliation =
      typeof operationId === 'string' &&
      kind === 'settle_delivery' &&
      body?.['outcome'] === 'unknown' &&
      /^channel-reconcile:[0-9a-f]{64}$/.test(operationId);
    if (
      typeof operationId !== 'string' ||
      (!HOSTED_UUID.test(operationId) && !reconciliation)
    ) {
      return error(res, 400, 'invalid_channel_operation');
    }
    // Non-null for every kind except submit_pr_event_input (guarded above);
    // that case commits through session.managed and never reads this funnel.
    // submit_pr_event_input 以外のすべての kind で非 null（上でガード済み）。その case は
    // session.managed 経由でコミットし、このファネルを読まない。
    // 【補足】末尾の `!` は非 null アサーション。コンパイラに「null/undefined ではない」と伝えるだけで実行時チェックは無い。
    const channels = session.channels!;
    const summary = (delivery: ChannelDelivery) => ({
      deliveryId: delivery.deliveryId,
      routeId: delivery.routeId,
      routeRevision: delivery.routeRevision,
      sourceTurnId: delivery.sourceTurnId,
      state: delivery.run.delivery?.state ?? null,
      cancelRequested: delivery.cancelRequested,
      segments: delivery.segments.map((segment) => ({
        ordinal: segment.ordinal,
        segmentId: segment.segmentId,
        providerMessageId: segment.receipt?.providerMessageId ?? null,
      })),
    });
    const deliveryId = body?.['deliveryId'];
    const needsDelivery =
      kind !== 'submit_input' && kind !== 'submit_pr_event_input';
    if (
      needsDelivery &&
      (typeof deliveryId !== 'string' ||
        deliveryId.length < 1 ||
        deliveryId.length > 512)
    ) {
      return error(res, 400, 'invalid_channel_operation');
    }
    let result: Record<string, unknown>;
    try {
      switch (kind) {
        case 'submit_input': {
          const parsed = parseChannelSubmitInput(body);
          if (parsed === undefined)
            return error(res, 400, 'invalid_channel_operation');
          result = { ...(await channels.submitInput(parsed)) };
          break;
        }
        case 'submit_pr_event_input': {
          const parsed = parsePrWatchSubmitInput(body);
          if (parsed === undefined)
            return error(res, 400, 'invalid_channel_operation');
          // A pr_event input is driven into a turn only by the in-process
          // wake pump. A Session without one (e.g. the external-files
          // profile, which installs neither automations nor channels) would
          // acknowledge the input and never run it, while the adapter records
          // the transition as fired. Refuse so the adapter sees an actionable
          // failure instead of a false 202.
          //
          // A resident opened for recovery cleanup is the one absence that is
          // not permanent: it registers before its funnel and pump exist, and
          // the next full load replaces it with one that has both. The
          // permanent 409 below retires the binding, so that window answers a
          // retryable 503 instead.
          //
          // 日本語
          // pr_event 入力をターンへ進めるのはプロセス内のウェイクポンプだけである。ポンプを持たない
          // セッション（例: オートメーションもチャネルも導入しない external-files プロファイル）は、
          // 入力を受領したと答えるのに決して実行しない一方、アダプターは遷移を「発火済み」と記録してしまう。
          // 偽の 202 ではなく対処可能な失敗をアダプターに見せるため、拒否する。
          //
          // リカバリーの後片付け用に開かれた常駐セッションだけは、不在が恒久的ではない: ファネルと
          // ポンプができる前に登録され、次の完全ロードで両方を持つものに置き換えられる。下の恒久的な
          // 409 は束縛（binding）を退役させてしまうので、その期間は再試行可能な 503 を返す。
          if (!session.monitorWake)
            return session.recoveryCleanupOnly
              ? error(res, 503, 'pr_event_wake_pending')
              : error(res, 409, 'pr_event_wake_unavailable');
          result = {
            ...(await submitPrEventInput(
              session.managed,
              session.managed.authority.sessionHeader.sessionKey,
              parsed,
            )),
          };
          break;
        }
        case 'claim_delivery': {
          const claimed = await channels.claim(deliveryId as string);
          result = {
            delivery: summary(claimed.delivery),
            reply: claimed.reply,
            segments: claimed.segments,
          };
          break;
        }
        case 'segment_receipt': {
          const ordinal = body?.['ordinal'];
          const providerMessageId = body?.['providerMessageId'];
          const acceptedAt = body?.['acceptedAt'];
          if (
            !Number.isSafeInteger(ordinal) ||
            (ordinal as number) < 0 ||
            typeof providerMessageId !== 'string' ||
            providerMessageId.length < 1 ||
            providerMessageId.length > 512 ||
            !Number.isSafeInteger(acceptedAt) ||
            (acceptedAt as number) < 0
          ) {
            return error(res, 400, 'invalid_channel_operation');
          }
          result = {
            delivery: summary(
              await channels.receipt(deliveryId as string, ordinal as number, {
                providerMessageId,
                acceptedAt: acceptedAt as number,
                proofRef: null,
              }),
            ),
          };
          break;
        }
        case 'settle_delivery': {
          const outcome = body?.['outcome'];
          if (outcome !== 'unknown' && outcome !== 'rejected') {
            return error(res, 400, 'invalid_channel_operation');
          }
          result = {
            delivery: summary(
              await channels.settle(
                deliveryId as string,
                outcome,
                reconciliation ? operationId : undefined,
              ),
            ),
          };
          break;
        }
        case 'cancel_delivery':
          result = {
            delivery: summary(await channels.cancel(deliveryId as string)),
          };
          break;
        case 'resend_delivery':
          result = {
            delivery: summary(await channels.resend(deliveryId as string)),
            possibleDuplicate: true,
          };
          break;
        default:
          return error(res, 400, 'invalid_channel_operation');
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (cause instanceof ChannelGenerationStaleError)
        return error(res, 409, 'channel_generation_stale', undefined, message);
      if (message.includes('is not enabled for submission'))
        return error(res, 409, 'channel_adapter_disabled', undefined, message);
      // A record-validation refusal is a deterministic 400; the durable
      // store's own transient fault classes must not masquerade as one —
      // they fall through to the retryable 503 underneath (F10).
      // レコード検証による拒否は決定的な 400 である。永続ストア自身の一時的な障害クラスがそれに
      // なりすましてはならない — それらは下の再試行可能な 503 へ落ちる（F10）。
      // 【補足】ここより下ではメッセージ文字列の部分一致で競合（409）を判定している。チャネル側の
      // エラーが専用の型を持たないためと思われる【推測】。
      if (
        cause instanceof ManagedSessionRecordError &&
        !(cause instanceof ManagedSessionConflictError) &&
        !(cause instanceof ManagedSessionStoreHttpError) &&
        !(cause instanceof ManagedSessionStoreTransportError) &&
        !(
          cause instanceof ManagedSessionAppendUnsettledError ||
          cause instanceof ManagedSessionJournalFencedError
        )
      )
        return error(res, 400, 'invalid_channel_operation', undefined, message);
      if (
        message.includes('cannot follow') ||
        message.includes('cannot be') ||
        message.includes('already') ||
        message.includes('has no ') ||
        message.includes('must bind')
      ) {
        return error(
          res,
          409,
          'channel_operation_conflict',
          undefined,
          message,
        );
      }
      writeStderrLineSafe(
        `qwen serve: Hosted channel operation ${String(kind)} of session ${req.params['id']} failed: ${message}`,
      );
      return error(res, 503, 'channel_operation_failed', undefined, message);
    }
    // 【補足】新しい入力や配送状態の変化をウェイクポンプに処理させるため起こす。
    session.monitorWake?.kick();
    res.status(202).json({ operationId, state: 'settled', ...result });
  });
}
