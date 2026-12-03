// 【補足】このファイルの役割: 入力欄（composer）が参照する「ワークスペース情報」を
// React Context で配布するための Provider とフックを定義する。
// - Provider の設置元: client/daemon/workspace/DaemonWorkspaceProvider.tsx
//   （daemon 接続がある場合にだけ値を流し込む）
// - 主な利用側: client/components/ChatEditor.tsx、client/hooks/useComposerCore.ts
// daemon を持たないホスト（埋め込み用途など）では値が undefined になり、
// daemon 専用の入力補助機能が自動的に非表示になる。
import { createContext, useContext, type ReactNode } from 'react';
import type { DaemonWorkspaceContextValue } from '../daemon/workspace/types.js';

/**
 * Provider-agnostic workspace facts for the shared composer. The daemon
 * host bridges its workspace context into this provider; hosts without a
 * daemon leave it undefined, which hides daemon-only composer integrations
 * exactly as the optional daemon hook did before.
 *
 * 日本語
 * 共有入力欄（composer）向けの、提供元に依存しないワークスペース情報。
 * daemon ホストは自身のワークスペースコンテキストをこの Provider に橋渡しする。
 * daemon を持たないホストでは undefined のままにし、以前の「省略可能な daemon フック」
 * と同じ挙動で daemon 専用の入力補助機能を隠す。
 * 【補足】createContext の初期値 undefined は「Provider の外側で使われた」状態も表す。
 * Java の DI と違い、React の Context はコンポーネントツリーの祖先から値を受け取る仕組み。
 */
const ComposerWorkspaceContext = createContext<
  DaemonWorkspaceContextValue | undefined
>(undefined);

export function ComposerWorkspaceProvider({
  value,
  children,
}: {
  value: DaemonWorkspaceContextValue | undefined;
  children: ReactNode;
}) {
  return (
    <ComposerWorkspaceContext.Provider value={value}>
      {children}
    </ComposerWorkspaceContext.Provider>
  );
}

// 【補足】「Optional」は Provider が無い/値が undefined でも例外を投げないことを示す。
// 呼び出し側は戻り値が undefined の場合を必ず考慮する必要がある。
export function useOptionalComposerWorkspace():
  | DaemonWorkspaceContextValue
  | undefined {
  return useContext(ComposerWorkspaceContext);
}
