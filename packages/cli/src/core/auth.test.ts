/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/cli/src/core/auth.ts の performInitialAuth()（CLI 起動時の
// 初回自動認証）を検証するユニットテスト。実際の認証処理 Config.refreshAuth() はモック（vi.fn）にし、
// 「どの条件で refreshAuth を呼ぶか」「戻り値（エラー文字列 or null）」「テレメトリー logAuth の記録有無」
// だけを確認する。performInitialAuth は packages/cli/src/core/initializer.ts の initializeApp() から呼ばれ、
// 戻り値は起動時に認証ダイアログを開くかどうかの判断に使われるため、この挙動が崩れると起動 UX に直結する。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { performInitialAuth } from './auth.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';

// 【補足】vi.hoisted() で作った値は vi.mock() のファクトリ（ファイル先頭へ巻き上げられて実行される）
// からも参照できる。account.signedIn を各テストで書き換えることで、Qwen サブスクリプションの
// サインイン状態（QwenSubscriptionSession.isSignedIn()）を自由に切り替えられるようにしている。
const account = vi.hoisted(() => ({ signedIn: true }));
vi.mock('@qwen-code/qwen-code-core/qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    isSignedIn = () => account.signedIn;
  },
}));

// 【補足】テレメトリー送信関数 logAuth をモックに差し替え、認証の成功/失敗が記録されたか
// （呼び出し回数）だけを検証できるようにする。実際の送信は行わない。
const mockLogAuth = vi.fn();
vi.mock('@qwen-code/qwen-code-core/telemetry/loggers.js', () => ({
  logAuth: (...args: unknown[]) => mockLogAuth(...args),
}));

describe('performInitialAuth', () => {
  // 【補足】Config 全体を作るのは重いため、performInitialAuth が使う refreshAuth だけを持つ
  // 最小オブジェクトで代用する。呼び出し時は `as never` で型チェックを回避している
  // （TS の never はどの型にも代入可能。Java でいう無検査キャストに近い使い方）。
  let mockConfig: {
    refreshAuth: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    account.signedIn = true;
    mockConfig = {
      refreshAuth: vi.fn(),
    };
  });

  // 【補足】認証方式が未選択なら認証を試みず null（＝エラーなし）を返すこと。
  // 起動後に UI の認証ダイアログで方式を選ばせるため、ここで失敗扱いにしてはいけない。
  it('should return null when authType is undefined', async () => {
    const result = await performInitialAuth(mockConfig as never, undefined);

    expect(result).toBeNull();
    expect(mockConfig.refreshAuth).not.toHaveBeenCalled();
    expect(mockLogAuth).not.toHaveBeenCalled();
  });

  // 【補足】ログアウト後（未サインイン）にサブスクリプション認証が設定されていても、
  // 保存済み資格情報でのログインを試みず null を返し、通常のセットアップ画面へ進むこと。
  it('opens normal setup without attempting a saved subscription login after logout', async () => {
    account.signedIn = false;
    expect(
      await performInitialAuth(mockConfig as never, AuthType.QWEN_SUBSCRIPTION),
    ).toBeNull();
    expect(mockConfig.refreshAuth).not.toHaveBeenCalled();
    expect(mockLogAuth).not.toHaveBeenCalled();
  });

  // 【補足】起動中に資格情報が消えた（別プロセスでログアウト等、'session_changed'）場合は
  // セッション期限切れ扱いとなり、エラーとして表示もテレメトリー記録もしないことを確認する。
  // 利用者が明示的に操作していない「暗黙のログイン」の失敗でエラーを出すと混乱を招くため。
  it('does not report an implicit subscription login failure when credentials disappear during startup', async () => {
    mockConfig.refreshAuth.mockRejectedValue(
      new SubscriptionOAuthError('session_changed'),
    );
    expect(
      await performInitialAuth(mockConfig as never, AuthType.QWEN_SUBSCRIPTION),
    ).toBeNull();
    expect(mockLogAuth).not.toHaveBeenCalled();
  });

  // 【補足】認証成功時は null を返し、refreshAuth に (authType, isInitialAuth=true, undefined, undefined)
  // が渡され、成功イベントが 1 回記録されることを確認する。
  it('should return null on successful authentication', async () => {
    mockConfig.refreshAuth.mockResolvedValue(undefined);

    const result = await performInitialAuth(
      mockConfig as never,
      'api_key' as never,
    );

    expect(result).toBeNull();
    expect(mockConfig.refreshAuth).toHaveBeenCalledWith(
      'api_key',
      true,
      undefined,
      undefined,
    );
    expect(mockLogAuth).toHaveBeenCalledTimes(1);
  });

  // 【補足】第 3・4 引数（起動時フォールバック用モデル名、一覧外モデルの許可フラグ）が
  // そのまま refreshAuth に転送されることを確認する。
  it('passes the subscription startup model options to initial auth', async () => {
    await expect(
      performInitialAuth(
        mockConfig as never,
        AuthType.QWEN_SUBSCRIPTION,
        'qwen3.8-max',
        true,
      ),
    ).resolves.toBeNull();
    expect(mockConfig.refreshAuth).toHaveBeenCalledExactlyOnceWith(
      AuthType.QWEN_SUBSCRIPTION,
      true,
      'qwen3.8-max',
      true,
    );
  });

  // 【補足】refreshAuth が例外を投げたら、例外を外に漏らさず「Failed to login. Message: …」形式の
  // 文字列を返し、失敗イベントを 1 回記録することを確認する。
  it('should return error message on authentication failure', async () => {
    mockConfig.refreshAuth.mockRejectedValue(new Error('Invalid API key'));

    const result = await performInitialAuth(
      mockConfig as never,
      'api_key' as never,
    );

    expect(result).toBe('Failed to login. Message: Invalid API key');
    expect(mockLogAuth).toHaveBeenCalledTimes(1);
  });
});
