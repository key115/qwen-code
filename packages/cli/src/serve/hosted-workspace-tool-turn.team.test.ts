/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-workspace-tool-turn.ts の HostedWorkspaceToolTurn のうち、
// 「エージェントチーム」機能（team_create / agent の name 引数によるメンバー起動 / task_* /
// send_message のチーム宛て・ブロードキャスト / team_plan_approval）に関わる振る舞いを検証するテスト。
// 実際の ManagedSession（一時ディレクトリ上のローカルストア）を開き、HostedChildAgentSession と
// HostedTeamSession を本物のまま組み合わせて、ツール宣言（declarations）・実行（execute）・
// 永続レコード（child_run / team_state / session_message）・リプレイ（同じ callId の再実行）・
// クラッシュ後の回復（hosted-runtime-recovery.ts の answerCommittedTurnCalls 等）までを確かめる。
// モックしているのは (1) ドメイン有効化ゲート（team_state / team_task / team_plan）と
// (2) ワークスペース Broker（ランタイムへのディスパッチ窓口）の 2 つだけ。
// 用語: リーダー（leader）= このセッション、メンバー（member）= name 付きで起動した子エージェント、
// 継続（continuation）= 終了済みメンバーへ send_message した時に作られる後続の子実行。
// 【補足】Java の JUnit と違い、vitest ではトップレベルの it(...) をそのまま並べられる（describe は任意）。

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Part } from '@google/genai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { parseTeamState } from '@qwen-code/qwen-code-core/managed-runtime/managed-team-record.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import {
  HostedWorkspaceToolTurn,
  HOSTED_AGENT_TOOL,
  HOSTED_AGENT_WORKTREE_TOOL,
  HOSTED_SEND_MESSAGE_TO_CHILD_TOOL,
  HOSTED_TEAM_AGENT_TOOL,
  HOSTED_TEAM_AGENT_WORKTREE_TOOL,
  HOSTED_TEAM_AGENT_SNAPSHOT_TOOL,
  HOSTED_TEAM_SEND_MESSAGE_TO_CHILD_TOOL,
  hostedTeamMessageInput,
} from './hosted-workspace-tool-turn.js';
import { HostedChildAgentSession } from './hosted-child-agent-session.js';
import {
  HOSTED_TEAM_TOOLS,
  HostedTeamSession,
  type HostedTeamStore,
} from './hosted-team-session.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HostedSessionMessageSession } from './hosted-session-message-session.js';
import {
  broadcastMessageId,
  broadcastRunId,
  hostedCallKey,
  teamMemberPreamble,
} from './hosted-member-chain.js';
import { sessionMessageId } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-message-operations.js';
import {
  answerCommittedTurnCalls,
  settleInterruptedTurnRuntime,
} from './hosted-runtime-recovery.js';
import { encodeChildLaunchEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';
import {
  HOSTED_APPROVAL_OPTIONS,
  HOSTED_TOOL_APPROVAL_POLICY,
  HostedApprovalWaiters,
  resolveHostedAction,
} from './hosted-tool-approval.js';

// H4e-b1: team_state and team_task are enabled, so the flags close the
// real gate per test; with either closed the turn keeps the H4b surface
// exactly, which is what a rollback of the enablement restores.
//
// 日本語
// H4e-b1: team_state と team_task は本番でも有効なので、テストごとにフラグで本物のゲートを
// 閉じられるようにしている。どちらかを閉じるとターンは H4b 時点のツール構成をそのまま保つ。
// それは有効化をロールバックしたときに戻る状態でもある。
// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作るための仕組み。
// vi.mock() はファイル先頭へ巻き上げ（hoist）られるため、通常の const はファクトリから参照できない。
// teamPlan は既定で閉じ、プラン承認系のテストだけが true にする（beforeEach で毎回リセット）。
const enablement = vi.hoisted(() => ({
  teamState: true,
  teamTask: true,
  teamPlan: false,
}));
vi.mock(
  '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js',
  // 【補足】importOriginal で本物のモジュールを取り込み、assertManagedSessionDomainEnabled だけを
  // 差し替える部分モック。フラグで閉じたドメインは本物と同じ ManagedSessionRecordError を投げ、
  // team_plan はフラグが立っていれば通し、それ以外は本物の判定に委ねる。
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
        if (
          (domain === 'team_state' && !enablement.teamState) ||
          (domain === 'team_task' && !enablement.teamTask)
        )
          throw new actual.ManagedSessionRecordError(
            `domain ${domain} is registered but not enabled for submission.`,
          );
        if (domain === 'team_plan' && enablement.teamPlan) return;
        actual.assertManagedSessionDomainEnabled(domain);
      },
    };
  },
);

// The team and agent paths never dispatch through the Broker, but the
// turn's constructor warms it; acquire is watched to prove they never
// take the Workspace mount.
//
// 日本語
// チーム系・エージェント系の処理は Broker 経由でディスパッチしないが、ターンのコンストラクタが
// Broker を温める（warm）ので、モックが必要になる。acquire を監視し、これらの処理がワークスペースの
// マウント（Workspace mount）を一切取得しないことを証明する。
// 【補足】マウント取得は実ランタイムへの接続を伴う高コスト処理。チーム操作はセッションストアへの
// 記録だけで完結すべきなので、acquire が呼ばれたら設計違反になる。
const broker = vi.hoisted(() => ({
  warm: vi.fn(),
  acquire: vi.fn(),
  release: vi.fn(),
}));
vi.mock('./hosted-workspace-broker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hosted-workspace-broker.js')>()),
  HostedWorkspaceBroker: class {
    resolveCapabilities = async () => {};
    readonly runtimeSessionId = 'prompt';
    warm = broker.warm;
    acquire = broker.acquire;
    release = broker.release;
  },
}));

let root: string;
let session: ManagedSession;
let children: HostedChildAgentSession;
let teams: HostedTeamSession;
let sessionKey: { tenantId: string; workspaceId: string; sessionId: string };

// 【補足】モデルが発行したツール呼び出し 1 件（ToolCallRequestInfo）を組み立てるヘルパー。
// callId はリプレイ判定や子実行 ID（`prompt:<callId>`）の元になるので、テストごとに意図して付ける。
function call(
  name: string,
  args: Record<string, unknown>,
  callId: string,
): ToolCallRequestInfo {
  return {
    name,
    callId,
    args,
    isClientInitiated: false,
    prompt_id: 'prompt',
  } as ToolCallRequestInfo;
}

// 【補足】テスト用の HostedWorkspaceToolTurn を作る。主なオプション:
// - depth: 0 ならルート（リーダー）セッション、1 以上なら子セッション（agent/チームツールが消える）
// - funnel: 差し替え用の HostedTeamSession（コミット失敗などを注入するときに使う）
// - childWorkspaces / childSnapshots: ホストが子ワークスペース（worktree）やスナップショットを提供するか
// - messages: send_message 用の HostedSessionMessageSession を組み込むか
// - hookEvents: 指定すると発火したフックイベント名（PostToolUse 等）をこの配列に記録する
// 第 5 引数のコールバックはトランスクリプト（会話記録）への書き込みを本物の session.sink で行う。
function createTurn(
  options: {
    depth?: number;
    hookEvents?: string[];
    funnel?: HostedTeamSession;
    childWorkspaces?: boolean;
    childSnapshots?: boolean;
    messages?: boolean;
    /** H4e-b2: another Turn of the same Session. （同じセッションの別ターンを表す） */
    promptId?: string;
    /** H4e-b3a: this run's first input carried a plan-mode preamble. （この実行の最初の入力にプランモードの前置きが付いていた） */
    memberPlanMode?: boolean;
  } = {},
): HostedWorkspaceToolTurn {
  const hookEvents = options.hookEvents;
  const promptId = options.promptId ?? 'prompt';
  return new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    createManagedHarnessHandle(session),
    promptId,
    async (type, messageParts, model, identity) => {
      const uuid = identity?.uuid ?? randomUUID();
      await session.sink.write({
        uuid,
        parentUuid: null,
        sessionId: sessionKey.sessionId,
        timestamp: identity?.timestamp ?? new Date().toISOString(),
        model,
        type,
        cwd: root,
        version: 'test',
        daemonPromptId: promptId,
        message: {
          role: type === 'assistant' ? 'model' : 'user',
          parts: messageParts,
        },
      });
      return uuid;
    },
    () => true,
    undefined,
    { resources: session.resources, assertWritable: async () => undefined },
    undefined,
    {
      profile: 'hosted-workspace-team-lead/1',
      childAgents: {
        funnel: children,
        depth: options.depth ?? 0,
        childWorkspaces: options.childWorkspaces === true,
        childSnapshots: options.childSnapshots === true,
        queueConsumption: () => undefined,
      },
      teams: options.funnel ?? teams,
      memberPlanMode: options.memberPlanMode === true,
      ...(options.messages
        ? {
            messages: new HostedSessionMessageSession(
              { authority: session.authority, resources: session.resources },
              sessionKey,
              children,
              undefined,
            ),
          }
        : {}),
      ...(hookEvents
        ? {
            hooks: {
              broker: new (HostedWorkspaceBroker as unknown as new (
                ...args: unknown[]
              ) => HostedWorkspaceBroker)(),
              mountHeld: false,
              ensureReady: () => Promise.resolve(),
              acquire: () => Promise.resolve(),
              refresh: () => Promise.resolve(),
              tools: () => [],
              toolInput: () => undefined,
              fire: (eventName: string) => {
                hookEvents.push(eventName);
                return Promise.resolve([]);
              },
              close: () => Promise.resolve(),
            } as unknown as import('./hosted-hook-session.js').HostedHookSession,
          }
        : {}),
    },
  );
}

// 【補足】ツール呼び出しのバッチを turn.execute() に渡し、返ってきた functionResponse 群を
// JSON 文字列にまとめて返す。テストは主にこの文字列に期待する文言が含まれるかで判定する
// （JSON 化しているため、文言中の " は \\" とエスケープされた形で比較している）。
async function execute(
  turn: HostedWorkspaceToolTurn,
  calls: ToolCallRequestInfo[],
): Promise<string> {
  const responses: Part[] = await turn.execute(
    calls,
    calls.map((each) => ({
      functionCall: { id: each.callId, name: each.name, args: each.args },
    })),
    'model',
    new AbortController().signal,
  );
  return JSON.stringify(responses);
}

// 【補足】name 付きの agent 呼び出し＝チームメンバーの起動。extra で isolation 等の追加引数を渡せる。
const member = (name: string, callId: string, extra = {}) =>
  call(
    'agent',
    {
      description: `${name} task`,
      prompt: 'review the change',
      name,
      ...extra,
    },
    callId,
  );

// 【補足】team_plan ドメインのゲート検証:
// 1. ゲートが閉じていれば agent 宣言に plan_mode_required が出ない
// 2. 開くと team_plan_approval ツールと plan_mode_required 引数が現れる
// 3. plan_mode_required 付きで起動したメンバーは名簿（roster）に planModeRequired=true で載り、
//    起動入力のエンベロープに plan-mode 属性が入る
// 4. name なし（普通の子エージェント）に plan_mode_required を付けると未サポート引数として拒否される
it('gates plan launch declarations and propagates the named member requirement', async () => {
  const signal = new AbortController().signal;
  expect(JSON.stringify(await createTurn().declarations(signal))).not.toContain(
    'plan_mode_required',
  );
  enablement.teamPlan = true;
  const tools = await createTurn().declarations(signal);
  expect(tools.map((tool) => tool.name)).toContain('team_plan_approval');
  expect(JSON.stringify(tools.find((tool) => tool.name === 'agent'))).toContain(
    'plan_mode_required',
  );
  await execute(createTurn(), [
    call('team_create', { team_name: 'review' }, 'create-plan-team'),
  ]);
  expect(
    await execute(createTurn(), [
      member('alice', 'launch-plan', { plan_mode_required: true }),
    ]),
  ).toContain('joined');
  expect(roster()[0]?.planModeRequired).toBe(true);
  const run = children.record(hostedCallKey('prompt', 'launch-plan'));
  expect(run).toBeDefined();
  const envelope = await session.resources.read(run!.inputRef);
  expect(envelope.toString()).toContain('plan-mode=');
  expect(
    await execute(createTurn(), [
      call(
        'agent',
        { description: 'plain', prompt: 'work', plan_mode_required: true },
        'plain-plan',
      ),
    ]),
  ).toContain('unsupported argument');
});

// 【補足】メンバーがプランを提出し実行を終えた後、リーダーが team_plan_approval で承認する流れ。
// closing=true ではセッションのアクティベーション（activation）が終了処理中（closing）に見えるよう
// getter をスパイで差し替え、承認が保留のまま（waiting）で継続実行が作られないことを確認する。
// closing=false では承認が記録され、承認したメンバーの後続（continuation）が作られることを確認する。
it.each([false, true])(
  'executes plan approval through the tool turn with closing=%s',
  async (closing) => {
    enablement.teamPlan = true;
    await execute(createTurn(), [
      call('team_create', { team_name: 'review' }, 'create'),
    ]);
    await execute(createTurn(), [
      member('alice', 'launch-plan', { plan_mode_required: true }),
    ]);
    const childRunId = hostedCallKey('prompt', 'launch-plan');
    await teams.submitPlan('submitted-plan', childRunId, 'Read the source');
    await children.dispatchStarted(childRunId, {
      dispatchId: 'dispatch-plan',
      runtime: { runtimeBindingId: 'binding', generation: '1' },
    });
    await children.attach(childRunId, 'alice-session');
    await children.settleCompleted(childRunId, {
      result: Buffer.from('plan ready'),
      receipt: Buffer.from('{"outcome":"settled"}'),
    });
    const activation = session.authority.currentActivation!;
    const context = closing
      ? vi
          .spyOn(session.authority, 'currentActivation', 'get')
          .mockReturnValue({ ...activation, phase: 'closing' })
      : undefined;
    try {
      const answer = await execute(createTurn(), [
        call(
          'team_plan_approval',
          { request_id: 'submitted-plan', action: 'approve' },
          'decide',
        ),
      ]);
      const continuation = children.record(hostedCallKey('prompt', 'decide'));
      if (closing) {
        expect(answer).toContain('closing');
        expect(teams.plan('submitted-plan')?.run.state).toBe('waiting');
        expect(continuation).toBeUndefined();
      } else {
        expect(answer).toContain('member was continued');
        expect(teams.plan('submitted-plan')?.decision).toBe('approved');
        expect(continuation?.predecessorChildRunId).toBe(childRunId);
        expect(continuation).toBeDefined();
        expect(
          session.authority.committedExtensionOperation(
            'decideTeamPlan',
            hostedCallKey('prompt', 'decide'),
          ),
        ).toBeDefined();
      }
    } finally {
      context?.mockRestore();
    }
  },
);

// 【補足】コミット済みの team_state レコードから現在のチーム名簿（メンバー一覧）を取り出す。
function roster() {
  return session.authority
    .extensionRecordsInDomain('team_state')
    .flatMap((entry) => parseTeamState(entry.record).members);
}

