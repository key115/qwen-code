/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useEffect, useMemo, useRef } from 'react';
import { Box, type DOMElement } from 'ink';
import { MainContent } from '../components/MainContent.js';
import {
  ScrollContext,
  type ScrollActions,
} from '../contexts/ScrollContext.js';
import { UpdateNotification } from '../components/UpdateNotification.js';
import { DialogManager } from '../components/DialogManager.js';
import { Composer } from '../components/Composer.js';
import { ExitWarning } from '../components/ExitWarning.js';
import { StickyTodoList } from '../components/StickyTodoList.js';
import { BtwMessage } from '../components/messages/BtwMessage.js';
import { AgentTabBar } from '../components/agent-view/AgentTabBar.js';
import { AgentChatView } from '../components/agent-view/AgentChatView.js';
import { AgentComposer } from '../components/agent-view/AgentComposer.js';
import { LiveAgentPanel } from '../components/background-view/LiveAgentPanel.js';
import { getLiveAgentPanelVpMaxRows } from '../components/background-view/liveAgentPanelVisibility.js';
import { ContextMenuOverlay } from '../context-menu/ContextMenuOverlay.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { useUIActions } from '../contexts/UIActionsContext.js';
import { useAgentViewState } from '../contexts/AgentViewContext.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { StreamingState } from '../types.js';
import { getStickyTodoMaxVisibleItemsForMode } from '../utils/todoSnapshot.js';
import {
  getDialogMaxHeight,
  getBtwAnswerMaxRows,
} from '../utils/layoutUtils.js';

// 【補足】このファイルの役割: 通常（スクリーンリーダー無効時）の Ink TUI 全体レイアウト。
// packages/cli/src/ui/App.tsx が、スクリーンリーダーモードでなければこのコンポーネントを描画する
// （モード時は ./ScreenReaderAppLayout.tsx）。
// 主な構成: 会話履歴（MainContent）→ 入力欄（Composer）またはダイアログ（DialogManager）
// → LiveAgentPanel → エージェントタブバー → 右クリックメニュー。
// インプロセスのサブエージェントのタブが選択されている場合は、AgentChatView/AgentComposer に切り替わる。
// 状態はすべて UIStateContext / AgentViewContext から読み取り、自前の状態はほぼ持たない。

