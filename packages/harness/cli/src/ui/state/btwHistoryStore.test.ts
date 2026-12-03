/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ui/state/btwHistoryStore.ts の BtwHistoryStore（/btw 横道質問の状態ストア）のテスト。
// 実際の LLM 呼び出し（core の runSideQuestion）は使わず、コンストラクタに差し込める runner を
// 「呼ばれたら Promise を保留し、テストが手動で resolve/reject する」フェイクに置き換えている。
// これにより、ストリーミング途中・再試行中・キャンセル後の遅延回答など、タイミング依存の状況を決定的に再現できる。
import { describe, expect, it, vi } from 'vitest';
import type {
  QueryEvent,
  SideQuestionParams,
  SideQuestionResult,
} from '@qwen-code/core';
import { BTW_HISTORY_LIMIT, BtwHistoryStore } from './btwHistoryStore.js';

// 【補足】runner が受け取った引数と、その Promise を外から完了させる関数の組。calls[n] が n 回目の ask に対応する。
interface PendingCall {
  params: SideQuestionParams;
  resolve: (result: SideQuestionResult) => void;
  reject: (error: unknown) => void;
}

// 【補足】ストアとフェイク runner を作る。now は現在時刻を返す関数で、再試行予定時刻（retryAt）の計算を固定値にするために差し替え可能。
// `1_000` の `_` は数値の桁区切り（Java と同じ書き方）。
function createStore(now: () => number = () => 1_000) {
  const calls: PendingCall[] = [];
  const runner = vi.fn(
    (params: SideQuestionParams) =>
      new Promise<SideQuestionResult>((resolve, reject) => {
        calls.push({ params, resolve, reject });
      }),
  );
  return { store: new BtwHistoryStore(runner, now), runner, calls };
}

// 【補足】runSideQuestion の戻り値を模したオブジェクトを作る。synthetic=true は「API エラー等で実回答ではなく合成された文言」を表す。
function result(textContent: string, synthetic = false): SideQuestionResult {
  return {
    textContent,
    synthetic,
    totalUsage: {} as SideQuestionResult['totalUsage'],
  };
}

// 【補足】ストリーミング中に届くテキスト差分イベント（content_block_delta / text_delta）を作る。
function textDelta(text: string): QueryEvent {
  return {
    type: 'stream_event',
    event: {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    },
  };
}

// 【補足】API が 429（レート制限）を返し、delayMs 後に再試行することを知らせる system イベントを作る。
function apiRetry(delayMs: number): QueryEvent {
  return {
    type: 'system',
    subtype: 'api_retry',
    attempt: 2,
    max_retries: 5,
    retry_delay_ms: delayMs,
    error_status: 429,
    uuid: 'retry',
    timestamp: '2026-09-13T00:00:00.000Z',
    content: '',
  } as unknown as QueryEvent;
}

