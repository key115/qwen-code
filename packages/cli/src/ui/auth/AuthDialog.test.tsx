/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: AuthDialog.tsx（/auth コマンドや初回起動時に出る「プロバイダーへの接続」ダイアログ）の
// UI テスト。メインメニュー（Qwen 購読 / QwenCloud / Alibaba ModelStudio / サードパーティ / カスタム）から
// 各サブ画面・入力ウィザードへの遷移、Esc での戻り、エラーや利用規約の表示、ターミナルの幅・高さが小さいときの
// レイアウト、多言語表示、最終的に handleProviderSubmit（useAuth.ts 側の保存処理）が正しい引数で呼ばれることを検証する。
// 構成:
// - describe('AuthDialog'): メインメニューと各フロー（環境変数・Esc の挙動・プリセット・Token Plan 等）
// - describe('AuthDialog Custom API Key Wizard'): カスタムプロバイダーの 7 ステップのウィザード
// - describe('subscription entry'): 先頭の「Qwen 購読」エントリーと SubscriptionDialog への遷移
// UIState / UIActions（React Context）は偽物を注入し、ダイアログ単体を描画している。
// キー入力を実際に送るテストは itWhenTuiInputReliable で CI / Windows ではスキップされる（下の定義を参照）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setTimeout as settleInput } from 'node:timers/promises';
import { Box } from 'ink';
import { AuthDialog } from './AuthDialog.js';
import { SubscriptionDialog } from './SubscriptionDialog.js';
import { LoadedSettings } from '../../config/settings.js';
import type { Settings } from '../../config/settingsSchema.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core';
import { renderWithProviders, withProviders } from '../../test-utils/render.js';
import { UIStateContext } from '../contexts/UIStateContext.js';
import { UIActionsContext } from '../contexts/UIActionsContext.js';
import type { UIState } from '../contexts/UIStateContext.js';
import type { UIActions } from '../contexts/UIActionsContext.js';
import { setLanguageAsync, t } from '../../i18n/index.js';

// 【補足】プロバイダーのモデル自動取得（discoverProviderModels）を「取得できなかった（null）」に固定し、
// テスト中に実ネットワークへ出ないようにする。core モジュールの他の export は本物を使う（部分モック）。
const discoverProviderModelsMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue(null),
);

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/qwen-code-core')>()),
  discoverProviderModels: discoverProviderModelsMock,
}));

// 【補足】購読サインイン画面（SubscriptionDialog）は本物だと OAuth 通信を始めてしまうため、
// 「Real subscription session」と表示するだけの偽コンポーネントに置き換える。vi.fn() なので
// 渡された props（onSwitchProvider など）をテストから取り出して呼ぶこともできる（下の subscription entry 参照）。
vi.mock('./SubscriptionDialog.js', async () => {
  const { Text } = await import('ink');
  const React = await import('react');
  return {
    SubscriptionDialog: vi.fn(() =>
      React.createElement(Text, null, 'Real subscription session'),
    ),
  };
});

// 【補足】テストで上書きしたい UIState の項目の型。`Partial<T>` は T の全プロパティを省略可能にした型、
// `&` は型の交差（両方の性質を持つ）。auth 配下の項目（authError など）をトップレベルでも指定できるようにしている。
type UIStateOverrides = Partial<UIState> & Partial<UIState['auth']>;

type UIActionsOverrides = Partial<UIActions> & Partial<UIActions['auth']>;

// 【補足】AuthDialog が読む UIState（画面状態の Context 値）の偽物を作る。既定は「エラーなし・認証中でない」。
// authError / pendingAuthType は overrides.auth と overrides 直下のどちらで指定しても反映されるようにマージしている。
const createMockUIState = (overrides: UIStateOverrides = {}): UIState => {
  const baseState = {
    auth: {
      authError: null,
      isAuthDialogOpen: false,
      isAuthDialogDismissible: false,
      isAuthenticating: false,
      pendingAuthType: undefined,
      externalAuthState: null,
      qwenAuthState: {
        deviceAuth: null,
        authStatus: 'idle',
        authMessage: null,
      },
    },
  } as Partial<UIState>;

  return {
    ...baseState,
    ...overrides,
    auth: {
      ...baseState.auth,
      ...(overrides.auth ?? {}),
      authError: overrides.auth?.authError ?? overrides.authError ?? null,
      pendingAuthType:
        overrides.auth?.pendingAuthType ?? overrides.pendingAuthType,
    },
  } as UIState;
};

// 【補足】AuthDialog が呼ぶ UIActions（操作の Context 値）の偽物を作る。closeAuthDialog / handleProviderSubmit などは
// vi.fn() で、呼ばれたかどうかを検査できる。トップレベルに渡された上書きのうち auth 配下に属するキーは
// auth オブジェクトへ移し替える（テストで `{ closeAuthDialog }` のように平たく書けるようにするため）。
const createMockUIActions = (overrides: UIActionsOverrides = {}): UIActions => {
  const { auth, ...topLevelOverrides } = overrides;
  const authActions = {
    closeAuthDialog: vi.fn(),
    handleProviderSubmit: vi.fn(),
    setAuthState: vi.fn(),
    onAuthError: vi.fn(),
    openAuthDialog: vi.fn(),
    cancelAuthentication: vi.fn(),
    ...auth,
  } as UIActions['auth'];

  for (const key of Object.keys(topLevelOverrides) as Array<
    keyof UIActions['auth']
  >) {
    if (key in authActions) {
      Object.assign(authActions, {
        [key]: topLevelOverrides[key],
      });
      delete topLevelOverrides[key];
    }
  }

  return {
    auth: authActions,
    handleRetryLastPrompt: vi.fn(),
    ...topLevelOverrides,
  } as UIActions;
};

// 【補足】AuthDialog を Context Provider で包んで描画する共通ヘルパー。
// configAuthType / configApiKey は、Config（現在の認証方式・API キー）の偽物が返す値。
// 「既に認証方式が設定済みかどうか」で Esc の挙動が変わるテストに使う。
const renderAuthDialog = (
  settings: LoadedSettings,
  uiStateOverrides: UIStateOverrides = {},
  uiActionsOverrides: UIActionsOverrides = {},
  configAuthType: AuthType | undefined = undefined,
  configApiKey: string | undefined = undefined,
) => {
  const uiState = createMockUIState(uiStateOverrides);
  const uiActions = createMockUIActions(uiActionsOverrides);

  const mockConfig = {
    getAuthType: vi.fn(() => configAuthType),
    isBrowserLaunchSuppressed: () => false,
    getModel: vi.fn(() => settings.merged.model?.name),
    getContentGeneratorConfig: vi.fn(() => ({ apiKey: configApiKey })),
  } as unknown as Config;

  return renderWithProviders(
    <UIStateContext.Provider value={uiState}>
      <UIActionsContext.Provider value={uiActions}>
        <AuthDialog />
      </UIActionsContext.Provider>
    </UIStateContext.Provider>,
    { settings, config: mockConfig },
  );
};

/**
 * Type text into the terminal one character at a time.
 * Works around a Node 24.x + ink compatibility issue on Windows
 * where bulk stdin.write() may not propagate to TextInput correctly.
 *
 * 日本語
 * 1 文字ずつターミナルに入力する。Windows の Node 24.x と ink の組み合わせで、
 * まとめて stdin.write() すると TextInput に正しく届かないことがある問題の回避策。
 */
const typeText = async (
  stdin: { write: (s: string) => void },
  text: string,
) => {
  const delay = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
  await settleInput(150);
  for (const char of text) {
    stdin.write(char);
    await delay(5);
  }
  await delay(30);
};

// 【補足】文字列中の正規表現の特殊文字をエスケープする（ラベルをそのまま正規表現に埋め込むため）。
const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 【補足】以下はキー操作系テストの待機ヘルパー群:
// - expectSelectedOption: 画面上で「›」（選択カーソル）が指定ラベルの行にあることを検査
// - waitForSelectedOption / waitForText: 条件を満たすまで vi.waitFor で再試行（最大 5 秒）
// - pressEnterAndWaitFor: Enter を送り、次の画面の文言が出るまで待つ
// - moveDownAndWaitForSelection: 下矢印（'\u001b[B'）を送り、カーソルが移るまで待つ
// settleInput(150) は入力ハンドラーの再登録などを待つための短いスリープ。
const WAIT_FOR_TIMEOUT = 5000;

const expectSelectedOption = (frame: string | undefined, label: string) => {
  expect(frame).toMatch(
    new RegExp(`›\\s*(?:\\d+\\.\\s*)?${escapeRegExp(label)}`),
  );
};

const waitForSelectedOption = async (
  lastFrame: () => string | undefined,
  label: string,
) => {
  await vi.waitFor(
    () => {
      expectSelectedOption(lastFrame(), label);
    },
    { timeout: WAIT_FOR_TIMEOUT },
  );
  await settleInput(150);
};

const waitForText = async (
  lastFrame: () => string | undefined,
  expectedText: string,
) => {
  await vi.waitFor(
    () => {
      expect(lastFrame()).toContain(expectedText);
    },
    { timeout: WAIT_FOR_TIMEOUT },
  );
};

const pressEnterAndWaitFor = async (
  stdin: { write: (s: string) => void },
  lastFrame: () => string | undefined,
  expectedText: string,
) => {
  await settleInput(150);
  stdin.write('\r');
  await vi.waitFor(
    () => {
      expect(lastFrame()).toContain(expectedText);
    },
    { timeout: WAIT_FOR_TIMEOUT },
  );
  await settleInput(150);
};

