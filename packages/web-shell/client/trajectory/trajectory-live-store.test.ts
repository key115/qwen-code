/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { createTrajectoryLiveStore } from './trajectory-live-store';
import type { HookLifecycleEvent } from '@qwen-code/sdk/daemon';

// 【補足】このファイルの役割: trajectory/trajectory-live-store.ts の createTrajectoryLiveStore() を検証する。
// ライブストアは、デーモンのイベントストリーム（SSE 等）を受け取って、実行中のリクエスト・ツール・フック（hook）の
// ライフサイクル状態をリアルタイムに保持する外部ストア（React の useSyncExternalStore で購読される想定）。
// client/daemon/session/DaemonSessionProvider.tsx が生成し、接続の開始・再接続・イベント受信を伝える。
// 主な API:
//   - begin(owner, input): 新しい購読の開始。過去イベント（リプレイ）と既読位置（lastEventId）、エポック（epoch）を渡す
//   - ingest(owner, event, epoch?): イベントを 1 件取り込む
//   - reconnect(owner, liveOnly?): 再接続。liveOnly = true は「カーソル無し（最新から）」の購読
//   - invalidate(owner, reason): 接続が途切れた等で状態を信用できなくする
//   - getSnapshot / subscribe / clear
// 状態（status）: 'catching-up'（リプレイ追いつき中）→ replay_complete で 'live'。途切れたら 'stale'、使えなければ 'unavailable'。
// 【補足】用語:
//   - owner: 現在の購読の持ち主を表すオブジェクト。古い購読（別 owner）からの遅れて届いたイベントや操作は無視する
//   - epoch: デーモン側のイベント ID 系列の世代。デーモン再起動等で変わると ID が再利用されるので、変わったら状態を破棄する
//   - gap（欠落）: リングバッファから古いイベントが追い出された（ring_evicted）等で、途中のイベントを取りこぼしたこと
// 中心となる方針は「実行中（running）と表示してよいのは、途切れなく live で開始を見届けたものだけ」。
// リプレイ由来や接続断をまたいだ開始イベントは 'unknown' とし、終了イベント（確かな証拠）が来たらその結果を採用する。

// 【補足】hookBase / hookEvent: フック（ユーザー定義の、特定イベント時に実行されるコマンド等）のライフサイクルイベントを作る。
// promptId 引数は「受付時のプロンプト ID（admission）」で、イベント本体の promptId（'history'）とは別名になりうる。
const hookBase = {
  v: 1 as const,
  kind: 'hook' as const,
  executionId: 'hook',
  runtimeId: 'runtime',
  sessionId: 'session',
  promptId: 'history',
  agentId: null,
  eventName: 'UserPromptSubmit',
  hookType: 'command' as const,
  source: 'user' as const,
  name: 'Safe hook',
  startedAt: 10,
};
function hookEvent(
  hook: HookLifecycleEvent,
  id: number,
  promptId = 'admission',
): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    id,
    promptId,
    data: {
      sessionId: 'session',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: { hookLifecycle: hook },
      },
    },
  };
}

// 【補足】フックの開始時に、受付時のプロンプト ID（admission）→ 履歴上の正規の ID（history）の対応を記録する。
// 終了イベントが別ターンの受付 ID（another-turn）付きで遅れて届いても、正規 ID で同じフックに対応付け（重複なしで 1 件）、
// 遅れてきた別名は対応表に追加しないことを確認する。
it('pairs hooks under canonical history identities and ignores late terminal admission aliases', () => {
  const { store, owner } = setup();
  store.ingest(owner, complete, 'a');
  store.ingest(owner, hookEvent({ ...hookBase, phase: 'started' }, 1), 'a');
  expect(store.getSnapshot().hookPromptIds.get('admission')).toBe('history');
  expect([...store.getSnapshot().hooks.entries.values()][0]?.status).toBe(
    'running',
  );
  const end = hookEvent(
    {
      ...hookBase,
      phase: 'ended',
      endedAt: 20,
      durationMs: 10,
      outcome: 'success',
    },
    2,
    'another-turn',
  );
  store.ingest(owner, end, 'a');
  store.ingest(owner, end, 'a');
  expect(store.getSnapshot().hooks.entries.size).toBe(1);
  expect([...store.getSnapshot().hooks.entries.values()][0]?.status).toBe(
    'success',
  );
  expect(store.getSnapshot().hookPromptIds.has('another-turn')).toBe(false);
});

