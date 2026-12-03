/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-workspace-tool-turn.ts の HostedWorkspaceToolTurn のうち、
// `workflow` ツール（モデルがインラインの JavaScript ワークフロースクリプトを渡し、それを実行する
// 子セッションを 1 つ起動する機能、#13803）の受け入れ判定（admission）と結果の受け渡しを検証するテスト。
// - 本物のマネージドセッション（openManagedSession。一時ディレクトリ上のセッションストア）と本物の
//   HostedChildAgentSession（子ラン = child_run レコードの台帳）を使い、リモートのワークスペースブローカー
//   （HostedWorkspaceBroker）だけをモックする。子ランの進行（開始→完了など）はテスト側が手で進める。
// - 主な観点: (1) 定義ピン（スクリプトの SHA-256 で実行内容を固定）、(2) 引数・スクリプトの検証と、
//   モデルが直せる誤りはレコードを作る前にツール結果として拒否すること、(3) 起動数・同時実行数の上限を
//   子エージェント（agent ツール）と共有すること、(4) 再実行（replay）しても子を二重に作らないこと、
//   (5) フォアグラウンド実行（run_in_background=false）の待機と、失敗・回復不能時に永久に待たないこと。
// - 成否の多くは「ツール結果（Part[]）を JSON 化した文字列に特定の文言が含まれるか」と、
//   session.authority.extensionRecordsInDomain('child_run')（コミット済み子ランの数）で判定する。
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
import { managedExtensionRecordKey } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-projection.js';
import {
  MANAGED_CHILD_LIMITS,
  decodeWorkflowLaunchEnvelope,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import {
  HOSTED_CHILD_MOUNT_REFUSALS,
  HostedWorkspaceToolTurn,
  HOSTED_WORKFLOW_TOOL,
  workflowDefinitionPin,
} from './hosted-workspace-tool-turn.js';
import { HostedChildAgentSession } from './hosted-child-agent-session.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';

// #13803: the kind gate admits `workflow` for real, so the suite runs
// without an enablement mock except where a test proves the unlisted
// refusal; that case narrows the gate for `workflow` alone.
//
// 日本語
// #13803: 子ランの種別ゲート（kind gate）は実際に `workflow` を許可しているので、このテスト群は
// 有効化のためのモックなしで動く。例外は「一覧にない種別は拒否される」ことを証明するテストで、
// その場合だけ `workflow` に限ってゲートを狭める。
// 【補足】vi.hoisted() は vi.mock() のファクトリ（ファイル先頭に巻き上げられて import より先に実行される）
// から参照できる値を作るための仕組み。gateDown.workflow=true にすると、'workflow' の確認を
// 存在しない種別 'unlisted-kind' の確認にすり替え、本物の実装に拒否させる。
const gateDown = vi.hoisted(() => ({ workflow: false }));
vi.mock(
  '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js')
      >();
    return {
      ...actual,
      assertManagedSessionChildRunKindEnabled: (kind: string) => {
        if (kind === 'workflow' && gateDown.workflow) {
          actual.assertManagedSessionChildRunKindEnabled('unlisted-kind');
          return;
        }
        actual.assertManagedSessionChildRunKindEnabled(kind);
      },
    };
  },
);

// 【補足】リモートのワークスペースランタイムへの窓口 HostedWorkspaceBroker のモック。
// 本物はネットワーク越しにシェル実行やファイル操作を依頼するが、ワークフロー起動はワークスペースの
// マウント（acquire）を必要としないはずなので、全メソッドを空のモックにして呼ばれ方だけを確認する
// （例: 'commits a pinned workflow launch...' で acquire が呼ばれないことを検証）。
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

// 【補足】テストごとに beforeEach で作り直す共有状態:
// - root: 一時ディレクトリ、session: マネージドセッション本体、children: 子ランの台帳、
// - sessionKey: テナント/ワークスペース/セッションの識別子、
// - consumption: 親が子の結果を「消費」したと通知された childRunId の記録（queueConsumption の呼び出し履歴）。
let root: string;
let session: ManagedSession;
let children: HostedChildAgentSession;
let sessionKey: { tenantId: string; workspaceId: string; sessionId: string };
let consumption: string[];

// 【補足】「このメッセージはセッションストアにインラインで保存できる大きさか」を判定するコンストラクター
// 第 6 引数のモック。既定では常に true（収まる）とする。
const messageFitsInline = vi.fn<
  ConstructorParameters<typeof HostedWorkspaceToolTurn>[5]
>(() => true);

// 【補足】テストで使う最小のワークフロースクリプト。先頭の `export const meta = {...}` の name（'audit'）が
// ランの名前（定義 ID 'workflow/audit'）になり、本体は args.x + 1 を返すだけ。
const SCRIPT =
  'export const meta = { name: "audit", description: "audit things" };\nreturn { answer: args.x + 1 };';

// 【補足】モデルが発行した `workflow` ツール呼び出し 1 件分の情報を作る。callId は子ラン ID
// （`<promptId>:<callId>` = 例 'prompt:call-1'）の元になるので、再実行テストでは同じ値を使う。
function call(
  args: Record<string, unknown>,
  callId = 'call-1',
): ToolCallRequestInfo {
  return {
    name: 'workflow',
    callId,
    args,
    isClientInitiated: false,
    prompt_id: 'prompt',
  } as ToolCallRequestInfo;
}

