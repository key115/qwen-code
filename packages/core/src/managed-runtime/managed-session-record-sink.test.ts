/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./managed-session-record-sink.ts の ManagedSessionRecordSink を、本物の
// ジャーナル（JSONL）・リソースストア・LocalManagedSessionAuthority を使って結合テストする。
// sink は会話記録サービス（../services/chatRecordingService.ts）が書く ChatRecord を受け取り、種類ごとに
// - 通常メッセージ・一部の system 記録 → `message.committed` イベント（メッセージチャネル）
// - custom_title / goal_state / file_history_snapshot / session_source → 各ドメインレコード
// - turn_result → `turn.settled` イベント（＋条件付きで次ターン用チェックポイント）
// - chat_compression → `context.compacted` イベント（履歴の圧縮）
// へ振り分けてコミットし、対応付けの無い形は ManagedSessionUnmappedRecordError で拒否する。
// 本番では ./managed-session-assembly.ts が sink を組み立てる。
// project() / projectModelHistory() は書いた記録を読み手向けの形・モデル送信用の履歴に射影し直す。

import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import type { ChatRecord } from '../services/chatRecordingService.js';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import {
  createInitialHarnessCheckpoint,
  encodeHarnessCheckpointV1,
  HARNESS_TURN_COMPLETE_BOUNDARY,
  parseHarnessCheckpointV1,
} from './managed-harness-checkpoint.js';
import {
  ManagedSessionRecordSink,
  ManagedSessionUnmappedRecordError,
} from './managed-session-record-sink.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import { readManagedSessionTitleInfoSync } from '../utils/sessionStorageUtils.js';
import { readManagedSessionRecords } from './managed-session-message-projection.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import {
  parseHistoryMaintenance,
  type HistoryMaintenance,
} from './managed-history-maintenance-record.js';
import {
  publishManagedMessageBody,
  readManagedMessageBody,
} from './managed-message-chunks.js';

const DIGEST = 'f'.repeat(64);
// 【補足】DIGEST はダミーの SHA-256（16 進 64 文字）。テストではダイジェストの中身は検証に使わない。
const sessionId = '550e8400-e29b-41d4-a716-446655440000';
const sessionKey = { tenantId: 't1', workspaceId: 'w1', sessionId };
const temporaryDirectories = new Set<string>();

afterEach(async () => {
  for (const directory of temporaryDirectories) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

// 【補足】ダミーの永続参照（DurableRef = リソースストア上の本体を指す参照: 種類・ID・長さ・ダイジェスト）を作る。
function ref(kind = 'managed-test'): ManagedSessionDurableRef {
  return {
    resourceId: 'res-1',
    kind,
    schemaVersion: 1,
    byteLength: 4,
    digest: DIGEST,
  };
}

// 【補足】ChatRecord の既定値に overrides を上書きしたテスト用レコードを作る。
// `Partial<ChatRecord>` は全プロパティを省略可能にした型（TypeScript のユーティリティ型）。
function record(overrides: Partial<ChatRecord>): ChatRecord {
  return {
    uuid: 'rec-1',
    parentUuid: null,
    sessionId,
    timestamp: '2026-09-01T10:00:00.000Z',
    type: 'user',
    cwd: '/workspace',
    version: '1.2.3',
    ...overrides,
  } as ChatRecord;
}

interface Harness {
  sink: ManagedSessionRecordSink;
  authority: LocalManagedSessionAuthority;
  store: LocalManagedSessionResourceStore;
  transcriptPath: string;
  runtimeBaseDir: string;
  close(): Promise<void>;
}

// 【補足】テスト環境の構築手順:
// 1. 一時ディレクトリに project/ と runtime/ を作り、本番と同じ配置で chats/<sessionId>.jsonl を用意する。
// 2. 書き込みロックを取得して authority を新規作成する（definition/root はダミー参照）。
// 3. activation（Harness の実行権 = activationId + epoch のリース）を 'active' にするイベントを
//    coordinator として追記する。sink の書き込みは harness アクターとして行われ、この activation が
//    有効でないと拒否されるため。
// 4. sink は「act-1 / epoch 1 の harness」として書き込むアクター情報を返す関数と一緒に生成する。
async function createHarness(): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-managed-sink-'));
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
      definitionRef: ref('managed-definition'),
      rootSnapshotRef: ref('managed-root'),
      createdBy: 'daemon',
    },
  });
  await authority.appendExecution(
    {
      operation: 'claimActivation',
      commandId: 'cmd-act-1',
      sessionKey,
      contentDigest: DIGEST,
    },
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
          installRef: ref(),
          boundaryRef: null,
        },
      },
    ],
    { class: 'coordinator' },
  );

  return {
    sink: new ManagedSessionRecordSink(authority, store, () => ({
      class: 'harness',
      activation: { activationId: 'act-1', epoch: 1 },
    })),
    authority,
    store,
    transcriptPath,
    runtimeBaseDir,
    close: () => authority.close(),
  };
}

// 【補足】Harness の初期チェックポイント（v1 形式）をコミットする。これがあるとセッションは
// 「実行可能（runnable）」な復元基盤を持ち、turn_result 時に次ターン用チェックポイントが作られるようになる。
async function commitInitialV1(harness: Harness): Promise<void> {
  const covered = harness.authority.committedSequence;
  const header = harness.authority.sessionHeader;
  const checkpoint = createInitialHarnessCheckpoint({
    sessionKey,
    checkpointId: `ckpt-${covered + 1}`,
    coveredSequence: covered,
    activationId: 'act-1',
    turnId: null,
    promptId: null,
    definitionRevision: header.definitionRef.resourceId,
    configRevision: header.rootSnapshotRef.resourceId,
    inputDigest: header.definitionRef.digest,
    previousCheckpointId: null,
  });
  await harness.authority.commitCheckpoint(
    {
      operation: 'commitCheckpoint',
      commandId: 'cmd-ckpt-v1',
      sessionKey,
      contentDigest: DIGEST,
    },
    { state: encodeHarnessCheckpointV1(checkpoint), boundary: null },
    { class: 'harness', activation: { activationId: 'act-1', epoch: 1 } },
  );
}

// 【補足】トランスクリプト（JSONL）の各行の subtype を列挙する。ログに何種類の行が書かれたかの確認用。
async function transcriptSubtypes(
  harness: Harness,
): Promise<Array<string | undefined>> {
  const text = await fs.readFile(harness.transcriptPath, 'utf8');
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => (JSON.parse(line) as { subtype?: string }).subtype);
}

