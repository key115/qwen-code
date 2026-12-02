/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isIPv4, isIPv6 } from 'net';
import { isBlockedAddress, isMetadataAddress } from './ssrfGuard.js';
import { createDebugLogger } from '../utils/debugLogger.js';

// 【補足】このファイルの役割: HTTP フック（HttpHookConfig）の送信先 URL を検証する。
// 2 段階の検査を行う:
//   (1) isBlocked(): SSRF（Server-Side Request Forgery: サーバーに内部ネットワークへ要求させる攻撃）対策として、
//       クラウドのメタデータエンドポイントやプライベート IP を拒否する。
//   (2) isAllowed(): 設定の許可パターン（ワイルドカード * 対応）に一致するかを確認する。
// 呼び出し元: hooks/httpHookRunner.ts の HttpHookRunner（コンストラクタで生成し、execute 時に validate() を呼ぶ）。
// ここは URL 文字列の静的検査のみで、DNS 解決後の IP の検査は httpHookRunner.ts の validateResolvedHost() が担う。

const debugLogger = createDebugLogger('URL_VALIDATOR');

/**
 * Hostnames that should be blocked for SSRF protection
 * Note: 'localhost' is intentionally ALLOWED for local dev hooks (matches Claude Code behavior)
 *
 * 日本語
 * SSRF 対策としてブロックすべきホスト名。
 * 注意: ローカル開発用のフックのため、'localhost' は意図的に許可している（Claude Code の挙動に合わせている）。
 */
const BLOCKED_HOSTS = [
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal', // GCP metadata （GCP のメタデータサーバー）
  '169.254.169.254', // Cloud metadata (AWS, GCP, Azure) （クラウドのメタデータ。AWS・GCP・Azure 共通）
  'metadata.azure.internal', // Azure metadata （Azure のメタデータサーバー）
];

/**
 * URL validator for HTTP hooks with whitelist and SSRF protection.
 *
 * SSRF protection uses the authoritative ssrfGuard.ts module for IP blocking.
 * This module focuses on URL whitelist validation and hostname blocklist.
 *
 * 日本語
 * 許可リスト（whitelist）と SSRF 対策を備えた、HTTP フック用の URL 検証器。
 *
 * IP アドレスのブロックには、正式な実装である ssrfGuard.ts モジュールを使う。
 * このモジュールは URL の許可リスト検証とホスト名のブロックリストに専念する。
 */
export class UrlValidator {
  private readonly allowedPatterns: string[];
  private readonly compiledPatterns: RegExp[];
  private readonly allowPrivateNetworkHosts: boolean;

  /**
   * Create a new URL validator
   *
   * 日本語
   * 新しい URL 検証器を作る。許可パターンはここで一度だけ正規表現にコンパイルしておく（検証のたびに作らない）。
   * @param allowedPatterns - Array of allowed URL patterns (supports * wildcard) （許可する URL パターンの配列。* ワイルドカード対応）
   * @param allowPrivateNetworkHosts - When true, skip the private/link-local
   *   IP-range check (the metadata endpoint checks — BLOCKED_HOSTS and the
   *   metadata IPs — still apply). Only enable from trusted settings scopes.
   *   （true ならプライベート/リンクローカル IP 範囲の検査を省く。メタデータエンドポイントの検査
   *   — BLOCKED_HOSTS とメタデータ IP — は引き続き適用される。信頼された設定スコープからのみ有効にすること）
   */
  constructor(
    allowedPatterns: string[] = [],
    allowPrivateNetworkHosts: boolean = false,
  ) {
    this.allowedPatterns = allowedPatterns;
    this.allowPrivateNetworkHosts = allowPrivateNetworkHosts;
    this.compiledPatterns = allowedPatterns.map((pattern) =>
      this.compilePattern(pattern),
    );
  }

  /**
   * Compile a URL pattern with wildcards into a RegExp.
   * Supports both pre-escaped patterns (e.g., 'https://api\\.example\\.com/*')
   * and unescaped patterns (e.g., 'https://api.example.com/*').
   *
   * 日本語
   * ワイルドカードを含む URL パターンを正規表現（RegExp）にコンパイルする。
   * エスケープ済みのパターン（例: 'https://api\\.example\\.com/*'）と
   * 未エスケープのパターン（例: 'https://api.example.com/*'）の両方に対応する。
   * 【補足】全体を ^…$ で囲んで完全一致にし、'i' フラグで大文字小文字を区別しない。
   * 例: 'https://api.example.com/*' → 正規表現 ^https://api\.example\.com/.*$（i フラグ付き）。
   */
  private compilePattern(pattern: string): RegExp {
    // Check if pattern is already escaped (contains \. sequence)
    // パターンが既にエスケープ済み（\. を含む）かを確認する
    const isPreEscaped = pattern.includes('\\.');

    let escaped: string;
    if (isPreEscaped) {
      // Pattern is already escaped, only convert * to .*
      // 既にエスケープ済みなので、* を .* に変換するだけ
      escaped = pattern.replace(/\*/g, '.*');
    } else {
      // Escape special regex characters except *
      // * 以外の正規表現の特殊文字をエスケープする（$& はマッチした文字そのものを表す）
      escaped = pattern
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*');
    }
    return new RegExp(`^${escaped}$`, 'i');
  }

  /**
   * Check if a URL is allowed by the whitelist
   *
   * 日本語
   * URL が許可リストで許可されているかを確認する。
   * @param url - The URL to check （確認する URL）
   * @returns True if the URL matches any allowed pattern （いずれかの許可パターンに一致すれば true）
   */
  isAllowed(url: string): boolean {
    // If no patterns configured, allow all (but still check for blocked)
    // パターンが未設定ならすべて許可する（ただしブロック対象の検査は別途行う）
    if (this.allowedPatterns.length === 0) {
      return true;
    }

    return this.compiledPatterns.some((pattern) => pattern.test(url));
  }

