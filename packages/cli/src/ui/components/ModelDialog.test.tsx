/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { render, cleanup, act } from '@testing-library/react';
import process from 'node:process';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ModelDialog, encodeAuxModelSelector } from './ModelDialog.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { DescriptiveRadioButtonSelect } from './shared/DescriptiveRadioButtonSelect.js';
import { ConfigContext } from '../contexts/ConfigContext.js';
import { SettingsContext } from '../contexts/SettingsContext.js';
import { UIStateContext, type UIState } from '../contexts/UIStateContext.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { AuthType, DEFAULT_QWEN_MODEL } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import { SettingScope } from '../../config/settings.js';
import { getFilteredQwenModels } from '../models/availableModels.js';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';

// 【補足】このファイルの役割: `/model` 系コマンドで開くモデル選択ダイアログ ModelDialog（ModelDialog.tsx）の
// 大規模な単体テスト。ModelDialog は通常モード（メインモデルの切り替え）に加え、
// fast / advisor / voice / vision / compaction / image の各補助モデルモードを props のフラグで切り替える。
// 主な検証観点:
// 1. 候補一覧の作り方（認証方式ごとの絞り込み、表示順、モードごとの対象モデル）
// 2. 初期選択（現在の設定値に対応する行を正しくハイライトするか。違うと Enter 一回で設定を上書きしてしまう）
// 3. 選択時の保存内容（settings.setValue のスコープ・キー・値）と Config への反映（switchModel 等）
// 4. 端末の高さに応じた表示件数（maxItemsToShow）の計算
// 5. Esc / 二重入力 / 切替失敗時などの操作上の安全性
// 6. ワークスペース共有設定（.qwen/settings.json）に認証情報入りの URL を書き出さないこと
//
// 【補足】テストの基本手法: 選択リスト部品 DescriptiveRadioButtonSelect を「何も描画しない vi.fn()」に置き換え、
// mockedSelect.mock.calls[n][0] で ModelDialog が渡した props（items / initialIndex / onSelect / maxItemsToShow 等）
// を取り出して検証する。onSelect を直接呼べば「ユーザーがその行を選んだ」操作を再現できる。
// 選択キーの形式は `authType::modelId`（同 ID の別エンドポイントは `authType::modelId\0baseUrl`）、
// ランタイムモデルは `$runtime|authType|modelId`。settings に保存する補助モデル値は `authType:modelId[\0baseUrl]`。

// 【補足】Qwen サブスクリプションのサインイン状態をテストから切り替えるための共有状態。
// vi.hoisted() は vi.mock のファクトリ（ファイル先頭に巻き上げられて import より先に実行される）からも
// 参照できるよう、この初期化自体も先頭へ巻き上げる仕組み。listeners は onChange で登録された通知先。
const account = vi.hoisted(() => ({
  signedIn: true,
  listeners: new Set<() => void>(),
}));
// 【補足】QwenSubscriptionSession を偽クラスに置き換える。isSignedIn は上の account.signedIn を返し、
// onChange はリスナーを登録して解除関数を返す。テストでは account.signedIn を変えてリスナーを呼ぶことで
// 「別の場所でログアウト/ログインした」状況を再現する。
vi.mock('@qwen-code/qwen-code-core/qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    isSignedIn = () => account.signedIn;
    onChange = (listener: () => void) => {
      account.listeners.add(listener);
      return () => account.listeners.delete(listener);
    };
  },
}));

