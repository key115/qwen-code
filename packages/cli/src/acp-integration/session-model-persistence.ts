/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AuthType,
  buildRuntimeSnapshotId,
  createDebugLogger,
  stripRuntimeSnapshotPrefix,
  type Config,
  type SessionModelRecordPayload,
  type SessionRestoreProjection,
} from '@qwen-code/qwen-code-core';
import { selectSubscriptionModel } from '@qwen-code/qwen-code-core/qwen/subscription-models.js';
import { RequestError } from '@agentclientprotocol/sdk';
import { pickAuthMethodsForAuthRequired } from './authMethods.js';

// 【補足】このファイルの役割: デーモン（`qwen serve`）配下のセッションで使っていたモデル
// （モデル ID・認証種別 authType・モデルレジストリのベース URL・実行時スナップショットか否か）を
// 会話記録に保存し、セッション復元時にそのモデルへ切り替え直す。復元したモデルのせいで認証に
// 失敗した場合は、元の（設定上の）モデルに戻して認証をやり直す。
// 主な呼び出し元:
// - 記録: packages/cli/src/acp-integration/session/Session.ts（recordDaemonSessionModel）、
//   packages/cli/src/ui/commands/modelCommand.ts（/model 実行後に recordDaemonSessionModelFromConfig）。
// - 復元: packages/cli/src/acp-integration/acpAgent.ts（restoreSessionModelThenAuthenticate）。
// 用語: 「実行時スナップショット（RuntimeModelSnapshot）」は実行時に登録されたモデルで、ID は
// `$runtime|<authType>|<modelId>` 形式（packages/core/src/utils/runtimeModelPrefix.ts）。

const debugLogger = createDebugLogger('SESSION_MODEL');
const AUTH_TYPES = new Set<string>(Object.values(AuthType));

// 【補足】文字列が AuthType 列挙型の値のどれかかを判定する型ガード（記録データは信頼できない文字列のため）。
function isAuthType(value: string): value is AuthType {
  return AUTH_TYPES.has(value);
}

// 【補足】記録されたベース URL が、現在のモデルレジストリ（設定）で (authType, modelId, baseUrl) の組として
// 解決できる場合だけそれを返す。設定から消えた接続先へは復元しない（undefined を返す）。
function registryHonoredBaseUrl(
  config: Config,
  authType: AuthType,
  modelId: string,
  baseUrl: string | undefined,
): string | undefined {
  if (typeof baseUrl !== 'string' || !baseUrl) {
    return undefined;
  }
  return config.getResolvedModelConfig?.(authType, modelId, baseUrl)
    ? baseUrl
    : undefined;
}

// 【補足】モデル情報の payload を会話記録に書き込む。記録サービスが無ければ何もせず、失敗してもデバッグログのみ。
export async function recordDaemonSessionModel(
  config: Config,
  payload: SessionModelRecordPayload,
): Promise<void> {
  const recording = config.getChatRecordingService?.();
  if (!recording?.recordSessionModel) return;
  try {
    await recording.recordSessionModel(payload);
  } catch (error) {
    debugLogger.debug('recordSessionModel failed', error);
  }
}

// 【補足】現在の Config からモデル情報を組み立てて記録する。実行時スナップショットを使用中なら
// isRuntime: true を付け、そうでなければレジストリのベース URL（文字列の場合のみ）を付ける。
export async function recordDaemonSessionModelFromConfig(
  config: Config,
): Promise<void> {
  const modelId = config.getModel()?.trim();
  const authType = config.getAuthType();
  if (!modelId || !authType) return;
  const snapshot = config.getActiveRuntimeModelSnapshot?.();
  // `null` is the implicit-registry sentinel; do not coerce it to the resolved
  // default endpoint or restore can pick an explicit same-id route.
  // `null` は「暗黙のレジストリ」を表す番兵値（sentinel）。これを解決済みの既定エンドポイントに
  // 変換してはならない。変換すると、復元時に同じ ID を持つ明示的な経路（別の接続先）を選んでしまいうる。
  // 【補足】そのため typeof === 'string' のときだけ baseUrl を記録し、null / undefined なら項目自体を省く。
  const registryBaseUrl = snapshot
    ? undefined
    : config.getCurrentModelRegistryBaseUrl?.();
  await recordDaemonSessionModel(config, {
    modelId,
    authType,
    ...(typeof registryBaseUrl === 'string'
      ? { baseUrl: registryBaseUrl }
      : {}),
    ...(snapshot ? { isRuntime: true } : {}),
  });
}

// 【補足】現在有効な実行時スナップショットが、指定の authType / modelId と一致するか。
function hasMatchingRuntimeSnapshot(
  config: Config,
  authType: string,
  modelId: string,
): boolean {
  const snapshot = config.getActiveRuntimeModelSnapshot?.();
  return snapshot?.authType === authType && snapshot.modelId === modelId;
}

