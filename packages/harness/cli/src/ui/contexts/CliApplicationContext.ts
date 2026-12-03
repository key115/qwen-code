/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext } from 'react';
import type { BuiltinPluginContributions, QueryEventRuntime } from '@qwen-code/core';
import type { LocalSessionHandle } from '../../session/localSession.js';

// 【補足】このファイルの役割: TUI（UI 層）から、その外側にある「CLI アプリケーション本体」の機能を
// 借りるための窓口インターフェース CliApplicationView を Context で配る。
// 主な利用箇所: ui/AppContainer.tsx、ui/components/AppHeader.tsx、hooks/useLocalTuiSessionOrchestrator.ts が
// useCliApplication() で取得する。Provider が無い環境（テスト等）では undefined になるので、呼び出し側で考慮する。

/** UI 交付当前会话并借用应用展示能力，不接管应用初始化和关闭。 */
// （上の中国語コメントの訳）UI は現在のセッションを引き渡し、アプリの表示機能を借りるだけで、
// アプリの初期化や終了処理は引き受けない。
// 【補足】各メソッド: getCliDisplayName() は表示用の CLI 名、getAppPlugins() は組み込みプラグインが提供する機能群、
// getQueryEventRuntime() はクエリイベント処理用ランタイム、bindLocalSession() はローカルセッションを
// アプリ側に結び付け、解除用の関数を返す。名前の後ろに `?` が付くメソッドは実装が任意（存在しない場合がある）。
export interface CliApplicationView {
  getCliDisplayName(): string;
  getAppPlugins(): BuiltinPluginContributions;
  getQueryEventRuntime?(): QueryEventRuntime;
  bindLocalSession?(session: LocalSessionHandle): () => void;
}
export const CliApplicationContext = createContext<
  CliApplicationView | undefined
>(undefined);
export const useCliApplication = () => useContext(CliApplicationContext);