const moveDownAndWaitForSelection = async (
  stdin: { write: (s: string) => void },
  lastFrame: () => string | undefined,
  label: string,
) => {
  await settleInput(150);
  stdin.write('\u001b[B');
  await waitForSelectedOption(lastFrame, label);
};

// 【補足】メインメニューの各項目へカーソルを移す／各ウィザードの特定ステップまで進めるナビゲーションヘルパー。
// メニュー順は「Qwen 購読 → QwenCloud → Alibaba ModelStudio → Third-party Providers → Custom Provider」。
// navigateToCustom*() はカスタムプロバイダーの 7 ステップ（プロトコル → API → Base URL → API キー →
// モデル ID → 詳細設定 → 確認）を順に進め、各ステップの見出し文言が出るのを確認しながら進む。
const QWENCLOUD_MAIN_LABEL = 'QwenCloud';

const selectQwenCloud = async (
  stdin: { write: (s: string) => void },
  lastFrame: () => string | undefined,
) => {
  await waitForSelectedOption(lastFrame, t('Qwen Account with Subscription'));
  await moveDownAndWaitForSelection(stdin, lastFrame, QWENCLOUD_MAIN_LABEL);
};

const selectAlibabaModelStudio = async (
  stdin: { write: (s: string) => void },
  lastFrame: () => string | undefined,
) => {
  await selectQwenCloud(stdin, lastFrame);
  await moveDownAndWaitForSelection(stdin, lastFrame, 'Alibaba ModelStudio');
};

const navigateToCustomProtocolSelect = async (
  stdin: { write: (s: string) => void },
  lastFrame: () => string | undefined,
) => {
  await selectAlibabaModelStudio(stdin, lastFrame);
  await moveDownAndWaitForSelection(stdin, lastFrame, 'Third-party Providers');
  await moveDownAndWaitForSelection(stdin, lastFrame, 'Custom Provider');
  await pressEnterAndWaitFor(
    stdin,
    lastFrame,
    'Custom Provider · Step 1/7 · Protocol',
  );
};

const navigateToCustomBaseUrlInput = async (
  stdin: { write: (s: string) => void },
  lastFrame: () => string | undefined,
) => {
  await navigateToCustomProtocolSelect(stdin, lastFrame);
  await pressEnterAndWaitFor(
    stdin,
    lastFrame,
    'Custom Provider · Step 2/7 · API',
  );
  await pressEnterAndWaitFor(
    stdin,
    lastFrame,
    'Custom Provider · Step 3/7 · Base URL',
  );
};

const navigateToCustomApiKeyInput = async (
  stdin: { write: (s: string) => void },
  lastFrame: () => string | undefined,
) => {
  await navigateToCustomBaseUrlInput(stdin, lastFrame);
  await pressEnterAndWaitFor(
    stdin,
    lastFrame,
    'Custom Provider · Step 4/7 · API Key',
  );
};

const navigateToCustomModelIdInput = async (
  stdin: { write: (s: string) => void },
  lastFrame: () => string | undefined,
  apiKey = 'sk-test',
) => {
  await navigateToCustomApiKeyInput(stdin, lastFrame);
  await typeText(stdin, apiKey);
  await pressEnterAndWaitFor(
    stdin,
    lastFrame,
    'Custom Provider · Step 5/7 · Model IDs',
  );
};

const navigateToCustomAdvancedConfig = async (
  stdin: { write: (s: string) => void },
  lastFrame: () => string | undefined,
  apiKey = 'sk-test',
  modelIds = 'model-1,model-2',
) => {
  await navigateToCustomModelIdInput(stdin, lastFrame, apiKey);
  await typeText(stdin, modelIds);
  await pressEnterAndWaitFor(
    stdin,
    lastFrame,
    'Custom Provider · Step 6/7 · Advanced Config',
  );
};

// 【補足】Windows や CI（環境変数 CI=true）ではキー入力のシミュレーションが不安定なので、
// キー操作を伴うテストは it.skip に切り替える。ローカル開発環境では通常どおり実行される。
const isUnreliableTuiInputEnvironment =
  process.platform === 'win32' || process.env['CI'] === 'true';
const itWhenTuiInputReliable = isUnreliableTuiInputEnvironment ? it.skip : it;

