/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 一覧 UI などで「選択中の項目」の文字をテーマの選択色
// （またはグラデーション）で描画するための部品。
// - SelectionText: 選択中テキストを描くコンポーネント。ModelSelector.tsx、AgentBrowser.tsx、
//   shared/SettingsListPanel.tsx などで使われる。
// - SelectionGradient: 子要素内の文字列を 1 文字ずつ色分けしてグラデーションにする下位部品。
import { Children, cloneElement, isValidElement, type ReactNode } from 'react';
import { Text, type TextProps } from 'ink';
import tinygradient from 'tinygradient';
import { theme } from '../semantic-colors.js';

/** Preserve the original child styling when a theme has no selection gradient. */
// テーマに選択用グラデーションがないときは、子要素の元の装飾を保持する。
export function SelectionGradient({
  colors,
  children,
}: {
  colors?: string[];
  children: ReactNode;
}) {
  if (!colors || colors.length < 2) return <>{children}</>;

  // Like the header logo, use native Text colors: the cell renderer does not
  // apply ink-gradient's Transform. Sampling code points only determines hue;
  // Ink still owns all text measurement, wrapping and truncation.
  // セル描画は ink-gradient の Transform を適用しないため、ヘッダーのロゴと同じように Text 自体に色を付ける。
  // コードポイントごとの位置は色合いを決めるためだけに使い、寸法の計算、折り返し、切り詰めは Ink に任せる。
  const gradient = tinygradient(colors);
  // 【補足】paint は React の子要素ツリーを再帰的にたどって色を付ける関数。
  // 1. 文字列・数値なら 1 文字ずつ <Text> に分け、文字位置の割合（0〜1）でグラデーション色を割り当てる。
  // 2. React 要素なら cloneElement で props はそのままに、子要素だけを paint で塗り直したものに差し替える。
  // 3. それ以外（null、真偽値など）はそのまま返す。
  // 例: 5 文字の "Hello" なら index/4 = 0, 0.25, 0.5, 0.75, 1 の位置の色が順に付く。
  const paint = (node: ReactNode): ReactNode => {
    if (typeof node === 'string' || typeof node === 'number') {
      const characters = Array.from(String(node));
      return characters.map((character, index) => (
        <Text
          key={index}
          color={gradient
            .rgbAt(index / Math.max(1, characters.length - 1))
            .toHexString()}
        >
          {character}
        </Text>
      ));
    }
    if (isValidElement<{ children?: ReactNode }>(node)) {
      return cloneElement(
        node,
        undefined,
        Children.map(node.props.children, paint),
      );
    }
    return node;
  };
  return <>{Children.map(children, paint)}</>;
}

export function SelectionText({
  children,
  color,
  ...props
}: Omit<TextProps, 'color'> & { color?: string }) {
  // 【補足】選択色はテーマの ui.selection、未定義ならステータスの成功色で代用する（?? は null/undefined 時の既定値）。
  // 呼び出し側が選択色以外の color を明示した場合はグラデーションを無効化（colors=undefined）し、その色を優先する。
  const selectionColor = theme.ui.selection ?? theme.status.success;
  return (
    <SelectionGradient
      colors={
        color && color !== selectionColor
          ? undefined
          : theme.ui.selectionGradient
      }
    >
      <Text color={color ?? selectionColor} {...props}>
        {children}
      </Text>
    </SelectionGradient>
  );
}
