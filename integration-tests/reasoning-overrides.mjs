/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】次行の `/* global ... */` は ESLint への指示で、列挙した名前をグローバル変数として扱わせる
// （未定義変数の警告を抑える）。実行時の動作には影響しない。
/* global setTimeout, clearTimeout, console, process */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { ClientSideConnection, ndJsonStream } from '@agentclientprotocol/sdk';
import { setTimeout as delay } from 'node:timers/promises';
import { startFakeOpenAIServer, fakeToolCall } from './fake-openai-server.ts';
// 【補足】このファイルの役割: 推論（reasoning / thinking）設定が各プロバイダーへの
// リクエストに正しく反映されるかを確かめる、単体実行型の E2E スクリプト（vitest ではない）。
// リポジトリルートで `node integration-tests/reasoning-overrides.mjs [プロファイル名の一部]` の
// ように実行する想定【推測】（dist/cli.js を cwd 基準で解決し、.ts を import するため
// TypeScript を直接読める Node が必要）。検証対象のロジックは
// packages/core/src/core/reasoning-overrides.ts（モデルごとの推論設定の解決・スナップショット）。
// 全体の流れ:
//   1. 偽の LLM サーバーを 2 つ起動する（OpenAI 互換の chat と、Gemini / OpenAI Responses /
//      Anthropic のネイティブ API を真似る native）。受信したリクエスト本文は requests に溜める。
//   2. 「ワイヤー検証」: cases の各プロファイルについて settings.json を作り、ヘッドレス
//      モード（-p）で CLI を起動し、送られたリクエストの該当フィールドが期待値かを確認する。
//   3. 「ACP 検証」: --acp で CLI を起動し、モデル切替時の既定 effort、実行中に設定を
//      リロードしても進行中のターン（子エージェント含む）の effort は固定されること、
//      次のプロンプトからは新しい設定が効くことを確認する。
// ファイル全体が top-level await（モジュール直下の await）で書かれている点に注意。

