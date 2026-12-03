/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext } from 'react';
import type { DaemonWorkspaceContextValue } from '../daemon/workspace/types.js';

// 【補足】このファイルの役割: 現在のワークスペース実行環境（デーモンのワークスペースランタイム）を
// React のコンテキスト（Context: 親から深い子コンポーネントへ props を介さず値を渡す仕組み。
// Java の DI コンテナやスレッドローカルに近いイメージ）で配布する。
// App.tsx と daemon/workspace/DaemonWorkspaceProvider.tsx が Provider で値をセットし、
// components/messages/ToolFilePreviewButton.tsx や components/artifacts/TurnOutputs.tsx が読み取る。
// Provider の外では undefined（＝ワークスペース無しの環境）になる。
export const WorkspaceRuntimeContext = createContext<
  DaemonWorkspaceContextValue | undefined
>(undefined);

// 【補足】React フック（use で始まる関数。コンポーネントの描画中にだけ呼べる）。
// 値が無くても例外にせず undefined を返す「Optional」版なので、呼び出し側で存在チェックする。
export function useOptionalWorkspaceRuntime():
  | DaemonWorkspaceContextValue
  | undefined {
  return useContext(WorkspaceRuntimeContext);
}
