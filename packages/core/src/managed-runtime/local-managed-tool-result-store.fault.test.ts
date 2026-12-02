/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionWriterLease } from '../services/session-writer-lease.js';
import { LocalToolResultSegmentStore } from './local-managed-tool-result-store.js';

// 【補足】このファイルの役割: local-managed-tool-result-store.ts の LocalToolResultSegmentStore
// （ツール結果のセグメントをローカルディスクに耐久保存するストア）について、ディスク障害や
// 書き手・読み手の競合を注入して挙動を検証するテスト。node:fs/promises をモックし、
//   - 書き込み失敗（EIO）、ディレクトリ fsync 失敗（EIO）
//   - 「読み手が見た瞬間だけファイルが無い（stale な ENOENT）」状態と、その隙間での書き手の進行
// を再現して、公開（publish）/ 封印（seal）/ 先頭集計（prefix）が冪等に再試行でき、
// 中途半端な状態を「公開済み」と誤認しないことを確認する。通常系のテストは
// local-managed-tool-result-store.test.ts にある。

// 【補足】障害注入の設定。vi.hoisted() で作るのは、vi.mock() のファクトリがファイル先頭へ巻き上げられ
// （hoist され）通常の変数より先に評価されるため。
//   mode: 'write' = ステージング用 bytes ファイルの作成を 1 回失敗させる、'sync' = target を 'r' で開いた
//         ハンドルの sync()（ディレクトリの fsync）を 1 回失敗させる。
//   target: 障害対象のパス。
//   missingOnce: 設定時、target への lstat を 1 回だけ ENOENT にする。その直前にこのコールバックを実行し、
//                「読み手が存在確認した瞬間には無かったが、直後に書き手が作った」競合を再現する。
const fault = vi.hoisted(() => ({
  mode: '' as '' | 'write' | 'sync',
  target: '',
  missingOnce: undefined as undefined | (() => Promise<void>),
}));

// 【補足】node:fs/promises のモック。実装（actual）をそのまま使いつつ lstat と open だけを包み、
// fault の設定に応じて障害を注入する。各障害は 1 回発火すると自分で解除される（mode = '' など）。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      if (fault.missingOnce && String(args[0]) === fault.target) {
        const beforeMissing = fault.missingOnce;
        fault.missingOnce = undefined;
        await beforeMissing();
        throw Object.assign(new Error('stale missing segment'), {
          code: 'ENOENT',
        });
      }
      return actual.lstat(...args);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const [file, flags] = args;
      if (
        fault.mode === 'write' &&
        flags === 'wx' &&
        String(file).includes('.pending-') &&
        path.basename(String(file)) === 'bytes'
      ) {
        fault.mode = '';
        throw Object.assign(new Error('injected write failure'), {
          code: 'EIO',
        });
      }
      const handle = await actual.open(...args);
      if (
        fault.mode === 'sync' &&
        flags === 'r' &&
        String(file) === fault.target
      ) {
        fault.mode = '';
        vi.spyOn(handle, 'sync').mockRejectedValueOnce(
          Object.assign(new Error('injected sync failure'), { code: 'EIO' }),
        );
      }
      return handle;
    },
  };
});

// 【補足】テスト用セッションキーと、afterEach で閉じる/解放する/削除するために開いたストアの記録。
const key = {
  tenantId: 'tenant-a',
  workspaceId: 'workspace-a',
  sessionId: 'session-a',
};
const opened: Array<{
  root: string;
  store: LocalToolResultSegmentStore;
  lease: SessionWriterLease;
}> = [];

// 【補足】一時ディレクトリにランタイムを作り、セッション書き込みリースを取得して、書き込み可能な
// ストアを開く（openWritable はリース必須）。
async function harness() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-o1b-fault-'));
  const runtimeBaseDir = path.join(root, 'runtime');
  const transcriptPath = path.join(
    runtimeBaseDir,
    'chats',
    `${key.sessionId}.jsonl`,
  );
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  const lease = await SessionWriterLease.acquire({
    runtimeBaseDir,
    sessionId: key.sessionId,
    transcriptPath,
  });
  const store = await LocalToolResultSegmentStore.openWritable({
    lease,
    sessionKey: key,
  });
  opened.push({ root, store, lease });
  return { store, runtimeBaseDir };
}

afterEach(async () => {
  fault.mode = '';
  fault.missingOnce = undefined;
  for (const { root, store, lease } of opened) {
    await store.close();
    await lease.release();
    await fs.rm(root, { recursive: true, force: true });
  }
  opened.length = 0;
});

