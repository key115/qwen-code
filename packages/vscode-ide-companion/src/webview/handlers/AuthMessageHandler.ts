/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { logger } from '../../utils/logger.js';
import * as vscode from 'vscode';
import { BaseMessageHandler } from './BaseMessageHandler.js';
import { getErrorMessage } from '../../utils/errorMessage.js';
import {
  ALL_PROVIDERS,
  ALIBABA_PROVIDERS,
  AuthType,
  QWENCLOUD_PROVIDERS,
  THIRD_PARTY_PROVIDERS,
  shouldShowStep,
  resolveBaseUrl,
  resolveModelProtocol,
  getDefaultBaseUrlForProtocol,
  getDefaultModelIds,
  type ModelWireApi,
  type ProviderConfig,
  type ProviderSetupInputs,
  type BaseUrlOption,
} from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: WebView（チャット画面）からの認証関連メッセージを処理する。
// - 'auth': 「どの LLM プロバイダーにどう接続するか」を VS Code の QuickPick / InputBox で
//   対話的に聞き出す（プロバイダー選択 → プロトコル → API 種別 → Base URL → API キー →
//   モデル ID → 詳細設定）。集めた値は authInteractiveHandler 経由で
//   webview/providers/WebViewProvider.ts の handleAuthInteractive() に渡され、
//   設定ファイルへの書き込みと再接続が行われる。
// - 'logout' / 'upgrade': Qwen サブスクリプションの操作（WebViewProvider.handleSubscriptionAuth
//   → native-subscription-auth.ts）へ委譲する。
// - 'getAccountInfo': 現在の認証情報（認証方式・Base URL・モデル等）を WebView に返す。
// プロバイダーごとの差異は packages/core 側の ProviderConfig（ALL_PROVIDERS 等）に
// データとして定義されており、CLI の /auth と同じ定義を使って画面を組み立てる。

/**
 * Auth message handler
 * Handles all authentication-related messages.
 *
 * Uses the shared ProviderConfig registry from core to dynamically
 * generate setup flows instead of hardcoding provider-specific logic.
 *
 * 日本語
 * 認証メッセージハンドラー。
 * 認証に関するメッセージをすべて扱う。
 *
 * プロバイダー固有の処理をハードコードせず、core の共有 ProviderConfig レジストリから
 * 設定フローを動的に生成する。
 * 【補足】authInteractiveHandler は WebViewProvider から後で注入される（未設定なら null）。
 * subscriptionAuthHandler も同様。`?:` はオプショナル（undefined を許す）プロパティ。
 */
export class AuthMessageHandler extends BaseMessageHandler {
  private authInteractiveHandler:
    | ((config: ProviderConfig, inputs: ProviderSetupInputs) => Promise<void>)
    | null = null;

  private subscriptionAuthHandler?: (
    action?: 'logout' | 'upgrade',
  ) => Promise<void>;

  // 【補足】サブスクリプション操作用ハンドラーを登録する。
  // 呼び出し元: MessageRouter.setSubscriptionAuthHandler()（元は WebViewProvider のコンストラクタ付近）。
  setSubscriptionAuthHandler(
    handler: (action?: 'logout' | 'upgrade') => Promise<void>,
  ): void {
    this.subscriptionAuthHandler = handler;
  }

  canHandle(messageType: string): boolean {
    return ['auth', 'logout', 'upgrade', 'getAccountInfo'].includes(
      messageType,
    );
  }

  async handle(message: { type: string; data?: unknown }): Promise<void> {
    switch (message.type) {
      case 'auth':
        // 【補足】WebView が「サブスクリプションが利用可能」と伝えてきた場合だけ、
        // プロバイダー一覧の先頭に Qwen サブスクリプションの選択肢を出す。
        await this.handleAuthInteractive(
          (message.data as { subscriptionEnabled?: boolean } | undefined)
            ?.subscriptionEnabled === true,
        );
        break;

      case 'logout':
      case 'upgrade':
        if (this.subscriptionAuthHandler)
          await this.subscriptionAuthHandler(message.type);
        break;

      case 'getAccountInfo':
        await this.handleGetAccountInfo();
        break;

      default:
        logger.warn('[AuthMessageHandler] Unknown message type:', message.type);
        break;
    }
  }

