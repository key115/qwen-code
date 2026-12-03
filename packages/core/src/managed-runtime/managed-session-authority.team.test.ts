/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: H4e で導入されたエージェントチーム（agent team）の 4 つの拡張ドメインを
// LocalManagedSessionAuthority.commitExtensionRecord() でコミットしたときの検証規則を確認する。
//   - team_state   … チーム本体（リーダー = このセッション、メンバー = 子 Session 実行、ライフサイクル）
//   - team_task    … チームのタスクボード（番号・担当者 owner・依存 blockedBy・状態）
//   - team_message … チーム内メールボックス（リーダー／メンバー間のメッセージと配送状態）
//   - team_plan    … プランモード必須メンバーからの計画承認リクエスト
// いずれもタスクを生成しない（taskId/task が null）。再オープン後の復元も確認する。
// 被テスト本体: ./managed-session-authority.ts の assertExtensionRevision()、
// レコード定義: ./managed-team-record.ts、子実行ヘルパー: ./managed-child-operations.ts。

import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionWriterLease } from '../services/session-writer-lease.js';
import {
  LocalManagedSessionAuthority,
  ManagedSessionConflictError,
} from './managed-session-authority.js';
import {
  childAttachBody,
  childDispatchBody,
  childLaunchBody,
  childSettleCompletedBody,
} from './managed-child-operations.js';
import { type ChildSessionRun } from './managed-child-run-record.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import {
  type ManagedSessionDomain,
  type ManagedSessionDurableRef,
} from './managed-session-records.js';
import { type TeamMember } from './managed-team-record.js';

// H4e-a registered and checked the four team domains; H4e-b1 enabled
// team_state and team_task, while team_message and team_plan stay disabled
// for submission. The flags below lift the domain gate for those two (and
// the shell kind gate for one planting), so the suite runs the commit and
// rebuild paths ahead of their enablement.
//
// 日本語
// H4e-a で 4 つのチームドメインが登録・検査されるようになり、H4e-b1 で team_state と team_task が
// 有効化された。一方 team_message と team_plan は投稿に対しては無効のまま。下のフラグはその 2 つの
// ドメインゲート（および 1 箇所で shell を仕込むための shell 種類ゲート）を外すので、このスイートは
// 有効化に先立ってコミットと再構築の経路を実行できる。
// 【補足】vi.hoisted() は巻き上げられる vi.mock ファクトリから参照するため。teams が true の間は
// team_message / team_plan のゲート検査を飛ばし、それ以外は本物の検査（actual）に委ねる部分モック。
// afterEach で既定値に戻す。
const enablement = vi.hoisted(() => ({ teams: true, shellKind: false }));

vi.mock('./managed-session-records.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./managed-session-records.js')>();
  return {
    ...actual,
    assertManagedSessionDomainEnabled: (domain: string) => {
      if (
        !(
          (domain === 'team_message' || domain === 'team_plan') &&
          enablement.teams
        )
      ) {
        actual.assertManagedSessionDomainEnabled(
          domain as Parameters<
            typeof actual.assertManagedSessionDomainEnabled
          >[0],
        );
      }
    },
    assertManagedSessionChildRunKindEnabled: (kind: string) => {
      if (!(kind === 'shell' && enablement.shellKind)) {
        actual.assertManagedSessionChildRunKindEnabled(kind);
      }
    },
  };
});

const temporaryDirectories = new Set<string>();

afterEach(async () => {
  enablement.teams = true;
  enablement.shellKind = false;
  for (const directory of temporaryDirectories) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

const sessionId = '550e8400-e29b-41d4-a716-446655440000';
const sessionKey = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  sessionId,
};
// 【補足】`as const` で readonly タプル（各要素がリテラル型）にし、ループ変数を 4 つの文字列の
// ユニオン型として扱えるようにしている。
const TEAM_DOMAINS = [
  'team_state',
  'team_task',
  'team_message',
  'team_plan',
] as const;

// 【補足】テスト用環境。commands はコマンド ID を一意にするための連番カウンタ。
interface Harness {
  readonly runtimeBaseDir: string;
  readonly transcriptPath: string;
  readonly store: LocalManagedSessionResourceStore;
  commands: number;
}

async function createHarness(): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-managed-agent-'));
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
    commands: 0,
  };
}

