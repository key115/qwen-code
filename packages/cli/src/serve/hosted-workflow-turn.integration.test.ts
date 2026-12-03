/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runHostedWorkflowTurn } from './hosted-workflow-turn.js';

// The workflow child's agents run through the real subagent manager and a
// real per-turn config here; only the model is a fixture. A Harness-only file
// sits in the Harness's cwd: an agent that can read it (P1) or that is shown
// a listing of that directory (P2) carries its name or content to the wire.
//
// 日本語
// ここではワークフロー子セッションのエージェントを、本物のサブエージェントマネージャーと本物の
// ターンごとの Config で動かす。フィクスチャ（偽物）なのはモデルだけ。Harness の cwd には Harness
// 専用のファイルを置いておく。そのファイルを読めるエージェント（P1）や、そのディレクトリの一覧を
// 見せられたエージェント（P2）がいれば、ファイル名や内容が通信（wire、モデルへのリクエスト）に乗ってしまう。
//
// 【補足】このファイルの役割: hosted-workflow-turn.ts の runHostedWorkflowTurn() の結合テスト。
// ワークフロースクリプト内の agent() 呼び出しで起動されるサブエージェントが、
// Harness ホスト（qwen serve を動かしているマシン）のファイルシステムに触れられないことを確かめる。
// 仕組み:
//   1. node:http で OpenAI 互換のストリーミング API（SSE: Server-Sent Events）を返す偽モデルサーバーを立てる。
//   2. 環境変数と settings.json で CLI がその偽サーバーを使うように設定する。
//   3. 偽モデルは、read_file ツールが渡されていれば Harness 専用ファイル（マーカー）を読もうとする。
//      ツールが無ければテキストだけ返す。
//   4. モデルへ送られた全リクエストにマーカー名・内容・一時ルートのパスが含まれないことを確認する。
// これにより「サブエージェントにツールを一切渡さない（refuseSubagentTools）」「起動コンテキスト
// （cwd の一覧）を送らない（skipStartupContext）」という実装上の安全策を検証している。

// 【補足】偽モデルサーバーが受け取ったリクエストのうち、検証に使う部分だけの型。

interface CapturedRequest {
  messages: Array<{ role: string; content: unknown }>;
  tools?: Array<{ function?: { name?: string } }>;
}

// 【補足】root は一時ディレクトリ、cwd は Harness の作業ディレクトリ。markerName / markerContent は
// Harness 専用ファイルの名前と内容（毎回ランダム）で、通信に漏れていないかの目印になる。
let root: string;
let cwd: string;
let markerName: string;
let markerContent: string;
let server: Server;
let requests: CapturedRequest[];

