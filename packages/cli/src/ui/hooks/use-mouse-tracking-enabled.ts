/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext } from 'react';
import { SettingsContext } from '../contexts/SettingsContext.js';

// 【補足】このファイルの役割: 設定 `ui.mouseTracking` を読み、端末内マウス操作を有効にするかを返す。
// 主な呼び出し元: packages/cli/src/ui/hooks/useMouseEvents.ts、
// packages/cli/src/ui/components/InputPrompt.tsx、HistoryItemDisplay.tsx、shared/BaseSelectionList.tsx。

/**
 * Whether in-app SGR mouse tracking is on (`ui.mouseTracking`, default true).
 * Reads the raw context, not the throwing useSettings, so callers still render
 * outside a SettingsProvider (e.g. unit tests). Shared by the useMouseEvents
 * gate and the mouse-dependent affordances so they cannot drift apart.
 *
 * 日本語
 * アプリ内の SGR マウストラッキング（端末のマウスイベント報告方式）が有効か（`ui.mouseTracking`、既定 true）。
 * 例外を投げる useSettings ではなく生のコンテキストを読むため、SettingsProvider の外
 * （単体テストなど）でも呼び出し側はレンダリングできる。useMouseEvents の有効判定と、
 * マウスに依存する UI 要素の両方で共有し、判定がずれないようにしている。
 *
 * 【補足】`!== false` としているため、未設定（undefined）でも true（既定で有効）になる。
 */
export function useMouseTrackingEnabled(): boolean {
  return useContext(SettingsContext)?.merged.ui?.mouseTracking !== false;
}
