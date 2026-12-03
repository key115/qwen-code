/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  NOTIFICATION_LABEL_MAX_LENGTH,
  stripDisplayControlChars,
  stripTerminalControlSequences,
  truncateNotificationLabel,
} from './terminalSafe.js';

// 【補足】このファイルの役割: terminalSafe.ts の文字列サニタイズ関数の単体テスト。
// LLM の応答やシェル出力など信頼できない文字列を端末に表示する前に、制御文字・ANSI エスケープ・
// Unicode の双方向（bidi）制御文字を除去する関数群で、表示の偽装や端末操作を防ぐセキュリティ対策。
// 対象関数:
//   - stripDisplayControlChars: 制御文字（C0/C1）と bidi 制御文字を削除（TAB は残す）
//   - stripTerminalControlSequences: OSC/CSI 等のエスケープシーケンスを空白に置換
//   - truncateNotificationLabel: 通知ラベル（バックグラウンドタスク名など）を安全化して最大長で切り詰め

// 【補足】除去する範囲: C0（0x00-0x1F、TAB 以外）、C1（0x80-0x9F）、bidi 埋め込み/上書き
// （U+202A-U+202E）、bidi 分離（U+2066-U+2069）。範囲の境界のすぐ外の文字は残すことも確認する。
describe('stripDisplayControlChars', () => {
  it('preserves printable ASCII and TAB', () => {
    expect(stripDisplayControlChars('hello\tworld 123')).toBe(
      'hello\tworld 123',
    );
  });

  it('strips C0 controls except TAB (NUL, BEL, ESC, \\n, \\r, BS)', () => {
    const input = 'a\x00b\x07c\x1Bd\ne\rf\x08g';
    expect(stripDisplayControlChars(input)).toBe('abcdefg');
  });

  it('strips C1 controls (0x80-0x9F, including NEL \\u0085 and single-byte CSI)', () => {
    const input = 'before\u0085mid\u009Bafter';
    expect(stripDisplayControlChars(input)).toBe('beforemidafter');
  });

  it('keeps DEL (0x7F)', () => {
    // DEL is not in our strip ranges (C0 ends at 0x1F, C1 starts at 0x80).
    // DEL は除去範囲に含まれない（C0 は 0x1F まで、C1 は 0x80 から）。
    expect(stripDisplayControlChars('a\x7Fb')).toBe('a\x7Fb');
  });

  it('strips Unicode bidi embeddings/overrides U+202A-U+202E', () => {
    // LRE U+202A, RLE U+202B, PDF U+202C, LRO U+202D, RLO U+202E.
    // 【補足】左→右/右→左の埋め込み・上書きと、その終了（PDF）を表す制御文字。
    const input = 'safe\u202Adanger\u202Cmore\u202Etrojan\u202C';
    expect(stripDisplayControlChars(input)).toBe('safedangermoretrojan');
  });

  it('strips Unicode bidi isolates U+2066-U+2069', () => {
    // LRI U+2066, RLI U+2067, FSI U+2068, PDI U+2069.
    // 【補足】左→右/右→左/自動判定の分離（isolate）と、その終了（PDI）を表す制御文字。
    const input = 'a\u2066b\u2067c\u2068d\u2069e';
    expect(stripDisplayControlChars(input)).toBe('abcde');
  });

  it('keeps characters adjacent to the bidi range (U+2029, U+202F, U+2065, U+206A)', () => {
    // U+2029 PARAGRAPH SEPARATOR — kept (we only strip 202A-202E).
    // U+202F NARROW NO-BREAK SPACE — kept.
    // U+2065 UNASSIGNED — kept.
    // U+206A INHIBIT SYMMETRIC SWAPPING — kept (outside 2066-2069 isolate range).
    //
    // 日本語
    // U+2029 段落区切り — 残す（除去するのは 202A-202E のみ）。
    // U+202F 狭いノーブレークスペース — 残す。
    // U+2065 未割り当て — 残す。
    // U+206A INHIBIT SYMMETRIC SWAPPING — 残す（分離の範囲 2066-2069 の外）。
    // 【補足】範囲指定の正規表現が 1 文字ずれていないか（off-by-one）を検出するための境界テスト。
    const input = 'a\u2029b\u202Fc\u2065d\u206Ae';
    expect(stripDisplayControlChars(input)).toBe(
      'a\u2029b\u202Fc\u2065d\u206Ae',
    );
  });

  it('defends against Trojan-Source style sequences (CVE-2021-42574)', () => {
    // A classic Trojan-Source payload mixes RLO/LRO with PDF to visually
    // reorder source code in renderers. After stripping, the textual
    // order matches the byte order.
    //
    // 日本語
    // 典型的な Trojan-Source 攻撃のペイロードは RLO/LRO と PDF を混ぜ、表示上でソースコードの
    // 並び順を入れ替えて見せる。除去後は、見た目の文字順がバイト列の順序と一致する。
    const trojan = '/*\u202E } if (isAdmin) begin admin only \u202C*/';
    expect(stripDisplayControlChars(trojan)).toBe(
      '/* } if (isAdmin) begin admin only */',
    );
  });

  it('handles empty string', () => {
    expect(stripDisplayControlChars('')).toBe('');
  });

  // 【補足】冪等性（2 回適用しても結果が変わらない）。多重にサニタイズされても安全であることを保証する。
  it('is idempotent', () => {
    const input = 'a\x00b\u202Ec\u0085d\u2068e';
    const once = stripDisplayControlChars(input);
    expect(stripDisplayControlChars(once)).toBe(once);
  });
});

