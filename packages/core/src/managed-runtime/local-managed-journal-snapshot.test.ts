/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getSessionWriterLockPath,
  SessionWriterLease,
} from '../services/session-writer-lease.js';
import { Storage } from '../config/storage.js';
import { SessionService } from '../services/sessionService.js';
import {
  localManagedSessionKey,
  isManagedSessionTranscriptSync,
  isManagedExecutionTranscriptSync,
  readManagedSessionTitleInfoSync,
} from '../utils/sessionStorageUtils.js';
import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import { openManagedSession } from './managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import { encodeChannelInputEnvelope } from './managed-channel-operations.js';
import {
  LOCAL_MANAGED_SNAPSHOT_BASE,
  LOCAL_MANAGED_SNAPSHOT_KIND,
  LOCAL_MANAGED_SNAPSHOT_PAGE_KIND,
  parseLocalJournalBase,
  readLocalJournalBytes,
  readLocalJournalManifest,
} from './local-managed-journal-snapshot.js';

// 【補足】このファイルの役割: ローカルのマネージドセッション・ジャーナル（JSONL トランスクリプト）の
// 「スナップショット形式（形式 2）」への変換と、その読み取りの安全性を検証するテスト。
// - 変換は local-managed-session-writer.ts の prepareLocalManagedSessionWriter() が、封印（seal）済み
//   セッションを再開（resume）したときに行う。コミット済みの内容をページ資源へ退避し、トランスクリプトを
//   「ヘッダー + スナップショットベース行」に置き換える。
// - 読み取りは local-managed-journal-snapshot.ts の readLocalManagedJournal() と、
//   ../utils/local-managed-journal-snapshot.ts の readLocalJournalBytes()（読み取り中のファイル変化検出）。
// 実ファイルシステム上で LocalManagedSessionAuthority / openManagedSession を実際に動かす結合寄りのテストで、
// 変換の正しさ・失敗時に元ファイルとロック（封印バリア）が保たれること・資源欠損の検出・
// 読み取り中の同時書き込みの扱い・タイトル取得などを確認する。

// 【補足】ESM のモジュール名前空間オブジェクトは読み取り専用で、そのままでは vi.spyOn(fs, 'rename') が
// できない。元の実装をスプレッドした通常オブジェクトに差し替えておくことで、後のテストで
// fs.rename をスパイ（差し替え）できるようにしている。
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
}));

// 【補足】各テストで作った一時ディレクトリ。afterEach でスパイを元に戻してから全削除する
// （splice(0) は配列を空にしつつ取り出した要素を返す）。digest は文字列の SHA-256（16 進）。
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    roots
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});
const digest = (text: string) =>
  createHash('sha256').update(text).digest('hex');

// 【補足】テストの土台を作るヘルパー。手順:
//   1. 一時ディレクトリにプロジェクトとランタイム基準ディレクトリを作り、トランスクリプトのパスを決める。
//   2. ownershipPadding > 0 なら、巨大な version 文字列を持つ実行エンジン宣言行
//      （session_execution_engine）を先頭に書く。先頭 64KiB の「ヘッダー窓」より後ろに制御行が来る状況を作るため。
//   3. リソースストアにセッション定義・ルートスナップショット・入力内容などの資源を公開する。
//   4. open(isNew) で「ジャーナルを開く → 権威（LocalManagedSessionAuthority）を開く」を行う関数を用意する。
//      前回の封印で引き継ぎ証明（takeoverCommitProof）があれば expectedCommitProof として渡す。
//   5. 新規セッションとして開き、入力を 1 件 submitInput してコミットしておく。
// 戻り値には各パスや資源、最初の権威（first）、再オープン関数（open）、最初の受領（receipt）を含む。
async function fixture(ownershipPadding = 0) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-local-snapshot-'));
  roots.push(root);
  const runtimeBaseDir = path.join(root, 'runtime');
  const project = path.join(root, 'project');
  await fs.mkdir(project, { recursive: true });
  const sessionId = randomUUID();
  const sessionKey = localManagedSessionKey(project, sessionId);
  const transcriptPath = path.join(
    new Storage(project, runtimeBaseDir).getProjectDir(),
    'chats',
    `${sessionId}.jsonl`,
  );
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  if (ownershipPadding) {
    await fs.writeFile(
      transcriptPath,
      `${JSON.stringify({
        version: 'x'.repeat(ownershipPadding),
        uuid: randomUUID(),
        parentUuid: null,
        sessionId,
        type: 'system',
        subtype: 'session_execution_engine',
        cwd: project,
        systemPayload: { version: 1, engine: 'managed' },
      })}\n`,
    );
  }
  const options = { runtimeBaseDir, transcriptPath, sessionId };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir,
    sessionKey,
  });
  const create = {
    definitionRef: await resources.publish(
      'managed-session-definition',
      Buffer.from('{}'),
    ),
    rootSnapshotRef: await resources.publish(
      'managed-session-root-snapshot',
      Buffer.from('{}'),
    ),
    createdBy: 'snapshot-test',
  };
  const input = {
    inputId: 'input-1',
    turnId: 'turn-1',
    source: 'web_shell',
    contentRef: await resources.publish(
      'managed-test',
      Buffer.from('中文 input'),
    ),
    admissionRef: await resources.publish(
      'managed-test',
      Buffer.from('admission'),
    ),
    deadline: null,
    wakeReason: 'input',
  };
  const command = (id: string) => ({
    sessionKey,
    commandId: id,
    operation: 'submitInput',
    contentDigest: digest(id),
  });
  const open = async (isNew = false) => {
    const journal = await new LocalJsonlManagedSessionJournalStore(
      options,
    ).open({ sessionKey });
    const authority = await LocalManagedSessionAuthority.open({
      journal,
      sessionKey,
      resources,
      cwd: project,
      version: 'test',
      ...(isNew ? { create } : {}),
      ...(journal.takeoverCommitProof
        ? { expectedCommitProof: journal.takeoverCommitProof }
        : {}),
    });
    return { journal, authority };
  };
  const first = await open(true);
  const receipt = await first.authority.submitInput(command('input'), input);
  return {
    ...options,
    root,
    project,
    sessionKey,
    resources,
    first,
    open,
    input,
    command,
    receipt,
  };
}