// 【補足】各テストの前に: ゲートとモックを初期化し、一時ディレクトリに新しいマネージドセッションを
// 作成して（定義・ルートスナップショットは空の JSON を publish）、本物の HostedChildAgentSession と
// HostedTeamSession を組み立てる。テスト間で状態が漏れないよう毎回作り直している。
beforeEach(async () => {
  enablement.teamState = true;
  enablement.teamTask = true;
  enablement.teamPlan = false;
  vi.resetAllMocks();
  broker.warm.mockResolvedValue(undefined);
  broker.acquire.mockResolvedValue(undefined);
  broker.release.mockResolvedValue(undefined);
  root = await mkdtemp(path.join(tmpdir(), 'hosted-team-turn-'));
  sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: randomUUID(),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'transcript.jsonl'),
    sessionId: sessionKey.sessionId,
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
  const store = { authority: session.authority, resources: session.resources };
  children = new HostedChildAgentSession(store, sessionKey);
  teams = new HostedTeamSession(store, sessionKey, children);
});

afterEach(async () => {
  await session?.close();
  await rm(root, { recursive: true, force: true });
});

// H4e-b3a (decisions 5 and 9): a run whose first input carried the
// plan-mode attribute admits reads only; this build's refusal never names
// exit_plan_mode.
//
// 日本語
// H4e-b3a（決定事項 5 と 9）: 最初の入力にプランモード属性が付いた実行では読み取り系ツールだけを
// 許可する。このビルドの拒否メッセージは exit_plan_mode に言及しない。
// 【補足】ホスト型にはプランモードを抜ける exit_plan_mode ツールが無く、抜けるのはリーダーの承認のみ。
// 存在しないツールを案内するとモデルが無駄に呼び出してしまうため、言及しないことを確かめている。
it('admits reads only in a plan-mode run, without naming exit_plan_mode', async () => {
  // messages: the arm needs send_message declared, alongside its reads.
  // （messages: この分岐では読み取り系と並んで send_message が宣言されている必要がある）
  const planTurn = createTurn({ memberPlanMode: true, messages: true });
  const refusal = 'This run is in plan mode until the leader approves its plan';
  for (const denied of [
    call('write_file', { file_path: 'notes.md', content: 'x' }, 'call-1'),
    call('run_shell_command', { command: 'ls' }, 'call-2'),
    call('agent', { description: 'a', prompt: 'b' }, 'call-3'),
    call('team_create', { team_name: 'review' }, 'call-4'),
  ]) {
    const answer = await execute(planTurn, [denied]);
    expect(answer).toContain(refusal);
    expect(answer).not.toContain('exit_plan_mode');
  }
  // The reads stay admitted: their own answers never name plan mode.
  // (glob rides the same allowance, and only the search profiles declare
  // it — this profile's surface cannot exercise it either way.)
  //
  // 日本語
  // 読み取り系は許可されたまま: その応答にプランモードの文言は出ない。
  // （glob も同じ許可枠に乗るが、glob を宣言するのは検索系プロファイルだけなので、
  // このプロファイルのツール構成ではどちらにしても検証できない。）
  for (const allowed of [
    call('send_message', {}, 'call-5'),
    call('read_file', {}, 'call-7'),
  ])
    expect(await execute(planTurn, [allowed])).not.toContain('plan mode');
});

// 【補足】チームツール 6 種は「ルートセッションで agent ツールがあるとき」かつ「team_state と
// team_task の両ゲートが開いているとき」だけ宣言されることを検証する。子セッション（depth=1）は
// 入れ子のチームを作れないよう agent もチームツールも見えない。ゲートを片方閉じると、
// agent はチーム無しの通常版（HOSTED_AGENT_TOOL）に戻る。
it('declares the team tools only beside the root Agent tool, behind both gates', async () => {
  const signal = new AbortController().signal;
  const names = async (turn: HostedWorkspaceToolTurn) =>
    (await turn.declarations(signal)).map((tool) => tool.name);
  const team = [
    'team_create',
    'team_delete',
    'request_shutdown',
    'task_create',
    'task_update',
    'task_list',
  ];
  const tools = await createTurn().declarations(signal);
  expect(tools).toContain(HOSTED_TEAM_AGENT_TOOL);
  expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(team));
  expect(HOSTED_TEAM_TOOLS.map((tool) => tool.name)).toEqual(team);
  expect(
    (
      HOSTED_TEAM_AGENT_TOOL.parametersJsonSchema as {
        properties: Record<string, unknown>;
      }
    ).properties['name'],
  ).toBeDefined();
  // A child Session sees neither the Agent tool nor the team.
  // （子セッションには Agent ツールもチームツールも見えない）
  expect(await names(createTurn({ depth: 1 }))).not.toEqual(
    expect.arrayContaining(['agent']),
  );
  expect(
    (await names(createTurn({ depth: 1 }))).some((name) =>
      team.includes(name!),
    ),
  ).toBe(false);
  // Each domain gates the team on its own.
  // （各ドメインが単独でチーム機能を止められる。片方だけ閉じてもチームツールは消える）
  for (const gate of ['teamState', 'teamTask'] as const) {
    enablement.teamState = gate !== 'teamState';
    enablement.teamTask = gate !== 'teamTask';
    const closed = await createTurn().declarations(signal);
    expect(closed).toContain(HOSTED_AGENT_TOOL);
    expect(closed.some((tool) => team.includes(tool.name!))).toBe(false);
  }
});

