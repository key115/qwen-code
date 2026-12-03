/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useContext, useMemo, useSyncExternalStore } from 'react';
import type {
  LoadableSettingScope,
  LoadedSettings,
  LoadedSettingsSnapshot,
  SettingsFile,
} from '../../config/settings.js';
import { SettingScope } from '../../config/settings.js';

// 【補足】このファイルの役割: 読み込み済みの設定（LoadedSettings: ユーザー / プロジェクト / ローカルなど
// スコープごとの settings.json をまとめたもの）を UI に配る Context と、その読み書き用フックを提供する。
// - useSettings(): LoadedSettings オブジェクトそのものを返す。変更があっても再描画はされない。
// - useSettingsStore(): 設定の変更を購読し、変更時に再描画される。書き込み用の setSetting も返す。
// 利用例: contexts/VimModeContext.tsx が useSettingsStore() で vimMode 設定の変化を監視している。
// 値は utils/exportRenderer.tsx などで SettingsContext.Provider に渡される。
export const SettingsContext = React.createContext<LoadedSettings | undefined>(
  undefined,
);

export const useSettings = (): LoadedSettings => {
  const context = useContext(SettingsContext);
  if (context === undefined) {
    throw new Error('useSettings must be used within a SettingsProvider');
  }
  return context;
};

// 【補足】設定のスナップショット（ある時点の値）に、スコープ名から設定ファイルを引く forScope() を足した型。
export interface SettingsState extends LoadedSettingsSnapshot {
  forScope: (scope: LoadableSettingScope) => SettingsFile;
}

export interface SettingsStoreValue {
  settings: SettingsState;
  setSetting: (
    scope: LoadableSettingScope,
    key: string,
    value: unknown,
  ) => boolean;
}

// Components that call this hook will re render when a settings change event is emitted
// このフックを呼ぶコンポーネントは、設定変更イベントが発行されると再描画される。
export const useSettingsStore = (): SettingsStoreValue => {
  const store = useContext(SettingsContext);
  if (store === undefined) {
    throw new Error('useSettingsStore must be used within a SettingsProvider');
  }

  // React passes a listener fn into the subscribe function
  // When the listener runs, it re renders the component if the snapshot changed
  // React は購読関数にリスナーを渡す。
  // リスナーが呼ばれたとき、スナップショットに変更があればコンポーネントを再描画する。
  const snapshot = useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => store.getSnapshot(),
  );

  const settings: SettingsState = useMemo(
    () => ({
      ...snapshot,
      forScope: (scope: LoadableSettingScope) => {
        switch (scope) {
          case SettingScope.User:
            return snapshot.user;
          case SettingScope.Project:
            return snapshot.project;
          case SettingScope.Local:
            return snapshot.local;
          // 【補足】網羅性チェック（exhaustiveness check）。scope が上の case で全部処理されていれば、
          // ここでの scope の型は never（あり得ない値）になる。新しいスコープが追加されて case を書き忘れると
          // never に代入できずコンパイルエラーになるので、書き漏れに気付ける。
          default: {
            const _exhaustive: never = scope;
            throw new Error(`Unexpected scope: ${_exhaustive}`);
          }
        }
      },
    }),
    [snapshot],
  );

  return useMemo(
    () => ({
      settings,
      // 【補足】指定スコープの設定ファイルに値を書き込む。戻り値の boolean は成否【推測】。
      // 書き込み後に store が変更を通知するので、購読中のコンポーネントは再描画される。
      setSetting: (
        scope: LoadableSettingScope,
        key: string,
        value: unknown,
      ) => store.setValue(scope, key, value),
    }),
    [settings, store],
  );
};
