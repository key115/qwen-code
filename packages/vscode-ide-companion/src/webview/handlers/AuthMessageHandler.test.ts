/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: AuthMessageHandler（handlers/AuthMessageHandler.ts）の単体テスト。
// このハンドラーは Webview（チャット画面）からの 'auth' メッセージを受けて、VS Code の QuickPick（選択リスト）と
// InputBox（入力欄）で「どの LLM プロバイダーに、どの URL・API キー・モデルで接続するか」を対話的に聞き出し、
// 集めた値を authInteractiveHandler（実体は providers/WebViewProvider.ts の処理。設定保存と再接続を行う）へ渡す。
// 'logout' / 'upgrade' は Qwen サブスクリプション操作（native-subscription-auth.ts）へ委譲する。
// 【補足】テストの基本パターン:
//   - showQuickPick / showInputBox をモックし、mockResolvedValueOnce で「ユーザーが順に何を選び・入力したか」を台本化する
//     （undefined を返す = ユーザーが Esc でキャンセルした）
//   - 結果として authInteractiveHandler に何が渡ったか、Webview に何（authCancelled / authError）が送られたかを検証する
// vi.hoisted() を使うのは、巻き上げられる vi.mock() のファクトリーからモック関数を参照するため。
const { mockShowInputBox, mockShowQuickPick } = vi.hoisted(() => ({
  mockShowInputBox: vi.fn(),
  mockShowQuickPick: vi.fn(),
}));

// 【補足】QuickPickItemKind.Separator は QuickPick のグループ見出し（選択不可の区切り）を表す列挙値。
// 本物の値とは無関係にテスト用の数値（-1）を割り当て、後のテストで kind === -1 の項目を見出しとして抽出する。
vi.mock('vscode', () => ({
  window: {
    showQuickPick: mockShowQuickPick,
    showInputBox: mockShowInputBox,
  },
  QuickPickItemKind: {
    Separator: -1,
    Default: 0,
  },
}));

import { AuthMessageHandler } from './AuthMessageHandler.js';

