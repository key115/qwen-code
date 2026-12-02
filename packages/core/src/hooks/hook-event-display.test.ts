/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { HOOK_EVENT_DISPLAY, hookEventDisplay } from './hook-event-display.js';
import { HookEventName } from './types.js';

// 【補足】このファイルの役割: hook-event-display.ts の表示メタ情報表 HOOK_EVENT_DISPLAY と
// 参照関数 hookEventDisplay() のテスト。表がすべてのフックイベントを過不足なく分類していること、
// highFrequency（1 ターンに何度も発火）と hasDedicatedMessage（ブロック時に専用メッセージあり）の値、
// 未知イベントの既定値、表が凍結（Object.freeze）されていることを検証する。

// 【補足】HookEventName は文字列値を持つ enum。Object.values() で全イベント名の配列を得る。
const allEvents = Object.values(HookEventName);

// 【補足】ブロック時に別のコード（use-llm-stream.ts / coreToolScheduler.ts / todoWrite.ts 等）が
// 専用メッセージを出すイベント。hook-event-display.ts 側の true の行と一致している必要がある。
const DEDICATED_MESSAGE_EVENTS = [
  HookEventName.Stop,
  HookEventName.UserPromptSubmit,
  HookEventName.PreToolUse,
  HookEventName.UserPromptExpansion,
  HookEventName.TodoCreated,
  HookEventName.TodoCompleted,
];

describe('HOOK_EVENT_DISPLAY', () => {
  // 【補足】イベント数（23）を固定値で確認し、新イベント追加時にこのテストと表の更新を促す。
  // 表のキー集合が enum の値集合と完全一致する（余分なキーも無い）ことも検証する。
  it('classifies every hook event and nothing else', () => {
    expect(allEvents).toHaveLength(23);
    expect(Object.keys(HOOK_EVENT_DISPLAY).sort()).toEqual(
      [...allEvents].sort(),
    );
  });

  it('marks MessageDisplay as high frequency', () => {
    expect(hookEventDisplay(HookEventName.MessageDisplay).highFrequency).toBe(
      true,
    );
  });

  // 【補足】it.each は配列の各要素でテストを生成する（%s にイベント名が入る）。JUnit の @ParameterizedTest に相当。
  it.each(allEvents.filter((event) => event !== HookEventName.MessageDisplay))(
    'does not mark %s as high frequency',
    (event) => {
      expect(hookEventDisplay(event).highFrequency).toBe(false);
    },
  );

  it.each(DEDICATED_MESSAGE_EVENTS)(
    'says a blocked %s already has its own message',
    (event) => {
      expect(hookEventDisplay(event).hasDedicatedMessage).toBe(true);
    },
  );

  it.each(
    allEvents.filter((event) => !DEDICATED_MESSAGE_EVENTS.includes(event)),
  )('says a blocked %s has no message of its own', (event) => {
    expect(hookEventDisplay(event).hasDedicatedMessage).toBe(false);
  });

  // 【補足】プロトコル経由で新しいバージョンのイベント名が届いても落ちず、普通のイベント扱いになることを確認する。
  // `as HookEventName` は型アサーション（実行時の変換はしない。Java のキャストと違い検査も行われない）。
  it('treats an event name this build does not know as ordinary', () => {
    expect(hookEventDisplay('FutureEvent' as HookEventName)).toEqual({
      highFrequency: false,
      hasDedicatedMessage: false,
    });
  });

  // 【補足】公開された表を利用側が書き換えて他の利用者に影響を与えないよう、表と各エントリの両方が凍結されていることを確認する。
  it('cannot be changed by a consumer', () => {
    const entry = HOOK_EVENT_DISPLAY[HookEventName.MessageDisplay];
    expect(Object.isFrozen(HOOK_EVENT_DISPLAY)).toBe(true);
    expect(Object.isFrozen(entry)).toBe(true);
  });
});
