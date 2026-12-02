import type { SelectionCopyMenuProps } from './SelectionCopyMenu';

// 【補足】このファイルの役割: SelectionCopyMenu.tsx の「トランスクリプト用ビルド向けの差し替え版（スタブ）」。
// - packages/web-shell/vite.lib.config.ts の TRANSCRIPT_STUBS で、`--mode transcript` のビルド時に
//   SelectionCopyMenu.tsx の代わりにこのファイルが解決される。
// - `/export html` のドキュメントに埋め込まれる読み取り専用レンダラーにはバイト数の上限があり、
//   選択範囲コピーのメニュー（とその変換処理）は対話画面専用なので含めない。
// - ここでは子要素を className 付きの div で包むだけで、メニュー機能は一切持たない。
// - props の型は本物と同じ SelectionCopyMenuProps を `import type` で共有し、差し替えても型が一致するようにしている。

export function SelectionCopyMenu({
  children,
  className,
}: SelectionCopyMenuProps) {
  return <div className={className}>{children}</div>;
}
