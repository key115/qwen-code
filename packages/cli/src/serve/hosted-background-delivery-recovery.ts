/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted ハーネスのセッションが休止（suspend）・再オープンをまたぐときに、
// バックグラウンド実行（バックグラウンドのシェル子実行 child_run と、監視実行 monitor_run）の出力配信
// （delivery）を失わないための引き継ぎ処理。
//   - detachBackgroundPublishers(): 休止の解体時に、各 Runtime セッションのパブリッシャー（ワーカー → ハーネスへの
//     出力プッシュの受け口）を、適用済みウォーターマーク（どこまで取り込んだか）付きで Broker 経由で切り離す。
//   - reattachAndDrainBackgroundDeliveries(): 再オープン時に新しいパブリッシャーを再登録し、休止中に Broker 側に
//     ステージ（一時保存）された配信を取り込み・確認応答（ack）する。
// 呼び出し元: ./hosted-harness-session/session-suspension.ts（detach 側、resolveBackgroundRuntimeSessions）、
// ./hosted-harness-session/session-open.ts（reattach 側）。設計: docs/design/2026-11-19-managed-runtime-owned-observation.md
// （コメント中の「Phase 3b」「§4.x」はこの設計文書の段階・節を指すと思われる【推測】）。

import { parseChildRun } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-record.js';
import { parseMonitorRun } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import type { ManagedDeliveryEntry } from '@qwen-code/qwen-code-core/managed-runtime/managed-delivery-entry.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
  type ManagedSessionDurableRef,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { DurableToolResultResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/resource-tool-result-store.js';
import type { HostedChildRunSession } from './hosted-child-run-session.js';
import type { HostedMonitorSession } from './hosted-monitor-session.js';
import { HostedShellPublisher } from './hosted-shell-publisher.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
  type HostedWorkspaceBrokerOptions,
} from './hosted-workspace-broker.js';

// 【補足】セッションのバックグラウンド配信レーン（共有状態）。publisher は再オープン時に無ければ新規作成される。
// observationBindings は「観測（observation）を持つワーカーの Runtime 束縛（`<bindingId>@<generation>`）」の集合で、
// 後続のディスパッチ処理が参照する。monitorWakeKick は監視出力の到着時にセッションを起こすためのコールバック。
export interface BackgroundDeliveryRecoveryLane {
  publisher?: HostedShellPublisher;
  readonly resources: DurableToolResultResourceStore;
  readonly assertWritable: () => Promise<void>;
  monitorWakeKick?: () => void;
  observationBindings?: Set<string>;
}

// 【補足】detach/reattach の入力。writerOwner はジャーナルの現在の書き込み主体（writerId と世代）を返し、
// Broker 側で「古い書き手からの操作」を弾くフェンシングに使われる。
export interface BackgroundDeliveryRecoveryInput {
  readonly managed: ManagedSession;
  readonly lane: BackgroundDeliveryRecoveryLane;
  readonly writerOwner: {
    owner(): Promise<{
      readonly writerId: string;
      readonly writerGeneration: number;
    }>;
  };
  readonly brokerOptions: HostedWorkspaceBrokerOptions;
  readonly childRuns?: HostedChildRunSession;
  readonly monitors?: HostedMonitorSession;
}

// 【補足】ジャーナルの拡張レコードから集めた、既知のバックグラウンド実行 1 件の要約。
// settled は実行が確定済み（settled または not_started_proven）か。runtime はその実行を持つ Runtime 束縛。
interface KnownBackgroundRun {
  readonly executionCallId: string;
  readonly domain: 'child_run' | 'monitor_run';
  readonly outputRef: ManagedSessionDurableRef | null;
  readonly settled: boolean;
  readonly runtime: {
    readonly runtimeBindingId: string;
    readonly generation: string;
  } | null;
}

