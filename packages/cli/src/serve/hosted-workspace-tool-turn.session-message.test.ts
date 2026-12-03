/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted（マネージド実行）モードのツールターン HostedWorkspaceToolTurn
// （./hosted-workspace-tool-turn.ts）のうち、エージェント間メッセージ送信ツール `send_message` の
// 振る舞いを検証するテスト。
// - 親（depth=0）は `task_id` で子エージェントへ、子（depth>=1）は `to: 'parent'` で親へ送る、という
//   2 つの「形（form）」のツール宣言と引数検証。
// - 送信は「メッセージ記録をセッションストアへコミットするだけ」で、ワークスペースのマウント（Broker.acquire）を
//   取らないこと。完了済みの子へ送ると「継続（continuation）」として新しい子ランが作られること。
// - エンコード後のサイズが 65536 バイトのインライン上限を超えた場合の扱い（#14062）。
// - ストアの拒否（refusal）と、ストア自身の障害（コミットされたか不明）の区別。
// 実際のセッションストア（LocalManagedSessionResourceStore + openManagedSession）を一時ディレクトリに作り、
// リモートランタイムへの窓口 HostedWorkspaceBroker だけをモックしている。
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
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import {
  HostedWorkspaceToolTurn,
  HostedToolRecoveryRequiredError,
  HOSTED_SEND_MESSAGE_TO_CHILD_TOOL,
  HOSTED_SEND_MESSAGE_TO_PARENT_TOOL,
} from './hosted-workspace-tool-turn.js';
import { HostedChildAgentSession } from './hosted-child-agent-session.js';
import { HostedTeamSession } from './hosted-team-session.js';
import { ManagedSessionRecordError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { ManagedSessionStoreTransportError } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  HostedSessionMessageSession,
  type HostedSessionLineage,
} from './hosted-session-message-session.js';

// H4d-b: `session_message` and continuations are enabled for real, so this
// suite runs without an enablement mock. The Broker is mocked as in the
// sibling suites: a message never dispatches through it, but the turn's
// constructor warms it.
//
// 日本語
// H4d-b: `session_message`（セッション間メッセージ）と継続（continuation）は実際に有効化済みなので、
// このスイートは有効化フラグのモックなしで動く。Broker は兄弟スイート（child-agent / commands 等）と
// 同様にモックする。メッセージ送信が Broker 経由でディスパッチされることはないが、ターンの
// コンストラクタが Broker を warm（事前準備）するため、モックが必要になる。
// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価されるよう巻き上げられる。vi.mock() は
// import より前に実行されるため、通常の const をファクトリ内から参照すると未初期化エラーになる。
// ここで作った broker の各 vi.fn() を、下のモッククラスのフィールドに差し込み、テストから呼び出し有無を検査する。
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
// 【補足】Broker モジュールは本物を読み込みつつ（importOriginal）、HostedWorkspaceBroker クラスだけを
// 差し替える。ネットワーク越しのランタイム呼び出しを一切行わず、どのメソッドが呼ばれたかだけを観測するため。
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

// 【補足】各テストで beforeEach が作り直す共有状態。
// root=一時ディレクトリ、session=本物のマネージドセッション、children=子エージェントの記録を管理する
// HostedChildAgentSession、sessionKey=テナント/ワークスペース/セッション ID の組、
// consumption=ターンが「子の結果を消費予約した」childRunId の記録（queueConsumption コールバックの観測用）。
let root: string;
let session: ManagedSession;
let children: HostedChildAgentSession;
let sessionKey: { tenantId: string; workspaceId: string; sessionId: string };
let consumption: string[];

// 【補足】コンストラクタ第 6 引数（index 5）の messageFitsInline の型をそのまま借りたモック。
// 「この記録がインライン上限に収まるか」の判定で、通常は true（収まる）を返す。
// ConstructorParameters<typeof X>[5] は TypeScript のユーティリティ型で、クラスのコンストラクタ引数の型を取り出す。
const messageFitsInline = vi.fn<
  ConstructorParameters<typeof HostedWorkspaceToolTurn>[5]
