/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * qwen-live M2 — permission forwarding across the voice boundary:
 *
 * A real `qwen serve` session (approval mode `default`) hits a `write_file`
 * tool call, which raises a daemon permission_request. The qwen-live
 * orchestrator must inject a `[PERMISSION req_1]` context item plus a spoken
 * ask into the realtime conversation; the voice model's
 * `respond_permission {decision:"allow"}` call must be delivered back to
 * serve as a vote, after which the tool runs and the turn completes.
 *
 * A warmup handoff first materializes the orchestrator's default session so
 * the test can pin its approval mode deterministically before the
 * permission-triggering turn.
 *
 * 日本語
 * qwen-live M2 — 音声の境界を越えた権限確認（permission）の転送:
 *
 * 本物の `qwen serve` セッション（承認モード `default`）が `write_file` ツール呼び出しに
 * 到達すると、デーモンの permission_request（実行許可の問い合わせ）が発生する。qwen-live の
 * オーケストレーターは、リアルタイム会話に `[PERMISSION req_1]` のコンテキスト項目と、
 * 音声での問いかけを注入しなければならない。音声モデルによる
 * `respond_permission {decision:"allow"}` の呼び出しは「投票（vote）」として serve に届けられ、
 * その後ツールが実行されてターンが完了する。
 *
 * 最初にウォームアップの handoff を行い、オーケストレーターの既定セッションを実体化させる。
 * これにより、権限確認を引き起こすターンの前に、そのセッションの承認モードを確実に固定できる。
 *
 * 【補足】このファイルの役割: 「ファイル書き込みのような危険な操作を、ユーザーに音声で
 * 確認してから実行する」流れの E2E 検証。Qwen Code は承認モード default ではファイル変更前に
 * ユーザーの許可を求める。qwen-live ではその問い合わせを音声 LLM 経由でユーザーに伝え、
 * ユーザーの「はい」を respond_permission ツールで serve に返す。
 * 最後に、実際にワークスペースにファイルが書かれたことまで確認する。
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
  bootLiveStack,
  startLiveCall,
  waitForLiveResponseAfter,
  type LiveStack,
} from './qwen-live-harness.js';

const SKIP =
  process.platform === 'win32' ||
  Boolean(
    process.env['QWEN_SANDBOX'] &&
      process.env['QWEN_SANDBOX'].toLowerCase() !== 'false',
  );
// 【補足】Windows とコンテナサンドボックスではスキップ（理由は qwen-live-m1-call.test.ts の SKIP の説明と同じ）。
const describeE2E = SKIP ? describe.skip : describe;

// 【補足】権限が許可されたときに write_file ツールで書かれるファイルの名前と内容。
const PERM_FILE_NAME = 'perm-e2e.txt';
const PERM_FILE_CONTENT = 'permission-granted';

