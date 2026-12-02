/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text, type BoxProps, type TextProps } from 'ink';
import type { ReactNode } from 'react';
import type {
  ModRenderElement,
  ModRenderNode,
  ModRenderProps,
} from '@qwen-code/qwen-code-core/mods/render-tree.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { ModBand as ModBandAnswer } from '../../services/interactive-mod-session.js';
import { theme } from '../semantic-colors.js';
import {
  MOD_BAND_BORDERS,
  MOD_BAND_RESERVED_COLUMNS,
  cleanModBandText,
  modBandBold,
  modBandChildKeys,
  modBandColor,
  modBandLayout,
  modBandMaxLines,
  modBandProgress,
  modBandScrolls,
  modBandWrap,
  type ModBandPalette,
} from '../utils/mod-band-tree.js';
import { ErrorBoundary } from './shared/ErrorBoundary.js';

// 【補足】このファイルの役割: Mods（ユーザー拡張）の `ui.render` フックが返した描画ツリー
// （ModRenderElement: Box / Text / Progress などのノードからなる木構造）を、Ink の
// <Box> / <Text> に変換して入力プロンプトの上の「バンド（band）」領域に描画する。
// 呼び出し元: packages/cli/src/ui/components/Composer.tsx（useModBand() で得たバンドを渡す）。
// props の解釈（色・レイアウト・折り返し・行数制限など）は ../utils/mod-band-tree.js 側にあり、
// このファイルはそれを Ink の props に組み立てて再帰的に描くだけ。
const logger = createDebugLogger('MODS');

// Ink's border styles by name, and Claude Code's own beside them.
// Ink の枠線スタイルを名前で引けるようにしたもの。Claude Code 独自のスタイルも並べて持つ。
const BORDERS: Record<string, BoxProps['borderStyle']> = MOD_BAND_BORDERS;

// The theme keys follow Ink's active theme.
// テーマのキー（text / success など）は、Ink 上で有効な現在のテーマに追従する。
// 【補足】定数ではなく関数にしているのは、テーマ切り替え後も呼ぶたびに最新の色を返すため。
const palette = (): ModBandPalette => ({
  text: theme.text.primary,
  subtle: theme.text.secondary,
  success: theme.status.success,
  error: theme.status.error,
  warning: theme.status.warning,
  accent: theme.text.accent,
});

// 【補足】Mod の Box ノードの props を Ink の BoxProps に変換する。
// `...(条件 && {...})` は条件が真のときだけそのプロパティを展開する TypeScript/JS の慣用句
// （false を展開しても何も追加されない）。未指定の props は Ink の既定値に任せる。
function boxProps(props: ModRenderProps): BoxProps {
  const colors = palette();
  const style = props['borderStyle'];
  return {
    ...modBandLayout(props),
    ...(typeof style === 'string' && {
      borderStyle: BORDERS[style] ?? (style as BoxProps['borderStyle']),
    }),
    ...(props['borderColor'] !== undefined && {
      borderColor: modBandColor(props['borderColor'], colors),
    }),
    ...(props['borderDimColor'] !== undefined && {
      borderDimColor: props['borderDimColor'] === true,
    }),
    ...(props['backgroundColor'] !== undefined && {
      backgroundColor: modBandColor(props['backgroundColor'], colors),
    }),
  } as BoxProps;
}

// 【補足】Mod の Text ノードの props を Ink の TextProps に変換する。inScroller はスクロール領域内か
// どうかで、折り返し方（wrap）の既定値が変わる（modBandWrap 参照）。
function textProps(props: ModRenderProps, inScroller: boolean): TextProps {
  const colors = palette();
  const wrap = modBandWrap(props, inScroller);
  return {
    color: modBandColor(props['color'], colors),
    backgroundColor: modBandColor(props['backgroundColor'], colors),
    dimColor: props['dimColor'] === true,
    bold: modBandBold(props),
    italic: props['italic'] === true,
    underline: props['underline'] === true,
    strikethrough: props['strikethrough'] === true,
    inverse: props['inverse'] === true,
    ...(wrap !== undefined && { wrap: wrap as TextProps['wrap'] }),
  };
}