>(() => true);

// 【補足】モデルが発行したツール呼び出し 1 件（ToolCallRequestInfo）を組み立てるヘルパー。
// 既定のツール名は send_message。
function call(
  args: Record<string, unknown>,
  callId = 'call-1',
  name = 'send_message',
): ToolCallRequestInfo {
  return {
    name,
    callId,
    args,
    isClientInitiated: false,
    prompt_id: 'prompt',
  } as ToolCallRequestInfo;
}

// 【補足】テスト対象の HostedWorkspaceToolTurn を生成する。
// - depth: 子エージェントの入れ子の深さ。0=ルート（親）で、1 以上だと「子として動くターン」になり、
//   send_message は親宛ての形に切り替わり、agent ツールは宣言されない。
// - lineage: 子として動く場合の親セッション情報（親セッション ID と、親側の childRunId）。
// - commitRecord 引数（4 番目の async 関数）: assistant / tool_result の記録を本物の session.sink へ書き込む。
//   本番では hosted-harness-session/turn.ts が渡す処理の簡易版。
// - extras の messages に本物の HostedSessionMessageSession を渡すので、送信内容は
//   セッションストアの `session_message` ドメインに実際に記録される（messages() で確認できる）。
function createTurn(
  depth = 0,
  lineage?: HostedSessionLineage,
  promptName = 'prompt',
  teams?: HostedTeamSession,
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
        cwd: root,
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
      childAgents: {
        funnel: children,
        depth,
        queueConsumption: (childRunId) => consumption.push(childRunId),
      },
      messages: new HostedSessionMessageSession(
        { authority: session.authority, resources: session.resources },
        sessionKey,
        children,
        lineage,
      ),
      teams,
    },
  );
}

// 【補足】1 バッチ（モデルの 1 応答に含まれる複数のツール呼び出し）をターンで実行し、
// モデルへ返す functionResponse の Part 配列を得る。第 2 引数はモデル応答側の functionCall Part。
async function execute(
  turn: HostedWorkspaceToolTurn,
  ...batch: ToolCallRequestInfo[]
): Promise<Part[]> {
  return turn.execute(
    batch,
    batch.map((entry) => ({
      functionCall: { id: entry.callId, name: entry.name, args: entry.args },
    })),
    'model',
    new AbortController().signal,
  );
}

// 【補足】各テストの前準備:
// 1. 全モックをリセットし（resetAllMocks は実装も消すため）、Broker の非同期メソッドを再設定する。
// 2. 一時ディレクトリにローカルのリソースストアを作り、定義（definition）とルートスナップショットを publish する。
// 3. openManagedSession で新規セッションを作成（create 指定）し、子エージェント管理オブジェクトを用意する。
beforeEach(async () => {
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
  consumption = [];
});

afterEach(async () => {
  await session?.close();
  await rm(root, { recursive: true, force: true });
});

// 【補足】「このターンは子セッションとして動いている」ことを表す親系譜（lineage）を毎回新しく作る。
const PARENT_LINEAGE = (): HostedSessionLineage => ({
  parentSessionId: randomUUID(),
  parentChildRunId: 'parent-prompt:call-1',
});

// 【補足】子エージェントを 1 つ「受理（admit）済み＝実行中」の状態でストアに登録し、
// モデルに見せる task_id を返す。send_message の宛先として使う。
async function launchChild(childRunId = 'prompt:call-0'): Promise<string> {
  await children.admit({
    childRunId,
    ownerScopeId: sessionKey.sessionId,
    rootSessionId: sessionKey.sessionId,
    completion: 'sent',
    description: 'audit the diff',
    prompt: 'review the change',
    definition: {
      definitionId: 'hosted-agent/hosted-workspace-shell/1',
      definitionRevision: 1,
      definitionDigest: session.authority.sessionHeader.definitionRef.digest,
    },
    workingDirectory: '.',
    workspaceMode: 'shared',
    executionCallId: childRunId,
  });
  return children.taskIdOf(childRunId);
}

