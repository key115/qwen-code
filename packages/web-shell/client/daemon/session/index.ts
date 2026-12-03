/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: daemon/session ディレクトリの公開窓口（バレルファイル / barrel）。
// 外部（daemon/index.ts → パッケージ公開 API の client/index.ts）へ再エクスポートする
// コンポーネント・フック・型・セレクターだけをここに列挙する。ここに無いもの
// （mappers.ts の内部関数など）はディレクトリ内部専用。
// 【補足】`export type { ... }` は型だけを再エクスポートする ESM/TypeScript 構文で、
// コンパイル後の JS からは消える（verbatimModuleSyntax 有効時は型と値を区別する必要がある）。
export {
  DaemonSessionProvider,
  DEFAULT_MAX_BLOCKS,
  useDaemonActions,
  useOptionalDaemonActions,
  useDaemonSessionOwnerGuard,
  useDaemonWorkspaceEventSignals,
  useDaemonActiveTodoList,
  useDaemonConnection,
  useDaemonPendingPermissions,
  useDaemonPromptStatus,
  useDaemonSessionNotices,
  useDaemonStreamingState,
  useDaemonSession,
  useDaemonTranscriptBlocks,
  useDaemonTranscriptHistory,
  useDaemonTranscriptState,
  useDaemonTranscriptStore,
  useDaemonTurnNavigationState,
  useDaemonTurnNavigationStore,
  useOptionalDaemonHistoryNavigationStore,
} from './DaemonSessionProvider.js';
export type { DaemonTranscriptHistory } from './DaemonSessionProvider.js';
export { createDaemonTurnNavigationStore } from './turn-navigation-store.js';
export type {
  CreateDaemonTurnNavigationStoreOptions,
  DaemonPromptAdmission,
  DaemonProvisionalTurn,
  DaemonSelectedTurnState,
  DaemonTurnIndexPage,
  DaemonTurnLocation,
  DaemonTurnNavigationClient,
  DaemonTurnNavigationError,
  DaemonTurnNavigationSession,
  DaemonTurnNavigationSnapshot,
  DaemonTurnNavigationStore,
} from './turn-navigation-store.js';
export type {
  HistoricalTranscriptPage,
  HistoricalTranscriptRange,
  TranscriptBoundary,
} from './transcript-page-table.js';
export type {
  DaemonCommandInfo,
  DaemonConnectionState,
  DaemonConnectionStatus,
  DaemonModelInfo,
  DaemonProductSessionContext,
  DaemonStandaloneConnectionState,
  DaemonNoticeCategory,
  DaemonNoticeOperation,
  DaemonNoticeSeverity,
  DaemonPromptFile,
  DaemonPromptImage,
  DaemonPromptStatus,
  DaemonReasoningControls,
  DaemonWorkflowMode,
  DaemonWorkflowModeStatus,
  DaemonSessionActions,
  DaemonSessionContextValue,
  DaemonSessionNotice,
  DaemonSessionOwnerGuard,
  DaemonSessionOwnerSnapshot,
  DaemonSessionProviderProps,
  DaemonTokenUsage,
  DaemonTodoItem,
  DaemonTodoList,
  DaemonTodoPriority,
  DaemonTodoStatus,
  DaemonWorkspaceEventSignals,
  PendingPromptActionOptions,
  SendPromptOptions,
  SubmitPromptOptions,
  SubmitPromptResult,
} from './types.js';
export {
  extractDaemonTodosFromToolBlock,
  hasDaemonActiveTodos,
  isDaemonSubAgentToolBlock,
  parseDaemonTodoItemsFromEntries,
  selectDaemonActiveTodoList,
  selectDaemonLatestTodoList,
  selectDaemonPendingPermissions,
  selectDaemonSubAgentToolBlocks,
  selectDaemonStreamingState,
  selectDaemonTodoLists,
  selectDaemonTranscriptStreamingState,
} from './selectors.js';
export type { DaemonStreamingState } from './selectors.js';
export { toDaemonPromptContent } from './promptContent.js';
export { isMissingSessionHttpStatus } from './status.js';
