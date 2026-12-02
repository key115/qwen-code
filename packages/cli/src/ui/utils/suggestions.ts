/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CommandKind,
  CommandSource,
  ExecutionMode,
} from '../commands/types.js';

// 【補足】このファイルの役割: 入力欄の補完候補（スラッシュコマンド `/...` や `@` ファイル参照）
// の型定義と、候補ラベルを一致部分の強調用に「前・一致・後」の 3 片へ切り分ける処理、
// 説明文の空白正規化を提供する。
// 主な利用元: packages/cli/src/ui/components/PrepareLabel.tsx、SuggestionsDisplay.tsx、
// packages/cli/src/ui/opentui/input-prompt.tsx。

/** Grouping category for the tabbed `@` completion UI. （タブ切替式の `@` 補完 UI でのグループ分類） */
export type SuggestionCategory = 'file' | 'session' | 'mcp' | 'extension';

// 【補足】補完候補 1 件。label は表示文字列、value は確定時に挿入する値、matchedIndex は
// ユーザー入力が label 中で一致した開始位置。source/sourceBadge はコマンドの出どころ表示、
// matchedAlias は別名で一致した場合の別名、supportedModes は利用可能な実行モード。
export interface Suggestion {
  label: string;
  value: string;
  description?: string;
  matchedIndex?: number;
  /** @deprecated Use source/sourceBadge instead. （非推奨。代わりに source/sourceBadge を使う） */
  commandKind?: CommandKind;
  source?: CommandSource;
  sourceLabel?: string;
  sourceBadge?: string;
  argumentHint?: string;
  matchedAlias?: string;
  supportedModes?: ExecutionMode[];
  modelInvocable?: boolean;
  /** Grouping category for the tabbed `@` completion UI. Defaults to 'file'. （タブ切替式の `@` 補完 UI でのグループ分類。既定は 'file'） */
  category?: SuggestionCategory;
  /** Whether the suggestion represents a directory path. When true, handleAutocomplete should NOT append a trailing space so the user can continue tab-completing deeper into the directory tree. （候補がディレクトリパスかどうか。true のとき handleAutocomplete は末尾に空白を付けてはならない。ユーザーがディレクトリ階層の奥へ Tab 補完を続けられるようにするため） */
  isDirectory?: boolean;
  /**
   * When true, the input layer should submit `/<value>` immediately on
   * Enter-accept rather than just inserting the suggestion text and
   * waiting for a second Enter. Mirrors the `submitOnAccept` flag on the
   * underlying SlashCommand (see `commands/types.ts`). Used for parent
   * commands like `/skills` whose bare action just opens a dialog and
   * takes no further argument — typing `/skil<Enter>` should land in the
   * dialog in one keystroke.
   *
   * 日本語
   * true のとき、入力層は Enter で候補を確定した時点で即座に `/<value>` を送信する
   * （候補テキストを挿入して 2 回目の Enter を待つのではなく）。元の SlashCommand の
   * `submitOnAccept` フラグ（`commands/types.ts` 参照）と対応する。`/skills` のように、
   * 引数なしの動作がダイアログを開くだけで追加の引数を取らない親コマンドに使う。
   * `/skil<Enter>` と打てば 1 回のキー操作でダイアログに到達できるべきだから。
   */
  submitOnAccept?: boolean;
}

// 【補足】一度に表示する候補の最大件数と、ラベルの最大文字数（UTF-16 コード単位）。
export const MAX_SUGGESTIONS_TO_SHOW = 8;

export const MAX_SUGGESTION_LABEL_WIDTH = 150;

