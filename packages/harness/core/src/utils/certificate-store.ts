/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as nodeTls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { runLogger } from './runLogger.js';

// 【補足】このファイルの役割: HTTPS 通信で信頼する CA（認証局）証明書の集合を決める。
// - 企業プロキシ等で OS に独自のルート証明書を入れている環境でも、LLM API などへの接続が
//   証明書エラー（UNABLE_TO_VERIFY_LEAF_SIGNATURE 等）にならないよう、OS の証明書ストアのルート CA を追加で信頼する。
// - 主な呼び出し元: packages/harness/core/src/utils/fetch.ts の getCertificateAuthorities()（undici の接続設定に CA を渡す）。
// - 結果は runtimeConfiguration にプロセス内で 1 回だけ計算してキャッシュする。
// - Bun ランタイムや、Node の証明書 API（tls.getCACertificates）が無い古い Node では何もせず既定動作に任せる。

// 【補足】tls.getCACertificates(type) に渡す証明書の取得元。
// default: Node の既定（同梱 + 起動時の追加）/ system: OS の証明書ストア / bundled: Node 同梱 / extra: NODE_EXTRA_CA_CERTS
type CACertificateSource = 'default' | 'system' | 'bundled' | 'extra';

// 【補足】node:tls モジュールのうち使う関数だけを抜き出した型。新しい Node にしか無い API なので
// どちらも省略可能（`?`）として宣言し、実行時に typeof で存在確認する。テストでは偽物を注入できる。
interface CertificateStore {
  getCACertificates?: (type?: CACertificateSource) => string[];
  setDefaultCACertificates?: (certs: readonly string[]) => void;
}

// 【補足】証明書の信頼設定の計算結果。authorities が undefined のときは「ランタイムの既定を使う」意味。
// 各 *Count はログ出力（診断）用の件数。reason はどの経路で結論に至ったか（成功は 'explicit-system-trust'）。
export interface CertificateTrustConfiguration {
  readonly authorities: readonly string[] | undefined;
  readonly defaultCertificateCount: number;
  /** Number of individual system certificate candidates after splitting PEM bundles. （PEM のバンドルを分割した後の、システム証明書候補の個数） */
  readonly systemCertificateCount: number;
  /** Number of unique verified self-signed system roots added to authorities. （authorities に追加された、検証済みで重複の無い自己署名システムルートの個数） */
  readonly systemRootCertificateCount: number;
  /** Number of valid candidates omitted as non-roots or duplicate roots. （ルートでない、または重複ルートとして除外された有効な候補の個数） */
  readonly systemIgnoredCertificateCount: number;
  readonly systemCertificateParseFailureCount: number;
  readonly extraCertificateCount: number;
  readonly mergedCertificateCount: number;
  readonly defaultStoreUpdated: boolean;
  readonly reason:
    | 'explicit-system-trust'
    | 'bun-runtime-default'
    | 'certificate-api-unavailable'
    | 'system-store-empty'
    | 'system-store-no-trusted-roots'
    | 'certificate-store-read-failed';
}

const defaultCertificateStore = nodeTls as unknown as CertificateStore;
let runtimeConfiguration: CertificateTrustConfiguration | undefined;

function isBunRuntime(): boolean {
  const versions = process.versions as Record<string, string | undefined>;
  return versions['bun'] !== undefined && versions['bun'] !== '';
}

function uniqueCertificates(...sources: readonly string[][]): string[] {
  return [...new Set(sources.flat())];
}

const PEM_CERTIFICATE_PATTERN =
  /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

interface SystemRootSelection {
  readonly roots: string[];
  readonly certificateCount: number;
  readonly ignoredCertificateCount: number;
  readonly parseFailureCount: number;
}

/**
 * System stores can expose chain material and leaf certificates in addition to
 * roots. Passing every entry through an explicit `ca` option can change OpenSSL
 * chain selection, so only verified self-signed CA roots are added here.
 *
 * 日本語
 * システムの証明書ストアは、ルート証明書に加えて中間証明書（チェーンの一部）やリーフ証明書も
 * 返すことがある。それらすべてを明示的な `ca` オプションに渡すと OpenSSL のチェーン選択が変わりうるため、
 * ここでは検証済みの自己署名 CA ルートだけを追加する。
 *
 * 【補足】1 件ごとの判定条件（すべて満たすとルートとして採用）:
 * 1. X509Certificate として解析できる（失敗は parseFailureCount）
 * 2. CA 証明書である（certificate.ca）
 * 3. 自己署名である（subject === issuer かつ自分の公開鍵で署名検証できる）
 * 4. 有効期限内である
 * 5. まだ採用していない（重複排除）
 * now 引数はテストで現在時刻を固定するためのもの。
 */
