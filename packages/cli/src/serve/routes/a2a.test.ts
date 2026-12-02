/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  issueA2AGrant,
  revokeA2AGrant,
} from '@qwen-code/qwen-code-core/agents/workspace-agents/a2a-grants.js';
import { updateWorkspaceAgents } from '@qwen-code/qwen-code-core/agents/workspace-agents/store.js';
import type { AgentAdapterTurnResult } from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import { Storage, type A2ASessionPort } from '@qwen-code/qwen-code-core';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { SessionAgentEventHub } from '../session-agents/events.js';
import {
  disposeSessionAgentOrchestrator,
  ensureSessionAgentOrchestrator,
  type SessionAgentBridge,
} from '../session-agents/orchestrator.js';
import { registerA2ATransportRoutes } from './a2a.js';

// 【補足】このファイルの役割: packages/cli/src/serve/routes/a2a.ts の registerA2ATransportRoutes() が登録する
// A2A（Agent-to-Agent）受信トランスポート（公開 Agent Card と `POST /a2a/v1` の JSON-RPC）を検証するテスト。
// - express アプリに実際にルートを登録し、supertest で HTTP リクエストを送って応答を確認する（結合テストに近い）。
// - セッション側（A2ASessionPort）は fakeSessions() の偽実装に差し替え、LLM やデーモンの子プロセスを起動しない。
// - グラント（呼び出し元ごとの秘密トークン）はコアの a2a-grants.ts で実際に発行・失効させ、認証経路も本物を通す。
// - 最後の describe だけは偽ポートを使わず、ルートの既定ポート生成（sessionPortFor 未指定時）を検証する。
// 本番での登録元は packages/cli/src/serve/server.ts の registerA2ATransportRoutes() 呼び出し。

// 【補足】テスト用の仮想ワークスペースルートと、A2A リクエストに必須のヘッダー一式。
// authorization はテストごとに `Bearer <グラント秘密>` で上書きする。
const PROJECT_ROOT = '/a2a-route-test';
const headers = {
  authorization: '',
  'x-qwen-workspace-id': 'primary',
  'x-qwen-caller-id': 'share_1',
  'x-qwen-agent-id': 'ag_lead',
};

/** Session agents as A2A sees them; a cancel ends the run at once. （A2A から見たセッションエージェントの偽実装。キャンセルすると実行は即座に終了する） */
// 【補足】A2ASessionPort（コア側インターフェース）を満たす偽オブジェクトを返す。
// - sessions: createSession() で作られたセッション ID（= A2A の contextId）の記録
// - runs: runId → 状態（queued / awaiting_approval / cancelled）。テストから直接書き換えて状態遷移を模擬する
// - posts: mention() に渡された本文（`@lead ...` 形式）の記録。エージェントに何が投稿されたかの検証に使う
// liveRun() は実行中のみ値を返し、recordedReply() はキャンセル済みのときだけ「記録済み返信」を返す。
function fakeSessions() {
  const sessions: string[] = [];
  const runs = new Map<string, 'queued' | 'awaiting_approval' | 'cancelled'>();
  const posts: string[] = [];
  const port: A2ASessionPort = {
    async createSession() {
      const id = randomUUID();
      sessions.push(id);
      return id;
    },
    async discardSession() {},
    async mention(_sessionId, input) {
      posts.push(input.text);
      const runId = `sr_${runs.size + 1}`;
      runs.set(runId, 'queued');
      return { runs: [{ runId, agentId: 'ag_lead' }] };
    },
    async liveRun(_sessionId, runId) {
      const status = runs.get(runId);
      return status === 'queued' || status === 'awaiting_approval'
        ? { status, activityAt: 1_000 }
        : undefined;
    },
    async recordedReply(_sessionId, runId) {
      return runs.get(runId) === 'cancelled'
        ? {
            at: 2_000,
            payload: {
              displayText: '',
              author: { agentId: 'ag_lead', name: 'lead' },
              runId,
              status: 'cancelled',
            },
          }
        : undefined;
    },
    async cancel(_sessionId, runId) {
      if (runs.get(runId) !== 'queued') return false;
      runs.set(runId, 'cancelled');
      return true;
    },
  };
  return { port, sessions, posts, runs };
}

let runtimeDir: string;
let sessions: ReturnType<typeof fakeSessions>;

