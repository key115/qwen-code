/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Client-level contract tests for the session-swap telemetry transaction
 * (#9833). These exercise LlmClient.beginTelemetrySwap /
 * commitTelemetrySwap / abortTelemetrySwap against the REAL
 * UiTelemetryService singleton — client.test.ts mocks the service, so it
 * cannot observe the aggregate these methods exist to protect.
 *
 * 日本語
 * セッション切り替え時のテレメトリートランザクションをクライアント単位で検証します（#9833）。
 * LlmClient.beginTelemetrySwap、commitTelemetrySwap、abortTelemetrySwap を、実際の UiTelemetryService のシングルトンで実行します。client.test.ts ではサービスをモックにするため、これらのメソッドが保護する集計値を確認できません。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { LlmClient } from './client.js';
import {
  uiTelemetryService,
  EVENT_API_RESPONSE,
  type UiEvent,
} from '../telemetry/uiTelemetry.js';
import type { Config } from '../config/config.js';
import type { ResumedSessionData } from '../services/sessionService.js';
import { SessionStartSource } from '../hooks/types.js';
import type { LlmChat } from './llm-chat.js';
import { userText } from '../test-utils/model-fixtures.js';

const SESSION_A = 'session-A';
const SESSION_B = 'session-B';

const T0 = '2026-08-24T00:00:00.000Z';

function storedApiEvent(tokens: number, id = `resp-${tokens}`): UiEvent {
  return {
    'event.name': EVENT_API_RESPONSE,
    'event.timestamp': T0,
    response_id: id,
    model: 'test-model',
    duration_ms: 10,
    input_token_count: tokens,
    output_token_count: 0,
    cached_content_token_count: 0,
    thoughts_token_count: 0,
    total_token_count: tokens,
    prompt_id: SESSION_A,
  } as UiEvent;
}

/** A stored transcript: a user turn plus one API-response telemetry record. （保存済みのトランスクリプトです。ユーザーのターンと API 応答のテレメトリー記録1件を持ちます。） */
function conversationWith(tokens: number, sessionId = SESSION_A) {
  const common = {
    parentUuid: null,
    sessionId,
    timestamp: T0,
    cwd: '/',
    version: 'test',
  };
  return {
    sessionId,
    projectHash: 'project-1',
    startTime: T0,
    lastUpdated: T0,
    messages: [
      { uuid: 'u-1', ...common, type: 'user', message: userText('hello') },
      {
        uuid: `t-${tokens}`,
        ...common,
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: { uiEvent: storedApiEvent(tokens) },
      },
    ],
  };
}

function totalRequests(): number {
  return Object.values(uiTelemetryService.getMetrics().models).reduce(
    (sum, m) => sum + m.api.totalRequests,
    0,
  );
}

const modelsOf = (id: string) =>
  uiTelemetryService.getMetricsForSession(id).models;

function makeEnv() {
  let sessionId = SESSION_A;
  let resumedData: ResumedSessionData | undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const config: any = {
    getSessionId: () => sessionId,
    getResumedSessionData: () => resumedData,
    getToolRegistry: () => ({ getTool: () => undefined }),
    swap(id: string, data?: ResumedSessionData) {
      sessionId = id;
      resumedData = data;
    },
  };
  const client = new LlmClient(config as Config);
  const fakeChat = {
    seedResumeTokenCounts: vi.fn(),
    setLastPromptTokenCount: vi.fn(),
    setCompletedToolCallIds: vi.fn(),
  } as unknown as LlmChat;
  const startChat = vi
    .spyOn(client, 'startChat')
    .mockImplementation(async function (this: LlmClient) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (this as any).chat = fakeChat;
      return fakeChat;
    });
  /** Points the config at `id`, resuming its one-request transcript. （設定を id に切り替え、リクエストが1件あるトランスクリプトを再開します。） */
  const resume = (id: string) =>
    config.swap(id, { conversation: conversationWith(100, id) });
  const enter = (id: string) => {
    resume(id);
    return client.initialize();
  };
  return { client, startChat, resume, enter };
}

/** Live usage on A: a request and, optionally, a skill invocation. （A の進行中の使用量です。リクエストと、指定した場合はスキルの呼び出しを含みます。） */
function addLiveUsage(skill = true) {
  uiTelemetryService.addEvent(storedApiEvent(5, 'live-1'), SESSION_A);
  if (skill) {
    uiTelemetryService.recordSkillInvocation('test-skill', true, SESSION_A);
  }
}