// 【補足】セッションストアに実際にコミットされた `session_message` 記録の一覧。
// 「送信された（またはされなかった）」ことをツール応答の文言ではなく永続記録で確かめるために使う。
function messages() {
  return session.authority
    .extensionRecordsInDomain('session_message')
    .map((entry) => entry.record as Record<string, unknown>);
}

// 【補足】ルート（depth=0）では task_id 指定の「子宛て」宣言、子（depth=1）では「親宛て」宣言だけが
// モデルに見えることを確認する。子にはさらに子を作る agent ツールも出さない（入れ子の暴走防止）。
it('declares the task form at the root and the parent form in a child', async () => {
  const rootTools = await createTurn(0).declarations(
    new AbortController().signal,
  );
  expect(rootTools.filter((tool) => tool.name === 'send_message')).toEqual([
    HOSTED_SEND_MESSAGE_TO_CHILD_TOOL,
  ]);
  expect(HOSTED_SEND_MESSAGE_TO_CHILD_TOOL.parametersJsonSchema).toMatchObject({
    required: ['task_id', 'message'],
    additionalProperties: false,
  });
  const childTools = await createTurn(1, PARENT_LINEAGE()).declarations(
    new AbortController().signal,
  );
  expect(childTools.filter((tool) => tool.name === 'send_message')).toEqual([
    HOSTED_SEND_MESSAGE_TO_PARENT_TOOL,
  ]);
  expect(childTools.some((tool) => tool.name === 'agent')).toBe(false);
});

// 【補足】各形に合わない引数（ルートで `to` を使う、空白だけの task_id / message、子で task_id を使う等）は
// エラー応答としてモデルに返し、ストアには何も書かないことを確認する。
it('refuses arguments outside each form, committing nothing', async () => {
  const root = createTurn();
  for (const args of [
    { to: 'teammate', message: 'hi' },
    { task_id: '  ', message: 'hi' },
    { task_id: 'task_x', message: '   ' },
  ]) {
    const responses = await execute(root, call(args));
    expect(JSON.stringify(responses)).toContain('Hosted send_message');
  }
  const child = createTurn(1, PARENT_LINEAGE());
  for (const args of [
    { to: 'leader', message: 'hi' },
    { task_id: 'task_x', message: 'hi' },
  ]) {
    const responses = await execute(child, call(args));
    expect(JSON.stringify(responses)).toContain('Hosted send_message');
  }
  expect(messages()).toHaveLength(0);
});

// 【補足】実行中の子へのメッセージは「配送待ちキューへ積む」だけで、ワークスペースのマウント
// （broker.acquire）を取らないことを確認する。さらに同じバッチを別ターンで再実行（re-drive）しても
// 記録が 1 件のまま＝二重送信しない（冪等）ことも確かめる。
it('queues a message to a running child without taking the mount', async () => {
  const taskId = await launchChild();
  const turn = createTurn();
  const responses = await execute(
    turn,
    call({ task_id: taskId, message: 'also check the tests' }),
  );
  expect(JSON.stringify(responses)).toContain('Message queued for delivery');
  expect(JSON.stringify(responses)).toContain(taskId);
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(messages()).toEqual([
    expect.objectContaining({
      direction: 'outbound',
      route: 'to_child',
      childRunId: 'prompt:call-0',
      senderSessionId: sessionKey.sessionId,
    }),
  ]);
  // A re-driven batch of the same turn names the same message again.
  // 同じターンのバッチを再実行（re-drive）すると、同じメッセージを再び指す（新しい記録は作られない）。
  // 【補足】メッセージ ID は promptId と callId から決定的に導出されるため、再起動後の再実行でも重複しない。
  await execute(
    createTurn(),
    call({ task_id: taskId, message: 'also check the tests' }),
  );
  expect(messages()).toHaveLength(1);
});

