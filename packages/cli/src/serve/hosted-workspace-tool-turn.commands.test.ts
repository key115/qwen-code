/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: HostedWorkspaceToolTurn（./hosted-workspace-tool-turn.ts）のうち、
// チーム「メンバー」セッションが使うボード系ツール（task_list / task_create / task_update）、
// メンバー間メッセージ（send_message の to 指定）、プラン提出（exit_plan_mode）が
// 「コマンドチャネル（command channel）」経由でリーダーへ送られる流れを検証するテスト。
// コマンドの流れ（実装は ./hosted-session-command-session.ts）:
//   1. ターンが command checkpoint（await_command フェーズ）をコミットして「待機中」を永続化する（park）。
//   2. outbound（送信箱）にコマンドを記録する（commands.runCommand）。
//   3. リレーがリーダーへ引き渡し（handover）、リーダーの返答（answered）が届くとターンが再開して
//      ツール結果として返し、コマンドを consumed（消費済み）にする。
// プロセスが途中で死んでも、checkpoint から resume（hosted-runtime-recovery.ts 等）できることも確かめる。
// 本物のセッションストアを使い、リモートランタイム窓口の Broker だけをモックしている。
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { Part } from '@google/genai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { sessionCommandId } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-command-operations.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import type { HarnessCommandWaitRun } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import { ManagedSessionAppendUnsettledError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  HostedToolRecoveryRequiredError,
  HostedWorkspaceToolTurn,
} from './hosted-workspace-tool-turn.js';
import {
  answerResumedTurnCalls,
  settleCancelledCommandWaitRuns,
} from './hosted-runtime-recovery.js';
import { parkNeedsNoRuntimeSettlement } from './hosted-harness-session.js';
import { HostedChildAgentSession } from './hosted-child-agent-session.js';
import {
  HostedSessionCommandSession,
  SESSION_COMMAND_LEADER_UNANSWERING_TEXT,
  sessionCommandEvidenceText,
} from './hosted-session-command-session.js';
import {
  HostedSessionMessageSession,
  type HostedSessionLineage,
} from './hosted-session-message-session.js';
import { hostedPromptKey, teamMemberPreamble } from './hosted-member-chain.js';
import { isSlowTestHost } from '../test-utils/slow-test-host.js';

// H4e-b3: a member Session's board tools ride the command channel. The
// suite runs the real funnel chain — the park checkpoint, the outbound
// entry, and the reply drive by the relay — and never the lead's
// `execute`, which the funnel suite owns. The Broker is mocked as in the
// sibling suites: the turn's constructor warms it, and a command batch
// takes the mount only when a sibling needs it.
//
// 日本語
// H4e-b3: メンバーセッションのボード系ツールはコマンドチャネルに乗って送られる。このスイートは
// 本物のファネル（funnel）連鎖 ── park チェックポイント、outbound エントリ、リレーによる返答駆動 ──
// を動かすが、リーダー側の `execute` は動かさない（それはファネル側のスイートの担当）。
// Broker は兄弟スイートと同様にモックする。ターンのコンストラクタが Broker を warm し、
// コマンドバッチは同じバッチの他の呼び出しが必要とする場合にだけマウントを取る。
// 【補足】vi.hoisted() により vi.mock() のファクトリより先に評価される共有モック。
const broker = vi.hoisted(() => ({
  fileHistory: vi.fn(),
  warm: vi.fn().mockResolvedValue(undefined),
  acquire: vi.fn().mockResolvedValue(undefined),
  prepare: vi.fn(),
  prepareV3: vi.fn(),
  execute: vi.fn(),
  executeV3: vi.fn(),
  acknowledgeV3: vi.fn(),
  cancel: vi.fn().mockResolvedValue(undefined),
  release: vi.fn().mockResolvedValue(undefined),
  registerPublisher: vi.fn().mockResolvedValue('1'),
  acknowledge: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./hosted-workspace-broker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hosted-workspace-broker.js')>()),
  HostedWorkspaceBroker: class {
    resolveCapabilities = async () => {};
    readonly runtimeSessionId = 'prompt';
    fileHistory = broker.fileHistory;
    warm = broker.warm;
    acquire = broker.acquire;
    prepare = broker.prepare;
    prepareV3 = broker.prepareV3;
    execute = broker.execute;
    executeV3 = broker.executeV3;
    acknowledgeV3 = broker.acknowledgeV3;
    cancel = broker.cancel;
    release = broker.release;
    registerPublisher = broker.registerPublisher;
    acknowledge = broker.acknowledge;
  },
}));

// 【補足】`team_plan` ドメイン（プラン提出機能）はまだ本番で有効化されていない機能ゲートの対象。
// テストから planGate.enabled を切り替えて、ゲートが閉じている/開いている両方の挙動を検証できるよう、
// assertManagedSessionDomainEnabled だけを差し替える（他のドメインは本物の判定に委ねる）。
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

// 【補足】このテストのターンは「リーダー（PARENT セッション）配下の子＝メンバー」として動く。
// LEAF_RUN はリーダー側から見たこのメンバーの childRunId。
// executions は afterEach で未完了の execute を中断（abort）して後始末するための記録。
const PARENT = randomUUID();
const LEAF_RUN = 'run-leaf';

let rootDir: string;
let session: ManagedSession;
let children: HostedChildAgentSession;
let commands: HostedSessionCommandSession;
const executions: Array<{
  controller: AbortController;
  result: Promise<Part[]>;
}> = [];
let sessionKey: { tenantId: string; workspaceId: string; sessionId: string };
const lineage: HostedSessionLineage = {
  parentSessionId: PARENT,
  parentChildRunId: LEAF_RUN,
};

// 【補足】コンストラクタ第 6 引数（記録がインライン上限に収まるかの判定）のモック。既定は true。
const messageFitsInline = vi.fn<
  ConstructorParameters<typeof HostedWorkspaceToolTurn>[5]
>(() => true);

function call(
  args: Record<string, unknown>,
  callId: string,
  name: string,
): ToolCallRequestInfo {
  return {
    name,
    callId,
    args,
    isClientInitiated: false,
    prompt_id: 'prompt',
  } as ToolCallRequestInfo;
}

// 【補足】テスト対象ターンを生成する。depth=1（子）・lineage 付きで、commands に本物の
// HostedSessionCommandSession を渡すので、ボード系ツールはコマンドチャネルを通る。
// memberPlanMode=true は「最初の入力にプランモード必須の前文があった」状態を表し、
// exit_plan_mode の宣言や書き込み系ツールの制限に影響する。hooks は PostToolUse 等のフック検証用。
function createTurn(
  promptName = 'prompt',
  memberPlanMode = false,
  hooks?: import('./hosted-hook-session.js').HostedHookSession,
): HostedWorkspaceToolTurn {
  return new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    createManagedHarnessHandle(session),
    promptName,
    async (type, messageParts, model, identity) => {
      const uuid = identity?.uuid ?? randomUUID();
      await session.sink.write({
        uuid,
        parentUuid: null,
        sessionId: sessionKey.sessionId,
        timestamp: identity?.timestamp ?? new Date().toISOString(),
        model,
        type,
        cwd: rootDir,
        version: 'test',
        daemonPromptId: promptName,
        message: {
          role: type === 'assistant' ? 'model' : 'user',
          parts: messageParts,
        },
      });
      return uuid;
    },
    messageFitsInline,
    undefined,
    {
      resources: session.resources,
      assertWritable: async () => undefined,
    },
    undefined,
    {
      profile: 'hosted-workspace-shell/1',
      ...(memberPlanMode ? { memberPlanMode: true } : {}),
      childAgents: {
        funnel: children,
        depth: 1,
        queueConsumption: () => undefined,
      },
      messages: new HostedSessionMessageSession(
        { authority: session.authority, resources: session.resources },
        sessionKey,
        children,
        lineage,
      ),
      commands,
      hooks,
    },
  );
}

// 【補足】バッチを実行する。コマンド系はリーダーの返答まで待機（park）するため、
// await せずに Promise を受け取り、テスト側で handover/answered を進めてから await する使い方が多い。
function execute(
  turn: HostedWorkspaceToolTurn,
  batch: ToolCallRequestInfo[],
): Promise<Part[]> {
  const controller = new AbortController();
  const result = turn.execute(
    batch,
    batch.map((entry) => ({
      functionCall: { id: entry.callId, name: entry.name, args: entry.args },
    })),
    'model',
    controller.signal,
  );
  executions.push({ controller, result });
  // Observe failures even when an earlier assertion prevents the await.
  // 手前のアサーション失敗で await に到達しなくても、失敗を観測しておく
  // （未処理の Promise 拒否（unhandled rejection）でテスト全体が落ちるのを防ぐ）。
  void result.catch(() => undefined);
  return result;
}

// 【補足】本番と同じ導出関数 sessionCommandId で、callId から決定的なコマンド ID を求める。
// 再実行しても同じ ID になるため、二重送信防止の鍵になる。
function commandIdOf(callId: string, promptName = 'prompt'): string {
  return sessionCommandId({
    senderSessionId: sessionKey.sessionId,
    promptKey: hostedPromptKey(promptName),
    callId,
  });
}

/** The run's first input, accepted the way the launch route commits it. （ランの最初の入力を、起動ルートがコミットするのと同じ形で受理させる） */
// 【補足】ターンは最初の入力にチームメンバー用の前文（teamMemberPreamble）があるかを見て、
// ボード系ツールを宣言するかを決める。そのため各テストで最初の入力を先に投入しておく。
async function seedFirstInput(text: string): Promise<void> {
  // The admission content mirrors the shape the real launch committer
  // writes: an OpenAI message-content array, not a bare {text} map.
  // 受理内容は本物の起動コミッタが書く形に合わせる。単なる {text} マップではなく、
  // OpenAI 形式のメッセージ content 配列にする。
  const contentRef = await session.resources.publish(
    'managed-input',
    Buffer.from(JSON.stringify([{ type: 'text', text }]), 'utf8'),
  );
  const admissionRef = await session.resources.publish(
    'managed-admission',
    Buffer.from('{}', 'utf8'),
  );
  await session.authority.submitInput(
    {
      operation: 'submitInput',
      commandId: 'first-input',
      sessionKey,
      contentDigest: createHash('sha256')
        .update(JSON.stringify({ text }))
        .digest('hex'),
    },
    {
      inputId: 'first-input',
      turnId: 'first-input',
      source: 'test',
      contentRef,
      deadline: null,
      admissionRef,
      wakeReason: 'input',
    },
  );
}

