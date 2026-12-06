/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { describe, expect, it } from 'vitest';
import stripAnsi from 'strip-ansi';
import { fallbackWrapAnsi, wrapAnsi } from './wrapAnsi.js';
import { stringWidth } from './stringWidth.js';

// 【補足】このファイルの役割: wrapAnsi.ts のテスト。wrapAnsi() は ANSI 装飾付きの文字列を指定の列数で折り返す関数で、
// 実行環境によってホスト側の実装・npm の wrap-ansi・ローカルの代替実装（fallbackWrapAnsi）のいずれかが使われる。
// ここでは主に fallbackWrapAnsi() について、装飾の引き継ぎ、折り返し位置の空白の扱い（trim）、
// 書記素クラスター（絵文字の結合など）・全角文字の扱い、巨大な 1 行入力での性能を検証する。
// 空白の扱いを誤ると、render-node-to-output.ts で付け直すスタイルやリンク（OSC 8）が 1 列ずれる（下の回帰テスト参照）。

// 【補足】/remote-control のバナーを模した 1 行。幅 87 だと URL の直前の空白で折り返される。
const SESSION_URL =
  'https://example.com/agents/session/qs_01kz87vg4wzd4878em4hhzm3x3';
const BANNER_LINE = `    Scan the QR or visit: ${SESSION_URL}`;

