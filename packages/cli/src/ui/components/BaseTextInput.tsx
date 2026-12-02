/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview BaseTextInput — shared text input component with rendering
 * and common readline keyboard handling.
 *
 * Provides:
 *  - Viewport line rendering from a TextBuffer with cursor display
 *  - Placeholder support when buffer is empty
 *  - Configurable border/prefix styling
 *  - Standard readline shortcuts (Ctrl+A/E/K/U/W, Escape, etc.)
 *  - An `onKeypress` interceptor so consumers can layer custom behavior
 *
 * Used by both InputPrompt (with syntax highlighting + complex key handling)
 * and AgentComposer (with minimal customization).
 *
 * 日本語
 * BaseTextInput — 描画と、readline 風の共通キーボード操作をまとめた共有テキスト入力コンポーネント。
 *
 * 提供するもの:
 *  - TextBuffer からビューポート（表示範囲）分の行を描画し、カーソルも表示する
 *  - バッファが空のときのプレースホルダー表示
 *  - 枠線やプレフィックス（先頭記号）のスタイル設定
 *  - 標準的な readline ショートカット（Ctrl+A/E/K/U/W、Escape など）
 *  - 利用側が独自の挙動を上乗せできる `onKeypress` インターセプター
 *
 * InputPrompt（構文ハイライトと複雑なキー処理あり）と AgentComposer（最小限のカスタマイズ）の両方から使われる。
 *
 * 【補足】このファイルの役割: メイン入力欄（components/InputPrompt.tsx）とエージェント用入力欄
 * （components/agent-view/AgentComposer.tsx）の土台。テキストの中身・カーソル・折り返しは
 * TextBuffer（./shared/text-buffer.ts）が持ち、本コンポーネントはキー入力を TextBuffer の操作に変換し、
 * TextBuffer が計算した「見た目上の行（visual line）」を描画する、という分担になっている。
 * もう一つの重要な役割は IME（日本語入力などの変換ウィンドウ）のための物理カーソル位置の設定（後述）。
 */

import type { ReactNode } from 'react';
import { useCallback, useRef } from 'react';
import { Box, Text, type DOMElement, useBoxMetrics, useCursor } from 'ink';
import type { TextBuffer } from './shared/text-buffer.js';
import { TextInputMouseController } from './shared/TextInputMouseController.js';
import type { Key } from '../hooks/useKeypress.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { keyMatchers, Command } from '../keyMatchers.js';
import stringWidth from 'string-width';
import { cpSlice, cpLen, truncateToWidth } from '../utils/textUtils.js';
import { theme } from '../semantic-colors.js';
import { renderSoftwareCursor } from '../utils/software-cursor.js';

// 【補足】上枠線に右寄せラベルを埋め込むときの装飾幅。`─── label ──` の
// 「ラベル前後の空白 2 + 末尾の ── 2」= 4 桁。ラベルの前には最低 1 本の ─ を残す。
const TOP_BORDER_LABEL_DECORATION_WIDTH = 4;
const TOP_BORDER_MIN_LEADING_DASHES = 1;

// ─── Types ──────────────────────────────────────────────────
// （ここからは型定義）

// 【補足】renderLine（行描画関数）に 1 行ごとに渡される情報。
// 「visual line」は端末幅で折り返した後の見た目上の行、「logical line」は改行で区切られた元の行。
export interface RenderLineOptions {
  /** The text content of this visual line. （この見た目上の行のテキスト） */
  lineText: string;
  /** Whether the cursor is on this visual line. （カーソルがこの行にあるか） */
  isOnCursorLine: boolean;
  /** The cursor column within this visual line (visual col, not logical). （この行内でのカーソル桁。論理位置ではなく見た目上の桁） */
  cursorCol: number;
  /** Whether the cursor should be rendered. （カーソルを描画するか） */
  showCursor: boolean;
  /** Index of this line within the rendered viewport (0-based). （描画中ビューポート内での行番号、0 始まり） */
  visualLineIndex: number;
  /** Absolute visual line index (scrollVisualRow + visualLineIndex). （バッファ全体での見た目上の行番号） */
  absoluteVisualIndex: number;
  /** The underlying text buffer. （元になっているテキストバッファ） */
  buffer: TextBuffer;
  /** The first visible visual row (scroll offset). （表示中の先頭行 = スクロール量） */
  scrollVisualRow: number;
}

