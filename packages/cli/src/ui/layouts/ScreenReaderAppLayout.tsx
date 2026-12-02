/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box } from 'ink';
import { Notifications } from '../components/Notifications.js';
import { UpdateNotification } from '../components/UpdateNotification.js';
import { MainContent } from '../components/MainContent.js';
import { DialogManager } from '../components/DialogManager.js';
import { Composer } from '../components/Composer.js';
import { Footer } from '../components/Footer.js';
import { ExitWarning } from '../components/ExitWarning.js';
import { StickyTodoList } from '../components/StickyTodoList.js';
import { BtwMessage } from '../components/messages/BtwMessage.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { StreamingState } from '../types.js';
import { getStickyTodoMaxVisibleItemsForMode } from '../utils/todoSnapshot.js';
import { getDialogMaxHeight } from '../utils/layoutUtils.js';

// 【補足】このファイルの役割: スクリーンリーダー（読み上げソフト）利用時の簡素な TUI レイアウト。
// packages/cli/src/ui/App.tsx がスクリーンリーダーモードのときに DefaultAppLayout の代わりに描画する。
// DefaultAppLayout との違い:
//   - Footer と Notifications を上部に置き、読み上げ順で状態が先に伝わるようにしている【推測】
//   - エージェントタブ、LiveAgentPanel、コンテキストメニュー、スクロール制御を持たない
//   - 幅 90%・高さ 100% の固定レイアウトで、会話履歴は flexGrow で残り領域を使う

export const ScreenReaderAppLayout: React.FC = () => {
  const uiState = useUIState();
  const stickyTodoWidth = Math.min(uiState.mainAreaWidth, 64);
  const stickyTodoMaxVisibleItems = getStickyTodoMaxVisibleItemsForMode(
    uiState.terminalHeight,
    uiState.useTerminalBuffer,
  );
  const dialogMaxHeight = getDialogMaxHeight(
    uiState.terminalHeight,
    uiState.staticExtraHeight,
  );
  const constrainDialogHeight =
    uiState.constrainHeight &&
    !uiState.auth.isAuthDialogOpen &&
    !uiState.auth.authError;
  // 【補足】認証ダイアログ表示中・認証エラー時はダイアログの高さを制限しない（DefaultAppLayout と同じ判定）。
  const dialogHeight = constrainDialogHeight ? dialogMaxHeight : undefined;
  // 【補足】TODO リストを画面に固定表示する条件: TODO があり、ダイアログもフィードバック
  // ダイアログも閉じていて、モデルが応答中（Responding）のときだけ。
  const shouldShowStickyTodos =
    uiState.stickyTodos !== null &&
    !uiState.dialogsVisible &&
    !uiState.isFeedbackDialogOpen &&
    uiState.streamingState === StreamingState.Responding;

  return (
    <Box flexDirection="column" width="90%" height="100%">
      {!uiState.dialogsVisible && uiState.updateInfo && (
        <UpdateNotification message={uiState.updateInfo.message} />
      )}
      <Notifications />
      <Footer />
      <Box flexGrow={1} overflow="hidden">
        <MainContent />
      </Box>

      {uiState.dialogsVisible ? (
        <Box
          marginX={2}
          flexDirection="column"
          width={uiState.mainAreaWidth}
          height={dialogHeight}
          overflow={constrainDialogHeight ? 'hidden' : undefined}
        >
          <DialogManager
            terminalWidth={uiState.terminalWidth}
            addItem={uiState.historyManager.addItem}
          />
        </Box>
      ) : (
        <>
          {shouldShowStickyTodos && (
            <StickyTodoList
              todos={uiState.stickyTodos!}
              width={stickyTodoWidth}
              maxVisibleItems={stickyTodoMaxVisibleItems}
            />
          )}
          {uiState.btwItem && (
            <Box marginX={2} width={uiState.mainAreaWidth}>
              <BtwMessage
                btw={uiState.btwItem.btw}
                containerWidth={uiState.mainAreaWidth}
              />
            </Box>
          )}
          <Composer />
        </>
      )}

      <ExitWarning />
    </Box>
  );
};
