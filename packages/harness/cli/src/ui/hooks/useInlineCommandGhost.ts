/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 文の途中で打った `/コマンド名` の続きを、カーソル後ろに薄い文字（ゴーストテキスト）で
// 補完候補として見せるフック。Tab で確定、Esc で非表示。
// 主な呼び出し元: packages/harness/cli/src/ui/hooks/useCommandCompletion.tsx の useInlineCommandGhost({...})。
// 実際のマッチング（どの `/` を対象にするか、どのコマンドに一致するか）は ../utils/inlineCommandGhost.ts の
// findMidInputSlashQuery() / findBestCommandGhostMatch() が担当する。

import { useEffect, useMemo, useState } from 'react';
import type { SlashCommand } from '../commands/types.js';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import { logicalPosToOffset } from '../components/shared/text-buffer.js';
import { cpLen, cpSlice } from '../utils/textUtils.js';
import {
  findBestCommandGhostMatch,
  findMidInputSlashQuery,
  type CommandGhostMatch,
} from '../utils/inlineCommandGhost.js';
import type { PromptCompletion } from './usePromptCompletion.js';

// 【補足】enabled=false なら常に null を返す（他の補完が出ている時などに呼び出し側が無効化する）。
export interface UseInlineCommandGhostOptions {
  enabled: boolean;
  buffer: TextBuffer;
  slashCommands: readonly SlashCommand[];
}

interface GhostToken {
  /** The partial command name typed after the `/`. */
  // / の後に入力した途中までのコマンド名。
  query: string;
  match: CommandGhostMatch;
  /** Column of the `/` on the cursor's logical line. */
  // カーソルがある論理行の中で / がある列。
  slashCol: number;
}

/**
 * Inline ghost-text completion for a mid-input slash command.
 *
 * Typing `hello /extra` offers `ct-approach` as dim text after the cursor,
 * completing `/extract-approach`. The line-start `/` case is untouched — it
 * keeps the dropdown.
 *
 * The result is shaped as a {@link PromptCompletion} so it can ride the ghost
 * pipeline InputPrompt already has: dim rendering, Tab to accept, Esc to
 * dismiss, and mutual exclusion with the other input affordances.
 *
 * @returns A prompt completion to override with, or null to leave the default.
 */
