/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the OpenTUI screen-reader policy reproduces the original ink
 * behavior flag by flag: plain text, no virtual viewport, no mouse,
 * append-only output, and no redraw/sync wrappers.
 *
 * 日本語
 * OpenTUI 版のスクリーンリーダー方針が、元の Ink 版の振る舞いをフラグ単位で再現していることを検証する:
 * プレーンテキスト、仮想ビューポート（VP）なし、マウスなし、追記のみ（append-only）の出力、
 * 再描画最適化や同期出力（synchronized output）のラッパーなし。
 *
 * 【補足】このファイルの役割: ./a11y-screen-reader.ts の単体テスト。スクリーンリーダー（SR）は
 * 端末に「追記された文字」を順に読み上げるため、画面全体を描き直す通常の TUI 描画だと
 * 同じ内容を何度も読み上げたり、読み上げが乱れたりする。そこで SR モードでは
 * 代替画面（alternate screen）を使わず、確定した出力は 1 回だけ書き、変化する部分（スピナー等）
 * だけを消して書き直す ScreenReaderOutputWriter を使う。
 * テスト対象: 方針の解決（resolveScreenReaderPolicy）、レンダラー設定への反映、
 * 行消去シーケンス生成（eraseLines）、表示幅での強制折り返し（hardWrap）、出力ライター、
 * そして端末を操作し得る制御文字（C0/C1）を外部入力から除去するセキュリティ境界。
 */

import { describe, it, expect } from 'vitest';
import {
  applyScreenReaderPolicy,
  eraseLines,
  hardWrap,
  isScreenReaderEnabled,
  resolveScreenReaderPolicy,
  screenReaderRendererOptions,
  ScreenReaderOutputWriter,
} from './a11y-screen-reader.js';

// 【補足】SR 設定が未指定なら無効（false）になることを検証（設定解決の既定値と一致させる）。
describe('isScreenReaderEnabled', () => {
  it('defaults to false when unset (config resolution parity)', () => {
    expect(isScreenReaderEnabled(undefined)).toBe(false);
    expect(isScreenReaderEnabled(false)).toBe(false);
    expect(isScreenReaderEnabled(true)).toBe(true);
  });
});

// 【補足】SR の有無・TTY かどうか・useTerminalBuffer・CI 環境変数から、各描画機能の
// オン/オフ（方針 policy）を決める処理を検証する。
describe('resolveScreenReaderPolicy', () => {
  it('enables plain text + append-only and disables mouse/VP/sync in SR mode', () => {
    const policy = resolveScreenReaderPolicy({
      screenReader: true,
      useTerminalBuffer: true,
      isTTY: true,
      env: {},
    });
    expect(policy).toEqual({
      enabled: true,
      plainText: true,
      appendOnly: true,
      virtualViewport: false,
      mouse: false,
      synchronizedOutput: false,
      redrawOptimizer: false,
    });
  });

  it('keeps the normal interactive mode when SR is off', () => {
    const policy = resolveScreenReaderPolicy({
      screenReader: false,
      useTerminalBuffer: true,
      isTTY: true,
      env: {},
    });
    expect(policy).toEqual({
      enabled: false,
      plainText: false,
      appendOnly: false,
      virtualViewport: true,
      mouse: true,
      synchronizedOutput: true,
      redrawOptimizer: true,
    });
  });

  // 【補足】標準出力が TTY（端末）でない場合（パイプやリダイレクト）は、SR がオフでも
  // 仮想ビューポート・同期出力・再描画最適化を無効にすることを検証。
  it('disables VP on non-TTY stdout even with SR off', () => {
    const policy = resolveScreenReaderPolicy({
      screenReader: undefined,
      isTTY: false,
      env: {},
    });
    expect(policy.virtualViewport).toBe(false);
    expect(policy.synchronizedOutput).toBe(false);
    expect(policy.redrawOptimizer).toBe(false);
    expect(policy.mouse).toBe(true);
  });

  it('honors useTerminalBuffer=false like the ink setting', () => {
    const policy = resolveScreenReaderPolicy({
      screenReader: false,
      useTerminalBuffer: false,
      isTTY: true,
      env: {},
    });
    expect(policy.virtualViewport).toBe(false);
  });

  // 【補足】CI 環境（CI=true）は対話端末でないとみなし、VP を無効にすることを検証。
  it('treats CI environments as non-interactive (isInteractiveTerminal parity)', () => {
    const policy = resolveScreenReaderPolicy({
      screenReader: false,
      useTerminalBuffer: true,
      isTTY: true,
      env: { CI: 'true' },
    });
    expect(policy.virtualViewport).toBe(false);
  });
});