// #13753 I2: a host that serves child Workspaces adds isolation to the
// team's Agent tool too, and a member may run isolated like any child.
//
// 日本語
// #13753 I2: 子ワークスペースを提供するホストでは、チーム版 Agent ツールにも隔離（isolation）引数が
// 加わり、メンバーも他の子と同じく隔離（worktree）して実行できる。
// 【補足】後半では、子ワークスペース非対応のホストで isolation: 'worktree' を指定すると
// (workspace_mode) を理由に拒否され、子実行も名簿も一切コミットされないことを確認している。
it('composes worktree isolation with team membership', async () => {
  const signal = new AbortController().signal;
  const capable = await createTurn({ childWorkspaces: true }).declarations(
    signal,
  );
  expect(capable).toContain(HOSTED_TEAM_AGENT_WORKTREE_TOOL);
  expect(capable).not.toContain(HOSTED_TEAM_AGENT_TOOL);
  enablement.teamState = false;
  expect(
    await createTurn({ childWorkspaces: true }).declarations(signal),
  ).toContain(HOSTED_AGENT_WORKTREE_TOOL);
  enablement.teamState = true;

  const plain = createTurn();
  await execute(plain, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  expect(
    await execute(plain, [
      member('bob', 'call-bob', { isolation: 'worktree' }),
    ]),
  ).toContain('(workspace_mode)');
  expect(children.record('prompt:call-bob')).toBeUndefined();
  expect(roster()).toEqual([]);

  const answer = await execute(createTurn({ childWorkspaces: true }), [
    member('alice', 'call-alice', { isolation: 'worktree' }),
  ]);
  expect(answer).toContain('joined team \\"review\\" as \\"alice\\"');
  expect(children.record('prompt:call-alice')).toMatchObject({
    workspaceMode: 'worktree',
    completion: 'sent',
  });
});

// #13753 I3: a member trades messages with its leader, which a snapshot
// cannot, so the team's snapshot declaration says so and a snapshot member
// is refused before anything commits; a plain snapshot child is not.
//
// 日本語
// #13753 I3: メンバーはリーダーとメッセージをやり取りするが、スナップショット（読み取り専用の
// 複製環境）ではそれができない。そのためチーム版のスナップショット宣言にその旨が書かれ、
// スナップショットのメンバーは何もコミットされる前に拒否される。name なしの通常の子は拒否されない。
it('refuses a snapshot member and admits a plain snapshot child', async () => {
  const signal = new AbortController().signal;
  const capable = createTurn({ childWorkspaces: true, childSnapshots: true });
  expect(await capable.declarations(signal)).toContain(
    HOSTED_TEAM_AGENT_SNAPSHOT_TOOL,
  );
  // The snapshot flag counts only beside child Workspaces.
  // （スナップショットのフラグは子ワークスペース対応と併せて立っているときだけ意味を持つ）
  const flagOnly = await createTurn({ childSnapshots: true }).declarations(
    signal,
  );
  expect(flagOnly).toContain(HOSTED_TEAM_AGENT_TOOL);
  expect(flagOnly).not.toContain(HOSTED_TEAM_AGENT_SNAPSHOT_TOOL);
  expect(HOSTED_TEAM_AGENT_SNAPSHOT_TOOL.description).toContain(
    'A team member (name) cannot run as a snapshot.',
  );
  await execute(capable, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  const refused = await execute(capable, [
    member('bob', 'call-bob', { isolation: 'snapshot' }),
  ]);
  expect(refused).toContain('Hosted team member cannot run as a snapshot');
  expect(refused).toContain(
    'with isolation \\"worktree\\" or without isolation, or launch the snapshot without name.',
  );
  expect(children.record('prompt:call-bob')).toBeUndefined();
  expect(roster()).toEqual([]);
  // The remedies name only the isolation the host serves, and a refusal on
  // either host commits nothing, exactly like the capable host's refusal.
  //
  // 日本語
  // 拒否時に示す対処法は、そのホストが提供する隔離方式だけを挙げる。どのホストでの拒否も、
  // 全機能ホストでの拒否と同じく何もコミットしない。
  const worktreeOnly = await execute(createTurn({ childWorkspaces: true }), [
    member('bob', 'call-bob-worktree', { isolation: 'snapshot' }),
  ]);
  expect(worktreeOnly).toContain(
    'Launch the member with isolation \\"worktree\\" or without isolation.',
  );
  expect(worktreeOnly).not.toContain('snapshot without name');
  expect(children.record('prompt:call-bob-worktree')).toBeUndefined();
  expect(roster()).toEqual([]);
  expect(
    await execute(createTurn(), [
      member('bob', 'call-bob-shared', { isolation: 'snapshot' }),
    ]),
  ).toContain('Launch the member without isolation.');
  expect(children.record('prompt:call-bob-shared')).toBeUndefined();
  expect(roster()).toEqual([]);

  await execute(capable, [
    call(
      'agent',
      { description: 'reader', prompt: 'review', isolation: 'snapshot' },
      'call-reader',
    ),
  ]);
  expect(children.record('prompt:call-reader')).toMatchObject({
    workspaceMode: 'snapshot',
  });
  expect(roster()).toEqual([]);
  // Serving snapshots changes no default: a member naming no isolation
  // still joins, shared.
  // （スナップショットを提供しても既定値は変わらない: isolation を指定しないメンバーは
  // これまでどおり共有（shared）ワークスペースで参加する）
  expect(await execute(capable, [member('carol', 'call-carol')])).toContain(
    'joined team \\"review\\" as \\"carol\\"',
  );
  expect(children.record('prompt:call-carol')?.workspaceMode).toBe('shared');
  expect(roster()).toEqual([
    { name: 'carol', childRunId: 'prompt:call-carol', planModeRequired: false },
  ]);
});

// #13753 I3: a send to a running snapshot child is refused, and one after
// it completes continues it as a new snapshot, through both forms of
// send_message (the team's and the plain one).
//
// 日本語
// #13753 I3: 実行中のスナップショット子への送信は拒否され、完了後の送信は新しいスナップショットとして
// 継続させる。これを send_message の両形式（チーム版と通常版）で確かめる。
// 【補足】teamsOn のループでゲートを開閉し、両方の send_message 宣言で同じ結果になることを確認。
// 継続側の child_run は workspaceMode='snapshot' と、前任（predecessorChildRunId）を持つ。
it('continues a completed snapshot child through either send_message', async () => {
  for (const teamsOn of [true, false]) {
    enablement.teamState = teamsOn;
    enablement.teamTask = teamsOn;
    const turn = createTurn({
      childWorkspaces: true,
      childSnapshots: true,
      messages: true,
    });
    const launch = `call-reader-${teamsOn}`;
    await execute(turn, [
      call(
        'agent',
        { description: 'reader', prompt: 'review', isolation: 'snapshot' },
        launch,
      ),
    ]);
    const task = children.taskIdOf(`prompt:${launch}`);
    const running = await execute(turn, [
      call(
        'send_message',
        { task_id: task, message: 'more' },
        `run-${teamsOn}`,
      ),
    ]);
    expect(running).toContain('is a read-only snapshot');
    await finish(`prompt:${launch}`);
    await execute(turn, [
      call(
        'send_message',
        { task_id: task, message: 'more' },
        `more-${teamsOn}`,
      ),
    ]);
    expect(children.record(`prompt:more-${teamsOn}`)).toMatchObject({
      workspaceMode: 'snapshot',
      predecessorChildRunId: `prompt:${launch}`,
    });
  }
});

// With the team on, `name` is a supported argument, so the refusal of
// another legacy argument no longer lists it among them.
// （チーム機能が有効なら `name` はサポート対象の引数なので、他のレガシー引数を拒否するときの
// 一覧にはもう name が含まれない）
it('stops listing name as legacy once the team domains are enabled', async () => {
  const answer = await execute(createTurn(), [
    member('alice', 'call-1', { model: 'other' }),
  ]);
  expect(answer).toContain('unsupported argument \\"model\\"');
  expect(answer).toContain('working_dir, model and subagent_type');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// 【補足】上のテストの裏返し: ゲートが閉じていれば name は従来どおり未サポート引数として拒否され、
// 子実行（child_run）は 1 件も作られない。
it('keeps refusing name while the team domains are disabled', async () => {
  enablement.teamState = false;
  enablement.teamTask = false;
  const answer = await execute(createTurn(), [member('alice', 'call-1')]);
  expect(answer).toContain('unsupported argument');
  expect(answer).toContain('\\"name\\"');
  expect(answer).toContain('working_dir, name, model');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// 【補足】基本の正常系: team_create → task_create → name 付き agent でメンバー起動 → task_list。
// チーム名・メンバー名は小文字に正規化される（'Review' → 'review'、'Alice' → 'alice'）。
// 最後に broker.acquire が一度も呼ばれていない＝ワークスペースのマウントを使っていないことを確認する。
it('creates a team and spawns a named member without the Workspace mount', async () => {
  const turn = createTurn();
  expect(
    await execute(turn, [
      call('team_create', { team_name: 'Review' }, 'call-team'),
      call(
        'task_create',
        { subject: 'audit', description: 'audit it' },
        'call-task',
      ),
    ]),
  ).toContain('Task #1 created');
  const answer = await execute(turn, [member('Alice', 'call-alice')]);
  expect(answer).toContain('joined team \\"review\\" as \\"alice\\"');
  expect(children.record('prompt:call-alice')).toMatchObject({
    completion: 'sent',
  });
  expect(roster()).toEqual([
    { name: 'alice', childRunId: 'prompt:call-alice', planModeRequired: false },
  ]);
  expect(await execute(turn, [call('task_list', {}, 'call-list')])).toContain(
    'alice: running',
  );
  expect(broker.acquire).not.toHaveBeenCalled();
});

// A recovered foreground wait (#13708) answers every sibling it never
// reached as an agent call that never ran, so a foreground child keeps
// sharing its batch with agent calls only, team tools included.
//
// 日本語
// 回復されたフォアグラウンド待機（#13708）は、到達しなかった兄弟呼び出しをすべて「実行されなかった
// agent 呼び出し」として回答する。そのためフォアグラウンドの子は、チームツールも含め agent 以外の
// 呼び出しとはバッチを共有できない（共有すると回復時の回答が不正確になる）。
it('keeps team tools out of a foreground child batch', async () => {
  const turn = createTurn();
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  const answer = await execute(turn, [
    call('task_list', {}, 'call-list'),
    call(
      'agent',
      { description: 'audit', prompt: 'review', run_in_background: false },
      'call-child',
    ),
  ]);
  expect(answer).toContain(
    'cannot share a batch with a tool other than agent or workflow',
  );
  expect(children.record('prompt:call-child')).toBeUndefined();
});

// 【補足】チームが無い状態で name 付き agent を呼ぶと「先に team_create を」と拒否し、何もコミットしない。
it('refuses a member without a team, committing nothing', async () => {
  const answer = await execute(createTurn(), [member('alice', 'call-1')]);
  expect(answer).toContain('Create one with team_create first');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// 【補足】バッチ単位の事前検証をまとめて確認する:
// - メンバーは常にバックグラウンド実行（run_in_background: false は拒否）
// - 同一バッチで同じ名前（大文字小文字を無視）を 2 回起動できない
// - team_create / team_delete と同じバッチでメンバーを起動できない
// - フォアグラウンドの子エージェントと同じバッチでメンバーを起動できない
// いずれも実行前に拒否されるので child_run は 0 件、チームは active のまま。
it('refuses a foreground member and the batch rules before anything runs', async () => {
  const turn = createTurn();
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  expect(
    await execute(turn, [
      member('alice', 'call-1', { run_in_background: false }),
    ]),
  ).toContain('always runs in the background');
  expect(
    await execute(turn, [member('alice', 'call-2'), member('ALICE', 'call-3')]),
  ).toContain('Two launches in one batch name the member \\"alice\\"');
  expect(
    await execute(turn, [
      call('team_delete', {}, 'call-4'),
      member('bob', 'call-5'),
    ]),
  ).toContain('cannot launch in the same batch as team_create or team_delete');
  expect(
    await execute(turn, [
      call(
        'agent',
        { description: 'audit', prompt: 'review', run_in_background: false },
        'call-6',
      ),
      member('carol', 'call-7'),
    ]),
  ).toContain('cannot launch in the same batch as a foreground child agent');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
  expect(teams.openTeam()?.lifecycle).toBe('active');
});

// 【補足】同じ callId の起動を再実行（リプレイ）しても、子実行も名簿エントリも 1 件のまま
// ＝冪等（idempotent）であることを確認する。ID は `prompt:<callId>` で決定的に作られるため。
it('replays a named launch into its one child and one roster entry', async () => {
  await execute(createTurn(), [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(createTurn(), [member('alice', 'call-alice')]);
  const replayed = await execute(createTurn(), [member('alice', 'call-alice')]);
  expect(replayed).toContain('joined team \\"review\\" as \\"alice\\"');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    1,
  );
  expect(roster()).toHaveLength(1);
});

// No production path re-runs an executed call; this pins the funnel's own
// replay safety for a batch that would be driven again.
//
// 日本語
// 本番には実行済みの呼び出しを再実行する経路は無い。このテストは、もう一度駆動されたバッチに対する
// funnel（HostedTeamSession）自身のリプレイ安全性を固定するためのもの。
// 【補足】Object.create で authority を継承した偽物を作り、commandId が ':join' で終わるコミット
// （名簿への参加記録）だけ例外を投げる＝「子実行は作ったが参加を記録する前に落ちた」状況を再現する。
// 再駆動すると、子実行は増やさずに抜けていた参加だけを補完できることを確認する。
it('a re-driven named launch completes a join its first run lost', async () => {
  await execute(createTurn(), [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  const crashing = new HostedTeamSession(
    {
      resources: session.resources,
      authority: Object.create(session.authority, {
        commitExtensionRecord: {
          value: async (
            ...args: Parameters<
              HostedTeamStore['authority']['commitExtensionRecord']
            >
          ) => {
            if (args[0].commandId.endsWith(':join'))
              throw new Error('Harness stopped');
            return session.authority.commitExtensionRecord(...args);
          },
        },
      }),
    },
    sessionKey,
    children,
  );
  await expect(
    execute(createTurn({ funnel: crashing }), [member('alice', 'call-alice')]),
  ).rejects.toThrow();
  expect(children.record('prompt:call-alice')).toBeDefined();
  expect(roster()).toHaveLength(0);
  expect(
    await execute(createTurn(), [member('alice', 'call-alice')]),
  ).toContain('joined team');
  expect(roster()).toEqual([
    expect.objectContaining({ name: 'alice', childRunId: 'prompt:call-alice' }),
  ]);
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    1,
  );
});

// 【補足】起動（launch）と参加記録（join）の隙間で子実行が終わってしまう競合（race）の検証。
// it.each で failed / finished の 2 ケースを生成する（%s に値が入る）。
it.each(['failed', 'finished'] as const)(
  'answers a launch whose run %s before the join, leaving the name free',
  async (outcome) => {
    await execute(createTurn(), [
      call('team_create', { team_name: 'review' }, 'call-team'),
    ]);
    // The relay ends the run in the window between launch and join.
    // （起動から参加記録までの隙間で、リレー（relay）が実行を終わらせてしまうケース）
    // 【補足】join コミットの直前に子実行を failed または completed に確定させる。どちらでも名簿には
    // 入らず名前は空いたまま。failed ならエラーとして、finished なら結果が通常通知で届く旨を答える。
    const childRunId = 'prompt:call-alice';
    const endFirst = new HostedTeamSession(
      {
        resources: session.resources,
        authority: Object.create(session.authority, {
          commitExtensionRecord: {
            value: async (
              ...args: Parameters<
                HostedTeamStore['authority']['commitExtensionRecord']
              >
            ) => {
              if (args[0].commandId.endsWith(':join')) {
                if (outcome === 'failed') {
                  await children.settleFailed(childRunId, {
                    stopReason: 'creation_failed',
                    reason: null,
                    started: false,
                  });
                } else {
                  await children.dispatchStarted(childRunId, {
                    dispatchId: 'dispatch-1',
                    runtime: { runtimeBindingId: 'binding-1', generation: '1' },
                  });
                  await children.attach(childRunId, 'session-child');
                  await children.settleCompleted(childRunId, {
                    result: Buffer.from('done', 'utf8'),
                    receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
                  });
                }
              }
              return session.authority.commitExtensionRecord(...args);
            },
          },
        }),
      },
      sessionKey,
      children,
    );
    const answer = await execute(createTurn({ funnel: endFirst }), [
      member('alice', 'call-alice'),
    ]);
    expect(answer).toContain('the name \\"alice\\" stays free');
    if (outcome === 'failed') {
      expect(answer).toContain(
        'ended (failed, creation_failed) before it joined',
      );
      expect(answer).toContain('"error":');
    } else {
      expect(answer).toContain('finished before it joined');
      expect(answer).toContain('arrives as an ordinary notification');
      expect(answer).not.toContain('"error":');
    }
    expect(roster()).toHaveLength(0);
  },
);

// 【補足】メンバーの実行が完了し結果がリーダーに受理（accept）されると、input.accepted イベントとして
// 入力が積まれる。その本文に <teammate>alice</teammate> ラベルが付き、どのメンバーの結果かモデルが
// 分かることを確認する。dispatchStarted → attach → settleCompleted → accept は子実行の正規の遷移順。
it('labels a member result notification with its name', async () => {
  const turn = createTurn();
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  const childRunId = 'prompt:call-alice';
  await children.dispatchStarted(childRunId, {
    dispatchId: 'dispatch-1',
    runtime: { runtimeBindingId: 'binding-1', generation: '1' },
  });
  await children.attach(childRunId, 'session-child');
  await children.settleCompleted(childRunId, {
    result: Buffer.from('all clean', 'utf8'),
    receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
  });
  await children.accept(childRunId, {
    notification: { description: 'alice task' },
  });
  const input = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast((event) => event.kind === 'input.accepted')!;
  const text = JSON.parse(
    (
      await session.resources.read(
        assertManagedSessionDurableRef(input.payload['contentRef'], 'input'),
      )
    ).toString('utf8'),
  ).text as string;
  expect(text).toContain(
    '<kind>child_agent</kind>\n<teammate>alice</teammate>',
  );
  expect(text).toContain('all clean');
});

// A run keeps the label of the roster it joined: a result the relay accepts
// after its team was deleted still names its member.
// （実行は参加した時点の名簿のラベルを保持する: チーム削除後にリレーが受理した結果でもメンバー名が付く）
it('keeps the label on a result accepted after its team was deleted', async () => {
  const turn = createTurn();
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  const childRunId = 'prompt:call-alice';
  await children.dispatchStarted(childRunId, {
    dispatchId: 'dispatch-1',
    runtime: { runtimeBindingId: 'binding-1', generation: '1' },
  });
  await children.attach(childRunId, 'session-child');
  await children.settleCompleted(childRunId, {
    result: Buffer.from('all clean', 'utf8'),
    receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
  });
  expect(
    await execute(turn, [call('team_delete', {}, 'call-delete')]),
  ).toContain('deleted.');
  await children.accept(childRunId, {
    notification: { description: 'alice task' },
  });
  const input = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast((event) => event.kind === 'input.accepted')!;
  const text = JSON.parse(
    (
      await session.resources.read(
        assertManagedSessionDurableRef(input.payload['contentRef'], 'input'),
      )
    ).toString('utf8'),
  ).text as string;
  expect(text).toContain(
    '<kind>child_agent</kind>\n<teammate>alice</teammate>',
  );
});

// 【補足】チーム機能が有効なとき send_message は 1 つだけ、チーム宛て版（to / task_id / message）で
// 宣言されることを確認する。message のスキーマは通常版と同一。
it('declares send_message with team addressing beside the team tools', async () => {
  const signal = new AbortController().signal;
  const tools = await createTurn({ messages: true }).declarations(signal);
  expect(tools.filter((tool) => tool.name === 'send_message')).toEqual([
    HOSTED_TEAM_SEND_MESSAGE_TO_CHILD_TOOL,
  ]);
  // H4e-b2 decisions 3 and 4: a member by name, every member with "*",
  // or a child by task id — exactly one of to and task_id.
  // （H4e-b2 決定事項 3・4: 名前でメンバー 1 人、"*" で全メンバー、または task id で子を指定する。
  // to と task_id はちょうど一方だけを指定する）
  expect(HOSTED_TEAM_SEND_MESSAGE_TO_CHILD_TOOL.description).toContain(
    'to every member at once (to: "*")',
  );
  expect(HOSTED_TEAM_SEND_MESSAGE_TO_CHILD_TOOL.parametersJsonSchema).toEqual({
    type: 'object',
    properties: {
      to: expect.objectContaining({ type: 'string' }),
      task_id: expect.objectContaining({ type: 'string' }),
      message: (
        HOSTED_SEND_MESSAGE_TO_CHILD_TOOL.parametersJsonSchema as {
          properties: Record<string, unknown>;
        }
      ).properties['message'],
    },
    required: ['message'],
    additionalProperties: false,
  });
});

// #13841: an isolated member's result names its merge outcome beside its
// name, and team_delete counts it as running until its run settles, which
// for an isolated member follows the merge.
//
// 日本語
// #13841: 隔離されたメンバーの結果には名前と並んでマージ結果（merge outcome）が付く。team_delete は
// その実行が確定（settle）するまで実行中として数える。隔離メンバーの確定はマージの後に来る。
it('labels an isolated member with its merge outcome and waits for its settle', async () => {
  const turn = createTurn({ childWorkspaces: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [
    member('alice', 'call-alice', { isolation: 'worktree' }),
  ]);
  const childRunId = 'prompt:call-alice';
  await children.dispatchStarted(childRunId, {
    dispatchId: 'dispatch-1',
    runtime: { runtimeBindingId: 'binding-1', generation: '1' },
  });
  await children.attach(childRunId, 'session-child');
  expect(
    await execute(turn, [call('team_delete', {}, 'call-delete-early')]),
  ).toContain('still has running members: alice');
  const childWorkspaceId = 'a'.repeat(32);
  // 【補足】受領証（receipt）に worktree のマージ結果 conflicted（競合あり）を載せて確定させる。
  // 結果通知に <workspace>merge conflicted at ... が付き、確定後は team_delete が通ることを確認する。
  await children.settleCompleted(childRunId, {
    result: Buffer.from('all clean', 'utf8'),
    receipt: Buffer.from(
      JSON.stringify({
        childSessionId: 'session-child',
        turnId: 'turn-1',
        status: 'completed',
        completedAt: 1,
        workspace: {
          mode: 'worktree',
          childWorkspaceId,
          outcome: 'conflicted',
          code: 'conflicted',
          conflictPaths: ['src/a.ts'],
          resultRef: `refs/qwen/child-workspaces/${childWorkspaceId}/result`,
        },
      }),
      'utf8',
    ),
  });
  await children.accept(childRunId, {
    notification: { description: 'alice task' },
  });
  const input = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast((event) => event.kind === 'input.accepted')!;
  const text = JSON.parse(
    (
      await session.resources.read(
        assertManagedSessionDurableRef(input.payload['contentRef'], 'input'),
      )
    ).toString('utf8'),
  ).text as string;
  expect(text).toContain('<teammate>alice</teammate>');
  expect(text).toContain('<workspace>merge conflicted at');
  expect(text).toContain('all clean');
  expect(await execute(turn, [call('task_list', {}, 'call-list')])).toContain(
    'alice: completed',
  );
  expect(
    await execute(turn, [call('team_delete', {}, 'call-delete')]),
  ).toContain('Team \\"review\\" deleted.');
});

// #13822 continues a finished child as a new run; H4e-b2 lets the roster
// follow it, so a finished member of the active team is continued and
// stays the same member.
//
// 日本語
// #13822 は終了済みの子を新しい実行として継続させる。H4e-b2 では名簿もその継続を追いかけるので、
// アクティブなチームの終了済みメンバーは継続され、同じメンバーのままでいる。
// 【補足】流れ: 実行中の bob へは task_id でも名前でもメッセージがキューに積まれる →
// alice を完了させてから送ると継続実行（prompt:call-more）が作られ、その指示の先頭にメンバー用の
// 前置き（teamMemberPreamble）が付く → task_list では alice は継続側の task id で running と表示される。
it('messages a running member and continues a finished one as the same member', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await execute(turn, [member('bob', 'call-bob')]);
  const alice = children.taskIdOf('prompt:call-alice');
  const bob = children.taskIdOf('prompt:call-bob');
  expect(
    await execute(turn, [
      call(
        'send_message',
        { task_id: bob, message: 'also check the tests' },
        'call-note',
      ),
    ]),
  ).toContain('Message queued for delivery');
  // H4e-b2 decision 3: a name routes as its first run's task id does.
  // （H4e-b2 決定事項 3: 名前での宛先は、そのメンバーの最初の実行の task id と同じ経路で届く）
  expect(
    await execute(turn, [
      call('send_message', { to: 'Bob', message: 'hi' }, 'call-by-name'),
    ]),
  ).toContain(`Message queued for delivery to member \\"bob\\" (task ${bob}).`);
  await children.dispatchStarted('prompt:call-alice', {
    dispatchId: 'dispatch-1',
    runtime: { runtimeBindingId: 'binding-1', generation: '1' },
  });
  await children.attach('prompt:call-alice', 'session-alice');
  await children.settleCompleted('prompt:call-alice', {
    result: Buffer.from('all clean', 'utf8'),
    receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
  });
  // H4e-b2 decision 2: a finished member of the active team is continued,
  // and the continuation opens its instruction with the member preamble.
  //
  // 日本語
  // H4e-b2 決定事項 2: アクティブなチームの終了済みメンバーは継続され、継続側の指示は
  // メンバー用の前置き（preamble）から始まる。
  expect(
    await execute(turn, [
      call(
        'send_message',
        { task_id: alice, message: 'now fix them' },
        'call-more',
      ),
    ]),
  ).toContain('continued it as');
  const continued = children.record('prompt:call-more')!;
  expect(continued.predecessorChildRunId).toBe('prompt:call-alice');
  const envelope = JSON.parse(
    (await session.resources.read(continued.inputRef)).toString('utf8'),
  ) as { prompt: string };
  expect(envelope.prompt).toBe(
    `${teamMemberPreamble({ name: 'alice', teamName: 'review' })}now fix them`,
  );
  const listing = await execute(turn, [call('task_list', {}, 'call-list')]);
  // The member is its chain head: running, with the head's task id.
  // （メンバー＝継続チェーンの先頭: 状態は running、task id も先頭の実行のもの）
  expect(listing).toContain(
    `alice: running — ${children.taskIdOf('prompt:call-more')}\\nbob: running — ${bob}`,
  );
  // A plain child beside the team continues as before.
  // （チームと並ぶ通常の子（name なし）も従来どおり継続できる）
  await execute(turn, [
    call(
      'agent',
      { description: 'plain', prompt: 'look', run_in_background: true },
      'call-plain',
    ),
  ]);
  await children.dispatchStarted('prompt:call-plain', {
    dispatchId: 'dispatch-2',
    runtime: { runtimeBindingId: 'binding-1', generation: '1' },
  });
  await children.attach('prompt:call-plain', 'session-plain');
  await children.settleCompleted('prompt:call-plain', {
    result: Buffer.from('seen', 'utf8'),
    receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
  });
  expect(
    await execute(turn, [
      call(
        'send_message',
        {
          task_id: children.taskIdOf('prompt:call-plain'),
          message: 'look again',
        },
        'call-plain-more',
      ),
    ]),
  ).toContain('continued it as');
  expect(children.record('prompt:call-plain-more')).toBeDefined();
});

// Once its team is deleted, no new work routes through its roster, so a
// former member continues as a plain child.
// （チーム削除後は名簿経由で新しい仕事が回ることは無いので、元メンバーは通常の子として継続される）
it('continues a former member once its team is deleted', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await children.dispatchStarted('prompt:call-alice', {
    dispatchId: 'dispatch-1',
    runtime: { runtimeBindingId: 'binding-1', generation: '1' },
  });
  await children.attach('prompt:call-alice', 'session-alice');
  await children.settleCompleted('prompt:call-alice', {
    result: Buffer.from('all clean', 'utf8'),
    receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
  });
  expect(
    await execute(turn, [call('team_delete', {}, 'call-delete')]),
  ).toContain('deleted.');
  expect(
    await execute(turn, [
      call(
        'send_message',
        {
          task_id: children.taskIdOf('prompt:call-alice'),
          message: 'one more thing',
        },
        'call-more',
      ),
    ]),
  ).toContain('continued it as');
  expect(children.record('prompt:call-more')).toMatchObject({
    predecessorChildRunId: 'prompt:call-alice',
  });
});

// 【補足】ハーネス（Harness）がバッチ実行中に落ちたターンの回復を検証する。手順:
// 1. 入力を submitInput してターンを開始し、3 件のツール呼び出し（task_create / メンバー起動 /
//    task_list）を持つアシスタントメッセージをトランスクリプトに書く
// 2. 承認待ち（durable wait）をコミットし、resolveHostedAction で許可して解除する（＝ターンが確定）
// 3. task_create とメンバー起動（admit → join）だけを直接コミットし、回答は書かずに「落ちた」状態にする
// 4. settleInterruptedTurnRuntime で回復させ、トランスクリプトの tool_result を callId ごとに読む
// 期待: コミット済みの task_create は「チーム変更をコミット済み」、メンバーは「起動・参加済み」、
// 何もコミットしていない task_list は「実行されなかった」と、ジャーナルの証拠どおりに回答される。
// 「journal-only call」はランタイムに出ず、ジャーナル（セッションストア）への記録だけで完結する呼び出しのこと。
it('answers an interrupted turn by what each journal-only call committed', async () => {
  // An earlier turn opened the team.
  // （チームは以前のターンで作成済み）
  await teams.run('team_create', { team_name: 'review' }, 'earlier:call-team');
  const authority = session.authority;
  const harness = createManagedHarnessHandle(session);
  await authority.submitInput(
    {
      operation: 'submitInput',
      commandId: 'prompt',
      sessionKey,
      contentDigest: 'd'.repeat(64),
    },
    {
      inputId: 'prompt',
      turnId: 'prompt',
      source: 'hosted-harness',
      contentRef: await session.resources.publish(
        'managed-input',
        Buffer.from(JSON.stringify([{ type: 'text', text: 'staff the team' }])),
      ),
      admissionRef: await session.resources.publish(
        'managed-admission',
        Buffer.from('{}'),
      ),
      deadline: null,
      wakeReason: 'input',
    },
  );
  await harness.ensureRunnable();
  const messageId = randomUUID();
  const calls = [
    call(
      'task_create',
      { subject: 'audit', description: 'audit it' },
      'call-task',
    ),
    member('alice', 'call-alice'),
    call('task_list', {}, 'call-list'),
  ];
  await session.sink.write({
    uuid: messageId,
    parentUuid: null,
    sessionId: sessionKey.sessionId,
    timestamp: new Date().toISOString(),
    model: 'model',
    type: 'assistant',
    cwd: root,
    version: 'test',
    daemonPromptId: 'prompt',
    message: {
      role: 'model',
      parts: calls.map((each) => ({
        functionCall: { id: each.callId, name: each.name, args: each.args },
      })),
    },
  });
  // The batch was approved (which binds the Turn), then ran until the
  // Harness died: the task and the member committed, no answer did.
  //
  // 日本語
  // バッチは承認され（承認がターンを確定させる）、その後ハーネスが落ちるまで実行された:
  // タスクとメンバーはコミット済みだが、回答は 1 件もコミットされていない。
  const inputRef = await session.resources.publish(
    'managed-tool-input',
    Buffer.from('{}'),
  );
  const requestId = `tool_approval_${'a'.repeat(32)}`;
  await harness.commitDurableWait(
    {
      requestId,
      kind: 'permission',
      source: 'tool_call',
      optionsRef: await session.resources.publish(
        'managed-action-options',
        Buffer.from(
          JSON.stringify({
            v: 3,
            requestId,
            turnId: 'prompt',
            functionCallId: 'call-task',
            toolName: 'task_create',
            policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
            inputRevision: 1,
            createdAt: Date.now(),
            expiresAt: Date.now() + 60_000,
            options: HOSTED_APPROVAL_OPTIONS,
          }),
        ),
      ),
      inputRevision: '1',
      invocationRef: inputRef,
      attemptId: messageId,
      routeRef: inputRef,
    },
    { turnId: 'prompt', promptId: 'prompt' },
  );
  expect(
    await resolveHostedAction(session, new HostedApprovalWaiters(), requestId, {
      optionId: 'allow',
      inputRevision: authority.action(requestId)!.inputRevision,
      policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
    }),
  ).toMatchObject({ status: 200 });
  await harness.resolveDurableWait();
  await teams.run(
    'task_create',
    { subject: 'audit', description: 'audit it' },
    'prompt:call-task',
  );
  const admitted = teams.admitMember('alice');
  await children.admit({
    childRunId: 'prompt:call-alice',
    ownerScopeId: sessionKey.sessionId,
    rootSessionId: sessionKey.sessionId,
    completion: 'sent',
    description: 'alice task',
    prompt: 'review the change',
    definition: {
      definitionId: 'hosted-agent/hosted-workspace-shell/1',
      definitionRevision: 1,
      definitionDigest: authority.sessionHeader.definitionRef.digest,
    },
    workspaceMode: 'shared',
    workingDirectory: '.',
    executionCallId: 'prompt:call-alice',
  });
  await teams.join({ ...admitted, childRunId: 'prompt:call-alice' });
  await settleInterruptedTurnRuntime({
    session,
    sessionId: sessionKey.sessionId,
    cwd: root,
    promptId: 'prompt',
    brokerOptions: undefined,
    toolProfile: true,
    children,
    teams,
  });
  const answers = new Map(
    (await session.sink.project())
      .filter((entry) => entry.type === 'tool_result')
      .flatMap((entry) => entry.message?.parts ?? [])
      .map((part) => [
        part.functionResponse?.id,
        JSON.stringify(part.functionResponse?.response),
      ]),
  );
  expect(answers.get('call-task')).toContain(
    'committed its team change, in full or in part',
  );
  expect(answers.get('call-alice')).toContain('started in the background');
  expect(answers.get('call-alice')).toContain(
    'joined team \\"review\\" as \\"alice\\"',
  );
  expect(answers.get('call-list')).toContain('The tool call never ran');
});

// 【補足】フック連携: 実行されたチームツールには PostToolUse が発火する。2 回目の team_create は
// 既にチームがあるので拒否され、PreToolUse は発火しても PostToolUse / PostToolUseFailure は発火しない
// （拒否はツールの「実行結果」ではないため）。
it('fires PostToolUse for a team tool that ran, never for one it refused', async () => {
  const events: string[] = [];
  await execute(createTurn({ hookEvents: events }), [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  expect(events).toContain('PostToolUse');
  events.length = 0;
  await execute(createTurn({ hookEvents: events }), [
    call('team_create', { team_name: 'other' }, 'call-other'),
  ]);
  expect(events).toContain('PreToolUse');
  expect(events).not.toContain('PostToolUse');
  expect(events).not.toContain('PostToolUseFailure');
});

// ---------------------------------------------------------------------
// H4e-b2: the lead's mailbox over Session messages
// (docs/design/2026-10-11-managed-agent-team-mailbox.md).
//
// 日本語
// H4e-b2: セッションメッセージ（Session messages）の上に作ったリーダーのメールボックス（mailbox）。
// 【補足】ここから下は send_message のチーム宛て（名前指定 / "*" でのブロードキャスト）と、
// その再実行・中断回復を検証するテスト群。メッセージは session_message ドメインのレコードとして残る。

/** A child run that dispatched, attached and completed. （dispatch・attach・完了まで進んだ子実行を作る） */
async function finish(childRunId: string, result = 'done'): Promise<void> {
  await children.dispatchStarted(childRunId, {
    dispatchId: `dispatch-${childRunId}`,
    runtime: { runtimeBindingId: 'binding-1', generation: '1' },
  });
  await children.attach(childRunId, `session-${childRunId}`);
  await children.settleCompleted(childRunId, {
    result: Buffer.from(result, 'utf8'),
    receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
  });
}

// 【補足】指定ドメインのコミット済みレコード数。「二重送信していない」等の確認に使う。
function recordCount(domain: 'child_run' | 'session_message'): number {
  return session.authority.extensionRecordsInDomain(domain).length;
}

// 【補足】子実行の起動入力（inputRef が指す JSON エンベロープ）から prompt 文字列を取り出す。
async function launchPromptOf(childRunId: string): Promise<string> {
  const run = children.record(childRunId)!;
  return (
    JSON.parse(
      (await session.resources.read(run.inputRef)).toString('utf8'),
    ) as {
      prompt: string;
    }
  ).prompt;
}

// 【補足】チーム版 send_message の引数検証: to と task_id はちょうど一方、to は空白不可、
// summary のような未サポート引数は拒否。さらにブロードキャスト（to: "*"）は名簿を変える呼び出し
// （メンバー起動・team_create・team_delete）と同じバッチに入れられないことを、両方の順序で確認する。
it('admits the team form of send_message with exactly one recipient', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ message: 'hi' }, 'takes exactly one of to'],
    [
      { to: 'alice', task_id: 'task_x', message: 'hi' },
      'takes exactly one of to',
    ],
    [{ to: '  ', message: 'hi' }, '\\"to\\" must be a member name'],
    [
      { to: 'alice', summary: 'greeting', message: 'hi' },
      'unsupported argument \\"summary\\"',
    ],
  ];
  for (const [args, text] of cases)
    expect(
      await execute(turn, [call('send_message', args, `call-${text.length}`)]),
    ).toContain(text);
  // A broadcast reads the roster its batch leaves, so it never shares a
  // batch with a change to that roster.
  // （ブロードキャストはバッチ実行後の名簿を読むので、その名簿を変える呼び出しとはバッチを共有しない）
  expect(
    await execute(turn, [
      member('alice', 'call-alice'),
      call('send_message', { to: ' * ', message: 'hi all' }, 'call-all'),
    ]),
  ).toContain(
    'cannot share a batch with team_create, team_delete or a member launch',
  );
  // The launch is refused on its own side too, whatever the order.
  // （順序に関係なく、起動側でも拒否される）
  expect(
    await execute(turn, [
      call('send_message', { to: '*', message: 'hi all' }, 'call-all-2'),
      member('alice', 'call-alice-2'),
    ]),
  ).toContain(
    'Hosted team member cannot launch in the same batch as send_message to \\"*\\"',
  );
  expect(roster()).toEqual([]);
});

// 【補足】承認カード用に入力をエンコードする際、send_message の引数が宛先→本文の順になることを検証する。
it('encodes the input of a team send with its recipients first', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  // The encoded input is what an approval card and its 8 KiB preview show:
  // the recipient comes before a long message (H4e-b2 decision 3).
  //
  // 日本語
  // エンコードされた入力は、承認カードとその 8 KiB プレビューに表示される内容そのもの。
  // 長いメッセージで宛先が切れて見えなくならないよう、宛先を先に置く（H4e-b2 決定事項 3）。
  // 【補足】private メソッド encodeToolInput を型キャストでスパイし、渡されたキー順を検査している。
  const encode = vi.spyOn(
    turn as unknown as {
      encodeToolInput(payload: { toolName: string; input: unknown }): unknown;
    },
    'encodeToolInput',
  );
  await execute(turn, [
    call('send_message', { message: 'start', to: 'alice' }, 'call-hi'),
  ]);
  expect(
    encode.mock.calls
      .map(([payload]) => payload)
      .filter((payload) => payload.toolName === 'send_message')
      .map((payload) => Object.keys(payload.input as object)),
  ).toEqual([['to', 'message']]);
});

// 【補足】唯一のメンバーが起動失敗で終わっている状態でブロードキャストすると、誰にも届かないので
// 成功ではなく error として回答し、メンバーごとの不達理由を列挙することを確認する。
it('answers a broadcast that reached no member as an error', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await children.settleFailed('prompt:call-alice', {
    stopReason: 'creation_failed',
    reason: null,
    started: false,
  });
  const answer = await execute(turn, [
    call('send_message', { to: '*', message: 'hi all' }, 'call-all'),
  ]);
  expect(answer).toContain('"error":"The message reached no member:');
  expect(answer).toContain('- alice: not reached: Member \\"alice\\" ended');
});

// 【補足】名前による宛先解決: チームが無ければ拒否、同じバッチで先に起動したメンバーは送信時に
// 解決できる（大文字小文字は無視）、リーダー自身（'leader'）宛ては拒否、名簿に無い名前は
// 現メンバー一覧を添えて拒否する。
it('addresses a member by name and refuses the leader, a stranger and no team', async () => {
  const turn = createTurn({ messages: true });
  expect(
    await execute(turn, [
      call('send_message', { to: 'alice', message: 'hi' }, 'call-none'),
    ]),
  ).toContain('No open team');
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  // A member launched earlier in the batch is resolved when the send runs.
  // （同じバッチ内で先に起動したメンバーは、送信の実行時点で解決される）
  const answer = await execute(turn, [
    member('alice', 'call-alice'),
    call(
      'send_message',
      { to: 'Alice', message: 'start with docs' },
      'call-hi',
    ),
  ]);
  expect(answer).toContain(
    `Message queued for delivery to member \\"alice\\" (task ${children.taskIdOf('prompt:call-alice')})`,
  );
  expect(
    await execute(turn, [
      call('send_message', { to: 'leader', message: 'hi' }, 'call-self'),
    ]),
  ).toContain('You are the team leader');
  expect(
    await execute(turn, [
      call('send_message', { to: 'zed', message: 'hi' }, 'call-zed'),
    ]),
  ).toContain(
    '\\"zed\\" is not a member of team \\"review\\". Members: alice.',
  );
});

// 【補足】ブロードキャストの基本: alice（実行中）→ キューに積む、bob（完了済み）→ 継続実行を作る、
// carol（起動失敗）→ 届かない、という結果の混在を 1 回の送信でまとめて回答する。
// 受信者ごとの ID は broadcastRunId / broadcastMessageId で「ターン ID + callId + 位置（1 始まり）」から
// 決定的に作られるため、同じ callId でリプレイしても既存レコードを見つけ、レコード数が増えない。
it('broadcasts to every member with mixed outcomes and replays without sending twice', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await execute(turn, [member('bob', 'call-bob')]);
  await execute(turn, [member('carol', 'call-carol')]);
  await finish('prompt:call-bob');
  await children.settleFailed('prompt:call-carol', {
    stopReason: 'creation_failed',
    reason: null,
    started: false,
  });
  const answer = await execute(turn, [
    call('send_message', { to: '*', message: 'wrap up' }, 'call-all'),
  ]);
  expect(answer).toContain(
    'Message sent to 2 of 3 members of team \\"review\\"',
  );
  expect(answer).toContain(
    `- alice: queued for its running task ${children.taskIdOf('prompt:call-alice')}.`,
  );
  const bobRun = broadcastRunId('prompt', 'call-all', 2);
  expect(answer).toContain(
    `- bob: had completed; continued as task ${children.taskIdOf(bobRun)}`,
  );
  // A member's refusal names it and how to replace it (decision 3).
  // （届かなかったメンバーは名前と、代わりを用意する方法を示す。決定事項 3）
  expect(answer).toContain(
    '- carol: not reached: Member \\"carol\\" ended (failed: creation_failed) and cannot receive messages; for more work, launch a new member under a new name.',
  );
  // Each recipient has its own ids, in their own namespace.
  // （受信者ごとに専用の ID を持ち、それらは通常の呼び出しとは別の名前空間にある）
  const aliceMessage = session.authority.extensionRecord(
    'session_message',
    broadcastMessageId({
      senderSessionId: sessionKey.sessionId,
      turnId: 'prompt',
      callId: 'call-all',
      position: 1,
    }),
  );
  expect(aliceMessage).toBeDefined();
  const continued = children.record(bobRun)!;
  expect(continued.predecessorChildRunId).toBe('prompt:call-bob');
  expect(continued.run.executionCallId).toBe('prompt:call-all');
  expect(await launchPromptOf(bobRun)).toBe(
    `${teamMemberPreamble({ name: 'bob', teamName: 'review' })}wrap up`,
  );
  // The replay finds every recipient's committed send and adds nothing.
  // （リプレイは各受信者へのコミット済み送信を見つけるだけで、何も追加しない）
  const before = [recordCount('child_run'), recordCount('session_message')];
  expect(
    await execute(createTurn({ messages: true }), [
      call('send_message', { to: '*', message: 'wrap up' }, 'call-all'),
    ]),
  ).toContain('Message sent to 2 of 3 members');
  expect([recordCount('child_run'), recordCount('session_message')]).toEqual(
    before,
  );
});

// 【補足】ID 衝突の防止: モデル（プロバイダー）が付ける callId が、たまたまブロードキャスト用に
// 導出した ID と同じ文字列だったとしても、別の送信として扱われ、既存のブロードキャストを
// 「リプレイ済み」と誤認しないこと（session_message が 2 件増える）を確認する。
it('keeps broadcast ids apart from a plain call whose provider id equals them', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await execute(turn, [
    call('send_message', { to: '*', message: 'one' }, 'call-all'),
  ]);
  const derivedRun = broadcastRunId('prompt', 'call-all', 1);
  const derivedMessage = broadcastMessageId({
    senderSessionId: sessionKey.sessionId,
    turnId: 'prompt',
    callId: 'call-all',
    position: 1,
  });
  const alice = children.taskIdOf('prompt:call-alice');
  const before = recordCount('session_message');
  for (const callId of [derivedRun, derivedMessage])
    expect(
      await execute(turn, [
        call('send_message', { task_id: alice, message: 'one' }, callId),
      ]),
    ).toContain('Message queued for delivery');
  expect(recordCount('session_message')).toBe(before + 2);
});

// 【補足】メンバーの起動プロンプトは先頭に <team-member> 前置きが付き、その前置き込みで起動
// エンベロープのサイズ上限（byte_limit）に収まらなければならないことを検証する。
// 二分探索で「前置き無しならぎりぎり収まる最長のプロンプト長」を求め、それを name 付きで起動すると
// 前置き分だけはみ出して拒否され、子実行もコミットされないことを確認する。
it('opens a member launch with its preamble inside the envelope bound', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  expect(await launchPromptOf('prompt:call-alice')).toBe(
    `${teamMemberPreamble({ name: 'alice', teamName: 'review' })}review the change`,
  );
  // The longest prompt that fits alone is refused once the preamble is in.
  // （単独なら収まる最長のプロンプトも、前置きが加わると拒否される）
  const definition = {
    definitionId: 'hosted-agent/hosted-workspace-shell/1',
    definitionRevision: 1,
    definitionDigest: session.authority.sessionHeader.definitionRef.digest,
  };
  const fits = (length: number) => {
    try {
      encodeChildLaunchEnvelope({
        description: 'bob task',
        prompt: 'x'.repeat(length),
        definition,
      });
      return true;
    } catch {
      return false;
    }
  };
  let low = 0;
  let high = 64 * 1024;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  expect(
    await execute(turn, [
      call(
        'agent',
        { description: 'bob task', prompt: 'x'.repeat(low), name: 'bob' },
        'call-bob',
      ),
    ]),
  ).toContain('byte_limit');
  expect(children.record('prompt:call-bob')).toBeUndefined();
});

// 【補足】名前指定の送信（継続を作ったもの）を、チーム削除後にリプレイした場合の回答。
// 名前はもう名簿で引けないが、コミット済みの記録から通常の子として回答する（メンバーのラベル無し）。
it('answers a replayed send by name after its team was deleted', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await finish('prompt:call-alice');
  expect(
    await execute(turn, [
      call('send_message', { to: 'alice', message: 'more' }, 'call-more'),
    ]),
  ).toContain('Member \\"alice\\" had completed; continued it as task');
  await finish('prompt:call-more');
  await execute(turn, [call('team_delete', {}, 'call-delete')]);
  // The committed send answers, as a plain child's: a former member's
  // continuation carries no label (decision 6).
  // （コミット済みの送信は通常の子と同じ形で回答される: 元メンバーの継続にはラベルが付かない。決定事項 6）
  const replayed = await execute(createTurn({ messages: true }), [
    call('send_message', { to: 'alice', message: 'more' }, 'call-more'),
  ]);
  expect(replayed).toContain(
    `Child agent ${children.taskIdOf('prompt:call-alice')} had completed; continued it as ${children.taskIdOf('prompt:call-more')}`,
  );
  expect(replayed).not.toContain('labeled');
});

// 【補足】ブロードキャストのリプレイは、チームが削除された後でも、同名の新チームに置き換わった後でも、
// 「チームが変わる前に 1 人へ送った。それ以上は送っていない」と答え、新しい名簿（bob）には送らない。
// レコード数が変わらないこと＝二重送信も新規送信もしていないことを確認する。
it('replays a broadcast after its team was deleted or replaced without sending again', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await finish('prompt:call-alice');
  await execute(turn, [
    call('send_message', { to: '*', message: 'wrap up' }, 'call-all'),
  ]);
  await finish(broadcastRunId('prompt', 'call-all', 1));
  await execute(turn, [call('team_delete', {}, 'call-delete')]);
  const replay = () =>
    execute(createTurn({ messages: true }), [
      call('send_message', { to: '*', message: 'wrap up' }, 'call-all'),
    ]);
  const before = [recordCount('child_run'), recordCount('session_message')];
  expect(await replay()).toContain(
    'The message was sent to 1 member before its team changed; nothing more was sent.\\n- alice: had completed; continued as task',
  );
  // A new team under the same name, whose roster the broadcast never read.
  // （同じ名前の新しいチーム。その名簿をこのブロードキャストは一度も読んでいない）
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team-2'),
  ]);
  await execute(turn, [member('bob', 'call-bob')]);
  const withBob = [recordCount('child_run'), recordCount('session_message')];
  expect(await replay()).toContain(
    'The message was sent to 1 member before its team changed; nothing more was sent.',
  );
  expect([recordCount('child_run'), recordCount('session_message')]).toEqual(
    withBob,
  );
  expect(withBob[1]).toBe(before[1]);
});

