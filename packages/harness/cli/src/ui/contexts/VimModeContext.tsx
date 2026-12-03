/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
} from 'react';
import { useSettingsStore, type SettingsState } from './SettingsContext.js';

// 【補足】このファイルの役割: 入力欄の Vim 風キー操作（vim mode）の有効・無効と、
// 現在のモード（NORMAL: コマンドモード / INSERT: 文字入力モード）を配る Context。
// Provider は interactiveCli.tsx で配置され、入力欄やステータス表示が useVimMode() で読む。
// toggleVimEnabled() で切り替えると、設定ファイルは書き換えずに「このセッションだけ」切り替わる。
export type VimMode = 'NORMAL' | 'INSERT';

interface VimModeContextType {
  vimEnabled: boolean;
  vimMode: VimMode;
  toggleVimEnabled: () => Promise<boolean>;
  setVimMode: (mode: VimMode) => void;
}

const VimModeContext = createContext<VimModeContextType | undefined>(undefined);

// 【補足】user / project / local / flag の各設定スコープにある vimMode の値を「|」でつないだ文字列。
// これを前回値と比べることで、どこかの設定ファイルで vimMode が変わったことを検出する。
function vimModeSignature(settings: SettingsState): string {
  return [
    settings.user.settings.general?.vimMode,
    settings.project.settings.general?.vimMode,
    settings.local.settings.general?.vimMode,
    settings.flag.settings.general?.vimMode,
  ].join('|');
}

export const VimModeProvider = ({
  children,
}: {
  children: React.ReactNode;
}) => {
  const { settings } = useSettingsStore();
  const persistedVim = settings.merged.general.vimMode;
  const persistedSig = vimModeSignature(settings);
  const [sessionOverride, setSessionOverride] = useState<boolean | null>(null);
  const lastPersistedSig = useRef(persistedSig);
  const [vimMode, setVimMode] = useState<VimMode>('INSERT');

  // 【補足】優先順位は「セッション中の一時的な切り替え（sessionOverride）＞ 保存済み設定（persistedVim）」。
  // ただし設定ファイル側の vimMode が変わったら、それをユーザーの新しい意思とみなして一時的な切り替えを捨てる。
  // useEffect を使わず描画中に判定しているのは、古い override のまま 1 回描画されるのを避けるため【推測】。
  // 描画中に自分自身の state を更新するのは React が許容するパターン（すぐに再描画される）。
  let effectiveOverride = sessionOverride;
  if (lastPersistedSig.current !== persistedSig) {
    lastPersistedSig.current = persistedSig;
    effectiveOverride = null;
    if (sessionOverride !== null) {
      setSessionOverride(null);
    }
  }

  const vimEnabled = effectiveOverride ?? persistedVim;

  // 【補足】有効化するときは必ず INSERT モードから始め、いきなり文字が入力できない状態にならないようにする。
  // 戻り値は切り替え後の有効・無効。async なので Promise<boolean> を返す（Context の型定義に合わせるため）。
  const toggleVimEnabled = useCallback(async () => {
    const newValue = !vimEnabled;
    if (newValue) {
      setVimMode('INSERT');
    }
    setSessionOverride(newValue);
    return newValue;
  }, [vimEnabled]);

  const value = {
    vimEnabled,
    vimMode,
    toggleVimEnabled,
    setVimMode,
  };

  return (
    <VimModeContext.Provider value={value}>{children}</VimModeContext.Provider>
  );
};

export const useVimMode = () => {
  const context = useContext(VimModeContext);
  if (context === undefined) {
    throw new Error('useVimMode must be used within a VimModeProvider');
  }
  return context;
};
