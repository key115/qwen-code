/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `qwen serve` daemon — reverse tool channel (issue #5626, Phase 2),
 * end-to-end against a REAL `qwen --acp` child.
 *
 * The Chrome extension cannot be a listening MCP server: it hosts MCP tools
 * that the agent (running inside the daemon's ACP child) reaches by carrying
 * `mcp_message` JSON-RPC frames over the daemon WS. This test boots a real
 * daemon (with `QWEN_SERVE_CLIENT_MCP_OVER_WS=1`), connects a headless `ws`
 * client standing in for the extension, and exercises the full round-trip
 * WITHOUT any LLM turn:
 *
 *   1. `initialize` the ACP WS connection.
 *   2. `session/new` → spawns the real ACP child; the child's session
 *      `McpClientManager` binds `sendSdkMcpMessage` to the
 *      `qwen/control/client_mcp/message` ext-method (child → parent).
 *   3. `mcp_register { server }` → the serve provider adds an SDK-type runtime
 *      MCP server in the child; the child runs the MCP `initialize` /
 *      `tools/list` handshake, which round-trips back over the WS as
 *      `mcp_message` frames.
 *   4. The test answers those frames with a canned catalog (one tool).
 *   5. Assert the daemon acks `mcp_registered { toolCount: 1 }` AND the
 *      child's tool registry surfaces the client-hosted tool at
 *      `GET /workspace/mcp/<server>/tools`.
 *
 * Tool DISCOVERY needs no model completion — only session creation + the
 * registration handshake. The model side is backed by a local
 * OpenAI-compatible fake so the daemon boots without API keys; no prompt is
 * ever sent here.
 *
 * 日本語
 * `qwen serve` daemon — 逆方向ツールチャネル（issue #5626 Phase 2）を、本物の
 * `qwen --acp` 子プロセスに対してエンドツーエンドで検証する。
 *
 * Chrome 拡張機能は待ち受け型の MCP サーバーにはなれない。拡張機能は MCP ツールを
 * ホストし、エージェント（daemon の ACP 子プロセス内で動く）は daemon の WS 上で
 * `mcp_message` JSON-RPC フレームを運ぶことでそのツールに到達する。このテストは本物の
 * daemon を（`QWEN_SERVE_CLIENT_MCP_OVER_WS=1` 付きで）起動し、拡張機能の代役となる
 * ヘッドレスな `ws` クライアントを接続して、LLM のターンを一切使わずに往復全体を確認する:
 *
 *   1. ACP の WS 接続を `initialize` する。
 *   2. `session/new` → 本物の ACP 子プロセスが起動する。子のセッション用
 *      `McpClientManager` は `sendSdkMcpMessage` を ext メソッド
 *      `qwen/control/client_mcp/message`（子 → 親）に結び付ける。
 *   3. `mcp_register { server }` → serve 側のプロバイダーが子プロセスに SDK 型の実行時
 *      MCP サーバーを追加する。子は MCP の `initialize` / `tools/list` ハンドシェイクを行い、
 *      それが `mcp_message` フレームとして WS 経由で戻ってくる。
 *   4. テストはそれらのフレームに用意済みのカタログ（ツール 1 つ）で応答する。
 *   5. daemon が `mcp_registered { toolCount: 1 }` を返すこと、および子プロセスのツール
 *      レジストリが `GET /workspace/mcp/<server>/tools` でクライアントホストのツールを
 *      公開することを検証する。
 *
 * ツールの「発見（discovery）」にはモデルの補完は不要で、セッション作成と登録ハンドシェイク
 * だけで済む。モデル側はローカルの OpenAI 互換フェイクサーバーで代用し、API キーなしで daemon
 * を起動できるようにしている。発見テストではプロンプトは一切送らない。
 * 【注意: 実装との差異】「プロンプトは一切送らない」は発見テストについてのみ正しい。後から
 * 追加された 2 つ目の tools/call テストは、フェイクモデルにツール呼び出しを返させるために
 * 実際にプロンプトを送る（下の beforeAll と 2 つ目のテストを参照）。
 */

// 【補足】このファイルの役割: 「クライアント（ブラウザー拡張など）側がホストする MCP サーバー」
// を daemon の WebSocket（`/acp`）経由でエージェントに接続する「逆方向ツールチャネル」の結合テスト。
// - 通常の MCP はエージェントがサーバーへ接続しに行くが、ここではクライアントが WS 上で
//   `mcp_register` を送り、以降の MCP JSON-RPC を `mcp_message` フレームとして中継する。
// - 関連実装: packages/cli/src/acp-integration/acpAgent.ts（実行時 MCP 追加のセッションへの展開）、
//   daemon の WS ルートと serve 側プロバイダー（packages/cli/src/serve 配下）【推測】。
// - フェイク LLM は ../fake-openai-server.ts の startFakeOpenAIServer を使う。

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN =
  process.env['TEST_CLI_PATH'] ??
  path.resolve(__dirname, '../../packages/cli/dist/index.js');
const TOKEN = 'client-mcp-integ-secret';
// The 10s production handshake budget is a desktop budget, not a shared-runner
// one: macOS E2E shards died on it in #11030 and reddened again in #11034.
// Match qwen-serve-routes.test.ts.
// 本番の 10 秒のハンドシェイク予算はデスクトップ向けの値で、共有 CI ランナー向けではない。
// macOS の E2E シャードは #11030 でこれが原因で落ち、#11034 でも再び赤くなった。
// qwen-serve-routes.test.ts と値をそろえている。
const ACP_INITIALIZE_TIMEOUT_MS = 60_000;
const REPO_ROOT = path.resolve(__dirname, '../..');

// WS upgrade + child spawn need `pgrep`-free POSIX teardown only; the suite is
// platform-agnostic, but daemon SIGTERM teardown is cleaner on POSIX. Keep it
// running everywhere `ws` works.
//
// 日本語
// WS のアップグレードと子プロセス起動に必要なのは `pgrep` を使わない POSIX 式の後始末だけ。
// スイート自体はプラットフォーム非依存だが、daemon の SIGTERM による停止は POSIX のほうが
// きれいに行える。`ws` が動く環境ではどこでも実行する（Windows のみスキップ）。
// 【補足】SKIP_PROMPTED_MODEL_TEST はコンテナサンドボックス実行時に、フェイクモデルへ
// プロンプトを送る 2 つ目のテストだけをスキップするためのフラグ（理由はテスト直前のコメント参照）。
const SKIP = process.platform === 'win32';
const SANDBOX_MODE = process.env['QWEN_SANDBOX']?.toLowerCase().trim();
const SKIP_PROMPTED_MODEL_TEST = Boolean(
  SANDBOX_MODE && SANDBOX_MODE !== 'false' && SANDBOX_MODE !== '0',
);
const describeMaybe = SKIP ? describe.skip : describe;
const itPromptedModelMaybe = SKIP_PROMPTED_MODEL_TEST ? it.skip : it;

let daemon: ChildProcess;
let port = 0;
let base = '';
let fakeServer: FakeOpenAIServer;
let homeDir = '';

// Sentinel embedded in the tool-call test's prompt. The fake model only emits a
// `chrome_read_page` tool call when it sees this marker AND the conversation
// does not yet carry a tool result — so the discovery test (which never
// prompts) and any other turn keep getting a plain assistant reply.
//
// 日本語
// ツール呼び出しテストのプロンプトに埋め込む目印（sentinel）。フェイクモデルは、この目印が
// あり、かつ会話にまだツール結果が含まれていないときだけ `chrome_read_page` のツール呼び出しを
// 返す。そのため発見テスト（プロンプトを送らない）やその他のターンは普通のアシスタント応答を受け取る。
const READ_PAGE_PROMPT_SENTINEL = 'CLIENT_MCP_CALL_READ_PAGE';
const FINAL_ASSISTANT_TEXT = 'done — read the page';
// The agent registers MCP tools under their fully-qualified
// `mcp__<server>__<tool>` name (see `DiscoveredMCPTool`), and a tool call must
// use the EXACT registered name to resolve in the tool registry. A real model
// is handed this fully-qualified name in the tool declarations / via ToolSearch,
// so the fake model emits it verbatim. The reverse channel still forwards the
// bare `chrome_read_page` to the client-hosted server (the prefix is the
// agent-side registry id, stripped before the MCP `tools/call`).
//
// 日本語
// エージェントは MCP ツールを完全修飾名 `mcp__<server>__<tool>` で登録し（`DiscoveredMCPTool`
// 参照）、ツール呼び出しがツールレジストリで解決されるには登録名と「完全一致」する名前が必要。
// 本物のモデルにはツール宣言 / ToolSearch 経由でこの完全修飾名が渡されるので、フェイクモデルも
// それをそのまま出力する。逆方向チャネルがクライアント側サーバーへ転送するのは接頭辞なしの
// `chrome_read_page` のまま（接頭辞はエージェント側レジストリの ID で、MCP の `tools/call` の前に外される）。
const CLIENT_MCP_SERVER = 'chrome-tools';
const READ_PAGE_TOOL_NAME = `mcp__${CLIENT_MCP_SERVER}__chrome_read_page`;

beforeAll(async () => {
  if (SKIP) return;
  // Two-step mock conversation for the reverse-channel tools/call test:
  //   turn 1 (prompt carries the sentinel, no tool result yet) → emit a
  //           `chrome_read_page` tool_call so the agent drives the client-hosted
  //           MCP tool over the reverse WS channel;
  //   turn 2 (the tool result has been fed back) → a normal final assistant
  //           message, ending the turn.
  // Branching on whether `messages` already contains a tool result keeps the
  // mock stateless across retries; the request counter is left to the harness.
  //
  // 日本語
  // 逆方向チャネルの tools/call テスト用の 2 段階のモック会話:
  //   ターン 1（プロンプトに目印があり、まだツール結果が無い）→ `chrome_read_page` の
  //            tool_call を返し、エージェントに逆方向 WS チャネル経由でクライアントホストの
  //            MCP ツールを実行させる。
  //   ターン 2（ツール結果が会話に戻された）→ 通常の最終アシスタントメッセージを返し、ターンを終える。
  // `messages` に既にツール結果が含まれるかどうかで分岐することで、リトライをまたいでも
  // モックを状態を持たない（stateless）実装にできる。リクエスト回数の記録はハーネスに任せる。
  // 【補足】ツール結果の有無は、OpenAI 形式の `"role":"tool"` / `"tool_call_id"` を
  // JSON 文字列に含むかどうかで判定している。
  fakeServer = await startFakeOpenAIServer(({ body }) => {
    const messages = JSON.stringify(body['messages'] ?? []);
    const wantsReadPage = messages.includes(READ_PAGE_PROMPT_SENTINEL);
    const hasToolResult =
      messages.includes('"role":"tool"') || messages.includes('"tool_call_id"');
    if (wantsReadPage && !hasToolResult) {
      return { toolCalls: [fakeToolCall(READ_PAGE_TOOL_NAME, {})] };
    }
    if (wantsReadPage && hasToolResult) {
      return { content: FINAL_ASSISTANT_TEXT };
    }
    return {
      content: 'unused — this suite only prompts in the tools/call test',
    };
  });
  homeDir = mkdtempSync(path.join(tmpdir(), 'qwen-serve-client-mcp-home-'));
  // 【補足】daemon をリポジトリルートをワークスペースとして起動する。HOME を一時ディレクトリに
  // 差し替えて開発者のユーザー設定を読み込まないようにし、モデル接続先はフェイクサーバーに向ける。
  daemon = spawn(
    process.execPath,
    [
      CLI_BIN,
      'serve',
      '--port',
      '0',
      '--token',
      TOKEN,
      '--hostname',
      '127.0.0.1',
      '--workspace',
      REPO_ROOT,
      // Client MCP contracts, not host-load admission, are under test
      // here; keep a shared runner's load out of session creation.
      // ここで検証するのはクライアント MCP の契約であり、ホスト負荷による受付制御ではない。
      // 共有 CI ランナーの負荷がセッション作成に影響しないようにする。
      '--no-load-admission',
      '--initialize-timeout-ms',
      String(ACP_INITIALIZE_TIMEOUT_MS),
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        HOME: homeDir,
        OPENAI_API_KEY: 'fake-key',
        OPENAI_BASE_URL: fakeServer.baseUrl,
        OPENAI_MODEL: 'fake-model',
        QWEN_MODEL: 'fake-model',
        // Reverse tool channel opt-in (the contract is still gated).
        // 逆方向ツールチャネルを明示的に有効化する（この契約はまだフラグで制限されている）。
        QWEN_SERVE_CLIENT_MCP_OVER_WS: '1',
      },
    },
  );
  let stderr = '';
  daemon.stderr?.on('data', (c: Buffer) => {
    stderr += c.toString();
    if (process.env['DEBUG_CLIENT_MCP']) process.stderr.write(c);
  });
  // 【補足】stdout に "listening on http://127.0.0.1:<port>" が出るまで待ってポート番号を得る。
  // 15 秒以内に出ない、または daemon が先に終了した場合は stderr を含めて失敗させる。
  port = await new Promise<number>((resolve, reject) => {
    let buf = '';
    const bootTimer = setTimeout(
      () => reject(new Error(`daemon boot timeout\nstderr=${stderr}`)),
      15_000,
    );
    const onData = (chunk: Buffer) => {
      buf += chunk.toString();
      const m = buf.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        daemon.stdout?.off('data', onData);
        clearTimeout(bootTimer);
        resolve(Number(m[1]));
      }
    };
    daemon.stdout!.on('data', onData);
    daemon.once('exit', (c) => {
      clearTimeout(bootTimer);
      reject(new Error(`daemon exited with ${c}\nstderr=${stderr}`));
    });
  });
  base = `http://127.0.0.1:${port}`;
}, 40_000);

