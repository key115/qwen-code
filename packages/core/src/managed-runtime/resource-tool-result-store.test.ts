/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: resource-tool-result-store.ts の ResourceToolResultSegmentStore を検証するテスト。
// シェル出力をセグメント単位で永続リソースに公開・封印（seal）し、別インスタンスのリーダーから
// 範囲読み出しできること、改ざん検出・冪等な再試行・競合の拒否が正しく働くことを確認する。
// - 永続リソースストアは resources() で一時ディレクトリ上の簡易実装（ファイル 1 個 = リソース 1 個）として用意する。
// - 本番では packages/cli/src/serve/hosted-shell-publisher.ts などがこのストアを使う。
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  ResourceToolResultSegmentStore,
  type DurableToolResultResourceStore,
} from './resource-tool-result-store.js';
import { LocalShellResultCapture } from './local-shell-result-capture.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
const hash = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');
// 【補足】テスト用の DurableToolResultResourceStore 実装。
// - publish: flag 'wx'（既存なら失敗）で書き込み、既存ファイルと内容が同一なら成功扱い（冪等）、異なれば競合エラー。
// - read: リソース ID のファイルをそのまま読む（検証はストア側の責務）。
async function resources(): Promise<DurableToolResultResourceStore> {
  const root = await mkdtemp(path.join(tmpdir(), 'hosted-result-store-'));
  roots.push(root);
  return {
    async publish(kind, bytes, resourceId = randomUUID()) {
      const ref = {
        resourceId,
        kind,
        schemaVersion: 1,
        byteLength: bytes.length,
        digest: hash(bytes),
      };
      const file = path.join(root, resourceId);
      try {
        await writeFile(file, bytes, { flag: 'wx' });
      } catch {
        const prior = await readFile(file);
        if (!prior.equals(bytes)) throw new Error('Resource conflict.');
      }
      return ref;
    },
    async read(ref: ManagedSessionDurableRef) {
      return readFile(path.join(root, ref.resourceId));
    },
  };
}

// 【補足】キャプチャの識別情報（テナント・セッション・ターン・実行呼び出し・キャプチャ ID 等）。
// 読み出し時の expectedIdentity と照合され、他セッションからの読み出しを拒否するために使われる。
const identity = {
  tenantId: 'tenant',
  sessionId: 'session',
  turnId: 'turn',
  executionCallId: 'execution',
  callId: 'call',
  invocationDigest: 'digest',
  bindingGeneration: '1',
  captureId: 'capture',
  revision: 1,
};

// 【補足】書き込み側（producer）を close した後に新しいリーダーを作っても、マニフェスト経由で範囲を読み出せることを確認する。
// 1. 1MiB × 2 + 末尾データ（NUL 文字を含む）を stdout に、別データを stderr に書き、finalize で封印。
//    プレビューは一部のみなので previewTruncated: true になる。
// 2. セグメント境界をまたぐ範囲（1 個目の末尾 3 バイト + tail）を読み、期待どおりのバイト列になる。
// 3. 異なる sessionId を期待値に渡すと 'refused'（他セッションのデータは読ませない）。
// 4. read をモックして 1MiB セグメントの先頭バイトを反転させると、ダイジェスト検証で 'Corrupt' 例外になる。
it('verifies raw bytes, seals and pages with a fresh reader after the producer closes', async () => {
  const durable = await resources();
  const store = new ResourceToolResultSegmentStore(durable);
  const capture = new LocalShellResultCapture(store, durable, identity);
  const unit = Buffer.alloc(1024 * 1024, 0x91);
  const tail = Buffer.from('independent-tail\0');
  capture.setStarted(1);
  await capture.write('stdout', unit);
  await capture.write('stdout', unit);
  await capture.write('stdout', tail);
  await capture.write('stderr', Buffer.from('separate stderr'));
  await capture.finish('stdout', true);
  await capture.finish('stderr', true);
  capture.setProcessResult({
    rawOutput: Buffer.alloc(8192),
    output: '',
    exitCode: 0,
    signal: null,
    error: null,
    aborted: false,
    pid: 1,
    executionMethod: 'child_process',
  });
  const result = await capture.finalize('success', [{ text: 'preview' }]);
  expect(result.capture).toMatchObject({
    captureStatus: 'complete',
    previewTruncated: true,
  });
  const manifestRef = result.capture!.manifest!;
  await store.close();
  const reader = new ResourceToolResultSegmentStore(durable);
  const read = await reader.readRange({
    manifestRef,
    expectedIdentity: identity,
    streamId: 'stdout',
    offset: unit.length * 2 - 3,
    length: tail.length + 3,
  });
  expect(read.status).toBe('ok');
  if (read.status === 'ok')
    expect(read.result).toEqual(Buffer.concat([unit.subarray(0, 3), tail]));
  expect(
    (
      await reader.readRange({
        manifestRef,
        expectedIdentity: { ...identity, sessionId: 'foreign' },
        streamId: 'stdout',
        offset: 0,
        length: 1,
      })
    ).status,
  ).toBe('refused');
  // 【補足】bind で元の read を退避してからスパイで差し替え、取得後のバイトを改ざんする（破損データの再現）。
  const original = durable.read.bind(durable);
  vi.spyOn(durable, 'read').mockImplementation(async (ref) => {
    const bytes = await original(ref);
    if (ref.byteLength === unit.length) bytes[0] ^= 1;
    return bytes;
  });
  await expect(
    reader.readRange({
      manifestRef,
      expectedIdentity: identity,
      streamId: 'stdout',
      offset: 0,
      length: 1,
    }),
  ).rejects.toThrow('Corrupt');
  await reader.close();
});

