/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Dialog data + result wiring for the mounted OpenTUI dialog family (R2).
 *
 * The ported dialogs are presentational; ink fed them through hooks and
 * UIActions (DialogManager.tsx). The OpenTUI backend reproduces that feeding
 * here with plain functions over `Config` / `LoadedSettings`:
 *
 *  - model list entries + the ModelDialog selection pipeline
 *    (`applyModelSelection`): mode-specific validation, the runtime
 *    switch/setter (`Config.switchModel`, setFastModel/setVisionModel/
 *    setCompactionModel/setImageModel), and persistence only after the
 *    runtime change succeeded;
 *  - permission rules / workspace directories (+ mutation handlers),
 *  - MCP server inventory,
 *  - extension rows,
 *  - theme selection (useThemeCommand parity).
 *
 * 日本語
 * マウントされた OpenTUI ダイアログ群向けの、データ供給と結果処理の配線（R2）。
 *
 * 移植したダイアログは表示専用（presentational）で、ink 版ではフックと
 * UIActions（DialogManager.tsx）経由でデータが渡されていた。OpenTUI バックエンドは
 * その供給を、ここで `Config` / `LoadedSettings` を受け取る素の関数として再現する:
 *
 *  - モデル一覧のエントリと ModelDialog の選択パイプライン（`applyModelSelection`）:
 *    モードごとの検証、ランタイムの切り替え/設定（`Config.switchModel`、
 *    setFastModel/setVisionModel/setCompactionModel/setImageModel）、そして
 *    ランタイム変更が成功した後にのみ行う永続化;
 *  - 権限ルール / ワークスペースディレクトリ（＋変更ハンドラー）、
 *  - MCP サーバーの一覧（inventory）、
 *  - 拡張機能（extension）の行データ、
 *  - テーマ選択（useThemeCommand と同等）。
 */

// 【補足】このファイルの役割:
// OpenTUI のダイアログ部品（dialogs-model.tsx / dialogs-permissions.tsx / dialogs-mcp.tsx /
// dialogs-extensions.tsx / dialogs-theme.tsx 等）は「見た目だけ」なので、表示するデータの組み立てと、
// ユーザーが選んだ結果を Config・設定ファイルへ反映する処理をこのファイルに集めている。
// 主な呼び出し元は opentui-dialog-mount.tsx（各ダイアログをマウントする際に build*/apply* を呼ぶ）。
// 設定変更（settings.setValue）、プロセス環境変数（process.env）、MCP の OAuth 認証など
// 副作用を伴う処理が多い点に注意。ink 版の対応箇所（ModelDialog.tsx、useThemeCommand など）との
// 「パリティ（同等性）」を保つことが一貫した設計方針。
import { buildModelIdContext } from '@qwen-code/qwen-code-core/utils/modelId.js';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import { subscriptionErrorMessage } from '@qwen-code/qwen-code-core/qwen/subscription-errors.js';
import {
  checkAdvisorModelAvailability,
  isAdvisorModelEligible,
} from '../../config/advisor-model.js';
import process from 'node:process';
import { EventEmitter } from 'node:events';
import {
  AuthType,
  checkForExtensionUpdate,
  ExtensionUpdateState,
  getMCPServerStatus,
  isGatedMcpScope,
  isImageCapable,
  isImageGenerationCapable,
  logModelSlashCommand,
  matchesAnyServerPattern,
  MCPOAuthProvider,
  MCPOAuthTokenStorage,
  mcpServerRequiresOAuth,
  MCPServerStatus,
  ModelSlashCommandEvent,
  OAUTH_AUTH_URL_EVENT,
  OAUTH_DISPLAY_MESSAGE_EVENT,
  parseVisionModelSetting,
  redactUrlCredentials,
  removeMCPServerStatus,
  resolveModelId,
  SettingScope as CoreSettingScope,
} from '@qwen-code/qwen-code-core';
import type {
  Config,
  ContentGeneratorConfig,
  Extension,
  MCPServerConfig,
  ResolvedModelId,
} from '@qwen-code/qwen-code-core';
import { SettingScope } from '../../config/settings.js';
import type { LoadedSettings } from '../../config/settings.js';
import { loadMcpApprovals } from '../../config/mcpApprovals.js';
import { getPersistScopeForModelSelection } from '../../config/modelProvidersScope.js';
import { switchPrimaryModel } from '../models/primary-model-switch.js';
import { t } from '../../i18n/index.js';
import { extensionComponentsSummary } from '../../services/extension-components-summary.js';
import { publicProviderBaseUrl } from '../../utils/acpModelUtils.js';
import {
  filterModelEntriesForDisplay,
  sortModelEntriesForDisplay,
} from '../../utils/model-display-order.js';
import { getErrorMessage } from '../../utils/errors.js';
import { getToolInvalidReasons, isToolValid } from '../components/mcp/utils.js';
import { themeManager, AUTO_THEME_NAME } from '../themes/theme-manager.js';
import { applyOpenTuiTheme } from './theme.js';
import { getActiveOpenTuiTheme } from './theme-parity.js';
import {
  isSelectableVoiceModel,
  formatUnsupportedVoiceModelMessage,
} from '../voice/voice-model.js';
import {
  ADVISOR_OFF_OPTION,
  buildModelSelectionKey,
  encodeAuxModelSelector,
  encodeVisionModelSelector,
  maskApiKey,
  parseModelSelectionKey,
  type ModelDialogMode,
  type OpenTuiModelEntry,
} from './dialogs-model.js';
import type { PermissionRuleEntry } from './dialogs-permissions.js';
import type {
  McpResourceInfo,
  McpServerAction,
  McpServerInfo,
  McpToolInfo,
} from './dialogs-mcp.js';
import type { ExtensionRow } from './dialogs-extensions.js';

// 【補足】Advisor（助言役モデル）用のセレクター文字列 `authType:modelId[\0registryBaseUrl]` を作る。
// `\0`（NUL 文字）はモデル ID や URL に現れない区切り文字として使われている。
// `NonNullable<T>` は T から null/undefined を除いた型。
function advisorSelector(
  model: NonNullable<OpenTuiModelEntry['model']>,
): string {
  const selector = `${model.authType}:${model.id}`;
  // Registry-exact, matching the ink dialog's list key: this selector is both
  // the row key and the persisted value, and consumers compare it with `===`.
  // レジストリ上で厳密に一意になる形で、ink ダイアログのリストキーと一致させる:
  // このセレクターは行キーであり永続化される値でもあり、利用側は `===` で比較する。
  return model.isRuntimeModel
    ? selector
    : `${selector}\0${model.registryBaseUrl ?? ''}`;
}

/**
 * Model list parity of ModelDialog's `availableModelEntries`: runtime entries
 * are listed (tagged) outside image mode, QWEN_OAUTH models only under that
 * auth type, imageOnly/fastOnly/voiceOnly/visionOnly entries only in their
 * own selector modes, and image-mode rows additionally must resolve through
 * `Config.resolveImageGenerationModel`. Rows are keyed like ink's option
 * values: runtime rows by their `$runtime|...` snapshot id, registry rows by
 * `authType::modelId[\0baseUrl]`. The raw registry entry travels on `model`
 * so selection-time validation matches the ink dialog.
 *
 * 日本語
 * ModelDialog の `availableModelEntries` と同等のモデル一覧: ランタイムエントリは
 * image モード以外で（タグ付きで）表示し、QWEN_OAUTH のモデルはその認証方式のときだけ、
 * imageOnly/fastOnly/voiceOnly/visionOnly のエントリはそれぞれ対応するセレクターモードでのみ
 * 表示する。さらに image モードの行は `Config.resolveImageGenerationModel` で解決できる
 * 必要がある。行キーは ink の選択肢の値と同じ: ランタイム行は `$runtime|...` の
 * スナップショット ID、レジストリ行は `authType::modelId[\0baseUrl]`。生のレジストリ
 * エントリを `model` に載せて運ぶので、選択時の検証が ink ダイアログと一致する。
 *
 * 【補足】処理の流れ:
 * 1. advisor モードなら先頭に「Off（Advisor 無効）」行を置く
 * 2. 全設定済みモデルをモードごとの条件でフィルタ
 * 3. ランタイム/提供終了（QWEN_OAUTH）の注記を description に付けてエントリ化
 * 4. 表示用フィルタ（サブスクリプション状態に応じた絞り込み）、primary モードのみ並べ替え
 * 呼び出し元: opentui-dialog-mount.tsx（model ダイアログのマウント時）。
 */
