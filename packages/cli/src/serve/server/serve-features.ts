/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { loadSettings } from '../../config/settings.js';
import { SUPPORTED_LANGUAGES } from '../../i18n/index.js';
import { hasConfiguredBatchVoiceTranscriptionModel } from '../../services/voice-service.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { resolveAcpHttpEnabled } from '../acp-http-enabled.js';
import { getAdvertisedServeFeatures } from '../capabilities.js';
import { isBrowserAutomationMcpAvailable } from '../cdp-mcp-command.js';
import type { ServeOptions } from '../types.js';

// 【補足】このファイルの役割: daemon（qwen serve）がクライアント（Web Shell・SDK など）に
// 「どの機能が使えるか」を広告（advertise）するための serve features 情報を組み立てる。
// createServeFeatures() は packages/cli/src/serve/server.ts から呼ばれ、
// 各機能の可否（boolean や遅延評価する関数）を受け取り、currentServeFeatures() で
// ../capabilities.ts の getAdvertisedServeFeatures() に渡して最新の機能一覧を返す。
// 定数・上限値の広告用変換関数は packages/cli/src/serve/routes/capabilities.ts からも使われる。

// Keep in sync with acp-bridge bridge.ts and SDK DaemonClient.ts.
// acp-bridge の bridge.ts および SDK の DaemonClient.ts と値を一致させておくこと。
const DEFAULT_MAX_SESSIONS = 32;
const DEFAULT_MAX_PENDING_PROMPTS_PER_SESSION = 5;

// 【補足】daemon が受け付ける UI 言語コード一覧。i18n のサポート言語に 'auto'（自動判定）を加えたもの。
// `...` はスプレッド構文で、配列の要素を展開して新しい配列を作る。
export const SERVE_LANGUAGE_CODES = [
  ...SUPPORTED_LANGUAGES.map((language) => language.code),
  'auto',
];

// 【補足】下の 2 関数は上限値をクライアント向けの広告値に変換する:
// 未指定(undefined) → 既定値、0 または無限大 → null（＝「上限なし」として広告）、それ以外 → そのまま。
// 戻り値型 `number | null` はユニオン型（Java なら Integer を null 許容で返すのに近い）。
export function advertisedMaxPendingPromptsPerSession(
  value: number | undefined,
): number | null {
  if (value === undefined) return DEFAULT_MAX_PENDING_PROMPTS_PER_SESSION;
  if (value === 0 || value === Number.POSITIVE_INFINITY) return null;
  return value;
}

export function advertisedMaxSessions(
  value: number | undefined,
): number | null {
  if (value === undefined) return DEFAULT_MAX_SESSIONS;
  if (value === 0 || value === Number.POSITIVE_INFINITY) return null;
  return value;
}

// 【補足】createServeFeatures の依存（deps）。boolean の項目は起動時に確定する機能可否、
// `() => boolean` の項目は実行時に変わりうる（設定のホットリロード等）ため毎回評価する関数。
// `?` 付きは省略可能なプロパティ。env / getEnv はテストで環境変数を差し替えるための注入口。
interface CreateServeFeaturesDeps {
  opts: ServeOptions;
  boundWorkspace: string;
  persistSettingAvailable: boolean;
  modelPreferencesAvailable?: boolean;
  userSkillActivationAvailable?: boolean;
  sessionArtifactsPersistenceAvailable: boolean;
  sessionGenerationAvailable: () => boolean;
  sessionBtwStreamAvailable: () => boolean;
  currentSessionSchedulingAvailable: boolean;
  workspaceGenerationAvailable: () => boolean;
  reloadAvailable: boolean;
  channelReloadAvailable: () => boolean;
  channelControlAvailable: boolean;
  channelManagementAvailable: boolean;
  sessionShellCommandEnabled: boolean;
  multiWorkspaceSessionsEnabled: () => boolean;
  agentCollaborationEnabled: () => boolean;
  dynamicWorkspaceRegistrationAvailable: boolean;
  persistentWorkspaceRegistrationAvailable: boolean;
  scratchWorkspaceRegistrationAvailable: () => boolean;
  gitWorkspaceCloneAvailable?: boolean;
  realtimeVoiceEnabled: () => boolean;
  realtimeVoiceWebEnabled?: () => boolean;
  standaloneSessionsAvailable?: () => boolean;
  acpHttpEnabled?: boolean;
  workspaceRuntimeRemovalAvailable?: boolean;
  workspaceDirectoriesAvailable?: boolean;
  nativeDirectoryPickerAvailable?: boolean;
  workspaceRuntimeAvailable: () => boolean;
  workspaceRuntimeStopAvailable?: () => boolean;
  localPathOpenAvailable?: boolean;
  localTerminalOpenAvailable?: boolean;
  workspaceTrustHotReloadAvailable?: boolean;
  isPrimaryWorkspaceTrusted?: () => boolean;
  turnSkillFileSnapshotAvailable?: () => boolean;
  turnExtensionStoreLeaseAvailable?: () => boolean;
  sessionRetireIfIdleAvailable?: () => boolean;
  env?: Readonly<Record<string, string | undefined>>;
  getEnv?: () => Readonly<Record<string, string | undefined>>;
}

