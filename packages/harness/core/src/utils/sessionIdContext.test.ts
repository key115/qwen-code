/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseCustomContext } from './sessionIdContext.js';

// 【補足】このファイルの役割: sessionIdContext.ts の parseCustomContext() のテスト。
// parseCustomContext() は、外部から渡された任意の値（永続化された設定など）を
// 「文字列→文字列」のマップとして検証し、凍結（Object.freeze）して返す。形が不正なら undefined。
// cron/cron-tasks.ts で、スケジュールタスクに保存された customContext を読み戻す際に使われる。
describe('parseCustomContext', () => {
  // 【補足】凍結しておくことで、受け取った側が後から書き換えて他の利用者に影響するのを防ぐ。
  it('returns a frozen string map', () => {
    const parsed = parseCustomContext({ tenant: 'alpha' });
    expect(parsed).toEqual({ tenant: 'alpha' });
    expect(Object.isFrozen(parsed)).toBe(true);
  });

  it('ignores absent values', () => {
    expect(parseCustomContext(undefined)).toBeUndefined();
    expect(parseCustomContext(null)).toBeUndefined();
  });

  // 【補足】値が文字列でない・配列・文字列そのもの、のいずれも「部分的に受け入れる」ことはせず全体を捨てる。
  it('rejects non-string values and non-object shapes', () => {
    expect(parseCustomContext({ tenant: 1 })).toBeUndefined();
    expect(parseCustomContext(['alpha'])).toBeUndefined();
    expect(parseCustomContext('alpha')).toBeUndefined();
  });
});
