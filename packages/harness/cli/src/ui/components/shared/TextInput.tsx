/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useCallback, useMemo, useRef } from 'react';
import { Text, Box } from 'ink';
import { useKeypress, type Key } from '../../hooks/useKeypress.js';
import chalk from 'chalk';
import { theme } from '../../semantic-colors.js';
import { expandPastePlaceholders, type TextBuffer } from './text-buffer.js';
import { cpSlice, cpIndexToOffset } from '../../utils/textUtils.js';
import stringWidth from 'string-width';
import { Command } from '../../key/keyMatchers.js';
import { useKeyMatchers } from '../../hooks/useKeyMatchers.js';
import { useRegisterActionHandlers } from '../../contexts/ActionHandlerRegistry.js';
import { useDeclaredCursor } from '../../../ink/hooks/use-declared-cursor.js';

// 【補足】このファイルの役割: ダイアログ内のテキスト入力欄の「編集動作と文字の描画」を担う部品。
// 枠は付かず、通常は ./InputField.tsx 経由で ./InputFrame.tsx の枠と組み合わせて使われる。
// - テキストの中身・カーソル位置・折り返し計算はすべて TextBuffer（./text-buffer.ts）が持ち、
//   このコンポーネントはキー入力を TextBuffer に渡し、見えている行（viewportVisualLines）を描画するだけ。
// - Enter で onSubmit、Esc で onCancel を呼ぶ。
// - 大きな貼り付けはバッファ内でプレースホルダー（例: [Pasted Text: 6 lines]）に置き換えられているため、
//   確定時に expandPastePlaceholders() で元の全文に戻してから onSubmit に渡す。

export interface TextInputProps {
  buffer: TextBuffer;
  placeholder?: string;
  onSubmit?: (value: string) => void;
  onCancel?: () => void;
  onPaste?: (sequence: string) => boolean;
  /**
   * Consulted before the key reaches the text buffer; return true to consume
   * it. This is the only way for a container to claim keys the buffer would
   * otherwise handle: the focused input subscribes to keypresses directly and
   * runs ahead of context routing, so a Dialog action handler never sees them.
   *
   * Used for keys that mean "leave this field" — e.g. a search box that hands
   * focus back to its list on the arrow keys, which the buffer would otherwise
   * spend moving the cursor between wrapped visual rows.
   */
  // キーがテキストバッファーに届く前に呼ぶ。
  // true を返すと入力を消費する。
  // フォーカス中の欄はキーを直接購読してコンテキストによる振り分けより先に動くため、通常バッファーが処理するキーをコンテナが受け取るにはここで処理する必要がある。
  // たとえば検索欄で矢印を押したとき、折り返し行間でカーソルを移動する代わりにフォーカスを一覧へ戻す場合に使う。
  onKeyBeforeInput?: (key: Key) => boolean;
  focus?: boolean;
  cursorStyle?: 'inverse' | 'terminal';
  /**
   * When set, every visible character is replaced with this string for
   * display (e.g. `mask="*"`).  The underlying buffer value is unaffected;
   * `onSubmit` still receives the real text.
   */
  // 指定時は表示する各文字を mask="*" などの文字列に置き換える。
  // バッファーの実際の値は変わらず、onSubmit には元のテキストが渡る。
  mask?: string;
}

