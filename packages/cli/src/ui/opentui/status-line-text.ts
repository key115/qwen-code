/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザー定義のステータスライン（外部コマンドの出力など、ANSI エスケープ
// シーケンスを含み得る文字列）を、OpenTUI の StyledText（色・太字などの属性付きテキスト片の列）に変換する。
// 安全のため、色や装飾（SGR）と OSC 8 ハイパーリンク以外のエスケープシーケンス（カーソル移動・画面消去など）は
// すべて除去し、ステータス出力がレンダラーの描画を壊せないようにしている。
// 主な呼び出し元: opentui-footer.tsx（フッターのステータスライン描画で statusLineStyledText を使う）。
import ansiRegex from 'ansi-regex';
import { styledCharsFromTokens, tokenize } from '@alcalzone/ansi-tokenize';
import {
  RGBA,
  StyledText,
  TextAttributes,
  type TextChunk,
} from '@opentui/core';

// 【補足】SGR（Select Graphic Rendition、`ESC[...m`）の数値パラメータ → OpenTUI のテキスト属性ビットの対応表。
// 例: `ESC[1m` は太字（BOLD）。Record<number, number> は Java の Map<Integer, Integer> 相当のオブジェクト型。
const attributes: Record<number, number> = {
  1: TextAttributes.BOLD,
  2: TextAttributes.DIM,
  3: TextAttributes.ITALIC,
  4: TextAttributes.UNDERLINE,
  5: TextAttributes.BLINK,
  7: TextAttributes.INVERSE,
  8: TextAttributes.HIDDEN,
  9: TextAttributes.STRIKETHROUGH,
};

// 【補足】引数 value はステータス文字列、第 2 引数は分割代入（destructuring）で受け取る既定の
// 前景色（color）と淡色表示フラグ（dim）。処理手順:
//   1. 8bit の C1 制御文字（\u009b=CSI, \u009d=OSC）を 7bit 形式（ESC[ / ESC]）に正規化する
//   2. ANSI シーケンスのうち SGR（`ESC[...m`）と OSC 8 リンク以外を空文字に置換して除去する
//      （SGR のコロン区切り `38:2::r:g:b` もセミコロン区切りに揃える）
//   3. ansi-tokenize で 1 文字ずつのスタイル情報に分解し、同じスタイルが続く文字を 1 チャンクにまとめる
//   4. 各チャンクについて SGR コードを解釈し、属性・前景色・背景色・リンクを設定する
export function statusLineStyledText(
  value: string,
  { color, dim }: { color?: string; dim: boolean },
): StyledText {
  // Status output may style text but cannot move the renderer's cursor.
  // ステータス出力はテキストに装飾を付けてよいが、レンダラーのカーソルを動かしてはならない。
  const safe = value
    .replaceAll('\u009b', '\x1b[')
    .replaceAll('\u009d', '\x1b]')
    .replace(ansiRegex(), (code) => {
      // 【補足】SGR（`ESC[...m`）だけは残す。下の eslint-disable の理由: SGR はエスケープシーケンスなので
      // 制御文字を含む正規表現が必要。
      // eslint-disable-next-line no-control-regex -- SGR is an escape sequence.
      if (/^\x1b\[[\d;:]*m$/.test(code)) {
        return code.replace(/([34]8):2:(?:0)?:/g, '$1;2;').replaceAll(':', ';');
      }
      return code.startsWith('\x1b]8;') ? code : '';
    });
  const chunks: TextChunk[] = [];
  let previousStyle = '';
  for (const char of styledCharsFromTokens(tokenize(safe))) {
    // 【補足】適用中のスタイルコードを連結した文字列を「スタイルのキー」として使い、
    // 直前の文字と同じなら新しいチャンクを作らず text に追記する（チャンク数を減らすため）。
    const style = char.styles.map((code) => code.code).join('');
    const previous = chunks.at(-1);
    if (previous && style === previousStyle) {
      previous.text += char.value;
      continue;
    }
    previousStyle = style;
    const chunk: TextChunk = {
      __isChunk: true,
      text: char.value,
      fg: color ? RGBA.fromHex(color) : undefined,
      attributes: dim ? TextAttributes.DIM : TextAttributes.NONE,
    };
    for (const { code } of char.styles) {
      // 【補足】OSC 8 ハイパーリンク（`ESC]8;params;URL` + 終端 BEL / ESC\ / ST）なら URL をリンクとして付ける。
      // 下の eslint-disable の理由（英語）: OSC8 は ESC/BEL/ST を区切り文字として使うため制御文字を含む正規表現が必要。
      // eslint-disable-next-line no-control-regex -- OSC8 uses ESC/BEL/ST delimiters.
      const link = /^\x1b\]8;[^;]*;(.*?)(?:\x07|\x1b\\|\u009c)$/.exec(code);
      if (link) {
        if (link[1]) chunk.link = { url: link[1] };
        continue;
      }
      // 【補足】SGR `ESC[38;2;255;0;0m` → 先頭 2 文字と末尾 'm' を除き ';' で分割 → [38, 2, 255, 0, 0]。
      // 38/48 は拡張前景色/背景色（5=256 色パレット番号、2=RGB 直接指定）、
      // 30-37/90-97 は標準/高輝度の前景色、40-47/100-107 は標準/高輝度の背景色。
      // `chunk.attributes!` の `!` は非 null アサーション（TypeScript に「undefined ではない」と伝える）。
      const parts = code.slice(2, -1).split(';').map(Number);
      const n = parts[0];
      if (attributes[n]) chunk.attributes! |= attributes[n];
      else if (n === 38 || n === 48) {
        if (
          parts[1] === 5 &&
          (!Number.isInteger(parts[2]) || parts[2] < 0 || parts[2] > 255)
        ) {
          continue;
        }
        const color =
          parts[1] === 5
            ? RGBA.fromIndex(parts[2])
            : parts[1] === 2
              ? RGBA.fromInts(parts[2], parts[3], parts[4])
              : undefined;
        if (color) chunk[n === 38 ? 'fg' : 'bg'] = color;
      } else if ((n >= 30 && n <= 37) || (n >= 90 && n <= 97)) {
        chunk.fg = RGBA.fromIndex(n < 90 ? n - 30 : n - 90 + 8);
      } else if ((n >= 40 && n <= 47) || (n >= 100 && n <= 107)) {
        chunk.bg = RGBA.fromIndex(n < 100 ? n - 40 : n - 100 + 8);
      }
    }
    chunks.push(chunk);
  }
  return new StyledText(chunks);
}