// 【補足】リプレイで復元したフックの開始は 'unknown'。その後 'dispatched'（非同期に送出済み）イベントが来たらその意味を保持する。
// 別セッションの購読が始まったら（begin）フック状態と対応表を消し、古い owner から届いたイベントは無視する。
it('restores unknown hook starts, retains dispatched meaning, and clears another session', () => {
  const start = hookEvent({ ...hookBase, phase: 'started' }, 1);
  const { store, owner } = setup([start]);
  expect([...store.getSnapshot().hooks.entries.values()][0]?.status).toBe(
    'unknown',
  );
  store.ingest(owner, complete, 'a');
  store.ingest(
    owner,
    hookEvent(
      {
        ...hookBase,
        phase: 'dispatched',
        dispatchedAt: 20,
        dispatchDurationMs: 10,
      },
      2,
    ),
    'a',
  );
  expect([...store.getSnapshot().hooks.entries.values()][0]?.status).toBe(
    'dispatched',
  );
  store.begin({}, { ...input, sessionId: 'other', events: [] });
  store.ingest(owner, start, 'a');
  expect(store.getSnapshot().hooks.entries.size).toBe(0);
  expect(store.getSnapshot().hookPromptIds.size).toBe(0);
});

// 【補足】接続が切れたら実行中のフックは 'unknown' になる。また 1001 件のフックを 2 回ずつ含むリプレイでも
// 重複して数えず 1001 件になる（このストアはリクエスト/ツールに課す 256 件の上限をフックには課していない）ことを確認する。
it('marks disconnected hooks unknown and replays over 1000 executions without duplicate counts', () => {
  const { store, owner } = setup();
  store.ingest(owner, complete, 'a');
  store.ingest(owner, hookEvent({ ...hookBase, phase: 'started' }, 1), 'a');
  store.invalidate(owner, 'stream_closed');
  expect([...store.getSnapshot().hooks.entries.values()][0]?.status).toBe(
    'unknown',
  );
  const events = Array.from({ length: 1001 }, (_, index) =>
    hookEvent(
      {
        ...hookBase,
        executionId: String(index),
        phase: 'ended',
        endedAt: 20,
        durationMs: 10,
        outcome: 'success',
      },
      index,
    ),
  );
  store.begin({}, { ...input, events: [...events, ...events] });
  expect(store.getSnapshot().hooks.entries.size).toBe(1001);
});

// 【補足】lifecycle(): リクエストまたはツールの開始/終了ライフサイクルイベントを、session_update の _meta に載せて作る。
// id はデーモンのイベント ID（既読位置の比較に使われる）。complete はリプレイ完了を示すイベント、
// input は begin() に渡す既定の入力、setup() はストアを作って begin 済みの状態を返すヘルパー。
function lifecycle(
  kind: 'request' | 'tool',
  executionId: string,
  phase: 'started' | 'ended',
  id?: number,
): DaemonEvent {
  const shared = {
    v: 1,
    kind,
    executionId,
    sessionId: 'session',
    startedAt: 10,
    phase,
  };
  const value =
    kind === 'request'
      ? {
          ...shared,
          promptId: 'prompt',
          model: 'model',
          ...(phase === 'ended'
            ? { endedAt: 20, durationMs: 10, outcome: 'success' }
            : {}),
        }
      : {
          ...shared,
          callId: 'call',
          toolName: 'shell',
          executionStatus: phase === 'started' ? 'running' : 'success',
          ...(phase === 'ended'
            ? { endedAt: 20, executionDurationMs: 10, outcome: 'cancelled' }
            : {}),
        };
  return {
    v: 1,
    type: 'session_update',
    id,
    data: {
      sessionUpdate:
        kind === 'tool' ? 'tool_call_update' : 'agent_message_chunk',
      _meta: {
        [kind === 'tool' ? 'toolLifecycle' : 'executionLifecycle']: value,
      },
    },
  };
}
const complete: DaemonEvent = { v: 1, type: 'replay_complete', data: {} };
const input = {
  sessionId: 'session',
  scope: 'workspace',
  epoch: 'a',
  incomplete: false,
  events: [],
};
function setup(events: DaemonEvent[] = []) {
  const store = createTrajectoryLiveStore();
  const owner = {};
  store.begin(owner, { ...input, events });
  return { store, owner };
}