// 【補足】「前の継続が開始しなかった」という注意書きは、そのブロードキャスト自身の継続より前に
// あった継続についてだけ出す。後から作られて失敗した継続（call-x）をリプレイ時の回答に混ぜない。
it('tells a replayed broadcast only of a continuation that came before its own', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await finish('prompt:call-alice');
  await execute(turn, [
    call('send_message', { to: '*', message: 'all' }, 'call-all'),
  ]);
  await finish(broadcastRunId('prompt', 'call-all', 1));
  await execute(turn, [
    call('send_message', { to: 'alice', message: 'later' }, 'call-x'),
  ]);
  await children.settleFailed('prompt:call-x', {
    stopReason: 'creation_failed',
    reason: null,
    started: false,
  });
  // The later continuation never started, but it followed this broadcast's.
  // （後の継続は開始しなかったが、それはこのブロードキャストの継続より後のもの）
  const replayed = await execute(createTurn({ messages: true }), [
    call('send_message', { to: '*', message: 'all' }, 'call-all'),
  ]);
  expect(replayed).toContain('Message sent to every member');
  expect(replayed).not.toContain('previous continuation');
});

// 【補足】task_update で owner（担当メンバー）を設定するには、そのメンバーに仕事を渡したことが
// 必要という規則の検証。同じターン内で send_message により仕事を渡したメンバーは、その継続が
// 完了した後でも owner に設定できる。別のターン（promptId: 'prompt-2'）では仕事を渡していないので、
// 「先に send_message で仕事を渡すか、既に作業済みなら completed にせよ」という条件付きの拒否になる。
it('records the owner a send of this Turn gave work, even once it completed', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await execute(turn, [
    call('task_create', { subject: 'fix', description: 'fix it' }, 'call-task'),
  ]);
  await finish('prompt:call-alice');
  // Two steps in one batch: the send continues alice, then the board
  // records her on the open task.
  // （1 バッチに 2 手順: 送信で alice を継続させ、続けてボードが未完了タスクに彼女を記録する）
  const answer = await execute(turn, [
    call('send_message', { to: 'alice', message: 'fix #1' }, 'call-give'),
    call(
      'task_update',
      { taskId: '1', status: 'in_progress', owner: 'alice' },
      'call-own',
    ),
  ]);
  expect(answer).toContain(
    'Task #1 updated (status: in_progress, owner: alice).',
  );
  expect(answer).not.toContain('send_message to \\"alice\\" first');
  // The continuation can complete before the owner update lands; the
  // same Turn still records the work it gave.
  // （owner の更新が届く前に継続が完了することもあるが、同じターンは自分が渡した仕事を覚えている）
  await finish('prompt:call-give');
  await execute(turn, [
    call(
      'task_update',
      { taskId: '1', status: 'pending', owner: '' },
      'call-park',
    ),
  ]);
  expect(
    await execute(turn, [
      call(
        'task_update',
        { taskId: '1', status: 'in_progress', owner: 'alice' },
        'call-own-again',
      ),
    ]),
  ).toContain('Task #1 updated (status: in_progress, owner: alice).');
  // A later Turn gave no work: the refusal is a condition, never a
  // claim about which task a past send carried.
  // （後のターンは仕事を渡していない: 拒否は条件の提示であって、過去の送信がどのタスクを運んだかの
  // 断定ではない）
  await execute(turn, [
    call(
      'task_update',
      { taskId: '1', status: 'pending', owner: '' },
      'call-park-2',
    ),
  ]);
  const later = await execute(
    createTurn({ messages: true, promptId: 'prompt-2' }),
    [
      call(
        'task_update',
        { taskId: '1', status: 'in_progress', owner: 'alice' },
        'call-later',
      ),
    ],
  );
  expect(later).toContain(
    'If it already did this task\'s work, from its launch prompt or a message you sent it, set status \\"completed\\" with this owner once its report is in. Otherwise give it the work with send_message to \\"alice\\" first',
  );
});