// 【補足】現在の認証種別。Config に直接無ければ ModelsConfig 側の現在値を使う。
function liveAuthType(config: Config): string | undefined {
  return (
    config.getAuthType() ?? config.getModelsConfig?.()?.getCurrentAuthType?.()
  );
}

// 【補足】実行時スナップショットの同一性比較用キー。id があればそれを、無ければ authType と modelId から組み立てる。
function runtimeSnapshotIdentity(
  snapshot: { id?: string; authType?: string; modelId?: string } | undefined,
): string | undefined {
  if (!snapshot) return undefined;
  if (typeof snapshot.id === 'string' && snapshot.id) {
    return snapshot.id;
  }
  if (snapshot.authType && snapshot.modelId) {
    return buildRuntimeSnapshotId(snapshot.authType, snapshot.modelId);
  }
  return undefined;
}

// 【補足】記録された接続経路（ベース URL）が現在の経路と一致するか。
// - 記録が無い / 実行時スナップショットの記録: ベース URL を比較しないので常に一致扱い。
// - 記録に baseUrl が無い: 現在も暗黙のレジストリ（null/undefined）なら一致。
// - 記録の baseUrl が空文字: null/undefined/空文字のいずれでも一致。
// - それ以外: 文字列として完全一致すること。
function recordedRouteMatches(
  recorded: SessionModelRecordPayload | undefined,
  currentRegistryBaseUrl: string | null | undefined,
): boolean {
  if (!recorded || recorded.isRuntime) return true;
  const targetBaseUrl = recorded.baseUrl;
  if (targetBaseUrl === undefined) {
    return (
      currentRegistryBaseUrl === null || currentRegistryBaseUrl === undefined
    );
  }
  if (targetBaseUrl === '') {
    return (
      currentRegistryBaseUrl === null ||
      currentRegistryBaseUrl === undefined ||
      currentRegistryBaseUrl === ''
    );
  }
  return currentRegistryBaseUrl === targetBaseUrl;
}