// 【補足】書き込みリース（SessionWriterLease）を取得して authority を開き、run 実行後に必ず解放する。
// options.create === false なら既存ジャーナルを再オープンする（プロセス再起動後の復元を模擬）。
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
      now: () => 1_000,
      ...(create === undefined ? {} : { create }),
    });
    return await run(authority);
  } finally {
    await lease.release().catch(() => undefined);
  }
}

const TRUSTED = { class: 'trusted_entry' } as const;

interface Refs {
  readonly input: ManagedSessionDurableRef;
  readonly result: ManagedSessionDurableRef;
  readonly receipt: ManagedSessionDurableRef;
  readonly content: ManagedSessionDurableRef;
}

// 【補足】レコードが参照する永続リソースを事前にストアへ公開する（コミット時に存在が検査されるため）。
async function publishRefs(harness: Harness): Promise<Refs> {
  return {
    input: await harness.store.publish(
      'managed-input',
      Buffer.from('{"prompt":"review the diff"}', 'utf8'),
    ),
    result: await harness.store.publish(
      'managed-child-result',
      Buffer.from('{"summary":"clean"}', 'utf8'),
    ),
    receipt: await harness.store.publish(
      'managed-runtime-receipt',
      Buffer.from('{"outcome":"settled"}', 'utf8'),
    ),
    content: await harness.store.publish(
      'managed-team-content',
      Buffer.from('check the tests too', 'utf8'),
    ),
  };
}

/** A child run's revisions, from launch to its settled result. （子実行の起動から結果確定までのリビジョン列） */
// 【補足】[0] launched → [1] dispatched → [2] attached（子セッション session-<runId> 確定）→ [3] settled。
// メンバーは子 Session 実行として参加するため、まず子実行をコミットしておく必要がある。
function childLife(
  refs: Refs,
  childRunId: string,
  childSessionId = `session-${childRunId}`,
): ChildSessionRun[] {
  const launched = childLaunchBody({
    childRunId,
    ownerScopeId: 'scope-main',
    rootSessionId: sessionId,
    completion: 'sent',
    inputRef: refs.input,
    workspaceMode: 'shared',
    workingDirectory: '.',
    executionCallId: `call-${childRunId}`,
    definition: {
      definitionId: 'agent-def-1',
      definitionRevision: 1,
      definitionDigest: 'f'.repeat(64),
    },
  });
  const dispatched = childDispatchBody(launched, {
    dispatchId: `dispatch-${childRunId}`,
    runtime: { runtimeBindingId: 'binding-1', generation: '1' },
  });
  const attached = childAttachBody(dispatched, { childSessionId });
  const settled = childSettleCompletedBody(attached, {
    resultRef: refs.result,
    terminalReceiptRef: refs.receipt,
  });
  return [launched, dispatched, attached, settled];
}

// 【補足】commitTeamRecord 操作で 1 リビジョンをコミットする。commandId は連番で毎回新しくする
// （同じ ID だとリプレイ扱いになるため）。
function commit(
  harness: Harness,
  authority: LocalManagedSessionAuthority,
  domain: ManagedSessionDomain,
  record: unknown,
) {
  harness.commands += 1;
  return authority.commitExtensionRecord(
    {
      operation: 'commitTeamRecord',
      commandId: `command-${harness.commands}`,
      sessionKey,
      contentDigest: 'd'.repeat(64),
    },
    { domain, record },
    TRUSTED,
  );
}

/** Commits the first `count` revisions of a child run. （子実行の先頭 `count` 個のリビジョンをコミットする） */
async function commitChild(
  harness: Harness,
  authority: LocalManagedSessionAuthority,
  life: readonly ChildSessionRun[],
  count: number,
): Promise<void> {
  for (const record of life.slice(0, count)) {
    await commit(harness, authority, 'child_run', record);
  }
}