// 【補足】方針から OpenTUI レンダラーの起動オプションを作る。SR ではメイン画面のまま
// （端末のスクロールバックに出力を残す）でマウスを使わない。
describe('screenReaderRendererOptions', () => {
  it('keeps the main screen and disables mouse in SR mode', () => {
    const policy = resolveScreenReaderPolicy({
      screenReader: true,
      isTTY: true,
      env: {},
    });
    expect(screenReaderRendererOptions(policy)).toEqual({
      useMouse: false,
      screenMode: 'main-screen',
    });
  });

  it('preserves the opentui alternate-screen default otherwise', () => {
    const policy = resolveScreenReaderPolicy({
      screenReader: false,
      isTTY: true,
      env: {},
    });
    expect(screenReaderRendererOptions(policy)).toEqual({
      useMouse: true,
      screenMode: 'alternate-screen',
    });
  });
});

// 【補足】実行中のレンダラーのマウス設定を、方針の変更に合わせて切り替えられることを検証。
describe('applyScreenReaderPolicy', () => {
  it('toggles the renderer mouse switch live', () => {
    const renderer = { useMouse: true };
    applyScreenReaderPolicy(
      renderer,
      resolveScreenReaderPolicy({ screenReader: true, isTTY: true, env: {} }),
    );
    expect(renderer.useMouse).toBe(false);
    applyScreenReaderPolicy(
      renderer,
      resolveScreenReaderPolicy({ screenReader: false, isTTY: true, env: {} }),
    );
    expect(renderer.useMouse).toBe(true);
  });
});

// 【補足】eraseLines(n): 動的ブロックを消すための制御シーケンスを生成する。
// \x1b[2K = 行全体を消去、\x1b[1A = カーソルを 1 行上へ、\x1b[G = カーソルを行頭へ。
describe('eraseLines', () => {
  it('emits nothing for zero lines', () => {
    expect(eraseLines(0)).toBe('');
    expect(eraseLines(-3)).toBe('');
  });

  it('erases line by line walking up and resets the cursor column (ink eraseLines parity)', () => {
    expect(eraseLines(1)).toBe('\x1b[2K\x1b[G');
    expect(eraseLines(3)).toBe('\x1b[2K\x1b[1A\x1b[2K\x1b[1A\x1b[2K\x1b[G');
  });
});

// 【補足】hardWrap: 指定の表示幅で強制的に改行を入れる（端末の自動折り返しに任せず、
// 何行書いたかを正確に把握して後で消せるようにするため【推測】）。
describe('hardWrap', () => {
  it('splits long lines at the width boundary', () => {
    expect(hardWrap('abcdef', 2)).toBe('ab\ncd\nef');
    expect(hardWrap('abcde', 2)).toBe('ab\ncd\ne');
  });

  it('keeps short lines and handles multi-line input', () => {
    expect(hardWrap('ab\ncdef', 2)).toBe('ab\ncd\nef');
  });

  it('disables wrapping for non-positive widths', () => {
    expect(hardWrap('abcdef', 0)).toBe('abcdef');
  });

  it('measures display columns, not UTF-16 units (CJK glyphs are 2 columns)', () => {
    // wrapAnsi(..., { hard: true }) parity: 3 CJK glyphs are 6 columns wide,
    // so width 4 wraps after the second glyph — a UTF-16 counter would not
    // wrap at all (3 code units).
    // 日本語
    // wrapAnsi(..., { hard: true }) と同じ結果にする: CJK 3 文字は 6 桁幅なので、幅 4 では
    // 2 文字目の後で折り返す。UTF-16 の単位数で数えると（3 単位なので）全く折り返さなくなってしまう。
    expect(hardWrap('你好吗', 4)).toBe('你好\n吗');
  });

  it('keeps a glyph wider than the width on its own line', () => {
    // wrap-ansi's exact output for a 2-column glyph at width 1 keeps a
    // leading empty line — byte parity with ink's screen-reader path.
    // 日本語
    // 幅 1 で 2 桁幅の文字を折り返すと、wrap-ansi は先頭に空行を 1 行残す。
    // Ink の SR 経路とバイト単位で一致させるため、その出力をそのまま再現する。
    expect(hardWrap('你好', 1)).toBe('\n你\n好');
  });

  it('wraps at word boundaries like ink (R2-41)', () => {
    expect(hardWrap('aa bb cc dd', 5)).toBe('aa bb\n cc \ndd');
  });
});

