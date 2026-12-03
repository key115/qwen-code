/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the raw-input classification behind the OpenTUI prompt's
 * Backspace handling: the exact kitty grammar accepted for unmodified
 * Backspace (release/modified/invalid orderings rejected) and the printable
 * fallback that preserves ASCII/CJK/emoji while rejecting modifiers,
 * controls and release events.
 *
 * 日本語
 * OpenTUI 版プロンプト（入力欄）の Backspace 処理の裏にある、生入力（raw input）の分類を検証する:
 * 修飾キーなしの Backspace として受け付ける kitty キーボードプロトコルの厳密な文法（キーを離すイベント・
 * 修飾キー付き・不正な並びは拒否）と、ASCII／CJK（中国語・日本語・韓国語）／絵文字は残しつつ、
 * 修飾キー・制御文字・キーを離すイベントは拒否する「印字可能文字」のフォールバック判定。
 */

// 【補足】このファイルの役割: input-prompt-key.ts の判定関数を検証する。
// 端末はキー入力をバイト列（エスケープシーケンス）で送ってくる。Backspace は端末により \x7f（DEL）、\x08（BS）、
// kitty キーボードプロトコルでは `ESC [ 127 ; 修飾子 : イベント種別 u` の形になる。
//   - isUnmodifiedBackspaceSequence: 修飾キーなしの Backspace（押下・リピート）かどうか
//   - isPrintableKeyInput: 入力欄にそのまま挿入してよい印字可能文字かどうか
//   - isDeleteWordBackwardSequence: 単語単位の後方削除（Ctrl+Backspace）の生バイトかどうか
// 誤判定すると、Ctrl+Backspace が 1 文字削除になったり、制御文字が入力欄に混入したりする。
// 【補足】`\x1b` は ESC 文字。`\x1b[` は CSI（Control Sequence Introducer）と呼ばれるシーケンスの開始。
import { describe, expect, it } from 'vitest';
import {
  isDeleteWordBackwardSequence,
  isPrintableKeyInput,
  isUnmodifiedBackspaceSequence,
  type PrintableKeyInput,
} from './input-prompt-key.js';

// 【補足】テストデータの型を PrintableKeyInput に合わせるための恒等関数（sequence だけ必須で他は省略可能）。
const key = (input: Partial<PrintableKeyInput> & { sequence: string }) => input;

describe('opentui input-prompt-key: unmodified Backspace', () => {
  it('consumes legacy DEL and legacy BS (Ctrl+H)', () => {
    expect(isUnmodifiedBackspaceSequence('\x7f')).toBe(true);
    expect(isUnmodifiedBackspaceSequence('\x08')).toBe(true);
  });

  // 【補足】kitty 形式で有効なのは: 省略形 / 修飾子 1（なし）/ イベント種別 1（押下）/ 2（リピート）の 4 つ。
  it('consumes exactly the four valid kitty Backspace forms', () => {
    expect(isUnmodifiedBackspaceSequence('\x1b[127u')).toBe(true);
    expect(isUnmodifiedBackspaceSequence('\x1b[127;1u')).toBe(true);
    expect(isUnmodifiedBackspaceSequence('\x1b[127;1:1u')).toBe(true);
    expect(isUnmodifiedBackspaceSequence('\x1b[127;1:2u')).toBe(true);
  });

  // 【補足】イベント種別 3 は「キーを離した（release）」。押したときに既に処理済みなので、離したときに再度削除してはいけない。
  it('rejects kitty release events', () => {
    for (const release of ['\x1b[127;1:3u', '\x1b[127;2:3u', '\x1b[127;5:3u']) {
      expect(isUnmodifiedBackspaceSequence(release)).toBe(false);
    }
  });

  it('rejects every modified kitty Backspace (complete modifier table)', () => {
    // kitty modifier parameter = 1 + modifier bits
    // (shift 1, alt 2, ctrl 4, super 8, hyper 16, meta 32, caps 64, num 128)
    // 日本語: kitty の修飾子パラメーター = 1 ＋ 修飾キーのビット
    // （shift 1, alt 2, ctrl 4, super 8, hyper 16, meta 32, caps 64, num 128）
    for (const modified of [
      '\x1b[127;2u', // shift （Shift キー）
      '\x1b[127;3u', // alt （Alt キー）
      '\x1b[127;4u', // shift+alt （Shift+Alt キー）
      '\x1b[127;5u', // ctrl （Ctrl キー）
      '\x1b[127;6u', // shift+ctrl （Shift+Ctrl キー）
      '\x1b[127;7u', // alt+ctrl （Alt+Ctrl キー）
      '\x1b[127;9u', // super （Super キー）
      '\x1b[127;17u', // hyper （Hyper キー）
      '\x1b[127;33u', // meta （Meta キー）
      '\x1b[127;65u', // caps lock （Caps Lock キー）
      '\x1b[127;2:1u', // shift press （Shift の押下）
      '\x1b[127;5:2u', // ctrl repeat （Ctrl のリピート）
    ]) {
      expect(isUnmodifiedBackspaceSequence(modified)).toBe(false);
    }
  });

  it('rejects invalid kitty orderings and grammar', () => {
    for (const invalid of [
      '\x1b[127:1;1u', // event type on the codepoint parameter （イベント種別がコードポイントのパラメーター側にある）
      '\x1b[127;1:1;127u', // trailing text parameter （末尾に余計なテキストパラメーター）
      '\x1b[1;127u', // swapped parameters （パラメーターの順序が逆）
      '\x1b[127;1:1U', // wrong terminator （終端文字が違う）
      '\x1b[0127u', // leading zero （先頭に 0）
      '\x1b[127;01u', // leading zero in modifiers （修飾子の先頭に 0）
      '\x1b[127u\x1b[127u', // two sequences （シーケンスが 2 つ連続）
      '\x1b[127', // missing terminator （終端文字がない）
      '\x1b127u', // missing CSI （CSI がない）
    ]) {
      expect(isUnmodifiedBackspaceSequence(invalid)).toBe(false);
    }
  });

  it('rejects unrelated sequences', () => {
    for (const other of [
      '',
      'a',
      '\x1b',
      '\r',
      '\t',
      '\x1b[97u', // 'a' （文字 'a'）
      '\x1b[13u', // enter （Enter キー）
      '\x1b[3~', // delete （Delete キー）
      '\x1b[D', // left arrow （←キー）
      '\x1b[57347u', // kitty backspace alternate codepoint （kitty の Backspace の別コードポイント）
    ]) {
      expect(isUnmodifiedBackspaceSequence(other)).toBe(false);
    }
  });
});

