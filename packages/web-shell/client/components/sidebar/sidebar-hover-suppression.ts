import { createContext } from 'react';

// 【補足】このファイルの役割: サイドバー上でメニュー/アクションシートが開いている間、
// ホバーによる詳細ツールチップ表示を抑止するための React コンテキスト（既定値 false = 抑止しない）。
// WebShellSidebar.tsx が Provider で値を供給し（セッションメニュー・グループメニュー・アクションシートの
// いずれかが開いていれば true）、SessionDetailsTooltip.tsx / WorkspaceDetailsTooltip.tsx が useContext で読む。
// 【補足】React のコンテキストは、props のバケツリレーをせずに子孫コンポーネントへ値を渡す仕組み
// （Java で言えばスコープ付きの DI に近い）。
export const SidebarHoverSuppressionContext = createContext(false);
