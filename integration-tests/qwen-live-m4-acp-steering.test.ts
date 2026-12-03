/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * qwen-live M4 — steering semantics on the ACP backend: while a turn is
 * running on the acp child (the fake model handler holds the response on
 * a gate), a second handoff lands as a queued/joined instruction and its
 * text must reach the agent — drained mid-turn or delivered with the next
 * turn. Either way the steered text arrives in a model request payload.
 *
 * 日本語
 * qwen-live M4 — ACP バックエンドでのステアリング（実行中の作業への追加指示）の意味論:
 * acp 子プロセスでターンが実行中のとき（偽モデルのハンドラーがゲートで応答を保留している）、
 * 2 つ目の handoff はキュー待ち（queued）または合流（joined）の指示として届き、その本文は
 * エージェントに届かなければならない。ターン途中で取り込まれる（drain）か、次のターンと一緒に
 * 届けられるかのどちらでもよいが、いずれにしても追加指示の文はモデルへのリクエスト本文に現れる。
 *
 * 【補足】このファイルの役割: qwen-live-m2-steering.test.ts の ACP 版。ACP では実行中ターンへの
 * 割り込みができない場合があるため、受領通知の status は 'accepted' と 'queued' のどちらも許容し、
 * 代わりに「追加指示が最終的にモデルへ届いたか」を検証する。
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sleep } from './cli/_daemon-harness.js';
import {
  contextTextOf,
  functionCallOutputOf,
  type FakeDashScopeConnection,
} from './fake-dashscope-server.js';
import {
  bootAcpLiveStack,
  deferred,
  startLiveCall,
  waitForLiveResponseAfter,
  withTimeout,
  type AcpLiveStack,
  type Deferred,
} from './qwen-live-harness.js';

const SKIP =
  process.platform === 'win32' ||
  Boolean(
    process.env['QWEN_SANDBOX'] &&
      process.env['QWEN_SANDBOX'].toLowerCase() !== 'false',
  );
// 【補足】Windows とコンテナサンドボックスではスキップ（理由は qwen-live-m1-call.test.ts の SKIP の説明と同じ）。
const describeE2E = SKIP ? describe.skip : describe;

// 【補足】SLOW_MARKER を含むモデルリクエストはゲート解除まで保留される。STEER_MARKER は追加指示の目印。
const SLOW_MARKER = 'acp-steer-slow-task';
const STEER_MARKER = 'acp-steer-follow-up';