// 【補足】公開リクエストの応答が失われた（実際は保存済みだが呼び出し側には例外が返った）場合の挙動を確認する。
// - 失敗時は prefix（確定済みセグメント数）を進めない（segmentCount: 0 のまま）。
// - 同じリクエストを再試行すると、決定的な同一リソース ID への再公開になり成功する（冪等）。
// - 同じ ordinal で内容を変えた公開や、順序を飛ばした ordinal 2 は 'refused'。
// - 正しいダイジェストでの seal は成功、異なるダイジェストでの再 seal は managed_tool_result_conflict で拒否。
// - 封印後の追加公開（ordinal 1）も拒否される。
it('does not advance its prefix on a lost publication reply and safely retries the same immutable ID', async () => {
  const durable = await resources();
  const publish = durable.publish.bind(durable);
  let fail = true;
  // 【補足】1 回目だけ「保存は成功したが応答が失われた」状況を再現する（publish 実行後に例外を投げる）。
  vi.spyOn(durable, 'publish').mockImplementation(async (...args) => {
    const ref = await publish(...args);
    if (fail) {
      fail = false;
      throw new Error('reply lost');
    }
    return ref;
  });
  const store = new ResourceToolResultSegmentStore(durable);
  const request = {
    captureId: 'capture',
    streamId: 'stdout',
    ordinal: 0,
    bytes: Buffer.from('abc'),
  };
  await expect(store.publish(request)).rejects.toThrow('reply lost');
  expect(
    await store.prefix({ captureId: 'capture', streamId: 'stdout' }),
  ).toMatchObject({ result: { segmentCount: 0 } });
  expect(await store.publish(request)).toMatchObject({
    status: 'ok',
    result: { byteLength: 3 },
  });
  expect(
    await store.publish({ ...request, bytes: Buffer.from('changed') }),
  ).toMatchObject({ status: 'refused' });
  expect(await store.publish({ ...request, ordinal: 2 })).toMatchObject({
    status: 'refused',
  });
  expect(
    await store.seal({
      captureId: 'capture',
      streamId: 'stdout',
      segmentCount: 1,
      byteLength: 3,
      digest: hash(request.bytes),
    }),
  ).toMatchObject({ status: 'ok' });
  expect(
    await store.seal({
      captureId: 'capture',
      streamId: 'stdout',
      segmentCount: 1,
      byteLength: 3,
      digest: hash(Buffer.from('changed')),
    }),
  ).toMatchObject({ status: 'refused', code: 'managed_tool_result_conflict' });
  expect(await store.publish({ ...request, ordinal: 1 })).toMatchObject({
    status: 'refused',
  });
  await store.close();
});