export function TextInput({
  buffer,
  placeholder = '',
  onSubmit,
  onCancel,
  onPaste,
  onKeyBeforeInput,
  focus = true,
  cursorStyle = 'inverse',
  mask,
}: TextInputProps): React.JSX.Element {
  const keyMatchers = useKeyMatchers();
  // 【補足】visualCursor は「折り返し後の見た目上の [行, 列]」（全体での絶対位置）。
  // viewportVisualLines は現在表示中の行だけ、visualScrollRow はその先頭が全体の何行目か。
  const {
    text,
    handleInput,
    visualCursor,
    viewportVisualLines,
    visualScrollRow,
  } = buffer;
  const [cursorVisualRowAbsolute, cursorVisualColAbsolute] = visualCursor;

  // Declare the terminal cursor position so the OS IME candidate window
  // follows the text caret (critical for CJK input methods).
  // 端末のカーソル位置を OS に伝え、IME の候補ウィンドウが入力位置に追従できるようにする。
  // 中国語・日本語・韓国語の入力で特に重要。
  const cursorRef = useDeclaredCursor({
    line: cursorVisualRowAbsolute - visualScrollRow,
    column: stringWidth(
      cpSlice(
        viewportVisualLines[cursorVisualRowAbsolute - visualScrollRow] ?? '',
        0,
        cursorVisualColAbsolute,
      ),
    ),
    active: Boolean(focus && text.length >= 0),
  });

  // 【補足】キー処理の優先順位: (1) onKeyBeforeInput（呼び出し側の横取り）→ (2) Esc でキャンセル →
  // (3) Enter（SUBMIT に割り当てられたキー）で確定 → (4) 貼り付けを onPaste が処理 →
  // (5) それ以外は TextBuffer.handleInput() に渡して文字入力・カーソル移動・削除などを行う。
  // 戻り値 true は「このキーは処理済み」を意味し、他のキー購読者には伝播しない。
  const handleKeyPress = useCallback(
    (key: Key) => {
      if (onKeyBeforeInput?.(key)) {
        return true;
      }

      if (key.name === 'escape' && onCancel) {
        onCancel();
        return true;
      }

      if (keyMatchers[Command.SUBMIT](key) && onSubmit) {
        onSubmit(expandPastePlaceholders(text, buffer.pastedContent));
        return true;
      }

      if (key.name === 'paste' && onPaste && onPaste(key.sequence ?? '')) {
        return true;
      }

      const handled = handleInput(key);
      return handled;
    },
    [
      handleInput,
      onCancel,
      onSubmit,
      onPaste,
      onKeyBeforeInput,
      text,
      buffer.pastedContent,
      keyMatchers,
    ],
  );

  useKeypress(handleKeyPress, { isActive: focus });

  // When the text input is focused and has content, intercept left/right arrow
  // keys on the Dialog context so they move the cursor instead of switching
  // tabs in BaseTabDialog.  These child handlers fire before BTD's handlers
  // due to React's child-first effect ordering.
  // Always return true when text has content — even at cursor boundaries —
  // so that left/right never triggers tab switching while editing.
  //
  // IMPORTANT: We register with isActive=focus (not focus && hasContent).
  // The handler must be in the stack from mount time so it sits BEFORE BTD's
  // handler in the array (child effects run before parent effects). If we
  // deferred registration until hasContent flips to true, the handler would
  // be pushed AFTER BTD's and invokeAction would hit BTD first.
  // The hasContent check is done dynamically inside the handler via a ref.
  // 入力欄にフォーカスと内容がある場合は、Dialog コンテキストの左右矢印をタブの切り替えでなくカーソルの移動に使う。
  // React のエフェクトは子から先に実行されるので、このハンドラーは BaseTabDialog のものより先に呼ばれる。
  // 内容があればカーソルが端にあっても true を返し、編集中に左右矢印でタブを切り替えない。
  // 登録条件は isActive=focus とし、focus && hasContent にはしない。
  // マウント時に子のハンドラーを配列内で親より先に登録する必要があるため。
  // hasContent が true になってから登録すると親の後に追加され、invokeAction が親を先に呼んでしまう。
  // hasContent はハンドラー内で ref を通して毎回確認する。
  // 【補足】ref に毎描画で最新値を書き込むことで、ハンドラー関数を作り直さずに最新の hasContent を参照できる
  // （useMemo の依存配列に text を入れないため、登録順序が変わらない）。
  const hasContentRef = useRef(text.length > 0);
  hasContentRef.current = text.length > 0;
  const textNavHandlers = useMemo(
    (): Record<string, (key: Key) => boolean> => ({
      'dialog:navigate:left': (key: Key) => {
        if (!hasContentRef.current) return false;
        handleInput(key);
        return true;
      },
      'dialog:navigate:right': (key: Key) => {
        if (!hasContentRef.current) return false;
        handleInput(key);
        return true;
      },
    }),
    [handleInput],
  );
  useRegisterActionHandlers('Dialog', textNavHandlers, focus, {
    prepend: true,
  });

  // 【補足】未入力ならプレースホルダーを灰色で表示する。フォーカス中かつ inverse 表示なら、
  // 先頭 1 文字を反転表示して「ここにカーソルがある」ことを示す。
  const showPlaceholder = text.length === 0 && placeholder;

  if (showPlaceholder) {
    return (
      <Box ref={cursorRef}>
        {focus ? (
          <Text terminalCursorFocus={focus} terminalCursorPosition={0}>
            {cursorStyle === 'inverse' && chalk.inverse(placeholder[0] || ' ')}
            <Text color={theme.text.secondary}>
              {cursorStyle === 'inverse' ? placeholder.slice(1) : placeholder}
            </Text>
          </Text>
        ) : (
          <Text color={theme.text.secondary}>{placeholder}</Text>
        )}
      </Box>
    );
  }

  // 【補足】入力ありの場合は表示中の各行を 1 行ずつ描画する。
  // - mask 指定時は空白以外の文字を mask 文字に置き換える（パスワード入力などの伏せ字）。
  // - カーソル行では、カーソル位置の 1 文字を chalk.inverse で反転表示して疑似カーソルにする。
  // - cpSlice はコードポイント単位の切り出し。絵文字などサロゲートペアを壊さないため String.slice は使わない。
  // - terminalCursorPosition は改造版 Ink に実カーソル位置を伝えるためのもの（IME 用）。
  return (
    <Box ref={cursorRef} flexDirection="column">
      {viewportVisualLines.map((lineText, idx) => {
        const currentVisualRow = visualScrollRow + idx;
        const isCursorLine =
          focus && currentVisualRow === cursorVisualRowAbsolute;

        const displayText = mask
          ? Array.from(lineText)
              .map((ch) => (/\s/.test(ch) ? ch : mask))
              .join('')
          : lineText;

        const lineDisplay =
          isCursorLine && cursorStyle === 'inverse'
            ? cpSlice(displayText, 0, cursorVisualColAbsolute) +
              chalk.inverse(
                cpSlice(
                  displayText,
                  cursorVisualColAbsolute,
                  cursorVisualColAbsolute + 1,
                ) || ' ',
              ) +
              cpSlice(displayText, cursorVisualColAbsolute + 1)
            : displayText;

        return (
          <Box key={idx} height={1}>
            <Text
              terminalCursorFocus={isCursorLine}
              terminalCursorPosition={cpIndexToOffset(
                lineText,
                cursorVisualColAbsolute,
              )}
            >
              {lineDisplay}
            </Text>
          </Box>
        );
      })}
    </Box>
  );
}
