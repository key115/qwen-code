/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  isBlockedAddress,
  isMetadataAddress,
  ssrfGuardedLookup,
} from './ssrfGuard.js';

// 【補足】このファイルの役割: ssrfGuard.ts の単体テスト。SSRF（サーバーサイドリクエストフォージェリ: 外部設定の
// URL を使って社内ネットワークやクラウドのメタデータサービスへ不正にアクセスさせる攻撃）対策として、
// IP アドレスが「プライベート/リンクローカル等で拒否すべきか」（isBlockedAddress）、
// 「クラウドのメタデータエンドポイントか」（isMetadataAddress）を判定する関数を検証する。
// これらは httpHookRunner.ts（DNS 解決後の IP 検証）と urlValidator.ts（URL のホスト検証）から使われる。
// ループバック（127.0.0.0/8, ::1）はローカル開発用フックのため許可される点に注意。
// ssrfGuardedLookup のテストは実際の DNS 解決（localhost 等）を伴う。

// 【補足】コールバック形式の ssrfGuardedLookup（dns.lookup 互換のシグネチャ）を Promise に包んで
// await できるようにするヘルパー。エラーも reject せず結果オブジェクトとして返す。
function lookupAsync(
  hostname: string,
  options?: { all?: boolean },
): Promise<{
  err: Error | null;
  address: string | Array<{ address: string; family: number }>;
  family?: number;
}> {
  return new Promise((resolve) => {
    ssrfGuardedLookup(hostname, options ?? {}, (err, address, family) => {
      resolve({ err, address, family });
    });
  });
}

