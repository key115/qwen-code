/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: DefaultSessionTranscriptStore（default-session-transcript-store.ts）のテスト。
// このストアはプロセス全体で 1 つの「transcript（会話記録 JSONL）書き込み口の管理者」で、
// セッション ID とファイルパスごとに書き込み状態（SessionWriterState）を Map で持ち、
// acquireWriter() で参照カウント付きのハンドル（SessionTranscriptWriter）を貸し出す。
// 実ファイルを使うテストでは書き込み順序・状態復元・重複排除・flush/close を、
// 後半のモック（WriterCoordinator / AppendChannelLease の偽物）を使うテストでは
// 書き込みチャネルが壊れた（poisoned）ときの回復や、取得失敗時に状態が残らないことを検証する。
// StandardSessionManager の rename / fork などがこのストア経由で JSONL に追記する。
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as nodePath from 'node:path';
import * as os from 'node:os';
import { DefaultSessionTranscriptStore } from './default-session-transcript-store.js';
import type { DefaultSessionTranscriptStoreOptions } from './default-session-transcript-store.js';
import { buildSession } from '../../../factory/session-factory.js';
import { buildMessage } from '../../../factory/message-factory.js';
import { decodeTranscriptLine } from '../../../infra/codec/transcript-entry-codec.js';
import type { AppendChannelLease } from '../../../infra/writer/append-channel-lease.js';
import type { WriterCoordinator } from '../../../infra/writer/writer-coordinator.js';
import type { TranscriptEntry } from '../../../infra/entry/transcript-entry.js';

// 【補足】一時ディレクトリ配下にバケットディレクトリ（セッションファイル置き場）を作り、後始末関数とともに返す。
async function makeTempBucket(): Promise<{
  bucketDir: string;
  cleanup: () => Promise<void>;
}> {
  const tmpDir = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'test-sessions-'));
  const bucketDir = nodePath.join(tmpDir, 'buckets', 'project');
  await fs.mkdir(bucketDir, { recursive: true });
  return {
    bucketDir,
    cleanup: async () => {
      await fs.rm(tmpDir, { recursive: true, force: true });
    },
  };
}

// 【補足】テストごとに新しいストアと一時バケットを作る。options でコーディネーター等を差し替えられる。
async function makeStore(
  options?: DefaultSessionTranscriptStoreOptions,
): Promise<{
  store: DefaultSessionTranscriptStore;
  bucketDir: string;
  cleanup: () => Promise<void>;
}> {
  const { bucketDir, cleanup } = await makeTempBucket();
  const store = new DefaultSessionTranscriptStore(options);
  return {
    store,
    bucketDir,
    cleanup,
  };
}

// 【補足】AppendChannelLease（ファイルへの追記チャネルを借りている状態）の偽物。
// 追記されたエントリをメモリ上の entries に溜め、failNext を true にすると次の append が
// 'channel poisoned' で失敗する（ディスク障害などでチャネルが使えなくなった状況の再現）。
interface MockLease extends AppendChannelLease {
  entries: TranscriptEntry[];
  failNext: boolean;
}

function createMockLease(filePath: string): MockLease {
  const entries: TranscriptEntry[] = [];
  const lease: MockLease = {
    filePath,
    entries,
    failNext: false,
    append: vi.fn(async (e) => {
      if (lease.failNext) {
        lease.failNext = false;
        throw new Error('channel poisoned');
      }
      entries.push(...e);
    }),
    barrier: vi.fn().mockResolvedValue(undefined),
    flush: vi.fn().mockResolvedValue(undefined),
    readTail: vi.fn().mockResolvedValue(Buffer.alloc(0)),
    readAll: vi.fn().mockResolvedValue(Buffer.alloc(0)),
    release: vi.fn().mockResolvedValue(undefined),
  };
  return lease;
}

// 【補足】WriterCoordinator（ファイルパスごとの追記チャネルをプロセス内で一元管理する役）の偽物。
// acquire() のたびに新しい偽リースを作って leases に記録するので、「何回チャネルを取り直したか」を数えられる。
// failNextAcquire を true にすると次の acquire が失敗する。
// `as unknown as MockCoordinator` は、全メソッドを厳密に実装していない偽物を型チェック上
// 通すための二段キャスト（Java の無検査キャストに近く、テスト専用の手法）。
interface MockCoordinator extends WriterCoordinator {
  leases: MockLease[];
  failNextAcquire: boolean;
}

