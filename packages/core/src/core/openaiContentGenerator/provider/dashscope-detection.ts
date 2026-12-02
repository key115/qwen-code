/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import { AuthType } from '../../../utils/auth-type.js';
import { getDashscopeProxyBaseUrl } from '../constants.js';
import { createDebugLogger } from '../../../utils/debugLogger.js';
import { QWENCLOUD_MAAS_HOSTS } from '../../dashscope-source-config.js';

// 【補足】このファイルの役割: 接続先が DashScope（Alibaba Cloud の Qwen モデル API）互換かを
// 判定する isDashScopeProvider() と、公式リージョンホスト一覧を提供する軽量モジュール。
// 主な呼び出し元: dashscope.ts の DashScopeOpenAICompatibleProvider.isDashScopeProvider()
// （→ ../index.ts の determineProvider()）、../../loggingContentGenerator/loggingContentGenerator.ts、
// ../../openaiResponsesContentGenerator/responses-dialect.ts。openai SDK に依存しないよう分離されている。

const debugLogger = createDebugLogger('DashScopeOpenAICompatibleProvider');

/**
 * Official DashScope regional API hosts (matched exactly or as a parent
 * domain of the endpoint hostname). Shared with the WebSearch side channel's
 * endpoint gate (tools/web-search.ts) so a new region is added in one place.
 *
 * 日本語
 * DashScope 公式のリージョン別 API ホスト（エンドポイントのホスト名と完全一致、
 * またはその親ドメインとして一致させる）。WebSearch 側チャネルのエンドポイント判定
 * （tools/web-search.ts）とも共有し、新しいリージョンを 1 か所で追加できるようにしている。
 */
export const DASHSCOPE_REGIONAL_HOSTS: readonly string[] = [
  'dashscope.aliyuncs.com',
  'dashscope-intl.aliyuncs.com',
  'dashscope-us.aliyuncs.com',
  'cn-hongkong.dashscope.aliyuncs.com',
];

/**
 * Determines whether to use the DashScope-compatible provider.
 * Covers the official regional hosts (DASHSCOPE_REGIONAL_HOSTS),
 * Model Studio endpoints under *.maas.aliyuncs.com (workspace-dedicated
 * <WorkspaceId>.<region>, trial.<region> and token-plan.<region> hosts),
 * QwenCloud MaaS hosts (QWENCLOUD_MAAS_HOSTS),
 * internal Alibaba domains (*.alibaba-inc.com, *.aliyun-inc.com),
 * Alibaba Cloud API Gateway domains (*.alicloudapi.com),
 * and proxy matches.
 *
 * Kept in a lightweight leaf module with zero `openai` SDK imports so
 * Responses wire dialect resolution and logging helpers do not pull the
 * `openai` SDK into their static module graph.
 *
 * Note: any *.alibaba-inc.com / *.aliyun-inc.com host is treated as a
 * DashScope-compatible endpoint by design. Keep this generic and avoid
 * embedding individual private gateway hostnames in provider detection.
 *
 * 日本語
 * DashScope 互換プロバイダーを使うべきかを判定する。対象は以下:
 * 公式リージョンホスト（DASHSCOPE_REGIONAL_HOSTS）、*.maas.aliyuncs.com 配下の
 * Model Studio エンドポイント（ワークスペース専用の <WorkspaceId>.<region>、
 * trial.<region>、token-plan.<region> の各ホスト）、QwenCloud MaaS ホスト
 * （QWENCLOUD_MAAS_HOSTS）、Alibaba 社内ドメイン（*.alibaba-inc.com, *.aliyun-inc.com）、
 * Alibaba Cloud API Gateway ドメイン（*.alicloudapi.com）、およびプロキシとの一致。
 *
 * `openai` SDK を一切 import しない軽量な末端モジュールに置いているのは、
 * Responses API の方言（wire dialect）判定やロギング補助が、静的なモジュールグラフに
 * `openai` SDK を引き込まないようにするため。
 *
 * 注意: *.alibaba-inc.com / *.aliyun-inc.com のホストはすべて、設計上 DashScope 互換
 * エンドポイントとして扱う。判定は汎用的に保ち、個別のプライベートゲートウェイの
 * ホスト名をプロバイダー判定に埋め込まないこと。
 *
 * 【補足】早期 return の条件に注意:
 * - authType が QWEN_OAUTH（Qwen の OAuth ログイン）なら常に true
 * - baseUrl が未設定（空）でも true（既定の接続先が DashScope であるため【推測】）
 * それ以外はホスト名を解析して各種判定のいずれかに当たれば true。
 */