export function selectSystemRoots(
  certificates: readonly string[],
  now: number = Date.now(),
): SystemRootSelection {
  const roots: string[] = [];
  const seenRoots = new Set<string>();
  let certificateCount = 0;
  let ignoredCertificateCount = 0;
  let parseFailureCount = 0;

  for (const bundle of certificates) {
    const pems = bundle.match(PEM_CERTIFICATE_PATTERN) ?? [bundle];
    for (const pem of pems) {
      certificateCount++;
      try {
        const certificate = new X509Certificate(pem);
        const notAfter = Date.parse(certificate.validTo);
        const expired = !Number.isFinite(notAfter) || notAfter <= now;
        const selfSigned =
          certificate.subject === certificate.issuer &&
          certificate.verify(certificate.publicKey);
        // A stale root must not enter the trust set: an expired same-name CA
        // otherwise makes the handshake fail with CERT_HAS_EXPIRED.
        // 期限切れのルートを信頼集合に入れてはならない。同名の期限切れ CA が入ると、
        // TLS ハンドシェイクが CERT_HAS_EXPIRED で失敗してしまう。
        if (certificate.ca && selfSigned && !expired && !seenRoots.has(pem)) {
          seenRoots.add(pem);
          roots.push(pem);
        } else {
          ignoredCertificateCount++;
        }
      } catch {
        parseFailureCount++;
      }
    }
  }

  return {
    roots,
    certificateCount,
    ignoredCertificateCount,
    parseFailureCount,
  };
}

/**
 * Resolve connector-level trust independently of mutable Node TLS APIs.
 *
 * Some supported Node runtimes can read the OS certificate store but cannot
 * replace the process-wide default store. Returning an explicit CA collection
 * lets every undici connector trust OS-installed roots in those runtimes.
 *
 * 日本語
 * 変更可能な Node の TLS API に頼らず、コネクター単位の信頼設定を決定する。
 *
 * サポート対象の Node ランタイムの中には、OS の証明書ストアを読めてもプロセス全体の既定ストアを
 * 置き換えられないものがある。明示的な CA の集合を返すことで、そうしたランタイムでも
 * すべての undici コネクター（HTTP クライアント）が OS にインストールされたルートを信頼できる。
 *
 * 【補足】処理の流れ（途中で条件を満たさなければ authorities: undefined と理由を返して終了）:
 * 1. Bun なら何もしない（'bun-runtime-default'）
 * 2. getCACertificates が無ければ何もしない（'certificate-api-unavailable'）
 * 3. default / system / extra の証明書を読む（読めなければ 'certificate-store-read-failed'）
 * 4. system が空なら 'system-store-empty'、採用できるルートが無ければ 'system-store-no-trusted-roots'
 * 5. default + システムルート + extra を重複排除して authorities とし、可能なら既定ストアにも設定
 */
export function resolveCertificateTrust(
  tlsStore: CertificateStore,
  bunRuntime = false,
): CertificateTrustConfiguration {
  if (bunRuntime) {
    return {
      authorities: undefined,
      defaultCertificateCount: 0,
      systemCertificateCount: 0,
      systemRootCertificateCount: 0,
      systemIgnoredCertificateCount: 0,
      systemCertificateParseFailureCount: 0,
      extraCertificateCount: 0,
      mergedCertificateCount: 0,
      defaultStoreUpdated: false,
      reason: 'bun-runtime-default',
    };
  }

  const getCACertificates = tlsStore.getCACertificates;
  if (typeof getCACertificates !== 'function') {
    return {
      authorities: undefined,
      defaultCertificateCount: 0,
      systemCertificateCount: 0,
      systemRootCertificateCount: 0,
      systemIgnoredCertificateCount: 0,
      systemCertificateParseFailureCount: 0,
      extraCertificateCount: 0,
      mergedCertificateCount: 0,
      defaultStoreUpdated: false,
      reason: 'certificate-api-unavailable',
    };
  }

  let defaultCertificates: string[];
  let systemCertificates: string[];
  let extraCertificates: string[];
  try {
    defaultCertificates = getCACertificates('default');
    systemCertificates = getCACertificates('system');
    try {
      extraCertificates = getCACertificates('extra');
    } catch {
      // The default collection already includes startup-time extra CAs on
      // runtimes that do not expose the dedicated "extra" source.
      // 専用の "extra" ソースを提供しないランタイムでは、起動時に追加された CA は
      // 既に default の集合に含まれているので、空として扱ってよい。
      extraCertificates = [];
    }
  } catch {
    return {
      authorities: undefined,
      defaultCertificateCount: 0,
      systemCertificateCount: 0,
      systemRootCertificateCount: 0,
      systemIgnoredCertificateCount: 0,
      systemCertificateParseFailureCount: 0,
      extraCertificateCount: 0,
      mergedCertificateCount: 0,
      defaultStoreUpdated: false,
      reason: 'certificate-store-read-failed',
    };
  }

  if (systemCertificates.length === 0) {
    return {
      authorities: undefined,
      defaultCertificateCount: defaultCertificates.length,
      systemCertificateCount: 0,
      systemRootCertificateCount: 0,
      systemIgnoredCertificateCount: 0,
      systemCertificateParseFailureCount: 0,
      extraCertificateCount: extraCertificates.length,
      mergedCertificateCount: 0,
      defaultStoreUpdated: false,
      reason: 'system-store-empty',
    };
  }

  const systemRoots = selectSystemRoots(systemCertificates);
  if (systemRoots.roots.length === 0) {
    return {
      authorities: undefined,
      defaultCertificateCount: defaultCertificates.length,
      systemCertificateCount: systemRoots.certificateCount,
      systemRootCertificateCount: 0,
      systemIgnoredCertificateCount: systemRoots.ignoredCertificateCount,
      systemCertificateParseFailureCount: systemRoots.parseFailureCount,
      extraCertificateCount: extraCertificates.length,
      mergedCertificateCount: 0,
      defaultStoreUpdated: false,
      reason: 'system-store-no-trusted-roots',
    };
  }

  const authorities = uniqueCertificates(
    defaultCertificates,
    systemRoots.roots,
    extraCertificates,
  );
  let defaultStoreUpdated = false;
  if (typeof tlsStore.setDefaultCACertificates === 'function') {
    try {
      tlsStore.setDefaultCACertificates(authorities);
      defaultStoreUpdated = true;
    } catch {
      // Connector-level CA injection below remains authoritative even when the
      // runtime refuses to mutate its process-wide default store.
      // ランタイムがプロセス全体の既定ストアの変更を拒否しても、
      // 戻り値の authorities を使ったコネクター単位の CA 注入が有効なので問題ない。
    }
  }

  return {
    authorities,
    defaultCertificateCount: defaultCertificates.length,
    systemCertificateCount: systemRoots.certificateCount,
    systemRootCertificateCount: systemRoots.roots.length,
    systemIgnoredCertificateCount: systemRoots.ignoredCertificateCount,
    systemCertificateParseFailureCount: systemRoots.parseFailureCount,
    extraCertificateCount: extraCertificates.length,
    mergedCertificateCount: authorities.length,
    defaultStoreUpdated,
    reason: 'explicit-system-trust',
  };
}

