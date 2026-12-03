// 【補足】このファイルの役割: オーバーレイウィンドウの配置計算を行う純粋関数群（Electron 非依存で
// 単体テストしやすい）。packages/live-host/src/main/index.ts の createOverlay() / dragOverlay() /
// applyOverlayPosition() / clampOverlayToDisplays() などから呼ばれる。
// 前提: オーバーレイは固定サイズの透明な大きいキャンバス（OVERLAY_GEOMETRY.canvas）で、
// 実際に見えている部分（visible）はその内側の一部の矩形。そのため「ウィンドウ原点」と
// 「見えている部分」のずれ（visible.x / visible.y）を考慮して、見えている部分が画面の作業領域
// （workArea: メニューバーや Dock を除いた領域）に収まるように原点を計算する。

// 【補足】画面上の矩形（x, y, 幅, 高さ）。Electron の Display.workArea と同じ形。
// 作業領域だけでなく、オーバーレイ内で見えている部分の矩形（visible）にも流用している。
export type DisplayWorkArea = {
  x: number;
  y: number;
  width: number;
  height: number;
};

// 【補足】オーバーレイウィンドウの左上座標（スクリーン座標系）。
export type OverlayPosition = { x: number; y: number };

// 【補足】型ガード関数（戻り値型 `value is OverlayPosition`）。true を返すと呼び出し側で
// value が OverlayPosition 型として扱えるようになる（Java の instanceof + キャストを 1 関数にしたもの）。
// IPC や JSON ファイルなど信頼できない入力の検証に使う。NaN/Infinity や極端な値は拒否する。
export function isOverlayPosition(value: unknown): value is OverlayPosition {
  if (typeof value !== 'object' || value === null) return false;
  const point = value as Record<string, unknown>;
  return [point.x, point.y].every(
    (coordinate) =>
      typeof coordinate === 'number' &&
      Number.isFinite(coordinate) &&
      Math.abs(coordinate) <= 1_000_000,
  );
}

// 【補足】希望位置 point を、見えている部分（visible）が作業領域（workArea）からはみ出さないよう
// 補正（clamp）する。x について言えば:
//   下限 = workArea.x - visible.x（見えている部分の左端が作業領域の左端に一致する原点）
//   上限 = workArea.x + max(0, 作業領域幅 - 可視幅) - visible.x（右端が一致する原点）
// として point.x をその範囲に収める。y も同様。ユーザーがドラッグで決めた位置に使う。
export function clampOverlayPosition(
  point: OverlayPosition,
  workArea: DisplayWorkArea,
  visible: DisplayWorkArea,
): OverlayPosition {
  return {
    x: Math.round(
      Math.max(
        workArea.x - visible.x,
        Math.min(
          point.x,
          workArea.x + Math.max(0, workArea.width - visible.width) - visible.x,
        ),
      ),
    ),
    y: Math.round(
      Math.max(
        workArea.y - visible.y,
        Math.min(
          point.y,
          workArea.y +
            Math.max(0, workArea.height - visible.height) -
            visible.y,
        ),
      ),
    ),
  };
}

// 【補足】ユーザー指定位置が無いときの既定位置を計算する。見えている部分が作業領域の
// 右下隅から margin（既定 20px）だけ内側に来るような原点を返す。
export function overlayPosition(
  workArea: DisplayWorkArea,
  visible: DisplayWorkArea,
  margin = 20,
): { x: number; y: number } {
  return {
    x: Math.round(
      workArea.x +
        Math.max(0, workArea.width - visible.width - margin) -
        visible.x,
    ),
    y: Math.round(
      workArea.y +
        Math.max(0, workArea.height - visible.height - margin) -
        visible.y,
    ),
  };
}
