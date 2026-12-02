/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-harness セッションのライフサイクル系 HTTP ルートと関連ヘルパー。
//   - POST /session/:id/context/compress、GET /session/:id/context/compressions/:operationId:
//     コンテキスト圧縮（会話履歴の要約によるトークン削減）の受付と進捗照会
//   - POST /session/:id/lifecycle: コントロールプレーン主導の close/delete（v1: effects フェーズのみ、
//     v2: effects / prepare_resources / settle_resources の 3 フェーズ）
//   - GET /session/:id/files/history、POST /session/:id/files/rewind: ファイル履歴の取得と巻き戻し（undo）
//   - POST /session/:id/title: セッションタイトルの変更
//   - POST /session/:id/detach、DELETE /session/:id: セッションの切り離し（再ロード可能）と削除（終端）
// 共有ヘルパー compressionFor / compressionBusy / noteSessionActivity / runHostedLifecycleHook は
// ./turn.ts、./session-open.ts、./wake-scheduler.ts、./session-suspension.ts、./configuration-routes.ts などからも使われる。
// 登録元: ../hosted-harness-session.ts（registerHostedLifecycleRoutes / registerHostedFileAndTitleRoutes / registerHostedCloseRoutes）。
// close/detach/delete の中心的な関心事は「Broker から借りた Runtime をどの順で、どこまで解放するか」で、
// 誤った解放（RELEASED の永続化）は以後の再ロードを壊すため、多数のレビュー番号（R13-1 等）付きの注意書きがある。
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  type ManagedSessionLifecycleAuthority,
  ManagedSessionStoreHttpError,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { AUTOMATION_INPUT_SOURCE } from '@qwen-code/qwen-code-core/managed-runtime/managed-automation-operations.js';
