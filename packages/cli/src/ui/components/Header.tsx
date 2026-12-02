/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import Gradient from 'ink-gradient';
import {
  shortenPath,
  tildeifyPath,
} from '@qwen-code/qwen-code-core/utils/paths.js';
import { theme } from '../semantic-colors.js';
import { shortAsciiLogo } from './AsciiArt.js';
import { getAsciiArtWidth, getCachedStringWidth } from '../utils/textUtils.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { getRenderableGradientColors } from '../utils/gradientUtils.js';
import { pickAsciiArtTier } from '../utils/customBanner.js';
import { t } from '../../i18n/index.js';
import { formatVersionLabel } from '../../utils/version.js';

// 【補足】このファイルの役割: 起動時に表示するバナー（ヘッダー）の描画。
// 左に ASCII アートのロゴ（グラデーション付き）、右に枠付きの情報パネル
// （タイトル + バージョン / サブタイトル / 認証方式 | モデル名 / 作業ディレクトリ）を並べる。
// 端末幅が足りなければロゴを隠し、パネルだけを全幅で表示する。ユーザーは設定でロゴやタイトルを
// 差し替え可能（カスタムバナー: ../utils/customBanner.ts が解決・無害化した値を受け取る）。
// 主な呼び出し元: components/AppHeader.tsx（必要な値を Context から集めてこのコンポーネントに渡す）。

/**
 * Auth display type for the Header component.
 * Simplified representation of authentication method shown to users.
 *
 * 日本語
 * Header コンポーネントで使う認証の表示種別。
 * ユーザーに見せる認証方式を簡略化した表現。
 */
export enum AuthDisplayType {
  QWEN_OAUTH = 'qwen_oauth',
  CODING_PLAN = 'coding_plan',
  API_KEY = 'api_key',
  UNKNOWN = 'unknown',
}

// 【補足】表示種別を翻訳済みのラベルに変換する。enum に該当しない文字列（AppHeader.tsx が返す
// プロバイダー名など）はそのまま表示する。
function formatAuthDisplayType(
  authDisplayType?: AuthDisplayType | string,
): string {
  if (!authDisplayType || !authDisplayType.trim()) {
    return t('Unknown');
  }

  const value = authDisplayType.trim();
  switch (value) {
    case AuthDisplayType.QWEN_OAUTH:
      return t('Qwen OAuth');
    case AuthDisplayType.CODING_PLAN:
      return t('Coding Plan');
    case AuthDisplayType.API_KEY:
      return t('API Key');
    case AuthDisplayType.UNKNOWN:
      return t('Unknown');
    default:
      return authDisplayType;
  }
}

interface HeaderProps {
  /**
   * Width-aware override for the logo column. Each tier is a sanitized
   * ASCII string; the renderer picks `large` when it fits, then `small`,
   * then falls through to the default Qwen logo. Either tier may be
   * omitted: a missing tier simply skips that step.
   *
   * 日本語
   * ロゴ列を幅に応じて差し替えるための上書き指定。各 tier は無害化済みの ASCII 文字列。描画側は、収まるなら
   * `large`、次に `small`、どちらも無ければ既定の Qwen ロゴへ進む。どちらの tier も省略可能で、
   * 欠けている tier はその段階を飛ばすだけ。
   */
  customAsciiArt?: { small?: string; large?: string };
  /**
   * Sanitized replacement for the bold ">_ Qwen Code" title in the info
   * panel. The version suffix is always appended. When undefined or empty
   * the default title is used; the leading `>_` glyph is part of the
   * default brand and is dropped when a custom title is set.
   *
   * 日本語
   * 情報パネルの太字タイトル ">_ Qwen Code" を置き換える無害化済み文字列。バージョンの接尾辞は常に付く。
   * undefined または空なら既定のタイトルを使う。先頭の `>_` は既定ブランドの一部なので、
   * カスタムタイトル設定時には付けない。
   */
  customBannerTitle?: string;
  /**
   * Sanitized subtitle string rendered between the title and the
   * auth/model line. When undefined the existing blank spacer row is
   * preserved so unset users see the same layout as before.
   *
   * 日本語
   * タイトルと「認証/モデル」行の間に描画する無害化済みのサブタイトル。undefined のときは従来どおりの
   * 空行（スペーサー）を残し、未設定のユーザーには以前と同じレイアウトが見えるようにする。
   */
  customBannerSubtitle?: string;
  version: string;
  authDisplayType?: AuthDisplayType | string;
  subscriptionPlan?: 'plus' | 'pro';
  model: string;
  workingDirectory: string;
}

