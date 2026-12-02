/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { REDACTED_URL_CREDENTIAL, redactUrlCredentials } from './redaction.js';

// 【補足】このファイルの役割: redaction.ts の redactUrlCredentials()（拡張機能ソース文字列から
// URL の userinfo 認証情報とアップロード識別トークンを伏せ字にする関数）の単体テスト。
// この関数は extensionManager.ts / marketplace.ts / npm.ts のエラーメッセージ生成や
// telemetry/session-tracing.ts のスパン文字列で使われ、トークン漏洩を防ぐ最後の砦になる。
// そのため「伏せるべきものを確実に伏せる」ケースと「伏せてはいけないものを壊さない」ケースの両方を検証している。

describe('redactUrlCredentials', () => {
  // 【補足】基本形: `user:token@` 形式の userinfo 全体が伏せ字に置き換わることを確認する。
  it('redacts username and password from HTTPS URLs', () => {
    expect(
      redactUrlCredentials('https://user:token@example.com/org/repo.git'),
    ).toBe(`https://${REDACTED_URL_CREDENTIAL}@example.com/org/repo.git`);
  });

  // 【補足】GitHub の PAT のようにトークンだけを userinfo に置く形式（`ghp_xxx@`）も伏せられることを確認する。
  it('redacts token-only URL credentials', () => {
    expect(
      redactUrlCredentials('https://ghp_token@github.com/owner/repo'),
    ).toBe(`https://${REDACTED_URL_CREDENTIAL}@github.com/owner/repo`);
  });

  // 【補足】以下 3 件は、エンコードされていない `#` `@` `?` がパスワード部分に含まれていても
  // （URL パーサーなら fragment / query として誤解釈する文字）、認証情報が途中で切れて一部漏れないことを確認する。
  // 正規表現ベースで `scheme://` 直後から最後の `@` までをまとめて置換しているため成立する。
  it('redacts raw hash characters echoed in URL credentials', () => {
    expect(
      redactUrlCredentials('https://user:pass#word@example.com/org/repo.git'),
    ).toBe(`https://${REDACTED_URL_CREDENTIAL}@example.com/org/repo.git`);
  });

  it('redacts unencoded at signs inside echoed URL credentials', () => {
    expect(
      redactUrlCredentials('https://email@gmail.com:tok@example.com/repo'),
    ).toBe(`https://${REDACTED_URL_CREDENTIAL}@example.com/repo`);
  });

  it('redacts unencoded question marks inside echoed URL credentials', () => {
    expect(redactUrlCredentials('https://user:gh?token@example.com/repo')).toBe(
      `https://${REDACTED_URL_CREDENTIAL}@example.com/repo`,
    );
  });

  // 【補足】パーセントエンコード済み（%40 = @, %3F = ?）の認証情報もそのまま伏せられることを確認する。
  it('redacts percent-encoded URL credentials', () => {
    expect(
      redactUrlCredentials('https://user%40mail:tok%3Fen@example.com/repo'),
    ).toBe(`https://${REDACTED_URL_CREDENTIAL}@example.com/repo`);
  });

  // 【補足】パスが始まった後の `@`（npm のスコープ名 `@scope/package` など）は認証情報ではないので
  // 置換しないこと（誤検出の防止）を確認する。
  it('does not redact at signs after the URL path starts', () => {
    const source = 'https://example.com/path/@scope/package';
    expect(redactUrlCredentials(source)).toBe(source);
  });

  // 【補足】https 以外の任意スキーム（例: sso://）でも認証情報が伏せられることを確認する。
  it('redacts custom URL schemes used by extension sources', () => {
    expect(redactUrlCredentials('sso://user:token@example.com/org/repo')).toBe(
      `sso://${REDACTED_URL_CREDENTIAL}@example.com/org/repo`,
    );
  });

  // 【補足】git のエラー出力のように、文章の途中に埋め込まれた URL も検出して伏せることを確認する
  // （エラーメッセージをそのまま UI やログに出す箇所があるため）。
  it('redacts credentialed URLs embedded in diagnostic messages', () => {
    expect(
      redactUrlCredentials(
        'fatal: authentication failed for https://user:token@example.com/repo',
      ),
    ).toBe(
      `fatal: authentication failed for https://${REDACTED_URL_CREDENTIAL}@example.com/repo`,
    );
  });

  // 【補足】アップロード由来のソース `upload:v1:<UUID>:<ファイル名>` から UUID 部分（識別トークン）を除き、
  // `upload:<ファイル名>` にすることを確認する。ファイル名中の非 ASCII 文字や `?#` は保持される。
  it('redacts upload identity tokens from sources and messages', () => {
    expect(
      redactUrlCredentials(
        'upload:v1:550e8400-e29b-41d4-a716-446655440000:扩展?#.zip',
      ),
    ).toBe('upload:扩展?#.zip');
    expect(
      redactUrlCredentials(
        'untrusted folder at upload:v1:550e8400-e29b-41d4-a716-446655440000:demo.zip',
      ),
    ).toBe('untrusted folder at upload:demo.zip');
  });

  // 【補足】ファイル名自体に `upload:v1:` に似た文字列が含まれていても、ID 部分は 16 進とハイフンのみに一致するため
  // ファイル名側（`backup-upload:v1:tok:...`）は壊されないことを確認する。
  it('keeps upload-like filename content intact when redacting', () => {
    expect(
      redactUrlCredentials(
        'upload:v1:550e8400-e29b-41d4-a716-446655440000:backup-upload:v1:tok:data.zip',
      ),
    ).toBe('upload:backup-upload:v1:tok:data.zip');
  });

  // 【補足】認証情報を含まない URL は一切変更されないこと。
  it('does not modify URLs without credentials', () => {
    const source = 'https://github.com/owner/repo';
    expect(redactUrlCredentials(source)).toBe(source);
  });

  // 【補足】`owner/repo` のような URL でない文字列や不完全な URL でも例外を投げずにそのまま返すこと
  // （new URL() を使わず正規表現で処理しているため、パース失敗が起きない）。
  it('does not throw for malformed or non-URL sources', () => {
    expect(redactUrlCredentials('owner/repo')).toBe('owner/repo');
    expect(redactUrlCredentials('https://')).toBe('https://');
  });
});
