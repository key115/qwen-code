/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 検索用 MCP サーバー（mcp.ts の createMem0McpServer）のテスト。
// 実際のネットワークや子プロセスは使わず、MCP SDK の InMemoryTransport（メモリ上で直結した
// クライアント/サーバーのペア）で本物の MCP クライアントから context_search を呼び出す。
// 検索処理（SearchProvider）はモック関数に差し替え、MCP 層の責務だけを検証する:
//   - 公開ツールが context_search 1 つだけで、入力スキーマが厳格（余分なプロパティ禁止）
//   - 共通契約（External Context Profile v1）のテストベクトルに入出力スキーマが合致する
//   - クエリの正規化、エラー時の情報秘匿、キャンセル・タイムアウトの伝播

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { readFile } from 'node:fs/promises';
import { Ajv } from 'ajv';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMem0McpServer } from './mcp.js';
import { parseInstanceConfig } from './schemas.js';
import type { SearchProvider } from './types.js';

// 【補足】各テストで接続したクライアント/サーバーの後片付け関数を溜め、afterEach でまとめて閉じる。
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('Mem0 External Context MCP server', () => {
  // 【補足】ツール一覧に context_search だけがあり、destructiveHint=false（破壊的操作ではない）、
  // 入力スキーマに endpoint/scope/preset が無い（= モデルが接続先や検索範囲を選べない）ことを確認する。
  it('exposes only the strict External Context Profile v1 search tool', async () => {
    const client = await connect(vi.fn().mockResolvedValue([]));
    const tools = await client.listTools();

    expect(tools.tools.map((tool) => tool.name)).toEqual(['context_search']);
    expect(tools.tools[0]?.annotations).toMatchObject({
      destructiveHint: false,
    });
    expect(tools.tools[0]?.annotations?.readOnlyHint).toBeUndefined();
    expect(tools.tools[0]?.inputSchema).toHaveProperty(
      'additionalProperties',
      false,
    );
    expect(tools.tools[0]?.inputSchema).not.toHaveProperty(
      'properties.endpoint',
    );
    expect(tools.tools[0]?.inputSchema).not.toHaveProperty('properties.scope');
    expect(tools.tools[0]?.inputSchema).not.toHaveProperty('properties.preset');
  });

  // 【補足】integrations/external-context/contracts/v1/test-vectors.json にある共通テストベクトル
  // （有効/無効な入力・出力の例）を、ツールが公開する JSON Schema に Ajv（JSON Schema 検証ライブラリ）で
  // 当てて、すべて期待どおり有効/無効と判定されることを確認する。他の実装と同じ契約を守るためのテスト。
  // name を一緒に比較しているのは、失敗時にどのベクトルで落ちたか分かるようにするため。
  it('matches the shared Profile v1 contract vectors', async () => {
    const client = await connect(vi.fn().mockResolvedValue([]));
    const tool = (await client.listTools()).tools[0];
    const ajv = new Ajv({ allErrors: true, strict: true });
    const validateInput = ajv.compile(tool?.inputSchema ?? false);
    const validateOutput = ajv.compile(tool?.outputSchema ?? false);
    const vectors = JSON.parse(
      await readFile(
        new URL(
          '../../external-context/contracts/v1/test-vectors.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as ProfileVectors;

    for (const vector of vectors.validInputs) {
      expect({ name: vector.name, valid: validateInput(vector.value) }).toEqual(
        { name: vector.name, valid: true },
      );
    }
    for (const vector of vectors.invalidInputs) {
      expect({ name: vector.name, valid: validateInput(vector.value) }).toEqual(
        { name: vector.name, valid: false },
      );
    }
    for (const vector of vectors.validOutputs) {
      expect({
        name: vector.name,
        valid: validateOutput(vector.value),
      }).toEqual({ name: vector.name, valid: true });
    }
    for (const vector of vectors.invalidOutputs) {
      expect({
        name: vector.name,
        valid: validateOutput(vector.value),
      }).toEqual({ name: vector.name, valid: false });
    }
  });

  // 【補足】クエリの前後空白・改行が正規化（'deployment policy'）されて検索に渡ること、
  // 結果テキスト内の `<` `>` が \u003c / \u003e にエスケープされること（HTML/タグ風の内容が
  // プロンプト上で指示のように見えるのを防ぐ）、text と structuredContent が同じ内容であることを確認する。
  it('normalizes only the query and returns structured untrusted context', async () => {
    const search = vi
      .fn<SearchProvider>()
      .mockResolvedValue([{ id: 'memory-1', content: '<policy>' }]);
    const client = await connect(search);

    const result = await client.callTool({
      name: 'context_search',
      arguments: { query: '  deployment\n policy ' },
    });

    expect(search).toHaveBeenCalledWith({
      query: 'deployment policy',
      signal: expect.any(AbortSignal),
    });
    expect(result.isError).not.toBe(true);
    const content = result.content as Array<{ type: string; text?: string }>;
    const text = content[0];
    expect(text).toMatchObject({ type: 'text' });
    expect(text?.type === 'text' ? text.text : '').toContain(
      '\\u003cpolicy\\u003e',
    );
    expect(result.structuredContent).toEqual(
      JSON.parse(text?.type === 'text' ? (text.text ?? '{}') : '{}'),
    );
  });

  // 【補足】モデルが endpoint などスキーマ外の引数を付けたらエラーにし、検索処理を一切呼ばないことを確認する。
  it('rejects model-selected configuration before calling the provider', async () => {
    const search = vi.fn<SearchProvider>().mockResolvedValue([]);
    const client = await connect(search);

    const result = await client.callTool({
      name: 'context_search',
      arguments: {
        query: 'deployment policy',
        endpoint: 'https://model-selected.example.com',
      },
    });

    expect(result.isError).toBe(true);
    expect(search).not.toHaveBeenCalled();
  });

  // 【補足】検索処理の例外メッセージ（URL・token・クエリを含む）を結果に出さず、
  // 固定文言 'External context search failed.' だけを返すことを確認する。
  it('returns a stable redacted provider error', async () => {
    const search = vi
      .fn<SearchProvider>()
      .mockRejectedValue(
        new Error(
          'https://secret.example.com token=secret query=deployment policy',
        ),
      );
    const client = await connect(search);

    const result = await client.callTool({
      name: 'context_search',
      arguments: { query: 'deployment policy' },
    });
    const serialized = JSON.stringify(result);

    expect(result.isError).toBe(true);
    expect(serialized).toContain('External context search failed.');
    expect(serialized).not.toContain('secret.example.com');
    expect(serialized).not.toContain('token=secret');
    expect(serialized).not.toContain('deployment policy');
  });

  // 【補足】MCP クライアント側で AbortController.abort() したとき、その中断が検索処理に渡された
  // AbortSignal まで伝わることを確認する。手順:
  //   1. 検索モックは呼ばれたら started を resolve し、abort されるまで終わらない Promise を返す
  //   2. started を待ってから（= 検索が始まってから）クライアントで abort する
  //   3. callTool が reject され、検索側の signal も aborted になることを確認する
  it('propagates client cancellation to the provider request', async () => {
    let providerSignal: AbortSignal | undefined;
    let notifyStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const search = vi.fn<SearchProvider>(
      ({ signal }) =>
        new Promise<never>((_resolve, reject) => {
          providerSignal = signal;
          notifyStarted?.();
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        }),
    );
    const client = await connect(search);
    const controller = new AbortController();

    const result = client.callTool(
      {
        name: 'context_search',
        arguments: { query: 'cancel this search' },
      },
      undefined,
      { signal: controller.signal },
    );
    await started;
    controller.abort();

    await expect(result).rejects.toThrow();
    await vi.waitFor(() => expect(providerSignal?.aborted).toBe(true));
  });

  // 【補足】インスタンス設定の timeoutMs（ここでは 100ms）を超えたら検索を中断し、
  // 固定のエラー文言だけを返すことを確認する（応答しない外部サービスでエージェントが止まらないように）。
  it('returns a bounded error when the provider timeout aborts the search', async () => {
    let providerSignal: AbortSignal | undefined;
    const search = vi.fn<SearchProvider>(
      ({ signal }) =>
        new Promise<never>((_resolve, reject) => {
          providerSignal = signal;
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        }),
    );
    const client = await connect(search, 100);

    const result = await client.callTool({
      name: 'context_search',
      arguments: { query: 'time out this search' },
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: 'text', text: 'External context search failed.' },
    ]);
    expect(providerSignal?.aborted).toBe(true);
  });
});

// 【補足】テスト用に MCP サーバーとクライアントを InMemoryTransport で接続して、クライアントを返す。
// インスタンス設定は合成値（example.com 等）で、timeoutMs だけテストから変えられる。
async function connect(
  search: SearchProvider,
  timeoutMs = 5000,
): Promise<Client> {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const server = createMem0McpServer({
    instance: parseInstanceConfig({
      schemaVersion: 2,
      dialectPath: '/administrator/synthetic-v1.dialect.json',
      endpoint: { origin: 'https://memory.example.com' },
      credentialEnv: 'SYNTHETIC_MEMORY_TOKEN',
      scope: {},
      timeoutMs,
    }),
    search,
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

// 【補足】test-vectors.json の構造（名前付きの入出力サンプル）。
interface ProfileVector {
  name: string;
  value: unknown;
}

interface ProfileVectors {
  validInputs: ProfileVector[];
  invalidInputs: ProfileVector[];
  validOutputs: ProfileVector[];
  invalidOutputs: ProfileVector[];
}
