/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mcp-discovery-timeout.ts の 2 つのヘルパーの単体テスト。
//   - discoveryTimeoutFor(): MCP サーバー設定から「ディスカバリー（接続とツール一覧取得）」のタイムアウト値を決める。
//     ローカル起動の stdio は 30 秒、リモート（httpUrl / url(SSE) / tcp(WebSocket)）は 5 秒が既定で、
//     サーバーごとの discoveryTimeoutMs で上書きでき、100ms〜300s に丸められる。
//   - runWithTimeout(): Promise に時間制限を付けるラッパー。
// どちらも mcp-client-manager.ts のサーバー発見処理から使われ、遅いサーバーが CLI 全体の起動を止めないようにする。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MCPServerConfig } from '../config/config.js';
import {
  discoveryTimeoutFor,
  runWithTimeout,
} from './mcp-discovery-timeout.js';

// Build a minimal `MCPServerConfig`-shaped object via cast — the
// helper only reads `discoveryTimeoutMs` / `httpUrl` / `url` / `tcp`,
// so a partial test fixture is enough and avoids the 16-positional
// constructor.
//
// 日本語
// キャスト（as）で最小限の `MCPServerConfig` 風オブジェクトを作る。ヘルパーが読むのは
// `discoveryTimeoutMs` / `httpUrl` / `url` / `tcp` だけなので、部分的なテスト用データで足り、
// 引数 16 個の位置引数コンストラクターを使わずに済む。
// 【補足】Partial<T> は T の全プロパティを省略可能にした型。`as` は Java のキャストに近いが、
// 実行時チェックはなく型チェッカーへの宣言にすぎない。
function mkCfg(partial: Partial<MCPServerConfig>): MCPServerConfig {
  return partial as MCPServerConfig;
}

// 【補足】トランスポート種別ごとの既定値、上書き、範囲外の丸め（clamp）、不正値（NaN/Infinity）の扱いを検証する。
// 不正値をそのまま使うと即時タイムアウトや無限待ちになるため、既定値に戻ることが重要。
describe('discoveryTimeoutFor', () => {
  it('stdio config (no remote fields) defaults to 30s', () => {
    expect(discoveryTimeoutFor(mkCfg({ command: 'node' }))).toBe(30_000);
  });

  it('httpUrl config defaults to 5s (remote)', () => {
    expect(discoveryTimeoutFor(mkCfg({ httpUrl: 'https://api.x' }))).toBe(
      5_000,
    );
  });

  it('url config (sse) defaults to 5s (remote)', () => {
    expect(discoveryTimeoutFor(mkCfg({ url: 'https://api.y' }))).toBe(5_000);
  });

  it('tcp config (websocket) defaults to 5s (remote)', () => {
    expect(discoveryTimeoutFor(mkCfg({ tcp: 'ws://x' }))).toBe(5_000);
  });

  it('honors per-server discoveryTimeoutMs override', () => {
    expect(
      discoveryTimeoutFor(
        mkCfg({ command: 'node', discoveryTimeoutMs: 12_345 }),
      ),
    ).toBe(12_345);
  });

  it('clamps override above MAX (300s)', () => {
    expect(
      discoveryTimeoutFor(
        mkCfg({ command: 'node', discoveryTimeoutMs: 600_000 }),
      ),
    ).toBe(300_000);
  });

  it('clamps override below MIN (100ms)', () => {
    expect(
      discoveryTimeoutFor(mkCfg({ command: 'node', discoveryTimeoutMs: 50 })),
    ).toBe(100);
  });

  it('falls through to default when override is NaN', () => {
    expect(
      discoveryTimeoutFor(
        mkCfg({ command: 'node', discoveryTimeoutMs: Number.NaN }),
      ),
    ).toBe(30_000);
  });

  it('falls through to default when override is Infinity', () => {
    expect(
      discoveryTimeoutFor(
        mkCfg({
          command: 'node',
          discoveryTimeoutMs: Number.POSITIVE_INFINITY,
        }),
      ),
    ).toBe(30_000);
  });
});

// 【補足】偽タイマー（vi.useFakeTimers）で時間を進め、実時間を待たずにタイムアウト挙動を検証する。
// 成功・タイムアウト・失敗の各経路と、タイマーが必ず解除される（リークしない）ことを確認する。
describe('runWithTimeout', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves with task value when task settles before timer', async () => {
    const task = Promise.resolve('done');
    const result = await runWithTimeout(task, 1_000, 'test');
    expect(result).toBe('done');
  });

  it('rejects with timeout error when timer fires before task', async () => {
    let resolveTask: (v: string) => void = () => undefined;
    const task = new Promise<string>((resolve) => {
      resolveTask = resolve;
    });
    const promise = runWithTimeout(task, 100, 'test-label');
    // Attach a no-op .catch to the wrapper promise BEFORE advancing
    // timers so the rejection is observed (vitest treats unhandled
    // rejections as test failures). Then assert via a second await.
    // 日本語
    // タイマーを進める「前に」ラッパー Promise に何もしない .catch を付けておき、
    // reject が観測済みになるようにする（vitest は未処理の reject をテスト失敗として扱う）。
    // その後、2 回目の await で結果を検証する。
    const observed = promise.catch((err) => err);
    await vi.advanceTimersByTimeAsync(150);
    const err = await observed;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/Timed out after 100ms: test-label/);
    // Task settling after timeout doesn't affect the rejection.
    // タイムアウト後にタスクが完了しても、すでに確定した reject には影響しない。
    resolveTask('late');
  });

  it('propagates task rejection (clears timer)', async () => {
    const task = Promise.reject(new Error('task failed'));
    await expect(runWithTimeout(task, 1_000, 'test')).rejects.toThrow(
      'task failed',
    );
  });

  // 【補足】clearTimeout をスパイして、成功時にもタイマーが解除されることを確認する。
  // 解除し忘れると不要なタイマーが残り、プロセス終了の妨げやリソースリークになる。
  it('clears the timer on success (no leaked unref-only timer)', async () => {
    const task = Promise.resolve('ok');
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    await runWithTimeout(task, 1_000, 'test');
    expect(clearSpy).toHaveBeenCalled();
  });

  it('clears the timer on rejection (no leaked timer)', async () => {
    const task = Promise.reject(new Error('rejected'));
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    try {
      await runWithTimeout(task, 1_000, 'test');
    } catch {
      // expected
      // （想定どおりの例外）
    }
    expect(clearSpy).toHaveBeenCalled();
  });
});