// 【補足】child_run（kind が shell で実行 ID を持つもの）と monitor_run の拡張レコードを走査し、
// KnownBackgroundRun の配列にまとめる。
function collectKnownRuns(managed: ManagedSession): KnownBackgroundRun[] {
  const runs: KnownBackgroundRun[] = [];
  for (const entry of managed.authority.extensionRecordsInDomain('child_run')) {
    const parsed = parseChildRun(entry.record);
    if (parsed.kind !== 'shell' || !parsed.run.executionCallId) continue;
    runs.push({
      executionCallId: parsed.run.executionCallId,
      domain: 'child_run',
      outputRef: parsed.outputRef,
      settled: ['settled', 'not_started_proven'].includes(
        parsed.run.execution ?? '',
      ),
      runtime: parsed.run.runtime,
    });
  }
  for (const entry of managed.authority.extensionRecordsInDomain(
    'monitor_run',
  )) {
    const parsed = parseMonitorRun(entry.record);
    if (!parsed.run.executionCallId) continue;
    runs.push({
      executionCallId: parsed.run.executionCallId,
      domain: 'monitor_run',
      outputRef: parsed.outputRef,
      settled: ['settled', 'not_started_proven'].includes(
        parsed.run.execution ?? '',
      ),
      runtime: parsed.run.runtime,
    });
  }
  return runs;
}

// 【補足】実行 ID の集合から、それらを実行している Runtime セッション ID の集合を求める。
// ジャーナルの tool.intent イベントの argsRef（managed-tool-input リソース）に、ルーティング情報
// （harnessSessionId と runtimeSessionId）が保存されているので、それを読んで自セッションのものだけ集める。
export async function resolveBackgroundRuntimeSessions(
  managed: ManagedSession,
  executionCallIds: ReadonlySet<string>,
): Promise<Set<string>> {
  const runtimeSessionIds = new Set<string>();
  if (executionCallIds.size === 0) return runtimeSessionIds;
  const sessionId = managed.authority.sessionHeader.sessionKey.sessionId;
  const sequence = managed.authority.committedSequence;
  for (const event of managed.authority.eventsInSequenceRange(1, sequence)) {
    if (event.kind !== 'tool.intent') continue;
    const callId = event.payload['executionCallId'];
    if (typeof callId !== 'string' || !executionCallIds.has(callId)) continue;
    const rawRef = event.payload['argsRef'];
    if (!rawRef || typeof rawRef !== 'object') continue;
    const ref = assertManagedSessionDurableRef(rawRef, 'background tool route');
    if (ref.kind !== 'managed-tool-input') continue;
    const route = JSON.parse(
      (await managed.resources.read(ref)).toString('utf8'),
    ) as { harnessSessionId?: unknown; runtimeSessionId?: unknown };
    if (
      route.harnessSessionId === sessionId &&
      typeof route.runtimeSessionId === 'string'
    ) {
      runtimeSessionIds.add(
        assertManagedSessionStableId(
          route.runtimeSessionId,
          'background Runtime Session',
        ),
      );
    }
  }
  return runtimeSessionIds;
}

// 【補足】再登録時に無視してよい Broker の拒否: 404/409/501/503（Runtime セッションが既に無い・準備中・
// 機能未対応など）。これらは配信回復を止めず、残りのセッションの処理を続ける。
function isIgnorableReattachRejection(cause: unknown): boolean {
  return (
    cause instanceof HostedWorkspaceBrokerRejection &&
    [404, 409, 501, 503].includes(cause.status)
  );
}

// 【補足】ステージ配信の一覧ルートが Broker にマウントされていない（501、または runtime_stage_ 以外の 404）＝
// 古い Broker でステージ機能が無い場合。このときはステージ済み配信が無いものとして扱う。
function isUnmountedStageRoute(cause: unknown): boolean {
  return (
    cause instanceof HostedWorkspaceBrokerRejection &&
    (cause.status === 501 ||
      (cause.status === 404 &&
        !String(cause.code ?? '').startsWith('runtime_stage_')))
  );
}