// 【補足】途中で中断されたブロードキャストの回復（answerCommittedTurnCalls）は、受信者ごとに
// ジャーナルの証拠を調べて回答する: alice には届いた（キュー済み）、bob には未送信（名前で送り直せ）、
// carol は終了済みで受け取れない。「届いた相手に再送するな」と明記して二重送信を防ぐ。
it('answers an interrupted broadcast recipient by recipient', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await execute(turn, [member('bob', 'call-bob')]);
  await execute(turn, [member('carol', 'call-carol')]);
  await children.settleFailed('prompt:call-carol', {
    stopReason: 'creation_failed',
    reason: null,
    started: false,
  });
  // The broadcast reached alice, then its Harness died before bob and
  // before the answer: the journal holds the call, alice's message, and
  // no tool result. Carol had ended, so no send would reach her.
  //
  // 日本語
  // ブロードキャストは alice に届いた後、bob に送る前かつ回答前にハーネスが落ちた:
  // ジャーナルには呼び出し・alice へのメッセージがあり、ツール結果は無い。
  // carol は既に終了していたので、どの送信も彼女には届かない。
  await session.sink.write({
    uuid: randomUUID(),
    parentUuid: null,
    sessionId: sessionKey.sessionId,
    timestamp: new Date().toISOString(),
    model: 'model',
    type: 'assistant',
    cwd: root,
    version: 'test',
    daemonPromptId: 'prompt',
    message: {
      role: 'model',
      // A hook rewrote the input that ran: recovery probes every position
      // whatever the journaled arguments say.
      // （フックが実行時の入力を書き換えていた想定: 記録された引数（to: 'alice'）が何であれ、
      // 回復処理はブロードキャストの全位置を調べる）
      parts: [
        {
          functionCall: {
            id: 'call-all',
            name: 'send_message',
            args: { to: 'alice', message: 'wrap up' },
          },
        },
      ],
    },
  });
  await children.sendToChild({
    taskId: children.taskIdOf('prompt:call-alice'),
    text: 'wrap up',
    messageId: broadcastMessageId({
      senderSessionId: sessionKey.sessionId,
      turnId: 'prompt',
      callId: 'call-all',
      position: 1,
    }),
    continuationRunId: broadcastRunId('prompt', 'call-all', 1),
    executionCallId: 'prompt:call-all',
    closing: false,
  });
  await answerCommittedTurnCalls({
    session,
    sessionId: sessionKey.sessionId,
    cwd: root,
    promptId: 'prompt',
    children,
    teams,
    messages: new HostedSessionMessageSession(
      { authority: session.authority, resources: session.resources },
      sessionKey,
      children,
      undefined,
    ),
  });
  const answer = JSON.stringify(
    (await session.sink.project())
      .filter((entry) => entry.type === 'tool_result')
      .flatMap((entry) => entry.message?.parts ?? [])
      .find((part) => part.functionResponse?.id === 'call-all')
      ?.functionResponse?.response,
  );
  expect(answer).toContain(
    'The broadcast was interrupted after it was sent to 1 member; do not send it again to the members it reached.',
  );
  expect(answer).toContain('- alice: queued for its running task');
  expect(answer).toContain(
    'It did not reach: bob. Send to those members by name if they still need it.',
  );
  expect(answer).toContain(
    'It did not reach carol, which has ended and cannot take it.',
  );
});

