/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモンへの再接続の待ち時間（指数バックオフ、exponential backoff）を
// 管理する `reconnect-backoff.ts` のユニットテスト。
// 状態は `chrome.storage.session` に永続化され、MV3 サービスワーカーが再起動しても引き継がれる。
// 検証対象: 待ち時間の計算（1 秒から倍々、上限 5 分）、連続失敗回数（段階 = ladder）の増加・リセット条件、
// 接続先変更時の扱い、保存失敗時のメモリ上フォールバック、isBackingOff() の判定。
// 本体は background/service-worker.ts から呼ばれる（同ディレクトリ外の service-worker.test.ts も参照）。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeBackoffMs,
  isBackingOff,
  readReconnectState,
  recordFailure,
  RECONNECT_MAX_MS,
  RECONNECT_MIN_MS,
} from './reconnect-backoff.js';

const BASE = 'http://127.0.0.1:4170';

// 【補足】chrome.storage.session の中身を表す普通のオブジェクト。テストから直接書き換えて
// 「過去のワーカーが保存した状態」を用意できる。
let sessionData: Record<string, unknown>;

// 【補足】get / set / remove を sessionData に読み書きする偽の session storage を毎回用意する。
beforeEach(() => {
  sessionData = {};
  (globalThis as typeof globalThis & { chrome: typeof chrome }).chrome = {
    storage: {
      session: {
        get: vi.fn(async (key: string) => ({ [key]: sessionData[key] })),
        set: vi.fn(async (items: Record<string, unknown>) => {
          Object.assign(sessionData, items);
        }),
        remove: vi.fn(async (key: string) => {
          delete sessionData[key];
        }),
      },
    },
  } as unknown as typeof chrome;
});

// 【補足】純粋な計算関数: failures 回失敗後の待ち時間 = min(1 秒 × 2^failures, 5 分)。
describe('computeBackoffMs', () => {
  it('doubles from the floor and caps at the ceiling', () => {
    expect(computeBackoffMs(0)).toBe(RECONNECT_MIN_MS);
    expect(computeBackoffMs(1)).toBe(2_000);
    expect(computeBackoffMs(2)).toBe(4_000);
    expect(computeBackoffMs(20)).toBe(300_000);
    expect(computeBackoffMs(100)).toBe(300_000);
  });
});

