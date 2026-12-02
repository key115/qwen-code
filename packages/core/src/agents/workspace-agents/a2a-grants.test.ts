/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: a2a-grants.ts（外部の A2A 呼び出し元に「特定のエージェントへの依頼」を
// 許可する権限付与 (grant) の発行・照合・失効）の単体テスト。
// grant はデーモンの管理トークンとは別物で、管理権限を外部に渡さずに特定エージェントへのアクセスだけを許す。
// 秘密値 (secret) は発行時に一度だけ返し、ディスクにはハッシュ（ダイジェスト）だけを保存する。
// 本体の利用者: packages/cli/src/serve/routes/workspace-agents.ts（発行・一覧・失効の管理 API）、
// packages/core/src/agents/workspace-agents/a2a-server.ts（リクエスト受信時の照合）。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Storage } from '../../config/storage.js';
import {
  checkA2AGrant,
  issueA2AGrant,
  listA2AGrants,
  revokeA2AGrant,
} from './a2a-grants.js';
import { getWorkspaceFilePath } from './store.js';

// 【補足】ワークスペースの識別に使うプロジェクトルート（実在しなくてよい）と、時刻を固定するための基準時刻 T0。
const PROJECT_ROOT = '/a2a-grants-test';
const T0 = 1_000_000;

let runtimeDir: string;

// 【補足】ファイル直下の beforeEach/afterEach は、このファイル内のすべてのテストに適用される。
// ランタイム基準ディレクトリを一時ディレクトリへ向けて、実環境の状態ファイルを汚さないようにする。
beforeEach(async () => {
  runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'a2a-grants-test-'));
  Storage.setRuntimeBaseDir(runtimeDir);
});

afterEach(async () => {
  Storage.setRuntimeBaseDir(null);
  await fs.rm(runtimeDir, { recursive: true, force: true });
});

// 【補足】share_1 → ag_lead の grant を時刻 T0 で発行するヘルパー。expiresAt 指定時だけ有効期限を付ける
// （`...(cond ? { expiresAt } : {})` は条件付きでプロパティを追加するスプレッド構文のイディオム）。
const issue = (expiresAt?: number) =>
  issueA2AGrant(
    PROJECT_ROOT,
    {
      callerId: 'share_1',
      agentId: 'ag_lead',
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    },
    T0,
  );

describe('A2A grants', () => {
  // 【補足】検証内容: 発行した秘密値が十分な長さを持ち、ディスク上のファイルに平文で含まれないこと、
  // 一覧 API の結果にもハッシュ (secretHash) が含まれないこと（漏えい時の被害を限定するため）。
  it('keeps only a hash of the secret on disk and never lists it', async () => {
    const { secret } = await issue();
    const onDisk = await fs.readFile(
      getWorkspaceFilePath(PROJECT_ROOT),
      'utf8',
    );

    expect(secret.length).toBeGreaterThan(30);
    expect(onDisk).not.toContain(secret);
    const listed = await listA2AGrants(PROJECT_ROOT);
    expect(listed).toEqual([
      expect.objectContaining({ callerId: 'share_1', agentId: 'ag_lead' }),
    ]);
    expect(JSON.stringify(listed)).not.toContain('secretHash');
  });

  // 【補足】検証内容: 照合は秘密値・対象エージェント・有効期限をすべて確認し、失敗理由を
  // bad_secret / no_grant / expired で返すこと。期限ちょうど (T0 + 1000) の時刻は期限切れ扱い。
  it('checks the secret, the agent and the expiry', async () => {
    const { secret } = await issue(T0 + 1000);
    const check = (
      overrides: Partial<{ secret: string; agentId: string }>,
      now = T0,
    ) =>
      checkA2AGrant(
        PROJECT_ROOT,
        {
          callerId: 'share_1',
          agentId: 'ag_lead',
          secret,
          ...overrides,
        },
        now,
      );

    await expect(check({})).resolves.toMatchObject({ ok: true });
    await expect(check({ secret: `${secret}x` })).resolves.toEqual({
      ok: false,
      reason: 'bad_secret',
    });
    await expect(check({ agentId: 'ag_other' })).resolves.toEqual({
      ok: false,
      reason: 'no_grant',
    });
    await expect(check({}, T0 + 1000)).resolves.toEqual({
      ok: false,
      reason: 'expired',
    });
  });

  // 【補足】検証内容: 発行時刻に NaN や ±Infinity を渡すと例外で拒否し、既存のファイル内容も
  // 既存 grant の有効性も変わらないこと（不正な時刻で期限計算が壊れたレコードを残さない）。
  it.each([NaN, Infinity, -Infinity])(
    'rejects creation time %s without damaging existing grants',
    async (now) => {
      const { secret } = await issue();
      const file = getWorkspaceFilePath(PROJECT_ROOT);
      const before = await fs.readFile(file, 'utf8');
      await expect(
        issueA2AGrant(
          PROJECT_ROOT,
          { callerId: 'share_1', agentId: 'ag_lead' },
          now,
        ),
      ).rejects.toThrow('finite timestamp');
      expect(await fs.readFile(file, 'utf8')).toBe(before);
      await expect(
        checkA2AGrant(
          PROJECT_ROOT,
          { callerId: 'share_1', agentId: 'ag_lead', secret },
          T0,
        ),
      ).resolves.toMatchObject({ ok: true });
    },
  );

  // 【補足】検証内容: 失効 (revoke) した後は、同じ秘密値でも no_grant として拒否されること。
  it('stops working once revoked', async () => {
    const { secret } = await issue();
    const input = {
      callerId: 'share_1',
      agentId: 'ag_lead',
      secret,
    };

    await expect(checkA2AGrant(PROJECT_ROOT, input, T0)).resolves.toMatchObject(
      { ok: true },
    );
    await expect(
      revokeA2AGrant(PROJECT_ROOT, { callerId: 'share_1', agentId: 'ag_lead' }),
    ).resolves.toBe(true);
    await expect(checkA2AGrant(PROJECT_ROOT, input, T0)).resolves.toEqual({
      ok: false,
      reason: 'no_grant',
    });
  });
});