// 【補足】名前指定の送信が継続を作った直後にハーネスが落ち、その継続も開始せずに失敗した場合、
// 回復時の回答は「メッセージは届いていない、再送せよ」と明示する（失敗した子は通知を送らないため、
// 黙っているとメッセージが失われたことにモデルが気付けない）。
it('answers an interrupted send by name whose continuation never started', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await finish('prompt:call-alice');
  await session.sink.write({
    uuid: randomUUID(),
    parentUuid: null,
    sessionId: sessionKey.sessionId,
    timestamp: new Date().toISOString(),
    model: 'model',
    type: 'assistant',
    cwd: root,
    version: 'test',
    daemonPromptId: 'prompt',
    message: {
      role: 'model',
      parts: [
        {
          functionCall: {
            id: 'call-more',
            name: 'send_message',
            args: { to: 'alice', message: 'more' },
          },
        },
      ],
    },
  });
  // The send continued alice, then the Harness died before its answer, and
  // the continuation proved it never started: a failed child sends no
  // notification, so the recovered answer must say the message is lost.
  //
  // 日本語
  // 送信は alice を継続させ、その回答の前にハーネスが落ちた。継続は開始しなかったことが判明している:
  // 失敗した子は通知を送らないので、回復後の回答でメッセージが失われたことを伝えなければならない。
  await children.sendToChild({
    taskId: children.taskIdOf('prompt:call-alice'),
    text: 'more',
    messageId: 'msg_unused',
    continuationRunId: 'prompt:call-more',
    executionCallId: 'prompt:call-more',
    closing: false,
  });
  await children.settleFailed('prompt:call-more', {
    stopReason: 'creation_failed',
    reason: null,
    started: false,
  });
  await answerCommittedTurnCalls({
    session,
    sessionId: sessionKey.sessionId,
    cwd: root,
    promptId: 'prompt',
    children,
    teams,
    messages: new HostedSessionMessageSession(
      { authority: session.authority, resources: session.resources },
      sessionKey,
      children,
      undefined,
    ),
  });
  const answer = JSON.stringify(
    (await session.sink.project())
      .filter((entry) => entry.type === 'tool_result')
      .flatMap((entry) => entry.message?.parts ?? [])
      .find((part) => part.functionResponse?.id === 'call-more')
      ?.functionResponse?.response,
  );
  expect(answer).toContain(
    `Member \\"alice\\" had completed; continued it as task ${children.taskIdOf('prompt:call-more')}, which never started (creation_failed), so this message did not arrive. Send it again with send_message to \\"alice\\".`,
  );
});

// 【補足】開始しなかった継続の扱い:
// - 次の送信（名前指定でもブロードキャストでも）は新たに継続を作り、「前の継続は開始しなかった」と注意する
// - 開始しなかった継続の task id 宛てでもチェーン（＝メンバー alice）に届き、メンバーとして回答される
// - 最初の送信をリプレイすると、自分の継続が開始しなかったので「届いていない、再送せよ」と答える
it('names a continuation that never started and routes its task id from the member', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await finish('prompt:call-alice');
  await execute(turn, [
    call('send_message', { to: 'alice', message: 'first' }, 'call-1'),
  ]);
  await children.settleFailed('prompt:call-1', {
    stopReason: 'creation_failed',
    reason: null,
    started: false,
  });
  // The next send continues the member again and says the previous
  // continuation never started.
  // （次の送信はメンバーを再び継続させ、前の継続が開始しなかったことを伝える）
  expect(
    await execute(turn, [
      call('send_message', { to: 'alice', message: 'again' }, 'call-2'),
    ]),
  ).toContain(
    'Its previous continuation never started (creation_failed), so the work it carried did not arrive; send that work again unless this message carries it.',
  );
  await children.settleFailed('prompt:call-2', {
    stopReason: 'creation_failed',
    reason: null,
    started: false,
  });
  expect(
    await execute(turn, [
      call('send_message', { to: '*', message: 'all' }, 'call-all'),
    ]),
  ).toContain('Its previous continuation never started (creation_failed)');
  await children.settleFailed(broadcastRunId('prompt', 'call-all', 1), {
    stopReason: 'creation_failed',
    reason: null,
    started: false,
  });
  // The never-started continuation's own task id still reaches the chain,
  // and a member addressed by task id is answered as one.
  // （開始しなかった継続自身の task id でもチェーンに届き、task id で指定したメンバーもメンバーとして回答される）
  const byId = await execute(turn, [
    call(
      'send_message',
      { task_id: children.taskIdOf('prompt:call-1'), message: 'by id' },
      'call-3',
    ),
  ]);
  expect(byId).toContain(
    'Member \\"alice\\" had completed; continued it as task',
  );
  expect(byId).toContain('Its result arrives labeled \\"alice\\".');
  expect(byId).toContain(
    'Its previous continuation never started (creation_failed)',
  );
  expect(children.record('prompt:call-3')?.predecessorChildRunId).toBe(
    'prompt:call-alice',
  );
  // A replay of the first send finds that its own continuation never
  // started, so it says the message did not arrive.
  // （最初の送信をリプレイすると、自分の継続が開始しなかったと分かるので「届いていない」と答える）
  expect(
    await execute(createTurn({ messages: true }), [
      call('send_message', { to: 'alice', message: 'first' }, 'call-1'),
    ]),
  ).toContain(
    `continued it as task ${children.taskIdOf('prompt:call-1')}, which never started (creation_failed), so this message did not arrive. Send it again with send_message to \\"alice\\".`,
  );
});

// 【補足】開始前の継続にキューされたメッセージも、継続が開始しなければ失われる。次の送信の回答では
// 失われた件数（1 message）も伝える。また、ユーザーが開始前に取り消した（stop_requested）継続は
// 失敗とは区別し、「まだ必要なら」再送するよう案内する。
it('counts the messages a never-started continuation lost, and tells a cancelled one apart', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await finish('prompt:call-alice');
  await execute(turn, [
    call('send_message', { to: 'alice', message: 'one' }, 'call-1'),
  ]);
  // The continuation has not started yet, so the next send is a message
  // queued for it.
  // （継続はまだ開始していないので、次の送信はその継続宛てにキューされるメッセージになる）
  expect(
    await execute(turn, [
      call('send_message', { to: 'alice', message: 'two' }, 'call-2'),
    ]),
  ).toContain(
    `Message queued for delivery to member \\"alice\\" (task ${children.taskIdOf('prompt:call-1')}).`,
  );
  await children.settleFailed('prompt:call-1', {
    stopReason: 'creation_failed',
    reason: null,
    started: false,
  });
  expect(
    await execute(turn, [
      call('send_message', { to: 'alice', message: 'three' }, 'call-3'),
    ]),
  ).toContain(
    'Its previous continuation never started (creation_failed), so the work it carried did not arrive, nor did 1 message sent to it; send that work again unless this message carries it. 1 message sent to it also did not arrive; resend it only if its own send_message answer has not already asked you to resend it.',
  );
  // A replay of the queued message says it never arrived.
  // （キューされたメッセージをリプレイすると、届かなかったと答える）
  expect(
    await execute(createTurn({ messages: true }), [
      call('send_message', { to: 'alice', message: 'two' }, 'call-2'),
    ]),
  ).toContain(
    `Message was queued for member \\"alice\\" as task ${children.taskIdOf('prompt:call-1')}, which never started (creation_failed), so this message did not arrive. Send it again with send_message to \\"alice\\".`,
  );
  // A continuation a user cancelled before it started is resent only if
  // its work is still wanted.
  // （開始前にユーザーが取り消した継続は、その仕事がまだ必要な場合にだけ再送させる）
  await children.requestStop('prompt:call-3');
  await children.settleCancelled('prompt:call-3', { started: false });
  expect(
    await execute(turn, [
      call('send_message', { to: 'alice', message: 'four' }, 'call-4'),
    ]),
  ).toContain(
    'Its previous continuation was cancelled before it started (stop_requested), so the work it carried did not arrive; send that work again only if it is still wanted and this message does not carry it.',
  );
});

// 【補足】停止要求（requestStop）中のメンバーへの送信は拒否される。停止要求後に完了したメンバーも
// 継続させず、「新しい名前で新メンバーを起動せよ」と案内する（継続の child_run は作られない）。
// ユーザーが止めたメンバーをメッセージで勝手に復活させないため。
it('refuses a send by name to a stopping member and one stopped on request', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await children.requestStop('prompt:call-alice');
  expect(
    await execute(turn, [
      call('send_message', { to: 'alice', message: 'hi' }, 'call-1'),
    ]),
  ).toContain(
    'The message to member \\"alice\\" was refused: Member \\"alice\\" is being stopped and cannot receive messages.',
  );
  await finish('prompt:call-alice');
  expect(
    await execute(turn, [
      call('send_message', { to: 'alice', message: 'hi' }, 'call-2'),
    ]),
  ).toContain(
    'Member \\"alice\\" completed after a stop was requested and cannot receive messages; for more work, launch a new member under a new name.',
  );
  expect(children.record('prompt:call-2')).toBeUndefined();
});

// 【補足】10 人の完了済みメンバーへブロードキャストすると、各人を継続させようとするが、同時に
// アクティブにできる子実行の上限（count_limit）により 4 人目まで継続され、5 人目（erin）以降は
// 不達として理由付きで回答される。また child_run ドメインの走査（extensionRecordsInDomain）が
// 受信者 1 人につき 1 回＝計 10 回に収まる（人数の 2 乗に膨らまない）ことをスパイで確認する。
it('indexes each of ten broadcast recipients once and reports the active cap', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  const names = [
    'alice',
    'bob',
    'carol',
    'dave',
    'erin',
    'frank',
    'grace',
    'heidi',
    'ivan',
    'judy',
  ];
  for (const name of names) {
    await execute(turn, [member(name, `call-${name}`)]);
    await finish(`prompt:call-${name}`);
  }
  const scans = vi.spyOn(session.authority, 'extensionRecordsInDomain');
  const answer = await execute(turn, [
    call('send_message', { to: '*', message: 'status?' }, 'call-all'),
  ]);
  expect(answer).toContain('Message sent to 4 of 10 members');
  expect(answer).toContain(
    '- erin: not reached: Hosted child agent refused to continue member \\"erin\\" (task',
  );
  expect(answer).toContain('(count_limit)');
  expect(
    scans.mock.calls.filter(([domain]) => domain === 'child_run'),
  ).toHaveLength(10);
});

// 【補足】hostedTeamMessageInput 単体のテスト: 引数オブジェクトのキー順を「宛先（to / task_id）→
// message」に並べ替える。JS のオブジェクトは挿入順でキーを保持するので、表示順をここで制御できる。
it('puts the recipients of a team send first in its input', () => {
  expect(
    Object.keys(
      hostedTeamMessageInput({ message: 'x'.repeat(10_000), to: '*' }),
    ),
  ).toEqual(['to', 'message']);
  expect(
    Object.keys(hostedTeamMessageInput({ message: 'x', task_id: 'task_1' })),
  ).toEqual(['task_id', 'message']);
});

// 【補足】再起動後のフック結果再開（resumeHookResults）でも、コミット済みのブロードキャストは
// 「ディスパッチ済み」とみなされ PostToolUse が発火することを確認する。新しいターンオブジェクトは
// メモリ上の記録を持たないので、判断の根拠はコミット済みの受信者レコードだけになる。
it('counts a committed broadcast as dispatched after a restart', async () => {
  const setup = createTurn({ messages: true });
  await execute(setup, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(setup, [member('alice', 'call-alice')]);
  const events: string[] = [];
  const broadcast = call(
    'send_message',
    { to: '*', message: 'hi' },
    'call-all',
  );
  const responses = await createTurn({
    messages: true,
    hookEvents: events,
  }).execute(
    [broadcast],
    [
      {
        functionCall: {
          id: 'call-all',
          name: 'send_message',
          args: broadcast.args,
        },
      },
    ],
    'model',
    new AbortController().signal,
  );
  expect(events).toContain('PostToolUse');
  events.length = 0;
  // A new turn object has no in-memory dispatch record: the committed
  // recipients are the evidence.
  // （新しいターンオブジェクトはメモリ上のディスパッチ記録を持たない: コミット済みの受信者が証拠になる）
  await createTurn({ messages: true, hookEvents: events }).resumeHookResults(
    responses.filter((part) => part.functionResponse?.id === 'call-all'),
    'model',
    new AbortController().signal,
  );
  expect(events).toContain('PostToolUse');
});

/** A call the journal holds with no answer, as a dead Harness left it. （落ちたハーネスが残したような、回答の無い呼び出しをジャーナルに書く） */
async function journalCall(
  callId: string,
  args: Record<string, unknown>,
): Promise<void> {
  await session.sink.write({
    uuid: randomUUID(),
    parentUuid: null,
    sessionId: sessionKey.sessionId,
    timestamp: new Date().toISOString(),
    model: 'model',
    type: 'assistant',
    cwd: root,
    version: 'test',
    daemonPromptId: 'prompt',
    message: {
      role: 'model',
      parts: [{ functionCall: { id: callId, name: 'send_message', args } }],
    },
  });
}

/** The answer recovery gives a journal-only call of the turn "prompt". （ターン "prompt" のジャーナルのみの呼び出しに、回復処理が与える回答を返す） */
// 【補足】hosted-runtime-recovery.ts の answerCommittedTurnCalls を実行し、トランスクリプトに
// 書かれた tool_result から指定 callId の応答を取り出して JSON 文字列で返す。
async function recoveredAnswer(callId: string): Promise<string> {
  await answerCommittedTurnCalls({
    session,
    sessionId: sessionKey.sessionId,
    cwd: root,
    promptId: 'prompt',
    children,
    teams,
    messages: new HostedSessionMessageSession(
      { authority: session.authority, resources: session.resources },
      sessionKey,
      children,
      undefined,
    ),
  });
  return JSON.stringify(
    (await session.sink.project())
      .filter((entry) => entry.type === 'tool_result')
      .flatMap((entry) => entry.message?.parts ?? [])
      .find((part) => part.functionResponse?.id === callId)?.functionResponse
      ?.response,
  );
}

// 【補足】子実行を「開始しないまま失敗（creation_failed, started: false）」で確定させるヘルパー。
const neverStarted = (childRunId: string) =>
  children.settleFailed(childRunId, {
    stopReason: 'creation_failed',
    reason: null,
    started: false,
  });

// 【補足】ウェイクターン（wake turn: 子の結果通知などで自動的に起きたターン）でも、owner 規則が
// 正しく働くことの検証。ウェイクターンの promptId は長い文字列だが、呼び出しキー（hostedCallKey）は
// それをダイジェストに縮める。owner 規則も同じキーで判定するので、そこで食い違わないことを確認する。
// 最後に、仕事が終わったメンバーのタスクを別ターンで in_progress に戻そうとすると拒否される。
it('records the owner a send of a wake turn gave work', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await execute(turn, [
    call('task_create', { subject: 'fix', description: 'fix it' }, 'call-task'),
  ]);
  await finish('prompt:call-alice');
  // The lead reads a result in a wake turn, whose call keys collapse its
  // prompt id to a digest; the owner rule reads the same keys.
  // （リーダーはウェイクターンで結果を読む。その呼び出しキーは prompt id をダイジェストに縮めたもので、
  // owner 規則も同じキーを読む）
  const wakePrompt = 'msg_result:message:accept:notify';
  const wake = createTurn({ messages: true, promptId: wakePrompt });
  expect(
    await execute(wake, [
      call('send_message', { to: 'alice', message: 'fix #1' }, 'call-give'),
      call(
        'task_update',
        { taskId: '1', status: 'in_progress', owner: 'alice' },
        'call-own',
      ),
    ]),
  ).toContain('Task #1 updated (status: in_progress, owner: alice).');
  const continued = hostedCallKey(wakePrompt, 'call-give');
  expect(children.record(continued)?.predecessorChildRunId).toBe(
    'prompt:call-alice',
  );
  await finish(continued);
  expect(
    await execute(wake, [
      call('task_update', { taskId: '1', status: 'pending' }, 'call-park'),
    ]),
  ).toContain('Task #1 updated (status: pending, owner: alice).');
  expect(
    await execute(createTurn({ messages: true, promptId: 'prompt-2' }), [
      call('task_update', { taskId: '1', status: 'in_progress' }, 'call-back'),
    ]),
  ).toContain('cannot keep task #1 open: it has finished');
});

