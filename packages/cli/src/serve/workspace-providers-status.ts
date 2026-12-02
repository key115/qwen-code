/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンがワークスペースの「モデルプロバイダー状態」を組み立てる。
// 設定ファイル（settings.json）・環境変数・CLI 引数から、利用可能なモデル一覧（認証方式 authType ごとにグループ化）、
// 現在選択中のモデル、承認モード（approvalMode）、推論（reasoning / thinking）の設定候補を計算する。
// - createWorkspaceProvidersStatusProvider: server.ts と run-qwen-serve.ts で生成され、
//   ワークスペースの状態 API（providers ステータス）の取得に使われる。
// - listWorkspacePreferenceModels: packages/cli/src/serve/routes/workspace-model-preferences.ts が
//   モデル設定画面向けのカタログ（選択肢）を作るのに使う。
// どちらも同じ buildWorkspaceProvidersStatus() を通し、後者はコールバック collectPreferenceModel で
// モデルごとの情報を収集する（同じ解決ロジックを二重実装しないため）。
// 秘密情報対策: エラーメッセージや baseUrl 内の URL から認証情報（user:pass@）を取り除いてから返す。

import {
  ApprovalMode,
  APPROVAL_MODES,
  createDebugLogger,
  ModelsConfig,
  tokenLimit,
} from '@qwen-code/qwen-code-core';
import {
  captureReasoningSnapshot,
  resolveReasoningForModel,
} from '@qwen-code/qwen-code-core/core/reasoning-overrides.js';
import type {
  AuthType,
  ContentGeneratorConfig,
} from '@qwen-code/qwen-code-core';
import { resolveModelConfig } from '@qwen-code/qwen-code-core/models/modelConfigResolver.js';
import type {
  ServeWorkspaceProviderCurrent,
  ServeWorkspaceProviderModel,
  ServeWorkspaceProviderStatus,
  ServeWorkspaceProvidersStatus,
} from '@qwen-code/acp-bridge/status';
import { STATUS_SCHEMA_VERSION } from '@qwen-code/acp-bridge/status';
import { loadSettings } from '../config/settings.js';
import { filterModelEntriesForDisplay } from '../utils/model-display-order.js';
import type { LoadedSettings, Settings } from '../config/settings.js';
import {
  getModelPreferenceKey,
  type ModelPreference,
} from '@qwen-code/qwen-code-core/models/model-preferences.js';
import {
  isReasoningEffortPlaceholder,
  normalizeReasoningEffort,
  type ReasoningEffort,
} from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import {
  getAuthTypeFromEnv,
  resolveCliGenerationConfig,
} from '../utils/modelConfigUtils.js';
import type { CliGenerationConfigInputs } from '../utils/modelConfigUtils.js';
import {
  ACP_ROUTE_ID_PREFIX,
  buildAcpModelOptions,
  getCurrentAcpModelId,
  parseAcpBaseModelId,
  sanitizeProviderBaseUrl,
} from '../utils/acpModelUtils.js';
import { publicAuxModelSelectorValue } from '../utils/aux-model-selector.js';
import {
  buildModelReasoningRoutePreview,
  getGptReasoningOverrideState,
} from '../acp-integration/model-configuration.js';
import { snapshotProcessEnv } from './env-snapshot.js';
import { getModelConfigurationKey } from './model-configuration.js';

const debugLogger = createDebugLogger('WORKSPACE_PROVIDERS_STATUS');

// 【補足】関数型の型エイリアス。「ワークスペースパスと ACP チャネルの生存有無を受け取り、状態を非同期で返す関数」。
// acpChannelLive は ACP 子プロセス（エージェント本体）との接続が生きているかを示し、結果にそのまま載せる。
export type WorkspaceProvidersStatusProvider = (
  workspaceCwd: string,
  acpChannelLive: boolean,
) => Promise<ServeWorkspaceProvidersStatus>;

