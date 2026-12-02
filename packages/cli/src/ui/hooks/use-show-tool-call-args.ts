/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext } from 'react';
import { SettingsContext } from '../contexts/SettingsContext.js';

// 【補足】このファイルの役割: 設定 `ui.showToolCallArgs` を読み、ツール呼び出しの引数を
// 詳細表示するかを返すフック。主な呼び出し元: packages/cli/src/ui/components/messages/ToolGroupMessage.tsx。

/**
 * Whether tool calls render verbosely: one row per call with its full raw
 * arguments inline (`ui.showToolCallArgs`, default false).
 *
 * Two decision points share this flag and must not drift apart:
 * 1. `ToolGroupMessage` — folds it into `forceExpandAll`, so read/search/list
 *    batches stop collapsing into a `Read 3 files` summary line.
 * 2. `ToolMessage` — renders the args row under the tool header.
 *
 * Reads the raw context, not the throwing `useSettings`, so the tool renderers
 * still mount outside a SettingsProvider (e.g. unit tests) — mirrors
 * `useMouseTrackingEnabled`.
 *
 * 日本語
 * ツール呼び出しを詳細表示するか（呼び出し 1 件につき 1 行、生の引数をすべてインライン表示）。
 * 設定は `ui.showToolCallArgs`、既定 false。
 *
 * このフラグを使う判定箇所は 2 つあり、両者がずれてはならない:
 * 1. `ToolGroupMessage` — `forceExpandAll` に組み込み、read/search/list のまとまりが
 *    `Read 3 files` のような要約 1 行に折りたたまれないようにする。
 * 2. `ToolMessage` — ツールのヘッダーの下に引数の行を描画する。
 *
 * 例外を投げる `useSettings` ではなく生のコンテキストを読むので、SettingsProvider の外
 * （単体テストなど）でもツールの描画コンポーネントはマウントできる。`useMouseTrackingEnabled` と同じ方針。
 *
 * 【補足】`=== true` で判定しているため、未設定（undefined）なら false（簡潔表示）になる。
 */
export function useShowToolCallArgs(): boolean {
  return useContext(SettingsContext)?.merged.ui?.showToolCallArgs === true;
}