/**
 * Phase 3b (§4.9): waits for in-flight pushes, then detaches each Runtime
 * Session's publisher through the Broker with the Harness's final applied
 * watermark. The Broker deletes staged rows up to that point in the same
 * transaction and the worker switches the run to held, so no separate
 * ack-then-detach race exists. A refused detach fails the teardown: the
 * admission check is what keeps an incapable worker out of this path.
 *
 * 日本語
 * Phase 3b（§4.9）: 進行中のプッシュを待ってから、各 Runtime セッションのパブリッシャーを、ハーネスが最後に適用した
 * ウォーターマーク付きで Broker 経由で切り離す。Broker は同じトランザクションでその地点までのステージ行を削除し、
 * ワーカーは実行を held（保留）状態に切り替える。したがって「ack してから detach」の間の競合は存在しない。
 * detach が拒否されたら解体（teardown）を失敗させる: 対応能力の無いワーカーをこの経路に入れないのは、受け入れ（admission）チェックの役目。
 *
 * 【補足】手順: (1) publisher.quiesce() で進行中のプッシュを静止 (2) 未確定の実行を集める (3) それらの Runtime
 * セッションを特定 (4) 書き込み主体の世代と適用済みウォーターマークを添えて、各セッションで detachPublisher()。
 */
export async function detachBackgroundPublishers(
  input: BackgroundDeliveryRecoveryInput,
): Promise<void> {
  const publisher = input.lane.publisher;
  if (!publisher) return;
  await publisher.quiesce();
  const unsettled = new Set(
    collectKnownRuns(input.managed)
      .filter((run) => !run.settled)
      .map((run) => run.executionCallId),
  );
  if (unsettled.size === 0) return;
  const runtimeSessionIds = await resolveBackgroundRuntimeSessions(
    input.managed,
    unsettled,
  );
  if (runtimeSessionIds.size === 0) return;
  const writer = await input.writerOwner.owner();
  const appliedThrough = publisher.appliedWatermarks();
  const sessionKey = input.managed.authority.sessionHeader.sessionKey;
  for (const runtimeSessionId of runtimeSessionIds) {
    await new HostedWorkspaceBroker(
      input.brokerOptions,
      sessionKey,
      runtimeSessionId,
    ).detachPublisher(writer.writerGeneration, appliedThrough);
  }
}

/**
 * Phase 3b (§4.6): re-attaches the fresh Harness publisher on each Runtime
 * Session owning an unsettled background run, then drains and acknowledges
 * staged deliveries from the Broker while holding live worker pushes behind
 * the publisher's delivery gate.
 *
 * 日本語
 * Phase 3b（§4.6）: 未確定のバックグラウンド実行を持つ各 Runtime セッションに、新しいハーネスのパブリッシャーを
 * 再登録し、その後 Broker からステージ済みの配信を取り込んで確認応答する。その間、ワーカーからのライブのプッシュは
 * パブリッシャーの配信ゲートの後ろで待たせる。
 *
 * 【補足】手順:
 *   1. 既知の実行が無ければ何もしない。パブリッシャーが無ければ作る（`??=` は「null/undefined なら代入」）。
 *   2. holdDeliveries() でライブ配信を一時停止（戻り値はゲートを開ける関数）。
 *   3. 各実行の出力キャプチャ（outputRef）をパブリッシャーに復元。
 *   4. 未確定の実行がある Runtime セッションごとに registerPublisher()。ワーカーが観測を所有していれば
 *      observationBindings に束縛を記録し、観測済み実行（observedRuns）を集める。
 *   5. セッション自身をキーとした Broker でステージ済み配信を一覧し、applyStagedDeliveries() で適用・ack。
 *   6. 失敗時、この呼び出しでパブリッシャーを作った場合は閉じてレーンから外す（リスナーのリーク防止）。
 *   finally で必ずゲートを開ける（releaseGate は Promise の resolve を呼ぶだけなので 2 回呼んでも安全。
 *   ./hosted-shell-publisher.ts の holdDeliveries() 参照）。
 */
