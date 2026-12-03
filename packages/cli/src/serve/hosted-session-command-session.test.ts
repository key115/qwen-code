/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-session-command-session.ts（エージェントチームの
// メンバー（子セッション）→ リーダー（親セッション）間のコマンドチャネル）の結合テスト。
// モックではなく、一時ディレクトリ上に本物のマネージドセッション（openManagedSession）を開き、
// ジャーナルへの実際のコミットを通して次を検証する:
// - メンバー側: runCommand → handover → answered → commitConsumed の状態遷移（planned →
//   accepting → accepted → consumed）、冪等な再実行（replay）、証拠不一致の競合、各種上限
// - 応答確認（ACK）が失われた追記（lost-acknowledgement）を再試行前に確定させる処理
// - リーダー側: execute によるボード読み書き・計画提出（plan_submit）・メンバー間メッセージ
//   （member_message）と、受領（receipt）のコミットによる冪等性、送信者の資格判定、各種上限
// テスト名の H4e-b3 / R1-6 などは設計・レビュー段階の識別子（docs/design 側の番号）。
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// 【補足】team_plan ドメインの有効/無効をテストごとに切り替えるためのフラグ。
// vi.hoisted() は vi.mock() のファクトリより先に評価されるよう巻き上げられる値を作る
// （vi.mock はファイル先頭へ巻き上げられるため、普通の const ではファクトリから参照できない）。
// 下の vi.mock は managed-session-records.js の本物の実装をほぼそのまま使い、
// assertManagedSessionDomainEnabled だけを「planGate.enabled が true なら team_plan を許可」
// に差し替える。本番では team_plan ドメインは未有効のため、計画提出の経路を試すのに必要。
const planGate = vi.hoisted(() => ({ enabled: false }));
vi.mock(
  '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js')
      >();
    return {
      ...actual,
      assertManagedSessionDomainEnabled: (
        domain: Parameters<typeof actual.assertManagedSessionDomainEnabled>[0],
      ) => {
        if (domain === 'team_plan' && planGate.enabled) return;
        actual.assertManagedSessionDomainEnabled(domain);
      },
    };
  },
);
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import {
  outboundCommandBody,
  sessionCommandId,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-command-operations.js';
import { MANAGED_SESSION_COMMAND_LIMITS } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-command-record.js';
import { ManagedSessionConflictError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { ManagedSessionAppendUnsettledError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  isChildSessionRun,
  parseChildRun,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-record.js';
import { parseSessionMessage } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-message-record.js';
import { sessionMessageInputId } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-message-operations.js';
import {
  HostedChildAgentSession,
  type HostedChildAgentStore,
} from './hosted-child-agent-session.js';
import {
  HostedSessionCommandSession,
  SessionCommandBlockedError,
  SessionCommandRefusalError,
} from './hosted-session-command-session.js';
import {
  HostedSessionMessageSession,
  memberMessageContent,
} from './hosted-session-message-session.js';
import { memberMessageId } from './hosted-member-chain.js';
import { HostedTeamSession } from './hosted-team-session.js';
import { isSlowTestHost } from '../test-utils/slow-test-host.js';

// H4e-b3: `session_command` is enabled for real, so this suite drives the
// funnel with no enablement mock. The member side only needs its own
// lineage Session; the lead side additionally needs the member's run
// launched and attached in its own journal — that binding is what the
// inbound lineage rule proves.
//
// 日本語
// H4e-b3: `session_command` ドメインは実際に有効化されているので、このスイートは有効化の
// モック無しで合流処理（funnel）を動かす。メンバー側に必要なのは自分の系譜（lineage）を持つ
// Session だけ。リーダー側はさらに、メンバーの実行（run）が自分のジャーナル内で起動され
// attach されている必要がある — その結び付きこそが、inbound の系譜規則が証明するものだから。
// 【補足】以下の roots / sessions は afterEach で後片付けするための登録リスト。
// PARENT はリーダー、CHILD はメンバーのセッション ID、LEAF_RUN はリーダー側でメンバーを
// 表す子実行（child run）の ID。

const roots: string[] = [];
const sessions: ManagedSession[] = [];
const pendingBudgetTests: Array<Promise<void>> = [];
const PARENT = randomUUID();
const CHILD = randomUUID();
const LEAF_RUN = 'run-1';

afterEach(async () => {
  // Vitest aborts a timed-out body without awaiting its current write. Each
  // promise is also returned to Vitest, so draining it does not hide failures.
  //
  // 日本語
  // Vitest はタイムアウトしたテスト本体を、実行中の書き込みの完了を待たずに打ち切る。
  // 各 Promise は Vitest にも返しているので、ここで待ち切って（drain）も失敗が隠れることはない。
  // 【補足】待たずにディレクトリを削除すると、書き込み途中のファイル操作が失敗して
  // 次のテストに無関係なエラーが漏れ出すため。その後、planGate を既定値に戻し、
  // 開いたセッションを close し、一時ディレクトリを削除する。
  await Promise.allSettled(pendingBudgetTests.splice(0));
  planGate.enabled = false;
  for (const session of sessions.splice(0)) await session.close();
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

// 【補足】一時ディレクトリ上に本物のマネージドセッションを 1 つ作って開くヘルパー。
// テナント/ワークスペースは固定値で、定義（definition）とルートスナップショットは
// 空 JSON をリソースストアに publish したものを使う（テストに中身は不要なため）。
async function open(sessionId: string): Promise<ManagedSession> {
  const root = await mkdtemp(path.join(tmpdir(), 'hosted-command-'));
  roots.push(root);
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId,
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  const session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'transcript.jsonl'),
    sessionId,
    sessionKey,
    version: 'test',
    workerId: 'worker',
    activationLeaseDurationMs: 60_000,
    create: {
      definitionRef: await resources.publish(
        'managed-definition',
        Buffer.from('{}'),
      ),
      rootSnapshotRef: await resources.publish(
        'managed-root',
        Buffer.from('{}'),
      ),
      createdBy: 'test',
    },
  });
  sessions.push(session);
  return session;
}

// 【補足】テストで扱う「片側（メンバー側またはリーダー側）」一式。
// session: 本物のマネージドセッション、children: 子実行の管理、commands: テスト対象。
interface Side {
  readonly session: ManagedSession;
  readonly children: HostedChildAgentSession;
  readonly commands: HostedSessionCommandSession;
}

// 【補足】Side を組み立てる。lineage（親セッション ID と親側の子実行 ID）を渡すと
// 「子セッション（メンバー）」として、省略するとリーダー（系譜なし）として振る舞う。
async function side(
  sessionId: string,
  lineage?: { parentSessionId: string; parentChildRunId: string },
): Promise<Side> {
  const session = await open(sessionId);
  const store = { authority: session.authority, resources: session.resources };
  const key = session.authority.sessionHeader.sessionKey;
  const children = new HostedChildAgentSession(store, key);
  return {
    session,
    children,
    commands: new HostedSessionCommandSession(store, key, children, lineage),
  };
}

// 【補足】メンバー側（CHILD、親は PARENT の LEAF_RUN）を作る。
async function memberSide(): Promise<Side> {
  return side(CHILD, {
    parentSessionId: PARENT,
    parentChildRunId: LEAF_RUN,
  });
}

/**
 * A member side whose next extension commit lands durably but reports an
 * unknown outcome: the record is withheld from the authority's view until
 * `settlePendingAppend()` applies it, exactly the landed-with-lost-ack shape
 * a retry must settle before reading replay state.
 *
 * 日本語
 * 次の拡張レコードのコミットが永続的には書き込まれたのに、結果不明（unknown outcome）を
 * 報告するメンバー側。レコードは `settlePendingAppend()` が適用するまで authority の見え方から
 * 隠される。これはまさに「書き込みは成功したが ACK が失われた」形であり、再試行は再生用の状態を
 * 読む前にこれを確定（settle）させなければならない。
 *
 * 【補足】実装の仕組み:
 * 1. Proxy（JavaScript の動的プロキシ。Java の java.lang.reflect.Proxy に近い）で authority と
 *    resources を包み、特定のメソッドだけ差し替える。
 * 2. armNextCommit() 後の最初の commitExtensionRecord は引数を pending に退避し、
 *    ManagedSessionAppendUnsettledError を投げる（実際にはまだ書いていない）。
 * 3. settlePendingAppend() が呼ばれたら退避していた引数で本当にコミットする。
 * 4. publish は回数を数え、再試行でリソースが二重 publish されないことを publications() で確認する。
 * それ以外のメソッドは bind(target) して本物に委譲する（this が Proxy にならないようにするため）。
 */
async function lostAckMemberSide(): Promise<{
  readonly member: Side;
  armNextCommit(): void;
  publications(kind: string): number;
}> {
  const session = await open(CHILD);
  let pending:
    | Parameters<typeof session.authority.commitExtensionRecord>
    | undefined;
  let armed = false;
  const published: string[] = [];
  const publish = async (kind: string, bytes: Buffer) => {
    const ref = await session.resources.publish(kind, bytes);
    published.push(kind);
    return ref;
  };
  const resources = new Proxy(session.resources, {
    get(target, prop) {
      if (prop === 'publish') return publish;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const authority = new Proxy(session.authority, {
    get(target, prop) {
      if (prop === 'settlePendingAppend') {
        return async () => {
          const next = pending;
          pending = undefined;
          if (next !== undefined) await target.commitExtensionRecord(...next);
        };
      }
      if (prop === 'commitExtensionRecord') {
        return async (
          ...args: Parameters<typeof target.commitExtensionRecord>
        ) => {
          if (armed) {
            armed = false;
            pending = args;
            throw new ManagedSessionAppendUnsettledError(
              new Error('acknowledgement lost after the append landed'),
            );
          }
          return target.commitExtensionRecord(...args);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const store = {
    authority: authority as unknown as HostedChildAgentStore['authority'],
    resources: resources as unknown as HostedChildAgentStore['resources'],
  };
  const key = session.authority.sessionHeader.sessionKey;
  const children = new HostedChildAgentSession(store, key);
  return {
    member: {
      session,
      children,
      commands: new HostedSessionCommandSession(store, key, children, {
        parentSessionId: PARENT,
        parentChildRunId: LEAF_RUN,
      }),
    },
    armNextCommit: () => {
      armed = true;
    },
    publications: (kind) => published.filter((entry) => entry === kind).length,
  };
}

// 【補足】子実行の起動に必要なエージェント定義の参照（ID・リビジョン・ダイジェスト）のダミー値。
const DEFINITION = {
  definitionId: 'hosted-agent/hosted-workspace-shell/1',
  definitionRevision: 1,
  definitionDigest: 'f'.repeat(64),
};

// 【補足】リーダー側（PARENT）を作り、メンバー用の子実行 LEAF_RUN を
// admit（受理）→ dispatchStarted（起動）→ attach（CHILD セッションに結び付け）まで進める。
// これにより「LEAF_RUN の送信者は CHILD である」とリーダーのジャーナルから証明できる。
// `as never` は admit の厳密な引数型をテストで回避するための型アサーション。
async function leadSideSetup(): Promise<Side> {
  const lead = await side(PARENT, undefined);
  // The member's run in the lead's own journal, attached — an attached
  // child Session run that the inbound lineage rule can prove the
  // sender against.
  // 日本語: リーダー自身のジャーナルにある、attach 済みのメンバーの実行。inbound の系譜規則が
  // 送信者を照合できる、attach された子 Session の実行である。
  await lead.children.admit({
    completion: 'sent',
    childRunId: LEAF_RUN,
    ownerScopeId: PARENT,
    rootSessionId: PARENT,
    description: 'audit the diff',
    prompt: 'review the change',
    definition: DEFINITION,
    workingDirectory: '.',
    workspaceMode: 'shared',
    executionCallId: LEAF_RUN,
  } as never);
  await lead.children.dispatchStarted(LEAF_RUN, {
    dispatchId: `dispatch-${LEAF_RUN}`,
    runtime: { runtimeBindingId: 'binding-1', generation: '1' },
  });
  await lead.children.attach(LEAF_RUN, CHILD);
  return lead;
}

// 【補足】CHILD が送るコマンドの ID を、本番と同じ規則（送信者・プロンプトキー・callId から導出）で作る。
function commandIdOf(callId: string): string {
  return sessionCommandId({
    senderSessionId: CHILD,
    promptKey: 'prompt-1',
    callId,
  });
}

/** The lead with an open team and `bob` on it, running as LEAF_RUN. （チーム「Review」を開き、メンバー bob を LEAF_RUN として参加させたリーダー） */
async function leadWithTeam(): Promise<
  Side & { readonly teams: HostedTeamSession }
> {
  const lead = await leadSideSetup();
  const teams = new HostedTeamSession(
    {
      authority: lead.session.authority,
      resources: lead.session.resources,
    },
    lead.session.authority.sessionHeader.sessionKey,
  );
  await teams.run('team_create', { team_name: 'Review' }, 'prompt:call-team');
  const member = teams.admitMember('bob');
  expect(await teams.join({ ...member, childRunId: LEAF_RUN })).toEqual({
    joined: true,
  });
  return { ...lead, teams };
}

/**
 * b3c: the lead with further named members admitted, joined and running.
 * Positions follow join order: `bob` is always position 1 (LEAF_RUN).
 *
 * 日本語
 * b3c: さらに名前付きのメンバーを受理・参加・実行中にしたリーダー。名簿上の位置（position）は
 * 参加順で、`bob` は常に位置 1（LEAF_RUN）。
 * 【補足】各メンバーの子実行 ID は `run-<名前>`、セッション ID はランダム。
 * member_message の宛先テストで使う（例: ['alice'] なら alice は位置 2）。
 */
async function leadWithMembers(
  names: readonly string[],
): Promise<Side & { readonly teams: HostedTeamSession }> {
  const lead = await leadWithTeam();
  for (const [index, name] of names.entries()) {
    const childRunId = `run-${name}`;
    const sessionId = randomUUID();
    await lead.children.admit({
      completion: 'sent',
      childRunId,
      ownerScopeId: PARENT,
      rootSessionId: PARENT,
      description: `work of ${name}`,
      prompt: 'help out',
      definition: DEFINITION,
      workingDirectory: '.',
      workspaceMode: 'shared',
      executionCallId: childRunId,
    } as never);
    await lead.children.dispatchStarted(childRunId, {
      dispatchId: `dispatch-${childRunId}`,
      runtime: { runtimeBindingId: `binding-${index + 2}`, generation: '1' },
    });
    await lead.children.attach(childRunId, sessionId);
    const member = lead.teams.admitMember(name);
    expect(await lead.teams.join({ ...member, childRunId })).toEqual({
      joined: true,
    });
  }
  return lead;
}

/** The `msgc_` id of one roster position's message of one command. （あるコマンドが名簿の特定位置へ送るメッセージの `msgc_` ID。本番の導出規則と同じ） */
function memberMessageIdOf(commandId: string, position: number): string {
  return memberMessageId({
    leadSessionId: PARENT,
    commandId,
    position,
  });
}

/** The lead's outbound messages to one member's run, parsed. （リーダーから特定メンバーの実行へ送られた outbound メッセージをパースして返す。送信数の確認に使う） */
function sentToHead(
  lead: Side,
  childRunId: string,
): ReadonlyArray<ReturnType<typeof parseSessionMessage>> {
  return lead.session.authority
    .extensionRecordsInDomain('session_message')
    .map((entry) => parseSessionMessage(entry.record))
    .filter(
      (message) =>
        message.direction === 'outbound' && message.childRunId === childRunId,
    );
}

/** The Session a child run attached as — the target its messages must name. （子実行が attach したセッション ID。その実行宛てメッセージが宛先として指定すべき値） */
function attachedSessionOf(lead: Side, childRunId: string): string {
  const record = lead.session.authority.extensionRecord(
    'child_run',
    childRunId,
  );
  const run = record === undefined ? undefined : parseChildRun(record.record);
  if (
    run === undefined ||
    !isChildSessionRun(run) ||
    run.childSessionId === null
  ) {
    throw new Error(`Child run ${childRunId} has not attached.`);
  }
  return run.childSessionId;
}

/** The lead's relay verbs for its own outbound messages (H4d-b). （リーダー自身の outbound メッセージを handover / accepted へ進めるリレー操作（H4d-b）。メッセージを「配送済み」にしてから上限を試すのに使う） */
function leadRelay(lead: Side): HostedSessionMessageSession {
  return new HostedSessionMessageSession(
    {
      authority: lead.session.authority,
      resources: lead.session.resources,
    } as never,
    lead.session.authority.sessionHeader.sessionKey,
    lead.children,
    undefined,
  );
}

// 【補足】ボード読み取り（タスク一覧）・タスク作成・タスク更新の引数例。
// `as const` はリテラル型のまま固定し、読み取り専用にする指定（Java の final より強く、値の型まで固定）。
const TASK_LIST_ARGS = { status: 'pending' } as const;
const TASK_CREATE_ARGS = {
  subject: 'ship the fix',
  description: 'explain the change once',
} as const;
const TASK_UPDATE_ARGS = {
  taskId: '1',
  status: 'in_progress',
  owner: 'alice',
} as const;

// 【補足】コマンドチャネル全体の合流処理（funnel）を、メンバー側・リーダー側の両方から検証する。
describe('hosted-session-command-session funnel (H4e-b3)', () => {
  // 【補足】計画提出（plan_submit）の再生（replay）を検証する。
  // 1. team_plan 有効で teams.submitPlan を直接呼び、計画だけがコミットされた状態（受領なし）を作る。
  // 2. team_plan を無効に戻してから execute しても、既存の計画を見つけて 'answered' を返し、
  //    受領をコミットする（ドメインが後で無効化されても既にコミット済みの処理は完了できる）。
  // 3. 新しい commandId の計画提出は 'refused'（ドメイン無効のため）で、計画は 1 件のまま。
  // 4. 同じ commandId の再実行は保存済みの受領と完全一致する返信を返す。
  it('executes a plan submission and replays its real durable receipt', async () => {
    planGate.enabled = true;
    const lead = await leadSideSetup();
    const teams = new HostedTeamSession(
      { authority: lead.session.authority, resources: lead.session.resources },
      lead.session.authority.sessionHeader.sessionKey,
      lead.children,
    );
    await teams.run('team_create', { team_name: 'Review' }, 'create');
    await teams.join({
      ...teams.admitMember('bob'),
      childRunId: LEAF_RUN,
      planModeRequired: true,
    });
    const params = {
      commandId: commandIdOf('real-plan'),
      kind: 'plan_submit' as const,
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { plan: 'Read then edit' },
    };
    const original = await teams.submitPlan(
      params.commandId,
      LEAF_RUN,
      params.args.plan,
    );
    expect(await lead.commands.existingReply(params.commandId)).toBeUndefined();
    planGate.enabled = false;
    const reply = await lead.commands.execute(teams, params);
    expect(reply.outcome).toBe('answered');
    expect(JSON.stringify(reply)).toContain(original);
    expect(
      (
        await lead.commands.execute(teams, {
          ...params,
          commandId: commandIdOf('fresh-plan'),
        })
      ).outcome,
    ).toBe('refused');
    expect(
      lead.session.authority.extensionRecordsInDomain('team_plan'),
    ).toHaveLength(1);
    expect(await lead.commands.execute(teams, params)).toEqual(reply);
    expect(
      lead.session.authority.extensionRecordsInDomain('team_plan'),
    ).toHaveLength(1);
    expect(await lead.commands.existingReply(params.commandId)).toEqual(reply);
  });

  // 【補足】計画の差し替え（supersede）が途中で中断された後の回復を検証する。
  // 1. 最初の計画 'original' を提出しておく。
  // 2. Object.create で authority を継承した偽オブジェクトを作り、旧計画の取り消し（supersede）を
  //    コミットした直後に例外を投げさせる（= 部分的にしかコミットされていない状態を再現）。
  // 3. 子実行を完了させ、team_plan を無効化してから再実行 → 部分コミットが残っているので
  //    拒否ではなく SessionCommandBlockedError（ドメイン再有効化まで待機）になり、何もコミットしない。
  // 4. team_plan を再有効化して再実行すると、残りが完了し計画リビジョン 2 が待機状態になる。
  it('keeps a partial plan submission retryable across gate-off rollback', async () => {
    planGate.enabled = true;
    const lead = await leadSideSetup();
    const store = {
      authority: lead.session.authority,
      resources: lead.session.resources,
    };
    const key = lead.session.authority.sessionHeader.sessionKey;
    const teams = new HostedTeamSession(store, key, lead.children);
    await teams.run('team_create', { team_name: 'Review' }, 'create');
    await teams.join({
      ...teams.admitMember('bob'),
      childRunId: LEAF_RUN,
      planModeRequired: true,
    });
    await teams.submitPlan('original', LEAF_RUN, 'first');
    const params = {
      commandId: commandIdOf('replacement'),
      kind: 'plan_submit' as const,
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { plan: 'second' },
    };
    const interrupted = new HostedTeamSession(
      {
        ...store,
        authority: Object.create(store.authority, {
          commitExtensionRecord: {
            value: async (
              ...args: Parameters<typeof store.authority.commitExtensionRecord>
            ) => {
              const result = await store.authority.commitExtensionRecord(
                ...args,
              );
              if (
                args[0].commandId === `supersede:${params.commandId}:original`
              )
                throw new Error('cut after cancel');
              return result;
            },
          },
        }),
      },
      key,
      lead.children,
    );
    await expect(lead.commands.execute(interrupted, params)).rejects.toThrow(
      'cut after cancel',
    );
    await lead.children.settleCompleted(LEAF_RUN, {
      result: Buffer.from('done'),
      receipt: Buffer.from('{"outcome":"settled"}'),
    });
    planGate.enabled = false;
    await expect(lead.commands.execute(teams, params)).rejects.toBeInstanceOf(
      SessionCommandBlockedError,
    );
    expect(await lead.commands.existingReply(params.commandId)).toBeUndefined();
    expect(teams.plan(params.commandId)).toBeUndefined();
    planGate.enabled = true;
    expect(await lead.commands.execute(teams, params)).toMatchObject({
      outcome: 'answered',
    });
    expect(teams.plan(params.commandId)).toMatchObject({
      planRevision: 2,
      run: { state: 'waiting' },
    });
  });

  // 【補足】子実行の完了通知（リーダーへの入力）に「承認待ちの計画」の情報が含まれる条件を検証する。
  // 'waiting'（この実行の計画が承認待ち）のときだけ通知本文に requestId と計画本文が含まれ、
  // 計画本文は HTML エスケープ（< → &lt;）される。取り消し済み（cancelled）、承認済み（decided）、
  // 別の実行の通知（other-run）では含めない。リーダーのモデルが古い計画を誤って承認しないため。
  it.each(['waiting', 'cancelled', 'decided', 'other-run'] as const)(
    'accepts result notifications with only this run waiting plan: %s',
    async (state) => {
      planGate.enabled = true;
      const lead = await leadSideSetup();
      const teams = new HostedTeamSession(
        {
          authority: lead.session.authority,
          resources: lead.session.resources,
        },
        lead.session.authority.sessionHeader.sessionKey,
        lead.children,
      );
      await teams.run('team_create', { team_name: 'Review' }, 'create');
      await teams.join({
        ...teams.admitMember('bob'),
        childRunId: LEAF_RUN,
        planModeRequired: true,
      });
      const requestId = commandIdOf('notification-plan');
      expect(
        (
          await lead.commands.execute(teams, {
            commandId: requestId,
            kind: 'plan_submit',
            childRunId: LEAF_RUN,
            senderSessionId: CHILD,
            args: { plan: 'Review <special>' },
          })
        ).outcome,
      ).toBe('answered');
      await lead.children.settleCompleted(LEAF_RUN, {
        result: Buffer.from('done'),
        receipt: Buffer.from('{"outcome":"settled"}'),
      });
      if (state === 'cancelled')
        await teams.run('request_shutdown', { to: 'bob' }, 'stop');
      if (state === 'decided')
        await teams.run(
          'team_plan_approval',
          { request_id: requestId, action: 'approve' },
          'approve',
        );
      let notified = LEAF_RUN;
      if (state === 'other-run') {
        notified = 'other-run';
        await lead.children.admit({
          completion: 'sent',
          childRunId: notified,
          ownerScopeId: PARENT,
          rootSessionId: PARENT,
          description: 'other',
          prompt: 'other',
          definition: DEFINITION,
          workingDirectory: '.',
          workspaceMode: 'shared',
          executionCallId: notified,
        });
        await lead.children.dispatchStarted(notified, {
          dispatchId: 'other-dispatch',
          runtime: { runtimeBindingId: 'binding-1', generation: '1' },
        });
        await lead.children.attach(notified, 'other-session');
        await lead.children.settleCompleted(notified, {
          result: Buffer.from('done'),
          receipt: Buffer.from('{"outcome":"settled"}'),
        });
      }
      await lead.children.accept(notified, {
        notification: { description: 'audit' },
      });
      const input = lead.session.authority
        .readEvents({ afterSequence: 0, limit: 1024 })
        .find((event) => event.kind === 'input.accepted')!;
      const ref = (input.payload as Record<string, unknown>)[
        'contentRef'
      ] as Parameters<typeof lead.session.resources.read>[0];
      const text = (await lead.session.resources.read(ref)).toString('utf8');
      if (state === 'waiting') {
        expect(text).toContain(requestId);
        expect(text).toContain('Review &lt;special&gt;');
      } else expect(text).not.toContain(requestId);
    },
  );

  // 【補足】メンバー側の計画提出の重複防止を、前回の提出がそれぞれの状態で永続化されている
  // ケースごとに検証する。
  // - 前回の提出をその状態まで進めた後、同じストアから HostedSessionCommandSession を作り直し
  //   （= プロセス再起動を模擬）、同じコマンドの再実行は冪等に成功すること。
  // - 別の新しい計画提出は、前回が refused / cancelled / rejected（＝確実に受理されなかった）なら許可、
  //   それ以外（受理済み・受理未確定）なら「already submitted a plan」で拒否されること。
  it.each([
    'planned',
    'accepting',
    'unknown',
    'accepted',
    'consumed',
    'refused',
    'cancelled',
    'rejected',
  ] as const)(
    'deduplicates plan submissions from persisted %s evidence',
    async (state) => {
      const member = await memberSide();
      const first = {
        commandId: commandIdOf('plan-first'),
        kind: 'plan_submit' as const,
        args: { plan: 'Read then edit' },
        executionCallId: 'plan-first',
        closing: false,
      };
      await member.commands.runCommand(first);
      if (
        [
          'accepting',
          'unknown',
          'accepted',
          'consumed',
          'refused',
          'rejected',
        ].includes(state)
      )
        await member.commands.handover(first.commandId, PARENT);
      if (state === 'unknown' || state === 'cancelled' || state === 'rejected')
        await member.commands.settle(first.commandId, state);
      if (state === 'accepted' || state === 'consumed' || state === 'refused')
        await member.commands.answered(first.commandId, {
          outcome: state === 'refused' ? 'refused' : 'answered',
          text: state,
        });
      if (state === 'consumed')
        await member.commands.commitConsumed(first.commandId);
      const restarted = new HostedSessionCommandSession(
        {
          authority: member.session.authority,
          resources: member.session.resources,
        },
        member.session.authority.sessionHeader.sessionKey,
        member.children,
        { parentSessionId: PARENT, parentChildRunId: LEAF_RUN },
      );
      await restarted.runCommand(first);
      const retry = restarted.runCommand({
        ...first,
        commandId: commandIdOf('plan-second'),
        executionCallId: 'plan-second',
      });
      if (['refused', 'cancelled', 'rejected'].includes(state))
        await expect(retry).resolves.toBeUndefined();
      else await expect(retry).rejects.toThrow(/already submitted a plan/);
    },
  );

  // 【補足】メンバーのボード書き込みが outbound / planned のレコードとしてコミットされ、
  // 宛先（targetSessionId）がまだ null であること、同じ引数の再実行は増えずに冪等、
  // 引数が違えば ManagedSessionConflictError（同じ ID で異なる証拠）になることを検証する。
  // `.at(-1)` は配列の末尾要素を取る（Java の list.get(list.size() - 1) 相当）。
  it('commits the outbound planned entry and replays an identical restatement', async () => {
    const member = await memberSide();
    const commandId = commandIdOf('call-1');
    await member.commands.runCommand({
      commandId,
      kind: 'board_write',
      args: TASK_UPDATE_ARGS,
      executionCallId: 'prompt-1:call-1',
      closing: false,
    });
    const committed = member.commands.commands().at(-1)!;
    expect(committed.direction).toBe('outbound');
    expect(committed.kind).toBe('board_write');
    expect(committed.childRunId).toBe(LEAF_RUN);
    expect(committed.senderSessionId).toBe(CHILD);
    expect(committed.targetSessionId).toBeNull();
    expect(committed.run.delivery?.state).toBe('planned');
    await member.commands.runCommand({
      commandId,
      kind: 'board_write',
      args: TASK_UPDATE_ARGS,
      executionCallId: 'prompt-1:call-1',
      closing: false,
    });
    expect(member.commands.commands()).toHaveLength(1);
    await expect(
      member.commands.runCommand({
        commandId,
        kind: 'board_write',
        args: { ...TASK_UPDATE_ARGS, status: 'completed' },
        executionCallId: 'prompt-1:call-1',
        closing: false,
      }),
    ).rejects.toThrow(ManagedSessionConflictError);
  });

  // 【補足】系譜（lineage）を持たない＝子セッションでないセッションからはコマンドを送れないこと。
  it('refuses a command from a Session without a lineage', async () => {
    const memberless = await side(CHILD, undefined);
    await expect(
      memberless.commands.runCommand({
        commandId: commandIdOf('call-2'),
        kind: 'board_read',
        args: TASK_LIST_ARGS,
        executionCallId: 'prompt-1:call-2',
        closing: false,
      }),
    ).rejects.toThrow(/Only a child Session can command its parent/);
  });

  // 【補足】終了処理中（closing: true）のセッションからの新規コマンドは拒否されること。
  it('refuses a command from a closing Session', async () => {
    const member = await memberSide();
    await expect(
      member.commands.runCommand({
        commandId: commandIdOf('call-3'),
        kind: 'board_read',
        args: TASK_LIST_ARGS,
        executionCallId: 'prompt-1:call-3',
        closing: true,
      }),
    ).rejects.toThrow(/closing and takes no more commands/);
  });

  // 【補足】引数の JSON が上限バイト数を超えると byte_limit で拒否されること（64KiB の文字列で超過させる）。
  it('refuses arguments over the byte bound with byte_limit', async () => {
    const member = await memberSide();
    await expect(
      member.commands.runCommand({
        commandId: commandIdOf('call-4'),
        kind: 'board_write',
        args: { subject: 'x'.repeat(64 * 1024) },
        executionCallId: 'prompt-1:call-4',
        closing: false,
      }),
    ).rejects.toThrow(/byte_limit/);
  });

  // 【補足】送信エントリーの状態遷移を一通り検証する:
  // planned →（handover）accepting →（answered）accepted →（commitConsumed）consumed。
  // 各段階で同じ操作の再実行は冪等に成功し、異なる宛先・異なる返信は競合エラーになる。
  // readReply で保存済みの返信が読めることも確認する。
  it('moves the entry through handover, answered and consumed, each replayable', async () => {
    const member = await memberSide();
    const commandId = commandIdOf('call-5');
    await member.commands.runCommand({
      commandId,
      kind: 'board_write',
      args: TASK_CREATE_ARGS,
      executionCallId: 'prompt-1:call-5',
      closing: false,
    });
    await member.commands.handover(commandId, PARENT);
    expect(member.commands.command(commandId)?.run.delivery?.state).toBe(
      'accepting',
    );
    await member.commands.handover(commandId, PARENT);
    await expect(
      member.commands.handover(commandId, randomUUID()),
    ).rejects.toThrow(ManagedSessionConflictError);

    const reply = {
      outcome: 'answered' as const,
      text: 'Task #1 created: "ship the fix"',
    };
    await member.commands.answered(commandId, reply);
    expect(member.commands.command(commandId)?.run.delivery?.state).toBe(
      'accepted',
    );
    await member.commands.answered(commandId, reply);
    await expect(
      member.commands.answered(commandId, {
        outcome: 'refused',
        text: 'no',
      }),
    ).rejects.toThrow(ManagedSessionConflictError);

    expect(await member.commands.readReply(commandId)).toEqual(reply);
    await member.commands.commitConsumed(commandId);
    expect(member.commands.command(commandId)?.run.delivery?.state).toBe(
      'consumed',
    );
  });

  // 【補足】answered のコミットで ACK が失われた場合の検証。
  // 1回目は例外（AppendUnsettled）で、見かけ上は accepting のまま。再試行時に settlePendingAppend で
  // 先に書き込みを確定させるので、返信リソース（managed-command-reply）の publish は 1 回だけで済む。
  // 確定させずに状態を読むと「まだ未回答」と誤判定して二重に publish・コミットしてしまう。
  it('settles a landed answered append before replay, so a lost-acknowledgement retry publishes once', async () => {
    const { member, armNextCommit, publications } = await lostAckMemberSide();
    const commandId = commandIdOf('call-lost-ack-answered');
    await member.commands.runCommand({
      commandId,
      kind: 'board_write',
      args: TASK_CREATE_ARGS,
      executionCallId: 'prompt-1:call-lost-ack-answered',
      closing: false,
    });
    await member.commands.handover(commandId, PARENT);
    const reply = {
      outcome: 'answered' as const,
      text: 'Task #1 created: "ship the fix"',
    };
    armNextCommit();
    await expect(member.commands.answered(commandId, reply)).rejects.toThrow(
      ManagedSessionAppendUnsettledError,
    );
    expect(member.commands.command(commandId)?.run.delivery?.state).toBe(
      'accepting',
    );
    await member.commands.answered(commandId, reply);
    expect(member.commands.command(commandId)?.run.delivery?.state).toBe(
      'accepted',
    );
    expect(publications('managed-command-reply')).toBe(1);
    expect(await member.commands.readReply(commandId)).toEqual(reply);
  });

  // 【補足】runCommand（送信エントリーのコミット）で ACK が失われた場合も同様に、
  // 再試行で planned が 1 件だけでき、引数リソース（managed-command-args）の publish が 1 回であること。
  // 最初の試行で引数は publish 済み。再試行では runCommand 冒頭の settlePendingAppend() が
  // 保留中の書き込みを確定させるので、既存レコードを見つけて早期 return し、追加の publish が起きない。
  it('settles a landed outbound append before replay, so a lost-acknowledgement retry publishes once', async () => {
    const { member, armNextCommit, publications } = await lostAckMemberSide();
    const commandId = commandIdOf('call-lost-ack-sent');
    const params = {
      commandId,
      kind: 'board_write' as const,
      args: TASK_CREATE_ARGS,
      executionCallId: 'prompt-1:call-lost-ack-sent',
      closing: false,
    };
    armNextCommit();
    await expect(member.commands.runCommand(params)).rejects.toThrow(
      ManagedSessionAppendUnsettledError,
    );
    expect(member.commands.command(commandId)).toBeUndefined();
    await member.commands.runCommand(params);
    expect(member.commands.command(commandId)?.run.delivery?.state).toBe(
      'planned',
    );
    expect(publications('managed-command-args')).toBe(1);
  });

  // 【補足】終端化（settle）が状態遷移表どおりにしか進まないことを検証する:
  // planned からは cancelled へ（以後 handover / answered は競合エラー）、
  // accepting からは unknown へ、さらに unknown から rejected へ遷移できる。
  it('settles only along the map: cancelled from planned, unknown and rejected from accepting', async () => {
    const member = await memberSide();
    const commandId = commandIdOf('call-6');
    await member.commands.runCommand({
      commandId,
      kind: 'board_read',
      args: TASK_LIST_ARGS,
      executionCallId: 'prompt-1:call-6',
      closing: false,
    });
    await member.commands.settle(commandId, 'cancelled');
    await expect(member.commands.handover(commandId, PARENT)).rejects.toThrow(
      ManagedSessionConflictError,
    );
    await expect(
      member.commands.answered(commandId, {
        outcome: 'answered',
        text: 'reached later',
      }),
    ).rejects.toThrow(ManagedSessionConflictError);

    const other = commandIdOf('call-7');
    await member.commands.runCommand({
      commandId: other,
      kind: 'board_write',
      args: TASK_CREATE_ARGS,
      executionCallId: 'prompt-1:call-7',
      closing: false,
    });
    await member.commands.handover(other, PARENT);
    await member.commands.settle(other, 'unknown');
    await member.commands.settle(other, 'rejected');
    const record = member.commands.command(other)!;
    expect(record.run.delivery?.state).toBe('rejected');
  });

  // The 256 real durable commands require over 1,000 filesystem syncs.
  // 日本語: 実際に永続化する 256 件のコマンドには 1,000 回を超えるファイルシステム同期（fsync）が要る。
  // 【補足】そのため遅い CI ホストではタイムアウトを 120 秒に延ばす（isSlowTestHost）。
  // テスト本体は Promise を pendingBudgetTests にも登録し、タイムアウト時も afterEach で
  // 書き込み完了を待ってから後片付けする。{ signal } は Vitest が渡す中断シグナル（AbortSignal）で、
  // タイムアウト後は throwIfAborted() で残りのループを早期終了する。
  // 検証内容: 1 実行あたりのコマンド上限（256 件）に達すると budget_exhausted で拒否され、
  // 拒否されたコマンドはコミットされないこと。
  it(
    'enforces the per-run command budget with budget_exhausted',
    ({ signal }) => {
      const work = (async () => {
        signal.throwIfAborted();
        const member = await memberSide();
        const commandId = commandIdOf('call-8');
        signal.throwIfAborted();
        await member.commands.runCommand({
          commandId,
          kind: 'board_read',
          args: TASK_LIST_ARGS,
          executionCallId: 'prompt-1:call-8',
          closing: false,
        });
        // Persist history through the real authority, reusing the first command's
        // immutable arguments instead of publishing the same bytes 254 more times.
        // 日本語: 本物の authority 経由で履歴を永続化する。同じバイト列を 254 回余分に publish する
        // 代わりに、最初のコマンドの不変（immutable）な引数リソースを再利用する。
        const argsRef = member.commands.command(commandId)!.argsRef;
        for (let index = 0; index < 254; index += 1) {
          signal.throwIfAborted();
          const seededId = `cmd_extra_${index}`;
          const record = outboundCommandBody({
            commandId: seededId,
            kind: 'board_read',
            childRunId: LEAF_RUN,
            senderSessionId: CHILD,
            argsRef,
            executionCallId: `prompt-1:call-extra-${index}`,
          });
          await member.session.authority.commitExtensionRecord(
            {
              operation: 'sendSessionCommand',
              commandId: `${seededId}:1`,
              sessionKey: member.session.authority.sessionHeader.sessionKey,
              contentDigest: createHash('sha256')
                .update(JSON.stringify(record))
                .digest('hex'),
            },
            { domain: 'session_command', record },
            { class: 'trusted_entry' },
          );
        }
        signal.throwIfAborted();
        expect(member.commands.commands()).toHaveLength(255);
        await member.commands.runCommand({
          commandId: 'cmd_extra_254',
          kind: 'board_read',
          args: TASK_LIST_ARGS,
          executionCallId: 'prompt-1:call-extra-254',
          closing: false,
        });
        signal.throwIfAborted();
        expect(member.commands.commands()).toHaveLength(256);
        await expect(
          member.commands.runCommand({
            commandId: commandIdOf('call-9'),
            kind: 'board_read',
            args: TASK_LIST_ARGS,
            executionCallId: 'prompt-1:call-9',
            closing: false,
          }),
        ).rejects.toThrow(/budget_exhausted/);
        expect(member.commands.commands()).toHaveLength(256);
        expect(member.commands.command(commandIdOf('call-9'))).toBeUndefined();
      })();
      pendingBudgetTests.push(work);
      return work;
    },
    isSlowTestHost() ? 120_000 : 30_000,
  );

  // 【補足】リーダー側で inbound の受領（receipt）を直接コミットし、existingReply で返信が
  // 再取得できること、同じ受領の再コミットは何も増やさない（冪等）ことを検証する。
  it("commits the leader's receipt against an attached run and refetches its reply", async () => {
    const lead = await leadSideSetup();
    const commandId = commandIdOf('call-10');
    const reply = {
      outcome: 'answered' as const,
      text: 'Task #1 created: "ship the fix"',
    };
    await lead.commands.commitInboundReceipt({
      commandId,
      kind: 'board_write',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: TASK_CREATE_ARGS,
      reply,
    });
    expect(await lead.commands.existingReply(commandId)).toEqual(reply);
    // Restating the same receipt replays silently.
    // 日本語: 同じ受領をもう一度述べても、何も言わずに再生（replay）扱いになる。
    await lead.commands.commitInboundReceipt({
      commandId,
      kind: 'board_write',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: TASK_CREATE_ARGS,
      reply,
    });
    expect(lead.commands.commands()).toHaveLength(1);
  });

  // 【補足】リーダーがメンバーのタスク作成コマンドを実行し、受領をコミットすること、
  // 再実行は受領からそのまま答えてタスクを二重作成しないことを検証する。
  it('executes a board write, commits the receipt, and answers a re-execution from it', async () => {
    const lead = await leadWithTeam();
    const commandId = commandIdOf('call-11');
    const execute = () =>
      lead.commands.execute(lead.teams, {
        commandId,
        kind: 'board_write',
        childRunId: LEAF_RUN,
        senderSessionId: CHILD,
        args: TASK_CREATE_ARGS,
      });
    const first = await execute();
    expect(first).toEqual({
      outcome: 'answered',
      text: 'Task #1 created: "ship the fix"',
    });
    expect(lead.commands.command(commandId)?.direction).toBe('inbound');
    // The receipt is the whole answer: a re-execution writes nothing more.
    // 日本語: 受領こそが回答のすべて: 再実行してもそれ以上何も書き込まない。
    expect(await execute()).toEqual(first);
    expect(
      lead.session.authority.extensionRecordsInDomain('team_task'),
    ).toHaveLength(1);
  });

  // 【補足】タスク更新（taskId あり）の実行。taskId は文字列で渡され、未割り当てのタスクを
  // in_progress にすると送信者（bob）が自動的に担当者になること、再実行で重複しないことを検証する。
  it('executes a board update with a string task id and replays from it', async () => {
    const lead = await leadWithTeam();
    await lead.commands.execute(lead.teams, {
      commandId: commandIdOf('call-31'),
      kind: 'board_write',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: TASK_CREATE_ARGS,
    });
    const commandId = commandIdOf('call-32');
    const execute = () =>
      lead.commands.execute(lead.teams, {
        commandId,
        kind: 'board_write',
        childRunId: LEAF_RUN,
        senderSessionId: CHILD,
        // The member tool contract is a string id ("3" or "#3"): an
        // in-progress claim on the unowned task auto-claims her.
        // 日本語: メンバー用ツールの契約では ID は文字列（"3" や "#3"）。担当者のいないタスクを
        // in_progress にすると、そのメンバーが自動的に担当者になる。
        args: { taskId: '1', status: 'in_progress' },
      });
    const first = await execute();
    expect(first).toEqual({
      outcome: 'answered',
      text: 'Task #1 updated (status: in_progress, owner: bob).',
    });
    expect(await execute()).toEqual(first);
    // The update revised the one task; a re-execution writes nothing more.
    // 日本語: 更新は 1 つのタスクを改訂しただけで、再実行はそれ以上何も書き込まない。
    expect(
      lead.session.authority.extensionRecordsInDomain('team_task'),
    ).toHaveLength(1);
  });

  // 【補足】子実行に attach されたセッション以外が送信者を名乗る場合は SessionCommandRefusalError
  // （リレー側の帳簿バグとして実行しない）となり、タスクも作られないこと。なりすまし防止の検証。
  it("rejects a command whose sender is not the run's attached Session", async () => {
    const lead = await leadWithTeam();
    await expect(
      lead.commands.execute(lead.teams, {
        commandId: commandIdOf('call-12'),
        kind: 'board_write',
        childRunId: LEAF_RUN,
        senderSessionId: randomUUID(),
        args: TASK_CREATE_ARGS,
      }),
    ).rejects.toThrow(SessionCommandRefusalError);
    expect(
      lead.session.authority.extensionRecordsInDomain('team_task'),
    ).toHaveLength(0);
  });

  // 【補足】子実行がまだ attach されていない場合は、拒否ではなく SessionCommandBlockedError
  // （後で再試行させる）になり、受領もタスクもコミットしないこと。
  it('blocks a command whose run has not attached yet, committing nothing', async () => {
    const lead = await leadWithTeam();
    // The relay's execute can outrun the control plane's attach commit:
    // the run exists pre-attach.
    // 日本語: リレーの execute は、コントロールプレーンの attach コミットより先に届くことがある:
    // この実行は attach 前の状態で存在する。
    await lead.children.admit({
      completion: 'sent',
      childRunId: 'run-late',
      ownerScopeId: PARENT,
      rootSessionId: PARENT,
      description: 'join late',
      prompt: 'join late',
      definition: DEFINITION,
      workingDirectory: '.',
      workspaceMode: 'shared',
      executionCallId: 'run-late',
    } as never);
    await lead.children.dispatchStarted('run-late', {
      dispatchId: 'dispatch-run-late',
      runtime: { runtimeBindingId: 'binding-late', generation: '1' },
    });
    const commandId = commandIdOf('call-17');
    await expect(
      lead.commands.execute(lead.teams, {
        commandId,
        kind: 'board_write',
        childRunId: 'run-late',
        senderSessionId: randomUUID(),
        args: TASK_CREATE_ARGS,
      }),
    ).rejects.toThrow(SessionCommandBlockedError);
    // A wait commits nothing: no receipt, no task.
    // 日本語: 待機（blocked）は何もコミットしない: 受領もタスクも無い。
    expect(lead.commands.command(commandId)).toBeUndefined();
    expect(
      lead.session.authority.extensionRecordsInDomain('team_task'),
    ).toHaveLength(0);
  });

  // 【補足】attach 済みだがチームに参加していない実行（部外者）からのボード書き込みは
  // 'refused' の返信になり、その拒否も受領として consumed 状態でコミットされること
  // （再実行しても同じ拒否を返すため）。タスクは作られない。
  it('refuses a sender off the open team and commits the refused receipt', async () => {
    const lead = await leadWithTeam();
    const OUTSIDER = randomUUID();
    await lead.children.admit({
      completion: 'sent',
      childRunId: 'run-outsider',
      ownerScopeId: PARENT,
      rootSessionId: PARENT,
      description: 'watch the wall',
      prompt: 'watch',
      definition: DEFINITION,
      workingDirectory: '.',
      workspaceMode: 'shared',
      executionCallId: 'run-outsider',
    } as never);
    await lead.children.dispatchStarted('run-outsider', {
      dispatchId: 'dispatch-run-outsider',
      runtime: { runtimeBindingId: 'binding-2', generation: '1' },
    });
    await lead.children.attach('run-outsider', OUTSIDER);
    const commandId = commandIdOf('call-13');
    const reply = await lead.commands.execute(lead.teams, {
      commandId,
      kind: 'board_write',
      childRunId: 'run-outsider',
      senderSessionId: OUTSIDER,
      args: TASK_CREATE_ARGS,
    });
    expect(reply).toEqual({
      outcome: 'refused',
      text: 'This Session is not a member of an open team.',
    });
    const receipt = lead.commands.command(commandId);
    expect(receipt?.direction).toBe('inbound');
    expect(receipt?.run.delivery?.state).toBe('consumed');
    expect(
      lead.session.authority.extensionRecordsInDomain('team_task'),
    ).toHaveLength(0);
  });

  // 【補足】チーム外の送信者からのメンバー間メッセージも拒否され、受領はコミットされるが
  // 宛先（alice）へのメッセージは送られないこと。
  it('refuses a member message from a sender off the open team (R1-6)', async () => {
    const lead = await leadWithMembers(['alice']);
    const OUTSIDER = randomUUID();
    await lead.children.admit({
      completion: 'sent',
      childRunId: 'run-outsider',
      ownerScopeId: PARENT,
      rootSessionId: PARENT,
      description: 'watch the wall',
      prompt: 'watch',
      definition: DEFINITION,
      workingDirectory: '.',
      workspaceMode: 'shared',
      executionCallId: 'run-outsider',
    } as never);
    await lead.children.dispatchStarted('run-outsider', {
      dispatchId: 'dispatch-run-outsider',
      runtime: { runtimeBindingId: 'binding-9', generation: '1' },
    });
    await lead.children.attach('run-outsider', OUTSIDER);
    const commandId = sessionCommandId({
      senderSessionId: OUTSIDER,
      promptKey: 'prompt-1',
      callId: 'call-msg-outsider',
    });
    const reply = await lead.commands.execute(lead.teams, {
      commandId,
      kind: 'member_message',
      childRunId: 'run-outsider',
      senderSessionId: OUTSIDER,
      args: { to: 'alice', message: 'hi' },
    });
    expect(reply).toEqual({
      outcome: 'refused',
      text: 'This Session is not a member of an open team.',
    });
    expect(lead.commands.command(commandId)?.direction).toBe('inbound');
    expect(sentToHead(lead, 'run-alice')).toHaveLength(0);
  });

  // 【補足】ボード読み取りは状態を変えないので受領をコミットせず、名簿（bob: running など）を含む
  // 一覧を返すこと。再実行時は最新のボードで答え直してよい設計。
  it('answers a board read for a running member without committing a receipt', async () => {
    const lead = await leadWithTeam();
    const commandId = commandIdOf('call-14');
    const reply = await lead.commands.execute(lead.teams, {
      commandId,
      kind: 'board_read',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: {},
    });
    expect(reply.outcome).toBe('answered');
    expect(reply.text).toContain('--- Team "review" members ---');
    expect(reply.text).toContain('bob: running');
    expect(lead.commands.command(commandId)).toBeUndefined();
  });

  // 【補足】team_plan ドメインが無効（planGate.enabled = false）の状態では plan_submit を
  // 'not accepted yet' で拒否し、その拒否を受領としてコミットすること。
  it('refuses the kind a later batch owns and commits the refusal', async () => {
    const lead = await leadWithTeam();
    const commandId = commandIdOf('call-15');
    const reply = await lead.commands.execute(lead.teams, {
      commandId,
      kind: 'plan_submit',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { plan: 'wait for the review' },
    });
    expect(reply.outcome).toBe('refused');
    expect(reply.text).toContain('not accepted yet');
    expect(lead.commands.command(commandId)?.direction).toBe('inbound');
  });

  // 【補足】bob → alice のメンバー間メッセージの正常系。
  // - alice の実行宛てに outbound / planned のメッセージが 1 件でき、ID は名簿位置 2 の msgc_ ID。
  // - 本文は `<member-message from="bob">` タグで包まれる（受信側モデルが送り主を識別できるように）。
  // - 再実行は受領から同じ返信を返し、メッセージを二重送信しない。
  it('sends a member message to a running member and replays from the receipt', async () => {
    const lead = await leadWithMembers(['alice']);
    const commandId = commandIdOf('call-msg-1');
    const params = {
      commandId,
      kind: 'member_message' as const,
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { to: 'alice', message: 'look at task 2' },
    };
    const reply = await lead.commands.execute(lead.teams, params);
    expect(reply).toEqual({
      outcome: 'answered',
      text: 'Message sent to alice.\n- alice: sent.',
    });
    const sent = sentToHead(lead, 'run-alice');
    expect(sent).toHaveLength(1);
    const message = sent[0]!;
    expect(message.messageId).toBe(memberMessageIdOf(commandId, 2));
    expect(message.direction).toBe('outbound');
    expect(message.run.delivery?.state).toBe('planned');
    expect(message.run.executionCallId).toBe(commandId);
    expect(
      (await lead.session.resources.read(message.contentRef!)).toString('utf8'),
    ).toBe('<member-message from="bob">\nlook at task 2\n</member-message>');
    expect(lead.commands.command(commandId)?.direction).toBe('inbound');
    const again = await lead.commands.execute(lead.teams, params);
    expect(again).toEqual(reply);
    expect(sentToHead(lead, 'run-alice')).toHaveLength(1);
  });

  // 【補足】sendToRunningMember を直接呼び、同じ ID・同じ内容の再送は 'sent' を返して 1 件のまま、
  // 同じ ID で内容が異なる再送は ManagedSessionConflictError になることを検証する。
  it('rejects a re-sent member message id that carries different evidence (R1-6)', async () => {
    const lead = await leadWithMembers(['alice']);
    const commandId = commandIdOf('call-msg-dup');
    const route = {
      rootChildRunId: 'run-alice',
      content: Buffer.from(memberMessageContent('bob', 'sync at noon'), 'utf8'),
      messageId: memberMessageIdOf(commandId, 2),
      executionCallId: commandId,
    };
    await expect(lead.children.sendToRunningMember(route)).resolves.toEqual({
      kind: 'sent',
    });
    // Same id and bytes: the replay answers sent and sends nothing twice.
    // 日本語: 同じ ID・同じバイト列: 再生は sent と答え、二重には送らない。
    await expect(lead.children.sendToRunningMember(route)).resolves.toEqual({
      kind: 'sent',
    });
    expect(sentToHead(lead, 'run-alice')).toHaveLength(1);
    await expect(
      lead.children.sendToRunningMember({
        ...route,
        content: Buffer.from(
          memberMessageContent('bob', 'sync at two'),
          'utf8',
        ),
      }),
    ).rejects.toThrow(ManagedSessionConflictError);
    expect(sentToHead(lead, 'run-alice')).toHaveLength(1);
  });

  // 【補足】alice が一度完了し、リーダーが続きの仕事を与えて継続実行（run-alice-2）が作られた場合、
  // メッセージは名簿の根（run-alice）ではなくチェーンの先頭（run-alice-2）宛てに送られること。
  it('sends a member message to the head of a continued member chain (R1-5)', async () => {
    const lead = await leadWithMembers(['alice']);
    await lead.children.settleCompleted('run-alice', {
      result: Buffer.from('done'),
      receipt: Buffer.from('{}'),
      messageCount: 0,
    });
    // The leader continues alice: the roster entry still roots at
    // run-alice, but the chain head is the continuation run.
    // 日本語: リーダーが alice を継続させる: 名簿のエントリーの根は run-alice のままだが、
    // チェーンの先頭は継続実行（continuation run）になる。
    const continued = await lead.children.sendToChild({
      taskId: lead.children.taskIdOf('run-alice'),
      text: 'back to the board',
      messageId: 'msg_cont_1',
      continuationRunId: 'run-alice-2',
      executionCallId: 'cont-x',
      closing: false,
    });
    expect(continued.kind).toBe('continuation');
    const commandId = commandIdOf('call-msg-chain');
    const reply = await lead.commands.execute(lead.teams, {
      commandId,
      kind: 'member_message',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { to: 'alice', message: 'sync' },
    });
    expect(reply).toEqual({
      outcome: 'answered',
      text: 'Message sent to alice.\n- alice: sent.',
    });
    const entry = lead.session.authority.extensionRecord(
      'session_message',
      memberMessageIdOf(commandId, 2),
    );
    expect(entry).toBeDefined();
    expect(parseSessionMessage(entry!.record).childRunId).toBe('run-alice-2');
  });

  // 【補足】宛先 "*" はチーム全員へのブロードキャストで、送信者自身（bob）には送られないこと。
  it('fans a member message out with "*", the sender never a recipient', async () => {
    const lead = await leadWithMembers(['alice', 'carol']);
    const commandId = commandIdOf('call-msg-2');
    const reply = await lead.commands.execute(lead.teams, {
      commandId,
      kind: 'member_message',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { to: '*', message: 'sync at noon' },
    });
    expect(reply).toEqual({
      outcome: 'answered',
      text: 'Message sent to every other member of team "review".\n- alice: sent.\n- carol: sent.',
    });
    expect(sentToHead(lead, 'run-alice')).toHaveLength(1);
    expect(sentToHead(lead, 'run-carol')).toHaveLength(1);
    expect(sentToHead(lead, LEAF_RUN)).toHaveLength(0);
    expect(
      lead.session.authority.extensionRecordsInDomain('session_message'),
    ).toHaveLength(2);
  });

  // 【補足】ブロードキャスト時に一部のメンバー（carol）が完了済みなら、届く相手（alice）にだけ送り、
  // 返信には「2 人中 1 人」と届かなかった理由を列挙した上で 'answered' を返すこと。
  it('reaches the members it can when a broadcast finds one finished (R1-7)', async () => {
    const lead = await leadWithMembers(['alice', 'carol']);
    await lead.children.settleCompleted('run-carol', {
      result: Buffer.from('done'),
      receipt: Buffer.from('{}'),
      messageCount: 0,
    });
    const commandId = commandIdOf('call-msg-partial');
    const reply = await lead.commands.execute(lead.teams, {
      commandId,
      kind: 'member_message',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { to: '*', message: 'sync at noon' },
    });
    expect(reply).toEqual({
      outcome: 'answered',
      text: 'Message sent to 1 of 2 other members of team "review":\n- alice: sent.\n- carol: not reached: it has finished; the leader may give it more work, a peer cannot.',
    });
    expect(sentToHead(lead, 'run-alice')).toHaveLength(1);
    expect(sentToHead(lead, 'run-carol')).toHaveLength(0);
    expect(lead.commands.command(commandId)?.direction).toBe('inbound');
  });

  // 【補足】全員に届かない場合は 'refused' になり、完了済み（finished）と取り消し済み（ended）で
  // それぞれ異なる理由文を示すこと。メッセージは 1 件もコミットされない。
  it('names what a finished or ended recipient cannot take', async () => {
    const lead = await leadWithMembers(['alice', 'carol']);
    await lead.children.settleCompleted('run-alice', {
      result: Buffer.from('done'),
      receipt: Buffer.from('{}'),
      messageCount: 0,
    });
    await lead.children.settleCancelled('run-carol', { started: true });
    const commandId = commandIdOf('call-msg-3');
    const reply = await lead.commands.execute(lead.teams, {
      commandId,
      kind: 'member_message',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { to: '*', message: 'wrap up' },
    });
    expect(reply).toEqual({
      outcome: 'refused',
      text: 'The message reached no member of team "review":\n- alice: not reached: it has finished; the leader may give it more work, a peer cannot.\n- carol: not reached: it has ended.',
    });
    expect(
      lead.session.authority.extensionRecordsInDomain('session_message'),
    ).toHaveLength(0);
    expect(lead.commands.command(commandId)?.direction).toBe('inbound');
  });

  // 【補足】停止要求中（requestStop 済み）のメンバーには送らず、「it is being stopped」と理由を示すこと。
  it('names what a stopping recipient cannot take', async () => {
    const lead = await leadWithMembers(['alice']);
    await lead.children.requestStop('run-alice');
    const commandId = commandIdOf('call-msg-stop');
    const reply = await lead.commands.execute(lead.teams, {
      commandId,
      kind: 'member_message',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { to: 'alice', message: 'one last thing' },
    });
    expect(reply).toEqual({
      outcome: 'refused',
      text: 'The message was not sent:\n- alice: not reached: it is being stopped.',
    });
    expect(sentToHead(lead, 'run-alice')).toHaveLength(0);
    expect(lead.commands.command(commandId)?.direction).toBe('inbound');
  });

  // 【補足】停止要求の後に完了したメンバーは、リーダーでも継続させられないため、
  // 「新しい名前で新メンバーを起動する必要がある」旨の理由を示すこと。
  it('names what a member that completed after a stop cannot take (R1-3)', async () => {
    const lead = await leadWithMembers(['alice']);
    await lead.children.requestStop('run-alice');
    await lead.children.settleCompleted('run-alice', {
      result: Buffer.from('done'),
      receipt: Buffer.from('{}'),
      messageCount: 0,
    });
    const commandId = commandIdOf('call-msg-stop-done');
    const reply = await lead.commands.execute(lead.teams, {
      commandId,
      kind: 'member_message',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { to: 'alice', message: 'one last thing' },
    });
    expect(reply).toEqual({
      outcome: 'refused',
      text: 'The message was not sent:\n- alice: not reached: it completed after a stop was requested; for more work, the leader can launch a new member under a new name — a peer cannot reach it.',
    });
    expect(sentToHead(lead, 'run-alice')).toHaveLength(0);
    expect(lead.commands.command(commandId)?.direction).toBe('inbound');
  });

  // 【補足】宛先の検証: 名簿にない名前（zed）、予約語（leader / parent）は名簿一覧付きで拒否、
  // 自分自身宛ては専用文言で拒否。サニタイズすると空になる宛先（'***'）は、名簿から推測せず
  // その旨を述べて拒否する。また、他にメンバーがいないチームで "*" を使うと拒否される。
  it('refuses the stranger, the reserved names and the sender itself', async () => {
    const lead = await leadWithMembers(['alice']);
    for (const [to, text] of [
      ['zed', '"zed" is not a member of team "review". Members: bob, alice.'],
      [
        'leader',
        '"leader" is not a member of team "review". Members: bob, alice.',
      ],
      [
        'parent',
        '"parent" is not a member of team "review". Members: bob, alice.',
      ],
      ['bob', 'A member cannot send a message to itself.'],
    ] as const) {
      const reply = await lead.commands.execute(lead.teams, {
        commandId: commandIdOf(`call-msg-4-${to}`),
        kind: 'member_message',
        childRunId: LEAF_RUN,
        senderSessionId: CHILD,
        args: { to, message: 'hi' },
      });
      expect(reply).toEqual({ outcome: 'refused', text });
    }
    // An address that sanitizes to nothing quotes itself, never a roster
    // guess (R1-1).
    // 日本語: サニタイズすると何も残らない宛先は、その宛先自体を引用して拒否し、名簿からの推測は
    // しない（R1-1）。
    const wild = await lead.commands.execute(lead.teams, {
      commandId: commandIdOf('call-msg-4-wild'),
      kind: 'member_message',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { to: '***', message: 'hi' },
    });
    expect(wild.outcome).toBe('refused');
    expect(wild.text).toContain('sanitizes to an empty string');
    expect(wild.text).not.toContain(' is not a member');
    expect(
      lead.session.authority.extensionRecordsInDomain('session_message'),
    ).toHaveLength(0);
    const only = await leadWithTeam();
    const reply = await only.commands.execute(only.teams, {
      commandId: commandIdOf('call-msg-4-star'),
      kind: 'member_message',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { to: '*', message: 'hi' },
    });
    expect(reply).toEqual({
      outcome: 'refused',
      text: 'Team "review" has no other members to message.',
    });
  });

  // 【補足】引数の形と大きさの検証:
  // - to / message が欠けている・空白だけ・空文字の場合は固定文言で拒否。
  // - message が大きすぎる場合は byte_limit で拒否。
  // - 宛先を引用した拒否文が返信サイズ上限を超える場合は、文が切り詰められ（cut）、
  //   返信の JSON が maxReplyBytes 以内に収まること（受領として保存できる大きさであること）。
  // - バックスラッシュは JSON 化で 2 倍に膨らむため、その場合も上限内に切り詰め、
  //   再実行で保存済みの返信と完全一致すること。
  it('refuses the argument shape and the byte bound', async () => {
    const lead = await leadWithMembers(['alice']);
    for (const args of [
      {},
      { to: 'alice' },
      { to: 'alice', message: '  ' },
      { to: '', message: 'hi' },
    ]) {
      const reply = await lead.commands.execute(lead.teams, {
        commandId: commandIdOf(`call-msg-5-${JSON.stringify(args)}`),
        kind: 'member_message',
        childRunId: LEAF_RUN,
        senderSessionId: CHILD,
        args,
      });
      expect(reply).toEqual({
        outcome: 'refused',
        text: 'A member message takes a nonempty "to" and "message".',
      });
    }
    const reply = await lead.commands.execute(lead.teams, {
      commandId: commandIdOf('call-msg-5-big'),
      kind: 'member_message',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { to: 'alice', message: 'x'.repeat(33 * 1024) },
    });
    expect(reply.outcome).toBe('refused');
    expect(reply.text).toContain('byte_limit');
    // The raw address just fits the args envelope, but the stranger
    // refusal that quotes it outgrows the reply cap and must be cut (R1-1).
    // 日本語: 生の宛先は引数の上限にぎりぎり収まるが、それを引用する「メンバーではない」拒否文は
    // 返信の上限を超えるので、切り詰めなければならない（R1-1）。
    const oversizedCommandId = commandIdOf('call-msg-5-long-to');
    const cut = await lead.commands.execute(lead.teams, {
      commandId: oversizedCommandId,
      kind: 'member_message',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { to: 'a'.repeat(64 * 1024 - 32), message: 'hi' },
    });
    expect(cut.outcome).toBe('refused');
    expect(cut.text).toContain(
      'the reply grew past its size limit and was cut',
    );
    expect(Buffer.byteLength(JSON.stringify(cut), 'utf8')).toBeLessThanOrEqual(
      MANAGED_SESSION_COMMAND_LIMITS.maxReplyBytes,
    );
    expect(lead.commands.command(oversizedCommandId)?.direction).toBe(
      'inbound',
    );
    expect(
      lead.session.authority.extensionRecordsInDomain('session_message'),
    ).toHaveLength(0);
    // A legal-size address doubling through JSON must still answer its
    // refusal inside one storable receipt (R2-1).
    // 日本語: 許容サイズ内の宛先が JSON 化で（エスケープにより）2 倍に膨らんでも、拒否は 1 つの
    // 保存可能な受領の中で返さなければならない（R2-1）。
    const escapedCommandId = commandIdOf('call-msg-5-escape');
    const escaped = await lead.commands.execute(lead.teams, {
      commandId: escapedCommandId,
      kind: 'member_message',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { to: 'a\\'.repeat(21828), message: 'hi' },
    });
    expect(escaped.outcome).toBe('refused');
    expect(escaped.text).toContain(
      'the reply grew past its size limit and was cut',
    );
    expect(
      Buffer.byteLength(JSON.stringify(escaped), 'utf8'),
    ).toBeLessThanOrEqual(MANAGED_SESSION_COMMAND_LIMITS.maxReplyBytes);
    expect(lead.commands.command(escapedCommandId)?.direction).toBe('inbound');
    // The old receipt-store throw left existingReply empty; the replay
    // must now return the committed reply identically.
    // 日本語: 以前は受領の保存で例外が出て existingReply が空のままだった。今は再生でコミット済みの
    // 返信をそのまま返さなければならない。
    await expect(
      lead.commands.execute(lead.teams, {
        commandId: escapedCommandId,
        kind: 'member_message',
        childRunId: LEAF_RUN,
        senderSessionId: CHILD,
        args: { to: 'a\\'.repeat(21828), message: 'hi' },
      }),
    ).resolves.toEqual(escaped);
  });

  // 【補足】前回の実行が alice への送信後・受領コミット前に中断したケース。
  // 再実行では名簿位置ごとの msgc_ エントリーを調べ、既に送った alice には再送せず、
  // 残りの carol にだけ送ること（各宛先 1 件ずつ）を検証する。
  it('probes the sends an earlier execution committed and sends only the rest', async () => {
    const lead = await leadWithMembers(['alice', 'carol']);
    const commandId = commandIdOf('call-msg-6');
    // A first execution died after sending to alice and before its receipt.
    // 日本語: 最初の実行が alice へ送った後、受領をコミットする前に落ちた。
    await lead.children.sendToRunningMember({
      rootChildRunId: 'run-alice',
      content: Buffer.from(memberMessageContent('bob', 'sync at noon'), 'utf8'),
      messageId: memberMessageIdOf(commandId, 2),
      executionCallId: commandId,
    });
    const reply = await lead.commands.execute(lead.teams, {
      commandId,
      kind: 'member_message',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { to: '*', message: 'sync at noon' },
    });
    expect(reply).toEqual({
      outcome: 'answered',
      text: 'Message sent to every other member of team "review".\n- alice: sent.\n- carol: sent.',
    });
    expect(sentToHead(lead, 'run-alice')).toHaveLength(1);
    expect(sentToHead(lead, 'run-carol')).toHaveLength(1);
    expect(lead.commands.command(commandId)?.direction).toBe('inbound');
  });

  // 【補足】一部送信後にチーム自体が変わった（メンバー完了・チーム削除）ケース。
  // 再実行では、送信済みの件数だけを報告し、それ以上は送らないこと。
  it('reports the sends of a team that changed before re-execution', async () => {
    const lead = await leadWithMembers(['alice']);
    const commandId = commandIdOf('call-msg-7');
    await lead.children.sendToRunningMember({
      rootChildRunId: 'run-alice',
      content: Buffer.from(memberMessageContent('bob', 'hi'), 'utf8'),
      messageId: memberMessageIdOf(commandId, 2),
      executionCallId: commandId,
    });
    // The settlement holds while the message owes its handover (H4d-b):
    // hand it over and mark it accepted first.
    // 日本語: メッセージが引き渡し（handover）待ちの間は決着（settle）が保留される（H4d-b）:
    // 先に引き渡して accepted にしておく。
    const relay = leadRelay(lead);
    const messageId = memberMessageIdOf(commandId, 2);
    await relay.handover(messageId, attachedSessionOf(lead, 'run-alice'));
    await relay.accepted(messageId, sessionMessageInputId(messageId));
    await lead.children.settleCompleted('run-alice', {
      result: Buffer.from('done'),
      receipt: Buffer.from('{}'),
      messageCount: 1,
    });
    await lead.children.settleCompleted(LEAF_RUN, {
      result: Buffer.from('done bob'),
      receipt: Buffer.from('{}'),
      messageCount: 0,
    });
    await lead.teams.run('team_delete', {}, 'prompt:delete-team');
    const reply = await lead.commands.execute(lead.teams, {
      commandId,
      kind: 'member_message',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { to: '*', message: 'hi' },
    });
    expect(reply).toEqual({
      outcome: 'answered',
      text: 'The message was sent to 1 member before its team changed; nothing more was sent.',
    });
    expect(lead.commands.command(commandId)?.direction).toBe('inbound');
  });

  // 【補足】送信数の上限（2 種類）を検証する:
  // 1. メンバー間メッセージ（msgc_）の「配送中」上限 4 件（決定 8 のサブ上限）。
  // 2. それを配送済みにした後、リーダーの通常送信を 8 件積むと、共有の「配送中」上限 8 件に達して拒否。
  // どちらも count_limit として、待てば解消する旨の理由文になる。
  it('bounds member messages beside the shared edge limits', async () => {
    const lead = await leadWithMembers(['alice']);
    // 4 member messages in flight on alice's head fill decision 8's sub-cap.
    // 日本語: alice の先頭に配送中のメンバーメッセージが 4 件あると、決定 8 のサブ上限が埋まる。
    for (let i = 0; i < 4; i += 1) {
      const route = await lead.children.sendToRunningMember({
        rootChildRunId: 'run-alice',
        content: Buffer.from(memberMessageContent('bob', `note ${i}`), 'utf8'),
        messageId: memberMessageIdOf(commandIdOf(`cap-4-${i}`), 2),
        executionCallId: commandIdOf(`cap-4-${i}`),
      });
      expect(route).toEqual({ kind: 'sent' });
    }
    const capped = await lead.commands.execute(lead.teams, {
      commandId: commandIdOf('cap-4-next'),
      kind: 'member_message',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { to: 'alice', message: 'one more' },
    });
    expect(capped).toEqual({
      outcome: 'refused',
      text: 'The message was not sent:\n- alice: not reached: it has 4 member messages still on their way (count_limit); wait for them to arrive.',
    });
    // Drain the 4 member messages (accepted is not in flight any more),
    // then pile 8 plain H4d-b sends: the shared in-flight cap fires next.
    // 日本語: 4 件のメンバーメッセージを捌き（accepted になればもう配送中ではない）、次に通常の
    // H4d-b 送信を 8 件積む: 今度は共有の配送中上限に引っかかる。
    const relay = leadRelay(lead);
    for (let i = 0; i < 4; i += 1) {
      const messageId = memberMessageIdOf(commandIdOf(`cap-4-${i}`), 2);
      await relay.handover(messageId, attachedSessionOf(lead, 'run-alice'));
      await relay.accepted(messageId, sessionMessageInputId(messageId));
    }
    for (let i = 0; i < 8; i += 1) {
      await lead.children.sendToChild({
        taskId: lead.children.taskIdOf('run-alice'),
        text: `plain ${i}`,
        messageId: `msg_plain_${i}`,
        continuationRunId: `cont_plain_${i}`,
        executionCallId: `plain-${i}`,
        closing: false,
      });
    }
    const shared = await lead.commands.execute(lead.teams, {
      commandId: commandIdOf('cap-8-next'),
      kind: 'member_message',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { to: 'alice', message: 'again' },
    });
    expect(shared).toEqual({
      outcome: 'refused',
      text: 'The message was not sent:\n- alice: not reached: it has 8 messages still on their way to it (count_limit); wait for them to arrive.',
    });
  });

  // 【補足】配送中の件数が 0 に戻っても、1 実行が受け取れるメンバーメッセージの累計上限（16 件）は
  // 数え続けること（budget_exhausted）。各メッセージを handover → accepted → consumed まで進めてから試す。
  it('holds the 16-in-all member cap once the edge drained', async () => {
    const lead = await leadWithMembers(['alice']);
    const store = {
      authority: lead.session.authority,
      resources: lead.session.resources,
    };
    const messages = new HostedSessionMessageSession(
      store as never,
      lead.session.authority.sessionHeader.sessionKey,
      lead.children,
      undefined,
    );
    // 16 member messages land and their turns settle: in flight drains,
    // the per-run total still counts.
    // 日本語: 16 件のメンバーメッセージが届き、そのターンも決着する: 配送中はゼロに戻るが、
    // 実行ごとの累計はまだ数えている。
    for (let i = 0; i < 16; i += 1) {
      const messageId = memberMessageIdOf(commandIdOf(`cap-16-${i}`), 2);
      const route = await lead.children.sendToRunningMember({
        rootChildRunId: 'run-alice',
        content: Buffer.from(memberMessageContent('bob', `note ${i}`), 'utf8'),
        messageId,
        executionCallId: commandIdOf(`cap-16-${i}`),
      });
      expect(route).toEqual({ kind: 'sent' });
      await messages.handover(messageId, attachedSessionOf(lead, 'run-alice'));
      await messages.accepted(messageId, sessionMessageInputId(messageId));
      await messages.settle(messageId, 'consumed');
    }
    const reply = await lead.commands.execute(lead.teams, {
      commandId: commandIdOf('cap-16-next'),
      kind: 'member_message',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { to: 'alice', message: 'one more' },
    });
    expect(reply).toEqual({
      outcome: 'refused',
      text: 'The message was not sent:\n- alice: not reached: it has received the 16 member messages one run may hold (budget_exhausted).',
    });
  });

  // 【補足】リーダーの通常送信もメッセージの累計予算（1 実行あたり 64 件）に数えられ、
  // 64 件送った後のメンバー間メッセージは budget_exhausted で拒否されること。
  // 拒否されたメッセージは記録されず、拒否の受領だけがコミットされる。
  it(
    "counts the lead's plain sends toward the run's 64-message budget (R1-6)",
    async () => {
      const lead = await leadWithMembers(['alice']);
      const relay = leadRelay(lead);
      // 64 plain sends fill H4d-b's per-run budget; each is accepted at
      // once, so the shared in-flight window never nears its 8.
      // 日本語: 通常送信 64 件で H4d-b の実行ごとの予算が埋まる。各送信はすぐ accepted にするので、
      // 共有の配送中ウィンドウ（上限 8）には近づかない。
      for (let i = 0; i < 64; i += 1) {
        const messageId = `msg_plain_${i}`;
        const route = await lead.children.sendToChild({
          taskId: lead.children.taskIdOf('run-alice'),
          text: `plain work ${i}`,
          messageId,
          continuationRunId: `cont_plain_${i}`,
          executionCallId: `plain-${i}`,
          closing: false,
        });
        expect(route.kind).toBe('message');
        await relay.handover(messageId, attachedSessionOf(lead, 'run-alice'));
        await relay.accepted(messageId, sessionMessageInputId(messageId));
      }
      const commandId = commandIdOf('cap-64-next');
      const reply = await lead.commands.execute(lead.teams, {
        commandId,
        kind: 'member_message',
        childRunId: LEAF_RUN,
        senderSessionId: CHILD,
        args: { to: 'alice', message: 'one more' },
      });
      expect(reply).toEqual({
        outcome: 'refused',
        text: 'The message was not sent:\n- alice: not reached: it has received its 64 messages (budget_exhausted).',
      });
      expect(
        lead.session.authority.extensionRecord(
          'session_message',
          memberMessageIdOf(commandId, 2),
        ),
      ).toBeUndefined();
      expect(lead.commands.command(commandId)?.direction).toBe('inbound');
      // The budget count is deterministic, but the 64 serial send/handover/
      // accept round trips each await the store's write chain: under fleet
      // contention all three attempts hit the ECS lane's 60s per-test ceiling
      // (run 42994647525, 183754ms total). Only the wall-clock allowance grows,
      // and only on a slow host; off the pool the 15s config ceiling
      // (packages/cli/vitest.config.ts) still exposes a real hang.
      //
      // 日本語
      // 予算の数え方は決定的だが、64 回の直列の send / handover / accept の往復は、それぞれ
      // ストアの書き込みチェーンを待つ: CI フリートが混雑していると、3 回の試行すべてが ECS レーンの
      // テストごと 60 秒上限に達した（run 42994647525、合計 183754ms）。延ばすのは実時間の許容量だけで、
      // しかも遅いホストに限る。それ以外では 15 秒の設定上限（packages/cli/vitest.config.ts）が
      // 本物のハングを引き続き検出する。
    },
    isSlowTestHost() ? 120_000 : 15_000,
  );

  // 【補足】メンバー間メッセージの配送中サブ上限（4 件）は msgc_ プレフィックスのメッセージだけを
  // 数え、リーダーの通常送信 4 件が配送中でもメンバーメッセージは送れることを検証する。
  it('counts only member messages toward the member in-flight sub-cap (R1-6)', async () => {
    const lead = await leadWithMembers(['alice']);
    // 4 plain sends occupy the shared window but not the msgc_ sub-cap.
    // 日本語: 通常送信 4 件は共有ウィンドウを占めるが、msgc_ のサブ上限は占めない。
    for (let i = 0; i < 4; i += 1) {
      await lead.children.sendToChild({
        taskId: lead.children.taskIdOf('run-alice'),
        text: `plain work ${i}`,
        messageId: `msg_plain_${i}`,
        continuationRunId: `cont_plain_${i}`,
        executionCallId: `plain-${i}`,
        closing: false,
      });
    }
    const reply = await lead.commands.execute(lead.teams, {
      commandId: commandIdOf('call-msg-prefix'),
      kind: 'member_message',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { to: 'alice', message: 'one more' },
    });
    expect(reply).toEqual({
      outcome: 'answered',
      text: 'Message sent to alice.\n- alice: sent.',
    });
  });

  // 【補足】受領は無いが、コマンド由来のタスク作成（派生 ID）だけがコミット済みの「途中適用」状態から
  // 再実行した場合、タスクを二重作成せずにその結果から回答し、受領をコミットすること。
  it("answers a re-execution from the command's own committed writes", async () => {
    const lead = await leadWithTeam();
    const commandId = commandIdOf('call-16');
    // Half-applied: the derived create landed before any receipt did.
    // 日本語: 途中適用: 受領より先に、派生 ID でのタスク作成だけが書き込まれた状態。
    await lead.teams.memberTaskCreate(commandId, TASK_CREATE_ARGS);
    const reply = await lead.commands.execute(lead.teams, {
      commandId,
      kind: 'board_write',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: TASK_CREATE_ARGS,
    });
    expect(reply).toEqual({
      outcome: 'answered',
      text: 'Task #1 created: "ship the fix"',
    });
    expect(
      lead.session.authority.extensionRecordsInDomain('team_task'),
    ).toHaveLength(1);
    expect(lead.commands.command(commandId)?.direction).toBe('inbound');
  });

  // 【補足】送信者の実行（LEAF_RUN）が既に完了している場合、メンバー間メッセージは固定文言で拒否され、
  // 宛先には送られないこと（拒否の受領はコミットされる）。
  it('refuses a member message from a run that ended, with the fixed sentence (R1-6)', async () => {
    const lead = await leadWithMembers(['alice']);
    await lead.children.settleCompleted(LEAF_RUN, {
      result: Buffer.from('done', 'utf8'),
      receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
    });
    const commandId = commandIdOf('call-msg-ended');
    const reply = await lead.commands.execute(lead.teams, {
      commandId,
      kind: 'member_message',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: { to: 'alice', message: 'sync' },
    });
    expect(reply).toEqual({
      outcome: 'refused',
      text: 'Your run has ended or is being stopped; it takes no more team commands.',
    });
    expect(sentToHead(lead, 'run-alice')).toHaveLength(0);
    expect(lead.commands.command(commandId)?.direction).toBe('inbound');
  });

  // 【補足】完了済みの実行からの新しいボード書き込みも同じ固定文言で拒否され、タスクは作られないこと。
  it('refuses a fresh command from a run that ended, with the fixed sentence', async () => {
    const lead = await leadWithTeam();
    await lead.children.settleCompleted(LEAF_RUN, {
      result: Buffer.from('done', 'utf8'),
      receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
    });
    const reply = await lead.commands.execute(lead.teams, {
      commandId: commandIdOf('call-17'),
      kind: 'board_write',
      childRunId: LEAF_RUN,
      senderSessionId: CHILD,
      args: TASK_CREATE_ARGS,
    });
    expect(reply).toEqual({
      outcome: 'refused',
      text: 'Your run has ended or is being stopped; it takes no more team commands.',
    });
    expect(
      lead.session.authority.extensionRecordsInDomain('team_task'),
    ).toHaveLength(0);
  });
});
