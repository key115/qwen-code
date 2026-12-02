/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-harness でアイドル状態のセッションを「停止（suspension）」して
// メモリ上の常駐（resident）から外す処理と、ドレイン時のアイドル所有権解放（releaseIdleOwner）を実装する。
// 汎用の状態機械（gate: 'open' | 'closing' | 'blocked'、タイマー、リトライ）は
// ../hosted-session-suspension.ts にあり、ここではそれに渡す「適格性判定（eligibility）」
// 「同期的な closing マーク」「後始末（teardown）の各手順」を HostedSession 向けに供給する。
// 主な呼び出し元: ../hosted-harness-session.ts の registerHostedHarnessSessionRoutes() が
// createHostedSessionSuspension() を呼び、戻り値（armFor / noteActivity / dropSuspension /
// releaseIdleOwner / suspensions）を session-open.ts などのルートへ配る。
// 設計文書: docs/design/2026-11-16-managed-stateless-harness.md（§4.x の参照はこの文書の節番号）。
import { randomUUID } from 'node:crypto';
import type { HostedHarnessReleaseReceipt } from '@qwen-code/qwen-code-core/managed-runtime/hosted-harness-release.js';
import type { ManagedSessionWakeStamp } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-storage.js';
import {
  sanitizeDaemonLogLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';
import {
  type HostedActionParkRefusal,
  hostedActionParkRegistration,
  type HostedActionParkRegistration,
  hostedApprovalResumeShapeRefusal,
  hostedCommandStepResumeShapeRefusal,
} from '../hosted-action-parking.js';
import { findHostedApprovalContinuation } from '../hosted-approval-continuation.js';
import {
  detachBackgroundPublishers,
  resolveBackgroundRuntimeSessions,
} from '../hosted-background-delivery-recovery.js';
import type { HostedHarnessInstance } from '../hosted-harness-instance.js';
import { wakeHasPriorAttempt } from '../hosted-monitor-wake.js';
import {
  armIdleSuspension,
  beginSuspensionClose,
  createSuspension,
  disarmIdleSuspension,
  HOSTED_IDLE_SUSPEND_MS,
  recordSuspensionActivity,
  runSuspensionAttempt,
  type SessionSuspension,
  suspensionReconcileMs,
} from '../hosted-session-suspension.js';
import { hostedApprovalAsks } from '../hosted-tool-approval.js';
import {
  backgroundSuspensionCertificate,
  hasHostedCleanupDebt,
  hasHostedCleanupDebtExcluding,
} from '../hosted-turn-cleanup.js';
import { pendingSessionInputs } from '../hosted-wake-intake.js';
import {
  HostedWorkspaceBroker,
  hostedRuntimeSessionId,
  type HostedWorkspaceBrokerOptions,
} from '../hosted-workspace-broker.js';
import { isHostedWorkspacePublicShellProfile } from '../hosted-workspace-profiles.js';
import { compressionBusy } from './lifecycle-routes.js';
import {
  type HostedRuntimeOwnership,
  releaseIsSatisfied,
  retryHostedCleanup,
  sessionReloadStableOwnerIds,
} from './runtime-ownership.js';
import type {
  HostedHarnessSessionOptions,
  HostedSession,
  HostedSessionOpenings,
  HostedSuspensionStats,
} from './session-state.js';
import { hostedOriginalPromptText } from './turn.js';
import {
  isResumableWakeSource,
  isWakeInputSource,
  isWakeOwnedInput,
  pickWakeInputs,
  unsettledInputs,
  wakeDispatchOwnsInput,
} from './wake-recovery.js';

// 【補足】セッションが保持している「後始末が必要なリソース」の数を数える。
// フック・MCP・未解放ゲート・出力公開者（publisher）・保持中 Runtime・リース・モニターループ・
// 未完了の子実行/モニター実行（child_run / monitor_run）を合計する。フック・MCP・ゲート・publisher・
// リースは有無で 0/1、保持中 Runtime・モニターループ・未完了の実行は件数で数える。
// `Number(Boolean(x))` は「x があれば 1、無ければ 0」に変換する慣用句。
// 呼び出し元: releaseIdleOwner()（0 でなければ解放しない）と ../hosted-harness-session.ts の
// インスタンス負荷報告（heldResources の合計）。
export const heldResources = (session: HostedSession): number =>
  Number(Boolean(session.hooks)) +
  Number(Boolean(session.mcp)) +
  Number(Boolean(session.automations?.hasPendingGateReleases)) +
  Number(Boolean(session.shell?.publisher)) +
  Number(Boolean(session.backgroundLane?.publisher)) +
  session.heldRuntimeTurns.size +
  Number(Boolean(session.runtimeLeaseHeld)) +
  [...(session.shell?.monitorLoops?.values() ?? [])].length +
  [...(session.backgroundLane?.monitorLoops?.values() ?? [])].length +
  ['child_run', 'monitor_run'].reduce(
    (sum, domain) =>
      sum +
      session.managed.authority
        .extensionRecordsInDomain(domain as 'child_run' | 'monitor_run')
        .filter(
          (entry) =>
            !['settled', 'failed', 'cancelled'].includes(entry.run.state),
        ).length,
    0,
  );

// 【補足】createHostedSessionSuspension() の戻り値の型。`ReturnType<typeof f>` で関数の戻り値型を
// 推論から取り出しており、別途インターフェースを書かずに済ませている（Java には無い書き方）。
export type HostedSessionSuspension = ReturnType<
  typeof createHostedSessionSuspension
>;

// 【補足】アイドル停止の仕組み一式を生成するファクトリ。引数はオブジェクトの分割代入
// （destructuring）で受け取る（Java の名前付き引数の代わりのような書き方）。
//   - sessions / openings / released: ../hosted-harness-session.ts が持つ共有状態
//   - instance: プール管理インスタンス（ドレイン判定 accepting などに使う。単独運用なら undefined）
//   - options: 停止間隔・リトライ設定、brokerOptions: Runtime を管理する Broker への接続情報
//   - suspensionStats: 統計カウンタ（ここで加算する）
//   - releaseLeaseNow: runtime-ownership.ts が提供する Runtime リースの即時解放関数
// 戻り値: suspensions（ゲートのレジストリ）、releaseIdleOwner、dropSuspension、armFor、noteActivity。
// クラスではなくクロージャ（内部関数が外側の変数を捕捉する）で状態を隠蔽している。
export function createHostedSessionSuspension({
  sessions,
  openings,
  released,
  instance,
  options,
  brokerOptions,
  suspensionStats,
  releaseLeaseNow,
}: {
  sessions: Map<string, HostedSession>;
  openings: HostedSessionOpenings;
  released: Map<
    string,
    { clientId: string; receipt: HostedHarnessReleaseReceipt }
  >;
  instance: HostedHarnessInstance | undefined;
  options: HostedHarnessSessionOptions | undefined;
  brokerOptions: HostedWorkspaceBrokerOptions | undefined;
  suspensionStats: HostedSuspensionStats;
  releaseLeaseNow: HostedRuntimeOwnership['releaseLeaseNow'];
}) {
  // Idle-suspension gates, keyed by Session id beside the residents: an
  // uncertain teardown keeps refusing loads after its resident is gone,
  // so the gate cannot live on the resident object alone.
  //
  // 日本語
  // アイドル停止のゲート。常駐セッションとは別に Session ID をキーとして保持する。
  // 後始末の結果が不確定な場合、常駐セッションが消えた後もゲートはロードを拒否し続けるため、
  // ゲートを常駐オブジェクトだけに持たせることはできない。
  const suspensions = new Map<string, SessionSuspension>();
  // The idle period is a candidate constant, not a configuration: only a
  // shorter test value is accepted, so the variable can never disable
  // suspension (like the load reply fault injection in session-open.ts).
  //
  // 日本語
  // アイドル期間は設定値ではなく定数の候補である。テスト用に「より短い」値だけを受け付けるので、
  // この変数で停止機能を無効化することは決してできない（session-open.ts のロード応答の障害注入と同様）。
  // 【補足】優先順位: 環境変数 QWEN_E2E_IDLE_SUSPEND_MS → options.idleSuspendMs →
  // 既定値 HOSTED_IDLE_SUSPEND_MS（10 分）。いずれも 0 より大きく既定値未満のときだけ採用する。
  // `(() => { ... })()` は即時実行関数（IIFE）で、複数分岐の結果を const に代入するために使う。
  const idleSuspendMs = (() => {
    const testValue = Number(process.env['QWEN_E2E_IDLE_SUSPEND_MS']);
    if (
      Number.isFinite(testValue) &&
      testValue > 0 &&
      testValue < HOSTED_IDLE_SUSPEND_MS
    )
      return testValue;
    const optionValue = options?.idleSuspendMs;
    return optionValue !== undefined &&
      optionValue > 0 &&
      optionValue < HOSTED_IDLE_SUSPEND_MS
      ? optionValue
      : HOSTED_IDLE_SUSPEND_MS;
  })();

  // 【補足】停止（park）拒否理由を統計に数えた登録（registration）を記録する。WeakSet は
  // キーへの弱参照を持つ集合で、登録オブジェクトが不要になれば GC で自動的に消える（メモリリーク防止）。
  const countedParkRefusals = new WeakSet<HostedActionParkRegistration>();

  // 【補足】インスタンスがドレイン中（新規受付停止）のとき、アイドルなセッションの所有権を
  // 制御プレーンへ返却（release）し、領収書（receipt）を返す。
  // 呼び出し元: ../hosted-harness-session.ts の所有権解放ルートと、ドレインループ startOwnershipDrain。
  // 戻り値 undefined は「今は解放できない（忙しい・条件外）」を意味し、例外は「結果不確定で調停が必要」。
  // 処理の流れ:
  //   1. 配置情報が無い / インスタンスが無い / まだ受付中なら何もしない
  //   2. 停止ゲートが open 以外（停止処理中など）なら拒否
  //   3. 初回なら、実行中ターン・ブロック・保持リソース・未処理入力などが一切無いことを確認して
  //      ownershipRelease を設定（以後の再呼び出しはこの operationId で同じ処理を再試行する）
  //   4. 未処理入力が無いことを確認 → 所有権を静止（quiesce）→ 解放用のコミット証明を準備 → 解放
  //   5. ストリームやローカルストアを止め、sessions から除去し、receipt を released に記録
  async function releaseIdleOwner(
    sessionId: string,
    session: HostedSession,
    operationId: string,
  ): Promise<HostedHarnessReleaseReceipt | undefined> {
    if (!session.placement || !instance || instance.accepting) return undefined;
    // Drain and suspension mark in synchronous sections; whichever marks
    // first wins, the other refuses.
    //
    // 日本語
    // ドレインと停止は、どちらも同期区間でマークを付ける。先にマークした方が勝ち、もう一方は拒否する。
    // 【補足】JS はシングルスレッドのイベントループなので、await を挟まない同期区間は
    // 他の処理に割り込まれない。これがロックの代わりになっている。
    const gated = suspensions.get(sessionId);
    if (gated && gated.gate !== 'open') return undefined;
    if (!session.ownershipRelease) {
      if (
        instance.inFlightMutations ||
        openings.inFlight.size ||
        openings.reconciliations ||
        session.active ||
        session.recoveredTurn ||
        session.blocked ||
        session.lifecycle ||
        session.mcpBusy ||
        session.hooksBusy ||
        session.mcpRecovering ||
        compressionBusy(session) ||
        heldResources(session) ||
        session.fileHistoryOwed ||
        hasHostedCleanupDebt(session.managed) ||
        session.childConsumption.size ||
        session.messageOperations?.size ||
        unsettledInputs(session).size
      )
        return undefined;
      session.ownershipRelease = { operationId };
    }
    const release = session.ownershipRelease;
    try {
      // 【補足】`??=` は「左辺が null/undefined のときだけ代入」。進行中の解放 Promise があれば
      // それを共有し、同じ解放処理を二重に走らせない。
      release.result ??= (async () => {
        if (!release.proof) {
          const projected = await session.managed.sink.project();
          const pending = pendingSessionInputs(
            session.managed.authority.eventsInSequenceRange(
              1,
              session.managed.authority.committedSequence,
            ),
          );
          if (
            pending.some(
              (input) =>
                !isWakeInputSource(input.source) ||
                wakeHasPriorAttempt(projected, input.turnId),
            )
          )
            throw new Error('An attempted input still requires recovery.');
          await session.stores!.quiesceOwnership(session.placement!);
          release.proof = await session.managed.prepareOwnershipRelease();
        }
        return session.stores!.releaseOwnership({
          ...session.placement!,
          operationId: release.operationId,
          commitProof: release.proof,
        });
      })();
      const receipt = await release.result;
      session.monitorWake?.close();
      for (const stop of session.streams) stop();
      await session.stores!.stopLocal();
      // Drop the client-files registration wherever the Session is dropped, so
      // a releasing instance does not leave a live relay client behind.
      //
      // 日本語
      // Session を破棄する箇所では必ずクライアントファイル（client-files）の登録も破棄する。
      // そうしないと、解放中のインスタンスが生きた中継クライアントを残してしまう。
      await session.clientFiles?.close();
      session.clientFiles = undefined;
      // 【補足】冪等な再送に同じ receipt を返せるよう記録する。256 件を超えたら最も古いものを捨てる
      // （Map は挿入順を保つので keys().next() が最古のキー）。`!` は非 null アサーション。
      released.set(sessionId, { clientId: session.clientId, receipt });
      if (released.size > 256) released.delete(released.keys().next().value!);
      sessions.delete(sessionId);
      openings.unresolved.delete(sessionId);
      if (
        gated &&
        suspensions.get(sessionId) === gated &&
        !sessions.has(sessionId)
      )
        dropSuspension(sessionId);
      return receipt;
    } catch (cause) {
      // 【補足】失敗した Promise をキャッシュしたままにしないよう消し、次回の呼び出しで再試行できるようにする。
      // ownershipRelease 自体（operationId と proof）は残すので、再試行は同じ操作として扱われる。
      release.result = undefined;
      writeStderrLineSafe(
        `qwen serve: Hosted ownership release requires reconciliation: ${String(cause)}`,
      );
      throw cause;
    }
  }

  // Idle suspension, phase 1 of the stateless Hosted Harness design
  // (docs/design/2026-11-16-managed-stateless-harness.md). The state
  // machine lives in hosted-session-suspension.ts; this block supplies
  // eligibility, the synchronous mark, and the non-terminal teardown.
  //
  // 日本語
  // アイドル停止。ステートレスな Hosted Harness 設計（docs/design/2026-11-16-managed-stateless-harness.md）の
  // フェーズ 1。状態機械は hosted-session-suspension.ts にあり、このブロックは適格性判定、
  // 同期的なマーク付け、非終端（セッションを削除しない）の後始末を供給する。

  // 【補足】Session ID に対応するゲートを取得し、無ければ新規作成して登録する（get-or-create）。
  const suspensionFor = (sessionId: string): SessionSuspension => {
    let suspension = suspensions.get(sessionId);
    if (!suspension) {
      suspension = createSuspension(Date.now());
      suspensions.set(sessionId, suspension);
    }
    return suspension;
  };

  // Dropping an entry must disarm its timer too: the callback outlives the
  // map entry, and a leaked timer keeps firing for a Session nobody holds.
  //
  // 日本語
  // エントリを破棄するときはタイマーも解除しなければならない。コールバックは Map のエントリより
  // 長生きするため、漏れたタイマーは誰も保持していない Session に対して発火し続けてしまう。
  const dropSuspension = (sessionId: string): void => {
    const entry = suspensions.get(sessionId);
    if (entry) disarmIdleSuspension(entry);
    suspensions.delete(sessionId);
  };

  // 【補足】常駐セッションのアイドルタイマーを（再）設定する。idleSuspendMs 経過すると
  // attemptSuspend() を起動する。session-open.ts でセッションを常駐させた後や、
  // 停止試行が取り消された（reverted）後の rearm から呼ばれる。
  // suspension.rearm に再設定用の関数を保存しておき、noteActivity() からも呼べるようにしている。
  const armFor = (sessionId: string): void => {
    const session = sessions.get(sessionId);
    if (!session) return;
    const suspension = suspensionFor(sessionId);
    session.suspension = suspension;
    const onTimeout = () => {
      // Tie the fire to the entry that armed it. A dropped entry's timer stays
      // armed, and attemptSuspend re-resolves both actors by id: without this
      // guard an orphaned timer suspends the resident a later reload built.
      //
      // 日本語
      // 発火を、それを設定したエントリに結び付ける。破棄されたエントリのタイマーは設定されたまま残り、
      // attemptSuspend は両者（常駐セッションとゲート）を ID で引き直す。このガードが無いと、
      // 孤児になったタイマーが、後の再ロードで作られた別の常駐セッションを停止してしまう。
      if (suspensions.get(sessionId) !== suspension) return;
      // 【補足】`void promise.catch(...)` は「結果を待たない（fire-and-forget）が、未処理の
      // 拒否（unhandled rejection）にはしない」ための書き方。タイマーのコールバックは async にできないため。
      void attemptSuspend(sessionId).catch((cause) => {
        writeStderrLineSafe(
          `qwen serve: Hosted Session ${sessionId} suspension attempt failed: ${sanitizeDaemonLogLine(String(cause))}`,
        );
      });
    };
    suspension.rearm = () =>
      armIdleSuspension(suspension, { idleMs: idleSuspendMs, onTimeout });
    suspension.rearm();
  };

  // 【補足】セッションへのアクセス（ルート呼び出しなど）があったことを記録し、アイドルタイマーを
  // リセットする。ゲートが open 以外（停止処理中など）なら何もしない。
  const noteActivity = (sessionId: string): void => {
    const suspension = suspensions.get(sessionId);
    if (!suspension || suspension.gate !== 'open') return;
    recordSuspensionActivity(suspension, Date.now());
    suspension.rearm?.();
  };

  // 【補足】「アクション停止（action park）」の候補。ツール承認待ちなどで待機中のターンを、
  // 常駐させたままにせず、状態を保存してセッションごと停止できる場合の情報をまとめたもの。
  //   - registration: 待機中アクションの登録情報、promptId: 待機中ターンの ID
  //   - wakeAt: 起床予定時刻（承認期限とターン締め切りの早い方）
  //   - approvalRevision: 承認設定のリビジョン（ライブポーリング時のみ）
  //   - cleanupExempt: このターン以外に後始末の負債が無く、後始末チェックを免除できるか
  // `interface` を関数内に宣言できるのは TS の特徴（型はコンパイル時のみ存在）。
  interface ActionParkCandidate {
    readonly registration: HostedActionParkRegistration;
    readonly promptId: string;
    readonly wakeAt: number;
    readonly approvalRevision?: number;
    readonly cleanupExempt: boolean;
    /** A wake-started Turn: the wake scan, not a Turn row, resumes it. （起床（wake）で開始したターン。ターン行ではなく起床スキャンがこれを再開する。） */
    readonly wakeOwned: boolean;
  }

  // Undefined means no Turn is waiting; a refusal names why a waiting Turn
  // cannot park, in the order the terms are checked.
  //
  // 日本語
  // undefined は待機中のターンが無いことを意味する。拒否（refusal）の場合は、待機中のターンを
  // 停止（park）できない理由を、条件を確認した順に名前（文字列）で返す。
  // 【補足】戻り値は「候補オブジェクト | 拒否理由の文字列 | undefined」のユニオン型。
  // 呼び出し側は `typeof candidate === 'string'` で拒否かどうかを判別する（型ガード）。
  const actionParkCandidate = async (
    session: HostedSession,
  ): Promise<ActionParkCandidate | HostedActionParkRefusal | undefined> => {
    const registration = hostedActionParkRegistration(session.managed);
    if (!registration) return undefined;
    if (registration.refusal) return registration.refusal;
    if (session.active?.promptId !== registration.promptId)
      return 'turn_mismatch';
    if (session.recoveredTurn !== undefined) return 'recovered_turn';
    if (
      session.stores?.supportsActionParking?.() !== true ||
      session.stores?.supportsWakeDispatch?.() !== true
    )
      return 'capability_not_advertised';
    const events = session.managed.authority.eventsInSequenceRange(
      1,
      session.managed.authority.committedSequence,
    );
    const accepted = events.find(
      (event) =>
        event.kind === 'input.accepted' &&
        event.payload['turnId'] === registration.promptId,
    );
    if (!accepted) return 'input_missing';
    // A wake-started Turn parks only where the pump resumes its wait, and
    // only on a control plane that accepts its wake-claiming certificate.
    //
    // 日本語
    // 起床で開始したターンは、ポンプ（wake pump）がその待機を再開できる場合に限り、かつ
    // 起床を要求する証明書（wake-claiming certificate）を受け付けるコントロールプレーン上でのみ停止できる。
    const wakeOwned = isWakeOwnedInput(accepted);
    if (
      wakeOwned &&
      (!isResumableWakeSource(accepted.payload['source']) ||
        session.stores?.supportsWakeActionParking?.() !== true)
    )
      return 'wake_owned';
    // The pump owns wake inputs, so the unsettled set never holds a wake
    // Turn's own: it must hold nothing else. A second wake input still
    // refuses at the gate, which reads every pending input.
    //
    // 日本語
    // 起床入力はポンプが所有するので、未決着の集合に起床ターン自身の入力が入ることはない。
    // したがって（起床ターンの場合）未決着集合は空でなければならない。2 つ目の起床入力があっても、
    // すべての保留入力を読むゲート側で拒否される。
    // 【補足】通常ターンの場合は「未決着入力がちょうど 1 件で、それが待機中ターン自身」であることを要求する。
    const unsettled = unsettledInputs(session);
    if (
      wakeOwned
        ? unsettled.size !== 0
        : unsettled.size !== 1 || !unsettled.has(registration.promptId)
    )
      return 'other_unsettled_input';
    if (
      session.managed.authority.action(registration.options.requestId)
        ?.state !== 'requested'
    )
      return 'action_not_requested';
    const continuation = await findHostedApprovalContinuation(
      session.managed,
      registration.promptId,
    );
    if (!continuation) return 'no_continuation';
    const commandStep = continuation.plan.commandStep;
    const shape = commandStep
      ? hostedCommandStepResumeShapeRefusal(session, brokerOptions)
      : hostedApprovalResumeShapeRefusal(session, brokerOptions);
    if (shape) return shape;
    // A drained MCP owner comes back under a new connection, so its tool
    // names would no longer match the saved batch.
    //
    // 日本語
    // ドレインされた MCP の所有者は新しい接続で戻ってくるため、そのツール名が保存済みのバッチと
    // 一致しなくなる可能性がある。
    if (session.mcp && !session.mcp.parkable()) return 'mcp_not_parkable';
    // The pump resumes only a native wait.
    // ポンプが再開できるのはネイティブな（ツール承認の）待機だけ。
    if (commandStep && wakeOwned) return 'wake_owned';
    if (
      (await hostedOriginalPromptText(
        session.managed,
        registration.promptId,
      )) === undefined
    )
      return 'original_prompt_missing';
    // 【補足】承認をライブポーリングで待っている場合は、現在の承認設定で本当に「確認が必要（asks）」かを
    // 確かめる。設定が変わって自動許可になっているなら停止せず、そのまま進めさせる。
    let approvalRevision: number | undefined;
    if (registration.livePoll) {
      const settings = registration.settings;
      const selection = await session.stores.approvalSelection();
      if (!settings || !selection) return 'approval_selection_unavailable';
      if (
        !hostedApprovalAsks(
          {
            mode: selection.mode,
            timeoutMs: settings.timeoutMs,
            permissionRules: selection.permissionRules,
          },
          registration.options.toolName,
          registration.globProfile,
        )
      )
        return 'approval_mode_allows';
      approvalRevision = selection.revision;
    }
    const deadline = accepted.payload['deadline'];
    return {
      registration,
      promptId: registration.promptId,
      wakeAt:
        typeof deadline === 'number'
          ? Math.min(registration.options.expiresAt, deadline)
          : registration.options.expiresAt,
      approvalRevision,
      cleanupExempt: !(await hasHostedCleanupDebtExcluding(
        session.managed,
        registration.promptId,
      )),
      wakeOwned,
    };
  };

  // Live work only. The persistent owners (hooks, mcp, publishers) are
  // teardown targets the next load re-acquires, not residency pins; the
  // runtime lease is released by teardown step 3. Instance-wide terms are
  // not per-Session eligibility.
  //
  // 日本語
  // 実行中の作業だけを判定する。永続的な所有者（hooks、mcp、publisher）は次のロードで再取得される
  // 後始末対象であって、常駐を固定する理由ではない。Runtime のリースは後始末の手順 3 で解放される。
  // インスタンス全体に関わる条件は、Session ごとの適格性判定には含めない。
  // 【補足】true を返すと「まだ作業中なので停止できない」。引数:
  //   - backgroundCertified: バックグラウンド作業があっても停止してよいと証明済みか（§4.8）
  //   - actionPark: アクション停止の候補（あれば実行中ターンや未決着入力・ストリームを許容する）
  const suspensionLiveWork = (
    session: HostedSession,
    backgroundCertified = false,
    actionPark?: ActionParkCandidate,
  ): boolean =>
    (session.active !== undefined && !actionPark) ||
    session.recoveredTurn !== undefined ||
    session.blocked ||
    session.lifecycle !== undefined ||
    session.mcpBusy === true ||
    session.hooksBusy === true ||
    session.mcpRecovering > 0 ||
    // The durable records, not just the in-flight flags: an operation the
    // dispatch poll gave up on stays pending after the route cleared mcpBusy,
    // and the owner close in teardown step 3 refuses while it does. Without
    // these terms every idle period would spend its retries and hand the
    // Session a blocked gate for a known-pending operation.
    //
    // 日本語
    // 進行中フラグだけでなく、永続レコードも確認する。ディスパッチのポーリングが諦めた操作は、
    // ルートが mcpBusy を解除した後も保留のまま残り、その間は後始末手順 3 の所有者 close が拒否する。
    // これらの条件が無いと、アイドル期間のたびにリトライを使い果たし、保留中と分かっている操作の
    // せいで Session のゲートを blocked にしてしまう。
    (session.mcp?.hasPendingOperations() ?? false) ||
    (session.mcp?.hasUnsettledConfigurations ?? false) ||
    (session.hooks?.hasPendingOperations ?? false) ||
    compressionBusy(session) ||
    session.fileHistoryOwed !== undefined ||
    session.childConsumption.size > 0 ||
    (session.messageOperations?.size ?? 0) > 0 ||
    (!actionPark && unsettledInputs(session).size > 0) ||
    session.automations?.hasPendingGateReleases === true ||
    session.extensionBootstrapPending === true ||
    (session.replyPlanRetries?.size ?? 0) > 0 ||
    session.ownershipRelease !== undefined ||
    // Liveness, not object presence: unregister() drops the client and
    // registration but leaves the object on the Session, so testing the field
    // would make the Session permanently un-suspendable after one panel use.
    //
    // 日本語
    // オブジェクトの有無ではなく生存状態（liveness）を見る。unregister() はクライアントと登録を
    // 破棄するがオブジェクト自体は Session に残すので、フィールドの有無で判定すると、
    // パネルを一度使っただけで Session が永久に停止不能になってしまう。
    session.clientFiles?.active === true ||
    // An open Harness event stream is a reader this teardown would cut. The
    // design's predicate names it beside the Turn's own stream.
    //
    // 日本語
    // 開いている Harness のイベントストリームは、この後始末が切断してしまう読み手である。
    // 設計上の判定条件でも、ターン自身のストリームと並んでこれが挙げられている。
    (!actionPark && session.streams.size > 0) ||
    // The background terms a certified suspension exempts (§4.8).
    // 証明済みの停止（certified suspension）であれば免除されるバックグラウンド関連の条件（§4.8）。
    (!backgroundCertified &&
      ((actionPark?.cleanupExempt
        ? false
        : hasHostedCleanupDebt(session.managed)) ||
        session.heldRuntimeTurns.size > 0 ||
        [
          ...(session.shell?.monitorLoops?.values() ?? []),
          ...(session.backgroundLane?.monitorLoops?.values() ?? []),
        ].some((loop) => loop.live) ||
        ['child_run', 'monitor_run'].some((domain) =>
          session.managed.authority
            .extensionRecordsInDomain(domain as 'child_run' | 'monitor_run')
            .some(
              (entry) =>
                !['settled', 'failed', 'cancelled'].includes(entry.run.state),
            ),
        ))) ||
    // 【補足】公開シェル系プロファイルで MCP を使っていて、ライフサイクルプロトコルが v2 でない（未設定または v1）ときは
    // 停止に対応していないとみなし、常に「作業中」扱いにする。
    (session.mcp !== undefined &&
      isHostedWorkspacePublicShellProfile(session.toolProfile) &&
      session.lifecycleProtocolVersion !== 2);

  // 【補足】モニター通知（promptId が `<monitorId>:notify:...` 形式）による起床ターンで、
  // そのモニター実行がすでに決着（settled）している場合、モニターが保持していた
  // Runtime Session を Broker 上で解放し、heldRuntimeTurns から取り除く。
  // 解放済み（releaseIsSatisfied）と判定できないエラーは無視して次へ進む（保持は残る）。
  const releaseSettledMonitorHold = async (
    session: HostedSession,
    broker: HostedWorkspaceBrokerOptions,
    promptId: string,
  ): Promise<void> => {
    const separator = promptId.lastIndexOf(':notify:');
    if (separator < 0 || session.heldRuntimeTurns.size === 0) return;
    const monitorId = promptId.slice(0, separator);
    const run = session.monitors?.record(monitorId)?.run;
    if (run?.execution !== 'settled' || !run.runtime) return;
    const runtimeIds = await resolveBackgroundRuntimeSessions(
      session.managed,
      new Set([monitorId]),
    );
    const stableOwners = sessionReloadStableOwnerIds(session);
    const currentRuntimeId = hostedRuntimeSessionId(promptId);
    for (const held of session.heldRuntimeTurns) {
      const runtimeId = hostedRuntimeSessionId(held);
      if (
        runtimeId === currentRuntimeId ||
        !runtimeIds.has(runtimeId) ||
        stableOwners.has(runtimeId)
      )
        continue;
      try {
        await new HostedWorkspaceBroker(
          broker,
          session.managed.authority.sessionHeader.sessionKey,
          runtimeId,
        ).release({
          bindingId: run.runtime.runtimeBindingId,
          generation: run.runtime.generation,
        });
      } catch (cause) {
        if (!releaseIsSatisfied(cause)) continue;
      }
      session.heldRuntimeTurns.delete(held);
    }
  };

  // 【補足】アイドルタイマー発火時に 1 回の停止試行を行う中核処理。
  // ../hosted-session-suspension.ts の runSuspensionAttempt() に以下のコールバックを渡す:
  //   1. pendingInputs: 保留入力があるか（＝停止不可か）を判定。アクション停止候補もここで算出
  //   2. markClosing: 同期的に作業中でないことを再確認し、ゲートを closing にする
  //   3. liveWork: 受理済み作業の完了待ち後の再確認
  //   4. beforeTeardown: 不可逆境界の直前。アクション停止なら待機中登録を凍結（freeze）
  //   5. teardown: 起床停止 → 所有者 close → リース解放 → 公開者 close → 封印（seal）→
  //      配置解放 → ローカル停止、の順に実行（失敗時は done フラグで済んだ手順を飛ばして再試行）
  //   6. removeResident / rearm: 常駐の除去、または取り消し時のタイマー再設定
  // 結果 'suspended' / 'reverted' / 'blocked' に応じて統計とログを更新する。
  const attemptSuspend = async (sessionId: string): Promise<void> => {
    const session = sessions.get(sessionId);
    const suspension = suspensions.get(sessionId);
    if (!session || !suspension) return;
    const broker = brokerOptions;
    const attemptStart = Date.now();
    let marked = false;
    let lastTeardownError: unknown;
    // Capped retries resume at the failed step: only precise retries of
    // the same operations are allowed past the irreversible boundary.
    //
    // 日本語
    // 回数上限付きのリトライは失敗した手順から再開する。不可逆境界を越えた後は、
    // 同じ操作を正確に再試行することだけが許される。
    const done = {
      wake: false,
      owners: false,
      lease: false,
      publishers: false,
      quiesced: false,
      sealed: false,
      writer: false,
    };
    // The background certificate is re-derived on every eligibility pass,
    // so an exemption the teardown relies on is never older than the last
    // check before the irreversible boundary (§4.8).
    //
    // 日本語
    // バックグラウンド証明書は適格性判定のたびに導き直される。したがって後始末が頼る免除は、
    // 不可逆境界の直前の最後のチェックより古くなることはない（§4.8）。
    // 【補足】証明書とは「バックグラウンド作業（モニター・子実行など）は Runtime 側で観測・継続でき、
    // セッションを停止しても失われない」という確認結果。戻り値 true は「前回は証明されていたのに
    // 今回は失われた」ことを示し、その場合は停止を取り消す。
    let backgroundCertified = false;
    const refreshBackgroundCertificate = async (): Promise<boolean> => {
      const previous = backgroundCertified;
      backgroundCertified =
        session.stores?.supportsRuntimeObservation?.() === true &&
        // The seal only stamps the background hold under wake dispatch; a
        // certificate without it would suspend a Session into a seal its
        // recovery cannot read.
        // 封印（seal）がバックグラウンド保持を刻印するのは起床ディスパッチ（wake dispatch）下のみ。
        // それ無しの証明書では、リカバリーが読めない封印の状態で Session を停止してしまう。
        session.stores?.supportsWakeDispatch?.() === true &&
        (await backgroundSuspensionCertificate(
          session.managed,
          new Set([
            ...(session.shell?.observationBindings ?? []),
            ...(session.backgroundLane?.observationBindings ?? []),
          ]),
        ));
      // The exemption evaporated between passes: revert instead of tearing
      // down against evidence that no longer holds.
      // 判定の合間に免除が消えた場合は、もはや成り立たない根拠に基づいて後始末せず、取り消す。
      return previous && !backgroundCertified;
    };
    let actionPark: ActionParkCandidate | undefined;
    const outcome = await runSuspensionAttempt(suspension, {
      // 【補足】true を返すと「保留入力があり停止できない」。runSuspensionAttempt は
      // closing マークの前後で 2 回呼ぶ（marked で 1 回目か 2 回目かを区別している）。
      pendingInputs: async () => {
        // Derived inside the attempt so a failed read reverts and rearms;
        // the pass under the gate re-reads the approval selection (§4.1).
        //
        // 日本語
        // 試行の内部で導出するので、読み取りに失敗したら取り消してタイマーを再設定できる。
        // ゲート下での（2 回目の）判定では承認設定を読み直す（§4.1）。
        if (!marked) {
          const candidate = await actionParkCandidate(session);
          if (typeof candidate === 'string') {
            // Each wait counts once, under the first reason that kept it
            // resident, so a long wait does not outweigh a short one.
            //
            // 日本語
            // 各待機は、それを常駐させ続けた最初の理由で 1 回だけ数える。
            // そうすることで長い待機が短い待機より重く数えられることを防ぐ。
            const registration = hostedActionParkRegistration(session.managed);
            if (registration && !countedParkRefusals.has(registration)) {
              countedParkRefusals.add(registration);
              suspensionStats.parkRefusals[candidate] =
                (suspensionStats.parkRefusals[candidate] ?? 0) + 1;
            }
            actionPark = undefined;
          } else actionPark = candidate;
        } else if (actionPark) {
          // 【補足】2 回目（closing マーク後）は、候補が同じ登録のまま有効かを確認し直す。
          // 変わっていたら停止できない（true を返す）。
          const current = await actionParkCandidate(session);
          if (
            typeof current === 'string' ||
            current?.registration !== actionPark.registration
          )
            return true;
          actionPark = current;
        }
        const pending = pendingSessionInputs(
          session.managed.authority.eventsInSequenceRange(
            1,
            session.managed.authority.committedSequence,
          ),
        );
        const park = actionPark;
        if (park) {
          const certificateLost = await refreshBackgroundCertificate();
          const blocked =
            (backgroundCertified &&
              session.stores?.supportsBackgroundActionParking?.() !== true) ||
            certificateLost ||
            hostedActionParkRegistration(session.managed) !==
              park.registration ||
            pending.some((input) => input.turnId !== park.promptId);
          // A Monitor may exit after emitting this wake. Its terminal no longer
          // certifies a background hold, but the originating Runtime still needs
          // a confirmed release before the wake's approval can park.
          //
          // 日本語
          // Monitor はこの起床を発行した後に終了することがある。その終了はもはやバックグラウンド保持を
          // 証明しないが、起床の承認を停止（park）する前に、発生元の Runtime の解放を確認する必要がある。
          if (
            !marked &&
            !blocked &&
            !backgroundCertified &&
            broker &&
            pending.some((input) => input.source === 'monitor')
          )
            await releaseSettledMonitorHold(session, broker, park.promptId);
          if (!marked && blocked) suspensionStats.eligibilityFailures += 1;
          return blocked;
        }
        // 【補足】アクション停止でない通常の場合: 保留入力があっても、それがすべて起床ディスパッチ
        // （制御プレーン側が後で起床させてくれる入力）の所有であれば停止してよい。
        let blocked = pending.length > 0;
        if (blocked && session.stores?.supportsWakeDispatch?.()) {
          const projected = await session.managed.sink.project();
          const now = Date.now();
          blocked = pending.some(
            (input) => !wakeDispatchOwnsInput(session, input, projected, now),
          );
        }
        const certificateLost = await refreshBackgroundCertificate();
        if (!marked && (blocked || certificateLost))
          suspensionStats.eligibilityFailures += 1;
        return blocked || certificateLost;
      },
      // 【補足】同期的な最終確認とゲートの closing 化。作業中・試行開始後のアクティビティ・
      // 所有権解放中・ライフサイクル操作中・ドレイン中のいずれかなら false（停止しない）。
      markClosing: (attemptStart) => {
        if (
          suspensionLiveWork(session, backgroundCertified, actionPark) ||
          suspension.lastActivity > attemptStart ||
          session.ownershipRelease !== undefined ||
          session.lifecycle !== undefined ||
          session.mcpClosing === true ||
          instance?.accepting === false
        ) {
          suspensionStats.eligibilityFailures += 1;
          return false;
        }
        if (!beginSuspensionClose(suspension)) return false;
        marked = true;
        // The wake pump reads mcpClosing through wakeBusy(), so internal
        // wake work obeys the same gate as the routes.
        //
        // 日本語
        // 起床ポンプは wakeBusy() 経由で mcpClosing を読むので、内部の起床処理もルートと同じゲートに従う。
        session.mcpClosing = true;
        return true;
      },
      liveWork: () =>
        suspensionLiveWork(session, backgroundCertified, actionPark),
      beforeTeardown: () => {
        const park = actionPark;
        if (!park) return true;
        // A poll or resolution in flight refuses the freeze; the attempt
        // reverts and the next idle period tries again.
        //
        // 日本語
        // ポーリングや解決（承認の応答処理）が進行中なら凍結（freeze）は拒否される。その場合この試行は
        // 取り消され、次のアイドル期間に再試行する。
        if (
          hostedActionParkRegistration(session.managed) !== park.registration ||
          !park.registration.freeze()
        )
          return false;
        if (session.deadlineTimer) clearTimeout(session.deadlineTimer);
        session.deadlineTimer = undefined;
        return true;
      },
      // 【補足】不可逆な後始末。例外を投げると runSuspensionAttempt がバックオフ付きで再試行し、
      // 上限に達すると 'blocked' になる。各手順は done フラグで完了済みを記録し、再試行時に飛ばす。
      teardown: async () => {
        try {
          // 【補足】手順: 起床スケジューラを止める
          if (!done.wake) {
            session.monitorWake?.close();
            done.wake = true;
          }
          // 【補足】手順: フックと MCP の所有者を非終端（再ロードで再取得できる形）で閉じる
          if (!done.owners) {
            await session.hooks?.close({ terminal: false });
            await session.mcp?.suspend();
            done.owners = true;
          }
          // 【補足】手順: Runtime リースを解放し、Broker 上の後始末負債（cleanup debt）を清算する。
          // releaseLeaseNow が true を返す＝再ロードでも残る所有者（reload-stable owner）を動かしたまま残し、
          // 停止を証明できなかった、なので例外にして再試行させる。
          if (!done.lease) {
            if (
              await releaseLeaseNow(
                session,
                false,
                true,
                backgroundCertified,
                actionPark?.promptId,
              )
            )
              throw new Error('Runtime lease release is unproven.');
            if (broker)
              await retryHostedCleanup(
                session,
                broker,
                true,
                backgroundCertified,
                actionPark?.promptId,
              );
            else if (
              !backgroundCertified &&
              (!actionPark
                ? hasHostedCleanupDebt(session.managed)
                : await hasHostedCleanupDebtExcluding(
                    session.managed,
                    actionPark.promptId,
                  ))
            )
              throw new Error('Runtime cleanup remains owed.');
            done.lease = true;
          }
          // 【補足】手順: チャネル返信リトライのタイマーを止め、出力の公開者（publisher）を閉じる
          if (!done.publishers) {
            for (const timer of session.replyPlanRetries?.values() ?? [])
              clearTimeout(timer);
            session.replyPlanRetries?.clear();
            // A certified background suspension detaches its publisher
            // with the final applied watermark instead of closing the
            // worker relationship (§4.9); the local listener still stops
            // because this resident is going away.
            //
            // 日本語
            // 証明済みのバックグラウンド停止では、ワーカーとの関係を閉じる代わりに、最後に適用した
            // ウォーターマーク（どこまで反映済みかの印）付きで publisher を切り離す（§4.9）。
            // この常駐セッションは消えるので、ローカルのリスナーはそれでも停止する。
            if (backgroundCertified && broker && session.stores?.publication) {
              for (const lane of [session.backgroundLane, session.shell]) {
                if (!lane?.publisher) continue;
                await detachBackgroundPublishers({
                  managed: session.managed,
                  lane,
                  writerOwner: session.stores.publication,
                  brokerOptions: broker,
                  childRuns: session.childRuns,
                  monitors: session.monitors,
                });
              }
            }
            await session.shell?.publisher?.close();
            await session.backgroundLane?.publisher?.close();
            done.publishers = true;
          }
          // 【補足】ストアが「停止時の配置解放」に対応していれば、封印後に配置（placement）も解放する。
          const placement =
            session.stores?.supportsSuspensionPlacementRelease?.() === true
              ? session.placement
              : undefined;
          // 【補足】手順: 封印（seal）。イベント取り込みを一時停止 → 書き込み権の更新停止 →
          // 所有権を静止 → アクティベーション解放 → 起床スタンプ付きでジャーナルを close（封印）する。
          if (!done.sealed) {
            // A pusher's live-writer request would race the seal; a parked
            // Turn's pusher posts its marker after the seal instead.
            //
            // 日本語
            // プッシャーのライブ書き込み要求は封印と競合（race）してしまう。停止（park）したターンの
            // プッシャーは、代わりに封印の後で自分のマーカーを送る。
            for (const ingest of session.eventIngests?.values() ?? [])
              await ingest.pause();
            if (actionPark)
              await session.eventIngests?.get(actionPark.promptId)?.flush();
            // The writer lease's own renewal timer lives in the Store client,
            // not in the activation renewal below. End it before the release
            // and seal so a failure here leaves a lease that lapses instead of
            // one a removed resident keeps extending forever.
            //
            // 日本語
            // 書き込みリース自身の更新タイマーは、下のアクティベーション更新ではなくストアクライアント内にある。
            // 解放と封印の前にそれを止めておくことで、ここで失敗しても、除去された常駐セッションが
            // 永遠に延長し続けるリースではなく、自然に失効するリースが残るようにする。
            session.stores!.stopWriterRenewal();
            // Outside the authority serial queue: the renewal runs inside
            // it, so waiting from within would deadlock.
            //
            // 日本語
            // authority の直列キューの外で行う。更新処理はキューの中で動くため、キュー内から待つと
            // デッドロックする。
            await session.managed.stopRenewal();
            if (placement !== undefined && !done.quiesced) {
              session.ownershipRelease ??= { operationId: randomUUID() };
              await session.stores!.quiesceOwnership(placement);
              done.quiesced = true;
            }
            await session.managed.releaseActivation();
            // The memoized seal: a retry reconciles this same seal. The wake
            // stamp is what the pump would pick from the prefix this seal
            // closes, recomputed on every retry.
            //
            // 日本語
            // メモ化された封印: リトライはこの同じ封印を調停する。起床スタンプ（wake stamp）は、
            // この封印が閉じる接頭部分（prefix）からポンプが選ぶであろう入力を表し、リトライのたびに再計算する。
            // 【補足】起床スタンプは、停止後に制御プレーンが「いつ」このセッションを起こすべきかを伝える情報。
            //   - pending: 起床が必要か、dueAt: 起床予定時刻（0 は即時）
            //   - backgroundHeld: バックグラウンド作業を保持したまま停止したか
            //   - parkedTurn: アクション停止したターンの情報
            let wake: ManagedSessionWakeStamp | undefined;
            if (actionPark) {
              // A wake-started Turn has no Turn row to redispatch: its park
              // claims the wake at its own due time, and the scan resumes it.
              //
              // 日本語
              // 起床で開始したターンには再ディスパッチすべきターン行が無い。その停止は自身の期限時刻に
              // 起床を要求し、スキャンがそれを再開する。
              // 【補足】`...(cond ? {...} : {})` は条件付きでプロパティを追加するスプレッド構文の慣用句。
              wake = {
                pending: actionPark.wakeOwned,
                dueAt: actionPark.wakeOwned ? actionPark.wakeAt : 0,
                ...(backgroundCertified ? { backgroundHeld: true } : {}),
                parkedTurn: {
                  promptId: actionPark.promptId,
                  wakeAt: actionPark.wakeAt,
                  ...(actionPark.approvalRevision === undefined
                    ? {}
                    : { approvalRevision: actionPark.approvalRevision }),
                  ...(actionPark.wakeOwned ? { owner: 'wake' as const } : {}),
                },
              };
            } else if (session.stores?.supportsWakeDispatch?.()) {
              // 【補足】すぐ処理すべき起床入力があれば即時起床、無ければ最も早い遅延入力の時刻で起床予約。
              const { first, earliestDeferred } = pickWakeInputs(
                session,
                Date.now(),
              );
              wake =
                first !== undefined
                  ? {
                      pending: true,
                      dueAt: 0,
                      ...(backgroundCertified ? { backgroundHeld: true } : {}),
                    }
                  : {
                      pending: earliestDeferred !== undefined,
                      dueAt: earliestDeferred ?? 0,
                      ...(backgroundCertified ? { backgroundHeld: true } : {}),
                    };
            }
            await session.managed.authority.close(wake);
            done.sealed = true;
          }
          // The park marker rides the sealed incarnation, which the
          // placement release below fences.
          //
          // 日本語
          // 停止（park）マーカーは封印済みの世代（incarnation）に載る。その世代は下の配置解放によって
          // フェンス（以後の書き込みを遮断）される。
          if (actionPark)
            await session.eventIngests?.get(actionPark.promptId)?.park();
          // 【補足】手順: 配置（placement）の解放。結果 Promise をキャッシュし、失敗時は消して再試行可能にする。
          if (placement !== undefined) {
            const release = session.ownershipRelease!;
            release.proof ??= session.managed.authority.commitProof;
            try {
              release.result ??= session.stores!.releaseOwnership({
                ...placement,
                operationId: release.operationId,
                commitProof: release.proof,
              });
              await release.result;
            } catch (cause) {
              release.result = undefined;
              throw cause;
            }
          }
          // A confirmed seal makes placement release independently retryable;
          // activation release and the seal must not run again for its retry.
          //
          // 日本語
          // 封印が確認されれば、配置解放は単独で再試行できる。その再試行のためにアクティベーション解放や
          // 封印を再実行してはならない。
          done.writer = true;
          // Only after every step confirmed: stopLocal fences the seal
          // reconciliation requests too, so it must come last.
          //
          // 日本語
          // すべての手順が確認された後にだけ行う。stopLocal は封印の調停要求もフェンスしてしまうので、
          // 必ず最後でなければならない。
          await session.stores!.stopLocal();
          for (const stop of session.streams) stop();
        } catch (cause) {
          lastTeardownError = cause;
          throw cause;
        }
      },
      removeResident: () => {
        sessions.delete(sessionId);
        openings.unresolved.delete(sessionId);
      },
      rearm: () => {
        // A reverted attempt never reached teardown; release only the wake
        // hold this attempt set. A refused markClosing never set it, and a
        // lifecycle-attached or being-replaced resident rests at true — an
        // unconditional clear there hands the wake pump and every closing
        // route a Session another operation is still driving.
        //
        // 日本語
        // 取り消された試行は後始末に到達していないので、この試行が設定した起床の保留（mcpClosing）だけを
        // 解除する。拒否された markClosing はそもそも設定しておらず、ライフサイクル操作中や置き換え中の
        // 常駐セッションでは true のままが正しい。そこで無条件に解除すると、別の操作がまだ進めている
        // Session を起床ポンプや close 系ルートに渡してしまう。
        if (marked) session.mcpClosing = false;
        armFor(sessionId);
      },
      retryBaseMs: options?.suspendRetryBaseMs,
      retryCap: options?.suspendRetryCap,
    });
    if (outcome === 'suspended') {
      suspensionStats.cleanSuspensions += 1;
      // Drop the registry entry only if no reload already reused it.
      // 再ロードがまだそのエントリを再利用していない場合に限り、レジストリから破棄する。
      if (suspensions.get(sessionId) === suspension && !sessions.has(sessionId))
        dropSuspension(sessionId);
      writeStderrLineSafe(
        `qwen serve: Hosted Session ${sessionId} suspended idle.`,
      );
    } else if (outcome === 'reverted') {
      suspensionStats.revertedAttempts += 1;
    } else if (outcome === 'blocked') {
      suspensionStats.blockedTeardowns += 1;
      // The resident is gone but the teardown may have failed before its
      // last steps: no callback may restart work on a removed object.
      // stopLocal stays uncalled — the original client still owes the
      // seal reconciliation.
      //
      // 日本語
      // 常駐セッションは消えたが、後始末は最後の手順の前で失敗したかもしれない。除去済みのオブジェクト上で
      // 作業を再開するコールバックがあってはならない。stopLocal は呼ばないままにする
      // （元のクライアントは、まだ封印の調停を行う義務がある）。
      for (const stop of session.streams) stop();
      void session.managed.stopRenewal().catch(() => undefined);
      // A teardown that failed before the writer step never reached its
      // stopWriterRenewal, and the removed resident's Store client would keep
      // renewing the lease forever — the bound below proves nothing while it
      // does. End that timer here too; the client stays usable for the seal
      // reconciliation, which stopLocal() would refuse.
      //
      // 日本語
      // 書き込み手順の前で失敗した後始末は stopWriterRenewal に到達しておらず、除去された常駐セッションの
      // ストアクライアントがリースを永遠に更新し続けてしまう（その間、下の時間上限は何も保証しない）。
      // そのため、ここでもそのタイマーを止める。クライアント自体は封印の調停用に使える状態のまま残す
      // （stopLocal() するとそれが拒否されてしまう）。
      try {
        session.stores?.stopWriterRenewal();
      } catch {
        // A client already closed or fenced has no timer left to end.
        // すでに閉じられた/フェンスされたクライアントには止めるべきタイマーが無い。
      }
      // Bounded automatic recovery (design open question 8): renewal is
      // stopped and no further seal attempt is made, so once the writer
      // lease expires and the capped attempt's in-flight request times out,
      // any acquire bumps the generation and fences the old seal. The gate
      // therefore auto-clears after that bound and the next load cold-opens
      // safely; an operator is needed only if the Store stays unreachable,
      // which surfaces as the load's own transient Store failure. The gate
      // stays blocked (refusing loads) during the wait.
      // Derived from this Session's own lease: it is client-supplied up to
      // 300s, so a constant tuned for the 60s default would clear the gate
      // while a configured lease is still live.
      //
      // 日本語
      // 時間上限付きの自動回復（設計上の未決事項 8）: 更新は止まり、これ以上の封印試行も行わない。
      // したがって書き込みリースが失効し、上限付き試行の送信中リクエストがタイムアウトすれば、
      // 以後の取得（acquire）は世代番号を上げて古い封印をフェンスする。そのためゲートはその時間上限の後に
      // 自動的に解除され、次のロードは安全にコールドオープンできる。運用者の介入が必要なのはストアに
      // 到達できないままの場合だけで、それはロード自身の一時的なストア障害として表面化する。
      // 待機中、ゲートは blocked のまま（ロードを拒否する）。
      // 待機時間はこの Session 自身のリースから導く。リースはクライアントが最大 300 秒まで指定できるので、
      // 既定の 60 秒向けに調整した定数では、設定されたリースがまだ有効なうちにゲートを解除してしまう。
      const reconcileMs =
        options?.suspendReconcileMs ??
        suspensionReconcileMs(session.storeDescriptor.leaseDurationMs);
      writeStderrLineSafe(
        `qwen serve: Hosted Session ${sessionId} teardown uncertain` +
          ` afterMs=${Date.now() - attemptStart} attempts=${suspension.teardownAttempts}` +
          ` reason=${sanitizeDaemonLogLine(String(lastTeardownError))}; gate auto-clears in ${reconcileMs}ms`,
      );
      const reconcileTimer = setTimeout(() => {
        const entry = suspensions.get(sessionId);
        if (entry === suspension && entry.gate === 'blocked') {
          dropSuspension(sessionId);
          suspensionStats.reconciledGates += 1;
          writeStderrLineSafe(
            `qwen serve: Hosted Session ${sessionId} suspension gate reconciled; next load cold-opens.`,
          );
        }
      }, reconcileMs);
      // 【補足】unref() により、このタイマーだけが残っていてもプロセス終了を妨げない。
      reconcileTimer.unref?.();
    }
  };
  // 【補足】外部へ公開する操作。attemptSuspend や suspensionLiveWork などは内部専用で公開しない。
  return {
    suspensions,
    releaseIdleOwner,
    dropSuspension,
    armFor,
    noteActivity,
  };
}
