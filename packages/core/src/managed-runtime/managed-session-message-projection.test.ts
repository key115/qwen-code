/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./managed-session-message-projection.ts のテスト。2 つの describe からなる。
// 1. 'managed session message projection': ChatRecord を `message.committed` イベント＋本文リソースとして
//    権威ログにコミットし（ManagedSessionMessageProjection.commit）、それを読み手向けの ChatRecord 配列へ
//    射影し直す処理（project / readManagedSessionRecords）を、本物のジャーナル・リソースストアで検証する。
//    コミットの順序付け、壊れたログ（手で継ぎ足したイベント）の拒否、ホット経路（稼働中 authority）と
//    コールド経路（ファイルからの読み取り専用）の一致、バイト予算の上限などを扱う。
// 2. 'managed message body cache': プロセス内で本文を共有キャッシュする ManagedMessageBodyCache の
//    上限・追い出し（eviction）方針・GC 連動の解放などを、偽のストアで細かく検証する。
// 関連: ./managed-session-record-sink.ts（実際の書き込み元）、./managed-session-authority.ts（権威ログ）。

import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import type { ChatRecord } from '../services/chatRecordingService.js';
import {
  LocalManagedSessionAuthority,
  readManagedSessionLog,
} from './managed-session-authority.js';
import {
  MANAGED_MESSAGE_BODY_ENTRY_BYTES,
  ManagedMessageBodyCache,
  ManagedSessionMessageProjection,
  ManagedSessionProjectionLimitError,
  projectManagedSessionTitleInfo,
  readManagedSessionRecords,
} from './managed-session-message-projection.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import { ManagedSessionRecordSink } from './managed-session-record-sink.js';
import type { ManagedSessionResourceStore } from './managed-session-storage.js';
import { managedSessionResourceRoot } from '../utils/sessionStorageUtils.js';
import {
  assertManagedSessionDurableRef,
  MANAGED_SESSION_LIMITS,
  managedSessionEventsDigest,
  ManagedSessionRecordError,
  parseManagedSessionEvent,
  type ManagedSessionDurableRef,
} from './managed-session-records.js';

// 【補足】DIGEST はダミーの SHA-256（16 進 64 文字）。HOLDS は「activation act-1 / epoch 1 を保持する
// harness」というアクター情報で、メッセージやチェックポイントのコミット時に書き手の正当性の確認に使われる。
// `as const` で各プロパティをリテラル型の readonly にし、class の型が 'harness' に絞られるようにしている。
const DIGEST = 'e'.repeat(64);
const sessionId = '550e8400-e29b-41d4-a716-446655440000';
const sessionKey = { tenantId: 't1', workspaceId: 'w1', sessionId };
const HOLDS = {
  class: 'harness',
  activation: { activationId: 'act-1', epoch: 1 },
} as const;

const temporaryDirectories = new Set<string>();

afterEach(async () => {
  for (const directory of temporaryDirectories) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

// 【補足】authority へ渡すコマンドの雛形（操作名・冪等キーの commandId・セッションキー・内容ダイジェスト）。
function command(operation: string, commandId: string) {
  return { operation, commandId, sessionKey, contentDigest: DIGEST };
}

interface Harness {
  authority: LocalManagedSessionAuthority;
  projection: ManagedSessionMessageProjection;
  store: LocalManagedSessionResourceStore;
  transcriptPath: string;
  runtimeBaseDir: string;
  close(): Promise<void>;
}

// 【補足】テスト環境の構築: 一時ディレクトリに本番と同じ配置でトランスクリプトを作り、書き込みロックを取って
// authority を新規作成し、activation（act-1 / epoch 1）を 'active' にするイベントを coordinator として追記する。
// その上で authority とストアを結んだ ManagedSessionMessageProjection を返す。
async function createHarness(): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-managed-proj-'));
  temporaryDirectories.add(root);
  const projectRoot = path.join(root, 'project');
  const runtimeBaseDir = path.join(root, 'runtime');
  await fs.mkdir(projectRoot, { recursive: true });
  await fs.mkdir(runtimeBaseDir, { recursive: true });
  const transcriptPath = path.join(
    new Storage(projectRoot, runtimeBaseDir).getProjectDir(),
    'chats',
    `${sessionId}.jsonl`,
  );
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });

  const store = LocalManagedSessionResourceStore.create({
    runtimeBaseDir,
    sessionKey,
  });
  const lease = await LocalManagedSessionAuthority.acquireWriter({
    runtimeBaseDir,
    sessionId,
    transcriptPath,
  });
  const authority = await LocalManagedSessionAuthority.open({
    journal: LocalJsonlManagedSessionJournalStore.fromLease(lease, sessionKey),
    sessionKey,
    cwd: projectRoot,
    version: 'test',
    resources: store,
    create: {
      definitionRef: await store.publish(
        'managed-session-definition',
        Buffer.from('{}'),
      ),
      rootSnapshotRef: await store.publish(
        'managed-session-root-snapshot',
        Buffer.from('{}'),
      ),
      createdBy: 'daemon',
    },
  });
  await authority.appendExecution(
    command('claimActivation', 'cmd-act-1'),
    [
      {
        v: 1,
        sequence: 1,
        eventId: 'evt-act-1',
        sessionKey,
        kind: 'activation.changed',
        occurredAt: 1,
        payload: {
          activationId: 'act-1',
          epoch: 1,
          workerId: 'worker-1',
          subject: {
            type: 'activation',
            scopeId: 'act-1',
            activationId: 'act-1',
            epoch: 1,
          },
          phase: 'active',
          leaseDurationMs: 60_000,
          expiresAt: 2,
          installRef: await store.publish('managed-test', Buffer.from('test')),
          boundaryRef: null,
        },
      },
    ],
    { class: 'coordinator' },
  );

  return {
    authority,
    projection: new ManagedSessionMessageProjection(authority, store),
    store,
    transcriptPath,
    runtimeBaseDir,
    close: () => authority.close(),
  };
}

/** Deliberately varied: a plain turn, model metadata, and a system subtype. （意図的に多様にしている: 普通のターン、モデルのメタデータ付き、system の subtype 付き） */
// 【補足】射影が「損失なし（lossless）」であることを確かめるため、model / usageMetadata / subtype など
// 様々なフィールドを含めている。
const records: ChatRecord[] = [
  {
    uuid: 'rec-user-1',
    parentUuid: null,
    sessionId,
    timestamp: '2026-09-01T10:00:00.000Z',
    type: 'user',
    cwd: '/workspace',
    version: '1.2.3',
    message: { role: 'user', parts: [{ text: 'summarise the design docs' }] },
  },
  {
    uuid: 'rec-assistant-1',
    parentUuid: 'rec-user-1',
    sessionId,
    timestamp: '2026-09-01T10:00:05.000Z',
    type: 'assistant',
    cwd: '/workspace',
    version: '1.2.3',
    model: 'qwen3-coder-plus',
    contextWindowSize: 262144,
    usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 45 },
    message: { role: 'model', parts: [{ text: 'Here is the summary.' }] },
  },
  {
    uuid: 'rec-system-1',
    parentUuid: 'rec-assistant-1',
    sessionId,
    timestamp: '2026-09-01T10:00:06.000Z',
    type: 'system',
    subtype: 'slash_command',
    cwd: '/workspace',
    version: '1.2.3',
  },
] as ChatRecord[];

// 【補足】ログに直接継ぎ足すための checkpoint.committed イベントを組み立てる（過去の書き手が残したかもしれない
// チェックポイントの再現用）。sequence は現在のコミット済みシーケンスの次、coveredSequence は現在値。
function historicalCheckpoint(
  harness: Harness,
  stateRef: ManagedSessionDurableRef,
  id = 'branch-1',
  previous: string | null = null,
) {
  return parseManagedSessionEvent({
    v: 1,
    sequence: harness.authority.committedSequence + 1,
    eventId: `checkpoint:${id}`,
    sessionKey,
    kind: 'checkpoint.committed',
    occurredAt: 1,
    subject: { type: 'activation', scopeId: 'act-1', ...HOLDS.activation },
    payload: {
      checkpointId: id,
      coveredSequence: harness.authority.committedSequence,
      previousCheckpointId: previous,
      stateRef,
      boundary: null,
    },
  });
}

// 【補足】ブランチポイント（branch_checkpoint、会話の分岐点）を表す記録。records[1]（assistant）を分岐元とする。
const branchRecord: ChatRecord = {
  ...records[2],
  uuid: 'branch-1',
  subtype: 'branch_checkpoint',
  systemPayload: {
    v: 1,
    startExclusiveRecordUuid: null,
    assistantRecordUuid: records[1].uuid,
  },
};

