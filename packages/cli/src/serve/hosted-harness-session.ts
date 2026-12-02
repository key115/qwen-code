/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-harness プロファイル（`qwen serve` をマネージドランタイムの
// 実行ノードとして動かすモード）の /session/* HTTP ルート一式を Express アプリへ登録する集約点。
// 実際のルート実装は ./hosted-harness-session/ 配下（session-open / turn / interaction-routes /
// configuration-routes / automation-routes / event-ingest / lifecycle-routes など）に分割されており、
// このファイルは共有状態（sessions Map、openings、suspensionStats、released など）を生成して
// 各 register* 関数へ配る「配線（wiring）」役である。
// 主な呼び出し元: packages/cli/src/serve/server.ts（profile === 'hosted-harness' のとき
// registerHostedHarnessSessionRoutes() を呼び、戻り値を work poll やパッケージ準備に渡す）。
// テストでは hosted-harness-session.test-helper.ts などから直接呼ばれる。
import type { HostedHarnessReleaseReceipt } from '@qwen-code/qwen-code-core/managed-runtime/hosted-harness-release.js';
import type { Application } from 'express';
import { randomUUID } from 'node:crypto';
import type { HostedActionParkRefusal } from './hosted-action-parking.js';
import { HOSTED_UUID } from './hosted-file-history.js';
import type { HostedHarnessContract } from './hosted-harness-contract.js';
import { HostedHarnessInstance } from './hosted-harness-instance.js';
import { registerHostedAutomationRoutes } from './hosted-harness-session/automation-routes.js';
import {
  createHostedExtensionsManager,
  registerHostedConfigurationRoutes,
} from './hosted-harness-session/configuration-routes.js';
import { registerHostedEventPushRoute } from './hosted-harness-session/event-ingest.js';
import { registerHostedInteractionRoutes } from './hosted-harness-session/interaction-routes.js';
import {
  registerHostedCloseRoutes,
  registerHostedFileAndTitleRoutes,
  registerHostedLifecycleRoutes,
} from './hosted-harness-session/lifecycle-routes.js';
import { registerHostedObservationRoutes } from './hosted-harness-session/observation-routes.js';
import { createHostedRuntimeOwnership } from './hosted-harness-session/runtime-ownership.js';
import {
  error,
  identity,
  object,
} from './hosted-harness-session/session-http.js';
import { registerHostedSessionOpenRoutes } from './hosted-harness-session/session-open.js';
import type {
  HostedHarnessSessionOptions,
  HostedSession,
  HostedSessionOpenings,
  HostedSuspensionStats,
} from './hosted-harness-session/session-state.js';
import {
  createHostedSessionSuspension,
  heldResources,
} from './hosted-harness-session/session-suspension.js';
import { registerHostedTakeoverRoutes } from './hosted-harness-session/takeover-routes.js';
import { registerHostedCancellationRoutes } from './hosted-harness-session/turn-cancellation.js';
import { registerHostedPromptRoute } from './hosted-harness-session/turn.js';
import { pendingSessionInputs } from './hosted-wake-intake.js';
import type { HostedWorkspaceBrokerOptions } from './hosted-workspace-broker.js';

// 【補足】以下の re-export により、サブモジュールの関数をこのファイル経由でも import できる
// （例: hosted-harness-session.helpers.test.ts、parse-channel-submit-input.test.ts などのテストが利用）。
// 分割前の公開窓口を保つためと思われる【推測】。ESM の `export { x } from '...'` は再公開用のファサードに近い。
export { reloadStableOwnerIds } from './hosted-harness-session/runtime-ownership.js';
export { parseChannelSubmitInput } from './hosted-harness-session/interaction-routes.js';
export { readHostedClassifierUserText } from './hosted-harness-session/wake-recovery.js';
export { wakeDispatchOwnsInput } from './hosted-harness-session/wake-recovery.js';
export { settleCrashedWakeTurnAftermath } from './hosted-harness-session/wake-recovery.js';
export { parkNeedsNoRuntimeSettlement } from './hosted-harness-session/turn-cancellation.js';
export { settleCancelledHookTurn } from './hosted-harness-session/turn-cancellation.js';
export { attributeShellReceipts } from './hosted-harness-session/workspace-restore.js';