// 【補足】現在のトランスクリプトからスナップショットベース行を解析し、そのマニフェスト（ページ・資源一覧）を
// 読んで返す。スナップショット形式に変換済みであることが前提（ベース行が無ければ expect が失敗する）。
// `Awaited<ReturnType<typeof fixture>>` は「fixture() が返す Promise の中身の型」を取り出す型演算。
async function snapshot(f: Awaited<ReturnType<typeof fixture>>) {
  const bytes = await fs.readFile(f.transcriptPath);
  const base = parseLocalJournalBase(bytes, f.sessionKey)!;
  expect(base).toBeDefined();
  return {
    bytes,
    base,
    manifest: readLocalJournalManifest(
      f.runtimeBaseDir,
      f.sessionKey,
      base.manifest,
    ),
  };
}

// 【補足】公開済みスナップショット（マニフェスト資源）の個数を数える。再オープンのたびに新しい
// スナップショットが作られていない（ローテーションしない）ことの確認に使う。
async function countSnapshots(f: Awaited<ReturnType<typeof fixture>>) {
  return (
    await fs.readdir(
      path.join(f.resources.sessionRoot, LOCAL_MANAGED_SNAPSHOT_KIND),
    )
  ).length;
}

/**
 * Makes every fstatSync report the timestamps of the first one, as when the
 * file's coarse clock does not tick between them. Bigint and number stats are
 * pinned separately.
 *
 * 日本語
 * すべての fstatSync が、最初の呼び出しで得たタイムスタンプを報告するようにする。ファイルの粗い時計が
 * 呼び出しの間で進まなかった状況を再現するためのもの。bigint 版と number 版の stat は別々に固定する。
 *
 * 【補足】readLocalJournalBytes() は「サイズとタイムスタンプが同じなら変化なし」とみなすので、
 * タイムスタンプを固定するとサイズ/内容比較だけで変化を検出できるかを試せる。戻り値はスパイで、
 * テスト後に mockRestore() で元に戻す。
 */
function pinStatTimestamps() {
  const fstatSync = fsSync.fstatSync;
  const firsts = new Map<boolean, fsSync.Stats>();
  return vi.spyOn(fsSync, 'fstatSync').mockImplementation(((
    ...args: Parameters<typeof fsSync.fstatSync>
  ) => {
    const value = Reflect.apply(fstatSync, fsSync, args) as fsSync.Stats;
    const bigint = (args[1] as fsSync.StatOptions | undefined)?.bigint === true;
    const first = firsts.get(bigint) ?? value;
    firsts.set(bigint, first);
    return Object.assign(
      Object.create(Object.getPrototypeOf(value) as object) as fsSync.Stats,
      value,
      { ctimeMs: first.ctimeMs, mtimeMs: first.mtimeMs },
    );
  }) as typeof fsSync.fstatSync);
}

/**
 * Runs `change` once the first readSync has read its bytes and before it
 * returns them, so before the read's second stat; later reads, the growth
 * check's among them, are left alone.
 *
 * 日本語
 * 最初の readSync がバイトを読み終えた後、それを返す前（つまり読み取り後の 2 回目の stat より前）に
 * `change` を 1 回だけ実行する。以降の読み取り（伸長チェックでの再読込を含む）には手を加えない。
 *
 * 【補足】mockImplementationOnce なので差し替えは 1 回限り。「読んでいる最中に別の書き手がファイルを
 * 変更した」競合状態を決定的に再現するための仕掛け。
 */
function changeDuringFirstRead(change: () => void) {
  const readSync = fsSync.readSync;
  return vi.spyOn(fsSync, 'readSync').mockImplementationOnce((...args) => {
    const count = Reflect.apply(readSync, fsSync, args) as number;
    change();
    return count;
  });
}

// 【補足】指定位置の 1 ビットを反転したコピーを返す（長さは同じで内容だけ違うデータを作る）。
function flipByte(bytes: Buffer, index: number): Buffer {
  const changed = Buffer.from(bytes);
  changed[index] ^= 1;
  return changed;
}

/**
 * A plain file several times the 64 KiB chunk the growth check compares in,
 * with bytes that differ along it, so comparing the wrong offsets shows.
 *
 * 日本語
 * 伸長チェックが比較に使う 64 KiB のチャンクの数倍の大きさを持つ普通のファイル。位置ごとにバイト値が
 * 異なるので、誤ったオフセット同士を比較すると不一致として表れる。
 *
 * 【補足】値は index % 251（素数）なので、64KiB 単位でずれても同じ並びにならない。
 */
async function largeGeneration() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-local-snapshot-'));
  roots.push(root);
  const file = path.join(root, 'large.jsonl');
  const original = Buffer.alloc(200_000);
  for (let index = 0; index < original.length; index++) {
    original[index] = index % 251;
  }
  await fs.writeFile(file, original);
  return { file, original };
}

/** Moves the file's mtime a minute ahead, past any clock tick. （ファイルの mtime を 1 分先へ進め、時計の刻みを確実に越えさせる） */
function moveTimestamps(file: string) {
  const later = new Date(Date.now() + 60_000);
  fsSync.utimesSync(file, later, later);
}

