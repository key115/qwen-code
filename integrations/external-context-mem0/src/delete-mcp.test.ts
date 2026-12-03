/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 削除用 MCP サーバー（delete-mcp.ts の createMem0DeleteMcpServer）の契約テスト。
// 削除は取り返しがつかないので、2 段階の安全な手順を強制する設計になっている:
//   1. context_get で削除対象レコードの本文を読み、モデル（とユーザー）が確認する
//   2. context_forget に memoryId と「確認した本文（expectedContent）」を渡す。
//      実際の本文が期待と一致したときだけ削除する（間に内容が変わっていれば target_changed で中止）
// 実際の HTTP 処理（DeleteProvider の get/forget）はモックにし、InMemoryTransport 経由の本物の
// MCP クライアントで、入力検証・結果表示・情報秘匿・キャンセル時に再試行しないことを検証する。

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMem0DeleteMcpServer } from './delete-mcp.js';
import type { DeleteProvider, ForgetResult } from './types.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});
// 【補足】削除 MCP サーバーとテスト用クライアントをメモリ上で接続して返す。
async function connect(provider: DeleteProvider) {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const server = createMem0DeleteMcpServer(provider);
  const client = new Client({ name: 'delete-test', version: '1' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  return client;
}
// 【補足】get（読み取り）と forget（削除）をそれぞれモック関数にした DeleteProvider を作る。
const provider = () => ({
  get: vi.fn<DeleteProvider['get']>(),
  forget: vi.fn<DeleteProvider['forget']>(),
});
// 【補足】context_forget の標準引数。expectedContent は前後空白・改行・中国語・絵文字・双方向制御文字
// （U+202E）・タブを含め、「一字一句そのまま」渡されるかを確認できるようにしている。
const args = {
  memoryId: 'record-1',
  expectedContent: '  exact\n中文😀\u202e\t  ',
};

describe('Mem0 deletion MCP contract', () => {
  // 【補足】公開ツールが context_get（読み取り専用・冪等・非破壊）と context_forget（破壊的・非冪等）の
  // 2 つだけで、入力プロパティが限定され余分なプロパティを禁止していることを確認する。
  // destructiveHint=true / idempotentHint=false により、クライアント側が確認なしに再実行しない前提を示す。
  it('exposes exactly two strict tools and prohibits destructive replay', async () => {
    const client = await connect(provider());
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      'context_get',
      'context_forget',
    ]);
    expect(Object.keys(tools[0]?.inputSchema.properties ?? {})).toEqual([
      'memoryId',
    ]);
    expect(Object.keys(tools[1]?.inputSchema.properties ?? {})).toEqual([
      'memoryId',
      'expectedContent',
    ]);
    expect(
      tools.every((tool) => tool.inputSchema['additionalProperties'] === false),
    ).toBe(true);
    expect(tools[0]?.annotations).toEqual({
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: true,
    });
    expect(tools[1]?.annotations).toEqual({
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
  });

  // 【補足】モデルが保存範囲・ユーザー・接続先・確認済みフラグ・一括削除条件などを指定しようとしたら、
  // どちらのツールでも拒否し、get/forget を一切呼ばないことを確認する。
  it.each([
    'scope',
    'userId',
    'endpoint',
    'operationId',
    'confirmed',
    'filters',
    'delete_linked',
  ])('rejects model-controlled %s before either provider', async (field) => {
    const target = provider();
    const client = await connect(target);
    for (const name of ['context_get', 'context_forget']) {
      const result = await client.callTool({
        name,
        arguments: {
          ...(name === 'context_get' ? { memoryId: args.memoryId } : args),
          [field]: 'override',
        },
      });
      expect(result.isError).toBe(true);
    }
    expect(target.get).not.toHaveBeenCalled();
    expect(target.forget).not.toHaveBeenCalled();
  });

  // 【補足】危険な ID（'.' や '..' は URL パスに埋め込むとパス走査（path traversal）になりうる、
  // 改行入り、256 文字超）を外部呼び出し前に拒否する。context_forget では
  // status: 'not_deleted', reason: 'invalid_input' として返ることも確認する。
  it.each(['.', '..', 'a\n', 'x'.repeat(257)])(
    'rejects unsafe IDs before provider calls',
    async (memoryId) => {
      const target = provider();
      const client = await connect(target);
      expect(
        (
          await client.callTool({
            name: 'context_get',
            arguments: { memoryId },
          })
        ).isError,
      ).toBe(true);
      expect(
        (
          await client.callTool({
            name: 'context_forget',
            arguments: { ...args, memoryId },
          })
        ).structuredContent,
      ).toMatchObject({ status: 'not_deleted', reason: 'invalid_input' });
      expect(target.get).not.toHaveBeenCalled();
      expect(target.forget).not.toHaveBeenCalled();
    },
  );

  // 【補足】読み取った本文（空文字・空白のみ・絵文字 4000 個も含む）を切り詰めずに
  // untrusted_deletion_target として返し、「信頼できないデータ」である旨の notice を付けること、
  // そしてその本文を expectedContent としてそのまま forget に渡せることを確認する。
  // 一致比較に使うため、ここでは検索結果と違い切り詰めをしてはいけない。
  it.each(['', ' \n', '😀'.repeat(4000)])(
    'returns full untrusted target and forwards exact text including empty',
    async (content) => {
      const target = provider();
      target.get.mockResolvedValue({
        status: 'found',
        memoryId: args.memoryId,
        content,
      });
      target.forget.mockResolvedValue({
        status: 'deleted',
        memoryId: args.memoryId,
      });
      const client = await connect(target);
      const read = await client.callTool({
        name: 'context_get',
        arguments: { memoryId: args.memoryId },
      });
      expect(read.structuredContent).toMatchObject({
        status: 'found',
        untrusted_deletion_target: {
          memoryId: args.memoryId,
          content,
          notice: expect.stringContaining('untrusted data'),
        },
      });
      const result = await client.callTool({
        name: 'context_forget',
        arguments: { ...args, expectedContent: content },
      });
      expect(result.isError).toBe(false);
      expect(target.forget).toHaveBeenCalledExactlyOnceWith({
        memoryId: args.memoryId,
        expectedContent: content,
        signal: expect.any(AbortSignal),
      });
    },
  );

  // 【補足】不正な UTF-16（対になっていないサロゲート）や上限超えの expectedContent は、
  // 削除処理に委譲せず invalid_input として拒否する。
  it.each(['\ud800', '😀'.repeat(4001)])(
    'rejects invalid expected text without delegation',
    async (expectedContent) => {
      const target = provider();
      const client = await connect(target);
      expect(
        (
          await client.callTool({
            name: 'context_forget',
            arguments: { ...args, expectedContent },
          })
        ).structuredContent,
      ).toMatchObject({ status: 'not_deleted', reason: 'invalid_input' });
      expect(target.forget).not.toHaveBeenCalled();
    },
  );

  // 【補足】削除結果 3 種（deleted / not_deleted / unknown）ごとに、構造化結果がそのまま返ること、
  // deleted のときは「HTTP 成功 + 再読込で不在を確認したが、検索インデックスや既存の会話には残りうる」
  // という固定文言を返すこと、deleted 以外は isError=true になること、本文（'中文'）を応答に含めないことを確認する。
  it.each<ForgetResult>([
    { status: 'deleted', memoryId: args.memoryId },
    {
      status: 'not_deleted',
      memoryId: args.memoryId,
      reason: 'target_changed',
    },
    { status: 'unknown', memoryId: args.memoryId },
  ])(
    'renders $status with fixed text and no full-text echo',
    async (outcome) => {
      const target = provider();
      target.forget.mockResolvedValue(outcome);
      const client = await connect(target);
      const result = await client.callTool({
        name: 'context_forget',
        arguments: args,
      });
      expect(result.structuredContent).toMatchObject(outcome);
      if (outcome.status === 'deleted') {
        expect(result.structuredContent).toMatchObject({
          message:
            'The delete request returned a successful HTTP response and a subsequent exact read confirmed absence. Search indexes and existing conversations may still contain the text.',
        });
      }
      expect(result.isError).toBe(outcome.status !== 'deleted');
      expect(JSON.stringify(result)).not.toContain('中文');
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      expect(JSON.parse(text)).toEqual(result.structuredContent);
    },
  );

  // 【補足】想定外の例外は秘匿し、読み取りは failed、削除は unknown（実行されたか分からない）として返す。
  // 削除で「失敗」と断定しないのは、リクエストが相手に届いて削除済みの可能性があるため。
  it('redacts unexpected errors and keeps the deletion outcome unknown', async () => {
    const target = provider();
    target.get.mockRejectedValue(
      new Error('secret https://private.example.com'),
    );
    target.forget.mockRejectedValue(
      new Error('secret https://private.example.com'),
    );
    const client = await connect(target);
    const read = await client.callTool({
      name: 'context_get',
      arguments: { memoryId: args.memoryId },
    });
    const result = await client.callTool({
      name: 'context_forget',
      arguments: args,
    });
    expect(read.structuredContent).toMatchObject({ status: 'failed' });
    expect(result.structuredContent).toMatchObject({ status: 'unknown' });
    expect(JSON.stringify([read, result])).not.toMatch(
      /secret|private.example/,
    );
  });

  // 【補足】キャンセルが forget の AbortSignal に伝わり、削除が再試行されない（1 回だけ）ことを確認する。
  it('forwards cancellation once without retrying', async () => {
    const target = provider();
    let signal: AbortSignal | undefined;
    target.forget.mockImplementation(({ signal: incoming }) => {
      signal = incoming;
      return new Promise((resolve) =>
        incoming.addEventListener(
          'abort',
          () => resolve({ status: 'unknown', memoryId: args.memoryId }),
          { once: true },
        ),
      );
    });
    const client = await connect(target);
    const controller = new AbortController();
    const pending = client.callTool(
      { name: 'context_forget', arguments: args },
      undefined,
      { signal: controller.signal },
    );
    void pending.catch(() => undefined);
    await vi.waitFor(() => expect(target.forget).toHaveBeenCalledOnce());
    controller.abort();
    await expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    expect(target.forget).toHaveBeenCalledOnce();
  });
});
