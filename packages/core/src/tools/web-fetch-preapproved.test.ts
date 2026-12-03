/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: web-fetch-preapproved.ts の「厳選ドキュメントサイト」判定の単体テスト。
// 注意: この一覧は権限付与ではない（web_fetch は常にユーザーの承認を求める）。一覧に一致し、かつ応答が
// text/markdown の場合だけ、要約用のサイドクエリ（別の LLM 呼び出し）を省略して本文をそのまま返す、という
// 内容の最適化に使われる。packages/core/src/tools/web-fetch.ts が isPreapprovedUrl() でリダイレクト後の
// 最終 URL を判定する。
// ここではホスト名の一致規則（大文字小文字・サブドメイン・www の扱い）、パス接頭辞の境界、
// http（平文）を決して対象にしないことなど、対象範囲が意図せず広がらないことを重点的に確認する。
import { describe, it, expect } from 'vitest';
import {
  isPreapprovedHost,
  isPreapprovedUrl,
} from './web-fetch-preapproved.js';

// 【補足】isPreapprovedHost(hostname, pathname): 解析済みのホスト名とパスで厳選リスト（PREAPPROVED_HOSTS、名前は preapproved だが権限付与ではない）と照合する。
describe('isPreapprovedHost', () => {
  it('matches hostname-only entries on any path', () => {
    expect(isPreapprovedHost('docs.python.org', '/3/library/json.html')).toBe(
      true,
    );
    expect(isPreapprovedHost('developer.mozilla.org', '/')).toBe(true);
  });

  it('is case-insensitive on hostname', () => {
    expect(isPreapprovedHost('Docs.Python.org', '/x')).toBe(true);
  });

  // 【補足】登録ホストのサブドメインは一致させない。'evil.docs.python.org' のような偽装を防ぐため。
  it('does not match subdomains of listed hosts', () => {
    expect(isPreapprovedHost('evil.docs.python.org', '/')).toBe(false);
  });

  // 【補足】apex（www 無しのドメイン）と www 付きを同じサイトとして双方向に扱う。
  it('treats www and apex as the same site, in both directions', () => {
    // Apex entries whose sites 301 to www (cypress.io, selenium.dev)…
    // apex で登録されていて、サイト側が www へ 301 リダイレクトするもの（cypress.io、selenium.dev）…
    expect(isPreapprovedHost('www.cypress.io', '/app')).toBe(true);
    expect(isPreapprovedHost('www.selenium.dev', '/documentation')).toBe(true);
    // …and www entries whose apex serves the same site.
    // …と、www で登録されていて apex でも同じサイトが提供されるもの。
    expect(isPreapprovedHost('php.net', '/manual/en/')).toBe(true);
    expect(isPreapprovedHost('www.php.net', '/manual/en/')).toBe(true);
  });

  // 【補足】www の同一視はあくまで「www.」接頭辞だけ。'wwwx.' や似た別ドメインまで一致させないことを確認する。
  it('www-equivalence does not loosen matching otherwise', () => {
    expect(isPreapprovedHost('wwwx.cypress.io', '/')).toBe(false);
    expect(isPreapprovedHost('www.evil-cypress.io', '/')).toBe(false);
    expect(isPreapprovedHost('www.example.com', '/')).toBe(false);
  });

  it('does not match unknown hosts', () => {
    expect(isPreapprovedHost('example.com', '/')).toBe(false);
  });

  // 【補足】github.com のようにパス単位で登録されたエントリ（/QwenLM 配下のみ）は、その接頭辞の中だけ一致する。
  it('matches path-scoped entries only within the path prefix', () => {
    expect(isPreapprovedHost('github.com', '/QwenLM')).toBe(true);
    expect(isPreapprovedHost('github.com', '/QwenLM/qwen-code')).toBe(true);
    expect(isPreapprovedHost('github.com', '/other-org/repo')).toBe(false);
  });

  // 【補足】接頭辞は「パスの区切り（/）単位」で比較する。単純な startsWith だと '/QwenLM-evil' まで一致してしまうため。
  it('enforces path segment boundaries', () => {
    expect(isPreapprovedHost('github.com', '/QwenLM-evil/malware')).toBe(false);
  });

  it('matches path prefixes case-insensitively', () => {
    // GitHub owner names are case-insensitive and unique regardless of case,
    // so /qwenlm/... is the same owner as the /QwenLM entry.
    // GitHub のオーナー名は大文字小文字を区別せず、大文字小文字に関係なく一意なので、
    // /qwenlm/... は /QwenLM エントリと同じオーナーである。
    expect(isPreapprovedHost('github.com', '/qwenlm/qwen-code')).toBe(true);
    expect(isPreapprovedHost('github.com', '/QWENLM/qwen-code')).toBe(true);
    expect(isPreapprovedHost('github.com', '/qwenlm-evil/malware')).toBe(false);
  });
});

// 【補足】isPreapprovedUrl(url): URL 文字列を解析してから isPreapprovedHost に委譲する。
describe('isPreapprovedUrl', () => {
  it('parses URLs and delegates to host matching', () => {
    expect(isPreapprovedUrl('https://react.dev/learn')).toBe(true);
    expect(isPreapprovedUrl('https://example.com/learn')).toBe(false);
  });

  it('accepts the www canonicalization target of an apex entry', () => {
    // The redirect-scope callback runs on redirect targets: cypress.io
    // 301s to www.cypress.io, which must stay in scope.
    // リダイレクト範囲を判定するコールバックはリダイレクト先に対して実行される: cypress.io は
    // www.cypress.io へ 301 リダイレクトするので、そこも対象範囲に含まれていなければならない。
    expect(isPreapprovedUrl('https://www.cypress.io/app')).toBe(true);
  });

  // 【補足】http（暗号化されない平文通信）は、ホストが登録済みでも決して対象にしない（要約省略の対象外）。
  // 通信経路で中身を改ざんされうるため。
  it('never preapproves plaintext http', () => {
    expect(isPreapprovedUrl('http://react.dev/learn')).toBe(false);
    expect(isPreapprovedUrl('http://react.dev:8080/learn')).toBe(false);
  });

  // 【補足】URL として解析できない文字列は例外を投げず false を返す。
  it('returns false for unparseable input', () => {
    expect(isPreapprovedUrl('not a url')).toBe(false);
  });
});