describe('local native journal snapshots', () => {
  // 【補足】スナップショット変換の基本動作を検証する:
  //   - 静的な read()（リースを取らない検査）ではファイルを書き換えない。
  //   - 封印済みセッションを open() で再開すると変換され、ヘッダーに 'managed-session/2' が入り、
  //     マニフェストのページを連結すると変換前の元ファイルのバイト列と完全に一致する（情報の欠落が無い）。
  //   - 変換後も同じコマンドの再送は同じ transactionId を返し（冪等な再生）、同じ ID で内容が違えば拒否される。
  //   - 再度閉じて開いてもコミット証明は同じで、スナップショットは 1 個のまま（再変換・ローテーションしない）。
  it('converts only sealed resume, preserves original bytes and command replay, then never rotates', async () => {
    const f = await fixture();
    const original = await fs.readFile(f.transcriptPath);
    expect(original.includes(LOCAL_MANAGED_SNAPSHOT_BASE)).toBe(false);
    await f.first.authority.close();
    await LocalJsonlManagedSessionJournalStore.read({
      ...f,
      sessionKey: f.sessionKey,
    });
    expect(await fs.readFile(f.transcriptPath)).toEqual(original);
    const resumed = await f.open();
    const { bytes, manifest } = await snapshot(f);
    expect(bytes.includes('managed-session/2')).toBe(true);
    expect(bytes.equals(original)).toBe(false);
    expect(
      Buffer.concat(
        await Promise.all(manifest.pages.map((ref) => f.resources.read(ref))),
      ),
    ).toEqual(original);
    expect(
      (await resumed.authority.submitInput(f.command('input'), f.input))
        .transactionId,
    ).toBe(f.receipt.transactionId);
    await expect(
      resumed.authority.submitInput(
        { ...f.command('input'), contentDigest: digest('conflict') },
        f.input,
      ),
    ).rejects.toThrow(/different content/);
    await resumed.authority.submitInput(f.command('tail'), {
      ...f.input,
      inputId: 'tail',
      turnId: 'tail',
    });
    const proof = resumed.authority.commitProof;
    await resumed.authority.close();
    const second = await f.open();
    expect(second.authority.commitProof).toEqual(proof);
    expect(await countSnapshots(f)).toBe(1);
    await second.authority.close();
  });

  // 【補足】変換後のファイルでも、バイト位置（maxBytes・committedBytes）は物理ファイル基準であることを検証する。
  // 変換直後のファイルサイズ（frozen）で読むと、その時点のコミット済み件数とバイト数が得られる。
  // さらにコミットマーカー無しのイベントを追記して未コミット末尾を作り、recoverUncommittedTail() が
  // その末尾だけを切り詰めて、追記前のバイト列に戻すことを確認する。
  it('keeps frozen offsets physical and truncates only an uncommitted tail', async () => {
    const f = await fixture();
    await f.first.authority.close();
    const resumed = await f.open();
    const frozen = (await fs.stat(f.transcriptPath)).size;
    await resumed.authority.submitInput(f.command('tail'), {
      ...f.input,
      inputId: 'tail',
      turnId: 'tail',
    });
    const historical = await LocalJsonlManagedSessionJournalStore.read({
      ...f,
      maxBytes: frozen,
    });
    expect(historical.committed).toBe(f.receipt.committedSequence);
    expect(historical.committedBytes).toBe(frozen);
    const before = await fs.readFile(f.transcriptPath);
    const committed = await resumed.journal.read();
    const event = {
      ...committed.events[0],
      sequence: committed.committed + 1,
      eventId: 'uncommitted',
      payload: {
        ...committed.events[0].payload,
        contentRef: {
          ...f.input.contentRef,
          resourceId: 'uncommitted-missing',
        },
      },
    };
    await resumed.journal.appendTransaction([
      {
        uuid: randomUUID(),
        subtype: 'managed_session_event_v1',
        managedSession: event,
      },
    ]);
    expect((await resumed.journal.read()).uncommitted).toBe(1);
    await resumed.journal.recoverUncommittedTail();
    expect(await fs.readFile(f.transcriptPath)).toEqual(before);
    await resumed.authority.close();
  });

  // 【補足】上限（maxBytes）付きで読んでいる最中に別の書き手が追記しても、上限までの「凍結された」
  // プレフィックスは正常に読めることを検証する（追記で伸びただけなので先頭は変わっていない）。
  it('keeps a frozen prefix readable when a writer appends during the physical read', async () => {
    const f = await fixture();
    await f.first.authority.close();
    const original = await fs.readFile(f.transcriptPath);
    const read = changeDuringFirstRead(() =>
      fsSync.appendFileSync(f.transcriptPath, 'a concurrent uncommitted tail'),
    );
    try {
      const frozen = await LocalJsonlManagedSessionJournalStore.read({
        ...f,
        maxBytes: original.length,
      });
      expect(read).toHaveBeenCalled();
      expect(frozen.committed).toBe(f.receipt.committedSequence);
      expect(frozen.uncommitted).toBe(0);
    } finally {
      read.mockRestore();
    }
  });

  // 【補足】タイムスタンプが進まない状況（pinStatTimestamps）で、読み取り中に先頭バイトを書き換えつつ
  // ファイルを伸ばした場合、上限の有無にかかわらず「読み取り中に変化した」として拒否されることを検証する。
  // 伸びたファイルは先頭を再比較するので、タイムスタンプに頼らず書き換えを検出できる。
  // it.each は表形式のパラメータでテストを複数回実行する（%s にラベルが入る）。
  it.each([
    ['without a byte bound', false],
    ['with a frozen byte bound', true],
  ] as const)(
    'refuses a growth that rewrites the prefix within one timestamp tick, %s',
    async (_label, bounded) => {
      const f = await fixture();
      await f.first.authority.close();
      const original = await fs.readFile(f.transcriptPath);
      const stats = pinStatTimestamps();
      const read = changeDuringFirstRead(() =>
        fsSync.writeFileSync(
          f.transcriptPath,
          Buffer.concat([flipByte(original, 0), Buffer.from('a tail')]),
        ),
      );
      try {
        expect(() =>
          readLocalJournalBytes(
            f.transcriptPath,
            bounded ? original.length : undefined,
          ),
        ).toThrow(/file changed while reading/);
      } finally {
        read.mockRestore();
        stats.mockRestore();
      }
    },
  );

  // 【補足】上限がファイルサイズより小さい場合、上限より後ろの書き換えと追記は無関係なので、
  // 上限までの元のバイト列がそのまま返ることを検証する（不要な拒否をしない）。
  it('reads a bound below the file size while a writer rewrites beyond it and appends', async () => {
    const f = await fixture();
    await f.first.authority.close();
    const original = await fs.readFile(f.transcriptPath);
    const bound = Math.floor(original.length / 2);
    const read = changeDuringFirstRead(() =>
      fsSync.writeFileSync(
        f.transcriptPath,
        Buffer.concat([
          flipByte(original, original.length - 1),
          Buffer.from('a tail'),
        ]),
      ),
    );
    try {
      expect(readLocalJournalBytes(f.transcriptPath, bound)).toEqual(
        original.subarray(0, bound),
      );
      expect(read).toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  // 【補足】タイムスタンプが進まない状況で、読み取り中にファイルが縮んだ（ただし上限よりは大きい）場合は
  // 拒否されることを検証する。サイズが変わった＝同一内容とはみなせず、伸長でもないため再比較の対象外。
  it('refuses a bounded read whose file shrinks but stays above the bound within one timestamp tick', async () => {
    const f = await fixture();
    await f.first.authority.close();
    const original = await fs.readFile(f.transcriptPath);
    const stats = pinStatTimestamps();
    const read = changeDuringFirstRead(() =>
      fsSync.truncateSync(
        f.transcriptPath,
        Math.floor((original.length * 3) / 4),
      ),
    );
    try {
      expect(() =>
        readLocalJournalBytes(
          f.transcriptPath,
          Math.floor(original.length / 2),
        ),
      ).toThrow(/file changed while reading/);
    } finally {
      read.mockRestore();
      stats.mockRestore();
    }
  });

  // 【補足】同じ長さで内容を書き換えた場合、タイムスタンプが動けば変化として検出され拒否されることを検証する。
  it('refuses a same-length rewrite once the timestamps move', async () => {
    const f = await fixture();
    await f.first.authority.close();
    const original = await fs.readFile(f.transcriptPath);
    const read = changeDuringFirstRead(() => {
      fsSync.writeFileSync(f.transcriptPath, flipByte(original, 0));
      moveTimestamps(f.transcriptPath);
    });
    try {
      expect(() => readLocalJournalBytes(f.transcriptPath)).toThrow(
        /file changed while reading/,
      );
    } finally {
      read.mockRestore();
    }
  });

  // 【補足】上限なしで読んでいる最中に追記された場合、最初の stat が見たサイズまでの内容
  // （追記前の元データ）が返ることを検証する。
  it('reads an unbounded generation as its first stat saw it while a writer appends', async () => {
    const f = await fixture();
    await f.first.authority.close();
    const original = await fs.readFile(f.transcriptPath);
    const read = changeDuringFirstRead(() => {
      fsSync.appendFileSync(f.transcriptPath, 'a concurrent tail');
      moveTimestamps(f.transcriptPath);
    });
    try {
      expect(readLocalJournalBytes(f.transcriptPath)).toEqual(original);
      expect(read).toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  // 【補足】伸びたファイルの先頭を再比較する際、readSync が 0 バイトしか返さない（読み切れない）場合は
  // 一致を確認できないので拒否されることを検証する。2 回目の readSync を `() => 0` に差し替えている。
  it('refuses a grown file that comes up short when it is compared again', async () => {
    const f = await fixture();
    await f.first.authority.close();
    const read = changeDuringFirstRead(() =>
      fsSync.appendFileSync(f.transcriptPath, 'a concurrent tail'),
    ).mockImplementationOnce(() => 0);
    try {
      expect(() => readLocalJournalBytes(f.transcriptPath)).toThrow(
        /file changed while reading/,
      );
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      read.mockRestore();
    }
  });

  // 【補足】比較チャンク（64KiB）より大きいファイルでも、追記後に先頭をチャンク単位で正しく再比較し、
  // 元の内容を返すことを検証する。readSync の呼び出し回数が 2 回を超える＝複数チャンクで比較した証拠。
  it('returns the first generation of a file larger than one compared chunk after an append', async () => {
    const { file, original } = await largeGeneration();
    const read = changeDuringFirstRead(() =>
      fsSync.appendFileSync(file, 'a concurrent tail'),
    );
    try {
      expect(readLocalJournalBytes(file)).toEqual(original);
      // The first read, then a comparison in more than one chunk.
      // 最初の読み取りに続き、複数チャンクに分けた比較が行われる。
      expect(read.mock.calls.length).toBeGreaterThan(2);
    } finally {
      read.mockRestore();
    }
  });

  // 【補足】大きいファイルの中間チャンク内、および最後の（端数の）チャンク内の 1 バイトを書き換えて
  // 伸ばした場合に、チャンク比較がその差異を見逃さず拒否することを検証する。
  it.each([
    ['a middle chunk', 100_000],
    ['the last, partial chunk', 199_999],
  ] as const)(
    'refuses a growth that rewrites a byte in %s of the comparison',
    async (_label, index) => {
      const { file, original } = await largeGeneration();
      const read = changeDuringFirstRead(() =>
        fsSync.writeFileSync(
          file,
          Buffer.concat([flipByte(original, index), Buffer.from('a tail')]),
        ),
      );
      try {
        expect(() => readLocalJournalBytes(file)).toThrow(
          /file changed while reading/,
        );
      } finally {
        read.mockRestore();
      }
    },
  );

  // 【補足】変換後にマニフェスト・ページ・依存資源のいずれかが消えた場合、空のセッションとして
  // 扱わず読み取りがエラーになることを検証する（黙って履歴を失うのを防ぐ）。
  // 閉じた後もロックファイルは形式 2 の封印状態（state: 'sealed', format_version: 2）を保つ。
  it.each(['manifest', 'page', 'dependency'] as const)(
    'refuses a missing %s without treating the Session as empty',
    async (kind) => {
      const f = await fixture();
      await f.first.authority.close();
      const resumed = await f.open();
      const { base, manifest } = await snapshot(f);
      const ref =
        kind === 'manifest'
          ? base.manifest
          : kind === 'page'
            ? manifest.pages[0]
            : manifest.resources[0];
      await fs.unlink(
        path.join(f.resources.sessionRoot, ref.kind, ref.resourceId),
      );
      await expect(resumed.journal.read()).rejects.toThrow();
      await resumed.authority.close();
      const lock = JSON.parse(
        await fs.readFile(
          getSessionWriterLockPath(f.runtimeBaseDir, f.sessionId),
          'utf8',
        ),
      );
      expect(lock).toMatchObject({ state: 'sealed', format_version: 2 });
    },
  );

  // 【補足】まだ変換されていない封印済みの v1 セッションで、依存資源（定義・ルートスナップショット・入力・
  // チャネル入力内の入れ子添付ファイル）が欠落または破損（空ファイル）している場合を 4×2 通り検証する:
  //   - openManagedSession() はアクティベーション前に /resource/ エラーで拒否する。
  //   - トランスクリプトは一切変更されず、activation.changed イベントも書かれない。
  //   - ロックは形式 2 の封印状態のまま、スナップショット資源ディレクトリも作られない（中途半端な変換が無い）。
  //   - 資源を元に戻せば再オープンでき、元の入力コマンドの再送が同じ transactionId を返す。
  // flatMap で依存の種類と損傷の種類の直積を作り、$damage / $dependency でテスト名に埋め込んでいる。
  it.each(
    (['definition', 'root', 'input', 'nested'] as const).flatMap((dependency) =>
      (['missing', 'corrupt'] as const).map((damage) => ({
        dependency,
        damage,
      })),
    ),
  )(
    'blocks an existing sealed v1 Session with a $damage $dependency before activation',
    async ({ dependency, damage }) => {
      const f = await fixture();
      let nestedRef = f.input.contentRef;
      if (dependency === 'nested') {
        const attachment = await f.resources.publish(
          'managed-channel-attachment',
          Buffer.from('nested attachment'),
        );
        nestedRef = attachment;
        const contentRef = await f.resources.publish(
          'managed-input',
          encodeChannelInputEnvelope({
            channelInstanceId: 'channel',
            accountId: 'account',
            accountGeneration: 1,
            platformEventId: 'event',
            semanticRevision: 1,
            routeId: 'route',
            routeRevision: 1,
            senderId: 'sender',
            chatId: null,
            threadId: null,
            subject: null,
            text: 'hello',
            attachments: [
              {
                fileName: 'input.txt',
                mimeType: 'text/plain',
                byteLength: attachment.byteLength,
                digest: attachment.digest,
                ref: attachment,
              },
            ],
            replyContext: {},
          }),
        );
        await f.first.authority.submitInput(f.command('channel'), {
          ...f.input,
          inputId: 'channel',
          turnId: 'channel',
          source: 'channel',
          contentRef,
        });
      }
      const ref =
        dependency === 'definition'
          ? f.first.authority.sessionHeader.definitionRef
          : dependency === 'root'
            ? f.first.authority.sessionHeader.rootSnapshotRef
            : dependency === 'nested'
              ? nestedRef
              : f.input.contentRef;
      await f.first.authority.close();
      const before = await fs.readFile(f.transcriptPath);
      expect(before.includes('managed_session_header_v1')).toBe(true);
      expect(before.includes(LOCAL_MANAGED_SNAPSHOT_BASE)).toBe(false);
      const resourcePath = path.join(
        f.resources.sessionRoot,
        ref.kind,
        ref.resourceId,
      );
      const original = await fs.readFile(resourcePath);
      if (damage === 'missing') await fs.unlink(resourcePath);
      else await fs.writeFile(resourcePath, Buffer.alloc(0));
      await LocalJsonlManagedSessionJournalStore.read(f);
      expect(await fs.readFile(f.transcriptPath)).toEqual(before);
      const options = {
        ...f,
        cwd: f.project,
        version: 'test',
        workerId: 'test',
        activationLeaseDurationMs: 60_000,
      };
      await expect(openManagedSession(options)).rejects.toThrow(/resource/);
      expect(await fs.readFile(f.transcriptPath)).toEqual(before);
      expect(
        (await LocalJsonlManagedSessionJournalStore.read(f)).events.some(
          (event) => event.kind === 'activation.changed',
        ),
      ).toBe(false);
      expect(
        JSON.parse(
          await fs.readFile(
            getSessionWriterLockPath(f.runtimeBaseDir, f.sessionId),
            'utf8',
          ),
        ),
      ).toMatchObject({ state: 'sealed', format_version: 2 });
      for (const kind of [
        LOCAL_MANAGED_SNAPSHOT_KIND,
        LOCAL_MANAGED_SNAPSHOT_PAGE_KIND,
      ]) {
        await expect(
          fs.access(path.join(f.resources.sessionRoot, kind)),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      }
      await fs.writeFile(resourcePath, original);
      const resumed = await openManagedSession(options);
      expect(
        (await resumed.authority.submitInput(f.command('input'), f.input))
          .transactionId,
      ).toBe(f.receipt.transactionId);
      await resumed.close();
    },
  );

  // 【補足】別のワークスペース ID（スコープ違い）でのジャーナル読み取りが拒否されること、および
  // ページ資源をシンボリックリンクに差し替えた場合も読み取りが拒否されることを検証する
  // （シンボリックリンク経由でセッション外のファイルを読ませる攻撃への対策）。
  it('refuses cross-scope reads and a symlinked page', async () => {
    const f = await fixture();
    await f.first.authority.close();
    const resumed = await f.open();
    await expect(
      LocalJsonlManagedSessionJournalStore.read({
        ...f,
        sessionKey: { ...f.sessionKey, workspaceId: 'other' },
      }),
    ).rejects.toThrow(/scope|different session/);
    const { manifest } = await snapshot(f);
    const page = manifest.pages[0];
    const file = path.join(f.resources.sessionRoot, page.kind, page.resourceId);
    const outside = path.join(f.root, 'outside');
    await fs.copyFile(file, outside);
    await fs.unlink(file);
    await fs.symlink(outside, file);
    await expect(resumed.journal.read()).rejects.toThrow();
    await resumed.authority.close();
  });

  // 【補足】変換後に追記されたコミット済み末尾のイベントが参照する資源（マニフェストには含まれない）が
  // 消えた場合を検証する。変換時点のサイズ（frozen）までなら読めるが、全体の読み取りと
  // openManagedSession() は失敗し、トランスクリプトとロック（封印状態）は変更されない。
  it('refuses a missing committed-tail dependency before a converted Session resumes', async () => {
    const f = await fixture();
    await f.first.authority.close();
    const resumed = await f.open();
    const frozen = (await fs.stat(f.transcriptPath)).size;
    const contentRef = await f.resources.publish(
      'managed-input',
      Buffer.from(JSON.stringify({ text: 'tail input' })),
    );
    await resumed.authority.submitInput(f.command('tail-resource'), {
      ...f.input,
      inputId: 'tail-resource',
      turnId: 'tail-resource',
      contentRef,
    });
    const { manifest } = await snapshot(f);
    expect(manifest.resources).not.toContainEqual(contentRef);
    await resumed.authority.close();
    const before = await fs.readFile(f.transcriptPath);
    await fs.unlink(
      path.join(
        f.resources.sessionRoot,
        contentRef.kind,
        contentRef.resourceId,
      ),
    );
    expect(
      (
        await LocalJsonlManagedSessionJournalStore.read({
          ...f,
          maxBytes: frozen,
        })
      ).committed,
    ).toBe(f.receipt.committedSequence);
    await expect(
      LocalJsonlManagedSessionJournalStore.read(f),
    ).rejects.toThrow();
    await expect(
      openManagedSession({
        ...f,
        cwd: f.project,
        version: 'test',
        workerId: 'test',
        activationLeaseDurationMs: 60_000,
      }),
    ).rejects.toThrow();
    expect(await fs.readFile(f.transcriptPath)).toEqual(before);
    expect(
      JSON.parse(
        await fs.readFile(
          getSessionWriterLockPath(f.runtimeBaseDir, f.sessionId),
          'utf8',
        ),
      ),
    ).toMatchObject({ state: 'sealed', format_version: 2 });
  });

  // 【補足】別のセッションキーでライターを開いた場合、変換（物理レイアウトの変更）より前に
  // /different Session/ エラーで拒否され、ファイルが変わらないことを検証する。
  it('refuses a different writer scope before changing the physical layout', async () => {
    const f = await fixture();
    await f.first.authority.close();
    const before = await fs.readFile(f.transcriptPath);
    const journal = await new LocalJsonlManagedSessionJournalStore(f).open({
      sessionKey: { ...f.sessionKey, workspaceId: 'other' },
    });
    await expect(journal.read()).rejects.toThrow(/different Session/);
    expect(await fs.readFile(f.transcriptPath)).toEqual(before);
    await journal.abort();
  });

  // 【補足】変換済みファイルのロックを「形式 1・存在しない PID（999999）のアクティブ状態」という
  // 古い（stale）ロックに書き換えてから再オープンする。回収後のロックは形式 2 に戻り（ダウングレードしない）、
  // 閉じれば形式 2 で封印される。その後、形式 1 のライターとして取得しようとすると拒否される
  // （古いバージョンの CLI がスナップショット形式を壊さないための形式バリア）。
  it('never downgrades a converted file while reclaiming a lower-format stale lock', async () => {
    const f = await fixture();
    await f.first.authority.close();
    const converted = await f.open();
    await converted.authority.close();
    const lockPath = getSessionWriterLockPath(f.runtimeBaseDir, f.sessionId);
    const sealed = JSON.parse(await fs.readFile(lockPath, 'utf8')) as Record<
      string,
      unknown
    >;
    const active = Object.fromEntries(
      Object.entries(sealed).filter(
        ([key]) =>
          ![
            'transcript',
            'sealed_at',
            'last_commit_sequence',
            'committed_prefix_hash',
          ].includes(key),
      ),
    );
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        ...active,
        state: 'active',
        format_version: 1,
        pid: 999_999,
      }),
    );
    const resumed = await f.open();
    expect(JSON.parse(await fs.readFile(lockPath, 'utf8'))).toMatchObject({
      state: 'active',
      format_version: 2,
    });
    await resumed.authority.close();
    expect(JSON.parse(await fs.readFile(lockPath, 'utf8'))).toMatchObject({
      state: 'sealed',
      format_version: 2,
    });
    await expect(
      SessionWriterLease.acquire({
        ...f,
        takeoverPolicy: 'certified',
        lockSchema: { schemaVersion: 3, formatVersion: 1 },
      }),
    ).rejects.toThrow();
  });

  // 【補足】スナップショット資源の公開（publishJournalSnapshot）が 1 回失敗した場合、元のトランスクリプトは
  // 変更されず、ロックは形式 2 の封印状態に戻ることを検証する。失敗を解除すれば再オープンできる。
  // prototype をスパイしているので、内部で生成されるすべてのインスタンスに差し替えが効く。
  it('preserves the old file and a sealed barrier when publication fails', async () => {
    const f = await fixture();
    await f.first.authority.close();
    const before = await fs.readFile(f.transcriptPath);
    const publish = vi
      .spyOn(
        LocalManagedSessionResourceStore.prototype,
        'publishJournalSnapshot',
      )
      .mockRejectedValueOnce(new Error('publish failed'));
    await expect(f.open()).rejects.toThrow('publish failed');
    expect(await fs.readFile(f.transcriptPath)).toEqual(before);
    expect(
      JSON.parse(
        await fs.readFile(
          getSessionWriterLockPath(f.runtimeBaseDir, f.sessionId),
          'utf8',
        ),
      ),
    ).toMatchObject({ state: 'sealed', format_version: 2 });
    publish.mockRestore();
    const resumed = await f.open();
    await resumed.authority.close();
  });

  // 【補足】トランスクリプトの置き換え rename が「実際には成功したのに例外を返す」（結果が不確定）場合を再現する。
  // ファイルは変換済みになっているが、ロックは形式 2 のアクティブ状態（フェンス）として残り、
  // 形式 1 の古いライターによる引き継ぎは拒否されることを検証する。
  it('preserves a fence after an uncertain rename and rejects old writer takeover', async () => {
    const f = await fixture();
    await f.first.authority.close();
    const rename = fs.rename;
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to);
      if (to === f.transcriptPath) throw new Error('rename outcome unknown');
    });
    await expect(f.open()).rejects.toThrow();
    expect(
      (await fs.readFile(f.transcriptPath)).includes(
        LOCAL_MANAGED_SNAPSHOT_BASE,
      ),
    ).toBe(true);
    const lock = JSON.parse(
      await fs.readFile(
        getSessionWriterLockPath(f.runtimeBaseDir, f.sessionId),
        'utf8',
      ),
    );
    expect(lock).toMatchObject({ state: 'active', format_version: 2 });
    await expect(
      SessionWriterLease.acquire({
        ...f,
        takeoverPolicy: 'certified',
        lockSchema: { schemaVersion: 3, formatVersion: 1 },
      }),
    ).rejects.toThrow();
  });

  // 【補足】セッション一覧で使うタイトル取得（readManagedSessionTitleInfoSync）の検証。変換後のファイルでも
  // スナップショット内のタイトル 'before' が読め、その後に末尾でタイトルを 'after' に更新し、大きな
  // パディングイベント（32KiB×3）でファイル末尾の表示用読み取り窓から外れても、最新の 'after' が返る。
  it('returns the latest title even when its tail update is beyond the display window', async () => {
    const f = await fixture();
    const title = (authority: LocalManagedSessionAuthority, id: string) =>
      authority.commitDomainRecord(
        f.command(id),
        {
          domain: 'session_metadata',
          content: { title: id, titleSource: 'manual' },
        },
        { class: 'trusted_entry' },
      );
    await title(f.first.authority, 'before');
    await f.first.authority.close();
    const resumed = await f.open();
    expect(
      readManagedSessionTitleInfoSync(f.transcriptPath, f.runtimeBaseDir),
    ).toMatchObject({ title: 'before' });
    await title(resumed.authority, 'after');
    for (let index = 0; index < 3; index++) {
      await resumed.authority.appendExecutionEvent(
        f.command(`padding-${index}`),
        (sequence) => ({
          v: 1,
          sequence,
          eventId: `padding-${index}`,
          sessionKey: f.sessionKey,
          kind: 'cancel.requested',
          occurredAt: 1,
          payload: {
            requestId: `padding-${index}`,
            target: { padding: 'x'.repeat(32 * 1024) },
            reason: 'test',
            requestedBy: 'test',
          },
        }),
        { class: 'trusted_entry' },
      );
    }
    expect(
      readManagedSessionTitleInfoSync(f.transcriptPath, f.runtimeBaseDir),
    ).toMatchObject({ title: 'after' });
    await resumed.authority.close();
  });

  // 【補足】先頭行が 100KB 超（fixture(100_000)）で、実行エンジン宣言が先頭 64KiB の窓に入らない
  // スナップショットでも、マネージドセッション/マネージド実行として正しく分類されることを検証する。
  //   - SessionService のレガシー実行・リネームは拒否される（マネージドセッションは権威経由でのみ操作可能）。
  //   - タイトルも読める。
  //   - ファイルを「先頭行＋改行」「改行なしの先頭行のみ」「先頭行に別の行が改行なしで連結」に
  //     切り詰めても、マネージド実行と判定され続ける（レガシー実行に誤って落ちない）。
  // bytes.indexOf(10) は最初の改行（LF = 10）の位置。
  it('classifies and reads a snapshot whose first control subtype is beyond the head window', async () => {
    const f = await fixture(100_000);
    await f.first.authority.commitDomainRecord(
      f.command('title'),
      {
        domain: 'session_metadata',
        content: { title: 'large owner', titleSource: 'manual' },
      },
      { class: 'trusted_entry' },
    );
    await f.first.authority.close();
    const resumed = await f.open();
    const { bytes } = await snapshot(f);
    expect(bytes.subarray(0, 65536).includes('session_execution_engine')).toBe(
      false,
    );
    expect(isManagedSessionTranscriptSync(f.transcriptPath)).toBe(true);
    expect(isManagedExecutionTranscriptSync(f.transcriptPath)).toBe(true);
    const service = new SessionService(f.project, {
      runtimeBaseDir: f.runtimeBaseDir,
    });
    expect(() => service.assertLegacySessionExecution(f.sessionId)).toThrow(
      /cannot execute with legacy/,
    );
    await expect(
      service.renameSession(f.sessionId, 'legacy rename'),
    ).rejects.toThrow(/rename must go through its session authority/);
    expect(
      readManagedSessionTitleInfoSync(f.transcriptPath, f.runtimeBaseDir),
    ).toMatchObject({ title: 'large owner' });
    await resumed.authority.close();
    await fs.writeFile(
      f.transcriptPath,
      bytes.subarray(0, bytes.indexOf(10) + 1),
    );
    expect(isManagedExecutionTranscriptSync(f.transcriptPath)).toBe(true);
    const owner = bytes.subarray(0, bytes.indexOf(10));
    await fs.writeFile(f.transcriptPath, owner);
    expect(isManagedExecutionTranscriptSync(f.transcriptPath)).toBe(true);
    await fs.writeFile(
      f.transcriptPath,
      Buffer.concat([
        owner,
        Buffer.from(
          `${JSON.stringify({ uuid: 'glued', type: 'system', subtype: 'turn_result' })}\n`,
        ),
      ]),
    );
    expect(isManagedExecutionTranscriptSync(f.transcriptPath)).toBe(true);
    expect(() => service.assertLegacySessionExecution(f.sessionId)).toThrow(
      /cannot execute with legacy/,
    );
  });

  // 【補足】約 700KB のキャンセルイベントを 25 件（計 17MB 超）コミットし、変換時に 16MiB 以下の
  // 複数ページへ分割されることを検証する。キャンセル要求の target は任意 JSON なので、資源参照に
  // 見える形のオブジェクト（resourceId: 'not-a-ref'）があっても依存資源として扱わないこと、
  // 変換後もコミット証明が変わらないことも確認する。大きなデータを扱うためタイムアウトを 60 秒にしている。
  it('pages large committed prefixes without guessing refs in arbitrary cancel JSON', async () => {
    const f = await fixture();
    for (let index = 0; index < 25; index++) {
      await f.first.authority.appendExecutionEvent(
        f.command(`large-${index}`),
        (sequence) => ({
          v: 1,
          sequence,
          eventId: `large-${index}`,
          sessionKey: f.sessionKey,
          kind: 'cancel.requested',
          occurredAt: 1,
          payload: {
            requestId: `large-${index}`,
            target: {
              padding: 'x'.repeat(700_000),
              resourceId: 'not-a-ref',
              kind: 'opaque',
              schemaVersion: 1,
              byteLength: 4,
              digest: 'a'.repeat(64),
            },
            reason: 'test',
            requestedBy: 'test',
          },
        }),
        { class: 'trusted_entry' },
      );
    }
    const proof = f.first.authority.commitProof;
    await f.first.authority.close();
    const resumed = await f.open();
    const { manifest } = await snapshot(f);
    expect(manifest.pages.length).toBeGreaterThan(1);
    expect(
      manifest.pages.every(
        (ref) =>
          ref.kind === LOCAL_MANAGED_SNAPSHOT_PAGE_KIND &&
          ref.byteLength <= 16 * 1024 * 1024,
      ),
    ).toBe(true);
    expect(
      manifest.resources.some((ref) => ref.resourceId === 'not-a-ref'),
    ).toBe(false);
    expect(resumed.authority.commitProof).toEqual(proof);
    await resumed.authority.close();
  }, 60_000);

  // 【補足】入力内容（不透明なユーザー JSON）の中に資源参照の形をしたオブジェクトがあっても、
  // それを依存資源と推測しないことを検証する。入力内容そのもの（contentRef）はマニフェストに含まれる。
  it('preserves opaque input JSON without treating a ref-shaped object as a dependency', async () => {
    const f = await fixture();
    const contentRef = await f.resources.publish(
      'managed-input',
      Buffer.from(
        JSON.stringify({
          opaque: { ...f.input.contentRef, resourceId: 'user-json-example' },
        }),
      ),
    );
    await f.first.authority.submitInput(f.command('opaque'), {
      ...f.input,
      inputId: 'opaque',
      turnId: 'opaque',
      contentRef,
    });
    await f.first.authority.close();
    const resumed = await f.open();
    const { manifest } = await snapshot(f);
    expect(manifest.resources).toContainEqual(contentRef);
    expect(
      manifest.resources.some((ref) => ref.resourceId === 'user-json-example'),
    ).toBe(false);
    await resumed.authority.close();
  });

  // 【補足】チャネル入力エンベロープ（encodeChannelInputEnvelope）の添付ファイルは既知の構造なので
  // 依存資源としてマニフェストに含めるが、replyContext（不透明）内の参照風オブジェクトは含めないことを検証する。
  // さらに添付ファイル資源を削除すると読み取りが失敗する（依存として実際に検証されている）ことも確認する。
  it('retains channel attachments while leaving opaque reply context alone', async () => {
    const f = await fixture();
    const attachment = await f.resources.publish(
      'managed-channel-attachment',
      Buffer.from('attachment'),
    );
    const contentRef = await f.resources.publish(
      'managed-input',
      encodeChannelInputEnvelope({
        channelInstanceId: 'channel',
        accountId: 'account',
        accountGeneration: 1,
        platformEventId: 'event',
        semanticRevision: 1,
        routeId: 'route',
        routeRevision: 1,
        senderId: 'sender',
        chatId: null,
        threadId: null,
        subject: null,
        text: 'hello',
        attachments: [
          {
            fileName: 'test.txt',
            mimeType: 'text/plain',
            byteLength: attachment.byteLength,
            digest: attachment.digest,
            ref: attachment,
          },
        ],
        replyContext: {
          ...f.input.contentRef,
          resourceId: 'opaque-reply-context',
        },
      }),
    );
    await f.first.authority.submitInput(f.command('channel'), {
      ...f.input,
      inputId: 'channel',
      turnId: 'channel',
      source: 'channel',
      contentRef,
    });
    await f.first.authority.close();
    const resumed = await f.open();
    const { manifest } = await snapshot(f);
    expect(manifest.resources).toContainEqual(attachment);
    expect(
      manifest.resources.some(
        (ref) => ref.resourceId === 'opaque-reply-context',
      ),
    ).toBe(false);
    await fs.unlink(
      path.join(
        f.resources.sessionRoot,
        attachment.kind,
        attachment.resourceId,
      ),
    );
    await expect(resumed.journal.read()).rejects.toThrow();
    await resumed.authority.close();
  });
});
