/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseBridgeManagedSessionStore } from './bridgeTypes.js';

// 【補足】このファイルの役割: bridgeTypes.ts の parseBridgeManagedSessionStore()
// （セッション履歴の永続ストア接続情報を外部入力から厳密に検証するパーサー）の単体テスト。
// 本番では packages/cli/src/serve/hosted-harness-session/session-open.ts が
// リクエストボディの managedSessionStore をこの関数で検証する。
// 主な検証観点: 1. 正常値の正規化（末尾 `/` の除去、ループバック表記の正規化）
// 2. 平文 http はループバックか allowInsecureHttp: true のときだけ許可（セキュリティ境界）
// 3. 未知フィールド・制御文字・長さ超過・型違いの拒否 4. writerToken 長さの上下限。

// 【補足】core 側の契約フィクスチャ（JSON）を読み込み、writerToken の最小/最大長を
// core と共有する。`import.meta.url` は ESM で現在のモジュールの URL を表す（Java の
// getClass().getResource() に近い）。`as {...}` は型アサーション（実行時の検査はしない）。
const fixture = JSON.parse(
  readFileSync(
    new URL(
      '../../core/src/managed-runtime/contracts/managed-session-store-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  limits: {
    minimumWriterTokenLength: number;
    maximumWriterTokenLength: number;
  };
};

// 【補足】すべて妥当な基準入力。各テストはスプレッド構文 `{ ...valid, x: ... }` で
// 1 フィールドだけ差し替えて、そのフィールドの検証ルールを個別に確かめる。
const valid = {
  baseUrl: 'https://store.example.com/',
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  writerId: 'writer-1',
  leaseDurationMs: 60_000,
};

describe('parseBridgeManagedSessionStore', () => {
  // 【補足】正常系: 妥当な入力が受理され、baseUrl 末尾の `/` が 1 つだけ除去されることを確認。
  // 後段でパスを連結する際に `//` にならないようにする正規化。
  it('accepts a valid store and normalizes the trailing slash once', () => {
    expect(parseBridgeManagedSessionStore(valid)).toEqual({
      baseUrl: 'https://store.example.com',
      tenantId: 'tenant-1',
      workspaceId: 'workspace-1',
      writerId: 'writer-1',
      leaseDurationMs: 60_000,
    });
  });

  // 【補足】ループバック（自マシン内通信）なら平文 http でも許可されることを確認。
  // `it.each([...])` は配列の各要素でテストを繰り返すパラメータ化テスト（JUnit の
  // @ParameterizedTest に相当）。`%s` はテスト名に値を埋め込む書式指定。
  it.each([
    'http://127.0.0.1:8080',
    'http://localhost:8080',
    'http://broker.localhost:8080',
    'http://[::1]:8080',
    'http://127.0.0.2:8080',
  ])('accepts cleartext loopback baseUrl %s', (baseUrl) => {
    expect(parseBridgeManagedSessionStore({ ...valid, baseUrl }).baseUrl).toBe(
      baseUrl,
    );
  });

  // 【補足】WHATWG URL パーサーが短縮形（`127.1`）・16 進（`0x7f.1`）・大文字ホスト名を
  // 正規化した結果がループバックと判定され、正規化後の表記で返ることを確認。
  it.each([
    ['http://127.1', 'http://127.0.0.1'],
    ['http://0x7f.1', 'http://127.0.0.1'],
    ['http://LOCALHOST:8080', 'http://localhost:8080'],
  ])(
    'accepts canonicalized loopback spelling %s as %s',
    (spelling, canonical) => {
      expect(
        parseBridgeManagedSessionStore({ ...valid, baseUrl: spelling }).baseUrl,
      ).toBe(canonical);
    },
  );

  // 【補足】非ループバックの平文 http でも、ブローカーが allowInsecureHttp: true で
  // 明示的に同意していれば受理されることを確認。
  it('accepts a brokered plaintext opt-in on a trusted network', () => {
    expect(
      parseBridgeManagedSessionStore({
        ...valid,
        baseUrl: 'http://10.0.0.1:8080',
        allowInsecureHttp: true,
      }).baseUrl,
    ).toBe('http://10.0.0.1:8080');
  });

  // 【補足】拒否されるべき入力の網羅リスト。非オブジェクト・配列、未知フィールド、
  // http(s) 以外のスキーム、URL 内の認証情報・クエリ・フラグメント、同意なしの非ループバック平文 http、
  // ループバックに見せかけた DNS 名（`127.0.0.1.evil.test` 等）、tenantId の文字種・長さ違反、
  // 制御文字（`\0`, `\x07`）、leaseDurationMs の範囲外・非整数・文字列型。`%j` は JSON 表記でテスト名に埋め込む。
  it.each([
    null,
    'store',
    [],
    { ...valid, extra: true },
    { ...valid, baseUrl: 'ftp://store.example.com' },
    { ...valid, baseUrl: 'https://user:pw@store.example.com' },
    { ...valid, baseUrl: 'https://store.example.com/?q=1' },
    { ...valid, baseUrl: 'https://store.example.com/#frag' },
    { ...valid, baseUrl: 'http://10.0.0.1:8080' },
    { ...valid, baseUrl: 'http://store.example.com' },
    { ...valid, baseUrl: 'http://169.254.0.1' },
    { ...valid, baseUrl: 'http://127.0.0.1.evil.test' },
    { ...valid, baseUrl: 'http://localhost.evil.test' },
    { ...valid, baseUrl: 'http://notlocalhost' },
    { ...valid, tenantId: 'bad tenant!' },
    { ...valid, tenantId: '' },
    { ...valid, tenantId: 'x'.repeat(129) },
    { ...valid, workspaceId: 'bad\0id' },
    { ...valid, writerId: 'bad\x07id' },
    { ...valid, leaseDurationMs: 999 },
    { ...valid, leaseDurationMs: 300_001 },
    { ...valid, leaseDurationMs: 60_000.5 },
    { ...valid, leaseDurationMs: '60000' },
  ])('rejects %j', (input) => {
    expect(() => parseBridgeManagedSessionStore(input)).toThrow();
  });

  // A dotted-quad check that only read the first label would accept these:
  // the WHATWG parser leaves a four-label *name* starting with 127 verbatim,
  // so only the per-octet numeric test refuses them. Assert the message so
  // the row pins which rule fired.
  //
  // 日本語
  // 先頭ラベルだけを見るドット区切り 4 要素の判定なら、これらを受理してしまう。
  // WHATWG URL パーサーは 127 で始まる 4 ラベルの *名前* をそのまま残すので、
  // オクテットごとの数値判定だけがこれらを拒否する。どのルールで拒否されたかを
  // 固定するため、エラーメッセージまで検証する。
  it.each(['http://127.foo.example.test', 'http://127.0.0.a'])(
    'refuses a four-label 127-prefixed DNS name %s without HTTPS',
    (baseUrl) => {
      expect(() =>
        parseBridgeManagedSessionStore({ ...valid, baseUrl }),
      ).toThrow('must use HTTPS outside the loopback interface');
    },
  );

  it('refuses IPv4-mapped loopback without HTTPS', () => {
    // Deliberately outside the loopback allowlist (see the predicate's
    // comment): the mapped spelling canonicalizes to `[::ffff:7f00:1]` and
    // must use HTTPS, matching the CLI's isLoopbackBind.
    //
    // 日本語
    // 意図的にループバック許可リストの外に置いている（判定関数のコメント参照）。
    // IPv4 射影表記は `[::ffff:7f00:1]` に正規化され、HTTPS が必須となる。
    // これは CLI の isLoopbackBind と同じ扱い。
    expect(() =>
      parseBridgeManagedSessionStore({
        ...valid,
        baseUrl: 'http://[::ffff:127.0.0.1]:8080',
      }),
    ).toThrow('must use HTTPS outside the loopback interface');
  });

  // 【補足】制御文字を含む文字列と、バイト長上限（baseUrl は 2048）超過が拒否され、
  // エラーメッセージにどのフィールドかが含まれることを確認。
  it('rejects control characters and over-byte-limit string fields', () => {
    expect(() =>
      parseBridgeManagedSessionStore({ ...valid, tenantId: 'bad\x07tenant' }),
    ).toThrow('tenantId');
    expect(() =>
      parseBridgeManagedSessionStore({
        ...valid,
        baseUrl: `https://${'x'.repeat(2100)}`,
      }),
    ).toThrow('baseUrl');
  });

  // 【補足】任意項目 writerToken / allowInsecureHttp は、省略時は結果にキー自体が無く（undefined）、
  // 指定時はそのまま結果に引き継がれることを確認。
  it('round-trips the provisioned writer credential and insecure opt-in', () => {
    const parsed = parseBridgeManagedSessionStore(valid);
    expect(parsed.writerToken).toBeUndefined();
    expect(parsed.allowInsecureHttp).toBeUndefined();

    const provisioned = parseBridgeManagedSessionStore({
      ...valid,
      writerToken: `qwt1_${'a'.repeat(43)}`,
      allowInsecureHttp: true,
    });
    expect(provisioned.writerToken).toBe(`qwt1_${'a'.repeat(43)}`);
    expect(provisioned.allowInsecureHttp).toBe(true);
  });

  // 【補足】任意項目の型・形式違反（短すぎる/記号入りのトークン、数値、null、
  // 文字列の 'yes' 等）がそれぞれ専用のエラーメッセージで拒否されることを確認。
  it('rejects malformed optional credentials', () => {
    for (const writerToken of [
      'short',
      'has spaces and symbols!! padding',
      42,
      null,
    ]) {
      expect(() =>
        parseBridgeManagedSessionStore({ ...valid, writerToken }),
      ).toThrow(/writerToken is invalid/);
    }
    expect(() =>
      parseBridgeManagedSessionStore({
        ...valid,
        allowInsecureHttp: 'yes',
      }),
    ).toThrow(/allowInsecureHttp is invalid/);
    // On a plaintext non-loopback URL the flag is the only thing the
    // transport gate reads, so a mistyped opt-in must be diagnosed as
    // invalid rather than answered with the HTTPS remedy.
    // （ループバック以外の平文 URL ではトランスポート検査が読むのはこのフラグだけなので、
    // 型を間違えた同意フラグは「HTTPS を使え」という対処ではなく「不正な値」として報告されなければならない）
    for (const allowInsecureHttp of ['yes', 'true', 1, null]) {
      expect(() =>
        parseBridgeManagedSessionStore({
          ...valid,
          baseUrl: 'http://10.0.0.1:8080',
          allowInsecureHttp,
        }),
      ).toThrow(/allowInsecureHttp is invalid/);
    }
    expect(() =>
      parseBridgeManagedSessionStore({ ...valid, extraField: 1 }),
    ).toThrow(/unsupported field/);
  });

  // 【補足】同意フラグが無い、または false のときは「HTTPS を使え」という対処を示す
  // メッセージで拒否されることを確認（前のテストの「不正な値」と区別される）。
  it('reports the HTTPS remedy when the plaintext opt-in is absent or false', () => {
    for (const input of [
      { ...valid, baseUrl: 'http://10.0.0.1:8080' },
      { ...valid, baseUrl: 'http://10.0.0.1:8080', allowInsecureHttp: false },
    ]) {
      expect(() => parseBridgeManagedSessionStore(input)).toThrow(
        'must use HTTPS outside the loopback interface',
      );
    }
  });

  // 【補足】writerToken の長さ境界値テスト（最小-1 は拒否、最小・最大は受理、最大+1 は拒否）。
  // 上下限を core のフィクスチャから読むので、core の契約と bridge のパーサーがずれると失敗する。
  it('bounds writerToken length at the shared fixture limits', () => {
    const { minimumWriterTokenLength, maximumWriterTokenLength } =
      fixture.limits;
    expect(() =>
      parseBridgeManagedSessionStore({
        ...valid,
        writerToken: 'a'.repeat(minimumWriterTokenLength - 1),
      }),
    ).toThrow(/writerToken is invalid/);
    expect(
      parseBridgeManagedSessionStore({
        ...valid,
        writerToken: 'a'.repeat(minimumWriterTokenLength),
      }).writerToken,
    ).toHaveLength(minimumWriterTokenLength);
    expect(
      parseBridgeManagedSessionStore({
        ...valid,
        writerToken: 'a'.repeat(maximumWriterTokenLength),
      }).writerToken,
    ).toHaveLength(maximumWriterTokenLength);
    expect(() =>
      parseBridgeManagedSessionStore({
        ...valid,
        writerToken: 'a'.repeat(maximumWriterTokenLength + 1),
      }),
    ).toThrow(/writerToken is invalid/);
  });
});