// 【補足】Progress ノードを「ラベル + █（進捗分）+ ░（残り）+ 数値」の 1 行で描く。
// 終わりが不明（value が無効）でバーが無い場合は valueText のみ、それも無ければ「…」を出す。
function drawProgress(props: ModRenderProps, key: string): ReactNode {
  const { label, bar, figure } = modBandProgress(props);
  return (
    <Text key={key} wrap="truncate-end">
      {label}{' '}
      {bar ? (
        <>
          <Text
            color={modBandColor(props['color'], palette()) ?? theme.text.accent}
          >
            {'█'.repeat(bar.filled)}
          </Text>
          <Text dimColor>{'░'.repeat(bar.empty)}</Text>
          {figure !== undefined && ` ${figure}`}
        </>
      ) : (
        (figure ?? <Text dimColor>…</Text>)
      )}
    </Text>
  );
}

// 【補足】ツリーの 1 ノードを再帰的に描画する中心関数。
// - 文字列ノード: 親が Text なら素の文字列、それ以外なら <Text> で包む。
// - 'engine' ノード: 描画対象ではないので null。'Progress' は drawProgress に委譲。
// - Box ノード: <Box> に変換し、子を再帰的に描く。
// - それ以外（Text 系）: <Text> に変換し、行数制限（maxLines）があれば高さ制限付き <Box> で包む。
// inText は「親が Text か」、inScroller は「横スクロール指定（overflowX: 'scroll'）の Box の内側で、
// Text を端で切り詰めるべきか」を子へ伝えるフラグ（modBandScrolls 参照）。
function drawNode(
  node: ModRenderNode,
  key: string,
  inText: boolean,
  inScroller: boolean,
): ReactNode {
  if (typeof node === 'string')
    return inText ? (
      cleanModBandText(node)
    ) : (
      <Text key={key} {...(inScroller && { wrap: 'truncate-end' })}>
        {cleanModBandText(node)}
      </Text>
    );
  if (node.type === 'engine') return null;
  if (node.type === 'Progress') return drawProgress(node.props, key);
  const props = node.props ?? {};
  const kids = node.children ?? [];
  const keys = modBandChildKeys(kids);
  const scrolls =
    node.type === 'Box' ? modBandScrolls(props, inScroller) : inScroller;
  const children = kids.map((child, index) =>
    drawNode(child, keys[index], node.type === 'Text', scrolls),
  );
  if (node.type === 'Box')
    return (
      <Box key={key} {...boxProps(props)}>
        {children}
      </Box>
    );
  const text = (
    <Text key={key} {...textProps(props, inScroller)}>
      {children}
    </Text>
  );
  const lines = inText ? undefined : modBandMaxLines(props, inScroller);
  return lines === undefined ? (
    text
  ) : (
    <Box key={key} maxHeight={lines} overflowY="hidden" flexDirection="column">
      {text}
    </Box>
  );
}

/** Draws a tree the runtime accepted, as Claude Code's terminal draws it. （ランタイムが受理したツリーを、Claude Code の端末と同じように描画する） */
export function drawModTree(tree: ModRenderElement): ReactNode {
  return drawNode(tree, 'root', false, false);
}

// 【補足】band は最新の描画結果（未定義ならバンドなし）、maxRows はバンドが使える最大行数。
interface ModBandProps {
  band: ModBandAnswer | undefined;
  maxRows: number;
}

/**
 * The band above the prompt: the last tree the `ui.render` hooks settled on,
 * clipped to `maxRows`. A tree that throws while drawn shows nothing, and the
 * next answer is drawn afresh.
 *
 * 日本語
 * プロンプトの上に出るバンド。`ui.render` フックが最終的に確定した最新のツリーを、
 * `maxRows` 行に切り詰めて描画する。描画中に例外を投げたツリーは何も表示せず、
 * 次の応答は改めて新しく描画される。
 * 【補足】ErrorBoundary の key に band.revision を渡しているため、新しいリビジョンが来ると
 * ErrorBoundary が作り直され、前回のエラー状態がリセットされる（これが「改めて描画」の仕組み）。
 * 内側の Box の marginRight（MOD_BAND_RESERVED_COLUMNS）は右端に余白列を確保するためのもの。
 */
export const ModBand = ({ band, maxRows }: ModBandProps) => {
  if (!band) return null;
  return (
    <ErrorBoundary
      key={band.revision}
      fallback={() => null}
      onError={(error) =>
        logger.debug(
          `${band.owner}: ui.render (AbovePrompt) threw while drawn: ${error.message}; nothing was drawn`,
        )
      }
    >
      <Box
        flexDirection="column"
        flexShrink={0}
        maxHeight={maxRows}
        overflowX="hidden"
        overflowY="hidden"
      >
        <Box
          flexDirection="column"
          flexShrink={0}
          marginRight={MOD_BAND_RESERVED_COLUMNS}
        >
          {drawModTree(band.tree)}
        </Box>
      </Box>
    </ErrorBoundary>
  );
};
