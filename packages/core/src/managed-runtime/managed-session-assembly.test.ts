/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import type { ChatRecord } from '../services/chatRecordingService.js';
import { SessionWriterLease } from '../services/session-writer-lease.js';
import {
  ManagedSessionAlreadyExistsError,
  ManagedSessionConflictError,
  ManagedSessionNotFoundError,
} from './managed-session-authority.js';
import {
  ManagedSessionCloseError,
  openManagedSession,
  type ManagedSession,
} from './managed-session-assembly.js';
import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import { readManagedSessionTitleInfoSync } from '../utils/sessionStorageUtils.js';
import { ManagedSessionAppendUnsettledError } from './managed-session-records.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import {
  ManagedSessionCommitRejectedError,
  type ManagedSessionJournalStore,
  type ManagedSessionResourceStore,
} from './managed-session-storage.js';

// 【補足】このファイルの役割: managed-session-assembly.ts の openManagedSession()（Managed セッションを
// ジャーナル・リソースストア・sink・アクティベーションとして組み立てて開く処理）の統合テスト。
// 主な検証内容:
// - 1 ターン分のレコード書き込み → turn.settled → 再オープンで同じ履歴とタイトルが読めること
// - クローズ時の writer 封印（seal）とアクティベーション解放、その失敗時のエラー集約
// - アクティベーションのリース更新ループ（リース期間の 1/3 ごと）の停止条件・再試行条件
// - 封印済みロックのコミット証明（commit proof）による引き継ぎ（takeover）と改ざん検出
// - 外部から渡された writer リース（adopted lease）の所有権を侵さないこと
// - アクティベーションの置き換えとそのレコードへの反映
// 本番では packages/core/src/config/config.ts や packages/cli/src/serve/hosted-harness-session/session-open.ts から呼ばれる。

// 【補足】全テスト共通のセッション ID / キー。afterEach で偽タイマーとモックを戻し、一時ディレクトリを削除する。
const sessionId = '550e8400-e29b-41d4-a716-446655440000';
const sessionKey = { tenantId: 't1', workspaceId: 'w1', sessionId };
const temporaryDirectories = new Set<string>();

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

interface Workspace {
  runtimeBaseDir: string;
  projectRoot: string;
  transcriptPath: string;
}

// 【補足】一時ディレクトリにプロジェクトルートとランタイムディレクトリを作り、Storage が決める
// プロジェクト用ディレクトリ配下の chats/<sessionId>.jsonl をトランスクリプトのパスとして用意する。
async function createWorkspace(): Promise<Workspace> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-managed-asm-'));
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
  return { runtimeBaseDir, projectRoot, transcriptPath };
}

// 【補足】テスト用に openManagedSession を呼ぶヘルパー。
// - create !== false なら新規作成パラメータ（定義・ルートスナップショットの参照）を付ける（既存なら単に開く）
// - lease / journalStore / resourceStore / requireNew は指定されたときだけ渡す
//   （`...(cond ? {} : { key: value })` は条件付きでプロパティを足すスプレッドのイディオム）
async function open(
  workspace: Workspace,
  options: {
    create?: boolean;
    lease?: SessionWriterLease;
    journalStore?: ManagedSessionJournalStore;
    resourceStore?: ManagedSessionResourceStore;
    requireNew?: boolean;
  } = {},
): Promise<ManagedSession> {
  const roots = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: workspace.runtimeBaseDir,
    sessionKey,
  });
  return openManagedSession({
    runtimeBaseDir: workspace.runtimeBaseDir,
    sessionId,
    transcriptPath: workspace.transcriptPath,
    sessionKey,
    cwd: workspace.projectRoot,
    version: 'test',
    workerId: 'worker-1',
    activationLeaseDurationMs: 60_000,
    ...(options.lease === undefined ? {} : { lease: options.lease }),
    ...(options.journalStore === undefined
      ? {}
      : { journalStore: options.journalStore }),
    ...(options.resourceStore === undefined
      ? {}
      : { resourceStore: options.resourceStore }),
    ...(options.requireNew === true ? { requireNew: true } : {}),
    ...(options.create === false
      ? {}
      : {
          create: {
            definitionRef: await roots.publish(
              'managed-session-definition',
              Buffer.from('{}'),
            ),
            rootSnapshotRef: await roots.publish(
              'managed-session-root-snapshot',
              Buffer.from('{}'),
            ),
            createdBy: 'daemon',
          },
        }),
  });
}

