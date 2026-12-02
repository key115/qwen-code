/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ダイアログ等で使う汎用の 1 行／複数行テキスト入力欄 TextInput。
// 編集ロジック（カーソル移動、折り返し、外部エディター起動など）は同ディレクトリの
// text-buffer.ts の useTextBuffer に任せ、ここではキー入力の振り分けと、点滅する
// ソフトウェアカーソル付きの描画を行う。メインのプロンプト入力欄（InputPrompt / BaseTextInput）とは別物。
// 主な利用元: ApiKeyInput.tsx、SettingInputPrompt.tsx、PermissionsDialog.tsx、
// messages/AskUserQuestionDialog.tsx、subagents/create/TextEntryStep.tsx など。
import { Box, Text, useStdin } from 'ink';
import stringWidth from 'string-width';
import { useTextBuffer } from './text-buffer.js';
import { usePreferredEditor } from '../../hooks/usePreferredEditor.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { keyMatchers, Command } from '../../keyMatchers.js';
import { cpSlice, cpLen } from '../../utils/textUtils.js';
import { theme } from '../../semantic-colors.js';
import { Colors } from '../../colors.js';
import type { Key } from '../../hooks/useKeypress.js';
import { useCallback, useRef, useEffect, useState } from 'react';
import { renderSoftwareCursor } from '../../utils/software-cursor.js';

export interface TextInputProps {
  value: string;
  onChange: (text: string) => void;
  onSubmit?: (text: string) => void;
  /** Called when Tab is pressed; if provided, prevents the default tab-insertion behaviour. （Tab 押下時に呼ばれる。指定するとタブ文字の挿入という既定動作を行わない） */
  onTab?: (key: Key) => void;
  /** Called when ↑ is pressed; if provided, prevents cursor-up in the buffer. （↑ 押下時に呼ばれる。指定するとバッファ内のカーソル上移動を行わない） */
  onUp?: () => void;
  /** Called when ↓ is pressed; if provided, prevents cursor-down in the buffer. （↓ 押下時に呼ばれる。指定するとバッファ内のカーソル下移動を行わない） */
  onDown?: () => void;
  placeholder?: string;
  height?: number; // lines in viewport; >1 enables multiline （表示領域の行数。1 より大きいと複数行入力が有効）
  isActive?: boolean; // when false, ignore keypresses （false のときキー入力を無視する）
  validationErrors?: string[];
  inputWidth?: number;
  initialCursorOffset?: number;
  ellipsizeOverflow?: boolean;
}

// 【補足】表示幅に収まらない文字列を中央で省略する（例: "abcdefghij", 7 → "ab...ij"）。
// stringWidth は全角文字を 2 列として数える端末上の表示幅、cpSlice/cpLen はコードポイント単位
// （サロゲートペアを壊さない）の切り出し・長さ。JavaScript の string.length は UTF-16 単位なので注意。
function ellipsizeMiddle(text: string, width: number): string {
  if (width <= 0) return '';
  if (stringWidth(text) <= width) return text;
  if (width <= 3) return cpSlice(text, 0, width);

  const available = width - 3;
  const headLength = Math.ceil(available / 2);
  const tailLength = Math.floor(available / 2);
  return `${cpSlice(text, 0, headLength)}...${cpSlice(
    text,
    cpLen(text) - tailLength,
  )}`;
}

