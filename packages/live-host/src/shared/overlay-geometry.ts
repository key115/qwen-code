// 【補足】このファイルの役割: 画面上に浮かぶ Live オーバーレイ窓（透明な固定サイズのキャンバス）内の
// 各 UI 部品（orb = 中央の丸いボタン、ツールバー、ステータス、字幕、カメラ/画面プレビュー等）の
// 配置矩形をピクセル単位で一元定義する。
// メインプロセス（src/main/index.ts の窓サイズ決定・位置 clamp・クリック透過領域の計算、
// src/main/overlay-position.ts）とレンダラーの両方が同じ値を使うことで、見た目と当たり判定がずれない。
//
// 【補足】各値は { x, y, width, height }（キャンバス左上基準）。
//   - canvas: オーバーレイ窓そのもののサイズ（384x480）。
//   - orbMotion: orb のアニメーション（拡大など）を含む範囲。
//   - previewWithCaption: 字幕表示時はプレビューを上にずらした位置を使う。
//   - bounds: レイアウトごとの「実際に見えている領域」。画面端への clamp や
//     サブエージェント窓の anchor 計算（main/index.ts の subagentsAnchor）に使う。
//     setup = 設定パネル表示中（キャンバス全体）、orb = 通常、orb-preview = プレビュー付き。
// `as const` により全プロパティが readonly のリテラル型になり、誤って書き換えられない。
export const OVERLAY_GEOMETRY = {
  canvas: { width: 384, height: 480 },
  orb: { x: 136, y: 296, width: 112, height: 112 },
  orbMotion: { x: 114, y: 274, width: 156, height: 156 },
  toolbar: { x: 80, y: 234, width: 224, height: 36 },
  status: { x: 68, y: 438, width: 248, height: 32 },
  caption: { x: 60, y: 134, width: 264, height: 60 },
  preview: { x: 104, y: 94, width: 176, height: 100 },
  previewWithCaption: { x: 104, y: 26, width: 176, height: 100 },
  previewToggle: { x: 288, y: 288, width: 28, height: 28 },
  bounds: {
    setup: { x: 0, y: 0, width: 384, height: 480 },
    orb: { x: 60, y: 130, width: 264, height: 344 },
    'orb-preview': { x: 60, y: 22, width: 264, height: 452 },
  },
} as const;

// 【補足】bounds のキー名から型を作る: 'setup' | 'orb' | 'orb-preview'。
// typeof で値から型を取り出し、keyof でそのキーのユニオンにする（Java には無い、値→型の導出）。
export type OverlayLayout = keyof typeof OVERLAY_GEOMETRY.bounds;