// 【補足】各テストの前に一時ディレクトリをランタイム基底ディレクトリ（Storage.setRuntimeBaseDir）に設定し、
// グラントやワークスペースエージェント定義が実ユーザーのホーム配下に書かれないよう隔離する。
// その上で ag_lead（名前 lead）というエージェントを 1 つ登録しておく。afterEach で元に戻して削除する。
beforeEach(async () => {
  sessions = fakeSessions();
  runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'a2a-route-test-'));
  Storage.setRuntimeBaseDir(runtimeDir);
  await updateWorkspaceAgents(PROJECT_ROOT, () => [
    { id: 'ag_lead', name: 'lead', createdAt: 1 },
  ]);
});

afterEach(async () => {
  Storage.setRuntimeBaseDir(null);
  await fs.rm(runtimeDir, { recursive: true, force: true });
});

// 【補足】テストに必要なフィールドだけを持つ WorkspaceRuntime を作る。`as WorkspaceRuntime` は
// Java のダウンキャストに近い型アサーションで、実行時チェックはない（不足フィールドはテストで参照しない前提）。
function runtime(trusted: boolean): WorkspaceRuntime {
  return {
    workspaceId: 'primary',
    workspaceCwd: PROJECT_ROOT,
    primary: true,
    trusted,
  } as WorkspaceRuntime;
}

// 【補足】A2A ルートだけを登録した express アプリを作る。引数の順は
// (app, レジストリ, レートリミッター, isEnabledFor, sessionPortFor)。isEnabledFor を undefined にすると
// 「常に有効」扱いになり、sessionPortFor で偽のセッションポートを注入する。
function appFor(trusted: boolean, checkRate: ReturnType<typeof vi.fn>) {
  const app = express();
  registerA2ATransportRoutes(
    app,
    createWorkspaceRegistry([runtime(trusted)]),
    { checkRate },
    undefined,
    () => sessions.port,
  );
  return app;
}