// 【補足】各テストの前に環境変数を退避し、GEMINI_API_KEY / QWEN_DEFAULT_AUTH_TYPE を空にして、
// 開発者の環境に依存しないようにする。afterEach で元に戻す。
describe('AuthDialog', { timeout: 15000 }, () => {
  const wait = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    process.env['GEMINI_API_KEY'] = '';
    process.env['QWEN_DEFAULT_AUTH_TYPE'] = '';
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  // 【補足】保存済みの購読モデル（removed）がもう使えず初期化に失敗した場合、エラーに「/model を実行」とあるので、
  // Esc でダイアログを閉じて（closeAuthDialog）入力欄に戻れることを確認する。通常の「プロバイダーに接続
  // しないと進めません」という足止めメッセージは出さない。
  it('allows Escape to reach /model when the saved subscription model cannot initialize', async () => {
    const empty = { settings: {}, originalSettings: {}, path: '' };
    const saved = {
      security: { auth: { selectedType: AuthType.QWEN_SUBSCRIPTION } },
      model: { name: 'removed' },
    };
    const settings = new LoadedSettings(
      empty,
      empty,
      { settings: saved, originalSettings: saved, path: '' },
      empty,
      true,
      new Set(),
    );
    const closeAuthDialog = vi.fn();
    const ui = renderAuthDialog(
      settings,
      {
        authError:
          'Failed to login. Message: The selected model, removed, is no longer available. Run /model to choose another model.',
      },
      { closeAuthDialog },
    );
    try {
      await settleInput(150);
      ui.stdin.write('\u001b');
      await vi.waitFor(() => expect(closeAuthDialog).toHaveBeenCalledOnce());
      expect(ui.lastFrame()).not.toContain('You must connect a provider');
    } finally {
      ui.unmount();
    }
  });
  // 【補足】ターミナルの高さが小さい（14 行、極端には 1 行）場合でも、メニュー全体のレイアウトを保ち、
  // 選択中の行（› ラベル）が読める形で表示され続けること、利用規約の URL が欠けないことを確認する。
  // rerender で高さを 14 → 1 → 14 → 40 と変えても、選択位置（Custom Provider / Requesty など）が保持されること、
  // サブ画面から Esc で戻ったときに元の選択に戻ることも確認している。
  itWhenTuiInputReliable.each([36, 100])(
    'keeps the full provider layout while navigating a short terminal at width %i',
    async (width) => {
      const empty = { path: '', settings: {}, originalSettings: {} };
      const settings = new LoadedSettings(
        empty,
        empty,
        empty,
        empty,
        true,
        new Set(),
      );
      const config = {
        getAuthType: () => undefined,
        getContentGeneratorConfig: () => undefined,
      } as unknown as Config;
      const actions = createMockUIActions();
      const state = createMockUIState({ mainAreaWidth: width });
      const dialog = (height: number) => (
        <UIStateContext.Provider value={{ ...state, terminalHeight: height }}>
          <UIActionsContext.Provider value={actions}>
            <Box width={width} flexDirection="column">
              <AuthDialog />
            </Box>
          </UIActionsContext.Provider>
        </UIStateContext.Provider>
      );
      const { stdin, lastFrame, rerender, unmount } = renderWithProviders(
        dialog(14),
        { settings, config },
      );
      const expectReadableSelection = (label: string) => {
        const frame = lastFrame() ?? '';
        const selectedLine = frame
          .split('\n')
          .find((line) => line.includes('›'));
        expect(selectedLine?.replaceAll('│', '').trim()).toBe(`› ${label}`);
      };

      await selectQwenCloud(stdin, lastFrame);
      expectReadableSelection('QwenCloud');
      for (const label of [
        'Alibaba ModelStudio',
        'Third-party Providers',
        'Custom Provider',
      ]) {
        await moveDownAndWaitForSelection(stdin, lastFrame, label);
        expectReadableSelection(label);
      }
      expect(lastFrame()?.replace(/[│\s]/g, '')).toContain(
        'https://qwenlm.github.io/qwen-code-docs/en/users/support/tos-privacy/',
      );

      rerender(withProviders(dialog(1), { settings, config }));
      await waitForSelectedOption(lastFrame, 'Custom Provider');
      expectReadableSelection('Custom Provider');
      expect(lastFrame()?.replace(/[│\s]/g, '')).toContain(
        'TermsofServicesandPrivacyNotice:',
      );
      stdin.write('\u001b[A');
      await waitForSelectedOption(lastFrame, 'Third-party Providers');
      expectReadableSelection('Third-party Providers');
      rerender(withProviders(dialog(14), { settings, config }));
      await pressEnterAndWaitFor(stdin, lastFrame, 'DeepSeek API Key');
      stdin.write('\u001b[A');
      await waitForSelectedOption(lastFrame, 'Requesty');
      expectReadableSelection('Requesty');

      rerender(withProviders(dialog(40), { settings, config }));
      await waitForSelectedOption(lastFrame, 'Requesty');
      rerender(withProviders(dialog(14), { settings, config }));
      await waitForSelectedOption(lastFrame, 'Requesty');
      expectReadableSelection('Requesty');
      rerender(withProviders(dialog(40), { settings, config }));
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Requesty · Step 1/2 · API Key',
      );
      stdin.write('\u001b');
      await waitForSelectedOption(lastFrame, 'Requesty');
      stdin.write('\u001b');
      await waitForSelectedOption(lastFrame, 'Third-party Providers');
      unmount();
    },
  );

  // The shape contentGenerator validation actually produces: several failures
  // joined with newlines, then wrapped by useAuth.
  //
  // 日本語
  // contentGenerator の検証が実際に生成するエラーの形: 複数の失敗を改行で連結し、それを useAuth がさらに包む。
  const multiLineAuthError = [
    'Failed to authenticate. Message: Missing API key for anthropic auth.',
    "Missing baseUrl for modelProviders model '(unknown)'.",
    "Set the environment variable 'ANTHROPIC_MODEL'.",
  ].join('\n');

  // 【補足】高さ 5 行の極小ターミナルでも、複数行の認証エラー全文と利用規約が欠けずに表示されること
  // （枠線 │ と空白を除去して比較することで、折り返し位置に依存しない検証にしている）。
  it.each([36, 80])(
    'keeps complete auth errors and terms in a short terminal at width %i',
    async (width) => {
      const empty = { path: '', settings: {}, originalSettings: {} };
      const settings = new LoadedSettings(
        empty,
        empty,
        empty,
        empty,
        true,
        new Set(),
      );
      const config = {
        getAuthType: () => undefined,
        getContentGeneratorConfig: () => undefined,
      } as unknown as Config;
      const actions = createMockUIActions();
      const state = createMockUIState({
        mainAreaWidth: width,
        terminalHeight: 5,
        authError: multiLineAuthError,
      });
      const { lastFrame, unmount } = renderWithProviders(
        <UIStateContext.Provider value={state}>
          <UIActionsContext.Provider value={actions}>
            <Box width={width} flexDirection="column">
              <AuthDialog />
            </Box>
          </UIActionsContext.Provider>
        </UIStateContext.Provider>,
        { settings, config },
      );

      await waitForSelectedOption(lastFrame, 'Qwen Account with Subscription');

      const frame = lastFrame() ?? '';
      expect(frame).toContain('QwenCloud');
      expect(frame).toContain('Custom Provider');
      const normalizedFrame = frame.replace(/[│\s]/g, '');
      expect(normalizedFrame).toContain(multiLineAuthError.replace(/\s/g, ''));
      expect(normalizedFrame).toContain('TermsofServicesandPrivacyNotice:');
      expect(normalizedFrame).toContain(
        'https://qwenlm.github.io/qwen-code-docs/en/users/support/tos-privacy/',
      );
      unmount();
    },
  );

  // 【補足】UIState に認証エラーがあれば、そのメッセージをダイアログに表示することを確認する。
  it('should show an error if the initial auth type is invalid', () => {
    process.env['GEMINI_API_KEY'] = '';

    const settings: LoadedSettings = new LoadedSettings(
      {
        settings: { ui: { customThemes: {} }, mcpServers: {} },
        originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
        path: '',
      },
      {
        settings: {},
        originalSettings: {},
        path: '',
      },
      {
        settings: {
          security: {
            auth: {
              selectedType: AuthType.USE_GEMINI,
            },
          },
        },
        originalSettings: {
          security: {
            auth: {
              selectedType: AuthType.USE_GEMINI,
            },
          },
        },
        path: '',
      },
      {
        settings: { ui: { customThemes: {} }, mcpServers: {} },
        originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
        path: '',
      },
      true,
      new Set(),
    );

    const { lastFrame } = renderAuthDialog(settings, {
      auth: {
        ...createMockUIState().auth,
        authError: 'GEMINI_API_KEY  environment variable not found',
      },
    });

    expect(lastFrame()).toContain(
      'GEMINI_API_KEY  environment variable not found',
    );
  });

  // 【補足】旧来の GEMINI_API_KEY 環境変数に関するテスト群。現在のダイアログはサードパーティプロバイダーの
  // フローを表示するので、どのケースでも GEMINI_API_KEY 用のメッセージは出さず、メニューが表示されることだけを見る。
  // 【注意: 実装との差異】'should show the GEMINI_API_KEY message ...' というテスト名だが、実際の検証は
  // メッセージを出さないことを前提にメニュー表示を確認しているだけ（テスト名が旧仕様のまま）。
  describe('GEMINI_API_KEY environment variable', () => {
    it('should detect GEMINI_API_KEY environment variable', () => {
      process.env['GEMINI_API_KEY'] = 'foobar';

      const settings: LoadedSettings = new LoadedSettings(
        {
          settings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          originalSettings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          path: '',
        },
        {
          settings: {},
          originalSettings: {},
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        true,
        new Set(),
      );

      const { lastFrame } = renderAuthDialog(settings);

      // Since the auth dialog shows a third-party provider flow now,
      // it won't show GEMINI_API_KEY messages
      //
      // 日本語
      // 認証ダイアログは現在サードパーティプロバイダーのフローを表示するので、GEMINI_API_KEY のメッセージは出ない。
      expect(lastFrame()).toContain('Third-party Providers');
    });

    it('should not show the GEMINI_API_KEY message if QWEN_DEFAULT_AUTH_TYPE is set to something else', () => {
      process.env['GEMINI_API_KEY'] = 'foobar';
      process.env['QWEN_DEFAULT_AUTH_TYPE'] = AuthType.USE_OPENAI;

      const settings: LoadedSettings = new LoadedSettings(
        {
          settings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          originalSettings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          path: '',
        },
        {
          settings: {},
          originalSettings: {},
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        true,
        new Set(),
      );

      const { lastFrame } = renderAuthDialog(settings);

      expect(lastFrame()).not.toContain(
        'Existing API key detected (GEMINI_API_KEY)',
      );
    });

    it('should show the GEMINI_API_KEY message if QWEN_DEFAULT_AUTH_TYPE is set to use api key', () => {
      process.env['GEMINI_API_KEY'] = 'foobar';
      process.env['QWEN_DEFAULT_AUTH_TYPE'] = AuthType.USE_OPENAI;

      const settings: LoadedSettings = new LoadedSettings(
        {
          settings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          originalSettings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          path: '',
        },
        {
          settings: {},
          originalSettings: {},
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        true,
        new Set(),
      );

      const { lastFrame } = renderAuthDialog(settings);

      // Since the auth dialog shows a third-party provider flow now,
      // it won't show GEMINI_API_KEY messages
      //
      // 日本語
      // 認証ダイアログは現在サードパーティプロバイダーのフローを表示するので、GEMINI_API_KEY のメッセージは出ない。
      expect(lastFrame()).toContain('Third-party Providers');
    });
  });

  // 【補足】QWEN_DEFAULT_AUTH_TYPE 環境変数（既定で選ぶ認証方式）に関するテスト群。
  // 現在はどの値でも、メニューの先頭「Qwen Account with Subscription」が選択された状態で始まる。
  // 【注意: 実装との差異】'should show an error and fall back ...' というテスト名だが、
  // 下の既存コメントのとおりエラーは表示されなくなっており、既定選択だけを確認している。
  describe('QWEN_DEFAULT_AUTH_TYPE environment variable', () => {
    it('should select the auth type specified by QWEN_DEFAULT_AUTH_TYPE', () => {
      // QWEN_OAUTH is the only valid AuthType that can be selected via env var
      // API-KEY is not an AuthType enum value, so it cannot be selected this way
      //
      // 日本語
      // 環境変数で選択できる有効な AuthType は QWEN_OAUTH のみ。API-KEY は AuthType の列挙値ではないので、
      // この方法では選択できない。
      process.env['QWEN_DEFAULT_AUTH_TYPE'] = AuthType.QWEN_OAUTH;

      const settings: LoadedSettings = new LoadedSettings(
        {
          settings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          originalSettings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          path: '',
        },
        {
          settings: {},
          originalSettings: {},
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        true,
        new Set(),
      );

      const { lastFrame } = renderAuthDialog(settings);

      // QWEN OAuth no longer has a UI entry; the dialog falls back to the
      // default first option, Qwen Account with Subscription.
      //
      // 日本語
      // QWEN OAuth にはもう UI 上の項目が無いので、ダイアログは既定の先頭項目「Qwen Account with Subscription」に戻る。
      expectSelectedOption(lastFrame(), 'Qwen Account with Subscription');
      expect(lastFrame()).toContain('Alibaba ModelStudio');
    });

    it('should fall back to default if QWEN_DEFAULT_AUTH_TYPE is not set', () => {
      const settings: LoadedSettings = new LoadedSettings(
        {
          settings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          originalSettings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          path: '',
        },
        {
          settings: {},
          originalSettings: {},
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        true,
        new Set(),
      );

      const { lastFrame } = renderAuthDialog(settings);

      // Default is Qwen Account with Subscription (first option).
      // 既定は「Qwen Account with Subscription」（先頭の項目）。
      expectSelectedOption(lastFrame(), 'Qwen Account with Subscription');
      expect(lastFrame()).toContain('Alibaba ModelStudio');
    });

    it('should show an error and fall back to default if QWEN_DEFAULT_AUTH_TYPE is invalid', () => {
      process.env['QWEN_DEFAULT_AUTH_TYPE'] = 'invalid-auth-type';

      const settings: LoadedSettings = new LoadedSettings(
        {
          settings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          originalSettings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          path: '',
        },
        {
          settings: {},
          originalSettings: {},
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        true,
        new Set(),
      );

      const { lastFrame } = renderAuthDialog(settings);

      // Since the auth dialog doesn't show QWEN_DEFAULT_AUTH_TYPE errors anymore,
      // it will just show the default first option, Qwen Account with Subscription.
      //
      // 日本語
      // 認証ダイアログは QWEN_DEFAULT_AUTH_TYPE のエラーをもう表示しないので、既定の先頭項目
      // 「Qwen Account with Subscription」が表示されるだけになる。
      expectSelectedOption(lastFrame(), 'Qwen Account with Subscription');
      expect(lastFrame()).toContain('Alibaba ModelStudio');
    });
  });

  // ---------------------------------------------------------------------------
  // TUI input simulation tests — skipped on CI (process.env.CI=true)
  // These tests use stdin.write() to simulate keyboard navigation through
  // multi-step UI flows. On slower CI runners the timing between simulated
  // key presses and React re-renders is unreliable, causing flaky failures.
  // Local dev (macOS) retains full coverage.
  // ---------------------------------------------------------------------------
  //
  // 日本語
  // TUI 入力シミュレーションのテスト — CI（process.env.CI=true）ではスキップされる。
  // これらは stdin.write() でキーボード操作を模擬し、複数ステップの UI フローをたどる。
  // 遅い CI ランナーでは、模擬キー入力と React 再レンダーのタイミングが不安定で、不定期に失敗するため。
  // ローカル開発（macOS）では全テストが実行される。
  // ---------------------------------------------------------------------------

  // 【補足】このテスト: 認証方式が未設定（getAuthType() が undefined）のまま Esc を押しても閉じず、
  // 「プロバイダーに接続しないと進めません」と「もう一度 Ctrl+C で終了」を表示する（初回起動時の足止め）。
  itWhenTuiInputReliable(
    'should prevent exiting when no auth method is selected and show error message',
    async () => {
      const closeAuthDialog = vi.fn();
      const settings: LoadedSettings = new LoadedSettings(
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        {
          settings: {},
          originalSettings: {},
          path: '',
        },
        {
          settings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          originalSettings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        true,
        new Set(),
      );

      const { lastFrame, stdin, unmount } = renderAuthDialog(
        settings,
        {},
        { closeAuthDialog },
        undefined, // config.getAuthType() returns undefined （getAuthType() は undefined を返す）
      );
      await waitForSelectedOption(lastFrame, 'Qwen Account with Subscription');

      // Simulate pressing escape key
      // Esc キーを押す操作を模擬する。
      stdin.write('\u001b'); // ESC key （ESC キー）

      // Should show error message instead of calling closeAuthDialog
      // closeAuthDialog を呼ぶ代わりにエラーメッセージを表示するはず。
      await vi.waitFor(
        () => {
          const frame = lastFrame();
          expect(frame).toContain('You must connect a provider to proceed');
          expect(frame).toContain('Press Ctrl+C again to exit');
        },
        { timeout: WAIT_FOR_TIMEOUT },
      );
      expect(closeAuthDialog).not.toHaveBeenCalled();
      unmount();
    },
  );

  itWhenTuiInputReliable.each([null, 'Authentication failed'])(
    'allows Escape after logout from a command-opened dialog with error %s',
    async (authError) => {
      const empty = { settings: {}, originalSettings: {}, path: '' };
      const settings = new LoadedSettings(
        empty,
        empty,
        empty,
        empty,
        true,
        new Set(),
      );
      const closeAuthDialog = vi.fn();
      const ui = renderAuthDialog(
        settings,
        {
          auth: {
            ...createMockUIState().auth,
            isAuthDialogDismissible: true,
            authError,
          },
        },
        { closeAuthDialog },
      );
      try {
        await waitForSelectedOption(
          ui.lastFrame,
          'Qwen Account with Subscription',
        );
        ui.stdin.write('\u001b');
        await vi.waitFor(() => expect(closeAuthDialog).toHaveBeenCalledOnce());
        expect(ui.lastFrame()).not.toContain('You must connect a provider');
      } finally {
        ui.unmount();
      }
    },
  );

  // 【補足】既に別のエラーが表示されている状態でも、認証方式が未設定なら Esc でダイアログを閉じないこと。
  itWhenTuiInputReliable(
    'should not exit if there is already an error message',
    async () => {
      const closeAuthDialog = vi.fn();
      const settings: LoadedSettings = new LoadedSettings(
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        {
          settings: {},
          originalSettings: {},
          path: '',
        },
        {
          settings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          originalSettings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        true,
        new Set(),
      );

      const { lastFrame, stdin, unmount } = renderAuthDialog(
        settings,
        {
          auth: {
            ...createMockUIState().auth,
            authError: 'Initial error',
          },
        },
        { closeAuthDialog },
        undefined, // config.getAuthType() returns undefined （getAuthType() は undefined を返す）
      );
      await vi.waitFor(
        () => {
          expect(lastFrame()).toContain('Initial error');
        },
        { timeout: WAIT_FOR_TIMEOUT },
      );

      // Simulate pressing escape key
      // Esc キーを押す操作を模擬する。
      stdin.write('\u001b'); // ESC key （ESC キー）
      await wait();

      // Should not call closeAuthDialog
      // closeAuthDialog は呼ばれないはず。
      expect(closeAuthDialog).not.toHaveBeenCalled();
      unmount();
    },
  );

  // 【補足】既に認証方式が設定済み（USE_OPENAI）なら、Esc でダイアログを閉じられる（/auth を途中でやめる操作）。
  itWhenTuiInputReliable(
    'should allow exiting when auth method is already selected',
    async () => {
      const closeAuthDialog = vi.fn();
      const settings: LoadedSettings = new LoadedSettings(
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        {
          settings: {},
          originalSettings: {},
          path: '',
        },
        {
          settings: {
            security: { auth: { selectedType: AuthType.USE_OPENAI } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          originalSettings: {
            security: { auth: { selectedType: AuthType.USE_OPENAI } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        true,
        new Set(),
      );

      const { stdin, lastFrame, unmount } = renderAuthDialog(
        settings,
        {},
        { closeAuthDialog },
        AuthType.USE_OPENAI, // config.getAuthType() returns USE_OPENAI （getAuthType() は USE_OPENAI を返す）
      );
      await vi.waitFor(
        () => {
          expect(lastFrame()).toBeTruthy();
        },
        { timeout: WAIT_FOR_TIMEOUT },
      );

      // Simulate pressing escape key
      // Esc キーを押す操作を模擬する。
      stdin.write('\u001b'); // ESC key （ESC キー）
      await wait();

      // Should call closeAuthDialog to exit
      // 閉じるために closeAuthDialog が呼ばれるはず。
      expect(closeAuthDialog).toHaveBeenCalled();
      unmount();
    },
  );

  // 【補足】メインメニューの各項目（QwenCloud / ModelStudio / サードパーティ / カスタム）に入って Esc で戻ったとき、
  // カーソルが入る前の項目に戻っている（先頭にリセットされない）ことを、4 項目それぞれで確認する。
  itWhenTuiInputReliable(
    'should preserve the selected main entry when returning from each top-level flow',
    async () => {
      const createSettings = () =>
        new LoadedSettings(
          {
            settings: { ui: { customThemes: {} }, mcpServers: {} },
            originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
            path: '',
          },
          {
            settings: {},
            originalSettings: {},
            path: '',
          },
          {
            settings: {
              security: { auth: { selectedType: undefined } },
              ui: { customThemes: {} },
              mcpServers: {},
            },
            originalSettings: {
              security: { auth: { selectedType: undefined } },
              ui: { customThemes: {} },
              mcpServers: {},
            },
            path: '',
          },
          {
            settings: { ui: { customThemes: {} }, mcpServers: {} },
            originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
            path: '',
          },
          true,
          new Set(),
        );

      const cases = [
        {
          label: QWENCLOUD_MAIN_LABEL,
          childTitle: `${QWENCLOUD_MAIN_LABEL} · Access Method`,
        },
        {
          label: 'Alibaba ModelStudio',
          childTitle: 'Alibaba ModelStudio · Access Method',
        },
        {
          label: 'Third-party Providers',
          childTitle: 'Third-party Providers · Provider',
        },
        {
          label: 'Custom Provider',
          childTitle: 'Custom Provider · Step 1/7 · Protocol',
        },
      ];

      for (const testCase of cases) {
        const { stdin, lastFrame, unmount } =
          renderAuthDialog(createSettings());

        await selectQwenCloud(stdin, lastFrame);
        for (const option of cases.slice(1, cases.indexOf(testCase) + 1)) {
          await moveDownAndWaitForSelection(stdin, lastFrame, option.label);
        }
        await pressEnterAndWaitFor(stdin, lastFrame, testCase.childTitle);
        stdin.write('\u001b');
        await waitForSelectedOption(lastFrame, testCase.label);

        unmount();
      }
    },
  );

  // 【補足】ModelStudio → Coding Plan → 地域選択 から Esc で、アクセス方式の選択画面に戻ること。
  itWhenTuiInputReliable(
    'should go back from Coding Plan region selection to Alibaba ModelStudio',
    async () => {
      const settings: LoadedSettings = new LoadedSettings(
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        {
          settings: {},
          originalSettings: {},
          path: '',
        },
        {
          settings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          originalSettings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        true,
        new Set(),
      );

      const { stdin, lastFrame, unmount } = renderAuthDialog(settings);

      await selectAlibabaModelStudio(stdin, lastFrame);
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Alibaba ModelStudio · Access Method',
      );
      await waitForSelectedOption(lastFrame, 'Coding Plan');
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Alibaba ModelStudio · Step 1/3 · Region',
      );
      stdin.write('\u001b');

      await vi.waitFor(
        () => {
          const frame = lastFrame();
          expect(frame).toContain('Alibaba ModelStudio');
          expect(frame).toContain('Coding Plan');
          expect(frame).toContain('Token Plan');
        },
        { timeout: WAIT_FOR_TIMEOUT },
      );

      unmount();
    },
  );

  // 【補足】サードパーティ → DeepSeek の API キー入力から Esc で、プロバイダー一覧に戻ること。
  itWhenTuiInputReliable(
    'should go back from third-party provider API key input to provider list',
    async () => {
      const settings: LoadedSettings = new LoadedSettings(
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        {
          settings: {},
          originalSettings: {},
          path: '',
        },
        {
          settings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          originalSettings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        true,
        new Set(),
      );

      const { stdin, lastFrame, unmount } = renderAuthDialog(settings);

      await selectAlibabaModelStudio(stdin, lastFrame);
      await moveDownAndWaitForSelection(
        stdin,
        lastFrame,
        'Third-party Providers',
      );
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Third-party Providers · Provider',
      );
      await waitForSelectedOption(lastFrame, 'DeepSeek API Key');
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'DeepSeek API Key · Step 1/2 · API Key',
      );
      stdin.write('\u001b');

      await vi.waitFor(
        () => {
          const frame = lastFrame();
          expect(frame).toContain('Third-party Providers · Provider');
          expect(frame).toContain('DeepSeek API Key');
        },
        { timeout: WAIT_FOR_TIMEOUT },
      );

      unmount();
    },
  );

  // 【補足】サードパーティの一覧に DeepSeek / MiniMax / Z.AI などのプリセットが出て、
  // OpenAI / HuggingFace / Standard API Key は出ない（別の入口にある、または提供しない）ことを確認する。
  itWhenTuiInputReliable(
    'should show preset providers in third-party provider options',
    async () => {
      const settings: LoadedSettings = new LoadedSettings(
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        {
          settings: {},
          originalSettings: {},
          path: '',
        },
        {
          settings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          originalSettings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        true,
        new Set(),
      );

      const { stdin, lastFrame, unmount } = renderAuthDialog(settings);

      await selectAlibabaModelStudio(stdin, lastFrame);
      await moveDownAndWaitForSelection(
        stdin,
        lastFrame,
        'Third-party Providers',
      );
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Third-party Providers · Provider',
      );

      await vi.waitFor(
        () => {
          const frame = lastFrame();
          expect(frame).toContain('DeepSeek API Key');
          expect(frame).toContain('MiniMax API Key');
          expect(frame).toContain('Z.AI API Key');
          expect(frame).not.toContain('OpenAI API Key');
          expect(frame).not.toContain('HuggingFace API Key');
          expect(frame).not.toContain('Standard API Key');
        },
        { timeout: WAIT_FOR_TIMEOUT },
      );

      unmount();
    },
  );

  // 【補足】プリセットのウィザードのステップ構成が、プロバイダー定義のメタデータ（エンドポイントの選択肢の有無）で
  // 決まることを確認する。DeepSeek は 2 ステップ（API キー → モデル）、MiniMax は国際版 / 中国版の
  // エンドポイント選択があるため 3 ステップ（Endpoint から始まる）になる。
  itWhenTuiInputReliable(
    'drives API key provider steps from endpoint options metadata',
    async () => {
      const settings: LoadedSettings = new LoadedSettings(
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        {
          settings: {},
          originalSettings: {},
          path: '',
        },
        {
          settings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          originalSettings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        true,
        new Set(),
      );

      const { stdin, lastFrame, unmount } = renderAuthDialog(settings);

      await selectAlibabaModelStudio(stdin, lastFrame);
      await moveDownAndWaitForSelection(
        stdin,
        lastFrame,
        'Third-party Providers',
      );
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Third-party Providers · Provider',
      );
      await waitForSelectedOption(lastFrame, 'DeepSeek API Key');
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'DeepSeek API Key · Step 1/2 · API Key',
      );
      stdin.write('\u001b');
      await vi.waitFor(
        () => {
          expect(lastFrame()).toContain('Third-party Providers · Provider');
        },
        { timeout: WAIT_FOR_TIMEOUT },
      );
      await moveDownAndWaitForSelection(stdin, lastFrame, 'Grok (xAI) API Key');
      await moveDownAndWaitForSelection(stdin, lastFrame, 'MiniMax API Key');
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'MiniMax API Key · Step 1/3 · Endpoint',
      );

      await vi.waitFor(
        () => {
          const frame = lastFrame();
          expect(frame).toContain('International');
          expect(frame).toContain('China');
        },
        { timeout: WAIT_FOR_TIMEOUT },
      );

      unmount();
    },
  );

  // 【補足】Alibaba ModelStudio を選ぶと、Coding Plan / Token Plan などのアクセス方式が説明付きで表示されること。
  itWhenTuiInputReliable(
    'should show Alibaba ModelStudio access methods after selecting Alibaba ModelStudio',
    async () => {
      const settings: LoadedSettings = new LoadedSettings(
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        {
          settings: {},
          originalSettings: {},
          path: '',
        },
        {
          settings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          originalSettings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        true,
        new Set(),
      );

      const { stdin, lastFrame, unmount } = renderAuthDialog(settings);

      await selectAlibabaModelStudio(stdin, lastFrame);
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Alibaba ModelStudio · Access Method',
      );

      await vi.waitFor(
        () => {
          const frame = lastFrame();
          expect(frame).toContain('Coding Plan');
          expect(frame).toContain('Token Plan');
          expect(frame).toContain('Subscription with a monthly Credit quota');
        },
        { timeout: WAIT_FOR_TIMEOUT },
      );

      unmount();
    },
  );

  // 【補足】Token Plan で 地域 → API キー → モデル ID と進めて Enter すると、他のプロバイダーと共通の
  // handleProviderSubmit（保存処理）が呼ばれること。
  itWhenTuiInputReliable(
    'should submit Token Plan through the shared subscription handler',
    async () => {
      const handleProviderSubmit = vi.fn().mockResolvedValue(undefined);
      const settings: LoadedSettings = new LoadedSettings(
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        {
          settings: {},
          originalSettings: {},
          path: '',
        },
        {
          settings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          originalSettings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        true,
        new Set(),
      );

      const { stdin, lastFrame, unmount } = renderAuthDialog(
        settings,
        {},
        { handleProviderSubmit },
      );

      await selectAlibabaModelStudio(stdin, lastFrame);
      stdin.write('\r');
      await waitForSelectedOption(lastFrame, 'Coding Plan');
      await moveDownAndWaitForSelection(stdin, lastFrame, 'Token Plan');
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Alibaba ModelStudio · Step 1/3 · Region',
      );
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Alibaba ModelStudio · Step 2/3 · API Key',
      );

      await typeText(stdin, 'sk-token-plan');

      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Alibaba ModelStudio · Step 3/3 · Model IDs',
      );
      await waitForText(lastFrame, 'Enter model IDs directly');
      stdin.write('\r');
      await vi.waitFor(
        () => {
          expect(handleProviderSubmit).toHaveBeenCalled();
        },
        { timeout: WAIT_FOR_TIMEOUT },
      );

      unmount();
    },
  );

  itWhenTuiInputReliable(
    'should pre-fill the Model IDs step with previously saved custom model IDs',
    async () => {
      // User previously saved a custom model ID for Token Plan in settings.
      //
      // 日本語
      // ユーザーは以前、Token Plan 用のカスタムモデル ID を設定に保存している。
      const savedSettings = {
        security: { auth: { selectedType: undefined } },
        ui: { customThemes: {} },
        mcpServers: {},
        modelProviders: {
          openai: [
            {
              id: 'my-custom-token-model',
              name: '[ModelStudio Token Plan] my-custom-token-model',
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              envKey: 'BAILIAN_TOKEN_PLAN_API_KEY',
            },
          ],
        },
      } as unknown as Settings;
      const settings: LoadedSettings = new LoadedSettings(
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        {
          settings: {},
          originalSettings: {},
          path: '',
        },
        {
          settings: savedSettings,
          originalSettings: savedSettings,
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        true,
        new Set(),
      );

      const { stdin, lastFrame, unmount } = renderAuthDialog(settings);

      await selectAlibabaModelStudio(stdin, lastFrame);
      stdin.write('\r');
      await waitForSelectedOption(lastFrame, 'Coding Plan');
      await moveDownAndWaitForSelection(stdin, lastFrame, 'Token Plan');
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Alibaba ModelStudio · Step 1/3 · Region',
      );
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Alibaba ModelStudio · Step 2/3 · API Key',
      );

      await typeText(stdin, 'sk-token-plan');

      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Alibaba ModelStudio · Step 3/3 · Model IDs',
      );
      await waitForText(lastFrame, 'Enter model IDs directly');

      // The Model IDs input is pre-filled with the saved custom model id
      // (which only exists in settings, never among the built-in defaults).
      //
      // 日本語
      // モデル ID 入力欄には保存済みのカスタムモデル ID が事前入力される
      // （その ID は設定にしか存在せず、組み込みの既定値には含まれない）。
      expect(lastFrame()).toContain('my-custom-token-model');

      unmount();
    },
  );

  // 【補足】Token Plan の API キー入力から Esc で地域選択へ、さらに Esc でアクセス方式選択へ戻り、
  // そのときカーソルが Token Plan のままであることを確認する。
  itWhenTuiInputReliable(
    'should return from Token Plan API key input to Token Plan selection',
    async () => {
      const settings: LoadedSettings = new LoadedSettings(
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        {
          settings: {},
          originalSettings: {},
          path: '',
        },
        {
          settings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          originalSettings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        true,
        new Set(),
      );

      const { stdin, lastFrame, unmount } = renderAuthDialog(settings);

      await selectAlibabaModelStudio(stdin, lastFrame);
      stdin.write('\r');
      await waitForSelectedOption(lastFrame, 'Coding Plan');
      await moveDownAndWaitForSelection(stdin, lastFrame, 'Token Plan');
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Alibaba ModelStudio · Step 1/3 · Region',
      );
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Alibaba ModelStudio · Step 2/3 · API Key',
      );
      stdin.write('\u001b');

      await vi.waitFor(
        () => {
          expect(lastFrame()).toContain(
            'Alibaba ModelStudio · Step 1/3 · Region',
          );
        },
        { timeout: WAIT_FOR_TIMEOUT },
      );
      stdin.write('\u001b');

      await vi.waitFor(
        () => {
          expect(lastFrame()).toContain('Alibaba ModelStudio');
          expectSelectedOption(lastFrame(), 'Token Plan');
        },
        { timeout: WAIT_FOR_TIMEOUT },
      );

      unmount();
    },
  );

  it('resolves the view title while rendering, not at import time (T1)', async () => {
    // Ungated on purpose: every keystroke-driven QwenCloud case in this file is
    // skipped when CI=true, so this is the only Ink-side guard that runs there.
    // The module is imported under the default locale, so an eager VIEW_TITLES
    // would still render 'Connect a Provider' after the switch to zh.
    //
    // 日本語
    // あえてスキップ条件を付けていない: このファイルのキー操作を伴う QwenCloud のケースは CI=true では
    // すべてスキップされるので、CI で実行される Ink 側のガードはこれだけになる。
    // モジュールは既定ロケールで import されるので、VIEW_TITLES を import 時に評価していると、
    // zh に切り替えた後も「Connect a Provider」（英語）のまま描画されてしまう。
    // 【補足】つまり「表示タイトルを import 時ではなく描画時に翻訳しているか」を、中国語の見出し
    // 「连接服务商」が出るかどうかで確認している。終了時には言語を英語に戻す。
    await setLanguageAsync('zh');
    const settings: LoadedSettings = new LoadedSettings(
      {
        settings: { ui: { customThemes: {} }, mcpServers: {} },
        originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
        path: '',
      },
      {
        settings: {},
        originalSettings: {},
        path: '',
      },
      {
        settings: { ui: { customThemes: {} }, mcpServers: {} },
        originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
        path: '',
      },
      {
        settings: { ui: { customThemes: {} }, mcpServers: {} },
        originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
        path: '',
      },
      true,
      new Set(),
    );

    const { lastFrame, unmount } = renderAuthDialog(settings);
    try {
      expect(lastFrame()).toContain('连接服务商');
    } finally {
      unmount();
      await setLanguageAsync('en');
    }
  });

  // 【補足】中国語ロケールで QwenCloud のサブメニュー見出しとウィザードのタイトルが中国語（千问AI平台）で出ること。
  itWhenTuiInputReliable(
    'renders QwenCloud flow title in Chinese when locale is zh (T1)',
    async () => {
      await setLanguageAsync('zh');
      const settings: LoadedSettings = new LoadedSettings(
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        {
          settings: {},
          originalSettings: {},
          path: '',
        },
        {
          settings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          originalSettings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        true,
        new Set(),
      );

      const { stdin, lastFrame, unmount } = renderAuthDialog(settings);
      try {
        await selectQwenCloud(stdin, lastFrame);
        stdin.write('\r');
        await waitForSelectedOption(lastFrame, 'Token Plan');
        // The sub-menu heading comes from VIEW_TITLES, unlike the flowTitle path
        // asserted below, so it is the assertion that pins render-time lookup.
        //
        // 日本語
        // サブメニューの見出しは、下で検証する flowTitle の経路とは違って VIEW_TITLES から来るので、
        // 描画時の翻訳参照を固定しているのはこの検証である。
        expect(lastFrame()).toContain('千问AI平台 · 接入方式');
        stdin.write('\r');

        await vi.waitFor(
          () => {
            const frame = lastFrame();
            expect(frame).toContain('千问AI平台');
            expect(frame).not.toContain('QwenCloud · Step');
          },
          { timeout: WAIT_FOR_TIMEOUT },
        );
      } finally {
        unmount();
        await setLanguageAsync('en');
      }
    },
  );

  // 【補足】QwenCloud のサブメニューには Token Plan と Standard API Key があり、Coding Plan は無いこと。
  itWhenTuiInputReliable(
    'shows Token Plan and Standard API Key in QwenCloud sub-menu but not Coding Plan (T3+T4)',
    async () => {
      const settings: LoadedSettings = new LoadedSettings(
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        {
          settings: {},
          originalSettings: {},
          path: '',
        },
        {
          settings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          originalSettings: {
            security: { auth: { selectedType: undefined } },
            ui: { customThemes: {} },
            mcpServers: {},
          },
          path: '',
        },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        true,
        new Set(),
      );

      const { stdin, lastFrame, unmount } = renderAuthDialog(settings);

      await selectQwenCloud(stdin, lastFrame);
      stdin.write('\r');

      await vi.waitFor(
        () => {
          const frame = lastFrame();
          expect(frame).toContain('Token Plan');
          expect(frame).toContain('Standard API Key');
          expect(frame).not.toContain('Coding Plan');
        },
        { timeout: WAIT_FOR_TIMEOUT },
      );

      unmount();
    },
  );
});

// 【補足】カスタムプロバイダー（OpenAI 互換などを手動で設定する）7 ステップのウィザードのテスト群。
// プロトコル → API 形式 → Base URL → API キー → モデル ID → 詳細設定 → 確認（保存される JSON の表示）と進み、
// 最後の Enter で handleProviderSubmit に正しいプロバイダー ID と入力値が渡ることを確認する。
describe('AuthDialog Custom API Key Wizard', { timeout: 15000 }, () => {
  const wait = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

  // 【補足】認証方式が未設定の、標準的な 4 層（system / system-defaults / user / workspace）設定を作る。
  const createStandardSettings = (): LoadedSettings =>
    new LoadedSettings(
      {
        settings: { ui: { customThemes: {} }, mcpServers: {} },
        originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
        path: '',
      },
      {
        settings: {},
        originalSettings: {},
        path: '',
      },
      {
        settings: {
          security: { auth: { selectedType: undefined } },
          ui: { customThemes: {} },
          mcpServers: {},
        },
        originalSettings: {
          security: { auth: { selectedType: undefined } },
          ui: { customThemes: {} },
          mcpServers: {},
        },
        path: '',
      },
      {
        settings: { ui: { customThemes: {} }, mcpServers: {} },
        originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
        path: '',
      },
      true,
      new Set(),
    );

  // 【補足】Custom Provider を選ぶとステップ 1（プロトコル選択）に進むこと。
  itWhenTuiInputReliable(
    'navigates to protocol selection when Custom API Key is selected',
    async () => {
      const settings = createStandardSettings();

      const mockUIState = createMockUIState();
      const mockUIActions = createMockUIActions();

      const mockConfig = {
        getAuthType: vi.fn(() => undefined),
        getContentGeneratorConfig: vi.fn(() => ({})),
      } as unknown as Config;

      const { stdin, lastFrame, unmount } = renderWithProviders(
        <UIStateContext.Provider value={mockUIState}>
          <UIActionsContext.Provider value={mockUIActions}>
            <AuthDialog />
          </UIActionsContext.Provider>
        </UIStateContext.Provider>,
        { settings, config: mockConfig },
      );

      await navigateToCustomProtocolSelect(stdin, lastFrame);

      await vi.waitFor(
        () => {
          const frame = lastFrame();
          expect(frame).toContain('Custom Provider · Step 1/7 · Protocol');
          expect(frame).toContain('OpenAI-compatible');
          expect(frame).toContain('Anthropic-compatible');
          expect(frame).toContain('Gemini-compatible');
        },
        { timeout: WAIT_FOR_TIMEOUT },
      );

      unmount();
    },
  );

  // 【補足】プロトコルと API 形式を選ぶとステップ 3（Base URL 入力）に進むこと。
  itWhenTuiInputReliable(
    'navigates to base URL input after selecting a protocol',
    async () => {
      const settings = createStandardSettings();

      const mockUIState = createMockUIState();
      const mockUIActions = createMockUIActions();

      const mockConfig = {
        getAuthType: vi.fn(() => undefined),
        getContentGeneratorConfig: vi.fn(() => ({})),
      } as unknown as Config;

      const { stdin, lastFrame, unmount } = renderWithProviders(
        <UIStateContext.Provider value={mockUIState}>
          <UIActionsContext.Provider value={mockUIActions}>
            <AuthDialog />
          </UIActionsContext.Provider>
        </UIStateContext.Provider>,
        { settings, config: mockConfig },
      );

      await navigateToCustomBaseUrlInput(stdin, lastFrame);

      await vi.waitFor(
        () => {
          const frame = lastFrame();
          expect(frame).toContain('Custom Provider · Step 3/7 · Base URL');
          expect(frame).toContain('Enter the API endpoint');
        },
        { timeout: WAIT_FOR_TIMEOUT },
      );

      unmount();
    },
  );

  // 【補足】確認画面に「保存される JSON」が表示され、API キーは生の値ではなく環境変数名
  // （QWEN_CUSTOM_API_KEY_…）として、入力したモデル ID が含まれることを確認する。
  itWhenTuiInputReliable(
    'shows review screen with JSON after entering model IDs',
    async () => {
      const settings = createStandardSettings();

      const mockUIState = createMockUIState();
      const mockUIActions = createMockUIActions();

      const mockConfig = {
        getAuthType: vi.fn(() => undefined),
        getContentGeneratorConfig: vi.fn(() => ({})),
      } as unknown as Config;

      const { stdin, lastFrame, unmount } = renderWithProviders(
        <UIStateContext.Provider value={mockUIState}>
          <UIActionsContext.Provider value={mockUIActions}>
            <AuthDialog />
          </UIActionsContext.Provider>
        </UIStateContext.Provider>,
        { settings, config: mockConfig },
      );

      await navigateToCustomAdvancedConfig(
        stdin,
        lastFrame,
        'sk-test-key-12345',
        'qwen/qwen3-coder,gpt-4.1',
      );
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Custom Provider · Step 7/7 · Review',
      );

      await vi.waitFor(
        () => {
          const frame = lastFrame();
          expect(frame).toContain('Custom Provider · Step 7/7 · Review');
          expect(frame).toContain('The following JSON will be saved');
          expect(frame).toContain('QWEN_CUSTOM_API_KEY_');
          expect(frame).toContain('qwen/qwen3-coder');
          expect(frame).toContain('gpt-4.1');
          expect(frame).toContain('Enter to save');
        },
        { timeout: WAIT_FOR_TIMEOUT },
      );

      unmount();
    },
  );

  // 【補足】確認画面で Enter を押すと handleProviderSubmit がカスタムプロバイダー定義と入力値
  // （プロトコル・API キー・カンマ区切りを分割したモデル ID 配列）で呼ばれること。
  itWhenTuiInputReliable(
    'calls handleProviderSubmit on Enter in review view',
    async () => {
      const settings = createStandardSettings();
      const handleProviderSubmit = vi.fn().mockResolvedValue(undefined);

      const mockUIState = createMockUIState();
      const mockUIActions = createMockUIActions({ handleProviderSubmit });

      const mockConfig = {
        getAuthType: vi.fn(() => undefined),
        getContentGeneratorConfig: vi.fn(() => ({})),
      } as unknown as Config;

      const { stdin, lastFrame, unmount } = renderWithProviders(
        <UIStateContext.Provider value={mockUIState}>
          <UIActionsContext.Provider value={mockUIActions}>
            <AuthDialog />
          </UIActionsContext.Provider>
        </UIStateContext.Provider>,
        { settings, config: mockConfig },
      );

      await navigateToCustomAdvancedConfig(
        stdin,
        lastFrame,
        'sk-test',
        'model-1,model-2',
      );
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Custom Provider · Step 7/7 · Review',
      );

      await vi.waitFor(
        () => {
          const frame = lastFrame();
          expect(frame).toContain('Enter to save');
        },
        { timeout: WAIT_FOR_TIMEOUT },
      );

      stdin.write('\r'); // Enter to save （Enter で保存）

      await vi.waitFor(
        () => {
          expect(handleProviderSubmit).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'custom-openai-compatible' }),
            expect.objectContaining({
              protocol: AuthType.USE_OPENAI,
              apiKey: 'sk-test',
              modelIds: ['model-1', 'model-2'],
            }),
          );
        },
        { timeout: WAIT_FOR_TIMEOUT },
      );

      unmount();
    },
  );

  // 【補足】モデル ID 入力後に詳細設定（思考モード・マルチモーダル・コンテキスト長）画面が出ること。
  itWhenTuiInputReliable(
    'shows advanced config screen after entering model IDs',
    async () => {
      const settings = createStandardSettings();

      const mockUIState = createMockUIState();
      const mockUIActions = createMockUIActions();

      const mockConfig = {
        getAuthType: vi.fn(() => undefined),
        getContentGeneratorConfig: vi.fn(() => ({})),
      } as unknown as Config;

      const { stdin, lastFrame, unmount } = renderWithProviders(
        <UIStateContext.Provider value={mockUIState}>
          <UIActionsContext.Provider value={mockUIActions}>
            <AuthDialog />
          </UIActionsContext.Provider>
        </UIStateContext.Provider>,
        { settings, config: mockConfig },
      );

      await navigateToCustomAdvancedConfig(
        stdin,
        lastFrame,
        'sk-test',
        'model-1,model-2',
      );

      await vi.waitFor(() => {
        const frame = lastFrame();
        expect(frame).toContain('Custom Provider · Step 6/7 · Advanced Config');
        expect(frame).toContain(
          'Optional: configure advanced generation settings',
        );
        expect(frame).toContain('Enable thinking');
        expect(frame).toContain('Enable modality');
        expect(frame).toContain('Enter to continue');
      });

      unmount();
    },
  );

  // 【補足】詳細設定で思考モードとマルチモーダルを ON にすると、確認画面の JSON に generationConfig が入り、
  // 保存時の advancedConfig にも反映されること。
  itWhenTuiInputReliable(
    'passes generationConfig when advanced options are toggled',
    async () => {
      const settings = createStandardSettings();
      const handleProviderSubmit = vi.fn().mockResolvedValue(undefined);

      const mockUIState = createMockUIState();
      const mockUIActions = createMockUIActions({ handleProviderSubmit });

      const mockConfig = {
        getAuthType: vi.fn(() => undefined),
        getContentGeneratorConfig: vi.fn(() => ({})),
      } as unknown as Config;

      const { stdin, lastFrame, unmount } = renderWithProviders(
        <UIStateContext.Provider value={mockUIState}>
          <UIActionsContext.Provider value={mockUIActions}>
            <AuthDialog />
          </UIActionsContext.Provider>
        </UIStateContext.Provider>,
        { settings, config: mockConfig },
      );

      await navigateToCustomAdvancedConfig(
        stdin,
        lastFrame,
        'sk-test',
        'model-1',
      );

      await vi.waitFor(() => {
        const frame = lastFrame();
        expect(frame).toContain('Custom Provider · Step 6/7 · Advanced Config');
      });

      // Toggle thinking (press Space — thinking is initially focused)
      // 思考モードを切り替える（Space を押す。初期フォーカスは思考モード）。
      stdin.write(' ');
      await wait();

      // Navigate down to modality, toggle (press ↓ then Space)
      // マルチモーダルへ移動して切り替える（↓ を押してから Space）。
      stdin.write('\u001b[B');
      await wait();
      stdin.write(' ');
      await wait();

      // Press Enter to continue to review
      // Enter で確認画面へ進む。
      stdin.write('\r');
      await wait();

      // Verify review includes generationConfig (audio is off by default)
      // 確認画面に generationConfig が含まれることを確認する（audio は既定で OFF）。
      await vi.waitFor(() => {
        const frame = lastFrame();
        expect(frame).toContain('"generationConfig"');
        expect(frame).toContain('"enable_thinking"');
        expect(frame).toContain('"image": true');
        expect(frame).toContain('"video": true');
        expect(frame).not.toContain('"audio"');
      });

      // Press Enter to save
      // Enter で保存する。
      stdin.write('\r');
      await wait();

      await vi.waitFor(() => {
        expect(handleProviderSubmit).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'custom-openai-compatible' }),
          expect.objectContaining({
            protocol: AuthType.USE_OPENAI,
            advancedConfig: {
              enableThinking: true,
              multimodal: {
                image: true,
                video: true,
              },
            },
          }),
        );
      });

      unmount();
    },
  );

  // 【補足】OpenAI Responses 形式では、確認画面のプレビューが保存時と同じ形（reasoning.effort）になることの回帰テスト。
  itWhenTuiInputReliable(
    'previews the persisted reasoning shape for the OpenAI Responses protocol',
    async () => {
      // The review screen promises "the following JSON will be saved", but
      // provider persistence normalizes enable_thinking to
      // `generationConfig.reasoning.effort` on this protocol
      // (provider-config.ts: buildAdvancedGenerationConfig), so the preview
      // was showing a shape that never reaches settings.json.
      //
      // 日本語
      // 確認画面は「以下の JSON が保存されます」と約束しているが、このプロトコルではプロバイダーの保存処理が
      // enable_thinking を `generationConfig.reasoning.effort` に正規化する
      // （provider-config.ts の buildAdvancedGenerationConfig）。そのため以前はプレビューが、
      // settings.json に実際には書かれない形を表示していた。
      const settings = createStandardSettings();

      const mockUIState = createMockUIState();
      const mockUIActions = createMockUIActions();

      const mockConfig = {
        getAuthType: vi.fn(() => undefined),
        getContentGeneratorConfig: vi.fn(() => ({})),
      } as unknown as Config;

      const { stdin, lastFrame, unmount } = renderWithProviders(
        <UIStateContext.Provider value={mockUIState}>
          <UIActionsContext.Provider value={mockUIActions}>
            <AuthDialog />
          </UIActionsContext.Provider>
        </UIStateContext.Provider>,
        { settings, config: mockConfig },
      );

      await navigateToCustomProtocolSelect(stdin, lastFrame);
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Custom Provider · Step 2/7 · API',
      );
      await moveDownAndWaitForSelection(stdin, lastFrame, 'Responses');
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Custom Provider · Step 3/7 · Base URL',
      );
      // Submit the placeholder default endpoint for this protocol.
      // このプロトコル用のプレースホルダー（既定エンドポイント）をそのまま送信する。
      await wait();
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Custom Provider · Step 4/7 · API Key',
      );
      await typeText(stdin, 'sk-test');
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Custom Provider · Step 5/7 · Model IDs',
      );
      await typeText(stdin, 'model-1');
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Custom Provider · Step 6/7 · Advanced Config',
      );

      // Toggle thinking (initially focused), then continue to review.
      // 思考モード（初期フォーカス）を切り替えてから、確認画面へ進む。
      stdin.write(' ');
      await wait();
      stdin.write('\r');
      await wait();

      await vi.waitFor(
        () => {
          const frame = lastFrame();
          expect(frame).toContain('"generationConfig"');
          expect(frame).toContain('"reasoning"');
          expect(frame).toContain('"effort": "medium"');
          expect(frame).not.toContain('"enable_thinking"');
        },
        { timeout: WAIT_FOR_TIMEOUT },
      );

      unmount();
    },
  );

  // 【補足】Responses で保存済みのカスタムプロバイダーを開き直すと、API 形式ステップの初期選択が Responses になること。
  itWhenTuiInputReliable(
    'reopens a saved Responses install with the API step on Responses',
    async () => {
      // The Custom Provider entry prefills the ids of the saved install, so
      // the API step has to open on the same wire — otherwise Save restamps
      // those ids onto Chat Completions and leaves a duplicate route behind.
      //
      // 日本語
      // Custom Provider の入口は保存済みインストールのモデル ID を事前入力するので、API ステップも同じ形式（wire）で
      // 開かなければならない。そうしないと保存時にそれらの ID を Chat Completions として書き直してしまい、
      // 重複した経路が残る。
      const savedSettings = {
        security: { auth: { selectedType: undefined } },
        ui: { customThemes: {} },
        mcpServers: {},
        modelProviders: {
          openai: [
            {
              id: 'm1',
              baseUrl: 'https://gw.example/v1',
              envKey: 'QWEN_CUSTOM_API_KEY_X',
              wireApi: 'responses',
            },
          ],
        },
      } as unknown as Settings;
      const settings: LoadedSettings = new LoadedSettings(
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        { settings: {}, originalSettings: {}, path: '' },
        { settings: savedSettings, originalSettings: savedSettings, path: '' },
        {
          settings: { ui: { customThemes: {} }, mcpServers: {} },
          originalSettings: { ui: { customThemes: {} }, mcpServers: {} },
          path: '',
        },
        true,
        new Set(),
      );

      const { stdin, lastFrame, unmount } = renderAuthDialog(settings);

      await navigateToCustomProtocolSelect(stdin, lastFrame);
      await pressEnterAndWaitFor(
        stdin,
        lastFrame,
        'Custom Provider · Step 2/7 · API',
      );
      await waitForSelectedOption(lastFrame, 'Responses');

      unmount();
    },
  );
});

