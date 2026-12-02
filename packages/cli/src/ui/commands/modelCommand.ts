/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド `/model` の定義（モデル切り替えの中心）。
// 1 つのコマンドで次の複数の「モデル枠」を扱う:
//   - メインモデル（引数なし → 選択ダイアログ、`<model-id>` → 即時切り替え）
//   - --fast（プロンプト候補・投機実行用の軽量モデル）、--voice（音声文字起こし）、
//     --vision（テキスト専用モデル向けに画像を文字起こしする vision bridge 用、--timeout 併用可）、
//     --compaction（チャット圧縮用）、--image（画像生成用）
//   - `<model-id> <prompt>`: 別モデルで 1 回だけプロンプトを実行する（submit_prompt + modelOverride）
// 保存先スコープは --project（workspace 設定）/ --global（user 設定）で指定でき、
// 未指定なら getPersistScopeForModelSelection()（packages/cli/src/config/modelProvidersScope.ts）が決める。
// 主な呼び出し元: packages/cli/src/ui/hooks/slashCommandProcessor.ts（isPickerOnlyModelInvocation も参照）、
// packages/cli/src/ui/opentui/commands-dispatch.ts。メインモデルの切り替え本体は
// packages/cli/src/ui/models/primary-model-switch.ts の switchPrimaryModel()。
import type {
  SlashCommand,
  CommandContext,
  OpenDialogActionReturn,
  MessageActionReturn,
  SubmitPromptActionReturn,
} from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';
import {
  SUBSCRIPTION_MODELS_CACHED,
  SUBSCRIPTION_MODELS_UNAVAILABLE,
} from '@qwen-code/qwen-code-core/qwen/subscription-models.js';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import { subscriptionErrorMessage } from '@qwen-code/qwen-code-core/qwen/subscription-errors.js';
import { MessageType } from '../types.js';
import { getPersistScopeForModelSelection } from '../../config/modelProvidersScope.js';
import {
  AuthType,
  type AvailableModel,
  type Config,
  isImageCapable,
  isImageGenerationCapable,
  resolveModelId,
} from '@qwen-code/qwen-code-core';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import {
  ACP_ROUTE_ID_PREFIX,
  isInlineModelOverrideAllowed,
  parseAcpModelOption,
  resolveAcpFastModelSelector,
} from '../../utils/acpModelUtils.js';
import { VISION_BRIDGE_TIMEOUT_MS } from '@qwen-code/qwen-code-core/services/visionBridge/vision-bridge-service.js';
import { formatAuxModelSelectorForDisplay } from '../../utils/aux-model-selector.js';
import { recordDaemonSessionModelFromConfig } from '../../acp-integration/session-model-persistence.js';
import {
  modelAuthPolicyError,
  switchPrimaryModel,
} from '../models/primary-model-switch.js';
import {
  formatUnsupportedVoiceModelMessage,
  isSelectableVoiceModel,
} from '../voice/voice-model.js';

// 【補足】以下 5 つは「指定されたモデルが使えない」ときにエラーメッセージ末尾へ付ける設定方法の案内文。
// モデル枠（メイン / fast / vision / compaction / image）ごとに案内が少し異なる。
const MAIN_MODEL_CONFIGURATION_HINT =
  'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model without arguments to choose from configured models.';

const FAST_MODEL_CONFIGURATION_HINT =
  'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model --fast without a model to choose from configured models.';

const VISION_MODEL_CONFIGURATION_HINT =
  'Configure an image-capable model in settings.modelProviders and ensure the required environment variables are set. Run /model --vision <model-id> to set it, or leave it unset to auto-pick a same-provider vision model.';

const COMPACTION_MODEL_CONFIGURATION_HINT =
  'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model --compaction without a model to choose from configured models.';

const IMAGE_MODEL_CONFIGURATION_HINT =
  'Configure a model with supportsImageGeneration: true (or legacy imageOnly: true), baseUrl, and envKey in settings.modelProviders. Run /model --image <model-id> to select it.';

// 【補足】「フラグだけで、モデル ID もプロンプトも無い」呼び出し（例: `/model --fast --project`）を判定する正規表現。
// その場合はダイアログ（ピッカー）を開くだけなので、slashCommandProcessor.ts の
// shouldHideSlashCommandInvocation() が isPickerOnlyModelInvocation() を使い、入力したコマンド行を履歴に残さない。
// `as const` により配列要素がリテラル型の読み取り専用タプルになる。
const MODEL_PICKER_FLAGS = [
  'fast',
  'voice',
  'vision',
  'compaction',
  'image',
  'project',
  'global',
] as const;
const MODEL_PICKER_FLAG_PATTERN = `(?:${MODEL_PICKER_FLAGS.join('|')})`;
const MODEL_PICKER_ONLY_PATTERN = new RegExp(
  `^(?:\\s*--${MODEL_PICKER_FLAG_PATTERN})*\\s*$`,
);

export function isPickerOnlyModelInvocation(args: string): boolean {
  return MODEL_PICKER_ONLY_PATTERN.test(args);
}

// 【補足】`--timeout` とその値（任意）に一致する正規表現。
// `(?=\s|$)` は先読み（--timeoutX を除外）、`(?!--)` は「次のトークンが別フラグなら値として取らない」否定先読み。
// 値はキャプチャグループ 1（match[1]）に入る。値が無い場合は undefined。
const VISION_TIMEOUT_FLAG_PATTERN =
  /(?:^|\s)--timeout(?=\s|$)(?:\s+(?!--)(\S+))?/;

function isVisionArgs(args: string): boolean {
  return args === '--vision' || args.startsWith('--vision ');
}

/**
 * Splits `--timeout <value>` out of a `/model --vision` invocation, in any
 * position. Other invocations are returned untouched so an inline
 * `<model-id> <prompt>` keeps a literal `--timeout` in its prompt.
 *
 * 日本語
 * `/model --vision` の呼び出しから、位置を問わず `--timeout <value>` を切り出す。
 * それ以外の呼び出しはそのまま返すので、インラインの `<model-id> <prompt>` では
 * プロンプト中の `--timeout` が文字どおり残る。
 * 【補足】--timeout を除いた残りが `--vision ...` の形である場合だけ切り出しを確定する。
 * --vision 以外で --timeout が残った場合は、後段の action で「--vision 専用」とエラーにする。
 */
function extractVisionTimeoutFlag(args: string): {
  args: string;
  timeoutFlag: RegExpExecArray | null;
} {
  const timeoutFlag = VISION_TIMEOUT_FLAG_PATTERN.exec(args);
  const remaining = timeoutFlag
    ? args.replace(timeoutFlag[0], ' ').trim()
    : args;
  return timeoutFlag && isVisionArgs(remaining)
    ? { args: remaining, timeoutFlag }
    : { args, timeoutFlag: null };
}

// 【補足】タイムアウト値を解析してミリ秒にする。書式は「数値」（秒）、「数値s」（秒）、「数値ms」（ミリ秒）。
// 0 以下や 2_147_483_647（setTimeout が扱える 32bit 符号付き整数の最大値）を超える値は無効（undefined）。
// `2_147_483_647` の `_` は数値リテラルの区切り文字（Java と同じ）。
function parseVisionTimeoutMs(value: string | undefined): number | undefined {
  const match = value ? /^(\d+)(s|ms)?$/.exec(value) : null;
  if (!match) return undefined;
  const timeoutMs = Number(match[1]) * (match[2] === 'ms' ? 1 : 1000);
  return timeoutMs > 0 && timeoutMs <= 2_147_483_647 ? timeoutMs : undefined;
}

function formatVisionTimeout(timeoutMs: number): string {
  return timeoutMs % 1000 === 0 ? `${timeoutMs / 1000}s` : `${timeoutMs}ms`;
}

