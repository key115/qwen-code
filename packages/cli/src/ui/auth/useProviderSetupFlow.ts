/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロバイダー接続ウィザード（/auth → プロバイダー選択後の入力画面）の状態と操作を
// 管理する React カスタムフック useProviderSetupFlow() を提供する。描画は持たない（ロジック専用）。
// - 呼び出し元: ./AuthDialog.tsx（Ink UI）。描画は ./ProviderSetupSteps.tsx が flow を受け取って行う。
//   OpenTUI 版（packages/cli/src/ui/opentui/dialogs-auth.tsx）もこのフックを使い、描画だけを独自に実装している。
// - ステップ構成はプロバイダー定義（ProviderConfig）で決まる設定駆動（config-driven）方式。
//   表示するステップは core の shouldShowStep()（packages/core/src/providers/provider-config.ts）が判定する。
// - 完了時は onSubmit（useAuth.ts の handleProviderSubmit）に、プロバイダー定義と入力値（ProviderSetupInputs）を渡す。
// - review ステップでは buildInstallPlan() を試算し、settings.json に書き込まれる JSON をプレビュー表示する。
import { useState, useCallback } from 'react';
import {
  AuthType,
  shouldShowStep,
  resolveBaseUrl,
  getDefaultBaseUrlForProtocol,
  getDefaultModelIds,
  buildInstallPlan,
  getModelsForProviderProtocol,
} from '@qwen-code/qwen-code-core';
import type {
  InputModalities,
  ModelWireApi,
  ModelProvidersConfig,
  ProviderModelConfig,
  ProviderProtocolConfig,
  ProviderConfig,
  ProviderSetupInputs,
} from '@qwen-code/qwen-code-core';
import { preserveModelProviderPlaceholders } from '@qwen-code/qwen-code-core/providers/model-config-serialization.js';
import { t } from '../../i18n/index.js';
import { normalizeModelIds, maskApiKey } from './useAuth.js';

// ---------------------------------------------------------------------------
// Setup step names (generic, config-driven)
// ---------------------------------------------------------------------------
// 設定ステップ名（汎用・設定駆動）

// 【補足】各ステップの意味:
// - protocol: API 形式の選択（OpenAI / Anthropic / Gemini 互換。複数の選択肢があるプロバイダーのみ）
// - wireApi: OpenAI 系の通信方式（Chat Completions か Responses API か）
// - baseUrl: エンドポイント URL（候補から選択、または自由入力）
// - apiKey: API キー入力
// - models: 使うモデル ID の入力・選択
// - advancedConfig: thinking（推論モード）、マルチモーダル入力、コンテキストウィンドウ長
// - review: 保存される JSON の確認
export type SetupStep =
  | 'protocol'
  | 'wireApi'
  | 'baseUrl'
  | 'apiKey'
  | 'models'
  | 'advancedConfig'
  | 'review';

const STEP_ORDER: SetupStep[] = [
  'protocol',
  'wireApi',
  'baseUrl',
  'apiKey',
  'models',
  'advancedConfig',
  'review',
];

// 【補足】STEP_ORDER のうち、このプロバイダー・プロトコルで表示すべきステップだけを順序どおりに返す。
// review は高度な設定を表示するプロバイダー（showAdvancedConfig）だけに出す。
function getVisibleSteps(
  config: ProviderConfig,
  protocol: AuthType,
): SetupStep[] {
  return STEP_ORDER.filter((step) => {
    if (step === 'review') return config.showAdvancedConfig === true;
    return shouldShowStep(config, step, protocol);
  });
}

// The effective wire route of an OpenAI-family selection: a `responses` API
// rides the Responses wire even though the provider bucket stays `openai`.
// OpenAI 系の選択における実際の通信ルート: プロバイダーの区分（bucket）は `openai` のままでも、
// `responses` API を選んだ場合は Responses の通信方式（wire）を使う。
// 【補足】ウィザード内部では protocol を USE_OPENAI に統一し、Responses かどうかは wireApi で持つ。
// 既定のベース URL など「実際の通信先」に依存する値を求めるときだけ、この関数で USE_OPENAI_RESPONSES に戻す。
const routeProtocol = (proto: AuthType, wireApi: ModelWireApi): AuthType =>
  wireApi === 'responses' ? AuthType.USE_OPENAI_RESPONSES : proto;