// 【補足】argv: デーモン起動時の CLI 引数（--model、--openai-api-key 等）。`Partial<T>` は全プロパティを省略可能にする型。
// env: 環境変数のスナップショット（指定時は .env の読み込みを省略する）。
// workspaceTrusted: false ならワークスペース設定（.qwen/settings.json）や .env を読み込まない（信頼されていないフォルダ対策）。
export interface WorkspaceProvidersStatusProviderOptions {
  argv?: Partial<CliGenerationConfigInputs['argv']>;
  env?: Record<string, string | undefined>;
  workspaceTrusted?: boolean;
}

// 【補足】オプションをクロージャに閉じ込めたプロバイダー関数を返すファクトリ。
// 中身は同期処理だが、型に合わせて async 関数として Promise を返す。
export function createWorkspaceProvidersStatusProvider(
  options: WorkspaceProvidersStatusProviderOptions = {},
): WorkspaceProvidersStatusProvider {
  return async (workspaceCwd, acpChannelLive) =>
    buildWorkspaceProvidersStatus(workspaceCwd, acpChannelLive, options);
}

// 【補足】モデル設定画面のカタログ 1 行分。
// key: authType + model + baseUrl から作る一意キー（getModelPreferenceKey）。
// contextLimit: コンテキストウィンドウ（入力トークン上限）。
// reasoning: 推論（thinking）の有効化/無効化可否と選べる effort（推論の強さ）の候補。
// resolveReasoning: ユーザーの好み（preference）を、このモデルで実際に適用される推論設定へ解決する関数。
export interface WorkspacePreferenceModel {
  key: string;
  modelId: string;
  authType: string;
  name: string;
  provider?: string;
  isCurrent: boolean;
  contextLimit: number;
  reasoning?: {
    canEnable: boolean;
    canDisable: boolean;
    efforts: ReasoningEffort[];
    effortEnablesThinking: boolean;
  };
  resolveReasoning: (
    preference: ModelPreference['reasoning'],
    fallback: string | undefined,
  ) => ModelPreference['reasoning'];
}

