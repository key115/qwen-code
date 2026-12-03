/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { isIpv4MappedLoopback, isWildcardBind } from './loopback-binds.js';

// 【補足】このファイルの役割: loopback-binds.ts のホスト名分類関数のうち
// isWildcardBind()（0.0.0.0 / :: のような「全インターフェースで待ち受ける」指定か）と
// isIpv4MappedLoopback()（`::ffff:127.x.x.x` 形式の IPv4 射影ループバックか）の単体テスト。
// これらの判定は `qwen serve` を外部公開するとき認証トークンを必須にするか等の
// セキュリティ判断（run-qwen-serve.ts / auth.ts）に使われるため、表記ゆれの取りこぼしが
// 「外部公開なのに無認証」につながらないことを確認する。
// `it.each([...])('... %j ...', fn)` は配列の各要素ごとに 1 テストを生成する vitest の
// パラメータ化テスト（JUnit の @ParameterizedTest 相当）。%j は値を JSON 表記でテスト名に埋め込む。

describe('isWildcardBind', () => {
  it.each([
    '0.0.0.0',
    '::',
    '[::]',
    // Node binds these spellings to a wildcard too: inet_aton short forms,
    // IPv6 zero variants, and the IPv4-mapped wildcard.
    // Node はこれらの表記もワイルドカードとして bind する: inet_aton の短縮形
    // （'0' や '0.0' は 0.0.0.0 と解釈される）、IPv6 のゼロの別表記、IPv4 射影ワイルドカード。
    // 【補足】ここで漏れると、実際には全公開なのに「特定アドレスへの bind」と誤判定されてしまう。
    '0',
    '0.0',
    '0.0.0',
    '::0',
    '[::0]',
    '0::',
    '::ffff:0.0.0.0',
    '[::ffff:0.0.0.0]',
  ])('treats %j as a wildcard bind', (hostname) => {
    expect(isWildcardBind(hostname)).toBe(true);
  });

  // Node cannot bind the padded spelling, so it is not in the socket-match
  // table above; `canonicalHost` trims the operator's text before the WHATWG
  // parse, and the trimmed classification still applies.
  // 前後に空白のある表記は Node では bind できないため、上の「ソケットと一致する表」には
  // 含めていない。ただし `canonicalHost` は WHATWG URL パーサーに渡す前に運用者の入力を
  // trim するので、trim 後の分類が適用されることを確認する。
  it('trims operator whitespace before classifying', () => {
    expect(isWildcardBind(' 0.0.0.0 ')).toBe(true);
  });

  // 【補足】ループバックや通常の IP・ドメイン名・空文字はワイルドカードではない（特定 bind）。
  it.each([
    '127.0.0.1',
    'localhost',
    '::1',
    '[::1]',
    '192.168.1.5',
    'example.com',
    '',
  ])('treats %j as a specific bind', (hostname) => {
    expect(isWildcardBind(hostname)).toBe(false);
  });
});

describe('isIpv4MappedLoopback', () => {
  // `canonicalHost('::ffff:127.0.0.1')` is `[::ffff:7f00:1]`: the embedded
  // IPv4 packs into two hex groups, and the whole 127/8 range is loopback.
  // `canonicalHost('::ffff:127.0.0.1')` の結果は `[::ffff:7f00:1]` になる: 埋め込まれた IPv4 は
  // 16 進 2 グループ（7f00 = 127.0、0001 = 0.1）に詰められる。127/8 全範囲がループバック。
  // 【補足】この関数は正規化済み（canonical）の文字列を受け取る前提なので、テスト入力も正規化後の形。
  it.each(['[::ffff:7f00:1]', '::ffff:7f00:1', '[::ffff:7fff:ffff]'])(
    'treats the canonical serialization %j as mapped loopback',
    (canonical) => {
      expect(isIpv4MappedLoopback(canonical)).toBe(true);
    },
  );

  it.each([
    // The IPv4-mapped wildcard is a wildcard, not a loopback.
    // IPv4 射影ワイルドカード（::ffff:0.0.0.0）はワイルドカードであってループバックではない。
    '[::ffff:0:0]',
    // 8.0.0.1 mapped: outside 127/8.
    // 8.0.0.1 を射影したもの: 127/8 の範囲外。
    '[::ffff:800:1]',
    '0.0.0.0',
    '127.0.0.1',
    '[::1]',
    // The dotted operator spelling is not the canonical form this takes.
    // 運用者が書くドット表記はこの関数が受け取る正規形ではない（正規化前の値は false）。
    '::ffff:127.0.0.1',
  ])('does not treat %j as mapped loopback', (canonical) => {
    expect(isIpv4MappedLoopback(canonical)).toBe(false);
  });
});
