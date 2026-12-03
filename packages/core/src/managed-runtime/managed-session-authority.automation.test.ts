/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 自動化（Automation、cron 型の定期実行）の 2 つの Stage H ドメイン
//   - schedule: 自動化の定義（cron・プロンプト・セッションモード等）のリビジョンチェーン
//   - automation_run: 定義の 1 回の発火（occurrence）に対応する実行レコード
// を LocalManagedSessionAuthority にコミットしたときの検証規則（有効化ゲート、対象セッション、
// リソース参照の閉包、実行 ID の導出、定義リビジョンとの結合、入力と起床の同一トランザクション、
// 再オープン時の復元）をテストする。
// 本体の組み立ては ./managed-automation-operations.ts（scheduleOpenBody / automationRunClaimBody 等）、
// 実運用の呼び出し元は packages/cli/src/serve/hosted-automation-session.ts。

import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionWriterLease } from '../services/session-writer-lease.js';
import {
  LocalManagedSessionAuthority,
  ManagedSessionConflictError,
  type ManagedSessionInputRequest,
} from './managed-session-authority.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import {
  MANAGED_SESSION_ENABLED_DOMAINS,
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
} from './managed-session-records.js';
import {
  AUTOMATION_INPUT_SOURCE,
  AUTOMATION_RESOURCE_KINDS,
  automationDefinitionDigest,
  automationInputId,
  automationRunClaimBody,
  automationRunDispatchBody,
  automationRunId,
  automationRunSettleBody,
  encodeAutomationInputEnvelope,
  scheduleOpenBody,
  scheduleRetireBody,
  scheduleRevisionBody,
  type AutomationDefinition,
} from './managed-automation-operations.js';
import type { Schedule } from './managed-automation-record.js';

// The H6b gates are real: both domains are enabled and the persistent mode
// is admitted, so this suite drives the authority with no enablement mock.
// 日本語
// H6b のゲートは本物: 両ドメインが有効化され、persistent モードも受け入れられているので、
// このスイートは有効化のモックなしに authority を動かす。
const temporaryDirectories = new Set<string>();

afterEach(async () => {
  for (const directory of temporaryDirectories) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

const sessionId = '550e8400-e29b-41d4-a716-446655440000';
const otherSessionId = '660e8400-e29b-41d4-a716-446655440000';
const sessionKey = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  sessionId,
};
// 【補足】otherSessionId / foreignKey は「別セッション」を表し、対象セッションの不一致や
// 他セッションのキーでのリプレイが拒否されることの検証に使う。
const foreignKey = { ...sessionKey, sessionId: otherSessionId };

// 【補足】テスト用環境（一時ディレクトリ・リソースストア・疑似時計 now）。本番の Harness とは別物。
interface Harness {
  readonly runtimeBaseDir: string;
  readonly transcriptPath: string;
  readonly store: LocalManagedSessionResourceStore;
  now: number;
}

async function createHarness(): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-managed-auto-'));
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
    now: 1_000,
  };
}

// 【補足】リースを取得して authority を開き、run 実行後に必ず解放する。
// options.create === false なら既存ジャーナルの再オープン（復旧の模擬）。
async function withAuthority<T>(
  harness: Harness,
  run: (authority: LocalManagedSessionAuthority) => Promise<T>,
  options: { create?: boolean } = {},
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
    return await run(authority);
  } finally {
    await lease.release().catch(() => undefined);
  }
}

const TRUSTED = { class: 'trusted_entry' } as const;

// 【補足】コマンドの contentDigest に本体 JSON の SHA-256 を使う。同じ commandId で異なる本体を
// 送った場合に「同一コマンドの再送」とは見なされないようにするための値。
function command(commandId: string, body: unknown) {
  return {
    operation: 'commitExtensionRecord',
    commandId,
    sessionKey,
    contentDigest: createHash('sha256')
      .update(JSON.stringify(body))
      .digest('hex'),
  };
}