// 【補足】テスト対象の HostedWorkspaceToolTurn（1 回のモデル応答に含まれるツール呼び出しを処理する）を作る。
// - depth: 子の入れ子の深さ。0 = ルートセッション、1 = 子セッション（子からはワークフローを起動できない）。
// - hooksMountHeld: true なら、フックカタログ（Hook）がワークスペースのマウントを保持している状態を再現する
//   （セッション所有のマウント保持 → ワークフロー起動は拒否される）。
// - harness: チェックポイント操作をスパイしたいテストで差し替えるハーネス。
// 第 5 引数の関数は、ツール結果などのチャット記録をセッションの sink（永続化先）に書き込む処理の簡易版。
// extras の childAgents で子ランの台帳（funnel）・深さ・結果消費の通知先を渡している。
function createTurn(
  depth = 0,
  hooksMountHeld = false,
  harness?: ReturnType<typeof createManagedHarnessHandle>,
): HostedWorkspaceToolTurn {
  return new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness ?? createManagedHarnessHandle(session),
    'prompt',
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
        daemonPromptId: 'prompt',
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
      childAgents: {
        funnel: children,
        depth,
        queueConsumption: (childRunId) => consumption.push(childRunId),
      },
      ...(hooksMountHeld
        ? {
            hooks: {
              broker: new (HostedWorkspaceBroker as unknown as new (
                ...args: unknown[]
              ) => HostedWorkspaceBroker)(
                { baseUrl: 'http://127.0.0.1:1', token: 'test' },
                sessionKey,
                'hook-owner',
              ),
              mountHeld: true,
              ensureReady: () => Promise.resolve(),
              acquire: () => Promise.resolve(),
              refresh: () => Promise.resolve(),
              tools: () => [],
              toolInput: () => undefined,
              fire: () => Promise.resolve([]),
              close: () => Promise.resolve(),
            } as unknown as import('./hosted-hook-session.js').HostedHookSession,
          }
        : {}),
    },
  );
}

// 【補足】`workflow` 呼び出し 1 件だけのバッチを実行し、ツール結果（Part[]）を返す。
// turn.execute() には「ツール呼び出し情報」と「モデル応答中の functionCall パート」の両方を渡す必要がある。
async function executeWorkflow(
  turn: HostedWorkspaceToolTurn,
  workflowCall: ToolCallRequestInfo,
  signal = new AbortController().signal,
): Promise<Part[]> {
  return turn.execute(
    [workflowCall],
    [
      {
        functionCall: {
          id: workflowCall.callId,
          name: 'workflow',
          args: workflowCall.args,
        },
      },
    ],
    'model',
    signal,
  );
}

// 【補足】各テストの準備:
// 1. 全モックをリセットし（vi.resetAllMocks は戻り値設定も消すので）、ブローカーの非同期メソッドを再設定する。
// 2. 一時ディレクトリにローカルのリソースストアを作り、セッションの定義とルートスナップショットを公開する。
// 3. その参照でマネージドセッションを新規作成し、子ランの台帳（HostedChildAgentSession）を用意する。
// 4. ハーネスのチェックポイントをコミットする（下の英語コメント参照）。
beforeEach(async () => {
  vi.resetAllMocks();
  gateDown.workflow = false;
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
  root = await mkdtemp(path.join(tmpdir(), 'hosted-workflow-turn-'));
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
  //
  // 日本語
  // 実際のターンは開始時から常にハーネスの before_model チェックポイントを保持している。ここでそれを
  // コミットしておき、ツールの各処理分岐（arm）が本物のドライバーと同じ永続的な前提の上で動くようにする。
  await createManagedHarnessHandle(session).ensureCheckpoint();
  consumption = [];
});

afterEach(async () => {
  await session?.close();
  await rm(root, { recursive: true, force: true });
});

// 【補足】workflowDefinitionPin() の検証。定義ピンは「どのスクリプトを実行するか」を固定する識別情報:
// - definitionId は meta.name から 'workflow/<name>'。meta が無い、または name が書式に合わなければ 'workflow/unnamed'。
// - definitionRevision は常に 1（インラインスクリプトに版管理は無い）。
// - definitionDigest はスクリプト全体の SHA-256。コメントを 1 つ足しただけでも値が変わる＝実行バイト列を厳密に拘束する。
it('pins the launch definition from the script, name over meta or unnamed', () => {
  const named = workflowDefinitionPin(SCRIPT);
  expect(named.definitionId).toBe('workflow/audit');
  expect(named.definitionRevision).toBe(1);
  expect(named.definitionDigest).toBe(
    createHash('sha256').update(SCRIPT, 'utf8').digest('hex'),
  );
  const renamed = workflowDefinitionPin(`${SCRIPT} // touch`);
  expect(renamed.definitionDigest).not.toBe(named.definitionDigest);
  expect(workflowDefinitionPin('return 1;').definitionId).toBe(
    'workflow/unnamed',
  );
  expect(
    workflowDefinitionPin(
      'export const meta = { name: "NOT-A-NAME", description: "x" }; return 1;',
    ).definitionId,
  ).toBe('workflow/unnamed');
});

// 【補足】ルートセッション（depth=0）のツール宣言には workflow が含まれ（引数は script 必須・追加プロパティ不可）、
// 子セッション（depth=1）には含まれない。子からさらにワークフローを起動する入れ子を防ぐため。
it('declares the workflow tool at the root and hides it from a child Session', async () => {
  const rootTurn = createTurn(0);
  const rootTools = await rootTurn.declarations(new AbortController().signal);
  expect(rootTools.some((tool) => tool.name === 'workflow')).toBe(true);
  expect(HOSTED_WORKFLOW_TOOL.parametersJsonSchema).toMatchObject({
    required: ['script'],
    additionalProperties: false,
  });
  const childTools = await createTurn(1).declarations(
    new AbortController().signal,
  );
  expect(childTools.some((tool) => tool.name === 'workflow')).toBe(false);
});

