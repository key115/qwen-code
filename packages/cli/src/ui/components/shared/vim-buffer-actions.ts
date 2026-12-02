/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  TextBufferState,
  TextBufferAction,
  TextBufferGeometry,
} from './text-buffer.js';
import {
  getLineRangeOffsets,
  getPositionFromOffsets,
  replaceRangeInternal,
  pushUndo,
  isWordCharStrict,
  isWordCharWithCombining,
  isCombiningMark,
  findNextWordAcrossLines,
  findPrevWordAcrossLines,
  findWordEndInLine,
} from './text-buffer.js';
import { cpLen, toCodePoints } from '../../utils/textUtils.js';
import { assumeExhaustive } from '../../../utils/checks.js';

// 【補足】このファイルの役割: 入力欄のテキストバッファ（text-buffer.ts）に対する Vim 操作
// （dw / cw / dd / x / o / w / b / e / gg / G など）を「状態 → 新しい状態」の純粋関数として実装する。
// - text-buffer.ts の textBufferReducer が 'vim_' で始まるアクションを受け取ると handleVimAction() に委譲する。
// - 実際のキー入力の解釈（ノーマル/挿入モード、回数プレフィックス、オペレーター待ち）は
//   packages/cli/src/ui/hooks/vim.ts の useVim() が担当し、buffer.vimDeleteWordForward(count) などを呼ぶ。
// - 単語境界の判定や範囲置換は text-buffer.ts のヘルパー（findNextWordAcrossLines, replaceRangeInternal 等）を再利用する。
// - 列（col）はすべて UTF-16 単位ではなくコードポイント単位（cpLen / toCodePoints）で扱う点に注意。

// Check if we're at the end of a base word (on the last base character)
// Returns true if current position has a base character followed only by combining marks until non-word
//
// 日本語
// 現在位置が基底単語（base word）の末尾、つまり最後の基底文字の上にあるかを調べる。
// 現在位置が基底文字で、その後ろに結合文字（combining mark）だけが続き、その次が単語外の文字なら true を返す。
// 【補足】例: "café" を "cafe" + 結合アクセント（U+0301）で表した場合、'e' の位置で true になる。
// vim_move_word_end（e コマンド）で「すでに単語末尾にいるか」を判定するために使う。
function isAtEndOfBaseWord(lineCodePoints: string[], col: number): boolean {
  if (!isWordCharStrict(lineCodePoints[col])) return false;

  // Look ahead to see if we have only combining marks followed by non-word
  // 先を読み、結合文字だけが続いた後に単語外の文字が来るかを確認する。
  let i = col + 1;

  // Skip any combining marks
  // 結合文字をすべて読み飛ばす。
  while (i < lineCodePoints.length && isCombiningMark(lineCodePoints[i])) {
    i++;
  }

  // If we hit end of line or non-word character, we were at end of base word
  // 行末または単語外の文字に到達したなら、元の位置は基底単語の末尾だったことになる。
  return i >= lineCodePoints.length || !isWordCharStrict(lineCodePoints[i]);
}

// 【補足】VimAction は TextBufferAction（判別共用体 / discriminated union）から、Vim 系の
// type を持つメンバーだけを Extract<> で抜き出した型。Java でいえば sealed interface の
// サブセットを型レベルで作るイメージ。switch (action.type) で分岐すると、各 case 内では
// action.payload の型が自動的に絞り込まれる（narrowing）。
export type VimAction = Extract<
  TextBufferAction,
  | { type: 'vim_delete_word_forward' }
  | { type: 'vim_delete_word_backward' }
  | { type: 'vim_delete_word_end' }
  | { type: 'vim_change_word_forward' }
  | { type: 'vim_change_word_backward' }
  | { type: 'vim_change_word_end' }
  | { type: 'vim_delete_line' }
  | { type: 'vim_change_line' }
  | { type: 'vim_delete_to_end_of_line' }
  | { type: 'vim_change_to_end_of_line' }
  | { type: 'vim_change_movement' }
  | { type: 'vim_delete_movement' }
  | { type: 'vim_move_left' }
  | { type: 'vim_move_right' }
  | { type: 'vim_move_up' }
  | { type: 'vim_move_down' }
  | { type: 'vim_move_word_forward' }
  | { type: 'vim_move_word_backward' }
  | { type: 'vim_move_word_end' }
  | { type: 'vim_delete_char' }
  | { type: 'vim_insert_at_cursor' }
  | { type: 'vim_append_at_cursor' }
  | { type: 'vim_open_line_below' }
  | { type: 'vim_open_line_above' }
  | { type: 'vim_append_at_line_end' }
  | { type: 'vim_insert_at_line_start' }
  | { type: 'vim_move_to_line_start' }
  | { type: 'vim_move_to_line_end' }
  | { type: 'vim_move_to_first_nonwhitespace' }
  | { type: 'vim_move_to_first_line' }
  | { type: 'vim_move_to_last_line' }
  | { type: 'vim_move_to_line' }
  | { type: 'vim_escape_insert_mode' }