export function buildModelEntries(
  config: Config | null | undefined,
  mode: ModelDialogMode,
  subscriptionSignedIn?: boolean,
): OpenTuiModelEntry[] {
  const allModels = config?.getAllConfiguredModels?.() ?? [];
  const authType = config?.getAuthType?.();
  const entries: OpenTuiModelEntry[] =
    mode === 'advisor'
      ? [
          {
            key: ADVISOR_OFF_OPTION,
            value: ADVISOR_OFF_OPTION,
            authType: '',
            modelId: '',
            label: t('Off'),
            description: t('Disable Advisor'),
          },
        ]
      : [];
  for (const model of allModels) {
    if (
      mode === 'advisor' &&
      (!isAdvisorModelEligible(model, true) ||
        !config ||
        !checkAdvisorModelAvailability(config, advisorSelector(model))
          .available)
    )
      continue;
    if (mode === 'image') {
      // ink gates on isImageGenerationCapable (not just imageOnly): dual-role
      // models with supportsImageGeneration and visionOnly image-capable
      // models must both appear in the image selector.
      // ink は（imageOnly だけでなく）isImageGenerationCapable で判定する: supportsImageGeneration を
      // 持つ兼用モデルも、画像生成可能な visionOnly モデルも、両方 image セレクターに出す必要がある。
      if (model.isRuntimeModel || !isImageGenerationCapable(model)) continue;
      const selector = encodeVisionModelSelector(
        buildModelSelectionKey(model.authType, model.id, model.baseUrl),
      );
      if (config?.resolveImageGenerationModel?.(selector) === undefined) {
        continue;
      }
    }
    if (mode !== 'image' && model.imageOnly) continue;
    if (!model.isRuntimeModel) {
      if (
        model.authType === AuthType.QWEN_OAUTH &&
        authType !== AuthType.QWEN_OAUTH
      ) {
        continue;
      }
      if (mode !== 'fast' && mode !== 'advisor' && model.fastOnly) continue;
      if (mode !== 'voice' && model.voiceOnly) continue;
      // ink keeps visionOnly models in vision AND image mode
      // (ModelDialog.tsx: isVisionModelMode || isImageModelMode || !m.visionOnly).
      // ink は visionOnly モデルを vision モードと image モードの両方で残す
      // （ModelDialog.tsx の条件 isVisionModelMode || isImageModelMode || !m.visionOnly）。
      if (mode !== 'vision' && mode !== 'image' && model.visionOnly) continue;
    }
    const key =
      model.isRuntimeModel && model.runtimeSnapshotId
        ? model.runtimeSnapshotId
        : mode === 'advisor'
          ? advisorSelector(model)
          : buildModelSelectionKey(
              String(model.authType ?? ''),
              model.id,
              model.baseUrl,
            );
    const isRuntime = model.isRuntimeModel ?? false;
    const isQwenOAuth = model.authType === AuthType.QWEN_OAUTH;
    // ink folds the runtime / discontinued markers into the row description as
    // well as its title, so a runtime model with no description of its own still
    // gets an explanatory line under the title.
    // ink はランタイム / 提供終了（discontinued）の印をタイトルだけでなく行の説明文にも
    // 織り込むので、自前の説明を持たないランタイムモデルでもタイトルの下に説明行が出る。
    let description = model.description ?? '';
    if (isRuntime) {
      description = description ? `${description} (Runtime)` : 'Runtime model';
    }
    if (isQwenOAuth && !isRuntime) {
      description = t('Discontinued — switch to Coding Plan or API Key');
    }
    entries.push({
      key,
      value: key,
      authType: String(model.authType ?? ''),
      label: model.label || model.id,
      modelId: model.id,
      ...(description ? { description } : {}),
      isRuntime,
      isQwenOAuth,
      ...(model.modalities ? { modalities: model.modalities } : {}),
      ...(model.contextWindowSize
        ? { contextWindowSize: model.contextWindowSize }
        : {}),
      ...(model.baseUrl ? { baseUrl: model.baseUrl } : {}),
      ...(model.envKey ? { envKey: model.envKey } : {}),
      model,
    });
  }
  const visibleEntries = filterModelEntriesForDisplay(
    entries,
    subscriptionSignedIn,
  );
  return mode === 'primary'
    ? sortModelEntriesForDisplay(visibleEntries)
    : visibleEntries;
}

/** Parity of ModelDialog's `resolvePersistScope`. （ModelDialog の `resolvePersistScope` と同等） */
// 【補足】モデル選択をどの設定ファイル（ユーザー ~/.qwen/settings.json か、
// ワークスペース <project>/.qwen/settings.json か）に保存するかを決める。
// 明示指定が無ければ getPersistScopeForModelSelection の既定ロジックに委ねる。
export function resolveModelPersistScope(
  settings: LoadedSettings,
  persistScope?: 'workspace' | 'user',
): SettingScope {
  // Workspace settings are ignored when untrusted, so fall back to user scope.
  // 未信頼フォルダではワークスペース設定が無視されるので、ユーザースコープにフォールバックする。
  if (persistScope === 'workspace' && !settings.isTrusted) {
    return SettingScope.User;
  }
  if (persistScope === 'workspace') return SettingScope.Workspace;
  if (persistScope === 'user') return SettingScope.User;
  return getPersistScopeForModelSelection(settings);
}

/**
 * Parity of `shareableAuxSelector` in ModelDialog.tsx: workspace settings are
 * shareable (`<project>/.qwen/settings.json` gets committed), so only a
 * provably public endpoint may be persisted there; otherwise drop just the
 * `\0baseUrl` disambiguator, matching the policy in
 * serve/routes/workspace-models.ts. `publicProviderBaseUrl` is the fail-closed
 * of the two URL predicates — it also rejects query/hash secrets — and a kept
 * URL stays byte-identical, which `Config.pinnedAuxEndpoint` requires.
 *
 * 日本語
 * ModelDialog.tsx の `shareableAuxSelector` と同等: ワークスペース設定は共有されうる
 * （`<project>/.qwen/settings.json` はコミットされる）ため、公開エンドポイントだと証明できる
 * 場合だけそこに永続化してよい。そうでなければ `\0baseUrl` の識別子部分だけを落とす。
 * これは serve/routes/workspace-models.ts のポリシーと一致する。`publicProviderBaseUrl` は
 * 2 つある URL 判定のうち安全側に倒れる（fail-closed）方で、クエリ/ハッシュに含まれる秘密も
 * 拒否する。残す URL はバイト単位で同一のままにする（`Config.pinnedAuxEndpoint` がそれを要求する）。
 *
 * 【補足】セキュリティ上の配慮: 社内エンドポイントや認証情報入り URL がリポジトリに
 * コミットされて漏れるのを防ぐ。
 */
function shareableAuxSelector(selector: string, scope: SettingScope): string {
  if (scope !== SettingScope.Workspace) return selector;
  const sep = selector.indexOf('\0');
  if (sep === -1) return selector;
  const endpoint = selector.slice(sep + 1);
  return publicProviderBaseUrl(endpoint) === endpoint
    ? selector
    : selector.slice(0, sep);
}

/** Parity of `endpointNotSavedNote` in ModelDialog.tsx. （ModelDialog.tsx の `endpointNotSavedNote` と同等。エンドポイントを保存しなかった場合の注記を返す） */
function endpointNotSavedNote(selector: string, persisted: string): string {
  return selector === persisted
    ? ''
    : t(' (endpoint not saved: project settings are shared)');
}

/**
 * The selection key to highlight when the `/model` dialog opens (ink
 * ModelDialog `preferredKey` parity): the active runtime snapshot or the
 * current auth/model/baseUrl row in primary mode, and the entry owning the
 * persisted selector in the auxiliary modes (fast/voice/vision/compaction/
 * image). Returns undefined when nothing matches (the dialog then starts on
 * the first row, as in ink's `initialIndex === -1 → 0` fallback).
 *
 * 日本語
 * `/model` ダイアログを開いたときにハイライトする選択キー（ink ModelDialog の `preferredKey` と同等）:
 * primary モードでは有効なランタイムスナップショット、または現在の auth/model/baseUrl の行。
 * 補助モード（fast/voice/vision/compaction/image）では永続化されたセレクターに対応するエントリ。
 * 一致するものが無ければ undefined を返す（その場合ダイアログは先頭行から始まる。ink の
 * `initialIndex === -1 → 0` のフォールバックと同じ）。
 *
 * 【補足】引数を 1 つのオブジェクトで受け取り、関数冒頭で分割代入（destructuring）している。
 * Java の引数オブジェクト（パラメータオブジェクト）パターンに相当する。
 */
