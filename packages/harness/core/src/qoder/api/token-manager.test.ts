/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: QoderTokenManager（./token-manager.ts）のテスト。
// トークンマネージャーは API 呼び出し時に「使える」アクセストークンを返す責務を持ち、
// 期限切れならリフレッシュしてから返す。本番では qoder/api/client/pipeline/valve/authValve.ts
// （リクエストに認証ヘッダーを付ける処理）や qoderClientFactory.ts から使われる。
// テストでは実ファイルの QoderCredentialStore（一時ディレクトリ）を使い、
// リフレッシュ処理（refreshAccount）だけを vi.fn() で差し替えて呼び出し回数を検証する（依存性注入）。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toQoderAccountSummary, type QoderAccountInput } from './account.js';
import { QoderCredentialStore } from './credential-store.js';
import { QoderTokenManager } from './token-manager.js';

let tempDir: string;
let store: QoderCredentialStore;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qoder-token-'));
  store = new QoderCredentialStore({
    filePath: path.join(tempDir, 'qoder_oauth_creds.json'),
  });
  QoderTokenManager.resetForTests();
});

// 【補足】QoderTokenManager は認証情報ファイルごとにインスタンスを共有する（static なレジストリ）。
// 前のテストのインスタンスが残らないよう、前後で resetForTests() を呼んでクリアしている。
afterEach(async () => {
  QoderTokenManager.resetForTests();
  await fs.rm(tempDir, { recursive: true, force: true });
});

// 【補足】既定では 1 時間後に期限切れになる（＝現時点では有効な）アカウント入力を作る。
function account(
  overrides: Partial<QoderAccountInput> = {},
): QoderAccountInput {
  return {
    region: 'global',
    userId: 'user-1',
    userName: 'Ada',
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    expiresAt: Date.now() + 60 * 60 * 1_000,
    ...overrides,
  };
}

describe('QoderTokenManager', () => {
  // 【補足】有効期限内のトークンはそのまま返し、不要なリフレッシュ（ネットワーク呼び出し）をしない。
  it('reuses a usable cached token without refreshing', async () => {
    await store.upsert(account());
    const refreshAccount = vi.fn();
    const manager = QoderTokenManager.forRegion('global', {
      credentialStore: store,
      refreshAccount,
    });

    await expect(manager.getAccessToken()).resolves.toBe('access-1');
    expect(refreshAccount).not.toHaveBeenCalled();
  });

  // 【補足】期限切れ（1 秒前に失効）のトークンなら、注入された refreshAccount を 1 回呼ぶ。
  // 偽の refreshAccount は本物と同じく新しいトークン（access-2）をストアに保存し、
  // マネージャーがストアを読み直して新トークンを返すことを確認する。
  it('refreshes an expired token through the injected strategy', async () => {
    await store.upsert(account({ expiresAt: Date.now() - 1_000 }));
    const refreshAccount = vi.fn(async (_region, options) => {
      const record = await options.credentialStore.upsert(
        account({ accessToken: 'access-2', expiresAt: Date.now() + 3_600_000 }),
      );
      return toQoderAccountSummary(record);
    });
    const manager = QoderTokenManager.forRegion('global', {
      credentialStore: store,
      refreshAccount,
    });

    await expect(manager.getAccessToken()).resolves.toBe('access-2');
    expect(refreshAccount).toHaveBeenCalledTimes(1);
  });

  // 【補足】forceRefresh() は期限内でも必ずリフレッシュする。
  // 【推測】サーバーが 401 を返した（トークンが失効扱いになった）ときの再試行に使われる。
  it('forces a refresh even when the cached token is usable', async () => {
    await store.upsert(account());
    const refreshAccount = vi.fn(async (_region, options) => {
      const record = await options.credentialStore.upsert(
        account({ accessToken: 'access-2', expiresAt: Date.now() + 3_600_000 }),
      );
      return toQoderAccountSummary(record);
    });
    const manager = QoderTokenManager.forRegion('global', {
      credentialStore: store,
      refreshAccount,
    });

    await expect(manager.forceRefresh()).resolves.toBe('access-2');
    expect(refreshAccount).toHaveBeenCalledTimes(1);
  });

  // 【補足】アカウントが保存されていなければ invalid_grant で reject し、呼び出し側にサインインを促させる。
  it('requires sign-in when no account is stored', async () => {
    const manager = QoderTokenManager.forRegion('global', {
      credentialStore: store,
      refreshAccount: vi.fn(),
    });

    await expect(manager.getAccessToken()).rejects.toMatchObject({
      code: 'invalid_grant',
    });
  });

  // 【補足】同じ認証情報ファイル・リージョンに対しては同一インスタンスを返す（toBe は参照の同一性）。
  // インスタンスが 1 つなら、並行リクエストが同時にリフレッシュを走らせる二重更新を防ぎやすい。
  it('reuses one manager per credential file', () => {
    const first = QoderTokenManager.forRegion('global', {
      credentialStore: store,
    });
    const second = QoderTokenManager.forRegion('global', {
      credentialStore: store,
    });

    expect(second).toBe(first);
  });
});
