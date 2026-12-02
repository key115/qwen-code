/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text, useIsScreenReaderEnabled, type DOMElement } from 'ink';
import { useCallback, useRef, useState, type RefObject } from 'react';
import { LoadingIndicator } from './LoadingIndicator.js';
import { InputPrompt } from './InputPrompt.js';
import { Footer } from './Footer.js';
import { QueuedMessageDisplay } from './QueuedMessageDisplay.js';
import { KeyboardShortcuts } from './KeyboardShortcuts.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { useUIActions } from '../contexts/UIActionsContext.js';
import { useVimModeState } from '../contexts/VimModeContext.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { theme } from '../semantic-colors.js';
import { StreamingState } from '../types.js';
import { FeedbackDialog } from '../FeedbackDialog.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { useModBand } from '../hooks/use-mod-band.js';
import { ModBand } from './ModBand.js';
import { modBandMaxRows } from '../utils/mod-band-tree.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: 画面下部の「入力エリア」全体を組み立てるコンポーネント。上から順に
//   1. LoadingIndicator（LLM 応答中のスピナー・経過時間・トークン数）
//   2. QueuedMessageDisplay（応答中に送信待ちキューに積まれたユーザーメッセージ）
//   3. FeedbackDialog（フィードバック入力）と ModBand（Mod の `ui.render` フックが入力欄の上に描く帯状の表示）
//   4. InputPrompt（ユーザーのプロンプト入力欄）
//   5. KeyboardShortcuts か Footer（どちらか一方だけを表示する排他領域）
// を配置する。状態は UIStateContext、操作は UIActionsContext（AppContainer.tsx が提供）から受け取る。
// 主な呼び出し元: layouts/DefaultAppLayout.tsx、layouts/ScreenReaderAppLayout.tsx。

interface ComposerProps {
  footerRef?: RefObject<DOMElement | null>;
}

