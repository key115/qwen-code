/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useMemo } from 'react';

// 【補足】このファイルの役割: すでに ANSI 色付け・折り返し済みの文字列を、Ink の通常の描画経路を通さず
// そのまま端末に出力するための部品。../messages/DiffRenderer.tsx の差分表示で使われる。
// 通常 Ink は <Text> 等を React ツリー → Yoga（Flexbox レイアウトエンジン）で配置 → 文字列化する。
// 大きな差分を色付きで表示する場合この往復が重いため、幅と高さが既知の 1 個の葉ノードとして扱わせて高速化する。
// <ink-raw-ansi> はこのリポジトリが同梱する改造版 Ink（packages/harness/cli/src/ink/）の独自要素で、
// ../../../ink/dom.ts と ../../../ink/render-node-to-output.ts で処理される。

type Props = {
  /**
   * Pre-rendered ANSI lines. Each element must be exactly one terminal row
   * (already wrapped to `width` by the producer) with ANSI escape codes inline.
   */
  // 描画済みの ANSI 行。
  // 各要素は生成側で width に合わせて折り返したちょうど端末の 1 行分で、ANSI エスケープコードを行内に含む。
  lines: string[];
  /** Column width the producer wrapped to. Sent to Yoga as the fixed leaf width. */
  // 生成元が折り返しに使った列幅。
  // Yoga には葉ノードの固定幅として渡す。
  width: number;
};

/**
 * Bypass the <Ansi> → React tree → Yoga → squash → re-serialize roundtrip for
 * content that is already terminal-ready.
 *
 * Use this when an external renderer (e.g. ColorDiff) has already produced
 * ANSI-escaped, width-wrapped output. This component emits a single Yoga leaf
 * with a constant-time measure func (width × lines.length) and hands the joined
 * string straight to output.write().
 */
// 外部の ColorDiff などが端末用の ANSI 文字列をすでに指定幅に折り返している場合、Ansi、React ツリー、Yoga、集約、再直列化という往復を省く。
// 一定時間で幅と lines.length の高さを返す Yoga の葉ノード一つを出し、結合した文字列を output.write() に直接渡す。
export function RawAnsi({ lines, width }: Props): React.ReactNode {
  // 【補足】lines 配列が同じ参照のあいだは結合文字列を再計算しない（大きな差分での無駄な文字列生成を避ける）。
  const text = useMemo(() => lines.join('\n'), [lines]);

  if (lines.length === 0) {
    return null;
  }

  return (
    <ink-raw-ansi rawText={text} rawWidth={width} rawHeight={lines.length} />
  );
}