// 【補足】完了済み（settleCompleted）の子に送ると、メッセージ記録ではなく「継続（continuation）」として
// 新しい子ラン 'prompt:call-1' が作られ、前任（predecessorChildRunId）として旧ランを指すことを確認する。
// モデルには新しい task_id が返る。dispatchStarted → attach → settleCompleted は子の状態遷移を進める手順。
it('continues a completed child and answers the new task id', async () => {
  const taskId = await launchChild();
  await children.dispatchStarted('prompt:call-0', {
    dispatchId: 'dispatch-1',
    runtime: { runtimeBindingId: 'binding-1', generation: '1' },
  });
  await children.attach('prompt:call-0', randomUUID());
  await children.settleCompleted('prompt:call-0', {
    result: Buffer.from('clean'),
    receipt: Buffer.from('{}'),
  });
  const responses = await execute(
    createTurn(),
    call({ task_id: taskId, message: 'now fix the tests' }),
  );
  const continued = children.taskIdOf('prompt:call-1');
  expect(JSON.stringify(responses)).toContain(`continued it as ${continued}`);
  expect(children.record('prompt:call-1')).toMatchObject({
    predecessorChildRunId: 'prompt:call-0',
    completion: 'sent',
  });
  expect(messages()).toHaveLength(0);
});

// 【補足】存在しない task_id にはエラーを返し、何もコミットしない。
it('answers an unknown task with an error and commits nothing', async () => {
  const responses = await execute(
    createTurn(),
    call({ task_id: 'task_missing', message: 'hello' }),
  );
  expect(JSON.stringify(responses)).toContain('No child agent task');
  expect(messages()).toHaveLength(0);
});

// 【補足】子から親へのメッセージは route='to_parent' で、親側の childRunId を持つ記録になる。
// 宛先セッション（targetSessionId）は null で、配送時に lineage から解決される【推測】。
it('queues a child message to its parent', async () => {
  const lineage = PARENT_LINEAGE();
  const responses = await execute(
    createTurn(1, lineage),
    call({ to: 'parent', message: 'which branch?' }),
  );
  expect(JSON.stringify(responses)).toContain(
    'Message queued for delivery to the parent agent',
  );
  expect(messages()).toEqual([
    expect.objectContaining({
      direction: 'outbound',
      route: 'to_parent',
      childRunId: lineage.parentChildRunId,
      targetSessionId: null,
    }),
  ]);
});

// 【補足】4 つの送信経路（子→親 / 親→task / チームメンバー宛て / ブロードキャスト `*`）すべてで、
// JSON エンコード後に 65536 バイトを超えるメッセージは「ルーティング前に」拒否されることを確認する（#14062）。
// - '"\\\n\u0001中😀' はエスケープで膨らむ文字（引用符・バックスラッシュ・改行・制御文字・マルチバイト・
//   サロゲートペア）を混ぜた文字列で、文字数は少なくてもエンコード後のバイト数が大きくなる。
// - 致命的エラーにせず、モデルが短くして再試行できるエラー応答を返す。子レーンでは実際に短いメッセージで
//   再試行すると送れることまで確かめる。
// - task レーンの child_run が 1 件なのは launchChild() で作った分だけ（新規作成されない）という意味。
it.each(['child', 'task', 'member', 'broadcast'] as const)(
  'refuses encoded overflow on the %s lane before routing (#14062)',
  async (lane) => {
    const taskId = lane === 'task' ? await launchChild() : undefined;
    const teams =
      lane === 'member' || lane === 'broadcast'
        ? new HostedTeamSession(
            { authority: session.authority, resources: session.resources },
            sessionKey,
          )
        : undefined;
    const turn = createTurn(
      lane === 'child' ? 1 : 0,
      lane === 'child' ? PARENT_LINEAGE() : undefined,
      'prompt',
      teams,
    );
    const target =
      lane === 'task'
        ? { task_id: taskId }
        : { to: lane === 'child' ? 'parent' : lane === 'member' ? 'bob' : '*' };
    const responses = await execute(
      turn,
      call({ ...target, message: '"\\\n\u0001中😀'.repeat(3000) }, 'dense'),
    );
    expect(responses[0].functionResponse).toMatchObject({
      id: 'dense',
      name: 'send_message',
    });
    expect(JSON.stringify(responses)).toContain(
      'Hosted send_message exceeds the 65536-byte inline Session Store limit once encoded (byte_limit); shorten the message or other arguments and retry.',
    );
    expect(messages()).toHaveLength(0);
    expect(
      session.authority.extensionRecordsInDomain('child_run'),
    ).toHaveLength(lane === 'task' ? 1 : 0);
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    if (lane === 'child') {
      const retry = await execute(
        turn,
        call({ to: 'parent', message: 'shorter' }, 'retry'),
      );
      expect(JSON.stringify(retry)).toContain('queued for delivery');
      expect(messages()).toHaveLength(1);
    }
  },
);

