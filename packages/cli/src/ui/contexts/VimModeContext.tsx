/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
// 【補足】このファイルの役割: 入力欄の Vim キーバインド（有効/無効と NORMAL/INSERT モード）を共有する Context。
// - Provider: ui/startInteractiveUI.tsx（および opentui 版の ui/opentui/start-opentui-ui.tsx）が
//   <VimModeProvider settings={...}> でアプリ全体を包む。
// - 利用側: hooks/vim.ts（Vim のキー処理本体）、components/Composer.tsx、Footer.tsx（モード表示）、
//   SettingsDialog.tsx、AppContainer.tsx など。
// 設定 general.vimMode を初期値とし、切り替え時はユーザースコープの設定ファイルへ永続化する。
// 状態（State）と操作（Actions）を別 Context に分け、操作だけ使うコンポーネントが
// モード変化のたびに再レンダリングされないようにしている。
import type { LoadedSettings } from '../../config/settings.js';
import { SettingScope } from '../../config/settings.js';

export type VimMode = 'NORMAL' | 'INSERT';

// ── State context: only vimEnabled + vimMode ──
// ── 状態 Context: vimEnabled と vimMode のみを持つ ──
interface VimModeStateType {
  vimEnabled: boolean;
  vimMode: VimMode;
}

const VimModeStateContext = createContext<VimModeStateType | undefined>(
  undefined,
);

// ── Actions context: stable callbacks, never changes after mount ──
// ── 操作 Context: 安定したコールバック群。マウント後に値が変わることはない ──
// 【補足】厳密には toggleVimEnabled は settings に依存するため、settings オブジェクトが差し替われば変わる。
interface VimModeActionsType {
  toggleVimEnabled: () => Promise<boolean>;
  setVimMode: (mode: VimMode) => void;
}

const VimModeActionsContext = createContext<VimModeActionsType | undefined>(
  undefined,
);

// ── Provider ──
// ── プロバイダー ──

export const VimModeProvider = ({
  children,
  settings,
}: {
  children: React.ReactNode;
  settings: LoadedSettings;
}) => {
  const initialVimEnabled = settings.merged.general?.vimMode ?? false;
  const [vimEnabled, setVimEnabled] = useState(initialVimEnabled);
  const [vimMode, setVimMode] = useState<VimMode>(
    initialVimEnabled ? 'NORMAL' : 'INSERT',
  );

  // 【補足】設定ファイルの general.vimMode が外部（/settings ダイアログ等）で変わった場合に追従する。
  // 有効化されたときは NORMAL モードから始める（Vim の起動直後と同じ挙動）。
  useEffect(() => {
    const enabled = settings.merged.general?.vimMode ?? false;
    setVimEnabled(enabled);
    if (enabled) {
      setVimMode('NORMAL');
    }
  }, [settings.merged.general?.vimMode]);

  // 【補足】最新の vimEnabled を ref に保持し、toggleVimEnabled の依存配列に vimEnabled を
  // 含めずに済むようにしている（コールバックの参照を安定させるための定番パターン）。
  const vimEnabledRef = useRef(vimEnabled);
  vimEnabledRef.current = vimEnabled;

  // 【補足】Vim モードの ON/OFF を反転し、ユーザースコープ（~/.qwen/settings.json）へ保存する。
  // 画面の状態は保存完了を待たずに即時更新し、戻り値（Promise<boolean>）は切り替え後の値。
  const toggleVimEnabled = useCallback(async () => {
    const newValue = !vimEnabledRef.current;
    setVimEnabled(newValue);
    if (newValue) {
      setVimMode('NORMAL');
    }
    await settings.setValue(SettingScope.User, 'general.vimMode', newValue);
    return newValue;
  }, [settings]);

  const stateValue = useMemo(
    () => ({ vimEnabled, vimMode }),
    [vimEnabled, vimMode],
  );

  const actionsValue = useMemo(
    () => ({ toggleVimEnabled, setVimMode }),
    [toggleVimEnabled, setVimMode],
  );

  return (
    <VimModeActionsContext.Provider value={actionsValue}>
      <VimModeStateContext.Provider value={stateValue}>
        {children}
      </VimModeStateContext.Provider>
    </VimModeActionsContext.Provider>
  );
};

// ── Hooks ──
// ── フック ──

/** Subscribe to vim mode state (vimEnabled, vimMode). Re-renders on mode change. （Vim モードの状態（vimEnabled, vimMode）を購読する。モードが変わると再レンダリングされる。） */
export const useVimModeState = () => {
  const context = useContext(VimModeStateContext);
  if (context === undefined) {
    throw new Error('useVimModeState must be used within a VimModeProvider');
  }
  return context;
};

/** Subscribe to vim mode actions (toggleVimEnabled, setVimMode). Stable — never triggers re-render. （Vim モードの操作（toggleVimEnabled, setVimMode）を購読する。値は安定しており再レンダリングを起こさない。） */
export const useVimModeActions = () => {
  const context = useContext(VimModeActionsContext);
  if (context === undefined) {
    throw new Error('useVimModeActions must be used within a VimModeProvider');
  }
  return context;
};

/** Combined hook for consumers that need both state and actions. Prefer the split hooks when possible. （状態と操作の両方が必要な利用側向けの統合フック。可能なら分割されたフックを使うこと。） */
// 【補足】`...` はスプレッド構文で、2 つのオブジェクトのプロパティを 1 つの新しいオブジェクトに合成する。
export const useVimMode = () => ({
  ...useVimModeState(),
  ...useVimModeActions(),
});
