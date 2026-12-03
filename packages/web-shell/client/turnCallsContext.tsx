// 【補足】このファイルの役割: 「このターンのツール呼び出し一覧を右パネルで開く」関数を
// React Context で各メッセージコンポーネントへ配る。
// - Provider の設定: App.tsx、components/DaemonTranscriptViewport.tsx（TurnCallsProvider）。
// - 利用側: components/MessageItem.tsx が useOpenTurnCalls() で取得し、ボタン押下で呼ぶ。
// - 右パネル本体: components/artifacts/TurnCallsPanel.tsx。
import { createContext, useContext, type ReactNode } from 'react';

/**
 * Opens the right-panel list of tool calls belonging to one turn. `turnId` is
 * the id of the turn's leading user message.
 *
 * 日本語
 * 1 つのターンに属するツール呼び出しの一覧を右パネルで開く関数の型。
 * `turnId` はそのターンの先頭にあるユーザーメッセージの ID。
 */
export type OpenTurnCalls = (
  turnId: string,
  recordId?: string,
  promptId?: string,
  promptLabel?: string,
) => void;

// 【補足】既定値 undefined = Provider 外（読み取り専用ビュー等）では「開く」機能を出さない。
const TurnCallsContext = createContext<OpenTurnCalls | undefined>(undefined);

// 【補足】あるユーザーメッセージが「ツール呼び出し一覧を開けるターンの起点」になるかを判定する。
// バックグラウンド通知、ターン途中に挿入されたメッセージ、ゴール機能が自動投入したメッセージは
// 起点にならない。cron（スケジュール実行）は本文が空でなければ起点になる。
// 主な呼び出し元: components/MessageItem.tsx、components/artifacts/TurnCallsPanel.tsx、
// components/messages/hook-statistics-turns.ts。
export function isTurnCallsPrompt(source: unknown, text: string): boolean {
  return (
    source !== 'background_notification' &&
    source !== 'mid_turn_message_injected' &&
    source !== 'goal_runtime' &&
    source !== 'goal_control' &&
    (source !== 'cron' || text.trim().length > 0)
  );
}

export function TurnCallsProvider({
  onOpen,
  children,
}: {
  onOpen: OpenTurnCalls | undefined;
  children: ReactNode;
}) {
  return (
    <TurnCallsContext.Provider value={onOpen}>
      {children}
    </TurnCallsContext.Provider>
  );
}

export function useOpenTurnCalls(): OpenTurnCalls | undefined {
  return useContext(TurnCallsContext);
}