// 【補足】種別ゲートで workflow が許可されていない場合、宣言から workflow が消え、呼び出されてもバッチ全体が
// 例外（'Hosted Workspace profile refused a tool call.'）で拒否され、子ランは 1 件も作られない。
it('refuses the declaration and the call while the kind is unlisted', async () => {
  gateDown.workflow = true;
  const turn = createTurn();
  const tools = await turn.declarations(new AbortController().signal);
  expect(tools.some((tool) => tool.name === 'workflow')).toBe(false);
  // The profile never advertises an unlisted kind, so the call is refused
  // at the declaration layer exactly like any undeclared tool.
  //
  // 日本語
  // プロファイルは一覧にない種別を宣言しないので、呼び出しは他の未宣言ツールとまったく同じく
  // 宣言レイヤーで拒否される。
  await expect(executeWorkflow(turn, call({ script: SCRIPT }))).rejects.toThrow(
    'Hosted Workspace profile refused a tool call.',
  );
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// 【補足】旧来の Workflow ツールが持つ「参照系」の引数（保存済みワークフロー名 name、スクリプトパス scriptPath、
// 再開 resumeFromRunId、sourceRef）は、このプロファイルでは未対応。どれを渡しても「unsupported argument」と
// その引数名、「reference follow-up」（後続対応の範囲）を含むツール結果で拒否し、子ランは作らない。
// 例外ではなくツール結果で返すので、モデルは引数を直して再試行できる。
it('refuses the reference arguments as a named follow-up scope', async () => {
  for (const arg of ['name', 'scriptPath', 'resumeFromRunId', 'sourceRef']) {
    const responses = await executeWorkflow(
      createTurn(),
      call({ script: SCRIPT, [arg]: 'x' }),
    );
    expect(JSON.stringify(responses)).toContain('unsupported argument');
    expect(JSON.stringify(responses)).toContain(`\\"${arg}\\"`);
    expect(JSON.stringify(responses)).toContain('reference follow-up');
  }
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// 【補足】スクリプト内で workflow() を呼ぶ（入れ子の起動）と、定義ピンが検査していない別のスクリプトが
// 実行されてしまうので拒否する。ただし文字列リテラルやコメントの中の 'workflow(x)' は呼び出しではないので許可する。
// 「masked source」は文字列・コメントを伏せた（マスクした）ソースで呼び出しを探す、という意味。
it('refuses a script whose masked source calls workflow() as a nested launch', async () => {
  for (const source of [
    "return await workflow('x');",
    "return await workflow({ scriptPath: '.qwen/workflows/x.js' });",
  ]) {
    const responses = await executeWorkflow(
      createTurn(),
      call({ script: source }),
    );
    expect(JSON.stringify(responses)).toContain('script is invalid');
    expect(JSON.stringify(responses)).toContain('workflow() on line 1');
    expect(JSON.stringify(responses)).toContain('reference follow-up');
  }
  // The same text inside a string or a comment is not a call: only the
  // launch the pin never examined is refused.
  //
  // 日本語
  // 文字列やコメントの中の同じ文字列は呼び出しではない。拒否するのは、ピンが検査していない起動だけ。
  const admitted = await executeWorkflow(
    createTurn(),
    call({
      script: 'const label = "workflow(x)"; /* workflow(x) */ return 1;',
    }),
  );
  expect(JSON.stringify(admitted)).toContain('Workflow child started');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    1,
  );
});

// #13858 R4-4: the child's agents carry no tools and use nothing on the
// Harness host; a literal host-bound agent() option would fail the whole
// run after a launch slot was spent, so admission refuses it up front.
//
// 日本語
// #13858 R4-4: 子の中の agent() はツールを持たず、ハーネスのホスト上の何も使わない（テキスト専用）。
// ホストに依存する agent() オプション（tools / agentType 等）がリテラルで書かれていると、起動枠を消費した後で
// ラン全体が失敗するので、受け入れ判定の時点で先に拒否する。model / effort のようにまだ有効なオプションは許可される。
it('refuses a script whose agent() passes a host-bound option before any record commits', async () => {
  for (const [source, option] of [
    ["return await agent('scan', { tools: ['read_file'] });", 'tools'],
    ["return await agent('scan', { agentType: 'Explore' });", 'agentType'],
  ] as const) {
    const responses = await executeWorkflow(
      createTurn(),
      call({ script: source }),
    );
    expect(JSON.stringify(responses)).toContain(
      `agent() on line 1 passes ${option}`,
    );
    expect(JSON.stringify(responses)).toContain('text-only agents');
  }
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
  // A text-only agent() with the options that still apply is admitted.
  // （まだ有効なオプションだけを使うテキスト専用の agent() は受け入れられる）
  const admitted = await executeWorkflow(
    createTurn(),
    call({
      script: "return await agent('scan', { model: 'm', effort: 'high' });",
    }),
  );
  expect(JSON.stringify(admitted)).toContain('Workflow child started');
});

// 【補足】ワークスペースのマウント（リモート環境の作業ディレクトリを使う権利。同時に 1 つしか持てない）との
// 競合に関する拒否規則を 4 パターンで確認する:
// 1. セッション所有の保持（フックカタログ等）→ フォアグラウンドもバックグラウンドも拒否（sessionOwner の文言）。
// 2. ターン所有の保持（this.acquired=true）→ フォアグラウンドだけ拒否（turn の文言）。
//    ターン終了で解放されるので、「バックグラウンドで実行せよ」という助言は本当に通る（3 で確認）。
// 3. 同じターン所有の保持下で、バックグラウンド起動は実際に受け入れられる。
// 4. フォアグラウンドのワークフローと、子起動以外のツール（シェル）を同じバッチに入れると拒否される。
//    兄弟のツールがマウントを握り、子がマウントを得られず行き詰まる（デッドロック）ため。
// 結果としてコミットされた子ランは 3 の 'prompt:wf-bg' だけ。
it('refuses the foreground workflow launch and rejects the sibling batch while a Workspace mount is at stake', async () => {
  // A Session-scoped hold (here the Hook catalog's) blocks foreground and
  // background alike and is answered by the Session-owner arm.
  // （セッション単位の保持（ここではフックカタログのもの）は、フォアグラウンドもバックグラウンドも同様に
  // ブロックし、セッション所有者向けの分岐で回答される）
  const foreground = await executeWorkflow(
    createTurn(0, true),
    call({ script: SCRIPT, run_in_background: false }),
  );
  expect(JSON.stringify(foreground)).toContain(
    HOSTED_CHILD_MOUNT_REFUSALS.sessionOwner,
  );
  const background = await executeWorkflow(
    createTurn(0, true),
    call({ script: SCRIPT, run_in_background: true }),
  );
  expect(JSON.stringify(background)).toContain(
    HOSTED_CHILD_MOUNT_REFUSALS.sessionOwner,
  );
  // A Turn-owned hold refuses only the foreground launch, naming the Turn:
  // its background advice is real because this hold releases at finish.
  //
  // 日本語
  // ターン所有の保持はフォアグラウンド起動だけを、ターンを名指しして拒否する。この保持はターン終了時に
  // 解放されるので、「バックグラウンドで」という助言は実際に有効である。
  // 【補足】`as unknown as { acquired: boolean }` で private フィールドを強制的に書き換え、保持状態を作っている。
  const turnHeld = createTurn();
  (turnHeld as unknown as { acquired: boolean }).acquired = true;
  const turnRefused = await executeWorkflow(
    turnHeld,
    call({ script: SCRIPT, run_in_background: false }),
  );
  expect(JSON.stringify(turnRefused)).toContain(
    HOSTED_CHILD_MOUNT_REFUSALS.turn,
  );
  expect(JSON.stringify(turnRefused)).not.toContain(
    HOSTED_CHILD_MOUNT_REFUSALS.sessionOwner,
  );
  // ...and the background launch it advises is really admitted under the
  // same Turn-owned hold (#13858 R2-8).
  // （……そして助言どおりのバックグラウンド起動は、同じターン所有の保持の下で本当に受け入れられる）
  const turnBackground = await executeWorkflow(
    turnHeld,
    call({ script: SCRIPT, run_in_background: true }, 'wf-bg'),
  );
  expect(JSON.stringify(turnBackground)).toContain('Workflow child started');
  // Foreground share a batch with a non-child tool call: no mount-arm —
  // the sibling still wedges the foreground child's single-mount world.
  //
  // 日本語
  // フォアグラウンド起動が子起動以外のツール呼び出しとバッチを共有する場合: マウント保持による拒否ではないが、
  // 兄弟の呼び出しが、マウントを 1 つしか持てないフォアグラウンドの子を行き詰まらせる点は変わらない。
  const turn = createTurn();
  const answer = await turn.execute(
    [
      {
        name: 'workflow',
        callId: 'wf-fg',
        args: { script: SCRIPT, run_in_background: false },
        isClientInitiated: false,
        prompt_id: 'prompt',
      } as ToolCallRequestInfo,
      {
        name: 'run_shell_command',
        callId: 'sh-1',
        args: { command: 'echo x' },
        isClientInitiated: false,
        prompt_id: 'prompt',
      } as ToolCallRequestInfo,
    ],
    [
      {
        functionCall: {
          id: 'wf-fg',
          name: 'workflow',
          args: { script: SCRIPT, run_in_background: false },
        },
      },
      {
        functionCall: {
          id: 'sh-1',
          name: 'run_shell_command',
          args: { command: 'echo x' },
        },
      },
    ],
    'model',
    new AbortController().signal,
  );
  expect(JSON.stringify(answer)).toContain(
    'cannot share a batch with a tool other than agent or workflow',
  );
  // Only the advised background launch above ever committed.
  // （コミットされたのは、上で助言どおりに行ったバックグラウンド起動だけ）
  expect(
    session.authority
      .extensionRecordsInDomain('child_run')
      .map((entry) => entry.recordId),
  ).toEqual(['prompt:wf-bg']);
});

// 【補足】フォアグラウンドの子エージェント（agent, run_in_background=false）とバックグラウンドのワークフローは
// 同じバッチに入れてよい（どちらも子起動なので、互いにマウントを奪い合わない）。子ランが 2 件コミットされる。
it('admits a batch of a foreground child agent beside a background workflow', async () => {
  const turn = createTurn();
  const childRunId = 'prompt:agent-1';
  // Drive the foreground agent's full lifecycle so the batch completes:
  // the turn's own wait is the standard settled-then-accepted arm — without
  // it the foreground agent parks in awaitChildToolResult and the batch
  // never returns.
  //
  // 日本語
  // バッチが完了するよう、フォアグラウンドのエージェントのライフサイクルを最後まで進める。ターン自身の待機は
  // 標準的な「確定（settled）してから受理（accepted）」の分岐であり、これが無いとフォアグラウンドの
  // エージェントは awaitChildToolResult で待機したままになり、バッチは返ってこない。
  // 【補足】driving は別の非同期処理として並行に走る。子ランのレコードが作られるまで 25ms ごとに待ち、
  // 作られたら 開始（dispatchStarted）→ 子セッションへの接続（attach）→ 完了（settleCompleted）→ 受理（accept）
  // の順に、本来はリモートランタイムが行う状態遷移を手で進める。Promise.all で execute と同時に待つ。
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
      result: Buffer.from('agent answer', 'utf8'),
      receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
    });
    await children.accept(childRunId);
  })();
  const agentCall: ToolCallRequestInfo = {
    name: 'agent',
    callId: 'agent-1',
    args: { description: 'audit', prompt: 'review', run_in_background: false },
    isClientInitiated: false,
    prompt_id: 'prompt',
  } as ToolCallRequestInfo;
  const responses = (
    await Promise.all([
      turn.execute(
        [call({ script: SCRIPT }, 'wf-1'), agentCall],
        [
          {
            functionCall: {
              id: 'wf-1',
              name: 'workflow',
              args: { script: SCRIPT },
            },
          },
          {
            functionCall: {
              id: 'agent-1',
              name: 'agent',
              args: {
                description: 'audit',
                prompt: 'review',
                run_in_background: false,
              },
            },
          },
        ],
        'model',
        new AbortController().signal,
      ),
      driving,
    ])
  )[0];
  // The agent arm's own exemption names `workflow` as an admissible
  // sibling — without it the foreground agent would refuse with the batch
  // refusal naming only `agent` as admissible.
  //
  // 日本語
  // agent 側の分岐が持つ例外規定が `workflow` を許容できる兄弟として挙げている。これが無いと、
  // フォアグラウンドのエージェントは `agent` だけを許容とするバッチ拒否で断ってしまう。
  expect(JSON.stringify(responses)).not.toContain('cannot share a batch');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    2,
  );
});

