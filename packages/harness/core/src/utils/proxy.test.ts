/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: proxy.ts のプロキシ URL ユーティリティの単体テスト。
// normalizeProxyUrl() は設定/環境変数で与えられたプロキシ URL を検証・正規化し、未対応なら例外を投げる。
// normalizeProxyUrlIfSupported() は例外を投げず undefined を返す「ソフト版」。
// redactProxyUrl() はログ出力用に認証情報（ユーザー名・パスワード）を伏せ字にする。
import { describe, expect, it } from 'vitest';
import {
  normalizeProxyUrl,
  normalizeProxyUrlIfSupported,
  redactProxyUrl,
} from './proxy.js';

describe('normalizeProxyUrl', () => {
  it('preserves supported proxy URLs', () => {
    // 【補足】http / https / socks / socks5 はそのまま受け付けることを検証する。
    expect(normalizeProxyUrl('http://127.0.0.1:7890')).toBe(
      'http://127.0.0.1:7890',
    );
    expect(normalizeProxyUrl('https://proxy.example.com')).toBe(
      'https://proxy.example.com',
    );
    expect(normalizeProxyUrl('socks://127.0.0.1:1080')).toBe(
      // 【補足】socks5h（DNS 解決もプロキシ側で行う SOCKS5）は、HTTP クライアント undici の ProxyAgent が
      // 受け付けないため socks5 に読み替えることを検証する。スキームの大文字小文字も無視する。
      'socks://127.0.0.1:1080',
    );
    expect(normalizeProxyUrl('socks5://127.0.0.1:1080')).toBe(
      'socks5://127.0.0.1:1080',
    );
  });

  it('normalizes socks5h to socks5 for undici ProxyAgent compatibility', () => {
    expect(normalizeProxyUrl('socks5h://127.0.0.1:1080')).toBe(
      // 【補足】前後の空白（環境変数のコピペ由来など）を除去してから検証すること。
      'socks5://127.0.0.1:1080',
    );
    expect(normalizeProxyUrl('SOCKS5H://user:pass@proxy.example.com:1080')).toBe(
      'socks5://user:pass@proxy.example.com:1080',
    );
  });
// 【補足】socks4 など未対応のプロトコルは 'proxy must use ...' のエラーで拒否すること。

  it('trims whitespace before validation', () => {
    expect(normalizeProxyUrl('  socks5h://127.0.0.1:1080  ')).toBe(
      'socks5://127.0.0.1:1080',
    );
  });
// 【補足】ソフト版は未対応プロトコル・不正な URL・undefined のいずれでも例外を投げず undefined を返すこと。

  it('rejects unsupported proxy protocols', () => {
    expect(() => normalizeProxyUrl('socks4://127.0.0.1:1080')).toThrow(
      'proxy must use',
    );
  });
// 【補足】ソフト版でも socks5h → socks5 の正規化が行われること。

  it('returns undefined when soft-normalizing unsupported proxy URLs', () => {
    expect(normalizeProxyUrlIfSupported('socks4://127.0.0.1:1080')).toBeUndefined();
    expect(normalizeProxyUrlIfSupported('not a url')).toBeUndefined();
    expect(normalizeProxyUrlIfSupported(undefined)).toBeUndefined();
  });
// 【補足】ログに資格情報（credential）が漏れないよう、ホスト:ポートは残しつつユーザー名・パスワードを消すこと（セキュリティ上重要）。

  it('normalizes socks5h when soft-normalizing supported proxy URLs', () => {
    expect(normalizeProxyUrlIfSupported('socks5h://127.0.0.1:1080')).toBe(
      'socks5://127.0.0.1:1080',
    );
  });

  it('redacts proxy credentials for logs', () => {
    const redacted = redactProxyUrl(
      'http://sensitive-user:sensitive-password@proxy.example.com:8080',
    );
    expect(redacted).toContain('proxy.example.com:8080');
    expect(redacted).not.toContain('sensitive-user');
    expect(redacted).not.toContain('sensitive-password');
  });
});
