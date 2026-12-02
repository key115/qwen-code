/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 認証まわりの UI 状態（認証ダイアログの開閉、認証中フラグ、エラー）と操作をまとめた
// React カスタムフック useAuthCommand() を提供する。
// - 呼び出し元: packages/cli/src/ui/AppContainer.tsx（戻り値の state / actions を UIState / UIActions Context に流す）。
// - AuthDialog.tsx はその Context 経由で handleProviderSubmit / handleSubscriptionSubmit / closeAuthDialog などを使う。
// - プロバイダー設定の保存は core の buildInstallPlan() → applyProviderInstallPlan()（packages/core/src/providers/install.ts）、
//   Qwen 購読の有効化は ./activate-subscription.ts に委譲する。
// - 認証成功・失敗・キャンセルは logAuth() でテレメトリ（AuthEvent）として記録する。
// ほかに、ウィザードで使う小さなユーティリティ（normalizeModelIds / maskApiKey）もここで公開している。
import {
  AuthEvent,
  AuthType,
  getErrorMessage,
  logAuth,
  type Config,
  buildInstallPlan,
  getModelsForProviderProtocol,
  applyProviderInstallPlan,
  type ProviderConfig,
  type ProviderSetupInputs,
} from '@qwen-code/qwen-code-core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LoadedSettings } from '../../config/settings.js';
import { createLoadedSettingsAdapter } from '../../config/loadedSettingsAdapter.js';
import { useQwenAuth } from '../hooks/useQwenAuth.js';
import { AuthState, MessageType } from '../types.js';
import type { HistoryItemWithoutId } from '../types.js';
import { t } from '../../i18n/index.js';
import { subscriptionSuccessMessage } from './subscription-success.js';
import { activateSubscription } from './activate-subscription.js';

/**
 * Normalize model IDs: split by comma, trim, deduplicate, remove empty.
 *
 * 日本語
 * モデル ID 入力を正規化する: カンマで分割し、前後の空白を除去し、重複と空要素を取り除く。
 * 【補足】例: ' a, b ,a,, c' → ['a', 'b', 'c']。重複判定は array.indexOf(id) === index（最初の出現だけ残す）。
 * 呼び出し元: ./useProviderSetupFlow.ts、./ProviderSetupSteps.tsx、packages/cli/src/ui/opentui/dialogs-auth.tsx。
 */
export function normalizeModelIds(modelIdsInput: string): string[] {
  return modelIdsInput
    .split(',')
    .map((id) => id.trim())
    .filter((id, index, array) => id.length > 0 && array.indexOf(id) === index);
}

/** @deprecated Use normalizeModelIds instead. （非推奨: 代わりに normalizeModelIds を使うこと。旧名の互換エイリアス） */
export const normalizeCustomModelIds = normalizeModelIds;

/**
 * Mask an API key for display: show first 3 and last 4 chars.
 *
 * 日本語
 * 表示用に API キーを伏せ字にする: 先頭 3 文字と末尾 4 文字だけを見せる。
 * 【補足】空なら '(not set)'、6 文字以下なら '***'（短すぎると先頭・末尾だけでほぼ全体が見えてしまうため）。
 * 例: 'sk-abcdef123456' → 'sk-...3456'。./useProviderSetupFlow.ts の review ステップの JSON プレビューで使われる。
 */
export function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (trimmed.length === 0) return '(not set)';
  if (trimmed.length <= 6) return '***';
  return `${trimmed.slice(0, 3)}...${trimmed.slice(-4)}`;
}

export type { QwenAuthState } from '../hooks/useQwenAuth.js';

// 【補足】UI に公開する認証状態。
// - authError: 認証ダイアログに表示するエラー文（なければ null）
// - isAuthDialogOpen / isAuthDialogDismissible: ダイアログが開いているか、Esc で閉じてよいか（/auth から開いた場合など）
// - isAuthenticating / pendingAuthType: 認証処理中か、その対象の認証方式
// - externalAuthState: 外部の認証処理（ブラウザ等）の進行表示用。このファイル内では null へのリセットのみ行う
// - qwenAuthState: Qwen OAuth（旧方式）の状態。useQwenAuth() の戻り値型から ReturnType で型を取り出している
export type AuthUiState = {
  authError: string | null;
  isAuthDialogOpen: boolean;
  isAuthDialogDismissible: boolean;
  isAuthenticating: boolean;
  pendingAuthType: AuthType | undefined;
  externalAuthState: {
    title: string;
    message: string;
    detail?: string;
  } | null;
  qwenAuthState: ReturnType<typeof useQwenAuth>['qwenAuthState'];
};

