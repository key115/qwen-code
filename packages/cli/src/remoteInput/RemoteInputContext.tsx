/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: RemoteInputWatcher（外部ファイル経由で入力を受け取る監視役）の
// インスタンスを React コンポーネントツリーへ配る Context と、取り出し用フック useRemoteInput()。
// Provider は packages/cli/src/ui/startInteractiveUI.tsx で設定され、AppContainer.tsx から参照される。
// 既定値 null は「リモート入力が無効（Watcher なし）」を表す。

import { createContext, useContext } from 'react';
import type { RemoteInputWatcher } from './RemoteInputWatcher.js';

export const RemoteInputContext = createContext<RemoteInputWatcher | null>(
  null,
);
export const useRemoteInput = () => useContext(RemoteInputContext);