describe('A2A transport', () => {
  // 【補足】一連のタスクライフサイクルを 1 本のテストで通しで検証する:
  // 1. Agent Card（/.well-known/agent-card.json）が JSONRPC 1.0・ストリーミング無しを宣言すること
  // 2. SendMessage で新しいセッション（contextId）が作られ、本文が `@lead ...` としてエージェントに投稿されること
  // 3. 同じ contextId での追送は新セッションを作らず同じセッションの次ターンになること
  // 4. GetTask / ListTasks でタスクが見えること（totalSize 2 = 初回 + 追送の 2 タスク）
  // 5. 別の呼び出し元（share_2）からは同じタスクが「見つからない」（-32001）こと＝呼び出し元間の分離
  // 6. CancelTask で TASK_STATE_CANCELED になること
  // 7. グラント失効後は同じ秘密で -32010（Request refused）になること
  it('serves the task lifecycle and enforces isolation and revocation', async () => {
    const first = await issueA2AGrant(PROJECT_ROOT, {
      callerId: 'share_1',
      agentId: 'ag_lead',
    });
    const second = await issueA2AGrant(PROJECT_ROOT, {
      callerId: 'share_2',
      agentId: 'ag_lead',
    });
    const app = appFor(
      true,
      vi.fn(() => true),
    );

    const card = await request(app).get('/.well-known/agent-card.json');
    expect(card.body).toMatchObject({
      name: 'Qwen Code workspace agents',
      supportedInterfaces: [
        expect.objectContaining({
          protocolBinding: 'JSONRPC',
          protocolVersion: '1.0',
        }),
      ],
      capabilities: { streaming: false, pushNotifications: false },
    });

    // 【補足】JSON-RPC 2.0 形式で /a2a/v1 に POST するヘルパー。呼び出し元 ID と秘密を差し替えて
    // 別の呼び出し元としてのアクセスを再現できる。A2A-Version ヘッダーはプロトコル版のネゴシエーション用。
    const call = (
      callerId: string,
      secret: string,
      method: string,
      params: unknown,
    ) =>
      request(app)
        .post('/a2a/v1')
        .set({
          ...headers,
          authorization: `Bearer ${secret}`,
          'x-qwen-caller-id': callerId,
          'A2A-Version': '1.0',
        })
        .send({ jsonrpc: '2.0', id: 1, method, params });

    const sent = await call('share_1', first.secret, 'SendMessage', {
      message: {
        role: 'ROLE_USER',
        messageId: 'msg-1',
        parts: [{ text: 'Inspect the cache.' }],
      },
    });
    expect(sent.body.error).toBeUndefined();
    const taskId = sent.body.result.task.id as string;
    const contextId = sent.body.result.task.contextId as string;
    expect(contextId).toBe(sessions.sessions[0]);
    expect(sessions.posts).toEqual(['@lead Inspect the cache.']);

    // Another message in the same context is the next turn there.
    // 同じコンテキスト（contextId）への別メッセージは、そのセッションでの次のターンになる。
    const followUp = await call('share_1', first.secret, 'SendMessage', {
      message: {
        role: 'ROLE_USER',
        messageId: 'msg-2',
        contextId,
        parts: [{ text: 'And the lockfile?' }],
      },
    });
    expect(followUp.body.result.task).toMatchObject({ contextId });
    expect(sessions.sessions).toHaveLength(1);

    const polled = await call('share_1', first.secret, 'GetTask', {
      id: taskId,
    });
    expect(polled.body.result).toMatchObject({ id: taskId });

    const listed = await call('share_1', first.secret, 'ListTasks', {});
    expect(listed.body.result).toMatchObject({
      tasks: [expect.objectContaining({ id: taskId }), expect.anything()],
      totalSize: 2,
    });

    const privatePoll = await call('share_2', second.secret, 'GetTask', {
      id: taskId,
    });
    expect(privatePoll.body.error).toMatchObject({
      code: -32001,
      message: 'Task not found.',
    });

    const cancelled = await call('share_1', first.secret, 'CancelTask', {
      id: taskId,
    });
    expect(cancelled.body.result).toMatchObject({
      id: taskId,
      status: { state: 'TASK_STATE_CANCELED' },
    });

    await revokeA2AGrant(PROJECT_ROOT, {
      callerId: 'share_1',
      agentId: 'ag_lead',
    });
    const revokedPoll = await call('share_1', first.secret, 'GetTask', {
      id: taskId,
    });
    expect(revokedPoll.body.error).toMatchObject({
      code: -32010,
      message: 'Request refused.',
    });
  });

  // 【補足】実行がツール承認待ち（awaiting_approval）になったとき、A2A の状態が INPUT_REQUIRED になり、
  // かつ「ワークスペース所有者（workspace owner）の承認待ち」であることが標準の status.message に書かれることを検証する。
  // 外部の呼び出し元は承認に応答できないため、何を待っているかを伝える必要がある。
  it('says in the status message that an approval waits on the owner', async () => {
    const { secret } = await issueA2AGrant(PROJECT_ROOT, {
      callerId: 'share_1',
      agentId: 'ag_lead',
    });
    const app = appFor(
      true,
      vi.fn(() => true),
    );
    const call = (method: string, params: unknown) =>
      request(app)
        .post('/a2a/v1')
        .set({
          ...headers,
          authorization: `Bearer ${secret}`,
          'x-qwen-caller-id': 'share_1',
          'A2A-Version': '1.0',
        })
        .send({ jsonrpc: '2.0', id: 1, method, params });

    const sent = await call('SendMessage', {
      message: {
        role: 'ROLE_USER',
        messageId: 'msg-1',
        parts: [{ text: 'Write the fix.' }],
      },
    });
    const taskId = sent.body.result.task.id as string;
    sessions.runs.set(taskId, 'awaiting_approval');

    const polled = await call('GetTask', { id: taskId });
    expect(polled.body.result.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
    // `localStatus` is in optional extension metadata; this is what any
    // client reads.
    // `localStatus` は任意の拡張メタデータに入っているだけなので、どのクライアントでも
    // 読むのはこちら（標準の status.message）。
    expect(JSON.stringify(polled.body.result.status.message)).toContain(
      'workspace owner',
    );
  });

  // 【補足】信頼されていない（trusted=false）ワークスペースへの A2A リクエストは、認証前に 403
  // untrusted_workspace で拒否されることを検証する。未信頼フォルダーでエージェントを動かさないための防御。
  it('rejects an untrusted primary workspace', async () => {
    const checkRate = vi.fn(() => true);
    const response = await request(appFor(false, checkRate))
      .post('/a2a/v1')
      .set({ ...headers, authorization: `Bearer ${'a'.repeat(32)}` })
      .send({});

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ code: 'untrusted_workspace' });
  });

  // 【補足】レート制限が 2 段階でかかることを検証する:
  // 1 回目は認証前に送信元アドレス単位（`a2a:preauth:<IP>`）、2 回目は認証後に呼び出し元単位（`a2a:caller:<id>`）。
  // checkRate のモックは 1 回目 true・2 回目 false を返すので、2 段目で 429 rate_limit_exceeded になる。
  it('rate limits both the source address and authenticated caller', async () => {
    const { secret } = await issueA2AGrant(PROJECT_ROOT, {
      callerId: 'share_1',
      agentId: 'ag_lead',
    });
    const checkRate = vi
      .fn<(_: string, __: string) => boolean>()
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    const response = await request(appFor(true, checkRate))
      .post('/a2a/v1')
      .set({ ...headers, authorization: `Bearer ${secret}` })
      .send({});

    expect(response.status).toBe(429);
    expect(response.body).toMatchObject({ code: 'rate_limit_exceeded' });
    expect(checkRate).toHaveBeenNthCalledWith(
      1,
      expect.stringMatching(/^a2a:preauth:/),
      'mutation',
    );
    expect(checkRate).toHaveBeenNthCalledWith(
      2,
      'a2a:caller:share_1',
      'mutation',
    );
  });

  // 【補足】既存タスク（taskId 指定）へのメッセージ追加は未対応であり、contextId を使って新しいメッセージを
  // 送るよう案内するエラーを返すこと、かつエージェントへは何も投稿されないこと（posts が空）を検証する。
  it('refuses adding a message to an existing task', async () => {
    const { secret } = await issueA2AGrant(PROJECT_ROOT, {
      callerId: 'share_1',
      agentId: 'ag_lead',
    });
    const response = await request(
      appFor(
        true,
        vi.fn(() => true),
      ),
    )
      .post('/a2a/v1')
      .set({ ...headers, authorization: `Bearer ${secret}` })
      .set('A2A-Version', '1.0')
      .send({
        jsonrpc: '2.0',
        id: 1,
        method: 'SendMessage',
        params: {
          message: {
            role: 'ROLE_USER',
            messageId: 'msg-2',
            taskId: 'existing-task',
            parts: [{ text: 'Continue.' }],
          },
        },
      });

    expect(response.body).toMatchObject({
      error: {
        message:
          'Messages cannot be added to an existing task; send a new message with its contextId.',
      },
    });
    expect(sessions.posts).toEqual([]);
  });
});