// 【補足】テストで使う自動化定義（毎日 2:00、persistent モード = 同じセッションで実行）。
// Object.freeze で不変にし、テスト間で誤って書き換えないようにしている。
const definition: AutomationDefinition = Object.freeze({
  goal: 'Nightly build',
  cron: '0 2 * * *',
  timezone: 'Asia/Shanghai',
  prompt: 'Run the build.',
  sessionMode: 'persistent',
  overlap: 'skip',
  catchUp: 'none',
  catchUpLimit: null,
  enabled: true,
  gate: null,
});

// 【補足】定義のプロンプト本文をリソースとして公開し、その参照を返す。
async function prompt(harness: Harness): Promise<ManagedSessionDurableRef> {
  return harness.store.publish(
    AUTOMATION_RESOURCE_KINDS.prompt,
    Buffer.from(definition.prompt, 'utf8'),
  );
}

// 【補足】schedule の初回リビジョン本体を作る。overrides で定義を一部変更でき、
// targetSessionId で実行対象セッションを指定する（既定はこのセッション）。
// definitionDigest は変更後の定義から計算し直す。
function openBody(
  promptRef: ManagedSessionDurableRef,
  overrides: Partial<AutomationDefinition> = {},
  targetSessionId = sessionId,
): Schedule {
  const merged = { ...definition, ...overrides };
  return scheduleOpenBody({
    scheduleId: 'asch_1',
    ownerScopeId: sessionId,
    targetSessionId,
    definition: merged,
    promptRef,
    definitionDigest: automationDefinitionDigest(merged),
  });
}

// 【補足】schedule レコードをコミットする。commandId は '<scheduleId>:<definitionRevision>'。
async function commitSchedule(
  authority: LocalManagedSessionAuthority,
  body: Schedule,
) {
  return authority.commitExtensionRecord(
    command(`${body.scheduleId}:${body.definitionRevision}`, body),
    { domain: 'schedule', record: body },
    TRUSTED,
  );
}

// 【補足】automation_run の dispatch（実行開始）と同時にコミットする入力リクエストを作る。
// contentRef には実行 ID・定義リビジョン・発火キー等を含む入力封筒（envelope）を公開する。
async function input(
  harness: Harness,
  runId: string,
): Promise<ManagedSessionInputRequest> {
  const inputId = automationInputId(runId);
  return {
    inputId,
    turnId: inputId,
    source: AUTOMATION_INPUT_SOURCE,
    contentRef: await harness.store.publish(
      AUTOMATION_RESOURCE_KINDS.input,
      encodeAutomationInputEnvelope({
        automationRunId: runId,
        scheduleId: 'asch_1',
        definitionRevision: 1,
        occurrenceKey: 'schedule:2026-03-08T07:00:00Z',
        trigger: 'scheduled',
        firedAt: 1_700_000_000_000,
        text: 'Run the build.',
      }),
    ),
    deadline: null,
    admissionRef: await harness.store.publish(
      'managed-admission',
      Buffer.from('{}', 'utf8'),
    ),
    wakeReason: 'input',
  };
}

