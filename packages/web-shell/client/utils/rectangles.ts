// 【補足】このファイルの役割: 2 つの矩形（画面上の要素の位置とサイズ）が重なっていないかを判定する。
// 主な呼び出し元: e2e/web-shell.session-list.mobile.spec.ts（ブラウザ E2E テストで
// 要素同士が重なってレイアウト崩れしていないかを検証する）。

// 【補足】ブラウザのサブピクセル描画（小数ピクセル）による誤差を許容するための値。
export const BROWSER_LAYOUT_TOLERANCE_PX = 0.5;

export type Rectangle = {
  x: number;
  y: number;
  width: number;
  height: number;
};

// The default is strict disjointness; browser tests name their pixel allowance.
// 既定（epsilonPx = 0）は厳密に重ならないことを要求する。ブラウザテストでは
// 許容ピクセル数を明示的に渡す。
// 【補足】4 条件のいずれか（左右どちらかに完全に離れている／上下どちらかに完全に離れている）が
// 成り立てば重なっていない。辺が接しているだけ（<=）も「重なりなし」とみなす。
export function rectanglesAreDisjoint(
  first: Rectangle,
  second: Rectangle,
  epsilonPx = 0,
): boolean {
  return (
    first.x + first.width <= second.x + epsilonPx ||
    second.x + second.width <= first.x + epsilonPx ||
    first.y + first.height <= second.y + epsilonPx ||
    second.y + second.height <= first.y + epsilonPx
  );
}
