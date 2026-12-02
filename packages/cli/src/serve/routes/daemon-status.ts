/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモンの稼働状態を返す `GET /daemon/status` ルートを登録する。
// ルート自体は薄いアダプターで、クエリ `detail`（summary | full、省略時 summary）を検証した後、
// 実際の集計は packages/cli/src/serve/daemon-status.ts の buildDaemonStatusResponse() に委譲する。
// 登録元は packages/cli/src/serve/server.ts（registerDaemonStatusRoutes 呼び出し）。
// レスポンスにはセッション数、ワークスペース、SSE 接続数、レート制限、チャネルワーカー、
// 性能メトリクス、子プロセスのヒープ方針などが含まれる（運用監視・Web UI 向け）。
import type { Application } from 'express';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import type { AcpHttpHandle } from '../acp-http/index.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type {
  DeviceFlowProviderId,
  DeviceFlowRegistry,
} from '../auth/device-flow.js';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  buildDaemonStatusResponse,
  type DaemonMetricsBucket,
  type DaemonPerfSnapshot,
  type DaemonStartupSnapshot,
  parseDaemonStatusDetail,
} from '../daemon-status.js';
import type { StreamOccupancySnapshot } from '../sse-occupancy.js';
import type { RateLimiterInstance } from '../rate-limit.js';
import type { ServeOptions } from '../types.js';
import type { ChannelWorkerSnapshot } from '../channel-worker-supervisor.js';
import type { ChannelRestoreFailure } from '../channel-restore-failures.js';
import type { ChannelWorkerGroupSnapshot } from '../channel-worker-group.js';
import type { DaemonWorkspaceService } from '../workspace-service/index.js';
import { getServeProtocolVersions } from '../capabilities.js';
import type { TotalSessionAdmissionSnapshot } from '../total-session-admission.js';
import type { LoadAdmissionSnapshot } from '../load-admission.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import type { ChildHeapPolicySnapshot } from '@qwen-code/acp-bridge/childHeapPolicy';

// 【補足】依存の多くが `getXxx: () => ...` という関数（ゲッター）になっているのは、
// レート制限器や ACP ハンドルなどがルート登録より後に生成・差し替えされ得るため、
// リクエストの時点で最新の値を取得する（遅延評価）ため。末尾 `?` の項目は機能が無効な構成では未提供。
// `ReturnType<typeof import('...').fn>` は「その関数の戻り値型」を取り出す型演算で、
// 型だけを動的 import 構文で参照している（実行時の import は発生しない）。
interface RegisterDaemonStatusRoutesDeps {
  opts: ServeOptions;
  boundWorkspace: string;
  bridge: AcpSessionBridge;
  workspaceRegistry: WorkspaceRegistry;
  workspace: DaemonWorkspaceService;
  daemonLog?: DaemonLogger;
  startup?: DaemonStartupSnapshot;
  qwenCodeVersion?: string;
  getAcpHandle: () => AcpHttpHandle | undefined;
  getRateLimiter: () => RateLimiterInstance | undefined;
  getRestSseActive: () => number;
  getStreamOccupancy: () => StreamOccupancySnapshot;
  currentServeFeatures: () => ReturnType<
    typeof import('../capabilities.js').getAdvertisedServeFeatures
  >;
  getSupportedDeviceFlowProviders: () => DeviceFlowProviderId[];
  deviceFlowRegistry: DeviceFlowRegistry;
  sessionShellCommandEnabled: boolean;
  getChannelWorkerSnapshot?: () => ChannelWorkerSnapshot;
  getChannelWorkerSnapshots?: () => ChannelWorkerGroupSnapshot[];
  getChannelRestoreFailures?: () => readonly ChannelRestoreFailure[];
  maxChannelControlWorkspaces?: number;
  getPerfSnapshot?: () => DaemonPerfSnapshot;
  getMetricsSeries?: () => DaemonMetricsBucket[];
  getTotalSessionAdmissionSnapshot?: () => TotalSessionAdmissionSnapshot;
  getLoadAdmissionSnapshot?: () => LoadAdmissionSnapshot;
  getChildHeapPolicySnapshot?: () => ChildHeapPolicySnapshot | undefined;
  getCommittedAcpChildCount?: () => number;
  childAdmissionEnforced?: boolean;
}

export function registerDaemonStatusRoutes(
  app: Application,
  deps: RegisterDaemonStatusRoutesDeps,
): void {
  // 【補足】mutate ゲートを付けない読み取り専用ルート（認証は server.ts の共通ミドルウェア側）。
  // detail が不正なら 400、集計中の例外は標準エラーへ記録したうえで詳細を伏せて 500 を返す。
  app.get('/daemon/status', async (req, res) => {
    const detail = parseDaemonStatusDetail(req.query['detail']);
    if (!detail.ok || !detail.detail) {
      res.status(400).json({
        error: 'detail must be one of: summary, full',
        code: 'invalid_detail',
      });
      return;
    }
    try {
      res.status(200).json(
        await buildDaemonStatusResponse(detail.detail, {
          opts: deps.opts,
          boundWorkspace: deps.boundWorkspace,
          bridge: deps.bridge,
          workspaceRegistry: deps.workspaceRegistry,
          workspace: deps.workspace,
          daemonLog: deps.daemonLog,
          startup: deps.startup,
          qwenCodeVersion: deps.qwenCodeVersion,
          acpHandle: deps.getAcpHandle(),
          rateLimiter: deps.getRateLimiter(),
          getRestSseActive: deps.getRestSseActive,
          getStreamOccupancy: deps.getStreamOccupancy,
          features: deps.currentServeFeatures(),
          protocolVersions: getServeProtocolVersions(),
          supportedDeviceFlowProviders: deps.getSupportedDeviceFlowProviders(),
          deviceFlowRegistry: deps.deviceFlowRegistry,
          sessionShellCommandEnabled: deps.sessionShellCommandEnabled,
          getChannelWorkerSnapshot: deps.getChannelWorkerSnapshot,
          getChannelWorkerSnapshots: deps.getChannelWorkerSnapshots,
          getChannelRestoreFailures: deps.getChannelRestoreFailures,
          maxChannelControlWorkspaces: deps.maxChannelControlWorkspaces,
          getPerfSnapshot: deps.getPerfSnapshot,
          getMetricsSeries: deps.getMetricsSeries,
          getTotalSessionAdmissionSnapshot:
            deps.getTotalSessionAdmissionSnapshot,
          getLoadAdmissionSnapshot: deps.getLoadAdmissionSnapshot,
          getChildHeapPolicySnapshot: deps.getChildHeapPolicySnapshot,
          getCommittedAcpChildCount: deps.getCommittedAcpChildCount,
          childAdmissionEnforced: deps.childAdmissionEnforced,
        }),
      );
    } catch (err) {
      writeStderrLine(
        `qwen serve: /daemon/status failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      res.status(500).json({
        error: 'Failed to build daemon status',
        code: 'daemon_status_failed',
      });
    }
  });
}
