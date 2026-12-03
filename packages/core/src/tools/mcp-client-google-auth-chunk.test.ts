/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProviderType } from '../config/config.js';

// 【補足】このファイルの役割: mcp-client.ts の createTransport() が Google 系認証プロバイダー
// （GoogleCredentialProvider / ServiceAccountImpersonationProvider）を動的 import（`await import(...)`）
// で遅延読み込みする部分のテスト。
// バンドル版の CLI ではこれらのプロバイダーは別ファイル（chunk）に分割されている。CLI が起動中に
// バックグラウンドで自動更新されると、古いプロセスが参照する chunk ファイルが消えて
// ERR_MODULE_NOT_FOUND になることがある。その場合に分かりにくいモジュールエラーをそのまま出すのではなく、
// 「再起動してください」という利用者向けメッセージに変換し、元エラーを cause に残すことを検証する。
// 変換処理は packages/core/src/tools/mcp-client.ts の loadGoogleAuthModule() にある。

// Kept separate from mcp-client.test.ts: the vi.resetModules() below would
// rebind the provider classes for any test running after it in the same
// file, breaking toBeInstanceOf assertions against that file's static
// imports.
//
// 日本語
// mcp-client.test.ts とは別ファイルにしている理由: 下の vi.resetModules() を使うと、同じファイル内で
// その後に実行されるテストではプロバイダークラスが別インスタンスとして再ロード（rebind）され、
// ファイル先頭の静的 import と比較する toBeInstanceOf アサーションが壊れてしまうため。
// 【補足】vi.resetModules() は vitest のモジュールキャッシュを破棄する関数。Java でいえば
// クラスローダーを作り直すようなもので、次の import で同じモジュールが新しく評価される。
describe('Google auth provider chunk missing after a background update', () => {
  // 【補足】各テスト後に doMock を解除してモジュールキャッシュを捨て、
  // 「chunk が見つからない」状態のモックが他テストへ漏れないようにする。
  afterEach(() => {
    vi.doUnmock('../mcp/google-auth-provider.js');
    vi.doUnmock('../mcp/sa-impersonation-provider.js');
    vi.resetModules();
  });

  // 【補足】it.each で 2 種類のプロバイダー（Google 資格情報 / サービスアカウント偽装）について
  // 同じシナリオを繰り返す。テスト名の $provider には各行の provider 値が埋め込まれる。
  it.each([
    {
      provider: 'GoogleCredentialProvider',
      modulePath: '../mcp/google-auth-provider.js',
      authProviderType: AuthProviderType.GOOGLE_CREDENTIALS,
    },
    {
      provider: 'ServiceAccountImpersonationProvider',
      modulePath: '../mcp/sa-impersonation-provider.js',
      authProviderType: AuthProviderType.SERVICE_ACCOUNT_IMPERSONATION,
    },
  ])(
    'asks for a restart when the $provider chunk cannot be found',
    async ({ modulePath, authProviderType }) => {
      const moduleError = Object.assign(
        new Error(`Cannot find module '${modulePath}'`),
        { code: 'ERR_MODULE_NOT_FOUND' },
      );
      // 【補足】手順:
      // 1. モジュールキャッシュを捨て、プロバイダーモジュールの読み込みが ERR_MODULE_NOT_FOUND で
      //    失敗するようにモックする（vi.doMock は vi.mock と違い巻き上げ（hoisting）されないため、
      //    テスト内で動的に設定できる）。
      // 2. その状態で mcp-client.js を改めて動的 import し、createTransport() を呼ぶ。
      // 3. reject されること、メッセージが再起動を促す文言であること、cause が元エラーであることを確認する。
      vi.resetModules();
      vi.doMock(modulePath, () => {
        throw moduleError;
      });
      const { createTransport: createTransportAfterUpdate } = await import(
        './mcp-client.js'
      );

      const error = await createTransportAfterUpdate(
        'test-server',
        {
          httpUrl: 'http://test.googleapis.com',
          authProviderType,
          targetAudience: 'test-audience',
          targetServiceAccount: 'mcp@test-project.iam.gserviceaccount.com',
        },
        false,
      ).then(
        // 【補足】resolve したらテスト失敗、reject されたらそのエラー値を取り出す書き方。
        () => expect.unreachable('createTransport should reject'),
        (rejection: unknown) => rejection,
      );

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(
        'Qwen Code was updated in the background and needs to be restarted.\n' +
          'Please exit and restart Qwen Code to use Google authentication for MCP servers.',
      );
      expect((error as Error).cause).toBe(moduleError);
    },
  );
});