// 【補足】候補ラベルを { before, match, after } の 3 片に分ける（match 部分を UI で強調表示する）。
// 一致が無ければ全体を before に入れ、長すぎれば末尾を "..." で省略する（isExpanded なら省略しない）。
// 一致がある場合は下の 3 ケースで処理する。PrepareLabel.tsx などから呼ばれる。
export function prepareSuggestionLabel(
  label: string,
  matchedIndex: number | undefined,
  userInput: string,
  isExpanded = false,
): { before: string; match: string; after: string } {
  const hasMatch =
    matchedIndex !== undefined &&
    matchedIndex >= 0 &&
    matchedIndex < label.length &&
    userInput.length > 0;

  // Keep Ink's UTF-16 window, independent of the terminal's wrapping width.
  // Ink の UTF-16 単位の表示窓を維持し、ターミナルの折り返し幅とは独立させる。
  if (!hasMatch) {
    return {
      before:
        !isExpanded && label.length > MAX_SUGGESTION_LABEL_WIDTH
          ? label.slice(0, MAX_SUGGESTION_LABEL_WIDTH) + '...'
          : label,
      match: '',
      after: '',
    };
  }

  const matchLength = userInput.length;
  let before = '';
  let match = '';
  let after = '';

  // Case 1: Show the full string if it's expanded or already fits
  //
  // 日本語
  // 1. 展開中か、もともと収まる場合は文字列全体を表示する。
  if (isExpanded || label.length <= MAX_SUGGESTION_LABEL_WIDTH) {
    before = label.slice(0, matchedIndex);
    match = label.slice(matchedIndex, matchedIndex + matchLength);
    after = label.slice(matchedIndex + matchLength);
  }
  // Case 2: The match itself is too long, so we only show a truncated portion of the match
  //
  // 日本語
  // 2. 一致部分自体が長すぎる場合は、その一部だけを表示する。
  else if (matchLength >= MAX_SUGGESTION_LABEL_WIDTH) {
    match =
      label.slice(matchedIndex, matchedIndex + MAX_SUGGESTION_LABEL_WIDTH - 1) +
      '...';
  }
  // Case 3: Truncate the string to create a window around the match
  //
  // 日本語
  // 3. 文字列を切り詰め、一致部分の周辺を表示する。
  else {
    const contextSpace = MAX_SUGGESTION_LABEL_WIDTH - matchLength;
    const beforeSpace = Math.floor(contextSpace / 2);
    const afterSpace = Math.ceil(contextSpace / 2);

    let start = matchedIndex - beforeSpace;
    let end = matchedIndex + matchLength + afterSpace;

    // 【補足】一致部分を中央に置いた窓 [start, end) を作り、ラベルの端からはみ出す分は
    // 反対側へずらす。窓の外が切られた側の先頭/末尾 3 文字を "..." に置き換える。
    if (start < 0) {
      end += -start; // Slide window right （窓を右へずらす）
      start = 0;
    }
    if (end > label.length) {
      start -= end - label.length; // Slide window left （窓を左へずらす）
      end = label.length;
    }
    start = Math.max(0, start);

    const finalMatchIndex = matchedIndex - start;
    const slicedLabel = label.slice(start, end);

    before = slicedLabel.slice(0, finalMatchIndex);
    match = slicedLabel.slice(finalMatchIndex, finalMatchIndex + matchLength);
    after = slicedLabel.slice(finalMatchIndex + matchLength);

    if (start > 0) {
      before = before.length >= 3 ? '...' + before.slice(3) : '...';
    }
    if (end < label.length) {
      after = after.length >= 3 ? after.slice(0, -3) + '...' : '...';
    }
  }

  return { before, match, after };
}

/**
 * Collapse all runs of whitespace (including newlines from multi-line
 * SKILL.md/command descriptions) into single spaces so a description renders
 * as a single logical line. Without this, frontmatter line breaks are
 * preserved verbatim and a single long description can fill the whole terminal.
 *
 * 日本語
 * 連続する空白（複数行の SKILL.md やコマンド説明に含まれる改行を含む）をすべて 1 つの空白に
 * まとめ、説明文が論理的に 1 行として描画されるようにする。これが無いと、フロントマター
 * （frontmatter）の改行がそのまま残り、長い説明 1 つでターミナル全体が埋まりかねない。
 */
export function normalizeDescription(description: string): string {
  return description.replace(/\s+/g, ' ').trim();
}