describe('managed session message projection', () => {
  // 【補足】project(cut) にコミット位置（カット）を渡すと、その位置までの本文だけを読むことを検証する。
  // カットより後のメッセージ本文の読み込みを失敗させるようモックしても、project(cut) は成功し、
  // カット無しの project() はその失敗をそのまま伝播する（後続の欠損を黙って無視しない）。
  it('projects a fixed committed cut without reading later missing messages', async () => {
    const harness = await createHarness();
    try {
      const sink = new ManagedSessionRecordSink(
        harness.authority,
        harness.store,
        () => HOLDS,
      );
      await sink.write(records[0]);
      const cut = harness.authority.committedSequence;
      await sink.write(records[1]);
      const latest = harness.authority
        .eventsInSequenceRange(cut + 1, harness.authority.committedSequence)
        .find((event) => event.kind === 'message.committed')!;
      const missing = latest.payload[
        'contentRef'
      ] as unknown as ManagedSessionDurableRef;
      const read = harness.store.read.bind(harness.store);
      vi.spyOn(harness.store, 'read').mockImplementation((reference) =>
        reference.resourceId === missing.resourceId
          ? Promise.reject(new Error('later message unavailable'))
          : read(reference),
      );
      await expect(sink.project(cut)).resolves.toEqual([records[0]]);
      await expect(sink.project()).rejects.toThrow('later message unavailable');
    } finally {
      await harness.close();
    }
  });

  // 【補足】コミットの直列化（キュー）を検証する。チェックポイントの本体発行を Promise で止めておき、
  // その間にメッセージのコミットを開始する。チェックポイントを解放すると、先に始まったチェックポイントが
  // シーケンス 2、後のメッセージが 3 になる（後から来たコミットが追い越さない）ことを確認する。
  // `let releaseCheckpoint!: () => void;` の `!` は「後で必ず代入される」と型検査器に伝える明確な代入アサーション。
  it('assigns the message sequence after earlier queued commits', async () => {
    const harness = await createHarness();
    const publish = harness.store.publish.bind(harness.store);
    let releaseCheckpoint!: () => void;
    const checkpointReleased = new Promise<void>((resolve) => {
      releaseCheckpoint = resolve;
    });
    let checkpointPublishStarted!: () => void;
    const checkpointPublishing = new Promise<void>((resolve) => {
      checkpointPublishStarted = resolve;
    });
    vi.spyOn(harness.store, 'publish').mockImplementation(
      async (kind, body) => {
        if (kind === 'managed-checkpoint') {
          checkpointPublishStarted();
          await checkpointReleased;
        }
        return publish(kind, body);
      },
    );
    const appendEvent = vi.spyOn(harness.authority, 'appendExecutionEvent');

    try {
      const checkpoint = harness.authority.commitCheckpoint(
        command('commitCheckpoint', 'queued-checkpoint'),
        { state: Buffer.from('checkpoint'), boundary: null },
        HOLDS,
      );
      await checkpointPublishing;
      const message = harness.projection.commit(
        command('commitMessage', 'queued-message'),
        { record: records[0] },
        HOLDS,
      );
      await vi.waitFor(() => expect(appendEvent).toHaveBeenCalledOnce());

      releaseCheckpoint();
      await expect(Promise.all([checkpoint, message])).resolves.toHaveLength(2);
      expect(harness.authority.committedSequence).toBe(3);
      await expect(harness.projection.project()).resolves.toEqual([records[0]]);
    } finally {
      releaseCheckpoint();
      await harness.close();
    }
  });

  // 【補足】前のテストと同様の状況で、さらに activation の解放（releaseActivation）も後から始める。
  // 解放イベントは、先にキューされたチェックポイント・メッセージの後ろ（シーケンス 4）に並ぶことを確認する。
  it('assigns an activation transition after earlier queued commits', async () => {
    const harness = await createHarness();
    const publish = harness.store.publish.bind(harness.store);
    let releaseCheckpoint!: () => void;
    const checkpointReleased = new Promise<void>((resolve) => {
      releaseCheckpoint = resolve;
    });
    let checkpointPublishStarted!: () => void;
    const checkpointPublishing = new Promise<void>((resolve) => {
      checkpointPublishStarted = resolve;
    });
    let boundaryPublished!: () => void;
    const boundaryPublishing = new Promise<void>((resolve) => {
      boundaryPublished = resolve;
    });
    vi.spyOn(harness.store, 'publish').mockImplementation(
      async (kind, body) => {
        if (kind === 'managed-checkpoint') {
          checkpointPublishStarted();
          await checkpointReleased;
        }
        const result = await publish(kind, body);
        if (kind === 'managed-activation-boundary') boundaryPublished();
        return result;
      },
    );
    const appendEvent = vi.spyOn(harness.authority, 'appendExecutionEvent');

    try {
      const checkpoint = harness.authority.commitCheckpoint(
        command('commitCheckpoint', 'queued-checkpoint'),
        { state: Buffer.from('checkpoint'), boundary: null },
        HOLDS,
      );
      await checkpointPublishing;
      const message = harness.projection.commit(
        command('commitMessage', 'queued-message'),
        { record: records[0] },
        HOLDS,
      );
      await vi.waitFor(() => expect(appendEvent).toHaveBeenCalledOnce());
      const release = harness.authority.releaseActivation();
      // The release queues its commit synchronously once its boundary body is
      // published; a macrotask turn drains that microtask chain.
      //
      // 日本語
      // 解放処理は境界（boundary）本体が発行されるとすぐ同期的にコミットをキューに入れる。
      // マクロタスク 1 回分（setImmediate）待つことで、そのマイクロタスクの連鎖を消化させる。
      // 【補足】Promise の then はマイクロタスクで、setImmediate はマクロタスク。マクロタスクを 1 回待てば
      // それまでに積まれたマイクロタスクはすべて実行済みになる（Node.js のイベントループの性質）。
      await boundaryPublishing;
      await new Promise((resolve) => {
        setImmediate(resolve);
      });

      releaseCheckpoint();
      await expect(
        Promise.all([checkpoint, message, release]),
      ).resolves.toHaveLength(3);
      expect(
        harness.authority
          .readEvents()
          .map((event) => [event.sequence, event.kind]),
      ).toEqual([
        [1, 'activation.changed'],
        [2, 'checkpoint.committed'],
        [3, 'message.committed'],
        [4, 'activation.changed'],
      ]);
    } finally {
      releaseCheckpoint();
      await harness.close();
    }
  });

  // 【補足】Harness のチェックポイント状態（JSON でも任意のバイト列でも）は ChatRecord として射影されず、
  // 読み手向けの一覧にはメッセージだけが現れること、チェックポイント状態自体は readCheckpointState で
  // そのまま読めることを確認する。
  it.each([
    [
      'JSON',
      Buffer.from(JSON.stringify({ continuation: { phase: 'before_model' } })),
    ],
    ['opaque bytes', Buffer.from([0, 255, 1, 2])],
  ])(
    'does not project a %s Harness checkpoint as a ChatRecord',
    async (_label, state) => {
      const harness = await createHarness();
      try {
        await harness.projection.commit(
          command('commitMessage', 'cmd-msg-0'),
          { record: records[0] },
          HOLDS,
        );
        await harness.authority.commitCheckpoint(
          command('commitCheckpoint', 'cmd-checkpoint'),
          { state, boundary: null },
          HOLDS,
        );
        await expect(
          readManagedSessionRecords({
            transcriptPath: harness.transcriptPath,
            runtimeBaseDir: harness.runtimeBaseDir,
            sessionKey,
          }),
        ).resolves.toEqual([records[0]]);
        expect(await harness.authority.readCheckpointState()).toEqual(state);
      } finally {
        await harness.close();
      }
    },
  );

  // 【補足】readManagedSessionRecords に maxBodyBytes（呼び出し元のバイト予算）を渡すと、読んだ本文の合計が
  // 予算を超えた時点で ManagedSessionProjectionLimitError を投げて読み取りを打ち切ることを検証する。
  // measuredBytes が 1 件目より大きく全件合計より小さい = 全件を読み切る前に止まっていることの確認。
  // 巨大なセッションでメモリを使い果たさないための保護。
  it('stops projecting Managed bodies once the caller byte budget is exceeded', async () => {
    const harness = await createHarness();
    try {
      const third = {
        ...records[0],
        uuid: 'rec-user-2',
        parentUuid: records[1].uuid,
      } as ChatRecord;
      for (const [index, record] of [records[0], records[1], third].entries()) {
        await harness.projection.commit(
          command('commitMessage', `cmd-budget-${index}`),
          { record },
          HOLDS,
        );
      }
      const firstBytes = Buffer.byteLength(JSON.stringify(records[0]), 'utf8');
      const totalBytes =
        Buffer.byteLength(JSON.stringify(records[0]), 'utf8') +
        Buffer.byteLength(JSON.stringify(records[1]), 'utf8') +
        Buffer.byteLength(JSON.stringify(third), 'utf8');
      let caught: unknown;
      try {
        await readManagedSessionRecords({
          transcriptPath: harness.transcriptPath,
          runtimeBaseDir: harness.runtimeBaseDir,
          sessionKey,
          maxBodyBytes: firstBytes + 1,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ManagedSessionProjectionLimitError);
      const error = caught as ManagedSessionProjectionLimitError;
      expect(error.maxBytes).toBe(firstBytes + 1);
      expect(error.measuredBytes).toBeGreaterThan(firstBytes);
      expect(error.measuredBytes).toBeLessThan(totalBytes);
    } finally {
      await harness.close();
    }
  });

  // 【補足】不正なタイムスタンプを持つ記録について、2 つの防御線を検証する:
  // 1. 書き込み時: commit が /invalid reader-facing record/ で拒否し、シーケンスは進まない。
  // 2. 読み取り時: 古い書き手が残したかもしれないログを再現するため、イベント行とコミットマーカー行を
  //    ファイルへ直接追記（splice）する。コールド読み取りもそれを型付きのエラーで拒否する。
  // マーカーには eventsDigest と previousCommitDigest（直前マーカーのダイジェスト = ハッシュ連鎖）が必要。
  it('rejects an invalid timestamp in a durable reader-facing record', async () => {
    const harness = await createHarness();
    // The writer fence and the cold reader share one acceptance predicate, so
    // the commit is refused before the log can carry the record.
    //
    // 日本語
    // 書き手側のフェンスとコールドの読み手は同じ受理判定を共有するので、
    // ログがその記録を運ぶ前にコミットが拒否される。
    const before = harness.authority.committedSequence;
    await expect(
      harness.projection.commit(
        command('commitMessage', 'invalid-timestamp'),
        {
          record: {
            ...records[0],
            timestamp: 'not-a-timestamp',
          },
        },
        HOLDS,
      ),
    ).rejects.toThrow(/invalid reader-facing record/);
    expect(harness.authority.committedSequence).toBe(before);
    await harness.close();

    // A log a writer from before that fence could have left is still refused
    // at read time: the event is spliced into the committed log directly.
    //
    // 日本語
    // そのフェンス導入前の書き手が残したかもしれないログも、読み取り時に拒否される:
    // ここではイベントをコミット済みログへ直接継ぎ足して再現する。
    const contentRef = await harness.store.publish(
      'managed-message',
      Buffer.from(
        JSON.stringify({ ...records[0], timestamp: 'not-a-timestamp' }),
        'utf8',
      ),
    );
    const scan = await readManagedSessionLog({
      transcriptPath: harness.transcriptPath,
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionKey,
    });
    const event = parseManagedSessionEvent({
      v: 1,
      sequence: scan.committed + 1,
      eventId: 'message:invalid-timestamp',
      sessionKey,
      kind: 'message.committed',
      occurredAt: 1,
      subject: {
        type: 'activation',
        scopeId: 'act-1',
        activationId: 'act-1',
        epoch: 1,
      },
      payload: {
        messageId: 'rec-user-1',
        role: 'user',
        contentRef,
        parentMessageId: null,
      },
    });
    const marker = {
      transactionId: 'invalid-timestamp',
      commandId: 'invalid-timestamp',
      operation: 'commitMessage',
      contentDigest: DIGEST,
      firstSequence: event.sequence,
      lastSequence: event.sequence,
      eventCount: 1,
      eventsDigest: managedSessionEventsDigest([event]),
      previousCommitDigest: scan.lastMarkerDigest,
    };
    await fs.appendFile(
      harness.transcriptPath,
      [
        JSON.stringify({
          subtype: 'managed_session_event_v1',
          managedSession: event,
        }),
        JSON.stringify({
          subtype: 'managed_session_commit_v1',
          managedSession: marker,
        }),
      ].join('\n') + '\n',
    );

    await expect(
      readManagedSessionRecords({
        transcriptPath: harness.transcriptPath,
        runtimeBaseDir: harness.runtimeBaseDir,
        sessionKey,
      }),
    ).rejects.toThrow(
      /invalid reader-facing record: Ignored an invalid transcript record timestamp\. \(message\.committed event message:invalid-timestamp ref\)/,
    );
  });

  // 【補足】本体が JSON の null であるドメインレコード（file_history）をログに直接継ぎ足した場合、
  // コールド読み取りは null から `record` を読もうとして TypeError で落ちるのではなく、
  // 型付きのエラー（/invalid reader-facing record/）で拒否することを確認する。
  it('refuses a stored domain envelope whose record body is null', async () => {
    const harness = await createHarness();
    await harness.close();

    // A hand-composed envelope spliced into the committed log: the cold
    // reader must refuse it with the typed record error, not an untyped
    // TypeError from reading `record` off null.
    //
    // 日本語
    // 手で組み立てたエンベロープをコミット済みログへ継ぎ足す: コールドの読み手は、null から
    // `record` を読もうとして起きる型なしの TypeError ではなく、型付きのレコードエラーで拒否しなければならない。
    const recordRef = await harness.store.publish(
      'managed-file_history',
      Buffer.from('null', 'utf8'),
    );
    const scan = await readManagedSessionLog({
      transcriptPath: harness.transcriptPath,
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionKey,
    });
    const event = parseManagedSessionEvent({
      v: 1,
      sequence: scan.committed + 1,
      eventId: 'domain:file_history:null-record',
      sessionKey,
      kind: 'domain.committed',
      occurredAt: 1,
      subject: {
        type: 'activation',
        scopeId: 'act-1',
        activationId: 'act-1',
        epoch: 1,
      },
      payload: {
        domain: 'file_history',
        version: 1,
        operationId: 'cmd-domain-null-record',
        recordRef,
      },
    });
    const marker = {
      transactionId: 'null-record',
      commandId: 'null-record',
      operation: 'commitDomainRecord',
      contentDigest: DIGEST,
      firstSequence: event.sequence,
      lastSequence: event.sequence,
      eventCount: 1,
      eventsDigest: managedSessionEventsDigest([event]),
      previousCommitDigest: scan.lastMarkerDigest,
    };
    await fs.appendFile(
      harness.transcriptPath,
      [
        JSON.stringify({
          subtype: 'managed_session_event_v1',
          managedSession: event,
        }),
        JSON.stringify({
          subtype: 'managed_session_commit_v1',
          managedSession: marker,
        }),
      ].join('\n') + '\n',
    );

    await expect(
      readManagedSessionRecords({
        transcriptPath: harness.transcriptPath,
        runtimeBaseDir: harness.runtimeBaseDir,
        sessionKey,
      }),
    ).rejects.toThrow(/invalid reader-facing record/);
  });

  // 【補足】context.compacted イベント（履歴圧縮）の要約本体はコールド読み取りで chat_compression 記録として
  // そのまま読み手向けの一覧に戻ることを確認する（圧縮前のメッセージ → 要約 の順）。
  it('projects a committed compaction summary back to the reader', async () => {
    const harness = await createHarness();
    try {
      await harness.projection.commit(
        command('commitMessage', 'cmd-msg-pre-compaction'),
        { record: records[0] },
        HOLDS,
      );
      // The summary body is the whole record, the way the record sink
      // publishes it; the reader-facing list projects it back verbatim.
      //
      // 日本語
      // 要約本体は、記録の sink が発行するのと同じく記録全体である。読み手向けの一覧はそれをそのまま射影し直す。
      const summary = {
        uuid: 'rec-compaction-1',
        parentUuid: null,
        sessionId,
        timestamp: '2026-09-01T10:01:00.000Z',
        type: 'system',
        subtype: 'chat_compression',
        cwd: '/workspace',
        version: '1.2.3',
        systemPayload: {
          compressedHistory: [
            { role: 'user', parts: [{ text: 'summarise the design docs' }] },
          ],
        },
      } as ChatRecord;
      const summaryRef = await harness.store.publish(
        'managed-compaction-summary',
        Buffer.from(JSON.stringify(summary), 'utf8'),
      );
      await harness.authority.appendExecutionEvent(
        command('compactContext', 'cmd-compact-1'),
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'compaction:rec-compaction-1',
          sessionKey,
          kind: 'context.compacted',
          occurredAt: 1,
          subject: {
            type: 'activation',
            scopeId: 'act-1',
            activationId: 'act-1',
            epoch: 1,
          },
          payload: {
            compactionId: 'rec-compaction-1',
            fromSequence: 1,
            toSequence: sequence - 1,
            summaryRef,
            replacedMessageIds: ['rec-user-1'],
            tokenCountsRef: null,
          },
        }),
        HOLDS,
      );
      await expect(
        readManagedSessionRecords({
          transcriptPath: harness.transcriptPath,
          runtimeBaseDir: harness.runtimeBaseDir,
          sessionKey,
        }),
      ).resolves.toEqual([records[0], summary]);
    } finally {
      await harness.close();
    }
  });

  // 【補足】resultRef が null の turn.settled をログに直接継ぎ足した場合、コールド読み取りが
  // ManagedSessionRecordError（型付きのエラー、メッセージにイベント ID を含む）で拒否することを確認する。
  it('rejects a turn.settled with a null resultRef as a typed record error', async () => {
    const harness = await createHarness();
    await harness.close();
    // The writer refuses this event, so it is spliced into the committed log
    // the way a writer from before that fence could have left it.
    //
    // 日本語
    // 書き手はこのイベントを拒否するので、フェンス導入前の書き手が残したかもしれない形で
    // コミット済みログへ直接継ぎ足す。
    const scan = await readManagedSessionLog({
      transcriptPath: harness.transcriptPath,
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionKey,
    });
    const event = parseManagedSessionEvent({
      v: 1,
      sequence: scan.committed + 1,
      eventId: 'turn:null-result',
      sessionKey,
      kind: 'turn.settled',
      occurredAt: 1,
      subject: {
        type: 'activation',
        scopeId: 'act-1',
        activationId: 'act-1',
        epoch: 1,
      },
      payload: {
        turnId: 'turn-1',
        outcome: 'completed',
        stopReason: null,
        resultRef: null,
        usageRef: null,
        pendingOwnersRef: null,
      },
    });
    const marker = {
      transactionId: 'null-result',
      commandId: 'null-result',
      operation: 'settleTurn',
      contentDigest: DIGEST,
      firstSequence: event.sequence,
      lastSequence: event.sequence,
      eventCount: 1,
      eventsDigest: managedSessionEventsDigest([event]),
      previousCommitDigest: scan.lastMarkerDigest,
    };
    await fs.appendFile(
      harness.transcriptPath,
      [
        JSON.stringify({
          subtype: 'managed_session_event_v1',
          managedSession: event,
        }),
        JSON.stringify({
          subtype: 'managed_session_commit_v1',
          managedSession: marker,
        }),
      ].join('\n') + '\n',
    );

    const read = readManagedSessionRecords({
      transcriptPath: harness.transcriptPath,
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionKey,
    });
    await expect(read).rejects.toBeInstanceOf(ManagedSessionRecordError);
    await expect(read).rejects.toThrow(/turn\.settled event turn:null-result/);
  });

  // 【補足】close 後のログ走査結果（readManagedSessionLog）から projectManagedSessionTitleInfo が
  // 最新の session_metadata（2 回目の改名）のタイトルと由来（manual）を復元することを確認する。
  it('projects the latest durable session title for cold restore', async () => {
    const harness = await createHarness();
    try {
      await harness.authority.commitDomainRecord(
        command('renameSession', 'title-1'),
        {
          domain: 'session_metadata',
          content: { title: 'First title', titleSource: 'auto' },
        },
        { class: 'trusted_entry' },
      );
      await harness.authority.commitDomainRecord(
        command('renameSession', 'title-2'),
        {
          domain: 'session_metadata',
          content: { title: 'Restored title', titleSource: 'manual' },
        },
        { class: 'trusted_entry' },
      );
    } finally {
      await harness.close();
    }
    const scan = await readManagedSessionLog({
      transcriptPath: harness.transcriptPath,
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionKey,
    });

    await expect(
      projectManagedSessionTitleInfo({ scan, resources: harness.store }),
    ).resolves.toEqual({ title: 'Restored title', source: 'manual' });
  });

  // 【補足】ホット射影（稼働中の sink.project()）とコールドの読み手向け一覧の「幅」の違いを固定する。
  // ホット射影はモデル/会話用にメッセージだけを返すが、readManagedSessionRecords は turn_result や
  // file_history_snapshot といったイベント/ドメインレコード由来の記録も ChatRecord として復元する。
  it('keeps the hot projection deliberately narrower than the reader-facing list', async () => {
    const harness = await createHarness();
    const turnResult = {
      ...records[0],
      uuid: 'rec-turn-1',
      type: 'system',
      subtype: 'turn_result',
      systemPayload: {
        promptId: 'turn-1',
        state: 'completed',
        stopReason: 'end_turn',
      },
    } as ChatRecord;
    const fileHistory = {
      ...records[0],
      uuid: 'rec-history-1',
      type: 'system',
      subtype: 'file_history_snapshot',
      systemPayload: { snapshots: [] },
    } as unknown as ChatRecord;
    const user = records[0]!;
    const sink = new ManagedSessionRecordSink(
      harness.authority,
      harness.store,
      () => HOLDS,
    );
    try {
      await sink.write(user);
      await sink.write(turnResult);
      await sink.write(fileHistory);

      // The hot projection presents turn results and domain records as
      // events, not message content; the reader-facing list materializes
      // them for a reader. The width distinction is documented at both
      // projection sites.
      //
      // 日本語
      // ホット射影はターン結果やドメインレコードをメッセージ内容ではなくイベントとして扱う。
      // 読み手向けの一覧はそれらを読み手のために実体化する。この幅の違いは両方の射影箇所に
      // 文書化されている。
      await expect(sink.project()).resolves.toEqual([user]);
    } finally {
      await harness.close();
    }
    await expect(
      readManagedSessionRecords({
        transcriptPath: harness.transcriptPath,
        runtimeBaseDir: harness.runtimeBaseDir,
        sessionKey,
      }),
    ).resolves.toEqual([user, turnResult, fileHistory]);
  });

  // 【補足】過去の書き手が checkpoint.committed として記録した「ブランチポイント」（本体の種類が
  // managed-branch-checkpoint）の読み取り互換性を検証する。通常の Harness 状態チェックポイントを
  // ブランチの前に置くか（before）、後に置くか（after）、両方か（both）、無しか（none）の 4 パターン:
  // 1. ホット射影・コールド読み取りともに、ブランチポイントが記録として射影される。
  // 2. 再オープン時、最新チェックポイントと restoreBasis（状態があれば 'checkpoint'、無ければ 'blocked'）、
  //    チェックポイント状態が正しく復元される。再オープン時にスナップショット基点（snapshot_base）行が書かれ、ファイルが変化する。
  // 3. 同じブランチの再書き込みはファイルを変えず（冪等）、内容違いは /different content/ で拒否。
  // 4. 新しいチェックポイントの previousCheckpointId が既存の連鎖を正しく引き継ぐ（状態の連鎖の再開）。
  // 5. 新しいブランチポイントはチェックポイント連鎖を乱さない（latestCheckpoint は変わらない）。
  it.each(['none', 'before', 'after', 'both'] as const)(
    'reads historical branches, retries and resumes the state chain (state position: %s)',
    async (position) => {
      const withState = position !== 'none';
      const harness = await createHarness();
      const branch = branchRecord;
      const state = Buffer.from('Harness state');
      let checkpointId: string | undefined;
      try {
        for (const record of records.slice(0, 2)) {
          await harness.projection.commit(
            command('commitMessage', record.uuid),
            { record },
            HOLDS,
          );
        }
        if (position === 'before' || position === 'both') {
          const committed = await harness.authority.commitCheckpoint(
            command('commitCheckpoint', 'state-1'),
            { state, boundary: null },
            HOLDS,
          );
          checkpointId = committed.checkpoint.checkpointId;
        }
        const stateRef = await harness.store.publish(
          'managed-branch-checkpoint',
          Buffer.from(JSON.stringify(branch)),
        );
        await harness.authority.appendExecution(
          {
            ...command('commitBranchCheckpoint', `recorder:${branch.uuid}`),
            contentDigest: stateRef.digest,
          },
          [
            historicalCheckpoint(
              harness,
              stateRef,
              branch.uuid,
              checkpointId ?? null,
            ),
          ],
          HOLDS,
        );
        if (position === 'after' || position === 'both') {
          const stateAfter = await harness.store.publish(
            'managed-checkpoint',
            state,
          );
          checkpointId = 'state-after';
          await harness.authority.appendExecution(
            command('commitCheckpoint', checkpointId),
            [
              historicalCheckpoint(
                harness,
                stateAfter,
                checkpointId,
                branch.uuid,
              ),
            ],
            HOLDS,
          );
        }
        expect(harness.authority.latestCheckpoint?.checkpointId).toBe(
          checkpointId,
        );
        expect(await harness.projection.project()).toEqual([
          ...records.slice(0, 2),
          branch,
        ]);
      } finally {
        await harness.close();
      }
      const before = await fs.readFile(harness.transcriptPath);
      await expect(
        readManagedSessionRecords({
          transcriptPath: harness.transcriptPath,
          runtimeBaseDir: harness.runtimeBaseDir,
          sessionKey,
        }),
      ).resolves.toEqual([...records.slice(0, 2), branch]);
      const lease = await LocalManagedSessionAuthority.acquireWriter({
        runtimeBaseDir: harness.runtimeBaseDir,
        sessionId,
        transcriptPath: harness.transcriptPath,
      });
      const reopened = await LocalManagedSessionAuthority.open({
        journal: LocalJsonlManagedSessionJournalStore.fromLease(
          lease,
          sessionKey,
        ),
        sessionKey,
        cwd: '/workspace',
        version: 'test',
        resources: harness.store,
      });
      try {
        expect(reopened.latestCheckpoint?.checkpointId).toBe(checkpointId);
        expect(reopened.restoreBasis()).toBe(
          withState ? 'checkpoint' : 'blocked',
        );
        expect(await reopened.readCheckpointState()).toEqual(
          withState ? state : undefined,
        );
        const afterOpen = await fs.readFile(harness.transcriptPath);
        expect(afterOpen.includes('managed_session_snapshot_base_v1')).toBe(
          true,
        );
        expect(afterOpen.equals(before)).toBe(false);
        const sink = new ManagedSessionRecordSink(
          reopened,
          harness.store,
          () => HOLDS,
        );
        await sink.write(branch);
        expect(await fs.readFile(harness.transcriptPath)).toEqual(afterOpen);
        await expect(
          sink.write({ ...branch, parentUuid: 'changed' }),
        ).rejects.toThrow(/different content/);
        const next = await reopened.commitCheckpoint(
          command('commitCheckpoint', 'next-state'),
          { state: Buffer.from('next'), boundary: null },
          HOLDS,
        );
        expect(next.checkpoint.previousCheckpointId).toBe(checkpointId ?? null);
        const newBranch = { ...branch, uuid: 'branch-new' };
        await sink.write(newBranch);
        const afterBranch = await fs.readFile(harness.transcriptPath);
        await sink.write(newBranch);
        expect(await fs.readFile(harness.transcriptPath)).toEqual(afterBranch);
        expect(reopened.latestCheckpoint).toEqual(next.checkpoint);
        const last = await reopened.commitCheckpoint(
          command('commitCheckpoint', 'last-state'),
          { state: Buffer.from('last'), boundary: null },
          HOLDS,
        );
        expect(last.checkpoint.previousCheckpointId).toBe(
          next.checkpoint.checkpointId,
        );
        expect(
          await readManagedSessionRecords({
            transcriptPath: harness.transcriptPath,
            runtimeBaseDir: harness.runtimeBaseDir,
            sessionKey,
          }),
        ).toEqual([...records.slice(0, 2), branch, newBranch]);
      } finally {
        await reopened.close();
      }
    },
  );

  // 【補足】ブランチポイント本体が不正（ID/セッション/type/subtype の不一致、親の欠落、ペイロード不正、
  // JSON のキー重複、JSON でない）な場合、追記前に拒否されファイルもチェックポイントも変わらないこと、
  // そして同じコマンド ID で正しい本体を使った再試行は受理されることを確認する（失敗がコマンド ID を消費しない）。
  it.each([
    ['wrong record ID', JSON.stringify({ ...branchRecord, uuid: 'other' })],
    ['wrong session', JSON.stringify({ ...branchRecord, sessionId: 'other' })],
    ['wrong type', JSON.stringify({ ...branchRecord, type: 'assistant' })],
    [
      'wrong subtype',
      JSON.stringify({ ...branchRecord, subtype: 'slash_command' }),
    ],
    [
      'missing parent',
      JSON.stringify({ ...branchRecord, parentUuid: undefined }),
    ],
    [
      'invalid payload',
      JSON.stringify({ ...branchRecord, systemPayload: { v: 2 } }),
    ],
    [
      'duplicate JSON key',
      JSON.stringify(branchRecord).replace('"v":1', '"v":2,"v":1'),
    ],
    ['invalid JSON', 'not a record'],
  ])(
    'rejects %s before appending and permits a corrected retry',
    async (_name, body) => {
      const harness = await createHarness();
      try {
        const ref = await harness.store.publish(
          'managed-branch-checkpoint',
          Buffer.from(body),
        );
        const event = historicalCheckpoint(harness, ref);
        const before = await fs.readFile(harness.transcriptPath);
        const cmd = command('commitBranchCheckpoint', 'retryable');
        await expect(
          harness.authority.appendExecution(cmd, [event], HOLDS),
        ).rejects.toThrow();
        expect(await fs.readFile(harness.transcriptPath)).toEqual(before);
        expect(harness.authority.latestCheckpoint).toBeUndefined();
        expect(harness.authority.restoreBasis()).toBe('initial');
        const valid = await harness.store.publish(
          'managed-branch-checkpoint',
          Buffer.from(JSON.stringify(branchRecord)),
        );
        await harness.authority.appendExecution(
          cmd,
          [historicalCheckpoint(harness, valid)],
          HOLDS,
        );
        expect(harness.authority.restoreBasis()).toBe('blocked');
        expect(await harness.projection.project()).toEqual([branchRecord]);
      } finally {
        await harness.close();
      }
    },
  );

  // 【補足】チェックポイントイベント自体の不正（参照の種類・スキーマ版、カバー範囲が自分自身を含む、
  // 存在しない／自分自身を指す前任チェックポイント、ブランチに境界 boundary を付ける）を、
  // コミット前に拒否しファイルを変えないことを確認する。
  it.each([
    'kind',
    'version',
    'coverage',
    'dangling predecessor',
    'self predecessor',
    'boundary',
  ] as const)(
    'rejects an invalid checkpoint %s before committing',
    async (invalid) => {
      const harness = await createHarness();
      try {
        let ref = await harness.store.publish(
          'managed-branch-checkpoint',
          Buffer.from(JSON.stringify(branchRecord)),
        );
        if (invalid === 'kind') ref = { ...ref, kind: 'managed-other' };
        if (invalid === 'version') ref = { ...ref, schemaVersion: 2 };
        const event = historicalCheckpoint(harness, ref);
        const payload = {
          ...event.payload,
          ...(invalid === 'coverage'
            ? { coveredSequence: event.sequence }
            : {}),
          ...(invalid === 'dangling predecessor'
            ? { previousCheckpointId: 'missing' }
            : {}),
          ...(invalid === 'self predecessor'
            ? { previousCheckpointId: 'branch-1' }
            : {}),
          ...(invalid === 'boundary' ? { boundary: 'turn_settled' } : {}),
        };
        const before = await fs.readFile(harness.transcriptPath);
        await expect(
          harness.authority.appendExecution(
            command('commitBranchCheckpoint', 'invalid'),
            [{ ...event, payload }],
            HOLDS,
          ),
        ).rejects.toThrow();
        expect(await fs.readFile(harness.transcriptPath)).toEqual(before);
        expect(harness.authority.latestCheckpoint).toBeUndefined();
      } finally {
        await harness.close();
      }
    },
  );

  // 【補足】ブランチポイントの本体ファイルを破損（ダイジェスト不一致・長さ不一致・削除）させた場合、
  // コールド読み取りも authority の再オープンも、それぞれに対応するエラーで失敗し、
  // トランスクリプトを変更しないことを確認する（壊れた履歴を黙って受け入れない）。
  it.each(['digest', 'length', 'missing'])(
    'rejects a historical branch resource with %s damage on cold reads and reopen',
    async (damage) => {
      const harness = await createHarness();
      const bytes = Buffer.from(JSON.stringify(branchRecord));
      const ref = await harness.store.publish(
        'managed-branch-checkpoint',
        bytes,
      );
      await harness.authority.appendExecution(
        command('commitCheckpoint', 'committed'),
        [historicalCheckpoint(harness, ref)],
        HOLDS,
      );
      await harness.close();
      const resourcePath = path.join(
        harness.store.sessionRoot,
        ref.kind,
        ref.resourceId,
      );
      if (damage === 'missing') {
        await fs.unlink(resourcePath);
      } else {
        await fs.writeFile(
          resourcePath,
          Buffer.alloc(damage === 'length' ? 0 : bytes.length),
        );
      }
      const error =
        damage === 'digest'
          ? /digest/
          : damage === 'length'
            ? /on disk where/
            : /not present/;
      const before = await fs.readFile(harness.transcriptPath);
      await expect(
        readManagedSessionRecords({
          transcriptPath: harness.transcriptPath,
          runtimeBaseDir: harness.runtimeBaseDir,
          sessionKey,
        }),
      ).rejects.toThrow(error);
      const lease = await LocalManagedSessionAuthority.acquireWriter({
        runtimeBaseDir: harness.runtimeBaseDir,
        sessionId,
        transcriptPath: harness.transcriptPath,
      });
      try {
        await expect(
          LocalManagedSessionAuthority.open({
            journal: LocalJsonlManagedSessionJournalStore.fromLease(
              lease,
              sessionKey,
            ),
            sessionKey,
            cwd: '/workspace',
            version: 'test',
            resources: harness.store,
          }),
        ).rejects.toThrow(error);
        expect(await fs.readFile(harness.transcriptPath)).toEqual(before);
      } finally {
        await lease.release();
      }
    },
  );

  // 【補足】1 つのトランザクション内でメッセージとそれをカバーするチェックポイントを同時にコミットすることは
  // 不正（チェックポイントはそれより前にコミット済みの範囲しかカバーできない）。ホット経路では
  // appendExecution が /coverage/ で拒否し、ログへ直接継ぎ足した場合もコールド経路が
  // /not committed before its transaction/ で拒否する — 両経路が同じ規則を適用することの確認。
  it('rejects coverage of the same transaction on both hot and cold paths', async () => {
    const harness = await createHarness();
    const stateRef = await harness.store.publish(
      'managed-checkpoint',
      Buffer.from('state'),
    );
    const contentRef = await harness.store.publish(
      'managed-message',
      Buffer.from(JSON.stringify(records[0])),
    );
    const checkpoint = historicalCheckpoint(harness, stateRef, 'state-1');
    const events = [
      parseManagedSessionEvent({
        ...checkpoint,
        eventId: 'message-1',
        kind: 'message.committed',
        payload: {
          messageId: records[0].uuid,
          role: 'user',
          contentRef,
          parentMessageId: null,
        },
      }),
      parseManagedSessionEvent({
        ...checkpoint,
        sequence: checkpoint.sequence + 1,
        payload: {
          ...checkpoint.payload,
          coveredSequence: checkpoint.sequence,
        },
      }),
    ];
    try {
      await expect(
        harness.authority.appendExecution(
          command('commitCheckpoint', 'bad-coverage'),
          events,
          HOLDS,
        ),
      ).rejects.toThrow(/coverage/);
    } finally {
      await harness.close();
    }
    const scan = await readManagedSessionLog({
      transcriptPath: harness.transcriptPath,
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionKey,
    });
    const marker = {
      transactionId: 'historical-batch',
      commandId: 'historical-batch',
      operation: 'commitCheckpoint',
      contentDigest: DIGEST,
      firstSequence: events[0].sequence,
      lastSequence: events[1].sequence,
      eventCount: events.length,
      eventsDigest: managedSessionEventsDigest(events),
      previousCommitDigest: scan.lastMarkerDigest,
    };
    await fs.appendFile(
      harness.transcriptPath,
      [
        ...events.map((event) =>
          JSON.stringify({
            subtype: 'managed_session_event_v1',
            managedSession: event,
          }),
        ),
        JSON.stringify({
          subtype: 'managed_session_commit_v1',
          managedSession: marker,
        }),
      ].join('\n') + '\n',
    );
    await expect(
      readManagedSessionRecords({
        transcriptPath: harness.transcriptPath,
        runtimeBaseDir: harness.runtimeBaseDir,
        sessionKey,
      }),
    ).rejects.toThrow(/not committed before its transaction/);
  });

  // 【補足】チェックポイントが無い状態での復元基盤（restoreBasis）の分類を検証する。
  // 入力（user や system）だけなら 'initial'（最初からやり直せる）、assistant や tool_result（モデルの出力 =
  // 継続が存在）があれば 'blocked'。稼働中とコールド再オープン後で分類が一致することを確認する。
  // '$label' は it.each にオブジェクトを渡したときのプロパティ埋め込み。
  it.each([
    { label: 'input', record: records[0], basis: 'initial' },
    { label: 'assistant', record: records[1], basis: 'blocked' },
    { label: 'system input', record: records[2], basis: 'initial' },
    {
      label: 'tool result',
      record: { ...records[1], type: 'tool_result' } as ChatRecord,
      basis: 'blocked',
    },
  ])(
    'classifies $label without a checkpoint consistently on cold reopen',
    async ({ record, basis }) => {
      const harness = await createHarness();
      try {
        await harness.projection.commit(
          command('commitMessage', 'only-record'),
          { record },
          HOLDS,
        );
        expect(harness.authority.restoreBasis()).toBe(basis);
        expect(harness.authority.latestCheckpoint).toBeUndefined();
      } finally {
        await harness.close();
      }
      const lease = await LocalManagedSessionAuthority.acquireWriter({
        runtimeBaseDir: harness.runtimeBaseDir,
        sessionId,
        transcriptPath: harness.transcriptPath,
      });
      const reopened = await LocalManagedSessionAuthority.open({
        journal: LocalJsonlManagedSessionJournalStore.fromLease(
          lease,
          sessionKey,
        ),
        sessionKey,
        cwd: '/workspace',
        version: 'test',
        resources: harness.store,
      });
      try {
        expect(reopened.restoreBasis()).toBe(basis);
        expect(reopened.latestCheckpoint).toBeUndefined();
      } finally {
        await reopened.close();
      }
    },
  );

  // 【補足】様々なフィールドを持つ records がコミット → 射影で完全に元どおりに戻る（損失なし）ことを確認する。
  it('round trips records through the authoritative log without losing detail', async () => {
    const harness = await createHarness();
    for (const [index, record] of records.entries()) {
      await harness.projection.commit(
        command('commitMessage', `cmd-msg-${index}`),
        { record },
        HOLDS,
      );
    }

    const projected = await harness.projection.project();
    expect(projected).toEqual(records);
    await harness.close();
  });

  // 【補足】インライン上限を超える巨大な記録は managed-message-chunks（チャンク分割）として保存され、
  // ホット射影でもコールド読み取りでも元の 1 件の記録として組み立て直されることを確認する。
  it('commits a record past the inline limit as chunks and projects it whole', async () => {
    const harness = await createHarness();
    const big: ChatRecord = {
      ...records[1],
      uuid: 'rec-assistant-big',
      message: {
        role: 'model',
        parts: [{ text: '长回答'.repeat(40_000) }],
      },
    };
    await harness.projection.commit(
      command('commitMessage', 'cmd-msg-big'),
      { record: big },
      HOLDS,
    );

    const committed = harness.authority
      .readEvents({
        afterSequence: 0,
        limit: MANAGED_SESSION_LIMITS.maxReadEvents,
      })
      .find((event) => event.kind === 'message.committed');
    const contentRef = committed?.payload['contentRef'];
    expect(contentRef).toMatchObject({ kind: 'managed-message-chunks' });

    const projected = await harness.projection.project();
    expect(projected).toEqual([big]);
    await harness.close();

    // The cold read path reassembles the same record from the chunks.
    // コールド読み取り経路も、チャンクから同じ記録を組み立て直す。
    await expect(
      readManagedSessionRecords({
        transcriptPath: harness.transcriptPath,
        runtimeBaseDir: harness.runtimeBaseDir,
        sessionKey,
      }),
    ).resolves.toEqual([big]);
  });

  // 【補足】コミットしてもトランスクリプトには Managed 形式の行（ヘッダー・イベント・コミットマーカー等）しか
  // 書かれず、従来形式の user/assistant 行が並べて書かれないことを確認する（内容の唯一のコピーはリソース）。
  it('keeps no legacy copy of the projected records', async () => {
    const harness = await createHarness();
    await harness.projection.commit(
      command('commitMessage', 'cmd-msg-0'),
      { record: records[0] },
      HOLDS,
    );
    await harness.close();

    const subtypes = (await fs.readFile(harness.transcriptPath, 'utf8'))
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => (JSON.parse(line) as { subtype?: string }).subtype);

    /* The content lives only in the resource the event references, so no
       equivalent user/assistant record may sit beside it in the transcript. */
    // 日本語
    // 内容はイベントが参照するリソースの中にしか存在しないので、トランスクリプト内に
    // 同等の user/assistant 記録が並んで置かれてはならない。
    expect(new Set(subtypes)).toEqual(
      new Set([
        'session_execution_engine',
        'managed_session_header_v1',
        'managed_session_event_v1',
        'managed_session_commit_v1',
      ]),
    );
  });

  // 【補足】close 後に新しいストアオブジェクトで再オープンしても、射影が全記録を元どおり返すことを確認する。
  it('survives a cold reopen', async () => {
    const harness = await createHarness();
    for (const [index, record] of records.entries()) {
      await harness.projection.commit(
        command('commitMessage', `cmd-msg-${index}`),
        { record },
        HOLDS,
      );
    }
    await harness.close();

    const lease = await LocalManagedSessionAuthority.acquireWriter({
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionId,
      transcriptPath: harness.transcriptPath,
    });
    const store = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionKey,
    });
    const reopened = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKey,
      ),
      sessionKey,
      cwd: '/workspace',
      version: 'test',
      resources: store,
    });
    const projected = await new ManagedSessionMessageProjection(
      reopened,
      store,
    ).project();
    expect(projected).toEqual(records);
    await reopened.close();
  });

  // 【補足】uuid が空の記録は、メッセージ ID として使えないため /must carry its own uuid/ で拒否されることを確認する。
  it('refuses a record with no uuid of its own', async () => {
    const harness = await createHarness();
    await expect(
      harness.projection.commit(
        command('commitMessage', 'cmd-msg-bad'),
        { record: { ...records[0], uuid: '' } as ChatRecord },
        HOLDS,
      ),
    ).rejects.toThrow(/must carry its own uuid/);
    await harness.close();
  });

  // 【補足】本体リソースのディレクトリを削除すると、射影は記録を黙って飛ばさずにエラーで失敗することを確認する。
  it('fails the projection when a content body is missing', async () => {
    const harness = await createHarness();
    await harness.projection.commit(
      command('commitMessage', 'cmd-msg-0'),
      { record: records[0] },
      HOLDS,
    );

    /* Dropping the record silently would present a short history as complete. */
    // （記録を黙って捨てると、欠けた履歴を完全なものとして見せてしまう）
    await fs.rm(
      path.join(
        managedSessionResourceRoot(harness.runtimeBaseDir, sessionId),
        'managed-message',
      ),
      { recursive: true, force: true },
    );
    await expect(harness.projection.project()).rejects.toThrow(
      /is not present for session/,
    );
    await harness.close();
  });
});

