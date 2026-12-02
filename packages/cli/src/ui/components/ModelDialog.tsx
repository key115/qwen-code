/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import { subscriptionErrorMessage } from '@qwen-code/qwen-code-core/qwen/subscription-errors.js';
import process from 'node:process';
import { useCallback, useContext, useMemo, useRef, useState } from 'react';
import { Box, Text } from 'ink';
import {
  AuthType,
  buildModelIdContext,
  ModelSlashCommandEvent,
  logModelSlashCommand,
  MAINLINE_CODER_MODEL,
  isImageCapable,
  isImageGenerationCapable,
  parseVisionModelSetting,
  resolveModelId,
  type AvailableModel as CoreAvailableModel,
  type Config,
  type ContentGeneratorConfig,
  type InputModalities,
} from '@qwen-code/qwen-code-core';
import { SettingScope } from '../../config/settings.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { theme } from '../semantic-colors.js';
import { DescriptiveRadioButtonSelect } from './shared/DescriptiveRadioButtonSelect.js';
import { ConfigContext } from '../contexts/ConfigContext.js';
import { UIStateContext, type UIState } from '../contexts/UIStateContext.js';
import { useSettings } from '../contexts/SettingsContext.js';
import { getPersistScopeForModelSelection } from '../../config/modelProvidersScope.js';
import { switchPrimaryModel } from '../models/primary-model-switch.js';
import { t } from '../../i18n/index.js';
import { publicProviderBaseUrl } from '../../utils/acpModelUtils.js';
import {
  filterModelEntriesForDisplay,
  sortModelEntriesForDisplay,
} from '../../utils/model-display-order.js';
import { useSubscriptionSignedIn } from '../hooks/use-subscription-command-visibility.js';
import {
  formatUnsupportedVoiceModelMessage,
  isSelectableVoiceModel,
} from '../voice/voice-model.js';
import type { HistoryItemWithoutId } from '../types.js';
import {
  allowsFastOnlyAdvisorModel,
  checkAdvisorModelAvailability,
  isAdvisorModelEligible,
} from '../../config/advisor-model.js';

// 【補足】このファイルの役割: `/model` 系コマンドで開くモデル選択ダイアログ ModelDialog。
// 通常モード（メインモデルの切り替え）に加え、補助モデル用の各モード（fast / advisor / voice /
// vision / compaction / image）を props のフラグで切り替えて同じ UI で扱う。
// 主な流れ:
// 1. Config.getAllConfiguredModels() から候補を集め、モードに応じて絞り込み・並べ替える。
// 2. 現在の設定値に対応する行を初期選択（preferredKey）にする。
// 3. 選択時、補助モデルなら settings に保存して Config にも反映し、メインモデルなら
//    switchPrimaryModel()（../models/primary-model-switch.ts）で切り替えてから設定を保存する。
// 呼び出し元: packages/cli/src/ui/components/DialogManager.tsx（uiState.isModelDialogOpen のとき）。
// OpenTUI 版の対応実装は packages/cli/src/ui/opentui/dialogs-model.tsx / dialog-data.ts にある。

// 【補足】入力モダリティ（テキスト以外に画像・PDF・音声・動画を受け付けるか）を表示用の文字列にする。
// 例: { image: true, pdf: true } → "text · image · pdf"。未指定や何も無い場合は "text-only"。
function formatModalities(modalities?: InputModalities): string {
  if (!modalities) return t('text-only');
  const parts: string[] = [];
  if (modalities.image) parts.push(t('image'));
  if (modalities.pdf) parts.push(t('pdf'));
  if (modalities.audio) parts.push(t('audio'));
  if (modalities.video) parts.push(t('video'));
  if (parts.length === 0) return t('text-only');
  return `${t('text')} · ${parts.join(' · ')}`;
}

/**
 * Build a unique selection key for a model entry in the model dialog.
 * When baseUrl is present, it's appended after a \0 separator to ensure
 * entries with the same model id but different baseUrls get distinct keys.
 *
 * 日本語
 * モデルダイアログ内のモデル項目ごとに一意な選択キーを作る。
 * baseUrl がある場合は \0（NUL 文字）区切りで後ろに付け、モデル ID が同じでも baseUrl が異なる
 * 項目が別々のキーになるようにする。
 * 【補足】形式: `authType::modelId` または `authType::modelId\0baseUrl`。
 * NUL 文字はモデル ID や URL に現れないため、区切り文字として安全に使える【推測】。
 */
function buildModelSelectionKey(
  authType: string,
  modelId: string,
  baseUrl?: string,
): string {
  const base = `${authType}::${modelId}`;
  return baseUrl ? `${base}\0${baseUrl}` : base;
}

/**
 * Parse a model selection key back into its components.
 *
 * 日本語
 * モデル選択キーを構成要素（authType / modelId / baseUrl）に分解する（buildModelSelectionKey の逆変換）。
 * 【補足】`::` を含まないキー（ランタイムモデルのスナップショット ID など）は authType を空文字にして
 * キー全体を modelId として返す。
 */
function parseModelSelectionKey(key: string): {
  authType: string;
  modelId: string;
  baseUrl?: string;
} {
  const sep = '::';
  const idx = key.indexOf(sep);
  if (idx < 0) return { authType: '', modelId: key };

  const authType = key.slice(0, idx);
  const rest = key.slice(idx + sep.length);
  const nullIdx = rest.indexOf('\0');
  if (nullIdx >= 0) {
    return {
      authType,
      modelId: rest.slice(0, nullIdx),
      baseUrl: rest.slice(nullIdx + 1),
    };
  }
  return { authType, modelId: rest };
}

/**
 * Encode a dialog selection key into the `authType:modelId[\0baseUrl]` form
 * persisted for the fast/vision auxiliary models. The baseUrl is kept when
 * the row carries one so same-id endpoints under a single authType stay
 * unambiguous — the registry keys entries by id+baseUrl and otherwise falls
 * back to a first-match scan that can bind another provider's key (#12760).
 * Handles the three selection-key shapes:
 * `authType::modelId[\0baseUrl]`, `$runtime|authType|modelId`, and a bare id.
 *
 * 日本語
 * ダイアログの選択キーを、fast / vision 補助モデル用に保存する `authType:modelId[\0baseUrl]` 形式に
 * 変換する。行が baseUrl を持つ場合は保持し、同じ authType 内で同じ ID のエンドポイントが
 * 曖昧にならないようにする — レジストリは id+baseUrl をキーに項目を管理しており、そうでないと
 * 最初に一致したものを採用する走査にフォールバックして、別プロバイダーの API キーを結び付けて
 * しまう可能性がある（#12760）。
 * 次の 3 種類の選択キーの形を扱う:
 * `authType::modelId[\0baseUrl]`、`$runtime|authType|modelId`、素の ID。
 * 【補足】区切りが `::`（ダイアログ内部のキー）から `:`（保存用のセレクター）に変わる点に注意。
 * OpenTUI 版 packages/cli/src/ui/opentui/dialogs-model.tsx にも同じ実装があり、
 * packages/cli/src/ui/opentui/dialog-data.ts からも使われる。
 */
export function encodeAuxModelSelector(selected: string): string {
  if (selected.includes('::')) {
    const parsed = parseModelSelectionKey(selected);
    const selector = `${parsed.authType}:${parsed.modelId}`;
    // The suffix is persisted registry-exact: it is the routing key every
    // consumer compares with `===`. Egress surfaces scrub it on the way out
    // through `aux-model-selector.ts`.
    // 接尾辞（\0baseUrl）はレジストリと完全一致する形で保存する: これはすべての利用側が `===` で
    // 比較するルーティングキーだからである。外部へ出す箇所では `aux-model-selector.ts` を通して除去される。
    return parsed.baseUrl ? `${selector}\0${parsed.baseUrl}` : selector;
  }
  if (selected.startsWith('$runtime|')) {
    const parts = selected.split('|');
    return parts[1] && parts[2] ? `${parts[1]}:${parts[2]}` : selected;
  }
  return selected;
}

// 【補足】is*ModelMode はどの補助モデルを選ぶダイアログとして開くかのフラグ（すべて偽ならメインモデル）。
// persistScope は保存先スコープ（workspace = プロジェクト、user = グローバル）の明示指定。
// availableTerminalHeight はダイアログが使える端末の高さで、表示する行数の上限計算に使う。
interface ModelDialogProps {
  onClose: () => void;
  isFastModelMode?: boolean;
  isAdvisorModelMode?: boolean;
  isVoiceModelMode?: boolean;
  isVisionModelMode?: boolean;
  isCompactionModelMode?: boolean;
  isImageModelMode?: boolean;
  /** Override which settings scope to persist the selection to. （選択結果を保存する設定スコープを明示的に指定する） */
  persistScope?: 'workspace' | 'user';
  availableTerminalHeight?: number;
}

