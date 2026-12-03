import type { DaemonBackgroundTurn } from '@qwen-code/sdk/daemon';
import { createContext, useContext, type ReactNode } from 'react';
import type { ACPToolCall } from './adapters/types';

// 【補足】このファイルの役割: メッセージ一覧の奥深く（ツール呼び出し表示など）から
// 「サブエージェントの詳細を開く」「バックグラウンドターンを開く」「別セッションを開く」操作を
// 呼べるよう、React Context でコールバックを配る。props のバケツリレーを避けるための仕組み。
// - App.tsx 側が SubagentDetailsProvider でコールバックを渡す【推測】。
// - components/messages/ToolGroup.tsx が useSubagentDetails() で受け取り、クリック時に呼ぶ。
// 【補足】サブエージェント（Agent ツール）の呼び出しを詳細パネルで開く関数の型。
// parentSessionId は呼び出し元セッションの ID（サブエージェントの記録を親から辿るため）。
export type OpenSubagentDetails = (
  tool: ACPToolCall,
  parentSessionId?: string,
) => void;

/** Another session to open, from a turn its reply started. （ある返信が起点となって始まった別セッションを開くための要求） */
export interface OpenSessionRequest {
  sessionId: string;
  workspaceCwd?: string;
  title: string;
}

interface SubagentDetailsContextValue {
  onOpen: OpenSubagentDetails;
  onOpenBackground?: (turn: DaemonBackgroundTurn) => void;
  onOpenSession?: (request: OpenSessionRequest) => void;
}

// 【補足】Provider の外では undefined になる。利用側は undefined を「開く操作は使えない」と扱う
// （エクスポートされたトランスクリプト表示など、詳細パネルが無い画面のため）。
const SubagentDetailsContext = createContext<
  SubagentDetailsContextValue | undefined
>(undefined);

export function SubagentDetailsProvider({
  onOpen,
  onOpenBackground,
  onOpenSession,
  children,
}: {
  onOpen: OpenSubagentDetails;
  onOpenBackground?: (turn: DaemonBackgroundTurn) => void;
  onOpenSession?: (request: OpenSessionRequest) => void;
  children: ReactNode;
}) {
  return (
    <SubagentDetailsContext.Provider
      value={{ onOpen, onOpenBackground, onOpenSession }}
    >
      {children}
    </SubagentDetailsContext.Provider>
  );
}

export function useSubagentDetails(): SubagentDetailsContextValue | undefined {
  return useContext(SubagentDetailsContext);
}
