/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';

// 【補足】このファイルの役割: xterm.js 一式（./terminal-runtime.ts）を必要になった時点で動的に
// 読み込む React フック。呼び出し元: terminal/TerminalPanel.tsx、managed/ManagedTerminalPanel.tsx。
// 戻り値: undefined（読み込み中、または enabled=false）/ モジュール本体 / 'failed'（読み込み失敗）。
// 一度読み込めば runtime が入るので再読み込みはしない。cancelled フラグでアンマウント後の setState を防ぐ。
// 【補足】`typeof import('./terminal-runtime')` は、そのモジュールの名前空間オブジェクトの型を
// 実際には import せずに得る型レベルの記法（型だけなので初期バンドルに含まれない）。
type TerminalRuntime = typeof import('./terminal-runtime');

export function useTerminalRuntime(enabled = true) {
  const [runtime, setRuntime] = useState<TerminalRuntime | 'failed'>();
  useEffect(() => {
    if (!enabled || runtime) return;
    let cancelled = false;
    void import('./terminal-runtime').then(
      (loaded) => {
        if (!cancelled) setRuntime(loaded);
      },
      () => {
        if (!cancelled) setRuntime('failed');
      },
    );
    return () => {
      cancelled = true;
    };
  }, [enabled, runtime]);
  return enabled ? runtime : undefined;
}
