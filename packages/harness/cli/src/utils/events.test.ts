/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { appEvents, AppEvent } from './events.js';

// 【補足】このファイルの役割: events.ts が公開するアプリ全体のイベントバス appEvents
// （Node.js の EventEmitter をラップしたシングルトン）の基本動作を確認するテスト。
// appEvents は UI コンポーネント間で「画面のちらつき（Flicker）」「デバッグコンソールを開く」等の
// 通知をやり取りするために使われる（Java でいう Observer パターン / イベントリスナーに相当）。

describe('events', () => {
  it('should work with events without data', () => {
    // 【補足】ペイロード（引数）を伴わないイベントでも emit → リスナー呼び出しが成立することを確認する。
    // テスト後に off() でリスナーを外すのは、appEvents がモジュール単位のシングルトンで
    // 他のテストへリスナーが漏れるのを防ぐため。
    const callback = vi.fn();
    appEvents.on(AppEvent.Flicker, callback);

    appEvents.emit(AppEvent.Flicker);

    expect(callback).toHaveBeenCalled();

    appEvents.off(AppEvent.Flicker, callback);
  });
});