>;

// 【補足】text-buffer.ts の textBufferReducer から呼ばれる入口。編集前の準備処理として
// pushUndo（現在の状態を undo スタックへ積み、redo スタックを消す）を渡すことで、
// 編集を伴う Vim 操作が u（undo）で取り消せるようになる。
export function handleVimAction(
  state: TextBufferState,
  action: VimAction,
): TextBufferState {
  return applyVimAction(state, action, pushUndo);
}

// 【補足】Vim アクション本体。ジェネリクス <T extends TextBufferGeometry> により、完全な
// TextBufferState でなくても lines / cursorRow / cursorCol / preferredCol を持つ任意の状態に適用できる
// （Java の境界付き型パラメータ <T extends X> と同じ考え方）。
// - prepareEdit: テキストを実際に変更する直前にだけ呼ぶフック。handleVimAction では pushUndo。
//   カーソル移動だけの操作では呼ばないので undo 履歴は増えない。
// - 戻り値: 新しい状態オブジェクト（元の state は変更しないイミュータブル更新）。
//   変更がない場合（範囲外の移動・削除など）は受け取った state をそのまま返す。
// - 'change'（c 系）と 'delete'（d 系）はバッファ上の処理が同じで、挿入モードへの切り替えは
//   hooks/vim.ts 側で行う。
export function applyVimAction<T extends TextBufferGeometry>(
  state: T,
  action: VimAction,
  prepareEdit: (state: T) => T,
): T {
  const { lines, cursorRow, cursorCol } = state;

  switch (action.type) {
    // 【補足】dw / cw: カーソル位置から count 個先の単語の先頭までを削除する。
    // 次の単語が見つからなければ、現在の単語の末尾（なければ行末）までを削除範囲にする。
    case 'vim_delete_word_forward':
    case 'vim_change_word_forward': {
      const { count } = action.payload;
      let endRow = cursorRow;
      let endCol = cursorCol;

      for (let i = 0; i < count; i++) {
        const nextWord = findNextWordAcrossLines(lines, endRow, endCol, true);
        if (nextWord) {
          endRow = nextWord.row;
          endCol = nextWord.col;
        } else {
          // No more words, delete/change to end of current word or line
          // もう単語がないので、現在の単語の末尾（または行末）まで削除/変更する。
          const currentLine = lines[endRow] || '';
          const wordEnd = findWordEndInLine(currentLine, endCol);
          if (wordEnd !== null) {
            endCol = wordEnd + 1; // Include the character at word end（単語の末尾の文字も含める。）
          } else {
            endCol = cpLen(currentLine);
          }
          break;
        }
      }

      if (endRow !== cursorRow || endCol !== cursorCol) {
        const nextState = prepareEdit(state);
        return replaceRangeInternal(
          nextState,
          cursorRow,
          cursorCol,
          endRow,
          endCol,
          '',
        );
      }
      return state;
    }

    // 【補足】db / cb: count 個前の単語の先頭からカーソル位置までを削除する。
    case 'vim_delete_word_backward':
    case 'vim_change_word_backward': {
      const { count } = action.payload;
      let startRow = cursorRow;
      let startCol = cursorCol;

      for (let i = 0; i < count; i++) {
        const prevWord = findPrevWordAcrossLines(lines, startRow, startCol);
        if (prevWord) {
          startRow = prevWord.row;
          startCol = prevWord.col;
        } else {
          break;
        }
      }

      if (startRow !== cursorRow || startCol !== cursorCol) {
        const nextState = prepareEdit(state);
        return replaceRangeInternal(
          nextState,
          startRow,
          startCol,
          cursorRow,
          cursorCol,
          '',
        );
      }
      return state;
    }

    // 【補足】de / ce: カーソル位置から count 個目の単語の末尾（その文字を含む）までを削除する。
    // findNextWordAcrossLines の第 4 引数 false は「単語の先頭ではなく末尾を探す」指定。
    case 'vim_delete_word_end':
    case 'vim_change_word_end': {
      const { count } = action.payload;
      let row = cursorRow;
      let col = cursorCol;
      let endRow = cursorRow;
      let endCol = cursorCol;

      for (let i = 0; i < count; i++) {
        const wordEnd = findNextWordAcrossLines(lines, row, col, false);
        if (wordEnd) {
          endRow = wordEnd.row;
          endCol = wordEnd.col + 1; // Include the character at word end（単語の末尾の文字も含める。）
          // For next iteration, move to start of next word
          //
          // 日本語
          // 次の反復に備えて、次の単語の先頭へ移動する。
          if (i < count - 1) {
            const nextWord = findNextWordAcrossLines(
              lines,
              wordEnd.row,
              wordEnd.col + 1,
              true,
            );
            if (nextWord) {
              row = nextWord.row;
              col = nextWord.col;
            } else {
              break; // No more words（もう単語がない）
            }
          }
        } else {
          break;
        }
      }

      // Ensure we don't go past the end of the last line
      //
      // 日本語
      // 最終行の末尾を越えないようにする。
      if (endRow < lines.length) {
        const lineLen = cpLen(lines[endRow] || '');
        endCol = Math.min(endCol, lineLen);
      }

      if (endRow !== cursorRow || endCol !== cursorCol) {
        const nextState = prepareEdit(state);
        return replaceRangeInternal(
          nextState,
          cursorRow,
          cursorCol,
          endRow,
          endCol,
          '',
        );
      }
      return state;
    }

    // 【補足】dd: カーソル行から count 行を削除する（バッファ末尾を越える分は切り詰める）。
    case 'vim_delete_line': {
      const { count } = action.payload;
      if (lines.length === 0) return state;

      const linesToDelete = Math.min(count, lines.length - cursorRow);
      const totalLines = lines.length;

      if (totalLines === 1 || linesToDelete >= totalLines) {
        // If there's only one line, or we're deleting all remaining lines,
        // clear the content but keep one empty line (text editors should never be completely empty)
        //
        // 日本語
        // 行が 1 行しかない、または残りの全行を削除する場合は、内容を消したうえで空行を 1 行だけ残す
        // （テキストエディタが完全に空、つまり行が 0 本になってはならないため）。
        const nextState = prepareEdit(state);
        return {
          ...nextState,
          lines: [''],
          cursorRow: 0,
          cursorCol: 0,
          preferredCol: null,
        };
      }

      const nextState = prepareEdit(state);
      const newLines = [...nextState.lines];
      newLines.splice(cursorRow, linesToDelete);

      // Adjust cursor position
      // カーソル位置を調整する。
      const newCursorRow = Math.min(cursorRow, newLines.length - 1);
      const newCursorCol = 0; // Vim places cursor at beginning of line after dd（Vim は dd の後にカーソルを行頭に置く。）

      return {
        ...nextState,
        lines: newLines,
        cursorRow: newCursorRow,
        cursorCol: newCursorCol,
        preferredCol: null,
      };
    }

    // 【補足】cc: count 行分の内容を消す。getLineRangeOffsets で求めた範囲を空文字に置換する。
    // 範囲が最終行まで届く場合は空行が 1 行残る。最終行を含まない場合は末尾の改行も範囲に
    // 入るため、行そのものが消え、カーソルは次の行の先頭に来る（本家 Vim の cc とは挙動が異なる）。
    case 'vim_change_line': {
      const { count } = action.payload;
      if (lines.length === 0) return state;

      const linesToChange = Math.min(count, lines.length - cursorRow);
      const nextState = prepareEdit(state);

      const { startOffset, endOffset } = getLineRangeOffsets(
        cursorRow,
        linesToChange,
        nextState.lines,
      );
      const { startRow, startCol, endRow, endCol } = getPositionFromOffsets(
        startOffset,
        endOffset,
        nextState.lines,
      );
      return replaceRangeInternal(
        nextState,
        startRow,
        startCol,
        endRow,
        endCol,
        '',
      );
    }

    // 【補足】D / C: カーソル位置から行末までを削除する。すでに行末なら何もしない。
    case 'vim_delete_to_end_of_line':
    case 'vim_change_to_end_of_line': {
      const currentLine = lines[cursorRow] || '';
      if (cursorCol < cpLen(currentLine)) {
        const nextState = prepareEdit(state);
        return replaceRangeInternal(
          nextState,
          cursorRow,
          cursorCol,
          cursorRow,
          cpLen(currentLine),
          '',
        );
      }
      return state;
    }

    // 【補足】c + 移動キー（ch / cj / ck / cl）。movement が移動方向、count が回数。
    // j / k は行単位（現在行を含めて count + 1 行）、h / l は文字単位で同じ行内だけを対象にする。
    case 'vim_change_movement': {
      const { movement, count } = action.payload;
      const totalLines = lines.length;

      switch (movement) {
        case 'h': {
          // Left
          // Change N characters to the left
          //
          // 日本語
          // 左方向。カーソルの左にある N 文字を変更（削除）する。
          const startCol = Math.max(0, cursorCol - count);
          return replaceRangeInternal(
            prepareEdit(state),
            cursorRow,
            startCol,
            cursorRow,
            cursorCol,
            '',
          );
        }

        case 'j': {
          // Down - change current line + count lines below (count + 1 total)
          // 下方向。現在行と、その下の count 行（合計 count + 1 行）を変更する。
          // 【補足】バッファが 1 行だけなら行の中身だけを空にする。
          const linesToChange = Math.min(count + 1, totalLines - cursorRow);
          if (linesToChange > 0) {
            if (totalLines === 1) {
              const currentLine = state.lines[0] || '';
              return replaceRangeInternal(
                prepareEdit(state),
                0,
                0,
                0,
                cpLen(currentLine),
                '',
              );
            } else {
              const nextState = prepareEdit(state);
              const { startOffset, endOffset } = getLineRangeOffsets(
                cursorRow,
                linesToChange,
                nextState.lines,
              );
              const { startRow, startCol, endRow, endCol } =
                getPositionFromOffsets(startOffset, endOffset, nextState.lines);
              return replaceRangeInternal(
                nextState,
                startRow,
                startCol,
                endRow,
                endCol,
                '',
              );
            }
          }
          return state;
        }

        case 'k': {
          // Up - change current line + count lines above (count + 1 total)
          // 上方向。現在行と、その上の count 行（合計 count + 1 行）を変更する。
          // 【補足】処理後はカーソルを範囲の先頭行（startRow）の行頭へ移す。
          const upLines = Math.min(count + 1, cursorRow + 1);
          if (upLines > 0) {
            if (state.lines.length === 1) {
              const currentLine = state.lines[0] || '';
              return replaceRangeInternal(
                prepareEdit(state),
                0,
                0,
                0,
                cpLen(currentLine),
                '',
              );
            } else {
              const startRow = Math.max(0, cursorRow - count);
              const linesToChange = cursorRow - startRow + 1;
              const nextState = prepareEdit(state);
              const { startOffset, endOffset } = getLineRangeOffsets(
                startRow,
                linesToChange,
                nextState.lines,
              );
              const {
                startRow: newStartRow,
                startCol,
                endRow,
                endCol,
              } = getPositionFromOffsets(
                startOffset,
                endOffset,
                nextState.lines,
              );
              const resultState = replaceRangeInternal(
                nextState,
                newStartRow,
                startCol,
                endRow,
                endCol,
                '',
              );
              return {
                ...resultState,
                cursorRow: startRow,
                cursorCol: 0,
              };
            }
          }
          return state;
        }

        case 'l': {
          // Right
          // Change N characters to the right
          //
          // 日本語
          // 右方向。カーソル位置から右へ N 文字を変更（削除）する（行末で打ち切る）。
          return replaceRangeInternal(
            prepareEdit(state),
            cursorRow,
            cursorCol,
            cursorRow,
            Math.min(cpLen(lines[cursorRow] || ''), cursorCol + count),
            '',
          );
        }

        default:
          return state;
      }
    }

    // 【補足】d + 移動キー（dh / dj / dk / dl）。処理内容は上の vim_change_movement と同じで、
    // 挿入モードに入るかどうか（hooks/vim.ts 側の責務）だけが異なる。
    case 'vim_delete_movement': {
      const { movement, count } = action.payload;
      const totalLines = lines.length;

      switch (movement) {
        case 'h': {
          // Left
          // Delete N characters to the left
          //
          // 日本語
          // 左方向。カーソルの左にある N 文字を削除する。
          const startCol = Math.max(0, cursorCol - count);
          return replaceRangeInternal(
            prepareEdit(state),
            cursorRow,
            startCol,
            cursorRow,
            cursorCol,
            '',
          );
        }

        case 'j': {
          // Down - delete current line + count lines below (count + 1 total)
          // 下方向。現在行と、その下の count 行（合計 count + 1 行）を削除する。
          const linesToDelete = Math.min(count + 1, totalLines - cursorRow);
          if (linesToDelete > 0) {
            if (totalLines === 1) {
              const currentLine = state.lines[0] || '';
              return replaceRangeInternal(
                prepareEdit(state),
                0,
                0,
                0,
                cpLen(currentLine),
                '',
              );
            } else {
              const nextState = prepareEdit(state);
              const { startOffset, endOffset } = getLineRangeOffsets(
                cursorRow,
                linesToDelete,
                nextState.lines,
              );
              const { startRow, startCol, endRow, endCol } =
                getPositionFromOffsets(startOffset, endOffset, nextState.lines);
              return replaceRangeInternal(
                nextState,
                startRow,
                startCol,
                endRow,
                endCol,
                '',
              );
            }
          }
          return state;
        }

        case 'k': {
          // Up - delete current line + count lines above (count + 1 total)
          // 上方向。現在行と、その上の count 行（合計 count + 1 行）を削除する。
          const upLines = Math.min(count + 1, cursorRow + 1);
          if (upLines > 0) {
            if (state.lines.length === 1) {
              const currentLine = state.lines[0] || '';
              return replaceRangeInternal(
                prepareEdit(state),
                0,
                0,
                0,
                cpLen(currentLine),
                '',
              );
            } else {
              const startRow = Math.max(0, cursorRow - count);
              const linesToDelete = cursorRow - startRow + 1;
              const nextState = prepareEdit(state);
              const { startOffset, endOffset } = getLineRangeOffsets(
                startRow,
                linesToDelete,
                nextState.lines,
              );
              const {
                startRow: newStartRow,
                startCol,
                endRow,
                endCol,
              } = getPositionFromOffsets(
                startOffset,
                endOffset,
                nextState.lines,
              );
              const resultState = replaceRangeInternal(
                nextState,
                newStartRow,
                startCol,
                endRow,
                endCol,
                '',
              );
              return {
                ...resultState,
                cursorRow: startRow,
                cursorCol: 0,
              };
            }
          }
          return state;
        }

        case 'l': {
          // Right
          // Delete N characters to the right
          //
          // 日本語
          // 右方向。カーソル位置から右へ N 文字を削除する（行末で打ち切る）。
          return replaceRangeInternal(
            prepareEdit(state),
            cursorRow,
            cursorCol,
            cursorRow,
            Math.min(cpLen(lines[cursorRow] || ''), cursorCol + count),
            '',
          );
        }

        default:
          return state;
      }
    }

    // 【補足】h: 左へ count 文字移動する。行頭で止まらず前の行の末尾文字へ回り込む
    // （本家 Vim の既定とは異なり、whichwrap 有効時のような挙動）。
    // 移動系の case は prepareEdit を呼ばないため undo 履歴に残らない。
    // preferredCol を null に戻すのは、上下移動時に保持していた「希望列」をリセットするため。
    case 'vim_move_left': {
      const { count } = action.payload;
      const { cursorRow, cursorCol, lines } = state;
      let newRow = cursorRow;
      let newCol = cursorCol;

      for (let i = 0; i < count; i++) {
        if (newCol > 0) {
          newCol--;
        } else if (newRow > 0) {
          // Move to end of previous line
          //
          // 日本語
          // 前の行の末尾へ移動する。
          newRow--;
          const prevLine = lines[newRow] || '';
          const prevLineLength = cpLen(prevLine);
          // Position on last character, or column 0 for empty lines
          //
          // 日本語
          // 行の最後の文字にカーソルを置く。空行なら列 0 に置く。
          newCol = prevLineLength === 0 ? 0 : prevLineLength - 1;
        }
      }

      return {
        ...state,
        cursorRow: newRow,
        cursorCol: newCol,
        preferredCol: null,
      };
    }

    // 【補足】l: 右へ count 文字移動する。ノーマルモードではカーソルは最後の文字の「上」に
    // 置かれる（行末の後ろには行かない）ため、行の最後の文字に達したら次の行の先頭へ回り込む。
    case 'vim_move_right': {
      const { count } = action.payload;
      const { cursorRow, cursorCol, lines } = state;
      let newRow = cursorRow;
      let newCol = cursorCol;

      for (let i = 0; i < count; i++) {
        const currentLine = lines[newRow] || '';
        const lineLength = cpLen(currentLine);
        // Don't move past the last character of the line
        // For empty lines, stay at column 0; for non-empty lines, don't go past last character
        //
        // 日本語
        // 行の最後の文字を越えて移動しない。
        // 空行なら列 0 に留まり、空でない行なら最後の文字より先には進まない。
        if (lineLength === 0) {
          // Empty line - try to move to next line
          //
          // 日本語
          // 空行にいるので次の行への移動を試す。
          if (newRow < lines.length - 1) {
            newRow++;
            newCol = 0;
          }
        } else if (newCol < lineLength - 1) {
          newCol++;

          // Skip over combining marks - don't let cursor land on them
          //
          // 日本語
          // カーソルが結合文字の上に止まらないよう、その文字を飛ばす。
          const currentLinePoints = toCodePoints(currentLine);
          while (
            newCol < currentLinePoints.length &&
            isCombiningMark(currentLinePoints[newCol]) &&
            newCol < lineLength - 1
          ) {
            newCol++;
          }
        } else if (newRow < lines.length - 1) {
          // At end of line - move to beginning of next line
          //
          // 日本語
          // 行末なら次の行の先頭へ移動する。
          newRow++;
          newCol = 0;
        }
      }

      return {
        ...state,
        cursorRow: newRow,
        cursorCol: newCol,
        preferredCol: null,
      };
    }

    // 【補足】k / j: count 行だけ上下に移動する。移動先の行が短ければ、その行の最後の文字
    // （空行なら列 0）に列を切り詰める。範囲外にはみ出さないよう先頭/末尾行でクランプする。
    case 'vim_move_up': {
      const { count } = action.payload;
      const { cursorRow, cursorCol, lines } = state;
      const newRow = Math.max(0, cursorRow - count);
      const targetLine = lines[newRow] || '';
      const targetLineLength = cpLen(targetLine);
      const newCol = Math.min(
        cursorCol,
        targetLineLength > 0 ? targetLineLength - 1 : 0,
      );

      return {
        ...state,
        cursorRow: newRow,
        cursorCol: newCol,
        preferredCol: null,
      };
    }

    case 'vim_move_down': {
      const { count } = action.payload;
      const { cursorRow, cursorCol, lines } = state;
      const newRow = Math.min(lines.length - 1, cursorRow + count);
      const targetLine = lines[newRow] || '';
      const targetLineLength = cpLen(targetLine);
      const newCol = Math.min(
        cursorCol,
        targetLineLength > 0 ? targetLineLength - 1 : 0,
      );

      return {
        ...state,
        cursorRow: newRow,
        cursorCol: newCol,
        preferredCol: null,
      };
    }

    // 【補足】w: 次の単語の先頭へ count 回移動する（行をまたいで探す）。
    case 'vim_move_word_forward': {
      const { count } = action.payload;
      let row = cursorRow;
      let col = cursorCol;

      for (let i = 0; i < count; i++) {
        const nextWord = findNextWordAcrossLines(lines, row, col, true);
        if (nextWord) {
          row = nextWord.row;
          col = nextWord.col;
        } else {
          // No more words to move to
          //
          // 日本語
          // 移動先となる単語はもうない。
          break;
        }
      }

      return {
        ...state,
        cursorRow: row,
        cursorCol: col,
        preferredCol: null,
      };
    }

    // 【補足】b: 前の単語の先頭へ count 回移動する（行をまたいで探す）。
    case 'vim_move_word_backward': {
      const { count } = action.payload;
      let row = cursorRow;
      let col = cursorCol;

      for (let i = 0; i < count; i++) {
        const prevWord = findPrevWordAcrossLines(lines, row, col);
        if (prevWord) {
          row = prevWord.row;
          col = prevWord.col;
        } else {
          break;
        }
      }

      return {
        ...state,
        cursorRow: row,
        cursorCol: col,
        preferredCol: null,
      };
    }

    // 【補足】e: 単語の末尾へ count 回移動する。すでに単語末尾にいる状態で e を押すと
    // 同じ位置に留まってしまうため、初回だけ「末尾にいるなら 1 文字先から次の末尾を探す」特別扱いをする。
    case 'vim_move_word_end': {
      const { count } = action.payload;
      let row = cursorRow;
      let col = cursorCol;

      for (let i = 0; i < count; i++) {
        // Special handling for the first iteration when we're at end of word
        // 初回の反復で、すでに単語の末尾にいる場合を特別に扱う。
        if (i === 0) {
          const currentLine = lines[row] || '';
          const lineCodePoints = toCodePoints(currentLine);

          // Check if we're at the end of a word (on the last base character)
          // 単語の末尾（最後の基底文字の上）にいるかを確認する。
          const atEndOfWord =
            col < lineCodePoints.length &&
            isWordCharStrict(lineCodePoints[col]) &&
            (col + 1 >= lineCodePoints.length ||
              !isWordCharWithCombining(lineCodePoints[col + 1]) ||
              // Or if we're on a base char followed only by combining marks until non-word
              // （訳）または、基底文字の上にいて、その後に単語外の文字まで結合文字しか続かない場合。
              (isWordCharStrict(lineCodePoints[col]) &&
                isAtEndOfBaseWord(lineCodePoints, col)));

          if (atEndOfWord) {
            // We're already at end of word, find next word end
            // すでに単語の末尾にいるので、次の単語の末尾を探す。
            const nextWord = findNextWordAcrossLines(
              lines,
              row,
              col + 1,
              false,
            );
            if (nextWord) {
              row = nextWord.row;
              col = nextWord.col;
              continue;
            }
          }
        }

        const wordEnd = findNextWordAcrossLines(lines, row, col, false);
        if (wordEnd) {
          row = wordEnd.row;
          col = wordEnd.col;
        } else {
          break;
        }
      }

      return {
        ...state,
        cursorRow: row,
        cursorCol: col,
        preferredCol: null,
      };
    }

    // 【補足】x: カーソル位置から count 文字を削除する（行末を越えない）。改行は消さない。
    case 'vim_delete_char': {
      const { count } = action.payload;
      const { cursorRow, cursorCol, lines } = state;
      const currentLine = lines[cursorRow] || '';
      const lineLength = cpLen(currentLine);

      if (cursorCol < lineLength) {
        const deleteCount = Math.min(count, lineLength - cursorCol);
        const nextState = prepareEdit(state);
        return replaceRangeInternal(
          nextState,
          cursorRow,
          cursorCol,
          cursorRow,
          cursorCol + deleteCount,
          '',
        );
      }
      return state;
    }

    case 'vim_insert_at_cursor': {
      // Just return state - mode change is handled elsewhere
      //
      // 日本語
      // モード変更は別で処理するため、ここでは状態をそのまま返す。
      return state;
    }

    // 【補足】a: カーソルを 1 文字右へ進めてから挿入モードに入る（モード切替は hooks/vim.ts 側）。
    // 挿入モードではカーソルが行末の「後ろ」に置けるので、ここでは cpLen まで進められる。
    case 'vim_append_at_cursor': {
      const { cursorRow, cursorCol, lines } = state;
      const currentLine = lines[cursorRow] || '';
      const newCol = cursorCol < cpLen(currentLine) ? cursorCol + 1 : cursorCol;

      return {
        ...state,
        cursorCol: newCol,
        preferredCol: null,
      };
    }

    // 【補足】o: 現在行の下に空行を作る。行末に '\n' を挿入すると replaceRangeInternal が
    // カーソルを新しい行の先頭へ移すため、追加のカーソル調整は不要。
    case 'vim_open_line_below': {
      const { cursorRow, lines } = state;
      const nextState = prepareEdit(state);

      // Insert newline at end of current line
      //
      // 日本語
      // 現在の行の末尾に改行を挿入する。
      const endOfLine = cpLen(lines[cursorRow] || '');
      return replaceRangeInternal(
        nextState,
        cursorRow,
        endOfLine,
        cursorRow,
        endOfLine,
        '\n',
      );
    }

    // 【補足】O: 現在行の上に空行を作る。行頭に '\n' を挿入すると元の行が 1 つ下にずれ、
    // cursorRow の位置に空行が残るので、カーソルをそこ（列 0）に戻す。
    case 'vim_open_line_above': {
      const { cursorRow } = state;
      const nextState = prepareEdit(state);

      // Insert newline at beginning of current line
      //
      // 日本語
      // 現在の行の先頭に改行を挿入する。
      const resultState = replaceRangeInternal(
        nextState,
        cursorRow,
        0,
        cursorRow,
        0,
        '\n',
      );

      // Move cursor to the new line above
      //
      // 日本語
      // 上にできた新しい行へカーソルを移す。
      return {
        ...resultState,
        cursorRow,
        cursorCol: 0,
      };
    }

    // 【補足】A: 行末の後ろ（cpLen の位置）へカーソルを移す。I（下の case）は行頭の
    // 最初の非空白文字へ移す。いずれも挿入モードへの切り替えは hooks/vim.ts が行う。
    case 'vim_append_at_line_end': {
      const { cursorRow, lines } = state;
      const lineLength = cpLen(lines[cursorRow] || '');

      return {
        ...state,
        cursorCol: lineLength,
        preferredCol: null,
      };
    }

    case 'vim_insert_at_line_start': {
      const { cursorRow, lines } = state;
      const currentLine = lines[cursorRow] || '';
      let col = 0;

      // Find first non-whitespace character using proper Unicode handling
      //
      // 日本語
      // Unicode を正しく扱い、行頭側の最初の空白以外の文字を探す。
      const lineCodePoints = toCodePoints(currentLine);
      while (col < lineCodePoints.length && /\s/.test(lineCodePoints[col])) {
        col++;
      }

      return {
        ...state,
        cursorCol: col,
        preferredCol: null,
      };
    }

    // 【補足】0 / $ / ^: 行頭・行末の最後の文字・最初の非空白文字へ移動する。
    // $ はノーマルモードなので行末の後ろではなく最後の文字（lineLength - 1）に置く。
    case 'vim_move_to_line_start': {
      return {
        ...state,
        cursorCol: 0,
        preferredCol: null,
      };
    }

    case 'vim_move_to_line_end': {
      const { cursorRow, lines } = state;
      const lineLength = cpLen(lines[cursorRow] || '');

      return {
        ...state,
        cursorCol: lineLength > 0 ? lineLength - 1 : 0,
        preferredCol: null,
      };
    }

    case 'vim_move_to_first_nonwhitespace': {
      const { cursorRow, lines } = state;
      const currentLine = lines[cursorRow] || '';
      let col = 0;

      // Find first non-whitespace character using proper Unicode handling
      //
      // 日本語
      // Unicode を正しく扱い、行頭側の最初の空白以外の文字を探す。
      const lineCodePoints = toCodePoints(currentLine);
      while (col < lineCodePoints.length && /\s/.test(lineCodePoints[col])) {
        col++;
      }

      return {
        ...state,
        cursorCol: col,
        preferredCol: null,
      };
    }

    // 【補足】gg / G / {N}G: 先頭行・最終行・N 行目（1 始まり）の行頭へ移動する。
    // N は 0〜最終行の範囲にクランプされる。
    case 'vim_move_to_first_line': {
      return {
        ...state,
        cursorRow: 0,
        cursorCol: 0,
        preferredCol: null,
      };
    }

    case 'vim_move_to_last_line': {
      const { lines } = state;
      const lastRow = lines.length - 1;

      return {
        ...state,
        cursorRow: lastRow,
        cursorCol: 0,
        preferredCol: null,
      };
    }

    case 'vim_move_to_line': {
      const { lineNumber } = action.payload;
      const { lines } = state;
      const targetRow = Math.min(Math.max(0, lineNumber - 1), lines.length - 1);

      return {
        ...state,
        cursorRow: targetRow,
        cursorCol: 0,
        preferredCol: null,
      };
    }

    case 'vim_escape_insert_mode': {
      // Move cursor left if not at beginning of line (vim behavior when exiting insert mode)
      //
      // 日本語
      // 行頭にいない場合は、Vim で挿入モードを抜けるときと同じくカーソルを左に移す。
      const { cursorCol } = state;
      const newCol = cursorCol > 0 ? cursorCol - 1 : 0;

      return {
        ...state,
        cursorCol: newCol,
        preferredCol: null,
      };
    }

    default: {
      // This should never happen if TypeScript is working correctly
      //
      // 日本語
      // TypeScript が正しく機能していれば、ここには到達しない。
      // 【補足】assumeExhaustive(action) は引数型が never であることを要求する網羅性チェック。
      // VimAction に新しい type を追加して case を書き忘れると、ここでコンパイルエラーになる。
      assumeExhaustive(action);
      return state;
    }
  }
}
