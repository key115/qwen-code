/** Run a Codex SDK desktop task through Cua Driver's MCP server. （Codex SDK を使い、Cua Driver の MCP サーバー経由でデスクトップ操作タスクを実行する） */

// 【補足】このファイルの役割: OpenAI Codex の TypeScript SDK から Cua Driver を使うサンプル。
// Codex SDK は Claude Agent SDK のような同一プロセスのカスタムツール（コールバック）を提供しないため、
// MCP 経路のみ（`qwen-cua-driver mcp` を子プロセスの MCP サーバーとして起動）。
// 実行例: `npm run codex -- "<task>"`。Python 版は codex_agent.py。

import process from 'node:process';

import { Codex } from '@openai/codex-sdk';

function taskFromArgs(): string {
  const task = process.argv.slice(2).join(' ').trim();
  if (!task) {
    throw new Error('usage: npm run codex -- "<trusted desktop task>"');
  }
  return task;
}

// 【補足】エージェントへのプロンプト。cua_driver の MCP ツールだけを使うこと（シェルやファイル操作で
// 代用しない）、操作前後の観察・検証、タイムアウト後の盲目的な再試行の禁止、不可逆操作の禁止を指示する。
function agentPrompt(task: string): string {
  return `Complete this desktop task through the cua_driver MCP server:

${task}

This MCP transport owns one implicit lifecycle session. Omit the session field
for ordinary calls so the runtime creates and reuses it. Select an exact window
or desktop target on every action; session identity never selects capture
modality or permission authority. Use only cua_driver MCP tools for desktop
observation and interaction. Do not substitute shell, filesystem, web, or code
execution. Inspect state before each action and verify state after it. Do not
blindly retry a mutation after a timeout or disconnect; observe first. Do not
perform purchases, send messages, delete data, expose credentials, or take
another irreversible action unless the task explicitly requests that exact
action. Return a concise result and mention any step you could not verify.`;
}

async function main(): Promise<void> {
  const task = taskFromArgs();
  const binary = process.env.CUA_DRIVER_BIN ?? 'qwen-cua-driver';
  const codex = new Codex({
    config: {
      mcp_servers: {
        cua_driver: {
          command: binary,
          args: ['mcp'],
          startup_timeout_sec: 30,
          required: true,
        },
      },
    },
  });
  // 【補足】mcp_servers.cua_driver.required: true は「この MCP サーバーが起動できなければ失敗させる」設定。
  // スレッドは sandboxMode 'read-only'（ファイル書き込み不可）、approvalPolicy 'never'（承認を求めない）、
  // skipGitRepoCheck（Git リポジトリ外でも実行可）で開始する。
  // `...(model ? { model } : {})` は CODEX_MODEL があるときだけ model プロパティを足すスプレッド構文。
  const model = process.env.CODEX_MODEL;
  const thread = codex.startThread({
    ...(model ? { model } : {}),
    sandboxMode: 'read-only',
    approvalPolicy: 'never',
    skipGitRepoCheck: true,
  });

  const result = await thread.run(agentPrompt(task));
  console.log(result.finalResponse);
}

await main();
