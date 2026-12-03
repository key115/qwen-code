/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Component wiring tests for the OpenTUI /auth dialog (#57). The native
 * renderer (Bun/FFI) is exercised by the separate PTY gate; here the OpenTUI
 * hooks/jsx runtime are replaced with fakes (same harness as
 * input-prompt.test.tsx) so the tests verify what the dialog guarantees:
 *
 *  - the main menu renders the four top-level entries (ink AuthDialog
 *    parity) and Esc is blocked while unauthenticated;
 *  - main → sub-menu navigation and back follow the ink view stack;
 *  - the custom-provider wizard walks the full seven-step flow
 *    (protocol → api → baseUrl → apiKey → models → advancedConfig → review) and
 *    the final Enter drives the same install-plan write path as ink's
 *    useAuth.handleProviderSubmit (buildInstallPlan → applyProviderInstall
 *    Plan → feedback + close);
 *  - a rejected install plan surfaces the error and keeps the dialog open.
 *
 * 日本語
 * OpenTUI 版 /auth ダイアログのコンポーネント配線テスト（#57）。ネイティブレンダラー（Bun/FFI）は
 * 別の PTY ゲートで検証する。ここでは OpenTUI のフック群と JSX ランタイムを偽物に置き換え
 * （input-prompt.test.tsx と同じハーネス）、ダイアログが保証する次の点を検証する:
 *
 *  - メインメニューにトップレベルの 4 項目が表示され（ink 版 AuthDialog と同等）、未認証の間は Esc が無効
 *  - メイン → サブメニューへの移動と戻りが、ink 版のビュースタックと同じ順序になる
 *  - カスタムプロバイダーのウィザードが 7 ステップ全体
 *    （protocol → api → baseUrl → apiKey → models → advancedConfig → review）を進み、
 *    最後の Enter が ink 版 useAuth.handleProviderSubmit と同じインストール計画の書き込み経路
 *    （buildInstallPlan → applyProviderInstallPlan → フィードバック表示 + 閉じる）を通る
 *  - インストール計画が失敗した場合はエラーを表示し、ダイアログを開いたままにする
 */

// 【補足】このファイルの役割: dialogs-auth.tsx の OpenTuiAuthDialog（/auth コマンドや初回起動時に出る認証設定画面）のテスト。
// 認証方式の選択（Qwen OAuth / サブスクリプション、API キー、サードパーティプロバイダーのプリセット、
// カスタムプロバイダー）から、ウィザードでの URL・API キー・モデル ID 入力、設定ファイルへの書き込み
// （applyProviderInstallPlan）、認証の再読み込み（config.refreshAuth）までを、キー操作で端から端まで確認する。
// コア側の副作用（設定書き込み、モデル一覧の取得、ログ出力）は vi.fn() に置き換え、呼ばれ方だけを検証する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import { C } from './theme.js';

// 【補足】vi.hoisted() で、巻き上げられる vi.mock() からも参照できる共有状態と偽オブジェクトを作る。
// inputHandlers: renderer.addInputHandler で登録される生入力ハンドラ（Esc の判定に使われる）。
// keyboardHandlers / pasteHandlers: useKeyboard / usePaste の登録先。width: 偽の端末幅。
const mocks = vi.hoisted(() => {
  const state = {
    inputHandlers: [] as Array<(sequence: string) => boolean>,
    keyboardHandlers: [] as Array<(key: unknown) => void>,
    pasteHandlers: [] as Array<(event: unknown) => void>,
    width: 100,
  };
  const renderer = {
    addInputHandler(handler: (sequence: string) => boolean) {
      state.inputHandlers.push(handler);
    },
    removeInputHandler(handler: (sequence: string) => boolean) {
      const index = state.inputHandlers.indexOf(handler);
      if (index >= 0) state.inputHandlers.splice(index, 1);
    },
  };
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'box' || type === 'text' || type === 'span') {
        // Preserve colors for software-cursor and inline-tag assertions.
        // ソフトウェアカーソルとインラインタグの検証のため、色（bg/fg）を data 属性として残す。
        const bg = (config as { bg?: string }).bg;
        const fg = (config as { fg?: string }).fg;
        // `flexShrink` comes through too so the frame's shrink behaviour is
        // assertable without booting the native renderer.
        // 日本語
        // `flexShrink` も引き継ぎ、ネイティブレンダラーを起動せずに枠の縮み方を検証できるようにする。
        // 【補足】id は data-screen-reader-id に写し、パスワード入力欄（screen-reader-protected-input）には
        // data-screen-reader-protected を付けて、API キーが保護入力欄で入力されていることを確認できるようにする。
        const flexShrink = (config as { flexShrink?: number }).flexShrink;
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          {
            ...(key === undefined ? null : { key }),
            ...((config as { id?: string }).id
              ? { 'data-screen-reader-id': (config as { id?: string }).id }
              : null),
            ...(bg === undefined ? null : { 'data-bg': bg }),
            ...(fg === undefined ? null : { 'data-fg': fg }),
            ...((config as { id?: string }).id ===
            'screen-reader-protected-input'
              ? { 'data-screen-reader-protected': true }
              : null),
            ...(flexShrink === undefined
              ? null
              : { 'data-flex-shrink': flexShrink }),
          },
          children,
        );
      }
      const element = React.createElement(
        type as React.ElementType,
        config as Record<string, unknown>,
        children,
      );
      // 【補足】FieldText コンポーネント（入力欄のテキスト部分）は data-field-text 付きの span で包み、
      // テストから入力欄の表示内容を特定できるようにする。
      if (typeof type === 'function' && type.name === 'FieldText') {
        return React.createElement(
          'span',
          { key, 'data-field-text': '' },
          element,
        );
      }
      return element;
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }
  return { state, renderer, buildJsxRuntime };
});

// 【補足】サブスクリプション（Qwen のプラン契約）状態を返す useSubscription フックの偽物。
// テストごとに status や connecting 等を書き換えて、各状態の表示を確認する。
const subscription = vi.hoisted(() => ({
  state: {
    status: 'waiting',
  } as import('../auth/use-subscription.js').SubscriptionState,
  email: 'real@example.com',
  deviceAuth: {
    verification_uri_complete:
      'https://chat.qwen.ai/authorize?user_code=REAL-CODE&client=cli&entry=qwen_code&paywallScene=cli',
  },
  checking: false,
  connecting: false,
  connectionError: undefined as string | undefined,
  modelSelectionRequired: false,
  connect: vi.fn(),
  canCheckAgain: false,
  openPlans: vi.fn(),
  checkAgain: vi.fn(),
  switchAccount: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock('../auth/use-subscription.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/use-subscription.js')>()),
  useSubscription: () => subscription,
}));

// 【補足】コアパッケージの副作用のある関数の偽物。applyProviderInstallPlan は設定ファイルへの書き込み、
// discoverProviderModels はプロバイダーの API からモデル一覧を取得、logAuth は認証テレメトリの記録。
const core = vi.hoisted(() => ({
  applyProviderInstallPlan: vi.fn(),
  discoverProviderModels: vi.fn(),
  logAuth: vi.fn(),
}));

// 【補足】このハーネスの useKeyboard は単純に push するだけ（再描画のたびに追加される）。
// そのため press() は「最後に登録されたハンドラ」= 最新の描画のクロージャを呼ぶ。
vi.mock('@opentui/react', () => ({
  useKeyboard: (handler: (key: unknown) => void) => {
    mocks.state.keyboardHandlers.push(handler);
  },
  usePaste: (handler: (event: unknown) => void) => {
    mocks.state.pasteHandlers.push(handler);
  },
  useRenderer: () => mocks.renderer,
  useTerminalDimensions: () => ({ width: mocks.state.width, height: 40 }),
}));

vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
vi.mock('./theme.js', () => ({
  C: new Proxy({}, { get: () => '#ffffff' }),
}));
// 【補足】設定アダプタは空のものを返し、実際の settings ファイルを読まないようにする。
vi.mock('../../config/loadedSettingsAdapter.js', () => ({
  createLoadedSettingsAdapter: () => ({}),
  getRawModelProviders: () => ({}),
}));
// 【補足】コアパッケージは本物を読み込みつつ（importOriginal）、副作用のある 3 関数だけを上の偽物で上書きする。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    applyProviderInstallPlan: core.applyProviderInstallPlan,
    discoverProviderModels: core.discoverProviderModels,
    logAuth: core.logAuth,
  };
});

import { AuthType } from '@qwen-code/qwen-code-core';
import * as coreRuntime from '@qwen-code/qwen-code-core';
import { ICON, SPINNER_FRAMES, SPINNER_INTERVAL_MS } from '../constants.js';
import { OpenTuiAuthDialog } from './dialogs-auth.js';
import { setLanguageAsync } from '../../i18n/index.js';
import * as providerSetupFlow from '../auth/useProviderSetupFlow.js';

// 【補足】OpenTUI の KeyEvent に似たオブジェクトを作るヘルパー。
function baseKeyEvent(overrides: Record<string, unknown> = {}) {
  return {
    name: 'a',
    sequence: 'a',
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    super: false,
    hyper: false,
    eventType: 'press',
    preventDefault: () => {},
    stopPropagation: () => {},
    ...overrides,
  };
}

// 【補足】最後に登録されたキーボードハンドラ（最新の描画が登録したもの）を返す。
function lastKeyboardHandler(): (key: unknown) => void {
  const handler = mocks.state.keyboardHandlers.at(-1);
  if (!handler) throw new Error('no keyboard handler registered');
  return handler;
}

// 【補足】キーを 1 つ押す。最新のハンドラに対し act() 内で配信する。
async function press(
  name: string,
  overrides: Record<string, unknown> = {},
): Promise<void> {
  const handler = lastKeyboardHandler();
  await act(async () => {
    handler(baseKeyEvent({ name, sequence: name, ...overrides }));
  });
}

/**
 * The cell the software cursor is drawn on, or null with no focused field. The
 * jsdom harness keeps the earlier renders of one row mounted beside the live one
 * (the native renderer does not), so the newest cell is the last.
 *
 * 日本語
 * ソフトウェアカーソルが描かれているセル。フォーカスされた入力欄がなければ null。
 * jsdom ハーネスでは同じ行の以前の描画結果が現在のものと並んでマウントされたまま残る
 * （ネイティブレンダラーではそうならない）ので、最新のセルは最後のもの。
 */
function cursorCell(): HTMLElement | null {
  const cells = document.querySelectorAll<HTMLElement>('[data-bg]');
  return cells[cells.length - 1] ?? null;
}

async function typeText(text: string): Promise<void> {
  // One act per character: the flow state lives in React state, so each
  // keystroke must flush a render before the next handler closure is fresh.
  // 日本語
  // 1 文字ごとに 1 回の act: フローの状態は React の state にあるので、次のハンドラのクロージャが
  // 最新になるよう、キー入力ごとに描画を確定させる必要がある。
  for (const char of text) {
    await act(async () => {
      const handler = lastKeyboardHandler();
      handler(baseKeyEvent({ name: char, sequence: char }));
    });
  }
}

/** Every character in one act, as a burst out of a single pty read arrives. （全文字を 1 回の act で送る。pty の 1 回の読み込みでまとめて届くバーストを再現する。） */
async function typeBatched(text: string): Promise<void> {
  const handler = lastKeyboardHandler();
  await act(async () => {
    for (const char of text) {
      handler(baseKeyEvent({ name: char, sequence: char }));
    }
  });
}

// 【補足】Esc は useKeyboard ではなく生入力ハンドラ（addInputHandler）で処理されるため、別ヘルパーで送る。
// 後から登録されたものから順に呼び、どれかが true（消費した）を返したらそこで止まる。戻り値は消費されたかどうか。
async function pressEsc(): Promise<boolean> {
  const handlers = [...mocks.state.inputHandlers].reverse();
  if (!handlers.length) throw new Error('no raw input handler registered');
  let consumed = false;
  await act(async () => {
    consumed = handlers.some((handler) => handler('\x1b'));
  });
  return consumed;
}

// 【補足】ブラケットペーストのイベントの偽物。preventDefault/stopPropagation が呼ばれたかを検証できるよう vi.fn() にする。
interface FakePasteEvent {
  type: 'paste';
  bytes: Uint8Array;
  preventDefault: ReturnType<typeof vi.fn>;
  stopPropagation: ReturnType<typeof vi.fn>;
}

function makePasteEvent(text: string): FakePasteEvent {
  return {
    type: 'paste',
    bytes: new TextEncoder().encode(text),
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  };
}

/** Dispatch one bracketed paste to the most recently mounted input. （最後にマウントされた入力欄へ、ブラケットペーストを 1 回送る。） */
async function pasteText(text: string): Promise<FakePasteEvent> {
  const handler = mocks.state.pasteHandlers.at(-1);
  if (!handler) throw new Error('no paste handler registered');
  const event = makePasteEvent(text);
  await act(async () => {
    handler(event);
  });
  return event;
}

// 【補足】Config の偽物。認証ダイアログが使うメソッドだけを用意する。
// refreshAuth はインストール後に新しい認証方式で再初期化するメソッドで、呼ばれ方を検証する。
function createMockConfig(authType?: AuthType): Config {
  return {
    isBrowserLaunchSuppressed: () => false,
    getScreenReader: () => false,
    getAuthType: vi.fn(() => authType),
    getContentGeneratorConfig: vi.fn(() => ({})),
    getModelsConfig: vi.fn(() => ({
      syncAfterAuthRefresh: vi.fn(),
    })),
    reloadModelProvidersConfig: vi.fn(),
    syncModelSelection: vi.fn(),
    refreshAuth: vi.fn(),
  } as unknown as Config;
}

// 【補足】LoadedSettings（ユーザー/プロジェクト設定を統合したもの）の偽物。merged に既存の env や modelProviders を渡せる。
function createMockSettings(
  merged: Record<string, unknown> = {},
): LoadedSettings {
  return {
    merged: { env: {}, modelProviders: {}, ...merged },
    forScope: () => ({ settings: {}, path: '', originalSettings: {} }),
  } as unknown as LoadedSettings;
}

// 【補足】ダイアログを描画するヘルパー。rerenderAt で同じダイアログを別の領域の高さで描き直せる。
function renderDialog(overrides?: {
  authType?: AuthType;
  openedViaCommand?: boolean;
  initialError?: string;
  merged?: Record<string, unknown>;
  availableTerminalHeight?: number;
}) {
  const onClose = vi.fn();
  const notify = vi.fn();
  const config = createMockConfig(overrides?.authType);
  const settings = createMockSettings(overrides?.merged);
  const view = (availableTerminalHeight?: number) => (
    <OpenTuiAuthDialog
      config={config}
      settings={settings}
      onClose={onClose}
      notify={notify}
      initialError={overrides?.initialError}
      openedViaCommand={overrides?.openedViaCommand}
      availableTerminalHeight={availableTerminalHeight}
    />
  );
  const rendered = render(view(overrides?.availableTerminalHeight));
  return {
    onClose,
    notify,
    config,
    /** Re-render the same dialog against a new region height. （同じダイアログを新しい領域の高さで描画し直す。） */
    rerenderAt: (availableTerminalHeight: number) =>
      rendered.rerender(view(availableTerminalHeight)),
  };
}