// 【補足】モデル設定画面向けのモデル一覧（カタログ）を作る。
// 呼び出し元: packages/cli/src/serve/routes/workspace-model-preferences.ts。
// 処理の流れ:
//   1. buildWorkspaceProvidersStatus にコールバックを渡し、モデルごとの生成設定（ContentGeneratorConfig）を受け取る。
//   2. 管理者が強制する認証方式（enforcedType）と違うモデルは除外。同じ key は現在選択中のものを優先。
//   3. 推論ルートのプレビュー（buildModelReasoningRoutePreview）から、選べる effort や有効/無効の可否を算出。
//   4. 状態の初期化に失敗していれば例外を投げる。
//   5. 表示名＋プロバイダーが重複する行は、区別できるよう key の末尾 6 文字をプロバイダー表示に付け足す。
export function listWorkspacePreferenceModels(
  workspaceCwd: string,
  loaded: LoadedSettings,
  env: Record<string, string | undefined>,
): WorkspacePreferenceModel[] {
  const models = new Map<string, WorkspacePreferenceModel>();
  const status = buildWorkspaceProvidersStatus(
    workspaceCwd,
    false,
    { env },
    loaded,
    (generation, name, isCurrent, opaqueRoute) => {
      const enforcedAuth = loaded.merged.security?.auth?.enforcedType;
      if (
        !generation.authType ||
        (enforcedAuth && generation.authType !== enforcedAuth)
      )
        return;
      const key = getModelPreferenceKey(
        generation.authType,
        generation.model,
        generation.baseUrl,
      );
      if (models.has(key) && !isCurrent) return;
      const capabilities = resolveReasoningForModel(undefined, generation);
      const preview = (
        fallback?: string,
        preference?: ModelPreference['reasoning'],
      ) =>
        buildModelReasoningRoutePreview(
          generation,
          capabilities,
          fallback,
          opaqueRoute,
          preference,
        )?.[0];
      const option = preview();
      const override = getGptReasoningOverrideState(
        { ...generation, reasoning: undefined },
        capabilities,
      );
      // 【補足】pinnedTier: effort が設定（extra_body / samplingParams の reasoning_effort）で固定されている、
      // または GPT 系の上書き設定が段階変更を禁止している場合は true。その場合 efforts の候補は空にする。
      const pinnedTier =
        override?.blocksTierChange ||
        !isReasoningEffortPlaceholder(
          generation.extra_body?.['reasoning_effort'] ??
            generation.samplingParams?.['reasoning_effort'],
        );
      const metadata = option?._meta?.['qwenCode/reasoning'] as
        | {
            canEnable?: boolean;
            thinkingMandatory?: boolean;
            defaultEffort?: ReasoningEffort;
          }
        | undefined;
      // 【補足】選択肢はフラットな { value } とグループ（{ options: [...] }）が混在するので、flatMap で値だけの配列に平坦化する。
      // `'value' in choice` は in 演算子による型の絞り込み（どちらの形かを判定）。
      const choices =
        option?.options.flatMap((choice) =>
          'value' in choice
            ? [choice.value]
            : choice.options.map(({ value }) => value),
        ) ?? [];
      const efforts = (pinnedTier ? [] : choices).flatMap((choice) => {
        const effort = normalizeReasoningEffort(choice);
        return effort ? [effort] : [];
      });
      const contextLimit =
        generation.contextWindowSize &&
        Number.isSafeInteger(generation.contextWindowSize) &&
        generation.contextWindowSize > 0
          ? generation.contextWindowSize
          : tokenLimit(generation.model, 'input');
      const provider = URL.canParse(generation.baseUrl ?? '')
        ? new URL(generation.baseUrl!).host
        : undefined;
      models.set(key, {
        key,
        modelId: generation.model,
        authType: generation.authType,
        name,
        ...(provider ? { provider } : {}),
        isCurrent,
        contextLimit,
        resolveReasoning: (preference, fallback) => {
          if (!option) return undefined;
          const current = preview(fallback, preference) ?? option;
          const effort = preference?.effort;
          return {
            enabled: current.currentValue !== 'none',
            effort:
              effort && efforts.includes(effort)
                ? effort
                : (normalizeReasoningEffort(current.currentValue) ??
                  normalizeReasoningEffort(option.currentValue) ??
                  metadata?.defaultEffort),
          };
        },
        ...(option
          ? {
              reasoning: {
                canEnable:
                  metadata?.canEnable !== false && override?.enabled !== false,
                canDisable: choices.includes('none'),
                efforts,
                effortEnablesThinking:
                  generation.reasoning !== false && override?.enabled !== false,
              },
            }
          : {}),
      });
    },
  );
  if (!status.initialized) {
    const detail = status.errors?.[0]?.error;
    throw new Error(
      detail
        ? `Unable to resolve model catalog: ${detail}`
        : 'Unable to resolve model catalog',
    );
  }
  const rows = [...models.values()];
  const counts = new Map<string, number>();
  const label = (model: WorkspacePreferenceModel) =>
    JSON.stringify([model.name, model.provider ?? model.authType]);
  for (const model of rows) {
    const id = label(model);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  for (const model of rows) {
    if ((counts.get(label(model)) ?? 0) > 1) {
      model.provider = `${model.provider ?? model.authType} · ${model.key.slice(-6)}`;
    }
  }
  return rows;
}

// 【補足】プロバイダー状態を組み立てる中核関数。2 つのモードがある:
//   - 通常モード（collectPreferenceModel 無し）: authType ごとのモデル一覧と現在モデルを含む状態を返す。
//   - 収集モード（collectPreferenceModel あり）: 各モデルの生成設定をコールバックへ渡すだけで、providers 内のモデル一覧は作らない。
// 主な手順:
//   1. 設定を読み込む（loadedSettings が渡されなければ loadSettings。信頼されないワークスペースは設定・.env を省く）。
//   2. 選択中の認証方式（設定 → 環境変数の順）と CLI 引数から生成設定を解決（resolveCliGenerationConfig）。
//   3. ModelsConfig（モデルレジストリ）を構築し、現在モデルが解決できなければ認証方式に合わせてフォールバックする。
//   4. 現在の baseUrl / registryBaseUrl を、フォールバック有無や設定由来かどうかで決める。
//   5. 表示対象のモデルを走査し、authType ごとにグループ化して ServeWorkspaceProviderModel を作る。
//   6. 例外が出たら initialized: false とエラー（URL の認証情報を除去済み）を返す（例外は外へ投げない）。
function buildWorkspaceProvidersStatus(
  workspaceCwd: string,
  acpChannelLive: boolean,
  options: WorkspaceProvidersStatusProviderOptions,
  loadedSettings?: LoadedSettings,
  collectPreferenceModel?: (
    generation: ContentGeneratorConfig,
    name: string,
    isCurrent: boolean,
    opaqueRoute: boolean,
  ) => void,
): ServeWorkspaceProvidersStatus {
  try {
    const loaded =
      loadedSettings ??
      loadSettings(
        workspaceCwd,
        options.env
          ? {
              skipLoadEnvironment: true,
              skipWorkspaceSettings: options.workspaceTrusted === false,
              workspaceTrusted: options.workspaceTrusted,
            }
          : {
              consumeCorruptionEnvVars: true,
              skipLoadEnvironment: options.workspaceTrusted === false,
              skipWorkspaceSettings: options.workspaceTrusted === false,
              workspaceTrusted: options.workspaceTrusted,
            },
      );
    const settings = loaded.merged;
    const env = options.env ?? snapshotProcessEnv();
    const selectedAuthType =
      settings.security?.auth?.selectedType ?? getAuthTypeFromEnv(env);
    const argv: CliGenerationConfigInputs['argv'] = {
      model: options.argv?.model,
      openaiApiKey: options.argv?.openaiApiKey,
      openaiBaseUrl: options.argv?.openaiBaseUrl,
      openaiLogging: options.argv?.openaiLogging,
      openaiLoggingDir: options.argv?.openaiLoggingDir,
    };
    const resolvedCliConfig = resolveCliGenerationConfig({
      argv,
      settings,
      selectedAuthType,
      env,
      deferReasoningEffort: collectPreferenceModel !== undefined,
    });
    const modelsConfig = new ModelsConfig({
      initialAuthType: resolvedCliConfig.authType,
      modelProvidersConfig: settings.modelProviders,
      providerProtocolConfig: settings.providerProtocol,
      generationConfig: resolvedCliConfig.generationConfig,
      generationConfigSources: resolvedCliConfig.sources,
      ...(collectPreferenceModel
        ? { initialRegistryBaseUrl: resolvedCliConfig.registryBaseUrl }
        : {}),
    });
    const currentAuth = resolvedCliConfig.authType;
    let currentModelId = (
      resolvedCliConfig.model ||
      modelsConfig.getModel() ||
      ''
    ).trim();
    const requestedModelId = currentModelId;
    if (
      currentAuth &&
      !modelsConfig.getResolvedModel(currentAuth, currentModelId)
    ) {
      modelsConfig.syncAfterAuthRefresh(currentAuth, currentModelId);
      currentModelId = (modelsConfig.getModel() || '').trim();
    }
    // 【補足】usedFallback: 要求されたモデルがレジストリに無く、別モデルへ切り替わったか。
    // modelCameFromSettings: 現在モデルが CLI 引数でなく settings.model.name から来たか。
    // これらで「どこの baseUrl を現在値として報告するか」を切り替える（下の入れ子の三項演算子）。
    const usedFallback = currentModelId !== requestedModelId;
    const hasCurrentModel = currentModelId.length > 0;
    const modelCameFromSettings =
      !argv.model && settings.model?.name?.trim() === currentModelId;
    const currentBaseUrl = usedFallback
      ? modelsConfig.getGenerationConfig().baseUrl
      : modelCameFromSettings && settings.model?.baseUrl !== undefined
        ? settings.model.baseUrl || undefined
        : resolvedCliConfig.sources['baseUrl']
          ? resolvedCliConfig.baseUrl || undefined
          : undefined;
    const currentRegistryBaseUrl =
      collectPreferenceModel || usedFallback
        ? modelsConfig.getCurrentRegistryBaseUrl()
        : modelCameFromSettings && currentAuth
          ? settings.model?.baseUrl !== undefined
            ? settings.model.baseUrl || null
            : (modelsConfig.getResolvedModel(currentAuth, currentModelId)
                ?.registryBaseUrl ?? null)
          : undefined;
    const models = modelsConfig.getAllConfiguredModels();
    const modelOptions = buildAcpModelOptions(models);
    const reasoningSnapshot = captureReasoningSnapshot(models);
    const currentAcpModelId = hasCurrentModel
      ? getCurrentAcpModelId(
          modelOptions,
          currentModelId,
          currentAuth,
          currentRegistryBaseUrl,
        )
      : undefined;
    const fastModelId =
      typeof settings.fastModel === 'string' && settings.fastModel.length > 0
        ? settings.fastModel
        : undefined;
    const visionModelId =
      typeof settings.visionModel === 'string' &&
      settings.visionModel.length > 0
        ? settings.visionModel
        : undefined;
    const approvalMode = resolveApprovalMode(settings);
    const providers = new Map<string, ServeWorkspaceProviderStatus>();
    for (const option of filterModelEntriesForDisplay(modelOptions)) {
      const { model, effectiveModelId, modelId } = option;
      if (model.isRuntimeModel) continue;
      const authType = String(model.authType);
      let provider = providers.get(authType);
      if (!provider) {
        provider = {
          kind: 'model_provider',
          status: 'ok',
          authType,
          current: false,
          models: [],
        };
        providers.set(authType, provider);
      }

      const isCurrent =
        currentAuth === model.authType && currentAcpModelId === modelId;
      const resolved = modelsConfig.getResolvedModel(
        model.authType,
        model.id,
        collectPreferenceModel
          ? (model.registryBaseUrl ?? null)
          : model.registryBaseUrl,
      );
      const generation: ContentGeneratorConfig = {
        ...resolved?.generationConfig,
        model: model.id,
        authType: model.authType,
        baseUrl: resolved?.baseUrl,
        reasoningSnapshot,
        reasoningRouteBaseUrl: model.registryBaseUrl ?? null,
      };
      // 【補足】opaqueRoute: ACP のモデル ID が「ルート ID」形式（ACP_ROUTE_ID_PREFIX = 'qwen-route:v1:' で始まる、
      // 中身を直接表さない不透明な ID）かどうか。
      const opaqueRoute = modelId.startsWith(ACP_ROUTE_ID_PREFIX);
      // 【補足】収集モードでは、画像専用（visionOnly）モデルを除き、baseUrl を補完して
      // コールバックへ渡し、通常の一覧作成はスキップする（continue）。
      if (collectPreferenceModel) {
        if (!model.visionOnly) {
          const baseUrl =
            model.registryBaseUrl ??
            resolveModelConfig({
              authType: model.authType,
              cli: { baseUrl: argv.openaiBaseUrl },
              settings: { baseUrl: settings.security?.auth?.baseUrl },
              env,
            }).config.baseUrl ??
            generation.baseUrl;
          collectPreferenceModel(
            { ...generation, baseUrl },
            model.label,
            isCurrent,
            opaqueRoute,
          );
        }
        continue;
      }
      const configOptions = buildModelReasoningRoutePreview(
        generation,
        resolveReasoningForModel(undefined, generation),
        settings.model?.reasoningEffort,
        opaqueRoute,
      );
      const configurationKey = getModelConfigurationKey(
        loaded,
        authType,
        model.id,
        model.registryBaseUrl,
      );
      const providerModel: ServeWorkspaceProviderModel = {
        ...(configurationKey ? { configurationKey } : {}),
        modelId,
        baseModelId: parseAcpBaseModelId(effectiveModelId),
        name: model.label,
        ...(model.description !== undefined
          ? { description: model.description }
          : {}),
        // A non-positive contextWindowSize is meaningless (the SDK rejects it
        // on the wire); treat it as unset and fall back to the estimate.
        // （0 以下の contextWindowSize は無意味（SDK が通信時に拒否する）ので、未設定として扱い推定値にフォールバックする）
        contextLimit:
          model.contextWindowSize !== undefined && model.contextWindowSize > 0
            ? model.contextWindowSize
            : tokenLimit(effectiveModelId),
        ...(model.modalities !== undefined
          ? { modalities: model.modalities }
          : {}),
        ...(model.baseUrl !== undefined
          ? { baseUrl: sanitizeProviderBaseUrl(model.baseUrl) }
          : {}),
        ...(model.envKey !== undefined ? { envKey: model.envKey } : {}),
        isCurrent,
        isRuntime: false,
        ...(configOptions ? { configOptions } : {}),
      };
      provider.models.push(providerModel);
      if (isCurrent) provider.current = true;
    }

    // 【補足】収集モードで、現在モデルがレジストリのどのエントリにも対応しない（registryBaseUrl が不明な）場合、
    // 現在モデルも 1 行として収集し、カタログから現在の選択が欠けないようにする。
    if (
      collectPreferenceModel &&
      currentAuth &&
      currentModelId &&
      currentRegistryBaseUrl === undefined
    ) {
      collectPreferenceModel(
        {
          ...modelsConfig.getGenerationConfig(),
          authType: currentAuth,
          model: currentModelId,
          reasoningSnapshot,
          reasoningRouteBaseUrl: null,
        },
        currentModelId,
        true,
        false,
      );
    }

    const current = buildCurrent(
      currentAuth,
      currentAcpModelId,
      currentBaseUrl,
      fastModelId,
      visionModelId,
    );

    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd,
      initialized: true,
      acpChannelLive,
      ...(current ? { current } : {}),
      approvalMode,
      providers: [...providers.values()],
      ...(resolvedCliConfig.warnings.length > 0
        ? {
            errors: resolvedCliConfig.warnings.map((warning) => ({
              kind: 'providers',
              status: 'warning' as const,
              error: sanitizeProviderWarning(warning),
            })),
          }
        : {}),
    };
  } catch (error) {
    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd,
      initialized: false,
      acpChannelLive,
      providers: [],
      errors: [
        {
          kind: 'providers',
          status: 'error',
          error: sanitizeProviderWarning(
            error instanceof Error ? error.message : String(error),
          ),
        },
      ],
    };
  }
}