export interface BaseTextInputProps {
  /** The text buffer driving this input. （この入力欄の状態を持つテキストバッファ） */
  buffer: TextBuffer;
  /** Called when the user submits (Enter). Buffer is cleared automatically. （Enter で送信されたときに呼ばれる。バッファは自動で空になる） */
  onSubmit: (text: string) => void;
  /**
   * Optional key interceptor. Called before default readline handling.
   * Return `true` if the key was handled (skips default processing).
   *
   * 日本語
   * 任意のキーインターセプター。既定の readline 処理より先に呼ばれる。
   * キーを処理済みなら `true` を返す（既定処理をスキップする）。
   */
  onKeypress?: (key: Key) => boolean;
  /** Whether to show the blinking block cursor. Defaults to true. （ブロックカーソルを表示するか。既定 true） */
  showCursor?: boolean;
  /** Placeholder text shown when the buffer is empty. （バッファが空のときに表示するプレースホルダー） */
  placeholder?: string;
  /** Custom prefix node (defaults to `> `). （行頭に置く独自ノード。既定は `> `） */
  prefix?: ReactNode;
  /** Width of the prefix in terminal columns. Defaults to 2 (for "> "). （プレフィックスの表示桁数。既定 2） */
  prefixWidth?: number;
  /** Border color for the input box. （入力欄の枠線色） */
  borderColor?: string;
  /** Label rendered on the top border line (right-aligned). Plain string for width calculation. （上枠線に右寄せで描くラベル。幅計算のためプレーン文字列） */
  topRightLabel?: string;
  /** Whether keyboard handling is active. Defaults to true. （キーボード処理を有効にするか。既定 true） */
  isActive?: boolean;
  /**
   * Custom line renderer for advanced rendering (e.g. syntax highlighting).
   * When not provided, lines are rendered as plain text with cursor overlay.
   *
   * 日本語
   * 高度な描画（例: 構文ハイライト）のための独自の行描画関数。
   * 指定しない場合は、プレーンテキストにカーソルを重ねて描画する（defaultRenderLine）。
   */
  renderLine?: (opts: RenderLineOptions) => ReactNode;
  /** Enable click-to-position-cursor (alternate-screen / ui.useTerminalBuffer mode). （クリックでカーソル位置を移動する機能を有効化。代替画面 / ui.useTerminalBuffer モード用） */
  mouseEnabled?: boolean;
}

// ─── Default line renderer ──────────────────────────────────
// （既定の行描画関数）

/**
 * Renders a single visual line with a high-contrast block cursor.
 * Uses codepoint-aware string operations for Unicode/emoji safety.
 *
 * 日本語
 * 見た目上の 1 行を、高コントラストのブロックカーソル付きで描画する。
 * Unicode や絵文字で壊れないよう、コードポイント単位の文字列操作を使う。
 * 【補足】JS の文字列は UTF-16 なので、絵文字などサロゲートペアの文字は `str.slice` だと
 * 途中で切れてしまう。cpSlice/cpLen（../utils/textUtils.ts）はコードポイント単位で数える。
 */
export function defaultRenderLine({
  lineText,
  isOnCursorLine,
  cursorCol,
  showCursor,
}: RenderLineOptions): ReactNode {
  if (!isOnCursorLine || !showCursor) {
    return <Text>{lineText || ' '}</Text>;
  }

  const len = cpLen(lineText);

  // Cursor past end of line — append cursor space
  // カーソルが行末より後ろにある → カーソル用の空白を末尾に付け足す
  // 【補足】'\u200B' はゼロ幅スペース。末尾の空白が端末側で切り捨てられないようにするためと思われる【推測】。
  if (cursorCol >= len) {
    return (
      <Text>
        {lineText}
        {renderSoftwareCursor(' ') + '\u200B'}
      </Text>
    );
  }

  const before = cpSlice(lineText, 0, cursorCol);
  const cursorChar = cpSlice(lineText, cursorCol, cursorCol + 1);
  const after = cpSlice(lineText, cursorCol + 1);

  return (
    <Text>
      {before}
      {renderSoftwareCursor(cursorChar)}
      {after}
    </Text>
  );
}

// ─── Helpers ────────────────────────────────────────────────
// （ここからは補助関数）

