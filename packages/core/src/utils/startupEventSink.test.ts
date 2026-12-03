/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordStartupEvent, setStartupEventSink } from './startupEventSink.js';

// 【補足】このファイルの役割: startupEventSink.ts（core → cli へ起動プロファイルイベントを渡す
// コールバック登録口）の単体テスト。検証するのは次の 4 点。
//   1. sink 未登録なら recordStartupEvent は何もせず例外も出さない
//   2. 登録済みなら名前と属性がそのまま sink に渡る
//   3. sink が例外を投げても呼び出し元（起動処理のホットパス）に伝播しない
//   4. setStartupEventSink(null) で登録解除できる
// sink はモジュールスコープ変数（Java の static フィールド相当）なので、テスト間で状態が
// 残らないよう afterEach で必ず null に戻している。

describe('startupEventSink', () => {
  afterEach(() => {
    setStartupEventSink(null);
  });

  it('is a no-op when no sink is registered', () => {
    // Must not throw, must not interact with anything.
    // 例外を投げず、何にも作用しないこと。
    expect(() => recordStartupEvent('foo')).not.toThrow();
    expect(() => recordStartupEvent('bar', { reason: 'x' })).not.toThrow();
  });

  // 【補足】vi.fn() は呼び出し履歴を記録するモック関数（Mockito の mock に近い）。
  // attrs を省略した呼び出しでは undefined が渡ることも確認している。
  it('forwards name and attrs to the registered sink', () => {
    const sink = vi.fn();
    setStartupEventSink(sink);

    recordStartupEvent('mcp_server_ready:foo', { outcome: 'ready' });
    recordStartupEvent('gemini_tools_updated');

    expect(sink).toHaveBeenCalledTimes(2);
    expect(sink).toHaveBeenNthCalledWith(1, 'mcp_server_ready:foo', {
      outcome: 'ready',
    });
    expect(sink).toHaveBeenNthCalledWith(2, 'gemini_tools_updated', undefined);
  });

  // 【補足】壊れた sink のせいで設定初期化や MCP 探索が失敗しないことを保証するテスト。
  // 例外は握りつぶされるが、sink 自体は 1 回呼ばれている（呼び出しが省略されていない）ことも見る。
  it('does not bubble sink exceptions into hot paths', () => {
    const sink = vi.fn(() => {
      throw new Error('sink should not break callers');
    });
    setStartupEventSink(sink);

    expect(() => recordStartupEvent('e')).not.toThrow();
    expect(sink).toHaveBeenCalledTimes(1);
  });

  // 【補足】解除後のイベント 'two' は sink に届かず、呼び出し回数が 1 のままであることを確認。
  it('lets the caller unset the sink by passing null', () => {
    const sink = vi.fn();
    setStartupEventSink(sink);
    recordStartupEvent('one');
    setStartupEventSink(null);
    recordStartupEvent('two');
    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenCalledWith('one', undefined);
  });
});