beforeEach(async () => {
  planGate.enabled = false;
  vi.resetAllMocks();
  for (const method of [
    broker.warm,
    broker.acquire,
    broker.cancel,
    broker.release,
    broker.acknowledge,
  ])
    method.mockResolvedValue(undefined);
  broker.registerPublisher.mockResolvedValue('1');
  messageFitsInline.mockReturnValue(true);
  rootDir = await mkdtemp(path.join(tmpdir(), 'hosted-command-turn-'));
  sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: randomUUID(),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: rootDir,
    sessionKey,
  });
  session = await openManagedSession({
    runtimeBaseDir: rootDir,
    cwd: rootDir,
    transcriptPath: path.join(rootDir, 'transcript.jsonl'),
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
  children = new HostedChildAgentSession(
    { authority: session.authority, resources: session.resources },
    sessionKey,
  );
  commands = new HostedSessionCommandSession(
    { authority: session.authority, resources: session.resources },
    sessionKey,
    children,
    lineage,
  );
  // A live turn always holds the harness's before_model checkpoint from
  // its start; commit it here so the command arms meet the same durable
  // basis the real driver provides.
  // 実行中のターンは開始時点から必ずハーネスの before_model チェックポイントを持っている。
  // ここでそれをコミットしておき、コマンドの各経路が本物のドライバーと同じ永続的な前提状態に出会うようにする。
  await createManagedHarnessHandle(session).ensureCheckpoint();
});

afterEach(async () => {
  for (const { controller } of executions) controller.abort();
  await Promise.allSettled(executions.map(({ result }) => result));
  executions.length = 0;
  vi.useRealTimers();
  await session?.close();
  await rm(rootDir, { recursive: true, force: true });
});

/**
 * Parks `calls` on the command checkpoint the way the live batch does
 * before its first call runs — the state an owner leaves behind when it
 * dies mid-wait.
 *
 * 日本語
 * 実行中のバッチが最初の呼び出しを走らせる前に行うのと同じやり方で、`calls` をコマンド
 * チェックポイントに park（待機状態として記録）する。これは、待機中にオーナー（実行プロセス）が
 * 死んだときに残される状態そのもの。
 * 【補足】resume（再開）や interrupted（中断後の後始末）の経路を、ライブ実行なしで再現するために使う。
 */
async function parkCalls(
  calls: ReadonlyArray<{ callId: string; toolName: string }>,
): Promise<HarnessCommandWaitRun[]> {
  const runs = calls.map(({ callId, toolName }) => ({
    commandId: commandIdOf(callId),
    functionCallId: callId,
    toolName,
    modelMessageId: `assistant-${calls[0]!.callId}`,
    folded: false,
  }));
  const argsRef = await session.resources.publish(
    'managed-command-args',
    Buffer.from('{}', 'utf8'),
  );
  await createManagedHarnessHandle(session).commitAwaitCommand(
    runs,
    { turnId: 'prompt', promptId: 'prompt' },
    {
      holdsWorkspaceMount: false,
      attempt: { attemptId: runs[0]!.modelMessageId, routeRef: argsRef },
    },
  );
  return runs;
}

/** Every tool result the prompt journaled, serialized for assertions. （このプロンプトがジャーナルに記録した全ツール結果を、アサーション用に文字列化したもの） */
async function journaledResults(): Promise<string> {
  return JSON.stringify(
    (await session.sink.project())
      .filter(
        (entry) =>
          entry.daemonPromptId === 'prompt' && entry.type === 'tool_result',
      )
      .flatMap((entry) => entry.message?.parts ?? []),
  );
}

// #14063: every wait settlement preserves the member-message guidance.
// #14063: どの待機決着経路でも、メンバーメッセージ用の案内文を保つ。
// 【補足】メンバー宛てメッセージの配送結果が「不明（unknown）」のまま待機が終わったとき、
// モデルに「もう一度送れ」と勧めると二重送信になる。そこで 3 経路 × 2 状態のすべてで
// 「再送するな（Do not send it again）」と答え、ボード用の案内（read the board）を混ぜないことを確認する。
// - live: 実行中ターンが 120 秒の待機タイムアウトを迎える（Date だけ偽装して 121 秒進める）。
// - resumed: 別ターンが checkpoint から再開し、タイムアウト済みとして決着させる。
// - interrupted: 中断されたターンの後始末（settleCancelledCommandWaitRuns）で決着させる。
it.each([
  ['live', 'accepting'],
  ['live', 'unknown'],
  ['resumed', 'accepting'],
  ['resumed', 'unknown'],
  ['interrupted', 'accepting'],
  ['interrupted', 'unknown'],
] as const)(
  'does not suggest resending a member message in the %s %s path',
  async (route, state) => {
    await seedFirstInput(
      teamMemberPreamble({ name: 'alice', teamName: 'review' }),
    );
    const callId = 'call-message-timeout';
    const commandId = commandIdOf(callId);
    let live: Promise<Part[]> | undefined;
    let runs: HarnessCommandWaitRun[] = [];
    if (route === 'live') {
      live = execute(createTurn(), [
        call({ to: 'bob', message: 'sync at noon' }, callId, 'send_message'),
      ]);
      await vi.waitFor(
        () => expect(commands.command(commandId)).toBeDefined(),
        { timeout: 10_000 },
      );
    } else {
      runs = await parkCalls([{ callId, toolName: 'send_message' }]);
      await commands.runCommand({
        commandId,
        kind: 'member_message',
        args: { to: 'bob', message: 'sync at noon' },
        executionCallId: callId,
        closing: false,
      });
    }
    await commands.handover(commandId, PARENT);
    if (state === 'unknown') await commands.settle(commandId, 'unknown');

    if (route === 'live') {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 121_000);
      await live;
      vi.useRealTimers();
    } else if (route === 'resumed') {
      await createManagedHarnessHandle(session).markCommandWaitTimeout();
      await createTurn().resumeCommandWaitRuns(
        runs,
        false,
        'model',
        new AbortController().signal,
      );
    } else {
      await settleCancelledCommandWaitRuns({
        managed: session,
        sessionId: sessionKey.sessionId,
        promptId: 'prompt',
        cwd: rootDir,
        runs,
        commands,
      });
    }

    const answered = await journaledResults();
    expect(answered).toContain(
      sessionCommandEvidenceText(state, 'member_message'),
    );
    expect(answered).not.toMatch(/read the board/i);
    expect(answered).toContain('Do not send it again');
    expect(commands.command(commandId)?.run.delivery?.state).toBe('unknown');
  },
);

// 【補足】ハーネスが runnable（実行可能）であることを確かめ、現在のチェックポイントを返すヘルパー。
async function runnableCheckpoint() {
  const authorization = await session.authority.harnessRunAuthorization();
  if (authorization.status !== 'runnable')
    throw new Error(`expected runnable, got ${authorization.status}`);
  return authorization.checkpoint;
}

function texts(parts: Part[]): string {
  // Refusal parts are functionResponse-shaped, so assert on the whole
  // serialization rather than on a text field that never exists.
  // 拒否の Part は functionResponse 形式なので、存在しない text フィールドではなく
  // 全体のシリアライズ結果に対してアサーションする。
  return JSON.stringify(parts);
}

// 【補足】exit_plan_mode（プラン提出）ツールの宣言条件と送信経路を確認する:
// 1. 機能ゲートが閉じていればプランモードでも宣言しない。ゲートが開いてもプランモードでなければ宣言しない。
// 2. 両方満たすと宣言され、空のプランは拒否、プランモード中の書き込み系（task_create）も拒否される。
// 3. task_list は board_read、exit_plan_mode は plan_submit という種類のコマンドとして送られ、
//    リーダーの返答がそのままツール結果になる。
it('gates the member plan tool and submits it through the durable command wait', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }, true),
  );
  const signal = new AbortController().signal;
  expect(
    (await createTurn('prompt', true).declarations(signal)).map(
      (tool) => tool.name,
    ),
  ).not.toContain('exit_plan_mode');
  planGate.enabled = true;
  expect(
    (await createTurn().declarations(signal)).map((tool) => tool.name),
  ).not.toContain('exit_plan_mode');
  const turn = createTurn('prompt', true);
  expect((await turn.declarations(signal)).map((tool) => tool.name)).toContain(
    'exit_plan_mode',
  );
  expect(
    texts(
      await execute(turn, [call({ plan: ' ' }, 'empty', 'exit_plan_mode')]),
    ),
  ).toContain('nonempty plan');
  expect(
    texts(
      await execute(turn, [
        call(
          { subject: 'write', description: 'write' },
          'write',
          'task_create',
        ),
      ]),
    ),
  ).toContain('plan mode');
  for (const [name, args, id] of [
    ['task_list', {}, 'list'],
    ['exit_plan_mode', { plan: 'Read then edit' }, 'plan'],
  ] as const) {
    const running = execute(turn, [call(args, id, name)]);
    await vi.waitFor(
      () => expect(commands.command(commandIdOf(id))).toBeDefined(),
      { timeout: 10_000 },
    );
    expect(commands.command(commandIdOf(id))?.kind).toBe(
      name === 'task_list' ? 'board_read' : 'plan_submit',
    );
    await commands.handover(commandIdOf(id), PARENT);
    await commands.answered(commandIdOf(id), {
      outcome: 'answered',
      text: 'accepted by leader',
    });
    expect(texts(await running)).toContain('accepted by leader');
  }
});

// 【補足】プラン提出後の PostToolUse フックの扱いを 3 通りで確認する:
// - execute: 同じターンでフックが発火し、stopReason（ターン停止理由）と additionalContext が記録に残る。
// - resume: フックなしのターンで実行した結果を、フック付きの別ターンが resumeHookResults で後から処理する
//   （再起動後にフックを取りこぼさない）。ゲートを閉じても再開処理は動くことも確認している。
// - refused: リーダーが拒否した場合は成功扱いでないので PostToolUse も PostToolUseFailure も発火しない。
// hooks は HostedHookSession の必要部分だけを持つ簡易スタブ（as unknown as で型を合わせている）。
it.each(['execute', 'resume', 'refused'] as const)(
  'runs plan submission post hooks: %s',
  async (mode) => {
    planGate.enabled = true;
    await seedFirstInput(
      teamMemberPreamble({ name: 'alice', teamName: 'review' }, true),
    );
    const events: string[] = [];
    const hooks = {
      tools: () => [],
      toolInput: () => undefined,
      fire: async (event: string) => {
        events.push(event);
        return event === 'PostToolUse'
          ? {
              continue: false,
              stopReason: 'plan hook stop',
              hookSpecificOutput: {
                hookEventName: 'PostToolUse',
                additionalContext: 'plan hook context',
              },
            }
          : undefined;
      },
    } as unknown as import('./hosted-hook-session.js').HostedHookSession;
    const turn = createTurn(
      'prompt',
      true,
      mode === 'resume' ? undefined : hooks,
    );
    const running = execute(turn, [
      call({ plan: 'read' }, 'hook-plan', 'exit_plan_mode'),
    ]);
    await vi.waitFor(
      () => expect(commands.command(commandIdOf('hook-plan'))).toBeDefined(),
      { timeout: 10_000 },
    );
    await commands.handover(commandIdOf('hook-plan'), PARENT);
    await commands.answered(commandIdOf('hook-plan'), {
      outcome: mode === 'refused' ? 'refused' : 'answered',
      text: 'leader reply',
    });
    const responses = await running;
    const checked =
      mode === 'resume' ? createTurn('prompt', true, hooks) : turn;
    if (mode === 'resume') {
      planGate.enabled = false;
      await checked.resumeHookResults(
        responses,
        'model',
        new AbortController().signal,
      );
    }
    if (mode === 'refused') {
      expect(events).not.toContain('PostToolUse');
      expect(events).not.toContain('PostToolUseFailure');
      expect(checked.hookStopReason).toBeUndefined();
    } else {
      expect(events).toContain('PostToolUse');
      expect(checked.hookStopReason).toBe('plan hook stop');
      expect(JSON.stringify(await session.sink.project())).toContain(
        'plan hook context',
      );
    }
  },
);

