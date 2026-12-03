/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: HostedWorkspaceToolTurn（./hosted-workspace-tool-turn.ts）のうち、
// 子エージェント（サブエージェント）を起動する `agent` ツールの振る舞いを検証するテスト。
// 主な検証観点:
// - ツール宣言: ルートにだけ agent を出す／isolation（worktree / snapshot）は対応ホストでだけ宣言する／
//   公開（public）スコープでは agent 以外のオーケストレーション系ツールを出さない。
// - 起動（launch）: 引数検証、子ランの受理（admit）記録、フォアグラウンド待機とバックグラウンド起動、
//   中断（AbortSignal）時の扱い、マウント（Broker.acquire）の取り方、フックの発火。
// - 永続化と再実行: 同じ callId の再実行で子を二重起動しないこと、ストア障害時は回復処理へ回すこと。
// 子エージェントの永続記録は ./hosted-child-agent-session.ts（HostedChildAgentSession）が管理する。
// 本物のセッションストアを一時ディレクトリに作り、リモートランタイム窓口の Broker だけをモックしている。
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
import { managedExtensionRecordKey } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-projection.js';
import {
  MANAGED_CHILD_LIMITS,
  decodeChildLaunchEnvelope,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import {
  HookEventName,
  HookType,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type { ManagedHookDescriptor } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { HostedHookSession } from './hosted-hook-session.js';
import {
  HostedWorkspaceToolTurn,
  HOSTED_AGENT_TOOL,
  HOSTED_AGENT_WORKTREE_TOOL,
  HOSTED_AGENT_SNAPSHOT_TOOL,
  HOSTED_CHILD_MOUNT_REFUSALS,
  HOSTED_TEAM_AGENT_TOOL,
  HOSTED_TEAM_AGENT_WORKTREE_TOOL,
  HOSTED_TEAM_AGENT_SNAPSHOT_TOOL,
} from './hosted-workspace-tool-turn.js';
import { HostedChildAgentSession } from './hosted-child-agent-session.js';
import { HostedApprovalWaiters } from './hosted-tool-approval.js';
import {
  enableManagedExecutionDiagnostics,
  parseManagedExecutionEvidence,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-execution-diagnostics.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import {
  hostedShellLaneAttachesChildAgents,
  type HostedWorkspaceToolProfile,
} from './hosted-workspace-profiles.js';
import {
  MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST,
  MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
} from './managed-extension-profile.js';

// H4b: the kind gate admits `child_agent` for real, so this suite runs
// without an enablement mock. The Broker is mocked as in the sibling
// suite: the agent path never dispatches through it, but the turn's
// constructor warms it.
//
// 日本語
// H4b: 種別ゲートは `child_agent` を実際に許可しているので、このスイートは有効化フラグのモックなしで動く。
// Broker は兄弟スイートと同様にモックする。agent の経路が Broker 経由でディスパッチすることはないが、
// ターンのコンストラクタが Broker を warm（事前準備）するため。
// 【補足】vi.hoisted() で vi.mock() より先に評価される共有モック。capabilityDigest はテストごとに
// 書き換えて「ホストがどの拡張機能（capability）を提供しているか」を切り替える。
const broker = vi.hoisted(() => ({
  capabilityDigest: '',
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
  hookControl: vi.fn(),
  authorizeLifecycle: vi.fn().mockResolvedValue(undefined),
}));
// 【補足】HostedWorkspaceBroker を差し替えるモッククラス。acquire/release は呼び出しを記録しつつ
// acquired フラグを更新し、「マウントを保持しているか」を本物らしく表現する。
vi.mock('./hosted-workspace-broker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hosted-workspace-broker.js')>()),
  HostedWorkspaceBroker: class {
    resolveCapabilities = async () => {};
    readonly runtimeSessionId = 'prompt';
    get capabilityDigest() {
      return broker.capabilityDigest;
    }
    acquired = false;
    runtime = {
      bindingId: 'binding',
      generation: '1',
      workspaceGeneration: '1',
    };
    fileHistory = broker.fileHistory;
    warm = broker.warm;
    acquire = async (...args: Parameters<typeof broker.acquire>) => {
      await broker.acquire(...args);
      this.acquired = true;
    };
    prepare = broker.prepare;
    prepareV3 = broker.prepareV3;
    execute = broker.execute;
    executeV3 = broker.executeV3;
    acknowledgeV3 = broker.acknowledgeV3;
    cancel = broker.cancel;
    release = async (...args: Parameters<typeof broker.release>) => {
      await broker.release(...args);
      this.acquired = false;
    };
    registerPublisher = broker.registerPublisher;
    acknowledge = broker.acknowledge;
    hookControl = broker.hookControl;
    authorizeLifecycle = broker.authorizeLifecycle;
  },
}));

// 【補足】beforeEach が毎回作り直す共有状態。consumption はターンが「子の結果を消費予約した」
// childRunId を記録する（queueConsumption コールバックの観測用）。
let root: string;
let session: ManagedSession;
let children: HostedChildAgentSession;
let sessionKey: { tenantId: string; workspaceId: string; sessionId: string };
let consumption: string[];

// 【補足】コンストラクタ第 6 引数（記録がインライン上限に収まるかの判定）のモック。既定は true。
const messageFitsInline = vi.fn<
  ConstructorParameters<typeof HostedWorkspaceToolTurn>[5]
>(() => true);

// 【補足】agent ツールの呼び出し 1 件を組み立てるヘルパー。
function call(
  args: Record<string, unknown>,
  callId = 'call-1',
): ToolCallRequestInfo {
  return {
    name: 'agent',
    callId,
    args,
    isClientInitiated: false,
    prompt_id: 'prompt',
  } as ToolCallRequestInfo;
}

// 【補足】テスト対象ターンを生成する。位置引数が多いので、各テストは必要な位置まで既定値を並べて呼ぶ。
// - depth: 子の入れ子の深さ（0=ルート。1 以上では agent ツールを出さない）
// - hookEvents: 渡すと簡易フックスタブを組み込み、発火したイベント名をこの配列に積む
// - promptName: プロンプト ID（子ランの ID は `${promptName}:${callId}` になる）
// - hooksMountHeld: フック側がすでにマウントを保持しているか
// - childWorkspaces / childSnapshots: ホストが isolation の worktree / snapshot を提供するか
// - attachChildAgents: 子エージェント機能（childAgents）を組み込むか
// - hooksSession: 本物の HostedHookSession を使う場合に渡す
// - profile: ツールプロファイル（既定はチームリーダー用。'hosted-workspace-shell/1' は通常シェル）
// - publicChildren: 公開スコープ（agent だけを出す制限モード）か
// - launchEnabled: 起動のたびに再確認されるデプロイ側の有効化ゲート
// - extensionExtras: 拡張エージェント・MCP・フック等の追加依存
// snapshot コールバックは、子に引き継ぐモデル設定などのスナップショットを返す簡易版。
function createTurn(
  depth = 0,
  hookEvents?: string[],
  promptName = 'prompt',
  hooksMountHeld = false,
  childWorkspaces = false,
  attachChildAgents = true,
  hooksSession?: HostedHookSession,
  profile: HostedWorkspaceToolProfile = 'hosted-workspace-team-lead/1',
  childSnapshots = false,
  publicChildren = false,
  launchEnabled: () => boolean = () => true,
  extensionExtras: Pick<
    NonNullable<ConstructorParameters<typeof HostedWorkspaceToolTurn>[9]>,
    'extensionAgents' | 'extensionConfig' | 'mcp' | 'hooks' | 'clientFiles'
  > = {},
): HostedWorkspaceToolTurn {
  return new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    createManagedHarnessHandle(session),
    promptName,
    async (type, messageParts, model, identity, diagnostics) => {
      const uuid = identity?.uuid ?? randomUUID();
      await session.sink.write(
        {
          uuid,
          parentUuid: null,
          sessionId: sessionKey.sessionId,
          timestamp: identity?.timestamp ?? new Date().toISOString(),
          model,
          type,
          cwd: root,
          version: 'test',
          daemonPromptId: promptName,
          message: {
            role: type === 'assistant' ? 'model' : 'user',
            parts: messageParts,
          },
        },
        diagnostics,
      );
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
      profile,
      ...(attachChildAgents
        ? {
            childAgents: {
              funnel: children,
              publicChildren,
              launchEnabled,
              snapshot: async (
                sourcePromptId,
                modelId,
                modelRoute,
                extensionAgent,
              ) => ({
                version: extensionAgent ? 2 : 1,
                sourcePromptId,
                modelId,
                modelRoute,
                approvalMode: 'auto-edit',
                approvalRevision: 2,
                modelRevision: 1,
                skillsRef: null,
                ...(extensionAgent ? { extensionAgent } : {}),
              }),
              depth,
              childWorkspaces,
              childSnapshots,
              queueConsumption: (childRunId) => consumption.push(childRunId),
            },
          }
        : {}),
      ...(hookEvents
        ? {
            hooks: {
              broker: new (HostedWorkspaceBroker as unknown as new (
                ...args: unknown[]
              ) => HostedWorkspaceBroker)(
                { baseUrl: 'http://127.0.0.1:1', token: 'test' },
                sessionKey,
                'hook-owner',
              ),
              mountHeld: hooksMountHeld,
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
      ...(hooksSession ? { hooks: hooksSession } : {}),
      ...extensionExtras,
    },
  );
}

// 【補足】agent 呼び出し 1 件だけのバッチを実行し、モデルへ返す応答 Part を得る。
async function executeAgent(
  turn: HostedWorkspaceToolTurn,
  agentCall: ToolCallRequestInfo,
  signal = new AbortController().signal,
): Promise<Part[]> {
  return turn.execute(
    [agentCall],
    [
      {
        functionCall: {
          id: agentCall.callId,
          name: 'agent',
          args: agentCall.args,
        },
      },
    ],
    'model',
    signal,
  );
}

// 【補足】子の受理（acceptance）状態を最初に問い合わせた瞬間に中断（abort）を起こすヘルパー。
// 「子の記録はコミット済みだが、まだ完了待ちの途中」というタイミングでの中断を再現する。
function cancelWhenChildWaits(abort: AbortController): void {
  // Acceptance polling starts only after child admission has committed.
  // 受理状態のポーリングは、子の受理（admission）がコミットされた後にしか始まらない。
  const readAcceptance = children.acceptance.bind(children);
  vi.spyOn(children, 'acceptance').mockImplementationOnce((childRunId) => {
    const acceptance = readAcceptance(childRunId);
    abort.abort();
    return acceptance;
  });
}

beforeEach(async () => {
  vi.resetAllMocks();
  broker.capabilityDigest = '';
  for (const method of [
    broker.warm,
    broker.acquire,
    broker.cancel,
    broker.release,
    broker.acknowledge,
    broker.authorizeLifecycle,
  ])
    method.mockResolvedValue(undefined);
  broker.registerPublisher.mockResolvedValue('1');
  messageFitsInline.mockReturnValue(true);
  root = await mkdtemp(path.join(tmpdir(), 'hosted-agent-turn-'));
  sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: randomUUID(),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  const definitionRef = await resources.publish(
    'managed-definition',
    Buffer.from('{}'),
  );
  const rootSnapshotRef = await resources.publish(
    'managed-root',
    Buffer.from('{}'),
  );
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'transcript.jsonl'),
    sessionId: sessionKey.sessionId,
    sessionKey,
    version: 'test',
    workerId: 'worker',
    activationLeaseDurationMs: 60_000,
    create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
  });
  children = new HostedChildAgentSession(
    { authority: session.authority, resources: session.resources },
    sessionKey,
  );
  // A live turn always holds the harness's before_model checkpoint from
  // its start; commit it here so the tool arms meet the same durable
  // basis the real driver provides.
  // 実行中のターンは開始時点から必ずハーネスの before_model チェックポイントを持っている。
  // ここでそれをコミットしておき、ツールの各経路が本物のドライバーと同じ永続的な前提状態に出会うようにする。
  await createManagedHarnessHandle(session).ensureCheckpoint();
  consumption = [];
});

afterEach(async () => {
  await session?.close();
  await rm(root, { recursive: true, force: true });
});

// 【補足】hostedShellLaneAttachesChildAgents(シェルレーンか, 公開受付で抑止されたか) の真理値表を確認する。
// シェルレーンであり、かつ公開受付で抑止されていない場合だけ子エージェント機能を組み込む。
it('advertises child agents only on a shell lane that public admission has not suppressed', () => {
  expect(hostedShellLaneAttachesChildAgents(true, false)).toBe(true);
  expect(hostedShellLaneAttachesChildAgents(true, true)).toBe(false);
  expect(hostedShellLaneAttachesChildAgents(false, false)).toBe(false);
});

// 【補足】childAgents を組み込まない（attachChildAgents=false）シェルプロファイルでは agent ツールを宣言しない。
it('hides the agent tool when public shell admission attaches no child orchestrator', async () => {
  const tools = await createTurn(
    0,
    undefined,
    'prompt',
    false,
    false,
    false,
    undefined,
    'hosted-workspace-shell/1',
  ).declarations(new AbortController().signal);
  expect(tools.some((tool) => tool.name === 'agent')).toBe(false);
});

