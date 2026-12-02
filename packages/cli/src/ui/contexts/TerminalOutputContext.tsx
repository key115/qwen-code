/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Ink（React ベースの端末 UI ライブラリ）の描画パイプラインを経由せず、
// 端末へ生のバイト列（エスケープシーケンス）を直接書き込む関数を共有する Context。
// - 提供側: ui/AppContainer.tsx の writeRaw（process.stdout.write を直接呼ぶ）。Ink の stdout 経由だと
//   OSC/DCS などのバイナリ的なエスケープシーケンスが壊れることがあるため、直接書き込みにしている。
// - 利用側: components/TerminalImage.tsx（端末画像プロトコルでの画像表示）、
//   utils/MermaidDiagram.tsx（Mermaid 図の画像出力）。

import type { FC, ReactNode } from 'react';
import { createContext, useContext } from 'react';

// 【補足】関数型の型エイリアス。Java の関数型インターフェース（Consumer<String>）に相当する。
export type WriteTerminalRaw = (data: string) => void;

// 【補足】Provider が無い場合の既定値。AppContainer の writeRaw と同じく process.stdout へ直接書く。
// テストなどでは Provider で別の関数を渡せば出力先を差し替えられる【推測】。
const defaultWriteRaw: WriteTerminalRaw = (data) => {
  process.stdout.write(data);
};

const TerminalOutputContext = createContext<WriteTerminalRaw>(defaultWriteRaw);

export const TerminalOutputProvider: FC<{
  value: WriteTerminalRaw;
  children: ReactNode;
}> = ({ value, children }) => (
  <TerminalOutputContext.Provider value={value}>
    {children}
  </TerminalOutputContext.Provider>
);

export function useTerminalOutput(): WriteTerminalRaw {
  return useContext(TerminalOutputContext);
}