// 【補足】ScreenReaderOutputWriter: 確定出力（static）は 1 回だけ追記し、
// 変化する出力（dynamic）は前回分を消してから書き直す。Ink の追記型出力と同じ振る舞いを検証する。
describe('ScreenReaderOutputWriter (ink append-only parity)', () => {
  it('writes static content exactly once with a trailing newline', () => {
    const writes: string[] = [];
    const writer = new ScreenReaderOutputWriter((chunk) => writes.push(chunk));
    writer.appendStatic('User: hello');
    writer.appendStatic('Model: hi');
    expect(writes).toEqual(['User: hello\n', 'Model: hi\n']);
  });

  it('does not rewrite an unchanged dynamic block', () => {
    const writes: string[] = [];
    const writer = new ScreenReaderOutputWriter((chunk) => writes.push(chunk));
    writer.updateDynamic('streaming…');
    writer.updateDynamic('streaming…');
    expect(writes).toEqual(['streaming…']);
  });

  it('erases the previous dynamic block before writing a new one', () => {
    const writes: string[] = [];
    const writer = new ScreenReaderOutputWriter((chunk) => writes.push(chunk));
    writer.updateDynamic('a\nb');
    writer.updateDynamic('c');
    expect(writes).toEqual(['a\nb', '\x1b[2K\x1b[1A\x1b[2K\x1b[Gc']);
  });

  it('erases the pending dynamic block when appending static output', () => {
    const writes: string[] = [];
    const writer = new ScreenReaderOutputWriter((chunk) => writes.push(chunk));
    writer.updateDynamic('spinner');
    writer.appendStatic('User: next');
    // The static append resets the height: the next dynamic write has no erase.
    // 日本語: static の追記で高さがリセットされるので、次の dynamic 書き込みでは消去しない。
    writer.updateDynamic('busy');
    expect(writes).toEqual([
      'spinner',
      '\x1b[2K\x1b[G',
      'User: next\n',
      'busy',
    ]);
  });

  it('ignores empty static appends (ink hasStaticOutput guard)', () => {
    const writes: string[] = [];
    const writer = new ScreenReaderOutputWriter((chunk) => writes.push(chunk));
    writer.updateDynamic('spinner');
    writer.appendStatic('');
    expect(writes).toEqual(['spinner']);
  });

  it('hard-wraps dynamic output at the writer column width', () => {
    const writes: string[] = [];
    const writer = new ScreenReaderOutputWriter(
      (chunk) => writes.push(chunk),
      () => 4,
    );
    writer.updateDynamic('abcdefgh');
    expect(writes).toEqual(['abcd\nefgh']);
  });

  it('clearDynamic erases the last block and resets state', () => {
    const writes: string[] = [];
    const writer = new ScreenReaderOutputWriter((chunk) => writes.push(chunk));
    writer.updateDynamic('x\ny');
    writer.clearDynamic();
    writer.updateDynamic('z');
    expect(writes).toEqual(['x\ny', '\x1b[2K\x1b[1A\x1b[2K\x1b[G', 'z']);
  });

  // 【補足】モデルやツールの出力に含まれる ANSI シーケンスや制御バイトを除去することを検証（セキュリティ）。
  it('strips ANSI and bare control bytes from written content', () => {
    const writes: string[] = [];
    const writer = new ScreenReaderOutputWriter((chunk) => writes.push(chunk));
    // A model/tool result smuggling an OSC 52 clipboard write must reach
    // the terminal as plain text only.
    // 日本語
    // モデルやツールの結果に紛れ込ませた OSC 52（クリップボード書き込み）は、
    // プレーンテキストとしてのみ端末に届かなければならない。
    writer.appendStatic('\x1b]52;c;AAAA\x07copied\x1b[31mred\x1b[0m\x07bell');
    expect(writes).toEqual(['copiedredbell\n']);
  });

  // 【補足】改行は残す（ライターが自分で付ける分とは別）が、NUL・垂直タブ・DEL など他の C0 制御文字は落とすことを検証。
  it('keeps newlines (the writer appends its own) while dropping other C0 controls', () => {
    const writes: string[] = [];
    const writer = new ScreenReaderOutputWriter((chunk) => writes.push(chunk));
    writer.updateDynamic('a\x00b\x0bc\x7fd\ne');
    expect(writes).toEqual(['abcd\ne']);
  });

  it('hard-wraps static output at the writer column width', () => {
    const writes: string[] = [];
    const writer = new ScreenReaderOutputWriter(
      (chunk) => writes.push(chunk),
      () => 4,
    );
    writer.appendStatic('abcdefgh');
    expect(writes).toEqual(['abcd\nefgh\n']);
  });

  it('keeps TAB word separation in tool/model output (R3-6)', () => {
    const writes: string[] = [];
    const writer = new ScreenReaderOutputWriter((chunk) => writes.push(chunk));
    writer.appendStatic('NAME\tSIZE\nfoo\t10');
    // Both lanes hard-wrap via wrap-ansi (ink wraps its whole screen-reader
    // output), which expands tabs to the next tab stop. Word separation is
    // the point: deleting TAB outright fuses adjacent tokens.
    // 日本語
    // static も dynamic も wrap-ansi で強制折り返しされ（Ink は SR 出力全体を折り返す）、その際 TAB は
    // 次のタブ位置まで空白に展開される。肝心なのは単語の区切りを保つこと: TAB を単純に削除すると
    // 隣り合うトークンがくっついてしまう。
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatch(/^NAME {2,}SIZE\nfoo {2,}10\n$/);
    const dynamicWrites: string[] = [];
    const dynamicWriter = new ScreenReaderOutputWriter((chunk) =>
      dynamicWrites.push(chunk),
    );
    dynamicWriter.updateDynamic('a\tb');
    expect(dynamicWrites[0]).toMatch(/^a {2,}b$/);
  });
});

