/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ChatRecord,
  TurnResultRecordPayload,
} from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { SessionWriterLease } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import {
  ManagedSessionRecordError,
  assertManagedSessionDurableRef,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { ManagedSessionStoreHttpError } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  AUTOMATION_INPUT_SOURCE,
  AUTOMATION_RESOURCE_KINDS,
  AUTOMATION_RUN_INSTRUCTION,
  automationInputId,
  automationRunClaimBody,
  automationRunId,
  decodeAutomationGateOutput,
  decodeAutomationInputEnvelope,
  encodeAutomationGateOutput,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-automation-operations.js';
import { pendingSessionInputs } from './hosted-wake-intake.js';
import { settlePendingMonitorInputs } from './hosted-monitor-wake.js';
import {
  AutomationNotFoundError,
  AutomationOperationConflictError,
  AutomationQuotaError,
  AutomationGateUnsupportedError,
  AutomationRetiredError,
  AutomationRevisionStaleError,
  HostedAutomationSession,
  type HostedAutomationSessionOptions,
} from './hosted-automation-session.js';
import {
  HostedAutomationGateHeld,
  type HostedAutomationGateRequest,
  type HostedAutomationGateResult,
} from './hosted-automation-gate.js';

// 【補足】このファイルの役割: hosted-automation-session.ts の HostedAutomationSession
// （cron で定期的にモデルの Turn を起こす「オートメーション」をセッションのジャーナルに
// 記録する集約口）の単体テスト。本物の LocalManagedSessionAuthority とリソースストアを
// 一時ディレクトリ上に作り、トランスクリプト（sink）だけ配列 harness.records で代用する。
// 主な検証対象:
// - define / retire: 定義（schedule レコード）の作成・追記型の改訂・退役、冪等性、上限
// - fire: 発火で automation_run レコードと Turn 用の入力を作る。重複・古いリビジョンの扱い
// - requestCancel / settleRun / reconcileRuns: 取消・確定・再起動後の整合
// - gate: 発火前に Shell のプローブ（ゲート）を走らせ、出力があったときだけ Turn を起こす仕組み

// The H6b gates are real: both domains are enabled and the persistent mode
// is admitted, so this suite drives the hosted funnel with no enablement
// mock.
//
// 日本語
// H6b のゲートは本物を使う: 両方のドメイン（schedule / automation_run）が有効で、
// persistent モードも許可されているので、このスイートは有効化のモックなしで
// ホスト側の集約口を動かす。
// 【補足】SCHEDULE_ID は定義 ID（'asch_' + 32 桁の 16 進）、SLOT_KEY は発火 1 回を
// 識別する発生キー（occurrence key、ここでは予定時刻ベース）。
const sessionId = '550e8400-e29b-41d4-a716-446655440000';
const sessionKey = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  sessionId,
};
const SCHEDULE_ID = 'asch_0123456789abcdef0123456789abcdef';
const SLOT_KEY = 'schedule:2026-03-08T07:00:00Z';

/** Every fresh request relays a fresh operation identity. （新しい要求はそれぞれ新しい操作 ID を伴う） */
// 【補足】operationId は制御面が要求ごとに付ける冪等キー。同じ operationId の再送は
// 「リトライ」とみなされ、最初の結果がそのまま返る。新規要求のたびにこの関数で生成する。
function nextOperationId(): string {
  return randomUUID();
}

const temporaryDirectories = new Set<string>();

afterEach(async () => {
  for (const directory of temporaryDirectories) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

// 【補足】テスト用の作業環境。records はトランスクリプトの代用品で、Turn の完了状況を
// HostedAutomationSession が sink.project() 経由で読む。now は authority の時計。
interface Harness {
  readonly runtimeBaseDir: string;
  readonly transcriptPath: string;
  readonly store: LocalManagedSessionResourceStore;
  readonly records: ChatRecord[];
  now: number;
}

async function createHarness(): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-hosted-auto-'));
  temporaryDirectories.add(root);
  const runtimeBaseDir = path.join(root, 'runtime');
  const transcriptPath = path.join(root, 'chats', `${sessionId}.jsonl`);
  await fs.mkdir(runtimeBaseDir, { recursive: true });
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  return {
    runtimeBaseDir,
    transcriptPath,
    store: LocalManagedSessionResourceStore.create({
      runtimeBaseDir,
      sessionKey,
    }),
    records: [],
    now: 1_000,
  };
}

// 【補足】書き込みリースを取って authority を開き、HostedAutomationSession を組み立てて
// run を実行するヘルパー。options の create:false は既存ジャーナルの再オープン
// （= 再起動の模擬）、gate / releaseGate / shellAvailable / hooksConfigured は
// HostedAutomationSessionOptions としてそのまま渡す（指定されたものだけをスプレッドで足す）。
async function withSession<T>(
  harness: Harness,
  run: (
    automations: HostedAutomationSession,
    authority: LocalManagedSessionAuthority,
  ) => Promise<T>,
  options: { create?: boolean } & HostedAutomationSessionOptions = {},
): Promise<T> {
  const lease = await SessionWriterLease.acquire({
    runtimeBaseDir: harness.runtimeBaseDir,
    sessionId,
    transcriptPath: harness.transcriptPath,
  });
  try {
    const create =
      options.create === false
        ? undefined
        : {
            definitionRef: await harness.store.publish(
              'managed-definition',
              Buffer.from('{}', 'utf8'),
            ),
            rootSnapshotRef: await harness.store.publish(
              'managed-root',
              Buffer.from('{}', 'utf8'),
            ),
            createdBy: 'daemon',
          };
    const authority = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKey,
      ),
      sessionKey,
      cwd: '/workspace',
      version: 'test',
      resources: harness.store,
      now: () => harness.now,
      ...(create === undefined ? {} : { create }),
    });
    const automations = new HostedAutomationSession(
      {
        authority,
        resources: harness.store,
        sink: { project: async () => [...harness.records] },
      },
      sessionKey,
      {
        ...(options.gate ? { gate: options.gate } : {}),
        ...(options.releaseGate ? { releaseGate: options.releaseGate } : {}),
        ...(options.shellAvailable
          ? { shellAvailable: options.shellAvailable }
          : {}),
        ...(options.hooksConfigured
          ? { hooksConfigured: options.hooksConfigured }
          : {}),
      },
    );
    return await run(automations, authority);
  } finally {
    await lease.release().catch(() => undefined);
  }
}

// 【補足】標準のオートメーション定義（毎日 2:00 Asia/Shanghai に「Run the build.」を実行）。
const definition = {
  goal: 'Nightly build',
  cron: '0 2 * * *',
  timezone: 'Asia/Shanghai',
  prompt: 'Run the build.',
};

// 【補足】fire() の引数を作るファクトリ。definitionRevision は「どのリビジョンの定義に
// 基づく発火か」で、定義が改訂された後の古いリビジョンでの発火を試すときに変える。
function fireParams(definitionRevision = 1, occurrenceKey = SLOT_KEY) {
  return {
    scheduleId: SCHEDULE_ID,
    definitionRevision,
    occurrenceKey,
    trigger: 'scheduled' as const,
    firedAt: Date.parse('2026-03-08T07:00:05Z'),
  };
}

// 【補足】Turn の user / assistant レコード（トランスクリプトの 1 行）を作る。
// daemonPromptId に Turn ID（= オートメーション入力 ID）を入れて Turn と紐付ける。
function turnRecord(
  harness: Harness,
  turnId: string,
  type: 'user' | 'assistant',
): ChatRecord {
  return {
    uuid: randomUUID(),
    parentUuid: null,
    sessionId,
    timestamp: new Date().toISOString(),
    type,
    cwd: '/workspace',
    version: 'hosted-harness/1',
    daemonPromptId: turnId,
    message: {
      role: type === 'user' ? 'user' : 'model',
      parts: [{ text: 'x' }],
    },
  };
}

// 【補足】Turn の終了結果レコード（subtype: 'turn_result'）を作る。これが records にあると
// HostedAutomationSession は「その Turn は終わった」と判断する。
function turnResult(
  turnId: string,
  state: 'completed' | 'error' | 'cancelled',
): ChatRecord {
  const systemPayload: TurnResultRecordPayload = {
    promptId: turnId,
    state,
    stopReason: state === 'completed' ? 'end_turn' : state,
    endedAt: Date.now(),
  };
  return {
    uuid: randomUUID(),
    parentUuid: null,
    sessionId,
    timestamp: new Date().toISOString(),
    type: 'system',
    cwd: '/workspace',
    version: 'hosted-harness/1',
    subtype: 'turn_result',
    systemPayload,
  };
}