// 【補足】外部実行を伴わない「論理的な」レコード用の run。state 以外はすべて null。
function logical(state: string) {
  return {
    state,
    reason: null,
    definition: null,
    executionCallId: null,
    effectId: null,
    dispatchId: null,
    deliveryId: null,
    execution: null,
    runtime: null,
    delivery: null,
  };
}

// 【補足】テスト用メンバー。alice は run-1、bob は run-2 の子実行として参加し、
// bob だけがプランモード必須（planModeRequired: true）。
const ALICE: TeamMember = {
  name: 'alice',
  childRunId: 'run-1',
  planModeRequired: false,
};
const BOB: TeamMember = {
  name: 'bob',
  childRunId: 'run-2',
  planModeRequired: true,
};

// 【補足】team_state レコードの雛形。membershipRevision はメンバー数 + 1（メンバー追加ごとに
// 増えるリビジョン）。deleted なら run は cancelled、それ以外は admitted。
function team(
  members: readonly TeamMember[],
  lifecycle = 'active',
  overrides: Record<string, unknown> = {},
) {
  return {
    teamId: 'team-1',
    name: 'review-team',
    leadSessionId: sessionId,
    lifecycle,
    membershipRevision: members.length + 1,
    members,
    run: logical(lifecycle === 'deleted' ? 'cancelled' : 'admitted'),
    ...overrides,
  };
}

// 【補足】team_task レコードの雛形（既定は team-1 の 1 番タスク、未割り当て・pending）。
// `??` は null/undefined のときだけ右辺を使う演算子（Java の Objects.requireNonNullElse に近い）。
function task(refs: Refs, overrides: Record<string, unknown> = {}) {
  const status = (overrides['status'] as string | undefined) ?? 'pending';
  return {
    teamId: 'team-1',
    taskId: 'task-1',
    number: 1,
    subject: 'Audit the diff',
    descriptionRef: refs.content,
    activeForm: null,
    metadataRef: null,
    owner: null,
    status,
    blockedBy: [],
    run: logical(status === 'deleted' ? 'cancelled' : 'admitted'),
    ...overrides,
  };
}

// 【補足】team_message レコードの雛形（既定はリーダー → alice）。planned の間は宛先セッション未確定、
// accepted/consumed になると inputId が付く。配送状態は run.delivery.state で表す。
function message(
  refs: Refs,
  state = 'planned',
  overrides: Record<string, unknown> = {},
) {
  const accepted = state === 'accepted' || state === 'consumed';
  return {
    teamId: 'team-1',
    messageId: 'message-1',
    kind: 'message',
    from: 'leader',
    to: 'alice',
    contentRef: refs.content,
    contentDigest: refs.content.digest,
    targetSessionId: state === 'planned' ? null : 'session-run-1',
    inputId: accepted ? 'message-1:input' : null,
    run: {
      ...logical('settled'),
      executionCallId: 'call-send-1',
      delivery: { target: 'session', state },
    },
    ...overrides,
  };
}

// 【補足】team_plan レコードの雛形（bob の計画承認リクエスト、判定前なので waiting）。
function plan(refs: Refs, overrides: Record<string, unknown> = {}) {
  return {
    teamId: 'team-1',
    requestId: 'request-1',
    member: 'bob',
    planRevision: 1,
    planRef: refs.content,
    decision: null,
    feedbackRef: null,
    run: logical('waiting'),
    ...overrides,
  };
}

/** A team with alice and bob, both attached and running. （alice と bob の両方がアタッチ済みで稼働中のチーム） */
// 【補足】run-1・run-2 を attached までコミットし、team_state を [] → [alice] → [alice, bob] の
// 3 リビジョンで作る（メンバーは 1 人ずつ追加される）。
async function staffed(
  harness: Harness,
  authority: LocalManagedSessionAuthority,
  refs: Refs,
): Promise<void> {
  await commitChild(harness, authority, childLife(refs, 'run-1'), 3);
  await commitChild(harness, authority, childLife(refs, 'run-2'), 3);
  await commit(harness, authority, 'team_state', team([]));
  await commit(harness, authority, 'team_state', team([ALICE]));
  await commit(harness, authority, 'team_state', team([ALICE, BOB]));
}