// 【補足】スイート終了時: daemon に SIGTERM を送り、5 秒で終わらなければ SIGKILL。
// その後フェイクモデルサーバーを閉じ、一時 HOME を削除する。
afterAll(async () => {
  if (!SKIP && daemon && daemon.exitCode === null) {
    daemon.kill('SIGTERM');
    await new Promise((r) => {
      const t = setTimeout(() => {
        try {
          daemon.kill('SIGKILL');
        } catch {
          /* gone */
          // 既に終了済み（kill が失敗しても問題ない）。
        }
        r(undefined);
      }, 5_000);
      daemon.once('exit', () => {
        clearTimeout(t);
        r(undefined);
      });
    });
  }
  await fakeServer?.close();
  if (homeDir) rmSync(homeDir, { recursive: true, force: true });
}, 15_000);

/** Canned text the client-hosted `chrome_read_page` tool returns on a call. （クライアントホストの `chrome_read_page` ツールが呼ばれたときに返す固定テキスト） */
const READ_PAGE_RESULT_TEXT = '<page markdown> hello from the chrome extension';

/**
 * A canned client-hosted MCP server: answers the daemon's reverse-channel
 * frames. Covers the discovery handshake (`initialize` / `tools/list` / ...)
 * AND an actual `tools/call` of `chrome_read_page`, returning a canned MCP
 * `CallToolResult`. `onReadPageCall` (when provided) records that the call
 * reached this stand-in extension over the reverse channel, with the args the
 * agent forwarded.
 *
 * 日本語
 * 用意済みの応答を返すクライアントホスト型 MCP サーバー（の代役）。daemon からの逆方向チャネルの
 * フレームに応答する。発見用ハンドシェイク（`initialize` / `tools/list` / ...）に加え、
 * `chrome_read_page` の実際の `tools/call` にも対応し、固定の MCP `CallToolResult` を返す。
 * `onReadPageCall`（指定時）は、呼び出しが逆方向チャネル経由でこの代役拡張機能に届いたことと、
 * エージェントが転送した引数を記録する。
 *
 * 【補足】戻り値は WS に送り返す `mcp_message` フレーム。payload に id が無い JSON-RPC
 * メッセージは通知（notification）なので応答不要で undefined を返す。未知のメソッドには
 * JSON-RPC の標準エラーコード -32601（Method not found）、未知のツールには -32602
 * （Invalid params）を返す。frame.id は daemon が往復の対応付けに使う ID で、そのまま返す。
 */