// 【補足】メニュー先頭の「Qwen Account with Subscription（Qwen 購読）」エントリーのテスト群。
// 現在の接続先プロバイダーや画面幅、DEV / OAuth の環境変数の有無に関係なくこの項目が表示・初期選択されること、
// Enter で SubscriptionDialog（ここでは偽物）に遷移し、そこから「別プロバイダーへ切り替え」でメニューに戻れることを確認する。
describe('subscription entry', () => {
  let originalEnv: NodeJS.ProcessEnv;
  beforeEach(() => {
    originalEnv = { ...process.env };
    delete process.env['DEV'];
    process.env['QWEN_OAUTH_BASE_URL'] = 'https://auth.qwen.ai';
    vi.clearAllMocks();
  });
  afterEach(() => {
    process.env = originalEnv;
  });

  const settings = () => {
    const empty = () => ({ settings: {}, originalSettings: {}, path: '' });
    return new LoadedSettings(
      empty(),
      empty(),
      empty(),
      empty(),
      true,
      new Set(),
    );
  };

  // 【補足】現在 DashScope や DeepSeek に接続中でも、ダイアログは購読エントリーを選択した状態で始まる。
  it.each([
    'https://dashscope.aliyuncs.com/compatible-mode/v1',
    'https://api.deepseek.com',
  ])(
    'starts on the subscription entry with active provider %s',
    async (baseUrl) => {
      const config = {
        getContentGeneratorConfig: () => ({ baseUrl }),
      } as unknown as Config;
      const ui = renderWithProviders(
        <UIStateContext.Provider value={createMockUIState()}>
          <UIActionsContext.Provider value={createMockUIActions()}>
            <AuthDialog />
          </UIActionsContext.Provider>
        </UIStateContext.Provider>,
        { settings: settings(), config },
      );
      try {
        await waitForSelectedOption(
          ui.lastFrame,
          'Qwen Account with Subscription',
        );
      } finally {
        ui.unmount();
      }
    },
  );

  // 【補足】画面幅が狭くても購読エントリー（New バッジ付き）とメニュー全体・利用規約が表示されること。
  it.each([36, 100])(
    'keeps the subscription entry and full menu at width %i',
    async (width) => {
      const state = createMockUIState({ mainAreaWidth: width });
      const actions = createMockUIActions();
      const config = {
        getAuthType: () => undefined,
        getContentGeneratorConfig: () => undefined,
      } as unknown as Config;
      const ui = renderWithProviders(
        <UIStateContext.Provider value={state}>
          <UIActionsContext.Provider value={actions}>
            <Box width={width} flexDirection="column">
              <AuthDialog />
            </Box>
          </UIActionsContext.Provider>
        </UIStateContext.Provider>,
        { settings: settings(), config },
      );
      try {
        await waitForSelectedOption(
          ui.lastFrame,
          'Qwen Account with Subscription',
        );
        expect(ui.lastFrame()).toContain('New');
        expect(ui.lastFrame()).toContain('Custom Provider');
        expect(ui.lastFrame()?.replace(/[│\s]/g, '')).toContain(
          'TermsofServicesandPrivacyNotice:',
        );
      } finally {
        ui.unmount();
      }
    },
  );

  // 【補足】購読エントリーで Enter を押すと、ローカルの擬似（mock）画面ではなく本物の購読画面
  // （ここではモックの「Real subscription session」）に遷移し、その時点では保存処理を呼ばないこと。
  it('uses the real subscription view when an OAuth origin is configured', async () => {
    process.env['QWEN_OAUTH_BASE_URL'] = 'https://auth.qwen.ai';
    const handleProviderSubmit = vi.fn();
    const ui = renderAuthDialog(settings(), {}, { handleProviderSubmit });
    try {
      await waitForSelectedOption(
        ui.lastFrame,
        'Qwen Account with Subscription',
      );
      await pressEnterAndWaitFor(
        ui.stdin,
        ui.lastFrame,
        'Real subscription session',
      );
      expect(ui.lastFrame()).not.toContain('Local Mock');
      expect(handleProviderSubmit).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
    }
  });

  // 【補足】OAuth の接続先環境変数が無くても購読エントリーは表示される（本番の既定値を使うため）。
  it('shows the entry without development or OAuth configuration', () => {
    delete process.env['QWEN_OAUTH_BASE_URL'];
    const { lastFrame, unmount } = renderAuthDialog(settings());
    expect(lastFrame()).toContain('Qwen Account with Subscription');
    unmount();
  });

  // 【補足】SubscriptionDialog に渡された onSwitchProvider を呼ぶと、メニュー全体（QwenCloud など）に戻ること。
  // vi.mocked(SubscriptionDialog).mock.calls.at(-1)![0] で、最後の描画時に渡された props を取り出している。
  it('switches from subscription to the full provider selector', async () => {
    const ui = renderAuthDialog(settings());
    try {
      await waitForSelectedOption(
        ui.lastFrame,
        'Qwen Account with Subscription',
      );
      await pressEnterAndWaitFor(
        ui.stdin,
        ui.lastFrame,
        'Real subscription session',
      );
      const props = vi.mocked(SubscriptionDialog).mock.calls.at(-1)![0];
      props.onSwitchProvider();
      await vi.waitFor(() =>
        expect(ui.lastFrame()).toContain('Custom Provider'),
      );
      expect(ui.lastFrame()).toContain('QwenCloud');
      expect(ui.lastFrame()).toContain('Alibaba ModelStudio');
      expect(ui.lastFrame()).toContain('Third-party Providers');
    } finally {
      ui.unmount();
    }
  });

  // 【補足】DEV 環境変数の値に関係なく購読エントリーが表示されること（開発モード限定機能ではない）。
  it.each([undefined, 'false', 'true'])(
    'shows the subscription entry when DEV=%s',
    (dev) => {
      if (dev === undefined) delete process.env['DEV'];
      else process.env['DEV'] = dev;
      const { lastFrame, unmount } = renderAuthDialog(settings());
      expect(lastFrame()).toContain('Qwen Account with Subscription');
      unmount();
    },
  );
});
