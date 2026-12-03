/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: src/daemon/ui/hook-lifecycle.ts のテスト。
// daemon はセッション更新フレームの _meta.hookLifecycle に「フック（Stop など特定イベント時に走る利用者定義コマンド等）
// 1 回分の実行の開始/終了」を載せて送る。このモジュールはそれを
// - extractHookLifecycle(): 許可リスト（allowlist）にあるフィールドだけを厳密に取り出す
// - reduceHookLifecycle(): 実行 ID ごとの状態（running / success / error / unknown）に畳み込む（単発・配列どちらも可）
// - summarizeHookExecutions(): 件数・結果別カウント・合計所要時間などに集計する
// という 3 段で扱う。execution-lifecycle.ts（LLM リクエスト版）と同じ設計で、web-shell のフック表示などから使われる。
// 【補足】start はフック開始イベントの正常な見本（agentId: null はルートエージェント上での実行を意味する）。
// frame() は本文が空で _meta.hookLifecycle だけを持つフレームを作る。
import { describe, expect, it } from 'vitest';
import {
  createHookLifecycleState,
  extractHookLifecycle,
  reduceHookLifecycle,
  summarizeHookExecutions,
} from '../src/daemon/ui/hook-lifecycle.js';
import { normalizeDaemonEvent } from '../src/daemon/ui/normalizer.js';

const start = {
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
const frame = (event: unknown) => ({
  sessionUpdate: 'agent_message_chunk',
  content: { type: 'text', text: '' },
  _meta: { hookLifecycle: event },
});
describe('SDK hook lifecycle', () => {
  // 【補足】許可外のフィールド（secret）は捨てて取り出されること、そしてライフサイクル情報だけのフレームは
  // チャット表示用の UI イベントを生まない（空配列）ことを確認する。
  it('parses allowlisted fields without generating chat rows', () => {
    expect(
      extractHookLifecycle(frame({ ...start, secret: 'discard' })),
    ).toEqual(start);
    expect(
      normalizeDaemonEvent({
        type: 'session_update',
        data: { update: frame(start) },
      }),
    ).toEqual([]);
  });
  // 【補足】ライブ（live）とセッション復元時の再生（replay）で同じ reducer が使われ、
  // 開始（live）→ 終了（replay、error）→ 開始の再送（replay）と届いても、終了状態が開始で上書きされず
  // 1 件・error・所要時間 20ms と集計されることを確認する。
  it('uses the same reducer for live and restored events', () => {
    let state = reduceHookLifecycle(createHookLifecycleState(), frame(start), {
      source: 'live',
    });
    state = reduceHookLifecycle(
      state,
      frame({
        ...start,
        phase: 'ended',
        endedAt: 120,
        durationMs: 20,
        outcome: 'error',
      }),
      { source: 'replay' },
    );
    state = reduceHookLifecycle(state, frame(start), { source: 'replay' });
    expect(summarizeHookExecutions(state.entries.values())).toMatchObject({
      totalExecutions: 1,
      counts: { error: 1 },
      durationMs: 20,
    });
  });
  // 【補足】不正な更新（undefined、空オブジェクト、空の promptId、負の所要時間）は無視され、状態オブジェクトがそのまま返る（toBe で同一性を確認）。
  // また、契約外のフィールド（command や stdout）は保存されないことを確認する。フックのコマンド文字列や出力には
  // 秘密情報が含まれうるため、UI 層の状態に持ち込まないための安全策。
  it('ignores malformed updates and strips fields outside the lifecycle contract', () => {
    const initial = createHookLifecycleState();
    for (const update of [
      undefined,
      {},
      frame({ ...start, promptId: '' }),
      frame({ ...start, phase: 'ended', durationMs: -1 }),
    ]) {
      expect(reduceHookLifecycle(initial, update, { source: 'live' })).toBe(
        initial,
      );
    }
    const state = reduceHookLifecycle(
      initial,
      frame({ ...start, command: 'SECRET', stdout: 'SECRET' }),
      { source: 'live' },
    );
    expect([...state.entries.values()]).toEqual([
      { event: start, status: 'running', conflicted: false },
    ]);
  });
  // 【補足】配列でまとめて渡した場合（バッチ再生）の結果が、1 件ずつ順に畳み込んだ結果と一致することを確認する
  // （Array.prototype.reduce は Java の Stream.reduce に相当）。加えて:
  // - 元の状態（initial）は書き換えられない（イミュータブル）
  // - 'SECRET' を含むフィールドはどこにも残らない
  // - 集計: exec は success、other は再生で開始だけ見えたので unknown、所要時間は全件そろっていない（durationComplete: false）
  // - 同じバッチを再適用しても変化なし（同一オブジェクト）、無効な更新だけのバッチも変化なし
  it('replays batches through the public reducer without mutating prior state', () => {
    const initial = reduceHookLifecycle(
      createHookLifecycleState(),
      frame(start),
      {
        source: 'live',
      },
    );
    const updates = [
      {},
      frame({ ...start, promptId: '' }),
      frame({
        ...start,
        phase: 'ended',
        endedAt: 120,
        durationMs: 20,
        outcome: 'success',
        command: 'SECRET',
      }),
      frame(start),
      frame({ ...start, executionId: 'other' }),
    ];
    const batched = reduceHookLifecycle(initial, updates, { source: 'replay' });
    expect(batched).toEqual(
      updates.reduce(
        (state, update) =>
          reduceHookLifecycle(state, update, { source: 'replay' }),
        initial,
      ),
    );
    expect([...initial.entries.values()][0]?.status).toBe('running');
    expect(JSON.stringify([...batched.entries.values()])).not.toContain(
      'SECRET',
    );
    expect(summarizeHookExecutions(batched.entries.values())).toMatchObject({
      totalExecutions: 2,
      counts: { success: 1, unknown: 1 },
      durationComplete: false,
    });
    expect(reduceHookLifecycle(batched, updates, { source: 'replay' })).toBe(
      batched,
    );
    expect(
      reduceHookLifecycle(initial, [{}, undefined], { source: 'live' }),
    ).toBe(initial);
  });
});