export const DefaultAppLayout: React.FC = () => {
  const uiState = useUIState();
  const footerRef = useRef<DOMElement>(null);
  // 【補足】scrollActionsRef には MainContent が実際のスクロール実装を後から書き込む。
  // 下の useMemo で作る scrollActions は ref 経由で委譲するだけの安定したオブジェクトなので、
  // ScrollContext の値が再描画ごとに変わらず、利用側の不要な再レンダリングを防げる。
  const scrollActionsRef = useRef<ScrollActions | null>(null);
  const scrollActions = useMemo<ScrollActions>(
    () => ({
      scrollBy: (delta: number) => scrollActionsRef.current?.scrollBy(delta),
      hasScrollableTranscript: () =>
        scrollActionsRef.current?.hasScrollableTranscript() ?? false,
    }),
    [],
  );
  const { refreshStatic } = useUIActions();
  const { activeView, agents } = useAgentViewState();
  const { columns: terminalWidth } = useTerminalSize();
  const hasAgents = agents.size > 0;
  // 【補足】activeView は 'main' かエージェント ID。存在しないエージェント ID の場合は
  // メインビューにフォールバックする。
  const isAgentTab = activeView !== 'main' && agents.has(activeView);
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
  // 【補足】認証ダイアログ表示中や認証エラー時は高さを制限しない（undefined）。
  // 認証画面が切り詰められて操作不能になるのを避けるため、と【推測】。
  const dialogHeight = constrainDialogHeight ? dialogMaxHeight : undefined;
  // The /btw answer viewport only exists in VP mode. Its ScrollableList arms
  // SGR mouse tracking (bypassVpGate), which must not happen on the non-VP
  // main screen where the terminal keeps native scrollback — so the row budget
  // stays undefined there and the panel renders the whole answer.
  //
  // 日本語
  // /btw の回答ビューポートは VP モード（端末バッファーを自前管理するモード）にのみ存在する。
  // その ScrollableList は SGR マウストラッキングを有効化する（bypassVpGate）が、端末ネイティブの
  // スクロールバックを保持する非 VP のメイン画面ではそれをしてはならない。そのため非 VP では
  // 行数上限を undefined のままにし、パネルは回答全体を描画する。
  const btwAnswerMaxRows = uiState.useTerminalBuffer
    ? getBtwAnswerMaxRows(uiState.terminalHeight)
    : undefined;
  const shouldShowStickyTodos =
    uiState.stickyTodos !== null &&
    !uiState.dialogsVisible &&
    !uiState.isFeedbackDialogOpen &&
    uiState.streamingState === StreamingState.Responding;

  // Clear terminal on view switch so previous view's <Static> output
  // is removed. refreshStatic clears the terminal and bumps the
  // historyRemountKey so MainContent's <Static> re-renders all items
  // when switching back.
  //
  // 日本語
  // ビュー切替時に端末をクリアし、前のビューの <Static> 出力を消す。
  // refreshStatic は端末をクリアし historyRemountKey を増やすので、
  // メインビューに戻ったとき MainContent の <Static> が全項目を再描画する。
  // 【補足】Ink の <Static> は一度出力した内容を再描画しないため、明示的なクリアが必要。
  const prevViewRef = useRef(activeView);
  useEffect(() => {
    if (prevViewRef.current !== activeView) {
      prevViewRef.current = activeView;
      refreshStatic();
    }
  }, [activeView, refreshStatic]);

  return (
    <Box flexDirection="column" width={terminalWidth}>
      {isAgentTab ? (
        <>
          {/* Agent view: chat history + agent-specific composer
              （エージェントビュー: チャット履歴 + エージェント専用の入力欄） */}
          <AgentChatView agentId={activeView} />
          <Box flexDirection="column" ref={uiState.mainControlsRef}>
            {!uiState.dialogsVisible && uiState.updateInfo && (
              <UpdateNotification message={uiState.updateInfo.message} />
            )}
            <AgentComposer key={activeView} agentId={activeView} />
            <ExitWarning />
          </Box>
        </>
      ) : (
        <ScrollContext.Provider value={scrollActions}>
          {/* Main view: conversation history + main composer / dialogs
              （メインビュー: 会話履歴 + メイン入力欄 / ダイアログ） */}
          <MainContent
            footerRef={footerRef}
            scrollActionsRef={scrollActionsRef}
          />
          <Box flexDirection="column" ref={uiState.mainControlsRef}>
            {!uiState.dialogsVisible && uiState.updateInfo && (
              <UpdateNotification message={uiState.updateInfo.message} />
            )}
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
                      maxAnswerRows={btwAnswerMaxRows}
                    />
                  </Box>
                )}
                <Composer footerRef={footerRef} />
              </>
            )}
            <ExitWarning />
            {/*
              LiveAgentPanel — always-on roster of running subagents,
              anchored beneath the input footer (mirrors Claude Code's
              CoordinatorAgentStatus position). Hidden whenever any
              dialog is open (auth / permission / background tasks /
              etc.) so the modal surface doesn't compete with the
              live roster, and the panel's own internal self-hide
              handles the empty-roster case.

              The panel renders INSIDE `mainControlsRef` so its rows
              are picked up by `measureElement` in `AppContainer`'s
              `controlsHeight` useLayoutEffect — `availableTerminalHeight`
              then subtracts the panel's footprint and pending history
              items in MainContent stop racing it for screen real
              estate. (Pre-fix: the panel rendered outside the ref,
              long Read/Bash output could push the composer + panel
              off-screen — a regression vs PR #3768 which suppressed
              the inline frame in the live phase.)

              Panel uses `terminalWidth`, not `mainAreaWidth` —
              `mainAreaWidth` is hard-capped at 100 cols (intended
              for markdown / code blocks where soft-wrap matters);
              live progress lines have nothing to soft-wrap, so the
              panel wants the full terminal width.

              （LiveAgentPanel — 実行中サブエージェントを常時表示する一覧で、入力フッターの
              下に固定される（Claude Code の CoordinatorAgentStatus の位置にならう）。
              ダイアログ（認証 / 権限確認 / バックグラウンドタスク等）が開いている間は隠し、
              モーダル表示とライブ一覧が競合しないようにする。一覧が空の場合はパネル自身が隠れる。

              パネルは `mainControlsRef` の内側に描画されるので、その行数が `AppContainer` の
              `controlsHeight` を求める useLayoutEffect 内の `measureElement` で計測される。
              これにより `availableTerminalHeight` からパネルの占有分が差し引かれ、MainContent の
              保留中履歴項目と画面領域を奪い合わなくなる。（修正前はパネルが ref の外に描画され、
              長い Read/Bash 出力で入力欄とパネルが画面外に押し出されていた — ライブ段階での
              インライン枠を抑止した PR #3768 に対する退行。）

              パネルは `mainAreaWidth` ではなく `terminalWidth` を使う — `mainAreaWidth` は
              100 列で頭打ちになっており（ソフト折り返しが重要な markdown / コードブロック向け）、
              ライブ進捗行には折り返す内容がないので、パネルは端末の全幅を使いたい。）
            */}
            {!uiState.dialogsVisible && (
              <LiveAgentPanel
                width={uiState.terminalWidth}
                maxRows={
                  uiState.useTerminalBuffer
                    ? getLiveAgentPanelVpMaxRows(uiState.terminalHeight)
                    : undefined
                }
              />
            )}
          </Box>
        </ScrollContext.Provider>
      )}

      {/* Tab bar: visible whenever in-process agents exist and input is active
          （タブバー: インプロセスのエージェントが存在し、入力が有効な間は表示する） */}
      {hasAgents && !uiState.dialogsVisible && <AgentTabBar />}

      {/* Right-click context menu: absolutely-positioned overlay, drawn last
          so it paints over the transcript. Renders nothing while closed.
          （右クリックのコンテキストメニュー: 絶対配置のオーバーレイで、会話履歴の上に
          描かれるよう最後に配置する。閉じている間は何も描画しない。） */}
      <ContextMenuOverlay />
    </Box>
  );
};