export function TextInput({
  value,
  onChange,
  onSubmit,
  onTab,
  onUp,
  onDown,
  placeholder,
  height = 1,
  isActive = true,
  validationErrors = [],
  inputWidth = 80,
  initialCursorOffset,
  ellipsizeOverflow = false,
}: TextInputProps) {
  const allowMultiline = height > 1;
  const [cursorVisible, setCursorVisible] = useState(isActive);

  // Stabilize onChange to avoid triggering useTextBuffer's onChange effect every render
  // onChange の参照を安定させ、useTextBuffer 側の onChange 用エフェクトが毎レンダリング発火するのを防ぐ。
  // 【補足】最新の onChange を ref に入れておき、参照が変わらない stableOnChange 経由で呼ぶ定石。
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);
  const stableOnChange = useCallback((text: string) => {
    onChangeRef.current?.(text);
  }, []);

  const preferredEditor = usePreferredEditor();
  const { stdin, setRawMode } = useStdin();

  const buffer = useTextBuffer({
    initialText: value || '',
    initialCursorOffset,
    viewport: { height, width: inputWidth },
    stdin,
    setRawMode,
    // 【補足】パス補完などのファイルパス判定は不要なので常に false。
    isValidPath: () => false,
    onChange: stableOnChange,
    preferredEditor,
  });

  // 【補足】アクティブな間、530ms ごとにカーソル表示を反転させて点滅させる。
  // 非アクティブになるかアンマウントされるとクリーンアップで clearInterval する。
  useEffect(() => {
    if (!isActive) {
      setCursorVisible(false);
      return;
    }

    setCursorVisible(true);
    const interval = setInterval(() => {
      setCursorVisible((visible) => !visible);
    }, 530);
    return () => clearInterval(interval);
  }, [isActive]);

  const handleSubmit = () => {
    if (!onSubmit) return;
    onSubmit(buffer.text);
  };

  useKeypress(
    (key: Key) => {
      if (!buffer || !isActive) return;

      // Tab completion: delegate to caller instead of inserting a tab character
      // During paste, let tab through as literal content (e.g. Excel tab-separated data)
      //
      // 日本語
      // Tab 補完: タブ文字を挿入する代わりに呼び出し元へ委譲する。
      // ペースト中は、タブを文字どおりの内容として通す（例: Excel のタブ区切りデータ）。
      if (key.name === 'tab' && !key.paste) {
        onTab?.(key);
        return;
      }

      // Arrow-key completion navigation: delegate to caller
      // 矢印キーによる補完候補の移動: 呼び出し元へ委譲する。
      if (key.name === 'up' && onUp) {
        onUp();
        return;
      }
      if (key.name === 'down' && onDown) {
        onDown();
        return;
      }

      // Multiline newline insertion (Shift+Enter etc.) — check before SUBMIT
      // so that modified-Return keys aren't swallowed by the submit branch.
      //
      // 日本語
      // 複数行モードでの改行挿入（Shift+Enter など）。修飾キー付きの Return が送信分岐に
      // 吸い込まれないよう、SUBMIT より先に判定する。
      if (allowMultiline && keyMatchers[Command.NEWLINE](key)) {
        buffer.newline();
        return;
      }

      // Submit on Enter (plain Return). In single-line mode any Return
      // variant submits since there is no newline concept.
      //
      // 日本語
      // Enter（修飾なしの Return）で送信する。1 行モードでは改行という概念が無いので、
      // どの種類の Return でも送信する。
      if (
        keyMatchers[Command.SUBMIT](key) ||
        (!allowMultiline && key.name === 'return')
      ) {
        handleSubmit();
        return;
      }

      // Navigation helpers
      // カーソル移動の補助（行頭・行末）
      if (keyMatchers[Command.HOME](key)) {
        buffer.move('home');
        return;
      }
      if (keyMatchers[Command.END](key)) {
        buffer.move('end');
        buffer.moveToOffset(cpLen(buffer.text));
        return;
      }

      if (keyMatchers[Command.CLEAR_INPUT](key)) {
        if (buffer.text.length > 0) buffer.setText('');
        return;
      }
      if (keyMatchers[Command.KILL_LINE_RIGHT](key)) {
        buffer.killLineRight();
        return;
      }
      if (keyMatchers[Command.KILL_LINE_LEFT](key)) {
        buffer.killLineLeft();
        return;
      }

      if (keyMatchers[Command.OPEN_EXTERNAL_EDITOR](key)) {
        buffer.openInExternalEditor();
        return;
      }

      // 【補足】上のどれにも該当しないキー（通常の文字入力、Backspace、←→ など）は
      // text-buffer の汎用ハンドラーに任せる。
      buffer.handleInput(key);
    },
    { isActive },
  );

  if (!buffer) return null;

  // 【補足】描画は 3 通りに分岐する:
  //   1. 入力が空でプレースホルダーがある → プレースホルダーを灰色で表示（先頭文字にカーソル）
  //   2. ellipsizeOverflow 指定で幅を超える → 中央を "..." で省略した 1 行表示
  //   3. それ以外 → 表示中の各行を inputWidth まで空白で埋め、カーソル位置の文字を反転表示
  //      （行末にカーソルがあり行が満杯なら、末尾に空白のカーソルを追加）
  const linesToRender = buffer.viewportVisualLines;
  const [cursorVisualRowAbsolute, cursorVisualColAbsolute] =
    buffer.visualCursor;
  const scrollVisualRow = buffer.visualScrollRow;
  const shouldRenderCursor = isActive && cursorVisible;

  return (
    <Box flexDirection="column" gap={1}>
      <Box>
        <Text color={theme.text.accent}>{'> '}</Text>
        <Box flexGrow={1} flexDirection="column">
          {buffer.text.length === 0 && placeholder ? (
            shouldRenderCursor ? (
              <Text>
                {renderSoftwareCursor(placeholder.slice(0, 1))}
                <Text color={Colors.Gray}>{placeholder.slice(1)}</Text>
              </Text>
            ) : (
              <Text color={Colors.Gray}>{placeholder}</Text>
            )
          ) : ellipsizeOverflow && stringWidth(buffer.text) > inputWidth ? (
            <Text>{ellipsizeMiddle(buffer.text, inputWidth)}</Text>
          ) : (
            linesToRender.map((lineText, visualIdxInRenderedSet) => {
              const cursorVisualRow = cursorVisualRowAbsolute - scrollVisualRow;
              let display = cpSlice(lineText, 0, inputWidth);
              const currentVisualWidth = stringWidth(display);
              if (currentVisualWidth < inputWidth) {
                display = display + ' '.repeat(inputWidth - currentVisualWidth);
              }

              if (
                shouldRenderCursor &&
                visualIdxInRenderedSet === cursorVisualRow
              ) {
                const relativeVisualColForHighlight = cursorVisualColAbsolute;
                if (relativeVisualColForHighlight >= 0) {
                  if (relativeVisualColForHighlight < cpLen(display)) {
                    const charToHighlight =
                      cpSlice(
                        display,
                        relativeVisualColForHighlight,
                        relativeVisualColForHighlight + 1,
                      ) || ' ';
                    const highlighted = renderSoftwareCursor(charToHighlight);
                    display =
                      cpSlice(display, 0, relativeVisualColForHighlight) +
                      highlighted +
                      cpSlice(display, relativeVisualColForHighlight + 1);
                  } else if (
                    relativeVisualColForHighlight === cpLen(display) &&
                    cpLen(display) === inputWidth
                  ) {
                    display = display + renderSoftwareCursor(' ');
                  }
                }
              }
              return (
                <Text key={`line-${visualIdxInRenderedSet}`}>{display}</Text>
              );
            })
          )}
        </Box>
      </Box>

      {validationErrors.length > 0 && (
        <Box flexDirection="column">
          {validationErrors.map((error, index) => (
            <Text key={index} color={theme.status.error}>
              ⚠ {error}
            </Text>
          ))}
        </Box>
      )}
    </Box>
  );
}
