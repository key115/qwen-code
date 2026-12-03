/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isSlowTestHost } from '../test-utils/slow-test-host.js';
import {
  FileManagedActivationStore,
  ManagedActivationStaleLeaseError,
  type ManagedActivationDescriptor,
} from './managed-activation-store.js';
import { MANAGED_JOURNAL_COMPACT_BYTES } from './managed-journal-snapshot.js';

// 【補足】このファイルの役割: managed-activation-store.ts の FileManagedActivationStore
// （セッション実行要求「アクティベーション」をキュー + リース（期限付き担当権）で管理し、
// JSON Lines の追記型ジャーナルに永続化するストア）のテスト。主な検証観点:
// - 再オープン（プロセス再起動相当）後も状態が復元されること、プロンプト本文などを保存しないこと
// - 書き込み完了前に呼び出し側が入力オブジェクトを書き換えても、呼び出し時点の値で記録されること
// - 書き込み障害（途中まで書かれた行 = torn write、修復失敗、ファイル消失・短縮）への対応マトリクス
// - 重複排除、キュー上限、スナップショット圧縮（compaction）、セッション内 FIFO、リースの epoch によるフェンシング
// 本番では embedded-harness-scheduler.ts がこのストアの上でスケジューリングする。

// The compaction test's 1024 serial renewals each await a journal write:
// under fleet contention they outlasted the flat 60s budget (#15574). Slow
// hosts get double the ceiling; fast hosts keep the original budget, so a
// genuine hang still fails promptly.
//
// 日本語
// 圧縮テストの 1024 回の逐次リース更新は、それぞれジャーナル書き込みを await する。
// テスト実行機群が混雑している状況では、一律 60 秒の予算を超えてしまった（#15574）。
// 遅いホストには 2 倍の上限を与え、速いホストは元の予算のままにするので、本物のハングは素早く失敗する。
const compactionTimeoutMs = isSlowTestHost() ? 120_000 : 60_000;

// Journal fault injection for the persist tail-repair: a failed append whose
// repair succeeds is transient; one whose repair fails is fatal.
//
// 日本語
// 永続化の末尾修復（tail-repair）を試すためのジャーナル障害注入: 追記に失敗しても修復に成功すれば
// 一時的（transient）な失敗、修復も失敗すれば致命的（fatal）な失敗となる。
// 【補足】failAppends / failTruncates は「残り何回失敗させるか」のカウンタ。tornWrite が true なら
// 失敗させる前にデータの前半だけを書き込み、「途中まで書かれた行」を再現する。
const fsFault = vi.hoisted(() => ({
  failAppends: 0,
  failTruncates: 0,
  tornWrite: false,
}));

// 【補足】node:fs/promises の appendFile と truncate だけを差し替え、fsFault の設定に従って失敗させる。
// それ以外の関数は本物（original）をそのまま使う。
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    appendFile: async (...args: Parameters<typeof original.appendFile>) => {
      if (fsFault.failAppends > 0) {
        fsFault.failAppends--;
        if (fsFault.tornWrite) {
          const [file, data] = args;
          const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
          await original.appendFile(
            file,
            bytes.subarray(0, Math.max(1, Math.floor(bytes.byteLength / 2))),
            { flush: true },
          );
        }
        throw new Error('disk busy');
      }
      return original.appendFile(...args);
    },
    truncate: async (...args: Parameters<typeof original.truncate>) => {
      if (fsFault.failTruncates > 0) {
        fsFault.failTruncates--;
        throw new Error('repair failed');
      }
      return original.truncate(...args);
    },
  };
});

// 【補足】テスト既定のキュー上限（全体 10 件、テナントごと 5 件）。
const limits = { maxQueued: 10, maxQueuedPerTenant: 5 };

// 【補足】アクティベーション記述子（descriptor）を作るヘルパー。overrides で一部の値だけ差し替えられる。
// Partial<T> は T の全プロパティを省略可能にした型。
function activation(
  activationId: string,
  overrides: Partial<ManagedActivationDescriptor> = {},
): ManagedActivationDescriptor {
  return {
    tenantId: 'tenant-a',
    sessionId: 'session-a',
    activationId,
    payloadRef: `event:${activationId}`,
    reason: 'user_message',
    recovery: 'replay_safe',
    ...overrides,
  };
}