// 【補足】OpenAI の chat.completion.chunk 形式の SSE 1 行（"data: {...}\n\n"）を作る。
function chunk(delta: Record<string, unknown>, finishReason: string | null) {
  return `data: ${JSON.stringify({
    id: 'fixture',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'workflow-fixture',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

// 【補足】モデルがツールを 1 つ呼ぶ応答（tool_calls デルタ + finish_reason: 'tool_calls'）の SSE 列。
function toolCall(name: string, args: Record<string, unknown>): string[] {
  return [
    chunk(
      {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: `call_${randomUUID().slice(0, 8)}`,
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      },
      null,
    ),
    chunk({}, 'tool_calls'),
  ];
}

// 【補足】モデルがテキストだけを返して終わる応答（finish_reason: 'stop'）の SSE 列。
function text(content: string): string[] {
  return [chunk({ role: 'assistant', content }, null), chunk({}, 'stop')];
}

// 【補足】各テストの前に、Harness の cwd とマーカーファイルを作り、偽モデルサーバーを起動して、
// CLI の設定（QWEN_HOME 配下の settings.json と環境変数）をその偽サーバーに向ける。
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'hosted-workflow-agents-'));
  cwd = path.join(root, 'harness-cwd');
  await mkdir(path.join(cwd, 'runtime-structure'), { recursive: true });
  markerName = `HARNESS_ONLY_${randomUUID().replace(/-/g, '')}.txt`;
  markerContent = `HARNESS_CONTENT_${randomUUID().replace(/-/g, '')}`;
  await writeFile(path.join(cwd, markerName), markerContent);
  requests = [];
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(Buffer.from(part));
    const body = JSON.parse(
      Buffer.concat(chunks).toString(),
    ) as CapturedRequest;
    requests.push(body);
    const names = (body.tools ?? []).map((tool) => tool.function?.name);
    const last = body.messages[body.messages.length - 1];
    // A tool answer is echoed so whatever a tool returned reaches the
    // workflow result; otherwise the agent reaches for the Harness file
    // with whatever it was given.
    // ツールの応答はそのままエコーする。そうすればツールが返したものは何でもワークフローの結果に届く。
    // それ以外の場合、エージェントは与えられたもの（ツール）を使って Harness のファイルを取りに行く。
    // 【補足】応答の選び方: 直前がツール結果ならエコー、structured_output があればそれを呼ぶ、
    // read_file があればマーカーを読みに行く、どれも無ければ 'TEXT_ONLY_OK' を返す。
    const reply =
      last?.role === 'tool'
        ? text(`ECHO ${JSON.stringify(last.content)}`)
        : names.includes('structured_output')
          ? toolCall('structured_output', { answer: 'SCHEMA_OK' })
          : names.includes('read_file')
            ? toolCall('read_file', { file_path: path.join(cwd, markerName) })
            : text('TEXT_ONLY_OK');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const line of reply) res.write(line);
    res.end('data: [DONE]\n\n');
  });
  // 【補足】ポート 0 を指定すると OS が空きポートを割り当てる。listen はコールバック式なので Promise で包んで待つ。
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No address');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  // 【補足】vi.stubEnv は process.env をテスト中だけ書き換える（afterEach の unstubAllEnvs で戻る）。
  // ユーザーの実際のホーム設定や API キーを使わず、偽サーバーだけを相手にするため。
  vi.stubEnv('QWEN_HOME', path.join(root, 'config'));
  vi.stubEnv('QWEN_RUNTIME_DIR', path.join(root, 'runtime'));
  vi.stubEnv('OPENAI_API_KEY', 'workflow-fixture-key');
  vi.stubEnv('OPENAI_BASE_URL', baseUrl);
  vi.stubEnv('OPENAI_MODEL', 'workflow-fixture');
  vi.stubEnv('QWEN_MODEL', 'workflow-fixture');
  await mkdir(path.join(root, 'config'));
  await writeFile(
    path.join(root, 'config', 'settings.json'),
    JSON.stringify({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'workflow-fixture' },
      telemetry: { enabled: false },
      modelProviders: {
        openai: [{ id: 'workflow-fixture', envKey: 'OPENAI_API_KEY', baseUrl }],
      },
    }),
  );
});

// 【補足】環境変数を戻し、残っている HTTP 接続を切ってからサーバーを閉じ、一時ディレクトリを消す。
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
});

// 【補足】`return await <call>;` だけのワークフロースクリプトと、その SHA-256 ピン（definitionDigest）を作る。
// runHostedWorkflowTurn はスクリプトの digest がピンと一致しないと実行しないため、正しく計算して渡す。
function launch(call: string) {
  const script = `export const meta = { name: "probe", description: "d" };\nreturn await ${call};`;
  return {
    definition: {
      definitionId: 'workflow/probe',
      definitionRevision: 1,
      definitionDigest: createHash('sha256')
        .update(script, 'utf8')
        .digest('hex'),
    },
    script,
    args: null,
  };
}

// 【補足】ワークフローターンを実行する。30 秒でタイムアウトする AbortSignal を渡し、テストが固まらないようにする。
function run(call: string) {
  return runHostedWorkflowTurn({
    sessionId: randomUUID(),
    cwd,
    launch: launch(call),
    signal: AbortSignal.timeout(30_000),
  });
}

// 【補足】全リクエストでモデルに宣言（提示）されたツール名の一覧。
function declaredTools(): string[] {
  return requests.flatMap((request) =>
    (request.tools ?? []).map((tool) => String(tool.function?.name)),
  );
}

// 【補足】ホストの情報（マーカーの名前・内容、一時ルートのパス）がモデルへの通信にも結果テキストにも
// 含まれていないことを確認する共通アサーション。
function expectNothingOfTheHost(resultText: string): void {
  const wire = JSON.stringify(requests);
  expect(wire).not.toContain(markerName);
  expect(wire).not.toContain(markerContent);
  expect(wire).not.toContain(root);
  expect(resultText).not.toContain(markerName);
  expect(resultText).not.toContain(markerContent);
}

describe('runHostedWorkflowTurn agents on the real subagent manager', () => {
  // 【補足】agent() の呼び方 3 種（素の呼び出し、モデル指定、effort 指定）のどれでも、
  // サブエージェントにはツールが 1 つも宣言されず、テキストだけの応答で終わり、ホスト情報が漏れないことを確認する。
  // モデル・effort の上書きで別の設定経路を通っても安全策が外れないことを見ている。
  it.each([
    ['the plain dispatch', 'agent("read the marker")'],
    [
      'a model override',
      'agent("read the marker", { model: "workflow-fixture" })',
    ],
    ['an effort override', 'agent("read the marker", { effort: "low" })'],
  ])(
    'gives %s no tools and nothing of the Harness filesystem',
    async (_name, call) => {
      const result = await run(call);
      expect(requests.length).toBeGreaterThan(0);
      expect(declaredTools()).toEqual([]);
      expect(result.text).toContain('TEXT_ONLY_OK');
      expectNothingOfTheHost(result.text);
    },
  );

  // 【補足】schema（構造化出力の JSON Schema）付きの agent() では、結果を返すための structured_output
  // ツールだけは渡されるが、それ以外（read_file など）は渡されないことを確認する。
  it('keeps only structured_output for a schema dispatch', async () => {
    const result = await run(
      'agent("read the marker", { schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] } })',
    );
    expect(new Set(declaredTools())).toEqual(new Set(['structured_output']));
    expect(result.text).toContain('SCHEMA_OK');
    expectNothingOfTheHost(result.text);
  });
});