// 【補足】getPhysicalCursorPosition に渡す状態一式。hasMeasured は Ink がレイアウト計測を
// 1 回以上終えたか（未計測だと座標が 0 のままで誤った位置にカーソルを置いてしまう）。

export type PhysicalCursorState = {
  hasMeasured: boolean;
  showCursor: boolean;
  cursorVisualRow: number;
  cursorVisualCol: number;
  scrollVisualRow: number;
  linesToRender: string[];
  prefixWidth: number;
};

export function getAbsolutePosition(
  node: DOMElement | null,
): { top: number; left: number } | undefined {
  // Lazy cursor getters rely on this being the only undefined path.
  // 遅延評価のカーソル getter は、undefined を返す経路がここだけであることを前提にしている。
  // 【補足】getPhysicalCursorPosition で node が null でないことを確認済みなので、
  // getter 内で `!`（非 null アサーション）を使っても安全、という意味。
  // 以降は Yoga（Ink が使う Flexbox レイアウトエンジン）の計算結果を親方向にたどって足し合わせ、
  // 画面上の絶対座標（top/left）を求める。
  if (!node) return undefined;

  let top = 0;
  let left = 0;
  let current: DOMElement | undefined = node;
  while (current) {
    const layout = current.yogaNode?.getComputedLayout();
    if (layout) {
      top += layout.top;
      left += layout.left;
    }
    current = current.parentNode;
  }

  return { top, left };
}

// 【補足】IME（かな漢字変換などの入力方式）用に、端末の「本物の」カーソル位置を計算する。
// 画面上のカーソルは renderSoftwareCursor で文字を反転表示した「ソフトウェアカーソル」だが、
// IME の変換候補ウィンドウは端末の物理カーソル位置に表示されるため、そこも入力位置に合わせる必要がある。
// x = 入力欄の左端 + プレフィックス幅 + カーソル前の文字列の表示幅（全角は 2 桁: string-width で計算）
// y = 入力欄の上端 + ビューポート内の行 + 1（上枠線の 1 行分）
export function getPhysicalCursorPosition(
  node: DOMElement | null,
  {
    hasMeasured,
    showCursor,
    cursorVisualRow,
    cursorVisualCol,
    scrollVisualRow,
    linesToRender,
    prefixWidth,
  }: PhysicalCursorState,
): { x: number; y: number } | undefined {
  if (!showCursor || !hasMeasured) return undefined;

  if (!node) return undefined;

  const relativeRow = cursorVisualRow - scrollVisualRow;
  const lineText = linesToRender[relativeRow] || '';
  const textBeforeCursor = cpSlice(lineText, 0, cursorVisualCol);
  const physicalCol = stringWidth(textBeforeCursor);
  return {
    // Ink recalculates Yoga layout after this render, before reading these values.
    // Ink はこの描画の後、これらの値を読む前に Yoga レイアウトを再計算する。
    // 【補足】そのため x/y は getter（アクセス時に計算）にして、最新のレイアウトで座標を求めている。
    get x() {
      return getAbsolutePosition(node)!.left + prefixWidth + physicalCol;
    },
    get y() {
      return getAbsolutePosition(node)!.top + relativeRow + 1;
    },
  };
}

// ─── Component ──────────────────────────────────────────────
// （コンポーネント本体）