describe('wrapAnsi', () => {
  // 【補足】npm パッケージが関数として呼べない環境でも例外を出さず、ローカル実装で折り返せること。
  it('falls back to a local implementation when the npm package is not callable', () => {
    const options = { hard: true, trim: false } as const;

    expect(() => wrapAnsi('hello world', 5, options)).not.toThrow();
    // The resolved implementation may be the host's, npm wrap-ansi, or the
    // local fallback; they differ on where a lone break-point space lands, so
    // only assert that no visible character is lost.
    // 実際に選ばれるのはホストの実装、npm の wrap-ansi、またはローカルの代替実装。
    // 折り返し位置の単一の空白を置く場所が異なるため、見える文字が欠けないことだけを検証する。
    expect(wrapAnsi('hello world', 5, options).replace(/[\n ]/g, '')).toBe(
      'helloworld',
    );
    expect(fallbackWrapAnsi('hello world', 5, options)).toBe('hello\nworld');
  });

  // 【補足】折り返した次の行の先頭にも赤（ESC[31m）を付け直し、色が途切れないこと。
  it('preserves ansi styles across wrapped lines', () => {
    expect(
      fallbackWrapAnsi('\u001b[31mhello world\u001b[39m', 5, {
        hard: true,
        trim: false,
      }),
    ).toBe('\u001b[31mhello\n\u001b[31mworld\u001b[39m');
  });

  it('keeps the break-point space when trimming is disabled', () => {
    // Regression: swallowing this space made the wrapped text one character
    // shorter than the input, which shifted per-segment styles and OSC 8
    // hyperlinks one column on the continuation line — a soft-wrapped session
    // URL was rendered (and made clickable) as `ttps://…`.
    // この空白を落とすと折り返し後の文字列が元の入力より 1 文字短くなり、続きの行で区間ごとのスタイルと OSC 8 のリンクが 1 列ずれた。
    // 画面幅で折り返したセッション URL の表示とクリック範囲が「ttps://…」になった不具合の回帰テスト。
    const wrapped = fallbackWrapAnsi(BANNER_LINE, 87, {
      hard: true,
      trim: false,
    });

    expect(wrapped.split('\n')).toEqual([
      '    Scan the QR or visit: ',
      SESSION_URL,
    ]);
    expect(stripAnsi(wrapped).replace(/\n/g, '')).toBe(BANNER_LINE);
  });

  // 【補足】同じ入力で、ローカル実装の結果が実際に選ばれる wrapAnsi() の結果と一致すること。
  it('matches the npm implementation for a soft-wrapped inline link', () => {
    const options = { hard: true, trim: false } as const;

    expect(fallbackWrapAnsi(BANNER_LINE, 87, options)).toBe(
      wrapAnsi(BANNER_LINE, 87, options),
    );
  });

  // 【補足】trim: true なら従来どおり行頭・行末の空白を落とす（先頭のインデントも消え、1 行に収まる）。
  it('still drops the break-point space when trimming is enabled', () => {
    expect(
      fallbackWrapAnsi(BANNER_LINE, 87, { hard: true, trim: true }).split('\n'),
    ).toEqual([`Scan the QR or visit: ${SESSION_URL}`]);
  });

  // 【補足】trim: true でも空白だけの行は削除せず、空行として残す（行数が変わらない）。
  it('preserves whitespace-only lines when trimming is enabled', () => {
    expect(
      fallbackWrapAnsi('first\n   \nlast', 5, {
        hard: true,
        trim: true,
      }),
    ).toBe('first\n\nlast');
  });

  // 【補足】ペアになっていないサロゲート（\ud800、不正な UTF-16）の直後の ESC を巻き込んで、
  // 色指定を文字として扱ってしまわないこと。
  it('does not let a lone surrogate hide a following ANSI sequence', () => {
    const input = '\ud800\u001b[31mred\u001b[39m';
    const wrapped = fallbackWrapAnsi(input, 3, {
      hard: true,
      trim: false,
    });

    expect(wrapped).toBe(input);
  });

  // 【補足】家族の絵文字は複数のコードポイントをゼロ幅接合子（ZWJ）でつないだ 1 つの書記素クラスター。
  // 途中で折り返すと別々の絵文字に分解されて表示が崩れるので、まとめて次の行へ送る。
  it('does not split a grapheme cluster across wrapped lines', () => {
    const family = '👨‍👩‍👧‍👦';

    expect(
      fallbackWrapAnsi(`a${family}b`, 2, {
        hard: true,
        trim: false,
      }).split('\n'),
    ).toEqual(['a', family, 'b']);
  });

  it('wraps a giant single-line Unicode payload within the linear-path performance budget', () => {
    // Regression: resuming a session whose first user message is a ~400 KB
    // single-line JSON payload starved the event loop for minutes because
    // every output line re-measured the whole remaining string (O(n²)).
    // 最初のユーザーメッセージに約 400 KB の 1 行 JSON があるセッションを再開したときの回帰テスト。
    // 出力行ごとに残りの文字列全体を測り直す O(n²) の処理で、イベントループが数分間先に進まなくなっていた。
    const giant = JSON.stringify({
      codesec_review: 'x'.repeat(409_000),
      note: '日本語のテキストと家族の絵文字 👨‍👩‍👧‍👦 も含まれる',
    });
    const startedAt = Date.now();
    const wrapped = fallbackWrapAnsi(giant, 118, {
      hard: true,
      trim: false,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(stripAnsi(wrapped).replace(/\n/g, '')).toBe(giant);
    // The quadratic implementation took ~80s at this size; a generous bound
    // keeps the test stable on slow CI while still catching regressions.
    // 二乗時間の実装ではこのサイズで約 80 秒かかった。
    // 遅い CI でもテストが安定し、かつ不具合の再発を検出できるよう、制限時間には十分な余裕を持たせる。
    expect(elapsedMs).toBeLessThan(2_000);
    for (const line of wrapped.split('\n')) {
      expect(stringWidth(line)).toBeLessThanOrEqual(118);
    }
  });

  // 【補足】空白を含まない日本語の長文を強制折り返し（hard: true）しても、文字が欠けず各行が 10 列以内に収まること。
  it('does not drop wide characters when hard-wrapping CJK text without spaces', () => {
    const cjk = '日本語のテキストはとても長いですここで折り返しが発生します';
    const wrapped = fallbackWrapAnsi(cjk, 10, { hard: true, trim: false });

    expect(stripAnsi(wrapped).replace(/\n/g, '')).toBe(cjk);
    for (const line of wrapped.split('\n')) {
      expect(stringWidth(line)).toBeLessThanOrEqual(10);
    }
  });
});