// 【補足】AuthMessageHandler のコンストラクタ引数のうち、テストで意味を持つのは最後の sendToWebView
// （Webview への返信関数）だけなので、他は `{} as never` や null で埋めている。
describe('AuthMessageHandler', () => {
  // 【補足】resetAllMocks で呼び出し履歴だけでなく mockResolvedValue 等の設定も消し、テスト間の台本の持ち越しを防ぐ。
  beforeEach(() => {
    vi.resetAllMocks();
  });

  // 【補足】'logout' / 'upgrade' メッセージは QuickPick を出さず、サブスクリプション用ハンドラーに
  // そのアクション名を渡して直接処理させることを検証する（2 つのアクションを it.each で同じテストに通す）。
  it.each(['logout', 'upgrade'] as const)(
    'routes %s directly to the native subscription action',
    async (action) => {
      const handler = new AuthMessageHandler(
        {} as never,
        {} as never,
        null,
        vi.fn(),
      );
      const subscription = vi.fn(async () => undefined);
      handler.setSubscriptionAuthHandler(subscription);
      expect(handler.canHandle(action)).toBe(true);
      await handler.handle({ type: action });
      expect(subscription).toHaveBeenCalledWith(action);
      expect(mockShowQuickPick).not.toHaveBeenCalled();
    },
  );

  // 【補足】subscriptionEnabled=true のとき、プロバイダー選択リストの先頭に
  // 「Qwen Account with Subscription」が説明文付きで出ることを検証する（ユーザーが閉じた想定で undefined を返す）。
  it('lists Qwen Account with Subscription first in the native provider picker', async () => {
    mockShowQuickPick.mockResolvedValue(undefined);
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      vi.fn(),
    );
    await handler.handle({ type: 'auth', data: { subscriptionEnabled: true } });
    const items = mockShowQuickPick.mock.calls[0]![0];
    expect(items[0]).toMatchObject({
      label: 'Qwen Account with Subscription',
      detail: 'Unlock Qwen Code + Agent with Plus/Pro Plan at chat.qwen.ai',
    });
  });

  // 【補足】先頭のサブスクリプション項目を選んだ場合、以降の API キー入力（InputBox）や通常の認証処理
  // （authInteractiveHandler）には進まず、サブスクリプション用ハンドラーが 1 回だけ呼ばれることを検証する。
  // また Webview 側へ 'qwenSubscriptionAuth' を送り返して Webview に処理させる形にはならず、
  // 拡張側（VS Code ネイティブ）で OAuth を完結させること（テスト名の "native" の意味）も確認している。
  // 【補足】mockImplementationOnce で、渡された選択肢の中から該当ラベルの項目を探して返す＝ユーザーがそれを選んだ動作を再現。
  it('keeps subscription OAuth native after the first-row selection', async () => {
    mockShowQuickPick.mockImplementationOnce(async (items) =>
      items.find(
        (item: { label: string }) =>
          item.label === 'Qwen Account with Subscription',
      ),
    );
    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );
    const authInteractiveHandler = vi.fn();
    handler.setAuthInteractiveHandler(authInteractiveHandler);
    const subscriptionAuthHandler = vi.fn(async () => undefined);
    handler.setSubscriptionAuthHandler(subscriptionAuthHandler);
    await handler.handle({ type: 'auth', data: { subscriptionEnabled: true } });
    expect(mockShowQuickPick).toHaveBeenCalledTimes(1);
    expect(mockShowInputBox).not.toHaveBeenCalled();
    expect(authInteractiveHandler).not.toHaveBeenCalled();
    expect(subscriptionAuthHandler).toHaveBeenCalledOnce();
    expect(sendToWebView).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'qwenSubscriptionAuth' }),
    );
  });

  // 【補足】subscriptionEnabled=false（デーモンがサブスクリプション機能を持たない）なら、その項目自体を出さないこと。
  it('keeps the subscription entry absent when capability is disabled', async () => {
    mockShowQuickPick.mockResolvedValue(undefined);
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      vi.fn(),
    );
    await handler.handle({
      type: 'auth',
      data: { subscriptionEnabled: false },
    });
    expect(mockShowQuickPick.mock.calls[0]![0]).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: 'Qwen Account with Subscription' }),
      ]),
    );
  });

  // 【補足】最初のプロバイダー選択を閉じたら Webview に authCancelled を送ることを検証する。
  // Webview は「接続中…」表示をこれで解除する。送らないと画面が待ち状態のまま固まる。
  // ignoreFocusOut: true（他の場所をクリックしてもピッカーが閉じない設定）が指定されていることも確認する。
  it('sends authCancelled when the provider picker is dismissed', async () => {
    mockShowQuickPick.mockResolvedValue(undefined);
    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );

    await handler.handle({ type: 'auth' });

    expect(mockShowQuickPick).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ ignoreFocusOut: true }),
    );
    expect(sendToWebView).toHaveBeenCalledWith({ type: 'authCancelled' });
  });

  // 【補足】フローの途中（API キー入力）でキャンセルした場合も authCancelled が送られることを検証する。
  // coding-plan（Alibaba Cloud の Coding Plan）は Base URL を地域から選ぶ方式なので QuickPick が 2 回ある。
  it('sends authCancelled when the api key input is dismissed mid-flow', async () => {
    // First pick: select provider (coding-plan)
    // Second pick: select base URL region
    // 1 回目の選択: プロバイダー（coding-plan）を選ぶ
    // 2 回目の選択: Base URL の地域を選ぶ
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'coding-plan' })
      .mockResolvedValueOnce({
        value: 'https://coding.dashscope.aliyuncs.com/v1',
      });
    // API key input: user cancels
    // API キー入力: ユーザーがキャンセルする
    mockShowInputBox.mockResolvedValue(undefined);

    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );

    await handler.handle({ type: 'auth' });

    expect(mockShowInputBox).toHaveBeenCalledWith(
      expect.objectContaining({ ignoreFocusOut: true }),
    );
    expect(sendToWebView).toHaveBeenCalledWith({ type: 'authCancelled' });
  });

  // 【補足】Base URL が固定（文字列 1 つ）のサードパーティプロバイダー（DeepSeek）では、Base URL 選択を飛ばし、
  // API キーとカンマ区切りのモデル ID を入力すると authInteractiveHandler に正しい値が渡ることを検証する。
  // モデル ID は "a, b" → ['a', 'b'] のように分割・空白除去されること。
  it('drives a fixed-baseUrl third-party provider through to authInteractiveHandler', async () => {
    // Provider pick → DeepSeek (fixed baseUrl, models step shown)
    // プロバイダー選択 → DeepSeek（Base URL は固定、モデル入力のステップは表示される）
    mockShowQuickPick.mockResolvedValueOnce({ value: 'deepseek' });
    // API key input + comma-separated model IDs
    // API キー入力 + カンマ区切りのモデル ID
    mockShowInputBox
      .mockResolvedValueOnce('sk-deepseek')
      .mockResolvedValueOnce('deepseek-v4-flash, deepseek-v4-pro');

    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );
    const authInteractiveHandler = vi.fn().mockResolvedValue(undefined);
    handler.setAuthInteractiveHandler(authInteractiveHandler);

    await handler.handle({ type: 'auth' });

    // No base URL picker should have been shown (DeepSeek baseUrl is a string)
    // Base URL のピッカーは表示されていないはず（DeepSeek の baseUrl は文字列のため）
    expect(mockShowQuickPick).toHaveBeenCalledTimes(1);
    expect(authInteractiveHandler).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'deepseek' }),
      expect.objectContaining({
        baseUrl: 'https://api.deepseek.com',
        apiKey: 'sk-deepseek',
        modelIds: ['deepseek-v4-flash', 'deepseek-v4-pro'],
      }),
    );
    expect(sendToWebView).not.toHaveBeenCalledWith({ type: 'authCancelled' });
  });

  // 【補足】プロバイダー定義の validateApiKey（キー形式の検査）が不合格を返したら、authError を Webview に送って
  // 中断し、authInteractiveHandler（設定保存）には進まないことを検証する。
  it('sends authError and aborts when validateApiKey rejects the key', async () => {
    // coding-plan validateApiKey requires keys starting with sk-sp-
    // coding-plan の validateApiKey は sk-sp- で始まるキーを要求する
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'coding-plan' })
      .mockResolvedValueOnce({
        value: 'https://coding.dashscope.aliyuncs.com/v1',
      });
    mockShowInputBox.mockResolvedValueOnce('not-a-coding-plan-key');

    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );
    const authInteractiveHandler = vi.fn().mockResolvedValue(undefined);
    handler.setAuthInteractiveHandler(authInteractiveHandler);

    await handler.handle({ type: 'auth' });

    expect(sendToWebView).toHaveBeenCalledWith({
      type: 'authError',
      data: { message: expect.stringContaining('Coding Plan') },
    });
    expect(authInteractiveHandler).not.toHaveBeenCalled();
  });

  // 【補足】baseUrl が BaseUrlOption の配列（地域ごとの候補）で定義されたプロバイダーでは、
  // 2 回目の QuickPick として Base URL の選択肢（中国 / シンガポール国際版）が出ることを検証する。
  it('shows a baseUrl picker for providers with BaseUrlOption arrays', async () => {
    // coding-plan has baseUrl: BaseUrlOption[] (China / Singapore)
    // coding-plan の baseUrl は BaseUrlOption[]（中国 / シンガポール）
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'coding-plan' })
      .mockResolvedValueOnce({
        value: 'https://coding-intl.dashscope.aliyuncs.com/v1',
      });
    // User cancels at API key step to keep the test focused on the picker call
    // ピッカーの呼び出しの検証に集中するため、API キーのステップでユーザーがキャンセルする
    mockShowInputBox.mockResolvedValueOnce(undefined);

    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );

    await handler.handle({ type: 'auth' });

    // Second pick is the base URL selector; verify it was shown with the
    // BaseUrlOption entries (China + Singapore international).
    // 2 回目の選択が Base URL の選択肢。BaseUrlOption の項目（中国 + シンガポール国際版）付きで
    // 表示されたことを確認する。
    const baseUrlPickerCall = mockShowQuickPick.mock.calls[1];
    expect(baseUrlPickerCall?.[0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          description: 'https://coding.dashscope.aliyuncs.com/v1',
        }),
        expect.objectContaining({
          description: 'https://coding-intl.dashscope.aliyuncs.com/v1',
        }),
      ]),
    );
  });

  // -- Custom provider flow ------------------------------------------------
  // The custom provider exercises every step in runProviderSetupFlow:
  // protocol pick, free-form URL input + scheme validation, API key,
  // comma-split model IDs + empty-input guard, and advanced config.
  // -- カスタムプロバイダーのフロー --
  // カスタムプロバイダーは runProviderSetupFlow の全ステップを通る:
  // プロトコル選択、自由入力の URL + スキーム（http/https）検証、API キー、
  // カンマ区切りのモデル ID + 空入力のガード、そして詳細設定。
  // 【補足】カスタムプロバイダーの入力順は次のとおり（以下のテストのモック台本もこの順）:
  //   QuickPick: ①プロバイダー → ②プロトコル（openai / anthropic / gemini）→ ③（openai のみ）API 種別
  //              （chat-completions / responses）→ ④詳細設定（thinking モードを使うか）
  //   InputBox : ①Base URL → ②API キー → ③モデル ID

  it('drives custom provider through protocol + url + key + models + advanced', async () => {
    // 1) Provider pick → custom (custom-openai-compatible)
    // 2) Protocol pick → Anthropic
    // 3) Advanced config pick → modality-only (no thinking)
    // 1) プロバイダー選択 → custom（custom-openai-compatible）
    // 2) プロトコル選択 → Anthropic
    // 3) 詳細設定の選択 → モダリティのみ（thinking なし）
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'custom-openai-compatible' })
      .mockResolvedValueOnce({ value: 'anthropic' })
      .mockResolvedValueOnce({ value: 'no' });
    // URL → API key → model IDs (advanced is a separate pick already mocked)
    // URL → API キー → モデル ID（詳細設定は別の選択で、上ですでにモック済み）
    mockShowInputBox
      .mockResolvedValueOnce('https://my-proxy.example.com/v1')
      .mockResolvedValueOnce('sk-custom-anthropic')
      .mockResolvedValueOnce('claude-3-opus, claude-3-sonnet');

    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );
    const authInteractiveHandler = vi.fn().mockResolvedValue(undefined);
    handler.setAuthInteractiveHandler(authInteractiveHandler);

    await handler.handle({ type: 'auth' });

    expect(authInteractiveHandler).toHaveBeenCalledTimes(1);
    const [providerConfig, inputs] = authInteractiveHandler.mock.calls[0]!;
    expect(providerConfig.id).toBe('custom-openai-compatible');
    expect(inputs).toMatchObject({
      // Protocol from the picker is threaded through.
      // ピッカーで選んだプロトコルがそのまま引き継がれている。
      protocol: 'anthropic',
      baseUrl: 'https://my-proxy.example.com/v1',
      apiKey: 'sk-custom-anthropic',
      modelIds: ['claude-3-opus', 'claude-3-sonnet'],
    });
  });

  // 【補足】プロトコル選択の各項目が人間向けの名前（OpenAI Compatible / Anthropic / Gemini）で表示され、
  // 内部の AuthType 文字列がそのまま UI に出ないことを検証する。
  it('labels every custom protocol option with a human-readable name', async () => {
    // Provider pick → custom; then cancel at the protocol pick so the test
    // stays focused on the items the picker was handed.
    // プロバイダー選択 → custom。その後、プロトコル選択でキャンセルし、
    // ピッカーに渡された項目の検証だけに集中する。
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'custom-openai-compatible' })
      .mockResolvedValueOnce(undefined);

    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      vi.fn(),
    );

    await handler.handle({ type: 'auth' });

    const protocolItems = mockShowQuickPick.mock.calls[1]?.[0] as Array<{
      label: string;
      value: string;
    }>;
    // Raw AuthType strings ('openai-responses') must never reach the UI.
    // 生の AuthType 文字列（'openai-responses' など）が UI に出てはならない。
    expect(protocolItems).toEqual(
      expect.arrayContaining([
        { label: 'OpenAI Compatible', value: 'openai' },
        { label: 'Anthropic', value: 'anthropic' },
        { label: 'Gemini', value: 'gemini' },
      ]),
    );
  });

  // 【補足】カスタム Base URL に http/https 以外（ここでは file:///etc/passwd）を入れたら authError で拒否し、
  // 設定保存に進まないことを検証する。ローカルファイル等を接続先にされるのを防ぐセキュリティ上の確認。
  it('rejects a non-http(s) custom base URL with authError', async () => {
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'custom-openai-compatible' })
      .mockResolvedValueOnce({ value: 'openai' })
      .mockResolvedValueOnce({ value: 'chat-completions' });
    // file:// URL must be rejected before reaching authInteractiveHandler.
    // file:// の URL は authInteractiveHandler に届く前に拒否されなければならない。
    mockShowInputBox.mockResolvedValueOnce('file:///etc/passwd');

    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );
    const authInteractiveHandler = vi.fn().mockResolvedValue(undefined);
    handler.setAuthInteractiveHandler(authInteractiveHandler);

    await handler.handle({ type: 'auth' });

    expect(sendToWebView).toHaveBeenCalledWith({
      type: 'authError',
      data: { message: expect.stringContaining('http') },
    });
    expect(authInteractiveHandler).not.toHaveBeenCalled();
  });

  // 【補足】OpenAI プロトコルで API 種別に Responses API を選び、URL を空のまま確定した場合、
  // Responses 用の既定 URL（https://api.openai.com、/v1 なし）が使われることを検証する。
  it('falls back to the Responses default endpoint when the URL input is blank after picking Responses', async () => {
    // The API step's pick is part of the effective route: a blank URL after
    // choosing Responses must fall back to the /v1-less Responses default,
    // not the Chat Completions /v1 default.
    // API 種別の選択は実際の接続経路の一部である。Responses を選んだ後に URL を空にしたら、
    // Chat Completions 用の /v1 付きの既定値ではなく、/v1 なしの Responses 用既定値にフォールバックしなければならない。
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'custom-openai-compatible' })
      .mockResolvedValueOnce({ value: 'openai' })
      .mockResolvedValueOnce({ value: 'responses' })
      .mockResolvedValueOnce({ value: 'no' });
    mockShowInputBox
      .mockResolvedValueOnce('') // blank URL → fallback to the wire's default （空の URL → API 種別ごとの既定値へフォールバック）
      .mockResolvedValueOnce('sk-test')
      .mockResolvedValueOnce('model');

    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      vi.fn(),
    );
    const submit = vi.fn().mockResolvedValue(undefined);
    handler.setAuthInteractiveHandler(submit);
    await handler.handle({ type: 'auth' });

    expect(submit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        protocol: 'openai',
        wireApi: 'responses',
        baseUrl: 'https://api.openai.com',
      }),
    );
  });

  // 【補足】OpenAI プロトコルの設定の中で、API 種別として Responses を選べ、その選択（wireApi: 'responses'）が
  // URL・キー・モデルとともに authInteractiveHandler へ渡ることを検証する。
  it('collects Responses as an API choice within OpenAI setup', async () => {
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'custom-openai-compatible' })
      .mockResolvedValueOnce({ value: 'openai' })
      .mockResolvedValueOnce({ value: 'responses' })
      .mockResolvedValueOnce({ value: 'no' });
    mockShowInputBox
      .mockResolvedValueOnce('https://gateway.example/v1')
      .mockResolvedValueOnce('key')
      .mockResolvedValueOnce('model');
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      vi.fn(),
    );
    const submit = vi.fn().mockResolvedValue(undefined);
    handler.setAuthInteractiveHandler(submit);
    await handler.handle({ type: 'auth' });
    expect(submit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        protocol: 'openai',
        wireApi: 'responses',
        modelIds: ['model'],
      }),
    );
  });

  // 【補足】URL を空にしたときの既定値は、選んだプロトコルごとに異なることを検証する
  // （Anthropic を選んだなら OpenAI の既定 URL ではなく https://api.anthropic.com/v1 になる）。
  it('falls back to the protocol-specific default when custom URL input is blank', async () => {
    // User picks Anthropic protocol and hits Enter on the URL with no input.
    // ユーザーが Anthropic プロトコルを選び、URL 欄で何も入力せず Enter を押す。
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'custom-openai-compatible' })
      .mockResolvedValueOnce({ value: 'anthropic' })
      .mockResolvedValueOnce({ value: 'no' });
    mockShowInputBox
      .mockResolvedValueOnce('') // blank URL → fallback to Anthropic default （空の URL → Anthropic の既定値へフォールバック）
      .mockResolvedValueOnce('sk-anthropic')
      .mockResolvedValueOnce('claude-3-opus');

    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );
    const authInteractiveHandler = vi.fn().mockResolvedValue(undefined);
    handler.setAuthInteractiveHandler(authInteractiveHandler);

    await handler.handle({ type: 'auth' });

    expect(authInteractiveHandler).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'custom-openai-compatible' }),
      expect.objectContaining({
        // Empty input resolved to Anthropic's default, not the OpenAI one.
        // 空入力は OpenAI ではなく Anthropic の既定値に解決される。
        baseUrl: 'https://api.anthropic.com/v1',
        protocol: 'anthropic',
      }),
    );
  });

  // 【補足】モデル ID 欄が空白とカンマだけ（分割すると有効な ID が 0 件）なら authError で拒否し、
  // 設定保存に進まないことを検証する。モデル無しの設定が保存されると接続後に何も使えなくなるため。
  it('rejects whitespace-only model IDs with authError', async () => {
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'custom-openai-compatible' })
      .mockResolvedValueOnce({ value: 'openai' })
      .mockResolvedValueOnce({ value: 'chat-completions' });
    mockShowInputBox
      .mockResolvedValueOnce('https://api.example.com/v1')
      .mockResolvedValueOnce('sk-test')
      // Only whitespace + commas — must not reach authInteractiveHandler.
      // 空白とカンマだけ — authInteractiveHandler に届いてはならない。
      .mockResolvedValueOnce(' , , ,');

    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );
    const authInteractiveHandler = vi.fn().mockResolvedValue(undefined);
    handler.setAuthInteractiveHandler(authInteractiveHandler);

    await handler.handle({ type: 'auth' });

    expect(sendToWebView).toHaveBeenCalledWith({
      type: 'authError',
      data: { message: expect.stringContaining('Model IDs') },
    });
    expect(authInteractiveHandler).not.toHaveBeenCalled();
  });

  // 【補足】入力検証エラー（authError）の後に authCancelled を続けて送らないことを検証する。
  // Webview は authCancelled を受けるとエラー表示を消すので、両方送るとユーザーがエラーを読む前に消えてしまう。
  it('does not send authCancelled after a validation authError (would clear the message)', async () => {
    // Pick custom + openai, then enter a non-http(s) URL → scheme validation
    // fails. The webview clears the error on authCancelled, so a validation
    // failure must send ONLY authError, never a trailing authCancelled.
    // custom + openai を選び、http(s) でない URL を入力 → スキーム検証が失敗する。Webview は authCancelled で
    // エラーを消すので、検証失敗時は authError だけを送り、その後に authCancelled を続けて送ってはならない。
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'custom-openai-compatible' })
      .mockResolvedValueOnce({ value: 'openai' })
      .mockResolvedValueOnce({ value: 'chat-completions' });
    mockShowInputBox.mockResolvedValueOnce('file:///etc/passwd');

    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );
    handler.setAuthInteractiveHandler(vi.fn().mockResolvedValue(undefined));

    await handler.handle({ type: 'auth' });

    const types = sendToWebView.mock.calls.map((c) => c[0]?.type);
    expect(types).toContain('authError');
    expect(types).not.toContain('authCancelled');
  });

  // 【補足】プロバイダー選択リストの最初のグループ見出しが QwenCloud で、そのグループに
  // 2 つのプリセット（qwencloud-token-plan / qwencloud-standard）が含まれることを検証する。
  // 見出しは kind === -1（上の vscode モックで Separator に割り当てた値）の項目として抽出している。
  it('lists QwenCloud as the first provider group in the picker', async () => {
    mockShowQuickPick.mockResolvedValue(undefined);
    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );

    await handler.handle({ type: 'auth' });

    const items = mockShowQuickPick.mock.calls[0][0] as Array<{
      label: string;
      value: string;
      kind?: number;
    }>;
    // First separator should be QwenCloud, matching the daemon catalog order.
    // 最初の区切り（見出し）は QwenCloud であるべき。デーモン側のカタログの順序と揃えている。
    const separators = items.filter((i) => i.kind === -1);
    expect(separators[0].label).toBe('QwenCloud');
    // QwenCloud group should contain both presets.
    // QwenCloud グループには両方のプリセットが含まれているべき。
    const qwencloudItems = items.filter(
      (i) =>
        i.value === 'qwencloud-token-plan' || i.value === 'qwencloud-standard',
    );
    expect(qwencloudItems).toHaveLength(2);
  });
});
