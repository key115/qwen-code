/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  IdeClient,
  IdeConnectionEvent,
  IdeConnectionType,
  logIdeConnection,
  type Config,
} from '@qwen-code/qwen-code-core';
import { type LoadedSettings } from '../config/settings.js';
import { getSubscriptionStartupFallbackModel } from '../config/modelProvidersScope.js';
import { performInitialAuth } from './auth.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { subscriptionModelUnavailable } from '@qwen-code/qwen-code-core/qwen/subscription-models.js';
import { validateTheme } from './theme.js';
import { initializeI18n, resolveLanguageSetting } from '../i18n/index.js';

// 【補足】このファイルの役割: React（Ink）UI を描画する前に行う起動時初期化のまとめ役。
// i18n の初期化 → 初回認証（./auth.ts の performInitialAuth）→ テーマ検証（./theme.ts）→
// IDE 接続（connectIdeForStartup）の順に実行し、その結果を InitializationResult として返す。
// 主な呼び出し元: packages/cli/src/llm.tsx（initializeApp() を呼ぶ）、
// packages/cli/src/startup/startup-prefetch.ts（connectIdeForStartup() だけを描画後に遅延実行する経路）。

// 【補足】initializeApp() の結果。UI 側はこれを見て認証ダイアログやエラー表示を決める。
// - authError: 初回認証のエラーメッセージ（成功・未実施なら null）
// - authNotice: エラーではなく「お知らせ」として表示すべき認証メッセージ（サブスクリプションのモデル利用不可など）
// - skipStartupAuthDialog: 起動時の認証ダイアログを出さないフラグ
// - themeError: テーマ検証のエラー
// - shouldOpenAuthDialog: 認証ダイアログを開くべきか
// - memoryFileCount: 読み込まれたメモリーファイル（QWEN.md 等のコンテキストファイル）の数
// `?:` はオプショナルプロパティ（存在しない可能性がある。Java の null 許容フィールドに近い）。
export interface InitializationResult {
  authError: string | null;
  authNotice?: string;
  skipStartupAuthDialog?: boolean;
  themeError: string | null;
  shouldOpenAuthDialog: boolean;
  memoryFileCount: number;
}

export interface InitializeAppOptions {
  /**
   * When true, skip the awaited IDE connection inside initializeApp().
   * Ordinary interactive TUI startup uses this so IDE IPC can run after first
   * paint; non-TUI paths leave it false so the first request keeps IDE context.
   *
   * 日本語
   * true のとき、initializeApp() 内で IDE 接続を await しない（待たない）。
   * 通常の対話型 TUI 起動ではこれを使い、IDE との IPC を最初の描画（first paint）の後に回す。
   * TUI 以外の経路では false のままにして、最初のリクエストが IDE のコンテキストを確実に持てるようにする。
   */
  deferIdeConnection?: boolean;
  // 【補足】true なら、サブスクリプション認証の起動時に保存済みモデルへのフォールバックを許可する。
  allowSubscriptionStartupFallback?: boolean;
  // 【補足】true なら、一覧にないサブスクリプションモデルも推論ゲートウェイ側の判定に委ねて許可する。
  allowUnlistedSubscriptionModel?: boolean;
}

/**
 * Establishes the startup IDE connection and records the connection telemetry.
 *
 * Callers choose whether to await this on the startup critical path. Headless,
 * stream-json, and ACP/Zed await it before their first request; ordinary TUI
 * startup schedules it post-render through startup prefetch.
 *
 * 日本語
 * 起動時の IDE 接続を確立し、接続のテレメトリーを記録する。
 *
 * これを起動のクリティカルパス上で await するかどうかは呼び出し側が決める。
 * ヘッドレス、stream-json、ACP/Zed の各経路は最初のリクエストの前に await する。
 * 通常の TUI 起動では、startup prefetch（packages/cli/src/startup/startup-prefetch.ts）経由で
 * 描画後に実行するようスケジュールする。
 */
