/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: json-string-bytes.ts の estimateJsonStringBytes()（文字列を
// JSON.stringify した結果の UTF-8 バイト数を、実際に文字列化せず見積もる関数）を検証するテスト。
// 本体は spawnChannel.ts の estimatePreparedResponseBytes() から呼ばれ、送信キューのバイト予算判定に
// 使われる。「正解」は常に `Buffer.byteLength(JSON.stringify(value))` で、見積もりがそれと
// 完全一致することを、全 UTF-16 コード単位・特殊ケース・乱数文字列で網羅的に確かめる。
import { describe, expect, it, vi } from 'vitest';
import { estimateJsonStringBytes } from './json-string-bytes.js';

describe('estimateJsonStringBytes', () => {
  // 【補足】0x0000〜0xFFFF の全コード単位を 1 文字ずつ試し、不一致を集計する。不一致があった場合に
  // 原因を追いやすいよう、件数と先頭 5 件をまとめて比較している（1 件ずつ expect すると 6 万回の
  // アサーションになり、失敗時の出力も読みにくい）。上限には Number.MAX_SAFE_INTEGER を渡して
  // 打ち切りが起きないようにしている。
  it('matches JSON.stringify UTF-8 bytes for every UTF-16 code unit', () => {
    const mismatches: Array<{ code: number; got: number; want: number }> = [];
    for (let code = 0; code <= 0xffff; code++) {
      const value = String.fromCharCode(code);
      const got = estimateJsonStringBytes(value, Number.MAX_SAFE_INTEGER);
      const want = Buffer.byteLength(JSON.stringify(value));
      if (got !== want) mismatches.push({ code, got, want });
    }
    expect({ count: mismatches.length, first: mismatches.slice(0, 5) }).toEqual(
      {
        count: 0,
        first: [],
      },
    );
  });

  // 【補足】エスケープ対象文字（`"` `\` と \b \f \n \r \t）、制御文字、単独（lone）サロゲート、正しい
  // サロゲートペア（絵文字）、それらの混在を個別に確認する。単独サロゲートは JSON.stringify が
  // `\uXXXX` にエスケープするため 6 バイトになる点が要注意ケース。
  it('matches JSON.stringify for paired surrogates and mixed escaping', () => {
    const samples = [
      '"\\\b\f\n\r\t',
      '\u0000\u001f',
      '\ud800',
      '\udc00',
      '\ud83d\ude00',
      'ASCII é 中 \ud83d\ude00 \ud800',
    ];
    for (const value of samples) {
      expect(estimateJsonStringBytes(value, Number.MAX_SAFE_INTEGER)).toBe(
        Buffer.byteLength(JSON.stringify(value)),
      );
    }
  });

  // 【補足】線形合同法（LCG）による決定的な疑似乱数で文字列を 1000 個作り、比較する。毎回同じ
  // 乱数列になるため、失敗が再現可能（flaky にならない）。`Math.imul` は 32 ビット整数乗算、
  // `>>> 0` は符号なし 32 ビット整数への変換。
  it('matches JSON.stringify for deterministic random strings', () => {
    let state = 0x5eed1234;
    const nextCodeUnit = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state & 0xffff;
    };
    for (let sample = 0; sample < 1000; sample++) {
      const length = nextCodeUnit() % 128;
      let value = '';
      for (let index = 0; index < length; index++) {
        value += String.fromCharCode(nextCodeUnit());
      }
      expect(estimateJsonStringBytes(value, Number.MAX_SAFE_INTEGER)).toBe(
        Buffer.byteLength(JSON.stringify(value)),
      );
    }
  });

  // 【補足】'\u0001' は `\u0001` の 6 バイトにエスケープされるため 100 文字で 602 バイトになるが、
  // 上限 20 を超えた時点で打ち切り、「超過」の印として limit + 1（21）を返すことを確認する。
  it('returns limit + 1 as soon as the encoded string exceeds the limit', () => {
    expect(estimateJsonStringBytes('\u0001'.repeat(100), 20)).toBe(21);
  });

  // 【補足】エスケープ不要な 8MiB の文字列では、1 文字ずつのループ（charCodeAt）に入らず、
  // Buffer.byteLength による高速経路だけで答えることを、String.prototype.charCodeAt へのスパイ
  // （vi.spyOn）で確認する。try/finally で必ず mockRestore し、他テストへの影響を防いでいる。
  it('uses native byte counting for large strings that need no escaping', () => {
    const charCodeAt = vi.spyOn(String.prototype, 'charCodeAt');
    try {
      const value = 'x'.repeat(8 * 1024 * 1024);
      expect(estimateJsonStringBytes(value, 1024)).toBe(1025);
      expect(estimateJsonStringBytes(value, Number.MAX_SAFE_INTEGER)).toBe(
        value.length + 2,
      );
      expect(charCodeAt).not.toHaveBeenCalled();
    } finally {
      charCodeAt.mockRestore();
    }
  });
});
