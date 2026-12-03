/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Channel Plugin Integration Test — Real E2E with WebSocket
 *
 * Tests the actual MockPluginChannel (from @qwen-code/channel-plugin-example) connected
 * to an in-process mock server via WebSocket. The full message flow is:
 *
 *   server.sendMessage("What is 2+2?")
 *     → WebSocket push to MockPluginChannel
 *       → ChannelBase.handleInbound(envelope)
 *         → SenderGate (open policy)
 *         → SessionRouter (creates/reuses session)
 *         → AcpBridge.prompt(sessionId, text)
 *           → qwen-code --acp (REAL model request)
 *       → MockPluginChannel.sendMessage(chatId, response)
 *         → WebSocket response to mock server
 *     → server resolves promise with agent text
 *
 * This exercises the real WebSocket protocol, real message serialization,
 * real ChannelPlugin interface, and real model backend — all in one test process.
 *
 * 日本語
 * チャネルプラグイン統合テスト — WebSocket を使った実際の E2E テスト
 *
 * 実際の MockPluginChannel（@qwen-code/channel-plugin-example 由来）を、同一プロセス内の
 * モックサーバーに WebSocket で接続してテストする。メッセージの流れ全体は上図のとおり:
 * サーバーが送信 → WebSocket で MockPluginChannel へ push → ChannelBase.handleInbound が受信 →
 * SenderGate（open ポリシーで送信者を許可）→ SessionRouter（セッション作成／再利用）→
 * AcpBridge.prompt → `qwen-code --acp`（実モデルへのリクエスト）→ 応答を
 * MockPluginChannel.sendMessage で WebSocket 経由でモックサーバーへ返す → サーバー側の
 * Promise がエージェントの応答テキストで解決される。
 *
 * 実際の WebSocket プロトコル、実際のメッセージのシリアライズ、実際の ChannelPlugin
 * インターフェース、実際のモデルバックエンドを、1 つのテストプロセスの中ですべて動かす。
 */

// 【補足】このファイルの役割: packages/channels（チャネル＝Slack 等の外部チャットと
// qwen-code を中継する仕組み）の結合テスト。実モデルにアクセスするため資格情報が必要で、
// 事前に `npm run build && npm run bundle` で dist/cli.js を作っておく必要がある。
// 関連ファイル:
//   - packages/channels/plugin-example/src/MockPluginChannel.ts（テスト対象のチャネル実装）
//   - packages/channels/plugin-example/src/mock-server.ts（createMockServer: 外部チャットの代役）
//   - packages/channels/base/src/AcpBridge.ts / SessionRouter.ts（ACP 子プロセスとセッション管理）
// 【補足】3 つの it は同じ setup() で作った bridge/channel/server を共有し、順番に実行される
// 前提（最初の it だけが setup() を呼ぶ）。

import { describe, it, expect, afterAll } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';

// Import from the monorepo channel packages
// モノレポ内のチャネル系パッケージから import する
import { AcpBridge, SessionRouter } from '@qwen-code/channel-base';
import {
  MockPluginChannel,
  createMockServer,
} from '../packages/channels/plugin-example/src/index.js';
import type {
  MockServerHandle,
  MockPluginConfig,
} from '../packages/channels/plugin-example/src/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, '..', 'dist', 'cli.js');
const RESPONSE_TIMEOUT_MS = 120_000;
// 【補足】__dirname は CommonJS の組み込み変数だが ESM には無いため、import.meta.url から自前で作る。
// CLI_PATH はバンドル済み CLI（リポジトリ直下の dist/cli.js）。RESPONSE_TIMEOUT_MS は
// 実モデル応答を待つ 1 テストあたりの上限（120 秒）。

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
// テスト本体

