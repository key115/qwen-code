/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder（Alibaba 系のコーディングサービス）の OAuth 認証情報を
// ファイルに保存する QoderCredentialStore（./credential-store.ts）の単体テスト。
// 本番では ~/.qwen/qoder_oauth_creds.json にリージョン（global / cn）ごとに 1 件の
// アカウント情報（アクセストークン・リフレッシュトークン等）を保存する。
// ストアは qoder/api/client/impl/auth/auth.ts や qoderClientFactory.ts から使われる。
// テストは実ファイルシステム上の一時ディレクトリ（os.tmpdir()）を使い、モックは使わない。
// 検証観点: ファイルが無い/壊れている場合の挙動、パーミッション 0600、
// 再ログイン時のタイムスタンプ、要約（summary）にトークンが漏れないこと、バージョン検査。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  QoderCredentialError,
  QoderCredentialStore,
  readQoderCredentials,
} from './credential-store.js';
import type { QoderAccountInput } from './account.js';

let tempDir: string;
let credentialsPath: string;

// 【補足】各テストごとに専用の一時ディレクトリを作り（mkdtemp）、終了時に再帰削除する。
// テスト間でファイルの状態が混ざらないようにするため。
beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qoder-creds-'));
  credentialsPath = path.join(tempDir, 'qoder_oauth_creds.json');
});

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

// 【補足】テスト用アカウント入力を作るファクトリ関数。既定値に overrides を上書きする。
// Partial<T> は「T の全プロパティを省略可能にした型」（Java のビルダーで一部だけ設定するイメージ）。
// `...overrides` はスプレッド構文で、後に書いた値が前の値を上書きする。
function account(
  overrides: Partial<QoderAccountInput> = {},
): QoderAccountInput {
  return {
    region: 'global',
    userId: 'user-1',
    userName: 'Ada',
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    expiresAt: 2_000_000_000_000,
    ...overrides,
  };
}

describe('QoderCredentialStore', () => {
  // 【補足】初回起動（まだ一度もログインしていない）ではファイルが存在しない。
  // その場合も例外にせず「アカウント 0 件」の空スナップショットを返すことを確認する。
  it('treats a missing file as an empty snapshot', async () => {
    const snapshot = await readQoderCredentials(credentialsPath);
    expect(snapshot).toEqual({ version: 1, accounts: {} });
  });

  // 【補足】global と cn の 2 リージョンを保存し、両方が別レコードとして読めることと、
  // ファイルのパーミッションが 0o600（所有者のみ読み書き可）であることを検証する。
  // トークンを含むファイルなので、他の OS ユーザーから読めないことがセキュリティ上重要。
  // `stat.mode & 0o777` はファイル種別ビットを除いた権限ビットだけを取り出すビット演算。
  it('persists one private record per region', async () => {
    const store = new QoderCredentialStore({
      filePath: credentialsPath,
      now: () => 1_000,
    });
    await store.upsert(account());
    await store.upsert(account({ region: 'cn', userId: 'user-2' }));

    const stat = await fs.stat(credentialsPath);
    expect(stat.mode & 0o777).toBe(0o600);

    const snapshot = await store.read();
    expect(snapshot.accounts.global?.accessToken).toBe('access-1');
    expect(snapshot.accounts.cn?.userId).toBe('user-2');
  });

  // 【補足】同じリージョンで再ログイン（upsert の 2 回目）した場合、
  // createdAt（初回作成時刻）は維持され、updatedAt と userName は新しい値になることを確認する。
  // now オプションで時刻関数を差し替え、Date.now に依存しない決定的なテストにしている。
  it('preserves createdAt and updates updatedAt on re-login', async () => {
    let now = 1_000;
    const store = new QoderCredentialStore({
      filePath: credentialsPath,
      now: () => now,
    });
    const first = await store.upsert(account({ userName: 'Ada' }));
    now = 2_000;
    const second = await store.upsert(account({ userName: 'Grace' }));

    expect(second.createdAt).toBe(first.createdAt);
    expect(second.updatedAt).toBe(2_000);
    expect(second.userName).toBe('Grace');
  });

  // 【補足】listSummaries() は UI 表示やログ用の要約で、トークン類を含んではいけない。
  // JSON 文字列化した結果にアクセストークン/リフレッシュトークンの値が現れないことで、
  // 秘密情報の漏えいがないことを確認している。
  it('returns summaries without credentials', async () => {
    const store = new QoderCredentialStore({ filePath: credentialsPath });
    await store.upsert(account());
    const summaries = await store.listSummaries();

    expect(summaries.global).toEqual({
      region: 'global',
      userId: 'user-1',
      userName: 'Ada',
      expiresAt: 2_000_000_000_000,
    });
    expect(JSON.stringify(summaries)).not.toContain('access-1');
    expect(JSON.stringify(summaries)).not.toContain('refresh-1');
  });

  // 【補足】JSON として壊れたファイルは例外にせず空扱いにする（再ログインで復旧できるように）。
  it('ignores a corrupted file', async () => {
    await fs.writeFile(credentialsPath, '{not json', 'utf8');
    const snapshot = await readQoderCredentials(credentialsPath);
    expect(snapshot.accounts).toEqual({});
  });

  // 【補足】一方、未知のバージョン（例: 将来の新形式 99）は「壊れている」のではなく
  // 「読めない新しい形式」なので、黙って空扱いにして上書きしないよう QoderCredentialError で拒否する。
  // `rejects.toBeInstanceOf` は Promise が指定クラスの例外で reject されることを検証する。
  it('rejects an unsupported credential version', async () => {
    await fs.writeFile(
      credentialsPath,
      JSON.stringify({ version: 99, accounts: {} }),
      'utf8',
    );
    await expect(readQoderCredentials(credentialsPath)).rejects.toBeInstanceOf(
      QoderCredentialError,
    );
  });

  // 【補足】必須フィールドが欠けた global エントリは捨て、正しい cn エントリだけ残すことを確認する。
  // 1 件の不正データでファイル全体が使えなくなるのを防ぐための仕様。
  it('drops malformed account entries but keeps valid ones', async () => {
    await fs.writeFile(
      credentialsPath,
      JSON.stringify({
        version: 1,
        accounts: {
          global: { region: 'global', userId: 'broken' },
          cn: {
            region: 'cn',
            userId: 'user-2',
            userName: 'Grace',
            accessToken: 'access-2',
            refreshToken: 'refresh-2',
            expiresAt: 1,
            createdAt: 1,
            updatedAt: 1,
          },
        },
      }),
      'utf8',
    );

    const snapshot = await readQoderCredentials(credentialsPath);
    expect(snapshot.accounts.global).toBeUndefined();
    expect(snapshot.accounts.cn?.userId).toBe('user-2');
  });
});