export function computeModelDialogInitialKey(params: {
  config: Config | null | undefined;
  settings: LoadedSettings;
  entries: readonly OpenTuiModelEntry[];
  mode: ModelDialogMode;
}): string | undefined {
  const { config, settings, entries, mode } = params;
  if (entries.length === 0) return undefined;
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));

  if (mode === 'advisor') {
    // 【補足】advisor 設定が無ければ「Off」行、解決できなければ entries[1]（Off の次＝最初のモデル）を選ぶ。
    const setting = config?.getAdvisorModel();
    if (!setting) return ADVISOR_OFF_OPTION;
    try {
      const endpointIndex = setting.indexOf('\0');
      const selector = resolveModelId(
        setting.split('\0')[0],
        config ? buildModelIdContext(config) : {},
      );
      const match =
        selector &&
        entries.find(
          ({ model }) =>
            model &&
            model.id === selector.modelId &&
            (!selector.authType || model.authType === selector.authType) &&
            (endpointIndex < 0 ||
              (!model.isRuntimeModel &&
                (model.registryBaseUrl ?? '') ===
                  setting.slice(endpointIndex + 1))),
        );
      return match?.key ?? entries[1]?.key ?? ADVISOR_OFF_OPTION;
    } catch {
      return entries[1]?.key ?? ADVISOR_OFF_OPTION;
    }
  }

  if (mode === 'primary') {
    const snapshotId = config?.getActiveRuntimeModelSnapshot?.()?.id?.trim();
    if (snapshotId && byKey.has(snapshotId)) return snapshotId;

    const rawModel = config?.getModel();
    const modelId =
      typeof rawModel === 'string'
        ? rawModel
        : ((rawModel as { id?: string } | undefined)?.id ?? undefined);
    if (!modelId) return undefined;
    const baseUrl = config?.getContentGeneratorConfig?.()?.baseUrl;
    const authType = String(config?.getAuthType?.() ?? '');
    const exact = buildModelSelectionKey(authType, modelId, baseUrl);
    if (byKey.has(exact)) return exact;
    // No same-provider row (e.g. baseUrl drift): any same-id row beats
    // defaulting to the list head.
    // 同じプロバイダーの行が無い場合（例: baseUrl のずれ）でも、同じ ID の行なら
    // リスト先頭をデフォルトにするよりはましなので、それを選ぶ。
    return entries.find((entry) => entry.modelId === modelId)?.key;
  }

  // 【補足】補助モード: モードに対応する設定値（fastModel 等）を三項演算子の連鎖で選ぶ。
  const rawSetting =
    mode === 'fast'
      ? settings.merged.fastModel
      : mode === 'voice'
        ? settings.merged.voiceModel
        : mode === 'vision'
          ? settings.merged.visionModel
          : mode === 'compaction'
            ? settings.merged.compactionModel
            : settings.merged.imageModel;
  if (typeof rawSetting !== 'string' || !rawSetting.trim()) return undefined;
  const trimmed = rawSetting.trim();
  if (byKey.has(trimmed)) return trimmed;
  const parsed = parseVisionModelSetting(trimmed);
  if (!parsed) return undefined;
  // Core splits only on a known-AuthType prefix — model IDs may themselves
  // contain colons (e.g. gpt-4o:online), which a raw first-colon split
  // mangles (ink: parsed*ModelSetting in ModelDialog).
  // core は既知の AuthType 接頭辞のところでだけ分割する — モデル ID 自体がコロンを含みうる
  // （例: gpt-4o:online）ため、単純に最初のコロンで分割すると壊れる
  // （ink では ModelDialog の parsed*ModelSetting 系）。
  let resolved: ResolvedModelId | undefined;
  try {
    resolved = resolveModelId(parsed.selector);
  } catch {
    resolved = undefined;
  }
  if (!resolved) return undefined;
  const selectorModelId = resolved.modelId;
  const selectorAuth = resolved.authType
    ? String(resolved.authType)
    : undefined;
  const match = entries.find((entry) => {
    if (entry.modelId !== selectorModelId) return false;
    if (selectorAuth && entry.authType !== selectorAuth) return false;
    if (parsed.baseUrl && entry.baseUrl !== parsed.baseUrl) return false;
    return true;
  });
  return match?.key ?? entries.find((e) => e.modelId === selectorModelId)?.key;
}

function persistScopeSuffix(persistScope?: 'workspace' | 'user'): string {
  return persistScope === 'workspace'
    ? t(' (this project)')
    : persistScope === 'user'
      ? t(' (global)')
      : '';
}

/** Parity of ModelDialog's `hydrateApiKeyEnvFromSettings`. （ModelDialog の `hydrateApiKeyEnvFromSettings` と同等） */
// 【補足】モデルが API キーを読む環境変数（envKey）がプロセス環境に未設定で、
// settings.json の `env` セクションに値があれば、それを process.env に書き込む。
// モデル切り替え直後のコンテンツジェネレーター初期化で API キーが見つかるようにするため。
function hydrateApiKeyEnvFromSettings(
  settings: LoadedSettings,
  envKey: string | undefined,
): void {
  if (!envKey || process.env[envKey]) {
    return;
  }
  const settingsEnvValue = (
    settings?.merged?.env as Record<string, unknown> | undefined
  )?.[envKey];
  if (
    typeof settingsEnvValue === 'string' &&
    settingsEnvValue.trim().length > 0
  ) {
    process.env[envKey] = settingsEnvValue;
  }
}

/** Outcome of one model-dialog selection (parity of ModelDialog.handleSelect). （モデルダイアログでの 1 回の選択結果。ModelDialog.handleSelect と同等） */
// 【補足】`ok` を判別子にした結果型（Result 型）。例外を投げる代わりに成功/失敗を値で返し、
// 呼び出し側は `if (outcome.ok)` で分岐すると message / error のどちらがあるか型で確定する。
export type ModelSelectionOutcome =
  /** Apply succeeded; the dialog closes; `message` goes to the history. （適用成功。ダイアログは閉じ、`message` は履歴に出る） */
  | { ok: true; message?: string }
  /** Validation/runtime switch failed; the dialog stays open with `error`. （検証またはランタイム切り替えに失敗。ダイアログは `error` を表示したまま開いている） */
  | { ok: false; error: string };

// 【補足】applyModelSelection の引数オブジェクト。
export interface ApplyModelSelectionParams {
  config: Config | null | undefined;
  settings: LoadedSettings;
  /** The entries the dialog shows (selection-time validation input). （ダイアログが表示しているエントリ。選択時の検証の入力になる） */
  entries: readonly OpenTuiModelEntry[];
  mode: ModelDialogMode;
  selectionKey: string;
  persistScope?: 'workspace' | 'user';
}

/**
 * Parity of ModelDialog's `handleSelect`: mode-specific validation and the
 * runtime switch/setter come FIRST; settings are persisted only after the
 * runtime change succeeded. Fast/vision/compaction/image modes write their
 * own setting key (`fastModel` / `visionModel` / `compactionModel` /
 * `imageModel`) — never the generic `model.name` — and primary mode calls
 * `Config.switchModel` before persisting `model.name` / `model.baseUrl`.
 * Validation failures return the error so the dialog stays open.
 *
 * 日本語
 * ModelDialog の `handleSelect` と同等: モードごとの検証とランタイムの切り替え/設定を「先に」行い、
 * ランタイム変更が成功した後にのみ設定を永続化する。fast/vision/compaction/image モードは
 * それぞれ専用の設定キー（`fastModel` / `visionModel` / `compactionModel` / `imageModel`）に
 * 書き込み、汎用の `model.name` には決して書かない。primary モードは `model.name` /
 * `model.baseUrl` を永続化する前に `Config.switchModel` を呼ぶ。検証に失敗したら
 * エラーを返し、ダイアログは開いたままになる。
 *
 * 【補足】モード別の分岐（上から順に評価され、該当したところで return）:
 * - advisor: Off か選択モデルを setAdvisorModel → ユーザー設定 advisorModel に保存
 * - voice: 音声文字起こし対応か・ID 重複が無いかを検査して voiceModel に保存（ランタイム設定は無し）
 * - fast / vision / compaction / image: Config の setter でランタイムに即時反映 → 設定に保存
 * - primary（それ以外）: 提供終了の Qwen OAuth をブロック → switchPrimaryModel で切り替え →
 *   成功時のみ model.name / model.baseUrl / security.auth.selectedType を保存
 * async 関数なので戻り値は Promise。呼び出し元（opentui-dialog-mount.tsx）が await して結果を表示する。
 */