  /**
   * Check if a URL should be blocked for security reasons (SSRF protection).
   * Uses ssrfGuard.ts for IP address blocking (authoritative implementation).
   *
   * 日本語
   * セキュリティ上の理由（SSRF 対策）で URL をブロックすべきかを確認する。
   * IP アドレスのブロックには ssrfGuard.ts（正式な実装）を使う。
   * 【補足】判定順: ①ホスト名のブロックリスト → ②IP リテラルならメタデータ IP（常に拒否）→
   * ③プライベート/リンクローカル範囲（allowPrivateNetworkHosts が false のときのみ）。URL として解析できなければ拒否。
   * @param url - The URL to check （確認する URL）
   * @returns True if the URL should be blocked （ブロックすべきなら true）
   */
  isBlocked(url: string): boolean {
    try {
      const parsed = new URL(url);
      const hostname = parsed.hostname.toLowerCase();

      // Check blocked hostnames (metadata endpoints, etc.)
      // ブロック対象のホスト名（メタデータエンドポイント等）を確認する
      if (BLOCKED_HOSTS.includes(hostname)) {
        debugLogger.debug(`URL blocked: hostname ${hostname} is in blocklist`);
        return true;
      }

      // Check if hostname is an IP address
      // ホスト名が IP アドレスかを確認する
      if (this.isIpAddress(hostname)) {
        // Remove brackets from IPv6 addresses for the IP checks
        // IP の検査のため、IPv6 アドレスの角括弧を取り除く（URL 中では [::1] の形で現れる）
        const cleanHostname = hostname.replace(/^\[|\]$/g, '');

        // Cloud metadata endpoints (169.254.169.254, 100.100.100.200, in
        // any serialized form including IPv4-mapped IPv6) stay blocked in
        // every configuration — this check is never relaxed.
        //
        // 日本語
        // クラウドのメタデータエンドポイント（169.254.169.254、100.100.100.200。IPv4 射影 IPv6 を含む
        // あらゆる表記形式）は、どの設定でもブロックしたままにする。この検査は決して緩めない。
        if (isMetadataAddress(cleanHostname)) {
          debugLogger.debug(
            `URL blocked: IP ${hostname} is a cloud metadata endpoint`,
          );
          return true;
        }

        // General private/link-local range check - use ssrfGuard for the
        // authoritative implementation. Skipped when private-network hooks
        // are explicitly allowed (trusted scopes only).
        //
        // 日本語
        // 一般的なプライベート/リンクローカル範囲の検査。正式な実装である ssrfGuard を使う。
        // プライベートネットワーク向けフックが明示的に許可されている場合（信頼されたスコープのみ）は省略する。
        if (!this.allowPrivateNetworkHosts && isBlockedAddress(cleanHostname)) {
          debugLogger.debug(`URL blocked: IP ${hostname} is blocked`);
          return true;
        }
      }

      return false;
    } catch {
      // Invalid URL, block it
      // 不正な URL（new URL() が例外を投げた）なのでブロックする
      debugLogger.debug(`URL blocked: invalid URL format`);
      return true;
    }
  }

  /**
   * Validate a URL for use in HTTP hooks
   *
   * 日本語
   * HTTP フックで使う URL を検証する（ブロック検査 → 許可リスト検査の順）。
   * @param url - The URL to validate （検証する URL）
   * @returns Validation result with allowed status and reason （許可されたかと、その理由を含む検証結果）
   */
  validate(url: string): { allowed: boolean; reason?: string } {
    // First check if blocked for security
    // まずセキュリティ上ブロックすべきかを確認する
    if (this.isBlocked(url)) {
      return {
        allowed: false,
        reason: 'URL is blocked for security reasons (SSRF protection)',
      };
    }

    // Then check whitelist
    // 次に許可リストを確認する
    if (!this.isAllowed(url)) {
      return {
        allowed: false,
        reason: `URL does not match any allowed pattern. Allowed patterns: ${this.allowedPatterns.join(', ')}`,
      };
    }

    return { allowed: true };
  }

  /**
   * Check if a string is an IP address (IPv4 or IPv6)
   * Uses Node.js net module for accurate validation of all IP formats
   * including ::1, ::ffff:192.168.1.1, 2001:db8::1, etc.
   *
   * 日本語
   * 文字列が IP アドレス（IPv4 または IPv6）かを確認する。
   * ::1、::ffff:192.168.1.1、2001:db8::1 などあらゆる IP 形式を正確に判定するため、Node.js の net モジュールを使う。
   */
  private isIpAddress(hostname: string): boolean {
    // Remove brackets from IPv6 addresses (e.g., [::1] -> ::1)
    // IPv6 アドレスの角括弧を取り除く（例: [::1] -> ::1）
    const cleanHostname = hostname.replace(/^\[|\]$/g, '');
    return isIPv4(cleanHostname) || isIPv6(cleanHostname);
  }
}

/**
 * Create a URL validator from configuration
 *
 * 日本語
 * 設定から URL 検証器を作るファクトリ関数。allowedUrls が未指定なら空配列（＝全許可、ブロック検査のみ）。
 * @param allowedUrls - Array of allowed URL patterns from config （設定から得た許可 URL パターンの配列）
 * @returns Configured URL validator （設定済みの URL 検証器）
 */
export function createUrlValidator(
  allowedUrls?: string[],
  allowPrivateNetworkHosts?: boolean,
): UrlValidator {
  return new UrlValidator(allowedUrls || [], allowPrivateNetworkHosts);
}