// 【補足】一覧に同時に表示するモデル数の上限。
const MAX_MODEL_ITEMS_TO_SHOW = 10;
// Non-list dialog chrome to reserve when capping visible model rows: outer
// round border (2) + outer padding (2) + title (1) + gap before the list (1)
// + highlighted-entry detail panel (divider + up to 4 detail rows, ~6) +
// footer gap and hint text (2). The list intentionally omits the ▲/▼ scroll
// indicators other list dialogs enable: they are two always-rendered chrome
// rows, and in a height-capped dialog those rows are better spent on two
// more entries — the entry numbering already shows where the visible window
// sits in the list. Adjust this whenever the surrounding layout changes, and
// re-verify with an E2E height sweep rather than guessing.
//
// 日本語
// 表示するモデル行数に上限をかけるときに確保しておく、一覧以外のダイアログ装飾の行数:
// 外側の丸枠（2）+ 外側のパディング（2）+ タイトル（1）+ 一覧の前の空き（1）
// + 強調中の項目の詳細パネル（区切り線 + 最大 4 行の詳細、約 6）+ フッターの空きとヒント文（2）。
// この一覧は、他の一覧ダイアログが有効にしている ▲/▼ スクロール表示を意図的に省いている: それらは
// 常に描画される 2 行の装飾であり、高さ制限のあるダイアログではその 2 行をモデル 2 件分に使う方がよい
// — 項目の番号付けで、表示中のウィンドウが一覧のどこにあるかは既に分かる。周囲のレイアウトを
// 変えたときは必ずこの値を調整し、推測ではなく E2E での高さの総当たり検証で確かめ直すこと。
// 【補足】MODEL_OPTION_ROW_HEIGHT* は 1 項目の行数（説明文の有無で 1 行 / 2 行）。
// ADVISOR_OFF_OPTION は advisor モードで「オフ」を表す特別な選択値。
const MODEL_DIALOG_FIXED_ROWS = 14;
const MODEL_OPTION_ROW_HEIGHT = 1;
const MODEL_OPTION_ROW_HEIGHT_WITH_DESCRIPTION = 2;
const ADVISOR_OFF_OPTION = '$advisor-off';

// 【補足】API キーを表示用にマスクする。未設定なら「(not set)」、6 文字以下なら「***」、
// それより長ければ先頭 3 文字と末尾 4 文字だけを見せる（例: "sk-…abcd"）。
function maskApiKey(apiKey: string | undefined): string {
  if (!apiKey) return `(${t('not set')})`;
  const trimmed = apiKey.trim();
  if (trimmed.length === 0) return `(${t('not set')})`;
  if (trimmed.length <= 6) return '***';
  const head = trimmed.slice(0, 3);
  const tail = trimmed.slice(-4);
  return `${head}…${tail}`;
}

// 【補足】保存先の設定スコープを決める。明示指定があればそれに従い、無ければ
// getPersistScopeForModelSelection()（../../config/modelProvidersScope.js）の判定に任せる。
function resolvePersistScope(
  settings: ReturnType<typeof useSettings>,
  persistScope: 'workspace' | 'user' | undefined,
): SettingScope {
  // Workspace settings are ignored when untrusted, so fall back to user scope.
  // 信頼されていないフォルダではワークスペース設定が無視されるため、ユーザースコープにフォールバックする。
  if (persistScope === 'workspace' && !settings.isTrusted) {
    return SettingScope.User;
  }
  if (persistScope === 'workspace') return SettingScope.Workspace;
  if (persistScope === 'user') return SettingScope.User;
  return getPersistScopeForModelSelection(settings);
}

/**
 * Workspace settings are shareable (`<project>/.qwen/settings.json` gets
 * committed), so only a provably public endpoint may be persisted there;
 * otherwise drop just the `\0baseUrl` disambiguator, matching the policy in
 * serve/routes/workspace-models.ts. `publicProviderBaseUrl` is the fail-closed
 * of the two URL predicates — it also rejects query/hash secrets — and a kept
 * URL stays byte-identical, which `Config.pinnedAuxEndpoint` requires. User
 * scope is never rewritten. Parity: ui/opentui/dialog-data.ts.
 *
 * 日本語
 * ワークスペース設定は共有され得る（`<project>/.qwen/settings.json` はコミットされる）ため、そこに
 * 保存してよいのは公開エンドポイントであると証明できるものだけ。そうでなければ `\0baseUrl` の
 * 識別子部分だけを落とす。これは serve/routes/workspace-models.ts のポリシーと一致させている。
 * `publicProviderBaseUrl` は 2 つある URL 判定関数のうち安全側に倒す（fail-closed）方で、
 * クエリやハッシュに含まれる秘密情報も拒否する。また保持された URL はバイト単位で同一のままであり、
 * これは `Config.pinnedAuxEndpoint` が必要とする条件。ユーザースコープは決して書き換えない。
 * 対応する実装: ui/opentui/dialog-data.ts。
 * 【補足】社内向けの URL などをプロジェクト設定に書き込み、リポジトリ経由で漏らすのを防ぐための処理。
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

/** Disclose that the disambiguator stayed out of the shared settings file. （識別用のエンドポイントが共有設定ファイルに保存されなかったことを利用者に知らせる注記を返す） */
function endpointNotSavedNote(selector: string, persisted: string): string {
  return selector === persisted
    ? ''
    : t(' (endpoint not saved: project settings are shared)');
}

// 【補足】メインモデルの選択（model.name / model.baseUrl）を設定に保存する。
function persistModelSelection(
  settings: ReturnType<typeof useSettings>,
  modelId: string,
  baseUrl?: string,
  persistScope?: 'workspace' | 'user',
): void {
  const scope = resolvePersistScope(settings, persistScope);
  settings.setValue(scope, 'model.name', modelId);
  // Persist the paired baseUrl so the correct provider is restored on next
  // launch when multiple providers share the same model id. When the selection
  // has no baseUrl, write an empty-string tombstone (not undefined): undefined
  // is dropped from JSON, so it would not override a stale model.baseUrl left
  // in a lower-priority scope, whereas '' is a present value that does.
  //
  // 日本語
  // 同じモデル ID を複数のプロバイダーが持つ場合でも次回起動時に正しいプロバイダーが復元されるよう、
  // 対になる baseUrl も保存する。選択に baseUrl が無いときは undefined ではなく空文字の「墓石」
  // （tombstone: 削除済みを示す値）を書き込む: undefined は JSON から落ちるため、優先度の低い
  // スコープに残った古い model.baseUrl を上書きできないが、'' は存在する値なので上書きできる。
  settings.setValue(scope, 'model.baseUrl', baseUrl ?? '');
}

// 【補足】選択したモデルの認証方式（security.auth.selectedType）を設定に保存する。
function persistAuthTypeSelection(
  settings: ReturnType<typeof useSettings>,
  authType: AuthType,
  persistScope?: 'workspace' | 'user',
): void {
  const scope = resolvePersistScope(settings, persistScope);
  settings.setValue(scope, 'security.auth.selectedType', authType);
}