export async function applyModelSelection(
  params: ApplyModelSelectionParams,
): Promise<ModelSelectionOutcome> {
  const { config, settings, entries, mode, selectionKey, persistScope } =
    params;
  const selectedEntry = entries.find((entry) => entry.key === selectionKey);
  const scopeSuffix = persistScopeSuffix(persistScope);

  if (mode === 'advisor') {
    if (!config) return { ok: false, error: t('Configuration not available.') };
    const off = selectionKey === ADVISOR_OFF_OPTION;
    if (!off && !selectedEntry?.model)
      return { ok: false, error: t('Selected Advisor model is unavailable.') };
    hydrateApiKeyEnvFromSettings(settings, selectedEntry?.model?.envKey);
    // 【補足】`!`（非 null アサーション）は「ここでは null/undefined でない」とコンパイラに伝える構文。
    // 直前の `!off && !selectedEntry?.model` チェックで保証済みのため使っている。
    const selector = off ? undefined : advisorSelector(selectedEntry!.model!);
    if (selector && !checkAdvisorModelAvailability(config, selector).available)
      return { ok: false, error: t('Selected Advisor model is unavailable.') };
    try {
      if ((await config.setAdvisorModel(selector)) === false)
        return { ok: false, error: t('Advisor configuration is unavailable.') };
      settings.setValue(SettingScope.User, 'advisorModel', selector ?? '');
      return {
        ok: true,
        message: selector
          ? t('Advisor set to {{model}}', { model: selector.split('\0')[0] })
          : t('Advisor disabled'),
      };
    } catch (error) {
      return { ok: false, error: getErrorMessage(error) };
    }
  }

  if (mode === 'voice') {
    if (!selectedEntry?.model) {
      return { ok: false, error: t('Selected voice model is unavailable.') };
    }
    const voiceModel = selectedEntry.model.id;
    if (!isSelectableVoiceModel(selectedEntry.model)) {
      return {
        ok: false,
        error: formatUnsupportedVoiceModelMessage(voiceModel),
      };
    }
    const matchingEntries = entries.filter(
      (entry) => entry.model?.id === voiceModel,
    );
    if (matchingEntries.length > 1) {
      return {
        ok: false,
        error: t(
          "Voice model '{{model}}' is configured more than once. Remove duplicate model ids before selecting it for voice transcription.",
          { model: voiceModel },
        ),
      };
    }
    const scope = resolveModelPersistScope(settings, persistScope);
    settings.setValue(scope, 'voiceModel', voiceModel);
    return {
      ok: true,
      message: `${t('Voice Model')}: ${voiceModel}${scopeSuffix}`,
    };
  }

  hydrateApiKeyEnvFromSettings(settings, selectedEntry?.model?.envKey);

  // Fast model mode: save authType:modelId (plus the baseUrl endpoint
  // disambiguator when the row carries one) so duplicate model ids across
  // providers bind the selected provider's credentials.
  //
  // 日本語
  // fast モデルモード: authType:modelId（行が baseUrl を持つ場合はエンドポイント識別子も）を保存する。
  // こうすることで、複数プロバイダーに同じモデル ID があっても選んだプロバイダーの認証情報に結び付く。
  if (mode === 'fast') {
    const fastModel = encodeAuxModelSelector(selectionKey);
    // Sync the runtime Config so forked agents pick up the change immediately.
    // ランタイムの Config に同期し、フォークされたエージェントが即座に変更を拾えるようにする。
    config?.setFastModel?.(fastModel);
    const scope = resolveModelPersistScope(settings, persistScope);
    // The shareable workspace file only ever receives a provably public
    // endpoint; this session's in-memory pin keeps the picked row.
    // 共有されうるワークスペース設定ファイルには公開と証明できるエンドポイントだけを書く。
    // このセッションのメモリ上の固定（pin）は選んだ行のまま保持される。
    const persistedFastModel = shareableAuxSelector(fastModel, scope);
    settings.setValue(scope, 'fastModel', persistedFastModel);
    return {
      ok: true,
      message: `${t('Fast Model')}: ${persistedFastModel.split('\0')[0]}${scopeSuffix}${endpointNotSavedNote(fastModel, persistedFastModel)}`,
    };
  }

  if (mode === 'vision') {
    const visionModel = encodeVisionModelSelector(selectionKey);
    const visionModelDisplay =
      parseVisionModelSetting(visionModel)?.selector ?? visionModel;
    // Pinning the primary itself is ignored by the bridge at runtime, so
    // reject it here instead of persisting a dead pin and reporting success.
    // 現在の primary モデル自身を固定してもランタイムではブリッジに無視されるので、
    // 無意味な固定を保存して成功と報告するのではなく、ここで拒否する。
    if (
      selectedEntry?.model &&
      config?.isCurrentPrimaryModel?.(selectedEntry.model)
    ) {
      return {
        ok: false,
        error: t(
          "'{{model}}' is the current primary model and cannot be used as the vision bridge.",
          { model: visionModelDisplay },
        ),
      };
    }
    // Sync runtime Config so the vision bridge picks it up without a restart.
    // ランタイムの Config に同期し、再起動なしで vision ブリッジが拾えるようにする。
    config?.setVisionModel?.(visionModel);
    const scope = resolveModelPersistScope(settings, persistScope);
    settings.setValue(scope, 'visionModel', visionModel);
    // Honor the pin even if the model isn't image-capable, but warn — the
    // bridge will send images to it.
    // 画像対応でないモデルでも固定は尊重するが警告する — ブリッジはそのモデルに画像を送るため。
    // 【補足】vision ブリッジ: primary モデルが画像を扱えないとき、画像の解釈を別モデルに任せる仕組み。
    const visionWarning =
      selectedEntry?.model && !isImageCapable(selectedEntry.model)
        ? `\n${t("⚠ '{{model}}' is not a known image-capable model; the vision bridge may fail on images.", { model: visionModelDisplay })}`
        : '';
    return {
      ok: true,
      message: `${t('Vision Model')}: ${visionModelDisplay}${scopeSuffix}${visionWarning}`,
    };
  }

  if (mode === 'compaction') {
    if (!selectedEntry || !config) {
      return {
        ok: false,
        error: t('Selected compaction model is unavailable.'),
      };
    }
    const compactionModelId = encodeAuxModelSelector(selectionKey);
    // Sync runtime Config so the compression service picks it up immediately.
    // ランタイムの Config に同期し、圧縮（コンテキスト圧縮）サービスが即座に拾えるようにする。
    config.setCompactionModel(compactionModelId);
    const scope = resolveModelPersistScope(settings, persistScope);
    const persistedCompactionModel = shareableAuxSelector(
      compactionModelId,
      scope,
    );
    settings.setValue(scope, 'compactionModel', persistedCompactionModel);
    return {
      ok: true,
      message: `${t('Compaction Model')}: ${persistedCompactionModel.split('\0')[0]}${scopeSuffix}${endpointNotSavedNote(compactionModelId, persistedCompactionModel)}`,
    };
  }

  if (mode === 'image') {
    if (!selectedEntry || !config) {
      return { ok: false, error: t('Selected image model is unavailable.') };
    }
    const imageModel = encodeVisionModelSelector(selectionKey);
    const imageModelDisplay =
      parseVisionModelSetting(imageModel)?.selector ?? imageModel;
    if (!config.resolveImageGenerationModel?.(imageModel)) {
      return {
        ok: false,
        error: t(
          "'{{model}}' must declare a valid HTTPS baseUrl and credential environment variable.",
          { model: imageModelDisplay },
        ),
      };
    }
    await config.setImageModel(imageModel);
    const scope = resolveModelPersistScope(settings, persistScope);
    settings.setValue(scope, 'imageModel', imageModel);
    return {
      ok: true,
      message: `${t('Image Model')}: ${imageModelDisplay}${scopeSuffix}`,
    };
  }

  // Primary mode. Block selection of discontinued qwen-oauth models
  // (only block non-runtime OAuth; runtime OAuth models from existing
  // cached tokens are still allowed to work until the server rejects them).
  //
  // 日本語
  // primary モード。提供終了した qwen-oauth モデルの選択をブロックする
  // （ブロックするのは非ランタイムの OAuth だけ。既存のキャッシュ済みトークンによる
  // ランタイム OAuth モデルは、サーバーに拒否されるまでは引き続き使える）。
  const isQwenOAuthSelection =
    selectionKey.startsWith(`${AuthType.QWEN_OAUTH}::`) ||
    (selectionKey.startsWith('$runtime|') &&
      selectionKey.split('|')[1] === AuthType.QWEN_OAUTH);
  const isRuntimeOAuthSelection = selectionKey.startsWith(
    `$runtime|${AuthType.QWEN_OAUTH}|`,
  );
  if (isQwenOAuthSelection && !isRuntimeOAuthSelection) {
    return {
      ok: false,
      error: t(
        'Qwen OAuth free tier was discontinued on 2026-04-15. Please select a model from another provider or run /auth to switch.',
      ),
    };
  }

  if (!config) {
    return { ok: true };
  }

  // Runtime model format: $runtime|${authType}|${modelId}
  // ランタイムモデルの形式: $runtime|${authType}|${modelId}
  const isRuntime = selectionKey.startsWith('$runtime|');
  const authType = config.getAuthType?.();
  let selectedAuthType: AuthType;
  let modelId: string;
  let selectedBaseUrl: string | undefined;
  if (isRuntime) {
    const parts = selectionKey.split('|');
    selectedAuthType = (
      parts.length >= 2 && parts[0] === '$runtime' ? parts[1] : authType
    ) as AuthType;
    modelId = selectionKey; // Pass the full snapshot ID to switchModel （switchModel にはスナップショット ID 全体を渡す）
  } else {
    const parsed = parseModelSelectionKey(selectionKey);
    selectedAuthType = (parsed.authType || authType) as AuthType;
    modelId = parsed.modelId;
    selectedBaseUrl = parsed.baseUrl;
  }

  // 【補足】実際のモデル切り替え（ui/models/primary-model-switch.ts の switchPrimaryModel）。
  // 別の認証方式から Qwen OAuth へ切り替える場合は、キャッシュ済み認証情報を必須にする
  // （ブラウザでの OAuth フローを新たに始めないため【推測】）。
  // 切り替え後の ContentGeneratorConfig（実際に使われる model/baseUrl/apiKey）を after に取得する。
  let after: ContentGeneratorConfig | undefined;
  try {
    await switchPrimaryModel(config, settings, selectedAuthType, modelId, {
      ...(selectedAuthType !== authType &&
      selectedAuthType === AuthType.QWEN_OAUTH
        ? { requireCachedCredentials: true }
        : {}),
      baseUrl: selectedBaseUrl,
    });
    if (!isRuntime) {
      logModelSlashCommand(config, new ModelSlashCommandEvent(modelId));
    }
    after = config.getContentGeneratorConfig?.();
  } catch (e) {
    if (e instanceof SubscriptionOAuthError) {
      return { ok: false, error: t(subscriptionErrorMessage(e)) };
    }
    const baseErrorMessage = e instanceof Error ? e.message : String(e);
    // Use parsed modelId for display to avoid showing raw selection key
    // (which contains invisible \0 separator between modelId and baseUrl).
    // 生の選択キー（modelId と baseUrl の間に不可視の \0 区切りを含む）を表示しないよう、
    // 表示には解析済みの modelId を使う。
    const displayModelId = isRuntime
      ? modelId
      : parseModelSelectionKey(selectionKey).modelId;
    const errorPrefix = isRuntime
      ? 'Failed to switch to runtime model.'
      : `Failed to switch model to '${displayModelId}'.`;
    return { ok: false, error: `${errorPrefix}\n\n${baseErrorMessage}` };
  }

  const effectiveAuthType = after?.authType ?? selectedAuthType ?? authType;
  const effectiveModelId = after?.model ?? modelId;
  // Persist the selected provider's baseUrl so the right provider is restored
  // next launch when several share the same id; fall back to the picker
  // entry's baseUrl. Runtime models are keyed by snapshot id, so no
  // disambiguator.
  //
  // 日本語
  // 複数のプロバイダーが同じ ID を共有するとき次回起動で正しいプロバイダーが復元されるよう、
  // 選んだプロバイダーの baseUrl を永続化する。無ければピッカーのエントリの baseUrl に
  // フォールバックする。ランタイムモデルはスナップショット ID がキーなので識別子は不要。
  const effectiveBaseUrl = isRuntime
    ? undefined
    : (after?.baseUrl ?? selectedEntry?.model?.baseUrl);

  // Persist only after the runtime switch succeeded.
  // ランタイムの切り替えが成功した後にのみ永続化する。
  const scope = resolveModelPersistScope(settings, persistScope);
  settings.setValue(scope, 'model.name', effectiveModelId);
  settings.setValue(scope, 'model.baseUrl', effectiveBaseUrl ?? '');
  if (effectiveAuthType) {
    settings.setValue(scope, 'security.auth.selectedType', effectiveAuthType);
  }

  // 【補足】結果メッセージ。API キーは maskApiKey で伏せ字にしてから履歴に出す（秘密情報の漏えい防止）。
  const baseUrl = after?.baseUrl ?? t('(default)');
  const maskedKey = maskApiKey(after?.apiKey);
  return {
    ok: true,
    message:
      effectiveAuthType === AuthType.QWEN_SUBSCRIPTION
        ? t('Model: {{model}}', { model: effectiveModelId }) + scopeSuffix
        : `authType: ${effectiveAuthType ?? `(${t('none')})`}` +
          `\n` +
          `Using ${isRuntime ? 'runtime ' : ''}model: ${effectiveModelId}${scopeSuffix}` +
          `\n` +
          `Base URL: ${baseUrl}` +
          `\n` +
          `API key: ${maskedKey}`,
  };
}