export type AuthController = {
  state: AuthUiState;
  actions: {
    setAuthState: (state: AuthState) => void;
    onAuthError: (error: string | null) => void;
    /** Close the /auth dialog without changing the active provider. （現在のプロバイダーを変更せずに /auth ダイアログを閉じる） */
    closeAuthDialog: () => void;
    /** Persist a provider's install plan and switch to it. （プロバイダーの導入計画（install plan）を保存し、そのプロバイダーに切り替える） */
    handleProviderSubmit: (
      providerConfig: ProviderConfig,
      inputs: ProviderSetupInputs,
    ) => Promise<void>;
    handleSubscriptionSubmit: (
      signal: AbortSignal,
      authorizationUrl?: string,
    ) => Promise<void>;
    openAuthDialog: () => void;
    cancelAuthentication: () => void;
  };
};

// 【補足】引数:
// - settings / config: 設定（settings.json の読み書き）とランタイム設定オブジェクト
// - addItem: 会話履歴（画面のメッセージ一覧）に項目を追加する関数
// - onAuthChange: 認証が変わったときに呼ぶ（AppContainer.tsx ではモデル表示の更新と画面再描画）
// - skipStartupDialog: true なら未認証でも起動時に認証ダイアログを自動で開かない
export const useAuthCommand = (
  settings: LoadedSettings,
  config: Config,
  addItem: (item: HistoryItemWithoutId, timestamp: number) => void,
  onAuthChange?: () => void,
  skipStartupDialog = false,
) => {
  const unAuthenticated = config.getAuthType() === undefined;

  // 【補足】未認証なら Updating（ダイアログで選択中）、認証方式が設定済みなら Unauthenticated を初期値にしている。
  // AuthState の定義（packages/cli/src/ui/types.ts）では Unauthenticated は「認証・再認証を試みている」状態を指すため、
  // 名前に反して「設定済みの方式でこれから認証する」という意味になる。
  // 【推測】この authState（enum）の値は戻り値で公開されるが、Grep した範囲では読み取り側は見当たらず、
  // DialogManager.tsx が setAuthState(AuthState.Updating) を呼ぶのみ。
  const [authState, setAuthState] = useState<AuthState>(
    unAuthenticated ? AuthState.Updating : AuthState.Unauthenticated,
  );
  const [authError, setAuthError] = useState<string | null>(null);
  const [isAuthenticating, setIsAuthenticating] = useState(false);
  const [isAuthDialogOpen, setIsAuthDialogOpen] = useState(
    unAuthenticated && !skipStartupDialog,
  );
  const [isAuthDialogDismissible, setIsAuthDialogDismissible] = useState(false);
  const [pendingAuthType, setPendingAuthType] = useState<AuthType | undefined>(
    undefined,
  );
  const [externalAuthState, setExternalAuthState] = useState<{
    title: string;
    message: string;
    detail?: string;
  } | null>(null);

  const { qwenAuthState, cancelQwenAuth } = useQwenAuth(
    pendingAuthType,
    isAuthenticating,
  );

  // The dialog also auto-opens at startup when unauthenticated; only a
  // command-opened dialog has an /auth invocation record to pair with.
  //
  // 日本語
  // 未認証時は起動時にもダイアログが自動で開くが、対になる /auth 実行記録を持つのはコマンドから開いたダイアログだけである。
  // 【補足】このフラグが true のときだけ、成功結果をチャット記録サービスに '/auth' コマンドの結果として記録する。
  const openedViaCommandRef = useRef(false);

  // -- Shared helpers -------------------------------------------------------
  // -- 共通ヘルパー --
  // 【補足】onAuthError: エラーを設定し、エラーがあれば認証ダイアログを開き直す（null ならエラー解除のみ）。

  const onAuthError = useCallback(
    (error: string | null) => {
      setAuthError(error);
      if (error) {
        setAuthState(AuthState.Updating);
        setIsAuthDialogOpen(true);
      }
    },
    [setAuthError, setAuthState],
  );

  // 【補足】認証失敗時の共通処理: 認証中フラグを下ろし、エラー文をダイアログに出し、失敗をテレメトリに記録する。
  const handleAuthFailure = useCallback(
    (error: unknown, protocolForTelemetry?: AuthType) => {
      setIsAuthenticating(false);
      setExternalAuthState(null);
      const msg = t('Failed to authenticate. Message: {{message}}', {
        message: getErrorMessage(error),
      });
      onAuthError(msg);
      // Prefer the explicit argument over the closed-over pendingAuthType:
      // setPendingAuthType(protocol) queues an async React update, but a
      // synchronous throw in handleProviderSubmit reaches the catch before
      // the next render, so the closure may still see `undefined` here.
      // Callers from the new unified flow pass `protocol` explicitly to
      // sidestep that staleness; legacy callers fall back to the closure.
      //
      // 日本語
      // クロージャに捕まえた pendingAuthType より、明示的に渡された引数を優先する。
      // setPendingAuthType(protocol) は React の非同期な状態更新を予約するだけなので、handleProviderSubmit 内で
      // 同期的に例外が投げられると次のレンダーより先に catch に到達し、ここでのクロージャはまだ `undefined` を
      // 見ている可能性がある。新しい統合フローの呼び出し元はこの古い値（staleness）問題を避けるため `protocol` を
      // 明示的に渡し、旧来の呼び出し元はクロージャの値にフォールバックする。
      const effectiveProtocol = protocolForTelemetry ?? pendingAuthType;
      if (effectiveProtocol) {
        logAuth(
          config,
          new AuthEvent(effectiveProtocol, 'manual', 'error', msg),
        );
      }
    },
    [onAuthError, pendingAuthType, config],
  );

  // 【補足】認証成功時の共通処理: エラー・保留中の認証方式・認証中フラグをリセットし、ダイアログを閉じる。
  // `onAuthChange?.()` はオプショナル呼び出し（関数が undefined なら何もしない）。
  const completeAuthentication = useCallback(() => {
    setAuthError(null);
    setAuthState(AuthState.Authenticated);
    setPendingAuthType(undefined);
    setIsAuthDialogOpen(false);
    setIsAuthDialogDismissible(false);
    setIsAuthenticating(false);
    onAuthChange?.();
  }, [onAuthChange]);

  // -- Provider connect -----------------------------------------------------
  // -- プロバイダー接続 --
  // 【補足】AuthDialog のウィザード完了時（useProviderSetupFlow.ts の submit）に呼ばれる。処理手順:
  // 1. ユーザー入力とプロバイダー定義、既存のモデル設定・選択中モデルから導入計画（install plan）を作る（buildInstallPlan）。
  // 2. applyProviderInstallPlan() で settings.json へ書き込み、モデルプロバイダー設定の再読み込み、
  //    モデル選択の同期、認証の更新（refreshAuth）を行う。
  // 3. 会話用モデルの選択が無く（画像・音声・リアルタイム専用モデルだけを保存した等）、まだ認証方式も無ければ、
  //    「会話モデルを設定してください」という案内をエラー欄に出してダイアログを開いたままにする。
  // 4. それ以外は成功として履歴に案内を追加し、/auth から開かれていればチャット記録に結果を残す。
  // 5. 例外時は handleAuthFailure() に protocol を明示的に渡す。

  const handleProviderSubmit = useCallback(
    async (providerConfig: ProviderConfig, inputs: ProviderSetupInputs) => {
      // Resolve the protocol once and store it as pendingAuthType so that if
      // applyProviderInstallPlan rejects, handleAuthFailure (which gates the
      // AuthEvent telemetry on pendingAuthType being defined) can record the
      // failure under the right AuthType bucket instead of silently dropping
      // it.
      //
      // 日本語
      // プロトコルを一度解決して pendingAuthType に保存しておく。こうすると applyProviderInstallPlan が reject した場合に、
      // handleAuthFailure（pendingAuthType が定義済みのときだけ AuthEvent テレメトリを送る）が、失敗を黙って捨てずに
      // 正しい AuthType の区分で記録できる。
      // 【補足】プロトコル（protocol）はここでは AuthType（openai / anthropic など API の通信方式）を指す。
      // 導入計画を作った後は plan.authType の値で上書きする（入力より計画の結果が正）。
      let protocol = inputs.protocol ?? providerConfig.protocol;
      try {
        setPendingAuthType(protocol);
        setIsAuthenticating(true);
        setAuthError(null);

        const plan = buildInstallPlan(
          providerConfig,
          inputs,
          getModelsForProviderProtocol(
            settings.merged.modelProviders,
            inputs.protocol ?? providerConfig.protocol,
            settings.merged.providerProtocol,
          ),
          {
            authType: settings.merged.security?.auth?.selectedType,
            id: settings.merged.model?.name,
            baseUrl: settings.merged.model?.baseUrl,
          },
        );
        protocol = plan.authType;
        setPendingAuthType(protocol);
        await applyProviderInstallPlan(plan, {
          settings: createLoadedSettingsAdapter(settings),
          reloadModelProviders: (mp) => config.reloadModelProvidersConfig(mp),
          syncAuthState: (authType, modelId, baseUrl) =>
            config.syncModelSelection(authType, modelId, baseUrl),
          refreshAuth: (authType) => config.refreshAuth(authType),
        });

        if (!plan.modelSelection && !config.getAuthType()) {
          setIsAuthenticating(false);
          setPendingAuthType(undefined);
          onAuthError(
            t(
              'Service models saved. Configure a conversation model to start chatting.',
            ),
          );
          return;
        }
        completeAuthentication();

        const feedbackItem: HistoryItemWithoutId & Record<string, unknown> = {
          type: MessageType.INFO,
          text: !plan.modelSelection
            ? t('Service models saved.')
            : t(
                'Successfully configured {{provider}}. Use /model to switch models.',
                { provider: providerConfig.label },
              ),
        };
        addItem(feedbackItem, Date.now());
        if (openedViaCommandRef.current) {
          openedViaCommandRef.current = false;
          config.getChatRecordingService?.()?.recordSlashCommand({
            phase: 'result',
            rawCommand: '/auth',
            outputHistoryItems: [feedbackItem],
          });
        }

        if (plan.modelSelection)
          logAuth(config, new AuthEvent(protocol, 'manual', 'success'));
      } catch (error) {
        // Pass protocol explicitly so error telemetry is recorded even when
        // a synchronous throw beats the setPendingAuthType state update.
        // 同期的な例外が setPendingAuthType の状態更新より先に起きた場合でもエラーのテレメトリが記録されるよう、protocol を明示的に渡す。
        handleAuthFailure(error, protocol);
      }
    },
    [
      settings,
      config,
      completeAuthentication,
      addItem,
      handleAuthFailure,
      onAuthError,
    ],
  );

  // 【補足】Qwen 購読の有効化。SubscriptionDialog の onConnect（use-subscription.ts の connect()）から呼ばれる。
  // activateSubscription() 成功後、中断されていなければ成功メッセージを専用の表示形式（presentation）で履歴に出し、
  // 認証完了とする。例外はここでは捕捉せず、呼び出し元（use-subscription.ts）がエラー表示を担う。
  const handleSubscriptionSubmit = useCallback(
    async (signal: AbortSignal, authorizationUrl?: string) => {
      const info = await activateSubscription(settings, config, signal);
      signal.throwIfAborted();
      addItem(
        {
          type: MessageType.INFO,
          text: subscriptionSuccessMessage(
            info,
            config.getModel(),
            authorizationUrl,
          ),
          presentation: 'subscription-success',
        },
        Date.now(),
      );
      completeAuthentication();
    },
    [settings, config, completeAuthentication, addItem],
  );

  // -- Dialog open / close / cancel ----------------------------------------
  // -- ダイアログの開閉・キャンセル --
  // 【補足】openAuthDialog: /auth コマンドから呼ばれる。未認証なら状態を初期化し、Esc で閉じられる（dismissible）
  // ダイアログとして開く。closeAuthDialog: 何も変更せずに閉じる。cancelAuthentication: 認証処理中の取り消し
  // （Qwen OAuth ならポーリングも止める）。キャンセルをテレメトリに記録し、ダイアログを開き直して選び直させる。

  const openAuthDialog = useCallback(() => {
    setAuthError(null);
    if (!config.getAuthType()) {
      setAuthState(AuthState.Unauthenticated);
      setPendingAuthType(undefined);
      setIsAuthenticating(false);
      onAuthChange?.();
    }
    openedViaCommandRef.current = true;
    setIsAuthDialogDismissible(true);
    setIsAuthDialogOpen(true);
  }, [config, onAuthChange]);

  const closeAuthDialog = useCallback(() => {
    openedViaCommandRef.current = false;
    setIsAuthDialogDismissible(false);
    setIsAuthDialogOpen(false);
    setAuthError(null);
  }, []);

  const cancelAuthentication = useCallback(() => {
    if (isAuthenticating && pendingAuthType === AuthType.QWEN_OAUTH) {
      cancelQwenAuth();
    }
    if (isAuthenticating && pendingAuthType) {
      logAuth(config, new AuthEvent(pendingAuthType, 'manual', 'cancelled'));
    }
    setIsAuthenticating(false);
    setExternalAuthState(null);
    setIsAuthDialogOpen(true);
    setAuthError(null);
  }, [isAuthenticating, pendingAuthType, cancelQwenAuth, config]);

  // -- Validate QWEN_DEFAULT_AUTH_TYPE env var on mount --------------------
  // -- マウント時に環境変数 QWEN_DEFAULT_AUTH_TYPE を検証する --
  // 【補足】既知の AuthType 以外が設定されていれば、有効な値の一覧付きでエラーを表示する（ダイアログも開く）。

  useEffect(() => {
    const val = process.env['QWEN_DEFAULT_AUTH_TYPE'];
    const valid = [
      AuthType.QWEN_OAUTH,
      AuthType.QWEN_SUBSCRIPTION,
      AuthType.USE_OPENAI,
      AuthType.USE_OPENAI_RESPONSES,
      AuthType.USE_ANTHROPIC,
      AuthType.USE_GEMINI,
      AuthType.USE_VERTEX_AI,
    ];
    if (val && !valid.includes(val as AuthType)) {
      onAuthError(
        t(
          'Invalid QWEN_DEFAULT_AUTH_TYPE value: "{{value}}". Valid values are: {{validValues}}',
          { value: val, validValues: valid.join(', ') },
        ),
      );
    }
  }, [onAuthError]);

  // -- Public interface ----------------------------------------------------
  // -- 公開インターフェース --
  // 【補足】state と actions を useMemo でまとめ、依存値が変わらない限り同じオブジェクトを返す。
  // Context の値として渡すため、毎レンダー新しいオブジェクトになると購読側が無駄に再レンダーされるのを防ぐ。
  // 個別のフィールド（authState など）も後方互換のため戻り値に並べている。

  const state = useMemo<AuthUiState>(
    () => ({
      authError,
      isAuthDialogOpen,
      isAuthDialogDismissible,
      isAuthenticating,
      pendingAuthType,
      externalAuthState,
      qwenAuthState,
    }),
    [
      authError,
      isAuthDialogOpen,
      isAuthDialogDismissible,
      isAuthenticating,
      pendingAuthType,
      externalAuthState,
      qwenAuthState,
    ],
  );

  const actions = useMemo<AuthController['actions']>(
    () => ({
      setAuthState,
      onAuthError,
      closeAuthDialog,
      handleProviderSubmit,
      handleSubscriptionSubmit,
      openAuthDialog,
      cancelAuthentication,
    }),
    [
      setAuthState,
      onAuthError,
      closeAuthDialog,
      handleProviderSubmit,
      handleSubscriptionSubmit,
      openAuthDialog,
      cancelAuthentication,
    ],
  );

  return {
    authState,
    setAuthState,
    authError,
    onAuthError,
    isAuthDialogOpen,
    isAuthenticating,
    pendingAuthType,
    externalAuthState,
    qwenAuthState,
    closeAuthDialog,
    handleProviderSubmit,
    handleSubscriptionSubmit,
    openAuthDialog,
    cancelAuthentication,
    state,
    actions,
  };
};
