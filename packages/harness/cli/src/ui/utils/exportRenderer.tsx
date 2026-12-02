/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useMemo } from 'react';
import stripAnsi from 'strip-ansi';
import { Box } from 'ink';
import { Config, type Message } from '@qwen-code/core';
import { StreamingState } from '../types.js';
import { renderToAnsiString } from './staticRender.js';
import { convertMessagesToHistoryFormats } from '../../utils/sessionUtils.js';
import { collapseReadOnlyGroups } from './collapseReadOnlyGroups.js';
import { HistoryItemDisplay } from '../components/HistoryItemDisplay.js';
import { getSpacingCategory, FoldLevel } from '../constants/messageLayout.js';
import type { HistoryItem, HistoryItemWithoutId } from '../types.js';

// -- Contexts needed by HistoryItemDisplay sub-components --
// HistoryItemDisplay の子コンポーネントに必要なコンテキスト。
import { SettingsContext } from '../contexts/SettingsContext.js';
import { ConfigContext } from '../contexts/ConfigContext.js';
import { UIStateContext, type UIState } from '../contexts/UIStateContext.js';
import { FoldStateProvider } from '../contexts/FoldStateContext.js';
import { OverflowProvider } from '../contexts/OverflowContext.js';
import { StreamingContext } from '../contexts/StreamingContext.js';
import { ToolActionsProvider } from '../contexts/ToolActionsContext.js';
import { AppContext, type AppState } from '../contexts/AppContext.js';
import {
  createLoadedSettings,
  type LoadedSettings,
} from '../../config/settings.js';
import { MermaidRenderContext } from './MermaidBlock.js';

// Stable function refs to avoid infinite re-render in ToolActionsProvider
// ToolActionsProvider が無限に再描画されないよう、関数の参照を一定に保つ。
const ALWAYS_FALSE = (_callId: string): boolean => false;
const NOOP_ONE = (_callId: string): void => {};
const NOOP_MANY = (_callIds: string[]): void => {};

// ---------------------------------------------------------------------------
// Headless-safe provider stack
// ---------------------------------------------------------------------------
// 端末画面のない環境でも使えるプロバイダーの構成。

/**
 * A static, no-op Config for headless rendering. We only need methods that
 * HistoryItemDisplay sub-components call (getUseBackgroundColor,
 * getSessionId, getToolRegistry, etc.). Config's constructor gives sane defaults
 * for everything — the export path never triggers side effects.
 */
// 画面なしで描画するための静的な Config。
// HistoryItemDisplay の子が呼ぶ getUseBackgroundColor、getSessionId、getToolRegistry などのメソッドだけが必要。
// Config のコンストラクターが妥当な既定値を用意するため、このエクスポート経路では副作用を起こさない。
function createHeadlessConfig(): Config {
  const emptyFile = () => ({
    path: '',
    settings: {},
    originalSettings: {},
    readOnly: true,
  });
  return new Config({
    loadedSettings: createLoadedSettings(
      emptyFile(),
      emptyFile(),
      emptyFile(),
      false,
    ),
    debugMode: false,
    sessionId: 'export',
    proxy: undefined,
    model: '',
    targetDir: process.cwd(),
    cwd: process.cwd(),
  });
}

const defaultAppState: AppState = {
  version: '',
};

/**
 * Build a minimal UIState for headless rendering.
 * Only fields accessed by message sub-components are meaningful.
 */