// 【補足】認証処理の途中（呼び出し元単位のレートチェック時点）でワークスペースの状態が変わった場合の競合を検証する。
// checkRate の 2 回目呼び出し（`a2a:caller:share_1`）の中で、パラメーターに応じて
// - replaced: レジストリのプライマリーランタイムを別インスタンスに差し替える
// - untrusted: trusted ゲッターが false を返すようにする
// - disabled: isEnabledFor が false を返すようにする
// のいずれかを起こし、古い状態のまま作業が受け付けられない（エラーになり、セッション作成も投稿もない）ことを確認する。
// `as const` は配列要素をリテラル型（'replaced' | 'untrusted' | 'disabled'）として扱わせる TypeScript の指定。
it.each(['replaced', 'untrusted', 'disabled'] as const)(
  'refuses a request whose workspace becomes %s during authentication',
  async (change) => {
    const { secret } = await issueA2AGrant(PROJECT_ROOT, {
      callerId: 'share_1',
      agentId: 'ag_lead',
    });
    let trusted = true;
    const selected = {
      ...runtime(true),
      get trusted() {
        return trusted;
      },
    };
    const registry = createWorkspaceRegistry([selected]);
    let enabled = true;
    const checkRate = vi.fn((key: string) => {
      if (key === 'a2a:caller:share_1') {
        if (change === 'replaced') {
          const entry = registry.primaryEntry;
          registry.beginReplacement(entry, 'new');
          registry.activateReplacement(entry, runtime(true), 'new');
        } else if (change === 'untrusted') trusted = false;
        else enabled = false;
      }
      return true;
    });
    const app = express();
    registerA2ATransportRoutes(
      app,
      registry,
      { checkRate },
      () => enabled,
      () => sessions.port,
    );
    const response = await request(app)
      .post('/a2a/v1')
      .set({
        ...headers,
        authorization: `Bearer ${secret}`,
        'A2A-Version': '1.0',
      })
      .send({
        jsonrpc: '2.0',
        id: 1,
        method: 'SendMessage',
        params: {
          message: {
            role: 'ROLE_USER',
            messageId: 'msg-removed',
            parts: [{ text: 'Do not admit stale work.' }],
          },
        },
      });
    expect(response.body.error).toBeDefined();
    expect(sessions.sessions).toEqual([]);
    expect(sessions.posts).toEqual([]);
  },
);

