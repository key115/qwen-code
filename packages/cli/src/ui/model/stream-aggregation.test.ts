/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Stream aggregation window: the renderer-shared coalescing semantics.
 * Consecutive same-group events merge into one group per window;
 * never-same-group events (images) ride as single-event groups; consumers
 * drive boundaries via flushNow and failed attempts via discard.
 *
 * 日本語
 * ストリーム集約ウィンドウ（stream aggregation window）: 各レンダラー（Ink 版・OpenTUI 版）
 * で共有する「イベントをまとめて流す」仕組みの振る舞いを検証する。
 * 同じグループに属する連続イベントは 1 ウィンドウにつき 1 つのグループへ合体（merge）する。
 * 決して同じグループにならないイベント（画像）は単独イベントのグループとしてそのまま流れる。
 * 区切り（ターン終了など）は利用側が flushNow で、失敗した試行の破棄は discard で制御する。
 *
 * 【補足】このファイルの役割: ./stream-aggregation.ts の createStreamAggregator() の単体テスト。
 * LLM のストリーミング応答はトークン単位の細かいイベントで大量に届くため、毎回 UI を
 * 再描画すると重くなる。そこで一定時間（既定 60ms）のウィンドウ内に届いた同種イベントを
 * 1 つに結合してから onFlush で UI に渡す。ここではその合体・順序保持・タイマー・
 * 即時フラッシュ・破棄の各規則を、偽タイマー（vi.useFakeTimers）で時間を手動で進めて確かめる。
 * 利用例: packages/cli/src/ui/opentui/text-batcher.ts が同じウィンドウ幅を使う。
 */

import { describe, expect, it, vi } from 'vitest';
import {
  STREAM_UPDATE_WINDOW_MS,
  createStreamAggregator,
} from './stream-aggregation.js';

// 【補足】テスト用イベント型。kind が同じならば同じグループ（合体対象）とみなす。
// TypeScript のユニオン型（|）で「3 種のどれか」を表す（Java の sealed interface に近い）。
type TestEvent =
  | { kind: 'text'; value: string }
  | { kind: 'thought'; value: string }
  | { kind: 'image'; value: string };

// 【補足】テストハーネス: アグリゲーターを包み、フラッシュされたイベント一覧と
// mergeGroup の呼び出し回数を観測できるようにする。
interface Harness {
  flushed: TestEvent[];
  mergeCalls: number;
  push: (event: TestEvent) => void;
  flushNow: () => void;
  discard: () => void;
}

function createHarness(options?: { windowMs?: number }): Harness {
  const flushed: TestEvent[] = [];
  let mergeCalls = 0;
  const aggregator = createStreamAggregator<TestEvent>({
    // 【補足】windowMs が指定されたときだけオプションに含める（未指定時の既定値動作を試すため）。
    ...(options?.windowMs !== undefined ? { windowMs: options.windowMs } : {}),
    sameGroup: (a, b) => a.kind === b.kind,
    mergeGroup: (group) => {
      mergeCalls++;
      return {
        kind: group[0].kind,
        value: group.map((event) => event.value).join(''),
      } as TestEvent;
    },
    onFlush: (event) => flushed.push(event),
  });
  return {
    flushed,
    // 【補足】getter にすることで、参照するたびに最新の mergeCalls（クロージャ内の変数）を返す。
    get mergeCalls() {
      return mergeCalls;
    },
    push: (event) => aggregator.push(event),
    flushNow: () => aggregator.flushNow(),
    discard: () => aggregator.discard(),
  };
}

