/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { timeAgo } from './timeAgo';

// 【補足】このファイルの役割: utils/timeAgo.ts の timeAgo() のテスト。
// UNIX 秒のタイムスタンプを「2 分前」「昨日」「先週」のような相対時間表示に変換する関数で、
// components/dialogs/GitLogDialog.tsx や GitHubPrsDialog.tsx でコミット・PR の日時表示に使われる。
// 引数は (対象時刻, 現在時刻, 言語) で、現在時刻を引数で渡すため Date.now() のモックが不要になっている。

// 【補足】固定の「現在時刻」（UNIX 秒）。数値中の _ は可読性のための区切り（Java と同じ）。
const NOW = 1_800_000_000;

describe('timeAgo', () => {
  // 【補足】[何秒前か, 言語, 期待される表示] の表。60 秒未満は "now"、1 日前は "yesterday"、
  // 7 日前は "last week" など、各単位の切り替わりを網羅する。
  it.each([
    [0, 'en', 'now'],
    [30, 'en', 'now'],
    [60, 'en', '1 minute ago'],
    [120, 'en', '2 minutes ago'],
    [3600, 'en', '1 hour ago'],
    [7200, 'en', '2 hours ago'],
    [86_400, 'en', 'yesterday'],
    [259_200, 'en', '3 days ago'],
    [604_800, 'en', 'last week'],
    [1_814_400, 'en', '3 weeks ago'],
    [2_592_000, 'en', '4 weeks ago'],
    [7_776_000, 'en', '3 months ago'],
    [31_536_000, 'en', 'last year'],
    [63_072_000, 'en', '2 years ago'],
  ])('%s seconds ago → "%s"', (seconds, lang, expected) => {
    expect(timeAgo(NOW - seconds, NOW, lang)).toBe(expected);
  });

  // 【補足】週→月、月→年の境界値テスト。5 週未満は週表示、5 週以上は月表示。
  it('uses weeks below the 5-week threshold and months at or above it', () => {
    expect(timeAgo(NOW - 4 * 7 * 86_400, NOW, 'en')).toBe('4 weeks ago');
    expect(timeAgo(NOW - 5 * 7 * 86_400, NOW, 'en')).toBe('last month');
  });

  it('uses months below 12 and years at or above 12', () => {
    expect(timeAgo(NOW - 330 * 86_400, NOW, 'en')).toBe('11 months ago');
    expect(timeAgo(NOW - 365 * 86_400, NOW, 'en')).toBe('last year');
  });

  // 【補足】未来の時刻（端末間の時計ずれなど）は負の経過時間になるが、"now" に丸める。
  it('clamps negative deltas to now', () => {
    expect(timeAgo(NOW + 100, NOW, 'en')).toBe('now');
  });

  // 【補足】言語指定で表示が切り替わる（ここでは中国語 "2分钟前"＝2 分前）。
  it('localizes output', () => {
    expect(timeAgo(NOW - 120, NOW, 'zh-CN')).toBe('2分钟前');
  });
});
