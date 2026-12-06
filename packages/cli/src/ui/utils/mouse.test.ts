/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./mouse.ts のマウスイベント解析ユーティリティの単体テスト。
// 端末はマウス操作（ホイール・クリック・移動）を標準入力へエスケープシーケンスとして送ってくる。
// その 2 形式（SGR: `ESC [ < btn;col;row M/m` と X11: `ESC [ M` + 3 バイト）を正しく MouseEvent に
// 変換できるか、途中までしか届いていないシーケンスを「未完了」と判定できるか、
// 追跡モードの有効化／無効化で正しい制御シーケンスを出力するかを検証する。
// 本体の利用元: ui/contexts/KeypressContext.tsx、ui/hooks/useMouseEvents.ts。
// ここが壊れるとホイールスクロールが効かない、またはマウス入力が文字としてプロンプトに混入する。
import { describe, it, expect } from 'vitest';
import {
  parseSGRMouseEvent,
  parseX11MouseEvent,
  parseMouseEvent,
  isIncompleteMouseSequence,
  enableMouseEvents,
  disableMouseEvents,
} from './mouse.js';

// 【補足】ESC（0x1B）。端末エスケープシーケンスの先頭文字。
const ESC = '\x1b';

// 【補足】SGR（拡張）形式の解析。ボタン番号のビット: 下位 2 ビット=ボタン種別、
// +4=Shift、+8=Meta、+16=Ctrl、+32=移動、+64=ホイール。終端 M=押下、m=解放。
describe('parseSGRMouseEvent', () => {
  // 【補足】64 はホイール上方向。列・行の数値と、消費した文字数（length）も正しいことを確認する。
  // length は呼び出し側が入力バッファから何文字取り除くかに使うため重要。
  it('decodes scroll-up (button code 64)', () => {
    const result = parseSGRMouseEvent(`${ESC}[<64;10;20M`);
    expect(result?.event).toMatchObject({
      name: 'scroll-up',
      col: 10,
      row: 20,
      button: 'left', // (64 & 3) === 0 （64 & 3 が 0 なので button は left 扱いになる）
    });
    expect(result?.length).toBe(`${ESC}[<64;10;20M`.length);
  });

  it('decodes scroll-down (button code 65)', () => {
    const result = parseSGRMouseEvent(`${ESC}[<65;5;7M`);
    expect(result?.event.name).toBe('scroll-down');
    expect(result?.event.col).toBe(5);
    expect(result?.event.row).toBe(7);
  });

  // 【補足】大文字 M と小文字 m の違いだけで「押下」と「解放」を区別できることを確認する。
  it('decodes left-press / left-release', () => {
    const press = parseSGRMouseEvent(`${ESC}[<0;1;1M`);
    expect(press?.event.name).toBe('left-press');
    expect(press?.event.button).toBe('left');
    const release = parseSGRMouseEvent(`${ESC}[<0;1;1m`);
    expect(release?.event.name).toBe('left-release');
  });

  it('decodes modifiers (shift/meta/ctrl)', () => {
    // button 0 + shift(4) + meta(8) + ctrl(16) = 28
    // ボタン 0 + Shift(4) + Meta(8) + Ctrl(16) = 28
    const result = parseSGRMouseEvent(`${ESC}[<28;3;4M`);
    expect(result?.event).toMatchObject({
      name: 'left-press',
      shift: true,
      meta: true,
      ctrl: true,
    });
  });

  it('decodes mouse move (button code 32 + button bits)', () => {
    // 32 (move flag) + 0 (left button) = 32
    // 32（移動フラグ）+ 0（左ボタン）= 32
    const result = parseSGRMouseEvent(`${ESC}[<32;10;10M`);
    expect(result?.event.name).toBe('move');
    expect(result?.event.button).toBe('left');
  });

  // 【補足】マウスシーケンスでない文字列や途中で切れた文字列では null を返し、誤検出しないこと。
  it('returns null on garbage', () => {
    expect(parseSGRMouseEvent('not-a-mouse-event')).toBeNull();
    expect(parseSGRMouseEvent(`${ESC}[<10`)).toBeNull(); // incomplete （途中で切れたシーケンス）
  });

  it('does not match a well-formed X11 sequence', () => {
    // Security property: useMouseEvents parses via parseSGRMouseEvent (not
    // parseMouseEvent) so an X11 sequence arriving as pasted text cannot
    // misfire a mouse event. The SGR regex requires `<` at position 3 where
    // X11 has `M`, so it structurally cannot match X11.
    //
    // 日本語
    // セキュリティ上の性質: useMouseEvents は parseMouseEvent ではなく parseSGRMouseEvent で解析するため、
    // 貼り付けテキストとして届いた X11 シーケンスがマウスイベントとして誤発火することはない。
    // SGR の正規表現は 3 文字目（0 始まり）に `<` を要求し、X11 ではそこが `M` なので、
    // 構造的に X11 にはマッチし得ない。
    // 【補足】X11 形式は任意のバイトを含み得るため、普通の貼り付け文字列が偶然マッチする危険がある。
    const byte0 = String.fromCharCode(64 + 32); // wheel up （ホイール上）
    const byte1 = String.fromCharCode(10 + 32);
    const byte2 = String.fromCharCode(20 + 32);
    const x11 = `${ESC}[M${byte0}${byte1}${byte2}`;
    expect(parseX11MouseEvent(x11)).not.toBeNull(); // it IS a valid X11 seq （X11 としては正しいシーケンス）
    expect(parseSGRMouseEvent(x11)).toBeNull(); // but SGR parser ignores it （だが SGR パーサーは無視する）
  });
});

