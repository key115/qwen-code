/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * qwen-live M4 — the ACP backend as the ONLY backend: a voice handoff
 * drives a real `qwen --acp` child (fake OpenAI-compatible model
 * endpoint), and its completion flows back to the voice conversation.
 * The session log must record the acp backend name.
 *
 * 日本語
 * qwen-live M4 — ACP バックエンドを「唯一の」バックエンドとして使う場合: 音声からの handoff が
 * 本物の `qwen --acp` 子プロセス（モデルは偽の OpenAI 互換エンドポイント）を動かし、
 * その完了が音声会話に戻ってくる。セッションの記録には acp バックエンド名が残らなければならない。
 *
 * 【補足】このファイルの役割: qwen serve（HTTP デーモン）を介さず、qwen-live が CLI を
 * ACP モードで直接起動して作業を委譲する経路の基本動作を確認する。環境は
 * qwen-live-harness.ts の bootAcpLiveStack（mode: 'acp'）で組み立てる。
 * 【注意: 実装との差異】冒頭の説明は「セッションログ」に backend 名が記録されることを述べているが、
 * 実際のテストはログファイルではなく session_list ツールの応答の backend フィールドで確認している。
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

describeE2E('qwen-live M4 — ACP backend call loop', () => {
  let stack: AcpLiveStack;
  let conn: FakeDashScopeConnection;

  beforeAll(async () => {
    stack = await bootAcpLiveStack({
      mode: 'acp',
      makeOpenAIHandler:
        () =>
        ({ body }) => {
          const messages = JSON.stringify(body['messages'] ?? []);
          if (messages.includes('acp-call-task')) {
            return { content: 'acp call task complete' };
          }
          return { content: 'ok' };
        },
    });
    conn = (await startLiveCall(stack)).conn;
  }, 180_000);

  afterAll(async () => {
    await stack?.dispose();
  }, 60_000);

  // 【補足】handoff → 受領通知（accepted）→ ACP 子プロセスでの作業完了 → [COMPLETE] 注入 →
  // [SPEAK_TO_USER] による発話、の一連の流れが ACP バックエンドでも成立することを確認する。
  // ACP 子プロセスの起動を含むため、完了待ちは 60 秒と長めに取っている。
  it('hands off to the ACP backend and speaks the completion', async () => {
    const inboxIndex = stack.fakeDash.inbox.length;
    conn.queueFunctionCall({
      name: 'handoff',
      argumentsJson: JSON.stringify({ task: 'acp-call-task' }),
      callId: 'call-m4-1',
    });
    conn.speakTranscript('Run acp-call-task.');
    const receiptMessage = await stack.fakeDash.waitForMessage(
      (message) => functionCallOutputOf(message)?.callId === 'call-m4-1',
      {
        timeoutMs: 30_000,
        fromIndex: inboxIndex,
        description: 'the acp handoff receipt',
      },
    );
    const receipt = JSON.parse(
      functionCallOutputOf(receiptMessage)!.output,
    ) as Record<string, unknown>;
    expect(receipt['status']).toBe('accepted');
    const job = String(receipt['job']);

    const complete = await stack.fakeDash.waitForMessage(
      (message) =>
        contextTextOf(message)?.includes(`[COMPLETE ${job}]`) ?? false,
      {
        timeoutMs: 60_000,
        fromIndex: inboxIndex,
        description: `[COMPLETE ${job}] from the acp backend`,
      },
    );
    expect(contextTextOf(complete)).toContain('acp call task complete');
    const spoken = await stack.fakeDash.waitForMessage(
      (message) => {
        const text = contextTextOf(message);
        return (
          text?.startsWith('[SPEAK_TO_USER] ') === true &&
          text.includes('acp call task complete')
        );
      },
      { fromIndex: stack.fakeDash.inbox.indexOf(complete) + 1 },
    );
    await waitForLiveResponseAfter(stack, spoken, 'backend_speech');
  });

  // 【補足】session_list ツールの結果で、すべてのセッションの backend が 'qwen-acp'
  // （bootAcpLiveStack で定義したバックエンド名）になっていることを確認する。
  it('lists the acp session with its backend name', async () => {
    const fromIndex = stack.fakeDash.inbox.length;
    conn.queueFunctionCall({
      name: 'session_list',
      argumentsJson: '{}',
      callId: 'call-m4-2',
    });
    conn.speakTranscript('List my coding sessions.');
    const listMessage = await stack.fakeDash.waitForMessage(
      (message) => functionCallOutputOf(message)?.callId === 'call-m4-2',
      {
        timeoutMs: 30_000,
        fromIndex,
        description: 'the session_list receipt',
      },
    );
    const list = JSON.parse(
      functionCallOutputOf(listMessage)!.output,
    ) as Record<string, unknown>;
    expect(list['status']).toBe('ok');
    const sessions = list['sessions'] as Array<Record<string, unknown>>;
    expect(sessions.length).toBeGreaterThanOrEqual(1);
    expect(sessions.every((row) => row['backend'] === 'qwen-acp')).toBe(true);
    await waitForLiveResponseAfter(stack, listMessage, 'tool_continuation');
  });
});