// 【補足】以下 3 件は「メンバー前文があるときだけボード系ツールを宣言する」ことの確認。
// 前文は起動時の入力の途中（説明の後ろ）にあっても、継続（continuation）形式の
// 「Your next instruction:」の後ろにあっても検出される。前文がなければ宣言しない。
it('declares the member board tools behind the member preamble of a launch', async () => {
  await seedFirstInput(
    `[triage the diff]\n\n${teamMemberPreamble({ name: 'alice', teamName: 'review' })}fix the board`,
  );
  const names = (
    await createTurn().declarations(new AbortController().signal)
  ).map((tool) => tool.name);
  expect(names).toContain('task_list');
  expect(names).toContain('task_create');
  expect(names).toContain('task_update');
});

it('declares the member board tools behind the continuation-form preamble', async () => {
  await seedFirstInput(
    `earlier work happened.\n\nYour next instruction:\n${teamMemberPreamble({ name: 'alice', teamName: 'review' })}wrap up`,
  );
  const names = (
    await createTurn().declarations(new AbortController().signal)
  ).map((tool) => tool.name);
  expect(names).toContain('task_list');
});

it('leaves the member board tools undeclared without the preamble', async () => {
  await seedFirstInput('fix the fence');
  const names = (
    await createTurn().declarations(new AbortController().signal)
  ).map((tool) => tool.name);
  expect(names).not.toContain('task_list');
  expect(names).not.toContain('task_create');
  expect(names).not.toContain('task_update');
});

// 【補足】コマンド（リーダーの返答待ち）とワークスペース/ランタイムを使う呼び出し（シェル実行など）を
// 同じバッチに混ぜると拒否される。待機の永続化と実行の永続化が絡み合うと回復が難しくなるため【推測】。
// 検証段階で落ちるので、コマンドは一切記録されない。
it('refuses a command sharing its batch with Workspace or Runtime work', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) + 'board first',
  );
  const parts = await execute(createTurn(), [
    call({ subject: 'x', description: 'y' }, 'call-c1', 'task_create'),
    call({ command: 'echo hi' }, 'call-c2', 'run_shell_command'),
  ]);
  const text = texts(parts);
  expect(text).toContain(
    'cannot share a batch with Workspace or Runtime calls',
  );
  expect(parts).toHaveLength(2);
  // The batch died at validation: no command checkpoint, no outbox entry.
  // バッチは検証段階で終わった。コマンドのチェックポイントも、送信箱（outbox）のエントリもない。
  expect(commands.command(commandIdOf('call-c1'))).toBeUndefined();
});

// 【補足】コマンドの正常系の一連の流れ:
// 1. task_list を実行すると、ターンは checkpoint を await_command フェーズにしてコマンドを送る。
// 2. リーダー側で handover → answered と進めると、ターンは返答テキストをツール結果として返す。
// 3. コマンドは consumed になり、checkpoint は model_output_committed へ進み、待機ランは folded（処理済み）になる。
it('parks on the command checkpoint, answers from the reply, and marks it consumed', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) +
      'read the board',
  );
  const turn = createTurn();
  const running = execute(turn, [
    call({ status: 'pending' }, 'call-list-1', 'task_list'),
  ]);
  const commandId = commandIdOf('call-list-1');
  // The turn's append chain can outlast vitest's 1 s waitFor default on a
  // loaded host (#15593); this is the budget the file's other projections use.
  // 負荷の高いホストでは、ターンの追記チェーンが vitest の waitFor 既定値 1 秒を超えることがある（#15593）。
  // このファイルの他の待ち合わせと同じ 10 秒の猶予を使う。
  await vi.waitFor(
    () => {
      expect(commands.command(commandId)).toBeDefined();
    },
    { timeout: 10_000 },
  );
  // The checkpoint named the batch before the outbox commit ever ran.
  // 送信箱へのコミットが走る前に、チェックポイントがすでにこのバッチを記録していた。
  // 【補足】先に「待機中」を永続化しておくことで、送信直後にクラッシュしても再開時に待機を引き継げる。
  const authority = await session.authority.harnessRunAuthorization();
  if (authority.status !== 'runnable')
    throw new Error(`expected runnable, got ${authority.status}`);
  expect(authority.checkpoint.continuation.phase).toBe('await_command');
  expect(authority.checkpoint.commandWait?.runs).toHaveLength(1);
  expect(authority.checkpoint.commandWait?.runs[0]?.commandId).toBe(commandId);
  await commands.handover(commandId, PARENT);
  await commands.answered(commandId, {
    outcome: 'answered',
    text: '#1 pending: ship the fix',
  });
  const parts = await running;
  expect(texts(parts)).toContain('#1 pending: ship the fix');
  expect(commands.command(commandId)?.run.delivery?.state).toBe('consumed');
  const settled = await session.authority.harnessRunAuthorization();
  if (settled.status !== 'runnable')
    throw new Error(`expected runnable, got ${settled.status}`);
  expect(settled.checkpoint.continuation.phase).toBe('model_output_committed');
  expect(settled.checkpoint.commandWait?.runs.every((run) => run.folded)).toBe(
    true,
  );
});

// 【補足】コマンドの追記は実際には成立したが、ストアからの確認応答（ack）が失われた
// （ManagedSessionAppendUnsettledError）場合、ツール呼び出しにエラーを答えず、
// HostedToolRecoveryRequiredError でターンを失敗させて回復処理に委ねることを確認する。
// runCommand を spyOn し、本物の処理を実行した後に例外を投げる形で「書けたが確認できない」状況を作っている。
it('propagates an unsettled command append instead of answering the tool call', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) +
      'write the board',
  );
  const turn = createTurn();
  const unsettled = new ManagedSessionAppendUnsettledError(
    new Error('ack lost'),
  );
  const realRun = commands.runCommand.bind(commands);
  const run = vi
    .spyOn(commands, 'runCommand')
    .mockImplementationOnce(async (params) => {
      await realRun(params);
      throw unsettled;
    });
  try {
    const running = execute(turn, [
      call({ subject: 'x', description: 'y' }, 'call-unsettled', 'task_create'),
    ]);
    const failure = await running.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect((failure as Error).cause).toBe(unsettled);
    // The outbound landed; the failure is the store's, not the call's
    // answer, so the parked wait stays for recovery.
    // 送信記録は書き込まれている。失敗はストア側のものであってツール呼び出しへの回答ではないので、
    // park された待機は回復処理のために残される。
    expect(commands.command(commandIdOf('call-unsettled'))).toBeDefined();
    const checkpoint = await runnableCheckpoint();
    expect(checkpoint.continuation.phase).toBe('await_command');
  } finally {
    run.mockRestore();
  }
});

// 【補足】リレーがリーダーへ一度も引き渡さない（handover されない）まま 120 秒の待機上限
// （COMMAND_WAIT_MS）を過ぎた場合、確実に未配送なので「送信されず何も起きなかった」と答え、
// コマンドを cancelled にする（以後リレーが遅れて配送することもない）。
// vi.useFakeTimers({ toFake: ['Date'] }) は Date だけを偽装し、setTimeout 等は本物のまま動かす。
it('answers a never-handed command as not sent when the wait bound ends', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) +
      'write the board',
  );
  vi.useFakeTimers({ toFake: ['Date'] });
  const turn = createTurn();
  const running = execute(turn, [
    call({ subject: 'x', description: 'y' }, 'call-cx', 'task_create'),
  ]);
  const commandId = commandIdOf('call-cx');
  await vi.waitFor(
    () => {
      expect(commands.command(commandId)).toBeDefined();
    },
    { timeout: 10_000 },
  );
  vi.setSystemTime(Date.now() + 121_000);
  const parts = await running;
  expect(texts(parts)).toContain('was not sent and nothing happened');
  expect(commands.command(commandId)?.run.delivery?.state).toBe('cancelled');
});

// 【補足】リーダーへ引き渡し済みのまま上限を過ぎた場合は、届いたかどうか不明なので unknown と答える。
// さらにそのターンは「リーダーが応答しない」とみなしてロックされ、同じバッチの後続呼び出し（task_list）は
// コマンドを送らずに固定文言（SESSION_COMMAND_LEADER_UNANSWERING_TEXT）で拒否される。
it('answers a handed command as unknown past the bound and locks the batch after it', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) + 'write twice',
  );
  const turn = createTurn();
  const running = execute(turn, [
    call({ subject: 'x', description: 'y' }, 'call-cw', 'task_create'),
    call({ status: 'pending' }, 'call-lw', 'task_list'),
  ]);
  const commandId = commandIdOf('call-cw');
  await vi.waitFor(
    () => {
      expect(commands.command(commandId)).toBeDefined();
    },
    { timeout: 10_000 },
  );
  await commands.handover(commandId, PARENT);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 121_000);
  const parts = await running;
  const text = texts(parts);
  expect(text).toContain('reached the leader, but its reply did not arrive');
  expect(text).toContain(SESSION_COMMAND_LEADER_UNANSWERING_TEXT);
  expect(commands.command(commandId)?.run.delivery?.state).toBe('unknown');
  // The later call never minted an outbox entry of its own.
  // 後続の呼び出しは、自分の送信箱エントリを一度も作らなかった。
  expect(commands.command(commandIdOf('call-lw'))).toBeUndefined();
});

