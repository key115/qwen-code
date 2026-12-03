/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// デーモン（`qwen serve` 相当の常駐 HTTP サーバー）経由のセッションで、Qwen が起動したローカル stdio MCP ツールに
// 「呼び出しコンテキスト」（_meta['qwen-code/invocation'] に sessionId・promptId）が正しく届き、
// 一方で親プロセスだけが持つ秘密の能力値（環境変数 QWEN_CODE_PRIVATE_ACP_CAPABILITY）が MCP サーバーへ
// 漏れないことを検証する E2E テスト。
// 構成: テスト → MCP クライアント（@modelcontextprotocol/sdk）→ serve-bridge（packages/sdk-typescript/src/daemon-mcp/serve-bridge/bin.ts を tsx で実行）
//   → デーモン（integration-tests/cli/_daemon-harness.ts の spawnDaemon）→ エージェント → echo MCP サーバー
//   （integration-tests/fixtures/invocation-context-echo.mjs。受け取った引数と _meta をファイルに 1 行ずつ記録する）。
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { describe, expect, it } from 'vitest';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';
import {
  approveWorkspaceMcpServers,
  spawnDaemon,
  type SpawnedDaemon,
  writeWorkspaceSettings,
} from './_daemon-harness.js';

// 【補足】ESM では CommonJS の __dirname が無いので、import.meta.url から自前で求める（Java のクラスパス基準とは異なる）。
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const ECHO_SERVER = path.join(
  REPO_ROOT,
  'integration-tests',
  'fixtures',
  'invocation-context-echo.mjs',
);
const TSX_BIN = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const SERVE_BRIDGE_SOURCE = path.join(
  REPO_ROOT,
  'packages',
  'sdk-typescript',
  'src',
  'daemon-mcp',
  'serve-bridge',
  'bin.ts',
);
const ECHO_TOOL = 'mcp__invocation-echo__capture_invocation_context';
const INVOCATION_META_KEY = 'qwen-code/invocation';
const PROMPT_SENTINEL = 'CAPTURE_DAEMON_INVOCATION_CONTEXT';
const FINAL_ASSISTANT_TEXT = 'INVOCATION_CONTEXT_CAPTURED';
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// 【補足】ECHO_TOOL は MCP ツールの完全修飾名（mcp__<サーバー名>__<ツール名>）。PROMPT_SENTINEL はプロンプトに埋める目印で、
// 偽モデルはこれを見てツール呼び出しを返す。UUID_PATTERN は promptId が UUID 形式かを確かめる正規表現。

// 【補足】echo MCP サーバーがファイルに書く 1 件分の記録。privateCapabilityInEnv は秘密の環境変数が見えたかどうか。
type CaptureRecord = {
  arguments: Record<string, unknown>;
  metadata: Record<string, unknown> | null;
  privateCapabilityInEnv: boolean;
};

// 【補足】ブリッジの session_create ツールが返すセッション情報。
type BridgeSession = {
  sessionId: string;
  clientId?: string;
};

// 【補足】ProcessEnv（値が undefined になり得る）から文字列値だけを残す。StdioClientTransport の env は
// Record<string, string> を要求するため。`entry is [string, string]` は型述語で、filter 後の型を絞り込む。
function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

// 【補足】偽モデル用の判定: 最後の user メッセージに目印が含まれ、かつその後に tool メッセージ（ツール結果）が
// まだ無ければ true。つまり「まだツールを呼んでいない」状態なら echo ツールを呼ばせ、結果が返った後は最終テキストを返す。
function pendingSentinel(body: Record<string, unknown>): boolean {
  const messages = body['messages'];
  if (!Array.isArray(messages)) return false;
  const userIndex = messages.findLastIndex(
    (message) =>
      typeof message === 'object' &&
      message !== null &&
      (message as Record<string, unknown>)['role'] === 'user',
  );
  if (userIndex === -1) return false;
  if (!JSON.stringify(messages[userIndex]).includes(PROMPT_SENTINEL)) {
    return false;
  }
  return !messages
    .slice(userIndex + 1)
    .some(
      (message) =>
        typeof message === 'object' &&
        message !== null &&
        (message as Record<string, unknown>)['role'] === 'tool',
    );
}

// 【補足】MCP ブリッジのツールを呼び、結果のテキスト部分を JSON としてパースして返す。エラーなら例外を投げる。
// `<T>` はジェネリクス（Java と同様だが、実行時の型チェックは無く `as T` は単なる型の主張）。
async function callBridgeTool<T>(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as Array<{ type?: string; text?: string }>;
  const text = content.find((item) => item.type === 'text')?.text;
  if (!text || result.isError) {
    throw new Error(`${name} failed: ${JSON.stringify(result)}`);
  }
  return JSON.parse(text) as T;
}