// 【補足】公開スコープ（publicChildren=true）では:
// 1. agent だけを宣言し、workflow / send_message / チーム系ツールは出さない。
// 2. isolation 指定は受け付けない（子ランを作らずエラー）。
// 3. 宣言後でも、起動のたびに launchEnabled（デプロイの有効化ゲート）を再確認し、
//    無効化されていれば子を起動せずエラーを返す（宣言時点の判定だけに頼らない）。
it('public scope exposes only agent orchestration and rechecks the live deployment gate', async () => {
  let enabled = true;
  const turn = createTurn(
    0,
    undefined,
    'prompt',
    false,
    false,
    true,
    undefined,
    'hosted-workspace-shell/1',
    false,
    true,
    () => enabled,
  );
  turn.setChildModelRoute('model', {
    authType: 'openai',
    endpointDigest: 'a'.repeat(64),
    providerPin: 'b'.repeat(64),
  });
  const names = (await turn.declarations(new AbortController().signal)).map(
    (tool) => tool.name,
  );
  expect(names).toContain('agent');
  for (const name of [
    'workflow',
    'send_message',
    'team_create',
    'task_create',
    'request_shutdown',
  ])
    expect(names).not.toContain(name);
  const isolated = await executeAgent(
    turn,
    call({ description: 'audit', prompt: 'review', isolation: 'worktree' }),
  );
  expect(JSON.stringify(isolated)).toContain('isolation');
  expect(children.launchedChildRunsOf(sessionKey.sessionId)).toEqual([]);
  enabled = false;
  const refused = await executeAgent(
    turn,
    call({ description: 'audit', prompt: 'review' }, 'call-disabled'),
  );
  expect(JSON.stringify(refused)).toContain('error');
  expect(children.launchedChildRunsOf(sessionKey.sessionId)).toEqual([]);
});

// 【補足】ルート（depth=0）では agent を宣言し、子セッション（depth=1）では隠す（孫エージェントを作らせない）。
it('declares the agent tool at the root and hides it from a child Session', async () => {
  const rootTurn = createTurn(0);
  const rootTools = await rootTurn.declarations(new AbortController().signal);
  expect(rootTools.some((tool) => tool.name === 'agent')).toBe(true);
  expect(HOSTED_AGENT_TOOL.parametersJsonSchema).toMatchObject({
    required: ['description', 'prompt'],
    additionalProperties: false,
  });
  const childTurn = createTurn(1);
  const childTools = await childTurn.declarations(new AbortController().signal);
  expect(childTools.some((tool) => tool.name === 'agent')).toBe(false);
});

// #13753 I2: `isolation` exists for the model only on a host that serves
// child Workspaces; elsewhere the declaration is H4b's, byte for byte.
// #13753 I2: `isolation` 引数がモデルに見えるのは、子ワークスペース（child Workspaces）を提供する
// ホストの場合だけ。それ以外では宣言は H4b のものとバイト単位で同一。
// 【補足】toBe で同一オブジェクト（参照の一致）を確認しており、宣言を不要に作り替えていないことを保証する。
it('declares isolation only on a host that serves child Workspaces', async () => {
  const signal = new AbortController().signal;
  const plain = (await createTurn().declarations(signal)).find(
    (tool) => tool.name === 'agent',
  );
  expect(plain).toBe(HOSTED_AGENT_TOOL);
  expect(
    (HOSTED_AGENT_TOOL.parametersJsonSchema as Record<string, unknown>)[
      'properties'
    ],
  ).not.toHaveProperty('isolation');
  const isolated = (
    await createTurn(0, undefined, 'prompt', false, true).declarations(signal)
  ).find((tool) => tool.name === 'agent');
  expect(isolated).toBe(HOSTED_AGENT_WORKTREE_TOOL);
  expect(HOSTED_AGENT_WORKTREE_TOOL.parametersJsonSchema).toMatchObject({
    required: ['description', 'prompt'],
    additionalProperties: false,
    properties: {
      description: { type: 'string' },
      prompt: { type: 'string' },
      run_in_background: { type: 'boolean' },
      isolation: { type: 'string', enum: ['worktree'] },
    },
  });
});

// The team variant (H4e-b1) composes the same way: both arguments, and a
// description that no longer calls isolated workspaces unavailable.
// チーム版（H4e-b1）も同じように合成される。両方の引数（name と isolation）を持ち、説明文から
// 「隔離ワークスペースは使えない」という記述が消える。
// 【補足】worktree 版のプロパティは、元の宣言のプロパティの末尾に isolation を足した順序になることも確認する。
it('composes isolation onto the plain and the team agent declarations', () => {
  const unavailable = 'isolated workspaces are unavailable';
  expect(HOSTED_AGENT_TOOL.description).toContain(unavailable);
  expect(HOSTED_TEAM_AGENT_TOOL.description).toContain(unavailable);
  for (const [tool, base] of [
    [HOSTED_AGENT_WORKTREE_TOOL, HOSTED_AGENT_TOOL],
    [HOSTED_TEAM_AGENT_WORKTREE_TOOL, HOSTED_TEAM_AGENT_TOOL],
  ] as const) {
    expect(tool.description).not.toContain(unavailable);
    expect(tool.description).toContain('With isolation "worktree"');
    const properties = (
      tool.parametersJsonSchema as { properties: Record<string, unknown> }
    ).properties;
    expect(Object.keys(properties)).toEqual([
      ...Object.keys(
        (base.parametersJsonSchema as { properties: Record<string, unknown> })
          .properties,
      ),
      'isolation',
    ]);
  }
  expect(HOSTED_TEAM_AGENT_WORKTREE_TOOL.description).toContain('With name');
  expect(
    (
      HOSTED_TEAM_AGENT_WORKTREE_TOOL.parametersJsonSchema as {
        properties: Record<string, unknown>;
      }
    ).properties,
  ).toHaveProperty('name');
});

