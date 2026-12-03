/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// End-to-end MCP-wire smoke: spawn the built stdio server and drive it with a
// real MCP client. Run after `npm run build`:  node scripts/mcp-smoke.mjs
//
// 日本語
// MCP 通信層を含むエンドツーエンドのスモークテスト。ビルド済みの stdio サーバーを起動し、
// 本物の MCP クライアントで操作する。`npm run build` の後に node scripts/mcp-smoke.mjs で実行する。
// 【補足】確認内容: ツール一覧が js と js_reset の 2 つであること、js 呼び出し間で変数が保持されること、
// js_reset で変数がクリアされること。StdioClientTransport がサーバープロセスの起動・終了を管理する。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverEntry = path.join(here, '..', 'dist', 'index.js');

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverEntry],
  cwd: path.join(here, '..'),
});
const client = new Client({ name: 'node-repl-smoke', version: '0.0.0' });

let failures = 0;
const check = (label, cond, detail) => {
  console.log(
    `${cond ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`,
  );
  if (!cond) failures++;
};
// 【補足】ツール結果の content から text ブロックだけを連結して取り出す。
const textOf = (res) =>
  (res.content ?? [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');

try {
  await client.connect(transport);

  const tools = await client.listTools();
  const names = tools.tools.map((t) => t.name).sort();
  check(
    'lists the two JavaScript tools',
    names.join(',') === 'js,js_reset',
    names.join(','),
  );

  await client.callTool({
    name: 'js',
    arguments: { code: 'const x = 40;' },
  });
  const r = await client.callTool({
    name: 'js',
    arguments: { code: 'nodeRepl.write(String(x + 2));' },
  });
  check(
    'binding persists across MCP calls',
    textOf(r).includes('42'),
    textOf(r).trim(),
  );

  await client.callTool({ name: 'js_reset', arguments: {} });
  const r2 = await client.callTool({
    name: 'js',
    arguments: { code: 'nodeRepl.write(typeof x);' },
  });
  check(
    'reset clears bindings over the wire',
    textOf(r2).includes('undefined'),
    textOf(r2).trim(),
  );
} finally {
  await client.close();
}

console.log(
  failures === 0 ? '\nMCP WIRE SMOKE PASSED' : `\n${failures} FAILED`,
);
process.exit(failures === 0 ? 0 : 1);
