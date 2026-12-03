/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: runHostedHarnessTextTurn()（packages/cli/src/serve/hosted-harness-model.ts）を
// モックなしの本物の Config・本物の LLM クライアントで動かし、「実際にプロバイダーへ送られる HTTP リクエスト」の
// 中身（システムプロンプト、ツール宣言、メッセージ順序）を検証する統合テスト。
// 本物の LLM の代わりに、ローカルに立てた OpenAI 互換の偽サーバー（node:http）が固定の SSE ストリームを返し、
// 受け取ったリクエスト本文を requests に記録する。ユニットテスト（hosted-harness-model.test.ts）では
// 見えない「プロンプト組み立ての最終結果」を、ワイヤー（通信路）上の形で確認するのが目的。
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runHostedHarnessTextTurn } from './hosted-harness-model.js';

// 【補足】偽サーバーが受け取る OpenAI Chat Completions 形式のリクエスト本文のうち、検証に使う部分だけの型。
interface ModelRequest {
  messages: Array<{ role: string; content: unknown }>;
  tools?: Array<{ function: { name: string } }>;
}

let root: string;
let server: Server;
let requests: ModelRequest[];

// 【補足】各テストの準備:
//   1. 一時ディレクトリ root を作る（設定・ランタイムファイルの置き場。実ユーザーの ~/.qwen を汚さないため）
//   2. OpenAI 互換の偽サーバーを起動する。リクエスト本文を記録し、'HOSTED_PROMPT_OK' を返す
//      ストリーミング応答（Server-Sent Events: `data: {...}\n\n` の繰り返しと最後の `data: [DONE]`）を返す
//   3. ポート 0（OS が空きポートを割り当てる）で listen し、決まったポートから baseUrl を作る
//   4. vi.stubEnv で QWEN_HOME 等の環境変数を一時ディレクトリと偽サーバーに向け、settings.json を書き出して
//      モデルプロバイダー（openai 互換）がこの偽サーバーを使うようにする
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'hosted-prompt-surface-'));
  requests = [];
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [delta, finishReason] of [
      [{ role: 'assistant', content: 'HOSTED_PROMPT_OK' }, null],
      [{}, 'stop'],
    ]) {
      res.write(
        `data: ${JSON.stringify({
          id: 'fixture',
          object: 'chat.completion.chunk',
          created: 0,
          model: 'hosted-prompt-fixture',
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`,
      );
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No address');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  vi.stubEnv('QWEN_HOME', path.join(root, 'config'));
  vi.stubEnv('QWEN_RUNTIME_DIR', path.join(root, 'runtime'));
  vi.stubEnv('OPENAI_API_KEY', 'hosted-prompt-fixture-key');
  vi.stubEnv('OPENAI_BASE_URL', baseUrl);
  vi.stubEnv('OPENAI_MODEL', 'hosted-prompt-fixture');
  vi.stubEnv('QWEN_MODEL', 'hosted-prompt-fixture');
  await mkdir(path.join(root, 'config'));
  await writeFile(
    path.join(root, 'config', 'settings.json'),
    JSON.stringify({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'hosted-prompt-fixture' },
      telemetry: { enabled: false },
      modelProviders: {
        openai: [
          {
            id: 'hosted-prompt-fixture',
            envKey: 'OPENAI_API_KEY',
            baseUrl,
          },
        ],
      },
    }),
  );
});

// 【補足】後始末: モックと環境変数を戻し、偽サーバーの接続を強制的に閉じてから停止し、一時ディレクトリを削除する。
// closeAllConnections() が無いと keep-alive 接続が残って server.close() が終わらないことがある。
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

// 【補足】Hosted 環境でワークスペース側が提供する想定のツール 5 種。glob / grep_search / agent は含まない点が検証の鍵。
const hostedTools = [
  'read_file',
  'write_file',
  'edit',
  'run_shell_command',
  'monitor',
];