// 【補足】対比として、send_message 以外の通常ツール（write_file）の入力超過は従来どおり致命的
// （execute が reject）であることを確認する。上の「回復可能なエラー応答」は send_message 限定の扱い。
it('keeps ordinary tool input overflow fatal (#14062)', async () => {
  await expect(
    execute(
      createTurn(),
      call(
        { file_path: 'note', content: '"'.repeat(20_000) },
        'write',
        'write_file',
      ),
    ),
  ).rejects.toThrow(
    'Hosted tool input exceeds the inline Session Store limit.',
  );
  expect(broker.acquire).not.toHaveBeenCalled();
});

// 【補足】境界値テスト。本物のエンコーダ（private な encodeToolInput を型キャストで取り出す）で
// 空メッセージ時のオーバーヘッドを測り、ちょうど 65536 バイト（上限ちょうど＝送れる）と
// 65537 バイト（1 バイト超過＝拒否）になるメッセージを作って比較する。
// エンコーダが 1 回だけ呼ばれる（判定のための二重エンコードがない）ことも確認している。
it.each([65_536, 65_537])(
  'uses the real encoder at the %i-byte boundary (#14062)',
  async (bytes) => {
    const turn = createTurn(1, PARENT_LINEAGE());
    const encoder = turn as unknown as {
      encodeToolInput(payload: { toolName: string; input: unknown }): {
        inputBytes: Buffer;
      };
    };
    const overhead = encoder.encodeToolInput({
      toolName: 'send_message',
      input: { to: 'parent', message: '' },
    }).inputBytes.length;
    const encode = vi.spyOn(encoder, 'encodeToolInput');
    const responses = await execute(
      turn,
      call({ to: 'parent', message: 'x'.repeat(bytes - overhead) }),
    );
    expect(encode).toHaveBeenCalledOnce();
    if (bytes === 65_536) {
      expect(encode.mock.results[0].value.inputBytes).toHaveLength(bytes);
      expect(JSON.stringify(responses)).toContain('queued for delivery');
      expect(messages()).toHaveLength(1);
    } else {
      expect(encode.mock.results[0].type).toBe('throw');
      expect(JSON.stringify(responses)).toContain('once encoded (byte_limit)');
      expect(messages()).toHaveLength(0);
    }
  },
);

