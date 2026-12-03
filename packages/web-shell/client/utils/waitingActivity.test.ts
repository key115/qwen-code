/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildWaitingActivity,
  buildWaitingTokenUsage,
  WAITING_ACTIVITY_CELLS,
} from './waitingActivity';

// 【補足】このファイルの役割: utils/waitingActivity.ts の単体テスト。
// エージェントの応答待ち中に表示されるカード（App.tsx から buildWaitingActivity(messages) が呼ばれる）には、
// GitHub の草（contribution graph）のような「日ごとのメッセージ数カレンダー」とトークン使用量が表示される。
// - buildWaitingActivity(): メッセージをローカル日付ごとに集計し、週×7 日の固定マス（既定 44 週）を返す。
//   各マスの messageId はその日の「最初のユーザーメッセージ」（なければ最初のメッセージ）で、
//   クリックでそのメッセージへジャンプするためのアンカーになる。
// - buildWaitingTokenUsage(): アシスタントメッセージの usage を合計し、なければ最新の使用量イベントを使う。

// Wednesday, November 4, 2026 (local time), so the current week has future days.
// 基準時刻は 2026 年 11 月 4 日（水）のローカル時刻。今週に「未来の日」が含まれるようにするため。
// 【補足】JavaScript の Date は月が 0 始まり（10 = 11 月）。at() は月日（と時刻）からタイムスタンプを作るヘルパー、
// startOfDay() はその日の 0 時 0 分のタイムスタンプ（マスの startAt と比較するため）を返すヘルパー。
const NOW = new Date(2026, 10, 4, 12, 0, 0).getTime();
const at = (month: number, day: number, hour = 10, year = 2026): number =>
  new Date(year, month, day, hour).getTime();
const startOfDay = (value: number): number => {
  const date = new Date(value);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
};

describe('waiting activity calendar', () => {
  // 【補足】メッセージがなくても常に 44 週分のマスを返すこと。週は月曜始まりなので、
  // 水曜が今日なら木〜日の 4 日が future（未来の空きマス）になる。各マスはローカル時刻の 0 時に始まり、
  // 隣のマスと隙間なく連続している（endAt == 次の startAt）ことも確認する。
  it('returns a fixed 44-week calendar with empty days', () => {
    const cells = buildWaitingActivity([], { now: NOW });
    expect(cells).toHaveLength(WAITING_ACTIVITY_CELLS);
    expect(cells.every((cell) => cell.count === 0)).toBe(true);
    expect(cells.every((cell) => cell.future || cell.startAt > 0)).toBe(true);
    expect(cells.filter((cell) => cell.future)).toHaveLength(4);
    expect(new Date(cells[0]!.startAt).getHours()).toBe(0);
    expect(cells[0]!.endAt).toBe(cells[1]!.startAt);
  });

  // 【補足】メッセージを日付ごとに数え（user も assistant も数える）、アンカーには assistant より先に来ていても
  // その日の最初の user メッセージが選ばれることを確認する（10/28 は assistant が先頭だが user-old がアンカー）。
  it('groups messages into fixed local days and anchors the first user', () => {
    const cells = buildWaitingActivity(
      [
        { id: 'assistant-old', role: 'assistant', timestamp: at(9, 28) },
        { id: 'user-old', role: 'user', timestamp: at(9, 28, 11) },
        { id: 'user-2-old', role: 'user', timestamp: at(9, 28, 12) },
        { id: 'assistant-today', role: 'assistant', timestamp: at(10, 4) },
        { id: 'user-today', role: 'user', timestamp: at(10, 4, 11) },
      ],
      { weeks: 2, now: NOW },
    );
    expect(cells).toHaveLength(14);
    const oldDay = cells.find((cell) => cell.startAt === startOfDay(at(9, 28)));
    const today = cells.find((cell) => cell.startAt === startOfDay(at(10, 4)));
    expect(oldDay).toMatchObject({ count: 3, messageId: 'user-old' });
    expect(today).toMatchObject({ count: 2, messageId: 'user-today' });
    expect(today?.future).toBeUndefined();
    expect(cells.filter((cell) => cell.count > 0)).toHaveLength(2);
  });

  // 【補足】表示期間（ここでは 2 週）より古いメッセージや、今日より後（未来）のメッセージは集計しない。
  it('ignores messages outside the calendar window', () => {
    const cells = buildWaitingActivity(
      [
        { id: 'too-old', role: 'user', timestamp: at(8, 1) },
        { id: 'too-new', role: 'user', timestamp: at(10, 5) },
      ],
      { weeks: 2, now: NOW },
    );
    expect(cells.every((cell) => cell.count === 0)).toBe(true);
    expect(cells.every((cell) => cell.messageId === undefined)).toBe(true);
  });

  // 【補足】1 週表示で、月〜水（今日まで）は通常マス、木〜日は future フラグ付きのプレースホルダーになる。
  it('marks days after today as future placeholders', () => {
    const cells = buildWaitingActivity([], { weeks: 1, now: NOW });
    expect(cells.slice(0, 3).every((cell) => !cell.future)).toBe(true);
    expect(cells.slice(3).every((cell) => cell.future)).toBe(true);
  });

  // 【補足】3 つのケースを検証する:
  // 1. assistant メッセージの usage を合計し、引数のコンテキスト使用量（900）と上限（1000）も結果に含める。
  // 2. usage を持つメッセージがなければ、第 2 引数のフォールバック（最新の使用量イベント）を使う。
  // 3. フォールバックのキャッシュ量は cachedTokens がなければ cachedReadTokens（接続側の別名）を使う。
  it('sums assistant usage and falls back to the latest usage event', () => {
    const summed = buildWaitingTokenUsage(
      [
        {
          role: 'assistant',
          usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 40 },
        },
        {
          role: 'assistant',
          usage: { inputTokens: 50, outputTokens: 10 },
        },
      ],
      {},
      900,
      1_000,
    );
    expect(summed).toEqual({
      input: 150,
      output: 30,
      cached: 40,
      context: 900,
      contextLimit: 1_000,
    });

    const fallback = buildWaitingTokenUsage([{ role: 'user' }], {
      inputTokens: 7,
      outputTokens: 3,
      cachedTokens: 1,
    });
    expect(fallback).toEqual({ input: 7, output: 3, cached: 1 });

    const connectionFallback = buildWaitingTokenUsage([{ role: 'user' }], {
      inputTokens: 100,
      outputTokens: 20,
      cachedReadTokens: 50,
    });
    expect(connectionFallback).toEqual({ input: 100, output: 20, cached: 50 });
  });
});