function persistScopeToSettingScope(
  persistScope: 'workspace' | 'user',
): SettingScope {
  return persistScope === 'workspace'
    ? SettingScope.Workspace
    : SettingScope.User;
}

/** Parity of useThemeCommand's handleThemeSelect (cancel = undefined). （useThemeCommand の handleThemeSelect と同等。キャンセルは themeName = undefined で表す） */
export interface ThemeSelectionResult {
  applied?: string;
  error?: string;
}

// 【補足】テーマ選択の適用。手順:
// 1. undefined（キャンセル）なら何もしない
// 2. auto / 組み込み / カスタム（ユーザー＋ワークスペース設定をマージ）のいずれかに存在するか確認
// 3. 指定スコープの ui.theme に保存し、カスタムテーマを再読み込み
// 4. マージ後の実効テーマを themeManager に設定し、OpenTUI 側の配色にも反映（applyOpenTuiTheme）
// 注意: 保存したスコープより優先度の高いスコープに別テーマがあれば、実効テーマはそちらになる。
export function applyThemeSelection(
  settings: LoadedSettings,
  themeName: string | undefined,
  scope: SettingScope,
): ThemeSelectionResult {
  if (themeName === undefined) {
    return {};
  }
  const mergedCustomThemes = {
    ...(settings.user.settings.ui?.customThemes || {}),
    ...(settings.workspace.settings.ui?.customThemes || {}),
  };
  const isAuto = themeName === AUTO_THEME_NAME;
  const isBuiltIn = themeManager.findThemeByName(themeName);
  const isCustom = themeName && mergedCustomThemes[themeName];
  if (!isAuto && !isBuiltIn && !isCustom) {
    return {
      error: t('Theme "{{themeName}}" not found in selected scope.', {
        themeName: themeName ?? '',
      }),
    };
  }
  settings.setValue(scope, 'ui.theme', themeName);
  if (settings.merged.ui?.customThemes) {
    themeManager.loadCustomThemes(settings.merged.ui.customThemes);
  }
  const effective = settings.merged.ui?.theme;
  themeManager.setActiveTheme(effective ?? AUTO_THEME_NAME);
  applyOpenTuiTheme(getActiveOpenTuiTheme());
  return { applied: themeName };
}

// 【補足】権限ダイアログ（dialogs-permissions.tsx）に渡すデータ。
// rules: PermissionManager に登録された allow/ask/deny ルール一覧、
// directories: 現在のワークスペースディレクトリ、initialDirectories: 起動時から存在した（削除不可の）ディレクトリ。
export interface PermissionsData {
  rules: PermissionRuleEntry[];
  directories: readonly string[];
  initialDirectories: readonly string[];
}

// 【補足】Config から権限ルールとワークスペースディレクトリを読み出して PermissionsData を組み立てる。
export function buildPermissionsData(
  config: Config | null | undefined,
): PermissionsData {
  const manager = config?.getPermissionManager?.();
  const rules = (manager?.listRules() ?? []).map((entry) => ({
    raw: entry.rule.raw,
    toolName: entry.rule.toolName,
    type: entry.type,
    scope: entry.scope,
  }));
  const workspace = config?.getWorkspaceContext();
  return {
    rules,
    directories: workspace?.getDirectories() ?? [],
    initialDirectories: workspace?.getInitialDirectories() ?? [],
  };
}

/** Parity of PermissionsDialog's scope-select mutation. （PermissionsDialog のスコープ選択後の変更処理と同等） */
// 【補足】ルールをランタイムの PermissionManager に追加し、さらに設定ファイルの
// `permissions.<type>`（allow/ask/deny）配列へ重複しない場合のみ追記する。
// 既存配列はマージ済み設定から読むため、他スコープのルールも含めて書き戻される点に注意【推測】。
export function addPermissionRule(
  config: Config | null | undefined,
  settings: LoadedSettings,
  ruleText: string,
  type: PermissionRuleEntry['type'],
  scope: SettingScope,
): void {
  const manager = config?.getPermissionManager?.();
  manager?.addPersistentRule(ruleText, type);
  const key = `permissions.${type}`;
  const current =
    (
      (settings.merged as Record<string, unknown>)['permissions'] as
        | Record<string, string[]>
        | undefined
    )?.[type] ?? [];
  if (!current.includes(ruleText)) {
    settings.setValue(scope, key, [...current, ruleText]);
  }
}

/** Parity of PermissionsDialog's delete-confirm mutation. （PermissionsDialog の削除確認後の変更処理と同等） */
// 【補足】ランタイムから削除したうえで、user → workspace の順にルールを含むスコープを探し、
// 最初に見つかった 1 スコープからだけ取り除く（break）。`as const` で配列をリテラル型の読み取り専用タプルにしている。
export function deletePermissionRule(
  config: Config | null | undefined,
  settings: LoadedSettings,
  raw: string,
  type: PermissionRuleEntry['type'],
): void {
  const manager = config?.getPermissionManager?.();
  manager?.removePersistentRule(raw, type);
  for (const scope of ['user', 'workspace'] as const) {
    const settingScope = persistScopeToSettingScope(scope);
    const scopeSettings = settings.forScope(settingScope).settings;
    const rules = (scopeSettings as Record<string, unknown>)['permissions'] as
      | Record<string, string[]>
      | undefined;
    const scopeRules = rules?.[type];
    if (scopeRules?.includes(raw)) {
      settings.setValue(
        settingScope,
        `permissions.${type}`,
        scopeRules.filter((rule) => rule !== raw),
      );
      break;
    }
  }
}

