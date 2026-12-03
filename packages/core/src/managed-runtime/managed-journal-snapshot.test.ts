/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileManagedActivationStore } from './managed-activation-store.js';
import { FileManagedSessionInbox } from './managed-session-inbox.js';
import {
  encodeManagedJournalSnapshot,
  MANAGED_JOURNAL_COMPACT_BYTES,
  parseManagedJournalSnapshot,
  replaceManagedJournalWithSnapshot,
} from './managed-journal-snapshot.js';

// 【補足】このファイルの役割: managed-journal-snapshot.ts（JSONL ジャーナルのスナップショット圧縮）の単体テスト。
// FileManagedActivationStore（アクティベーションキュー）と FileManagedSessionInbox（メッセージ受信箱）は
// 追記型の JSONL ジャーナルに状態を書き、サイズが MANAGED_JOURNAL_COMPACT_BYTES（64 KiB）を超えると
// 「現在状態のスナップショット 1 行（v:2, SHA-256 ダイジェスト付き）」でファイルを置き換えて圧縮する。
// 置き換えは「一時ファイル（.snapshot.pending）書き込み → fsync → rename → ディレクトリ fsync」の手順で
// アトミックに行う。ここでは各段階の障害注入で、ジャーナルが常に「完全な旧版か新版」のどちらかであること、
// 障害後はストアが停止（halt）して新しいイベントを書かないこと、再オープンで安全に復旧できること、
// 壊れた/改ざんされたスナップショットを拒否することを検証する。

// 【補足】障害を注入する段階を保持する共有状態。vi.hoisted() で定義するのは、vi.mock() のファクトリーが
// import より前（モジュール読み込み時）に実行され、通常の const を参照できないため。
const fault = vi.hoisted(() => ({
  phase: undefined as
    | 'write'
    | 'file-sync'
    | 'rename'
    | 'directory-sync'
    | undefined,
}));

// 【補足】node:fs/promises をモックし、本物の処理を呼びつつ fault.phase に応じて失敗させる:
// - 'write': .snapshot.pending への書き込みを先頭 10 バイトだけ行って失敗（書きかけファイルを再現）
// - 'file-sync': pending ファイルの fsync で失敗
// - 'rename': pending → 本体への rename で失敗
// - 'directory-sync': ディレクトリの fsync（pending 以外のハンドルの sync）で失敗
// importOriginal で元のモジュールを取得し、スプレッドで他の関数はそのまま残す。
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    open: async (...args: Parameters<typeof original.open>) => {
      const handle = await original.open(...args);
      const pending = String(args[0]).endsWith('.snapshot.pending');
      return {
        writeFile: async (bytes: Buffer) => {
          if (pending && fault.phase === 'write') {
            await handle.writeFile(bytes.subarray(0, 10));
            throw new Error('snapshot write failed');
          }
          await handle.writeFile(bytes);
        },
        sync: async () => {
          if (fault.phase === (pending ? 'file-sync' : 'directory-sync')) {
            throw new Error(`snapshot ${fault.phase} failed`);
          }
          await handle.sync();
        },
        close: () => handle.close(),
      };
    },
    rename: async (...args: Parameters<typeof original.rename>) => {
      if (fault.phase === 'rename') throw new Error('snapshot rename failed');
      await original.rename(...args);
    },
  };
});

const phases = ['write', 'file-sync', 'rename', 'directory-sync'] as const;
const activationLimits = { maxQueued: 10, maxQueuedPerTenant: 10 };
const inboxLimits = { maxPending: 10, maxPendingPerTenant: 10 };