// The checkpoint names the whole batch, so an owner that dies between
// the park commit and its first outbound leaves a run with no record.
// The recovered wait answers it as not sent and folds — never tries to
// settle a record that does not exist.
//
// 日本語
// チェックポイントはバッチ全体を記録するので、park のコミットから最初の送信までの間にオーナーが死ぬと、
// 記録（送信エントリ）のない待機ランが残る。回復した待機はそれを「送信されなかった」と答えて fold（処理済み）
// にする ── 存在しない記録を決着（settle）させようとは決してしない。
// 【補足】ここでは commitAwaitCommand を直接呼んで「checkpoint だけあり、送信エントリなし」の状態を作り、
// resumeCommandWaitRuns（再開処理）が例外なく完了することを確認する。
it('on resume folds a checkpointed call whose outbound never committed, as not sent', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) +
      'write the board',
  );
  const commandId = commandIdOf('call-lost');
  const harness = createManagedHarnessHandle(session);
  const argsRef = await session.resources.publish(
    'managed-command-args',
    Buffer.from(JSON.stringify({ subject: 'x', description: 'y' }), 'utf8'),
  );
  await harness.commitAwaitCommand(
    [
      {
        commandId,
        functionCallId: 'call-lost',
        toolName: 'task_create',
        modelMessageId: 'assistant-lost',
        folded: false,
      },
    ],
    { turnId: 'prompt', promptId: 'prompt' },
    {
      holdsWorkspaceMount: false,
      attempt: { attemptId: 'assistant-lost', routeRef: argsRef },
    },
  );
  expect(commands.command(commandId)).toBeUndefined();
  const parked = await session.authority.harnessRunAuthorization();
  if (parked.status !== 'runnable')
    throw new Error(`expected runnable, got ${parked.status}`);
  expect(parked.checkpoint.continuation.phase).toBe('await_command');
  const turn = createTurn();
  await expect(
    turn.resumeCommandWaitRuns(
      parked.checkpoint.commandWait?.runs ?? [],
      false,
      'model',
      new AbortController().signal,
    ),
  ).resolves.toBeUndefined();
  // The not-sent answer is journaled under the call's own id — word for
  // word the live arm's planned answer (decision 14).
  // 「送信されなかった」という回答は、その呼び出し自身の ID でジャーナルに記録される。
  // 文言はライブ経路が planned（未配送）状態で返す回答と一字一句同じ（決定 14）。
  const projected = await session.sink.project();
  const parts = projected
    .filter(
      (entry) =>
        entry.daemonPromptId === 'prompt' && entry.type === 'tool_result',
    )
    .flatMap((entry) => entry.message?.parts ?? []);
  expect(JSON.stringify(parts)).toContain('call-lost');
  expect(JSON.stringify(parts)).toContain('was not sent and nothing happened');
  const settled = await session.authority.harnessRunAuthorization();
  if (settled.status !== 'runnable')
    throw new Error(`expected runnable, got ${settled.status}`);
  expect(settled.checkpoint.continuation.phase).toBe('model_output_committed');
  // Nothing settled a record: none exists, and that is the point.
  // 記録を決着させた処理はない。記録は存在しないし、それこそが確かめたい点。
  expect(commands.command(commandId)).toBeUndefined();
});

// The cancelled-signal arm of the same wait: a cancelled recovery must
// not fall into the settle arm for a record that does not exist.
// 同じ待機の「中断シグナル（AbortSignal）が発火済み」経路。回復処理が中断されていても、
// 存在しない記録を決着させる経路に落ちてはならない。
// 【補足】abort() 済みの signal を渡しても、送信エントリのない呼び出しは「未送信」として fold される。
it('on resume folds a checkpointed call whose outbound never committed, as not sent, with the recovery cancelled', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) +
      'write the board',
  );
  const commandId = commandIdOf('call-lost');
  const harness = createManagedHarnessHandle(session);
  const argsRef = await session.resources.publish(
    'managed-command-args',
    Buffer.from(JSON.stringify({ subject: 'x', description: 'y' }), 'utf8'),
  );
  await harness.commitAwaitCommand(
    [
      {
        commandId,
        functionCallId: 'call-lost',
        toolName: 'task_create',
        modelMessageId: 'assistant-lost',
        folded: false,
      },
    ],
    { turnId: 'prompt', promptId: 'prompt' },
    {
      holdsWorkspaceMount: false,
      attempt: { attemptId: 'assistant-lost', routeRef: argsRef },
    },
  );
  const parked = await session.authority.harnessRunAuthorization();
  if (parked.status !== 'runnable')
    throw new Error(`expected runnable, got ${parked.status}`);
  const turn = createTurn();
  const aborted = new AbortController();
  aborted.abort();
  await expect(
    turn.resumeCommandWaitRuns(
      parked.checkpoint.commandWait?.runs ?? [],
      false,
      'model',
      aborted.signal,
    ),
  ).resolves.toBeUndefined();
  const projected = await session.sink.project();
  const parts = projected
    .filter(
      (entry) =>
        entry.daemonPromptId === 'prompt' && entry.type === 'tool_result',
    )
    .flatMap((entry) => entry.message?.parts ?? []);
  expect(JSON.stringify(parts)).toContain('call-lost');
  expect(JSON.stringify(parts)).toContain('was not sent and nothing happened');
  const settled = await session.authority.harnessRunAuthorization();
  if (settled.status !== 'runnable')
    throw new Error(`expected runnable, got ${settled.status}`);
  expect(settled.checkpoint.commandWait?.runs.every((run) => run.folded)).toBe(
    true,
  );
  expect(commands.command(commandId)).toBeUndefined();
});

// Decision 4's lock is durable: once one command of the Turn timed out
// the Turn carries the stamp, so a replacement owner of the same prompt
// refuses the next command at once — and so does every owner after it.
//
// 日本語
// 決定 4 のロックは永続的である。ターン内の 1 つのコマンドがタイムアウトすると、そのターンに
// スタンプ（checkpoint.commandLock）が押されるので、同じプロンプトを引き継いだ新しいオーナーも
// 次のコマンドを即座に拒否する ── その後のオーナーも同様。
// 【補足】ロックがメモリ上だけだと、プロセス再起動のたびにリーダーへ再び 120 秒待ちのコマンドを
// 送ってしまう。checkpoint に永続化することで、再起動をまたいでも無駄な待機を繰り返さない。
it('keeps a timed-out Turn locked across owners', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) +
      'write the board',
  );
  const turn = createTurn();
  const running = execute(turn, [
    call({ subject: 'x', description: 'y' }, 'call-live', 'task_create'),
  ]);
  const commandId = commandIdOf('call-live');
  await vi.waitFor(
    () => {
      expect(commands.command(commandId)).toBeDefined();
    },
    { timeout: 10_000 },
  );
  await commands.handover(commandId, PARENT);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 121_000);
  await running;
  expect(commands.command(commandId)?.run.delivery?.state).toBe('unknown');
  vi.useRealTimers();
  const stamped = await session.authority.harnessRunAuthorization();
  if (stamped.status !== 'runnable')
    throw new Error(`expected runnable, got ${stamped.status}`);
  expect(stamped.checkpoint.commandLock).toEqual({ turnId: 'prompt' });

  // The replacement owner: the same prompt, a fresh Turn.
  // 引き継いだオーナー: 同じプロンプトで、新しい Turn インスタンス。
  const restarted = createTurn();
  const parts = await execute(restarted, [
    call({ subject: 'z', description: 'w' }, 'call-after', 'task_create'),
  ]);
  expect(texts(parts)).toContain(SESSION_COMMAND_LEADER_UNANSWERING_TEXT);
  expect(commands.command(commandIdOf('call-after'))).toBeUndefined();
  const restamped = await session.authority.harnessRunAuthorization();
  if (restamped.status !== 'runnable')
    throw new Error(`expected runnable, got ${restamped.status}`);
  expect(restamped.checkpoint.commandLock).toEqual({ turnId: 'prompt' });

  // And the owner after that, from the Turn's lock alone.
  // さらにその次のオーナーも、ターンのロックだけを根拠に拒否する。
  const next = createTurn();
  const again = await execute(next, [
    call({ status: 'pending' }, 'call-final', 'task_list'),
  ]);
  expect(texts(again)).toContain(SESSION_COMMAND_LEADER_UNANSWERING_TEXT);
  expect(commands.command(commandIdOf('call-final'))).toBeUndefined();
});

// A reply's text is board data, never this Turn's own timeout: a
// consumed answer that shows the leader-unanswering words must not lock
// the next command.
// 返答のテキストはボードのデータであって、このターン自身のタイムアウトでは決してない。
// 消費済みの回答に「リーダーが応答しない」旨の文言が含まれていても、次のコマンドをロックしてはならない。
// 【補足】ロック判定をテキストの文字列一致で行うと、リーダーが返したボード内容（ユーザー由来のデータ）に
// 同じ文言があるだけで誤ってロックされてしまう。判定は checkpoint のスタンプだけで行う。
it('does not arm the timeout lock from reply text shaped like the timeout evidence', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) +
      'write the board',
  );
  const first = execute(createTurn(), [
    call({ status: 'pending' }, 'call-1', 'task_list'),
  ]);
  const commandId = commandIdOf('call-1');
  await vi.waitFor(
    () => {
      expect(commands.command(commandId)).toBeDefined();
    },
    { timeout: 10_000 },
  );
  await commands.handover(commandId, PARENT);
  await commands.answered(commandId, {
    outcome: 'answered',
    text: `#1 pending: ${SESSION_COMMAND_LEADER_UNANSWERING_TEXT}`,
  });
  await first;
  expect(commands.command(commandId)?.run.delivery?.state).toBe('consumed');
  const checkpoint = await session.authority.harnessRunAuthorization();
  if (checkpoint.status !== 'runnable')
    throw new Error(`expected runnable, got ${checkpoint.status}`);
  expect(checkpoint.checkpoint.commandLock).toBeNull();

  // The next command mints an outbound like any fresh call of the Turn.
  // 次のコマンドは、ターンの通常の新規呼び出しと同様に送信エントリを作る。
  const second = execute(createTurn(), [
    call({ subject: 'later', description: 'draft' }, 'call-2', 'task_create'),
  ]);
  const later = commandIdOf('call-2');
  await vi.waitFor(
    () => {
      expect(commands.command(later)).toBeDefined();
    },
    { timeout: 10_000 },
  );
  await commands.handover(later, PARENT);
  await commands.answered(later, {
    outcome: 'answered',
    text: 'Task #1 created: "later".',
  });
  const parts = await second;
  expect(texts(parts)).toContain('Task #1 created');
  expect(commands.command(later)?.run.delivery?.state).toBe('consumed');
});

