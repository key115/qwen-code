/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { apiActivityTracker } from './api-activity-tracker.js';

// 【補足】このファイルの役割: apiActivityTracker（API エラー数・リトライ数を数える
// プロセス全体で 1 つのカウンター）の単体テスト。
// - 記録側: telemetry/loggers.ts が API エラー時に recordError()、リトライ時に recordRetry() を呼ぶ。
// - 読み出し側: packages/cli/src/acp-integration/session/emitters/MessageEmitter.ts が
//   drain() で「前回読み出し以降の件数」を取り出し、クライアントへ通知する。
// - peek() は値を見るだけ（リセットしない）、drain() は値を返してゼロに戻す、という
//   2 種類の読み出しの違いを確認するのが主目的。

describe('apiActivityTracker', () => {
  beforeEach(() => {
    // The tracker is a process-global singleton; clear it before each case.
    // トラッカーはプロセス全体で共有されるシングルトンなので、各テストの前に中身を空にする。
    // 【補足】Java の static フィールドと同様、前のテストの記録が残ると件数の期待値がずれるため。
    apiActivityTracker.drain();
  });

  // 【補足】記録が加算されること、peek() が値を消費しないこと、drain() がリセットすることを一度に確認する。
  it('accumulates errors and retries, then drains to zero', () => {
    apiActivityTracker.recordError();
    apiActivityTracker.recordError();
    apiActivityTracker.recordRetry();

    // peek() reports without consuming.
    // peek() は値を返すだけで消費しない（2 回呼んでも同じ値になる）。
    expect(apiActivityTracker.peek()).toEqual({ errors: 2, retries: 1 });
    expect(apiActivityTracker.peek()).toEqual({ errors: 2, retries: 1 });

    // drain() returns the pending counts and resets them.
    // drain() は溜まっている件数を返し、カウンターを 0 に戻す。
    expect(apiActivityTracker.drain()).toEqual({ errors: 2, retries: 1 });
    expect(apiActivityTracker.peek()).toEqual({ errors: 0, retries: 0 });
    expect(apiActivityTracker.drain()).toEqual({ errors: 0, retries: 0 });
  });

  // 【補足】リトライだけを記録してもエラー数が増えない（2 つのカウンターが独立している）ことの確認。
  it('counts errors and retries independently', () => {
    apiActivityTracker.recordRetry();
    apiActivityTracker.recordRetry();
    apiActivityTracker.recordRetry();
    expect(apiActivityTracker.drain()).toEqual({ errors: 0, retries: 3 });
  });

  // 【補足】drain() のたびに集計期間（window）が切り替わり、前の期間の件数が持ち越されないことの確認。
  // 呼び出し側は「前回通知以降の差分」を期待しているため、持ち越しがあると二重計上になる。
  it('starts a fresh window after each drain', () => {
    apiActivityTracker.recordError();
    expect(apiActivityTracker.drain()).toEqual({ errors: 1, retries: 0 });
    apiActivityTracker.recordError();
    apiActivityTracker.recordRetry();
    expect(apiActivityTracker.drain()).toEqual({ errors: 1, retries: 1 });
  });
});