describe('stripTerminalControlSequences', () => {
  it('replaces OSC/CSI/SS sequences and remaining C0/C1 with single spaces', () => {
    // Pre-existing behavior — sanity test that the helper is reachable
    // and that the export shape did not regress when we added the new
    // function alongside it.
    //
    // 日本語
    // 既存の動作。新しい関数を横に追加した際に、このヘルパーが引き続き利用でき、
    // エクスポートの形が壊れていないことを確かめる簡易テスト。
    // 【補足】入力は「赤色指定の CSI（\x1B[31m）」と「端末タイトル設定の OSC（\x1B]0;title\x07）」。
    const input = 'a\x1B[31mb\x1B]0;title\x07c';
    const out = stripTerminalControlSequences(input);
    expect(out).not.toContain('\x1B');
    expect(out).toContain('a');
    expect(out).toContain('b');
    expect(out).toContain('c');
  });
});

// 【補足】通知ラベルは上限 NOTIFICATION_LABEL_MAX_LENGTH（80）文字。超えたら末尾を '...' にして
// ちょうど上限の長さにする。長さは UTF-16 コード単位ではなくコードポイント（見た目の 1 文字に近い単位）で数える。
describe('truncateNotificationLabel', () => {
  it('strips controls, collapses whitespace, and trims', () => {
    expect(truncateNotificationLabel('a\u202eb\tc\n d ')).toBe('ab c d');
  });

  it('truncates ASCII over the cap to exactly the cap, ending in "..."', () => {
    const out = truncateNotificationLabel('x'.repeat(90));
    expect(out).toBe('x'.repeat(NOTIFICATION_LABEL_MAX_LENGTH - 3) + '...');
    expect(out.length).toBe(NOTIFICATION_LABEL_MAX_LENGTH);
  });

  it('returns an exactly-at-cap label unchanged (inclusive boundary)', () => {
    expect(truncateNotificationLabel('x'.repeat(80))).toBe('x'.repeat(80));
  });

  it('measures the cap in code points, not UTF-16 code units', () => {
    // 60 emoji = 60 code points but 120 UTF-16 units; 80 emoji = 160
    // units. Both are within the code-point cap and must pass through
    // unchanged — a code-unit gate would "truncate" them into something
    // longer than the input with a bogus ellipsis.
    //
    // 日本語
    // 絵文字 60 個は 60 コードポイントだが UTF-16 では 120 単位、80 個なら 160 単位になる。
    // どちらもコードポイント上限以内なので変更なしで通すべき。コード単位で判定すると、
    // 入力より長い「切り詰め結果」に偽の省略記号が付くという誤りが起きる。
    // 【補足】JavaScript の string.length は Java と同じく UTF-16 コード単位数なので、
    // 絵文字（サロゲートペア）は 1 文字で length 2 になる。
    expect(truncateNotificationLabel('\u{1F600}'.repeat(60))).toBe(
      '\u{1F600}'.repeat(60),
    );
    expect(truncateNotificationLabel('\u{1F600}'.repeat(80))).toBe(
      '\u{1F600}'.repeat(80),
    );
  });

  // 【補足】切り詰め位置がサロゲートペアの途中にならない（壊れた文字を作らない）ことを確認する。
  // [...out] はスプレッド構文で文字列をコードポイント単位の配列に分解する書き方。
  it('cuts astral labels on a code-point boundary without splitting a surrogate pair', () => {
    const out = truncateNotificationLabel('\u{1F600}'.repeat(90));
    expect(out).toBe('\u{1F600}'.repeat(77) + '...');
    expect([...out]).toHaveLength(80);
  });
});