describeE2E('qwen-live M4 — ACP steering', () => {
  let stack: AcpLiveStack;
  let conn: FakeDashScopeConnection;
  let sessionHandle = '';
  const slowGate: Deferred = deferred();
  const slowRequestSeen: Deferred = deferred();
  /** Serialized `messages` of every model request the fake endpoint saw. （偽エンドポイントが受けた全モデルリクエストの `messages` を JSON 文字列化したもの） */
  const modelRequests: string[] = [];

  // 【補足】toolCall / handoff / waitForIdleSession は qwen-live-m2-steering.test.ts と同じヘルパー。
  // toolCall: 音声 LLM にツールを 1 回呼ばせて受領通知を返す（handoff 以外は継続応答の完了まで待つ）。
  // waitForIdleSession: session_monitor ツールでセッションがアイドルになるまで 200ms 間隔で確認する。
  const toolCall = async (
    name: string,
    callId: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const fromIndex = stack.fakeDash.inbox.length;
    conn.queueFunctionCall({
      name,
      argumentsJson: JSON.stringify(args),
      callId,
    });
    conn.speakTranscript(`Please ${name}: ${JSON.stringify(args)}`);
    const receiptMessage = await stack.fakeDash.waitForMessage(
      (message) => functionCallOutputOf(message)?.callId === callId,
      {
        fromIndex,
        timeoutMs: 30_000,
        description: `${name} receipt ${callId}`,
      },
    );
    if (name !== 'handoff') {
      await waitForLiveResponseAfter(
        stack,
        receiptMessage,
        'tool_continuation',
      );
    }
    return JSON.parse(functionCallOutputOf(receiptMessage)!.output) as Record<
      string,
      unknown
    >;
  };

  const handoff = (callId: string, args: Record<string, unknown>) =>
    toolCall('handoff', callId, args);

  let monitorSeq = 0;
  const waitForIdleSession = async (
    session: string,
    timeoutMs = 30_000,
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const snapshot = await toolCall(
        'session_monitor',
        `call-mon-${++monitorSeq}`,
        { session },
      );
      expect(snapshot['status']).toBe('ok');
      if (snapshot['state'] === 'idle') return;
      if (Date.now() > deadline) {
        throw new Error(
          `session ${session} still ${String(snapshot['state'])} after ${timeoutMs}ms`,
        );
      }
      await sleep(200);
    }
  };

  beforeAll(async () => {
    stack = await bootAcpLiveStack({
      mode: 'acp',
      makeOpenAIHandler:
        () =>
        async ({ body }) => {
          const messages = JSON.stringify(body['messages'] ?? []);
          modelRequests.push(messages);
          if (messages.includes(SLOW_MARKER)) {
            slowRequestSeen.resolve();
            await slowGate.promise; // hold the turn until the test releases it （テストが解放するまでターンを止めておく）
            return { content: 'slow acp task finished' };
          }
          return { content: 'ok' };
        },
    });
    conn = (await startLiveCall(stack)).conn;
  }, 180_000);

  afterAll(async () => {
    slowGate.resolve(); // never leave the agent hung on teardown （後片付け時にエージェントを待たせたままにしない）
    await stack?.dispose();
  }, 60_000);

  // 【補足】シナリオ 1: 実行中の ACP ターンへの追加指示が、最終的にモデルへ届くこと。
  // 手順: 遅いタスクを handoff → ゲートで止まったことを確認 → 同じセッションへ追加指示を handoff
  // → ゲート解除 → modelRequests に STEER_MARKER が現れるまでポーリング → 遅いタスクの完了と発話を確認。
  it('delivers a steered instruction to the running ACP turn', async () => {
    const first = await handoff('call-s1', { task: SLOW_MARKER });
    expect(first['status']).toBe('accepted');
    sessionHandle = String(first['session']);
    expect(sessionHandle).toMatch(/^session_\d+$/);

    // The turn is really running: the model request is parked on the gate.
    // ターンが本当に実行中であることを確認: モデルへのリクエストがゲートで止まっている。
    await withTimeout(
      slowRequestSeen.promise,
      30_000,
      'the slow turn to reach the fake model endpoint',
    );

    const second = await handoff('call-s2', {
      task: STEER_MARKER,
      session: sessionHandle,
    });
    // Either the agent drained it into the running turn (joined) or it is
    // queued for the next one — both are honest receipts on ACP.
    // エージェントが実行中のターンに取り込んだ（joined）か、次のターン用にキューに入れた
    // （queued）かのどちらか。ACP ではどちらも正しい受領通知である。
    expect(['accepted', 'queued']).toContain(second['status']);

    // Capture the baseline BEFORE releasing the gate: the slow turn's
    // completion fires immediately on release and would already be below
    // a later-captured index (R1-9).
    // 基準位置はゲートを解放する「前」に記録する: 遅いターンの完了は解放直後に発生するので、
    // 後から記録した位置ではすでにその手前に入ってしまい、見逃す（R1-9）。
    const inboxIndex = stack.fakeDash.inbox.length;

    // Release the turn; the steered text must reach the agent in some
    // subsequent model request (drained mid-turn or delivered after).
    // ターンを解放する。追加指示の本文は、その後のいずれかのモデルリクエストでエージェントに
    // 届かなければならない（ターン途中で取り込まれるか、その後に届けられるか）。
    // 【補足】即時実行の async 関数（IIFE）で 200ms ごとのポーリングを Promise にし、
    // withTimeout で 60 秒の上限を付けている。
    slowGate.resolve();
    await withTimeout(
      (async () => {
        for (;;) {
          if (modelRequests.some((r) => r.includes(STEER_MARKER))) return;
          await sleep(200);
        }
      })(),
      60_000,
      'the steered instruction to reach the model endpoint',
    );

    // And the slow turn's conclusion flows back.
    // そして遅いターンの結論が戻ってくる。
    const complete = await stack.fakeDash.waitForMessage(
      (message) => {
        const text = contextTextOf(message);
        return text !== undefined && /\[COMPLETE job_\d+\]/.test(text);
      },
      {
        timeoutMs: 60_000,
        fromIndex: inboxIndex,
        description: 'the [COMPLETE] injection for the steered turn',
      },
    );
    expect(contextTextOf(complete)).toContain('slow acp task finished');
    const spoken = await stack.fakeDash.waitForMessage(
      (message) => {
        const text = contextTextOf(message);
        return (
          text?.startsWith('[SPEAK_TO_USER] ') === true &&
          text.includes('slow acp task finished')
        );
      },
      { fromIndex: stack.fakeDash.inbox.indexOf(complete) + 1 },
    );
    await waitForLiveResponseAfter(stack, spoken, 'backend_speech');
  });

  // 【補足】シナリオ 2: アイドルに戻った ACP セッションへの handoff が通常通り受理され、完了すること。
  // キューに入った追加指示が後続ターンとして処理される可能性があるので、まずアイドルを待つ。
  it('accepts a plain handoff to the now-idle acp session', async () => {
    await waitForIdleSession(sessionHandle);
    const receipt = await handoff('call-s3', {
      task: 'one more acp task',
      session: sessionHandle,
    });
    expect(receipt['status']).toBe('accepted');
    const job = String(receipt['job']);
    await stack.fakeDash.waitForMessage(
      (message) =>
        contextTextOf(message)?.includes(`[COMPLETE ${job}]`) ?? false,
      {
        timeoutMs: 30_000,
        description: `[COMPLETE ${job}] for the idle handoff`,
      },
    );
  });
});
