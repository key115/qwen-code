/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import {
  createHookLifecycleState,
  parseHookLifecycle,
  reduceHookLifecycle,
  summarizeHookExecutions,
  type HookLifecycleEvent,
} from './hook-lifecycle-contract.js';

// 【補足】このファイルの役割: hook-lifecycle-contract.ts（フック＝ユーザー定義の command/http などの実行について、
// 開始/ディスパッチ/終了を表すイベントの「データ形式（契約）」と、検証・集約ロジック）の単体テスト。
// - parseHookLifecycle(): ディスク上や通信経由で受け取った未検証の値を検証し、安全なフィールドだけを取り出す。
// - reduceHookLifecycle(): イベントを状態（executionId ごとのエントリ Map）に畳み込む純粋関数（reducer）。
//   source は 'live'（今まさに届いたイベント）か 'replay'（保存済みの履歴の再生）か。
// - summarizeHookExecutions(): 実行回数・結果ごとの件数・合計時間を集計する。
// 利用側: packages/cli/src/acp-integration/session/Session.ts、packages/sdk-typescript/src/daemon/ui/hook-lifecycle.ts、
// packages/web-shell/client の HookStatistics.tsx など（UI のフック統計表示）。

// 【補足】同じ実行（executionId 'exec'）の開始イベントと終了イベント。終了の結果は 'blocked'（フックが処理を止めた）。
const start: HookLifecycleEvent = {
  v: 1,
  kind: 'hook',
  executionId: 'exec',
  runtimeId: 'runtime',
  sessionId: 'session',
  promptId: 'turn',
  agentId: null,
  eventName: 'Stop',
  hookType: 'command',
  source: 'project',
  name: 'safe',
  startedAt: 100,
  phase: 'started',
};
const end: HookLifecycleEvent = {
  ...start,
  phase: 'ended',
  endedAt: 120,
  durationMs: 20,
  outcome: 'blocked',
};

