// 【補足】このファイルの役割: 会話履歴（transcript）をどのモードで描画しているかを
// React Context で子コンポーネントへ配る。
// - 'interactive': 通常のチャット画面（ボタン操作などが可能）
// - 'readonly'   : 閲覧専用（操作 UI を出さない）
// - 'document'   : 文書として書き出す/一覧表示する用途【推測】（エクスポートや共有ビュー）
// Context は「props を何階層もバケツリレーせずに値を配る」React の仕組み（DI コンテナに近い発想）。
// Provider は components/WebShellTranscript.tsx 等で設定され、
// components/MessageList.tsx、components/messages/AssistantMessage.tsx などが
// useTranscriptRenderMode() で読み取って表示を切り替える。
import { createContext, useContext } from 'react';

export type TranscriptRenderMode = 'interactive' | 'readonly' | 'document';

// 【補足】Provider で囲まれていない場合の既定値は 'interactive'（通常画面）。
const TranscriptRenderModeContext =
  createContext<TranscriptRenderMode>('interactive');
// 【補足】document モードで折りたたみ要素を展開状態で描画するかどうか（既定は展開）。
const TranscriptDocumentExpandedContext = createContext(true);

export const TranscriptRenderModeProvider =
  TranscriptRenderModeContext.Provider;
export const TranscriptDocumentExpandedProvider =
  TranscriptDocumentExpandedContext.Provider;

export function useTranscriptRenderMode(): TranscriptRenderMode {
  return useContext(TranscriptRenderModeContext);
}

export function useTranscriptDocumentExpanded(): boolean {
  return useContext(TranscriptDocumentExpandedContext);
}
