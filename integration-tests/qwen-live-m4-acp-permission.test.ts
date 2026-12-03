/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * qwen-live M4 — permission relay over the ACP backend: a write_file tool
 * call raises session/request_permission on the ACP child; the ask must
 * reach the voice model, the spoken allow must resolve the parked RPC
 * with the least-escalating offered optionId, and the file must land.
 *
 * 日本語
 * qwen-live M4 — ACP バックエンド経由の権限確認の中継: write_file ツール呼び出しが ACP 子プロセスで
 * session/request_permission を発生させる。その問い合わせは音声モデルに届かなければならず、
 * 音声での「許可」は、保留中の RPC を、提示された選択肢（optionId）のうち最も権限昇格の小さいもの
 * （例: 「常に許可」ではなく「今回だけ許可」）で解決しなければならない。そしてファイルが実際に書かれること。
 *
 * 【補足】このファイルの役割: qwen-live-m2-permission.test.ts の ACP 版。serve 版との違いは、
 * 権限確認が HTTP の permission_request ではなく、ACP の JSON-RPC 要求
 * （session/request_permission）として届き、qwen-live がその応答を「保留（parked）」しておく点。
 * 【注意: 実装との差異】「最も権限昇格の小さい optionId で解決する」ことは冒頭の説明にあるが、
 * テスト自体は optionId を直接検証しておらず、ファイルが書かれたことで間接的に確認している。
 */

import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeToolCall } from './fake-openai-server.js';
import {
  contextTextOf,
  functionCallOutputOf,
  type FakeDashScopeConnection,
} from './fake-dashscope-server.js';
import {
  bootAcpLiveStack,
  startLiveCall,
  waitForLiveResponseAfter,
  type AcpLiveStack,
} from './qwen-live-harness.js';

const SKIP =
  process.platform === 'win32' ||
  Boolean(
    process.env['QWEN_SANDBOX'] &&
      process.env['QWEN_SANDBOX'].toLowerCase() !== 'false',
  );
// 【補足】Windows とコンテナサンドボックスではスキップ（理由は qwen-live-m1-call.test.ts の SKIP の説明と同じ）。
const describeE2E = SKIP ? describe.skip : describe;

const PERM_FILE_NAME = 'perm-acp-e2e.txt';
const PERM_FILE_CONTENT = 'acp-permission-granted';

describeE2E('qwen-live M4 — ACP permission relay', () => {
  let stack: AcpLiveStack;
  let conn: FakeDashScopeConnection;
  let permFilePath = '';

  // 【補足】偽モデルのシナリオ: 'perm-acp-task' を含みツール結果がまだ無ければ write_file を呼び、
  // ツール結果があれば完了メッセージを返す（qwen-live-m2-permission.test.ts と同じ構成）。
  beforeAll(async () => {
    stack = await bootAcpLiveStack({
      mode: 'acp',
      makeOpenAIHandler: ({ workspaceDir }) => {
        permFilePath = path.join(workspaceDir, PERM_FILE_NAME);
        return ({ body }) => {
          const messages = JSON.stringify(body['messages'] ?? []);
          const hasToolResult =
            messages.includes('"role":"tool"') ||
            messages.includes('"tool_call_id"');
          if (messages.includes('perm-acp-task')) {
            if (!hasToolResult) {
              return {
                toolCalls: [
                  fakeToolCall('write_file', {
                    file_path: permFilePath,
                    content: PERM_FILE_CONTENT,
                  }),
                ],
              };
            }
            return { content: 'acp permission turn complete' };
          }
          return { content: 'ok' };
        };
      },
    });
    conn = (await startLiveCall(stack)).conn;
  }, 180_000);

  afterAll(async () => {
    await stack?.dispose();
  }, 60_000);

  // 【補足】handoff → [PERMISSION req_1] と音声での問いかけ → respond_permission で許可
  // → status=delivered → ターン完了とファイル作成、を順に確認する。
  it('relays the ask to voice and the allow vote resolves the RPC', async () => {
    const inboxIndex = stack.fakeDash.inbox.length;
    conn.queueFunctionCall({
      name: 'handoff',
      argumentsJson: JSON.stringify({ task: 'perm-acp-task' }),
      callId: 'call-p',
    });
    conn.speakTranscript('Run perm-acp-task.');
    const receiptMessage = await stack.fakeDash.waitForMessage(
      (message) => functionCallOutputOf(message)?.callId === 'call-p',
      {
        timeoutMs: 30_000,
        fromIndex: inboxIndex,
        description: 'the perm handoff receipt',
      },
    );
    const receipt = JSON.parse(
      functionCallOutputOf(receiptMessage)!.output,
    ) as Record<string, unknown>;
    expect(receipt['status']).toBe('accepted');
    const job = String(receipt['job']);

    // The ask reaches the voice model as a [PERMISSION] context item…
    // 問い合わせが [PERMISSION] コンテキスト項目として音声モデルに届く…
    const permissionMessage = await stack.fakeDash.waitForMessage(
      (message) =>
        contextTextOf(message)?.includes('[PERMISSION req_1]') ?? false,
      {
        timeoutMs: 30_000,
        fromIndex: inboxIndex,
        description: 'the [PERMISSION req_1] context injection',
      },
    );
    expect(contextTextOf(permissionMessage)).toContain('respond_permission');
    // …plus the spoken ask.
    // …と、音声での問いかけ。
    const spokenAsk = await stack.fakeDash.waitForMessage(
      (message) => {
        const text = contextTextOf(message);
        return (
          text !== undefined &&
          text.startsWith('[SPEAK_TO_USER] ') &&
          text.includes('Should I allow it?')
        );
      },
      {
        timeoutMs: 15_000,
        fromIndex: inboxIndex,
        description: 'the spoken permission ask',
      },
    );
    await waitForLiveResponseAfter(stack, spokenAsk, 'backend_speech');

    // The user says yes: the vote must resolve the parked RPC.
    // ユーザーが「はい」と答える: その投票が保留中の RPC を解決しなければならない。
    conn.queueFunctionCall({
      name: 'respond_permission',
      argumentsJson: '{"request_id":"req_1","decision":"allow"}',
      callId: 'call-v',
    });
    conn.speakTranscript('Yes, allow it.');
    const voteReceiptMessage = await stack.fakeDash.waitForMessage(
      (message) => functionCallOutputOf(message)?.callId === 'call-v',
      {
        timeoutMs: 15_000,
        fromIndex: inboxIndex,
        description: 'the respond_permission receipt',
      },
    );
    const voteReceipt = JSON.parse(
      functionCallOutputOf(voteReceiptMessage)!.output,
    ) as Record<string, unknown>;
    expect(voteReceipt['status']).toBe('delivered');
    await waitForLiveResponseAfter(
      stack,
      voteReceiptMessage,
      'tool_continuation',
    );

    // The turn completes and the file landed.
    // ターンが完了し、ファイルが書き込まれている。
    const complete = await stack.fakeDash.waitForMessage(
      (message) =>
        contextTextOf(message)?.includes(`[COMPLETE ${job}]`) ?? false,
      {
        timeoutMs: 60_000,
        fromIndex: inboxIndex,
        description: `[COMPLETE ${job}] after the allow vote`,
      },
    );
    expect(contextTextOf(complete)).toContain('acp permission turn complete');
    expect(readFileSync(permFilePath, 'utf8')).toBe(PERM_FILE_CONTENT);
  });
});
