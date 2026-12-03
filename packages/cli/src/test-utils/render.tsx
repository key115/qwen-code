/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import type React from 'react';
import type { Config } from '@qwen-code/qwen-code-core';
import { LoadedSettings } from '../config/settings.js';
import { KeypressProvider } from '../ui/contexts/KeypressContext.js';
import { SettingsContext } from '../ui/contexts/SettingsContext.js';
import { ShellFocusContext } from '../ui/contexts/ShellFocusContext.js';
import { ConfigContext } from '../ui/contexts/ConfigContext.js';

// 【補足】このファイルの役割: Ink（端末向け React レンダラー）のコンポーネントをテストで描画する際に、
// アプリ本体と同じ Context Provider 群（設定・Config・シェルフォーカス・キー入力）で包むヘルパー。
// コンポーネントの多くは useSettings() や useKeypress() などで Context を参照するため、Provider が無いと
// 描画時に例外になる。主な利用元: packages/cli/src/ui/components/shared/RadioButtonSelect.test.tsx など。

// 【補足】空の設定 4 階層（system defaults・user・workspace・system など）で作った既定の LoadedSettings。
// 第 5 引数 true はワークスペースを信頼済み（trusted）として扱う指定。
const mockSettings = new LoadedSettings(
  { path: '', settings: {}, originalSettings: {} },
  { path: '', settings: {}, originalSettings: {} },
  { path: '', settings: {}, originalSettings: {} },
  { path: '', settings: {}, originalSettings: {} },
  true,
  new Set(),
);

// 【補足】Provider に渡す値の上書きオプション。省略時は shellFocus=true、settings=mockSettings、config=undefined。
export interface RenderWithProvidersOptions {
  shellFocus?: boolean;
  settings?: LoadedSettings;
  config?: Config;
}

/**
 * Wraps a tree in the shared provider stack without rendering it. Use this
 * to rebuild the exact same root structure for `rerender()` calls, so the
 * reconciler updates the mounted tree in place instead of remounting.
 *
 * 日本語
 * ツリーを共通の Provider 群で包むだけで、描画はしない。`rerender()` を呼ぶときに全く同じルート構造を
 * 組み立て直すために使う。そうすれば React の reconciler（差分更新の仕組み）はマウント済みのツリーを
 * その場で更新し、再マウント（state のリセット）をしない。
 */
export const withProviders = (
  component: React.ReactElement,
  {
    shellFocus = true,
    settings = mockSettings,
    config = undefined,
  }: RenderWithProvidersOptions = {},
): React.ReactElement => (
  <SettingsContext.Provider value={settings}>
    <ConfigContext.Provider value={config}>
      <ShellFocusContext.Provider value={shellFocus}>
        <KeypressProvider kittyProtocolEnabled={true}>
          {component}
        </KeypressProvider>
      </ShellFocusContext.Provider>
    </ConfigContext.Provider>
  </SettingsContext.Provider>
);

// 【補足】withProviders() で包んだうえで ink-testing-library の render() で描画する。
// 戻り値の lastFrame() で描画結果の文字列、stdin.write() でキー入力の送信ができる。
export const renderWithProviders = (
  component: React.ReactElement,
  options: RenderWithProvidersOptions = {},
): ReturnType<typeof render> => render(withProviders(component, options));