// The durable lock rides the stamp, never a journaled text: a command
// recovered as not sent leaves planned evidence behind, and that
// evidence alone must not lock the Turn that follows.
// 永続ロックはスタンプに乗るもので、ジャーナルに記録されたテキストには決して依存しない。
// 「未送信」として回復されたコマンドは planned 状態の証跡（回答文）を残すが、その証跡だけで
// 後続のターンをロックしてはならない。
// 【補足】このテストではタイムアウト自体はこのターンで起きているので、ロックはスタンプにより正しく掛かる。
// 引き継ぎ後の拒否も「テキストではなくスタンプが根拠」であることを確認している。
it('does not arm the timeout lock from a not-sent journal answer', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) +
      'write the board',
  );
  const first = execute(createTurn(), [
    call({ subject: 'x', description: 'y' }, 'call-1', 'task_create'),
  ]);
  const commandId = commandIdOf('call-1');
  await vi.waitFor(
    () => {
      expect(commands.command(commandId)).toBeDefined();
    },
    { timeout: 10_000 },
  );
  // The caller never hands the wait out; the 2-minute arm is what this
  // Turn's next call has paid attention to, never the text it makes.
  // 呼び出し元は待機を引き渡さない。このターンの次の呼び出しが注目するのは 2 分の待機上限の経路であって、
  // その経路が作るテキストではない。
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 121_000);
  await first;
  expect(commands.command(commandId)?.run.delivery?.state).toBe('cancelled');
  vi.useRealTimers();

  const checkpoint = await session.authority.harnessRunAuthorization();
  if (checkpoint.status !== 'runnable')
    throw new Error(`expected runnable, got ${checkpoint.status}`);
  // The wait ended on the stamped Turn: the lock is what it should be.
  // 待機はスタンプ済みのターンで終わった。ロックはあるべき状態になっている。
  expect(checkpoint.checkpoint.commandLock).toEqual({ turnId: 'prompt' });

  // A takeover of this Turn re-arms from the stamp, and refuses the next
  // call — even though the journaled text alone would never prove it.
  // このターンを引き継いだオーナーはスタンプからロックを再設定し、次の呼び出しを拒否する
  // ── ジャーナルのテキストだけではそれを証明できないにもかかわらず。
  const restarted = createTurn();
  const parts = await execute(restarted, [
    call({ subject: 'again', description: 'w' }, 'call-2', 'task_create'),
  ]);
  expect(texts(parts)).toContain(SESSION_COMMAND_LEADER_UNANSWERING_TEXT);
  expect(commands.command(commandIdOf('call-2'))).toBeUndefined();
});

// Decision 4 stamps the lock at detection, before the timed-out call
// settles: an owner that dies in between leaves the lock on and the
// entry still planned. The recovered wait answers that call by its
// journal — cancelled, so the relay can no longer deliver it — and never
// by the refusal meant for the Turn's later calls.
//
// 日本語
// 決定 4 では、タイムアウトした呼び出しが決着する前、検出時点でロックをスタンプする。その間に
// オーナーが死ぬと、ロックは掛かったまま、エントリは planned（未配送）のまま残る。回復した待機は
// その呼び出しをジャーナル（記録状態）に基づいて答え ── cancelled にしてリレーが配送できないようにし ──
// ターンの後続呼び出し向けの拒否文言では決して答えない。
// 【補足】手順: parkCalls → runCommand（planned）→ markCommandWaitTimeout（ロック）→ resume。
// 結果として「未送信」回答・cancelled・handover 不可・ロック維持を確認する。
it('on resume settles a timed-out planned call by its journal, never by the lock', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) +
      'write the board',
  );
  const [run] = await parkCalls([
    { callId: 'call-cut', toolName: 'task_create' },
  ]);
  await commands.runCommand({
    commandId: run!.commandId,
    kind: 'board_write',
    args: { subject: 'x', description: 'y' },
    executionCallId: 'call-cut',
    closing: false,
  });
  await createManagedHarnessHandle(session).markCommandWaitTimeout();
  expect(commands.command(run!.commandId)?.run.delivery?.state).toBe('planned');

  await createTurn().resumeCommandWaitRuns(
    [run!],
    false,
    'model',
    new AbortController().signal,
  );
  const answered = await journaledResults();
  expect(answered).toContain('was not sent and nothing happened');
  expect(answered).not.toContain(SESSION_COMMAND_LEADER_UNANSWERING_TEXT);
  expect(commands.command(run!.commandId)?.run.delivery?.state).toBe(
    'cancelled',
  );
  // The relay can no longer hand over a command whose wait has ended.
  // 待機が終わったコマンドを、リレーはもう引き渡せない。
  await expect(commands.handover(run!.commandId, PARENT)).rejects.toThrow(
    /cannot be handed/,
  );
  const settled = await runnableCheckpoint();
  expect(settled.continuation.phase).toBe('model_output_committed');
  expect(settled.commandLock).toEqual({ turnId: 'prompt' });
  // The lock still holds for the Turn's next call.
  // ターンの次の呼び出しに対しては、ロックは引き続き有効。
  const next = await execute(createTurn(), [
    call({ status: 'pending' }, 'call-next', 'task_list'),
  ]);
  expect(texts(next)).toContain(SESSION_COMMAND_LEADER_UNANSWERING_TEXT);
  expect(commands.command(commandIdOf('call-next'))).toBeUndefined();
});

// 【補足】上と同じ状況で、こちらはリーダーへ引き渡し済み（handover）の場合。
// 配送されたかもしれないので unknown として決着させ、「届いたが返答が来ない」と答える（ロック文言ではない）。
it('on resume settles a timed-out handed-over call as unknown, never by the lock', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) +
      'write the board',
  );
  const [run] = await parkCalls([
    { callId: 'call-cut', toolName: 'task_create' },
  ]);
  await commands.runCommand({
    commandId: run!.commandId,
    kind: 'board_write',
    args: { subject: 'x', description: 'y' },
    executionCallId: 'call-cut',
    closing: false,
  });
  await commands.handover(run!.commandId, PARENT);
  await createManagedHarnessHandle(session).markCommandWaitTimeout();

  await createTurn().resumeCommandWaitRuns(
    [run!],
    false,
    'model',
    new AbortController().signal,
  );
  const answered = await journaledResults();
  expect(answered).toContain(
    'reached the leader, but its reply did not arrive',
  );
  expect(answered).not.toContain(SESSION_COMMAND_LEADER_UNANSWERING_TEXT);
  expect(commands.command(run!.commandId)?.run.delivery?.state).toBe('unknown');
  expect((await runnableCheckpoint()).continuation.phase).toBe(
    'model_output_committed',
  );
});

// The owner died after the settle but before the call's own answer: the
// journal already says unknown, and that evidence is the call's answer.
// オーナーが決着（settle）の後、呼び出しへの回答を書く前に死んだ場合。ジャーナルはすでに unknown を
// 示しており、その証跡がそのまま呼び出しへの回答になる。
it('on resume answers a timed-out call settled before its answer from the settled state', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) +
      'write the board',
  );
  const [run] = await parkCalls([
    { callId: 'call-cut', toolName: 'task_create' },
  ]);
  await commands.runCommand({
    commandId: run!.commandId,
    kind: 'board_write',
    args: { subject: 'x', description: 'y' },
    executionCallId: 'call-cut',
    closing: false,
  });
  await commands.handover(run!.commandId, PARENT);
  await createManagedHarnessHandle(session).markCommandWaitTimeout();
  await commands.settle(run!.commandId, 'unknown');

  await createTurn().resumeCommandWaitRuns(
    [run!],
    false,
    'model',
    new AbortController().signal,
  );
  const answered = await journaledResults();
  expect(answered).toContain("The command's outcome is unknown");
  expect(answered).not.toContain(SESSION_COMMAND_LEADER_UNANSWERING_TEXT);
});

// The owner settled and answered the timed-out call, then died before the
// fold; the relay's late reply moved the entry from unknown to accepted.
// The call read the unknown answer, never the reply, so recovery only
// folds it: a timed-out call is never consumed.
//
// 日本語
// オーナーがタイムアウトした呼び出しを決着させて回答まで書いた後、fold の前に死んだ。その後リレーの
// 遅れた返答がエントリを unknown から accepted に進めた。呼び出しが読んだのは unknown の回答であって
// 返答ではないので、回復処理は fold するだけ。タイムアウトした呼び出しが consumed になることはない。
// 【補足】sink.write で「unknown の回答がジャーナル済み」の状態を手で作っている。もし回復処理が
// 遅れた返答（Task #1 created）をモデルに渡すと、モデルは同じ呼び出しに 2 つの異なる回答を見ることになる。
it('on resume never consumes a timed-out call that was answered before a late reply', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) +
      'write the board',
  );
  const [run] = await parkCalls([
    { callId: 'call-cut', toolName: 'task_create' },
  ]);
  await commands.runCommand({
    commandId: run!.commandId,
    kind: 'board_write',
    args: { subject: 'x', description: 'y' },
    executionCallId: 'call-cut',
    closing: false,
  });
  await commands.handover(run!.commandId, PARENT);
  await createManagedHarnessHandle(session).markCommandWaitTimeout();
  await commands.settle(run!.commandId, 'unknown');
  await session.sink.write({
    uuid: randomUUID(),
    parentUuid: null,
    sessionId: sessionKey.sessionId,
    timestamp: new Date().toISOString(),
    model: 'model',
    type: 'tool_result',
    cwd: rootDir,
    version: 'test',
    daemonPromptId: 'prompt',
    message: {
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'call-cut',
            name: 'task_create',
            response: { error: sessionCommandEvidenceText('accepting') },
          },
        },
      ],
    },
  });
  await commands.answered(run!.commandId, {
    outcome: 'answered',
    text: 'Task #1 created: "x".',
  });
  expect(commands.command(run!.commandId)?.run.delivery?.state).toBe(
    'accepted',
  );

  await createTurn().resumeCommandWaitRuns(
    [run!],
    false,
    'model',
    new AbortController().signal,
  );
  expect(commands.command(run!.commandId)?.run.delivery?.state).toBe(
    'accepted',
  );
  const answered = await journaledResults();
  expect(answered).not.toContain('Task #1 created');
  expect((await runnableCheckpoint()).continuation.phase).toBe(
    'model_output_committed',
  );
});

// The unlocked arms keep the same rule: a cancelled owner settled and
// answered the call as unknown, then died before the fold; the late reply
// moved the entry to accepted. The resumed wait folds the journaled
// answer and leaves the entry unconsumed — the call never read the reply.
//
// 日本語
// ロックのない経路でも同じ規則を守る。中断されたオーナーが呼び出しを unknown として決着させて回答し、
// fold の前に死んだ。遅れた返答がエントリを accepted に進めた。再開した待機はジャーナル済みの回答を
// fold し、エントリは未消費のまま残す ── 呼び出しは返答を読んでいないから。
// 【補足】markCommandWaitTimeout を呼ばない（ロックなし）点が直前のテストとの違い。
// 再開時の signal が生きている場合と中断済みの場合の両方で確認する。
it.each([
  ['a live', false],
  ['a cancelled', true],
] as const)(
  'on resume under %s signal never consumes a reply that landed after the call was answered',
  async (_label, aborted) => {
    await seedFirstInput(
      teamMemberPreamble({ name: 'alice', teamName: 'review' }) +
        'write the board',
    );
    const [run] = await parkCalls([
      { callId: 'call-cut', toolName: 'task_create' },
    ]);
    await commands.runCommand({
      commandId: run!.commandId,
      kind: 'board_write',
      args: { subject: 'x', description: 'y' },
      executionCallId: 'call-cut',
      closing: false,
    });
    await commands.handover(run!.commandId, PARENT);
    await commands.settle(run!.commandId, 'unknown');
    await session.sink.write({
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: sessionKey.sessionId,
      timestamp: new Date().toISOString(),
      model: 'model',
      type: 'tool_result',
      cwd: rootDir,
      version: 'test',
      daemonPromptId: 'prompt',
      message: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call-cut',
              name: 'task_create',
              response: { error: sessionCommandEvidenceText('accepting') },
            },
          },
        ],
      },
    });
    await commands.answered(run!.commandId, {
      outcome: 'answered',
      text: 'Task #1 created: "x".',
    });

    const signal = new AbortController();
    if (aborted) signal.abort();
    await createTurn().resumeCommandWaitRuns(
      [run!],
      false,
      'model',
      signal.signal,
    );
    expect(commands.command(run!.commandId)?.run.delivery?.state).toBe(
      'accepted',
    );
    expect(await journaledResults()).not.toContain('Task #1 created');
    expect((await runnableCheckpoint()).continuation.phase).toBe(
      'model_output_committed',
    );
  },
);