// 【補足】setImmediate を待つことで、resolve 済み Promise の then 処理（マイクロタスク）をすべて流し切ってから検証に進む。
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('BtwHistoryStore', () => {
  // 【補足】回答が 1 回だけ exchanges に記録され、次の質問で history としてモデルへ渡ることを検証する。
  // model を指定していないので params に model プロパティが含まれない（セッションの既定モデルを使う）ことも確認する。
  it('records an answer once and threads it into the next question', async () => {
    const { store, calls } = createStore();

    const firstId = store.ask('What are we building?', {
      sessionId: 'btw-test-session',
      config: {} as SideQuestionParams['config'],
    });
    calls[0].params.onEvent?.(textDelta('A session'));
    expect(store.getSnapshot().requests[0].streamingText).toBe('A session');
    calls[0].resolve(result('A session cache.'));
    await flush();

    expect(store.getSnapshot().requests[0]).toMatchObject({
      streamingText: '',
      outcome: { kind: 'answered', response: 'A session cache.' },
    });
    expect(store.getSnapshot().exchanges).toEqual([
      {
        id: firstId,
        question: 'What are we building?',
        response: 'A session cache.',
      },
    ]);

    store.ask('Where does it live?', {
      sessionId: 'btw-test-session',
      config: {} as SideQuestionParams['config'],
    });
    expect(calls[1].params.history).toEqual([
      { question: 'What are we building?', response: 'A session cache.' },
    ]);
    expect(calls[1].params).not.toHaveProperty('model');
  });

  // 【補足】合成回答（API エラー文言）・空白だけの回答・失敗した要求は、次の質問の文脈（exchanges）に混ぜない。
  // 混ぜるとエラー文言などがモデルへの会話履歴として送られてしまう。outcome の種類は正しく区別して残す。
  it('keeps synthetic, empty and failed outcomes out of history', async () => {
    const { store, calls } = createStore();

    const syntheticId = store.ask('a', {
      sessionId: 'btw-test-session',
      config: {} as SideQuestionParams['config'],
    });
    const emptyId = store.ask('b', {
      sessionId: 'btw-test-session',
      config: {} as SideQuestionParams['config'],
    });
    const failedId = store.ask('c', {
      sessionId: 'btw-test-session',
      config: {} as SideQuestionParams['config'],
    });
    calls[0].resolve(result('(API error: overloaded)', true));
    calls[1].resolve(result('   '));
    calls[2].reject(new Error('boom'));
    await flush();

    const { exchanges, requests } = store.getSnapshot();
    expect(exchanges).toEqual([]);
    const outcomeOf = (id: string) =>
      requests.find((request) => request.id === id)?.outcome;
    expect(outcomeOf(syntheticId)).toEqual({
      kind: 'synthetic',
      response: '(API error: overloaded)',
    });
    expect(outcomeOf(emptyId)).toEqual({ kind: 'empty' });
    expect(outcomeOf(failedId)).toEqual({ kind: 'failed', error: 'boom' });
  });

  // 【補足】ストリーミング文字列の巻き戻し処理を検証する。流れ:
  // 1. 'Hello ' を受信後に request_start（2 回目の API 呼び出し開始）→ 'partial' を受信。
  // 2. result_text_reset が来たら、直近の呼び出し分（'partial'）だけ捨てて 'Hello ' に戻す。
  // 3. 'again' 受信後に api_retry が来たら、その呼び出し分も捨て、retry 情報（retryAt = now + 遅延）を記録する。
  // 4. 次のテキストが届いたら再試行は終わったとみなし retry を null に戻す。
  it('streams text, rolls back retried calls and clears retry state', () => {
    let now = 1_000;
    const { store, calls } = createStore(() => now);
    const id = store.ask('q', {
      sessionId: 'btw-test-session',
      config: {} as SideQuestionParams['config'],
    });
    const emit = (event: QueryEvent) => calls[0].params.onEvent?.(event);
    const request = () =>
      store.getSnapshot().requests.find((entry) => entry.id === id);

    emit({ type: 'request_start' });
    emit(textDelta('Hello '));
    emit({ type: 'request_start' });
    emit(textDelta('partial'));
    emit({ type: 'result_text_reset', reason: 'malformed_tool_use_retry' });
    expect(request()?.streamingText).toBe('Hello ');

    emit(textDelta('again'));
    now = 2_000;
    emit(apiRetry(750));
    expect(request()?.streamingText).toBe('Hello ');
    expect(request()?.retry).toEqual({
      attempt: 2,
      maxRetries: 5,
      status: 429,
      retryAt: 2_750,
    });

    emit(textDelta('done'));
    expect(request()?.streamingText).toBe('Hello done');
    expect(request()?.retry).toBeNull();
  });

  // 【補足】abort() で実行中の要求を中断すると AbortSignal が aborted になり、途中テキストが消え、
  // 後から届いた回答は無視されて outcome は 'cancelled' のままになることを検証する。
  it('cancels a running request and ignores its late answer', async () => {
    const { store, calls } = createStore();
    const id = store.ask('q', {
      sessionId: 'btw-test-session',
      config: {} as SideQuestionParams['config'],
    });
    calls[0].params.onEvent?.(textDelta('partial answer'));

    store.abort(id);
    expect(store.getSnapshot().requests[0].streamingText).toBe('');
    expect(calls[0].params.signal?.aborted).toBe(true);
    calls[0].resolve(result('too late'));
    await flush();

    const { exchanges, requests } = store.getSnapshot();
    expect(exchanges).toEqual([]);
    expect(requests[0].outcome).toEqual({ kind: 'cancelled' });
  });

  // 【補足】同じセッション ID の再バインドでは履歴を保つが、別セッション（/clear や /new 相当）に変わると
  // 実行中の要求を中断し、履歴も要求も全部破棄する。古いセッションの回答が新セッションに紛れ込まないため。
  it('drops history and late answers when the session changes', async () => {
    const { store, calls } = createStore();
    store.bindSession('session-a');
    store.ask('kept?', {
      sessionId: 'btw-test-session',
      config: {} as SideQuestionParams['config'],
    });
    calls[0].resolve(result('yes'));
    await flush();
    store.bindSession('session-a');
    expect(store.getSnapshot().exchanges).toHaveLength(1);

    store.ask('running', {
      sessionId: 'btw-test-session',
      config: {} as SideQuestionParams['config'],
    });
    store.bindSession('session-b');
    expect(calls[1].params.signal?.aborted).toBe(true);
    calls[1].resolve(result('from the old session'));
    await flush();

    expect(store.getSnapshot()).toEqual({ exchanges: [], requests: [] });
  });

  // 【補足】reset() 後に、古い要求から遅れて届いたイベント・再試行・回答が新しい状態を一切変えないこと
  // （スナップショットが同じ参照のまま＝更新通知もない）を検証する。
  it('ignores old events and completions while a new session request runs', async () => {
    const { store, calls } = createStore();
    store.ask('old question', {
      sessionId: 'btw-test-session',
      config: {} as SideQuestionParams['config'],
    });
    store.reset();
    const currentId = store.ask('new question', {
      sessionId: 'btw-test-session',
      config: {} as SideQuestionParams['config'],
    });
    calls[1].params.onEvent?.(textDelta('current text'));
    const snapshot = store.getSnapshot();

    calls[0].params.onEvent?.(textDelta('late text'));
    calls[0].params.onEvent?.(apiRetry(1_000));
    calls[0].resolve(result('late answer'));
    await flush();

    expect(store.getSnapshot()).toBe(snapshot);
    store.abort(currentId);
    expect(calls[1].params.signal?.aborted).toBe(true);
  });

  // 【補足】BTW_HISTORY_LIMIT を超えたら古いものから捨て、最新の上限件数だけ残す（モデルに送る文脈が際限なく増えないように）。
  it('caps history at the most recent exchanges', async () => {
    const { store, calls } = createStore();
    for (let index = 0; index < BTW_HISTORY_LIMIT + 3; index += 1) {
      store.ask(`q${index}`, {
        sessionId: 'btw-test-session',
        config: {} as SideQuestionParams['config'],
      });
      calls[index].resolve(result(`a${index}`));
    }
    await flush();

    const { exchanges, requests } = store.getSnapshot();
    expect(exchanges).toHaveLength(BTW_HISTORY_LIMIT);
    expect(exchanges[0].question).toBe('q3');
    expect(requests).toHaveLength(BTW_HISTORY_LIMIT);
  });

  // 【補足】removeExchanges() は指定 ID のやり取りだけ削除する（BtwDialog の x キー操作に対応）。
  it('removes only the given exchanges', async () => {
    const { store, calls } = createStore();
    const first = store.ask('first', {
      sessionId: 'btw-test-session',
      config: {} as SideQuestionParams['config'],
    });
    const second = store.ask('second', {
      sessionId: 'btw-test-session',
      config: {} as SideQuestionParams['config'],
    });
    calls[0].resolve(result('1'));
    calls[1].resolve(result('2'));
    await flush();

    store.removeExchanges([first]);

    expect(store.getSnapshot().exchanges.map((entry) => entry.id)).toEqual([
      second,
    ]);
  });

  // 【補足】引数なしの /btw で再表示する対象を選ぶ getReopenTargetId() の検証。実行中の要求があればそれを優先し、
  // なければ最後に回答済みの要求を返す。
  it('reopens the newest running request before the last answer', async () => {
    const { store, calls } = createStore();
    expect(store.getReopenTargetId()).toBeUndefined();

    const answered = store.ask('answered', {
      sessionId: 'btw-test-session',
      config: {} as SideQuestionParams['config'],
    });
    calls[0].resolve(result('done'));
    await flush();
    expect(store.getReopenTargetId()).toBe(answered);

    const running = store.ask('running', {
      sessionId: 'btw-test-session',
      config: {} as SideQuestionParams['config'],
    });
    expect(store.getReopenTargetId()).toBe(running);
  });
});