// 【補足】2 件のワークフロー起動を含むバッチの途中で中断（abort）された場合: 1 件目はコミット済みなので
// 「起動した」と答え、2 件目は受け入れ前の中断ガードで「キャンセルされた」と答えてレコードを作らない。
// 中断されたバッチでも、既に起きた副作用（1 件目の起動）を正しく報告し、未実行分を勝手に起動しないことの確認。
it('answers an aborted half-batch: the first launch commits, the aborted second is refused by the admission cancel guard and never minted', async () => {
  const turn = createTurn();
  const controller = new AbortController();
  // The abort must arrive between admissions — early enough for the second
  // workflow arm's own `if (signal.aborted)` guard to fire, late enough to
  // keep the first launch's commit. Aborting as the first admission's
  // commit returns draws that line deterministically: the batch admits its
  // launches one after another (#13858 R2-3; a polling timer raced it).
  //
  // 日本語
  // 中断は 2 つの受け入れ処理の「間」に届く必要がある。2 件目のワークフロー分岐自身の
  // `if (signal.aborted)` ガードが発動するほど早く、かつ 1 件目の起動のコミットは残るほど遅く。
  // 1 件目の受け入れのコミットが返った瞬間に中断すれば、この境界を決定的に引ける。バッチは起動を
  // 1 件ずつ順に受け入れるからである（#13858 R2-3。以前はポーリングタイマーで競合していた）。
  // 【補足】そのため children.admitWorkflow をスパイし、本物を呼んだ直後に controller.abort() する。
  const admitWorkflow = children.admitWorkflow.bind(children);
  const admitted = vi
    .spyOn(children, 'admitWorkflow')
    .mockImplementation(async (params) => {
      const launched = await admitWorkflow(params);
      controller.abort();
      return launched;
    });
  const responses = (
    await Promise.all([
      turn.execute(
        [
          call({ script: SCRIPT, run_in_background: true }, 'wf-1'),
          call({ script: SCRIPT, run_in_background: true }, 'wf-2'),
        ],
        [
          {
            functionCall: {
              id: 'wf-1',
              name: 'workflow',
              args: { script: SCRIPT, run_in_background: true },
            },
          },
          {
            functionCall: {
              id: 'wf-2',
              name: 'workflow',
              args: { script: SCRIPT, run_in_background: true },
            },
          },
        ],
        'model',
        controller.signal,
      ),
    ])
  )[0];
  expect(admitted).toHaveBeenCalledTimes(1);
  admitted.mockRestore();
  // The aborted admission answers the second call with the cancel text —
  // and mints no second record; the first had already landed.
  // （中断された受け入れは 2 件目の呼び出しにキャンセルの文言で答え、2 件目のレコードは作らない。1 件目は既にコミット済み）
  expect(JSON.stringify(responses)).toContain('Workflow child started');
  expect(JSON.stringify(responses)).toContain(
    'The turn was cancelled before this workflow was admitted.',
  );
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    1,
  );
});

