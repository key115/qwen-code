// 【補足】このファイルの役割: 解決済みテーマ（'dark' / 'light'）を <html data-theme="..."> に反映する小さなヘルパー。
// CSS（src/renderer/theme.css）が data-theme 属性で配色を切り替える。
// src/renderer/live-view.ts と subagents-view.ts の update() から状態更新のたびに呼ばれる。
// 値が同じなら属性を書き換えない（不要な DOM 変更とスタイル再計算、MutationObserver の発火を避ける）。
import type { ResolvedTheme } from '../shared/theme.ts';

export function applyTheme(
  document: Document,
  theme: ResolvedTheme = 'dark',
): void {
  if (document.documentElement.dataset.theme !== theme)
    document.documentElement.dataset.theme = theme;
}
