/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: GET /capabilities ルートを登録する。クライアント（Web Shell・SDK）が接続直後に
// 呼び、デーモンのプロトコル版・有効な機能（features）・各種上限・登録ワークスペース一覧・対応言語などを
// まとめた「能力エンベロープ（CapabilitiesEnvelope）」を受け取る。
// - 登録元: packages/cli/src/serve/server.ts の registerCapabilitiesRoutes() 呼び出し。
// - 機能一覧は ../capabilities.ts（getAdvertisedServeFeatures / hostedPersonaServeFeatures）が決める。
import type { Application } from 'express';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import {
  getServeProtocolVersions,
  hostedPersonaServeFeatures,
} from '../capabilities.js';
import type { getAdvertisedServeFeatures } from '../capabilities.js';
import { MAX_UPLOAD_BYTES } from '../fs/index.js';
import {
  MAX_SKILL_ARCHIVE_BYTES,
  MAX_SKILL_ARCHIVE_EXPANDED_BYTES,
  MAX_SKILL_ARCHIVE_ENTRIES,
  MAX_SKILL_ARCHIVE_MANIFEST_BYTES,
} from '../workspace-skill-management.js';
import {
  advertisedMaxPendingPromptsPerSession,
  advertisedMaxSessions,
} from '../server/serve-features.js';
import {
  CAPABILITIES_SCHEMA_VERSION,
  type CapabilitiesEnvelope,
  type HostedHarnessCapabilities,
  type ServeOptions,
} from '../types.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

// 【補足】server.ts から注入される依存。features は呼び出しごとに currentServeFeatures() で再計算される
// （設定変更が即時に反映されるようにするため【推測】）。hostedHarness があればホスト型ハーネス用の
// 限定的な機能セットを広告する。
interface RegisterCapabilitiesRoutesDeps {
  qwenCodeVersion?: string;
  mode: ServeOptions['mode'];
  currentServeFeatures: () => ReturnType<typeof getAdvertisedServeFeatures>;
  boundWorkspace: string;
  workspaceRegistry: WorkspaceRegistry;
  permissionPolicy: AcpSessionBridge['permissionPolicy'];
  maxSessionsPerWorkspace: ServeOptions['maxSessions'];
  maxRegisteredWorkspaces: number;
  maxChannelControlWorkspaces?: number;
  maxTotalSessions: ServeOptions['maxTotalSessions'];
  maxPendingPromptsPerSession: ServeOptions['maxPendingPromptsPerSession'];
  sessionRestoreTimeoutMs: number;
  languageCodes: string[];
  daemonEnv: Readonly<NodeJS.ProcessEnv>;
  agentCollaborationEnabledFor?: (workspaceCwd: string) => boolean;
  hostedHarness?: HostedHarnessCapabilities;
}

// 【補足】ワークスペースでワークフロー機能が有効かを判定する。未信頼や SSH ワークスペースでは常に無効。
// 環境変数 QWEN_CODE_DISABLE_WORKFLOWS=1 が最優先で無効化し、QWEN_CODE_ENABLE_WORKFLOWS=1 か
// 設定（workflowsEnabledBySettings）で有効化される。runtime-overlay モードではデーモン環境を引き継がない。
function workflowsEnabledForRuntime(
  runtime: WorkspaceRuntime | undefined,
  daemonEnv: Readonly<NodeJS.ProcessEnv>,
): boolean {
  if (
    !runtime ||
    !runtime.trusted ||
    runtime.routeFileSystemFactory.sshWorkspace
  )
    return false;
  const env =
    runtime.env.mode === 'runtime-overlay'
      ? (runtime.env.effectiveEnv ?? {})
      : (runtime.env.effectiveEnv ?? daemonEnv);
  if (env['QWEN_CODE_DISABLE_WORKFLOWS'] === '1') return false;
  return (
    env['QWEN_CODE_ENABLE_WORKFLOWS'] === '1' ||
    runtime.env.workflowsEnabledBySettings === true
  );
}

