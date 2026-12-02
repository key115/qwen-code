/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isDeepStrictEqual } from 'node:util';
import { getModelsForProviderProtocol } from './provider-config.js';
import { AuthType } from '../core/contentGenerator.js';
import { isImageGenerationCapable } from '../models/image-generation-capability.js';
import {
  resolveModelProtocol,
  resolveProviderProtocol,
  tryResolveModelProtocol,
  resolveModelSelectionAuthType,
} from '../models/modelRegistry.js';
import { ModelsConfig } from '../models/modelsConfig.js';
import type {
  ModelProvidersConfig,
  ProviderProtocolConfig,
} from '../models/types.js';
import type {
  ProviderInstallPlan,
  ProviderModelProvidersPatch,
  ProviderSettingsAdapter,
} from './types.js';

/**
 * Environment variable names an install plan must never set — they alter
 * process/loader behavior (code injection, PATH hijack, home redirection).
 * Compared case-insensitively. Provider API-key envs never collide with
 * these.
 *
 * 日本語
 * インストール計画から設定してはいけない環境変数名です。コードの注入、PATH の乗っ取り、ホームディレクトリの変更など、プロセスやローダーの挙動に影響します。名前は大文字と小文字を区別せず比較します。プロバイダーの API キー用の変数名はこれらと衝突しません。
 */
const DENY_ENV_KEYS = new Set([
  'NODE_OPTIONS',
  'NODE_PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'PATH',
  'HOME',
  'TMPDIR',
  'TMP', // Windows temp redirect（Windows の一時ディレクトリの変更）
  'TEMP', // Windows temp redirect（Windows の一時ディレクトリの変更）
]);

// ---------------------------------------------------------------------------
// Model providers merge logic
// ---------------------------------------------------------------------------
//
// 日本語
// モデルプロバイダー設定のマージ処理

function isSameModelIdentity(
  a: { id: string; baseUrl?: string },
  b: { id: string; baseUrl?: string },
): boolean {
  return a.id === b.id && (a.baseUrl ?? '') === (b.baseUrl ?? '');
}

function applyModelProvidersPatch(
  existingModelProviders: ModelProvidersConfig,
  patch: ProviderModelProvidersPatch,
  mapping?: ProviderProtocolConfig,
): ModelProvidersConfig {
  if (
    patch.authType === AuthType.USE_OPENAI &&
    resolveProviderProtocol(patch.authType, mapping) ===
      AuthType.USE_OPENAI_RESPONSES
  ) {
    patch = {
      ...patch,
      models: patch.models.map((model) => ({
        ...model,
        wireApi: model.wireApi ?? 'chat-completions',
      })),
    };
  }
  const existingModels = existingModelProviders[patch.authType] ?? [];

  let updatedModels = patch.models;
  if (patch.mergeStrategy === 'append') {
    updatedModels = [...existingModels, ...patch.models];
  } else {
    const ownsModel = patch.ownsModel;
    const preservedModels = existingModels.filter((model) => {
      if (ownsModel) {
        return (
          !ownsModel(model) ||
          !patch.models.some(
            (newModel) =>
              resolveModelProtocol(patch.authType, newModel) ===
              tryResolveModelProtocol(patch.authType, model, mapping),
          )
        );
      }
      return !patch.models.some(
        (newModel) =>
          isSameModelIdentity(newModel, model) &&
          resolveModelProtocol(patch.authType, newModel) ===
            tryResolveModelProtocol(patch.authType, model, mapping),
      );
    });

    updatedModels =
      patch.mergeStrategy === 'replace-owned'
        ? [...preservedModels, ...patch.models]
        : [...patch.models, ...preservedModels];
  }

  return {
    ...existingModelProviders,
    [patch.authType]: updatedModels,
  };
}

// ---------------------------------------------------------------------------
// Apply install plan
// ---------------------------------------------------------------------------
//
// 日本語
// インストール計画の適用