// 【補足】1 ターンを実行し、偽サーバーが受け取ったリクエスト（wire）とシステムプロンプト文字列（system）を返すヘルパー。
// toolNames を渡すとツール付きターン（toolTurn の declarations がそのツール一覧を返す。実行はされない想定なので
// execute は例外を投げる）、省略するとツールなしターンになる。
// 共通の検証: エージェント指示が既定のシステムプロンプト本文の後ろ（先頭 100 文字より後）にあり、
// ワークスペースのコンテキストがさらにその後ろにあること。
async function request(toolNames?: string[]) {
  const result = await runHostedHarnessTextTurn({
    sessionId: randomUUID(),
    cwd: root,
    history: [],
    prompt: 'hello',
    promptId: randomUUID(),
    signal: AbortSignal.timeout(15_000),
    agentInstructions: 'HOSTED_AGENT_INSTRUCTIONS',
    workspaceContext: { read: () => 'HOSTED_WORKSPACE_CONTEXT' },
    ...(toolNames
      ? {
          toolTurn: {
            declarations: async () =>
              toolNames.map((name) => ({
                name,
                description: `Fixture ${name}`,
                parametersJsonSchema: { type: 'object', properties: {} },
              })),
            execute: async () => {
              throw new Error('Unexpected tool invocation');
            },
            consumeResults: async () => undefined,
            setPromptHookRunner: () => undefined,
          },
        }
      : {}),
  });
  expect(result.text).toBe('HOSTED_PROMPT_OK');
  expect(requests).toHaveLength(1);
  const wire = requests[0]!;
  const system = JSON.stringify(
    wire.messages.find((message) => message.role === 'system')?.content,
  );
  expect(system.indexOf('HOSTED_AGENT_INSTRUCTIONS')).toBeGreaterThan(100);
  expect(system.indexOf('HOSTED_WORKSPACE_CONTEXT')).toBeGreaterThan(
    system.indexOf('HOSTED_AGENT_INSTRUCTIONS'),
  );
  return { wire, system };
}

