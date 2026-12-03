/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  isMissingSessionHttpStatus,
  resolveConnectionErrorStatus,
} from './status.js';

// 【補足】このファイルの役割: status.ts の 2 つの純粋関数のユニットテスト。
// - isMissingSessionHttpStatus: HTTP ステータスが「セッション消失（404/410）」かを判定
// - resolveConnectionErrorStatus: 接続エラーのステータスを更新するとき、一度検出した 404/410 を
//   後続の「ステータス無しの再試行エラー」や 5xx で上書きしないようにする
// これらは DaemonSessionProvider.tsx の接続エラー処理で使われ、UI の
// 「セッションが見つかりません」表示が誤って消えないことを保証する。純粋関数なのでモックは不要。
describe('daemon session status helpers', () => {
  // 【補足】404/410 だけが true。401（認証エラー）や undefined（ステータス不明）は消失扱いしない。
  it('detects missing-session HTTP statuses', () => {
    expect(isMissingSessionHttpStatus(404)).toBe(true);
    expect(isMissingSessionHttpStatus(410)).toBe(true);
    expect(isMissingSessionHttpStatus(401)).toBe(false);
    expect(isMissingSessionHttpStatus(undefined)).toBe(false);
  });

  // 【補足】引数は (次のステータス, 現在のステータス)。次が undefined（ネットワークエラー等で
  // ステータスが取れない再試行）でも、現在が 404/410 なら維持する。現在が 500 なら維持しない。
  it('preserves missing-session status across status-less retries', () => {
    expect(resolveConnectionErrorStatus(undefined, 404)).toBe(404);
    expect(resolveConnectionErrorStatus(undefined, 410)).toBe(410);
    expect(resolveConnectionErrorStatus(undefined, 500)).toBeUndefined();
  });

  // 【補足】現在のステータスが無い（初回エラー）なら、次のステータスをそのまま採用する。
  it('uses the next status when one is available', () => {
    expect(resolveConnectionErrorStatus(500, undefined)).toBe(500);
    expect(resolveConnectionErrorStatus(404, undefined)).toBe(404);
  });

  // 【補足】一度 404/410 を検出した後に 502/503（ゲートウェイ等の一時エラー）が来ても、
  // 「セッション消失」の方が重要な情報なので 404/410 を優先して保持する。
  it('keeps missing-session status over later non-missing statuses', () => {
    expect(resolveConnectionErrorStatus(502, 404)).toBe(404);
    expect(resolveConnectionErrorStatus(503, 410)).toBe(410);
  });
});