// 【補足】ブロードキャストの各受信者の行き先（alice はキュー先の継続、bob は新しい継続）が
// どちらも開始しないまま失敗した場合、リプレイ時の回答は「送ったが 2 人とも届いていない」と
// 受信者ごとに理由を示し、名前指定での再送を案内する。リプレイなのでレコードは増えない。
it('replays a broadcast whose recipients never started as not reached', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await execute(turn, [member('bob', 'call-bob')]);
  await finish('prompt:call-alice');
  await finish('prompt:call-bob');
  // alice waits in a continuation, so the broadcast queues a message for
  // it; bob is continued. Neither run ever starts.
  // （alice は継続の開始待ちなので、ブロードキャストはその継続宛てにメッセージをキューする。
  // bob は継続される。どちらの実行も結局開始しない）
  await execute(turn, [
    call('send_message', { to: 'alice', message: 'first' }, 'call-a'),
  ]);
  expect(
    await execute(turn, [
      call('send_message', { to: '*', message: 'all' }, 'call-all'),
    ]),
  ).toContain('Message sent to every member');
  const bobRun = broadcastRunId('prompt', 'call-all', 2);
  await neverStarted('prompt:call-a');
  await neverStarted(bobRun);
  const before = [recordCount('child_run'), recordCount('session_message')];
  const replayed = await execute(createTurn({ messages: true }), [
    call('send_message', { to: '*', message: 'all' }, 'call-all'),
  ]);
  expect(replayed).toContain(
    'Message sent to 2 of 2 members of team \\"review\\", but it did not arrive at 2 of them. Send it by name only to a member whose line says it did not get it, that can still take messages, and still needs it.',
  );
  expect(replayed).toContain(
    `- alice: queued for task ${children.taskIdOf('prompt:call-a')}, which never started (creation_failed), so the message did not arrive.`,
  );
  expect(replayed).toContain(
    `- bob: had completed; continued as task ${children.taskIdOf(bobRun)}, which never started (creation_failed), so the message did not arrive.`,
  );
  expect([recordCount('child_run'), recordCount('session_message')]).toEqual(
    before,
  );
});

// 【補足】中断回復版: alice への送信（継続作成）はコミット済みだが、その継続が開始しなかった。
// 回答では alice も「届かなかった」側に数え、「再送するな」という文言は出さない（実際には誰にも
// 届いていないため）。bob は未送信なので同じく届かなかった側に入る。
it('recovers an interrupted broadcast whose recipient never started as not reached', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await execute(turn, [member('bob', 'call-bob')]);
  await finish('prompt:call-alice');
  await journalCall('call-all', { to: '*', message: 'wrap up' });
  await children.sendToChild({
    taskId: children.taskIdOf('prompt:call-alice'),
    text: 'wrap up',
    messageId: broadcastMessageId({
      senderSessionId: sessionKey.sessionId,
      turnId: 'prompt',
      callId: 'call-all',
      position: 1,
    }),
    continuationRunId: broadcastRunId('prompt', 'call-all', 1),
    executionCallId: 'prompt:call-all',
    closing: false,
  });
  await neverStarted(broadcastRunId('prompt', 'call-all', 1));
  const answer = await recoveredAnswer('call-all');
  expect(answer).toContain(
    'The broadcast was interrupted after it was sent to 1 member.\\n- alice: had completed; continued as task',
  );
  expect(answer).not.toContain('do not send it again');
  expect(answer).toContain(
    'It did not reach: alice, bob. Send to those members by name if they still need it.',
  );
});

// 【補足】中断後にチームが削除・再作成された場合、回復時の回答は新しい名簿のメンバー（carol）を
// 「届かなかった相手」として挙げない。元々誰宛てだったかはもう分からない、とだけ伝える。
it('recovers an interrupted broadcast after its team changed without naming the new roster', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await finish('prompt:call-alice');
  await children.sendToChild({
    taskId: children.taskIdOf('prompt:call-alice'),
    text: 'wrap up',
    messageId: broadcastMessageId({
      senderSessionId: sessionKey.sessionId,
      turnId: 'prompt',
      callId: 'call-all',
      position: 1,
    }),
    continuationRunId: broadcastRunId('prompt', 'call-all', 1),
    executionCallId: 'prompt:call-all',
    closing: false,
  });
  await finish(broadcastRunId('prompt', 'call-all', 1));
  await execute(turn, [call('team_delete', {}, 'call-delete')]);
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team-2'),
  ]);
  await execute(turn, [member('carol', 'call-carol')]);
  await journalCall('call-all', { to: '*', message: 'wrap up' });
  const answer = await recoveredAnswer('call-all');
  expect(answer).toContain(
    'The broadcast was interrupted after it was sent to 1 member; do not send it again to the members it reached. Its team has changed since, so nothing tells who else it was meant for.',
  );
  expect(answer).not.toContain('carol');
});

// 【補足】実行中メンバーへの名前指定送信が中断された場合、回復時の回答も通常時と同じく
// メンバー名と task id を含む「キューに積んだ」文言になる。
it('recovers an interrupted send by name to a running member with its name', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await journalCall('call-hi', { to: 'alice', message: 'hi' });
  await children.sendToChild({
    taskId: children.taskIdOf('prompt:call-alice'),
    text: 'hi',
    messageId: sessionMessageId({
      senderSessionId: sessionKey.sessionId,
      turnId: 'prompt',
      callId: 'call-hi',
    }),
    continuationRunId: 'prompt:call-hi',
    executionCallId: 'prompt:call-hi',
    closing: false,
  });
  expect(await recoveredAnswer('call-hi')).toContain(
    `Message queued for delivery to member \\"alice\\" (task ${children.taskIdOf('prompt:call-alice')}).`,
  );
});

// 【補足】ブロードキャスト中のキャンセル: sendToChild をスパイで包み、1 人目へ送った直後に
// AbortController.abort() を呼ぶ。以降の受信者（bob, carol）には送らず「ターンがキャンセルされた」と
// 回答し、session_message は 1 件だけになることを確認する。
// 【補足】AbortController / AbortSignal は Node.js 標準の中断通知の仕組み（Java の割り込みに近い）。
it('sends a broadcast to no further member once its turn is cancelled', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  for (const name of ['alice', 'bob', 'carol'])
    await execute(turn, [member(name, `call-${name}`)]);
  const controller = new AbortController();
  const sendToChild = children.sendToChild.bind(children);
  const spy = vi
    .spyOn(children, 'sendToChild')
    .mockImplementation(async (params) => {
      const route = await sendToChild(params);
      controller.abort();
      return route;
    });
  const calls = [
    call('send_message', { to: '*', message: 'stop soon' }, 'call-all'),
  ];
  const answer = JSON.stringify(
    await createTurn({ messages: true }).execute(
      calls,
      calls.map((each) => ({
        functionCall: { id: each.callId, name: each.name, args: each.args },
      })),
      'model',
      controller.signal,
    ),
  );
  spy.mockRestore();
  expect(answer).toContain(
    'Message sent to 1 of 3 members of team \\"review\\"; the turn was cancelled before the rest.',
  );
  expect(answer).toContain('- bob: not sent: the turn was cancelled.');
  expect(answer).toContain('- carol: not sent: the turn was cancelled.');
  expect(recordCount('session_message')).toBe(1);
});

// 【補足】既に中断（abort）済みのシグナルでブロードキャストを再実行しても、コミット済みの位置
// （alice）はリプレイとして正しく回答し、未送信の位置だけを「キャンセルされた」と答える。
// private メソッド acceptTeamMessage を型キャストで直接呼び、child_run の走査が 1 回だけ
// （コミット済みの位置の分のみ）であることも確認する。
it('replays committed broadcast positions before honoring an aborted signal', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  for (const name of ['alice', 'bob', 'carol'])
    await execute(turn, [member(name, `call-${name}`)]);
  const broadcast = call(
    'send_message',
    { to: '*', message: 'stop soon' },
    'call-all',
  );
  await children.sendToChild({
    taskId: children.taskIdOf('prompt:call-alice'),
    text: 'stop soon',
    messageId: broadcastMessageId({
      senderSessionId: sessionKey.sessionId,
      turnId: 'prompt',
      callId: 'call-all',
      position: 1,
    }),
    continuationRunId: broadcastRunId('prompt', 'call-all', 1),
    executionCallId: 'prompt:call-all',
    closing: false,
  });
  const controller = new AbortController();
  controller.abort();
  const scans = vi.spyOn(session.authority, 'extensionRecordsInDomain');
  let text = '';
  await (
    turn as unknown as {
      acceptTeamMessage(
        request: { call: ToolCallRequestInfo },
        to: string,
        message: string,
        answer: (value: string, failed: boolean) => Promise<Part[]>,
        signal: AbortSignal,
      ): Promise<Part[]>;
    }
  ).acceptTeamMessage(
    { call: broadcast },
    '*',
    'stop soon',
    async (value) => {
      text = value;
      return [];
    },
    controller.signal,
  );
  expect(text).toContain('- alice: queued for its running task');
  expect(text).toContain('- bob: not sent: the turn was cancelled.');
  expect(text).toContain('- carol: not sent: the turn was cancelled.');
  expect(
    scans.mock.calls.filter(([domain]) => domain === 'child_run'),
  ).toHaveLength(1);
});

// 【補足】開始前に取り消された継続（call-2）を作った送信をリプレイすると、「まだ必要なら再送せよ」に
// 加えて、その前の継続（call-1）も開始しなかった旨を伝え、再送時に前の仕事も含めるよう案内する。
it('answers a replayed send whose continuation was cancelled before it started', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await finish('prompt:call-alice');
  await execute(turn, [
    call('send_message', { to: 'alice', message: 'first' }, 'call-1'),
  ]);
  await neverStarted('prompt:call-1');
  await execute(turn, [
    call('send_message', { to: 'alice', message: 'second' }, 'call-2'),
  ]);
  await children.requestStop('prompt:call-2');
  await children.settleCancelled('prompt:call-2', { started: false });
  // Neither arrived: the resend asked for carries the earlier work too.
  // （どちらも届いていない: 求める再送には、それ以前の仕事も含める）
  expect(
    await execute(createTurn({ messages: true }), [
      call('send_message', { to: 'alice', message: 'second' }, 'call-2'),
    ]),
  ).toContain(
    `continued it as task ${children.taskIdOf('prompt:call-2')}, which was cancelled before it started (stop_requested), so this message did not arrive. If it is still wanted, send it again with send_message to \\"alice\\". Its previous continuation never started (creation_failed), so the work it carried did not arrive; send that work again unless your resend of this message carries it.`,
  );
});

// 【補足】「前の継続が開始しなかった」という注意は、その直後に作られた継続（call-2）の回答に 1 度だけ
// 付く。call-2 の実行中にキューされた次のメッセージ（call-3）には付かない（重複して再送させないため）。
it('notes a never-started continuation only on the continuation after it', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await finish('prompt:call-alice');
  await execute(turn, [
    call('send_message', { to: 'alice', message: 'one' }, 'call-1'),
  ]);
  await neverStarted('prompt:call-1');
  expect(
    await execute(turn, [
      call('send_message', { to: 'alice', message: 'two' }, 'call-2'),
    ]),
  ).toContain('Its previous continuation never started');
  // A message to that newer continuation follows no never-started run.
  // （新しい継続宛てのメッセージは、開始しなかった実行の後ろには続かない）
  const queued = await execute(turn, [
    call('send_message', { to: 'alice', message: 'three' }, 'call-3'),
  ]);
  expect(queued).toContain(
    `Message queued for delivery to member \\"alice\\" (task ${children.taskIdOf('prompt:call-2')}).`,
  );
  expect(queued).not.toContain('previous continuation');
});

// 【補足】起動直後（未開始）のメンバーへキューしたメッセージは、そのメンバー自身が開始せずに
// 失敗するとリプレイ時に「届いていない、メンバーは終了済みなので新しい名前で起動せよ」と答える。
it('answers a replayed message to a member that never started as ended', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await execute(turn, [
    call('send_message', { to: 'alice', message: 'hi' }, 'call-hi'),
  ]);
  await neverStarted('prompt:call-alice');
  expect(
    await execute(createTurn({ messages: true }), [
      call('send_message', { to: 'alice', message: 'hi' }, 'call-hi'),
    ]),
  ).toContain(
    `Message was queued for member \\"alice\\" as task ${children.taskIdOf('prompt:call-alice')}, which never started (creation_failed), so this message did not arrive. Member \\"alice\\" has ended; for more work, launch a new member under a new name.`,
  );
});