describe('local tool-result disk faults', () => {
  // 【補足】読み取り専用の読み手が prefix() で走査中、segment-00001 と segment-00002 の存在確認が
  // 連続して「一瞬だけ無い」状態になり、その隙間に書き手がセグメント 1・2 を公開して 3 件で seal する。
  // 読み手は公開済みマーカー（published-NNNNN）を見てセグメントを再確認するので、隙間を
  // 「ストリームの終わり」と誤認せず、3 件・seal 済みと報告することを検証する。
  // 続いてセグメント 0 の中身を壊すと、ダイジェスト不一致として refused になることも確認する。
  it('rechecks a sealed prefix across consecutive stale gaps', async () => {
    const { store, runtimeBaseDir } = await harness();
    const bytes = Buffer.from('first');
    const later = Buffer.from('later');
    const last = Buffer.from('last');
    const request = { captureId: 'capture', streamId: 'stdout' };
    expect(
      (await store.publish({ ...request, ordinal: 0, bytes })).status,
    ).toBe('ok');
    const reader = await LocalToolResultSegmentStore.openReadOnly({
      runtimeBaseDir,
      sessionKey: key,
    });
    fault.target = path.join(
      store.root,
      'capture-capture',
      'stream-stdout',
      'segment-00001',
    );
    fault.missingOnce = async () => {
      expect(
        (await store.publish({ ...request, ordinal: 1, bytes: later })).status,
      ).toBe('ok');
      fault.target = path.join(
        store.root,
        'capture-capture',
        'stream-stdout',
        'segment-00002',
      );
      fault.missingOnce = async () => {
        expect(
          (await store.publish({ ...request, ordinal: 2, bytes: last })).status,
        ).toBe('ok');
        expect(
          (
            await store.seal({
              ...request,
              segmentCount: 3,
              byteLength: bytes.byteLength + later.byteLength + last.byteLength,
              digest: createHash('sha256')
                .update(bytes)
                .update(later)
                .update(last)
                .digest('hex'),
            })
          ).status,
        ).toBe('ok');
      };
    };
    expect(await reader.prefix(request)).toMatchObject({
      status: 'ok',
      result: { segmentCount: 3, sealed: true },
    });
    await fs.writeFile(
      path.join(
        store.root,
        'capture-capture',
        'stream-stdout',
        'segment-00000',
        'bytes',
      ),
      'wrong',
    );
    expect(await reader.prefix(request)).toEqual({
      status: 'refused',
      code: 'managed_tool_result_digest_mismatch',
    });
    await reader.close();
  });

  // 【補足】ストアの root ディレクトリの fsync が失敗した場合、子ディレクトリ（capture-capture）は作られて
  // いても、次の publish で「既に存在する」として fsync を省略せず、親の fsync を再試行することを検証する。
  // 2 回目も注入した失敗で reject され、3 回目で成功する（fsync が確定するまで成功を返さない）。
  it('retries syncing a parent after its child directory already exists', async () => {
    const { store } = await harness();
    const request = {
      captureId: 'capture',
      streamId: 'stdout',
      ordinal: 0,
      bytes: Buffer.from('first'),
    };
    fault.target = store.root;
    fault.mode = 'sync';
    await expect(store.publish(request)).rejects.toThrow(
      'injected sync failure',
    );
    await expect(
      fs.stat(path.join(store.root, 'capture-capture')),
    ).resolves.toBeDefined();
    fault.mode = 'sync';
    await expect(store.publish(request)).rejects.toThrow(
      'injected sync failure',
    );
    expect((await store.publish(request)).status).toBe('ok');
  });

  // 【補足】一時（.pending-*）ディレクトリへの bytes 書き込みが失敗した場合、セグメントは公開されず
  // （prefix は 0 件・未 seal）、同じ要求を再送すれば正常に公開できることを検証する。
  it('does not publish a segment when staging write fails', async () => {
    const { store } = await harness();
    fault.mode = 'write';
    await expect(
      store.publish({
        captureId: 'capture',
        streamId: 'stdout',
        ordinal: 0,
        bytes: Buffer.from('first'),
      }),
    ).rejects.toThrow('injected write failure');
    expect(
      await store.prefix({ captureId: 'capture', streamId: 'stdout' }),
    ).toMatchObject({
      status: 'ok',
      result: { segmentCount: 0, sealed: false },
    });
    expect(
      (
        await store.publish({
          captureId: 'capture',
          streamId: 'stdout',
          ordinal: 0,
          bytes: Buffer.from('first'),
        })
      ).status,
    ).toBe('ok');
  });

  // 【補足】セグメントの配置（rename）自体は済んだが、ストリームディレクトリの fsync が失敗した場合を検証する。
  // bytes はディスク上に存在するが、再送時も「配置済みだから成功」とはせず fsync をやり直し、
  // それが成功して初めて ok を返す。その後の seal も正常に行える。
  it('retries the directory sync before acknowledging an already installed segment', async () => {
    const { store } = await harness();
    fault.target = path.join(store.root, 'capture-capture', 'stream-stdout');
    fault.mode = 'sync';
    const request = {
      captureId: 'capture',
      streamId: 'stdout',
      ordinal: 0,
      bytes: Buffer.from('first'),
    };
    await expect(store.publish(request)).rejects.toThrow(
      'injected sync failure',
    );
    expect(
      await fs.readFile(
        path.join(fault.target, 'segment-00000', 'bytes'),
        'utf8',
      ),
    ).toBe('first');
    fault.mode = 'sync';
    await expect(store.publish(request)).rejects.toThrow(
      'injected sync failure',
    );
    expect((await store.publish(request)).status).toBe('ok');
    expect(
      await store.seal({
        captureId: 'capture',
        streamId: 'stdout',
        segmentCount: 1,
        byteLength: 5,
        digest: createHash('sha256').update('first').digest('hex'),
      }),
    ).toMatchObject({ status: 'ok' });
  });

  // 【補足】上と同じことを seal について検証する。seal/receipt.json は配置済みでも、ディレクトリの fsync が
  // 成功するまでは seal 成功を返さず、再送時に fsync を再試行する。
  it('retries the directory sync before acknowledging an already installed seal', async () => {
    const { store } = await harness();
    const bytes = Buffer.from('first');
    expect(
      (
        await store.publish({
          captureId: 'capture',
          streamId: 'stdout',
          ordinal: 0,
          bytes,
        })
      ).status,
    ).toBe('ok');
    const request = {
      captureId: 'capture',
      streamId: 'stdout',
      segmentCount: 1,
      byteLength: bytes.byteLength,
      digest: createHash('sha256').update(bytes).digest('hex'),
    };
    fault.target = path.join(store.root, 'capture-capture', 'stream-stdout');
    fault.mode = 'sync';
    await expect(store.seal(request)).rejects.toThrow('injected sync failure');
    await expect(
      fs.stat(path.join(fault.target, 'seal', 'receipt.json')),
    ).resolves.toBeDefined();
    fault.mode = 'sync';
    await expect(store.seal(request)).rejects.toThrow('injected sync failure');
    expect((await store.seal(request)).status).toBe('ok');
  });

  // 【補足】読み手の走査ではセグメント 1 とその公開済みマーカーが見えず（1 件と数える）、その直後に書き手が
  // セグメント 1 を公開して 2 件で seal した場合を検証する。読み手は「1 件なのに seal は 2 件」という不一致を
  // 破損とみなすが、読み取り専用モードでは書き手の途中状態を読んだ可能性があるので 1 回だけ走査をやり直し、
  // 2 件・seal 済みと正しく報告する。missingOnce が消費されたこと（障害が実際に発火したこと）も確認する。
  it('rechecks a prefix when the seal lands after the scan', async () => {
    const { store, runtimeBaseDir } = await harness();
    const bytes = Buffer.from('first');
    const later = Buffer.from('later');
    const request = { captureId: 'capture', streamId: 'stdout' };
    expect(
      (await store.publish({ ...request, ordinal: 0, bytes })).status,
    ).toBe('ok');
    const reader = await LocalToolResultSegmentStore.openReadOnly({
      runtimeBaseDir,
      sessionKey: key,
    });
    // The reader misses segment 1 and its marker; the seal then covers both.
    // 読み手はセグメント 1 とそのマーカーを見逃すが、その後の seal は両方（セグメント 0 と 1）を含む。
    fault.target = path.join(
      store.root,
      'capture-capture',
      'stream-stdout',
      'published-00001',
    );
    fault.missingOnce = async () => {
      expect(
        (await store.publish({ ...request, ordinal: 1, bytes: later })).status,
      ).toBe('ok');
      expect(
        (
          await store.seal({
            ...request,
            segmentCount: 2,
            byteLength: bytes.byteLength + later.byteLength,
            digest: createHash('sha256')
              .update(bytes)
              .update(later)
              .digest('hex'),
          })
        ).status,
      ).toBe('ok');
    };
    expect(await reader.prefix(request)).toMatchObject({
      status: 'ok',
      result: { segmentCount: 2, sealed: true },
    });
    expect(fault.missingOnce).toBeUndefined();
    await reader.close();
  });
});