// 【補足】ビルド済み CLI バンドル。カレントディレクトリ（リポジトリルート）基準で解決する。
const bundle = resolve('dist/cli.js');
// 【補足】スクリプト全体のタイムアウト（180 秒）。超えたら子プロセスを止めて例外で終了する。
const deadline = setTimeout(() => {
  for (const child of children) child.kill('SIGTERM');
  throw new Error('E2E timed out');
}, 180000);
const root = await mkdtemp(join(tmpdir(), 'qwen-reasoning-v2-'));
const children = new Set();
const requests = [];
let held, release;
// 【補足】OpenAI 互換の偽サーバー。メッセージに HOLD_REASONING を含む最初のリクエストだけは
// release() が呼ばれるまで応答を保留し（ターンを「実行中」のまま止めておくため）、
// その後 agent ツール呼び出し（子エージェント起動）を返す。それ以外は REASONING_OK を返す。
// 保留中にテスト側が設定ファイルを書き換えてリロードし、進行中ターンへの影響を調べる。
const chat = await startFakeOpenAIServer(async ({ body }) => {
  requests.push(body);
  if (JSON.stringify(body.messages).includes('HOLD_REASONING') && !held) {
    held = true;
    await new Promise((done) => (release = done));
    return {
      toolCalls: [
        fakeToolCall('agent', {
          description: 'Reasoning snapshot probe',
          prompt: 'CHILD_REASONING',
          run_in_background: false,
        }),
      ],
    };
  }
  return { content: 'REASONING_OK' };
});
// 【補足】ネイティブ API（Gemini / OpenAI Responses / Anthropic Messages）を真似る偽サーバー。
// URL で API を見分け、それぞれの形式の SSE（Server-Sent Events: `event:` と `data:` 行の
// ストリーム）で REASONING_OK を返す。countTokens（Gemini のトークン数計算）は固定値を返し、
// 記録対象から外す。
const native = createServer(async (req, res) => {
  let input = '';
  for await (const chunk of req) input += chunk;
  const body = JSON.parse(input || '{}');
  if (req.url.includes('countTokens')) return res.end('{"totalTokens":10}');
  requests.push(body);
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const events = req.url.includes('GenerateContent')
    ? [
        '{"candidates":[{"content":{"role":"model","parts":[{"text":"REASONING_OK"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":1,"totalTokenCount":11}}',
      ]
    : req.url.includes('responses')
      ? [
          '{"type":"response.output_text.delta","delta":"REASONING_OK"}',
          '{"type":"response.completed","response":{"id":"r1","status":"completed","output":[],"usage":{"input_tokens":10,"output_tokens":1}}}',
        ]
      : [
          '{"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","model":"alias","content":[],"usage":{"input_tokens":10,"output_tokens":0}}}',
          '{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
          '{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"REASONING_OK"}}',
          '{"type":"content_block_stop","index":0}',
          '{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}',
          '{"type":"message_stop"}',
        ];
  for (const data of events) {
    const type = JSON.parse(data).type;
    res.write(`${type ? `event: ${type}\n` : ''}data: ${data}\n\n`);
  }
  res.end();
});
await new Promise((done) => native.listen(0, '127.0.0.1', done));
const nativeUrl = `http://127.0.0.1:${native.address().port}`;
// 【補足】settings.json に書くモデル定義を組み立てる小さなヘルパー群。
// tiered: low/medium/high の段階的な effort を持つ推論設定。
// model: modelProviders に入れる 1 モデル分の定義（API キーは環境変数 REASONING_TEST_KEY から）。
// fixture: ケース専用の作業ディレクトリと QWEN_HOME、settings.json、環境変数を用意する。
//   プロキシ系の環境変数は空にして、127.0.0.1 の偽サーバーへ直接つながるようにする。
const tiered = (profile, defaultEffort = 'medium') => ({
  profile,
  efforts: ['low', 'medium', 'high'],
  defaultEffort,
});
const model = (id, reasoning, baseUrl = chat.baseUrl) => ({
  id,
  baseUrl,
  envKey: 'REASONING_TEST_KEY',
  capabilities: { reasoning },
});
async function fixture(name, auth, models) {
  const cwd = join(root, name),
    home = join(cwd, 'config');
  await mkdir(home, { recursive: true });
  const settings = {
    $version: 4,
    security: { auth: { selectedType: auth } },
    model: { name: models[0].id },
    modelProviders: { [auth]: models },
    telemetry: { enabled: false },
  };
  const file = join(home, 'settings.json');
  await writeFile(file, JSON.stringify(settings));
  const env = {
    ...process.env,
    QWEN_HOME: home,
    QWEN_RUNTIME_DIR: join(cwd, 'runtime'),
    REASONING_TEST_KEY: 'dummy',
    HTTP_PROXY: '',
    HTTPS_PROXY: '',
    ALL_PROXY: '',
    http_proxy: '',
    https_proxy: '',
    NO_PROXY: '127.0.0.1,localhost',
  };
  return { cwd, file, settings, env };
}
// 【補足】CLI を子プロセスとして起動する。start は共通部分、headless は -p（非対話）で
// 1 回実行して終了コード 0 と出力に REASONING_OK が含まれることを確認、acp は --acp で起動して
// 標準入出力を ACP（Agent Client Protocol、改行区切り JSON）のクライアント接続に包む。
function start(f, args) {
  const child = spawn(process.execPath, [bundle, ...args], {
    cwd: f.cwd,
    env: f.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  children.add(child);
  return { child, error: () => stderr };
}
async function headless(f) {
  const { child, error } = start(f, [
    ...'--approval-mode yolo --output-format json'.split(' '),
    ...'--max-wall-time 30s'.split(' '),
    '-p',
    'Say REASONING_OK',
  ]);
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stdin.end();
  const code = await new Promise((done) => child.on('close', done));
  assert.equal(code, 0, error());
  assert.match(output, /REASONING_OK/);
}
function acp(f) {
  const { child } = start(f, ['--acp', '--no-chat-recording']);
  const client = new ClientSideConnection(
    () => ({ sessionUpdate() {} }),
    ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)),
  );
  return { child, client };
}
// 【補足】ワイヤー検証のケース: [認証種別, 推論プロファイル, リクエスト本文のフィールド（ドット区切り）, 期待値]。
// 例: openai + deepseek-openai なら、送信 JSON の thinking.type が 'enabled' になるべき。
// 同じ「推論 effort=medium」でも、プロバイダーごとに送るフィールド名・値の形が違うことを網羅している。
const cases = [
  ['openai', 'openai-effort', 'reasoning_effort', 'medium'],
  ['openai', 'openai-reasoning', 'reasoning.effort', 'medium'],
  ['openai', 'deepseek-openai', 'thinking.type', 'enabled'],
  ['openai', 'dashscope-effort', 'reasoning_effort', 'medium'],
  ['openai', 'dashscope-thinking', 'enable_thinking', true],
  [
    'openai',
    'qwen-chat-template',
    'chat_template_kwargs.enable_thinking',
    true,
  ],
  ['anthropic', 'anthropic-manual', 'thinking.type', 'enabled'],
  ['anthropic', 'anthropic-adaptive', 'thinking.type', 'adaptive'],
  ['anthropic', 'deepseek-anthropic', 'output_config.effort', 'medium'],
  [
    'gemini',
    'gemini',
    'generationConfig.thinkingConfig.thinkingLevel',
    'MEDIUM',
  ],
  ['openai-responses', 'openai-reasoning', 'reasoning.effort', 'medium'],
];
try {
  // 【補足】ワイヤー検証。コマンドライン引数でプロファイル名を絞り込める。
  // dashscope-thinking / qwen-chat-template は effort 段階を持たない（オン/オフのみ）ため tiered にしない。
  // ケース直前の requests の長さを覚えておき、そのケースで最初に届いたリクエストを検査する。
  for (const [auth, profile, field, expected] of cases) {
    if (process.argv[2] && !profile.includes(process.argv[2])) continue;
    const declaration =
      profile === 'dashscope-thinking' || profile === 'qwen-chat-template'
        ? { profile }
        : tiered(profile);
    const f = await fixture(profile + auth, auth, [
      model(
        'company-alias',
        declaration,
        auth === 'openai' ? chat.baseUrl : nativeUrl,
      ),
    ]);
    const before = requests.length;
    await headless(f);
    const body = requests.slice(before)[0];
    assert.equal(
      field.split('.').reduce((value, key) => value?.[key], body),
      expected,
    );
    if (profile === 'anthropic-manual')
      assert.ok(body.thinking.budget_tokens > 0);
    console.log('PASS wire', auth, profile);
  }
  // 【補足】ACP 検証。3 モデルを登録し、ACP セッションの設定項目 reasoning_effort を確認する。
  //   1. 初期値が medium で、選択肢に 'default' が無い（具体的な値だけを出す）こと。
  //   2. モデルを切り替えると、そのモデルの defaultEffort（deepseek は high）に変わること。
  //   3. HOLD_REASONING で偽サーバーを保留させている間に、settings.json の defaultEffort を
  //      low → high と 2 回書き換えて workspace/reload を呼ぶ。
  //   4. 保留を解除した後、進行中ターンの全リクエスト（親の続き・子エージェント）は
  //      開始時点の medium のまま（スナップショットで固定）であること。
  //   5. 次のプロンプトでは最新設定の high が使われること。
  const f = await fixture('acp', 'openai', [
    model('qwen3.8-max', tiered('dashscope-effort')),
    model('deepseek-v4-flash', tiered('deepseek-openai', 'high')),
    model('kimi-k2.5', { profile: 'qwen-chat-template' }),
  ]);
  const { client } = acp(f);
  await client.initialize({ protocolVersion: 1, clientCapabilities: {} });
  const session = await client.newSession({ cwd: f.cwd, mcpServers: [] });
  const sessionId = session.sessionId;
  const option = (result) =>
    result.configOptions.find((opt) => opt.id === 'reasoning_effort');
  assert.equal(option(session).currentValue, 'medium');
  assert.ok(!option(session).options.some((opt) => opt.value === 'default'));
  for (const name of ['deepseek-v4-flash', 'kimi-k2.5', 'qwen3.8-max']) {
    const value = session.models.availableModels.find((m) =>
      m.modelId.includes(name),
    ).modelId;
    const switched = await client.setSessionConfigOption({
      sessionId,
      configId: 'model',
      value,
    });
    if (name === 'deepseek-v4-flash')
      assert.equal(option(switched).currentValue, 'high');
    if (name === 'qwen3.8-max')
      assert.equal(option(switched).currentValue, 'medium');
  }
  await client.setSessionConfigOption({
    sessionId,
    configId: 'mode',
    value: 'yolo',
  });
  const before = requests.length;
  const prompt = (text) =>
    client.prompt({ sessionId, prompt: [{ type: 'text', text }] });
  const running = prompt('HOLD_REASONING');
  while (!release) await delay(50);
  for (const effort of ['low', 'high']) {
    const current = JSON.parse(await readFile(f.file, 'utf8'));
    current.modelProviders.openai[0].capabilities.reasoning.defaultEffort =
      effort;
    await writeFile(f.file, JSON.stringify(current));
    await client.extMethod('qwen/control/workspace/reload', {});
    await delay(1000);
  }
  release();
  await running;
  const current = requests.slice(before).filter((b) => b.stream);
  assert.ok(current.length >= 3, 'child and parent continuation must occur');
  assert.ok(
    current.some((b) =>
      b.messages.some(
        (m) =>
          m.role === 'user' &&
          JSON.stringify(m.content).includes('CHILD_REASONING'),
      ),
    ),
  );
  assert.ok(current.every((b) => b.reasoning_effort === 'medium'));
  const after = requests.length;
  await prompt('NEXT_REASONING');
  assert.equal(
    requests.slice(after).find((b) => b.stream).reasoning_effort,
    'high',
  );
  console.log(
    'PASS ACP concrete controls, model switches, two reloads, frozen continuation, next prompt',
  );
} finally {
  // 【補足】成否にかかわらず後片付け。受信リクエストは調査用に requests.json として残し、
  // その保存先（ARTIFACT）をログに出す。
  clearTimeout(deadline);
  await writeFile(join(root, 'requests.json'), JSON.stringify(requests));
  for (const child of children) child.kill('SIGTERM');
  await chat.close();
  native.closeAllConnections();
  native.close();
  console.log('ARTIFACT', root);
}