// 【補足】システムプロンプト内のツール別の案内文（read_file の使い方、Monitor の説明など）が、実際に宣言された
// 5 つのツールに合わせて絞り込まれることを検証する。宣言されていない glob / grep_search / agent の案内や
// `[tool_call: ...]` 形式の使用例が残っていると、モデルが存在しないツールを呼ぼうとしてしまう。
// expect.soft は失敗してもテストを即中断せず、すべてのアサーション結果をまとめて報告する。
it('uses the five Hosted declarations to filter the prompt sent to the model', async () => {
  const { wire, system } = await request(hostedTools);
  expect(wire.tools?.map((tool) => tool.function.name)).toEqual(hostedTools);
  expect
    .soft(system.includes("To read files use 'read_file'"), 'read guidance')
    .toBe(true);
  expect
    .soft(system.includes('**Monitor Processes:**'), 'monitor guidance')
    .toBe(true);
  expect
    .soft(
      system.includes("To search for files use 'glob'"),
      'unavailable glob guidance',
    )
    .toBe(false);
  expect
    .soft(
      system.includes("To search the content of files, use 'grep_search'"),
      'unavailable grep guidance',
    )
    .toBe(false);
  expect
    .soft(
      system.includes('**Subagent Delegation:**'),
      'unavailable agent guidance',
    )
    .toBe(false);
  expect
    .soft(
      /\[tool_call:\s*(?:glob|grep_search|agent)\b/.test(system),
      'unavailable tool examples',
    )
    .toBe(false);
});

// 【補足】ツールなしのリクエストでは、ツール宣言が空であり、ツール別の案内文やツール呼び出しの例が
// システムプロンプトに一切含まれないことを検証する。
it('omits tool-specific guidance and worked calls from a no-tool request', async () => {
  const { wire, system } = await request();
  expect(wire.tools ?? []).toEqual([]);
  expect
    .soft(
      system.includes("To read files use 'read_file'"),
      'unavailable read guidance',
    )
    .toBe(false);
  expect
    .soft(
      system.includes('**Background Processes:**'),
      'unavailable shell guidance',
    )
    .toBe(false);
  expect
    .soft(
      system.includes('**Subagent Delegation:**'),
      'unavailable agent guidance',
    )
    .toBe(false);
  expect
    .soft(/\[tool_call:/.test(system), 'tool examples with no declarations')
    .toBe(false);
});

// 【補足】ターン途中のキュー（userMessages.claim）に溜まったガイダンスとその添付ファイル本文が、
// 実際のプロバイダーリクエストに 元のプロンプト → 1 件目 → その添付 → 2 件目 の順（FIFO）で入り、
// commit もその順で行われることを検証する。
it('includes queued text and pinned files in the actual provider request in FIFO order', async () => {
  const file = { text: 'QUEUED_FILE_BODY' };
  const commit = vi.fn().mockResolvedValue(undefined);
  const claim = vi
    .fn()
    .mockResolvedValueOnce([
      {
        id: 'umsg_first:1',
        text: 'QUEUED_FIRST',
        parts: [{ text: 'QUEUED_FIRST' }, file],
        attachments: [file],
      },
      {
        id: 'umsg_second:1',
        text: 'QUEUED_SECOND',
        parts: [{ text: 'QUEUED_SECOND' }],
      },
    ])
    .mockResolvedValue([]);
  await runHostedHarnessTextTurn({
    sessionId: randomUUID(),
    cwd: root,
    history: [],
    prompt: 'QUEUED_ORIGINAL',
    promptId: randomUUID(),
    signal: AbortSignal.timeout(15_000),
    userMessages: { claim, commit, commitAssistant: vi.fn() },
  });
  expect(requests).toHaveLength(1);
  const wire = JSON.stringify(requests[0].messages);
  expect(wire.indexOf('QUEUED_ORIGINAL')).toBeGreaterThan(-1);
  expect(wire.indexOf('QUEUED_FIRST')).toBeGreaterThan(
    wire.indexOf('QUEUED_ORIGINAL'),
  );
  expect(wire.indexOf('QUEUED_FILE_BODY')).toBeGreaterThan(
    wire.indexOf('QUEUED_FIRST'),
  );
  expect(wire.indexOf('QUEUED_SECOND')).toBeGreaterThan(
    wire.indexOf('QUEUED_FILE_BODY'),
  );
  expect(commit.mock.calls.map(([id]) => id)).toEqual([
    'umsg_first:1',
    'umsg_second:1',
  ]);
});

// 【補足】1 回目のモデル応答の後（requests が 1 件のとき）に初めてガイダンスを返すよう claim を細工し、
// 本物のモデルループがターンを継続して 2 回目のリクエストを送ること、その中で遅れたガイダンスが
// 1 回目の回答（HOSTED_PROMPT_OK）より後ろに並ぶこと、1 回目の回答が commitAssistant で 1 度確定されることを検証する。
it('continues the real model loop when guidance arrives during the final response', async () => {
  let delivered = false;
  const claim = vi.fn(async () => {
    if (requests.length !== 1 || delivered) return [];
    delivered = true;
    return [
      {
        id: 'umsg_late:1',
        text: 'QUEUED_LATE',
        parts: [{ text: 'QUEUED_LATE' }],
      },
    ];
  });
  const commitAssistant = vi.fn().mockResolvedValue(undefined);
  await runHostedHarnessTextTurn({
    sessionId: randomUUID(),
    cwd: root,
    history: [],
    prompt: 'original',
    promptId: randomUUID(),
    signal: AbortSignal.timeout(15_000),
    userMessages: { claim, commit: vi.fn(), commitAssistant },
  });
  expect(requests).toHaveLength(2);
  const messages = JSON.stringify(requests[1].messages);
  expect(messages.indexOf('QUEUED_LATE')).toBeGreaterThan(
    messages.indexOf('HOSTED_PROMPT_OK'),
  );
  expect(commitAssistant).toHaveBeenCalledOnce();
});
