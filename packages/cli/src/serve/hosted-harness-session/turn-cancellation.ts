/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-harness プロファイル（`qwen serve` をマネージドランタイムの実行ノードとして
// 動かすモード）で、ターン（Turn）の「キャンセル」と「終端（terminal）レコードの後始末」を担当する。
//   - registerHostedCancellationRoutes(): HTTP ルート `POST /session/:id/cancel` と
//     `POST /session/:id/actions/:requestId/resolve`（承認待ちの回答）を登録する。
//     packages/cli/src/serve/hosted-harness-session.ts から呼ばれる。
//   - settleCancelledHarnessTurn() / parkNeedsNoRuntimeSettlement() / settleProjectablePromptId() /
//     runSettleProjection(): 持ち主（実行プロセス）がいなくなって「駐車（park）」されたターンを、
//     セッション再ロード時に安全にキャンセル済み/完了済みとして閉じる。主に session-open.ts と turn.ts から呼ばれる。
//   - settleCancelledHookTurn(): Hook 評価中にキャンセルされたターンを、ジャーナル（イベントログ）から
//     「コールバックが実行されていない」と証明できた場合に限り cancelled 終端で閉じる。
// 全体を通じた設計方針は「証明できないことは終端として主張しない（fail-closed）」で、
// 証明できなければ false/null を返して呼び出し側に再試行可能な拒否を返させる。
import type { Part } from '@google/genai';
import { convertToFunctionErrorResponse } from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { HTTP_MANAGED_SESSION_STORE_CONTRACT } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  harnessCheckpointIsAgentWait,
  harnessCheckpointIsCommandWait,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import {
  type HookExecution,
  parseHookExecution,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-record.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import type {
  ManagedSessionDurableRef,
  ManagedSessionEvent,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { Application } from 'express';
import { createHash } from 'node:crypto';
import {
  sanitizeDaemonLogLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';
import {
  canSettleHostedFileHistory,
  HOSTED_UUID,
  type HostedFileHistoryRecord,
  readHostedFileHistory,
} from '../hosted-file-history.js';
import { hostedHookOccurrenceId } from '../hosted-hook-session.js';
import { wakeHasPriorAttempt } from '../hosted-monitor-wake.js';
import { answerCommittedTurnCalls } from '../hosted-runtime-recovery.js';
import { resolveHostedAction } from '../hosted-tool-approval.js';
import { hasHostedCleanupDebt } from '../hosted-turn-cleanup.js';
import {
  HostedWorkspaceBroker,
  type HostedWorkspaceBrokerOptions,
} from '../hosted-workspace-broker.js';
import { hostedRuntimeSessionId } from '../hosted-workspace-tool-turn.js';
import { stopPublicChildSource } from './interaction-routes.js';
import { noteSessionActivity } from './lifecycle-routes.js';
import {
  blockRecovery,
  liftRecoveryBlock,
  retryHostedCleanup,
} from './runtime-ownership.js';
import {
  error,
  identity,
  namedStoreFailure,
  object,
  record,
} from './session-http.js';
import type { HostedSession } from './session-state.js';
import { isWakeOwnedInput, unsettledInputs } from './wake-recovery.js';

/**
 * A Hook record the Runtime's own reconcile proved never ran its callback:
 * either the record shows the dispatch never started, or the receipt carries
 * the Runtime's `notStarted` marker, stamped only where the callback
 * provably never ran — the republish of a definitively-ended evaluation (the
 * abandoned arm reconciles to a cancelled record, the over-budget arm to a
 * settled record carrying the timeout outcome) and the pre-dispatch aborts.
 * A measured duration cannot stand in for the marker: it is millisecond wall
 * clock, so a callback dispatched and cancelled or timed out inside its own
 * starting millisecond publishes a receipt byte-identical to a republish,
 * and that receipt must keep certifying real work, not a fence.
 *
 * 日本語
 * Runtime 自身の調停（reconcile）によって「コールバックが一度も実行されなかった」と証明された Hook レコード
 * （＝フェンス）かどうかを判定する。該当するのは、レコード上ディスパッチが開始されていない場合か、
 * 受領（receipt）に Runtime の `notStarted` マーカーが付いている場合。このマーカーはコールバックが
 * 確実に実行されなかった箇所でのみ付与される — すなわち、決着済み評価の再公開（放棄された側は
 * cancelled レコードに、予算超過側はタイムアウト結果を持つ settled レコードに調停される）と、
 * ディスパッチ前の中断である。計測された所要時間（duration）はマーカーの代わりにならない。
 * それはミリ秒単位の壁時計なので、ディスパッチされてから開始と同じミリ秒内にキャンセル/タイムアウトした
 * コールバックは、再公開とバイト単位で同一の受領を出してしまう。その受領は「フェンス」ではなく
 * 「実際に行われた作業」を証明するものとして扱い続けなければならない。
 *
 * 【補足】true のとき、呼び出し側（recoverCancelledPreToolHook / settleCancelledHookTurn）は
 * 「Hook は実行されていない → ターンを cancelled として閉じても副作用の取りこぼしは無い」と判断できる。
 */
async function isSettledHookFence(
  session: HostedSession,
  execution: HookExecution,
): Promise<boolean> {
  if (
    execution.run.state === 'cancelled' &&
    execution.run.execution === 'not_started_proven'
  )
    return true;
  if (execution.resultRef === null || execution.run.execution !== 'settled')
    return false;
  // A result that cannot be read or parsed is no fence: treat it as real
  // work, or one corrupt historical record would fail every recovery pass.
  // 読めない/パースできない結果はフェンスではない。実際の作業として扱う。
  // そうしないと、壊れた過去レコード 1 件のせいで毎回のリカバリーパスが失敗してしまう。
  try {
    const result = object(
      JSON.parse(
        (await session.managed.resources.read(execution.resultRef)).toString(),
      ),
    );
    return result?.['notStarted'] === true;
  } catch {
    return false;
  }
}

// An input that cannot be read or parsed proves nothing about its record:
// skip it — one corrupt resource must not reject the whole pass, and a
// skipped record never counts as a fence, so the fail-closed direction is
// unchanged.
//
// 日本語
// 読めない/パースできない入力は、そのレコードについて何も証明しない。スキップする —
// 壊れたリソース 1 件でパス全体を拒否してはならないし、スキップしたレコードはフェンスとして
// 数えられないので、安全側に倒す（fail-closed）方向は変わらない。
// 【補足】戻り値 null は「判定材料なし」。呼び出し側は `input?.[...]` のオプショナルチェーンで
// 自然に不一致扱いになる。
async function readHookInput(
  session: HostedSession,
  ref: ManagedSessionDurableRef,
): Promise<Record<string, unknown> | null> {
  try {
    return object(
      JSON.parse((await session.managed.resources.read(ref)).toString()),
    );
  } catch {
    return null;
  }
}

// 【補足】モデル出力（tool call を含む assistant メッセージ）が確定した後、PreToolUse Hook の段階で
// キャンセルされたターンを復旧する。成功すると、未応答のツール呼び出しそれぞれに
// 「実行前にキャンセルされた」というエラー応答（functionResponse）を tool_result として書き込み true を返す。
// 手順:
//   1. ターン内イベントにツールの intent/receipt や承認待ちがあれば対象外（ツールが動いた可能性がある）。
//   2. モデル試行（model.attempt）がすべて output_committed か abandoned で、少なくとも 1 つ committed であること。
//   3. ハーネス認可（checkpoint）が before_model / model_output_committed でツール項目なし、
//      ファイル履歴に保留中のターン/Undo が無いこと。
//   4. 投影（project）したトランスクリプトが「assistant 1 件 + tool_result のみ」で、tool call の id が一意なこと。
//   5. 該当 tool call の PreToolUse Hook レコードが「未実行と証明済み」のフェンスであること。
//   6. 未応答の call にエラー応答を作り、インラインリソース上限（maxInlineResourceBytes）を超えないよう
//      複数レコードに分割して書き込む。
// 呼び出し元: 同ファイルの settleCancelledHookTurn()。
async function recoverCancelledPreToolHook(
  session: HostedSession,
  promptId: string,
  events: readonly ManagedSessionEvent[],
  signal?: AbortSignal,
): Promise<boolean> {
  const { authority, sink } = session.managed;
  const attempts = new Map<string, unknown>();
  for (const event of events) {
    if (event.kind === 'model.attempt')
      attempts.set(
        event.payload['attemptId'] as string,
        event.payload['state'],
      );
    if (
      event.kind === 'tool.intent' ||
      event.kind === 'tool.receipt' ||
      (event.kind === 'action.changed' &&
        authority.action(event.payload['requestId'] as string)?.state ===
          'requested')
    )
      return false;
  }
  if (
    ![...attempts.values()].includes('output_committed') ||
    [...attempts.values()].some(
      (state) => state !== 'output_committed' && state !== 'abandoned',
    )
  )
    return false;
  const authorization = await authority.harnessRunAuthorization();
  if (
    authorization.status !== 'runnable' ||
    !['before_model', 'model_output_committed'].includes(
      authorization.checkpoint.continuation.phase,
    ) ||
    authorization.checkpoint.tools?.items.length
  )
    return false;
  const history = await readHostedFileHistory(session.managed);
  if (history?.pendingTurn || history?.pendingUndo) return false;
  const current = (await sink.project()).filter(
    (item) => item.daemonPromptId === promptId && item.type !== 'user',
  );
  const [assistant, ...tail] = current;
  if (
    assistant?.type !== 'assistant' ||
    tail.some((item) => item.type !== 'tool_result')
  )
    return false;
  const calls = (assistant.message?.parts ?? []).flatMap((part) =>
    part.functionCall ? [part.functionCall] : [],
  );
  if (
    !calls.length ||
    calls.some((call) => !call.id || !call.name) ||
    new Set(calls.map((call) => call.id)).size !== calls.length
  )
    return false;
  const responded = new Set<string>();
  for (const item of tail) {
    for (const part of item.message?.parts ?? []) {
      const response = part.functionResponse;
      if (
        !response?.id ||
        responded.has(response.id) ||
        !calls.some(
          (call) => call.id === response.id && call.name === response.name,
        )
      )
        return false;
      responded.add(response.id);
    }
  }
  // The occurrence match below is pure arithmetic and decides whether a
  // record can matter at all, so run it before any durable read — otherwise
  // a long-lived Session pays one resources.read per historical settled
  // record on every recovery pass.
  // 日本語
  // 下の発生 ID（occurrence）照合は純粋な計算で、そのレコードが関係し得るかどうかを決めるので、
  // 永続ストアの読み取りより前に実行する。そうしないと、長寿命のセッションでは
  // リカバリーパスのたびに、過去の settled レコード 1 件ごとに resources.read を 1 回払うことになる。
  // 【補足】hostedHookOccurrenceId() は Hook 種別と `${promptId}:${callId}` のダイジェストから
  // 決定的に ID を作る（packages/cli/src/serve/hosted-hook-session.ts）。
  const expected = new Set(
    calls.map((call) =>
      hostedHookOccurrenceId(
        HookEventName.PreToolUse,
        `${promptId}:${call.id}`,
      ),
    ),
  );
  let cancelled = false;
  for (const { record } of authority.extensionRecordsInDomain(
    'hook_execution',
  )) {
    signal?.throwIfAborted();
    const execution = parseHookExecution(record);
    if (
      execution.eventName !== HookEventName.PreToolUse ||
      execution.hookId === '__plan__' ||
      !expected.has(execution.occurrenceId)
    )
      continue;
    if (
      !(
        execution.cancelRequested &&
        execution.run.state === 'cancelled' &&
        execution.run.execution === 'not_started_proven'
      ) &&
      !(await isSettledHookFence(session, execution))
    )
      continue;
    const input = await readHookInput(session, execution.inputRef);
    if (
      input?.['prompt_id'] === promptId &&
      calls.some(
        (call) =>
          input['tool_use_id'] === call.id &&
          input['tool_name'] === call.name &&
          execution.occurrenceId ===
            hostedHookOccurrenceId(
              HookEventName.PreToolUse,
              `${promptId}:${call.id}`,
            ),
      )
    ) {
      cancelled = true;
      break;
    }
  }
  if (!cancelled) return false;
  // 【補足】ここから書き込み段階。`call.id!` の `!` は非 null アサーション（実行時チェックは無い。
  // 上で id の存在は確認済み）。refusalRecord は parentUuid で直前レコードに連結する tool_result を作る。
  const missing = calls.filter((call) => !responded.has(call.id!));
  const refusalRecord = (parts: Part[], parentUuid: string) =>
    record(
      session,
      authority.sessionHeader.sessionKey.sessionId,
      'tool_result',
      parentUuid,
      {
        daemonPromptId: promptId,
        model: assistant.model,
        message: { role: 'user', parts },
      },
    );
  let result = refusalRecord([], current.at(-1)!.uuid);
  const maxBytes = HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes;
  // 【補足】part を 1 つずつ追加し、上限を超えたら外して現レコードを書き出し、次のレコードを始める。
  // 単独の part ですら上限を超える場合は書けないので例外にする。
  for (const part of missing.flatMap((call) =>
    convertToFunctionErrorResponse(
      call.name!,
      call.id!,
      [],
      'The turn was cancelled before this tool call ran.',
    ),
  )) {
    result.message!.parts!.push(part);
    if (Buffer.byteLength(JSON.stringify(result)) <= maxBytes) continue;
    result.message!.parts!.pop();
    if (!result.message!.parts!.length)
      throw new Error(
        'Hosted tool refusal exceeds the inline Session Store limit.',
      );
    await sink.write(result);
    result = refusalRecord([part], result.uuid);
    if (Buffer.byteLength(JSON.stringify(result)) > maxBytes)
      throw new Error(
        'Hosted tool refusal exceeds the inline Session Store limit.',
      );
  }
  if (result.message!.parts!.length) await sink.write(result);
  return true;
}

/**
 * The committed-call fold the recovered Turn's continue and cancel routes
 * run before each terminal record they write. One argument list for every
 * exit: hand-copied lists dropped `commands` on three of them (#13188
 * R13-1), so a member's committed board call was left unpaired instead of
 * answering from its command journal.
 *
 * 日本語
 * 復旧されたターンの continue ルートと cancel ルートが、終端レコードを書く前に毎回実行する
 * 「確定済み（committed）ツール呼び出しへの応答の畳み込み（fold）」。すべての出口で同じ引数リストを使う。
 * 手書きでコピーした引数リストでは 3 か所で `commands` が抜け落ちており（#13188 R13-1）、
 * チームメンバーの確定済みボード呼び出しが、コマンドジャーナルから応答されずに対になる応答の無いまま残っていた。
 *
 * 【補足】呼び出し元: packages/cli/src/serve/hosted-harness-session/takeover-routes.ts の複数のルート。
 * 戻り値は応答を書き込んだ呼び出し数（answerCommittedTurnCalls の結果）。
 */
export function answerRecoveredTurnCommittedCalls(
  session: HostedSession,
  sessionId: string,
  promptId: string,
): Promise<number> {
  return answerCommittedTurnCalls({
    session: session.managed,
    sessionId,
    cwd: session.cwd,
    promptId,
    children: session.childAgents,
    teams: session.teams,
    messages: session.messages,
    commands: session.commands,
  });
}

// The cancellation-side settle of a provably ownerless parked Turn: the
// LoadHarnessSession.cancellationTakeover signal names the user's CANCEL
// intent, and the load's own writer fence proves the producing generation
// is dead — no execution anywhere can carry it again, so the cancelled
// terminal can only be a journal record, written here through the same
// sink translation the hook settle uses (turn.settled follows from the
// record). On write failure the caller keeps the baseline retriable
// refusal: nothing terminal is claimed about what could not be proven.
//
// 日本語
// 持ち主がいないことが証明された駐車中（parked）ターンを、キャンセル側で決着させる。
// LoadHarnessSession.cancellationTakeover シグナルはユーザーの「キャンセル」意図を表し、
// ロード自身のライターフェンス（writer fence）が、そのターンを生成した世代（generation）が既に死んでいることを
// 証明する — もうどこの実行もそのターンを再び担うことはない。したがって cancelled 終端は
// ジャーナルレコードとしてしか存在し得ず、Hook の決着と同じシンク（sink）変換を通してここで書き込む
// （turn.settled イベントはそのレコードから導かれる）。書き込みに失敗した場合、呼び出し側は
// 基本の「再試行可能な拒否」を維持する：証明できなかったことについては何も終端を主張しない。
// 【補足】呼び出し元: session-open.ts のキャンセル引き継ぎ（cancellationTakeover）分岐と、turn.ts。
export async function settleCancelledHarnessTurn(
  managed: ManagedSession,
  session: HostedSession,
  sessionId: string,
  promptId: string,
): Promise<void> {
  await stopPublicChildSource(session, promptId);
  // A cancelled terminal whose park was an approval wait must close the
  // WAIT first, or the checkpoint dies one phase behind the journal's
  // terminal: the sink only advances next-turn checkpoints at a
  // model-start phase, and the next prompt's harness refuses
  // `await_action is not a model-start phase` (R9-3). The wait's own
  // gate is the sanctioned advance — the decision is the USER's and
  // nothing resumes: the Turn dies immediately after. Only an ENDED
  // record crosses here, exactly the cross-read the caller's gate made;
  // a still-requested wait never reaches this helper through it. A READ
  // FAILURE here is a retriable store fault, not "nothing to close":
  // the caller's gate just proved the park payable, and swallowing the
  // fault as `undefined` minted the cancelled terminal over a wait the
  // fault hid — the very Session whose next prompt then dies on the
  // checkpoint it left behind (R9-5). Let the fault propagate: the
  // caller's own catch answers the baseline retriable refusal, and the
  // store's retry ladder owns the retry.
  //
  // 日本語
  // 駐車理由が承認待ち（approval wait）だった cancelled 終端は、まず「待ち」を閉じなければならない。
  // さもないとチェックポイントがジャーナルの終端より 1 フェーズ遅れたまま死ぬ：シンクは次ターン用
  // チェックポイントをモデル開始フェーズでしか進めないので、次のプロンプトのハーネスが
  // `await_action is not a model-start phase` で拒否する（R9-3）。待ち自身のゲートが正規の前進手段である —
  // 判断は「ユーザー」のものであり、何も再開しない：ターンは直後に死ぬ。ここを通るのは「終了済み（ENDED）」
  // レコードだけで、呼び出し側のゲートが行ったのとまったく同じ相互読み取りである。まだ requested の待ちは
  // そのゲートを通ってこのヘルパーに来ることはない。ここでの「読み取り失敗」は再試行可能なストア障害であって
  // 「閉じるものが無い」ではない：呼び出し側のゲートが駐車の決着可能性を証明したばかりであり、障害を
  // `undefined` として握りつぶすと、障害が隠した待ちの上に cancelled 終端を作ってしまう — まさにそのセッションの
  // 次のプロンプトが、残されたチェックポイントで死ぬ（R9-5）。障害は伝播させる：呼び出し側の catch が
  // 基本の再試行可能な拒否を返し、ストアのリトライ段階（retry ladder）が再試行を受け持つ。
  const settleAuthorization = await managed.authority.harnessRunAuthorization();
  // Fault-shaped authorizations are not "nothing to close" either
  // (R9-5'): the authority converts a retry-exhausted TransportError
  // into a blocked verdict in place, never as a throw, so the
  // propagation above still settles past it. `missing_state`,
  // `opaque_state` and `invalid_state` all mean this park cannot be
  // proven safe to settle; `missing_checkpoint` stays payable — it is
  // the Arm B park's honest form (a no-tool Session with history
  // provably has no checkpoint), and that arm settles unconditionally.
  //
  // 日本語
  // 障害の形をした認可結果も「閉じるものが無い」ではない（R9-5'）：authority は再試行を使い切った
  // TransportError を例外ではなくその場で blocked 判定に変換するので、上の「伝播」だけではそれを
  // すり抜けて決着してしまう。`missing_state`・`opaque_state`・`invalid_state` はいずれも、この駐車を
  // 安全に決着できると証明できないことを意味する。`missing_checkpoint` だけは決着可能のまま —
  // これは Arm B の駐車の正直な形であり（履歴があるツール無しセッションには確実にチェックポイントが無い）、
  // その分岐は無条件に決着する。
  if (
    settleAuthorization.status === 'blocked' &&
    settleAuthorization.reason !== 'missing_checkpoint'
  )
    throw new Error(
      `Cancelled settle cannot verify the park (authorization blocked/${settleAuthorization.reason}).`,
    );
  if (
    settleAuthorization?.status === 'runnable' &&
    settleAuthorization.checkpoint.identity.turnId === promptId &&
    settleAuthorization.checkpoint.continuation.phase === 'await_action'
  ) {
    const requestId = settleAuthorization.checkpoint.approval?.requestId;
    const actionState =
      requestId === undefined
        ? undefined
        : session.managed.authority.action(requestId)?.state;
    if (actionState !== undefined && actionState !== 'requested') {
      await createManagedHarnessHandle(managed).resolveDurableWait();
    }
  }
  // A settle that already landed answers idempotently: the coordinator's
  // next paced takeover load may race the stream home (the Turn row
  // stays CANCELLING until the replay lands), and a second write meets
  // the authority's event-id CAS — `event id turn:<id> is already
  // committed` — unless the answer re-reads what is already committed
  // (the terminal event this helper itself just wrote).
  //
  // 日本語
  // 既に決着済みなら冪等に応答する：コーディネーターの次のペース配分された引き継ぎ（takeover）ロードが
  // ストリームの帰着と競合することがあり（リプレイが届くまでターン行は CANCELLING のまま）、
  // 2 回目の書き込みは authority のイベント ID CAS（比較して交換）— `event id turn:<id> is already committed` —
  // に当たる。それを避けるには、既にコミット済みのもの（このヘルパー自身が直前に書いた終端イベント）を
  // 読み直して答えるしかない。
  const authority = session.managed.authority;
  const alreadySettled = authority
    .eventsInSequenceRange(1, authority.committedSequence)
    .some(
      (event) =>
        event.kind === 'turn.settled' && event.payload['turnId'] === promptId,
    );
  if (alreadySettled) return;
  // A Turn with no park can still have committed calls it never answered
  // (a team call, a background launch). They get their answers by what
  // committed before the terminal: core's orphan repair would tell the
  // next Turn's model to retry them, and the retry redoes the work.
  // 日本語
  // 駐車の無いターンでも、応答していない確定済み呼び出し（チーム呼び出し、バックグラウンド起動）を
  // 持ち得る。それらには終端より前に確定した内容で応答を与える：さもないと core の孤児修復（orphan repair）が
  // 次ターンのモデルに再試行を指示し、再試行が作業をやり直してしまう。
  await answerCommittedTurnCalls({
    session: managed,
    sessionId,
    cwd: session.cwd,
    promptId,
    children: session.childAgents,
    teams: session.teams,
    messages: session.messages,
    commands: session.commands,
  });
  await managed.sink.write(
    record(session, sessionId, 'system', null, {
      subtype: 'turn_result',
      systemPayload: {
        promptId,
        state: 'cancelled',
        stopReason: 'cancelled',
        endedAt: Date.now(),
      },
    }),
  );
}

// True when a cancellation takeover may settle this park without ever
// consulting the kernel — the ownerless Turn carries NO unsettled Runtime
// work it could still owe: no checkpoint yet, a bootstrap checkpoint that
// still names no Turn, every tool item settled and consumed, or an
// approval whose durable record already says the wait ended (P1-1/2).
// "Owed work" is read off the work itself, not off whether the checkpoint
// names this Turn: a checkpoint naming an EARLIER Turn whose tools all
// settled and were consumed owes nothing to a cancelled Turn that never
// reached a tool call (R9). A Turn with executions in flight answers
// false: its faithful cancel settlement is the recovery-cancel of the
// kernel's report, not here. Exported for the wedge suite (#13708): the
// agent-wait arm is its deciding line.
//
// 日本語
// キャンセル引き継ぎ（cancellation takeover）が、カーネルに一切問い合わせずにこの駐車を決着してよいとき true。
// つまり持ち主のいないターンが、まだ負っている可能性のある未決着の Runtime 作業を「何も」持たない場合：
// チェックポイントがまだ無い、ターンを名指ししないブートストラップ用チェックポイント、すべてのツール項目が
// 決着済みかつ消費済み、または承認の永続レコードが既に「待ち終了」を示している（P1-1/2）。
// 「負っている作業」はチェックポイントがこのターンを名指しているかではなく、作業そのものから読む：
// ツールがすべて決着・消費済みの「以前の」ターンを名指すチェックポイントは、ツール呼び出しに
// 到達しなかったキャンセル済みターンに対して何も負わない（R9）。実行中の処理を持つターンは false を返す：
// その忠実なキャンセル決着は、ここではなくカーネル報告に基づくリカバリーキャンセルである。
// wedge（行き詰まり）テストスイート（#13708）のためにエクスポートしている：agent-wait 分岐がその決め手の行である。
// 【補足】呼び出し元: session-open.ts（キャンセル引き継ぎ分岐）と turn.ts。
export async function parkNeedsNoRuntimeSettlement(
  managed: ManagedSession,
): Promise<boolean> {
  const authorization = await managed.authority.harnessRunAuthorization();
  if (authorization.status === 'initial') return true;
  if (authorization.status !== 'runnable') return false;
  const checkpoint = authorization.checkpoint;
  // A dying Turn parked at an agent wait owes the child runs their
  // settlement: the faithful cancel is the abandoned-wait fold, never a
  // settle that would orphan the ledger.
  // 日本語
  // エージェント待ちで駐車中の死にかけたターンは、子ランに決着を負っている：忠実なキャンセルは
  // 放棄された待ちの畳み込み（abandoned-wait fold）であり、台帳（ledger）を孤児にする決着ではない。
  if (harnessCheckpointIsAgentWait(checkpoint)) return false;
  // So does one parked at a member's command wait (H4e-b3): only the
  // recovery cancel folds its runs, each answered by its own journal; a
  // plain settle would leave the checkpoint parked and refuse the next
  // Turn's model start.
  // 日本語
  // メンバーのコマンド待ちで駐車中のものも同様（H4e-b3）：そのランを畳み込めるのはリカバリーキャンセルだけで、
  // 各ランはそれぞれのジャーナルで応答される。単純な決着ではチェックポイントが駐車のまま残り、
  // 次ターンのモデル開始が拒否されてしまう。
  if (harnessCheckpointIsCommandWait(checkpoint)) return false;
  if (
    !(checkpoint.tools?.items ?? []).every(
      (item) => item.state === 'settled' && item.consumed,
    )
  )
    return false;
  if (checkpoint.approval !== null) {
    // The stale checkpoint copy says requested; the record decides. A
    // live wait stays out of the separation (the resolve route keeps
    // paying it); any resolved wait only has a cancelled-wait answer on a
    // CANCELLING takeover, decisions included.
    // 日本語
    // チェックポイント上の古い写しは requested と言うが、決めるのはレコードである。生きている待ちは
    // この切り分けの対象外（resolve ルートが引き続き応答する）。解決済みの待ちは、判断済みのものも含めて、
    // CANCELLING の引き継ぎ時には「待ちはキャンセルされた」という応答しか持たない。
    const actionState = managed.authority.action(
      checkpoint.approval.requestId,
    )?.state;
    if (actionState === undefined || actionState === 'requested') return false;
    return true;
  }
  return true;
}

// 【補足】Hook 評価中にキャンセルされ、リカバリーブロック（session.blocked）状態になったターンを
// cancelled 終端で閉じ、ブロックを解除する。
// 手順:
//   1. 前提: ブロック中・実行中ターン無し・Hook/MCP が他の処理で使用中でない。hooksBusy を立てて排他する。
//   2. ジャーナルから「受理済み（input.accepted）だが未決着（turn.settled 無し）」のターンを集め、
//      ちょうど 1 件のときだけ対象にする（曖昧なら何もしない）。
//   3. モデル呼び出し前（preModel）なら UserPromptSubmit / SessionStart / InstructionsLoaded の Hook レコードが
//      未実行フェンスかを確認。モデル出力後なら recoverCancelledPreToolHook() に委ねる。
//   4. 証明できたら turn_result（cancelled）を書き、liftRecoveryBlock() でブロック解除。
// signal（AbortSignal）は長いスキャンを外から中断するためのもの（throwIfAborted で例外になる）。
// 呼び出し元: session-open.ts、configuration-routes.ts、turn.ts（次のプロンプト受付時の再試行）。
export async function settleCancelledHookTurn(
  session: HostedSession,
  signal?: AbortSignal,
): Promise<void> {
  if (
    !session.blocked ||
    session.active ||
    session.hooksBusy ||
    session.mcpBusy ||
    session.mcpRecovering ||
    !session.hooks ||
    session.hooks.hasPendingOperations
  )
    return;
  session.hooksBusy = true;
  try {
    const { authority } = session.managed;
    const events = authority.eventsInSequenceRange(
      1,
      authority.committedSequence,
    );
    const projected = await session.managed.sink.project(
      authority.committedSequence,
    );
    const pending = new Map<string, number>();
    for (const event of events) {
      // A monitor notification that never ran is nobody's parked turn —
      // but once the wake actually began, its turn parks exactly like a
      // user prompt's, and the cancelled settle owns it the same way.
      // 日本語
      // 一度も実行されなかったモニター通知は誰の駐車ターンでもない — しかしウェイク（wake）が実際に
      // 始まった後は、そのターンはユーザープロンプトのものとまったく同じように駐車し、
      // cancelled 決着も同様にそれを受け持つ。
      if (event.kind === 'input.accepted') {
        const turnId = event.payload['turnId'];
        const queuedOnly =
          isWakeOwnedInput(event) &&
          (typeof turnId !== 'string' ||
            !wakeHasPriorAttempt(projected, turnId));
        if (!queuedOnly && typeof turnId === 'string')
          pending.set(turnId, event.sequence);
      }
      if (event.kind === 'turn.settled')
        pending.delete(event.payload['turnId'] as string);
    }
    if (pending.size !== 1) return;
    const [promptId, sequence] = [...pending][0];
    const turnEvents = events.filter((event) => event.sequence > sequence);
    const preModel = !turnEvents.some(
      (event) =>
        event.kind === 'model.attempt' ||
        event.kind === 'tool.intent' ||
        event.kind === 'tool.receipt' ||
        (event.kind === 'message.committed' &&
          event.payload['role'] !== 'user'),
    );
    const occurrenceIds = new Set([
      hostedHookOccurrenceId(HookEventName.UserPromptSubmit, promptId),
      hostedHookOccurrenceId(
        HookEventName.SessionStart,
        `session-start:${authority.sessionHeader.sessionKey.sessionId}`,
      ),
    ]);
    // A republished InstructionsLoaded evaluation fence can never carry
    // cancelRequested — status() returns a terminal record before the flag
    // could be set — and its occurrence id digests the turn's native fields,
    // which cannot be recomputed here. What identifies it arithmetically is
    // the event log: a record's creation commit carries the record id as its
    // operationId (revisions commit as `${id}:${revision}`), and the fence
    // that parked this turn was created after its input.accepted. Records
    // from earlier turns are excluded before any durable read, so a
    // long-lived Session's historical InstructionsLoaded receipts stay
    // behind the same pre-filter the occurrence match provides.
    //
    // 日本語
    // 再公開された InstructionsLoaded 評価フェンスは cancelRequested を決して持たない —
    // status() はフラグが立つ前に終端レコードを返す — し、その発生 ID はターン固有のフィールドの
    // ダイジェストなので、ここでは再計算できない。それを計算だけで識別できるのはイベントログである：
    // レコードの作成コミットはレコード ID を operationId として持ち（リビジョンは `${id}:${revision}` でコミットされる）、
    // このターンを駐車させたフェンスはターンの input.accepted より後に作られている。過去ターンのレコードは
    // 永続読み取りの前に除外されるので、長寿命セッションの過去の InstructionsLoaded 受領も、
    // 発生 ID 照合と同じ事前フィルターの背後に留まる。
    // 【補足】つまり operationId に ':' を含まない＝作成コミット、という規約を利用している。
    const createdInTurn = new Set<string>();
    for (const event of turnEvents) {
      if (
        event.kind !== 'domain.committed' ||
        event.payload['domain'] !== 'hook_execution'
      )
        continue;
      const operationId = event.payload['operationId'];
      if (typeof operationId === 'string' && !operationId.includes(':'))
        createdInTurn.add(operationId);
    }
    let cancelled = false;
    if (preModel)
      for (const { record } of authority.extensionRecordsInDomain(
        'hook_execution',
      )) {
        signal?.throwIfAborted();
        const execution = parseHookExecution(record);
        const instructionsFence =
          execution.eventName === HookEventName.InstructionsLoaded &&
          execution.hookId !== '__plan__' &&
          createdInTurn.has(execution.hookExecutionId);
        if (
          (!occurrenceIds.has(execution.occurrenceId) && !instructionsFence) ||
          !(await isSettledHookFence(session, execution))
        )
          continue;
        const input = await readHookInput(session, execution.inputRef);
        if (input?.['prompt_id'] !== promptId) continue;
        cancelled = true;
        break;
      }
    if (!preModel)
      cancelled = await recoverCancelledPreToolHook(
        session,
        promptId,
        turnEvents,
        signal,
      );
    if (!cancelled) return;
    await session.managed.sink.write(
      record(
        session,
        authority.sessionHeader.sessionKey.sessionId,
        'system',
        null,
        {
          subtype: 'turn_result',
          systemPayload: {
            promptId,
            state: 'cancelled',
            stopReason: 'cancelled',
            endedAt: Date.now(),
          },
        },
      ),
    );
    liftRecoveryBlock(session);
  } finally {
    session.hooksBusy = false;
  }
}

// Projection payability for an inapplicable takeover (R11-2): the kernel
// answered "nothing is owed" because the checkpoint names turn_settled,
// while the journal never landed the terminal record. Return the promptId
// this load must settle itself — the bare branch's exact conditions — or
// null when no route can pay it, so the caller keeps the retriable
// refusal instead of attaching a healthy-looking wedge. A requested
// approval never lands here (its phase is outside the settle set): that
// wait the resolve route pays, so its caller treats null as its own
// answer instead of a refusal.
//
// 日本語
// 適用不能な引き継ぎにおける投影（projection）による決着可能性（R11-2）：チェックポイントが turn_settled を
// 名指しているためカーネルは「負っているものは無い」と答えたが、ジャーナルには終端レコードが届いていない状態。
// このロードが自分で決着すべき promptId を返す — 素の分岐とまったく同じ条件で — か、どのルートでも払えない
// ときは null を返し、呼び出し側が健全そうに見える行き詰まり（wedge）を接続する代わりに再試行可能な拒否を
// 維持できるようにする。requested の承認はここに来ない（そのフェーズは決着対象の集合の外）：
// その待ちは resolve ルートが払うので、その呼び出し側は null を拒否ではなく自分の答えとして扱う。
// 【補足】呼び出し元: session-open.ts。返った promptId は runSettleProjection() に渡される。
export async function settleProjectablePromptId(
  managed: ManagedSession,
  session: HostedSession,
  fileHistory: HostedFileHistoryRecord | null | undefined,
  promptId: string,
): Promise<string | null> {
  // Shell-receipt turns settle through recoverShellReceipts, Hooks through
  // their own recovery routes; nothing else projects here (mirroring the
  // bare branch's outer condition).
  // 日本語
  // シェル受領のターンは recoverShellReceipts で、Hook はそれぞれのリカバリールートで決着する。
  // それ以外はここで投影しない（素の分岐の外側条件をそのまま写している）。
  // 【補足】2 つの条件を合わせると「publication も hooks も無く、fileHistory がある」場合だけ先へ進む。
  if (!session.publication && !session.hooks && !fileHistory) return null;
  if (session.publication || session.hooks) return null;
  const authorization = await managed.authority.harnessRunAuthorization();
  if (authorization.status !== 'runnable') return null;
  const checkpoint = authorization.checkpoint;
  if (checkpoint.identity.promptId !== promptId) return null;
  const phase = checkpoint.continuation.phase;
  if (phase !== 'results_ready' && phase !== 'turn_settled') return null;
  if (
    !checkpoint.tools?.items.every(
      (item) =>
        item.state === 'settled' && (phase === 'turn_settled' || item.consumed),
    )
  )
    return null;
  const current = (await managed.sink.project()).filter(
    (item) => item.daemonPromptId === promptId,
  );
  const lastAssistant = current.findLastIndex(
    (item) => item.type === 'assistant',
  );
  if (lastAssistant < 0) return null;
  if (current.slice(lastAssistant + 1).length !== 0) return null;
  if (
    !current[lastAssistant].message?.parts?.every((part) => !part.functionCall)
  )
    return null;
  if (
    fileHistory &&
    (fileHistory.pendingTurn || fileHistory.pendingUndo) &&
    (await canSettleHostedFileHistory(managed, {
      ...fileHistory,
      pendingTurn: promptId,
      pendingMessageId: current[lastAssistant].uuid,
    })) !== null
  )
    return null;
  return promptId;
}

// The terminal projection an inapplicable takeover needs: exactly what the
// plain load runs when the bare branch computes settlePromptId. On failure
// the Session keeps its latch and the refusal/retry cycle does the rest.
// 日本語
// 適用不能な引き継ぎが必要とする終端投影：素の分岐が settlePromptId を計算したときに通常のロードが
// 実行するのとまったく同じもの。失敗した場合、セッションはラッチ（ブロック状態）を保持し、
// 拒否/再試行のサイクルが残りを引き受ける。
// 【補足】戻り値は void で、実処理は `void (async () => {...})()` で非同期に起動される（fire-and-forget。
// 呼び出し側は完了を待たない）。実行中は session.active を立てて他のターンと排他し、finally で必ず外す。
// 手順: (1) 必要ならモデル出力確定済みの継続を採用 → (2) 消費済み Runtime 継続を決着 →
// (3) 条件が揃えばワークスペースブローカーを解放 → (4) completed の turn_result を書く →
// (5) クリーンアップ再試行 → (6) liftRecoveryBlock() でブロック解除。失敗時は blockRecovery() で再ブロック。
export function runSettleProjection(
  session: HostedSession,
  sessionId: string,
  promptId: string,
  brokerOptions: HostedWorkspaceBrokerOptions | undefined,
  committedModelOutput = false,
): void {
  const abort = new AbortController();
  session.active = { promptId, digest: '', abort };
  void (async () => {
    const harness = createManagedHarnessHandle(session.managed);
    if (committedModelOutput)
      await harness.adoptPreparedContinuation(promptId, true);
    await harness.run(async () => {
      await harness.settleConsumedRuntimeContinuation();
      if (
        brokerOptions &&
        session.toolProfile &&
        !committedModelOutput &&
        !session.hooks &&
        !session.mcp &&
        !hasHostedCleanupDebt(session.managed)
      )
        await new HostedWorkspaceBroker(
          brokerOptions!,
          session.managed.authority.sessionHeader.sessionKey,
          hostedRuntimeSessionId(promptId),
        ).release();
      await session.managed.sink.write(
        record(session, sessionId, 'system', null, {
          subtype: 'turn_result',
          systemPayload: {
            promptId,
            state: 'completed',
            stopReason: 'end_turn',
            endedAt: Date.now(),
          },
        }),
      );
      if (brokerOptions) await retryHostedCleanup(session, brokerOptions);
    });
    liftRecoveryBlock(session);
  })()
    .catch((cause: unknown) => {
      // A projection whose commit met the store names the block the way
      // the turn routes do; a writer conflict or a harness-shape failure
      // leaves it unnamed (#13800 R2-14).
      // 日本語
      // コミットがストア障害に当たった投影は、ターンルートと同じ方法でブロック理由に名前を付ける。
      // ライター競合やハーネス形状の失敗では名前を付けないままにする（#13800 R2-14）。
      blockRecovery(session, namedStoreFailure(cause));
      writeStderrLineSafe(
        'qwen serve: Hosted Harness final settlement remained blocked: ' +
          sanitizeDaemonLogLine(String(cause)),
      );
    })
    .finally(() => {
      session.active = undefined;
      noteSessionActivity(session);
    });
}

// 【補足】キャンセル関連の Express ルートを登録する。呼び出し元: packages/cli/src/serve/hosted-harness-session.ts。
// POST /session/:id/cancel の応答:
//   - 204: キャンセル受付（または既に決着済み/アイドルで何もすることが無い）
//   - 400: promptId の形式不正 / 404: セッションなし
//   - 409: 指定 promptId が受理されていない（identity_mismatch）、または実行中でなく復旧が必要（recovery_required）
//   - 503: キャンセル要求のコミットに失敗（再試行可）
// body の promptId は任意。指定すると「そのターンを」キャンセルする意図として検証される。
export function registerHostedCancellationRoutes(
  app: Application,
  sessions: Map<string, HostedSession>,
): void {
  app.post('/session/:id/cancel', async (req, res) => {
    const session = identity(req, sessions);
    if (!session) return error(res, 404, 'hosted_session_not_found');
    const targetPromptId = object(req.body)?.['promptId'];
    if (targetPromptId !== undefined) {
      if (
        typeof targetPromptId !== 'string' ||
        !HOSTED_UUID.test(targetPromptId)
      )
        return error(res, 400, 'invalid_hosted_cancel');
      const authority = session.managed.authority;
      const events = authority.eventsInSequenceRange(
        1,
        authority.committedSequence,
      );
      if (
        !events.some(
          (event) =>
            event.kind === 'input.accepted' &&
            event.payload['turnId'] === targetPromptId,
        )
      )
        return error(res, 409, 'hosted_cancel_identity_mismatch');
      if (
        events.some(
          (event) =>
            event.kind === 'turn.settled' &&
            event.payload['turnId'] === targetPromptId,
        )
      ) {
        try {
          await stopPublicChildSource(session, targetPromptId);
        } catch {
          return error(res, 503, 'hosted_cancel_commit_failed');
        }
        res.sendStatus(204);
        return;
      }
      if (session.active?.promptId !== targetPromptId)
        return error(
          res,
          409,
          'hosted_turn_recovery_required',
          'inputs_unsettled',
        );
    }
    // Honest refusal instead of a silent no-op 204 (R10-3): with no live
    // Turn in this process, nothing aborts here, while the journal still
    // holds an input unsettled — a recovered-but-undriven Turn's parked
    // executions settle only through the coordinator's
    // managed-runtime/cancel, and a requested approval whose owner died
    // with its generation keeps waiting on an answer only the streamed
    // replay can surface — so answering 204 would tell the coordinator it
    // cancelled when nothing stopped. A recovery-blocked Session whose
    // Turn already has a terminal record names nothing unsettled and keeps
    // the plain 204: the client's cancel flow hard-requires the 204 before
    // it streams the terminal record, and a definitive refusal would be
    // retried forever. An idle Session keeps the plain 204, and a
    // genuinely active one stays abortable.
    //
    // 日本語
    // 黙って何もしない 204 ではなく、正直に拒否する（R10-3）：このプロセスに生きたターンが無い場合、ここでは
    // 何も中断されないが、ジャーナルには未決着の入力が残っている — 復旧済みだが駆動されていないターンの
    // 駐車中の実行は、コーディネーターの managed-runtime/cancel を通してしか決着せず、持ち主が世代ごと死んだ
    // requested の承認は、ストリームされたリプレイでしか表に出せない回答を待ち続ける — なので 204 を返すと、
    // 何も止まっていないのにキャンセルしたとコーディネーターに伝えてしまう。ターンが既に終端レコードを持つ
    // リカバリーブロック中のセッションは未決着のものを何も名指さないので、通常の 204 を維持する：クライアントの
    // キャンセルフローは終端レコードをストリームする前に 204 を必須としており、確定的な拒否は永遠に再試行されてしまう。
    // アイドルのセッションも通常の 204 を維持し、本当に実行中のセッションは中断可能なままである。
    if (session.active === undefined && unsettledInputs(session).size !== 0)
      return error(
        res,
        409,
        'hosted_turn_recovery_required',
        'inputs_unsettled',
      );
    if (session.active) {
      const active = session.active;
      if (session.publicChildAgentsVersion !== 1) active.abort.abort();
      const promptId = active.promptId;
      const authority = session.managed.authority;
      const commandId = `hosted-cancel:${promptId}`;
      // 【補足】実行中ターンのキャンセル: 旧来モードでは AbortController で即中断し、cancel.requested イベントを
      // ジャーナルに追記する（commandId が固定なので再送されても冪等）。公開子エージェント版
      // （publicChildAgentsVersion === 1）では中断せず、子ソースの停止（stopPublicChildSource）に任せる。
      try {
        const commitCancel = () =>
          authority.appendExecutionEvent(
            {
              operation: 'requestCancel',
              commandId,
              sessionKey: authority.sessionHeader.sessionKey,
              contentDigest: createHash('sha256')
                .update(promptId)
                .digest('hex'),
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
        if (session.publicChildAgentsVersion === 1) {
          await stopPublicChildSource(session, promptId);
        } else {
          await commitCancel();
        }
      } catch {
        return error(res, 503, 'hosted_cancel_commit_failed');
      }
    }
    res.sendStatus(204);
  });
  // 【補足】承認待ち（ツール実行許可など）への回答ルート。実処理は ../hosted-tool-approval.ts の
  // resolveHostedAction() で、結果の status/code をそのまま HTTP 応答にする。
  app.post('/session/:id/actions/:requestId/resolve', (req, res) => {
    const session = identity(req, sessions);
    if (!session) return error(res, 404, 'hosted_session_not_found');
    const requestId = req.params['requestId'];
    void resolveHostedAction(
      session.managed,
      session.waiters,
      requestId,
      req.body,
      () => session.blocked,
    ).then(
      (result) =>
        result.status === 200
          ? res.json(result.body)
          : error(res, result.status, result.code, result.reason),
      (cause) => {
        // This answer recorded nothing, so a retry is safe.
        // この応答は何も記録していないので、再試行しても安全。
        writeStderrLineSafe(
          `qwen serve: Hosted Action ${requestId} could not be resolved: ${String(cause)}`,
        );
        error(res, 503, 'action_resolution_failed');
      },
    );
  });
}