describe('hosted automation definitions', () => {
  // 【補足】特定の run だけを取り消す requestCancel() が、(1) 対象 run の cancelRequested
  // だけを true にし兄弟 run には影響しない、(2) 2 回目は何もコミットしない（冪等）、
  // (3) run は running のまま・定義も有効のまま、(4) 再オープン後も保持される、を検証する。
  it('persists a targeted cancel across reopen without retiring the schedule', async () => {
    const harness = await createHarness();
    const runId = automationRunId(SCHEDULE_ID, SLOT_KEY);
    const siblingId = automationRunId(SCHEDULE_ID, 'manual:sibling');
    await withSession(harness, async (automations, authority) => {
      await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: randomUUID(),
        definition,
      });
      await automations.fire(fireParams());
      await automations.fire(fireParams(1, 'manual:sibling'));
      await automations.requestCancel(runId);
      const before = authority.committedSequence;
      await automations.requestCancel(runId);
      expect(authority.committedSequence).toBe(before);
      expect(automations.cancelRequested(automationInputId(runId))).toBe(true);
      expect(automations.cancelRequested(automationInputId(siblingId))).toBe(
        false,
      );
      expect(automations.run(runId)?.run.state).toBe('running');
      expect(automations.schedule(SCHEDULE_ID)?.enabled).toBe(true);
    });
    await withSession(
      harness,
      async (automations) => {
        expect(automations.cancelRequested(automationInputId(runId))).toBe(
          true,
        );
        expect(automations.cancelRequested(automationInputId(siblingId))).toBe(
          false,
        );
        expect(automations.schedule(SCHEDULE_ID)?.enabled).toBe(true);
      },
      { create: false },
    );
  });

  // 【補足】Turn が自然に完了した後に取消が届いた場合、結果は settled のまま保たれ、
  // cancelRequested も立たず、何もコミットしないこと。
  it('keeps a naturally completed result when cancellation arrives later', async () => {
    const harness = await createHarness();
    await withSession(harness, async (automations, authority) => {
      await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: randomUUID(),
        definition,
      });
      const fired = await automations.fire(fireParams());
      harness.records.push(
        turnRecord(harness, fired.inputId, 'user'),
        turnResult(fired.inputId, 'completed'),
      );
      expect(
        (await automations.requestCancel(fired.run!.automationRunId)).run.state,
      ).toBe('settled');
      expect(automations.cancelRequested(fired.inputId)).toBe(false);
      const before = authority.committedSequence;
      await automations.requestCancel(fired.run!.automationRunId);
      expect(authority.committedSequence).toBe(before);
    });
  });

  // 【補足】run の claim（予約）だけがコミットされ、まだ入力が作られていない段階で取り消すと、
  // cancelled / not_started_proven になり入力は作られないこと。同じ発生キーの fire は
  // その cancelled を返し、別の発生キーなら通常どおり running になる。
  // claim は authority.commitExtensionRecord で直接仕込んでいる。
  it('cancels a claim before dispatch without admitting an input or retiring its definition', async () => {
    const harness = await createHarness();
    await withSession(harness, async (automations, authority) => {
      const opened = await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: randomUUID(),
        definition,
      });
      const claim = automationRunClaimBody({
        schedule: opened.schedule,
        occurrenceKey: SLOT_KEY,
      });
      await authority.commitExtensionRecord(
        {
          operation: 'fireRun',
          commandId: `${claim.automationRunId}:1`,
          sessionKey,
          contentDigest: 'd'.repeat(64),
        },
        { domain: 'automation_run', record: claim },
        { class: 'trusted_entry' },
      );
      const cancelled = await automations.requestCancel(claim.automationRunId);
      expect(cancelled.run).toMatchObject({
        state: 'cancelled',
        execution: 'not_started_proven',
      });
      expect(
        pendingSessionInputs(
          authority.eventsInSequenceRange(1, authority.committedSequence),
        ),
      ).toEqual([]);
      expect(automations.schedule(SCHEDULE_ID)?.enabled).toBe(true);
      expect((await automations.fire(fireParams())).run).toEqual(cancelled);
      expect(
        (await automations.fire(fireParams(1, 'manual:next'))).run!.run.state,
      ).toBe('running');
    });
  });

  // 【補足】存在しない run の取消は AutomationNotFoundError で、何も書かないこと。
  it('refuses a missing run without writing a cancellation', async () => {
    const harness = await createHarness();
    await withSession(harness, async (automations, authority) => {
      const before = authority.committedSequence;
      await expect(
        automations.requestCancel(automationRunId(SCHEDULE_ID, SLOT_KEY)),
      ).rejects.toThrow(AutomationNotFoundError);
      expect(authority.committedSequence).toBe(before);
    });
  });

  // 【補足】定義のライフサイクル全体:
  // 1. define で作成（リビジョン 1、既定値 persistent / skip / none / enabled）
  // 2. 同じ内容の define は replayed=true で何も追記しない
  // 3. 一部だけの改訂（cron と enabled）はリビジョン 2、他のフィールドとプロンプトは維持
  // 4. プロンプト変更は新しいプロンプトリソースを公開（リビジョン 3）
  // 5. retire で cancelled / 無効になり（リビジョン 4）、以後の define は AutomationRetiredError
  it('opens, revises append-only, replays unchanged content and retires', async () => {
    const harness = await createHarness();
    await withSession(harness, async (automations, authority) => {
      const opened = await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: nextOperationId(),
        definition,
      });
      expect(opened.replayed).toBe(false);
      expect(opened.revision).toBe(1);
      expect(opened.schedule.definitionRevision).toBe(1);
      expect(opened.schedule.targetSessionId).toBe(sessionId);
      expect(opened.schedule.sessionMode).toBe('persistent');
      expect(opened.schedule.overlap).toBe('skip');
      expect(opened.schedule.catchUp).toBe('none');
      expect(opened.schedule.enabled).toBe(true);
      expect(await automations.promptOf(opened.schedule)).toBe(
        'Run the build.',
      );
      // The same content again appends nothing.
      // 同じ内容をもう一度送っても何も追記しない。
      const same = await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: nextOperationId(),
        definition,
      });
      expect(same.replayed).toBe(true);
      expect(same.revision).toBe(1);
      // A partial revision keeps the prompt and the other fields.
      // 一部だけの改訂では、プロンプトとその他のフィールドは維持される。
      const revised = await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: nextOperationId(),
        definition: { cron: '30 2 * * *', enabled: false },
      });
      expect(revised.replayed).toBe(false);
      expect(revised.revision).toBe(2);
      expect(revised.schedule.definitionRevision).toBe(2);
      expect(revised.schedule.cron).toBe('30 2 * * *');
      expect(revised.schedule.enabled).toBe(false);
      expect(revised.schedule.goal).toBe('Nightly build');
      expect(revised.schedule.promptRef).toEqual(opened.schedule.promptRef);
      // A prompt change publishes a new prompt resource.
      // プロンプトを変えると、新しいプロンプトリソースが公開される。
      const reprompted = await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: nextOperationId(),
        definition: { prompt: 'Run the build and report.' },
      });
      expect(reprompted.schedule.promptRef).not.toEqual(
        opened.schedule.promptRef,
      );
      expect(await automations.promptOf(reprompted.schedule)).toBe(
        'Run the build and report.',
      );
      // Retire ends and freezes the chain.
      // 退役（retire）はチェーンを終わらせ、凍結する。
      const retired = await automations.retire(SCHEDULE_ID, nextOperationId());
      expect(retired.replayed).toBe(false);
      expect(retired.schedule.run.state).toBe('cancelled');
      expect(retired.schedule.enabled).toBe(false);
      expect(
        (await automations.retire(SCHEDULE_ID, nextOperationId())).replayed,
      ).toBe(true);
      await expect(
        automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition,
        }),
      ).rejects.toThrow(AutomationRetiredError);
      expect(authority.extensionRecord('schedule', SCHEDULE_ID)?.revision).toBe(
        4,
      );
    });
  });

  // 【補足】拒否されるべき定義を網羅: (1) 未有効の sessionMode 'per_run'（このとき
  // プロンプトも公開しない）、(2) 不正な cron（25 時）、(3) 存在しない定義の retire、
  // (4) 有効な定義が 32 件ある状態での 33 件目（AutomationQuotaError）。退役で枠が空けば
  // 作成できることも確認する。
  it('refuses what the contract and the gates refuse, and the quota', async () => {
    const harness = await createHarness();
    await withSession(harness, async (automations) => {
      const publish = vi.spyOn(harness.store, 'publish');
      await expect(
        automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: { ...definition, sessionMode: 'per_run' },
        }),
      ).rejects.toThrow(/schedule session mode per_run is not enabled/);
      // A define the mode gate refuses publishes nothing — no orphan
      // prompt body outlives it.
      //
      // 日本語
      // モードのゲートが拒否した define は何も公開しない。孤立したプロンプト本体が
      // 後に残ることはない。
      expect(
        publish.mock.calls.filter(
          ([kind]) => kind === 'managed-automation-prompt',
        ),
      ).toHaveLength(0);
      publish.mockRestore();
      await expect(
        automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: { ...definition, cron: '0 25 * * *' },
        }),
      ).rejects.toThrow(ManagedSessionRecordError);
      await expect(
        automations.retire(SCHEDULE_ID, nextOperationId()),
      ).rejects.toThrow(AutomationNotFoundError);
      for (let index = 0; index < 32; index += 1) {
        await automations.define({
          scheduleId: `asch_${index.toString(16).padStart(32, '0')}`,
          operationId: nextOperationId(),
          definition,
        });
      }
      await expect(
        automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition,
        }),
      ).rejects.toThrow(AutomationQuotaError);
      // A retired definition frees its slot.
      // 退役した定義は枠を空ける。
      await automations.retire(`asch_${'0'.repeat(32)}`, nextOperationId());
      await expect(
        automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition,
        }),
      ).resolves.toMatchObject({ revision: 1 });
    });
  });

  // 【補足】catch-up（停止中に取りこぼした発火を後で埋め合わせる方針）の検証。
  // catchUpLimit（何件まで埋め合わせるか）は catchUp='bounded' のときだけ意味を持つので:
  // - bounded 以外に変えると limit は自動で null になる
  // - bounded に戻すときは limit の指定が必須
  // - bounded のまま limit を null にする / latest に limit を付ける のは契約違反で拒否
  it('clears the catch-up limit when the policy stops being bounded', async () => {
    const harness = await createHarness();
    await withSession(harness, async (automations) => {
      const bounded = await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: nextOperationId(),
        definition: { ...definition, catchUp: 'bounded', catchUpLimit: 3 },
      });
      expect(bounded.schedule.catchUp).toBe('bounded');
      expect(bounded.schedule.catchUpLimit).toBe(3);
      // A revision that leaves bounded drops the limit by itself: the
      // contract pins the limit to bounded, and the caller named none.
      //
      // 日本語
      // bounded から離れる改訂では limit が自動的に外れる: 契約上 limit は bounded に
      // 結び付いており、呼び出し側は limit を指定していないから。
      const none = await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: nextOperationId(),
        definition: { catchUp: 'none' },
      });
      expect(none.revision).toBe(2);
      expect(none.schedule.catchUp).toBe('none');
      expect(none.schedule.catchUpLimit).toBeNull();
      // Back to bounded needs the limit named again.
      // bounded に戻すには、limit をもう一度指定する必要がある。
      await expect(
        automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: { catchUp: 'bounded' },
        }),
      ).rejects.toThrow(ManagedSessionRecordError);
      const again = await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: nextOperationId(),
        definition: { catchUp: 'bounded', catchUpLimit: 5 },
      });
      expect(again.revision).toBe(3);
      expect(again.schedule.catchUpLimit).toBe(5);
      // Under bounded the limit is kept unless the caller names one; an
      // explicit null there, or a limit under latest, is the contract's
      // refusal, not a silent rewrite.
      //
      // 日本語
      // bounded の下では、呼び出し側が指定しない限り limit は維持される。そこで明示的に
      // null を渡したり、latest に limit を付けたりするのは契約による拒否であって、
      // 黙って書き換えることはしない。
      expect(
        (
          await automations.define({
            scheduleId: SCHEDULE_ID,
            operationId: nextOperationId(),
            definition: { goal: 'Nightly build' },
          })
        ).replayed,
      ).toBe(true);
      await expect(
        automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: { catchUpLimit: null },
        }),
      ).rejects.toThrow(ManagedSessionRecordError);
      await expect(
        automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: { catchUp: 'latest', catchUpLimit: 2 },
        }),
      ).rejects.toThrow(ManagedSessionRecordError);
      const latest = await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: nextOperationId(),
        definition: { catchUp: 'latest' },
      });
      expect(latest.revision).toBe(4);
      expect(latest.schedule.catchUpLimit).toBeNull();
    });
  });

  // 【補足】operationId による冪等性の検証。同じ operationId のリトライには「その操作が
  // 最初にコミットした時点の結果」を返し、その後に他の操作で進んだ最新状態は返さない。
  // 退役後に元の作成操作がリトライされても、チェーンを再開しない。
  it('answers a retried mutation with its original result, never the moved chain', async () => {
    const harness = await createHarness();
    await withSession(harness, async (automations, authority) => {
      const createOp = randomUUID();
      const opened = await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: createOp,
        definition,
      });
      expect(opened.revision).toBe(1);
      const moved = await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: randomUUID(),
        definition: { cron: '15 3 * * *' },
      });
      expect(moved.revision).toBe(2);
      // The Harness committed the create, its answer was lost, and the
      // control plane re-drives it: the retry answers revision 1 with the
      // revision-1 record, and the second request's revision stays put.
      //
      // 日本語
      // Harness は作成をコミットしたがその応答が失われ、制御面が再駆動する: リトライには
      // リビジョン 1 のレコードでリビジョン 1 と答え、2 つ目の要求によるリビジョンは
      // そのまま残る。
      const retried = await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: createOp,
        definition,
      });
      expect(retried.replayed).toBe(true);
      expect(retried.revision).toBe(1);
      expect(retried.schedule.definitionRevision).toBe(1);
      expect(retried.schedule.cron).toBe(definition.cron);
      expect(retried.schedule.promptRef).toEqual(opened.schedule.promptRef);
      const chain = automations.schedule(SCHEDULE_ID)!;
      expect(chain.definitionRevision).toBe(2);
      expect(chain.cron).toBe('15 3 * * *');
      expect(authority.extensionRecord('schedule', SCHEDULE_ID)?.revision).toBe(
        2,
      );
      // A retried retire answers its own cancel revision, once.
      // retire のリトライは、自分が作った取消リビジョンで答える（作るのは 1 回だけ）。
      const retireOp = randomUUID();
      const retired = await automations.retire(SCHEDULE_ID, retireOp);
      expect(retired.replayed).toBe(false);
      const retriedRetire = await automations.retire(SCHEDULE_ID, retireOp);
      expect(retriedRetire.replayed).toBe(true);
      expect(retriedRetire.revision).toBe(retired.revision);
      expect(retriedRetire.schedule.run.state).toBe('cancelled');
      // The lost-answer retry of the original create still answers its
      // first revision — it never re-opens the retired chain.
      //
      // 日本語
      // 応答を失った元の作成操作のリトライは、依然として最初のリビジョンで答える。
      // 退役したチェーンを再び開くことはない。
      const afterRetire = await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: createOp,
        definition,
      });
      expect(afterRetire.replayed).toBe(true);
      expect(afterRetire.revision).toBe(1);
      expect(authority.extensionRecord('schedule', SCHEDULE_ID)?.revision).toBe(
        3,
      );
    });
  });

  // 【補足】上と同じ冪等性が、プロセス再起動（再オープン）をまたいでも成り立つこと。
  // operationId とその結果はメモリではなくジャーナルから引かれる。
  it('replays a retried mutation after a reopen', async () => {
    const harness = await createHarness();
    const createOp = randomUUID();
    await withSession(harness, async (automations) => {
      await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: createOp,
        definition,
      });
    });
    await withSession(
      harness,
      async (automations) => {
        await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: randomUUID(),
          definition: { cron: '45 4 * * *' },
        });
        // A retry of the create relayed before the restart still answers
        // the first revision and moves nothing.
        //
        // 日本語
        // 再起動前に中継された作成操作のリトライは、依然として最初のリビジョンで答え、
        // 何も動かさない。
        const retried = await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: createOp,
          definition,
        });
        expect(retried.replayed).toBe(true);
        expect(retried.revision).toBe(1);
        expect(retried.schedule.definitionRevision).toBe(1);
        expect(automations.schedule(SCHEDULE_ID)?.definitionRevision).toBe(2);
      },
      { create: false },
    );
  });

  // 【補足】define の時点で「発火時に作る最終的な入力（定型の説明文で包んだプロンプト）が
  // リソース上限に収まるか」を先に検査すること。定義は通ったのに発火のたびに失敗する、
  // という状況を防ぐため。収まらなければ何もコミットしない。
  it('refuses a definition whose final execution input cannot be published', async () => {
    const harness = await createHarness();
    await withSession(harness, async (automations, authority) => {
      const before = authority.committedSequence;
      // A 64 KiB ASCII prompt admits itself, but the wrapped input the
      // fire would publish already exceeds the inline resource bound.
      //
      // 日本語
      // 64 KiB の ASCII プロンプトはそれ単体では受け付けられるが、発火時に公開する
      // 包まれた入力は既にインラインリソースの上限を超える。
      await expect(
        automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: {
            ...definition,
            prompt: 'x'.repeat(64 * 1024),
          },
        }),
      ).rejects.toThrow(/final execution input would exceed/);
      // A newline-only prompt of 33 KiB escapes past it, too.
      // 改行だけの 33 KiB のプロンプトも、JSON エスケープ（\n で 2 バイト）で上限を超える。
      await expect(
        automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: {
            ...definition,
            prompt: '\n'.repeat(33_792),
          },
        }),
      ).rejects.toThrow(/final execution input would exceed/);
      expect(automations.schedule(SCHEDULE_ID)).toBeUndefined();
      expect(authority.committedSequence).toBe(before);
      // A prompt that carries the wrapping defines and fires.
      // 包んでも収まるプロンプトなら、定義も発火もできる。
      await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: nextOperationId(),
        definition: { ...definition, prompt: 'x'.repeat(48 * 1024) },
      });
      const fired = await automations.fire(fireParams());
      expect(fired.run!.run.execution).toBe('dispatch_started');
    });
  });

  // 【補足】新しい operationId で「既にコミット済みと同じ内容」を要求した場合（no-op）でも、
  // その要求を受け付けた事実を 'operation.replayed' イベントとしてコミットする（honor）。
  // そうしておけば、後でチェーンが進んだ後にその operationId がリトライされても、
  // 当時の結果（リビジョン 1）を正しく返せる。退役後の重複 retire も同様で、再オープン後も有効。
  it('commits a no-op honor, and answers its retry after the chain moved', async () => {
    const harness = await createHarness();
    const noopOp = randomUUID();
    await withSession(harness, async (automations, authority) => {
      await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: randomUUID(),
        definition,
      });
      // A new key asking exactly what is committed appends nothing, but
      // the honor itself is committed: its retry answers it, whatever the
      // chain does since.
      //
      // 日本語
      // コミット済みとまったく同じことを求める新しいキーは何も追記しないが、それを
      // 受け付けたこと（honor）自体はコミットされる。その後チェーンがどう動いても、
      // そのリトライには当時の結果で答える。
      const before = authority.committedSequence;
      const honored = await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: noopOp,
        definition,
      });
      expect(honored.replayed).toBe(true);
      expect(honored.revision).toBe(1);
      expect(
        authority
          .eventsInSequenceRange(before + 1, authority.committedSequence)
          .map((event) => event.kind),
      ).toEqual(['operation.replayed']);
      await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: randomUUID(),
        definition: { cron: '10 5 * * *' },
      });
      const retried = await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: noopOp,
        definition,
      });
      expect(retried.replayed).toBe(true);
      expect(retried.revision).toBe(1);
      expect(retried.schedule.definitionRevision).toBe(1);
      expect(retried.schedule.cron).toBe(definition.cron);
      expect(automations.schedule(SCHEDULE_ID)?.definitionRevision).toBe(2);
      expect(automations.schedule(SCHEDULE_ID)?.cron).toBe('10 5 * * *');
      // The marker and the moved chain are all that committed since.
      // それ以降にコミットされたのは、受付マーカーと進んだチェーンの 2 件だけ。
      expect(authority.committedSequence).toBe(before + 2);
      // A no-op retire on a frozen chain honors the same way.
      // 凍結済みチェーンへの何もしない retire も、同じように受付を記録する。
      const beforeRetire = authority.committedSequence;
      const retired = await automations.retire(SCHEDULE_ID, randomUUID());
      expect(retired.replayed).toBe(false);
      const again = await automations.retire(SCHEDULE_ID, randomUUID());
      expect(again.replayed).toBe(true);
      expect(
        authority
          .eventsInSequenceRange(beforeRetire + 1, authority.committedSequence)
          .map((event) => event.kind),
      ).toEqual(['domain.committed', 'operation.replayed']);
    });
    // The honored replay survives a reopen, over the moved chain.
    // 受付済みのリプレイは、チェーンが進んだ後でも再オープンをまたいで有効。
    await withSession(
      harness,
      async (automations) => {
        const retried = await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: noopOp,
          definition,
        });
        expect(retried.replayed).toBe(true);
        expect(retried.schedule.cron).toBe(definition.cron);
        expect(automations.schedule(SCHEDULE_ID)?.run.state).toBe('cancelled');
      },
      { create: false },
    );
  });

  // 【補足】同じ operationId を「別の定義」や「別の内容」に使い回すと
  // AutomationOperationConflictError になり、チェーンは変わらないこと。
  // 冪等キーの誤用（クライアントのバグ）を黙って通さないための検証。
  it('refuses a replay naming another target or another content', async () => {
    const harness = await createHarness();
    await withSession(harness, async (automations, authority) => {
      const otherId = `asch_${'f'.repeat(32)}`;
      const retireOp = randomUUID();
      await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: randomUUID(),
        definition,
      });
      await automations.define({
        scheduleId: otherId,
        operationId: randomUUID(),
        definition,
      });
      await automations.retire(SCHEDULE_ID, retireOp);
      // The same operation identity against another definition is a
      // conflict: it cannot be answered with the first one's cancel.
      //
      // 日本語
      // 同じ操作 ID を別の定義に向けると衝突になる: 最初の定義の取消結果で答えることはできない。
      await expect(automations.retire(otherId, retireOp)).rejects.toThrow(
        AutomationOperationConflictError,
      );
      expect(automations.schedule(otherId)?.run.state).toBe('admitted');
      // A define under one identity commits; the same identity with
      // another body conflicts, the chain untouched.
      //
      // 日本語
      // ある ID での define はコミットされる。同じ ID で別の本文を送ると衝突し、
      // チェーンには手を付けない。
      const defineOp = randomUUID();
      const committed = await automations.define({
        scheduleId: otherId,
        operationId: defineOp,
        definition: { goal: 'Pinned goal' },
      });
      expect(committed.replayed).toBe(false);
      const before = authority.committedSequence;
      await expect(
        automations.define({
          scheduleId: otherId,
          operationId: defineOp,
          definition: { cron: '20 6 * * *' },
        }),
      ).rejects.toThrow(AutomationOperationConflictError);
      expect(authority.committedSequence).toBe(before);
      expect(automations.schedule(otherId)?.definitionRevision).toBe(2);
      await expect(
        automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: defineOp,
          definition,
        }),
      ).rejects.toThrow(AutomationOperationConflictError);
      // The honest retry of the pinned goal answers its revision.
      // 正しい内容（同じ goal）でのリトライには、そのリビジョンで答える。
      const honest = await automations.define({
        scheduleId: otherId,
        operationId: defineOp,
        definition: { goal: 'Pinned goal' },
      });
      expect(honest.replayed).toBe(true);
      expect(honest.schedule.goal).toBe('Pinned goal');
    });
  });

  // 【補足】リトライの応答に入る revision は「その定義レコード自身のリビジョン」であり、
  // schedule ドメイン全体の通し番号（domainRecord の revision）ではないこと。
  it('answers a retried mutation with the record revision, not the domain counter', async () => {
    const harness = await createHarness();
    await withSession(harness, async (automations, authority) => {
      const createA = randomUUID();
      await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: createA,
        definition,
      });
      // A second definition moves the per-domain counter away from the
      // first record's own revision.
      //
      // 日本語
      // 2 つ目の定義によって、ドメイン単位のカウンターが最初のレコード自身の
      // リビジョンとずれる。
      await automations.define({
        scheduleId: `asch_${'e'.repeat(32)}`,
        operationId: randomUUID(),
        definition,
      });
      expect(authority.domainRecord('schedule')?.revision).toBe(2);
      const retried = await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: createA,
        definition,
      });
      expect(retried.replayed).toBe(true);
      expect(retried.revision).toBe(1);
    });
  });

  // 【補足】define に使った operationId で retire を呼ぶと衝突として拒否し、定義を
  // 取り消さないこと（再オープン後も同じ）。1 つの冪等キーは 1 つの操作にしか使えない。
  it('refuses a mutation retried under the other operation kind with the same identity', async () => {
    const harness = await createHarness();
    const createOp = randomUUID();
    await withSession(harness, async (automations, authority) => {
      await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: createOp,
        definition,
      });
      // One idempotency key is one operation on the public surface: the
      // same identity under the other kind conflicts, never retires.
      //
      // 日本語
      // 公開インターフェース上、1 つの冪等キーは 1 つの操作に対応する: 同じ ID を
      // 別の種類の操作に使うと衝突になり、退役は決して起きない。
      await expect(
        automations.retire(SCHEDULE_ID, createOp),
      ).rejects.toBeInstanceOf(AutomationOperationConflictError);
      expect(automations.schedule(SCHEDULE_ID)?.run.state).not.toBe(
        'cancelled',
      );
      expect(authority.extensionRecord('schedule', SCHEDULE_ID)?.revision).toBe(
        1,
      );
    });
    await withSession(
      harness,
      async (automations, authority) => {
        // Across a reopen the journal still holds the operation, so a
        // control plane that lost its own command row sees the same
        // refusal instead of cancelling the definition.
        //
        // 日本語
        // 再オープンをまたいでもジャーナルはその操作を保持しているので、自分のコマンド行を
        // 失った制御面も、定義を取り消してしまう代わりに同じ拒否を受け取る。
        await expect(
          automations.retire(SCHEDULE_ID, createOp),
        ).rejects.toBeInstanceOf(AutomationOperationConflictError);
        expect(
          authority.extensionRecord('schedule', SCHEDULE_ID)?.revision,
        ).toBe(1);
        const retried = await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: createOp,
          definition,
        });
        expect(retried.replayed).toBe(true);
        expect(retried.revision).toBe(1);
      },
      { create: false },
    );
  });

  // 【補足】リトライ時の内容照合でリソースストアの読み取りが失敗（503）した場合、
  // それを「内容が違う＝衝突」と誤判定せず、ストアのエラーのまま上に伝えること。
  // harness.store.read を一時的に差し替えて障害を注入し、finally で元に戻している。
  it('lets a store fault through a replay content check as itself, never a conflict', async () => {
    const harness = await createHarness();
    const createOp = randomUUID();
    await withSession(harness, async (automations) => {
      const opened = await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: createOp,
        definition,
      });
      const promptResourceId = opened.schedule.promptRef.resourceId;
      const read = harness.store.read.bind(harness.store);
      harness.store.read = async (ref) => {
        if (ref.resourceId === promptResourceId) {
          throw new ManagedSessionStoreHttpError(
            503,
            'store_unavailable',
            'store down',
          );
        }
        return read(ref);
      };
      try {
        // The retry cannot re-read the committed prompt: infrastructure —
        // the store's own 503 travels upward, never a conflict.
        //
        // 日本語
        // リトライはコミット済みのプロンプトを読み直せない。これはインフラの問題なので、
        // ストア自身の 503 がそのまま上に伝わり、衝突にはならない。
        await expect(
          automations.define({
            scheduleId: SCHEDULE_ID,
            operationId: createOp,
            definition,
          }),
        ).rejects.toBeInstanceOf(ManagedSessionStoreHttpError);
      } finally {
        harness.store.read = read;
      }
      const retried = await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: createOp,
        definition,
      });
      expect(retried.replayed).toBe(true);
      expect(retried.revision).toBe(1);
    });
  });
});