describe('parseX11MouseEvent', () => {
  it('decodes scroll-up via wheel bit', () => {
    // X11: ESC [ M + 3 bytes, each offset by 32. byte0=button+modifiers+wheel(64)+offset(32) = 96 -> char `
    // 日本語
    // X11 形式: ESC [ M の後に 3 バイトが続き、それぞれ 32 が加算されている。
    // byte0 = ボタン + 修飾キー + ホイール(64) + オフセット(32) = 96 → 文字 `
    const byte0 = String.fromCharCode(64 + 32); // wheel up （ホイール上）
    const byte1 = String.fromCharCode(10 + 32); // col=10 （列は 10）
    const byte2 = String.fromCharCode(20 + 32); // row=20 （行は 20）
    const result = parseX11MouseEvent(`${ESC}[M${byte0}${byte1}${byte2}`);
    expect(result?.event).toMatchObject({
      name: 'scroll-up',
      col: 10,
      row: 20,
    });
  });

  it('decodes left-press', () => {
    const byte0 = String.fromCharCode(0 + 32); // left press （左ボタン押下）
    const byte1 = String.fromCharCode(5 + 32);
    const byte2 = String.fromCharCode(6 + 32);
    const result = parseX11MouseEvent(`${ESC}[M${byte0}${byte1}${byte2}`);
    expect(result?.event.name).toBe('left-press');
  });

  it('returns null on garbage', () => {
    expect(parseX11MouseEvent('blah')).toBeNull();
  });
});

describe('parseMouseEvent', () => {
  it('prefers SGR when both could match', () => {
    // 【補足】parseMouseEvent は SGR → X11 の順で試すラッパー。
    // SGR is parsed first; X11 would not match this string anyway.
    // SGR を先に解析する。いずれにせよこの文字列は X11 にはマッチしない。
    const result = parseMouseEvent(`${ESC}[<64;1;1M`);
    expect(result?.event.name).toBe('scroll-up');
  });
});

// 【補足】isIncompleteMouseSequence は、入力が分割されて届いた際に「続きを待つべきか」を判定する。
// true のとき呼び出し側はバッファに溜めて次のチャンクを待ち、false なら通常のキー入力として扱う。
describe('isIncompleteMouseSequence', () => {
  it('returns true for prefixes that could become a sequence', () => {
    expect(isIncompleteMouseSequence(`${ESC}`)).toBe(true);
    expect(isIncompleteMouseSequence(`${ESC}[`)).toBe(true);
    expect(isIncompleteMouseSequence(`${ESC}[<`)).toBe(true);
    expect(isIncompleteMouseSequence(`${ESC}[<64;10;`)).toBe(true);
    expect(isIncompleteMouseSequence(`${ESC}[M`)).toBe(true); // X11 needs 3 more bytes （X11 はあと 3 バイト必要）
  });

  it('returns false for complete sequences', () => {
    expect(isIncompleteMouseSequence(`${ESC}[<64;10;20M`)).toBe(false);
  });

  it('returns false for clearly non-mouse buffers', () => {
    expect(isIncompleteMouseSequence('a')).toBe(false);
    expect(isIncompleteMouseSequence('hello')).toBe(false);
  });

  // 【補足】終端文字が来ないまま 50 バイト（MAX_SGR_MOUSE_SEQUENCE_LENGTH）を超えたらゴミとみなす。
  // この上限がないと、壊れた入力が後続の本物のキー入力を飲み込み続けてしまう。
  it('treats >50-byte unterminated SGR as not-incomplete (garbage guard)', () => {
    const longGarbage = `${ESC}[<${'1'.repeat(60)}`;
    expect(isIncompleteMouseSequence(longGarbage)).toBe(false);
  });
});

// 【補足】端末のマウス追跡モードの切り替え。?1002h=ボタン押下中のみ移動を通知、
// ?1003h=常に移動を通知（ホバー用）、?1006h=SGR 拡張形式で報告。末尾 h=有効化、l=無効化。
// 無効化は有効化と逆順（1006 を先に解除）で出力することも確認している。
describe('enableMouseEvents / disableMouseEvents', () => {
  // 【補足】本物の stdout の代わりに、write された文字列を配列に記録するだけの偽オブジェクトを作る。
  // `as unknown as NodeJS.WriteStream` は型を強制変換する TypeScript の二段キャスト（テスト用の手抜きモック）。
  function captureWrites() {
    const writes: string[] = [];
    const stdout = {
      write: (s: string) => writes.push(s),
    } as unknown as NodeJS.WriteStream;
    return { writes, stdout };
  }

  it('defaults to button-event tracking (?1002h)', () => {
    const { writes, stdout } = captureWrites();
    enableMouseEvents(stdout);
    expect(writes).toEqual([`${ESC}[?1002h${ESC}[?1006h`]);
    writes.length = 0;
    disableMouseEvents(stdout);
    expect(writes).toEqual([`${ESC}[?1006l${ESC}[?1002l`]);
  });

  it('uses any-event tracking (?1003h) for hover', () => {
    const { writes, stdout } = captureWrites();
    enableMouseEvents(stdout, 'any');
    expect(writes).toEqual([`${ESC}[?1003h${ESC}[?1006h`]);
    writes.length = 0;
    disableMouseEvents(stdout, 'any');
    expect(writes).toEqual([`${ESC}[?1006l${ESC}[?1003l`]);
  });
});
