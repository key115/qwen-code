/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useStdinInternal, useStdout } from 'ink';
import type React from 'react';
import {
  createContext,
  useCallback,
  useContext,
  useRef,
} from 'react';
import { oscColor } from '../../ink/terminal-querier.js';
import { TerminalCapabilityManager } from '../utils/terminalCapabilityManager.js';

// 【補足】このファイルの役割: 端末（ターミナル）への問い合わせ結果を購読する仕組みを Context で提供する。
// 主な用途は端末の背景色の取得: OSC 11 という制御シーケンスを端末に送ると、端末が背景色を返してくる。
// hooks/useTerminalTheme.ts が subscribe で応答を受け取り、明るい背景か暗い背景かでテーマを切り替える。
// Provider は interactiveCli.tsx で組み立てる Provider 群の 1 つとして配置される。
export type TerminalEventHandler = (event: string) => void;

interface TerminalContextValue {
  subscribe: (handler: TerminalEventHandler) => void;
  unsubscribe: (handler: TerminalEventHandler) => void;
  queryTerminalBackground: () => Promise<void>;
}

const TerminalContext = createContext<TerminalContextValue | undefined>(
  undefined,
);

export function useTerminalContext() {
  const context = useContext(TerminalContext);
  if (!context) {
    throw new Error(
      'useTerminalContext must be used within a TerminalProvider',
    );
  }
  return context;
}

export function TerminalProvider({ children }: { children: React.ReactNode }) {
  const { internal_querier } = useStdinInternal();
  const { stdout } = useStdout();
  // 【補足】購読者（ハンドラー関数）の集合。useRef(...).current で「再描画しても同じ Set インスタンス」を保つ。
  // useState と違い、中身を変えても再描画は起きない（購読者の増減で画面を描き直す必要はないため）。
  const subscribers = useRef<Set<TerminalEventHandler>>(new Set()).current;

  const subscribe = useCallback(
    (handler: TerminalEventHandler) => {
      subscribers.add(handler);
    },
    [subscribers],
  );

  const unsubscribe = useCallback(
    (handler: TerminalEventHandler) => {
      subscribers.delete(handler);
    },
    [subscribers],
  );

  // 【補足】背景色の問い合わせ手順:
  // 1. Ink の内部クエリ機構（internal_querier）が無ければ、従来方式の TerminalCapabilityManager で問い合わせて終わる。
  // 2. あれば OSC 11 の問い合わせを送り、flush() で送信を確定させる。両方を Promise.all で並行に待つ。
  // 3. 応答があれば、登録されたすべての購読者にその生データ（文字列）を渡す。
  // 分割代入 `const [response] = ...` は、Promise.all の結果配列の先頭（send の結果）だけを取り出している。
  const queryTerminalBackground = useCallback(
    async () => {
      if (!internal_querier) {
        TerminalCapabilityManager.queryBackgroundColor(stdout);
        return;
      }

      const [response] = await Promise.all([
        internal_querier.send(oscColor(11)),
        internal_querier.flush(),
      ]);
      if (response) {
        for (const handler of subscribers) handler(response.data);
      }
    },
    [internal_querier, stdout, subscribers],
  );

  return (
    <TerminalContext.Provider
      value={{ subscribe, unsubscribe, queryTerminalBackground }}
    >
      {children}
    </TerminalContext.Provider>
  );
}