describeE2E('qwen-live M2 — permission relay', () => {
  let stack: LiveStack;
  let conn: FakeDashScopeConnection;
  let permFilePath = '';

  // 【補足】偽 OpenAI（serve 側のモデル）のシナリオ:
  //   - 'perm-write-task' を含み、まだツール結果が無い → write_file ツール呼び出しを返す
  //     （これが権限確認を引き起こす）。
  //   - 'perm-write-task' を含み、ツール結果がある → 「permission turn complete」で終了。
  //   - 'perm-warmup' を含む → 「warmup done」。それ以外 → 'ok'。
  // ツール結果の有無は、履歴中の role:"tool" や tool_call_id の存在で判定している。
  beforeAll(async () => {
    stack = await bootLiveStack({
      makeOpenAIHandler: ({ workspaceDir }) => {
        permFilePath = path.join(workspaceDir, PERM_FILE_NAME);
        return ({ body }) => {
          const messages = JSON.stringify(body['messages'] ?? []);
          const hasToolResult =
            messages.includes('"role":"tool"') ||
            messages.includes('"tool_call_id"');
          if (messages.includes('perm-write-task')) {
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
            return { content: 'permission turn complete' };
          }
          if (messages.includes('perm-warmup')) {
            return { content: 'warmup done' };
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

  // 【補足】1 つの it の中で次の 4 段階を順に検証する:
  //   1. ウォームアップ handoff（セッション作成）と、その発話応答の完了待ち。
  //   2. そのセッションの承認モードを default に固定。
  //   3. 書き込み作業を handoff し、[PERMISSION req_1] と音声での問いかけが届くこと。
  //   4. respond_permission で許可を返し、status=delivered → ターン完了 → ファイル作成を確認。
  it('relays the permission ask to voice and delivers the allow vote', async () => {
    // Warmup: materialize the orchestrator's default serve session.
    // ウォームアップ: オーケストレーターが使う既定の serve セッションを実体化する。
    const warmupIndex = stack.fakeDash.inbox.length;
    conn.queueFunctionCall({
      name: 'handoff',
      argumentsJson: JSON.stringify({ task: 'perm-warmup' }),
      callId: 'call-w',
    });
    conn.speakTranscript('Run perm-warmup.');
    const warmupReceiptMessage = await stack.fakeDash.waitForMessage(
      (message) => functionCallOutputOf(message)?.callId === 'call-w',
      {
        fromIndex: warmupIndex,
        timeoutMs: 30_000,
        description: 'the warmup handoff receipt',
      },
    );
    const warmupReceipt = JSON.parse(
      functionCallOutputOf(warmupReceiptMessage)!.output,
    ) as Record<string, unknown>;
    expect(warmupReceipt['status']).toBe('accepted');
    const warmupJob = String(warmupReceipt['job']);
    const warmupComplete = await stack.fakeDash.waitForMessage(
      (message) =>
        contextTextOf(message)?.includes(`[COMPLETE ${warmupJob}]`) ?? false,
      {
        fromIndex: warmupIndex,
        timeoutMs: 30_000,
        description: 'the warmup [COMPLETE] injection',
      },
    );
    const warmupSpoken = await stack.fakeDash.waitForMessage(
      (message) => {
        const text = contextTextOf(message);
        return (
          text?.startsWith('[SPEAK_TO_USER] ') === true &&
          text.includes('warmup done')
        );
      },
      { fromIndex: stack.fakeDash.inbox.indexOf(warmupComplete) + 1 },
    );
    await waitForLiveResponseAfter(stack, warmupSpoken, 'backend_speech');

    // Pin the approval mode of the orchestrator-created session so the
    // write below deterministically raises a permission_request.
    // オーケストレーターが作ったセッションの承認モードを固定し、下の書き込みで確実に
    // permission_request が発生するようにする。
    // 【補足】ハーネスが作ったウォームアップ用セッション（prewarmSessionId）を除いた残りが対象。
    // 承認モードが yolo（自動承認）などだと権限確認が起きず、このテストの意味が無くなる。
    const sessions = await stack.serve.client.listWorkspaceSessions(
      stack.workspaceDir,
    );
    const target = sessions.find(
      (session) => session.sessionId !== stack.prewarmSessionId,
    );
    expect(target).toBeDefined();
    await stack.serve.client.setSessionApprovalMode(
      target!.sessionId,
      'default',
    );

    // The permission-triggering handoff.
    // 権限確認を引き起こす handoff。
    const inboxIndex = stack.fakeDash.inbox.length;
    conn.queueFunctionCall({
      name: 'handoff',
      argumentsJson: JSON.stringify({ task: 'perm-write-task' }),
      callId: 'call-p',
    });
    conn.speakTranscript('Run perm-write-task.');
    const receiptMessage = await stack.fakeDash.waitForMessage(
      (message) => functionCallOutputOf(message)?.callId === 'call-p',
      {
        timeoutMs: 30_000,
        fromIndex: inboxIndex,
        description: 'the perm-write-task handoff receipt',
      },
    );
    const receipt = JSON.parse(
      functionCallOutputOf(receiptMessage)!.output,
    ) as Record<string, unknown>;
    expect(receipt['status']).toBe('accepted');
    const job = String(receipt['job']);

    // The ask reaches the voice model: silent [PERMISSION req_1] context…
    // 問い合わせが音声モデルに届く: 読み上げない [PERMISSION req_1] のコンテキスト…
    // 【補足】本文には、応答に使うべきツール名（respond_permission）と実行内容（wants to run）が含まれる。
    const permissionMessage = await stack.fakeDash.waitForMessage(
      (message) =>
        contextTextOf(message)?.includes('[PERMISSION req_1]') ?? false,
      {
        timeoutMs: 30_000,
        fromIndex: inboxIndex,
        description: 'the [PERMISSION req_1] context injection',
      },
    );
    const permissionText = contextTextOf(permissionMessage)!;
    expect(permissionText).toContain('respond_permission');
    expect(permissionText).toContain('wants to run');
    // …plus a spoken ask ([SPEAK_TO_USER] speech request).
    // …と、音声での問いかけ（[SPEAK_TO_USER] による発話要求）。
    const speakMessage = await stack.fakeDash.waitForMessage(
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
    expect(contextTextOf(speakMessage)).toBeDefined();
    await waitForLiveResponseAfter(stack, speakMessage, 'backend_speech');

    // The user says yes: respond_permission must deliver the vote to serve.
    // ユーザーが「はい」と答える: respond_permission が serve に投票を届けなければならない。
    // 【補足】ツール結果の status が 'delivered' なら serve への転送に成功している。
    const voteIndex = stack.fakeDash.inbox.length;
    conn.queueFunctionCall({
      name: 'respond_permission',
      argumentsJson: '{"request_id":"req_1","decision":"allow"}',
      callId: 'call-2',
    });
    conn.speakTranscript('Yes, allow it.');
    const voteReceiptMessage = await stack.fakeDash.waitForMessage(
      (message) => functionCallOutputOf(message)?.callId === 'call-2',
      {
        timeoutMs: 15_000,
        fromIndex: voteIndex,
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

    // Serve accepted the vote: the tool ran and the turn completed.
    // serve が投票を受理した: ツールが実行され、ターンが完了した（ファイルの中身まで確認する）。
    const completeMessage = await stack.fakeDash.waitForMessage(
      (message) =>
        contextTextOf(message)?.includes(`[COMPLETE ${job}]`) ?? false,
      {
        timeoutMs: 60_000,
        fromIndex: inboxIndex,
        description: `[COMPLETE ${job}] after the allow vote`,
      },
    );
    expect(contextTextOf(completeMessage)).toContain(
      'permission turn complete',
    );
    expect(readFileSync(permFilePath, 'utf8')).toBe(PERM_FILE_CONTENT);
  });
});
