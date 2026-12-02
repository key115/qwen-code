/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /auth コマンドや初回起動時に表示される「プロバイダーへの接続」ダイアログ（Ink UI）。
// 階層型メニューで接続先を選ばせ、選んだ方式に応じて次の画面へ進む:
// - Qwen 購読 → ./SubscriptionDialog.tsx（OAuth デバイス認可でサインイン）
// - QwenCloud / Alibaba ModelStudio / サードパーティ → プロバイダー一覧 → ./ProviderSetupSteps.tsx のウィザード
// - カスタムプロバイダー → 直接ウィザードへ
// ウィザードの状態は ./useProviderSetupFlow.ts、最終的な設定保存は ./useAuth.ts の handleProviderSubmit /
// handleSubscriptionSubmit（UIActionsContext 経由で受け取る）が担う。
// 描画元: packages/cli/src/ui/components/DialogManager.tsx（認証ダイアログを開いている間）。
import type React from 'react';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { subscriptionModelUnavailable } from '@qwen-code/qwen-code-core/qwen/subscription-models.js';
import { useState, useMemo } from 'react';
import { Box, Text } from 'ink';
import Link from 'ink-link';
import { theme } from '../semantic-colors.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { DescriptiveRadioButtonSelect } from '../components/shared/DescriptiveRadioButtonSelect.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { useUIActions } from '../contexts/UIActionsContext.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { useSettings } from '../contexts/SettingsContext.js';
import { t } from '../../i18n/index.js';
import { getRawModelProviders } from '../../config/loadedSettingsAdapter.js';
import {
  findProviderById,
  QWENCLOUD_PROVIDERS,
  ALIBABA_PROVIDERS,
  THIRD_PARTY_PROVIDERS,
} from '@qwen-code/qwen-code-core/providers/all-providers.js';
import { customProvider } from '@qwen-code/qwen-code-core/providers/presets/custom-provider.js';
import { findExistingProviderModels } from '@qwen-code/qwen-code-core/providers/provider-config.js';
import type { ProviderConfig } from '@qwen-code/qwen-code-core/providers/types.js';
import { useProviderSetupFlow } from './useProviderSetupFlow.js';
import { ProviderSetupSteps } from './ProviderSetupSteps.js';
import { SubscriptionDialog } from './SubscriptionDialog.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
// 型定義（タイプ）

// 【補足】現在表示中の画面（ビュー）。文字列リテラルのユニオン型で画面の種類を列挙している。
type ViewLevel =
  | 'subscription'
  | 'main'
  | 'qwencloud-select'
  | 'alibaba-select'
  | 'thirdparty-select'
  | 'provider-setup';

// 【補足】トップメニューの選択肢の値。
type MainOption =
  | 'QWEN_SUBSCRIPTION'
  | 'QWENCLOUD'
  | 'ALIBABA_MODELSTUDIO'
  | 'THIRD_PARTY_PROVIDERS'
  | 'CUSTOM_PROVIDER';

// ---------------------------------------------------------------------------
// Static data
// ---------------------------------------------------------------------------
// 静的なデータ

// 【補足】トップメニューのうち、固定の 4 項目。Qwen 購読の項目はコンポーネント内で先頭に追加される（mainItems）。
// 【注意】t() はモジュール読み込み時に 1 度だけ評価されるため、ここでの翻訳文字列は読み込み時点の言語で固定される。
// 【推測】実行中に言語を切り替えても、この 4 項目の表示は即座には変わらない可能性がある。
const MAIN_ITEMS = [
  {
    key: 'QWENCLOUD',
    title: t('QwenCloud'),
    label: t('QwenCloud'),
    description: t(
      'Official recommended setup: Token Plan or Standard API Key',
    ),
    value: 'QWENCLOUD' as MainOption,
  },
  {
    key: 'ALIBABA_MODELSTUDIO',
    title: t('Alibaba ModelStudio'),
    label: t('Alibaba ModelStudio'),
    description: t(
      'Official recommended setup: Coding Plan, Token Plan, or Standard API Key',
    ),
    value: 'ALIBABA_MODELSTUDIO' as MainOption,
  },
  {
    key: 'THIRD_PARTY_PROVIDERS',
    title: t('Third-party Providers'),
    label: t('Third-party Providers'),
    description: t('Choose a built-in provider and connect with an API key'),
    value: 'THIRD_PARTY_PROVIDERS' as MainOption,
  },
  {
    key: 'CUSTOM_PROVIDER',
    title: t('Custom Provider'),
    label: t('Custom Provider'),
    description: t(
      'Manually connect a local server, proxy, or unsupported provider',
    ),
    value: 'CUSTOM_PROVIDER' as MainOption,
  },
];