// 【補足】超過エラー応答を返す際は、assistant 記録（モデルの関数呼び出し）→ tool_result 記録（エラー応答）の
// 順にコミットする。そのどちらかの書き込みが失敗したら、モデルに嘘の結果を見せずに
// HostedToolRecoveryRequiredError（回復処理が必要）で失敗することを確認する。
// session.sink.write を spyOn で包み、指定した type の書き込みだけ例外を投げさせている。
it.each(['assistant', 'tool_result'] as const)(
  'requires recovery when the overflow %s cannot commit (#14062)',
  async (failedType) => {
    const write = session.sink.write.bind(session.sink);
    const writes = vi
      .spyOn(session.sink, 'write')
      .mockImplementation((record) => {
        if (record.type === failedType) throw new Error('Store unavailable');
        return write(record);
      });
    await expect(
      execute(
        createTurn(1, PARENT_LINEAGE()),
        call({ to: 'parent', message: '"'.repeat(20_000) }),
      ),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(writes.mock.calls.map(([record]) => record.type)).toEqual(
      failedType === 'assistant' ? ['assistant'] : ['assistant', 'tool_result'],
    );
    expect((await session.sink.project()).map((record) => record.type)).toEqual(
      failedType === 'assistant' ? [] : ['assistant'],
    );
    expect(messages()).toHaveLength(0);
  },
);

// 【補足】メッセージ本文は短くても、宛先引数（to / task_id）が巨大なら同じ超過エラーになること。
// エラー文言が「メッセージまたは他の引数を短くせよ」と案内することを確認する。
it.each(['to', 'task_id'] as const)(
  'identifies oversized %s arguments when the message is short (#14062)',
  async (recipientKey) => {
    const teams =
      recipientKey === 'to'
        ? new HostedTeamSession(
            { authority: session.authority, resources: session.resources },
            sessionKey,
          )
        : undefined;
    const responses = await execute(
      createTurn(0, undefined, 'prompt', teams),
      call(
        { [recipientKey]: '"'.repeat(20_000), message: 'hi' },
        'recipient-dense',
      ),
    );
    expect(responses[0].functionResponse).toMatchObject({
      id: 'recipient-dense',
      name: 'send_message',
      response: {
        error: expect.stringContaining(
          'shorten the message or other arguments',
        ),
      },
    });
    expect(messages()).toHaveLength(0);
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

// 【補足】同じバッチ内でメッセージ送信とバックグラウンドの子エージェント起動（agent ツール）を混ぜても、
// どちらもマウントを取らずに処理されることを確認する。
it('runs a launch and a message in one batch without the mount', async () => {
  const taskId = await launchChild();
  const turn = createTurn();
  const responses = await execute(
    turn,
    call({ task_id: taskId, message: 'heads up' }, 'call-1'),
    call(
      { description: 'second', prompt: 'work', run_in_background: true },
      'call-2',
      'agent',
    ),
  );
  expect(JSON.stringify(responses)).toContain('Message queued');
  expect(JSON.stringify(responses)).toContain('started in the background');
  expect(broker.acquire).not.toHaveBeenCalled();
});

// 【補足】エラーの 2 種類を区別する:
// - ManagedSessionRecordError（ストアが明確に拒否＝確実に未コミット）→ モデルに「拒否された」と答える。
// - ManagedSessionStoreTransportError（通信障害＝コミットされたか不明）→ 「送れなかった」と答えると
//   嘘になり得るので、ターンごと失敗させて回復処理（recovery）に回す。
it("answers a store refusal but fails the call on the store's own faults", async () => {
  const taskId = await launchChild();
  const send = vi.spyOn(children, 'sendToChild');
  send.mockRejectedValueOnce(
    new ManagedSessionRecordError('The Session is closing.'),
  );
  const refused = await execute(
    createTurn(),
    call({ task_id: taskId, message: 'refused' }, 'call-1'),
  );
  expect(JSON.stringify(refused)).toContain(
    'The message was refused: The Session is closing.',
  );
  // A fault whose commit may still land is never told to the model as a
  // message that was not sent: the turn fails into recovery instead.
  // コミットがまだ成立し得る障害は、「送信されなかった」メッセージとしてモデルに伝えることは決してない。
  // 代わりにターンを失敗させ、回復処理（recovery）へ回す。
  send.mockRejectedValueOnce(
    new ManagedSessionStoreTransportError('store unreachable'),
  );
  await expect(
    execute(createTurn(), call({ task_id: taskId, message: 'x' }, 'call-2')),
  ).rejects.toThrow('requires recovery');
});
