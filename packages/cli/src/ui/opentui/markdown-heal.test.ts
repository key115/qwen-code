/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Streaming markdown heal: unclosed markers are completed so the streaming
 * tail renders as styled text instead of flipping between literal markers
 * and rendered styles frame to frame; settled text renders raw.
 *
 * 日本語
 * ストリーミング中 Markdown の修復（heal）のテスト: 閉じていない記号を補って閉じることで、
 * ストリーミング中の末尾がフレームごとに「記号のまま」と「装飾表示」の間で揺れず、常に装飾済み
 * テキストとして描画されることを確認する。確定（settled）後のテキストは生のまま描画される。
 */
// 【補足】このファイルの役割: markdown-heal.ts の 2 関数の単体テスト。
// - healStreamingMarkdown: 外部ライブラリ remend による補完結果（太字の補完、未完成リンクのテキスト化、
//   完全な Markdown は無変更、空文字はそのまま）を固定する。
// - assistantMarkdownForRender: streaming フラグで「修復する/しない」が切り替わることを確認する。
// 実際の呼び出し元は transcript-view.tsx。テスト文字列が中国語なのは、密な中国語文書で
// ちらつきが報告されたという経緯に合わせているため【推測】。

import { describe, expect, it } from 'vitest';
import {
  assistantMarkdownForRender,
  healStreamingMarkdown,
} from './markdown-heal.js';

// 【補足】修復関数単体の振る舞いを検証する。
describe('healStreamingMarkdown', () => {
  // 【補足】閉じの `**` がまだ届いていない状態 → `**` を補って太字として描画できる形にする。
  it('closes an unclosed bold marker', () => {
    expect(healStreamingMarkdown('1. **聚合')).toBe('1. **聚合**');
  });

  // 【補足】URL が途中までのリンクは linkMode: 'text-only' によりリンク文字列だけのテキストになる。
  // 途中の URL を表示したり、偽の URL で補完したりしないことを確認している。
  it('renders an incomplete link as plain text (text-only mode)', () => {
    expect(healStreamingMarkdown('看 [这个链接](https://exampl')).toBe(
      '看 这个链接',
    );
  });

  // 【補足】既に完結した Markdown を壊さない（余計な記号を足さない）ことの確認。
  it('leaves complete markdown untouched', () => {
    const complete = '完整 **加粗** 与 [链接](https://example.com) 文本';
    expect(healStreamingMarkdown(complete)).toBe(complete);
  });

  it('passes empty text through', () => {
    expect(healStreamingMarkdown('')).toBe('');
  });
});

// 【補足】描画直前に呼ばれるラッパー。streaming=true のときだけ修復し、false なら原文を返す。
describe('assistantMarkdownForRender', () => {
  it('heals while streaming', () => {
    expect(assistantMarkdownForRender('1. **聚合', true)).toBe('1. **聚合**');
  });

  // 【補足】確定後はディスク上のメッセージが正なので、未閉じでも補完せず原文のまま返す。
  it('renders the raw text once settled', () => {
    expect(assistantMarkdownForRender('1. **聚合', false)).toBe('1. **聚合');
  });
});