// In one batch the timed-out call answers by its journal while the call
// the lock refused before it sent anything answers the fixed text, as
// the live arm would have.
// 1 つのバッチの中で、タイムアウトした呼び出しはジャーナルに基づいて答え、ロックにより何も送る前に
// 拒否された呼び出しは、ライブ経路と同じく固定文言で答える。
it('on resume answers a locked batch call that never sent with the leader-unanswering text', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) +
      'write the board twice',
  );
  const runs = await parkCalls([
    { callId: 'call-cut', toolName: 'task_create' },
    { callId: 'call-held', toolName: 'task_list' },
  ]);
  await commands.runCommand({
    commandId: runs[0]!.commandId,
    kind: 'board_write',
    args: { subject: 'x', description: 'y' },
    executionCallId: 'call-cut',
    closing: false,
  });
  await commands.handover(runs[0]!.commandId, PARENT);
  await createManagedHarnessHandle(session).markCommandWaitTimeout();

  await createTurn().resumeCommandWaitRuns(
    runs,
    false,
    'model',
    new AbortController().signal,
  );
  const results = (await session.sink.project())
    .filter(
      (entry) =>
        entry.daemonPromptId === 'prompt' && entry.type === 'tool_result',
    )
    .map((entry) => JSON.stringify(entry.message?.parts ?? []));
  const cut = results.find((each) => each.includes('call-cut'));
  const held = results.find((each) => each.includes('call-held'));
  expect(cut).toContain('reached the leader, but its reply did not arrive');
  expect(held).toContain(SESSION_COMMAND_LEADER_UNANSWERING_TEXT);
  expect(commands.command(runs[1]!.commandId)).toBeUndefined();
});

// A re-driven batch names the timed-out call again: its outbound exists,
// so the lock does not speak for it — its journal does.
// 再実行（re-drive）されたバッチはタイムアウトした呼び出しを再び指す。その送信エントリは存在するので、
// 回答の根拠はロックではなくジャーナルになる。
it('answers a re-driven timed-out call by its journal under the lock', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) +
      'write the board',
  );
  const first = execute(createTurn(), [
    call({ subject: 'x', description: 'y' }, 'call-live', 'task_create'),
  ]);
  const commandId = commandIdOf('call-live');
  await vi.waitFor(
    () => {
      expect(commands.command(commandId)).toBeDefined();
    },
    { timeout: 10_000 },
  );
  await commands.handover(commandId, PARENT);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 121_000);
  await first;
  vi.useRealTimers();
  expect(commands.command(commandId)?.run.delivery?.state).toBe('unknown');

  const again = await execute(createTurn(), [
    call({ subject: 'x', description: 'y' }, 'call-live', 'task_create'),
  ]);
  expect(texts(again)).toContain("The command's outcome is unknown");
  expect(texts(again)).not.toContain(SESSION_COMMAND_LEADER_UNANSWERING_TEXT);
});

// The lock is the Turn's, never the wait group's: the Turn's next batch
// parks a fresh group before its refusal folds, and an owner that dies
// in that window must not leave the Turn unlocked.
// ロックはターンのものであって、待機グループ（commandWait）のものではない。ターンの次のバッチは、
// 拒否回答を fold する前に新しいグループを park する。その隙間でオーナーが死んでも、ターンの
// ロックが外れてはならない。
// 【補足】park で commandWait が新しいグループに置き換わっても、commandLock は別フィールドとして残る。
it("keeps the Turn locked when the owner dies between the next batch's park and its refusal", async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) +
      'write the board',
  );
  const first = execute(createTurn(), [
    call({ subject: 'x', description: 'y' }, 'call-live', 'task_create'),
  ]);
  const commandId = commandIdOf('call-live');
  await vi.waitFor(
    () => {
      expect(commands.command(commandId)).toBeDefined();
    },
    { timeout: 10_000 },
  );
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 121_000);
  await first;
  vi.useRealTimers();

  const runs = await parkCalls([
    { callId: 'call-parked', toolName: 'task_list' },
  ]);
  expect((await runnableCheckpoint()).commandLock).toEqual({
    turnId: 'prompt',
  });
  await createTurn().resumeCommandWaitRuns(
    runs,
    false,
    'model',
    new AbortController().signal,
  );
  expect(await journaledResults()).toContain(
    SESSION_COMMAND_LEADER_UNANSWERING_TEXT,
  );
  expect(commands.command(runs[0]!.commandId)).toBeUndefined();
  const next = await execute(createTurn(), [
    call({ status: 'pending' }, 'call-next', 'task_list'),
  ]);
  expect(texts(next)).toContain(SESSION_COMMAND_LEADER_UNANSWERING_TEXT);
  expect(commands.command(commandIdOf('call-next'))).toBeUndefined();
});

// Ordinary Runtime work of the same Turn clears the wait group; a
// takeover after it must still find the Turn locked.
// 同じターンの通常のランタイム作業（ここでは read_file）は待機グループを消去する。その後に引き継いだ
// オーナーも、ターンがロックされていることを見つけなければならない。
// 【補足】手順: タイムアウトでロック → commitAwaitRuntime（ランタイム待機へ移行、commandWait は null に）→
// replaceActivation（オーナー交代）→ 後継がランタイム結果を消費 → それでも commandLock が残っていること。
it('keeps the Turn locked across Runtime work and a takeover after it', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) +
      'write the board',
  );
  const first = execute(createTurn(), [
    call({ subject: 'x', description: 'y' }, 'call-live', 'task_create'),
  ]);
  const commandId = commandIdOf('call-live');
  await vi.waitFor(
    () => {
      expect(commands.command(commandId)).toBeDefined();
    },
    { timeout: 10_000 },
  );
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 121_000);
  await first;
  vi.useRealTimers();

  const routeRef = await session.resources.publish(
    'managed-route',
    Buffer.from('{"model":"model"}', 'utf8'),
  );
  await createManagedHarnessHandle(session).commitAwaitRuntime({
    functionCallId: 'call-read',
    toolName: 'read_file',
    executionCallId: 'ex-read',
    invocationBindingId: 'bind-read',
    capabilityVersion: 'cap-1',
    policyVersion: 'pol-1',
    mediaVersion: null,
    modelMessageId: 'assistant-read',
    partIndex: 0,
    ordinal: 0,
    inputDigest: createHash('sha256').update('{}').digest('hex'),
    progressCursor: null,
    attemptId: 'assistant-read',
    routeRef,
  });
  expect((await runnableCheckpoint()).commandWait).toBeNull();
  await session.replaceActivation();
  const successor = createManagedHarnessHandle(session);
  await successor.resolveAwaitRuntime('ex-read', routeRef);
  await successor.consumeRuntimeResults();
  expect((await runnableCheckpoint()).commandLock).toEqual({
    turnId: 'prompt',
  });

  const next = await execute(createTurn(), [
    call({ status: 'pending' }, 'call-next', 'task_list'),
  ]);
  expect(texts(next)).toContain(SESSION_COMMAND_LEADER_UNANSWERING_TEXT);
  expect(commands.command(commandIdOf('call-next'))).toBeUndefined();
});

// The load routes answer an interrupted Turn's owed calls before they
// read its round. A member's board call shares the team tools' names,
// but once its outbound committed it is a command: its journal answers
// it — cancelled, so the relay can no longer deliver it — never the
// "never ran" text a team call that committed nothing gets.
//
// 日本語
// ロード系ルート（セッション読み込み時の処理）は、中断されたターンのラウンドを読む前に、その未回答の
// 呼び出しに答える。メンバーのボード呼び出しはチームツールと同じ名前を持つが、送信エントリがコミット済み
// ならそれはコマンドであり、ジャーナルに基づいて答える ── cancelled にしてリレーが配送できなくする ──
// 何もコミットしなかったチーム呼び出しが受け取る「実行されなかった（never ran）」文言では答えない。
// 【補足】answerResumedTurnCalls は ./hosted-runtime-recovery.ts の関数。assistant 記録（functionCall）だけが
// ジャーナルにあり tool_result が無い呼び出しを探して回答を補う。planned なら未送信、引き渡し済みなら unknown。
// 2 回目の呼び出しで回答が増えない（冪等）ことも確認する。
it.each([
  ['planned', 'was not sent and nothing happened', 'cancelled'],
  ['accepting', 'reached the leader, but its reply did not arrive', 'unknown'],
] as const)(
  'answers an interrupted %s member command by its journal on a resumed load',
  async (handedOver, text, settled) => {
    await seedFirstInput(
      teamMemberPreamble({ name: 'alice', teamName: 'review' }) +
        'write the board',
    );
    const args = { subject: 'x', description: 'y' };
    await session.sink.write({
      uuid: 'assistant-cut',
      parentUuid: null,
      sessionId: sessionKey.sessionId,
      timestamp: new Date().toISOString(),
      model: 'model',
      type: 'assistant',
      cwd: rootDir,
      version: 'test',
      daemonPromptId: 'prompt',
      message: {
        role: 'model',
        parts: [
          { functionCall: { id: 'call-cut', name: 'task_create', args } },
        ],
      },
    });
    const commandId = commandIdOf('call-cut');
    await commands.runCommand({
      commandId,
      kind: 'board_write',
      args,
      executionCallId: 'call-cut',
      closing: false,
    });
    if (handedOver === 'accepting') await commands.handover(commandId, PARENT);

    const answered = await answerResumedTurnCalls({
      session,
      sessionId: sessionKey.sessionId,
      cwd: rootDir,
      promptId: 'prompt',
      children,
      commands,
    });
    expect(answered).toBe(1);
    const results = await journaledResults();
    expect(results).toContain(text);
    expect(results).not.toContain('The tool call never ran');
    expect(commands.command(commandId)?.run.delivery?.state).toBe(settled);
    // Replayed, the answer stays single.
    // 再実行しても、回答は 1 件のまま。
    await answerResumedTurnCalls({
      session,
      sessionId: sessionKey.sessionId,
      cwd: rootDir,
      promptId: 'prompt',
      children,
      commands,
    });
    expect(
      (await session.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === 'prompt' && entry.type === 'tool_result',
      ),
    ).toHaveLength(1);
  },
);

