/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-harness プロファイルの「セッションを開く」ルートを実装する。
//   - POST /session          : 新規セッションの作成（create）
//   - POST /session/:id/load : 既存セッションのロード（コールドオープン / 常駐の再利用 /
//                              引き継ぎ（takeover）/ リカバリー駆動 / キャンセル引き継ぎ）
//   - app.use('/session/:id'): 以降の /session/:id/* ルートの前段ミドルウェア（停止ゲート・
//                              アクティビティ記録・必要なら暗黙ロード）
// 中心は巨大な内部関数 open()。リクエスト本文の検証 → 停止ゲート確認 → 常駐セッションの再利用判定 →
// マネージドセッション（ジャーナル）を開く（openManagedSession）→ 各サブシステム（MCP / フック /
// 拡張 / スキル / メモリ / 子エージェント / 自動化 / チャネル等）の組み立て → リカバリー処理 →
// sessions Map へ登録して attachment 応答を返す、という流れになっている。
// 呼び出し元: ../hosted-harness-session.ts の registerHostedHarnessSessionRoutes() が
// registerHostedSessionOpenRoutes() を呼ぶ。状態の型は ./session-state.ts、アイドル停止は
// ./session-suspension.ts、Runtime 所有権は ./runtime-ownership.ts を参照。
import type { Part } from '@google/genai';
import { parseBridgeManagedSessionStore } from '@qwen-code/acp-bridge/bridgeTypes';
import { extensionInstructionText } from '@qwen-code/qwen-code-core/extension/managed-skill-content.js';
import type { HostedHarnessPlacement } from '@qwen-code/qwen-code-core/managed-runtime/hosted-harness-release.js';
import {
  createHttpManagedSessionStores,
  type ManagedSessionLifecycleAuthority,
  ManagedSessionStoreHttpError,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  parsePublicChildModelRoute,
  type PublicChildModelRoute,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';
import { isManagedExtensionConfig } from '@qwen-code/qwen-code-core/managed-runtime/managed-config-install.js';
import { enableManagedExecutionDiagnostics } from '@qwen-code/qwen-code-core/managed-runtime/managed-execution-diagnostics.js';
import { readManagedExtensionContributions } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-contributions.js';
import {
  type ManagedExtensionApplyCommand,
  parseManagedExtensionApplyCommand,
  parseManagedExtensionEffectiveBundle,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-package.js';
import type { ManagedHookCatalogPin } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { MANAGED_MCP_MAX_CONNECTIONS } from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import {
  type ManagedSession,
  ManagedSessionCloseError,
  openManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  ManagedSessionAlreadyExistsError,
  ManagedSessionNotFoundError,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { enableManagedSessionDiagnostics } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-diagnostics.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { Application, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  sanitizeDaemonLogLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';
import {
  hostedApprovalResumeShapeRefusal,
  hostedCommandStepResumeShapeRefusal,
} from '../hosted-action-parking.js';
import {
  type HostedAgentDefinition,
  HostedModelUnavailableError,
  parseHostedAgentDefinition,
  readHostedAgentInstructions,
  sameHostedAgentDefinition,
} from '../hosted-agent-definition.js';
import {
  findHostedApprovalContinuation,
  HostedPublicChildRecoveryProfileChanged,
  type RestoredHostedApprovalContinuation,
} from '../hosted-approval-continuation.js';
import { readHostedTurnApprovalSelection } from '../hosted-approval-selection.js';
import {
  createHostedAutomationGateRelease,
  createHostedAutomationGateRunner,
  type HostedAutomationGateRunnerOptions,
} from '../hosted-automation-gate.js';
import { HostedAutomationSession } from '../hosted-automation-session.js';
import { reattachAndDrainBackgroundDeliveries } from '../hosted-background-delivery-recovery.js';
import { HostedChannelSession } from '../hosted-channel-session.js';
import { HostedChildAgentSession } from '../hosted-child-agent-session.js';
import { HostedChildRunSession } from '../hosted-child-run-session.js';
import { HostedCronSession } from '../hosted-cron-session.js';
import {
  type HostedChildExtensionAgent,
  hostedChildExtensionApplyCommand,
  parseHostedChildExtensionAgent,
} from '../hosted-extension-agent.js';
import { HostedExtensionRecoveryRequired } from '../hosted-extension-session.js';
import {
  canSettleHostedFileHistory,
  dropPendingHostedFileHistoryTurn,
  HOSTED_UUID,
  type HostedFileHistorySettlement,
  readHostedFileHistory,
} from '../hosted-file-history.js';
import type { HostedHarnessContract } from '../hosted-harness-contract.js';
import {
  type HostedHarnessInstance,
  parseHostedHarnessPlacement,
} from '../hosted-harness-instance.js';
import { createHostedLoopFireClassifier } from '../hosted-harness-model.js';
import {
  hostedConfigScopedOwnerId,
  HostedHookSession,
  parseHostedHookPin,
} from '../hosted-hook-session.js';
import { HostedLoopSession } from '../hosted-loop-session.js';
import {
  HOSTED_MCP_PROFILE,
  type HostedMcpServerPin,
  HostedMcpSession,
  parseHostedMcpServers,
} from '../hosted-mcp-session.js';
import {
  readHostedMcpSettings,
  validateHostedMcpHistory,
} from '../hosted-mcp-settings.js';
import {
  findHostedMemoryResults,
  HostedMemorySession,
  parseHostedMemoryStoreId,
} from '../hosted-memory-session.js';
import {
  parseHostedModelConfig,
  parseHostedModelConfigDigest,
} from '../hosted-model-config.js';
import {
  findHostedCommittedModelOutput,
  findHostedModelRequest,
  type HostedModelRequest,
} from '../hosted-model-recovery.js';
import { HostedMonitorSession } from '../hosted-monitor-session.js';
import { reconcileNeverStartedChildRuns } from '../hosted-never-started-reconcile.js';
import { inspectHostedRecovery } from '../hosted-recovery-status.js';
import {
  answerResumedTurnCalls,
  HostedRecoveryQuiescingError,
  type HostedRuntimeRecoveryReport,
  isDurableBlockedVerdict,
  recoverHostedRuntimeTurn,
} from '../hosted-runtime-recovery.js';
import { HostedSessionCommandSession } from '../hosted-session-command-session.js';
import { HostedSessionMessageSession } from '../hosted-session-message-session.js';
import {
  admitSuspensionWork,
  HOSTED_COLD_OPEN_LIMIT,
  releaseSuspensionWork,
  suspensionRefusalCode,
} from '../hosted-session-suspension.js';
import {
  HostedSkillCatalog,
  parseSessionSkillsRef,
  readHostedSkills,
  sameSessionSkillsRef,
} from '../hosted-skill-catalog.js';
import { HostedTeamSession } from '../hosted-team-session.js';
import {
  hostedApprovalDefinition,
  HostedApprovalWaiters,
  parseHostedApprovalSettings,
  readHostedApprovalDefinition,
} from '../hosted-tool-approval.js';
import { hasHostedCleanupDebt } from '../hosted-turn-cleanup.js';
import {
  HostedWorkspaceBroker,
  type HostedWorkspaceBrokerOptions,
} from '../hosted-workspace-broker.js';
import {
  hasHostedExternalExcludedOptions,
  HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE,
  HOSTED_WORKSPACE_EXTERNAL_SHELL_PROFILE,
  HOSTED_WORKSPACE_FILE_PROFILE_V3,
  HOSTED_WORKSPACE_SHELL_PROFILE_V3,
  HOSTED_WORKSPACE_SHELL_PROFILE_V4,
  hostedShellLaneAttachesChildAgents,
  isHostedWorkspaceExternalProfile,
  isHostedWorkspaceExternalShellProfile,
  isHostedWorkspacePublicShellProfile,
  isHostedWorkspaceReadProfile,
} from '../hosted-workspace-profiles.js';
import {
  HOSTED_WORKSPACE_FILE_PROFILE,
  HostedToolRecoveryRequiredError,
  isHostedWorkspaceProfile,
  isHostedWorkspaceShellProfile,
  isRetryableWorkspaceAcquisition,
} from '../hosted-workspace-tool-turn.js';
import {
  extensionBootstrapIncomplete,
  type HostedExtensionsManager,
  selectExtensionCatalog,
} from './configuration-routes.js';
import { stopPublicChildSource } from './interaction-routes.js';
import { compressionBusy, compressionFor } from './lifecycle-routes.js';
import {
  blockRecovery,
  type HostedRuntimeOwnership,
  liftRecoveryBlock,
  retryHostedCleanup,
} from './runtime-ownership.js';
import {
  error,
  identity,
  isLifecycleFenceRemoteCode,
  lifecycleAuthority,
  namedStoreFailure,
  object,
  ordinaryAuthorizationError,
  recoveryDeclined,
} from './session-http.js';
import type {
  HostedHarnessSessionOptions,
  HostedSession,
  HostedSessionOpenings,
  HostedSuspensionStats,
} from './session-state.js';
import type { HostedSessionSuspension } from './session-suspension.js';
import {
  parkNeedsNoRuntimeSettlement,
  runSettleProjection,
  settleCancelledHarnessTurn,
  settleCancelledHookTurn,
  settleProjectablePromptId,
} from './turn-cancellation.js';
import { hostedOriginalPromptText, startHostedRecoveredTurn } from './turn.js';
import {
  hasUnsettledInput,
  isPumpOwnedToolTurn,
  isWakeOwnedInput,
  unsettledInputs,
  unsettledInputsThrough,
  unsettledPromptId,
} from './wake-recovery.js';
import { installHostedWakeScheduler } from './wake-scheduler.js';
import {
  recoverShellReceipts,
  verifyWorkspaceRestore,
} from './workspace-restore.js';

const debugLogger = createDebugLogger('HOSTED_HARNESS_SESSION');

/** A Session's gate runner and the release for probes it no longer asks. （Session の自動化ゲート実行器と、もう問い合わせないプローブ（probe）の解放処理。） */
function gateOptions(options: HostedAutomationGateRunnerOptions): {
  gate: ReturnType<typeof createHostedAutomationGateRunner>;
  releaseGate: ReturnType<typeof createHostedAutomationGateRelease>;
} {
  // One memory of started probes for both, so the release of a revision
  // that went stale can ask about a probe the runner started.
  //
  // 日本語
  // 開始済みプローブの記録を両者で共有する。そうすることで、古くなったリビジョンの解放処理が、
  // 実行器が開始したプローブについて問い合わせられる。
  const shared = { ...options, startedProbes: new Map<string, string>() };
  return {
    gate: createHostedAutomationGateRunner(shared),
    releaseGate: createHostedAutomationGateRelease(shared),
  };
}

// 【補足】セッションを開くルート群を Express アプリに登録する。
// 引数は ../hosted-harness-session.ts が生成した共有状態とヘルパー一式。`Pick<T, 'a' | 'b'>` は
// 型 T から指定したプロパティだけを持つ型を作る TS のユーティリティ型で、必要な機能だけを受け取ることを示す。
// 戻り値 freeColdOpenSlots(): コールドオープンの空き枠数（work poll が claim 数を決めるのに使う）。
export function registerHostedSessionOpenRoutes({
  app,
  sessions,
  openings,
  contract,
  cwd,
  brokerOptions,
  instance,
  options,
  epoch,
  acceptingWork,
  suspensionStats,
  suspension,
  ownership,
  extensionsManager,
}: {
  app: Application;
  sessions: Map<string, HostedSession>;
  openings: HostedSessionOpenings;
  contract: HostedHarnessContract;
  cwd: string;
  brokerOptions: HostedWorkspaceBrokerOptions | undefined;
  instance: HostedHarnessInstance | undefined;
  options: HostedHarnessSessionOptions | undefined;
  epoch: string;
  acceptingWork: () => boolean;
  suspensionStats: HostedSuspensionStats;
  suspension: Pick<
    HostedSessionSuspension,
    'suspensions' | 'dropSuspension' | 'armFor' | 'noteActivity'
  >;
  ownership: Pick<
    HostedRuntimeOwnership,
    | 'refusedAdoptions'
    | 'noteOwedAdoption'
    | 'releaseHeldRuntime'
    | 'cleanupOriginalRecovery'
  >;
  extensionsManager: HostedExtensionsManager;
}): { freeColdOpenSlots: () => number } {
  const { suspensions, dropSuspension, armFor, noteActivity } = suspension;
  const {
    refusedAdoptions,
    noteOwedAdoption,
    releaseHeldRuntime,
    cleanupOriginalRecovery,
  } = ownership;
  // Cold-open admission: suspension turns steady-state work into bursts of
  // journal restores and MCP reinstalls, so the instance caps how many run
  // at once (the design's candidate constant). The slot is held from the
  // restore until the open completes, released by the route's finally.
  //
  // 日本語
  // コールドオープンの受付制御: アイドル停止があると、定常的な作業がジャーナル復元や MCP 再インストールの
  // 集中（バースト）に変わるため、インスタンスは同時に実行できる数に上限を設ける（設計上の候補定数）。
  // 枠は復元開始からオープン完了まで保持され、ルートの finally で解放される。
  const coldOpenLimit = options?.coldOpenLimit ?? HOSTED_COLD_OPEN_LIMIT;
  let coldOpensInFlight = 0;

  // 【補足】コールドオープン枠を解放し、所要時間を統計に加算する。枠を取ったかどうかや開始時刻は
  // res.locals（Express がリクエストごとに用意する自由に使える領域）に記録しておく。
  // 二重解放を防ぐため、フラグを false にしてから減算する。
  const releaseColdOpenSlot = (res: Response): void => {
    if (!res.locals['coldOpenSlot']) return;
    res.locals['coldOpenSlot'] = false;
    coldOpensInFlight -= 1;
    const totalMs = Date.now() - (res.locals['coldOpenStart'] as number);
    const storeMs = (res.locals['coldOpenStoreMs'] as number | undefined) ?? 0;
    suspensionStats.coldOpens += 1;
    suspensionStats.coldOpenTotalMs += totalMs;
    suspensionStats.coldOpenStoreMs += storeMs;
  };

  // E2E fault injection only (QWEN_E2E_DROP_LOAD_REPLY=<sessionId>, set by the
  // packaged load-reply-lost arm on the replacement Harness): lose exactly the
  // first load attach reply for that Session, after its driver has started, so
  // the control plane must redrive the same load into the now-active driver.
  // The flag is never set in production.
  //
  // 日本語
  // E2E テスト専用の障害注入（QWEN_E2E_DROP_LOAD_REPLY=<sessionId>。代替 Harness 上のパッケージ化された
  // 「ロード応答喪失」シナリオが設定する）: そのドライバーが開始した後で、その Session の最初のロード応答
  // だけを意図的に失わせる。これによりコントロールプレーンは、すでに稼働中のドライバーに対して同じロードを
  // 再駆動（redrive）しなければならなくなる。本番環境ではこのフラグは決して設定されない。
  const dropLoadReplySession = process.env['QWEN_E2E_DROP_LOAD_REPLY'];
  let loadReplyDropped = false;

  // 【補足】ロード/作成の成功応答（attachment）を返す。クライアントはここで得た clientId・
  // lastEventId・eventEpoch を使って、以降のイベントストリーム購読やプロンプト送信を行う。
  // recovery があれば、マネージドランタイムのリカバリー結果を _meta に添える。
  const sendAttachment = (
    res: Response,
    sessionId: string,
    session: HostedSession,
    recovery?: HostedRuntimeRecoveryReport,
  ): void => {
    if (dropLoadReplySession === sessionId && !loadReplyDropped) {
      loadReplyDropped = true;
      writeStderrLineSafe(
        `qwen serve: E2E dropping first load reply for Session ${sessionId}`,
      );
      res.destroy();
      return;
    }
    // A completed load is activity even when it reuses a resident: the load
    // route is registered before the session middleware, so resident-reuse
    // replies never reach the middleware's noteActivity. Reset the idle
    // clock here so every attachment response (create, cold load, resident
    // reuse) earns a full residency period.
    //
    // 日本語
    // 常駐セッションを再利用した場合でも、完了したロードはアクティビティとみなす。ロードルートはセッション用
    // ミドルウェアより前に登録されているので、常駐再利用の応答はミドルウェアの noteActivity を通らない。
    // そこでここでアイドル時計をリセットし、すべての attachment 応答（作成・コールドロード・常駐再利用）が
    // 常駐期間をまるごと得られるようにする。
    noteActivity(sessionId);
    res.status(200).json({
      sessionId,
      clientId: session.clientId,
      workspaceCwd: session.cwd,
      lastEventId: session.managed.authority.committedSequence,
      eventEpoch: epoch,
      // A Harness older than approvals omits this, so a caller can tell.
      // 承認機能より古い Harness はこれを省くので、呼び出し側はその有無で判別できる。
      ...(session.approval ? { approvalMode: session.approval.mode } : {}),
      ...(session.recoveryCleanupOnly ? { recoveryCleanupOnly: true } : {}),
      ...(session.blocked || session.hooks?.hasPendingOperations
        ? { recoveryRequired: true }
        : {}),
      ...(recovery
        ? { _meta: { 'qwen.daemon.managedRuntimeRecovery': recovery } }
        : {}),
    });
  };

  // 【補足】常駐中のセッションに対して、引き継ぎ（takeover）による再駆動が「適用不能（inapplicable）」
  // だった場合の応答処理。承認待ちでなければ、そのプロンプトを決着（settle）させる投影（projection）を
  // 計算し、可能なら attachment を返した後でその決着を実行する。決着できない・セッションが入れ替わった・
  // close 中・ターン実行中のいずれかなら、引き取った所有権を「返却義務あり（owed）」として記録し 404/409 を返す。
  const answerResidentInapplicable = async (
    res: Response,
    sessionId: string,
    resident: HostedSession,
    promptId: string,
  ): Promise<void> => {
    const authorization =
      await resident.managed.authority.harnessRunAuthorization();
    const approvalPending =
      authorization.status === 'runnable' &&
      authorization.checkpoint.approval?.state === 'requested';
    const settle = approvalPending
      ? null
      : await settleProjectablePromptId(
          resident.managed,
          resident,
          await readHostedFileHistory(resident.managed),
          promptId,
        );
    if (!approvalPending && settle === null) {
      noteOwedAdoption(resident, sessionId);
      writeStderrLineSafe(
        `qwen serve: Hosted Session ${sessionId} redrive refused (takeover_inapplicable_unpayable): prompt=${promptId}`,
      );
      error(res, 409, 'hosted_turn_recovery_required', 'takeover_unrecovered');
      return;
    }
    if (sessions.get(sessionId) !== resident) {
      noteOwedAdoption(resident, sessionId);
      error(res, 404, 'hosted_session_not_found');
      return;
    }
    if (resident.mcpClosing) {
      noteOwedAdoption(resident, sessionId);
      error(res, 409, 'hosted_session_closing');
      return;
    }
    if (resident.active !== undefined) {
      noteOwedAdoption(resident, sessionId);
      error(res, 409, 'hosted_turn_active');
      return;
    }
    refusedAdoptions.delete(sessionId);
    liftRecoveryBlock(resident);
    // The projection owes the terminal record and holds the busy flag until
    // it lands; the undriven marker's guard ends with the park's payability
    // — the first load's bare branch arms no marker on this arm either.
    //
    // 日本語
    // 投影（projection）は終端レコードを書く義務を負い、それが書かれるまで busy フラグを保持する。
    // 未駆動マーカー（recoveredTurn）のガードは、停止（park）の清算可能性とともに終わる
    // （最初のロードの素の分岐も、この経路ではマーカーを設定しない）。
    if (settle !== null) resident.recoveredTurn = undefined;
    sendAttachment(res, sessionId, resident);
    if (settle !== null)
      runSettleProjection(resident, sessionId, settle, brokerOptions);
  };

  // 【補足】キャンセル引き継ぎの対象プロンプトの状態をジャーナルから判定する。
  //   - undefined: そのプロンプトの input.accepted が無い、または決着済みだが最新の入力ではない
  //   - 'pending': 受理済みでまだ turn.settled が無い（キャンセル対象として有効）
  //   - 'settled': 決着済みで、かつ最後に受理された入力がそれ（冪等な再キャンセルとして扱える）
  const cancellationTargetState = (
    managed: ManagedSession,
    promptId: string,
  ): 'pending' | 'settled' | undefined => {
    const events = managed.authority.eventsInSequenceRange(
      1,
      managed.authority.committedSequence,
    );
    if (
      !events.some(
        (event) =>
          event.kind === 'input.accepted' &&
          event.payload['turnId'] === promptId,
      )
    )
      return undefined;
    if (
      !events.some(
        (event) =>
          event.kind === 'turn.settled' && event.payload['turnId'] === promptId,
      )
    )
      return 'pending';
    return events.findLast((event) => event.kind === 'input.accepted')?.payload[
      'turnId'
    ] === promptId
      ? 'settled'
      : undefined;
  };

  // 【補足】セッションを開く中核処理（create = true なら新規作成、false ならロード）。
  // holdCancellation は、キャンセル引き継ぎのロードで常駐セッションの hooksBusy を立てたとき、
  // そのセッションを呼び出し側（/session/:id/load ルート）へ知らせるコールバック。
  // ルート側は open() 完了後の finally で hooksBusy を false に戻す。
  // 大まかな手順:
  //   1. ツールプロファイルや各種リカバリー指定（recoveryCleanupPromptId / cancellationPromptId）の検証
  //   2. 停止ゲート（suspension gate）が閉じていれば 409
  //   3. エージェント定義・モデル設定・メモリ・スキル・拡張・公開子エージェント関連の入力を解析
  //   4. 常駐セッションがあれば再利用（定義の一致確認・リカバリー状態の扱い）
  //   5. 無ければセッションストアから書き込み権を取得し、ジャーナルを開いて各サブシステムを組み立てる
  //   6. 必要に応じてターンのリカバリー（再駆動・キャンセル・後始末）を行い、attachment を返す
  const open = async (
    req: Request,
    res: Response,
    create: boolean,
    holdCancellation?: (session: HostedSession) => void,
  ): Promise<void> => {
    const body = object(req.body);
    // 【補足】外部ファイル/外部シェル系プロファイルは、契約（contract）の features に含まれ、
    // ライフサイクルプロトコル v1 で、除外オプションを含まない場合だけ利用可能。
    const requestedProfile =
      body?.['toolProfile'] ??
      (!create ? sessions.get(req.params['id']!)?.toolProfile : undefined);
    if (
      requestedProfile === HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE &&
      (!contract.features?.includes(HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE) ||
        contract.lifecycleProtocolVersion !== 1 ||
        hasHostedExternalExcludedOptions(body, requestedProfile))
    )
      return error(res, 400, 'hosted_tool_profile_unavailable');
    if (
      isHostedWorkspaceExternalShellProfile(requestedProfile) &&
      (!contract.features?.includes(HOSTED_WORKSPACE_EXTERNAL_SHELL_PROFILE) ||
        contract.lifecycleProtocolVersion !== 1 ||
        hasHostedExternalExcludedOptions(body, requestedProfile))
    )
      return error(res, 400, 'hosted_tool_profile_unavailable');
    // 【補足】recoveryCleanupPromptId（リカバリーの後始末だけを行うロード）と cancellationPromptId
    // （キャンセルのための引き継ぎロード）は互いに排他で、他のリカバリー指定とも組み合わせられない。
    // 不正な組み合わせは 400 invalid_managed_runtime_recovery。
    let cleanupPromptId = body?.['recoveryCleanupPromptId'];
    const cancellationPromptId = body?.['cancellationPromptId'];
    if (
      cancellationPromptId !== undefined &&
      (create ||
        typeof cancellationPromptId !== 'string' ||
        !HOSTED_UUID.test(cancellationPromptId) ||
        body?.['cancellationTakeover'] !== true ||
        body?.['passiveManagedRuntimeRecovery'] !== true ||
        body?.['driveRuntimeRecovery'] === true ||
        cleanupPromptId !== undefined ||
        body?.['lifecycleAuthority'] !== undefined)
    ) {
      error(res, 400, 'invalid_managed_runtime_recovery');
      return;
    }
    if (
      cleanupPromptId !== undefined &&
      (create ||
        typeof cleanupPromptId !== 'string' ||
        !HOSTED_UUID.test(cleanupPromptId) ||
        body?.['driveRuntimeRecovery'] === true ||
        body?.['passiveManagedRuntimeRecovery'] === true ||
        body?.['cancellationTakeover'] === true ||
        body?.['lifecycleAuthority'] !== undefined)
    ) {
      error(res, 400, 'invalid_managed_runtime_recovery');
      return;
    }
    const sessionId = create ? body?.['sessionId'] : req.params['id'];
    // The suspension gate covers every open() path — create, ordinary,
    // passive, driven recovery, MCP-management — before any resident
    // reuse or writer acquisition. The load route is registered before
    // the session middleware, so the middleware alone cannot gate it.
    //
    // 日本語
    // 停止ゲートは open() のすべての経路（作成・通常・受動・駆動リカバリー・MCP 管理）を、常駐再利用や
    // 書き込み権取得より前に保護する。ロードルートはセッション用ミドルウェアより前に登録されているので、
    // ミドルウェアだけではゲートをかけられない。
    if (typeof sessionId === 'string') {
      const gated = suspensions.get(sessionId);
      const refusal = gated ? suspensionRefusalCode(gated) : undefined;
      if (refusal) return error(res, 409, refusal);
    }
    // 【補足】エージェント定義・モデル設定ダイジェスト・メモリストア ID・スキル参照を解析する。
    // いずれかの parse* が例外を投げたら 400 invalid_hosted_agent_definition。
    let agentDefinition: HostedAgentDefinition | undefined;
    let modelConfigDigest: string | undefined;
    let memoryStoreId: string | undefined;
    let sessionSkillsRef: ManagedSessionDurableRef | undefined;
    try {
      modelConfigDigest = parseHostedModelConfigDigest(
        body?.['modelConfigDigest'],
      );
      memoryStoreId = parseHostedMemoryStoreId(body?.['memoryStoreId']);
      sessionSkillsRef = parseSessionSkillsRef(body?.['sessionSkillsRef']);
      agentDefinition = parseHostedAgentDefinition(
        body?.['agentDefinition'],
        create,
      );
    } catch {
      error(res, 400, 'invalid_hosted_agent_definition');
      return;
    }
    let toolProfile = body?.['toolProfile'];
    let captureBytes = body?.['captureBytes'];
    const publicChildAgentsVersion = body?.['publicChildAgentsVersion'] ?? 0;
    let publicChildModelRoute: PublicChildModelRoute | undefined;
    let publicChildExtensionAgent: HostedChildExtensionAgent | undefined;
    let initialSelection: ManagedExtensionApplyCommand | undefined;
    // 【補足】拡張（extension）の初期選択と、公開子エージェント（public child）用のモデル経路・
    // 拡張エージェント指定を解析・相互検証する。公開子エージェント専用の項目が親セッションで
    // 指定されるなど、矛盾する組み合わせは例外にして 400 にする。
    try {
      if (body?.['initialSelection'] !== undefined) {
        initialSelection = parseManagedExtensionApplyCommand(
          body['initialSelection'],
        );
        if (
          initialSelection.expectedRevision !== 0 ||
          initialSelection.mcpChange
        )
          throw new Error('Invalid initial extension selection.');
      }
      publicChildExtensionAgent = parseHostedChildExtensionAgent(
        body?.['publicChildExtensionAgent'],
      );
      if (publicChildExtensionAgent && initialSelection)
        throw new Error('Child and creation extension bindings conflict.');
      publicChildModelRoute =
        body?.['publicChildModelRoute'] === undefined
          ? undefined
          : parsePublicChildModelRoute(body['publicChildModelRoute']);
      if (
        publicChildModelRoute &&
        (publicChildAgentsVersion !== 1 || (!body?.['lineage'] && create))
      )
        throw new Error('A model route belongs only to a public child.');
      if (
        publicChildExtensionAgent &&
        (!publicChildModelRoute || (create && !body?.['lineage']))
      )
        throw new Error('An extension agent belongs only to a public child.');
    } catch {
      return error(res, 400, 'invalid_public_child_model_route');
    }
    if (publicChildAgentsVersion !== 0 && publicChildAgentsVersion !== 1) {
      error(res, 400, 'invalid_public_child_agents_version');
      return;
    }
    // 【補足】公開子エージェント（publicChildAgentsVersion === 1）は公開シェル系プロファイルでのみ許可され、
    // foregroundOnly や子 Workspace/スナップショットとは併用できない。拡張パッケージ対応の契約なら
    // MCP・フック・エージェント定義も持てる（extensionChildProfile）。
    const extensionChildProfile =
      contract.features?.includes('session-extension-packages/1') === true &&
      (contract.lifecycleV2Profiles?.includes('hosted-workspace-shell/1') ||
        contract.lifecycleV2Profiles?.includes(
          HOSTED_WORKSPACE_SHELL_PROFILE_V3,
        ) ||
        contract.lifecycleV2Profiles?.includes('hosted-workspace-shell/4'));
    if (
      publicChildAgentsVersion === 1 &&
      (!isHostedWorkspacePublicShellProfile(toolProfile) ||
        body?.['foregroundOnly'] === true ||
        (!extensionChildProfile &&
          (body?.['mcpServers'] !== undefined ||
            body?.['hookCatalog'] !== undefined ||
            agentDefinition !== undefined)) ||
        body?.['childWorkspaces'] === true ||
        body?.['childSnapshots'] === true)
    ) {
      error(res, 400, 'hosted_tool_profile_unavailable');
      return;
    }
    // 【補足】foregroundOnly（フォアグラウンド作業のみ。バックグラウンド実行や MCP・フック・子 Workspace を
    // 使わない軽量モード）は、ファイル系・外部系・shell/1 プロファイルでのみ許可される。
    const requestedForegroundOnly = body?.['foregroundOnly'];
    let foregroundOnly = requestedForegroundOnly === true;
    if (
      requestedForegroundOnly !== undefined &&
      typeof requestedForegroundOnly !== 'boolean'
    ) {
      error(res, 400, 'invalid_hosted_foreground_only');
      return;
    }
    if (
      foregroundOnly &&
      ((toolProfile !== undefined &&
        toolProfile !== HOSTED_WORKSPACE_FILE_PROFILE &&
        toolProfile !== HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE &&
        !isHostedWorkspaceExternalShellProfile(toolProfile) &&
        toolProfile !== 'hosted-workspace-shell/1') ||
        (create && toolProfile === undefined) ||
        body?.['mcpServers'] !== undefined ||
        body?.['hookCatalog'] !== undefined ||
        body?.['childWorkspaces'] === true ||
        body?.['lineage'] !== undefined)
    ) {
      error(res, 400, 'hosted_tool_profile_unavailable');
      return;
    }
    if (
      ((agentDefinition?.skillsRef !== undefined ||
        sessionSkillsRef !== undefined) &&
        ((create && !toolProfile) || !brokerOptions)) ||
      (toolProfile !== undefined &&
        ((!isHostedWorkspaceProfile(toolProfile) &&
          toolProfile !== HOSTED_MCP_PROFILE) ||
          !brokerOptions))
    ) {
      error(res, 400, 'hosted_tool_profile_unavailable');
      return;
    }
    // 【補足】フックカタログと MCP サーバー定義の解析。どちらも Broker（Hosted Workspace）が必要。
    // MCP 専用プロファイルでは作成時（またはライフサイクル以外のロード時）に MCP サーバー定義を必須とし、
    // 作成時は Runtime の最大接続数（MANAGED_MCP_MAX_CONNECTIONS）を超えてはならない。
    let mcpServers: readonly HostedMcpServerPin[] | undefined;
    let hookCatalog: ManagedHookCatalogPin | undefined;
    try {
      if (body?.['hookCatalog'] !== undefined) {
        if (!brokerOptions || (create && !toolProfile))
          throw new Error('Hooks require a Hosted Workspace profile.');
        hookCatalog = parseHostedHookPin(body['hookCatalog']);
      }
    } catch {
      error(res, 400, 'invalid_hosted_hook_catalog');
      return;
    }
    try {
      if (
        toolProfile === HOSTED_MCP_PROFILE &&
        (create ||
          body?.['lifecycleAuthority'] === undefined ||
          body?.['mcpServers'] !== undefined)
      )
        mcpServers = parseHostedMcpServers(body?.['mcpServers']);
      else if (body?.['mcpServers'] !== undefined) {
        if (
          !isHostedWorkspacePublicShellProfile(toolProfile) ||
          !contract.lifecycleV2Profiles?.includes(toolProfile)
        )
          throw new Error('MCP requires a supported Workspace profile.');
        mcpServers = parseHostedMcpServers(body['mcpServers']);
      }
      if (
        create &&
        mcpServers &&
        mcpServers.length > MANAGED_MCP_MAX_CONNECTIONS
      )
        throw new Error('MCP server definitions exceed Runtime capacity.');
    } catch {
      error(res, 400, 'invalid_hosted_mcp_servers');
      return;
    }
    // The mode is pinned at creation, so a deployment's later mode affects
    // only new Sessions; a load uses the saved one.
    // 承認モードは作成時に固定されるので、デプロイ側で後からモードを変えても影響するのは新しい Session だけ。
    // ロード時は保存済みのモードを使う。
    const approval =
      create && toolProfile !== undefined
        ? parseHostedApprovalSettings(
            body?.['approvalMode'],
            body?.['approvalTimeoutMs'],
          )
        : undefined;
    if (create && toolProfile !== undefined && !approval) {
      error(res, 400, 'invalid_hosted_approval');
      return;
    }
    if (
      isHostedWorkspaceShellProfile(toolProfile) &&
      captureBytes !== undefined &&
      (!Number.isSafeInteger(captureBytes) ||
        (captureBytes as number) < 1 ||
        (captureBytes as number) > 2 ** 41)
    ) {
      error(res, 400, 'hosted_shell_capture_capacity_required');
      return;
    }
    if (
      typeof sessionId !== 'string' ||
      !HOSTED_UUID.test(sessionId) ||
      (create && body?.['sessionScope'] !== 'thread')
    ) {
      error(res, 400, 'invalid_hosted_session');
      return;
    }
    // 【補足】マネージドセッションストア（ジャーナルを永続化する外部ストア）の接続記述子を解析する。
    // writerId はこのデーモンのブート ID と一致しなければならない（別世代の Harness 宛ての要求を拒否）。
    let store;
    try {
      store = parseBridgeManagedSessionStore(body?.['managedSessionStore']);
    } catch (cause) {
      debugLogger.warn('managed session store descriptor rejected:', cause);
      error(
        res,
        400,
        'invalid_managed_session_store',
        undefined,
        cause instanceof Error ? cause.message : String(cause),
      );
      return;
    }
    if (store.writerId !== contract.bootId) {
      error(res, 409, 'hosted_harness_generation_mismatch');
      return;
    }
    // 【補足】プール管理インスタンスでは、配置情報（placement）がこのインスタンス・このブートを指し、
    // かつ安全な（HTTPS・書き込みトークン付きの）ストアであることを要求する。単独運用で配置が指定されたら拒否。
    let placement: HostedHarnessPlacement | undefined;
    try {
      if (instance) {
        placement = parseHostedHarnessPlacement(body?.['harnessPlacement']);
        if (
          placement.instanceId !== contract.instanceId ||
          placement.bootId !== contract.bootId ||
          store.allowInsecureHttp === true ||
          !store.writerToken
        )
          throw new Error('Harness placement does not name this owner.');
      } else if (body?.['harnessPlacement'] !== undefined) {
        throw new Error('Harness pool mode is not enabled.');
      }
    } catch {
      return error(res, 409, 'hosted_harness_placement_mismatch');
    }
    if (instance && !instance.accepting)
      return error(res, 409, 'hosted_harness_quiescing');
    // 【補足】ライフサイクル権限（close/delete のためにロードする場合の権利主張）を解析する。
    // 作成時には指定できず、プロトコルバージョンは 1 または 2。プロファイルがそのバージョンの
    // ライフサイクルに対応していなければ 409 hosted_lifecycle_profile_unavailable。
    let lifecycle: ManagedSessionLifecycleAuthority | undefined;
    try {
      lifecycle = lifecycleAuthority(body?.['lifecycleAuthority']);
      if (
        lifecycle &&
        (create ||
          (body?.['lifecycleProtocolVersion'] !== undefined &&
            body['lifecycleProtocolVersion'] !== 1 &&
            body['lifecycleProtocolVersion'] !== 2))
      )
        throw new Error('Invalid lifecycle load.');
    } catch {
      error(res, 400, 'invalid_hosted_lifecycle_authority');
      return;
    }
    const lifecycleProtocolVersion =
      body?.['lifecycleProtocolVersion'] === 2 ? 2 : 1;
    if (
      lifecycle &&
      (lifecycleProtocolVersion === 1
        ? toolProfile !== HOSTED_WORKSPACE_FILE_PROFILE &&
          !(
            isHostedWorkspaceExternalProfile(toolProfile) &&
            contract.lifecycleProtocolVersion === 1 &&
            contract.features?.includes(toolProfile as string)
          )
        : typeof toolProfile !== 'string' ||
          !contract.lifecycleV2Profiles?.includes(toolProfile))
    ) {
      return error(res, 409, 'hosted_lifecycle_profile_unavailable');
    }
    // 【補足】ここから常駐セッション（resident）の扱い。既に常駐していれば、要求内容（配置・プロファイル・
    // エージェント定義・モデル設定・メモリ・スキル）が常駐側と一致するかを検証し、不一致なら 409 にする。
    let resident = sessions.get(sessionId);
    if (resident && !isDeepStrictEqual(resident.placement, placement))
      return error(res, 409, 'hosted_harness_placement_mismatch');
    // H4f × H4d-b: the load of a stopped run's child carries the stop, so
    // its wake pump starts none of its message inputs, not even the first
    // pass this load kicks before the stop itself arrives.
    //
    // 日本語
    // H4f × H4d-b: 停止された実行の子のロードは停止指示を伴う。そのため、その起床ポンプはメッセージ入力を
    // 1 つも開始しない（停止指示自体が届く前にこのロードが起動する最初のパスでさえも）。
    const stopMessages = body?.['stopMessages'] === true;
    const childWorkspaces = body?.['childWorkspaces'] === true;
    const childSnapshots = childWorkspaces && body?.['childSnapshots'] === true;
    if (
      resident &&
      requestedForegroundOnly !== undefined &&
      (resident.foregroundOnly === true) !== foregroundOnly
    ) {
      error(res, 409, 'hosted_tool_profile_conflict');
      return;
    }
    if (
      resident?.foregroundOnly &&
      (childWorkspaces ||
        mcpServers !== undefined ||
        hookCatalog !== undefined ||
        (toolProfile !== undefined &&
          toolProfile !== HOSTED_WORKSPACE_FILE_PROFILE &&
          toolProfile !== HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE &&
          !isHostedWorkspaceExternalShellProfile(toolProfile) &&
          toolProfile !== 'hosted-workspace-shell/1'))
    ) {
      error(res, 409, 'hosted_tool_profile_conflict');
      return;
    }
    if (
      resident &&
      ((!create &&
        !sameHostedAgentDefinition(
          resident.agentDefinition,
          agentDefinition,
        )) ||
        resident.modelConfigDigest !== modelConfigDigest ||
        resident.memoryStoreId !== memoryStoreId)
    ) {
      error(res, 409, 'hosted_agent_definition_conflict');
      return;
    }
    if (
      resident &&
      !create &&
      !sameSessionSkillsRef(resident.sessionSkillsRef, sessionSkillsRef)
    ) {
      error(res, 409, 'hosted_agent_definition_conflict');
      return;
    }
    // 【補足】passiveRecovery: 受動的な引き継ぎ（中断ターンを再駆動せず、状態だけ引き取る）。
    // driveRecovery: 中断ターンを積極的に再駆動するリカバリー。
    const passiveRecovery = body?.['passiveManagedRuntimeRecovery'] === true;
    const driveRecovery = body?.['driveRuntimeRecovery'] === true;
    // Even a passive cold load may resume a model or pay cleanup debt.
    // 受動的なコールドロードであっても、モデルの再開や後始末負債の清算を行うことがある。
    // 【補足】以下は mcpManagementOnly（MCP 管理操作のためだけのアタッチ）の分岐。常駐セッションが必須で、
    // 定義が完全に一致する場合にだけ、ストアの書き込み可能性を確認して attachment を返す。
    if (body?.['mcpManagementOnly'] === true) {
      if (
        create ||
        lifecycle ||
        passiveRecovery ||
        driveRecovery ||
        stopMessages ||
        body?.['cancellationTakeover'] === true ||
        cleanupPromptId !== undefined
      )
        return error(res, 400, 'invalid_mcp_management_attachment');
      if (!resident || resident.recoveryCleanupOnly)
        return error(res, 409, 'hosted_mcp_session_load_required');
      const key = resident.managed.authority.sessionHeader.sessionKey;
      if (
        key.tenantId !== store.tenantId ||
        key.workspaceId !== store.workspaceId
      )
        return error(res, 409, 'hosted_session_already_attached');
      if (resident.storeBaseUrl !== store.baseUrl)
        return error(res, 409, 'hosted_session_store_mismatch');
      const definition = resident.definition;
      if (
        ![
          'hosted-workspace-shell/1',
          HOSTED_WORKSPACE_SHELL_PROFILE_V3,
          'hosted-workspace-shell/4',
          HOSTED_MCP_PROFILE,
        ].includes(toolProfile as string) ||
        resident.foregroundOnly ||
        (resident.childDepth ?? 0) !== 0 ||
        definition?.['toolProfile'] !== toolProfile ||
        JSON.stringify(definition?.['mcpServers']) !==
          JSON.stringify(mcpServers) ||
        !isDeepStrictEqual(
          definition?.['hookCatalog'],
          hookCatalog ?? definition?.['hookCatalog'],
        ) ||
        (captureBytes !== undefined &&
          definition?.['captureBytes'] !== captureBytes)
      )
        return error(res, 409, 'hosted_tool_profile_conflict');
      if (resident.lifecycle || resident.mcpClosing)
        return error(res, 409, 'hosted_session_closing');
      const attachedSession = resident;
      await attachedSession.stores!.assertWritable().then(
        () => sendAttachment(res, sessionId, attachedSession),
        () => error(res, 503, 'managed_session_open_failed'),
      );
      return;
    }
    const takeoverFlags = passiveRecovery || driveRecovery;
    // 【補足】常駐セッションへのキャンセル引き継ぎロード。対象プロンプトが決着済み、または実行中そのものなら
    // そのまま attachment を返す（【推測】キャンセル自体は後続の cancel ルートが行う）。未決着で他の作業が無ければ
    // hooksBusy を立てて保持し、以降の処理へ進む。
    if (resident && typeof cancellationPromptId === 'string') {
      const key = resident.managed.authority.sessionHeader.sessionKey;
      const definition = resident.definition;
      if (
        key.tenantId !== store.tenantId ||
        key.workspaceId !== store.workspaceId ||
        resident.storeBaseUrl !== store.baseUrl ||
        (toolProfile !== undefined && toolProfile !== resident.toolProfile) ||
        JSON.stringify(definition?.['mcpServers']) !==
          JSON.stringify(mcpServers) ||
        !isDeepStrictEqual(
          definition?.['hookCatalog'],
          hookCatalog ?? definition?.['hookCatalog'],
        ) ||
        (isHostedWorkspaceShellProfile(resident.toolProfile) &&
          captureBytes !== undefined &&
          definition?.['captureBytes'] !== captureBytes) ||
        resident.lifecycle ||
        resident.mcpClosing ||
        openings.inFlight.has(sessionId)
      ) {
        error(res, 409, 'hosted_session_already_attached');
        return;
      }
      const target = cancellationTargetState(
        resident.managed,
        cancellationPromptId,
      );
      if (
        target === undefined ||
        (resident.active && resident.active.promptId !== cancellationPromptId)
      ) {
        error(res, 409, 'hosted_cancel_identity_mismatch');
        return;
      }
      if (
        target === 'settled' ||
        resident.active?.promptId === cancellationPromptId
      ) {
        sendAttachment(res, sessionId, resident);
        return;
      }
      if (
        resident.hooksBusy ||
        resident.mcpBusy ||
        resident.mcpRecovering ||
        unsettledPromptId(resident) !== cancellationPromptId
      ) {
        error(res, 409, 'hosted_turn_recovery_required');
        return;
      }
      resident.hooksBusy = true;
      holdCancellation?.(resident);
    }
    // 【補足】リカバリー後始末のロード、または「後始末専用」で常駐しているセッションへのロード。
    //   - cleanupPromptId あり: 元ターンのリカバリー状態を検査し、後始末（cleanupOriginalRecovery）を実行
    //   - passiveRecovery: 定義が一致すればそのまま attachment
    //   - それ以外: 後始末専用の常駐を一度閉じて破棄し（resident = undefined）、以降で通常のコールドオープンをやり直す
    if (
      resident &&
      (cleanupPromptId !== undefined || resident.recoveryCleanupOnly)
    ) {
      const key = resident.managed.authority.sessionHeader.sessionKey;
      if (
        key.tenantId !== store.tenantId ||
        key.workspaceId !== store.workspaceId ||
        resident.storeBaseUrl !== store.baseUrl ||
        resident.active ||
        resident.hooksBusy ||
        resident.mcpBusy ||
        resident.mcpRecovering ||
        resident.mcpClosing ||
        openings.inFlight.has(sessionId)
      ) {
        error(res, 409, 'hosted_turn_recovery_required');
        return;
      }
      if (cleanupPromptId !== undefined) {
        const sequence = resident.managed.authority.committedSequence;
        const status = await inspectHostedRecovery(resident, cleanupPromptId);
        if (
          sessions.get(sessionId) !== resident ||
          openings.inFlight.has(sessionId) ||
          resident.managed.authority.committedSequence !== sequence ||
          resident.active ||
          resident.recoveredTurn ||
          resident.hooksBusy ||
          resident.mcpBusy ||
          resident.mcpRecovering ||
          resident.mcpClosing ||
          !status.inputSettled ||
          !status.continuationReady ||
          !['ready', 'cleanup_pending'].includes(status.state)
        ) {
          error(res, 409, 'hosted_turn_recovery_required');
          return;
        }
        resident.hooksBusy = true;
        try {
          await cleanupOriginalRecovery(resident, cleanupPromptId);
          sendAttachment(res, sessionId, resident);
        } catch {
          error(res, 503, 'hosted_turn_recovery_required');
        } finally {
          resident.hooksBusy = false;
        }
        return;
      }
      if (passiveRecovery) {
        if (
          (toolProfile !== undefined && toolProfile !== resident.toolProfile) ||
          mcpServers !== undefined ||
          hookCatalog !== undefined ||
          (isHostedWorkspaceShellProfile(resident.toolProfile) &&
            captureBytes !== undefined &&
            captureBytes !== resident.definition?.['captureBytes'])
        ) {
          error(res, 409, 'hosted_tool_profile_conflict');
          return;
        }
        sendAttachment(res, sessionId, resident);
        return;
      }
      openings.inFlight.add(sessionId);
      if (instance) openings.unresolved.add(sessionId);
      resident.mcpClosing = true;
      try {
        await resident.managed.close();
        await resident.stores!.close();
        for (const stop of resident.streams) stop();
        await resident.clientFiles?.close();
        resident.clientFiles = undefined;
        sessions.delete(sessionId);
        resident = undefined;
      } catch {
        if (!sessions.has(sessionId)) dropSuspension(sessionId);
        error(res, 503, 'hosted_turn_recovery_required');
        return;
      } finally {
        openings.inFlight.delete(sessionId);
      }
    }
    // H4b: a child Session arrives with its ancestry; the definition
    // document persists it so a later load answers the same depth.
    // H4b: 子 Session は自分の祖先情報（系譜 lineage）を伴って作成される。定義ドキュメントがそれを
    // 永続化するので、後のロードでも同じ深さを答えられる。
    let lineage:
      | {
          parentSessionId: string;
          rootSessionId: string;
          parentChildRunId: string;
          depth: number;
        }
      | undefined;
    try {
      const rawLineage = body?.['lineage'];
      const value =
        rawLineage === undefined || rawLineage === null
          ? null
          : object(rawLineage);
      if (rawLineage !== undefined && rawLineage !== null && value === null)
        throw new Error('Invalid child lineage.');
      if (value) {
        const parentSessionId = value['parentSessionId'];
        const rootSessionId = value['rootSessionId'];
        const parentChildRunId = value['parentChildRunId'];
        const depth = value['depth'];
        if (
          !create ||
          typeof parentSessionId !== 'string' ||
          !HOSTED_UUID.test(parentSessionId) ||
          typeof rootSessionId !== 'string' ||
          !HOSTED_UUID.test(rootSessionId) ||
          typeof parentChildRunId !== 'string' ||
          parentChildRunId.length < 1 ||
          parentChildRunId.length > 128 ||
          !Number.isSafeInteger(depth) ||
          (depth as number) < 1 ||
          (depth as number) > 8
        )
          throw new Error('Invalid child lineage.');
        lineage = {
          parentSessionId,
          rootSessionId,
          parentChildRunId,
          depth: depth as number,
        };
      }
    } catch {
      error(res, 400, 'invalid_hosted_lineage');
      return;
    }
    // 【補足】常駐セッションへのライフサイクル（close/delete）用ロード。定義が一致し実行中作業が無ければ、
    // ストアにライフサイクル権限を設定して書き込み可能かを確認し、mcpClosing を立てて attachment を返す。
    // 失敗したら以前の権限に戻す。
    if (resident !== undefined && lifecycle) {
      if (
        !isDeepStrictEqual(store, resident.storeDescriptor) ||
        toolProfile !== resident.toolProfile ||
        (mcpServers !== undefined &&
          !isDeepStrictEqual(
            mcpServers,
            resident.definition?.['mcpServers'],
          )) ||
        (hookCatalog !== undefined &&
          !isDeepStrictEqual(
            hookCatalog,
            resident.definition?.['hookCatalog'],
          )) ||
        (resident.lifecycle &&
          resident.lifecycle.operationId !== lifecycle.operationId)
      ) {
        error(res, 409, 'hosted_session_already_attached');
        return;
      }
      if (
        resident.active ||
        resident.mcpBusy ||
        resident.mcpRecovering ||
        resident.hooksBusy
      ) {
        error(res, 409, 'hosted_turn_active');
        return;
      }
      const previous = resident.lifecycle;
      resident.hooksBusy = true;
      resident.stores!.setLifecycleAuthority(lifecycle);
      try {
        await resident.stores!.assertWritable();
        resident.lifecycle = lifecycle;
        resident.lifecycleProtocolVersion = lifecycleProtocolVersion;
        resident.mcpClosing = true;
        sendAttachment(res, sessionId, resident);
      } catch (cause) {
        resident.stores!.setLifecycleAuthority(previous);
        debugLogger.warn('Hosted lifecycle attachment claim rejected:', cause);
        error(res, 503, 'managed_session_open_failed');
      } finally {
        resident.hooksBusy = false;
      }
      return;
    }
    // The re-answer hands over the resident Session's client id again, so
    // both below branches re-prove the store identity the attachment was
    // opened with once, before either runs: the writer fence proves the
    // generation, this proves the tenant/Workspace the caller claims to
    // continue for. A drifted Session Store address is the caller's own
    // lookup failing, so it answers a retryable conflict with its own code.
    //
    // 日本語
    // 再応答（re-answer）は常駐 Session の clientId を再び渡すことになるので、下の 2 つの分岐のどちらを
    // 実行する前にも、アタッチメントを開いたときのストアの同一性を一度だけ再証明する。書き込みフェンスは
    // 世代を証明し、ここでは呼び出し元が継続すると主張するテナント/Workspace を証明する。Session Store の
    // アドレスがずれているのは呼び出し元自身の検索の失敗なので、専用のコードで再試行可能な衝突（409）を返す。
    if (resident !== undefined && !create) {
      const key = resident.managed.authority.sessionHeader.sessionKey;
      if (
        key.tenantId !== store.tenantId ||
        key.workspaceId !== store.workspaceId
      ) {
        error(res, 409, 'hosted_session_already_attached');
        return;
      }
      if (resident.storeBaseUrl !== store.baseUrl) {
        error(res, 409, 'hosted_session_store_mismatch');
        return;
      }
      // The owner proven above restates the host's capability; a later
      // Turn reads it, never a stale one from the first attach.
      // 上で証明された所有者がホストの能力を改めて指定する。後のターンはそれを読み、
      // 最初のアタッチ時の古い値を読むことはない。
      if (
        (resident.publicChildAgentsVersion ?? 0) !== publicChildAgentsVersion
      ) {
        error(res, 409, 'hosted_tool_profile_conflict');
        return;
      }
      if (
        !isDeepStrictEqual(
          resident.publicChildModelRoute,
          publicChildModelRoute,
        )
      ) {
        error(res, 409, 'hosted_tool_profile_conflict');
        return;
      }
      if (
        !isDeepStrictEqual(
          resident.publicChildExtensionAgent,
          publicChildExtensionAgent,
        )
      ) {
        error(res, 409, 'hosted_tool_profile_conflict');
        return;
      }
      if (!isDeepStrictEqual(resident.initialSelection, initialSelection)) {
        error(res, 409, 'hosted_tool_profile_conflict');
        return;
      }
      // 【補足】子エージェントの起動可否を更新する。子エージェント管理があれば、その直列化キュー
      // （serialized）の中で変更して、進行中の子エージェント操作と競合しないようにする。
      if (resident.childAgents) {
        await resident.childAgents.serialized(async () => {
          resident.publicChildLaunchEnabled =
            body?.['suppressChildAgents'] !== true;
        });
      } else {
        resident.publicChildLaunchEnabled =
          body?.['suppressChildAgents'] !== true;
      }
      if (resident.publicChildAgentsVersion === 1)
        await resident.childAgents?.stopCancelledSources();
      resident.childWorkspaces = childWorkspaces;
      resident.childSnapshots = childSnapshots;
      // 【補足】アイドルで未決着ターンも無いのに後始末負債が残っていれば、ここで清算を再試行する
      // （失敗してもログだけ残して続行）。
      if (
        !resident.active &&
        brokerOptions &&
        hasHostedCleanupDebt(resident.managed) &&
        !unsettledPromptId(resident)
      ) {
        try {
          await retryHostedCleanup(resident, brokerOptions);
        } catch (cause) {
          writeStderrLineSafe(
            'qwen serve: Cleanup remains owed: ' + String(cause),
          );
        }
      }
      // The cancellation signal pays identically on an attached re-answer
      // (R9-2): the settle separation lived only on the first-load branch,
      // so a cancellation takeover forced onto an attached Session fell
      // into the passive kernel — which never advances a durable wait
      // passively, and threw the park back as an unknown phase once the
      // wait had ended since the attach. The no-tool arm settles
      // unconditionally here too, and the owed-work gate reads the work
      // exactly as on the first load.
      //
      // 日本語
      // キャンセル信号は、アタッチ済みの再応答でもまったく同じように清算される（R9-2）。以前は決着の分離が
      // 最初のロードの分岐にしか無かったため、アタッチ済み Session に強制されたキャンセル引き継ぎは受動処理の
      // 中核へ落ちていた。受動処理は永続的な待機を受動的に進めることはなく、アタッチ以降に待機が終わっていると
      // 停止（park）を未知のフェーズとして投げ返していた。ツール無しの経路はここでも無条件に決着させ、
      // 返却義務のある作業のゲートは最初のロードとまったく同じように作業を読む。
      if (
        !resident.hooks &&
        resident.active === undefined &&
        (passiveRecovery || driveRecovery) &&
        body?.['cancellationTakeover'] === true
      ) {
        const parkedForCancellation = unsettledPromptId(resident);
        if (
          parkedForCancellation !== undefined &&
          (resident.toolProfile === undefined ||
            !brokerOptions ||
            (await parkNeedsNoRuntimeSettlement(resident.managed)))
        ) {
          if (resident.active !== undefined) {
            error(res, 409, 'hosted_session_already_attached');
            return;
          }
          if (typeof cancellationPromptId === 'string') {
            const target = cancellationTargetState(
              resident.managed,
              cancellationPromptId,
            );
            if (target === 'settled') {
              sendAttachment(res, sessionId, resident);
              return;
            }
            if (
              target !== 'pending' ||
              parkedForCancellation !== cancellationPromptId ||
              unsettledPromptId(resident) !== cancellationPromptId
            ) {
              error(res, 409, 'hosted_cancel_identity_mismatch');
              return;
            }
          }
          try {
            await settleCancelledHarnessTurn(
              resident.managed,
              resident,
              sessionId,
              parkedForCancellation,
            );
            if (sessions.get(sessionId) !== resident) {
              error(res, 404, 'hosted_session_not_found');
              return;
            }
            if (resident.mcpClosing) {
              error(res, 409, 'hosted_session_closing');
              return;
            }
            writeStderrLineSafe(
              `qwen serve: Hosted Session ${sessionId} settles the cancelled park on the redriven load: prompt=${parkedForCancellation}`,
            );
            // The settle discharged the parked Turn, so the undriven
            // marker an earlier load's lost reply armed has nothing left
            // to guard and no route left to discharge it — continue and
            // cancel only ever settleReplay a settled Turn. Disarm it
            // with the re-answer, or /prompt refuses this Session for
            // the rest of the incarnation.
            //
            // 日本語
            // 決着によって停止中ターンは片付いたので、以前のロードの失われた応答が設定した未駆動マーカーには、
            // もう守る対象も、それを解除するルートも無い（continue と cancel は決着済みターンに対して
            // settleReplay するだけ）。再応答と一緒に解除しないと、この世代の間ずっと /prompt が
            // この Session を拒否してしまう。
            resident.recoveredTurn = undefined;
            // The journal owes nothing more: the re-answer carries the
            // refreshed watermark the already-running stream settles from.
            // ジャーナルにはもう返却義務は無い。再応答は、既に動いているストリームが決着の基準とする
            // 更新済みのウォーターマークを運ぶ。
            refusedAdoptions.delete(sessionId);
            sendAttachment(res, sessionId, resident);
            return;
          } catch (cause) {
            writeStderrLineSafe(
              `qwen serve: Hosted Session ${sessionId} redrive refused (takeover_failed): profile=${resident.toolProfile ?? 'none'} broker=${brokerOptions ? 'ready' : 'none'} settle=${sanitizeDaemonLogLine(String(cause))}`,
            );
            error(res, 409, 'hosted_turn_recovery_required', 'takeover_failed');
            return;
          }
        }
      }
    }
    if (
      openings.inFlight.has(sessionId) ||
      (resident && (create || (!passiveRecovery && !driveRecovery)))
    ) {
      error(res, 409, 'hosted_session_already_attached');
      return;
    }
    // A continuation load redriven after a lost reply is answered from the
    // Session it already attached: the writer fence above proves this load
    // targets this generation, and no continue/cancel can have been admitted
    // since (its identities ride the lost reply), so the resident state is
    // still exactly what the first load left behind. Answer again from that
    // state instead of wedging the Turn on a 409 loop; the re-run is read-only
    // apart from the Broker acquire, which is idempotent under the same
    // Runtime Session identity. A passive load takes the stricter resident
    // path below, which validates the store and the tool profile first.
    //
    // 日本語
    // 応答が失われた後に再駆動された継続ロードには、既にアタッチ済みの Session から応答する。上の書き込み
    // フェンスがこのロードがこの世代を対象とすることを証明しており、それ以降に continue/cancel が受理された
    // はずもない（それらに必要な識別子は失われた応答に載っていた）ので、常駐状態は最初のロードが残したもの
    // そのままである。ターンを 409 のループで行き詰まらせる代わりに、その状態から再度応答する。再実行は
    // Broker の取得（acquire）を除いて読み取り専用で、その取得も同じ Runtime Session ID のもとで冪等である。
    // 受動ロードは、先にストアとツールプロファイルを検証する、より厳しい下の常駐経路を通る。
    // 【補足】この分岐の流れ:
    //   1. 停止中ターン（parked）が無ければ、同じ attachment を再送するだけ
    //   2. 停止中ターンが既に実行中なら同じく再送
    //   3. MCP 無しの場合: コミット済みモデル出力があれば決着投影、モデル要求/承認継続/メモリ結果があれば
    //      startHostedRecoveredTurn でターンを再開
    //   4. それ以外は recoverHostedRuntimeTurn で Broker 上の Runtime ターンを回復する
    if (resident !== undefined && driveRecovery && !passiveRecovery) {
      if (resident.hooks) {
        error(res, 409, 'hosted_session_already_attached');
        return;
      }
      const parked = unsettledPromptId(resident);
      if (parked === undefined) {
        // No single parked Turn: the first load's answer still holds, so the
        // redrive gets the same attachment restated — including a blocked
        // Session, whose recoveryRequired the coordinator already handles.
        // A marker whose parked Turn left the unsettled set has no route
        // left to discharge it, so the restatement discharges it; a marker
        // whose Turn is still among several unsettled inputs keeps the
        // fail-closed posture that state already has.
        //
        // 日本語
        // 停止中ターンが 1 つに定まらない: 最初のロードの応答がまだ有効なので、再駆動には同じ attachment を
        // 改めて返す（ブロック中の Session も含む。その recoveryRequired はコーディネーターが既に扱っている）。
        // 停止中ターンが未決着集合から抜けたマーカーには、それを解除するルートが残っていないので、この再送で
        // 解除する。ターンがまだ複数の未決着入力の中にあるマーカーは、その状態が既に持つフェイルクローズ
        // （安全側に閉じる）の姿勢を維持する。
        if (
          resident.recoveredTurn !== undefined &&
          !unsettledInputs(resident).has(resident.recoveredTurn)
        )
          resident.recoveredTurn = undefined;
        if (stopMessages) resident.messagesStopped = true;
        refusedAdoptions.delete(sessionId);
        sendAttachment(res, sessionId, resident);
        return;
      }
      if (resident.active?.promptId === parked) {
        sendAttachment(res, sessionId, resident);
        return;
      }
      if (resident.active !== undefined) {
        error(res, 409, 'hosted_session_already_attached');
        return;
      }
      // Only a load this resident Session admits may stop its messages,
      // and before the recovery it drives can start one.
      // この常駐 Session が受理したロードだけがそのメッセージを停止でき、それは駆動するリカバリーが
      // メッセージを開始しうる前でなければならない。
      if (stopMessages) resident.messagesStopped = true;
      if (!resident.mcp) {
        if (resident.mcpClosing) {
          noteOwedAdoption(resident, sessionId);
          return error(res, 409, 'hosted_session_closing');
        }
        if (resident.mcpRecovering)
          return error(res, 409, 'hosted_turn_active');
        resident.mcpRecovering += 1;
        try {
          const committed = await findHostedCommittedModelOutput(
            resident.managed,
            parked,
          );
          if (committed) {
            if (sessions.get(sessionId) !== resident) {
              noteOwedAdoption(resident, sessionId);
              return error(res, 404, 'hosted_session_not_found');
            }
            if (resident.mcpClosing) {
              noteOwedAdoption(resident, sessionId);
              return error(res, 409, 'hosted_session_closing');
            }
            runSettleProjection(
              resident,
              sessionId,
              parked,
              brokerOptions,
              true,
            );
            sendAttachment(res, sessionId, resident);
            return;
          }
          const model = await findHostedModelRequest(resident.managed, parked);
          const approval =
            hostedApprovalResumeShapeRefusal(resident, brokerOptions) ===
            undefined
              ? await findHostedApprovalContinuation(resident.managed, parked)
              : undefined;
          const memoryResults =
            resident.memory &&
            !model &&
            !approval &&
            (await parkNeedsNoRuntimeSettlement(resident.managed))
              ? await findHostedMemoryResults(resident.managed, parked)
              : undefined;
          if (model || approval || memoryResults) {
            const text = await hostedOriginalPromptText(
              resident.managed,
              parked,
            );
            if (text === undefined)
              throw new HostedToolRecoveryRequiredError(
                'Original Prompt is missing.',
              );
            if (sessions.get(sessionId) !== resident) {
              noteOwedAdoption(resident, sessionId);
              return error(res, 404, 'hosted_session_not_found');
            }
            if (resident.mcpClosing) {
              noteOwedAdoption(resident, sessionId);
              return error(res, 409, 'hosted_session_closing');
            }
            await startHostedRecoveredTurn(
              resident,
              sessionId,
              cwd,
              { promptId: parked, text, parts: memoryResults ?? [] },
              brokerOptions,
              approval,
              model,
            );
            if (sessions.get(sessionId) !== resident) {
              noteOwedAdoption(resident, sessionId);
              return error(res, 404, 'hosted_session_not_found');
            }
            if (resident.mcpClosing) {
              noteOwedAdoption(resident, sessionId);
              return error(res, 409, 'hosted_session_closing');
            }
            sendAttachment(res, sessionId, resident);
            return;
          }
        } catch (cause) {
          if (
            cause instanceof HostedRecoveryQuiescingError &&
            !resident.managed.authority.writesStopped
          ) {
            error(res, 409, 'hosted_harness_quiescing');
            return;
          }
          // #17260: the parked Turn's saved public-child profile belongs
          // to a topology this Harness cannot open. The durable verdict
          // never changes on retry, so answer the typed terminal decline
          // instead of the retriable refusal that kept the coordinator's
          // recovery sweep re-driving it forever.
          //
          // 日本語
          // #17260: 停止中ターンに保存された公開子エージェントのプロファイルは、この Harness が開けない
          // 構成に属している。永続的な判定はリトライしても変わらないので、コーディネーターのリカバリー巡回が
          // 永遠に再駆動し続けていた再試行可能な拒否ではなく、型付きの終端的な辞退（decline）で応答する。
          if (cause instanceof HostedPublicChildRecoveryProfileChanged) {
            recoveryDeclined(res, 'public_child_recovery_unsupported');
            return;
          }
          // A failed read in this retry leaves the original Broker park owed.
          // このリトライでの読み取り失敗は、元の Broker 上の停止（park）を返却義務のあるまま残す。
          if (
            resident.runtimeRecoveryPromptId !== parked ||
            resident.managed.authority.writesStopped
          )
            blockRecovery(resident, namedStoreFailure(cause));
          writeStderrLineSafe(
            'qwen serve: Hosted recovery redrive failed: ' + String(cause),
          );
          error(res, 409, 'hosted_turn_recovery_required');
          return;
        } finally {
          resident.mcpRecovering -= 1;
        }
      }
      if (resident.toolProfile === undefined || !brokerOptions) {
        recoveryDeclined(res, 'model_start');
        return;
      }
      let recovery: HostedRuntimeRecoveryReport;
      try {
        const outcome = await recoverHostedRuntimeTurn({
          session: resident.managed,
          canStart: resident.poolAccepting,
          sessionId,
          cwd,
          promptId: parked,
          brokerOptions,
          passive: false,
          children: resident.childAgents,
          teams: resident.teams,
          messages: resident.messages,
          commands: resident.commands,
          leaseAlreadyHeld: resident.runtimeLeaseHeld?.promptId === parked,
        });
        if (outcome.kind === 'declined') {
          recoveryDeclined(res, outcome.reason);
          return;
        }
        if (outcome.kind === 'inapplicable') {
          await answerResidentInapplicable(res, sessionId, resident, parked);
          return;
        }
        recovery = outcome.turn.report;
        // Arm the undriven marker exactly like the first load does: the
        // re-answer advertises the same drivable recovery, and without the
        // marker a fresh /prompt is admitted over the parked executions the
        // report describes. An undrivable re-answer DISARMS the marker an
        // earlier load's lost reply armed — its marker would have no
        // discharger, since the coordinator fails an undrivable report
        // without ever calling continue/cancel.
        //
        // 日本語
        // 最初のロードとまったく同じように未駆動マーカーを設定する。再応答は同じ駆動可能なリカバリーを通知し、
        // マーカーが無いと、レポートが記述する停止中の実行の上に新しい /prompt が受理されてしまう。
        // 駆動不能な再応答は、以前のロードの失われた応答が設定したマーカーを解除する。コーディネーターは
        // 駆動不能なレポートを continue/cancel を呼ばずに失敗扱いにするので、そのマーカーを解除する者がいなくなるため。
        resident.recoveredTurn = outcome.turn.drivable
          ? outcome.turn.promptId
          : undefined;
        if (outcome.turn.acquiredRuntime) {
          resident.runtimeLeaseHeld = {
            promptId: outcome.turn.promptId,
            runtimeSessionId: outcome.turn.runtimeSessionId,
          };
          resident.runtimeLeaseOwedByTerminalRoute = false;
        }
      } catch (cause) {
        writeStderrLineSafe(
          `qwen serve: Hosted Harness recovery re-answer of session ${sessionId} failed: ${sanitizeDaemonLogLine(String(cause))}`,
        );
        if (
          cause instanceof HostedRecoveryQuiescingError &&
          !resident.managed.authority.writesStopped
        ) {
          error(res, 409, 'hosted_harness_quiescing');
          return;
        }
        // Retry-inviting, like the first load's recovery failure; the
        // attached Session keeps its owed lease for the next redrive. A
        // stopped writer outranks the takeover label, exactly as the
        // blocked-first rule writes_stopped beats turn_blocked (R1-3).
        //
        // 日本語
        // 最初のロードのリカバリー失敗と同様に、再試行を促す応答にする。アタッチ済み Session は次の再駆動の
        // ために返却義務のあるリースを保持し続ける。書き込み停止（writes_stopped）は takeover_failed より優先される
        // （ブロック優先規則で writes_stopped が turn_blocked に勝つのとまったく同じ。R1-3）。
        error(
          res,
          409,
          'hosted_turn_recovery_required',
          resident.managed.authority.writesStopped
            ? 'writes_stopped'
            : 'takeover_failed',
        );
        return;
      }
      // A teardown admitted during the await above released nothing (the
      // lease was not recorded yet) and left no route to hand it back.
      // 上の await の間に受理された後始末は何も解放しておらず（リースがまだ記録されていなかった）、
      // それを返却するルートも残していない。
      // 【補足】そのため noteOwedAdoption() で「引き取ったが返却義務がある」ことを記録しておく。
      if (sessions.get(sessionId) !== resident) {
        noteOwedAdoption(resident, sessionId);
        error(res, 404, 'hosted_session_not_found');
        return;
      }
      if (resident.mcpClosing) {
        noteOwedAdoption(resident, sessionId);
        error(res, 409, 'hosted_session_closing');
        return;
      }
      if (
        resident.runtimeRecoveryPromptId === parked &&
        resident.recoveredTurn === parked &&
        resident.active === undefined &&
        !resident.managed.authority.writesStopped &&
        !resident.cleanupBlocked &&
        resident.recoveryCancelPromptId === undefined &&
        unsettledPromptId(resident) === parked &&
        recovery.phase === 'results_ready' &&
        recovery.checkpointId ===
          resident.managed.authority.latestCheckpoint?.checkpointId &&
        recovery.activationId === resident.managed.activation.activationId
      )
        liftRecoveryBlock(resident);
      refusedAdoptions.delete(sessionId);
      sendAttachment(res, sessionId, resident, recovery);
      return;
    }
    // 【補足】常駐セッションへの受動的な引き継ぎロード（passiveRecovery）。書き込み権の再取得や作業の駆動はせず、
    // 停止中ターンがあれば recoverHostedRuntimeTurn(passive: true) で Runtime の状態を引き取り、
    // その報告を attachment に添えて返す。
    if (resident) {
      if (
        toolProfile === undefined &&
        isHostedWorkspaceProfile(resident.toolProfile)
      )
        toolProfile = resident.toolProfile;
      const definition = resident.definition;
      if (
        definition?.['toolProfile'] !== toolProfile ||
        JSON.stringify(definition?.['mcpServers']) !==
          JSON.stringify(mcpServers) ||
        !isDeepStrictEqual(
          definition?.['hookCatalog'],
          hookCatalog ?? definition?.['hookCatalog'],
        ) ||
        (isHostedWorkspaceShellProfile(toolProfile) &&
          captureBytes !== undefined &&
          definition?.['captureBytes'] !== captureBytes)
      ) {
        error(res, 409, 'hosted_tool_profile_conflict');
        return;
      }
      // Only a load this resident Session admits may stop its messages: an
      // identity, admission or profile refusal above changes nothing.
      // この常駐 Session が受理したロードだけがメッセージを停止できる。上での同一性・受付・プロファイルによる
      // 拒否は何も変更しない。
      if (stopMessages) resident.messagesStopped = true;
      try {
        // Reuse the live owner without reopening its writer or driving work.
        // A lost passive-load reply must still report a parked Runtime Turn.
        // 書き込み権を開き直したり作業を駆動したりせず、生きている所有者を再利用する。受動ロードの応答が
        // 失われた場合でも、停止中の Runtime ターンは報告しなければならない。
        let recovery: HostedRuntimeRecoveryReport | undefined;
        const parked = !resident.active && unsettledPromptId(resident);
        if (resident.mcpClosing) {
          error(res, 409, 'hosted_session_closing');
          return;
        }
        if (
          !resident.active &&
          !parked &&
          hasUnsettledInput(
            resident,
            resident.managed.authority.committedSequence,
          )
        ) {
          error(res, 409, 'hosted_turn_recovery_required', 'inputs_unsettled');
          return;
        }
        if (parked) {
          if (!resident.toolProfile || !brokerOptions || resident.hooks) {
            error(
              res,
              409,
              'hosted_turn_recovery_required',
              'takeover_unsupported',
            );
            return;
          }
          // The adoption this await publishes lands on a Session every route
          // can still reach, so the recovery holds close()'s own fence: a
          // concurrent teardown would otherwise release a lease that is still
          // mid-adoption and persist the record RELEASED.
          //
          // 日本語
          // この await が公開する引き取り（adoption）は、どのルートからもまだ到達できる Session 上に載るので、
          // リカバリーは close() 自身のフェンス（mcpRecovering）を保持する。そうしないと、並行する後始末が
          // まだ引き取り途中のリースを解放し、レコードを RELEASED として永続化してしまう。
          resident.mcpRecovering += 1;
          try {
            const outcome = await recoverHostedRuntimeTurn({
              session: resident.managed,
              canStart: resident.poolAccepting,
              sessionId,
              cwd: resident.cwd,
              promptId: parked,
              brokerOptions,
              passive: true,
              onPassiveRuntimeAcquired: (runtimeSessionId) => {
                resident.runtimeLeaseHeld = {
                  promptId: parked,
                  runtimeSessionId,
                };
                resident.runtimeLeaseOwedByTerminalRoute = false;
              },
            });
            if (outcome.kind === 'recovered') {
              recovery = outcome.turn.report;
              // Arm the undriven marker only for a recovery the producer
              // itself judges drivable — the coordinator fails an
              // undrivable one without ever arriving, and the Session must
              // not refuse every later route forever. An undrivable report
              // DISARMS a marker an earlier load armed for the same park:
              // nothing would ever discharge it otherwise.
              //
              // 日本語
              // 未駆動マーカーは、生成側自身が駆動可能と判断したリカバリーに対してだけ設定する。コーディネーターは
              // 駆動不能なものを（こちらに来ることなく）失敗扱いにするので、Session が以後のすべてのルートを永遠に
              // 拒否するようなことがあってはならない。駆動不能なレポートは、同じ停止に対して以前のロードが設定した
              // マーカーを解除する（そうしないと、それを解除する者が永遠に現れない）。
              resident.recoveredTurn = outcome.turn.drivable
                ? outcome.turn.promptId
                : undefined;
            } else if (outcome.kind === 'inapplicable') {
              await answerResidentInapplicable(
                res,
                sessionId,
                resident,
                parked,
              );
              return;
            } else {
              // A declined passive load was refused before any adoption, so
              // nothing is owed; the typed code tells the coordinator the
              // refusal is terminal.
              // 辞退された受動ロードは引き取りの前に拒否されているので、返却義務は何も無い。
              // 型付きのコードで、その拒否が終端的であることをコーディネーターに伝える。
              recoveryDeclined(res, outcome.reason);
              return;
            }
            if (
              !resident.active &&
              unsettledPromptId(resident) &&
              (!recovery ||
                parked !== unsettledPromptId(resident) ||
                recovery.checkpointId !==
                  resident.managed.authority.latestCheckpoint?.checkpointId ||
                recovery.activationId !==
                  resident.managed.activation.activationId)
            ) {
              noteOwedAdoption(resident, sessionId);
              error(
                res,
                409,
                'hosted_turn_recovery_required',
                'takeover_failed',
              );
              return;
            }
          } finally {
            resident.mcpRecovering -= 1;
          }
        }
        // The fence above covers the whole adoption, so these exits answer
        // only a Session another route already dropped.
        // 上のフェンスが引き取り全体を覆っているので、これらの出口が応答するのは、別のルートが既に破棄した
        // Session の場合だけである。
        if (sessions.get(sessionId) !== resident) {
          noteOwedAdoption(resident, sessionId);
          error(res, 404, 'hosted_session_not_found');
          return;
        }
        if (resident.mcpClosing) {
          noteOwedAdoption(resident, sessionId);
          error(res, 409, 'hosted_session_closing');
          return;
        }
        // A marker whose parked Turn left the unsettled set has no route left
        // to discharge it, so this answer discharges it — the drive redrive's
        // restatement does the same.
        // 停止中ターンが未決着集合から抜けたマーカーには、それを解除するルートが残っていないので、
        // この応答で解除する（駆動型の再駆動での再送も同じことをする）。
        if (
          resident.recoveredTurn !== undefined &&
          !unsettledInputs(resident).has(resident.recoveredTurn)
        )
          resident.recoveredTurn = undefined;
        refusedAdoptions.delete(sessionId);
        sendAttachment(
          res,
          sessionId,
          resident,
          resident.active || !unsettledPromptId(resident)
            ? undefined
            : recovery,
        );
      } catch {
        noteOwedAdoption(resident, sessionId);
        error(res, 409, 'hosted_turn_recovery_required', 'takeover_failed');
      }
      return;
    }
    // 【補足】ここからコールドオープン（常駐セッションが無い場合）。テナント/Workspace/セッション ID から
    // セッションキーを作り、HTTP 経由のマネージドセッションストア群（ジャーナル・リソース）を生成する。
    const sessionKey = {
      tenantId: store.tenantId,
      workspaceId: store.workspaceId,
      sessionId,
    };
    let stores: ReturnType<typeof createHttpManagedSessionStores>;
    try {
      stores = createHttpManagedSessionStores({
        baseUrl: store.baseUrl,
        sessionKey,
        writerId: store.writerId,
        leaseDurationMs: store.leaseDurationMs,
        ...(store.writerToken === undefined
          ? {}
          : { writerToken: store.writerToken }),
        ...(store.allowInsecureHttp === undefined
          ? {}
          : { allowInsecureHttp: store.allowInsecureHttp }),
      });
    } catch (cause) {
      debugLogger.warn('managed session store descriptor refused:', cause);
      error(
        res,
        400,
        'invalid_managed_session_store',
        undefined,
        cause instanceof Error ? cause.message : String(cause),
      );
      return;
    }
    if (lifecycle) stores.setLifecycleAuthority(lifecycle);
    // Refuse before the create publishes resources or registers its
    // opening: a cap-refused create must leave no unreferenced resources
    // and no unresolvedOpenings debt for the control plane's retry loop.
    //
    // 日本語
    // 作成がリソースを公開したりオープンを登録したりする前に拒否する。上限で拒否された作成は、
    // 参照されないリソースも、コントロールプレーンの再試行ループに対する unresolvedOpenings の負債も残してはならない。
    if (coldOpensInFlight >= coldOpenLimit) {
      suspensionStats.openBusyRefusals += 1;
      return error(res, 409, 'hosted_session_open_busy');
    }
    coldOpensInFlight += 1;
    res.locals['coldOpenSlot'] = true;
    res.locals['coldOpenStart'] = Date.now();
    openings.inFlight.add(sessionId);
    let managed: ManagedSession | undefined;
    try {
      // 【補足】新規作成時は、セッション定義（エージェント定義・プロファイル・MCP・フック・承認設定・系譜など）を
      // JSON にして 'managed-definition' リソースとして公開し、作業ディレクトリを 'managed-root' として公開する。
      // ロード時（create = false）は既存の定義を読むので refs は undefined。
      const refs = create
        ? {
            definitionRef: await stores.resourceStore.publish(
              'managed-definition',
              Buffer.from(
                JSON.stringify({
                  engine: 'managed',
                  sessionId,
                  ...(agentDefinition ? { agentDefinition } : {}),
                  ...(modelConfigDigest ? { modelConfigDigest } : {}),
                  ...(memoryStoreId ? { memoryStoreId } : {}),
                  ...(publicChildAgentsVersion === 1
                    ? { publicChildAgentsVersion }
                    : {}),
                  ...(publicChildModelRoute ? { publicChildModelRoute } : {}),
                  ...(publicChildExtensionAgent
                    ? { publicChildExtensionAgent }
                    : {}),
                  ...(initialSelection ? { initialSelection } : {}),
                  ...(sessionSkillsRef ? { sessionSkillsRef } : {}),
                  ...(toolProfile ? { toolProfile } : {}),
                  ...(foregroundOnly ? { foregroundOnly: true } : {}),
                  ...(mcpServers ? { mcpServers } : {}),
                  ...(hookCatalog ? { hookCatalog } : {}),
                  ...(isHostedWorkspaceShellProfile(toolProfile) ||
                  isHostedWorkspaceExternalShellProfile(toolProfile)
                    ? { captureBytes }
                    : {}),
                  ...(approval
                    ? hostedApprovalDefinition(
                        approval,
                        !agentDefinition &&
                          (toolProfile === HOSTED_WORKSPACE_FILE_PROFILE ||
                            toolProfile ===
                              HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE ||
                            isHostedWorkspaceExternalShellProfile(
                              toolProfile,
                            ) ||
                            toolProfile === HOSTED_WORKSPACE_FILE_PROFILE_V3 ||
                            isHostedWorkspaceShellProfile(toolProfile)),
                      )
                    : {}),
                  // H4b: a child's ancestry persists with its definition,
                  // so a load answers its depth without a second channel.
                  // H4b: 子の祖先情報は定義と一緒に永続化されるので、ロードは別経路なしで深さを答えられる。
                  ...(lineage ? { lineage } : {}),
                }),
              ),
            ),
            rootSnapshotRef: await stores.resourceStore.publish(
              'managed-root',
              Buffer.from(JSON.stringify({ cwd })),
            ),
            createdBy: 'hosted-harness',
          }
        : undefined;
      // 【補足】マネージドセッション（ジャーナルの書き込み権・アクティベーションリース付き）を開く。
      // 作成時は requireNew で新規であることを要求し、ロード時はストアからジャーナルを復元する。
      // 実装は packages/core/src/managed-runtime/managed-session-assembly.ts。所要時間はコールドオープン統計用。
      const storeRecoveryStart = Date.now();
      managed = await openManagedSession({
        runtimeBaseDir: cwd,
        transcriptPath: '',
        sessionId,
        sessionKey,
        cwd,
        version: 'hosted-harness/1',
        workerId: contract.bootId,
        activationLeaseDurationMs: store.leaseDurationMs,
        journalStore: stores.journalStore,
        resourceStore: stores.resourceStore,
        ...(refs
          ? { create: refs, requireNew: true }
          : { retainVerifiedResources: true }),
      });
      res.locals['coldOpenStoreMs'] = Date.now() - storeRecoveryStart;
      if (stores.supportsModelDiagnostics?.())
        await enableManagedSessionDiagnostics(managed);
      if (stores.supportsExecutionDiagnostics?.())
        await enableManagedExecutionDiagnostics(managed);
      if (!acceptingWork()) {
        await managed.close();
        error(res, 409, 'hosted_harness_quiescing');
        return;
      }
      if (typeof cancellationPromptId === 'string') {
        const target = cancellationTargetState(managed, cancellationPromptId);
        if (target === undefined) {
          await managed.close();
          error(res, 409, 'hosted_cancel_identity_mismatch');
          return;
        }
        if (target === 'settled') cleanupPromptId = cancellationPromptId;
      }
      // Taken now, so the authority keeps none of it for the Session's
      // lifetime; a cold Workspace load reuses it below.
      // 今ここで取り出すので、authority は Session の生存期間中それを保持しない。下のコールドな Workspace ロードで再利用する。
      const preverified =
        await managed.authority.takeVerifiedExtensionResources();
      // 【補足】保存済みのセッション定義を読み込み、外部系プロファイルの場合は、それが使えない機能
      // （フック・MCP・子実行・自動化・チャネル・チーム等）のドメインイベントがジャーナルに無いことを確認する。
      const definition = object(
        JSON.parse(
          (
            await managed.resources.read(
              managed.authority.sessionHeader.definitionRef,
            )
          ).toString('utf8'),
        ),
      );
      const externalFiles =
        definition?.['toolProfile'] === HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE;
      const externalShell = isHostedWorkspaceExternalShellProfile(
        definition?.['toolProfile'],
      );
      if (
        (externalFiles || externalShell) &&
        (!contract.features?.includes(definition?.['toolProfile'] as string) ||
          contract.lifecycleProtocolVersion !== 1 ||
          hasHostedExternalExcludedOptions(body, definition?.['toolProfile']) ||
          hasHostedExternalExcludedOptions(
            definition,
            definition?.['toolProfile'],
          ) ||
          managed.authority
            .eventsInSequenceRange(1, managed.authority.committedSequence)
            .some(
              (event) =>
                event.kind === 'domain.committed' &&
                [
                  'hook_registration',
                  'hook_execution',
                  'mcp_configuration',
                  'mcp_operation',
                  'child_run',
                  'monitor_run',
                  'schedule',
                  'automation_run',
                  'child_acceptance',
                  'session_message',
                  'channel_route',
                  'channel_delivery',
                  'team_state',
                  'team_task',
                  'team_plan',
                  'session_command',
                ].includes(event.payload['domain'] as string),
            ))
      ) {
        await managed.close();
        return error(res, 409, 'hosted_tool_profile_conflict');
      }
      // 【補足】保存済み定義と今回の要求の一致を検証する（モデル設定・メモリ・エージェント定義・スキル参照）。
      // 一致すればエージェント指示文とスキルカタログを読み込む。不一致は 409 hosted_agent_definition_conflict。
      let savedAgentDefinition: HostedAgentDefinition | undefined;
      let savedSessionSkillsRef: ManagedSessionDurableRef | undefined;
      let skills: HostedSkillCatalog | undefined;
      try {
        if (
          parseHostedModelConfigDigest(definition?.['modelConfigDigest']) !==
          modelConfigDigest
        ) {
          throw new Error('Session model configuration binding changed.');
        }
        if (
          parseHostedMemoryStoreId(definition?.['memoryStoreId']) !==
          memoryStoreId
        )
          throw new Error('Session personal memory binding changed.');
        savedAgentDefinition = parseHostedAgentDefinition(
          definition?.['agentDefinition'],
        );
        savedSessionSkillsRef = parseSessionSkillsRef(
          definition?.['sessionSkillsRef'],
        );
        if (!sameSessionSkillsRef(savedSessionSkillsRef, sessionSkillsRef))
          throw new Error('Session Skills reference changed.');
        if (!sameHostedAgentDefinition(savedAgentDefinition, agentDefinition))
          throw new Error('Agent definition identity changed.');
        await readHostedAgentInstructions(
          savedAgentDefinition,
          managed.resources,
        );
        const effectiveSkillsRef =
          savedSessionSkillsRef ?? savedAgentDefinition?.skillsRef;
        if (effectiveSkillsRef)
          skills = new HostedSkillCatalog(
            await readHostedSkills(effectiveSkillsRef, managed.resources),
          );
      } catch {
        await managed.close();
        error(res, 409, 'hosted_agent_definition_conflict');
        return;
      }
      // 【補足】保存済み定義のツールプロファイル・foregroundOnly・公開子エージェント関連・拡張の初期選択が
      // 今回の要求と矛盾しないかを検証する。ロード時に要求で省略された項目（プロファイル・MCP・フック・
      // captureBytes）は保存済み定義の値で補う。
      const savedProfile = definition?.['toolProfile'];
      if (
        (definition?.['foregroundOnly'] !== undefined &&
          typeof definition['foregroundOnly'] !== 'boolean') ||
        (requestedForegroundOnly !== undefined &&
          foregroundOnly !== (definition?.['foregroundOnly'] === true))
      ) {
        await managed.close();
        error(res, 409, 'hosted_tool_profile_conflict');
        return;
      }
      if (
        !isDeepStrictEqual(
          definition?.['publicChildModelRoute'],
          publicChildModelRoute,
        )
      )
        throw new Error('Public child model route changed.');
      if (
        !isDeepStrictEqual(
          definition?.['publicChildExtensionAgent'],
          publicChildExtensionAgent,
        )
      )
        throw new Error('Public child extension binding changed.');
      if (
        !isDeepStrictEqual(definition?.['initialSelection'], initialSelection)
      )
        throw new Error('Initial extension selection changed.');
      if (
        (definition?.['publicChildAgentsVersion'] ?? 0) !==
        publicChildAgentsVersion
      ) {
        await managed.close();
        error(res, 409, 'hosted_tool_profile_conflict');
        return;
      }
      foregroundOnly = definition?.['foregroundOnly'] === true;
      if (
        !create &&
        toolProfile === undefined &&
        isHostedWorkspaceProfile(savedProfile)
      )
        toolProfile = savedProfile;
      // #13753 I3: the read profile declares only read_file and glob, so a
      // snapshot child takes no skill catalog. Its instructions would name
      // a skill tool the profile does not declare, and an undeclared call
      // fails the Turn.
      //
      // 日本語
      // #13753 I3: 読み取りプロファイルは read_file と glob しか宣言しないので、スナップショットの子は
      // スキルカタログを持たない。持たせると、その指示文がプロファイルの宣言していないスキルツールを挙げてしまい、
      // 宣言されていない呼び出しはターンを失敗させる。
      if (isHostedWorkspaceReadProfile(toolProfile)) skills = undefined;
      if (
        !create &&
        lifecycle &&
        (toolProfile === HOSTED_MCP_PROFILE ||
          (isHostedWorkspacePublicShellProfile(toolProfile) &&
            definition?.['mcpServers'] !== undefined)) &&
        mcpServers === undefined
      ) {
        mcpServers = parseHostedMcpServers(definition?.['mcpServers']);
      }
      if (!create && hookCatalog === undefined && definition?.['hookCatalog']) {
        try {
          hookCatalog = parseHostedHookPin(definition['hookCatalog']);
        } catch {
          await managed.close();
          error(res, 409, 'hosted_tool_profile_conflict');
          return;
        }
      }
      if (
        !create &&
        (isHostedWorkspaceShellProfile(toolProfile) ||
          isHostedWorkspaceExternalShellProfile(toolProfile)) &&
        captureBytes === undefined
      )
        captureBytes = definition?.['captureBytes'];
      const workspaceProfile = isHostedWorkspaceProfile(toolProfile);
      if (
        (foregroundOnly &&
          ((toolProfile !== HOSTED_WORKSPACE_FILE_PROFILE &&
            toolProfile !== HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE &&
            !isHostedWorkspaceExternalShellProfile(toolProfile) &&
            toolProfile !== 'hosted-workspace-shell/1') ||
            mcpServers !== undefined ||
            hookCatalog !== undefined ||
            childWorkspaces ||
            definition?.['lineage'] !== undefined)) ||
        ((hookCatalog !== undefined || skills !== undefined) &&
          (!toolProfile || !brokerOptions)) ||
        (toolProfile !== undefined &&
          ((!isHostedWorkspaceProfile(toolProfile) &&
            toolProfile !== HOSTED_MCP_PROFILE) ||
            !brokerOptions))
      ) {
        await managed.close();
        error(res, 409, 'hosted_tool_profile_conflict');
        return;
      }
      if (
        isHostedWorkspaceShellProfile(toolProfile) &&
        captureBytes !== undefined &&
        (!Number.isSafeInteger(captureBytes) ||
          (captureBytes as number) < 1 ||
          (captureBytes as number) > 2 ** 41)
      ) {
        await managed.close();
        error(res, 409, 'hosted_tool_profile_conflict');
        return;
      }
      if (!acceptingWork()) {
        await managed.close();
        error(res, 409, 'hosted_harness_quiescing');
        return;
      }
      // 【補足】HostedSession オブジェクト（./session-state.ts）を組み立てる。この時点ではまだ sessions Map に
      // 登録しない（以降のサブシステム構築とリカバリーが成功してから登録する）。
      //   - clientId: 新規 UUID。以降のリクエストでクライアントの同一性確認に使う
      //   - modelConfig: モデル設定をストアから都度取得する非同期関数（ストア障害以外は「モデル利用不可」に変換）
      //   - publication / backgroundLane / shell: シェル系プロファイルでの出力公開・保存先の設定
      // `...(cond ? { a } : {})` で、条件を満たすときだけプロパティを含める。
      const session: HostedSession = {
        ...(placement ? { placement, poolAccepting: acceptingWork } : {}),
        streamOwner: { bootId: contract.bootId, eventEpoch: epoch },
        managed,
        storeBaseUrl: store.baseUrl,
        definition,
        agentDefinition: savedAgentDefinition,
        ...(memoryStoreId
          ? {
              memoryStoreId,
              memory: new HostedMemorySession(stores, memoryStoreId),
            }
          : {}),
        ...(modelConfigDigest
          ? {
              modelConfigDigest,
              modelConfig: async (kind) => {
                try {
                  return parseHostedModelConfig(
                    await stores.modelConfig(modelConfigDigest, kind),
                    modelConfigDigest,
                  );
                } catch (cause) {
                  if (namedStoreFailure(cause)) throw cause;
                  throw new HostedModelUnavailableError();
                }
              },
            }
          : {}),
        ...(publicChildAgentsVersion === 1
          ? { publicChildAgentsVersion: 1 as const }
          : {}),
        ...(publicChildModelRoute ? { publicChildModelRoute } : {}),
        ...(publicChildExtensionAgent ? { publicChildExtensionAgent } : {}),
        ...(initialSelection ? { initialSelection } : {}),
        publicChildLaunchEnabled: body?.['suppressChildAgents'] !== true,
        ...(savedSessionSkillsRef
          ? { sessionSkillsRef: savedSessionSkillsRef }
          : {}),
        ...(skills ? { skills } : {}),
        clientId: randomUUID(),
        cwd,
        streams: new Set(),
        admissions: new Map(),
        blocked: false,
        childConsumption: new Set(),
        heldRuntimeTurns: new Set(),
        mcpRecovering: 0,
        waiters: new HostedApprovalWaiters(),
        stores,
        storeDescriptor: store,
        lifecycle,
        ...(lifecycle ? { lifecycleProtocolVersion, mcpClosing: true } : {}),
        ...(childWorkspaces ? { childWorkspaces: true } : {}),
        ...(childSnapshots ? { childSnapshots: true } : {}),
        ...(toolProfile ? { toolProfile } : {}),
        ...(foregroundOnly ? { foregroundOnly: true } : {}),
        ...((isHostedWorkspaceShellProfile(toolProfile) ||
          isHostedWorkspaceExternalShellProfile(toolProfile)) &&
        captureBytes !== undefined
          ? {
              publication: {
                owner: stores.publication,
                captureBytes: captureBytes as number,
              },
              // The external placement is foreground-only by contract: it has
              // no background ledger, so it never opens that lane.
              // 外部配置は契約上フォアグラウンド専用で、バックグラウンドの台帳を持たないので、そのレーンは決して開かない。
              ...(!foregroundOnly &&
              !isHostedWorkspaceExternalShellProfile(toolProfile)
                ? {
                    backgroundLane: {
                      resources: stores.toolResultResources,
                      assertWritable: stores.assertWritable,
                    },
                  }
                : {}),
            }
          : {}),
        ...(isHostedWorkspaceShellProfile(toolProfile) &&
        captureBytes === undefined
          ? {
              shell: {
                resources: stores.toolResultResources,
                assertWritable: stores.assertWritable,
                writerOwner: stores.publication.owner,
              },
            }
          : {}),
        ...(stopMessages ? { messagesStopped: true } : {}),
      };
      // 【補足】保存済みの系譜から子ツリーの深さを復元する（1〜8 の範囲のみ有効）。
      const savedLineage = object(definition?.['lineage']);
      if (
        savedLineage &&
        Number.isSafeInteger(savedLineage['depth']) &&
        (savedLineage['depth'] as number) >= 1 &&
        (savedLineage['depth'] as number) <= 8
      ) {
        session.childDepth = savedLineage['depth'] as number;
      }
      const pinned = toolProfile
        ? readHostedApprovalDefinition(definition)
        : undefined;
      if (
        definition?.['toolProfile'] !== toolProfile ||
        JSON.stringify(definition?.['mcpServers']) !==
          JSON.stringify(mcpServers) ||
        !isDeepStrictEqual(definition?.['hookCatalog'], hookCatalog) ||
        (isHostedWorkspaceShellProfile(toolProfile) &&
          definition?.['captureBytes'] !== captureBytes) ||
        (isHostedWorkspaceExternalShellProfile(toolProfile) &&
          definition?.['captureBytes'] !== captureBytes) ||
        (toolProfile && !pinned)
      ) {
        await managed.close();
        error(res, 409, 'hosted_tool_profile_conflict');
        return;
      }
      // 【補足】ジャーナル上の最新の構成インストール（config_install）レコードが拡張構成かどうかを判定する。
      // 拡張構成がある場合、MCP 設定は拡張バンドル側から得るので、旧来の MCP 設定は読まない。
      const configurationHead =
        managed.authority.domainRecord('config_install');
      const hasExtensionConfiguration =
        configurationHead &&
        isManagedExtensionConfig(
          JSON.parse(
            (
              await managed.resources.read(configurationHead.recordRef)
            ).toString('utf8'),
          ),
        );
      if ((externalFiles || externalShell) && hasExtensionConfiguration) {
        await managed.close();
        return error(res, 409, 'hosted_tool_profile_conflict');
      }
      // The external drain proves the captured bytes arrived, so their
      // capacity must be reserved before the placement admits any Shell.
      // 外部ドレインはキャプチャしたバイトが届いたことを証明するので、配置がシェルを受け付ける前に
      // その容量（captureBytes）を予約しておかなければならない。
      if (
        externalShell &&
        (captureBytes === undefined ||
          !Number.isSafeInteger(captureBytes) ||
          (captureBytes as number) < 1 ||
          (captureBytes as number) > 2 ** 41)
      ) {
        await managed.close();
        error(res, 409, 'hosted_tool_profile_conflict');
        return;
      }
      const mcpSettings = hasExtensionConfiguration
        ? []
        : await readHostedMcpSettings(managed);
      validateHostedMcpHistory(mcpServers ?? [], mcpSettings);
      if (
        mcpSettings.length &&
        (foregroundOnly ||
          ![
            'hosted-workspace-shell/1',
            HOSTED_WORKSPACE_SHELL_PROFILE_V3,
            'hosted-workspace-shell/4',
            HOSTED_MCP_PROFILE,
          ].includes(toolProfile ?? '') ||
          (session.childDepth ?? 0) !== 0)
      )
        throw new Error(
          'Hosted MCP management is unavailable for this Session.',
        );
      if (
        typeof cancellationPromptId === 'string' &&
        cleanupPromptId === undefined &&
        unsettledPromptId(session) !== cancellationPromptId
      ) {
        await managed.close();
        error(res, 409, 'hosted_cancel_identity_mismatch');
        return;
      }
      // 【補足】後始末専用ロード: 元ターンのリカバリー状態が後始末可能なら cleanupOriginalRecovery() を実行し、
      // recoveryCleanupOnly の常駐セッションとして登録する。後始末に失敗したらブロック状態で登録する。
      if (typeof cleanupPromptId === 'string') {
        const status = await inspectHostedRecovery(session, cleanupPromptId);
        if (
          !workspaceProfile ||
          hookCatalog ||
          mcpServers ||
          mcpSettings.length > 0 ||
          !status.inputSettled ||
          !status.continuationReady ||
          !['ready', 'cleanup_pending'].includes(status.state)
        ) {
          await managed.close();
          error(res, 409, 'hosted_turn_recovery_required');
          return;
        }
        session.recoveryCleanupOnly = true;
        if (pinned) session.approval = pinned;
        try {
          await cleanupOriginalRecovery(session, cleanupPromptId);
        } catch {
          session.cleanupBlocked = true;
          session.blocked = true;
        }
        sessions.set(sessionId, session);
        armFor(sessionId);
        sendAttachment(res, sessionId, session);
        return;
      }
      // 【補足】拡張（extension）管理の準備。拡張構成・公開子エージェントの拡張エージェント・初期選択の
      // いずれかがあれば extensionsManager（./configuration-routes.ts）を作り、必要なら bootstrap で
      // 拡張バンドルを適用する。公開子エージェントの場合は、親が指定した拡張エージェント記述子が
      // 実際のパッケージ内容と一致するかを検証し、使えるツール名とシステムプロンプトをセッションに設定する。
      const extensionManagement =
        hasExtensionConfiguration ||
        publicChildExtensionAgent ||
        initialSelection
          ? await extensionsManager(session, !!publicChildExtensionAgent)
          : undefined;
      if (initialSelection && extensionManagement && !passiveRecovery)
        await extensionManagement.bootstrap(initialSelection);
      if (publicChildExtensionAgent && extensionManagement) {
        const source = parseManagedExtensionEffectiveBundle(
          JSON.parse(
            (
              await managed.resources.read(
                publicChildExtensionAgent.effectiveConfigRef,
              )
            ).toString('utf8'),
          ),
        );
        const descriptor = publicChildExtensionAgent.extensionAgent;
        const member = source.packages.find(
          (entry) =>
            isDeepStrictEqual(entry.pin, descriptor.pin) &&
            isDeepStrictEqual(
              entry.contributionsRef,
              descriptor.contributionsRef,
            ),
        );
        if (!member || source.configRevision !== descriptor.configRevision)
          throw new Error('Child extension source membership changed.');
        const contributions = await readManagedExtensionContributions(
          managed.resources,
          member.contributionsRef,
        );
        const agent = contributions.agents.find(
          (entry) => entry.name === descriptor.agentName,
        );
        if (
          !agent ||
          descriptor.toolNames.some(
            (name) =>
              (agent.tools && !agent.tools.includes(name)) ||
              agent.disallowedTools?.includes(name),
          )
        )
          throw new Error('Child extension descriptor changed.');
        session.extensionAgentTools = descriptor.toolNames;
        session.extensionAgentPrompt = extensionInstructionText(
          agent.systemPrompt,
          descriptor.pin.extensionId,
        );
        session.extensionAgentPins = source.packages.map((entry) => entry.pin);
        if (!passiveRecovery)
          await extensionManagement.bootstrap(
            hostedChildExtensionApplyCommand(
              sessionId,
              publicChildExtensionAgent.effectiveConfigRef.digest,
              session.extensionAgentPins,
            ),
          );
      }
      const extensionBundle = await extensionManagement?.active();
      if (
        extensionManagement &&
        (await extensionBootstrapIncomplete(session, extensionManagement))
      ) {
        if (!passiveRecovery) throw new HostedExtensionRecoveryRequired();
        session.extensionBootstrapPending = true;
        session.blocked = true;
      }
      // 【補足】実際に使う MCP サーバーとフックカタログは、拡張バンドルが有効ならそちらを優先する。
      // それらがあれば HostedMcpSession / HostedHookSession（Broker 経由で Runtime 上に MCP/フックを動かす）を作る。
      const effectiveMcpServers = extensionBundle?.mcpServers ?? mcpServers;
      const effectiveHookCatalog = extensionBundle
        ? extensionBundle.hookCatalog
        : hookCatalog;
      if (
        (effectiveMcpServers?.length || mcpSettings.length) &&
        brokerOptions &&
        !session.mcp
      ) {
        // A non-terminal discard can leave drained rows under a superseded
        // owner; now that this bundle is durably active, release them so the
        // constructor below does not see owners.size>1 (R15-3). The active
        // owner's own drained rows stay for the reload to re-initialize, so a
        // failed apply that kept the previous revision active is never stranded.
        //
        // 日本語
        // 非終端の破棄は、置き換えられた古い所有者の下にドレイン済みの行を残すことがある。このバンドルが
        // 永続的に有効になった今、それらを解放して、下のコンストラクタが owners.size>1 を見ないようにする（R15-3）。
        // 有効な所有者自身のドレイン済み行は再ロードで再初期化するために残すので、以前のリビジョンを有効のまま
        // 残した失敗した適用が取り残されることはない。
        if (extensionBundle)
          await HostedMcpSession.releaseSupersededDrained(
            managed,
            hostedConfigScopedOwnerId(
              managed.authority.sessionHeader.sessionKey,
              extensionBundle.configRevision,
            ),
          );
        session.mcp = new HostedMcpSession(
          { ...brokerOptions, lifecycleAuthority: () => session.lifecycle },
          managed,
          effectiveMcpServers ?? [],
          mcpSettings.at(-1),
          undefined,
          extensionBundle !== undefined,
        );
      }
      if (effectiveHookCatalog && brokerOptions && !session.hooks)
        session.hooks = new HostedHookSession(
          { ...brokerOptions, lifecycleAuthority: () => session.lifecycle },
          managed,
          effectiveHookCatalog,
          session.mcp?.broker,
          () => session.lifecycleProtocolVersion === 2,
          extensionBundle
            ? hostedConfigScopedOwnerId(
                session.managed.authority.sessionHeader.sessionKey,
                extensionBundle.configRevision,
              )
            : undefined,
        );
      if (extensionBundle && extensionManagement)
        selectExtensionCatalog(
          session,
          extensionBundle,
          await extensionManagement.packages(extensionBundle),
        );
      if (session.extensionAgentPrompt)
        session.extensionContext = `${session.extensionContext ?? ''}\n\n${session.extensionAgentPrompt}`;
      if (extensionManagement?.pending) session.blocked = true;
      // 【補足】ここから、ワークスペース系プロファイル（外部系・foregroundOnly を除く）向けの
      // バックグラウンドサブシステム（子実行・モニター・子エージェント・メッセージ・コマンド・チーム等）を構築する。
      if (
        !externalFiles &&
        !externalShell &&
        !foregroundOnly &&
        session.toolProfile &&
        brokerOptions
      ) {
        session.childRuns = new HostedChildRunSession(
          {
            authority: session.managed.authority,
            resources: session.managed.resources,
          },
          session.managed.authority.sessionHeader.sessionKey,
        );
        // H4b: the Session's own child orchestrator, on the Shell lanes
        // the notification wake is proven over — files profiles keep their
        // exact current surface (their child admission is its own gate).
        // Public Shell admission suppresses the child agent tool; a private
        // Shell lane that omits the flag keeps it. Team attachment stays.
        //
        // 日本語
        // H4b: この Session 自身の子オーケストレーター。通知による起床が実証済みの Shell レーン上でのみ作る
        // （ファイル系プロファイルは現在の機能範囲をそのまま保つ。その子の受付は別のゲートで行う）。
        // 公開 Shell の受付は子エージェントツールを抑止し、フラグを省いた非公開 Shell レーンはそれを保持する。
        // チームへのアタッチは残る。
        // 【補足】子エージェント管理（HostedChildAgentSession）には、プロンプトがキャンセル要求済みかを
        // ジャーナルの cancel.requested イベントから判定する関数と、子の起動可否を返す関数を渡す。
        if (session.shell || session.backgroundLane) {
          if (
            hostedShellLaneAttachesChildAgents(
              true,
              publicChildAgentsVersion !== 1 &&
                body?.['suppressChildAgents'] === true,
            )
          )
            session.childAgents = new HostedChildAgentSession(
              {
                authority: session.managed.authority,
                resources: session.managed.resources,
              },
              session.managed.authority.sessionHeader.sessionKey,
              (promptId) =>
                session.managed.authority
                  .eventsInSequenceRange(
                    1,
                    session.managed.authority.committedSequence,
                  )
                  .some(
                    (event) =>
                      event.kind === 'cancel.requested' &&
                      (
                        event.payload['target'] as
                          | { turnId?: string }
                          | undefined
                      )?.turnId === promptId,
                  ),
              () => session.publicChildLaunchEnabled !== false,
            );
          if (publicChildAgentsVersion !== 1)
            session.teams = new HostedTeamSession(
              {
                authority: session.managed.authority,
                resources: session.managed.resources,
              },
              session.managed.authority.sessionHeader.sessionKey,
              // H4e-b3 decision 10: request_shutdown commits the stop an
              // H4f cancel would, through the child funnel's own chain.
              // H4e-b3 決定 10: request_shutdown は、H4f のキャンセルが行うのと同じ停止を、
              // 子の集約口自身の書き込み連鎖を通じてコミットする。
              session.childAgents,
            );
          // H4d-b: the Session messages along its lineage on the same
          // writes chain; a child names its parent from its definition.
          // H4d-b: Session は同じ書き込み連鎖上で系譜に沿ってメッセージをやり取りする。子は自分の定義から親を特定する。
          const lineage =
            session.childDepth !== undefined &&
            typeof savedLineage?.['parentSessionId'] === 'string' &&
            typeof savedLineage['parentChildRunId'] === 'string'
              ? {
                  parentSessionId: savedLineage['parentSessionId'],
                  parentChildRunId: savedLineage['parentChildRunId'],
                }
              : undefined;
          // H4d-b: messages share the child orchestrator's write chain, so
          // a Shell lane that suppressed the agent tool has no funnel. The
          // commands funnel (H4e-b3) rides the same guard.
          // H4d-b: メッセージは子オーケストレーターの書き込み連鎖を共有するので、エージェントツールを抑止した
          // Shell レーンには集約口が無い。コマンドの集約口（H4e-b3）も同じ条件に従う。
          if (session.childAgents && publicChildAgentsVersion !== 1) {
            session.messages = new HostedSessionMessageSession(
              {
                authority: session.managed.authority,
                resources: session.managed.resources,
              },
              session.managed.authority.sessionHeader.sessionKey,
              session.childAgents,
              lineage,
            );
            // H4e-b3: the Session's commands run beside its messages — its
            // own outbox as a member, and the lead's execute on the same
            // funnels when its children command it.
            // H4e-b3: Session のコマンドはメッセージと並んで動く。メンバーとしては自身の送信箱（outbox）として、
            // リーダーとしては子から命令されたときに同じ集約口上で実行する。
            session.commands = new HostedSessionCommandSession(
              {
                authority: session.managed.authority,
                resources: session.managed.resources,
              },
              session.managed.authority.sessionHeader.sessionKey,
              session.childAgents,
              lineage,
            );
          }
        }
      }
      // H4e-b3 decisions 5/9: a member run's plan mode is decided lazily by
      // ensureMemberPlanMode at tool-turn construction — the first committed
      // input may not exist yet while the Session assembles on create.
      // H4e-b3 決定 5/9: メンバー実行のプランモードは、ツールターン構築時に ensureMemberPlanMode が遅延して
      // 決定する。作成時に Session を組み立てている間は、最初のコミット済み入力がまだ存在しないことがあるため。
      // 【補足】下のコードはモニター管理（HostedMonitorSession）の生成で、上のコメントは
      // 「ここではプランモードを決めない」ことの説明。
      if (
        !foregroundOnly &&
        session.toolProfile &&
        brokerOptions &&
        (session.shell || session.backgroundLane)
      )
        session.monitors = new HostedMonitorSession(
          {
            authority: session.managed.authority,
            resources: session.managed.resources,
          },
          session.managed.authority.sessionHeader.sessionKey,
        );
      // #13801 A3: settle records claimed but provably never started
      // before any route can read this reopened Session.
      // #13801 A3: 再オープンしたこの Session をどのルートも読めるようになる前に、要求（claim）されたが
      // 開始されなかったことが証明できる子実行レコードを決着させる。
      if (session.childRuns && brokerOptions)
        await reconcileNeverStartedChildRuns({
          authority: session.managed.authority,
          resources: session.managed.resources,
          childRuns: session.childRuns,
          brokerOptions,
        });
      // H6b: every hosted Session owns its automation funnel — a run's
      // input needs no Runtime, and its settle reads the turn alone.
      // H6b: すべての hosted Session が自動化の集約口を持つ。実行の入力には Runtime が不要で、
      // その決着はターンだけを読む。
      if (!externalFiles && !externalShell) {
        session.automations = new HostedAutomationSession(
          {
            authority: managed.authority,
            resources: managed.resources,
            sink: managed.sink,
          },
          managed.authority.sessionHeader.sessionKey,
          {
            // The gate probe runs in the Workspace Runtime through the
            // Broker; a Harness without one blocks every gated fire.
            // ゲートのプローブは Broker 経由で Workspace Runtime 内で動く。Broker の無い Harness では
            // ゲート付きの発火はすべてブロックされる。
            ...(brokerOptions
              ? gateOptions({
                  broker: {
                    ...brokerOptions,
                    lifecycleAuthority: () => session.lifecycle,
                  },
                  sessionKey: managed.authority.sessionHeader.sessionKey,
                  toolProfile: () => session.toolProfile,
                })
              : {}),
            shellAvailable: () =>
              isHostedWorkspaceShellProfile(session.toolProfile),
            hooksConfigured: () => session.hooks !== undefined,
          },
        );
      }
      // Self-paced /loop: every hosted Session owns its wakeup funnel — a
      // wakeup is a journal input the wake pump defers to its notBefore. The
      // arm-time review rides the active turn's permission classifier; with
      // none active the arm is refused rather than admitted unreviewed.
      //
      // 日本語
      // 自己ペースの /loop: すべての hosted Session が起床の集約口を持つ。起床とは、起床ポンプが notBefore
      // （それより前には実行しない時刻）まで遅延させるジャーナル入力である。設定時の審査は実行中ターンの
      // 権限分類器に乗る。実行中ターンが無ければ、審査なしで受け付けるのではなく設定を拒否する。
      // 【補足】classifyFire は発火時（実際にループ入力を実行するとき）の審査用で、モデルを使って判定する。
      session.loops = new HostedLoopSession(
        {
          authority: managed.authority,
          resources: managed.resources,
          sink: managed.sink,
        },
        managed.authority.sessionHeader.sessionKey,
        {
          cwd: session.cwd,
          classify: (input) =>
            session.loopClassify
              ? session.loopClassify(input)
              : Promise.resolve({
                  allowed: false,
                  reason: 'No active permission classifier for loop arming.',
                }),
          classifyFire: createHostedLoopFireClassifier({
            cwd: session.cwd,
            sessionId,
            modelConfig: session.modelConfig,
            model: session.agentDefinition?.model,
          }),
        },
      );
      // Fixed-interval /loop: the cron trio rides the internal automation
      // routes over the store channel; the arm-time review reuses the active
      // turn's permission classifier, refused when none is active.
      // 固定間隔の /loop: cron の三点セットはストア経由の内部 automation ルートに乗る。設定時の審査は
      // 実行中ターンの権限分類器を再利用し、実行中ターンが無ければ拒否する。
      session.crons = session.stores
        ? new HostedCronSession(session.stores, session.loops, {
            classify: (input) =>
              session.loopClassify
                ? session.loopClassify(input)
                : Promise.resolve({
                    allowed: false,
                    reason: 'No active permission classifier for cron arming.',
                  }),
            shellAvailable: isHostedWorkspaceShellProfile(session.toolProfile),
            loopWakeupAvailable:
              session.toolProfile === HOSTED_WORKSPACE_SHELL_PROFILE_V3 ||
              session.toolProfile === HOSTED_WORKSPACE_SHELL_PROFILE_V4,
          })
        : undefined;
      // H5b: every hosted Session owns its channel funnel — a channel input
      // needs no Runtime, and its reply plans from the settled turn alone.
      // H5b: すべての hosted Session がチャネルの集約口を持つ。チャネル入力には Runtime が不要で、
      // その返信は決着したターンだけから計画される。
      if (!externalFiles && !externalShell) {
        session.channels = new HostedChannelSession(
          {
            authority: managed.authority,
            resources: managed.resources,
            sink: managed.sink,
          },
          managed.authority.sessionHeader.sessionKey,
        );
      }
      // 【補足】起床ポンプ（wake pump）を設置する。ジャーナル上の保留入力（ループ・チャネル・自動化・
      // モニター通知など）を適切なタイミングでターンとして起動する仕組み（./wake-scheduler.ts）。
      installHostedWakeScheduler({
        session,
        sessionId,
        cwd,
        brokerOptions,
        instance,
        releaseHeldRuntime,
      });
      if (pinned) session.approval = pinned;
      if (session.extensionBootstrapPending) {
        sessions.set(sessionId, session);
        armFor(sessionId);
        sendAttachment(res, sessionId, session);
        return;
      }
      // A takeover recovers exactly the parked Turn, including the file
      // history it left pending; only refuse a stranger's pending state.
      // A bare load of a parked Session keeps refusing with 409 so it never
      // drives a Runtime by accident.
      //
      // 日本語
      // 引き継ぎは、停止中のターンを、それが保留にしたファイル履歴も含めてちょうどそのまま回復する。
      // 拒否するのは無関係な保留状態だけ。停止中 Session の素のロードは、誤って Runtime を駆動しないよう
      // 409 で拒否し続ける。
      // 【補足】ここからリカバリー判定。unsettled は未決着（停止中）のターンの promptId。
      const unsettled = unsettledPromptId(session);
      if (
        (externalFiles || externalShell) &&
        unsettled &&
        (await readHostedTurnApprovalSelection(managed, unsettled))?.planMode
      ) {
        await managed.close();
        return error(res, 409, 'hosted_tool_profile_conflict');
      }
      const pendingContinuation =
        (session.extensions?.enabled || session.hooks || session.mcp) &&
        unsettled
          ? await findHostedApprovalContinuation(managed, unsettled)
          : undefined;
      // Cold loads stay inert: only an explicit takeover request may touch
      // the Broker or settle anything. A bare load of a parked Session keeps
      // refusing with 409 so it never drives a Runtime by accident.
      // コールドロードは何もしない（inert）。Broker に触れたり何かを決着させたりできるのは明示的な引き継ぎ要求だけ。
      // 停止中 Session の素のロードは、誤って Runtime を駆動しないよう 409 で拒否し続ける。
      const takeover = !lifecycle && !session.hooks && takeoverFlags;
      // An extensions Session that also carries a Hook catalog never satisfies
      // `takeover` (hooks set), yet a parked command-step approval is still
      // recoverable by an explicit takeover load. Compute it once and use it
      // for BOTH the file-history settle exemption and the resume arm below,
      // so a batch that owes file history while a command step parks at
      // await_action is resumed rather than 409'd on a settle it can never
      // produce (R8-1 / R7-2).
      //
      // 日本語
      // フックカタログも持つ拡張 Session は（hooks が設定されているため）`takeover` を決して満たさないが、
      // 停止中のコマンドステップ承認は明示的な引き継ぎロードで回復できる。これを一度だけ計算し、ファイル履歴の
      // 決着免除と下の再開経路の「両方」で使う。そうすることで、コマンドステップが await_action で停止している間に
      // ファイル履歴の義務を負うバッチが、決して生成できない決着を理由に 409 にされるのではなく、再開される
      // （R8-1 / R7-2）。
      const extensionsCommandStepTakeover =
        takeoverFlags &&
        !lifecycle &&
        !!session.extensions?.enabled &&
        pendingContinuation?.plan.commandStep !== undefined;
      // A Hooks or MCP Session's saved native batch is recovered the same
      // way: only by an explicit takeover load, and only on a shape recovery
      // admits.
      // フックまたは MCP を持つ Session の保存済みネイティブバッチも同じように回復する。明示的な引き継ぎロードでのみ、
      // かつリカバリーが受け付ける形の場合にのみ回復する。
      const hooksNativePark =
        (session.hooks !== undefined || session.mcp !== undefined) &&
        pendingContinuation !== undefined &&
        pendingContinuation.plan.commandStep === undefined &&
        hostedApprovalResumeShapeRefusal(session, brokerOptions) === undefined;
      const hooksNativeTakeover =
        takeoverFlags && !lifecycle && hooksNativePark;
      // A parked command-step or Hooks native round must never be answered by
      // a cold load: answering writes a durable tool_result for one of the
      // plan's own calls, which permanently destroys the continuation. Both
      // answer guards below key on this one predicate. pendingContinuation is
      // computed unconditionally above; resumeApproval is only assigned inside
      // the takeover arm, so on a bare load it is undefined and cannot be the
      // key (R9-1).
      //
      // 日本語
      // 停止中のコマンドステップやフックのネイティブなラウンドに、コールドロードが応答してはならない。応答すると
      // 計画自身の呼び出しの 1 つに対して永続的な tool_result が書かれ、継続（continuation）が永久に壊れる。
      // 下の 2 つの応答ガードはどちらもこの 1 つの条件（continuationPark）を判定キーにする。pendingContinuation は
      // 上で無条件に計算されるが、resumeApproval は引き継ぎ経路の中でしか代入されないので、素のロードでは
      // undefined となり判定キーにはなりえない（R9-1）。
      let resumeApproval: RestoredHostedApprovalContinuation | undefined;
      const continuationPark =
        pendingContinuation?.plan.commandStep !== undefined || hooksNativePark;
      // A Hooks Session recovers only through this load (it never takes
      // over), and the file-history gate below needs every call of the
      // pending round answered. The team and agent calls the dead Harness
      // never answered are answered first — a committed one by what
      // committed, any other as never run — or the gate would refuse this
      // Session on every load. A failed answer leaves the gate's retriable
      // refusal.
      //
      // 日本語
      // フックを持つ Session はこのロードを通じてのみ回復し（引き継ぎはしない）、下のファイル履歴ゲートは
      // 保留中ラウンドのすべての呼び出しが応答済みであることを必要とする。停止した Harness が応答しなかった
      // チームやエージェントの呼び出しに先に応答する（コミット済みのものはコミットされた内容で、それ以外は
      // 「実行されなかった」として）。そうしないと、ゲートがロードのたびにこの Session を拒否してしまう。
      // 応答に失敗した場合は、ゲートの再試行可能な拒否がそのまま残る。
      if (
        session.hooks &&
        !lifecycle &&
        unsettled !== undefined &&
        !continuationPark
      ) {
        try {
          await answerResumedTurnCalls({
            session: managed,
            sessionId,
            cwd,
            promptId: unsettled,
            skills: session.skills,
            hooks: session.hooks,
            children: session.childAgents,
            teams: session.teams,
            messages: session.messages,
            commands: session.commands,
          });
        } catch (cause) {
          writeStderrLineSafe(
            `qwen serve: Hosted Session ${sessionId} could not answer the interrupted calls of ${unsettled}: ${String(cause)}`,
          );
        }
      }
      let fileHistory = await readHostedFileHistory(managed);
      // A settled Turn's marker can outlive its retirement: an earlier
      // incarnation owed the drop only in memory, so a restart before the
      // retry stranded it, and no route can retire a settled Turn's marker
      // once the Session is gone. Retire it from the durable events before
      // refusing; a parked Turn's marker (no turn.settled) is never touched
      // here, since a takeover still needs it to reconcile.
      //
      // 日本語
      // 決着済みターンのマーカーは、その退役（retirement）より長く残ることがある。以前の世代はその破棄義務を
      // メモリ上にしか持っていなかったため、再試行前に再起動するとマーカーが取り残され、Session が消えた後は
      // 決着済みターンのマーカーを退役させられるルートが無い。拒否する前に、永続イベントを根拠にここで退役させる。
      // 停止中ターンのマーカー（turn.settled が無いもの）は、引き継ぎが調停に使うのでここでは触らない。
      const owedMarker = fileHistory?.pendingTurn;
      if (
        owedMarker &&
        managed.authority
          .eventsInSequenceRange(1, managed.authority.committedSequence)
          .some(
            (event) =>
              event.kind === 'turn.settled' &&
              event.payload['turnId'] === owedMarker,
          )
      ) {
        try {
          await dropPendingHostedFileHistoryTurn(managed, owedMarker);
          fileHistory = await readHostedFileHistory(managed);
        } catch (cause) {
          // The drop stays durable-owed: the gate below refuses as before
          // and the next load retries the retirement.
          // 破棄は永続的な義務として残る。下のゲートはこれまでどおり拒否し、次のロードが退役を再試行する。
          writeStderrLineSafe(
            `qwen serve: Hosted Harness file-history retirement of settled Turn ${owedMarker} failed at load: ${String(cause)}`,
          );
        }
      }
      // H5/F5 follow-up: a pump-owned tool turn (channel or pr_event)
      // interrupted inside a Write/Edit owes the wake pump its recovery, but
      // refusing here would kill that pump before it started — the input is
      // pump-owned, so the takeover arithmetic above can never match its
      // pendingTurn. Let the load through: the pump proves the stop and
      // settles right after attachment.
      //
      // 日本語
      // H5/F5 の追補: Write/Edit の途中で中断された、ポンプ所有のツールターン（channel または pr_event）は、
      // その回復を起床ポンプに委ねるべきだが、ここで拒否するとそのポンプが開始前に止まってしまう。入力はポンプ所有
      // なので、上の引き継ぎ判定が pendingTurn と一致することは決してない。ロードは通し、ポンプがアタッチ直後に
      // 停止を証明して決着させる。
      const pumpOwnedParked =
        fileHistory?.pendingTurn !== null &&
        fileHistory?.pendingTurn !== undefined &&
        isPumpOwnedToolTurn(session, fileHistory.pendingTurn);
      // A takeover's own parked Turn is exempt from the settle probe; a
      // stranger's record is named pending_turn_mismatch outright rather
      // than by whichever conjunct of it the probe trips first.
      // 引き継ぎ自身の停止中ターンは決着の調査を免除される。無関係なレコードは、調査が最初に引っかかった条件の
      // 名前ではなく、最初から pending_turn_mismatch と名付ける。
      // 【補足】settle が null 以外、または pendingUndo があれば、ファイル履歴が未決着としてロードを 409 で拒否する。
      const settle: HostedFileHistorySettlement | null =
        !fileHistory?.pendingUndo &&
        fileHistory?.pendingTurn &&
        !pumpOwnedParked
          ? (takeover ||
              extensionsCommandStepTakeover ||
              hooksNativeTakeover) &&
            unsettled !== undefined
            ? fileHistory.pendingTurn === unsettled
              ? null
              : { blocker: 'pending_turn_mismatch' }
            : await canSettleHostedFileHistory(managed, fileHistory)
          : null;
      if (fileHistory?.pendingUndo || settle !== null) {
        // The pending ids pass the record parser with a typeof check only,
        // and JSON.stringify emits U+2028/U+2029 raw: every Store-read field
        // is bounded before it reaches the single-line tag.
        // 保留中の ID はレコードパーサーを typeof チェックだけで通過し、JSON.stringify は U+2028/U+2029（行区切り文字）を
        // そのまま出力する。そのため、ストアから読んだすべてのフィールドを、1 行のログタグに入る前に無害化する。
        const tagField = (value: string | null | undefined): string | null =>
          value == null ? null : sanitizeDaemonLogLine(value);
        writeStderrLineSafe(
          `qwen serve: Hosted Session ${sessionId} load refused (file_history_pending): ${JSON.stringify({ pendingTurn: tagField(fileHistory?.pendingTurn), pendingUndo: fileHistory?.pendingUndo ? { requestId: sanitizeDaemonLogLine(fileHistory.pendingUndo.requestId), promptId: sanitizeDaemonLogLine(fileHistory.pendingUndo.promptId) } : null, unsettled: tagField(unsettled), takeover, ground: settle?.blocker ?? null, groundDetail: settle?.detail ?? null })}`,
        );
        await managed.close();
        const pendingUndo = fileHistory?.pendingUndo != null;
        error(
          res,
          409,
          pendingUndo
            ? 'hosted_file_history_recovery_required'
            : 'hosted_turn_recovery_required',
          pendingUndo ? 'undo_unsettled' : 'file_history_unsettled',
        );
        return;
      }
      // 【補足】チェックポイントからの復元情報（restore bundle）を取得する。復元状態が 'ok' でなければロードを拒否する。
      const restore = await managed.authority.restoreBundle();
      if (restore.recoveryStatus !== 'ok') {
        // Read the verdict BEFORE close(): sealing the journal makes every
        // later store read fail as "writer is not active", which the
        // authority erases into missing_state — reading after close would
        // leave only the retriable refusal and hide the durable reasons.
        // The bundle carries the ok/blocked verdict but not its reason, and
        // the reason is what decides the refusal: a durable parse/identity
        // failure can never change on retry, so it declines with its typed
        // reason, while transport shape keeps the retriable 409. The same
        // read feeds the refusal diagnostics below.
        //
        // 日本語
        // close() の「前に」判定（verdict）を読む。ジャーナルを封印すると、以後のストア読み取りはすべて
        // 「writer is not active」で失敗し、authority はそれを missing_state に置き換えてしまう。close 後に読むと
        // 再試行可能な拒否しか残らず、永続的な理由が隠れてしまう。バンドルは ok/blocked の判定は持つが理由は
        // 持たず、拒否の仕方を決めるのはその理由である。永続的なパース/同一性の失敗はリトライしても変わらないので
        // 型付きの理由で辞退し、転送（通信）由来のものは再試行可能な 409 のままにする。同じ読み取り結果を
        // 下の拒否診断ログにも使う。
        const verdict = await managed.authority
          .harnessRunAuthorization()
          .catch(() => undefined);

        // The restore bundle is a spec'd closed set with no reason field,
        // so the blocked reason comes from the verdict read above; that read
        // already tolerates a faulting Store, so the tag cannot go down with
        // it either.
        // 復元バンドルは理由フィールドを持たない仕様上閉じた集合なので、ブロック理由は上で読んだ判定から得る。
        // その読み取りは障害のあるストアを既に許容しているので、ログタグがそれに巻き込まれて失われることもない。
        const blocked =
          verdict?.status === 'blocked'
            ? ` reason=${verdict.reason}` +
              (verdict.message !== undefined
                ? ` message=${sanitizeDaemonLogLine(verdict.message)}`
                : '')
            : '';
        writeStderrLineSafe(
          `qwen serve: Hosted Session ${sessionId} load refused (restore_${restore.recoveryStatus}): basis=${String(restore.restoreBasis)} through=${restore.throughSequence}${blocked}`,
        );
        await managed.close();
        if (
          verdict?.status === 'blocked' &&
          isDurableBlockedVerdict(verdict) &&
          takeoverFlags &&
          body?.['passiveManagedRuntimeRecovery'] !== true
        ) {
          // A durable parse/identity failure can never change on retry, so
          // a DRIVE takeover declines with the typed reason. A bare load and
          // a cancellation-only load keep the baseline retriable refusal:
          // neither asked for a takeover answer, and nothing here may
          // terminalize for a cancellation.
          // 永続的なパース/同一性の失敗はリトライしても変わらないので、駆動型の引き継ぎは型付きの理由で辞退する。
          // 素のロードとキャンセル専用ロードは基本の再試行可能な拒否のままにする。どちらも引き継ぎの応答を
          // 求めておらず、ここでキャンセルのために何かを終端化してはならないため。
          recoveryDeclined(res, 'checkpoint_blocked');
          return;
        }
        error(res, 409, 'hosted_turn_recovery_required', 'restore_blocked');
        return;
      }
      // 【補足】ワークスペース系プロファイルのロードでは、Workspace 側の状態がジャーナルの復元位置と整合するかを
      // 検証する（./workspace-restore.ts）。戻り値 true は「ツール結果の公開が未完了のものがある」ことを示す。
      let incompletePublication = false;
      if (!create && workspaceProfile) {
        try {
          incompletePublication = await verifyWorkspaceRestore(
            session,
            preverified,
            stores.toolResultResources,
            restore.throughSequence,
          );
        } catch (cause) {
          writeStderrLineSafe(
            `qwen serve: Hosted Session ${sessionId} load refused (workspace_verify): ${sanitizeDaemonLogLine(String(cause))}`,
          );
          await managed.close();
          error(
            res,
            409,
            'hosted_turn_recovery_required',
            'restore_verification_failed',
          );
          return;
        }
        try {
          await stores.assertWritable();
        } catch (cause) {
          writeStderrLineSafe(
            `qwen serve: Hosted Session ${sessionId} load refused (workspace_writable): ${sanitizeDaemonLogLine(String(cause))}`,
          );
          await managed.close();
          error(
            res,
            409,
            'hosted_turn_recovery_required',
            'workspace_not_writable',
          );
          return;
        }
      }
      if (session.publicChildAgentsVersion === 1) {
        if (body?.['cancellationTakeover'] === true && unsettled)
          await stopPublicChildSource(session, unsettled);
        else await session.childAgents?.stopCancelledSources();
      }
      // 【補足】停止中ターンをどう再開するかを決める変数群。
      //   - resume: 再開するターン（promptId・元のプロンプト文・追加の Part）
      //   - resumeModel: 途中だったモデル呼び出しの要求（モデル呼び出しから再開する場合）
      //   - committedModelOutput: モデル出力が既にコミット済み（＝再開ではなく決着させればよい）
      // まずは MCP/フックの無い通常の引き継ぎで、モデル呼び出しの途中だったかを調べる。
      let resume: { promptId: string; text: string; parts: Part[] } | undefined;
      let resumeModel: HostedModelRequest | undefined;
      let committedModelOutput: { promptId: string } | undefined;
      if (
        takeover &&
        unsettled &&
        body?.['cancellationTakeover'] !== true &&
        !session.hooks &&
        !session.mcp
      ) {
        committedModelOutput = await findHostedCommittedModelOutput(
          managed,
          unsettled,
        );
        if (!committedModelOutput)
          resumeModel = await findHostedModelRequest(managed, unsettled);
        if (resumeModel) {
          const text = await hostedOriginalPromptText(managed, unsettled);
          if (text === undefined)
            throw new HostedToolRecoveryRequiredError(
              'Original model Prompt is missing.',
            );
          resume = { promptId: unsettled, text, parts: [] };
        }
      }
      // The extensions arm reuses extensionsCommandStepTakeover (computed with
      // the settle exemption above): an explicit, non-lifecycle takeover of an
      // extensions Session's parked command-step plan, even when a Hook catalog
      // makes `takeover` itself false. It is scoped to a command-step plan — a
      // native approval on an MCP Session is refused by resumeSavedNativeBatch,
      // so admitting it here would 503 the load instead of attaching (R7-2);
      // a Hooks Session's native plan takes the Hooks arm on the shape terms
      // its park eligibility read. Sharing the booleans with the settle
      // exemption keeps a file-history-owing batch recoverable instead of
      // 409'ing before this arm is consulted (R8-1).
      //
      // 日本語
      // 拡張の経路は（上の決着免除と一緒に計算した）extensionsCommandStepTakeover を再利用する。これは、フック
      // カタログのせいで `takeover` 自体が false になる場合でも、拡張 Session の停止中コマンドステップ計画に対する
      // 明示的かつライフサイクル以外の引き継ぎである。対象はコマンドステップ計画に限られる。MCP Session 上の
      // ネイティブ承認は resumeSavedNativeBatch が拒否するので、ここで受け付けるとアタッチではなくロードが 503 に
      // なってしまう（R7-2）。フック Session のネイティブ計画は、停止の適格性判定が読んだ形の条件でフック経路を通る。
      // 決着免除と真偽値を共有することで、ファイル履歴の義務を負うバッチも、この経路が参照される前に 409 になるのでは
      // なく回復可能なままになる（R8-1）。
      // 【補足】承認待ち（await_action）などのフェーズなら、保存済みの承認継続（resumeApproval）から再開する。
      if (
        unsettled &&
        ((takeover &&
          hostedApprovalResumeShapeRefusal(session, brokerOptions) ===
            undefined) ||
          (extensionsCommandStepTakeover &&
            hostedCommandStepResumeShapeRefusal(session, brokerOptions) ===
              undefined) ||
          hooksNativeTakeover)
      ) {
        const verdict = await managed.authority.harnessRunAuthorization();
        if (
          verdict.status === 'runnable' &&
          ['before_model', 'await_action', 'model_output_committed'].includes(
            verdict.checkpoint.continuation.phase,
          )
        ) {
          resumeApproval =
            pendingContinuation ??
            (await findHostedApprovalContinuation(managed, unsettled));
          if (resumeApproval) {
            const text = await hostedOriginalPromptText(managed, unsettled);
            if (text === undefined)
              throw new HostedToolRecoveryRequiredError(
                'Original Prompt is missing.',
              );
            resume = { promptId: unsettled, text, parts: [] };
          }
        }
      }
      // 【補足】Runtime 上の作業を伴わない（スキル呼び出しやメモリ検索だけの）ターンの再開。
      // スキル呼び出しには答えを補ってから、最後のアシスタント応答以降の結果（またはメモリ検索結果）を
      // 追加 Part としてターンを再開する。
      if (
        takeover &&
        unsettled &&
        (session.skills || session.memory) &&
        !resume &&
        !resumeApproval &&
        !committedModelOutput &&
        body?.['cancellationTakeover'] !== true &&
        (await parkNeedsNoRuntimeSettlement(managed))
      ) {
        const current = (await managed.sink.project()).filter(
          (record) => record.daemonPromptId === unsettled,
        );
        const assistant = current.findLast(
          (record) => record.type === 'assistant',
        );
        const calls = assistant?.message?.parts?.flatMap((part) =>
          part.functionCall ? [part.functionCall] : [],
        );
        const memoryResults = session.memory
          ? await findHostedMemoryResults(managed, unsettled)
          : undefined;
        if (
          memoryResults ||
          (session.skills &&
            calls?.length &&
            calls.every((call) => call.name === 'skill'))
        ) {
          if (!memoryResults)
            await answerResumedTurnCalls({
              session: managed,
              sessionId,
              cwd,
              promptId: unsettled,
              skills: session.skills,
              hooks: session.hooks,
            });
          const projected = (await managed.sink.project()).filter(
            (record) => record.daemonPromptId === unsettled,
          );
          const text = await hostedOriginalPromptText(managed, unsettled);
          if (text === undefined)
            throw new HostedToolRecoveryRequiredError(
              'Original Prompt is missing.',
            );
          const lastAssistant = projected.findLastIndex(
            (record) => record.type === 'assistant',
          );
          resume = {
            promptId: unsettled,
            text,
            parts:
              memoryResults ??
              projected
                .slice(lastAssistant + 1)
                .flatMap((record) => record.message?.parts ?? []),
          };
        }
      }
      let settlePromptId: string | undefined = committedModelOutput?.promptId;
      let recovery: HostedRuntimeRecoveryReport | undefined;
      // A takeover that answers inapplicable has spoken: the plain attach
      // must not fail the bare-load refusal below on its empty recovery.
      // 「適用不能（inapplicable）」と応答した引き継ぎは既に結論を出している。通常のアタッチが、リカバリー情報が
      // 空であることを理由に下の素のロード拒否で失敗してはならない。
      let inapplicableAnswer = false;
      if (
        restore.recoveryStatus === 'ok' &&
        unsettled !== undefined &&
        takeover &&
        !resumeApproval &&
        !resumeModel &&
        !resume &&
        !settlePromptId
      ) {
        // A parked Runtime turn is taken over, not refused: settle its
        // executions under their original ids (or report them for a
        // cancellation) and answer with the recovery snapshot. A Turn with
        // no Runtime work (a model round, or every Turn of a no-tool
        // Session) cannot be driven here: refuse it with a typed terminal
        // decline rather than a refusal the coordinator retries forever –
        // on the DRIVE shape. A cancellation-only load of the same shape
        // CANNOT answer "nothing is owed" either: there is no kernel to
        // ask, so no plain attach may be minted — the placeholder is the
        // baseline retriable refusal, and the cancel path re-issues when
        // the tools to settle exist. Attaching one here would stand up a
        // Session whose parked Turn no route may resolve (R5-2' round).
        // The cancellation separation (P1-1) splits "the Session is
        // configured for tools" from "the Turn owes unsettled Runtime
        // work": wherever NO unpaid Runtime work exists — checkpointless,
        // bootstrap, fully consumed, or an approval whose record says the
        // wait ended — the cancelled terminal can only be this journal,
        // so this load writes it itself; wherever Runtime work is in
        // flight, the recovery-cancel below is its faithful settlement,
        // and both must not be claimed by the same park. A no-tool
        // Session cannot owe Runtime work by definition, so its arm
        // settles unconditionally — the gate's checkpoint questions mean
        // nothing there, and gating on them re-wedged every cancelled
        // Turn after the first (R9).
        //
        // 日本語
        // 停止中の Runtime ターンは拒否せず引き継ぐ。その実行を元の ID のまま決着させ（キャンセルの場合は報告し）、
        // リカバリーのスナップショットで応答する。Runtime 上の作業を持たないターン（モデルのラウンドや、ツールを
        // 持たない Session のすべてのターン）はここでは駆動できないので、駆動（DRIVE）型の場合は、コーディネーターが
        // 永遠に再試行する拒否ではなく、型付きの終端的な辞退で拒否する。同じ形のキャンセル専用ロードも「返却義務は
        // 何も無い」と答えることはできない。問い合わせる中核（kernel）が無いので、通常のアタッチを作り出してはならない。
        // 代わりに基本の再試行可能な拒否を返し、決着に使えるツールが揃った時点でキャンセル経路が再発行する。ここで
        // アタッチすると、どのルートも解決できない停止中ターンを持つ Session を立ち上げてしまう（R5-2' のラウンド）。
        // キャンセルの分離（P1-1）は「Session がツール用に構成されている」ことと「ターンが未決着の Runtime 作業を
        // 負っている」ことを分ける。未清算の Runtime 作業が一切無い場合（チェックポイント無し、ブートストラップ、
        // 完全に消費済み、またはレコードが待機の終了を示す承認）は、キャンセルの終端はこのジャーナルにしか書けない
        // ので、このロード自身が書く。Runtime 作業が進行中なら、下のリカバリーキャンセルが忠実な決着であり、
        // 同じ停止に両方が名乗り出てはならない。ツールを持たない Session は定義上 Runtime 作業を負いえないので、
        // その経路は無条件に決着させる。そこではゲートのチェックポイントに関する問いは意味を持たず、それで
        // ゲートすると最初以降のキャンセル済みターンがすべて再び行き詰まっていた（R9）。
        let cancellationSettled = false;
        if (
          body?.['cancellationTakeover'] === true &&
          (toolProfile === undefined ||
            !brokerOptions ||
            (await parkNeedsNoRuntimeSettlement(managed)))
        ) {
          if (
            typeof cancellationPromptId === 'string' &&
            (unsettled !== cancellationPromptId ||
              cancellationTargetState(managed, cancellationPromptId) !==
                'pending' ||
              unsettledPromptId(session) !== cancellationPromptId)
          ) {
            await managed.close();
            error(res, 409, 'hosted_cancel_identity_mismatch');
            return;
          }
          try {
            await settleCancelledHarnessTurn(
              managed,
              session,
              sessionId,
              unsettled,
            );
            writeStderrLineSafe(
              `qwen serve: Hosted Session ${sessionId} settles the cancelled park on load: prompt=${unsettled}`,
            );
            // The journal owes nothing more: the cancelled record is
            // the plain attach's whole answer, replayed home from the
            // kept watermark.
            // ジャーナルにはもう返却義務は無い。キャンセル済みレコードが通常のアタッチの応答のすべてであり、
            // 保持されたウォーターマークから再生されてクライアントへ届く。
            inapplicableAnswer = true;
            cancellationSettled = true;
          } catch (cause) {
            writeStderrLineSafe(
              `qwen serve: Hosted Session ${sessionId} load refused (takeover_failed): profile=${toolProfile ?? 'none'} broker=${brokerOptions ? 'ready' : 'none'} settle=${sanitizeDaemonLogLine(String(cause))}`,
            );
            await managed.close();
            error(res, 409, 'hosted_turn_recovery_required', 'takeover_failed');
            return;
          }
        }
        if (toolProfile === undefined || !brokerOptions) {
          if (!cancellationSettled) {
            writeStderrLineSafe(
              `qwen serve: Hosted Session ${sessionId} load refused (takeover_unsupported): profile=${toolProfile ?? 'none'} broker=${brokerOptions ? 'ready' : 'none'}`,
            );
            await managed.close();
            if (body?.['passiveManagedRuntimeRecovery'] === true)
              error(
                res,
                409,
                'hosted_turn_recovery_required',
                'takeover_unsupported',
              );
            else recoveryDeclined(res, 'model_start');
            return;
          }
        } else if (!cancellationSettled) {
          try {
            const outcome = await recoverHostedRuntimeTurn({
              session: managed,
              canStart: session.poolAccepting,
              sessionId,
              cwd,
              promptId: unsettled,
              brokerOptions,
              passive: body?.['passiveManagedRuntimeRecovery'] === true,
              children: session.childAgents,
              teams: session.teams,
              messages: session.messages,
              commands: session.commands,
              onPassiveRuntimeAcquired: (runtimeSessionId) => {
                session.runtimeLeaseHeld = {
                  promptId: unsettled,
                  runtimeSessionId,
                };
              },
            });
            if (outcome.kind === 'inapplicable') {
              // R11-2: inapplicable pays only where a settlement route can.
              // A requested approval keeps the plain attach (the resolve
              // route writes the decision durably); turn_settled is settled
              // HERE — the bare branch's projection never ran on this arm,
              // so the missing terminal record is written by this load
              // itself — or the load keeps the retriable refusal when the
              // projection cannot pay either.
              //
              // 日本語
              // R11-2: 「適用不能」は決着させるルートが存在する場合にのみ清算される。承認が要求中なら通常のアタッチを
              // 維持する（resolve ルートが決定を永続的に書く）。turn_settled はここで決着させる（この経路では素の分岐の
              // 投影は走っていないので、欠けている終端レコードはこのロード自身が書く）。投影でも清算できない場合は、
              // ロードは再試行可能な拒否のままにする。
              const inapplicableVerdict = await managed.authority
                .harnessRunAuthorization()
                .catch(() => undefined);
              const approvalPending =
                inapplicableVerdict?.status === 'runnable' &&
                inapplicableVerdict.checkpoint.approval?.state === 'requested';
              if (approvalPending) {
                inapplicableAnswer = true;
              } else {
                const settle = await settleProjectablePromptId(
                  managed,
                  session,
                  fileHistory,
                  unsettled,
                );
                if (settle === null) {
                  // The adoption this load took stays owed: a release here
                  // would persist RELEASED and wedge every retried acquire
                  // of the identity, so the teardown's release pays it.
                  // このロードが行った引き取りは返却義務のあるまま残す。ここで解放すると RELEASED が永続化され、
                  // その ID の再取得がすべて行き詰まるので、後始末の解放でそれを清算する。
                  noteOwedAdoption(session, sessionId);
                  await managed.close();
                  writeStderrLineSafe(
                    `qwen serve: Hosted Session ${sessionId} load refused (takeover_inapplicable_unpayable): prompt=${unsettled}`,
                  );
                  error(
                    res,
                    409,
                    'hosted_turn_recovery_required',
                    'takeover_unrecovered',
                  );
                  return;
                }
                settlePromptId = settle;
                inapplicableAnswer = true;
              }
            } else if (outcome.kind === 'declined') {
              writeStderrLineSafe(
                `qwen serve: Hosted Session ${sessionId} load refused (takeover_unrecovered): prompt=${unsettled} reason=${outcome.reason}`,
              );
              await managed.close();
              recoveryDeclined(res, outcome.reason);
              return;
            } else if (outcome.kind === 'recovered') {
              recovery = outcome.turn.report;
              // Arm the undriven marker only for a recovery the producer
              // itself judges drivable — the coordinator fails an
              // undrivable one without ever arriving, and the Session must
              // not refuse every later route forever.
              // 未駆動マーカーは、生成側自身が駆動可能と判断したリカバリーに対してだけ設定する。コーディネーターは
              // 駆動不能なものを（こちらに来ることなく）失敗扱いにするので、Session が以後のすべてのルートを
              // 永遠に拒否することがあってはならない。
              if (outcome.turn.drivable)
                session.recoveredTurn = outcome.turn.promptId;
              if (outcome.turn.acquiredRuntime)
                session.runtimeLeaseHeld = {
                  promptId: outcome.turn.promptId,
                  runtimeSessionId: outcome.turn.runtimeSessionId,
                };
            }
            // inapplicable: nothing a takeover owes this payload — the load
            // continues as the plain attach it was before G3, so a requested
            // approval or a cancellation-only load meets its own path.
            // inapplicable の場合: 引き継ぎがこのペイロードに負うものは何も無い。ロードは G3 以前と同じ通常の
            // アタッチとして続行するので、要求中の承認やキャンセル専用ロードはそれぞれ自分の経路に進む。
          } catch (cause) {
            noteOwedAdoption(session, sessionId);
            await managed.close();
            writeStderrLineSafe(
              `qwen serve: Hosted Harness recovery of session ${sessionId} failed: ${sanitizeDaemonLogLine(String(cause))}`,
            );
            if (cause instanceof HostedRecoveryQuiescingError) {
              error(res, 409, 'hosted_harness_quiescing');
              return;
            }
            // A failed takeover keeps the turn parked for the next attempt:
            // refuse exactly like a plain recovery refusal so the coordinator
            // retries instead of failing the Turn.
            // 失敗した引き継ぎは、次の試行のためにターンを停止中のまま保つ。通常のリカバリー拒否とまったく同じように
            // 拒否し、コーディネーターがターンを失敗にするのではなく再試行するようにする。
            error(res, 409, 'hosted_turn_recovery_required', 'takeover_failed');
            return;
          }
        }
      } else if (
        !lifecycle &&
        restore.recoveryStatus === 'ok' &&
        (session.publication || session.hooks || fileHistory) &&
        brokerOptions
      ) {
        // 【補足】引き継ぎでない通常のロードで、公開（publication）・フック・ファイル履歴のいずれかがある場合の
        // ローカル回復。復元位置までのイベントを走査して未決着の入力（起床所有を除く）を集め、シェルの受領記録や
        // フックの単一保留入力、ファイル履歴から「回復すべきプロンプト」を特定して、中断されたターンを再開する。
        const pendingInputs = new Set<string>();
        for (const event of managed.authority.eventsInSequenceRange(
          1,
          restore.throughSequence,
        )) {
          if (event.kind === 'input.accepted' && !isWakeOwnedInput(event))
            pendingInputs.add(event.payload['turnId'] as string);
          if (event.kind === 'turn.settled')
            pendingInputs.delete(event.payload['turnId'] as string);
        }
        const recoveredPromptId = session.publication
          ? await recoverShellReceipts(
              session,
              brokerOptions,
              restore.throughSequence,
            )
          : session.hooks && pendingInputs.size === 1
            ? [...pendingInputs][0]
            : null;
        const authorization = await managed.authority.harnessRunAuthorization();
        const promptId =
          recoveredPromptId ??
          (fileHistory &&
          hasUnsettledInput(session, restore.throughSequence) &&
          authorization.status === 'runnable'
            ? authorization.checkpoint.identity.promptId
            : null);
        // The resume below reads only the round's journaled results. A
        // sibling the Runtime does not own (a team call, a background
        // launch) is answered first: by what committed when it committed
        // before the Harness died — core's orphan repair would otherwise
        // have the model retry it — and as never run otherwise, so the
        // round the resume needs is whole.
        //
        // 日本語
        // 下の再開は、そのラウンドのジャーナル済みの結果だけを読む。Runtime が所有しない兄弟の呼び出し（チームの
        // 呼び出しやバックグラウンド起動）には先に応答する。Harness が停止する前にコミットされていればその内容で
        // （そうしないと core の孤児修復がモデルに再試行させてしまう）、そうでなければ「実行されなかった」として
        // 応答する。これで再開に必要なラウンドが完全な形になる。
        if (promptId && !continuationPark)
          await answerResumedTurnCalls({
            session: managed,
            sessionId,
            cwd,
            promptId,
            skills: session.skills,
            hooks: session.hooks,
            children: session.childAgents,
            teams: session.teams,
            messages: session.messages,
            commands: session.commands,
          });
        const projected = await managed.sink.project();
        const current = projected.filter(
          (item) => item.daemonPromptId === promptId,
        );
        const lastAssistant = current.findLastIndex(
          (item) => item.type === 'assistant',
        );
        const tail = current.slice(lastAssistant + 1);
        const user = current.find((item) => item.type === 'user');
        const prompt = user?.message?.parts
          ?.filter((part) => typeof part.text === 'string')
          .map((part) => part.text)
          .join('\n');
        const parts = tail.flatMap((item) => item.message?.parts ?? []);
        // 【補足】判定:
        //   - ツール結果がすべて揃っている（results_ready で全ツール settled、最後のアシスタント応答の後が
        //     tool_result だけ）なら、その結果を追加 Part としてターンを再開する（resume）
        //   - ツール結果が消費済み/ターン決着済みで、最後のアシスタント応答に関数呼び出しが無ければ、
        //     再開ではなく決着投影（settlePromptId）を行う
        if (
          promptId &&
          authorization.status === 'runnable' &&
          authorization.checkpoint.continuation.phase === 'results_ready' &&
          authorization.checkpoint.tools?.items.every(
            (item) => item.state === 'settled',
          ) &&
          lastAssistant >= 0 &&
          tail.length > 0 &&
          tail.every((item) => item.type === 'tool_result') &&
          typeof prompt === 'string' &&
          prompt.length > 0 &&
          parts.length > 0 &&
          (!fileHistory ||
            (await canSettleHostedFileHistory(managed, {
              ...fileHistory,
              pendingTurn: promptId,
              pendingMessageId: current[lastAssistant].uuid,
            })) === null)
        )
          resume = { promptId, text: prompt, parts };
        if (
          promptId &&
          authorization.status === 'runnable' &&
          ['results_ready', 'turn_settled'].includes(
            authorization.checkpoint.continuation.phase,
          ) &&
          authorization.checkpoint.tools?.items.every(
            (item) =>
              item.state === 'settled' &&
              (authorization.checkpoint.continuation.phase === 'turn_settled' ||
                item.consumed),
          ) &&
          lastAssistant >= 0 &&
          tail.length === 0 &&
          current[lastAssistant].message?.parts?.every(
            (part) => !part.functionCall,
          )
        )
          settlePromptId = promptId;
      }
      // close() releases the activation, which commits a record and advances
      // committedSequence; bind the boundary once so the guard and the tag
      // name the deciding value.
      // close() はアクティベーションを解放し、その際にレコードをコミットして committedSequence を進める。
      // そこで境界値を一度だけ確定させ、判定とログタグが同じ決定値を示すようにする。
      // 【補足】以下は、未決着入力が残っているのに再開も決着もリカバリーもできない場合にロードを拒否する最終ガード。
      const unsettledThrough = workspaceProfile
        ? restore.throughSequence
        : managed.authority.committedSequence;
      if (
        incompletePublication ||
        (hasUnsettledInput(session, unsettledThrough) &&
          !resume &&
          !settlePromptId &&
          // A Hooks Session otherwise recovers through this load, but only a
          // takeover may resume a parked command step or native batch (R9-1).
          // フック Session は通常このロードを通じて回復するが、停止中のコマンドステップやネイティブバッチを
          // 再開できるのは引き継ぎだけである（R9-1）。
          (!session.hooks || continuationPark) &&
          !recovery &&
          !inapplicableAnswer)
      ) {
        // A retry-inviting refusal keeps a takeover-adopted lease owed on
        // the Broker side: the coordinator's retried load re-acquires the
        // READY identity idempotently, while a release would persist
        // RELEASED and wedge every retry with runtime_session_not_acquirable.
        // This Session, though, is closed before registration, so no route
        // can ever see the owed lease again — record it and say so, or the
        // strand is silent until retirement.
        //
        // 日本語
        // 再試行を促す拒否では、引き継ぎで引き取ったリースを Broker 側で返却義務のあるまま残す。コーディネーターの
        // 再試行ロードは READY の ID を冪等に再取得できるが、解放すると RELEASED が永続化され、以後の再試行が
        // すべて runtime_session_not_acquirable で行き詰まる。ただしこの Session は登録前に閉じられるので、
        // どのルートもその返却義務のあるリースを二度と見ることができない。そこで記録してログに残す。そうしないと、
        // 取り残されたことが退役まで誰にも気づかれない。
        noteOwedAdoption(session, sessionId);
        writeStderrLineSafe(
          `qwen serve: Hosted Session ${sessionId} load refused (unsettled_input): ${JSON.stringify({ incompletePublication: !create && workspaceProfile ? incompletePublication : null, unsettled: [...unsettledInputsThrough(session, unsettledThrough)], resume: resume?.promptId ?? null, settle: settlePromptId ?? null, through: unsettledThrough })}`,
        );
        await managed.close();
        error(
          res,
          409,
          'hosted_turn_recovery_required',
          incompletePublication ? 'publication_incomplete' : 'turn_unsettled',
        );
        return;
      }
      if (!create && workspaceProfile) {
        try {
          await stores.assertWritable();
        } catch (cause) {
          // Same owed-lease discipline as the refusal above.
          // 上の拒否と同じ「返却義務のあるリース」の規律に従う。
          noteOwedAdoption(session, sessionId);
          writeStderrLineSafe(
            `qwen serve: Hosted Session ${sessionId} load refused (workspace_writable): ${sanitizeDaemonLogLine(String(cause))}`,
          );
          await managed.close();
          error(
            res,
            409,
            'hosted_turn_recovery_required',
            'workspace_not_writable',
          );
          return;
        }
      }
      // A takeover that answered inapplicable still has its Turn payable:
      // park the persistent latch on genuinely unsettled work here
      // (recovery not produced and the request was a real takeover), but
      // NOT when the kernel told us nothing is owed — otherwise every
      // settlement route (resolve/continue/cancel/rewind/prompt) would
      // 409 on a Session the caller was just told attached (R5-2's latch).
      //
      // 日本語
      // 「適用不能」と応答した引き継ぎでも、そのターンは清算可能なままである。本当に未決着の作業がある場合
      // （リカバリーが生成されず、要求が本物の引き継ぎだった場合）はここで持続的なラッチ（blocked）を立てるが、
      // 中核（kernel）が「返却義務は無い」と答えたときは立てない。そうしないと、呼び出し元がアタッチ成功と
      // 告げられたばかりの Session に対して、すべての決着ルート（resolve/continue/cancel/rewind/prompt）が
      // 409 を返してしまう（R5-2 のラッチ）。
      if (
        hasUnsettledInput(session, restore.throughSequence) &&
        !resume &&
        !settlePromptId &&
        !recovery &&
        !inapplicableAnswer
      )
        session.blocked = true;
      // 【補足】キャンセル済みのフックターンを決着させ、再開対象があればリカバリーターンとして開始する
      // （startHostedRecoveredTurn は ./turn.ts。ターンの開始準備（ready）までは待つが、ターン自体はバックグラウンドで進み、その完了は待たない）。
      if (!session.lifecycle) await settleCancelledHookTurn(session);
      if (resume)
        await startHostedRecoveredTurn(
          session,
          sessionId,
          cwd,
          resume,
          brokerOptions,
          resumeApproval,
          resumeModel,
          body?.['cancellationTakeover'] === true,
        );
      const deliveryRecoveryLane = session.backgroundLane ?? session.shell;
      // A resumed approval can share its park with a background hold. Restore
      // the publisher now so that hold can deliver its terminal to this resident.
      // 再開された承認は、その停止をバックグラウンド保持と共有していることがある。ここで publisher を復元し、
      // その保持が終端結果をこの常駐セッションへ届けられるようにする。
      if (
        brokerOptions &&
        deliveryRecoveryLane &&
        session.stores?.publication &&
        (!unsettledPromptId(session) || resumeApproval !== undefined)
      ) {
        await reattachAndDrainBackgroundDeliveries({
          managed,
          lane: deliveryRecoveryLane,
          writerOwner: session.stores.publication,
          brokerOptions,
          childRuns: session.childRuns,
          monitors: session.monitors,
        });
      }
      if (
        brokerOptions &&
        hasHostedCleanupDebt(managed) &&
        !unsettledPromptId(session)
      ) {
        try {
          await retryHostedCleanup(session, brokerOptions);
        } catch (cause) {
          session.blocked = true;
          writeStderrLineSafe(
            'qwen serve: Cleanup remains owed: ' + String(cause),
          );
        }
      }
      // #13930 R1-2: the load restores the close's held-Runtime drain
      // obligation from the Broker's durable hold rows — the in-memory set
      // a restart emptied. Restore-only: the answer adds entries and never
      // discharges one, and a failed query loads without the obligation
      // rather than failing the load (the Workspace-level cascade stays
      // the backstop). The Broker answers Runtime Session ids, and
      // hostedRuntimeSessionId is idempotent, so the close's drain maps a
      // restored entry back to itself. The `!== 2` conjunct is the #13986 R1-3
      // gate, and it is NOT what keeps a restored config-scoped owner safe:
      // lifecycleProtocolVersion is only spread onto the resident when the
      // load carries a lifecycle authority, so a bare attach leaves it
      // undefined and this restore runs even for a Session that later settles
      // as v2 (R28-1). A load cannot know which protocol will close it, so the
      // protection lives at the release instead — both drains skip a
      // config-scoped owner unless the close is terminal (R13-1/R14-1).
      //
      // 日本語
      // #13930 R1-2: ロードは、close が負う「保持中 Runtime の解放（drain）義務」を Broker の永続的な保持行から
      // 復元する（再起動で空になったメモリ上の集合を埋め直す）。復元のみで、応答はエントリを追加するだけで解消は
      // しない。問い合わせに失敗した場合は、ロードを失敗させずに義務なしでロードする（Workspace レベルの連鎖的
      // 後始末が最後の安全網になる）。Broker は Runtime Session ID を返し、hostedRuntimeSessionId は冪等なので、
      // close の drain は復元したエントリを自分自身に写像する。`!== 2` の条件は #13986 R1-3 のゲートだが、
      // 復元した構成スコープの所有者を安全に保っているのはこれではない。lifecycleProtocolVersion はロードが
      // ライフサイクル権限を伴うときにだけ常駐セッションに設定されるので、素のアタッチでは undefined のままで、
      // 後で v2 として決着する Session でもこの復元は実行される（R28-1）。ロード時にはどのプロトコルで close
      // されるか分からないので、保護は解放側にある。どちらの drain も、close が終端的でない限り構成スコープの
      // 所有者をスキップする（R13-1/R14-1）。
      if (
        !create &&
        brokerOptions &&
        isHostedWorkspaceProfile(session.toolProfile) &&
        session.lifecycleProtocolVersion !== 2
      ) {
        try {
          const held = await new HostedWorkspaceBroker(
            brokerOptions,
            session.managed.authority.sessionHeader.sessionKey,
            sessionId,
          ).activeHoldRuntimeSessionIds();
          for (const runtimeSessionId of held)
            session.heldRuntimeTurns.add(runtimeSessionId);
        } catch (cause) {
          writeStderrLineSafe(
            `qwen serve: Hosted Session ${sessionId} could not restore its held Runtimes: ${sanitizeDaemonLogLine(String(cause))}`,
          );
        }
      }
      // 【補足】ここでようやく常駐セッションとして登録し、アイドルタイマーを設定する。
      // 受付中であれば、中断していたコンテキスト圧縮も再開する。
      sessions.set(sessionId, session);
      armFor(sessionId);
      if (acceptingWork()) compressionFor(session).resume();
      // H6c: a settle → settle-revision crash window closes here. It runs
      // beside the pump's first turn: the funnel serializes its commits and
      // a settle is idempotent, so the order between the two is immaterial.
      // H6c: 「決着 → 決着リビジョン」の間でクラッシュした場合の隙間をここで閉じる。これはポンプの最初のターンと
      // 並行して動くが、集約口がコミットを直列化し、決着は冪等なので、両者の順序は問題にならない。
      // 【補足】Promise.allSettled は、すべての Promise が（成功・失敗を問わず）完了するのを待つ。
      // `void` で完了を待たずに進め、調停中の件数（reconciliations）だけを増減させる。
      if (acceptingWork()) {
        if (instance) openings.reconciliations += 1;
        void Promise.allSettled([
          session.automations
            ?.reconcileRuns()
            .catch((cause: unknown) =>
              writeStderrLineSafe(
                `qwen serve: Hosted automation runs of session ${sessionId} could not be reconciled: ${String(cause)}`,
              ),
            ),
          // H5c: a settle → plan crash window closes here, before the pump
          // can start another channel turn.
          // H5c: 「決着 → 返信計画」の間でクラッシュした場合の隙間を、ポンプが次のチャネルターンを開始する前にここで閉じる。
          session.channels
            ?.reconcileReplies()
            .catch((cause: unknown) =>
              writeStderrLineSafe(
                `qwen serve: Hosted channel replies of session ${sessionId} could not be reconciled: ${String(cause)}`,
              ),
            ),
        ]).finally(() => {
          if (instance) openings.reconciliations -= 1;
        });
      }
      session.monitorWake?.kick();
      // The registered Session now carries the owed lease itself; the
      // refusal-time record is discharged.
      // 登録された Session 自身が返却義務のあるリースを持つようになったので、拒否時の記録は解消する。
      refusedAdoptions.delete(sessionId);
      sendAttachment(res, sessionId, session, recovery);
      if (settlePromptId)
        runSettleProjection(
          session,
          sessionId,
          settlePromptId,
          brokerOptions,
          !!committedModelOutput,
        );
    } catch (thrown) {
      // 【補足】オープン処理中の例外: マネージドセッションとストアを閉じ、例外の種類に応じて
      // 409（再試行で自然回復するもの・既存/重複）、404（存在しない）、終端的な辞退、503（その他）に振り分ける。
      await managed?.close().catch(() => undefined);
      await stores.close().catch(() => undefined);
      // A refusal's close that failed both to release the activation and to
      // seal the writer rejects with both. The seal failure says what the
      // writer was left as, so the answer is classified on it: a fenced
      // writer must still answer its self-healing 409, not the generic 503.
      //
      // 日本語
      // 拒否時の close が、アクティベーションの解放と書き込み権の封印の両方に失敗した場合は、両方のエラーで reject する。
      // 封印の失敗は書き込み権がどの状態で残されたかを示すので、応答はそれに基づいて分類する。フェンスされた
      // 書き込み権には、汎用の 503 ではなく、自然回復する 409 を返さなければならない。
      if (thrown instanceof ManagedSessionCloseError) {
        writeStderrLineSafe(
          `qwen serve: Hosted Session ${sessionId} close failed during open: ${sanitizeDaemonLogLine(String(thrown))}`,
        );
      }
      const cause =
        thrown instanceof ManagedSessionCloseError ? thrown.sealError : thrown;
      if (cause instanceof HostedRecoveryQuiescingError) {
        error(res, 409, 'hosted_harness_quiescing');
      } else if (cause instanceof HostedPublicChildRecoveryProfileChanged) {
        // #17260: same durable verdict as the attached redrive above — a
        // saved public-child profile this topology cannot open declines
        // terminally instead of the generic retriable open failure.
        // #17260: 上のアタッチ済み再駆動と同じ永続的な判定。この構成で開けない保存済みの公開子エージェント
        // プロファイルは、汎用の再試行可能なオープン失敗ではなく、終端的に辞退する。
        recoveryDeclined(res, 'public_child_recovery_unsupported');
      } else if (isRetryableWorkspaceAcquisition(cause)) {
        error(res, 409, cause.code);
      } else if (
        cause instanceof ManagedSessionStoreHttpError &&
        cause.remoteCode === 'managed_session_writer_conflict'
      ) {
        // A fenced-but-alive predecessor's writer lease is the one 409 whose
        // wait self-heals when the lease lapses; it must not collapse into
        // the generic open failure, or the wait dies at the budget instead.
        // フェンスされたがまだ生きている前任者の書き込みリースは、リースが失効すれば待機が自然に解消する唯一の 409 である。
        // これを汎用のオープン失敗にまとめてはならない。そうすると、待機は予算（時間上限）で打ち切られてしまう。
        error(res, 409, cause.remoteCode);
      } else if (cause instanceof ManagedSessionAlreadyExistsError) {
        error(res, 409, 'managed_session_already_exists');
      } else if (cause instanceof ManagedSessionNotFoundError) {
        error(res, 404, 'managed_session_not_found');
      } else {
        // A recovery-blocked load answers a bare 503 whose root cause (file
        // history drift, runnable-checkpoint classification) is otherwise
        // invisible to anyone diagnosing why the restore was refused.
        // リカバリーでブロックされたロードは素の 503 を返すが、その根本原因（ファイル履歴のずれ、実行可能
        // チェックポイントの分類など）は、ログに出さないと復元が拒否された理由を調べる人から見えない。
        writeStderrLineSafe(
          'qwen serve: Hosted Session open failed: ' +
            String(
              cause instanceof Error && cause.cause !== undefined
                ? cause.cause
                : cause,
            ),
        );
        error(res, 503, 'managed_session_open_failed');
      }
    } finally {
      openings.inFlight.delete(sessionId);
      if (instance) {
        // A failed open may have acquired a writer without a release receipt.
        // Keep it unresolved until this Session attaches or the boot expires.
        // 失敗したオープンは、解放の領収書なしで書き込み権を取得したかもしれない。この Session が
        // アタッチされるかブートが失効するまで、未解決（unresolved）として保持する。
        if (sessions.has(sessionId)) openings.unresolved.delete(sessionId);
        else openings.unresolved.add(sessionId);
      }
    }
  };

  // 【補足】ルート登録。open() は Promise を返すが Express のハンドラは結果を待たないので、
  // `void` で「意図的に待たない」ことを示し、finally でコールドオープン枠を必ず解放する。
  app.post('/session', (req, res) => {
    void open(req, res, true).finally(() => releaseColdOpenSlot(res));
  });
  app.post('/session/:id/load', (req, res) => {
    let held: HostedSession | undefined;
    void open(req, res, false, (session) => {
      held = session;
    }).finally(() => {
      if (held) held.hooksBusy = false;
      releaseColdOpenSlot(res);
    });
  });

  // 【補足】/session/:id 以下のすべてのルートの前段ミドルウェア（Java の Servlet Filter に相当）。
  // 処理の流れ:
  //   1. 停止ゲートが閉じていれば 409。変更系リクエストは「受理済み作業」として計数し、応答終了時に解放
  //   2. プール管理インスタンスでは、クライアント識別の確認・所有権解放中の拒否・ドレイン中は
  //      進行中作業の後始末に必要な一部のルートだけ通す
  //   3. ライフサイクル操作（close/delete）中なら、許可ルート以外は 409
  //   4. 通常の変更系リクエストは、セッションストアに「通常操作の権限」を確認（authorizeOrdinary）
  //   5. 受理した変更系リクエストでアイドルタイマーをリセットして next()
  app.use('/session/:id', async (req, res, next) => {
    const session = sessions.get(req.params['id']);
    const suspension = suspensions.get(req.params['id']);
    if (suspension) {
      const refusal = suspensionRefusalCode(suspension);
      if (refusal) return error(res, 409, refusal);
      // Request-scoped work is counted until the handler ends its own
      // response, which every route reaches through res.json/send/error even
      // after its caller disconnected. The socket's 'close' is not that
      // moment: it fires while a disconnected caller's async tail is still
      // committing, and releasing there lets teardown start under live work.
      // A route that never ends its response keeps the Session resident —
      // the safe direction. Async tails that outlive the response (turns,
      // message operations, loops) are caught by the live-work recheck.
      //
      // 日本語
      // リクエスト単位の作業は、ハンドラが自分の応答を終えるまで計数する。呼び出し元が切断した後でも、
      // すべてのルートは res.json/send/error を通じてそこに到達する。ソケットの 'close' はその時点ではない。
      // 'close' は切断した呼び出し元の非同期の後続処理がまだコミット中に発火するため、そこで解放すると
      // 実行中の作業がある状態で後始末が始まってしまう。応答を終えないルートは Session を常駐させ続けるが、
      // それは安全側の挙動である。応答より長生きする非同期の後続処理（ターン、メッセージ操作、ループ）は
      // 実行中作業の再確認で捕捉される。
      // 【補足】res.end をラップ（モンキーパッチ）して、最初の呼び出し時に 1 度だけ計数を解放している。
      if (req.method !== 'GET' && req.path !== '/heartbeat') {
        admitSuspensionWork(suspension);
        const end = res.end.bind(res) as (...args: unknown[]) => Response;
        let released = false;
        res.end = ((...args: unknown[]) => {
          if (!released) {
            released = true;
            releaseSuspensionWork(suspension);
          }
          return end(...args);
        }) as typeof res.end;
      }
    }
    if (instance && session && req.method !== 'GET') {
      if (!identity(req, sessions, req.method === 'DELETE'))
        return error(res, 404, 'hosted_session_not_found');
      if (session.ownershipRelease)
        return error(res, 409, 'hosted_harness_quiescing');
      // 【補足】ドレイン中（新規受付停止）でも、進行中の作業を終わらせるための操作（キャンセル・決着・
      // ライフサイクル・ハートビート・承認の解決など）は通す。それ以外は 409 hosted_harness_quiescing。
      if (!instance.accepting) {
        const kind = object(req.body)?.['kind'];
        const observed =
          [
            '/prompt',
            '/heartbeat',
            '/cancel',
            '/managed-runtime/cancel',
            '/lifecycle',
            '/detach',
          ].includes(req.path) ||
          req.method === 'DELETE' ||
          /^\/actions\/[^/]+\/resolve$/u.test(req.path) ||
          /\/(hooks|mcp)\/operations\/[^/]+\/cancel$/u.test(req.path) ||
          (req.path === '/children/operations' &&
            !['accept', 'mark_accepted', 'dispatch_started'].includes(
              String(kind),
            )) ||
          (req.path === '/messages/operations' &&
            [
              'accepted',
              'answered',
              'consumed',
              'cancelled',
              'rejected',
              'unknown',
              'consume',
            ].includes(String(kind))) ||
          (req.path === '/channels/operations' &&
            ['segment_receipt', 'settle_delivery', 'cancel_delivery'].includes(
              String(kind),
            )) ||
          (req.path === '/automations/operations' &&
            ['cancel_run', 'reconcile_run', 'retire_schedule'].includes(
              String(kind),
            ));
        if (!observed) return error(res, 409, 'hosted_harness_quiescing');
      }
    }
    if (
      session?.lifecycle &&
      req.method !== 'GET' &&
      !['/lifecycle', '/detach', '/heartbeat'].includes(req.path)
    ) {
      const legacyClose = req.method === 'DELETE' && req.path === '/';
      if (!identity(req, sessions, legacyClose))
        return error(res, 404, 'hosted_session_not_found');
      return error(res, 409, 'hosted_lifecycle_operation_active');
    }
    if (
      session &&
      req.method !== 'GET' &&
      !['/lifecycle', '/detach', '/heartbeat', '/cancel'].includes(req.path) &&
      !session.lifecycle
    ) {
      const legacyClose = req.method === 'DELETE' && req.path === '/';
      if (!identity(req, sessions, legacyClose))
        return error(res, 404, 'hosted_session_not_found');
      try {
        const extensionBody = object(req.body);
        const extensionCommand =
          object(extensionBody?.['command']) ?? extensionBody;
        const extensionOperation =
          req.method === 'POST' &&
          (req.path === '/extensions/management' ||
            (req.path === '/mcp/management' && session.extensions?.enabled))
            ? extensionCommand?.['operationId']
            : req.method === 'POST'
              ? /^\/extensions\/management\/operations\/([^/]+)\/(?:continue|recover-previous)$/u.exec(
                  req.path,
                )?.[1]
              : undefined;
        await session.stores!.authorizeOrdinary(
          legacyClose
            ? 'legacy-close'
            : typeof extensionOperation === 'string' &&
                HOSTED_UUID.test(extensionOperation)
              ? `configuration:${extensionOperation}`
              : undefined,
        );
        if (session.lifecycle)
          return error(res, 409, 'hosted_lifecycle_operation_active');
      } catch (cause) {
        if (
          req.method === 'POST' &&
          req.path === '/children/operations' &&
          cause instanceof ManagedSessionStoreHttpError &&
          cause.status === 409 &&
          isLifecycleFenceRemoteCode(cause.remoteCode)
        ) {
          // Closing work means lifecycle admission, so the parent's own
          // child cleanup presents the matching lifecycle claim instead:
          // the store itself verifies the operation id, claim generation
          // and lifecycle kind named by the call. The shared client keeps
          // the claim only for the evaluation — every outcome restores
          // the prior stamped authority, so a rejected or stale one never
          // hides the next request's own claim. No valid claim present
          // reverts to the exact ordinary refusal of before; a refused
          // claim answers as conflict, never a silent pass.
          //
          // 日本語
          // close 処理中の作業はライフサイクルとしての受付を意味するので、親自身による子の後始末は、
          // 代わりに対応するライフサイクルの権利主張（claim）を提示する。ストア自身が、呼び出しで指定された
          // operationId・claim 世代・ライフサイクル種別を検証する。共有クライアントは評価の間だけ claim を
          // 保持し、どの結果でも以前に刻印された権限へ戻すので、拒否された claim や古い claim が次の
          // リクエスト自身の claim を隠すことはない。有効な claim が無ければ、以前とまったく同じ通常の拒否に
          // 戻る。拒否された claim は衝突（409）として応答し、黙って通すことは決してない。
          const claim = object(object(req.body)?.['authority']);
          if (
            typeof claim?.['operationId'] !== 'string' ||
            typeof claim['claimGeneration'] !== 'number' ||
            (claim['kind'] !== 'close' && claim['kind'] !== 'delete')
          )
            return ordinaryAuthorizationError(res, cause);
          const authority = {
            operationId: claim['operationId'] as string,
            claimGeneration: claim['claimGeneration'] as number,
          };
          const kind = claim['kind'] as 'close' | 'delete';
          const previousAuthority = session.lifecycle;
          try {
            session.stores!.setLifecycleAuthority(authority);
            await session.stores!.authorizeLifecycle(kind);
          } catch (lifecycleCause) {
            session.stores!.setLifecycleAuthority(previousAuthority);
            if (
              lifecycleCause instanceof ManagedSessionStoreHttpError &&
              lifecycleCause.status === 409
            )
              return error(res, 409, 'hosted_lifecycle_operation_conflict');
            return ordinaryAuthorizationError(res, lifecycleCause);
          }
          // The claim stays stamped through the route handler's own
          // durable writes — the children/operations route is the only
          // boundary that closes it (restores the prior stamp), so a
          // claimed cleanup revision reaches the store with the claim,
          // and nothing after it inherits noise.
          //
          // 日本語
          // claim はルートハンドラ自身の永続書き込みが終わるまで刻印されたままにする。children/operations
          // ルートだけがそれを閉じる（以前の刻印へ戻す）境界なので、claim 付きの後始末リビジョンは claim と
          // 一緒にストアへ届き、その後の処理に余計な権限が引き継がれることはない。
          res.locals['lifecycleRestoreAuthority'] = previousAuthority;
          noteActivity(req.params['id']);
          return next();
        }
        return ordinaryAuthorizationError(res, cause);
      }
    }
    // Admitted mutations reset the idle timer; reads, heartbeats and
    // refused requests never do.
    // 受理された変更系リクエストだけがアイドルタイマーをリセットする。読み取り・ハートビート・
    // 拒否されたリクエストはリセットしない。
    if (req.method !== 'GET' && req.path !== '/heartbeat')
      noteActivity(req.params['id']);
    next();
  });

  // 【補足】2 つ目の前段ミドルウェア: コンテキスト圧縮（compression）の実行中は、セッション状態を
  // 大きく変える操作（close・detach・lifecycle・タイトル変更・ファイル巻き戻し・MCP/フック操作）を
  // 409 session_context_busy で拒否する。
  app.use('/session/:id', (req, res, next) => {
    const session = identity(req, sessions);
    if (
      session &&
      req.method !== 'GET' &&
      compressionBusy(session) &&
      (req.method === 'DELETE' ||
        /^\/(detach|lifecycle|title|files\/rewind|mcp|hooks)(\/|$)/u.test(
          req.path,
        ))
    )
      return error(res, 409, 'session_context_busy');
    next();
  });

  return {
    freeColdOpenSlots: () => Math.max(0, coldOpenLimit - coldOpensInFlight),
  };
}
