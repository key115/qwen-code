/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * qwen-live M2 — result-injection window discipline (orchestrator/injector):
 *
 *   1. a backend turn_complete that arrives while a realtime response is in
 *      flight is NOT injected; it is delivered right after the response
 *      settles (`response.done`);
 *   2. several jobs finishing while the window is closed are batched into a
 *      single conversation.item.create context injection (Injector.flush
 *      joins the whole batch into one silent context message).
 *
 * The fake OpenAI handler gates each backend turn on a marker-keyed deferred
 * so the test controls exactly when qwen serve finishes each turn. The
 * daemon-side "turn_complete reached the orchestrator" edge is observed
 * through the daemon's session JSONL log.
 *
 * 日本語
 * qwen-live M2 — 結果注入ウィンドウの規律（orchestrator / injector）:
 *
 *   1. リアルタイム応答の処理中（in flight）に届いたバックエンドの turn_complete は
 *      その場では注入せず、応答が確定した（`response.done`）直後に届ける。
 *   2. ウィンドウが閉じている間に複数のジョブが完了した場合は、1 回の
 *      conversation.item.create によるコンテキスト注入にまとめる（Injector.flush が
 *      溜まった分を 1 つの読み上げないコンテキストメッセージに結合する）。
 *
 * 偽 OpenAI のハンドラーは、バックエンドの各ターンをマーカー文字列ごとの deferred（ゲート）で
 * 止めておくので、qwen serve が各ターンをいつ終えるかをテストが正確に制御できる。
 * デーモン内部で「turn_complete がオーケストレーターに届いた」瞬間は、デーモンの
 * セッション JSONL ログで観測する。
 *
 * 【補足】このファイルの役割: 「音声 LLM が話している最中に作業結果を割り込ませない」ことの検証。
 * 話している途中で会話履歴に項目を差し込むと、応答が乱れたり途切れたりするため、
 * デーモンは応答が終わるまで結果をキューに溜める。用語:
 *   - ウィンドウ（injection window）: 注入してよいタイミング。応答の処理中は「閉じている」。
 *   - ゲート: テストが resolve するまで偽 OpenAI の応答を保留させる仕掛け。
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
  waitForLiveLogEvents,
  waitForLiveResponseAfter,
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

// 【補足】セッションログのイベントが「バックエンドのターン完了」かどうかの判定関数。
const isTurnComplete = (event: {
  type: string;
  payload: Record<string, unknown>;
}) =>
  event.type === 'backend.event' && event.payload['type'] === 'turn_complete';

