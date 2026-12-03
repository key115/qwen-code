// 【補足】このファイルの役割: ダイアログ・ポップオーバー・ツールチップ等の「ポータル（Portal）」の
// 描画先 DOM 要素を React Context で配る。ポータルは React ツリー外の DOM に描画されるため、
// 既定の document.body に出すと Web Shell のスコープ付き CSS・テーマ・z-index 変数が効かない。
// そこで App.tsx / ManagedAgentWebShell.tsx が Web Shell 専用のポータルルートを Provider で渡し、
// 各コンポーネントは useWebShellPortalRoot() の値を Radix の Portal container に指定する
// （AGENTS.md の Web Shell UI 規約でも必須とされている）。null の場合は Radix の既定（body）になる。
import { createContext, useContext } from 'react';

export const WebShellPortalRootContext = createContext<HTMLElement | null>(
  null,
);

export function useWebShellPortalRoot(): HTMLElement | null {
  return useContext(WebShellPortalRootContext);
}
