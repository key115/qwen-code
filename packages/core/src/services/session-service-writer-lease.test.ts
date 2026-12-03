/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SessionService.acquireSessionWriterLease()（sessionService.ts）の単体テスト。
// 「ライターリース（writer lease）」は、1 つのセッションのトランスクリプト（.jsonl）に同時に書き込める
// プロセスを 1 つに制限する排他ロック。実体は session-writer-lease.ts の SessionWriterLease で、
// ロックファイルは getSessionWriterLockPath(runtimeBaseDir, sessionId) の位置に作られる。
// ここでは次の 2 点を確認する:
// 1. ロックが SessionService に渡した runtimeBaseDir 配下に作られ、2 つ目の取得は競合エラーになること
// 2. 不正なセッション ID（パストラバーサル `../` など）はロックディレクトリを作る前に拒否されること
// 実ファイルシステム（OS の一時ディレクトリ）を使い、モックは使わない。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionService } from './sessionService.js';
import {
  getSessionWriterLockPath,
  SessionWriterConflictError,
  SessionWriterUnavailableError,
} from './session-writer-lease.js';

// 【補足】テストごとに作った一時ディレクトリを記録し、afterEach でまとめて削除する（後片付け用）。
const temporaryDirectories = new Set<string>();

afterEach(async () => {
  await Promise.all(
    [...temporaryDirectories].map((directory) =>
      fs.rm(directory, { recursive: true, force: true }),
    ),
  );
  temporaryDirectories.clear();
});

// 【補足】テスト用に「ワークスペース」と「ランタイム基準ディレクトリ（runtimeBaseDir）」を分けて作り、
// SessionService を生成するヘルパー。runtimeBaseDir を明示的に渡すことで、ロックが
// ホームディレクトリ（~/.qwen 等）ではなくこの一時ディレクトリに作られることを検証できる。
// runtimeBaseDir 自体はまだ作らない（2 つ目のテストで「作られていないこと」を確認するため）。
async function createService(): Promise<{
  runtimeBaseDir: string;
  service: SessionService;
}> {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), 'qwen-session-service-lease-'),
  );
  temporaryDirectories.add(root);
  const runtimeBaseDir = path.join(root, 'runtime');
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(workspace, { recursive: true });
  return {
    runtimeBaseDir,
    service: new SessionService(workspace, { runtimeBaseDir }),
  };
}

describe('SessionService.acquireSessionWriterLease', () => {
  // 【補足】1 回目の取得でロックファイルが runtimeBaseDir 配下に存在すること、
  // 同じセッションに対する 2 回目の取得が SessionWriterConflictError で拒否されることを確認する。
  // reclaimPolicy: 'never' は「死んだプロセスの古いロックでも回収しない」設定で、
  // 競合判定が回収処理に左右されないようにしている。最後に release() でロックを解放する。
  it('uses the service runtime root and rejects a second writer', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440000';
    const { runtimeBaseDir, service } = await createService();
    const lease = await service.acquireSessionWriterLease(sessionId, {
      processKind: 'daemon',
      reclaimPolicy: 'never',
    });

    await expect(
      fs.stat(getSessionWriterLockPath(runtimeBaseDir, sessionId)),
    ).resolves.toBeDefined();
    await expect(
      service.acquireSessionWriterLease(sessionId, {
        processKind: 'daemon',
        reclaimPolicy: 'never',
      }),
    ).rejects.toThrow(SessionWriterConflictError);

    await lease.release();
  });

  // 【補足】'../invalid' のような ID をそのままパスに使うと runtimeBaseDir の外にファイルを作れてしまう
  // （パストラバーサル）。SessionWriterUnavailableError で拒否されるだけでなく、ロック用ディレクトリが
  // 1 つも作られていない（stat が ENOENT）ことまで確認し、検証がファイル操作より先に行われることを保証する。
  it('rejects an invalid id before creating the lock directory', async () => {
    const { runtimeBaseDir, service } = await createService();

    await expect(
      service.acquireSessionWriterLease('../invalid', {
        processKind: 'daemon',
        reclaimPolicy: 'never',
      }),
    ).rejects.toThrow(SessionWriterUnavailableError);
    await expect(
      fs.stat(path.dirname(getSessionWriterLockPath(runtimeBaseDir, 'valid'))),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
