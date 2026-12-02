/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import ansiEscapes from 'ansi-escapes';

import { isWsl } from '@qwen-code/qwen-code-core/utils/terminal-env.js';

// 【補足】このファイルの役割: Ink が動的領域を消去するときに出す「行消去＋カーソル 1 行上」の
// 長い繰り返しを、「n 行上へ一気に移動 → 各行を消去しつつ 1 行ずつ下へ → n 行上へ戻る」形に
// 書き換え、ストリーミング描画中のスクロールバックの揺れ（bounce）を抑える。
// stdout.write をモンキーパッチして書き換えと統計（書き込み回数・バイト数など）収集を行う。
// 主な呼び出し元: packages/cli/src/ui/startInteractiveUI.tsx（installTerminalRedrawOptimizer）。
// terminal-resize-reflow.ts も ERASE_LINE / createEraseLinesPattern / countOccurrences を利用する。

// 【補足】CSI（ESC[）を使う ANSI 制御シーケンス: 2K=行全体を消去、1A=1 行上、1B=1 行下、G=行頭へ。
const ESC = '\u001B[';
export const ERASE_LINE = `${ESC}2K`;
const CURSOR_UP_ONE = `${ESC}1A`;
const CURSOR_DOWN_ONE = `${ESC}1B`;
const CURSOR_LEFT = `${ESC}G`;

// 【補足】ansi-escapes の eraseLines(n) が出力する形（「行消去＋1 行上」の 1 回以上の繰り返し、
// 最後に「行消去＋行頭へ」）に一致する正規表現を作る。flags に 'g' を渡すと全件置換用になる。
export function createEraseLinesPattern(flags?: string): RegExp {
  return new RegExp(
    `(?:${escapeRegExp(ERASE_LINE + CURSOR_UP_ONE)})+${escapeRegExp(
      ERASE_LINE + CURSOR_LEFT,
    )}`,
    flags,
  );
}

const MULTILINE_ERASE_LINES_PATTERN = createEraseLinesPattern('g');

// 【補足】文字列中の正規表現の特殊文字をエスケープし、リテラルとして一致させられるようにする。
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function countOccurrences(value: string, search: string): number {
  // Match core's editHelper.countOccurrences empty-needle semantics; without
  // this guard indexOf('', 0) never advances and the loop hangs.
  // core の editHelper.countOccurrences と同じく、空の検索語では 0 を返す。このガードが無いと
  // indexOf('', 0) が進まずループが無限に回る。
  if (search === '') return 0;
  let count = 0;
  let index = 0;

  while ((index = value.indexOf(search, index)) !== -1) {
    count++;
    index += search.length;
  }

  return count;
}

// 【補足】診断用の統計: stdout への書き込み回数・バイト数、全画面消去の回数、最適化した消去シーケンス数。
// モジュール内の可変オブジェクトで保持し、スナップショットはコピーを返す。
export interface TerminalRedrawStatsSnapshot {
  stdoutWriteCount: number;
  stdoutBytes: number;
  clearTerminalCount: number;
  eraseLinesOptimizedCount: number;
}

const terminalRedrawStats: TerminalRedrawStatsSnapshot = {
  stdoutWriteCount: 0,
  stdoutBytes: 0,
  clearTerminalCount: 0,
  eraseLinesOptimizedCount: 0,
};

export function getTerminalRedrawStatsSnapshot(): TerminalRedrawStatsSnapshot {
  return { ...terminalRedrawStats };
}

export function resetTerminalRedrawStats(): void {
  terminalRedrawStats.stdoutWriteCount = 0;
  terminalRedrawStats.stdoutBytes = 0;
  terminalRedrawStats.clearTerminalCount = 0;
  terminalRedrawStats.eraseLinesOptimizedCount = 0;
}

function getChunkByteLength(
  chunk: string | Uint8Array,
  encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
): number {
  if (typeof chunk === 'string') {
    const encoding =
      typeof encodingOrCallback === 'string' ? encodingOrCallback : undefined;
    return Buffer.byteLength(chunk, encoding);
  }

  return chunk.byteLength;
}

// 【補足】出力中の各消去シーケンスを書き換え、書き換えた件数も返す。
// 例: 4 行消去（行消去+上 ×3、行消去+行頭）は、上移動が 3 回なので
//   「3 行上へ」→「行消去, 1 行下」×3 →「行消去」→「3 行上へ」→「行頭へ」
// に変換される。カーソルの最終位置と消去される行は元と同じ。上移動が 1 回以下なら変換しない。
function optimizeMultilineEraseLinesWithCount(output: string): {
  output: string;
  optimizedSequenceCount: number;
} {
  let optimizedSequenceCount = 0;

  const optimizedOutput = output.replace(
    MULTILINE_ERASE_LINES_PATTERN,
    (sequence) => {
      const lineCount = countOccurrences(sequence, ERASE_LINE);
      const cursorUpCount = lineCount - 1;

      if (cursorUpCount <= 1) {
        return sequence;
      }

      optimizedSequenceCount += 1;

      let boundedErase = `${ESC}${cursorUpCount}A`;

      for (let line = 0; line < lineCount; line++) {
        boundedErase += ERASE_LINE;

        if (line < lineCount - 1) {
          boundedErase += CURSOR_DOWN_ONE;
        }
      }

      return `${boundedErase}${ESC}${cursorUpCount}A${CURSOR_LEFT}`;
    },
  );

  return { output: optimizedOutput, optimizedSequenceCount };
}

