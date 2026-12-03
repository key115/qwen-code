#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// Scripted ACP agent child for adaptor lifecycle tests — the same shape
// as integration-tests/fixtures/mock-acp-child/agent.mjs but free of any
// @qwen-code dependency (qwen-live must not depend on acp-bridge). Uses
// the real AgentSideConnection so the NDJSON framing, handshake, and
// error shapes match production.
//
// Modes (env FAKE_ACP_MODE, default "echo"):
//   echo              chunked reply then end_turn; prompts containing
//                     "permission:" raise session/request_permission first
//   crash-after-init  process.exit(42) inside initialize
//
// 日本語
// アダプターのライフサイクルテスト用に、決まった動きをする ACP エージェントの子プロセス。
// integration-tests/fixtures/mock-acp-child/agent.mjs と同じ形だが、@qwen-code 系パッケージに一切依存しない
// （qwen-live は acp-bridge に依存してはいけないため）。本物の AgentSideConnection を使うので、
// NDJSON（改行区切り JSON）のフレーミング、ハンドシェイク、エラーの形が本番と一致する。
//
// モード（環境変数 FAKE_ACP_MODE、既定は "echo"）:
//   echo              応答を分割して返した後 end_turn で終了する。プロンプトに "permission:" を含む場合は
//                     先に session/request_permission（権限確認）を発行する
//   crash-after-init  initialize の中で process.exit(42) する（起動直後のクラッシュを再現）
//
// 【補足】ACP（Agent Client Protocol）は、エディタ等のクライアントとコーディングエージェントが stdin/stdout 上で
// JSON-RPC をやり取りするためのプロトコル。src/adaptor/acp-adaptor.test.ts がこのスクリプトを子プロセスとして起動し、
// qwen-live の ACP アダプターが起動・プロンプト送信・権限確認・異常終了を正しく扱えるかを検証する。

import process from 'node:process';
import { setTimeout } from 'node:timers/promises';
import { Writable, Readable } from 'node:stream';
import {
  AgentSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
} from '@agentclientprotocol/sdk';

// Protect the stdout NDJSON pipe.
// stdout の NDJSON 通信路を守る。【補足】stdout はプロトコル専用なので、ログ出力が混ざると相手側の
// JSON パースが壊れる。console の出力系をすべて stderr 行きに差し替えている。
/* eslint-disable no-undef */
console.log = console.error;
console.info = console.error;
console.debug = console.error;
console.dir = console.error;
/* eslint-enable no-undef */

const mode = process.env['FAKE_ACP_MODE'] ?? 'echo';
let sessionCounter = 0;

// 【補足】エージェント側の接続を作る。第 1 引数は connection（クライアントへ通知/要求を送る窓口）を受け取り、
// クライアントから呼ばれるメソッド群（initialize/newSession/prompt 等）を持つオブジェクトを返すファクトリー。
// 第 2 引数は stdin/stdout を Web Streams に変換して NDJSON で読み書きするストリーム。
new AgentSideConnection(
  (connection) => ({
    async initialize() {
      if (mode === 'crash-after-init') {
        process.exit(42);
      }
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'fake-acp-agent', version: '0.0.1' },
        authMethods: [{ id: 'openai', name: 'Use OpenAI API key' }],
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: {
            image: true,
            audio: false,
            embeddedContext: false,
          },
        },
      };
    },

    async authenticate() {
      return {};
    },

    async newSession() {
      return { sessionId: `fake-${++sessionCounter}` };
    },

    // 【補足】プロンプト処理: テキストを連結して "echo: …" を 1 チャンク返す。"permission:" を含めば
    // 権限確認を送り、ユーザーが選択（selected）すれば end_turn、それ以外は cancelled で終える。
    async prompt(params) {
      const { sessionId } = params;
      const text = params.prompt
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join(' ');

      await connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `echo: ${text}` },
        },
      });

      if (text.includes('permission:')) {
        const response = await connection.requestPermission({
          sessionId,
          toolCall: {
            name: 'write_file',
            title: text.slice(0, 80),
          },
          options: [
            {
              optionId: 'proceed_once',
              name: 'Allow once',
              kind: 'allow_once',
            },
            { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
          ],
        });
        const outcome = response.outcome?.outcome;
        return outcome === 'selected'
          ? { stopReason: 'end_turn' }
          : { stopReason: 'cancelled' };
      }

      await setTimeout(50);
      return { stopReason: 'end_turn' };
    },

    async cancel() {},

    // 【補足】拡張メソッド。実行中ターンのキュー取り出し（craft/drainMidTurnQueue）だけ空の結果で応じ、
    // それ以外は「メソッドが無い」エラーにする。
    async extMethod(method) {
      if (method === 'craft/drainMidTurnQueue') {
        return { messages: [], hasQueuedPrompt: false };
      }
      throw RequestError.methodNotFound(method);
    },
  }),
  ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)),
);

// 【補足】親プロセスが stdin を閉じたら（＝接続終了）正常終了する。これが無いとテスト後にプロセスが残る。
process.stdin.on('end', () => process.exit(0));
