/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: <AppHeader />（AppHeader.tsx）のテスト。
// AppHeader は CLI 起動時に表示されるヘッダー（ロゴ/バナー、バージョン、認証方式とモデル名、
// 作業ディレクトリ、起動時のヒント）を描画するコンポーネント。
// React の Context（Config / Settings / VimMode / UIState）を Provider で包んで値を注入し、
// 設定（ui.hideTips / hideBanner / カスタムバナー）や認証方式（Qwen サブスクリプションか否か）、
// スクリーンリーダー有無に応じた表示の違いを検証する。
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import { AppHeader } from './AppHeader.js';
import { ConfigContext } from '../contexts/ConfigContext.js';
import { SettingsContext } from '../contexts/SettingsContext.js';
import { type UIState, UIStateContext } from '../contexts/UIStateContext.js';
import { VimModeProvider } from '../contexts/VimModeContext.js';
import * as useTerminalSize from '../hooks/useTerminalSize.js';
import type { LoadedSettings } from '../../config/settings.js';

// 【補足】端末サイズ取得フックをモックし、テスト環境の端末幅に依存せず常に 120x24 で描画させる。
vi.mock('../hooks/useTerminalSize.js');
const useTerminalSizeMock = vi.mocked(useTerminalSize.useTerminalSize);

// 【補足】テスト用の LoadedSettings を作るヘルパー。ui 設定を merged（統合後）と user（ユーザー設定）の両方に入れる。
// `as never` は型チェックを回避するためのキャスト（テストに必要な項目だけを持つ不完全なオブジェクトのため）。
const createSettings = (options?: {
  hideTips?: boolean;
  hideBanner?: boolean;
  customBannerTitle?: string;
  customBannerSubtitle?: string;
  customAsciiArt?: unknown;
}): LoadedSettings => {
  const ui = {
    hideTips: options?.hideTips ?? true,
    hideBanner: options?.hideBanner,
    customBannerTitle: options?.customBannerTitle,
    customBannerSubtitle: options?.customBannerSubtitle,
    customAsciiArt: options?.customAsciiArt,
  };
  return {
    merged: { ui },
    system: { settings: {}, originalSettings: {}, path: '' },
    systemDefaults: { settings: {}, originalSettings: {}, path: '' },
    user: {
      settings: { ui },
      originalSettings: { ui },
      path: '/home/u/.qwen/settings.json',
    },
    workspace: { settings: {}, originalSettings: {}, path: '' },
  } as never;
};

// 【補足】ヘッダー描画で参照される Config のメソッドだけを持つモック。overrides で個別に差し替える。
const createMockConfig = (overrides = {}) => ({
  getContentGeneratorConfig: vi.fn(() => ({ authType: undefined })),
  getSubscriptionPlan: () => undefined,
  getModel: vi.fn(() => 'gemini-pro'),
  getModelDisplayName: vi.fn(() => 'Gemini Pro'),
  getModelsConfig: () => ({ getModelDisplayName: () => 'Gemini Pro' }),
  getTargetDir: vi.fn(() => '/projects/qwen-code'),
  getMcpServers: vi.fn(() => ({})),
  getBlockedMcpServers: vi.fn(() => []),
  getDebugMode: vi.fn(() => false),
  getScreenReader: vi.fn(() => false),
  ...overrides,
});

const createMockUIState = (overrides: Partial<UIState> = {}): UIState =>
  ({
    branchName: 'main',
    nightly: false,
    debugMessage: '',
    currentModel: 'gemini-pro',
    sessionStats: {
      lastPromptTokenCount: 0,
    },
    ...overrides,
  }) as UIState;