/**
 * Ink clears dynamic output via ansi-escapes.eraseLines(), which emits a
 * clear-line + cursor-up pair for every previous line. That can make terminal
 * scrollback bounce during frequent streaming renders. Collapse the repeated
 * upward cursor movement while still clearing only the same old frame lines.
 *
 * 日本語
 * Ink は ansi-escapes.eraseLines() で動的な出力を消去する。これは前回の各行に対して
 * 「行消去＋カーソル上移動」の組を出力するため、頻繁なストリーミング描画中にターミナルの
 * スクロールバックが揺れることがある。消去するのは同じ古いフレームの行だけに保ちつつ、
 * 繰り返される上方向のカーソル移動をまとめる。
 */
export function optimizeMultilineEraseLines(output: string): string {
  return optimizeMultilineEraseLinesWithCount(output).output;
}

// 【補足】stdout.write を差し替えて最適化を有効にし、元に戻す関数を返す。
export function installTerminalRedrawOptimizer(
  stdout: NodeJS.WriteStream,
  // Injectable for tests; production callers omit it and it resolves to
  // process.env at call time.
  // テスト用に注入可能。本番の呼び出し元は省略し、呼び出し時点の process.env になる。
  env: NodeJS.ProcessEnv = process.env,
): () => void {
  // QWEN_CODE_LEGACY_ERASE_LINES:
  //   '1' — force-disable the optimizer (existing escape hatch)
  //   '0' — force-enable even on WSL, for terminals that handle ConPTY's
  //         batched cursor moves correctly (new in #7897)
  //   unset/anything else — use platform defaults below
  //
  // 日本語
  // QWEN_CODE_LEGACY_ERASE_LINES:
  //   '1' — 最適化を強制的に無効化する（従来からある退避手段）
  //   '0' — WSL でも強制的に有効化する。ConPTY のまとめたカーソル移動を正しく扱える
  //         ターミナル向け（#7897 で追加）
  //   未設定/その他 — 下のプラットフォーム既定に従う
  if (env['QWEN_CODE_LEGACY_ERASE_LINES'] === '1') {
    return () => {};
  }

  // During Ink's per-frame erase-and-redraw of streaming output, the optimizer
  // is the only path emitting cursor-down (CSI 1 B) and multi-count cursor-up
  // (CSI n A); Ink's native eraseLines() path uses neither. Ink's
  // cursor-positioning path still emits both sequence classes on cursor moves.
  // ConPTY's (Windows Console Pseudo Terminal) row tracking diverges on those,
  // so the erase lands on the wrong rows and streaming frames stack, causing
  // duplicate text. Skip the optimizer on WSL (ConPTY is the default pty there),
  // unless the user explicitly force-enables it. WT_SESSION is deliberately NOT
  // included: it is set on the Windows side and is not propagated into WSL
  // shells without WSLENV, so it can never be the variable that fires for #7634.
  //
  // 日本語
  // ストリーミング出力に対する Ink のフレームごとの消去・再描画の間、カーソル下移動（CSI 1 B）と
  // 複数行のカーソル上移動（CSI n A）を出すのはこの最適化だけで、Ink 本来の eraseLines() 経路は
  // どちらも使わない（なお Ink のカーソル位置決め経路は、カーソル移動時には依然として両方の種類を出す）。
  // ConPTY（Windows Console Pseudo Terminal）はそれらで行の追跡がずれるため、消去が誤った行に
  // 当たり、ストリーミングのフレームが積み重なって文字が重複する。そのため、ユーザーが明示的に
  // 強制有効化しない限り、WSL（ConPTY が既定の pty）では最適化をスキップする。WT_SESSION は
  // 意図的に判定に含めない。これは Windows 側で設定され、WSLENV が無ければ WSL のシェルには
  // 伝播しないので、#7634 で発火する変数にはなり得ないため。
  if (env['QWEN_CODE_LEGACY_ERASE_LINES'] !== '0' && isWsl(env)) {
    return () => {};
  }

  const originalWrite = stdout.write;

  // 【補足】文字列の書き込みは消去シーケンスを最適化してから渡し、統計を更新する。
  // Buffer/Uint8Array の書き込みは最適化せずそのまま渡す（統計のみ加算）。
  const optimizedWrite = function (
    this: NodeJS.WriteStream,
    chunk: unknown,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ) {
    const optimizedResult =
      typeof chunk === 'string'
        ? optimizeMultilineEraseLinesWithCount(chunk)
        : undefined;
    const optimizedChunk = optimizedResult?.output ?? chunk;

    if (
      typeof optimizedChunk === 'string' ||
      optimizedChunk instanceof Uint8Array ||
      Buffer.isBuffer(optimizedChunk)
    ) {
      terminalRedrawStats.stdoutWriteCount += 1;
      terminalRedrawStats.stdoutBytes += getChunkByteLength(
        optimizedChunk,
        encodingOrCallback,
      );

      if (typeof optimizedChunk === 'string') {
        terminalRedrawStats.clearTerminalCount += countOccurrences(
          optimizedChunk,
          ansiEscapes.clearTerminal,
        );
      }
    }

    if (optimizedResult) {
      terminalRedrawStats.eraseLinesOptimizedCount +=
        optimizedResult.optimizedSequenceCount;
    }

    return originalWrite.call(
      this,
      optimizedChunk as string | Uint8Array,
      encodingOrCallback as BufferEncoding,
      callback,
    );
  } as typeof stdout.write;

  stdout.write = optimizedWrite;

  // 【補足】アンインストーラ。自分のパッチが最上位のときだけ元に戻す。
  return () => {
    if (stdout.write === optimizedWrite) {
      stdout.write = originalWrite;
    }
  };
}