describe('Channel Plugin (Mock WebSocket E2E)', () => {
  // 【補足】`InstanceType<typeof AcpBridge>` は「AcpBridge クラスのインスタンス型」を表す型演算。
  let bridge: InstanceType<typeof AcpBridge>;
  let channel: MockPluginChannel;
  let server: MockServerHandle;
  let testDir: string;

  // 【補足】テスト環境の構築。モックサーバー起動 → ACP ブリッジ起動（実 CLI を子プロセスで起動）→
  // チャネル作成・接続 → サーバー側で接続が登録されるまで待つ、の順に行う。
  // 出力先は INTEGRATION_TEST_FILE_DIR（globalSetup が設定）か、無ければ .integration-tests 配下。
  const setup = async () => {
    const baseDir =
      process.env['INTEGRATION_TEST_FILE_DIR'] ||
      join(__dirname, '..', '.integration-tests', `channel-${Date.now()}`);
    testDir = join(baseDir, 'channel-plugin-example-e2e');
    mkdirSync(testDir, { recursive: true });

    // 1. Start mock server on random ports (no port conflicts)
    // 1. モックサーバーをランダムなポートで起動する（ポート 0 を指定すると OS が空きポートを割り当てるので衝突しない）
    server = await createMockServer({ httpPort: 0, wsPort: 0 });

    // 2. Start AcpBridge (spawns real qwen-code --acp)
    // 2. AcpBridge を起動する（実際の `qwen-code --acp` を子プロセスとして起動する）
    bridge = new AcpBridge({
      cliEntryPath: CLI_PATH,
      cwd: testDir,
    });
    await bridge.start();

    // 3. Create and connect MockPluginChannel via WebSocket
    // MockPluginConfig, not ChannelConfig: the constructor below requires
    // `serverWsUrl`, and typing the literal as the base interface erased it.
    //
    // 日本語
    // 3. MockPluginChannel を作成し、WebSocket で接続する。
    // 型は ChannelConfig ではなく MockPluginConfig にしている。下のコンストラクタは
    // `serverWsUrl` を必要とするが、リテラルを基底インターフェースで型付けすると
    // そのプロパティが型から消えてしまったため。
    // 【補足】senderPolicy/dmPolicy を 'open' にして誰からのメッセージも受け付け、
    // sessionScope 'user' で「送信者×チャット」ごとにセッションを分ける。
    const config: MockPluginConfig & Record<string, unknown> = {
      type: 'plugin-example',
      token: '',
      senderPolicy: 'open',
      allowedUsers: [],
      sessionScope: 'user',
      cwd: testDir,
      groupPolicy: 'disabled',
      dmPolicy: 'open',
      groups: {},
      serverWsUrl: server.wsUrl,
    };

    const router = new SessionRouter(bridge, testDir, 'user');
    channel = new MockPluginChannel('test-mock', config, bridge, { router });
    await channel.connect();

    // 4. Wait for the channel's WebSocket to be registered by the server
    // 4. チャネルの WebSocket 接続がサーバー側に登録されるまで待つ（最大 5 秒）
    await server.waitForConnection(5_000);
  };

  // 【補足】後片付け。各リソースは setup() 前に失敗した場合 undefined の可能性があるので `?.` で呼び、
  // 1 つの停止が失敗しても残りを確実に止めるため、それぞれ個別に try/catch で囲む。
  afterAll(async () => {
    try {
      channel?.disconnect();
    } catch {
      // ignore
      // 無視する
    }
    try {
      bridge?.stop();
    } catch {
      // ignore
      // 無視する
    }
    try {
      await server?.close();
    } catch {
      // ignore
      // 無視する
    }
  });

  // 【補足】1 往復のメッセージが WebSocket → チャネル → ACP → 実モデル → 返信 の経路を通り、
  // 正しい答え（"4"）を含む応答が返ることを検証する。
  it(
    'should send a message through WebSocket and receive a real agent response',
    async () => {
      await setup();

      // This goes: server → WS → MockPluginChannel → ChannelBase → AcpBridge → agent → back
      // 経路: サーバー → WebSocket → MockPluginChannel → ChannelBase → AcpBridge → エージェント → 戻り
      const response = await server.sendMessage(
        'What is 2+2? Reply with ONLY the number, nothing else.',
      );

      expect(response).toBeTruthy();
      expect(response).toContain('4');
      console.log(`[mock-e2e] Single turn response: "${response}"`);
    },
    RESPONSE_TIMEOUT_MS,
  );

  // 【補足】同じ chatId で 2 回送ると同じセッションが再利用され、1 回目に伝えた情報
  // （好きな果物）を 2 回目で思い出せること＝会話履歴が保持されることを検証する。
  it(
    'should maintain session state across multiple WebSocket messages',
    async () => {
      const chatId = 'ws-session-test';
      const opts = { chatId };

      const r1 = await server.sendMessage(
        'My favorite fruit is "pineapple". Remember it.',
        opts,
      );
      expect(r1).toBeTruthy();
      console.log(`[mock-e2e] Memory set response: "${r1}"`);

      const r2 = await server.sendMessage(
        'What is my favorite fruit? Reply with ONLY the fruit, nothing else.',
        opts,
      );
      expect(r2).toBeTruthy();
      expect(r2.toLowerCase()).toContain('pineapple');
      console.log(`[mock-e2e] Memory recall response: "${r2}"`);
    },
    RESPONSE_TIMEOUT_MS * 2,
  );

  // 【補足】既定とは別の送信者 ID・チャット ID でも同じパイプラインで処理され、
  // 正しい応答が返ることを検証する（別セッションとして扱われる）。
  it(
    'should handle a different sender through the same WebSocket pipeline',
    async () => {
      const response = await server.sendMessage(
        'What is 10 * 5? Reply with ONLY the number, nothing else.',
        {
          senderId: 'another-user',
          senderName: 'Another User',
          chatId: 'dm-another-user',
        },
      );

      expect(response).toBeTruthy();
      expect(response).toContain('50');
      console.log(`[mock-e2e] Different sender response: "${response}"`);
    },
    RESPONSE_TIMEOUT_MS,
  );
});