/** Parity of PermissionsDialog's add-directory commit (path validated upstream). （PermissionsDialog のディレクトリ追加確定処理と同等。パスは上流で検証済み） */
// 【補足】ランタイムの WorkspaceContext に追加し、ワークスペース設定の context.includeDirectories にも保存する。
export function addWorkspaceDirectory(
  config: Config | null | undefined,
  settings: LoadedSettings,
  resolvedDir: string,
): void {
  config?.getWorkspaceContext()?.addDirectory(resolvedDir);
  const key = 'context.includeDirectories';
  const current =
    (
      (settings.merged as Record<string, unknown>)['context'] as
        | Record<string, string[]>
        | undefined
    )?.['includeDirectories'] ?? [];
  if (!current.includes(resolvedDir)) {
    settings.setValue(SettingScope.Workspace, key, [...current, resolvedDir]);
  }
}

/** Parity of PermissionsDialog's remove-directory commit. （PermissionsDialog のディレクトリ削除確定処理と同等） */
// 【補足】ランタイムから外したうえで、User → Workspace の順に該当ディレクトリを含む最初のスコープから削除する。
export function removeWorkspaceDirectory(
  config: Config | null | undefined,
  settings: LoadedSettings,
  dir: string,
): void {
  config?.getWorkspaceContext()?.removeDirectory(dir);
  for (const scope of [SettingScope.User, SettingScope.Workspace] as const) {
    const scopeDirs = (
      (settings.forScope(scope).settings as Record<string, unknown>)[
        'context'
      ] as Record<string, string[]> | undefined
    )?.['includeDirectories'];
    if (scopeDirs?.includes(dir)) {
      settings.setValue(
        scope,
        'context.includeDirectories',
        scopeDirs.filter((entry) => entry !== dir),
      );
      break;
    }
  }
}

/** MCP server inventory parity of MCPManagementDialog's fetchServerData. （MCPManagementDialog の fetchServerData と同等の MCP サーバー一覧） */
// 【補足】MCP（Model Context Protocol）サーバーごとに、設定の由来（extension/project/workspace/system/user）、
// 接続状態、ツール・プロンプト・リソースの件数などを同期的に集計する。
// OAuth 関連（hasOAuthTokens / requiresAuth）はここでは false の仮値で、非同期の
// enrichMcpOAuthState で後から正しい値に置き換えられる。
export function buildMcpServers(
  config: Config | null | undefined,
): McpServerInfo[] {
  const servers = config?.getMcpServers?.() ?? {};
  const toolRegistry = config?.getToolRegistry?.();
  const promptRegistry = config?.getPromptRegistry?.();
  const resourceRegistry = config?.getResourceRegistry?.();
  const infos: McpServerInfo[] = [];
  for (const [name, serverConfig] of Object.entries(servers)) {
    const typedConfig = serverConfig as {
      extensionName?: string;
      scope?: string;
      command?: string;
      cwd?: string;
    };
    let source: McpServerInfo['source'] = 'user';
    if (typedConfig.extensionName) source = 'extension';
    else if (typedConfig.scope === 'project') source = 'project';
    else if (typedConfig.scope === 'workspace') source = 'workspace';
    else if (typedConfig.scope === 'system') source = 'system';
    const allTools = toolRegistry?.getAllTools() ?? [];
    const serverTools = allTools.filter(
      (tool) => (tool as { serverName?: string }).serverName === name,
    );
    const allPrompts = promptRegistry?.getAllPrompts() ?? [];
    const serverPrompts = allPrompts.filter((prompt) =>
      'serverName' in prompt
        ? (prompt as { serverName?: string }).serverName === name
        : false,
    );
    infos.push({
      name,
      status: getMCPServerStatus(name),
      source,
      toolCount: serverTools.length,
      invalidToolCount: serverTools.filter(
        (tool) => !tool.name || !tool.description,
      ).length,
      promptCount: serverPrompts.length,
      resourceCount: resourceRegistry?.getResourcesByServer(name)?.length ?? 0,
      isDisabled: config?.isMcpServerDisabled(name) ?? false,
      hasOAuthTokens: false,
      requiresAuth: false,
      ...(typedConfig.command ? { command: typedConfig.command } : {}),
      ...(typedConfig.cwd ? { workingDirectory: typedConfig.cwd } : {}),
    });
  }
  return infos;
}

/**
 * Tool detail feed for the MCP dialog's tool list step (ink getServerTools
 * parity: validity via isToolValid, invalidReason, and tool annotations).
 *
 * 日本語
 * MCP ダイアログのツール一覧ステップ向けのツール詳細データ（ink の getServerTools と同等:
 * isToolValid による妥当性、invalidReason、ツールのアノテーション）。
 */
export function getMcpServerTools(
  config: Config | null | undefined,
  serverName: string,
): McpToolInfo[] {
  const allTools = config?.getToolRegistry?.()?.getAllTools() ?? [];
  return allTools
    .filter(
      (tool) => (tool as { serverName?: string }).serverName === serverName,
    )
    .map((tool) => {
      const discovered = tool as {
        name?: string;
        description?: string;
        annotations?: McpToolInfo['annotations'];
      };
      const isValid = isToolValid(discovered.name, discovered.description);
      const invalidReason = isValid
        ? undefined
        : getToolInvalidReasons(discovered.name, discovered.description).join(
            ', ',
          );
      return {
        name: discovered.name ?? '',
        ...(discovered.description
          ? { description: discovered.description }
          : {}),
        ...(discovered.annotations
          ? { annotations: discovered.annotations }
          : {}),
        isValid,
        ...(invalidReason ? { invalidReason } : {}),
      };
    });
}

/** Resource feed for the MCP dialog's resource list step. （MCP ダイアログのリソース一覧ステップ向けのリソースデータ） */
export function getMcpServerResources(
  config: Config | null | undefined,
  serverName: string,
): McpResourceInfo[] {
  const resources =
    config?.getResourceRegistry?.()?.getResourcesByServer(serverName) ?? [];
  return resources.map((resource) => {
    const r = resource as { uri?: string; name?: string; title?: string };
    return {
      uri: r.uri ?? '',
      ...(r.name ? { name: r.name } : {}),
      ...(r.title ? { title: r.title } : {}),
    };
  });
}

/**
 * Real OAuth token state (audit 01 G-6): ink's MCPManagementDialog reads
 * `MCPOAuthTokenStorage.getCredentials` per server and derives `requiresAuth`
 * from the 401 marker / declared-but-tokenless OAuth. `buildMcpServers` is
 * synchronous, so this async pass enriches its output before mounting.
 *
 * 日本語
 * 実際の OAuth トークン状態（監査 01 G-6）: ink の MCPManagementDialog はサーバーごとに
 * `MCPOAuthTokenStorage.getCredentials` を読み、401 マーカー、または OAuth 宣言済みなのに
 * トークンが無い状態から `requiresAuth` を導く。`buildMcpServers` は同期関数なので、
 * この非同期処理がマウント前にその出力を補強する。
 *
 * 【補足】サーバーごとに順番に await する（for...of 内の await は直列実行）。
 * requiresAuth は「未接続」かつ「401 で OAuth 必須と判明している、または OAuth 有効なのにトークン無し」。
 * 承認ゲート対象スコープ（プロジェクト由来の MCP サーバー等）では未承認/拒否状態を approvalState に載せる。
 */
export async function enrichMcpOAuthState(
  config: Config | null | undefined,
  servers: McpServerInfo[],
): Promise<McpServerInfo[]> {
  const mcpServers = config?.getMcpServers?.() ?? {};
  const tokenStorage = new MCPOAuthTokenStorage();
  // Approval state is keyed by the same project root discovery gated on
  // (`config.getWorkingDir()`, ink fetchServerData parity).
  // 承認状態は、ディスカバリーのゲートに使われるのと同じプロジェクトルート
  // （`config.getWorkingDir()`、ink の fetchServerData と同等）をキーにしている。
  const approvalRoot = config?.getWorkingDir?.();
  const approvals = approvalRoot ? loadMcpApprovals() : undefined;
  const enriched: McpServerInfo[] = [];
  for (const info of servers) {
    let hasOAuthTokens = false;
    try {
      hasOAuthTokens = (await tokenStorage.getCredentials(info.name)) !== null;
    } catch {
      // Unreadable token store = no tokens.
      // トークンストアが読めない場合は「トークン無し」とみなす。
    }
    const serverConfig = mcpServers[info.name] as MCPServerConfig | undefined;
    const status = getMCPServerStatus(info.name);
    const requiresAuth =
      status !== MCPServerStatus.CONNECTED &&
      (mcpServerRequiresOAuth.get(info.name) === true ||
        (Boolean(serverConfig?.oauth?.enabled) && !hasOAuthTokens));
    // Why a gated (#4615) server is skipped by discovery: pending or
    // rejected. `approved` (and non-gated scopes) leave approvalState unset.
    // ゲート対象（#4615）のサーバーがディスカバリーでスキップされる理由: 承認待ち（pending）か
    // 拒否（rejected）。`approved`（およびゲート対象外のスコープ）では approvalState を設定しない。
    let approvalState: McpServerInfo['approvalState'];
    if (
      approvals &&
      approvalRoot &&
      serverConfig &&
      isGatedMcpScope(serverConfig.scope)
    ) {
      const state = approvals.getState(approvalRoot, info.name, serverConfig);
      if (state !== 'approved') {
        approvalState = state;
      }
    }
    enriched.push({
      ...info,
      status,
      hasOAuthTokens,
      requiresAuth,
      ...(approvalState ? { approvalState } : {}),
    });
  }
  return enriched;
}