function createMockCoordinator(): MockCoordinator {
  const leases: MockLease[] = [];
  const coordinator = {
    leases,
    failNextAcquire: false,
    acquire: vi.fn(async (filePath: string) => {
      if (coordinator.failNextAcquire) {
        coordinator.failNextAcquire = false;
        throw new Error('coordinator acquire failed');
      }
      const lease = createMockLease(filePath);
      leases.push(lease);
      return lease;
    }),
    flushAll: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    addCommitObserver: vi.fn().mockReturnValue(() => {}),
    canonicalizePath: vi.fn(async (p) => p),
    barrier: vi.fn().mockResolvedValue(undefined),
    publishCommittedEntries: vi.fn().mockResolvedValue(undefined),
    deleteFile: vi.fn().mockResolvedValue(undefined),
    createFileExclusive: vi.fn().mockResolvedValue(undefined),
    release: vi.fn(),
  };
  return coordinator as unknown as MockCoordinator;
}

// 【補足】transcriptBucketDir を指定したセッションを作る。書き込み先は <bucketDir>/<sessionId>.jsonl になる。
function createSession(sessionId: string, projectDir: string, bucketDir: string) {
  return buildSession({
    sessionId,
    projectDir,
    transcriptBucketDir: bucketDir,
    cwd: projectDir,
  });
}

// 【補足】書き出された JSONL を 1 行ずつデコードしてエントリ配列にする。
// デコード結果が 'entry' 以外（壊れた行など）なら、テストの前提が崩れているので即座に失敗させる。
async function readEntries(filePath: string) {
  const text = await fs.readFile(filePath, 'utf8');
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => {
      const decoded = decodeTranscriptLine(line);
      if (decoded.kind !== 'entry') {
        throw new Error(`Unexpected line kind: ${decoded.kind}`);
      }
      return decoded.entry;
    });
}

