/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview `qwen agents session-send-mcp --url <endpoint>` (hidden).
 *
 * A stdio MCP server the daemon hands to a session agent's program (Claude
 * Code `--mcp-config`, Codex `-c mcp_servers.*`) for one run. Its single
 * tool, `session_send`, posts a message into the shared chat session by
 * calling the daemon's per-run endpoint with the per-run bearer token from
 * `QWEN_SESSION_SEND_TOKEN`.
 *
 * stdout is the MCP stream: nothing else may be written there. Diagnostics
 * go to stderr. The daemon spawns it as `qwen agents session-send-mcp`,
 * which cli.ts routes straight here before normal startup (no settings,
 * banners or update checks, nothing HOME-dependent: Codex starts MCP servers
 * with a minimal environment). This module stays light because config.ts
 * registers the command on every start; the MCP SDK and zod load from
 * `session-send-mcp-server.ts` only when the command runs.
 */
// 非公開の qwen agents session-send-mcp --url <endpoint> は、デーモンがセッションエージェントのプログラムに実行単位で渡す標準入出力 MCP サーバー。
// Claude Code には --mcp-config、Codex には -c mcp_servers.* で渡す。
// 唯一のツール session_send は、QWEN_SESSION_SEND_TOKEN の実行ごとの Bearer トークンで専用エンドポイントを呼び、共有チャットに投稿する。
// 標準出力は MCP の通信専用で、診断は標準エラーに出す。
// デーモンがこのコマンドを起動すると cli.ts は通常の起動処理より先にここへ振り分ける。
// Codex は最小限の環境で MCP サーバーを起動するため、設定やバナー、更新確認、HOME に依存する処理を介さない。
// config.ts は毎回このコマンドを登録するので、MCP SDK と zod の読み込みは実行時まで遅らせ、session-send-mcp-server.ts が担当する。

// 【補足】このファイルの役割（補足）: session_send の「軽い部分」を集めたモジュール。
// - 定数（環境変数名・ツール名・モデル向け説明文）と、デーモンへの POST 処理 postSessionSend()。
// - yargs 用のコマンド定義 sessionSendMcpCommand（../agents.ts が `qwen agents` 配下に登録。describe: false でヘルプに出さない）。
// - ../../cli.ts の高速経路用の引数解析 readSessionSendMcpUrl()。
// デーモン側でこのコマンドと URL・トークンを組み立てるのは ../../serve/session-agents/ 配下と
// ../../serve/routes/session-agents.ts（POST の受け口）。
import type { Argv, CommandModule } from 'yargs';

export const SESSION_SEND_TOKEN_ENV = 'QWEN_SESSION_SEND_TOKEN';
export const SESSION_SEND_TOOL_NAME = 'session_send';
const POST_TIMEOUT_MS = 30_000;

// 【補足】以下 2 つの文字列は MCP のツール説明としてモデル（LLM）にそのまま見せるプロンプトの一部。
// 文面を変えるとモデルの振る舞い（いつ・どう session_send を使うか）が変わるため、評価が必要とされている。

// TODO(multi-agent): model-facing text — needs eval before release
// モデルに提示する文面なので、リリース前に評価が必要。
export const SESSION_SEND_DESCRIPTION =
  'Post a message into the shared conversation; mention @AgentName to ask another agent.';
// TODO(multi-agent): model-facing text — needs eval before release
// モデルに提示する文面なので、リリース前に評価が必要。
export const SESSION_SEND_TEXT_DESCRIPTION = 'The message to post (Markdown).';

/**
 * POSTs `text` to the daemon. Resolves with the tool's answer ("sent"),
 * rejects with a message the model can read.
 */
// text をデーモンに POST する。
// 成功するとツールの応答「sent」で解決し、失敗するとモデルが読めるメッセージを添えて拒否する。
export async function postSessionSend(
  url: string,
  token: string | undefined,
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  // 【補足】トークンが無ければ送信せずに失敗させる。成功（2xx）なら 'sent'。失敗時は、応答本文が JSON なら
  // message（無ければ error）をステータスに添えてエラー文にする。30 秒で中断（AbortSignal.timeout）。
  // fetchImpl はテストでモックに差し替えるための引数。
  if (!token) throw new Error(`${SESSION_SEND_TOKEN_ENV} is not set.`);
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(POST_TIMEOUT_MS),
  });
  if (response.ok) return 'sent';
  let detail = `HTTP ${response.status}`;
  try {
    const body = (await response.json()) as {
      error?: unknown;
      message?: unknown;
    };
    const message = typeof body.message === 'string' ? body.message : undefined;
    const code = typeof body.error === 'string' ? body.error : undefined;
    if (message || code) detail = `${detail}: ${message ?? code}`;
  } catch {
    // Not JSON.
    // JSON 形式ではない。
  }
  throw new Error(`Could not post the message (${detail}).`);
}

interface SessionSendMcpArgs {
  url: string;
}

// 【補足】通常の yargs 経由でこのコマンドが実行された場合の定義（通常は cli.ts の高速経路が先に処理するので、
// こちらは高速経路を通らない起動方法向けの受け皿）。`as unknown as Argv<...>` は yargs の型推論が
// 引数型と合わないのを二段キャストで合わせているだけで、実行時の意味はない。
export const sessionSendMcpCommand: CommandModule<object, SessionSendMcpArgs> =
  {
    command: 'session-send-mcp',
    describe: false,
    builder: (yargs: Argv) =>
      yargs.option('url', {
        type: 'string',
        demandOption: true,
        describe: 'Per-run session_send endpoint on the local daemon.',
      }) as unknown as Argv<SessionSendMcpArgs>,
    handler: async (argv) => {
      const { runSessionSendMcp } = await import(
        './session-send-mcp-server.js'
      );
      await runSessionSendMcp(argv.url);
    },
  };

/**
 * `--url <endpoint>` / `--url=<endpoint>` from the argv after
 * `agents session-send-mcp`, for cli.ts's fast path. Undefined when absent,
 * empty, or given anything else (the daemon passes exactly this).
 */
// cli.ts の高速起動経路用に、agents session-send-mcp に続く引数から --url <endpoint> または --url=<endpoint> を読む。
// 省略、空の値、それ以外の書式なら undefined。
// デーモンはこの書式だけを渡す。
export function readSessionSendMcpUrl(
  argv: readonly string[],
): string | undefined {
  // 【補足】--url 以外のトークンが 1 つでもあれば即 undefined（想定外の引数は受け付けない厳格な解析）。
  // --url が複数回あれば最後の値が残る。`url || undefined` で空文字も undefined に正規化する。
  let url: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--url' && i + 1 < argv.length) {
      url = argv[++i];
    } else if (arg.startsWith('--url=')) {
      url = arg.slice('--url='.length);
    } else {
      return undefined;
    }
  }
  return url || undefined;
}