  /**
   * Set auth interactive handler — called with provider config and user inputs.
   *
   * 日本語
   * 対話式認証ハンドラーを設定する。プロバイダー設定とユーザー入力を引数に呼ばれる。
   */
  setAuthInteractiveHandler(
    handler: (
      config: ProviderConfig,
      inputs: ProviderSetupInputs,
    ) => Promise<void>,
  ): void {
    this.authInteractiveHandler = handler;
  }

  /**
   * Handle getAccountInfo request
   *
   * 日本語
   * getAccountInfo 要求を処理する。
   * 【補足】agentManager（Qwen CLI との接続）から現在のアカウント情報を取得し、
   * 'accountInfo' として WebView へ返す。失敗時も同じ type で error を返し、
   * WebView 側が応答待ちのまま固まらないようにしている。
   */
  private async handleGetAccountInfo(): Promise<void> {
    try {
      const info = await this.agentManager.getAccountInfo();
      this.sendToWebView({
        type: 'accountInfo',
        data: {
          authType: info.authType,
          baseUrl: info.baseUrl,
          envKey: info.apiKeyEnvKey,
          modelId: info.model,
        },
      });
    } catch (error) {
      const errorMsg = getErrorMessage(error);
      logger.error('[AuthMessageHandler] getAccountInfo failed:', error);
      this.sendToWebView({
        type: 'accountInfo',
        data: { error: errorMsg },
      });
    }
  }

  /**
   * Notify the webview that the interactive auth flow was dismissed.
   *
   * 日本語
   * 対話式認証フローがユーザーにより閉じられたことを WebView に通知する。
   * 【補足】WebView は「接続中…」表示を解除する。
   */
  private notifyAuthCancelled(): void {
    this.sendToWebView({ type: 'authCancelled' });
  }

  /**
   * Helper: show a QuickPick and return the selected item's `value`.
   * Returns undefined if the user cancels.
   *
   * Items with `kind: Separator` are rendered by VSCode as non-selectable
   * group headers; they should be left in `items` to preserve grouping.
   *
   * 日本語
   * ヘルパー: QuickPick を表示し、選択された項目の `value` を返す。
   * ユーザーがキャンセルしたら undefined を返す（その際 authCancelled を WebView に通知）。
   *
   * `kind: Separator` の項目は VS Code が選択不可のグループ見出しとして表示する。
   * グループ分けを保つため `items` に残しておくこと。
   * 【補足】`<T extends string>` はジェネリクス（Java の <T extends String> 相当）。
   * 渡した value のリテラル型（例: 'yes' | 'no'）がそのまま戻り値の型になる。
   * ignoreFocusOut: true は、別ウィンドウにフォーカスが移っても QuickPick を閉じない設定
   * （API キーをコピーしに行く間に閉じてしまうのを防ぐ）。
   */
  private async pick<T extends string>(
    items: Array<{
      label: string;
      description?: string;
      detail?: string;
      value: T;
      kind?: vscode.QuickPickItemKind;
    }>,
    title: string,
    placeHolder: string,
  ): Promise<T | undefined> {
    const choice = await vscode.window.showQuickPick(items, {
      title,
      placeHolder,
      ignoreFocusOut: true,
    });
    if (!choice || choice.kind === vscode.QuickPickItemKind.Separator) {
      this.notifyAuthCancelled();
      return undefined;
    }
    return (choice as { value: T }).value;
  }

  /**
   * Helper: show an InputBox. Returns undefined if the user cancels.
   *
   * 日本語
   * ヘルパー: 入力ボックス（InputBox）を表示する。ユーザーがキャンセルしたら undefined を返す。
   * 【補足】password: true なら入力を伏せ字にする（API キー用）。required: true なら
   * 空白のみの入力で確定できないよう validateInput でエラー文言を出す。
   * 空文字 '' の確定（キャンセルではない）と undefined（Esc でキャンセル）は区別される。
   */
  private async input(opts: {
    title: string;
    prompt: string;
    placeHolder?: string;
    value?: string;
    password?: boolean;
    required?: boolean;
  }): Promise<string | undefined> {
    const value = await vscode.window.showInputBox({
      title: opts.title,
      prompt: opts.prompt,
      placeHolder: opts.placeHolder,
      value: opts.value,
      password: opts.password ?? false,
      ignoreFocusOut: true,
      validateInput: opts.required
        ? (v) => (!v?.trim() ? 'This field is required' : null)
        : undefined,
    });
    if (value === undefined) {
      this.notifyAuthCancelled();
      return undefined;
    }
    return value;
  }