// 【補足】同じ検証をアクティベーションストアと受信箱の両方に適用するためのアダプター。
// - prepare: 64 KiB 以上のペイロードで 1 件登録し、次の変更（mutate）で圧縮が走る状態を作る
// - halted / mutate / retry: 停止状態の取得、圧縮を誘発する変更、再オープン後の再試行と状態確認
// - open / snapshot: ファイルを開く関数と、手書きのスナップショット状態（不正ケースの材料）
const adapters = [
  {
    name: 'activation',
    async prepare(file: string) {
      const input = {
        tenantId: 'tenant',
        sessionId: 'session',
        activationId: 'activation',
        payloadRef: 'x'.repeat(MANAGED_JOURNAL_COMPACT_BYTES),
        reason: 'user_message' as const,
        recovery: 'replay_safe' as const,
      };
      const store = await FileManagedActivationStore.open(file);
      await store.enqueue(input, activationLimits);
      const expected = store.get(input);
      return {
        halted: () => store.haltedError,
        mutate: () => store.claim(input, 'worker', 300_000),
        async retry() {
          const reopened = await FileManagedActivationStore.open(file);
          expect(reopened.get(input)).toEqual(expected);
          const lease = (await reopened.claim(input, 'worker', 300_000))!;
          expect(lease.epoch).toBe(1);
          expect(
            (await FileManagedActivationStore.open(file)).get(input),
          ).toEqual(reopened.get(input));
        },
      };
    },
    open: (file: string) => FileManagedActivationStore.open(file),
    snapshot() {
      return {
        nextSequence: 2,
        activations: [
          {
            descriptor: {
              tenantId: 'tenant',
              sessionId: 'session',
              activationId: 'activation',
              payloadRef: 'payload',
              reason: 'user_message',
              recovery: 'replay_safe',
            },
            queuedAt: 100,
            queueSequence: 1,
            status: 'queued',
          },
        ],
        nextEpoch: {},
      };
    },
  },
  {
    name: 'inbox',
    async prepare(file: string) {
      const input = {
        tenantId: 'tenant',
        sessionId: 'session',
        messageId: 'message',
        payload: 'x'.repeat(MANAGED_JOURNAL_COMPACT_BYTES),
      };
      const store = await FileManagedSessionInbox.open(file);
      await store.admit(input, inboxLimits);
      const expected = store.get(input);
      return {
        halted: () => store.haltedError,
        mutate: () => store.markActivationReady(input),
        async retry() {
          const reopened = await FileManagedSessionInbox.open(file);
          expect(reopened.get(input)).toEqual(expected);
          await reopened.markActivationReady(input);
          expect((await FileManagedSessionInbox.open(file)).get(input)).toEqual(
            reopened.get(input),
          );
        },
      };
    },
    open: (file: string) => FileManagedSessionInbox.open(file),
    snapshot() {
      return {
        nextSequence: 2,
        messages: [
          {
            message: {
              tenantId: 'tenant',
              sessionId: 'session',
              messageId: 'message',
              payload: 'payload',
            },
            admittedAt: 100,
            admissionSequence: 1,
            activationReady: false,
            state: 'admitted',
          },
        ],
      };
    },
  },
];