export const Composer = ({ footerRef }: ComposerProps) => {
  const config = useConfig();
  const isScreenReaderEnabled = useIsScreenReaderEnabled();
  const uiState = useUIState();
  const subscriptionActive =
    config.getAuthType() === AuthType.QWEN_SUBSCRIPTION;
  const uiActions = useUIActions();
  const { vimEnabled } = useVimModeState();
  const modBand = useModBand(config);

  // 【補足】オブジェクトの分割代入で uiState から必要なプロパティだけを取り出している。
  const {
    showAutoAcceptIndicator,
    streamingResponseLengthRef,
    isReceivingContent,
    responseCandidateTokens,
    taskStartTokens,
    taskStartStreamingChars,
  } = uiState;

  // Real-time token animation is performed inside LoadingIndicator itself, so
  // the 100ms polling only re-renders that one component — keeping InputPrompt
  // and Footer static avoids terminal flicker during streaming.
  //
  // 日本語
  // リアルタイムのトークン数アニメーションは LoadingIndicator 自身の内部で行うので、
  // 100ms ごとのポーリングで再描画されるのはそのコンポーネントだけになる。InputPrompt と Footer を
  // 静的に保つことで、ストリーミング中の端末のちらつきを防ぐ。
  const isStreaming =
    uiState.streamingState === StreamingState.Responding ||
    uiState.streamingState === StreamingState.WaitingForConfirmation;
  // `isStreaming` covers Responding|WaitingForConfirmation, but we only
  // suppress during Responding (active token output). A confirmation prompt
  // must remain visible regardless of width. Drop the redundant `isStreaming`
  // guard so future expansions of `isStreaming` don't silently widen suppression.
  //
  // 日本語
  // `isStreaming` は Responding（応答中）と WaitingForConfirmation（確認待ち）の両方を含むが、
  // 抑制するのは Responding（トークン出力中）の間だけ。確認プロンプトは幅に関係なく見えていなければならない。
  // 冗長な `isStreaming` 条件はあえて外し、将来 `isStreaming` の範囲が広がっても抑制範囲が黙って広がらないようにする。
  // 【補足】幅 30 桁以下の極端に狭い端末では、スピナー等の 1 行がレイアウトを崩すため下部の表示を隠す。
  const suppressBottomLoadingIndicator =
    uiState.streamingState === StreamingState.Responding &&
    uiState.terminalWidth <= 30;

  // State for keyboard shortcuts display toggle
  // キーボードショートカット一覧の表示 ON/OFF 状態（空の入力欄で '?' を押すと切り替わる。InputPrompt.tsx 参照）
  const [showShortcuts, setShowShortcuts] = useState(false);
  const handleToggleShortcuts = useCallback(() => {
    setShowShortcuts((prev) => !prev);
  }, []);

  // State for autocomplete-dropdown visibility (narrow signal). Drives the
  // Footer / KeyboardShortcuts hide-when-dropdown-visible logic below; kept
  // local to Composer because nothing outside this component needs the
  // narrow signal.
  //
  // 日本語
  // 補完ドロップダウンが表示中かどうかの状態（狭い意味のシグナル）。下にある
  // 「ドロップダウン表示中は Footer / KeyboardShortcuts を隠す」ロジックを駆動する。
  // この狭いシグナルを必要とするのは Composer の外には無いので、Composer のローカル状態にしている。
  // 【補足】clipboardUnavailableShownRef は「クリップボードが使えない」旨の通知を一度だけ出すためのフラグ。
  const [showSuggestions, setShowSuggestions] = useState(false);
  const clipboardUnavailableShownRef = useRef(false);

  // Broad signal — any input-area Tab consumer. Forwarded to AppContainer
  // via UIActionsContext so useAutoAcceptIndicator's `shouldBlockTab` can
  // suppress the Windows-only bare-Tab approval-mode fallback. See #4171.
  //
  // 日本語
  // 広い意味のシグナル — 入力エリアで Tab を使うもの（補完など）が何か一つでも有効か。
  // UIActionsContext 経由で AppContainer に転送され、useAutoAcceptIndicator の `shouldBlockTab` が
  // Windows 限定の「修飾キーなし Tab で承認モードを切り替える」フォールバックを抑止するのに使う。#4171 参照。
  const handleTabConsumerChange = useCallback(
    (active: boolean) => {
      uiActions.onTabConsumerChange(active);
    },
    [uiActions],
  );

  // 【補足】JSX 内の既存コメントの訳:
  // (1) 狭い端末向けのフォールバック: フルの LoadingIndicator を抑制している間（30 桁以下で応答中）も、
  //     最小限の `esc to cancel`（Esc でキャンセル）ヒントだけは出し、極端に狭い端末のユーザーでも
  //     長時間の呼び出し中にキャンセル手段が分かるようにする。タイマー・スピナー・フレーズのフル UI は
  //     レイアウト崩れを避けるため抑制したまま。
  // (2) 排他領域: 一度に表示されるのは 1 つのコンポーネントだけ。
  // (3) 確認ダイアログ（例: ask_user_question）が有効な間はフッターを隠す。
  // (4) フッターは useConfigInitMessage の唯一の本番利用者で、このフックは初期化が保留中の間だけ
  //     メッセージを返す。そのため初期化中の時間帯にもフッターをマウントしないと、起動時に進捗が一切
  //     表示されない。InputPrompt は isInputActive だけで表示を制御したままにする。
  // 【補足】placeholder は vim モード有無・サブスクリプション利用有無で文言を変えている。
  return (
    <Box flexDirection="column" marginTop={1}>
      {!uiState.embeddedShellFocused && !suppressBottomLoadingIndicator && (
        <LoadingIndicator
          currentLoadingPhrase={uiState.currentLoadingPhrase}
          elapsedTime={uiState.elapsedTime}
          showCancelHint={!uiState.commandCancellationBlocked}
          candidatesTokens={responseCandidateTokens}
          taskStartTokens={taskStartTokens}
          taskStartStreamingChars={taskStartStreamingChars}
          streamingCharsRef={streamingResponseLengthRef}
          isStreaming={isStreaming}
          showResponseTokensPerSecond={config.getShowResponseTokensPerSecond()}
          isReceivingContent={isReceivingContent}
        />
      )}
      {/*
       * Narrow-terminal fallback: when the full LoadingIndicator is suppressed
       * (≤30 cols, actively Responding) we still surface a minimal `esc to
       * cancel` hint so users on ultra-narrow terminals retain the cancel
       * affordance during long-running calls. The full timer/spinner/phrase
       * UI is still suppressed to avoid layout breakage.
       */}
      {!uiState.embeddedShellFocused &&
        suppressBottomLoadingIndicator &&
        !uiState.commandCancellationBlocked && (
          <Box paddingLeft={2}>
            <Text color={theme.text.secondary}>({t('Esc to cancel')})</Text>
          </Box>
        )}

      <QueuedMessageDisplay messageQueue={uiState.messageQueue} />

      {uiState.isFeedbackDialogOpen && <FeedbackDialog />}

      {uiState.isInputActive && (
        <ModBand
          band={modBand}
          maxRows={modBandMaxRows(uiState.terminalHeight)}
        />
      )}

      {uiState.isInputActive && (
        <InputPrompt
          buffer={uiState.buffer}
          pendingPastes={uiState.pendingPastes}
          onPendingPastesChange={uiActions.setPendingPastes}
          inputWidth={uiState.inputWidth}
          suggestionsWidth={uiState.suggestionsWidth}
          onSubmit={uiActions.handleFinalSubmit}
          userMessages={uiState.userMessages}
          onClearScreen={uiActions.handleClearScreen}
          config={config}
          slashCommands={uiState.slashCommands}
          commandContext={uiState.commandContext}
          recentSlashCommands={uiState.recentSlashCommands}
          shellModeActive={uiState.shellModeActive}
          setShellModeActive={uiActions.setShellModeActive}
          approvalMode={showAutoAcceptIndicator}
          onEscapePromptChange={uiActions.onEscapePromptChange}
          onToggleShortcuts={handleToggleShortcuts}
          showShortcuts={showShortcuts}
          onSuggestionsVisibilityChange={setShowSuggestions}
          onTabConsumerChange={handleTabConsumerChange}
          focus={true}
          vimHandleInput={uiActions.vimHandleInput}
          isEmbeddedShellFocused={uiState.embeddedShellFocused}
          placeholder={
            vimEnabled
              ? '  ' + t("Press 'i' for INSERT mode and 'Esc' for NORMAL mode.")
              : '  ' +
                t(
                  subscriptionActive
                    ? 'Type your request, or /usage'
                    : 'Type your message or @path/to/file',
                )
          }
          promptSuggestion={uiState.promptSuggestion}
          onPromptSuggestionDismiss={uiState.abortPromptSuggestion}
          clipboardUnavailableShownRef={clipboardUnavailableShownRef}
          voiceMicWarnedStatusRef={uiState.voiceMicWarnedStatusRef}
        />
      )}

      {/* Exclusive area: only one component visible at a time */}
      {/* Hide footer when a confirmation dialog (e.g. ask_user_question) is active */}
      {/* The footer is the only production consumer of useConfigInitMessage,
          which returns a message exactly while initialization is pending — so
          it has to mount on that window too, or startup shows no progress at
          all. InputPrompt stays gated on isInputActive alone. */}
      {(uiState.isInputActive || !uiState.isConfigInitialized) &&
        !showSuggestions &&
        (showShortcuts ? (
          <KeyboardShortcuts />
        ) : (
          !isScreenReaderEnabled && <Footer containerRef={footerRef} />
        ))}
    </Box>
  );
};