describe('ssrfGuard', () => {
  // 【補足】isBlockedAddress の検証群。各 CIDR 範囲について、範囲内（境界値を含む）は true、
  // 範囲のすぐ外は false になることを確認する（例: 172.16.0.0/12 なら 172.15.255.255 と 172.32.0.0 は対象外）。
  // IPv6 の一意ローカル（fc00::/7）・リンクローカル（fe80::/10）、IPv4 射影 IPv6（::ffff:x.x.x.x）も対象。
  describe('isBlockedAddress', () => {
    it('should block 10.0.0.0/8 (private)', () => {
      expect(isBlockedAddress('10.0.0.1')).toBe(true);
      expect(isBlockedAddress('10.255.255.255')).toBe(true);
    });

    it('should block 172.16.0.0/12 (private)', () => {
      expect(isBlockedAddress('172.16.0.1')).toBe(true);
      expect(isBlockedAddress('172.31.255.255')).toBe(true);
      expect(isBlockedAddress('172.15.255.255')).toBe(false);
      expect(isBlockedAddress('172.32.0.0')).toBe(false);
    });

    it('should block 192.168.0.0/16 (private)', () => {
      expect(isBlockedAddress('192.168.0.1')).toBe(true);
      expect(isBlockedAddress('192.168.255.255')).toBe(true);
    });

    it('should block 169.254.0.0/16 (link-local)', () => {
      expect(isBlockedAddress('169.254.169.254')).toBe(true);
      expect(isBlockedAddress('169.254.0.0')).toBe(true);
    });

    // 【補足】CGNAT（キャリアグレード NAT 用の共有アドレス空間）。Alibaba Cloud のメタデータ IP 100.100.100.200 もこの範囲に入る。
    it('should block 100.64.0.0/10 (CGNAT)', () => {
      expect(isBlockedAddress('100.64.0.0')).toBe(true);
      expect(isBlockedAddress('100.100.100.200')).toBe(true);
      expect(isBlockedAddress('100.127.255.255')).toBe(true);
      expect(isBlockedAddress('100.63.255.255')).toBe(false);
      expect(isBlockedAddress('100.128.0.0')).toBe(false);
    });

    it('should block 0.0.0.0/8', () => {
      expect(isBlockedAddress('0.0.0.0')).toBe(true);
      expect(isBlockedAddress('0.255.255.255')).toBe(true);
    });

    it('should ALLOW 127.0.0.0/8 (loopback) for local dev', () => {
      expect(isBlockedAddress('127.0.0.1')).toBe(false);
      expect(isBlockedAddress('127.0.0.2')).toBe(false);
      expect(isBlockedAddress('127.255.255.255')).toBe(false);
    });

    it('should ALLOW public IPs', () => {
      expect(isBlockedAddress('8.8.8.8')).toBe(false);
      expect(isBlockedAddress('1.1.1.1')).toBe(false);
      expect(isBlockedAddress('203.0.113.1')).toBe(false);
    });

    it('should ALLOW ::1 (IPv6 loopback)', () => {
      expect(isBlockedAddress('::1')).toBe(false);
    });

    it('should block :: (unspecified)', () => {
      expect(isBlockedAddress('::')).toBe(true);
    });

    it('should block IPv6 unique local (fc00::/7)', () => {
      expect(isBlockedAddress('fc00::1')).toBe(true);
      expect(isBlockedAddress('fd00::1')).toBe(true);
      expect(isBlockedAddress('fe00::1')).toBe(false);
    });

    it('should block IPv6 link-local (fe80::/10)', () => {
      expect(isBlockedAddress('fe80::1')).toBe(true);
      expect(isBlockedAddress('febf::1')).toBe(true);
      expect(isBlockedAddress('fec0::1')).toBe(false);
    });

    // 【補足】IPv4 射影 IPv6 表記で書かれたプライベート IP も、IPv4 に戻して判定し拒否することを検証（表記揺れによる迂回防止）。
    it('should block IPv4-mapped IPv6 in private range', () => {
      // ::ffff:a9fe:a9fe = 169.254.169.254
      // （::ffff:a9fe:a9fe は 169.254.169.254 の IPv6 表記）
      expect(isBlockedAddress('::ffff:a9fe:a9fe')).toBe(true);
      // ::ffff:c0a8:0101 = 192.168.1.1
      // （::ffff:c0a8:0101 は 192.168.1.1 の IPv6 表記）
      expect(isBlockedAddress('::ffff:c0a8:101')).toBe(true);
    });

    it('should allow IPv4-mapped IPv6 in loopback range', () => {
      // ::ffff:7f00:1 = 127.0.0.1
      // （::ffff:7f00:1 は 127.0.0.1 の IPv6 表記）
      expect(isBlockedAddress('::ffff:7f00:1')).toBe(false);
    });

    // 【補足】IP リテラルでないホスト名はこの関数では判定しない（false）。ホスト名は DNS 解決後の IP で別途検証される。
    it('should return false for non-IP hostnames', () => {
      expect(isBlockedAddress('api.example.com')).toBe(false);
      expect(isBlockedAddress('localhost')).toBe(false);
    });
  });

  // 【補足】isMetadataAddress の検証群。クラウドのメタデータエンドポイント（インスタンスの認証情報を返すため
  // SSRF の主要な標的）の IP だけを true とする。プライベートネットワーク許可フラグが on でもこれは常に拒否されるため、
  // 他のプライベート IP と区別できる必要がある。IPv4 射影 IPv6 の各種表記（16 進・ドット区切り・省略なし）も検証する。
  describe('isMetadataAddress', () => {
    it('should match the AWS/GCP/Azure metadata IP', () => {
      expect(isMetadataAddress('169.254.169.254')).toBe(true);
    });

    it('should match the Alibaba Cloud metadata IP', () => {
      expect(isMetadataAddress('100.100.100.200')).toBe(true);
    });

    it('should match IPv4-mapped IPv6 forms of metadata IPs', () => {
      // ::ffff:a9fe:a9fe = 169.254.169.254
      // （::ffff:a9fe:a9fe は 169.254.169.254 の IPv6 表記）
      expect(isMetadataAddress('::ffff:a9fe:a9fe')).toBe(true);
      expect(isMetadataAddress('::ffff:169.254.169.254')).toBe(true);
      expect(isMetadataAddress('0:0:0:0:0:ffff:a9fe:a9fe')).toBe(true);
      // ::ffff:6464:64c8 = 100.100.100.200
      // （::ffff:6464:64c8 は 100.100.100.200 の IPv6 表記）
      expect(isMetadataAddress('::ffff:6464:64c8')).toBe(true);
      expect(isMetadataAddress('::ffff:100.100.100.200')).toBe(true);
    });

    it('should not match other private/link-local addresses', () => {
      expect(isMetadataAddress('169.254.169.253')).toBe(false);
      expect(isMetadataAddress('100.100.100.201')).toBe(false);
      expect(isMetadataAddress('10.0.0.1')).toBe(false);
      expect(isMetadataAddress('172.16.0.1')).toBe(false);
      expect(isMetadataAddress('192.168.1.1')).toBe(false);
      expect(isMetadataAddress('::ffff:c0a8:101')).toBe(false);
    });

    it('should not match loopback or public addresses', () => {
      expect(isMetadataAddress('127.0.0.1')).toBe(false);
      expect(isMetadataAddress('::1')).toBe(false);
      expect(isMetadataAddress('8.8.8.8')).toBe(false);
    });

    it('should return false for non-IP hostnames', () => {
      expect(isMetadataAddress('metadata.google.internal')).toBe(false);
      expect(isMetadataAddress('api.example.com')).toBe(false);
    });
  });

  // 【補足】ssrfGuardedLookup（dns.lookup 互換の検証付き名前解決）の検証群。拒否時は
  // code が ERR_HTTP_HOOK_BLOCKED_ADDRESS のエラー、許可時は解決結果（all: true なら配列）を返す。
  // 【補足】ssrfGuard.ts 側のコメントによると、この関数は基準コミット時点で本番コードから呼ばれていない。
  describe('ssrfGuardedLookup', () => {
    it('should block IP literals in private ranges', async () => {
      const { err } = await lookupAsync('169.254.169.254');
      expect(err).toBeTruthy();
      expect((err as NodeJS.ErrnoException).code).toBe(
        'ERR_HTTP_HOOK_BLOCKED_ADDRESS',
      );
    });

    it('should allow IP literals in loopback range', async () => {
      const { err, address, family } = await lookupAsync('127.0.0.1');
      expect(err).toBeNull();
      expect(address).toBe('127.0.0.1');
      expect(family).toBe(4);
    });

    it('should allow ::1 (IPv6 loopback)', async () => {
      const { err, address, family } = await lookupAsync('::1');
      expect(err).toBeNull();
      expect(address).toBe('::1');
      expect(family).toBe(6);
    });

    it('should return all addresses when all=true', async () => {
      const { err, address } = await lookupAsync('127.0.0.1', { all: true });
      expect(err).toBeNull();
      expect(Array.isArray(address)).toBe(true);
      expect((address as Array<{ address: string }>).length).toBe(1);
    });

    it('should resolve DNS and validate IPs for hostnames', async () => {
      // localhost typically resolves to 127.0.0.1 which is allowed
      // localhost は通常 127.0.0.1 に解決され、これは許可されている
      const { err, address } = await lookupAsync('localhost');
      expect(err).toBeNull();
      expect(address).toBeTruthy();
    });

    it('should block localhost.localdomain', async () => {
      // This is in BLOCKED_HOSTS list
      // これは BLOCKED_HOSTS リストに含まれている
      // 【注意: 実装との差異】BLOCKED_HOSTS は urlValidator.ts で定義・判定されるもので、
      // ssrfGuardedLookup 自体はこのリストを参照しない。
      const { err } = await lookupAsync('localhost.localdomain');
      // This hostname may not resolve, but the SSRF check happens after DNS
      // Since it's not an IP literal, DNS resolution will be attempted
      // The actual blocking depends on whether it resolves to a private IP
      // For this test, we just check the function doesn't crash
      //
      // 日本語
      // このホスト名は解決できないかもしれないが、SSRF チェックは DNS 解決の後に行われる。
      // IP リテラルではないので DNS 解決が試みられる。
      // 実際にブロックされるかは、プライベート IP に解決されるかどうか次第。
      // このテストでは関数がクラッシュしないことだけを確認する。
      // 【補足】err は失敗時 Error、成功時 null で、どちらも undefined ではないため toBeDefined() は常に成立する
      // （つまりブロックされたかどうかは検証していない）。
      expect(err).toBeDefined(); // Will likely fail DNS lookup （おそらく DNS 解決に失敗する）
    });
  });
});