// 【補足】印字可能文字の判定。Shift で入力した大文字やキーリピートは許可し、Ctrl/Meta などの修飾キー付き・
// キーを離すイベント・制御文字・エスケープシーケンス・空文字は拒否する。
describe('opentui input-prompt-key: printable fallback', () => {
  it('preserves ASCII printable input, including space', () => {
    for (const text of ['a', 'Z', '0', ' ', '~', 'hello']) {
      expect(isPrintableKeyInput(key({ sequence: text }))).toBe(true);
    }
  });

  it('preserves CJK and emoji input', () => {
    for (const text of ['中', '你好', '😀', '👨‍👩‍👧', 'a中😀']) {
      expect(isPrintableKeyInput(key({ sequence: text }))).toBe(true);
    }
  });

  it('allows Shift-produced printable input and repeat events', () => {
    expect(isPrintableKeyInput(key({ sequence: 'A', shift: true }))).toBe(true);
    expect(
      isPrintableKeyInput(key({ sequence: 'a', eventType: 'repeat' })),
    ).toBe(true);
  });

  it('rejects ctrl/meta/option/super/hyper combinations', () => {
    expect(isPrintableKeyInput(key({ sequence: 'a', ctrl: true }))).toBe(false);
    expect(isPrintableKeyInput(key({ sequence: 'a', meta: true }))).toBe(false);
    expect(isPrintableKeyInput(key({ sequence: 'ø', option: true }))).toBe(
      false,
    );
    expect(isPrintableKeyInput(key({ sequence: 'a', super: true }))).toBe(
      false,
    );
    expect(isPrintableKeyInput(key({ sequence: 'a', hyper: true }))).toBe(
      false,
    );
    expect(
      isPrintableKeyInput(key({ sequence: 'A', shift: true, ctrl: true })),
    ).toBe(false);
  });

  it('rejects release events', () => {
    expect(
      isPrintableKeyInput(key({ sequence: 'a', eventType: 'release' })),
    ).toBe(false);
    expect(
      isPrintableKeyInput(key({ sequence: '中', eventType: 'release' })),
    ).toBe(false);
  });

  it('rejects C0 controls and DEL payloads', () => {
    for (const sequence of [
      '\t',
      '\r',
      '\n',
      '\x00',
      '\x01',
      '\x03',
      '\x1f',
      '\x7f',
      'a\x01',
    ]) {
      expect(isPrintableKeyInput(key({ sequence }))).toBe(false);
    }
  });

  it('rejects escape-coded editing/navigation/function sequences', () => {
    for (const sequence of [
      '\x1b',
      '\x1b[D', // left （←キー）
      '\x1b[A', // up （↑キー）
      '\x1b[3~', // delete （Delete キー）
      '\x1b[H', // home （Home キー）
      '\x1b[Z', // shift+tab （Shift+Tab キー）
      '\x1bOP', // F1 （F1 キー）
      '\x1b[127u', // kitty backspace （kitty の Backspace）
      '\x1b[97u', // kitty 'a' without decoded text （デコード済みテキストのない kitty の 'a'）
    ]) {
      expect(isPrintableKeyInput(key({ sequence }))).toBe(false);
    }
  });

  it('rejects empty sequences', () => {
    expect(isPrintableKeyInput(key({ sequence: '' }))).toBe(false);
  });
});

// 【補足】単語単位の後方削除（DELETE_WORD_BACKWARD）。MinTTY や古い端末は Ctrl+Backspace を \x1f の 1 バイトで送る。
// kitty 形式の修飾付き Backspace はここではなく、解析済みキー（parsed key）の経路で処理されるので拒否する。
describe('opentui input-prompt-key: DELETE_WORD_BACKWARD raw byte', () => {
  it('consumes the MinTTY/legacy Ctrl+Backspace byte \\x1f', () => {
    expect(isDeleteWordBackwardSequence('\x1f')).toBe(true);
  });

  it('rejects plain backspace and other controls', () => {
    for (const sequence of ['\x7f', '\x08', '\x17', '\x1b', '', 'a']) {
      expect(isDeleteWordBackwardSequence(sequence)).toBe(false);
    }
  });

  it('rejects kitty-encoded modified backspace (parsed-key path owns them)', () => {
    for (const sequence of ['\x1b[127;5u', '\x1b[127;9u', '\x1b[127u']) {
      expect(isDeleteWordBackwardSequence(sequence)).toBe(false);
    }
  });
});