// 【補足】applyMcpServerAction の戻り値。
export interface McpActionResult {
  /** User-facing outcome line (null = silent success). （ユーザー向けの結果メッセージ。null は表示なしの成功） */
  message: string | null;
  /** The server inventory changed and should be reloaded. （サーバー一覧が変わったので再読み込みすべきか） */
  changed: boolean;
}

/**
 * Real server actions for the OpenTUI MCP dialog (audit 01 G-6 / 05 G-13),
 * mirroring MCPManagementDialog's handlers: enable/disable via the
 * extension-scoped flag or the user/workspace `mcp.excluded` lists,
 * reconnect via re-discovery, clear-auth via the token storage + disconnect,
 * approve via the gated-approval store, and authenticate via the real
 * MCPOAuthProvider (auth URL surfaced through the returned message).
 *
 * 日本語
 * OpenTUI の MCP ダイアログ向けの実際のサーバー操作（監査 01 G-6 / 05 G-13）。
 * MCPManagementDialog のハンドラーを写している: 有効化/無効化は拡張機能スコープのフラグ
 * またはユーザー/ワークスペースの `mcp.excluded` リストで、再接続は再ディスカバリーで、
 * 認証クリアはトークンストレージ削除＋切断で、承認はゲート承認ストアで、認証は実際の
 * MCPOAuthProvider で行う（認証 URL は戻り値のメッセージで提示する）。
 *
 * 【補足】例外はすべて catch して `MCP action failed: ...` メッセージに変換する
 * （changed: true にして、部分的に変わった可能性のある一覧を再読み込みさせる【推測】）。
 */