// ---------------------------------------------------------------------------
// State type
// ---------------------------------------------------------------------------
// 状態の型

// 【補足】ウィザードの UI 状態のスナップショット。ProviderSetupSteps.tsx や AuthDialog.tsx（タイトル表示）が読む。
// 入力欄の値は文字列のまま保持し（modelIds はカンマ区切り、contextWindowSize は数字文字列）、
// 送信時に buildCurrentInputs() で ProviderSetupInputs に変換する。
export interface ProviderSetupState {
  provider: ProviderConfig | null;
  step: SetupStep | null;
  stepIndex: number;
  totalSteps: number;

  // Protocol (for custom provider)
  // プロトコル（カスタムプロバイダー用）
  protocol: AuthType;
  wireApi: ModelWireApi;

  // BaseUrl
  // ベース URL
  // 【補足】baseUrlPlaceholder: 空欄で送信した場合に使われる既定 URL。baseUrlOptionIndex: 候補選択時のカーソル位置。
  baseUrl: string;
  baseUrlPlaceholder: string;
  baseUrlOptionIndex: number;
  baseUrlError: string | null;

  // API Key
  // API キー
  apiKey: string;
  apiKeyError: string | null;

  // Model IDs
  // モデル ID
  // 【補足】modelIds: 入力欄のカンマ区切り文字列。explicitModelIds: ユーザーが明示的に選んだ（保存済み・入力した）ID。
  // 既定のモデル ID と区別するために別管理している（ProviderSetupSteps.tsx の ModelIdsStep で初期表示の判定に使う）。
  modelIds: string;
  explicitModelIds: string[];
  modelIdsError: string | null;

  // Advanced config
  // 高度な設定
  // 【補足】focusedConfigIndex: 高度な設定画面で現在フォーカスしている行の番号。
  thinkingEnabled: boolean;
  modalityEnabled: boolean;
  modalityImage: boolean;
  modalityVideo: boolean;
  modalityAudio: boolean;
  modalityPdf: boolean;
  contextWindowSize: string;
  focusedConfigIndex: number;