describe('trusted daemon invocation context', () => {
  // 【補足】検証の流れ:
  // 1. ワークスペース設定で echo MCP サーバーを信頼済み・yolo（自動承認）として登録し、デーモンを起動する。
  // 2. serve-bridge に MCP クライアントで接続し、session_create → prompt を呼ぶ。
  // 3. 偽モデルが echo ツールを呼ばせ、echo サーバーが記録ファイルに 1 件書く。
  // 4. 記録の引数、秘密の環境変数が見えていないこと、_meta の呼び出しコンテキスト（version / sessionId / UUID の promptId）、
  //    そして originatorClientId が含まれないことを確認する。
  it('reaches a Qwen-launched local stdio MCP tool without leaking the private capability', async ({
    skip,
  }) => {
    skip(process.platform === 'win32', 'requires the POSIX daemon harness');
    const root = mkdtempSync(path.join(tmpdir(), 'qwen-daemon-invocation-'));
    const workspace = path.join(root, 'workspace');
    const home = path.join(root, 'home');
    const captureFile = path.join(root, 'capture.jsonl');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(home, { recursive: true });

    const fakeModel = await startFakeOpenAIServer(({ body }) =>
      pendingSentinel(body)
        ? { toolCalls: [fakeToolCall(ECHO_TOOL, { probe: PROMPT_SENTINEL })] }
        : { content: FINAL_ASSISTANT_TEXT },
    );

    let daemon: SpawnedDaemon | undefined;
    let bridgeClient: Client | undefined;
    try {
      const mcpServers = {
        'invocation-echo': {
          command: process.execPath,
          args: [ECHO_SERVER],
          env: { INVOCATION_CONTEXT_ECHO_FILE: captureFile },
          trust: true,
          alwaysLoadTools: true,
        },
      };
      writeWorkspaceSettings(workspace, {
        tools: { approvalMode: 'yolo' },
        mcpServers,
      });
      // 【補足】子プロセス（デーモン）に渡す環境変数。approveWorkspaceMcpServers はワークスペース MCP サーバーを
      // 承認済みにするための環境変数を返す。QWEN_CODE_LEGACY_MCP_BLOCKING=1 は MCP サーバー検出を
      // バックグラウンドではなく初期化中に同期的に行う従来方式にする（最初のプロンプト時点で echo ツールが揃うように【推測】）。その他は偽モデルへの向き先とプロキシ回避。
      const runtimeEnv = {
        ...process.env,
        ...approveWorkspaceMcpServers(workspace, mcpServers),
        HOME: home,
        QWEN_HOME: path.join(home, '.qwen'),
        QWEN_SANDBOX: 'false',
        QWEN_CODE_NO_RELAUNCH: 'true',
        QWEN_CODE_LEGACY_MCP_BLOCKING: '1',
        QWEN_CODE_SUPPRESS_YOLO_WARNING: '1',
        OPENAI_API_KEY: 'fake-key',
        OPENAI_BASE_URL: fakeModel.baseUrl,
        OPENAI_MODEL: 'fake-model',
        QWEN_MODEL: 'fake-model',
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
      };
      daemon = await spawnDaemon({
        workspaceCwd: workspace,
        bootTimeoutMs: 20_000,
        env: runtimeEnv,
      });
      // 【補足】serve-bridge を tsx でソースから直接起動し、stdio の MCP サーバーとして接続する。
      // デーモンの URL・認証トークン・ワークスペースは環境変数で渡す。
      bridgeClient = new Client({
        name: 'daemon-invocation-context-test',
        version: '1.0.0',
      });
      await bridgeClient.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [TSX_BIN, SERVE_BRIDGE_SOURCE],
          env: stringEnv({
            ...runtimeEnv,
            QWEN_DAEMON_URL: daemon.base,
            QWEN_DAEMON_TOKEN: daemon.token,
            QWEN_WORKSPACE_CWD: workspace,
          }),
        }),
      );

      const session = await callBridgeTool<BridgeSession>(
        bridgeClient,
        'session_create',
        { workspace_cwd: workspace, session_scope: 'thread' },
      );
      await callBridgeTool(bridgeClient, 'prompt', {
        session_id: session.sessionId,
        prompt: PROMPT_SENTINEL,
      });

      // 【補足】記録ファイル（JSON Lines 形式）を読み、ツール呼び出しがちょうど 1 回だったことを確認する。
      const records = readFileSync(captureFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as CaptureRecord);
      expect(records).toHaveLength(1);
      expect(records[0]?.arguments['probe']).toBe(PROMPT_SENTINEL);
      expect(records[0]?.privateCapabilityInEnv).toBe(false);
      expect(records[0]?.metadata?.[INVOCATION_META_KEY]).toEqual({
        version: 1,
        sessionId: session.sessionId,
        promptId: expect.stringMatching(UUID_PATTERN),
      });
      expect(
        (
          records[0]?.metadata?.[INVOCATION_META_KEY] as
            | Record<string, unknown>
            | undefined
        )?.['originatorClientId'],
      ).toBeUndefined();

      await callBridgeTool(bridgeClient, 'session_close', {
        session_id: session.sessionId,
      });
    } finally {
      // 【補足】成否にかかわらず、ブリッジ・デーモン・偽サーバーを止め、一時ディレクトリを削除する。
      await bridgeClient?.close().catch(() => undefined);
      await daemon?.dispose();
      await fakeModel.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