export async function applyMcpServerAction(
  config: Config | null | undefined,
  settings: LoadedSettings,
  server: McpServerInfo,
  action: McpServerAction,
): Promise<McpActionResult> {
  if (!config) return { message: null, changed: false };
  const toolRegistry = config.getToolRegistry();
  try {
    switch (action) {
      case 'reconnect': {
        if (toolRegistry) {
          await toolRegistry.discoverToolsForServer(server.name);
        }
        return { message: `Reconnecting '${server.name}'…`, changed: true };
      }
      case 'clear-auth': {
        const tokenStorage = new MCPOAuthTokenStorage();
        await tokenStorage.deleteCredentials(server.name);
        if (toolRegistry) {
          await toolRegistry.disconnectServer(server.name);
        }
        return {
          message: `Cleared OAuth tokens for '${server.name}'.`,
          changed: true,
        };
      }
      case 'approve': {
        const serverConfig = (config.getMcpServers?.() ?? {})[server.name];
        if (serverConfig) {
          const approvals = loadMcpApprovals();
          await approvals.setState(
            config.getWorkingDir(),
            server.name,
            serverConfig,
            'approved',
          );
        }
        config.approveMcpServerForSession(server.name);
        if (toolRegistry) {
          await toolRegistry.discoverToolsForServer(server.name);
        }
        return { message: `Approved '${server.name}'.`, changed: true };
      }
      case 'toggle-disable': {
        if (server.isDisabled) {
          // Enable: clear the extension flag and both exclusion lists.
          // 有効化: 拡張機能のフラグと、両スコープの除外リストをクリアする。
          // 【補足】設定ファイル（User/Workspace の mcp.excluded）とランタイム（config の除外リスト）の
          // 両方から外してから再ディスカバリーする。
          const rawConfig = (config.getMcpServers?.() ?? {})[server.name] as
            | { extensionName?: string }
            | undefined;
          const extensionName = rawConfig?.extensionName;
          if (extensionName) {
            config
              .getExtensionManager()
              ?.setMcpServerDisabled(extensionName, server.name, false);
          }
          for (const scope of [SettingScope.User, SettingScope.Workspace]) {
            const scopeSettings = settings.forScope(scope).settings;
            const currentExcluded = scopeSettings.mcp?.excluded ?? [];
            if (currentExcluded.includes(server.name)) {
              settings.setValue(
                scope,
                'mcp.excluded',
                currentExcluded.filter((name: string) => name !== server.name),
              );
            }
          }
          const currentExcluded = config.getExcludedMcpServers() ?? [];
          config.setExcludedMcpServers(
            currentExcluded.filter((name: string) => name !== server.name),
          );
          if (toolRegistry) {
            await toolRegistry.discoverToolsForServer(server.name);
          }
          return { message: `Enabled '${server.name}'.`, changed: true };
        }
        // Disable.
        // 無効化。拡張機能由来のサーバーは拡張機能マネージャーのフラグで無効化する。
        if (server.source === 'extension') {
          const rawConfig = (config.getMcpServers?.() ?? {})[server.name] as
            | { extensionName?: string }
            | undefined;
          const extensionName = rawConfig?.extensionName;
          const manager = config.getExtensionManager();
          if (!extensionName || !manager) {
            return {
              message: `Cannot disable extension MCP server '${server.name}'.`,
              changed: false,
            };
          }
          manager.setMcpServerDisabled(extensionName, server.name, true);
          await toolRegistry?.disconnectServer(server.name);
          removeMCPServerStatus(server.name);
          return { message: `Disabled '${server.name}'.`, changed: true };
        }
        // Scope by config location (ink parity): project → workspace.
        // 設定の所在でスコープを決める（ink と同等）: project 由来ならワークスペース、それ以外はユーザー。
        // 【補足】matchesAnyServerPattern は除外リストのワイルドカード等のパターンに既に一致するかを判定し、重複追加を防ぐ。
        const targetScope =
          server.source === 'project'
            ? SettingScope.Workspace
            : SettingScope.User;
        const scopeSettings = settings.forScope(targetScope).settings;
        const currentExcluded = scopeSettings.mcp?.excluded ?? [];
        if (!matchesAnyServerPattern(server.name, currentExcluded)) {
          settings.setValue(targetScope, 'mcp.excluded', [
            ...currentExcluded,
            server.name,
          ]);
        }
        if (toolRegistry) {
          await toolRegistry.disableMcpServer(server.name);
        }
        return { message: `Disabled '${server.name}'.`, changed: true };
      }
      case 'authenticate': {
        const rawConfig = (config.getMcpServers?.() ?? {})[server.name] as
          | { oauth?: { enabled?: boolean }; url?: string; httpUrl?: string }
          | undefined;
        const oauthConfig = rawConfig?.oauth ?? { enabled: false };
        // 【補足】OAuth フロー中の表示メッセージや認証 URL はイベント（EventEmitter）で通知されるので、
        // ローカルの EventEmitter で受けて notices に溜め、最後に結果メッセージとしてまとめて返す。
        const events = new EventEmitter();
        const notices: string[] = [];
        events.on(OAUTH_DISPLAY_MESSAGE_EVENT, (message: unknown) => {
          if (typeof message === 'string') notices.push(message);
        });
        events.on(OAUTH_AUTH_URL_EVENT, (url: unknown) => {
          if (typeof url === 'string') {
            notices.push(`Open this URL to authenticate:\n${url}`);
          }
        });
        const provider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
        // Streamable-http servers expose httpUrl; ink passes it ahead of the
        // SSE url (AuthenticateStep parity) — the provider's discovery only
        // runs when a server URL is present.
        // Streamable-http サーバーは httpUrl を公開する。ink はそれを SSE の url より優先して渡す
        // （AuthenticateStep と同等）— プロバイダーのディスカバリーはサーバー URL がある場合にのみ動く。
        await provider.authenticate(
          server.name,
          oauthConfig,
          rawConfig?.httpUrl || rawConfig?.url,
          events,
        );
        if (toolRegistry) {
          await toolRegistry.discoverToolsForServer(server.name);
        }
        return {
          message:
            notices.length > 0
              ? notices.join('\n')
              : `Authenticated '${server.name}'.`,
          changed: true,
        };
      }
      default:
        return { message: null, changed: false };
    }
  } catch (error) {
    return {
      message: `MCP action failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
      changed: true,
    };
  }
}

/** Installed-extension rows for the extensions dialog. （拡張機能ダイアログ向けの、インストール済み拡張機能の行データ） */
// 【補足】インストール元 URL は redactUrlCredentials で認証情報（user:pass@ 等）を伏せてから表示用に渡す。
export function buildExtensionRows(
  config: Config | null | undefined,
): ExtensionRow[] {
  const manager = config?.getExtensionManager?.();
  const favorites = new Set(manager?.getFavorites() ?? []);
  const scopes = manager?.getExtensionScopes() ?? {};
  const extensions = config?.getExtensions?.() ?? [];
  return extensions.map((extension) => ({
    key: extension.name,
    label: extension.name,
    meta: extension.path ?? '',
    enabled: extension.isActive,
    favorite: favorites.has(extension.name),
    scope: scopes[extension.name] ?? 'user',
    version: extension.version,
    source: extension.installMetadata?.source
      ? redactUrlCredentials(extension.installMetadata.source)
      : undefined,
    origin: extension.installMetadata?.originSource,
    components: extensionComponentsSummary(extension),
  }));
}

// 【補足】拡張機能操作（apply* 関数群）の共通戻り値。message は通知文、changed は一覧の再読み込み要否、
// level は表示の重要度。
export interface ExtensionActionResult {
  message: string;
  changed: boolean;
  level: 'info' | 'success' | 'warning' | 'error';
}

/** Update-check result feeding the "Update Now" action (detail view). （詳細ビューの「今すぐ更新」アクションに渡す更新チェック結果） */
export type ExtensionUpdateCheckState =
  | 'update-available'
  | 'up-to-date'
  | 'not-updatable'
  | 'error';

const extensionUnavailable = (): ExtensionActionResult => ({
  message: t('Extensions are not available in this environment.'),
  changed: false,
  level: 'error',
});

function loadedExtension(
  config: Config | null | undefined,
  name: string,
): Extension | undefined {
  return config?.getExtensions?.().find((ext) => ext.name === name);
}

function warningsDetail(warnings: Array<{ error: string }>): string {
  return warnings.map((warning) => warning.error).join('; ');
}

/** Space on an installed row: enable/disable via the extension manager. （インストール済み行で Space: 拡張機能マネージャー経由で有効化/無効化する） */
// 【補足】project スコープの拡張機能はワークスペース設定、それ以外はユーザー設定で切り替える。
// 変更後は refreshCache で拡張機能キャッシュを更新する。
export async function applyExtensionToggle(
  config: Config | null | undefined,
  name: string,
  currentlyActive: boolean,
): Promise<ExtensionActionResult> {
  const manager = config?.getExtensionManager?.();
  if (!manager) return extensionUnavailable();
  const scope =
    manager.getExtensionScope(name) === 'project'
      ? CoreSettingScope.Workspace
      : CoreSettingScope.User;
  try {
    const result = currentlyActive
      ? await manager.disableExtension(name, scope)
      : await manager.enableExtension(name, scope);
    await manager.refreshCache();
    const warnings = result.warnings ?? [];
    return {
      message:
        warnings.length > 0
          ? t('"{{name}}" changed with warnings: {{detail}}', {
              name,
              detail: warningsDetail(warnings),
            })
          : t('"{{name}}" {{state}}.', {
              name,
              state: currentlyActive ? t('disabled') : t('enabled'),
            }),
      changed: true,
      level: warnings.length > 0 ? 'warning' : 'success',
    };
  } catch (error) {
    return { message: getErrorMessage(error), changed: false, level: 'error' };
  }
}

/** `f` on an installed row: toggle the favorite preference. （インストール済み行で `f`: お気に入り設定を切り替える） */
export function applyExtensionFavorite(
  config: Config | null | undefined,
  name: string,
): ExtensionActionResult {
  const manager = config?.getExtensionManager?.();
  if (!manager) return extensionUnavailable();
  try {
    const nowFavorite = manager.toggleFavorite(name);
    return {
      message: nowFavorite
        ? t('Added "{{name}}" to favorites.', { name })
        : t('Removed "{{name}}" from favorites.', { name }),
      changed: true,
      level: 'info',
    };
  } catch (error) {
    return { message: getErrorMessage(error), changed: false, level: 'error' };
  }
}

/** Uninstall action (after the in-dialog confirm). （アンインストール操作。ダイアログ内の確認後に呼ばれる） */
export async function applyExtensionUninstall(
  config: Config | null | undefined,
  name: string,
): Promise<ExtensionActionResult> {
  const manager = config?.getExtensionManager?.();
  if (!manager) return extensionUnavailable();
  try {
    const result = await manager.uninstallExtension(name, false);
    await manager.refreshCache();
    const warnings = result.warnings ?? [];
    return {
      message:
        warnings.length > 0
          ? t('Uninstalled "{{name}}" with warnings: {{detail}}', {
              name,
              detail: warningsDetail(warnings),
            })
          : t('Uninstalled "{{name}}".', { name }),
      changed: true,
      level: warnings.length > 0 ? 'warning' : 'success',
    };
  } catch (error) {
    return { message: getErrorMessage(error), changed: false, level: 'error' };
  }
}

/** Change-scope action: user <-> project (parity of InstalledTab handleScope). （スコープ変更操作: user と project を切り替える。InstalledTab の handleScope と同等） */
// 【補足】2 段階: (1) 有効化スコープの変更（project ならカレントディレクトリをワークスペースとして指定）、
// (2) スコープ設定の保存。(2) の失敗は致命的エラーにせず警告として結果メッセージに含める。
export async function applyExtensionScopeChange(
  config: Config | null | undefined,
  name: string,
  nextScope: 'user' | 'project',
): Promise<ExtensionActionResult> {
  const manager = config?.getExtensionManager?.();
  const extension = loadedExtension(config, name);
  if (!manager || !extension) return extensionUnavailable();
  try {
    const result =
      nextScope === 'project'
        ? await manager.setExtensionActivationScope(extension.id, {
            scope: 'workspace',
            workspacePath: process.cwd(),
          })
        : await manager.setExtensionActivationScope(extension.id, {
            scope: 'user',
          });
    let preferenceWarning: string | undefined;
    try {
      manager.setExtensionScope(name, nextScope);
    } catch (error) {
      preferenceWarning = getErrorMessage(error);
    }
    await manager.refreshCache();
    const warnings = [
      ...(result.warnings ?? []).map((warning) => warning.error),
      ...(preferenceWarning ? [preferenceWarning] : []),
    ];
    return {
      message:
        warnings.length > 0
          ? t('Set "{{name}}" scope with warnings: {{detail}}', {
              name,
              detail: warnings.join('; '),
            })
          : t('Set "{{name}}" scope to {{scope}}.', {
              name,
              scope: nextScope === 'user' ? t('User') : t('Project'),
            }),
      changed: true,
      level: warnings.length > 0 ? 'warning' : 'success',
    };
  } catch (error) {
    return { message: getErrorMessage(error), changed: false, level: 'error' };
  }
}

/** Mark-for-Update action: check one extension for updates. （更新マーク操作: 1 つの拡張機能の更新有無を確認する） */
// 【補足】checkForExtensionUpdate の結果（ExtensionUpdateState）を、ダイアログ用の
// ExtensionUpdateCheckState とメッセージに変換する。Claude マーケットプレイス由来は再インストールで更新する旨を案内。
export async function applyExtensionUpdateCheck(
  config: Config | null | undefined,
  name: string,
): Promise<{
  message: string;
  state: ExtensionUpdateCheckState;
}> {
  const manager = config?.getExtensionManager?.();
  const extension = loadedExtension(config, name);
  if (!manager || !extension)
    return {
      message: t('Extensions are not available in this environment.'),
      state: 'error',
    };
  try {
    const checked = await checkForExtensionUpdate(extension, manager);
    switch (checked) {
      case ExtensionUpdateState.UPDATE_AVAILABLE:
        return {
          message: t('Update available for "{{name}}".', { name }),
          state: 'update-available',
        };
      case ExtensionUpdateState.ERROR:
        return {
          message: t('Failed to check "{{name}}" for updates.', { name }),
          state: 'error',
        };
      case ExtensionUpdateState.NOT_UPDATABLE:
        return {
          message:
            extension.installMetadata?.originSource === 'Claude'
              ? t(
                  '"{{name}}" cannot be update-checked (Claude marketplace plugins update by reinstalling).',
                  { name },
                )
              : t('"{{name}}" does not support update checks.', { name }),
          state: 'not-updatable',
        };
      default:
        return {
          message: t('"{{name}}" is already up to date.', { name }),
          state: 'up-to-date',
        };
    }
  } catch (error) {
    return { message: getErrorMessage(error), state: 'error' };
  }
}

/** Update Now action (offered after a positive update check). （今すぐ更新操作。更新ありと判定された後に提示される） */
// 【補足】updateExtension の第 3 引数は状態更新コールバックだが、ここでは不要なので空関数を渡している。
export async function applyExtensionUpdate(
  config: Config | null | undefined,
  name: string,
): Promise<ExtensionActionResult> {
  const manager = config?.getExtensionManager?.();
  const extension = loadedExtension(config, name);
  if (!manager || !extension) return extensionUnavailable();
  try {
    const result = await manager.updateExtension(
      extension,
      ExtensionUpdateState.UPDATE_AVAILABLE,
      () => {},
    );
    const warnings = result?.warnings ?? [];
    return {
      message:
        warnings.length > 0
          ? t('Updated "{{name}}" with warnings: {{warnings}}.', {
              name,
              warnings: warnings
                .map((warning) => `${warning.code}: ${warning.error}`)
                .join('; '),
            })
          : t('Updated "{{name}}".', { name }),
      changed: true,
      level: warnings.length > 0 ? 'warning' : 'success',
    };
  } catch (error) {
    return { message: getErrorMessage(error), changed: false, level: 'error' };
  }
}