export interface ApplyProviderInstallPlanOptions {
  settings: ProviderSettingsAdapter;
  /** Callback to reload model providers config in the runtime. （実行中にモデルプロバイダーの設定を再読み込みするコールバックです。） */
  reloadModelProviders?: (mp: ModelProvidersConfig) => void;
  /** Callback to sync auth state after install. （インストール後に認証状態を同期するコールバックです。） */
  syncAuthState?: (
    authType: AuthType,
    modelId: string,
    baseUrl?: string,
  ) => void;
  /** Callback to refresh auth after install. （インストール後に認証を更新するコールバックです。） */
  refreshAuth?: (authType: AuthType) => Promise<void>;
  /** Whether to call refreshAuth after install. Defaults to true. （インストール後に refreshAuth を呼ぶかどうかです。既定値は true です。） */
  doRefreshAuth?: boolean;
}

export interface ApplyProviderInstallPlanResult {
  updatedModelProviders: ModelProvidersConfig;
}

/**
 * Error thrown by {@link applyProviderInstallPlan} when a step fails. The
 * message is the underlying error's message (safe to surface to users); the
 * `step` and `authType` properties carry diagnostic context, and `cause`
 * preserves the original error (so callers matching on `err.code` still work
 * via the chain).
 *
 * A class (not an interface) so `err instanceof ProviderInstallError` works
 * at runtime — an interface would erase at compile time and silently always
 * be false.
 *
 * 日本語
 * {@link applyProviderInstallPlan} の手順が失敗した場合に送出するエラーです。元のエラーのメッセージをそのまま使い、ユーザーに表示できます。`step` と `authType` は診断に必要な情報を持ち、`cause` には元のエラーを保持します。これにより、呼び出し元はエラーの連鎖を通じて `err.code` で判定できます。
 * 実行時に `err instanceof ProviderInstallError` を使えるよう、クラスにしています。インターフェイスではコンパイル時に消え、判定は気付かれず常に false になります。
 */
export class ProviderInstallError extends Error {
  readonly step: string;
  readonly authType: AuthType;

  constructor(
    message: string,
    step: string,
    authType: AuthType,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'ProviderInstallError';
    this.step = step;
    this.authType = authType;
  }
}

