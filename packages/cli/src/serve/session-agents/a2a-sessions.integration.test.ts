/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A2A on sessions, end to end inside one daemon: the JSON-RPC transport,
 * core's grants and caller mapping, the session port and a real
 * SessionAgentOrchestrator. Only the ACP child (records) and the agent
 * program (turns) are fakes, so what is checked is the wiring between them:
 * a task becomes one agent run in a chat session, a context continues that
 * session, retries are idempotent and a caller reaches only its granted agent.
 *
 * 日本語
 * セッション上の A2A を、1 つのデーモン内でエンドツーエンドに検証する: JSON-RPC トランスポート、
 * core の権限付与（grant）と呼び出し元マッピング、セッションポート、そして本物の
 * SessionAgentOrchestrator。偽物は ACP 子プロセス（レコード書き込み）とエージェントプログラム
 * （ターン実行）だけなので、検証対象はそれらの間の結線である: タスクはチャットセッション内の
 * エージェント実行 1 回になり、コンテキスト（contextId）でそのセッションを継続し、再試行は冪等で、
 * 呼び出し元は自分に権限付与されたエージェントにしか到達できない。
 */

// 【補足】このファイルの役割: A2A（Agent-to-Agent）受信の結合テスト。
// HTTP（supertest）→ packages/cli/src/serve/routes/a2a.ts の registerA2ATransportRoutes（JSON-RPC 処理）→
// core の A2A モジュール（grant 検証・タスク対応付け）→ ./a2a-sessions.ts の createA2ASessionPort →
// ./orchestrator.ts の SessionAgentOrchestrator、という実際の経路を通す。
// 単体テスト版（モック中心）は ./a2a-sessions.test.ts。
// ワークスペースのエージェント定義やスクワッド（squad）、grant は Storage.setRuntimeBaseDir で
// 一時ディレクトリに向けた実ストレージに書く。

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { issueA2AGrant } from '@qwen-code/qwen-code-core/agents/workspace-agents/a2a-grants.js';
import { updateWorkspaceAgents } from '@qwen-code/qwen-code-core/agents/workspace-agents/store.js';
import { createSquad } from '@qwen-code/qwen-code-core/agents/session-agents/squad-store.js';
import type { ConversationRecordLike } from '@qwen-code/qwen-code-core/agents/session-agents/conversation-delta.js';
import type {
  AgentAdapterTurnInput,
  AgentAdapterTurnResult,
  SessionAgentPermissionPrompt,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerA2ATransportRoutes } from '../routes/a2a.js';
import { SessionAgentEventHub } from './events.js';
import {
  SessionAgentOrchestrator,
  type SessionAgentBridge,
  type SessionAgentRecordWriter,
} from './orchestrator.js';
import {
  createA2ASessionPort,
  type A2ASessionBridge,
  type A2ATranscriptRecord,
} from './a2a-sessions.js';

// 【補足】`Parameters<F>[1]` は関数型 F の第 2 引数の型を取り出す書き方。
// appendExternalRecord に渡されるレコード要求の型を、定義元から直接借りている。
type RecordRequest = Parameters<
  SessionAgentRecordWriter['appendExternalRecord']
>[1];

/** A transcript record as both the orchestrator and the A2A port read it. （オーケストレーターと A2A ポートの両方が読む形のトランスクリプトレコード。） */
// 【補足】`&` は交差型（intersection type）。両方の型のフィールドを併せ持つ型になる。
type StoredRecord = ConversationRecordLike & A2ATranscriptRecord;

/**
 * The daemon side the A2A port and the orchestrator share: session spawn,
 * and the ACP child's idempotent record writes, kept per session.
 *
 * 日本語
 * A2A ポートとオーケストレーターが共有するデーモン側の偽物: セッションの生成と、
 * ACP 子プロセスによる冪等なレコード書き込みを、セッションごとに保持する。
 *
 * 【補足】spawnOrAttach は毎回新しい UUID のセッションを作り spawned に記録する（生成回数の検証用）。
 * appendExternalRecord は recordKey が既出なら既存の recordId を返し created: false にする
 * （本物の冪等性を再現）。記録したレコードは loadRecords 経由でオーケストレーターとポートの両方が読む。
 */
class FakeDaemon {
  readonly spawned: string[] = [];
  private readonly records = new Map<string, StoredRecord[]>();
  private readonly keys = new Map<string, string>();
  private next = 0;

  spawnOrAttach = vi.fn(async () => {
    const sessionId = randomUUID();
    this.spawned.push(sessionId);
    this.records.set(sessionId, []);
    return { sessionId, workspaceCwd: projectRoot, attached: false };
  });

  updateSessionMetadata = vi.fn(() => ({}));