/**
 * Parse --project / --global scope flags from the argument string.
 * Returns the resolved scope override and the remaining args with flags stripped.
 *
 * 日本語
 * 引数文字列から --project / --global のスコープフラグを解析する。
 * 決定したスコープの上書き値と、フラグを取り除いた残りの引数を返す。
 * 【補足】両方指定された場合は --project が優先されるが、action 側で hasProject && hasGlobal をエラーにしている。
 */
function parseScopeFlags(args: string): {
  scopeOverride: SettingScope | undefined;
  remaining: string;
  hasProject: boolean;
  hasGlobal: boolean;
} {
  let scopeOverride: SettingScope | undefined;
  let remaining = args;
  const hasProject = /(?:^|\s)--project(?:\s|$)/.test(remaining);
  const hasGlobal = /(?:^|\s)--global(?:\s|$)/.test(remaining);

  if (hasProject) {
    scopeOverride = SettingScope.Workspace;
    remaining = remaining.replace(/(?:^|\s)--project(?:\s|$)/, ' ').trim();
  } else if (hasGlobal) {
    scopeOverride = SettingScope.User;
    remaining = remaining.replace(/(?:^|\s)--global(?:\s|$)/, ' ').trim();
  }

  return { scopeOverride, remaining, hasProject, hasGlobal };
}

// 【補足】明示フラグがあればそれを、無ければ「有効な modelProviders を持つスコープ」等から保存先を決める。
function resolveScope(
  settings: LoadedSettings,
  scopeOverride: SettingScope | undefined,
): SettingScope {
  return scopeOverride ?? getPersistScopeForModelSelection(settings);
}

// 【補足】ダイアログを開く戻り値（OpenDialogActionReturn）にスプレッド構文 `...` で混ぜ込むための部分オブジェクト。
// スコープ指定があれば { persistScope: ... }、無ければ空オブジェクト {}（プロパティを付けない）を返す。
// 戻り値型の `{}` は「何でもよい型」として lint に警告されるため、上の eslint-disable で明示的に許可している。
function persistScopeSpread(
  scopeOverride: SettingScope | undefined,
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
): { persistScope: 'workspace' } | { persistScope: 'user' } | {} {
  if (scopeOverride === SettingScope.Workspace)
    return { persistScope: 'workspace' as const };
  if (scopeOverride === SettingScope.User)
    return { persistScope: 'user' as const };
  return {};
}

/**
 * `/model --fast <id>` prints and accepts the selector half of a persisted
 * `authType:id\0<baseUrl>` pin; re-entering that printed value must not
 * silently drop the live endpoint pin and rebind the first same-id registry
 * entry (#12760). Keep the pinned setting when it names the same model; an
 * argument carrying its own `\0` endpoint, or naming a different model, is
 * persisted as given.
 *
 * 日本語
 * `/model --fast <id>` は、保存済みの `authType:id\0<baseUrl>` ピン（固定指定）のうち
 * セレクター部分（前半）を表示し、入力としても受け付ける。その表示値を再入力したときに、
 * 有効なエンドポイントのピンを黙って捨てて、同じ ID を持つ最初のレジストリ項目に結び付け直してはならない（#12760）。
 * 同じモデルを指している場合はピン付きの設定をそのまま保持する。
 * 引数自身が `\0` 付きのエンドポイントを含む場合や、別のモデルを指している場合は、与えられたとおりに保存する。
 * 【補足】`\0`（NUL 文字）はセレクターと baseUrl の区切り。同じモデル ID が複数のエンドポイント
 * （例: 別の OpenAI 互換サーバー）に存在しうるため、baseUrl まで含めて一意に特定するための仕組み。
 */
function preservedAuxModelSetting(
  persisted: unknown,
  modelName: string,
  selector: { authType?: AuthType; modelId: string },
): string {
  if (
    typeof persisted !== 'string' ||
    !persisted.includes('\0') ||
    modelName.includes('\0')
  ) {
    return modelName;
  }
  try {
    const pinned = resolveModelId(persisted.trim().split('\0', 1)[0]);
    if (
      pinned?.modelId === selector.modelId &&
      (!selector.authType ||
        !pinned?.authType ||
        pinned.authType === selector.authType)
    ) {
      return persisted;
    }
  } catch {
    // An unparseable pin is not preserved.
    // 解析できないピンは保持しない。
  }
  return modelName;
}

function persistSetting(
  settings: LoadedSettings,
  path: string,
  value: unknown,
  scopeOverride?: SettingScope,
): void {
  settings.setValue(resolveScope(settings, scopeOverride), path, value);
}

// 【補足】メインモデルを切り替え、必要なら設定に保存する。戻り値は切り替え後のモデル ID。
// - parsed.authType がある（`gpt-4(USE_OPENAI)` のように認証種別付きで指定）: その認証種別で切り替え、
//   security.auth.selectedType と model.name を保存する。
//   Qwen OAuth へ切り替える場合（または現在未認証の場合）は、キャッシュ済み認証情報が必須
//   （requireCachedCredentials）。コマンド中にブラウザでの OAuth ログインを始めないため【推測】。
// - authType が無い: 現在の認証種別のままモデル ID だけを切り替える。
// persistSelection=false の場合は切り替えのみで保存しない（実行ポリシーで保存禁止のセッション向け）。
async function switchMainModel(
  config: Config,
  settings: LoadedSettings,
  currentAuthType: AuthType,
  parsed: ReturnType<typeof parseAcpModelOption>,
  scopeOverride?: SettingScope,
  persistSelection = true,
): Promise<string> {
  if (parsed.authType) {
    await switchPrimaryModel(
      config,
      settings,
      parsed.authType,
      parsed.modelId,
      parsed.authType === AuthType.QWEN_OAUTH &&
        (parsed.authType !== currentAuthType ||
          !config.getContentGeneratorConfig()?.authType)
        ? { requireCachedCredentials: true }
        : undefined,
    );
    if (persistSelection) {
      persistSetting(
        settings,
        'security.auth.selectedType',
        parsed.authType,
        scopeOverride,
      );
      persistSetting(settings, 'model.name', parsed.modelId, scopeOverride);
      // `/model <id>` selects by id only, so clear any baseUrl disambiguator left
      // by a previous model-picker selection — otherwise next launch would
      // resolve to a different provider than this switch just chose. Use an
      // empty-string tombstone so the clear overrides a lower-scope value (an
      // undefined write is dropped from JSON and would not override on merge).
      //
      // 日本語
      // `/model <id>` は ID だけで選択するので、以前のモデルピッカーでの選択が残した baseUrl の区別子をクリアする。
      // さもないと次回起動時に、今回の切り替えで選んだものとは別のプロバイダーに解決されてしまう。
      // 空文字列を「削除済みの印（tombstone）」として書き込み、より低いスコープの値も上書きされるようにする
      // （undefined を書くと JSON から落とされ、マージ時に上書きにならない）。
      persistSetting(settings, 'model.baseUrl', '', scopeOverride);
    }
    return parsed.modelId;
  }

  await switchPrimaryModel(config, settings, currentAuthType, parsed.modelId);
  if (persistSelection) {
    persistSetting(settings, 'model.name', parsed.modelId, scopeOverride);
    persistSetting(settings, 'model.baseUrl', '', scopeOverride);
  }
  return parsed.modelId;
}