// 【補足】既定値付きのチャットレコード（ChatRecord）を作るヘルパー。overrides で一部を上書きする。
function record(overrides: Partial<ChatRecord>): ChatRecord {
  return {
    uuid: 'rec-1',
    parentUuid: null,
    sessionId,
    timestamp: '2026-09-01T10:00:00.000Z',
    type: 'user',
    cwd: '/workspace',
    version: 'test',
    ...overrides,
  } as ChatRecord;
}

describe('managed session assembly', () => {
  // 【補足】prepareOwnershipRelease()（所有権の引き渡し準備）は、アクティベーションを released にして
  // コミット証明を返すが、writer は封印せず、turn.settled などの業務的な終了イベントも書かないことを検証する。
  // 2 回目の呼び出しは何も追記せず同じ証明を返す（冪等）。
  it('prepares an ownership release without sealing or business close events', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const before = session.authority.committedSequence;
    const proof = await session.prepareOwnershipRelease();
    expect(session.authority.currentActivation?.phase).toBe('released');
    expect(session.authority.writerSealed).toBe(false);
    expect(proof).toEqual(session.authority.commitProof);
    expect(proof.lastCommitSequence).toBeGreaterThan(before);
    expect(
      session.authority
        .eventsInSequenceRange(1, proof.lastCommitSequence)
        .filter((event) =>
          ['turn.settled', 'domain.committed'].includes(event.kind),
        ),
    ).toEqual([]);
    const prepared = session.authority.committedSequence;
    await expect(session.prepareOwnershipRelease()).resolves.toEqual(proof);
    expect(session.authority.committedSequence).toBe(prepared);
    await session.close({ releaseActivation: false });
  });
  // 【補足】ジャーナルストアとリソースストアを外部から注入して開けること（ホスト型では HTTP ストア等に差し替えるため）。
  it('accepts injected journal and resource stores', async () => {
    const workspace = await createWorkspace();
    const journalStore = new LocalJsonlManagedSessionJournalStore({
      runtimeBaseDir: workspace.runtimeBaseDir,
      sessionId,
      transcriptPath: workspace.transcriptPath,
    });
    const resourceStore = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: workspace.runtimeBaseDir,
      sessionKey,
    });

    const session = await open(workspace, { journalStore, resourceStore });
    await session.sink.write(record({ uuid: 'rec-user-injected' }));

    expect(await session.sink.project()).toHaveLength(1);
    await session.close();
  });

  // 【補足】1 ターン全体（ユーザー入力 → アシスタント応答 → タイトル → turn_result）を流し、
  // turn.settled が 1 件 completed で記録されること、sink.project() で会話レコードだけが復元されること、
  // 再オープン後も同じ履歴が読め、タイトルはメタデータレコード経由でセッション一覧に反映されることを検証する。
  it('carries one whole turn from input to terminal state', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);

    // Opening installed the activation, so every record names it as its harness
    // without the caller arranging anything.
    //
    // 日本語
    // オープン時にアクティベーションがインストールされるので、呼び出し側が何もしなくても
    // すべてのレコードがそのアクティベーションを自分の Harness として名指しする。
    expect(session.activation.epoch).toBe(1);
    const installed = session.authority
      .readEvents()
      .filter((event) => event.kind === 'activation.changed');
    expect(installed).toHaveLength(1);
    expect(installed[0].payload['workerId']).toBe('worker-1');
    expect(installed[0].payload['phase']).toBe('active');

    const userRecord = record({
      uuid: 'rec-user-1',
      message: { role: 'user', parts: [{ text: 'summarise the docs' }] },
    });
    await session.sink.write(userRecord);

    const assistantRecord = record({
      uuid: 'rec-assistant-1',
      parentUuid: 'rec-user-1',
      type: 'assistant',
      model: 'qwen3-coder-plus',
      message: { role: 'model', parts: [{ text: 'Here it is.' }] },
    });
    await session.sink.write(assistantRecord);

    await session.sink.write(
      record({
        uuid: 'rec-title-1',
        type: 'system',
        subtype: 'custom_title',
        systemPayload: { customTitle: 'Doc summary', titleSource: 'auto' },
      }),
    );

    await session.sink.write(
      record({
        uuid: 'rec-turn-1',
        type: 'system',
        subtype: 'turn_result',
        systemPayload: {
          promptId: 'turn-1',
          state: 'completed',
          stopReason: 'end_turn',
          endedAt: Date.parse('2026-09-01T10:00:10.000Z'),
        },
      }),
    );

    const settled = session.authority
      .readEvents()
      .filter((event) => event.kind === 'turn.settled');
    expect(settled).toHaveLength(1);
    expect(settled[0].payload['outcome']).toBe('completed');

    expect(await session.sink.project()).toEqual([userRecord, assistantRecord]);
    await session.close();

    // Reopening reads the same history back, and the title reaches the session
    // directory through the metadata record rather than the message channel.
    //
    // 日本語
    // 再オープンすると同じ履歴が読み戻され、タイトルはメッセージ経路ではなく
    // メタデータレコードを通じてセッションディレクトリに届く。
    const reopened = await open(workspace, { create: false });
    expect(await reopened.sink.project()).toEqual([
      userRecord,
      assistantRecord,
    ]);
    expect(
      readManagedSessionTitleInfoSync(
        workspace.transcriptPath,
        workspace.runtimeBaseDir,
      ),
    ).toEqual({ title: 'Doc summary', source: 'auto' });
    await reopened.close();
  });

  // 【補足】クローズ後はアクティベーションが released になり、writer ロックは「封印済み」の障壁として残るため、
  // 新たな SessionWriterLease.acquire は失敗することを検証する（封印を無視した上書きを防ぐ）。
  it('leaves the sealed barrier in place after closing', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    await session.sink.write(record({ uuid: 'rec-user-1' }));
    await session.close();
    expect(session.authority.currentActivation?.phase).toBe('released');

    await expect(
      SessionWriterLease.acquire({
        runtimeBaseDir: workspace.runtimeBaseDir,
        sessionId,
        transcriptPath: workspace.transcriptPath,
      }),
    ).rejects.toThrow();
  });

  // Regression for issue #13182 finding 6a: a writer left unsealed because
  // releasing the activation failed could neither resume nor be taken over.
  //
  // 日本語
  // issue #13182 の指摘 6a の回帰テスト: アクティベーション解放の失敗で封印されずに残った writer は、
  // 再開も引き継ぎもできなくなっていた。
  // 【補足】そのため解放が失敗しても封印（authority.close）は必ず試みることを検証する。
  it('still attempts to seal the writer when releasing the activation fails', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const sealAttempted = vi.spyOn(session.authority, 'close');
    vi.spyOn(session.authority, 'releaseActivation').mockRejectedValue(
      new Error('activation store unavailable'),
    );

    await expect(session.close()).rejects.toThrow(
      'activation store unavailable',
    );
    expect(sealAttempted).toHaveBeenCalled();
  });

  // 【補足】解放と封印の両方が失敗した場合、両方のエラーを持つ ManagedSessionCloseError（AggregateError の
  // サブクラス）で失敗し、sealError / releaseError で個別に参照でき、封印エラーの cause も保たれることを検証する。
  it('rejects with both failures when the seal fails too', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const releaseError = new Error('activation store unavailable');
    vi.spyOn(session.authority, 'releaseActivation').mockRejectedValue(
      releaseError,
    );
    // The seal's own failures usually carry a cause; it must survive.
    // 封印自体の失敗は通常 cause（原因）を持つので、それが失われてはならない。
    const sealCause = new Error('ENOSPC: no space left on device');
    const sealError = new Error('journal seal failed', { cause: sealCause });
    vi.spyOn(session.authority, 'close').mockRejectedValue(sealError);

    const failure = await session.close().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ManagedSessionCloseError);
    expect(failure).toBeInstanceOf(AggregateError);
    // A caller classifies a close failure on what the seal reported.
    // 呼び出し側は、封印が報告した内容でクローズ失敗を分類する。
    expect((failure as ManagedSessionCloseError).sealError).toBe(sealError);
    expect((failure as ManagedSessionCloseError).releaseError).toBe(
      releaseError,
    );
    expect((failure as AggregateError).errors).toEqual([
      sealError,
      releaseError,
    ]);
    expect((failure as AggregateError).message).toContain(
      'journal seal failed',
    );
    expect((failure as AggregateError).message).toContain(
      'activation store unavailable',
    );
    expect(sealError.cause).toBe(sealCause);
  });

  // The lease memoizes a seal rejection and hands the same instance to
  // every later seal, so a close must never annotate it: a later close whose
  // release succeeded would otherwise report the earlier one's failure.
  //
  // 日本語
  // リースは封印の失敗をメモ化（memoize）し、以後のすべての封印に同じインスタンスを返す。
  // そのためクローズ処理がそのエラーに情報を書き足してはならない。書き足すと、解放に成功した
  // 後のクローズが、前回のクローズの失敗を報告してしまう。
  // 【補足】2 回目のクローズは封印エラーそのもの（cause 未設定のまま）で失敗することを確認する。
  it('leaves a memoized seal rejection untouched for a later close', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    vi.spyOn(session.authority, 'releaseActivation')
      .mockRejectedValueOnce(new Error('activation store unavailable'))
      .mockResolvedValue(undefined);
    const sealError = new Error('journal seal failed');
    vi.spyOn(session.authority, 'close').mockRejectedValue(sealError);

    await expect(session.close()).rejects.toBeInstanceOf(
      ManagedSessionCloseError,
    );
    const second = await session.close().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(second).toBe(sealError);
    expect(sealError.cause).toBeUndefined();
  });

  // 【補足】外部からフェンスされた writer を releaseActivation: false でクローズする場合、更新ループを止め、
  // アクティベーション解放を追記せずに（トランスクリプトもコミット証明も不変のまま）ロックファイルだけを
  // 封印状態にすることを検証する。vi.useFakeTimers で setInterval だけを偽物にし、時間を手動で進める。
  it('stops renewal and seals an externally fenced writer without appending activation release', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const committed = session.authority.commitProof;
    const transcript = await fs.readFile(workspace.transcriptPath, 'utf8');
    let finishRenewal!: () => void;
    const pendingRenewal = new Promise<void>((resolve) => {
      finishRenewal = resolve;
    });
    const renew = vi
      .spyOn(session.authority, 'renewActivation')
      .mockImplementation(async () => {
        await pendingRenewal;
        return undefined;
      });
    const release = vi
      .spyOn(session.authority, 'releaseActivation')
      .mockRejectedValue(new Error('journal appends are fenced'));

    try {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(renew).toHaveBeenCalledTimes(1);
      await session.close({ releaseActivation: false });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(renew).toHaveBeenCalledTimes(1);
      expect(release).not.toHaveBeenCalled();
      expect(await fs.readFile(workspace.transcriptPath, 'utf8')).toBe(
        transcript,
      );
      expect(session.authority.commitProof).toEqual(committed);
      expect(session.authority.currentActivation?.phase).toBe('active');
      const lockPath = path.join(
        workspace.runtimeBaseDir,
        'tmp',
        'session-writer-locks',
        `${encodeURIComponent(sessionId)}.lock`,
      );
      expect(JSON.parse(await fs.readFile(lockPath, 'utf8'))).toMatchObject({
        state: 'sealed',
        last_commit_sequence: committed.lastCommitSequence,
        committed_prefix_hash: committed.committedPrefixHash,
      });
    } finally {
      finishRenewal();
    }
  });

  // 【補足】stopRenewal() は実行中の更新が終わるまで待ってから解決し、以後は新しい更新を予定しないこと。
  // 2 回目の stopRenewal() もすぐに解決する。
  it('stopRenewal awaits the in-flight renewal and ends the loop', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const workspace = await createWorkspace();
    const session = await open(workspace);
    let finishRenewal!: () => void;
    const pendingRenewal = new Promise<void>((resolve) => {
      finishRenewal = resolve;
    });
    const renew = vi
      .spyOn(session.authority, 'renewActivation')
      .mockImplementation(async () => {
        await pendingRenewal;
        return undefined;
      });
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(renew).toHaveBeenCalledTimes(1);
      let settled = false;
      const stopped = session.stopRenewal().then(() => {
        settled = true;
      });
      // The stop waits for the renewal already in flight instead of
      // returning while it can still append, and schedules no new one.
      //
      // 日本語
      // 停止処理は、まだ追記しうる実行中の更新があるうちに戻るのではなく、その完了を待つ。
      // また新しい更新は予定しない。
      await vi.advanceTimersByTimeAsync(60_000);
      expect(settled).toBe(false);
      expect(renew).toHaveBeenCalledTimes(1);
      finishRenewal();
      await stopped;
      expect(settled).toBe(true);
      await expect(session.stopRenewal()).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(renew).toHaveBeenCalledTimes(1);
    } finally {
      finishRenewal();
      renew.mockRestore();
      await session.close();
    }
  });

  // 【補足】回復不能な失敗が 3 回連続したら更新ループを停止すること（MAX_RENEWAL_FAILURES = 3）。
  // リース 60 秒なので更新間隔は 20 秒。20 秒で 1 回目、60 秒で 3 回目、その後は呼ばれない。
  it('stops renewal after three consecutive failures', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const renew = vi
      .spyOn(session.authority, 'renewActivation')
      .mockRejectedValue(new Error('append failed'));
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(renew).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(renew).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(renew).toHaveBeenCalledTimes(3);
    } finally {
      renew.mockRestore();
      await session.close();
    }
  });

  // 【補足】結果不明の追記（AppendUnsettled）は回復可能な拒否として失敗回数に数えず、3 回続いても更新を続けること。
  it('keeps renewing through unsettled appends until the store recovers', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const unsettled = new ManagedSessionAppendUnsettledError(
      new Error('store unavailable'),
    );
    const renew = vi
      .spyOn(session.authority, 'renewActivation')
      .mockRejectedValueOnce(unsettled)
      .mockRejectedValueOnce(unsettled)
      .mockRejectedValueOnce(unsettled)
      .mockResolvedValue(undefined);
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(renew).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(renew).toHaveBeenCalledTimes(4);
    } finally {
      renew.mockRestore();
      await session.close();
    }
  });

  // 【補足】ロールバック可能なコミット拒否（CommitRejected）も同様に回復可能として扱い、更新を続けること。
  it('keeps renewing through rollbackable commit rejections', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const rejected = new ManagedSessionCommitRejectedError(
      new Error('workspace_unavailable'),
    );
    const renew = vi
      .spyOn(session.authority, 'renewActivation')
      .mockRejectedValueOnce(rejected)
      .mockRejectedValueOnce(rejected)
      .mockRejectedValueOnce(rejected)
      .mockResolvedValue(undefined);
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(renew).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(renew).toHaveBeenCalledTimes(4);
    } finally {
      renew.mockRestore();
      await session.close();
    }
  });

  // 【補足】通常の失敗の間に回復可能な拒否が挟まると失敗カウントがリセットされるため、
  // 通常の失敗が通算 3 回あっても停止せず、6 回目の更新まで呼ばれることを検証する。
  it('does not carry counted failures across deferred appends', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const unsettled = new ManagedSessionAppendUnsettledError(
      new Error('store unavailable'),
    );
    const renew = vi
      .spyOn(session.authority, 'renewActivation')
      .mockRejectedValueOnce(new Error('append failed'))
      .mockRejectedValueOnce(unsettled)
      .mockRejectedValueOnce(new Error('append failed'))
      .mockRejectedValueOnce(unsettled)
      .mockRejectedValueOnce(new Error('append failed'))
      .mockResolvedValue(undefined);
    try {
      await vi.advanceTimersByTimeAsync(120_000);
      expect(renew).toHaveBeenCalledTimes(6);
    } finally {
      renew.mockRestore();
      await session.close();
    }
  });

  // 【補足】間に成功を挟めば失敗カウントがリセットされ、「連続」した失敗だけが上限に数えられること。
  it('counts only consecutive failures against the cap', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const renew = vi
      .spyOn(session.authority, 'renewActivation')
      .mockRejectedValueOnce(new Error('append failed'))
      .mockRejectedValueOnce(new Error('append failed'))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('append failed'))
      .mockRejectedValueOnce(new Error('append failed'))
      .mockResolvedValue(undefined);
    try {
      await vi.advanceTimersByTimeAsync(100_000);
      expect(renew).toHaveBeenCalledTimes(5);
    } finally {
      renew.mockRestore();
      await session.close();
    }
  });

  // 【補足】writer が追記を受け付けなくなった（writesStopped=true）ら、失敗が 1 回でも即座に更新を停止すること。
  // vi.spyOn(obj, 'prop', 'get') はゲッター（getter）をモックする書き方。
  it('stops renewal as soon as the writer stops accepting appends', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const renew = vi
      .spyOn(session.authority, 'renewActivation')
      .mockRejectedValue(new Error('append failed'));
    const stopped = vi
      .spyOn(session.authority, 'writesStopped', 'get')
      .mockReturnValue(true);
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(renew).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(renew).toHaveBeenCalledTimes(1);
    } finally {
      stopped.mockRestore();
      renew.mockRestore();
      await session.close();
    }
  });

  // 【補足】更新が終わらないまま次のティックが来ても、更新を積み重ねない（同時実行は 1 件まで）こと。
  // ストアが停滞している間にバックログが増えるのを防ぐ。
  it('does not stack activation renewals behind one in flight', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const workspace = await createWorkspace();
    const session = await open(workspace);
    let finishRenewal!: () => void;
    const pendingRenewal = new Promise<void>((resolve) => {
      finishRenewal = resolve;
    });
    const renew = vi
      .spyOn(session.authority, 'renewActivation')
      .mockImplementation(async () => {
        await pendingRenewal;
        return undefined;
      });
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(renew).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(renew).toHaveBeenCalledTimes(1);
    } finally {
      finishRenewal();
      await session.close().catch(() => undefined);
    }
  });

  // 【補足】クローズ時にロックファイルへ封印状態とコミット証明（最終コミット番号・コミット済み部分の SHA-256）を
  // 書き、再オープンではその証明を確認したうえで引き継ぎ（certified takeover）できることを検証する。
  it('seals with the commit proof and reopens through a certified takeover', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    await session.sink.write(record({ uuid: 'rec-user-1' }));
    await session.close();

    const lockPath = path.join(
      workspace.runtimeBaseDir,
      'tmp',
      'session-writer-locks',
      `${encodeURIComponent(sessionId)}.lock`,
    );
    const sealed = JSON.parse(await fs.readFile(lockPath, 'utf8'));
    expect(sealed).toMatchObject({
      schema_version: 3,
      state: 'sealed',
      format_version: 1,
    });
    expect(sealed.last_commit_sequence).toBeGreaterThan(0);
    expect(sealed.committed_prefix_hash).toMatch(/^[0-9a-f]{64}$/);

    const reopened = await open(workspace, { create: false });
    expect(await reopened.sink.project()).toHaveLength(1);
    await reopened.close();
  });

  // 【補足】ロックファイルのコミット証明を改ざんすると、再オープンが 'does not match the sealed writer proof' で拒否されること。
  it('refuses to advance a log whose sealed commit proof was tampered with', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    await session.sink.write(record({ uuid: 'rec-user-1' }));
    await session.close();

    // The commit proof is not covered by the transcript hash, so editing the
    // lock passes the takeover's byte proof and reaches the authority, which
    // must refuse instead of advancing from an unproven position.
    //
    // 日本語
    // コミット証明はトランスクリプトのハッシュの対象外なので、ロックを編集しても引き継ぎ時の
    // バイト列の証明は通過して authority に届く。authority は証明されていない位置から
    // ログを進めるのではなく、拒否しなければならない。
    const lockPath = path.join(
      workspace.runtimeBaseDir,
      'tmp',
      'session-writer-locks',
      `${encodeURIComponent(sessionId)}.lock`,
    );
    const sealed = JSON.parse(await fs.readFile(lockPath, 'utf8'));
    sealed.last_commit_sequence = sealed.last_commit_sequence + 1;
    await fs.writeFile(lockPath, JSON.stringify(sealed), { mode: 0o600 });

    await expect(open(workspace, { create: false })).rejects.toThrow(
      /does not match the sealed writer proof/,
    );
  });

  // 【補足】オープンに失敗したとき writer ロックを保持・封印したまま残さないこと（後から正常に開ける）。
  it('does not hold the writer when opening fails', async () => {
    const workspace = await createWorkspace();

    // No creation parameters and no existing header: opening cannot succeed.
    // 作成パラメータも既存のヘッダーも無いので、オープンは成功しえない。
    await expect(open(workspace, { create: false })).rejects.toBeInstanceOf(
      ManagedSessionNotFoundError,
    );

    // The writer was released rather than left held or sealed, so a fresh open
    // succeeds instead of colliding with an abandoned lock.
    //
    // 日本語
    // writer は保持や封印のまま残されずに解放されたので、新たなオープンは放置されたロックと
    // 衝突せずに成功する。
    const session = await open(workspace);
    expect(session.authority.committedSequence).toBe(1);
    await session.close();
  });

  // 【補足】requireNew: true（新規作成のみ許可）で既存セッションを開こうとすると ManagedSessionAlreadyExistsError になり、
  // 作成経路で既存ログを誤って再利用しないこと。通常の再オープンは引き続き可能。
  it('does not reopen an existing authority through a create path', async () => {
    const workspace = await createWorkspace();
    const created = await open(workspace);
    await created.close();

    await expect(open(workspace, { requireNew: true })).rejects.toBeInstanceOf(
      ManagedSessionAlreadyExistsError,
    );

    const restored = await open(workspace, { create: false });
    await restored.close();
  });

  // 【補足】呼び出し元が取得したリース（adopted lease）を渡して開いた場合、セッションのクローズはそのリースを
  // 解放しない（所有者が続けて使うため）。封印するかは所有者の判断であることを検証する。
  it('leaves an adopted writer to its owner', async () => {
    const workspace = await createWorkspace();
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: workspace.runtimeBaseDir,
      sessionId,
      transcriptPath: workspace.transcriptPath,
    });
    const session = await open(workspace, { lease });
    await session.sink.write(record({ uuid: 'rec-user-1' }));
    await session.close();

    // Closing the session must not end a lease it never acquired: the owner is
    // still writing through it after this point.
    //
    // 日本語
    // セッションのクローズは、自分が取得していないリースを終わらせてはならない。
    // この後も所有者はそのリースを通して書き込みを続ける。
    expect(lease.isReleased).toBe(false);

    // The barrier arrives when the owner seals, which is the owner's decision
    // to make -- releasing instead would leave the Managed log unguarded.
    //
    // 日本語
    // 障壁（barrier）は所有者が封印したときに置かれ、それは所有者が決めること。
    // 代わりに解放してしまうと、Managed ログが無防備なまま残る。
    await lease.sealForHandoff();
    await expect(
      SessionWriterLease.acquire({
        runtimeBaseDir: workspace.runtimeBaseDir,
        sessionId,
        transcriptPath: workspace.transcriptPath,
      }),
    ).rejects.toThrow();
  });

  // 【補足】渡されたリースでのオープンが失敗しても、リースは解放されず、所有者は同じリースで再試行できること。
  it('leaves an adopted writer intact when opening fails', async () => {
    const workspace = await createWorkspace();
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: workspace.runtimeBaseDir,
      sessionId,
      transcriptPath: workspace.transcriptPath,
    });

    await expect(open(workspace, { create: false, lease })).rejects.toThrow();
    expect(lease.isReleased).toBe(false);

    // Still the same writer, so the owner can retry through it.
    // 同じ writer のままなので、所有者はそれを通して再試行できる。
    const session = await open(workspace, { lease });
    await session.sink.write(record({ uuid: 'rec-user-1' }));
    expect(await session.sink.project()).toHaveLength(1);
    await session.close();
    await lease.sealForHandoff();
  });

  // 【補足】replaceActivation() でアクティベーションを置き換えると、以後のレコード（message.committed）の
  // subject が新しいアクティベーション ID を指すことを検証する。
  it('names a replacement activation on later records', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const first = session.activation.activationId;
    await session.sink.write(record({ uuid: 'rec-user-1' }));

    const replaced = await session.replaceActivation();
    expect(replaced.activationId).not.toBe(first);
    expect(session.activation.activationId).toBe(replaced.activationId);

    await session.sink.write(record({ uuid: 'rec-user-2' }));
    const messages = session.authority
      .readEvents()
      .filter((event) => event.kind === 'message.committed');
    expect(messages).toHaveLength(2);
    expect(messages[0]?.subject).toMatchObject({
      type: 'activation',
      activationId: first,
    });
    expect(messages[1]?.subject).toMatchObject({
      type: 'activation',
      activationId: replaced.activationId,
    });
    await session.close();
  });

  // 【補足】一度インストールされた ID（'named-1'）を後継として再指定すると衝突エラーになり、
  // 何も追記されず、現在のアクティベーションがそのまま active で残ることを検証する。
  it('keeps the current activation when a named successor repeats an ID', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    await session.replaceActivation(undefined, 'named-1');
    const current = await session.replaceActivation();
    const committed = session.authority.committedSequence;

    await expect(
      session.replaceActivation(undefined, 'named-1'),
    ).rejects.toThrow(
      new ManagedSessionConflictError(
        'activation named-1 was already installed.',
      ),
    );
    expect(session.authority.committedSequence).toBe(committed);
    expect(session.activation).toEqual(current);
    expect(session.authority.currentActivation).toMatchObject({
      ...current,
      phase: 'active',
    });
    await session.close();
  });
});
