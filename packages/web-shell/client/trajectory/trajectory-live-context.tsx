/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: trajectory-live-store.ts のライブストア（実行中のリクエスト/ツール/フックの
// 状態）を React コンポーネントへ配る Context と、そのスナップショットを読む Hook を提供する。
// - daemon/session/DaemonSessionProvider.tsx が TrajectoryLiveContext.Provider でストアを渡す。
// - trajectory/useTrajectoryWindow.ts、components/messages/HookStatistics.tsx が useTrajectoryLiveSnapshot() で読む。
import { createContext, useContext, useSyncExternalStore } from 'react';
import type {
  TrajectoryLiveSnapshot,
  TrajectoryLiveStore,
} from './trajectory-live-store.js';

// 【補足】Provider が無い場合に返す固定の空スナップショット。useSyncExternalStore は getSnapshot が
// 毎回同じ参照を返さないと無限再レンダーになるため、モジュールレベルの定数として 1 つだけ作っておく。
const emptySnapshot: TrajectoryLiveSnapshot = {
  status: 'unavailable',
  requests: { entries: new Map() },
  tools: { entries: new Map() },
  hooks: { entries: new Map() },
  hookPromptIds: new Map(),
  incomplete: false,
  truncated: false,
};
const getEmptySnapshot = () => emptySnapshot;
const subscribeToEmptySnapshot = () => () => {};
export const TrajectoryLiveContext = createContext<TrajectoryLiveStore | null>(
  null,
);

// 【補足】外部ストアを React に接続する標準 Hook useSyncExternalStore を使う。
// 第 3 引数はサーバーサイドレンダリング用の getServerSnapshot（ここでは同じものを渡している）。
export function useTrajectoryLiveSnapshot() {
  const store = useContext(TrajectoryLiveContext);
  return useSyncExternalStore(
    store?.subscribe ?? subscribeToEmptySnapshot,
    store?.getSnapshot ?? getEmptySnapshot,
    store?.getSnapshot ?? getEmptySnapshot,
  );
}