  appendExternalRecord = vi.fn(
    async (sessionId: string, record: RecordRequest) => {
      const existing = this.keys.get(record.recordKey);
      if (existing) return { sessionId, recordId: existing, created: false };
      const uuid = `rec-${++this.next}`;
      this.recordsOf(sessionId).push({
        uuid,
        type: 'user',
        subtype: record.kind,
        timestamp: new Date().toISOString(),
        systemPayload: record.payload,
      });
      this.keys.set(record.recordKey, uuid);
      return { sessionId, recordId: uuid, created: true };
    },
  );

  resumeSession = vi.fn(async () => ({}));

  recordsOf(sessionId: string): StoredRecord[] {
    let list = this.records.get(sessionId);
    if (!list) {
      list = [];
      this.records.set(sessionId, list);
    }
    return list;
  }
}

// 【補足】偽のエージェントプログラムが受け取った 1 ターン分の情報。テストは finish() を呼んで
// ターンを任意のタイミングで完了させられる（Promise の resolve を外に持ち出すパターン）。
interface Turn {
  agentId: string;
  input: AgentAdapterTurnInput;
  finish(result?: Partial<AgentAdapterTurnResult>): void;
}

let runtimeDir: string;
let projectRoot: string;
let daemon: FakeDaemon;
let orchestrator: SessionAgentOrchestrator;
let turns: Turn[];
let app: express.Express;

// 【補足】各テストの準備:
// 1. 一時ディレクトリを作り、Storage の実行時ベースディレクトリをそこに向ける。
// 2. ワークスペースのエージェント alice / bob と、bob をリーダーとするスクワッド crew を登録する。
// 3. 本物の SessionAgentOrchestrator を FakeDaemon と偽アダプターで構築する。偽アダプターの runTurn は
//    turns に積まれて finish() されるまで待ち、AbortSignal の abort で 'cancelled' として終わる。
//    startTimers: false でタイマーを止め、recordWatchMs を 5ms にしてレコード再確認を速くする。
// 4. Express アプリに A2A ルートを登録し、セッションポートのファクトリとして createA2ASessionPort を渡す。
beforeEach(async () => {
  runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'a2a-sessions-int-'));
  projectRoot = path.join(runtimeDir, 'project');
  Storage.setRuntimeBaseDir(runtimeDir);
  // The `session_send` server's command line names the CLI entry.
  // `session_send` サーバーのコマンドラインは CLI のエントリーポイントを指定する（そのため環境変数を差し込む）。
  vi.stubEnv('QWEN_CLI_ENTRY', '/opt/qwen/cli.js');

  await updateWorkspaceAgents(projectRoot, () => [
    {
      id: 'ag_alice',
      name: 'alice',
      createdAt: 1,
      execution: { mode: 'local', provider: 'claude' },
    },
    {
      id: 'ag_bob',
      name: 'bob',
      createdAt: 1,
      execution: { mode: 'local', provider: 'claude' },
    },
  ]);
  await createSquad(projectRoot, { name: 'crew', leaderAgentId: 'ag_bob' });

  daemon = new FakeDaemon();
  turns = [];
  orchestrator = new SessionAgentOrchestrator({
    workspaceCwd: projectRoot,
    bridge: daemon as unknown as SessionAgentBridge,
    hub: new SessionAgentEventHub(0),
    chainLimit: () => 0,
    loadRecords: async (sessionId) => daemon.recordsOf(sessionId),
    getAdapter: (program, context) => ({
      program,
      runTurn: (input) =>
        new Promise<AgentAdapterTurnResult>((resolve) => {
          input.signal.addEventListener(
            'abort',
            () => resolve({ status: 'cancelled', outputText: '' }),
            { once: true },
          );
          turns.push({
            agentId: context.agentId,
            input,
            finish: (result = {}) =>
              resolve({ status: 'completed', outputText: '', ...result }),
          });
        }),
    }),
    startTimers: false,
    recordWatchMs: 5,
  });

  // 【補足】registerA2ATransportRoutes の引数: レジストリ、レート制限（未使用）、有効判定（未使用＝常に有効）、
  // セッションポートのファクトリ（リクエストごとに呼ばれる）。
  const runtime = {
    workspaceId: 'primary',
    workspaceCwd: projectRoot,
    primary: true,
    trusted: true,
  } as WorkspaceRuntime;
  app = express();
  registerA2ATransportRoutes(
    app,
    createWorkspaceRegistry([runtime]),
    undefined,
    undefined,
    () =>
      createA2ASessionPort({
        workspaceCwd: projectRoot,
        bridge: daemon as unknown as A2ASessionBridge,
        orchestrator,
        loadRecords: async (sessionId) => daemon.recordsOf(sessionId),
      }),
  );
});