describe('managed session authority automation enablement', () => {
  // 【補足】schedule / automation_run が有効ドメインに含まれること、sessionMode 'per_run'
  // （実行ごとに新セッション）は未開放として拒否され、'persistent' は受け入れられること、
  // schedule だけではタスクが投影されないことを検証する。
  it('enables both domains explicitly and gates the target mode', async () => {
    expect(MANAGED_SESSION_ENABLED_DOMAINS).toContain('schedule');
    expect(MANAGED_SESSION_ENABLED_DOMAINS).toContain('automation_run');
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const promptRef = await prompt(harness);
      const perRun = openBody(promptRef, { sessionMode: 'per_run' }, sessionId);
      await expect(commitSchedule(authority, perRun)).rejects.toThrow(
        /schedule session mode per_run is not enabled/,
      );
      const receipt = await commitSchedule(authority, openBody(promptRef));
      expect(receipt.revision).toBe(1);
      expect(authority.extensionRecord('schedule', 'asch_1')?.record).toEqual(
        openBody(promptRef),
      );
      expect(authority.taskViews()).toHaveLength(0);
    });
  });

  // 【補足】persistent モードの定義の targetSessionId が別セッションなら ManagedSessionConflictError
  // （'must be this Session'）で拒否され、何もコミットされないことを検証する。
  it('keeps a persistent definition in its target Session', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const promptRef = await prompt(harness);
      await expect(
        commitSchedule(authority, openBody(promptRef, {}, otherSessionId)),
      ).rejects.toThrow(ManagedSessionConflictError);
      await expect(
        commitSchedule(authority, openBody(promptRef, {}, otherSessionId)),
      ).rejects.toThrow(/must be this Session/);
      expect(authority.extensionRecord('schedule', 'asch_1')).toBeUndefined();
    });
  });

  // 【補足】commitOperationReplayed（操作のリプレイ記録）について、呼び出し元が渡した recordRef が
  // 異なっていても、ジャーナルには authority が持つ正しい参照が記録されること、
  // そして他セッションのキーでのリプレイは拒否されること（フェンス）を検証する。
  it('fences the operation.replayed answer to the committing Session and journals the honored ref', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const body = openBody(await prompt(harness));
      const receipt = await commitSchedule(authority, body);
      const request = {
        domain: 'schedule' as const,
        recordId: body.scheduleId,
        revision: receipt.revision,
        recordRef: receipt.recordRef,
      };
      // A caller describing the committed ref otherwise is honored — but
      // the marker journals the authoritative ref, not the caller's.
      // 日本語
      // コミット済み参照を異なる形で記述した呼び出しも受け入れられる — ただしマーカーが
      // ジャーナルに記録するのは呼び出し側のものではなく、権威側の正しい参照である。
      const before = authority.committedSequence;
      const replayed = await authority.commitOperationReplayed(
        command('replay-1', body),
        {
          ...request,
          recordRef: {
            ...receipt.recordRef,
            byteLength: receipt.recordRef.byteLength + 1,
          },
        },
        TRUSTED,
      );
      expect(replayed.committedSequence).toBe(before + 1);
      const markers = authority
        .eventsInSequenceRange(before + 1, authority.committedSequence)
        .filter((event) => event.kind === 'operation.replayed');
      expect(markers).toHaveLength(1);
      expect(markers[0]!.payload['recordRef']).toEqual(receipt.recordRef);
      // The landed command identity replayed under another Session's key
      // never answers from this log: it falls through to the same fence
      // the sibling replay paths use.
      // 日本語
      // 着地済みのコマンド識別子を別セッションのキーでリプレイしても、このログからは
      // 決して応答しない: 兄弟のリプレイ経路と同じフェンスに落ちて拒否される。
      await expect(
        authority.commitOperationReplayed(
          { ...command('replay-1', body), sessionKey: foreignKey },
          request,
          TRUSTED,
        ),
      ).rejects.toThrow(/command session key does not match this session/);
    });
  });

  // 【補足】セッションモードのゲートは初回だけでなく後続リビジョンでも適用されることを検証する。
  it('gates the target mode on every revision, not only the first', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const promptRef = await prompt(harness);
      const opened = openBody(promptRef);
      await commitSchedule(authority, opened);
      // The revision builder refuses a mode change itself; a body that
      // bypasses it still meets the gate at the authority.
      // 日本語
      // リビジョン生成関数（scheduleRevisionBody）自体もモード変更を拒否するが、それを迂回した
      // 本体であっても authority 側のゲートで止められる。
      const moved: Schedule = {
        ...opened,
        definitionRevision: 2,
        sessionMode: 'per_run',
        targetSessionId: null,
        definitionDigest: automationDefinitionDigest({
          ...definition,
          sessionMode: 'per_run',
        }),
      };
      await expect(commitSchedule(authority, moved)).rejects.toThrow(
        /schedule session mode per_run is not enabled/,
      );
      expect(authority.extensionRecord('schedule', 'asch_1')?.revision).toBe(1);
    });
  });

  // 【補足】定義が参照するプロンプトリソースが存在しない（ダングリング参照）とコミットが
  // 拒否され、実在する参照ならコミットできることを検証する。
  it('closes a definition over its prompt resource', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const dangling: ManagedSessionDurableRef = {
        resourceId: 'prompt-x',
        kind: AUTOMATION_RESOURCE_KINDS.prompt,
        schemaVersion: 1,
        byteLength: 14,
        digest: 'a'.repeat(64),
      };
      await expect(
        commitSchedule(authority, openBody(dangling)),
      ).rejects.toThrow(/resource prompt-x is not present/);
      const held = await prompt(harness);
      const receipt = await commitSchedule(authority, openBody(held));
      expect(receipt.revision).toBe(1);
    });
  });
});

