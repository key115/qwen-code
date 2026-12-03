import { describe, expect, it } from 'vitest';
import { hasAnsi, parseAnsi } from './ansi';

// 【補足】このファイルの役割: utils/ansi.ts（ANSI エスケープシーケンスの解析）の単体テスト。
// シェルコマンドの出力には `ESC[31m`（赤）のような端末向けの装飾コードが含まれる。
// parseAnsi() はそれを {text, color, bold, dim} の区間（segment）配列に変換し、
// Web Shell が HTML 上で色付き表示できるようにする。hasAnsi() は装飾コードの有無を判定する。
// 用語: SGR（Select Graphic Rendition）= `ESC[<数値;数値...>m` 形式の装飾指定。
//   0 = 全リセット、1 = 太字、2 = 薄字（dim）、22 = 太字/薄字の解除、30〜37/90〜97 = 文字色、39 = 文字色解除、
//   38;5;n = 256 色パレット指定、38;2;r;g;b = フルカラー（truecolor）指定、48 = 背景色、58 = 下線色。
// 38/48/58 の後ろの数値は「引数」であって SGR コードではない、という点が過去のバグの原因で、
// 多くのテストはその回帰防止になっている。

// 【補足】CSI（Control Sequence Introducer）= ESC 文字（0x1b）+ `[`。全シーケンスの先頭に付く。
const ESC = '\x1b[';