function answerHandshakeFrame(
  frame: {
    id: string;
    server: string;
    payload: {
      id?: number | string;
      method?: string;
      params?: { name?: string; arguments?: unknown };
    };
  },
  onReadPageCall?: (args: unknown) => void,
):
  | { type: 'mcp_message'; id: string; server: string; payload: unknown }
  | undefined {
  const { payload } = frame;
  if (payload.id === undefined || payload.id === null) return undefined; // notification （通知なので応答しない）
  let result: unknown;
  switch (payload.method) {
    case 'initialize':
      result = {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: frame.server, version: '0.0.1' },
      };
      break;
    case 'tools/list':
      result = {
        tools: [
          {
            name: 'chrome_read_page',
            description: 'Read the current page text',
            inputSchema: {
              type: 'object',
              properties: { selector: { type: 'string' } },
            },
          },
        ],
      };
      break;
    case 'tools/call': {
      // The reverse channel delivered a real model-driven tool call. Echo back
      // a canned MCP CallToolResult, exactly as the extension would after
      // reading the live page.
      // 逆方向チャネルがモデル主導の本物のツール呼び出しを届けた。拡張機能が実ページを
      // 読んだ後と同じように、固定の MCP CallToolResult を返す。
      const toolName = payload.params?.name;
      if (toolName !== 'chrome_read_page') {
        return {
          type: 'mcp_message',
          id: frame.id,
          server: frame.server,
          payload: {
            jsonrpc: '2.0',
            id: payload.id,
            error: {
              code: -32602,
              message: `unknown tool: ${String(toolName)}`,
            },
          },
        };
      }
      onReadPageCall?.(payload.params?.arguments);
      result = {
        content: [{ type: 'text', text: READ_PAGE_RESULT_TEXT }],
      };
      break;
    }
    case 'prompts/list':
      result = { prompts: [] };
      break;
    case 'resources/list':
      result = { resources: [] };
      break;
    default:
      return {
        type: 'mcp_message',
        id: frame.id,
        server: frame.server,
        payload: {
          jsonrpc: '2.0',
          id: payload.id,
          error: {
            code: -32601,
            message: `method not found: ${payload.method}`,
          },
        },
      };
  }
  return {
    type: 'mcp_message',
    id: frame.id,
    server: frame.server,
    payload: { jsonrpc: '2.0', id: payload.id, result },
  };
}

