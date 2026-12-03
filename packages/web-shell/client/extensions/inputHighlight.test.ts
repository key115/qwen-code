/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell の入力欄（CodeMirror エディタ）で "/コマンド" や "@ファイル" を
// 色付けする装飾生成関数 buildInputHighlightDecorations（./inputHighlight.ts）の性能面の回帰テスト。
import { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { describe, expect, it, vi } from 'vitest';
import { buildInputHighlightDecorations } from './inputHighlight';

describe('inputHighlight', () => {
  // 【補足】1 万行の "@hidden" の後に "/final" を置いた巨大な文書を作り、画面に見えている範囲
  // （visibleRanges）を最終行だけにした EditorView の偽物を渡す。
  // 見えている行だけを走査していれば、装飾は "/final" の 1 個だけになり、コマンド一覧取得
  // （getCommands）も 1 回で済む。文書全体を走査する実装に戻ると、長い入力で入力欄が重くなるため、それを防ぐ。
  // `as EditorView` は必要なプロパティだけを持つオブジェクトを型上 EditorView とみなすためのアサーション。
  it('scans visible lines instead of the entire composer document', () => {
    const state = EditorState.create({
      doc: `${Array.from({ length: 10_000 }, () => '@hidden').join('\n')}\n/final`,
    });
    const lastLine = state.doc.line(state.doc.lines);
    const view = {
      state,
      visibleRanges: [{ from: lastLine.from, to: lastLine.to }],
    } as EditorView;
    const getCommands = vi.fn(() => []);

    const decorations = buildInputHighlightDecorations(
      view,
      getCommands,
      () => 'en',
    );

    expect(getCommands).toHaveBeenCalledOnce();
    expect(decorations.size).toBe(1);
  });
});