// 【補足】上のテストのブロードキャスト版: 受信者の行でメンバーが終了済みでメッセージを受け取れないことを示し、
// 全体の文言として「届いていない・まだ受け取れる・まだ必要なメンバーにだけ名前で送れ」と案内する。
it('marks a never-started launch as ended in a replayed broadcast', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await execute(turn, [
    call('send_message', { to: '*', message: 'hi' }, 'call-all'),
  ]);
  await neverStarted('prompt:call-alice');
  const replayed = await execute(createTurn({ messages: true }), [
    call('send_message', { to: '*', message: 'hi' }, 'call-all'),
  ]);
  expect(replayed).toContain(
    'which never started (creation_failed), so the message did not arrive. Member \\"alice\\" has ended and takes no messages.',
  );
  expect(replayed).toContain(
    'Send it by name only to a member whose line says it did not get it, that can still take messages, and still needs it.',
  );
});

/** A member that took a message and then was stopped, as H4f does it. （メッセージを受け取った後に停止されたメンバーを、H4f と同じ手順で作る） */
// 【補足】dispatchStarted → attach → requestStop → settleCancelled（started: true）の順で遷移させる。
async function stopAttached(childRunId: string): Promise<void> {
  await children.dispatchStarted(childRunId, {
    dispatchId: `dispatch-${childRunId}`,
    runtime: { runtimeBindingId: 'binding-1', generation: '1' },
  });
  await children.attach(childRunId, `session-${childRunId}`);
  await children.requestStop(childRunId);
  await children.settleCancelled(childRunId, {
    started: true,
    childSessionId: `session-${childRunId}`,
  });
}

// 【補足】メッセージ配送の中継役（relay）として HostedSessionMessageSession を作る。テストでは
// handover（子セッションへの引き渡し）と settle（配送結果の確定: cancelled / rejected / unknown 等）を
// 直接呼んで、配送の途中経過・失敗を再現するのに使う。
const relay = () =>
  new HostedSessionMessageSession(
    { authority: session.authority, resources: session.resources },
    sessionKey,
    children,
    undefined,
  );

// 【補足】中断回復で、実行中メンバーへキューしたメッセージの配送が cancelled（引き渡し前に取り消し）
// または rejected（引き渡し後に拒否）で終わった場合、そのメンバーは「届かなかった・終了済み」として
// 回答し、「再送するな」とは言わない。for ループで it を 2 つ生成している（it.each と同等）。
for (const outcome of ['cancelled', 'rejected'] as const)
  it(`recovers a broadcast whose message to a started member was ${outcome} as not reached`, async () => {
    const turn = createTurn({ messages: true });
    await execute(turn, [
      call('team_create', { team_name: 'review' }, 'call-team'),
    ]);
    await execute(turn, [member('alice', 'call-alice')]);
    await execute(turn, [member('bob', 'call-bob')]);
    await journalCall('call-all', { to: '*', message: 'wrap up' });
    // The broadcast queued its message for running alice, then the Harness
    // died before bob and before the answer.
    // （ブロードキャストは実行中の alice にメッセージをキューした後、bob に送る前かつ回答前にハーネスが落ちた）
    const messageId = broadcastMessageId({
      senderSessionId: sessionKey.sessionId,
      turnId: 'prompt',
      callId: 'call-all',
      position: 1,
    });
    await children.sendToChild({
      taskId: children.taskIdOf('prompt:call-alice'),
      text: 'wrap up',
      messageId,
      continuationRunId: broadcastRunId('prompt', 'call-all', 1),
      executionCallId: 'prompt:call-all',
      closing: false,
    });
    // alice was stopped before the message was read, so the relay ended
    // its delivery with no receipt.
    // （alice はメッセージを読む前に停止されたので、リレーは受領なしで配送を終えた）
    if (outcome === 'rejected') {
      await children.dispatchStarted('prompt:call-alice', {
        dispatchId: 'dispatch-prompt:call-alice',
        runtime: { runtimeBindingId: 'binding-1', generation: '1' },
      });
      await children.attach('prompt:call-alice', 'session-prompt:call-alice');
      await relay().handover(messageId, 'session-prompt:call-alice');
      await relay().settle(messageId, 'rejected');
      await children.requestStop('prompt:call-alice');
      await children.settleCancelled('prompt:call-alice', {
        started: true,
        childSessionId: 'session-prompt:call-alice',
      });
    } else {
      await relay().settle(messageId, 'cancelled');
      await stopAttached('prompt:call-alice');
    }
    const answer = await recoveredAnswer('call-all');
    expect(answer).toContain(
      `The broadcast was interrupted after it was sent to 1 member.\\n- alice: queued for task ${children.taskIdOf('prompt:call-alice')}, but its delivery was ${outcome}, so the message did not arrive.`,
    );
    expect(answer).not.toContain('do not send it again');
    expect(answer).toContain(
      'It did not reach: bob. Send to those members by name if they still need it.',
    );
    expect(answer).toContain(
      'It did not reach alice, which has ended and cannot take it.',
    );
  });

// 【補足】ブロードキャスト回復で 2 つの「保留」状態を区別する:
// - alice: 最新の継続が開始前に停止処理中 → 確定後に task_list で確認し、開始せず終わったら名前で送れ
// - bob: 配送結果が unknown（確認できない）→ 「届かなかった」とは言わず、再送前に本人へ確認せよ
// 確認できない配送を「未達」と扱うと二重送信を招くため、未達リストに bob を入れないことも確認する。
it('separates a settling member and an unconfirmed delivery in broadcast recovery', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await execute(turn, [member('bob', 'call-bob')]);
  await children.dispatchStarted('prompt:call-bob', {
    dispatchId: 'dispatch-prompt:call-bob',
    runtime: { runtimeBindingId: 'binding-1', generation: '1' },
  });
  await children.attach('prompt:call-bob', 'session-prompt:call-bob');
  await finish('prompt:call-alice');
  await execute(turn, [
    call('send_message', { to: 'alice', message: 'work' }, 'call-work'),
  ]);
  await children.requestStop('prompt:call-work');
  await journalCall('call-all', { to: '*', message: 'wrap up' });
  const messageId = broadcastMessageId({
    senderSessionId: sessionKey.sessionId,
    turnId: 'prompt',
    callId: 'call-all',
    position: 2,
  });
  await children.sendToChild({
    taskId: children.taskIdOf('prompt:call-bob'),
    text: 'wrap up',
    messageId,
    continuationRunId: broadcastRunId('prompt', 'call-all', 2),
    executionCallId: 'prompt:call-all',
    closing: false,
  });
  await relay().handover(messageId, 'session-prompt:call-bob');
  await relay().settle(messageId, 'unknown');
  const answer = await recoveredAnswer('call-all');
  expect(answer).toContain(
    'It did not reach alice, whose latest continuation is being stopped before starting. Check task_list after it settles; if it ends without starting, send by name if still needed.',
  );
  expect(answer).toContain(
    'Delivery to bob could not be confirmed. Check with that member before sending it again.',
  );
  expect(answer).not.toContain('It did not reach: bob');
});

// 【補足】名前指定の送信のメッセージ配送が cancelled になり、メンバーも停止された後にリプレイすると、
// 「届いていない。メンバーは終了済みなので新しい名前で起動せよ」と答える。
it('answers a replayed send by name whose message was cancelled', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await execute(turn, [
    call('send_message', { to: 'alice', message: 'hi' }, 'call-hi'),
  ]);
  await relay().settle(
    sessionMessageId({
      senderSessionId: sessionKey.sessionId,
      turnId: 'prompt',
      callId: 'call-hi',
    }),
    'cancelled',
  );
  await stopAttached('prompt:call-alice');
  expect(
    await execute(createTurn({ messages: true }), [
      call('send_message', { to: 'alice', message: 'hi' }, 'call-hi'),
    ]),
  ).toContain(
    `Message was queued for member \\"alice\\" (task ${children.taskIdOf('prompt:call-alice')}), but its delivery was cancelled, so it did not arrive. Member \\"alice\\" has ended; for more work, launch a new member under a new name.`,
  );
});

// 【補足】チームではない通常の子へ task id で送ったメッセージが cancelled になった場合の回復時の回答。
// メンバー用の「新しい名前で」ではなく「新しいエージェントを起動せよ」という通常の子向けの文言になる。
it('recovers a send by task id to a plain child whose message was cancelled', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call(
      'agent',
      { description: 'plain task', prompt: 'review the change' },
      'call-plain',
    ),
  ]);
  await journalCall('call-hi', {
    task_id: children.taskIdOf('prompt:call-plain'),
    message: 'hi',
  });
  const messageId = sessionMessageId({
    senderSessionId: sessionKey.sessionId,
    turnId: 'prompt',
    callId: 'call-hi',
  });
  await children.sendToChild({
    taskId: children.taskIdOf('prompt:call-plain'),
    text: 'hi',
    messageId,
    continuationRunId: 'prompt:call-hi',
    executionCallId: 'prompt:call-hi',
    closing: false,
  });
  await relay().settle(messageId, 'cancelled');
  await stopAttached('prompt:call-plain');
  expect(await recoveredAnswer('call-hi')).toContain(
    `Message was queued for child agent ${children.taskIdOf('prompt:call-plain')}, but its delivery was cancelled, so it did not arrive. That child agent has ended; launch a new agent for this work if it is still needed.`,
  );
});

// 【補足】ターン 'prompt' の callId に対応する（ブロードキャストではない）送信のメッセージ ID を導出する。
const sendToKey = (callId: string) =>
  sessionMessageId({
    senderSessionId: sessionKey.sessionId,
    turnId: 'prompt',
    callId,
  });

// 【補足】配送が失敗した送信のリプレイ回答は「今再送したらどうなるか」に合わせて変わる:
// - alice 実行中 → 再送せよ / alice 停止処理中 → 終了後に新しい名前で起動せよ
// - bob が引き渡し待ちの間に失敗 → リレーが後で取り消すので、既に cancelled として答え、新メンバーを案内
it('answers a replayed send whose message failed by what a resend would meet', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await execute(turn, [member('bob', 'call-bob')]);
  const replay = (callId: string, to: string, message: string) =>
    execute(createTurn({ messages: true }), [
      call('send_message', { to, message }, callId),
    ]);
  // alice still runs: her message's delivery failed, so it is sent again.
  // （alice はまだ実行中: メッセージの配送が失敗したので再送させる）
  await execute(turn, [
    call('send_message', { to: 'alice', message: 'one' }, 'call-a'),
  ]);
  await relay().settle(sendToKey('call-a'), 'cancelled');
  expect(await replay('call-a', 'alice', 'one')).toContain(
    'but its delivery was cancelled, so it did not arrive. Send it again with send_message to \\"alice\\" if it is still needed.',
  );
  await children.requestStop('prompt:call-alice');
  expect(await replay('call-a', 'alice', 'one')).toContain(
    'but its delivery was cancelled, so it did not arrive. Member \\"alice\\" is being stopped; for more work after it ends, launch a new member under a new name.',
  );
  // bob failed while his message was still waiting for its handover: the
  // relay will cancel it, so the answer already reads it so.
  // （bob はメッセージが引き渡し待ちの間に失敗した: リレーはそれを取り消すので、回答も既にそう読む）
  await execute(turn, [
    call('send_message', { to: 'bob', message: 'two' }, 'call-b'),
  ]);
  await children.dispatchStarted('prompt:call-bob', {
    dispatchId: 'dispatch-prompt:call-bob',
    runtime: { runtimeBindingId: 'binding-1', generation: '1' },
  });
  await children.attach('prompt:call-bob', 'session-prompt:call-bob');
  await children.settleFailed('prompt:call-bob', {
    stopReason: 'child_failed',
    reason: null,
    started: true,
  });
  expect(await replay('call-b', 'bob', 'two')).toContain(
    'but its delivery was cancelled, so it did not arrive. Member \\"bob\\" has ended; for more work, launch a new member under a new name.',
  );
});

// 【補足】配送結果が unknown（確認不能）のメッセージは、届いたとも届かなかったとも言わず、
// 「再送の前にメンバーに確認せよ」と答える（誤って再送させると重複指示になるため）。
it('answers an unconfirmed message without presenting it as delivered or asking for a resend', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await children.dispatchStarted('prompt:call-alice', {
    dispatchId: 'dispatch-prompt:call-alice',
    runtime: { runtimeBindingId: 'binding-1', generation: '1' },
  });
  await children.attach('prompt:call-alice', 'session-prompt:call-alice');
  await execute(turn, [
    call('send_message', { to: 'alice', message: 'one' }, 'call-a'),
  ]);
  await relay().handover(sendToKey('call-a'), 'session-prompt:call-alice');
  await relay().settle(sendToKey('call-a'), 'unknown');
  const replayed = await execute(createTurn({ messages: true }), [
    call('send_message', { to: 'alice', message: 'one' }, 'call-a'),
  ]);
  expect(replayed).toContain(
    'but its delivery could not be confirmed. Check with member \\"alice\\" before sending it again.',
  );
  expect(replayed).not.toContain('so it did not arrive');
});

// 【補足】開始前の継続（call-1）にキューしたメッセージ（call-2）について、その継続が停止処理中なら、
// リプレイ時の回答は「確定待ち」の扱いにし、開始せずに終わったら再送するよう条件付きで案内する。
it('answers a message to a continuation stopped before it started as settling', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await finish('prompt:call-alice');
  await execute(turn, [
    call('send_message', { to: 'alice', message: 'work' }, 'call-1'),
  ]);
  await execute(turn, [
    call('send_message', { to: 'alice', message: 'more' }, 'call-2'),
  ]);
  await children.requestStop('prompt:call-1');
  expect(
    await execute(createTurn({ messages: true }), [
      call('send_message', { to: 'alice', message: 'more' }, 'call-2'),
    ]),
  ).toContain(
    'but its delivery was cancelled, so it did not arrive. Its latest continuation is being stopped before it started; if that continuation ends without starting, send it again with send_message to \\"alice\\" if it is still needed.',
  );
});

// 【補足】ブロードキャストのうち alice 宛ての配送だけが cancelled になった場合、リプレイ時の回答は
// 「2 人に送ったが 1 人には届いていない」とし、受信者ごとの行で alice は未達・終了済み、bob はキュー済みと示す。
it('replays a broadcast whose message to a member failed as not arrived there', async () => {
  const turn = createTurn({ messages: true });
  await execute(turn, [
    call('team_create', { team_name: 'review' }, 'call-team'),
  ]);
  await execute(turn, [member('alice', 'call-alice')]);
  await execute(turn, [member('bob', 'call-bob')]);
  await execute(turn, [
    call('send_message', { to: '*', message: 'all' }, 'call-all'),
  ]);
  await relay().settle(
    broadcastMessageId({
      senderSessionId: sessionKey.sessionId,
      turnId: 'prompt',
      callId: 'call-all',
      position: 1,
    }),
    'cancelled',
  );
  await stopAttached('prompt:call-alice');
  const replayed = await execute(createTurn({ messages: true }), [
    call('send_message', { to: '*', message: 'all' }, 'call-all'),
  ]);
  expect(replayed).toContain(
    'Message sent to 2 of 2 members of team \\"review\\", but it did not arrive at 1 of them.',
  );
  expect(replayed).toContain(
    `- alice: queued for task ${children.taskIdOf('prompt:call-alice')}, but its delivery was cancelled, so the message did not arrive. It has ended and takes no messages.`,
  );
  expect(replayed).toContain(
    `- bob: queued for its running task ${children.taskIdOf('prompt:call-bob')}.`,
  );
});
