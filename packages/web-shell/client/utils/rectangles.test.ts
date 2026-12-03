import { describe, expect, it } from 'vitest';
import {
  BROWSER_LAYOUT_TOLERANCE_PX,
  rectanglesAreDisjoint,
} from './rectangles';

// 【補足】このファイルの役割: utils/rectangles.ts の rectanglesAreDisjoint() のテスト。
// 2 つの矩形（x, y, width, height）が重なっていない（disjoint）かを判定する関数で、
// e2e/web-shell.session-list.mobile.spec.ts などの E2E テストで「UI 要素同士が重なっていないか」を
// 確認するのに使われる。ブラウザのレイアウトは小数ピクセル（subpixel）で計算されるため、
// 許容誤差 BROWSER_LAYOUT_TOLERANCE_PX（0.5px）を明示的に渡したときだけ微小な重なりを無視する。

// 【補足】基準となる矩形（x=0〜10, y=20〜30）。
const goal = { x: 0, y: 20, width: 10, height: 10 };

describe('rectanglesAreDisjoint', () => {
  // 【補足】上下左右に離れた 4 パターンは true、重なる 1 パターンは false。
  // `$name` は it.each に渡したオブジェクトのプロパティをテスト名に埋め込む vitest の記法。
  it.each([
    {
      name: 'right',
      other: { x: 15, y: 20, width: 10, height: 10 },
      expected: true,
    },
    {
      name: 'left',
      other: { x: -15, y: 20, width: 10, height: 10 },
      expected: true,
    },
    {
      name: 'above',
      other: { x: 0, y: 0, width: 10, height: 10 },
      expected: true,
    },
    {
      name: 'below',
      other: { x: 0, y: 35, width: 10, height: 10 },
      expected: true,
    },
    {
      name: 'overlap',
      other: { x: 5, y: 25, width: 10, height: 10 },
      expected: false,
    },
  ])('handles $name independently', ({ other, expected }) => {
    expect(rectanglesAreDisjoint(goal, other)).toBe(expected);
  });

  // 【補足】0.25px だけ重なるケース。許容誤差なしでは「重なり」と判定し、
  // 許容誤差を渡したときだけ「離れている」と判定する（既定で甘くしないことを固定）。
  it.each([
    {
      name: 'horizontal subpixel overlap',
      other: { x: 9.75, y: 20, width: 10, height: 10 },
    },
    {
      name: 'vertical subpixel overlap',
      other: { x: 0, y: 29.75, width: 10, height: 10 },
    },
  ])('requires an explicit tolerance for $name', ({ other }) => {
    expect(rectanglesAreDisjoint(goal, other)).toBe(false);
    expect(
      rectanglesAreDisjoint(goal, other, BROWSER_LAYOUT_TOLERANCE_PX),
    ).toBe(true);
  });

  // 【補足】1px の重なりは許容誤差（0.5px）を超えるので、本物の重なりとして検出されること。
  it('does not hide a full-pixel overlap behind the tolerance', () => {
    expect(
      rectanglesAreDisjoint(
        goal,
        { x: 9, y: 20, width: 10, height: 10 },
        BROWSER_LAYOUT_TOLERANCE_PX,
      ),
    ).toBe(false);
  });
});