  // Preview
  // プレビュー
  previewJson: string;
  // The planner's refusal, shown in place of the JSON. Always set by the
  // hook; optional so hand-built state fixtures keep compiling.
  // プランナー（buildInstallPlan）が拒否した理由。JSON の代わりに表示する。フックは常に設定するが、
  // テストで手作りした状態（fixture）がコンパイルできるよう、型上は省略可能にしている。
  previewError?: string;
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------
// フック本体

// 【補足】引数:
// - onSubmit: 最終送信時に呼ぶ保存処理（useAuth.ts の handleProviderSubmit）
// - modelProviders / providerProtocol: 保存済みのモデルプロバイダー設定（環境変数展開済みの merged 設定）とプロトコル対応表
// - selection: 現在選択中のモデル。Parameters<typeof buildInstallPlan>[3] は「buildInstallPlan の第 4 引数の型」を
//   関数シグネチャから取り出す書き方（型を重複定義しないため）
// - rawModelProviders: 環境変数展開前の生の設定。プレビューで `${TOKEN}` 形式の参照を復元するのに使う
// 戻り値: state と、各ステップの操作関数群。型は末尾の ProviderSetupFlow として公開される。
export function useProviderSetupFlow(
  onSubmit: (
    config: ProviderConfig,
    inputs: ProviderSetupInputs,
  ) => Promise<void>,
  modelProviders?: ModelProvidersConfig,
  providerProtocol?: ProviderProtocolConfig,
  selection?: Parameters<typeof buildInstallPlan>[3],
  rawModelProviders?: ModelProvidersConfig,
) {
  const [provider, setProvider] = useState<ProviderConfig | null>(null);
  const [visibleSteps, setVisibleSteps] = useState<SetupStep[]>([]);
  const [stepIndex, setStepIndex] = useState(0);

  const [protocol, setProtocol] = useState<AuthType>(AuthType.USE_OPENAI);
  const [wireApi, setWireApi] = useState<ModelWireApi>('chat-completions');
  const [baseUrl, setBaseUrl] = useState('');
  const [baseUrlPlaceholder, setBaseUrlPlaceholder] = useState('');
  const [baseUrlOptionIndex, setBaseUrlOptionIndex] = useState(0);
  const [baseUrlError, setBaseUrlError] = useState<string | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [apiKeyError, setApiKeyError] = useState<string | null>(null);
  const [modelIds, setModelIds] = useState('');
  const [explicitModelIds, setExplicitModelIds] = useState<string[]>([]);
  const [modelIdsError, setModelIdsError] = useState<string | null>(null);
  const [thinkingEnabled, setThinkingEnabled] = useState(false);
  const [modalityEnabled, setModalityEnabled] = useState(false);
  const [modalityImage, setModalityImage] = useState(true);
  const [modalityVideo, setModalityVideo] = useState(true);
  const [modalityAudio, setModalityAudio] = useState(false);
  const [modalityPdf, setModalityPdf] = useState(false);
  const [contextWindowSize, setContextWindowSize] = useState('');
  const [focusedConfigIndex, setFocusedConfigIndex] = useState(0);

  // 【補足】ウィザード開始前（visibleSteps が空）は null。
  const currentStep = visibleSteps[stepIndex] ?? null;

  // -- Lifecycle ------------------------------------------------------------
  // -- ライフサイクル --
  // 【補足】start: ウィザードを開始し、すべての入力状態を初期化する。AuthDialog.tsx からプロバイダー選択時に呼ばれる。
  // - initialProtocol: 保存済みのプロトコル（なければプロバイダー既定）。USE_OPENAI_RESPONSES は
  //   protocol=USE_OPENAI + wireApi='responses' に分解して保持する。
  // - existingEnv: settings.json の env。プロバイダーの envKey（API キーを保存する環境変数名）で既存キーを引き、初期値にする。
  //   envKey はプロトコルや URL によって変わる場合があるため関数のこともある。
  // - existingModelIds: 保存済みのモデル ID。既定 ID と合わせ、Set で重複を除いて入力欄の初期値にする。

  const start = useCallback(
    (
      config: ProviderConfig,
      initialProtocol?: AuthType,
      existingEnv?: Record<string, string>,
      existingModelIds?: string[],
    ) => {
      setProvider(config);
      const initial = initialProtocol ?? config.protocol;
      const proto =
        initial === AuthType.USE_OPENAI_RESPONSES
          ? AuthType.USE_OPENAI
          : initial;
      const steps = getVisibleSteps(config, proto);
      setVisibleSteps(steps);
      setStepIndex(0);

      setProtocol(proto);
      setWireApi(
        initial === AuthType.USE_OPENAI_RESPONSES
          ? 'responses'
          : 'chat-completions',
      );
      // For presets the baseUrl is fixed (string) or selected from options;
      // for the custom provider it's empty and the placeholder hints at the
      // default endpoint for the effective route.
      // プリセットのプロバイダーではベース URL は固定（文字列）か、候補から選ぶ。カスタムプロバイダーでは空で、
      // プレースホルダーに実際のルートの既定エンドポイントを示す。
      const resolved = resolveBaseUrl(config);
      setBaseUrl(resolved);
      setBaseUrlPlaceholder(
        resolved ? '' : getDefaultBaseUrlForProtocol(initial),
      );
      setBaseUrlOptionIndex(0);
      setBaseUrlError(null);

      let prefillKey = '';
      if (existingEnv) {
        const envKeyName =
          typeof config.envKey === 'function'
            ? config.envKey(proto, resolved)
            : config.envKey;
        prefillKey = existingEnv[envKeyName] ?? '';
      }
      setApiKey(prefillKey);

      setApiKeyError(null);
      // Keep saved choices distinguishable from defaults when discovery omits an ID.
      // モデル探索（discovery）の結果からある ID が欠けていても、保存済みの選択を既定値と区別できるようにしておく。
      const defaultIds = getDefaultModelIds(config);
      const customIds = existingModelIds ?? [];
      setExplicitModelIds(customIds);
      setModelIds([...new Set([...defaultIds, ...customIds])].join(', '));
      setModelIdsError(null);
      setThinkingEnabled(false);
      setModalityEnabled(false);
      setModalityImage(true);
      setModalityVideo(true);
      setModalityAudio(false);
      setModalityPdf(false);
      setContextWindowSize('');
      setFocusedConfigIndex(0);
    },
    [],
  );

  // 【補足】reset: ウィザードを未開始状態に戻す（入力値は残るが、次の start() で初期化される）。
  // goBack: 1 ステップ戻る。先頭ステップなら reset して false を返し、呼び出し元（AuthDialog.tsx）にビューの戻りを任せる。
  // goNext: 次のステップへ（最後のステップを超えない）。
  const reset = useCallback(() => {
    setProvider(null);
    setVisibleSteps([]);
    setStepIndex(0);
  }, []);

  const goBack = useCallback((): boolean => {
    if (stepIndex > 0) {
      setStepIndex((i) => i - 1);
      return true;
    }
    reset();
    return false;
  }, [stepIndex, reset]);

  const goNext = useCallback(() => {
    setStepIndex((i) => Math.min(i + 1, visibleSteps.length - 1));
  }, [visibleSteps]);

  // -- Step handlers --------------------------------------------------------
  // -- 各ステップのハンドラー --
  // 【補足】selectProtocol: プロトコル選択。プロトコルが変われば wireApi を既定に戻し（同じなら維持）、
  // 表示ステップを再計算する。ベース URL と API キーは空にする（【推測】前のプロトコル用の値を流用させないため）。

  const selectProtocol = useCallback(
    (selectedProtocol: AuthType) => {
      const proto =
        selectedProtocol === AuthType.USE_OPENAI_RESPONSES
          ? AuthType.USE_OPENAI
          : selectedProtocol;
      const nextWireApi: ModelWireApi =
        selectedProtocol === AuthType.USE_OPENAI_RESPONSES
          ? 'responses'
          : proto === protocol
            ? wireApi
            : 'chat-completions';
      setProtocol(proto);
      setWireApi(nextWireApi);
      if (provider) setVisibleSteps(getVisibleSteps(provider, proto));
      // Clear baseUrl so the user types fresh; show the default endpoint of
      // the effective route as a placeholder (used if they submit blank).
      // ユーザーが新たに入力できるようベース URL を空にし、実際のルートの既定エンドポイントをプレースホルダーとして
      // 表示する（空のまま送信した場合はこの値が使われる）。
      setBaseUrl('');
      setBaseUrlPlaceholder(
        getDefaultBaseUrlForProtocol(routeProtocol(proto, nextWireApi)),
      );
      setApiKey('');
      setApiKeyError(null);
      goNext();
    },
    [goNext, provider, protocol, wireApi],
  );

  // 【補足】selectWireApi: 通信方式の選択。ベース URL が直前の既定値のまま（ユーザーが変更していない）なら、
  // 新しい方式の既定値に追随させる。
  const selectWireApi = useCallback(
    (selectedApi: ModelWireApi) => {
      setWireApi(selectedApi);
      const nextPlaceholder = getDefaultBaseUrlForProtocol(
        routeProtocol(protocol, selectedApi),
      );
      if (baseUrl === baseUrlPlaceholder) setBaseUrl(nextPlaceholder);
      setBaseUrlPlaceholder(nextPlaceholder);
      goNext();
    },
    [goNext, protocol, baseUrl, baseUrlPlaceholder],
  );

  const selectBaseUrl = useCallback(
    (selectedUrl: string) => {
      setBaseUrl(selectedUrl);
      setBaseUrlError(null);
      goNext();
    },
    [goNext],
  );

  // 【補足】submitBaseUrl: 自由入力したベース URL を検証して次へ進む。成功なら true、検証エラーなら false。
  // 1. 空欄ならプレースホルダーの既定値を使う。両方空ならエラー。
  // 2. http:// または https:// で始まらなければエラー（大文字小文字を区別しない正規表現 /i）。
  // 3. 空欄から既定値を採用した場合は、その値を状態にも書き戻す。
  const submitBaseUrl = useCallback(
    (valueOverride?: string): boolean => {
      // The caller's live field text, when it has one: a keystroke burst can leave
      // `baseUrl` a whole batch behind.
      // 呼び出し元が入力欄の最新テキストを持っていればそれを使う。キー入力がまとめて届くと、
      // `baseUrl` の状態が 1 バッチ分古いままのことがあるため。
      const current = valueOverride ?? baseUrl;
      // Empty input falls back to the placeholder default so the visible hint
      // matches what gets written.
      // 空入力はプレースホルダーの既定値にフォールバックし、画面に見えているヒントと実際に書き込まれる値を一致させる。
      const effective = current.trim() || baseUrlPlaceholder.trim();
      if (!effective) {
        setBaseUrlError(t('Base URL cannot be empty.'));
        return false;
      }
      if (!/^https?:\/\//i.test(effective)) {
        setBaseUrlError(t('Base URL must start with http:// or https://.'));
        return false;
      }
      if (!current.trim()) {
        setBaseUrl(effective);
      }
      setBaseUrlError(null);
      goNext();
      return true;
    },
    [baseUrl, baseUrlPlaceholder, goNext],
  );

  const changeBaseUrl = useCallback((value: string) => {
    setBaseUrl(value);
    setBaseUrlError(null);
  }, []);

  const changeApiKey = useCallback((value: string) => {
    setApiKey(value);
    setApiKeyError(null);
  }, []);

  // Shared by the preview and submission so the persisted model shape agrees.
  // プレビューと送信の両方で共有し、保存されるモデルの形を一致させる。
  // 【補足】画面の文字列状態を ProviderSetupInputs に変換する。
  // - protocol はプロトコル選択肢を持つプロバイダーのときだけ含める（それ以外はプロバイダー既定）。
  // - wireApi は wireApi ステップが表示される場合のみ含める（条件付きスプレッド `...(cond ? {...} : {})`）。
  // - マルチモーダルは無効な項目を undefined にして JSON から省かれるようにする（`x || undefined`）。
  // - 高度な設定が一つも指定されていなければ advancedConfig 自体を省略する。
  // - overrides で最新の入力値（キー入力直後でまだ状態に反映されていない値）を上書きできる。
  const buildCurrentInputs = useCallback(
    (overrides?: Partial<ProviderSetupInputs>): ProviderSetupInputs => {
      const multimodal: InputModalities | undefined = modalityEnabled
        ? {
            image: modalityImage || undefined,
            video: modalityVideo || undefined,
            audio: modalityAudio || undefined,
            pdf: modalityPdf || undefined,
          }
        : undefined;
      const ctxSize = parseInt(contextWindowSize, 10);
      // TODO: add maxTokens input field — type and buildInstallPlan support it but UI is deferred
      // TODO: maxTokens の入力欄を追加する。型と buildInstallPlan は対応済みだが UI は後回しにしている。
      const hasAdvanced = thinkingEnabled || modalityEnabled || ctxSize > 0;
      return {
        protocol: provider?.protocolOptions ? protocol : undefined,
        ...(provider && shouldShowStep(provider, 'wireApi', protocol)
          ? { wireApi }
          : {}),
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim(),
        modelIds: normalizeModelIds(modelIds),
        advancedConfig: hasAdvanced
          ? {
              enableThinking: thinkingEnabled || undefined,
              multimodal,
              contextWindowSize: ctxSize > 0 ? ctxSize : undefined,
            }
          : undefined,
        ...overrides,
      };
    },
    [
      provider,
      protocol,
      wireApi,
      baseUrl,
      apiKey,
      modelIds,
      modalityEnabled,
      modalityImage,
      modalityVideo,
      modalityAudio,
      modalityPdf,
      contextWindowSize,
      thinkingEnabled,
    ],
  );

  // 【補足】最後のステップなら onSubmit で保存し、そうでなければ次のステップへ進む。
  // API キーやモデル ID が最終ステップになるプロバイダー（review なし）では、そのステップの Enter で保存まで行われる。
  const submitOrNext = useCallback(
    (overrides?: Partial<ProviderSetupInputs>) => {
      if (stepIndex >= visibleSteps.length - 1) {
        if (provider) void onSubmit(provider, buildCurrentInputs(overrides));
      } else {
        goNext();
      }
    },
    [stepIndex, visibleSteps, provider, onSubmit, buildCurrentInputs, goNext],
  );

  // 【補足】API キーの検証と送信。空ならエラー、プロバイダー固有の検証関数（validateApiKey）があれば実行し、
  // 返ってきたエラーキーを翻訳して表示する。成功時は前後空白を除いた値で次へ（または保存）。
  const submitApiKey = useCallback(
    (keyOverride?: string): boolean => {
      const trimmed = (keyOverride ?? apiKey).trim();
      if (!trimmed) {
        setApiKeyError(t('API key cannot be empty.'));
        return false;
      }
      if (provider?.validateApiKey) {
        const err = provider.validateApiKey(trimmed, baseUrl);
        if (err) {
          setApiKeyError(t(err));
          return false;
        }
      }
      setApiKeyError(null);
      setApiKey(trimmed);
      submitOrNext({ apiKey: trimmed });
      return true;
    },
    [apiKey, provider, baseUrl, submitOrNext],
  );

  // 【補足】ベース URL 候補のカーソル移動時に位置を記憶する（戻ってきたときの初期位置に使う）。
  const highlightBaseUrl = useCallback(
    (url: string) => {
      if (provider && Array.isArray(provider.baseUrl)) {
        const idx = provider.baseUrl.findIndex((o) => o.url === url);
        setBaseUrlOptionIndex(idx >= 0 ? idx : 0);
      }
    },
    [provider],
  );

  // 【補足】モデル ID の入力変更。入力内容をユーザーの明示的な選択（explicitModelIds）としても記録する。
  const changeModelIds = useCallback((value: string) => {
    setModelIds(value);
    setExplicitModelIds(normalizeModelIds(value));
    setModelIdsError(null);
  }, []);

  const clearModelIdsError = useCallback(() => {
    setModelIdsError(null);
  }, []);

  // 【補足】モデル ID の送信。overrides.modelIds（推奨モデルのチェック結果とマージ済み）があれば優先する。
  // 正規化して空ならエラー。成功時は正規化後の文字列で状態を更新して次へ（または保存）。
  const submitModelIds = useCallback(
    (overrides?: Partial<ProviderSetupInputs>): boolean => {
      const normalized = overrides?.modelIds ?? normalizeModelIds(modelIds);
      if (normalized.length === 0) {
        setModelIdsError(t('Model IDs cannot be empty.'));
        return false;
      }
      setModelIds(normalized.join(', '));
      setExplicitModelIds(normalized);
      setModelIdsError(null);
      submitOrNext({ ...overrides, modelIds: normalized });
      return true;
    },
    [modelIds, submitOrNext],
  );

  // 【補足】高度な設定画面の行数。行番号の対応（ProviderSetupSteps.tsx の AdvancedConfigStep と一致させる必要がある）:
  // 0: thinking、1: マルチモーダル有効化、2〜5: Image / Video / Audio / PDF（マルチモーダル有効時のみ）、
  // 最後の行（有効時 6、無効時 2）: コンテキストウィンドウ長の入力欄。
  const advancedOptionCount = modalityEnabled ? 7 : 3;

  // 【補足】上下移動は端で反対側に回り込む（ラップアラウンド）。
  const moveAdvancedFocusUp = useCallback(() => {
    setFocusedConfigIndex((v) => (v <= 0 ? advancedOptionCount - 1 : v - 1));
  }, [advancedOptionCount]);

  const moveAdvancedFocusDown = useCallback(() => {
    setFocusedConfigIndex((v) => (v >= advancedOptionCount - 1 ? 0 : v + 1));
  }, [advancedOptionCount]);

  // 【補足】フォーカス中の行のチェックを反転する（Space キー）。
  // 【注意】マルチモーダル無効時は行 2 がコンテキストウィンドウ欄だが、ここでは case 2 として非表示の
  // modalityImage が反転される。マルチモーダル無効中は multimodal 自体が送信されないため、再度有効化するまで影響は出ない。
  const toggleFocusedAdvancedOption = useCallback(() => {
    switch (focusedConfigIndex) {
      case 0:
        setThinkingEnabled((v) => !v);
        break;
      case 1:
        setModalityEnabled((v) => !v);
        break;
      case 2:
        setModalityImage((v) => !v);
        break;
      case 3:
        setModalityVideo((v) => !v);
        break;
      case 4:
        setModalityAudio((v) => !v);
        break;
      case 5:
        setModalityPdf((v) => !v);
        break;
      default:
        break;
    }
  }, [focusedConfigIndex]);

  const submitAdvancedConfig = useCallback(() => {
    goNext();
  }, [goNext]);

  // -- Final submit ---------------------------------------------------------
  // -- 最終送信 --
  // 【補足】changeContextWindowSize は数字以外を除去して保持する（正規表現 /[^0-9]/g で全置換）。
  // submit は review ステップの Enter から呼ばれ、現在の入力で onSubmit を実行する。

  const changeContextWindowSize = useCallback((value: string) => {
    setContextWindowSize(value.replace(/[^0-9]/g, ''));
  }, []);

  const submit = useCallback(() => {
    if (provider) void onSubmit(provider, buildCurrentInputs());
  }, [provider, onSubmit, buildCurrentInputs]);

  // Display copy only: preserved models come from the env-resolved merged
  // settings, so a stored `${TOKEN}` reference reaches the hook as the real
  // secret — in any string field, not just `customHeaders`. Render the form
  // the writer persists (placeholders restored from the raw file), then mask
  // whatever header value is still a literal; `submit` builds its own plan
  // from the raw inputs.
  //
  // 日本語
  // ここは表示用のコピー専用。引き継がれるモデル設定は環境変数展開済みの merged 設定から来るため、保存されている
  // `${TOKEN}` 形式の参照は、`customHeaders` に限らずどの文字列フィールドでも、実際の秘密値としてこのフックに届く。
  // そこで、書き込み処理が保存する形（生ファイルからプレースホルダーを復元したもの）で表示し、その上でまだ
  // リテラル値のままのヘッダー値を伏せ字にする。`submit` は生の入力から独自に計画を作る（この表示用処理の影響を受けない）。
  // 【補足】holdsReference: 値が `${...}` 形式の環境変数参照を含むか。参照ならそのまま表示しても秘密は漏れない。
  // maskCustomHeaders: カスタム HTTP ヘッダーのうち参照でない値を '***' に置き換える。
  // previewModels: 生設定があれば preserveModelProviderPlaceholders() で参照を復元してからマスクする。
  const holdsReference = (value: unknown) =>
    typeof value === 'string' && /\$\{[^}]+\}/.test(value);
  const maskCustomHeaders = (
    model: ProviderModelConfig,
  ): ProviderModelConfig => {
    const headers = model.generationConfig?.customHeaders;
    if (!headers) return model;
    return {
      ...model,
      generationConfig: {
        ...model.generationConfig,
        customHeaders: Object.fromEntries(
          Object.entries(headers).map(([name, value]) => [
            name,
            holdsReference(value) ? value : '***',
          ]),
        ),
      },
    };
  };
  const previewModels = (patch: {
    authType: AuthType;
    models: ProviderModelConfig[];
  }): ProviderModelConfig[] =>
    (rawModelProviders && modelProviders
      ? preserveModelProviderPlaceholders(
          patch.models,
          patch.authType,
          modelProviders,
          rawModelProviders,
          providerProtocol,
        )
      : patch.models
    ).map(maskCustomHeaders);