// 【補足】プロバイダー定義（ProviderConfig）をメニュー項目の形に変換する。value にはプロバイダー ID が入る。
function providerToItem(config: ProviderConfig) {
  return {
    key: config.id,
    title: t(config.label),
    label: t(config.label),
    description: t(config.description),
    value: config.id,
  };
}

// ---------------------------------------------------------------------------
// Step label for provider-setup title bar
// ---------------------------------------------------------------------------
// プロバイダー設定ウィザードのタイトルバーに表示するステップ名

// 【補足】ウィザードの現在ステップ（useProviderSetupFlow.ts の state.step）を表示名に変換する。
// baseUrl ステップは、プロバイダー固有の表示名（uiLabels.baseUrlStepTitle）を優先し、
// 候補が複数ある（baseUrl が配列）場合は「Endpoint」、単一入力なら「Base URL」とする。
function getStepLabel(step: string | null, p: ProviderConfig): string {
  if (step === 'protocol') return t('Protocol');
  if (step === 'wireApi') return t('API');
  if (step === 'baseUrl') {
    if (p.uiLabels?.baseUrlStepTitle) return t(p.uiLabels.baseUrlStepTitle);
    return Array.isArray(p.baseUrl) ? t('Endpoint') : t('Base URL');
  }
  if (step === 'apiKey') return t('API Key');
  if (step === 'models') return t('Model IDs');
  if (step === 'advancedConfig') return t('Advanced Config');
  if (step === 'review') return t('Review');
  return '';
}

// ---------------------------------------------------------------------------
// View titles
// ---------------------------------------------------------------------------
// 各ビューのタイトル

// 【補足】値を関数にしているのは、t() を表示のたびに評価して現在の言語を反映させるため（MAIN_ITEMS と対照的）。
// Record<string, () => string> は「キーが文字列、値が文字列を返す関数」のマップ型（Java の Map<String, Supplier<String>> 相当）。
const VIEW_TITLES: Record<string, () => string> = {
  main: () => t('Connect a Provider'),
  'qwencloud-select': () => t('QwenCloud · Access Method'),
  'alibaba-select': () => t('Alibaba ModelStudio · Access Method'),
  'thirdparty-select': () => t('Third-party Providers · Provider'),
};

// ---------------------------------------------------------------------------
// AuthDialog
// ---------------------------------------------------------------------------
// AuthDialog コンポーネント本体

const TERMS_URL =
  'https://qwenlm.github.io/qwen-code-docs/en/users/support/tos-privacy/';

// 【補足】タイトル・説明付きラジオボタン一覧を枠付きで表示する汎用メニュー。<T> は選択値の型パラメータ（ジェネリクス）。
// - isNew が true の項目はタイトルの後ろに「New」を強調表示する。
// - error があれば一覧の下に赤字で表示する。
// - showTerms が true（トップメニュー）なら操作ヒントの代わりに利用規約・プライバシー通知へのリンクを表示する。
// onHighlight はカーソル移動時に呼ばれ、呼び出し側が「最後に選んでいた位置」を記憶するのに使う。
function ProviderMenu<T>({
  title,
  items,
  initialIndex,
  onSelect,
  onHighlight,
  width,
  error,
  showTerms = false,
}: {
  title: string;
  items: Array<{
    key: string;
    title: string;
    description: string;
    value: T;
    isNew?: boolean;
  }>;
  initialIndex: number;
  onSelect: (value: T) => void;
  onHighlight: (value: T) => void;
  width: number;
  error: string | null;
  showTerms?: boolean;
}): React.JSX.Element {
  // 【補足】枠線と左右パディング分（4 文字）を引いた内容幅。区切り線の長さに使う。最小 1。
  const contentWidth = Math.max(1, width - 4);
  const hint = t('Enter to select, ↑↓ to navigate, Esc to go back');
  const termsLabel = `${t('Terms of Services and Privacy Notice')}:`;

  return (
    <Box
      borderStyle="single"
      borderColor={theme.border.default}
      flexDirection="column"
      flexShrink={0}
      padding={1}
      width="100%"
    >
      <Text bold wrap="truncate">
        {title}
      </Text>
      <Box marginTop={1} flexShrink={0}>
        <DescriptiveRadioButtonSelect
          items={items.map((item) => ({
            ...item,
            title: item.isNew ? (
              <Text>
                {item.title} <Text color={theme.text.accent}>New</Text>
              </Text>
            ) : (
              item.title
            ),
          }))}
          initialIndex={initialIndex}
          onSelect={onSelect}
          onHighlight={onHighlight}
          itemGap={1}
          maxItemsToShow={items.length}
        />
      </Box>
      {error && (
        <Box marginTop={1} flexShrink={0}>
          <Text color={theme.status.error}>{error}</Text>
        </Box>
      )}
      {showTerms ? (
        <Box flexDirection="column" flexShrink={0}>
          <Box marginY={1} flexShrink={0}>
            <Text color={theme.border.default}>{'─'.repeat(contentWidth)}</Text>
          </Box>
          <Text>{termsLabel}</Text>
          <Link url={TERMS_URL} fallback={false}>
            <Text color={theme.text.secondary} underline>
              {TERMS_URL}
            </Text>
          </Link>
        </Box>
      ) : (
        <Box marginTop={1} flexShrink={0}>
          <Text color={theme.text.secondary}>{hint}</Text>
        </Box>
      )}
    </Box>
  );
}