// 【補足】sessionPortFor を渡さないときにルートが自前で作る既定のセッションポートを検証する。
// 実際のセッションエージェントのオーケストレーター（ensureSessionAgentOrchestrator）を偽ブリッジ・偽アダプターで
// 起動し、トランスクリプト（JSONL ファイル）の読み書きがワークスペース固有のディレクトリで行われるかを確かめる。
describe('the default session port factory', () => {
  it('reads replies from, and discards sessions under, the runtime session dir', async () => {
    // A workspace whose own session runtime dir is NOT the ambient default,
    // so reading the ambient dir would silently miss its transcripts.
    // 独自のセッションランタイムディレクトリが周囲の既定値（ambient default）と異なるワークスペースを用意する。
    // こうしておけば、もし既定ディレクトリを読んでしまう実装だと、トランスクリプトを黙って見落とすことになる。
    const projectRoot = path.join(runtimeDir, 'default-port-ws');
    const sessionRuntimeDir = path.join(runtimeDir, 'default-port-runtime');
    await updateWorkspaceAgents(projectRoot, () => [
      {
        id: 'ag_lead',
        name: 'lead',
        createdAt: 1,
        execution: { mode: 'local', provider: 'claude' },
      },
    ]);
    const transcripts = new SessionService(projectRoot, {
      runtimeBaseDir: sessionRuntimeDir,
    });
    const spawned: string[] = [];
    /** Track the transcript chain per session, as a transcript would grow. （トランスクリプトが伸びるのと同じように、セッションごとのレコード連鎖を追跡する） */
    // 【補足】トランスクリプトの各レコードは parentUuid で直前のレコードを指す連結リスト構造なので、
    // 末尾の uuid を覚えておき、次に追記するレコードの parentUuid に使う。
    const chains = new Map<string, string[]>();
    const fakes = {
      spawnOrAttach: async () => {
        const sessionId = randomUUID();
        spawned.push(sessionId);
        // A spawned session's transcript exists before any agent record.
        // 起動されたセッションのトランスクリプトは、エージェントのレコードより前から存在する。
        await fs.mkdir(
          path.dirname(transcripts.getSessionTranscriptPath(sessionId)),
          { recursive: true },
        );
        await fs.appendFile(
          transcripts.getSessionTranscriptPath(sessionId),
          `${JSON.stringify({
            uuid: 'seed-0',
            parentUuid: null,
            sessionId,
            cwd: projectRoot,
            timestamp: new Date().toISOString(),
            type: 'system',
          })}\n`,
        );
        chains.set(sessionId, ['seed-0']);
        return { sessionId, workspaceCwd: projectRoot, attached: false };
      },
      updateSessionMetadata: () => ({}),
      killSession: async () => true,
      resumeSession: async () => ({}),
      // The ACP child's side: every external record lands in the workspace's
      // own session transcripts, durably, before the answer.
      // ACP 子プロセス側の振る舞いを模擬する: すべての外部レコードは、応答を返す前に
      // ワークスペース自身のセッショントランスクリプトへ永続的に書き込まれる。
      appendExternalRecord: async (
        sessionId: string,
        record: {
          kind: string;
          modelText: string;
          payload: unknown;
          recordKey: string;
        },
      ) => {
        const chain = chains.get(sessionId)!;
        const uuid = `rec-${chain.length}`;
        await fs.appendFile(
          transcripts.getSessionTranscriptPath(sessionId),
          `${JSON.stringify({
            uuid,
            parentUuid: chain[chain.length - 1] ?? null,
            sessionId,
            cwd: projectRoot,
            timestamp: new Date().toISOString(),
            type: 'user',
            subtype: record.kind,
            message: { role: 'user', parts: [{ text: record.modelText }] },
            systemPayload: record.payload,
            externalRecordKey: record.recordKey,
          })}\n`,
        );
        chain.push(uuid);
        return { sessionId, recordId: uuid, created: true };
      },
    };
    const appendExternalRecord = vi.fn(fakes.appendExternalRecord);
    const bridge = {
      ...fakes,
      appendExternalRecord,
    } as unknown as SessionAgentBridge;
    const runtime = {
      workspaceId: 'primary',
      workspaceCwd: projectRoot,
      sessionRuntimeBaseDir: sessionRuntimeDir,
      primary: true,
      trusted: true,
      bridge,
    } as WorkspaceRuntime;
    // 【補足】オーケストレーターを偽ブリッジで起動する。getAdapter が返すアダプターは即座に
    // 'completed'（本文 'The painted session dir.'）で解決し、中断シグナル（AbortSignal）が来れば 'cancelled' を返す。
    // startTimers: false で定期タイマーを止め、recordWatchMs を短くしてテストを速くしている。
    ensureSessionAgentOrchestrator({
      workspaceCwd: projectRoot,
      bridge,
      hub: new SessionAgentEventHub(0),
      chainLimit: () => 0,
      loadRecords: async () => [],
      getAdapter: (program) => ({
        program,
        runTurn: (input) =>
          new Promise<AgentAdapterTurnResult>((resolve) => {
            input.signal.addEventListener(
              'abort',
              () => resolve({ status: 'cancelled', outputText: '' }),
              { once: true },
            );
            resolve({
              status: 'completed',
              outputText: 'The painted session dir.',
            });
          }),
      }),
      startTimers: false,
      recordWatchMs: 5,
    });
    const app = express();
    // No factory argument: the transport's own default is under test.
    // ファクトリー引数を渡さない: ここで検証しているのはトランスポート自身の既定実装。
    registerA2ATransportRoutes(
      app,
      createWorkspaceRegistry([runtime]),
      undefined,
      undefined,
    );
    const grants = {
      share_1: await issueA2AGrant(projectRoot, {
        callerId: 'share_1',
        agentId: 'ag_lead',
      }),
      share_2: await issueA2AGrant(projectRoot, {
        callerId: 'share_2',
        agentId: 'ag_lead',
      }),
    };
    const call = (
      callerId: 'share_1' | 'share_2',
      method: string,
      params: unknown,
    ) =>
      request(app)
        .post('/a2a/v1')
        .set({
          'x-qwen-workspace-id': 'primary',
          'x-qwen-agent-id': 'ag_lead',
          authorization: `Bearer ${grants[callerId].secret}`,
          'x-qwen-caller-id': callerId,
          'A2A-Version': '1.0',
        })
        .send({ jsonrpc: '2.0', id: 1, method, params });

    try {
      const sent = await call('share_1', 'SendMessage', {
        message: {
          role: 'ROLE_USER',
          messageId: 'msg-1',
          parts: [{ text: 'Which dir does the transcript live in?' }],
        },
      });
      expect(sent.body.error).toBeUndefined();
      const taskId = sent.body.result.task.id as string;
      const contextId = sent.body.result.task.contextId as string;

      // COMPLETED with the answer only if the default factory reads the
      // reply record from THIS workspace's session runtime dir.
      // 既定ファクトリーが「このワークスペースの」セッションランタイムディレクトリから返信レコードを
      // 読む場合に限り、回答付きの COMPLETED になる。
      // 【補足】エージェント実行は非同期に進むため、vi.waitFor で条件が満たされるまで（最大 5 秒）ポーリングする。
      await vi.waitFor(
        async () => {
          const polled = await call('share_1', 'GetTask', { id: taskId });
          expect(polled.body.result).toMatchObject({
            id: taskId,
            contextId,
            status: { state: 'TASK_STATE_COMPLETED' },
          });
          expect(JSON.stringify(polled.body.result.artifacts)).toContain(
            'The painted session dir.',
          );
        },
        { timeout: 5_000 },
      );

      // A session created for a refused message is discarded from that same
      // dir: its transcript is gone, not merely forgotten.
      // 拒否されたメッセージのために作られたセッションは、同じディレクトリから破棄される:
      // 単に忘れられるのではなく、トランスクリプト自体が消える。
      // 【補足】appendExternalRecord を 1 回だけ失敗させ、メンション投稿が拒否される状況（-32010）を作る。
      appendExternalRecord.mockRejectedValueOnce(
        new Error('managed_session_unsupported'),
      );
      const refused = await call('share_2', 'SendMessage', {
        message: {
          role: 'ROLE_USER',
          messageId: 'msg-2',
          parts: [{ text: 'This mention is refused.' }],
        },
      });
      expect(refused.body.error).toMatchObject({ code: -32010 });
      expect(spawned).toHaveLength(2);
      expect(await transcripts.getSessionLocation(spawned[1]!)).toBeUndefined();
      // The completed task's session is untouched: only the discarded one
      // was removed.
      // 完了済みタスクのセッションには手が付けられていない: 削除されたのは破棄対象のものだけ。
      expect(await transcripts.getSessionLocation(contextId)).toBeDefined();
    } finally {
      await disposeSessionAgentOrchestrator(projectRoot);
    }
  });
});