export function isDashScopeProvider(
  contentGeneratorConfig: Pick<ContentGeneratorConfig, 'authType' | 'baseUrl'>,
): boolean {
  const { authType, baseUrl } = contentGeneratorConfig;

  if (authType === AuthType.QWEN_OAUTH) return true;
  if (!baseUrl) return true;

  const normalizedBaseUrl = baseUrl.endsWith('/')
    ? baseUrl.slice(0, -1)
    : baseUrl;

  // Parse the URL and check hostname instead of regex to avoid ReDoS on
  // attacker-controlled baseUrl and to reject path-only matches like
  // https://evil.example/dashscope.aliyuncs.com/...
  // 正規表現ではなく URL を解析してホスト名を確認する。攻撃者が制御しうる baseUrl に対する
  // ReDoS（正規表現の計算量爆発によるサービス拒否）を避けるため、また
  // https://evil.example/dashscope.aliyuncs.com/... のようにパス部分だけが一致するものを拒否するため。
  let hostname: string | null = null;
  try {
    hostname = new URL(normalizedBaseUrl).hostname.toLowerCase();
  } catch {
    hostname = null;
  }

  // Matches an official regional host or any subdomain of one.
  // 公式リージョンホスト、またはそのいずれかのサブドメインに一致するか。
  const isDashscopeOrigin =
    hostname !== null &&
    DASHSCOPE_REGIONAL_HOSTS.some(
      (host) => hostname === host || hostname.endsWith('.' + host),
    );

  // Every Model Studio host under maas.aliyuncs.com serves the DashScope
  // API: workspace-dedicated domains (the recommended production entry),
  // trial domains and Token Plan domains.
  // maas.aliyuncs.com 配下のすべての Model Studio ホストは DashScope API を提供する:
  // ワークスペース専用ドメイン（推奨される本番用の入口）、試用（trial）ドメイン、Token Plan ドメイン。
  const isMaasOrigin =
    hostname !== null && hostname.endsWith('.maas.aliyuncs.com');

  // 千问AI平台 / QwenCloud MaaS hosts, including their `token-plan.`
  // subscription subdomains.
  // 千问AI平台 / QwenCloud MaaS のホスト（サブスクリプション用の `token-plan.` サブドメインを含む）。
  const isQwenCloudOrigin =
    hostname !== null &&
    QWENCLOUD_MAAS_HOSTS.some(
      (host) => hostname === host || hostname.endsWith('.' + host),
    );

  // Internal Alibaba domains proxying to DashScope-compatible APIs.
  // Covers *.alibaba-inc.com and *.aliyun-inc.com.
  // DashScope 互換 API へ中継する Alibaba 社内ドメイン（*.alibaba-inc.com と *.aliyun-inc.com）。
  const isInternalOrigin =
    hostname !== null &&
    (hostname.endsWith('.alibaba-inc.com') ||
      hostname.endsWith('.aliyun-inc.com'));

  // Alibaba Cloud API Gateway domains proxying to DashScope-compatible
  // APIs. Covers *.alicloudapi.com.
  // DashScope 互換 API へ中継する Alibaba Cloud API Gateway ドメイン（*.alicloudapi.com）。
  const isAliCloudApiOrigin =
    hostname !== null && hostname.endsWith('.alicloudapi.com');

  // Check if proxy is configured and matches
  // プロキシが設定されていて、かつ baseUrl と一致するかを確認する
  // 【補足】getDashscopeProxyBaseUrl() は環境変数 DASHSCOPE_PROXY_BASE_URL を読む（../constants.ts）。
  // 末尾スラッシュを除去し、大文字小文字を無視して URL 全体を比較する。
  // プロキシが設定されているのにどれにも一致しない場合は、DashScope 用ヘッダー/キャッシュ制御が
  // 使われないことをデバッグログで知らせる。
  const proxyBaseUrl = getDashscopeProxyBaseUrl();
  const normalizedProxyUrl = proxyBaseUrl?.endsWith('/')
    ? proxyBaseUrl.slice(0, -1)
    : proxyBaseUrl;

  const isProxyMatch = Boolean(
    normalizedProxyUrl &&
      normalizedBaseUrl.toLowerCase() === normalizedProxyUrl.toLowerCase(),
  );

  if (
    normalizedProxyUrl &&
    !isDashscopeOrigin &&
    !isMaasOrigin &&
    !isQwenCloudOrigin &&
    !isInternalOrigin &&
    !isAliCloudApiOrigin &&
    !isProxyMatch
  ) {
    debugLogger.debug(
      `DASHSCOPE_PROXY_BASE_URL is configured but the request baseUrl does not match. DashScope headers/cache control will be skipped.`,
    );
  }

  if (isInternalOrigin) {
    debugLogger.debug(
      `DashScope provider activated via internal origin: ${hostname}`,
    );
  }

  if (isAliCloudApiOrigin) {
    debugLogger.debug(
      `DashScope provider activated via alicloudapi origin: ${hostname}`,
    );
  }

  return (
    isDashscopeOrigin ||
    isMaasOrigin ||
    isQwenCloudOrigin ||
    isInternalOrigin ||
    isAliCloudApiOrigin ||
    isProxyMatch
  );
}