describe('parseAnsi', () => {
  it('applies basic and bright colors, bold and dim', () => {
    expect(parseAnsi(`${ESC}32mok`)).toEqual([
      { text: 'ok', color: '#48bb78', bold: false, dim: false },
    ]);
    expect(parseAnsi(`${ESC}1;91mhot`)).toEqual([
      { text: 'hot', color: '#feb2b2', bold: true, dim: false },
    ]);
    expect(parseAnsi(`${ESC}2mfaint`)).toEqual([
      { text: 'faint', color: undefined, bold: false, dim: true },
    ]);
  });

  it('resets state on 0, 22 and 39', () => {
    expect(parseAnsi(`${ESC}1;31ma${ESC}0mb`)).toEqual([
      { text: 'a', color: '#fc8181', bold: true, dim: false },
      { text: 'b', color: undefined, bold: false, dim: false },
    ]);
    expect(parseAnsi(`${ESC}1;2;31ma${ESC}22mb`)).toEqual([
      { text: 'a', color: '#fc8181', bold: true, dim: true },
      { text: 'b', color: '#fc8181', bold: false, dim: false },
    ]);
    expect(parseAnsi(`${ESC}31ma${ESC}39mb`)[1]!.color).toBeUndefined();
  });

  // The arguments of 38/48/58 are not SGR codes. Reading them as codes is what
  // made `38;5;2` set dim (from the color index) instead of a color.
  // （訳）38/48/58 の後ろに続く引数は SGR コードではない。これをコードとして読んでいたせいで、
  // `38;5;2` が色ではなく（色番号 2 を拾って）dim を設定してしまっていた。
  it('does not read 256-color arguments as SGR codes', () => {
    expect(parseAnsi(`${ESC}38;5;2mgreen`)).toEqual([
      { text: 'green', color: '#48bb78', bold: false, dim: false },
    ]);
    expect(parseAnsi(`${ESC}38;5;1mred`)[0]!.color).toBe('#fc8181');
    // Bright half of the standard range maps onto the 90-97 palette.
    // （訳）標準 16 色のうち後半（8〜15）は、明るい色 90〜97 と同じパレットに対応付ける。
    expect(parseAnsi(`${ESC}38;5;9mbright`)[0]!.color).toBe('#feb2b2');
    // 6x6x6 cube: 208 -> (5, 2, 0) -> #ff8700.
    // （訳）16〜231 は 6x6x6 の色立方体。208 は (r,g,b) = (5,2,0) に分解され #ff8700 になる。
    expect(parseAnsi(`${ESC}38;5;208morange`)[0]!.color).toBe('#ff8700');
    // Cube corners.
    // （訳）色立方体の両端（黒と白）。
    expect(parseAnsi(`${ESC}38;5;16ma`)[0]!.color).toBe('#000000');
    expect(parseAnsi(`${ESC}38;5;231ma`)[0]!.color).toBe('#ffffff');
    // Grayscale ramp: 232 -> 8, 255 -> 238.
    // （訳）232〜255 はグレースケール。232 は明度 8、255 は明度 238 に対応する。
    expect(parseAnsi(`${ESC}38;5;232ma`)[0]!.color).toBe('#080808');
    expect(parseAnsi(`${ESC}38;5;255ma`)[0]!.color).toBe('#eeeeee');
  });

  it('does not let truecolor channels reset the style', () => {
    expect(parseAnsi(`${ESC}38;2;255;0;0mred`)).toEqual([
      { text: 'red', color: '#ff0000', bold: false, dim: false },
    ]);
    // A zero channel used to hit the `code === 0` reset, clearing the bold
    // that was already set; two more channels are 128 and 255, neither of
    // which is an SGR code at all.
    // （訳）以前は値 0 のチャンネルが `code === 0`（全リセット）の分岐に当たり、既に設定済みの
    // 太字を消していた。残り 2 つのチャンネル 128 と 255 は、そもそもどちらも SGR コードではない。
    expect(parseAnsi(`${ESC}1m${ESC}38;2;0;128;255mblue`)).toEqual([
      { text: 'blue', color: '#0080ff', bold: true, dim: false },
    ]);
  });

  it('keeps background and underline color out of the code stream', () => {
    // 48;5;22 used to feed `22` to the reset-intensity branch, so setting a
    // background silently un-bolded the text.
    // （訳）以前は 48;5;22 の `22` が「太字/薄字の解除」分岐に渡され、背景色を設定しただけで
    // 黙って太字が解除されていた。
    // 【補足】背景色は現在の実装では表示に使わないため color は undefined のまま。
    expect(parseAnsi(`${ESC}1m${ESC}48;5;22mtext`)).toEqual([
      { text: 'text', color: undefined, bold: true, dim: false },
    ]);
    // Foreground survives a background change on the same sequence, and the
    // trailing 1 is still read as bold once the 48 arguments are consumed.
    // （訳）同じシーケンス内で背景色を変えても文字色は残り、48 の引数（2;0;0;0）を読み終えた後の
    // 末尾の 1 は引き続き太字として解釈される。
    expect(parseAnsi(`${ESC}31;48;2;0;0;0;1mtext`)).toEqual([
      { text: 'text', color: '#fc8181', bold: true, dim: false },
    ]);
    // Asserting the whole segment, not just `bold`: dropping 58 from the trio
    // leaks its `2` argument into the dim branch, which a bold-only assertion
    // cannot see.
    // （訳）bold だけでなく区間全体を比較する: 引数を持つ 3 種（38/48/58）から 58 を外すと、
    // その引数の `2` が dim の分岐に漏れるが、bold だけの検証ではそれを検出できない。
    expect(parseAnsi(`${ESC}1m${ESC}58;5;2mtext`)).toEqual([
      { text: 'text', color: undefined, bold: true, dim: false },
    ]);
  });

  it('drops malformed extended-color sequences without corrupting state', () => {
    // Out-of-range index and truncated argument lists yield no color rather
    // than a bogus one, and never fall through to the plain-code branches.
    // `38;2;999;0;0` is the truecolor equivalent: a channel outside 0–255.
    //
    // 日本語
    // 範囲外の色番号や途中で切れた引数列は、でたらめな色ではなく「色なし」になり、
    // 通常コードの分岐へ流れ込むこともない。`38;2;999;0;0` はそのフルカラー版で、
    // チャンネル値が 0〜255 の範囲外になっている。
    for (const seq of [
      '38;5;300',
      '38;5',
      '38;2;1;2',
      '38;7;1',
      '38',
      '38;2;999;0;0',
    ]) {
      expect(parseAnsi(`${ESC}1m${ESC}${seq}mtext`)).toEqual([
        { text: 'text', color: undefined, bold: true, dim: false },
      ]);
    }
  });

  it('leaves an already-set color alone when the sequence is malformed', () => {
    // An unreadable sequence is ignored, not treated as a reset: the red from
    // code 31 has to survive it.
    // （訳）読めないシーケンスは無視するだけでリセット扱いはしない。コード 31 で付けた赤は残らなければならない。
    for (const seq of [
      '38;5;300',
      '38;5',
      '38;2;1;2',
      '38;7;1',
      '38',
      '38;2;999;0;0',
    ]) {
      expect(parseAnsi(`${ESC}31m${ESC}${seq}mtext`)).toEqual([
        { text: 'text', color: '#fc8181', bold: false, dim: false },
      ]);
    }
    // A well-formed sequence still replaces it.
    // （訳）正しい形式のシーケンスなら、従来どおり色を上書きする。
    expect(parseAnsi(`${ESC}31m${ESC}38;5;21mtext`)[0]!.color).toBe('#0000ff');
  });

  it('splits text around sequences and keeps the trailing run', () => {
    expect(parseAnsi(`plain${ESC}1mbold${ESC}0mtail`)).toEqual([
      { text: 'plain', color: undefined, bold: false, dim: false },
      { text: 'bold', color: undefined, bold: true, dim: false },
      { text: 'tail', color: undefined, bold: false, dim: false },
    ]);
    expect(parseAnsi('no escapes')).toEqual([
      { text: 'no escapes', color: undefined, bold: false, dim: false },
    ]);
    // `ESC[m` is shorthand for `ESC[0m`.
    // （訳）`ESC[m`（数値なし）は `ESC[0m`（全リセット）の省略形。
    expect(parseAnsi(`${ESC}1ma${ESC}mb`)[1]!.bold).toBe(false);
  });
});

describe('hasAnsi', () => {
  it('detects a CSI introducer', () => {
    expect(hasAnsi(`${ESC}0mx`)).toBe(true);
    expect(hasAnsi('plain text')).toBe(false);
  });
});