describe('managed journal snapshots', () => {
  let root: string;
  let file: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'managed-journal-snapshot-'));
    file = path.join(root, 'journal.jsonl');
  });

  afterEach(async () => {
    fault.phase = undefined;
    await rm(root, { recursive: true, force: true });
  });

  // 【補足】符号化したスナップショットを正しく復元でき、未知のバージョン（v:3）や
  // 状態を書き換えてダイジェストが合わないものを拒否することを検証する。
  it('checks snapshot contents and refuses unknown versions', () => {
    const state = { nextSequence: 12, entries: [{ id: 'a' }] };
    const record = JSON.parse(
      encodeManagedJournalSnapshot('test.snapshot', state).toString(),
    ) as Record<string, unknown>;
    expect(parseManagedJournalSnapshot(record)).toEqual(state);
    expect(() => parseManagedJournalSnapshot({ ...record, v: 3 })).toThrow(
      'invalid',
    );
    expect(() =>
      parseManagedJournalSnapshot({ ...record, state: { nextSequence: 13 } }),
    ).toThrow('digest');
  });

  // 【補足】置き換えが成功すると本体がスナップショットの内容になり、以前の書きかけ pending ファイルは削除され、
  // ファイル権限は 0o600（所有者のみ読み書き）になることを検証する（Windows は権限モードが無いので除外）。
  it('replaces atomically, removes a stale pending snapshot, and keeps private mode', async () => {
    await writeFile(file, 'original\n');
    await writeFile(`${file}.snapshot.pending`, 'stale partial snapshot');
    const bytes = encodeManagedJournalSnapshot('test.snapshot', {
      nextSequence: 1,
    });
    await replaceManagedJournalWithSnapshot(file, bytes);
    expect(await readFile(file)).toEqual(bytes);
    await expect(stat(`${file}.snapshot.pending`)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    if (process.platform !== 'win32') {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
  });

  // 【補足】各段階で失敗しても、ジャーナルは完全な旧版（rename 前の失敗）か完全な新版
  // （rename 後の directory-sync 失敗）のどちらかで、pending ファイルは残らないことを検証する。
  it.each(phases)(
    'keeps a complete old or new journal after %s failure',
    async (phase) => {
      if (process.platform === 'win32' && phase === 'directory-sync') return;
      await writeFile(file, 'original\n');
      const bytes = encodeManagedJournalSnapshot('test.snapshot', {
        nextSequence: 1,
      });
      fault.phase = phase;
      await expect(
        replaceManagedJournalWithSnapshot(file, bytes),
      ).rejects.toThrow(`snapshot ${phase} failed`);
      expect(await readFile(file)).toEqual(
        phase === 'directory-sync' ? bytes : Buffer.from('original\n'),
      );
      await expect(stat(`${file}.snapshot.pending`)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );

  // 【補足】以下はアクティベーションストアと受信箱それぞれで同じ検証を行う。
  describe.each(adapters)('$name adapter', (adapter) => {
    // 【補足】圧縮が失敗したらストアは停止（haltedError を保持）し、障害が解消しても同じインスタンスでは
    // 書き込みを拒否し続けること（フェンス）、ファイルを開き直せば元の状態のまま安全に処理を続行できることを検証する。
    // directory-sync 失敗時は rename 済みでも、停止していれば以降の書き込みとの整合が崩れない。
    it.each(phases)(
      'fences before a new event after %s failure and permits safe reopen',
      async (phase) => {
        if (process.platform === 'win32' && phase === 'directory-sync') return;
        const prepared = await adapter.prepare(file);
        fault.phase = phase;
        await expect(prepared.mutate()).rejects.toThrow(
          `snapshot ${phase} failed`,
        );
        expect(prepared.halted()?.message).toBe(`snapshot ${phase} failed`);
        fault.phase = undefined;
        await expect(prepared.mutate()).rejects.toThrow(
          `snapshot ${phase} failed`,
        );
        await prepared.retry();
      },
    );

    // 【補足】先頭のスナップショット行が途中で切れている（torn）場合は、修復のための切り詰めをせず
    // オープンを拒否し、ファイルもそのまま残すこと（スナップショットはコミット済みデータなので捨てられない）。
    it('rejects a torn first snapshot without truncating it', async () => {
      const bytes = encodeManagedJournalSnapshot(
        `${adapter.name}.snapshot`,
        adapter.snapshot(),
      );
      const partial = bytes.subarray(0, bytes.length - 10);
      await writeFile(file, partial);
      await expect(adapter.open(file)).rejects.toThrow('no complete record');
      expect(await readFile(file)).toEqual(partial);
    });

    // 【補足】一方で、旧形式（v:1）の最初のイベント行が書きかけの場合は未コミットとみなして切り詰め（修復）し、
    // 空ファイルとして開けること。
    it('still repairs an incomplete first legacy event that was never committed', async () => {
      await writeFile(file, '{"v":1,"sequence":1');
      await expect(adapter.open(file)).resolves.toBeDefined();
      expect(await readFile(file, 'utf8')).toBe('');
    });

    // 【補足】状態を書き換えてダイジェストが合わないスナップショットは、中身を復元する前に拒否すること。
    it('rejects a changed snapshot digest before restoring identities', async () => {
      const encoded = JSON.parse(
        encodeManagedJournalSnapshot(
          `${adapter.name}.snapshot`,
          adapter.snapshot(),
        ).toString(),
      ) as Record<string, unknown>;
      encoded['state'] = { nextSequence: 500 };
      await writeFile(file, `${JSON.stringify(encoded)}\n`);
      await expect(adapter.open(file)).rejects.toThrow('digest');
    });

    // 【補足】スナップショットの後ろに続くイベントは、スナップショットの nextSequence（2）から連続していなければならず、
    // sequence 3 から始まるとオープンを拒否すること（途中のイベント欠落を検出する）。
    // `'activations' in saved` はプロパティの有無でアダプター種別を判別する in 演算子による型の絞り込み（narrowing）。
    it('requires a contiguous tail from the snapshotted next sequence', async () => {
      const saved = adapter.snapshot();
      const tail =
        'activations' in saved
          ? {
              type: 'activation.queued',
              activation: {
                ...saved.activations[0].descriptor,
                activationId: 'next',
              },
            }
          : {
              type: 'user.message.admitted',
              message: { ...saved.messages[0].message, messageId: 'next' },
            };
      await writeFile(
        file,
        Buffer.concat([
          encodeManagedJournalSnapshot(`${adapter.name}.snapshot`, saved),
          Buffer.from(
            `${JSON.stringify({ v: 1, sequence: 3, at: 100, ...tail })}\n`,
          ),
        ]),
      );
      await expect(adapter.open(file)).rejects.toThrow(/sequence 2, got 3/);
    });

    // 【補足】スナップショットは先頭にしか置けず、2 つ目のスナップショットでシーケンスをリセットさせないこと。
    it('rejects a repeated snapshot instead of resetting its sequence', async () => {
      const bytes = encodeManagedJournalSnapshot(
        `${adapter.name}.snapshot`,
        adapter.snapshot(),
      );
      await writeFile(file, Buffer.concat([bytes, bytes]));
      await expect(adapter.open(file)).rejects.toThrow(
        'snapshot must be first',
      );
    });

    // 【補足】ダイジェストが正しくても、ID が重複したエントリや、既存エントリより小さい nextSequence
    // （シーケンスの後退）を含むスナップショットは意味的に不正として拒否すること。
    it('rejects duplicate identities and a regressed next sequence even with a valid checksum', async () => {
      const saved = adapter.snapshot() as Record<string, unknown>;
      const entries = (saved['activations'] ?? saved['messages']) as Array<
        Record<string, unknown>
      >;
      entries.push(structuredClone(entries[0]));
      await writeFile(
        file,
        encodeManagedJournalSnapshot(`${adapter.name}.snapshot`, saved),
      );
      await expect(adapter.open(file)).rejects.toThrow(/identity|order/);
      entries.pop();
      saved['nextSequence'] = 1;
      await writeFile(
        file,
        encodeManagedJournalSnapshot(`${adapter.name}.snapshot`, saved),
      );
      await expect(adapter.open(file)).rejects.toThrow(/identity|order/);
    });

    // 【補足】スナップショット形式のファイルを開く際にはディレクトリの fsync で永続性を確立し直す必要があり、
    // それが失敗したらオープンを拒否し、成功すれば開けることを検証する（Windows はディレクトリ fsync 不可のため除外）。
    it('refuses a snapshot directory whose durability cannot be established on reopen', async () => {
      if (process.platform === 'win32') return;
      await writeFile(
        file,
        encodeManagedJournalSnapshot(
          `${adapter.name}.snapshot`,
          adapter.snapshot(),
        ),
      );
      fault.phase = 'directory-sync';
      await expect(adapter.open(file)).rejects.toThrow('directory-sync failed');
      fault.phase = undefined;
      await expect(adapter.open(file)).resolves.toBeDefined();
    });
  });
});
