/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-harness プロファイル（`qwen serve` をマネージドランタイムの実行ノードとして
// 動かすモード）で、「引き継ぎ（takeover）」後に復旧されたターンを駆動/キャンセルする HTTP ルートを登録する。
// 別プロセス（前の世代）が実行中に死んだターンは、セッション再ロード（session-open.ts）で「復旧済みだが未駆動」
// として駐車される。コーディネーター（コントロールプレーン）は次のどちらかを呼ぶ:
//   - POST /session/:id/managed-runtime/continue: 駐車ラウンドのツール結果からモデル呼び出しを再開し、ターンを完了させる。
//   - POST /session/:id/managed-runtime/cancel: 駐車ターンの実行中ランタイム作業を止め、cancelled で決着させる。
// どちらも body に { promptId, checkpointId, activationId } を受け取り、現在のチェックポイント/アクティベーションと
// 一致するか（matchesRecovery）を検証してから動く。応答喪失時の再送には冪等に答える（settledReplay など）。
// 呼び出し元: packages/cli/src/serve/hosted-harness-session.ts の registerHostedTakeoverRoutes() 呼び出し。
// 関連: turn.ts（通常ターン実行）、turn-cancellation.ts（キャンセル決着）、../hosted-runtime-recovery.ts（復旧の部品）。
import type { Part } from '@google/genai';
import { HTTP_MANAGED_SESSION_STORE_CONTRACT } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type { ManagedInvocationObservation } from '@qwen-code/qwen-code-core/managed-runtime/managed-execution-diagnostics.js';
import {
  harnessCheckpointIsAgentWait,
  harnessCheckpointIsCommandWait,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { Application, Request, Response } from 'express';
import {
  sanitizeDaemonLogLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';
import {
  HostedModelUnavailableError,
  readHostedAgentInstructions,
} from '../hosted-agent-definition.js';
import { readHostedTurnApprovalSelection } from '../hosted-approval-selection.js';
import {
  commitHostedFileHistory,
  dropPendingHostedFileHistoryTurn,
  HOSTED_UUID,
  readHostedFileHistory,
} from '../hosted-file-history.js';
import {
  HostedImageInputUnsupportedError,
  HostedModelApiError,
  hostedToolOutputBudget,
  runHostedHarnessTextTurn,
} from '../hosted-harness-model.js';
import { parseHostedInput } from '../hosted-input.js';
import { readHostedTurnModelSelection } from '../hosted-model-selection.js';
import {
  answerResumedTurnCalls,
  fillParkedRoundAgentGaps,
  fillParkedRoundCommandGaps,
  HostedChildLedgerRecoveryRequiredError,
  settleCancelledAgentWaitRuns,
  settleCancelledCommandWaitRuns,
  settleParkedTurnCancelled,
  stopParkedRuntimeExecutions,
} from '../hosted-runtime-recovery.js';
import { HostedTextDeltaStream } from '../hosted-text-deltas.js';
import {
  isExcludedHostedRecord,
  normalizeHostedTurnRecords,
} from '../hosted-turn-history.js';
import type {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerOptions,
} from '../hosted-workspace-broker.js';
import {
  HOSTED_AGENT_CALL_NOT_ADMITTED_TEXT,
  HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
  hostedRuntimeSessionId,
  HostedToolRecoveryRequiredError,
  type HostedWorkspaceContextSlot,
  HostedWorkspaceToolTurn,
  isRetryableWorkspaceAcquisition,
} from '../hosted-workspace-tool-turn.js';
import { extensionAgentsOf } from './configuration-routes.js';
import { childAgentsOf, stopPublicChildSource } from './interaction-routes.js';
import { noteSessionActivity } from './lifecycle-routes.js';
import {
  blockOnTurnRecovery,
  blockRecovery,
  type HostedRuntimeOwnership,
  liftRecoveryBlock,
  releaseIsSatisfied,
} from './runtime-ownership.js';
import {
  describeManagedError,
  error,
  harnessAuthorizationDetail,
  hostedTurnBusyReason,
  identity,
  namedStoreFailure,
  object,
  record,
} from './session-http.js';
import type { HostedSession } from './session-state.js';
import { answerRecoveredTurnCommittedCalls } from './turn-cancellation.js';
import { ensureMemberPlanMode, hostedApprovalForTurn } from './turn.js';
import {
  hasAcceptedInput,
  persistRecoveryUnobserved,
  readHostedClassifierUserText,
  unansweredPrompts,
  unsettledInputs,
  unsettledPromptId,
} from './wake-recovery.js';

export function registerHostedTakeoverRoutes({
  app,
  sessions,
  epoch,
  cwd,
  brokerOptions,
  releaseRecoveredRuntime,
}: {
  app: Application;
  sessions: Map<string, HostedSession>;
  epoch: string;
  cwd: string;
  brokerOptions: HostedWorkspaceBrokerOptions | undefined;
  releaseRecoveredRuntime: HostedRuntimeOwnership['releaseRecoveredRuntime'];
}): void {
  // 【補足】リカバリー要求 body の検証。promptId は UUID、checkpointId/activationId は 1〜512 文字の文字列。
  // 不正なら undefined を返し、呼び出し側が 400 を返す。戻り値型の `| undefined` はユニオン型。
  const recoveryRequest = (
    req: Request,
  ):
    | { promptId: string; checkpointId: string; activationId: string }
    | undefined => {
    const body = object(req.body);
    const promptId = body?.['promptId'];
    const checkpointId = body?.['checkpointId'];
    const activationId = body?.['activationId'];
    if (
      typeof promptId !== 'string' ||
      !HOSTED_UUID.test(promptId) ||
      typeof checkpointId !== 'string' ||
      checkpointId.length === 0 ||
      checkpointId.length > 512 ||
      typeof activationId !== 'string' ||
      activationId.length === 0 ||
      activationId.length > 512
    ) {
      return undefined;
    }
    return { promptId, checkpointId, activationId };
  };

  // The coordinator replays a recovery call whose reply was lost; an already
  // settled Turn answers with the current watermark instead of driving twice.
  // 日本語
  // コーディネーターは応答を失ったリカバリー呼び出しを再送する。既に決着したターンは、二重に駆動する代わりに
  // 現在の透かし（watermark: 最新のコミット済みシーケンス）で応答する。
  // 【補足】true を返したときは既に 200 応答を送信済み。
  const settledReplay = (
    session: HostedSession,
    promptId: string,
    res: Response,
  ): boolean => {
    if (
      !hasAcceptedInput(session, promptId) ||
      unsettledInputs(session).has(promptId)
    ) {
      return false;
    }
    res.status(200).json({
      accepted: true,
      promptId,
      lastEventId: session.managed.authority.committedSequence,
      eventEpoch: epoch,
    });
    return true;
  };

  // 【補足】要求が「今このセッションが駐車させているターン」を正確に指しているか。最新チェックポイント ID、
  // 現在のアクティベーション ID、唯一の未決着 promptId の 3 つがすべて一致する必要がある。
  // 古い要求（別世代・別チェックポイント向け）で誤ってターンを動かさないための同一性チェック。
  const matchesRecovery = (
    session: HostedSession,
    promptId: string,
    checkpointId: string | undefined,
    activationId: string,
  ): boolean =>
    session.managed.authority.latestCheckpoint?.checkpointId === checkpointId &&
    session.managed.activation.activationId === activationId &&
    unsettledPromptId(session) === promptId;

  app.post('/session/:id/managed-runtime/continue', async (req, res) => {
    const session = identity(req, sessions);
    if (!session) return error(res, 404, 'hosted_session_not_found');
    if (session.mcpClosing) return error(res, 409, 'hosted_session_closing');
    if (session.mcpBusy || session.mcpRecovering)
      return error(res, 409, 'hosted_mcp_operation_active');
    if (session.hooks) return error(res, 409, 'hosted_hook_recovery_required');
    const request = recoveryRequest(req);
    if (!request) return error(res, 400, 'invalid_managed_runtime_recovery');
    const { promptId, checkpointId, activationId } = request;
    // A blocked Turn never writes a terminal record, so a replay must meet
    // the refusal rather than re-answer an admission that will never settle.
    // A lease the still-parked Turn owns stays held, exactly like the cancel
    // route's blocked refusal: the next takeover re-acquires the still-READY
    // identity idempotently, while a release would persist RELEASED and wedge
    // every retry on runtime_session_not_acquirable. A lease whose Turn
    // already settled — the cleanup-only block — owes the handback itself:
    // the Turn is terminal, nothing re-acquires the identity, and the
    // reconcile releases it with the original owner's binding.
    //
    // 日本語
    // ブロックされたターンは終端レコードを決して書かないので、リプレイは、決着することのない受付に再度応答するのではなく
    // 拒否に出会わなければならない。まだ駐車中のターンが所有するリースは、cancel ルートのブロック時拒否とまったく同様に
    // 保持し続ける：次の引き継ぎはまだ READY の ID を冪等に再取得するが、解放すると RELEASED が永続化され、以後の
    // すべての再試行が runtime_session_not_acquirable で行き詰まる。ターンが既に決着しているリース — クリーンアップ
    // だけのブロック — は、返却そのものを負う：ターンは終端であり、その ID を再取得するものは無く、調停（reconcile）が
    // 元の所有者のバインディングでそれを解放する。
    if (session.blocked) {
      if (
        session.runtimeLeaseHeld !== undefined &&
        unsettledPromptId(session) !== session.runtimeLeaseHeld.promptId
      )
        releaseRecoveredRuntime(session);
      return error(
        res,
        409,
        'hosted_turn_recovery_required',
        hostedTurnBusyReason(session),
      );
    }
    // A continuation whose reply was lost is replayed by the coordinator: it
    // must get the watermark it was admitted at, running or settled, or the
    // coordinator would stream from after the Turn's own events.
    // 日本語
    // 応答を失った継続（continue）はコーディネーターが再送する：実行中でも決着済みでも、受付時の透かしを
    // 返さなければならない。さもないとコーディネーターはターン自身のイベントより後からストリームしてしまう。
    // 【補足】recoveryDigest は通常プロンプトの payloadDigest の代わりに admissions へ記録する識別子。
    const recoveryDigest = `recovery:${checkpointId}:${activationId}`;
    const admittedRecovery = session.admissions.get(promptId);
    if (admittedRecovery?.digest === recoveryDigest) {
      if (!session.active && session.runtimeLeaseHeld?.promptId === promptId)
        releaseRecoveredRuntime(session);
      res.status(200).json({
        accepted: true,
        promptId,
        lastEventId: admittedRecovery.lastEventId,
        eventEpoch: epoch,
      });
      return;
    }
    if (session.active) return error(res, 409, 'hosted_turn_active');
    if (!session.toolProfile || !brokerOptions) {
      releaseRecoveredRuntime(session);
      return error(
        res,
        409,
        'hosted_turn_recovery_required',
        'recovery_unsupported',
      );
    }
    if (!matchesRecovery(session, promptId, checkpointId, activationId)) {
      if (settledReplay(session, promptId, res)) {
        if (session.runtimeLeaseHeld?.promptId === promptId)
          releaseRecoveredRuntime(session);
        return;
      }
      releaseRecoveredRuntime(session);
      return error(res, 409, 'hosted_recovery_identity_mismatch');
    }
    // Prove the checkpoint is continuable before answering: a 200 admission
    // for a turn that cannot continue would settle it with a bare
    // turn.settled and wedge the Session for good. The authorization read
    // itself failing is a third refusal ground, not a `not_runnable` state.
    // 日本語
    // 応答する前にチェックポイントが継続可能であることを証明する：継続できないターンに 200 で受付を返すと、
    // 素の turn.settled で決着させてしまい、セッションを永久に行き詰まらせる。認可の読み取り自体の失敗は、
    // `not_runnable` 状態ではなく、3 つ目の拒否理由である。
    // 【補足】`.then(成功, 失敗)` で Promise の結果を { ok, ... } の判別可能ユニオン（discriminated union）に変換し、
    // try/catch を使わずに分岐している。`true as const` はリテラル型 true として推論させるための指定。
    // await の後はセッション状態が変わり得るので、直後に identity/mcpClosing/active などを再確認している。
    const continueAuthorization = await session.managed.authority
      .harnessRunAuthorization()
      .then(
        (authorization) => ({ ok: true as const, authorization }),
        (cause) => ({ ok: false as const, cause }),
      );
    if (identity(req, sessions) !== session)
      return error(res, 404, 'hosted_session_not_found');
    if (session.mcpClosing) return error(res, 409, 'hosted_session_closing');
    if (session.mcpBusy || session.mcpRecovering)
      return error(res, 409, 'hosted_mcp_operation_active');
    if (session.active) return error(res, 409, 'hosted_turn_active');
    if (!continueAuthorization.ok) {
      releaseRecoveredRuntime(session);
      writeStderrLineSafe(
        `qwen serve: Hosted Session ${req.params['id']} continue: run authorization could not be read: ${sanitizeDaemonLogLine(String(continueAuthorization.cause))}`,
      );
      return error(
        res,
        409,
        'hosted_turn_recovery_required',
        'authorization_unreadable',
      );
    }
    if (continueAuthorization.authorization.status !== 'runnable') {
      releaseRecoveredRuntime(session);
      const unusable = continueAuthorization.authorization;
      writeStderrLineSafe(
        `qwen serve: Hosted Session ${req.params['id']} continue: run authorization not runnable: ${harnessAuthorizationDetail(unusable)}`,
      );
      return error(res, 409, 'hosted_turn_recovery_required', 'not_runnable');
    }
    if (
      continueAuthorization.authorization.checkpoint.continuation.phase !==
        'results_ready' &&
      // The agent wait (#13708): still outstanding, or folded past it —
      // the consumed advance lands as model_output_committed carrying the
      // wait's group. Both re-enter through the same resume arm below, and
      // so does the command wait (H4e-b3), which the takeover reports as
      // await_command.
      // 日本語
      // エージェント待ち（#13708）：まだ未解決か、それを越えて畳み込まれたもの — 消費済みの前進は、待ちのグループを
      // 持った model_output_committed として着地する。どちらも下の同じ再開分岐から再入し、コマンド待ち（H4e-b3。
      // 引き継ぎはこれを await_command として報告する）も同様である。
      !harnessCheckpointIsAgentWait(
        continueAuthorization.authorization.checkpoint,
      ) &&
      !harnessCheckpointIsCommandWait(
        continueAuthorization.authorization.checkpoint,
      )
    ) {
      releaseRecoveredRuntime(session);
      writeStderrLineSafe(
        `qwen serve: Hosted Session ${req.params['id']} continue: continuation not ready: phase=${continueAuthorization.authorization.checkpoint.continuation.phase}`,
      );
      return error(
        res,
        409,
        'hosted_turn_recovery_required',
        'continuation_not_ready',
      );
    }
    const abort = new AbortController();
    session.active = { promptId, digest: '', abort };
    // The recovered Turn is now driven: session.active keeps /prompt refused
    // until the terminal record, after which the refusal no longer applies.
    // 日本語
    // 復旧されたターンはこれで駆動される：終端レコードまでは session.active が /prompt を拒否し続け、
    // その後はこの拒否はもう適用されない。
    session.recoveredTurn = undefined;
    session.admissions.set(promptId, {
      digest: recoveryDigest,
      lastEventId: session.managed.authority.committedSequence,
    });
    res.status(200).json({
      accepted: true,
      promptId,
      lastEventId: session.managed.authority.committedSequence,
      eventEpoch: epoch,
    });
    const sessionId = req.params['id'];
    // 【補足】200 を返した後、非同期（fire-and-forget）で復旧ターンを駆動する。大まかな流れ:
    //   1. 履歴を投影し、最後の tool call ラウンド（駐車ラウンド）で分割して history と resumeParts を得る。
    //   2. HostedWorkspaceToolTurn を構築し、駐車中のエージェント待ち/コマンド待ちの穴埋め・応答を行う。
    //   3. runHostedHarnessTextTurn() で、駐車ラウンドの結果からモデル呼び出しを再開する。
    //   4. turn_result を書き、クリーンアップ・リース解放を行う。失敗時は failureReason を付けて決着かブロック。
    void (async () => {
      let toolTurn: HostedWorkspaceToolTurn | undefined;
      let failureReason = 'error';
      const turnResultRecord = (state: 'cancelled' | 'error' | 'completed') =>
        record(session, sessionId, 'system', null, {
          subtype: 'turn_result',
          systemPayload: {
            promptId,
            state,
            stopReason:
              state === 'completed'
                ? 'end_turn'
                : state === 'error'
                  ? failureReason
                  : state,
            endedAt: Date.now(),
          },
        });
      try {
        const harness = createManagedHarnessHandle(session.managed);
        let projected = await session.managed.sink.project();
        const initialRawRecords =
          await session.managed.sink.projectModelRecords();
        let unanswered = unansweredPrompts(session, projected);
        let modelRecords = normalizeHostedTurnRecords(
          initialRawRecords,
          unanswered,
        );
        const settledPrompts = new Set(
          session.managed.authority
            .eventsInSequenceRange(
              1,
              session.managed.authority.committedSequence,
            )
            .filter((event) => event.kind === 'turn.settled')
            .map((event) => event.payload['turnId']),
        );
        // Split at the last assistant message carrying function calls: earlier
        // tool rounds stay in history, and only the parked round's results
        // become the resume request. Otherwise a turn that parked after two
        // tool rounds would resume with an unanswered call in between.
        // 日本語
        // 関数呼び出し（function call）を持つ最後の assistant メッセージで分割する：それより前のツールラウンドは
        // 履歴に残し、駐車ラウンドの結果だけを再開リクエストにする。そうしないと、2 回のツールラウンドの後に駐車した
        // ターンが、間に未応答の呼び出しを挟んだまま再開してしまう。
        // 【補足】例: [user, assistant(call A), tool_result(A), assistant(call B), tool_result(B)] なら、
        // history は call B の assistant まで、resumeParts は tool_result(B) の parts になる。
        const deriveRound = (unanswered: ReadonlySet<string>) => {
          const turnRecords = projected.filter(
            (entry) => entry.daemonPromptId === promptId,
          );
          let lastCallIndex = -1;
          for (const [index, entry] of turnRecords.entries()) {
            if (
              entry.type === 'assistant' &&
              entry.message?.parts?.some((part) => part.functionCall)
            ) {
              lastCallIndex = index;
            }
          }
          if (lastCallIndex < 0) {
            throw new Error(
              'Recovered Runtime turn has no journaled tool call.',
            );
          }
          const parkedRound = new Set(
            turnRecords.slice(lastCallIndex + 1).map((entry) => entry.uuid),
          );
          const history = modelRecords.filter(
            (entry) =>
              (entry.type === 'system' ||
                settledPrompts.has(entry.daemonPromptId) ||
                (entry.daemonPromptId === promptId &&
                  !parkedRound.has(entry.uuid))) &&
              !isExcludedHostedRecord(entry, unanswered),
          );
          const resumeParts = turnRecords
            .slice(lastCallIndex + 1)
            .filter((entry) => entry.type === 'tool_result')
            .flatMap((entry) => entry.message?.parts ?? []);
          return { history, resumeParts };
        };
        // An agent wait that never folded may legitimately hold no tool
        // result yet (#13708) — the fold itself produces it below, so the
        // no-results guard runs only after the resume arm has had its say.
        // 日本語
        // 一度も畳み込まれていないエージェント待ちは、正当にまだツール結果を 1 つも持たないことがある（#13708）—
        // 結果は下の畳み込み自体が生成するので、「結果なし」ガードは再開分岐の処理が済んだ後にだけ実行する。
        let { history, resumeParts } = deriveRound(unanswered);
        let parentUuid = projected.at(-1)?.uuid ?? null;
        const messageRecord = (
          type: 'assistant' | 'tool_result',
          parts: Part[],
          model: string,
          identity?: Pick<
            ChatRecord,
            'uuid' | 'timestamp' | 'clientInitiatedSkills'
          >,
        ) =>
          record(session, sessionId, type, parentUuid, {
            daemonPromptId: promptId,
            model,
            message: { role: type === 'assistant' ? 'model' : 'user', parts },
            ...identity,
          });
        const deltas = new HostedTextDeltaStream(session.managed, promptId);
        const commit = async (
          type: 'assistant' | 'tool_result',
          parts: Part[],
          model: string,
          identity?: Pick<
            ChatRecord,
            'uuid' | 'timestamp' | 'clientInitiatedSkills'
          >,
          diagnostics?: readonly ManagedInvocationObservation[],
        ) => {
          const message = messageRecord(type, parts, model, identity);
          if (type === 'assistant') {
            const streamed = deltas.takeMessageId();
            if (streamed !== undefined) message.uuid = streamed;
          }
          await session.managed.sink.write(message, diagnostics);
          parentUuid = message.uuid;
          return message.uuid;
        };
        const workspaceContext: HostedWorkspaceContextSlot = {
          read: () => session.workspaceContext,
          write: (context) => {
            session.workspaceContext = context;
          },
          invalidate: () => {
            session.workspaceContext = undefined;
          },
        };
        // 【補足】復旧ターン用のツールターン。構成は turn.ts の executeHostedTurn() とほぼ同じだが、
        // こちらは必ずツールプロファイル＋ブローカー付き（上で確認済み）で、Hook は無い前提（Hook 付きは 409）。
        toolTurn = new HostedWorkspaceToolTurn(
          brokerOptions,
          session.managed,
          harness,
          promptId,
          commit,
          (type, parts, model) =>
            Buffer.byteLength(
              JSON.stringify(messageRecord(type, parts, model)),
            ) <= HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes,
          session.publication,
          session.shell,
          await hostedApprovalForTurn(session, promptId),
          {
            memory: session.memory,
            memoryOnly: !session.toolProfile,
            mcp: session.mcp,
            clientFiles: session.clientFiles,
            skills: session.skills,
            extensionConfig: session.extensionBundle
              ? {
                  revision: session.extensionBundle.configRevision,
                  packages: session.extensionBundle.packages,
                }
              : undefined,
            extensionAgents: extensionAgentsOf(session),
            allowedToolNames: session.extensionAgentTools,
            profile: session.toolProfile,
            foregroundOnly: session.foregroundOnly,
            context: workspaceContext,
            childRuns: session.childRuns,
            monitors: session.monitors,
            loops: session.loops,
            crons: session.crons,
            wakeKick: () => session.monitorWake?.kick(),
            backgroundLane: session.backgroundLane,
            childAgents: childAgentsOf(session),
            childDepth: session.childDepth,
            messages: session.messages,
            teams: session.teams,
            commands: session.commands,
            memberPlanMode: await ensureMemberPlanMode(session),
            publicPlanMode:
              (await readHostedTurnApprovalSelection(session.managed, promptId))
                ?.planMode === true,
          },
        );
        if (session.skills)
          toolTurn.setToolOutputBudget(hostedToolOutputBudget(session.cwd));
        let state: 'completed' | 'cancelled' | 'error' = 'completed';
        try {
          // The agent wait (#13708): fold every run the checkpoint still
          // owes, polling the relay ledger exactly as the live arm did, then
          // re-derive the round — the fold's own tool_result is what the
          // resume request carries.
          // 日本語
          // エージェント待ち（#13708）：チェックポイントがまだ負っているすべてのランを、生きていた分岐とまったく同じように
          // 中継台帳（relay ledger）をポーリングして畳み込み、その後ラウンドを導出し直す — 再開リクエストが運ぶのは
          // 畳み込み自身の tool_result である。
          if (
            continueAuthorization.authorization.status === 'runnable' &&
            continueAuthorization.authorization.checkpoint.agentWait !== null
          ) {
            const outstanding =
              continueAuthorization.authorization.checkpoint.agentWait.runs.filter(
                (run) => !run.consumed,
              );
            if (outstanding.length > 0) {
              await toolTurn.resumeAgentWaitRuns(
                outstanding,
                'recovered',
                abort.signal,
              );
            } else {
              // The carried all-consumed shape: the takeover owes the
              // Turn's identity to the next Turn-bound commit — restate
              // the last resolve so this handle adopts it; without it the
              // model's next Runtime batch dies as prior-activation work
              // (R2-1). The model round must never start before the
              // adoption is durable: the resolve's own read faults surface
              // as a retriable block, and an inapplicable answer is a
              // defect, never a round start (R2-9).
              // 日本語
              // 引き継がれた「すべて消費済み」の形：引き継ぎは、次のターン紐付きコミットに対してターンの同一性を負っている —
              // 最後の resolve を言い直して、このハンドルがそれを採用するようにする。これが無いと、モデルの次の Runtime
              // バッチが「以前のアクティベーションの作業」として死ぬ（R2-1）。モデルラウンドは、採用が永続化される前に
              // 決して開始してはならない：resolve 自身の読み取り障害は再試行可能なブロックとして表に出し、
              // 適用不能な応答は不具合であって、決してラウンド開始ではない（R2-9）。
              const lastRun =
                continueAuthorization.authorization.checkpoint.agentWait.runs.at(
                  -1,
                );
              if (lastRun !== undefined) {
                let adopted;
                try {
                  adopted = await harness.resolveAwaitAgent(lastRun.childRunId);
                } catch (cause) {
                  throw new HostedToolRecoveryRequiredError(cause);
                }
                if (adopted === null)
                  throw new Error(
                    'Recovered agent wait did not adopt the takeover activation.',
                  );
              }
            }
            // Outstanding or not: a crash past the last fold (the carried
            // all-consumed group) can strand sibling calls the dead loop
            // never reached — each of them still owes its model a response,
            // so the resume story answers them with the never-admitted fold.
            // The fill is replay-safe: journaled ids are skipped. The
            // answer names the interruption — nothing was cancelled here.
            // 日本語
            // 未解決かどうかにかかわらず：最後の畳み込みの後のクラッシュ（引き継がれた「すべて消費済み」グループ）は、
            // 死んだループが到達しなかった兄弟の呼び出しを取り残し得る — それぞれがまだモデルに応答を負っているので、
            // 再開処理は「受け付けられなかった」畳み込みでそれらに応答する。この穴埋めはリプレイしても安全：
            // ジャーナル済みの ID はスキップされる。応答は中断を名指す — ここでは何もキャンセルされていない。
            // 【補足】穴埋めや畳み込みで新しいレコードが書かれたら、投影し直して history / resumeParts を再導出する。
            const filled = await fillParkedRoundAgentGaps({
              managed: session.managed,
              sessionId,
              promptId,
              cwd: session.cwd,
              gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
              children: session.childAgents,
              messages: session.messages,
              skills: session.skills,
              hooks: session.hooks,
              signal: abort.signal,
              consume: (childRunId) => session.childConsumption.add(childRunId),
            });
            if (outstanding.length > 0 || filled > 0) {
              projected = await session.managed.sink.project();
              const rawRecords =
                await session.managed.sink.projectModelRecords();
              unanswered = unansweredPrompts(session, projected);
              modelRecords = normalizeHostedTurnRecords(rawRecords, unanswered);
              ({ history, resumeParts } = deriveRound(unanswered));
            }
          }
          // H4e-b3: the command wait resumes exactly like the agent wait —
          // re-enter each outstanding run's poll with what is left of its
          // bound, then the round's never-reached calls pair off.
          // 日本語
          // H4e-b3：コマンド待ちもエージェント待ちとまったく同じように再開する — 未解決の各ランのポーリングに
          // 残りの制限時間で再入し、その後ラウンド内で到達しなかった呼び出しに応答を対にする。
          if (
            continueAuthorization.authorization.status === 'runnable' &&
            continueAuthorization.authorization.checkpoint.commandWait !== null
          ) {
            const commandWait =
              continueAuthorization.authorization.checkpoint.commandWait;
            if (session.commands === undefined)
              throw new Error('Command wait checkpoint has no command funnel.');
            const outstanding = commandWait.runs.filter((run) => !run.folded);
            if (outstanding.length > 0) {
              await toolTurn.resumeCommandWaitRuns(
                outstanding,
                commandWait.holdsWorkspaceMount,
                'recovered',
                abort.signal,
              );
            } else {
              // The carried all-folded shape: restate the last resolve so
              // this handle adopts the takeover activation.
              // 日本語
              // 引き継がれた「すべて畳み込み済み」の形：最後の resolve を言い直し、このハンドルが引き継ぎの
              // アクティベーションを採用するようにする。
              const lastRun = commandWait.runs.at(-1);
              if (lastRun !== undefined) {
                let adopted;
                try {
                  adopted = await harness.resolveAwaitCommand(
                    lastRun.commandId,
                  );
                } catch (cause) {
                  throw new HostedToolRecoveryRequiredError(cause);
                }
                if (adopted === null)
                  throw new Error(
                    'Recovered command wait did not adopt the takeover activation.',
                  );
              }
            }
            const filled = await fillParkedRoundCommandGaps({
              managed: session.managed,
              sessionId,
              promptId,
              cwd: session.cwd,
              gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
              commands: session.commands,
              children: session.childAgents,
              messages: session.messages,
              signal: abort.signal,
            });
            if (outstanding.length > 0 || filled > 0) {
              projected = await session.managed.sink.project();
              const rawRecords =
                await session.managed.sink.projectModelRecords();
              unanswered = unansweredPrompts(session, projected);
              modelRecords = normalizeHostedTurnRecords(rawRecords, unanswered);
              ({ history, resumeParts } = deriveRound(unanswered));
            }
          }
          // A sibling the Runtime reconciliation does not own (a team
          // call, a background launch) is answered before the resumed round
          // reads it: by what committed when it committed before the
          // Harness died — core's orphan repair would have the model retry
          // it, and the retry redoes the work — and as never run otherwise,
          // or the pending file history's check refuses the resume.
          // 日本語
          // Runtime の調停が所有しない兄弟の呼び出し（チーム呼び出し、バックグラウンド起動）には、再開ラウンドが
          // それを読む前に応答する：ハーネスが死ぬ前にコミットされていれば、そのときコミットされた内容で — core の
          // 孤児修復はモデルにそれを再試行させ、再試行は作業をやり直してしまう — そうでなければ「実行されなかった」として。
          // さもないと保留中のファイル履歴のチェックが再開を拒否する。
          const answered = await answerResumedTurnCalls({
            session: session.managed,
            sessionId,
            cwd: session.cwd,
            promptId,
            skills: session.skills,
            hooks: session.hooks,
            children: session.childAgents,
            teams: session.teams,
            messages: session.messages,
            commands: session.commands,
          });
          if (answered > 0) {
            projected = await session.managed.sink.project();
            const rawRecords = await session.managed.sink.projectModelRecords();
            unanswered = unansweredPrompts(session, projected);
            modelRecords = normalizeHostedTurnRecords(rawRecords, unanswered);
            ({ history, resumeParts } = deriveRound(unanswered));
          }
          if (resumeParts.length === 0) {
            throw new Error(
              'Recovered Runtime turn has no journaled tool results.',
            );
          }
          if (
            continueAuthorization.authorization.status === 'runnable' &&
            (continueAuthorization.authorization.checkpoint.agentWait !==
              null ||
              (continueAuthorization.authorization.checkpoint.commandWait !==
                null &&
                !continueAuthorization.authorization.checkpoint.commandWait
                  .holdsWorkspaceMount))
          ) {
            // An agent-wait resume has no Runtime results to consume and
            // must NOT claim the Workspace mount in advance of any tool
            // work: the unconditional acquire would make the parent refuse
            // its own later foreground agent call (R2-3). A command wait is
            // the same unless its Turn held the mount, which its resume arm
            // took back already: a member shares its lead's Workspace, and
            // a mount it never held is not its to claim. The pending
            // file-history obligation dies with the Turn the terminal
            // record will close, exactly like the interrupted settle.
            // 日本語
            // エージェント待ちの再開には消費すべき Runtime 結果が無く、どのツール作業よりも先にワークスペースのマウントを
            // 要求してはならない：無条件の取得は、親が自分自身の後のフォアグラウンドのエージェント呼び出しを拒否する
            // 原因になる（R2-3）。コマンド待ちも同様だが、そのターンがマウントを保持していた場合は別で、その場合は
            // 再開分岐が既に取り戻している：メンバーはリードのワークスペースを共有しており、自分が保持したことのない
            // マウントを要求する立場にない。保留中のファイル履歴の義務は、中断された決着とまったく同様に、終端レコードが
            // 閉じるターンとともに消える。
            const savedHistory = await readHostedFileHistory(session.managed);
            if (savedHistory?.pendingTurn === promptId) {
              await commitHostedFileHistory(session.managed, {
                schemaVersion: 1,
                state: savedHistory.state,
                pendingTurn: null,
                pendingUndo: null,
              });
            }
          } else {
            // Reconcile the pending file-history obligation the recovered
            // turn left behind before inference — a text-only continuation
            // never re-acquires, so without this the marker outlives the
            // turn and wedges every later cold load.
            // 日本語
            // 復旧されたターンが残した保留中のファイル履歴の義務を、推論（inference）の前に調停する — テキストだけの
            // 継続は再取得しないので、これが無いとマーカーがターンより長生きし、以後のすべてのコールドロードを行き詰まらせる。
            try {
              await toolTurn.resumeCommittedResults(abort.signal);
            } catch (cause) {
              // A retryable Workspace acquisition refusal escapes
              // resumeCommittedResults() raw (acquire() rethrows it as-is).
              // This Turn's checkpoint still holds unconsumed Runtime
              // receipts, so settling it terminally would strand them forever
              // — classify it into the outer recovery-blocked handler, which
              // leaves the Turn re-drivable by a later takeover. Any other
              // raw escape (a transient warmup failure, …) still settles
              // terminally below: the 200 is already sent and no
              // blocked-on-recovery re-drive exists on this route for it.
              // Only a recovery-classified error keeps the outer
              // recovery-blocked handling, and a Turn settling here also
              // drops its pending file-history marker, since it never resumes
              // to reconcile it.
              // 日本語
              // 再試行可能なワークスペース取得の拒否は、resumeCommittedResults() から生のまま漏れ出る（acquire() は
              // それをそのまま再送出する）。このターンのチェックポイントはまだ未消費の Runtime 受領を保持しているので、
              // 終端として決着させるとそれらを永遠に取り残してしまう — そこで外側のリカバリーブロック用ハンドラーに
              // 分類し、後の引き継ぎがターンを再駆動できる状態に残す。それ以外の生の漏れ（一時的なウォームアップ失敗など）は
              // 引き続き下で終端として決着する：200 は既に送信済みで、このルートにはそのためのブロック後の再駆動が無い。
              // 外側のリカバリーブロック処理を維持するのはリカバリー分類されたエラーだけであり、ここで決着するターンは
              // 保留中のファイル履歴マーカーも破棄する。調停のために再開することは二度と無いからである。
              if (isRetryableWorkspaceAcquisition(cause))
                throw new HostedToolRecoveryRequiredError(cause);
              throw cause;
            }
          }
          const result = await runHostedHarnessTextTurn({
            sessionId,
            cwd,
            history,
            excludedPromptIds: unansweredPrompts(session, projected),
            classifierUserText: () => readHostedClassifierUserText(session),
            setLoopClassifier: (classify) => {
              session.loopClassify = classify;
            },
            commitCompression: async (payload) => {
              await session.managed.sink.write(
                record(session, sessionId, 'system', null, {
                  subtype: 'chat_compression',
                  systemPayload: payload,
                }),
              );
              // A compaction is fresh context: the next loop fire must
              // re-deliver the full guidance, not a dangling reminder.
              // 圧縮（compaction）後は新しいコンテキストなので、次のループ発火では宙に浮いたリマインダーではなく
              // ガイダンス全体を再配信しなければならない。
              session.loops?.resetResolverCache();
            },
            prompt: '',
            promptId,
            memory: session.memory,
            ...(session.stores
              ? {
                  userMessages: {
                    claim: async () =>
                      (await session.stores!.claimUserMessages(promptId)).map(
                        (message) => ({
                          id: `${message.id}:${message.revision}`,
                          ...parseHostedInput(message.input),
                        }),
                      ),
                    commit: async (id: string, parts: Part[]) => {
                      const message = record(
                        session,
                        sessionId,
                        'user',
                        parentUuid,
                        {
                          uuid: id,
                          daemonPromptId: promptId,
                          subtype: 'mid_turn_user_message',
                          message: { role: 'user', parts },
                        },
                      );
                      await session.managed.sink.write(message);
                      parentUuid = message.uuid;
                    },
                    commitAssistant: async (parts: Part[], model: string) => {
                      await commit('assistant', parts, model);
                    },
                  },
                }
              : {}),
            signal: abort.signal,
            workspaceContext,
            agentDefinition: session.agentDefinition,
            modelConfig: session.modelConfig,
            publicChildModelRoute: session.publicChildModelRoute,
            modelSelection: await readHostedTurnModelSelection(
              session.managed,
              promptId,
            ),
            extensionInstructions: session.extensionContext,
            agentInstructions: await readHostedAgentInstructions(
              session.agentDefinition,
              session.managed.resources,
            ),
            skills: session.skills,
            toolTurn,
            resumeFromToolResults: resumeParts,
            textDeltas: deltas,
          });
          await commit(
            'assistant',
            result.parts ?? [{ text: result.text }],
            result.model,
          );
        } catch (cause) {
          // 【補足】リカバリー必須エラーは外側の catch へ（セッションをブロックして再駆動可能に残す）。
          // それ以外は state/failureReason に分類して、下で終端レコードとして記録する。
          if (cause instanceof HostedToolRecoveryRequiredError) throw cause;
          state = abort.signal.aborted ? 'cancelled' : 'error';
          if (
            state === 'error' &&
            cause instanceof HostedImageInputUnsupportedError
          )
            failureReason = 'image_input_unsupported';
          if (state === 'error' && cause instanceof HostedModelUnavailableError)
            failureReason = 'model_unavailable';
          if (state === 'error' && cause instanceof HostedModelApiError)
            failureReason = cause.code;
          if (state === 'error') {
            const storeFailure = namedStoreFailure(cause);
            if (storeFailure !== undefined) failureReason = storeFailure;
            writeStderrLineSafe(
              `qwen serve: Hosted Harness turn ${promptId} failed: ${describeManagedError(cause)}`,
            );
          }
        }
        await toolTurn.finish();
        // #13856: same hold bookkeeping as the prompt route — the close
        // owes a drain for every Runtime a turn left held.
        // #13856：prompt ルートと同じ保持の記帳 — close は、ターンが保持したまま残したすべての Runtime の
        // ドレイン（排出）を負う。
        if (toolTurn.runtimeHeld) session.heldRuntimeTurns.add(promptId);
        await harness.settleConsumedRuntimeContinuation();
        // An interrupted drive can leave a call it committed — a team
        // write, a background launch — without its answer: the fold owes
        // it before the terminal record, or the durable settle strands
        // the orphan and the next history's orphan repair retries the work
        // under a new key. A fold refusal must not settle over unanswered
        // calls, so the Turn stays re-drivable instead.
        // 日本語
        // 中断された駆動は、コミットした呼び出し — チームへの書き込み、バックグラウンド起動 — を応答の無いまま残し得る：
        // 畳み込みは終端レコードの前にそれを負う。さもないと永続的な決着がその孤児を取り残し、次の履歴の孤児修復が
        // 新しいキーで作業を再試行してしまう。畳み込みの拒否は未応答の呼び出しの上で決着してはならないので、
        // その代わりにターンを再駆動可能なまま残す。
        if (state !== 'completed') {
          try {
            await answerRecoveredTurnCommittedCalls(
              session,
              sessionId,
              promptId,
            );
          } catch (foldCause) {
            // A fold exit names its block the way the settlement exits do
            // (#13800 R2-15): a model stage that met the store keeps its
            // name — the write latch it armed leaves the fold only
            // ManagedSessionWritesStoppedError — and otherwise the fold's
            // own cause decides.
            // 日本語
            // 畳み込みでの退出は、決着での退出と同じ方法でブロック理由に名前を付ける（#13800 R2-15）：ストア障害に当たった
            // モデル段階はその名前を保つ — それが作動させた書き込みラッチは畳み込みに ManagedSessionWritesStoppedError しか
            // 残さない — それ以外は畳み込み自身の原因で決める。
            blockRecovery(
              session,
              failureReason === 'managed_session_store_unavailable'
                ? failureReason
                : namedStoreFailure(foldCause),
            );
            writeStderrLineSafe(
              `qwen serve: Hosted Harness turn ${promptId} could not answer its committed calls: ${String(foldCause)}`,
            );
            return;
          }
        }
        await session.managed.sink.write(turnResultRecord(state));
        // A Turn that never resumes never reconciles its pending file
        // history either: retire the obligation after the terminal record
        // landed, and owe it to the next settled /prompt or close when the
        // retirement itself fails — completing here cannot be recorded as
        // an error, and a marker owed by a settled Turn must still
        // retire eventually, or every later cold load is refused.
        // 日本語
        // 再開しないターンは保留中のファイル履歴を調停することもない：終端レコードが着地した後に義務を退役させ、
        // 退役自体が失敗したら、次に決着する /prompt か close にそれを負わせる — ここでの完了をエラーとして記録する
        // ことはできず、決着済みターンが負うマーカーもいずれは退役しなければならない。さもないと以後のすべての
        // コールドロードが拒否される。
        if (state !== 'completed') {
          try {
            await dropPendingHostedFileHistoryTurn(session.managed, promptId);
          } catch (cause) {
            session.fileHistoryOwed = promptId;
            writeStderrLineSafe(
              `qwen serve: Hosted Harness file-history retirement of settled Turn ${promptId} failed; it stays owed: ${String(cause)}`,
            );
          }
        }
        // H4b: a redriven turn that consumed child-agent tool results owes
        // the same consumption flush as executeHostedTurn — without it the
        // parent's run settles while its commits never land.
        // 日本語
        // H4b：子エージェントのツール結果を消費した再駆動ターンは、executeHostedTurn と同じ消費フラッシュを負う —
        // これが無いと、親のランは決着するのに、その（消費の）コミットが決して着地しない。
        if (
          state === 'completed' &&
          session.childAgents &&
          session.childConsumption.size > 0
        ) {
          // The settlement above is already durable: a rejected consume
          // commit must not turn this completed turn into a reported
          // failure. The failing id — and every id after it — stays owed
          // for the next completed turn or recovery.
          // 日本語
          // 上の決着は既に永続化されている：消費コミットが拒否されても、この完了ターンを失敗として報告してはならない。
          // 失敗した ID — とそれ以降のすべての ID — は、次の完了ターンかリカバリーまで負債として残る。
          try {
            const consumed = [...session.childConsumption].sort();
            for (const childRunId of consumed) {
              await session.childAgents.markConsumed(childRunId);
              session.childConsumption.delete(childRunId);
            }
          } catch (cause) {
            writeStderrLineSafe(
              'qwen serve: Hosted acceptance consumption faltered (owed ids kept): ' +
                String(cause),
            );
          }
        }
      } catch (cause) {
        // 【補足】外側の catch。(a) リカバリー必須エラー → セッションをブロック。子台帳のリカバリーが必要な場合は
        // recoveryCancelPromptId を立て、cancel ルートだけがこのターンを扱えるようにする。
        // (b) それ以外（終端書き込みなどの失敗）→ 畳み込み → error 終端の書き込みを再試行し、それも失敗ならブロック。
        if (cause instanceof HostedToolRecoveryRequiredError) {
          if (cause instanceof HostedChildLedgerRecoveryRequiredError) {
            session.recoveryCancelPromptId = promptId;
            session.blocked = true;
          } else {
            session.recoveryCancelPromptId = undefined;
            blockOnTurnRecovery(session, promptId, cause);
          }
          // A new recovery must drive the parked Turn, even at the same checkpoint.
          // 新しいリカバリーは、同じチェックポイントであっても駐車中のターンを駆動しなければならない。
          // 【補足】そのため admissions から削除し、同じ recoveryDigest の再送が「受付済み」として素通りしないようにする。
          if (
            session.recoveryCancelPromptId === promptId ||
            session.runtimeRecoveryPromptId === promptId
          )
            session.admissions.delete(promptId);
          writeStderrLineSafe(
            `qwen serve: Hosted Harness turn ${promptId} is recovery blocked: ${String(cause.cause)}`,
          );
          return;
        }
        // The terminal write (and toolTurn.finish() / the continuation
        // consumption flush) sits outside the model-stage catch above: a
        // store failure thrown from them lands here with failureReason
        // still at its 'error' initial value. Classify the original cause
        // once so the fallback record and the status surface keep the name
        // (#13800 P2). It runs ahead of the fold below, so a fold exit
        // names its block too (#13800 R2-15).
        // An already-named failure (a model-route one) keeps its name: only
        // the generic value is reclassified, as executeHostedTurn does.
        // 日本語
        // 終端書き込み（と toolTurn.finish() / 継続の消費フラッシュ）は上のモデル段階の catch の外にある：そこから投げられた
        // ストア障害は、failureReason が初期値 'error' のままここに来る。元の原因を一度分類し、フォールバックのレコードと
        // ステータス表示がその名前を保つようにする（#13800 P2）。これは下の畳み込みより先に実行されるので、畳み込みでの
        // 退出もブロック理由に名前を付けられる（#13800 R2-15）。
        // 既に名前の付いた失敗（モデル経路のもの）はその名前を保つ：executeHostedTurn と同様に、汎用値だけを再分類する。
        const storeFailure = namedStoreFailure(cause);
        if (storeFailure !== undefined && failureReason === 'error')
          failureReason = storeFailure;
        // A block this arm leaves is named by whichever of the turn, its
        // outer cause or the failing write met the store (#13800).
        // この分岐が残すブロックは、ターン・その外側の原因・失敗した書き込みのうち、ストア障害に当たったものの名前を
        // 付ける（#13800）。
        const blockStoreFailure = (blockCause: unknown) =>
          failureReason === 'managed_session_store_unavailable'
            ? failureReason
            : (storeFailure ?? namedStoreFailure(blockCause));
        // The happy-path settle answers the drive's committed sibling calls
        // before the terminal record; this compensating arm owes the same
        // fold, or the durable settle strands a committed team/task call
        // nobody ever answers. The fold gets its own try: a fold refusal is
        // not an ambiguous terminal-write failure — the Turn stays
        // re-drivable rather than settling over unanswered calls.
        // 日本語
        // 正常系の決着は、終端レコードの前に駆動のコミット済み兄弟呼び出しに応答する。この補償分岐も同じ畳み込みを負う。
        // さもないと永続的な決着が、誰も応答しないコミット済みのチーム/タスク呼び出しを取り残す。畳み込みには専用の try を
        // 与える：畳み込みの拒否は曖昧な終端書き込みの失敗ではない — ターンは未応答の呼び出しの上で決着するのではなく、
        // 再駆動可能なまま残る。
        try {
          await answerRecoveredTurnCommittedCalls(session, sessionId, promptId);
        } catch (foldCause) {
          blockRecovery(session, blockStoreFailure(foldCause));
          writeStderrLineSafe(
            `qwen serve: Hosted Harness turn ${promptId} could not answer its committed calls: ${String(foldCause)}`,
          );
          return;
        }
        try {
          await session.managed.sink.write(turnResultRecord('error'));
          // The direct settle above retired the pending file-history marker
          // after its terminal record; the compensating path settles the
          // same deadline, so it retires the marker the same way.
          // 上の直接の決着は、終端レコードの後に保留中のファイル履歴マーカーを退役させた。補償経路も同じ期限で決着するので、
          // 同じ方法でマーカーを退役させる。
          try {
            await dropPendingHostedFileHistoryTurn(session.managed, promptId);
          } catch (dropCause) {
            session.fileHistoryOwed = promptId;
            writeStderrLineSafe(
              `qwen serve: Hosted Harness file-history retirement of settled Turn ${promptId} failed; it stays owed: ${String(dropCause)}`,
            );
          }
        } catch (settleCause) {
          // The fallback terminal write couldn't commit either: keep the
          // named store failure for the status surface (#13800), whichever
          // of the turn, its outer cause or the settlement met the store.
          // フォールバックの終端書き込みもコミットできなかった：ターン・その外側の原因・決着のうちストア障害に
          // 当たったものについて、ステータス表示用の名前付きストア障害を保持する（#13800）。
          blockRecovery(session, blockStoreFailure(settleCause));
          writeStderrLineSafe(
            `qwen serve: Hosted Harness turn ${promptId} could not settle: ${String(settleCause)}`,
          );
        }
      } finally {
        // Clear availability before the unbounded publisher drain, per the
        // discipline in executeHostedTurn. A recovery-blocked exit keeps the
        // adopted lease held: the parked Turn still owns it, and a release
        // would persist RELEASED, wedging the later takeover's same-identity
        // re-acquire on runtime_session_not_acquirable. Every arm that parks
        // the re-drive blocked hands its Workspace mount back here, the way
        // the prompt route's turn does (#13800).
        // 日本語
        // executeHostedTurn の規律どおり、上限の無いパブリッシャーのドレインより前に可用性を解除する。リカバリーブロックでの
        // 退出は採用したリースを保持し続ける：駐車中のターンがまだそれを所有しており、解放すると RELEASED が永続化され、
        // 後の引き継ぎによる同一 ID の再取得が runtime_session_not_acquirable で行き詰まる。再駆動をブロック状態で駐車させる
        // すべての分岐は、prompt ルートのターンと同様に、ここでワークスペースのマウントを返す（#13800）。
        if (!session.blocked) releaseRecoveredRuntime(session);
        else await toolTurn?.releaseForRecoveryBlock();
        session.active = undefined;
        noteSessionActivity(session);
        void toolTurn?.close().catch((cause: unknown) => {
          session.runtimeRecoveryPromptId = undefined;
          session.blocked = true;
          writeStderrLineSafe(
            `qwen serve: Hosted Shell publisher cleanup failed: ${String(cause)}`,
          );
        });
      }
    })();
  });

  // 【補足】復旧ターンのキャンセルルート。continue と同様の前提チェック・冪等再送対応をした上で、
  //   1. 公開子エージェントのソースを停止（stopPublicChildSource）。
  //   2. 駐車中の Runtime 実行（シェルなど）を停止し、エージェント待ち/コマンド待ちのランをキャンセル決着させる。
  //   3. 確定済み呼び出しへの応答を畳み込み、cancelled の終端レコードを書く。
  // 「止めたと証明できない」限り終端を書かず、409（再試行可能）で拒否する方針。
  app.post('/session/:id/managed-runtime/cancel', async (req, res) => {
    const session = identity(req, sessions);
    if (!session) return error(res, 404, 'hosted_session_not_found');
    if (session.mcpClosing) return error(res, 409, 'hosted_session_closing');
    if (session.mcpBusy || session.mcpRecovering)
      return error(res, 409, 'hosted_mcp_operation_active');
    if (session.hooks) return error(res, 409, 'hosted_hook_recovery_required');
    const request = recoveryRequest(req);
    if (!request) return error(res, 400, 'invalid_managed_runtime_recovery');
    const { promptId, checkpointId, activationId } = request;
    if (session.blocked && session.recoveryCancelPromptId !== promptId) {
      // A retry-inviting refusal: keep an adopted lease owed with the
      // still-READY identity — the next takeover re-acquires it
      // idempotently, while a release would persist RELEASED and wedge
      // every retry with runtime_session_not_acquirable.
      // 日本語
      // 再試行を促す拒否：採用したリースはまだ READY の ID のまま負債として保持する — 次の引き継ぎがそれを冪等に
      // 再取得するが、解放すると RELEASED が永続化され、以後のすべての再試行が runtime_session_not_acquirable で行き詰まる。
      return error(
        res,
        409,
        'hosted_turn_recovery_required',
        hostedTurnBusyReason(session),
      );
    }
    // A cancellation whose reply was lost is replayed by the coordinator: it
    // must get the watermark it was admitted at, running or settled — the
    // same contract the continue route documents.
    // 日本語
    // 応答を失ったキャンセルはコーディネーターが再送する：実行中でも決着済みでも、受付時の透かしを返さなければならない —
    // continue ルートに記したのと同じ契約である。
    const recoveryDigest = `recovery:${checkpointId}:${activationId}`;
    const admittedCancel = session.admissions.get(promptId);
    if (admittedCancel?.digest === recoveryDigest) {
      await stopPublicChildSource(session, promptId);
      if (!session.active && session.runtimeLeaseHeld?.promptId === promptId)
        releaseRecoveredRuntime(session);
      res.status(200).json({
        accepted: true,
        promptId,
        lastEventId: admittedCancel.lastEventId,
        eventEpoch: epoch,
      });
      return;
    }
    if (session.active) return error(res, 409, 'hosted_turn_active');
    // A redriven cancellation carries its load-time identity, but the
    // checkpoint may legitimately have advanced underneath: an earlier
    // attempt settled the executions and then failed before the terminal
    // record. The coordinator never re-loads an attached Session, so the
    // fence is the activation plus the unsettled Turn — admit those against
    // the current checkpoint instead of refusing the only retry there is.
    // 日本語
    // 再駆動されたキャンセルはロード時の同一性を運ぶが、その下でチェックポイントが正当に前進していることがある：
    // 以前の試行が実行を決着させた後、終端レコードの前に失敗した場合である。コーディネーターは接続済みのセッションを
    // 再ロードしないので、フェンスは「アクティベーション＋未決着ターン」である — 唯一の再試行を拒否するのではなく、
    // 現在のチェックポイントに対してそれらを受け付ける。
    // 【補足】そのため continue の matchesRecovery() と違い、checkpointId の一致は要求しない。
    const attachedToUnsettled =
      session.managed.activation.activationId === activationId &&
      unsettledPromptId(session) === promptId;
    if (!attachedToUnsettled) {
      if (
        hasAcceptedInput(session, promptId) &&
        !unsettledInputs(session).has(promptId)
      ) {
        await stopPublicChildSource(session, promptId);
        if (settledReplay(session, promptId, res)) {
          if (session.runtimeLeaseHeld?.promptId === promptId)
            releaseRecoveredRuntime(session);
          return;
        }
      }
      // A foreign-epoch cancel against a stranger's or settled Turn is not a
      // teardown: keep the lease owed and re-acquirable — the same owed
      // discipline as the refusals above. Only a genuinely settled replay
      // hands it back.
      // 日本語
      // 他人のターンや決着済みターンに対する別エポックのキャンセルは、後片付け（teardown）ではない：リースは負債として
      // 再取得可能なまま保持する — 上の拒否と同じ負債の規律である。それを返却するのは、本当に決着済みのリプレイだけである。
      return error(res, 409, 'hosted_recovery_identity_mismatch');
    }
    const sessionId = req.params['id'];
    // Symmetric with the continue route: without the tool profile or the
    // Broker there is no way to prove the parked executions stopped.
    // continue ルートと対称：ツールプロファイルかブローカーが無ければ、駐車中の実行が停止したことを証明する手段が無い。
    if (!session.toolProfile || !brokerOptions) {
      return error(
        res,
        409,
        'hosted_turn_recovery_required',
        'recovery_unsupported',
      );
    }
    // A checkpoint whose authorization is no longer readable cannot prove
    // its parked executions; refuse like the load path instead of settling
    // a cancellation nothing verified. That read failure is not a
    // `not_runnable` state, so it is named separately and logged.
    // 日本語
    // 認可がもう読めないチェックポイントは、駐車中の実行を証明できない。何も検証していないキャンセルを決着させるのではなく、
    // ロード経路と同様に拒否する。その読み取り失敗は `not_runnable` 状態ではないので、別の名前を付けてログに残す。
    const cancelAuthorization = await session.managed.authority
      .harnessRunAuthorization()
      .then(
        (authorization) => ({ ok: true as const, authorization }),
        (cause) => ({ ok: false as const, cause }),
      );
    if (identity(req, sessions) !== session)
      return error(res, 404, 'hosted_session_not_found');
    if (session.mcpClosing) return error(res, 409, 'hosted_session_closing');
    if (session.mcpBusy || session.mcpRecovering)
      return error(res, 409, 'hosted_mcp_operation_active');
    if (session.active) return error(res, 409, 'hosted_turn_active');
    if (!cancelAuthorization.ok) {
      writeStderrLineSafe(
        `qwen serve: Hosted Session ${sessionId} cancel: run authorization could not be read: ${sanitizeDaemonLogLine(String(cancelAuthorization.cause))}`,
      );
      // Retry-inviting refusal: keep the adopted lease owed (see the
      // blocked refusal above).
      // 再試行を促す拒否：採用したリースは負債として保持する（上のブロック時の拒否を参照）。
      return error(
        res,
        409,
        'hosted_turn_recovery_required',
        'authorization_unreadable',
      );
    }
    if (cancelAuthorization.authorization.status !== 'runnable') {
      const unusable = cancelAuthorization.authorization;
      writeStderrLineSafe(
        `qwen serve: Hosted Session ${sessionId} cancel: run authorization not runnable: ${harnessAuthorizationDetail(unusable)}`,
      );
      // Retry-inviting refusal: keep the adopted lease owed (see the
      // blocked refusal above).
      // 再試行を促す拒否：採用したリースは負債として保持する（上のブロック時の拒否を参照）。
      return error(res, 409, 'hosted_turn_recovery_required', 'not_runnable');
    }
    // The async arm is a closure: property narrowing on
    // cancelAuthorization.authorization does not reach it, so pin the
    // runnable authorization the guards above established.
    // 日本語
    // 非同期分岐はクロージャーである：cancelAuthorization.authorization に対するプロパティの型の絞り込み（narrowing）は
    // そこまで届かないので、上のガードが確立した runnable の認可をローカル定数に固定する。
    // 【補足】TypeScript は if で status === 'runnable' を確認すると型を絞り込むが、後で実行されるコールバック内では
    // 値が変わり得るとみなして絞り込みを解除する。const に取っておけば絞り込まれた型のまま使える。
    const cancelRunnable = cancelAuthorization.authorization;
    await stopPublicChildSource(session, promptId);
    // The child fence yields; another recovery may have claimed or settled it.
    // 子フェンス（stopPublicChildSource の await）で制御を譲ったので、その間に別のリカバリーがこのターンを取得したり
    // 決着させたりしたかもしれない。
    // 【補足】そのため以下で identity・ブロック状態・admissions・active・未決着 promptId・チェックポイントを再確認する。
    if (identity(req, sessions) !== session)
      return error(res, 404, 'hosted_session_not_found');
    if (session.mcpClosing) return error(res, 409, 'hosted_session_closing');
    if (session.mcpBusy || session.mcpRecovering)
      return error(res, 409, 'hosted_mcp_operation_active');
    if (session.blocked && session.recoveryCancelPromptId !== promptId)
      return error(
        res,
        409,
        'hosted_turn_recovery_required',
        hostedTurnBusyReason(session),
      );
    const concurrentCancel = session.admissions.get(promptId);
    if (concurrentCancel?.digest === recoveryDigest) {
      if (!session.active && session.runtimeLeaseHeld?.promptId === promptId)
        releaseRecoveredRuntime(session);
      res.status(200).json({
        accepted: true,
        promptId,
        lastEventId: concurrentCancel.lastEventId,
        eventEpoch: epoch,
      });
      return;
    }
    if (session.active) return error(res, 409, 'hosted_turn_active');
    if (unsettledPromptId(session) !== promptId) {
      if (settledReplay(session, promptId, res)) {
        if (session.runtimeLeaseHeld?.promptId === promptId)
          releaseRecoveredRuntime(session);
        return;
      }
      return error(res, 409, 'hosted_recovery_identity_mismatch');
    }
    if (
      session.managed.activation.activationId !== activationId ||
      session.managed.authority.latestCheckpoint?.checkpointId !==
        cancelRunnable.checkpoint.identity.checkpointId
    )
      return error(res, 409, 'hosted_recovery_identity_mismatch');
    session.admissions.set(promptId, {
      digest: recoveryDigest,
      lastEventId: session.managed.authority.committedSequence,
    });
    // There is no snapshot to consume anymore: the re-answer recomputes
    // from the attached state, so nothing in the admission can damage a
    // later redrive (D6).
    // 日本語
    // 消費すべきスナップショットはもう無い：再応答は接続済みの状態から再計算するので、受付の中身が後の再駆動を
    // 損なうことはあり得ない（D6）。
    // 【補足】continue と違い、cancel の 200 応答は決着処理が終わってから（下の async 内で）返す。
    session.active = { promptId, digest: '', abort: new AbortController() };
    void (async () => {
      // The checkpoint moved the moment the parked executions journaled
      // cancelled, so a failure anywhere after that point can no longer be
      // re-driven against the same recovery identity — the failure handling
      // below keys on it, not on the failing step.
      // 日本語
      // 駐車中の実行が cancelled としてジャーナルされた瞬間にチェックポイントは動くので、その時点以降のどこかで失敗すると、
      // もう同じリカバリー同一性に対して再駆動できない — 下の失敗処理は、失敗したステップではなくこれをキーにする。
      let settledDurable = false;
      // Executions the stop accepted on the Broker's terminal fence alone:
      // their journal entry must stay honest (no stop was observed), on the
      // first settle and on a compensating retry alike.
      // 日本語
      // ブローカーの終端フェンスだけを根拠に停止を受け入れた実行：そのジャーナル項目は正直なままでなければならない
      // （停止は観測されていない）。最初の決着でも、補償のための再試行でも同様である。
      let unobserved: ReadonlySet<string> | undefined;
      let broker: HostedWorkspaceBroker | undefined;
      try {
        // The phase-shape invariants decide the two settlement shapes
        // outright (R1-51): the agent wait's park names outstanding runs
        // to fold, the carried all-consumed shape names none — either way
        // the round pairs off — while no group means the Runtime park.
        // 日本語
        // フェーズ形状の不変条件が、2 つの決着形状をそのまま決める（R1-51）：エージェント待ちの駐車は畳み込むべき未解決ランを
        // 名指し、引き継がれた「すべて消費済み」の形は何も名指さない — どちらにせよラウンドは対になる — 一方、グループが
        // 無ければ Runtime の駐車を意味する。
        // 【補足】分岐は 3 つ: commandWait あり（コマンド待ち）/ agentWait あり（エージェント待ち）/
        // どちらも無し（Runtime 実行＝シェルなどの駐車。ブローカー経由で停止させる）。
        const agentWait = cancelRunnable.checkpoint.agentWait;
        const commandWait = cancelRunnable.checkpoint.commandWait;
        if (commandWait !== null) {
          // H4e-b3's own mirror of the agent-wait cancellation: the
          // outstanding command runs answer by what their journal
          // committed (decision 14), the resolve moves the checkpoint
          // past the wait, and the round's never-reached calls pair off
          // from the same journal — no Broker binding ever exists to stop.
          // 日本語
          // エージェント待ちキャンセルの H4e-b3 版の鏡像：未解決のコマンドランは、そのジャーナルがコミットした内容で応答し
          // （決定 14）、resolve がチェックポイントを待ちの先へ進め、ラウンド内で到達しなかった呼び出しは同じジャーナルから
          // 対になる — 停止すべきブローカーのバインディングは一切存在しない。
          // 【補足】commands が無い場合は、切り離した async 内で active を解除してから例外を投げている。
          // この例外は外側の try/catch には届かず（未処理の Promise 拒否になる）、処理はそのまま後続へ進む点に注意。
          // 【推測】コマンド待ちのチェックポイントがあるなら commands は必ず存在する前提で、到達しない防御コード。
          if (session.commands === undefined) {
            void (async () => {
              session.active = undefined;
              noteSessionActivity(session);
              throw new Error('Command wait checkpoint has no command funnel.');
            })();
          } else {
            const outstanding = commandWait.runs.filter((run) => !run.folded);
            if (outstanding.length > 0) {
              await settleCancelledCommandWaitRuns({
                managed: session.managed,
                sessionId,
                promptId,
                cwd: session.cwd,
                runs: outstanding,
                commands: session.commands,
              });
            }
            const cancelCommandFillAbort = new AbortController();
            cancelCommandFillAbort.abort();
            await fillParkedRoundCommandGaps({
              managed: session.managed,
              sessionId,
              promptId,
              cwd: session.cwd,
              gapText: HOSTED_AGENT_CALL_NOT_ADMITTED_TEXT,
              commands: session.commands,
              children: session.childAgents,
              messages: session.messages,
              signal: cancelCommandFillAbort.signal,
            });
          }
        } else if (agentWait !== null) {
          // The agent wait (#13708): no Runtime executions exist to stop or
          // settle — each outstanding run is folded as the abandoned answer
          // the live arm itself would have written, and the resolve moves
          // the checkpoint past the wait so the terminal record can land.
          // 日本語
          // エージェント待ち（#13708）：停止・決着すべき Runtime 実行は存在しない — 未解決の各ランは、生きていた分岐自身が
          // 書いたであろう「放棄（abandoned）」の応答として畳み込まれ、resolve がチェックポイントを待ちの先へ進めて
          // 終端レコードが着地できるようにする。
          const outstanding = agentWait.runs.filter((run) => !run.consumed);
          if (outstanding.length > 0) {
            await settleCancelledAgentWaitRuns({
              managed: session.managed,
              sessionId,
              promptId,
              cwd: session.cwd,
              runs: outstanding,
            });
          }
          // Outstanding or not: the round's never-reached calls pair off
          // the same way the Runtime family's cancellation settles its
          // pending items — no unpaired functionCall survives into a later
          // Turn's history. A crash past the last fold can strand sibling
          // calls the all-consumed group no longer names. A cancelled
          // takeover never waits on an admitted foreground orphan either:
          // the abandoned-wait fold is the live arm's own answer for an
          // aborted wait — pre-aborting here settles at once while the
          // child keeps its ledger, instead of holding the cancel (and its
          // HTTP reply) hostage to the orphan's terminal (R2-2).
          // 日本語
          // 未解決かどうかにかかわらず：ラウンド内で到達しなかった呼び出しは、Runtime 系のキャンセルが保留項目を決着させるのと
          // 同じ方法で対になる — 対の無い functionCall が後のターンの履歴に生き残ることは無い。最後の畳み込みの後のクラッシュは、
          // 「すべて消費済み」グループがもう名指さない兄弟の呼び出しを取り残し得る。キャンセルされた引き継ぎは、受け付けられた
          // フォアグラウンドの孤児を待つこともない：放棄された待ちの畳み込みは、中断された待ちに対する生きていた分岐自身の
          // 応答である — ここで事前に中断しておけば、子は台帳を保持したまま即座に決着し、キャンセル（とその HTTP 応答）を
          // 孤児の終端の人質にしない（R2-2）。
          // 【補足】生成直後に abort() した AbortController を渡すのは「待たずに即決着せよ」という指示の意図。
          const cancelFillAbort = new AbortController();
          cancelFillAbort.abort();
          await fillParkedRoundAgentGaps({
            managed: session.managed,
            sessionId,
            promptId,
            cwd: session.cwd,
            gapText: HOSTED_AGENT_CALL_NOT_ADMITTED_TEXT,
            children: session.childAgents,
            messages: session.messages,
            signal: cancelFillAbort.signal,
            consume: (childRunId) => session.childConsumption.add(childRunId),
          });
        } else {
          // A retried cancel recomputes the stop from Broker state, but a
          // record reclaimed between attempts then certifies as
          // already-stopped. Accumulate the unobserved ids on the Session so
          // the retry cannot downgrade them to a witnessed stop — including
          // the ids a stop counted before throwing, which its return value
          // would have discarded.
          // 日本語
          // 再試行されたキャンセルはブローカーの状態から停止を再計算するが、試行の間に回収されたレコードは「既に停止済み」として
          // 認定されてしまう。そこで未観測の ID をセッション上に蓄積し、再試行がそれらを「目撃された停止」に格下げできないように
          // する — 停止処理が例外を投げる前に数えた ID（戻り値なら捨てられていたもの）も含めて。
          // 【補足】finally で persistRecoveryUnobserved() を呼び、例外時でも蓄積結果をセッションに保存する。
          const carried = new Set(session.recoveryUnobserved?.get(promptId));
          let stopped: Awaited<ReturnType<typeof stopParkedRuntimeExecutions>>;
          try {
            stopped = await stopParkedRuntimeExecutions({
              session: session.managed,
              promptId,
              brokerOptions,
              carryUnobservedInto: carried,
            });
          } finally {
            persistRecoveryUnobserved(session, promptId, carried);
          }
          broker = stopped.broker;
          unobserved = carried;
          // Settle the parked executions as cancelled so the terminal record
          // can move the checkpoint past the durable wait instead of wedging
          // the session on its next prompt.
          // 日本語
          // 駐車中の実行を cancelled として決着させ、終端レコードがチェックポイントを永続的な待ちの先へ進められるようにする。
          // さもないとセッションは次のプロンプトで行き詰まる。
          const settleFromCheckpointId =
            session.managed.authority.latestCheckpoint?.checkpointId;
          try {
            const settleOutcome = await settleParkedTurnCancelled({
              session: session.managed,
              sessionId,
              cwd: session.cwd,
              promptId,
              unobserved,
              broker,
              shell: session.shell,
            });
            if (settleOutcome === 'not-runnable')
              throw new Error(
                'Cancelled settle cannot verify the park (authorization not runnable).',
              );
            // A resolved settle is not proof by itself: only a settle that
            // journaled — or a noop whose recovery identity already moved —
            // may license the terminal record below.
            // 日本語
            // 解決した決着はそれだけでは証明にならない：ジャーナルに記録した決着 — またはリカバリー同一性が既に動いている
            // noop — だけが、下の終端レコードを許可できる。
            settledDurable =
              settleOutcome === 'settled' ||
              !matchesRecovery(
                session,
                promptId,
                settleFromCheckpointId,
                activationId,
              );
          } catch (cause) {
            // The checkpoint moves inside the settle, one resolveAwaitRuntime
            // at a time: a partially applied settle no longer reads like the
            // identity this drive started from, and only that read — never the
            // request's load-time checkpointId, which the admission fence
            // deliberately admitted possibly stale — can tell a re-drivable
            // miss from an irrevocable movement.
            // 日本語
            // チェックポイントは決着の内部で、resolveAwaitRuntime 1 回ごとに動く：部分的に適用された決着は、この駆動が
            // 開始した同一性のようには読めなくなる。そして再駆動可能な失敗と取り消し不能な移動を区別できるのはその読み取り
            // だけである — 受付フェンスが意図的に古い可能性を許して受け入れた、要求のロード時 checkpointId では決してない。
            settledDurable = !matchesRecovery(
              session,
              promptId,
              settleFromCheckpointId,
              activationId,
            );
            throw cause;
          }
        }
        // A Runtime park's non-Runtime siblings (a team call, a background
        // launch) that committed before the Harness died are answered by
        // what committed; the settlements above answer only what they own.
        // 日本語
        // Runtime 駐車の非 Runtime 兄弟（チーム呼び出し、バックグラウンド起動）で、ハーネスが死ぬ前にコミットされたものは、
        // コミットされた内容で応答する。上の決着処理は、自分が所有するものにしか応答しない。
        await answerRecoveredTurnCommittedCalls(session, sessionId, promptId);
        // Whatever shape the wait was in, its round is fully answered now:
        // the folds above landed (or the journaled proof they were never
        // owed), so only the terminal record below settles the Turn.
        // The cancelled Turn never continues, so its pending file-history
        // obligation dies with it — keep the snapshots, drop the marker, or
        // every later load stays refused.
        // 日本語
        // 待ちがどの形であっても、そのラウンドは今や完全に応答済みである：上の畳み込みが着地した（あるいはそれらが
        // 負われていなかったというジャーナル上の証明がある）ので、ターンを決着させるのは下の終端レコードだけである。
        // キャンセルされたターンは二度と継続しないので、その保留中のファイル履歴の義務もともに消える — スナップショットは残し、
        // マーカーを捨てる。さもないと以後のすべてのロードが拒否されたままになる。
        await dropPendingHostedFileHistoryTurn(session.managed, promptId);
        await session.managed.sink.write(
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
        // The recovered Turn settled, so /prompt stops refusing the Session.
        // The refusal stays armed on the retryable failure path, where the
        // coordinator's retry re-drives the same Turn.
        // 日本語
        // 復旧されたターンが決着したので、/prompt はこのセッションを拒否しなくなる。再試行可能な失敗経路では拒否は
        // 有効なまま残り、コーディネーターの再試行が同じターンを再駆動する。
        session.recoveredTurn = undefined;
        session.recoveryUnobserved?.delete(promptId);
        // The original owner's Runtime Session keeps the Workspace lease
        // pinned; the passive takeover adopted it on load. Release only
        // after the terminal record is durable: the release persists
        // RELEASED (a same-identity re-acquire then conflicts forever), so a
        // failure between release and settle would wedge the Turn without a
        // retry, while a stranded READY lease is re-acquired idempotently.
        // It must also stay after the stop loop: the Broker refuses with
        // runtime_session_busy while an execution is active. An agent wait
        // never held one — its recovery acquires nothing (acquiredRuntime
        // false), so there is no lease to hand back here.
        // 日本語
        // 元の所有者の Runtime セッションはワークスペースのリースを固定したままで、受動的な引き継ぎがロード時にそれを採用した。
        // 解放は終端レコードが永続化された後でのみ行う：解放は RELEASED を永続化する（以後、同一 ID の再取得は永遠に競合する）
        // ので、解放と決着の間で失敗すると再試行の無いままターンが行き詰まる。一方、取り残された READY のリースは冪等に
        // 再取得できる。解放は停止ループの後でなければならない：実行が有効な間、ブローカーは runtime_session_busy で拒否する。
        // エージェント待ちはリースを保持したことが無い — そのリカバリーは何も取得しない（acquiredRuntime が false）ので、
        // ここで返すリースは無い。
        // 【補足】handedBack: 解放成功（または解放済みとみなせる）なら true。失敗時はリースを「負債」として session に記録し、
        // 後のリプレイ・決着済み /prompt・close で再試行させる。
        const releaseBroker = broker;
        const handedBack =
          releaseBroker === undefined ||
          (session.mcp &&
            releaseBroker.runtimeSessionId !== hostedRuntimeSessionId(promptId))
            ? false
            : await releaseBroker.release().then(
                () => true,
                (cause: unknown) => {
                  if (releaseIsSatisfied(cause)) return true;
                  // The Turn is already durable, so a handback failure must
                  // not refuse an answered cancellation. Leave the lease
                  // owed; later replays and the session close retry it.
                  // ターンは既に永続化されているので、返却の失敗で応答済みのキャンセルを拒否してはならない。
                  // リースは負債のまま残し、後のリプレイやセッションの close が再試行する。
                  writeStderrLineSafe(
                    `qwen serve: Hosted Harness release of recovered Runtime ${releaseBroker.runtimeSessionId} failed after the cancellation settled: ${String(cause)}`,
                  );
                  return false;
                },
              );
        if (handedBack) {
          // The release discharged the lease the load adopted, or it never
          // existed; the teardown skips what is now a redundant handback.
          // 解放がロード時に採用したリースを返済した、またはリースがそもそも無かった。後片付けは、今や冗長になった返却を省略する。
          session.runtimeLeaseHeld = undefined;
          session.runtimeLeaseOwedByTerminalRoute = false;
        } else if (broker !== undefined) {
          // Owed under the identity whose release just failed: the next
          // settled /prompt, a cancel replay, or close hands it back on the
          // same key.
          // 解放に失敗したばかりの ID の下で負債とする：次の決着済み /prompt、キャンセルのリプレイ、または close が
          // 同じキーでそれを返却する。
          session.runtimeLeaseHeld = {
            promptId,
            runtimeSessionId: broker.runtimeSessionId,
          };
          session.runtimeLeaseOwedByTerminalRoute = true;
        }
        // Answer at the admission watermark: the cancelled turn_result
        // streams in from there, and a replayed cancel replays it exactly.
        // 受付時の透かしで応答する：cancelled の turn_result はそこからストリームされ、再送されたキャンセルはそれを正確に再現する。
        res.status(200).json({
          accepted: true,
          promptId,
          lastEventId: session.admissions.get(promptId)!.lastEventId,
          eventEpoch: epoch,
        });
      } catch (cause) {
        writeStderrLineSafe(
          `qwen serve: Hosted Harness turn ${promptId} could not settle the cancellation: ${String(cause)}`,
        );
        if (settledDurable) {
          // The checkpoint already moved — on a clean settle or already
          // inside it, one resolveAwaitRuntime at a time — so no re-drive
          // can ever match the recovery identity again. Finish the settle
          // idempotently first (the journaled set journals nothing twice),
          // because the terminal record must not land while a parked
          // execution still lacks its functionResponse. With the record
          // landed, the admission stays replayable at its own watermark.
          // 日本語
          // チェックポイントは既に動いている — きれいな決着によって、あるいは決着の内部で resolveAwaitRuntime 1 回ごとに —
          // ので、どの再駆動ももう二度とリカバリー同一性に一致しない。まず決着を冪等に完了させる（ジャーナル済みの集合は
          // 何も二重にジャーナルしない）。駐車中の実行がまだ functionResponse を欠いている間に終端レコードが着地しては
          // ならないからである。レコードが着地すれば、受付はそれ自身の透かしでリプレイ可能なまま残る。
          const completed = await settleParkedTurnCancelled({
            session: session.managed,
            sessionId,
            cwd: session.cwd,
            promptId,
            unobserved,
            broker,
            shell: session.shell,
          }).then(
            // A noop is completion here — the identity already moved past
            // this settle — but a not-runnable read proves nothing, so it
            // keeps the retry re-drivable like a thrown failure does.
            // ここでは noop は完了である — 同一性は既にこの決着の先へ動いている — が、not-runnable の読み取りは何も
            // 証明しないので、例外の場合と同様に再試行を再駆動可能なままにする。
            (outcome) => outcome !== 'not-runnable',
            () => false,
          );
          if (!completed) {
            // Still re-drivable: the settle is idempotent, so drop the
            // admission and let the coordinator's retry fall through to the
            // attached-to-unsettled drive and re-run it — a permanent block
            // would refuse the one retry that can finish the settle. The
            // armed marker keeps the failure visible to a status poll, and
            // a genuinely unfinishable settle keeps answering 503 to every
            // retried cancel.
            // 日本語
            // まだ再駆動可能：決着は冪等なので、受付を削除し、コーディネーターの再試行が「未決着に接続済み」の駆動に
            // 落ちてそれを再実行できるようにする — 恒久的なブロックは、決着を完了できる唯一の再試行を拒否してしまう。
            // 作動済みのマーカーは失敗をステータスのポーリングから見えるようにし、本当に完了できない決着は、再試行された
            // すべてのキャンセルに 503 を返し続ける。
            session.admissions.delete(promptId);
          } else {
            let landed = false;
            try {
              // The happy path runs the sibling-answer fold between the
              // settle and the terminal record; the compensating path owes
              // it too — the kept admission replays a retried cancel
              // without re-driving, so a call left unpaired here would
              // stay unpaired forever.
              // 日本語
              // 正常系は決着と終端レコードの間で兄弟応答の畳み込みを実行する。補償経路もそれを負う — 保持された受付は、
              // 再試行されたキャンセルを再駆動せずにリプレイするので、ここで対にならないまま残った呼び出しは永遠にそのままになる。
              await answerRecoveredTurnCommittedCalls(
                session,
                sessionId,
                promptId,
              );
              await session.managed.sink.write(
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
              landed = true;
            } catch (writeCause) {
              writeStderrLineSafe(
                `qwen serve: Hosted Harness turn ${promptId} settled the cancellation but its terminal record was refused: ${String(writeCause)}`,
              );
            }
            if (landed) {
              // Only a durably settled Turn's marker may be owed to the
              // settled-/prompt or close retry: owing an unsettled Turn's
              // marker would let close retire the very record a later
              // takeover needs to reconcile the resume.
              // 日本語
              // 決着済み /prompt や close の再試行に負わせてよいのは、永続的に決着したターンのマーカーだけである：未決着ターンの
              // マーカーを負わせると、後の引き継ぎが再開を調停するのに必要なまさにそのレコードを close が退役させてしまう。
              session.fileHistoryOwed = promptId;
              session.recoveredTurn = undefined;
              session.recoveryUnobserved?.delete(promptId);
            } else {
              session.admissions.delete(promptId);
              // The rejected write is ambiguous: it may have committed and
              // only lost its acknowledgement. A committed turn.settled
              // means no attached-to-unsettled retry can ever match again
              // and the settled replay answers every retry from the
              // watermark without clearing anything, so treat it like the
              // landed path — owe the settled Turn's marker and disarm — or
              // the Session wedges forever on a record that exists.
              // Without the event the Turn still reads unsettled, so the
              // failure stays as re-drivable as the nothing-moved path
              // below: the coordinator's retry re-runs the idempotent
              // settle and re-attempts the record, while the armed recovery
              // marker keeps refusing a fresh prompt meanwhile.
              // 日本語
              // 拒否された書き込みは曖昧である：コミットされていて、確認応答だけを失ったのかもしれない。コミット済みの
              // turn.settled があるなら、「未決着に接続済み」の再試行はもう二度と一致せず、決着済みリプレイが何も解除せずに
              // すべての再試行に透かしから応答するので、着地した経路と同様に扱う — 決着済みターンのマーカーを負わせ、
              // 武装を解除する — さもないとセッションは実在するレコードの上で永遠に行き詰まる。そのイベントが無ければ
              // ターンはまだ未決着と読めるので、失敗は下の「何も動いていない」経路と同じく再駆動可能なまま残る：
              // コーディネーターの再試行が冪等な決着を再実行してレコードを再度試み、その間、作動済みのリカバリーマーカーが
              // 新しいプロンプトを拒否し続ける。
              const settledRecordLanded = session.managed.authority
                .eventsInSequenceRange(
                  1,
                  session.managed.authority.committedSequence,
                )
                .some(
                  (event) =>
                    event.kind === 'turn.settled' &&
                    event.payload['turnId'] === promptId,
                );
              if (settledRecordLanded) {
                session.fileHistoryOwed = promptId;
                session.recoveredTurn = undefined;
                session.recoveryUnobserved?.delete(promptId);
              }
            }
          }
        } else {
          // The terminal write may have committed and only lost its
          // acknowledgement — a settle that answers noop over a prior
          // attempt's committed record reaches the write with settledDurable
          // false. Disambiguate exactly like the sibling branch above: a
          // committed turn.settled means no attached-to-unsettled retry can
          // ever match again and the settled replay answers every retry
          // from the watermark, so disarm the marker and keep the admission
          // — deleting it would wedge the Session on a record that exists.
          // The file-history half is not owed here: the drop ahead of the
          // write already ran. Without the event nothing durable moved, so
          // the failure is fully re-drivable — whether or not a replay
          // already answered 200 while this drive ran: the first request
          // still gets this retry-inviting 503, and the coordinator's retry
          // must fall through the replay branch to the attached-to-unsettled
          // drive instead of meeting a permanent block. The armed recovery
          // marker keeps the failure visible to a status poll in the
          // meantime.
          //
          // 日本語
          // 終端書き込みはコミットされていて、確認応答だけを失ったのかもしれない — 以前の試行のコミット済みレコードの上で
          // noop を返す決着は、settledDurable が false のまま書き込みに到達する。上の兄弟分岐とまったく同じように曖昧さを
          // 解消する：コミット済みの turn.settled があれば、「未決着に接続済み」の再試行はもう二度と一致せず、決着済みリプレイが
          // すべての再試行に透かしから応答するので、マーカーの武装を解除し受付を保持する — 削除すると、実在するレコードの上で
          // セッションが行き詰まる。ファイル履歴の半分はここでは負わない：書き込みの前の削除が既に実行されている。
          // そのイベントが無ければ永続的なものは何も動いていないので、失敗は完全に再駆動可能である — この駆動の実行中に
          // リプレイが既に 200 を返していたかどうかにかかわらず：最初のリクエストには引き続きこの再試行を促す 503 を返し、
          // コーディネーターの再試行は、恒久的なブロックに出会うのではなく、リプレイ分岐を素通りして「未決着に接続済み」の
          // 駆動に落ちなければならない。その間、作動済みのリカバリーマーカーが失敗をステータスのポーリングから見えるようにする。
          const settledRecordLanded = session.managed.authority
            .eventsInSequenceRange(
              1,
              session.managed.authority.committedSequence,
            )
            .some(
              (event) =>
                event.kind === 'turn.settled' &&
                event.payload['turnId'] === promptId,
            );
          if (settledRecordLanded) {
            session.recoveredTurn = undefined;
            session.recoveryUnobserved?.delete(promptId);
          } else {
            session.admissions.delete(promptId);
          }
        }
        if (!res.headersSent) error(res, 503, 'managed_runtime_cancel_failed');
      } finally {
        // No handback here: the coordinator retries a failed cancel, and a
        // release would wedge that retry; the success path above already
        // released and discharged the flag itself.
        // 日本語
        // ここでは返却しない：コーディネーターは失敗したキャンセルを再試行し、解放するとその再試行が行き詰まる。
        // 成功経路は上で既に解放し、フラグ自体も返済している。
        // 【補足】子台帳リカバリー用にブロックしていたターン（recoveryCancelPromptId）が決着していれば、ここでブロックを解除する。
        if (
          session.recoveryCancelPromptId === promptId &&
          !unsettledInputs(session).has(promptId)
        )
          liftRecoveryBlock(session);
        session.active = undefined;
        noteSessionActivity(session);
      }
    })();
  });
}