// 【補足】recordFailure(baseUrl) は失敗を 1 回記録し、次の再試行までの待ち時間（ms）を返す。
describe('recordFailure', () => {
  // 【補足】呼ぶたびに失敗回数が増え、待ち時間が倍になり、nextRetryAt が未来に設定されること。
  it('escalates the persisted ladder across calls', async () => {
    const first = await recordFailure(BASE);
    expect(first).toBe(RECONNECT_MIN_MS);
    let state = await readReconnectState(BASE);
    expect(state?.failures).toBe(1);
    expect(state?.nextRetryAt).toBeGreaterThan(Date.now());

    const second = await recordFailure(BASE);
    expect(second).toBe(2_000);
    state = await readReconnectState(BASE);
    expect(state?.failures).toBe(2);
  });

  // 【補足】ユーザーが接続先を変えたら、旧接続先の失敗履歴を引きずらず 1 秒から始め直すこと。
  it('restarts the ladder when the daemon config changed', async () => {
    await recordFailure(BASE);
    await recordFailure(BASE);
    // A different baseUrl means the old failures are irrelevant.
    // （baseUrl が違えば、以前の失敗は無関係）
    expect(await readReconnectState('http://127.0.0.1:5000')).toBeNull();
    expect(await recordFailure('http://127.0.0.1:5000')).toBe(RECONNECT_MIN_MS);
  });

  // 【補足】前回の nextRetryAt から上限時間（5 分）より長く経っていれば、古い障害とみなして
  // 新しい「エピソード（一連の失敗期間）」として 1 回目から数え直すこと。
  it('starts a new episode after the old retry expires beyond the decay window', async () => {
    sessionData['qwen.cdpReconnect'] = {
      failures: 8,
      nextRetryAt: Date.now() - RECONNECT_MAX_MS - 1,
      baseUrl: BASE,
    };

    expect(await recordFailure(BASE)).toBe(RECONNECT_MIN_MS);
    expect((await readReconnectState(BASE))?.failures).toBe(1);
  });

  // 【補足】再試行時刻を過ぎた直後の失敗は同じエピソードの続き。failures=8 → 2^8 秒 = 256 秒。
  it('continues a recent episode after its retry becomes due', async () => {
    sessionData['qwen.cdpReconnect'] = {
      failures: 8,
      nextRetryAt: Date.now() - 1,
      baseUrl: BASE,
    };

    expect(await recordFailure(BASE)).toBe(256_000);
  });

  // 【補足】上限まで達したエピソードは、通常の失敗では上限（300 秒）のまま。
  // 直前の接続が安定していた（呼び出し側が { reset: true } を渡す）場合だけ 1 秒に戻ること。
  it('resets a maxed episode only when the previous connection was stable', async () => {
    sessionData['qwen.cdpReconnect'] = {
      failures: 10,
      nextRetryAt: Date.now() - 1_000,
      baseUrl: BASE,
    };
    expect(await recordFailure(BASE)).toBe(300_000);

    sessionData['qwen.cdpReconnect'] = {
      failures: 10,
      nextRetryAt: Date.now() - 1_000,
      baseUrl: BASE,
    };
    expect(await recordFailure(BASE, { reset: true })).toBe(RECONNECT_MIN_MS);
    expect((await readReconnectState(BASE))?.failures).toBe(1);
  });

  // 【補足】baseUrl が空（設定の読み込みに失敗した場合）の失敗は session storage に書かず、
  // メモリ上だけで段階を進めること。保存領域は 1 件分しかないので、書くと本来の接続先の履歴が消えてしまう。
  it('does not evict the ladder when a failure has no known base', async () => {
    await recordFailure(BASE);
    await recordFailure(BASE);
    // A config-read failure arrives with an empty base URL. Recording it must
    // not rewrite the single-slot state and evict the real daemon's ladder.
    //
    // 日本語
    // 設定の読み込み失敗は空の base URL として届く。これを記録するときに、1 件しか入らない
    // 保存枠を書き換えて本物のデーモンの段階（ladder）を追い出してはならない。
    expect(await recordFailure('')).toBe(RECONNECT_MIN_MS);
    expect(await recordFailure('')).toBe(2_000);
    expect(await recordFailure('')).toBe(4_000);
    const state = await readReconnectState(BASE);
    expect(state?.failures).toBe(2);
  });

  // 【補足】session storage への保存が拒否されても、メモリ上の状態（volatileState）で段階を進め続け、
  // 失敗ごとに警告ログを出すこと。vi.resetModules() + 動的 import で、モジュール変数が空の
  // 「まっさらなワーカー」を用意している。
  it('keeps escalating in memory when session persistence fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(chrome.storage.session.set).mockRejectedValue(
      new Error('session storage denied'),
    );
    vi.resetModules();
    const fresh = await import('./reconnect-backoff.js');

    expect(await fresh.recordFailure(BASE)).toBe(RECONNECT_MIN_MS);
    expect(await fresh.recordFailure(BASE)).toBe(2_000);
    expect(await fresh.recordFailure(BASE)).toBe(4_000);
    expect((await fresh.readReconnectState(BASE))?.failures).toBe(3);
    expect(warn).toHaveBeenCalledTimes(3);
    warn.mockRestore();
  });
});

// 【補足】isBackingOff(baseUrl) は「今は再接続を控えるべきか」を返す。service-worker.ts の
// start() とキープアライブアラームが接続前に呼ぶ関門。
describe('isBackingOff', () => {
  it('is true only while nextRetryAt lies ahead', async () => {
    expect(await isBackingOff(BASE)).toBe(false);
    await recordFailure(BASE);
    expect(await isBackingOff(BASE)).toBe(true);

    // Expired state must not block anyone.
    // （期限切れの状態で誰かの接続を妨げてはならない）
    sessionData['qwen.cdpReconnect'] = {
      failures: 3,
      nextRetryAt: Date.now() - 1,
      baseUrl: BASE,
    };
    expect(await isBackingOff(BASE)).toBe(false);
  });
});
