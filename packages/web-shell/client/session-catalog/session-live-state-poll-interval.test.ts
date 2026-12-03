import { describe, expect, it } from 'vitest';
import { resolveSessionLiveStatePollInterval } from './session-live-state-poll-interval';

// 【補足】このファイルの役割: session-live-state-poll-interval.ts の
// resolveSessionLiveStatePollInterval() を検証するテスト。
// Web Shell はデーモン（daemon）の capabilities から「セッションのライブ状態（live-state）を
// 何ミリ秒ごとにポーリングするか」を受け取るが、その値は外部入力なので信用できない。
// この関数は「1,000 以上 2,147,483,647 以下の安全な整数（safe integer）」だけを採用し、
// それ以外はデフォルトの 5 秒（5_000ms）に戻す。
// 上限 2,147,483,647 は setTimeout/setInterval が扱える最大値（32bit 符号付き整数）で、
// これを超えるとブラウザがすぐ発火させてしまい、ポーリングが暴走する。
// 主な利用元: workspace-session-live-state.ts（ライブ状態のポーリング処理）。

describe('session live-state polling interval', () => {
  // 【補足】不正値はすべてデフォルト 5 秒にフォールバックすることを確認する。
  // - undefined / null / '' : capabilities に値がない、または空。
  // - '10000' : 数値っぽい文字列でも number 型でなければ拒否（暗黙の型変換をしない）。
  // - 0 / -1 / 999 : 1 秒未満はデーモンへの過剰ポーリングになるので拒否。
  // - 1000.5 / NaN / Infinity : 整数でない値は拒否（Number.isSafeInteger で弾く）。
  // - 2_147_483_648 : タイマーの上限（2^31-1）を 1 超えた値。
  it.each([
    undefined,
    null,
    '',
    '10000',
    0,
    -1,
    999,
    1000.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    2_147_483_648,
  ])(
    'defaults to five seconds for missing or invalid capabilities: %s',
    (value) => {
      expect(resolveSessionLiveStatePollInterval(value)).toBe(5_000);
    },
  );

  // 【補足】有効範囲内（下限 1_000 と上限 2_147_483_647 の境界値を含む）の値は
  // デーモンが指定したとおりそのまま採用されることを確認する。
  it.each([1_000, 5_000, 10_000, 30_000, 2_147_483_647])(
    'accepts %i milliseconds from the daemon',
    (value) => {
      expect(resolveSessionLiveStatePollInterval(value)).toBe(value);
    },
  );
});
