/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder のリージョン（global = 海外版 / cn = 中国版）ごとの
// 接続先 URL と、その解決ロジック（./regions.ts）のテスト。
// regions.ts は oauth-client.ts・credential-store.ts・API クライアントから参照され、
// 「どのサーバーにログイン/推論リクエストを送るか」を決める基盤なので、URL の固定値も検証している。
// 環境変数による上書き（開発・検証環境向け）は env オブジェクトを引数で渡してテストする
// （process.env を直接書き換えないので、テスト間の干渉がない）。
import { describe, expect, it } from 'vitest';

import { BRAND_ENV_PREFIX } from '../../config/brand.js';
import {
  QODER_CLIENT_ID,
  QODER_ENV_ACCOUNT_REGION,
  QODER_ENV_GATEWAY_BASE_URL,
  QODER_ENV_OAUTH_CLIENT_ID,
  QODER_REGION_ENDPOINTS,
  isQoderAccountRegion,
  resolveQoderAccountRegion,
  resolveQoderClientId,
  resolveQoderRegionEndpoints,
} from './regions.js';

describe('Qoder account regions', () => {
  // 【補足】各リージョンの Web サイト / OpenAPI / ゲートウェイ（推論 API の入口）の本番 URL を固定値で確認する。
  // 意図しない URL 変更（誤った接続先へのトークン送信）を検出するための回帰テスト。
  it('exposes global and cn endpoints', () => {
    expect(QODER_REGION_ENDPOINTS.global).toEqual({
      websiteBaseUrl: 'https://qoder.com',
      openApiBaseUrl: 'https://openapi.qoder.sh',
      gatewayBaseUrl: 'https://api2.qoder.sh/qsvr',
    });
    expect(QODER_REGION_ENDPOINTS.cn).toEqual({
      websiteBaseUrl: 'https://qoder.cn',
      openApiBaseUrl: 'https://openapi.qoder.com.cn',
      gatewayBaseUrl: 'https://gateway.qoder.com.cn/qsvr',
    });
  });

  // 【補足】isQoderAccountRegion は型ガード（戻り値 `value is QoderAccountRegion`）で、未知の文字列を弾く。
  it('recognizes known regions', () => {
    expect(isQoderAccountRegion('global')).toBe(true);
    expect(isQoderAccountRegion('cn')).toBe(true);
    expect(isQoderAccountRegion('us')).toBe(false);
  });

  // 【補足】既定リージョンはビルド種別で決まる（BRAND_ENV_PREFIX が 'QODERCN_' の中国向けビルドなら cn、
  // それ以外は global）。環境変数で 'cn' を指定すれば上書きでき、不正値（'bogus'）は無視して既定に戻る。
  it('defaults to the build region and honors the env override', () => {
    const buildRegion = BRAND_ENV_PREFIX === 'QODERCN_' ? 'cn' : 'global';
    expect(resolveQoderAccountRegion({})).toBe(buildRegion);
    expect(resolveQoderAccountRegion({ [QODER_ENV_ACCOUNT_REGION]: 'cn' })).toBe(
      'cn',
    );
    expect(
      resolveQoderAccountRegion({ [QODER_ENV_ACCOUNT_REGION]: 'bogus' }),
    ).toBe(buildRegion);
  });

  // 【補足】ゲートウェイ URL だけを上書きした場合、末尾の '/' が除去され（後でパスを連結したとき '//' にならないように）、
  // 上書きしていない OpenAPI URL は本番値のまま残ることを確認する。
  it('applies endpoint overrides and trims trailing slashes', () => {
    const endpoints = resolveQoderRegionEndpoints('global', {
      [QODER_ENV_GATEWAY_BASE_URL]: 'https://gateway.example.com/',
    });
    expect(endpoints.gatewayBaseUrl).toBe('https://gateway.example.com');
    expect(endpoints.openApiBaseUrl).toBe(
      QODER_REGION_ENDPOINTS.global.openApiBaseUrl,
    );
  });

  // 【補足】OAuth のクライアント ID は既定で本番値、環境変数で明示指定されればそちらが優先される。
  it('resolves the production client id by default', () => {
    expect(resolveQoderClientId({})).toBe(QODER_CLIENT_ID);
  });

  it('lets an explicit client id override win', () => {
    expect(
      resolveQoderClientId({
        [QODER_ENV_OAUTH_CLIENT_ID]: 'custom-client',
      }),
    ).toBe('custom-client');
  });
});