// 【補足】C1 制御文字（U+0080〜U+009F）は 1 文字で ESC [ や ESC ] と同等に働く端末もあり、
// OSC（クリップボード書き込み・タイトル変更）や DCS/APC などを起動し得る。
// static・dynamic のどちらの出力でも、これらを一切端末へ転送しないことを全パターンで検証する。
describe('ScreenReaderOutputWriter C1 boundary', () => {
  const payloads = [
    ['OSC clipboard', '\u009d52;c;QUFBQQ==\u009c'],
    ['OSC title', '\u009d0;untrusted-title\u009c'],
    ['DCS', '\u0090untrusted-body\u009c'],
    ['APC', '\u009funtrusted-body\u009c'],
    ['PM', '\u009euntrusted-body\u009c'],
    ['SOS', '\u0098untrusted-body\u009c'],
    ['standalone ST', 'left\u009cright'],
    [
      'every C1 code point',
      String.fromCodePoint(
        ...Array.from({ length: 32 }, (_, index) => 0x80 + index),
      ),
    ],
  ] as const;

  describe.each(['static', 'dynamic'] as const)('%s output', (mode) => {
    it.each(payloads)(
      'does not forward C1 controls from %s content',
      (_name, payload) => {
        const chunks: string[] = [];
        const writer = new ScreenReaderOutputWriter((chunk) => {
          chunks.push(chunk);
        });
        if (mode === 'static') writer.appendStatic(payload);
        else writer.updateDynamic(payload);
        const forwardedControls = Array.from(
          chunks.join(''),
          (character) => character.codePointAt(0)!,
        ).filter((codePoint) => codePoint >= 0x80 && codePoint <= 0x9f);
        expect(forwardedControls).toEqual([]);
      },
    );
  });
});
