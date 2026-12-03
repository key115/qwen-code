/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  isRetryableFailure,
  trajectoryPillState,
  trajectoryTopBoundary,
  trajectoryWarnings,
} from './trajectory-status';

// 【補足】このファイルの役割: trajectory/trajectory-status.ts の、トラジェクトリパネルの状態表示を決める純粋関数群を検証する。
// - trajectoryPillState: 上部の状態ピル（ライブ / 接続中 / 再接続中 / 一時停止 / 履歴表示 / 最新へ戻り中 など）
// - trajectoryWarnings: 表示中に出す警告の一覧（緊急度順）
// - trajectoryTopBoundary: 一覧の先頭に出す境界行（セッション開始 / さらに過去あり / 読み込み中 / 失敗）
// - isRetryableFailure: 読み込み失敗を同じカーソルで再試行してよいか
// UI から判定ロジックを切り出した関数なので、表形式の入力→出力で検証している。

// 【補足】優先順位は「最新へ戻り中」>「履歴表示中」>「追従停止（paused）」> ライブ接続状態。
// 追従していない（following: false）ならライブ接続が利用不可でも 'paused' と表示する。
describe('trajectoryPillState', () => {
  const base = {
    windowMode: 'latest' as const,
    following: true,
    returning: false,
    liveStatus: 'live' as const,
  };

  it.each([
    [{}, 'live'],
    [{ liveStatus: 'catching-up' as const }, 'connecting'],
    [{ liveStatus: 'stale' as const }, 'reconnecting'],
    [{ liveStatus: 'unavailable' as const }, 'none'],
    [{ following: false }, 'paused'],
    [{ following: false, liveStatus: 'unavailable' as const }, 'paused'],
    [{ windowMode: 'history' as const, following: false }, 'history'],
    [{ returning: true, windowMode: 'history' as const }, 'returning'],
  ])('maps %j to %s', (overrides, expected) => {
    expect(trajectoryPillState({ ...base, ...overrides })).toBe(expected);
  });
});

// 【補足】警告は「更新失敗 → 移動（ページ遷移）失敗 → 履歴の欠落 → ライフサイクル情報が不完全」の緊急度順に並ぶ。
// まだ何も表示していない状態での読み込み失敗は警告にせず、一覧部分自身がエラーとして表示する。
describe('trajectoryWarnings', () => {
  const quiet = {
    hasTrajectory: true,
    historyStale: false,
    lifecycleIncomplete: false,
  };

  it('is empty when nothing needs attention', () => {
    expect(trajectoryWarnings(quiet)).toEqual([]);
  });

  it('orders warnings by urgency', () => {
    expect(
      trajectoryWarnings({
        hasTrajectory: true,
        error: { kind: 'partial' },
        navigationError: { kind: 'expired' },
        historyStale: true,
        lifecycleIncomplete: true,
      }).map((warning) => warning.kind),
    ).toEqual([
      'refresh-failed',
      'navigation-failed',
      'history-gap',
      'lifecycle-incomplete',
    ]);
  });

  it('leaves a failed first read to the list', () => {
    expect(
      trajectoryWarnings({
        ...quiet,
        hasTrajectory: false,
        error: { kind: 'unreadable', message: 'boom' },
      }),
    ).toEqual([]);
  });
});

// 【補足】先頭境界の優先順位: 過去ページの読み込み失敗 > 読み込み中 > さらに過去がある（truncated）> セッションの先頭。
describe('trajectoryTopBoundary', () => {
  it('prefers a failure, then loading, then what precedes the window', () => {
    expect(
      trajectoryTopBoundary({
        truncated: true,
        loading: true,
        olderFailure: { kind: 'partial' },
      }),
    ).toBe('failed');
    expect(trajectoryTopBoundary({ truncated: true, loading: true })).toBe(
      'loading',
    );
    expect(trajectoryTopBoundary({ truncated: true, loading: false })).toBe(
      'earlier',
    );
    expect(trajectoryTopBoundary({ truncated: false, loading: false })).toBe(
      'start',
    );
  });
});

// 【補足】一部しか読めなかった（partial）・読めなかった（unreadable）失敗だけが同じカーソルで再試行可能。
// カーソル期限切れ（expired）・プロトコル不整合・予算超過（budget）は再試行しても同じ結果になるので不可。
describe('isRetryableFailure', () => {
  it('retries only reads that can repeat with the same cursor', () => {
    expect(isRetryableFailure({ kind: 'partial' })).toBe(true);
    expect(isRetryableFailure({ kind: 'unreadable', message: 'x' })).toBe(true);
    expect(isRetryableFailure({ kind: 'expired' })).toBe(false);
    expect(isRetryableFailure({ kind: 'protocol' })).toBe(false);
    expect(isRetryableFailure({ kind: 'budget' })).toBe(false);
  });
});
