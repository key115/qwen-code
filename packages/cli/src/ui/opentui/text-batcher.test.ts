/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Text-event batching: consecutive `text` deltas coalesce into one event per
 * window; any other event (and stream end) flushes the pending text first,
 * so cross-kind ordering and turn-boundary semantics are unchanged.
 *
 * 日本語
 * テキストイベントのバッチ化: 連続する `text` 差分（delta）は 1 つの時間ウィンドウにつき 1 イベントへ
 * まとめられる。それ以外のイベント（およびストリーム終了）が来たら保留中のテキストを先に吐き出すので、
 * 種類をまたいだ順序とターン境界の意味は変わらない。
 */

// 【補足】このファイルの役割: text-batcher.ts の batchTextEvents()（非同期ジェネレーター）の単体テスト。
// 入力は async function* で作った疑似ストリーム、出力は collect() で配列に集めて比較する。
// 実時間の sleep を使ってウィンドウ（windowMs=20ms）の開閉を再現している（フェイクタイマーは使っていない）。

import { describe, expect, it } from 'vitest';
import type { OpenTuiStreamEvent } from './event-adapter.js';
import { batchTextEvents } from './text-batcher.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 【補足】batchTextEvents の出力を for await で最後まで読み、配列にして返すヘルパー。
async function collect(
  events: AsyncIterable<OpenTuiStreamEvent>,
  windowMs: number,
): Promise<OpenTuiStreamEvent[]> {
  const out: OpenTuiStreamEvent[] = [];
  for await (const ev of batchTextEvents(events, windowMs)) out.push(ev);
  return out;
}

// 【補足】イベント生成ヘルパー。text 以外の代表として segment-end と info を使う。
const text = (delta: string): OpenTuiStreamEvent => ({ type: 'text', delta });
const segmentEnd = (): OpenTuiStreamEvent => ({ type: 'segment-end' });
const info = (t: string): OpenTuiStreamEvent => ({ type: 'info', text: t });

describe('batchTextEvents', () => {
  // 【補足】同じウィンドウ内に届いた 'a','b','c' が 1 つの 'abc' に結合されること（基本動作）。
  it('coalesces consecutive text deltas inside one window', async () => {
    async function* src() {
      yield text('a');
      yield text('b');
      yield text('c');
    }
    const out = await collect(src(), 20);
    expect(out).toEqual([text('abc')]);
  });

  // 【補足】50ms 空くと 20ms のウィンドウが閉じて 'a' が先に出力され、'b' は別イベントになること。
  it('opens a new window after the previous one closes', async () => {
    async function* src() {
      yield text('a');
      await sleep(50);
      yield text('b');
    }
    const out = await collect(src(), 20);
    expect(out).toEqual([text('a'), text('b')]);
  });

  // 【補足】text 以外のイベントの前に保留中テキストが必ず出ること。これが崩れると
  // セグメント終了の後に前のテキストが表示されるなど、順序が壊れる。
  it('flushes pending text before a non-text event', async () => {
    async function* src() {
      yield text('a');
      yield text('b');
      yield segmentEnd();
      yield text('c');
    }
    const out = await collect(src(), 20);
    expect(out).toEqual([text('ab'), segmentEnd(), text('c')]);
  });

  // 【補足】ウィンドウ途中でストリームが終わっても、残りのテキストを取りこぼさないこと。
  it('flushes pending text when the stream ends inside the window', async () => {
    async function* src() {
      yield text('a');
    }
    const out = await collect(src(), 20);
    expect(out).toEqual([text('a')]);
  });

  // 【補足】上流が 200ms 止まっていても、20ms の締め切りでテキストが出ること（表示が止まって見えない）。
  // 最初のイベントを受け取った時刻を測り、150ms 未満であることで判定する。
  it('flushes text at the window deadline while the stream stalls', async () => {
    async function* src() {
      yield text('a');
      await sleep(200);
    }
    const started = Date.now();
    let firstEventAt: number | undefined;
    for await (const ev of batchTextEvents(src(), 20)) {
      if (firstEventAt === undefined) firstEventAt = Date.now();
      expect(ev).toEqual(text('a'));
    }
    // Flushed by the 20ms window deadline, not by the 200ms stream end.
    // 200ms 後のストリーム終了ではなく、20ms のウィンドウ締め切りによって吐き出されたことを確認する。
    expect(firstEventAt! - started).toBeLessThan(150);
  });

  // 【補足】保留テキストがないときは、text 以外のイベントをそのまま素通しすること。
  it('passes non-text events through when no text is pending', async () => {
    async function* src() {
      yield segmentEnd();
      yield info('notice');
    }
    const out = await collect(src(), 20);
    expect(out).toEqual([segmentEnd(), info('notice')]);
  });
});
