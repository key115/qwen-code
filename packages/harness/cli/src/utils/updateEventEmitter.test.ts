/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: updateEventEmitter（CLI の自動更新チェック結果などを UI に伝える
// アプリ共通の EventEmitter インスタンス）の最小限のテスト。
// Node.js の EventEmitter は Java のオブザーバーパターン（リスナー登録 → 通知）に相当する。
import { describe, it, expect, vi } from 'vitest';
import { updateEventEmitter } from './updateEventEmitter.js';

describe('updateEventEmitter', () => {
  // 【補足】on() で登録したリスナーが emit() の引数付きで呼ばれることを確認する。
  // 共有インスタンスなので、最後に off() で登録を外して他のテストへ影響しないようにしている。
  it('should allow registering and emitting events', () => {
    const callback = vi.fn();
    const eventName = 'test-event';

    updateEventEmitter.on(eventName, callback);
    updateEventEmitter.emit(eventName, 'test-data');

    expect(callback).toHaveBeenCalledWith('test-data');

    updateEventEmitter.off(eventName, callback);
  });
});
