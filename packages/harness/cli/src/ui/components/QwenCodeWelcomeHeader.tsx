/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { memo, useEffect } from 'react';
import { Box, Text } from 'ink';
import tinygradient from 'tinygradient';
import { getDisplayString, tildeifyPath } from '@qwen-code/core';
import { QWEN_CODE_LOGO } from '../../brand.js';
import type { CliWelcomeHeaderProps } from './WelcomeHeaderProps.js';
import { useConfig, useModel } from '../contexts/ConfigContext.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { useI18nService } from '../i18n/index.js';
import { theme } from '../semantic-colors.js';

// 【補足】このファイルの役割: CLI 起動時に表示するウェルカムヘッダー（ロゴ、CLI 名とバージョン、
// 使用中のモデル名、作業ディレクトリ、起動時のヒント）を描画するコンポーネント。
// - 呼び出し元: AppHeader.tsx（headerProps をそのまま渡す）。
// - 端末幅に応じてロゴ・枠線・ヒントの表示有無を切り替える（狭い端末でも崩れないように）。
// - ロゴはテーマのグラデーション色を 1 文字ずつ Text の色として塗って表現する。

// 【補足】ロゴ（ASCII アート）の表示幅（桁数）。グラデーションの色をこの幅に沿って分割する。
const LOGO_WIDTH = 37;
// 【補足】ロゴを行ごとに分割し、各行を 1 文字ずつの配列にしたもの。
// Array.from を使うのは、サロゲートペアなど複数コード単位の文字を 1 文字として扱うため（split('') だと壊れる）。
const LOGO_ROWS = QWEN_CODE_LOGO.split('\n').map((line) => Array.from(line));

// ink-gradient relies on Transform, which the cell-based Ink engine ignores.
// Use native Text colors, sampled across this fixed ASCII asset, instead.
// ink-gradient はセル単位の Ink エンジンが扱わない Transform に依存する。
// この固定の ASCII アートの位置ごとに色を選び、Text 自体の色で表示する。
function QwenCodeLogoComponent({
  gradient,
  fallbackColor,
}: {
  gradient: string[] | undefined;
  fallbackColor: string;
}) {
  // 【補足】グラデーションの色が 2 色以上あるときだけ補間器（tinygradient）を作り、
  // ロゴの各列（0〜LOGO_WIDTH-1）に対応する色を 16 進文字列で前計算する。
  // 色が足りなければ colors は undefined になり、各行を単色（gradient[0] か fallbackColor）で描画する。
  const scale =
    gradient && gradient.length >= 2 ? tinygradient(gradient) : undefined;
  const colors = scale
    ? Array.from({ length: LOGO_WIDTH }, (_, col) =>
        scale.rgbAt(col / (LOGO_WIDTH - 1)).toHexString(),
      )
    : undefined;

  return (
    <Box
      width={LOGO_WIDTH}
      flexShrink={0}
      marginRight={2}
      flexDirection="column"
    >
      {LOGO_ROWS.map((characters, row) => (
        <Text key={row} color={gradient?.[0] ?? fallbackColor}>
          {colors
            ? characters.map((character, col) => (
                <Text key={col} color={colors[col]}>
                  {character}
                </Text>
              ))
            : characters.join('')}
        </Text>
      ))}
    </Box>
  );
}

// 【補足】memo は props が変わらない限り再描画をスキップする React の最適化。
// ロゴは 1 文字ごとに Text 要素を作り描画コストが高いため、メモ化しておく。
const QwenCodeLogo = memo(QwenCodeLogoComponent);

export function QwenCodeWelcomeHeader({
  cliDisplayName,
  terminalWidth,
  versionLabel,
  tips,
}: CliWelcomeHeaderProps) {
  const config = useConfig();
  const { currentModel } = useUIState();
  const listed = useModel(config, currentModel);
  const i18n = useI18nService();
  // 【補足】モデル一覧から表示用の名前を引き、モデル未設定なら「—」を表示する。
  const model = currentModel ? getDisplayString(listed, currentModel) : '—';
  // The startup header spans the terminal. Choose its layout on the first
  // render so transcript remounts cannot print an unmeasured header to scrollback.
  // 起動時のヘッダーは端末の全幅を使う。
  // 履歴の再マウント時に未測定のヘッダーがスクロールバックへ書き出されないよう、初回描画で配置を決める。
  const showLogo = terminalWidth >= 85;
  const showBorder = terminalWidth >= 24;
  const showTips = tips !== undefined && terminalWidth >= 40;
  // 【補足】ヒントを実際に表示したときだけ markShown() を呼び、表示回数を記録させる
  // （hooks/useTips.ts が起動 1 回につき 1 回数え、上限 10 回に達したらヒントを出さなくなる）。
  // 狭い端末でヒントを非表示にした起動は回数に数えない。useEffect は描画後に副作用を実行する React のフックで、
  // 依存配列 [showTips, markTipsShown] が変わったときだけ再実行される。
  const markTipsShown = tips?.markShown;
  useEffect(() => {
    if (showTips) markTipsShown?.();
  }, [showTips, markTipsShown]);

  return (
    <Box
      width={terminalWidth}
      maxWidth="100%"
      flexDirection="column"
      marginTop={1}
      marginBottom={1}
      paddingX={1}
    >
      <Box alignItems="center">
        {showLogo && (
          <QwenCodeLogo
            gradient={theme.ui.gradient}
            fallbackColor={theme.text.accent}
          />
        )}
        <Box
          flexDirection="column"
          flexGrow={1}
          flexShrink={1}
          minWidth={0}
          maxWidth={60}
          borderStyle={showBorder ? 'round' : undefined}
          borderColor={theme.border.default}
          paddingX={showBorder ? 1 : 0}
        >
          <Text wrap="truncate-end">
            <Text bold color={theme.text.accent}>
              {'>_ '}
              {cliDisplayName}
            </Text>
            <Text color={theme.text.secondary}> ({versionLabel})</Text>
          </Text>
          <Text> </Text>
          <Text color={theme.text.secondary} wrap="truncate-end">
            {i18n.get('home.model', { model })}
          </Text>
          <Text color={theme.text.secondary} wrap="truncate-end">
            {tildeifyPath(config.getTargetDir())}
          </Text>
        </Box>
      </Box>
      {showTips && (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color={theme.text.primary} wrap="truncate-end">
            {tips.title}
          </Text>
          {tips.lines.map((line, index) => (
            <Text key={index} color={theme.text.secondary} wrap="truncate-end">
              {line}
            </Text>
          ))}
        </Box>
      )}
    </Box>
  );
}
