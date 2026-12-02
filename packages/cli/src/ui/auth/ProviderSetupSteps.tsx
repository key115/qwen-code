/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロバイダー接続ウィザードの各ステップ画面（Ink UI）を描画する。
// 状態と操作は ./useProviderSetupFlow.ts の flow（ProviderSetupFlow）から受け取り、このファイルは表示とキー操作の配線を担う。
// - 呼び出し元: ./AuthDialog.tsx（viewLevel が 'provider-setup' のとき <ProviderSetupSteps flow={setupFlow} />）。
// - ステップ: protocol → wireApi → baseUrl → apiKey → models → advancedConfig → review（表示有無はプロバイダー定義次第）。
// - models ステップでは、対応プロバイダーなら discoverProviderModels()（packages/core/src/providers/model-discovery.ts）で
//   プロバイダーの /models API からモデル一覧を取得し、チェックボックス形式で選ばせる。
// - formatModelOptionLabel / modelOptionSearchText / MAX_MODELS_TO_SHOW などは export され、OpenTUI 版の
//   packages/cli/src/ui/opentui/dialogs-auth.tsx からも使われる。
import type React from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import Link from 'ink-link';
import { DescriptiveRadioButtonSelect } from '../components/shared/DescriptiveRadioButtonSelect.js';
import { TextInput } from '../components/shared/TextInput.js';
import { theme } from '../semantic-colors.js';
import { ICON } from '../constants.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { t } from '../../i18n/index.js';
import { AuthType, discoverProviderModels } from '@qwen-code/qwen-code-core';
import type {
  ModelWireApi,
  ProviderConfig,
  BaseUrlOption,
  ModelSpec,
} from '@qwen-code/qwen-code-core';
import type { ProviderSetupFlow } from './useProviderSetupFlow.js';
import { normalizeModelIds } from './useAuth.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// ヘルパー

// 【補足】画面下部の操作ヒント。NAV_HINT_SELECT は選択リスト用、NAV_HINT_INPUT はテキスト入力用。
// 大文字の定数名だが中身は JSX を返す小さな関数コンポーネント（<NAV_HINT_SELECT /> として使う）。
const NAV_HINT_SELECT = () => (
  <Box marginTop={1}>
    <Text color={theme?.text?.secondary}>
      {t('Enter to select, ↑↓ to navigate, Esc to go back')}
    </Text>
  </Box>
);

const NAV_HINT_INPUT = () => (
  <Box marginTop={1}>
    <Text color={theme.text.secondary}>
      {t('Enter to submit, Esc to go back')}
    </Text>
  </Box>
);

// 【補足】プロバイダーのドキュメント URL を解決する。リージョン等でベース URL ごとに URL が変わるプロバイダーでは
// documentationUrl が関数になっているため、現在のベース URL を渡して求める。未定義なら undefined（リンク非表示）。
function resolveDocumentationUrl(
  config: ProviderConfig,
  baseUrl: string,
): string | undefined {
  if (!config.documentationUrl) return undefined;
  return typeof config.documentationUrl === 'function'
    ? config.documentationUrl(baseUrl)
    : config.documentationUrl;
}

// ---------------------------------------------------------------------------
// Step: Select BaseURL from options
// ---------------------------------------------------------------------------
// ステップ: 候補からベース URL を選ぶ

// 【補足】プロバイダー定義の baseUrl が配列（リージョン別エンドポイントなど）のときの選択画面。
// 各候補の説明欄に実際の URL を表示し、選択で flow.selectBaseUrl()、カーソル移動で位置を記憶する。
function BaseUrlSelectStep({
  config,
  flow,
}: {
  config: ProviderConfig;
  flow: ProviderSetupFlow;
}): React.JSX.Element {
  const options = config.baseUrl as BaseUrlOption[];
  const items = options.map((opt) => ({
    key: opt.id,
    title: t(opt.label),
    label: t(opt.label),
    description: <Text color={theme.text.secondary}>{opt.url}</Text>,
    value: opt.url,
  }));

  return (
    <>
      <Box marginTop={1}>
        <DescriptiveRadioButtonSelect
          items={items}
          initialIndex={flow.state.baseUrlOptionIndex}
          onSelect={flow.selectBaseUrl}
          onHighlight={flow.highlightBaseUrl}
          itemGap={1}
        />
      </Box>
      <NAV_HINT_SELECT />
    </>
  );
}

// ---------------------------------------------------------------------------
// Step: Free-form BaseURL input (custom provider)
// ---------------------------------------------------------------------------
// ステップ: ベース URL の自由入力（カスタムプロバイダー）