// 【補足】子ワークスペース非対応のホストで worktree 指定が来たら、子ランを記録する前に拒否する。
it('refuses a worktree launch on a host without child Workspaces before any record', async () => {
  const responses = await executeAgent(
    createTurn(),
    call({ description: 'audit', prompt: 'review', isolation: 'worktree' }),
  );
  expect(JSON.stringify(responses)).toContain('(workspace_mode)');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// 【補足】isolation に worktree / snapshot 以外（文字列や真偽値）が来たら引数エラーとする。
// エラー文は、そのホストが実際に提供する選択肢だけを列挙する。
it('refuses an isolation other than worktree or snapshot as an argument error', async () => {
  for (const isolation of ['shared', 'readonly', true]) {
    const responses = await executeAgent(
      createTurn(
        0,
        undefined,
        'prompt',
        false,
        true,
        true,
        undefined,
        undefined,
        true,
      ),
      call({ description: 'audit', prompt: 'review', isolation }),
    );
    expect(JSON.stringify(responses)).toContain(
      'isolation must be \\"worktree\\", \\"snapshot\\" or omitted',
    );
  }
  // A host that does not serve snapshots names only what it serves.
  // スナップショットを提供しないホストは、自分が提供するもの（worktree）だけを挙げる。
  const worktreeOnly = await executeAgent(
    createTurn(0, undefined, 'prompt', false, true),
    call({ description: 'audit', prompt: 'review', isolation: 'readonly' }),
  );
  expect(JSON.stringify(worktreeOnly)).toContain(
    'isolation must be \\"worktree\\" or omitted',
  );
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// #13753 I3: `snapshot` joins the enum only where the host serves
// snapshots beside child Workspaces; the flag alone changes nothing.
// #13753 I3: `snapshot` が enum に加わるのは、ホストが子ワークスペースに加えてスナップショットも提供する
// 場合だけ。スナップショットのフラグ単独では何も変わらない。
it('declares snapshot isolation only on a host that serves snapshots and child Workspaces', async () => {
  const signal = new AbortController().signal;
  const agentOf = async (turn: HostedWorkspaceToolTurn) =>
    (await turn.declarations(signal)).find((tool) => tool.name === 'agent');
  expect(
    await agentOf(
      createTurn(
        0,
        undefined,
        'prompt',
        false,
        true,
        true,
        undefined,
        undefined,
        true,
      ),
    ),
  ).toBe(HOSTED_AGENT_SNAPSHOT_TOOL);
  expect(
    await agentOf(
      createTurn(
        0,
        undefined,
        'prompt',
        false,
        false,
        true,
        undefined,
        undefined,
        true,
      ),
    ),
  ).toBe(HOSTED_AGENT_TOOL);
  expect(await agentOf(createTurn(0, undefined, 'prompt', false, true))).toBe(
    HOSTED_AGENT_WORKTREE_TOOL,
  );
  for (const [tool, base] of [
    [HOSTED_AGENT_SNAPSHOT_TOOL, HOSTED_AGENT_WORKTREE_TOOL],
    [HOSTED_TEAM_AGENT_SNAPSHOT_TOOL, HOSTED_TEAM_AGENT_WORKTREE_TOOL],
  ] as const) {
    expect(tool.description).toContain('With isolation "worktree"');
    expect(tool.description).toContain('With isolation "snapshot"');
    expect(tool.description!.startsWith(base.description!)).toBe(true);
    expect(tool.parametersJsonSchema).toMatchObject({
      properties: { isolation: { enum: ['worktree', 'snapshot'] } },
    });
    expect(
      Object.keys(
        (tool.parametersJsonSchema as { properties: object }).properties,
      ),
    ).toEqual(
      Object.keys(
        (base.parametersJsonSchema as { properties: object }).properties,
      ),
    );
  }
  expect(HOSTED_TEAM_AGENT_SNAPSHOT_TOOL.parametersJsonSchema).toMatchObject({
    properties: { name: { type: 'string' } },
  });
  // Only the team's declaration, which takes a member name, says a member
  // cannot be a snapshot.
  // メンバー名（name）を取るチーム版の宣言だけが、「メンバーはスナップショットとして動かせない」と述べる。
  const memberNote = 'A team member (name) cannot run as a snapshot.';
  expect(HOSTED_TEAM_AGENT_SNAPSHOT_TOOL.description).toContain(memberNote);
  expect(HOSTED_AGENT_SNAPSHOT_TOOL.description).not.toContain(memberNote);
});

// #13753 I3: the read profile declares its two read tools even on a turn
// that has a Shell lane and its own child orchestration at depth 0, so the
// refusal of the Agent tool rests on the profile, not on missing lanes.
// #13753 I3: 読み取りプロファイル（'hosted-workspace-read/1'）は、シェルレーンと depth 0 の子オーケストレーションを
// 持つターンであっても、2 つの読み取りツールだけを宣言する。したがって Agent ツールの拒否は、レーンが
// 欠けていることではなく、プロファイルそのものに基づく。
// 【補足】宣言に無い agent を無理に呼ぶと、エラー応答ではなく例外（プロファイル違反）になる点にも注意。
it('declares only the read tools on the read profile, whatever the turn has', async () => {
  const reader = createTurn(
    0,
    undefined,
    'prompt',
    false,
    true,
    true,
    undefined,
    'hosted-workspace-read/1',
    true,
  );
  expect(
    (await reader.declarations(new AbortController().signal)).map(
      (tool) => tool.name,
    ),
  ).toEqual(['read_file', 'glob']);
  await expect(
    executeAgent(reader, call({ description: 'audit', prompt: 'review' })),
  ).rejects.toThrow('Hosted Workspace profile refused a tool call.');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// 【補足】snapshot 非対応ホスト／子ワークスペース非対応ホストでの snapshot 指定は、記録前に拒否する。
// 拒否文が「このワークスペースを共有して起動せよ」と書き込み可能な子へ誘導しないことも確認する
// （読み取り専用を望んだ依頼を書き込める子で実行させない安全側の配慮）。
it('refuses a snapshot launch on a host without snapshots before any record', async () => {
  const withoutSnapshots = await executeAgent(
    createTurn(0, undefined, 'prompt', false, true),
    call({ description: 'audit', prompt: 'review', isolation: 'snapshot' }),
  );
  expect(JSON.stringify(withoutSnapshots)).toContain(
    'does not serve read-only snapshot children',
  );
  // Without child Workspaces the snapshot flag counts for nothing.
  // 子ワークスペースがなければ、スナップショットのフラグは何の意味も持たない。
  const withoutWorkspaces = await executeAgent(
    createTurn(
      0,
      undefined,
      'prompt',
      false,
      false,
      true,
      undefined,
      undefined,
      true,
    ),
    call(
      { description: 'audit', prompt: 'review', isolation: 'snapshot' },
      'call-2',
    ),
  );
  expect(JSON.stringify(withoutWorkspaces)).toContain(
    'does not serve isolated child Workspaces',
  );
  // Neither refusal steers a read-only request to a child that can write.
  // どちらの拒否も、読み取り専用の依頼を書き込み可能な子へ誘導しない。
  for (const refused of [withoutSnapshots, withoutWorkspaces])
    expect(JSON.stringify(refused)).not.toContain('to share this Workspace.');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// 【補足】対応ホストでは snapshot 指定が子ランの workspaceMode として記録される。指定がなければ shared のまま。
it('records a snapshot launch on a host that serves snapshots', async () => {
  const turn = snapshotCapableTurn();
  await executeAgent(
    turn,
    call({ description: 'reader', prompt: 'review', isolation: 'snapshot' }),
  );
  expect(children.record('prompt:call-1')?.workspaceMode).toBe('snapshot');
  // Serving snapshots changes no default: a launch naming no isolation
  // still runs shared.
  // スナップショットを提供しても既定値は変わらない。isolation を指定しない起動は引き続き shared で動く。
  await executeAgent(
    turn,
    call({ description: 'writer', prompt: 'fix it' }, 'call-2'),
  );
  expect(children.record('prompt:call-2')?.workspaceMode).toBe('shared');
});

// 【補足】起動時の isolation は子ランに記録され、後でホストが機能を失っても（createTurn() は
// childWorkspaces=false）同じ callId の再実行は記録済みの起動を再生（replay）するだけで、再受理・再検証しない。
// 子ランの件数が 2 のまま増えないことで二重起動がないことを確かめる。
it('records the launch isolation and replays it after the capability is gone', async () => {
  const isolated = createTurn(0, undefined, 'prompt', false, true);
  await executeAgent(
    isolated,
    call({ description: 'isolated', prompt: 'review', isolation: 'worktree' }),
  );
  await executeAgent(
    isolated,
    call({ description: 'shared', prompt: 'review' }, 'call-2'),
  );
  expect(children.record('prompt:call-1')?.workspaceMode).toBe('worktree');
  expect(children.record('prompt:call-2')?.workspaceMode).toBe('shared');
  // A re-driven batch names the committed launch: it replays, never
  // re-admits against a host that has since lost the capability.
  // 再実行（re-drive）されたバッチはコミット済みの起動を指す。それは再生されるだけで、その後に機能を
  // 失ったホストに対して改めて受理（admit）し直すことは決してない。
  const replayed = await executeAgent(
    createTurn(),
    call({ description: 'isolated', prompt: 'review', isolation: 'worktree' }),
  );
  expect(JSON.stringify(replayed)).toContain('started in the background');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    2,
  );
});

/** A turn on a host that serves both worktrees and snapshots. （worktree と snapshot の両方を提供するホスト上のターン） */
function snapshotCapableTurn(): HostedWorkspaceToolTurn {
  return createTurn(
    0,
    undefined,
    'prompt',
    false,
    true,
    true,
    undefined,
    undefined,
    true,
  );
}

// 【補足】フォアグラウンド（run_in_background: false）で隔離子を起動し、完了まで待った結果の文字列を返すヘルパー。
// 子の実行はリモートランタイムで行われるため、テストでは「driving」という並行処理で子側の状態遷移を
// 手で進める:
//   1. 子ランの記録が現れるまで 25ms 間隔でポーリング（ターンが admit するのを待つ）
//   2. dispatchStarted（ランタイムへ送出）→ attach（子セッション ID を紐付け）
//   3. settleCompleted（結果とレシート receipt を記録）→ accept（親が受理）
// Promise.all でターンの execute と driving を同時に走らせ、ターン側の応答を取り出す。
async function foregroundWorktreeAnswer(
  result: string,
  receipt: Buffer,
  isolation: 'worktree' | 'snapshot' = 'worktree',
): Promise<string> {
  const turn =
    isolation === 'snapshot'
      ? snapshotCapableTurn()
      : createTurn(0, undefined, 'prompt', false, true);
  const childRunId = 'prompt:call-1';
  const driving = (async () => {
    for (;;) {
      if (children.record(childRunId) !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await children.dispatchStarted(childRunId, {
      dispatchId: 'dispatch-1',
      runtime: { runtimeBindingId: 'binding-1', generation: '1' },
    });
    await children.attach(childRunId, '550e8400-e29b-41d4-a716-446655440001');
    await children.settleCompleted(childRunId, {
      result: Buffer.from(result, 'utf8'),
      receipt,
    });
    await children.accept(childRunId);
  })();
  const responses = (
    await Promise.all([
      executeAgent(
        turn,
        call({
          description: 'audit the diff',
          prompt: 'review the change',
          run_in_background: false,
          isolation,
        }),
      ),
      driving,
    ])
  )[0];
  expect(children.record(childRunId)?.workspaceMode).toBe(isolation);
  return (
    (responses[0]?.functionResponse?.response as { output?: string })?.output ??
    JSON.stringify(responses)
  );
}

// 【補足】worktree 子の完了レシート（receipt）を作る。workspace 部分にマージ結果（outcome / code /
// conflictPaths / resultRef 等）を差し込み、親への回答末尾に付く「[child workspace] …」行の内容を検証する。
function worktreeReceipt(workspace: Record<string, unknown>): Buffer {
  return Buffer.from(
    JSON.stringify({
      childSessionId: '550e8400-e29b-41d4-a716-446655440001',
      turnId: 'turn-1',
      status: 'completed',
      completedAt: 1,
      workspace: {
        mode: 'worktree',
        childWorkspaceId: 'a'.repeat(32),
        ...workspace,
      },
    }),
    'utf8',
  );
}

// 【補足】worktree 子の結果をマージしたら競合（conflicted）した場合、回答の末尾に競合パス
// （改行を含む名前はエスケープ）と、子の作業が保存されている ref を示す行が付く。
// フォアグラウンドで結果を読んだので consumption（消費予約）にも記録される。
it('ends a foreground worktree answer with its merge outcome', async () => {
  const pin = `refs/qwen/child-workspaces/${'a'.repeat(32)}/result`;
  const answer = await foregroundWorktreeAnswer(
    'child result',
    worktreeReceipt({
      outcome: 'conflicted',
      code: 'conflicted',
      conflictPaths: ['src/a.ts', 'odd\nname'],
      resultRef: pin,
    }),
  );
  expect(answer).toContain('child result');
  expect(answer).toContain(
    `[child workspace] merge conflicted at "src/a.ts", "odd\\nname"; the child's changes did not land; the child's work is kept at ${pin}.`,
  );
  expect(consumption).toEqual(['prompt:call-1']);
});

// 【補足】フォアグラウンド起動した子を失敗（settleFailed）またはキャンセル（settleCancelled）で終わらせ、
// 応答全体を JSON 文字列で返すヘルパー。started=false は「ランタイムで開始する前に失敗」（creation_failed）を表す。
async function foregroundFailure(
  isolation: 'worktree' | 'snapshot' | undefined,
  started: boolean,
  cancelled = false,
): Promise<string> {
  const turn =
    isolation === 'snapshot'
      ? snapshotCapableTurn()
      : createTurn(0, undefined, 'prompt', false, true);
  const childRunId = 'prompt:call-1';
  const driving = (async () => {
    for (;;) {
      if (children.record(childRunId) !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (started) {
      await children.dispatchStarted(childRunId, {
        dispatchId: 'dispatch-1',
        runtime: { runtimeBindingId: 'binding-1', generation: '1' },
      });
      await children.attach(childRunId, '550e8400-e29b-41d4-a716-446655440001');
    }
    if (cancelled) await children.settleCancelled(childRunId, { started });
    else
      await children.settleFailed(childRunId, {
        stopReason: started ? 'child_failed' : 'creation_failed',
        reason: null,
        started,
      });
  })();
  const responses = (
    await Promise.all([
      executeAgent(
        turn,
        call({
          description: 'audit the diff',
          prompt: 'review the change',
          run_in_background: false,
          ...(isolation ? { isolation } : {}),
        }),
      ),
      driving,
    ])
  )[0];
  return JSON.stringify(responses);
}

// The relay tells a failure only after a merge it asked for has its
// outcome, so a started worktree child's failure points the parent at its
// Workspace. The line covers a merge that conflicted or was pinned away
// too: it must never say the work landed.
//
// 日本語
// リレーは、自分が依頼したマージの結果が出てから初めて失敗を伝える。そのため、開始済みの worktree 子の
// 失敗は、親にそのワークスペースを確認するよう促す。この行はマージが競合した場合や ref に退避された場合も
// カバーする。作業が取り込まれた（landed）と断言してはならない。
// 【補足】子が失敗前に作業を終えてマージ済みの可能性もあるため、「取り込まれなかった、ただし…」という
// 慎重な言い回しで、親エージェントにワークスペースの確認を求める。
it('ends a started worktree child failure with the workspace line', async () => {
  const answer = await foregroundFailure('worktree', true);
  expect(answer).toContain('Child agent run failed (child_failed).');
  expect(answer).toContain(
    "[child workspace] the child's changes did not land, unless the child had finished its work before this end and its merge landed them here. Inspect this Workspace before relying on the child's changes; work that did not land may be kept under refs/qwen/child-workspaces/.",
  );
  expect(answer).not.toContain('then its merge ran first');
});

// 【補足】キャンセルの場合も同じワークスペース行が付く。以下 2 件は、開始前の失敗や shared 子では
// ワークスペースの変化がありえないので行を付けないことの確認。
it('ends a started worktree child cancellation with the workspace line', async () => {
  const answer = await foregroundFailure('worktree', true, true);
  expect(answer).toContain('Child agent run cancelled (stop_requested).');
  expect(answer).toContain(
    "[child workspace] the child's changes did not land, unless the child had finished its work before this end and its merge landed them here. Inspect this Workspace before relying on the child's changes; work that did not land may be kept under refs/qwen/child-workspaces/.",
  );
});

it('adds no workspace line to a worktree child that never started', async () => {
  const answer = await foregroundFailure('worktree', false);
  expect(answer).toContain('Child agent run failed (creation_failed).');
  expect(answer).not.toContain('[child workspace]');
});

it('adds no workspace line to a failed shared child', async () => {
  const answer = await foregroundFailure(undefined, true);
  expect(answer).toContain('Child agent run failed (child_failed).');
  expect(answer).not.toContain('[child workspace]');
});

// #13753 I3: a snapshot is always discarded and its receipt has no
// workspace member, so a foreground snapshot answer, or a started
// snapshot's failure, carries no workspace line.
// #13753 I3: スナップショットは常に破棄され、そのレシートには workspace メンバーがない。したがって
// フォアグラウンドのスナップショット回答にも、開始済みスナップショットの失敗にも、ワークスペース行は付かない。
it('adds no workspace line to a foreground snapshot answer', async () => {
  const answer = await foregroundWorktreeAnswer(
    'child result',
    Buffer.from(
      JSON.stringify({
        childSessionId: '550e8400-e29b-41d4-a716-446655440001',
        turnId: 'turn-1',
        status: 'completed',
        completedAt: 1,
      }),
      'utf8',
    ),
    'snapshot',
  );
  expect(answer).toContain('child result');
  expect(answer).not.toContain('[child workspace]');
});

it('adds no workspace line to a started snapshot child failure', async () => {
  const answer = await foregroundFailure('snapshot', true);
  expect(answer).toContain('Child agent run failed (child_failed).');
  expect(answer).not.toContain('[child workspace]');
});

// 【補足】worktree 子なのにレシートの形が想定外（workspace がない等）なら、推測せず「結果は不明」と伝える。
it('says the outcome is unavailable for a worktree receipt off the shape', async () => {
  const answer = await foregroundWorktreeAnswer(
    'child result',
    Buffer.from('{"outcome":"settled"}', 'utf8'),
  );
  expect(answer).toContain(
    '[child workspace] the merge outcome is unavailable',
  );
});

// 【補足】子の結果（64KiB）が大きすぎてインラインに収まらない場合、回答は切り詰められ（全文は受理記録にある旨を表示）、
// それでも末尾のマージ結果行は残ることを確認する。messageFitsInline を「JSON が 65536 文字未満なら収まる」
// という現実的な判定に差し替えている。実行診断（diagnostics）には execution=success / delivery=partial
// （一部だけ配送）と記録される。
it('keeps the merge outcome when it folds an oversized worktree answer', async () => {
  await enableManagedExecutionDiagnostics(session);
  messageFitsInline.mockImplementation(
    (_type, parts, _model) => JSON.stringify(parts).length < 65536,
  );
  const answer = await foregroundWorktreeAnswer(
    'r'.repeat(64 * 1024),
    worktreeReceipt({ outcome: 'merged', code: 'merged' }),
  );
  expect(answer).toContain(
    'truncated: the full result is on the acceptance record',
  );
  expect(answer).toMatch(
    /\[child workspace\] merged into this Workspace as uncommitted changes\.$/,
  );
  const event = session.authority.lastEventOfKind('message.committed')!;
  const evidence = parseManagedExecutionEvidence(
    await session.resources.read(
      assertManagedSessionDurableRef(
        event.payload['diagnosticsRef'],
        'diagnosticsRef',
      ),
    ),
  );
  expect(evidence.observations[0]).toMatchObject({
    execution: 'success',
    delivery: 'partial',
  });
});

// 【補足】v1 では未対応の引数（subagent_type など）は、引数名を明示したエラーで拒否し、子ランを作らない。
it('refuses v1-unsupported agent arguments with a named scope', async () => {
  const turn = createTurn();
  const responses = await executeAgent(
    turn,
    call({ description: 'audit', prompt: 'review', subagent_type: 'explore' }),
  );
  expect(JSON.stringify(responses)).toContain('unsupported argument');
  expect(JSON.stringify(responses)).toContain('subagent_type');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// 【補足】run_in_background が真偽値でない、description が 512 文字超、といった不正な引数を拒否する。
it('refuses a malformed background flag and an oversized description', async () => {
  const turn = createTurn();
  const malformed = await executeAgent(
    turn,
    call({
      description: 'audit',
      prompt: 'review',
      run_in_background: 'maybe',
    }),
  );
  expect(JSON.stringify(malformed)).toContain('run_in_background');
  const oversized = await executeAgent(
    turn,
    call({ description: 'd'.repeat(513), prompt: 'review' }),
  );
  expect(JSON.stringify(oversized)).toContain('description');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// R1-8: a prompt inside the generic inline budget but past the launch
// envelope's own bound is a model-correctable argument error — the
// refusal the admission contract names, never a recovery-blocked Turn.
// R1-8: 汎用のインライン予算には収まるが、起動エンベロープ（launch envelope）自身の上限を超えるプロンプトは、
// モデルが自分で直せる引数エラーである ── 受理契約が定める拒否で答え、回復処理でブロックされたターンにはしない。
// 【補足】33KiB のプロンプトは byte_limit で拒否され、子ランは作られない。
it('answers an over-size prompt with the byte_limit refusal, not recovery', async () => {
  const turn = createTurn();
  const responses = await executeAgent(
    turn,
    call({
      description: 'audit',
      prompt: 'p'.repeat(33 * 1024),
      run_in_background: true,
    }),
  );
  expect(JSON.stringify(responses)).toContain('byte_limit');
  expect(JSON.stringify(responses)).not.toContain('audit-started');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// 【補足】バックグラウンド起動（completion='sent'）の正常系。子ランは admitted / intent（起動意図だけ記録）/
// 配送 planned の状態で記録され、まだ子セッション ID は無い。モデルには task_id（記録キーから決定的に導出）と
// 「完了時に通知が来る」旨を返し、タスク一覧（taskViews）にも 1 件現れる。
it('commits the launch intent on the sent arm and answers with the task id', async () => {
  const turn = createTurn();
  const responses = await executeAgent(
    turn,
    call({ description: 'audit the diff', prompt: 'review the change' }),
  );
  const childRunId = `prompt:call-1`;
  const record = children.record(childRunId)!;
  expect(record).toMatchObject({
    kind: 'child_agent',
    completion: 'sent',
    childSessionId: null,
    run: {
      state: 'admitted',
      execution: 'intent',
      delivery: { target: 'session', state: 'planned' },
    },
  });
  const taskId = `task_${managedExtensionRecordKey(sessionKey.sessionId, 'child_run', childRunId)}`;
  expect(JSON.stringify(responses)).toContain(taskId);
  expect(JSON.stringify(responses)).toContain('notification');
  expect(session.authority.taskViews()).toHaveLength(1);
});

// 【補足】同時実行できる子は 4 件まで。5 件目は count_limit で拒否され、実行診断に
// admission=denied / execution=not_started として記録される（子ランは 4 件のまま）。
it('refuses a fifth concurrent launch with the count limit', async () => {
  await enableManagedExecutionDiagnostics(session);
  const turn = createTurn();
  for (let index = 0; index < 4; index++) {
    await executeAgent(
      turn,
      call(
        { description: `task ${index}`, prompt: `work ${index}` },
        `call-${index}`,
      ),
    );
  }
  const responses = await executeAgent(
    turn,
    call({ description: 'task 5', prompt: 'work 5' }, 'call-5'),
  );
  expect(JSON.stringify(responses)).toContain('count_limit');
  const event = session.authority.lastEventOfKind('message.committed')!;
  const evidence = parseManagedExecutionEvidence(
    await session.resources.read(
      assertManagedSessionDurableRef(
        event.payload['diagnosticsRef'],
        'diagnosticsRef',
      ),
    ),
  );
  expect(evidence.observations[0]).toMatchObject({
    admission: 'denied',
    execution: 'not_started',
  });
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    4,
  );
});

// #13708: two foreground calls in one batch wait in series — the second
// wait replaces the first's all-consumed group instead of conflicting.
// #13708: 1 つのバッチ内の 2 つのフォアグラウンド呼び出しは直列に待機する。2 つ目の待機は、
// すべて消費済みになった 1 つ目の待機グループを置き換えるので、衝突しない。
// 【補足】driving が call-1 → call-2 の順に子を完了させ、両方の回答が得られることを確認する。
it('waits two foreground calls in one batch in series', async () => {
  const turn = createTurn();
  const driving = (async () => {
    for (const callId of ['call-1', 'call-2']) {
      const childRunId = `prompt:${callId}`;
      for (;;) {
        if (children.record(childRunId) !== undefined) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await children.dispatchStarted(childRunId, {
        dispatchId: `dispatch-${callId}`,
        runtime: { runtimeBindingId: `binding-${callId}`, generation: '1' },
      });
      await children.attach(
        childRunId,
        `550e8400-e29b-41d4-a716-4466554400${callId === 'call-1' ? '01' : '02'}`,
      );
      await children.settleCompleted(childRunId, {
        result: Buffer.from(`answer for ${callId}`, 'utf8'),
        receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
      });
      await children.accept(childRunId);
    }
  })();
  const responses = (
    await Promise.all([
      turn.execute(
        [
          call(
            {
              description: 'first audit',
              prompt: 'review one',
              run_in_background: false,
            },
            'call-1',
          ),
          call(
            {
              description: 'second audit',
              prompt: 'review two',
              run_in_background: false,
            },
            'call-2',
          ),
        ],
        [
          {
            functionCall: {
              id: 'call-1',
              name: 'agent',
              args: { description: 'first audit', prompt: 'review one' },
            },
          },
          {
            functionCall: {
              id: 'call-2',
              name: 'agent',
              args: { description: 'second audit', prompt: 'review two' },
            },
          },
        ],
        'model',
        new AbortController().signal,
      ),
      driving,
    ])
  )[0] as Part[];
  expect(JSON.stringify(responses)).toContain('answer for call-1');
  expect(JSON.stringify(responses)).toContain('answer for call-2');
  const settled = await session.authority.harnessRunAuthorization();
  expect(settled.status).toBe('runnable');
  if (settled.status === 'runnable') {
    expect(settled.checkpoint.continuation.phase).toBe(
      'model_output_committed',
    );
    expect(settled.checkpoint.agentWait?.runs).toMatchObject([
      { childRunId: 'prompt:call-2', consumed: true },
    ]);
  }
});

// A failed foreground child resolves its own wait — the sibling that
// follows in the same batch must find a fresh wait, not a conflict.
// 失敗したフォアグラウンドの子は自分の待機を自分で解決する。同じバッチで続く兄弟は、衝突ではなく
// 新しい待機を見つけなければならない。
// 【補足】1 件目は開始前に失敗（creation_failed）させ、2 件目は正常完了させる。最終的な agentWait には
// 2 件目だけが consumed として残る。
it('waits the sibling of a failed foreground child in the same batch', async () => {
  const turn = createTurn();
  const driving = (async () => {
    for (;;) {
      if (children.record('prompt:call-1') !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await children.settleFailed('prompt:call-1', {
      stopReason: 'creation_failed',
      reason: null,
      started: false,
    });
    for (;;) {
      if (children.record('prompt:call-2') !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await children.dispatchStarted('prompt:call-2', {
      dispatchId: 'dispatch-2',
      runtime: { runtimeBindingId: 'binding-2', generation: '1' },
    });
    await children.attach(
      'prompt:call-2',
      '550e8400-e29b-41d4-a716-446655440002',
    );
    await children.settleCompleted('prompt:call-2', {
      result: Buffer.from('answer for call-2', 'utf8'),
      receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
    });
    await children.accept('prompt:call-2');
  })();
  const responses = (
    await Promise.all([
      turn.execute(
        [
          call(
            {
              description: 'doomed audit',
              prompt: 'review one',
              run_in_background: false,
            },
            'call-1',
          ),
          call(
            {
              description: 'surviving audit',
              prompt: 'review two',
              run_in_background: false,
            },
            'call-2',
          ),
        ],
        [
          {
            functionCall: {
              id: 'call-1',
              name: 'agent',
              args: { description: 'doomed audit', prompt: 'review one' },
            },
          },
          {
            functionCall: {
              id: 'call-2',
              name: 'agent',
              args: { description: 'surviving audit', prompt: 'review two' },
            },
          },
        ],
        'model',
        new AbortController().signal,
      ),
      driving,
    ])
  )[0] as Part[];
  expect(JSON.stringify(responses)).toContain('creation_failed');
  expect(JSON.stringify(responses)).toContain('answer for call-2');
  const settled = await session.authority.harnessRunAuthorization();
  expect(settled.status).toBe('runnable');
  if (settled.status === 'runnable') {
    expect(settled.checkpoint.continuation.phase).toBe(
      'model_output_committed',
    );
    expect(settled.checkpoint.agentWait?.runs).toMatchObject([
      { childRunId: 'prompt:call-2', consumed: true },
    ]);
  }
});

// #13708: the foreground admission must commit the durable wait in the
// same breath as the launch intent — a restarted Harness classifies the
// parked Turn from that checkpoint instead of declining it.
// #13708: フォアグラウンドの受理（admission）は、起動意図（launch intent）と同時に永続的な待機
// （durable wait）もコミットしなければならない ── 再起動したハーネスは、park されたターンをその
// チェックポイントから分類するのであって、拒否するのではない。
// 【補足】driving 側で「checkpoint が await_agent フェーズになり、agentWait に未消費の子が載っている」
// ことと、最新チェックポイントの境界（boundary）が durable_wait であることを確認してから子を完了させる。
// 完了・受理後は model_output_committed に進み、子は consumed になる（fold）。
it('commits the durable wait at foreground admission and advances it at the fold', async () => {
  const turn = createTurn();
  const childRunId = `prompt:call-1`;
  const driving = (async () => {
    for (;;) {
      const parked = await session.authority.harnessRunAuthorization();
      if (
        parked.status === 'runnable' &&
        parked.checkpoint.continuation.phase === 'await_agent'
      ) {
        expect(parked.checkpoint.agentWait?.runs).toMatchObject([
          {
            childRunId,
            functionCallId: 'call-1',
            toolName: 'agent',
            consumed: false,
          },
        ]);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(session.authority.latestCheckpoint?.boundary).toBe('durable_wait');
    await children.dispatchStarted(childRunId, {
      dispatchId: 'dispatch-1',
      runtime: { runtimeBindingId: 'binding-1', generation: '1' },
    });
    await children.attach(childRunId, '550e8400-e29b-41d4-a716-446655440001');
    await children.settleCompleted(childRunId, {
      result: Buffer.from('审阅通过,无阻断问题。', 'utf8'),
      receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
    });
    await children.accept(childRunId);
  })();
  const responses = (
    await Promise.all([
      executeAgent(
        turn,
        call({
          description: 'audit the diff',
          prompt: 'review the change',
          run_in_background: false,
        }),
      ),
      driving,
    ])
  )[0];
  expect(JSON.stringify(responses)).toContain('审阅通过');
  const advanced = await session.authority.harnessRunAuthorization();
  expect(advanced.status).toBe('runnable');
  if (advanced.status === 'runnable') {
    expect(advanced.checkpoint.continuation.phase).toBe(
      'model_output_committed',
    );
    expect(advanced.checkpoint.agentWait?.runs).toMatchObject([
      { childRunId, consumed: true },
    ]);
  }
});

// H4c: the launch budget counts every child Session run the scope ever
// committed, ended or not, so a spent budget refuses with no child active.
// The refusal commits no record, and a re-driven batch re-derives it from
// the same committed records.
//
// 日本語
// H4c: 起動予算（launch budget）は、スコープがこれまでにコミットした全ての子セッションランを、終了済みか
// どうかに関わらず数える。そのため予算を使い切ると、実行中の子が 1 つもなくても拒否する。拒否は記録を
// コミットせず、再実行されたバッチは同じコミット済み記録から同じ拒否を導き直す。
// 【補足】同時実行数の上限（count_limit）とは別の、スコープ全体の累計上限（MANAGED_CHILD_LIMITS.maxLaunchesPerScope）。
// 上限 - 1 件を admit → 即キャンセルで埋め、最後の 1 件は起動できる → それ以降は 2 つの別ターンでも budget_exhausted。
it('refuses a launch past the spent launch budget, replaying the refusal', async () => {
  for (
    let index = 0;
    index < MANAGED_CHILD_LIMITS.maxLaunchesPerScope - 1;
    index++
  ) {
    const childRunId = `prompt:seed-${index}`;
    await children.admit({
      childRunId,
      ownerScopeId: sessionKey.sessionId,
      rootSessionId: sessionKey.sessionId,
      completion: 'sent',
      description: `seed ${index}`,
      prompt: 'seed',
      definition: {
        definitionId: 'hosted-agent/hosted-workspace-shell/1',
        definitionRevision: 1,
        definitionDigest: session.authority.sessionHeader.definitionRef.digest,
      },
      workspaceMode: 'shared',
      workingDirectory: '.',
      executionCallId: childRunId,
    });
    await children.settleCancelled(childRunId, { started: false });
  }
  const last = await executeAgent(
    createTurn(),
    call({ description: 'last', prompt: 'work' }, 'call-last'),
  );
  expect(JSON.stringify(last)).toContain('started in the background');
  const launched = MANAGED_CHILD_LIMITS.maxLaunchesPerScope;
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    launched,
  );
  await children.settleCancelled('prompt:call-last', { started: false });
  expect(children.activeChildRunsOf(sessionKey.sessionId)).toHaveLength(0);
  for (const turn of [createTurn(), createTurn()]) {
    const refused = await executeAgent(
      turn,
      call({ description: 'one more', prompt: 'work' }, 'call-over'),
    );
    expect(JSON.stringify(refused)).toContain('budget_exhausted');
    expect(
      session.authority.extensionRecordsInDomain('child_run'),
    ).toHaveLength(launched);
  }
});

// 【補足】フォアグラウンド子の正常系。子の結果はコミット済みの受理記録（acceptance）から読み、
// 子ランの配送状態を accepted にし、受理記録に親側の呼び出し ID を残す。agent だけのバッチは
// マウントを取らない（下の英語コメント参照）。
it('answers the tool arm from the committed acceptance, accepting it', async () => {
  const turn = createTurn();
  const childRunId = `prompt:call-1`;
  const driving = (async () => {
    // The relay's side: watch the launch commit, then drive its chain.
    // リレー側の役: 起動のコミットを見張り、その後の状態遷移を進める。
    for (;;) {
      if (children.record(childRunId) !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await children.dispatchStarted(childRunId, {
      dispatchId: 'dispatch-1',
      runtime: { runtimeBindingId: 'binding-1', generation: '1' },
    });
    await children.attach(childRunId, '550e8400-e29b-41d4-a716-446655440001');
    await children.settleCompleted(childRunId, {
      result: Buffer.from('审阅通过,无阻断问题。', 'utf8'),
      receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
    });
    await children.accept(childRunId);
  })();
  const responses = (
    await Promise.all([
      executeAgent(
        turn,
        call({
          description: 'audit the diff',
          prompt: 'review the change',
          run_in_background: false,
        }),
      ),
      driving,
    ])
  )[0];
  expect(JSON.stringify(responses)).toContain('审阅通过');
  // An agent-only batch never takes the mount: a turn that would mount
  // against its own Session is exactly the deadlock a shared Workspace
  // creates between the waiting parent and the child's first tool call.
  // agent だけのバッチは決してマウントを取らない。自分のセッションに対してマウントを取るターンは、
  // 共有ワークスペースにおいて「待っている親」と「子の最初のツール呼び出し」の間に生じるデッドロックそのもの。
  // 【補足】親がマウントを握ったまま子の完了を待つと、子はマウントを取れず永遠に進めない。
  expect(broker.acquire).not.toHaveBeenCalled();
  const record = children.record(childRunId)!;
  expect(record.run.delivery).toEqual({
    target: 'session',
    state: 'accepted',
  });
  expect(children.acceptance(childRunId)).toMatchObject({
    parentExecutionCallId: childRunId,
  });
  expect(consumption).toEqual([childRunId]);
});

// R1-61: an accepted result whose tool_result envelope passes the inline
// bound still must answer — the parent folds it to the bound with the
// truncation marker instead of entering recovery.
// R1-61: 受理済みの結果は、tool_result エンベロープがインライン上限を超えても答えなければならない ──
// 親は回復処理に入るのではなく、切り詰めマーカー付きで上限まで畳み込む（fold）。
it('degrades an oversized foreground answer to its truncation marker', async () => {
  messageFitsInline.mockImplementation(
    (_type, parts, _model) => JSON.stringify(parts).length < 65536,
  );
  const turn = createTurn();
  const childRunId = 'prompt:call-1';
  const driving = (async () => {
    for (;;) {
      if (children.record(childRunId) !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await children.dispatchStarted(childRunId, {
      dispatchId: 'dispatch-1',
      runtime: { runtimeBindingId: 'binding-1', generation: '1' },
    });
    await children.attach(childRunId, '550e8400-e29b-41d4-a716-446655440001');
    await children.settleCompleted(childRunId, {
      result: Buffer.from('r'.repeat(64 * 1024), 'utf8'),
      receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
    });
    await children.accept(childRunId);
  })();
  const responses = (
    await Promise.all([
      executeAgent(
        turn,
        call({
          description: 'audit the diff',
          prompt: 'review the change',
          run_in_background: false,
        }),
      ),
      driving,
    ])
  )[0];
  expect(JSON.stringify(responses)).toContain(
    'truncated: the full result is on the acceptance record',
  );
  expect(children.acceptance(childRunId)).toMatchObject({
    parentExecutionCallId: childRunId,
  });
  expect(consumption).toEqual([childRunId]);
});

// 【補足】子が失敗した場合は受理（accept）を待たずに失敗を伝える。結果を消費していないので consumption は空。
it('tells a failed child without waiting for an acceptance', async () => {
  const turn = createTurn();
  const childRunId = `prompt:call-1`;
  const driving = (async () => {
    for (;;) {
      if (children.record(childRunId) !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await children.settleFailed(childRunId, {
      stopReason: 'creation_failed',
      reason: null,
      started: false,
    });
  })();
  const responses = (
    await Promise.all([
      executeAgent(
        turn,
        call({
          description: 'audit the diff',
          prompt: 'review the change',
          run_in_background: false,
        }),
      ),
      driving,
    ])
  )[0];
  expect(JSON.stringify(responses)).toContain('failed');
  expect(consumption).toEqual([]);
});

// 【補足】子の完了待ち中にターンが中断されると、回答は「キャンセル」になるが、コミット済みの子ラン記録は
// 消さずに残す（admitted / intent のまま）。子はリレーにより後で実行・回収され得る【推測】。
it('a cancelled turn abandons the answer but never the committed child', async () => {
  const turn = createTurn();
  const abort = new AbortController();
  const childRunId = `prompt:call-1`;
  cancelWhenChildWaits(abort);
  const responses = await executeAgent(
    turn,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: false,
    }),
    abort.signal,
  );
  expect(JSON.stringify(responses)).toContain('cancelled');
  const record = children.record(childRunId)!;
  expect(record.run.state).toBe('admitted');
  expect(record.run.execution).toBe('intent');
});

// The batch sibling of the same rule: an abandoned foreground wait hands
// control back to the batch loop, which used to admit every call queued
// behind it. After the abort, the loop's next admission must refuse —
// the first child stands documented, the queued one never started.
//
// 日本語
// 同じ規則のバッチ版。放棄されたフォアグラウンド待機は制御をバッチのループに戻すが、以前はそのループが
// 後ろに並んでいた全ての呼び出しを受理してしまっていた。中断後のループの次の受理は拒否しなければならない ──
// 1 つ目の子は記録として残り、キューにあった 2 つ目は開始されない。
it('a cancelled turn never admits children queued behind its abandoned wait', async () => {
  const turn = createTurn();
  const abort = new AbortController();
  cancelWhenChildWaits(abort);
  const batch = await turn.execute(
    [
      call(
        {
          description: 'first child',
          prompt: 'review a',
          run_in_background: false,
        },
        'call-1',
      ),
      call(
        {
          description: 'second child',
          prompt: 'review b',
          run_in_background: false,
        },
        'call-2',
      ),
    ],
    [
      {
        functionCall: {
          id: 'call-1',
          name: 'agent',
          args: {
            description: 'first child',
            prompt: 'review a',
            run_in_background: false,
          },
        },
      },
      {
        functionCall: {
          id: 'call-2',
          name: 'agent',
          args: {
            description: 'second child',
            prompt: 'review b',
            run_in_background: false,
          },
        },
      },
    ],
    'model',
    abort.signal,
  );
  const text = JSON.stringify(batch);
  expect(text).toContain('cancelled');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    1,
  );
  expect(children.record('prompt:call-2')).toBeUndefined();
});

// 【補足】同じ promptId・callId のバッチを別ターンで再実行しても、子ランは元の 1 件に再生され、2 件目は作られない。
// 子ラン ID は `${promptId}:${callId}` で決定的に決まるため（exactly-once の要）。
it('replays a re-driven batch into the original record, never a second one', async () => {
  const first = createTurn();
  await executeAgent(
    first,
    call({ description: 'audit the diff', prompt: 'review the change' }),
  );
  const second = createTurn();
  await executeAgent(
    second,
    call({ description: 'audit the diff', prompt: 'review the change' }),
  );
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    1,
  );
});

// The same replay behind a full quota: counting the replayed child
// against `count_limit` would refuse the launch it is already running —
// quotas gate new children, and `children.admit` always had the replay
// answer.
//
// 日本語
// クォータが満杯の状態での同じ再生。再生される子を `count_limit` に数えると、すでに実行中の起動を
// 拒否してしまう ── クォータは新しい子を制限するためのもので、`children.admit` は常に再生の答えを持っていた。
// 【補足】最初の子 1 件 + seed 3 件で同時実行上限 4 に達した状態で同じ呼び出しを再実行し、
// count_limit にならず「バックグラウンドで開始済み」と答えることを確認する。
it('replays an existing background child past a full quota', async () => {
  const turn = createTurn();
  const responses = (await executeAgent(
    turn,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: true,
    }),
  )) as Part[];
  expect(JSON.stringify(responses)).toContain('started in the background');
  for (const seed of ['seed-b', 'seed-c', 'seed-d']) {
    await children.admit({
      childRunId: `prompt:${seed}`,
      ownerScopeId: sessionKey.sessionId,
      rootSessionId: sessionKey.sessionId,
      completion: 'sent',
      description: `seed ${seed}`,
      prompt: 'seed',
      definition: {
        definitionId: 'hosted-agent/hosted-workspace-shell/1',
        definitionRevision: 1,
        definitionDigest: session.authority.sessionHeader.definitionRef.digest,
      },
      workspaceMode: 'shared',
      workingDirectory: '.',
      executionCallId: `prompt:${seed}`,
    });
  }
  const replays = (await executeAgent(
    createTurn(),
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: true,
    }),
  )) as Part[];
  expect(JSON.stringify(replays)).toContain('started in the background');
  expect(JSON.stringify(replays)).not.toContain('count_limit');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    4,
  );
});

// A refused background launch on a Session-owned mount: the Hook catalog
// (or an MCP owner) releases only at Session close, so the ordinary
// background workaround would park the child on workspace_busy until its
// deadline — refuse at admission instead.
//
// 日本語
// セッション所有のマウント上でのバックグラウンド起動の拒否。フックカタログ（あるいは MCP オーナー）は
// セッション終了時にしかマウントを解放しないので、通常のバックグラウンド回避策では、子が期限まで
// workspace_busy（ワークスペース使用中）で止まったままになる ── だから受理時点で拒否する。
// 【補足】createTurn の第 4 引数 hooksMountHeld=true が「フック側がマウントを保持中」を表す。
it('refuses a background agent while the Session owner holds the mount', async () => {
  const turn = createTurn(0, [], 'prompt', true);
  const responses = (await executeAgent(
    turn,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: true,
    }),
  )) as Part[];
  expect(JSON.stringify(responses)).toContain(
    HOSTED_CHILD_MOUNT_REFUSALS.sessionOwner,
  );
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

it.each([
  { owner: 'mcp', capability: MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST },
  { owner: 'hooks', capability: MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST },
] as const)(
  // 【補足】親セッションの MCP / フックのオーナーがマウントを保持している場合でも、拡張機能（extension）が
  // 提供するエージェント（subagent_type に拡張エージェント名を指定）は、ピン留めされた v2 スナップショットで
  // 起動できることを確認する。段階的に:
  // 1. 通常の子（拡張でない）はマウント保持中なので拒否される。
  // 2. ランタイムが拡張 capability を持たない（legacy-runtime）なら拡張子も拒否される。
  // 3. 拡張設定のリビジョンが記述子と食い違う（stale）場合も拒否される。
  // 4. 条件がそろうと v2 スナップショット（extensionAgent 付き）で起動・完了し、親のオーナーはマウントを
  //    保持したまま（close も release もされない）。子のツール一覧に agent / send_message は含まれない。
  // heldOwner は MCP/フックセッションの必要部分だけを持つスタブで、mountHeld: true を表す。
  'keeps the parent $owner owner while a pinned v2 extension child returns its result',
  async ({ owner, capability }) => {
    broker.capabilityDigest = capability;
    const pin = {
      extensionId: 'review',
      packageRevision: 1,
      packageDigest: 'a'.repeat(64),
    };
    const descriptor = {
      configRevision: 1,
      bundleRef: await session.resources.publish(
        'managed-extension-config-bundle',
        Buffer.from('{}'),
      ),
      pin,
      contributionsRef: await session.resources.publish(
        'managed-extension-contributions',
        Buffer.from('{}'),
      ),
      agentName: 'review:auditor',
      toolNames: [],
    };
    const heldOwner = {
      broker: new HostedWorkspaceBroker(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        sessionKey,
        'parent-mcp',
      ),
      mountHeld: true,
      ensureReady: vi.fn(async () => undefined),
      acquire: vi.fn(async () => undefined),
      refresh: vi.fn(async () => undefined),
      tools: () => [],
      toolInput: () => undefined,
      fire: vi.fn(async () => []),
      close: vi.fn(async () => undefined),
    };
    const extensionExtras = {
      extensionAgents: [{ name: descriptor.agentName, descriptor }],
      extensionConfig: {
        revision: 1,
        packages: [{ pin, assetRoot: 'extension://review/' }],
      },
      ...(owner === 'mcp'
        ? {
            mcp: heldOwner as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
          }
        : {
            hooks: heldOwner as unknown as HostedHookSession,
          }),
    };
    const turn = createTurn(
      0,
      undefined,
      'prompt',
      true,
      false,
      true,
      undefined,
      'hosted-workspace-shell/1',
      false,
      true,
      () => true,
      extensionExtras,
    );
    turn.setChildModelRoute('model', {
      authType: 'openai',
      endpointDigest: 'a'.repeat(64),
      providerPin: 'b'.repeat(64),
    });
    const ordinary = await executeAgent(
      turn,
      call({ description: 'ordinary', prompt: 'review' }, 'legacy'),
    );
    expect(JSON.stringify(ordinary)).toContain(mountRefusal);
    broker.capabilityDigest = 'legacy-runtime';
    const legacyRuntime = await executeAgent(
      turn,
      call(
        {
          description: 'extension audit',
          prompt: 'review',
          subagent_type: descriptor.agentName,
        },
        'legacy-runtime',
      ),
    );
    expect(JSON.stringify(legacyRuntime)).toContain(mountRefusal);
    broker.capabilityDigest = capability;
    extensionExtras.extensionConfig.revision = 2;
    const stale = await executeAgent(
      turn,
      call(
        {
          description: 'extension audit',
          prompt: 'review',
          subagent_type: descriptor.agentName,
        },
        'stale-config',
      ),
    );
    expect(JSON.stringify(stale)).toContain(mountRefusal);
    extensionExtras.extensionConfig.revision = 1;
    const completed = executeAgent(
      turn,
      call({
        description: 'extension audit',
        prompt: 'review the package',
        subagent_type: descriptor.agentName,
        run_in_background: false,
      }),
    );
    await vi.waitFor(
      () => expect(children.record('prompt:call-1')).toBeDefined(),
      { timeout: 10_000 },
    );
    expect(await children.publicLaunchSnapshot('prompt:call-1')).toMatchObject({
      version: 2,
      extensionAgent: { ...descriptor, toolNames: expect.any(Array) },
    });
    await children.dispatchStarted('prompt:call-1', {
      dispatchId: 'child-dispatch',
      runtime: { runtimeBindingId: 'child-binding', generation: '1' },
    });
    await children.attach('prompt:call-1', randomUUID());
    await children.settleCompleted('prompt:call-1', {
      result: Buffer.from('extension child result'),
      receipt: Buffer.from('{"outcome":"settled"}'),
    });
    await children.accept('prompt:call-1');
    expect(JSON.stringify(await completed)).toContain('extension child result');
    expect(heldOwner.mountHeld).toBe(true);
    expect(heldOwner.close).not.toHaveBeenCalled();
    expect(broker.release).not.toHaveBeenCalled();
    expect(consumption).toEqual(['prompt:call-1']);
    const launch = await children.publicLaunchSnapshot('prompt:call-1');
    expect(launch?.version).toBe(2);
    if (launch?.version === 2 && launch.extensionAgent) {
      expect(launch.extensionAgent.toolNames).toContain('read_file');
      expect(launch.extensionAgent.toolNames).not.toContain('agent');
      expect(launch.extensionAgent.toolNames).not.toContain('send_message');
    }
  },
);

it('keeps generation-scoped client-files names out of the durable extension launch pin', async () => {
  // The launch pin is compared with isDeepStrictEqual on every re-drive; a
  // generation-scoped client-files tool name must not enter it, or a reconnect
  // that rotates the generation would change the descriptor and throw
  // stale-config. Pin both the exclusion and the cross-generation stability.
  //
  // 日本語
  // 起動ピン（launch pin）は再実行のたびに isDeepStrictEqual（深い厳密比較）で比較される。世代（generation）
  // ごとに変わる client-files のツール名がピンに入ってはならない。入ると、世代を切り替える再接続で
  // 記述子が変わり stale-config（設定が古い）エラーになってしまう。除外と、世代をまたいだ安定性の両方を固定する。
  // 【補足】client-files は利用者の手元ファイルを MCP 風ツールとして公開する仕組みで、ツール名
  // 'mcp_<32桁>' は接続世代ごとに変わる。ピンには安定名の read_file だけが入ることを確認する。
  broker.capabilityDigest = MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST;
  const pin = {
    extensionId: 'review',
    packageRevision: 1,
    packageDigest: 'a'.repeat(64),
  };
  const descriptor = {
    configRevision: 1,
    bundleRef: await session.resources.publish(
      'managed-extension-config-bundle',
      Buffer.from('{}'),
    ),
    pin,
    contributionsRef: await session.resources.publish(
      'managed-extension-contributions',
      Buffer.from('{}'),
    ),
    agentName: 'review:auditor',
    toolNames: [],
  };
  let cfToolName = 'mcp_' + '1'.repeat(32);
  const clientFiles = {
    tools: () => [
      {
        name: cfToolName,
        description: 'MCP tool: "read_file"',
        parametersJsonSchema: { type: 'object' },
      },
    ],
    catalogs: () => [
      {
        serverId: 'local-files',
        generation: 1,
        tools: [{ name: 'read_file', inputSchema: {} }],
      },
    ],
    resolve: (name: string) =>
      name === cfToolName ? { name: 'read_file', inputSchema: {} } : undefined,
    invoke: vi.fn(async () => ({ content: [] })),
  } as unknown as import('./hosted-client-files-session.js').HostedClientFilesSession;
  const extensionExtras = {
    extensionAgents: [{ name: descriptor.agentName, descriptor }],
    extensionConfig: {
      revision: 1,
      packages: [{ pin, assetRoot: 'extension://review/' }],
    },
    clientFiles,
  };
  // 【補足】拡張エージェントをフォアグラウンド起動して完了まで進め、起動スナップショットに
  // 記録されたツール名一覧（extensionAgent.toolNames）を返すヘルパー。
  const launchToolNames = async (callId: string) => {
    const turn = createTurn(
      0,
      undefined,
      'prompt',
      true,
      false,
      true,
      undefined,
      'hosted-workspace-shell/1',
      false,
      true,
      () => true,
      extensionExtras,
    );
    turn.setChildModelRoute('model', {
      authType: 'openai',
      endpointDigest: 'a'.repeat(64),
      providerPin: 'b'.repeat(64),
    });
    const running = executeAgent(
      turn,
      call(
        {
          description: 'extension audit',
          prompt: 'review the package',
          subagent_type: descriptor.agentName,
          run_in_background: false,
        },
        callId,
      ),
    );
    await vi.waitFor(
      () => expect(children.record(`prompt:${callId}`)).toBeDefined(),
      { timeout: 10_000 },
    );
    const launch = await children.publicLaunchSnapshot(`prompt:${callId}`);
    expect(launch?.version).toBe(2);
    const toolNames =
      launch?.version === 2 ? launch.extensionAgent?.toolNames : undefined;
    await children.dispatchStarted(`prompt:${callId}`, {
      dispatchId: `dispatch-${callId}`,
      runtime: { runtimeBindingId: `binding-${callId}`, generation: '1' },
    });
    await children.attach(`prompt:${callId}`, randomUUID());
    await children.settleCompleted(`prompt:${callId}`, {
      result: Buffer.from('extension child result'),
      receipt: Buffer.from('{"outcome":"settled"}'),
    });
    await children.accept(`prompt:${callId}`);
    await running;
    return toolNames;
  };
  const first = await launchToolNames('call-1');
  expect(first).toContain('read_file');
  expect(first).not.toContain(cfToolName);
  // Rotate the registration's generation: the advertised tool name changes,
  // but the durable pin must be identical (no ephemeral name, no stale-config).
  // 登録の世代を切り替える。公開されるツール名は変わるが、永続ピンは同一でなければならない
  // （一時的な名前を含まず、stale-config も起きない）。
  cfToolName = 'mcp_' + '2'.repeat(32);
  const second = await launchToolNames('call-2');
  expect(second).not.toContain(cfToolName);
  expect(second).toEqual(first);
});

// The wake-turn id already embeds its commissioning run id
// (`<childRunId>:accept:notify`); using it verbatim as the launch base
// grows one suffix per chained hop into the 128-char lineage bound. The
// derived key is a bounded digest of the same stable name — every hop
// stays at 17 chars plus the call id.
//
// 日本語
// ウェイクターン（子の完了通知で起こされるターン）の ID には、それを発注したラン ID がすでに埋め込まれている
// （`<childRunId>:accept:notify`）。これをそのまま起動の基底 ID に使うと、連鎖のたびに接尾辞が 1 つずつ伸び、
// 系譜（lineage）の上限 128 文字に達してしまう。導出キーは同じ安定名から作った長さ固定のダイジェストなので、
// どの段でも「17 文字 + callId」に収まる。
// 【補足】17 文字 = 16 桁の 16 進ダイジェスト + 区切りの ':'。2 段目も同じ長さになることを確認する。
it('bounds chained background launches from wake turns', async () => {
  const wakeOne = createTurn(0, undefined, 'root-run:accept:notify');
  await executeAgent(
    wakeOne,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: true,
    }),
  );
  const hopOne = session.authority.extensionRecordsInDomain('child_run')[0];
  expect(hopOne?.recordId).toMatch(/^[0-9a-f]{16}:call-1$/);
  const wakeTwo = createTurn(0, undefined, `${hopOne?.recordId}:accept:notify`);
  await executeAgent(
    wakeTwo,
    call(
      {
        description: 'second hop',
        prompt: 'review the second change',
        run_in_background: true,
      },
      'call-9',
    ),
  );
  const ids = session.authority
    .extensionRecordsInDomain('child_run')
    .map((record) => record.recordId);
  expect(ids).toHaveLength(2);
  expect(ids[1]).toMatch(/^[0-9a-f]{16}:call-9$/);
  expect(ids.every((id) => id.length <= 48)).toBe(true);
});

it('refuses a foreground agent call that shares its batch with a non-agent tool', async () => {
  const turn = createTurn();
  // A sibling tool would hold the Workspace mount for exactly the wait a
  // foreground answer needs — a deadlock, not a refusal, by accident-order.
  // 兄弟のツールは、フォアグラウンドの回答が必要とする待機の間ずっとワークスペースのマウントを握ってしまう ──
  // 実行順序次第で、拒否ではなくデッドロックになる。
  // 【補足】そのため、フォアグラウンドの agent と非 agent ツール（ここではシェル）の同居バッチは拒否する。
  const batch = await turn.execute(
    [
      call(
        {
          description: 'audit the diff',
          prompt: 'review the change',
          run_in_background: false,
        },
        'call-1',
      ),
      (() => {
        const shell = call({ description: 'noop', prompt: 'noop' }, 'call-2');
        shell.name = 'run_shell_command';
        shell.args = { command: 'echo ok' };
        return shell;
      })(),
    ],
    [
      {
        functionCall: {
          id: 'x',
          name: 'agent',
          args: { description: 'd', prompt: 'p', run_in_background: false },
        },
      },
      {
        functionCall: {
          id: 'y',
          name: 'run_shell_command',
          args: { command: 'echo ok' },
        },
      },
    ],
    'model',
    new AbortController().signal,
  );
  expect(JSON.stringify(batch)).toContain('cannot share a batch');
  expect(JSON.stringify(batch)).not.toContain('audit-started');
});

// 【補足】agent だけのバッチは拒否されず、マウントも取らない。
it('admits a batch of only agent calls, foregrounded or queued', async () => {
  const turn = createTurn();
  const responses = await executeAgent(
    turn,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: true,
    }),
  );
  expect(JSON.stringify(responses)).not.toContain('cannot share a batch');
  expect(broker.acquire).not.toHaveBeenCalled();
});

// 【補足】「セッション所有者がマウントを保持しているため子を起動できない」旨の拒否文言。以降のフック系テストで共通に使う。
const mountRefusal = HOSTED_CHILD_MOUNT_REFUSALS.sessionOwner;

// 【補足】指定したフック記述子を 1 件だけ含むフックカタログを、Broker の hookControl モック経由で読み込ませ、
// 「一度開いて閉じたセッションを復元（restore）した」状態の HostedHookSession を返すヘルパー。
// 復元直後はまだマウントを保持していない（mountHeld=false）ことも確認している。
// hookControl モックは 'hook-catalog' 操作にはカタログを、それ以外（hook-execute 等）には成功結果を返す。
async function restoredHooks(
  descriptor: Pick<ManagedHookDescriptor, 'eventName' | 'config'> &
    Partial<ManagedHookDescriptor>,
): Promise<HostedHookSession> {
  const pin = {
    catalogId: 'deployment',
    catalogRevision: 1,
    definitionDigest: 'a'.repeat(64),
  };
  broker.hookControl.mockImplementation(async (operation) => ({
    operationId: operation.operationId,
    state: 'settled',
    ...(operation.kind === 'hook-catalog'
      ? {
          catalog: {
            ...pin,
            hooks: [
              {
                hookId: 'result',
                sequential: false,
                async: false,
                failClosed: true,
                onceKey: null,
                ...descriptor,
              },
            ],
          },
        }
      : {
          result: {
            success: true,
            outcome: 'success',
            duration: 1,
            output: {},
          },
        }),
  }));
  const options = { baseUrl: 'http://127.0.0.1:1', token: 'test' };
  const initial = new HostedHookSession(options, session, pin);
  await initial.ensureReady();
  await initial.close();
  const restored = new HostedHookSession(options, session, pin);
  await restored.ensureReady();
  expect(restored.mountHeld).toBe(false);
  return restored;
}

// 【補足】ツール結果に関するフックイベント。これらのフックは後で（子の完了後なども含め）マウントを取って
// 実行される可能性があるため、子の起動可否に影響する。
const resultEvents = [
  HookEventName.PostToolUse,
  HookEventName.PostToolUseFailure,
  HookEventName.PostToolBatch,
];

it.each(
  resultEvents.flatMap((eventName) =>
    ['command', 'http', 'function'].flatMap((type) =>
      [false, true].map((background) => ({ eventName, type, background })),
    ),
  ),
)(
  // 【補足】3 イベント × 3 種類（command / http / function）× フォア/バックグラウンドの全組み合わせで、
  // マウントを必要とする結果フックが復元されていれば、子を受理する前に拒否することを確認する。
  // 拒否文は「バックグラウンドで実行せよ」「新しいターンで」といった効かない回避策を勧めず、
  // 「通常のツールで作業せよ」というターン内の対処を案内する。
  'refuses restored $eventName $type Hooks before child admission (background=$background)',
  async ({ eventName, type, background }) => {
    const hooks = await restoredHooks({
      eventName,
      config: { type: type as 'command' | 'http' | 'function' },
    });
    const turn = createTurn(0, undefined, 'prompt', false, false, true, hooks);
    try {
      expect(hooks.hasMountableToolResultHooks).toBe(true);
      const result = await executeAgent(
        turn,
        call({
          description: 'audit',
          prompt: 'review',
          run_in_background: background,
        }),
      );
      expect(JSON.stringify(result)).toContain(mountRefusal);
      expect(JSON.stringify(result)).not.toContain('run it in the background');
      expect(JSON.stringify(result)).not.toContain('fresh turn');
      // The marker above survives any reword; this pins the in-turn remedy.
      // 上の目印（mountRefusal）は文言を言い換えても残る。こちらはターン内での対処方法を固定する。
      expect(JSON.stringify(result)).toContain('ordinary tools');
      expect(
        session.authority.extensionRecordsInDomain('child_run'),
      ).toHaveLength(0);
    } finally {
      await turn.finish();
      await hooks.close();
    }
  },
);

// The getter scans the catalog without dispatch's `matcher` predicate, and
// that breadth is the contract: a background child outlives this turn, so a
// later tool can match a hook whose matcher can never match `tool_name: 'agent'`.
// このゲッター（hasMountableToolResultHooks）は、ディスパッチ時の `matcher` 条件を使わずにカタログを走査する。
// その広さこそが契約である。バックグラウンドの子はこのターンより長生きするので、`tool_name: 'agent'` には
// 決して一致しない matcher（ここでは read_file）を持つフックでも、後の別ツールが一致し得る。
it('refuses a background child on a result Hook whose matcher cannot match agent', async () => {
  const hooks = await restoredHooks({
    eventName: HookEventName.PostToolUse,
    config: { type: 'command' },
    matcher: 'read_file',
  });
  const turn = createTurn(0, undefined, 'prompt', false, false, true, hooks);
  try {
    expect(hooks.hasMountableToolResultHooks).toBe(true);
    const result = await executeAgent(
      turn,
      call({
        description: 'audit',
        prompt: 'review',
        run_in_background: true,
      }),
    );
    expect(JSON.stringify(result)).toContain(mountRefusal);
    expect(
      session.authority.extensionRecordsInDomain('child_run'),
    ).toHaveLength(0);
  } finally {
    await turn.finish();
    await hooks.close();
  }
});

// The eligibility filter and the event filter are orthogonal, so the
// controls exercise the three ineligible shapes on one event and the event
// filter on the single off-event row. The refusal side above already sweeps
// every non-prompt type across all three result events.
//
// 日本語
// 適格性（eligibility）フィルタとイベントフィルタは直交しているので、対照群（controls）では 1 つのイベントで
// 3 つの不適格パターンを試し、イベントフィルタは対象外イベントの 1 行だけで試す。拒否側は上で、prompt 以外の
// 全種類を 3 つの結果イベントすべてにわたって網羅済み。
// 【補足】ここに並ぶのは「子の起動を妨げない」フック: prompt 型（マウント不要）、無効化済み（enabled: false）、
// 信頼されていない出所（sourceTrusted: false）、結果イベント以外（Stop）。
const admissionControls: Array<
  Pick<ManagedHookDescriptor, 'eventName' | 'config'> &
    Partial<ManagedHookDescriptor>
> = [
  {
    eventName: HookEventName.PostToolUse,
    config: { type: HookType.Prompt, prompt: 'check' },
  },
  {
    eventName: HookEventName.PostToolUse,
    config: { type: 'command' as const },
    enabled: false,
  },
  {
    eventName: HookEventName.PostToolUse,
    config: { type: 'command' as const },
    sourceTrusted: false,
  },
  { eventName: HookEventName.Stop, config: { type: 'command' } },
];

it.each([false, true])(
  // 【補足】「一度だけ（once）」実行されるフックがすでに消費済み（実行・決着済み）なら、復元後に再び走ることはなく
  // マウントも不要なので、子の起動を許可する。hook-execute の呼び出し回数が 1 回のまま増えないことも確認する。
  // フォアグラウンドの場合は子を即失敗させて待機を終わらせている。
  'admits a child after restoring a consumed once Hook (background=%s)',
  async (background) => {
    const original = await restoredHooks({
      eventName: HookEventName.PostToolUse,
      config: { type: 'command' },
      onceKey: 'result-once',
    });
    const hooks = new HostedHookSession(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      original.getCatalog()!,
    );
    const turn = createTurn(0, undefined, 'prompt', false, false, true, hooks);
    const childSession = children;
    try {
      expect(original.hasMountableToolResultHooks).toBe(true);
      await original.fire(
        HookEventName.PostToolUse,
        'seed-once',
        { tool_name: 'agent', tool_use_id: 'seed-once' },
        new AbortController().signal,
      );
      expect(
        broker.hookControl.mock.calls.filter(
          ([operation]) => operation.kind === 'hook-execute',
        ),
      ).toHaveLength(1);
      await original.close();
      await hooks.ensureReady();
      expect(hooks.mountHeld).toBe(false);
      const [result] = await Promise.all([
        executeAgent(
          turn,
          call({
            description: 'audit',
            prompt: 'review',
            run_in_background: background,
          }),
        ),
        (async () => {
          if (background) return;
          await vi.waitFor(
            () => expect(childSession.record('prompt:call-1')).toBeDefined(),
            { timeout: 10_000 },
          );
          await childSession.settleFailed('prompt:call-1', {
            stopReason: 'creation_failed',
            reason: null,
            started: false,
          });
        })(),
      ]);
      expect(JSON.stringify(result)).not.toContain(mountRefusal);
      expect(childSession.record('prompt:call-1')).toBeDefined();
      expect(
        broker.hookControl.mock.calls.filter(
          ([operation]) => operation.kind === 'hook-execute',
        ),
      ).toHaveLength(1);
    } finally {
      await turn.finish();
      await original.close();
      await hooks.close();
    }
  },
);

// Sibling of the row above with the once-Hook left *unsettled*: that is the
// record `executeHook` re-drives on a restored Session, and re-driving it
// takes the Session-owned mount, so the child must still be refused.
// 上の行の兄弟版で、once フックが「未決着（unsettled）」のまま残っている場合。それは復元したセッションで
// `executeHook` が再実行（re-drive）する記録であり、再実行にはセッション所有のマウントが必要なので、
// 子は引き続き拒否されなければならない。
it('refuses a child while a once Hook is committed but unsettled', async () => {
  const original = await restoredHooks({
    eventName: HookEventName.PostToolUse,
    config: { type: 'command' },
    onceKey: 'result-once',
    async: true,
  });
  const catalog = original.getCatalog()!;
  // 'hook-execute' admits then stays running; 'hook-status' never answers, so
  // the execution is committed as dispatch_started and never settles.
  // 'hook-execute' は受理された後 running のまま。'hook-status' は決して応答しないので、
  // 実行は dispatch_started としてコミットされたまま決着しない。
  // 【補足】new Promise<never>(() => {}) は永遠に解決しない Promise で、「応答が返らない」状況を表す。
  const unsettled = new Promise<never>(() => {});
  broker.hookControl.mockImplementation((operation) => {
    if (operation.kind === 'hook-catalog')
      return Promise.resolve({
        operationId: operation.operationId,
        state: 'settled',
        catalog,
      });
    if (operation.kind === 'hook-execute')
      return Promise.resolve({
        operationId: operation.operationId,
        state: 'running',
      });
    return unsettled;
  });
  await original.fire(
    HookEventName.PostToolUse,
    'seed-once',
    { tool_name: 'agent', tool_use_id: 'seed-once' },
    new AbortController().signal,
  );
  const hooks = new HostedHookSession(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    catalog,
  );
  const turn = createTurn(0, undefined, 'prompt', false, false, true, hooks);
  await hooks.ensureReady();
  expect(hooks.mountHeld).toBe(false);
  expect(hooks.hasUnsettledExecutions).toBe(true);
  expect(hooks.hasMountableToolResultHooks).toBe(true);
  const result = await executeAgent(
    turn,
    call({
      description: 'audit',
      prompt: 'review',
      run_in_background: true,
    }),
  );
  expect(JSON.stringify(result)).toContain(mountRefusal);
  expect(children.record('prompt:call-1')).toBeUndefined();
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
  await turn.finish();
});

it.each(
  admissionControls.flatMap((descriptor) =>
    [false, true].map((background) => ({ descriptor, background })),
  ),
)(
  // 【補足】上の admissionControls の各フックでは子の起動が許可されることを確認する（対照実験）。
  // prompt 型フック用に setPromptHookRunner で常に成功を返すランナーを差し込んでいる。
  'admits result-Hook controls %# (background=$background)',
  async ({ descriptor, background }) => {
    const hooks = await restoredHooks(descriptor);
    const turn = createTurn(0, undefined, 'prompt', false, false, true, hooks);
    turn.setPromptHookRunner(async (hookConfig, eventName) => ({
      hookConfig,
      eventName,
      success: true,
      duration: 1,
      output: {},
    }));
    const childSession = children;
    try {
      const [result] = await Promise.all([
        executeAgent(
          turn,
          call({
            description: 'audit',
            prompt: 'review',
            run_in_background: background,
          }),
        ),
        (async () => {
          if (background) return;
          await vi.waitFor(
            () => expect(childSession.record('prompt:call-1')).toBeDefined(),
            { timeout: 10_000 },
          );
          await childSession.settleFailed('prompt:call-1', {
            stopReason: 'creation_failed',
            reason: null,
            started: false,
          });
        })(),
      ]);
      expect(JSON.stringify(result)).not.toContain(mountRefusal);
      expect(childSession.record('prompt:call-1')).toBeDefined();
    } finally {
      await turn.finish();
      await hooks.close();
    }
  },
);

// The Turn-owned arm the Session-owner refusal must not swallow. A
// Turn-owned mount releases at this Turn's finish, so its background and
// fresh-turn advice is real, unlike the Session-scoped hold tested below.
// セッション所有者向けの拒否に飲み込まれてはならない「ターン所有」の経路。ターン所有のマウントは
// このターンの finish で解放されるので、「バックグラウンドで」「新しいターンで」という助言は実際に有効である
// （下でテストするセッション単位の保持とは異なる）。
// 【補足】resumeCommittedResults を呼ぶとターン自身がマウントを取得する（モック Broker の acquired=true）。
// その状態でのフォアグラウンド起動は、ターン用の拒否文言（HOSTED_CHILD_MOUNT_REFUSALS.turn）で拒否される。
it('refuses a foreground agent call while this Turn holds the mount', async () => {
  const turn = createTurn();
  await turn.resumeCommittedResults(new AbortController().signal);
  const refused = await executeAgent(
    turn,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: false,
    }),
  );
  expect(JSON.stringify(refused)).toContain(HOSTED_CHILD_MOUNT_REFUSALS.turn);
  expect(JSON.stringify(refused)).not.toContain(mountRefusal);
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// The `!agentBackground` half of that arm: a Turn-owned mount releases at
// finish(), so the background route it advises really does work here.
// その経路の `!agentBackground` 側の半分。ターン所有のマウントは finish() で解放されるので、
// 助言どおりのバックグラウンド起動はここでは実際に機能する。
it('admits a background agent call while this Turn holds the mount', async () => {
  const turn = createTurn();
  await turn.resumeCommittedResults(new AbortController().signal);
  const admitted = executeAgent(
    turn,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: true,
    }),
  );
  expect(JSON.stringify(await admitted)).not.toContain(
    HOSTED_CHILD_MOUNT_REFUSALS.turn,
  );
  expect(children.record('prompt:call-1')).toBeDefined();
  await turn.finish();
});

// Pins the arm order the comment at the Turn-owned arm depends on. With both
// holds live, the Session-scoped arm must answer: a Session-owned mount
// survives the Turn, so the Turn arm's background and fresh-turn advice
// cannot release it and would be dead advice. Swapping the arms keeps this
// refusing, but with the wrong remedy.
//
// 日本語
// ターン所有の経路にあるコメントが前提とする、判定の順序を固定する。両方の保持が有効なときは、
// セッション単位の経路が答えなければならない。セッション所有のマウントはターンより長生きするので、
// ターン経路の「バックグラウンドで」「新しいターンで」という助言では解放できず、無意味な助言になる。
// 2 つの経路を入れ替えても拒否はされるが、対処法が間違ったものになる。
it('answers a foreground child with the Session refusal when both holds are live', async () => {
  const turn = createTurnWithOwnerMount('hooks', true);
  await turn.resumeCommittedResults(new AbortController().signal);
  const refused = await executeAgent(
    turn,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: false,
    }),
  );
  expect(JSON.stringify(refused)).toContain(mountRefusal);
  expect(JSON.stringify(refused)).not.toContain(
    HOSTED_CHILD_MOUNT_REFUSALS.turn,
  );
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// The 1292-refusal must key off the Session's actual mount owners, not
// only the turn's own `acquired` flag: the Hook catalog or MCP owner can
// retain the mount until their Session-scoped close, and an agent-only
// foreground batch then still blocks the child on that mount.
// 1292 番の拒否は、ターン自身の `acquired` フラグだけでなく、セッションの実際のマウント所有者を基準に
// しなければならない。フックカタログや MCP オーナーはセッション単位の close までマウントを保持し続ける
// ことがあり、その場合 agent だけのフォアグラウンドバッチでも子はそのマウントで止まってしまう。
it('refuses a foreground agent call while a Session owner holds the mount', async () => {
  for (const owner of ['hooks', 'mcp'] as const) {
    const turn = createTurnWithOwnerMount(owner, true);
    const refused = await executeAgent(
      turn,
      call({
        description: 'audit the diff',
        prompt: 'review the change',
        run_in_background: false,
      }),
    );
    expect(JSON.stringify(refused)).toContain(mountRefusal);
    expect(JSON.stringify(refused)).not.toContain('audit-started');
  }
  // The same Session owners without the hold admit the batch.
  // 同じセッション所有者でも、マウントを保持していなければバッチは受理される。
  const unheld = createTurnWithOwnerMount('hooks', false);
  const driving = (async () => {
    const childRunId = 'prompt:call-1';
    for (;;) {
      if (children.record(childRunId) !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await children.settleFailed(childRunId, {
      stopReason: 'creation_failed',
      reason: null,
      started: false,
    });
  })();
  const admitted = (
    await Promise.all([
      executeAgent(
        unheld,
        call(
          {
            description: 'audit the diff',
            prompt: 'review the change',
            run_in_background: false,
          },
          'call-1',
        ),
      ),
      driving,
    ])
  )[0];
  expect(JSON.stringify(admitted)).not.toContain(mountRefusal);
});

// R1-62: an admitted agent launch dispatches like any executed call —
// the agent path bypasses the Broker pipeline that would have written
// its tool.intent, so PostToolUse must fire for it, not only PreToolUse.
// R1-62: 受理された agent 起動は、他の実行済み呼び出しと同様にディスパッチされたものとして扱う ──
// agent の経路は tool.intent を書くはずの Broker パイプラインを通らないので、PreToolUse だけでなく
// PostToolUse も発火させなければならない。
it('fires PostToolUse for an admitted agent launch', async () => {
  const events: string[] = [];
  const turn = createTurnWithOwnerMount('hooks', false, undefined, events);
  await executeAgent(
    turn,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: true,
    }),
  );
  expect(events).toContain('PreToolUse');
  expect(events).toContain('PostToolUse');
});

// R1-62's recovery arm: a resumed committed result never re-drives the
// launch, and a reconstructed turn's in-memory dispatch set starts empty
// — the durable child_run record is the dispatch evidence that survives.
// R1-62 の回復経路。再開されたコミット済み結果は起動を再実行しないし、作り直されたターンのメモリ上の
// ディスパッチ集合は空から始まる ── 生き残るディスパッチの証拠は永続的な child_run 記録である。
// 【補足】1 つ目のターンの結果（saved）を、新しいターンの resumeHookResults に渡して PostToolUse が発火することを確認する。
it('fires PostToolUse on resumed results through the durable launch record', async () => {
  const firstEvents: string[] = [];
  const first = createTurn(0, firstEvents);
  const saved = await executeAgent(
    first,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: true,
    }),
  );
  expect(firstEvents).toContain('PostToolUse');
  const recoveredEvents: string[] = [];
  const recovered = createTurn(0, recoveredEvents);
  await recovered.resumeHookResults(
    saved,
    'model',
    new AbortController().signal,
  );
  expect(recoveredEvents).toContain('PostToolUse');
});

// The same arm on a wake turn: the launcher's collapsed key is the only
// name the record carries, so a resumed wake turn reading the verbatim
// prompt id would find nothing — a shared derivation points both at the
// same name. Without it, PostToolUse vanishes silently for wake turns.
// 同じ経路をウェイクターンで。起動側が畳み込んだ（ダイジェスト化した）キーが記録の持つ唯一の名前なので、
// 再開したウェイクターンがプロンプト ID をそのまま使って探しても何も見つからない ── 共通の導出関数で
// 両者を同じ名前に向ける。これが無いと、ウェイクターンでは PostToolUse が黙って消えてしまう。
it('fires PostToolUse on resumed results of a wake-turn launch', async () => {
  const firstEvents: string[] = [];
  const first = createTurn(0, firstEvents, 'root-run:accept:notify');
  const saved = await executeAgent(
    first,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: true,
    }),
  );
  expect(firstEvents).toContain('PostToolUse');
  const recoveredEvents: string[] = [];
  const recovered = createTurn(0, recoveredEvents, 'root-run:accept:notify');
  await recovered.resumeHookResults(
    saved,
    'model',
    new AbortController().signal,
  );
  expect(recoveredEvents).toContain('PostToolUse');
});

// The window between the admission-time check and the PreToolUse fire:
// a restored command Hook acquires and retains the mount inside fire(),
// and the revalidation must still refuse the launch even when the Hook
// changed none of the call's arguments.
// 受理時のチェックと PreToolUse の発火の間の隙間。復元された command フックは fire() の中でマウントを
// 取得・保持することがあり、フックが呼び出しの引数を何も変えなかった場合でも、再検証で起動を拒否しなければならない。
// 【補足】onFire コールバックで hook.mountHeld = true にして「フック実行中にマウントを取った」状況を作る。
it('refuses a foreground agent call whose PreToolUse Hook took the mount', async () => {
  const turn = createTurnWithOwnerMount('hooks', false, (hook) => {
    hook.mountHeld = true;
  });
  const refused = await executeAgent(
    turn,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: false,
    }),
  );
  expect(JSON.stringify(refused)).toContain(mountRefusal);
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// A PermissionRequest Hook runs after the call's PreToolUse and may take
// the mount there: the admission after the last Hook still refuses.
// PermissionRequest フックは呼び出しの PreToolUse の後に走り、そこでマウントを取ることがある。
// 最後のフックの後に行う受理判定でも、やはり拒否する。
// 【補足】PermissionRequest を発火させるため、承認モード default の approval（defaultApproval()）を渡している。
it('refuses a foreground agent call whose PermissionRequest Hook took the mount', async () => {
  const fireEvents: string[] = [];
  const turn = createTurnWithOwnerMount(
    'hooks',
    false,
    (hook, eventName) => {
      if (eventName === HookEventName.PermissionRequest) hook.mountHeld = true;
    },
    fireEvents,
    defaultApproval(),
  );
  const refused = await executeAgent(
    turn,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: false,
    }),
  );
  expect(fireEvents.slice(0, 2)).toEqual([
    HookEventName.PreToolUse,
    HookEventName.PermissionRequest,
  ]);
  expect(JSON.stringify(refused)).toContain(mountRefusal);
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// The launch reads the input the Hooks left: its envelope carries the final
// prompt and description, and the final run_in_background picks how its
// result returns. An agent-only batch still binds no parent mount.
// 起動は、フックが書き換えた後の入力を読む。起動エンベロープには最終的な prompt と description が入り、
// 最終的な run_in_background が結果の返し方を決める。agent だけのバッチは、やはり親のマウントを取らない。
// 【補足】入力は モデル → PreToolUse の updatedInput（pre）→ PermissionRequest の updatedInput（final）と
// 2 段階で書き換わる。各フックが受け取った tool_input と、記録された起動エンベロープの内容で確認する。
// final で run_in_background: true になるため、フォアグラウンド指定だった呼び出しもバックグラウンド（sent）になる。
it('launches a child agent from the input its Hooks left', async () => {
  const model = {
    description: 'model task',
    prompt: 'model prompt',
    run_in_background: false,
  };
  const pre = { ...model, description: 'pre task', prompt: 'pre prompt' };
  const final = {
    description: 'final task',
    prompt: 'final prompt',
    run_in_background: true,
  };
  const inputs: unknown[] = [];
  const turn = createTurnWithOwnerMount(
    'hooks',
    false,
    (_hook, eventName, fields) => {
      inputs.push(fields['tool_input']);
      if (eventName === HookEventName.PreToolUse)
        return { hookSpecificOutput: { updatedInput: pre } };
      if (eventName === HookEventName.PermissionRequest)
        return {
          hookSpecificOutput: {
            decision: { behavior: 'allow', updatedInput: final },
          },
        };
      return undefined;
    },
    undefined,
    defaultApproval(),
  );
  const responses = await executeAgent(turn, call(model));
  expect(inputs.slice(0, 2)).toEqual([model, pre]);
  const record = children.record('prompt:call-1')!;
  expect(record.completion).toBe('sent');
  expect(
    decodeChildLaunchEnvelope(await session.resources.read(record.inputRef)),
  ).toMatchObject({ description: 'final task', prompt: 'final prompt' });
  expect(JSON.stringify(responses)).toContain('started in the background');
  // The Turn's own acquisition binds its file history; none happened.
  // ターン自身がマウントを取得するとファイル履歴（file history）が紐付くが、それは起きなかった。
  expect(broker.fileHistory).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
});

// 【補足】コンストラクタ第 9 引数（index 8）の承認設定。mode 'default' はツール実行ごとに承認を求める
// モードで、PermissionRequest フックが発火する条件になる。
function defaultApproval(): ConstructorParameters<
  typeof HostedWorkspaceToolTurn
>[8] {
  return {
    settings: { mode: 'default', timeoutMs: 60_000 },
    waiters: new HostedApprovalWaiters(),
  };
}

// 【補足】フックまたは MCP の「セッション所有者」スタブを組み込んだターンを作るヘルパー。
// - held: 所有者がマウントを保持しているか（mountHeld）
// - onFire: フック発火時に呼ばれ、mountHeld を書き換えたり updatedInput 等の出力を返したりできる
// - fireEvents: 発火したイベント名の記録先
// - approval: 承認設定（PermissionRequest を発火させたいときに渡す）
// commitRecord は記録を書かずに UUID だけ返す簡易版（このヘルパーを使うテストはジャーナル内容を見ないため）。
function createTurnWithOwnerMount(
  owner: 'hooks' | 'mcp',
  held: boolean,
  onFire?: (
    sessionOwner: { mountHeld: boolean },
    eventName: string,
    fields: Record<string, unknown>,
  ) => unknown,
  fireEvents?: string[],
  approval?: ConstructorParameters<typeof HostedWorkspaceToolTurn>[8],
): HostedWorkspaceToolTurn {
  const ownerBroker = new (HostedWorkspaceBroker as unknown as new (
    ...args: unknown[]
  ) => HostedWorkspaceBroker)(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    sessionKey,
    'owner',
  );
  const sessionOwner = {
    broker: ownerBroker,
    mountHeld: held,
    ensureReady: () => Promise.resolve(),
    acquire: () => Promise.resolve(),
    refresh: () => Promise.resolve(),
    tools: () => [],
    toolInput: () => undefined,
    fire: (
      eventName: string,
      _occurrenceId: string,
      fields: Record<string, unknown>,
    ) => {
      fireEvents?.push(eventName);
      return Promise.resolve(onFire?.(sessionOwner, eventName, fields) ?? []);
    },
    close: () => Promise.resolve(),
  };
  return new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    createManagedHarnessHandle(session),
    'prompt',
    async () => randomUUID(),
    messageFitsInline,
    undefined,
    {
      resources: session.resources,
      assertWritable: async () => undefined,
    },
    approval,
    {
      profile: 'hosted-workspace-shell/1',
      childAgents: {
        funnel: children,
        depth: 0,
        queueConsumption: (childRunId) => consumption.push(childRunId),
      },
      ...(owner === 'hooks'
        ? {
            hooks:
              sessionOwner as unknown as import('./hosted-hook-session.js').HostedHookSession,
          }
        : {
            mcp: sessionOwner as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
          }),
    },
  );
}