// 【補足】発火（fire）と実行（automation_run）のテスト群。run の典型的な状態遷移:
// claim（予約, admitted）→ dispatch_started（入力と wake をコミット済み, running）→
// Turn の結果に応じて settled / failed / cancelled。
describe('hosted automation runs', () => {
  // 【補足】fire 1 回で 4 イベント（run の claim と dispatch の domain.committed ×2、
  // input.accepted、wake.requested）がコミットされ、入力エンベロープが契約どおりに
  // decode できる（定型文 + 元プロンプト）こと。同じ発生キーの再 fire は何も足さず、
  // 別の発生キー（manual）は別の run になる。
  it('fires one run with its input and wake, and replays the occurrence', async () => {
    const harness = await createHarness();
    await withSession(harness, async (automations, authority) => {
      await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: nextOperationId(),
        definition,
      });
      const before = authority.committedSequence;
      const fired = await automations.fire(fireParams());
      const runId = automationRunId(SCHEDULE_ID, SLOT_KEY);
      expect(fired.replayed).toBe(false);
      expect(fired.run!.automationRunId).toBe(runId);
      expect(fired.run!.run.state).toBe('running');
      expect(fired.run!.run.execution).toBe('dispatch_started');
      expect(fired.inputId).toBe(automationInputId(runId));
      const events = authority.eventsInSequenceRange(
        before + 1,
        authority.committedSequence,
      );
      expect(events.map((event) => event.kind)).toEqual([
        'domain.committed',
        'domain.committed',
        'input.accepted',
        'wake.requested',
      ]);
      const [pending] = pendingSessionInputs(events);
      expect(pending?.source).toBe(AUTOMATION_INPUT_SOURCE);
      expect(pending?.turnId).toBe(fired.inputId);
      // The committed envelope decodes under its own contract, so the
      // journal's input is one any conforming reader can take.
      //
      // 日本語
      // コミット済みのエンベロープは自身の契約に従って decode できるので、ジャーナル上の
      // 入力は、契約に準拠したどの読み手でも扱える。
      const envelope = decodeAutomationInputEnvelope(
        await harness.store.read(
          assertManagedSessionDurableRef(
            pending!.contentRef,
            'automation input contentRef',
          ),
        ),
      );
      expect(envelope.automationRunId).toBe(fired.run!.automationRunId);
      expect(envelope.scheduleId).toBe(SCHEDULE_ID);
      expect(envelope.definitionRevision).toBe(1);
      expect(envelope.firedAt).toBe(fireParams().firedAt);
      expect(envelope.occurrenceKey).toBe(SLOT_KEY);
      expect(envelope.trigger).toBe('scheduled');
      expect(envelope.text).toContain('Scheduled automation: Nightly build');
      expect(envelope.text).toContain(`Automation ID: ${SCHEDULE_ID}`);
      expect(envelope.text).toContain(AUTOMATION_RUN_INSTRUCTION);
      expect(envelope.text.endsWith('Run the build.')).toBe(true);
      // The same occurrence again is the committed run, nothing new.
      // 同じ発生をもう一度発火すると、コミット済みの run が返り、新しいものは何も無い。
      const again = await automations.fire(fireParams());
      expect(again.replayed).toBe(true);
      expect(again.run).toEqual(fired.run);
      expect(authority.committedSequence).toBe(before + 4);
      // Another occurrence is another run; a manual one keys by command.
      // 別の発生は別の run になる。手動（manual）の発火はコマンドごとのキーで区別される。
      const manual = await automations.fire({
        ...fireParams(1, 'manual:key-1'),
        trigger: 'manual',
      });
      expect(manual.run!.automationRunId).toBe(
        automationRunId(SCHEDULE_ID, 'manual:key-1'),
      );
      expect(automations.runs()).toHaveLength(2);
    });
  });

  // 【補足】claim のコミット直後（入力と wake を書く前）にクラッシュした状況を、claim を
  // 直接コミットして再現する。次の fire は replayed=true で、残りの dispatch・入力・wake の
  // 3 イベントだけを補ってコミットすること（claim を二重に作らない）。
  it('completes a dispatch a crash left out, from the committed claim', async () => {
    const harness = await createHarness();
    await withSession(harness, async (automations, authority) => {
      const opened = await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: nextOperationId(),
        definition,
      });
      const claim = automationRunClaimBody({
        schedule: opened.schedule,
        occurrenceKey: SLOT_KEY,
      });
      await authority.commitExtensionRecord(
        {
          operation: 'fireRun',
          commandId: `${claim.automationRunId}:1`,
          sessionKey,
          contentDigest: 'd'.repeat(64),
        },
        { domain: 'automation_run', record: claim },
        { class: 'trusted_entry' },
      );
      const before = authority.committedSequence;
      const fired = await automations.fire(fireParams());
      expect(fired.replayed).toBe(true);
      expect(fired.run!.run.execution).toBe('dispatch_started');
      expect(
        authority
          .eventsInSequenceRange(before + 1, authority.committedSequence)
          .map((event) => event.kind),
      ).toEqual(['domain.committed', 'input.accepted', 'wake.requested']);
    });
  });

  // 【補足】fire の拒否ケース: 定義が無い（NotFound）、存在しない新しいリビジョン指定
  // （RevisionStale）、scheduled トリガーに webhook 形式の発生キー（契約違反）、
  // 無効化（enabled:false）されたリビジョン、退役済み定義（Retired）。どれも run を作らない。
  it('refuses a stale revision, a retired or missing definition', async () => {
    const harness = await createHarness();
    await withSession(harness, async (automations) => {
      await expect(automations.fire(fireParams())).rejects.toThrow(
        AutomationNotFoundError,
      );
      await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: nextOperationId(),
        definition,
      });
      await expect(automations.fire(fireParams(2))).rejects.toThrow(
        AutomationRevisionStaleError,
      );
      await expect(
        automations.fire(fireParams(1, 'webhook:e-1')),
      ).rejects.toThrow(ManagedSessionRecordError);
      await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: nextOperationId(),
        definition: { enabled: false },
      });
      await expect(automations.fire(fireParams(1))).rejects.toThrow(
        /revision 1 admits nothing/,
      );
      await automations.retire(SCHEDULE_ID, nextOperationId());
      await expect(automations.fire(fireParams(3))).rejects.toThrow(
        AutomationRetiredError,
      );
      expect(automations.runs()).toHaveLength(0);
    });
  });

  // 【補足】発火後に定義が改訂・退役されても、同じ発生キー・当時のリビジョンでの再 fire は
  // コミット済みの run を返す（スキャナーの再駆動を拒否しない）。一方、古いリビジョンでの
  // 「新しい」発生は stale として拒否し、退役後の新しい手動発火も拒否する。
  it('replays a dispatched run after its definition moved or retired', async () => {
    const harness = await createHarness();
    await withSession(harness, async (automations, authority) => {
      await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: nextOperationId(),
        definition,
      });
      const fired = await automations.fire(fireParams());
      await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: nextOperationId(),
        definition: { goal: 'Moved' },
      });
      const sequence = authority.committedSequence;
      // A scanner re-driving its claim names the revision it pinned: the
      // committed run answers; nothing is refused, nothing appended.
      //
      // 日本語
      // claim を再駆動するスキャナーは自分が固定したリビジョンを指定する: コミット済みの
      // run が答え、何も拒否されず、何も追記されない。
      const moved = await automations.fire(fireParams(1));
      expect(moved.replayed).toBe(true);
      expect(moved.run).toEqual(fired.run);
      expect(authority.committedSequence).toBe(sequence);
      // A new occurrence at the old revision is still stale.
      // 古いリビジョンでの新しい発生は、やはり古い（stale）として拒否される。
      await expect(
        automations.fire(fireParams(1, 'schedule:2026-03-09T07:00:00Z')),
      ).rejects.toThrow(AutomationRevisionStaleError);
      await automations.retire(SCHEDULE_ID, nextOperationId());
      const retired = await automations.fire(fireParams(1));
      expect(retired.replayed).toBe(true);
      expect(retired.run).toEqual(fired.run);
      await expect(
        automations.fire({
          ...fireParams(3, 'manual:late'),
          trigger: 'manual',
        }),
      ).rejects.toThrow(AutomationRetiredError);
      expect(automations.runs()).toHaveLength(1);
    });
  });

  // 【補足】Turn が結果を残さずに止まった（クラッシュ等で成否不明）とき、
  // settleRunFailedUnknown() が run を failed / outcome_unknown として 1 回だけ確定させること。
  // 以後の再呼び出し・settleRun・reconcileRuns は何もコミットせず、実行枠が即座に空いて
  // 次の発生を発火できる（【推測】overlap='skip' では実行中の run があると次を発火しないため、
  // 確定しないままだと定義が止まってしまう）。
  // 【補足】呼び出し元は wake-recovery.ts（ファイル冒頭の説明より）。
  it('fails a run whose turn stopped unproven, once, with execution unknown', async () => {
    const harness = await createHarness();
    await withSession(harness, async (automations, authority) => {
      await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: nextOperationId(),
        definition,
      });
      const fired = await automations.fire(fireParams());
      const before = authority.committedSequence;
      const failed = await automations.settleRunFailedUnknown(fired.inputId);
      expect(failed?.run.state).toBe('failed');
      expect(failed?.run.execution).toBe('outcome_unknown');
      expect(failed?.automationRunId).toBe(fired.run!.automationRunId);
      expect(
        authority
          .eventsInSequenceRange(before + 1, authority.committedSequence)
          .map((event) => event.kind),
      ).toEqual(['domain.committed']);
      // Terminal and idempotent: calling again, reconciling, or reading the
      // turn result commits nothing more.
      //
      // 日本語
      // 終端かつ冪等: もう一度呼んでも、整合処理をしても、Turn の結果を読んでも、
      // それ以上は何もコミットしない。
      expect(
        await automations.settleRunFailedUnknown(fired.inputId),
      ).toBeUndefined();
      expect(await automations.settleRun(fired.inputId)).toBeUndefined();
      expect(await automations.reconcileRuns()).toEqual([]);
      expect(authority.committedSequence).toBe(before + 1);
      // The slot frees at once: the definition fires its next occurrence.
      // 枠はすぐに空く: 定義は次の発生を発火できる。
      const next = await automations.fire(
        fireParams(1, 'schedule:2026-03-08T07:01:00Z'),
      );
      expect(next.run!.run.state).toBe('running');
    });
  });

  // 【補足】claim だけコミットされた後に定義が退役した場合、次の fire はその claim を
  // cancelled / not_started_proven で終わらせ（1 イベントのみ）、入力も wake も作らないこと。
  it('ends a claim its definition retired under as cancelled, never started', async () => {
    const harness = await createHarness();
    await withSession(harness, async (automations, authority) => {
      const opened = await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: nextOperationId(),
        definition,
      });
      const claim = automationRunClaimBody({
        schedule: opened.schedule,
        occurrenceKey: SLOT_KEY,
      });
      await authority.commitExtensionRecord(
        {
          operation: 'fireRun',
          commandId: `${claim.automationRunId}:1`,
          sessionKey,
          contentDigest: 'd'.repeat(64),
        },
        { domain: 'automation_run', record: claim },
        { class: 'trusted_entry' },
      );
      await automations.retire(SCHEDULE_ID, nextOperationId());
      const before = authority.committedSequence;
      const ended = await automations.fire(fireParams());
      expect(ended.replayed).toBe(true);
      expect(ended.run!.run.state).toBe('cancelled');
      expect(ended.run!.run.execution).toBe('not_started_proven');
      // One settle revision, no input, no wake: nothing of this
      // occurrence ever reached a turn.
      //
      // 日本語
      // 確定リビジョンが 1 つだけで、入力も wake も無い: この発生は一度も Turn に届いていない。
      expect(
        authority
          .eventsInSequenceRange(before + 1, authority.committedSequence)
          .map((event) => event.kind),
      ).toEqual(['domain.committed']);
      expect(
        pendingSessionInputs(
          authority.eventsInSequenceRange(1, authority.committedSequence),
        ),
      ).toEqual([]);
      // Asked again: the ended run, nothing more.
      // もう一度要求されても、終了した run を返すだけでそれ以上は何もしない。
      expect((await automations.fire(fireParams())).run).toEqual(ended.run);
      expect(authority.committedSequence).toBe(before + 1);
    });
  });

  // 【補足】Turn の結果（records 上の turn_result）から run を確定させる 2 つの経路を検証:
  // (a) Turn 終了時に呼ばれる settleRun(turnId)、(b) セッションを開いたときの
  // reconcileRuns()（取りこぼしの回収）。どちらも 1 回だけ確定し、重複しないこと。
  it('settles a run from its turn result, once, on the settle path and on open', async () => {
    const harness = await createHarness();
    const runId = automationRunId(SCHEDULE_ID, SLOT_KEY);
    const turnId = automationInputId(runId);
    await withSession(harness, async (automations) => {
      await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: nextOperationId(),
        definition,
      });
      await automations.fire(fireParams());
      // Nothing settled yet.
      // まだ何も確定していない（turn_result が無い）。
      expect(await automations.settleRun(turnId)).toBeUndefined();
      harness.records.push(
        turnRecord(harness, turnId, 'user'),
        turnRecord(harness, turnId, 'assistant'),
        turnResult(turnId, 'completed'),
      );
      const settled = await automations.settleRun(turnId);
      expect(settled?.run.state).toBe('settled');
      expect(settled?.run.execution).toBe('settled');
      expect(await automations.settleRun(turnId)).toBeUndefined();
      expect(await automations.reconcileRuns()).toEqual([]);
    });
    // A second run whose settle revision was lost reconciles on open.
    // 確定リビジョンを失った 2 つ目の run は、オープン時の整合処理で確定される。
    // 【補足】settleRun を呼ばずにセッションを閉じ、次のオープンで reconcileRuns() が
    // error の turn_result を見つけて failed に確定させる。
    const secondKey = 'schedule:2026-03-09T06:30:00Z';
    const secondTurn = automationInputId(
      automationRunId(SCHEDULE_ID, secondKey),
    );
    await withSession(
      harness,
      async (automations) => {
        await automations.fire(fireParams(1, secondKey));
        harness.records.push(
          turnRecord(harness, secondTurn, 'user'),
          turnResult(secondTurn, 'error'),
        );
      },
      { create: false },
    );
    await withSession(
      harness,
      async (automations) => {
        expect(await automations.reconcileRuns()).toEqual([
          automationRunId(SCHEDULE_ID, secondKey),
        ]);
        const run = automations.run(automationRunId(SCHEDULE_ID, secondKey));
        expect(run?.run.state).toBe('failed');
        expect(run?.run.execution).toBe('settled');
        expect(await automations.reconcileRuns()).toEqual([]);
      },
      { create: false },
    );
  });

  // 【補足】セッションを閉じる経路（settlePendingMonitorInputs, hosted-monitor-wake.ts）が
  // モデルを呼ばずに保留中の入力を片付けた場合、対応する run は reconcileRuns() で
  // cancelled / not_started_proven になること。sources にオートメーションの入力ソースを
  // 含めないと、その入力には手を付けない（0 件）ことも確認する。
  // `sink as never` は型検査を黙らせるためのテスト専用のキャスト。
  it('ends a run whose input the close path settled model-free', async () => {
    const harness = await createHarness();
    const runId = automationRunId(SCHEDULE_ID, SLOT_KEY);
    await withSession(harness, async (automations, authority) => {
      await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: nextOperationId(),
        definition,
      });
      await automations.fire(fireParams());
      const sink = {
        project: async () => [...harness.records],
        write: async (record: ChatRecord) => {
          harness.records.push(record);
        },
      };
      expect(
        await settlePendingMonitorInputs({
          authority,
          sink: sink as never,
          sessionId,
          cwd: '/workspace',
          sources: ['monitor', AUTOMATION_INPUT_SOURCE],
        }),
      ).toBe(1);
      expect(await automations.reconcileRuns()).toEqual([runId]);
      const run = automations.run(runId);
      expect(run?.run.state).toBe('cancelled');
      expect(run?.run.execution).toBe('not_started_proven');
      // Without the automation source, the close path leaves it alone.
      // オートメーションのソースを指定しなければ、閉じる経路はその入力に手を付けない。
      expect(
        await settlePendingMonitorInputs({
          authority,
          sink: sink as never,
          sessionId,
          cwd: '/workspace',
        }),
      ).toBe(0);
    });
  });
});

