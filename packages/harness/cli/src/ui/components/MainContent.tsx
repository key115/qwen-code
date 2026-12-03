/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 画面上部の「会話履歴エリア」（ヘッダー → 過去のやり取り → 生成中の項目）を描く。
// 呼び出し元は layouts/DefaultAppLayout.tsx。表示データの準備（履歴の分割、仮想リスト用データ、
// 高さ見積もりなど）はすべて hooks/useConversationContent.tsx が行い、ここは画面モードに応じて
// 描き方を選ぶだけに徹している。描き分けは次の 4 通り（上から順に判定）:
// 1. サブエージェントの会話ログを閲覧中 → AgentTranscriptView
// 2. 設定の初期化が終わっていない → ヘッダーのみ（代替バッファ系なら何も描かない）
// 3. 代替画面バッファ / 端末バッファモード → ScrollableList（仮想スクロール。見えている範囲だけ描画）
// 4. 通常モード → 履歴をそのまま並べ、古い部分は端末のスクロールバックに流す
import { memo, useCallback, type ReactNode } from 'react';
import { Box } from 'ink';
import { useConversationContent } from '../hooks/useConversationContent.js';
import { AppHeader } from './AppHeader.js';
import { McpAuthHeaderNotice } from './McpAuthHeaderNotice.js';
import { useAppContext } from '../contexts/AppContext.js';
import { ScrollableList } from './shared/ScrollableList.js';
import { SCROLL_TO_ITEM_END } from './shared/VirtualizedList.js';
import { AgentTranscriptView } from './AgentTranscriptView.js';
import { FoldStateProvider } from '../contexts/FoldStateContext.js';
import { FoldLevel } from '../constants/messageLayout.js';

// 【補足】memo は props が変わらない限り再描画をスキップする React の最適化。ヘッダーは毎回描き直す必要がない。
const MemoizedAppHeader = memo(AppHeader);

const MainContentComponent = () => {
  const { version } = useAppContext();
  const content = useConversationContent();
  const {
    uiState,
    mainAreaWidth,
    staticAreaMaxItemHeight,
    isDetailedTranscript,
    isAlternateBufferOrTerminalBuffer,
    useTerminalBuffer,
    isAlternateBuffer,
    scrollableListRef,
    virtualizedData,
    staticHistoryItems,
    lastResponseHistoryItems,
    pendingItems,
    estimatedItemHeight,
    keyExtractor,
    isStaticItem,
    shouldRenderAgentTranscript,
    viewedAgentTask,
  } = content;
  // 【補足】ScrollableList の 1 項目を描く関数。項目の種類は 3 つ:
  // 'header'（ロゴ＋MCP 認証の案内）/ 'history'（確定済みの履歴 1 件）/ それ以外＝生成中の項目（pendingItems）。
  const renderItem = useCallback(
    ({ item }: { item: (typeof virtualizedData)[number] }) => {
      if (item.type === 'header') {
        return (
          <Box flexDirection="column">
            <MemoizedAppHeader
              key="app-header"
              version={version}
              showDetails={uiState.cleanUiDetailsVisible}
            />
            <McpAuthHeaderNotice message={uiState.mcpAuthNotice} />
          </Box>
        );
      }
      return item.type === 'history' ? item.element : pendingItems;
    },
    [
      version,
      uiState.cleanUiDetailsVisible,
      uiState.mcpAuthNotice,
      pendingItems,
    ],
  );
  // 【補足】詳細表示モード（isDetailedTranscript）では、折りたたみ状態を「すべて展開」にした
  // FoldStateProvider で包み、ツール出力などを省略せずに見せる。
  const renderForConversationScreen = (node: ReactNode) =>
    isDetailedTranscript ? (
      <FoldStateProvider initialFoldLevel={FoldLevel.FullyExpanded}>
        {node}
      </FoldStateProvider>
    ) : (
      node
    );
  if (shouldRenderAgentTranscript && viewedAgentTask) {
    return renderForConversationScreen(
      <AgentTranscriptView
        task={viewedAgentTask}
        terminalWidth={mainAreaWidth}
        availableTerminalHeight={
          uiState.constrainHeight && !isDetailedTranscript
            ? staticAreaMaxItemHeight
            : undefined
        }
      />,
    );
  }
  if (!uiState.isConfigInitialized) {
    return renderForConversationScreen(
      isAlternateBufferOrTerminalBuffer ? null : (
        <>
          <Box flexDirection="column" key={uiState.conversationKey}>
            <MemoizedAppHeader key="app-header" version={version} />
          </Box>
        </>
      ),
    );
  }
  if (isAlternateBufferOrTerminalBuffer) {
    return renderForConversationScreen(
      <ScrollableList
        ref={scrollableListRef}
        hasFocus={!uiState.isEditorDialogOpen}
        keyboardContext="Chat"
        width={uiState.terminalWidth}
        data={virtualizedData}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={SCROLL_TO_ITEM_END}
        initialScrollOffsetInIndex={SCROLL_TO_ITEM_END}
        renderStatic={useTerminalBuffer}
        isStaticItem={useTerminalBuffer ? isStaticItem : undefined}
        overflowToBackbuffer={useTerminalBuffer && !isAlternateBuffer}
        scrollbar={isAlternateBuffer}
      />,
    );
  }
  // 【補足】通常モード。staticHistoryItems は最後のユーザー入力まで、lastResponseHistoryItems はその後の
  // 応答部分（hooks/useConversationContent.tsx で分割）。key={conversationKey} を変えると（/clear など）
  // 履歴ブロック全体が作り直される。
  return renderForConversationScreen(
    <>
      <Box flexDirection="column" key={uiState.conversationKey}>
        <MemoizedAppHeader key="app-header" version={version} />
        <McpAuthHeaderNotice message={uiState.mcpAuthNotice} />
        {staticHistoryItems}
        {lastResponseHistoryItems}
      </Box>
      {pendingItems}
    </>,
  );
};
MainContentComponent.displayName = 'MainContent';
export const MainContent = memo(MainContentComponent);
