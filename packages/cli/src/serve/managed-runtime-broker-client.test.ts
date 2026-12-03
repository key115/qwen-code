/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-runtime-broker-client.ts の ManagedRuntimeBrokerClient
// （Harness から Managed Runtime ブローカーの内部 HTTP API を呼ぶクライアント）のテスト。
// 実ネットワークは使わず、コンストラクタに注入する fetch を vi.fn() のモックに差し替えて、
// 「送るリクエストの URL・ヘッダー・本文」と「応答の検証・再試行の挙動」を確認する。
// クライアントは managed-runtime-protocol.ts から使われ、リモート実行環境での
// ツール実行（prepare/start/get/release）の要となる。

import { describe, expect, it, vi } from 'vitest';
import type { ManagedToolInvocationReference } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import { ManagedRuntimeBrokerClient } from './managed-runtime-broker-client.js';

// 【補足】テスト用の固定 ID とツール呼び出し参照（reference）。harnessSessionId は Harness 側、
// runtimeSessionId はランタイム側のセッション ID。応答に同じ ID が入っていないと
// クライアントは「別セッション宛ての応答」とみなして拒否する。
const harnessSessionId = '550e8400-e29b-41d4-a716-446655440301';
const runtimeSessionId = '550e8400-e29b-41d4-a716-446655440302';
const reference: ManagedToolInvocationReference = {
  sessionId: runtimeSessionId,
  promptId: 'turn-1',
  callId: 'tool-1',
  capabilityDigest: 'a'.repeat(64),
  policyRevision: 'policy-1',
  invocationId: 'invocation-1',
  argsDigest: 'b'.repeat(64),
};
const status = {
  state: 'prepared',
  cancelRequested: false,
  lastSeq: 0,
  firstAvailableSeq: 0,
  progressGap: false,
  progress: [],
};

// 【補足】ブローカーの正常応答を組み立てるヘルパー。protocolVersion と両セッション ID の
// 共通エンベロープに、テストごとのフィールドを上書き（スプレッド構文 ...fields）で足す。
// Response.json() は Web 標準 API で、JSON 本文を持つ Response を作る。
function response(fields: Record<string, unknown>): Response {
  return Response.json({
    protocolVersion: 1,
    harnessSessionId,
    runtimeSessionId,
    ...fields,
  });
}

// 【補足】モック fetch を注入したクライアントを作る。トークン 'secret' は Authorization ヘッダーに載る。
function client(fetchImpl: typeof fetch): ManagedRuntimeBrokerClient {
  return new ManagedRuntimeBrokerClient({
    baseUrl: 'http://127.0.0.1:8080',
    token: 'secret',
    fetch: fetchImpl,
  });
}

describe('ManagedRuntimeBrokerClient', () => {
  // 【補足】acquire() は Harness のセッション ID だけでブローカーにセッション確保を依頼し、
  // tenantId/workspaceId/workspaceCwd といったワークスペース側の申告は送らないことを検証する。
  // ワークスペースの所属はブローカー側が Harness の身元から決めるべきで、
  // クライアントが自己申告した値を信用させないため（なりすまし防止）。
  it('acquires using the Harness identity without forwarding workspace claims', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      response({ acquired: true }),
    );
    await client(fetchImpl).acquire(
      {
        protocolVersion: 1,
        tenantId: 'tenant',
        workspaceId: 'workspace',
        workspaceCwd: '/workspace',
        sessionId: runtimeSessionId,
        turnKind: 'bootstrap',
      },
      harnessSessionId,
      new AbortController().signal,
    );
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe(
      'http://127.0.0.1:8080/internal/runtime-broker/v1/tool-sessions:acquire',
    );
    expect(init?.headers).toEqual({
      authorization: 'Bearer secret',
      'content-type': 'application/json',
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      protocolVersion: 1,
      requestId: expect.any(String),
      harnessSessionId,
      runtimeSessionId,
      turnKind: 'bootstrap',
    });
  });

  // 【補足】prepareExecution() の 1 回目が通信エラー（TypeError）で失敗したら、
  // まったく同じ本文（同じ冪等キー idempotencyKey）で 1 回だけ再送することを検証する。
  // 冪等キーが同じなので、1 回目が実はブローカーに届いていても二重予約にならない。
  // mockRejectedValueOnce / mockResolvedValueOnce で「1 回目は失敗、2 回目は成功」を再現している。
  it('retries an interrupted reservation with the same idempotency identity', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('connection closed'))
      .mockResolvedValueOnce(
        response({ executionCallId: 'execution-1', status }),
      );
    const result = await client(fetchImpl).prepareExecution(
      runtimeSessionId,
      harnessSessionId,
      reference,
      new AbortController().signal,
    );
    expect(result).toEqual({ executionCallId: 'execution-1', status });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1][1]?.body).toBe(
      fetchImpl.mock.calls[0][1]?.body,
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toMatchObject({
      idempotencyKey: expect.stringMatching(/^[0-9a-f]{64}$/u),
      reference,
    });
  });

  // 【補足】ブローカーが 503 でも retryable: false（恒久的な失敗）と明示した場合は再送しないこと、
  // そしてブローカーの error 文言がそのまま例外メッセージになることを検証する。
  it('does not retry a reservation the Broker declared permanent', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json(
        {
          code: 'runtime_admission_closed',
          error: 'Closed.',
          retryable: false,
        },
        { status: 503 },
      ),
    );
    await expect(
      client(fetchImpl).prepareExecution(
        runtimeSessionId,
        harnessSessionId,
        reference,
        new AbortController().signal,
      ),
    ).rejects.toThrow('Closed.');
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  // 【補足】応答の runtimeSessionId が要求と異なる場合に「identity changed」で拒否することを検証する。
  // 取り違えた応答（他セッションの実行状態）を自分のものとして扱わないための防御。
  it('rejects a response from another runtime Session', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      response({
        runtimeSessionId: 'another-session',
        executionCallId: 'execution-1',
        status,
      }),
    );
    await expect(
      client(fetchImpl).getExecution(
        runtimeSessionId,
        harnessSessionId,
        'execution-1',
        undefined,
        new AbortController().signal,
      ),
    ).rejects.toThrow('response identity changed');
  });

  // 【補足】release() は応答に released: true が明示されているときだけ true を返す。
  // フィールドが無い応答（{}）は「解放されたかどうか不明」なので false になることを検証する。
  it('requires an explicit release acknowledgement', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => response({}));
    await expect(
      client(fetchImpl).release(
        runtimeSessionId,
        harnessSessionId,
        new AbortController().signal,
      ),
    ).resolves.toBe(false);
  });
});
