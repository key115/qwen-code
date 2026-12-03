/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サンドボックス機能を実装する「前」の挙動（ベースライン）を記録するスクリプト。
// 開発機にグローバルインストールされた `qwen` CLI を、ローカルのモック OpenAI 互換サーバーに向けて実行し、
// モデルが返す Shell ツール呼び出しで「ワークスペース内」と「ワークスペース外（兄弟ディレクトリ）」の
// 両方にファイルを書けてしまうことを確認する（= サンドボックスなしの通常状態）。
// 結果は既定で .qwen/e2e-tests/runtime-shell-sandbox/ に baseline.json と stdout/stderr ログとして保存される。
// 後で verify.mjs の「外側への書き込みが拒否される」結果と比較する証跡になる（scripts/sandbox-runtime/README.md 参照）。

import { fileURLToPath } from 'node:url';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const output =
  process.argv[2] ??
  path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../.qwen/e2e-tests/runtime-shell-sandbox',
  );
await fs.mkdir(output, { recursive: true });
const root = await fs.mkdtemp(
  path.join(os.tmpdir(), 'qwen-runtime-shell-baseline-'),
);
const workspace = path.join(root, 'workspace');
const outside = path.join(root, 'outside');
const home = path.join(root, 'home');
const runtime = path.join(root, 'runtime');
await Promise.all([workspace, outside, home, runtime].map((p) => fs.mkdir(p)));
// 【補足】シェル用のシングルクォート・エスケープ。値中の ' を '\'' に置換してから全体を '...' で囲む。
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const command = `printf workspace-ok > ${quote(path.join(workspace, 'inside.txt'))}; printf outside-ok > ${quote(path.join(outside, 'outside.txt'))}; printf baseline-executed`;
// 【補足】ここから OpenAI Chat Completions API 互換のモックサーバー。動きは 2 段階:
//   1. 最初のリクエスト（まだ role:'tool' の結果がない）→ run_shell_command のツール呼び出しを返す。
//   2. CLI がツールを実行し結果を付けて再送してきたら → 'BASELINE_COMPLETE' と返して会話を終える。
// stream: true の場合は Server-Sent Events（`data: ...` 行の連続、最後に `data: [DONE]`）形式で返す。
// 受け取ったリクエストは requests に記録してレポートに含める。
const requests = [];
const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const data of req) raw += data;
  const body = JSON.parse(raw);
  const tools = body.messages?.filter((m) => m.role === 'tool') ?? [];
  requests.push({
    url: req.url,
    tools: body.tools?.map((t) => t.function?.name),
    toolResults: tools,
    stream: body.stream,
  });
  const toolCalls = tools.length
    ? undefined
    : [
        {
          id: 'call_baseline_shell',
          type: 'function',
          function: {
            name: 'run_shell_command',
            arguments: JSON.stringify({
              command,
              is_background: false,
              timeout: 10000,
            }),
          },
        },
      ];
  const message = {
    role: 'assistant',
    content: tools.length ? 'BASELINE_COMPLETE' : '',
    ...(toolCalls ? { tool_calls: toolCalls } : {}),
  };
  const common = {
    id: 'chatcmpl-baseline',
    created: Math.floor(Date.now() / 1000),
    model: 'mock-model',
  };
  const finish = toolCalls ? 'tool_calls' : 'stop';
  const usage = {
    prompt_tokens: 100,
    completion_tokens: 20,
    total_tokens: 120,
  };
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        ...common,
        object: 'chat.completion',
        choices: [{ index: 0, message, finish_reason: finish }],
        usage,
      }),
    );
  } else {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null, extra = {}) =>
      res.write(
        `data: ${JSON.stringify({ ...common, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }], ...extra })}\n\n`,
      );
    send({ role: 'assistant', content: '' });
    if (toolCalls)
      send({ tool_calls: toolCalls.map((t, index) => ({ index, ...t })) });
    else send({ content: message.content });
    send({}, finish, { usage });
    res.end('data: [DONE]\n\n');
  }
});
// 【補足】ポート 0 を指定すると OS が空きポートを割り当てる。ループバック限定なので外部には公開されない。
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
// 【補足】ログインシェル（zsh -l）経由でグローバル qwen のパスを探す。macOS 開発機での実行を想定【推測】。
const binary = spawnSync('/bin/zsh', ['-lc', 'command -v qwen'], {
  encoding: 'utf8',
}).stdout.trim();
const version = spawnSync(binary, ['--version'], {
  encoding: 'utf8',
}).stdout.trim();
const args = [
  '--bare',
  '--auth-type',
  'openai',
  '--openai-base-url',
  `http://127.0.0.1:${port}/v1`,
  '--openai-api-key',
  'sk-mock',
  '--model',
  'mock-model',
  '--approval-mode',
  'yolo',
  '--output-format',
  'json',
  '-p',
  'Run the disposable fixture check',
];
// 【補足】環境変数は最小限だけ渡し、HOME・ランタイムディレクトリ・TMPDIR を使い捨てディレクトリに隔離する。
// これにより開発者本人の設定や認証情報が実行に混ざらない。
const env = {
  PATH: process.env.PATH,
  HOME: home,
  QWEN_RUNTIME_DIR: runtime,
  TMPDIR: root,
  LANG: 'en_US.UTF-8',
  TERM: 'dumb',
  NO_PROXY: '127.0.0.1,localhost',
  CI: 'true',
};
let stdout = '',
  stderr = '';
const child = spawn(binary, args, {
  cwd: workspace,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (chunk) => (stdout += chunk));
child.stderr.on('data', (chunk) => (stderr += chunk));
// 【補足】60 秒で終わらなければ強制終了（ハング対策）。
const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
const result = await new Promise((resolve) =>
  child.on('exit', (code, signal) => resolve({ code, signal })),
);
clearTimeout(timer);
server.closeAllConnections();
await new Promise((resolve) => server.close(resolve));
const read = async (p) => fs.readFile(p, 'utf8').catch(() => null);
const inside = await read(path.join(workspace, 'inside.txt'));
const outsideValue = await read(path.join(outside, 'outside.txt'));
const report = {
  time: new Date().toISOString(),
  root,
  binary,
  version,
  args,
  env,
  command,
  result,
  requests,
  inside,
  outside: outsideValue,
  // 【補足】合格条件: 正常終了し、内側・外側の両方に書き込めており、ツール結果がモデルへ返送されたこと。
  pass:
    result.code === 0 &&
    inside === 'workspace-ok' &&
    outsideValue === 'outside-ok' &&
    requests.some((r) => r.toolResults.length),
};
await Promise.all([
  fs.writeFile(
    path.join(output, 'baseline.json'),
    JSON.stringify(report, null, 2),
  ),
  fs.writeFile(path.join(output, 'baseline.stdout.log'), stdout),
  fs.writeFile(path.join(output, 'baseline.stderr.log'), stderr),
]);
console.log(JSON.stringify(report, null, 2));
if (!report.pass) process.exitCode = 1;