// 【補足】hosted-harness のセッション系ルートをすべて登録し、デーモン側（server.ts）が使う
// 問い合わせ用ハンドルを返す。
// 引数:
//   - app: ルートを登録する Express アプリ
//   - contract: bootId / instanceId などを持つ hosted-harness 契約（hosted-harness-contract.ts）
//   - cwd: このデーモンが束縛されたワークスペースのパス
//   - brokerOptions: マネージドランタイム Broker への接続情報（無ければ Broker 連携なし）
//   - options: アイドル停止（suspension）間隔、同時セッション上限、SSE 受付上限、ログなど
// 戻り値:
//   - owns(id): そのセッション ID をこのインスタンスが保持（またはオープン中）しているか
//   - accepting(): 新しい仕事を受け付けているか（ドレイン中なら false）
//   - freeClaimSlots(): work poll が新たに claim してよいセッション数
//   - stopWriterRenewal(id): セッションストアの書き込み権更新を止める
//   - beginOperation: インスタンスの進行中オペレーション計数を開始する関数（instance があるときのみ）
//   - suspensionStats(): アイドル停止関連の統計のスナップショット
export function registerHostedHarnessSessionRoutes(
  app: Application,
  contract: HostedHarnessContract,
  cwd: string,
  brokerOptions?: HostedWorkspaceBrokerOptions,
  options?: HostedHarnessSessionOptions,
): {
  owns: (id: string) => boolean;
  accepting: () => boolean;
  freeClaimSlots: () => number;
  stopWriterRenewal: (id: string) => void;
  beginOperation?: () => () => void;
  suspensionStats: () => HostedSuspensionStats;
} {
  // The owed mount handbacks of recovery-blocked turns (#13800) outlive
  // their Session, whose close never frees a parked turn's mount; the
  // daemon owns them and stops them at shutdown.
  //
  // 日本語
  // リカバリーでブロックされたターン（#13800）が返却すべきマウントの返却処理（mount handback）は、
  // その Session より長生きする。Session の close は停止（park）中ターンのマウントを解放しないため、
  // デーモン自身がそれらを所有し、シャットダウン時に止める。
  // 【補足】ownershipDrain* は、インスタンスがドレイン状態になったときに各セッションの所有権を
  // 定期的（500ms ごと）に手放していくループ（startOwnershipDrain）の状態フラグ。
  let ownershipDrainTimer: ReturnType<typeof setInterval> | undefined;

  let ownershipDraining = false;

  let ownershipDrainStopped = false;

  const mountHandbacks = new Set<() => void>();

  // 【補足】app.locals 経由でシャットダウン処理側へ停止関数を公開する。ドレインタイマーを止め、
  // 未完了のマウント返却をすべて中止する。`as { ... }` は型アサーション（Java のキャストに近いが
  // 実行時チェックは無い）。
  (
    app.locals as { stopHostedMountHandbacks?: () => void }
  ).stopHostedMountHandbacks = () => {
    ownershipDrainStopped = true;
    if (ownershipDrainTimer) clearInterval(ownershipDrainTimer);
    for (const stop of [...mountHandbacks]) stop();
  };

  // 【補足】Broker 連携時のみ、共有の mountHandbacks 集合を brokerOptions に載せて下流へ渡す
  // （スプレッド構文で新しいオブジェクトを作るので、呼び出し元のオブジェクトは変更しない）。
  if (brokerOptions) brokerOptions = { ...brokerOptions, mountHandbacks };

  // 【補足】sessions: このインスタンスに常駐（attach）しているセッション ID → HostedSession の表。
  // 全ルートモジュールが共有する中心的な状態。

  const sessions = new Map<string, HostedSession>();

  // 【補足】アイドル停止（suspension）やコールドオープンに関するカウンタ。HostedHarnessInstance の
  // 統計取得コールバックと、戻り値の suspensionStats() から参照される。
  const suspensionStats = {
    cleanSuspensions: 0,
    revertedAttempts: 0,
    eligibilityFailures: 0,
    blockedTeardowns: 0,
    reconciledGates: 0,
    openBusyRefusals: 0,
    coldOpens: 0,
    coldOpenTotalMs: 0,
    coldOpenStoreMs: 0,
    mcpReadyMs: 0,
    parkRefusals: {} as Partial<Record<HostedActionParkRefusal, number>>,
  };

  // 【補足】オープン処理中のセッション（inFlight）、結果が確定しなかったオープン（unresolved）、
  // 調停中の件数（reconciliations）。セッション数の上限計算やインスタンスの負荷報告に使う。
  const openings: HostedSessionOpenings = {
    inFlight: new Set(),
    unresolved: new Set(),
    reconciliations: 0,
  };

  // 【補足】ブート（デーモン起動）ごとの世代識別子。turn.ts などがレスポンスの eventEpoch として返す。
  // '-' を '_' に置き換えるのは、区切り文字との衝突を避けるためと思われる【推測】。
  const epoch = contract.bootId.replaceAll('-', '_');

  // 【補足】所有権解放（ownership:release）済みセッションの領収書（receipt）を記録しておく。
  // 同じ operationId での再送に同じ結果を返す冪等性（idempotency）のため。

  const released = new Map<
    string,
    { clientId: string; receipt: HostedHarnessReleaseReceipt }
  >();

  // 【補足】contract に instanceId があるとき（プール管理されたインスタンスとして動くとき）だけ
  // HostedHarnessInstance を作る。第 2 引数は負荷状況のスナップショット関数で、アタッチ数・
  // 実行中ターン数・オープン中数・未処理入力数・保持リソース数・未公開の発行物数を集計する。
  // 第 3 引数はドレイン開始時のコールバック、第 4 引数は統計の取得関数。
  const instance =
    contract.instanceId === undefined
      ? undefined
      : new HostedHarnessInstance(
          { ...contract, instanceId: contract.instanceId },
          () => ({
            attachedSessions: sessions.size,
            activeTurns: [...sessions.values()].filter(
              (session) => session.active,
            ).length,
            openingSessions:
              openings.inFlight.size +
              openings.unresolved.size +
              openings.reconciliations,
            pendingInputs: [...sessions.values()].reduce(
              (sum, session) =>
                sum +
                pendingSessionInputs(
                  session.managed.authority.eventsInSequenceRange(
                    1,
                    session.managed.authority.committedSequence,
                  ),
                ).length,
              0,
            ),
            heldResources: [...sessions.values()].reduce(
              (sum, session) => sum + heldResources(session),
              mountHandbacks.size,
            ),
            pendingPublications: [...sessions.values()].filter(
              (session) =>
                session.shell?.publisher || session.backgroundLane?.publisher,
            ).length,
          }),
          () => startOwnershipDrain(),
          () => suspensionStats,
        );

  // 【補足】instance が無い（単独運用）場合は常に受付中とみなす。`?.` はオプショナルチェーンで、
  // instance が undefined なら式全体が undefined になり、`!== false` が true になる。
  const acceptingWork = () => instance?.accepting !== false;

  // 【補足】Broker 上のランタイム所有（リース）の解放・回収を担うヘルパーと、
  // アイドル停止（suspension）を担うヘルパーを生成し、各ルートへ配る。

  const ownership = createHostedRuntimeOwnership(brokerOptions);
  const {
    releaseLeaseNow,
    releaseOrphanedConfigOwners,
    releaseRecoveredRuntime,
    cleanupOriginalRecovery,
  } = ownership;
  const suspension = createHostedSessionSuspension({
    sessions,
    openings,
    released,
    instance,
    options,
    brokerOptions,
    suspensionStats,
    releaseLeaseNow,
  });
  const { releaseIdleOwner, dropSuspension } = suspension;
  const extensionsManager = createHostedExtensionsManager(
    brokerOptions,
    contract,
  );

  // 【補足】プール管理インスタンスの場合のみ、インスタンス用ルートと進行中リクエストの追跡ミドルウェア、
  // そして POST /session/:id/ownership:release（このセッションの所有権を手放す）を登録する。
  // ownership:release の流れ:
  //   1. ボディが {operationId(UUID), placementEpoch(1 以上の整数)} ちょうどであることを検証
  //   2. 同じクライアント・同じ operationId・同じ epoch で既に解放済みなら前回の receipt を返す（冪等）
  //   3. クライアント ID 一致でセッションを特定（identity）。無ければ 404
  //   4. まだ受付中（ドレインしていない）か、配置世代が違えば 409
  //   5. 別 operationId の解放が進行中なら 409
  //   6. releaseIdleOwner でアイドルなら解放し receipt を返す。忙しければ 409、
  //      結果が不明（ストア不達など）なら 503
  if (instance) {
    instance.register(app);
    app.use('/session', instance.track);
    app.post('/session/:id/ownership:release', async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const body = object(req.body);
      const operationId = body?.['operationId'];
      const placementEpoch = body?.['placementEpoch'];
      if (
        !body ||
        Object.keys(body).sort().join(',') !== 'operationId,placementEpoch' ||
        typeof operationId !== 'string' ||
        !HOSTED_UUID.test(operationId) ||
        !Number.isSafeInteger(placementEpoch) ||
        (placementEpoch as number) < 1
      )
        return error(res, 400, 'invalid_hosted_ownership_release');
      const previous = released.get(req.params['id']);
      if (
        previous &&
        previous.clientId === req.get('X-Qwen-Client-Id') &&
        previous.receipt.operationId === operationId &&
        previous.receipt.placementEpoch === placementEpoch
      )
        return res.json(previous.receipt);
      const session = identity(req, sessions);
      if (!session) return error(res, 404, 'hosted_session_not_found');
      if (
        instance.accepting ||
        session.placement?.placementEpoch !== placementEpoch
      )
        return error(res, 409, 'hosted_ownership_release_conflict');
      if (
        session.ownershipRelease &&
        session.ownershipRelease.operationId !== operationId
      )
        return error(res, 409, 'hosted_ownership_release_conflict');
      try {
        const receipt = await releaseIdleOwner(
          req.params['id'],
          session,
          operationId,
        );
        if (!receipt) return error(res, 409, 'hosted_ownership_release_busy');
        res.json(receipt);
      } catch {
        error(res, 503, 'hosted_ownership_release_unresolved');
      }
    });
  }

  // 【補足】インスタンスがドレインに入ったとき（HostedHarnessInstance のコールバック）に呼ばれ、
  // 500ms ごとに全セッションの所有権解放を試みる。pass は多重実行しないよう ownershipDraining で
  // ガードし、インスタンスが DRAINED になればタイマーを止める。unref() により、このタイマーだけが
  // 残っていても Node.js プロセスの終了を妨げない。
  function startOwnershipDrain(): void {
    if (ownershipDrainTimer || ownershipDrainStopped) return;
    const pass = async () => {
      if (ownershipDraining || ownershipDrainStopped) return;
      ownershipDraining = true;
      try {
        for (const [sessionId, session] of sessions) {
          try {
            await releaseIdleOwner(
              sessionId,
              session,
              session.ownershipRelease?.operationId ?? randomUUID(),
            );
          } catch {
            // Unknown work or a missing Store keeps this owner attached.
            // 正体不明の仕事が残っている、またはストアが見つからない場合は、この所有者を保持したままにする。
          }
        }
        if (instance?.snapshot().state === 'DRAINED' && ownershipDrainTimer) {
          clearInterval(ownershipDrainTimer);
          ownershipDrainTimer = undefined;
        }
      } finally {
        ownershipDraining = false;
      }
    };
    ownershipDrainTimer = setInterval(() => {
      void pass();
    }, 500);
    ownershipDrainTimer.unref();
    void pass();
  }

  // 【補足】以下で各ルートモジュールを登録する。登録順は
  // オープン → ライフサイクル → プロンプト → 設定 → 対話 → 引き継ぎ → 観測 → イベント受信 →
  // キャンセル → ファイル/タイトル → オートメーション → close。Express は登録順にマッチするので、
  // 順序を変えるとパスの重なるルートの挙動が変わりうる。
  // freeColdOpenSlots は、同時コールドオープン数の上限に対する空き数を返す関数。
  const { freeColdOpenSlots } = registerHostedSessionOpenRoutes({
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
  });
  registerHostedLifecycleRoutes({
    app,
    sessions,
    contract,
    brokerOptions,
    releaseOrphanedConfigOwners,
    releaseLeaseNow,
  });
  registerHostedPromptRoute({
    app,
    sessions,
    epoch,
    instance,
    brokerOptions,
    suspensionStats,
    cwd,
    releaseRecoveredRuntime,
  });
  registerHostedConfigurationRoutes({
    app,
    sessions,
    brokerOptions,
    contract,
    extensionsManager,
  });
  registerHostedInteractionRoutes(app, sessions);
  registerHostedTakeoverRoutes({
    app,
    sessions,
    epoch,
    cwd,
    brokerOptions,
    releaseRecoveredRuntime,
  });
  registerHostedObservationRoutes({
    app,
    sessions,
    epoch,
    options,
    cleanupOriginalRecovery,
  });
  registerHostedEventPushRoute(app, sessions, epoch);
  registerHostedCancellationRoutes(app, sessions);
  registerHostedFileAndTitleRoutes({ app, sessions, brokerOptions });
  registerHostedAutomationRoutes(app, sessions);
  registerHostedCloseRoutes({
    app,
    sessions,
    brokerOptions,
    releaseOrphanedConfigOwners,
    releaseLeaseNow,
    dropSuspension,
  });

  return {
    accepting: acceptingWork,
    freeClaimSlots: () => {
      if (!acceptingWork()) return 0;
      const max = options?.maxSessions;
      if (max === undefined) return freeColdOpenSlots();
      // Counts only claims: a push create past the limit is still served.
      // A reopening resident appears in both collections until its open finishes.
      // 数えるのは claim だけ: 上限を超えた push による作成はそれでも処理される。
      // 再オープン中の常駐セッションは、オープン完了まで両方のコレクションに現れる。
      // 【補足】そのため Set で重複を除いてから数える。
      const held = new Set([...sessions.keys(), ...openings.inFlight]).size;
      return Math.max(0, Math.min(freeColdOpenSlots(), max - held));
    },
    stopWriterRenewal: (id) => sessions.get(id)?.stores?.stopWriterRenewal(),
    beginOperation: instance?.beginOperation,
    // 【補足】セッション ID は大文字小文字を区別せずに照合する。
    owns: (id) =>
      [...sessions.keys(), ...openings.inFlight].some(
        (candidate) => candidate.toLowerCase() === id.toLowerCase(),
      ),
    suspensionStats: () => ({
      ...suspensionStats,
      parkRefusals: { ...suspensionStats.parkRefusals },
    }),
  };
}
