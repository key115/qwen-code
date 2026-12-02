/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionWriterLease } from '../services/session-writer-lease.js';
import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';

// 【補足】このファイルの役割: local-jsonl-managed-session-journal-store.ts の
// LocalJsonlManagedSessionJournalStore（マネージドセッションのジャーナルをローカル JSONL
// トランスクリプトに保存する実装）の単体テスト。実ファイルシステム上の一時ディレクトリを使い、
// (1) 追記レコードの JSONL エンコード形式が従来どおりであること、
// (2) open() で自前取得したライターリース（SessionWriterLease）が abort() で解放されること、
// (3) 外部から渡された（採用した）リースは abort() で解放されないこと、を検証する。
// 本番での利用元は packages/core/src/config/config.ts と managed-session-authority.ts。

// 【補足】テスト共通のセッション ID とセッションキー（テナント/ワークスペース/セッションの 3 つ組）。
// temporaryDirectories は各テストで作った一時ディレクトリを記録し、afterEach で必ず削除するための集合。
const sessionId = '550e8400-e29b-41d4-a716-446655440000';
const sessionKey = { tenantId: 't1', workspaceId: 'w1', sessionId };
const temporaryDirectories = new Set<string>();

afterEach(async () => {
  for (const directory of temporaryDirectories) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

// 【補足】テスト用ワークスペースを作るヘルパー。OS の一時ディレクトリ配下に
// runtime/projects/test/chats/<sessionId>.jsonl というレイアウトを用意し、
// ランタイム基準ディレクトリとトランスクリプトのパスを返す（ファイル自体はまだ作らない）。
async function workspace(): Promise<{
  runtimeBaseDir: string;
  transcriptPath: string;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-managed-store-'));
  temporaryDirectories.add(root);
  const runtimeBaseDir = path.join(root, 'runtime');
  const transcriptPath = path.join(
    runtimeBaseDir,
    'projects',
    'test',
    'chats',
    `${sessionId}.jsonl`,
  );
  await fs.mkdir(runtimeBaseDir, { recursive: true });
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  return { runtimeBaseDir, transcriptPath };
}

describe('local JSONL Managed Session journal store', () => {
  // 【補足】appendTransaction() が各レコードを JSON.stringify して 1 行ずつ（末尾改行付き）書くという
  // 従来形式を保っているかを検証する。形式が変わると既存のトランスクリプトと互換性が失われるため。
  // さらに read() の集計を確認する: コミットマーカーが無いので committed=0、マネージドジャーナル以外の
  // レコード（foreignRecords）が 2 件、そのうち実行エンジン宣言（session_execution_engine）が 1 件。
  // 最後に seal() で封印してリースを手放す（後始末）。
  it('preserves the historical JSONL encoding for a transaction batch', async () => {
    const paths = await workspace();
    const handle = await new LocalJsonlManagedSessionJournalStore({
      ...paths,
      sessionId,
    }).open({ sessionKey });
    const records = [
      {
        uuid: 'record-1',
        subtype: 'session_execution_engine',
        systemPayload: { version: 1, engine: 'managed' },
      },
      { uuid: 'record-2', subtype: 'pre-header-metadata', value: 1 },
    ];

    await handle.appendTransaction(records);

    expect(await fs.readFile(paths.transcriptPath, 'utf8')).toBe(
      `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
    );
    await expect(handle.read()).resolves.toMatchObject({
      committed: 0,
      foreignRecords: 2,
      engineRecords: 1,
      lastRecordUuid: 'record-2',
    });
    await handle.seal({
      lastCommitSequence: 0,
      committedPrefixHash: '0'.repeat(64),
    });
  });

  // 【補足】open() がリースを自前で取得した場合、abort() でそのリースが解放されることを検証する。
  // 解放されていなければ後続の SessionWriterLease.acquire() が失敗（例外）するので、
  // 「後継ライターが取得できること」で解放を確認している。
  it('releases a writer acquired by an aborted open', async () => {
    const paths = await workspace();
    const handle = await new LocalJsonlManagedSessionJournalStore({
      ...paths,
      sessionId,
    }).open({ sessionKey });

    await handle.abort();

    const successor = await SessionWriterLease.acquire({
      ...paths,
      sessionId,
    });
    await successor.release();
  });

  // 【補足】呼び出し側が取得したリースを options.lease で渡した（採用した）場合、ハンドルはリースを
  // 所有しないので abort() しても解放しないことを検証する。所有者（呼び出し側）が最後に自分で release する。
  it('leaves an adopted writer with its owner when aborting', async () => {
    const paths = await workspace();
    const lease = await SessionWriterLease.acquire({
      ...paths,
      sessionId,
    });
    const handle = await new LocalJsonlManagedSessionJournalStore({
      ...paths,
      sessionId,
      lease,
    }).open({ sessionKey });

    await handle.abort();

    expect(lease.isReleased).toBe(false);
    await lease.release();
  });
});
