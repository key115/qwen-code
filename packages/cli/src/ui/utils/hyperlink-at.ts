/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReadonlyFrame } from 'ink';

// 【補足】このファイルの役割: マウスでクリック/右クリックした画面上のセルが、OSC 8 ハイパーリンク
// （端末でクリック可能なリンクを表すエスケープシーケンス `ESC ] 8 ; params ; URL BEL`）の中にあるかを調べ、
// その URL を取り出す。Ink が合成した描画フレーム（ReadonlyFrame）のセル情報を直接参照する。
// 呼び出し元: packages/cli/src/ui/components/HistoryItemDisplay.tsx、
// packages/cli/src/ui/context-menu/ContentMouseController.tsx（右クリックメニュー等）。

/**
 * Extract the URI from an OSC 8 hyperlink escape carried in a frame cell's
 * styles. Handles the forms this codebase emits and their multiplexer
 * wrappers:
 *
 * - plain:        `\x1b]8;;URL\x07`            (BEL terminator)
 * - ST variant:   `\x1b]8;;URL\x1b\\`          (some terminals/libs)
 * - C1 ST:        `\x1b]8;;URL\x9c`
 * - tmux/screen:  `\x1bPtmux;\x1b\x1b]8;;URL\x07\x1b\\` (doubled ESC inside
 *                 DCS passthrough)
 *
 * The parser searches for the `]8;` marker rather than anchoring at the
 * string start so DCS wrappers and doubled ESCs don't matter, skips the OSC 8
 * parameter section (up to the first `;` after the marker), and reads the URI
 * up to any C0 control (BEL, ESC-start-of-ST, LF/CR/TAB, …) or C1 ST.
 * Terminating on every C0 control — not just the three legal terminators —
 * keeps a hostile or malformed envelope from smuggling control characters into
 * the extracted URL (legitimate URLs never contain C0, DEL, or C1 controls;
 * the in-house emitter strips them via `sanitizeForOsc` before wrapping).
 *
 * 日本語
 * フレームのセルのスタイルに含まれる OSC 8 ハイパーリンクのエスケープから URI を取り出す。
 * このコードベースが出力する形式と、そのマルチプレクサ（tmux 等）用の包み形式に対応する:
 *
 * - 通常:          `\x1b]8;;URL\x07`（BEL で終端）
 * - ST 版:         `\x1b]8;;URL\x1b\\`（一部の端末/ライブラリ）
 * - C1 ST:         `\x1b]8;;URL\x9c`
 * - tmux/screen:   `\x1bPtmux;\x1b\x1b]8;;URL\x07\x1b\\`（DCS パススルー内で ESC が二重化される）
 *
 * パーサーは文字列の先頭に固定せず `]8;` のマーカーを探すので、DCS の包みや二重化された ESC は問題にならない。
 * OSC 8 のパラメータ部（マーカー後の最初の `;` まで）を飛ばし、任意の C0 制御文字（BEL、ST 開始の ESC、
 * LF/CR/TAB …）または C1 ST までを URI として読む。正規の 3 つの終端文字だけでなくすべての C0 制御文字で
 * 終端することで、悪意ある/壊れた囲みが取り出した URL に制御文字を紛れ込ませるのを防ぐ（正当な URL は
 * C0・DEL・C1 制御文字を決して含まない。自前の出力側は包む前に `sanitizeForOsc` で取り除いている）。
 */
export function extractUrlFromOsc8Code(code: string): string | undefined {
  const marker = code.indexOf(']8;');
  if (marker === -1) return undefined;
  const paramsEnd = code.indexOf(';', marker + 3);
  if (paramsEnd === -1) return undefined;
  const urlStart = paramsEnd + 1;
  let end = urlStart;
  while (end < code.length) {
    const c = code.charCodeAt(end);
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) break;
    end++;
  }
  const url = code.slice(urlStart, end);
  return url.length > 0 ? url : undefined;
}

/**
 * Return the hyperlink URL at a composited-frame cell, or `undefined` when
 * the cell is not inside an OSC 8 link.
 *
 * Ink preserves OSC 8 escapes in per-cell `styles` through compositing (each
 * character inside a link carries the link-open `AnsiCode`), so hit-testing
 * needs no knowledge of markdown, wrapping, or character widths — the frame
 * already resolved all of it. Wide characters are handled by snapping from
 * the trailing spacer half to the leading fullWidth cell, mirroring the
 * selection stack.
 *
 * 日本語
 * 合成済みフレームのセル位置にあるハイパーリンクの URL を返す。セルが OSC 8 リンクの中に無ければ `undefined`。
 *
 * Ink は合成の過程で OSC 8 エスケープをセルごとの `styles` に保持する（リンク内の各文字が
 * リンク開始の `AnsiCode` を持つ）ので、当たり判定に Markdown・折り返し・文字幅の知識は不要
 * — フレームがすでにすべて解決している。全角文字（幅 2 の文字）は、後半の空白セルから前半の
 * fullWidth セルへ寄せることで扱い、選択処理と同じ方式に揃えている。
 * 【補足】x, y は 0 始まりの列・行。styles の要素は型が緩いため、code プロパティが文字列かを実行時に確認している。
 */
export function hyperlinkAtCell(
  frame: ReadonlyFrame | null | undefined,
  x: number,
  y: number,
): string | undefined {
  const row = frame?.cells[y];
  if (!row) return undefined;
  let cell = row[x];
  if (cell && cell.value === '' && x > 0 && row[x - 1]?.fullWidth) {
    cell = row[x - 1];
  }
  if (!cell) return undefined;
  for (const style of cell.styles) {
    if (
      typeof style === 'object' &&
      style !== null &&
      typeof (style as { code?: unknown }).code === 'string'
    ) {
      const url = extractUrlFromOsc8Code((style as { code: string }).code);
      if (url) return url;
    }
  }
  return undefined;
}