afterEach(async () => {
  await orchestrator.dispose();
  // Let cancelled turns finish their (now pointless) writes.
  // キャンセルされたターンに（もはや無意味な）書き込みを終わらせる時間を与える。
  await new Promise((resolve) => setTimeout(resolve, 50));
  Storage.setRuntimeBaseDir(null);
  vi.unstubAllEnvs();
  await fs.rm(runtimeDir, { recursive: true, force: true });
});

// 【補足】エージェント agentId への A2A grant を発行し、その認証情報（Bearer シークレットと
// x-qwen-* ヘッダー）付きで JSON-RPC 2.0 リクエストを POST /a2a/v1 に送る関数を返す。
async function grantFor(agentId: string) {
  const callerId = `share_${agentId}`;
  const { secret } = await issueA2AGrant(projectRoot, { callerId, agentId });
  return (method: string, params: unknown) =>
    request(app)
      .post('/a2a/v1')
      .set({
        authorization: `Bearer ${secret}`,
        'x-qwen-workspace-id': 'primary',
        'x-qwen-caller-id': callerId,
        'x-qwen-agent-id': agentId,
        'A2A-Version': '1.0',
      })
      .send({ jsonrpc: '2.0', id: 1, method, params });
}

// 【補足】A2A の SendMessage パラメータを組み立てる。contextId を渡すと既存のコンテキスト
// （＝既存のチャットセッション）への続きのメッセージになる。
function message(messageId: string, text: string, contextId?: string) {
  return {
    message: {
      role: 'ROLE_USER',
      messageId,
      parts: [{ text }],
      ...(contextId ? { contextId } : {}),
    },
  };
}