// 【補足】同じ callId の起動を 2 回実行（ハーネス再起動後の再実行 = replay を想定）しても、2 回目は既存の
// レコードを指して「started」と答えるだけで、子ランは 1 件のまま。exactly-once（副作用はちょうど 1 回）の確認。
it('replays a workflow launch without minting a second child or double-spending the scope count', async () => {
  const turn = createTurn();
  const first = await executeWorkflow(turn, call({ script: SCRIPT }, 'wf-1'));
  expect(JSON.stringify(first)).toContain('started');
  const replayed = await executeWorkflow(
    turn,
    call({ script: SCRIPT }, 'wf-1'),
  );
  expect(JSON.stringify(replayed)).toContain('started');
  // The replay guard at the launch admission moves the quota checks below
  // `children.record(childRunId) === undefined`, so a re-driven batch names
  // the same record without minting a second one.
  //
  // 日本語
  // 起動の受け入れにある再実行ガードは、クォータ確認を `children.record(childRunId) === undefined`
  // （まだレコードが無い場合）の内側に移している。そのため再実行されたバッチは、2 件目を作らずに同じレコードを指す。
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    1,
  );
});

// H4c: the lifetime launch budget is kind-blind: the committed history of
// child_agent runs counts against the workflow budget too.
//
// 日本語
// H4c: スコープ（セッション）の生涯起動予算は種別を区別しない。コミット済みの child_agent ランの履歴も
// ワークフローの予算に数えられる。
// 【補足】手順: (上限 - 1) 件の子エージェントを admit してすぐ未開始のままキャンセルし、予算だけ消費する。
// 次のワークフローで上限ちょうどになり受け入れられ、その後の起動は 'budget_exhausted' で拒否される。
// キャンセル済みでも「起動した回数」としては数えられる点がポイント（同時実行数の上限とは別物）。
it('refuses a workflow launch past the spent launch budget of the scope', async () => {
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
  const last = await executeWorkflow(
    createTurn(),
    call({ script: SCRIPT }, 'call-last'),
  );
  expect(JSON.stringify(last)).toContain('started');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    MANAGED_CHILD_LIMITS.maxLaunchesPerScope,
  );
  for (const turn of [createTurn(), createTurn()]) {
    const refused = await executeWorkflow(
      turn,
      call({ script: SCRIPT }, 'call-over'),
    );
    expect(JSON.stringify(refused)).toContain('budget_exhausted');
    expect(
      session.authority.extensionRecordsInDomain('child_run'),
    ).toHaveLength(MANAGED_CHILD_LIMITS.maxLaunchesPerScope);
  }
});