// 【補足】ベース URL をテキスト入力させる画面。Enter で flow.submitBaseUrl() が検証し、問題なければ次へ進む。
// プレースホルダーには選択中のプロトコルの既定エンドポイントを表示する（空のまま Enter するとその値が使われる）。
function BaseUrlInputStep({
  flow,
  documentationUrl,
}: {
  flow: ProviderSetupFlow;
  documentationUrl?: string;
}): React.JSX.Element {
  return (
    <Box marginTop={1} flexDirection="column">
      <Box marginTop={1}>
        <Text color={theme.text.primary}>
          {t('Enter the API endpoint for this protocol.')}
        </Text>
      </Box>
      <Box marginTop={1}>
        <TextInput
          key="base-url-input"
          value={flow.state.baseUrl}
          onChange={flow.changeBaseUrl}
          onSubmit={flow.submitBaseUrl}
          placeholder={
            flow.state.baseUrlPlaceholder || 'https://api.openai.com/v1'
          }
        />
      </Box>
      {flow.state.baseUrlError && (
        <Box marginTop={1}>
          <Text color={theme.status.error}>{flow.state.baseUrlError}</Text>
        </Box>
      )}
      {documentationUrl && (
        <Box marginTop={1}>
          <Link url={documentationUrl} fallback={false}>
            <Text color={theme.text.link}>{t('Documentation')}</Text>
          </Link>
        </Box>
      )}
      <NAV_HINT_INPUT />
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Step: API Key input
// ---------------------------------------------------------------------------
// ステップ: API キー入力

// 【補足】API キーの入力画面。ドキュメント URL があればリンク表示する（API キーの取得方法の案内）。
// 【補足】入力値は伏せ字にせずそのまま表示される（TextInput に mask 指定はない）。
function ApiKeyStep({
  config,
  flow,
}: {
  config: ProviderConfig;
  flow: ProviderSetupFlow;
}): React.JSX.Element {
  const docUrl = resolveDocumentationUrl(config, flow.state.baseUrl);

  return (
    <Box marginTop={1} flexDirection="column">
      {docUrl && (
        <Box marginTop={1}>
          <Link url={docUrl} fallback={false}>
            <Text color={theme.text.link}>
              {t('Documentation')}: {docUrl}
            </Text>
          </Link>
        </Box>
      )}
      <Box marginTop={1}>
        <TextInput
          key="api-key-input"
          value={flow.state.apiKey}
          onChange={flow.changeApiKey}
          onSubmit={() => flow.submitApiKey(flow.state.apiKey)}
          placeholder={config.apiKeyPlaceholder ?? 'sk-...'}
        />
      </Box>
      {flow.state.apiKeyError && (
        <Box marginTop={1}>
          <Text color={theme.status.error}>{flow.state.apiKeyError}</Text>
        </Box>
      )}
      <NAV_HINT_INPUT />
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Step: Model IDs input
// ---------------------------------------------------------------------------
// ステップ: モデル ID 入力

// 【補足】モデル選択 UI の定数:
// - MODEL_DESCRIPTION_COLUMN: モデル ID を左寄せで埋める桁数（その右に詳細を並べて列を揃える）
// - MODALITY_DISPLAY_ORDER: 対応入力形式の表示順
// - フォーカス位置: -2 = 自由入力欄、-1 = 検索欄、0 以上 = モデル一覧の行番号
// - MAX_MODELS_TO_SHOW: 一覧に同時表示する最大行数（それ以上はスクロール）
const MODEL_DESCRIPTION_COLUMN = 28;
const MODALITY_DISPLAY_ORDER = ['image', 'video', 'audio', 'pdf'] as const;
export const MODEL_CUSTOM_INPUT_FOCUS_INDEX = -2;
export const MODEL_SEARCH_INPUT_FOCUS_INDEX = -1;
export const MAX_MODELS_TO_SHOW = 8;

export interface ModelOption {
  key: string;
  value: string;
  label: string;
}

// 【補足】一覧の出どころ。'provider' = プロバイダーの API から取得できた一覧、'fallback' = 取得失敗時の組み込み一覧。
type ModelRecommendationSource = 'provider' | 'fallback';

// 【補足】モデル一覧の 1 行の表示文字列を作る。
// 例: 'qwen3-coder-plus' + 空白（28 桁まで埋める）+ ' 1,000,000 tokens, thinking, text/image'
// （ID を 28 桁に揃え、半角空白 1 つの後にコンテキスト長・thinking 対応・対応入力形式を続ける）
export function formatModelOptionLabel(model: ModelSpec): string {
  const details: string[] = [];
  if (model.contextWindowSize) {
    details.push(`${model.contextWindowSize.toLocaleString('en-US')} tokens`);
  }
  if (model.enableThinking) {
    details.push('thinking');
  }
  const modalities = MODALITY_DISPLAY_ORDER.filter(
    (name) => model.modalities?.[name],
  );
  details.push(['text', ...modalities].join('/'));
  const suffix = details.length > 0 ? ` ${details.join(', ')}` : '';
  return `${model.id.padEnd(MODEL_DESCRIPTION_COLUMN)}${suffix}`;
}

// 【補足】検索欄の絞り込みに使う文字列（key・表示ラベル・値を連結して小文字化）。部分一致で検索する。
export function modelOptionSearchText(item: ModelOption): string {
  return `${item.key} ${item.label} ${item.value}`.toLowerCase();
}

// 【補足】出現順を保ったまま重複を除く。
function uniqueModelIds(ids: string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    unique.push(id);
  }
  return unique;
}

// 【補足】チェックしたモデルと自由入力欄のモデル ID を合わせて、送信するモデル ID 一覧を作る。
function mergeModelIds(
  customModelIdsText: string,
  selectedRecommendationKeys: string[],
): string[] {
  // Checked recommendations lead: models[0] becomes the active model on first setup.
  // チェックした推奨モデルを先頭に置く。初回設定では models[0] が使用中のモデルになるため。
  return uniqueModelIds([
    ...selectedRecommendationKeys,
    ...normalizeModelIds(customModelIdsText),
  ]);
}

// 【補足】チェック済みモデルの並び順を決める。組み込み（推奨）モデルを定義順で先に、その後に一覧の表示順で残りを並べる。
// チェックの操作順に左右されず、安定した順序（=先頭モデルが予測可能）にするため。
function orderSelectedModelKeys(
  selectedKeys: Iterable<string>,
  modelOptions: ModelOption[],
  builtInModelIds: string[],
): string[] {
  const selected = new Set(selectedKeys);
  const builtIns = builtInModelIds.filter((id) => selected.has(id));
  const builtInSet = new Set(builtIns);
  return [
    ...builtIns,
    ...modelOptions
      .map((item) => item.key)
      .filter((id) => selected.has(id) && !builtInSet.has(id)),
  ];
}

// 【補足】初期表示時にチェック済みにするモデルを求める: 候補 ID（builtInModelIds）のうち、
// 現在の入力に含まれ、かつ一覧にも存在するもの。
function getRecommendedSelections(
  selectedModelIds: string[],
  modelOptions: ModelOption[],
  builtInModelIds: string[],
): string[] {
  const selectedSet = new Set(selectedModelIds);
  const servedIds = new Set(modelOptions.map((item) => item.key));
  return builtInModelIds.filter(
    (id) => selectedSet.has(id) && servedIds.has(id),
  );
}

// 【補足】入力中のモデル ID から、チェック済みのもの（一覧側で表現されるもの）を除いて自由入力欄の初期テキストにする。
function getCustomModelIdsText(
  selectedModelIds: string[],
  selectedRecommendationKeys: string[],
): string {
  const recommendedSelections = new Set(selectedRecommendationKeys);
  return selectedModelIds
    .filter((id) => !recommendedSelections.has(id))
    .join(', ');
}

// 【補足】モデル ID の入力ステップ。表示モードは 2 種類:
// A. 選択可能なモデル一覧がある場合: 自由入力欄 + 検索欄 + チェックボックス付きモデル一覧。
//    フォーカスは 自由入力欄(-2) ↔ 検索欄(-1) ↔ 一覧(0..) を ↑↓ / Tab で移動し、Space でチェック、Enter で送信。
//    送信時は「チェック済み + 自由入力」をマージした一覧を flow.submitModelIds() に渡す。
// B. 一覧が無い場合: カンマ区切りのテキスト入力欄のみ（flow.state.modelIds を直接編集）。
// props:
// - models: 一覧に出すモデル（既定はプロバイダー定義の組み込みモデル）
// - recommendationSource: 一覧の出どころ（表示文言が変わる）
// - syncChangesToFlow: true なら編集のたびに flow 側のモデル ID を更新する。false（探索結果を表示する場合）は
//   Enter 時にだけ確定する。
function ModelIdsStep({
  config,
  flow,
  models = config.models ?? [],
  recommendationSource,
  syncChangesToFlow = true,
}: {
  config: ProviderConfig;
  flow: ProviderSetupFlow;
  models?: ModelSpec[];
  recommendationSource?: ModelRecommendationSource;
  syncChangesToFlow?: boolean;
}): React.JSX.Element {
  const defaultIds = config.models?.map((m) => m.id).join(', ') ?? '';
  const hasSelectableModels = models.length > 0;
  const selectedModelIds = useMemo(
    () => normalizeModelIds(flow.state.modelIds),
    [flow.state.modelIds],
  );
  const modelOptions = useMemo<ModelOption[]>(
    () =>
      models.map((model) => ({
        key: model.id,
        value: model.id,
        label: formatModelOptionLabel(model),
      })),
    [models],
  );
  const builtInModelIds = useMemo(
    () => config.models?.map((model) => model.id) ?? [],
    [config.models],
  );
  const [focusedModelIndex, setFocusedModelIndex] = useState(
    MODEL_CUSTOM_INPUT_FOCUS_INDEX,
  );
  // 【補足】useState に関数を渡すと初回レンダー時だけ実行される（遅延初期化: lazy initializer）。
  // カスタムプロバイダーでプロバイダーから一覧を取得できた場合は、組み込み候補ではなく取得した全モデルを候補にして
  // 既存の入力と一致するものをチェック済みにする。
  const [selectedRecommendationKeys, setSelectedRecommendationKeys] = useState(
    () =>
      getRecommendedSelections(
        selectedModelIds,
        modelOptions,
        config.uiGroup === 'custom' && recommendationSource === 'provider'
          ? modelOptions.map((model) => model.key)
          : builtInModelIds,
      ),
  );
  // 【補足】自由入力欄の初期値。プロバイダーから一覧を取得した場合は、組み込みモデルのうちユーザーが明示的に
  // 選んでいないもの（既定値として入っていただけのもの）を除外する。そうしないと、取得結果に無い組み込み既定 ID が
  // 自由入力欄に紛れ込んでしまうため。
  const [customModelIdsText, setCustomModelIdsText] = useState(() =>
    getCustomModelIdsText(
      recommendationSource === 'provider'
        ? selectedModelIds.filter(
            (id) =>
              !builtInModelIds.includes(id) ||
              flow.state.explicitModelIds.includes(id),
          )
        : selectedModelIds,
      selectedRecommendationKeys,
    ),
  );
  const [modelSearchQuery, setModelSearchQuery] = useState('');
  const filteredModelOptions = useMemo(() => {
    const normalizedQuery = modelSearchQuery.trim().toLowerCase();
    if (!normalizedQuery) {
      return modelOptions;
    }
    return modelOptions.filter((item) =>
      modelOptionSearchText(item).includes(normalizedQuery),
    );
  }, [modelOptions, modelSearchQuery]);
  // 【補足】一覧のスクロール位置。フォーカス行が表示範囲（MAX_MODELS_TO_SHOW 行）を超えたら最下段に来るように計算し、
  // 0 〜（件数 − 表示行数）の範囲に収める。入力欄にフォーカスがある間は先頭から表示する。
  const recommendedScrollOffset =
    focusedModelIndex < 0
      ? 0
      : Math.max(
          0,
          Math.min(
            focusedModelIndex - MAX_MODELS_TO_SHOW + 1,
            filteredModelOptions.length - MAX_MODELS_TO_SHOW,
          ),
        );
  const visibleModelOptions = filteredModelOptions.slice(
    recommendedScrollOffset,
    recommendedScrollOffset + MAX_MODELS_TO_SHOW,
  );

  // 【補足】チェックや自由入力の変更を flow に伝える。syncChangesToFlow が false の場合は値を伝えず、
  // 前回の送信エラー表示だけを消す。
  const syncModelIds = useCallback(
    (customText: string, recommendationKeys: string[]) => {
      if (syncChangesToFlow) {
        flow.changeModelIds(
          mergeModelIds(customText, recommendationKeys).join(', '),
        );
      } else {
        // Edits commit only on Enter here, but a stale submit error must
        // still clear on edit, as changeModelIds does on the synced path.
        // この経路では編集は Enter 時にだけ確定するが、古い送信エラーは編集時に消す必要がある
        // （同期する経路では changeModelIds が同じことをしている）。
        flow.clearModelIdsError();
      }
    },
    [flow, syncChangesToFlow],
  );

  const handleSubmitModelIds = useCallback(() => {
    flow.submitModelIds({
      modelIds: mergeModelIds(customModelIdsText, selectedRecommendationKeys),
    });
  }, [customModelIdsText, flow, selectedRecommendationKeys]);

  const handleCustomModelIdsChange = useCallback(
    (value: string) => {
      setCustomModelIdsText(value);
      syncModelIds(value, selectedRecommendationKeys);
    },
    [selectedRecommendationKeys, syncModelIds],
  );

  // 【補足】絞り込み後の一覧の index 行のチェックを反転し、並び順を整えてから flow に同期する。
  const toggleRecommendationAtIndex = useCallback(
    (index: number) => {
      const item = filteredModelOptions[index];
      if (!item) {
        return;
      }

      const nextSet = new Set(selectedRecommendationKeys);
      if (nextSet.has(item.key)) {
        nextSet.delete(item.key);
      } else {
        nextSet.add(item.key);
      }
      const nextKeys = orderSelectedModelKeys(
        nextSet,
        modelOptions,
        builtInModelIds,
      );
      setSelectedRecommendationKeys(nextKeys);
      syncModelIds(customModelIdsText, nextKeys);
    },
    [
      customModelIdsText,
      filteredModelOptions,
      builtInModelIds,
      modelOptions,
      selectedRecommendationKeys,
      syncModelIds,
    ],
  );

  // 【補足】一覧にフォーカスがあるときだけ有効なキー操作（入力欄にフォーカスがある間は各 TextInput が
  // onUp / onDown / onTab で処理する）。Tab: 自由入力欄へ、↑: 上の行（先頭なら検索欄へ）、↓: 下の行、
  // Space: チェック反転（key.sequence === ' ' も見ているのは【推測】name が 'space' にならない入力経路への対策）、Enter: 送信。
  useKeypress(
    (key) => {
      if (focusedModelIndex < 0) {
        return;
      }

      if (key.name === 'tab') {
        setFocusedModelIndex(MODEL_CUSTOM_INPUT_FOCUS_INDEX);
        return;
      }

      if (key.name === 'up') {
        setFocusedModelIndex((index) =>
          index <= 0 ? MODEL_SEARCH_INPUT_FOCUS_INDEX : index - 1,
        );
        return;
      }

      if (key.name === 'down') {
        setFocusedModelIndex((index) =>
          Math.max(0, Math.min(index + 1, filteredModelOptions.length - 1)),
        );
        return;
      }

      if (key.name === 'space' || key.sequence === ' ') {
        toggleRecommendationAtIndex(focusedModelIndex);
        return;
      }

      if (key.name === 'return') {
        handleSubmitModelIds();
        return;
      }
    },
    { isActive: hasSelectableModels && focusedModelIndex >= 0 },
  );

  // 【補足】表示モード A（一覧あり）。一覧の各行は、フォーカス中=成功色、チェック済み=アクセント色で描画する。
  if (hasSelectableModels) {
    return (
      <Box marginTop={1} flexDirection="column">
        <Box marginTop={1}>
          <Text color={theme.text.secondary}>
            {t(
              'Enter model IDs directly. Use commas to configure multiple models.',
            )}
          </Text>
        </Box>
        <Box marginTop={1}>
          <TextInput
            key="model-ids-input"
            value={customModelIdsText}
            onChange={handleCustomModelIdsChange}
            onSubmit={handleSubmitModelIds}
            onDown={() => {
              setFocusedModelIndex(MODEL_SEARCH_INPUT_FOCUS_INDEX);
            }}
            onTab={() => {
              setFocusedModelIndex(MODEL_SEARCH_INPUT_FOCUS_INDEX);
            }}
            placeholder="model-id"
            height={3}
            isActive={focusedModelIndex === MODEL_CUSTOM_INPUT_FOCUS_INDEX}
          />
        </Box>
        <Box marginTop={0}>
          <Text color={theme.text.secondary}>
            {t(
              recommendationSource === 'provider'
                ? 'Checked models are applied on submit but not copied into the input.'
                : 'Checked recommended models are applied on submit but not copied into the input.',
            )}
          </Text>
        </Box>
        <Box marginTop={1}>
          <Text color={theme.text.secondary}>
            {recommendationSource === 'provider'
              ? t('Models · from the provider · {{count}} checked', {
                  count: String(selectedRecommendationKeys.length),
                })
              : t('Recommended models')}
            {recommendationSource === 'fallback' &&
              t(' · provider list unavailable, showing built-ins')}
          </Text>
        </Box>
        <Box marginTop={0} flexDirection="column">
          <Text color={theme.text.secondary}>{t('Search')}</Text>
          <TextInput
            key="model-search-input"
            value={modelSearchQuery}
            onChange={setModelSearchQuery}
            onSubmit={handleSubmitModelIds}
            onUp={() => setFocusedModelIndex(MODEL_CUSTOM_INPUT_FOCUS_INDEX)}
            onDown={() => {
              if (filteredModelOptions.length > 0) {
                setFocusedModelIndex(0);
              }
            }}
            onTab={() => {
              if (filteredModelOptions.length > 0) {
                setFocusedModelIndex(0);
              }
            }}
            placeholder="search"
            isActive={focusedModelIndex === MODEL_SEARCH_INPUT_FOCUS_INDEX}
          />
        </Box>
        <Box marginTop={1} flexDirection="column">
          {visibleModelOptions.length > 0 ? (
            visibleModelOptions.map((item, visibleIndex) => {
              const modelIndex = recommendedScrollOffset + visibleIndex;
              const isFocused = focusedModelIndex === modelIndex;
              const isSelected = selectedRecommendationKeys.includes(item.key);
              const textColor = isFocused
                ? theme.status.success
                : isSelected
                  ? theme.text.accent
                  : theme.text.primary;
              return (
                <Box key={item.key} alignItems="flex-start">
                  <Box minWidth={4} flexShrink={0}>
                    <Text color={textColor}>
                      {isSelected ? ICON.RADIO_FILLED : ICON.CIRCLE_EMPTY}
                    </Text>
                  </Box>
                  <Box flexGrow={1}>
                    <Text color={textColor}>{item.label}</Text>
                  </Box>
                </Box>
              );
            })
          ) : (
            <Text color={theme.text.secondary}>
              {t(
                recommendationSource === 'provider'
                  ? 'No models match.'
                  : 'No recommended models match.',
              )}
            </Text>
          )}
        </Box>
        {flow.state.modelIdsError && (
          <Box marginTop={1}>
            <Text color={theme.status.error}>{flow.state.modelIdsError}</Text>
          </Box>
        )}
        <Box marginTop={1}>
          <Text color={theme.text.secondary}>
            {t(
              recommendationSource === 'provider'
                ? 'Enter to submit, ↑↓/Tab to switch input, search, and models, Space to toggle models, Esc to go back'
                : 'Enter to submit, ↑↓/Tab to switch input, search, and recommendations, Space to toggle recommendations, Esc to go back',
            )}
          </Text>
        </Box>
      </Box>
    );
  }

  // 【補足】表示モード B（一覧なし）。カスタムプロバイダーで一覧取得に失敗した場合は手入力を促す文言を出す。
  return (
    <Box marginTop={1} flexDirection="column">
      {recommendationSource === 'fallback' && config.uiGroup === 'custom' && (
        <Text color={theme.text.secondary}>
          {t('Could not list models. Enter model IDs manually.')}
        </Text>
      )}
      <Box marginTop={1}>
        <Text color={theme.text.secondary}>
          {defaultIds
            ? t('Enter model IDs separated by commas. Examples: {{modelIds}}', {
                modelIds: defaultIds,
              })
            : t('Enter model IDs separated by commas.')}
        </Text>
      </Box>
      <Box marginTop={1}>
        <TextInput
          key="model-ids-input"
          value={flow.state.modelIds}
          onChange={flow.changeModelIds}
          onSubmit={() => flow.submitModelIds()}
          placeholder={defaultIds || 'model-id-1, model-id-2'}
        />
      </Box>
      {flow.state.modelIdsError && (
        <Box marginTop={1}>
          <Text color={theme.status.error}>{flow.state.modelIdsError}</Text>
        </Box>
      )}
      <NAV_HINT_INPUT />
    </Box>
  );
}

// 【補足】モデル探索（discovery）付きのモデル ID ステップ。マウント時にプロバイダーの API からモデル一覧を取得し、
// 取得中は「Loading models from provider…」を表示、取得後に ModelIdsStep（syncChangesToFlow=false）を描画する。
// - 取得できれば source='provider'、失敗（null）なら組み込みモデルで source='fallback'。
// - protocol はウィザードの状態から探索 API の形式（'anthropic' / 'openai-responses' / 'openai'）に変換する。
// - カスタムプロバイダーでは maxRedirects: 0 でリダイレクトを追わない。【推測】ユーザー入力の任意 URL に API キーを
//   付けて送るため、リダイレクト先へキーが漏れるのを防ぐ安全策。
function DiscoveringModelIdsStep({
  config,
  flow,
}: {
  config: ProviderConfig;
  flow: ProviderSetupFlow;
}): React.JSX.Element {
  const [snapshot, setSnapshot] = useState<{
    models: ModelSpec[];
    source: ModelRecommendationSource;
  } | null>(null);
  const baseUrl = flow.state.baseUrl;
  const apiKey = flow.state.apiKey;
  const protocol =
    flow.state.protocol === AuthType.USE_ANTHROPIC
      ? 'anthropic'
      : flow.state.wireApi === 'responses'
        ? 'openai-responses'
        : 'openai';

  // 【補足】非同期取得の後始末: クリーンアップで active=false にし、controller.abort() で HTTP リクエストを中断する。
  // active フラグはアンマウント後や依存値（URL・キー等）変更後に古い結果で setSnapshot しないためのガード。
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const builtInModels = config.models ?? [];

    void discoverProviderModels({
      baseUrl,
      apiKey,
      staticModels: builtInModels,
      signal: controller.signal,
      protocol,
      ...(config.uiGroup === 'custom' ? { maxRedirects: 0 } : {}),
    }).then((models) => {
      if (active) {
        setSnapshot({
          models: models ?? builtInModels,
          source: models ? 'provider' : 'fallback',
        });
      }
    });

    return () => {
      active = false;
      controller.abort();
    };
  }, [apiKey, baseUrl, config.models, config.uiGroup, protocol]);

  if (!snapshot) {
    return (
      <Box marginTop={1} flexDirection="column">
        <Text color={theme.text.secondary}>
          {t('Loading models from provider…')}
        </Text>
        <Box marginTop={1}>
          <Text color={theme.text.secondary}>{t('Esc to go back')}</Text>
        </Box>
      </Box>
    );
  }

  return (
    <ModelIdsStep
      config={config}
      flow={flow}
      models={snapshot.models}
      recommendationSource={snapshot.source}
      syncChangesToFlow={false}
    />
  );
}

// ---------------------------------------------------------------------------
// Step: Advanced config
// ---------------------------------------------------------------------------
// ステップ: 高度な設定

// 【補足】thinking・マルチモーダル入力・コンテキストウィンドウ長を設定する画面。フォーカス移動・チェック反転・Enter は
// 下の ProviderSetupSteps 本体の useKeypress が処理し、この画面自身はコンテキストウィンドウ欄の TextInput だけが入力を受ける。行番号は useProviderSetupFlow.ts の advancedOptionCount /
// toggleFocusedAdvancedOption と対応している。
function AdvancedConfigStep({
  flow,
}: {
  flow: ProviderSetupFlow;
}): React.JSX.Element {
  const {
    focusedConfigIndex,
    thinkingEnabled,
    modalityEnabled,
    modalityImage,
    modalityVideo,
    modalityAudio,
    modalityPdf,
    contextWindowSize,
  } = flow.state;
  const checkmark = (v: boolean) => (v ? ICON.RADIO_FILLED : ICON.CIRCLE_EMPTY);
  const cursor = (index: number) => (focusedConfigIndex === index ? '›' : ' ');

  // 【補足】コンテキストウィンドウ欄の行番号。マルチモーダルの 4 行（2〜5）が表示されるかどうかで変わる。
  const ctxIdx = modalityEnabled ? 6 : 2;

  return (
    <Box marginTop={1} flexDirection="column">
      <Box marginTop={1}>
        <Text color={theme.text.primary}>
          {t('Optional: configure advanced generation settings.')}
        </Text>
      </Box>
      <Box marginTop={1} marginLeft={2}>
        <Text
          color={focusedConfigIndex === 0 ? theme.status.success : undefined}
        >
          {cursor(0)} {checkmark(thinkingEnabled)} {t('Enable thinking')}
        </Text>
      </Box>
      <Box marginTop={0} marginLeft={4}>
        <Text color={theme.text.secondary}>
          {t(
            'Allows the model to perform extended reasoning before responding.',
          )}
        </Text>
      </Box>
      <Box marginTop={1} marginLeft={2}>
        <Text
          color={focusedConfigIndex === 1 ? theme.status.success : undefined}
        >
          {cursor(1)} {checkmark(modalityEnabled)} {t('Enable modality')}
        </Text>
      </Box>
      <Box marginTop={0} marginLeft={4}>
        <Text color={theme.text.secondary}>
          {t('Enables multimodal input capabilities (image, video, etc.).')}
        </Text>
      </Box>
      {modalityEnabled && (
        <Box marginTop={0} marginLeft={6}>
          <Text
            color={focusedConfigIndex === 2 ? theme.status.success : undefined}
          >
            {cursor(2)} {checkmark(modalityImage)} {'Image  '}
          </Text>
          <Text
            color={focusedConfigIndex === 3 ? theme.status.success : undefined}
          >
            {cursor(3)} {checkmark(modalityVideo)} {'Video  '}
          </Text>
          <Text
            color={focusedConfigIndex === 4 ? theme.status.success : undefined}
          >
            {cursor(4)} {checkmark(modalityAudio)} {'Audio  '}
          </Text>
          <Text
            color={focusedConfigIndex === 5 ? theme.status.success : undefined}
          >
            {cursor(5)} {checkmark(modalityPdf)} {'PDF'}
          </Text>
        </Box>
      )}
      <Box marginTop={1} marginLeft={2}>
        <Text
          color={
            focusedConfigIndex === ctxIdx ? theme.status.success : undefined
          }
        >
          {cursor(ctxIdx)} {t('Context window')}:{' '}
        </Text>
        <TextInput
          value={contextWindowSize}
          onChange={flow.changeContextWindowSize}
          placeholder="auto"
          isActive={focusedConfigIndex === ctxIdx}
        />
      </Box>
      <Box marginTop={0} marginLeft={4}>
        <Text color={theme.text.secondary}>
          {t('Max input tokens (leave empty to auto-detect from model name).')}
        </Text>
      </Box>
      <Box marginTop={1}>
        <Text color={theme.text.secondary}>
          {t(
            '↑↓ to navigate, Space to toggle, Enter to continue, Esc to go back',
          )}
        </Text>
      </Box>
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Step: Review JSON
// ---------------------------------------------------------------------------
// ステップ: JSON の確認

// 【補足】settings.json に保存される JSON のプレビュー（API キーやヘッダー値は伏せ字）を表示する。
// 計画作成に失敗した場合は JSON の代わりにエラー文を表示する。Enter で保存（本体の useKeypress → flow.submit()）。
function ReviewStep({ flow }: { flow: ProviderSetupFlow }): React.JSX.Element {
  return (
    <Box marginTop={1} flexDirection="column">
      <Box marginTop={1}>
        <Text color={theme.text.primary}>
          {t('The following JSON will be saved to settings.json:')}
        </Text>
      </Box>
      <Box marginTop={1}>
        {flow.state.previewError ? (
          <Text color={theme.status.error}>{flow.state.previewError}</Text>
        ) : (
          <Text>{flow.state.previewJson}</Text>
        )}
      </Box>
      <Box marginTop={1}>
        <Text color={theme.text.secondary}>
          {t('Enter to save, Esc to go back')}
        </Text>
      </Box>
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Protocol options
// ---------------------------------------------------------------------------
// プロトコルの選択肢

// 【補足】protocol ステップの全選択肢。実際にはプロバイダーの protocolOptions に含まれるものだけを表示する。
const PROTOCOL_ITEMS = [
  {
    key: AuthType.USE_OPENAI,
    title: t('OpenAI-compatible'),
    label: t('OpenAI-compatible'),
    description: t('Standard OpenAI API format (most common)'),
    value: AuthType.USE_OPENAI,
  },
  {
    key: AuthType.USE_ANTHROPIC,
    title: t('Anthropic-compatible'),
    label: t('Anthropic-compatible'),
    description: t('Anthropic Messages API format'),
    value: AuthType.USE_ANTHROPIC,
  },
  {
    key: AuthType.USE_GEMINI,
    title: t('Gemini-compatible'),
    label: t('Gemini-compatible'),
    description: t('Google Gemini API format'),
    value: AuthType.USE_GEMINI,
  },
];

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------
// メインコンポーネント

export interface ProviderSetupStepsProps {
  flow: ProviderSetupFlow;
}

// 【補足】現在のステップに応じて上記の各ステップ画面を出し分ける。プロバイダー未選択・ステップ無しなら何も描画しない。
export function ProviderSetupSteps({
  flow,
}: ProviderSetupStepsProps): React.JSX.Element | null {
  const { provider, step } = flow.state;

  // Keyboard handling for steps that need it (advancedConfig, review)
  // キー操作が必要なステップ（advancedConfig, review）のキーボード処理
  useKeypress(
    (key) => {
      if (step === 'advancedConfig') {
        // The context-window row has an embedded TextInput that's conditionally
        // active. Restrict the focus-row navigation to unambiguous shortcuts —
        // arrow keys and the readline-style Ctrl+P/Ctrl+N — so typing a letter
        // into the context-window field never simultaneously moves the focus.
        //
        // 日本語
        // コンテキストウィンドウの行には条件付きで有効になる TextInput が埋め込まれている。フォーカス行の移動は
        // 紛れのないショートカット（矢印キーと readline 風の Ctrl+P / Ctrl+N）に限定し、コンテキストウィンドウ欄に
        // 文字を入力したときに同時にフォーカスが動いてしまうことがないようにする。
        const isFocusUp = key.name === 'up' || (key.ctrl && key.name === 'p');
        const isFocusDown =
          key.name === 'down' || (key.ctrl && key.name === 'n');
        if (isFocusUp) {
          flow.moveAdvancedFocusUp();
          return;
        }
        if (isFocusDown) {
          flow.moveAdvancedFocusDown();
          return;
        }
        if (key.name === 'space') {
          flow.toggleFocusedAdvancedOption();
          return;
        }
        if (key.name === 'return') {
          flow.submitAdvancedConfig();
          return;
        }
      }

      if (step === 'review' && key.name === 'return') {
        flow.submit();
      }
    },
    { isActive: step === 'advancedConfig' || step === 'review' },
  );

  // 【補足】useKeypress などのフック呼び出しは、この早期 return より前に置く必要がある
  // （React のフックは毎レンダー同じ順序・回数で呼ばれなければならないため）。
  if (!provider || !step) return null;

  switch (step) {
    // 【補足】protocol: プロバイダーが許すプロトコルだけを選択肢にし、現在の選択位置を初期カーソルにする。
    case 'protocol': {
      const protocolOpts = provider.protocolOptions ?? [provider.protocol];
      const items = PROTOCOL_ITEMS.filter((p) =>
        protocolOpts.includes(p.value as AuthType),
      );
      return (
        <>
          <Box marginTop={1}>
            <DescriptiveRadioButtonSelect
              items={items}
              initialIndex={Math.max(
                0,
                items.findIndex((item) => item.value === flow.state.protocol),
              )}
              onSelect={flow.selectProtocol}
              itemGap={1}
            />
          </Box>
          <NAV_HINT_SELECT />
        </>
      );
    }

    // 【補足】wireApi: OpenAI 互換の通信方式（Chat Completions / Responses）を選ぶ。
    case 'wireApi':
      return (
        <>
          <Box marginTop={1}>
            <DescriptiveRadioButtonSelect
              items={[
                {
                  key: 'chat-completions',
                  title: t('Chat Completions'),
                  description: t('Standard OpenAI API format (most common)'),
                  value: 'chat-completions' as ModelWireApi,
                },
                {
                  key: 'responses',
                  title: t('Responses'),
                  description: t(
                    'OpenAI Responses API — streaming reasoning + tool use',
                  ),
                  value: 'responses' as ModelWireApi,
                },
              ]}
              initialIndex={flow.state.wireApi === 'responses' ? 1 : 0}
              onSelect={flow.selectWireApi}
              itemGap={1}
            />
          </Box>
          <NAV_HINT_SELECT />
        </>
      );

    case 'baseUrl':
      if (Array.isArray(provider.baseUrl)) {
        return <BaseUrlSelectStep config={provider} flow={flow} />;
      }
      return (
        <BaseUrlInputStep
          flow={flow}
          documentationUrl={resolveDocumentationUrl(
            provider,
            flow.state.baseUrl,
          )}
        />
      );

    case 'apiKey':
      return <ApiKeyStep config={provider} flow={flow} />;

    // 【補足】models: プロバイダーがモデル探索に対応しているか、OpenAI / Anthropic 互換のカスタムプロバイダーなら
    // API から一覧を取得する画面を、それ以外は組み込み一覧（または手入力）の画面を出す。
    case 'models':
      if (
        provider.supportsModelDiscovery ||
        (provider.uiGroup === 'custom' &&
          [AuthType.USE_OPENAI, AuthType.USE_ANTHROPIC].includes(
            flow.state.protocol,
          ))
      ) {
        return <DiscoveringModelIdsStep config={provider} flow={flow} />;
      }
      return <ModelIdsStep config={provider} flow={flow} />;

    case 'advancedConfig':
      return <AdvancedConfigStep flow={flow} />;

    case 'review':
      return <ReviewStep flow={flow} />;

    default:
      return null;
  }
}