describe('DefaultSessionTranscriptStore', () => {
  let ctx: Awaited<ReturnType<typeof makeStore>>;

  beforeEach(async () => {
    ctx = await makeStore();
  });

  afterEach(async () => {
    await ctx.store.close();
    await ctx.cleanup();
  });

  // 【補足】タイトル・最後のプロンプト・メッセージを記録したときに、ファイルへ書かれるエントリの順序を固定する。
  it('writes messages and metadata to the transcript file', async () => {
    const projectDir = nodePath.join(nodePath.dirname(ctx.bucketDir), 'project');
    const session = createSession('s1', projectDir, ctx.bucketDir);
    const writer = await ctx.store.acquireWriter(session);

    await writer.recordCustomTitle('My Title');
    await writer.recordLastPrompt('last prompt');
    await writer.recordMessages([
      buildMessage({
        uuid: 'u1',
        role: 'user',
        payload: { content: 'hello' },
        timestamp: '2026-01-01T00:00:00.000Z',
      }),
      buildMessage({
        uuid: 'a1',
        role: 'assistant',
        payload: { content: 'hi' },
        timestamp: '2026-01-01T00:00:01.000Z',
      }),
    ]);
    await writer.close();

    const filePath = nodePath.join(ctx.bucketDir, 's1.jsonl');
    const entries = await readEntries(filePath);
    const types = entries.map((e) => e.type);

    // Buffered metadata is flushed before the first user message; after the
    // assistant message the cached metadata tail is refreshed at the end of
    // the file, matching the legacy SessionTranscriptWriter behaviour.
    //
    // 日本語
    // バッファしていたメタデータは最初のユーザーメッセージの前に書き出される。アシスタントの
    // メッセージの後には、キャッシュしているメタデータの末尾部分（tail）がファイル末尾で書き直される。
    // これは旧来の SessionTranscriptWriter と同じ挙動である。
    // 【補足】active-leaf は「現在の会話の末端メッセージ」を示すエントリ【推測】。メタデータをファイル末尾に
    // 置き直すのは、一覧表示で末尾だけ読めば（readTail）タイトル等を取得できるようにするため。
    expect(types).toEqual([
      'last-prompt',
      'custom-title',
      'user',
      'assistant',
      'active-leaf',
      'last-prompt',
      'custom-title',
      'active-leaf',
    ]);

    const userEntry = entries.find((e) => e.type === 'user');
    expect(userEntry).toMatchObject({
      uuid: 'u1',
      sessionId: 's1',
      parentUuid: null,
      message: { content: 'hello' },
    });
  });

  // 【補足】一度閉じた後に同じセッションで書き込み口を取り直したとき、既存ファイルから
  // 状態（最後のメッセージ UUID＝親カーソル）を復元し、続きのメッセージの parentUuid を正しく繋げること。
  it('restores state when re-acquiring an existing transcript', async () => {
    const projectDir = nodePath.join(nodePath.dirname(ctx.bucketDir), 'project');
    const session = createSession('s1', projectDir, ctx.bucketDir);

    const writer1 = await ctx.store.acquireWriter(session);
    await writer1.recordCustomTitle('Original Title');
    await writer1.recordMessages([
      buildMessage({
        uuid: 'u1',
        role: 'user',
        payload: { content: 'hello' },
        timestamp: '2026-01-01T00:00:00.000Z',
      }),
    ]);
    await writer1.close();

    const writer2 = await ctx.store.acquireWriter(session);
    await writer2.recordMessages([
      buildMessage({
        uuid: 'a1',
        role: 'assistant',
        payload: { content: 'hi again' },
        timestamp: '2026-01-01T00:00:01.000Z',
      }),
    ]);
    await writer2.close();

    const filePath = nodePath.join(ctx.bucketDir, 's1.jsonl');
    const entries = await readEntries(filePath);
    // The writer restored the parent cursor from the existing transcript so
    // the new assistant message is linked to the previous user message.
    //
    // 日本語
    // writer は既存の transcript から親カーソル（parent cursor）を復元したので、
    // 新しいアシスタントメッセージは直前のユーザーメッセージに紐付けられる。
    const assistant = entries.find((e) => e.type === 'assistant');
    expect(assistant).toMatchObject({
      uuid: 'a1',
      parentUuid: 'u1',
    });
  });

  // 【補足】同じメッセージ（同じ UUID）を 2 回記録しても、ファイルには 1 回しか書かれないこと（重複排除）。
  it('deduplicates already-written messages', async () => {
    const projectDir = nodePath.join(nodePath.dirname(ctx.bucketDir), 'project');
    const session = createSession('s1', projectDir, ctx.bucketDir);
    const writer = await ctx.store.acquireWriter(session);

    const message = buildMessage({
      uuid: 'u1',
      role: 'user',
      payload: { content: 'hello' },
      timestamp: '2026-01-01T00:00:00.000Z',
    });

    await writer.recordMessages([message]);
    await writer.recordMessages([message]);
    await writer.close();

    const filePath = nodePath.join(ctx.bucketDir, 's1.jsonl');
    const entries = await readEntries(filePath);
    expect(entries.filter((e) => e.type === 'user').length).toBe(1);
  });

  // 【補足】ストアの flushAll() で、閉じていない書き込み口のバッファもディスクに書き出されること。
  it('flushes all active writers on flushAll', async () => {
    const projectDir = nodePath.join(nodePath.dirname(ctx.bucketDir), 'project');
    const session = createSession('s1', projectDir, ctx.bucketDir);
    const writer = await ctx.store.acquireWriter(session);

    await writer.recordMessages([
      buildMessage({
        uuid: 'u1',
        role: 'user',
        payload: { content: 'hello' },
        timestamp: '2026-01-01T00:00:00.000Z',
      }),
    ]);
    await ctx.store.flushAll();

    const filePath = nodePath.join(ctx.bucketDir, 's1.jsonl');
    const entries = await readEntries(filePath);
    expect(entries.some((e) => e.type === 'user')).toBe(true);

    await writer.close();
  });

  // 【補足】同じセッションで 2 回 acquireWriter() すると、別々のハンドルだが内部の書き込み状態は共有される。
  // 片方を close しても、もう片方は引き続き書き込める（参照カウント方式）ことを確認する。
  it('returns independent leases that share the same underlying writer', async () => {
    const projectDir = nodePath.join(nodePath.dirname(ctx.bucketDir), 'project');
    const session = createSession('s1', projectDir, ctx.bucketDir);

    const writer1 = await ctx.store.acquireWriter(session);
    const writer2 = await ctx.store.acquireWriter(session);

    expect(writer1.filePath).toBe(writer2.filePath);
    expect(writer1.sessionId).toBe(writer2.sessionId);

    await writer1.recordMessages([
      buildMessage({
        uuid: 'u1',
        role: 'user',
        payload: { content: 'hello' },
        timestamp: '2026-01-01T00:00:00.000Z',
      }),
    ]);
    await writer1.close();

    await writer2.recordMessages([
      buildMessage({
        uuid: 'a1',
        role: 'assistant',
        payload: { content: 'hi' },
        timestamp: '2026-01-01T00:00:01.000Z',
      }),
    ]);
    await writer2.close();

    const filePath = nodePath.join(ctx.bucketDir, 's1.jsonl');
    const entries = await readEntries(filePath);
    expect(entries.filter((e) => e.type === 'user').length).toBe(1);
    expect(entries.filter((e) => e.type === 'assistant').length).toBe(1);
  });

  // 【補足】close() 済みのストアからは書き込み口を取得できない（例外になる）。
  it('throws when acquiring a writer after the store is closed', async () => {
    const projectDir = nodePath.join(nodePath.dirname(ctx.bucketDir), 'project');
    const session = createSession('s1', projectDir, ctx.bucketDir);

    await ctx.store.close();
    await expect(ctx.store.acquireWriter(session)).rejects.toThrow(
      'SessionTranscriptStore is closed',
    );
  });

  // 【補足】ストアの close() は貸し出し中の writer もすべて閉じ、未書き込みのデータも書き出す。
  // その後に writer を使おうとすると 'SessionTranscriptWriter is closed' になる。
  it('closes all active writers when the store is closed', async () => {
    const projectDir = nodePath.join(nodePath.dirname(ctx.bucketDir), 'project');
    const session = createSession('s1', projectDir, ctx.bucketDir);
    const writer = await ctx.store.acquireWriter(session);

    await writer.recordMessages([
      buildMessage({
        uuid: 'u1',
        role: 'user',
        payload: { content: 'hello' },
        timestamp: '2026-01-01T00:00:00.000Z',
      }),
    ]);
    await ctx.store.close();

    const filePath = nodePath.join(ctx.bucketDir, 's1.jsonl');
    const entries = await readEntries(filePath);
    expect(entries.some((e) => e.type === 'user')).toBe(true);

    await expect(writer.recordMessages([])).rejects.toThrow('SessionTranscriptWriter is closed');
  });

  // 【補足】acquireWriter の options.bucketDir を指定すると、セッション側の保存先より優先されること。
  // 上書き先にだけファイルができ、元の場所には作られないことを確認する。
  it('uses options.bucketDir to override the session bucket directory', async () => {
    const { bucketDir: overrideBucketDir, cleanup: overrideCleanup } = await makeTempBucket();
    const projectDir = nodePath.join(nodePath.dirname(ctx.bucketDir), 'project');
    const session = createSession('s1', projectDir, ctx.bucketDir);

    const writer = await ctx.store.acquireWriter(session, {
      bucketDir: overrideBucketDir,
    });
    await writer.recordMessages([
      buildMessage({
        uuid: 'u1',
        role: 'user',
        payload: { content: 'hello' },
        timestamp: '2026-01-01T00:00:00.000Z',
      }),
    ]);
    await writer.close();

    const overridePath = nodePath.join(overrideBucketDir, 's1.jsonl');
    const originalPath = nodePath.join(ctx.bucketDir, 's1.jsonl');
    expect(await fs.stat(overridePath).then(() => true, () => false)).toBe(true);
    expect(await fs.stat(originalPath).then(() => true, () => false)).toBe(false);

    await overrideCleanup();
  });

  // 【補足】セッション ID ごとに別ファイル（s1.jsonl / s2.jsonl）に書き分けられること。
  it('writes different sessions to different transcript files', async () => {
    const projectDir = nodePath.join(nodePath.dirname(ctx.bucketDir), 'project');
    const session1 = createSession('s1', projectDir, ctx.bucketDir);
    const session2 = createSession('s2', projectDir, ctx.bucketDir);

    const writer1 = await ctx.store.acquireWriter(session1);
    const writer2 = await ctx.store.acquireWriter(session2);

    await writer1.recordMessages([
      buildMessage({
        uuid: 'u1',
        role: 'user',
        payload: { content: 'one' },
        timestamp: '2026-01-01T00:00:00.000Z',
      }),
    ]);
    await writer2.recordMessages([
      buildMessage({
        uuid: 'u2',
        role: 'user',
        payload: { content: 'two' },
        timestamp: '2026-01-01T00:00:00.000Z',
      }),
    ]);
    await writer1.close();
    await writer2.close();

    const entries1 = await readEntries(nodePath.join(ctx.bucketDir, 's1.jsonl'));
    const entries2 = await readEntries(nodePath.join(ctx.bucketDir, 's2.jsonl'));
    expect(entries1.some((e) => e.type === 'user' && (e as { uuid: string }).uuid === 'u1')).toBe(true);
    expect(entries2.some((e) => e.type === 'user' && (e as { uuid: string }).uuid === 'u2')).toBe(true);
  });

  // 【補足】書き込みチャネルが壊れた（追記が例外になった）後の回復手順を確認する:
  //   1. 1 件目の書き込みは成功する。
  //   2. 偽リースの failNext を立て、次の追記を失敗させる。
  //   3. 失敗した書き込み状態はストアから捨てられる（evict）。
  //   4. 次の acquireWriter() で新しいチャネルが作られ、書き込みが再開できる（leases が 2 つ以上になる）。
  // これが無いと、一度の I/O エラーでそのセッションの記録が永久に止まってしまう。
  it('recovers from a poisoned channel by evicting and rebuilding on next acquire', async () => {
    const coordinator = createMockCoordinator();
    const store = new DefaultSessionTranscriptStore({ coordinator });
    const projectDir = '/project';
    const session = buildSession({
      sessionId: 's1',
      projectDir,
      transcriptBucketDir: '/project/.qwen/buckets',
      cwd: projectDir,
    });

    const writer1 = await store.acquireWriter(session);
    await writer1.recordMessages([
      buildMessage({ uuid: 'u1', role: 'user', payload: { content: 'hello' } }),
    ]);

    // Force the underlying channel to fail on the next append.
    // 下層のチャネルが次の append で失敗するように強制する。
    const lease1 = coordinator.leases[0] as ReturnType<typeof createMockLease>;
    lease1.failNext = true;

    await expect(
      writer1.recordMessages([
        buildMessage({ uuid: 'a1', role: 'assistant', payload: { content: 'hi' } }),
      ]),
    ).rejects.toThrow('channel poisoned');
    await writer1.close();

    // A new acquire should create a fresh channel lease.
    // 新たに acquire すると、新しいチャネルのリースが作られるはず。
    const writer2 = await store.acquireWriter(session);
    await writer2.recordMessages([
      buildMessage({ uuid: 'a1', role: 'assistant', payload: { content: 'hi' } }),
    ]);
    await writer2.close();

    expect(coordinator.leases.length).toBeGreaterThanOrEqual(2);
    await store.close();
  });

  // 【補足】コーディネーターの acquire 自体が失敗したら、その例外をそのまま呼び出し元に伝え、
  // 中途半端な書き込み状態を Map に残さないこと。2 回続けて失敗させても同じエラーになる＝
  // 前回の失敗が残骸として残っていないことを確かめている。
  it('propagates coordinator acquire failures without leaking state entries', async () => {
    const coordinator = createMockCoordinator();
    const store = new DefaultSessionTranscriptStore({ coordinator });
    const projectDir = '/project';
    const session = buildSession({
      sessionId: 's1',
      projectDir,
      transcriptBucketDir: '/project/.qwen/buckets',
      cwd: projectDir,
    });

    coordinator.failNextAcquire = true;
    await expect(store.acquireWriter(session)).rejects.toThrow('coordinator acquire failed');

    coordinator.failNextAcquire = true;
    await expect(store.acquireWriter(session)).rejects.toThrow('coordinator acquire failed');

    await store.close();
  });
});
