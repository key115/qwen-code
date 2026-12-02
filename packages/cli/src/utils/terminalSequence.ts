/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Validates and emits hook-provided terminal escape sequences.
 *
 * Only an allowlisted subset of OSC codes and bare BEL are accepted.
 * Invalid input is rejected entirely — no partial stripping — to
 * prevent transforming a malicious sequence into a different valid one.
 *
 * 日本語
 * フックから受け取った端末のエスケープシーケンスを検証し、出力する。
 * 許可リストにある一部の OSC コードと単独の BEL だけを受け付ける。
 * 不正な入力から一部だけを取り除いて別の有効なシーケンスに変えてしまわないよう、
 * 入力全体を拒否する。
 */

import { BEL, wrapForMultiplexer } from './osc.js';

const ESC = '\x1b';
const ST_CHAR = '\\';

/** OSC codes that hooks are allowed to emit. （フックから出力できる OSC コード。） */
const ALLOWED_OSC_CODES = new Set([0, 1, 2, 9, 99, 777]);

/**
 * Parse a `terminalSequence` string into individual validated tokens.
 *
 * Returns the array of raw sequence strings when the entire input is
 * valid, or `null` when any part is invalid.
 *
 * 日本語
 * `terminalSequence` 文字列を解析し、検証済みのトークンに分ける。
 * 入力全体が有効なら生のシーケンス文字列の配列を返す。
 * 一部でも不正なら `null` を返す。
 */
export function parseAllowedTerminalSequences(input: string): string[] | null {
  if (!input) return null;

  const tokens: string[] = [];
  let position = 0;

  while (position < input.length) {
    if (input[position] === '\x07') {
      // Bare BEL
      //
      // 日本語
      // 単独の BEL
      tokens.push('\x07');
      position++;
      continue;
    }

    if (
      input[position] === ESC &&
      position + 1 < input.length &&
      input[position + 1] === ']'
    ) {
      // OSC sequence: ESC ] <code> ; <payload> <terminator>
      //
      // 日本語
      // OSC シーケンス（ESC ] <code> ; <payload> <terminator>）
      const oscResult = parseOscSequence(input, position);
      if (!oscResult) return null;
      tokens.push(oscResult.raw);
      position = oscResult.end;
      continue;
    }

    // Any other byte at the top level is invalid
    //
    // 日本語
    // 最上位にあるほかのバイトは不正。
    return null;
  }

  return tokens.length > 0 ? tokens : null;
}

interface OscParseResult {
  raw: string;
  end: number;
}

function parseOscSequence(input: string, start: number): OscParseResult | null {
  // start points at ESC, start+1 is ']'
  //
  // 日本語
  // start は ESC を指し、start+1 は ']'。
  let position = start + 2;

  // Read the numeric OSC code
  //
  // 日本語
  // 数値の OSC コードを読み取る。
  let codeStr = '';
  while (
    position < input.length &&
    input[position] >= '0' &&
    input[position] <= '9'
  ) {
    codeStr += input[position];
    position++;
  }

  if (codeStr.length === 0) return null;

  const oscCode = Number(codeStr);
  if (!ALLOWED_OSC_CODES.has(oscCode)) return null;

  // After the code, require ';' before the payload.
  //
  // 日本語
  // コードとペイロードの間に ';' が必要。
  if (position >= input.length || input[position] !== ';') return null;

  // Read until terminator: BEL or ST (ESC \)
  // The ';' after code is part of payload
  //
  // 日本語
  // 終端文字の BEL または ST（ESC \）まで読み取る。
  // コードの後の ';' はペイロードに含まれる。
  while (position < input.length) {
    const char = input[position];

    if (char === '\x07') {
      // BEL terminator
      //
      // 日本語
      // 終端文字 BEL
      return {
        raw: input.slice(start, position + 1),
        end: position + 1,
      };
    }

    if (
      char === ESC &&
      position + 1 < input.length &&
      input[position + 1] === ST_CHAR
    ) {
      // ST terminator (ESC \)
      //
      // 日本語
      // 終端文字 ST（ESC \）
      return {
        raw: input.slice(start, position + 2),
        end: position + 2,
      };
    }

    // Nested ESC that isn't ST is invalid (except within payload of allowed sequences)
    //
    // 日本語
    // ST 以外の入れ子の ESC は不正。許可済みシーケンスのペイロード内は例外。
    if (
      char === ESC &&
      (position + 1 >= input.length || input[position + 1] !== ST_CHAR)
    ) {
      return null;
    }

    position++;
  }

  // Unterminated — no terminator found
  //
  // 日本語
  // 終端文字が見つからず、シーケンスが閉じていない。
  return null;
}

/**
 * Validate and emit a `terminalSequence` string through a raw writer.
 *
 * BEL is written raw (so tmux bell-action works).
 * OSC sequences are wrapped for tmux/screen passthrough.
 *
 *
 * 日本語
 * `terminalSequence` 文字列を検証し、加工しない書き込み処理を通して出力する。
 * BEL はそのまま書き込み、tmux の bell-action が働くようにする。
 * OSC シーケンスは tmux と screen のパススルー用に包む。
 * @returns `true` when the sequence was emitted, `false` when rejected.
 *
 * 出力した場合は `true`、拒否した場合は `false`。
 */
export function emitTerminalSequence(
  sequence: string,
  writeRaw: (data: string) => void,
): boolean {
  const tokens = parseAllowedTerminalSequences(sequence);
  if (!tokens) return false;

  for (const token of tokens) {
    if (token === '\x07') {
      writeRaw(BEL);
    } else {
      writeRaw(wrapForMultiplexer(token));
    }
  }

  return true;
}