import { CHANNEL_INPUT_SOURCE } from '@qwen-code/qwen-code-core/managed-runtime/managed-channel-operations.js';
import { ManagedHookActivationController } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-activation.js';
import { parseHookExecution } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-record.js';
import { PR_EVENT_INPUT_SOURCE } from '@qwen-code/qwen-code-core/managed-runtime/managed-pr-watch-operations.js';
import {
  ManagedSessionConflictError,
  ManagedSessionTitleSupersededError,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { CHILD_NOTIFICATION_SOURCES } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { Application, Request, Response } from 'express';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  sanitizeDaemonLogLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';
import { readHostedAgentInstructions } from '../hosted-agent-definition.js';
import {
  HostedCompressionRefusal,
  HostedContextCompression,
} from '../hosted-context-compression.js';
import {
  assertHostedFileHistoryCapacity,
  commitHostedFileHistory,
  HOSTED_UUID,
  HostedFileHistoryRefusedError,
  readHostedFileHistory,
} from '../hosted-file-history.js';
import type { HostedHarnessContract } from '../hosted-harness-contract.js';
import { runHostedHookOperation } from '../hosted-hook-model.js';
import {
  hostedHookOccurrenceId,
  HostedHookRecoveryRequiredError,
} from '../hosted-hook-session.js';
import { LOOP_INPUT_SOURCE } from '../hosted-loop-session.js';
import { HOSTED_MCP_PROFILE } from '../hosted-mcp-session.js';
import { parseHostedModelSelection } from '../hosted-model-selection.js';
import { settlePendingMonitorInputs } from '../hosted-monitor-wake.js';
import { SESSION_MESSAGE_INPUT_SOURCE } from '../hosted-session-message-session.js';
import { recordSuspensionActivity } from '../hosted-session-suspension.js';
import {
  hasBlockingHostedCleanupDebt,
  hasHostedCleanupDebt,
} from '../hosted-turn-cleanup.js';
import {
  HostedWorkspaceBroker,
  type HostedWorkspaceBrokerOptions,
  HostedWorkspaceBrokerRejection,
  isHostedFileHistoryRefusal,
} from '../hosted-workspace-broker.js';
import {
  isHostedWorkspaceExternalProfile,
  isHostedWorkspacePublicShellProfile,
} from '../hosted-workspace-profiles.js';
import {
  HOSTED_WORKSPACE_FILE_PROFILE,
  hostedRuntimeSessionId,
  isRetryableWorkspaceAcquisition,
  touchesWorkspaceContext,
} from '../hosted-workspace-tool-turn.js';
import {
  type HostedRuntimeOwnership,
  retireOwedFileHistory,
  retryHostedCleanup,
  sessionReloadStableOwnerIds,
} from './runtime-ownership.js';
import {
  error,
  hostedTurnBusyReason,
  identity,
  lifecycleAuthority,
  object,
  ordinaryAuthorizationError,
  record,
} from './session-http.js';
import type { HostedSession } from './session-state.js';
import type { HostedSessionSuspension } from './session-suspension.js';
import { unsettledPromptId } from './wake-recovery.js';

// 【補足】セッションに紐づく HostedContextCompression（コンテキスト圧縮器）を遅延生成して返す（`??=` で初回のみ生成）。
// instructions は圧縮時のモデルに渡すシステム指示（エージェント定義・スキル・ワークスペース文脈を連結）。
// busy() は「今は圧縮してはいけない状態か」の判定: 実行中/回収中ターン、ブロック、未決着の入力、
// MCP/Hook の処理中、Activation 非アクティブのいずれかなら true。
// fireHook は Hooks がある場合だけ渡す（PreCompact 等のフック発火用）。
// 呼び出し元: このファイルの compress ルート、./session-open.ts など。
export function compressionFor(
  session: HostedSession,
): HostedContextCompression {
  return (session.compression ??= new HostedContextCompression({
    session: session.managed,
    cwd: session.cwd,
    agentDefinition: session.agentDefinition,
    modelConfig: session.modelConfig,
    instructions: async () =>
      [
        await readHostedAgentInstructions(
          session.agentDefinition,
          session.managed.resources,
        ),
        session.skills?.instructions(),
        session.workspaceContext,
      ]
        .filter(Boolean)
        .join('\n\n'),
    busy: () => {
      const pending = new Set<string>();
      const now = Date.now();
      for (const event of session.managed.authority.eventsInSequenceRange(
        1,
        session.managed.authority.committedSequence,
      )) {
        if (event.kind === 'input.accepted') {
          // A not-yet-due loop wakeup is parked, not busy. Mirror the
          // authority's compaction carve-out exactly, or the host would
          // refuse a compaction the authority is prepared to admit.
          // まだ期日の来ていない loop の起床（wakeup）は停止（park）中であって busy ではない。authority 側の
          // 圧縮の除外規定とまったく同じにすること。さもないと、authority が受け入れる準備のある圧縮を
          // ホストが拒否してしまう。
          const notBefore = event.payload['notBefore'];
          if (
            event.payload['source'] === LOOP_INPUT_SOURCE &&
            typeof notBefore === 'number' &&
            notBefore > now
          )
            continue;
          pending.add(event.payload['turnId'] as string);
        }
        if (event.kind === 'turn.settled')
          pending.delete(event.payload['turnId'] as string);
      }
      return !!(
        session.active ||
        session.recoveredTurn ||
        session.blocked ||
        pending.size ||
        session.mcpClosing ||
        session.mcpBusy ||
        session.mcpRecovering ||
        session.hooksBusy ||
        session.mcp?.hasPendingOperations() ||
        session.hooks?.hasPendingOperations ||
        session.managed.authority.currentActivation?.phase !== 'active'
      );
    },
    hasPendingHooks: () => !!session.hooks?.hasPendingOperations,
    ...(session.hooks
      ? {
          fireHook: (event, operationId, fields) =>
            runHostedLifecycleHook(session, event, operationId, { ...fields }),
        }
      : {}),
    onCompactionCommitted: () => session.loops?.resetResolverCache(),
  }));
}

// Turn completion is activity: a Session that just settled a Turn earns a
// full residency period before idle suspension may consider it. Top-level
// so every driver's settle site can call it with the session alone.
// ターンの完了は「活動」である: ターンを決着させたばかりの Session は、アイドル時のサスペンション（休止）の
// 検討対象になる前に、居住期間（residency period）をまるごと得る。どのドライバーの決着箇所からも
// session だけで呼べるようにトップレベルに置いている。
// 【補足】呼び出し元: ./turn.ts、./takeover-routes.ts、./turn-cancellation.ts、./automation-routes.ts など。
// サスペンションのゲートが 'open' のときだけ活動時刻を記録し、休止タイマーを張り直す（rearm）。
export function noteSessionActivity(session: HostedSession): void {
  const suspension = session.suspension;
  if (!suspension || suspension.gate !== 'open') return;
  recordSuspensionActivity(suspension, Date.now());
  suspension.rearm?.();
}

// 【補足】圧縮処理または履歴メンテナンスが進行中かどうか。true の間は close やターン開始などを拒否する
// （./turn.ts、./session-open.ts、./wake-scheduler.ts、./session-suspension.ts から参照）。
export function compressionBusy(session: HostedSession): boolean {
  return (
    !!session.compression?.busy ||
    !!session.managed.authority.activeHistoryMaintenance
  );
}

// 【補足】ライフサイクル系フック（SessionEnd、SessionDelete、PreCompact など）を 1 回実行する。
// operationId から決定的に導出した occurrenceId で実行を記録するので、再試行しても二重発火しない（冪等）。
// フックがプロンプト型（モデル呼び出しを伴う）なら runHostedHookOperation() 経由でモデル設定を渡して実行する。
// kind='legacy-close' は旧来の close 経路から呼ぶときのモデル設定の切り替えに使われる。
// 中断用の AbortController はここで新規作成しており、外部から中断されることはない。
// `import('...').T` は import 文を書かずに型だけを参照する書き方。`!` は非 null アサーション（null でないと断言）。
// 呼び出し元: このファイル（lifecycle/close）、./configuration-routes.ts、compressionFor() の fireHook。
export async function runHostedLifecycleHook(
  session: HostedSession,
  event: HookEventName,
  operationId: string,
  fields: Record<string, unknown>,
  kind?: 'legacy-close',
): Promise<unknown> {
  if (!session.hooks) return undefined;
  await session.hooks.ensureReady();
  const signal = new AbortController().signal;
  const controller = new ManagedHookActivationController(session.managed);
  return controller.runHookOperation(
    {
      operationId,
      occurrenceId: hostedHookOccurrenceId(event, operationId),
      originTurnId: null,
    },
    async (scope) => {
      const run = (
        runner?: import('../hosted-hook-session.js').HostedPromptHookRunner,
      ) => session.hooks!.fire(event, operationId, fields, signal, runner);
      if (!(await session.hooks!.needsPromptRunner(event, operationId)))
        return run();
      return runHostedHookOperation(
        {
          sessionId:
            session.managed.authority.sessionHeader.sessionKey.sessionId,
          cwd: session.cwd,
          signal,
          scope,
          modelConfig: session.modelConfig
            ? () => session.modelConfig!(kind)
            : undefined,
        },
        run,
      );
    },
  );
}

// 【補足】圧縮ルートとライフサイクル（close/delete の段階実行）ルートを登録する。
// releaseOrphanedConfigOwners / releaseLeaseNow は ./runtime-ownership.ts の createHostedRuntimeOwnership() が作った関数。
export function registerHostedLifecycleRoutes({
  app,
  sessions,
  contract,
  brokerOptions,
  releaseOrphanedConfigOwners,
  releaseLeaseNow,
}: {
  app: Application;
  sessions: Map<string, HostedSession>;
  contract: HostedHarnessContract;
  brokerOptions: HostedWorkspaceBrokerOptions | undefined;
  releaseOrphanedConfigOwners: HostedRuntimeOwnership['releaseOrphanedConfigOwners'];
  releaseLeaseNow: HostedRuntimeOwnership['releaseLeaseNow'];
}): void {
  // 【補足】コンテキスト圧縮の受付。ツールプロファイルを持つルートセッション（子でない）だけが対象。
  // operationId（冪等キー）と expectedCompactionRevision（楽観ロック用の期待リビジョン）を検証し、
  // 許可キー以外があれば 400。受理されれば 202 で状態を返し、圧縮自体は非同期に進む。
  app.post('/session/:id/context/compress', async (req, res) => {
    const session = identity(req, sessions);
    if (!session) return error(res, 404, 'hosted_session_not_found');
    const body = object(req.body);
    if (!session.toolProfile || (session.childDepth ?? 0) !== 0)
      return error(res, 409, 'unsupported_feature');
    const operationId = body?.['operationId'];
    const expectedCompactionRevision = body?.['expectedCompactionRevision'];
    if (
      typeof operationId !== 'string' ||
      !operationId ||
      operationId.length > 128 ||
      !Number.isSafeInteger(expectedCompactionRevision) ||
      (expectedCompactionRevision as number) < 0 ||
      Object.keys(body!).some(
        (key) =>
          ![
            'operationId',
            'expectedCompactionRevision',
            'modelSelection',
          ].includes(key),
      )
    )
      return error(res, 400, 'invalid_context_compression');
    try {
      const modelSelection = parseHostedModelSelection(
        body?.['modelSelection'],
      );
      const status = await compressionFor(session).admit({
        operationId,
        expectedCompactionRevision: expectedCompactionRevision as number,
        ...(modelSelection ? { modelSelection } : {}),
      });
      res.status(202).json(status);
    } catch (cause) {
      if (cause instanceof HostedCompressionRefusal)
        return error(res, 409, cause.code);
      if (cause instanceof ManagedSessionConflictError)
        return error(res, 409, 'session_context_busy');
      writeStderrLineSafe(
        `qwen serve: Hosted context compression admission failed: ${String(cause)}`,
      );
      return error(res, 503, 'context_compression_unavailable');
    }
  });

  // 【補足】圧縮操作の状態照会。照会のついでに resume() で停止中の圧縮処理を再開させる。
  app.get('/session/:id/context/compressions/:operationId', (req, res) => {
    const session = identity(req, sessions);
    if (!session) return error(res, 404, 'hosted_session_not_found');
    const compression = compressionFor(session);
    const status = compression.status(req.params['operationId']!);
    if (!status) return error(res, 404, 'operation_not_found');
    compression.resume();
    res.json(status);
  });

  // 【補足】コントロールプレーン主導のライフサイクル操作。処理手順:
  //   1. authority（operationId + claimGeneration）、kind（close/delete）、protocolVersion、phase を検証する。
  //      v2 は契約（contract.lifecycleV2Profiles）で許可されたツールプロファイルのみ。
  //   2. 別の操作が進行中なら 409、ターン実行中なら 409、未決着ターンに後始末負債があれば 503。
  //   3. ストアにライフサイクル権限を設定して認可を得る（失敗時は finally で元の権限に戻す）。
  //   4. effects フェーズ: 後始末負債を解消し、SessionEnd（delete なら SessionDelete も）フックを実行して
  //      その実行記録（effects）を返す。
  //   5. v2 の prepare_resources / settle_resources: 保留中の通知入力をキャンセル決着させ、
  //      settle_resources では保持中 Runtime の drain、Hooks/MCP の終端 close、モニターループ停止、
  //      publisher の close を行う。
  //   6. 失敗時は 503（v2 では Broker/ストアの具体的なコードをそのまま返す場合がある）。
  // hooksBusy を立てて他の操作を締め出し、mcpClosing を立てて以降の MCP 操作を止める。
  app.post('/session/:id/lifecycle', async (req, res) => {
    const session = identity(req, sessions);
    if (!session) return error(res, 404, 'hosted_session_not_found');
    const body = object(req.body);
    let authority: ManagedSessionLifecycleAuthority | undefined;
    try {
      authority = lifecycleAuthority(body?.['authority']);
    } catch {
      return error(res, 400, 'invalid_hosted_lifecycle_authority');
    }
    const kind = body?.['kind'];
    const protocolVersion =
      body?.['protocolVersion'] === undefined ? 1 : body['protocolVersion'];
    const phase = protocolVersion === 1 ? 'effects' : body?.['phase'];
    const v2 =
      protocolVersion === 2 &&
      typeof session.toolProfile === 'string' &&
      contract.lifecycleV2Profiles?.includes(session.toolProfile) &&
      body?.['toolProfile'] === session.toolProfile;
    if (
      !authority ||
      (protocolVersion !== 1 && !v2) ||
      !['effects', 'prepare_resources', 'settle_resources'].includes(
        String(phase),
      ) ||
      (kind !== 'close' && kind !== 'delete') ||
      !isDeepStrictEqual(
        body?.['sessionKey'],
        session.managed.authority.sessionHeader.sessionKey,
      ) ||
      (protocolVersion === 1 &&
        session.toolProfile !== HOSTED_WORKSPACE_FILE_PROFILE &&
        !(
          isHostedWorkspaceExternalProfile(session.toolProfile) &&
          contract.lifecycleProtocolVersion === 1 &&
          contract.features?.includes(session.toolProfile as string)
        ))
    )
      return error(res, 400, 'invalid_hosted_lifecycle_request');
    if (
      session.lifecycle &&
      (session.lifecycle.operationId !== authority.operationId ||
        (session.lifecycleKind && session.lifecycleKind !== kind))
    )
      return error(res, 409, 'hosted_lifecycle_operation_conflict');
    if (
      session.active ||
      session.mcpBusy ||
      session.mcpRecovering ||
      session.hooksBusy
    )
      return error(res, 409, 'hosted_turn_active');
    if (hasHostedCleanupDebt(session.managed) && unsettledPromptId(session))
      return error(res, 503, 'hosted_lifecycle_recovery_required');
    const previousAuthority = session.lifecycle;
    session.stores!.setLifecycleAuthority(authority);
    session.hooksBusy = true;
    let authorized = false;
    try {
      if (phase !== 'effects') await session.stores!.assertWritable();
      await session.stores!.authorizeLifecycle(
        phase === 'effects' ? kind : undefined,
      );
      authorized = true;
      session.lifecycle = authority;
      session.lifecycleKind = kind;
      session.lifecycleProtocolVersion = protocolVersion as 1 | 2;
      session.mcpClosing = true;
      await retireOwedFileHistory(session, 'at lifecycle');
      if (phase === 'effects') {
        if (brokerOptions)
          await retryHostedCleanup(session, {
            ...brokerOptions,
            lifecycleAuthority: () => session.lifecycle,
          });
        if (
          await hasBlockingHostedCleanupDebt(
            session.managed,
            session.cleanupHolds,
          )
        )
          throw new Error('Runtime cleanup remains owed.');
      }
      session.monitorWake?.close();
      session.shell?.publisher?.prepareLifecycle();
      session.backgroundLane?.publisher?.prepareLifecycle();
      for (const loop of session.shell?.monitorLoops?.values() ?? [])
        loop.prepareLifecycle();
      for (const loop of session.backgroundLane?.monitorLoops?.values() ?? [])
        loop.prepareLifecycle();
      if (phase !== 'effects') {
        await Promise.all(session.messageOperations ?? []);
        await settlePendingMonitorInputs({
          authority: session.managed.authority,
          sink: session.managed.sink,
          sessionId: req.params['id'],
          cwd: session.cwd,
          sources: [
            ...(session.monitors ? ['monitor'] : []),
            ...(session.childAgents ? ['child_agent'] : []),
            ...(session.messages ? [SESSION_MESSAGE_INPUT_SOURCE] : []),
            ...(session.automations ? [AUTOMATION_INPUT_SOURCE] : []),
            ...(session.channels ? [CHANNEL_INPUT_SOURCE] : []),
            LOOP_INPUT_SOURCE,
            PR_EVENT_INPUT_SOURCE,
          ],
        });
        await session.automations?.reconcileRuns();
        if (phase === 'settle_resources') {
          // Stop what the turns still owe ahead of the owner close that asks
          // for the mount back (R22-1, the order the v1 close already keeps for
          // R14-2): a live background run keeps the release-mount guard
          // refusing runtime_session_busy, so a handback issued first parks the
          // detach on recovery-required for as long as the process lives. The
          // stops also land their finalize through the still-open publisher
          // closed below. Two drains because the debt is recorded in two places
          // — a descriptor here, a held Runtime below (R24-1).
          // ターンがまだ負っているものを、マウントの返却を求める owner の close より前に止める（R22-1。v1 の close が
          // R14-2 のために既に守っている順序）: 生きたバックグラウンド実行があると release-mount のガードが
          // runtime_session_busy で拒否し続けるので、先に返却を出すと、プロセスが生きている限り detach が
          // recovery-required で止まってしまう。停止処理の finalize も、下で閉じる、まだ開いている publisher を通じて届く。
          // drain が 2 つあるのは負債が 2 か所に記録されているため — ここでは記述子（descriptor）、下では保持中の Runtime（R24-1）。
          if (brokerOptions)
            await retryHostedCleanup(
              session,
              {
                ...brokerOptions,
                lifecycleAuthority: () => session.lifecycle,
              },
              true,
            );
          else if (hasHostedCleanupDebt(session.managed))
            throw new Error('Runtime cleanup remains owed after drain.');
          // Drain the Runtimes a turn left held, where the v1 close already
          // does, so a live background run stops before the handback asks for
          // the mount back (R24-1). Scope: this reaches the obligations a wake
          // turn's held aftermath and a cleanup hold register. A Hook-
          // configured turn registers NEITHER — it acquires through
          // hooks.acquire(), writes no cleanup descriptor, and finish() skips
          // the broker.release() whose 409 catch is the only assignment of
          // runtimeHeld — so for that shape this loop is empty and the close
          // still parks on recovery-required below. That gap is pinned by
          // 'never registers a held Runtime for a Hook-configured turn' and
          // needs a keep-READY drain to close: the release used here would
          // tombstone the deterministic Hook owner (R13-1/R14-1).
          // v1 の close が既にしている場所で、ターンが保持したまま残した Runtime を drain する。これにより、
          // 返却がマウントを求める前に生きたバックグラウンド実行が止まる（R24-1）。範囲: これが届くのは、wake ターンの
          // 保持された後始末と cleanup ホールドが登録する義務である。Hook 設定のターンはどちらも登録しない — それは
          // hooks.acquire() で取得し、後始末記述子を書かず、finish() は broker.release()（その 409 の catch が runtimeHeld
          // への唯一の代入）を飛ばす — ので、その形ではこのループは空で、close は依然として下で recovery-required に止まる。
          // その穴は 'never registers a held Runtime for a Hook-configured turn' テストで固定されており、塞ぐには
          // READY を保つ drain が必要: ここで使う解放は決定的な Hook owner を墓標化してしまう（R13-1/R14-1）。
          let heldDrainUnproven = false;
          if (brokerOptions)
            for (const heldTurn of [...session.heldRuntimeTurns]) {
              // No reload-stable exemption here: both v2 lifecycle operations
              // end the Session (#16728/#16882), so nothing recomputes these
              // ids afterwards. The v1 detach below keeps the exemption,
              // because that is the route a reload can follow.
              // ここには reload-stable の除外は無い: v2 のライフサイクル操作はどちらも Session を終わらせる
              // （#16728/#16882）ので、以後これらの ID を再計算するものは無い。下の v1 の detach は除外を保つ。
              // それが再ロードの辿りうる経路だからである。
              try {
                await new HostedWorkspaceBroker(
                  brokerOptions,
                  session.managed.authority.sessionHeader.sessionKey,
                  hostedRuntimeSessionId(heldTurn),
                ).release({ drain: true });
                session.heldRuntimeTurns.delete(heldTurn);
              } catch (cause) {
                // Both tolerances the v1 drain carries (R25-1). A 404 means
                // nothing remains to stop. A Broker that restarted beside the
                // Harness holds no resident Session and answers the
                // declared-retryable 503; throwing there would skip the owner
                // close, the lease release, the loop stops and the publisher
                // closes on every attempt while the reload re-seeds the same
                // id, so the Session could never close. The Workspace cascade
                // owns that Runtime instead — but the stop stays unproven, so
                // the loops below must not settle it as confirmed.
                // v1 の drain が持つ 2 つの許容のどちらも（R25-1）。404 は止めるものが何も残っていないことを意味する。
                // Harness の横で再起動した Broker は常駐 Session を持たず、再試行可能と宣言された 503 を返す。そこで例外を
                // 投げると、再ロードが同じ ID を埋め直す間、試行のたびに owner の close、リースの解放、ループの停止、publisher の
                // close が飛ばされ、Session は決して閉じられなくなる。代わりにワークスペースのカスケードがその Runtime を
                // 所有する — ただし停止は未証明のままなので、下のループはそれを確認済みとして決着させてはならない。
                if (
                  cause instanceof HostedWorkspaceBrokerRejection &&
                  ((cause.status === 404 &&
                    cause.code === 'runtime_session_not_found') ||
                    (cause.status === 503 &&
                      cause.code === 'runtime_reconciliation_required'))
                ) {
                  session.heldRuntimeTurns.delete(heldTurn);
                  if (cause.status === 503) heldDrainUnproven = true;
                  continue;
                }
                // Any other refusal left the run unproven with no cascade to
                // hand it to. Park rather than hand the mount back over a
                // writer that may still live.
                // それ以外の拒否は、引き渡すカスケードも無いまま実行を未証明にした。まだ生きているかもしれない
                // writer の上でマウントを返すより、停止（park）する。
                throw cause;
              }
            }
          // Both public lifecycle operations end the Session (#16728/#16882):
          // nothing reopens a v2-closed Session, so the owner is released
          // terminally here. The v1 detach below still keeps its owner
          // re-acquirable — that is the route a reload can actually follow.
          // 公開ライフサイクル操作はどちらも Session を終わらせる（#16728/#16882）: v2 で閉じた Session を再び開くものは
          // 無いので、owner はここで終端として解放される。下の v1 の detach は引き続き owner を再取得可能に保つ —
          // それが再ロードが実際に辿りうる経路である。
          await session.hooks?.close({ terminal: true });
          heldDrainUnproven =
            (await releaseOrphanedConfigOwners(session)) || heldDrainUnproven;
          heldDrainUnproven =
            (await releaseLeaseNow(session, true)) || heldDrainUnproven;
          // Neither an unprovable drain nor a Session whose own settlement
          // already failed proved to the Runtime that anything stopped, so
          // both settle on the runtime_lost line — the only state
          // rebuildFromRuntimeLost accepts (R25-1/R26-1, matching the v1
          // close). v2 has no heldDrainFailed: that arm throws above instead.
          // 証明できない drain も、自身の決着が既に失敗した Session も、何かが止まったことを Runtime に対して
          // 証明していないので、どちらも runtime_lost の線で決着させる — rebuildFromRuntimeLost が受け入れる唯一の状態
          // （R25-1/R26-1、v1 の close と一致）。v2 には heldDrainFailed は無い: その分岐は代わりに上で例外を投げる。
          // 【補足】stopSettle はモニターループ（バックグラウンドの監視タスク）を止めるときの決着状態。
          // 'stop_requested' は「停止を要求し確認できた」、'runtime_lost' は「Runtime を見失い停止を証明できない」。
          const stopSettle =
            session.blocked || heldDrainUnproven
              ? 'runtime_lost'
              : 'stop_requested';
          for (const loop of session.shell?.monitorLoops?.values() ?? [])
            await loop.stop(stopSettle);
          for (const loop of session.backgroundLane?.monitorLoops?.values() ??
            [])
            await loop.stop(stopSettle);
          await session.shell?.publisher?.close();
          await session.backgroundLane?.publisher?.close();
          // Terminal on a close as on a delete; HostedMcpSession.closeResources
          // says why that is safe.
          // delete と同じく close でも終端扱い。それが安全な理由は HostedMcpSession.closeResources に書かれている。
          await session.mcp?.closeResources({ terminal: true });
          await session.clientFiles?.close();
          session.clientFiles = undefined;
        }
        res.json({
          protocolVersion: 2,
          phase,
          toolProfile: session.toolProfile,
          sessionKey: session.managed.authority.sessionHeader.sessionKey,
          operationId: authority.operationId,
          kind,
        });
        return;
      }
      await session.mcp?.reconcileEffects();
      const events =
        kind === 'close'
          ? [HookEventName.SessionEnd]
          : [HookEventName.SessionEnd, HookEventName.SessionDelete];
      const occurrences = events.map((event) =>
        hostedHookOccurrenceId(event, authority.operationId),
      );
      await session.hooks?.drain(new Set(occurrences));
      const effects = [];
      if (session.hooks) {
        for (const event of events) {
          await runHostedLifecycleHook(
            session,
            event,
            authority.operationId,
            event === HookEventName.SessionEnd
              ? { reason: 'other' }
              : { deleted_session_id: req.params['id'] },
          );
          await session.hooks.settleOccurrence(
            hostedHookOccurrenceId(event, authority.operationId),
          );
          const entry = session.managed.authority.extensionRecord(
            'hook_execution',
            hostedHookOccurrenceId(event, authority.operationId),
          );
          if (!entry || !parseHookExecution(entry.record).resultRef)
            throw new HostedHookRecoveryRequiredError();
          effects.push({ event, recordRef: entry.recordRef });
        }
      }
      res.json({
        protocolVersion,
        ...(v2 ? { phase, toolProfile: session.toolProfile } : {}),
        sessionKey: session.managed.authority.sessionHeader.sessionKey,
        operationId: authority.operationId,
        kind,
        definitionRef: session.managed.authority.sessionHeader.definitionRef,
        effects,
      });
    } catch (cause) {
      writeStderrLineSafe(
        `qwen serve: Hosted lifecycle requires recovery: ${String(cause)}`,
      );
      const code =
        cause instanceof ManagedSessionStoreHttpError
          ? cause.remoteCode
          : cause instanceof HostedWorkspaceBrokerRejection
            ? String(cause.code)
            : '';
      if (
        v2 &&
        (code.startsWith('workspace_lifecycle_claim') ||
          code.startsWith('workspace_lifecycle_authorization') ||
          code === 'workspace_close_identity_unverified' ||
          code === 'workspace_close_execution_unsettled' ||
          code === 'runtime_admission_closed')
      ) {
        return error(res, 503, code);
      }
      error(
        res,
        503,
        phase === 'effects'
          ? 'hosted_lifecycle_recovery_required'
          : 'workspace_lifecycle_resources_unsettled',
      );
    } finally {
      if (!authorized) session.stores!.setLifecycleAuthority(previousAuthority);
      session.hooksBusy = false;
    }
  });
}

// 【補足】ファイル履歴（ツールによるファイル変更のスナップショット）とタイトル変更のルートを登録する。
export function registerHostedFileAndTitleRoutes({
  app,
  sessions,
  brokerOptions,
}: {
  app: Application;
  sessions: Map<string, HostedSession>;
  brokerOptions: HostedWorkspaceBrokerOptions | undefined;
}): void {
  // 【補足】ファイル履歴の取得。ツールプロファイルが無い、または MCP 専用プロファイルなら 409。
  app.get('/session/:id/files/history', (req, res) => {
    const session = identity(req, sessions);
    if (!session) return error(res, 404, 'hosted_session_not_found');
    if (!session.toolProfile || session.toolProfile === HOSTED_MCP_PROFILE)
      return error(res, 409, 'hosted_file_history_unavailable');
    void readHostedFileHistory(session.managed).then(
      (history) =>
        res.json({ sessionId: req.params['id'], history: history ?? null }),
      (cause: unknown) => {
        writeStderrLineSafe(
          `qwen serve: Hosted file history read failed: ${String(cause)}`,
        );
        error(res, 503, 'hosted_file_history_failed');
      },
    );
  });
  // 【補足】ファイルの巻き戻し（指定 promptId 時点のスナップショットへ戻す undo）。処理手順:
  //   1. プロファイル・Broker 有無・MCP/ターン/Hook の実行状況・リカバリー状態を確認して受付可否を決める。
  //   2. requestId（冪等キー）と promptId を検証し、session.active を「ターン実行中」扱いで占有する。
  //   3. 保存済み履歴にスナップショットが無ければ 404、保留中の操作があれば 409。
  //      同じ requestId の受領証（undoReceipts）があれば前回の結果を返す（冪等な再送）。
  //   4. 容量を確認し、Broker（MCP/Hooks の broker があれば流用）で Runtime を取得、履歴を bind する。
  //   5. pendingUndo を記録 → rewind 実行 → 受領証付きで記録 → Runtime 解放 → pendingUndo をクリア、の順で
  //      ジャーナルにコミットする（途中で落ちても再開・回復できるよう段階的に永続化）。
  //   6. 予期しない失敗ではセッションをブロックし 503。finally で active を外し、活動として記録する。
  app.post('/session/:id/files/rewind', (req, res) => {
    const session = identity(req, sessions);
    if (!session) return error(res, 404, 'hosted_session_not_found');
    if (
      !session.toolProfile ||
      session.toolProfile === HOSTED_MCP_PROFILE ||
      isHostedWorkspaceExternalProfile(session.toolProfile) ||
      !brokerOptions
    )
      return error(res, 409, 'hosted_file_history_unavailable');
    if (session.mcpBusy || session.mcpClosing || session.mcpRecovering)
      return error(res, 409, 'hosted_mcp_operation_active');
    // A route that borrows `active` as its busy flag must not be admitted
    // over an undriven recovered Turn, or it wedges the recovery it races.
    // `active` を busy フラグとして借りるルートは、まだ駆動されていない回収済みターンの上で受け付けては
    // ならない。さもないと競合するリカバリーを固まらせてしまう。
    if (session.active || session.recoveredTurn !== undefined)
      return error(res, 409, 'hosted_turn_active');
    if (session.hooksBusy || session.hooks?.hasUnsettledExecutions)
      return error(res, 409, 'hosted_hook_operation_active');
    if (
      session.blocked ||
      session.hooks?.hasPendingOperations ||
      session.managed.authority.currentActivation?.phase !== 'active'
    )
      return error(
        res,
        409,
        'hosted_turn_recovery_required',
        hostedTurnBusyReason(session),
      );
    const body = object(req.body);
    const requestId = body?.['requestId'];
    const promptId = body?.['promptId'];
    if (
      typeof requestId !== 'string' ||
      !HOSTED_UUID.test(requestId) ||
      typeof promptId !== 'string' ||
      !HOSTED_UUID.test(promptId)
    )
      return error(res, 400, 'invalid_file_rewind');
    session.active = {
      promptId: requestId,
      digest: '',
      abort: new AbortController(),
    };
    void (async () => {
      const saved = await readHostedFileHistory(session.managed);
      if (
        !saved ||
        !saved.state.snapshots.some(
          (snapshot) => snapshot.promptId === promptId,
        )
      )
        return error(res, 404, 'hosted_file_snapshot_not_found');
      if (saved.pendingTurn || saved.pendingUndo)
        return error(
          res,
          409,
          'hosted_file_history_recovery_required',
          saved.pendingUndo ? 'undo_unsettled' : 'file_history_unsettled',
        );
      const priorUndo = saved.undoReceipts?.find(
        (receipt) => receipt.requestId === requestId,
      );
      if (priorUndo) {
        if (priorUndo.promptId !== promptId)
          return error(res, 409, 'hosted_file_rewind_conflict');
        return res.status(priorUndo.conflict ? 409 : 200).json(priorUndo);
      }
      const pending = { ...saved, pendingUndo: { requestId, promptId } };
      try {
        await assertHostedFileHistoryCapacity(session.managed, pending);
      } catch (cause) {
        if (!(cause instanceof HostedFileHistoryRefusedError)) throw cause;
        return error(res, 409, 'hosted_file_history_capacity_exceeded');
      }
      const broker =
        session.mcp?.broker ??
        session.hooks?.broker ??
        new HostedWorkspaceBroker(
          brokerOptions,
          session.managed.authority.sessionHeader.sessionKey,
          requestId,
        );
      try {
        await broker.warm();
        if (session.mcp) await session.mcp.acquireOwner();
        else if (session.hooks) await session.hooks.acquire();
        else await broker.acquire();
      } catch (cause) {
        if (isRetryableWorkspaceAcquisition(cause))
          return error(res, 409, cause.code);
        if (
          cause instanceof HostedWorkspaceBrokerRejection &&
          cause.status === 409 &&
          cause.code === 'runtime_session_not_acquirable'
        )
          return error(res, 409, 'runtime_session_not_acquirable');
        throw cause;
      }
      try {
        await broker.fileHistory({
          kind: 'raw-file-history',
          action: 'bind',
          state: saved.state,
        });
      } catch (cause) {
        if (!isHostedFileHistoryRefusal(cause)) throw cause;
        if (!session.hooks && !session.mcp) await broker.release();
        return error(res, 409, 'hosted_file_history_refused');
      }
      await commitHostedFileHistory(session.managed, pending);
      const result = await broker.fileHistory({
        kind: 'raw-file-history',
        action: 'rewind',
        promptId,
      });
      // The rewind already changed the files: a restored instruction file
      // makes the cached context stale (#13564).
      // 巻き戻しは既にファイルを変更した: 指示ファイルが復元されると、キャッシュしたコンテキストが古くなる（#13564）。
      // 【補足】そのため workspaceContext を消して、次回に再取得させる。
      if (touchesWorkspaceContext(result.filesChanged))
        session.workspaceContext = undefined;
      if (result.filesFailed.length)
        throw new Error('Hosted file undo only partially completed.');
      const undo = {
        requestId,
        promptId,
        filesChanged: result.filesChanged,
        conflict: result.conflict,
      };
      await commitHostedFileHistory(session.managed, {
        schemaVersion: 1,
        state: result.state,
        pendingTurn: null,
        pendingUndo: { requestId, promptId },
        undoReceipts: [...(saved.undoReceipts ?? []), undo],
      });
      if (!session.hooks && !session.mcp) await broker.release();
      await commitHostedFileHistory(session.managed, {
        schemaVersion: 1,
        state: result.state,
        pendingTurn: null,
        pendingUndo: null,
        undoReceipts: [...(saved.undoReceipts ?? []), undo],
      });
      return res.status(result.conflict ? 409 : 200).json(undo);
    })()
      .catch((cause: unknown) => {
        session.blocked = true;
        writeStderrLineSafe(
          `qwen serve: Hosted file undo requires recovery: ${sanitizeDaemonLogLine(String(cause))}`,
        );
        error(
          res,
          503,
          'hosted_file_history_recovery_required',
          hostedTurnBusyReason(session),
        );
      })
      .finally(() => {
        session.active = undefined;
        noteSessionActivity(session);
      });
  });
  // 【補足】セッションタイトルの変更。managedRenameRevision が無ければ通常の system レコード（custom_title）として
  // ジャーナルへ書く。ある場合は 1〜(2^63-1) の数字文字列（Java の long の範囲）で、ドメインレコード
  // （renameSession）として楽観的にコミットし、より新しいリビジョンに追い越されていれば 409 を返す。
  // BigInt は任意精度整数で、`9223372036854775807n` の `n` は BigInt リテラルの接尾辞。
  app.post('/session/:id/title', (req, res) => {
    const session = identity(req, sessions);
    if (!session) return error(res, 404, 'hosted_session_not_found');
    const title = object(req.body)?.['title'];
    if (typeof title !== 'string' || !title.trim() || title.length > 256)
      return error(res, 400, 'invalid_session_title');
    const revision = object(req.body)?.['managedRenameRevision'];
    if (
      revision !== undefined &&
      (typeof revision !== 'string' ||
        !/^[1-9][0-9]{0,18}$/u.test(revision) ||
        BigInt(revision) > 9223372036854775807n)
    ) {
      error(res, 400, 'invalid_session_title_revision');
      return;
    }
    const write =
      revision === undefined
        ? session.managed.sink.write(
            record(session, req.params['id']!, 'system', null, {
              subtype: 'custom_title',
              systemPayload: { customTitle: title, titleSource: 'manual' },
            }),
          )
        : session.managed.authority.commitDomainRecord(
            {
              operation: 'renameSession',
              commandId: `hosted-title:${revision}`,
              sessionKey: session.managed.authority.sessionHeader.sessionKey,
              contentDigest: createHash('sha256').update(title).digest('hex'),
            },
            {
              domain: 'session_metadata',
              content: {
                title,
                titleSource: 'manual',
                managedRenameRevision: revision,
              },
            },
            { class: 'trusted_entry' },
          );
    void write.then(
      () =>
        res.json({
          sessionId: req.params['id'],
          persisted: true,
          ...(revision === undefined
            ? {}
            : { managedRenameRevision: revision }),
        }),
      (failure: unknown) =>
        error(
          res,
          failure instanceof ManagedSessionTitleSupersededError ||
            failure instanceof ManagedSessionConflictError
            ? 409
            : 503,
          failure instanceof ManagedSessionTitleSupersededError ||
            failure instanceof ManagedSessionConflictError
            ? 'session_mutation_superseded'
            : 'managed_session_title_failed',
        ),
    );
  });
}

// 【補足】POST /session/:id/detach（切り離し: 後で再ロード可能）と DELETE /session/:id（削除: 終端）を登録する。
// 両者は内部の close() を共有し、req.method === 'DELETE' かどうかで「終端か」を切り替える。
// dropSuspension は ./session-suspension.ts が提供する、休止管理からセッションを外す関数。
export function registerHostedCloseRoutes({
  app,
  sessions,
  brokerOptions,
  releaseOrphanedConfigOwners,
  releaseLeaseNow,
  dropSuspension,
}: {
  app: Application;
  sessions: Map<string, HostedSession>;
  brokerOptions: HostedWorkspaceBrokerOptions | undefined;
  releaseOrphanedConfigOwners: HostedRuntimeOwnership['releaseOrphanedConfigOwners'];
  releaseLeaseNow: HostedRuntimeOwnership['releaseLeaseNow'];
  dropSuspension: HostedSessionSuspension['dropSuspension'];
}): void {
  // 【補足】close の処理手順（v1 プロトコルの場合）:
  //   1. authority を検証し、本人確認（DELETE または authority 付きならクライアント ID 省略可）。
  //   2. 圧縮中・ライフサイクル必須プロファイル・ターン実行中なら 409。mcpBusy/mcpClosing を立てて占有。
  //   3. ライフサイクル権限の認可、または通常の認可を得る。
  //   4. 進行中のメッセージ操作を待ち、DELETE なら SessionEnd/SessionDelete フックを実行。
  //   5. 保持中 Runtime を drain（detach では reload-stable owner を残す）→ Hooks close → 孤立 owner の解放（DELETE のみ）
  //      → wake ポンプ停止 → リース返却 → モニターループ停止 → 後始末負債の drain → publisher close → MCP close
  //      → クライアントファイル登録の破棄 → 保留中の通知入力のキャンセル決着。
  //   6. ジャーナル（managed）を close して 204。writer が封印（seal）されていれば、セッションを登録から外す。
  const close = async (
    req: Request,
    res: Response,
    allowMissingClientId = false,
  ): Promise<void> => {
    let authority: ManagedSessionLifecycleAuthority | undefined;
    try {
      authority = lifecycleAuthority(object(req.body)?.['authority']);
    } catch {
      return error(res, 400, 'invalid_hosted_lifecycle_authority');
    }
    const session = identity(
      req,
      sessions,
      allowMissingClientId || authority !== undefined,
    );
    if (!session) return error(res, 404, 'hosted_session_not_found');
    if (compressionBusy(session))
      return error(res, 409, 'session_context_busy');
    if (
      session.mcp &&
      isHostedWorkspacePublicShellProfile(session.toolProfile) &&
      session.lifecycleProtocolVersion !== 2
    )
      return error(res, 409, 'hosted_lifecycle_required');
    if (
      session.active ||
      session.mcpBusy ||
      session.mcpRecovering ||
      session.hooksBusy
    )
      return error(res, 409, 'hosted_turn_active');
    session.mcpBusy = true;
    session.mcpClosing = true;
    // The deregistration is keyed on the writer seal, not the close call:
    // once close() settled, or its seal landed before a rejection (R11-3),
    // the journal is durably closed and the entry is dead weight. A
    // rejection whose seal never ran — a pre-seal failure (R13-1) or a
    // pre-close hook/admission refusal — left the writer open, so the
    // Session stays for a retry.
    // 登録解除のキーは close 呼び出しではなく writer の封印（seal）である: close() が決着したか、拒否の前に封印が
    // 済んでいれば（R11-3）、ジャーナルは永続的に閉じており、エントリは無用の重りになる。封印が実行されなかった
    // 拒否 — 封印前の失敗（R13-1）や close 前のフック/受付の拒否 — は writer を開いたままにするので、
    // Session は再試行のために残る。
    let closeSettled = false;
    try {
      if (session.lifecycle || authority) {
        if (req.method === 'DELETE')
          return error(res, 409, 'hosted_lifecycle_operation_active');
        if (
          !authority ||
          (session.lifecycle &&
            authority.operationId !== session.lifecycle.operationId)
        )
          return error(res, 409, 'hosted_lifecycle_operation_conflict');
        const previousAuthority = session.lifecycle;
        session.stores!.setLifecycleAuthority(authority);
        try {
          await session.stores!.authorizeLifecycle();
        } catch (cause) {
          session.stores!.setLifecycleAuthority(previousAuthority);
          throw cause;
        }
        session.lifecycle = authority;
      } else if (req.method === 'POST') {
        try {
          await session.stores!.authorizeOrdinary();
        } catch (cause) {
          return ordinaryAuthorizationError(res, cause);
        }
      }
      // A message operation admitted before the close began lands before
      // the pending inputs are cancelled below; a later one is refused.
      // close 開始前に受け付けられたメッセージ操作は、下で保留中の入力がキャンセルされる前に着地する。
      // それより後のものは拒否される。
      await Promise.all(session.messageOperations ?? []);
      if (req.method === 'DELETE' && session.hooks) {
        session.hooksBusy = true;
        try {
          await session.hooks.drain();
          await runHostedLifecycleHook(
            session,
            HookEventName.SessionEnd,
            `session-end:${req.params['id']}`,
            { reason: 'other' },
            'legacy-close',
          );
          await runHostedLifecycleHook(
            session,
            HookEventName.SessionDelete,
            `session-delete:${req.params['id']}`,
            { deleted_session_id: req.params['id'] },
            'legacy-close',
          );
        } finally {
          session.hooksBusy = false;
        }
      }
      if (session.lifecycleProtocolVersion !== 2) {
        // #13856: drain every Runtime a turn left held, ahead of the owner
        // close that asks for the mount back (R14-2) as well as the loop
        // stops and the publisher close. The drain's stops land their
        // finalize through the still-open publisher — the maintenance
        // answer rides the completion that carries the finalize — so the
        // records project the requested stop before anything else settles
        // them. A drain that cannot prove a stop fails the close honestly
        // below: the Session stays reopenable and nothing claims settled.
        // #13856: ターンが保持したまま残したすべての Runtime を、マウントの返却を求める owner の close（R14-2）、
        // およびループの停止と publisher の close より前に drain する。drain による停止は、まだ開いている publisher を
        // 通じて finalize を届ける — メンテナンスの応答は finalize を運ぶ完了通知に乗る — ので、他の何かが決着させる前に
        // 記録が「要求された停止」を反映する。停止を証明できない drain は下で正直に close を失敗させる:
        // Session は再オープン可能なまま残り、何も決着済みとは主張しない。
        let heldDrainFailed: unknown = null;
        // A drain the restarted Broker declared unprovable (503 below) is
        // tolerated so the close is not wedged, but it is not a proven stop
        // either — the loops below must still settle runtime_lost.
        // 再起動した Broker が証明不能と宣言した drain（下の 503）は close が固まらないよう許容するが、証明された
        // 停止でもない — 下のループは依然として runtime_lost で決着させなければならない。
        let heldDrainUnproven = false;
        const reloadStableOwners = sessionReloadStableOwnerIds(session);
        if (brokerOptions) {
          for (const heldTurn of [...session.heldRuntimeTurns]) {
            // Same invariant as the v2 drain, and it predates it: the restore
            // seeds reload-stable owners from the Broker's hold rows, and a
            // detach must not tombstone an id the next load recomputes
            // (R13-1/R14-1/R28-1). A DELETE is terminal and may release.
            // v2 の drain と同じ不変条件で、こちらの方が古い: リストアは Broker のホールド行から reload-stable owner を埋めるので、
            // detach は次のロードが再計算する ID を墓標化してはならない（R13-1/R14-1/R28-1）。DELETE は終端なので解放してよい。
            if (
              req.method !== 'DELETE' &&
              reloadStableOwners.has(hostedRuntimeSessionId(heldTurn))
            ) {
              // Unproven, not failed: a detach declines to certify the stop,
              // it must not turn the park into a close failure at the rethrow
              // below.
              // 失敗ではなく未証明: detach は停止を認定しないだけであり、下の再送出で停止（park）を close の失敗に
              // 変えてはならない。
              heldDrainUnproven = true;
              writeStderrLineSafe(
                `qwen serve: Hosted Harness detach keeps reload-stable owner ${hostedRuntimeSessionId(heldTurn)} running: release deferred, obligation still owed (#16579).`,
              );
              continue;
            }
            try {
              await new HostedWorkspaceBroker(
                brokerOptions,
                session.managed.authority.sessionHeader.sessionKey,
                hostedRuntimeSessionId(heldTurn),
              ).release({ drain: true });
              session.heldRuntimeTurns.delete(heldTurn);
            } catch (cause) {
              // A "not found" answer means nothing remains to stop: the Runtime
              // is already gone, so the turn owes nothing and the close may
              // proceed — the same tolerance the sibling owner-release carries
              // (#13856 R1-1). Every other refusal is unproven and parks
              // honestly below.
              // 「not found」の応答は止めるものが何も残っていないことを意味する: Runtime は既に無いので、ターンは何も負わず
              // close は進んでよい — 兄弟の owner 解放が持つのと同じ許容（#13856 R1-1）。それ以外の拒否はすべて未証明で、
              // 下で正直に停止（park）する。
              if (
                cause instanceof HostedWorkspaceBrokerRejection &&
                cause.status === 404 &&
                cause.code === 'runtime_session_not_found'
              ) {
                session.heldRuntimeTurns.delete(heldTurn);
                continue;
              }
              // A Broker that restarted beside the Harness no longer holds
              // the Session in memory and cannot prove its release: it
              // answers the declared-retryable 503
              // runtime_reconciliation_required, and the Workspace-level
              // cascade owns the Runtime from there. Tolerate the answer so
              // the close still retires the Session — otherwise every retry
              // re-seeds the same id and the Session can never close — while
              // the unproven drain keeps the loops off a stop_requested
              // settle (#13986 R2-1).
              // Harness の横で再起動した Broker は、もはや Session をメモリに持たず、その解放を証明できない: 再試行可能と
              // 宣言された 503 runtime_reconciliation_required を返し、以後はワークスペース単位のカスケードが Runtime を所有する。
              // この応答を許容して close が Session を退役させられるようにする — さもないと再試行のたびに同じ ID が埋め直され
              // Session は決して閉じられない — 一方で、未証明の drain によりループが stop_requested で決着しないようにする（#13986 R2-1）。
              if (
                cause instanceof HostedWorkspaceBrokerRejection &&
                cause.status === 503 &&
                cause.code === 'runtime_reconciliation_required'
              ) {
                session.heldRuntimeTurns.delete(heldTurn);
                heldDrainUnproven = true;
                writeStderrLineSafe(
                  `qwen serve: Hosted Harness drain of held Runtime ${heldTurn} deferred to the Workspace cascade: ${String(cause)}`,
                );
                continue;
              }
              heldDrainFailed ??= cause;
              writeStderrLineSafe(
                `qwen serve: Hosted Harness drain of held Runtime ${heldTurn} failed: ${String(cause)}`,
              );
            }
          }
        }
        // A DELETE is terminal; a detach keeps the Session reloadable, so the
        // deterministic config-scoped Hook owner must stay re-acquirable
        // (R13-1) instead of being tombstoned under the id a reload recomputes.
        // The held-Runtime drain above ran first so a turn's background run no
        // longer fences the non-terminal mount handback (R14-2).
        // DELETE は終端。detach は Session を再ロード可能に保つので、決定的な設定スコープの Hook owner は
        // 再ロードが再計算する ID の下で墓標化されず、再取得可能なままでなければならない（R13-1）。
        // 上の保持中 Runtime の drain を先に実行したので、ターンのバックグラウンド実行はもはや終端でない
        // マウント返却をフェンスしない（R14-2）。
        await session.hooks?.close({ terminal: req.method === 'DELETE' });
        if (req.method === 'DELETE')
          heldDrainUnproven =
            (await releaseOrphanedConfigOwners(session)) || heldDrainUnproven;
        // Deferred until the close is known terminal: a Hook fence refusal
        // above keeps the Session attached and retryable, and its wake pump
        // with it. wakeBusy() holds mcpClosing for the whole drain, so no
        // wake turn can start meanwhile; pending notifications settle below.
        // close が終端だと分かるまで先送りする: 上の Hook フェンスの拒否は Session を接続したまま再試行可能に保ち、
        // その wake ポンプも同様に保つ。wakeBusy() は drain の間ずっと mcpClosing を保持するので、その間に wake ターンが
        // 始まることはない。保留中の通知は下で決着する。
        session.monitorWake?.close();
        // A lease a recovery load acquired must go back with the Session, or
        // the Workspace stays pinned after every later route is gone. The
        // release retires a settled Turn's owed file-history marker first,
        // ahead of the unguarded loop stop below so that a throw there
        // cannot strand the retirement.
        // リカバリーロードが取得したリースは Session とともに返さなければならない。さもないと、後続のルートが
        // すべて無くなった後もワークスペースが固定されたままになる。この解放は、決着済みターンの未返済ファイル履歴
        // マーカーを先に退役させる。下の保護されていないループ停止より前に行うので、そこで例外が出ても退役が取り残されない。
        heldDrainUnproven =
          (await releaseLeaseNow(session, req.method === 'DELETE')) ||
          heldDrainUnproven;
        // A registered observation loop outlives its turn: only the Session
        // close ends it. Stop every live loop here, ahead of the publisher
        // close and the log close, so its settle write can still reach the
        // journal. A Session whose own settlement already failed (blocked)
        // never proved to the Runtime that anything stopped: claiming
        // `stop_requested` there would display an unconfirmed task as
        // settled, so the record parks on the runtime_lost line instead —
        // the loop ends, and the record keeps an honest rebuild path. A
        // failed held-Runtime drain is the same unproven shape.
        // 登録された観測ループはそのターンより長生きする: それを終わらせるのは Session の close だけ。publisher の close と
        // ログの close より前に、ここで生きているループをすべて止め、その決着の書き込みがまだジャーナルに届くようにする。
        // 自身の決着が既に失敗した Session（blocked）は、何かが止まったことを Runtime に証明していない: そこで
        // `stop_requested` を主張すると未確認のタスクを決着済みと表示してしまうので、記録は代わりに runtime_lost の線で
        // 停止する — ループは終わり、記録は正直な再構築経路を保つ。保持中 Runtime の drain の失敗も同じ未証明の形である。
        const stopSettle =
          session.blocked || heldDrainFailed !== null || heldDrainUnproven
            ? 'runtime_lost'
            : 'stop_requested';
        for (const loop of session.shell?.monitorLoops?.values() ?? [])
          await loop.stop(stopSettle);
        for (const loop of session.backgroundLane?.monitorLoops?.values() ?? [])
          await loop.stop(stopSettle);
        if (heldDrainFailed !== null) throw heldDrainFailed;
        // Nonterminal owners keep their durable debt for replacement recovery.
        // Every terminal owner must complete the actual drain before closing.
        // 終端でない owner は、置き換え後のリカバリーのために永続的な負債を保つ。
        // 終端の owner はすべて、close する前に実際の drain を完了しなければならない。
        if (brokerOptions)
          await retryHostedCleanup(session, brokerOptions, true);
        else if (hasHostedCleanupDebt(session.managed))
          throw new Error('Runtime cleanup remains owed after drain.');
        // The drains above stopped the Session's background Shells and
        // watches, and their exits settled through this publisher; it
        // closes last.
        // 上の drain がセッションのバックグラウンド Shell と監視を止め、その終了はこの publisher を通じて決着した。
        // publisher は最後に閉じる。
        await session.shell?.publisher?.close();
        await session.backgroundLane?.publisher?.close();
        const mcpLease = session.runtimeLeaseHeld;
        // Only a DELETE is terminal; a detach keeps the owner re-acquirable
        // across the reload (R14-1), matching the Hook close above.
        // 終端なのは DELETE だけ。detach は再ロードをまたいで owner を再取得可能に保つ（R14-1）。上の Hook の close と同じ。
        await session.mcp?.close({ terminal: req.method === 'DELETE' });
        // The client files registration is ephemeral harness-local state; a
        // detach loses it across the reload, so the browser re-registers.
        // クライアントファイルの登録は一時的な harness ローカルの状態である。detach では再ロードをまたいで失われるので、
        // ブラウザが再登録する。
        await session.clientFiles?.close();
        session.clientFiles = undefined;
        if (
          session.mcp &&
          mcpLease !== undefined &&
          mcpLease.runtimeSessionId !==
            hostedRuntimeSessionId(mcpLease.promptId) &&
          session.runtimeLeaseHeld === mcpLease
        )
          session.runtimeLeaseHeld = undefined;
        // No monitor, channel or automation notification may park the
        // Session: every pending one settles cancelled here, model-free,
        // before the log closes; a run whose input settled that way ends
        // cancelled with an execution proven not to have started.
        // モニター、チャネル、オートメーションのどの通知も Session を停止（park）させてはならない: 保留中のものはすべて
        // ここで、モデルを使わずに、ログが閉じる前にキャンセルとして決着する。そのように入力が決着した実行は、
        // 開始していないことが証明された実行として、キャンセルで終わる。
        if (
          session.monitors ||
          session.childAgents ||
          session.automations ||
          session.channels
        ) {
          await settlePendingMonitorInputs({
            authority: session.managed.authority,
            sink: session.managed.sink,
            sessionId: req.params['id'],
            cwd: session.cwd,
            sources: [
              ...(session.monitors ? ['monitor'] : []),
              // #13803: child notifications of either child Session kind.
              // #13803: どちらの種類の子 Session からの子通知も対象。
              ...(session.childAgents ? [...CHILD_NOTIFICATION_SOURCES] : []),
              ...(session.messages ? [SESSION_MESSAGE_INPUT_SOURCE] : []),
              ...(session.automations ? [AUTOMATION_INPUT_SOURCE] : []),
              ...(session.channels ? [CHANNEL_INPUT_SOURCE] : []),
              LOOP_INPUT_SOURCE,
              PR_EVENT_INPUT_SOURCE,
            ],
          });
          // A refused settle revision never blocks the close: the next open
          // reconciles it again from the same committed facts.
          // 拒否された決着リビジョンが close を妨げることはない: 次のオープンが同じコミット済みの事実から再び調整する。
          await session.automations
            ?.reconcileRuns()
            .catch((cause: unknown) =>
              writeStderrLineSafe(
                `qwen serve: Hosted automation runs of session ${req.params['id']} could not be settled on close: ${String(cause)}`,
              ),
            );
        }
      }
      await session.managed.close(
        session.lifecycle ? { releaseActivation: false } : undefined,
      );
      closeSettled = true;
      res.sendStatus(204);
    } catch (cause) {
      writeStderrLineSafe(
        `qwen serve: Hosted Session ${req.params['id']} close failed: ${String(cause)}`,
      );
      // A Hook Session that owns its Runtime owner and still holds unfinished
      // work keeps the Session attached; name that rather than reporting a
      // generic close failure. A Hook Session sharing the MCP owner is released
      // by that session instead and still reports the generic code.
      // 自分の Runtime owner を所有し、未完了の作業を保持している Hook Session は Session を接続したままにする。
      // 汎用の close 失敗として報告するのではなく、それを名指しする。MCP の owner を共有する Hook Session は、
      // 代わりにその MCP セッションによって解放され、汎用コードを報告する。
      if (cause instanceof HostedHookRecoveryRequiredError)
        error(res, 503, 'hosted_hook_recovery_required');
      else error(res, 503, 'managed_session_close_failed');
    } finally {
      // Deregister only once the writer is durably closed: close() settled,
      // or it rejected after the seal landed (R11-3) — every later journal
      // write fails, so the entry is dead weight. A rejection whose seal
      // never ran (a pre-seal failure, R13-1) or before close() ran (a hook
      // or admission refusal) left the writer open, so the Session stays
      // usable for a retry.
      // writer が永続的に閉じてから初めて登録を解除する: close() が決着したか、封印の後で拒否した（R11-3）場合 —
      // 以後のジャーナル書き込みはすべて失敗するので、エントリは無用の重りになる。封印が実行されなかった拒否
      // （封印前の失敗、R13-1）や close() 実行前の拒否（フックや受付の拒否）は writer を開いたままにするので、
      // Session は再試行に使えるまま残る。
      // 【補足】登録解除時には SSE ストリーム（session.streams）もすべて終了させる。
      if (closeSettled || session.managed.authority.writerSealed) {
        for (const stop of session.streams) stop();
        sessions.delete(req.params['id']);
        dropSuspension(req.params['id']);
      }
      session.mcpClosing = !!session.lifecycle;
      session.mcpBusy = false;
    }
  };

  // 【補足】detach はクライアント ID 必須（ただし authority 付きなら省略可）、DELETE は常に省略可（allowMissingClientId=true）。
  // `void close(...)` は Promise を待たずに投げっぱなしにする書き方（エラー応答は close 内部で返す）。
  app.post('/session/:id/detach', (req, res) => {
    void close(req, res);
  });
  app.delete('/session/:id', (req, res) => {
    void close(req, res, true);
  });
}
