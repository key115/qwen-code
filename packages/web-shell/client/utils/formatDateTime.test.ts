import { describe, expect, it } from 'vitest';
import { formatDateTime } from './formatDateTime';

// 【補足】このファイルの役割: utils/formatDateTime.ts の formatDateTime() の単体テスト。
// セッション一覧などで日時を表示するとき、「今日」なら時刻（HH:MM:SS）、
// それより前の日なら日付（YYYY-MM-DD）を返す仕様を検証する。
// 第 2 引数で「現在時刻」を渡せるので、テストでは固定の NOW を使い結果を決定的にしている。
// 【補足】タイムゾーン指定なしの ISO 文字列はローカル時刻として解釈されるため、
// 実行環境のタイムゾーンに依存せず同じ結果になる。
const NOW = new Date('2026-03-05T20:00:00').getTime();

describe('formatDateTime', () => {
  it('shows the wall-clock time for timestamps from the same calendar day', () => {
    expect(formatDateTime('2026-03-05T08:09:10', NOW)).toBe('08:09:10');
    expect(formatDateTime('2026-03-05T20:00:00', NOW)).toBe('20:00:00');
  });

  it('zero-pads single-digit time parts', () => {
    expect(formatDateTime('2026-03-05T01:02:03', NOW)).toBe('01:02:03');
  });

  it('shows the calendar date for any earlier calendar day', () => {
    expect(formatDateTime('2026-03-04T19:59:59', NOW)).toBe('2026-03-04');
    expect(formatDateTime('2025-12-31T23:59:59', NOW)).toBe('2025-12-31');
  });

  it('shows the date across midnight even when less than 24h elapsed', () => {
    // Yesterday 23:59 is minutes old at 00:01, but the date avoids the
    // "same wall-clock as a fresh session" ambiguity.
    // （訳）前日 23:59 は 00:01 時点ではわずか数分前だが、日付で表示することで
    // 「今日の新しいセッションと同じような時刻表示」に見えてしまう曖昧さを避ける。
    // 【補足】つまり判定基準は「24 時間以内か」ではなく「同じ暦日か」である。
    const justAfterMidnight = new Date('2026-03-05T00:01:00').getTime();
    expect(formatDateTime('2026-03-04T23:59:00', justAfterMidnight)).toBe(
      '2026-03-04',
    );
  });
});