// A cancelled takeover of a Turn parked on a command wait owes its runs
// the recovery cancel's journal answers and fold: a plain settle would
// leave the checkpoint parked and refuse the next Turn's model start.
// コマンド待機で park されたターンの引き継ぎが中断された場合、その待機ランには回復用キャンセル処理による
// ジャーナル回答と fold が必要。単純な決着（plain settle）では checkpoint が park されたまま残り、
// 次のターンのモデル開始が拒否されてしまう。
// 【補足】parkNeedsNoRuntimeSettlement（./hosted-harness-session.ts）が false を返す
// ＝「単純決着で済ませてはいけない」と判定されることを確認する。
it('routes a parked command wait to the recovery cancel, never the plain settle', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) +
      'write the board',
  );
  await parkCalls([{ callId: 'call-cut', toolName: 'task_create' }]);
  await expect(parkNeedsNoRuntimeSettlement(session)).resolves.toBe(false);
});

// A budget refusal is a normal local answer, so it owes the parked wait
// its fold: a durable wait left behind turns the Turn's next call into a
// recovery fault instead of the same local refusal.
// 予算（budget）による拒否は通常のローカル回答なので、park された待機を fold する義務がある。
// 永続的な待機が残ったままだと、ターンの次の呼び出しが同じローカル拒否ではなく回復障害になってしまう。
// 【補足】1 ランあたりのコマンド数には上限（ここでは 256 件）がある。上限到達後は budget_exhausted で
// 拒否されるが、そのとき checkpoint を model_output_committed まで進めておかないと次の呼び出しが壊れる。
// 256 件の投入に時間がかかるため、遅いホストではタイムアウトを延ばしている（isSlowTestHost）。
it(
  'folds the parked wait on a budget refusal, so the next call refuses the same way',
  async () => {
    await seedFirstInput(
      teamMemberPreamble({ name: 'alice', teamName: 'review' }) +
        'write the board forever',
    );
    // Mint the per-run budget by hand: a direct count of outbound records
    // is the rule's own evidence.
    // ラン単位の予算を手作業で使い切る。送信記録を直接数えることが、この規則そのものの根拠になる。
    for (let index = 0; index < 256; index += 1) {
      await commands.runCommand({
        commandId: commandIdOf(`budget-seed-${index}`),
        kind: 'board_read',
        args: { filter: 'all' },
        executionCallId: `budget-seed-${index}`,
        closing: false,
      });
    }
    const parts = await execute(createTurn(), [
      call({ subject: 'x', description: 'y' }, 'call-over', 'task_create'),
    ]);
    expect(texts(parts)).toContain('budget_exhausted');
    const folded = await session.authority.harnessRunAuthorization();
    if (folded.status !== 'runnable')
      throw new Error(`expected runnable, got ${folded.status}`);
    expect(folded.checkpoint.continuation.phase).toBe('model_output_committed');
    // The Turn's next call meets the same local refusal, never a recovery
    // fault from its own durable wait.
    // ターンの次の呼び出しも同じローカル拒否を受け、自分の永続待機に起因する回復障害にはならない。
    const again = await execute(createTurn(), [
      call({ subject: 'x', description: 'y' }, 'call-over-2', 'task_create'),
    ]);
    expect(texts(again)).toContain('budget_exhausted');
  },
  isSlowTestHost() ? 120_000 : 60_000,
);

// 【補足】以降の (b3c) 系テストはメンバー間メッセージの検証。
// メンバーの send_message は `to` にメンバー名・"*"（他の全メンバー）・"parent"（リーダー）を取れる
// 拡張版スキーマで宣言されることを確認する。
it('declares the widened send_message beside the member tools (b3c)', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) + 'sync with bob',
  );
  const tools = await createTurn().declarations(new AbortController().signal);
  const sendMessage = tools.filter((tool) => tool.name === 'send_message');
  expect(sendMessage).toHaveLength(1);
  expect(sendMessage[0]!.parametersJsonSchema).toMatchObject({
    type: 'object',
    properties: {
      to: {
        type: 'string',
        description:
          'A member name, "*" for every other member, or "parent" for the team leader.',
      },
    },
    required: ['to', 'message'],
    additionalProperties: false,
  });
  // The address is free-form member addressing, never an enum (R1-5).
  // 宛先は自由形式のメンバー指定で、enum（列挙）にはしない（R1-5）。
  // 【補足】メンバー名は実行時に決まるため、スキーマで値を固定しない。
  const schema = sendMessage[0]!.parametersJsonSchema as {
    properties: { to: unknown };
  };
  expect(schema.properties.to).toEqual({
    type: 'string',
    description:
      'A member name, "*" for every other member, or "parent" for the team leader.',
  });
});

// 【補足】チームメンバーでない普通の子エージェントでは、従来どおり to は 'parent' だけの enum になる。
it('keeps the parent-only send_message of a plain child (b3c)', async () => {
  await seedFirstInput('fix the fence');
  const tools = await createTurn().declarations(new AbortController().signal);
  const sendMessage = tools.filter((tool) => tool.name === 'send_message');
  expect(sendMessage).toHaveLength(1);
  expect(sendMessage[0]!.parametersJsonSchema).toMatchObject({
    properties: { to: { enum: ['parent'] } },
  });
});

// 【補足】メンバー宛てメッセージは session_message ではなくコマンドチャネル（kind='member_message'）で
// リーダー経由で送られ、checkpoint には send_message というツール名で記録されることを確認する。
it('rides a member message through the command channel (b3c)', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) + 'sync with bob',
  );
  const turn = createTurn();
  const running = execute(turn, [
    call({ to: 'bob', message: 'sync at noon' }, 'call-msg-1', 'send_message'),
  ]);
  const commandId = commandIdOf('call-msg-1');
  await vi.waitFor(
    () => {
      expect(commands.command(commandId)).toBeDefined();
    },
    { timeout: 10_000 },
  );
  expect(commands.command(commandId)).toMatchObject({
    kind: 'member_message',
    direction: 'outbound',
  });
  // The checkpoint names it under its own tool identity, beside board calls.
  // チェックポイントは、ボード系呼び出しと並べて、この呼び出しを自分自身のツール名で記録する。
  const authority = await session.authority.harnessRunAuthorization();
  if (authority.status !== 'runnable')
    throw new Error(`expected runnable, got ${authority.status}`);
  expect(
    authority.checkpoint.commandWait?.runs.map((run) => ({
      commandId: run.commandId,
      toolName: run.toolName,
      functionCallId: run.functionCallId,
    })),
  ).toEqual([
    {
      commandId,
      toolName: 'send_message',
      functionCallId: 'call-msg-1',
    },
  ]);
  await commands.handover(commandId, PARENT);
  await commands.answered(commandId, {
    outcome: 'answered',
    text: 'Message sent to bob.\n- bob: sent.',
  });
  const parts = await running;
  expect(texts(parts)).toContain('Message sent to bob.');
  expect(commands.command(commandId)?.run.delivery?.state).toBe('consumed');
});

// 【補足】自分宛て・"leader"（正しくは "parent"）・宛先なしは、ローカルで即座に拒否し何もコミットしない。
// モデルが正しい指定方法を学べるよう、エラー文で正しい形を案内している。
it('refuses the self-addressed, the leader and the empty addressee locally (b3c)', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) + 'work',
  );
  const parts = await execute(createTurn(), [
    call({ to: 'alice', message: 'hi' }, 'call-self', 'send_message'),
    call({ to: 'leader', message: 'hi' }, 'call-leader', 'send_message'),
    call({ message: 'hi' }, 'call-no-to', 'send_message'),
  ]);
  const text = texts(parts);
  expect(text).toContain(
    'A member cannot send a message to itself (\\"alice\\").',
  );
  expect(text).toContain(
    'A member messages its leader with send_message with to \\"parent\\", not \\"leader\\".',
  );
  expect(text).toContain(
    'Hosted send_message requires \\"to\\": \\"parent\\" for the team leader, a member name, or \\"*\\" for every other member.',
  );
  // Nothing committed anything: no command outbox, no message outbox.
  // 何もコミットされていない。コマンドの送信箱にも、メッセージの送信箱にも記録はない。
  expect(
    session.authority.extensionRecordsInDomain('session_command'),
  ).toHaveLength(0);
  expect(
    session.authority.extensionRecordsInDomain('session_message'),
  ).toHaveLength(0);
});

// 【補足】メンバー宛てメッセージもコマンドの一種なので、シェル実行など Workspace 作業と同じバッチには入れられない。
it('refuses a member message sharing its batch with Workspace work (b3c)', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) + 'work',
  );
  const parts = await execute(createTurn(), [
    call({ to: 'bob', message: 'hi' }, 'call-msg-sb', 'send_message'),
    call({ command: 'echo hi' }, 'call-shell', 'run_shell_command'),
  ]);
  expect(texts(parts)).toContain(
    'Hosted send_message to a member cannot share a batch with Workspace or Runtime calls',
  );
  expect(commands.command(commandIdOf('call-msg-sb'))).toBeUndefined();
});

// 【補足】メンバーメッセージ本文は 32KiB（32768 バイト）のラッパー予算に制限される。33KiB は拒否。
it('bounds a member message with the member-message wrapper budget (b3c)', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) + 'work',
  );
  const parts = await execute(createTurn(), [
    call(
      { to: 'bob', message: 'x'.repeat(33 * 1024) },
      'call-big',
      'send_message',
    ),
  ]);
  expect(texts(parts)).toContain('too long for a member message');
  expect(commands.command(commandIdOf('call-big'))).toBeUndefined();
});

it.each([
  [
    'bob',
    'Hosted send_message to a member exceeds the 65536-byte inline Session Store limit once encoded (byte_limit) although it fits the 32768-byte member wrapper; shorten escape-dense content and retry.',
  ],
  [
    '*',
    'Hosted send_message to a member exceeds the 65536-byte inline Session Store limit once encoded (byte_limit) although it fits the 32768-byte member wrapper; shorten escape-dense content and retry.',
  ],
  [
    'parent',
    'Hosted send_message exceeds the 65536-byte inline Session Store limit once encoded (byte_limit); shorten the message or other arguments and retry.',
  ],
])(
  // 【補足】本文自体は 32768 バイトのラッパー予算内（"aa" 6500 個の JSON 配列 ≒ 32KB）でも、
  // ツール入力として JSON エンコードすると引用符がエスケープされ 65536 バイトのインライン上限を超える。
  // その場合、配送（コマンド/メッセージ記録）を開かずにエラー応答を返し、assistant と tool_result の
  // 2 記録だけがジャーナルに残ることを確認する。宛先が parent の場合は通常メッセージ経路の文言になる。
  'refuses an encoded message overflow to %s without opening a delivery (#14062)',
  async (to, expectedError) => {
    await seedFirstInput(
      teamMemberPreamble({ name: 'alice', teamName: 'review' }) + 'work',
    );
    const message = JSON.stringify(Array.from({ length: 6500 }, () => 'aa'));
    const responses = await execute(createTurn(), [
      call({ to, message }, 'call-dense', 'send_message'),
    ]);
    expect(responses).toEqual([
      expect.objectContaining({
        functionResponse: expect.objectContaining({
          id: 'call-dense',
          name: 'send_message',
          response: expect.objectContaining({
            error: expectedError,
          }),
        }),
      }),
    ]);
    for (const domain of ['session_command', 'session_message'] as const)
      expect(session.authority.extensionRecordsInDomain(domain)).toHaveLength(
        0,
      );
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    const history = await session.sink.project();
    expect(history.map((record) => record.type)).toEqual([
      'assistant',
      'tool_result',
    ]);
    expect(history[1].message?.parts).toEqual([
      { functionResponse: responses[0].functionResponse },
    ]);
  },
);