describe('FileManagedActivationStore', () => {
  let root: string;
  let filePath: string;
  let now: number;

  // 【補足】時計（clock）を now 変数に差し替えてストアを開く。now を書き換えることで時間経過を模倣できる。
  const openStore = () =>
    FileManagedActivationStore.open(filePath, { clock: () => now });

  beforeEach(async () => {
    now = 100;
    root = await mkdtemp(path.join(os.tmpdir(), 'managed-activation-'));
    filePath = path.join(root, 'control', 'activations.jsonl');
  });

  afterEach(async () => {
    fsFault.failAppends = 0;
    fsFault.failTruncates = 0;
    fsFault.tornWrite = false;
    await rm(root, { recursive: true, force: true });
  });

  // 【補足】記述子の正規フィールドだけが永続化され、未知のフィールド（prompt 本文）は制御プレーンの
  // ジャーナルに入らないこと、再オープン後も復元されること、ファイル権限が 0600（所有者のみ読み書き）であることを確認する。
  it('persists canonical activation metadata across reopen', async () => {
    const store = await openStore();
    const input = {
      ...activation('a1'),
      prompt: 'must not enter the control-plane journal',
    } as ManagedActivationDescriptor;

    await expect(store.enqueue(input, limits)).resolves.toMatchObject({
      created: true,
      activation: { status: 'queued', queuedAt: 100 },
    });

    const reopened = await openStore();
    expect(reopened.get(input)).toMatchObject({
      descriptor: activation('a1'),
      status: 'queued',
    });
    expect(await readFile(filePath, 'utf8')).not.toContain('must not enter');
    if (process.platform !== 'win32') {
      expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    }
  });

  // 【補足】以下 5 つのテストは同じパターン: 非同期の書き込みが完了する前に呼び出し側が入力オブジェクトを
  // 書き換えても、ストアは呼び出し時点の値（コピー）で処理・記録することを確認する（enqueue / limits / claim / renew / release）。
  it('persists the call-time descriptor when the caller mutates its input before the write drains', async () => {
    const store = await openStore();
    const input = activation('a1');
    const pending = store.enqueue(input, limits);
    (input as { payloadRef: string }).payloadRef = 'event:a2';
    await expect(pending).resolves.toMatchObject({
      created: true,
      activation: { descriptor: { payloadRef: 'event:a1' } },
    });

    const reopened = await openStore();
    expect(reopened.get(activation('a1'))).toMatchObject({
      descriptor: { payloadRef: 'event:a1' },
    });
    expect(await readFile(filePath, 'utf8')).not.toContain('event:a2');
  });

  it('enforces the call-time queue limits when the caller mutates them before the write drains', async () => {
    const store = await openStore();
    const callLimits = { maxQueued: 10, maxQueuedPerTenant: 5 };
    const pending = store.enqueue(activation('a1'), callLimits);
    callLimits.maxQueued = 0;
    await expect(pending).resolves.toMatchObject({ created: true });

    const reopened = await openStore();
    expect(reopened.get(activation('a1'))).toMatchObject({
      status: 'queued',
    });
  });

  it('claims from the call-time identity when the caller mutates its input before the write drains', async () => {
    const store = await openStore();
    await store.enqueue(activation('a1'), limits);
    const input = activation('a1');
    const pending = store.claim(input, 'worker-a', 1000);
    (input as { activationId: string }).activationId = 'a2';
    await expect(pending).resolves.toMatchObject({
      activationId: 'a1',
      workerId: 'worker-a',
      expiresAt: 1100,
    });

    const reopened = await openStore();
    expect(reopened.get(activation('a1'))).toMatchObject({
      status: 'assigned',
      lease: { workerId: 'worker-a', expiresAt: 1100 },
    });
    expect(await readFile(filePath, 'utf8')).not.toContain('"a2"');
  });

  it('renews from the call-time lease when the caller mutates its input before the write drains', async () => {
    const store = await openStore();
    await store.enqueue(activation('a1'), limits);
    const lease = (await store.claim(activation('a1'), 'worker-a', 1000))!;
    expect(lease.expiresAt).toBe(1100);

    now = 200;
    const pending = store.renew(lease, 1000);
    (lease as { workerId: string }).workerId = 'worker-b';
    await expect(pending).resolves.toMatchObject({
      workerId: 'worker-a',
      expiresAt: 1200,
    });

    const reopened = await openStore();
    expect(reopened.get(activation('a1'))).toMatchObject({
      status: 'assigned',
      lease: { workerId: 'worker-a', expiresAt: 1200 },
    });
    expect(await readFile(filePath, 'utf8')).not.toContain('worker-b');
  });

  it('releases from the call-time lease when the caller mutates its input before the write drains', async () => {
    const store = await openStore();
    await store.enqueue(activation('a1'), limits);
    const lease = (await store.claim(activation('a1'), 'worker-a', 1000))!;

    const pending = store.release(lease, 'completed');
    (lease as { workerId: string }).workerId = 'worker-b';
    await expect(pending).resolves.toMatchObject({
      status: 'released',
      outcome: 'completed',
    });

    const reopened = await openStore();
    expect(reopened.get(activation('a1'))).toMatchObject({
      status: 'released',
      outcome: 'completed',
    });
    expect(await readFile(filePath, 'utf8')).not.toContain('worker-b');
  });

  // 【補足】ファイル末尾に途中までしか書かれていない行（torn tail）があっても、再オープン時に切り詰めてから
  // 次の正しいレコードを追記し、壊れた行の直後に新しい行がつながらないことを確認する。
  it('truncates a torn tail before appending the next valid record', async () => {
    const store = await openStore();
    await store.enqueue(activation('a1'), limits);
    await appendFile(filePath, '{"v":1,"sequence":2');

    const recovered = await openStore();
    now = 200;
    await recovered.enqueue(activation('a2'), limits);

    const reopened = await openStore();
    expect(
      reopened.listPending().map((item) => item.descriptor.activationId),
    ).toEqual(['a1', 'a2']);
    expect(await readFile(filePath, 'utf8')).not.toContain('"sequence":2\n{');
  });

  // Regression for issue #13182 finding 5's store half: a failed append that
  // leaves the journal intact — or with a torn tail the repair truncates —
  // is transient, and the store stays usable instead of halting forever.
  //
  // 日本語
  // issue #13182 の指摘 5 のうちストア側の回帰テスト: 追記が失敗しても、ジャーナルが無傷のまま、
  // あるいは修復で切り詰められる途中書きの末尾だけが残った場合は一時的な失敗であり、
  // ストアは永久に停止（halt）せず使い続けられる。
  it('repairs a torn journal tail and keeps serving after a transient write failure', async () => {
    const store = await openStore();
    await store.enqueue(activation('a1'), limits);

    fsFault.failAppends = 1;
    fsFault.tornWrite = true;
    await expect(
      store.claim(activation('a1'), 'worker-a', 60_000),
    ).rejects.toThrow('disk busy');
    expect(store.haltedError).toBeUndefined();

    // The torn tail was truncated back to the last complete event, so the
    // retry writes the same sequence cleanly.
    //
    // 日本語
    // 途中書きの末尾は最後の完全なイベントまで切り詰められたので、再試行は同じシーケンス番号をきれいに書き込む。
    const lease = await store.claim(activation('a1'), 'worker-a', 60_000);
    expect(lease?.epoch).toBe(1);

    const reopened = await openStore();
    expect(reopened.get(activation('a1'))).toMatchObject({
      status: 'assigned',
      lease: { workerId: 'worker-a' },
    });
  });

  // Only a failed repair leaves the journal's state unknown — the store
  // still fails closed then, with the repair failure on the causal chain.
  // The torn write forces a real repair: an intact journal needs no
  // truncate at all (the next case).
  //
  // 日本語
  // ジャーナルの状態を不明にするのは修復の失敗だけである。その場合ストアはやはり安全側に倒して停止し
  // （fail closed）、原因の連鎖（cause）に修復失敗を含める。途中書きによって実際の修復を強制している。
  // 無傷のジャーナルなら truncate はそもそも不要だからである（次のケース）。
  it('halts when a failed write cannot be repaired', async () => {
    const store = await openStore();
    await store.enqueue(activation('a1'), limits);

    fsFault.failAppends = 1;
    fsFault.tornWrite = true;
    fsFault.failTruncates = 1;
    await expect(
      store.claim(activation('a1'), 'worker-a', 60_000),
    ).rejects.toThrow('disk busy');
    expect(store.haltedError?.message).toBe('disk busy');
    expect(store.haltedError?.cause).toBeInstanceOf(Error);
    expect((store.haltedError?.cause as Error).message).toBe('repair failed');
    await expect(
      store.claim(activation('a1'), 'worker-a', 60_000),
    ).rejects.toThrow('disk busy');
  });

  // Regression for review round 9 (R9-5): a failed append that left the
  // journal intact needs no repair, so a truncate the filesystem would have
  // refused is never attempted — the failure stays transient and the store
  // keeps serving.
  //
  // 日本語
  // レビュー第 9 ラウンド（R9-5）の回帰テスト: 追記に失敗してもジャーナルが無傷なら修復は不要なので、
  // ファイルシステムが拒否したであろう truncate は試みられない。失敗は一時的なままで、ストアは稼働を続ける。
  it('stays transient when an intact journal needs no repair', async () => {
    const store = await openStore();
    await store.enqueue(activation('a1'), limits);

    fsFault.failAppends = 1;
    fsFault.failTruncates = 1;
    await expect(
      store.claim(activation('a1'), 'worker-a', 60_000),
    ).rejects.toThrow('disk busy');
    expect(store.haltedError).toBeUndefined();

    const lease = await store.claim(activation('a1'), 'worker-a', 60_000);
    expect(lease?.epoch).toBe(1);
  });

  // A first-ever write that fails before the journal file exists (the repair
  // sees ENOENT and there is nothing to repair to) is transient.
  //
  // 日本語
  // ジャーナルファイルがまだ存在しない段階で最初の書き込みが失敗した場合（修復は ENOENT を見て、
  // 戻すべき状態が何もない）は一時的な失敗である。
  it('treats a first-write failure without a journal file as transient', async () => {
    const store = await openStore();
    fsFault.failAppends = 1;

    await expect(store.enqueue(activation('a1'), limits)).rejects.toThrow(
      'disk busy',
    );
    expect(store.haltedError).toBeUndefined();

    await expect(
      store.enqueue(activation('a1'), limits),
    ).resolves.toMatchObject({ created: true });
  });

  // The fourth cell of the fault matrix: the journal file vanished after
  // bytes were synced (ENOENT with syncedBytes > 0) — the store's durable
  // history is gone, so the failure is fatal, never transient.
  //
  // 日本語
  // 障害マトリクスの 4 つ目のセル: 同期済みのバイトがあった後にジャーナルファイルが消えた
  // （syncedBytes > 0 で ENOENT）。ストアの永続履歴が失われたので、この失敗は致命的であり一時的ではない。
  it('halts when the journal vanishes after synced writes', async () => {
    const store = await openStore();
    await store.enqueue(activation('a1'), limits);
    await rm(filePath);

    fsFault.failAppends = 1;
    await expect(
      store.claim(activation('a1'), 'worker-a', 60_000),
    ).rejects.toThrow('disk busy');
    expect(store.haltedError?.message).toBe('disk busy');
    expect((store.haltedError?.cause as NodeJS.ErrnoException).code).toBe(
      'ENOENT',
    );
  });

  // The fifth cell of the fault matrix: the journal is shorter than the
  // byte count already synced (a backup/restore or an operator truncation
  // dropped the tail out of band). truncate() would "repair" it by extending
  // it with NUL bytes and report success, so the repair observes the length
  // first: a shorter journal is consistency damage — fatal, never transient.
  //
  // 日本語
  // 障害マトリクスの 5 つ目のセル: ジャーナルが同期済みのバイト数より短い（バックアップ/リストアや
  // 運用者による切り詰めが、ストアの外で末尾を落とした）。truncate() は NUL バイトでファイルを伸ばして
  // 「修復」し成功を報告してしまうため、修復はまず長さを確認する。短いジャーナルは整合性の破損であり、
  // 致命的で一時的ではない。
  it('halts when the journal is shorter than the synced byte count', async () => {
    const store = await openStore();
    await store.enqueue(activation('a1'), limits);
    await writeFile(filePath, '');

    fsFault.failAppends = 1;
    await expect(
      store.claim(activation('a1'), 'worker-a', 60_000),
    ).rejects.toThrow('disk busy');
    expect(store.haltedError?.message).toBe('disk busy');
    expect((store.haltedError?.cause as Error).message).toContain('short of');

    // The truncated history on disk is itself loadable; the halted store
    // refuses to keep writing over it.
    //
    // 日本語
    // ディスク上の切り詰められた履歴自体は読み込める。停止したストアがその上に書き続けることを拒否するだけである。
    const reopened = await openStore();
    expect(reopened.listPending()).toEqual([]);
  });

  // 【補足】次の 2 つ: コミット済み履歴が不正（必須フィールド欠落）・不整合（シーケンス番号の飛び）なら、
  // ストアを開くこと自体を拒否する（壊れた状態のまま動かない = fail closed）。
  it('fails closed on malformed committed history', async () => {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, '{"v":1,"sequence":1}\n');
    await expect(openStore()).rejects.toThrow('journal line 1 is invalid');
  });

  it('fails closed on inconsistent committed history', async () => {
    const store = await openStore();
    await store.enqueue(activation('a1'), limits);
    const contents = await readFile(filePath, 'utf8');
    await writeFile(filePath, contents.replace('"sequence":1', '"sequence":2'));

    await expect(openStore()).rejects.toThrow(
      'Expected journal sequence 1, got 2',
    );
  });

  // 【補足】同一 ID・同一内容の再投入は重複として created: false を返し（上限 1 でも失敗しない = 冪等）、
  // 同一 ID で内容が異なる再利用は拒否する。
  it('deduplicates exact identities and rejects conflicting reuse', async () => {
    const store = await openStore();
    const first = await store.enqueue(activation('a1'), {
      maxQueued: 1,
      maxQueuedPerTenant: 1,
    });
    const duplicate = await store.enqueue(activation('a1'), {
      maxQueued: 1,
      maxQueuedPerTenant: 1,
    });

    expect(first.created).toBe(true);
    expect(duplicate.created).toBe(false);
    await expect(
      store.enqueue(activation('a1', { payloadRef: 'event:other' }), limits),
    ).rejects.toThrow('reused with different data');
  });

  // 【補足】リース更新を 1024 回繰り返すとジャーナルが圧縮され、先頭行がスナップショット（v: 2）になり、
  // ファイルサイズが圧縮閾値 + スナップショット行 + 少量に収まること、再オープン後に最新のリースが
  // 復元され（古い更新を再生しない）、そのまま release できることを確認する。
  it(
    'compacts repeated renewals and restores the latest lease without replaying old renewals',
    async () => {
      const store = await openStore();
      const input = activation('long-lived');
      await store.enqueue(input, limits);
      let current = (await store.claim(input, 'worker-a', 1000))!;
      for (let index = 0; index < 1024; index++) {
        now += 100;
        current = await store.renew(current, 1000);
      }
      const contents = await readFile(filePath, 'utf8');
      const lines = contents.trimEnd().split('\n');
      expect(JSON.parse(lines[0])).toMatchObject({
        v: 2,
        type: 'activation.snapshot',
      });
      expect(Buffer.byteLength(contents)).toBeLessThan(
        MANAGED_JOURNAL_COMPACT_BYTES + Buffer.byteLength(lines[0]) + 512,
      );
      const reopened = await openStore();
      expect(reopened.get(input)).toEqual(store.get(input));
      expect(reopened.get(input)?.lease).toEqual(current);
      await reopened.release(current, 'completed');
      expect((await openStore()).get(input)?.status).toBe('released');
    },
    compactionTimeoutMs,
  );

  // 【補足】スナップショット圧縮をまたいでも失われてはならない情報の検証:
  // - released / cancelled を含む全アクティベーションの状態と ID（再投入時の重複判定・内容不一致の拒否に必要）
  // - セッション内 FIFO（second は first より先に claim できない）
  // - セッションごとの epoch（次のリースは released のリースの epoch + 1、古いリースの release は 'stale' で拒否）
  // padding の巨大な payloadRef は圧縮閾値を超えさせてスナップショットを発生させるため。
  it('preserves all identities, FIFO, and per-Session epochs across snapshots', async () => {
    const store = await openStore();
    const released = activation('released');
    const cancelled = activation('cancelled');
    const first = activation('first');
    const second = activation('second');
    const assigned = activation('assigned', { sessionId: 'session-b' });
    const padding = activation('padding', {
      sessionId: 'session-c',
      payloadRef: 'x'.repeat(MANAGED_JOURNAL_COMPACT_BYTES),
    });
    await store.enqueue(released, limits);
    const releasedLease = (await store.claim(released, 'worker-a', 1000))!;
    await store.release(releasedLease, 'completed');
    await store.enqueue(cancelled, limits);
    await store.cancelQueued(cancelled);
    await store.enqueue(first, limits);
    await store.enqueue(second, limits);
    await store.enqueue(assigned, limits);
    const current = (await store.claim(assigned, 'worker-a', 1000))!;
    await store.enqueue(padding, limits);
    now++;
    await store.renew(current, 1000);
    const reopened = await openStore();
    for (const input of [
      released,
      cancelled,
      first,
      second,
      assigned,
      padding,
    ]) {
      expect(reopened.get(input)).toEqual(store.get(input));
    }
    expect(reopened.listPending()).toEqual(store.listPending());
    expect(reopened.listRunnable()).toEqual(store.listRunnable());
    await expect(reopened.enqueue(released, limits)).resolves.toMatchObject({
      created: false,
      activation: { status: 'released', outcome: 'completed' },
    });
    await expect(
      reopened.enqueue({ ...released, payloadRef: 'changed' }, limits),
    ).rejects.toThrow('reused with different data');
    expect(await reopened.claim(second, 'worker-b', 1000)).toBeUndefined();
    const next = (await reopened.claim(first, 'worker-b', 1000))!;
    expect(next.epoch).toBe(releasedLease.epoch + 1);
    await expect(reopened.release(releasedLease, 'completed')).rejects.toThrow(
      'stale',
    );
  });

  // 【補足】スナップショット後に途中書きの末尾があっても再オープン時に修復されること、さらにその後の
  // 追記失敗の修復が「スナップショット後のファイル長」を基準（rebase）に正しく切り詰めることを確認する。
  it('repairs a torn tail after a snapshot and rebases append-repair bytes', async () => {
    const store = await openStore();
    const input = activation('large', {
      payloadRef: 'x'.repeat(MANAGED_JOURNAL_COMPACT_BYTES),
    });
    await store.enqueue(input, limits);
    const current = (await store.claim(input, 'worker-a', 1000))!;
    const committed = await readFile(filePath, 'utf8');
    expect(JSON.parse(committed.split('\n')[0])['type']).toBe(
      'activation.snapshot',
    );
    await appendFile(filePath, '{"v":1,"sequence":');
    const reopened = await openStore();
    expect(await readFile(filePath, 'utf8')).toBe(committed);
    now++;
    fsFault.failAppends = 1;
    fsFault.tornWrite = true;
    await expect(reopened.renew(current, 1000)).rejects.toThrow('disk busy');
    expect(reopened.haltedError).toBeUndefined();
    expect(await readFile(filePath, 'utf8')).toBe(committed);
    await reopened.renew(current, 1000);
    expect((await openStore()).get(input)).toEqual(reopened.get(input));
  });

  // 【補足】新規投入に対し、テナントごとの上限超過は TENANT_QUEUE_FULL、全体上限超過は GLOBAL_QUEUE_FULL
  // （どちらも再試行可能 retryable: true）で拒否することを確認する。
  it('enforces tenant and global queue limits for new work', async () => {
    const tenantStore = await openStore();
    await tenantStore.enqueue(activation('a1'), {
      maxQueued: 2,
      maxQueuedPerTenant: 1,
    });
    await expect(
      tenantStore.enqueue(activation('a2'), {
        maxQueued: 2,
        maxQueuedPerTenant: 1,
      }),
    ).rejects.toMatchObject({
      code: 'TENANT_QUEUE_FULL',
      retryable: true,
    });

    await tenantStore.enqueue(
      activation('b1', { tenantId: 'tenant-b', sessionId: 'session-b' }),
      { maxQueued: 2, maxQueuedPerTenant: 1 },
    );
    await expect(
      tenantStore.enqueue(
        activation('c1', { tenantId: 'tenant-c', sessionId: 'session-c' }),
        { maxQueued: 2, maxQueuedPerTenant: 1 },
      ),
    ).rejects.toMatchObject({
      code: 'GLOBAL_QUEUE_FULL',
      retryable: true,
    });
  });

  // 【補足】期限を延ばさない更新（同じ時刻での更新や、時計が戻った場合の短い更新）は何も書き込まず、
  // 既存のリースをそのまま返す（ストアも停止しない）。その後、時刻が進めば通常どおり延長できる。
  it('keeps non-extending renewals replayable without halting the store', async () => {
    const store = await openStore();
    const input = activation('a1');
    await store.enqueue(input, limits);
    const lease = (await store.claim(input, 'worker-a', 1000))!;
    const contents = await readFile(filePath, 'utf8');

    await expect(store.renew(lease, 1000)).resolves.toEqual(lease);
    now -= 1;
    await expect(store.renew(lease, 500)).resolves.toEqual(lease);
    expect(await readFile(filePath, 'utf8')).toBe(contents);
    expect(store.haltedError).toBeUndefined();
    const reopened = await openStore();
    expect(reopened.get(input)?.lease).toEqual(lease);
    now = 200;
    await expect(reopened.renew(lease, 1000)).resolves.toMatchObject({
      expiresAt: 1200,
    });
  });

  // 【補足】セッション内 FIFO とリースのフェンシング（fencing）の検証:
  // 1. 後に投入された a2 は、a1 が終わるまで claim できない
  // 2. a1 のリース（epoch 1）が有効な間は他ワーカーが claim できず、期限切れ後に epoch 2 で取り直せる
  // 3. 期限切れの古いリース（epoch 1）での release は ManagedActivationStaleLeaseError で拒否される
  //    （遅れて戻ってきた古いワーカーが結果を上書きするのを防ぐ）
  // 4. a1 完了後、a2 は epoch 3 で claim できる（epoch はセッション単位で単調増加）
  it('preserves Session FIFO and fences expired lease epochs', async () => {
    const store = await openStore();
    const first = activation('a1');
    const second = activation('a2');
    now = 0;
    await store.enqueue(first, limits);
    now = 1;
    await store.enqueue(second, limits);

    now = 2;
    await expect(store.claim(second, 'worker-a', 10)).resolves.toBeUndefined();
    const epochOne = await store.claim(first, 'worker-a', 10);
    expect(epochOne).toMatchObject({ epoch: 1, expiresAt: 12 });
    now = 11;
    await expect(store.claim(first, 'worker-b', 10)).resolves.toBeUndefined();

    now = 12;
    const epochTwo = await store.claim(first, 'worker-b', 10);
    expect(epochTwo).toMatchObject({ epoch: 2, expiresAt: 22 });
    now = 13;
    await expect(store.release(epochOne!, 'completed')).rejects.toBeInstanceOf(
      ManagedActivationStaleLeaseError,
    );

    now = 15;
    const renewed = await store.renew(epochTwo!, 10);
    expect(renewed.expiresAt).toBe(25);
    now = 20;
    await store.release(renewed, 'completed');
    const next = await store.claim(second, 'worker-b', 10);
    expect(next?.epoch).toBe(3);
  });
});