// 【補足】モデルが API キーを読む環境変数（envKey）がプロセスの環境変数に未設定で、settings の
// env セクションに値があれば process.env にコピーする。モデル切り替え時にキーが見つからない
// 事態を防ぐための補充（hydrate）処理。既に環境変数が設定されていれば上書きしない。
function hydrateApiKeyEnvFromSettings(
  settings: ReturnType<typeof useSettings>,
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

// 【補足】メインモデル切り替え成功後の後処理に渡す引数をまとめた型（引数が多いため名前付きの
// オブジェクトで受け取る。Java のパラメーターオブジェクトに相当）。after は切り替え後の生成設定。
interface HandleModelSwitchSuccessParams {
  config: Config;
  settings: ReturnType<typeof useSettings>;
  uiState: UIState | null;
  after: ContentGeneratorConfig | undefined;
  effectiveAuthType: AuthType | undefined;
  effectiveModelId: string;
  effectiveBaseUrl: string | undefined;
  isRuntime: boolean;
  persistScope?: 'workspace' | 'user';
}

// 【補足】メインモデル切り替え成功後の処理: 選択を設定に保存し、結果（認証方式・モデル・Base URL・
// マスク済み API キー）を履歴に info メッセージとして追加し、チャット記録にも /model の結果として残す。
// Qwen サブスクリプションの場合は接続先などを見せず、モデル名だけを表示する。
function handleModelSwitchSuccess({
  config,
  settings,
  uiState,
  after,
  effectiveAuthType,
  effectiveModelId,
  effectiveBaseUrl,
  isRuntime,
  persistScope,
}: HandleModelSwitchSuccessParams): void {
  persistModelSelection(
    settings,
    effectiveModelId,
    effectiveBaseUrl,
    persistScope,
  );
  if (effectiveAuthType) {
    persistAuthTypeSelection(settings, effectiveAuthType, persistScope);
  }

  const baseUrl = after?.baseUrl ?? t('(default)');
  const maskedKey = maskApiKey(after?.apiKey);
  const scopeSuffix =
    persistScope === 'workspace'
      ? t(' (this project)')
      : persistScope === 'user'
        ? t(' (global)')
        : '';
  const feedbackItem = {
    type: 'info' as const,
    text:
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
  uiState?.historyManager.addItem(feedbackItem, Date.now());
  config.getChatRecordingService?.()?.recordSlashCommand({
    phase: 'result',
    rawCommand: '/model',
    outputHistoryItems: [feedbackItem],
  });
}

// 【補足】コンテキストウィンドウ長を「131,072 tokens」のような表示にする（不明なら「(unknown)」）。
function formatContextWindow(size?: number): string {
  if (!size) return `(${t('unknown')})`;
  return `${size.toLocaleString('en-US')} tokens`;
}

// 【補足】詳細パネルの 1 行（「ラベル: 値」）を描画する小さなコンポーネント。
function DetailRow({
  label,
  value,
}: {
  label: string;
  value: React.ReactNode;
}): React.JSX.Element {
  return (
    <Box>
      <Box minWidth={16} flexShrink={0}>
        <Text color={theme.text.secondary}>{label}:</Text>
      </Box>
      <Box flexGrow={1} flexDirection="row" flexWrap="wrap">
        <Text>{value}</Text>
      </Box>
    </Box>
  );
}

export function ModelDialog({
  onClose,
  isFastModelMode,
  isAdvisorModelMode,
  isVoiceModelMode,
  isVisionModelMode,
  isCompactionModelMode,
  isImageModelMode,
  persistScope,
  availableTerminalHeight,
}: ModelDialogProps): React.JSX.Element {
  const config = useContext(ConfigContext);
  const uiState = useContext(UIStateContext);
  const settings = useSettings();
  const subscriptionSignedIn = useSubscriptionSignedIn();

  // Local error state for displaying errors within the dialog
  // ダイアログ内でエラーを表示するためのローカル状態
  // 【補足】highlightedValue はカーソルで強調中の項目の値（詳細パネルの表示対象）。
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [highlightedValue, setHighlightedValue] = useState<string | null>(null);

  const authType = config?.getAuthType();

  // 【補足】一覧に出すモデル候補を作る（モードやサインイン状態が変わったときだけ再計算）。
  // advisor モードでは、現在の advisor 設定から fast 専用モデルを許可するかどうかも判定する。
  const availableModelEntries = useMemo(() => {
    const allModels = config ? config.getAllConfiguredModels() : [];
    const advisorModel = config?.getAdvisorModel?.();
    const advisorContext = config ? buildModelIdContext(config) : {};
    let advisorSelector: ReturnType<typeof resolveModelId> | undefined;
    if (isAdvisorModelMode && advisorModel) {
      try {
        advisorSelector = resolveModelId(
          advisorModel.split('\0')[0],
          advisorContext,
        );
      } catch {
        advisorSelector = undefined;
      }
    }
    const allowAdvisorFastOnly = allowsFastOnlyAdvisorModel(
      advisorModel,
      advisorSelector,
      advisorContext,
    );

    // Separate runtime models from registry models
    // ランタイムモデルとレジストリモデルを分ける
    // 【補足】ランタイムモデル = 実行中に動的に登録されたモデル（スナップショット ID で識別）、
    // レジストリモデル = 設定（modelProviders 等）に定義されたモデル。
    // レジストリモデルの絞り込み条件:
    // - Qwen OAuth のモデルは、現在の認証方式が Qwen OAuth のときだけ出す。
    // - image モードでは画像生成可能で解決できるモデルだけ、それ以外では画像生成専用（imageOnly）を除く。
    // - fastOnly / voiceOnly / visionOnly のモデルは、それぞれ対応するモードでのみ出す。
    // - advisor モードでは advisor として利用可能・適格なモデルだけを出す。
    const runtimeModels = isImageModelMode
      ? []
      : allModels.filter(
          (m) =>
            m.isRuntimeModel &&
            (!isAdvisorModelMode ||
              isAdvisorModelEligible(m, allowAdvisorFastOnly)),
        );
    const registryModels = allModels.filter((m) => {
      const imageModelSelector = encodeAuxModelSelector(
        buildModelSelectionKey(m.authType, m.id, m.baseUrl),
      );
      const advisorModelSelector = `${m.authType}:${m.id}\0${m.registryBaseUrl ?? ''}`;
      const isAvailableAdvisorModel =
        !isAdvisorModelMode ||
        (config !== undefined &&
          checkAdvisorModelAvailability(config, advisorModelSelector)
            .available);
      const isSelectableImageModel = isImageModelMode
        ? isImageGenerationCapable(m) &&
          config?.resolveImageGenerationModel(imageModelSelector) !== undefined
        : m.imageOnly !== true;
      return (
        !m.isRuntimeModel &&
        (m.authType !== AuthType.QWEN_OAUTH ||
          authType === AuthType.QWEN_OAUTH) &&
        isSelectableImageModel &&
        (isFastModelMode ||
          (isAdvisorModelMode && isAvailableAdvisorModel) ||
          !m.fastOnly) &&
        (isVoiceModelMode || !m.voiceOnly) &&
        (isVisionModelMode || isImageModelMode || !m.visionOnly) &&
        (!isAdvisorModelMode ||
          (isAvailableAdvisorModel &&
            isAdvisorModelEligible(m, allowAdvisorFastOnly)))
      );
    });

    // Group registry models by authType
    // レジストリモデルを authType（認証方式）ごとにまとめる
    const modelsByAuthTypeMap = new Map<AuthType, CoreAvailableModel[]>();
    for (const model of registryModels) {
      const authType = model.authType;
      if (!modelsByAuthTypeMap.has(authType)) {
        modelsByAuthTypeMap.set(authType, []);
      }
      modelsByAuthTypeMap.get(authType)!.push(model);
    }

    // Fixed order: qwen-oauth first, then others in a stable order
    // 固定の順序: qwen-oauth を先頭に、その他は安定した順序で並べる
    const authTypeOrder: AuthType[] = [
      AuthType.QWEN_OAUTH,
      AuthType.QWEN_SUBSCRIPTION,
      AuthType.USE_OPENAI,
      AuthType.USE_OPENAI_RESPONSES,
      AuthType.USE_ANTHROPIC,
      AuthType.USE_GEMINI,
      AuthType.USE_VERTEX_AI,
    ];

    // Filter to only include authTypes that have registry models and maintain order
    // レジストリモデルを持つ authType だけに絞り、順序は維持する
    const availableAuthTypes = new Set(modelsByAuthTypeMap.keys());
    const orderedAuthTypes = authTypeOrder.filter((t) =>
      availableAuthTypes.has(t),
    );

    // Build ordered list: runtime models first, then registry models grouped by authType
    // 並べた一覧を組み立てる: ランタイムモデルを先頭に、その後に authType ごとのレジストリモデル
    const result: Array<{
      authType: AuthType;
      model: CoreAvailableModel;
      isRuntime?: boolean;
      snapshotId?: string;
    }> = [];

    // Add all runtime models first
    // まずランタイムモデルをすべて追加する
    for (const runtimeModel of runtimeModels) {
      result.push({
        authType: runtimeModel.authType,
        model: runtimeModel,
        isRuntime: true,
        snapshotId: runtimeModel.runtimeSnapshotId,
      });
    }

    // Add registry models grouped by authType
    // authType ごとにまとめたレジストリモデルを追加する
    for (const t of orderedAuthTypes) {
      for (const model of modelsByAuthTypeMap.get(t) ?? []) {
        result.push({ authType: t, model, isRuntime: false });
      }
    }

    // 【補足】未サインインならサブスクリプションのモデルを除外し、メインモデル選択時のみ
    // 表示順の並べ替え（サブスクリプション優先など）を行う（../../utils/model-display-order.ts）。
    const visibleEntries = filterModelEntriesForDisplay(
      result,
      subscriptionSignedIn,
    );
    return isFastModelMode ||
      isAdvisorModelMode ||
      isVoiceModelMode ||
      isVisionModelMode ||
      isCompactionModelMode ||
      isImageModelMode
      ? visibleEntries
      : sortModelEntriesForDisplay(visibleEntries);
  }, [
    authType,
    subscriptionSignedIn,
    config,
    isFastModelMode,
    isAdvisorModelMode,
    isImageModelMode,
    isVoiceModelMode,
    isVisionModelMode,
    isCompactionModelMode,
  ]);

  // 【補足】候補を DescriptiveRadioButtonSelect 用の項目（value / title / description / key）に変換する。
  // value はランタイムモデルならスナップショット ID、それ以外は buildModelSelectionKey() のキー
  // （advisor モードでは baseUrl の代わりに registryBaseUrl を使う）。
  // title は「[authType] ラベル (ID)」に、ランタイム・提供終了（Discontinued）の印を付けた JSX。
  // advisor モードでは先頭に「Off（Advisor を無効化）」の項目を追加する。
  const MODEL_OPTIONS = useMemo(() => {
    const options = availableModelEntries.map(
      ({ authType: t2, model, isRuntime, snapshotId }) => {
        const value =
          isRuntime && snapshotId
            ? snapshotId
            : buildModelSelectionKey(
                t2,
                model.id,
                isAdvisorModelMode ? model.registryBaseUrl : model.baseUrl,
              );

        const isQwenOAuth = t2 === AuthType.QWEN_OAUTH;

        const title = (
          <Text>
            <Text
              bold
              color={
                isQwenOAuth
                  ? theme.status.warning
                  : isRuntime
                    ? theme.status.warning
                    : theme.text.accent
              }
            >
              [{t2}]
            </Text>
            <Text>{` ${model.label}`}</Text>
            {model.id !== model.label && (
              <Text color={theme.text.secondary} italic>
                {' '}
                ({model.id})
              </Text>
            )}
            {isRuntime && <Text color={theme.status.warning}> (Runtime)</Text>}
            {isQwenOAuth && !isRuntime && (
              <Text color={theme.status.warning}> ({t('Discontinued')})</Text>
            )}
          </Text>
        );

        // Include runtime / discontinued indicator in description
        // 説明文にもランタイム / 提供終了の表示を含める
        let description = model.description || '';
        if (isRuntime) {
          description = description
            ? `${description} (Runtime)`
            : 'Runtime model';
        }
        if (isQwenOAuth && !isRuntime) {
          description = t('Discontinued — switch to Coding Plan or API Key');
        }

        return {
          value,
          title,
          description,
          key: value,
        };
      },
    );
    return isAdvisorModelMode
      ? [
          {
            value: ADVISOR_OFF_OPTION,
            title: <Text bold>{t('Off')}</Text>,
            description: t('Disable Advisor'),
            key: ADVISOR_OFF_OPTION,
          },
          ...options,
        ]
      : options;
  }, [availableModelEntries, isAdvisorModelMode]);
  const modelOptionRowHeight = MODEL_OPTIONS.some(
    ({ description }) =>
      typeof description !== 'string' || description.trim().length > 0,
  )
    ? MODEL_OPTION_ROW_HEIGHT_WITH_DESCRIPTION
    : MODEL_OPTION_ROW_HEIGHT;
  // The error box adds its own marginTop plus one row per line (errorPrefix +
  // blank line from the "\n\n" join + the underlying error's own lines), plus
  // a buffer since the error Text wraps and long lines can span extra rows on
  // narrow terminals.
  //
  // 日本語
  // エラー表示ボックスは、自身の marginTop と、1 行ごとに 1 行（errorPrefix + "\n\n" 結合による空行 +
  // 元のエラー自体の行）を追加で使う。さらにエラーの Text は折り返すため、狭い端末では長い行が
  // 複数行にまたがることがあり、その分の余裕も見込む。
  // 【補足】maxModelItemsToShow は「(使える高さ − 固定装飾 − エラー行) ÷ 1 項目の行数」を
  // 1〜MAX_MODEL_ITEMS_TO_SHOW の範囲に収めたもの。高さ不明なら上限値をそのまま使う。
  const errorMessageRows = errorMessage
    ? 2 + errorMessage.split('\n').length
    : 0;
  const maxModelItemsToShow =
    availableTerminalHeight === undefined
      ? MAX_MODEL_ITEMS_TO_SHOW
      : Math.max(
          1,
          Math.min(
            MAX_MODEL_ITEMS_TO_SHOW,
            Math.floor(
              (availableTerminalHeight -
                MODEL_DIALOG_FIXED_ROWS -
                errorMessageRows) /
                modelOptionRowHeight,
            ),
          ),
        );

  // In fast model mode, default to the currently configured fast model
  // fast モデルモードでは、現在設定されている fast モデルを初期選択にする
  // 【補足】以下、各補助モデルの設定値を読み、resolveModelId() で { authType?, modelId } に解析する。
  // 解析に失敗した（不正な設定値）場合は undefined として扱い、初期選択の決定に使わない。
  const fastModelSetting = settings?.merged?.fastModel as string | undefined;
  const advisorModelSetting =
    typeof config?.getAdvisorModel === 'function'
      ? config.getAdvisorModel()
      : undefined;
  const voiceModelSetting = settings?.merged?.voiceModel as string | undefined;
  const visionModelSetting = settings?.merged?.visionModel as
    | string
    | undefined;
  const imageModelSetting = settings?.merged?.imageModel as string | undefined;
  const parsedVisionModelValue = parseVisionModelSetting(visionModelSetting);
  const parsedImageModelValue = parseVisionModelSetting(imageModelSetting);
  const parsedFastModelSetting = useMemo(() => {
    if (!isFastModelMode) return undefined;
    try {
      return resolveModelId(fastModelSetting);
    } catch {
      return undefined;
    }
  }, [fastModelSetting, isFastModelMode]);
  const parsedAdvisorModelSetting = useMemo(() => {
    if (!isAdvisorModelMode || !config || !advisorModelSetting)
      return undefined;
    try {
      return resolveModelId(
        advisorModelSetting.split('\0')[0],
        buildModelIdContext(config),
      );
    } catch {
      return undefined;
    }
  }, [advisorModelSetting, config, isAdvisorModelMode]);
  const parsedVisionModelSetting = useMemo(() => {
    if (!isVisionModelMode) return undefined;
    try {
      return resolveModelId(parsedVisionModelValue?.selector);
    } catch {
      return undefined;
    }
  }, [parsedVisionModelValue?.selector, isVisionModelMode]);
  const parsedImageModelSetting = useMemo(() => {
    if (!isImageModelMode) return undefined;
    try {
      return resolveModelId(parsedImageModelValue?.selector);
    } catch {
      return undefined;
    }
  }, [parsedImageModelValue?.selector, isImageModelMode]);
  // 【補足】初期選択に使うモデル ID。モードに対応する設定があればそれ、無ければ現在のメインモデル、
  // それも無ければ既定のモデル（MAINLINE_CODER_MODEL）。
  const preferredModelId =
    isFastModelMode && parsedFastModelSetting
      ? parsedFastModelSetting.modelId
      : isAdvisorModelMode && parsedAdvisorModelSetting
        ? parsedAdvisorModelSetting.modelId
        : isVisionModelMode && parsedVisionModelSetting
          ? parsedVisionModelSetting.modelId
          : isImageModelMode && parsedImageModelSetting
            ? parsedImageModelSetting.modelId
            : config?.getModel() || MAINLINE_CODER_MODEL;
  const isAuxiliaryModelMode =
    isFastModelMode ||
    isAdvisorModelMode ||
    isVoiceModelMode ||
    isVisionModelMode ||
    isCompactionModelMode ||
    isImageModelMode;
  // Check if current model is a runtime model
  // Runtime snapshot ID is already in $runtime|${authType}|${modelId} format
  //
  // 日本語
  // 現在のモデルがランタイムモデルかどうかを確認する。
  // ランタイムのスナップショット ID は既に $runtime|${authType}|${modelId} の形式になっている。
  const activeRuntimeSnapshot = isAuxiliaryModelMode
    ? undefined
    : config?.getActiveRuntimeModelSnapshot?.();
  const currentBaseUrl = config
    ?.getModelsConfig()
    .getGenerationConfig()?.baseUrl;
  // When `/model --fast <bare-id>` validated the model across all providers,
  // the setting persists as a bare model ID (no authType prefix) so that
  // runtime cross-auth lookups still work. Highlight the row that owns it
  // regardless of which provider that turns out to be — otherwise the
  // dialog would default to the current auth's first row and Enter would
  // silently overwrite the user's fast-model setting.
  // The picker can persist `authType:id\0<baseUrl>` (#12760); honour that
  // endpoint when re-highlighting, otherwise reopening the dialog and pressing
  // Enter re-pins the first same-id provider. Read it off the raw setting —
  // `resolveModelId` strips the suffix by design. When no row carries the
  // pinned endpoint (a project declaring its own `modelProviders` replaces the
  // user's), keep the same-id highlight documented above rather than falling
  // through to the current auth's first row, which Enter would overwrite.
  //
  // 日本語
  // `/model --fast <素の ID>` が全プロバイダーにわたってモデルを検証した場合、ランタイムでの
  // 認証方式をまたいだ検索が機能し続けるよう、設定は素のモデル ID（authType 接頭辞なし）として
  // 保存される。それがどのプロバイダーであれ、その ID を持つ行を強調表示する — そうしないと
  // ダイアログは現在の認証方式の最初の行を既定にしてしまい、Enter でユーザーの fast モデル設定を
  // 黙って上書きしてしまう。
  // ピッカーは `authType:id\0<baseUrl>` を保存し得る（#12760）。再強調表示の際はそのエンドポイントを
  // 尊重する。そうしないとダイアログを開き直して Enter を押したときに、同じ ID の最初のプロバイダーに
  // 固定し直してしまう。エンドポイントは生の設定値から読む — `resolveModelId` は設計上この接尾辞を
  // 取り除くため。固定されたエンドポイントを持つ行が無い場合（プロジェクトが独自の
  // `modelProviders` を宣言してユーザーのものを置き換えた場合）は、現在の認証方式の最初の行
  // （Enter で上書きされてしまう）に落とさず、上で述べた同一 ID の行の強調表示を維持する。
  // 【補足】戻り値は一致した候補（無ければ undefined）。エンドポイント一致を優先し、次に ID 一致。
  const findPreferredAuxEntry = (
    setting: { authType?: AuthType; modelId: string } | undefined,
    persisted: string | undefined,
  ) => {
    if (!setting) return undefined;
    const ownsId = ({
      authType: entryAuthType,
      model,
    }: (typeof availableModelEntries)[number]) =>
      (!setting.authType || entryAuthType === setting.authType) &&
      model.id === setting.modelId;
    // Trim before slicing: Config.pinnedAuxEndpoint and the sibling parse
    // paths trim first, so a whitespace-padded setting must highlight the
    // same row the runtime routes to.
    // 分割の前に trim する: Config.pinnedAuxEndpoint や同系統の他の解析処理は先に trim するので、
    // 前後に空白がある設定値でも、ランタイムが実際にルーティングする行と同じ行を強調表示する必要がある。
    const endpoint = persisted?.trim().split('\0')[1];
    return (
      (endpoint
        ? availableModelEntries.find(
            (entry) => ownsId(entry) && entry.model.baseUrl === endpoint,
          )
        : undefined) ?? availableModelEntries.find(ownsId)
    );
  };
  const preferredFastModelEntry = isFastModelMode
    ? findPreferredAuxEntry(parsedFastModelSetting, fastModelSetting)
    : undefined;
  // 【補足】advisor 設定の `\0` 以降は registryBaseUrl。`\0` が無ければ undefined（エンドポイント不問）、
  // `\0` の後が空なら null（registryBaseUrl を持たないモデル）として照合する。
  const advisorEndpointIndex = advisorModelSetting?.indexOf('\0') ?? -1;
  const advisorRegistryBaseUrl =
    advisorEndpointIndex < 0
      ? undefined
      : advisorModelSetting!.slice(advisorEndpointIndex + 1) || null;
  const preferredAdvisorModelEntry =
    isAdvisorModelMode && parsedAdvisorModelSetting
      ? availableModelEntries.find(
          ({ authType: t2, model, isRuntime }) =>
            (!parsedAdvisorModelSetting.authType ||
              t2 === parsedAdvisorModelSetting.authType) &&
            model.id === parsedAdvisorModelSetting.modelId &&
            (advisorRegistryBaseUrl === undefined ||
              (!isRuntime &&
                (model.registryBaseUrl ?? null) === advisorRegistryBaseUrl)),
        )
      : undefined;
  const preferredVoiceModelEntry =
    isVoiceModelMode && voiceModelSetting
      ? availableModelEntries.find(
          ({ model }) => model.id === voiceModelSetting,
        )
      : undefined;
  // Like fast mode, the vision/image settings may persist as a bare id
  // (cross-provider) or an `authType:modelId\0baseUrl` selector — highlight
  // whichever row owns it, keeping the same-id fallback when the pinned
  // endpoint matches no configured row (otherwise Enter silently re-pins an
  // unrelated row).
  //
  // 日本語
  // fast モードと同様に、vision / image の設定は素の ID（プロバイダー横断）または
  // `authType:modelId\0baseUrl` 形式のセレクターとして保存され得る — どちらであれそれを持つ行を
  // 強調表示し、固定されたエンドポイントがどの設定済みの行とも一致しない場合は同一 ID への
  // フォールバックを維持する（そうしないと Enter で無関係な行に黙って固定し直してしまう）。
  const preferredVisionModelEntry = isVisionModelMode
    ? findPreferredAuxEntry(parsedVisionModelSetting, visionModelSetting)
    : undefined;
  const preferredImageModelEntry = isImageModelMode
    ? findPreferredAuxEntry(parsedImageModelSetting, imageModelSetting)
    : undefined;
  const parsedCompactionSetting = useMemo(() => {
    if (!isCompactionModelMode) return undefined;
    const raw = settings?.merged?.compactionModel?.trim();
    if (!raw) return undefined;
    try {
      return resolveModelId(raw);
    } catch {
      return undefined;
    }
  }, [settings?.merged?.compactionModel, isCompactionModelMode]);
  const preferredCompactionModelEntry = isCompactionModelMode
    ? findPreferredAuxEntry(
        parsedCompactionSetting,
        settings?.merged?.compactionModel as string | undefined,
      )
    : undefined;
  // 【補足】初期選択する項目のキー。優先順位: 使用中のランタイムモデル → advisor 未設定なら「Off」→
  // voice → vision → compaction → image → advisor → fast の各補助モデル設定に一致する行 →
  // 現在の認証方式 + preferredModelId + 現在の baseUrl。どれにも当たらなければ空文字。
  const preferredKey = activeRuntimeSnapshot
    ? activeRuntimeSnapshot.id
    : isAdvisorModelMode && !advisorModelSetting
      ? ADVISOR_OFF_OPTION
      : preferredVoiceModelEntry
        ? buildModelSelectionKey(
            preferredVoiceModelEntry.authType,
            preferredVoiceModelEntry.model.id,
            preferredVoiceModelEntry.model.baseUrl,
          )
        : preferredVisionModelEntry
          ? buildModelSelectionKey(
              preferredVisionModelEntry.authType,
              preferredVisionModelEntry.model.id,
              preferredVisionModelEntry.model.baseUrl,
            )
          : preferredCompactionModelEntry
            ? buildModelSelectionKey(
                preferredCompactionModelEntry.authType,
                preferredCompactionModelEntry.model.id,
                preferredCompactionModelEntry.model.baseUrl,
              )
            : preferredImageModelEntry
              ? buildModelSelectionKey(
                  preferredImageModelEntry.authType,
                  preferredImageModelEntry.model.id,
                  preferredImageModelEntry.model.baseUrl,
                )
              : preferredAdvisorModelEntry
                ? buildModelSelectionKey(
                    preferredAdvisorModelEntry.authType,
                    preferredAdvisorModelEntry.model.id,
                    preferredAdvisorModelEntry.model.registryBaseUrl,
                  )
                : preferredFastModelEntry
                  ? buildModelSelectionKey(
                      preferredFastModelEntry.authType,
                      preferredFastModelEntry.model.id,
                      preferredFastModelEntry.model.baseUrl,
                    )
                  : authType
                    ? buildModelSelectionKey(
                        authType,
                        preferredModelId,
                        currentBaseUrl,
                      )
                    : '';

  // Escape can arrive twice in one stdin chunk before the parent unmounts
  // the dialog; latch so the close feedback and onClose fire only once.
  //
  // 日本語
  // 親がダイアログをアンマウントする前に、1 つの標準入力チャンクで Escape が 2 回届くことがある。
  // 閉じる際のフィードバックと onClose が 1 回だけ実行されるようラッチ（一度立てたら戻さないフラグ）を使う。
  // 【補足】selectionInFlightRef = 非同期の選択処理（モデル切り替え等）の実行中フラグ。
  // selectionCommittedRef = メインモデルの切り替えが確定したかのフラグ。いずれも useRef なので
  // 値を変えても再レンダリングは起きず、二重実行の防止にだけ使う。
  const closeLatchRef = useRef(false);
  const selectionInFlightRef = useRef(false);
  const selectionCommittedRef = useRef(false);
  // 【補足】補助モデルの選択結果を履歴に表示し、チャット記録に /advisor または /model の結果として残す。
  const reportAuxiliaryModelSelection = useCallback(
    (feedbackItem: HistoryItemWithoutId & Record<string, unknown>) => {
      uiState?.historyManager.addItem(feedbackItem, Date.now());
      config?.getChatRecordingService?.()?.recordSlashCommand({
        phase: 'result',
        rawCommand: isAdvisorModelMode ? '/advisor' : '/model',
        outputHistoryItems: [feedbackItem],
      });
    },
    [config, isAdvisorModelMode, uiState],
  );
  // 【補足】選択せずに閉じる。メインモデルモードで未確定なら「Kept model as …（モデルを維持）」を
  // 履歴に残す。選択処理の実行中は閉じない。
  const closeWithoutSelection = useCallback(() => {
    if (closeLatchRef.current || selectionInFlightRef.current) return;
    closeLatchRef.current = true;
    if (!isAuxiliaryModelMode && !selectionCommittedRef.current) {
      const feedbackItem = {
        type: 'info' as const,
        text: t('Kept model as {{model}}', {
          model: activeRuntimeSnapshot?.modelId ?? preferredModelId,
        }),
      };
      uiState?.historyManager.addItem(feedbackItem, Date.now());
      config?.getChatRecordingService?.()?.recordSlashCommand({
        phase: 'result',
        rawCommand: '/model',
        outputHistoryItems: [feedbackItem],
      });
    }
    onClose();
  }, [
    activeRuntimeSnapshot,
    config,
    isAuxiliaryModelMode,
    onClose,
    preferredModelId,
    uiState,
  ]);

  // 【補足】Esc（補助モデルモードでは ← キーも）で選択せずに閉じる。← は呼び出し元の
  // 設定画面などに戻る操作として使われていると思われる【推測】。
  useKeypress(
    (key) => {
      if (
        key.name === 'escape' ||
        (key.name === 'left' && isAuxiliaryModelMode)
      ) {
        closeWithoutSelection();
      }
    },
    { isActive: true },
  );

  // 【補足】初期選択の位置。preferredKey に一致する項目が無い場合、advisor モードで advisor が設定済みなら
  // 「Off」（先頭）を避けて 1 番目のモデルを、それ以外は先頭を選ぶ。
  const initialIndex = useMemo(() => {
    const index = MODEL_OPTIONS.findIndex(
      (option) => option.value === preferredKey,
    );
    if (index !== -1) return index;
    return isAdvisorModelMode && advisorModelSetting && MODEL_OPTIONS.length > 1
      ? 1
      : 0;
  }, [MODEL_OPTIONS, preferredKey, isAdvisorModelMode, advisorModelSetting]);

  const handleHighlight = useCallback((value: string) => {
    setHighlightedValue(value);
  }, []);

  // 【補足】詳細パネルに表示する候補（強調中の値、まだ移動していなければ初期選択キーに一致するもの）。
  const highlightedEntry = useMemo(() => {
    const key = highlightedValue ?? preferredKey;
    return availableModelEntries.find(
      ({ authType: t2, model, isRuntime, snapshotId }) => {
        const v =
          isRuntime && snapshotId
            ? snapshotId
            : buildModelSelectionKey(
                t2,
                model.id,
                isAdvisorModelMode ? model.registryBaseUrl : model.baseUrl,
              );
        return v === key;
      },
    );
  }, [
    highlightedValue,
    preferredKey,
    availableModelEntries,
    isAdvisorModelMode,
  ]);

  // 【補足】項目確定時の処理。モードごとに分岐する:
  // - advisor: Off なら無効化、それ以外は利用可否を確認してから Config に設定し、ユーザースコープに保存。
  // - voice: 音声文字起こしに使えるか・ID が重複していないかを確認して保存。
  // - fast / vision / compaction / image: セレクター文字列に変換して保存し、実行中の Config にも反映。
  // - それ以外（メインモデル）: 提供終了の Qwen OAuth を拒否し、switchPrimaryModel() で切り替えた後、
  //   handleModelSwitchSuccess() で設定保存と結果表示を行う。
  // 失敗時はダイアログを閉じずに errorMessage を表示する。
  const handleSelect = useCallback(
    async (selected: string) => {
      if (selectionInFlightRef.current || selectionCommittedRef.current) return;
      setErrorMessage(null);
      const selectedEntry = availableModelEntries.find(
        ({ authType: t2, model, isRuntime, snapshotId }) => {
          const value =
            isRuntime && snapshotId
              ? snapshotId
              : buildModelSelectionKey(
                  t2,
                  model.id,
                  isAdvisorModelMode ? model.registryBaseUrl : model.baseUrl,
                );
          return value === selected;
        },
      );

      if (isAdvisorModelMode) {
        if (!config) {
          setErrorMessage(t('Configuration not available.'));
          return;
        }
        if (selected === ADVISOR_OFF_OPTION) {
          settings.setValue(SettingScope.User, 'advisorModel', '');
          selectionInFlightRef.current = true;
          try {
            await config.setAdvisorModel(undefined);
          } finally {
            selectionInFlightRef.current = false;
          }
          reportAuxiliaryModelSelection({
            type: 'success',
            text: t('Advisor disabled'),
          });
          onClose();
          return;
        }
        if (!selectedEntry) {
          setErrorMessage(t('Selected Advisor model is unavailable.'));
          return;
        }

        hydrateApiKeyEnvFromSettings(settings, selectedEntry.model.envKey);
        // encodeAuxModelSelector already keeps the row's baseUrl as the
        // endpoint disambiguator; strip it here because advisorModel appends
        // the registry baseUrl itself below.
        // encodeAuxModelSelector は既に行の baseUrl を識別用エンドポイントとして保持しているが、
        // advisorModel は下で registryBaseUrl を自分で付け足すため、ここでは取り除く。
        const advisorSelector = encodeAuxModelSelector(selected).split(
          '\0',
          1,
        )[0];
        const advisorModel = selectedEntry.isRuntime
          ? advisorSelector
          : `${advisorSelector}\0${selectedEntry.model.registryBaseUrl ?? ''}`;
        if (!checkAdvisorModelAvailability(config, advisorModel).available) {
          setErrorMessage(t('Selected Advisor model is unavailable.'));
          return;
        }
        selectionInFlightRef.current = true;
        let applied: boolean | undefined;
        try {
          applied = await config.setAdvisorModel(advisorModel);
        } finally {
          selectionInFlightRef.current = false;
        }
        if (applied === false) {
          setErrorMessage(t('Advisor configuration is unavailable.'));
          return;
        }
        settings.setValue(SettingScope.User, 'advisorModel', advisorModel);
        reportAuxiliaryModelSelection({
          type: 'success',
          text: t('Advisor set to {{model}}', { model: advisorSelector }),
        });
        onClose();
        return;
      }

      if (isVoiceModelMode) {
        if (!selectedEntry) {
          setErrorMessage(t('Selected voice model is unavailable.'));
          return;
        }

        const voiceModel = selectedEntry.model.id;
        if (!isSelectableVoiceModel(selectedEntry.model)) {
          setErrorMessage(formatUnsupportedVoiceModelMessage(voiceModel));
          return;
        }

        const matchingEntries = availableModelEntries.filter(
          ({ model }) => model.id === voiceModel,
        );
        if (matchingEntries.length > 1) {
          setErrorMessage(
            t(
              "Voice model '{{model}}' is configured more than once. Remove duplicate model ids before selecting it for voice transcription.",
              { model: voiceModel },
            ),
          );
          return;
        }

        const scope = resolvePersistScope(settings, persistScope);
        settings.setValue(scope, 'voiceModel', voiceModel);
        const scopeSuffix =
          persistScope === 'workspace'
            ? t(' (this project)')
            : persistScope === 'user'
              ? t(' (global)')
              : '';
        reportAuxiliaryModelSelection({
          type: 'success',
          text: `${t('Voice Model')}: ${voiceModel}${scopeSuffix}`,
        });
        onClose();
        return;
      }

      hydrateApiKeyEnvFromSettings(settings, selectedEntry?.model.envKey);

      // Fast model mode: save authType:modelId (plus the baseUrl endpoint
      // disambiguator when the row carries one) so duplicate model ids
      // across providers bind the selected provider's credentials.
      //
      // 日本語
      // fast モデルモード: authType:modelId（行が baseUrl を持つ場合は識別用のエンドポイントも）を保存し、
      // プロバイダー間で重複するモデル ID でも、選択したプロバイダーの認証情報が結び付くようにする。
      if (isFastModelMode) {
        const fastModel = encodeAuxModelSelector(selected);
        const scope = resolvePersistScope(settings, persistScope);
        // The shareable workspace file only ever receives a provably public
        // endpoint; this session's in-memory pin keeps the picked row.
        // 共有されるワークスペースのファイルには公開と証明できるエンドポイントしか書き込まない。
        // このセッションのメモリ上の固定（Config）は、選んだ行そのものを保持する。
        const persistedFastModel = shareableAuxSelector(fastModel, scope);
        settings.setValue(scope, 'fastModel', persistedFastModel);
        // Sync the runtime Config so forked agents pick up the change immediately.
        // 実行中の Config を同期し、フォークされたエージェントが変更をすぐに反映できるようにする。
        config?.setFastModel(fastModel);
        const scopeSuffix =
          persistScope === 'workspace'
            ? t(' (this project)')
            : persistScope === 'user'
              ? t(' (global)')
              : '';
        reportAuxiliaryModelSelection({
          type: 'success',
          text: `${t('Fast Model')}: ${persistedFastModel.split('\0')[0]}${scopeSuffix}${endpointNotSavedNote(fastModel, persistedFastModel)}`,
        });
        onClose();
        return;
      }

      // Vision model mode: keep the selected row's baseUrl when present so
      // same-provider OpenAI-compatible endpoints with the same id stay distinct.
      // vision モデルモード: 選択した行に baseUrl があれば保持し、同じプロバイダー内で同じ ID を持つ
      // OpenAI 互換エンドポイント同士を区別できるようにする。
      if (isVisionModelMode) {
        const visionModel = encodeAuxModelSelector(selected);
        const visionModelDisplay =
          parseVisionModelSetting(visionModel)?.selector ?? visionModel;
        // Pinning the primary itself is ignored by the bridge at runtime, so
        // reject it here instead of persisting a dead pin and reporting success.
        // メインモデル自体を固定しても実行時にブリッジから無視されるため、意味のない固定を保存して
        // 成功と報告する代わりに、ここで拒否する。
        // 【補足】vision ブリッジ = 画像を扱えないメインモデルの代わりに、画像を別の vision モデルに渡す仕組み。
        if (
          selectedEntry &&
          config?.isCurrentPrimaryModel(selectedEntry.model)
        ) {
          setErrorMessage(
            t(
              "'{{model}}' is the current primary model and cannot be used as the vision bridge.",
              { model: visionModelDisplay },
            ),
          );
          return;
        }
        const scope = resolvePersistScope(settings, persistScope);
        settings.setValue(scope, 'visionModel', visionModel);
        // Sync runtime Config so the vision bridge picks it up without a restart.
        // 実行中の Config を同期し、再起動なしで vision ブリッジが反映できるようにする。
        config?.setVisionModel(visionModel);
        // Honor the pin even if the model isn't image-capable, but warn — the
        // bridge will send images to it.
        // 画像対応モデルでなくても固定は尊重するが、警告を出す — ブリッジはそのモデルに画像を送るため。
        const visionWarning =
          selectedEntry && !isImageCapable(selectedEntry.model)
            ? `\n${t("⚠ '{{model}}' is not a known image-capable model; the vision bridge may fail on images.", { model: visionModelDisplay })}`
            : '';
        const scopeSuffix =
          persistScope === 'workspace'
            ? t(' (this project)')
            : persistScope === 'user'
              ? t(' (global)')
              : '';
        reportAuxiliaryModelSelection({
          type: 'success',
          text: `${t('Vision Model')}: ${visionModelDisplay}${scopeSuffix}${visionWarning}`,
        });
        onClose();
        return;
      }

      // Compaction model mode: persist the selected model for chat compression.
      // compaction モデルモード: 会話履歴の圧縮（chat compression）に使うモデルとして保存する。
      if (isCompactionModelMode) {
        if (!selectedEntry || !config) {
          setErrorMessage(t('Selected compaction model is unavailable.'));
          return;
        }
        const compactionModelId = encodeAuxModelSelector(selected);
        const scope = resolvePersistScope(settings, persistScope);
        const persistedCompactionModel = shareableAuxSelector(
          compactionModelId,
          scope,
        );
        settings.setValue(scope, 'compactionModel', persistedCompactionModel);
        // Sync runtime Config so the compression service picks it up immediately.
        // 実行中の Config を同期し、圧縮サービスがすぐに反映できるようにする。
        config.setCompactionModel(compactionModelId);
        const scopeSuffix =
          persistScope === 'workspace'
            ? t(' (this project)')
            : persistScope === 'user'
              ? t(' (global)')
              : '';
        reportAuxiliaryModelSelection({
          type: 'success',
          text: `${t('Compaction Model')}: ${persistedCompactionModel.split('\0')[0]}${scopeSuffix}${endpointNotSavedNote(compactionModelId, persistedCompactionModel)}`,
        });
        onClose();
        return;
      }

      // 【補足】image モデルモード: 画像生成に使えるモデル（HTTPS の baseUrl と認証用環境変数が必要）か
      // 確認してから保存し、Config.setImageModel() を待ってから結果を表示する。
      if (isImageModelMode) {
        if (!selectedEntry || !config) {
          setErrorMessage(t('Selected image model is unavailable.'));
          return;
        }
        const imageModel = encodeAuxModelSelector(selected);
        const imageModelDisplay =
          parseVisionModelSetting(imageModel)?.selector ?? imageModel;
        if (!config.resolveImageGenerationModel(imageModel)) {
          setErrorMessage(
            t(
              "'{{model}}' must declare a valid HTTPS baseUrl and credential environment variable.",
              { model: imageModelDisplay },
            ),
          );
          return;
        }
        const scope = resolvePersistScope(settings, persistScope);
        settings.setValue(scope, 'imageModel', imageModel);
        selectionInFlightRef.current = true;
        try {
          await config.setImageModel(imageModel);
        } finally {
          selectionInFlightRef.current = false;
        }
        const scopeSuffix =
          persistScope === 'workspace'
            ? t(' (this project)')
            : persistScope === 'user'
              ? t(' (global)')
              : '';
        reportAuxiliaryModelSelection({
          type: 'success',
          text: `${t('Image Model')}: ${imageModelDisplay}${scopeSuffix}`,
        });
        onClose();
        return;
      }

      // Block selection of discontinued qwen-oauth models
      // (only block non-runtime OAuth; runtime OAuth models from existing
      //  cached tokens are still allowed to work until the server rejects them)
      //
      // 日本語
      // 提供終了した qwen-oauth モデルの選択をブロックする
      // （ブロックするのはランタイムではない OAuth のみ。既存のキャッシュ済みトークンによるランタイムの
      //  OAuth モデルは、サーバーに拒否されるまでは引き続き使える）
      const isQwenOAuthSelection =
        selected.startsWith(`${AuthType.QWEN_OAUTH}::`) ||
        (selected.startsWith('$runtime|') &&
          selected.split('|')[1] === AuthType.QWEN_OAUTH);
      const isRuntimeOAuthSelection = selected.startsWith(
        `$runtime|${AuthType.QWEN_OAUTH}|`,
      );
      if (isQwenOAuthSelection && !isRuntimeOAuthSelection) {
        setErrorMessage(
          t(
            'Qwen OAuth free tier was discontinued on 2026-04-15. Please select a model from another provider or run /auth to switch.',
          ),
        );
        return;
      }

      let after: ContentGeneratorConfig | undefined;
      let effectiveAuthType: AuthType | undefined;
      let effectiveModelId = selected;
      let isRuntime = false;

      if (!config) {
        onClose();
        return;
      }

      try {
        // Determine if this is a runtime model selection
        // Runtime model format: $runtime|${authType}|${modelId}
        //
        // 日本語
        // ランタイムモデルの選択かどうかを判定する
        // ランタイムモデルの形式: $runtime|${authType}|${modelId}
        isRuntime = selected.startsWith('$runtime|');

        let selectedAuthType: AuthType;
        let modelId: string;

        let selectedBaseUrl: string | undefined;
        if (isRuntime) {
          // For runtime models, extract authType from the snapshot ID
          // Format: $runtime|${authType}|${modelId}
          //
          // 日本語
          // ランタイムモデルでは、スナップショット ID から authType を取り出す
          // 形式: $runtime|${authType}|${modelId}
          const parts = selected.split('|');
          if (parts.length >= 2 && parts[0] === '$runtime') {
            selectedAuthType = parts[1] as AuthType;
          } else {
            selectedAuthType = authType as AuthType;
          }
          modelId = selected; // Pass the full snapshot ID to switchModel （switchModel にはスナップショット ID 全体を渡す）
        } else {
          const parsed = parseModelSelectionKey(selected);
          selectedAuthType = (parsed.authType || authType) as AuthType;
          modelId = parsed.modelId;
          selectedBaseUrl = parsed.baseUrl;
        }

        // 【補足】メインモデルを切り替える。別の認証方式から Qwen OAuth に切り替える場合は、
        // キャッシュ済みの認証情報があることを必須にする（新規の OAuth ログインはさせない【推測】）。
        // 成功したら selectionCommittedRef を立て、ランタイムでなければ /model 利用のテレメトリを記録する。
        selectionInFlightRef.current = true;
        try {
          await switchPrimaryModel(
            config,
            settings,
            selectedAuthType,
            modelId,
            {
              ...(selectedAuthType !== authType &&
              selectedAuthType === AuthType.QWEN_OAUTH
                ? { requireCachedCredentials: true }
                : {}),
              baseUrl: selectedBaseUrl,
            },
          );
          selectionCommittedRef.current = true;
        } finally {
          selectionInFlightRef.current = false;
        }

        if (!isRuntime) {
          const event = new ModelSlashCommandEvent(modelId);
          logModelSlashCommand(config, event);
        }

        after = config.getContentGeneratorConfig?.() as
          | ContentGeneratorConfig
          | undefined;
        effectiveAuthType = after?.authType ?? selectedAuthType ?? authType;
        effectiveModelId = after?.model ?? modelId;
      } catch (e) {
        if (e instanceof SubscriptionOAuthError) {
          setErrorMessage(t(subscriptionErrorMessage(e)));
          return;
        }
        const baseErrorMessage = e instanceof Error ? e.message : String(e);
        // Use parsed modelId for display to avoid showing raw selection key
        // (which contains invisible \0 separator between modelId and baseUrl)
        // 表示には解析済みの modelId を使い、生の選択キー（modelId と baseUrl の間に見えない \0 区切りを含む）を
        // 表示しないようにする
        // 【補足】サブスクリプション認証のエラー（SubscriptionOAuthError）は専用の利用者向けメッセージに変換する。
        const displayModelId = isRuntime
          ? effectiveModelId
          : parseModelSelectionKey(selected).modelId;
        const errorPrefix = isRuntime
          ? 'Failed to switch to runtime model.'
          : `Failed to switch model to '${displayModelId}'.`;
        setErrorMessage(`${errorPrefix}\n\n${baseErrorMessage}`);
        return;
      }

      try {
        handleModelSwitchSuccess({
          config,
          settings,
          uiState,
          after,
          effectiveAuthType,
          effectiveModelId,
          // Persist the selected provider's baseUrl so the right provider is
          // restored next launch when several share the same id. Pair it with the
          // same resolved config that effectiveModelId comes from (`after`) so the
          // persisted (model.name, model.baseUrl) stays consistent even if
          // switchModel transforms the id; fall back to the picker entry's
          // baseUrl. Runtime models are keyed by snapshot id, so no disambiguator.
          //
          // 日本語
          // 複数のプロバイダーが同じ ID を持つ場合に次回起動時に正しいプロバイダーが復元されるよう、
          // 選んだプロバイダーの baseUrl を保存する。effectiveModelId の出所と同じ解決済み設定（`after`）と
          // 組にすることで、switchModel が ID を変換した場合でも保存される (model.name, model.baseUrl) の
          // 整合性が保たれる。無ければピッカーの項目の baseUrl にフォールバックする。ランタイムモデルは
          // スナップショット ID で識別されるので、識別用の baseUrl は不要。
          effectiveBaseUrl: isRuntime
            ? undefined
            : (after?.baseUrl ?? selectedEntry?.model.baseUrl),
          isRuntime,
          persistScope,
        });
      } catch (e) {
        const errorMessage = e instanceof Error ? e.message : String(e);
        setErrorMessage(
          `${t('Model switched, but the selection could not be saved.')}\n\n${errorMessage}`,
        );
        return;
      }
      closeLatchRef.current = true;
      onClose();
    },
    [
      authType,
      config,
      onClose,
      settings,
      uiState,
      setErrorMessage,
      isFastModelMode,
      isAdvisorModelMode,
      isVoiceModelMode,
      isVisionModelMode,
      isCompactionModelMode,
      isImageModelMode,
      availableModelEntries,
      persistScope,
      reportAuxiliaryModelSelection,
    ],
  );

  // 【補足】描画: タイトル（モードと保存スコープを反映）、モデル一覧（候補が無ければ設定方法の案内）、
  // 強調中のモデルの詳細パネル（モダリティ・コンテキスト長・Base URL・API キーの環境変数名）、
  // エラー表示、操作ヒントの順に並べる。
  const hasModels = MODEL_OPTIONS.length > 0;

  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      padding={1}
      width="100%"
    >
      <Text bold>
        {(isVoiceModelMode
          ? t('Select Voice Model')
          : isVisionModelMode
            ? t('Select Vision Model')
            : isCompactionModelMode
              ? t('Select Compaction Model')
              : isImageModelMode
                ? t('Select Image Model')
                : isAdvisorModelMode
                  ? t('Select Advisor Model')
                  : isFastModelMode
                    ? t('Select Fast Model')
                    : t('Select Model')) +
          (persistScope === 'workspace'
            ? t(' (this project)')
            : persistScope === 'user'
              ? t(' (global)')
              : '')}
      </Text>

      {!hasModels ? (
        <Box marginTop={1} flexDirection="column">
          <Text color={theme.status.warning}>
            {t(
              'No models available for the current authentication type ({{authType}}).',
              {
                authType: authType ? String(authType) : t('(none)'),
              },
            )}
          </Text>
          <Box marginTop={1}>
            <Text color={theme.text.secondary}>
              {t(
                'Please configure models in settings.modelProviders or use environment variables.',
              )}
            </Text>
          </Box>
        </Box>
      ) : (
        <Box marginTop={1}>
          <DescriptiveRadioButtonSelect
            items={MODEL_OPTIONS}
            onSelect={handleSelect}
            onHighlight={handleHighlight}
            initialIndex={initialIndex}
            showNumbers={true}
            maxItemsToShow={maxModelItemsToShow}
          />
        </Box>
      )}

      {highlightedEntry && (
        <Box marginTop={1} flexDirection="column">
          <Box
            borderStyle="single"
            borderTop
            borderBottom={false}
            borderLeft={false}
            borderRight={false}
            borderColor={theme.border.default}
          />
          {highlightedEntry.authType === AuthType.QWEN_OAUTH &&
            !highlightedEntry.isRuntime && (
              <Box marginTop={1}>
                <Text color={theme.status.warning}>
                  ⚠ {t('Discontinued — switch to Coding Plan or API Key')}
                </Text>
              </Box>
            )}
          <DetailRow
            label={t('Modality')}
            value={formatModalities(highlightedEntry.model.modalities)}
          />
          <DetailRow
            label={t('Context Window')}
            value={formatContextWindow(
              highlightedEntry.model.contextWindowSize,
            )}
          />
          {highlightedEntry.authType !== AuthType.QWEN_OAUTH && (
            <>
              <DetailRow
                label="Base URL"
                value={highlightedEntry.model.baseUrl ?? t('(default)')}
              />
              <DetailRow
                label="API Key"
                value={highlightedEntry.model.envKey ?? t('(not set)')}
              />
            </>
          )}
        </Box>
      )}

      {errorMessage && (
        <Box marginTop={1} flexDirection="column" paddingX={1}>
          <Text color={theme.status.error} wrap="wrap">
            ✕ {errorMessage}
          </Text>
        </Box>
      )}

      <Box marginTop={1} flexDirection="column">
        <Text color={theme.text.secondary}>
          {t('Enter to select, ↑↓ to navigate, Esc to close')}
        </Text>
      </Box>
    </Box>
  );
}