export const Header: React.FC<HeaderProps> = ({
  customAsciiArt,
  customBannerTitle,
  customBannerSubtitle,
  version,
  authDisplayType,
  subscriptionPlan,
  model,
  workingDirectory,
}) => {
  const { columns: terminalWidth } = useTerminalSize();

  const formattedAuthType = formatAuthDisplayType(authDisplayType);
  const versionLabel = formatVersionLabel(version);

  // Calculate available space properly:
  // First determine if logo can be shown, then use remaining space for path
  // 利用可能な幅をきちんと計算する:
  // まずロゴを表示できるかを決め、残りの幅をパスの表示に使う
  const containerMarginX = 2; // marginLeft + marginRight on the outer container （外側コンテナの左右マージン）
  const logoGap = 2; // Gap between logo and info panel （ロゴと情報パネルの間隔）
  const infoPanelPaddingX = 1;
  const infoPanelBorderWidth = 2; // left + right border （左右の枠線）
  const infoPanelChromeWidth = infoPanelBorderWidth + infoPanelPaddingX * 2;
  const minPathLength = 40; // Minimum readable path length （読める最小のパス長）
  const minInfoPanelWidth = minPathLength + infoPanelChromeWidth;

  const availableTerminalWidth = Math.max(
    0,
    terminalWidth - containerMarginX * 2,
  );

  // Two distinct fallback paths:
  //   - User supplied a custom tier and at least one tier fits → render that.
  //   - User supplied custom art but neither tier fits → hide the logo column.
  //     Falling back to the bundled QWEN logo here would silently undo a
  //     white-label deployment on narrow terminals.
  //   - User supplied no custom art → fall through to `shortAsciiLogo` and let
  //     the existing width gate decide whether to show or hide it.
  //
  // 日本語
  // 2 つの異なるフォールバック経路:
  //   - ユーザーがカスタム tier を指定し、少なくとも 1 つの tier が収まる → それを描画する。
  //   - ユーザーがカスタムアートを指定したが、どの tier も収まらない → ロゴ列を隠す。
  //     ここで同梱の QWEN ロゴにフォールバックすると、狭い端末でホワイトラベル（独自ブランド）の
  //     展開を黙って取り消してしまう。
  //   - ユーザーがカスタムアートを指定していない → `shortAsciiLogo` に進み、既存の幅判定に表示/非表示を任せる。
  // 【注意: 実装との差異】「2 つの経路」と書かれているが、列挙されている（そして実装されている）のは 3 通り。
  // 実装は箇条書きの 3 通りどおりに動く（displayLogo = customTier ?? (hasCustomArt ? '' : shortAsciiLogo)）。
  const hasCustomArt = Boolean(customAsciiArt?.small || customAsciiArt?.large);
  const customTier = pickAsciiArtTier(
    customAsciiArt?.small,
    customAsciiArt?.large,
    availableTerminalWidth,
    logoGap,
    minInfoPanelWidth,
    getAsciiArtWidth,
  );
  const displayLogo = customTier ?? (hasCustomArt ? '' : shortAsciiLogo);
  const logoWidth = getAsciiArtWidth(displayLogo);

  // Check if we have enough space for logo + gap + minimum info panel.
  // When `displayLogo` is empty (custom art too wide for both tiers) showLogo
  // will be false, hiding the column entirely.
  // ロゴ + 間隔 + 情報パネルの最小幅が収まるかを確認する。
  // `displayLogo` が空（カスタムアートがどちらの tier でも広すぎる）なら showLogo は false になり、列ごと隠れる。
  const showLogo =
    displayLogo !== '' &&
    availableTerminalWidth >= logoWidth + logoGap + minInfoPanelWidth;

  // Calculate available width for info panel (use all remaining space)
  // Cap at 60 when in two-column layout (with logo)
  // 情報パネルに使える幅を計算する（残りの幅をすべて使う）
  // 2 列レイアウト（ロゴあり）のときは 60 を上限にする
  const maxInfoPanelWidth = 60;
  const availableInfoPanelWidth = showLogo
    ? Math.min(availableTerminalWidth - logoWidth - logoGap, maxInfoPanelWidth)
    : availableTerminalWidth;

  // Calculate max path lengths (subtract padding/borders from available space)
  // パスの最大長を計算する（利用可能幅から余白と枠線を引く）
  const maxPathLength = Math.max(
    0,
    availableInfoPanelWidth - infoPanelChromeWidth,
  );

  const infoPanelContentWidth = Math.max(
    0,
    availableInfoPanelWidth - infoPanelChromeWidth,
  );
  // 【補足】サブスクリプション利用時は「Qwen Pro | [Qwen Subscription] モデル名」の形（プラン名は先頭を大文字化）。
  // それ以外は「認証種別 | モデル名」。" (/model to change)" のヒントは幅に収まるときだけ付ける。
  const authModelText =
    authDisplayType === 'Qwen Subscription'
      ? `${subscriptionPlan ? `Qwen ${subscriptionPlan.charAt(0).toUpperCase() + subscriptionPlan.slice(1)} | ` : ''}[Qwen Subscription] ${model}`
      : `${formattedAuthType} | ${model}`;
  const modelHintText = ' (/model to change)';
  const showModelHint =
    infoPanelContentWidth > 0 &&
    getCachedStringWidth(authModelText + modelHintText) <=
      infoPanelContentWidth;

  // Now shorten the path to fit the available space
  // パスを利用可能な幅に収まるよう短縮する
  // 【補足】tildeifyPath でホームディレクトリを `~` に置き換え、shortenPath で中間を省略する。
  // それでも長ければ先頭から切り詰める。
  const tildeifiedPath = tildeifyPath(workingDirectory);
  const shortenedPath = shortenPath(tildeifiedPath, Math.max(3, maxPathLength));
  const displayPath =
    maxPathLength <= 0
      ? ''
      : shortenedPath.length > maxPathLength
        ? shortenedPath.slice(0, maxPathLength)
        : shortenedPath;

  // 【補足】テーマのグラデーション色が描画可能ならロゴを ink-gradient で彩色する（不可なら単色の Text）。
  const gradientColors = getRenderableGradientColors(theme.ui.gradient, [
    theme.text.secondary,
    theme.text.link,
    theme.text.accent,
  ]);

  // 【補足】JSX 内の既存コメントの訳:
  // - 左側: ASCII ロゴ（十分な幅があるときだけ）／ ロゴと情報パネルの間の固定の間隔
  // - 右側: 情報パネル（幅は可変、2 列レイアウトでは最大 60）
  // - タイトル行: customBannerTitle（無害化済み）か既定の ">_ Qwen Code"。バージョンの接尾辞は常に付く。
  // - サブスクリプション利用時のヘッダーは既定の空行を省くが、カスタムのサブタイトルは残す。
  // - 認証とモデルの行 ／ ディレクトリの行
  return (
    <Box
      flexDirection="row"
      alignItems="center"
      marginX={containerMarginX}
      width={availableTerminalWidth}
    >
      {/* Left side: ASCII logo (only if enough space) */}
      {showLogo && (
        <>
          <Box flexShrink={0}>
            {gradientColors ? (
              <Gradient colors={gradientColors}>
                <Text>{displayLogo}</Text>
              </Gradient>
            ) : (
              <Text>{displayLogo}</Text>
            )}
          </Box>
          {/* Fixed gap between logo and info panel */}
          <Box width={logoGap} />
        </>
      )}

      {/* Right side: Info panel (flexible width, max 60 in two-column layout) */}
      <Box
        flexDirection="column"
        borderStyle="single"
        borderColor={theme.border.default}
        paddingX={infoPanelPaddingX}
        flexGrow={showLogo ? 0 : 1}
        width={showLogo ? availableInfoPanelWidth : undefined}
      >
        {/* Title line: customBannerTitle (already sanitized) or the default
            ">_ Qwen Code" brand. Version suffix is always appended. */}
        <Text>
          <Text bold color={theme.text.accent}>
            {customBannerTitle ? customBannerTitle : '>_ Qwen Code'}
          </Text>
          <Text color={theme.text.secondary}> ({versionLabel})</Text>
        </Text>
        {/* Subscription headers omit the default spacer, while custom subtitles remain. */}
        {customBannerSubtitle ? (
          <Text color={theme.text.secondary}>{customBannerSubtitle}</Text>
        ) : authDisplayType === 'Qwen Subscription' ? null : (
          <Text> </Text>
        )}
        {/* Auth and Model line */}
        <Text>
          <Text color={theme.text.secondary}>{authModelText}</Text>
          {showModelHint && (
            <Text color={theme.text.secondary}>{modelHintText}</Text>
          )}
        </Text>
        {/* Directory line */}
        <Text color={theme.text.secondary}>{displayPath}</Text>
      </Box>
    </Box>
  );
};