vi.mock('../hooks/useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));
const mockedUseKeypress = vi.mocked(useKeypress);

// 【補足】選択リスト部品は描画せず（null を返す）、渡された props だけを記録させる。
vi.mock('./shared/DescriptiveRadioButtonSelect.js', () => ({
  DescriptiveRadioButtonSelect: vi.fn(() => null),
}));

// Helper to create getAvailableModelsForAuthType mock
// （getAvailableModelsForAuthType のモックを作るヘルパー。QWEN_OAUTH のときだけ Qwen モデル一覧を返す）
// 【補足】初期選択（initialIndex）を検証するテストで、Config モックの getAvailableModelsForAuthType として渡す。
const createMockGetAvailableModelsForAuthType = () =>
  vi.fn((t: AuthType) => {
    if (t === AuthType.QWEN_OAUTH) {
      return getFilteredQwenModels().map((m) => ({
        id: m.id,
        label: m.label,
        authType: AuthType.QWEN_OAUTH,
      }));
    }
    return [];
  });
const mockedSelect = vi.mocked(DescriptiveRadioButtonSelect);

// 【補足】ModelDialog を必要なコンテキスト（Settings / Config / UIState）で包んで描画する共通ヘルパー。
// 引数:
// - props: ModelDialog の props の一部（isFastModelMode 等のモード指定や availableTerminalHeight）。
// - contextValue: Config モックの上書き（テストごとに getModel / getAllConfiguredModels 等を差し替える）。
// - settingsValue: LoadedSettings モックの上書き（merged の設定値など）。
// 戻り値: render 結果に加え、検証用に props / mockConfig / mockSettings / mockHistoryManager /
// recordSlashCommand（セッション記録へのスラッシュコマンド結果の記録）を返す。
// `as unknown as Config` は必要なメソッドだけを持つオブジェクトを Config 型として扱うための二段キャスト。
const renderComponent = (
  props: Partial<React.ComponentProps<typeof ModelDialog>> = {},
  contextValue: Partial<Config> | undefined = undefined,
  settingsValue: Partial<LoadedSettings> | undefined = undefined,
) => {
  const defaultProps = {
    onClose: vi.fn(),
  };
  const combinedProps = { ...defaultProps, ...props };

  const mockSettings = {
    isTrusted: true,
    user: { settings: {} },
    workspace: { settings: {} },
    setValue: vi.fn(),
    ...(settingsValue ?? {}),
  } as unknown as LoadedSettings;

  const recordSlashCommand = vi.fn();

  const mockConfig = {
    // --- Functions used by ModelDialog ---
    // （--- ModelDialog が使う関数 ---）
    getModel: vi.fn(() => DEFAULT_QWEN_MODEL),
    setModel: vi.fn().mockResolvedValue(undefined),
    switchModel: vi.fn().mockResolvedValue(undefined),
    getAuthType: vi.fn(() => 'qwen-oauth'),
    getAllConfiguredModels: vi.fn(() =>
      getFilteredQwenModels().map((m) => ({
        id: m.id,
        label: m.label,
        description: m.description || '',
        authType: AuthType.QWEN_OAUTH,
      })),
    ),
    getModelsConfig: vi.fn(() => ({
      getGenerationConfig: vi.fn(() => ({ baseUrl: undefined })),
    })),
    getActiveRuntimeModelSnapshot: vi.fn(() => undefined),
    getAdvisorModel: vi.fn(() => undefined),
    setAdvisorModel: vi.fn().mockResolvedValue(undefined),
    getChatRecordingService: vi.fn(() => ({ recordSlashCommand })),

    // --- Functions used by ClearcutLogger ---
    // （--- 利用統計ロガー ClearcutLogger が使う関数。モデル切替時のテレメトリ記録で呼ばれる ---）
    getUsageStatisticsEnabled: vi.fn(() => true),
    getSessionId: vi.fn(() => 'mock-session-id'),
    getDebugMode: vi.fn(() => false),
    getContentGeneratorConfig: vi.fn(() => ({
      authType: AuthType.QWEN_OAUTH,
      model: DEFAULT_QWEN_MODEL,
    })),
    getUseModelRouter: vi.fn(() => false),
    getProxy: vi.fn(() => undefined),

    // --- Spread test-specific overrides ---
    // （--- テストごとの上書きを展開する（後勝ちなので上の既定値を置き換える）---）
    ...(contextValue ?? {}),
  } as unknown as Config;

  // ModelDialog only reads historyManager off the UI state; mock just that so
  // selection notices (e.g. the non-image-capable vision warning) are assertable.
  //
  // 日本語
  // ModelDialog が UI 状態から読むのは historyManager だけなので、それだけをモックにする。
  // これで選択時の通知（例: 画像非対応モデルを vision に設定したときの警告）を履歴への追加として検証できる。
  const mockHistoryManager = {
    addItem: vi.fn(),
  } as unknown as UIState['historyManager'];

  const renderResult = render(
    <SettingsContext.Provider value={mockSettings}>
      <ConfigContext.Provider value={mockConfig}>
        <UIStateContext.Provider
          value={{ historyManager: mockHistoryManager } as unknown as UIState}
        >
          <ModelDialog {...combinedProps} />
        </UIStateContext.Provider>
      </ConfigContext.Provider>
    </SettingsContext.Provider>,
  );

  return {
    ...renderResult,
    props: combinedProps,
    mockConfig,
    mockSettings,
    mockHistoryManager,
    recordSlashCommand,
  };
};

describe('<ModelDialog />', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    account.signedIn = true;
    account.listeners.clear();
    // Ensure env-based fallback models don't leak into this suite from the developer environment.
    // （開発者の環境変数 OPENAI_MODEL 等による代替モデルがこのテストに紛れ込まないようにする）
    delete process.env['OPENAI_MODEL'];
    delete process.env['ANTHROPIC_MODEL'];
  });

  afterEach(() => {
    cleanup();
  });

  it('renders the title', () => {
    const { getByText } = renderComponent();
    expect(getByText('Select Model')).toBeDefined();
  });

  // 【補足】ダイアログ表示中に別の場所でサブスクリプションからログアウトしたら、サブスクリプションの行だけを
  // 一覧から隠す。ただし現在のモデル・認証方式は変えず、設定も保存せず、ダイアログも閉じない。
  // 再ログインしたら行が戻ることを検証する（ログイン状態の変化で勝手にモデルが切り替わる事故を防ぐ）。
  // values() は「最後に描画されたときの選択肢の値一覧」を取り出す小さなヘルパー。
  it('hides subscription entries on external logout without changing the selected model and restores them after login', () => {
    const { mockConfig, mockSettings, props } = renderComponent(
      {},
      {
        getModel: () => 'qwen3.8-max',
        getAuthType: () => AuthType.QWEN_SUBSCRIPTION,
        getAllConfiguredModels: () => [
          {
            id: 'qwen3.8-max',
            label: 'Subscription',
            authType: AuthType.QWEN_SUBSCRIPTION,
          },
          {
            id: 'qwen3.8-max',
            label: 'API key model',
            authType: AuthType.USE_OPENAI,
          },
        ],
      },
    );
    const values = () =>
      mockedSelect.mock.calls.at(-1)![0].items.map(({ value }) => value);
    expect(values()).toContain(`${AuthType.QWEN_SUBSCRIPTION}::qwen3.8-max`);
    act(() => {
      account.signedIn = false;
      account.listeners.forEach((listener) => listener());
    });
    expect(values()).not.toContain(
      `${AuthType.QWEN_SUBSCRIPTION}::qwen3.8-max`,
    );
    expect(values()).toContain(`${AuthType.USE_OPENAI}::qwen3.8-max`);
    expect(mockConfig.getModel()).toBe('qwen3.8-max');
    expect(mockConfig.getAuthType()).toBe(AuthType.QWEN_SUBSCRIPTION);
    expect(mockConfig.switchModel).not.toHaveBeenCalled();
    expect(mockSettings.setValue).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
    act(() => {
      account.signedIn = true;
      account.listeners.forEach((listener) => listener());
    });
    expect(values()).toContain(`${AuthType.QWEN_SUBSCRIPTION}::qwen3.8-max`);
  });

  // 【補足】サブスクリプションのモデルを選ぶと switchModel(authType, model, { baseUrl, initializeIfNeeded: true }) で
  // 切り替え、履歴には「Model: qwen3.8-max」だけを表示する。authType・Base URL・API キー（プレースホルダ）など
  // 内部の接続設定を利用者に見せないこと、/model の結果がセッション記録にも同じ内容で残ること、
  // ダイアログが 1 回だけ閉じることを検証する。expect.soft は失敗しても後続の検証を続ける緩いアサーション。
  it('confirms subscription model selection without exposing API configuration', async () => {
    const model = 'qwen3.8-max';
    const baseUrl = 'https://api.qwen.ai/compatible-mode/v1';
    const { mockConfig, mockHistoryManager, recordSlashCommand, props } =
      renderComponent(
        {},
        {
          getAuthType: () => AuthType.QWEN_SUBSCRIPTION,
          getModel: () => model,
          getAllConfiguredModels: () => [
            {
              id: model,
              label: model,
              authType: AuthType.QWEN_SUBSCRIPTION,
              baseUrl,
            },
          ],
          getContentGeneratorConfig: () => ({
            authType: AuthType.QWEN_SUBSCRIPTION,
            model,
            baseUrl,
            apiKey: 'qwen-subscription-placeholder',
          }),
        },
      );
    const select = mockedSelect.mock.calls.at(-1)![0];
    const option = select.items.find(
      (item) =>
        typeof item.value === 'string' &&
        item.value.startsWith(`${AuthType.QWEN_SUBSCRIPTION}::`),
    );
    expect(option).toBeDefined();
    await act(async () => {
      await select.onSelect(option!.value);
    });
    expect(mockConfig.switchModel).toHaveBeenCalledWith(
      AuthType.QWEN_SUBSCRIPTION,
      model,
      { baseUrl, initializeIfNeeded: true },
    );
    const feedback = vi
      .mocked(mockHistoryManager.addItem)
      .mock.calls.at(-1)![0];
    expect.soft(feedback).toEqual({ type: 'info', text: 'Model: qwen3.8-max' });
    expect
      .soft(JSON.stringify(feedback))
      .not.toMatch(/authType|Base URL|API key|compatible-mode|placeholder/);
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [{ type: 'info', text: 'Model: qwen3.8-max' }],
    });
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it('passes all model options to DescriptiveRadioButtonSelect', () => {
    renderComponent();
    expect(mockedSelect).toHaveBeenCalledTimes(1);

    const props = mockedSelect.mock.calls[0][0];
    expect(props.items).toHaveLength(getFilteredQwenModels().length);
    // coder-model is the only model and it has vision capability
    // （coder-model が唯一のモデルで、画像入力（vision）にも対応している）
    expect(props.items[0].value).toBe(
      `${AuthType.QWEN_OAUTH}::${DEFAULT_QWEN_MODEL}`,
    );
    expect(props.showNumbers).toBe(true);
  });

  // 【補足】表示順の検証: サブスクリプションのモデルはゲートウェイ（設定）で返された順のまま先頭に並び、
  // その後にランタイムモデル（$runtime|...）、通常の API キー型プロバイダーが続く。
  // 初期選択は現在のモデル（openai::api）であることも確認する。
  it('shows subscription models in gateway order ahead of other providers', () => {
    renderComponent(
      {},
      {
        getAuthType: () => AuthType.USE_OPENAI,
        getModel: () => 'api',
        getAllConfiguredModels: () => [
          {
            id: 'runtime',
            label: 'Runtime',
            authType: AuthType.USE_OPENAI,
            isRuntimeModel: true,
            runtimeSnapshotId: '$runtime|openai|runtime',
          },
          { id: 'api', label: 'API', authType: AuthType.USE_OPENAI },
          {
            id: 'qwen4',
            label: 'Qwen4',
            authType: AuthType.QWEN_SUBSCRIPTION,
          },
          {
            id: 'qwen3.8-flash',
            label: 'Flash',
            authType: AuthType.QWEN_SUBSCRIPTION,
          },
          {
            id: 'qwen3.8-max',
            label: 'Max',
            authType: AuthType.QWEN_SUBSCRIPTION,
          },
        ],
      },
    );
    const select = mockedSelect.mock.calls[0][0];
    expect(select.items.map(({ value }) => value)).toEqual([
      'qwen-subscription::qwen4',
      'qwen-subscription::qwen3.8-flash',
      'qwen-subscription::qwen3.8-max',
      '$runtime|openai|runtime',
      'openai::api',
    ]);
    expect(select.items[select.initialIndex!]?.value).toBe('openai::api');
  });

  // 【補足】ここから Advisor モード（isAdvisorModelMode）のテスト。Advisor は実行役（executor）のメインモデルに
  // 助言する別モデルで、settings の advisorModel に保存される。一覧の先頭には常に「オフ」（$advisor-off）が入る。
  // このテストは候補が 1 つも無くても「オフ」だけは選べ、選ぶと setAdvisorModel(undefined) と
  // advisorModel='' の保存が行われ、メインモデルは切り替えないことを検証する。
  it('can turn Advisor off when no models are available', async () => {
    const { mockSettings, mockConfig, props } = renderComponent(
      { isAdvisorModelMode: true },
      {
        getAuthType: () => AuthType.USE_OPENAI,
        getAdvisorModel: () => 'unavailable-advisor',
        getAllConfiguredModels: () => [],
      },
    );
    const select = mockedSelect.mock.calls[0][0];
    expect(select.items.map(({ value }) => value)).toEqual(['$advisor-off']);
    await act(async () => {
      await select.onSelect('$advisor-off');
    });
    expect(mockConfig.setAdvisorModel).toHaveBeenCalledWith(undefined);
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'advisorModel',
      '',
    );
    expect(mockConfig.switchModel).not.toHaveBeenCalled();
    expect(props.onClose).toHaveBeenCalled();
  });

  // 【補足】同じモデル ID でも registryBaseUrl（設定のモデルレジストリで明示したエンドポイント）の有無で
  // 別の行になる。保存値 `openai:advisor\0<endpoint>` に一致する行（3 番目）が初期選択になり、
  // それを選ぶと同じセレクター文字列がそのまま保存・反映されることを検証する。
  it('persists and highlights the selected Advisor registry endpoint', async () => {
    const endpoint = 'https://advisor.example/v1';
    const selector = `openai:advisor\0${endpoint}`;
    const { mockSettings, mockConfig } = renderComponent(
      { isAdvisorModelMode: true },
      {
        getAuthType: () => AuthType.USE_OPENAI,
        getAdvisorModel: () => selector,
        getAllConfiguredModels: () => [
          {
            id: 'advisor',
            label: 'Default endpoint',
            authType: AuthType.USE_OPENAI,
            baseUrl: endpoint,
          },
          {
            id: 'advisor',
            label: 'Explicit endpoint',
            authType: AuthType.USE_OPENAI,
            baseUrl: endpoint,
            registryBaseUrl: endpoint,
          },
        ],
      },
    );
    const select = mockedSelect.mock.calls[0][0];
    const selectedKey = `openai::advisor\0${endpoint}`;
    expect(select.items.map(({ value }) => value)).toEqual([
      '$advisor-off',
      'openai::advisor',
      selectedKey,
    ]);
    expect(select.initialIndex).toBe(2);
    await act(async () => {
      await select.onSelect(selectedKey);
    });
    expect(mockConfig.setAdvisorModel).toHaveBeenCalledWith(selector);
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'advisorModel',
      selector,
    );
  });

  // 【補足】Advisor の候補には vision 専用（visionOnly）モデルを含めない。通常モデルを選ぶと
  // `openai:advisor-model\0`（registryBaseUrl が無いので \0 の後ろは空）として保存され、
  // 実行役のメインモデルは切り替えない（switchModel が呼ばれない）ことを検証する。
  it('lists Off and persists an Advisor model without switching the executor', async () => {
    const setAdvisorModel = vi.fn().mockResolvedValue(undefined);
    const switchModel = vi.fn();
    const { mockSettings, props } = renderComponent(
      { isAdvisorModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getModel: vi.fn(() => 'executor-model'),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'advisor-model',
            label: 'Advisor Model',
            authType: AuthType.USE_OPENAI,
          },
          {
            id: 'vision-only',
            label: 'Vision Only',
            authType: AuthType.USE_OPENAI,
            visionOnly: true,
          },
        ]),
        setAdvisorModel,
        switchModel,
      },
      { merged: {} },
    );
    const select = mockedSelect.mock.calls[0][0];

    expect(select.items.map((item) => item.value)).toEqual([
      '$advisor-off',
      `${AuthType.USE_OPENAI}::advisor-model`,
    ]);
    await select.onSelect(`${AuthType.USE_OPENAI}::advisor-model`);

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'advisorModel',
      `${AuthType.USE_OPENAI}:advisor-model\0`,
    );
    expect(setAdvisorModel).toHaveBeenCalledWith(
      `${AuthType.USE_OPENAI}:advisor-model\0`,
    );
    expect(switchModel).not.toHaveBeenCalled();
    expect(props.onClose).toHaveBeenCalled();
  });

  // 【補足】setAdvisorModel が false を返す（Advisor ツールが無効で設定を受け付けない）場合は、
  // settings に保存せず、ダイアログも閉じないことを検証する（実際には効かない設定を保存しないため）。
  it('does not persist an Advisor model when the tool is disabled', async () => {
    const setAdvisorModel = vi.fn().mockResolvedValue(false);
    const { mockSettings, props } = renderComponent(
      { isAdvisorModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getModel: vi.fn(() => 'executor-model'),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'advisor-model',
            label: 'Advisor Model',
            authType: AuthType.USE_OPENAI,
          },
        ]),
        setAdvisorModel,
      },
      { merged: {} },
    );
    const select = mockedSelect.mock.calls[0][0];

    await select.onSelect(`${AuthType.USE_OPENAI}::advisor-model`);

    expect(mockSettings.setValue).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  // 【補足】設定済みの Advisor モデルが一覧に無い（古い設定）場合でも、初期選択を「オフ」にしない。
  // オフが選ばれた状態だと Enter 一回で Advisor が無効化されてしまうため、最初の実モデル（index 1）を選ぶ。
  it('does not default to Off when the configured Advisor model is unavailable', async () => {
    const setAdvisorModel = vi.fn().mockResolvedValue(undefined);
    const { mockSettings } = renderComponent(
      { isAdvisorModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAdvisorModel: vi.fn(() => 'stale-advisor-model'),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'available-advisor-model',
            label: 'Available Advisor Model',
            authType: AuthType.USE_OPENAI,
          },
        ]),
        setAdvisorModel,
      },
    );
    const select = mockedSelect.mock.calls[0][0];

    expect(select.initialIndex).toBe(1);
    await select.onSelect(select.items[1]!.value);

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'advisorModel',
      `${AuthType.USE_OPENAI}:available-advisor-model\0`,
    );
    expect(setAdvisorModel).toHaveBeenCalledWith(
      `${AuthType.USE_OPENAI}:available-advisor-model\0`,
    );
  });

  // 【補足】advisorModel='fast' は「fast モデル設定と同じものを Advisor に使う」という特別値。
  // 通常 Advisor 候補から除外される fast 専用（fastOnly）モデルでも、それが現在の fast モデルなら
  // 一覧に出して初期選択にすることを検証する。
  it('shows and selects the fast-only model configured as Advisor fast', () => {
    renderComponent(
      { isAdvisorModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAdvisorModel: vi.fn(() => 'fast'),
        getFastModel: vi.fn(() => `${AuthType.USE_OPENAI}:fast-advisor-model`),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'fast-advisor-model',
            label: 'Fast Advisor Model',
            authType: AuthType.USE_OPENAI,
            fastOnly: true,
          },
        ]),
      },
    );
    const select = mockedSelect.mock.calls[0][0];

    expect(select.items.map((item) => item.value)).toEqual([
      '$advisor-off',
      `${AuthType.USE_OPENAI}::fast-advisor-model`,
    ]);
    expect(select.initialIndex).toBe(1);
  });

  // 【補足】ランタイムモデル（設定ファイルではなく実行時に指定されたモデル。キーは $runtime|authType|id）も
  // Advisor モードの一覧に表示し、初期選択にできることを検証する。
  it('shows the active runtime model in Advisor mode', () => {
    renderComponent(
      { isAdvisorModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAdvisorModel: vi.fn(() => 'runtime-advisor'),
        getModel: vi.fn(() => 'runtime-advisor'),
        getContentGeneratorConfig: vi.fn(() => ({
          authType: AuthType.USE_OPENAI,
          model: 'runtime-advisor',
        })),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'runtime-advisor',
            label: 'Runtime Advisor',
            authType: AuthType.USE_OPENAI,
            isRuntimeModel: true,
            runtimeSnapshotId: '$runtime|openai|runtime-advisor',
          },
        ]),
      },
    );
    const select = mockedSelect.mock.calls[0][0];

    expect(select.items.map((item) => item.value)).toEqual([
      '$advisor-off',
      '$runtime|openai|runtime-advisor',
    ]);
    expect(select.initialIndex).toBe(1);
  });

  // 【補足】Advisor に fast 専用モデルが直接（authType:id 形式で）保存されている場合も、
  // その行を一覧に残してハイライトすることを検証（表示から消えると設定の現状が分からなくなるため）。
  it('keeps the persisted fast-only Advisor model listed and highlighted', () => {
    renderComponent(
      { isAdvisorModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAdvisorModel: vi.fn(
          () => `${AuthType.USE_OPENAI}:fast-advisor-model`,
        ),
        getFastModel: vi.fn(() => `${AuthType.USE_OPENAI}:fast-advisor-model`),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'fast-advisor-model',
            label: 'Fast Advisor Model',
            authType: AuthType.USE_OPENAI,
            fastOnly: true,
          },
          {
            id: 'regular-advisor-model',
            label: 'Regular Advisor Model',
            authType: AuthType.USE_OPENAI,
          },
        ]),
      },
    );
    const select = mockedSelect.mock.calls[0][0];

    expect(select.items.map((item) => item.value)).toEqual([
      '$advisor-off',
      `${AuthType.USE_OPENAI}::fast-advisor-model`,
      `${AuthType.USE_OPENAI}::regular-advisor-model`,
    ]);
    expect(select.initialIndex).toBe(1);
  });

  // 【補足】例外的に表示されるのは「現在の fast モデル」の fast 専用モデルだけで、それ以外の fast 専用モデル
  // （fast-mini）は一覧に出さず、仮に onSelect で直接指定されても保存しないことを検証する。
  it('does not list or persist other fast-only models in Advisor mode', async () => {
    const setAdvisorModel = vi.fn().mockResolvedValue(undefined);
    const { mockSettings } = renderComponent(
      { isAdvisorModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAdvisorModel: vi.fn(() => 'fast'),
        getFastModel: vi.fn(() => `${AuthType.USE_OPENAI}:fast-flash`),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'fast-flash',
            label: 'Fast Flash',
            authType: AuthType.USE_OPENAI,
            fastOnly: true,
          },
          {
            id: 'fast-mini',
            label: 'Fast Mini',
            authType: AuthType.USE_OPENAI,
            fastOnly: true,
          },
          {
            id: 'regular-advisor-model',
            label: 'Regular Advisor Model',
            authType: AuthType.USE_OPENAI,
          },
        ]),
        setAdvisorModel,
      },
    );
    const select = mockedSelect.mock.calls[0][0];

    expect(select.items.map((item) => item.value)).toEqual([
      '$advisor-off',
      `${AuthType.USE_OPENAI}::fast-flash`,
      `${AuthType.USE_OPENAI}::regular-advisor-model`,
    ]);

    await select.onSelect(`${AuthType.USE_OPENAI}::fast-mini`);

    expect(mockSettings.setValue).not.toHaveBeenCalled();
    expect(setAdvisorModel).not.toHaveBeenCalled();
  });

  // 【補足】ここから表示件数（maxItemsToShow）の計算テスト。計算式（ModelDialog.tsx）は
  //   max(1, min(上限 10, floor((使える高さ − 固定装飾 14 行 − エラー表示行) ÷ 1 項目の行数)))
  // 1 項目の行数は説明文が無ければ 1 行、あれば 2 行。
  // このテストは高さ 20・説明なし → floor((20 − 14) / 1) = 6 件になることを検証する。
  it('caps visible model options to the available dialog height', () => {
    renderComponent(
      { availableTerminalHeight: 20 },
      {
        getModel: vi.fn(() => 'model-1'),
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAllConfiguredModels: vi.fn(() =>
          Array.from({ length: 12 }, (_, i) => ({
            id: `model-${i + 1}`,
            label: `Model ${i + 1}`,
            description: '',
            authType: AuthType.USE_OPENAI,
          })),
        ),
      },
    );

    const props = mockedSelect.mock.calls[0][0];
    expect(props.items).toHaveLength(12);
    expect(props.maxItemsToShow).toBe(6);
    // The picker deliberately leaves the ▲/▼ scroll indicators off: they are
    // two always-rendered chrome rows better spent on two more entries.
    // （このピッカーは ▲/▼ のスクロール表示を意図的に出さない: 常に描画される 2 行の装飾なので、
    //   その分をモデル 2 件の表示に使う方がよいため）
    expect(props.showScrollArrows).toBeUndefined();
  });

  // 【補足】高さ 5 では (5 − 14) が負になるが、最低 1 件は表示する（0 件だと何も選べなくなる）。
  it('floors visible model options to 1 when the terminal is very short', () => {
    renderComponent(
      { availableTerminalHeight: 5 },
      {
        getModel: vi.fn(() => 'model-1'),
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAllConfiguredModels: vi.fn(() =>
          Array.from({ length: 12 }, (_, i) => ({
            id: `model-${i + 1}`,
            label: `Model ${i + 1}`,
            description: '',
            authType: AuthType.USE_OPENAI,
          })),
        ),
      },
    );

    const props = mockedSelect.mock.calls[0][0];
    expect(props.maxItemsToShow).toBe(1);
  });

  // 【補足】説明文があると 1 項目 2 行になるので、高さ 20 → floor((20 − 14) / 2) = 3 件。
  it('accounts for the taller two-row option height when descriptions are present', () => {
    renderComponent(
      { availableTerminalHeight: 20 },
      {
        getModel: vi.fn(() => 'model-1'),
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAllConfiguredModels: vi.fn(() =>
          Array.from({ length: 12 }, (_, i) => ({
            id: `model-${i + 1}`,
            label: `Model ${i + 1}`,
            description: `Description ${i + 1}`,
            authType: AuthType.USE_OPENAI,
          })),
        ),
      },
    );

    const props = mockedSelect.mock.calls[0][0];
    expect(props.maxItemsToShow).toBe(3);
  });

  // 【補足】availableTerminalHeight が渡されない（高さ不明）場合は上限値 10 件をそのまま使う。
  it('falls back to the default max item count when no terminal height is given', () => {
    renderComponent(
      {},
      {
        getModel: vi.fn(() => 'model-1'),
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAllConfiguredModels: vi.fn(() =>
          Array.from({ length: 12 }, (_, i) => ({
            id: `model-${i + 1}`,
            label: `Model ${i + 1}`,
            description: '',
            authType: AuthType.USE_OPENAI,
          })),
        ),
      },
    );

    const props = mockedSelect.mock.calls[0][0];
    expect(props.maxItemsToShow).toBe(10);
  });

  it('clamps visible model options to the default max when the terminal is tall', () => {
    renderComponent(
      { availableTerminalHeight: 100 },
      {
        getModel: vi.fn(() => 'model-1'),
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAllConfiguredModels: vi.fn(() =>
          Array.from({ length: 12 }, (_, i) => ({
            id: `model-${i + 1}`,
            label: `Model ${i + 1}`,
            description: '',
            authType: AuthType.USE_OPENAI,
          })),
        ),
      },
    );

    // floor((100 - 14) / 1) = 86 rows of budget, clamped to the 10-item max.
    // （使える行数は floor((100 − 14) / 1) = 86 行あるが、上限の 10 件に切り詰められる）
    const props = mockedSelect.mock.calls[0][0];
    expect(props.maxItemsToShow).toBe(10);
  });

  // 【補足】モデル切替が失敗（switchModel が reject）してエラーメッセージが表示されたら、
  // その行数分だけ表示件数を減らしてダイアログが画面からはみ出さないようにすることを検証する。
  it('shrinks visible model options to leave room for a displayed error message', async () => {
    const switchModel = vi.fn().mockRejectedValue(new Error('network down'));

    renderComponent(
      { availableTerminalHeight: 20 },
      {
        getModel: vi.fn(() => 'model-1'),
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        switchModel,
        getAllConfiguredModels: vi.fn(() =>
          Array.from({ length: 12 }, (_, i) => ({
            id: `model-${i + 1}`,
            label: `Model ${i + 1}`,
            description: '',
            authType: AuthType.USE_OPENAI,
          })),
        ),
      },
    );

    const initialProps = mockedSelect.mock.calls[0][0];
    expect(initialProps.maxItemsToShow).toBe(6);

    await act(async () => {
      await initialProps.onSelect(initialProps.items[0].value);
    });

    const propsAfterError =
      mockedSelect.mock.calls[mockedSelect.mock.calls.length - 1][0];
    // errorMessage = "Failed to switch model to 'model-1'.\n\nnetwork down"
    // (3 lines) -> errorMessageRows = 2 + 3 = 5 ->
    // max(1, floor((20 - 14 - 5) / 1)) = 1.
    //
    // 日本語
    // エラーメッセージ "Failed to switch model to 'model-1'.\n\nnetwork down" は 3 行
    // → エラー表示行 = 2（前後の余白）+ 3 = 5 → max(1, floor((20 − 14 − 5) / 1)) = 1 件。
    expect(propsAfterError.maxItemsToShow).toBe(1);
  });

  // 【補足】サブスクリプションで取得（discover）したモデルは、既知のモデル名でなくてもすべて一覧に出し、
  // 選ぶとそのモデルへ切り替えられることを検証（固定の許可リストで絞り込まないため）。
  it('shows every discovered subscription model in the selector', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    renderComponent(
      {},
      {
        getAuthType: vi.fn(() => AuthType.QWEN_SUBSCRIPTION),
        getModel: vi.fn(() => 'independent-alpha'),
        getAllConfiguredModels: vi.fn(() =>
          ['independent-alpha', 'independent-beta'].map((id) => ({
            id,
            label: id,
            authType: AuthType.QWEN_SUBSCRIPTION,
          })),
        ),
        switchModel,
      },
    );
    const select = mockedSelect.mock.calls[0][0];
    expect(select.items.map((item) => item.value)).toEqual([
      'qwen-subscription::independent-alpha',
      'qwen-subscription::independent-beta',
    ]);
    await act(async () => {
      await select.onSelect('qwen-subscription::independent-beta');
    });
    expect(switchModel).toHaveBeenCalledWith(
      AuthType.QWEN_SUBSCRIPTION,
      'independent-beta',
      expect.any(Object),
    );
  });

  // 【補足】Qwen OAuth（旧方式。提供終了）のモデルは、現在の認証方式が別（OpenAI 互換）のときは一覧に出さない。
  it('hides discontinued qwen-oauth models for other auth types', () => {
    renderComponent(
      {},
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: DEFAULT_QWEN_MODEL,
            label: DEFAULT_QWEN_MODEL,
            authType: AuthType.QWEN_OAUTH,
          },
          {
            id: 'gpt-4',
            label: 'GPT-4',
            authType: AuthType.USE_OPENAI,
          },
        ]),
      },
    );

    const items = mockedSelect.mock.calls[0][0].items;
    expect(items).toHaveLength(1);
    expect(items[0].value).toBe(`${AuthType.USE_OPENAI}::gpt-4`);
  });

  // 【補足】ここから初期選択（initialIndex）の基本テスト。Config.getModel() の現在モデルの位置が初期選択になる。
  // toHaveBeenCalledWith の第 2 引数 undefined は、関数コンポーネントが呼ばれるときの 2 番目の引数
  // （React が内部的に渡す値。通常は undefined）に合わせるためのもの【推測】。
  it('initializes with the model from ConfigContext', () => {
    const mockGetModel = vi.fn(() => DEFAULT_QWEN_MODEL);
    renderComponent(
      {},
      {
        getModel: mockGetModel,
        getAvailableModelsForAuthType:
          createMockGetAvailableModelsForAuthType(),
      },
    );

    expect(mockGetModel).toHaveBeenCalled();
    // Calculate expected index dynamically based on model list
    // （期待するインデックスはモデル一覧から動的に求める。一覧の内容が変わってもテストが壊れないように）
    const qwenModels = getFilteredQwenModels();
    const expectedIndex = qwenModels.findIndex(
      (m) => m.id === DEFAULT_QWEN_MODEL,
    );
    expect(mockedSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        initialIndex: expectedIndex,
      }),
      undefined,
    );
  });

  it('initializes with default coder model if context is not provided', () => {
    renderComponent({}, undefined);

    expect(mockedSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        initialIndex: 0,
      }),
      undefined,
    );
  });

  it('initializes with default coder model if getModel returns undefined', () => {
    const mockGetModel = vi.fn(() => undefined as unknown as string);
    renderComponent(
      {},
      {
        getModel: mockGetModel,
        getAvailableModelsForAuthType:
          createMockGetAvailableModelsForAuthType(),
      },
    );

    expect(mockGetModel).toHaveBeenCalled();

    // When getModel returns undefined, preferredModel falls back to DEFAULT_QWEN_MODEL
    // which has index 0, so initialIndex should be 0
    // （getModel が undefined を返すと、優先モデルは DEFAULT_QWEN_MODEL にフォールバックする。
    //   それは index 0 なので initialIndex は 0 になるはず）
    expect(mockedSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        initialIndex: 0,
      }),
      undefined,
    );
    expect(mockedSelect).toHaveBeenCalledTimes(1);
  });

  it('blocks qwen-oauth model selection with an error message (discontinued)', async () => {
    const { props, mockConfig } = renderComponent(
      {},
      {
        getAvailableModelsForAuthType: vi.fn((t: AuthType) => {
          if (t === AuthType.QWEN_OAUTH) {
            return getFilteredQwenModels().map((m) => ({
              id: m.id,
              label: m.label,
              authType: AuthType.QWEN_OAUTH,
            }));
          }
          return [];
        }),
      },
    );

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    expect(childOnSelect).toBeDefined();

    await childOnSelect(`${AuthType.QWEN_OAUTH}::${DEFAULT_QWEN_MODEL}`);

    // qwen-oauth is discontinued — switchModel should NOT be called
    // （qwen-oauth は提供終了したので switchModel は呼ばれてはいけない）
    expect(mockConfig?.switchModel).not.toHaveBeenCalled();
    // Dialog should NOT close (user stays in the dialog to see the error)
    // （ダイアログは閉じない。利用者がダイアログ内でエラーを読めるようにするため）
    expect(props.onClose).not.toHaveBeenCalled();
  });

  // 【補足】通常のメインモデル切替の基本形。OpenAI 互換モデルを選ぶと:
  // 1. switchModel(authType, id, { baseUrl, initializeIfNeeded: true }) で実行中のモデルを切り替える。
  // 2. User スコープの settings に model.name / model.baseUrl / security.auth.selectedType を保存する
  //    （次回起動時も同じモデル・認証方式で始まるようにするため）。
  // 3. ダイアログを 1 回閉じる。
  it('calls config.switchModel and onClose when selecting a non-OAuth model', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const getAuthType = vi.fn(() => AuthType.USE_OPENAI);
    const getAvailableModelsForAuthType = vi.fn((t: AuthType) => {
      if (t === AuthType.USE_OPENAI) {
        return [{ id: 'gpt-4', label: 'GPT-4', authType: t }];
      }
      if (t === AuthType.QWEN_OAUTH) {
        return getFilteredQwenModels().map((m) => ({
          id: m.id,
          label: m.label,
          authType: AuthType.QWEN_OAUTH,
        }));
      }
      return [];
    });

    const { props, mockSettings } = renderComponent({}, {
      getModel: vi.fn(() => 'gpt-4'),
      getAuthType,
      switchModel,
      getAvailableModelsForAuthType,
      getAllConfiguredModels: vi.fn(() => [
        ...getFilteredQwenModels().map((m) => ({
          id: m.id,
          label: m.label,
          description: m.description || '',
          authType: AuthType.QWEN_OAUTH,
        })),
        {
          id: 'gpt-4',
          label: 'GPT-4',
          description: 'GPT-4 model',
          authType: AuthType.USE_OPENAI,
        },
      ]),
      getContentGeneratorConfig: vi.fn(() => ({
        authType: AuthType.USE_OPENAI,
        model: 'gpt-4',
      })),
    } as unknown as Partial<Config>);

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    expect(childOnSelect).toBeDefined();

    // Select a non-OAuth model (USE_OPENAI)
    // （OAuth ではないモデル（USE_OPENAI）を選ぶ）
    await childOnSelect(`${AuthType.USE_OPENAI}::gpt-4`);

    expect(switchModel).toHaveBeenCalledWith(AuthType.USE_OPENAI, 'gpt-4', {
      baseUrl: undefined,
      initializeIfNeeded: true,
    });
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'model.name',
      'gpt-4',
    );
    // The selected provider has no baseUrl, so the disambiguator must be
    // cleared with an empty-string tombstone (overrides any lower-scope value).
    // （選んだプロバイダーには baseUrl が無いので、同 ID のモデルを見分けるための baseUrl は
    //   空文字の「墓標（tombstone）」で明示的に消す。これで下位スコープに残る古い値も上書きされる）
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'model.baseUrl',
      '',
    );
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'security.auth.selectedType',
      AuthType.USE_OPENAI,
    );
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】同じモデル ID（qwen3.7-max）を別々のエンドポイント（Token Plan / IdeaLab）で提供している場合、
  // どちらを選んだかを次回起動時にも区別できるよう、model.name と一緒に model.baseUrl も保存することを検証。
  // 選択キーは `authType::id\0baseUrl` の形で 2 つの行を区別している。
  it('persists model.baseUrl alongside model.name when the selected provider has a baseUrl', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const { props, mockSettings } = renderComponent({}, {
      getModel: vi.fn(() => 'qwen3.7-max'),
      getAuthType: vi.fn(() => AuthType.USE_OPENAI),
      switchModel,
      getAllConfiguredModels: vi.fn(() => [
        {
          id: 'qwen3.7-max',
          label: '[Token Plan] qwen3.7-max',
          description: '',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://token-plan.example.com/v1',
          envKey: 'TOKEN_PLAN_KEY',
        },
        {
          id: 'qwen3.7-max',
          label: '[IdeaLab] qwen3.7-max',
          description: '',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://idealab.example.com/v1',
          envKey: 'IDEALAB_KEY',
        },
      ]),
      getContentGeneratorConfig: vi.fn(() => ({
        authType: AuthType.USE_OPENAI,
        model: 'qwen3.7-max',
        baseUrl: 'https://idealab.example.com/v1',
      })),
    } as unknown as Partial<Config>);

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    // Select the IdeaLab entry (second provider with the same id).
    // （同じ ID を持つ 2 番目のプロバイダー、IdeaLab の行を選ぶ）
    await childOnSelect(
      `${AuthType.USE_OPENAI}::qwen3.7-max\0https://idealab.example.com/v1`,
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'qwen3.7-max',
      {
        baseUrl: 'https://idealab.example.com/v1',
        initializeIfNeeded: true,
      },
    );
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'model.name',
      'qwen3.7-max',
    );
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'model.baseUrl',
      'https://idealab.example.com/v1',
    );
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('falls back to the picker entry baseUrl when switchModel does not propagate it', async () => {
    // Regression guard for the `after?.baseUrl ?? selectedEntry?.model.baseUrl`
    // fallback: if switchModel succeeds but getContentGeneratorConfig returns a
    // config WITHOUT baseUrl, the disambiguator must still be persisted from the
    // selected picker entry's baseUrl — otherwise an empty-string tombstone would
    // be written and the wrong same-id provider would resolve on next launch.
    //
    // 日本語
    // `after?.baseUrl ?? selectedEntry?.model.baseUrl` というフォールバックの回帰防止テスト。
    // switchModel は成功したが getContentGeneratorConfig が baseUrl を含まない設定を返した場合でも、
    // 識別用の baseUrl は選んだピッカー行の baseUrl から保存されなければならない。
    // さもないと空文字の墓標が書き込まれ、次回起動時に同じ ID の別プロバイダーが選ばれてしまう。
    // 【補足】`after` は切替後に Config から読み直した実際の設定。`??` は左辺が null/undefined のときだけ右辺を使う。
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const { props, mockSettings } = renderComponent({}, {
      getModel: vi.fn(() => 'qwen3.7-max'),
      getAuthType: vi.fn(() => AuthType.USE_OPENAI),
      switchModel,
      getAllConfiguredModels: vi.fn(() => [
        {
          id: 'qwen3.7-max',
          label: '[Token Plan] qwen3.7-max',
          description: '',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://token-plan.example.com/v1',
          envKey: 'TOKEN_PLAN_KEY',
        },
        {
          id: 'qwen3.7-max',
          label: '[IdeaLab] qwen3.7-max',
          description: '',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://idealab.example.com/v1',
          envKey: 'IDEALAB_KEY',
        },
      ]),
      // Resolved config has NO baseUrl, so `after?.baseUrl` is undefined and the
      // `?? selectedEntry?.model.baseUrl` fallback must supply the disambiguator.
      // （解決後の設定に baseUrl が無いので `after?.baseUrl` は undefined になり、
      //   `?? selectedEntry?.model.baseUrl` のフォールバックが識別用の値を補う必要がある）
      getContentGeneratorConfig: vi.fn(() => ({
        authType: AuthType.USE_OPENAI,
        model: 'qwen3.7-max',
      })),
    } as unknown as Partial<Config>);

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    // Select the IdeaLab entry (second provider with the same id).
    // （同じ ID を持つ 2 番目のプロバイダー、IdeaLab の行を選ぶ）
    await childOnSelect(
      `${AuthType.USE_OPENAI}::qwen3.7-max\0https://idealab.example.com/v1`,
    );

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'model.name',
      'qwen3.7-max',
    );
    // baseUrl comes from the picker entry, not the (baseUrl-less) resolved config.
    // （baseUrl は baseUrl を持たない解決後の設定ではなく、ピッカーの行から取られる）
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'model.baseUrl',
      'https://idealab.example.com/v1',
    );
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】ハイライト中モデルの詳細パネルに、入力モダリティ（text · image · video）と
  // コンテキストウィンドウ（1,000,000 tokens）が表示されることを検証。ここは選択部品のモックではなく
  // ModelDialog 自身が描画する部分なので、@testing-library の getByText で DOM（jsdom）から探している。
  it('shows MiniMax-M3 image + video modality and 1M context details', () => {
    const { getByText } = renderComponent({}, {
      getModel: vi.fn(() => 'MiniMax-M3'),
      getAuthType: vi.fn(() => AuthType.USE_OPENAI),
      getAllConfiguredModels: vi.fn(() => [
        {
          id: 'MiniMax-M3',
          label: '[MiniMax] MiniMax-M3',
          description: '',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://api.minimaxi.com/v1',
          envKey: 'MINIMAX_API_KEY',
          modalities: { image: true, video: true },
          contextWindowSize: 1000000,
        },
      ]),
      getModelsConfig: vi.fn(() => ({
        getGenerationConfig: vi.fn(() => ({
          baseUrl: 'https://api.minimaxi.com/v1',
        })),
      })),
    } as unknown as Partial<Config>);

    expect(getByText('Modality:')).toBeDefined();
    expect(getByText('text · image · video')).toBeDefined();
    expect(getByText('Context Window:')).toBeDefined();
    expect(getByText('1,000,000 tokens')).toBeDefined();
  });

  // 【補足】プロバイダーの API キーが settings.json の env（例: MINIMAX_API_KEY）にだけ書かれている場合、
  // switchModel を呼ぶ「前」に process.env へ反映（hydrate）しておく必要がある。
  // switchModel のモック内で環境変数がすでに設定済みであることを確かめ、順序を検証している。
  // try/finally で元の環境変数を必ず復元し、他テストへの影響を防ぐ。
  it('hydrates provider API key env from settings.env before switching', async () => {
    const previousMinimaxKey = process.env['MINIMAX_API_KEY'];
    delete process.env['MINIMAX_API_KEY'];

    try {
      const switchModel = vi.fn().mockImplementation(async () => {
        expect(process.env['MINIMAX_API_KEY']).toBe('sk-minimax-from-settings');
      });

      renderComponent(
        {},
        {
          getModel: vi.fn(() => 'MiniMax-M2.7'),
          getAuthType: vi.fn(() => AuthType.USE_OPENAI),
          switchModel,
          getAllConfiguredModels: vi.fn(() => [
            {
              id: 'MiniMax-M3',
              label: '[MiniMax] MiniMax-M3',
              description: '',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://api.minimaxi.com/v1',
              envKey: 'MINIMAX_API_KEY',
              modalities: { image: true, video: true },
              contextWindowSize: 1000000,
            },
          ]),
          getModelsConfig: vi.fn(() => ({
            getGenerationConfig: vi.fn(() => ({
              baseUrl: 'https://api.minimaxi.com/v1',
            })),
          })),
          getContentGeneratorConfig: vi.fn(() => ({
            authType: AuthType.USE_OPENAI,
            model: 'MiniMax-M3',
            apiKey: 'sk-minimax-from-settings',
            baseUrl: 'https://api.minimaxi.com/v1',
          })),
        } as unknown as Partial<Config>,
        {
          merged: {
            env: { MINIMAX_API_KEY: 'sk-minimax-from-settings' },
          },
        } as unknown as Partial<LoadedSettings>,
      );

      const selected = mockedSelect.mock.calls[0][0].items[0].value;
      await mockedSelect.mock.calls[0][0].onSelect(selected);

      expect(switchModel).toHaveBeenCalledWith(
        AuthType.USE_OPENAI,
        'MiniMax-M3',
        { baseUrl: 'https://api.minimaxi.com/v1', initializeIfNeeded: true },
      );
    } finally {
      if (previousMinimaxKey === undefined) {
        delete process.env['MINIMAX_API_KEY'];
      } else {
        process.env['MINIMAX_API_KEY'] = previousMinimaxKey;
      }
    }
  });

  // 【補足】fast モデルモード（isFastModelMode。要約などの軽い処理に使う高速モデルの選択）のテスト。
  // 現在の認証方式（Anthropic）と違うプロバイダーのモデルも選べ、保存値は認証方式付きの
  // `openai:deepseek-v4-flash` になる（どのプロバイダーのモデルかを曖昧にしないため）。
  // settings への保存・Config.setFastModel への反映・セッション記録・ダイアログを閉じることを検証する。
  it('stores authType-qualified selectors in fast model mode', async () => {
    const setFastModel = vi.fn();
    const { props, mockSettings, recordSlashCommand } = renderComponent(
      { isFastModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_ANTHROPIC),
        getModel: vi.fn(() => 'claude-opus-4-7'),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'deepseek-v4-flash',
            label: 'deepseek-v4-flash',
            authType: AuthType.USE_OPENAI,
          },
          {
            id: 'claude-opus-4-7',
            label: 'claude-opus-4-7',
            authType: AuthType.USE_ANTHROPIC,
          },
        ]),
        getContentGeneratorConfig: vi.fn(() => ({
          authType: AuthType.USE_ANTHROPIC,
          model: 'claude-opus-4-7',
        })),
        setFastModel,
      } as unknown as Partial<Config>,
    );

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    await childOnSelect(`${AuthType.USE_OPENAI}::deepseek-v4-flash`);

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'fastModel',
      'openai:deepseek-v4-flash',
    );
    expect(setFastModel).toHaveBeenCalledWith('openai:deepseek-v4-flash');
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [
        { type: 'success', text: 'Fast Model: openai:deepseek-v4-flash' },
      ],
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】同じ ID（shared-fast）の fast モデルが別エンドポイントにある場合、保存値に
  // `\0https://free-quota...` の識別子を残すことを検証（Issue #12760）。
  // 残さないと最初に見つかった方（使い切ったトークンプラン側）に解決され、別プロバイダーの API キーで
  // 呼び出してしまう恐れがある。一方、利用者向けの表示文言には URL を含めない。
  it('keeps the endpoint disambiguator when storing the fast model (#12760)', async () => {
    const setFastModel = vi.fn();
    const { props, mockSettings, recordSlashCommand } = renderComponent(
      { isFastModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getModel: vi.fn(() => 'qwen3.7-max'),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'shared-fast',
            label: 'shared-fast (token plan)',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://exhausted-plan.example.com/v1',
          },
          {
            id: 'shared-fast',
            label: 'shared-fast (free quota)',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://free-quota.example.com/v1',
          },
        ]),
        getContentGeneratorConfig: vi.fn(() => ({
          authType: AuthType.USE_OPENAI,
          model: 'qwen3.7-max',
        })),
        setFastModel,
      } as unknown as Partial<Config>,
    );

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    await childOnSelect(
      `${AuthType.USE_OPENAI}::shared-fast\0https://free-quota.example.com/v1`,
    );

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'fastModel',
      'openai:shared-fast\0https://free-quota.example.com/v1',
    );
    expect(setFastModel).toHaveBeenCalledWith(
      'openai:shared-fast\0https://free-quota.example.com/v1',
    );
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [
        { type: 'success', text: 'Fast Model: openai:shared-fast' },
      ],
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】vision モデルモード（画像入力をメインモデルの代わりに処理させる補助モデル）のテスト。
  // 選んだモデルを visionModel として保存・反映するだけで、メインモデルは切り替えない
  // （switchModel を呼ばず model.name も保存しない）ことを検証する。
  it('stores authType-qualified selectors in vision model mode without switching models', async () => {
    const switchModel = vi.fn();
    const setVisionModel = vi.fn();
    const { props, mockSettings, recordSlashCommand } = renderComponent(
      { isVisionModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_ANTHROPIC),
        getModel: vi.fn(() => 'claude-opus-4-7'),
        switchModel,
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'qwen-vl-max',
            label: 'qwen-vl-max',
            authType: AuthType.USE_OPENAI,
          },
          {
            id: 'claude-opus-4-7',
            label: 'claude-opus-4-7',
            authType: AuthType.USE_ANTHROPIC,
          },
        ]),
        getContentGeneratorConfig: vi.fn(() => ({
          authType: AuthType.USE_ANTHROPIC,
          model: 'claude-opus-4-7',
        })),
        isCurrentPrimaryModel: (m: { id: string; authType?: string }) =>
          m.id === 'claude-opus-4-7' && m.authType === AuthType.USE_ANTHROPIC,
        setVisionModel,
      } as unknown as Partial<Config>,
    );

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    await childOnSelect(`${AuthType.USE_OPENAI}::qwen-vl-max`);

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'visionModel',
      'openai:qwen-vl-max',
    );
    expect(setVisionModel).toHaveBeenCalledWith('openai:qwen-vl-max');
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [
        { type: 'success', text: 'Vision Model: openai:qwen-vl-max' },
      ],
    });
    expect(switchModel).not.toHaveBeenCalled();
    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      SettingScope.User,
      'model.name',
      expect.any(String),
    );
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】compaction モデルモード（コンテキストが溢れそうなときに会話履歴を要約・圧縮するモデル）のテスト。
  // compactionModel として保存・反映し、メインモデルは切り替えないことを検証する。
  it('stores compaction model selector without switching models', async () => {
    const switchModel = vi.fn();
    const setCompactionModel = vi.fn();
    const { props, mockSettings, recordSlashCommand } = renderComponent(
      { isCompactionModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getModel: vi.fn(() => 'gpt-4'),
        switchModel,
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'compaction-model',
            label: 'compaction-model',
            authType: AuthType.USE_OPENAI,
          },
          {
            id: 'gpt-4',
            label: 'gpt-4',
            authType: AuthType.USE_OPENAI,
          },
        ]),
        getContentGeneratorConfig: vi.fn(() => ({
          authType: AuthType.USE_OPENAI,
          model: 'gpt-4',
        })),
        isCurrentPrimaryModel: (m: { id: string; authType?: string }) =>
          m.id === 'gpt-4' && m.authType === AuthType.USE_OPENAI,
        setCompactionModel,
      } as unknown as Partial<Config>,
    );

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    await childOnSelect(`${AuthType.USE_OPENAI}::compaction-model`);

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'compactionModel',
      'openai:compaction-model',
    );
    expect(setCompactionModel).toHaveBeenCalledWith('openai:compaction-model');
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [
        {
          type: 'success',
          text: 'Compaction Model: openai:compaction-model',
        },
      ],
    });
    expect(switchModel).not.toHaveBeenCalled();
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】image モデルモード（画像生成用モデルの選択）のテスト。一覧に出すのは、
  // 画像生成に対応し（supportsImageGeneration / imageOnly）かつ resolveImageGenerationModel() で
  // 接続先（model / baseUrl / API キーの環境変数名）が解決できるモデルだけ。
  // ここでは 5 件中、テキスト専用の qwen-plus と認証情報の無い image-without-credentials が除外され 3 件になる。
  // 選択時はエンドポイント付きの完全なセレクター（`openai:dual-role-model\0<baseUrl>`）を保存する。
  it('shows only image-generation models and stores the exact provider route', async () => {
    const setImageModel = vi.fn().mockResolvedValue(undefined);
    const baseUrl = 'https://images.example.com/api/v1';
    const persisted = `openai:dual-role-model\0${baseUrl}`;
    const { props, mockSettings, getByText, recordSlashCommand } =
      renderComponent({ isImageModelMode: true }, {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'qwen-plus',
            label: 'Qwen Plus',
            authType: AuthType.USE_OPENAI,
          },
          {
            id: 'dual-role-model',
            label: 'Dual-role model',
            authType: AuthType.USE_OPENAI,
            baseUrl,
            envKey: 'IMAGE_API_KEY',
            supportsImageGeneration: true,
          },
          {
            id: 'qwen-image-2.0',
            label: 'Qwen Image 2.0',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://legacy-images.example.com/api/v1',
            envKey: 'IMAGE_API_KEY',
            imageOnly: true,
          },
          {
            id: 'vision-only-model',
            label: 'Vision-only model',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://vision.example.com/api/v1',
            envKey: 'IMAGE_API_KEY',
            visionOnly: true,
            imageOnly: true,
          },
          {
            id: 'image-without-credentials',
            label: 'Image without credentials',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://invalid.example.com/api/v1',
            imageOnly: true,
          },
        ]),
        resolveImageGenerationModel: vi.fn((selector: string) => {
          if (selector === persisted) {
            return {
              model: 'dual-role-model',
              baseUrl,
              apiKeyEnv: 'IMAGE_API_KEY',
            };
          }
          if (selector.includes('qwen-image-2.0')) {
            return {
              model: 'qwen-image-2.0',
              baseUrl: 'https://legacy-images.example.com/api/v1',
              apiKeyEnv: 'IMAGE_API_KEY',
            };
          }
          if (selector.includes('vision-only-model')) {
            return {
              model: 'vision-only-model',
              baseUrl: 'https://vision.example.com/api/v1',
              apiKeyEnv: 'IMAGE_API_KEY',
            };
          }
          return undefined;
        }),
        setImageModel,
      } as unknown as Partial<Config>);

    expect(getByText('Select Image Model')).toBeDefined();
    const selectProps = mockedSelect.mock.calls[0][0];
    expect(selectProps.items).toHaveLength(3);
    expect(selectProps.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: expect.stringContaining('vision-only-model'),
        }),
      ]),
    );
    await selectProps.onSelect(
      `${AuthType.USE_OPENAI}::dual-role-model\0${baseUrl}`,
    );

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'imageModel',
      persisted,
    );
    expect(setImageModel).toHaveBeenCalledWith(persisted);
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [
        { type: 'success', text: 'Image Model: openai:dual-role-model' },
      ],
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】メインモデルの一覧では、チャットと画像生成の両方ができる「二役（dual-role）」モデルは残し、
  // 画像生成専用（imageOnly）の旧来モデルは除外する（チャットに使えないモデルを選ばせないため）。
  it('keeps dual-role models in the main dialog and excludes legacy image-only models', () => {
    renderComponent({}, {
      getAuthType: vi.fn(() => AuthType.USE_OPENAI),
      getAllConfiguredModels: vi.fn(() => [
        {
          id: 'dual-role-model',
          label: 'Dual-role model',
          authType: AuthType.USE_OPENAI,
          supportsImageGeneration: true,
        },
        {
          id: 'qwen-image-2.0',
          label: 'Qwen Image 2.0',
          authType: AuthType.USE_OPENAI,
          imageOnly: true,
        },
      ]),
    } as unknown as Partial<Config>);

    const items = mockedSelect.mock.calls[0][0].items;
    expect(items).toHaveLength(1);
    expect(items[0].value).toBe(`${AuthType.USE_OPENAI}::dual-role-model`);
  });

  // 【補足】同じ方針が fast / voice / vision / compaction の各補助モードでも成り立つことをパラメータ化テストで確認。
  it.each([
    ['fast', { isFastModelMode: true }],
    ['voice', { isVoiceModelMode: true }],
    ['vision', { isVisionModelMode: true }],
    ['compaction', { isCompactionModelMode: true }],
  ] as const)('keeps dual-role models in the %s dialog', (_mode, modeProps) => {
    renderComponent(modeProps, {
      getAuthType: vi.fn(() => AuthType.USE_OPENAI),
      getAllConfiguredModels: vi.fn(() => [
        {
          id: 'dual-role-model',
          label: 'Dual-role model',
          authType: AuthType.USE_OPENAI,
          supportsImageGeneration: true,
        },
        {
          id: 'qwen-image-2.0',
          label: 'Qwen Image 2.0',
          authType: AuthType.USE_OPENAI,
          imageOnly: true,
        },
      ]),
    } as unknown as Partial<Config>);

    const items = mockedSelect.mock.calls[0][0].items;
    expect(items).toHaveLength(1);
    expect(items[0].value).toBe(`${AuthType.USE_OPENAI}::dual-role-model`);
  });

  // 【補足】image モデルの保存処理（setImageModel の Promise）が完了するまでの間、
  // 同じ選択の 2 回目や Esc キーを無視することを検証する（二重保存や処理途中の中断を防ぐため）。
  // 手順:
  // 1. 1 回目の onSelect は await せず selection に保持（setImageModel が未解決のまま止まる）。
  // 2. 2 回目の onSelect と Esc キーを送る → 何も起きない（保存 1 回、通知・記録・クローズは 0 回）。
  // 3. resolveSetImageModel() で保存を完了させると、通知・記録・クローズがそれぞれ 1 回だけ行われる。
  it('ignores duplicate input while an image model selection is in flight', async () => {
    let resolveSetImageModel: (() => void) | undefined;
    const setImageModel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSetImageModel = resolve;
        }),
    );
    const baseUrl = 'https://images.example.com/api/v1';
    const persisted = `openai:qwen-image-2.0\0${baseUrl}`;
    const { props, mockSettings, mockHistoryManager, recordSlashCommand } =
      renderComponent({ isImageModelMode: true }, {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'qwen-image-2.0',
            label: 'Qwen Image 2.0',
            authType: AuthType.USE_OPENAI,
            baseUrl,
            envKey: 'IMAGE_API_KEY',
            imageOnly: true,
          },
        ]),
        resolveImageGenerationModel: vi.fn(() => ({
          model: 'qwen-image-2.0',
          baseUrl,
          apiKeyEnv: 'IMAGE_API_KEY',
        })),
        setImageModel,
      } as unknown as Partial<Config>);

    const onSelect = mockedSelect.mock.calls[0][0].onSelect;
    const selection = onSelect(
      `${AuthType.USE_OPENAI}::qwen-image-2.0\0${baseUrl}`,
    );
    await onSelect(`${AuthType.USE_OPENAI}::qwen-image-2.0\0${baseUrl}`);
    mockedUseKeypress.mock.calls[0][0]({
      name: 'escape',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });

    expect(setImageModel).toHaveBeenCalledTimes(1);
    expect(mockSettings.setValue).toHaveBeenCalledTimes(1);
    expect(mockHistoryManager.addItem).not.toHaveBeenCalled();
    expect(recordSlashCommand).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();

    resolveSetImageModel?.();
    await selection;

    expect(setImageModel).toHaveBeenCalledTimes(1);
    expect(mockSettings.setValue).toHaveBeenCalledTimes(1);
    expect(mockHistoryManager.addItem).toHaveBeenCalledTimes(1);
    expect(recordSlashCommand).toHaveBeenCalledTimes(1);
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'imageModel',
      persisted,
    );
  });

  // 【補足】同じプロバイダー種別（openai）・同じ ID（qwen3.7-plus）の vision モデルが 2 つあるとき、
  // 選んだ方の baseUrl を含めた完全なセレクターで保存・反映することを検証する。
  it('keeps the selected baseUrl for same-provider duplicate vision model ids', async () => {
    const switchModel = vi.fn();
    const setVisionModel = vi.fn();
    // Credential-bearing on purpose. This dialog's `encodeVisionModelSelector`
    // is a private twin of the OpenTUI one, so no unit test can import it: the
    // only row that can pin its registry-exact persist is this one, and it can
    // only do so if the fixture carries a userinfo suffix. Re-adding a
    // write-path strip here (as this PR briefly did, then reverted in
    // `03ee72d7d7`) must red the assertions below.
    //
    // 日本語
    // あえて認証情報入りの URL にしている。このダイアログの `encodeVisionModelSelector` は OpenTUI 版の
    // 非公開の双子（private twin）なので、どの単体テストからも import できない。レジストリと完全一致する形で
    // 保存されることを固定できるのはこのテスト行だけで、それにはテストデータに userinfo（user:password@）部分が
    // 含まれている必要がある。ここで書き込み時に認証情報を剥がす処理を再追加すると（この PR で一時的に入れて
    // `03ee72d7d7` で取り消したように）、下のアサーションが失敗（red）しなければならない。
    // 【補足】User スコープ（個人の ~/.qwen/settings.json）には URL をそのまま保存してよい。
    // 共有されるワークスペース設定に書く場合の扱いは後半の「workspace-scope persistence」で検証している。
    const selectedBaseUrl = 'https://user:sk-secret@token-plan.example.com/v1';
    const { props, mockSettings } = renderComponent(
      { isVisionModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getModel: vi.fn(() => 'qwen3.7-max'),
        switchModel,
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'qwen3.7-plus',
            label: '[ModelStudio Standard] qwen3.7-plus',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            modalities: { image: true, video: true },
          },
          {
            id: 'qwen3.7-plus',
            label: '[ModelStudio Token Plan] qwen3.7-plus',
            authType: AuthType.USE_OPENAI,
            baseUrl: selectedBaseUrl,
            modalities: { image: true, video: true },
          },
        ]),
        getContentGeneratorConfig: vi.fn(() => ({
          authType: AuthType.USE_OPENAI,
          model: 'qwen3.7-max',
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        })),
        isCurrentPrimaryModel: (m: { id: string }) => m.id === 'qwen3.7-max',
        setVisionModel,
      } as unknown as Partial<Config>,
    );

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    await childOnSelect(
      `${AuthType.USE_OPENAI}::qwen3.7-plus\0${selectedBaseUrl}`,
    );

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'visionModel',
      `openai:qwen3.7-plus\0${selectedBaseUrl}`,
    );
    expect(setVisionModel).toHaveBeenCalledWith(
      `openai:qwen3.7-plus\0${selectedBaseUrl}`,
    );
    expect(switchModel).not.toHaveBeenCalled();
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('warns in the history when a pinned vision model is not image-capable', async () => {
    // qwen-plus is text-only by name default, so the pin is honored but flagged.
    // The primary is a different model so the pin isn't rejected as the primary.
    //
    // 日本語
    // qwen-plus はモデル名からの既定判定ではテキスト専用なので、指定（pin）は受け付けるが警告を出す。
    // メインモデルは別のモデルにしてあるので、「メインと同じモデル」という理由で指定が拒否されることはない。
    // 【補足】警告は履歴（historyManager.addItem）に「not a known image-capable model」を含む文言で追加される。
    const setVisionModel = vi.fn();
    const { mockHistoryManager } = renderComponent(
      { isVisionModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getModel: vi.fn(() => 'qwen3.7-max'),
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'qwen-plus',
            label: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          },
        ]),
        getContentGeneratorConfig: vi.fn(() => ({
          authType: AuthType.USE_OPENAI,
          model: 'qwen3.7-max',
        })),
        isCurrentPrimaryModel: (m: { id: string }) => m.id === 'qwen3.7-max',
        setVisionModel,
      } as unknown as Partial<Config>,
    );

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    await childOnSelect(`${AuthType.USE_OPENAI}::qwen-plus`);

    expect(setVisionModel).toHaveBeenCalledWith('openai:qwen-plus');
    expect(mockHistoryManager.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'success',
        text: expect.stringContaining('not a known image-capable model'),
      }),
      expect.any(Number),
    );
  });

  // 【補足】voice モデルモード（音声入力の文字起こし（ASR）用モデルの選択）のテスト。
  // 他の補助モデルと違い、保存値は認証方式を付けない素のモデル ID（'qwen3-asr-flash'）。
  // メインモデルも fast モデルも変更しないことを検証する。
  it('stores the plain model id in voice model mode without switching models', async () => {
    const switchModel = vi.fn();
    const setFastModel = vi.fn();
    const { props, mockSettings, recordSlashCommand } = renderComponent(
      { isVoiceModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getModel: vi.fn(() => 'qwen3.7-max'),
        switchModel,
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'qwen3-asr-flash',
            label: 'qwen3-asr-flash',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://dashscope.example/v1',
          },
          {
            id: 'qwen3.7-max',
            label: 'qwen3.7-max',
            authType: AuthType.USE_OPENAI,
          },
        ]),
        getContentGeneratorConfig: vi.fn(() => ({
          authType: AuthType.USE_OPENAI,
          model: 'qwen3.7-max',
        })),
        setFastModel,
      } as unknown as Partial<Config>,
    );

    const selectProps = mockedSelect.mock.calls[0][0];
    await selectProps.onSelect(selectProps.items[0].value);

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'voiceModel',
      'qwen3-asr-flash',
    );
    expect(switchModel).not.toHaveBeenCalled();
    expect(setFastModel).not.toHaveBeenCalled();
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [
        { type: 'success', text: 'Voice Model: qwen3-asr-flash' },
      ],
    });
    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      SettingScope.User,
      'model.name',
      expect.any(String),
    );
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】文字起こし用の baseUrl を持たないモデルは voice モデルとして使えないため、
  // 選んでも保存せず、ダイアログも閉じない（エラー表示のまま留まる）ことを検証する。
  it('does not store a voice model without a transcription baseUrl', async () => {
    const switchModel = vi.fn();
    const { props, mockSettings } = renderComponent(
      { isVoiceModelMode: true },
      {
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getModel: vi.fn(() => 'qwen3.7-max'),
        switchModel,
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'qwen3-coder',
            label: 'qwen3-coder',
            authType: AuthType.USE_OPENAI,
          },
        ]),
        getContentGeneratorConfig: vi.fn(() => ({
          authType: AuthType.USE_OPENAI,
          model: 'qwen3.7-max',
        })),
      } as unknown as Partial<Config>,
    );

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    await childOnSelect(`${AuthType.USE_OPENAI}::qwen3-coder`);

    expect(mockSettings.setValue).not.toHaveBeenCalled();
    expect(switchModel).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('highlights the cross-auth row for a bare fast-model setting', () => {
    // `/model --fast deepseek-v4-flash` validates across all providers and
    // persists the bare model id. When the dialog re-opens, it must locate
    // the right row even though the setting carries no authType prefix —
    // otherwise the highlight falls back to the current auth's first row
    // and Enter would silently overwrite the setting.
    //
    // 日本語
    // `/model --fast deepseek-v4-flash` は全プロバイダーを横断して検証し、素のモデル ID を保存する。
    // ダイアログを開き直したとき、設定値に authType の接頭辞が無くても正しい行を見つけなければならない。
    // さもないとハイライトが現在の認証方式の先頭行に戻ってしまい、Enter 一回で設定が黙って上書きされる。
    // 【補足】ここでは renderComponent を使わず、コンテキストを直接組み立てて描画している
    // （settings.merged.fastModel を指定する必要があるため）。
    const mockSettings = {
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: {} },
      merged: { fastModel: 'deepseek-v4-flash' },
      setValue: vi.fn(),
    } as unknown as LoadedSettings;

    const allModels = [
      {
        id: 'claude-opus-4-7',
        label: 'claude-opus-4-7',
        description: '',
        authType: AuthType.USE_ANTHROPIC,
      },
      {
        id: 'deepseek-v4-flash',
        label: 'deepseek-v4-flash',
        description: '',
        authType: AuthType.USE_OPENAI,
      },
    ];

    render(
      <SettingsContext.Provider value={mockSettings}>
        <ConfigContext.Provider
          value={
            {
              getModel: vi.fn(() => 'claude-opus-4-7'),
              getAuthType: vi.fn(() => AuthType.USE_ANTHROPIC),
              getAllConfiguredModels: vi.fn(() => allModels),
              getContentGeneratorConfig: vi.fn(() => ({
                authType: AuthType.USE_ANTHROPIC,
                model: 'claude-opus-4-7',
              })),
              getModelsConfig: vi.fn(() => ({
                getGenerationConfig: vi.fn(() => ({ baseUrl: undefined })),
              })),
              getActiveRuntimeModelSnapshot: vi.fn(() => undefined),
              getUsageStatisticsEnabled: vi.fn(() => false),
              getSessionId: vi.fn(() => 'session'),
              getDebugMode: vi.fn(() => false),
              getUseModelRouter: vi.fn(() => false),
              getProxy: vi.fn(() => undefined),
            } as unknown as Config
          }
        >
          <ModelDialog onClose={vi.fn()} isFastModelMode={true} />
        </ConfigContext.Provider>
      </SettingsContext.Provider>,
    );

    const items = mockedSelect.mock.calls[0][0].items;
    const deepseekIndex = items.findIndex((item) =>
      String(item.value).includes('deepseek-v4-flash'),
    );
    expect(deepseekIndex).toBeGreaterThanOrEqual(0);
    expect(mockedSelect.mock.calls[0][0].initialIndex).toBe(deepseekIndex);
  });

  it('highlights the cross-auth row for a bare vision-model setting', () => {
    // `/model --vision qwen-vl-max` validates across all providers and persists
    // the bare model id. When the dialog re-opens in vision mode, the
    // preferred-entry resolution must locate that row even though the setting
    // carries no authType prefix — otherwise the highlight falls back to the
    // current auth's first row and Enter would silently overwrite the setting.
    //
    // 日本語
    // `/model --vision qwen-vl-max` は全プロバイダーを横断して検証し、素のモデル ID を保存する。
    // vision モードでダイアログを開き直したとき、設定値に authType の接頭辞が無くても、初期選択の解決処理は
    // その行を見つけなければならない。さもないとハイライトが現在の認証方式の先頭行に戻り、
    // Enter 一回で設定が黙って上書きされてしまう。
    const mockSettings = {
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: {} },
      merged: { visionModel: 'qwen-vl-max' },
      setValue: vi.fn(),
    } as unknown as LoadedSettings;

    const allModels = [
      {
        id: 'claude-opus-4-7',
        label: 'claude-opus-4-7',
        description: '',
        authType: AuthType.USE_ANTHROPIC,
      },
      {
        id: 'qwen-vl-max',
        label: 'qwen-vl-max',
        description: '',
        authType: AuthType.USE_OPENAI,
      },
    ];

    render(
      <SettingsContext.Provider value={mockSettings}>
        <ConfigContext.Provider
          value={
            {
              getModel: vi.fn(() => 'claude-opus-4-7'),
              getAuthType: vi.fn(() => AuthType.USE_ANTHROPIC),
              getAllConfiguredModels: vi.fn(() => allModels),
              getContentGeneratorConfig: vi.fn(() => ({
                authType: AuthType.USE_ANTHROPIC,
                model: 'claude-opus-4-7',
              })),
              getModelsConfig: vi.fn(() => ({
                getGenerationConfig: vi.fn(() => ({ baseUrl: undefined })),
              })),
              getActiveRuntimeModelSnapshot: vi.fn(() => undefined),
              getUsageStatisticsEnabled: vi.fn(() => false),
              getSessionId: vi.fn(() => 'session'),
              getDebugMode: vi.fn(() => false),
              getUseModelRouter: vi.fn(() => false),
              getProxy: vi.fn(() => undefined),
            } as unknown as Config
          }
        >
          <ModelDialog onClose={vi.fn()} isVisionModelMode={true} />
        </ConfigContext.Provider>
      </SettingsContext.Provider>,
    );

    const items = mockedSelect.mock.calls[0][0].items;
    const visionIndex = items.findIndex((item) =>
      String(item.value).includes('qwen-vl-max'),
    );
    expect(visionIndex).toBeGreaterThanOrEqual(0);
    expect(mockedSelect.mock.calls[0][0].initialIndex).toBe(visionIndex);
  });

  // 【補足】保存値が `openai:qwen3.7-plus\0<baseUrl>` のようにエンドポイント付きなら、
  // 同じ ID の行のうち baseUrl まで一致する方（Token Plan）を初期選択にすることを検証する。
  it('highlights the matching baseUrl for duplicate vision-model settings', () => {
    const selectedBaseUrl = 'https://token-plan.example.com/v1';
    const mockSettings = {
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: {} },
      merged: {
        visionModel: `openai:qwen3.7-plus\0${selectedBaseUrl}`,
      },
      setValue: vi.fn(),
    } as unknown as LoadedSettings;

    const allModels = [
      {
        id: 'qwen3.7-plus',
        label: '[ModelStudio Standard] qwen3.7-plus',
        description: '',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      },
      {
        id: 'qwen3.7-plus',
        label: '[ModelStudio Token Plan] qwen3.7-plus',
        description: '',
        authType: AuthType.USE_OPENAI,
        baseUrl: selectedBaseUrl,
      },
    ];

    render(
      <SettingsContext.Provider value={mockSettings}>
        <ConfigContext.Provider
          value={
            {
              getModel: vi.fn(() => 'qwen3.7-max'),
              getAuthType: vi.fn(() => AuthType.USE_OPENAI),
              getAllConfiguredModels: vi.fn(() => allModels),
              getContentGeneratorConfig: vi.fn(() => ({
                authType: AuthType.USE_OPENAI,
                model: 'qwen3.7-max',
                baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              })),
              getModelsConfig: vi.fn(() => ({
                getGenerationConfig: vi.fn(() => ({
                  baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
                })),
              })),
              getActiveRuntimeModelSnapshot: vi.fn(() => undefined),
              getUsageStatisticsEnabled: vi.fn(() => false),
              getSessionId: vi.fn(() => 'session'),
              getDebugMode: vi.fn(() => false),
              getUseModelRouter: vi.fn(() => false),
              getProxy: vi.fn(() => undefined),
            } as unknown as Config
          }
        >
          <ModelDialog onClose={vi.fn()} isVisionModelMode={true} />
        </ConfigContext.Provider>
      </SettingsContext.Provider>,
    );

    const items = mockedSelect.mock.calls[0][0].items;
    const visionIndex = items.findIndex(
      (item) =>
        String(item.value).includes('qwen3.7-plus') &&
        String(item.value).includes(selectedBaseUrl),
    );
    expect(visionIndex).toBeGreaterThanOrEqual(0);
    expect(mockedSelect.mock.calls[0][0].initialIndex).toBe(visionIndex);
  });

  // 【補足】上と同じ「baseUrl まで一致する行を初期選択にする」ことを fast / compaction / vision / image の
  // 4 モードすべてで確認するパラメータ化テスト。設定キーは `${mode}Model`（例: fastModel）。
  // 一致行は 2 番目（index 1）なので、先頭行に戻っていないことを toBeGreaterThan(0) で確かめている。
  it.each(['fast', 'compaction', 'vision', 'image'] as const)(
    'highlights the matching baseUrl for duplicate %s-model settings',
    (mode) => {
      const selectedBaseUrl = 'https://token-plan.example.com/v1';
      const allModels = [
        {
          id: 'shared-fast',
          label: '[Free Quota] shared-fast',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://free-quota.example.com/v1',
          // Image mode lists only rows with image-generation capability.
          // （image モードは画像生成に対応した行だけを一覧に出すので、その属性も付けておく）
          envKey: 'IMAGE_API_KEY',
          supportsImageGeneration: true,
        },
        {
          id: 'shared-fast',
          label: '[Token Plan] shared-fast',
          authType: AuthType.USE_OPENAI,
          baseUrl: selectedBaseUrl,
          envKey: 'IMAGE_API_KEY',
          supportsImageGeneration: true,
        },
      ];

      renderComponent(
        {
          isFastModelMode: mode === 'fast',
          isCompactionModelMode: mode === 'compaction',
          isVisionModelMode: mode === 'vision',
          isImageModelMode: mode === 'image',
        },
        {
          getModel: () => 'qwen3.7-max',
          getAuthType: () => AuthType.USE_OPENAI,
          getAllConfiguredModels: () => allModels,
          getContentGeneratorConfig: () => ({
            authType: AuthType.USE_OPENAI,
            model: 'qwen3.7-max',
            baseUrl: 'https://free-quota.example.com/v1',
          }),
          resolveImageGenerationModel: (selector: string) => ({
            model: selector,
            baseUrl: 'https://images.example.com/v1',
            apiKeyEnv: 'IMAGE_API_KEY',
          }),
        } as unknown as Partial<Config>,
        {
          merged: {
            [`${mode}Model`]: `openai:shared-fast\0${selectedBaseUrl}`,
          },
        } as unknown as Partial<LoadedSettings>,
      );

      const select = mockedSelect.mock.calls[0][0];
      const selectedIndex = select.items.findIndex(
        (item) =>
          String(item.value).includes('shared-fast') &&
          String(item.value).includes(selectedBaseUrl),
      );
      expect(selectedIndex).toBeGreaterThan(0);
      expect(select.initialIndex).toBe(selectedIndex);
    },
  );

  it('highlights the pinned row for a whitespace-padded compaction setting (#12760)', () => {
    // Hand-edited or CRLF-synced settings can carry trailing whitespace; core
    // trims before routing, so the dialog must trim before matching or it
    // highlights a different provider than the one in use.
    //
    // 日本語
    // 手で編集した設定や CRLF（Windows の改行）で同期された設定には末尾に空白が残ることがある。
    // core はモデルを解決する前に trim（前後の空白除去）するので、ダイアログも照合前に trim しないと、
    // 実際に使われているのとは別のプロバイダーをハイライトしてしまう。
    // 【補足】テストデータの compactionModel は末尾に半角スペースが 1 つ付いている。
    const selectedBaseUrl = 'https://token-plan.example.com/v1';
    const allModels = [
      {
        id: 'shared-fast',
        label: '[Free Quota] shared-fast',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://free-quota.example.com/v1',
      },
      {
        id: 'shared-fast',
        label: '[Token Plan] shared-fast',
        authType: AuthType.USE_OPENAI,
        baseUrl: selectedBaseUrl,
      },
    ];

    renderComponent(
      { isCompactionModelMode: true },
      {
        getModel: () => 'qwen3.7-max',
        getAuthType: () => AuthType.USE_OPENAI,
        getAllConfiguredModels: () => allModels,
        getContentGeneratorConfig: () => ({
          authType: AuthType.USE_OPENAI,
          model: 'qwen3.7-max',
          baseUrl: 'https://free-quota.example.com/v1',
        }),
      } as unknown as Partial<Config>,
      {
        merged: {
          compactionModel: `openai:shared-fast\0${selectedBaseUrl} `,
        },
      } as unknown as Partial<LoadedSettings>,
    );

    const select = mockedSelect.mock.calls[0][0];
    const selectedIndex = select.items.findIndex(
      (item) =>
        String(item.value).includes('shared-fast') &&
        String(item.value).includes(selectedBaseUrl),
    );
    expect(selectedIndex).toBeGreaterThan(0);
    expect(select.initialIndex).toBe(selectedIndex);
  });

  it.each(['fast', 'compaction', 'vision', 'image'] as const)(
    'falls back to the same-id row when the pinned endpoint matches none (%s, #12760)',
    (mode) => {
      // A project that declares its own `modelProviders` replaces the user's, so
      // a globally pinned endpoint can match no row here. Without a same-id
      // fallback the dialog highlights the current auth's first row and Enter
      // silently overwrites the setting.
      //
      // 日本語
      // 独自の `modelProviders` を宣言したプロジェクトでは、ユーザー設定のプロバイダー定義が置き換えられるため、
      // グローバルに固定したエンドポイントがここではどの行にも一致しないことがある。同じ ID の行への
      // フォールバックが無いと、ダイアログは現在の認証方式の先頭行をハイライトし、Enter 一回で設定が黙って上書きされる。
      // 【補足】このテストでは保存済みの removed-provider は一覧に無いので、同じ ID（shared-fast）の
      // 最初の行が初期選択になることを期待している。
      const mockSettings = {
        isTrusted: true,
        user: { settings: {} },
        workspace: { settings: {} },
        merged: {
          [`${mode}Model`]:
            'openai:shared-fast\0https://removed-provider.example.com/v1',
        },
        setValue: vi.fn(),
      } as unknown as LoadedSettings;

      const allModels = [
        {
          id: 'qwen3.7-max',
          label: 'qwen3.7-max',
          description: '',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://free-quota.example.com/v1',
          envKey: 'IMAGE_API_KEY',
          supportsImageGeneration: true,
        },
        {
          id: 'shared-fast',
          label: '[Free Quota] shared-fast',
          description: '',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://free-quota.example.com/v1',
          envKey: 'IMAGE_API_KEY',
          supportsImageGeneration: true,
        },
        {
          id: 'shared-fast',
          label: '[Token Plan] shared-fast',
          description: '',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://token-plan.example.com/v1',
          envKey: 'IMAGE_API_KEY',
          supportsImageGeneration: true,
        },
      ];

      render(
        <SettingsContext.Provider value={mockSettings}>
          <ConfigContext.Provider
            value={
              {
                getModel: vi.fn(() => 'qwen3.7-max'),
                getAuthType: vi.fn(() => AuthType.USE_OPENAI),
                getAllConfiguredModels: vi.fn(() => allModels),
                getContentGeneratorConfig: vi.fn(() => ({
                  authType: AuthType.USE_OPENAI,
                  model: 'qwen3.7-max',
                  // The primary's own endpoint owns no same-id row, so the
                  // documented fall-through key cannot resolve either.
                  // （メインモデル自身のエンドポイントには同 ID の行が無いので、仕様上の
                  //   「次に試すキー」でも解決できない状況にしている）
                  baseUrl: 'https://primary-endpoint.example.com/v1',
                })),
                getModelsConfig: vi.fn(() => ({
                  getGenerationConfig: vi.fn(() => ({
                    baseUrl: 'https://primary-endpoint.example.com/v1',
                  })),
                })),
                // Image mode lists only rows with a resolvable image route.
                // （image モードは画像生成の接続先が解決できる行だけを一覧に出すので、常に解決できるモックにする）
                resolveImageGenerationModel: vi.fn((selector: string) => ({
                  model: selector,
                  baseUrl: 'https://images.example.com/v1',
                  apiKeyEnv: 'IMAGE_API_KEY',
                })),
                getActiveRuntimeModelSnapshot: vi.fn(() => undefined),
                getUsageStatisticsEnabled: vi.fn(() => false),
                getSessionId: vi.fn(() => 'session'),
                getDebugMode: vi.fn(() => false),
                getUseModelRouter: vi.fn(() => false),
                getProxy: vi.fn(() => undefined),
              } as unknown as Config
            }
          >
            <ModelDialog
              onClose={vi.fn()}
              isFastModelMode={mode === 'fast'}
              isCompactionModelMode={mode === 'compaction'}
              isVisionModelMode={mode === 'vision'}
              isImageModelMode={mode === 'image'}
            />
          </ConfigContext.Provider>
        </SettingsContext.Provider>,
      );

      const items = mockedSelect.mock.calls[0][0].items;
      const sameIdIndex = items.findIndex((item) =>
        String(item.value).includes('shared-fast'),
      );
      expect(sameIdIndex).toBeGreaterThan(0);
      expect(mockedSelect.mock.calls[0][0].initialIndex).toBe(sameIdIndex);
    },
  );

  // 【補足】カーソル移動時に詳細パネルを更新するための onHighlight コールバックを選択部品に渡していることを確認。
  it('passes onHighlight to DescriptiveRadioButtonSelect', () => {
    renderComponent();

    const childOnHighlight = mockedSelect.mock.calls[0][0].onHighlight;
    expect(childOnHighlight).toBeDefined();
    expect(typeof childOnHighlight).toBe('function');
  });

  // 【補足】ここから Esc / キー操作で閉じたときの挙動のテスト。
  // メインモデルのピッカーを Esc で閉じると、「Kept model as <現在のモデル>」を履歴に 1 回だけ出して閉じる
  // （何も変わっていないことを利用者に明示するため）。同じ入力チャンク内の 2 回目の Esc や、
  // 閉じた後の他のキーで重複報告しないことも確認する。
  it('reports the unchanged model when "escape" closes the primary picker', () => {
    const { props, mockHistoryManager } = renderComponent();

    expect(mockedUseKeypress).toHaveBeenCalled();

    const keyPressHandler = mockedUseKeypress.mock.calls[0][0];
    const options = mockedUseKeypress.mock.calls[0][1];

    expect(options).toEqual({ isActive: true });

    keyPressHandler({
      name: 'escape',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });
    expect(mockHistoryManager.addItem).toHaveBeenCalledWith(
      {
        type: 'info',
        text: `Kept model as ${DEFAULT_QWEN_MODEL}`,
      },
      expect.any(Number),
    );
    expect(props.onClose).toHaveBeenCalledTimes(1);

    // A second Escape byte in the same stdin chunk must not double-report.
    // （同じ標準入力のチャンクに含まれる 2 つ目の Esc バイトで二重に報告してはいけない）
    keyPressHandler({
      name: 'escape',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });
    expect(mockHistoryManager.addItem).toHaveBeenCalledTimes(1);
    expect(props.onClose).toHaveBeenCalledTimes(1);

    keyPressHandler({
      name: 'a',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });
    expect(mockHistoryManager.addItem).toHaveBeenCalledTimes(1);
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】Esc で閉じたときの「Kept model as ...」も、セッション記録（recordSlashCommand）に残すことを検証。
  // セッションを再開（resume）したときに、この /model の結果が履歴として再表示されるようにするため。
  it('records dismissal feedback for resumed history', () => {
    const recordSlashCommand = vi.fn();
    const { mockHistoryManager } = renderComponent({}, {
      getChatRecordingService: vi.fn(() => ({ recordSlashCommand })),
    } as unknown as Partial<Config>);

    const keyPressHandler = mockedUseKeypress.mock.calls[0][0];
    keyPressHandler({
      name: 'escape',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });

    expect(mockHistoryManager.addItem).toHaveBeenCalledTimes(1);
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [
        { type: 'info', text: `Kept model as ${DEFAULT_QWEN_MODEL}` },
      ],
    });
  });

  // 【補足】メインモデルのピッカーは ← キーでは閉じない（補助モデルのピッカーとは異なる）。
  it('does not close the primary picker on "left"', () => {
    const { props, mockHistoryManager } = renderComponent();

    const keyPressHandler = mockedUseKeypress.mock.calls[0][0];
    keyPressHandler({
      name: 'left',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });

    expect(mockHistoryManager.addItem).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  // 【補足】補助モデル（fast / voice / vision / compaction / image）のピッカーは Esc でも ← でも閉じるが、
  // メインモデルの「Kept model as ...」は報告しない（補助モデルの操作でメインモデルの話をすると紛らわしいため）。
  // %j はパラメータを JSON 形式でテスト名に埋め込む書式指定。
  it.each([
    [{ isFastModelMode: true }, 'escape'],
    [{ isVoiceModelMode: true }, 'escape'],
    [{ isVisionModelMode: true }, 'escape'],
    [{ isCompactionModelMode: true }, 'escape'],
    [{ isImageModelMode: true }, 'escape'],
    [{ isFastModelMode: true }, 'left'],
    [{ isVoiceModelMode: true }, 'left'],
    [{ isVisionModelMode: true }, 'left'],
    [{ isCompactionModelMode: true }, 'left'],
    [{ isImageModelMode: true }, 'left'],
  ])(
    'does not report the primary model when closing an auxiliary picker (%j, %s)',
    (modeProps, keyName) => {
      const { props, mockHistoryManager } = renderComponent(modeProps);

      const keyPressHandler = mockedUseKeypress.mock.calls[0][0];
      keyPressHandler({
        name: keyName,
        ctrl: false,
        meta: false,
        shift: false,
        paste: false,
        sequence: '',
      });

      expect(mockHistoryManager.addItem).not.toHaveBeenCalled();
      expect(props.onClose).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】ランタイムモデルが有効な場合、「Kept model as」には設定上のモデル（configured-model）ではなく
  // 実際に動いているランタイムモデル（runtime-model）の名前を出すことを検証。
  it('reports the active runtime model when closing the primary picker', () => {
    const { mockHistoryManager } = renderComponent({}, {
      getModel: vi.fn(() => 'configured-model'),
      getActiveRuntimeModelSnapshot: vi.fn(() => ({
        id: '$runtime|qwen-oauth|runtime-model',
        authType: AuthType.QWEN_OAUTH,
        modelId: 'runtime-model',
      })),
    } as unknown as Partial<Config>);

    const keyPressHandler = mockedUseKeypress.mock.calls[0][0];
    keyPressHandler({
      name: 'escape',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });

    expect(mockHistoryManager.addItem).toHaveBeenCalledWith(
      { type: 'info', text: 'Kept model as runtime-model' },
      expect.any(Number),
    );
  });

  // 【補足】モデルを選択して閉じた場合は「Kept model as」を出さず、閉じた後の Esc でも
  // 再度 onClose を呼ばないことを検証する。
  it('does not report the unchanged model when a selection is made', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const { props, mockHistoryManager } = renderComponent({}, {
      getModel: vi.fn(() => 'gpt-4'),
      getAuthType: vi.fn(() => AuthType.USE_OPENAI),
      switchModel,
      getAllConfiguredModels: vi.fn(() => [
        {
          id: 'gpt-4',
          label: 'GPT-4',
          description: 'GPT-4 model',
          authType: AuthType.USE_OPENAI,
        },
      ]),
      getContentGeneratorConfig: vi.fn(() => ({
        authType: AuthType.USE_OPENAI,
        model: 'gpt-4',
      })),
    } as unknown as Partial<Config>);

    const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
    await childOnSelect(`${AuthType.USE_OPENAI}::gpt-4`);

    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(mockHistoryManager.addItem).not.toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('Kept model as'),
      }),
      expect.any(Number),
    );

    const keyPressHandler = mockedUseKeypress.mock.calls[0][0];
    keyPressHandler({
      name: 'escape',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】切替成功時に履歴へ出した通知（「Using model: gpt-4」を含む）と同じ項目を、
  // セッション記録にも残すことを検証（再開時に同じ表示を再現するため）。
  it('records successful model-switch feedback for resumed history', async () => {
    const recordSlashCommand = vi.fn();
    const { mockHistoryManager } = renderComponent({}, {
      getModel: vi.fn(() => 'gpt-4'),
      getAuthType: vi.fn(() => AuthType.USE_OPENAI),
      switchModel: vi.fn().mockResolvedValue(undefined),
      getAllConfiguredModels: vi.fn(() => [
        {
          id: 'gpt-4',
          label: 'GPT-4',
          authType: AuthType.USE_OPENAI,
        },
      ]),
      getContentGeneratorConfig: vi.fn(() => ({
        authType: AuthType.USE_OPENAI,
        model: 'gpt-4',
      })),
      getChatRecordingService: vi.fn(() => ({ recordSlashCommand })),
    } as unknown as Partial<Config>);

    await act(async () => {
      await mockedSelect.mock.calls[0][0].onSelect(
        `${AuthType.USE_OPENAI}::gpt-4`,
      );
    });

    const feedbackItem = vi.mocked(mockHistoryManager.addItem).mock.calls[0][0];
    expect(feedbackItem.text).toContain('Using model: gpt-4');
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [feedbackItem],
    });
  });

  // 【補足】切替に失敗したらダイアログは開いたまま（エラー表示）だが、その後 Esc で普通に閉じられ、
  // 「Kept model as gpt-4」が報告されることを検証する（失敗後に操作不能にならないため）。
  it('remains dismissible after a failed model switch', async () => {
    const { props, mockHistoryManager } = renderComponent({}, {
      getModel: vi.fn(() => 'gpt-4'),
      getAuthType: vi.fn(() => AuthType.USE_OPENAI),
      switchModel: vi.fn().mockRejectedValue(new Error('network down')),
      getAllConfiguredModels: vi.fn(() => [
        {
          id: 'gpt-4',
          label: 'GPT-4',
          authType: AuthType.USE_OPENAI,
        },
      ]),
    } as unknown as Partial<Config>);

    await act(async () => {
      await mockedSelect.mock.calls[0][0].onSelect(
        `${AuthType.USE_OPENAI}::gpt-4`,
      );
    });
    expect(props.onClose).not.toHaveBeenCalled();

    mockedUseKeypress.mock.calls[0][0]({
      name: 'escape',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });

    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(mockHistoryManager.addItem).toHaveBeenCalledWith(
      { type: 'info', text: 'Kept model as gpt-4' },
      expect.any(Number),
    );
  });

  // 【補足】サブスクリプションのログインが失効していて（SubscriptionOAuthError('session_changed')）切替に失敗した場合:
  // 1. 内部エラーコード（session_changed）ではなく「/auth で再ログインしてください」という分かりやすい文言を表示する。
  // 2. ダイアログは閉じず、設定も保存しない。
  // 3. そのまま別プロバイダーのモデルを選べば、通常どおり切り替えて保存・クローズできる。
  it('explains expired subscription selection and still permits another provider', async () => {
    const switchModel = vi.fn(async (authType: AuthType) => {
      if (authType === AuthType.QWEN_SUBSCRIPTION)
        throw new SubscriptionOAuthError('session_changed');
    });
    const { container, props, mockSettings } = renderComponent(
      {},
      {
        getModel: () => 'qwen3.8-max',
        getAuthType: () => AuthType.QWEN_SUBSCRIPTION,
        switchModel,
        getAllConfiguredModels: () => [
          {
            id: 'qwen3.8-flash',
            label: 'Qwen Flash',
            authType: AuthType.QWEN_SUBSCRIPTION,
          },
          {
            id: 'alternate',
            label: 'Alternate',
            authType: AuthType.USE_OPENAI,
          },
        ],
        getContentGeneratorConfig: () => ({
          authType: AuthType.USE_OPENAI,
          model: 'alternate',
        }),
      },
    );
    await act(async () => {
      await mockedSelect.mock.calls
        .at(-1)![0]
        .onSelect(`${AuthType.QWEN_SUBSCRIPTION}::qwen3.8-flash`);
    });
    expect(container.textContent).toContain(
      'Your login credentials are no longer valid. Run /auth to sign in again.',
    );
    expect(container.textContent).not.toContain('session_changed');
    expect(props.onClose).not.toHaveBeenCalled();
    expect(mockSettings.setValue).not.toHaveBeenCalled();
    await act(async () => {
      await mockedSelect.mock.calls
        .at(-1)![0]
        .onSelect(`${AuthType.USE_OPENAI}::alternate`);
    });
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      expect.anything(),
      'model.name',
      'alternate',
    );
  });

  // 【補足】switchModel の Promise が未解決（切替処理中）の間は Esc を無視し、
  // 「Kept model as」も出さず閉じない。切替が完了した時点で初めて 1 回閉じることを検証する。
  // 処理中に閉じると、閉じた後で切替結果が反映される不整合が起きるため。
  it('ignores escape while a model selection is in flight', async () => {
    let resolveSwitch: (() => void) | undefined;
    const switchModel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSwitch = resolve;
        }),
    );
    const { props, mockHistoryManager } = renderComponent({}, {
      getModel: vi.fn(() => 'gpt-4'),
      getAuthType: vi.fn(() => AuthType.USE_OPENAI),
      switchModel,
      getAllConfiguredModels: vi.fn(() => [
        {
          id: 'gpt-4',
          label: 'GPT-4',
          description: 'GPT-4 model',
          authType: AuthType.USE_OPENAI,
        },
      ]),
      getContentGeneratorConfig: vi.fn(() => ({
        authType: AuthType.USE_OPENAI,
        model: 'gpt-4',
      })),
    } as unknown as Partial<Config>);

    const selection = mockedSelect.mock.calls[0][0].onSelect(
      `${AuthType.USE_OPENAI}::gpt-4`,
    );
    const keyPressHandler = mockedUseKeypress.mock.calls[0][0];
    keyPressHandler({
      name: 'escape',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });

    expect(mockHistoryManager.addItem).not.toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('Kept model as'),
      }),
      expect.any(Number),
    );
    expect(props.onClose).not.toHaveBeenCalled();

    resolveSwitch?.();
    await selection;
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】切替処理中に同じ選択がもう一度来ても（Enter の連打など）switchModel は 1 回しか呼ばず、
  // 通知・記録・クローズもそれぞれ 1 回だけであることを検証する。
  it('ignores a second selection while a model switch is in flight', async () => {
    let resolveSwitch: (() => void) | undefined;
    const switchModel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSwitch = resolve;
        }),
    );
    const { props, mockHistoryManager, recordSlashCommand } = renderComponent(
      {},
      {
        getModel: vi.fn(() => 'gpt-4'),
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        switchModel,
        getAllConfiguredModels: vi.fn(() => [
          {
            id: 'gpt-4',
            label: 'GPT-4',
            description: 'GPT-4 model',
            authType: AuthType.USE_OPENAI,
          },
        ]),
        getContentGeneratorConfig: vi.fn(() => ({
          authType: AuthType.USE_OPENAI,
          model: 'gpt-4',
        })),
      } as unknown as Partial<Config>,
    );

    const onSelect = mockedSelect.mock.calls[0][0].onSelect;
    const firstSelection = onSelect(`${AuthType.USE_OPENAI}::gpt-4`);
    await onSelect(`${AuthType.USE_OPENAI}::gpt-4`);

    expect(switchModel).toHaveBeenCalledTimes(1);

    resolveSwitch?.();
    await firstSelection;

    expect(switchModel).toHaveBeenCalledTimes(1);
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(mockHistoryManager.addItem).toHaveBeenCalledTimes(1);
    expect(recordSlashCommand).toHaveBeenCalledTimes(1);
  });

  // 【補足】切替は成功したが settings への保存が失敗（読み取り専用で EACCES）した場合:
  // 「切り替えたが保存できなかった」旨を表示し、その後の再選択で切替や保存を再試行しない。
  // Esc で閉じても「Kept model as」（＝変わっていない）とは報告しない（実際にはモデルは変わっているため）。
  it('does not retry or report an unchanged model after persistence fails', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const setValue = vi.fn(() => {
      const error = new Error('settings are read-only');
      Object.assign(error, { code: 'EACCES' });
      throw error;
    });
    const { props, getByText, mockHistoryManager, recordSlashCommand } =
      renderComponent(
        {},
        {
          getModel: vi.fn(() => 'old-model'),
          getAuthType: vi.fn(() => AuthType.USE_OPENAI),
          switchModel,
          getAllConfiguredModels: vi.fn(() => [
            {
              id: 'gpt-4',
              label: 'GPT-4',
              description: 'GPT-4 model',
              authType: AuthType.USE_OPENAI,
            },
          ]),
          getContentGeneratorConfig: vi.fn(() => ({
            authType: AuthType.USE_OPENAI,
            model: 'gpt-4',
          })),
        } as unknown as Partial<Config>,
        { setValue },
      );

    const onSelect = mockedSelect.mock.calls[0][0].onSelect;
    await act(async () => {
      await onSelect(`${AuthType.USE_OPENAI}::gpt-4`);
    });

    expect(
      getByText((text) =>
        text.includes('Model switched, but the selection could not be saved.'),
      ),
    ).toBeDefined();

    await onSelect(`${AuthType.USE_OPENAI}::gpt-4`);
    mockedUseKeypress.mock.calls[0][0]({
      name: 'escape',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });

    expect(switchModel).toHaveBeenCalledTimes(1);
    expect(setValue).toHaveBeenCalledTimes(1);
    expect(mockHistoryManager.addItem).not.toHaveBeenCalled();
    expect(recordSlashCommand).not.toHaveBeenCalled();
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】ConfigContext の値（Config オブジェクト）が差し替わって再描画されたとき、
  // 新しい Config に基づいて initialIndex を計算し直すことを検証する。
  it('updates initialIndex when config context changes', () => {
    const mockGetModel = vi.fn(() => DEFAULT_QWEN_MODEL);
    const mockGetAuthType = vi.fn(() => 'qwen-oauth');
    const mockGetModelsConfig = vi.fn(() => ({
      getGenerationConfig: vi.fn(() => ({ baseUrl: undefined })),
    }));
    const mockGetActiveRuntimeModelSnapshot = vi.fn(() => undefined);
    const mockSettings = {
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: {} },
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
    const { rerender } = render(
      <SettingsContext.Provider value={mockSettings}>
        <ConfigContext.Provider
          value={
            {
              getModel: mockGetModel,
              getAuthType: mockGetAuthType,
              getAvailableModelsForAuthType:
                createMockGetAvailableModelsForAuthType(),
              getAllConfiguredModels: vi.fn(() =>
                getFilteredQwenModels().map((m) => ({
                  id: m.id,
                  label: m.label,
                  description: m.description || '',
                  authType: AuthType.QWEN_OAUTH,
                })),
              ),
              getModelsConfig: mockGetModelsConfig,
              getActiveRuntimeModelSnapshot: mockGetActiveRuntimeModelSnapshot,
            } as unknown as Config
          }
        >
          <ModelDialog onClose={vi.fn()} />
        </ConfigContext.Provider>
      </SettingsContext.Provider>,
    );

    // DEFAULT_QWEN_MODEL (coder-model) is at index 0
    // （DEFAULT_QWEN_MODEL（coder-model）は index 0 にある）
    expect(mockedSelect.mock.calls[0][0].initialIndex).toBe(0);

    mockGetModel.mockReturnValue(DEFAULT_QWEN_MODEL);
    const newMockConfig = {
      getModel: mockGetModel,
      getAuthType: mockGetAuthType,
      getAvailableModelsForAuthType: createMockGetAvailableModelsForAuthType(),
      getAllConfiguredModels: vi.fn(() =>
        getFilteredQwenModels().map((m) => ({
          id: m.id,
          label: m.label,
          description: m.description || '',
          authType: AuthType.QWEN_OAUTH,
        })),
      ),
      getModelsConfig: mockGetModelsConfig,
      getActiveRuntimeModelSnapshot: mockGetActiveRuntimeModelSnapshot,
    } as unknown as Config;

    rerender(
      <SettingsContext.Provider value={mockSettings}>
        <ConfigContext.Provider value={newMockConfig}>
          <ModelDialog onClose={vi.fn()} />
        </ConfigContext.Provider>
      </SettingsContext.Provider>,
    );

    // Should be called at least twice: initial render + re-render after context change
    // （初回描画 + コンテキスト変更後の再描画で、少なくとも 2 回呼ばれるはず）
    // 【注意: 実装との差異】コメントは「少なくとも 2 回」だが、実際の検証は toHaveBeenCalledTimes(2)（ちょうど 2 回）。
    expect(mockedSelect).toHaveBeenCalledTimes(2);
    // Calculate expected index for DEFAULT_QWEN_MODEL dynamically
    // （DEFAULT_QWEN_MODEL の期待インデックスは動的に求める）
    const qwenModels = getFilteredQwenModels();
    const expectedCoderIndex = qwenModels.findIndex(
      (m) => m.id === DEFAULT_QWEN_MODEL,
    );
    expect(mockedSelect.mock.calls[1][0].initialIndex).toBe(expectedCoderIndex);
  });

  // These five mirror the policy already pinned one layer down in
  // ui/opentui/dialog-data.test.ts. Workspace settings land in the committed
  // <project>/.qwen/settings.json, so `shareableAuxSelector` at the fast and
  // compaction call sites is what decides whether a credential endpoint
  // reaches disk. Nested here rather than at module scope so this suite's
  // clearAllMocks/cleanup hooks apply — `mockedSelect.mock.calls[0]` is only
  // this test's own render when they do.
  //
  // 日本語
  // 以下の 5 つは、1 つ下の層の ui/opentui/dialog-data.test.ts ですでに固定している方針と同じものを確認する。
  // ワークスペース設定はコミットされる <project>/.qwen/settings.json に書かれるので、fast と compaction の
  // 呼び出し箇所にある `shareableAuxSelector` が、認証情報入りのエンドポイントをディスクに書くかどうかを決める。
  // モジュール直下ではなくここに入れ子にしているのは、このスイートの clearAllMocks / cleanup フックを効かせるため。
  // そうすれば `mockedSelect.mock.calls[0]` が確実にそのテスト自身の描画になる。
  // 【補足】ワークスペース（プロジェクト）スコープの設定はリポジトリにコミットされ他人と共有され得るため、
  // URL 中の user:password@ やクエリ文字列の秘密情報を書き出すと漏洩につながる。
  // ここでは props の persistScope（'workspace' / 'user'）で保存先スコープを指定して、書き出される値を検証する。
  describe('workspace-scope persistence', () => {
    // 【補足】user:tok3n@ を含む URL の行を fast モデルに選んだ場合、ワークスペース設定には
    // エンドポイント無しの `openai:shared-fast` だけを保存し、このセッションの Config にはエンドポイント付きで
    // 反映する（今回の実行では選んだ行どおりに動く）。表示文言で「共有設定なのでエンドポイントは保存しない」と知らせる。
    it('fast mode keeps a credential endpoint out of workspace-scope settings', async () => {
      const setFastModel = vi.fn();
      const { mockSettings, recordSlashCommand } = renderComponent(
        { isFastModelMode: true, persistScope: 'workspace' },
        {
          getAuthType: vi.fn(() => AuthType.USE_OPENAI),
          getModel: vi.fn(() => 'qwen3.7-max'),
          getAllConfiguredModels: vi.fn(() => [
            {
              id: 'shared-fast',
              label: 'shared-fast (corp proxy)',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://user:tok3n@proxy.corp.example/v1',
            },
            {
              id: 'shared-fast',
              label: 'shared-fast (free quota)',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://b.example/v1',
            },
          ]),
          getContentGeneratorConfig: vi.fn(() => ({
            authType: AuthType.USE_OPENAI,
            model: 'qwen3.7-max',
          })),
          setFastModel,
        } as unknown as Partial<Config>,
        { isTrusted: true },
      );

      const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
      await childOnSelect(
        `${AuthType.USE_OPENAI}::shared-fast\0https://user:tok3n@proxy.corp.example/v1`,
      );

      // The shareable .qwen/settings.json only gets the bare selector.
      // （共有される .qwen/settings.json にはエンドポイント無しのセレクターだけが入る）
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'fastModel',
        'openai:shared-fast',
      );
      // This session's in-memory pin still binds the row the user picked.
      // （このセッションのメモリ上の指定は、利用者が選んだ行にきちんと結び付いたまま）
      expect(setFastModel).toHaveBeenCalledWith(
        'openai:shared-fast\0https://user:tok3n@proxy.corp.example/v1',
      );
      expect(recordSlashCommand).toHaveBeenCalledWith({
        phase: 'result',
        rawCommand: '/model',
        outputHistoryItems: [
          {
            type: 'success',
            text:
              'Fast Model: openai:shared-fast (this project)' +
              ' (endpoint not saved: project settings are shared)',
          },
        ],
      });
    });

    // 【補足】認証情報を含まない公開 URL なら、ワークスペース設定にもエンドポイント付きで保存してよい。
    it('fast mode keeps a public endpoint disambiguator in workspace-scope settings', async () => {
      const setFastModel = vi.fn();
      const { mockSettings, recordSlashCommand } = renderComponent(
        { isFastModelMode: true, persistScope: 'workspace' },
        {
          getAuthType: vi.fn(() => AuthType.USE_OPENAI),
          getModel: vi.fn(() => 'qwen3.7-max'),
          getAllConfiguredModels: vi.fn(() => [
            {
              id: 'shared-fast',
              label: 'shared-fast (a)',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://a.example/v1',
            },
            {
              id: 'shared-fast',
              label: 'shared-fast (b)',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://b.example/v1',
            },
          ]),
          getContentGeneratorConfig: vi.fn(() => ({
            authType: AuthType.USE_OPENAI,
            model: 'qwen3.7-max',
          })),
          setFastModel,
        } as unknown as Partial<Config>,
        { isTrusted: true },
      );

      const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
      await childOnSelect(
        `${AuthType.USE_OPENAI}::shared-fast\0https://b.example/v1`,
      );

      // A kept URL stays byte-identical, which Config.pinnedAuxEndpoint needs
      // to resolve the pin by exact compare.
      // （残す URL は 1 バイトも変えない。Config.pinnedAuxEndpoint が完全一致比較で指定を解決するため）
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'fastModel',
        'openai:shared-fast\0https://b.example/v1',
      );
      expect(recordSlashCommand).toHaveBeenCalledWith({
        phase: 'result',
        rawCommand: '/model',
        outputHistoryItems: [
          {
            type: 'success',
            text: 'Fast Model: openai:shared-fast (this project)',
          },
        ],
      });
    });

    // 【補足】userinfo が無くても、クエリ文字列に秘密（?key=sk-1）を含む URL はワークスペース設定に書かない。
    it('fast mode keeps a query-secret endpoint out of workspace-scope settings', async () => {
      const setFastModel = vi.fn();
      const { mockSettings, recordSlashCommand } = renderComponent(
        { isFastModelMode: true, persistScope: 'workspace' },
        {
          getAuthType: vi.fn(() => AuthType.USE_OPENAI),
          getModel: vi.fn(() => 'qwen3.7-max'),
          getAllConfiguredModels: vi.fn(() => [
            {
              id: 'shared-fast',
              label: 'shared-fast (gateway)',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://gw.example/v1?key=sk-1',
            },
          ]),
          getContentGeneratorConfig: vi.fn(() => ({
            authType: AuthType.USE_OPENAI,
            model: 'qwen3.7-max',
          })),
          setFastModel,
        } as unknown as Partial<Config>,
        { isTrusted: true },
      );

      const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
      await childOnSelect(
        `${AuthType.USE_OPENAI}::shared-fast\0https://gw.example/v1?key=sk-1`,
      );

      // Fail closed: a userinfo-stripping predicate alone would call this URL
      // clean and copy the query secret into the shared file.
      // （安全側に倒す（fail closed）: userinfo を剥がすだけの判定だと、この URL を「きれい」と判断して
      //   クエリ中の秘密を共有ファイルへコピーしてしまう。公開と証明できない URL は保存しない）
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'fastModel',
        'openai:shared-fast',
      );
      expect(recordSlashCommand).toHaveBeenCalledWith({
        phase: 'result',
        rawCommand: '/model',
        outputHistoryItems: [
          {
            type: 'success',
            text:
              'Fast Model: openai:shared-fast (this project)' +
              ' (endpoint not saved: project settings are shared)',
          },
        ],
      });
    });

    // 【補足】User スコープ（個人のファイル）なら認証情報入りの URL でも一切加工せずに保存する。
    // 表示は「(global)」になる。
    it('fast mode keeps a credential endpoint byte-identical at user scope', async () => {
      const setFastModel = vi.fn();
      const { mockSettings, recordSlashCommand } = renderComponent(
        { isFastModelMode: true, persistScope: 'user' },
        {
          getAuthType: vi.fn(() => AuthType.USE_OPENAI),
          getModel: vi.fn(() => 'qwen3.7-max'),
          getAllConfiguredModels: vi.fn(() => [
            {
              id: 'shared-fast',
              label: 'shared-fast (corp proxy)',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://user:tok3n@proxy.corp.example/v1',
            },
          ]),
          getContentGeneratorConfig: vi.fn(() => ({
            authType: AuthType.USE_OPENAI,
            model: 'qwen3.7-max',
          })),
          setFastModel,
        } as unknown as Partial<Config>,
        // User scope is never rewritten, so the trust fallback is not in play.
        // （User スコープの値は書き換えられないので、信頼されていないワークスペース向けの代替処理は関係しない）
        { isTrusted: false },
      );

      const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
      await childOnSelect(
        `${AuthType.USE_OPENAI}::shared-fast\0https://user:tok3n@proxy.corp.example/v1`,
      );

      // The private user file keeps the suffix untouched.
      // （個人用のユーザー設定ファイルでは \0 以降の接尾辞をそのまま残す）
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.User,
        'fastModel',
        'openai:shared-fast\0https://user:tok3n@proxy.corp.example/v1',
      );
      expect(setFastModel).toHaveBeenCalledWith(
        'openai:shared-fast\0https://user:tok3n@proxy.corp.example/v1',
      );
      expect(recordSlashCommand).toHaveBeenCalledWith({
        phase: 'result',
        rawCommand: '/model',
        outputHistoryItems: [
          { type: 'success', text: 'Fast Model: openai:shared-fast (global)' },
        ],
      });
    });

    // 【補足】compaction モデルでも fast と同じく、ワークスペース設定には認証情報入りエンドポイントを書かない。
    it('compaction mode keeps a credential endpoint out of workspace-scope settings', async () => {
      const setCompactionModel = vi.fn();
      const { mockSettings, recordSlashCommand } = renderComponent(
        { isCompactionModelMode: true, persistScope: 'workspace' },
        {
          getAuthType: vi.fn(() => AuthType.USE_OPENAI),
          getModel: vi.fn(() => 'gpt-4'),
          getAllConfiguredModels: vi.fn(() => [
            {
              id: 'shared-fast',
              label: 'shared-fast (corp proxy)',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://user:tok3n@proxy.corp.example/v1',
            },
          ]),
          getContentGeneratorConfig: vi.fn(() => ({
            authType: AuthType.USE_OPENAI,
            model: 'gpt-4',
          })),
          isCurrentPrimaryModel: vi.fn(() => false),
          setCompactionModel,
        } as unknown as Partial<Config>,
        { isTrusted: true },
      );

      const childOnSelect = mockedSelect.mock.calls[0][0].onSelect;
      await childOnSelect(
        `${AuthType.USE_OPENAI}::shared-fast\0https://user:tok3n@proxy.corp.example/v1`,
      );

      expect(mockSettings.setValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'compactionModel',
        'openai:shared-fast',
      );
      expect(setCompactionModel).toHaveBeenCalledWith(
        'openai:shared-fast\0https://user:tok3n@proxy.corp.example/v1',
      );
      expect(recordSlashCommand).toHaveBeenCalledWith({
        phase: 'result',
        rawCommand: '/model',
        outputHistoryItems: [
          {
            type: 'success',
            text:
              'Compaction Model: openai:shared-fast (this project)' +
              ' (endpoint not saved: project settings are shared)',
          },
        ],
      });
    });
  });
});