// 【補足】ルート登録。ライブ状態ポーリング間隔は環境変数で 1 秒以上を指定でき、不正なら既定 5 秒。
// 内部ワークスペース（ライブ会話用）は稼働中のものだけ一覧に含める。複数ワークスペース時や総数上限がある場合
// のみセッション数の上限を広告する。
export function registerCapabilitiesRoutes(
  app: Application,
  deps: RegisterCapabilitiesRoutesDeps,
): void {
  const configuredPollIntervalMs = Number(
    deps.daemonEnv['QWEN_SESSION_LIVE_STATE_POLL_INTERVAL_MS'],
  );
  const sessionLiveStatePollIntervalMs =
    Number.isSafeInteger(configuredPollIntervalMs) &&
    configuredPollIntervalMs >= 1_000 &&
    configuredPollIntervalMs <= 2_147_483_647
      ? configuredPollIntervalMs
      : 5_000;
  app.get('/capabilities', (_req, res) => {
    const entries = deps.workspaceRegistry
      .listAllEntries()
      .filter(
        (entry) =>
          !entry.internal ||
          (entry.state === 'active' && entry.current !== undefined),
      );
    const activePrimary = entries.find(
      (entry) => entry.primary && entry.state === 'active',
    )?.current?.runtime;
    const multipleAdmissionPools = entries.length > 1;
    const features = deps.hostedHarness
      ? hostedPersonaServeFeatures()
      : deps.currentServeFeatures();
    const runtimeRemoval = features.includes('workspace_runtime_removal');
    const envelope: CapabilitiesEnvelope = {
      v: CAPABILITIES_SCHEMA_VERSION,
      ...(deps.hostedHarness ? { hostedHarness: deps.hostedHarness } : {}),
      protocolVersions: getServeProtocolVersions(),
      ...(deps.qwenCodeVersion
        ? { qwenCodeVersion: deps.qwenCodeVersion }
        : {}),
      mode: deps.mode,
      features,
      sessionLiveStatePollIntervalMs,
      modelServices: [],
      // Surface the primary workspace so clients can omit `cwd` on
      // `POST /session`; multi-workspace clients use `workspaces[]`.
      //
      // 日本語
      // 主ワークスペースを示し、クライアントが `POST /session` で `cwd` を省略できるようにする。
      // 複数ワークスペースを扱うクライアントは `workspaces[]` を使う。
      workspaceCwd: deps.boundWorkspace,
      // Advertise supported transport families so SDK clients can
      // auto-negotiate the best available transport via negotiateTransport().
      //
      // 日本語
      // 対応するトランスポートの系統を広告し、SDK クライアントが negotiateTransport() で利用可能な
      // 最適なトランスポートを自動選択できるようにする。
      transports: ['rest'],
      // Active mediation policy under the `policy` namespace.
      // 有効な仲介（mediation）ポリシーを `policy` 名前空間の下に示す。
      policy: {
        permission:
          activePrimary?.bridge.permissionPolicy ?? deps.permissionPolicy,
      },
      limits: {
        maxRegisteredWorkspaces: deps.maxRegisteredWorkspaces,
        ...(deps.maxChannelControlWorkspaces !== undefined
          ? { maxChannelControlWorkspaces: deps.maxChannelControlWorkspaces }
          : {}),
        maxPendingPromptsPerSession: advertisedMaxPendingPromptsPerSession(
          deps.maxPendingPromptsPerSession,
        ),
        sessionRestoreTimeoutMs: deps.sessionRestoreTimeoutMs,
        ...(features.includes('workspace_file_upload')
          ? { maxWorkspaceFileUploadBytes: MAX_UPLOAD_BYTES }
          : {}),
        ...(features.includes('skill_archive_install') ||
        features.includes('skill_zip_file_source')
          ? {
              maxSkillArchiveBytes: MAX_SKILL_ARCHIVE_BYTES,
              maxSkillArchiveExpandedBytes: MAX_SKILL_ARCHIVE_EXPANDED_BYTES,
              maxSkillArchiveEntries: MAX_SKILL_ARCHIVE_ENTRIES,
              maxSkillArchiveManifestBytes: MAX_SKILL_ARCHIVE_MANIFEST_BYTES,
            }
          : {}),
        ...(multipleAdmissionPools || deps.maxTotalSessions !== undefined
          ? {
              maxSessionsPerWorkspace: advertisedMaxSessions(
                deps.maxSessionsPerWorkspace,
              ),
              maxTotalSessions:
                deps.maxTotalSessions === undefined ||
                deps.maxTotalSessions === 0 ||
                deps.maxTotalSessions === Number.POSITIVE_INFINITY
                  ? null
                  : deps.maxTotalSessions,
            }
          : {}),
      },
      workspaces: entries.map((entry) => ({
        id: entry.workspaceId,
        cwd: entry.workspaceCwd,
        ...(entry.current?.runtime.routeFileSystemFactory.sshWorkspace
          ? { ssh: entry.current.runtime.routeFileSystemFactory.sshWorkspace }
          : {}),
        ...(entry.displayName !== undefined
          ? { displayName: entry.displayName }
          : {}),
        primary: entry.primary,
        trusted:
          entry.state === 'active' && entry.current?.runtime.trusted === true,
        ...(features.includes('agent_collaboration_v1')
          ? {
              agentCollaborationEnabled:
                entry.state === 'active' &&
                entry.current?.runtime.trusted === true &&
                deps.agentCollaborationEnabledFor?.(entry.workspaceCwd) ===
                  true,
            }
          : {}),
        workflowsEnabled: workflowsEnabledForRuntime(
          entry.state === 'active' ? entry.current?.runtime : undefined,
          deps.daemonEnv,
        ),
        ...(runtimeRemoval ? { removable: entry.removable } : {}),
        ...(entry.current?.runtime.provenance === 'live-conversation'
          ? { kind: 'live' as const }
          : {}),
      })),
      supportedLanguages: deps.languageCodes,
    };
    res.status(200).json(envelope);
  });
}