// 【補足】「指定モデルが現在の認証種別では使えない」旨のエラーメッセージを組み立てる。
// 利用可能なモデル ID の一覧（重複除去）と、モデル枠ごとの設定案内を付ける。
// kind はリテラル型のユニオン（列挙型の代わり）で、許可された文字列以外はコンパイルエラーになる。
function formatUnavailableModelMessage(
  kind:
    | 'Model'
    | 'Fast model'
    | 'Vision model'
    | 'Compaction model'
    | 'Image model',
  modelName: string,
  authType: AuthType,
  availableModels: AvailableModel[],
): string {
  const availableModelIds = Array.from(
    new Set(availableModels.map((model) => model.id)),
  );
  const availableModelsLine =
    availableModelIds.length === 0
      ? `No models are configured for auth type '${authType}'.`
      : `Available models for '${authType}': ${availableModelIds.join(', ')}.`;

  const hint =
    kind === 'Fast model'
      ? FAST_MODEL_CONFIGURATION_HINT
      : kind === 'Vision model'
        ? VISION_MODEL_CONFIGURATION_HINT
        : kind === 'Compaction model'
          ? COMPACTION_MODEL_CONFIGURATION_HINT
          : kind === 'Image model'
            ? IMAGE_MODEL_CONFIGURATION_HINT
            : MAIN_MODEL_CONFIGURATION_HINT;

  return (
    `${kind} '${modelName}' is not available for auth type '${authType}'.\n` +
    `${availableModelsLine}\n` +
    hint
  );
}

// Auxiliary model selectors share the same "not configured for any auth type"
// message shape, differing only in the label and configuration hint.
// 補助モデル（fast / vision / compaction / image）のセレクターは、「どの認証種別にも設定されていない」という
// 同じ形のメッセージを共有し、違うのはラベルと設定案内だけである。
function formatUnavailableAuxModelMessage(
  label: 'Fast model' | 'Vision model' | 'Compaction model' | 'Image model',
  modelName: string,
  availableModels: AvailableModel[],
  hint: string,
): string {
  const availableModelIds = Array.from(
    new Set(availableModels.map((model) => model.id)),
  );
  const availableModelsLine =
    availableModelIds.length === 0
      ? 'No models are configured.'
      : `Configured models: ${availableModelIds.join(', ')}.`;

  return (
    `${label} '${modelName}' is not configured for any auth type.\n` +
    `${availableModelsLine}\n` +
    hint
  );
}

function formatUnavailableFastModelMessage(
  modelName: string,
  availableModels: AvailableModel[],
): string {
  return formatUnavailableAuxModelMessage(
    'Fast model',
    modelName,
    availableModels,
    FAST_MODEL_CONFIGURATION_HINT,
  );
}

function formatUnavailableVisionModelMessage(
  modelName: string,
  availableModels: AvailableModel[],
): string {
  return formatUnavailableAuxModelMessage(
    'Vision model',
    modelName,
    availableModels,
    VISION_MODEL_CONFIGURATION_HINT,
  );
}

function formatUnavailableCompactionModelMessage(
  modelName: string,
  availableModels: AvailableModel[],
): string {
  return formatUnavailableAuxModelMessage(
    'Compaction model',
    modelName,
    availableModels,
    COMPACTION_MODEL_CONFIGURATION_HINT,
  );
}

function formatUnavailableImageModelMessage(
  modelName: string,
  availableModels: AvailableModel[],
): string {
  return formatUnavailableAuxModelMessage(
    'Image model',
    modelName,
    availableModels,
    IMAGE_MODEL_CONFIGURATION_HINT,
  );
}

// 【補足】vision モデル ID が複数のエンドポイント（baseUrl）に一致して一意に決められないときのメッセージ。
// ダイアログで正確なエンドポイントを選ぶよう案内し、スクリプト向けには `authType:id` 形式の指定方法も示す。
function formatAmbiguousVisionModelMessage(
  modelName: string,
  matchingModels: AvailableModel[],
): string {
  const endpoints = matchingModels
    .map((model) => model.baseUrl ?? '(default endpoint)')
    .join(', ');
  const qualifiedSelectors = Array.from(
    new Set(
      matchingModels
        .map((model) =>
          model.authType ? `${model.authType}:${model.id}` : undefined,
        )
        .filter((selector): selector is string => selector !== undefined),
    ),
  );
  const scriptedHint =
    qualifiedSelectors.length > 1
      ? `\n${t(
          'For scripts, pass an auth-qualified selector such as {{selector}}.',
          {
            selector: qualifiedSelectors[0],
          },
        )}`
      : '';
  return (
    t("Vision model '{{modelName}}' matches multiple configured endpoints.", {
      modelName,
    }) +
    '\n' +
    t('Matching endpoints: {{endpoints}}.', { endpoints }) +
    '\n' +
    t(
      'Run /model --vision without an argument and choose the exact endpoint.',
    ) +
    scriptedHint
  );
}

// Shown when a user pins a model that isn't known to accept images. The pin is
// still honored, but the bridge will send images to it, so flag it. Reuses the
// same translated key the model dialog emits (ModelDialog.tsx) so both paths
// stay i18n-consistent.
//
// 日本語
// 画像を受け付けると分かっていないモデルをユーザーがピン留めしたときに表示する。
// ピン留め自体は尊重するが、bridge はそのモデルに画像を送るので警告しておく。
// モデルダイアログ（ModelDialog.tsx）が出すのと同じ翻訳キーを再利用し、両方の経路で i18n の一貫性を保つ。
function formatNonVisionModelWarning(modelName: string): string {
  return t(
    "⚠ '{{model}}' is not a known image-capable model; the vision bridge may fail on images.",
    { model: modelName },
  );
}

function formatUnavailableVoiceModelMessage(
  modelName: string,
  availableModels: AvailableModel[],
): string {
  const availableModelIds = Array.from(
    new Set(availableModels.map((model) => model.id)),
  );
  const availableModelsLine =
    availableModelIds.length === 0
      ? t('No models are configured.')
      : t('Configured models: {{models}}.', {
          models: availableModelIds.join(', '),
        });

  return (
    t("Voice model '{{modelName}}' is not configured.", { modelName }) +
    '\n' +
    `${availableModelsLine}\n` +
    t(
      'Configure a unique model id in settings.modelProviders or run /model --voice to select an available model.',
    )
  );
}

// Get an array of the available model IDs as strings, filtered by mode
// 利用可能なモデル ID を文字列配列で取得する（モードに応じてフィルタする）。
// 【補足】モデル定義には「その枠専用」のフラグ（fastOnly / voiceOnly / imageOnly / visionOnly）があり、
// 専用モデルは他の枠の候補から除外する。image モードだけは認証種別を問わず全設定モデル
// （getAllConfiguredModels）から画像生成対応のものを探す。入力補完（completion）から使われる。
function getAvailableModelIds(
  context: CommandContext,
  mode: 'main' | 'fast' | 'voice' | 'vision' | 'compaction' | 'image' = 'main',
) {
  const { services } = context;
  const { config } = services;
  if (!config) {
    return [];
  }
  const models =
    mode === 'image'
      ? config.getAllConfiguredModels()
      : config.getAvailableModels();
  const availableModels = models.filter((m) => {
    if (mode === 'image')
      return isImageGenerationCapable(m) && !m.fastOnly && !m.voiceOnly;
    if (mode === 'vision') return !m.fastOnly && !m.voiceOnly && !m.imageOnly;
    if (mode === 'fast') return !m.voiceOnly && !m.imageOnly && !m.visionOnly;
    if (mode === 'voice') return !m.fastOnly && !m.imageOnly && !m.visionOnly;
    // 'main' and 'compaction' exclude all selector-only models.
    // 'main' と 'compaction' は、特定の枠専用のモデルをすべて除外する。
    return !m.fastOnly && !m.voiceOnly && !m.imageOnly && !m.visionOnly;
  });
  return availableModels.map((model) => model.id);
}