  // ---------------------------------------------------------------------------
  // Main entry: dynamic provider selection from ALL_PROVIDERS
  // ---------------------------------------------------------------------------
  // メインの入口: ALL_PROVIDERS から動的にプロバイダーを選ばせる

  /**
   * Handle auth — full interactive auth flow.
   * Dynamically generates provider choices from the shared registry.
   *
   * 日本語
   * auth を処理する — 対話式認証フロー全体。
   * 共有レジストリからプロバイダーの選択肢を動的に生成する。
   * 【補足】流れ:
   *   1. QwenCloud / Alibaba Cloud / Third Party / Custom のグループ見出し付き一覧を作る
   *      （subscriptionEnabled なら先頭に Qwen サブスクリプションを追加）
   *   2. QuickPick で選ばせる。サブスクリプションが選ばれたら subscriptionAuthHandler に任せる
   *   3. それ以外は runProviderSetupFlow() で詳細入力へ進む
   * 例外は 'authError' として WebView に通知する。
   */
  private async handleAuthInteractive(
    subscriptionEnabled: boolean,
  ): Promise<void> {
    try {
      // Build grouped provider menu
      // グループ分けされたプロバイダーメニューを組み立てる。
      const items: Array<{
        label: string;
        description?: string;
        detail?: string;
        value: string;
        kind?: vscode.QuickPickItemKind;
      }> = [];

      // 【補足】見出し（Separator）1 行 + そのグループのプロバイダーを items に追加する関数。
      // プロバイダーが 0 件なら見出しごと出さない。
      const addGroup = (
        label: string,
        providers: readonly ProviderConfig[],
      ) => {
        if (providers.length === 0) return;
        items.push({
          label,
          value: '',
          kind: vscode.QuickPickItemKind.Separator,
        });
        for (const p of providers) {
          items.push({
            label: p.label,
            description: p.description,
            value: p.id,
          });
        }
      };

      if (subscriptionEnabled) {
        items.push({
          label: 'Qwen Account with Subscription',
          detail: 'Unlock Qwen Code + Agent with Plus/Pro Plan at chat.qwen.ai',
          value: AuthType.QWEN_SUBSCRIPTION,
        });
      }
      addGroup('QwenCloud', QWENCLOUD_PROVIDERS);
      addGroup('Alibaba Cloud', ALIBABA_PROVIDERS);
      addGroup('Third Party', THIRD_PARTY_PROVIDERS);

      // Custom provider is always last
      // カスタムプロバイダーは常に最後に置く。
      const customProviders = ALL_PROVIDERS.filter(
        (p) => p.uiGroup === 'custom',
      );
      if (customProviders.length > 0) {
        addGroup('Custom', customProviders);
      }

      // Pass items including separators; VSCode QuickPick renders separator
      // entries as non-selectable group headers (mirrors the CLI grouping).
      // 区切り線（Separator）も含めて items を渡す。VS Code の QuickPick は区切り線を
      // 選択不可のグループ見出しとして表示する（CLI のグループ表示と揃えている）。
      const selectedId = await this.pick(
        items,
        'Qwen Code: Select Provider',
        'Choose how to connect',
      );
      if (!selectedId) return;
      if (selectedId === AuthType.QWEN_SUBSCRIPTION) {
        if (!this.subscriptionAuthHandler)
          throw new Error('Subscription authentication is unavailable.');
        await this.subscriptionAuthHandler();
        return;
      }

      const provider = ALL_PROVIDERS.find((p) => p.id === selectedId);
      if (!provider) {
        logger.error('[AuthMessageHandler] Provider not found:', selectedId);
        return;
      }

      // Run generic setup flow
      // 汎用のセットアップフローを実行する。
      await this.runProviderSetupFlow(provider);
    } catch (error) {
      const errorMsg = getErrorMessage(error);
      logger.error('[AuthMessageHandler] auth failed:', error);
      this.sendToWebView({
        type: 'authError',
        data: { message: `Auth failed: ${errorMsg}` },
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Generic provider setup flow — driven by ProviderConfig
  // ---------------------------------------------------------------------------
  // 汎用プロバイダーセットアップフロー — ProviderConfig の内容に従って進む
  // 【補足】shouldShowStep(provider, step) が「このプロバイダーでそのステップを聞く必要があるか」
  // を判定する（core 側の関数。CLI の /auth と同じ判定）。各ステップで undefined（キャンセル）が
  // 返ったら return して中断する。入力が揃えば最後に authInteractiveHandler へまとめて渡す。
  // 手順: 0. プロトコル → (OpenAI 系なら) API 種別 → 1. Base URL → 2. API キー →
  //       3. モデル ID → 4. 詳細設定（thinking モード）→ 送信

  private async runProviderSetupFlow(provider: ProviderConfig): Promise<void> {
    const flowTitle =
      provider.uiLabels?.flowTitle ?? `Qwen Code: ${provider.label}`;

    // Step 0: Protocol (only for providers offering multiple, e.g. custom)
    // ステップ 0: プロトコル（API 形式）の選択（カスタム等、複数の選択肢を持つプロバイダーのみ）
    let protocol: AuthType | undefined;
    if (
      shouldShowStep(provider, 'protocol') &&
      provider.protocolOptions &&
      provider.protocolOptions.length > 1
    ) {
      // AuthType's raw string values ('openai' / 'anthropic' / 'gemini') are
      // implementation detail; QuickPick should show human-readable labels.
      // AuthType の生の文字列値（'openai' / 'anthropic' / 'gemini'）は実装上の詳細なので、
      // QuickPick には人間が読みやすいラベルを表示する。
      // 【補足】Record<string, string> は「キーも値も文字列のマップ型」（Java の Map<String,String> 相当）。
      // `[AuthType.USE_OPENAI]: ...` は計算されたプロパティ名（computed property）。
      const protocolLabels: Record<string, string> = {
        [AuthType.USE_OPENAI]: 'OpenAI Compatible',
        [AuthType.USE_ANTHROPIC]: 'Anthropic',
        [AuthType.USE_GEMINI]: 'Gemini',
      };
      const selected = await this.pick(
        provider.protocolOptions.map((p) => ({
          label: protocolLabels[String(p)] ?? String(p),
          value: String(p),
        })),
        `${flowTitle}: Protocol`,
        'Select API protocol',
      );
      if (!selected) return;
      protocol = selected as AuthType;
    }

    // 【補足】OpenAI 互換の場合、どちらの API エンドポイント形式（wire API）で通信するかを選ぶ:
    // 'chat-completions'（従来の /chat/completions）か 'responses'（新しい Responses API）。
    // 選択結果は後の Base URL の既定値にも影響する（下の effectiveProtocol を参照）。
    let wireApi: ModelWireApi | undefined;
    if (shouldShowStep(provider, 'wireApi', protocol ?? provider.protocol)) {
      const selected = await this.pick(
        [
          { label: 'Chat Completions', value: 'chat-completions' },
          { label: 'Responses', value: 'responses' },
        ],
        `${flowTitle}: API`,
        'Select OpenAI API',
      );
      if (!selected) return;
      wireApi = selected as ModelWireApi;
    }

    // Step 1: Base URL (if needed)
    // ステップ 1: Base URL（API の接続先。必要な場合のみ）
    // 【補足】provider.baseUrl が配列なら選択肢（例: 国内/国際リージョン）から選ばせ、
    // 文字列なら自由入力させる。ステップ不要なら resolveBaseUrl() で既定値を使う。
    let baseUrl: string;
    if (shouldShowStep(provider, 'baseUrl')) {
      if (Array.isArray(provider.baseUrl)) {
        const options = provider.baseUrl as BaseUrlOption[];
        const stepTitle = provider.uiLabels?.baseUrlStepTitle ?? 'Endpoint';
        const selected = await this.pick(
          options.map((opt) => ({
            label: opt.label,
            description: opt.url,
            value: opt.url,
          })),
          `${flowTitle}: ${stepTitle}`,
          `Select ${stepTitle.toLowerCase()}`,
        );
        if (!selected) return;
        baseUrl = selected;
      } else {
        // Free-form URL input. Show a protocol-specific default as
        // placeholder (NOT pre-filled value) so picking Anthropic/Gemini
        // doesn't silently write the OpenAI endpoint when the user hits
        // Enter on the OpenAI default. Defaults come from core's shared
        // getDefaultBaseUrlForProtocol so CLI and VS Code stay in sync.
        // The effective route includes the API step's pick: a Responses
        // choice dials the /v1-less default endpoint, so deriving the
        // fallback from the raw bucket protocol would persist the Chat
        // Completions endpoint on the Responses wire.
        // 自由入力の URL。プロトコルごとの既定値を（入力済みの値ではなく）プレースホルダーとして
        // 表示する。こうしないと、Anthropic/Gemini を選んだのに OpenAI の既定値のまま Enter を
        // 押して OpenAI のエンドポイントが黙って保存されてしまう。既定値は core の共有関数
        // getDefaultBaseUrlForProtocol から取るので、CLI と VS Code で食い違わない。
        // 実際に使う経路には API ステップの選択も含める: Responses を選ぶと /v1 なしの既定
        // エンドポイントを使うため、元のプロトコル区分だけから既定値を出すと、Responses 通信なのに
        // Chat Completions 用エンドポイントが保存されてしまう。
        const effectiveProtocol =
          resolveModelProtocol(protocol ?? provider.protocol, { wireApi }) ??
          protocol ??
          provider.protocol;
        // No local fallback: getDefaultBaseUrlForProtocol owns the defaults.
        // Adding an OpenAI fallback here would silently mask a new AuthType
        // that core hadn't been taught about, diverging from the CLI flow
        // (which shows an empty placeholder + scheme error in the same case).
        // ここではローカルの代替値を持たない: 既定値は getDefaultBaseUrlForProtocol の責務。
        // ここに OpenAI の代替値を足すと、core にまだ教えていない新しい AuthType を黙って
        // 隠してしまい、CLI のフロー（同じ状況で空のプレースホルダー + スキームエラーを出す）と
        // 挙動がずれてしまう。
        const placeholder = getDefaultBaseUrlForProtocol(effectiveProtocol);
        const urlInput = await this.input({
          title: `${flowTitle}: Base URL`,
          prompt: 'Enter API base URL',
          placeHolder: placeholder,
          value: '',
        });
        if (urlInput === undefined) return;
        // 【補足】空のまま Enter したらプレースホルダー（既定値）を採用する。
        baseUrl = urlInput.trim() || placeholder;
        if (!/^https?:\/\//i.test(baseUrl)) {
          // authError already clears the webview's connecting state; do NOT
          // also send authCancelled — the webview clears the error on
          // cancel, so the two messages race and the error flashes away
          // before the user can read it. authCancelled is reserved for
          // user-initiated dismissals (Escape on a QuickPick/InputBox).
          // authError だけで WebView の「接続中」状態は解除されるので、authCancelled は
          // 送らないこと。WebView はキャンセル時にエラー表示を消すため、2 つのメッセージが
          // 競合してユーザーが読む前にエラーが消えてしまう。authCancelled はユーザー自身が
          // 閉じた場合（QuickPick/InputBox で Esc）専用。
          this.sendToWebView({
            type: 'authError',
            data: {
              message: 'Base URL must start with http:// or https://.',
            },
          });
          return;
        }
      }
    } else {
      baseUrl = resolveBaseUrl(provider);
    }

    // Step 2: API Key
    // ステップ 2: API キーの入力（伏せ字・必須）
    const apiKeyInput = await this.input({
      title: `${flowTitle}: API Key`,
      prompt: 'Enter your API key',
      placeHolder: provider.apiKeyPlaceholder ?? 'sk-...',
      password: true,
      required: true,
    });
    if (!apiKeyInput) return;
    // Trim before validation and persistence — a key pasted with trailing
    // whitespace would otherwise be stored as-is and cause silent auth
    // failures, and validateApiKey could reject in VS Code what the CLI
    // (which trims) accepts.
    // 検証と保存の前に前後の空白を除去する。末尾に空白付きで貼り付けたキーがそのまま
    // 保存されると原因の分かりにくい認証失敗になり、また CLI（空白を除去する）では通る
    // キーを VS Code の validateApiKey だけが拒否する事態にもなりうる。
    const apiKey = apiKeyInput.trim();
    if (!apiKey) return;

    // Validate API key if provider has validation
    // プロバイダーに検証関数があれば API キーを検証する（形式チェック等。戻り値がエラー文言）。
    if (provider.validateApiKey) {
      const validationError = provider.validateApiKey(apiKey, baseUrl);
      if (validationError) {
        // No authCancelled here — see the base-URL validation note above.
        // ここでも authCancelled は送らない — 上の Base URL 検証の注記を参照。
        this.sendToWebView({
          type: 'authError',
          data: { message: validationError },
        });
        return;
      }
    }

    // Step 3: Model selection (if needed)
    // ステップ 3: モデルの指定（必要な場合のみ）。カンマ区切りで複数入力でき、
    // 既定のモデル ID 一覧が初期値として入っている。
    let modelIds: string[];
    if (shouldShowStep(provider, 'models')) {
      const defaults = getDefaultModelIds(provider);
      const modelInput = await this.input({
        title: `${flowTitle}: Models`,
        prompt: 'Enter model IDs (comma-separated)',
        placeHolder: defaults.join(',') || 'model-name',
        value: defaults.join(','),
        required: true,
      });
      if (!modelInput) return;
      modelIds = modelInput
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);
      if (modelIds.length === 0) {
        // E.g. user typed only whitespace/commas like ", , ,". No
        // authCancelled — see the base-URL validation note above.
        // 例: ユーザーが ", , ," のように空白とカンマだけを入力した場合。
        // authCancelled は送らない — 上の Base URL 検証の注記を参照。
        this.sendToWebView({
          type: 'authError',
          data: { message: 'Model IDs cannot be empty.' },
        });
        return;
      }
    } else {
      modelIds = getDefaultModelIds(provider);
    }

    // Step 4: Advanced config (if needed)
    // ステップ 4: 詳細設定（必要な場合のみ）
    // 【補足】ProviderSetupInputs['advancedConfig'] は「型のプロパティの型」を取り出す
    // インデックスアクセス型（indexed access type）。
    let advancedConfig: ProviderSetupInputs['advancedConfig'];
    if (shouldShowStep(provider, 'advancedConfig')) {
      // Simplified: just ask about thinking mode
      // 簡略版: thinking モード（モデルが回答前に推論過程を出力する拡張思考）を使うかだけ聞く。
      // 【補足】`'yes' as const` でリテラル型にし、pick() の戻り値を 'yes' | 'no' に絞っている。
      const enableThinking = await this.pick(
        [
          {
            label: 'Yes',
            description: 'Enable extended thinking mode',
            value: 'yes' as const,
          },
          {
            label: 'No',
            description: 'Standard mode',
            value: 'no' as const,
          },
        ],
        `${flowTitle}: Advanced Config`,
        'Enable thinking mode?',
      );
      if (!enableThinking) return;
      advancedConfig = {
        enableThinking: enableThinking === 'yes',
      };
    }

    // Submit
    // 送信: 集めた入力を authInteractiveHandler（WebViewProvider.handleAuthInteractive）に渡す。
    if (!this.authInteractiveHandler) {
      logger.error(
        '[AuthMessageHandler] authInteractiveHandler not set; cannot apply provider config.',
      );
      // No authCancelled — see the base-URL validation note above.
      // authCancelled は送らない — 上の Base URL 検証の注記を参照。
      this.sendToWebView({
        type: 'authError',
        data: {
          message:
            'Auth handler not initialized. Please reopen the panel and try again.',
        },
      });
      return;
    }
    // 【補足】`...(wireApi ? { wireApi } : {})` は、wireApi が選ばれたときだけプロパティを
    // 追加するスプレッド構文のイディオム（undefined のキーを作らないため）。
    await this.authInteractiveHandler(provider, {
      protocol,
      ...(wireApi ? { wireApi } : {}),
      baseUrl,
      apiKey,
      modelIds,
      advancedConfig,
    });
  }
}