// 【補足】ドメインのレコード本体が何個公開されたかを数える。拒否時に本体が公開されていない
// （孤立した本体が残らない）ことの確認に使う。ディレクトリが無ければ 0。
async function publishedBodies(
  harness: Harness,
  domain: string,
): Promise<number> {
  try {
    return (
      await fs.readdir(
        path.join(
          harness.runtimeBaseDir,
          'resources',
          sessionId,
          `managed-${domain}`,
        ),
      )
    ).length;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

describe('managed session authority team records (H4e)', () => {
  // 【補足】ゲートの持ち上げを止めた（teams = false）状態で、有効な team_state / team_task はコミットされ
  // 本体が 1 つ公開される一方、未有効の team_message / team_plan は本体公開前に拒否されること。
  it('commits the enabled team domains and refuses the disabled ones without publishing them', async () => {
    enablement.teams = false;
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const records = {
      team_state: team([]),
      team_task: task(refs),
      team_message: message(refs),
      team_plan: plan(refs),
    };
    await withAuthority(harness, async (authority) => {
      for (const domain of TEAM_DOMAINS) {
        if (domain === 'team_state' || domain === 'team_task') {
          await commit(harness, authority, domain, records[domain]);
          expect(await publishedBodies(harness, domain)).toBe(1);
          continue;
        }
        await expect(
          commit(harness, authority, domain, records[domain]),
        ).rejects.toThrow(
          `domain ${domain} is registered but not enabled for submission.`,
        );
        expect(await publishedBodies(harness, domain)).toBe(0);
      }
    });
  });

  // 【補足】正常系の一連の流れ: チーム作成 → タスク 2 件（task-2 は task-1 に依存し alice が着手）→
  // リーダーから alice へのメッセージ（planned〜consumed）→ alice からリーダーへの報告 → bob の計画を承認 →
  // チームを closing → deleted。再オープン後に各レコードの最終リビジョンと内容が復元され、
  // どれもタスクを持たない（task: null）ことを確認する。
  it('chains a team, its board, its mailbox and a plan, and rebuilds them', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const done = task(refs, { status: 'completed', owner: 'leader' });
    const claimed = task(refs, {
      taskId: 'task-2',
      number: 2,
      blockedBy: ['task-1'],
      owner: 'alice',
      status: 'in_progress',
    });
    const reported = message(refs, 'accepting', {
      messageId: 'message-2',
      from: 'alice',
      to: 'leader',
      targetSessionId: sessionId,
    });
    const approved = plan(refs, {
      decision: 'approved',
      run: logical('settled'),
    });
    await withAuthority(harness, async (authority) => {
      await staffed(harness, authority, refs);
      await commit(harness, authority, 'team_task', task(refs));
      await commit(harness, authority, 'team_task', {
        ...claimed,
        owner: null,
        status: 'pending',
      });
      await commit(harness, authority, 'team_task', claimed);
      await commit(harness, authority, 'team_task', done);
      for (const state of ['planned', 'accepting', 'accepted', 'consumed']) {
        await commit(harness, authority, 'team_message', message(refs, state));
      }
      await commit(harness, authority, 'team_message', {
        ...reported,
        targetSessionId: null,
        run: {
          ...reported.run,
          delivery: { target: 'session', state: 'planned' },
        },
      });
      await commit(harness, authority, 'team_message', reported);
      await commit(harness, authority, 'team_plan', plan(refs));
      const decided = await commit(harness, authority, 'team_plan', approved);
      expect(decided).toMatchObject({
        domain: 'team_plan',
        recordId: 'request-1',
        taskId: null,
        revision: 2,
      });
      await commit(
        harness,
        authority,
        'team_state',
        team([ALICE, BOB], 'closing'),
      );
      await commit(
        harness,
        authority,
        'team_state',
        team([ALICE, BOB], 'deleted'),
      );
    });
    await withAuthority(
      harness,
      async (authority) => {
        const expected: Array<[ManagedSessionDomain, string, number, unknown]> =
          [
            ['team_state', 'team-1', 5, team([ALICE, BOB], 'deleted')],
            ['team_task', 'task-1', 2, done],
            ['team_task', 'task-2', 2, claimed],
            ['team_message', 'message-1', 4, message(refs, 'consumed')],
            ['team_message', 'message-2', 2, reported],
            ['team_plan', 'request-1', 2, approved],
          ];
        for (const [domain, recordId, revision, record] of expected) {
          expect(authority.extensionRecord(domain, recordId)).toMatchObject({
            revision,
            record,
            task: null,
          });
        }
      },
      { create: false },
    );
  });

  // 【補足】チームはリーダーのジャーナルにだけ存在するので、leadSessionId が別セッションなら拒否されること。
  it('refuses a team that another Session leads', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      await expect(
        commit(
          harness,
          authority,
          'team_state',
          team([], 'active', { leadSessionId: 'session-other' }),
        ),
      ).rejects.toThrow('Team must be led by this Session.');
      expect(await publishedBodies(harness, 'team_state')).toBe(0);
    });
  });

  // 【補足】メンバーとして追加できるのは「このセッションの、終了していない子 Session 実行」だけ。
  // 子実行が無い・shell 型・既に settled のいずれも拒否され、launched だけの実行（アタッチ前）は受理されること。
  it('admits a member only as a live child Session run of this Session', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const refusal =
      'Team member must join as a child Session run of this Session that has not ended.';
    await withAuthority(harness, async (authority) => {
      await commit(harness, authority, 'team_state', team([]));
      await expect(
        commit(harness, authority, 'team_state', team([ALICE])),
      ).rejects.toThrow(refusal);
      enablement.shellKind = true;
      await commit(harness, authority, 'child_run', {
        kind: 'shell',
        shellId: 'shell-1',
        ownerScopeId: 'scope-main',
        commandRef: refs.input,
        startReceiptRef: null,
        outputRef: null,
        stopReason: null,
        stopRequested: false,
        exitCode: null,
        exitSignal: null,
        run: {
          ...logical('admitted'),
          executionCallId: 'call-shell-1',
          execution: 'intent',
        },
      });
      await expect(
        commit(
          harness,
          authority,
          'team_state',
          team([{ ...ALICE, childRunId: 'shell-1' }]),
        ),
      ).rejects.toThrow(refusal);
      await commitChild(harness, authority, childLife(refs, 'run-1'), 4);
      await expect(
        commit(harness, authority, 'team_state', team([ALICE])),
      ).rejects.toThrow(refusal);
      // A run that only launched is live: it may join before it attaches.
      // 起動しただけの実行も稼働中である: アタッチ前でも参加できる。
      await commitChild(harness, authority, childLife(refs, 'run-2'), 1);
      await commit(
        harness,
        authority,
        'team_state',
        team([{ ...BOB, name: 'alice' }]),
      );
    });
  });

  // 【補足】メンバー検査は新しく加わったメンバーにだけ掛かるので、既に参加済みの alice の子実行が
  // 終了した後でも、同じメンバー構成で team_state を更新（closing）できること。
  it('keeps a member that already joined after its run ends', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await staffed(harness, authority, refs);
      await commit(
        harness,
        authority,
        'child_run',
        childLife(refs, 'run-1')[3],
      );
      await commit(
        harness,
        authority,
        'team_state',
        team([ALICE, BOB], 'closing'),
      );
    });
  });

  // 【補足】1 つの子実行は 1 つのチームにしか所属できない。元のチームが deleted になった後でも、
  // 名前を変えて（robert）別チームへ参加させることはできないこと。
  it('keeps each child run in one team, even after that team is deleted', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const other = (members: readonly TeamMember[], lifecycle = 'active') =>
      team(members, lifecycle, { teamId: 'team-2', name: 'other-team' });
    await withAuthority(harness, async (authority) => {
      await staffed(harness, authority, refs);
      await commit(harness, authority, 'team_state', other([]));
      await expect(
        commit(harness, authority, 'team_state', other([BOB])),
      ).rejects.toThrow(
        "Team member's child run must belong to no other team.",
      );
      await commit(
        harness,
        authority,
        'team_state',
        team([ALICE, BOB], 'closing'),
      );
      await commit(
        harness,
        authority,
        'team_state',
        team([ALICE, BOB], 'deleted'),
      );
      await expect(
        commit(
          harness,
          authority,
          'team_state',
          other([{ ...BOB, name: 'robert' }]),
        ),
      ).rejects.toThrow(
        "Team member's child run must belong to no other team.",
      );
    });
  });

  // 【補足】タスク・メッセージ・計画の新規作成はチームが存在し active のときだけ可能。チームを closing に
  // した後は新規作成が拒否されるが、既に開いているレコードの後続リビジョン（配送の進行・タスク削除・
  // 計画の取り消し）は引き続きコミットでき、残りを処理し切れる（drain）こと。
  it('opens team records only in an active team, and lets open ones drain', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const refusal = 'Team record must open in an active team of this Session.';
    await withAuthority(harness, async (authority) => {
      for (const [domain, record] of [
        ['team_task', task(refs)],
        ['team_message', message(refs)],
        ['team_plan', plan(refs)],
      ] as const) {
        await expect(
          commit(harness, authority, domain, record),
        ).rejects.toThrow(refusal);
      }
      await staffed(harness, authority, refs);
      await commit(harness, authority, 'team_message', message(refs));
      await commit(harness, authority, 'team_task', task(refs));
      await commit(harness, authority, 'team_plan', plan(refs));
      await commit(
        harness,
        authority,
        'team_state',
        team([ALICE, BOB], 'closing'),
      );
      for (const [domain, record] of [
        ['team_task', task(refs, { taskId: 'task-2', number: 2 })],
        ['team_message', message(refs, 'planned', { messageId: 'message-2' })],
        ['team_plan', plan(refs, { requestId: 'request-2' })],
      ] as const) {
        await expect(
          commit(harness, authority, domain, record),
        ).rejects.toThrow(refusal);
      }
      await commit(
        harness,
        authority,
        'team_message',
        message(refs, 'accepting'),
      );
      await commit(
        harness,
        authority,
        'team_task',
        task(refs, { status: 'deleted' }),
      );
      await commit(
        harness,
        authority,
        'team_plan',
        plan(refs, { run: logical('cancelled') }),
      );
    });
  });

  // 【補足】タスク番号はチーム内で一意。削除済みタスクの番号も再利用できないが、
  // 別チーム（team-2）なら同じ番号を使えること。
  it('keeps task numbers unique within a team', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await staffed(harness, authority, refs);
      await commit(
        harness,
        authority,
        'team_state',
        team([], 'active', {
          teamId: 'team-2',
          name: 'other-team',
        }),
      );
      await commit(harness, authority, 'team_task', task(refs));
      await commit(
        harness,
        authority,
        'team_task',
        task(refs, { taskId: 'task-1', status: 'deleted' }),
      );
      // A deleted task keeps its number.
      // 削除されたタスクも自分の番号を保持し続ける。
      await expect(
        commit(
          harness,
          authority,
          'team_task',
          task(refs, { taskId: 'task-2' }),
        ),
      ).rejects.toThrow('Team task number must be unique in its team.');
      await commit(
        harness,
        authority,
        'team_task',
        task(refs, { taskId: 'task-2', teamId: 'team-2' }),
      );
    });
  });

  // 【補足】タスクの担当者（owner）はリーダー（'leader'）かチームメンバーだけ。部外者 carol は開始時も
  // 後続リビジョンでも拒否され、null（担当解除）は許されること。
  it('gives a task only to the leader or a member of its team', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const refusal =
      'Team task owner must be the leader or a member of its team.';
    await withAuthority(harness, async (authority) => {
      await staffed(harness, authority, refs);
      await expect(
        commit(harness, authority, 'team_task', task(refs, { owner: 'carol' })),
      ).rejects.toThrow(refusal);
      await commit(
        harness,
        authority,
        'team_task',
        task(refs, { owner: 'leader' }),
      );
      await commit(
        harness,
        authority,
        'team_task',
        task(refs, { owner: 'bob' }),
      );
      await expect(
        commit(harness, authority, 'team_task', task(refs, { owner: 'carol' })),
      ).rejects.toThrow(refusal);
      await commit(
        harness,
        authority,
        'team_task',
        task(refs, { owner: null }),
      );
    });
  });

  // 【補足】依存（blockedBy）は同じチームの既存タスクだけを指せる（存在しない・他チームは拒否）。
  // task-1 ← task-2 ← task-3 の鎖に対し task-1 を task-3 や task-2 に依存させると循環になるので拒否、
  // task-3 が task-2 と task-1 の両方に依存する（同じ先への 2 経路）のは循環ではないので受理されること。
  // `at` はタスク ID・番号・依存だけを指定して task() を呼ぶ短縮ヘルパー。
  it('refuses a dependency outside the team or one that closes a cycle', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const at = (taskId: string, number: number, blockedBy: string[] = []) =>
      task(refs, { taskId, number, blockedBy });
    await withAuthority(harness, async (authority) => {
      await staffed(harness, authority, refs);
      await commit(
        harness,
        authority,
        'team_state',
        team([], 'active', {
          teamId: 'team-2',
          name: 'other-team',
        }),
      );
      await commit(
        harness,
        authority,
        'team_task',
        task(refs, { taskId: 'elsewhere', teamId: 'team-2' }),
      );
      await expect(
        commit(harness, authority, 'team_task', at('task-1', 1, ['missing'])),
      ).rejects.toThrow('Team task must be blocked only by tasks of its team.');
      await expect(
        commit(harness, authority, 'team_task', at('task-1', 1, ['elsewhere'])),
      ).rejects.toThrow('Team task must be blocked only by tasks of its team.');
      await commit(harness, authority, 'team_task', at('task-1', 1));
      await commit(
        harness,
        authority,
        'team_task',
        at('task-2', 2, ['task-1']),
      );
      await commit(
        harness,
        authority,
        'team_task',
        at('task-3', 3, ['task-2']),
      );
      await expect(
        commit(harness, authority, 'team_task', at('task-1', 1, ['task-3'])),
      ).rejects.toThrow('Team task dependencies must not form a cycle.');
      await expect(
        commit(harness, authority, 'team_task', at('task-1', 1, ['task-2'])),
      ).rejects.toThrow('Team task dependencies must not form a cycle.');
      // A second path to the same blocker is no cycle.
      // 同じブロッカーへの 2 本目の経路は循環ではない。
      await commit(
        harness,
        authority,
        'team_task',
        at('task-3', 3, ['task-2', 'task-1']),
      );
    });
  });

  // 【補足】チームメッセージの経路規則:
  //   1. 送信者・受信者はリーダーかメンバーのみ（carol は拒否）
  //   2. 後続リビジョンで宛先を部外者に変えると ManagedSessionConflictError で拒否され、記録は変わらない
  //   3. targetSessionId は受信者のセッション（リーダーならこのセッション、メンバーならアタッチした子セッション）
  //      と一致しなければならない
  //   4. アタッチ前のメンバー（dave = run-3 は launched のみ）宛ては planned のまま進めない
  it("routes a message only within the team and to its recipient's Session", async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const DAVE: TeamMember = {
      name: 'dave',
      childRunId: 'run-3',
      planModeRequired: false,
    };
    const routing =
      'Team message must travel between the leader and members of its team.';
    const targeting = 'Team message must target the Session of its recipient.';
    await withAuthority(harness, async (authority) => {
      await staffed(harness, authority, refs);
      await commitChild(harness, authority, childLife(refs, 'run-3'), 1);
      await commit(harness, authority, 'team_state', team([ALICE, BOB, DAVE]));
      await expect(
        commit(
          harness,
          authority,
          'team_message',
          message(refs, 'planned', {
            from: 'carol',
          }),
        ),
      ).rejects.toThrow(routing);
      await expect(
        commit(
          harness,
          authority,
          'team_message',
          message(refs, 'planned', {
            to: 'carol',
          }),
        ),
      ).rejects.toThrow(routing);
      await commit(harness, authority, 'team_message', message(refs));
      // A successor that readdresses the message to a stranger is refused
      // as the conflict it is, before anything looks its recipient up.
      // メッセージの宛先を部外者に変える後続リビジョンは、受信者を探しにいく前に、
      // 本来そうであるとおり衝突（conflict）として拒否される。
      // 【補足】同じ Promise に対して 2 回 expect し、エラーの型とメッセージの両方を確認している。
      const readdressed = commit(
        harness,
        authority,
        'team_message',
        message(refs, 'accepting', { to: 'carol' }),
      );
      await expect(readdressed).rejects.toBeInstanceOf(
        ManagedSessionConflictError,
      );
      await expect(readdressed).rejects.toThrow(routing);
      expect(
        authority.extensionRecord('team_message', 'message-1'),
      ).toMatchObject({ revision: 1, record: message(refs) });
      await expect(
        commit(
          harness,
          authority,
          'team_message',
          message(refs, 'accepting', {
            targetSessionId: 'session-run-2',
          }),
        ),
      ).rejects.toThrow(targeting);
      await commit(
        harness,
        authority,
        'team_message',
        message(refs, 'accepting'),
      );
      // dave's run has not attached, so a message to him stays planned.
      // dave の実行はまだアタッチしていないので、彼宛てのメッセージは planned のまま留まる。
      const toDave = (state: string, targetSessionId: string | null) =>
        message(refs, state, {
          messageId: 'message-2',
          from: 'alice',
          to: 'dave',
          targetSessionId,
        });
      await commit(harness, authority, 'team_message', toDave('planned', null));
      await expect(
        commit(
          harness,
          authority,
          'team_message',
          toDave('accepting', 'session-run-3'),
        ),
      ).rejects.toThrow(targeting);
      const toLeader = (targetSessionId: string | null, state = 'accepting') =>
        message(refs, state, {
          messageId: 'message-3',
          from: 'bob',
          to: 'leader',
          targetSessionId,
        });
      await commit(
        harness,
        authority,
        'team_message',
        toLeader(null, 'planned'),
      );
      await expect(
        commit(harness, authority, 'team_message', toLeader('session-run-2')),
      ).rejects.toThrow(targeting);
      await commit(harness, authority, 'team_message', toLeader(sessionId));
    });
  });

  // 【補足】計画承認リクエストを出せるのは planModeRequired が true のメンバー（bob）だけ。
  // プランモード不要の alice や部外者 carol からのリクエストは拒否されること。
  it('takes a plan request only from a member that must plan', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const refusal =
      'Team plan must come from a member of its team that requires plan mode.';
    await withAuthority(harness, async (authority) => {
      await staffed(harness, authority, refs);
      await expect(
        commit(
          harness,
          authority,
          'team_plan',
          plan(refs, { member: 'alice' }),
        ),
      ).rejects.toThrow(refusal);
      await expect(
        commit(
          harness,
          authority,
          'team_plan',
          plan(refs, { member: 'carol' }),
        ),
      ).rejects.toThrow(refusal);
      await commit(harness, authority, 'team_plan', plan(refs));
    });
  });

  // 【補足】レコードが参照するリソース（説明・メタデータ・本文・計画・フィードバック）のどれか 1 つでも
  // ストアに存在しなければ、コミット時のリソース検査で拒否されること。
  it('refuses a team record whose content this Session does not hold', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const missing = { ...refs.content, resourceId: 'never-published' };
    await withAuthority(harness, async (authority) => {
      await staffed(harness, authority, refs);
      for (const [domain, record] of [
        ['team_task', task(refs, { descriptionRef: missing })],
        ['team_task', task(refs, { metadataRef: missing })],
        ['team_message', message(refs, 'planned', { contentRef: missing })],
        ['team_plan', plan(refs, { planRef: missing })],
        [
          'team_plan',
          plan(refs, {
            decision: 'rejected',
            feedbackRef: missing,
            run: logical('settled'),
          }),
        ],
      ] as const) {
        await expect(
          commit(harness, authority, domain, record),
        ).rejects.toThrow('resource never-published is not present');
      }
    });
  });
});