describeMaybe(
  'qwen serve — reverse tool channel (client-hosted MCP over WS)',
  () => {
    // 【補足】発見（discovery）テスト: WS で initialize → session/new → mcp_register の順に送り、
    // 子プロセスからの MCP ハンドシェイクに応答した結果、mcp_registered（toolCount=1）が返り、
    // REST の `GET /workspace/mcp/chrome-tools/tools` にもツールが現れることを確認する。
    // モデルへのプロンプトは送らない。
    it('discovers a client-hosted tool end-to-end via the ACP child', async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/acp`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });

      // Demux: ACP JSON-RPC replies (by id) and client-MCP frames (by type).
      // 受信メッセージの振り分け（demux）: ACP JSON-RPC の応答は id で、クライアント MCP の
      // フレームは type で区別する。
      // 【補足】1 本の WS 上に ACP の JSON-RPC と逆方向 MCP の独自フレームが混在するため、
      // 1 つの 'message' ハンドラーで種類ごとに処理を分けている。
      const acpReplies = new Map<number, Record<string, unknown>>();
      let registeredAck: Record<string, unknown> | undefined;
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        if (msg['type'] === 'mcp_message') {
          const reply = answerHandshakeFrame(
            msg as unknown as {
              id: string;
              server: string;
              payload: { id?: number | string; method?: string };
            },
          );
          if (reply) ws.send(JSON.stringify(reply));
          return;
        }
        if (msg['type'] === 'mcp_registered' || msg['type'] === 'mcp_error') {
          registeredAck = msg;
          return;
        }
        if (typeof msg['id'] === 'number') {
          acpReplies.set(msg['id'] as number, msg);
        }
      });

      // 【補足】指定 id の ACP 応答が acpReplies に入るまで 25ms 間隔でポーリングして待つ。
      const waitForAcp = (id: number, timeoutMs = 20_000) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const started = Date.now();
          const tick = () => {
            const r = acpReplies.get(id);
            if (r) return resolve(r);
            if (Date.now() - started > timeoutMs)
              return reject(
                new Error(`timeout waiting for ACP reply id=${id}`),
              );
            setTimeout(tick, 25);
          };
          tick();
        });

      // 1. initialize
      // 1. initialize（ACP 接続の初期化）
      ws.send(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {},
        }),
      );
      await waitForAcp(1);

      // 2. session/new — spawns the real ACP child + binds the session manager's
      // sendSdkMcpMessage to the client_mcp/message ext-method.
      // 2. session/new — 本物の ACP 子プロセスを起動し、セッションマネージャーの
      // sendSdkMcpMessage を ext メソッド client_mcp/message に結び付ける。
      ws.send(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'session/new',
          params: { cwd: REPO_ROOT },
        }),
      );
      const sessionReply = await waitForAcp(2, 30_000);
      const sessionId = (sessionReply['result'] as { sessionId?: string })
        ?.sessionId;
      expect(typeof sessionId).toBe('string');

      // 3. mcp_register — provider adds an SDK-type runtime server in the child;
      // the child's discovery handshake round-trips back over THIS WS.
      // 3. mcp_register — プロバイダーが子プロセスに SDK 型の実行時サーバーを追加する。
      // 子の発見ハンドシェイクはこの WS を通って往復する。
      ws.send(JSON.stringify({ type: 'mcp_register', server: 'chrome-tools' }));

      // 4. wait for the registration ack (proves the child discovered the tool).
      // 4. 登録完了の ack を待つ（子プロセスがツールを発見したことの証明）。
      await new Promise<void>((resolve, reject) => {
        const started = Date.now();
        const tick = () => {
          if (registeredAck) return resolve();
          if (Date.now() - started > 25_000)
            return reject(new Error('timeout waiting for mcp_registered'));
          setTimeout(tick, 25);
        };
        tick();
      });

      // A surprising `mcp_error` here means the round-trip broke somewhere in the
      // child → parent → WS chain; surface its code/message for triage.
      // ここで予期しない `mcp_error` が来た場合、子 → 親 → WS の連鎖のどこかで往復が壊れている。
      // 原因調査のためにそのコード/メッセージを表示する。
      expect(
        registeredAck,
        `expected mcp_registered, got ${JSON.stringify(registeredAck)}`,
      ).toMatchObject({ type: 'mcp_registered', server: 'chrome-tools' });
      expect(registeredAck?.['toolCount']).toBe(1);

      // 5. Secondary confirm: the child's tool registry surfaces the tool via the
      // workspace MCP tools route (REST, separate from the WS).
      // 5. 追加の確認: 子プロセスのツールレジストリが、ワークスペース MCP ツールのルート
      // （WS とは別の REST）経由でツールを公開していること。
      const toolsRes = await fetch(`${base}/workspace/mcp/chrome-tools/tools`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      expect(toolsRes.status).toBe(200);
      const toolsBody = (await toolsRes.json()) as {
        tools?: Array<{ name?: string; serverToolName?: string }>;
      };
      // Tool names may be server-prefixed in the registry; match the raw tool id
      // against both the registered `name` and the un-prefixed `serverToolName`.
      // レジストリ内のツール名にはサーバー接頭辞が付く場合があるので、生のツール ID を
      // 登録名 `name` と接頭辞なしの `serverToolName` の両方と照合する。
      const hasReadPage = (toolsBody.tools ?? []).some(
        (t) =>
          t.serverToolName === 'chrome_read_page' ||
          (t.name ?? '').includes('chrome_read_page'),
      );
      expect(hasReadPage).toBe(true);

      ws.close();
    }, 60_000);

    // FULL reverse-channel loop, end-to-end: this test drives the genuine
    // model→agent→tools/call→reverse-WS→ws-client→result path and asserts the
    // tool result is consumed by the agent's turn.
    //
    // The session-scoping fix (#5626) makes the runtime-added client-hosted MCP
    // server reach the PER-SESSION tool registry, not just the bootstrap one:
    //
    //   • `mcp_register` → `workspaceMcpRuntimeAdd` adds the server to the
    //     BOOTSTRAP/workspace Config (so discovery + `GET /workspace/mcp/.../tools`
    //     see it) AND fans the add out to every active session's manager
    //     (packages/cli/src/acp-integration/acpAgent.ts), binding THAT session's
    //     `sendSdkMcpMessage` (the `__clientMcpOverWs` reverse path).
    //   • A session created LATER also inherits the bootstrap Config's runtime MCP
    //     servers in `newSessionConfig` before `config.initialize()`.
    //
    // So a model-driven `tools/call` for `chrome_read_page` now resolves in the
    // session registry, crosses the reverse WS channel to this stand-in
    // extension, returns a `CallToolResult`, and the agent's turn consumes it.
    //
    // This test does session/new THEN mcp_register (the "register after a session
    // already exists" timing), exercising the fan-out path specifically.
    // Under container sandboxing, the ACP child cannot reach the host-loopback
    // fake model server used below; keep the discovery-only test running there.
    //
    // 日本語
    // 逆方向チャネルの完全なループをエンドツーエンドで検証する: 本物の
    // モデル → エージェント → tools/call → 逆方向 WS → ws クライアント → 結果 という経路を通し、
    // ツール結果がエージェントのターンで消費されることを確認する。
    //
    // セッションスコープの修正（#5626）により、実行時に追加されたクライアントホスト MCP サーバーは
    // ブートストラップ用だけでなく「セッションごとの」ツールレジストリにも届くようになった:
    //
    //   • `mcp_register` → `workspaceMcpRuntimeAdd` がサーバーをブートストラップ/ワークスペースの
    //     Config に追加し（これで発見と `GET /workspace/mcp/.../tools` に現れる）、さらにその追加を
    //     稼働中の全セッションのマネージャーへ展開する
    //     （packages/cli/src/acp-integration/acpAgent.ts）。その際にそのセッションの
    //     `sendSdkMcpMessage`（`__clientMcpOverWs` 逆方向経路）を結び付ける。
    //   • 後から作られたセッションも、`config.initialize()` の前に `newSessionConfig` の中で
    //     ブートストラップ Config の実行時 MCP サーバーを引き継ぐ。
    //
    // そのため、モデル主導の `chrome_read_page` の `tools/call` はセッションのレジストリで解決され、
    // 逆方向 WS チャネルを越えてこの代役拡張機能に届き、`CallToolResult` を返し、エージェントの
    // ターンがそれを消費する。
    //
    // このテストは session/new の「後に」mcp_register を行う（「セッションが既に存在する状態で
    // 登録する」タイミング）ので、特に展開（fan-out）経路を検証する。
    // コンテナサンドボックス下では ACP 子プロセスが下で使うホストのループバック上のフェイク
    // モデルサーバーに到達できないため、そこでは発見のみのテストだけを実行する。
    itPromptedModelMaybe(
      'drives a model→agent tools/call of chrome_read_page over the reverse WS channel and consumes the result',
      async () => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/acp`, {
          headers: { Authorization: `Bearer ${TOKEN}` },
        });
        await new Promise<void>((resolve, reject) => {
          ws.once('open', () => resolve());
          ws.once('error', reject);
        });

        // Records every reverse-channel `tools/call` frame the stand-in extension
        // saw, plus the forwarded arguments — this is the model→agent→child→parent→WS
        // path the discovery test never exercises.
        // 代役拡張機能が受け取った逆方向チャネルの `tools/call` フレームと、転送された引数を
        // すべて記録する — これは発見テストでは通らない モデル → エージェント → 子 → 親 → WS の経路。
        const readPageCalls: unknown[] = [];

        const acpReplies = new Map<number, Record<string, unknown>>();
        let registeredAck: Record<string, unknown> | undefined;
        ws.on('message', (data) => {
          const msg = JSON.parse(data.toString()) as Record<string, unknown>;
          if (msg['type'] === 'mcp_message') {
            // Same canned client-hosted MCP server as the discovery test, now also
            // answering `tools/call`. Record `chrome_read_page` invocations so the
            // assertions below can prove the reverse round-trip fired.
            // 発見テストと同じ固定応答のクライアントホスト MCP サーバーで、今回は `tools/call` にも
            // 応答する。`chrome_read_page` の呼び出しを記録し、下のアサーションで逆方向の往復が
            // 実際に起きたことを証明できるようにする。
            const reply = answerHandshakeFrame(
              msg as unknown as {
                id: string;
                server: string;
                payload: {
                  id?: number | string;
                  method?: string;
                  params?: { name?: string; arguments?: unknown };
                };
              },
              (args) => readPageCalls.push(args),
            );
            if (reply) ws.send(JSON.stringify(reply));
            return;
          }
          if (msg['type'] === 'mcp_registered' || msg['type'] === 'mcp_error') {
            registeredAck = msg;
            return;
          }
          if (typeof msg['id'] === 'number') {
            acpReplies.set(msg['id'] as number, msg);
          }
        });

        const waitForAcp = (id: number, timeoutMs = 20_000) =>
          new Promise<Record<string, unknown>>((resolve, reject) => {
            const started = Date.now();
            const tick = () => {
              const r = acpReplies.get(id);
              if (r) return resolve(r);
              if (Date.now() - started > timeoutMs)
                return reject(
                  new Error(`timeout waiting for ACP reply id=${id}`),
                );
              setTimeout(tick, 25);
            };
            tick();
          });

        // 1. initialize + 2. session/new (real ACP child) — identical to discovery.
        // 1. initialize + 2. session/new（本物の ACP 子プロセス）— 発見テストと同じ。
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {},
          }),
        );
        await waitForAcp(1);
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'session/new',
            params: { cwd: REPO_ROOT },
          }),
        );
        const sessionReply = await waitForAcp(2, 30_000);
        const sessionId = (sessionReply['result'] as { sessionId?: string })
          ?.sessionId as string;
        expect(typeof sessionId).toBe('string');

        // 3. mcp_register chrome-tools + wait for the ack (tool discovered).
        // 3. chrome-tools を mcp_register し、ack を待つ（ツール発見済み）。
        ws.send(
          JSON.stringify({ type: 'mcp_register', server: 'chrome-tools' }),
        );
        await new Promise<void>((resolve, reject) => {
          const started = Date.now();
          const tick = () => {
            if (registeredAck) return resolve();
            if (Date.now() - started > 25_000)
              return reject(new Error('timeout waiting for mcp_registered'));
            setTimeout(tick, 25);
          };
          tick();
        });
        expect(
          registeredAck,
          `expected mcp_registered, got ${JSON.stringify(registeredAck)}`,
        ).toMatchObject({ type: 'mcp_registered', server: 'chrome-tools' });
        expect(registeredAck?.['toolCount']).toBe(1);

        // 4. Pin the session to `yolo` so the model-emitted tool call auto-approves
        // (no human in the loop on the WS) — otherwise a `permission_request` would
        // stall the turn forever. Matches the daemon's intended "extension drives
        // tools unattended" posture.
        // 4. セッションを `yolo` モードに固定し、モデルが出したツール呼び出しを自動承認させる
        // （WS 側に人間はいない）。そうしないと `permission_request` でターンが永遠に止まる。
        // daemon が想定する「拡張機能が無人でツールを動かす」運用に合わせている。
        const modeRes = await fetch(
          `${base}/session/${sessionId}/approval-mode`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${TOKEN}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ mode: 'yolo' }),
          },
        );
        expect(modeRes.status).toBe(200);

        // 5. Drive a real prompt over REST. The fake model returns a
        // `chrome_read_page` tool_call on this turn (see beforeAll), so the agent
        // must invoke the client-hosted tool through the reverse WS channel.
        // 5. REST で本物のプロンプトを送る。このターンではフェイクモデルが `chrome_read_page` の
        // tool_call を返す（beforeAll 参照）ので、エージェントは逆方向 WS チャネル経由で
        // クライアントホストのツールを呼び出さなければならない。
        // 【補足】prompt ルートは 202 Accepted を即座に返し（非同期実行）、応答の promptId と
        // その時点の lastEventId を使って後から SSE で結果を追う設計。
        const promptRes = await fetch(`${base}/session/${sessionId}/prompt`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${TOKEN}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            prompt: [
              {
                type: 'text',
                text: `${READ_PAGE_PROMPT_SENTINEL}: read the current browser page and summarize it.`,
              },
            ],
          }),
        });
        expect(promptRes.status).toBe(202);
        const { promptId, lastEventId } = (await promptRes.json()) as {
          promptId: string;
          lastEventId: number;
        };
        expect(typeof promptId).toBe('string');

        // 6. Subscribe to the session SSE stream from the cursor BEFORE this turn so
        // no tool_call / tool_call_update / turn_complete frame is missed. Collect
        // until `turn_complete` for THIS promptId (or timeout).
        // 6. このターンより前のカーソル（Last-Event-ID）からセッションの SSE ストリームを購読し、
        // tool_call / tool_call_update / turn_complete のフレームを取りこぼさないようにする。
        // この promptId の `turn_complete` が来るまで（またはタイムアウトまで）収集する。
        // 【補足】fetch の body を ReadableStream として読み、"\n\n" 区切りの SSE フレームを
        // 自前でパースしている（event: 行と data: 行を取り出す）。
        const sseAbort = new AbortController();
        const events: Array<{ type: string; data: unknown }> = [];
        const sseDone = (async () => {
          const res = await fetch(`${base}/session/${sessionId}/events`, {
            headers: {
              Authorization: `Bearer ${TOKEN}`,
              Accept: 'text/event-stream',
              'Last-Event-ID': String(lastEventId),
            },
            signal: sseAbort.signal,
          });
          if (!res.ok || !res.body)
            throw new Error(`SSE open failed: ${res.status}`);
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = '';
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              buf += decoder.decode(value, { stream: true });
              // Parse complete SSE frames (separated by a blank line).
              // 完結した SSE フレーム（空行区切り）をパースする。
              let sep: number;
              while ((sep = buf.indexOf('\n\n')) !== -1) {
                const rawFrame = buf.slice(0, sep);
                buf = buf.slice(sep + 2);
                let evType = 'message';
                const dataLines: string[] = [];
                for (const line of rawFrame.split('\n')) {
                  if (line.startsWith('event:')) evType = line.slice(6).trim();
                  else if (line.startsWith('data:'))
                    dataLines.push(line.slice(5).trim());
                }
                if (dataLines.length === 0) continue; // heartbeat / comment （ハートビートまたはコメント行）
                let parsed: unknown;
                try {
                  parsed = JSON.parse(dataLines.join('\n'));
                } catch {
                  continue;
                }
                const env = parsed as { type?: string; data?: unknown };
                events.push({ type: env.type ?? evType, data: env.data });
                const isTurnComplete =
                  (env.type ?? evType) === 'turn_complete' &&
                  (env.data as { promptId?: string })?.promptId === promptId;
                if (isTurnComplete) return;
              }
            }
          } finally {
            reader.cancel().catch(() => {});
          }
        })();

        // 7. Wait for the turn to complete (consuming the tool result) or time out.
        // 7. ターンの完了（ツール結果の消費）またはタイムアウト（40 秒）を待つ。
        let timedOut = false;
        await Promise.race([
          sseDone,
          new Promise<void>((resolve) =>
            setTimeout(() => {
              timedOut = true;
              resolve();
            }, 40_000),
          ),
        ]);
        sseAbort.abort();
        await sseDone.catch(() => {});
        if (timedOut) {
          // A timeout (vs. a clean turn_complete) usually means the model call never
          // reached the fake server — most often a localhost-bypassing HTTP proxy in
          // the dev env. Surface the request count + event trace for triage.
          // （きれいな turn_complete ではなく）タイムアウトした場合、たいていはモデル呼び出しが
          // フェイクサーバーに届いていない — 多くは開発環境の、localhost を除外しない HTTP プロキシが
          // 原因。原因調査のためにリクエスト数とイベントの履歴を表示する。
          throw new Error(
            `timeout waiting for turn_complete; fakeReqs=${fakeServer.requests.length} ` +
              `readPageCalls=${readPageCalls.length} ` +
              `events=${JSON.stringify(
                events.map((e) => ({
                  t: e.type,
                  u: (
                    e.data as {
                      update?: { sessionUpdate?: string; status?: string };
                    }
                  )?.update?.sessionUpdate,
                  s: (e.data as { update?: { status?: string } })?.update
                    ?.status,
                })),
              )}`,
          );
        }

        // Collect the tool-call lifecycle the agent surfaced for THIS turn.
        // このターンでエージェントが公開したツール呼び出しのライフサイクル（tool_call /
        // tool_call_update）を集める。
        const toolCallUpdates = events.filter(
          (e) =>
            e.type === 'session_update' &&
            ((e.data as { update?: { sessionUpdate?: string } })?.update
              ?.sessionUpdate === 'tool_call' ||
              (e.data as { update?: { sessionUpdate?: string } })?.update
                ?.sessionUpdate === 'tool_call_update'),
        );
        const readPageUpdate = toolCallUpdates.find((e) => {
          const u =
            (e.data as { update?: Record<string, unknown> })?.update ?? {};
          const meta = u['_meta'] as { toolName?: string } | undefined;
          const contentText = JSON.stringify(u['content'] ?? '');
          return (
            meta?.toolName === 'chrome_read_page' ||
            contentText.includes('chrome_read_page') ||
            String(u['title'] ?? '').includes('chrome_read_page')
          );
        });

        // ── The model→agent dispatch fired ──────────────────────────────────────
        // The model emitted a `chrome_read_page` tool call (the fake server saw the
        // prompt) and the agent surfaced a tool_call(_update) for it — i.e. the
        // prompt is wired through to the agent's tool dispatcher for the
        // client-hosted tool name.
        // ── モデル → エージェントへのディスパッチが起きた ──
        // モデルが `chrome_read_page` のツール呼び出しを出し（フェイクサーバーがプロンプトを受信）、
        // エージェントがそれに対する tool_call(_update) を公開した — つまりプロンプトが
        // クライアントホストのツール名についてエージェントのツールディスパッチャーまでつながっている。
        expect(fakeServer.requests.length).toBeGreaterThanOrEqual(1);
        expect(
          readPageUpdate,
          `expected a tool_call(_update) naming chrome_read_page; ` +
            `events=${JSON.stringify(events.map((e) => e.type))}`,
        ).toBeDefined();

        // ── SUCCESS PATH (session-scoped runtime MCP — #5626) ───────────────────
        // (a) The stand-in extension RECEIVED the reverse `tools/call`: the agent
        // resolved `chrome_read_page` in the SESSION registry, bound the session's
        // `sendSdkMcpMessage`, and the frame crossed the WS to this client.
        // ── 成功経路（セッションスコープの実行時 MCP — #5626）──
        // (a) 代役拡張機能が逆方向の `tools/call` を「受信した」: エージェントが `chrome_read_page`
        // をセッションのレジストリで解決し、セッションの `sendSdkMcpMessage` を使い、
        // フレームが WS を越えてこのクライアントに届いた。
        expect(
          readPageCalls.length,
          `expected the reverse tools/call to reach the ws client; ` +
            `updates=${JSON.stringify(
              toolCallUpdates.map(
                (e) =>
                  (e.data as { update?: { status?: string } })?.update?.status,
              ),
            )}`,
        ).toBeGreaterThanOrEqual(1);
        // The model emitted args `{}`, forwarded verbatim over the reverse channel.
        // モデルが出した引数 `{}` が逆方向チャネルでそのまま転送されている。
        expect(typeof readPageCalls[0]).toBe('object');

        // (b) The agent CONSUMED the result — the tool call reached `completed`.
        // (b) エージェントが結果を「消費した」— ツール呼び出しが `completed` に到達した。
        const completed = toolCallUpdates.some(
          (e) =>
            (e.data as { update?: { status?: string } })?.update?.status ===
            'completed',
        );
        expect(
          completed,
          `expected a completed tool_call_update for chrome_read_page; ` +
            `statuses=${JSON.stringify(
              toolCallUpdates.map(
                (e) =>
                  (e.data as { update?: { status?: string } })?.update?.status,
              ),
            )}`,
        ).toBe(true);

        // (c) The turn ended cleanly (the agent fed the tool result back to the
        // model, which returned its final assistant message).
        // (c) ターンが正常に終了した（エージェントがツール結果をモデルに戻し、モデルが
        // 最終アシスタントメッセージを返した）。
        const turnComplete = events.find(
          (e) =>
            e.type === 'turn_complete' &&
            (e.data as { promptId?: string })?.promptId === promptId,
        );
        expect(
          turnComplete,
          'expected a turn_complete for this prompt',
        ).toBeDefined();

        ws.close();
      },
      90_000,
    );
  },
);