describeE2E('qwen-live M2 — injection window', () => {
  /** Consumed by the fake model: a gate is deleted the moment it matches. （偽モデルが消費する側: 一致した瞬間にゲートは削除される） */
  const gates = new Map<string, Deferred>();
  /** Stable test-side resolve handles (the fake model never touches these). （テスト側が持ち続ける resolve 用ハンドル。偽モデルは触らない） */
  const gateHandles = new Map<string, Deferred>();
  let stack: LiveStack;
  let conn: FakeDashScopeConnection;
  let callSeq = 0;

  // 【補足】ゲート付きの handoff を 1 件行い、受領通知（receipt）を返すヘルパー。
  //   1. task 名をキーにゲートを登録（偽 OpenAI はこの task 名を含むターンで待たされる）。
  //   2. 音声 LLM が handoff ツールを呼ぶよう予約し、ユーザー発話を模擬する。
  //   3. デーモンがツール結果として返す受領通知を待ち、status=accepted と job ID を確認する。
  // この時点では serve 側のターンはゲートで止まっており、まだ完了しない。
  const gatedHandoff = async (
    task: string,
    extraArgs: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> => {
    const gate = deferred();
    gates.set(task, gate);
    gateHandles.set(task, gate);
    const callId = `call-h${++callSeq}`;
    const fromIndex = stack.fakeDash.inbox.length;
    conn.queueFunctionCall({
      name: 'handoff',
      argumentsJson: JSON.stringify({ task, ...extraArgs }),
      callId,
    });
    conn.speakTranscript(`Please run ${task}.`);
    const receiptMessage = await stack.fakeDash.waitForMessage(
      (message) => functionCallOutputOf(message)?.callId === callId,
      {
        fromIndex,
        timeoutMs: 30_000,
        description: `handoff receipt for ${task}`,
      },
    );
    const receipt = JSON.parse(
      functionCallOutputOf(receiptMessage)!.output,
    ) as Record<string, unknown>;
    expect(receipt['status']).toBe('accepted');
    expect(typeof receipt['job']).toBe('string');
    return receipt;
  };

  /** Open a held response and wait until the daemon has registered it. （保留状態の応答を開始し、デーモンがそれを認識するまで待つ） */
  // 【補足】ホストの状態が speaking になれば「応答の処理中＝注入ウィンドウが閉じた」と判断できる。
  // 戻り値の ID は、後で finishResponse() に渡してウィンドウを開け直すために使う。
  const holdResponse = async (): Promise<string> => {
    const stateIndex = stack.host.states.length;
    const holdId = conn.beginResponse();
    await stack.host.waitForState(
      (entry) => entry.status['state'] === 'speaking',
      { timeoutMs: 10_000, fromIndex: stateIndex },
    );
    return holdId;
  };

  beforeAll(async () => {
    stack = await bootLiveStack({
      makeOpenAIHandler:
        () =>
        async ({ body }) => {
          // qwen serve sends the WHOLE conversation history with every model
          // request, and both tests share one backend session — so match
          // markers only against the current turn's LAST message (earlier
          // turns' markers stay in the history forever) and consume the gate
          // on match so a settled gate can never vacuously match a later
          // turn.
          //
          // 日本語
          // qwen serve はモデルへのリクエストごとに会話履歴「全体」を送り、しかも両テストは
          // 1 つのバックエンドセッションを共有する。そのため、マーカーは現在のターンの「最後の」
          // メッセージだけと照合し（以前のターンのマーカーは履歴に残り続ける）、一致したら
          // ゲートを消費（削除）する。こうすれば、解決済みのゲートが後のターンに意味もなく
          // 一致してしまうことはない。
          // 【補足】一致したら gate.promise を await して応答を保留し、テストが resolve した時点で
          // 「finished <マーカー>」を返す。一致しなければ即座に 'ok' を返す。
          const messages = (body['messages'] ?? []) as unknown[];
          const lastMessage = JSON.stringify(messages.at(-1) ?? '');
          for (const [marker, gate] of gates) {
            if (lastMessage.includes(marker)) {
              gates.delete(marker);
              await gate.promise;
              return { content: `finished ${marker}` };
            }
          }
          return { content: 'ok' };
        },
    });
    conn = (await startLiveCall(stack)).conn;
  }, 180_000);

  afterAll(async () => {
    for (const gate of gateHandles.values()) gate.resolve(); // never leave serve hung （serve を待たせたまま終わらない）
    await stack?.dispose();
  }, 60_000);

  // 【補足】シナリオ 1: 応答の処理中に完了した作業の結果は、応答が終わるまで保留されること。
  // 流れ: handoff → 応答を保留状態で開始（ウィンドウを閉じる）→ ゲート解除で serve のターン完了
  // → 注入されていないことを確認 → 応答を確定 → [COMPLETE] と [SPEAK_TO_USER] が届くことを確認。
  it('holds [COMPLETE] while a response is in flight and injects after response.done', async () => {
    const inboxIndex = stack.fakeDash.inbox.length;
    const receipt = await gatedHandoff('inject-window-task');
    const job = String(receipt['job']);

    // Close the injection window: a response is now in flight.
    // 注入ウィンドウを閉じる: これで応答が処理中になる。
    const holdId = await holdResponse();

    // Let the backend turn finish and wait until the daemon's orchestrator
    // has consumed the turn_complete event (session-log sync point).
    // バックエンドのターンを完了させ、デーモンのオーケストレーターが turn_complete イベントを
    // 受け取るまで待つ（セッションログを同期ポイントとして使う）。
    gateHandles.get('inject-window-task')!.resolve();
    await waitForLiveLogEvents(stack.dataDir, isTurnComplete, {
      minCount: 1,
      timeoutMs: 30_000,
      description: 'backend.event turn_complete (inject-window-task)',
    });
    // Negative assertion needs a bounded settle window: a (buggy) premature
    // injection would be written to this loopback socket within milliseconds
    // of the log line above — there is no further event to await when the
    // implementation is correct.
    // 「起きないこと」の検証には、上限付きの待ち時間が必要。もし（バグで）早すぎる注入が
    // あれば、上のログ行から数ミリ秒以内にこのループバックソケットへ書き込まれるはず。
    // 実装が正しい場合は待つべき後続イベントが存在しないので、固定時間だけ待つ。
    await sleep(250);
    const premature = stack.fakeDash.inbox
      .slice(inboxIndex)
      .map((message) => contextTextOf(message) ?? '')
      .filter((text) => text.includes('[COMPLETE'));
    expect(premature).toEqual([]);

    // Reopen the window: the queued conclusion must now arrive.
    // ウィンドウを再び開く: キューに溜まっていた結論がここで届くはず。
    // 【補足】最後に waitForLiveResponseAfter で発話応答の完了まで待ち、次のテストに状態を持ち越さない。
    conn.finishResponse(holdId);
    const complete = await stack.fakeDash.waitForMessage(
      (message) => {
        const text = contextTextOf(message);
        return text !== undefined && text.includes(`[COMPLETE ${job}]`);
      },
      {
        timeoutMs: 15_000,
        fromIndex: inboxIndex,
        description: `[COMPLETE ${job}] after response.done`,
      },
    );
    expect(contextTextOf(complete)).toContain('finished inject-window-task');
    const spoken = await stack.fakeDash.waitForMessage(
      (message) => {
        const text = contextTextOf(message);
        return (
          text?.startsWith('[SPEAK_TO_USER] ') === true &&
          text.includes('finished inject-window-task')
        );
      },
      { fromIndex: stack.fakeDash.inbox.indexOf(complete) + 1 },
    );
    await waitForLiveResponseAfter(stack, spoken, 'backend_speech');
  });

  // 【補足】シナリオ 2: ウィンドウが閉じている間に 2 つの作業が完了したら、1 つの注入にまとめられること。
  // 同じセッションでは 2 つのターンが同時に進めないため、session_create ツールで 2 本目の
  // セッションを作り、それぞれのセッションに handoff する。
  it('batches multiple completions into one context injection', async () => {
    // A second backend session so two independent turns can complete.
    // 2 つの独立したターンが完了できるよう、2 本目のバックエンドセッションを作る。
    const createIndex = stack.fakeDash.inbox.length;
    conn.queueFunctionCall({
      name: 'session_create',
      argumentsJson: JSON.stringify({ label: 'second workstream' }),
      callId: 'call-sc',
    });
    conn.speakTranscript('Create a second workstream.');
    const createdMessage = await stack.fakeDash.waitForMessage(
      (message) => functionCallOutputOf(message)?.callId === 'call-sc',
      {
        fromIndex: createIndex,
        timeoutMs: 30_000,
        description: 'session_create receipt',
      },
    );
    const created = JSON.parse(
      functionCallOutputOf(createdMessage)!.output,
    ) as Record<string, unknown>;
    expect(created['status']).toBe('ok');
    const secondSession = String(created['handle']);
    await waitForLiveResponseAfter(stack, createdMessage, 'tool_continuation');

    const receiptA = await gatedHandoff('batch-task-a');
    const receiptB = await gatedHandoff('batch-task-b', {
      session: secondSession,
    });
    expect(receiptB['session']).toBe(secondSession);
    const jobA = String(receiptA['job']);
    const jobB = String(receiptB['job']);
    expect(jobA).not.toBe(jobB);

    const inboxIndex = stack.fakeDash.inbox.length;
    const holdId = await holdResponse();

    gateHandles.get('batch-task-a')!.resolve();
    gateHandles.get('batch-task-b')!.resolve();
    // 1 turn_complete from the previous test + 2 here.
    // 前のテストの turn_complete 1 件 + ここでの 2 件（ログは累積するので合計 3 件を待つ）。
    await waitForLiveLogEvents(stack.dataDir, isTurnComplete, {
      minCount: 3,
      timeoutMs: 30_000,
      description: 'backend.event turn_complete (batch-task-a/b)',
    });
    await sleep(250); // bounded settle window for the negative assertion （「起きないこと」を検証するための上限付き待ち時間）
    const premature = stack.fakeDash.inbox
      .slice(inboxIndex)
      .map((message) => contextTextOf(message) ?? '')
      .filter((text) => text.includes('[COMPLETE'));
    expect(premature).toEqual([]);

    conn.finishResponse(holdId);
    // The injector flushes the whole queue as ONE combined context item:
    // both job conclusions must land in the same conversation.item.create.
    // インジェクターはキュー全体を「1 つ」の結合済みコンテキスト項目として送り出す:
    // 両ジョブの結論が同じ conversation.item.create に入っていなければならない。
    const merged = await stack.fakeDash.waitForMessage(
      (message) => {
        const text = contextTextOf(message);
        return text !== undefined && text.includes(`[COMPLETE ${jobA}]`);
      },
      {
        timeoutMs: 15_000,
        fromIndex: inboxIndex,
        description: `the merged [COMPLETE ${jobA}]/[COMPLETE ${jobB}] injection`,
      },
    );
    const mergedText = contextTextOf(merged)!;
    expect(mergedText).toContain(`[COMPLETE ${jobA}]`);
    expect(mergedText).toContain(`[COMPLETE ${jobB}]`);
  });
});