/** Hands each probe the next scripted result and records what it was asked. （各プローブに台本どおりの次の結果を返し、何を要求されたかを記録する） */
// 【補足】ゲート実行関数（gate runner）のテスト用フェイク。results を先頭から 1 つずつ返し、
// 台本が尽きたのに呼ばれたら例外を投げる（＝想定外のプローブを検出できる）。
// calls を見れば「何回・どの引数でプローブされたか」を検証できる。
function scriptedGate(results: HostedAutomationGateResult[]) {
  const calls: HostedAutomationGateRequest[] = [];
  const runner = async (request: HostedAutomationGateRequest) => {
    calls.push(request);
    const next = results.shift();
    if (next === undefined) throw new Error('unscripted gate probe');
    return next;
  };
  return { runner, calls };
}

// 【補足】ゲート付きの定義。発火のたびに Shell コマンド './probe.sh --gate' を先に実行し
// （プローブ）、標準出力があったときだけ Turn を起こしてその出力をモデルに渡す。
const gated = { ...definition, gate: './probe.sh --gate' };

// 【補足】ゲート（発火前プローブ）のテスト群。プローブ結果の種類:
// quiet（出力なし→Turn を起こさない）/ output（出力あり→run を作り出力を渡す）/
// failed / blocked / unknown（いずれも run を作らず結果だけ返す）。
// プローブはランタイム上の派生 Session で動くため、その解放（releaseGate）の
// 「借り（owed release）」の管理も検証対象になる。
describe('hosted automation gates', () => {
  // 【補足】解放できなかったプローブ Session の「借り」を記録するキャッシュには上限
  // （OWED_GATE_RELEASES_LIMIT = 1024）がある。1025 件失敗させて 1 件あふれさせると、
  // 後で 1024 件は解放されるが、あふれた分は追跡できないので hasPendingGateReleases が
  // true のまま残る（＝借りを忘れずに「不明な借りがある」と報告し続ける）ことを検証する。
  // 【補足】hasPendingGateReleases は session-suspension.ts が参照する（セッション停止判断用）。
  it('retains unknown release debt after the release-key cache overflows', async () => {
    const harness = await createHarness();
    let failing = true;
    const releaseGate = vi.fn(async () => {});
    const occurrences = Array.from(
      { length: 1025 },
      (_, index) =>
        `schedule:${new Date(Date.UTC(2026, 2, 8 + index, 7))
          .toISOString()
          .replace('.000Z', 'Z')}`,
    );
    await withSession(
      harness,
      async (automations) => {
        await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: gated,
        });
        expect(automations.hasPendingGateReleases).toBe(false);
        for (const occurrence of occurrences) {
          await expect(
            automations.fire(fireParams(1, occurrence)),
          ).rejects.toThrow('unreleased Runtime');
        }
        failing = false;
        for (const occurrence of occurrences.slice(1)) {
          expect(
            (await automations.fire(fireParams(1, occurrence))).gate,
          ).toEqual({
            outcome: 'quiet',
            durationMs: 0,
          });
        }
        expect(releaseGate).toHaveBeenCalledTimes(1024);
        expect(automations.hasPendingGateReleases).toBe(true);
      },
      {
        gate: async () => {
          if (failing) throw new Error('unreleased Runtime');
          return { kind: 'quiet', durationMs: 0 };
        },
        releaseGate,
      },
    );
  });

  // 【補足】プローブが quiet（出力なし）なら、claim・入力・wake のいずれもコミットせず、
  // run も作らずに gate の結果だけ返すこと。プローブには run ID・リビジョン・コマンドが渡る。
  it('withholds a quiet fire with no claim, input or wake', async () => {
    const harness = await createHarness();
    const gate = scriptedGate([{ kind: 'quiet', durationMs: 12 }]);
    await withSession(
      harness,
      async (automations, authority) => {
        const defined = await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: gated,
        });
        expect(defined.schedule.gate).toBe('./probe.sh --gate');
        const before = authority.committedSequence;
        const fired = await automations.fire(fireParams());
        expect(fired).toEqual({
          inputId: automationInputId(automationRunId(SCHEDULE_ID, SLOT_KEY)),
          replayed: false,
          gate: { outcome: 'quiet', durationMs: 12 },
        });
        expect(authority.committedSequence).toBe(before);
        expect(automations.runs()).toHaveLength(0);
        expect(gate.calls).toEqual([
          expect.objectContaining({
            automationRunId: automationRunId(SCHEDULE_ID, SLOT_KEY),
            definitionRevision: 1,
            gate: './probe.sh --gate',
          }),
        ]);
      },
      { gate: gate.runner },
    );
  });

  it('releases the probe Session of the pinned revision when the fire ends without probing it again', async () => {
    // An attempt that could not release its probe Session left that to the
    // next attempt; a revision since, a retire or a deletion means no next
    // attempt probes under that revision.
    //
    // 日本語
    // プローブ Session を解放できなかった試行は、その解放を次の試行に委ねた。
    // しかしその後の改訂・退役・削除があると、そのリビジョンで次にプローブする試行は
    // もう来ない。
    // 【補足】そのため、プローブせずに終わる fire（NotFound / RevisionStale / Retired で
    // 拒否される場合）でも、指定されたリビジョンの releaseGate を呼んで後始末する。
    // released の中身 [runId, リビジョン] でそれを確認する。
    const harness = await createHarness();
    const released: Array<[string, number]> = [];
    const runId = automationRunId(SCHEDULE_ID, SLOT_KEY);
    await withSession(
      harness,
      async (automations) => {
        await expect(automations.fire(fireParams(4))).rejects.toThrow(
          AutomationNotFoundError,
        );
        await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: gated,
        });
        await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: { gate: null },
        });
        await expect(automations.fire(fireParams(1))).rejects.toThrow(
          AutomationRevisionStaleError,
        );
        await automations.retire(SCHEDULE_ID, nextOperationId());
        await expect(automations.fire(fireParams(2))).rejects.toThrow(
          AutomationRetiredError,
        );
        expect(released).toEqual([
          [runId, 4],
          [runId, 1],
          [runId, 2],
        ]);
      },
      {
        releaseGate: async (id, revision) => {
          released.push([id, revision]);
        },
      },
    );
  });

  // 【補足】解放の借りがある古いリビジョンへの fire は、解放に失敗している間は
  // HostedAutomationGateHeld（再試行を促す）を返し、解放できたら本来の
  // RevisionStale を返すこと。借りの無い古い fire は Broker を待たずに即 stale を返し、
  // 解放処理が応答しない（hang）場合も待つのは最大 2 秒程度であること。
  it('retries a fire whose stale revision’s probe Session this process owes, and only that one', async () => {
    const harness = await createHarness();
    let failing = true;
    let hanging = false;
    await withSession(
      harness,
      async (automations) => {
        await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: gated,
        });
        // The probe's attempt could not release its Session.
        // プローブの試行は自分の Session を解放できなかった。
        await expect(automations.fire(fireParams(1))).rejects.toThrow(
          /was not released/,
        );
        await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: { gate: null },
        });
        await expect(automations.fire(fireParams(1))).rejects.toThrow(
          HostedAutomationGateHeld,
        );
        failing = false;
        await expect(automations.fire(fireParams(1))).rejects.toThrow(
          AutomationRevisionStaleError,
        );
        // Only then does the ungated revision claim, unprobed.
        // その後でようやく、ゲートなしのリビジョンがプローブなしで claim する。
        const fired = await automations.fire(fireParams(2));
        expect(fired.run?.run.execution).toBe('dispatch_started');
        // A stale fire that owes nothing does not wait on the Broker.
        // 借りの無い古い fire は Broker を待たない。
        failing = true;
        await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: { prompt: 'Run the build again.' },
        });
        await expect(
          automations.fire(fireParams(2, 'schedule:2026-03-09T07:00:00Z')),
        ).rejects.toThrow(AutomationRevisionStaleError);
        // Nor on one that hangs: the courtesy waits two seconds at most.
        // 応答しない Broker も待たない: 念のための待機は最大 2 秒。
        // 【補足】releaseGate が永遠に resolve しない Promise を返す場合でも、fire が 4 秒未満で
        // 返ることを経過時間で確認する。
        hanging = true;
        const started = Date.now();
        await expect(
          automations.fire(fireParams(2, 'schedule:2026-03-10T07:00:00Z')),
        ).rejects.toThrow(AutomationRevisionStaleError);
        expect(Date.now() - started).toBeLessThan(4_000);
      },
      {
        gate: async () => {
          throw new Error(
            "The gate's Runtime Session was not released, so the fire is retried to release it: Broker unavailable",
          );
        },
        releaseGate: async () => {
          if (hanging) return new Promise<void>(() => {});
          if (failing) throw new Error('Broker unavailable');
        },
      },
    );
  });

  it('releases what an earlier attempt owes before a later answer settles the fire', async () => {
    // Attempt 1 may hold the probe's Session and fails; attempt 2 answers
    // after a refusal that came before it acquired anything, so the runner
    // released nothing. The answer would settle the occurrence and strand
    // attempt 1's Session: the release comes first, and a failed one retries.
    //
    // 日本語
    // 試行 1 はプローブの Session を持っている可能性があり、失敗する。試行 2 は何も確保する
    // 前に拒否を受けた後で答えるので、実行関数は何も解放していない。その答えで発生を確定させると
    // 試行 1 の Session が取り残される。だから解放を先に行い、失敗した解放は再試行する。
    // 【補足】releaseFails が true の間は fire が GateHeld で拒否され続け、解放が成功して
    // 初めて quiet の結果で確定する流れを確認している。
    const harness = await createHarness();
    const released: Array<[string, number]> = [];
    let releaseFails = true;
    let attempt = 0;
    await withSession(
      harness,
      async (automations) => {
        await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: gated,
        });
        await expect(automations.fire(fireParams())).rejects.toThrow(
          HostedAutomationGateHeld,
        );
        await expect(automations.fire(fireParams())).rejects.toThrow(
          HostedAutomationGateHeld,
        );
        expect(released).toEqual([]);
        releaseFails = false;
        const fired = await automations.fire(fireParams());
        expect(fired.gate).toEqual({ outcome: 'quiet', durationMs: 5 });
        expect(released).toEqual([[automationRunId(SCHEDULE_ID, SLOT_KEY), 1]]);
      },
      {
        gate: async () => {
          attempt++;
          if (attempt === 1) {
            throw new HostedAutomationGateHeld(
              "the occurrence's Runtime Session is held by another attempt",
            );
          }
          return { kind: 'quiet', durationMs: 5 };
        },
        releaseGate: async (id, revision) => {
          if (releaseFails) throw new Error('Broker unavailable');
          released.push([id, revision]);
        },
      },
    );
  });

  // 【補足】プローブに出力があれば、その出力を gateOutputRef として claim に含めて run を作り、
  // 入力本文の末尾に <gate-output> タグで「データとして」添える（命令として解釈させない）こと。
  // 同じ発生の再 fire はコミット済みの run を返し、プローブを再実行しない。
  it('claims with the output, delivers it as data and replays without probing again', async () => {
    const harness = await createHarness();
    const gate = scriptedGate([
      {
        kind: 'output',
        stdout: 'event: comment\n',
        truncated: false,
        durationMs: 40,
      },
    ]);
    await withSession(
      harness,
      async (automations, authority) => {
        await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: gated,
        });
        const fired = await automations.fire(fireParams());
        expect(fired.gate).toEqual({ outcome: 'delivered', durationMs: 40 });
        expect(fired.run!.gateOutputRef).not.toBeNull();
        expect(fired.run!.run.execution).toBe('dispatch_started');
        const events = authority.eventsInSequenceRange(
          1,
          authority.committedSequence,
        );
        const [pending] = pendingSessionInputs(events);
        const envelope = decodeAutomationInputEnvelope(
          await harness.store.read(
            assertManagedSessionDurableRef(
              pending!.contentRef,
              'automation input contentRef',
            ),
          ),
        );
        expect(envelope.text).toContain('Run the build.\n\nGate output.');
        expect(envelope.text).toContain('(`./probe.sh --gate`, exit 0, 0.0 s)');
        expect(
          envelope.text.endsWith(
            '<gate-output>\nevent: comment\n</gate-output>',
          ),
        ).toBe(true);
        // The same occurrence again is the committed run: no second probe.
        // 同じ発生をもう一度発火するとコミット済みの run が返る。2 回目のプローブは無い。
        const again = await automations.fire(fireParams());
        expect(again.replayed).toBe(true);
        expect(again.run).toEqual(fired.run);
        expect(again.gate).toEqual({ outcome: 'delivered' });
        expect(gate.calls).toHaveLength(1);
      },
      { gate: gate.runner },
    );
  });

  // 【補足】ゲート出力付きの claim をコミットした直後にクラッシュした状況を再現する。
  // 次の fire はプローブを再実行せず（台本が空なので呼ばれたら失敗する）、claim に記録済みの
  // 出力から入力を組み立てて dispatch を完了すること。
  it("completes a gated dispatch a crash left out from the claim's output", async () => {
    const harness = await createHarness();
    const gate = scriptedGate([]);
    await withSession(
      harness,
      async (automations, authority) => {
        const opened = await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: gated,
        });
        const gateOutputRef = await harness.store.publish(
          AUTOMATION_RESOURCE_KINDS.gateOutput,
          encodeAutomationGateOutput({
            gate: './probe.sh --gate',
            stdout: 'recorded before the crash\n',
            truncated: false,
            durationMs: 5,
          }),
        );
        const claim = automationRunClaimBody({
          schedule: opened.schedule,
          occurrenceKey: SLOT_KEY,
          gateOutputRef,
        });
        await authority.commitExtensionRecord(
          {
            operation: 'fireRun',
            commandId: `${claim.automationRunId}:1`,
            sessionKey,
            contentDigest: 'd'.repeat(64),
          },
          { domain: 'automation_run', record: claim },
          { class: 'trusted_entry' },
        );
        const fired = await automations.fire(fireParams());
        expect(fired.replayed).toBe(true);
        expect(fired.gate).toEqual({ outcome: 'delivered' });
        expect(fired.run!.run.execution).toBe('dispatch_started');
        const [pending] = pendingSessionInputs(
          authority.eventsInSequenceRange(1, authority.committedSequence),
        );
        const envelope = decodeAutomationInputEnvelope(
          await harness.store.read(
            assertManagedSessionDurableRef(
              pending!.contentRef,
              'automation input contentRef',
            ),
          ),
        );
        expect(envelope.text).toContain('recorded before the crash');
        expect(gate.calls).toHaveLength(0);
      },
      { gate: gate.runner },
    );
  });

  // 【補足】it.each は同じテストを複数のデータで回すパラメーター化テスト（JUnit の
  // @ParameterizedTest に相当）。各行は [プローブの結果, fire が返す gate の要約]。
  // failed（stderr があれば detail に付記）/ blocked / unknown のいずれも run を作らないこと。
  it.each<[HostedAutomationGateResult, Record<string, unknown>]>([
    [
      {
        kind: 'failed',
        detail: 'exited with code 1',
        stderr: 'boom',
        durationMs: 7,
      },
      {
        outcome: 'failed',
        detail: 'exited with code 1; stderr: boom',
        durationMs: 7,
      },
    ],
    [
      {
        kind: 'failed',
        detail: 'exited with code 1',
        stderr: '',
        durationMs: 7,
      },
      { outcome: 'failed', detail: 'exited with code 1', durationMs: 7 },
    ],
    [
      { kind: 'blocked', reason: 'a permission rule denies it' },
      { outcome: 'blocked', detail: 'a permission rule denies it' },
    ],
    [
      { kind: 'unknown', reason: 'the Runtime did not settle' },
      { outcome: 'unknown', detail: 'the Runtime did not settle' },
    ],
  ])('answers %o without a run', async (result, summary) => {
    const harness = await createHarness();
    const gate = scriptedGate([result]);
    await withSession(
      harness,
      async (automations) => {
        await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: gated,
        });
        const fired = await automations.fire(fireParams());
        expect(fired.run).toBeUndefined();
        expect(fired.gate).toEqual(summary);
        expect(automations.runs()).toHaveLength(0);
      },
      { gate: gate.runner },
    );
  });

  it('publishes a printing gate’s output sanitized, so control bytes cannot push it past the resource limit', async () => {
    // Each raw C0 control byte would escape to six bytes in the published
    // JSON: 12 000 of them would outgrow the resource and drop the fire.
    //
    // 日本語
    // 生の C0 制御バイトは公開する JSON で 1 つあたり 6 バイト（\u0001 形式）にエスケープされる:
    // 12,000 個あればリソース上限を超え、発火が失われてしまう。
    // 【補足】そのため保存前に制御文字を取り除く（サニタイズ）ことを検証する。
    const harness = await createHarness();
    const gate = scriptedGate([
      {
        kind: 'output',
        stdout: `${'\u0001'.repeat(12_000)}event: comment\n`,
        truncated: false,
        durationMs: 3,
      },
    ]);
    await withSession(
      harness,
      async (automations) => {
        await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: gated,
        });
        const fired = await automations.fire(fireParams());
        expect(fired.run).toBeDefined();
        expect(fired.gate).toMatchObject({ outcome: 'delivered' });
        // Stored as the model sees it: no control byte left to escape.
        // モデルが見るのと同じ形で保存される: エスケープすべき制御バイトは残っていない。
        const stored = decodeAutomationGateOutput(
          await harness.store.read(fired.run!.gateOutputRef!),
        );
        expect(stored.stdout).toBe('event: comment');
      },
      { gate: gate.runner },
    );
  });

  it('cuts the stored output back to the cap when sanitizing lengthens it', async () => {
    // An escaped `<` gains three characters: 16 KiB of tags would outgrow
    // the budget the definition was admitted under.
    //
    // 日本語
    // `<` をエスケープすると 3 文字増える（&lt;）: 16 KiB 分のタグは、定義が受け付けられた
    // ときの予算を超えてしまう。
    // 【補足】サニタイズで伸びた分は上限（16 KiB）まで切り詰め、truncated=true を立てる。
    const harness = await createHarness();
    const stdout = '<result>'.repeat((16 * 1024) / 8);
    const gate = scriptedGate([
      { kind: 'output', stdout, truncated: false, durationMs: 3 },
    ]);
    await withSession(
      harness,
      async (automations) => {
        await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: gated,
        });
        const fired = await automations.fire(fireParams());
        const stored = decodeAutomationGateOutput(
          await harness.store.read(fired.run!.gateOutputRef!),
        );
        expect(Buffer.byteLength(stored.stdout, 'utf8')).toBeLessThanOrEqual(
          16 * 1024,
        );
        expect(stored.truncated).toBe(true);
        expect(stored.stdout.startsWith('&lt;result>')).toBe(true);
      },
      { gate: gate.runner },
    );
  });

  it('keeps the newest stderr of a failed gate, sanitized and within what the control plane stores', async () => {
    // A failed gate runs no turn: the detail is the only place its reason
    // reaches, so a long, colored stderr must not push that reason out.
    //
    // 日本語
    // 失敗したゲートは Turn を実行しない: 失敗理由が届く場所は detail だけなので、
    // 長くて色付きの stderr がその理由を押し出してはならない。
    // 【補足】stderr の「末尾（最新）」を残し、ANSI エスケープ（\u001b[31m 等の色指定）を除去し、
    // 制御面が保存できる 1024 文字以内に収めることを検証する。
    const harness = await createHarness();
    const stderr = [
      ...Array.from({ length: 40 }, (_, i) => `noise ${i} ${'x'.repeat(60)}`),
      '\u001b[31mauthentication expired\u001b[0m',
    ].join('\n');
    const gate = scriptedGate([
      { kind: 'failed', detail: 'exited with code 1', stderr, durationMs: 7 },
    ]);
    await withSession(
      harness,
      async (automations) => {
        await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: gated,
        });
        const detail = (await automations.fire(fireParams())).gate?.detail;
        expect(detail?.startsWith('exited with code 1; stderr: ')).toBe(true);
        expect(detail?.endsWith('authentication expired')).toBe(true);
        expect(detail).not.toContain('\u001b');
        expect(detail).not.toContain('noise 0 ');
        expect(detail!.length).toBeLessThanOrEqual(1024);
      },
      { gate: gate.runner },
    );
  });

  // 【補足】ゲート実行関数（gate オプション）が無いセッションでは、ゲート付きの fire は
  // blocked になり run を作らないこと。ゲートなし（gate: null）の定義はプローブせず、
  // run の gateOutputRef は null になること。
  it('blocks a gated fire when the Session has no runner, and never probes an ungated one', async () => {
    const harness = await createHarness();
    await withSession(harness, async (automations) => {
      await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: nextOperationId(),
        definition: gated,
      });
      const fired = await automations.fire(fireParams());
      expect(fired.run).toBeUndefined();
      expect(fired.gate).toMatchObject({ outcome: 'blocked' });
    });
    const gate = scriptedGate([]);
    await withSession(
      harness,
      async (automations) => {
        await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: { ...definition, gate: null },
        });
        const fired = await automations.fire(fireParams(2));
        // An ungated run carries the key as null.
        // ゲートなしの run は、そのキーを null として持つ。
        expect(fired.run!.gateOutputRef).toBeNull();
        expect(fired.gate).toBeUndefined();
        expect(gate.calls).toHaveLength(0);
      },
      { gate: gate.runner },
    );
  });

  it('refuses and blocks a gate on a Session whose deployment configures Hooks', async () => {
    // A probe does not run through the deployment's PreToolUse and
    // PermissionRequest Hooks, so a gate there would run around them.
    //
    // 日本語
    // プローブはデプロイの PreToolUse / PermissionRequest Hook を通らずに実行されるので、
    // Hook のあるセッションでゲートを使うと Hook を迂回してしまう。
    // 【補足】セキュリティ上の理由で、hooksConfigured が true なら define は拒否、
    // Hook 導入前に作られた既存定義の fire も blocked にしてプローブしない。
    const harness = await createHarness();
    const gate = scriptedGate([]);
    await withSession(
      harness,
      async (automations) => {
        await expect(
          automations.define({
            scheduleId: SCHEDULE_ID,
            operationId: nextOperationId(),
            definition: gated,
          }),
        ).rejects.toThrow(/pins a Hook catalog for this Session/);
        expect(automations.schedules()).toHaveLength(0);
      },
      { gate: gate.runner, hooksConfigured: () => true },
    );
    // A definition committed before the Session had Hooks never probes.
    // セッションに Hook が入る前にコミットされた定義も、決してプローブしない。
    await withSession(harness, async (automations) => {
      await automations.define({
        scheduleId: SCHEDULE_ID,
        operationId: nextOperationId(),
        definition: gated,
      });
    });
    await withSession(
      harness,
      async (automations) => {
        const fired = await automations.fire(fireParams());
        expect(fired.run).toBeUndefined();
        expect(fired.gate).toMatchObject({
          outcome: 'blocked',
          detail: expect.stringContaining('pins a Hook catalog'),
        });
        expect(gate.calls).toHaveLength(0);
      },
      { gate: gate.runner, hooksConfigured: () => true, create: false },
    );
  });

  // 【補足】(1) Shell ツールを持たないセッションではゲート付き定義を
  // AutomationGateUnsupportedError で拒否、(2) gate を指定しない改訂ではコミット済みの gate を
  // 維持（ダイジェストは変わる）、(3) gate: null で明示的に消せる、(4) バックグラウンド実行
  // （末尾 &）を含むゲートコマンドは拒否、を検証する。
  it('refuses a gate on a Session without Shell, keeps it across revisions and clears it with null', async () => {
    const harness = await createHarness();
    await withSession(
      harness,
      async (automations) => {
        await expect(
          automations.define({
            scheduleId: SCHEDULE_ID,
            operationId: nextOperationId(),
            definition: gated,
          }),
        ).rejects.toBeInstanceOf(AutomationGateUnsupportedError);
        expect(automations.schedules()).toHaveLength(0);
      },
      { shellAvailable: () => false },
    );
    await withSession(
      harness,
      async (automations) => {
        const opened = await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: gated,
        });
        // A revision that names no gate keeps the committed one.
        // gate を指定しない改訂では、コミット済みの gate が維持される。
        const revised = await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: { prompt: 'Run the build again.' },
        });
        expect(revised.schedule.gate).toBe('./probe.sh --gate');
        expect(revised.schedule.definitionRevision).toBe(2);
        expect(revised.schedule.definitionDigest).not.toBe(
          opened.schedule.definitionDigest,
        );
        const cleared = await automations.define({
          scheduleId: SCHEDULE_ID,
          operationId: nextOperationId(),
          definition: { gate: null },
        });
        expect(JSON.parse(JSON.stringify(cleared.schedule))).toHaveProperty(
          'gate',
          null,
        );
        expect(cleared.schedule.definitionRevision).toBe(3);
        await expect(
          automations.define({
            scheduleId: SCHEDULE_ID,
            operationId: nextOperationId(),
            definition: { gate: 'sleep 5 &' },
          }),
        ).rejects.toThrow(/gate must not background/);
      },
      { shellAvailable: () => true },
    );
  });
});