// 【補足】ManagedMessageBodyCache（本文キャッシュ）のテスト群。前半は本物の射影を使い、後半は
// fakeStore（read だけを持つ偽ストア）で上限（bound）・追い出し方針を細かく検証する。
// 方針の要点（実装の JSDoc 参照）:
// - ストアごと（≒ Session ごと）にエントリを分け、ストア自身の本文を追い出して新しい本文を入れることはしない
//   （単純な LRU だと全本文が上限を超える Session で毎回追い出し→読み直しになり一度もヒットしないため）。
// - 新しい本文の領域は、最も昔に使われた「他の」ストアから、その中の最も昔に読まれた本文から空ける。
// - 自分の本文だけで上限を超えたストア（oversized）は、以後空き領域しか使わず他ストアから奪わない。
// - 各エントリは本文長 + 固定オーバーヘッド（既定 MANAGED_MESSAGE_BODY_ENTRY_BYTES）で課金される。
//   多くのテストは `new ManagedMessageBodyCache(上限, 0)` でオーバーヘッドを 0 にして計算を単純にしている。
describe('managed message body cache', () => {
  // 【補足】ストアの read をスパイし、メッセージ本文（kind が managed-message で始まる）の読み込み回数を返す関数を作る。
  function messageReads(store: LocalManagedSessionResourceStore) {
    const read = vi.spyOn(store, 'read');
    return () =>
      read.mock.calls.filter(([ref]) => ref.kind.startsWith('managed-message'))
        .length;
  }

  // 【補足】本文は一度読めばキャッシュされ、project() / projectModelRecords() を繰り返しても再読込されないこと、
  // 次のターンで追加された記録だけが新たに 1 回読まれることを確認する。
  it('reads each message body once across projections and Turns', async () => {
    const harness = await createHarness();
    const projection = new ManagedSessionMessageProjection(
      harness.authority,
      harness.store,
      new ManagedMessageBodyCache(1024 * 1024),
    );
    for (const [index, record] of records.slice(0, 2).entries()) {
      await projection.commit(
        command('commitMessage', `cmd-msg-${index}`),
        { record },
        HOLDS,
      );
    }
    const reads = messageReads(harness.store);

    await expect(projection.project()).resolves.toEqual(records.slice(0, 2));
    expect(reads()).toBe(2);
    await expect(projection.projectModelRecords()).resolves.toEqual(
      records.slice(0, 2),
    );
    await expect(projection.project()).resolves.toEqual(records.slice(0, 2));
    expect(reads()).toBe(2);

    // The next Turn's record is read once; the earlier ones stay cached.
    // (The commit itself also reads the body once to verify it.)
    //
    // 日本語
    // 次のターンの記録は 1 回だけ読まれ、それ以前のものはキャッシュに残る。
    // （コミット自体も検証のために本文を 1 回読む。）
    await projection.commit(
      command('commitMessage', 'cmd-msg-2'),
      { record: records[2] },
      HOLDS,
    );
    const committed = reads();
    await expect(projection.project()).resolves.toEqual(records);
    await expect(projection.projectModelRecords()).resolves.toEqual(records);
    expect(reads() - committed).toBe(1);
    await harness.close();
  });

  // 【補足】キャッシュは Buffer（バイト列）を共有するが、射影結果の ChatRecord は毎回新しいオブジェクトなので、
  // 呼び出し側が結果を書き換えても次の射影に影響しないことを確認する。
  it('returns a fresh record for every projection', async () => {
    const harness = await createHarness();
    const projection = new ManagedSessionMessageProjection(
      harness.authority,
      harness.store,
      new ManagedMessageBodyCache(1024 * 1024),
    );
    await projection.commit(
      command('commitMessage', 'cmd-msg-0'),
      { record: records[0] },
      HOLDS,
    );
    const [first] = await projection.project();
    (first as { cwd: string }).cwd = '/mutated';
    await expect(projection.project()).resolves.toEqual([records[0]]);
    await harness.close();
  });

  // 【補足】キャッシュを明示しない射影はプロセス共有のキャッシュ（sharedMessageBodies）を使うので、
  // 同じストアオブジェクトに対する 2 つ目の射影は再読込しないことを確認する。
  it('shares one cache between the projections of a process', async () => {
    const harness = await createHarness();
    const first = new ManagedSessionMessageProjection(
      harness.authority,
      harness.store,
    );
    for (const [index, record] of records.slice(0, 2).entries()) {
      await first.commit(
        command('commitMessage', `cmd-msg-${index}`),
        { record },
        HOLDS,
      );
    }
    const reads = messageReads(harness.store);
    await expect(first.project()).resolves.toEqual(records.slice(0, 2));
    expect(reads()).toBe(2);

    // A second projection over the same store object reads through the same
    // cache.
    //
    // 日本語
    // 同じストアオブジェクトに対する 2 つ目の射影は、同じキャッシュを通して読む。
    const second = new ManagedSessionMessageProjection(
      harness.authority,
      harness.store,
    );
    await expect(second.project()).resolves.toEqual(records.slice(0, 2));
    expect(reads()).toBe(2);
    await harness.close();
  });

  // 【補足】キャッシュ済みの本文は、ストアから消えても（意図的な仕様として）返され続ける。
  // 一方、一度も読んでいない（新しいキャッシュの）射影は、本文が無ければエラーで失敗することを確認する。
  it('serves a body it has read even after the store loses it', async () => {
    // A cached body is not read through the store again: deliberate, since
    // bodies are immutable, and documented on ManagedMessageBodyCache. Only a
    // body never read fails the projection when the store no longer has it.
    //
    // 日本語
    // キャッシュ済みの本文はストアを通して再読込されない: 本文は不変なので意図的であり、
    // ManagedMessageBodyCache に文書化されている。ストアにもう無いときに射影を失敗させるのは、
    // 一度も読まれていない本文だけである。
    const harness = await createHarness();
    const warm = new ManagedSessionMessageProjection(
      harness.authority,
      harness.store,
      new ManagedMessageBodyCache(1024 * 1024),
    );
    await warm.commit(
      command('commitMessage', 'cmd-msg-0'),
      { record: records[0] },
      HOLDS,
    );
    await expect(warm.project()).resolves.toEqual([records[0]]);
    await fs.rm(
      path.join(
        managedSessionResourceRoot(harness.runtimeBaseDir, sessionId),
        'managed-message',
      ),
      { recursive: true, force: true },
    );

    await expect(warm.project()).resolves.toEqual([records[0]]);
    const cold = new ManagedSessionMessageProjection(
      harness.authority,
      harness.store,
      new ManagedMessageBodyCache(1024 * 1024),
    );
    await expect(cold.project()).rejects.toThrow(/is not present for session/);
    await harness.close();
  });

  // 【補足】チャンク分割された記録は、マニフェストではなく組み立て後の本文全体としてキャッシュされ、
  // 2 回目の射影ではチャンクの読み込みが発生しないこと、課金バイト数が組み立て後のサイズ + オーバーヘッドで
  // あることを確認する。
  it('caches a chunked record whole', async () => {
    const harness = await createHarness();
    const bodies = new ManagedMessageBodyCache(4 * 1024 * 1024);
    const projection = new ManagedSessionMessageProjection(
      harness.authority,
      harness.store,
      bodies,
    );
    const big: ChatRecord = {
      ...records[1],
      uuid: 'rec-assistant-big',
      message: { role: 'model', parts: [{ text: '长回答'.repeat(40_000) }] },
    };
    await projection.commit(
      command('commitMessage', 'cmd-msg-big'),
      { record: big },
      HOLDS,
    );
    const reads = messageReads(harness.store);
    await expect(projection.project()).resolves.toEqual([big]);
    const first = reads();
    expect(first).toBeGreaterThan(2);
    await expect(projection.project()).resolves.toEqual([big]);
    expect(reads()).toBe(first);
    // The bound counts the assembled body, not its much smaller manifest.
    // 上限の計算は、はるかに小さいマニフェストではなく組み立て後の本文で数える。
    expect(bodies.bytes).toBe(
      Buffer.byteLength(JSON.stringify(big)) + MANAGED_MESSAGE_BODY_ENTRY_BYTES,
    );
    await harness.close();
  });

  // 【補足】マニフェスト自体は 64KiB 未満でも、組み立て後の本文が上限（64KiB）を超えるなら保持されないこと、
  // しかも保持できない本文のために他ストアの本文が追い出されないことを確認する。
  // 結果、2 回目の射影でも同じ回数だけ読み直し（2 * first）、他ストアの本文はキャッシュに残る。
  it('counts a chunked record by its assembled bytes against the bound', async () => {
    const harness = await createHarness();
    const bodies = new ManagedMessageBodyCache(64 * 1024);
    const projection = new ManagedSessionMessageProjection(
      harness.authority,
      harness.store,
      bodies,
    );
    const big: ChatRecord = {
      ...records[1],
      uuid: 'rec-assistant-big',
      message: { role: 'model', parts: [{ text: '长回答'.repeat(40_000) }] },
    };
    await projection.commit(
      command('commitMessage', 'cmd-msg-big'),
      { record: big },
      HOLDS,
    );
    const committed = harness.authority
      .readEvents({ afterSequence: 0, limit: 10 })
      .find((event) => event.kind === 'message.committed');
    const manifest = assertManagedSessionDurableRef(
      committed?.payload['contentRef'],
      'big record body',
    );
    expect(manifest.byteLength).toBeLessThan(64 * 1024);

    // Another store's body stays: the record is refused before it can make
    // room for itself.
    //
    // 日本語
    // 他ストアの本文は残る: その記録は、自分のための領域を空ける前に（保持を）拒否される。
    const other = fakeStore();
    await bodies.read(other, ref('other', 100));
    const kept = bodies.bytes;

    const reads = messageReads(harness.store);
    await expect(projection.project()).resolves.toEqual([big]);
    const first = reads();
    expect(bodies.bytes).toBe(kept);
    await expect(projection.project()).resolves.toEqual([big]);
    expect(reads()).toBe(2 * first);
    await bodies.read(other, ref('other', 100));
    expect(other.read).toHaveBeenCalledTimes(1);
    await harness.close();
  });

  // 【補足】read だけを持つ偽のリソースストア。ref.byteLength 分の 'x' を返す。vi.fn なので呼び出し回数を数えられる。
  // `as unknown as ...` は、必要なメソッドしか持たないオブジェクトを型上は完全なストアとして扱うための二段キャスト。
  function fakeStore(): ManagedSessionResourceStore & {
    read: ReturnType<typeof vi.fn>;
  } {
    return {
      read: vi.fn(async (ref: ManagedSessionDurableRef) =>
        Buffer.alloc(ref.byteLength, 'x'),
      ),
    } as unknown as ManagedSessionResourceStore & {
      read: ReturnType<typeof vi.fn>;
    };
  }

  // 【補足】指定 ID・長さの managed-message 参照を作る。
  function ref(
    resourceId: string,
    byteLength: number,
  ): ManagedSessionDurableRef {
    return {
      resourceId,
      kind: 'managed-message',
      schemaVersion: 1,
      byteLength,
      digest: DIGEST,
    };
  }

  // 【補足】1 回の「射影」を模擬する: 指定したストアの本文（各 100 バイト）を ids の順に読む。
  async function pass(
    cache: ManagedMessageBodyCache,
    store: ManagedSessionResourceStore,
    ids: string[],
  ): Promise<void> {
    for (const id of ids) await cache.read(store, ref(id, 100));
  }

  // 【補足】上限 200（2 本分）で a, b, a の順に読むと、次に c を入れるとき最も昔に読まれたストア b が追い出される。
  // その後 a と c はヒットし、b は読み直しになる。上限を単独で超える本文（300）は返されるが保持されず、
  // 収まっている本文を追い出さないことも確認する。
  it('makes room from the least recently read other stores', async () => {
    const cache = new ManagedMessageBodyCache(200, 0);
    const a = fakeStore();
    const b = fakeStore();
    const c = fakeStore();
    await pass(cache, a, ['a']);
    await pass(cache, b, ['b']);
    await pass(cache, a, ['a']);
    expect(cache.bytes).toBe(200);

    // b was the least recently read store, so it is the one that left.
    // b が最も昔に読まれたストアだったので、追い出されたのは b である。
    await pass(cache, c, ['c']);
    expect(cache.bytes).toBe(200);
    await pass(cache, a, ['a']);
    await pass(cache, c, ['c']);
    expect(a.read).toHaveBeenCalledTimes(1);
    expect(c.read).toHaveBeenCalledTimes(1);
    await pass(cache, b, ['b']);
    expect(b.read).toHaveBeenCalledTimes(2);

    // A body larger than the bound is returned but never kept, and does not
    // push out the bodies that fit.
    //
    // 日本語
    // 上限より大きい本文は返されるが保持されず、収まっている本文を押し出すこともない。
    await cache.read(c, ref('huge', 300));
    await cache.read(c, ref('huge', 300));
    expect(c.read).toHaveBeenCalledTimes(3);
    expect(cache.bytes).toBe(200);
  });

  // 【補足】1 ストアの本文合計（300）が上限（200）を超える場合、最初に保持した a, b を持ち続け、
  // 以後の各射影では c だけを読み直す（毎回 1 回の読み込み）ことを確認する。単純な LRU なら毎回 3 回読む。
  it('keeps the first bodies of a store whose bodies exceed the bound', async () => {
    const cache = new ManagedMessageBodyCache(200, 0);
    const store = fakeStore();
    await pass(cache, store, ['a', 'b', 'c']);
    expect(store.read).toHaveBeenCalledTimes(3);
    expect(cache.bytes).toBe(200);

    // Every later projection hits the bodies kept first and reads only the
    // rest, instead of evicting each body just before it reaches it.
    //
    // 日本語
    // 以後の射影はすべて、最初に保持した本文にヒットして残りだけを読む。
    // 各本文に到達する直前にそれを追い出すようなことはしない。
    for (let projection = 1; projection <= 3; projection++) {
      await pass(cache, store, ['a', 'b', 'c']);
      expect(store.read).toHaveBeenCalledTimes(3 + projection);
    }
  });

  // 【補足】b が a の最も昔に読まれた本文（a1）を追い出した場合、a の次の射影で読み直すのは a1 だけで、
  // a1 の領域は（これから読む a2/a3 からではなく）b から取り返すことを確認する。
  // また、同じストア内では最も昔に読まれた本文から追い出される（再び a1）ことも確認する。
  it('re-reads only what another store displaced', async () => {
    const cache = new ManagedMessageBodyCache(300, 0);
    const a = fakeStore();
    const b = fakeStore();
    await pass(cache, a, ['a1', 'a2', 'a3']);
    await pass(cache, b, ['b1']);
    expect(cache.bytes).toBe(300);

    // b took a's least recently read body; a takes it back from b, not from
    // the bodies it is about to read.
    //
    // 日本語
    // b は a の最も昔に読まれた本文を奪った。a はそれを、これから読む本文からではなく b から取り返す。
    await pass(cache, a, ['a1', 'a2', 'a3']);
    expect(a.read).toHaveBeenCalledTimes(4);
    expect(a.read.mock.calls.slice(3).map(([read]) => read.resourceId)).toEqual(
      ['a1'],
    );
    await pass(cache, a, ['a1', 'a2', 'a3']);
    expect(a.read).toHaveBeenCalledTimes(4);
    await pass(cache, b, ['b1']);
    expect(b.read).toHaveBeenCalledTimes(2);
    // Within a store the least recently read body leaves first: a1 again,
    // which a's last projection read before a2 and a3.
    //
    // 日本語
    // ストア内では最も昔に読まれた本文が先に出ていく: 再び a1 である（a の直前の射影は a1 を a2・a3 より先に読んだ）。
    await pass(cache, a, ['a1', 'a2', 'a3']);
    expect(a.read.mock.calls.slice(4).map(([read]) => read.resourceId)).toEqual(
      ['a1'],
    );
  });

  // 【補足】同じ本文の読み込みが 2 つ並行して走った（どちらも完了前に開始した）場合でも、
  // 課金は 1 回分（100）だけで、その後の読み込みはキャッシュにヒットすることを確認する（二重計上の防止）。
  it('counts a body once when two reads of it start before either ends', async () => {
    const cache = new ManagedMessageBodyCache(1024, 0);
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = vi.fn(async (bodyRef: ManagedSessionDurableRef) => {
      await released;
      return Buffer.alloc(bodyRef.byteLength, 'x');
    });
    const store = { read } as unknown as ManagedSessionResourceStore;
    const reads = [
      cache.read(store, ref('same', 100)),
      cache.read(store, ref('same', 100)),
    ];
    release();
    await Promise.all(reads);
    const storeReads = read.mock.calls.length;
    expect(cache.bytes).toBe(100);
    await cache.read(store, ref('same', 100));
    expect(read).toHaveBeenCalledTimes(storeReads);
  });

  // 【補足】同じ ref でもストアが違えば別エントリとして扱われる（Session 間で本文を共有しない）ことを確認する。
  it('keeps the bodies of different stores apart', async () => {
    const cache = new ManagedMessageBodyCache(1024, 0);
    const first = fakeStore();
    const second = fakeStore();
    await cache.read(first, ref('same', 10));
    await cache.read(second, ref('same', 10));
    await cache.read(first, ref('same', 10));
    expect(first.read).toHaveBeenCalledTimes(1);
    expect(second.read).toHaveBeenCalledTimes(1);
  });

  // 【補足】キャッシュキーは ref の全要素（resourceId・kind・schemaVersion・byteLength・digest）から作られるので、
  // どれか 1 つでも違えば別の本文として読み直すことを確認する。
  it.each<[string, Partial<ManagedSessionDurableRef>]>([
    ['resourceId', { resourceId: 'other' }],
    ['kind', { kind: 'managed-other' }],
    ['schemaVersion', { schemaVersion: 2 }],
    ['byteLength', { byteLength: 11 }],
    ['digest', { digest: 'f'.repeat(64) }],
  ])(
    'reads a body again when its ref has another %s',
    async (_field, change) => {
      const cache = new ManagedMessageBodyCache(1024, 0);
      const store = fakeStore();
      await cache.read(store, ref('same', 10));
      await cache.read(store, { ...ref('same', 10), ...change });
      expect(store.read).toHaveBeenCalledTimes(2);
    },
  );

  // 【補足】上限を超えた（oversized）ストア big は空き領域しか使わない。small が一度 b1 の領域を取ったら
  // small はそれを持ち続け、big は奪い返さない（big はどのみち履歴の一部をストアから読むため）。
  // 結果 small は 1 回しか読まず、big は各ラウンドで 2 本ずつ読み直す。
  it('lets a store whose bodies exceed the bound use only free room', async () => {
    const cache = new ManagedMessageBodyCache(300, 0);
    const big = fakeStore();
    const small = fakeStore();
    await pass(cache, big, ['b1', 'b2', 'b3', 'b4']);
    // small takes b1's room once and keeps it; big, which reads part of its
    // history from the store anyway, does not take it back.
    //
    // 日本語
    // small は b1 の領域を一度取ってそのまま保持する。big はどのみち履歴の一部をストアから読むので、それを取り返さない。
    for (let round = 0; round < 3; round++) {
      await pass(cache, small, ['s1']);
      await pass(cache, big, ['b1', 'b2', 'b3', 'b4']);
    }
    expect(small.read).toHaveBeenCalledTimes(1);
    expect(big.read).toHaveBeenCalledTimes(4 + 3 * 2);
  });

  // 【補足】上限を単独で超える本文（huge）を 1 つ読んだだけでは、そのストアに oversized フラグは立たず、
  // その後の普通サイズの本文（c1, c2）は通常どおり保持される（他ストア a の領域を使ってよい）ことを確認する。
  it('does not cap a store for one body larger than the bound', async () => {
    const cache = new ManagedMessageBodyCache(200, 0);
    const a = fakeStore();
    const c = fakeStore();
    await pass(cache, a, ['a']);
    await cache.read(c, ref('huge', 300));
    await pass(cache, c, ['c1', 'c2']);
    await pass(cache, c, ['c1', 'c2']);
    expect(c.read).toHaveBeenCalledTimes(3);
    await pass(cache, a, ['a']);
    expect(a.read).toHaveBeenCalledTimes(2);
  });

  // 【補足】既定では各エントリに本文長 + MANAGED_MESSAGE_BODY_ENTRY_BYTES が課金されるので、
  // 10 バイトの本文でも上限 2 エントリ分までしか保持せず、3 つ目で最古のストアの本文が追い出されることを確認する。
  it('charges every entry a fixed overhead by default', async () => {
    const entry = 10 + MANAGED_MESSAGE_BODY_ENTRY_BYTES;
    const cache = new ManagedMessageBodyCache(2 * entry);
    const stores = [fakeStore(), fakeStore(), fakeStore()];
    await cache.read(stores[0], ref('first', 10));
    expect(cache.bytes).toBe(entry);
    await cache.read(stores[1], ref('second', 10));
    await cache.read(stores[2], ref('third', 10));
    expect(cache.bytes).toBe(2 * entry);
    await cache.read(stores[0], ref('first', 10));
    expect(stores[0].read).toHaveBeenCalledTimes(2);
    expect(cache.bytes).toBe(2 * entry);
  });

  // 【補足】ストアが大きな Buffer（プール）の一部（subarray = スライス、メモリを共有するビュー）を返しても、
  // キャッシュは専用の Buffer にコピーして保持する（hit.buffer.byteLength が 100）ことを確認する。
  // スライスのまま保持すると、8KiB のプール全体がメモリに残り続けてしまうため。
  it('keeps a body sliced from a larger buffer in a buffer of its own', async () => {
    const cache = new ManagedMessageBodyCache(1024, 0);
    const pool = Buffer.alloc(8192, 'x');
    pool.write('head', 0);
    pool.write('mid', 16);
    const read = vi.fn(async (bodyRef: ManagedSessionDurableRef) =>
      bodyRef.resourceId === 'head'
        ? pool.subarray(0, bodyRef.byteLength)
        : pool.subarray(16, 16 + bodyRef.byteLength),
    );
    const store = { read } as unknown as ManagedSessionResourceStore;
    for (const [id, offset] of [
      ['head', 0],
      ['mid', 16],
    ] as const) {
      await cache.read(store, ref(id, 100));
      const hit = await cache.read(store, ref(id, 100));
      expect(hit.buffer.byteLength).toBe(100);
      expect(hit.equals(pool.subarray(offset, offset + 100))).toBe(true);
    }
    expect(read).toHaveBeenCalledTimes(2);
  });

  // 【補足】ストアオブジェクトが GC（ガベージコレクション）で回収されたら、そのストアの課金分が
  // FinalizationRegistry 経由で解放されることを確認する。
  // setFlagsFromString('--expose-gc') と runInNewContext('gc') で、テスト中に手動 GC を呼べるようにしている。
  // gone は即時関数のスコープ内でのみ参照されるので、関数を抜けた後は回収対象になる。GC は非決定的なので
  // 最大 100 回まで gc() と待機を繰り返す。
  it('releases the bodies of a store once the store is collected', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    const entry = 100 + MANAGED_MESSAGE_BODY_ENTRY_BYTES;
    const cache = new ManagedMessageBodyCache(4 * entry);
    const live = fakeStore();
    await cache.read(live, ref('live', 100));
    await (async () => {
      const gone = {
        read: async (bodyRef: ManagedSessionDurableRef) =>
          Buffer.alloc(bodyRef.byteLength, 'x'),
      } as unknown as ManagedSessionResourceStore;
      await cache.read(gone, ref('gone', 100));
    })();
    expect(cache.bytes).toBe(2 * entry);
    for (let attempt = 0; attempt < 100 && cache.bytes > entry; attempt++) {
      gc();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(cache.bytes).toBe(entry);
    await cache.read(live, ref('live', 100));
    expect(live.read).toHaveBeenCalledTimes(1);
  });

  // 【補足】上限 300 で s1(100), s2(10), s3(150), s4(80) を読むと、s4 は自ストア分 260 に加えると超えるので保持されず
  // ストアは oversized になる。other が 50 を入れると s1 が追い出され 90 の空きができる。
  // 次の射影で oversized ストアは空き領域だけを使い、s4（80）を保持して 290 になる。
  // 以降の射影では s1 だけを読み直すことを確認する。
  it('fills free room once a store has exceeded the bound', async () => {
    const cache = new ManagedMessageBodyCache(300, 0);
    const store = fakeStore();
    const other = fakeStore();
    const history: Array<[string, number]> = [
      ['s1', 100],
      ['s2', 10],
      ['s3', 150],
      ['s4', 80],
    ];
    const project = async () => {
      for (const [id, size] of history) await cache.read(store, ref(id, size));
    };
    await project();
    // s4 did not fit beside the store's own 260 bytes.
    // s4 は自ストアの 260 バイトと並べると収まらなかった。
    expect(cache.bytes).toBe(260);
    // other takes s1's room, which leaves 90 bytes free: room for s4 only.
    // other が s1 の領域を取り、90 バイトの空きが残る: s4 だけが入る広さである。
    await cache.read(other, ref('w', 50));
    expect(cache.bytes).toBe(210);
    await project();
    expect(cache.bytes).toBe(290);
    const before = store.read.mock.calls.length;
    await project();
    expect(
      store.read.mock.calls.slice(before).map(([read]) => read.resourceId),
    ).toEqual(['s1']);
  });

  // 【補足】ストアの自分の合計にもオーバーヘッドが含まれることを確認する。上限が「2 エントリ - 1 バイト」なら
  // 2 つ目は自ストア分の上限超過として保持されず、1 つ目は残り続ける。
  it('charges a store its entries with their overhead', async () => {
    const entry = 10 + MANAGED_MESSAGE_BODY_ENTRY_BYTES;
    // Room for one entry and the next body, not for two entries.
    // 1 エントリと次の本文分の広さはあるが、2 エントリ分はない。
    const cache = new ManagedMessageBodyCache(2 * entry - 1);
    const store = fakeStore();
    await cache.read(store, ref('one', 10));
    await cache.read(store, ref('two', 10));
    await cache.read(store, ref('one', 10));
    expect(store.read).toHaveBeenCalledTimes(2);
    expect(cache.bytes).toBe(entry);
  });

  // 【補足】他ストアに本文を全部追い出されたストア a は、自分の合計（オーバーヘッド込み）が 0 に戻るので、
  // 再び履歴全体を保持できる（oversized にならない）ことを確認する。
  it('gives back a store its overhead when another store takes its room', async () => {
    const entry = 100 + MANAGED_MESSAGE_BODY_ENTRY_BYTES;
    const cache = new ManagedMessageBodyCache(3 * entry);
    const a = fakeStore();
    const b = fakeStore();
    await pass(cache, a, ['a1', 'a2', 'a3']);
    await pass(cache, b, ['b1', 'b2', 'b3']);
    // a holds nothing now, so its whole history fits again.
    // a は今は何も保持していないので、履歴全体が再び収まる。
    await pass(cache, a, ['a1', 'a2', 'a3']);
    await pass(cache, a, ['a1', 'a2', 'a3']);
    expect(a.read).toHaveBeenCalledTimes(6);
    expect(cache.bytes).toBe(3 * entry);
  });

  // 【補足】境界値テスト: 課金がちょうど上限に等しい本文は保持される（「超える」ときだけ拒否）。
  // また oversized ストアも、空き領域をちょうど上限いっぱいまで使えることを確認する。
  it('keeps a body whose charge reaches the bound exactly', async () => {
    const cache = new ManagedMessageBodyCache(300, 0);
    const exact = fakeStore();
    await cache.read(exact, ref('exact', 300));
    await cache.read(exact, ref('exact', 300));
    expect(exact.read).toHaveBeenCalledTimes(1);
    expect(cache.bytes).toBe(300);

    // An oversized store fills free room up to the bound exactly.
    // 上限を超えたストアは、空き領域をちょうど上限まで埋める。
    const big = fakeStore();
    const other = fakeStore();
    const capped = new ManagedMessageBodyCache(300, 0);
    await capped.read(big, ref('b1', 200));
    await capped.read(big, ref('b2', 150));
    await capped.read(other, ref('w', 50));
    await capped.read(big, ref('b3', 50));
    expect(capped.bytes).toBe(300);
    await capped.read(big, ref('b3', 50));
    expect(big.read).toHaveBeenCalledTimes(3);
  });

  // 【補足】remember() で渡すための本文と、それに正しく一致する ref（長さ・SHA-256 ダイジェスト）を作る。
  function handedOver(
    resourceId: string,
    text: string,
  ): { ref: ManagedSessionDurableRef; body: Buffer } {
    const body = Buffer.from(text);
    return {
      body,
      ref: {
        resourceId,
        kind: 'managed-message',
        schemaVersion: 1,
        byteLength: body.byteLength,
        digest: createHash('sha256').update(body).digest('hex'),
      },
    };
  }

  // 【補足】remember() で引き渡された本文は、ストアを読まずにキャッシュから返されることを確認する。
  it('serves a handed-over body without reading it from the store', async () => {
    const cache = new ManagedMessageBodyCache(1024, 0);
    const store = fakeStore();
    const { ref: bodyRef, body } = handedOver('given', 'verified body');
    cache.remember(store, bodyRef, body);
    expect(cache.bytes).toBe(body.byteLength);
    await expect(cache.read(store, bodyRef)).resolves.toEqual(body);
    expect(store.read).not.toHaveBeenCalled();
  });

  // 【補足】引き渡された本文がスライスならコピーして保持し、専用の Buffer ならその Buffer 自体（同一オブジェクト）を
  // 保持することを確認する（toBe は参照の同一性、toEqual は内容の等価性を比較する）。
  it('keeps a handed-over body itself unless it is a slice', async () => {
    const cache = new ManagedMessageBodyCache(1024, 0);
    const store = fakeStore();
    const { ref: sliceRef } = handedOver('slice', 'verified body');
    const pool = Buffer.alloc(4096, 'x');
    pool.write('verified body', 100);
    cache.remember(
      store,
      sliceRef,
      pool.subarray(100, 100 + sliceRef.byteLength),
    );
    const copied = await cache.read(store, sliceRef);
    expect(copied.buffer.byteLength).toBe(sliceRef.byteLength);
    expect(copied).toEqual(Buffer.from('verified body'));
    const { ref: ownRef } = handedOver('own', 'another body');
    const own = Buffer.alloc(ownRef.byteLength);
    own.write('another body');
    expect(own.buffer.byteLength).toBe(own.byteLength);
    cache.remember(store, ownRef, own);
    expect(await cache.read(store, ownRef)).toBe(own);
    expect(store.read).not.toHaveBeenCalled();
  });

  // 【補足】ref と一致しない引き渡し（内容違い・長さ違い・ref の長さ詐称・チャンクのマニフェスト）は保持されず、
  // 後で本当にストアから読まれることを確認する。誤った本文がキャッシュに入るのを防ぐ。
  it('keeps no handed-over body that does not match its ref', async () => {
    const cache = new ManagedMessageBodyCache(1024, 0);
    const store = fakeStore();
    const { ref: bodyRef, body } = handedOver('given', 'verified body');
    const refused: Array<[ManagedSessionDurableRef, Buffer]> = [
      // Another body of the same length.
      // 同じ長さの別の本文。
      [bodyRef, Buffer.from('verified bodY')],
      // A shorter body.
      // 短い本文。
      [bodyRef, body.subarray(1)],
      // A ref that claims another length for the same bytes.
      // 同じバイト列に対して別の長さを主張する ref。
      [{ ...bodyRef, byteLength: bodyRef.byteLength + 1 }, body],
      // A chunk manifest: its entry would be the assembled body.
      // チャンクのマニフェスト: そのエントリは（マニフェストではなく）組み立て後の本文であるべきもの。
      [{ ...bodyRef, kind: 'managed-message-chunks' }, body],
    ];
    for (const [given, bytes] of refused) cache.remember(store, given, bytes);
    expect(cache.bytes).toBe(0);
    await cache.read(store, bodyRef);
    expect(store.read).toHaveBeenCalledTimes(1);
  });

  // 【補足】引き渡された本文にも、読み込んだ本文と同じ上限規則が適用されることを確認する
  // （上限 20 で 12 は保持、続く 12 は自ストア超過で不可、21 は単独で上限超過のため不可）。
  it('holds handed-over bodies to the same bound as read ones', async () => {
    const cache = new ManagedMessageBodyCache(20, 0);
    const store = fakeStore();
    const fits = handedOver('fits', 'x'.repeat(12));
    const over = handedOver('over', 'y'.repeat(12));
    const alone = handedOver('alone', 'z'.repeat(21));
    cache.remember(store, fits.ref, fits.body);
    cache.remember(store, over.ref, over.body);
    cache.remember(store, alone.ref, alone.body);
    expect(cache.bytes).toBe(12);
    await cache.read(store, fits.ref);
    expect(store.read).not.toHaveBeenCalled();
    await cache.read(store, over.ref);
    await cache.read(store, alone.ref);
    expect(store.read).toHaveBeenCalledTimes(2);
  });

  // 【補足】呼び出し側が（例えば射影前のリソース検証で）既に読んだ本文を rememberBody で渡せば、
  // 射影は本文を読み直さないことを確認する。読み込み回数は呼び出し側の分（records.length）のまま増えない。
  it('lets a projection skip the bodies its caller already read', async () => {
    const harness = await createHarness();
    const writer = new ManagedSessionMessageProjection(
      harness.authority,
      harness.store,
      new ManagedMessageBodyCache(1024 * 1024),
    );
    for (const [index, record] of records.entries()) {
      await writer.commit(
        command('commitMessage', `cmd-msg-${index}`),
        { record },
        HOLDS,
      );
    }
    const contentRefs = harness.authority
      .readEvents({ afterSequence: 0, limit: 100 })
      .filter((event) => event.kind === 'message.committed')
      .map((event) =>
        assertManagedSessionDurableRef(
          event.payload['contentRef'],
          'content ref',
        ),
      );
    expect(contentRefs).toHaveLength(records.length);
    const projection = new ManagedSessionMessageProjection(
      harness.authority,
      harness.store,
      new ManagedMessageBodyCache(1024 * 1024),
    );
    const reads = messageReads(harness.store);
    for (const contentRef of contentRefs)
      projection.rememberBody(contentRef, await harness.store.read(contentRef));
    expect(reads()).toBe(records.length);
    await expect(projection.project()).resolves.toEqual(records);
    expect(reads()).toBe(records.length);
    await harness.close();
  });

  // 【補足】一度 oversized になったストア big は、他ストアに全部追い出されて何も保持していなくなっても、
  // フラグが残り、以後も空き領域しか使わない（他ストアの本文を奪わない）ことを確認する。
  it('keeps a store to free room after other stores empty it', async () => {
    const cache = new ManagedMessageBodyCache(300, 0);
    const big = fakeStore();
    const others = [fakeStore(), fakeStore(), fakeStore()];
    await pass(cache, big, ['b1', 'b2', 'b3', 'b4']);
    for (const [index, other] of others.entries()) {
      await pass(cache, other, [`o${index}`]);
    }
    // big holds nothing now, but it still takes no room from the others.
    // big は今は何も保持していないが、それでも他ストアから領域を取らない。
    await pass(cache, big, ['b1']);
    await pass(cache, others[0], ['o0']);
    expect(others[0].read).toHaveBeenCalledTimes(1);
    expect(big.read).toHaveBeenCalledTimes(5);
    expect(cache.bytes).toBe(300);
  });
});
