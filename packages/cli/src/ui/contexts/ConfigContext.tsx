/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: core の Config（CLI 全体の設定・サービスへの入口となるオブジェクト）を
// UI コンポーネントツリーに配る React Context と、それを取り出すフック useConfig() を定義する。
// - 値は ui/AppContainer.tsx で ConfigContext.Provider に設定される
//   （components/StandaloneSessionPicker.tsx ではプレビュー用のスタブを渡している）。
// - useConfig() をプロバイダー外で呼ぶと例外を投げるので、Config が必ず存在する前提で使える。
import React, { useContext } from 'react';
import { type Config } from '@qwen-code/qwen-code-core';

export const ConfigContext = React.createContext<Config | undefined>(undefined);

export const useConfig = () => {
  const context = useContext(ConfigContext);
  if (context === undefined) {
    throw new Error('useConfig must be used within a ConfigProvider');
  }
  return context;
};