// 画面なしで描画するための最小限の UIState を組み立てる。
// メッセージの子コンポーネントが読むフィールドだけに意味がある。
function createHeadlessUIState(terminalWidth: number): UIState {
  return {
    history: [],
    historyManager: {} as UIState['historyManager'],
    isThemeDialogOpen: false,
    themeError: null,
    isConfigInitialized: true,
    editorError: null,
    isEditorDialogOpen: false,
    corgiMode: false,
    debugMessage: '',
    quittingMessages: null,
    isSettingsDialogOpen: false,
    isSessionBrowserOpen: false,
    isAgentConfigDialogOpen: false,
    isAgentBrowserOpen: false,
    isMcpBrowserOpen: false,
    isHookBrowserOpen: false,
    isHookConfigDialogOpen: false,
    isSkillBrowserOpen: false,
    isSkillDetailViewOpen: false,
    isConfigErrorDetailOpen: false,
    isPluginBrowserOpen: false,
    slashCommands: undefined,
    pendingSlashCommandHistoryItems: [],
    commandContext: {} as UIState['commandContext'],
    commandConfirmationRequest: null,
    authConsentRequest: null,
    confirmUpdateExtensionRequests: [],
    streamingState: StreamingState.Idle,
    isModelTurnActive: false,
    isCommandProgressActive: false,
    compressionProgress: null,
    renderMarkdown: true,
    constrainHeight: false,
    terminalWidth,
    terminalHeight: 24,
    mainAreaWidth: terminalWidth,
    currentModel: '',
    currentReasoningEffort: undefined,
    currentContextWindow: undefined,
    terminalBackgroundColor: 'black' as const,
    cleanUiDetailsVisible: false,
    allowPlanMode: false,
    activeShellId: undefined,
    hintMode: false,
    hintBuffer: '',
    nightly: false,
    updateInfo: null,
    pendingHistoryItems: [],
    mainControlsRef: (() => {}) as unknown as UIState['mainControlsRef'],
    rootUiRef: { current: null } as UIState['rootUiRef'],
    staticAreaMaxItemHeight: undefined,
    availableTerminalHeight: undefined,
  } as unknown as UIState;
}

interface HeadlessProvidersProps {
  children: React.ReactNode;
  terminalWidth: number;
  settings: LoadedSettings;
}

/**
 * Minimal provider stack for headless export rendering.
 * Provides only the contexts that HistoryItemDisplay sub-components consume.
 */