// 【補足】createServeFeatures の戻り値。currentServeFeatures は呼ぶたびに最新の機能一覧を計算する。
// invalidateServeFeaturesCache は音声文字起こし可否のキャッシュを破棄する（設定変更時などに呼ぶ）。
// `ReturnType<typeof f>` は関数 f の戻り値型を取り出す TypeScript のユーティリティ型。
export interface ServeFeaturesRuntime {
  languageCodes: string[];
  currentServeFeatures: () => ReturnType<typeof getAdvertisedServeFeatures>;
  invalidateServeFeaturesCache: () => void;
}

export function createServeFeatures(
  deps: CreateServeFeaturesDeps,
): ServeFeaturesRuntime {
  const {
    opts,
    boundWorkspace,
    persistSettingAvailable,
    sessionArtifactsPersistenceAvailable,
    sessionGenerationAvailable,
    sessionBtwStreamAvailable,
    currentSessionSchedulingAvailable,
    workspaceGenerationAvailable,
    reloadAvailable,
    channelReloadAvailable,
    channelControlAvailable,
    channelManagementAvailable,
    sessionShellCommandEnabled,
    multiWorkspaceSessionsEnabled,
    agentCollaborationEnabled,
    dynamicWorkspaceRegistrationAvailable,
    persistentWorkspaceRegistrationAvailable,
    scratchWorkspaceRegistrationAvailable,
    gitWorkspaceCloneAvailable,
    realtimeVoiceEnabled,
    realtimeVoiceWebEnabled,
    standaloneSessionsAvailable,
    acpHttpEnabled,
    workspaceRuntimeRemovalAvailable,
    workspaceDirectoriesAvailable,
    nativeDirectoryPickerAvailable,
    workspaceRuntimeAvailable,
    workspaceRuntimeStopAvailable,
    localPathOpenAvailable,
    localTerminalOpenAvailable,
    workspaceTrustHotReloadAvailable,
  } = deps;
  // 【補足】環境変数の取得元: getEnv 注入 > env 注入 > process.env の優先順。
  // 音声文字起こし可否は設定ファイル読み込み（loadSettings）を伴い重いので、結果をキャッシュする。
  const getEnv = deps.getEnv ?? (() => deps.env ?? process.env);
  let cachedVoiceTranscriptionAvailable: boolean | undefined;
  const invalidateServeFeaturesCache = () => {
    cachedVoiceTranscriptionAvailable = undefined;
  };
  const getCachedVoiceTranscriptionAvailable = () => {
    cachedVoiceTranscriptionAvailable ??=
      isWorkspaceVoiceTranscriptionAvailable(
        boundWorkspace,
        getEnv(),
        deps.env !== undefined || deps.getEnv !== undefined,
        deps.isPrimaryWorkspaceTrusted?.() ?? true,
      );
    return cachedVoiceTranscriptionAvailable;
  };

  return {
    languageCodes: SERVE_LANGUAGE_CODES,
    invalidateServeFeaturesCache,
    currentServeFeatures: () => {
      const env = getEnv();
      const currentAcpHttpEnabled =
        acpHttpEnabled ?? resolveAcpHttpEnabled(env as NodeJS.ProcessEnv);
      return getAdvertisedServeFeatures(undefined, {
        sessionRetireIfIdleAvailable: deps.sessionRetireIfIdleAvailable?.(),
        hostedHarness: opts.profile === 'hosted-harness',
        requireAuth: opts.requireAuth === true,
        turnSkillFileSnapshotAvailable: deps.turnSkillFileSnapshotAvailable?.(),
        turnExtensionStoreLeaseAvailable:
          deps.turnExtensionStoreLeaseAvailable?.(),
        mcpPoolActive: opts.mcpPoolActive !== false,
        allowOriginActive:
          opts.allowOrigins !== undefined && opts.allowOrigins.length > 0,
        ...(opts.promptDeadlineMs !== undefined
          ? { promptDeadlineMs: opts.promptDeadlineMs }
          : {}),
        ...(opts.writerIdleTimeoutMs !== undefined
          ? { writerIdleTimeoutMs: opts.writerIdleTimeoutMs }
          : {}),
        persistSettingAvailable,
        modelPreferencesAvailable: deps.modelPreferencesAvailable,
        userSkillActivationAvailable: deps.userSkillActivationAvailable,
        sessionShellCommandEnabled,
        sessionArtifactsPersistenceAvailable,
        sessionGenerationAvailable: sessionGenerationAvailable(),
        sessionBtwStreamAvailable: sessionBtwStreamAvailable(),
        currentSessionSchedulingAvailable,
        workspaceGenerationAvailable: workspaceGenerationAvailable(),
        rateLimit: opts.rateLimit === true,
        reloadAvailable,
        channelReloadAvailable: channelReloadAvailable(),
        channelControlAvailable,
        channelManagementAvailable,
        multiWorkspaceSessionsEnabled: multiWorkspaceSessionsEnabled(),
        agentCollaborationEnabled: agentCollaborationEnabled(),
        dynamicWorkspaceRegistrationAvailable,
        persistentWorkspaceRegistrationAvailable,
        scratchWorkspaceRegistrationAvailable:
          scratchWorkspaceRegistrationAvailable(),
        gitWorkspaceCloneAvailable: gitWorkspaceCloneAvailable === true,
        workspaceRuntimeRemovalAvailable,
        workspaceDirectoriesAvailable,
        nativeDirectoryPickerAvailable,
        workspaceRuntimeAvailable: workspaceRuntimeAvailable(),
        workspaceRuntimeStopAvailable:
          workspaceRuntimeStopAvailable?.() === true,
        localPathOpenAvailable,
        localTerminalOpenAvailable,
        workspaceTrustHotReloadAvailable,
        acpHttpEnabled: currentAcpHttpEnabled,
        realtimeVoiceEnabled: realtimeVoiceEnabled(),
        realtimeVoiceWebEnabled: realtimeVoiceWebEnabled?.() === true,
        standaloneSessionsAvailable: standaloneSessionsAvailable?.() === true,
        clientMcpOverWsEnabled: opts.clientMcpOverWs === true,
        cdpTunnelOverWsEnabled: opts.cdpTunnelOverWs === true,
        browserAutomationMcpAvailable: isBrowserAutomationMcpAvailable(
          opts,
          env,
        ),
        voiceTranscriptionAvailable: getCachedVoiceTranscriptionAvailable(),
        // Advertised whenever the `/voice/stream` WS endpoint exists (ACP HTTP
        // on). A configured token no longer suppresses it — the browser carries
        // the bearer token via the WS subprotocol, which the upgrade listener
        // verifies (acp-http/index.ts).
        // `/voice/stream` の WS エンドポイントが存在する（ACP HTTP が有効な）ときは常に広告する。
        // トークンが設定されていても抑止しない — ブラウザは WS のサブプロトコル経由で Bearer トークンを渡し、
        // それをアップグレード（upgrade）リスナーが検証する（acp-http/index.ts）。
        voiceWsAvailable: currentAcpHttpEnabled,
      });
    },
  };
}

// 【補足】ワークスペース設定に一括（batch）音声文字起こし用モデルが設定されているかを判定する。
// ワークスペースが信頼されていない（untrusted）場合は、ワークスペース設定と .env の読み込みを
// スキップし、ユーザー設定のみで判定する（信頼されないリポジトリの設定を読ませないためのセキュリティ配慮）。
// 例外時は stderr に 1 行出して false（機能なし扱い）にフォールバックする。
function isWorkspaceVoiceTranscriptionAvailable(
  boundWorkspace: string,
  env: Readonly<Record<string, string | undefined>>,
  skipLoadEnvironment: boolean,
  workspaceTrusted: boolean,
): boolean {
  try {
    return hasConfiguredBatchVoiceTranscriptionModel(
      loadSettings(boundWorkspace, {
        skipLoadEnvironment: skipLoadEnvironment || !workspaceTrusted,
        skipWorkspaceSettings: !workspaceTrusted,
        workspaceTrusted,
      }),
      { env },
    );
  } catch (err) {
    writeStderrLine(
      `qwen serve: workspace voice transcription capability check failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return false;
  }
}