// 【補足】settings.tools.approvalMode（ツール実行の承認モード）を正規化する。
// 大文字小文字・'_' と '-' の違い・ハイフン無しの 'autoedit' を吸収し、未知の値はデバッグログを出して AUTO にフォールバックする。
function resolveApprovalMode(settings: Settings): ApprovalMode {
  const value = settings.tools?.approvalMode;
  if (typeof value !== 'string') return ApprovalMode.AUTO;

  const normalized = value.trim().toLowerCase().replaceAll('_', '-');
  const mode = normalized === 'autoedit' ? ApprovalMode.AUTO_EDIT : normalized;
  if ((APPROVAL_MODES as readonly string[]).includes(mode)) {
    return mode as ApprovalMode;
  }

  if (value.trim().length > 0) {
    debugLogger.warn(
      `[workspace-providers-status] unrecognized approvalMode "${value}", falling back to auto`,
    );
  }
  return ApprovalMode.AUTO;
}

// 【補足】URL らしき文字列（scheme://...）と、URL の開始部分（scheme://）を探す正規表現。
// g フラグ付きの正規表現は lastIndex という内部状態を持つため、findNextUrlStart で毎回 lastIndex を設定してから exec する。
const URL_LIKE_PATTERN = /\b[A-Za-z][A-Za-z\d+.-]*:\/\/[^\s'"`<>]+/g;
const URL_START_PATTERN = /\b[A-Za-z][A-Za-z\d+.-]*:\/\//g;

// 【補足】警告・エラーメッセージ中の URL から認証情報を取り除く（API キー等をクライアントに漏らさないため）。
// メッセージを「URL の開始位置」で区切り、各区間（次の URL・改行まで）を sanitizeProviderWarningSegment で無害化して連結する。
// 例: "failed https://user:secret@host/v1" → "failed https://host/v1"
function sanitizeProviderWarning(warning: string): string {
  let result = '';
  let index = 0;
  let next = findNextUrlStart(warning, index);

  while (next) {
    result += warning.slice(index, next.index);

    const segmentEnd = findUrlSegmentEnd(warning, next.index, next.marker);
    const segment = warning.slice(next.index, segmentEnd);
    result += sanitizeProviderWarningSegment(segment, next.marker.length);

    index = segmentEnd;
    next = findNextUrlStart(warning, index);
  }

  return result + warning.slice(index);
}

function findNextUrlStart(
  value: string,
  from: number,
): { index: number; marker: string } | undefined {
  URL_START_PATTERN.lastIndex = from;
  const match = URL_START_PATTERN.exec(value);
  return match ? { index: match.index, marker: match[0] } : undefined;
}

function findUrlSegmentEnd(
  value: string,
  start: number,
  marker: string,
): number {
  const afterMarker = start + marker.length;
  const carriageReturn = value.indexOf('\r', afterMarker);
  const lineFeed = value.indexOf('\n', afterMarker);
  let lineEnd = value.length;
  if (carriageReturn !== -1) lineEnd = Math.min(lineEnd, carriageReturn);
  if (lineFeed !== -1) lineEnd = Math.min(lineEnd, lineFeed);

  const nextUrl = findNextUrlStart(value, afterMarker);

  return Math.min(lineEnd, nextUrl?.index ?? value.length);
}

// 【補足】1 区間の無害化。`scheme://user:pass@host` の形（@ の前に ':' を含むユーザー情報があり、@ の後がホスト名らしい）
// なら scheme:// と @ 以降だけを残す。
// それ以外は URL ごとに sanitizeProviderBaseUrl（acpModelUtils.ts）で無害化する。
function sanitizeProviderWarningSegment(
  segment: string,
  markerLength: number,
): string {
  const at = segment.indexOf('@', markerLength);
  if (
    at !== -1 &&
    hasCredentialPrefix(segment, markerLength, at) &&
    segment[at + 1] !== undefined &&
    /[A-Za-z0-9.[\]-]/.test(segment[at + 1])
  ) {
    return `${segment.slice(0, markerLength)}${segment.slice(at + 1)}`;
  }

  return segment.replace(URL_LIKE_PATTERN, (url) =>
    sanitizeProviderBaseUrl(url),
  );
}

function hasCredentialPrefix(
  segment: string,
  markerLength: number,
  at: number,
): boolean {
  const colon = segment.indexOf(':', markerLength);
  if (colon === -1 || colon > at) return false;
  const username = segment.slice(markerLength, colon);
  return !/[/?#\s'"`<>]/.test(username);
}

// 【補足】「現在の選択」（認証方式・モデル・baseUrl・高速モデル・画像モデル）を作る。全部未設定なら undefined。
function buildCurrent(
  authType: AuthType | undefined,
  modelId: string | undefined,
  baseUrl: string | undefined,
  fastModelId: string | undefined,
  visionModelId: string | undefined,
): ServeWorkspaceProviderCurrent | undefined {
  if (!authType && !modelId && !baseUrl && !fastModelId && !visionModelId)
    return undefined;
  return {
    ...(authType ? { authType: String(authType) } : {}),
    ...(modelId ? { modelId } : {}),
    ...(baseUrl ? { baseUrl: sanitizeProviderBaseUrl(baseUrl) } : {}),
    // The aux selectors persist as `authType:id\0baseUrl`; publish the
    // credential-stripped form like the neighbouring baseUrl field.
    // （補助モデルのセレクタは `authType:id\0baseUrl` 形式で保存されている。隣の baseUrl フィールドと同様に、
    // 認証情報を取り除いた形で公開する）
    ...(fastModelId
      ? { fastModelId: publicAuxModelSelectorValue(fastModelId) }
      : {}),
    ...(visionModelId
      ? { visionModelId: publicAuxModelSelectorValue(visionModelId) }
      : {}),
  };
}