  // Computed during render on the review step, so it must stay total:
  // buildInstallPlan refuses reachable inputs (e.g. two same-endpoint models
  // holding different credential references) and that refusal is surfaced
  // as `previewError` instead of escaping into React and unmounting the CLI.
  //
  // 日本語
  // review ステップではレンダー中に計算されるため、どんな入力でも例外を投げない（全域関数: total）必要がある。
  // buildInstallPlan は実際に到達し得る入力（例: 同じエンドポイントの 2 つのモデルが異なる認証情報の参照を持つ）を
  // 拒否することがあり、その拒否は React に例外として伝播して CLI 全体をアンマウントさせる代わりに、`previewError` として表示する。
  // 【補足】プレビューでは API キーを maskApiKey() で伏せ字にしてから計画を作り、settings.json に書かれる
  // env / modelProviders / security.auth.selectedType / model の各セクションを 2 スペースインデントの JSON にする。
  const buildPreview = (): { json: string; error: string } => {
    if (!provider) return { json: '', error: '' };
    try {
      const inputs = buildCurrentInputs();
      const plan = buildInstallPlan(
        provider,
        { ...inputs, apiKey: maskApiKey(inputs.apiKey) },
        getModelsForProviderProtocol(
          modelProviders,
          inputs.protocol ?? provider.protocol,
          providerProtocol,
        ),
        selection,
      );
      return {
        json: JSON.stringify(
          {
            env: plan.env,
            modelProviders: Object.fromEntries(
              (plan.modelProviders ?? []).map((patch) => [
                patch.authType,
                previewModels(patch),
              ]),
            ),
            security: { auth: { selectedType: plan.authType } },
            model: {
              name: plan.modelSelection?.modelId,
              baseUrl: plan.modelSelection?.baseUrl ?? '',
            },
          },
          null,
          2,
        ),
        error: '',
      };
    } catch (error) {
      return {
        json: '',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  // 【補足】review ステップ以外では計算コストを避け、空のプレビューにする。
  const preview =
    currentStep === 'review' ? buildPreview() : { json: '', error: '' };

  // -- State ----------------------------------------------------------------
  // -- 状態の組み立て --

  const state: ProviderSetupState = {
    provider,
    step: currentStep,
    stepIndex: stepIndex + 1, // 1-based for display （表示用に 1 始まりにする）
    totalSteps: visibleSteps.length,
    protocol,
    wireApi,
    baseUrl,
    baseUrlPlaceholder,
    baseUrlOptionIndex,
    baseUrlError,
    apiKey,
    apiKeyError,
    modelIds,
    explicitModelIds,
    modelIdsError,
    thinkingEnabled,
    modalityEnabled,
    modalityImage,
    modalityVideo,
    modalityAudio,
    modalityPdf,
    contextWindowSize,
    focusedConfigIndex,
    previewJson: preview.json,
    previewError: preview.error,
  };

  return {
    state,
    start,
    reset,
    goBack,
    selectProtocol,
    selectWireApi,
    selectBaseUrl,
    highlightBaseUrl,
    submitBaseUrl,
    changeBaseUrl,
    changeApiKey,
    submitApiKey,
    changeModelIds,
    clearModelIdsError,
    submitModelIds,
    advancedOptionCount,
    moveAdvancedFocusUp,
    moveAdvancedFocusDown,
    toggleFocusedAdvancedOption,
    changeContextWindowSize,
    submitAdvancedConfig,
    submit,
  };
}

// 【補足】フックの戻り値の型をそのまま公開型にする（ReturnType で推論結果から型を取り出す）。
// ProviderSetupSteps.tsx などが props の型として使う。
export type ProviderSetupFlow = ReturnType<typeof useProviderSetupFlow>;