describe('trajectory live store', () => {
  // 【補足】ストリーミング中の普通のテキストチャンク（トークンごとに大量に届く）では、スナップショットを作り直さず
  // 購読者にも通知しない（不要な再描画を防ぐ性能上の配慮）。重複した開始イベント（id 21）でも変化しない。
  // 意味のある変化（終了イベント）が来たときに初めて 1 回通知し、そのとき既読位置は最新の 22 になる。
  it('advances the delivery cursor without publishing plain text frames', () => {
    const { store, owner } = setup();
    store.ingest(owner, complete, 'a');
    store.ingest(owner, lifecycle('request', 'active', 'started', 1), 'a');
    const listener = vi.fn();
    store.subscribe(listener);
    const before = store.getSnapshot();
    for (let id = 2; id <= 21; id++) {
      store.ingest(
        owner,
        {
          v: 1,
          type: 'session_update',
          id,
          data: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'token' },
          },
        },
        'a',
      );
    }
    expect(listener).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toBe(before);
    store.ingest(owner, lifecycle('request', 'duplicate', 'started', 21), 'a');
    expect(store.getSnapshot()).toBe(before);
    store.ingest(owner, lifecycle('request', 'active', 'ended', 22), 'a');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().lastEventId).toBe(22);
  });

  // 【補足】既存の実行を更新するときに、保持中の全キーを走査（keys() 呼び出し）しないことを spy で確認する
  // （イベントごとに O(n) の処理が走ると、実行数が多いと遅くなるため）。
  it('does not scan retained keys when updating an existing execution', () => {
    const { store, owner } = setup();
    store.ingest(owner, complete);
    store.ingest(owner, lifecycle('request', 'request', 'started', 1));
    store.ingest(owner, lifecycle('tool', 'tool', 'started', 2));
    const requestKeys = vi.spyOn(store.getSnapshot().requests.entries, 'keys');
    const toolKeys = vi.spyOn(store.getSnapshot().tools.entries, 'keys');
    store.ingest(owner, lifecycle('request', 'request', 'ended', 3));
    expect(requestKeys).not.toHaveBeenCalled();
    expect(toolKeys).not.toHaveBeenCalled();
  });

  // 【補足】一時的な失敗（stream_closed）の後に恒久的な失敗（auth_failure: 認証失敗）が起きたら、再接続しても
  // 'stale' のままで、理由は恒久的な方を保持する。
  it('keeps a permanent failure after a transient failure', () => {
    const { store, owner } = setup();
    store.ingest(owner, complete);
    store.invalidate(owner, 'stream_closed');
    store.invalidate(owner, 'auth_failure');
    store.reconnect(owner);
    store.ingest(owner, complete);
    expect(store.getSnapshot()).toMatchObject({
      status: 'stale',
      reason: 'auth_failure',
    });
  });

  // 【補足】ストリーム内に stream_error イベントが届いたら 'stale' になり、実行中だったものは 'unknown' になる。
  it('invalidates when a stream_error event arrives', () => {
    const { store, owner } = setup();
    store.ingest(owner, complete);
    store.ingest(owner, lifecycle('request', 'active', 'started', 1));
    store.ingest(owner, { v: 1, type: 'stream_error', data: {} });
    expect(store.getSnapshot()).toMatchObject({
      status: 'stale',
      reason: 'stream_error',
    });
    expect([...store.getSnapshot().requests.entries.values()][0].status).toBe(
      'unknown',
    );
  });

  // 【補足】現在の owner 以外（古い購読など）からの reconnect は無視し、スナップショットも変えない。
  it('ignores reconnect from a foreign owner', () => {
    const { store, owner } = setup();
    store.ingest(owner, complete);
    const snapshot = store.getSnapshot();
    store.reconnect({});
    expect(store.getSnapshot()).toBe(snapshot);
  });

  // 【補足】接続断をまたいだ実行は、再接続後に同じ開始イベントがもう一度届いても 'unknown' のまま
  // （断絶中に終わっていた可能性があるため）。終了イベントという確かな証拠が来て初めて 'success' になる。
  it.each(['request', 'tool'] as const)(
    'keeps disconnected %s starts unknown until terminal evidence arrives',
    (kind) => {
      const { store, owner } = setup();
      store.ingest(owner, complete);
      store.ingest(owner, lifecycle(kind, 'active', 'started', 1));
      store.invalidate(owner, 'stream_closed');
      store.reconnect(owner);
      store.ingest(owner, complete);
      store.ingest(owner, lifecycle(kind, 'active', 'started', 2));
      const state = () =>
        kind === 'request'
          ? store.getSnapshot().requests
          : store.getSnapshot().tools;
      expect([...state().entries.values()][0].status).toBe('unknown');
      store.ingest(owner, lifecycle(kind, 'active', 'ended', 3));
      expect([...state().entries.values()][0].status).toBe('success');
    },
  );

  // 【補足】開始時にエポックが不明でも、最初のイベントからエポック（'b'）を学習する。ただし既読位置（カーソル）付きの
  // 購読ではまずリプレイが届くので 'catching-up' のままで、その開始イベントは 'unknown'。replay_complete で 'live' になる。
  it('learns the epoch without treating a cursor-bearing replay as live', () => {
    const store = createTrajectoryLiveStore();
    const owner = {};
    store.begin(owner, { ...input, epoch: undefined, lastEventId: 0 });
    store.ingest(owner, lifecycle('request', 'replayed', 'started', 1), 'b');
    expect(store.getSnapshot()).toMatchObject({
      status: 'catching-up',
      epoch: 'b',
    });
    expect([...store.getSnapshot().requests.entries.values()][0].status).toBe(
      'unknown',
    );
    store.ingest(owner, complete, 'b');
    expect(store.getSnapshot().status).toBe('live');
  });

  // 【補足】カーソル無し（liveOnly）の購読はリプレイが無いので、エポック付きの最初のイベントを受けた時点で 'live' になり、
  // その開始イベントは 'running' として扱える。
  it('enters live on a cursorless subscription only after learning its epoch', () => {
    const store = createTrajectoryLiveStore();
    const owner = {};
    store.begin(owner, { ...input, epoch: undefined });
    store.reconnect(owner, true);
    store.ingest(owner, lifecycle('request', 'live', 'started', 1), 'b');
    expect(store.getSnapshot()).toMatchObject({ status: 'live', epoch: 'b' });
    expect([...store.getSnapshot().requests.entries.values()][0].status).toBe(
      'running',
    );
  });

  // 【補足】カーソル無しの購読でも、エポックの無いイベントでは 'live' にしない。また欠落（ring_evicted）が起きた後は、
  // 再接続してリプレイ完了しても 'stale' のまま（欠落は自動では回復しない）。
  it('does not promote cursorless streams without an epoch or across a gap', () => {
    const store = createTrajectoryLiveStore();
    const owner = {};
    store.begin(owner, { ...input, epoch: undefined });
    store.reconnect(owner, true);
    store.ingest(owner, lifecycle('request', 'old', 'started', 1));
    expect(store.getSnapshot().status).not.toBe('live');
    expect([...store.getSnapshot().requests.entries.values()][0].status).toBe(
      'unknown',
    );
    store.invalidate(owner, 'ring_evicted');
    store.ingest(owner, lifecycle('request', 'new', 'started', 2), 'b');
    expect(store.getSnapshot()).toMatchObject({
      status: 'stale',
      reason: 'ring_evicted',
    });
    store.reconnect(owner, true);
    store.ingest(owner, complete, 'b');
    expect(store.getSnapshot().status).toBe('stale');
  });

  // 【補足】カーソル無しの購読で「すぐ live にしてよい」という扱いを、その後のカーソル付き再接続に持ち越さない。
  // カーソル付き再接続ではリプレイが届くので 'catching-up' に戻り、開始イベントはどちらも 'unknown'。
  it('does not carry cursorless promotion into a cursor-bearing reconnect', () => {
    const store = createTrajectoryLiveStore();
    const owner = {};
    store.begin(owner, { ...input, epoch: undefined });
    store.reconnect(owner, true);
    store.ingest(owner, lifecycle('request', 'old', 'started', 1));
    store.invalidate(owner, 'stream_closed');
    store.reconnect(owner, false);
    store.ingest(owner, lifecycle('request', 'replayed', 'started', 2), 'b');
    expect(store.getSnapshot().status).toBe('catching-up');
    expect(
      [...store.getSnapshot().requests.entries.values()].map(
        (entry) => entry.status,
      ),
    ).toEqual(['unknown', 'unknown']);
  });

  // 【補足】既知のエポック 'a' と異なる 'b' のイベントが来たら、カーソル無しの購読でもエポックのリセット（epoch_reset）
  // として 'stale' にする（デーモン再起動などでイベント系列が切り替わったため、以前の状態とつながらない）。
  it('invalidates an epoch reset even on a cursorless subscription', () => {
    const { store, owner } = setup();
    store.reconnect(owner, true);
    store.ingest(owner, lifecycle('request', 'new', 'started', 1), 'b');
    expect(store.getSnapshot()).toMatchObject({
      status: 'stale',
      reason: 'epoch_reset',
      epoch: 'b',
    });
  });

  // 【補足】session_update の data が `{ sessionId, update: {...} }` や `{ update: {...} }` という封筒（envelope）で
  // 包まれている場合も、中身を取り出してライフサイクル情報を読めることを確認する（リプレイ・ライブの両方）。
  it('unwraps daemon session_update envelopes', () => {
    const event = lifecycle('tool', 'wrapped', 'ended', 1);
    const { store, owner } = setup([
      { ...event, data: { sessionId: 'session', update: event.data } },
    ]);
    store.ingest(owner, complete);
    expect([...store.getSnapshot().tools.entries.values()][0].status).toBe(
      'success',
    );
    const live = lifecycle('request', 'wrapped-live', 'started', 2);
    store.ingest(owner, { ...live, data: { update: live.data } });
    expect([...store.getSnapshot().requests.entries.values()][0].status).toBe(
      'running',
    );
  });

  // 【補足】一時的な切断（stream_closed / stream_error）は、同じ owner が再接続してリプレイを完了すれば 'live' に戻り、
  // 理由も消える。その間に届いた終了イベントで状態も 'success' に確定する。
  it.each(['stream_closed', 'stream_error'])(
    'resumes a transient %s from the same owner',
    (reason) => {
      const { store, owner } = setup();
      store.ingest(owner, complete);
      store.ingest(owner, lifecycle('request', 'active', 'started', 1));
      store.invalidate(owner, reason);
      store.reconnect(owner);
      store.ingest(owner, lifecycle('request', 'active', 'ended', 2));
      store.ingest(owner, complete);
      expect(store.getSnapshot()).toMatchObject({
        status: 'live',
        reason: undefined,
      });
      expect([...store.getSnapshot().requests.entries.values()][0].status).toBe(
        'success',
      );
    },
  );

  // 【補足】欠落（ring_evicted）の後にストリームが閉じても、理由は欠落の方を保持し、再接続後も 'stale' のまま。
  it('preserves gap reasons when the stream subsequently closes', () => {
    const { store, owner } = setup();
    store.invalidate(owner, 'ring_evicted');
    store.invalidate(owner, 'stream_closed');
    store.reconnect(owner);
    store.ingest(owner, complete);
    expect(store.getSnapshot()).toMatchObject({
      status: 'stale',
      reason: 'ring_evicted',
    });
  });

  // 【補足】エポックを提供しない古いデーモン（legacy）では連続性を確認できないので、'live' と推測せず
  // 'unavailable'（epoch_unavailable）とし、開始イベントも 'unknown' にする。
  it('does not infer a trustworthy live state without an epoch', () => {
    const store = createTrajectoryLiveStore();
    const owner = {};
    store.begin(owner, { ...input, epoch: undefined });
    store.ingest(owner, complete);
    store.ingest(owner, lifecycle('request', 'legacy', 'started', 1));
    expect(store.getSnapshot()).toMatchObject({
      status: 'unavailable',
      reason: 'epoch_unavailable',
    });
    expect([...store.getSnapshot().requests.entries.values()][0].status).toBe(
      'unknown',
    );
  });

  // 【補足】セッションが閉じた・異常終了した場合は、実行中のものを 'unknown' にし、再接続しても 'stale' のまま。
  it.each(['session_closed', 'session_died'])(
    'invalidates active executions on %s',
    (type) => {
      const { store, owner } = setup();
      store.ingest(owner, complete);
      store.ingest(owner, lifecycle('tool', 'active', 'started', 1));
      store.ingest(owner, { v: 1, type, data: {} });
      store.reconnect(owner);
      store.ingest(owner, complete);
      expect(store.getSnapshot()).toMatchObject({
        status: 'stale',
        reason: type,
      });
      expect([...store.getSnapshot().tools.entries.values()][0].status).toBe(
        'unknown',
      );
    },
  );

  // 【補足】リプレイが空でも、replay_complete が来た時点で 'live' になる（業務イベントの到着を待たない）。
  it('completes an empty replay without waiting for business events', () => {
    const { store, owner } = setup();
    expect(store.getSnapshot().status).toBe('catching-up');
    store.ingest(owner, complete, 'a');
    expect(store.getSnapshot().status).toBe('live');
  });

  // 【補足】begin 時のリプレイ（old）と、replay_complete 前に届いた分（buffered）の開始は 'unknown'。
  // replay_complete 後に再送された old も 'unknown' のまま、完了後に新しく始まった new だけが 'running'。
  it.each(['request', 'tool'] as const)(
    'keeps replay %s starts unknown and only new live starts running',
    (kind) => {
      const { store, owner } = setup([lifecycle(kind, 'old', 'started', 1)]);
      store.ingest(owner, lifecycle(kind, 'buffered', 'started', 2));
      store.ingest(owner, complete);
      store.ingest(owner, lifecycle(kind, 'old', 'started', 3));
      store.ingest(owner, lifecycle(kind, 'new', 'started', 4));
      const state =
        kind === 'request'
          ? store.getSnapshot().requests
          : store.getSnapshot().tools;
      expect([...state.entries.values()].map((entry) => entry.status)).toEqual([
        'unknown',
        'unknown',
        'running',
      ]);
    },
  );

  // 【補足】一度終了（success）と分かった実行は、再接続後に古い開始イベントが重複して届いても 'success' のまま
  // （開始で上書きしない）。再接続をまたいだ active は 'unknown' になり、終了イベントで 'success' に確定する。
  it.each(['request', 'tool'] as const)(
    'preserves %s terminal evidence across duplicates and reconnect',
    (kind) => {
      const { store, owner } = setup([lifecycle(kind, 'done', 'ended')]);
      store.ingest(owner, complete);
      store.ingest(owner, lifecycle(kind, 'active', 'started', 1));
      store.reconnect(owner);
      store.ingest(owner, lifecycle(kind, 'done', 'started', 2));
      const state =
        kind === 'request'
          ? store.getSnapshot().requests
          : store.getSnapshot().tools;
      expect([...state.entries.values()].map((entry) => entry.status)).toEqual([
        'success',
        'unknown',
      ]);
      store.ingest(owner, lifecycle(kind, 'active', 'ended', 3));
      store.ingest(owner, complete);
      expect(
        [
          ...(kind === 'request'
            ? store.getSnapshot().requests
            : store.getSnapshot().tools
          ).entries.values(),
        ].map((entry) => entry.status),
      ).toEqual(['success', 'success']);
    },
  );

  // 【補足】begin で渡した既読位置（lastEventId = 40、ウォーターマーク）以下の ID のイベントは既に反映済みとして無視し、
  // 41 以降だけを取り込む。新しい owner に切り替わった後、古い owner から届いたイベント（foreign）も無視する。
  it('uses the supplied snapshot watermark and ignores duplicate deliveries', () => {
    const { store, owner } = setup();
    const nextOwner = {};
    store.begin(nextOwner, {
      ...input,
      lastEventId: 40,
      events: [lifecycle('request', 'one', 'started', 1)],
    });
    store.ingest(nextOwner, lifecycle('request', 'ignored', 'started', 40));
    store.ingest(nextOwner, lifecycle('request', 'one', 'ended', 41));
    store.ingest(owner, lifecycle('request', 'foreign', 'started', 100));
    expect(store.getSnapshot().requests.entries.size).toBe(1);
    expect([...store.getSnapshot().requests.entries.values()][0].status).toBe(
      'success',
    );
    expect(store.getSnapshot().lastEventId).toBe(41);
  });

  // 【補足】state_resync_required（再同期が必要）で欠落が起きたら、その後 replay_complete や reconnect が来ても
  // 'stale' のまま（粘着的: sticky）。新しい begin（新しい owner）で初めてリセットされ 'catching-up' から再開する。
  // その時点で古い owner からの replay_complete は無視されるので 'catching-up' のまま。
  it('keeps a gap sticky even after replay_complete and reconnect', () => {
    const { store, owner } = setup();
    store.ingest(owner, complete);
    store.ingest(owner, lifecycle('request', 'active', 'started', 2));
    store.ingest(owner, {
      v: 1,
      type: 'state_resync_required',
      data: { reason: 'ring_evicted' },
    });
    store.ingest(owner, complete);
    store.reconnect(owner);
    expect(store.getSnapshot()).toMatchObject({
      status: 'stale',
      reason: 'ring_evicted',
    });
    expect([...store.getSnapshot().requests.entries.values()][0].status).toBe(
      'unknown',
    );
    store.begin({}, input);
    store.ingest(owner, complete);
    expect(store.getSnapshot().status).toBe('catching-up');
  });

  // 【補足】エポックが変わると ID が 1 から再利用されるので、ID の大小比較（100 > 1 なので重複扱い）より先に
  // エポック変化を検出して状態をリセットする必要がある。新しいエポックで begin し直せば ID 1 も正しく取り込まれる。
  it('invalidates changed epochs before comparing reused IDs', () => {
    const { store, owner } = setup();
    store.ingest(owner, lifecycle('request', 'old', 'ended', 100), 'a');
    store.ingest(owner, lifecycle('request', 'new', 'started', 1), 'b');
    expect(store.getSnapshot()).toMatchObject({
      status: 'stale',
      reason: 'epoch_reset',
      epoch: 'b',
      lastEventId: undefined,
    });
    const replacement = {};
    store.begin(replacement, { ...input, epoch: 'b' });
    store.ingest(replacement, complete, 'b');
    store.ingest(replacement, lifecycle('request', 'new', 'started', 1), 'b');
    expect(store.getSnapshot().lastEventId).toBe(1);
    expect([...store.getSnapshot().requests.entries.values()][0].status).toBe(
      'running',
    );
  });

  // 【補足】リクエスト/ツールの状態は最大 256 件。257 件目で最も古い execution-0 が追い出され、truncated が立つ。
  // 一度立った truncated は、その後のイベントでも下がらない。
  it.each(['request', 'tool'] as const)(
    'bounds %s state and exposes eviction',
    (kind) => {
      const { store, owner } = setup();
      store.ingest(owner, complete);
      for (let index = 0; index < 256; index++)
        store.ingest(
          owner,
          lifecycle(kind, `execution-${index}`, 'started', index + 1),
        );
      expect(store.getSnapshot().truncated).toBe(false);
      store.ingest(owner, lifecycle(kind, 'execution-256', 'started', 257));
      const state =
        kind === 'request'
          ? store.getSnapshot().requests
          : store.getSnapshot().tools;
      expect(state.entries.size).toBe(256);
      expect(store.getSnapshot().truncated).toBe(true);
      expect([...state.entries.values()][0].event.executionId).toBe(
        'execution-1',
      );
      store.ingest(owner, lifecycle(kind, 'execution-256', 'ended', 258));
      expect(store.getSnapshot().truncated).toBe(true);
    },
  );

  // 【補足】「過去履歴が不完全（incomplete）」「履歴が切り詰められた（history_truncated → truncated）」は、
  // ライブの連続性とは別の情報なので、'live' のまま各フラグだけ立てる。古い owner からの invalidate は無視される。
  it('separates incomplete history from continuity', () => {
    const { store, owner } = setup();
    const replacement = {};
    store.begin(replacement, { ...input, incomplete: true });
    store.ingest(replacement, complete);
    expect(store.getSnapshot()).toMatchObject({
      status: 'live',
      incomplete: true,
      truncated: false,
    });
    store.ingest(replacement, { v: 1, type: 'history_truncated', data: {} });
    expect(store.getSnapshot()).toMatchObject({
      status: 'live',
      incomplete: true,
      truncated: true,
    });
    store.invalidate(owner, 'late');
    expect(store.getSnapshot().status).toBe('live');
  });

  // 【補足】同じ owner での 2 回目の begin は無視する（【推測】React の StrictMode などで初期化が重複しても状態が壊れないようにするため）。
  // 購読解除した listener には通知せず、clear() 後は古い owner のイベントを受け付けず 'unavailable' のまま。
  it('initializes each owner once and releases listeners and old ownership', () => {
    const { store, owner } = setup();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    const snapshot = store.getSnapshot();
    store.begin(owner, { ...input, incomplete: true });
    expect(store.getSnapshot()).toBe(snapshot);
    store.ingest(owner, complete);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    store.clear();
    store.ingest(owner, complete);
    expect(store.getSnapshot().status).toBe('unavailable');
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
