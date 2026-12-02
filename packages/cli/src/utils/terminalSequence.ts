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

// 【補足】このファイルの役割: ユーザー定義のフック（hooks）が出力を要求した端末エスケープシーケンス
// （terminalSequence）を、安全なものだけに限定して端末へ書き出す。
// フックは外部スクリプトなので、任意のエスケープシーケンス（画面書き換え・クリップボード操作など）を
// そのまま流すと端末を悪用される恐れがある。そのため許可リスト方式で厳密に検証する（セキュリティ対策）。
// 主な呼び出し元: packages/cli/src/ui/hooks/useTerminalNotification.ts の writeTerminalSequence()。
// 用語: OSC（Operating System Command）= `ESC ]` で始まる端末制御シーケンス、BEL = ベル文字（\x07）、
// ST（String Terminator）= `ESC \`。
import { BEL, wrapForMultiplexer } from './osc.js';

const ESC = '\x1b';
const ST_CHAR = '\\';

/** OSC codes that hooks are allowed to emit. （フックから出力できる OSC コード。） */
// 【補足】0/1/2 はウィンドウ・アイコンのタイトル設定、9 は iTerm2 等の通知、99 は kitty の通知、
// 777 は rxvt 系（urxvt 等）の通知に使われる OSC コード【推測】。いずれも通知・タイトル用途に限られる。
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
// 【補足】入力を先頭から走査する簡易な字句解析。トップレベルで許されるのは「単独 BEL」と「OSC シーケンス」だけで、
// 通常の文字を含め、それ以外が 1 文字でもあれば全体を null（拒否）にする。空入力も null。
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

// 【補足】start 位置から 1 つの OSC シーケンスを読み、成功すれば {raw: シーケンス全体, end: 次の読み取り位置} を返す。
// 手順: 1) 数値コードを読む → 2) 許可リストにあるか確認 → 3) ';' を確認 → 4) BEL か ST まで読み進める。
// ペイロード中に ST 以外の ESC があれば、別のシーケンスを紛れ込ませる試みとみなして拒否する。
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
      // 終端文字 BEL の場合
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
      // 終端文字 ST（ESC \）の場合
      return {
        raw: input.slice(start, position + 2),
        end: position + 2,
      };
    }

    // Nested ESC that isn't ST is invalid (except within payload of allowed sequences)
    //
    // 日本語
    // ST 以外の入れ子の ESC は不正。許可済みシーケンスのペイロード内は例外。
    // 【注意: 実装との差異】英語コメントの「許可済みシーケンスのペイロード内は例外」は実装と合わない。
    // このループ自体が許可済みシーケンスのペイロードの走査であり、ST 以外の ESC は例外なく拒否（null）している。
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
// 【補足】writeRaw は端末へ加工せずに書き込む関数（呼び出し元から注入される）。
// wrapForMultiplexer() は tmux/screen 内で実行されている場合に、OSC を外側の端末まで届けるための
// パススルー形式（DCS で包む）に変換する（実装は core 側、packages/cli/src/utils/osc.ts から再エクスポート）。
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