// 【補足】実際のプロセス（node:tls）に対して resolveCertificateTrust() を初回だけ実行し、結果をキャッシュする。
// 初回はどの経路になったかをログに残す（失敗系は warn）。
function getRuntimeConfiguration(): CertificateTrustConfiguration {
  if (runtimeConfiguration) return runtimeConfiguration;
  runtimeConfiguration = resolveCertificateTrust(
    defaultCertificateStore,
    isBunRuntime(),
  );
  const configuration = runtimeConfiguration;
  if (configuration.reason === 'explicit-system-trust') {
    runLogger.log(
      `[tls] Certificate trust initialized: mode=explicit-system, ` +
        `defaultCertificates=${configuration.defaultCertificateCount}, ` +
        `systemCertificates=${configuration.systemCertificateCount}, ` +
        `systemRoots=${configuration.systemRootCertificateCount}, ` +
        `systemIgnored=${configuration.systemIgnoredCertificateCount}, ` +
        `systemParseFailures=${configuration.systemCertificateParseFailureCount}, ` +
        `extraCertificates=${configuration.extraCertificateCount}, ` +
        `mergedCertificates=${configuration.mergedCertificateCount}, ` +
        `defaultStoreUpdated=${configuration.defaultStoreUpdated}`,
    );
  } else if (configuration.reason === 'bun-runtime-default') {
    runLogger.log(
      '[tls] Certificate trust initialized: mode=bun-runtime-default',
    );
  } else {
    runLogger.warn(
      `[tls] Certificate trust uses runtime defaults: reason=${configuration.reason}, ` +
        `systemCertificates=${configuration.systemCertificateCount}, ` +
        `systemRoots=${configuration.systemRootCertificateCount}, ` +
        `systemIgnored=${configuration.systemIgnoredCertificateCount}, ` +
        `systemParseFailures=${configuration.systemCertificateParseFailureCount}`,
    );
  }
  return configuration;
}

/**
 * Configure the mutable process-wide store when supported.
 *
 * Network connectors do not depend on this return value: they consume
 * getCertificateAuthorities(), which also works when the setter is absent.
 *
 * 日本語
 * 対応していれば、変更可能なプロセス全体の証明書ストアを設定する（設定できたら true）。
 *
 * ネットワークのコネクターはこの戻り値に依存しない。コネクターは getCertificateAuthorities() を使い、
 * そちらは setter（setDefaultCACertificates）が無い場合でも機能する。
 */
export function configureDefaultCertificateStore(): boolean {
  return getRuntimeConfiguration().defaultStoreUpdated;
}

/** Return the explicit CA collection used by Node-based undici connectors. （Node 上の undici コネクターが使う明示的な CA 集合を返す。undefined ならランタイム既定） */
export function getCertificateAuthorities(): readonly string[] | undefined {
  return getRuntimeConfiguration().authorities;
}

/** @internal test-only （テスト専用: キャッシュした設定を破棄する） */
export function _resetCertificateTrustForTesting(): void {
  runtimeConfiguration = undefined;
}
