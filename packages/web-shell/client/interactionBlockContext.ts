// 【補足】このファイルの役割: 「ユーザー操作を一時的にブロックしたい」子コンポーネントが、
// App 全体に「今ブロック中」と登録するための React Context（コンテキスト）を定義する。
// - Provider は client/App.tsx（registerInteractionBlocker を value に渡す）。App 側は登録数を数え、
//   1 以上の間は入力などの操作を抑止する。
// - 利用側は client/hooks/useMessageDeletion.ts、components/messages/EnhancedMarkdownTable.tsx、
//   components/workspaces/CapacityRecoveryDialog.tsx など。
// 【補足】React Context は「コンポーネントツリーを通じて値を配る仕組み」で、Java でいう
// DI コンテナから取得するシングルトンに近い。Provider が無い場合は createContext の既定値が使われる。
import { createContext, useContext } from 'react';

// 【補足】「登録する関数」の型。呼ぶとブロックが 1 件登録され、戻り値の関数（release）を
// 呼ぶとそのブロックが解除される。() => () => void は「関数を返す関数」を表す型。
export type RegisterInteractionBlocker = () => () => void;

// 【補足】Provider の外（単体テストや App 以外での描画）でも落ちないよう、何もしない既定実装を用意する。
const noopRelease = () => {};
const noopRegisterInteractionBlocker = () => noopRelease;

export const InteractionBlockContext =
  createContext<RegisterInteractionBlocker>(noopRegisterInteractionBlocker);

export function useInteractionBlocker(): RegisterInteractionBlocker {
  return useContext(InteractionBlockContext);
}
