/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ProviderSetupSteps.tsx（/auth のプロバイダー設定ウィザードの各ステップ画面:
// プロトコル選択・API 形式選択・詳細設定・モデル ID 入力など）の描画とキー操作のテスト。
// 多くのテストではウィザードの状態機械（useProviderSetupFlow）を使わず、create*Flow() で作った
// 固定状態の偽オブジェクトを props として渡し、「その状態でどう描画され、どのコールバックを呼ぶか」だけを見る。
// 後半のいくつかは本物の useProviderSetupFlow をハーネス（テスト用の小さなコンポーネント）で組み合わせた結合テスト。
// 特にモデル選択ステップの「プロバイダーからのモデル自動取得（discovery）」の結果表示・並び順・
// 選択保持・キャンセルを重点的に検証している。
import { renderWithProviders } from '../../test-utils/render.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import {
  AuthType,
  customProvider,
  qwencloudStandardProvider,
  qwencloudTokenPlanProvider,
} from '@qwen-code/qwen-code-core';
import type { ModelSpec } from '@qwen-code/qwen-code-core';
import { setLanguageAsync } from '../../i18n/index.js';
import type { KeypressHandler, Key } from '../contexts/KeypressContext.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { ProviderSetupSteps } from './ProviderSetupSteps.js';
import {
  useProviderSetupFlow,
  type ProviderSetupFlow,
} from './useProviderSetupFlow.js';

// 【補足】useKeypress の第 2 引数のうち、モックが参照する isActive だけを型として定義している。
type UseKeypressMockOptions = { isActive: boolean };

// 【補足】discoverProviderModels（プロバイダーの /models API などから利用可能モデルを取得する core の関数）の代役。
// 実ネットワークに出ないよう、各テストで Promise を返す値を差し替える。
// vi.mock の importOriginal で core の本物を読み込み、この関数だけ差し替える（部分モック）。
// useKeypress もモック化し、本物のキーボード入力（stdin）を介さずにハンドラーを直接呼べるようにする。
const discoverProviderModelsMock = vi.hoisted(() => vi.fn());

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/qwen-code-core')>()),
  discoverProviderModels: discoverProviderModelsMock,
}));
vi.mock('../hooks/useKeypress.js');

// 【補足】isActive: true で登録されたキー入力ハンドラーを集めておく配列。
// pressKey は全ハンドラーに、pressLatestKey は最後に登録された（＝最も内側・最新の）ハンドラーだけにイベントを送る。
let activeKeypressHandlers: KeypressHandler[] = [];

