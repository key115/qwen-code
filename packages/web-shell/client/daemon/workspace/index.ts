/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「ワークスペース軸」（ワークスペースごとに存在し、個々のセッションより長く生きる状態）
// の公開 API をまとめるバレル（barrel）ファイル。DaemonWorkspaceProvider（コンテキスト Provider）と
// そのアクセサフック、types.ts の公開型、hooks/ 配下の useDaemonXxx フックを再エクスポートする。
// 主な利用元: ../index.ts（daemon/index.ts）がさらに再エクスポートし、client/daemon-react-sdk.ts から外部公開される。
// `export type { ... }` は型だけの再エクスポートで、ビルド後の JavaScript には残らない。
export {
  DaemonWorkspaceProvider,
  useDaemonWorkspace,
  useDaemonWorkspaceActions,
  useOptionalDaemonWorkspace,
} from './DaemonWorkspaceProvider.js';
export type {
  DaemonDirectoryEntry,
  DaemonDirectoryListing,
  DaemonFileStat,
  DaemonGlobOptions,
  DaemonGlobResult,
  DaemonGoal,
  DaemonGoalList,
  DaemonAutofixPrWatch,
  DaemonAutofixPrWatchList,
  DaemonScheduledTask,
  DaemonScheduledTaskGateStatus,
  DaemonScheduledTaskRun,
  DaemonCreateScheduledTaskRequest,
  DaemonUpdateScheduledTaskRequest,
  DaemonResourceOptions,
  DaemonChannelPairingActions,
  DaemonChannelsResource,
  DaemonChannelObservedContacts,
  DaemonChannelEventEntry,
  DaemonChannelEventList,
  DaemonWorkspaceActions,
  DaemonWorkspaceContextValue,
  DaemonWorkspaceProviderProps,
  DaemonWorkspaceStatus,
  DaemonArtifactLibraryMemberError,
  DaemonArtifactLibrarySessionEnvelope,
  DaemonArtifactLibrarySessionMetadata,
  DaemonWorkspaceArtifactLibraryResult,
  DaemonWorkspaceArtifactLibraryStreamEvent,
  ResourceResult,
  ResourceState,
} from './types.js';
export {
  useDaemonAgents,
  useDaemonAuth,
  useDaemonChannels,
  useDaemonChannelEvents,
  CHANNEL_EVENTS_RELOAD_MS,
  useDaemonDiagnostics,
  useDaemonFiles,
  useDaemonGlob,
  useDaemonMcp,
  useDaemonMemory,
  useDaemonResource,
  useDaemonSessions,
  useDaemonSkills,
  useDaemonStatusReport,
  useDaemonUsageDashboard,
  useDaemonTools,
  useDaemonSettings,
  useDaemonProviders,
} from './hooks/index.js';
export type { DaemonStatusReportOptions } from './hooks/index.js';
export type { DaemonUsageDashboardOptions } from './hooks/index.js';
