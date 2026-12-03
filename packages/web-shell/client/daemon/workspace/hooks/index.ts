/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークスペース軸の React フック群（useDaemonXxx）をまとめて再エクスポートする
// バレル（barrel）ファイル。ここから ../index.ts → daemon/index.ts → daemon-react-sdk.ts と順に再エクスポートされ、
// 外部向けには useMcp / useSkills / useSessions などの短い名前で公開される（daemon-react-sdk.ts を参照）。
// 各フックは DaemonWorkspaceProvider のコンテキスト（actions / client）を使ってデーモンの REST API を呼び、
// 共通の読み込み状態管理は useDaemonResource.ts、イベント駆動の再読み込みは useWorkspaceEventReload.ts が担う。
// 【補足】`type DaemonStatusReportOptions` のように export 内で `type` を付けると型だけを再エクスポートする
// （TypeScript の verbatimModuleSyntax 下では実行時に消える型を明示する必要がある。Java には無い区別）。
export { useDaemonAgents } from './useDaemonAgents.js';
export { useDaemonAuth } from './useDaemonAuth.js';
export { useDaemonChannels } from './useDaemonChannels.js';
export {
  CHANNEL_EVENTS_RELOAD_MS,
  useDaemonChannelEvents,
} from './useDaemonChannelEvents.js';
export { useDaemonDiagnostics } from './useDaemonDiagnostics.js';
export { useDaemonFiles } from './useDaemonFiles.js';
export { useDaemonGlob } from './useDaemonGlob.js';
export { useDaemonMcp } from './useDaemonMcp.js';
export { useDaemonMemory } from './useDaemonMemory.js';
export { useDaemonResource } from './useDaemonResource.js';
export { useDaemonSessions } from './useDaemonSessions.js';
export { useDaemonSkills } from './useDaemonSkills.js';
export {
  useDaemonStatusReport,
  type DaemonStatusReportOptions,
} from './useDaemonStatusReport.js';
export {
  useDaemonUsageDashboard,
  type DaemonUsageDashboardOptions,
} from './useDaemonUsageDashboard.js';
export { useDaemonTools } from './useDaemonTools.js';
export { useDaemonSettings } from './useDaemonSettings.js';
export { useDaemonProviders } from './useDaemonProviders.js';
