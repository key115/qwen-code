// 【補足】このファイルの役割: サブエージェント（親エージェントが起動した子タスク）の状況を表示する
// 小窓（サイドカーウィンドウ）の配置計算を行う純粋関数群。
// packages/live-host/src/main/subagents-windows.ts の SubagentsWindows.place() / displaysChanged() から呼ばれる。
// オーバーレイの球体（orb）の隣に、画面の作業領域からはみ出さないように窓を置く。
import type { DisplayWorkArea, OverlayPosition } from './overlay-position.ts';

// 【補足】ウィンドウのサイズ。
export type WindowSize = { width: number; height: number };
// 【補足】orb から見てどの方向にサイドカーを置くか。前回の配置方向を覚えて、表示のたびに
// 左右に飛び回らないようにするために使う（SubagentsWindows.side に保持される）。
export type SubagentsSide = 'left' | 'right' | 'above' | 'below';

// 【補足】希望位置 point とサイズ size の窓を、作業領域 area の内側（四辺 8px の余白）に収める。
// 作業領域より大きい場合はサイズも縮める（余白 8px×2 = 16px を引いた幅・高さが上限、最小 1px）。
export function fitSubagentsBounds(
  point: OverlayPosition,
  size: WindowSize,
  area: DisplayWorkArea,
): DisplayWorkArea {
  const width = Math.min(size.width, Math.max(1, area.width - 16));
  const height = Math.min(size.height, Math.max(1, area.height - 16));
  return {
    x: Math.round(
      Math.min(area.x + area.width - width - 8, Math.max(area.x + 8, point.x)),
    ),
    y: Math.round(
      Math.min(
        area.y + area.height - height - 8,
        Math.max(area.y + 8, point.y),
      ),
    ),
    width: Math.round(width),
    height: Math.round(height),
  };
}

// 【補足】orb（球体の可視矩形）の隣にサイドカー窓を置く位置と方向を決める。手順:
//   1. orb と窓の間隔 gap=12px、画面端の余白 8px を考慮して、上下左右それぞれの空きスペース（free）を計算
//   2. 方向の選択（ネストした三項演算子で優先順位を表現）:
//      a. 前回の方向（preferred）に十分な空きがあればそれを維持
//      b. なければ 左 → 右 → 上 → 下 の順で、窓が収まる最初の方向
//      c. どこにも収まらなければ、左右のうち空きが広い方
//   3. 左右なら orb と縦方向中央揃え、上下なら横方向中央揃えの座標を計算
//   4. 最後に fitSubagentsBounds() で作業領域内に収める
export function subagentsSidecarBounds(
  orb: DisplayWorkArea,
  size: WindowSize,
  area: DisplayWorkArea,
  preferred?: SubagentsSide,
): { bounds: DisplayWorkArea; side: SubagentsSide } {
  const gap = 12;
  const free = {
    left: orb.x - area.x - gap - 8,
    right: area.x + area.width - orb.x - orb.width - gap - 8,
    above: orb.y - area.y - gap - 8,
    below: area.y + area.height - orb.y - orb.height - gap - 8,
  };
  const side =
    preferred &&
    free[preferred] >=
      (preferred === 'left' || preferred === 'right' ? size.width : size.height)
      ? preferred
      : free.left >= size.width
        ? 'left'
        : free.right >= size.width
          ? 'right'
          : free.above >= size.height
            ? 'above'
            : free.below >= size.height
              ? 'below'
              : free.left >= free.right
                ? 'left'
                : 'right';
  const point = {
    x:
      side === 'left'
        ? orb.x - size.width - gap
        : side === 'right'
          ? orb.x + orb.width + gap
          : orb.x + (orb.width - size.width) / 2,
    y:
      side === 'above'
        ? orb.y - size.height - gap
        : side === 'below'
          ? orb.y + orb.height + gap
          : orb.y + (orb.height - size.height) / 2,
  };
  return { bounds: fitSubagentsBounds(point, size, area), side };
}
