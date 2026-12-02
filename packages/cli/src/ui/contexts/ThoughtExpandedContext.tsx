/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルの「思考（thinking）」ブロックの展開／折りたたみ状態を共有する Context。
// - 提供側: ui/AppContainer.tsx が <ThoughtExpandedProvider value={thoughtExpandedValue}> で配る。
// - 利用側: components/MainContent.tsx、components/HistoryItemDisplay.tsx、
//   components/agent-view/AgentChatContent.tsx。
// 全体トグル（allExpanded）と、個別にクリックで展開した思考の ID 集合（expandedHeadIds）の 2 段構え。

import { createContext, useContext } from 'react';

export interface ThoughtExpandedValue {
  /**
   * Ctrl+O / Alt+T global toggle. Despite the name this is the app-wide
   * full-detail switch: it force-expands every thinking block AND every tool
   * group (untruncating tool results), not thinking alone. `MainContent` reads
   * it and forwards it to each `HistoryItemDisplay` as `fullDetail`.
   *
   * 日本語
   * Ctrl+O / Alt+T によるグローバルなトグル。名前に反して、これはアプリ全体の「詳細表示」スイッチで、
   * 思考だけでなく、すべての思考ブロック「および」すべてのツールグループ（ツール結果の切り詰めを解除）
   * を強制的に展開する。`MainContent` がこれを読み、各 `HistoryItemDisplay` に `fullDetail` として渡す。
   */
  allExpanded: boolean;
  /**
   * Head ids of thoughts the user expanded individually (by clicking the
   * collapsed line in VP mode). A "thought" is one `gemini_thought` head item
   * plus its trailing `gemini_thought_content` continuations; all of them key
   * off the head id so a single click expands the whole group.
   *
   * 日本語
   * ユーザーが個別に展開した思考の先頭（head）ID の集合（VP モードで折りたたまれた行をクリックして展開）。
   * 1 つの「思考」は、先頭の `gemini_thought` 項目 1 つと、それに続く `gemini_thought_content` の
   * 継続項目群から成る。これらはすべて先頭 ID をキーにするため、1 回のクリックでグループ全体が展開される。
   */
  expandedHeadIds: ReadonlySet<number>;
  /** Toggle the per-thought expansion for a head id. （先頭 ID に対応する思考の個別展開を切り替える。） */
  toggle: (headId: number) => void;
}

// 【補足】既定値用の空集合。毎回 new Set() すると参照が変わり再レンダリングを招くため定数化している。
const EMPTY_IDS: ReadonlySet<number> = new Set<number>();

const ThoughtExpandedContext = createContext<ThoughtExpandedValue>({
  allExpanded: false,
  expandedHeadIds: EMPTY_IDS,
  toggle: () => {},
});

export const useThoughtExpanded = (): ThoughtExpandedValue =>
  useContext(ThoughtExpandedContext);

export const ThoughtExpandedProvider = ThoughtExpandedContext.Provider;
