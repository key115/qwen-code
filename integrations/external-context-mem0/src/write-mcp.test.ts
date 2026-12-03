/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 書き込み用 MCP サーバー（write-mcp.ts の createMem0WriteMcpServer）のテスト。
// 書き込みツール context_remember は、モデルが記憶させたい内容（content）だけを受け取り、
// 保存先・ユーザー ID・メタデータなどは管理者設定で固定する設計。ここでは
// 実際の保存処理（RememberProvider）をモックにし、InMemoryTransport 経由の本物の MCP クライアントで
// 「受け付ける入力の厳格さ」「結果の返し方」「秘密情報の秘匿」「キャンセル時の挙動」を検証する。

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMem0WriteMcpServer } from './write-mcp.js';
import type { RememberProvider, RememberResult } from './types.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

// 【補足】書き込み MCP サーバーとテスト用クライアントをメモリ上で接続して返す。
async function connect(remember: RememberProvider) {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const server = createMem0WriteMcpServer(remember);
  const client = new Client({ name: 'write-test', version: '1' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

describe('Mem0 writer MCP', () => {
  // 【補足】公開ツールは context_remember だけで、入力は content のみ（余分なプロパティ禁止）。
  // アノテーションは「読み取り専用ではない・冪等（idempotent）ではない（2 回呼ぶと 2 件保存されうる）・
  // 破壊的ではない・外部世界に作用する（openWorld）」であることを確認する。
  it('exposes only strict content-only non-idempotent remember', async () => {
    const client = await connect(vi.fn());
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['context_remember']);
    expect(tools[0]?.inputSchema['additionalProperties']).toBe(false);
    expect(Object.keys(tools[0]?.inputSchema.properties ?? {})).toEqual([
      'content',
    ]);
    expect(tools[0]?.annotations).toEqual({
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: false,
      openWorldHint: true,
    });
  });

  // 【補足】モデルが保存範囲や ID などを指定しようとしたら拒否し、保存処理を呼ばないことを確認する。
  it.each(['scope', 'userId', 'endpoint', 'metadata', 'infer', 'memoryId'])(
    'rejects model-selected %s',
    async (field) => {
      const remember = vi.fn<RememberProvider>();
      const client = await connect(remember);
      const result = await client.callTool({
        name: 'context_remember',
        arguments: { content: 'save this', [field]: 'override' },
      });
      expect(result.isError).toBe(true);
      expect(remember).not.toHaveBeenCalled();
    },
  );

  // 【補足】不正な content はローカルで拒否する: 空文字、空白のみ、制御文字・双方向制御文字（U+202E）のみ、
  // 対になっていないサロゲート（'\ud800'、不正な UTF-16）、4000 文字超。外部サービスに送る前に弾くこと、
  // 結果の status が 'failed' になることを確認する。
  it.each(['', ' \n', '\u0000\u202e', '\ud800', 'x'.repeat(4001)])(
    'rejects invalid content locally',
    async (content) => {
      const remember = vi.fn<RememberProvider>();
      const client = await connect(remember);
      const result = await client.callTool({
        name: 'context_remember',
        arguments: { content },
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ status: 'failed' });
      expect(remember).not.toHaveBeenCalled();
    },
  );

  // 【補足】保存処理の 4 種類の結果（stored / accepted / failed / unknown）ごとに:
  //   - content が加工されず（前後空白・改行・絵文字・制御文字を含めて）そのまま渡されること
  //   - failed/unknown のときだけ isError=true になること
  //   - 結果に content 自体（'keep'）を含めないこと（応答に記憶内容を繰り返さない）
  //   - text が structuredContent の JSON 文字列と一致すること
  // を確認する。
  it.each<RememberResult>([
    { status: 'stored', memoryId: 'record-1' },
    { status: 'accepted', providerOperationId: 'operation-1' },
    { status: 'failed' },
    { status: 'unknown' },
  ])(
    'preserves exact content and reports $status with fixed text',
    async (outcome) => {
      const remember = vi.fn<RememberProvider>().mockResolvedValue(outcome);
      const client = await connect(remember);
      const content = '  keep\n中文 😀 "quote"\t\u202e  ';
      const result = await client.callTool({
        name: 'context_remember',
        arguments: { content },
      });
      expect(remember).toHaveBeenCalledExactlyOnceWith({
        content,
        signal: expect.any(AbortSignal),
      });
      expect(result.isError).toBe(
        outcome.status === 'failed' || outcome.status === 'unknown',
      );
      expect(result.structuredContent).toMatchObject(outcome);
      expect(JSON.stringify(result)).not.toContain('keep');
      const text = (result.content as Array<{ type: string; text: string }>)[0]!
        .text;
      expect(JSON.parse(text)).toEqual(result.structuredContent);
    },
  );

  // 【補足】保存処理が想定外の例外を投げたら、成否不明（unknown）として返し、例外メッセージ中の秘密を出さない。
  it('redacts unexpected provider errors as unknown', async () => {
    const client = await connect(
      vi
        .fn<RememberProvider>()
        .mockRejectedValue(
          new Error('secret-token https://private.example.com'),
        ),
    );
    const result = await client.callTool({
      name: 'context_remember',
      arguments: { content: 'save' },
    });
    expect(result.structuredContent).toMatchObject({ status: 'unknown' });
    expect(JSON.stringify(result)).not.toMatch(/secret-token|private.example/);
  });

  // 【補足】クライアントのキャンセルが保存処理の AbortSignal に伝わり、かつ再試行などで
  // 2 回目の書き込みが始まらない（呼び出しは 1 回だけ）ことを確認する。書き込みは冪等でないため、
  // 勝手な再実行は重複保存につながる。`void pending.catch(...)` は未処理の reject 警告を抑えるため。
  it('forwards cancellation without initiating another write', async () => {
    let signal: AbortSignal | undefined;
    const remember = vi.fn<RememberProvider>(({ signal: incoming }) => {
      signal = incoming;
      return new Promise((resolve) =>
        incoming.addEventListener(
          'abort',
          () => resolve({ status: 'unknown' }),
          { once: true },
        ),
      );
    });
    const client = await connect(remember);
    const controller = new AbortController();
    const pending = client.callTool(
      { name: 'context_remember', arguments: { content: 'save' } },
      undefined,
      { signal: controller.signal },
    );
    void pending.catch(() => undefined);
    await vi.waitFor(() => expect(remember).toHaveBeenCalledOnce());
    controller.abort();
    await expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    expect(remember).toHaveBeenCalledOnce();
  });
});
