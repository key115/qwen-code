// 【補足】このファイルの役割: セッション/ワークスペース詳細ツールチップ（Radix の Popover/Tooltip）が
// 画面内に収まるよう位置調整する際の「衝突境界（collision boundary）」要素を決める。
// SessionDetailsTooltip.tsx と WorkspaceDetailsTooltip.tsx から呼ばれる。
// 優先順位: 1) Web Shell のルート要素（[data-web-shell-root]）2) サイドバーの <aside> 3) null（ビューポート基準）。
// `anchor?.closest(...)` はオプショナルチェーンで、anchor が null なら例外を出さず undefined を返す。
export function resolveSessionDetailsCollisionBoundary(
  anchor: HTMLElement | null,
): HTMLElement | null {
  return (
    anchor?.closest<HTMLElement>('[data-web-shell-root]') ??
    anchor?.closest<HTMLElement>('aside') ??
    null
  );
}