// 【補足】`/model` コマンド本体。completionPriority: 100 は、補完候補の一致度が同程度のときに
// 他のコマンド（例: /mcp, /memory）より上位に出すための優先度。
export const modelCommand: SlashCommand = {
  name: 'model',
  completionPriority: 100,
  get description() {
    return t(
      'Switch the model for this session (--fast for suggestion model, --voice for voice transcription model, --vision for the vision bridge model, --compaction for chat compression model, --image for the image generation model, --project to persist to project settings, --global to persist to user settings, [model-id] to switch immediately, or [model-id] [prompt] to run a one-off prompt on another model; the inline prompt is sent verbatim without @file expansion).',
    );
  },
  argumentHint:
    '[--fast|--voice|--vision [--timeout <seconds>]|--compaction|--image] [--project|--global] [<model-id>] | <model-id> <prompt>',
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  // 【補足】入力補完。まずフラグ名（--fast 等）の前方一致を候補にし、一致するフラグが無ければ
  // 入力中のフラグからモデル枠（mode）を判定して、その枠で選べるモデル ID を前方一致で返す。
  // 戻り値 null は「補完候補なし」。
  completion: async (context, partialArg) => {
    if (partialArg) {
      const flagCompletions = [
        {
          value: '--fast',
          description: t(
            'Set a lighter model for prompt suggestions and speculative execution',
          ),
        },
        {
          value: '--voice',
          description: t('Set the model for voice transcription'),
        },
        {
          value: '--vision',
          description: t(
            'Set the image-capable model used to transcribe images for a text-only main model',
          ),
        },
        {
          value: '--timeout',
          description: t(
            'Set the vision bridge timeout in seconds (use with --vision)',
          ),
        },
        {
          value: '--compaction',
          description: t(
            'Set the model used for chat compression (auto-compaction)',
          ),
        },
        {
          value: '--image',
          description: t('Set the model used to generate images'),
        },
        {
          value: '--project',
          description: t(
            'Persist the model selection to the project settings (workspace scope)',
          ),
        },
        {
          value: '--global',
          description: t(
            'Persist the model selection to the user settings (global scope)',
          ),
        },
      ].filter((item) => item.value.startsWith(partialArg));
      if (flagCompletions.length > 0) {
        return flagCompletions;
      }
      const trimmed = partialArg.trim();
      if (trimmed) {
        let mode:
          | 'main'
          | 'fast'
          | 'voice'
          | 'vision'
          | 'compaction'
          | 'image' = 'main';
        // Strip all known flags to isolate the model prefix for completion
        // 既知のフラグをすべて取り除き、補完対象となるモデル名の入力途中部分だけを取り出す。
        const modelPrefix = trimmed
          .replace(/(?:^|\s)--fast(?:\s|$)/, ' ')
          .replace(/(?:^|\s)--voice(?:\s|$)/, ' ')
          .replace(/(?:^|\s)--vision(?:\s|$)/, ' ')
          .replace(/(?:^|\s)--compaction(?:\s|$)/, ' ')
          .replace(/(?:^|\s)--image(?:\s|$)/, ' ')
          .replace(/(?:^|\s)--project(?:\s|$)/, ' ')
          .replace(/(?:^|\s)--global(?:\s|$)/, ' ')
          .replace(VISION_TIMEOUT_FLAG_PATTERN, ' ')
          .trim();
        if (/(?:^|\s)--fast(?:\s|$)/.test(trimmed)) mode = 'fast';
        else if (/(?:^|\s)--voice(?:\s|$)/.test(trimmed)) mode = 'voice';
        else if (/(?:^|\s)--vision(?:\s|$)/.test(trimmed)) mode = 'vision';
        else if (/(?:^|\s)--compaction(?:\s|$)/.test(trimmed))
          mode = 'compaction';
        else if (/(?:^|\s)--image(?:\s|$)/.test(trimmed)) mode = 'image';
        return getAvailableModelIds(context, mode).filter((id) =>
          id.startsWith(modelPrefix),
        );
      }
      return null;
    } else {
      return null;
    }
  },
  action: async (
    context: CommandContext,
    actionArgs: string,
  ): Promise<
    OpenDialogActionReturn | MessageActionReturn | SubmitPromptActionReturn
  > => {
    const { services } = context;
    const { config, settings } = services;

    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Configuration not available.'),
      };
    }

    // Parse --project / --global scope flags first, then process the rest
    // まず --project / --global のスコープフラグを解析し、その後で残りを処理する。
    // 【補足】action の処理は大きく次の順で分岐する:
    //   1. スコープフラグ・実行ポリシー・信頼状態のチェック
    //   2. --voice / --fast / --vision / --compaction / --image の各補助モデル枠の処理
    //   3. 引数なし → メインモデル選択ダイアログ（非対話なら現在のモデルを表示）
    //   4. `<model-id>` → メインモデルの即時切り替え、`<model-id> <prompt>` → 1 回限りの別モデル実行
    // invocation.args（ユーザーが入力した生の引数）を優先し、無ければ actionArgs を使う。
    const rawArgs = context.invocation?.args?.trim() || actionArgs.trim();
    const {
      scopeOverride,
      remaining: scopedArgs,
      hasProject,
      hasGlobal,
    } = parseScopeFlags(rawArgs);
    const { args, timeoutFlag } = extractVisionTimeoutFlag(scopedArgs);
    // Reject mutually exclusive scope flags
    // 同時に指定できないスコープフラグの組み合わせを拒否する。
    if (hasProject && hasGlobal) {
      return {
        type: 'message',
        messageType: 'error',
        content: t(
          'Cannot use both --project and --global. Choose one scope flag.',
        ),
      };
    }
    // 【補足】実行ポリシーによる制限:
    // - workspace 設定への書き込みが禁止されているのに --project が指定された
    // - モデル選択の保存が禁止されている（persistModelSelection=false）のに、保存を伴う指定
    //   （--project / --global / 補助モデル枠の変更。補助モデルは設定に保存するしか効かない）がされた
    // いずれもこのセッションでは使えない旨を返す。
    const auxiliarySelection =
      /(?:^|\s)--(?:fast|voice|vision|compaction|image)(?:\s|$)/.test(rawArgs);
    if (
      (hasProject &&
        context.executionPolicy?.allowWorkspaceSettingsWrite === false) ||
      (context.executionPolicy?.persistModelSelection === false &&
        (hasProject || hasGlobal || auxiliarySelection))
    ) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('This model selection is not available in this session.'),
      };
    }
    // Reject --project when workspace is untrusted — workspace settings are
    // ignored on merge, so the save would silently not take effect.
    // ワークスペースが信頼されていない場合は --project を拒否する。workspace 設定はマージ時に無視されるため、
    // 保存しても黙って反映されないからである。
    if (
      scopeOverride === SettingScope.Workspace &&
      settings &&
      !settings.isTrusted
    ) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Workspace is untrusted; run /trust first or use --global.'),
      };
    }
    const scopeSuffix =
      scopeOverride === SettingScope.Workspace
        ? t(' (this project)')
        : scopeOverride === SettingScope.User
          ? t(' (global)')
          : '';
    // Selector flags never take an inline prompt, so a leftover --timeout is a
    // misplaced flag rather than prompt text.
    // セレクター用フラグはインラインのプロンプトを取らないので、残った --timeout はプロンプト本文ではなく
    // 置き場所を間違えたフラグとみなす。
    if (args.startsWith('--') && VISION_TIMEOUT_FLAG_PATTERN.test(args)) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('--timeout can only be used with --vision.'),
      };
    }
    // 【補足】--voice: 音声文字起こし用モデルの設定。モデル未指定なら、対話モードは選択ダイアログ、
    // それ以外は現在値の表示。指定時は全設定モデルから ID 完全一致で 1 件に絞れること、
    // かつ音声入力に対応したモデルであること（isSelectableVoiceModel）を確認して voiceModel に保存する。
    const isVoiceModelCommand =
      args === '--voice' || args.startsWith('--voice ');
    if (isVoiceModelCommand) {
      const modelName = args.replace('--voice', '').trim();
      if (!modelName) {
        if (context.executionMode !== 'interactive') {
          const voiceModel =
            context.services.settings?.merged?.voiceModel?.trim() ||
            t('not set');
          return {
            type: 'message',
            messageType: 'info',
            content: t(
              'Current voice model: {{voiceModel}}\nUse "/model --voice <model-id>" to set voice model.',
              { voiceModel },
            ),
          };
        }
        return {
          type: 'dialog',
          dialog: 'voice-model',
          ...persistScopeSpread(scopeOverride),
        };
      }

      if (!settings) {
        return {
          type: 'message',
          messageType: 'error',
          content: t('Settings service not available.'),
        };
      }

      const availableModels = config
        .getAllConfiguredModels()
        .filter((m) => !m.fastOnly && !m.imageOnly && !m.visionOnly);
      const matches = availableModels.filter((model) => model.id === modelName);
      if (matches.length === 0) {
        return {
          type: 'message',
          messageType: 'error',
          content: formatUnavailableVoiceModelMessage(
            modelName,
            availableModels,
          ),
        };
      }
      if (matches.length > 1) {
        return {
          type: 'message',
          messageType: 'error',
          content: t(
            "Voice model '{{modelName}}' is ambiguous. Configure a unique model id before using /model --voice.",
            { modelName },
          ),
        };
      }
      // 【補足】`matches[0]!` の `!` は非 null アサーション（直前のチェックで 1 件あることが保証済み）。
      if (!isSelectableVoiceModel(matches[0]!)) {
        return {
          type: 'message',
          messageType: 'error',
          content: formatUnsupportedVoiceModelMessage(modelName),
        };
      }

      persistSetting(settings, 'voiceModel', modelName, scopeOverride);
      return {
        type: 'message',
        messageType: 'info',
        content: t('Voice Model') + ': ' + modelName + scopeSuffix,
      };
    }

    // 【補足】--fast: プロンプト候補や投機実行（speculative execution）、セッションタイトル生成などの
    // 補助的な LLM 呼び出し（side query）に使う軽量モデルの設定。
    // settings の fastModel に保存する。メインモデルとは別のプロバイダーのモデルも指定できる。
    const isFastModelCommand = args === '--fast' || args.startsWith('--fast ');
    if (isFastModelCommand) {
      const modelName = args.replace('--fast', '').trim();
      if (!modelName) {
        // Open model dialog in fast-model mode (interactive) or return current fast model (non-interactive)
        // fast モデル用モードでモデルダイアログを開く（対話モード）か、現在の fast モデルを返す（非対話モード）。
        if (context.executionMode !== 'interactive') {
          // The picker persists `authType:id\0<baseUrl>`; report the selector.
          // A hand-edited settings.json can hold a non-string value (the
          // workspace-models routes test that shape) — report "not set"
          // instead of throwing on `.split`.
          //
          // 日本語
          // ピッカーは `authType:id\0<baseUrl>` の形で保存するので、セレクター部分（\0 の前）を表示する。
          // 手で編集した settings.json には文字列以外の値が入っていることがある
          // （workspace-models のルートのテストがその形を扱っている）。その場合は `.split` で例外を投げず「not set」と表示する。
          const rawFastModel = context.services.settings?.merged?.fastModel;
          const fastModel =
            (typeof rawFastModel === 'string'
              ? rawFastModel.trim().split('\0', 1)[0]
              : '') || 'not set';
          return {
            type: 'message',
            messageType: 'info',
            content: `Current fast model: ${fastModel}\nUse "/model --fast <model-id>" to set fast model.`,
          };
        }
        return {
          type: 'dialog',
          dialog: 'fast-model',
          ...persistScopeSpread(scopeOverride),
        };
      }
      // Set fast model
      // fast モデルを設定する。
      if (!settings) {
        return {
          type: 'message',
          messageType: 'error',
          content: t('Settings service not available.'),
        };
      }

      const contentGeneratorConfig = config.getContentGeneratorConfig();
      const authType = contentGeneratorConfig?.authType;
      if (!authType) {
        return {
          type: 'message',
          messageType: 'error',
          content: t('Authentication type not available.'),
        };
      }

      // 【補足】ACP（IDE 連携）から来る形式（`qwen-route:v1:` で始まるルート ID や `id(authType)`）なら
      // resolveAcpFastModelSelector() で `authType:id` 形式のセレクターに変換する。通常入力はそのまま使う。
      const fastModelSelector =
        modelName.startsWith(ACP_ROUTE_ID_PREFIX) ||
        parseAcpModelOption(modelName).authType
          ? resolveAcpFastModelSelector(
              modelName,
              config.getAllConfiguredModels(),
            )
          : modelName;
      // 【補足】即時実行関数（IIFE）で try/catch を式として使い、解析失敗時は undefined にする。
      // resolveModelId は `authType:modelId` または `modelId` を { authType?, modelId } に分解する。
      const selector = (() => {
        try {
          return fastModelSelector
            ? resolveModelId(fastModelSelector)
            : undefined;
        } catch {
          return undefined;
        }
      })();
      if (!selector || !fastModelSelector) {
        return {
          type: 'message',
          messageType: 'error',
          content: formatUnavailableFastModelMessage(modelName, []),
        };
      }

      const availableModels = (
        selector.authType
          ? config.getAvailableModelsForAuthType(selector.authType)
          : config.getAllConfiguredModels()
      ).filter((m) => !m.voiceOnly && !m.imageOnly && !m.visionOnly);
      if (!availableModels.some((model) => model.id === selector.modelId)) {
        return {
          type: 'message',
          messageType: 'error',
          content: selector.authType
            ? formatUnavailableModelMessage(
                'Fast model',
                selector.modelId,
                selector.authType,
                availableModels,
              )
            : formatUnavailableFastModelMessage(modelName, availableModels),
        };
      }

      const fastModelToPersist = preservedAuxModelSetting(
        settings.merged?.fastModel,
        fastModelSelector,
        selector,
      );
      persistSetting(settings, 'fastModel', fastModelToPersist, scopeOverride);
      // Sync the runtime Config so forked agents pick up the change immediately
      // without requiring a restart.
      // 実行中の Config も同期し、フォークされたエージェントが再起動なしで変更をすぐ反映できるようにする。
      config.setFastModel(fastModelToPersist);
      return {
        type: 'message',
        messageType: 'info',
        content: t('Fast Model') + ': ' + modelName + scopeSuffix,
      };
    }

    // 【補足】--vision: テキスト専用のメインモデルに画像が渡されたとき、画像を文字起こしする
    // 「vision bridge」用のモデルとタイムアウトの設定。パターンは:
    //   - `--vision --timeout 60` → タイムアウトだけ保存
    //   - `--vision`（モデルなし）→ 対話ならダイアログ、非対話なら現在値表示
    //   - `--vision <id> [--timeout N]` → モデルを `authType:id[\0baseUrl]` の一意な形にして保存
    if (isVisionArgs(args)) {
      const modelName = args.replace('--vision', '').trim();
      const timeoutMs = timeoutFlag
        ? parseVisionTimeoutMs(timeoutFlag[1])
        : undefined;
      if (timeoutFlag && timeoutMs === undefined) {
        return {
          type: 'message',
          messageType: 'error',
          content: t(
            'Invalid --timeout value "{{value}}". Use a positive whole number of seconds, such as 60, 60s or 90000ms.',
            { value: timeoutFlag[1] ?? '' },
          ),
        };
      }
      // 【補足】タイムアウト（と必要ならモデル）を 1 回の書き込みでまとめて保存し、実行中の Config にも反映する。
      // 保存したスコープより優先度の高い設定（例: システム設定）が別の値を持つ場合は、
      // 実際に有効な値（merged）が異なる旨を表示する。
      const persistTimeout = (
        settings: LoadedSettings,
        timeoutMs: number,
        visionModel?: string,
      ): string => {
        settings.setTopLevelValues(resolveScope(settings, scopeOverride), {
          ...(visionModel === undefined ? {} : { visionModel }),
          visionBridgeTimeoutMs: timeoutMs,
        });
        const effectiveTimeoutMs = settings.merged.visionBridgeTimeoutMs;
        config.setVisionBridgeTimeoutMs(effectiveTimeoutMs);
        const timeout = formatVisionTimeout(timeoutMs);
        if (effectiveTimeoutMs === timeoutMs) {
          return (
            t('Vision bridge timeout: {{timeout}}', { timeout }) + scopeSuffix
          );
        }
        return t(
          'Saved vision bridge timeout {{timeout}}{{scope}}. A higher-priority setting keeps the effective timeout at {{effectiveTimeout}}.',
          {
            timeout,
            scope: scopeSuffix,
            effectiveTimeout: formatVisionTimeout(
              config.getVisionBridgeTimeoutMs() ?? VISION_BRIDGE_TIMEOUT_MS,
            ),
          },
        );
      };
      if (!modelName && timeoutMs !== undefined) {
        if (!settings) {
          return {
            type: 'message',
            messageType: 'error',
            content: t('Settings service not available.'),
          };
        }
        return {
          type: 'message',
          messageType: 'info',
          content: persistTimeout(settings, timeoutMs),
        };
      }
      if (!modelName) {
        // Open the model picker in vision mode (interactive) or print the
        // current vision model (non-interactive).
        // vision モードでモデルピッカーを開く（対話モード）か、現在の vision モデルを表示する（非対話モード）。
        if (context.executionMode !== 'interactive') {
          const visionModel =
            context.services.settings?.merged?.visionModel?.trim();
          const currentTimeoutMs = config.getVisionBridgeTimeoutMs();
          return {
            type: 'message',
            messageType: 'info',
            content:
              t(
                'Current vision model: {{visionModel}}\nUse "/model --vision <model-id>" to set the vision bridge model.',
                {
                  visionModel: visionModel
                    ? formatAuxModelSelectorForDisplay(visionModel)
                    : t('not set'),
                },
              ) +
              '\n' +
              t(
                'Vision bridge timeout: {{timeout}}\nUse "/model --vision --timeout <seconds>" to change it.',
                {
                  timeout:
                    currentTimeoutMs === undefined
                      ? t('{{timeout}} (default)', {
                          timeout: formatVisionTimeout(
                            VISION_BRIDGE_TIMEOUT_MS,
                          ),
                        })
                      : formatVisionTimeout(currentTimeoutMs),
                },
              ),
          };
        }
        return {
          type: 'dialog',
          dialog: 'vision-model',
          ...persistScopeSpread(scopeOverride),
        };
      }
      if (!settings) {
        return {
          type: 'message',
          messageType: 'error',
          content: t('Settings service not available.'),
        };
      }

      const selector = (() => {
        try {
          return resolveModelId(modelName);
        } catch {
          return undefined;
        }
      })();
      if (!selector) {
        return {
          type: 'message',
          messageType: 'error',
          content: formatUnavailableVisionModelMessage(modelName, []),
        };
      }

      const availableModels = (
        selector.authType
          ? config.getAvailableModelsForAuthType(selector.authType)
          : config.getAllConfiguredModels()
      ).filter((m) => !m.fastOnly && !m.voiceOnly && !m.imageOnly);
      const matchingModels = availableModels.filter(
        (model) => model.id === selector.modelId,
      );
      if (matchingModels.length > 1) {
        return {
          type: 'message',
          messageType: 'error',
          content: formatAmbiguousVisionModelMessage(modelName, matchingModels),
        };
      }
      const matched = matchingModels[0];
      if (!matched) {
        return {
          type: 'message',
          messageType: 'error',
          content: selector.authType
            ? formatUnavailableModelMessage(
                'Vision model',
                selector.modelId,
                selector.authType,
                availableModels,
              )
            : formatUnavailableVisionModelMessage(modelName, availableModels),
        };
      }

      // Pinning the primary itself is a no-op at runtime (the bridge guard skips
      // it and falls back to auto-select), so reject it at set time instead of
      // persisting a dead pin and reporting success.
      // メインモデル自身をピン留めしても実行時には何も起きない（bridge のガードがそれをスキップして自動選択に戻る）。
      // そのため、効かないピンを保存して成功と報告するのではなく、設定する時点で拒否する。
      if (config.isCurrentPrimaryModel(matched)) {
        return {
          type: 'message',
          messageType: 'error',
          content: t(
            "'{{model}}' is the current primary model and cannot be used as the vision bridge. Choose a different image-capable model.",
            { model: modelName },
          ),
        };
      }

      const qualifiedModelName = `${
        selector.authType ?? matched.authType
      }:${selector.modelId}`;
      const visionModel = matched.baseUrl
        ? `${qualifiedModelName}\0${matched.baseUrl}`
        : qualifiedModelName;
      let timeoutLine: string | undefined;
      if (timeoutMs === undefined) {
        persistSetting(settings, 'visionModel', visionModel, scopeOverride);
      } else {
        timeoutLine = persistTimeout(settings, timeoutMs, visionModel);
      }
      // Sync runtime Config so the vision bridge picks it up without a restart.
      // 実行中の Config を同期し、vision bridge が再起動なしで新しい設定を使うようにする。
      config.setVisionModel(visionModel);
      // The pin is honored even if the model isn't image-capable (the user may
      // know better than our metadata), but warn — the bridge sends images to it.
      // モデルが画像対応でなくてもピン留めは尊重する（こちらのメタデータよりユーザーの方が詳しい場合がある）。
      // ただし bridge はそのモデルに画像を送るので警告は出す。
      const visionWarning = isImageCapable(matched)
        ? ''
        : `\n${formatNonVisionModelWarning(modelName)}`;
      return {
        type: 'message',
        messageType: 'info',
        content:
          t('Vision Model') +
          ': ' +
          modelName +
          (timeoutLine === undefined ? scopeSuffix : `\n${timeoutLine}`) +
          visionWarning,
      };
    }

    // 【補足】--compaction: チャット圧縮（コンテキストウィンドウが溢れそうなときの自動要約）に使うモデルの設定。
    // `clear` で上書き設定を消すと、メインモデルで圧縮するようになる。
    const isCompactionModelCommand =
      args === '--compaction' || args.startsWith('--compaction ');
    if (isCompactionModelCommand) {
      const modelName = args.replace('--compaction', '').trim();
      if (!modelName || modelName === 'clear') {
        if (modelName === 'clear') {
          if (!settings) {
            return {
              type: 'message',
              messageType: 'error',
              content: t('Settings service not available.'),
            };
          }
          persistSetting(settings, 'compactionModel', undefined, scopeOverride);
          config.setCompactionModel(undefined);
          return {
            type: 'message',
            messageType: 'info',
            content: t('Compaction model override cleared') + scopeSuffix,
          };
        }
        if (context.executionMode !== 'interactive') {
          // The picker persists `authType:id\0<baseUrl>`; report the selector.
          // A hand-edited settings.json can hold a non-string value — report
          // "not set" instead of throwing on `.trim`.
          //
          // 日本語
          // ピッカーは `authType:id\0<baseUrl>` の形で保存するので、セレクター部分を表示する。
          // 手で編集した settings.json には文字列以外の値が入っていることがあるため、
          // `.trim` で例外を投げずに「not set」と表示する。
          const rawCompactionModel =
            context.services.settings?.merged?.compactionModel;
          const compactionModel =
            (typeof rawCompactionModel === 'string'
              ? rawCompactionModel.trim().split('\0', 1)[0]
              : '') || t('not set (falls back to the main model)');
          return {
            type: 'message',
            messageType: 'info',
            content: t(
              'Current compaction model: {{compactionModel}}\nUse "/model --compaction <model-id>" to set compaction model, or "/model --compaction clear" to clear the override.',
              { compactionModel },
            ),
          };
        }
        return {
          type: 'dialog',
          dialog: 'compaction-model',
          ...persistScopeSpread(scopeOverride),
        };
      }
      if (!settings) {
        return {
          type: 'message',
          messageType: 'error',
          content: t('Settings service not available.'),
        };
      }

      const selector = (() => {
        try {
          return resolveModelId(modelName);
        } catch {
          return undefined;
        }
      })();
      if (!selector) {
        return {
          type: 'message',
          messageType: 'error',
          content: formatUnavailableCompactionModelMessage(modelName, []),
        };
      }

      const availableModels = (
        selector.authType
          ? config.getAvailableModelsForAuthType(selector.authType)
          : config.getAllConfiguredModels()
      ).filter(
        (m) => !m.fastOnly && !m.voiceOnly && !m.imageOnly && !m.visionOnly,
      );
      if (!availableModels.some((model) => model.id === selector.modelId)) {
        return {
          type: 'message',
          messageType: 'error',
          content: selector.authType
            ? formatUnavailableModelMessage(
                'Compaction model',
                selector.modelId,
                selector.authType,
                availableModels,
              )
            : formatUnavailableCompactionModelMessage(
                modelName,
                availableModels,
              ),
        };
      }

      const compactionModelToPersist = preservedAuxModelSetting(
        settings.merged?.compactionModel,
        modelName,
        selector,
      );
      persistSetting(
        settings,
        'compactionModel',
        compactionModelToPersist,
        scopeOverride,
      );
      // Sync runtime Config so the compression service picks it up immediately.
      // 実行中の Config を同期し、圧縮サービスがすぐに新しいモデルを使うようにする。
      config.setCompactionModel(compactionModelToPersist);
      return {
        type: 'message',
        messageType: 'info',
        content: t('Compaction Model') + ': ' + modelName + scopeSuffix,
      };
    }

    // 【補足】--image: 画像生成に使うモデルの設定。画像生成対応（supportsImageGeneration / 旧 imageOnly）の
    // モデルから一意に 1 件を選び、`authType:id[\0baseUrl]` 形式で保存する。
    // 保存前に resolveImageGenerationModel() で HTTPS の baseUrl と認証情報の環境変数が揃っているか検証する
    // （API キーを平文 HTTP で送らないためのセキュリティ上の要件と思われる【推測】）。
    const isImageModelCommand =
      args === '--image' || args.startsWith('--image ');
    if (isImageModelCommand) {
      const modelName = args.replace('--image', '').trim();
      if (!modelName) {
        if (context.executionMode !== 'interactive') {
          const imageModel =
            context.services.settings?.merged?.imageModel?.trim();
          return {
            type: 'message',
            messageType: 'info',
            content: t(
              'Current image model: {{imageModel}}\nUse "/model --image <model-id>" to set the image generation model.',
              {
                imageModel: imageModel
                  ? formatAuxModelSelectorForDisplay(imageModel)
                  : t('not set'),
              },
            ),
          };
        }
        return {
          type: 'dialog',
          dialog: 'image-model',
          ...persistScopeSpread(scopeOverride),
        };
      }
      if (!settings) {
        return {
          type: 'message',
          messageType: 'error',
          content: t('Settings service not available.'),
        };
      }

      const selector = (() => {
        try {
          return resolveModelId(modelName);
        } catch {
          return undefined;
        }
      })();
      if (!selector) {
        return {
          type: 'message',
          messageType: 'error',
          content: formatUnavailableImageModelMessage(modelName, []),
        };
      }

      const availableModels = (
        selector.authType
          ? config.getAvailableModelsForAuthType(selector.authType)
          : config.getAllConfiguredModels()
      ).filter(
        (model) =>
          isImageGenerationCapable(model) &&
          !model.fastOnly &&
          !model.voiceOnly,
      );
      const matchingModels = availableModels.filter(
        (model) => model.id === selector.modelId,
      );
      if (matchingModels.length > 1) {
        return {
          type: 'message',
          messageType: 'error',
          content: t(
            "Image model '{{modelName}}' matches multiple configured endpoints. Run /model --image without an argument and choose the exact endpoint.",
            { modelName },
          ),
        };
      }
      const matched = matchingModels[0];
      if (!matched) {
        return {
          type: 'message',
          messageType: 'error',
          content: selector.authType
            ? formatUnavailableModelMessage(
                'Image model',
                selector.modelId,
                selector.authType,
                availableModels,
              )
            : formatUnavailableImageModelMessage(modelName, availableModels),
        };
      }

      const qualifiedModelName = `${
        selector.authType ?? matched.authType
      }:${selector.modelId}`;
      const imageModel = matched.baseUrl
        ? `${qualifiedModelName}\0${matched.baseUrl}`
        : qualifiedModelName;
      if (!config.resolveImageGenerationModel(imageModel)) {
        return {
          type: 'message',
          messageType: 'error',
          content: t(
            "Image model '{{modelName}}' must declare a valid HTTPS baseUrl and credential environment variable.",
            { modelName },
          ),
        };
      }

      persistSetting(settings, 'imageModel', imageModel, scopeOverride);
      await config.setImageModel(imageModel);
      return {
        type: 'message',
        messageType: 'info',
        content: t('Image Model') + ': ' + modelName + scopeSuffix,
      };
    }

    // `/model <id>` switches the session model; `/model <id> <prompt>` runs the
    // prompt on <id> for this turn only (inline one-shot override) without
    // changing or persisting the session model.
    //
    // 日本語
    // `/model <id>` はセッションのモデルを切り替える。`/model <id> <prompt>` は、このターンだけ <id> でプロンプトを
    // 実行し（インラインの 1 回限りの上書き）、セッションのモデルは変更も保存もしない。
    // 【補足】最初の空白で「モデル名」と「インラインプロンプト」に分割する。
    const trimmedArgs = args.trim();
    const firstSpace = trimmedArgs.search(/\s/);
    const modelName =
      firstSpace === -1 ? trimmedArgs : trimmedArgs.slice(0, firstSpace);
    const inlinePrompt =
      firstSpace === -1 ? '' : trimmedArgs.slice(firstSpace + 1).trim();
    const parsed = parseAcpModelOption(modelName);
    const contentGeneratorConfig = config.getContentGeneratorConfig();
    // 【補足】現在の認証種別の決定順: 1) 実行中のコンテンツジェネレーター設定 2) 設定で Qwen サブスクリプションが
    // 選ばれていればそれ 3) 引数の `(authType)` 接尾辞。どれも無く引数も無い対話モードならダイアログを開く。
    const authType =
      contentGeneratorConfig?.authType ??
      (settings.merged.security?.auth?.selectedType ===
      AuthType.QWEN_SUBSCRIPTION
        ? AuthType.QWEN_SUBSCRIPTION
        : parsed.authType);
    if (!authType && !trimmedArgs && context.executionMode === 'interactive') {
      return {
        type: 'dialog',
        dialog: 'model',
        ...persistScopeSpread(scopeOverride),
      };
    }
    // 【補足】管理者ポリシーで認証種別が強制されている場合、それ以外の認証種別への切り替えを拒否する。
    const requestedAuthType = parsed.authType ?? authType;
    const policyError =
      modelName && modelAuthPolicyError(settings, requestedAuthType);
    if (policyError) {
      return { type: 'message', messageType: 'error', content: policyError };
    }
    // 【補足】Qwen サブスクリプションの場合、利用可能なモデル一覧はプロバイダーから取得する必要があるので、
    // 検証の前に最新化する（ESC で中断可能）。取得に失敗してキャッシュを使った場合は警告を出す。
    if (modelName && requestedAuthType === AuthType.QWEN_SUBSCRIPTION) {
      context.ui.addItem(
        { type: MessageType.INFO, text: t('Loading models from provider…') },
        Date.now(),
      );
      try {
        const result = await config.refreshSubscriptionModels(
          context.abortSignal,
        );
        if (result.cached)
          context.ui.addItem(
            { type: MessageType.WARNING, text: SUBSCRIPTION_MODELS_CACHED },
            Date.now(),
          );
      } catch (error) {
        return {
          type: 'message',
          messageType: 'error',
          content:
            error instanceof SubscriptionOAuthError
              ? subscriptionErrorMessage(error)
              : SUBSCRIPTION_MODELS_UNAVAILABLE,
        };
      }
    }
    if (
      !contentGeneratorConfig &&
      authType !== AuthType.QWEN_SUBSCRIPTION &&
      !parsed.authType
    ) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Content generator configuration not available.'),
      };
    }

    if (!authType) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Authentication type not available.'),
      };
    }

    if (modelName) {
      const targetAuthType = parsed.authType ?? authType;
      const availableModels = config
        .getAvailableModelsForAuthType(targetAuthType)
        .filter((m) => !m.fastOnly && !m.voiceOnly && !m.imageOnly);
      if (!availableModels.some((model) => model.id === parsed.modelId)) {
        return {
          type: 'message',
          messageType: 'error',
          content: formatUnavailableModelMessage(
            'Model',
            parsed.modelId,
            targetAuthType,
            availableModels,
          ),
        };
      }

      if (inlinePrompt) {
        // ACP hosts send the prompt on the session model via a separate
        // pipeline that doesn't thread a per-turn override, so the inline form
        // would silently run on the default model. Reject it there rather than
        // mislead; the two-step `/model <id>` flow still works in ACP.
        //
        // 日本語
        // ACP ホストは、ターンごとの上書きを受け渡さない別のパイプラインを通してセッションのモデルでプロンプトを送る。
        // そのためインライン形式は黙ってデフォルトのモデルで実行されてしまう。誤解を招くよりも、ここで拒否する。
        // 2 段階の `/model <id>` の流れは ACP でも引き続き使える。
        if (context.executionMode === 'acp') {
          return {
            type: 'message',
            messageType: 'error',
            content: t(
              "Inline one-shot override isn't supported in this mode — run '/model {{model}}' first, then send your prompt.",
              { model: modelName },
            ),
          };
        }
        // Scope flags are silently consumed by parseScopeFlags but the inline
        // prompt path doesn't persist the model. Reject the combination to avoid
        // surprising the user with a "(this project)" confirmation that never
        // took effect.
        //
        // 日本語
        // スコープフラグは parseScopeFlags で黙って取り除かれるが、インラインプロンプトの経路ではモデルを保存しない。
        // 実際には反映されない「(this project)」という確認表示でユーザーを驚かせないよう、この組み合わせは拒否する。
        if (scopeOverride) {
          const scopeFlag = hasProject
            ? '--project'
            : hasGlobal
              ? '--global'
              : '';
          return {
            type: 'message',
            messageType: 'error',
            content: t(
              "Cannot combine {{flag}} with an inline prompt. Run '/model {{flag}} {{model}}' first, then send your prompt.",
              { flag: scopeFlag },
            ),
          };
        }
        // The per-turn override reuses the active provider's endpoint and
        // credentials and only swaps the model id; it cannot rebuild
        // baseUrl/envKey for a different provider. So the target must resolve to
        // the SAME provider identity, not merely the same auth type — otherwise
        // a same-id model owned by a different (e.g. OpenAI-compatible) provider
        // would be sent to the active endpoint/account. Reject an explicit
        // different auth type outright (the `(authType)` suffix), then require
        // the provider identity (baseUrl + envKey) to match the active content
        // generator via the shared check that consumers also enforce. Mismatches
        // are pointed at the two-step `/model <id>` flow, which does switch
        // providers.
        //
        // 日本語
        // ターンごとの上書きは、使用中のプロバイダーのエンドポイントと認証情報を再利用し、モデル ID だけを差し替える。
        // 別プロバイダー向けに baseUrl や envKey を組み立て直すことはできない。そのため対象は、単に同じ認証種別ではなく
        // 「同じプロバイダー」に解決されなければならない。さもないと、別の（例: OpenAI 互換の）プロバイダーに属する
        // 同一 ID のモデルが、使用中のエンドポイント／アカウントに送られてしまう。
        // まず明示的に異なる認証種別（`(authType)` 接尾辞）を即座に拒否し、次に、利用側も適用している共通チェックで
        // プロバイダーの同一性（baseUrl + envKey）が使用中のコンテンツジェネレーターと一致することを要求する。
        // 一致しない場合は、プロバイダーも切り替える 2 段階の `/model <id>` の流れを案内する。
        const sameAuthType = targetAuthType === authType;
        if (
          !sameAuthType ||
          !isInlineModelOverrideAllowed(config, parsed.modelId)
        ) {
          return {
            type: 'message',
            messageType: 'error',
            content: t(
              "Inline one-shot override can't switch providers. '{{model}}' belongs to a different provider — run '/model {{model}}' first, then send your prompt.",
              { model: modelName },
            ),
          };
        }
        // 【補足】modelOverride 付きの submit_prompt を返すと、slashCommandProcessor.ts 側がこのターンだけ
        // 指定モデルで送信する。プロンプトは @file 展開されずにそのまま送られる（description に記載のとおり）。
        return {
          type: 'submit_prompt',
          content: inlinePrompt,
          modelOverride: parsed.modelId,
        };
      }

      if (!settings) {
        return {
          type: 'message',
          messageType: 'error',
          content: t('Settings service not available.'),
        };
      }
      const effectiveModelName = await switchMainModel(
        config,
        settings,
        authType,
        parsed,
        scopeOverride,
        context.executionPolicy?.persistModelSelection !== false,
      );
      // 【補足】ACP（デーモン経由のセッション）では、切り替えたモデルをセッション情報として記録し、
      // セッション再開時にも同じモデルが復元されるようにする【推測】。
      if (context.executionMode === 'acp') {
        await recordDaemonSessionModelFromConfig(config);
      }
      return {
        type: 'message',
        messageType: 'info',
        content: t('Model') + ': ' + effectiveModelName + scopeSuffix,
      };
    }

    // Non-interactive/ACP: set model if an arg was provided, otherwise show current model
    // 非対話／ACP: 引数があればモデルを設定し、無ければ現在のモデルを表示する。
    // 【補足】引数ありの場合は上の if (modelName) で処理済みなので、ここに来るのは引数なしの場合だけ。
    if (context.executionMode !== 'interactive') {
      // /model with no args — show current model
      // 引数なしの /model — 現在のモデルを表示する。
      const currentModel = config.getModel() ?? 'unknown';
      return {
        type: 'message',
        messageType: 'info',
        content: t(
          'Current model: {{model}}\nUse "/model <model-id>" to switch models, "/model --fast <model-id>" to set the fast model, "/model --project <model-id>" to persist to project settings, or "/model --global <model-id>" to persist to user settings.',
          { model: currentModel },
        ),
      };
    }

    return {
      type: 'dialog',
      dialog: 'model',
      ...persistScopeSpread(scopeOverride),
    };
  },
};
