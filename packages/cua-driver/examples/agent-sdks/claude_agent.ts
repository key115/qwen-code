/** Run a Claude Agent SDK desktop task through native Cua tools or MCP. （Claude Agent SDK を使い、ネイティブ Cua ツールまたは MCP 経由でデスクトップ操作タスクを実行する） */

// 【補足】このファイルの役割: claude_agent.py の TypeScript 版。Cua Driver（画面キャプチャ・クリック・
// キー入力などデスクトップ操作を提供するドライバ）を Claude Agent SDK から使うサンプル。
//   - native 経路: native-tools.ts の NativeDesktopTools（同一プロセスの @qwen-code/cua-sdk）を
//     createSdkMcpServer で SDK 内蔵 MCP サーバーのツールとして公開する。
//   - mcp 経路: `qwen-cua-driver mcp` を子プロセス（stdio の MCP サーバー）として起動する。
// 実行例: `npm run claude -- --route native "<task>"`（README.md 参照）。
// 【補足】ファイル末尾でトップレベル await（ESM のモジュール直下での await）を使って実行している。

import {
  createSdkMcpServer,
  query,
  tool,
  type Options,
  type SDKResultMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

import { NativeDesktopTools } from './native-tools.js';

type Route = 'native' | 'mcp';

// 【補足】コマンドライン引数から `--route <値>` を取り出し（既定は 'mcp'）、残りを連結してタスク文にする。
// splice で --route とその値を配列から取り除いてから join している。

function argumentsFromCli(): { route: Route; task: string } {
  const args = process.argv.slice(2);
  const routeIndex = args.indexOf('--route');
  let route: Route = 'mcp';
  if (routeIndex >= 0) {
    const value = args[routeIndex + 1];
    if (value !== 'native' && value !== 'mcp') {
      throw new Error('--route must be native or mcp');
    }
    route = value;
    args.splice(routeIndex, 2);
  }
  const task = args.join(' ').trim();
  if (!task) throw new Error('usage: npm run claude -- [--route native|mcp] "<task>"');
  return { route, task };
}

// 【補足】共通のエージェント実行部。query() は非同期イテレータ（AsyncIterable）を返すので、
// `for await` でストリーム上のメッセージを順に受け取り、type === 'result' の最終結果だけを保持する。
// subtype が 'success' 以外（上限ターン到達やエラー）なら例外、成功なら結果テキストを表示する。
async function runAgent(options: Options, prompt: string): Promise<void> {
  let result: SDKResultMessage | undefined;
  for await (const message of query({ prompt, options })) {
    if (message.type === 'result') result = message;
  }
  if (!result) throw new Error('Claude Agent SDK returned no final result');
  if (result.subtype !== 'success') {
    throw new Error(result.errors.join(', ') || result.subtype);
  }
  console.log(result.result);
}

// 【補足】native 経路用: 4 つの操作を tool() で定義し、SDK 内蔵（同一プロセス）MCP サーバー
// "cua_native" にまとめる。第 3 引数は zod による入力スキーマ（モデルが渡す引数の型検証に使われ、
// ハンドラーの引数 { x, y } などの型推論にも効く）。
function nativeServer(runtime: NativeDesktopTools) {
  return createSdkMcpServer({
    name: 'cua_native',
    version: '1.0.0',
    tools: [
      tool(
        'observe_desktop',
        'Capture the whole desktop. Use before every action and to verify its result.',
        {},
        async () => await runtime.observe()
      ),
      tool(
        'click_desktop',
        'Click an absolute desktop coordinate grounded in the latest screenshot.',
        { x: z.number(), y: z.number() },
        async ({ x, y }) => await runtime.click(x, y)
      ),
      tool(
        'type_text',
        'Type text into the focused desktop control, then re-observe.',
        { text: z.string() },
        async ({ text }) => await runtime.typeText(text)
      ),
      tool(
        'press_key',
        'Press one named key in the desktop session, then re-observe.',
        { key: z.string() },
        async ({ key }) => await runtime.pressKey(key)
      ),
    ],
  });
}

// 【補足】エージェントへのプロンプト。タスクに加え、操作前の観察と操作後の検証、ミューテーションが
// タイムアウトしたら結果不明として再観察してから判断する（盲目的に再実行しない）、不可逆操作の禁止、
// を指示する。
function taskPrompt(task: string, route: Route): string {
  const lifecycle =
    route === 'mcp'
      ? 'The MCP transport owns one implicit lifecycle session. Omit the session field for ordinary calls so the runtime creates and reuses it.'
      : 'The native SDK client owns one implicit lifecycle session; custom tools do not expose lifecycle.';
  return `Complete this trusted desktop task through Cua Driver:

${task}

Route: ${route}. ${lifecycle} Select an exact window or desktop target for every
action; session identity never selects capture modality or permission authority.
Use only supplied Cua tools for desktop observation and interaction. Inspect
before each action and verify afterward. If a mutation times out, observe before
any retry; never blindly replay an action with an unknown outcome. Do not
purchase, send, delete, expose credentials, or perform another irreversible
action unless the task explicitly requests it. Name anything unverified.`;
}

// 【補足】native 経路。tools: [] で組み込みツールを無効化し、strictMcpConfig で渡した MCP サーバー以外を
// 読み込ませず、allowedTools の 4 ツールだけ許可する。permissionMode 'dontAsk' は許可外ツールを
// 確認なしで拒否するモード。finally で必ずランタイムを閉じる。
async function runNative(task: string): Promise<void> {
  const runtime = new NativeDesktopTools();
  try {
    await runAgent(
      {
        model: process.env.CLAUDE_MODEL,
        tools: [],
        mcpServers: { cua_native: nativeServer(runtime) },
        strictMcpConfig: true,
        allowedTools: [
          'mcp__cua_native__observe_desktop',
          'mcp__cua_native__click_desktop',
          'mcp__cua_native__type_text',
          'mcp__cua_native__press_key',
        ],
        permissionMode: 'dontAsk',
        maxTurns: 40,
      },
      taskPrompt(task, 'native')
    );
  } finally {
    await runtime.close();
  }
}

// 【補足】mcp 経路。実行ファイルは環境変数 CUA_DRIVER_BIN（無ければ PATH 上の qwen-cua-driver）。
// `??` は左辺が null/undefined のときだけ右辺を使う演算子（空文字はそのまま使われる）。
async function runMcp(task: string): Promise<void> {
  const binary = process.env.CUA_DRIVER_BIN ?? 'qwen-cua-driver';
  await runAgent(
    {
      model: process.env.CLAUDE_MODEL,
      tools: [],
      mcpServers: {
        cua_driver: { type: 'stdio', command: binary, args: ['mcp'] },
      },
      strictMcpConfig: true,
      // A bare MCP server name enables all of its tools. Claude does not
      // support wildcard tool-name globs in this allowlist.
      // MCP サーバー名だけを書くと、そのサーバーの全ツールが有効になる。Claude はこの許可リストで
      // ツール名のワイルドカード（glob）指定をサポートしていない。
      allowedTools: ['mcp__cua_driver'],
      permissionMode: 'dontAsk',
      maxTurns: 40,
    },
    taskPrompt(task, 'mcp')
  );
}

const args = argumentsFromCli();
if (args.route === 'native') {
  await runNative(args.task);
} else {
  await runMcp(args.task);
}
