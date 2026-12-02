/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useMemo } from 'react';
import { Box, useIsScreenReaderEnabled } from 'ink';
import { theme } from '../../semantic-colors.js';
import {
  getSafeLowColorFrameBase,
  interpolateColor,
  resolveColor,
} from '../../themes/color-utils.js';
import { isLowColorDepth } from '../../utils/terminalUtils.js';
import { getBorderStyle } from '../../utils/borderStyles.js';

const INPUT_FRAME_TEXT_BLEND = 0.5;

export type InputFrameWidth = React.ComponentProps<typeof Box>['width'];
type InputFrameBorderText = React.ComponentProps<typeof Box>['borderText'];

export interface InputFrameProps {
  children: React.ReactNode;
  active?: boolean;
  width?: InputFrameWidth;
  /** Optional label embedded at the right end of the top border. */
  // 上の枠線の右端に埋め込む任意のラベル。
  title?: string;
}

/**
 * Resolve the canonical input-frame color without coupling it to prompt status
 * or permission mode. The semantic input border keeps compatibility with the
 * previous theme input color while the component itself remains transparent.
 */
// プロンプトの状態や権限モードと独立して、共通の入力枠の色を決定する。
// 用途別の入力枠色は従来のテーマの入力色との互換性を維持し、コンポーネント本体は透明に保つ。
export function resolveInputFrameColor(
  terminalBg: string,
  isLowColor: boolean,
): string {
  const baseColor = isLowColor
    ? getSafeLowColorFrameBase(terminalBg) || theme.border.default
    : resolveColor(theme.border.input) || theme.border.input;
  const textColor = resolveColor(theme.text.primary) || theme.text.primary;

  if (baseColor.startsWith('#') && textColor.startsWith('#')) {
    return (
      interpolateColor(baseColor, textColor, INPUT_FRAME_TEXT_BLEND) ||
      baseColor
    );
  }

  return baseColor;
}

/**
 * The single visual surface for standalone text inputs. It intentionally does
 * not expose background or per-callsite border overrides.
 */
// 独立したテキスト入力欄に共通の外観を提供する。
// 背景色や呼び出し元ごとの枠線の上書きは意図的に指定できない。
export function InputFrame({
  children,
  active = true,
  width = '100%',
  title,
}: InputFrameProps): React.JSX.Element {
  const isScreenReaderEnabled = useIsScreenReaderEnabled();
  const terminalBg = theme.background.primary || 'black';
  const borderColor = active
    ? resolveInputFrameColor(terminalBg, isLowColorDepth())
    : theme.border.default;
  // The label uses the accent color so it reads as a name rather than as part
  // of the line; the renderer still dims it with the border when inactive.
  // Read outside the memo so a theme switch refreshes the label color.
  // ラベルが枠線の一部ではなく名前として読めるよう、アクセント色を使う。
  // 非アクティブ時は描画側が枠線とともに淡くする。
  // テーマが切り替わると色も更新されるよう、メモ化の外で読む。
  const labelColor = theme.text.accent;
  // Memoised: Ink compares style values shallowly, so a fresh object on every
  // render would mark the prompt box dirty on each keystroke.
  // Ink はスタイルを浅く比較するのでメモ化する。
  // 毎回新しいオブジェクトを渡すとキー入力のたびにプロンプトの枠が再描画対象になる。
  const borderText = useMemo<InputFrameBorderText>(
    () =>
      title
        ? {
            content: title,
            position: 'top',
            align: 'end',
            padding: 1,
            color: labelColor,
          }
        : undefined,
    [title, labelColor],
  );

  return (
    <Box
      flexDirection="row"
      alignItems="flex-start"
      borderStyle={isScreenReaderEnabled ? undefined : getBorderStyle('input')}
      borderLeft={false}
      borderRight={false}
      borderTop={!isScreenReaderEnabled}
      borderBottom={!isScreenReaderEnabled}
      borderColor={borderColor || undefined}
      // Dim while unfocused so focus is legible at a glance, not just by hue.
      // フォーカスが外れたら淡く表示し、色相の違いだけに頼らず状態を見分けられるようにする。
      borderDimColor={!active}
      borderText={borderText}
      width={width}
      paddingX={1}
    >
      {children}
    </Box>
  );
}
