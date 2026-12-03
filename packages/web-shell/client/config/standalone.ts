import { createContext } from 'react';

// 【補足】このファイルの役割: 「Web Shell がスタンドアロン（`qwen serve` が配信する単独ページ）として
// 動いているか」を React コンテキストで配布する。既定値は false（他アプリへの埋め込み時）。
// client/main.tsx が `<StandaloneContext.Provider value={true}>` で包み、client/App.tsx や
// client/components/dialogs/DaemonStatusDialog.tsx が useContext(StandaloneContext) で参照して、
// スタンドアロン時にだけ使える機能（接続先の切り替えなど）の表示を切り替える。
// 【補足】React のコンテキストは、props を何階層も手渡しせずに子孫コンポーネントへ値を渡す仕組み
// （Java の DI コンテナのスコープ付き Bean に近い感覚）。
export const StandaloneContext = createContext(false);
