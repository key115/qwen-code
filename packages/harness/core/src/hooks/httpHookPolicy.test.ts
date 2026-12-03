/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  isHttpHookUrlAllowed,
  urlMatchesHttpHookPattern,
} from './httpHookPolicy.js';

// 【補足】このファイルの役割: httpHookPolicy.ts の URL 許可判定（HTTP フックの送信先 allowlist）の単体テスト。
// isHttpHookUrlAllowed() は hookRunner.ts の HTTP フック実行前に呼ばれ、許可されない URL への送信を止める。
// 判定が甘いと、プロジェクト設定に仕込まれたフックが会話内容やツール入力を任意の外部サーバーへ送れてしまうため、
// 「一致すべきもの」だけでなく「一致してはいけないもの」（別ホスト・別ポート・別パス）も重点的に確認している。
// モックは使わず、純粋関数に文字列を渡して戻り値（true/false）を見るだけのテスト。

describe('HTTP hook URL policy', () => {
  // 【補足】許可リスト未設定（undefined）は「制限なし＝全許可」、空配列 [] は「全拒否」と区別されることを確認。
  // 設定で `allowedHttpHookUrls: []` と明示したユーザーの意図（HTTP フックを一切使わせない）を守るため。
  it('treats undefined as unrestricted and an empty list as deny-all', () => {
    expect(isHttpHookUrlAllowed('https://hooks.example.com/a', undefined)).toBe(
      true,
    );
    expect(isHttpHookUrlAllowed('https://hooks.example.com/a', [])).toBe(false);
  });

  // 【補足】ホスト名（*.corp.example）・ポート（:*）・パス（/hooks/*）のそれぞれで `*` が効くことを確認。
  // ポートの `*` は URL として不正なので、実装側では `:0` に置き換えて解析する特別扱いがある。
  it('matches wildcard hosts, ports, and paths', () => {
    expect(
      urlMatchesHttpHookPattern(
        'https://audit.corp.example:8443/hooks/tool-use',
        'https://*.corp.example:*/hooks/*',
      ),
    ).toBe(true);
  });

  // 【補足】スキーム（`*://`）とクエリ値（project=*）のワイルドカードが効く一方、
  // ワイルドカードでない部分（kind=tool）は文字どおり一致が必要なことを確認する。
  it('matches a wildcard scheme and query value while keeping other query text literal', () => {
    const pattern = '*://hooks.example.com/events?project=*&kind=tool';
    expect(
      urlMatchesHttpHookPattern(
        'http://hooks.example.com/events?project=demo&kind=tool',
        pattern,
      ),
    ).toBe(true);
    expect(
      urlMatchesHttpHookPattern(
        'https://hooks.example.com/events?project=demo&kind=other',
        pattern,
      ),
    ).toBe(false);
  });

  // 【補足】回帰テスト。実装は `*` を一時的なマーカー文字列に置き換えてから URL 解析する。
  // 以前は固定文字列（qoderhttpwildcardplaceholder）をマーカーにしていたため、ホスト名に同じ文字列を含む
  // パターンが誤ってワイルドカード扱いになり得た。現在は呼び出しごとに randomUUID() でマーカーを作るので、
  // その文字列はただのリテラルとして扱われ、別ホスト（other.example.com）には一致しないことを確認する。
  it('matches a hostname containing the former marker literally', () => {
    const pattern = 'https://qoderhttpwildcardplaceholder.example.com/events/*';
    expect(
      urlMatchesHttpHookPattern(
        'https://qoderhttpwildcardplaceholder.example.com/events/tool',
        pattern,
      ),
    ).toBe(true);
    expect(
      urlMatchesHttpHookPattern(
        'https://other.example.com/events/tool',
        pattern,
      ),
    ).toBe(false);
  });

  // 【補足】ホスト名に `*` があっても、ポート指定のないパターンは既定ポート（https なら 443）のみに一致し、
  // :8443 のような別ポートには一致しないことを確認する（ワイルドカードの効き過ぎ防止）。
  it('does not let a hostname wildcard implicitly match every port', () => {
    expect(
      urlMatchesHttpHookPattern(
        'https://audit.corp.example:8443/hooks/tool-use',
        'https://*.corp.example/hooks/*',
      ),
    ).toBe(false);
  });

  // 【補足】DNS ではホスト名の大文字小文字は区別されず、末尾ドット付き（AUDIT.CORP.EXAMPLE.）も同じホストを指す。
  // その表記ゆれで許可判定がすり抜けたり、逆に正当な URL が拒否されたりしないことを確認する。
  it('matches hostnames case-insensitively and ignores a trailing FQDN dot', () => {
    expect(
      urlMatchesHttpHookPattern(
        'https://AUDIT.CORP.EXAMPLE./hooks',
        'https://audit.corp.example/hooks',
      ),
    ).toBe(true);
  });

  // 【補足】パスを含まないオリジンだけのパターン（https://hooks.example.com）は、そのオリジン配下の全パスを許可する。
  it('treats an origin-only pattern as allowing all paths on that origin', () => {
    expect(
      urlMatchesHttpHookPattern(
        'https://hooks.example.com/hooks/pre-tool',
        'https://hooks.example.com',
      ),
    ).toBe(true);
  });

  // 【補足】否定ケースの網羅: プロトコル違い（http と https）、ホスト違い、パス違いのいずれも不一致になること。
  // 特に http へのダウングレードや似た別ホストへの送信を許さないことはセキュリティ上重要。
  it('does not match a different protocol, host, or path', () => {
    expect(
      urlMatchesHttpHookPattern(
        'http://hooks.example.com/private',
        'https://hooks.example.com/hooks/*',
      ),
    ).toBe(false);
    expect(
      urlMatchesHttpHookPattern(
        'https://evil.example.com/hooks/a',
        'https://hooks.example.com/hooks/*',
      ),
    ).toBe(false);
    expect(
      urlMatchesHttpHookPattern(
        'https://hooks.example.com/private',
        'https://hooks.example.com/hooks/*',
      ),
    ).toBe(false);
  });
});
