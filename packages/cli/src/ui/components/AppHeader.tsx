/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import { Box } from 'ink';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { findProviderByCredentials } from '@qwen-code/qwen-code-core/providers/all-providers.js';
import { resolveMetadataKey } from '@qwen-code/qwen-code-core/providers/provider-config.js';
import { Header, AuthDisplayType } from './Header.js';
import { Tips } from './Tips.js';
import { useSettings } from '../contexts/SettingsContext.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { resolveCustomBanner } from '../utils/customBanner.js';

// 【補足】このファイルの役割: 画面最上部のヘッダー領域（バナー = Header と、使い方のヒント = Tips）を組み立てる。
// 設定（SettingsContext）・実行時設定（ConfigContext）・UI 状態（UIStateContext）から
// 認証方式・モデル名・作業ディレクトリ・カスタムバナーを解決して Header に渡す。
// 主な呼び出し元: components/MainContent.tsx（履歴表示の先頭に描画）。

interface AppHeaderProps {
  version: string;
}

/**
 * Determine the auth display type based on auth type and configuration.
 *
 * 日本語
 * 認証方式（auth type）と接続設定から、ヘッダーに表示する認証種別ラベルを決める。
 * 【補足】判定順:
 *   1. authType 未設定 → UNKNOWN
 *   2. baseUrl と API キーの環境変数名から既知プロバイダー（core の all-providers）に一致し、
 *      メタデータキーが解決できればそのプロバイダーの表示名（例: Coding Plan 等）を返す
 *   3. それ以外は authType ごとの固定ラベル（Qwen Subscription / Qwen OAuth / API Key）
 * 戻り値が `AuthDisplayType | string` なのは、2 の場合に enum 以外の任意文字列を返すため。
 */
function getAuthDisplayType(
  authType?: AuthType,
  baseUrl?: string,
  apiKeyEnvKey?: string,
): AuthDisplayType | string {
  if (!authType) {
    return AuthDisplayType.UNKNOWN;
  }

  const matched = findProviderByCredentials(baseUrl, apiKeyEnvKey);
  if (matched && resolveMetadataKey(matched)) {
    return matched.label;
  }

  switch (authType) {
    case AuthType.QWEN_SUBSCRIPTION:
      return 'Qwen Subscription';
    case AuthType.QWEN_OAUTH:
      return AuthDisplayType.QWEN_OAUTH;
    default:
      return AuthDisplayType.API_KEY;
  }
}

export const AppHeader = ({ version }: AppHeaderProps) => {
  const settings = useSettings();
  const config = useConfig();
  const contentGeneratorConfig = config.getContentGeneratorConfig();
  const authType = contentGeneratorConfig?.authType;
  const { currentModel } = useUIState();
  const model = config.getModelsConfig().getModelDisplayName(currentModel);
  const targetDir = config.getTargetDir();
  const showBanner =
    !config.getScreenReader() && !settings.merged.ui?.hideBanner;
  const showTips = !(settings.merged.ui?.hideTips || config.getScreenReader());
  // 【補足】スクリーンリーダー（読み上げ）利用時は ASCII アートやヒントが読み上げの邪魔になるため、
  // バナーもヒントも出さない。settings.merged はユーザー/ワークスペース等の設定を統合した結果。

  const authDisplayType = getAuthDisplayType(
    authType,
    contentGeneratorConfig?.baseUrl,
    contentGeneratorConfig?.apiKeyEnvKey,
  );

  // Resolve once per (settings identity) — file reads and sanitization are
  // not free, and the merged settings reference is stable across renders
  // until a settings hot-reload swaps it.
  //
  // 日本語
  // 設定オブジェクトの同一性ごとに 1 回だけ解決する。ファイル読み込みとサニタイズ（無害化）は
  // タダではなく、統合済み設定の参照は設定のホットリロードで差し替わるまで再描画間で変わらないため。
  // 【補足】useMemo は依存配列 [showBanner, settings] が変わったときだけ再計算する React のフック。
  const resolvedBanner = useMemo(
    () => (showBanner ? resolveCustomBanner(settings) : undefined),
    [showBanner, settings],
  );

  // 【補足】サブスクリプション（QWEN_SUBSCRIPTION）利用時は Tips を出さない。
  // サブスクリプションプラン名は Header 側でラベルに付け足して表示する。
  return (
    <Box flexDirection="column">
      {showBanner && (
        <Header
          version={version}
          authDisplayType={authDisplayType}
          subscriptionPlan={
            authType === AuthType.QWEN_SUBSCRIPTION
              ? config.getSubscriptionPlan()
              : undefined
          }
          model={model}
          workingDirectory={targetDir}
          customAsciiArt={resolvedBanner?.asciiArt}
          customBannerTitle={resolvedBanner?.title}
          customBannerSubtitle={resolvedBanner?.subtitle}
        />
      )}
      {showTips && authType !== AuthType.QWEN_SUBSCRIPTION && <Tips />}
    </Box>
  );
};
