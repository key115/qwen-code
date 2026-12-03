/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: src/daemon/ui/execution-lifecycle.ts のテスト。
// daemon はセッション更新フレームの _meta.executionLifecycle に「LLM リクエスト 1 回（execution）の開始/終了」を載せて送る。
// - extractExecutionLifecycle(): フレームからその情報を厳密に検証して取り出す（不正なら undefined）
// - reduceExecutionLifecycle(): 実行 ID ごとの状態（unknown / running / success / error …）を集計する純粋関数（reducer）
// web-shell の軌跡（trajectory）表示（packages/web-shell/client/trajectory/）がこれを使ってリクエストの経過を描く。
// 【補足】started / ended は開始・終了イベントの正常な見本。ended は started をスプレッド（...started）で複製して終了用の項目を足したもの。
// frame() は、本文が空テキストで _meta にライフサイクル情報だけを持つ agent_message_chunk フレームを作る。
import { describe, expect, it } from 'vitest';
import {
  createExecutionLifecycleState,
  extractExecutionLifecycle,
  reduceExecutionLifecycle,
} from '../src/daemon/ui/execution-lifecycle.js';
import { normalizeDaemonEvent } from '../src/daemon/ui/normalizer.js';

const started = {
  v: 1,
  kind: 'request',
  executionId: 'exec',
  sessionId: 'session',
  promptId: 'prompt',
  model: 'model',
  startedAt: 100,
  phase: 'started',
};
const ended = {
  ...started,
  phase: 'ended',
  endedAt: 150,
  durationMs: 50,
  outcome: 'success',
};
const frame = (event: unknown) => ({
  sessionUpdate: 'agent_message_chunk',
  content: { type: 'text', text: '' },
  _meta: { executionLifecycle: event },
});

describe('execution lifecycle wire and reducer', () => {
  // 【補足】正常値は余計なフィールド（secret）を捨てたうえでそのまま取り出せること、
  // 不正値（バージョン違い、空白だけの ID、NaN、終了時刻が開始より前、負の所要時間、未知の outcome、
  // outcome が interrupted 以外なのに reason がある、subagentId が文字列でない）は全て undefined で無視されることを確認する。
  // ネットワーク越しの信頼できない入力なので、少しでも形が崩れていれば採用しない方針。
  it('validates discriminants and measurements and drops unrelated payload', () => {
    expect(
      extractExecutionLifecycle(frame({ ...ended, secret: 'discard' })),
    ).toEqual(ended);
    for (const bad of [
      null,
      { ...started, v: 2 },
      { ...started, executionId: ' ' },
      { ...started, startedAt: NaN },
      { ...ended, endedAt: 99 },
      { ...ended, durationMs: -1 },
      { ...ended, outcome: 'timeout' },
      { ...ended, reason: 'consumer_closed' },
      { ...started, subagentId: 1 },
    ]) {
      expect(extractExecutionLifecycle(frame(bad))).toBeUndefined();
    }
    expect(extractExecutionLifecycle({})).toBeUndefined();
  });

  // 【補足】ライフサイクル情報だけを運ぶ（本文が空の）フレームは、チャット表示用の UI イベントを 1 件も生まないことを確認する。
  // これが無いと、会話欄に空のアシスタントメッセージが紛れ込んでしまう。
  it('keeps metadata-only frames out of chat', () => {
    expect(
      normalizeDaemonEvent({
        type: 'session_update',
        data: { update: frame(started) },
      }),
    ).toEqual([]);
  });

  // 【補足】状態遷移のルールを確認する:
  //  1. 再生（replay、過去ログの読み直し）で開始だけ見えた → 'unknown'（本当に今も動いているかは分からない）
  //  2. ライブ（live）で開始を受けた → 'running'
  //  3. 終了を受けた → outcome（'success'）が状態になる
  //  4. 一度終了した実行に、開始や同じ終了が再度届いても状態は変わらない（toBe で「同じオブジェクト」＝更新なしを確認）
  // 終了済みが「実行中」に逆戻り（regress）しないことが重要。
  it('distinguishes replay unknown from live running and never regresses terminal state', () => {
    const replay = reduceExecutionLifecycle(
      createExecutionLifecycleState(),
      frame(started),
      { source: 'replay' },
    );
    expect([...replay.entries.values()][0]?.status).toBe('unknown');
    const live = reduceExecutionLifecycle(replay, frame(started), {
      source: 'live',
    });
    expect([...live.entries.values()][0]?.status).toBe('running');
    const done = reduceExecutionLifecycle(live, frame(ended), {
      source: 'replay',
    });
    expect([...done.entries.values()][0]?.status).toBe('success');
    expect(
      reduceExecutionLifecycle(done, frame(started), { source: 'live' }),
    ).toBe(done);
    expect(
      reduceExecutionLifecycle(done, frame(ended), { source: 'live' }),
    ).toBe(done);
  });

  // 【補足】開始より先に終了が届いても受け入れ、その後の開始は無視する。不正な更新（endedAt が Infinity）も無視されて状態は同一のまま。
  it('accepts end-before-start and ignores malformed updates', () => {
    const state = reduceExecutionLifecycle(
      createExecutionLifecycleState(),
      frame(ended),
      { source: 'replay' },
    );
    expect(
      reduceExecutionLifecycle(state, frame(started), { source: 'live' }),
    ).toBe(state);
    expect(
      reduceExecutionLifecycle(state, frame({ ...ended, endedAt: Infinity }), {
        source: 'live',
      }),
    ).toBe(state);
  });

  // 【補足】同じ実行に食い違う終了（success の後に error）が届いた場合、最初の終了結果は保持したまま conflicted: true の印だけ付けることを確認する。
  it('marks conflicting terminal facts without replacing the first terminal', () => {
    const done = reduceExecutionLifecycle(
      createExecutionLifecycleState(),
      frame(ended),
      { source: 'live' },
    );
    const conflict = reduceExecutionLifecycle(
      done,
      frame({ ...ended, outcome: 'error' }),
      { source: 'live' },
    );
    expect([...conflict.entries.values()][0]).toMatchObject({
      status: 'success',
      conflicted: true,
      event: ended,
    });
  });

  // 【補足】
  // - 同じ executionId でも sessionId や subagentId が違えば別エントリとして扱われる（キーが分離されている）
  // - maxEntries を指定すると、超過分は古い順に追い出される
  // - 既定の上限は 256 件。初期 3 件 + 300 件 = 303 件のうち最古の 47 件（初期 3 件 + '0'〜'43'）が追い出され、先頭は executionId '44' になる
  // メモリが無制限に増えないための上限（bounded）の確認。
  it('isolates session and agent identity and evicts bounded oldest entries', () => {
    let state = createExecutionLifecycleState();
    for (const event of [
      started,
      { ...started, sessionId: 'other' },
      { ...started, subagentId: 'agent' },
    ]) {
      state = reduceExecutionLifecycle(state, frame(event), { source: 'live' });
    }
    expect(state.entries.size).toBe(3);
    const smaller = reduceExecutionLifecycle(state, frame(started), {
      source: 'live',
      maxEntries: 2,
    });
    expect(smaller.entries.size).toBe(2);
    for (let i = 0; i < 300; i++)
      state = reduceExecutionLifecycle(
        state,
        frame({ ...started, executionId: String(i) }),
        { source: 'live' },
      );
    expect(state.entries.size).toBe(256);
    expect([...state.entries.values()][0]?.event.executionId).toBe('44');
  });
});
