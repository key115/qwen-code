/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext } from 'react';
import type { DualOutputBridge } from './DualOutputBridge.js';

// 【補足】このファイルの役割: DualOutputBridge（./DualOutputBridge.ts）を React コンテキストで
// UI ツリー全体に配布する。packages/cli/src/ui/startInteractiveUI.tsx が
// <DualOutputContext.Provider value={dualOutputBridge}> で値を供給し、
// packages/cli/src/ui/AppContainer.tsx や ui/hooks/use-llm-stream.ts が useDualOutput() で受け取る。
// React コンテキストは「props のバケツリレーをせずに深い子コンポーネントへ値を渡す仕組み」で、
// Java でいえば DI コンテナからのインジェクションに近い役割。

/**
 * React context for the dual output bridge.
 * Provides access to the sidecar JSON event emitter throughout the
 * interactive UI component tree.
 *
 * 日本語
 * デュアル出力ブリッジ用の React コンテキスト。
 * 対話型 UI のコンポーネントツリー全体から、サイドカー JSON イベントの送出器
 * （sidecar JSON event emitter）にアクセスできるようにする。
 * 【補足】既定値は null（Provider が無い・デュアル出力が無効な場合）。
 */
export const DualOutputContext = createContext<DualOutputBridge | null>(null);

/**
 * Hook to access the dual output bridge from any component or hook
 * within the interactive UI.
 *
 * Returns null when dual output is not enabled (no --json-fd or --json-file).
 *
 * 日本語
 * 対話型 UI 内の任意のコンポーネントやフックから、デュアル出力ブリッジを取得するためのフック。
 *
 * デュアル出力が無効（--json-fd も --json-file も指定されていない）なら null を返す。
 * 【補足】呼び出し側は `dualOutput?.processEvent(...)` のように null チェックしてから使う。
 */
export function useDualOutput(): DualOutputBridge | null {
  return useContext(DualOutputContext);
}
