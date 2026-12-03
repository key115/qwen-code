/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * qwen-live M2 — steering semantics of `handoff` receipts:
 *
 *   1. while a serve turn is running (the fake OpenAI handler holds the
 *      model response on a gate), a second handoff targeting the same
 *      session is delivered as a mid-turn message — the receipt reads
 *      `status:"accepted"` with the 'joined the currently running task'
 *      note (qwen-code-adaptor's steer path);
 *   2. once the session is idle again, a handoff with an explicit `session`
 *      argument is a plain accepted prompt (new job, no 'joined' note).
 *
 * 日本語
 * qwen-live M2 — `handoff` 受領通知のステアリング（steering: 実行中の作業への追加指示）の意味論:
 *
 *   1. serve のターンが実行中のとき（偽 OpenAI ハンドラーがゲートでモデル応答を保留している）、
 *      同じセッション宛ての 2 つ目の handoff は「ターン途中のメッセージ」として届けられる。
 *      受領通知は `status:"accepted"` で、「実行中の作業に合流した（joined the currently
 *      running task）」という注記が付く（qwen-code-adaptor のステアリング経路）。
 *   2. セッションが再びアイドルになった後、`session` 引数を明示した handoff は、通常の
 *      受理されたプロンプトになる（新しいジョブで、'joined' の注記は無い）。
 *
 * 【補足】このファイルの役割: ユーザーが作業中に「ついでに changelog も更新して」のように
 * 追加指示を出したとき、新しい作業を別に始めるのではなく、実行中のターンへ合流させることの検証。
 * 実際に追加指示がモデルへのリクエストに含まれたかも確認する（注記の文言だけで合格させない）。
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sleep } from './cli/_daemon-harness.js';
import {
  contextTextOf,
  functionCallOutputOf,
  type FakeDashScopeConnection,
} from './fake-dashscope-server.js';
import {
  bootLiveStack,
  deferred,
  startLiveCall,
  waitForLiveResponseAfter,
  withTimeout,
  type Deferred,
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

// 【補足】この文字列を含むモデルリクエストは、テストが slowGate を解除するまで応答が保留される。
const SLOW_MARKER = 'steer-slow-task';

describeE2E('qwen-live M2 — mid-turn steering', () => {
  let stack: LiveStack;
  let conn: FakeDashScopeConnection;
  let sessionHandle = '';
  const slowGate: Deferred = deferred();
  const slowRequestSeen: Deferred = deferred();
  /** Serialized `messages` of every model request the fake endpoint saw. （偽エンドポイントが受けた全モデルリクエストの `messages` を JSON 文字列化したもの） */
  const modelRequests: string[] = [];
  // 【補足】slowGate: 遅いターンを解放するためのゲート。slowRequestSeen: 遅いターンのリクエストが
  // 偽モデルに届いた（＝ serve のターンが確実に実行中になった）ことの通知。

  // 【補足】音声 LLM に任意のツールを 1 回呼ばせ、その結果（受領通知）を JSON で返すヘルパー。
  // handoff 以外のツールはその場で継続応答が発生するので、その完了（tool_continuation）まで待つ。
  // handoff は作業完了後に別途発話されるため、ここでは待たない。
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
    if (name !== 'handoff')
      await waitForLiveResponseAfter(
        stack,
        receiptMessage,
        'tool_continuation',
      );
    return JSON.parse(functionCallOutputOf(receiptMessage)!.output) as Record<
      string,
      unknown
    >;
  };

  const handoff = (
    callId: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => toolCall('handoff', callId, args);

  /**
   * Poll the session through the protocol's own probe (session_monitor)
   * until the orchestrator reports it idle. A steered mid-turn message can
   * legitimately be promoted into a follow-up turn after the first one
   * completes, so "the [COMPLETE] arrived" does not imply "idle".
   *
   * 日本語
   * プロトコル自身の問い合わせ手段（session_monitor ツール）でセッションをポーリングし、
   * オーケストレーターがアイドルと報告するまで待つ。ターン途中に差し込まれたメッセージは、
   * 最初のターンの完了後に後続ターンへ昇格されることが正当にありうるので、
   * 「[COMPLETE] が届いた」ことは「アイドルになった」ことを意味しない。
   * 【補足】200ms 間隔で再確認し、timeoutMs（既定 30 秒）を過ぎたら例外にする。
   */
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
        {
          session,
        },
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
    stack = await bootLiveStack({
      makeOpenAIHandler:
        () =>
        async ({ body }) => {
          const messages = JSON.stringify(body['messages'] ?? []);
          modelRequests.push(messages);
          if (messages.includes(SLOW_MARKER)) {
            slowRequestSeen.resolve();
            await slowGate.promise; // hang the turn until the test releases it （テストが解放するまでターンを止めておく）
            return { content: 'slow task finished' };
          }
          return { content: 'ok' };
        },
    });
    conn = (await startLiveCall(stack)).conn;
  }, 180_000);

  afterAll(async () => {
    slowGate.resolve(); // never leave serve hung on teardown （後片付け時に serve を待たせたままにしない）
    await stack?.dispose();
  }, 60_000);

  // 【補足】シナリオ 1: 実行中のセッションへの 2 つ目の handoff が「合流（joined）」になること。
  // 1 つ目の受領通知から得たセッションハンドル（session_<数字>）を 2 つ目に明示的に渡す。
  it('joins the running turn when handing off to a busy session', async () => {
    const first = await handoff('call-s1', { task: SLOW_MARKER });
    expect(first['status']).toBe('accepted');
    expect(typeof first['job']).toBe('string');
    sessionHandle = String(first['session']);
    expect(sessionHandle).toMatch(/^session_\d+$/);

    // The serve turn is really running: the model request is parked on the
    // gate inside the fake OpenAI handler.
    // serve のターンが本当に実行中であることを確認: モデルへのリクエストが偽 OpenAI
    // ハンドラー内のゲートで止まっている。
    await withTimeout(
      slowRequestSeen.promise,
      30_000,
      'the slow turn to reach the fake model endpoint',
    );

    const second = await handoff('call-s2', {
      task: 'also update the changelog',
      session: sessionHandle,
    });
    expect(second['status']).toBe('accepted');
    expect(second['session']).toBe(sessionHandle);
    expect(String(second['note'])).toContain('joined');

    // Release the turn; its conclusion must flow back as [COMPLETE].
    // ターンを解放する。その結論は [COMPLETE] として戻ってこなければならない。
    const inboxIndex = stack.fakeDash.inbox.length;
    slowGate.resolve();
    const complete = await stack.fakeDash.waitForMessage(
      (message) => {
        const text = contextTextOf(message);
        return text !== undefined && /\[COMPLETE job_\d+\]/.test(text);
      },
      {
        timeoutMs: 30_000,
        fromIndex: inboxIndex,
        description: 'the [COMPLETE] injection for the steered turn',
      },
    );
    expect(contextTextOf(complete)).toContain('slow task finished');
    const spoken = await stack.fakeDash.waitForMessage(
      (message) => {
        const text = contextTextOf(message);
        return (
          text?.startsWith('[SPEAK_TO_USER] ') === true &&
          text.includes('slow task finished')
        );
      },
      { fromIndex: stack.fakeDash.inbox.indexOf(complete) + 1 },
    );
    await waitForLiveResponseAfter(stack, spoken, 'backend_speech');
  });

  // 【補足】シナリオ 2: アイドルに戻ったセッションへの handoff は、合流でもキュー待ち（queued）でもない
  // 通常の新規ジョブになること。前のテストで設定した sessionHandle を引き続き使う。
  it('accepts a plain handoff to the now-idle session', async () => {
    // The joined instruction may be promoted into a follow-up turn after the
    // first turn completes; wait until the orchestrator reports idle.
    // 合流した指示は、最初のターン完了後に後続ターンへ昇格されることがある。
    // オーケストレーターがアイドルを報告するまで待つ。
    await waitForIdleSession(sessionHandle);

    // The 'joined' receipt was not just wording: by the time the session is
    // idle again, the steered instruction must have reached the model in
    // some request (injected mid-turn or promoted to a follow-up turn).
    // 「joined」の受領通知は単なる文言ではない: セッションが再びアイドルになるまでに、
    // ステアリングした指示がいずれかのリクエストでモデルに届いていなければならない
    // （ターン途中に注入されたか、後続ターンに昇格されたかは問わない）。
    expect(
      modelRequests.some((request) =>
        request.includes('also update the changelog'),
      ),
    ).toBe(true);

    const inboxIndex = stack.fakeDash.inbox.length;
    const receipt = await handoff('call-s3', {
      task: 'one more quick task',
      session: sessionHandle,
    });
    expect(receipt['status']).toBe('accepted');
    expect(receipt['session']).toBe(sessionHandle);
    expect(typeof receipt['job']).toBe('string');
    // Idle session ⇒ a fresh prompt, not a mid-turn join.
    // アイドルなセッション ⇒ ターン途中の合流ではなく、新しいプロンプトになる。
    expect(String(receipt['note'] ?? '')).not.toContain('joined');
    expect(String(receipt['note'] ?? '')).not.toContain('queued');

    const job = String(receipt['job']);
    await stack.fakeDash.waitForMessage(
      (message) =>
        contextTextOf(message)?.includes(`[COMPLETE ${job}]`) ?? false,
      {
        fromIndex: inboxIndex,
        timeoutMs: 30_000,
        description: `[COMPLETE ${job}] for the idle handoff`,
      },
    );
  });
});
