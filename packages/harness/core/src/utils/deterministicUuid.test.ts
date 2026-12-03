/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: deterministicUuid.ts の deterministicUUID() の単体テスト。
// 同じ入力（文字列の配列）からは常に同じ UUID を生成する関数で、イベント ID などを「毎回ランダム」ではなく
// 「内容から再現可能」に付けたい場面で使う（core パッケージの index.ts から公開されている）。
// 仕組み: 各要素を NUL 文字（\0）で区切って連結 → SHA-256 ハッシュ → 先頭 16 バイトに UUID v5 のバージョン/バリアントのビットを設定。
import { describe, expect, it } from 'vitest';
import { deterministicUUID } from './deterministicUuid.js';

describe('deterministicUUID', () => {
  // 【補足】既存の AI イベント ID と同じ値になること（エンコード方式を変えると過去の ID と不一致になるため、回帰防止として固定値で確認）。
  it('preserves the existing AI event ID encoding', () => {
    expect(deterministicUUID(['ai_code.change', 'change-1'])).toBe(
      '42724fa9-0a31-5d3d-9bef-37b05a02d8f8',
    );
  });

  // 【補足】['a','bc'] と ['ab','c'] は単純連結だとどちらも 'abc' になるが、NUL 区切り（framing）のおかげで別の UUID になる。
  // また、形式が RFC 4122 の v5 形（3 ブロック目が 5 で始まり、4 ブロック目が 8/9/a/b で始まる）であることを正規表現で確認する。
  it('frames parts and emits an RFC 4122 v5-shaped UUID', () => {
    const id = deterministicUUID(['a', 'bc']);

    expect(id).not.toBe(deterministicUUID(['ab', 'c']));
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});
