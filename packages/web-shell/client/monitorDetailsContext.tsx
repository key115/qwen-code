// 【補足】このファイルの役割: 「モニター（Monitor ツール等のツール呼び出し）の詳細を開く」処理を
// React Context で子孫コンポーネントへ配るための小さなモジュール。
// 上位（App 側）が MonitorDetailsProvider で onOpen を渡し、深い階層の
// components/messages/ToolGroup.tsx が useMonitorDetails() で取り出して呼ぶ。
// props を何階層もバケツリレーしないための仕組みで、Java の DI コンテナで依存を注入するのに近い。
import { createContext, useContext, type ReactNode } from 'react';
import type { ACPToolCall } from './adapters/types';

// 【補足】詳細を開けたら true を返す非同期関数の型（開けなかった場合に呼び出し側が代替動作をするため）。
export type OpenMonitorDetails = (tool: ACPToolCall) => Promise<boolean>;

interface MonitorDetailsContextValue {
  onOpen: OpenMonitorDetails;
}

const MonitorDetailsContext = createContext<
  MonitorDetailsContextValue | undefined
>(undefined);

export function MonitorDetailsProvider({
  onOpen,
  children,
}: {
  onOpen: OpenMonitorDetails;
  children: ReactNode;
}) {
  return (
    <MonitorDetailsContext.Provider value={{ onOpen }}>
      {children}
    </MonitorDetailsContext.Provider>
  );
}

// 【補足】Provider の外で呼ばれた場合は undefined を返す（例外にしない）。
// 呼び出し側は undefined なら「詳細を開く」UI を出さない、という扱いにできる。
export function useMonitorDetails(): MonitorDetailsContextValue | undefined {
  return useContext(MonitorDetailsContext);
}
