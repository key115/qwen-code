/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: extension-feature-common.ts の captureExtensionCommonFeatures()
// （拡張機能（Skill / サブエージェント / MCP / プラグイン）の実行計測に載せる共通属性
// ＝イベント ID・時刻・セッション ID・CLI バージョン・製品名・利用者の身元情報など、を集める関数）のテスト。
// 検証の中心は「プライバシー規則」: 利用統計（usage statistics）が無効なら個人を特定しうる ID
// （principalId / userId / accountId）を空文字にし、組織 ID や principalType は残す。サービスアカウントは
// 個人ではないので無効時でも principalId を残す。
// 【注意: 実装との差異】現在の extension-feature-common.ts は config.getTelemetryIdentityContext() を
// 読んでおらず（principalType 等は COMMON_EXTENSION_KEYS の既定値 '' で埋まるだけ）、また
// 3 つ目のテストの偽 Config には getSessionId が無いため、基準コミット時点でこのファイルのテストは失敗する
// （2026-12 時点で npx vitest run にて 8 件失敗を確認）。テストが想定する仕様と実装がずれている。
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Config } from '../config/config.js';
import {
  ENV_BUSINESS_PRODUCT,
  ENV_CLIENT_TYPE,
  ENV_CLIENT_VERSION,
} from '../config/brand.js';
import { captureExtensionCommonFeatures } from './extension-feature-common.js';
// 【補足】CLI バージョン取得を固定値 'test-cli' に差し替え、結果の cliVersion を安定させる。
vi.mock(
  '../utils/version.js',
  () => ({
    getVersion: async () => 'test-cli',
    getVersionSync: () => 'test-cli',
  })
);

describe(
  'extension common features',
  () => {
    // 【補足】vi.stubEnv で書き換えた環境変数を各テスト後に元へ戻す（他テストへの漏れ防止）。
    afterEach(() => vi.unstubAllEnvs());
    // 【補足】利用統計の有効/無効の両方で実行し、有効なら ID をそのまま、無効なら空文字になることを確認。
    // principalType と organizationId は個人を直接特定しないので、どちらの場合も残る想定。
    it('retains identity privacy', async () => {
        for (const usageEnabled of [true, false]) {
          const config = {
            getUsageStatisticsEnabled: () => usageEnabled,
            getSessionId: () => 's',
            getTelemetryIdentityContext: () => ({
              principalType: 'user',
              principalId: 'principal',
              userId: 'user',
              accountId: 'account',
              organizationId: 'org',
            }),
          } as unknown as Config;
          expect(
            await captureExtensionCommonFeatures(
              config,
              'event',
              'ts'
            ),
          ).toMatchObject({
            principalType: 'user',
            organizationId: 'org',
            principalId: usageEnabled ? 'principal' : '',
            userId: usageEnabled ? 'user' : '',
            accountId: usageEnabled ? 'account' : '',
          });
        }
      },
    );
    // 【補足】ENV_BUSINESS_PRODUCT（製品名の環境変数）で指定した値が product にそのまま入り、
    // ENV_CLIENT_TYPE が別の値でも影響しないこと、ENV_CLIENT_VERSION 未設定なら productVersion は
    // 他の値で補完（fallback）せず '' になることを確認。結果のキー数 18 で、共通属性のスキーマ（列の数）を固定している。
    // `vi.stubEnv(名前, undefined)` はその環境変数を未設定状態にする。
    it.each(['ide', 'cli', 'jb', 'qoder_work', 'qoder_wake', 'app'])(
      'uses business product %s without product version fallback and applies identity privacy',
      async (product) => {
        vi.stubEnv(
          ENV_BUSINESS_PRODUCT,
          product
        );
        vi.stubEnv(
          ENV_CLIENT_TYPE,
          'different-client-type'
        );
        vi.stubEnv(
          ENV_CLIENT_VERSION,
          undefined
        );
        const config = {
          getSessionId: () => 's',
          getUsageStatisticsEnabled: () => false,
          getTelemetryIdentityContext: () => ({
            principalType: 'user',
            principalId: 'private',
            userId: 'private',
            accountId: 'private',
            organizationId: 'org',
          }),
        } as unknown as Config;
        const result = await captureExtensionCommonFeatures(
          config,
          'id',
          'ts'
        );
        expect(result).toMatchObject({
          eventId: 'id',
          eventTs: 'ts',
          sessionId: 's',
          cliVersion: 'test-cli',
          product,
          productVersion: '',
          userId: '',
          principalId: '',
          accountId: '',
          organizationId: 'org',
        });
        expect(Object.keys(result)).toHaveLength(18);
      },
    );
    // 【補足】サービスアカウント（principalType: 'service_account'）は利用統計が無効でも principalId を残す
    // （既存のプライバシー規則のまま）。ENV_CLIENT_VERSION を設定すれば productVersion に入ることも確認。
    it(
      'retains service account identity under the existing privacy rule',
      async () => {
        vi.stubEnv(
          ENV_CLIENT_VERSION,
          'host-version'
        );
        const config = {
          getUsageStatisticsEnabled: () => false,
          getTelemetryIdentityContext: () => ({
            principalType: 'service_account',
            principalId: 'sa',
          }),
        } as unknown as Config;
        expect(
          await captureExtensionCommonFeatures(
            config,
            'e',
            't'
          ),
        ).toMatchObject({ principalId: 'sa', productVersion: 'host-version' });
      }
    );
  }
);
