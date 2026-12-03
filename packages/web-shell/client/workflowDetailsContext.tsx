// 【補足】このファイルの役割: セッションのタスク一覧（ワークフローの実行状態付き）を、
// React の Context 経由でコンポーネントツリーの奥へ渡すための小さなモジュール。
// - 提供側: client/components/ChatPane.tsx と client/App.tsx が <WorkflowDetailsProvider tasks={sessionTasks}> で包む。
// - 利用側: client/components/messages/ToolGroup.tsx が useWorkflowDetails() で読み、
//   ツール呼び出しの表示にワークフローの詳細（進捗など）を添える。
// Context は「props を何階層もバケツリレーせずに値を共有する」React の仕組みで、
// Java でいえば DI コンテナからスコープ付きの値を取り出すイメージに近い。
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import type { DaemonSessionTaskWithWorkflowStatus } from '@qwen-code/sdk/daemon';

// 【補足】Context に載せる値の型。readonly 配列にして、受け取り側が誤って書き換えないようにしている。
interface WorkflowDetailsContextValue {
  tasks: readonly DaemonSessionTaskWithWorkflowStatus[];
}

const WorkflowDetailsContext = createContext<
  WorkflowDetailsContextValue | undefined
>(undefined);

export function WorkflowDetailsProvider({
  tasks,
  children,
}: {
  tasks: readonly DaemonSessionTaskWithWorkflowStatus[];
  children: ReactNode;
}) {
  // 【補足】useMemo で tasks が変わったときだけ新しいオブジェクトを作る。
  // 毎回 { tasks } を作ると参照が変わり、Context を読む全コンポーネントが無駄に再描画されるため。
  const value = useMemo(() => ({ tasks }), [tasks]);
  return (
    <WorkflowDetailsContext.Provider value={value}>
      {children}
    </WorkflowDetailsContext.Provider>
  );
}

// 【補足】Provider の外で呼ばれた場合は undefined を返す（例外にはしない）。
// 呼び出し側はワークフロー詳細が無い状況（単体表示など）も想定して undefined を扱う必要がある。
export function useWorkflowDetails(): WorkflowDetailsContextValue | undefined {
  return useContext(WorkflowDetailsContext);
}