// 【補足】会話記録から復元すべきモデルに切り替える。手順:
// 1. 記録（sessionModel）が無ければ最後のアシスタント応答のモデル（lastAssistantModel）を使う。
//    認証種別は記録の値が有効ならそれ、無効なら現在の値を使う。
// 2. 記録のベース URL が現在のレジストリでも有効か確認し、現在のモデル・認証・経路と比較する。
// 3. すべて一致していれば何もしない（ただし後述の例外あり）。
// 4. 切り替え先 ID を決める（実行時スナップショットの記録で、同じスナップショットが現在有効なら
//    `$runtime|...` 形式の ID を使う）。
// 5. QWEN_OAUTH へ認証種別が変わる場合は、新たなログイン操作を避けるためキャッシュ済み認証情報を要求する
//    （requireCachedCredentials）。
// 6. config.switchModel() で切り替える。失敗しても警告ログのみで例外は投げない。
export async function applyRestoredSessionModel(
  config: Config,
  projection: SessionRestoreProjection | undefined,
): Promise<void> {
  const recorded = projection?.runtime.recording.sessionModel;
  const fallbackModel = projection?.runtime.recording.lastAssistantModel;
  const recordedAuth = recorded?.authType?.trim();
  const authType = (
    recordedAuth && isAuthType(recordedAuth)
      ? recordedAuth
      : liveAuthType(config)
  )?.trim();
  const modelId = recorded?.modelId || fallbackModel;
  if (!modelId?.trim() || !authType || !isAuthType(authType)) return;

  const currentModel = stripRuntimeSnapshotPrefix(config.getModel() ?? '');
  const currentAuth = liveAuthType(config);
  const targetModel = stripRuntimeSnapshotPrefix(modelId.trim());
  const targetBaseUrl = recorded?.isRuntime
    ? undefined
    : registryHonoredBaseUrl(config, authType, targetModel, recorded?.baseUrl);
  const recordedRoute = recorded
    ? {
        ...recorded,
        ...(targetBaseUrl
          ? { baseUrl: targetBaseUrl }
          : { baseUrl: undefined }),
      }
    : undefined;
  const currentRegistryBaseUrl = config.getCurrentModelRegistryBaseUrl?.();
  const baseUrlMatches = recordedRouteMatches(
    recordedRoute,
    currentRegistryBaseUrl,
  );
  const currentRuntimeMatches = hasMatchingRuntimeSnapshot(
    config,
    authType,
    targetModel,
  );
  // Same id/auth/route is not a no-op when the record is implicit registry
  // but Config currently holds a same-id runtime snapshot.
  // ID・認証・経路が同じでも、記録が「暗黙のレジストリ」なのに Config が現在同じ ID の
  // 実行時スナップショットを保持している場合は、何もしないで済ませてはいけない（切り替えが必要）。
  if (
    currentModel === targetModel &&
    currentAuth === authType &&
    baseUrlMatches &&
    !(recorded && !recorded.isRuntime && currentRuntimeMatches)
  ) {
    return;
  }

  const useRuntimeSnapshot =
    Boolean(recorded?.isRuntime) &&
    hasMatchingRuntimeSnapshot(config, authType, targetModel);
  const switchModelId = useRuntimeSnapshot
    ? buildRuntimeSnapshotId(authType, targetModel)
    : targetModel;
  const requireCachedCredentials =
    authType === AuthType.QWEN_OAUTH && currentAuth !== authType;
  const switchOptions =
    targetBaseUrl || requireCachedCredentials
      ? {
          ...(targetBaseUrl ? { baseUrl: targetBaseUrl } : {}),
          ...(requireCachedCredentials
            ? { requireCachedCredentials: true }
            : {}),
        }
      : undefined;
  try {
    await config.switchModel(authType, switchModelId, switchOptions);
  } catch (error) {
    debugLogger.warn(
      `restore session model failed (${targetModel}/${authType}): ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

// 【補足】モデルを復元してから認証を行う。認証が失敗した場合の流れ:
// 1. 復元によってモデル・認証種別・ベース URL・実行時スナップショットのどれも変わっていなければ、
//    失敗の原因は復元ではないので、そのままエラーを投げる。
// 2. 変わっていれば「復元したモデルが認証失敗の原因」とみなし、元の（設定上の）モデルに戻す。
//    元が実行時スナップショットなら `$runtime|...` 形式の ID で戻す。
// 3. 元の認証がサブスクリプション（QWEN_SUBSCRIPTION）でフォールバックモデルが渡されていれば、
//    サブスクリプションのモデル一覧を取り直して使用可能なモデルを選ぶ。取得に失敗したら
//    認証が必要（authRequired）エラーに変換して投げる。
// 4. 元のモデルへの切り替え自体が失敗したら、最初の認証エラーを投げる。成功したら認証を再実行する。
// 呼び出し元: packages/cli/src/acp-integration/acpAgent.ts（セッション読み込み時の認証処理）。
export async function restoreSessionModelThenAuthenticate(
  config: Config,
  projection: SessionRestoreProjection | undefined,
  authenticate: () => Promise<void>,
  subscriptionFallbackModel?: string,
): Promise<void> {
  const originalAuth = liveAuthType(config);
  const originalModel = config.getModel();
  const originalBaseUrl = config.getCurrentModelRegistryBaseUrl?.();
  const originalRuntimeSnapshot = config.getActiveRuntimeModelSnapshot?.();
  await applyRestoredSessionModel(config, projection);
  try {
    await authenticate();
  } catch (error) {
    if (
      liveAuthType(config) === originalAuth &&
      config.getModel() === originalModel &&
      (config.getCurrentModelRegistryBaseUrl?.() ?? undefined) ===
        (originalBaseUrl ?? undefined) &&
      runtimeSnapshotIdentity(config.getActiveRuntimeModelSnapshot?.()) ===
        runtimeSnapshotIdentity(originalRuntimeSnapshot)
    ) {
      throw error;
    }
    debugLogger.warn(
      'restored session model made authentication fail; retrying with settings model',
    );
    if (!originalAuth || !originalModel) {
      throw error;
    }
    let rollbackModelId =
      originalRuntimeSnapshot?.authType === originalAuth &&
      originalRuntimeSnapshot.modelId ===
        stripRuntimeSnapshotPrefix(originalModel)
        ? buildRuntimeSnapshotId(
            originalAuth,
            stripRuntimeSnapshotPrefix(originalModel),
          )
        : originalModel;
    if (
      originalAuth === AuthType.QWEN_SUBSCRIPTION &&
      subscriptionFallbackModel
    ) {
      try {
        const { models } = await config.refreshSubscriptionModels();
        rollbackModelId = selectSubscriptionModel(
          models,
          models.includes(originalModel)
            ? originalModel
            : subscriptionFallbackModel,
        );
      } catch (cause) {
        const authError = RequestError.authRequired(
          { authMethods: pickAuthMethodsForAuthRequired(originalAuth) },
          'Authentication failed: ' + (cause as Error).message,
        );
        authError.cause = cause;
        throw authError;
      }
    }
    try {
      await config.switchModel(
        originalAuth as AuthType,
        rollbackModelId,
        typeof originalBaseUrl === 'string'
          ? { baseUrl: originalBaseUrl }
          : undefined,
      );
    } catch {
      throw error;
    }
    await authenticate();
  }
}