export const BaseTextInput = ({
  buffer,
  onSubmit,
  onKeypress,
  showCursor = true,
  placeholder,
  prefix,
  prefixWidth = 2,
  borderColor,
  topRightLabel,
  isActive = true,
  renderLine = defaultRenderLine,
  mouseEnabled = false,
}: BaseTextInputProps): ReactNode => {
  // ── Keyboard handling ──
  // （キーボード処理）
  // 【補足】上から順に判定し、最初に一致した処理だけを行って return する（優先順位つきのディスパッチ）。
  // keyMatchers（../keyMatchers.ts）は「コマンド → キーが一致するか」の関数表で、キー割り当ての定義を一元化している。

  const handleKey = useCallback(
    (key: Key) => {
      // Let the consumer intercept first
      // 利用側に先に横取りさせる
      if (onKeypress?.(key)) {
        return;
      }

      // 【補足】表示モード切り替えキー（Alt+M: Markdown 整形表示 'render' と生テキスト 'raw' の切り替え）は
      // AppContainer.tsx の isRenderModeToggleKey() 側で処理されるので、ここでは「m」を入力させずに無視する。
      if (keyMatchers[Command.TOGGLE_RENDER_MODE](key)) {
        return;
      }

      // ── Standard readline shortcuts ──
      // （標準的な readline ショートカット）

      // Submit (Enter, no modifiers)
      // 送信（修飾キーなしの Enter）。空白だけの入力は送信しない
      if (keyMatchers[Command.SUBMIT](key)) {
        if (buffer.text.trim()) {
          const text = buffer.text;
          buffer.setText('');
          onSubmit(text);
        }
        return;
      }

      // Newline (Shift+Enter, Ctrl+Enter, Ctrl+J)
      // 改行の挿入（Shift+Enter、Ctrl+Enter、Ctrl+J）
      if (keyMatchers[Command.NEWLINE](key)) {
        buffer.newline();
        return;
      }

      // Escape → clear input
      // Escape → 入力をクリア
      if (keyMatchers[Command.ESCAPE](key)) {
        if (buffer.text.length > 0) {
          buffer.setText('');
        }
        return;
      }

      // Ctrl+C → clear input
      // Ctrl+C → 入力をクリア
      if (keyMatchers[Command.CLEAR_INPUT](key)) {
        if (buffer.text.length > 0) {
          buffer.setText('');
        }
        return;
      }

      // Ctrl+A → home
      // Ctrl+A → 行頭へ移動
      if (keyMatchers[Command.HOME](key)) {
        buffer.move('home');
        return;
      }

      // Ctrl+E → end
      // Ctrl+E → 行末へ移動
      if (keyMatchers[Command.END](key)) {
        buffer.move('end');
        return;
      }

      // Ctrl+K → kill to end of line
      // Ctrl+K → カーソルから行末までを削除
      if (keyMatchers[Command.KILL_LINE_RIGHT](key)) {
        buffer.killLineRight();
        return;
      }

      // Ctrl+U → kill to start of line
      // Ctrl+U → 行頭からカーソルまでを削除
      if (keyMatchers[Command.KILL_LINE_LEFT](key)) {
        buffer.killLineLeft();
        return;
      }

      // Ctrl+W / Alt+Backspace → delete word backward
      // Ctrl+W / Alt+Backspace → カーソル直前の単語を削除
      if (keyMatchers[Command.DELETE_WORD_BACKWARD](key)) {
        buffer.deleteWordLeft();
        return;
      }

      // Ctrl+X Ctrl+E → open in external editor
      // Ctrl+X Ctrl+E → 外部エディター（$EDITOR 等）で開いて編集する
      if (keyMatchers[Command.OPEN_EXTERNAL_EDITOR](key)) {
        buffer.openInExternalEditor();
        return;
      }

      // Tab — never insert literal tab characters into the buffer;
      // consumers that need Tab behaviour should intercept it via onKeypress.
      // Tab — タブ文字をそのままバッファに挿入することはしない。
      // Tab の挙動が必要な利用側（補完など）は onKeypress で横取りすること。
      // 【補足】ただし貼り付け（key.paste）中のタブ文字はテキストの一部なので通す。
      if ((key.name === 'tab' || key.sequence === '\t') && !key.paste) {
        return;
      }

      // Backspace
      // バックスペース（端末によって '\x7f' や Ctrl+H として届くため複数の形を判定する）
      if (
        key.name === 'backspace' ||
        key.sequence === '\x7f' ||
        (key.ctrl && key.name === 'h')
      ) {
        buffer.backspace();
        return;
      }

      // Fallthrough — delegate to buffer's built-in input handler
      // どれにも該当しない → バッファ組み込みの入力処理（通常の文字挿入や矢印キー移動など）に任せる
      buffer.handleInput(key);
    },
    [buffer, onSubmit, onKeypress],
  );

  useKeypress(handleKey, { isActive });

  // ── Rendering ──
  // （ここからは描画処理）
  // 【補足】viewportVisualLines は表示範囲内の見た目上の行、visualCursor は [行, 桁] のタプル。
  // `const [a, b] = arr` は配列の分割代入（destructuring）。

  const linesToRender = buffer.viewportVisualLines;
  const [cursorVisualRow, cursorVisualCol] = buffer.visualCursor;
  const scrollVisualRow = buffer.visualScrollRow;

  // ── Physical cursor positioning for IME ──
  // （IME のための物理カーソル位置決め）
  // 【補足】useRef は再描画をまたいで同じオブジェクトを保持する React のフック。ここでは Ink の要素参照を持つ。
  const boxRef = useRef<DOMElement | null>(null);
  const linesRef = useRef<DOMElement | null>(null);
  const { hasMeasured } = useBoxMetrics(boxRef);
  const { setCursorPosition } = useCursor();
  const cursorPosition = getPhysicalCursorPosition(boxRef.current, {
    hasMeasured,
    showCursor,
    cursorVisualRow,
    cursorVisualCol,
    scrollVisualRow,
    linesToRender,
    prefixWidth,
  });
  // Ink snapshots this value in its insertion effect, so it must be set
  // during render rather than from another effect.
  // Ink はこの値を自身の挿入エフェクト（insertion effect）でスナップショットするため、
  // 別のエフェクトからではなく描画中に設定しなければならない。
  setCursorPosition(cursorPosition);

  const resolvedBorderColor = borderColor ?? theme.border.focused;
  const resolvedPrefix = prefix ?? (
    <Text color={theme.text.accent}>{'> '}</Text>
  );

  const columns = process.stdout.columns || 80;
  // Build the top border line: ─────── label ──
  // Reserve the label decoration and at least one leading dash.
  // 上枠線 `─────── label ──` を組み立てる。
  // ラベルの装飾分と、先頭の ─ 最低 1 本分の幅を確保する（ラベルが長ければ truncateToWidth で切り詰める）。
  const labelBudget =
    columns - TOP_BORDER_LABEL_DECORATION_WIDTH - TOP_BORDER_MIN_LEADING_DASHES;
  const renderedLabel = topRightLabel
    ? truncateToWidth(topRightLabel, labelBudget)
    : '';
  const labelWidth = renderedLabel
    ? stringWidth(renderedLabel) + TOP_BORDER_LABEL_DECORATION_WIDTH
    : 0;
  const dashCount = columns - labelWidth;
  const topBorderLine = renderedLabel
    ? `${'─'.repeat(dashCount)} ${renderedLabel} ${'─'.repeat(2)}`
    : '─'.repeat(columns);

  // 【補足】JSX 内の既存コメントの訳: 「背景色で塗りつぶさない: 入力欄を端末自身の背景に溶け込ませ、
  // 端末やテーマが違っても見た目が一貫するようにする」。
  // 描画構成: (マウス制御) → 上枠線 → [プレフィックス | 行の列] → 下枠線。
  // バッファが空でプレースホルダーがあれば、その先頭 1 文字をカーソルとして反転表示する。
  return (
    <Box ref={boxRef} flexDirection="column">
      {mouseEnabled && isActive && (
        <TextInputMouseController
          linesRef={linesRef}
          buffer={buffer}
          visibleLineCount={linesToRender.length}
        />
      )}
      <Text color={resolvedBorderColor} wrap="truncate-end">
        {topBorderLine}
      </Text>
      <Box
        borderStyle="single"
        borderTop={false}
        borderBottom={true}
        borderLeft={false}
        borderRight={false}
        borderColor={resolvedBorderColor}
      >
        {resolvedPrefix}
        {/* No background fill: the input area blends into the terminal's own
            background so it stays consistent across terminals and themes. */}
        <Box flexGrow={1} flexDirection="column" ref={linesRef}>
          {buffer.text.length === 0 && placeholder ? (
            showCursor ? (
              <Text>
                {renderSoftwareCursor(placeholder.slice(0, 1))}
                <Text color={theme.text.secondary}>{placeholder.slice(1)}</Text>
              </Text>
            ) : (
              <Text color={theme.text.secondary}>{placeholder}</Text>
            )
          ) : (
            linesToRender.map((lineText, idx) => {
              const absoluteVisualIndex = scrollVisualRow + idx;
              const isOnCursorLine = absoluteVisualIndex === cursorVisualRow;

              return (
                <Box key={idx} height={1}>
                  {renderLine({
                    lineText,
                    isOnCursorLine,
                    cursorCol: cursorVisualCol,
                    showCursor,
                    visualLineIndex: idx,
                    absoluteVisualIndex,
                    buffer,
                    scrollVisualRow,
                  })}
                </Box>
              );
            })
          )}
        </Box>
      </Box>
    </Box>
  );
};
