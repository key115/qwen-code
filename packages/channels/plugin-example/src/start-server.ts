#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * Start the mock WebSocket server for testing the plugin-example channel.
 *
 * Usage:
 *   npx qwen-channel-plugin-example-server
 *   # or
 *   node node_modules/@qwen-code/channel-plugin-example/dist/start-server.js
 *
 * Environment variables:
 *   HTTP_PORT  (default: 9200)
 *   WS_PORT    (default: 9201)
 *
 * 日本語
 * plugin-example チャネルを試すためのモック WebSocket サーバーを起動する。
 *
 * 使い方:
 *   npx qwen-channel-plugin-example-server
 *   # または
 *   node node_modules/@qwen-code/channel-plugin-example/dist/start-server.js
 *
 * 環境変数:
 *   HTTP_PORT  （既定: 9200）
 *   WS_PORT    （既定: 9201）
 *
 * 【補足】このファイルの役割: package.json の bin（qwen-channel-plugin-example-server）として登録された
 * CLI スクリプト。mock-server.ts の createMockServer() を固定ポートで起動し、接続先と curl での送信例を表示する。
 * 手動確認用で、Qwen Code 側のチャネル設定の serverWsUrl に表示された WS の URL を指定して使う。
 * トップレベル await（モジュール直下の await）は ESM でのみ使える構文。
 */
import { createMockServer } from './mock-server.js';

const httpPort = parseInt(process.env['HTTP_PORT'] || '9200', 10);
const wsPort = parseInt(process.env['WS_PORT'] || '9201', 10);

const server = await createMockServer({ httpPort, wsPort });

console.log(`Mock server running:`);
console.log(`  HTTP: http://localhost:${server.httpPort}`);
console.log(`  WS:   ws://localhost:${server.wsPort}`);
console.log();
console.log(`Send a test message:`);
console.log(`  curl -sX POST http://localhost:${server.httpPort}/message \\`);
console.log(`    -H 'Content-Type: application/json' \\`);
console.log(
  `    -d '{"senderId":"user1","senderName":"Tester","text":"Hello"}'`,
);

// 【補足】Ctrl+C（SIGINT）で両サーバーを閉じ、保留中のリクエストを reject してから終了する。
process.on('SIGINT', async () => {
  await server.close();
  process.exit(0);
});