// 【補足】モデルが直せる引数エラーは、子を作らずにツール結果で拒否する:
// - run_in_background が真偽値でない（'maybe'）、- スクリプトが空白だけ、
// - JavaScript として構文エラー（TypeScript の型注釈は使えない）、
// - 非決定的な処理（Date.now()。ワークフローは再実行で同じ結果になる決定性が必要なので禁止）。
it('refuses malformed background flags, empty and unstartable scripts', async () => {
  const malformed = await executeWorkflow(
    createTurn(),
    call({ script: SCRIPT, run_in_background: 'maybe' }),
  );
  expect(JSON.stringify(malformed)).toContain(
    'run_in_background must be a boolean',
  );
  const empty = await executeWorkflow(createTurn(), call({ script: '  ' }));
  expect(JSON.stringify(empty)).toContain('requires a nonempty script');
  const broken = await executeWorkflow(
    createTurn(),
    call({ script: 'const x: number = 1;' }),
  );
  expect(JSON.stringify(broken)).toContain('script is invalid');
  const nondeterministic = await executeWorkflow(
    createTurn(),
    call({ script: 'return Date.now();' }),
  );
  expect(JSON.stringify(nondeterministic)).toContain('script is invalid');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

it('answers an over-size envelope with the byte_limit refusal, not recovery', async () => {
  // A short script whose args carry the bytes: only the launch envelope's
  // own bound can refuse it (the script bound never fires), and the args
  // are three-byte characters, under the bound counted as UTF-16 units but
  // over it in UTF-8 bytes (#13858 R2-8).
  //
  // 日本語
  // スクリプトは短く、バイト数は args が担う。そのため拒否できるのは起動エンベロープ（script + args を
  // まとめた起動データ）自身の上限だけで、スクリプトの上限は発動しない。args は 3 バイト文字（'界'）で、
  // UTF-16 の単位数（JavaScript の文字列長）では上限未満だが、UTF-8 のバイト数では上限を超える（#13858 R2-8）。
  // 【補足】11 * 1024 文字 × 3 バイト ≒ 33 KiB > 32 KiB。文字数ではなくバイト数で数えていることの検証。
  // 「not recovery」は、回復処理（障害扱い）ではなく通常の byte_limit 拒否として答えることを指す。
  const blob = '界'.repeat(11 * 1024);
  expect(blob.length).toBeLessThan(32 * 1024);
  const responses = await executeWorkflow(
    createTurn(),
    call({ script: SCRIPT, args: { blob }, run_in_background: true }),
  );
  expect(JSON.stringify(responses)).toContain(
    'Hosted workflow refused this launch (byte_limit).',
  );
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// #13858 R1-3/R4-6: the Java digest substrate renders every finite double
// the way JSON.stringify does — subnormals included (5e-324 is the value
// the real stack once looped on, R1-7) — so the launch admits them.
//
// 日本語
// #13858 R1-3/R4-6: Java 側のダイジェスト計算基盤は、すべての有限な double 値を JSON.stringify と
// 同じ形で文字列化する。非正規化数（subnormal。0 に極めて近い値）も含む（5e-324 は実際のスタックが
// かつて無限ループした値、R1-7）。したがって起動はこれらを受け入れる。
// 【補足】TypeScript 側と Java 側（managed-agent-server）で同じ入力から同じダイジェストを得る必要があるため、
// 数値の文字列表現が一致することが重要になる。
it('admits subnormal args, which both digest substrates render alike', async () => {
  const responses = await executeWorkflow(
    createTurn(),
    call({ script: SCRIPT, args: { v: 5e-324, nested: [1e-320, 1.5e-308] } }),
  );
  expect(JSON.stringify(responses)).toContain('Workflow child started');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    1,
  );
});

// #13858 R3-6/R2-11: args sit one level under the tool input the protocol
// digest walks, so the walk refuses exactly where that digest would throw:
// 63 levels under args commit, 64 refuse with the model-correctable text.
//
// 日本語
// #13858 R3-6/R2-11: args はプロトコルのダイジェストが走査するツール入力の 1 段下にある。そのため
// 受け入れ時の走査は、ダイジェストが例外を投げるちょうどその深さで拒否する。args の下 63 段はコミットでき、
// 64 段はモデルが修正可能な文言で拒否する。
// 【補足】deep(63) をそのまま args にすると 63 段で受け入れ、{ v: deep(63) } で 1 段増やすと 64 段で拒否される。
it('refuses args nested past what the launch can commit, at the digest bound', async () => {
  const deep = (levels: number): unknown =>
    levels === 0 ? 1 : [deep(levels - 1)];
  const admitted = await executeWorkflow(
    createTurn(),
    call({ script: SCRIPT, args: deep(63) }),
  );
  expect(JSON.stringify(admitted)).toContain('Workflow child started');
  const refused = await executeWorkflow(
    createTurn(),
    call({ script: SCRIPT, args: { v: deep(63) } }),
  );
  expect(JSON.stringify(refused)).toContain(
    'Hosted workflow args nest more than 63 levels deep, past what the launch can commit (depth_limit).',
  );
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    1,
  );
});

it('answers a protocol-ceiling call with a per-call refusal, not a wedged Turn (D1)', async () => {
  // A non-finite number (a model's 1e999) passes the admission walk but
  // has no canonical form: the digest used to throw out of
  // prepareRequests and take the whole parent Turn down
  // (hosted_turn_failed, R2-12); now it is the call's own refusal and
  // nothing is committed.
  //
  // 日本語
  // 有限でない数値（モデルが書いた 1e999 = Infinity）は受け入れ時の走査は通るが、正規形（canonical form）を
  // 持たない。以前はダイジェスト計算が prepareRequests から例外を投げ、親ターン全体を落としていた
  // （hosted_turn_failed、R2-12）。現在はその呼び出し単独の拒否となり、何もコミットされない。
  // 【補足】JSON には Infinity を表す書き方が無いため、ダイジェスト用の正規化ができない。
  const responses = await executeWorkflow(
    createTurn(),
    call({ script: SCRIPT, args: { v: Number.POSITIVE_INFINITY } }),
  );
  expect(JSON.stringify(responses)).toContain(
    'Hosted tool input cannot commit as protocol evidence',
  );
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// #13858 R2-12: a script under the 32 KiB bound whose escapes double past
// the inline limit once encoded, and a script over the bound alike, answer
// a model-correctable byte_limit refusal instead of failing the Turn.
//
// 日本語
// #13858 R2-12: 32 KiB の上限内でも、エスケープがエンコード時に倍増してインライン上限を超えるスクリプトと、
// そもそも上限を超えるスクリプトは、どちらもターンを失敗させるのではなく、モデルが修正可能な
// byte_limit 拒否で答える。
it('refuses an escape-dense or oversize script per call once its encoding passes the inline limit', async () => {
  // Every `\"` pair is two source bytes that each cost four once the input
  // is JSON-encoded twice for the Session Store.
  //
  // 日本語
  // `\"` の組はソース上は 2 バイトだが、セッションストア用に入力が 2 回 JSON エンコードされると、
  // それぞれが 4 バイトになる（2 バイト → 8 バイト）。
  // 【補足】9000 組 × 8 バイト ≒ 72 KB となり、64 KiB（65536 バイト）のインライン上限を超える。
  const dense = 'return "' + '\\"'.repeat(9000) + '";';
  expect(Buffer.byteLength(dense, 'utf8')).toBeLessThan(32 * 1024);
  const responses = await executeWorkflow(
    createTurn(),
    call({ script: dense }),
  );
  expect(JSON.stringify(responses)).toContain(
    'exceed the 65536-byte inline Session Store limit once encoded (byte_limit)',
  );
  const oversize = `return ${JSON.stringify('"'.repeat(40 * 1024))};`;
  const over = await executeWorkflow(createTurn(), call({ script: oversize }));
  expect(JSON.stringify(over)).toContain(
    `Hosted workflow script exceeds ${32 * 1024} bytes (byte_limit).`,
  );
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// 【補足】正常な起動でコミットされる内容を詳細に検証する:
// 1. 子ランのレコード: kind='workflow'、深さ 1、状態は admitted / intent（起動意図を記録した段階）、
//    定義ピンはスクリプト由来、結果の配送先はセッション（planned = 予定）。
// 2. 入力リソース（inputRef）に保存された起動エンベロープをデコードすると、ピン・スクリプト・args が一致し、
//    ピンのダイジェストがスクリプトの SHA-256 と等しい（実行されるバイト列が固定されている）。
// 3. ツール結果に 'Workflow child started' とタスク ID（task_<レコードキー>）が含まれ、タスク一覧にも現れる。
// 4. ワークスペースのマウント（broker.acquire）は取らない。
it('commits a pinned workflow launch and names it in the answer', async () => {
  const turn = createTurn();
  const responses = await executeWorkflow(
    turn,
    call({ script: SCRIPT, args: { x: 1 } }),
  );
  const childRunId = `prompt:call-1`;
  const record = children.record(childRunId)!;
  // K1+K3: the chain opens as a workflow with the script-derived pin on
  // revision 1 — the pin's digest equals the envelope script's own.
  // （K1+K3: 子ランの連鎖は、スクリプト由来のピン（revision 1）を持つ workflow として始まる。
  // ピンのダイジェストはエンベロープ内のスクリプト自身のダイジェストと等しい）
  expect(record).toMatchObject({
    kind: 'workflow',
    completion: 'sent',
    childSessionId: null,
    depth: 1,
    workspaceMode: 'shared',
    run: {
      state: 'admitted',
      execution: 'intent',
      definition: workflowDefinitionPin(SCRIPT),
      delivery: { target: 'session', state: 'planned' },
    },
  });
  const envelope = decodeWorkflowLaunchEnvelope(
    await session.resources.read(record.inputRef),
  );
  expect(envelope).toEqual({
    definition: workflowDefinitionPin(SCRIPT),
    script: SCRIPT,
    args: { x: 1 },
  });
  expect(envelope.definition.definitionDigest).toBe(
    createHash('sha256').update(envelope.script, 'utf8').digest('hex'),
  );
  const taskId = `task_${managedExtensionRecordKey(sessionKey.sessionId, 'child_run', childRunId)}`;
  expect(JSON.stringify(responses)).toContain('Workflow child started');
  expect(JSON.stringify(responses)).toContain(taskId);
  expect(session.authority.taskViews()).toMatchObject([
    { kind: 'workflow', definitionRevision: 1 },
  ]);
  expect(broker.acquire).not.toHaveBeenCalled();
});

// 【補足】同時実行数の上限（スコープあたり 4）を子エージェントとワークフローで共有することを確認する。
// 子エージェント 3 件 + ワークフロー 1 件で上限に達し、5 件目のワークフローは 'count_limit' で拒否される。
// その後、既にコミット済みの 4 件目（'call-4'）を別ターンで再実行しても拒否されずに既存レコードを指す。
it('spends the same concurrency and budget a child agent does', async () => {
  const turn = createTurn();
  // Three child agents plus two workflow launches cross the per-scope cap
  // of four, whichever kind arrives fifth.
  // （子エージェント 3 件とワークフロー起動 2 件で、スコープあたりの上限 4 を超える。5 件目がどちらの種別でも同じ）
  for (let index = 0; index < 3; index++) {
    await turn.execute(
      [
        {
          name: 'agent',
          callId: `agent-${index}`,
          args: { description: `a${index}`, prompt: `p${index}` },
          isClientInitiated: false,
          prompt_id: 'prompt',
        } as ToolCallRequestInfo,
      ],
      [
        {
          functionCall: {
            id: `agent-${index}`,
            name: 'agent',
            args: { description: `a${index}`, prompt: `p${index}` },
          },
        },
      ],
      'model',
      new AbortController().signal,
    );
  }
  await executeWorkflow(turn, call({ script: SCRIPT }, 'call-4'));
  const refused = await executeWorkflow(
    turn,
    call({ script: SCRIPT }, 'call-5'),
  );
  expect(JSON.stringify(refused)).toContain('count_limit');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    4,
  );
  // Quotas gate NEW children only: re-driving the already-committed
  // launch at the full cap names its record instead of refusing it
  // (#13858 R4-8) — the re-driven batch of a restarted Harness.
  //
  // 日本語
  // クォータが制限するのは「新しい」子だけ。上限いっぱいの状態でも、既にコミット済みの起動を再実行すると、
  // 拒否せずにそのレコードを指す（#13858 R4-8）。再起動したハーネスがバッチを再実行する場合を想定している。
  const replayed = await executeWorkflow(
    createTurn(),
    call({ script: SCRIPT }, 'call-4'),
  );
  expect(JSON.stringify(replayed)).toContain('Workflow child started');
  expect(JSON.stringify(replayed)).not.toContain('count_limit');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    4,
  );
});

// 【補足】バックグラウンドのワークフローとバックグラウンドの子エージェントを 1 バッチで起動でき、
// それぞれ正しい種別（workflow / child_agent）のレコードになることを確認する。
it('admits a mixed one-batch launch of a background workflow and a child agent', async () => {
  const turn = createTurn();
  const agentCall: ToolCallRequestInfo = {
    name: 'agent',
    callId: 'agent-1',
    args: { description: 'audit', prompt: 'review' },
    isClientInitiated: false,
    prompt_id: 'prompt',
  } as ToolCallRequestInfo;
  const responses = await turn.execute(
    [call({ script: SCRIPT, run_in_background: true }, 'wf-1'), agentCall],
    [
      {
        functionCall: {
          id: 'wf-1',
          name: 'workflow',
          args: { script: SCRIPT, run_in_background: true },
        },
      },
      {
        functionCall: {
          id: 'agent-1',
          name: 'agent',
          args: { description: 'audit', prompt: 'review' },
        },
      },
    ],
    'model',
    new AbortController().signal,
  );
  // #13803: neither launch takes the Workspace mount, so a sibling child
  // launch never shares the batch-refusal the foreground mount arms carry.
  //
  // 日本語
  // #13803: どちらの起動もワークスペースのマウントを取らないので、兄弟の子起動が、フォアグラウンドの
  // マウント分岐が持つバッチ拒否に巻き込まれることはない。
  expect(JSON.stringify(responses)).not.toContain('cannot share a batch');
  expect(children.record('prompt:wf-1')).toMatchObject({ kind: 'workflow' });
  expect(children.record('prompt:agent-1')).toMatchObject({
    kind: 'child_agent',
  });
});

// 【補足】フォアグラウンド実行（run_in_background=false）では、ツール呼び出しは子の完了を待ち、
// 子の結果（'workflow answer 2'）をそのままツール結果として返す。その際:
// - 配送状態が accepted（受理済み）になり、受理記録の親の実行呼び出し ID が子ラン ID と一致する。
// - 親が結果を消費したことが queueConsumption で通知される（consumption に childRunId が入る）。
// 子の進行（開始→接続→完了→受理）は driving が並行して手で進める。
it('answers the tool arm from the committed acceptance, accepting it', async () => {
  const turn = createTurn();
  const childRunId = `prompt:call-1`;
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
      result: Buffer.from('workflow answer 2', 'utf8'),
      receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
    });
    await children.accept(childRunId);
  })();
  const responses = (
    await Promise.all([
      executeWorkflow(
        turn,
        call({ script: SCRIPT, args: { x: 1 }, run_in_background: false }),
      ),
      driving,
    ])
  )[0];
  expect(JSON.stringify(responses)).toContain('workflow answer 2');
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

// 【補足】子が失敗（settleFailed、理由 child_failed）した場合、フォアグラウンドの待機は永久に続かず、
// 「終了したラン」としてツール結果を返す。
it('answers a failed workflow child as an ended run, never a wait forever', async () => {
  const turn = createTurn();
  const childRunId = `prompt:call-1`;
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
    await children.settleFailed(childRunId, {
      stopReason: 'child_failed',
      reason: null,
      started: true,
    });
  })();
  const responses = (
    await Promise.all([
      executeWorkflow(turn, call({ script: SCRIPT, run_in_background: false })),
      driving,
    ])
  )[0];
  // The label pins which kind ended: a bare 'workflow' match would read the
  // tool's own serialized name instead of the run-over answer.
  //
  // 日本語
  // ラベル（'Workflow child'）で、どの種別が終了したかを特定する。単なる 'workflow' で照合すると、
  // ラン終了の回答ではなく、JSON 化されたツール自身の名前に一致してしまう。
  expect(JSON.stringify(responses)).toContain('Workflow child');
  expect(JSON.stringify(responses)).toContain('child_failed');
});