// These direct-call cases isolate domain validation; the suite's permissive
// transcript predicate does not prove that a real oversized record fits.
// これらの直接呼び出しケースはドメイン側の検証だけを切り出したもの。このスイートの messageFitsInline は
// 常に true を返す緩い判定なので、実際に巨大な記録が収まることを証明するものではない。
// 【補足】ちょうど 65536 バイトの ASCII はエンコード後の上限（byte_limit）で、65537 バイトや
// 3 バイト文字 '中' × 21846（= 65538 バイト）は本文の UTF-8 バイト数上限で拒否される。
it.each([
  ['x'.repeat(65_536), 'once encoded (byte_limit)'],
  ['x'.repeat(65_537), 'message exceeds 65536 bytes.'],
  ['中'.repeat(21_846), 'message exceeds 65536 bytes.'],
])(
  'bounds member-to-parent UTF-8 content (#14062)',
  async (message, reason) => {
    await seedFirstInput(
      teamMemberPreamble({ name: 'alice', teamName: 'review' }) + 'work',
    );
    const responses = await execute(createTurn(), [
      call({ to: 'parent', message }, 'call-raw', 'send_message'),
    ]);
    expect(texts(responses)).toContain(reason);
    expect(
      session.authority.extensionRecordsInDomain('session_message'),
    ).toHaveLength(0);
  },
);

// 【補足】宛先の誤り（自分宛て）とサイズ超過が同時にある場合、より具体的な宛先エラーを優先して返す。
it('preserves a recipient refusal when encoding also overflows (#14062)', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) + 'work',
  );
  const responses = await execute(createTurn(), [
    call(
      { to: 'alice', message: '"'.repeat(20_000) },
      'call-self-dense',
      'send_message',
    ),
  ]);
  expect(texts(responses)).toContain(
    'A member cannot send a message to itself',
  );
  expect(texts(responses)).not.toContain('once encoded');
});

// 【補足】バッチの 1 件が超過していれば、同じバッチの他のコマンド（task_list）も含めて、どのコマンドも
// 開始せずに全体を拒否する。各呼び出しには個別の ID で応答し、後者には「バッチ内の別の呼び出しが原因」と伝える。
it('refuses an initial command batch before opening any commands (#14062)', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) + 'work',
  );
  const responses = await execute(createTurn(), [
    call({ to: 'bob', message: '"'.repeat(20_000) }, 'dense', 'send_message'),
    call({}, 'board', 'task_list'),
  ]);
  expect(responses.map((part) => part.functionResponse?.id)).toEqual([
    'dense',
    'board',
  ]);
  expect(texts(responses)).toContain('another call in the batch');
  expect(
    session.authority.extensionRecordsInDomain('session_command'),
  ).toHaveLength(0);
});

// 【補足】プランモード中（リーダーがプランを承認するまで）は他メンバーへのメッセージを拒否する。
// ただしリーダー（parent）宛ては許可される（下の R1-5 のテスト参照）。
it('refuses member messages in plan mode while the leader stays open (b3c)', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }, true) + 'work',
  );
  const parts = await execute(createTurn('prompt', true), [
    call({ to: 'bob', message: 'hi' }, 'call-plan-msg', 'send_message'),
  ]);
  expect(texts(parts)).toContain(
    'in plan mode until the leader approves its plan',
  );
  expect(commands.command(commandIdOf('call-plan-msg'))).toBeUndefined();
});

// 【補足】メンバーでも to: "parent" はコマンドチャネルではなく通常のメッセージ経路（session_message）で送る。
// リーダーの返答を待たずに即座に「配送待ち」と答えられる。
it('keeps to "parent" on the plain message lane (b3c)', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) + 'work',
  );
  const parts = await execute(createTurn(), [
    call(
      { to: 'parent', message: 'which task is mine?' },
      'call-parent',
      'send_message',
    ),
  ]);
  expect(texts(parts)).toContain('queued for delivery to the parent agent');
  const messages =
    session.authority.extensionRecordsInDomain('session_message');
  expect(messages).toHaveLength(1);
  expect(
    session.authority.extensionRecordsInDomain('session_command'),
  ).toHaveLength(0);
});

// 【補足】大文字の "Parent" も大小文字を無視して parent として扱う（メンバー名 "Parent" と誤解しない）。
it('routes a capitalized "Parent" to the plain message lane (R1-2)', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) + 'work',
  );
  const parts = await execute(createTurn(), [
    call(
      { to: 'Parent', message: 'which task is mine?' },
      'call-parent-fold',
      'send_message',
    ),
  ]);
  expect(texts(parts)).toContain('queued for delivery to the parent agent');
  expect(
    session.authority.extensionRecordsInDomain('session_message'),
  ).toHaveLength(1);
  expect(
    session.authority.extensionRecordsInDomain('session_command'),
  ).toHaveLength(0);
});

// 【補足】メンバーの send_message に未対応のキー（task_id）が含まれていたら、普通の子向けの説明
// （親にしか送れない）ではなく、メンバー向けの正しい形を案内するエラーで答える。
it('answers an unsupported key on the member send_message with its member form (R1-4)', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) + 'work',
  );
  const parts = await execute(createTurn(), [
    call(
      { to: 'bob', message: 'hi', task_id: 'task-1' },
      'call-extra-key',
      'send_message',
    ),
  ]);
  const text = texts(parts);
  expect(text).toContain('A member send_message takes only a member');
  expect(text).not.toContain('messages only its parent');
  expect(
    session.authority.extensionRecordsInDomain('session_command'),
  ).toHaveLength(0);
  expect(
    session.authority.extensionRecordsInDomain('session_message'),
  ).toHaveLength(0);
});

// 【補足】ボード系コマンドとメンバー宛てメッセージは、どちらもコマンドなので同じバッチに同居できる。
// checkpoint は 2 件をまとめて記録し、送信は 1 件目の返答を受けてから 2 件目、と順番に進むことを確認する。
it('shares a batch of board commands with a member send_message (R1-4)', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) + 'work',
  );
  const running = execute(createTurn(), [
    call({ subject: 'x', description: 'y' }, 'call-c1', 'task_create'),
    call({ to: 'bob', message: 'hi' }, 'call-m1', 'send_message'),
  ]);
  const createId = commandIdOf('call-c1');
  const messageId = commandIdOf('call-m1');
  await vi.waitFor(
    () => {
      expect(commands.command(createId)).toBeDefined();
    },
    { timeout: 10_000 },
  );
  // The park named the whole batch before the first call ran; the
  // sibling's own outbox lands when its turn comes.
  // park は最初の呼び出しが走る前にバッチ全体を記録した。2 件目の送信エントリは、その順番が来たときに書かれる。
  const authority = await session.authority.harnessRunAuthorization();
  if (authority.status !== 'runnable')
    throw new Error(`expected runnable, got ${authority.status}`);
  expect(
    authority.checkpoint.commandWait?.runs.map((run) => run.toolName),
  ).toEqual(['task_create', 'send_message']);
  await commands.handover(createId, PARENT);
  await commands.answered(createId, {
    outcome: 'answered',
    text: 'Task #1 created: "x".',
  });
  await vi.waitFor(
    () => {
      expect(commands.command(messageId)).toBeDefined();
    },
    { timeout: 10_000 },
  );
  expect(commands.command(messageId)?.kind).toBe('member_message');
  await commands.handover(messageId, PARENT);
  await commands.answered(messageId, {
    outcome: 'answered',
    text: 'Message sent to bob.\n- bob: sent.',
  });
  const text = texts(await running);
  expect(text).not.toContain('cannot share a batch');
  expect(text).toContain('Task #1 created');
  expect(text).toContain('Message sent to bob.');
});

// 【補足】プランモード中でもリーダー（parent）宛ては通常経路で送れる（相談の手段を塞がない）。
it('keeps to "parent" on the plain lane in plan mode (R1-5)', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }, true) + 'work',
  );
  const parts = await execute(createTurn('prompt', true), [
    call(
      { to: 'parent', message: 'which task is mine?' },
      'call-plan-parent',
      'send_message',
    ),
  ]);
  expect(texts(parts)).toContain('queued for delivery to the parent agent');
  expect(
    session.authority.extensionRecordsInDomain('session_message'),
  ).toHaveLength(1);
  expect(
    session.authority.extensionRecordsInDomain('session_command'),
  ).toHaveLength(0);
});

// 【補足】ブロードキャスト宛先 "*" もコマンドチャネル（member_message）で送り、リーダーが各メンバーへ配る。
it('rides a broadcast address through the command channel (R1-5)', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) + 'work',
  );
  const running = execute(createTurn(), [
    call({ to: '*', message: 'sync at noon' }, 'call-star', 'send_message'),
  ]);
  const commandId = commandIdOf('call-star');
  await vi.waitFor(
    () => {
      expect(commands.command(commandId)).toBeDefined();
    },
    { timeout: 10_000 },
  );
  expect(commands.command(commandId)?.kind).toBe('member_message');
  expect(
    session.authority.extensionRecordsInDomain('session_message'),
  ).toHaveLength(0);
  await commands.handover(commandId, PARENT);
  await commands.answered(commandId, {
    outcome: 'answered',
    text: 'Message sent to every other member of team "review".\n- bob: sent.',
  });
  await running;
  expect(commands.command(commandId)?.run.delivery?.state).toBe('consumed');
});

// 【補足】空の本文はローカルで拒否し、コマンドを作らない。
it('refuses a member message with an empty text locally (R1-5)', async () => {
  await seedFirstInput(
    teamMemberPreamble({ name: 'alice', teamName: 'review' }) + 'work',
  );
  const parts = await execute(createTurn(), [
    call({ to: 'bob', message: '' }, 'call-empty', 'send_message'),
  ]);
  expect(texts(parts)).toContain(
    'Hosted send_message requires a nonempty message.',
  );
  expect(commands.command(commandIdOf('call-empty'))).toBeUndefined();
});
