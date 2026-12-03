/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { type ReactNode } from 'react';
import { type Styles } from '../styles.js';

// 【補足】このファイルの役割: 元の Ink にある <StaticRender> コンポーネントの互換版（shim）。
// ink/index.ts から公開され、src/ui/components/shared/VirtualizedList.tsx などが使う。
// 実体は幅を固定した縦並びの <ink-box>（Ink の内部要素。ブラウザーの div に相当）で子要素を包むだけ。

export type Props = {
  /**
   * Content to render inside the static render zone.
   */
  // 静的な描画領域に表示する内容。
  readonly children: ReactNode;
  /**
   * Width constraint for the render area.
   */
  // 描画領域の幅の制約。
  readonly width: number;
  /**
   * Optional styles to apply to the container.
   */
  // コンテナーに適用する任意のスタイル。
  readonly style?: Styles;
};

/**
 * Compat shim for ink's `<StaticRender>` component.
 *
 * The real ink `<StaticRender>` renders content into a fixed-width "static"
 * output zone above the live render area. The ink engine does not have that
 * zone, so this shim renders children inside a plain column flex-box with the
 * given width applied via `width` style, giving equivalent layout for typical
 * static-content use cases.
 */
// Ink の StaticRender の互換実装。
// 元のコンポーネントは更新中の領域の上に固定幅の静的出力欄を持つが、このエンジンには同じ領域がない。
// 代わりに width で指定した幅の縦方向のフレックスボックス内に子を描き、一般的な静的コンテンツで同等の配置にする。
// 【補足】style を後ろに展開（スプレッド構文 ...style）しているので、呼び出し側の style が
// flexDirection や width を上書きできる。
export function StaticRender({ children, width, style }: Props): ReactNode {
  return (
    <ink-box style={{ flexDirection: 'column', width, ...style }}>
      {children}
    </ink-box>
  );
}

export default StaticRender;
