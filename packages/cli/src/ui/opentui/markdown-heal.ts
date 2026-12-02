/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Streaming markdown heal (opencode parity): while an assistant message is
 * still streaming, the incremental markdown parser re-parses the trailing
 * blocks on every delta, and unclosed syntax (`1. **聚合` before the closing
 * `**` arrives) flips the tail between literal-marker text and rendered
 * styles frame to frame — the "left-right flicker" on dense Chinese
 * documents. Healing closes the unterminated markers before rendering so the
 * tail always renders as markdown; when streaming settles the raw text is
 * rendered as-is (the message on disk is the truth).
 *
 * 日本語
 * ストリーミング中 Markdown の「修復（heal）」（opencode と同等の挙動）: アシスタントのメッセージが
 * まだストリーミング中の間、インクリメンタルな Markdown パーサーは差分（delta）が届くたびに末尾の
 * ブロックを再パースする。そのため閉じられていない構文（閉じの `**` が届く前の `1. **聚合` など）が
 * あると、末尾がフレームごとに「記号がそのまま見えるテキスト」と「装飾済みの表示」の間で
 * 行ったり来たりする。これが中国語の密な文書で起きる「左右のちらつき」である。修復処理は描画前に
 * 閉じていない記号を補って閉じることで、末尾が常に Markdown として描画されるようにする。
 * ストリーミングが終わったら生テキストをそのまま描画する（ディスク上のメッセージが正）。
 */
// 【補足】このファイルの役割: OpenTUI レンダラーでアシスタント発言を Markdown 描画する前の前処理。
// 主な呼び出し元は transcript-view.tsx（assistantMarkdownForRender を描画直前に呼ぶ）。
// 実際の修復ロジックは外部ライブラリ remend に任せ、ここは薄いラッパーに徹している。
// テストは markdown-heal.test.ts。
import remend from 'remend';

// 【補足】remend で未閉じの Markdown 記号（`**`、`` ` ``、リンク等）を補完した文字列を返す。
// linkMode: 'text-only' は未完成のリンク `[text](...` をリンク記法なしのテキスト部分だけで表示する指定
// （既定の 'protocol' はプレースホルダー URL で補完する。remend の型定義より）。
export function healStreamingMarkdown(text: string): string {
  return remend(text, { linkMode: 'text-only' });
}

/**
 * Render content for an assistant item: while streaming, heal the raw text
 * (unclosed markers render as styled text instead of flipping between
 * literal markers and rendered styles frame to frame); once settled, the
 * message on disk is the truth and the raw text renders as-is.
 *
 * 日本語
 * アシスタント項目の描画用コンテンツを返す。ストリーミング中は生テキストを修復する（閉じていない
 * 記号がフレームごとに「記号のまま」と「装飾表示」の間で揺れるのではなく、装飾済みテキストとして
 * 描画される）。確定後はディスク上のメッセージが正なので、生テキストをそのまま描画する。
 * 【補足】streaming=false で原文を返すのは、補完した記号が確定後の表示に残って原文と
 * 食い違うのを避けるため。
 */
export function assistantMarkdownForRender(
  text: string,
  streaming: boolean,
): string {
  return streaming ? healStreamingMarkdown(text) : text;
}