// 【補足】メインメニューから「カスタムプロバイダー」を選び、protocol（OpenAI 互換 / Anthropic / Gemini）→
// API 種別（OpenAI のみ: Chat Completions か Responses か）→ baseUrl → apiKey と進めて、
// モデル ID 入力ステップの手前まで操作するヘルパー。
async function runCustomProviderToModels(
  protocol: AuthType = AuthType.USE_OPENAI,
  responses = false,
): Promise<{
  onClose: ReturnType<typeof vi.fn>;
  notify: ReturnType<typeof vi.fn>;
}> {
  const { onClose, notify } = renderDialog();
  await press('down');
  await press('down');
  await press('down');
  await press('down');
  await press('return'); // main: CUSTOM_PROVIDER → provider-setup (protocol) （メイン: CUSTOM_PROVIDER を選んでプロバイダー設定（protocol）へ）
  if (protocol !== AuthType.USE_OPENAI) await press('down');
  if (protocol === AuthType.USE_GEMINI) await press('down');
  await press('return');
  if (protocol === AuthType.USE_OPENAI) {
    if (responses) await press('down');
    await press('return');
  }
  await typeText('https://api.example.com/v1');
  await press('return'); // baseUrl → apiKey （baseUrl から apiKey へ）
  // 【補足】API キー入力欄は画面に値を表示しない保護入力欄であることを確認する。
  expect(
    document.querySelector('[data-screen-reader-protected]'),
  ).not.toBeNull();
  await typeText('sk-test');
  await press('return'); // apiKey → models （apiKey から models へ）
  return { onClose, notify };
}

/** Drive main → Custom Provider → through the full seven-step wizard. （メイン → カスタムプロバイダー → 7 ステップのウィザードを最後まで進める。） */
async function runCustomProviderFlow() {
  const result = await runCustomProviderToModels();
  await typeText('model-1, model-2');
  await press('return'); // models → advancedConfig （models から advancedConfig へ）
  await press('return'); // advancedConfig: skip → review （advancedConfig はスキップして review へ）
  return result;
}

/**
 * Drive main → Third-party → DeepSeek to its model-IDs step, and type into the
 * custom-ID field. Models is the terminal step of every preset flow, so the
 * Enter that leaves it fires the install rather than another step.
 *
 * 日本語
 * メイン → サードパーティ → DeepSeek と進めてモデル ID 入力ステップまで行き、カスタム ID 欄に文字を入力する。
 * モデル入力はどのプリセットのフローでも最後のステップなので、そこを抜ける Enter は次のステップではなくインストールを実行する。
 */
async function runPresetFlowToTerminalModels(): Promise<void> {
  renderDialog();
  await press('down');
  await press('down');
  await press('down'); // main: THIRD_PARTY_PROVIDERS （メイン: THIRD_PARTY_PROVIDERS）
  await press('return'); // → thirdparty-select, DeepSeek on top （サードパーティ選択へ。先頭は DeepSeek）
  await press('return'); // DeepSeek → apiKey （DeepSeek から apiKey へ）
  await typeText('sk-test');
  await press('return'); // apiKey → models (custom-ID input focused) （apiKey から models へ（カスタム ID 入力欄にフォーカス））
  await typeText('mod');
}