describe('ProviderSetupSteps', () => {
  beforeEach(() => {
    activeKeypressHandlers = [];
    discoverProviderModelsMock.mockReset();
    vi.mocked(useKeypress).mockImplementation(
      (handler: KeypressHandler, options?: UseKeypressMockOptions) => {
        if (options?.isActive) {
          activeKeypressHandlers.push(handler);
        }
      },
    );
  });

  const pressKey = (
    name: string,
    sequence: string = name,
    overrides: Partial<Key> = {},
  ) => {
    if (activeKeypressHandlers.length === 0) {
      throw new Error(`No active keypress handler for ${name}`);
    }
    const event = {
      name,
      sequence,
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      ...overrides,
    };
    for (const handler of activeKeypressHandlers) {
      handler(event);
    }
  };

  const pressLatestKey = (
    name: string,
    sequence: string = name,
    overrides: Partial<Key> = {},
  ) => {
    const handler = activeKeypressHandlers.at(-1);
    if (!handler) {
      throw new Error(`No active keypress handler for ${name}`);
    }
    handler({
      name,
      sequence,
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      ...overrides,
    });
  };

  // 【補足】以下の create*Flow() は ProviderSetupFlow（useProviderSetupFlow の戻り値）の偽物を作るファクトリ。
  // state.step で表示するステップを指定し、操作系メソッドはすべて vi.fn() にして呼び出しを検査できるようにする。
  // - createProtocolFlow: プロトコル選択ステップ（カスタムプロバイダー）
  // - createAdvancedConfigFlow: 詳細設定ステップ（フォーカス移動を検査するため moveAdvancedFocus* を個別の vi.fn に）
  // - createModelIdsFlow: 推奨モデル（MiniMax のプリセット）付きのモデル選択ステップ
  // - createCustomModelIdsFlow: 推奨モデルなし（カスタムプロバイダー）のモデル選択ステップ
  const createProtocolFlow = (): ProviderSetupFlow => {
    const noop = vi.fn();
    return {
      state: {
        provider: customProvider,
        step: 'protocol',
        stepIndex: 0,
        totalSteps: 1,
        protocol: AuthType.USE_OPENAI,
        baseUrl: '',
        baseUrlPlaceholder: '',
        baseUrlOptionIndex: 0,
        baseUrlError: null,
        apiKey: '',
        apiKeyError: null,
        modelIds: '',
        modelIdsError: null,
        thinkingEnabled: false,
        modalityEnabled: false,
        modalityImage: true,
        modalityVideo: true,
        modalityAudio: true,
        modalityPdf: false,
        contextWindowSize: '',
        focusedConfigIndex: 0,
        previewJson: '',
      },
      start: noop,
      reset: noop,
      goBack: noop,
      selectProtocol: noop,
      selectBaseUrl: noop,
      highlightBaseUrl: noop,
      submitBaseUrl: noop,
      changeBaseUrl: noop,
      changeApiKey: noop,
      submitApiKey: noop,
      changeModelIds: noop,
      submitModelIds: noop,
      moveAdvancedFocusUp: noop,
      moveAdvancedFocusDown: noop,
      toggleFocusedAdvancedOption: noop,
      changeContextWindowSize: noop,
      submitAdvancedConfig: noop,
      submit: noop,
    } as unknown as ProviderSetupFlow;
  };

  const createAdvancedConfigFlow = (): ProviderSetupFlow => {
    const noop = vi.fn();
    return {
      state: {
        provider: {
          name: 'Custom',
          authType: AuthType.USE_OPENAI,
          protocol: AuthType.USE_OPENAI,
          showAdvancedConfig: true,
        },
        step: 'advancedConfig',
        stepIndex: 0,
        totalSteps: 1,
        protocol: AuthType.USE_OPENAI,
        baseUrl: '',
        baseUrlPlaceholder: '',
        baseUrlOptionIndex: 0,
        baseUrlError: null,
        apiKey: '',
        apiKeyError: null,
        modelIds: '',
        modelIdsError: null,
        thinkingEnabled: false,
        modalityEnabled: false,
        modalityImage: true,
        modalityVideo: true,
        modalityAudio: true,
        modalityPdf: false,
        contextWindowSize: '',
        focusedConfigIndex: 0,
        previewJson: '',
      },
      start: noop,
      reset: noop,
      goBack: noop,
      selectProtocol: noop,
      selectBaseUrl: noop,
      highlightBaseUrl: noop,
      submitBaseUrl: noop,
      changeBaseUrl: noop,
      changeApiKey: noop,
      submitApiKey: noop,
      changeModelIds: noop,
      clearModelIdsError: vi.fn(),
      submitModelIds: noop,
      moveAdvancedFocusUp: vi.fn(),
      moveAdvancedFocusDown: vi.fn(),
      toggleFocusedAdvancedOption: noop,
      changeContextWindowSize: noop,
      submitAdvancedConfig: noop,
      submit: noop,
    } as unknown as ProviderSetupFlow;
  };

  const createModelIdsFlow = ({
    modelIds = 'MiniMax-M3, MiniMax-M2.7',
    explicitModelIds = [],
    submitModelIds = vi.fn(),
  }: {
    modelIds?: string;
    explicitModelIds?: string[];
    submitModelIds?: ReturnType<typeof vi.fn>;
  } = {}): ProviderSetupFlow => {
    const noop = vi.fn();
    return {
      state: {
        provider: {
          id: 'minimax',
          label: 'MiniMax API Key',
          description: 'Quick setup for MiniMax models',
          protocol: AuthType.USE_OPENAI,
          baseUrl: 'https://api.minimax.io/v1',
          envKey: 'MINIMAX_API_KEY',
          models: [
            {
              id: 'MiniMax-M3',
              contextWindowSize: 1000000,
              modalities: { image: true, video: true },
            },
            { id: 'MiniMax-M2.7', contextWindowSize: 204800 },
            { id: 'MiniMax-M2.5', contextWindowSize: 196608 },
          ],
          modelsEditable: true,
          modelNamePrefix: 'MiniMax',
        },
        step: 'models',
        stepIndex: 0,
        totalSteps: 1,
        protocol: AuthType.USE_OPENAI,
        baseUrl: '',
        baseUrlPlaceholder: '',
        baseUrlOptionIndex: 0,
        baseUrlError: null,
        apiKey: '',
        apiKeyError: null,
        modelIds,
        explicitModelIds,
        modelIdsError: null,
        thinkingEnabled: false,
        modalityEnabled: false,
        modalityImage: true,
        modalityVideo: true,
        modalityAudio: true,
        modalityPdf: false,
        contextWindowSize: '',
        focusedConfigIndex: 0,
        previewJson: '',
      },
      start: noop,
      reset: noop,
      goBack: noop,
      selectProtocol: noop,
      selectBaseUrl: noop,
      highlightBaseUrl: noop,
      submitBaseUrl: noop,
      changeBaseUrl: noop,
      changeApiKey: noop,
      submitApiKey: noop,
      changeModelIds: noop,
      clearModelIdsError: vi.fn(),
      submitModelIds,
      moveAdvancedFocusUp: noop,
      moveAdvancedFocusDown: noop,
      toggleFocusedAdvancedOption: noop,
      changeContextWindowSize: noop,
      submitAdvancedConfig: noop,
      submit: noop,
    } as unknown as ProviderSetupFlow;
  };

  const createCustomModelIdsFlow = ({
    modelIds = 'model-a, model-b',
    submitModelIds = vi.fn(),
  }: {
    modelIds?: string;
    submitModelIds?: ReturnType<typeof vi.fn>;
  } = {}): ProviderSetupFlow => {
    const noop = vi.fn();
    return {
      state: {
        provider: {
          id: 'custom-openai-compatible',
          label: 'Custom Provider',
          description: 'Manually connect a provider',
          protocol: AuthType.USE_OPENAI,
          modelsEditable: true,
          showAdvancedConfig: true,
        },
        step: 'models',
        stepIndex: 0,
        totalSteps: 1,
        protocol: AuthType.USE_OPENAI,
        baseUrl: '',
        baseUrlPlaceholder: '',
        baseUrlOptionIndex: 0,
        baseUrlError: null,
        apiKey: '',
        apiKeyError: null,
        modelIds,
        modelIdsError: null,
        thinkingEnabled: false,
        modalityEnabled: false,
        modalityImage: true,
        modalityVideo: true,
        modalityAudio: false,
        modalityPdf: false,
        contextWindowSize: '',
        focusedConfigIndex: 0,
        previewJson: '',
      },
      start: noop,
      reset: noop,
      goBack: noop,
      selectProtocol: noop,
      selectBaseUrl: noop,
      highlightBaseUrl: noop,
      submitBaseUrl: noop,
      changeBaseUrl: noop,
      changeApiKey: noop,
      submitApiKey: noop,
      changeModelIds: noop,
      clearModelIdsError: vi.fn(),
      submitModelIds,
      moveAdvancedFocusUp: noop,
      moveAdvancedFocusDown: noop,
      toggleFocusedAdvancedOption: noop,
      changeContextWindowSize: noop,
      submitAdvancedConfig: noop,
      submit: noop,
    } as unknown as ProviderSetupFlow;
  };

  // 【補足】プロバイダーを「モデル自動取得（discovery）対応」にし、取得に必要な baseUrl と API キーを設定する。
  // これにより ProviderSetupSteps はマウント時に discoverProviderModels を呼ぶ。
  const enableDiscovery = (flow: ProviderSetupFlow) => {
    if (!flow.state.provider) {
      throw new Error('Expected a provider');
    }
    flow.state.provider = {
      ...flow.state.provider,
      supportsModelDiscovery: true,
    };
    flow.state.baseUrl = 'https://example.com/v1';
    flow.state.apiKey = 'secret-key';
  };

  // 【補足】プロトコル選択では OpenAI 互換は 1 項目だけ出し（Responses を別項目にしない）、
  // Chat Completions / Responses の選択は別の wireApi ステップで出すことを確認する。
  it('shows one OpenAI provider choice and a separate API step', () => {
    const flow = createProtocolFlow();

    const { lastFrame, unmount } = renderWithProviders(
      <ProviderSetupSteps flow={flow} />,
    );

    expect(lastFrame()).toContain('OpenAI-compatible');
    expect(lastFrame()).not.toContain('OpenAI Responses');
    unmount();
    flow.state.step = 'wireApi';
    flow.state.wireApi = 'responses';
    flow.selectWireApi = vi.fn();
    const apiView = renderWithProviders(<ProviderSetupSteps flow={flow} />);
    expect(apiView.lastFrame()).toContain('Chat Completions');
    expect(apiView.lastFrame()).toContain('Responses');
    apiView.unmount();
  });
  // 【補足】詳細設定ステップで Ctrl+P / Ctrl+N（emacs 風の上下移動）がフォーカス移動に割り当てられていること。
  it('maps Ctrl+P/N to advanced-config focus navigation', () => {
    const flow = createAdvancedConfigFlow();

    const { unmount } = renderWithProviders(<ProviderSetupSteps flow={flow} />);

    pressKey('p', '\u0010', { ctrl: true });
    pressKey('n', '\u000E', { ctrl: true });

    expect(flow.moveAdvancedFocusUp).toHaveBeenCalledTimes(1);
    expect(flow.moveAdvancedFocusDown).toHaveBeenCalledTimes(1);
    unmount();
  });

  // 【補足】推奨モデルを持つプリセットのモデル選択画面の見た目を確認する。自由入力欄が主で、
  // その下に推奨モデル（◉ 選択 / ○ 未選択のラジオ風記号）とコンテキスト長・対応モダリティを表示する。
  // 旧 UI の文言（[x] チェックボックスや「カンマ区切りで入力」等）が出ないことも確認している。
  it('renders predefined editable models with a primary free-form input and recommendations', () => {
    const flow = createModelIdsFlow();

    const { lastFrame, unmount } = renderWithProviders(
      <ProviderSetupSteps flow={flow} />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('Enter model IDs directly');
    expect(frame).toContain('Recommended models');
    expect(frame).not.toContain('Other models from the provider');
    expect(frame).toContain(
      'Checked recommended models are applied on submit but not copied into the input.',
    );
    expect(frame).toContain('◉');
    expect(frame).toContain('○');
    expect(frame).not.toContain('›');
    expect(frame).not.toContain('[x]');
    expect(frame).not.toContain('[ ]');
    expect(frame).toContain('MiniMax-M3');
    expect(frame).toContain('1,000,000 tokens');
    expect(frame).toContain('text/image/video');
    expect(frame).toContain('204,800 tokens, text');
    expect(frame).not.toContain('Edit raw / custom model IDs');
    expect(frame).not.toContain('Tab for custom IDs');
    expect(frame).toContain('Search');
    expect(frame).toContain(
      '↑↓/Tab to switch input, search, and recommendations',
    );
    expect(frame).not.toContain('Enter model IDs separated by commas');
    unmount();
  });

  // 【補足】下矢印で推奨モデル一覧にフォーカスを移してから文字を打つと、検索欄に入力されて一覧が絞り込まれる。
  // act() は React の状態更新を確定させてから次の検証に進むためのラッパー。
  it('filters recommended models when typing search while recommendations are focused', async () => {
    const flow = createModelIdsFlow();

    const { lastFrame, unmount } = renderWithProviders(
      <ProviderSetupSteps flow={flow} />,
    );

    await act(async () => {
      pressLatestKey('down');
    });
    await act(async () => {
      pressLatestKey('M', 'M');
    });
    await act(async () => {
      pressLatestKey('3', '3');
    });

    const frame = lastFrame() ?? '';
    expect(frame).toContain('> M3');
    expect(frame).toContain('MiniMax-M3');
    expect(frame).not.toContain('MiniMax-M2.7');
    expect(frame).not.toContain('MiniMax-M2.5');
    unmount();
  });

  // 【補足】検索に一致する推奨モデルが無いときの空表示メッセージを確認する。
  it('shows the fallback empty state when no recommended model matches', async () => {
    const flow = createModelIdsFlow();
    const { lastFrame, unmount } = renderWithProviders(
      <ProviderSetupSteps flow={flow} />,
    );

    await act(async () => {
      pressLatestKey('down');
    });
    await act(async () => {
      pressLatestKey('z', 'z');
    });

    expect(lastFrame()).toContain('No recommended models match.');
    unmount();
  });

  // 【補足】modelIds に推奨モデルの ID が含まれていても、自由入力欄にはそれ以外（custom-model）だけを表示し、
  // 推奨モデルは一覧側の ◉ として表示する（二重表示しない）ことを確認する。
  // ︎ は記号を絵文字ではなくテキストとして表示させる異体字セレクタ。
  it('keeps recommended selections out of the free-form model input', () => {
    const flow = createModelIdsFlow({
      modelIds: 'custom-model, MiniMax-M3, MiniMax-M2.7',
    });

    const { lastFrame, unmount } = renderWithProviders(
      <ProviderSetupSteps flow={flow} />,
    );

    const frame = lastFrame() ?? '';
    const inputLine = frame
      .split('\n')
      .find((line) => line.includes('custom-model'));
    expect(inputLine).toContain('custom-model');
    expect(inputLine).not.toContain('MiniMax-M3');
    expect(inputLine).not.toContain('MiniMax-M2.7');
    expect(frame).toMatch(/◉\uFE0E\s+MiniMax-M3/);
    expect(frame).toMatch(/◉\uFE0E\s+MiniMax-M2\.7/);
    unmount();
  });

  // 【補足】送信時、推奨モデル（推奨順）→ 自由入力（入力順）の順に並べ、重複を除くことを確認する。
  it('deduplicates typed and recommended model IDs on submit', () => {
    const submitModelIds = vi.fn();
    const flow = createModelIdsFlow({
      modelIds: 'custom-model, MiniMax-M3, MiniMax-M3, MiniMax-M2.7',
      submitModelIds,
    });

    const { unmount } = renderWithProviders(<ProviderSetupSteps flow={flow} />);

    pressKey('return', '\r');

    expect(submitModelIds).toHaveBeenCalledWith({
      modelIds: ['MiniMax-M3', 'MiniMax-M2.7', 'custom-model'],
    });
    unmount();
  });

  // 【補足】推奨モデルを持たないカスタムプロバイダーでは、従来どおりカンマ区切りの入力欄をそのまま使う。
  it('preserves comma-separated model IDs for custom providers', () => {
    const submitModelIds = vi.fn();
    const flow = createCustomModelIdsFlow({
      modelIds: 'model-a, model-b',
      submitModelIds,
    });

    const { lastFrame, unmount } = renderWithProviders(
      <ProviderSetupSteps flow={flow} />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('Enter model IDs separated by commas');
    expect(frame).toContain('model-a, model-b');

    pressLatestKey('return', '\r');

    expect(submitModelIds).toHaveBeenCalledTimes(1);
    unmount();
  });

  // 【補足】discovery が終わるまで（決して解決しない Promise で再現）はモデル編集 UI を出さず、
  // 「読み込み中…」と Esc で戻れる案内だけを表示すること、discoverProviderModels に正しい引数
  // （baseUrl・API キー・静的モデル一覧・中断用 signal・プロトコル）が渡ることを確認する。
  it('does not mount the model editor before discovery settles', () => {
    discoverProviderModelsMock.mockReturnValue(new Promise(() => {}));
    const flow = createModelIdsFlow();
    enableDiscovery(flow);

    const { lastFrame, unmount } = renderWithProviders(
      <ProviderSetupSteps flow={flow} />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('Loading models from provider…');
    expect(frame).toContain('Esc to go back');
    expect(frame).not.toContain('Enter model IDs directly');
    expect(discoverProviderModelsMock).toHaveBeenCalledWith({
      baseUrl: 'https://example.com/v1',
      apiKey: 'secret-key',
      staticModels: flow.state.provider?.models,
      signal: expect.any(AbortSignal),
      protocol: 'openai',
    });
    unmount();
  });

  // 【補足】カスタムプロバイダーでは、プロトコル × API 形式の組み合わせから discovery 用のプロトコル名を決める
  // （OpenAI + Responses → 'openai-responses' など）。maxRedirects: 0 はユーザー入力の URL に対して
  // リダイレクトを追わない（API キーを別ホストへ送らない）ための指定【推測】。
  it.each([
    [AuthType.USE_OPENAI, 'chat-completions', 'openai'],
    [AuthType.USE_OPENAI, 'responses', 'openai-responses'],
    [AuthType.USE_ANTHROPIC, 'chat-completions', 'anthropic'],
  ] as const)(
    'discovers custom %s %s models',
    (protocol, wireApi, expected) => {
      discoverProviderModelsMock.mockReturnValue(new Promise(() => {}));
      const flow = createCustomModelIdsFlow();
      flow.state.provider = customProvider;
      flow.state.protocol = protocol;
      flow.state.wireApi = wireApi;
      const { lastFrame, unmount } = renderWithProviders(
        <ProviderSetupSteps flow={flow} />,
      );
      expect(lastFrame()).toContain('Loading models from provider…');
      expect(discoverProviderModelsMock).toHaveBeenCalledWith(
        expect.objectContaining({ protocol: expected, maxRedirects: 0 }),
      );
      unmount();
    },
  );

  // 【補足】カスタムプロバイダーで discovery に成功した場合、保存済みの選択（model-a）は一覧で ◉ に、
  // 一覧に無いもの（unlisted）は自由入力欄に残す。Tab 2 回で一覧へ移り Space で model-a を外すと、
  // 送信されるのは unlisted だけになることを確認する。
  it('restores saved custom selections in the discovered candidate rows', async () => {
    discoverProviderModelsMock.mockResolvedValue([
      { id: 'model-a' },
      { id: 'new-model' },
    ]);
    const submitModelIds = vi.fn();
    const flow = createCustomModelIdsFlow({
      modelIds: 'model-a, unlisted',
      submitModelIds,
    });
    flow.state.provider = customProvider;
    const { lastFrame, unmount } = renderWithProviders(
      <ProviderSetupSteps flow={flow} />,
    );
    await act(async () => {});
    expect(lastFrame()).toMatch(/◉\uFE0E\s+model-a/);
    expect(lastFrame()).toMatch(/○\uFE0E\s+new-model/);
    expect(lastFrame()).toContain('unlisted');
    await act(async () => {
      pressLatestKey('tab', '\t');
    });
    await act(async () => {
      pressLatestKey('tab', '\t');
    });
    await act(async () => {
      pressLatestKey('space', ' ');
    });
    expect(lastFrame()).toMatch(/○\uFE0E\s+model-a/);
    pressKey('return', '\r');
    expect(submitModelIds).toHaveBeenCalledWith({
      modelIds: ['unlisted'],
    });
    unmount();
  });

  // 【補足】Gemini プロトコルのカスタムプロバイダーは discovery 非対応なので、手入力のままにする。
  it('keeps custom Gemini model entry manual', () => {
    const flow = createCustomModelIdsFlow();
    flow.state.provider = customProvider;
    flow.state.protocol = AuthType.USE_GEMINI;
    const { lastFrame, unmount } = renderWithProviders(
      <ProviderSetupSteps flow={flow} />,
    );
    expect(lastFrame()).toContain('Enter model IDs separated by commas.');
    expect(discoverProviderModelsMock).not.toHaveBeenCalled();
    unmount();
  });

  // 【補足】discovery 結果（スナップショット）を 1 回だけ反映し、
  // - 新しく見つかったモデル（MiniMax-M4）を勝手に選択済みにしない（promote しない）
  // - 以前選択していたがプロバイダーが返さなかったモデル（MiniMax-M2.7）を捨てず、自由入力欄に残す
  // - 一覧の並び順はプロバイダーの返却順、送信順は推奨順 → 自由入力
  // - 自由入力の編集はコンポーネント内部の状態で行い、flow.changeModelIds は呼ばない
  // ことを確認する。resolveDiscovery を外に取り出して、Promise の解決タイミングをテスト側で制御している。
  it('mounts one provider snapshot without promoting new models or dropping unserved selections', async () => {
    let resolveDiscovery!: (models: ModelSpec[]) => void;
    discoverProviderModelsMock.mockReturnValue(
      new Promise<ModelSpec[]>((resolve) => {
        resolveDiscovery = resolve;
      }),
    );
    const submitModelIds = vi.fn();
    const flow = createModelIdsFlow({
      modelIds: 'custom-model, MiniMax-M3, MiniMax-M2.7',
      submitModelIds,
      explicitModelIds: ['MiniMax-M2.7'],
    });
    enableDiscovery(flow);
    const { lastFrame, unmount } = renderWithProviders(
      <ProviderSetupSteps flow={flow} />,
    );

    await act(async () => {
      resolveDiscovery([
        {
          id: 'MiniMax-M3',
          contextWindowSize: 1000000,
          modalities: { image: true, video: true },
        },
        { id: 'MiniMax-M4' },
        { id: 'custom-model' },
      ]);
    });

    const frame = lastFrame() ?? '';
    expect(frame).toContain('Models · from the provider');
    expect(frame).not.toContain('Other models from the provider');
    expect(frame).toContain('custom-model');
    expect(frame).toContain('MiniMax-M3');
    expect(frame).toContain('MiniMax-M4');
    // The snapshot has no row for the previously selected MiniMax-M2.7, so it
    // stays visible and selectable through the free-form input instead.
    //
    // 日本語
    // スナップショットには以前選択していた MiniMax-M2.7 の行が無いので、代わりに自由入力欄で
    // 表示・選択できる状態のまま残る。
    expect(frame).not.toMatch(/[◉○]\uFE0E\s+MiniMax-M2\.7/);
    const inputLine = frame
      .split('\n')
      .find((line) => line.includes('custom-model'));
    expect(inputLine).toContain('custom-model, MiniMax-M2.7');
    expect(frame).toMatch(/◉\uFE0E\s+MiniMax-M3/);
    expect(frame).toMatch(/○\uFE0E\s+MiniMax-M4/);
    expect(frame).toMatch(/○\uFE0E\s+custom-model/);
    const modelRows = frame.split('\n');
    expect(
      modelRows.findIndex((line) => /◉\uFE0E\s+MiniMax-M3/.test(line)),
    ).toBeLessThan(
      modelRows.findIndex((line) => /○\uFE0E\s+MiniMax-M4/.test(line)),
    );
    expect(
      modelRows.findIndex((line) => /○\uFE0E\s+MiniMax-M4/.test(line)),
    ).toBeLessThan(
      modelRows.findIndex((line) => /○\uFE0E\s+custom-model/.test(line)),
    );
    expect(frame).toContain(
      'Checked models are applied on submit but not copied into the input.',
    );
    expect(frame).toContain(
      '↑↓/Tab to switch input, search, and models, Space to toggle models',
    );
    await act(async () => {
      pressLatestKey('x', 'x');
    });
    expect(lastFrame()).toContain('xcustom-model, MiniMax-M2.7');
    expect(flow.changeModelIds).not.toHaveBeenCalled();
    pressKey('return', '\r');
    expect(submitModelIds).toHaveBeenCalledWith({
      modelIds: ['MiniMax-M3', 'xcustom-model', 'MiniMax-M2.7'],
    });
    unmount();
  });

  // 【補足】推奨リストに無い、プロバイダーだけが返したモデルも同じ一覧（統合カタログ）に未選択で表示する。
  it('lists provider-only models in the unified provider catalog', async () => {
    discoverProviderModelsMock.mockResolvedValue([
      { id: 'served-unknown-a' },
      { id: 'served-unknown-b' },
    ]);
    const flow = createModelIdsFlow();
    enableDiscovery(flow);

    const { lastFrame, unmount } = renderWithProviders(
      <ProviderSetupSteps flow={flow} />,
    );
    await act(async () => {});

    const frame = lastFrame() ?? '';
    expect(frame).toContain('Models · from the provider');
    expect(frame).not.toContain('Other models from the provider');
    expect(frame).toMatch(/○\uFE0E\s+served-unknown-a/);
    expect(frame).toMatch(/○\uFE0E\s+served-unknown-b/);
    unmount();
  });

  // 【補足】表示はプロバイダーの順（M2.7 → M3）だが、送信される順序は推奨（curated）順（M3 → M2.7）になる。
  it('shows selected models in curated order while rendering provider order', async () => {
    discoverProviderModelsMock.mockResolvedValue([
      { id: 'MiniMax-M2.7', contextWindowSize: 204800 },
      {
        id: 'MiniMax-M3',
        contextWindowSize: 1000000,
        modalities: { image: true, video: true },
      },
    ]);
    const submitModelIds = vi.fn();
    const flow = createModelIdsFlow({ submitModelIds });
    enableDiscovery(flow);

    const { lastFrame, unmount } = renderWithProviders(
      <ProviderSetupSteps flow={flow} />,
    );
    await act(async () => {});

    const frame = lastFrame() ?? '';
    expect(frame).toContain('Models · from the provider · 2 checked');
    expect(frame).toMatch(/◉\uFE0E\s+MiniMax-M2\.7/);
    expect(frame).toMatch(/◉\uFE0E\s+MiniMax-M3/);
    expect(frame.indexOf('MiniMax-M2.7')).toBeLessThan(
      frame.indexOf('MiniMax-M3'),
    );

    pressKey('return', '\r');
    expect(submitModelIds).toHaveBeenCalledWith({
      modelIds: ['MiniMax-M3', 'MiniMax-M2.7'],
    });
    unmount();
  });

  // 【補足】プロバイダーだけのモデルを追加選択しても、推奨モデルの順序が先に来て、追加分は末尾に並ぶ。
  it('keeps curated selection order after toggling a provider-only model', async () => {
    discoverProviderModelsMock.mockResolvedValue([
      { id: 'provider-only-new' },
      { id: 'MiniMax-M2.7' },
      { id: 'MiniMax-M3' },
    ]);
    const submitModelIds = vi.fn();
    const flow = createModelIdsFlow({ submitModelIds });
    enableDiscovery(flow);

    const { lastFrame, unmount } = renderWithProviders(
      <ProviderSetupSteps flow={flow} />,
    );
    await act(async () => {});

    const frame = lastFrame() ?? '';
    expect(frame).toMatch(/○\uFE0E\s+provider-only-new/);
    expect(frame).toMatch(/◉\uFE0E\s+MiniMax-M2\.7/);
    expect(frame.indexOf('provider-only-new')).toBeLessThan(
      frame.indexOf('MiniMax-M2.7'),
    );

    await act(async () => {
      pressLatestKey('down');
    });
    await act(async () => {
      pressLatestKey('down');
    });
    await act(async () => {
      pressLatestKey('space', ' ');
    });

    pressKey('return', '\r');
    expect(submitModelIds).toHaveBeenCalledWith({
      modelIds: ['MiniMax-M3', 'MiniMax-M2.7', 'provider-only-new'],
    });
    unmount();
  });

  // 【補足】一覧の表示窓（スクロール範囲）より下にある選択済みモデルも、見出しの「2 checked」で件数を知らせる。
  it('reports selected models that begin below the provider window', async () => {
    discoverProviderModelsMock.mockResolvedValue([
      ...Array.from({ length: 8 }, (_, index) => ({
        id: `new-model-${index}`,
      })),
      { id: 'MiniMax-M3' },
      { id: 'MiniMax-M2.7' },
    ]);
    const flow = createModelIdsFlow();
    enableDiscovery(flow);

    const { lastFrame, unmount } = renderWithProviders(
      <ProviderSetupSteps flow={flow} />,
    );
    await act(async () => {});

    const frame = lastFrame() ?? '';
    expect(frame).toContain('Models · from the provider · 2 checked');
    expect(frame).not.toContain('MiniMax-M3');
    expect(frame).not.toContain('MiniMax-M2.7');
    unmount();
  });

  // 【補足】discovery 結果を検索して一致が無いときの空表示（推奨リスト版とは別の文言）を確認する。
  it('shows the provider empty state when no discovered model matches', async () => {
    discoverProviderModelsMock.mockResolvedValue([{ id: 'served-model' }]);
    const flow = createModelIdsFlow();
    enableDiscovery(flow);
    const { lastFrame, unmount } = renderWithProviders(
      <ProviderSetupSteps flow={flow} />,
    );
    await act(async () => {});

    await act(async () => {
      pressLatestKey('down');
    });
    await act(async () => {
      pressLatestKey('z', 'z');
    });

    expect(lastFrame()).toContain('No models match.');
    unmount();
  });

  // 【補足】推奨されていないプロバイダーのモデルも、推奨モデルと同じように Space で選択・送信できること。
  it('toggles and submits an unendorsed provider model like a recommended one', async () => {
    let resolveDiscovery!: (models: ModelSpec[]) => void;
    discoverProviderModelsMock.mockReturnValue(
      new Promise<ModelSpec[]>((resolve) => {
        resolveDiscovery = resolve;
      }),
    );
    const submitModelIds = vi.fn();
    const flow = createModelIdsFlow({
      modelIds: 'custom-model, MiniMax-M3',
      submitModelIds,
    });
    enableDiscovery(flow);
    const { lastFrame, unmount } = renderWithProviders(
      <ProviderSetupSteps flow={flow} />,
    );

    await act(async () => {
      resolveDiscovery([
        { id: 'MiniMax-M3', contextWindowSize: 1000000 },
        { id: 'MiniMax-M4' },
      ]);
    });

    await act(async () => {
      pressLatestKey('down');
    });
    await act(async () => {
      pressLatestKey('down');
    });
    await act(async () => {
      pressLatestKey('down');
    });
    await act(async () => {
      pressLatestKey('space', ' ');
    });

    expect(lastFrame()).toMatch(/◉\uFE0E\s+MiniMax-M4/);
    expect(lastFrame()).toContain('Models · from the provider · 2 checked');

    pressKey('return', '\r');
    expect(submitModelIds).toHaveBeenCalledWith({
      modelIds: ['MiniMax-M3', 'MiniMax-M4', 'custom-model'],
    });
    unmount();
  });

  // 【補足】discovery が null（一覧を取得できない）を返したら、その旨を説明し、手入力での送信は可能なままにする。
  it('explains unavailable custom discovery and keeps manual submission usable', async () => {
    discoverProviderModelsMock.mockResolvedValue(null);
    const submitModelIds = vi.fn();
    const flow = createCustomModelIdsFlow({
      modelIds: 'manual-model',
      submitModelIds,
    });
    flow.state.provider = customProvider;
    const { lastFrame, unmount } = renderWithProviders(
      <ProviderSetupSteps flow={flow} />,
    );
    await act(async () => {});
    expect(lastFrame()).toContain(
      'Could not list models. Enter model IDs manually.',
    );
    pressKey('return', '\r');
    expect(submitModelIds).toHaveBeenCalled();
    unmount();
  });

  // 【補足】プリセットで一覧を取得できなかった場合は、組み込みの推奨モデルを表示し、それを送信できる。
  it('falls back to built-ins after an unavailable catalog', async () => {
    discoverProviderModelsMock.mockResolvedValue(null);
    const submitModelIds = vi.fn();
    const flow = createModelIdsFlow({ submitModelIds });
    enableDiscovery(flow);

    const { lastFrame, unmount } = renderWithProviders(
      <ProviderSetupSteps flow={flow} />,
    );
    await act(async () => {});

    const frame = lastFrame() ?? '';
    expect(frame).toContain(
      'Recommended models · provider list unavailable, showing built-ins',
    );
    expect(frame).not.toContain('Other models from the provider');
    expect(frame).toContain('MiniMax-M2.7');
    pressKey('return', '\r');
    expect(submitModelIds).toHaveBeenCalledWith({
      modelIds: ['MiniMax-M3', 'MiniMax-M2.7'],
    });
    unmount();
  });

  // 【補足】画面（ステップ）がアンマウントされたら、進行中の discovery の AbortSignal が中断されることを確認する。
  // これが無いと、画面を離れた後もネットワーク要求が走り続け、結果が古い画面の状態更新に使われてしまう。
  it('cancels a pending discovery when the step unmounts', () => {
    discoverProviderModelsMock.mockReturnValue(new Promise(() => {}));
    const flow = createModelIdsFlow();
    enableDiscovery(flow);
    const { unmount } = renderWithProviders(<ProviderSetupSteps flow={flow} />);
    const signal = discoverProviderModelsMock.mock.calls[0]?.[0]
      .signal as AbortSignal;

    unmount();

    expect(signal.aborted).toBe(true);
  });

  // 【補足】既定で選択済みの組み込みモデル（MiniMax-M2.7）がアカウントのカタログに無い場合、それを
  // カスタムモデルとして送信しない（使えないモデルを登録しない）ことを確認する。
  it('does not submit undiscovered defaults as custom models', async () => {
    let resolveDiscovery!: (models: ModelSpec[]) => void;
    discoverProviderModelsMock.mockReturnValue(
      new Promise<ModelSpec[]>((resolve) => {
        resolveDiscovery = resolve;
      }),
    );
    const submitModelIds = vi.fn();
    // The account's catalog omits a preselected built-in model.
    // アカウントのカタログには、事前選択された組み込みモデルが含まれていない。
    const flow = createModelIdsFlow({ submitModelIds });
    enableDiscovery(flow);

    const { lastFrame, unmount } = renderWithProviders(
      <ProviderSetupSteps flow={flow} />,
    );

    await act(async () => {
      resolveDiscovery([{ id: 'MiniMax-M3', contextWindowSize: 1000000 }]);
    });

    expect(lastFrame()).toContain('Enter model IDs directly');

    pressKey('return', '\r');

    expect(submitModelIds).toHaveBeenCalledWith({
      modelIds: ['MiniMax-M3'],
    });
    unmount();
  });

  // 【補足】本物の useProviderSetupFlow を Harness で組み合わせた結合テスト。flow.start の第 4 引数で
  // 保存済みモデル（MiniMax-M2.7, saved-model）を渡し、discovery に含まれなくても自由入力欄に残ること、
  // 手で追加した MiniMax-M2.5 と合わせて送信されることを確認する。
  it('preserves saved and manually entered models absent from discovery', async () => {
    discoverProviderModelsMock.mockResolvedValue([{ id: 'MiniMax-M3' }]);
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const provider = createModelIdsFlow().state.provider!;
    let flow: ProviderSetupFlow | undefined;
    const Harness = () => {
      flow = useProviderSetupFlow(onSubmit);
      return <ProviderSetupSteps flow={flow} />;
    };
    const { lastFrame, unmount } = renderWithProviders(<Harness />);
    try {
      await act(async () => {
        flow?.start(
          { ...provider, supportsModelDiscovery: true },
          undefined,
          undefined,
          ['MiniMax-M2.7', 'saved-model'],
        );
      });
      await act(async () => {
        flow?.submitApiKey('sk-test');
      });
      await act(async () => {});
      expect(lastFrame()).toContain('MiniMax-M2.7, saved-model');
      expect(lastFrame()).not.toContain('MiniMax-M2.5');

      await act(async () => {
        pressLatestKey('x', 'MiniMax-M2.5, ');
      });
      await act(async () => {
        pressLatestKey('return', '\r');
      });
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({ id: provider.id }),
        expect.objectContaining({
          modelIds: [
            'MiniMax-M3',
            'MiniMax-M2.5',
            'MiniMax-M2.7',
            'saved-model',
          ],
        }),
      );
    } finally {
      unmount();
    }
  });

  // 【補足】Qwen Cloud の 2 つのプリセットで、API キー形式の検証エラー（キーの接頭辞が違う等）が
  // 中国語 UI で翻訳されて表示され、submitApiKey が false を返して apiKey ステップに留まることを確認する。
  // 終了時に言語を英語へ戻し、他のテストに影響させない。
  it.each([
    {
      provider: qwencloudStandardProvider,
      key: 'sk-sp-dummy',
      errorText: '无效的 API Key。按量付费 Key',
    },
    {
      provider: qwencloudTokenPlanProvider,
      key: 'sk-dummy',
      errorText: '无效的 API Key。Token Plan API Key',
    },
  ])(
    'translates $provider.id key validation errors into Chinese',
    async ({ provider, key, errorText }) => {
      let flow: ProviderSetupFlow | undefined;
      const ApiKeyFlowHarness = () => {
        flow = useProviderSetupFlow(async () => {});
        return <ProviderSetupSteps flow={flow} />;
      };
      const { lastFrame, unmount } = renderWithProviders(<ApiKeyFlowHarness />);

      try {
        await setLanguageAsync('zh');
        await act(async () => {
          flow?.start(provider);
        });
        await act(async () => {
          flow?.selectBaseUrl(flow.state.baseUrl);
        });
        await act(async () => {
          expect(flow?.submitApiKey(key)).toBe(false);
        });

        expect(flow?.state.step).toBe('apiKey');
        expect(lastFrame()).toContain(errorText);
      } finally {
        unmount();
        await setLanguageAsync('en');
      }
    },
  );

  // 【補足】discovery 対応プロバイダーで何も選ばず送信すると「Model IDs cannot be empty.」が出るが、
  // その後に 1 文字でも編集したらエラー表示が消えることを確認する（古いエラーが残り続けない）。
  it('clears the model-ids error on edit after an empty discovery submit', async () => {
    discoverProviderModelsMock.mockResolvedValue([{ id: 'served-model' }]);

    let flow: ProviderSetupFlow | undefined;
    const RealFlowHarness = () => {
      const realFlow = useProviderSetupFlow(async () => {});
      flow = realFlow;
      return <ProviderSetupSteps flow={realFlow} />;
    };

    const { lastFrame, unmount } = renderWithProviders(<RealFlowHarness />);

    await act(async () => {
      flow?.start({
        id: 'discovery-provider',
        label: 'Discovery Provider',
        description: 'Provider with model discovery',
        protocol: AuthType.USE_OPENAI,
        baseUrl: 'https://example.com/v1',
        envKey: 'DISCOVERY_API_KEY',
        modelsEditable: true,
        supportsModelDiscovery: true,
        modelNamePrefix: 'Discovery',
      });
    });
    await act(async () => {
      flow?.submitApiKey('sk-discovery');
    });
    await act(async () => {});

    expect(lastFrame()).toContain('Enter model IDs directly');

    await act(async () => {
      pressLatestKey('return', '\r');
    });
    expect(lastFrame()).toContain('Model IDs cannot be empty.');

    await act(async () => {
      pressLatestKey('x', 'x');
    });
    expect(lastFrame()).not.toContain('Model IDs cannot be empty.');

    unmount();
  });
});