describe('hook lifecycle contract', () => {
  // 【補足】command・error・url・stdout のような機密を含みうる余分なフィールドは捨て、契約上のフィールドだけを返す。
  // 一方、サブエージェントの agentId・空の promptId・未知のバージョン・開始より前の終了時刻・負の所要時間・
  // 未知の source/outcome を含むイベントは丸ごと不正（undefined）とする。
  it('projects only safe fields and rejects invalid identities and terminal values', () => {
    expect(
      parseHookLifecycle({
        ...end,
        command: 'SECRET',
        error: 'SECRET',
        url: 'SECRET',
        stdout: 'SECRET',
      }),
    ).toEqual(end);
    for (const extra of [
      { agentId: 'child' },
      { promptId: '' },
      { v: 2 },
      { endedAt: 99 },
      { durationMs: -1 },
      { source: 'admin' },
      { outcome: 'invented' },
    ]) {
      expect(parseHookLifecycle({ ...end, ...extra })).toBeUndefined();
    }
  });
  // 【補足】履歴再生では順序が入れ替わったり重複したりしうる。終了イベントを受け取った後に開始イベントが来ても
  // 「実行中」へ巻き戻さず、同じ実行を二重に数えないことを確認する。
  it('reconstructs end-only events and never rolls them back or double counts replay', () => {
    let state = createHookLifecycleState();
    for (const event of [end, start, end, start])
      state = reduceHookLifecycle(state, event, { source: 'replay' });
    expect([...state.entries.values()]).toEqual([
      { event: end, status: 'blocked', conflicted: false },
    ]);
    expect(summarizeHookExecutions(state.entries.values())).toMatchObject({
      totalExecutions: 1,
      durationMs: 20,
      counts: { blocked: 1, success: 0 },
      durationComplete: true,
    });
  });
  // 【補足】reducer は不変（immutable）: 新しい状態を返し、渡した古い状態は変更しない（React の状態管理と同じ考え方）。
  // 変化が無いイベントなら同じオブジェクトをそのまま返す（toBe = 参照が同一）ので、UI 側で無駄な再描画を避けられる。
  it('preserves prior SDK state and returns it unchanged for duplicate events', () => {
    const initial = createHookLifecycleState();
    const running = reduceHookLifecycle(initial, start, { source: 'live' });
    const completed = reduceHookLifecycle(running, end, { source: 'live' });
    expect(initial.entries.size).toBe(0);
    expect([...running.entries.values()]).toEqual([
      { event: start, status: 'running', conflicted: false },
    ]);
    expect([...completed.entries.values()]).toEqual([
      { event: end, status: 'blocked', conflicted: false },
    ]);
    expect(reduceHookLifecycle(completed, end, { source: 'replay' })).toBe(
      completed,
    );
    expect(reduceHookLifecycle(completed, start, { source: 'replay' })).toBe(
      completed,
    );
  });
  // 【補足】再生由来の開始だけでは本当にまだ実行中か分からないので 'unknown'。ライブの開始を受けて初めて 'running'。
  // 'dispatched'（非同期に投げて結果を待たないフック）は終了時間が無いので、合計時間は不完全（durationComplete: false）。
  it('distinguishes replay-only starts, live starts and dispatch duration', () => {
    let state = reduceHookLifecycle(createHookLifecycleState(), start, {
      source: 'replay',
    });
    expect([...state.entries.values()][0]?.status).toBe('unknown');
    state = reduceHookLifecycle(state, start, { source: 'live' });
    state = reduceHookLifecycle(state, start, { source: 'replay' });
    expect([...state.entries.values()][0]?.status).toBe('running');
    state = reduceHookLifecycle(
      state,
      {
        ...start,
        phase: 'dispatched',
        dispatchedAt: 105,
        dispatchDurationMs: 5,
      },
      { source: 'live' },
    );
    expect(summarizeHookExecutions(state.entries.values())).toMatchObject({
      durationMs: 0,
      durationComplete: false,
      counts: { dispatched: 1, success: 0 },
    });
  });
  // 【補足】イベントの配列を一度に渡しても、1 件ずつ順に適用した場合と同じ結果になること。
  // 空配列や変化の無いバッチでは同じ状態オブジェクトを返す。
  it('reduces a batch in order without changing previous states', () => {
    const initial = reduceHookLifecycle(createHookLifecycleState(), start, {
      source: 'live',
    });
    const events = [
      end,
      start,
      { ...end, executionId: 'other' },
      { ...end, executionId: 'other', runtimeId: 'conflict' },
    ];
    const expected = events.reduce(
      (state, event) => reduceHookLifecycle(state, event, { source: 'replay' }),
      initial,
    );
    const result = reduceHookLifecycle(initial, events, { source: 'replay' });
    expect(result).toEqual(expected);
    expect([...initial.entries.values()]).toEqual([
      { event: start, status: 'running', conflicted: false },
    ]);
    expect(reduceHookLifecycle(result, [], { source: 'replay' })).toBe(result);
    expect(
      reduceHookLifecycle(result, [end, start], { source: 'replay' }),
    ).toBe(result);
  });
  // 【補足】同じセッション・同じ executionId なのに promptId が食い違うイベントは「矛盾（conflicted）」として印を付ける。
  // sessionId が違えば別の実行として別エントリにする。矛盾がある場合は集計結果を不完全扱いにする。
  it('keeps conflicting owners separate from another session and marks incomplete data', () => {
    let state = reduceHookLifecycle(createHookLifecycleState(), end, {
      source: 'live',
    });
    state = reduceHookLifecycle(
      state,
      { ...end, promptId: 'other' },
      { source: 'replay' },
    );
    state = reduceHookLifecycle(
      state,
      { ...end, sessionId: 'other' },
      { source: 'replay' },
    );
    expect(state.entries.size).toBe(2);
    expect([...state.entries.values()][0]).toMatchObject({
      event: { promptId: 'turn' },
      conflicted: true,
    });
    expect(summarizeHookExecutions(state.entries.values())).toMatchObject({
      totalExecutions: 2,
      durationComplete: false,
      durationMs: 20,
    });
  });
  // 【補足】件数の上限で古い実行を捨てたりしないこと。並行実行で時間が重なっても、合計は各実行の所要時間の単純な和
  // （20ms × 1001 = 20020ms）になる。
  it('retains more than 1000 executions and sums overlapping durations', () => {
    let state = createHookLifecycleState();
    for (let i = 0; i < 1001; i++)
      state = reduceHookLifecycle(
        state,
        { ...end, executionId: String(i) },
        { source: 'replay' },
      );
    expect(summarizeHookExecutions(state.entries.values())).toMatchObject({
      totalExecutions: 1001,
      durationMs: 20020,
    });
  });
});