/** A's replay plus live usage, with A's bucket complete. （A の再生分と現在の使用量が入り、A の集計が揃っています。） */
function expectLiveA() {
  expect(totalRequests()).toBe(2);
  const bucketA = uiTelemetryService.getMetricsForSession(SESSION_A);
  expect(bucketA.models['test-model']?.api.totalRequests).toBe(2);
  expect(bucketA.skills?.totalCalls).toBe(1);
}

describe('LlmClient telemetry swap transaction (#9833)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    uiTelemetryService.reset();
  });

  it('a replay outside a transaction arms no undo (startup path)', async () => {
    const { client, enter } = makeEnv();

    // Process-startup resume: no transaction is open, so the replay must be
    // permanent — nothing may later "undo" the process start and wipe the
    // usage accrued since.
    //
    // 日本語
    // プロセスの起動時に再開します。トランザクションは開いていないため、再生結果を確定します。
    // 後で起動時の状態を取り消して、それ以降に
    // 蓄積した使用量が消えることはありません。
    await enter(SESSION_A);
    expect(totalRequests()).toBe(1);

    // Live usage after startup.
    //
    // 日本語
    // 起動後の実際の使用量です。
    addLiveUsage(false);
    expect(totalRequests()).toBe(2);

    // An abort with no armed undo changes nothing.
    //
    // 日本語
    // 取り消す処理がない状態で中断しても、変化はありません。
    expect(client.abortTelemetrySwap()).toBe(false);
    expect(totalRequests()).toBe(2);
  });

  it('abort restores the pre-swap state and forgets the abandoned session', async () => {
    const { client, enter } = makeEnv();

    await enter(SESSION_A);
    addLiveUsage(false);
    expect(totalRequests()).toBe(2);

    // Failed swap to B: forward initialize replays B, then the swap aborts.
    //
    // 日本語
    // B への切り替えが失敗します。初回の initialize では B の記録を再生しますが、その後で中断します。
    client.beginTelemetrySwap();
    await enter(SESSION_B);
    expect(totalRequests()).toBe(3);

    expect(client.abortTelemetrySwap()).toBe(true);
    expect(totalRequests()).toBe(2);
    expect(modelsOf(SESSION_B)).toEqual({});

    // Trap (1): abort must forget initializedSessionId — retrying the same
    // swap replays again instead of early-returning into an under-counted
    // session.
    //
    // 日本語
    // 注意点1です。中断時は initializedSessionId を消去する必要があります。
    // そうすれば再度同じセッションへ切り替えても、使用量が不足した状態で早期に戻らず、
    // 記録を改めて再生します。
    client.beginTelemetrySwap();
    await client.initialize();
    expect(totalRequests()).toBe(3);
    expect(modelsOf(SESSION_B)['test-model']?.api.totalRequests).toBe(1);
    client.commitTelemetrySwap();
  });

  it('commit drops the undo: the replay stays and a later abort cannot reach it', async () => {
    const { client, enter } = makeEnv();

    await enter(SESSION_A);

    client.beginTelemetrySwap();
    await enter(SESSION_B);
    client.commitTelemetrySwap();

    expect(totalRequests()).toBe(2);
    // A later abort has nothing to restore — the committed replay belongs to
    // the session the user is on.
    //
    // 日本語
    // その後に中断しても、復元する内容はありません。
    // 確定した再生結果は、ユーザーが現在使っているセッションに属します。
    expect(client.abortTelemetrySwap()).toBe(false);
    expect(totalRequests()).toBe(2);
  });

  it('the rollback re-initialize does not re-arm: restore lands on top of it', async () => {
    const { client, enter } = makeEnv();

    await enter(SESSION_A);
    // A's skill invocation is never persisted to transcripts, so only the
    // snapshot can carry it across a rollback's re-initialize.
    //
    // 日本語
    // A のスキル呼び出しはトランスクリプトに保存されません。
    // ロールバックで再初期化した後も保持できるのは、スナップショットだけです。
    addLiveUsage();

    // /branch shape: forward replay of the fork, then the rollback's own
    // re-initialize of the parent, then the abort.
    //
    // 日本語
    // /branch と同様の経路です。分岐先の記録を先に再生し、
    // ロールバック時に親を再初期化してから、切り替えを中断します。
    client.beginTelemetrySwap();
    await enter(SESSION_B);
    expect(totalRequests()).toBe(3);

    await enter(SESSION_A); // rollback re-replays A on top（ロールバックが A の記録を重ねて再生します。）
    expect(totalRequests()).toBe(4);

    expect(client.abortTelemetrySwap()).toBe(true);
    // initializedSessionId names the parent (the rollback re-initialized it)
    // — abort must keep it so the parent stays initialized.
    //
    // 日本語
    // initializedSessionId は、ロールバックで再初期化した親を示します。
    // 親を初期化済みのままにするため、中断時にこの値を保持します。
    expect(client.isInitialized()).toBe(true);
    // A's live bucket — including the skill invocation the transcript can
    // never restore — came back with the snapshot.
    //
    // 日本語
    // トランスクリプトからは復元できないスキル呼び出しを含む
    // A の実行中の集計は、スナップショットから復元されます。
    expectLiveA();

    // The kept initializedSessionId is the load-bearing part of the fix:
    // a follow-up same-session initialize — the /resume rollback shape
    // (#9844 review), or /resume of the session the user is already on —
    // early-returns instead of re-replaying A's stored telemetry on top of
    // the live aggregate (a double count) and wiping A's never-persisted
    // state via resetSession.
    //
    // 日本語
    // この修正で重要なのは initializedSessionId を保持することです。
    // 後続で同じセッションを initialize するとき、/resume のロールバック
    // （#9844 のレビュー）や、現在のセッションを /resume する場合は、
    // 早期に戻るため A の保存済みテレメトリーを現在の集計に重ねて再生しません。
    // 重ねると二重計上になり、
    // resetSession で A の未保存の状態も失われます。
    await client.initialize();
    expectLiveA();
  });

  it('same-session initialize early-returns and arms nothing', async () => {
    const { client, enter } = makeEnv();

    await enter(SESSION_A);
    expect(totalRequests()).toBe(1);

    // Same-session "resume": initializedSessionId already matches, so no
    // replay happens and the transaction closes empty.
    //
    // 日本語
    // 同じセッションの再開です。initializedSessionId はすでに一致しています。
    // 再生は行わず、保留処理のないトランザクションを閉じます。
    client.beginTelemetrySwap();
    await client.initialize();
    expect(totalRequests()).toBe(1);
    expect(client.abortTelemetrySwap()).toBe(false);
    expect(totalRequests()).toBe(1);
  });

  it('abort with an open but unarmed transaction is a no-op', async () => {
    const { client } = makeEnv();

    // Fresh-start initialize (no resumed data) replays nothing.
    //
    // 日本語
    // 再開データのない新規初期化では、何も再生しません。
    await client.initialize();
    expect(client.isInitialized()).toBe(true);

    client.beginTelemetrySwap();
    // The swap fails before initialize runs (e.g. the core swap itself
    // throws) — nothing armed, abort must not touch the aggregate.
    //
    // 日本語
    // コアのセッション切り替えが例外を投げるなど、initialize の前に失敗します。
    // 復元の準備はないので、中断しても集計は変更しません。
    uiTelemetryService.addEvent(storedApiEvent(7, 'live-1'), SESSION_A);
    expect(client.abortTelemetrySwap()).toBe(false);
    expect(totalRequests()).toBe(1);
  });

  it('a second begin while a transaction is open is rejected (serialization latch)', async () => {
    const { client, enter } = makeEnv();

    await enter(SESSION_A);

    // The slot doubles as the session-switch latch (#9844): the session
    // picker fires swaps fire-and-forget and no input gate covers them, so
    // a concurrent second /resume or /branch must be rejected here. Two
    // open transactions would entangle — the second replay mutates the
    // same aggregate while the first swap's stale settlement either no-ops
    // or restores over the second's committed state.
    //
    // 日本語
    // 保留場所はセッション切り替えの同時実行を防ぐ役割も持ちます（#9844）。
    // セッション選択 UI は切り替えの完了を待たず、入力の制限もかかりません。
    // そのため同時に2回目の /resume や /branch を行う場合は、ここで拒否する必要があります。
    // トランザクションが2つ同時にあると、2つ目の再生が同じ集計を書き換えます。
    // その状態で1つ目の古い処理を確定すると、
    // 何も起きない場合と、2つ目が確定した状態を上書きする場合があります。
    expect(client.beginTelemetrySwap()).toBe(true);
    expect(client.beginTelemetrySwap()).toBe(false);

    // The rejection leaves the first transaction untouched: it still
    // settles its own replay.
    //
    // 日本語
    // 2つ目の拒否では、最初のトランザクションには触れません。
    // 最初のトランザクションは自身の再生結果を確定できます。
    await enter(SESSION_B);
    expect(totalRequests()).toBe(2);
    expect(client.abortTelemetrySwap()).toBe(true);
    expect(totalRequests()).toBe(1);

    // Once settled, the slot is free again.
    //
    // 日本語
    // 処理が確定すると、保留場所を再び使えます。
    expect(client.beginTelemetrySwap()).toBe(true);
    client.commitTelemetrySwap();
  });

  it('a swap after a failed swap still snapshots the live outgoing bucket', async () => {
    // The outgoing session is captured at begin time (outgoingHint), not
    // keyed on initializedSessionId: the FIRST swap's abort clears
    // initializedSessionId (it names the abandoned session), and a next swap
    // armed on the cleared field would snapshot no outgoing bucket — so the
    // rollback's re-initialize would wipe the live session's
    // never-persisted state (live events, skill invocations) for good.
    //
    // 日本語
    // 切り替え元は、initializedSessionId ではなく開始時に outgoingHint で取得します。
    // 最初の切り替えを中断すると、切り替えを取りやめた先を指す
    // initializedSessionId は消去されます。
    // その状態で次の切り替えがこのフィールドを使うと、切り替え元の集計を保存できません。
    // ロールバック時の再初期化で、現在のセッションのイベントやスキル呼び出しなど、
    // 永続化していない状態が失われます。
    const { client, resume, enter } = makeEnv();

    await enter(SESSION_A);
    addLiveUsage();

    // First swap to B fails after its forward replay; abort restores the
    // pre-swap state and forgets initializedSessionId (it names B).
    //
    // 日本語
    // B への最初の切り替えは、B の再生後に失敗します。
    // 中断処理は切り替え前の状態を復元し、B を指している initializedSessionId を消去します。
    expect(client.beginTelemetrySwap()).toBe(true);
    await enter(SESSION_B);
    expect(totalRequests()).toBe(3);
    expect(client.abortTelemetrySwap()).toBe(true);
    expect(totalRequests()).toBe(2);

    // The hook rollback puts core back on A.
    //
    // 日本語
    // フックのロールバックは、コアを A に戻します。
    resume(SESSION_A);

    // Second swap attempt: initializedSessionId is undefined now, so the
    // outgoing session can only come from the begin-time hint.
    //
    // 日本語
    // 2回目の切り替えを試します。initializedSessionId は undefined なので、
    // 切り替え元を取得できるのは、開始時に渡した値だけです。
    expect(client.beginTelemetrySwap()).toBe(true);
    await enter(SESSION_B);
    expect(totalRequests()).toBe(3);

    // /branch-shaped rollback: re-initialize the parent (its resetSession
    // wipes A's live bucket), then abort puts the snapshot back.
    //
    // 日本語
    // /branch のロールバックと同様に親を再初期化します。
    // resetSession が A の実行中の集計を消し、その後の中断でスナップショットを復元します。
    await enter(SESSION_A);
    expect(client.abortTelemetrySwap()).toBe(true);

    // A's bucket came back complete — including what is never persisted.
    //
    // 日本語
    // 永続化していない内容も含め、A の集計がすべて復元されます。
    expectLiveA();
  });

  it('abort keeps the live parent initialized when the rollback re-initialize armed the undo', async () => {
    // The undo does not always name the abandoned INCOMING session: when a
    // /branch fails between startNewSession(fork) and initialize() (e.g.
    // waitForGoalRuntime rethrows), the forward replay never runs, so the
    // rollback's own re-initialize of the parent arms the still-open
    // transaction's undo — with the PARENT's id. Clearing
    // initializedSessionId there would forget a correctly-initialized live
    // session: the next initialize() of the session the user is already on
    // would skip the early return and re-replay its stored telemetry on
    // top of the live aggregate — a permanent double count, plus the loss
    // of the bucket's never-persisted state (#9844 review).
    //
    // 日本語
    // 取り消し対象に記録されているのは、切り替えを取りやめた先のセッションとは限りません。
    // /branch が startNewSession(fork) と initialize() の間に失敗する場合が当てはまります。
    // たとえば waitForGoalRuntime が例外を投げ直した場合、切り替え先の再生は実行されません。
    // ロールバックで親を再初期化した時点で、まだ開いているトランザクションの復元を準備し、
    // 親の ID が記録されます。ここで initializedSessionId を消去すると、
    // 正しく初期化した現在のセッションが未初期化として扱われます。
    // ユーザーが現在使うセッションの次の initialize() は早期に戻らず、
    // 保存済みのテレメトリーを実行中の集計に重ねて再生します。
    // 二重計上が確定し、
    // 永続化していない集計の状態も失われます（#9844 のレビュー）。
    const { client, startChat, resume, enter } = makeEnv();

    await enter(SESSION_A);
    addLiveUsage();
    expect(totalRequests()).toBe(2);

    // Step 1: /resume B fails AFTER its forward replay, and the rollback's
    // own re-initialize of A fails too (startChat rejects), so
    // initializedSessionId still names the abandoned B; abort restores and
    // clears it — leaving the client initialized-but-unaware, the
    // precondition for the trap below. (A rollback re-initialize that
    // SUCCEEDS sets initializedSessionId back to A, which abort then keeps
    // — see 'the rollback re-initialize does not re-arm'.)
    //
    // 日本語
    // 手順1。/resume で B の記録を再生した後に失敗します。
    // ロールバックで A を再初期化するときも startChat の拒否で失敗します。
    // initializedSessionId は切り替えを取りやめた B を指すため、中断処理で復元して消去します。
    // クライアントは初期化済みでも、そのことを示す値がない状態です。
    // これが下の問題を検証する前提です。ロールバック時に再初期化できれば、
    // initializedSessionId を A に戻し、中断時も保持します。
    // 'the rollback re-initialize does not re-arm' を参照してください。
    expect(client.beginTelemetrySwap()).toBe(true);
    await enter(SESSION_B);
    expect(totalRequests()).toBe(3);
    resume(SESSION_A);
    startChat.mockRejectedValueOnce(new Error('rollback re-init failed'));
    await expect(client.initialize()).rejects.toThrow(
      'rollback re-init failed',
    );
    expect(client.abortTelemetrySwap()).toBe(true);
    expect(totalRequests()).toBe(2);

    // Step 2: /branch — begin captures the outgoing parent, core swaps to
    // the fork, then the failure lands BEFORE the forward initialize. The
    // catch rolls back: startNewSession(parent) + re-initialize, and that
    // re-initialize arms the undo itself.
    //
    // 日本語
    // 手順2。/branch の開始時に切り替え元の親を取得し、コアは分岐先に切り替わります。
    // 分岐先の initialize を実行する前に失敗します。
    // catch では startNewSession(parent) と再初期化でロールバックし、
    // その再初期化自体が復元を準備します。
    expect(client.beginTelemetrySwap()).toBe(true);
    resume('fork-of-A');
    await enter(SESSION_A);
    expect(client.abortTelemetrySwap()).toBe(true);

    // The restore itself is exact...
    //
    // 日本語
    // 復元結果は元の値に完全に一致します。
    expectLiveA();

    // ...and the abort kept the live parent as the initialized session:
    // the next same-session initialize early-returns instead of re-replaying
    // on top of the live aggregate (pre-fix: totalRequests 2 -> 3 and A's
    // bucket lost its never-persisted skill state).
    //
    // 日本語
    // 中断処理後も、使用中の親は初期化済みのままです。
    // 次に同じセッションを initialize すると早期に戻り、現在の集計に記録を重ねて再生しません。
    // 修正前は totalRequests が2から3になり、
    // A の集計から永続化していないスキルの状態も失われていました。
    await client.initialize();
    expectLiveA();
  });

  it('initialize with a SessionStartSource still honors the transaction', async () => {
    const { client, resume } = makeEnv();

    resume(SESSION_A);
    await client.initialize(SessionStartSource.Startup);

    client.beginTelemetrySwap();
    resume(SESSION_B);
    await client.initialize(SessionStartSource.Branch);
    expect(client.abortTelemetrySwap()).toBe(true);
    expect(totalRequests()).toBe(1);
    expect(modelsOf(SESSION_B)).toEqual({});
  });
});