export async function applyProviderInstallPlan(
  plan: ProviderInstallPlan,
  options: ApplyProviderInstallPlanOptions,
): Promise<ApplyProviderInstallPlanResult> {
  const {
    settings,
    reloadModelProviders,
    syncAuthState,
    refreshAuth,
    doRefreshAuth = true,
  } = options;

  const selectedAuthType = settings.getValue('security.auth.selectedType');
  const mapping = settings.getValue('providerProtocol') as
    | ProviderProtocolConfig
    | undefined;
  const serviceOnly = (plan.modelProviders ?? []).flatMap(
    (patch) => patch.models,
  );
  const preserveSelection =
    serviceOnly.length > 0 &&
    serviceOnly.every(
      (model) => model.imageOnly || model.voiceOnly || model.realtimeOnly,
    );
  const previousEnvValues = new Map<string, string | undefined>();
  // Snapshot the runtime providers map *before* any setValue/reload so we can
  // restore in-memory state if a callback later in the flow rejects (e.g.
  // refreshAuth() against a bad endpoint). Without this the live session
  // could be left holding providers that the plan failed to install.
  //
  // 日本語
  // setValue や再読み込みを実行する前に、実行時のプロバイダーマップのスナップショットを取ります。
  // 後のコールバックで拒否されたときに、メモリ上の状態を戻すためです。
  // たとえば不正なエンドポイントに対する refreshAuth() が失敗しても、
  // 稼働中のセッションにインストールできなかったプロバイダーが残りません。
  const previousRuntimeProviders: ModelProvidersConfig = {
    ...settings.getModelProviders(),
  };
  const writeContext = settings.getModelProvidersForWrite?.();
  const writeMapping = writeContext ? writeContext.providerProtocol : mapping;
  for (const [providerId, models] of Object.entries(
    writeContext?.modelProviders ?? {},
  )) {
    if (!Array.isArray(models)) continue;
    if (
      providerId !== AuthType.USE_OPENAI_RESPONSES &&
      resolveProviderProtocol(providerId, writeMapping) !==
        AuthType.USE_OPENAI_RESPONSES
    )
      continue;
    const overwritten = models.filter((existing) =>
      plan.modelProviders?.some(
        (patch) =>
          patch.authType === AuthType.USE_OPENAI &&
          patch.models.some(
            (model) =>
              isSameModelIdentity(existing, model) &&
              tryResolveModelProtocol(providerId, existing, writeMapping) ===
                resolveModelProtocol(patch.authType, model),
          ),
      ),
    );
    if (
      overwritten.length &&
      (writeContext?.shadowedProviders.includes(providerId) ||
        overwritten.some(
          (model) =>
            tryResolveModelProtocol(providerId, model, writeMapping) !==
            tryResolveModelProtocol(providerId, model, mapping),
        ))
    ) {
      throw new ProviderInstallError(
        'A higher-precedence settings scope overrides this released provider declaration. Reconfigure it in the owning scope without that override.',
        'modelProviders',
        plan.authType,
      );
    }
  }
  for (const patch of plan.modelProviders ?? []) {
    // Route-aware view: every bucket resolving to the patch's protocol. Only
    // the purpose-change guard may use it — the legacy-bucket cleanup below
    // can delete an identity match from a sibling bucket, so a purpose change
    // there is a real removal.
    //
    // 日本語
    // 経路を考慮し、パッチのプロトコルに解決する全グループを対象にします。
    // この見方を使うのは用途変更の保護処理だけです。下の旧グループの整理では、
    // 同じ識別情報のモデルが別グループから削除される場合があり、
    // そこで用途を変えると実際にモデルが除去されるためです。
    const existingModels = getModelsForProviderProtocol(
      previousRuntimeProviders,
      patch.authType,
      mapping,
    );
    // The removal guards must look only at the bucket the patch rewrites
    // (applyModelProvidersPatch): an owned model in a sibling bucket is never
    // dropped by this install, so counting it would reject installs that
    // remove nothing.
    //
    // 日本語
    // 削除を防ぐ判定では、パッチが書き換えるグループだけを確認します（applyModelProvidersPatch）。
    // 別グループにある管理対象モデルは、このインストールでは除外されません。
    // それを対象に数えると、モデルを何も除去しないインストールまで
    // 拒否してしまいます。
    const ownBucketModels = previousRuntimeProviders[patch.authType] ?? [];
    const changesRole = existingModels.some((existing) =>
      patch.models.some(
        (model) =>
          (isSameModelIdentity(existing, model) ||
            (existing.id === model.id &&
              patch.ownsModel?.(existing) &&
              (preserveSelection || patch.mergeStrategy !== 'append'))) &&
          (Boolean(existing.imageOnly) !== Boolean(model.imageOnly) ||
            Boolean(existing.voiceOnly) !== Boolean(model.voiceOnly) ||
            Boolean(existing.realtimeOnly) !== Boolean(model.realtimeOnly) ||
            (isImageGenerationCapable(existing) &&
              !isImageGenerationCapable(model))),
      ),
    );
    const removesConversation =
      preserveSelection &&
      ownBucketModels.some(
        (existing) =>
          !existing.imageOnly &&
          !existing.voiceOnly &&
          !existing.realtimeOnly &&
          (patch.ownsModel?.(existing) ??
            patch.models.some((model) => isSameModelIdentity(existing, model))),
      );
    const removesService =
      !preserveSelection &&
      patch.mergeStrategy !== 'append' &&
      ownBucketModels.some(
        (existing) =>
          (existing.imageOnly || existing.voiceOnly || existing.realtimeOnly) &&
          patch.ownsModel?.(existing) &&
          !patch.models.some((model) => model.id === existing.id),
      );
    if (changesRole || removesConversation || removesService) {
      throw new ProviderInstallError(
        removesConversation
          ? 'This install would remove existing conversation models. Include them in the provider selection, or add the service model with Custom Provider.'
          : removesService
            ? 'This install would remove existing service models. Include them in the provider selection, or add the conversation model with Custom Provider.'
            : 'This install would replace a model configured for another purpose. Use a different model ID or endpoint.',
        'modelPurpose',
        plan.authType,
      );
    }
  }

  const voiceIds = new Set(
    [
      ...Object.values(previousRuntimeProviders).flatMap((models) =>
        Array.isArray(models) ? models : [],
      ),
      ...serviceOnly,
    ]
      .filter((model) => model?.voiceOnly)
      .map((model) => model.id),
  );
  const selectedVoice = settings.getValue('voiceModel');
  if (typeof selectedVoice === 'string' && selectedVoice)
    voiceIds.add(selectedVoice);
  const changedVoiceIds = [...voiceIds].filter((id) =>
    plan.modelProviders?.some((patch) =>
      patch.models.some((model) => model.id === id),
    ),
  );
  if (changedVoiceIds.length) {
    let prospective = previousRuntimeProviders;
    for (const patch of plan.modelProviders ?? []) {
      prospective = applyModelProvidersPatch(prospective, patch, mapping);
    }
    // The registry constructor validates every entry it is handed, so a
    // hand-edited invalid `wireApi` in a bucket this plan never touches would
    // refuse the install with a bare Error the daemon cannot map to
    // `model_purpose_conflict`. Drop only the entries whose protocol does not
    // resolve: the probe counts a voice id at another endpoint, so buckets
    // themselves must stay.
    //
    // 日本語
    // レジストリのコンストラクターは渡された全項目を確認します。計画が触れない
    // グループに手編集した不正な `wireApi` があると、インストールを一般的な Error で
    // 拒否し、デーモンが `model_purpose_conflict` に変換できません。
    // プロトコルを解決できない項目だけを除きます。
    // 確認処理は別のエンドポイントの音声モデル ID も数えるため、
    // グループ自体は残す必要があります。
    const configured = new ModelsConfig({
      modelProvidersConfig: Object.fromEntries(
        Object.entries(prospective).map(([providerId, models]) => [
          providerId,
          Array.isArray(models)
            ? models.filter(
                (model) =>
                  tryResolveModelProtocol(providerId, model, mapping) !==
                  undefined,
              )
            : models,
        ]),
      ),
      providerProtocolConfig: mapping,
    }).getAllConfiguredModels();
    if (
      changedVoiceIds.some(
        (id) => configured.filter((entry) => entry.id === id).length > 1,
      )
    ) {
      throw new ProviderInstallError(
        'A voice model with this ID is already configured at another endpoint. Edit that model or use a different model ID.',
        'modelPurpose',
        plan.authType,
      );
    }
  }

  const previousModelId = settings.getValue('model.name');
  const previousBaseUrl = settings.getValue('model.baseUrl');

  // Track which step is in flight so a rethrow at the bottom can name it
  // (an EACCES from persist vs a refreshAuth rejection look identical
  // otherwise — eight steps, one anonymous error).
  //
  // 日本語
  // 最後に例外を再送出するときに手順名を示せるよう、進行中の手順を記録します。
  // そうしなければ保存時の EACCES と refreshAuth の拒否を区別できず、
  // 8つの手順の失敗が同じ名前のないエラーになります。
  let currentStep = 'init';

  try {
    // backup() inside the try so a failure here (e.g. structuredClone on a
    // non-serializable adapter) still triggers the catch + env rollback.
    //
    // 日本語
    // backup() を try の内側に置くことで、直列化できないアダプターに対する structuredClone などで
    // 失敗しても、catch と環境変数のロールバックを実行できます。
    currentStep = 'backup';
    settings.backup?.();

    // Set environment variables (snapshot previous values for rollback).
    // Defense in depth: refuse process-altering env names. Today every
    // caller routes through buildInstallPlan with hardcoded provider keys,
    // but ProviderInstallPlan is exported, so a future provider config or a
    // hand-built plan could otherwise inject NODE_OPTIONS / LD_PRELOAD /
    // PATH etc. into both settings.json and the live process.env.
    //
    // 日本語
    // 環境変数を設定し、ロールバック用に以前の値を控えます。
    // 多層防御として、プロセスの挙動を変える環境変数名を拒否します。現在の
    // 呼び出し元はすべて、プロバイダーの固定キーを使う buildInstallPlan を経由します。
    // ただし ProviderInstallPlan は公開しているため、将来のプロバイダー設定や
    // 手動で作った計画から NODE_OPTIONS、LD_PRELOAD、
    // PATH などが settings.json と稼働中の process.env の両方に入るのを防ぐ必要があります。
    currentStep = 'env';
    const shadowedEnvKeys: string[] = [];
    for (const [key, value] of Object.entries(plan.env ?? {})) {
      if (DENY_ENV_KEYS.has(key.toUpperCase())) {
        throw new Error(
          `Install plan must not set reserved environment variable: ${key}`,
        );
      }
      const previous = process.env[key];
      // Detect when a shell env var or .env file already has this key with a
      // different value — on restart, the higher-priority source will shadow
      // the value we're about to write to settings.env.
      //
      // 日本語
      // シェルの環境変数または .env に、同じキーが異なる値ですでに存在する場合を検出します。
      // 再起動時に優先順位の高い出所が、
      // これから settings.env に書き込む値を覆い隠すためです。
      if (previous !== undefined && previous !== '' && previous !== value) {
        shadowedEnvKeys.push(key);
      }
      previousEnvValues.set(key, previous);
      settings.setValue(`env.${key}`, value);
      process.env[key] = value;
    }

    if (shadowedEnvKeys.length > 0) {
      // eslint-disable-next-line no-console -- user-facing /auth warning
      console.error(
        `[auth] Warning: ${shadowedEnvKeys.join(', ')} ${shadowedEnvKeys.length === 1 ? 'is' : 'are'} also set in your shell environment or .env file. ` +
          `The shell/file value will take priority on restart. ` +
          `To ensure your new key is used, update or remove the variable from your shell profile or .env file.`,
      );
    }

    // Apply model providers patches
    //
    // 日本語
    // モデルプロバイダーへのパッチを適用します。
    currentStep = 'modelProviders';
    let updatedModelProviders: ModelProvidersConfig = {
      ...previousRuntimeProviders,
    };

    for (const patch of plan.modelProviders ?? []) {
      updatedModelProviders = applyModelProvidersPatch(
        updatedModelProviders,
        preserveSelection
          ? {
              ...patch,
              mergeStrategy: 'replace-owned',
              ownsModel: (existing) =>
                (patch.ownsModel?.(existing) ?? false) ||
                patch.models.some((model) =>
                  isSameModelIdentity(existing, model),
                ),
            }
          : patch,
        mapping,
      );
      settings.setValue(
        `modelProviders.${patch.authType}`,
        updatedModelProviders[patch.authType] ?? [],
      );
      if (patch.authType !== AuthType.USE_OPENAI) continue;
      const ownProviders =
        settings.getModelProvidersForWrite?.().modelProviders ??
        settings.getModelProviders();
      for (const [providerId, models] of Object.entries(ownProviders)) {
        if (providerId === patch.authType || !Array.isArray(models)) continue;
        // Both settings adapters treat `modelProviders.<id>` as a bucket
        // write only when the key has exactly two segments; a dotted bucket
        // id would be walked as a nested path instead (corrupting settings
        // and bypassing placeholder preservation). Leave such buckets alone —
        // if the stale entry still wins, the post-write verification below
        // fails the install loudly rather than corrupting the file.
        //
        // 日本語
        // どちらの設定アダプターも、キーがちょうど2区間の場合だけ
        // `modelProviders.<id>` をグループへの書き込みとして扱います。
        // ドットを含むグループ ID は入れ子のパスとしてたどり、設定を壊して
        // プレースホルダーの保持処理も通らなくなります。このグループには触れません。
        // 古い項目が引き続き選ばれる場合は、下の書き込み後の検証で
        // 明示的にインストールを失敗させ、ファイルの破損を防ぎます。
        if (providerId.includes('.')) continue;
        if (
          providerId !== AuthType.USE_OPENAI_RESPONSES &&
          resolveProviderProtocol(providerId, writeMapping) !==
            AuthType.USE_OPENAI_RESPONSES
        )
          continue;
        const remaining = models.filter(
          (existing) =>
            !patch.models.some(
              (model) =>
                isSameModelIdentity(existing, model) &&
                tryResolveModelProtocol(providerId, existing, writeMapping) ===
                  resolveModelProtocol(patch.authType, model),
            ),
        );
        if (remaining.length !== models.length)
          settings.setValue(`modelProviders.${providerId}`, remaining);
      }
    }

    const effectiveProviders = settings.getModelProviders();
    for (const patch of plan.modelProviders ?? []) {
      const effectiveModels = getModelsForProviderProtocol(
        effectiveProviders,
        patch.authType,
        mapping,
      );
      const expectedModels = getModelsForProviderProtocol(
        { [patch.authType]: patch.models },
        patch.authType,
      );
      const ownProviders =
        settings.getModelProvidersForWrite?.().modelProviders;
      const installedModels = ownProviders
        ? getModelsForProviderProtocol(
            { [patch.authType]: ownProviders[patch.authType] ?? [] },
            patch.authType,
            mapping,
          )
        : expectedModels;
      if (
        expectedModels.some((model) => {
          const winner = effectiveModels.find(
            (effective) =>
              isSameModelIdentity(model, effective) &&
              resolveModelProtocol(patch.authType, model) ===
                resolveModelProtocol(patch.authType, effective),
          );
          const installed = installedModels.find(
            (entry) =>
              isSameModelIdentity(model, entry) &&
              resolveModelProtocol(patch.authType, model) ===
                resolveModelProtocol(patch.authType, entry),
          );
          return (
            !winner ||
            !installed ||
            !isDeepStrictEqual(
              JSON.parse(JSON.stringify({ ...installed, wireApi: undefined })),
              JSON.parse(JSON.stringify({ ...winner, wireApi: undefined })),
            )
          );
        })
      ) {
        throw new ProviderInstallError(
          'A higher-precedence settings scope overrides the installed models. Update the scope that owns this provider.',
          'modelProviders',
          plan.authType,
        );
      }
    }

    // Set auth type
    //
    // 日本語
    // 認証の種類を設定します。
    currentStep = 'authType';
    if (!preserveSelection) {
      settings.setValue('security.auth.selectedType', plan.authType);
    }

    // Legacy credentials
    //
    // 日本語
    // 従来形式の認証情報
    currentStep = 'legacyCredentials';
    if (plan.legacyCredentials?.apiKey != null) {
      settings.setValue('security.auth.apiKey', plan.legacyCredentials.apiKey);
    }
    if (plan.legacyCredentials?.baseUrl != null) {
      settings.setValue(
        'security.auth.baseUrl',
        plan.legacyCredentials.baseUrl,
      );
    }

    // Model selection
    // Re-applying a plan (manual /auth, ACP reconnect, token refresh, or an
    // upgrade that reordered the model list) must not silently move the user
    // off a model they chose. If the plan still offers the current model, keep
    // it; a genuine first-time setup still adopts the provider default. (#5819)
    //
    // 日本語
    // モデルの選択
    // 手動の /auth、ACP の再接続、トークンの更新、モデル一覧の並びが変わったアップグレードなどで
    // 計画を再適用しても、ユーザーが選んだモデルから気付かれず切り替えてはいけません。
    // 計画に現在のモデルがあればそのモデルを維持し、
    // 初回設定の場合は引き続きプロバイダーの既定値を採用します（#5819）。
    currentStep = 'modelSelection';
    let effectiveModelSelection = preserveSelection
      ? undefined
      : plan.modelSelection;
    // When the install moves the current model onto a different API route, the
    // live session must still be re-synced below even though the model itself
    // is kept.
    //
    // 日本語
    // インストールにより現在のモデルが別の API 経路に移る場合、
    // モデル自体は維持しても、稼働中のセッションを
    // 下の処理で新しい経路に同期し直す必要があります。
    let routeResyncSelection: { modelId: string; baseUrl?: string } | undefined;
    if (effectiveModelSelection?.modelId) {
      const currentModelId = settings.getValue('model.name');
      const currentBaseUrl = settings.getValue('model.baseUrl') as
        | string
        | undefined;
      const planOffersCurrentModel =
        typeof currentModelId === 'string' &&
        currentModelId.length > 0 &&
        (plan.modelProviders ?? []).some((patch) =>
          patch.models.some(
            (model) =>
              resolveModelProtocol(patch.authType, model) === plan.authType &&
              (currentBaseUrl === '' || currentBaseUrl === undefined
                ? model.id === currentModelId
                : isSameModelIdentity(
                    { id: currentModelId, baseUrl: currentBaseUrl },
                    model,
                  )),
          ),
        );
      if (planOffersCurrentModel) {
        effectiveModelSelection = undefined;
        // Resolved lazily and only for OpenAI-family plans (the only ones a
        // wire switch applies to). The selection resolver walks EVERY bucket
        // of the pre-install providers map with the throwing per-model
        // resolver, so a hand-edited invalid `wireApi` sitting in an unrelated
        // bucket must not abort this install: skip the route-resync probe
        // instead. The plan's own write path still validates the buckets it
        // writes with the throwing resolver.
        //
        // 日本語
        // 通信形式を切り替えられる OpenAI 系の計画でだけ、必要になってから解決します。
        // 選択の解決処理はすべてのグループを走査します。
        // インストール前のプロバイダーマップに、例外を送出するモデル単位の解決処理を適用するため、
        // 関係のないグループに手編集された不正な `wireApi` がある場合でも、
        // インストールを中断せず、経路の再同期の確認だけを飛ばします。
        // 計画自体の書き込み経路では、書き込み対象のグループを
        // 引き続き例外を送出する解決処理で検証します。
        let previousAuthType: AuthType | undefined;
        if (
          (plan.authType === AuthType.USE_OPENAI ||
            plan.authType === AuthType.USE_OPENAI_RESPONSES) &&
          typeof selectedAuthType === 'string'
        ) {
          try {
            previousAuthType = resolveModelSelectionAuthType(
              selectedAuthType as AuthType,
              typeof previousModelId === 'string' ? previousModelId : undefined,
              previousRuntimeProviders,
              settings.getValue('providerProtocol') as
                | ProviderProtocolConfig
                | undefined,
              typeof previousBaseUrl === 'string' ? previousBaseUrl : undefined,
            );
          } catch {
            previousAuthType = undefined;
          }
        }
        if (
          previousAuthType !== undefined &&
          previousAuthType !== plan.authType
        ) {
          // Keep the user's model, but re-sync onto the new wire for the SAME
          // model rather than adopting the plan's default (whose modelId is
          // always the plan's first model).
          //
          // 日本語
          // ユーザーが選んだモデルを維持し、同じモデルのまま新しい通信形式に再同期します。
          // 計画の既定を採用しません。この既定値の modelId は
          // 常に計画の先頭のモデルです。
          routeResyncSelection = {
            modelId: currentModelId,
            ...(currentBaseUrl ? { baseUrl: currentBaseUrl } : {}),
          };
        }
      }
    }
    if (effectiveModelSelection?.modelId) {
      settings.setValue('model.name', effectiveModelSelection.modelId);
      if (effectiveModelSelection.baseUrl) {
        settings.setValue('model.baseUrl', effectiveModelSelection.baseUrl);
      } else {
        // The plan selects by model id only, so clear any baseUrl disambiguator
        // left by a previous model-picker selection — otherwise the next launch
        // could resolve to a stale provider sharing this model id. Empty-string
        // tombstone so the clear overrides a lower-scope value on merge (an
        // undefined write is dropped from JSON and would not override).
        //
        // 日本語
        // 計画はモデル ID だけで選択するため、以前のモデル選択で設定した区別用の baseUrl があれば消去します。
        // 残っていると次回の起動で、
        // 同じモデル ID を持つ古いプロバイダーに解決する可能性があります。
        // 空文字列を消去の印として使い、マージ時に優先順位の低いスコープの値を上書きします。
        // undefined は JSON に保存されないため、下位スコープの値を上書きできません。
        settings.setValue('model.baseUrl', '');
      }
    }

    // Provider state metadata
    //
    // 日本語
    // プロバイダーの状態のメタデータ
    currentStep = 'providerState';
    for (const [key, entries] of Object.entries(plan.providerState ?? {})) {
      for (const [field, value] of Object.entries(entries)) {
        settings.setValue(`${key}.${field}`, value);
      }
    }

    // Persist to disk
    //
    // 日本語
    // ディスクに永続化します。
    currentStep = 'persist';
    settings.persist();

    // Reload runtime config
    //
    // 日本語
    // 実行時の設定を再読み込みします。
    currentStep = 'reloadModelProviders';
    updatedModelProviders = settings.getModelProviders();
    reloadModelProviders?.(updatedModelProviders);
    const syncSelection = effectiveModelSelection?.modelId
      ? effectiveModelSelection
      : routeResyncSelection;
    if (syncSelection) {
      currentStep = 'syncAuthState';
      syncAuthState?.(
        plan.authType,
        syncSelection.modelId,
        syncSelection.baseUrl,
      );
    }
    if (!preserveSelection && doRefreshAuth && refreshAuth) {
      currentStep = 'refreshAuth';
      await refreshAuth(plan.authType);
    }

    currentStep = 'cleanupBackup';
    settings.cleanupBackup?.();

    return { updatedModelProviders };
  } catch (error) {
    // Best-effort rollback. Each step is wrapped so a failure in one
    // doesn't mask the original error or skip the later steps.
    //
    // 日本語
    // 可能な範囲でロールバックします。手順をそれぞれ個別に保護し、
    // 1つが失敗しても、元のエラーを隠したり後続の手順を飛ばしたりしないようにします。
    try {
      settings.restore?.();
    } catch (restoreErr) {
      // eslint-disable-next-line no-console -- best-effort rollback path
      console.error(
        '[applyProviderInstallPlan] settings.restore failed during rollback:',
        restoreErr,
      );
    }
    try {
      for (const [key, prev] of previousEnvValues) {
        if (prev === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = prev;
        }
      }
    } catch (envErr) {
      // process.env writes can throw if a custom property descriptor on
      // process.env has been installed (rare, but observed in some test
      // harnesses). Don't let it skip the runtime-providers rollback below.
      //
      // 日本語
      // process.env に独自のプロパティ記述子を設定している場合、書き込みが例外を送出し得ます。
      // まれですが、一部のテスト基盤で確認されています。
      // この例外で下の実行時プロバイダーのロールバックを飛ばしてはいけません。
      // eslint-disable-next-line no-console -- best-effort rollback path
      console.error('[applyProviderInstallPlan] env rollback failed:', envErr);
    }
    // Restore in-memory runtime providers — reloadModelProviders may have run
    // before the failure (e.g. before a refreshAuth rejection).
    //
    // 日本語
    // メモリ上の実行時プロバイダーを復元します。reloadModelProviders が
    // refreshAuth の拒否などの失敗より前に実行されている可能性があります。
    try {
      reloadModelProviders?.(previousRuntimeProviders);
    } catch (reloadErr) {
      // eslint-disable-next-line no-console -- best-effort rollback path
      console.error(
        '[applyProviderInstallPlan] reloadModelProviders failed during rollback:',
        reloadErr,
      );
    }
    // Attach the failing step + authType as *structured properties* rather
    // than baking them into the message. Keeps the user-facing message clean
    // (callers show error.message verbatim) while letting devs read
    // error.step / error.authType and the original error.cause off the chain.
    //
    // 日本語
    // 失敗した手順と authType を、メッセージに埋め込まず構造化したプロパティで付けます。
    // 呼び出し元は error.message をそのまま表示するので、ユーザー向けの文面を保てます。
    // 開発者はエラーの連鎖から
    // error.step、error.authType、および元の error.cause を読み取れます。
    const errMsg = error instanceof Error ? error.message : String(error);
    throw new ProviderInstallError(errMsg, currentStep, plan.authType, {
      cause: error instanceof Error ? error : undefined,
    });
  }
}