// 【補足】props は持たず、必要な状態と操作は React Context（UIState / UIActions / Config / Settings）から取得する。
// Context は依存性注入（DI）に近い仕組みで、上位の AppContainer.tsx が提供している。
export function AuthDialog(): React.JSX.Element {
  const {
    auth: { authError, isAuthDialogDismissible },
    mainAreaWidth,
  } = useUIState();
  const {
    auth: {
      closeAuthDialog,
      handleProviderSubmit,
      handleSubscriptionSubmit,
      onAuthError,
    },
  } = useUIActions();
  const config = useConfig();
  const settings = useSettings();
  const mainItems = [
    {
      key: 'QWEN_SUBSCRIPTION',
      title: t('Qwen Account with Subscription'),
      isNew: true,
      label: t('Qwen Account with Subscription'),
      description: t(
        'Unlock Qwen Code + Agent with Plus/Pro Plan at chat.qwen.ai',
      ),
      value: 'QWEN_SUBSCRIPTION' as MainOption,
    },
    ...MAIN_ITEMS,
  ];

  // 【補足】画面遷移の状態:
  // - viewLevel: 現在のビュー。_viewStack: 戻る操作のための履歴スタック（値自体は描画に使わないため _ 付き）。
  // - mainIndex / subMenuIndex: 各メニューでのカーソル位置を記憶し、戻ってきたときに復元する。
  // errorMessage はこのダイアログ内のローカルエラー、authError は useAuth.ts 側から渡される認証エラー。
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [viewLevel, setViewLevel] = useState<ViewLevel>('main');
  const [_viewStack, setViewStack] = useState<ViewLevel[]>([]);

  const [mainIndex, setMainIndex] = useState(0);
  const [subMenuIndex, setSubMenuIndex] = useState<Record<string, number>>({});

  // 【補足】プロバイダー設定ウィザードの状態機械。引数は、完了時の保存処理、保存済みのプロバイダー設定、
  // プロトコル対応表、現在選択中のモデル（認証方式・モデル ID・ベース URL）、settings.json 上の生のプロバイダー設定。
  // これらを使って既存設定を初期値として復元したり、上書きの影響を判定したりする。
  const setupFlow = useProviderSetupFlow(
    handleProviderSubmit,
    settings.merged.modelProviders,
    settings.merged.providerProtocol,
    {
      authType: settings.merged.security?.auth?.selectedType,
      id: settings.merged.model?.name,
      baseUrl: settings.merged.model?.baseUrl,
    },
    getRawModelProviders(settings),
  );

  // -- Navigation -----------------------------------------------------------
  // -- 画面遷移（ナビゲーション） --

  const clearErrors = () => {
    setErrorMessage(null);
    onAuthError(null);
  };

  // 【補足】現在のビューを履歴に積んでから新しいビューへ遷移する。
  const pushView = (view: ViewLevel) => {
    setViewStack((prev) => [...prev, viewLevel]);
    setViewLevel(view);
  };

  // 【補足】1 つ前に戻る。ウィザード表示中は、まずウィザード内のステップを 1 つ戻す（setupFlow.goBack() が true なら完了）。
  // ウィザードの先頭ステップならビュー履歴から 1 つ取り出して戻る。履歴が空なら 'main'。
  // 【注意】setViewStack の更新関数（updater）の中で setViewLevel を呼んでいる。React の updater は本来副作用を
  // 持たない想定（StrictMode では 2 回呼ばれ得る）だが、同じ値を 2 回設定するだけなので実害は小さい。
  const goBack = () => {
    clearErrors();

    if (viewLevel === 'provider-setup') {
      if (setupFlow.goBack()) return;
    }

    setViewStack((prev) => {
      const next = [...prev];
      const parent = next.pop() ?? 'main';
      setViewLevel(parent);
      return next;
    });
  };

  // -- Sub-menu definitions (data-driven) -----------------------------------
  // -- サブメニューの定義（データ駆動） --
  // 【補足】useMemo(..., []) は初回レンダー時に 1 度だけ計算し、以後は同じ配列を再利用する（メモ化）。

  const qwencloudItems = useMemo(
    () => QWENCLOUD_PROVIDERS.map(providerToItem),
    [],
  );
  const alibabaItems = useMemo(() => ALIBABA_PROVIDERS.map(providerToItem), []);
  const thirdPartyItems = useMemo(
    () => THIRD_PARTY_PROVIDERS.map(providerToItem),
    [],
  );

  // 【補足】settings.json の env セクション（環境変数として扱う値）。API キーなど既存値をウィザードの初期値に使う。
  const existingEnv = (settings.merged.env ?? {}) as Record<string, string>;

  // The saved route and ids the wizard reopens with. Both must come from the
  // same lookup: seeding the ids of a Responses install while the API step
  // defaults to Chat Completions would restamp them onto the other wire.
  //
  // 日本語
  // ウィザードを再度開くときに使う、保存済みのルート（プロトコル）とモデル ID。両者は必ず同じ検索結果から取ること。
  // Responses API で導入したモデル ID を初期値にしつつ API ステップの既定が Chat Completions のままだと、
  // それらの ID を別の通信方式（wire）の設定として書き直してしまう。
  // 【補足】findExistingProviderModels()（packages/core/src/providers/provider-config.ts）は、保存済みモデルを持つ
  // 最初のプロトコルについて、現在選択中のモデル（無ければ先頭モデル）の実際のルートを決め、そのルートに属する
  // モデル一覧と合わせて返す。該当がなければ undefined。
  const findSavedModels = (providerConfig: ProviderConfig) =>
    findExistingProviderModels(
      providerConfig,
      settings.merged.modelProviders,
      settings.merged.providerProtocol,
      {
        authType: settings.merged.security?.auth?.selectedType,
        id: settings.merged.model?.name,
        baseUrl: settings.merged.model?.baseUrl,
      },
    );

  const getExistingModelIds = (providerConfig: ProviderConfig): string[] => {
    const saved = findSavedModels(providerConfig);
    if (!saved) return [];
    return saved.models.map((m) => m.id);
  };

  // 【補足】サブメニューでプロバイダーを選んだときの処理。プロバイダー定義を ID で引き、
  // 保存済みのプロトコル・環境変数・モデル ID を初期値としてウィザードを開始し、ウィザード画面へ遷移する。
  const handleProviderSelect = (providerId: string) => {
    clearErrors();
    const providerConfig = findProviderById(providerId);
    if (!providerConfig) return;
    setupFlow.start(
      providerConfig,
      findSavedModels(providerConfig)?.protocol,
      existingEnv,
      getExistingModelIds(providerConfig),
    );
    pushView('provider-setup');
  };

  const subMenus: Record<
    string,
    {
      items: Array<ReturnType<typeof providerToItem>>;
      onSelect: (v: string) => void;
    }
  > = {
    'qwencloud-select': {
      items: qwencloudItems,
      onSelect: handleProviderSelect,
    },
    'alibaba-select': {
      items: alibabaItems,
      onSelect: handleProviderSelect,
    },
    'thirdparty-select': {
      items: thirdPartyItems,
      onSelect: handleProviderSelect,
    },
  };

  // 【補足】現在のビューがサブメニューなら定義を取得。それ以外（main / subscription / provider-setup）は undefined。
  const activeSubMenu = subMenus[viewLevel];

  // -- Handlers -------------------------------------------------------------
  // -- イベントハンドラー --

  const handleMainSelect = (value: MainOption) => {
    clearErrors();
    switch (value) {
      case 'QWEN_SUBSCRIPTION':
        pushView('subscription');
        break;
      case 'QWENCLOUD':
        pushView('qwencloud-select');
        break;
      case 'ALIBABA_MODELSTUDIO':
        pushView('alibaba-select');
        break;
      case 'THIRD_PARTY_PROVIDERS':
        pushView('thirdparty-select');
        break;
      case 'CUSTOM_PROVIDER':
        setupFlow.start(
          customProvider,
          findSavedModels(customProvider)?.protocol,
          existingEnv,
          getExistingModelIds(customProvider),
        );
        pushView('provider-setup');
        break;
      default:
        break;
    }
  };

  // -- Keyboard handling ----------------------------------------------------
  // -- キーボード操作 --
  // 【補足】Esc キーの処理（購読画面以外。購読画面は SubscriptionDialog 側が自前で処理する）:
  // 1. トップメニュー以外なら 1 つ戻る。
  // 2. ダイアログが閉じてよい状態か、購読モデルが利用不可というエラーで開かれた場合は閉じる
  //    （後者は閉じてモデル選択などで復旧できるようにするため）。
  // 3. すでにエラー表示中なら何もしない（もう一度 Ctrl+C を押せば終了できる旨を表示済み）。
  // 4. 認証方式が未設定ならプロバイダー接続が必須である旨を表示して閉じない。
  // 5. それ以外（設定済み）なら閉じる。

  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        if (viewLevel !== 'main') {
          goBack();
          return;
        }
        if (
          isAuthDialogDismissible ||
          (settings.merged.security?.auth?.selectedType ===
            AuthType.QWEN_SUBSCRIPTION &&
            authError?.includes(
              subscriptionModelUnavailable(config.getModel()),
            ))
        ) {
          closeAuthDialog();
          return;
        }
        if (errorMessage) return;
        if (config.getAuthType() === undefined) {
          setErrorMessage(
            t(
              'You must connect a provider to proceed. Press Ctrl+C again to exit.',
            ),
          );
          return;
        }
        closeAuthDialog();
      }
    },
    {
      isActive: viewLevel !== 'subscription',
    },
  );

  // -- View title -----------------------------------------------------------
  // -- ビューのタイトル --
  // 【補足】ウィザード表示中は「プロバイダー名 · Step 2/5 · API Key」のようにステップ番号付きのタイトルにする。

  const viewTitle = useMemo(() => {
    if (viewLevel !== 'provider-setup') {
      return (VIEW_TITLES[viewLevel] ?? VIEW_TITLES['main'])();
    }
    const p = setupFlow.state.provider;
    if (!p) return t('Provider Setup');
    const flowTitle = t(p.uiLabels?.flowTitle ?? p.label);
    const { stepIndex, totalSteps, step } = setupFlow.state;
    return t('{{flowTitle}} · Step {{step}}/{{total}} · {{stepLabel}}', {
      flowTitle,
      step: String(stepIndex),
      total: String(totalSteps),
      stepLabel: getStepLabel(step, p),
    });
  }, [viewLevel, setupFlow.state]);

  // -- Render ---------------------------------------------------------------
  // -- 描画（レンダー） --
  // 【補足】viewLevel に応じて描画を分岐する。購読画面 → トップメニュー → サブメニュー → ウィザード（最後の return）。
  // 購読画面の onSwitchProvider は履歴を消してトップメニューに戻す。onConnect には useAuth.ts の
  // handleSubscriptionSubmit（activateSubscription() を実行）を渡す。

  if (viewLevel === 'subscription') {
    return (
      <SubscriptionDialog
        onBack={goBack}
        onModelSelectionRequired={closeAuthDialog}
        onConnect={handleSubscriptionSubmit}
        onSwitchProvider={() => {
          clearErrors();
          setViewStack([]);
          setViewLevel('main');
        }}
        suppressBrowserLaunch={config.isBrowserLaunchSuppressed()}
      />
    );
  }

  if (viewLevel === 'main') {
    return (
      <ProviderMenu
        title={viewTitle}
        items={mainItems}
        initialIndex={mainIndex}
        onSelect={handleMainSelect}
        onHighlight={(value) => {
          setMainIndex(mainItems.findIndex((item) => item.value === value));
        }}
        width={mainAreaWidth ?? 80}
        error={authError || errorMessage}
        showTerms
      />
    );
  }

  if (activeSubMenu) {
    return (
      <ProviderMenu
        title={viewTitle}
        items={activeSubMenu.items}
        initialIndex={subMenuIndex[viewLevel] ?? 0}
        onSelect={activeSubMenu.onSelect}
        onHighlight={(value) => {
          setSubMenuIndex((prev) => ({
            ...prev,
            [viewLevel]: activeSubMenu.items.findIndex(
              (item) => item.value === value,
            ),
          }));
        }}
        width={mainAreaWidth ?? 80}
        error={authError || errorMessage}
      />
    );
  }

  return (
    <Box
      borderStyle="single"
      borderColor={theme?.border?.default}
      flexDirection="column"
      padding={1}
      width="100%"
    >
      <Text bold>{viewTitle}</Text>

      {viewLevel === 'provider-setup' && (
        <ProviderSetupSteps flow={setupFlow} />
      )}

      {(authError || errorMessage) && (
        <Box marginTop={1}>
          <Text color={theme.status.error}>{authError || errorMessage}</Text>
        </Box>
      )}
    </Box>
  );
}