// 【補足】子が回復不能（settleRecoveryBlocked、理由 runtime_lost = 実行環境を失った）になった場合も、
// 待機を終えて「recovery blocked」「outcome unknown（結果は不明）」と正直に答える。さらに、ハーネスの
// 待機チェックポイントが resolveAwaitAgent で解決される（再起動時にこの待機を再開しないようにする）。
it('answers a recovery-blocked workflow child as an ended run, never a wait forever', async () => {
  const harness = createManagedHarnessHandle(session);
  const resolveAwait = vi.spyOn(harness, 'resolveAwaitAgent');
  const turn = createTurn(0, false, harness);
  const childRunId = `prompt:call-1`;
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
    await children.settleRecoveryBlocked(childRunId, {
      reason: 'runtime_lost',
    });
  })();
  const responses = (
    await Promise.all([
      executeWorkflow(turn, call({ script: SCRIPT, run_in_background: false })),
      driving,
    ])
  )[0];
  // The blocked child ends the wait with its own honest line — the wait
  // returns in bounded time and the await checkpoint resolves.
  // （ブロックされた子は、自身の正直な一文で待機を終わらせる。待機は有限時間で戻り、待機チェックポイントも解決される）
  expect(JSON.stringify(responses)).toContain('Workflow child');
  expect(JSON.stringify(responses)).toContain('recovery blocked');
  expect(JSON.stringify(responses)).toContain('outcome unknown');
  expect(resolveAwait).toHaveBeenCalledWith(childRunId);
});