// 入力途中に現れたスラッシュコマンドの続きをカーソルの後ろに淡色表示する。
// たとえば hello /extra の後ろに ct-approach を表示し、/extract-approach を補完する。
// 行頭の / では従来どおり候補一覧を使う。
// 結果を PromptCompletion として返すことで、InputPrompt の淡色表示、Tab での採用、Esc での消去、他の入力補助との排他を利用する。
// 既定の候補を上書きしない場合は null。
export function useInlineCommandGhost({
  enabled,
  buffer,
  slashCommands,
}: UseInlineCommandGhostOptions): PromptCompletion | null {
  // 【補足】buffer オブジェクト全体を依存配列に入れると毎回再計算になるため、必要な値だけ取り出して依存にしている。
  const [cursorRow, cursorCol] = buffer.cursor;
  const bufferLines = buffer.lines;
  const bufferText = buffer.text;
  const replaceRangeByOffset = buffer.replaceRangeByOffset;

  // Resolved synchronously — an async source would make the ghost appear a
  // frame late and flicker while typing.
  // 同期的に候補を求める。
  // 非同期にすると入力中に表示が 1 フレーム遅れてちらつく。
  const token = useMemo((): GhostToken | null => {
    if (!enabled) {
      return null;
    }

    const line = bufferLines[cursorRow] ?? '';
    // The ghost is drawn at the end of the cursor's visual line, so anything
    // after the cursor on that line would push it to the wrong place.
    // 候補はカーソルがある表示行の末尾に描くため、同じ行のカーソル後方に文字があると表示位置がずれる。
    if (cursorCol !== cpLen(line)) {
      return null;
    }

    // 【補足】cpSlice / cpLen は「コードポイント単位」の文字列操作。JavaScript の length は UTF-16 単位のため、
    // 絵文字などサロゲートペアを含むと数がずれる。カーソル位置はコードポイント単位なのでこちらを使う。
    // 2 行目以降では先頭に改行を付け、「行頭の /」（ドロップダウン側の担当）と区別できるようにしている【推測】。
    const textBeforeCursor = cpSlice(line, 0, cursorCol);
    const query = findMidInputSlashQuery(
      cursorRow > 0 ? `\n${textBeforeCursor}` : textBeforeCursor,
    );
    if (query === null) {
      return null;
    }

    const match = findBestCommandGhostMatch(slashCommands, query);
    if (!match) {
      return null;
    }

    // Command names are ASCII, so the typed length equals its code-point
    // count, and the token is anchored at the cursor.
    // コマンド名は ASCII なので入力文字列の長さはコードポイント数と一致し、トークンの末尾はカーソルに一致する。
    return { query, match, slashCol: cursorCol - query.length - 1 };
  }, [enabled, bufferLines, cursorRow, cursorCol, slashCommands]);

  // The query that was dismissed with Esc, if any. State rather than a ref
  // because dismissing has to re-render — the Esc handler's other work
  // (resetEscapeState) bails out when the escape count is already 0.
  // Esc で閉じた候補の検索語を保持する。
  // Esc ハンドラーの他の処理 resetEscapeState は回数が 0 なら何もせず戻るため、候補を消したときに再描画されるよう参照ではなく状態に保存する。
  const [dismissedQuery, setDismissedQuery] = useState<string | null>(null);
  const currentQuery = token?.query ?? null;

  // Release the dismissal once the token changes, so a dismissed suggestion
  // comes back if the user deletes a character and retypes it.
  // トークンが変わったら非表示を解除する。
  // 一度閉じた候補も、文字を消して入力し直せば再表示できる。
  useEffect(() => {
    if (dismissedQuery !== null && dismissedQuery !== currentQuery) {
      setDismissedQuery(null);
    }
  }, [dismissedQuery, currentQuery]);

  // 【補足】戻り値は PromptCompletion 形式のオブジェクト。InputPrompt はこれを他の補完と同じ扱いで表示・確定する。
  // accept は `/` からカーソルまでの範囲を `/完全なコマンド名` で置き換える。
  return useMemo(() => {
    if (!token || token.query === dismissedQuery) {
      return null;
    }

    const { query, match, slashCol } = token;

    return {
      // InputPrompt's ghost renderer requires the buffer text as a prefix and
      // draws `text.slice(buffer.text.length)` at the cursor. This is a suffix
      // carrier, not a claim about where the text ends up — `accept` below
      // owns the actual edit.
      // InputPrompt の候補描画はバッファーのテキストを接頭辞として求め、残りの text.slice(buffer.text.length) をカーソル位置に描く。
      // これは後続文字を運ぶ形式であり、実際の挿入位置と編集内容は後の accept が決める。
      text: bufferText + match.suffix,
      isLoading: false,
      isActive: true,
      accept: () => {
        replaceRangeByOffset(
          logicalPosToOffset(bufferLines, cursorRow, slashCol),
          logicalPosToOffset(bufferLines, cursorRow, cursorCol),
          // A trailing space only when the match was unambiguous. Appending one
          // to a common prefix would claim the token is finished and force the
          // user to delete it before typing the rest of the name.
          // 候補が一意のときだけ末尾に空白を付ける。
          // 共通の接頭辞に空白を付けると、名前の入力が終わったように見え、続きを入力する前に空白を消す必要が生じる。
          `/${match.token}${match.isUniqueMatch ? ' ' : ''}`,
        );
      },
      clear: () => {
        setDismissedQuery(query);
      },
      markSelected: () => {},
    };
  }, [
    token,
    dismissedQuery,
    bufferText,
    bufferLines,
    cursorRow,
    cursorCol,
    replaceRangeByOffset,
  ]);
}