describe('A2A on session agents', () => {
  // 【補足】基本の流れを検証する:
  // 1. SendMessage でタスクが作られ、contextId が新規チャットセッション ID になり、表示名に 'A2A' が入る。
  // 2. alice のターンが 1 回走り、プロンプトにメッセージ本文が入る。完了させると GetTask が COMPLETED と
  //    返信本文（artifacts）を返す。
  // 3. 同じ contextId での続きのメッセージは新しいセッションを作らず、前回の nativeSessionId を引き継いで
  //    次のターンになる。
  it('runs a task as an agent turn in a session and continues that session by contextId', async () => {
    const call = await grantFor('ag_alice');

    const sent = await call(
      'SendMessage',
      message('m1', 'What is in README.md?'),
    );
    expect(sent.body.error).toBeUndefined();
    const task = sent.body.result.task as { id: string; contextId: string };
    // The context is the chat session the task runs in.
    // コンテキストは、タスクが実行されるチャットセッションそのものである。
    expect(daemon.spawned).toEqual([task.contextId]);
    expect(daemon.updateSessionMetadata).toHaveBeenCalledWith(
      task.contextId,
      expect.objectContaining({ displayName: expect.stringContaining('A2A') }),
    );

    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0]!.agentId).toBe('ag_alice');
    expect(turns[0]!.input.prompt).toContain('What is in README.md?');
    turns[0]!.finish({ outputText: 'A short readme.', nativeSessionId: 'n1' });

    await vi.waitFor(async () => {
      const polled = await call('GetTask', { id: task.id });
      expect(polled.body.result).toMatchObject({
        id: task.id,
        contextId: task.contextId,
        status: { state: 'TASK_STATE_COMPLETED' },
      });
      expect(JSON.stringify(polled.body.result.artifacts)).toContain(
        'A short readme.',
      );
    });

    // A message in the same context is the agent's next turn in that
    // session, resuming its native session.
    // 同じコンテキスト内のメッセージは、そのセッションにおけるエージェントの次のターンとなり、
    // エージェントのネイティブセッションを再開する。
    const followUp = await call(
      'SendMessage',
      message('m2', 'And the license?', task.contextId),
    );
    expect(followUp.body.error).toBeUndefined();
    expect(followUp.body.result.task.contextId).toBe(task.contextId);
    expect(daemon.spawned).toHaveLength(1);
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns[1]!.input.nativeSessionId).toBe('n1');
    expect(turns[1]!.input.prompt).toContain('And the license?');
  });

  // 【補足】冪等性の検証: 同じ messageId・同じ内容の再送は同じタスクを返し、同じ messageId で
  // 内容が違う場合は冪等性衝突エラー（JSON-RPC コード -32011、routes/a2a.ts の IDEMPOTENCY_CONFLICT）になる。
  // どちらも新しいランやセッションを作らないこと。ネットワーク再試行で二重実行されるのを防ぐため。
  it('answers a retry with the same task and refuses a reused message id', async () => {
    const call = await grantFor('ag_alice');
    const first = await call('SendMessage', message('m1', 'Check the build.'));
    const taskId = first.body.result.task.id as string;
    await vi.waitFor(() => expect(turns).toHaveLength(1));

    const retry = await call('SendMessage', message('m1', 'Check the build.'));
    expect(retry.body.error).toBeUndefined();
    expect(retry.body.result.task.id).toBe(taskId);

    const reused = await call('SendMessage', message('m1', 'Something else.'));
    expect(reused.body.error).toMatchObject({ code: -32011 });

    // Neither started another run or another session.
    // どちらも別のランや別のセッションを開始していない。
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(turns).toHaveLength(1);
    expect(daemon.spawned).toHaveLength(1);
  });

  // 【補足】認可の検証: 本文で @bob や @crew（スクワッド）をメンションしても、起動されるのは
  // grant で許可された alice だけであること。A2A 呼び出し元がメンション経由で権限外のエージェントを
  // 動かせないようにするための検証。
  it('wakes only the granted agent, whatever the text mentions', async () => {
    const call = await grantFor('ag_alice');
    const sent = await call(
      'SendMessage',
      message('m1', 'Ask @bob and @crew about it.'),
    );
    expect(sent.body.error).toBeUndefined();

    await vi.waitFor(() => expect(turns).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(turns.map((turn) => turn.agentId)).toEqual(['ag_alice']);
    const snapshot = await orchestrator.snapshot(
      sent.body.result.task.contextId,
    );
    expect(snapshot.map((frame) => frame.author.agentId)).toEqual(['ag_alice']);
  });

  // 【補足】ツール承認待ちの検証:
  // 1. ターン中に permission_request イベントを発生させ、awaitPermission で承認待ちにする。
  // 2. GetTask が TASK_STATE_INPUT_REQUIRED と localStatus "awaiting_approval" を返すこと。
  // 3. ワークスペース所有者（orchestrator.resolvePermission）が承認すると待ちが解け、ターン完了後に
  //    COMPLETED になること。承認するのは所有者であり、A2A 呼び出し元ではない。
  it('reports a run waiting on approval as input required', async () => {
    const call = await grantFor('ag_alice');
    const sent = await call('SendMessage', message('m1', 'Create a2a.txt.'));
    const task = sent.body.result.task as { id: string; contextId: string };
    await vi.waitFor(() => expect(turns).toHaveLength(1));

    const prompt: SessionAgentPermissionPrompt = {
      requestId: 'p1',
      title: 'Write a2a.txt',
      toolName: 'write_file',
      options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    };
    const turn = turns[0]!;
    turn.input.onEvent({ type: 'permission_request', prompt });
    const answer = turn.input.awaitPermission(prompt);
    // An attempt that fails before the answer is consumed leaves this pending
    // until afterEach disposes the orchestrator, which rejects it. Unobserved,
    // that rejection fails the whole Linux shard even once a retry passes.
    //
    // 日本語
    // 承認の答えが消費される前に失敗した試行では、この Promise が afterEach でオーケストレーターが
    // 破棄されるまで保留のまま残り、破棄時に reject される。誰も観測していない（unhandled）と、
    // 再試行で成功した後でもその reject のせいで Linux のシャード全体が失敗してしまう。
    // 【補足】`void answer.catch(() => {})` で reject を握りつぶしつつ、answer 自体は後で await できる。
    void answer.catch(() => {});

    // Both polls below ride an HTTP round trip through the transport, so the
    // 1s default window is a loaded-runner flake, not a signal about the port.
    //
    // 日本語
    // 以下の 2 つのポーリングはどちらもトランスポート経由の HTTP 往復を伴うため、既定の 1 秒の待ち時間では
    // 負荷の高い実行環境で不安定になる（ポートの問題を示すものではない）。そのため timeout を 5 秒にしている。
    await vi.waitFor(
      async () => {
        const polled = await call('GetTask', { id: task.id });
        expect(polled.body.result.status.state).toBe(
          'TASK_STATE_INPUT_REQUIRED',
        );
        expect(JSON.stringify(polled.body.result.metadata)).toContain(
          '"localStatus":"awaiting_approval"',
        );
      },
      { timeout: 5_000 },
    );

    // The workspace owner answers in the session; the caller cannot.
    // ワークスペースの所有者はセッション内で承認に答えられるが、呼び出し元はできない。
    orchestrator.resolvePermission(task.contextId, task.id, 'p1', 'yes');
    await expect(answer).resolves.toBe('yes');
    turn.input.onEvent({ type: 'permission_resolved', requestId: 'p1' });
    turn.finish({ outputText: 'Created a2a.txt.' });

    await vi.waitFor(
      async () => {
        const polled = await call('GetTask', { id: task.id });
        expect(polled.body.result.status.state).toBe('TASK_STATE_COMPLETED');
      },
      { timeout: 5_000 },
    );
  });
});