describe('createStreamAggregator', () => {
  // 【補足】共有ウィンドウ幅が 60ms であること（他レンダラーとの約束値）を固定する。
  it('exposes the shared 60ms window', () => {
    expect(STREAM_UPDATE_WINDOW_MS).toBe(60);
  });

  // 【補足】windowMs 省略時は 60ms 経過で初めてフラッシュされる（59ms では出ない）ことを検証。
  it('flushes at the default window when windowMs is omitted', () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      h.push({ kind: 'text', value: 'a' });
      expect(h.flushed).toEqual([]);
      vi.advanceTimersByTime(STREAM_UPDATE_WINDOW_MS - 1);
      expect(h.flushed).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(h.flushed).toEqual([{ kind: 'text', value: 'a' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】1 ウィンドウ内の同種イベント a,b,c が "abc" の 1 件に合体し、merge が 1 回だけ呼ばれることを検証。
  it('coalesces consecutive same-group events inside one window', () => {
    vi.useFakeTimers();
    try {
      const h = createHarness({ windowMs: 20 });
      h.push({ kind: 'text', value: 'a' });
      h.push({ kind: 'text', value: 'b' });
      h.push({ kind: 'text', value: 'c' });
      expect(h.flushed).toEqual([]);
      vi.advanceTimersByTime(20);
      expect(h.flushed).toEqual([{ kind: 'text', value: 'abc' }]);
      expect(h.mergeCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】1 件だけのグループは mergeGroup を呼ばずそのまま流す（無駄な結合処理をしない）ことを検証。
  it('flushes a single-event group untouched without merging', () => {
    vi.useFakeTimers();
    try {
      const h = createHarness({ windowMs: 20 });
      h.push({ kind: 'text', value: 'a' });
      vi.advanceTimersByTime(20);
      expect(h.flushed).toEqual([{ kind: 'text', value: 'a' }]);
      expect(h.mergeCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】種類が変わるところでグループを分け、到着順を保つことを検証（thought→text）。
  it('splits groups at kind changes and preserves order', () => {
    vi.useFakeTimers();
    try {
      const h = createHarness({ windowMs: 20 });
      h.push({ kind: 'thought', value: 't1' });
      h.push({ kind: 'thought', value: 't2' });
      h.push({ kind: 'text', value: 'a' });
      h.push({ kind: 'text', value: 'b' });
      vi.advanceTimersByTime(20);
      expect(h.flushed).toEqual([
        { kind: 'thought', value: 't1t2' },
        { kind: 'text', value: 'ab' },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】画像は前後の text とも、画像同士とも合体しないことを検証。
  it('rides never-same-group events (images) as single-event groups', () => {
    vi.useFakeTimers();
    try {
      // Images ride the window as their own group instead of merging with
      // adjacent text or with each other.
      // 日本語
      // 画像は隣のテキストとも画像同士とも合体せず、独立したグループとしてウィンドウに乗る。
      const h = createHarness({ windowMs: 20 });
      h.push({ kind: 'text', value: 'before' });
      h.push({ kind: 'image', value: 'img' });
      h.push({ kind: 'text', value: 'after' });
      expect(h.flushed).toEqual([]);
      vi.advanceTimersByTime(20);
      expect(h.flushed).toEqual([
        { kind: 'text', value: 'before' },
        { kind: 'image', value: 'img' },
        { kind: 'text', value: 'after' },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ウィンドウはイベントごとにリセットされるのではなく、最初にバッファされた
  // イベントの時点から計測されることを検証（延々と遅延し続けないため）。
  it('starts the window at the first buffered event, not per event', () => {
    vi.useFakeTimers();
    try {
      const h = createHarness({ windowMs: 30 });
      h.push({ kind: 'text', value: 'a' });
      vi.advanceTimersByTime(20);
      h.push({ kind: 'text', value: 'b' });
      // 20ms after the second push = 40ms after the first: past the window.
      // 日本語: 2 回目の push から 20ms 後＝最初の push から 40ms 後なので、ウィンドウ（30ms）を過ぎている。
      vi.advanceTimersByTime(20);
      expect(h.flushed).toEqual([{ kind: 'text', value: 'ab' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】flushNow は同期的にバッファを吐き出し、予約済みタイマーを取り消す
  // （後からタイマーで二重にフラッシュされない）ことを検証。
  it('flushNow drains synchronously and cancels the timer', () => {
    vi.useFakeTimers();
    try {
      const h = createHarness({ windowMs: 20 });
      h.push({ kind: 'text', value: 'a' });
      h.flushNow();
      expect(h.flushed).toEqual([{ kind: 'text', value: 'a' }]);
      vi.advanceTimersByTime(50);
      expect(h.flushed).toHaveLength(1);

      // Idempotent on an empty buffer.
      // 日本語: 空のバッファに対しては何度呼んでも結果が変わらない（冪等 idempotent）。
      h.flushNow();
      expect(h.flushed).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】フラッシュ後に来たイベントに対して、ウィンドウ（タイマー）が再設定されることを検証。
  it('re-arms the window for events pushed after a flush', () => {
    vi.useFakeTimers();
    try {
      const h = createHarness({ windowMs: 20 });
      h.push({ kind: 'text', value: 'a' });
      h.flushNow();
      h.push({ kind: 'text', value: 'b' });
      vi.advanceTimersByTime(20);
      expect(h.flushed).toEqual([
        { kind: 'text', value: 'a' },
        { kind: 'text', value: 'b' },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】discard は保留中のイベントをフラッシュせずに捨てることを検証。
  // 失敗したリトライ試行の途中出力を画面に出さないために使う。
  it('discard drops pending events without flushing', () => {
    vi.useFakeTimers();
    try {
      const h = createHarness({ windowMs: 20 });
      h.push({ kind: 'text', value: 'a' });
      h.discard();
      vi.advanceTimersByTime(50);
      expect(h.flushed).toEqual([]);
      // The buffer is gone: later pushes start fresh.
      // 日本語: バッファは破棄済みなので、以降の push はまっさらな状態から始まる。
      h.push({ kind: 'text', value: 'b' });
      vi.advanceTimersByTime(20);
      expect(h.flushed).toEqual([{ kind: 'text', value: 'b' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】hasPending は保留中イベントの有無を返し、述語（predicate）を渡せば
  // 条件に合うイベントだけを対象に判定することを検証（例: 思考 thought が残っているか）。
  it('hasPending reports buffered events by predicate', () => {
    const aggregator = createStreamAggregator<TestEvent>({
      windowMs: 20,
      sameGroup: (a, b) => a.kind === b.kind,
      mergeGroup: (group) =>
        ({
          kind: group[0].kind,
          value: group.map((e) => e.value).join(''),
        }) as TestEvent,
      onFlush: () => {},
    });
    expect(aggregator.hasPending()).toBe(false);
    expect(aggregator.hasPending((e) => e.kind === 'thought')).toBe(false);
    aggregator.push({ kind: 'text', value: 'a' });
    expect(aggregator.hasPending()).toBe(true);
    expect(aggregator.hasPending((e) => e.kind === 'thought')).toBe(false);
    aggregator.push({ kind: 'thought', value: 'why' });
    expect(aggregator.hasPending((e) => e.kind === 'thought')).toBe(true);
    aggregator.flushNow();
    expect(aggregator.hasPending()).toBe(false);
  });
});