// エクスポート用の描画に必要なプロバイダーだけを重ねる。
// HistoryItemDisplay の子が使うコンテキストだけを提供する。
function HeadlessProviders({
  children,
  terminalWidth,
  settings,
}: HeadlessProvidersProps) {
  const config = useMemo(() => createHeadlessConfig(), []);
  const uiState = useMemo(
    () => createHeadlessUIState(terminalWidth),
    [terminalWidth],
  );

  return (
    <AppContext.Provider value={defaultAppState}>
      <ConfigContext.Provider value={config}>
        <SettingsContext.Provider value={settings}>
          <UIStateContext.Provider value={uiState}>
            <StreamingContext.Provider value={StreamingState.Idle}>
              <FoldStateProvider initialFoldLevel={FoldLevel.FullyExpanded}>
                <OverflowProvider>
                  <ToolActionsProvider
                    toolCalls={[]}
                    isExpanded={ALWAYS_FALSE}
                    toggleExpansion={NOOP_ONE}
                    toggleAllExpansion={NOOP_MANY}
                  >
                    {/* Exported text keeps mermaid source, not diagrams.（エクスポートするテキストには Mermaid の図ではなくソースを残す。） */}
                    <MermaidRenderContext.Provider value={false}>
                      <Box width={terminalWidth} flexDirection="column">
                        {children}
                      </Box>
                    </MermaidRenderContext.Provider>
                  </ToolActionsProvider>
                </OverflowProvider>
              </FoldStateProvider>
            </StreamingContext.Provider>
          </UIStateContext.Provider>
        </SettingsContext.Provider>
      </ConfigContext.Provider>
    </AppContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// Message rendering component
// ---------------------------------------------------------------------------
// メッセージを描画するコンポーネント。

function assignIds(items: HistoryItemWithoutId[]): HistoryItem[] {
  return items.map((item, i) => ({ ...item, id: i + 1 }));
}

interface ExportMessagesProps {
  historyItems: HistoryItem[];
  renderRange?: readonly [number, number];
  terminalWidth: number;
}

/**
 * Renders a slice of HistoryItem[] through HistoryItemDisplay,
 * replicating the augmentation logic from MainContent.
 */
// HistoryItem 配列の一部を HistoryItemDisplay で描画する。
// 項目に情報を補う方法は MainContent に合わせる。
function ExportMessages({
  historyItems,
  renderRange,
  terminalWidth,
}: ExportMessagesProps) {
  const collapsed = useMemo(
    () => collapseReadOnlyGroups(historyItems),
    [historyItems],
  );

  // Augment with computed flags (mirrors MainContent logic)
  // MainContent と同様、計算したフラグを付け加える。
  const augmented = useMemo(() => {
    // We need the full collapsed list context for prevType calculation
    // when renderRange is used, so we compute on the full list then slice.
    // renderRange 指定時の prevType は折りたたんだ一覧全体の前後関係に依存するため、全件を使って計算した後で範囲を切り出す。
    const fullAugmented = collapsed.map((item, i) => {
      const prevType = i > 0 ? collapsed[i - 1]?.type : undefined;
      const isFirstThinking =
        item.type === 'thinking' && prevType !== 'thinking';
      // Track tool group adjacency for internal tool chrome. External spacing
      // is handled by MessageSlot/getSpacingGap.
      // ツールグループが隣り合うかを追跡し、グループ内部の枠などに使う。
      // 外側の間隔は MessageSlot と getSpacingGap が扱う。
      const isToolGroupBoundary =
        item.type === 'tool_group' || prevType === 'tool_group';
      const category = getSpacingCategory(item.type);
      const prevCategory =
        i > 0 ? getSpacingCategory(collapsed[i - 1].type) : undefined;
      return {
        item,
        isFirstThinking,
        isToolGroupBoundary,
        category,
        prevCategory,
      };
    });

    if (renderRange) {
      return fullAugmented.slice(renderRange[0], renderRange[1]);
    }
    return fullAugmented;
  }, [collapsed, renderRange]);

  return (
    <>
      {augmented.map(
        ({
          item,
          isFirstThinking,
          isToolGroupBoundary,
          category,
          prevCategory,
        }) => (
          <HistoryItemDisplay
            key={item.id}
            item={item}
            terminalWidth={terminalWidth}
            isPending={false}
            isExpandable={true}
            isFirstThinking={isFirstThinking}
            isToolGroupBoundary={isToolGroupBoundary}
            suppressNarration={false}
            category={category}
            prevCategory={prevCategory}
          />
        ),
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
// 公開 API

const DEFAULT_CHUNK_SIZE = 40;
const DEFAULT_COLUMNS = 80;

/**
 * Streams rendered messages in chunks. Each chunk is a fresh
 * renderToAnsiString call — keeps the yoga layout tree small.
 */
// 描画済みメッセージを分割して順に出力する。
// チャンクごとに renderToAnsiString を新しく呼び、Yoga のレイアウトツリーを小さく保つ。
export async function streamRenderedMessages(
  messages: Message[],
  settings: LoadedSettings,
  sink: (ansiChunk: string) => void | Promise<void>,
  opts: {
    columns?: number;
    chunkSize?: number;
  } = {},
): Promise<void> {
  const columns = opts.columns ?? DEFAULT_COLUMNS;
  const chunkSize = opts.chunkSize ?? DEFAULT_CHUNK_SIZE;

  // Convert Message[] → HistoryItem[]
  // Message 配列を HistoryItem 配列に変換する。
  const { uiHistory } = convertMessagesToHistoryFormats(messages);
  const historyItems = assignIds(uiHistory);

  // Collapse for accurate count
  // 正確に数えるため、先に折りたたむ。
  const collapsed = collapseReadOnlyGroups(historyItems);
  const total = collapsed.length;

  for (let offset = 0; offset < total; offset += chunkSize) {
    const range = [offset, Math.min(offset + chunkSize, total)] as const;
    const ansi = await renderToAnsiString(
      <HeadlessProviders terminalWidth={columns} settings={settings}>
        <ExportMessages
          historyItems={historyItems}
          renderRange={range}
          terminalWidth={columns}
        />
      </HeadlessProviders>,
      columns,
    );

    const text = stripAnsi(ansi).trim();
    if (text === '') break;
    await sink(ansi);
  }
}

/**
 * Renders messages to a plain text string suitable for export.
 * Uses the same React rendering pipeline as the interactive UI.
 */
// メッセージをエクスポート用のプレーンテキストに描画する。
// 対話 UI と同じ React の描画処理を使う。
export async function renderMessagesToPlainText(
  messages: readonly Message[],
  settings: LoadedSettings,
  columns?: number,
): Promise<string> {
  const parts: string[] = [];
  await streamRenderedMessages(
    messages as Message[],
    settings,
    (chunk) => void parts.push(stripAnsi(chunk)),
    { columns },
  );
  return parts.join('');
}