// 【補足】オンボーディング（初回認証設定）フロー全体のテスト群。各テスト前にハンドラ登録とコアの偽関数をリセットする。
describe('OpenTuiAuthDialog (#57 onboarding flow)', () => {
  beforeEach(() => {
    mocks.state.inputHandlers.length = 0;
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.pasteHandlers.length = 0;
    mocks.state.width = 100;
    core.applyProviderInstallPlan.mockReset().mockResolvedValue(undefined);
    core.discoverProviderModels.mockReset().mockResolvedValue(null);
    core.logAuth.mockReset();
  });

  // 【補足】カスタムプロバイダーでモデル入力ステップに入ると、プロバイダーからモデル一覧の自動取得（discover）が始まる。
  // protocol ごとに正しい種別でリクエストされること、そして古い（すでに画面を離れた）取得結果は破棄されることを確認する。
  // `let resolve!:` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
  // Promise を手動で解決できるようにして、取得完了のタイミングをテスト側で制御する。
  it.each([
    [AuthType.USE_OPENAI, false, 'openai'],
    [AuthType.USE_OPENAI, true, 'openai-responses'],
    [AuthType.USE_ANTHROPIC, false, 'anthropic'],
  ] as const)(
    'discovers custom %s (Responses: %s) and cancels stale results',
    async (protocol, responses, expected) => {
      let resolve!: (models: Array<{ id: string }>) => void;
      core.discoverProviderModels.mockReturnValueOnce(
        new Promise((done) => {
          resolve = done;
        }),
      );
      await runCustomProviderToModels(protocol, responses);
      expect(screen.getByText('Loading models from provider…')).toBeTruthy();
      expect(
        screen.queryByText('Enter model IDs separated by commas.'),
      ).toBeNull();
      expect(core.discoverProviderModels).toHaveBeenCalledWith(
        expect.objectContaining({
          protocol: expected,
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-test',
          maxRedirects: 0,
          signal: expect.any(AbortSignal),
        }),
      );
      // 【補足】取得中に Esc で前のステップへ戻ると AbortSignal で取得が中断され、後から結果が届いても
      // 画面（API キーのステップに戻っている）に反映されないこと、設定も書き込まれないことを確認する。
      const signal = core.discoverProviderModels.mock.calls[0][0]
        .signal as AbortSignal;
      await pressEsc();
      expect(signal.aborted).toBe(true);
      await act(async () => {
        resolve([{ id: 'late-model' }]);
      });
      expect(screen.getByText(/API Key$/)).toBeTruthy();
      expect(screen.queryByText(/late-model/)).toBeNull();
      expect(core.applyProviderInstallPlan).not.toHaveBeenCalled();
    },
  );

  // 【補足】取得したモデル一覧を検索・チェックでき、ステップを戻って再訪しても送信済みの選択が復元され、
  // 最終的に保存されるのは確定（Enter）したモデル ID だけであることを確認する。
  // vi.spyOn で本物の buildInstallPlan を監視し、渡された modelIds を検証する。
  // Tab は「手入力欄」と「取得したモデル一覧（検索欄）」の間でフォーカスを切り替える【推測】。
  it('searches discovered models, restores submitted selections and saves only confirmed IDs', async () => {
    core.discoverProviderModels.mockResolvedValue([
      { id: 'alpha' },
      { id: 'beta' },
    ]);
    const build = vi.spyOn(coreRuntime, 'buildInstallPlan');
    await runCustomProviderToModels();
    expect(
      screen.getByText('Models · from the provider · 0 checked'),
    ).toBeTruthy();
    await typeText('manual-id');
    await press('tab');
    await typeText('beta');
    expect(screen.queryByText(/^alpha(\s|$)/)).toBeNull();
    await press('down');
    await press('space');
    expect(
      screen.getByText('Models · from the provider · 1 checked'),
    ).toBeTruthy();
    expect(core.applyProviderInstallPlan).not.toHaveBeenCalled();
    await press('return');
    await pressEsc();
    expect(core.discoverProviderModels).toHaveBeenCalledTimes(2);
    expect(
      screen.getByText('Models · from the provider · 1 checked'),
    ).toBeTruthy();
    await press('tab');
    await press('tab');
    await press('down');
    await press('space');
    expect(
      screen.getByText('Models · from the provider · 0 checked'),
    ).toBeTruthy();
    await press('return');
    await press('return');
    expect(screen.getByText(/Review$/)).toBeTruthy();
    expect(core.applyProviderInstallPlan).not.toHaveBeenCalled();
    await press('return');
    await vi.waitFor(() =>
      expect(core.applyProviderInstallPlan).toHaveBeenCalledOnce(),
    );
    expect(build.mock.calls.at(-1)?.[1]?.modelIds).toEqual(['manual-id']);
  });

  // 【補足】確定していない一覧の編集は「戻る」で破棄されること、そして 2 回目の取得が失敗（null）した場合は
  // 手入力モードにフォールバックし、手入力した ID で保存できることを確認する。
  it('discards unconfirmed discovery edits on back and keeps manual entry after failure', async () => {
    core.discoverProviderModels
      .mockResolvedValueOnce([{ id: 'discard-me' }])
      .mockResolvedValueOnce(null);
    const build = vi.spyOn(coreRuntime, 'buildInstallPlan');
    await runCustomProviderToModels();
    await typeText('unsaved-id');
    await press('tab');
    await press('tab');
    await press('space');
    await pressEsc();
    await press('return');
    expect(screen.queryByText(/unsaved-id/)).toBeNull();
    expect(screen.queryByText(/discard-me/)).toBeNull();
    expect(
      screen.getByText('Could not list models. Enter model IDs manually.'),
    ).toBeTruthy();
    expect(
      screen.getByText('Enter model IDs separated by commas.'),
    ).toBeTruthy();
    await typeText('fallback-model');
    await press('return');
    await press('return');
    await press('return');
    await vi.waitFor(() =>
      expect(core.applyProviderInstallPlan).toHaveBeenCalledOnce(),
    );
    expect(build.mock.calls.at(-1)?.[1]?.modelIds).toEqual(['fallback-model']);
  });

  // 【補足】空のまま Enter したときの検証エラーは、何か入力すると消えること。ただし入力した下書きは確定しておらず、
  // 戻って再訪すると消えていること。
  it('clears model validation on edit without committing the discovery draft', async () => {
    core.discoverProviderModels.mockResolvedValue([{ id: 'alpha' }]);
    await runCustomProviderToModels();
    await press('return');
    expect(screen.getByText('Model IDs cannot be empty.')).toBeTruthy();
    await typeText('unsaved-id');
    expect(screen.queryByText('Model IDs cannot be empty.')).toBeNull();
    await pressEsc();
    await press('return');
    expect(screen.queryByText(/unsaved-id/)).toBeNull();
    expect(
      screen.getByText('Models · from the provider · 0 checked'),
    ).toBeTruthy();
    expect(core.applyProviderInstallPlan).not.toHaveBeenCalled();
  });

  // 【補足】Gemini 互換のカスタムプロバイダーではモデル一覧の自動取得を行わず、手入力のみになること。
  it('keeps custom Gemini manual without discovery', async () => {
    await runCustomProviderToModels(AuthType.USE_GEMINI);
    expect(core.discoverProviderModels).not.toHaveBeenCalled();
    expect(
      screen.getByText('Enter model IDs separated by commas.'),
    ).toBeTruthy();
  });

  // 【補足】組み込みプリセット（ここでは codingPlanProvider）では、取得に成功しても失敗しても、プリセットの既定モデルが保持されること。
  // 取得成功時は既知のモデルだけが初期チェックされ（1 checked）、失敗時は組み込み一覧を表示してそのまま全部を保存する。
  // プリセットは信頼済みの URL なので maxRedirects（リダイレクト制限）は付けない。
  // `preset.models![0]!` の `!` は「null/undefined ではない」と TypeScript に伝える非 null アサーション。
  it.each([true, false])(
    'preserves built-in preset defaults (discovered: %s)',
    async (discovered) => {
      const preset = coreRuntime.codingPlanProvider;
      const known = preset.models![0]!;
      core.discoverProviderModels.mockResolvedValue(
        discovered ? [known, { id: 'new-remote' }] : null,
      );
      const build = vi.spyOn(coreRuntime, 'buildInstallPlan');
      renderDialog();
      await press('down');
      await press('down');
      await press('return');
      await press('return');
      await press('return');
      await typeText('sk-sp-test');
      await press('return');
      expect(core.discoverProviderModels).toHaveBeenCalledWith(
        expect.objectContaining({
          protocol: 'openai',
          staticModels: preset.models,
        }),
      );
      expect(core.discoverProviderModels.mock.calls[0][0]).not.toHaveProperty(
        'maxRedirects',
      );
      expect(
        screen.getByText(
          discovered
            ? 'Models · from the provider · 1 checked'
            : /provider list unavailable, showing built-ins/,
        ),
      ).toBeTruthy();
      expect(core.applyProviderInstallPlan).not.toHaveBeenCalled();
      await press('return');
      await vi.waitFor(() =>
        expect(core.applyProviderInstallPlan).toHaveBeenCalledOnce(),
      );
      expect(build.mock.calls.at(-1)?.[1]?.modelIds).toEqual(
        discovered ? [known.id] : preset.models!.map((model) => model.id),
      );
    },
  );

  // 【補足】メインメニューの項目が表示されること。
  // 【注意: 実装との差異】ファイル冒頭のコメントは「4 項目」としているが、このテストは 5 項目
  // （サブスクリプション、QwenCloud、Alibaba ModelStudio、サードパーティ、カスタム）を確認している。
  it('renders the main menu with the five top-level options', () => {
    renderDialog();
    expect(screen.getByText('Connect a Provider')).toBeTruthy();
    expect(screen.getByText('Qwen Account with Subscription')).toBeTruthy();
    expect(screen.getByText('QwenCloud')).toBeTruthy();
    expect(screen.getByText('Alibaba ModelStudio')).toBeTruthy();
    expect(screen.getByText('Third-party Providers')).toBeTruthy();
    expect(screen.getByText('Custom Provider')).toBeTruthy();
  });

  // 【補足】現在の認証が DashScope 互換や DeepSeek の OpenAI 互換設定でも、初期カーソルはサブスクリプション項目にあり、
  // Enter でサインイン待ち画面が開くこと。
  it.each([
    'https://dashscope.aliyuncs.com/compatible-mode/v1',
    'https://api.deepseek.com',
  ])(
    'starts on the subscription entry with active provider %s',
    async (baseUrl) => {
      const config = createMockConfig(AuthType.USE_OPENAI);
      vi.mocked(config.getContentGeneratorConfig).mockReturnValue({
        authType: AuthType.USE_OPENAI,
        model: 'test-model',
        baseUrl,
      });
      render(
        <OpenTuiAuthDialog
          config={config}
          settings={createMockSettings()}
          onClose={vi.fn()}
        />,
      );
      await press('return');
      expect(screen.getByText('Waiting for sign-in…')).toBeTruthy();
    },
  );

  // 【補足】サインイン待ちのスピナーは、スクリーンリーダーが読み上げる live 領域（data-screen-reader-id で識別）に表示されること
  // （スクロールバック側に流れていかないこと）。
  it('keeps the sign-in waiting spinner on the live lane, not the scrollback', async () => {
    const config = createMockConfig(AuthType.USE_OPENAI);
    vi.mocked(config.getContentGeneratorConfig).mockReturnValue({
      authType: AuthType.USE_OPENAI,
      model: 'test-model',
      baseUrl: 'https://api.deepseek.com',
    });
    render(
      <OpenTuiAuthDialog
        config={config}
        settings={createMockSettings()}
        onClose={vi.fn()}
      />,
    );
    await press('return');
    expect(
      document.querySelector(
        '[data-screen-reader-id="screen-reader-live-auth-waiting"]',
      )?.textContent,
    ).toContain('Waiting for sign-in…');
  });

  // 【補足】未認証のときはメイン画面で Esc を押しても閉じず（認証しないと先へ進めないため）、案内メッセージを表示する。
  // Esc は消費済み（true）として扱われ、他のハンドラへは渡らない。
  it('blocks Esc on the main view while unauthenticated', async () => {
    const { onClose } = renderDialog();
    const consumed = await pressEsc();
    expect(consumed).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(
      screen.getByText(/You must connect a provider to proceed/),
    ).toBeTruthy();
  });

  // 【補足】すでに認証済みなら、Esc でダイアログを閉じられること。
  it('closes via Esc on the main view when authenticated', async () => {
    const { onClose } = renderDialog({ authType: AuthType.USE_OPENAI });
    await pressEsc();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】/auth コマンドから開いた場合（ログアウト後など）は未認証でも Esc で閉じられ、認証の再初期化も行わないこと。
  it('closes a command-opened dialog after logout without authenticating', async () => {
    const { onClose, config } = renderDialog({ openedViaCommand: true });
    await pressEsc();
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByText(/You must connect a provider/)).toBeNull();
    expect(config.getAuthType()).toBeUndefined();
    expect(config.refreshAuth).not.toHaveBeenCalled();
  });

  // 【補足】コマンドから開いた場合でも、サブメニューでの Esc はまずメインメニューへ戻り、もう一度 Esc で閉じること。
  it('returns to the main menu before dismissing a command-opened dialog', async () => {
    const { onClose } = renderDialog({ openedViaCommand: true });
    await press('down');
    await press('return');
    await pressEsc();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText('Connect a Provider')).toBeTruthy();
    await pressEsc();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('closes via Esc when the error was seeded from boot (R2-1)', async () => {
    // A startup login failure seeds the message before mount; the swallow is
    // for errors the dialog arms itself, so Esc must still close.
    // 日本語
    // 起動時のログイン失敗では、マウント前にメッセージが設定される。Esc を飲み込むのはダイアログ自身が出したエラーのためなので、
    // この場合 Esc で閉じられなければならない。
    const { onClose } = renderDialog({
      authType: AuthType.QWEN_OAUTH,
      initialError: 'Failed to login',
    });
    await pressEsc();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes via Esc when boot failed before any auth type existed (R2-1)', async () => {
    // With no auth type the unauthenticated arm would overwrite the boot
    // diagnostic with the must-connect message and wedge the dialog shut:
    // Esc must close instead.
    // 日本語
    // 認証方式が 1 つもないと、未認証時の処理が起動時の診断メッセージを「接続が必要」のメッセージで上書きし、
    // ダイアログを閉じられなくしてしまう: 代わりに Esc で閉じなければならない。
    const { onClose } = renderDialog({ initialError: 'Boot failed' });
    const consumed = await pressEsc();
    expect(consumed).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/You must connect a provider/)).toBeNull();
  });

  it('navigates main → sub-menu and back with Esc', async () => {
    const { onClose } = renderDialog();
    await press('down');
    await press('down');
    await press('return'); // main: Alibaba ModelStudio → alibaba-select （メイン: Alibaba ModelStudio からアクセス方式の選択へ）
    expect(
      screen.getByText('Alibaba ModelStudio · Access Method'),
    ).toBeTruthy();
    await pressEsc(); // back to main （メインへ戻る）
    expect(screen.getByText('Connect a Provider')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  // 【補足】1 回の読み込みで ↓×4 と Enter が届いても、最終的なカーソル位置の項目が開くこと（#122）。
  it('opens the main-menu entry the arrows of one read reached (#122)', async () => {
    renderDialog();
    const handler = lastKeyboardHandler();
    await act(async () => {
      handler(baseKeyEvent({ name: 'down', sequence: '\x1b[B' }));
      handler(baseKeyEvent({ name: 'down', sequence: '\x1b[B' }));
      handler(baseKeyEvent({ name: 'down', sequence: '\x1b[B' }));
      handler(baseKeyEvent({ name: 'down', sequence: '\x1b[B' }));
      handler(baseKeyEvent({ name: 'return', sequence: '\r' }));
    });
    // Four downs land on Custom Provider. The cursor the handler was registered
    // with still pointed at the subscription entry.
    // 日本語
    // ↓ を 4 回押すとカスタムプロバイダーに着く。ハンドラが登録された時点のカーソルは、まだサブスクリプション項目を指していた。
    expect(screen.getByText('OpenAI-compatible')).toBeTruthy();
    expect(screen.queryByText(/Access Method/)).toBeNull();
  });

  it('wraps the main-menu cursor from the first row to the last (#160)', async () => {
    renderDialog();
    // ink builds this list on DescriptiveRadioButtonSelect, whose useSelectionList
    // steps modulo the row count; a clamp would stay on QwenCloud and
    // Enter would open the access-method sub-menu instead.
    // 日本語
    // ink 版はこの一覧を DescriptiveRadioButtonSelect で作っており、その useSelectionList は行数を法として（剰余で）移動する。
    // 端で止める（clamp）実装だと QwenCloud に留まり、Enter でアクセス方式のサブメニューが開いてしまう。
    await press('up');
    await press('return');
    expect(screen.getByText('OpenAI-compatible')).toBeTruthy();
    expect(screen.queryByText(/Access Method/)).toBeNull();
  });

  // 【補足】末尾で ↓ を押すと先頭（サブスクリプション）に戻ること。
  it('wraps the main-menu cursor from the last row to the first (#160)', async () => {
    renderDialog();
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('return');
    expect(screen.getByText('Waiting for sign-in…')).toBeTruthy();
  });

  // 【補足】保存されたのが画像生成などのサービス用モデルだけで、会話用モデルがない場合は、成功扱いで閉じずに
  // 「会話モデルを設定してください」と表示して認証ダイアログを開いたままにすること。
  it('keeps authentication open when only service models were saved', async () => {
    const servicePlan = coreRuntime.buildInstallPlan(
      coreRuntime.minimaxProvider,
      {
        baseUrl: coreRuntime.resolveBaseUrl(coreRuntime.minimaxProvider),
        apiKey: 'test-image',
        modelIds: ['image-01'],
      },
    );
    const build = vi
      .spyOn(coreRuntime, 'buildInstallPlan')
      .mockReturnValue(servicePlan);
    // 【補足】try/finally でスパイの差し替え（mockReturnValue）を確実に元に戻し、他のテストに影響させない。
    try {
      const { onClose, notify } = await runCustomProviderFlow();
      await press('return');
      await vi.waitFor(() =>
        expect(
          screen.getByText(
            'Service models saved. Configure a conversation model to start chatting.',
          ),
        ).toBeTruthy(),
      );
      expect(onClose).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
      expect(core.logAuth).not.toHaveBeenCalled();
    } finally {
      build.mockRestore();
    }
  });

  // 【補足】カスタムプロバイダーのウィザードを最後まで進めて保存すると、設定書き込み・成功ログ・通知・ダイアログ終了が起きること。
  it('walks the custom-provider wizard and submits the install plan', async () => {
    const { onClose, notify } = await runCustomProviderFlow();
    // review: step title reflects the last step before saving
    // review: 保存前の最後のステップであることがステップのタイトルに表示される。
    expect(screen.getByText(/Step 7\/7 · Review/)).toBeTruthy();
    await press('return'); // save （保存する）

    await vi.waitFor(() => {
      expect(core.applyProviderInstallPlan).toHaveBeenCalledTimes(1);
    });
    expect(core.logAuth).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'success' }),
    );
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining('Successfully configured'),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】OpenAI 互換を選ぶと API 種別（Chat Completions / Responses）を選ぶステップが出て、Responses を選ぶと
  // authType が USE_OPENAI_RESPONSES で保存されること。
  it('offers and saves Responses within the OpenAI custom-provider choice', async () => {
    const { onClose } = renderDialog();
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('return');
    expect(screen.getByText('OpenAI-compatible')).toBeTruthy();
    expect(screen.queryByText('OpenAI Responses')).toBeNull();
    expect(screen.getByText('Anthropic-compatible')).toBeTruthy();
    expect(screen.getByText('Gemini-compatible')).toBeTruthy();
    await press('return');
    expect(screen.getByText('Chat Completions')).toBeTruthy();
    expect(screen.getByText('Responses')).toBeTruthy();
    await press('down');
    await press('return');
    await typeText('https://api.example.com/v1');
    await press('return');
    await typeText('sk-test');
    await press('return');
    await typeText('responses-model');
    await press('return');
    await press('return');
    expect(screen.getByText(/Step 7\/7 · Review/)).toBeTruthy();
    await press('return');
    await vi.waitFor(() => {
      expect(core.applyProviderInstallPlan).toHaveBeenCalledTimes(1);
    });
    expect(core.applyProviderInstallPlan).toHaveBeenCalledWith(
      expect.objectContaining({ authType: AuthType.USE_OPENAI_RESPONSES }),
      expect.anything(),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('reopens a saved Responses install with the API step on Responses', async () => {
    // Custom Provider prefills the saved ids, so the API step must open on
    // the saved wire or Save restamps them onto Chat Completions (ink parity).
    // 日本語
    // カスタムプロバイダーは保存済みの ID を事前入力するので、API ステップは保存済みの通信方式（wire）で開く必要がある。
    // そうしないと保存時にそれらが Chat Completions として書き換えられてしまう（ink 版と同等）。
    const { onClose } = renderDialog({
      merged: {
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
      },
    });
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('return'); // main: CUSTOM_PROVIDER → protocol （メイン: CUSTOM_PROVIDER から protocol へ）
    await press('return'); // protocol: OpenAI-compatible → API （protocol: OpenAI 互換から API 選択へ）
    // The parity RadioList gives the marker its own cell, so read it off the row.
    // 互換実装の RadioList はマーカーに専用のセルを使うので、行からそれを読み取る。
    const markerOf = (label: string) =>
      screen.getByText(label).parentElement?.parentElement?.firstChild
        ?.textContent;
    expect(markerOf('Responses')).toBe('›');
    expect(markerOf('Chat Completions')).toBe(' ');
    await press('return'); // API: keep the saved Responses route → baseUrl （API: 保存済みの Responses のまま baseUrl へ）
    await typeText('https://gw.example/v1');
    await press('return'); // baseUrl → apiKey （baseUrl から apiKey へ）
    await typeText('sk-test');
    await press('return'); // apiKey → models (prefilled with m1) （apiKey から models へ（m1 が事前入力済み））
    await press('return'); // models → advancedConfig （models から advancedConfig へ）
    await press('return'); // advancedConfig → review （advancedConfig から review へ）
    await press('return'); // save （保存する）
    await vi.waitFor(() => {
      expect(core.applyProviderInstallPlan).toHaveBeenCalledTimes(1);
    });
    expect(core.applyProviderInstallPlan).toHaveBeenCalledWith(
      expect.objectContaining({ authType: AuthType.USE_OPENAI_RESPONSES }),
      expect.anything(),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】モデル ID が空のまま送信すると、エラーを表示しつつステップに留まること（ink 版の modelIdsError と同等）。
  it('surfaces the model-ids error on empty submit (ink modelIdsError parity)', async () => {
    renderDialog();
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('return'); // main: CUSTOM_PROVIDER → protocol （メイン: CUSTOM_PROVIDER から protocol へ）
    await press('return'); // protocol: OpenAI-compatible → API selection （protocol: OpenAI 互換から API 選択へ）
    await press('return'); // API: Chat Completions → baseUrl input （API: Chat Completions から baseUrl 入力へ）
    await typeText('https://api.example.com/v1');
    await press('return'); // baseUrl → apiKey （baseUrl から apiKey へ）
    await typeText('sk-test');
    await press('return'); // apiKey → models (custom input focused) （apiKey から models へ（カスタム入力欄にフォーカス））
    await press('return'); // empty submit → flow sets modelIdsError （空のまま送信するとフローが modelIdsError を設定する）
    expect(screen.getByText(/Model IDs cannot be empty/)).toBeTruthy();
    // the error is non-fatal: the step stays mounted
    // このエラーは致命的ではない: ステップはマウントされたまま。
    expect(
      screen.getByText(/Enter model IDs separated by commas/),
    ).toBeTruthy();
  });

  // 【補足】推奨モデルを持たないカスタムプロバイダーでは、ink 版と同じく推奨一覧も検索欄も出さず、
  // プレースホルダー付きの手入力行だけを描画すること。
  it("renders ink's no-recommendations branch for a provider without models", async () => {
    renderDialog();
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('return'); // main: CUSTOM_PROVIDER → protocol （メイン: CUSTOM_PROVIDER から protocol へ）
    await press('return'); // protocol: OpenAI-compatible → API selection （protocol: OpenAI 互換から API 選択へ）
    await press('return'); // API: Chat Completions → baseUrl input （API: Chat Completions から baseUrl 入力へ）
    await typeText('https://api.example.com/v1');
    await press('return'); // baseUrl → apiKey （baseUrl から apiKey へ）
    await typeText('sk-test');
    await press('return'); // apiKey → models （apiKey から models へ）
    // The row is composed of several spans (`> ` prefix plus the placeholder's
    // cursor cell), so match the line the branch paints rather than one node.
    // 日本語
    // この行は複数の span（`> ` 接頭辞と、プレースホルダーのカーソルセル）でできているので、
    // 1 つのノードではなく、この分岐が描く行全体のテキストで照合する。
    expect(document.body.textContent).toContain('> model-id-1, model-id-2');
    expect(screen.queryByText('Recommended models')).toBeNull();
    expect(screen.queryByText('Search')).toBeNull();
  });

  // 【補足】設定の書き込み（applyProviderInstallPlan）が失敗したら、エラーを表示してダイアログを開いたままにし、
  // 失敗ログ（status: 'error'）を記録すること。mockRejectedValueOnce で 1 回だけ例外を投げさせる。
  it('keeps the dialog open and shows the error when the plan fails', async () => {
    core.applyProviderInstallPlan.mockRejectedValueOnce(
      new Error('disk on fire'),
    );
    const { onClose, notify } = await runCustomProviderFlow();
    await press('return'); // save → rejects （保存するが失敗（reject）する）

    await vi.waitFor(() => {
      expect(screen.getByText(/Failed to authenticate/)).toBeTruthy();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(core.logAuth).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'error' }),
    );
  });

  it('takes the read again after a preset flow’s terminal submit fails', async () => {
    // Models is the last step of every preset flow, so its Enter only fires the
    // install and reports nothing about how it went. A rejected install leaves
    // this very step on screen, where the latch that Enter armed would swallow
    // every key — the user could neither correct the field nor retry, and Esc
    // out of the wizard was the only way left.
    // 日本語
    // モデル入力はどのプリセットのフローでも最後のステップなので、その Enter はインストールを実行するだけで、
    // 結果がどうなったかは何も返さない。インストールが失敗するとまさにこのステップが画面に残り、
    // その Enter が仕掛けたラッチ（以降の入力を締め切るフラグ）がすべてのキーを飲み込んでしまう。
    // ユーザーは入力を直すことも再試行もできず、Esc でウィザードを抜けるしかなくなっていた。
    core.applyProviderInstallPlan.mockRejectedValueOnce(new Error('401'));
    await runPresetFlowToTerminalModels();
    await press('return'); // fires the install → rejects （インストールを実行するが失敗（reject）する）

    await vi.waitFor(() => {
      expect(screen.getByText(/Failed to authenticate/)).toBeTruthy();
    });
    expect(core.applyProviderInstallPlan).toHaveBeenCalledTimes(1);
    await press('return');
    await vi.waitFor(() => {
      expect(core.applyProviderInstallPlan).toHaveBeenCalledTimes(2);
    });
  });

  it('takes the read again after a submit that saved no conversation model', async () => {
    // The other path that keeps the dialog open on the step that submitted: the
    // install succeeded but saved only service models, so the wizard stays where
    // it was and the field has to take keys again just the same.
    // 日本語
    // 送信したステップでダイアログが開いたままになるもう 1 つの経路: インストールは成功したがサービス用モデルだけが
    // 保存された場合、ウィザードはその場に留まるので、入力欄は同じようにまたキーを受け付ける必要がある。
    const servicePlan = coreRuntime.buildInstallPlan(
      coreRuntime.minimaxProvider,
      {
        baseUrl: coreRuntime.resolveBaseUrl(coreRuntime.minimaxProvider),
        apiKey: 'test-image',
        modelIds: ['image-01'],
      },
    );
    const build = vi
      .spyOn(coreRuntime, 'buildInstallPlan')
      .mockReturnValue(servicePlan);
    try {
      await runPresetFlowToTerminalModels();
      await press('return');
      await vi.waitFor(() => {
        expect(
          screen.getByText(
            'Service models saved. Configure a conversation model to start chatting.',
          ),
        ).toBeTruthy();
      });
      expect(core.applyProviderInstallPlan).toHaveBeenCalledTimes(1);
      await press('return');
      await vi.waitFor(() => {
        expect(core.applyProviderInstallPlan).toHaveBeenCalledTimes(2);
      });
    } finally {
      build.mockRestore();
    }
  });

  // 【補足】表示言語を中国語（zh）にすると QwenCloud のフローのタイトルが中国語表記になること。
  // finally で英語に戻し、他のテストへの影響を防ぐ。
  it('renders QwenCloud flow title in Chinese when locale is zh (T1)', async () => {
    await setLanguageAsync('zh');
    try {
      renderDialog();
      await press('down');
      await press('return'); // main: QwenCloud → qwencloud-select （メイン: QwenCloud からアクセス方式の選択へ）
      expect(screen.getByText('千问AI平台 · 接入方式')).toBeTruthy();
      await press('return'); // Token Plan → provider-setup （Token Plan からプロバイダー設定へ）
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain('千问AI平台');
      });
      expect(document.body.textContent).not.toContain('QwenCloud · Step');
    } finally {
      await setLanguageAsync('en');
    }
  });

  // 【補足】QwenCloud のサブメニューには Token Plan と Standard API Key があり、Coding Plan は出ないこと。
  it('shows Token Plan and Standard API Key in QwenCloud sub-menu but not Coding Plan (T3+T4)', async () => {
    renderDialog();
    await press('down');
    await press('return'); // main: QwenCloud → qwencloud-select （メイン: QwenCloud からアクセス方式の選択へ）
    expect(screen.getByText('Token Plan')).toBeTruthy();
    expect(screen.getByText('Standard API Key')).toBeTruthy();
    expect(screen.queryByText('Coding Plan')).toBeNull();
  });
});

// 【補足】ダイアログの入力欄へのブラケットペーストと、1 回の読み込みで届く連続入力（バースト）の扱いのテスト群。
describe('bracketed-paste into dialog inputs (#57)', () => {
  beforeEach(() => {
    mocks.state.inputHandlers.length = 0;
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.pasteHandlers.length = 0;
    core.applyProviderInstallPlan.mockReset().mockResolvedValue(undefined);
    core.logAuth.mockReset();
  });

  /** Walk the wizard up to the API-key step (custom provider, default protocol). （ウィザードを API キーのステップまで進める（カスタムプロバイダー、既定の protocol）。） */
  async function runToApiKeyStep(): Promise<void> {
    renderDialog();
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('return'); // main: CUSTOM_PROVIDER → protocol （メイン: CUSTOM_PROVIDER から protocol へ）
    await press('return'); // protocol: OpenAI-compatible → API selection （protocol: OpenAI 互換から API 選択へ）
    await press('return'); // API: Chat Completions → baseUrl input （API: Chat Completions から baseUrl 入力へ）
    await typeText('https://api.example.com/v1');
    await press('return'); // baseUrl → apiKey （baseUrl から apiKey へ）
  }

  /** Walk the wizard up to the base-URL input step. （ウィザードを base URL 入力のステップまで進める。） */
  async function runToBaseUrlInput(): Promise<void> {
    renderDialog();
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('return'); // main: CUSTOM_PROVIDER → protocol （メイン: CUSTOM_PROVIDER から protocol へ）
    await press('return'); // protocol: OpenAI-compatible → API selection （protocol: OpenAI 互換から API 選択へ）
    await press('return'); // API: Chat Completions → baseUrl input （API: Chat Completions から baseUrl 入力へ）
  }

  /** The step titles the wizard walks through from the API key to the review. （ウィザードが API キーから review まで進むステップ（API キー入力以降を進める）。） */
  async function runToReviewStep(): Promise<void> {
    await typeText('sk-test');
    await press('return'); // apiKey → models （apiKey から models へ）
    await typeText('test-model');
    await press('return'); // models → advancedConfig （models から advancedConfig へ）
    await press('return'); // advancedConfig → review （advancedConfig から review へ）
  }

  /**
   * A held key repeats out of one stdin read, and so does a bracketed paste's
   * trailing Enter: every keystroke and the Enter that commits them are handled
   * against the render that registered the handler.
   *
   * 日本語
   * 押しっぱなしのキーは 1 回の stdin 読み込みでリピートされ、ブラケットペースト末尾の Enter も同様。
   * つまり各キー入力とそれを確定する Enter は、ハンドラを登録した時点の描画に対して処理される。
   */
  async function typeBatchedThenEnter(text: string): Promise<void> {
    const handler = lastKeyboardHandler();
    await act(async () => {
      for (const char of text) {
        handler(baseKeyEvent({ name: char, sequence: char }));
      }
      handler(baseKeyEvent({ name: 'return', sequence: '\r' }));
    });
  }

  // 【補足】1 バッチで届いた文字がすべて API キー欄に入り、その値で次のステップへ進めること。
  it('keeps every character of a burst that shares one batch', async () => {
    await runToApiKeyStep();
    await typeBatched('sk-burst-key');
    expect(
      screen.getByText((_, element) => element?.textContent === 'sk-burst-key'),
    ).toBeTruthy();
    // the burst is what the wizard carries forward, not its last character
    // ウィザードが次へ引き継ぐのはバースト全体であって、最後の 1 文字ではない。
    await press('return'); // apiKey → models （apiKey から models へ）
    expect(
      screen.getByText(/Enter model IDs separated by commas/),
    ).toBeTruthy();
  });

  it('submits the burst that shares one batch with its Enter', async () => {
    await runToApiKeyStep();
    await typeBatchedThenEnter('sk-burst-key');
    // Before the fix the Enter read the flow's state, which no render had
    // refreshed yet, and the step refused the key it was showing; the submit now
    // reads the editor's live text, so the burst lands on the models step.
    // 日本語
    // 修正前は、Enter がまだどの描画でも更新されていないフローの state を読んでいたので、
    // 画面に表示されているキーをステップが拒否していた。今は送信時にエディタの現在の（live な）テキストを読むので、
    // バーストはモデルのステップまで届く。
    expect(
      screen.getByText(/Enter model IDs separated by commas/),
    ).toBeTruthy();
  });

  it('carries the URL typed in the same batch as its Enter to the review', async () => {
    await runToBaseUrlInput();
    await typeBatchedThenEnter('https://x.test');
    // A stale empty URL fell back to the protocol default without an error, so
    // the wizard advanced and saved the endpoint nobody typed.
    // 日本語
    // 古い空の URL は、エラーを出さずに protocol の既定値へフォールバックしていた。そのためウィザードは先へ進み、
    // 誰も入力していないエンドポイントを保存していた。
    expect(screen.getByText(/Step 4\/7 · API Key/)).toBeTruthy();
    await runToReviewStep();
    expect(screen.getByText(/Step 7\/7 · Review/)).toBeTruthy();
    expect(document.body.textContent).toContain('"baseUrl": "https://x.test"');
    expect(document.body.textContent).not.toContain('api.openai.com');
  });

  it('ignores the keystrokes that trail the Enter of the same read', async () => {
    await runToApiKeyStep();
    const build = vi.spyOn(coreRuntime, 'buildInstallPlan');
    try {
      const handler = lastKeyboardHandler();
      await act(async () => {
        for (const char of 'sk-test') {
          handler(baseKeyEvent({ name: char, sequence: char }));
        }
        handler(baseKeyEvent({ name: 'return', sequence: '\r' }));
        // The read is not over: the Enter moved the wizard on, and this key is
        // still dispatched to the step that was on screen when it started.
        // 日本語
        // 読み込みはまだ終わっていない: Enter でウィザードは先へ進んだが、このキーは読み込み開始時に
        // 画面にあったステップへ引き続き配信される。
        handler(baseKeyEvent({ name: 'Z', sequence: 'Z' }));
      });
      await typeText('test-model');
      await press('return'); // models → advancedConfig （models から advancedConfig へ）
      await press('return'); // advancedConfig → review （advancedConfig から review へ）
      await press('return'); // review → save （review から保存へ）
      // The review step builds the plan again for its preview, so the submit
      // count is the install call; the key it carried must be the burst alone.
      // 日本語
      // review ステップはプレビューのためにもう一度計画を作るので、送信回数はインストールの呼び出し回数で数える。
      // 運ばれたキーはバーストの分だけでなければならない（後続の Z が混ざってはいけない）。
      await vi.waitFor(() =>
        expect(core.applyProviderInstallPlan).toHaveBeenCalledTimes(1),
      );
      const keys = build.mock.calls.map((call) => call[1]?.apiKey);
      expect(keys).toContain('sk-test');
      expect(keys).not.toContain('sk-testZ');
    } finally {
      build.mockRestore();
    }
  });

  // 【補足】モデル入力ステップでも、Enter の後に同じ読み込みで届いた文字が回答に混ざらないこと。
  it('ignores the keystroke that trails the models step Enter', async () => {
    await runToApiKeyStep();
    await typeText('sk-test');
    await press('return'); // apiKey → models (custom input focused) （apiKey から models へ（カスタム入力欄にフォーカス））
    const build = vi.spyOn(coreRuntime, 'buildInstallPlan');
    try {
      const handler = lastKeyboardHandler();
      await act(async () => {
        for (const char of 'mod') {
          handler(baseKeyEvent({ name: char, sequence: char }));
        }
        handler(baseKeyEvent({ name: 'return', sequence: '\r' }));
        handler(baseKeyEvent({ name: 'Z', sequence: 'Z' }));
      });
      await press('return'); // advancedConfig → review （advancedConfig から review へ）
      await press('return'); // review → save （review から保存へ）
      await vi.waitFor(() =>
        expect(core.applyProviderInstallPlan).toHaveBeenCalledTimes(1),
      );
      const ids = build.mock.calls.map((call) =>
        JSON.stringify(call[1]?.modelIds),
      );
      expect(ids).toContain('["mod"]');
      expect(ids).not.toContain('["modZ"]');
    } finally {
      build.mockRestore();
    }
  });

  // 【補足】詳細設定ステップのコンテキストウィンドウ（数値）欄でも、Enter の後の数字が混ざらないこと。
  it('ignores the digit that trails the advanced-config step Enter', async () => {
    await runToApiKeyStep();
    await typeText('sk-test');
    await press('return'); // apiKey → models （apiKey から models へ）
    await typeText('test-model');
    await press('return'); // models → advancedConfig （models から advancedConfig へ）
    await press('down'); // thinking → modality （thinking から modality の行へ）
    await press('down'); // modality → context window （modality からコンテキストウィンドウの行へ）
    const handler = lastKeyboardHandler();
    await act(async () => {
      for (const char of '12') {
        handler(baseKeyEvent({ name: char, sequence: char }));
      }
      handler(baseKeyEvent({ name: 'return', sequence: '\r' }));
      handler(baseKeyEvent({ name: '3', sequence: '3' }));
    });
    // The review step prints what will be saved, and the Enter that left the
    // advanced-config step carried 12. The trailing digit belongs to no step.
    // 日本語
    // review ステップは保存される内容を表示し、詳細設定ステップを抜けた Enter は 12 を運んだ。
    // 後続の数字はどのステップのものでもない。
    expect(document.body.textContent).toContain('"contextWindowSize": 12');
    expect(document.body.textContent).not.toContain('"contextWindowSize": 123');
  });

  // 【補足】Enter の後に届いた貼り付けも同様に無視されること。
  it('ignores the paste that trails the advanced-config step Enter', async () => {
    await runToApiKeyStep();
    await typeText('sk-test');
    await press('return'); // apiKey → models （apiKey から models へ）
    await typeText('test-model');
    await press('return'); // models → advancedConfig （models から advancedConfig へ）
    await press('down'); // thinking → modality （thinking から modality の行へ）
    await press('down'); // modality → context window （modality からコンテキストウィンドウの行へ）
    const handler = lastKeyboardHandler();
    const pasteHandler = mocks.state.pasteHandlers.at(-1);
    if (!pasteHandler) throw new Error('no paste handler registered');
    await act(async () => {
      for (const char of '12') {
        handler(baseKeyEvent({ name: char, sequence: char }));
      }
      handler(baseKeyEvent({ name: 'return', sequence: '\r' }));
      // One stdin read dispatches its keys and its pastes in order to the same
      // still-registered handlers, with no commit in between, so a paste the
      // terminal buffered while the app was busy lands after the Enter.
      // 日本語
      // 1 回の stdin 読み込みは、キーと貼り付けを順番どおり、まだ登録されたままの同じハンドラへ、間に確定（commit）を挟まずに配信する。
      // そのため、アプリが処理中の間に端末がバッファしていた貼り付けは Enter の後に届く。
      pasteHandler(makePasteEvent('3'));
    });
    expect(document.body.textContent).toContain('"contextWindowSize": 12');
    expect(document.body.textContent).not.toContain('"contextWindowSize": 123');
  });

  // 【補足】入力が不正などでステップが拒否した Enter の後は、続く文字もそのまま同じ入力欄に入ること（ラッチしない）。
  it('keeps taking the read after an Enter the step refused', async () => {
    await runToBaseUrlInput();
    const handler = lastKeyboardHandler();
    await act(async () => {
      for (const char of 'abc') {
        handler(baseKeyEvent({ name: char, sequence: char }));
      }
      handler(baseKeyEvent({ name: 'return', sequence: '\r' }));
      // A refused Enter keeps the step mounted, so the read is still this
      // field's: only an Enter that moved the wizard ends it.
      // 日本語
      // 拒否された Enter ではステップはマウントされたままなので、読み込みはまだこの入力欄のもの:
      // 読み込みを終わらせるのは、ウィザードを先へ進めた Enter だけ。
      for (const char of 'def') {
        handler(baseKeyEvent({ name: char, sequence: char }));
      }
    });
    expect(
      screen.getByText((_, element) => element?.textContent === 'abcdef'),
    ).toBeTruthy();
    expect(
      screen.getByText(/Enter the API endpoint for this protocol/),
    ).toBeTruthy();
  });

  // 【補足】貼り付けと Enter が同じ読み込みで届いたとき、貼り付けた値で送信されること。
  it('submits a paste that shares its read with the Enter', async () => {
    await runToApiKeyStep();
    await typeText('sk-test');
    await press('return'); // apiKey → models （apiKey から models へ）
    const pasteHandler = mocks.state.pasteHandlers.at(-1);
    if (!pasteHandler) throw new Error('no paste handler registered');
    const keyHandler = lastKeyboardHandler();
    await act(async () => {
      pasteHandler(makePasteEvent('pasted-model'));
      keyHandler(baseKeyEvent({ name: 'return', sequence: '\r' }));
    });
    await press('return'); // advancedConfig: skip → review （advancedConfig はスキップして review へ）
    expect(document.body.textContent).toContain('"id": "pasted-model"');
  });

  // 【補足】API キー欄への貼り付けが入力され、preventDefault で既定の処理（他への伝播）が止められること。
  it('inserts a paste into the API-key input and prevents default', async () => {
    await runToApiKeyStep();
    const event = await pasteText('sk-pasted-key');
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(screen.getByText('sk-pasted-key')).toBeTruthy();
    // the pasted key is what the wizard carries forward, not a lost paste
    // ウィザードが次へ引き継ぐのは貼り付けたキーであり、貼り付けが失われてはいない。
    await press('return'); // apiKey → models （apiKey から models へ）
    expect(
      screen.getByText(/Enter model IDs separated by commas/),
    ).toBeTruthy();
  });

  // 【補足】貼り付けた値に改行が含まれても、入力欄の行には現在キャレットがある行だけが描画されること。
  it('keeps a pasted line break out of the field row', async () => {
    await runToApiKeyStep();
    // Line-ending normalization itself is pinned in line-edit's own tests; this
    // one covers what the wizard draws: only the line the caret sits on, so the
    // other line reaches the screen when the caret crosses the break.
    // 日本語
    // 改行コードの正規化そのものは line-edit 側のテストで固定している。このテストはウィザードが描くものを確認する:
    // 描かれるのはキャレットがある行だけなので、もう一方の行はキャレットが改行をまたいだときに画面に現れる。
    await pasteText('key-1\r\nkey-2');
    expect(document.body.textContent).toContain('key-2');
    expect(document.body.textContent).not.toContain('key-1');
    await press('a', { ctrl: true, sequence: '\x01' });
    await press('left');
    expect(document.body.textContent).toContain('key-1');
    expect(document.body.textContent).not.toContain('key-2');
  });

  // 【補足】モデルのカスタム ID 欄で、入力済みの文字の後ろに貼り付けが追記されること。
  it('appends a paste after typed text in the models custom-ID input', async () => {
    await runToApiKeyStep();
    await typeText('sk-test');
    await press('return'); // apiKey → models (custom input focused) （apiKey から models へ（カスタム入力欄にフォーカス））
    await typeText('typed-');
    const event = await pasteText('pasted-model');
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(
      screen.getByText(
        (_, element) => element?.textContent === 'typed-pasted-model',
      ),
    ).toBeTruthy();
    await press('return'); // models → advancedConfig （models から advancedConfig へ）
    expect(
      screen.getByText(/Optional: configure advanced generation settings/),
    ).toBeTruthy();
  });

  // 【補足】詳細設定ステップで on/off 切り替え行にフォーカスがある間は、貼り付けを無視すること
  // （preventDefault も呼ばず、コンテキストウィンドウは auto のまま）。
  it('ignores a paste while a toggle row owns the advanced-config focus', async () => {
    await runToApiKeyStep();
    await typeText('sk-test');
    await press('return'); // apiKey → models (custom input focused) （apiKey から models へ（カスタム入力欄にフォーカス））
    await pasteText('debug-model'); // fill the custom-ID input via paste （貼り付けでカスタム ID 入力欄を埋める）
    await press('return'); // models → advancedConfig (focus on the first toggle) （models から advancedConfig へ（先頭の切り替え行にフォーカス））
    const event = await pasteText('12345');
    // guard bails before consuming: no preventDefault, ctx stays auto
    // ガードは消費する前に抜ける: preventDefault は呼ばれず、コンテキストウィンドウは auto のまま。
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(screen.getByText('auto')).toBeTruthy();
    await press('return'); // advancedConfig: skip → review （advancedConfig はスキップして review へ）
    expect(screen.getByText(/Step 7\/7 · Review/)).toBeTruthy();
  });
});

// 【補足】ダイアログの入力欄でのキャレット編集（←/→、Ctrl+A/E/W、Backspace/Delete、Undo/Redo など）のテスト群（#107）。
describe('caret editing in dialog text fields (#107)', () => {
  beforeEach(() => {
    mocks.state.inputHandlers.length = 0;
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.pasteHandlers.length = 0;
    core.applyProviderInstallPlan.mockReset().mockResolvedValue(undefined);
    core.logAuth.mockReset();
  });

  /** Walk to the base-URL step, whose field starts empty. （base URL のステップまで進める。この入力欄は空で始まる。） */
  async function runToBaseUrlStep(): Promise<void> {
    renderDialog();
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('return'); // main: CUSTOM_PROVIDER → protocol （メイン: CUSTOM_PROVIDER から protocol へ）
    await press('return'); // protocol: OpenAI-compatible → API selection （protocol: OpenAI 互換から API 選択へ）
    await press('return'); // API: Chat Completions → baseUrl input （API: Chat Completions から baseUrl 入力へ）
  }

  /** Walk to the advanced-config step with the context-window row focused. （詳細設定ステップまで進め、コンテキストウィンドウの行にフォーカスを合わせる。） */
  async function runToContextWindowRow(): Promise<void> {
    await runToBaseUrlStep();
    await typeText('https://api.example.com/v1');
    await press('return'); // baseUrl → apiKey （baseUrl から apiKey へ）
    await typeText('sk-test');
    await press('return'); // apiKey → models （apiKey から models へ）
    await typeText('test-model');
    await press('return'); // models → advancedConfig （models から advancedConfig へ）
    await press('down'); // thinking → modality （thinking から modality の行へ）
    await press('down'); // modality → context window (index 2 while it's closed) （modality からコンテキストウィンドウの行へ（閉じている間はインデックス 2））
  }

  /** Read only the FieldText component, excluding adjacent prompts and labels. （FieldText コンポーネントだけを読み、隣のプロンプトやラベルは含めない。） */
  // 【補足】戻り値の text は入力欄の表示テキスト、cell はカーソルが乗っている 1 文字。
  function focusedField(): { text: string; cell: string } {
    const cell = cursorCell();
    if (!cell) throw new Error('no field renders a cursor cell');
    const field = cell.closest('[data-field-text]');
    if (!field) throw new Error('cursor cell is outside FieldText');
    return {
      text: field.textContent ?? '',
      cell: cell.textContent ?? '',
    };
  }

  // 【補足】URL 欄・API キー欄で Ctrl+C を押すと、その入力欄だけがクリアされ、ローカルな Undo（Ctrl+Z）で戻せること。
  // また Ctrl+C はアプリ全体の終了操作などに使われるため、preventDefault/stopPropagation でイベントを横取りしないこと。
  // Ctrl+Shift+C や Ctrl+D では値が変わらないことも確認する。
  it.each(['URL', 'API key'])(
    'clears only the %s field and retains local undo without consuming global Ctrl+C',
    async (fieldName) => {
      await runToBaseUrlStep();
      if (fieldName === 'API key') {
        await typeText('https://api.example.com/v1');
        await press('return');
      }
      const empty = focusedField();
      await typeText('ab😀');
      await press('left');
      const previous = focusedField();
      const preventDefault = vi.fn();
      const stopPropagation = vi.fn();
      await press('c', {
        ctrl: true,
        sequence: '\x03',
        preventDefault,
        stopPropagation,
      });
      expect(focusedField()).toEqual(empty);
      expect(preventDefault).not.toHaveBeenCalled();
      expect(stopPropagation).not.toHaveBeenCalled();
      await press('z', { ctrl: true, sequence: '\x1a' });
      expect(focusedField()).toEqual(previous);
      await press('c', { ctrl: true, shift: true, sequence: '\x03' });
      await press('d', { ctrl: true, sequence: '\x04' });
      expect(focusedField()).toEqual(previous);
    },
  );

  // 【補足】矢印で動かしたキャレット位置に文字が挿入されること。
  it('inserts at the position the arrows left the caret', async () => {
    await runToBaseUrlStep();
    await typeText('abcdef');
    await press('left');
    await press('left');
    await typeText('X');
    expect(focusedField()).toEqual({ text: 'abcdXef', cell: 'e' });
  });

  // 【補足】空の入力欄はスクリーンリーダー向けに「プレースホルダー行」、値があれば「値の行」として印が付くこと。
  it('marks an empty field as a placeholder lane and a filled one as a value lane', async () => {
    await runToBaseUrlStep();
    const lane = () =>
      document
        .querySelector('[data-screen-reader-id^="screen-reader-input-line"]')
        ?.getAttribute('data-screen-reader-id');
    expect(lane()).toBe('screen-reader-input-line-placeholder');
    await typeText('https://api.example.com/v1');
    expect(lane()).toBe('screen-reader-input-line');
  });

  // 【補足】コンテキストウィンドウの行でも同様に、空ならプレースホルダー行として印が付くこと。
  it('marks the empty context-window row as a placeholder lane', async () => {
    await runToContextWindowRow();
    const lane = () =>
      document
        .querySelector('[data-screen-reader-id^="screen-reader-input-line"]')
        ?.getAttribute('data-screen-reader-id');
    expect(lane()).toBe('screen-reader-input-line-placeholder');
    await typeText('4096');
    expect(lane()).toBe('screen-reader-input-line');
  });

  // 【補足】モデルステップのカスタム ID 欄も独自のキャレットを描き、途中挿入できること。
  it('draws the model step’s custom-ID field with its own caret', async () => {
    await runToBaseUrlStep();
    await typeText('https://api.example.com/v1');
    await press('return'); // baseUrl → apiKey （baseUrl から apiKey へ）
    await typeText('sk-test');
    await press('return'); // apiKey → models, custom-ID input focused （apiKey から models へ。カスタム ID 入力欄にフォーカス）
    await typeText('ab');
    await press('left');
    await typeText('X');
    expect(focusedField()).toEqual({ text: 'aXb', cell: 'b' });
  });

  // 【補足】Ctrl+A で先頭、Ctrl+E で末尾へキャレットが移動すること。
  it('keeps the caret at either end for ctrl+A and ctrl+E', async () => {
    await runToBaseUrlStep();
    await typeText('ab');
    await press('a', { ctrl: true, sequence: '\x01' });
    expect(focusedField()).toEqual({ text: 'ab', cell: 'a' });
    await press('e', { ctrl: true, sequence: '\x05' });
    // past the last code point ink draws a blank cell, which the text keeps
    // 最後のコードポイントの先では ink 版は空白セルを描き、テキストにもその空白が含まれる。
    expect(focusedField()).toEqual({ text: 'ab ', cell: ' ' });
    await typeText('c');
    expect(focusedField()).toEqual({ text: 'abc ', cell: ' ' });
  });

  // 【補足】Backspace はキャレットの左、Delete は右の文字を消すこと。
  it('erases backward with backspace and forward with delete', async () => {
    await runToBaseUrlStep();
    await typeText('abcd');
    await press('a', { ctrl: true, sequence: '\x01' });
    await press('backspace');
    // nothing left of the caret, so the value stands
    // キャレットの左には何もないので、値はそのまま。
    expect(focusedField()).toEqual({ text: 'abcd', cell: 'a' });
    await press('delete');
    expect(focusedField()).toEqual({ text: 'bcd', cell: 'b' });
  });

  // 【補足】Ctrl+W でキャレットの左の単語を消せること。
  it('erases the word left of the caret with ctrl+W', async () => {
    await runToBaseUrlStep();
    await typeText('https://openai');
    await press('w', { ctrl: true, sequence: '\x17' });
    expect(focusedField()).toEqual({ text: 'https:// ', cell: ' ' });
    // the edited value, not the typed one, is what the step submits
    // ステップが送信するのは入力した値ではなく、編集後の値。
    await press('return');
    expect(screen.getByText(/Step 4\/7 · API Key/)).toBeTruthy();
  });

  // 【補足】改行を含む値では、Ctrl+E は「値全体の末尾」へ、End キーは「現在の行の末尾」へ移動すること（ink 版と同じ）。
  it('sends ctrl+E to the end of a pasted value and bare End to its own line', async () => {
    await runToBaseUrlStep();
    await pasteText('https://one.test\nhttps://two.test');
    // The paste leaves the caret at the value's end, and ctrl+A is ink's line
    // home, so the row drawn is the second line and the caret opens it.
    // 日本語
    // 貼り付けの後、キャレットは値の末尾にあり、Ctrl+A は ink 版では行頭への移動なので、
    // 描かれる行は 2 行目で、キャレットはその先頭にある。
    await press('a', { ctrl: true, sequence: '\x01' });
    expect(focusedField()).toEqual({ text: 'https://two.test', cell: 'h' });
    // Walk back over the break: the offset just past it belongs to the first
    // line's end, so two lefts park the caret inside that line.
    // 日本語
    // 改行をまたいで戻る: 改行の直後の位置は 1 行目の末尾に属するので、← 2 回でキャレットは 1 行目の中に入る。
    await press('left');
    await press('left');
    expect(focusedField()).toEqual({ text: 'https://one.test', cell: 't' });
    await press('e', { ctrl: true, sequence: '\x05' });
    await typeText('s');
    // ink's ctrl+E binding is the end of the value, not of the caret's line, so
    // from the first line it crosses the break: the row switches and the
    // character lands on the second line rather than before the break.
    // 日本語
    // ink 版の Ctrl+E は、キャレットのある行ではなく値全体の末尾へ移動するので、1 行目からでも改行をまたぐ:
    // 描かれる行が切り替わり、文字は改行の前ではなく 2 行目に入る。
    expect(focusedField()).toEqual({ text: 'https://two.tests ', cell: ' ' });
    // The bare key is ink's reducer move, which stops at the line the caret is
    // on. Park the caret inside the first line — ctrl+A after the ctrl+E jump
    // lands on the second line's start — and End takes it to that line's end,
    // so the next character lands before the break rather than at the value's.
    // 日本語
    // 修飾キーなしの End は ink 版の reducer による移動で、キャレットのある行で止まる。キャレットを 1 行目の中に置き
    // （Ctrl+E で飛んだ後の Ctrl+A は 2 行目の先頭に着く）、End でその行の末尾へ移動するので、
    // 次の文字は値の末尾ではなく改行の前に入る。
    await press('a', { ctrl: true, sequence: '\x01' });
    await press('left');
    await press('left');
    await press('end');
    await typeText('X');
    // The row holds the caret's line and nothing else, so a caret parked on the
    // break shows a blank cell where ink's own row would.
    // 日本語
    // 行にはキャレットのある行だけが表示されるので、改行の位置にあるキャレットは、ink 版の行と同じく空白セルとして表示される。
    expect(focusedField()).toEqual({ text: 'https://one.testX ', cell: ' ' });
    // Crossing the break proves the value kept it: the row switches lines, and
    // the second line was never on screen until the caret reached it.
    // 日本語
    // 改行をまたぐと、値が改行を保持していることが分かる: 描かれる行が切り替わり、
    // 2 行目はキャレットが到達するまで一度も画面に出ていなかった。
    await press('right');
    expect(focusedField()).toEqual({
      text: 'https://two.tests',
      cell: 'h',
    });
  });

  // 【補足】数値欄（コンテキストウィンドウ）の Undo/Redo 履歴と、フロー（useProviderSetupFlow）に渡す値の検証。
  // 本物のフックをスパイで包み、changeContextWindowSize に渡された値を observed に記録する。
  // 数字以外（'x'）は受け付けず、貼り付けの '1,024' は数字だけ（1024）に正規化され、
  // フローに渡るのは常に数字だけであることを確認する。
  it('keeps numeric history and sends only accepted digits to the real owner', async () => {
    const observed: string[] = [];
    const useOriginal = providerSetupFlow.useProviderSetupFlow;
    const useObservedProviderSetupFlow = (
      ...args: Parameters<typeof useOriginal>
    ) => {
      const flow = useOriginal(...args);
      return {
        ...flow,
        changeContextWindowSize(value: string) {
          observed.push(value);
          flow.changeContextWindowSize(value);
        },
      };
    };
    const spy = vi
      .spyOn(providerSetupFlow, 'useProviderSetupFlow')
      .mockImplementation(useObservedProviderSetupFlow);
    try {
      await runToContextWindowRow();
      await typeText('123');
      await typeText('x');
      await press('z', { ctrl: true, sequence: '\x1a' });
      expect(focusedField().text.trimEnd()).toBe('12');
      await press('z', { ctrl: true, shift: true, sequence: '\x1a' });
      expect(focusedField().text.trimEnd()).toBe('123');
      await pasteText('1,024');
      expect(focusedField().text.trimEnd()).toBe('1231024');
      expect(observed).toContain('123');
      expect(observed).toContain('1231024');
      expect(observed.every((value) => /^[0-9]*$/.test(value))).toBe(true);
      await press('z', { ctrl: true, sequence: '\x1a' });
      expect(focusedField().text.trimEnd()).toBe('123');
      await press('z', { ctrl: true, sequence: '\x1a' });
      expect(focusedField().text.trimEnd()).toBe('12');
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】正規化された数値の貼り付けを挟んでも、それ以前の編集履歴が Undo/Redo で辿れること。
  it('keeps older accepted edits across a normalized numeric paste', async () => {
    await runToContextWindowRow();
    await typeText('12');
    await pasteText('1,024');
    expect(focusedField().text.trimEnd()).toBe('121024');
    await press('z', { ctrl: true, sequence: '\x1a' });
    expect(focusedField().text.trimEnd()).toBe('12');
    await press('z', { ctrl: true, sequence: '\x1a' });
    expect(focusedField().text.trimEnd()).toBe('1');
    await press('z', { ctrl: true, shift: true, sequence: '\x1a' });
    await press('z', { ctrl: true, shift: true, sequence: '\x1a' });
    expect(focusedField().text.trimEnd()).toBe('121024');
    await press('return');
    expect(document.body.textContent).toContain('"contextWindowSize": 121024');
  });

  // 【補足】1 回の読み込みで「数字 → 不正なキー → Undo → Redo → Undo」が届いても、履歴が正しく処理されること。
  it('handles an invalid numeric key between edit and history in one read', async () => {
    await runToContextWindowRow();
    await typeText('12');
    const handler = lastKeyboardHandler();
    await act(async () => {
      handler(baseKeyEvent({ name: '3', sequence: '3' }));
      handler(baseKeyEvent({ name: 'x', sequence: 'x' }));
      handler(baseKeyEvent({ name: 'z', ctrl: true, sequence: '\x1a' }));
      handler(
        baseKeyEvent({ name: 'z', ctrl: true, shift: true, sequence: '\x1a' }),
      );
      handler(baseKeyEvent({ name: 'z', ctrl: true, sequence: '\x1a' }));
    });
    expect(focusedField().text.trimEnd()).toBe('12');
    await press('z', { ctrl: true, shift: true, sequence: '\x1a' });
    expect(focusedField().text.trimEnd()).toBe('123');
    await press('return');
    expect(document.body.textContent).toContain('"contextWindowSize": 123');
  });

  // 【補足】有効な文字を含まない貼り付けは値を変えず、Redo 履歴も消さないこと。
  it('keeps redo when a numeric paste contains no valid characters', async () => {
    await runToContextWindowRow();
    await typeText('12');
    await press('z', { ctrl: true, sequence: '\x1a' });
    expect(focusedField().text.trimEnd()).toBe('1');
    const event = await pasteText('invalid,');
    expect(event.preventDefault).toHaveBeenCalled();
    await press('z', { ctrl: true, shift: true, sequence: '\x1a' });
    expect(focusedField().text.trimEnd()).toBe('12');
  });

  // 【補足】Ctrl+C による数値欄のクリア（空文字 = auto）が本物のフローに渡り、その後 Undo して同じ読み込みで Enter すると、
  // クリア前の数値（12）で送信されること。
  it('accepts a numeric clear through the real flow and Undo submits its prior number', async () => {
    const observed: string[] = [];
    const useOriginal = providerSetupFlow.useProviderSetupFlow;
    const useObservedProviderSetupFlow = (
      ...args: Parameters<typeof useOriginal>
    ) => {
      const flow = useOriginal(...args);
      return {
        ...flow,
        changeContextWindowSize(value: string) {
          observed.push(value);
          flow.changeContextWindowSize(value);
        },
      };
    };
    const spy = vi
      .spyOn(providerSetupFlow, 'useProviderSetupFlow')
      .mockImplementation(useObservedProviderSetupFlow);
    try {
      await runToContextWindowRow();
      await typeText('12');
      await press('c', { ctrl: true, sequence: '\x03' });
      expect(observed.at(-1)).toBe('');
      expect(contextRow()).toMatch(/Context window: auto$/);
      const handler = lastKeyboardHandler();
      await act(async () => {
        handler(baseKeyEvent({ name: 'z', ctrl: true, sequence: '\x1a' }));
        handler(baseKeyEvent({ name: 'return', sequence: '\r' }));
      });
      expect(document.body.textContent).toContain('"contextWindowSize": 12');
      expect(observed.every((value) => /^[0-9]*$/.test(value))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps the context window when a same-read arrow left the row before Ctrl+C', async () => {
    await runToContextWindowRow();
    await typeText('128000');
    // Focus wraps, so the ↓ of this read leaves the context-window row and the
    // Ctrl+C behind it belongs to the toggle row it landed on. Read from the
    // render that armed the handler, the clear still sees the old row and
    // silently turns the stored number into auto.
    // 日本語
    // フォーカスは折り返すので、この読み込みの ↓ はコンテキストウィンドウの行を離れ、その後ろの Ctrl+C は
    // 移動先の切り替え行のものになる。ハンドラを準備した描画から読むと、クリア処理はまだ古い行を見ていて、
    // 保存された数値を黙って auto に変えてしまう。
    const handler = lastKeyboardHandler();
    await act(async () => {
      handler(baseKeyEvent({ name: 'down', sequence: 'down' }));
      handler(baseKeyEvent({ name: 'c', ctrl: true, sequence: '\x03' }));
    });
    await press('up'); // back onto the context-window row （コンテキストウィンドウの行へ戻る）
    expect(focusedField().text.trimEnd()).toBe('128000');
    expect(contextRow()).toMatch(/Context window: 128000\s*$/);
  });

  // 【補足】同じ読み込みで「3 → Space → Undo → Enter」が届いたとき、数値欄では無効な Space が Undo 履歴を消費せず、
  // Undo が 3 の入力を取り消して 12 で送信されること。
  it('does not spend Undo on a numeric Space in the same read before submit', async () => {
    const observed: string[] = [];
    const useOriginal = providerSetupFlow.useProviderSetupFlow;
    const useObservedProviderSetupFlow = (
      ...args: Parameters<typeof useOriginal>
    ) => {
      const flow = useOriginal(...args);
      return {
        ...flow,
        changeContextWindowSize(value: string) {
          observed.push(value);
          flow.changeContextWindowSize(value);
        },
      };
    };
    const spy = vi
      .spyOn(providerSetupFlow, 'useProviderSetupFlow')
      .mockImplementation(useObservedProviderSetupFlow);
    try {
      await runToContextWindowRow();
      await typeText('12');
      const handler = lastKeyboardHandler();
      await act(async () => {
        handler(baseKeyEvent({ name: '3', sequence: '3' }));
        handler(baseKeyEvent({ name: 'space', sequence: ' ' }));
        handler(baseKeyEvent({ name: 'z', ctrl: true, sequence: '\x1a' }));
        handler(baseKeyEvent({ name: 'return', sequence: '\r' }));
      });
      expect(document.body.textContent).toContain('"contextWindowSize": 12');
      expect(document.body.textContent).not.toContain(
        '"contextWindowSize": 123',
      );
      expect(observed).toContain('123');
      expect(observed.every((value) => /^[0-9]*$/.test(value))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】コンテキストウィンドウ欄で途中挿入でき、数字以外は受け付けないこと。
  it('edits the context-window field in place', async () => {
    await runToContextWindowRow();
    await typeText('1234');
    await press('left');
    await press('left');
    await typeText('9');
    expect(focusedField()).toEqual({ text: '12934', cell: '3' });
    // The step's setter keeps digits only, so a letter never reaches the value —
    // and never moves the caret either, so the next digit lands where this one
    // was parked. ink stores the rejected letter in its own buffer instead,
    // which is recorded as a divergence rather than ported.
    // 日本語
    // ステップの setter は数字だけを残すので、文字が値に入ることはなく、キャレットも動かさない。
    // そのため次の数字はこの数字が置かれていた位置に入る。ink 版は拒否した文字を自身のバッファに保存するが、
    // その点は移植せず「差異」として記録している。
    await typeText('x');
    expect(focusedField()).toEqual({ text: '12934', cell: '3' });
    await typeText('7');
    expect(focusedField()).toEqual({ text: '129734', cell: '3' });
    await press('return');
    expect(screen.getByText(/Step 7\/7 · Review/)).toBeTruthy();
    expect(document.body.textContent).toContain('"contextWindowSize": 129734');
  });

  /** The text the row owning the context-window field renders. （コンテキストウィンドウの入力欄を持つ行が描くテキスト。） */
  function contextRow(): string {
    const rows = [...document.querySelectorAll('div')].filter((el) =>
      (el.textContent ?? '').includes('Context window'),
    );
    const last = rows[rows.length - 1];
    if (!last) throw new Error('no context-window row rendered');
    return last.textContent ?? '';
  }

  // 【補足】フォーカスを失った入力欄は、キャレット位置に関係なく値全体を表示すること。
  it('prints the whole value of a field that lost the cursor', async () => {
    await runToContextWindowRow();
    await typeText('1234');
    await press('left');
    expect(focusedField()).toEqual({ text: '1234', cell: '4' });
    // ↑ hands the cursor to the toggle row above, as ink's does, and the field
    // keeps printing every character: the highlight marks which row the caret is
    // in, it is not part of the value.
    // 日本語
    // ↑ は ink 版と同じく上の切り替え行へカーソルを渡し、入力欄はすべての文字を表示し続ける:
    // ハイライトはキャレットがどの行にあるかを示すもので、値の一部ではない。
    await press('up');
    expect(contextRow()).toMatch(/Context window: 1234$/);
    await press('down');
    expect(focusedField()).toEqual({ text: '1234', cell: '4' });
  });

  it('keeps the caret a late install verdict finds parked in an earlier field', async () => {
    // The install is async, so its verdict can land after the user has Esc'd back
    // to a field that never submitted. Re-arming the latch there re-seeds that
    // field from its value and throws the parked caret away, so the next
    // Backspace deletes a character the user did not mean to.
    // 日本語
    // インストールは非同期なので、その結果はユーザーが Esc でまだ送信していない入力欄へ戻った後に届くことがある。
    // そこでラッチを再設定すると、その入力欄が値から再初期化され、置いていたキャレット位置が失われる。
    // そうなると次の Backspace がユーザーの意図しない文字を消してしまう。
    // 【補足】Promise の reject 関数を外に取り出し、インストール失敗のタイミングをテスト側で制御している。
    let rejectInstall: (error: Error) => void = () => {};
    core.applyProviderInstallPlan.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          rejectInstall = reject;
        }),
    );
    await runPresetFlowToTerminalModels();
    await press('return'); // models: fires the install, which stays in flight （models: インストールを実行し、完了しないまま待たせておく）
    await pressEsc(); // back to the API-key step （API キーのステップへ戻る）
    await press('left');
    await press('left');
    expect(focusedField()).toEqual({ text: 'sk-test', cell: 's' });
    await act(async () => {
      rejectInstall(new Error('401'));
    });
    await vi.waitFor(() => {
      expect(screen.getByText(/Failed to authenticate/)).toBeTruthy();
    });
    expect(focusedField()).toEqual({ text: 'sk-test', cell: 's' });
    await press('backspace');
    expect(focusedField()).toEqual({ text: 'sk-tst', cell: 's' });
  });

  it('draws no bidi override out of a field a paste put one in', async () => {
    // stripUnsafeCharacters keeps U+202E, so a bracketed paste can park a
    // RIGHT-TO-LEFT OVERRIDE in a field's value. The value holds every code
    // point; the cell the caret sits on must not emit one raw and rewrite the
    // direction of the row the user is reading.
    // 日本語
    // stripUnsafeCharacters は U+202E を残すので、ブラケットペーストで入力欄の値に RIGHT-TO-LEFT OVERRIDE
    // （以降の表示方向を反転させる制御文字）を入れられてしまう。値はすべてのコードポイントを保持するが、
    // キャレットが乗っているセルがそれをそのまま出力して、ユーザーが読んでいる行の表示方向を書き換えてはならない。
    await runToBaseUrlStep();
    await pasteText('ab\u202ecd');
    await press('left');
    await press('left');
    await press('left');
    expect(focusedField()).toEqual({ text: 'ab cd', cell: ' ' });
    expect(document.body.textContent).not.toContain('\u202e');
  });
});

// 【補足】推奨モデルのチェックボックス操作が、1 回の読み込みでまとめて届いても正しく処理されるかのテスト群（#113）。
describe('recommended-model checkboxes out of one read (#113)', () => {
  beforeEach(() => {
    mocks.state.inputHandlers.length = 0;
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.pasteHandlers.length = 0;
    core.applyProviderInstallPlan.mockReset().mockResolvedValue(undefined);
    core.logAuth.mockReset();
  });

  // 【補足】よく使うキーイベントの定数。DOWN の sequence '\x1b[B' は端末が ↓ キーで送るエスケープシーケンス。
  const SPACE = { name: 'space', sequence: ' ' };
  const ENTER = { name: 'return', sequence: '\r' };
  const DOWN = { name: 'down', sequence: '\x1b[B' };

  /** Every key of one stdin read, dispatched without a render in between. （1 回の stdin 読み込みに含まれる全キーを、間に描画を挟まずに配信する。） */
  async function pressBatched(
    keys: Array<Record<string, unknown>>,
  ): Promise<void> {
    const handler = lastKeyboardHandler();
    await act(async () => {
      for (const key of keys) handler(baseKeyEvent(key));
    });
  }

  /**
   * Walk the DeepSeek wizard to the model-IDs step, where the custom-ID input
   * holds focus. A custom provider ships no recommended list, so a preset is
   * the only route to the checkboxes.
   *
   * 日本語
   * DeepSeek のウィザードをモデル ID のステップまで進める。ここではカスタム ID 入力欄がフォーカスを持つ。
   * カスタムプロバイダーには推奨一覧がないので、チェックボックスに行くにはプリセットを使うしかない。
   */
  async function runToModelsStep(availableTerminalHeight?: number) {
    const dialog = renderDialog({ availableTerminalHeight });
    await press('down');
    await press('down');
    await press('down'); // main: THIRD_PARTY_PROVIDERS （メイン: THIRD_PARTY_PROVIDERS を選ぶ）
    await press('return'); // → thirdparty-select, DeepSeek on top （サードパーティ選択へ。先頭は DeepSeek）
    await press('return'); // DeepSeek → apiKey （DeepSeek から apiKey へ）
    await typeText('sk-test');
    await press('return'); // apiKey → models (custom-ID input focused) （apiKey から models へ（カスタム ID 入力欄にフォーカス））
    return dialog;
  }

  it('clips a model label to the one physical row its charge pays', async () => {
    // The list charges each row a single physical row, so the label owns the
    // content width less the radio box's four columns and must clip: an
    // unclipped 51-column label wraps at a 38-column terminal and paints a
    // second row the unshrinkable frame cannot shed.
    // 日本語
    // 一覧は各行を物理 1 行として計上しているので、ラベルが使えるのは内側の幅からラジオボックスの 4 桁を引いた分で、
    // 切り詰めなければならない。切り詰めない 51 桁のラベルは 38 桁の端末で折り返し、縮められない枠が
    // 削れない 2 行目を描画してしまう。
    mocks.state.width = 38;
    try {
      const dialog = await runToModelsStep();
      dialog.rerenderAt(29);
      expect(screen.getByText(/^deepseek-v4-pro/).textContent).toHaveLength(26);
    } finally {
      mocks.state.width = 100;
    }
  });

  it('refuses the recommended rows a short region cannot paint', async () => {
    // At region 21 the step's measured chrome pays for exactly one model row,
    // so `deepseek-flash` sits below the clip. A held ↓ walks `focus` on
    // to it and Space would toggle a model the user never saw — which the
    // Enter of the same read then writes into the install plan.
    // 日本語
    // 領域 21 では、ステップの測定済み chrome を払うとモデル行がちょうど 1 行分しか残らないので、
    // `deepseek-flash` は切り詰め範囲の下にある。押しっぱなしの ↓ で `focus` がそこまで進み、
    // Space がユーザーの見ていないモデルを切り替え、同じ読み込みの Enter がそれをインストール計画に書き込んでしまう。
    const dialog = await runToModelsStep();
    dialog.rerenderAt(21);
    await press('tab'); // custom-ID input → search field （カスタム ID 入力欄から検索欄へ）
    await press('tab'); // search field → the one painted row （検索欄から、描画されている唯一の行へ）
    expect(screen.getByText(/^deepseek-v4-pro(\s|$)/)).not.toBeNull();
    expect(screen.queryByText(/^deepseek-flash(\s|$)/)).toBeNull();

    const build = vi.spyOn(coreRuntime, 'buildInstallPlan');
    try {
      await pressBatched([DOWN, SPACE, ENTER]);
      await vi.waitFor(() => expect(build).toHaveBeenCalledTimes(1));
      // Only the painted row's tick was undone. Without the window the ↓
      // reaches `deepseek-flash` below the clip and the Space unticks it,
      // so the plan ships `deepseek-v4-pro` alone.
      // 日本語
      // 元に戻されたのは描画された行のチェックだけ。窓がないと ↓ が切り詰め範囲の下の `deepseek-flash` に届き、
      // Space がそのチェックを外すので、計画は `deepseek-v4-pro` だけになってしまう。
      // 【補足】DeepSeek は 2 つのモデルが初期チェック済み。描画中の v4-pro のチェックだけが外れ、flash だけが残るのが正しい挙動。
      expect(build.mock.calls[0]?.[1]?.modelIds).toEqual(['deepseek-flash']);
    } finally {
      build.mockRestore();
    }
  });

  // 【補足】モデルステップから Tab 2 回で推奨一覧の先頭行にフォーカスを移すヘルパー。
  async function runToRecommendedList(): Promise<void> {
    await runToModelsStep();
    await press('tab'); // → search field （検索欄へ）
    await press('tab'); // → recommended list, first row （推奨一覧の先頭行へ）
  }

  // Rows carry ink's formatted label (the id padded out to the description
  // column), so the id only ever matches as a prefix; the radio lives in a
  // sibling box one level up from the label.
  // 日本語
  // 各行は ink 版の整形済みラベル（id を説明欄の位置まで空白で埋めたもの）を持つので、id は前方一致でしかマッチしない。
  // ラジオボタンはラベルの 1 つ上の階層にある兄弟ボックスに置かれている。
  function recommendedRow(id: string): string {
    const label = screen.getByText(new RegExp(`^${id}(\\s|$)`));
    const row = label.parentElement?.parentElement;
    if (!row) throw new Error(`the ${id} row is not mounted`);
    return row.textContent ?? '';
  }

  // 【補足】押しっぱなしの Space が 1 回の読み込みで 2 回届くと、同じチェックボックスに 2 回とも適用され、打ち消し合うこと。
  it('applies every tick of a held Space to the same checkbox', async () => {
    await runToRecommendedList();
    // DeepSeek pre-checks both of its models, so the step opens filled.
    // DeepSeek は両方のモデルを事前チェックしているので、ステップは埋まった状態で開く。
    expect(recommendedRow('deepseek-v4-pro')).toContain(ICON.RADIO_FILLED);
    await pressBatched([SPACE, SPACE]);
    // Two ticks out of one read cancel each other. Held from the render that
    // armed the handler, the second one re-toggles what the first one changed.
    // 日本語
    // 1 回の読み込みからの 2 回のチェックは打ち消し合う。ハンドラを準備した描画のままだと、
    // 2 回目は 1 回目が変えた状態ではなく元の状態を再び切り替えてしまう。
    expect(recommendedRow('deepseek-v4-pro')).toContain(ICON.RADIO_FILLED);
    await pressBatched([SPACE]);
    // ...and one tick still clears the row, so the batch above is not a no-op.
    // …そして 1 回だけならチェックは外れるので、上のバッチが何もしていなかったわけではない。
    expect(recommendedRow('deepseek-v4-pro')).toContain(ICON.CIRCLE_EMPTY);
  });

  // 【補足】Space と Enter が同じ読み込みで届いても、その Space による変更（v4-pro のチェック解除）が送信に反映されること。
  it('submits the tick made in the same read as Enter', async () => {
    await runToRecommendedList();
    const build = vi.spyOn(coreRuntime, 'buildInstallPlan');
    try {
      await pressBatched([SPACE, ENTER]);
      await vi.waitFor(() => expect(build).toHaveBeenCalledTimes(1));
      expect(build.mock.calls[0]?.[1]?.modelIds).toEqual(['deepseek-flash']);
    } finally {
      build.mockRestore();
    }
  });

  it('lands the Space on the row the arrows of the same read reached', async () => {
    await runToModelsStep();
    // Custom-ID field → search field → first row, all out of one read. Read
    // from the render that armed the handler, the Space would still see the
    // custom-ID field and type a space into it instead of toggling a row.
    // 日本語
    // カスタム ID 欄 → 検索欄 → 先頭行の移動が、すべて 1 回の読み込みで届く。ハンドラを準備した描画から読むと、
    // Space はまだカスタム ID 欄を見ていて、行を切り替える代わりに空白を入力してしまう。
    await pressBatched([DOWN, DOWN, SPACE]);
    expect(recommendedRow('deepseek-v4-pro')).toContain(ICON.CIRCLE_EMPTY);
  });

  // 【補足】同じ読み込みの矢印で移動した先の行（flash）が Space で切り替わること。
  it('toggles the row an arrow of the same read moved to', async () => {
    await runToRecommendedList();
    await pressBatched([DOWN, SPACE]);
    expect(recommendedRow('deepseek-v4-pro')).toContain(ICON.RADIO_FILLED);
    expect(recommendedRow('deepseek-flash')).toContain(ICON.CIRCLE_EMPTY);
  });

  // 【補足】Tab 1 回で移る検索欄に入力すると、推奨一覧が絞り込まれること。
  it('filters the recommended list from the search field one Tab away', async () => {
    await runToModelsStep();
    await press('tab'); // custom-ID input → search field （カスタム ID 入力欄から検索欄へ）
    await typeText('flash');
    expect(screen.queryByText(/^deepseek-v4-pro(\s|$)/)).toBeNull();
    expect(recommendedRow('deepseek-flash')).toContain(ICON.RADIO_FILLED);
  });

  // 【補足】検索欄で Ctrl+C を押すとクエリが消え、一覧全体が再表示されること。
  it('clears the search query on Ctrl+C and paints the whole list again', async () => {
    await runToModelsStep();
    await press('tab'); // custom-ID input → search field （カスタム ID 入力欄から検索欄へ）
    await typeText('flash');
    expect(screen.queryByText(/^deepseek-v4-pro(\s|$)/)).toBeNull();
    await press('c', { ctrl: true, sequence: '\x03' });
    // The empty active field paints its placeholder under the caret cell.
    // 空になったアクティブな入力欄は、キャレットのセルの下にプレースホルダーを描く。
    expect(
      screen.getByText((_, element) => element?.textContent === '> search'),
    ).toBeTruthy();
    expect(recommendedRow('deepseek-v4-pro')).toContain(ICON.RADIO_FILLED);
    expect(recommendedRow('deepseek-flash')).toContain(ICON.RADIO_FILLED);
  });

  // 【補足】スクリーンリーダー向けの印（caret-active/inactive-<位置>）が、実際にフォーカスのある入力欄とキャレット位置を示し、
  // フォーカス移動で入力値が変わらないこと。
  it('marks the real ASCII caret and Models custom/search focus without changing field values', async () => {
    await runToModelsStep();
    await typeText('abc');
    await press('left');
    const fields = () => [...document.querySelectorAll('[data-field-text]')];
    expect(
      fields()[0].querySelector(
        '[data-screen-reader-id="screen-reader-caret-active-2"]',
      ),
    ).not.toBeNull();
    expect(
      fields()[1].querySelector(
        '[data-screen-reader-id="screen-reader-caret-inactive-0"]',
      ),
    ).not.toBeNull();
    await press('tab');
    expect(
      fields()[0].querySelector(
        '[data-screen-reader-id="screen-reader-caret-inactive-2"]',
      ),
    ).not.toBeNull();
    expect(
      fields()[1].querySelector(
        '[data-screen-reader-id="screen-reader-caret-active-0"]',
      ),
    ).not.toBeNull();
    expect(fields()[0].textContent).toBe('abc');
  });

  // 【補足】詳細設定の切り替え行で、スクリーンリーダー向けの印が実際のフォーカスと on/off 状態を反映すること。
  // `!` はここでも非 null アサーション（要素が必ず見つかる前提）。
  it('marks the actual advanced toggle focus and boolean state', async () => {
    renderDialog();
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('return'); // main: Custom Provider → protocol （メイン: Custom Provider から protocol へ）
    await press('return'); // protocol → API selection （protocol から API 選択へ）
    await press('return'); // API → base URL （API から base URL へ）
    await typeText('https://api.example.com/v1');
    await press('return'); // base URL → API key （base URL から API キーへ）
    await typeText('sk-test');
    await press('return'); // API key → models （API キーから models へ）
    await typeText('test-model');
    await press('return'); // models → advanced config （models から詳細設定へ）
    expect(
      screen.getByText(/Optional: configure advanced generation settings/),
    ).toBeTruthy();
    const focused = () =>
      document.querySelector(
        '[data-screen-reader-id^="screen-reader-auth-toggle-focused-"]',
      )!;
    expect(focused().textContent).toContain('Enable thinking');
    const before = focused().getAttribute('data-screen-reader-id');
    await press('space');
    expect(focused().getAttribute('data-screen-reader-id')).not.toBe(before);
    expect(focused().textContent).toContain('Enable thinking');
    await press('down');
    expect(focused().textContent).toContain('Enable modality');
  });

  // 【補足】カスタムモデル ID 欄で Ctrl+C を押すと、送信せずに値だけがクリアされること。
  it('clears the custom-model-ID field on Ctrl+C before the step submits', async () => {
    await runToModelsStep();
    await typeText('my-model');
    expect(document.body.textContent).toContain('my-model');
    await press('c', { ctrl: true, sequence: '\x03' });
    expect(document.body.textContent).not.toContain('my-model');
    // The field stays editable: the clear is an edit, not a submit.
    // 入力欄は編集可能なまま: クリアは編集であって送信ではない。
    await typeText('next-model');
    expect(document.body.textContent).toContain('next-model');
  });
});

// 【補足】ウィザードの枠が自然な高さを保ち、領域（region）の高さに合わせて一覧の窓や付随表示を削る挙動のテスト群。
describe('the wizard frame keeps its natural height', () => {
  beforeEach(() => {
    mocks.state.inputHandlers.length = 0;
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.pasteHandlers.length = 0;
  });

  it('stays unshrinkable for the list-carrying wizard while the static summary sheds rows', () => {
    // The wizard's radio lists window from the region budget, so the frame
    // fits the region by construction and never needs to shed rows (F5-1:
    // the shrink opt-in is the static bodies'). The static no-config summary
    // keeps `shrinkable` so a short region sheds its blank rows the way ink
    // does.
    // 日本語
    // ウィザードのラジオ一覧は領域の予算から窓を決めるので、枠は構造上領域に収まり、行を削る必要はない
    // （F5-1: 縮小を許可するのは静的な本文の方）。設定のない場合の静的な要約は `shrinkable` を保ち、
    // ink 版と同じく、短い領域では空行を削る。
    // 【補足】config を渡さない描画が「静的な要約」側。data-flex-shrink が 0（縮まない）/ 1（縮む）かで判定する。
    const wizard = render(
      <OpenTuiAuthDialog
        config={createMockConfig()}
        settings={createMockSettings()}
        onClose={() => {}}
        notify={() => {}}
      />,
    );
    expect(
      wizard.container.firstElementChild?.getAttribute('data-flex-shrink'),
    ).toBe('0');
    wizard.unmount();

    const summary = render(
      <OpenTuiAuthDialog
        settings={createMockSettings()}
        onClose={() => {}}
        notify={() => {}}
      />,
    );
    expect(
      summary.container.firstElementChild?.getAttribute('data-flex-shrink'),
    ).toBe('1');
  });

  it('windows the provider sub-menu from the region, so Enter only opens a painted provider', async () => {
    // Region 13: the main view's chrome (shell 6, the clipped rule and the
    // terms runs 5) leaves two rows, so one main row paints and the window
    // follows the cursor; the sub-menu's chrome (shell 6, hint 2) leaves
    // five rows, so two of the nine providers paint. Without the window all
    // nine paint into a region that clips them, and Enter commits whichever
    // row the cursor names.
    // 日本語
    // 領域 13: メイン画面の chrome（シェル 6、切り詰めた区切り線と利用規約の文 5）を払うと 2 行が残るので、
    // メインの行は 1 行描かれ、窓はカーソルに追従する。サブメニューの chrome（シェル 6、ヒント 2）では 5 行残るので、
    // 9 つのプロバイダーのうち 2 つが描かれる。窓がないと 9 つ全部が領域に描かれて切り詰められ、
    // Enter はカーソルが指す（見えていないかもしれない）行を確定してしまう。
    renderDialog({ availableTerminalHeight: 13 });
    await press('down');
    await press('down');
    await press('down'); // main: THIRD_PARTY_PROVIDERS （メイン: THIRD_PARTY_PROVIDERS を選ぶ）
    await press('return'); // → thirdparty-select （サードパーティ選択へ）
    expect(screen.getByText('DeepSeek API Key')).toBeTruthy();
    expect(screen.getByText('Grok (xAI) API Key')).toBeTruthy();
    expect(screen.queryByText('MiniMax API Key')).toBeNull();

    // The window follows the cursor: two downs put MiniMax's row on and
    // DeepSeek's off, and Enter commits the painted MiniMax row.
    // 日本語
    // 窓はカーソルに追従する: ↓ 2 回で MiniMax の行が表示され DeepSeek の行が消え、Enter は描画された MiniMax の行を確定する。
    await press('down');
    await press('down');
    expect(screen.getByText('MiniMax API Key')).toBeTruthy();
    expect(screen.queryByText('DeepSeek API Key')).toBeNull();
    await press('return');
    expect(screen.getByText(/MiniMax API Key · Step 1\//)).toBeTruthy();
  });

  it('sheds the rule and terms block before the main list loses its last row', async () => {
    // The main chrome is eleven rows at this width. A thirteen-row region
    // pays it and paints one item with the terms block; a twelve-row one
    // leaves the full chrome a one-row budget and floor((1 + 1) / 3) = 0
    // items — the first-run wizard would refuse every key while Esc, armed
    // with the must-connect error, refuses to close. The rule and the terms
    // block shed instead: six chrome rows leave the list two items, and the
    // wizard stays usable.
    // 日本語
    // この幅ではメインの chrome は 11 行。13 行の領域ならそれを払って利用規約付きで 1 項目を描ける。12 行では、
    // 完全な chrome を払うと予算は 1 行になり、floor((1 + 1) / 3) = 0 項目になる。そうなると初回起動のウィザードは
    // すべてのキーを拒否し、しかも「接続が必要」のエラーで Esc も閉じるのを拒否する（完全に詰む）。
    // そこで区切り線と利用規約を代わりに削る: chrome 6 行で一覧に 2 項目が残り、ウィザードは使えるままになる。
    const { rerenderAt } = renderDialog({ availableTerminalHeight: 13 });
    expect(screen.getByText(/Terms of Services/)).toBeTruthy();
    expect(screen.getByText('Qwen Account with Subscription')).toBeTruthy();

    rerenderAt(12);
    expect(screen.queryByText(/Terms of Services/)).toBeNull();
    expect(screen.getByText('Qwen Account with Subscription')).toBeTruthy();
    expect(screen.getByText('QwenCloud')).toBeTruthy();

    await press('down');
    await press('down');
    await press('down'); // main: THIRD_PARTY_PROVIDERS — a painted row （メイン: THIRD_PARTY_PROVIDERS。描画されている行）
    await press('return');
    expect(screen.getByText('Third-party Providers · Provider')).toBeTruthy();
  });

  it('sheds the main list margin row before the list loses its last row', async () => {
    // With the rule and terms block shed, the shell's six chrome rows leave
    // a seven-row region a one-row budget — less than an item's three-row
    // stride — so the list's own margin row sheds too and one provider row
    // paints: the frame is exactly the region's seven rows, and Enter opens
    // the painted row.
    // 日本語
    // 区切り線と利用規約を削った後も、シェルの chrome 6 行を払うと 7 行の領域では予算が 1 行になり、
    // 1 項目に必要な 3 行に足りない。そこで一覧自身の余白行も削り、プロバイダー 1 行を描く:
    // 枠はちょうど領域の 7 行になり、Enter は描画された行を開く。
    const { onClose } = renderDialog({ availableTerminalHeight: 7 });
    expect(screen.getByText('Connect a Provider')).toBeTruthy();
    expect(screen.getByText('Qwen Account with Subscription')).toBeTruthy();
    expect(screen.queryByText('QwenCloud')).toBeNull();

    await press('return');
    expect(screen.getByText('Waiting for sign-in…')).toBeTruthy();

    await pressEsc(); // a sub-view's Esc is goBack, unchanged （サブビューの Esc は従来どおり goBack（1 つ戻る））
    expect(screen.getByText('Connect a Provider')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('refuses the main-menu keys when even the shed chrome pays zero rows, and Esc closes the dead view', async () => {
    // With the rule, the terms block and the list's margin row shed, the
    // main chrome is five rows, so a six-row region leaves a one-row budget
    // — less than an item's three-row stride. No row paints, and the arrows
    // and Enter must not address one: the view does not move. Esc must still
    // leave: arming the must-connect error over a list that cannot paint
    // would wedge the dialog shut, since the armed error then swallows every
    // later Esc.
    // 日本語
    // 区切り線・利用規約・一覧の余白行をすべて削っても、メインの chrome は 5 行なので、6 行の領域では予算が 1 行で、
    // 1 項目の 3 行に足りない。どの行も描かれないので、矢印や Enter がそれを指してはならない（画面は動かない）。
    // それでも Esc では抜けられなければならない: 描けない一覧の上に「接続が必要」のエラーを出すと、
    // そのエラーが以後の Esc をすべて飲み込み、ダイアログが閉じられなくなるため。
    const { onClose } = renderDialog({ availableTerminalHeight: 6 });
    expect(screen.getByText('Connect a Provider')).toBeTruthy();
    expect(screen.queryByText('QwenCloud')).toBeNull();
    expect(screen.queryByText('Alibaba ModelStudio')).toBeNull();
    expect(screen.queryByText('Third-party Providers')).toBeNull();

    await press('down');
    await press('return');

    expect(screen.getByText('Connect a Provider')).toBeTruthy();
    expect(screen.queryByText('Third-party Providers · Provider')).toBeNull();

    const consumed = await pressEsc();
    expect(consumed).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('charges the Shell title the rows it wraps into at a narrow width', async () => {
    // At a 38-column terminal the 32-column sub-menu title wraps to two
    // rows, so the measured shell chrome is seven, not the flat six: a
    // fourteen-row region pays one provider row (a row's stride is three),
    // where the flat count paid two — and the unshrinkable frame grew a row
    // past the region.
    // 日本語
    // 38 桁の端末では 32 桁のサブメニューのタイトルが 2 行に折り返すので、測定したシェルの chrome は固定の 6 ではなく 7。
    // 14 行の領域ではプロバイダー行を 1 行（1 行あたり 3 行）払う。固定で数えていた頃は 2 行払ってしまい、
    // 縮められない枠が領域より 1 行はみ出していた。
    mocks.state.width = 38;
    renderDialog({ availableTerminalHeight: 14 });
    await press('down');
    await press('down');
    await press('down'); // main: THIRD_PARTY_PROVIDERS （メイン: THIRD_PARTY_PROVIDERS を選ぶ）
    await press('return'); // → thirdparty-select （サードパーティ選択へ）
    expect(screen.getByText('Third-party Providers · Provider')).toBeTruthy();
    expect(screen.getByText('DeepSeek API Key')).toBeTruthy();
    expect(screen.queryByText('Grok (xAI) API Key')).toBeNull();
  });

  it('refuses the sub-menu keys when the region pays zero provider rows', async () => {
    // Navigated at region 13 and then shrunk past the sub-menu's chrome:
    // region 9 leaves one row — less than a provider row's three — so
    // nothing paints, and the arrows and Enter address nothing.
    // 日本語
    // 領域 13 で移動した後、サブメニューの chrome より小さく縮める: 領域 9 では 1 行しか残らず、
    // プロバイダー行の 3 行に足りないので何も描かれず、矢印も Enter も何も指さない。
    const { rerenderAt } = renderDialog({ availableTerminalHeight: 13 });
    await press('down');
    await press('down');
    await press('down');
    await press('return'); // → thirdparty-select （サードパーティ選択へ）
    expect(screen.getByText('DeepSeek API Key')).toBeTruthy();

    rerenderAt(9);
    expect(screen.queryByText('DeepSeek API Key')).toBeNull();
    await press('down');
    await press('return');
    // Still on the sub-menu: no provider setup opened.
    // まだサブメニューにいる: プロバイダー設定は開いていない。
    expect(screen.getByText('Third-party Providers · Provider')).toBeTruthy();
    expect(screen.queryByText(/Step 1\//)).toBeNull();
  });
});

// 【補足】API 種別（wire API: Chat Completions / Responses）選択ステップで、同じ読み込みの ↓ と Enter が
// 移動後の選択肢で確定されるかのテスト（#207）。
describe('wire-API step cursor out of one read (#207)', () => {
  beforeEach(() => {
    mocks.state.inputHandlers.length = 0;
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.pasteHandlers.length = 0;
    core.applyProviderInstallPlan.mockReset().mockResolvedValue(undefined);
    core.logAuth.mockReset();
  });

  it('saves the wire API the arrow of the same read moved to', async () => {
    renderDialog();
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('return'); // main: CUSTOM_PROVIDER → protocol （メイン: CUSTOM_PROVIDER から protocol へ）
    await press('return'); // protocol: OpenAI-compatible → API selection （protocol: OpenAI 互換から API 選択へ）
    // ↓ and Enter out of one stdin read. Read from the render that armed the
    // handler, the Enter still saw Chat Completions and saved the wrong wire.
    // 日本語
    // ↓ と Enter が 1 回の stdin 読み込みで届く。ハンドラを準備した描画から読むと、Enter はまだ Chat Completions を見ていて、
    // 間違った通信方式を保存していた。
    const handler = lastKeyboardHandler();
    await act(async () => {
      handler(baseKeyEvent({ name: 'down', sequence: '\x1b[B' }));
      handler(baseKeyEvent({ name: 'return', sequence: '\r' }));
    });
    await typeText('https://api.example.com/v1');
    await press('return'); // baseUrl → apiKey （baseUrl から apiKey へ）
    await typeText('sk-test');
    await press('return'); // apiKey → models （apiKey から models へ）
    await typeText('responses-model');
    await press('return'); // models → advancedConfig （models から advancedConfig へ）
    await press('return'); // advancedConfig → review （advancedConfig から review へ）
    await press('return'); // save （保存する）
    await vi.waitFor(() => {
      expect(core.applyProviderInstallPlan).toHaveBeenCalledTimes(1);
    });
    expect(core.applyProviderInstallPlan).toHaveBeenCalledWith(
      expect.objectContaining({ authType: AuthType.USE_OPENAI_RESPONSES }),
      expect.anything(),
    );
  });
});

// 【補足】本物のサブスクリプション（Qwen アカウントの契約）画面のテスト群。useSubscription は偽物だが、画面側は本物。
// beforeEach で環境変数を固定し（DEV を消して開発用の偽画面を出さない、OAuth の URL を設定）、
// 偽の subscription の状態を初期化する。vi.stubEnv で変えた環境変数は afterEach の unstubAllEnvs で元に戻る。
describe('real subscription entry', () => {
  beforeEach(() => {
    mocks.state.inputHandlers.length = 0;
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.pasteHandlers.length = 0;
    mocks.state.width = 100;
    vi.clearAllMocks();
    vi.stubEnv('DEV', false);
    delete process.env['DEV'];
    vi.stubEnv('QWEN_OAUTH_BASE_URL', 'https://auth.qwen.ai');
    subscription.state = { status: 'waiting' };
    subscription.canCheckAgain = false;
    subscription.checking = false;
    subscription.connecting = false;
    subscription.connectionError = undefined;
    subscription.modelSelectionRequired = false;
  });
  afterEach(() => vi.unstubAllEnvs());

  // 【補足】メニューからサブスクリプション画面を開くと、本物の認証 URL（ブラウザで開くデバイス認証の URL）が表示され、
  // 開発用のモック表示は出ず、この時点では認証の再初期化を行わないこと。
  it('opens the real view from the menu and exposes the real URL', async () => {
    const { config } = renderDialog();
    await press('return');
    expect(screen.getByText('Waiting for sign-in…')).toBeTruthy();
    expect(document.body.textContent).toContain(
      'user_code=REAL-CODE&client=cli',
    );
    expect(document.body.textContent).not.toContain('Local Mock');
    expect(config.refreshAuth).not.toHaveBeenCalled();
    await pressEsc();
    expect(screen.getByText('Connect a Provider')).toBeTruthy();
  });

  // 【補足】待機中のスピナーがタイマーでアニメーションし、パネルを閉じるとタイマーが残らない（リークしない）こと。
  it('animates the waiting indicator and stops it when the panel closes', async () => {
    vi.useFakeTimers();
    renderDialog();
    try {
      await press('return');
      const waiting = screen.getByText('Waiting for sign-in…');
      expect(waiting.textContent).toContain(SPINNER_FRAMES[0]);
      expect(
        screen
          .getByText("If the browser didn't open, visit:")
          .getAttribute('data-fg'),
      ).toBe(C.dim);
      expect(
        screen
          .getByText('c to copy link · Esc to cancel')
          .getAttribute('data-fg'),
      ).toBe(C.dim);
      act(() => vi.advanceTimersByTime(SPINNER_INTERVAL_MS));
      expect(waiting.textContent).toContain(SPINNER_FRAMES[1]);
      await pressEsc();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  // 【補足】スクリーンリーダーモードでは、読み上げ領域の待機行がスピナーの更新で変化しない（毎回読み上げられない）こと。
  // タイマー自体も起動しない（getTimerCount が 0）。
  it('keeps the screen-reader waiting row byte-identical across spinner ticks', async () => {
    vi.useFakeTimers();
    const config = createMockConfig();
    config.getScreenReader = () => true;
    render(
      <OpenTuiAuthDialog
        config={config}
        settings={createMockSettings()}
        onClose={vi.fn()}
      />,
    );
    try {
      await press('return');
      const waiting = document.querySelector(
        '[data-screen-reader-id="screen-reader-live-auth-waiting"]',
      );
      expect(waiting?.textContent).toBe('Waiting for sign-in\u2026');
      const first = waiting!.textContent;
      for (let tick = 0; tick < 3; tick++) {
        act(() => vi.advanceTimersByTime(SPINNER_INTERVAL_MS));
        expect(waiting!.textContent).toBe(first);
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  // 【補足】プラン購入が必要な状態（purchase-required）では、プラン表示（View Plans）とプロバイダー切り替えを提示し、
  // 切り替えるとサインアウトせずにサブスクリプション処理を中断（cancel）して完全なプロバイダーメニューに戻ること。
  it('opens plans and switches to the complete provider menu without signing out', async () => {
    subscription.state = { status: 'purchase-required', plan: 'Free' };
    renderDialog();
    await press('return');
    expect(document.body.textContent).toContain('real@example.com');
    expect(screen.queryByText('Retry Connection')).toBeNull();
    expect(screen.queryByText('Sign out')).toBeNull();
    await press('return');
    expect(subscription.openPlans).toHaveBeenCalledTimes(1);
    await press('down');
    await press('return');
    expect(subscription.cancel).toHaveBeenCalledOnce();
    expect(screen.getByText('Connect a Provider')).toBeTruthy();
    expect(screen.getByText('QwenCloud')).toBeTruthy();
    expect(screen.getByText('Alibaba ModelStudio')).toBeTruthy();
    expect(screen.getByText('Third-party Providers')).toBeTruthy();
    expect(screen.getByText('Custom Provider')).toBeTruthy();
  });

  // 【補足】自動の待機時間が過ぎて再確認できるようになったら（canCheckAgain）、プラン系の操作の代わりに Retry Connection を出すこと。
  it('replaces plans with Retry Connection after the automatic wait', async () => {
    subscription.state = { status: 'purchase-required', plan: 'Free' };
    subscription.canCheckAgain = true;
    renderDialog();
    await press('return');
    expect(screen.queryByText('View Plans')).toBeNull();
    expect(screen.queryByText('Switch Provider')).toBeNull();
    expect(screen.queryByText('Sign out')).toBeNull();
    expect(screen.getByText('Retry Connection')).toBeTruthy();
    await press('return');
    expect(subscription.checkAgain).toHaveBeenCalledTimes(1);
  });

  // 【補足】「別のアカウントを使う」を選ぶと、サブスクリプション画面のまま switchAccount が呼ばれること。
  it.each([false, true])(
    'switches accounts without leaving the subscription view (canCheckAgain=%s)',
    async (canCheckAgain) => {
      subscription.state = { status: 'purchase-required', plan: 'Free' };
      subscription.canCheckAgain = canCheckAgain;
      renderDialog();
      await press('return');
      for (let index = 0; index < (canCheckAgain ? 1 : 2); index++)
        await press('down');
      expect(screen.getByText('Use another account')).toBeTruthy();
      await press('return');
      expect(subscription.switchAccount).toHaveBeenCalledOnce();
      expect(subscription.cancel).not.toHaveBeenCalled();
      expect(screen.queryByText('Connect a Provider')).toBeNull();
    },
  );

  // 【補足】OAuth の URL 環境変数がなくても、サブスクリプション項目は表示されること（開発用エントリ）。
  it('shows the development entry before configuring OAuth', () => {
    delete process.env['QWEN_OAUTH_BASE_URL'];
    renderDialog();
    expect(screen.getByText('Qwen Account with Subscription')).toBeTruthy();
  });

  // 【補足】契約が有効（ready）なら、追加の Connect 操作なしにモデル読み込み（有効化待ち）に進むこと。
  it('waits for activation without a second Connect step', async () => {
    subscription.state = { status: 'ready', plan: 'Pro' };
    renderDialog();
    await press('return');
    expect(document.body.textContent).toContain(
      'Loading models from provider…',
    );
    expect(screen.queryByText('Connect')).toBeNull();
    expect(screen.queryByText('Sign out')).toBeNull();
  });

  // 【補足】選択済みモデルが使えなくなっている場合は、画面内でモデルを選ばせず、/model を案内して入力欄に戻す（Esc で閉じる）こと。
  it('returns to input for /model instead of offering inline model choices', async () => {
    subscription.state = { status: 'ready', plan: 'Pro' };
    subscription.connectionError =
      'The selected model, removed, is no longer available. Run /model to choose another model.';
    subscription.modelSelectionRequired = true;
    const { onClose } = renderDialog();
    await press('return');
    expect(document.body.textContent).toContain('Run /model');
    expect(screen.queryByText('Retry')).toBeNull();
    await pressEsc();
    expect(onClose).toHaveBeenCalledOnce();
    expect(subscription.connect).not.toHaveBeenCalled();
  });

  // 【補足】有効化に失敗した場合だけ Retry を出し、Esc で中断するとメインメニューに戻ること。
  it('offers activation Retry only after failure and preserves cancellation', async () => {
    subscription.state = { status: 'ready', plan: 'Pro' };
    subscription.connectionError = '';
    renderDialog();
    await press('return');
    expect(screen.getByText('Retry')).toBeTruthy();
    expect(screen.queryByText('Connect')).toBeNull();
    expect(screen.queryByText('Loading models from provider…')).toBeNull();
    await press('return');
    expect(subscription.connect).toHaveBeenCalledOnce();
    await pressEsc();
    expect(screen.getByText('Connect a Provider')).toBeTruthy();
    expect(screen.queryByText('Retry')).toBeNull();
  });

  // 【補足】タイムアウト表示から任意のキーで戻ると、サインアウトせず中断（cancel）してメインメニューに戻ること。
  it('returns from the timeout message without signing out', async () => {
    subscription.state = {
      status: 'timeout',
      message: 'Authentication timed out.',
    };
    renderDialog();
    await press('return');
    expect(screen.getByText('Authentication timed out.')).toBeTruthy();
    await press('x');
    expect(screen.getByText('Connect a Provider')).toBeTruthy();
    expect(subscription.cancel).toHaveBeenCalledTimes(1);
  });

  // 【補足】最初の契約照会が失敗した場合は、「任意のキーで戻る」ではなく画面を開いたまま再試行（Retry Connection）を提示すること。
  it('keeps a first membership query failure open and retries the query', async () => {
    subscription.state = {
      status: 'query-error',
      message: 'Subscription query failed.',
    };
    renderDialog();
    await press('return');
    expect(screen.getByText('Subscription query failed.')).toBeTruthy();
    expect(
      screen.queryByText(
        'Press any key to return to authentication type selection.',
      ),
    ).toBeNull();
    await press('x');
    expect(screen.getByText('Retry Connection')).toBeTruthy();
    await press('return');
    expect(subscription.checkAgain).toHaveBeenCalledTimes(1);
    expect(subscription.cancel).not.toHaveBeenCalled();
  });
});