export async function reattachAndDrainBackgroundDeliveries(
  input: BackgroundDeliveryRecoveryInput,
): Promise<void> {
  const knownRuns = collectKnownRuns(input.managed);
  if (knownRuns.length === 0) return;

  const sessionKey = input.managed.authority.sessionHeader.sessionKey;
  const writer = await input.writerOwner.owner();
  const created = !input.lane.publisher;
  const publisher = (input.lane.publisher ??= new HostedShellPublisher(
    input.managed,
    input.lane.resources,
    input.lane.assertWritable,
    input.childRuns,
    input.monitors,
    () => input.lane.monitorWakeKick?.(),
  ));

  const releaseGate = publisher.holdDeliveries();
  try {
    for (const run of knownRuns) {
      publisher.restoreBackgroundCapture(
        run.executionCallId,
        run.domain,
        run.outputRef,
      );
    }

    const unsettledIds = new Set(
      knownRuns.filter((run) => !run.settled).map((run) => run.executionCallId),
    );
    const observedRuns: Record<string, number> = {};
    if (unsettledIds.size > 0) {
      const runtimeSessionIds = await resolveBackgroundRuntimeSessions(
        input.managed,
        unsettledIds,
      );
      if (runtimeSessionIds.size > 0) {
        const descriptor = await publisher.start();
        for (const runtimeSessionId of runtimeSessionIds) {
          const broker = new HostedWorkspaceBroker(
            input.brokerOptions,
            sessionKey,
            runtimeSessionId,
          );
          try {
            await broker.registerPublisher(descriptor, writer.writerGeneration);
            Object.assign(observedRuns, broker.observedRuns);
            // What dispatch records for a new run: only a worker that owns
            // the observation and still holds the run can answer its pull.
            // 新しい実行に対してディスパッチが記録する内容と同じ: 観測を所有し、まだその実行を保持しているワーカーだけが、
            // その pull（取り寄せ）に応答できる。
            if (broker.observationOwned) {
              for (const run of knownRuns) {
                if (
                  !run.settled &&
                  run.runtime &&
                  Object.hasOwn(broker.observedRuns, run.executionCallId)
                ) {
                  (input.lane.observationBindings ??= new Set()).add(
                    `${run.runtime.runtimeBindingId}@${run.runtime.generation}`,
                  );
                }
              }
            }
          } catch (cause) {
            if (!isIgnorableReattachRejection(cause)) {
              throw cause;
            }
          }
        }
      }
    }

    const stageBroker = new HostedWorkspaceBroker(
      input.brokerOptions,
      sessionKey,
      sessionKey.sessionId,
    );
    let staged: ManagedDeliveryEntry[];
    try {
      staged = await stageBroker.listStagedDeliveries(writer);
    } catch (cause) {
      if (isUnmountedStageRoute(cause)) {
        staged = [];
      } else {
        throw cause;
      }
    }
    if (staged.length > 0 || Object.keys(observedRuns).length > 0) {
      await publisher.applyStagedDeliveries(
        staged,
        observedRuns,
        (executionCallId, throughSeq) =>
          stageBroker.acknowledgeStagedDeliveries(
            writer,
            executionCallId,
            throughSeq,
          ),
      );
    }
  } catch (cause) {
    if (created) {
      // A failed load must not leak the listener this call started. Release
      // the gate first so close drains gated pushes instead of waiting on
      // them forever.
      // 失敗したロードが、この呼び出しで開始したリスナーをリークさせてはならない。close がゲートで止められたプッシュを
      // 永遠に待つのではなく排出（drain）できるよう、先にゲートを開ける。
      releaseGate();
      await publisher.close();
      input.lane.publisher = undefined;
    }
    throw cause;
  } finally {
    releaseGate();
  }
}
