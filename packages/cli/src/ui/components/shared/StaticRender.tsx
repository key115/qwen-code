/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 仮想化リスト（VirtualizedList.tsx）が各行（履歴アイテム）を
// 固定幅の Box で包むための薄いラッパーコンポーネント StaticRender を提供する。
// 主な利用元は同ディレクトリの VirtualizedList.tsx（MainContent.tsx → ScrollableList →
// VirtualizedList の経路で会話履歴の各行に使われる）。
// 「再描画を止める」本体は MainContent 側の memo(HistoryItemDisplay) であり、
// ここは安定したレイアウト箱を与えるのが主目的。
import { memo } from 'react';
import type React from 'react';
import { Box } from 'ink';

interface StaticRenderProps {
  children: React.ReactElement;
  width?: number | string;
}
// 【補足】width は数値（列数）または '100%' のような文字列を受け付けるユニオン型。
// Java のように型ごとにオーバーロードを用意せず、1 つのプロパティで両方を表現する TypeScript の書き方。

/**
 * Wraps a child in a fixed-width `<Box>` so completed history items in the
 * virtualized list have a stable layout box. The actual "freeze" of unchanged
 * items is delivered by `memo(HistoryItemDisplay)` one level deeper (the
 * `VirtualHistoryItem` wrapper in `MainContent`): a stable history item
 * reference makes React reconcile that subtree to a no-op.
 *
 * Note: this is NOT output caching like gemini-cli's `@jrichman/ink`
 * `StaticRender` export. The reference-equality comparator below is a
 * cheap belt-and-braces check; the parent's `renderedItems` `useMemo`
 * normally allocates fresh JSX on every recompute, so the comparator
 * rarely matches for in-viewport items. The real bail-out happens deeper.
 *
 * 日本語
 * 子要素を固定幅の `<Box>` で包み、仮想化リスト内の確定済み履歴アイテムに
 * 安定したレイアウト箱を与える。変化しないアイテムを実際に「凍結」しているのは
 * 1 階層深い `memo(HistoryItemDisplay)`（`MainContent` 内の `VirtualHistoryItem` ラッパー）で、
 * 履歴アイテムの参照が変わらなければ React はそのサブツリーの差分適用（reconcile）を何もせずに終える。
 *
 * 注意: これは gemini-cli の `@jrichman/ink` が提供する `StaticRender` のような出力キャッシュではない。
 * 下の参照等価（===）による比較関数は安価な念のためのチェックにすぎない。親の `renderedItems` の
 * `useMemo` は再計算のたびに新しい JSX を生成するのが普通なので、ビューポート内のアイテムでは
 * この比較関数が一致することはまれ。本当の描画スキップはもっと深い階層で起きる。
 *
 * 【補足】memo の第 2 引数は「前回と次回の props が等しければ true を返す」比較関数。
 * true のとき React はこのコンポーネントの再レンダリングをスキップする（Java の equals に近い役割）。
 */
const StaticRender = memo(
  ({ children, width }: StaticRenderProps) => (
    <Box width={width} flexDirection="column" flexShrink={0}>
      {children}
    </Box>
  ),
  (prev, next) => prev.children === next.children && prev.width === next.width,
);

StaticRender.displayName = 'StaticRender';

export { StaticRender };