describe('managed session authority automation runs', () => {
  // 【補足】発火（occurrence）を一意に表すキー。実行 ID はスケジュール ID とこのキーから導出される。
  const occurrenceKey = 'schedule:2026-03-08T07:00:00Z';

  async function openSchedule(
    harness: Harness,
    authority: LocalManagedSessionAuthority,
  ): Promise<Schedule> {
    const body = openBody(await prompt(harness));
    await commitSchedule(authority, body);
    return body;
  }

  // 【補足】automation_run レコードをコミットする。commandId は既定で '<runId>:<revision>'。
  // extra.input を渡すと入力（と authority が生成する起床要求）も同一トランザクションで書く。
  // `...(cond ? {} : {...})` は条件付きでプロパティを追加するスプレッド構文の定石。
  async function commitRun(
    authority: LocalManagedSessionAuthority,
    record: unknown,
    revision: number,
    extra: { input?: ManagedSessionInputRequest; commandId?: string } = {},
  ) {
    const runId = (record as { automationRunId: string }).automationRunId;
    return authority.commitExtensionRecord(
      command(extra.commandId ?? `${runId}:${revision}`, record),
      {
        domain: 'automation_run',
        record,
        ...(extra.input === undefined ? {} : { input: extra.input }),
      },
      TRUSTED,
    );
  }

  // 【補足】実行レコードは「現存し、現在のリビジョンで、同じ対象セッション」の定義にしか
  // 結合できないこと、正しく結合すると automation_run のタスクが投影されることを検証する。
  it('binds a run to its live definition at the current revision', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const schedule = await openSchedule(harness, authority);
      const claim = automationRunClaimBody({ schedule, occurrenceKey });
      // No definition at all.
      // 定義がまったく存在しない場合。
      await expect(
        commitRun(authority, { ...claim, scheduleId: 'asch_9' }, 1),
      ).rejects.toThrow(/live definition at the current revision/);
      // A stale revision.
      // 古い（現在と異なる）リビジョンの場合。
      await expect(
        commitRun(authority, { ...claim, definitionRevision: 2 }, 1),
      ).rejects.toThrow(/live definition at the current revision/);
      // Another target.
      // 対象セッションが異なる場合。
      await expect(
        commitRun(authority, { ...claim, targetSessionId: otherSessionId }, 1),
      ).rejects.toThrow(/live definition at the current revision/);
      // The current revision binds.
      // 現在のリビジョンなら結合できる。
      const receipt = await commitRun(authority, claim, 1);
      expect(receipt.revision).toBe(1);
      expect(authority.taskViews().map((view) => view.kind)).toEqual([
        'automation_run',
      ]);
    });
  });

  // 【補足】実行レコードが参照するゲート出力（実行可否を判定するスクリプトの出力）リソースが
  // 存在しないと拒否され、公開済みならコミットできることを検証する。
  it('closes a run over its gate output resource', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const schedule = await openSchedule(harness, authority);
      const dangling: ManagedSessionDurableRef = {
        resourceId: 'gate-x',
        kind: AUTOMATION_RESOURCE_KINDS.gateOutput,
        schemaVersion: 1,
        byteLength: 40,
        digest: 'a'.repeat(64),
      };
      await expect(
        commitRun(
          authority,
          automationRunClaimBody({
            schedule,
            occurrenceKey,
            gateOutputRef: dangling,
          }),
          1,
        ),
      ).rejects.toThrow(/resource gate-x is not present/);
      const held = await harness.store.publish(
        AUTOMATION_RESOURCE_KINDS.gateOutput,
        Buffer.from('{"gate":"./probe.sh"}', 'utf8'),
      );
      const receipt = await commitRun(
        authority,
        automationRunClaimBody({
          schedule,
          occurrenceKey,
          gateOutputRef: held,
        }),
        1,
      );
      expect(receipt.revision).toBe(1);
    });
  });

  // 【補足】実行 ID は定義と発火キーから決定的に導出される値でなければならない（同じ発火の
  // 二重実行防止）。同じ commandId の再送はリプレイ、別 commandId による同じ発火の再請求は
  // 'meets the committed run' で拒否されることを検証する。
  it('refuses a run whose id is not the derivation of its occurrence', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const schedule = await openSchedule(harness, authority);
      const claim = automationRunClaimBody({ schedule, occurrenceKey });
      await expect(
        commitRun(authority, { ...claim, automationRunId: 'run-1' }, 1),
      ).rejects.toThrow(/derived from its definition and occurrence/);
      await commitRun(authority, claim, 1);
      // The same occurrence under another id is the same refusal, and the
      // same claim under its own command id is the committed run again.
      // 日本語
      // 同じ発火を別 ID で請求しても同じ拒否になり、同じ請求を元のコマンド ID で送ると
      // コミット済みの実行がそのまま返る（リプレイ）。
      await expect(
        commitRun(authority, { ...claim, automationRunId: 'run-2' }, 1),
      ).rejects.toThrow(/derived from its definition and occurrence/);
      const again = await commitRun(authority, claim, 1);
      expect(again.receipt.replayed).toBe(true);
      expect(again.revision).toBe(1);
      expect(authority.extensionRecordsInDomain('automation_run')).toHaveLength(
        1,
      );
      // A fresh command identity re-claiming the same occurrence is a
      // second claim: the committed run answers it, never a no-op revision.
      // 日本語
      // 新しいコマンド識別子で同じ発火を再請求するのは 2 度目の請求である: コミット済みの
      // 実行がそれに（拒否として）応答し、何も変えないリビジョンが追加されることはない。
      await expect(
        commitRun(authority, claim, 2, { commandId: 'claim-again' }),
      ).rejects.toThrow(/meets the committed run/);
      expect(authority.extensionRecordsInDomain('automation_run')).toHaveLength(
        1,
      );
    });
  });

  // 【補足】定義が改訂（revised）された後は旧リビジョンへの結合を拒否し、廃止（retired）後は
  // どの実行も拒否、さらに廃止済みチェーンには新リビジョンを追加できない（凍結）ことを検証する。
  it('refuses a run against a retired or revised definition', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const schedule = await openSchedule(harness, authority);
      const revised = scheduleRevisionBody(schedule, {
        definition: { ...definition, cron: '30 2 * * *' },
        promptRef: schedule.promptRef,
        definitionDigest: automationDefinitionDigest({
          ...definition,
          cron: '30 2 * * *',
        }),
      });
      await commitSchedule(authority, revised);
      await expect(
        commitRun(
          authority,
          automationRunClaimBody({ schedule, occurrenceKey }),
          1,
        ),
      ).rejects.toThrow(/live definition at the current revision/);
      await commitRun(
        authority,
        automationRunClaimBody({ schedule: revised, occurrenceKey }),
        1,
      );
      const retired = scheduleRetireBody(revised);
      await commitSchedule(authority, retired);
      await expect(
        commitRun(
          authority,
          automationRunClaimBody({
            schedule: retired,
            occurrenceKey: 'manual:key-1',
          }),
          1,
        ),
      ).rejects.toThrow(/live definition at the current revision/);
      // The frozen chain takes no revision at all.
      // 凍結されたチェーンには、いかなるリビジョンも追加できない。
      await expect(
        commitSchedule(authority, {
          ...retired,
          definitionRevision: retired.definitionRevision + 1,
          enabled: true,
        }),
      ).rejects.toThrow(/cannot follow/);
    });
  });

  // 【補足】dispatch リビジョンは domain.committed / input.accepted / wake.requested の 3 イベントを
  // 1 トランザクションでコミットし、入力の source / inputId が自動化用のものになること、
  // 再送はリプレイとなりイベントが増えないことを検証する。
  it('dispatches with the input and its wake in one transaction', async () => {
    const harness = await createHarness();
    const runId = automationRunId('asch_1', occurrenceKey);
    await withAuthority(harness, async (authority) => {
      const schedule = await openSchedule(harness, authority);
      const claim = automationRunClaimBody({ schedule, occurrenceKey });
      await commitRun(authority, claim, 1);
      const before = authority.committedSequence;
      const request = await input(harness, runId);
      const receipt = await commitRun(
        authority,
        automationRunDispatchBody(claim),
        2,
        { input: request },
      );
      expect(receipt.revision).toBe(2);
      // One transaction spans exactly the three events: splitting the
      // record commit from the input commit would move lastSequence.
      // 日本語
      // 1 つのトランザクションがちょうど 3 イベントにまたがる: レコードのコミットと入力の
      // コミットを分割すると lastSequence がずれてしまう。
      expect(receipt.receipt.firstSequence).toBe(before + 1);
      expect(receipt.receipt.lastSequence).toBe(before + 3);
      const events = authority.eventsInSequenceRange(
        before + 1,
        authority.committedSequence,
      );
      expect(events.map((event) => event.kind)).toEqual([
        'domain.committed',
        'input.accepted',
        'wake.requested',
      ]);
      expect(events[1]!.payload['source']).toBe(AUTOMATION_INPUT_SOURCE);
      expect(events[1]!.payload['inputId']).toBe(automationInputId(runId));
      // A retry of the dispatch answers the committed transaction.
      // dispatch の再試行には、コミット済みのトランザクションが応答する。
      const again = await commitRun(
        authority,
        automationRunDispatchBody(claim),
        2,
        { input: request },
      );
      expect(again.receipt.replayed).toBe(true);
      expect(authority.committedSequence).toBe(before + 3);
    });
  });

  // 【補足】再オープン後に schedule / automation_run のチェーンとタスクビュー（running）が
  // 復元され、settle で completed になり、settled 後は追加リビジョンが拒否されることを検証する。
  // ReturnType<typeof f> は「関数 f の戻り値の型」を取り出す TypeScript のユーティリティ型。
  it('rebuilds the chains and the task view when it reopens', async () => {
    const harness = await createHarness();
    const runId = automationRunId('asch_1', occurrenceKey);
    let dispatched: ReturnType<typeof automationRunDispatchBody> | undefined;
    await withAuthority(harness, async (authority) => {
      const schedule = await openSchedule(harness, authority);
      const claim = automationRunClaimBody({ schedule, occurrenceKey });
      await commitRun(authority, claim, 1);
      dispatched = automationRunDispatchBody(claim);
      await commitRun(authority, dispatched, 2, {
        input: await input(harness, runId),
      });
    });
    await withAuthority(
      harness,
      async (authority) => {
        expect(authority.extensionRecord('schedule', 'asch_1')?.revision).toBe(
          1,
        );
        const run = authority.extensionRecord('automation_run', runId);
        expect(run?.revision).toBe(2);
        expect(run?.record).toEqual(dispatched);
        const [view] = authority.taskViews();
        expect(view?.kind).toBe('automation_run');
        expect(view?.state).toBe('running');
        const settled = automationRunSettleBody(dispatched!, 'settled', true);
        const receipt = await commitRun(authority, settled, 3);
        expect(receipt.revision).toBe(3);
        expect(authority.taskViews()[0]?.state).toBe('completed');
        // A settled run takes no further revision.
        // 決着済みの実行はそれ以上リビジョンを受け付けない。
        await expect(
          commitRun(authority, automationRunDispatchBody(dispatched!), 4),
        ).rejects.toThrow(/cannot follow/);
      },
      { create: false },
    );
  });

  // 【補足】形式不正な本体（schedule 用の実行に webhook 形式の発火キー）は ManagedSessionRecordError で
  // 拒否され、何もコミットされないことを検証する（解析は公開・コミットより前）。
  it('refuses a malformed body before publishing anything', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const schedule = await openSchedule(harness, authority);
      const claim = automationRunClaimBody({ schedule, occurrenceKey });
      const before = authority.committedSequence;
      await expect(
        commitRun(authority, { ...claim, occurrenceKey: 'webhook:e-1' }, 1),
      ).rejects.toThrow(ManagedSessionRecordError);
      expect(authority.committedSequence).toBe(before);
    });
  });
});