// 【補足】ダイアログの選択キー（表示用）を、settings に保存する補助モデル用セレクター形式へ変換する
// 純粋関数 encodeAuxModelSelector の単体テスト。変換規則:
// - `authType::modelId[\0baseUrl]` → `authType:modelId[\0baseUrl]`（区切りを :: から : に変え、\0 以降は維持）
// - `$runtime|authType|modelId`   → `authType:modelId`（位置で分割）
// - それ以外（素の ID、形式不正）  → そのまま返す
describe('encodeAuxModelSelector', () => {
  it('encodes the "authType::modelId" key, keeping the baseUrl disambiguator', () => {
    // Same-id endpoints under one authType are distinct registry entries; the
    // persisted selector must carry the endpoint or resolution falls back to
    // a first-match scan that can bind the wrong provider's key (#12760).
    //
    // 日本語
    // 同じ authType 内で ID が同じでもエンドポイントが違えば、レジストリ上は別の項目になる。
    // 保存するセレクターにエンドポイントを含めないと、解決時に「最初に一致したもの」を探す処理にフォールバックし、
    // 別プロバイダーの API キーに結び付いてしまう恐れがある（#12760）。
    expect(
      encodeAuxModelSelector('openai::gpt-4o\0https://api.example.com'),
    ).toBe('openai:gpt-4o\0https://api.example.com');
    expect(encodeAuxModelSelector('openai::gpt-4o')).toBe('openai:gpt-4o');
  });

  it('encodes the "$runtime|authType|modelId" key by positional split', () => {
    expect(encodeAuxModelSelector('$runtime|openai|gpt-4o')).toBe(
      'openai:gpt-4o',
    );
  });

  it('passes a bare id (and a malformed runtime key) through unchanged', () => {
    expect(encodeAuxModelSelector('gpt-4o')).toBe('gpt-4o');
    expect(encodeAuxModelSelector('$runtime|openai')).toBe('$runtime|openai');
  });
});