// 【補足】フォアグラウンドの待機に入る前に、子エージェントと同じく commitAwaitAgent で
// 「この子ランの結果を待っている」という永続的なチェックポイントを記録（park）することを確認する。
// 引数には子ラン ID・functionCallId・ツール名 'workflow'・未消費（consumed=false）などが入る。
it('parks the foreground workflow wait before it waits, exactly as the agent arm', async () => {
  const harness = createManagedHarnessHandle(session);
  const commitAwaitAgent = vi.spyOn(harness, 'commitAwaitAgent');
  const turn = createTurn(0, false, harness);
  const childRunId = `prompt:call-1`;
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
      result: Buffer.from('workflow answer 2', 'utf8'),
      receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
    });
    await children.accept(childRunId);
  })();
  const responses = (
    await Promise.all([
      executeWorkflow(turn, call({ script: SCRIPT, run_in_background: false })),
      driving,
    ])
  )[0];
  expect(JSON.stringify(responses)).toContain('workflow answer 2');
  // The durable wait (#13708) the agent arm parks: a Harness restart while
  // the parent waits must re-enter the wait from this checkpoint, not
  // decline the Turn with unresolved_after_settle.
  //
  // 日本語
  // agent 側の分岐が記録するのと同じ永続的な待機（#13708）。親が待っている間にハーネスが再起動したら、
  // unresolved_after_settle でターンを断るのではなく、このチェックポイントから待機に再び入る必要がある。
  expect(commitAwaitAgent).toHaveBeenCalledWith(
    [
      {
        childRunId,
        functionCallId: 'call-1',
        toolName: 'workflow',
        modelMessageId: expect.any(String),
        consumed: false,
      },
    ],
    { turnId: 'prompt', promptId: 'prompt' },
    { attemptId: expect.any(String), routeRef: expect.anything() },
  );
});
