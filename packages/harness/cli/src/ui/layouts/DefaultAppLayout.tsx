/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { MainContent } from '../components/MainContent.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { useFlickerDetector } from '../hooks/useFlickerDetector.js';
import { useAlternateBuffer } from '../hooks/useAlternateBuffer.js';
import { QuittingDisplay } from '../components/QuittingDisplay.js';
import { theme } from '../semantic-colors.js';
import { Command } from '../key/keyBindings.js';
import { formatCommand } from '../key/keybindingUtils.js';
import { useI18nService } from '../i18n/index.js';
import {
  DialogContextBridge,
  MainControls,
} from '../components/MainControls.js';

// 【補足】このファイルの役割: 対話モード（TUI）のメイン画面の骨組みを組み立てる React コンポーネント。
// ui/App.tsx から描画され、次のどれを表示するかを UIState（UIStateContext）に応じて切り替える。
// 1. 全画面ダイアログ（fullScreenDialog）があれば、それだけを表示する。
// 2. それ以外は会話履歴（MainContent）の下に、
//    終了中のメッセージ（QuittingDisplay）／トランスクリプト表示中の案内／通常の入力欄など（MainControls）のいずれかを置く。
// 描画には Ink（React でターミナル UI を作るライブラリ。<Box> は flexbox レイアウトの箱、<Text> は文字列）を使う。

// 【補足】モジュール読み込み時に 1 回だけ計算する（ユーザー設定ではなく既定の割り当てから求めた表示文字列）。
const transcriptToggleKey = formatCommand(Command.SHOW_MORE_LINES);

export const DefaultAppLayout: React.FC = () => {
  const uiState = useUIState();
  const i18n = useI18nService();
  const isAlternateBuffer = useAlternateBuffer();

  // 【補足】useFlickerDetector は描画結果が端末の高さを超えて画面がちらつく状態を検出するフック【推測】。
  // rootUiRef はルートの <Box> への参照（ref）で、描画後の実際の高さを測るのに使われる。
  const { rootUiRef, terminalHeight } = uiState;
  useFlickerDetector(rootUiRef, terminalHeight);

  // Full-screen dialog mode: replaces the entire layout.
  // No height constraint — content flows into native terminal scrollback.
  // Used by /diff file detail view to allow unlimited-height diff rendering.
  // 全画面ダイアログではレイアウト全体を差し替える。
  // 高さを制限せず、内容を端末本来のスクロール履歴に流す。
  // /diff のファイル詳細画面で高さの制限なく差分を表示するために使う。
  if (uiState.fullScreenDialog && !uiState.quittingMessages) {
    return (
      <Box
        flexDirection="column"
        width={uiState.terminalWidth}
        flexShrink={0}
        flexGrow={0}
        ref={uiState.rootUiRef}
      >
        <DialogContextBridge>{uiState.fullScreenDialog}</DialogContextBridge>
      </Box>
    );
  }

  // If in alternate buffer mode, need to leave room to draw the scrollbar on
  // the right side of the terminal.
  // 代替画面バッファを使うときは、端末の右側にスクロールバーを描画する余白を確保する。
  // 【補足】代替画面バッファ（alternate buffer）は vim や less のように、通常のスクロール履歴とは別の画面を使うモード。
  // そのモードでは高さを端末の高さに固定し、そうでなければ高さを指定せず（undefined）内容に合わせて伸ばす。
  // 下部の三項演算子の連鎖は「終了中 → 終了メッセージ、トランスクリプト表示中 → 案内文、それ以外 → 入力欄など」の if-else と同じ。
  return (
    <Box
      flexDirection="column"
      width={uiState.terminalWidth}
      height={isAlternateBuffer ? terminalHeight : undefined}
      paddingBottom={isAlternateBuffer ? 1 : undefined}
      flexShrink={0}
      flexGrow={0}
      ref={uiState.rootUiRef}
    >
      <MainContent />

      {uiState.quittingMessages ? (
        <QuittingDisplay />
      ) : uiState.conversationScreen === 'transcript' ? (
        <Box paddingX={1} marginTop={1}>
          <Text color={theme.text.secondary}>
            {i18n.get('status.transcript.showing', {
              shortcut: transcriptToggleKey,
            })}
          </Text>
        </Box>
      ) : (
        <MainControls uiState={uiState} />
      )}
    </Box>
  );
};