export async function connectIdeForStartup(config: Config): Promise<void> {
  // 【補足】IDE モードが無効なら何もしない。IdeClient はシングルトン（getInstance）で、
  // connect() で IDE 拡張（VS Code コンパニオン等）との接続を確立する。
  if (!config.getIdeMode()) return;

  const ideClient = await IdeClient.getInstance();
  await ideClient.connect();
  logIdeConnection(config, new IdeConnectionEvent(IdeConnectionType.START));
}

/**
 * Orchestrates the application's startup initialization.
 * This runs BEFORE the React UI is rendered.
 * @param config The application config.
 * @param settings The loaded application settings.
 * @returns The results of the initialization.
 *
 * 日本語
 * アプリケーションの起動時初期化を取りまとめる。
 * React UI が描画される「前」に実行される。
 * - config: アプリケーション設定。
 * - settings: 読み込み済みのアプリケーション設定。
 * - 戻り値: 初期化の結果。
 */
export async function initializeApp(
  config: Config,
  settings: LoadedSettings,
  options: InitializeAppOptions = {},
): Promise<InitializationResult> {
  // Initialize i18n system
  // i18n（多言語化）システムを初期化する。以降の t() による翻訳がこの言語設定に従う。
  await initializeI18n(
    resolveLanguageSetting(settings.merged.general?.language as string),
  );

  // Use authType from modelsConfig which respects CLI --auth-type argument
  // over settings.security.auth.selectedType
  // modelsConfig から authType を取得する。これは settings.security.auth.selectedType よりも
  // CLI 引数 --auth-type を優先した値になっている。
  const authType = config.getModelsConfig().getCurrentAuthType();
  const subscriptionFallbackModel = options.allowSubscriptionStartupFallback
    ? getSubscriptionStartupFallbackModel(settings, authType, config)
    : undefined;
  const authError = await performInitialAuth(
    config,
    authType,
    subscriptionFallbackModel,
    options.allowUnlistedSubscriptionModel &&
      Boolean(settings.merged.model?.name),
  );
  // 【補足】サブスクリプション認証を選んでいるのに、Config 上の認証方式が確定していない（認証が成立していない）状態。
  const inactiveSubscription =
    authType === AuthType.QWEN_SUBSCRIPTION && !config.getAuthType();
  // 【補足】その状態で、エラー内容が「現在のモデルがサブスクリプションで利用不可」というものなら、
  // エラーではなくお知らせ（authNotice）として扱う。
  const authNotice =
    inactiveSubscription &&
    authError?.includes(subscriptionModelUnavailable(config.getModel()))
      ? authError
      : undefined;
  // 【補足】未サインイン等（authError が null）またはお知らせ扱いの場合は、起動時の認証ダイアログを抑止する。
  const skipStartupAuthDialog =
    inactiveSubscription && (authError === null || authNotice !== undefined);

  const themeError = validateTheme(settings);

  // 【補足】認証方式が明示指定されていない（CLI 引数・設定で決まっていない）か、認証エラーがあればダイアログを開く。
  // `!!` は値を boolean に変換するイディオム。
  const shouldOpenAuthDialog =
    !config.getModelsConfig().wasAuthTypeExplicitlyProvided() || !!authError;

  if (!options.deferIdeConnection) {
    await connectIdeForStartup(config);
  }

  // 【補足】`...(cond ? { key } : {})` はスプレッド構文で「条件が真のときだけプロパティを含める」書き方。
  // これにより authNotice / skipStartupAuthDialog は不要なら undefined ではなくキーごと省略される。
  return {
    authError,
    ...(authNotice ? { authNotice } : {}),
    ...(skipStartupAuthDialog ? { skipStartupAuthDialog } : {}),
    themeError,
    shouldOpenAuthDialog,
    memoryFileCount: config.getMemoryFileCount(),
  };
}