describe('managed session record sink', () => {
  // 【補足】履歴圧縮（history_maintenance の admitted）の受け入れ条件を検証する。
  // ループ（/loop の自己ペース）入力が notBefore で遠い未来に予約されているだけなら、待ち時間中ずっと
  // 圧縮を止める必要はないので受理される。一方、期限到来済み（過去の notBefore）や即時（null）の
  // 入力は直後に実行されるため 'history changed or has pending input' で拒否される。
  it('admits compaction beneath a not-yet-due loop wakeup, but a due one still blocks', async () => {
    const admission = async (notBefore: number | null) => {
      const harness = await createHarness();
      await harness.sink.write(
        record({
          uuid: 'u',
          message: { role: 'user', parts: [{ text: 'q' }] },
        }),
      );
      await harness.sink.write(
        record({
          uuid: 'a',
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'r' }] },
        }),
      );
      const cut = harness.authority.committedSequence;
      const requestRef = await harness.store.publish(
        'managed-compaction-request',
        Buffer.from('{}'),
      );
      const inputRef = await harness.store.publish(
        'managed-input',
        Buffer.from('{"text":"tick"}'),
      );
      const actor = {
        class: 'harness' as const,
        activation: { activationId: 'act-1', epoch: 1 },
      };
      await harness.authority.submitInput(
        {
          operation: 'submitInput',
          commandId: 'arm-loop',
          sessionKey,
          contentDigest: requestRef.digest,
        },
        {
          inputId: 'loop:1',
          turnId: 'loop:1',
          source: 'loop',
          contentRef: inputRef,
          deadline: null,
          admissionRef: inputRef,
          wakeReason: 'input',
          notBefore,
        },
      );
      return harness.authority.commitHistoryMaintenance(
        {
          operation: 'historyMaintenance',
          commandId: 'admit',
          sessionKey,
          contentDigest: requestRef.digest,
        },
        {
          record: {
            schemaVersion: 1,
            kind: 'context_compression',
            operationId: 'op',
            expectedCompactionRevision: 0,
            historyCutSequence: cut,
            requestRef,
            phase: 'admitted',
            attempt: 0,
            candidateRef: null,
            outcome: null,
            failureCode: null,
            compactionRevision: null,
            run: {
              state: 'admitted',
              reason: null,
              definition: null,
              executionCallId: null,
              effectId: null,
              dispatchId: null,
              deliveryId: null,
              execution: null,
              runtime: null,
              delivery: null,
            },
          },
        },
        actor,
      );
    };
    // A deferred wakeup must not hold compaction for its whole delay window.
    // 延期された起床（wakeup）が、その遅延期間中ずっと圧縮を止めてはならない。
    await expect(admission(Date.now() + 3_600_000)).resolves.toBeDefined();
    // A due (or immediate) loop input is about to run and still blocks.
    // 期限到来済み（または即時）のループ入力はまもなく実行されるので、引き続き圧縮を阻む。
    await expect(admission(Date.now() - 1_000)).rejects.toThrow(
      'history changed or has pending input',
    );
    await expect(admission(null)).rejects.toThrow(
      'history changed or has pending input',
    );
  });

  // 【補足】手動の履歴圧縮のライフサイクル全体を検証する長いシナリオ:
  // 1. 不正な開始は拒否: 圧縮リビジョン不一致 / 古い履歴カット位置 / 古い epoch の書き手（フェンス）。
  // 2. admitted 後（圧縮中）は通常メッセージやユーザー入力は 'history maintenance is active' で拒否。
  //    ただし automation・loop・pr_event という「起床（wake）元」の入力は受け付けてキューに残す。
  // 3. generating → candidate（大きな要約はチャンク分割 managed-message-chunks で保存）→ settled と進め、
  //    settled のコミットで圧縮結果（context.compacted）と記録が 1 トランザクション（2 イベント）で原子的に入る。
  // 4. 結果: project() は元の記録のまま、projectModelHistory() は圧縮後の履歴を返し、要約本体は丸ごと読み戻せる。
  // 5. 同じ settled の再送はリプレイになり、context.compacted は 1 件だけ。キューした入力も保持される。
  it('atomically applies a chunked compression and its outcome while preserving queued wake inputs', async () => {
    const harness = await createHarness();
    const user = record({
      uuid: 'raw-user',
      message: { role: 'user', parts: [{ text: 'Original request' }] },
    });
    const answer = record({
      uuid: 'raw-answer',
      type: 'assistant',
      message: { role: 'model', parts: [{ text: 'Original response' }] },
    });
    await harness.sink.write(user);
    await harness.sink.write(answer);
    const cut = harness.authority.committedSequence;
    const requestRef = await harness.store.publish(
      'managed-compaction-request',
      Buffer.from('{}'),
    );
    const actor = {
      class: 'harness' as const,
      activation: { activationId: 'act-1', epoch: 1 },
    };
    const command = (phase: string) => ({
      operation: 'historyMaintenance',
      commandId: `manual:${phase}`,
      sessionKey,
      contentDigest: requestRef.digest,
    });
    let maintenance: HistoryMaintenance = {
      schemaVersion: 1,
      kind: 'context_compression',
      operationId: 'manual',
      expectedCompactionRevision: 0,
      historyCutSequence: cut,
      requestRef,
      phase: 'admitted',
      attempt: 0,
      candidateRef: null,
      outcome: null,
      failureCode: null,
      compactionRevision: null,
      run: {
        state: 'admitted',
        reason: null,
        definition: null,
        executionCallId: null,
        effectId: null,
        dispatchId: null,
        deliveryId: null,
        execution: null,
        runtime: null,
        delivery: null,
      },
    };
    await expect(
      harness.authority.commitHistoryMaintenance(
        command('stale-revision'),
        { record: { ...maintenance, expectedCompactionRevision: 1 } },
        actor,
      ),
    ).rejects.toThrow('compaction revision changed');
    await expect(
      harness.authority.commitHistoryMaintenance(
        command('stale-cut'),
        { record: { ...maintenance, historyCutSequence: cut - 1 } },
        actor,
      ),
    ).rejects.toThrow('history changed or has pending input');
    await expect(
      harness.authority.commitHistoryMaintenance(
        command('fenced-writer'),
        { record: maintenance },
        { ...actor, activation: { ...actor.activation, epoch: 2 } },
      ),
    ).rejects.toThrow('current Harness activation');
    await harness.authority.commitHistoryMaintenance(
      command('admitted'),
      { record: maintenance },
      actor,
    );
    await expect(
      harness.sink.write(record({ uuid: 'racing-message' })),
    ).rejects.toThrow('history maintenance is active');
    const inputRef = await harness.store.publish(
      'managed-input',
      Buffer.from('{"text":"Wake later"}'),
    );
    await expect(
      harness.authority.submitInput(command('racing-user'), {
        inputId: 'racing-user',
        turnId: 'racing-user',
        source: 'user',
        contentRef: inputRef,
        deadline: null,
        admissionRef: inputRef,
        wakeReason: 'input',
      }),
    ).rejects.toThrow('history maintenance is active');
    await harness.authority.submitInput(command('wake'), {
      inputId: 'wake-input',
      turnId: 'wake-input',
      source: 'automation',
      contentRef: inputRef,
      deadline: null,
      admissionRef: inputRef,
      wakeReason: 'input',
    });
    // A self-paced loop wakeup is a wake source like automation: it arms
    // during active maintenance too (its notBefore defers the fire).
    //
    // 日本語
    // 自己ペースのループ起床は automation と同じく起床元である: 保守処理中でも予約できる
    // （notBefore によって発火が延期される）。
    await harness.authority.submitInput(command('wake-loop'), {
      inputId: 'wake-loop',
      turnId: 'wake-loop',
      source: 'loop',
      contentRef: inputRef,
      deadline: null,
      admissionRef: inputRef,
      wakeReason: 'input',
      notBefore: Date.now() + 60_000,
    });
    // A watched-PR transition is a wake source on the same terms: a long
    // bound Session that compacts mid-flight must not answer the adapter's
    // injection with a conflict it cannot converge on.
    //
    // 日本語
    // 監視中 PR の状態遷移も同じ条件の起床元である: 途中で圧縮を行う長期間バインドされた
    // Session が、アダプターからの注入に対して収束しようのない競合（conflict）で応答してはならない。
    await harness.authority.submitInput(command('wake-pr-event'), {
      inputId: 'wake-pr-event',
      turnId: 'wake-pr-event',
      source: 'pr_event',
      contentRef: inputRef,
      deadline: null,
      admissionRef: inputRef,
      wakeReason: 'input',
    });
    maintenance = {
      ...maintenance,
      phase: 'generating',
      attempt: 1,
      run: { ...maintenance.run, state: 'running' },
    };
    await harness.authority.commitHistoryMaintenance(
      command('generating'),
      { record: maintenance },
      actor,
    );
    const compressedHistory = [
      { role: 'user', parts: [{ text: '压缩'.repeat(20_000) }] },
      { role: 'model', parts: [{ text: 'Acknowledged' }] },
    ];
    const snapshot = record({
      uuid: 'manual',
      type: 'system',
      subtype: 'chat_compression',
      systemPayload: {
        info: {
          originalTokenCount: 100_000,
          newTokenCount: 40_000,
          compressionStatus: 1,
        },
        compressedHistory,
      } as ChatRecord['systemPayload'],
    });
    const summaryRef = await publishManagedMessageBody(
      harness.store,
      Buffer.from(JSON.stringify(snapshot)),
    );
    expect(summaryRef.kind).toBe('managed-message-chunks');
    maintenance = {
      ...maintenance,
      phase: 'candidate',
      candidateRef: summaryRef,
    };
    await harness.authority.commitHistoryMaintenance(
      command('candidate'),
      { record: maintenance },
      actor,
    );
    const final = {
      ...maintenance,
      phase: 'settled' as const,
      outcome: 'compressed' as const,
      run: { ...maintenance.run, state: 'settled' as const },
    };
    const compaction = {
      summaryRef,
      compactionId: 'manual',
      fromSequence: 1,
      toSequence: cut,
      replacedMessageIds: [user.uuid, answer.uuid],
    };
    const result = await harness.authority.commitHistoryMaintenance(
      command('settled'),
      { record: final, compaction },
      actor,
    );
    expect(result.receipt.lastSequence).toBe(result.receipt.firstSequence + 1);
    const saved = parseHistoryMaintenance(
      harness.authority.extensionRecord('history_maintenance', 'manual')!
        .record,
    );
    expect(saved.compactionRevision).toBe(result.receipt.firstSequence);
    expect(harness.authority.activeHistoryMaintenance).toBeUndefined();
    expect(await harness.sink.project()).toEqual([user, answer]);
    expect((await harness.sink.projectModelHistory()).apiHistory).toEqual(
      compressedHistory,
    );
    expect(
      JSON.parse(
        (
          await readManagedMessageBody(
            (ref) => harness.store.read(ref),
            summaryRef,
          )
        ).toString(),
      ),
    ).toEqual(snapshot);
    const replay = await harness.authority.commitHistoryMaintenance(
      command('settled'),
      { record: final, compaction },
      actor,
    );
    expect(replay.receipt.replayed).toBe(true);
    expect(
      harness.authority
        .eventsInSequenceRange(1, harness.authority.committedSequence)
        .filter((event) => event.kind === 'context.compacted'),
    ).toHaveLength(1);
    expect(
      harness.authority
        .eventsInSequenceRange(1, harness.authority.committedSequence)
        .find((event) => event.kind === 'input.accepted')?.payload['inputId'],
    ).toBe('wake-input');
    await harness.close();
  });

  // 【補足】自動圧縮で sink に直接書かれた大きな chat_compression を検証する。
  // モデル履歴（projectModelHistory）は「圧縮後の履歴 + 圧縮後に追加された入力」になり、
  // 読み手向けの project() は圧縮記録自体を含まず元の記録と後続入力を返す。
  // さらにコールド読み取り（readManagedSessionRecords）でも chat_compression が復元できることを確認する。
  it('stores large automatic compression snapshots in chunks and restores later model history', async () => {
    const harness = await createHarness();
    const original = record({
      uuid: 'original',
      message: { role: 'user', parts: [{ text: 'Old raw history' }] },
    });
    await harness.sink.write(original);
    const compressedHistory = [
      { role: 'user', parts: [{ text: 'summary'.repeat(15_000) }] },
      { role: 'model', parts: [{ text: 'Acknowledged' }] },
    ];
    await harness.sink.write(
      record({
        uuid: 'auto-summary',
        type: 'system',
        subtype: 'chat_compression',
        systemPayload: {
          info: {
            originalTokenCount: 40_000,
            newTokenCount: 25_000,
            compressionStatus: 1,
          },
          compressedHistory,
        } as ChatRecord['systemPayload'],
      }),
    );
    const later = record({
      uuid: 'later-input',
      message: { role: 'user', parts: [{ text: 'Continue' }] },
    });
    await harness.sink.write(later);
    // toMatchObject: restored records also carry their record-derived rewind id.
    // toMatchObject を使う: 復元された記録には、記録から導出された巻き戻し（rewind）用 ID も付いているため。
    expect((await harness.sink.projectModelHistory()).apiHistory).toMatchObject(
      [...compressedHistory, later.message],
    );
    expect(await harness.sink.project()).toEqual([original, later]);
    const cold = await readManagedSessionRecords({
      transcriptPath: harness.transcriptPath,
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionKey,
    });
    expect(cold.some((item) => item.subtype === 'chat_compression')).toBe(true);
    await harness.close();
  });
  // 【補足】turn_attempt 記録（クライアント側 promptId とデーモン側 daemonPromptId の対応）が
  // 射影を往復しても欠けずに戻ることを確認する（セッション再開時の試行の識別に使われる）。
  it('round-trips resumed attempt identities through the managed projection', async () => {
    const harness = await createHarness();
    const attempt = record({
      type: 'system',
      subtype: 'turn_attempt',
      promptId: 'client-1',
      daemonPromptId: 'daemon-2',
    });
    await harness.sink.write(attempt);
    expect(await harness.sink.project()).toEqual([attempt]);
    await harness.close();
  });

  // 【補足】メモリカタログと権限コンテキストのスナップショット（partMetadata 付きの system 記録）が
  // メッセージチャネルで運ばれ、メタデータ込みでそのまま射影されることを確認する。
  it.each(['memory_catalog_snapshot', 'permission_context_snapshot'] as const)(
    'round-trips %s through the managed projection',
    async (subtype) => {
      const harness = await createHarness();
      const snapshot = record({
        type: 'system',
        subtype,
        message: {
          role: 'user',
          parts: [
            {
              text:
                subtype === 'memory_catalog_snapshot'
                  ? 'full catalog'
                  : 'effective permissions',
              partMetadata:
                subtype === 'memory_catalog_snapshot'
                  ? { 'qwen-code:memory-catalog-snapshot': true }
                  : { 'qwen-code:permission-context': 'default' },
            },
          ],
        },
      });
      await harness.sink.write(snapshot);
      expect(await harness.sink.project()).toEqual([snapshot]);
      await harness.close();
    },
  );

  // 【補足】canCarry は「sink が書けるか」の事前判定。基本形（user/assistant/tool_result と
  // slash_command などの運搬対象 system 記録）が true になることを確認する。
  it('carries the record shapes the projection can reproduce', async () => {
    const harness = await createHarness();
    expect(harness.sink.canCarry(record({ type: 'user' }))).toBe(true);
    expect(harness.sink.canCarry(record({ type: 'assistant' }))).toBe(true);
    expect(harness.sink.canCarry(record({ type: 'tool_result' }))).toBe(true);
    expect(
      harness.sink.canCarry(
        record({ type: 'system', subtype: 'slash_command' }),
      ),
    ).toBe(true);
    await harness.close();
  });

  // A caller refuses what canCarry refuses before it queues the write, so
  // canCarry has to refuse every shape write would reject.
  //
  // 日本語
  // 呼び出し元は書き込みをキューに入れる前に canCarry が拒否するものを拒否するので、
  // canCarry は write が拒否するすべての形を拒否しなければならない。
  // 【補足】各ケース（空のタイトル、promptId/state の無い turn_result、履歴の無い圧縮など）で
  // canCarry が false、かつ write が ManagedSessionUnmappedRecordError を投げることの両方を確認する。
  // `as never` は不正な形をあえて型チェックを通して渡すためのキャスト。
  it.each<[string, Partial<ChatRecord>]>([
    [
      'a title that is empty',
      { subtype: 'custom_title', systemPayload: { customTitle: '' } as never },
    ],
    [
      'a turn result with no prompt id',
      {
        subtype: 'turn_result',
        systemPayload: { state: 'completed' } as never,
      },
    ],
    [
      'a turn result with no state',
      { subtype: 'turn_result', systemPayload: { promptId: 'p1' } as never },
    ],
    [
      'a compaction with no history',
      { subtype: 'chat_compression', systemPayload: {} as never },
    ],
    [
      'a branch point that does not parse',
      { subtype: 'branch_checkpoint', systemPayload: {} as never },
    ],
    ['a goal state with no payload', { subtype: 'goal_state' }],
    ['file history with no payload', { subtype: 'file_history_snapshot' }],
    ['a session source with no payload', { subtype: 'session_source' }],
  ])('refuses %s before it is written', async (_name, shape) => {
    const harness = await createHarness();
    const refused = record({ type: 'system', ...shape });
    expect(harness.sink.canCarry(refused)).toBe(false);
    await expect(harness.sink.write(refused)).rejects.toThrow(
      ManagedSessionUnmappedRecordError,
    );
    await harness.close();
  });

  // 【補足】専用の置き場（ドメイン）が設計上あるが、まだ振り分けが実装されていない形
  // （rewind, parent_session）は canCarry が false を返すことを確認する。
  it('refuses shapes that have their own home and are not mapped yet', async () => {
    const harness = await createHarness();
    // A rewind belongs to the history_rewind domain and a parent session to the
    // child_run lineage; neither is routed yet, so both are refused.
    //
    // 日本語
    // rewind は history_rewind ドメインに、親セッションは child_run の系譜に属するが、
    // どちらもまだ振り分けられていないので両方とも拒否される。
    const unmapped = ['rewind', 'parent_session'] as const;
    for (const subtype of unmapped) {
      expect(harness.sink.canCarry(record({ type: 'system', subtype }))).toBe(
        false,
      );
    }
    await harness.close();
  });

  // 【補足】ブランチポイント（branch_checkpoint 記録、会話の分岐点）を書いても、既存の Harness
  // チェックポイントとその状態が置き換わらないことを確認する。v が 1 以外の不正なブランチポイントは拒否される。
  it('keeps the Harness checkpoint when a branch point is recorded', async () => {
    const harness = await createHarness();
    try {
      const state = Buffer.from(
        JSON.stringify({ continuation: { phase: 'turn_settled' } }),
      );
      const { checkpoint } = await harness.authority.commitCheckpoint(
        {
          operation: 'commitCheckpoint',
          commandId: 'checkpoint-1',
          sessionKey,
          contentDigest: DIGEST,
        },
        { state, boundary: 'turn_settled' },
        { class: 'harness', activation: { activationId: 'act-1', epoch: 1 } },
      );
      await harness.sink.write(
        record({
          uuid: 'branch-1',
          type: 'system',
          subtype: 'branch_checkpoint',
          parentUuid: 'assistant-1',
          systemPayload: {
            v: 1,
            startExclusiveRecordUuid: null,
            assistantRecordUuid: 'assistant-1',
          },
        }),
      );
      expect(harness.authority.latestCheckpoint).toEqual(checkpoint);
      expect(await harness.authority.readCheckpointState()).toEqual(state);
      await expect(
        harness.sink.write(
          record({
            uuid: 'branch-2',
            type: 'system',
            subtype: 'branch_checkpoint',
            systemPayload: { v: 2 } as never,
          }),
        ),
      ).rejects.toThrow(ManagedSessionUnmappedRecordError);
    } finally {
      await harness.close();
    }
  });

  // 【補足】110 件のメッセージ（イベント 1 ページ = 100 件を超える）の後にブランチポイントを書き、圧縮する。
  // - ブランチポイントはメッセージチャネルで運ばれ、チェックポイントは作らない（チェックポイント無しで
  //   継続があるので restoreBasis は 'blocked'）。
  // - 圧縮の replacedMessageIds はページングで先頭 100 件に切り詰められず、範囲内の全メッセージ
  //   （ブランチポイント含む）を列挙すること。
  // - 圧縮後もブランチポイントは射影に残ること。
  it('carries branch points and compacts the full message range past a page of events', async () => {
    const harness = await createHarness();
    const checkpoint = (uuid: string) =>
      record({
        uuid,
        type: 'system',
        subtype: 'branch_checkpoint',
        systemPayload: {
          v: 1,
          startExclusiveRecordUuid: null,
          assistantRecordUuid: 'rec-assistant',
        },
      });
    const filler = async (prefix: string, count: number) => {
      for (let index = 0; index < count; index++) {
        await harness.sink.write(
          record({
            uuid: `rec-${prefix}-${index}`,
            type: index % 2 === 0 ? 'user' : 'assistant',
            message: { role: 'user', parts: [{ text: `${prefix} ${index}` }] },
          }),
        );
      }
    };
    await filler('early', 110);
    await harness.sink.write(checkpoint('rec-checkpoint-1'));
    await filler('late', 2);
    await harness.sink.write(checkpoint('rec-checkpoint-2'));

    expect(harness.authority.latestCheckpoint).toBeUndefined();
    expect(harness.authority.restoreBasis()).toBe('blocked');
    expect(
      (await harness.sink.project()).filter(
        (item) => item.subtype === 'branch_checkpoint',
      ),
    ).toEqual([checkpoint('rec-checkpoint-1'), checkpoint('rec-checkpoint-2')]);

    // A compaction describes the range it replaces, so it has to name every
    // message in it — a page would have listed only the first hundred.
    // 圧縮は置き換える範囲を記述するので、その中のすべてのメッセージを列挙しなければならない
    // ——1 ページ分だけでは最初の 100 件しか列挙されなかっただろう。
    await harness.sink.write(
      record({
        uuid: 'rec-compact-1',
        type: 'system',
        subtype: 'chat_compression',
        systemPayload: {
          compressedHistory: [{ role: 'user', parts: [{ text: 'summary' }] }],
        },
      } as Partial<ChatRecord>),
    );
    const compaction = harness.authority.lastEventOfKind('context.compacted');
    expect(compaction?.payload['replacedMessageIds']).toEqual([
      ...Array.from({ length: 110 }, (_, index) => `rec-early-${index}`),
      'rec-checkpoint-1',
      'rec-late-0',
      'rec-late-1',
      'rec-checkpoint-2',
    ]);
    expect(
      (await harness.sink.project()).filter(
        (item) => item.subtype === 'branch_checkpoint',
      ),
    ).toEqual([checkpoint('rec-checkpoint-1'), checkpoint('rec-checkpoint-2')]);
    await harness.close();
  });

  // 【補足】chat_compression 記録が、置き換える履歴範囲（fromSequence と replacedMessageIds）を持つ
  // context.compacted イベントとしてコミットされ、要約本体（summaryRef）から元の記録が丸ごと読み戻せること、
  // 圧縮記録自体はメッセージ射影に現れないこと、compressedHistory の無い圧縮は拒否されることを確認する。
  it('commits a compaction as the range of history it replaces', async () => {
    const harness = await createHarness();
    const message = record({
      uuid: 'rec-user-1',
      message: { role: 'user', parts: [{ text: 'summarise the docs' }] },
    });
    await harness.sink.write(message);

    const compression = record({
      uuid: 'rec-compact-1',
      type: 'system',
      subtype: 'chat_compression',
      systemPayload: {
        info: { originalTokenCount: 100, newTokenCount: 10 },
        compressedHistory: [{ role: 'user', parts: [{ text: 'summary' }] }],
      },
    } as Partial<ChatRecord>);
    await harness.sink.write(compression);

    const compacted = harness.authority
      .readEvents()
      .filter((event) => event.kind === 'context.compacted');
    expect(compacted).toHaveLength(1);
    expect(compacted[0].payload['replacedMessageIds']).toEqual(['rec-user-1']);
    expect(compacted[0].payload['fromSequence']).toBe(1);

    // The snapshot reads back whole, and a compaction is not message content,
    // so it stays out of the message projection.
    //
    // 日本語
    // スナップショットは丸ごと読み戻せる。圧縮はメッセージの内容ではないので、
    // メッセージ射影には含まれない。
    const body = await harness.store.read(
      compacted[0].payload['summaryRef'] as unknown as ManagedSessionDurableRef,
    );
    expect(JSON.parse(body.toString('utf8'))).toEqual(compression);
    expect(await harness.sink.project()).toEqual([message]);

    await expect(
      harness.sink.write(
        record({
          uuid: 'rec-compact-2',
          type: 'system',
          subtype: 'chat_compression',
          systemPayload: { info: {} } as never,
        }),
      ),
    ).rejects.toThrow(ManagedSessionUnmappedRecordError);
    await harness.close();
  });

  // 【補足】競合状態の再現: 要約本体の発行（publish）中に、activation のリース更新タイマーが発火して
  // 別のイベント（activation.changed）が先にコミットされるケース。vi.spyOn で store.publish を包み、
  // 要約の発行直後に renewActivation() を差し込んでいる。
  // 圧縮イベントは更新の後ろのシーケンス番号を取り、置き換え範囲（toSequence）は更新より前の履歴だけに
  // なること（更新イベントを圧縮範囲に巻き込まないこと）を確認する。
  it('numbers a compaction after a renewal that commits during its summary', async () => {
    const harness = await createHarness();
    await harness.sink.write(
      record({
        uuid: 'rec-user-1',
        message: { role: 'user', parts: [{ text: 'summarise the docs' }] },
      }),
    );
    // The session's renewal timer fires while the summary is published.
    // 要約の発行中にセッションのリース更新タイマーが発火する。
    const publish = harness.store.publish.bind(harness.store);
    vi.spyOn(harness.store, 'publish').mockImplementation(
      async (kind, bytes) => {
        const published = await publish(kind, bytes);
        if (kind === 'managed-compaction-summary') {
          await harness.authority.renewActivation({ leaseDurationMs: 60_000 });
        }
        return published;
      },
    );
    const renewedAt = harness.authority.committedSequence + 1;

    await harness.sink.write(
      record({
        uuid: 'rec-compact-1',
        type: 'system',
        subtype: 'chat_compression',
        systemPayload: {
          info: { originalTokenCount: 100, newTokenCount: 10 },
          compressedHistory: [{ role: 'user', parts: [{ text: 'summary' }] }],
        },
      } as Partial<ChatRecord>),
    );

    const events = harness.authority.readEvents();
    expect(events.find((event) => event.sequence === renewedAt)?.kind).toBe(
      'activation.changed',
    );
    const compacted = events.filter(
      (event) => event.kind === 'context.compacted',
    );
    expect(compacted).toHaveLength(1);
    // Numbered after the renewal, covering only the history before it.
    // 更新の後に番号付けされ、更新より前の履歴だけを対象とする。
    expect(compacted[0].sequence).toBe(renewedAt + 1);
    expect(compacted[0].payload['toSequence']).toBe(renewedAt - 1);
    expect(compacted[0].payload['replacedMessageIds']).toEqual(['rec-user-1']);
    await harness.close();
  });

  // 【補足】運搬された記録は権威ログ（Managed のヘッダー・イベント・コミット行）にだけ書かれ、
  // 従来形式の生の ChatRecord 行がトランスクリプトに混ざらないことを、行の subtype 集合で確認する。
  it('writes a carried record into the authoritative log only', async () => {
    const harness = await createHarness();
    const carried = record({
      uuid: 'rec-user-1',
      message: { role: 'user', parts: [{ text: 'hello' }] },
    });
    await harness.sink.write(carried);

    expect(await harness.sink.project()).toEqual([carried]);
    await harness.close();

    expect(new Set(await transcriptSubtypes(harness))).toEqual(
      new Set([
        'session_execution_engine',
        'managed_session_header_v1',
        'managed_session_event_v1',
        'managed_session_commit_v1',
      ]),
    );
  });

  // 【補足】custom_title 記録は session_metadata ドメインレコードとして保存され、セッション一覧用の
  // readManagedSessionTitleInfoSync で読めること、メッセージ射影には現れないことを確認する。
  it('routes a title into the session_metadata record the directory reads', async () => {
    const harness = await createHarness();
    await harness.sink.write(
      record({
        uuid: 'rec-title-1',
        type: 'system',
        subtype: 'custom_title',
        systemPayload: { customTitle: 'Recorded title', titleSource: 'manual' },
      } as Partial<ChatRecord>),
    );
    await harness.close();

    /* A title is not message content, so it must reach the directory through
       the session_metadata domain record, not the message projection. */
    // 日本語
    // タイトルはメッセージの内容ではないので、メッセージ射影ではなく session_metadata
    // ドメインレコードを通じてセッション一覧に届かなければならない。
    expect(
      readManagedSessionTitleInfoSync(
        harness.transcriptPath,
        harness.runtimeBaseDir,
      ),
    ).toEqual({ title: 'Recorded title', source: 'manual' });
    expect(await harness.sink.project()).toEqual([]);
  });

  // 【補足】同じ uuid のタイトル記録が 2 回届いても（再配送）、本体は 1 つしか発行されないこと（冪等性）を確認する。
  it('commits a re-delivered title record only once', async () => {
    const harness = await createHarness();
    const title = {
      uuid: 'rec-title-1',
      type: 'system',
      subtype: 'custom_title',
      systemPayload: { customTitle: 'Recorded title', titleSource: 'manual' },
    } as Partial<ChatRecord>;
    await harness.sink.write(record(title));
    // The sink derives a record's command identity from its uuid, so the same
    // record delivered again — a fresh object with the same uuid — presents
    // the same command, and the authority answers the second write from its
    // journal instead of publishing another body.
    // sink は記録のコマンド識別子を uuid から導出するので、同じ記録が再び届くと（同じ uuid を持つ
    // 新しいオブジェクトであっても）同じコマンドになり、authority は別の本体を発行する代わりに
    // ジャーナルから 2 回目の書き込みに応答する。
    await harness.sink.write(record(title));
    await harness.close();

    const bodies = path.join(
      harness.runtimeBaseDir,
      'resources',
      sessionId,
      'managed-session_metadata',
    );
    expect((await fs.readdir(bodies)).length).toBe(1);
    expect(
      readManagedSessionTitleInfoSync(
        harness.transcriptPath,
        harness.runtimeBaseDir,
      ),
    ).toEqual({ title: 'Recorded title', source: 'manual' });
  });

  // 【補足】turn_result 記録はメッセージではなく turn.settled イベント（turnId・outcome・stopReason 付き）として
  // コミットされ、記録全体は resultRef の本体として保存されることを確認する。チェックポイントが無い
  // 初期状態では次ターン用チェックポイントは作られない。
  it('settles the turn instead of projecting the result as a message', async () => {
    const harness = await createHarness();
    const result = record({
      uuid: 'rec-turn-1',
      type: 'system',
      subtype: 'turn_result',
      systemPayload: {
        promptId: 'turn-1',
        state: 'completed',
        stopReason: 'end_turn',
      },
    } as Partial<ChatRecord>);
    await harness.sink.write(result);

    const settled = harness.authority
      .readEvents()
      .filter((event) => event.kind === 'turn.settled');
    expect(settled).toHaveLength(1);
    expect(settled[0].payload['turnId']).toBe('turn-1');
    expect(settled[0].payload['outcome']).toBe('completed');
    expect(settled[0].payload['stopReason']).toBe('end_turn');

    /* The terminal state is an event, not message content. */
    // （ターンの終了状態はイベントであり、メッセージの内容ではない）
    expect(await harness.sink.project()).toEqual([]);

    /* The whole record is retained, so error detail and timings survive. */
    // （記録全体が保持されるので、エラーの詳細や所要時間などの情報も失われない）
    const body = await harness.store.read(
      settled[0].payload['resultRef'] as never,
    );
    expect(JSON.parse(body.toString('utf8'))).toEqual(result);
    expect(harness.authority.latestCheckpoint).toBeUndefined();
    await harness.close();
  });

  // 【補足】最初のチェックポイント前にターンが終わっても（キャンセル等）、セッションは 'initial' のまま
  // （復元をブロックされた状態にならない）ことを harnessRunAuthorization() で確認する。
  it('keeps a session initial when a turn settles before its first checkpoint', async () => {
    const harness = await createHarness();
    await harness.sink.write(
      record({
        uuid: 'rec-turn-early',
        type: 'system',
        subtype: 'turn_result',
        systemPayload: {
          promptId: 'turn-early',
          state: 'cancelled',
          stopReason: 'cancelled',
        },
      } as Partial<ChatRecord>),
    );
    await expect(harness.authority.harnessRunAuthorization()).resolves.toEqual({
      status: 'initial',
    });
    await harness.close();
  });

  // 【補足】別セッションの sessionId を持つ turn_result は読み手向けの記録として不正なので
  // /invalid reader-facing record/ で拒否され、シーケンスも進まず turn.settled も残らないことを確認する。
  it('refuses to settle a turn whose result record is not reader-facing', async () => {
    const harness = await createHarness();
    const before = harness.authority.committedSequence;
    // The session is still initial, so this settle takes the direct
    // appendExecutionEvent path rather than commitTurnComplete.
    //
    // 日本語
    // セッションはまだ初期状態なので、この確定処理は commitTurnComplete ではなく
    // appendExecutionEvent を直接使う経路を通る。
    await expect(
      harness.sink.write(
        record({
          uuid: 'rec-turn-foreign',
          sessionId: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
          type: 'system',
          subtype: 'turn_result',
          systemPayload: {
            promptId: 'turn-foreign',
            state: 'completed',
            stopReason: 'end_turn',
          },
        } as Partial<ChatRecord>),
      ),
    ).rejects.toThrow(/invalid reader-facing record/);
    expect(harness.authority.committedSequence).toBe(before);
    expect(
      harness.authority
        .readEvents()
        .some((event) => event.kind === 'turn.settled'),
    ).toBe(false);
    await harness.close();
  });

  // 【補足】promptId の無い turn_result は対応付けできない記録として拒否されることを確認する。
  it('refuses a turn result with no prompt id or state', async () => {
    const harness = await createHarness();
    await expect(
      harness.sink.write(
        record({
          uuid: 'rec-turn-bad',
          type: 'system',
          subtype: 'turn_result',
          systemPayload: { state: 'completed' },
        } as Partial<ChatRecord>),
      ),
    ).rejects.toThrow(ManagedSessionUnmappedRecordError);
    await harness.close();
  });

  // 【補足】promptId / state が空文字や非文字列の turn_result を、canCarry と write の両方で拒否することを確認する。
  it.each([
    ['an empty prompt id', { promptId: '', state: 'completed' }],
    ['an empty state', { promptId: 'turn-1', state: '' }],
    ['a non-string prompt id', { promptId: 7, state: 'completed' }],
    ['a non-string state', { promptId: 'turn-1', state: 7 }],
  ] as const)('refuses a turn result with %s', async (_name, systemPayload) => {
    const harness = await createHarness();
    const refused = record({
      uuid: 'rec-turn-bad',
      type: 'system',
      subtype: 'turn_result',
      systemPayload,
    } as Partial<ChatRecord>);
    // canCarry refuses before write does: a caller refusing up front must
    // never be able to queue a write that fails mid-turn.
    //
    // 日本語
    // canCarry は write より先に拒否する: 事前に拒否する呼び出し元が、ターンの途中で
    // 失敗する書き込みをキューに入れることが決してないようにするため。
    expect(harness.sink.canCarry(refused)).toBe(false);
    await expect(harness.sink.write(refused)).rejects.toThrow(
      ManagedSessionUnmappedRecordError,
    );
    await harness.close();
  });

  // 【補足】実行可能な v1 チェックポイントがある場合、turn_result の書き込みで
  // turn.settled の直後（連続したシーケンス）に「ターン完了」境界の新しいチェックポイントがコミットされ、
  // 前のチェックポイントへの参照・カバー範囲が正しく、継続フェーズが 'before_model'（次はモデル呼び出しから）に
  // なり、セッションが引き続き runnable であることを確認する。
  it('commits a next-turn checkpoint with turn.settled when a runnable v1 exists', async () => {
    const harness = await createHarness();
    await commitInitialV1(harness);
    const firstId = harness.authority.latestCheckpoint?.checkpointId;
    const coveredBefore = harness.authority.committedSequence;
    const result = record({
      uuid: 'rec-turn-complete',
      type: 'system',
      subtype: 'turn_result',
      systemPayload: {
        promptId: 'turn-1',
        state: 'completed',
        stopReason: 'end_turn',
      },
    } as Partial<ChatRecord>);
    await harness.sink.write(result);

    const events = harness.authority.readEvents();
    const settled = events.filter((event) => event.kind === 'turn.settled');
    const checkpoints = events.filter(
      (event) => event.kind === 'checkpoint.committed',
    );
    expect(settled).toHaveLength(1);
    expect(checkpoints).toHaveLength(2);
    expect(settled[0].sequence + 1).toBe(checkpoints[1].sequence);
    expect(checkpoints[1].payload['boundary']).toBe(
      HARNESS_TURN_COMPLETE_BOUNDARY,
    );
    expect(checkpoints[1].payload['previousCheckpointId']).toBe(firstId);
    expect(checkpoints[1].payload['coveredSequence']).toBe(coveredBefore);
    expect(harness.authority.latestCheckpoint?.boundary).toBe(
      HARNESS_TURN_COMPLETE_BOUNDARY,
    );
    expect(
      parseHarnessCheckpointV1((await harness.authority.readCheckpointState())!)
        .continuation.phase,
    ).toBe('before_model');
    await expect(
      harness.authority.harnessRunAuthorization(),
    ).resolves.toMatchObject({ status: 'runnable' });
    expect(await harness.sink.project()).toEqual([]);
    await harness.close();
  });

  // 【補足】v1 形式でない不透明（opaque）なチェックポイントしか無い場合、ターン確定でそれを勝手に
  // 置き換えず、状態は 'blocked'（理由 opaque_state）のまま、turn.settled だけがコミットされることを確認する。
  it('does not replace an opaque checkpoint when a turn settles', async () => {
    const harness = await createHarness();
    await harness.authority.commitCheckpoint(
      {
        operation: 'commitCheckpoint',
        commandId: 'cmd-ckpt-opaque',
        sessionKey,
        contentDigest: DIGEST,
      },
      { state: Buffer.from('first', 'utf8'), boundary: null },
      { class: 'harness', activation: { activationId: 'act-1', epoch: 1 } },
    );
    await harness.sink.write(
      record({
        uuid: 'rec-turn-opaque',
        type: 'system',
        subtype: 'turn_result',
        systemPayload: {
          promptId: 'turn-1',
          state: 'completed',
          stopReason: 'end_turn',
        },
      } as Partial<ChatRecord>),
    );

    expect(harness.authority.latestCheckpoint?.boundary).toBeNull();
    expect(await harness.authority.readCheckpointState()).toEqual(
      Buffer.from('first', 'utf8'),
    );
    await expect(
      harness.authority.harnessRunAuthorization(),
    ).resolves.toMatchObject({
      status: 'blocked',
      reason: 'opaque_state',
    });
    expect(
      harness.authority
        .readEvents()
        .filter((event) => event.kind === 'turn.settled'),
    ).toHaveLength(1);
    await harness.close();
  });

  // 【補足】goal_state 記録は goal_state ドメインレコード（revision 1、本体に記録全体）としてコミットされ、
  // メッセージ射影には現れないことを確認する。
  it('commits a goal snapshot as the goal domain record', async () => {
    const harness = await createHarness();
    const goal = record({
      uuid: 'rec-goal-1',
      type: 'system',
      subtype: 'goal_state',
      systemPayload: {
        v: 2,
        cause: 'create',
        snapshot: { activity: 'idle' },
      },
    } as unknown as Partial<ChatRecord>);
    await harness.sink.write(goal);

    const committed = harness.authority
      .readEvents()
      .filter((event) => event.kind === 'domain.committed');
    expect(committed).toHaveLength(1);
    expect(committed[0].payload['domain']).toBe('goal_state');

    // The whole record is the body, so goal recovery reads what was written,
    // and the goal stays out of the message channel.
    //
    // 日本語
    // 記録全体が本体なので、ゴールの復元処理は書かれた内容をそのまま読める。
    // また、ゴールはメッセージチャネルに入らない。
    const body = JSON.parse(
      (
        await harness.store.read(
          committed[0].payload[
            'recordRef'
          ] as unknown as ManagedSessionDurableRef,
        )
      ).toString('utf8'),
    ) as { record: unknown; revision: number };
    expect(body.record).toEqual(goal);
    expect(body.revision).toBe(1);
    expect(await harness.sink.project()).toEqual([]);
    await harness.close();
  });

  // 【補足】subtype 付きのユーザーメッセージ（goal_runtime）は、subtype を保ったままメッセージチャネルで運ばれることを確認する。
  it('carries a subtyped user message on the message channel', async () => {
    const harness = await createHarness();
    const runtimeMessage = record({
      uuid: 'rec-goal-runtime-1',
      subtype: 'goal_runtime',
      message: { role: 'user', parts: [{ text: 'continue the goal' }] },
    } as Partial<ChatRecord>);
    await harness.sink.write(runtimeMessage);

    // The subtype survives the round trip, which is why it can ride here.
    // subtype は往復しても失われない。だからこの経路に載せられる。
    expect(await harness.sink.project()).toEqual([runtimeMessage]);
    await harness.close();
  });

  // 【補足】file_history_snapshot は file_history ドメインにコミットされ、close 後のコールド読み取り
  // （readManagedSessionRecords）で元の記録として復元されることを確認する。
  it('round-trips a file-history snapshot through the file_history domain', async () => {
    const harness = await createHarness();
    const snapshot = record({
      uuid: 'rec-history-1',
      type: 'system',
      subtype: 'file_history_snapshot',
      systemPayload: { snapshots: [] },
    } as Partial<ChatRecord>);
    await harness.sink.write(snapshot);

    const committed = harness.authority
      .readEvents()
      .filter((event) => event.kind === 'domain.committed');
    expect(committed).toHaveLength(1);
    expect(committed[0].payload['domain']).toBe('file_history');
    await harness.close();

    await expect(
      readManagedSessionRecords({
        transcriptPath: harness.transcriptPath,
        runtimeBaseDir: harness.runtimeBaseDir,
        sessionKey,
      }),
    ).resolves.toEqual([snapshot]);
  });

  // 【補足】session_source（セッションの作成元）は session_source ドメインにコミットされ、コールド読み取りで復元されることを確認する。
  it('round-trips a session source through the session_source domain', async () => {
    const harness = await createHarness();
    const source = record({
      uuid: 'rec-source-1',
      type: 'system',
      subtype: 'session_source',
      systemPayload: { sourceType: 'web' },
    } as Partial<ChatRecord>);
    await harness.sink.write(source);

    const committed = harness.authority
      .readEvents()
      .filter((event) => event.kind === 'domain.committed');
    expect(committed).toHaveLength(1);
    expect(committed[0].payload['domain']).toBe('session_source');
    await harness.close();

    await expect(
      readManagedSessionRecords({
        transcriptPath: harness.transcriptPath,
        runtimeBaseDir: harness.runtimeBaseDir,
        sessionKey,
      }),
    ).resolves.toEqual([source]);
  });

  // 【補足】運搬対象の system 記録（slash_command / at_command / ui_telemetry / attribution_snapshot）が
  // ドメインレコードではなく message.committed イベント 1 件として書かれ、コールド読み取りで復元されることを確認する。
  it.each([
    ['slash_command', { command: 'about' }],
    ['at_command', { path: 'README.md' }],
    ['ui_telemetry', { uiEvent: { event: 'turn_complete' } }],
    ['attribution_snapshot', { snapshot: { human: 1, assistant: 2 } }],
  ] as const)(
    'round-trips a carried %s record through the message channel',
    async (subtype, systemPayload) => {
      const harness = await createHarness();
      const carried = record({
        type: 'system',
        subtype,
        systemPayload,
      } as unknown as Partial<ChatRecord>);
      await harness.sink.write(carried);
      // The name names the channel: a carried subtype lands as one
      // message.committed event and no domain record, or the live
      // projection silently drops it.
      //
      // 日本語
      // テスト名が経路を示している: 運搬される subtype は message.committed イベント 1 件として入り、
      // ドメインレコードにはならない。そうでないとライブ射影が黙ってそれを落としてしまう。
      const events = harness.authority.readEvents();
      expect(
        events.filter((event) => event.kind === 'message.committed'),
      ).toHaveLength(1);
      expect(
        events.filter((event) => event.kind === 'domain.committed'),
      ).toHaveLength(0);
      await harness.close();

      await expect(
        readManagedSessionRecords({
          transcriptPath: harness.transcriptPath,
          runtimeBaseDir: harness.runtimeBaseDir,
          sessionKey,
        }),
      ).resolves.toEqual([carried]);
    },
  );

  // 【補足】Code Mode のツール結果（provenance や goalContext などの付加情報付き）が、メッセージチャネルで
  // 欠けることなく元のまま射影されることを確認する（元のツール実行の事実を保存するため）。
  it('preserves original Code Mode facts on the message channel', async () => {
    const harness = await createHarness();
    const fact = record({
      uuid: 'rec-code-mode-result',
      type: 'tool_result',
      subtype: 'code_mode_tool_result',
      provenance: 'tool_result',
      goalContext: { goalId: 'goal-1', revision: 1, turnId: 'turn-1' },
      message: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'exec-1:code:1',
              name: 'read_file',
              response: { output: 'ORIGINAL_FILE_FACT' },
            },
          },
        ],
      },
    });
    await harness.sink.write(fact);
    expect(await harness.sink.project()).toEqual([fact]);
    await harness.close();
  });

  // 【補足】対応付けの無い記録（rewind）はトランスクリプトへ直接追記するフォールバックをせず、
  // ManagedSessionUnmappedRecordError（メッセージに 'no mapping yet' と subtype を含む）で拒否し、
  // ファイルが一切変化しないことを確認する。
  it('refuses an unmapped record instead of appending it directly', async () => {
    const harness = await createHarness();
    const before = await fs.readFile(harness.transcriptPath, 'utf8');
    // rewind is genuinely unmapped; a payload-less mapped subtype would
    // refuse for a different reason (its shape check, not the mapping).
    //
    // 日本語
    // rewind は本当に対応付けがない。ペイロードの無い対応付け済み subtype だと、
    // 別の理由（対応付けではなく形のチェック）で拒否されてしまう。
    await expect(
      harness.sink.write(record({ type: 'system', subtype: 'rewind' })),
    ).rejects.toThrow(ManagedSessionUnmappedRecordError);
    await expect(
      harness.sink.write(record({ type: 'system', subtype: 'rewind' })),
    ).rejects.toThrow(/no mapping yet.*rewind/);

    // A silent fallback would put content in the transcript that the
    // authoritative log does not account for.
    //
    // 日本語
    // 黙ってフォールバックすると、権威ログが把握していない内容がトランスクリプトに入ってしまう。
    expect(await fs.readFile(harness.transcriptPath, 'utf8')).toBe(before);
    await harness.close();
  });
});
