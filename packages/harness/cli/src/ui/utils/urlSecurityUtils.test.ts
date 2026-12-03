/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: urlSecurityUtils.ts の単体テスト。
// 国際化ドメイン名（IDN）には、ラテン文字の 'e' とそっくりなキリル文字の 'е' を使った
// 偽装ドメイン（ホモグラフ攻撃）がありうる。ツールの承認ダイアログ（components/messages/ToolConfirmationMessage.tsx）
// で URL を表示する際、Unicode 表記と Punycode 表記（xn--... の ASCII 表記）を並べて警告するために使われる。

import { describe, it, expect } from 'vitest';
import { getDeceptiveUrlDetails, toUnicodeUrl } from './urlSecurityUtils.js';

describe('urlSecurityUtils', () => {
  // 【補足】toUnicodeUrl(): Punycode のホスト名を人が読める Unicode 表記に戻す。ホスト名部分だけを変換し、
  // 認証情報・ポート・パス・クエリ・ハッシュはそのまま残すこと。パースできない文字列は元のまま返す。
  describe('toUnicodeUrl', () => {
    it('should convert a Punycode URL string to its Unicode version', () => {
      expect(toUnicodeUrl('https://xn--tst-qla.com/')).toBe(
        'https://täst.com/',
      );
    });

    it('should convert a URL object to its Unicode version', () => {
      const urlObj = new URL('https://xn--tst-qla.com/path');
      expect(toUnicodeUrl(urlObj)).toBe('https://täst.com/path');
    });

    it('should handle complex URLs with credentials and ports', () => {
      const complexUrl = 'https://user:pass@xn--tst-qla.com:8080/path?q=1#hash';
      expect(toUnicodeUrl(complexUrl)).toBe(
        'https://user:pass@täst.com:8080/path?q=1#hash',
      );
    });

    // 【補足】単純な文字列置換で実装すると、パス中に同じ文字列があった場合にそこまで変換してしまう。それを防げているかの確認。
    it('should correctly reconstruct the URL even if the hostname appears in the path', () => {
      const urlWithHostnameInPath =
        'https://xn--tst-qla.com/some/path/xn--tst-qla.com/index.html';
      expect(toUnicodeUrl(urlWithHostnameInPath)).toBe(
        'https://täst.com/some/path/xn--tst-qla.com/index.html',
      );
    });

    it('should return the original string if URL parsing fails', () => {
      expect(toUnicodeUrl('not a url')).toBe('not a url');
    });

    it('should return the original string for already safe URLs', () => {
      expect(toUnicodeUrl('https://google.com/')).toBe('https://google.com/');
    });
  });

  // 【補足】getDeceptiveUrlDetails(): ホスト名に非 ASCII 文字が含まれる（＝偽装の可能性がある）URL なら、
  // 表示用の Unicode 版（originalUrl）と Punycode 版（punycodeUrl）を返し、安全な URL なら null を返す。
  describe('getDeceptiveUrlDetails', () => {
    // 【補足】'еxample.com' の先頭はキリル文字の 'е'（見た目は example.com と同じ）。
    it('should return full details for a deceptive URL', () => {
      const details = getDeceptiveUrlDetails('https://еxample.com');
      expect(details).not.toBeNull();
      expect(details?.originalUrl).toBe('https://еxample.com/');
      expect(details?.punycodeUrl).toBe('https://xn--xample-2of.com/');
    });

    it('should return null for safe URLs', () => {
      expect(getDeceptiveUrlDetails('https://google.com')).toBeNull();
    });

    // 【補足】最初から xn-- 形式で渡された場合も、Unicode に戻すと非 ASCII を含むので警告対象とすること。
    it('should handle already Punycoded hostnames', () => {
      const details = getDeceptiveUrlDetails('https://xn--tst-qla.com');
      expect(details).not.toBeNull();
      expect(details?.originalUrl).toBe('https://täst.com/');
    });
  });
});