// 【補足】必要な Context Provider で AppHeader を包んで描画するヘルパー（React の依存注入の仕組み）。
const renderWithProviders = (
  uiState: UIState,
  settings = createSettings(),
  config = createMockConfig(),
) => {
  useTerminalSizeMock.mockReturnValue({ columns: 120, rows: 24 });
  return render(
    <ConfigContext.Provider value={config as never}>
      <SettingsContext.Provider value={settings}>
        <VimModeProvider settings={settings}>
          <UIStateContext.Provider value={uiState}>
            <AppHeader version="1.2.3" />
          </UIStateContext.Provider>
        </VimModeProvider>
      </SettingsContext.Provider>
    </ConfigContext.Provider>,
  );
};

describe('<AppHeader />', () => {
  // 【補足】アドバイザー（別モデルが助言する機能）の実行中でも、ヘッダーにはユーザーが選んだ実行モデル
  // （currentModel）を表示し、Config.getModelDisplayName が返すアドバイザーのモデル名に置き換えない。
  it('keeps the selected executor model while an advisor runtime is active', () => {
    const getModelDisplayName = vi.fn((model: string) => model);
    const { lastFrame } = renderWithProviders(
      createMockUIState({ currentModel: 'executor-model' }),
      createSettings(),
      createMockConfig({
        getModelDisplayName: () => 'advisor-model',
        getModelsConfig: () => ({ getModelDisplayName }),
      }),
    );
    expect(lastFrame()).toContain('executor-model');
    expect(lastFrame()).not.toContain('advisor-model');
    expect(getModelDisplayName).toHaveBeenCalledWith('executor-model');
  });

  // 【補足】Qwen サブスクリプション認証時は、実際の契約プラン（Plus / Pro）をヘッダーに表示する。
  it.each(['plus', 'pro'] as const)(
    'uses the real %s plan in the subscription header',
    (plan) => {
      const ui = renderWithProviders(
        createMockUIState({ currentModel: 'qwen3.8-max' }),
        createSettings(),
        createMockConfig({
          getContentGeneratorConfig: () => ({ authType: 'qwen-subscription' }),
          getSubscriptionPlan: () => plan,
          getModelsConfig: () => ({
            getModelDisplayName: (model: string) => model,
          }),
        }),
      );
      expect(ui.lastFrame()).toContain(
        `Qwen ${plan === 'pro' ? 'Pro' : 'Plus'} | [Qwen Subscription] qwen3.8-max`,
      );
      ui.unmount();
    },
  );

  // 【補足】認証方式がサブスクリプションでなくなった後に、以前のプラン情報が残って表示されないこと。
  it('hides a stale plan when the active authentication is no longer subscription', () => {
    const ui = renderWithProviders(
      createMockUIState(),
      createSettings(),
      createMockConfig({
        getContentGeneratorConfig: () => ({ authType: undefined }),
        getSubscriptionPlan: () => 'pro',
      }),
    );
    expect(ui.lastFrame()).not.toContain('Qwen Pro');
    expect(ui.lastFrame()).not.toContain('[Qwen Subscription]');
    ui.unmount();
  });

  // 【補足】サブスクリプション利用時は、冗長な「/usage でプラン使用量を確認」ヒントや通常の Tips を出さない。
  it('omits the redundant subscription startup tip', () => {
    const ui = renderWithProviders(
      createMockUIState(),
      createSettings({ hideTips: false }),
      createMockConfig({
        getContentGeneratorConfig: () => ({ authType: 'qwen-subscription' }),
      }),
    );
    expect(ui.lastFrame()).not.toContain(
      'Tip: Run /usage to see your plan usage.',
    );
    expect(ui.lastFrame()).not.toContain('Tips:');
    ui.unmount();
  });

  // 【補足】ヒント非表示設定、またはスクリーンリーダー利用時は使用量ヒントも出さない。
  it.each([
    { hideTips: true, screenReader: false },
    { hideTips: false, screenReader: true },
  ])(
    'hides the subscription usage tip when requested (%j)',
    ({ hideTips, screenReader }) => {
      const ui = renderWithProviders(
        createMockUIState(),
        createSettings({ hideTips }),
        createMockConfig({
          getContentGeneratorConfig: () => ({ authType: 'qwen-subscription' }),
          getScreenReader: () => screenReader,
        }),
      );
      expect(ui.lastFrame()).not.toContain(
        'Tip: Run /usage to see your plan usage.',
      );
      ui.unmount();
    },
  );

  // 【補足】他のプロバイダーでは通常の起動時ヒント（Tips:）を表示する。
  it('retains the normal startup tip for other providers', () => {
    const ui = renderWithProviders(
      createMockUIState(),
      createSettings({ hideTips: false }),
    );
    expect(ui.lastFrame()).toContain('Tips:');
    expect(ui.lastFrame()).not.toContain(
      'Tip: Run /usage to see your plan usage.',
    );
    ui.unmount();
  });

  it('shows the working directory', () => {
    const { lastFrame } = renderWithProviders(createMockUIState());
    expect(lastFrame()).toContain('/projects/qwen-code');
  });

  // 【補足】スクリーンリーダー利用時は装飾的なヘッダーを描画しない（読み上げのノイズを避けるため）。
  it('hides the header when screen reader is enabled', () => {
    const { lastFrame } = renderWithProviders(
      createMockUIState(),
      createSettings(),
      createMockConfig({ getScreenReader: vi.fn(() => true) }),
    );
    // When screen reader is enabled, header is not rendered
    // スクリーンリーダーが有効な場合、ヘッダーは描画されない。
    expect(lastFrame()).not.toContain('/projects/qwen-code');
    expect(lastFrame()).not.toContain('Qwen Code');
  });

  it('shows the header with all info when banner is visible', () => {
    const { lastFrame } = renderWithProviders(createMockUIState());
    expect(lastFrame()).toContain('>_ Qwen Code');
    expect(lastFrame()).toContain('Gemini Pro');
    expect(lastFrame()).toContain('/projects/qwen-code');
  });

  // 【補足】ui.hideBanner でバナー（ロゴ）だけを隠せること。
  it('hides the banner when ui.hideBanner is set, but keeps tips intact', () => {
    const { lastFrame } = renderWithProviders(
      createMockUIState(),
      createSettings({ hideTips: false, hideBanner: true }),
    );
    expect(lastFrame()).not.toContain('>_ Qwen Code');
    expect(lastFrame()).not.toContain('██╔═══██╗');
  });

  // 【補足】カスタムバナー設定（タイトル・サブタイトル）が resolveCustomBanner を経由して実際に描画され、
  // タイトルの後にサブタイトルが来ることを確認する。
  it('renders the custom subtitle end-to-end through resolveCustomBanner (replaces the blank spacer between title and auth line)', () => {
    const { lastFrame } = renderWithProviders(
      createMockUIState(),
      createSettings({
        customBannerTitle: 'DataWorks DataAgent',
        customBannerSubtitle: 'Built-in DataWorks Official Skills',
      }),
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('DataWorks DataAgent');
    expect(frame).toContain('Built-in DataWorks Official Skills');
    const titleIdx = frame.indexOf('DataWorks DataAgent');
    const subtitleIdx = frame.indexOf('Built-in DataWorks Official Skills');
    expect(titleIdx).toBeLessThan(subtitleIdx);
  });

  // 【補足】カスタムのタイトルと ASCII アートを指定すると、既定の Qwen ロゴは出ない。
  it('renders custom banner title and inline ASCII art end-to-end through resolveCustomBanner', () => {
    const { lastFrame } = renderWithProviders(
      createMockUIState(),
      createSettings({
        customBannerTitle: 'Acme CLI',
        customAsciiArt: '   ACME\n   ----',
      }),
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('Acme CLI');
    expect(frame).not.toContain('>_ Qwen Code');
    expect(frame).toContain('ACME');
    // Default Qwen logo must NOT bleed through when the user supplied art.
    // ユーザーがアートを指定したときは、既定の Qwen ロゴが混ざって表示されてはいけない。
    expect(frame).not.toContain('██╔═══██╗');
  });
});
