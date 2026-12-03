/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./managed-session-authority.ts の LocalManagedSessionAuthority
// （Managed Session の「意味上の権威」= ジャーナルを検証しながら書き込み・再構築するクラス）の
// 中核機能を、実ファイルの JSONL トランスクリプトと書き込みリース（SessionWriterLease）を使って
// 検証するテスト。describe ブロックごとの主題:
// - 基本: ヘッダー書き込み、入力受付、冪等な command id、コミットマーカーの連鎖、ページ読み
// - activation fences: Harness 実行権（activation）のエポックによるフェンシングと更新（renewal）の競合
// - log integrity / scan strictness: 壊れた・改ざんされたログを開かない（fail closed）
// - serialisation: 並行トランザクションの直列化
// - uncommitted tail recovery / first transaction recovery: クラッシュで残った未コミット末尾の回復
// - engine ownership / write barrier at rest: 旧形式（legacy）操作との排他、封印（seal）の引き継ぎ
// - checkpoints: Harness チェックポイントのコミット・復元・実行許可判定と、書き込み時の本体検証
// - assertManagedSessionRestoreBundle: 復元バンドルの組み合わせ検証
// ドメイン別のテスト（hook / team / extension 等）は managed-session-authority.*.test.ts に分かれている。

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertSessionExecutionEngine } from '../services/session-execution-engine.js';
import { readSessionTranscriptSnapshot } from '../services/session-transcript-reader.js';
import { SessionWriterLease } from '../services/session-writer-lease.js';
import { Storage } from '../config/storage.js';
import {
  LocalJsonlManagedSessionJournalHandle,
  LocalJsonlManagedSessionJournalStore,
} from './local-jsonl-managed-session-journal-store.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import {
  assertManagedSessionRestoreBundle,
  LocalManagedSessionAuthority,
  ManagedSessionConflictError,
  ManagedSessionUncommittedTailError,
  type ManagedSessionCommand,
  type ManagedSessionRestoreBundle,
} from './managed-session-authority.js';
import {
  createInitialHarnessCheckpoint,
  createNextTurnReadyHarnessCheckpoint,
  encodeHarnessCheckpointV1,
  HARNESS_TURN_COMPLETE_BOUNDARY,
  parseHarnessCheckpointV1,
} from './managed-harness-checkpoint.js';
import { readManagedSessionRecords } from './managed-session-message-projection.js';
import {
  ManagedSessionRecordError,
  MANAGED_SESSION_FORMAT_VERSION,
  type ManagedSessionDurableRef,
} from './managed-session-records.js';
import type { ManagedSessionJournalHandle } from './managed-session-storage.js';

// 【補足】DIGEST: テスト用の SHA-256 風ダイジェスト（16 進 64 桁）。実際の内容とは無関係なダミー。
// temporaryDirectories: 作成した一時ディレクトリ。afterEach でまとめて削除する。
const DIGEST = 'b'.repeat(64);
const temporaryDirectories = new Set<string>();

afterEach(async () => {
  for (const directory of temporaryDirectories) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

// 【補足】ダミーの永続リソース参照（DurableRef）を作る。多くのテストでは参照先の実体を
// 検証しない経路を通るので、kind だけ変えた固定値で足りる。
function ref(kind = 'managed-test'): ManagedSessionDurableRef {
  return {
    resourceId: 'res-1',
    kind,
    schemaVersion: 1,
    byteLength: 4,
    digest: DIGEST,
  };
}

interface Fixture {
  runtimeBaseDir: string;
  transcriptPath: string;
  sessionId: string;
}

// 【補足】一時ディレクトリにランタイム基準ディレクトリとプロジェクトを作り、実際のワークスペースと
// 同じ配置（<projectDir>/chats/<sessionId>.jsonl）のトランスクリプトパスを用意する。
async function createFixture(sessionId = 'managed-session'): Promise<Fixture> {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), 'qwen-managed-authority-'),
  );
  temporaryDirectories.add(root);
  const runtimeBaseDir = path.join(root, 'runtime');
  const projectRoot = path.join(root, 'project');
  await fs.mkdir(projectRoot, { recursive: true });
  await fs.mkdir(runtimeBaseDir, { recursive: true });
  /* Sealing records the transcript path relative to the runtime base
     directory, so the transcript has to live under it, as it does in a real
     workspace.

     日本語
     封印（sealing）はトランスクリプトのパスをランタイム基準ディレクトリからの相対パスで
     記録するため、実際のワークスペースと同じくトランスクリプトはその配下に置く必要がある。 */
  const transcriptPath = path.join(
    new Storage(projectRoot, runtimeBaseDir).getProjectDir(),
    'chats',
    `${sessionId}.jsonl`,
  );
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  return { runtimeBaseDir, transcriptPath, sessionId };
}

function sessionKeyFor(fixture: Fixture) {
  return {
    tenantId: 'tenant-1',
    workspaceId: 'workspace-1',
    sessionId: fixture.sessionId,
  };
}

interface OpenedAuthority {
  authority: LocalManagedSessionAuthority;
  release(): Promise<void>;
}

// 【補足】書き込みリース（SessionWriterLease、同時に 1 人だけが書けるようにするロック）を取得し、
// それを使うジャーナルストアで authority を開く。
// - create を省略/true: 空のトランスクリプトなら定義・ルートスナップショット参照付きで新規作成
// - create: false: 既存ログを読み直すだけ（コールドリオープン = プロセス再起動後の復元を模擬）
// open が失敗した場合はリースを解放してから例外を再送出する（ロックの取りこぼし防止）。
// 戻り値の release() でリースを解放する。
async function openAuthority(
  fixture: Fixture,
  options: { create?: boolean } = {},
): Promise<OpenedAuthority> {
  const lease = await SessionWriterLease.acquire({
    runtimeBaseDir: fixture.runtimeBaseDir,
    sessionId: fixture.sessionId,
    transcriptPath: fixture.transcriptPath,
  });
  try {
    const authority = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKeyFor(fixture),
      ),
      sessionKey: sessionKeyFor(fixture),
      cwd: '/workspace',
      version: 'test',
      ...(options.create === false
        ? {}
        : {
            create: {
              definitionRef: ref('managed-definition'),
              rootSnapshotRef: ref('managed-root'),
              createdBy: 'daemon',
            },
          }),
    });
    return { authority, release: () => lease.release() };
  } catch (error) {
    await lease.release().catch(() => undefined);
    throw error;
  }
}

// 【補足】authority へ渡すコマンド（操作名・冪等性キー commandId・対象 Session・内容ダイジェスト）。
// 同じ commandId + 同じ contentDigest の再送はリプレイ、内容が違えば衝突として扱われる。
// inputRequest は submitInput で受け付ける入力 1 件の標準形。
function inputCommand(
  fixture: Fixture,
  overrides: Partial<ManagedSessionCommand> = {},
): ManagedSessionCommand {
  return {
    operation: 'submitInput',
    commandId: 'cmd-1',
    sessionKey: sessionKeyFor(fixture),
    contentDigest: DIGEST,
    ...overrides,
  };
}

const inputRequest = {
  inputId: 'in-1',
  turnId: 'turn-1',
  source: 'web_shell',
  contentRef: ref(),
  deadline: null,
  admissionRef: ref(),
  wakeReason: 'input',
};

// 【補足】以下はトランスクリプトを直接読むヘルパー: readLines = 空行を除く生の行、
// readRecords = 各行の JSON、readBodies = managedSession プロパティ（Managed Session の
// ヘッダー/イベント/コミットマーカー本体）だけを抽出したもの、indexOfSubtype = 指定 subtype の
// 最初の行番号、rewrite = 行配列でファイルを上書き（改ざん・破損の模擬に使う）。
async function readLines(fixture: Fixture): Promise<string[]> {
  const text = await fs.readFile(fixture.transcriptPath, 'utf8');
  return text.split('\n').filter((line) => line !== '');
}

async function readRecords(
  fixture: Fixture,
): Promise<Array<Record<string, unknown>>> {
  const lines = await readLines(fixture);
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function readBodies(
  fixture: Fixture,
): Promise<Array<Record<string, unknown>>> {
  const records = await readRecords(fixture);
  return records
    .filter((record) => record['managedSession'] !== undefined)
    .map((record) => record['managedSession'] as Record<string, unknown>);
}

function indexOfSubtype(lines: string[], subtype: string): number {
  const index = lines.findIndex((line) =>
    line.includes(`"subtype":"${subtype}"`),
  );
  if (index < 0) throw new Error(`no ${subtype} record in the log`);
  return index;
}

async function rewrite(fixture: Fixture, lines: string[]): Promise<void> {
  await fs.writeFile(fixture.transcriptPath, `${lines.join('\n')}\n`, 'utf8');
}

describe('managed session authority', () => {
  // 【補足】新規作成時のログ構造を確認する: 実行エンジン記録 → ヘッダー → イベント 2 件
  // （input.accepted と wake.requested）→ コミットマーカー。Harness（モデル実行側）が
  // 動いていなくても入力は受け付けられ、sequence 1〜2 が 1 トランザクションでコミットされる。
  it('writes a header once and accepts input without a live harness', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    const receipt = await opened.authority.submitInput(
      inputCommand(fixture),
      inputRequest,
    );
    await opened.release();

    expect(receipt.firstSequence).toBe(1);
    expect(receipt.lastSequence).toBe(2);
    expect(receipt.committedSequence).toBe(2);
    expect(receipt.replayed).toBe(false);

    const records = await readRecords(fixture);
    expect(records.map((record) => record['subtype'])).toEqual([
      'session_execution_engine',
      'managed_session_header_v1',
      'managed_session_event_v1',
      'managed_session_event_v1',
      'managed_session_commit_v1',
    ]);
    expect(records.every((record) => record['type'] === 'system')).toBe(true);
    expect(
      records.every((record) => record['sessionId'] === fixture.sessionId),
    ).toBe(true);
  });

  // 【補足】入力受付と「起こしてほしい」意図（wake.requested）が同じコミットマーカー
  // （eventCount=2）にまとまること、最初のマーカーは直前マーカーのダイジェストが null であることを確認。
  // 別トランザクションだとクラッシュ時に「入力はあるのに誰も起こされない」状態になりうる。
  it('persists the input and the wake intent in one transaction', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    await opened.authority.submitInput(inputCommand(fixture), inputRequest);
    await opened.release();

    const bodies = await readBodies(fixture);
    expect(bodies[1]['kind']).toBe('input.accepted');
    expect(bodies[2]['kind']).toBe('wake.requested');
    expect(bodies[3]['eventCount']).toBe(2);
    expect(bodies[3]['firstSequence']).toBe(1);
    expect(bodies[3]['lastSequence']).toBe(2);
    expect(bodies[3]['previousCommitDigest']).toBeNull();
  });

  // 【補足】同じオブジェクトを a/b の両方から参照する構造を 28 段重ねると、オブジェクト数は少ないが
  // JSON 化すると 2^28 通りの経路に展開される（「共有参照による爆発」）。これを検証段階で
  // ManagedSessionRecordError として拒否し、ファイルに 1 バイトも書かないことを確認する。
  it('refuses a shared-reference expansion before any byte is written', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    await opened.authority.submitInput(inputCommand(fixture), inputRequest);

    let shared: Record<string, unknown> = { leaf: 1 };
    for (let level = 0; level < 28; level++) {
      shared = { a: shared, b: shared };
    }
    const before = (await fs.readFile(fixture.transcriptPath, 'utf8')).length;
    // 29 distinct objects holding ~2^28 paths: the expansion has to be
    // refused during validation, or commit() stringifies every path and
    // the rejection surfaces as tens of seconds of blocked event loop
    // plus an untyped RangeError instead.
    //
    // 日本語
    // 29 個の異なるオブジェクトが約 2^28 通りの経路を持つ: この展開は検証の段階で拒否しなければ
    // ならない。さもないと commit() がすべての経路を文字列化し、拒否が数十秒のイベントループ停止と
    // 型の無い RangeError という形で表面化してしまう。
    await expect(
      opened.authority.appendExecution(
        inputCommand(fixture, {
          operation: 'appendExecution',
          commandId: 'cmd-cancel-shared-dag',
        }),
        [
          {
            v: MANAGED_SESSION_FORMAT_VERSION,
            sequence: 3,
            eventId: 'evt-cancel-shared-dag',
            sessionKey: sessionKeyFor(fixture),
            kind: 'cancel.requested',
            occurredAt: 1,
            payload: {
              requestId: 'req-1',
              target: shared,
              reason: 'test',
              requestedBy: 'user',
            },
          },
        ],
        { class: 'trusted_entry' },
      ),
    ).rejects.toThrow(ManagedSessionRecordError);
    expect((await fs.readFile(fixture.transcriptPath, 'utf8')).length).toBe(
      before,
    );
    await opened.release();
  });

  // 【補足】一度閉じて create: false で開き直す（コールドリオープン）と、コミット済みのイベントが
  // 復元され、ヘッダーは重複して書かれない（1 行だけ）ことを確認する。
  it('reads the committed prefix back from a cold reopen', async () => {
    const fixture = await createFixture();
    const first = await openAuthority(fixture);
    await first.authority.submitInput(inputCommand(fixture), inputRequest);
    await first.release();

    const second = await openAuthority(fixture, { create: false });
    expect(second.authority.committedSequence).toBe(2);
    expect(second.authority.readEvents().map((event) => event.kind)).toEqual([
      'input.accepted',
      'wake.requested',
    ]);
    await second.release();

    const records = await readRecords(fixture);
    expect(
      records.filter(
        (record) => record['subtype'] === 'managed_session_header_v1',
      ),
    ).toHaveLength(1);
  });

  // 【補足】同じ commandId の再送は新しく書き込まず、最初の受領情報（transactionId 等）を
  // replayed: true で返す（冪等性）。ログ行数が 5 のまま増えないことで確認している。
  it('returns the original receipt for a repeated command id', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    const first = await opened.authority.submitInput(
      inputCommand(fixture),
      inputRequest,
    );
    const replay = await opened.authority.submitInput(
      inputCommand(fixture),
      inputRequest,
    );
    await opened.release();

    expect(replay.transactionId).toBe(first.transactionId);
    expect(replay.replayed).toBe(true);
    expect(replay.lastSequence).toBe(first.lastSequence);
    expect(await readLines(fixture)).toHaveLength(5);
  });

  // 【補足】冪等性がプロセス再起動をまたいでも保たれる（commandId の索引がログから再構築される）ことを確認。
  it('survives a repeated command id across a cold reopen', async () => {
    const fixture = await createFixture();
    const first = await openAuthority(fixture);
    const original = await first.authority.submitInput(
      inputCommand(fixture),
      inputRequest,
    );
    await first.release();

    const second = await openAuthority(fixture, { create: false });
    const replay = await second.authority.submitInput(
      inputCommand(fixture),
      inputRequest,
    );
    await second.release();

    expect(replay.transactionId).toBe(original.transactionId);
    expect(replay.replayed).toBe(true);
    expect(await readLines(fixture)).toHaveLength(5);
  });

  // 【補足】同じ commandId で contentDigest が異なれば ManagedSessionConflictError（ID の使い回しは不可）。
  it('rejects the same command id carrying different content', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    await opened.authority.submitInput(inputCommand(fixture), inputRequest);
    await expect(
      opened.authority.submitInput(
        inputCommand(fixture, { contentDigest: 'c'.repeat(64) }),
        inputRequest,
      ),
    ).rejects.toThrow(ManagedSessionConflictError);
    await opened.release();
    expect(await readLines(fixture)).toHaveLength(5);
  });

  // 【補足】sessionKey（テナント・ワークスペース・Session）が一致しないコマンドは拒否され、
  // ログはヘッダーまでの 2 行のまま（別ワークスペースへの誤書き込み防止）。
  it('rejects a command for another workspace', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    await expect(
      opened.authority.submitInput(
        inputCommand(fixture, {
          sessionKey: { ...sessionKeyFor(fixture), workspaceId: 'workspace-2' },
        }),
        inputRequest,
      ),
    ).rejects.toThrow(/does not match this session/);
    await opened.release();
    expect(await readLines(fixture)).toHaveLength(2);
  });

  // 【補足】expectedSequence は楽観的並行性制御（optimistic concurrency）。呼び出し側が想定する
  // コミット済み sequence と実際（2）が違えば拒否する。
  it('rejects a stale expectedSequence', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    await opened.authority.submitInput(inputCommand(fixture), inputRequest);
    await expect(
      opened.authority.submitInput(
        inputCommand(fixture, { commandId: 'cmd-2', expectedSequence: 0 }),
        { ...inputRequest, inputId: 'in-2' },
      ),
    ).rejects.toThrow(/does not match the committed sequence 2/);
    await opened.release();
  });

  // 【補足】各コミットマーカーは直前のマーカーのダイジェスト（previousCommitDigest）を持ち、
  // ハッシュチェーンになる（途中の改ざん・欠落を検出できる）。2 つ目は sequence 3 から始まる。
  it('chains each commit marker to the previous one', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    await opened.authority.submitInput(inputCommand(fixture), inputRequest);
    await opened.authority.submitInput(
      inputCommand(fixture, { commandId: 'cmd-2' }),
      { ...inputRequest, inputId: 'in-2' },
    );
    await opened.release();

    const markers = (await readBodies(fixture)).filter(
      (body) => body['transactionId'] !== undefined,
    );
    expect(markers).toHaveLength(2);
    expect(markers[0]['previousCommitDigest']).toBeNull();
    expect(markers[1]['previousCommitDigest']).toMatch(/^[0-9a-f]{64}$/);
    expect(markers[1]['firstSequence']).toBe(3);
  });

  // 【補足】readEvents のページング: limit 件ずつ読み、afterSequence（カーソル）で続きから読める。
  // limit が 0 以下ならエラー。
  it('bounds a page read and continues from the cursor', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    await opened.authority.submitInput(inputCommand(fixture), inputRequest);
    await opened.authority.submitInput(
      inputCommand(fixture, { commandId: 'cmd-2' }),
      { ...inputRequest, inputId: 'in-2' },
    );

    const firstPage = opened.authority.readEvents({ limit: 3 });
    expect(firstPage.map((event) => event.sequence)).toEqual([1, 2, 3]);
    const secondPage = opened.authority.readEvents({
      afterSequence: firstPage[firstPage.length - 1].sequence,
      limit: 3,
    });
    expect(secondPage.map((event) => event.sequence)).toEqual([4]);
    expect(() => opened.authority.readEvents({ limit: 0 })).toThrow(
      /limit must be positive/,
    );
    await opened.release();
  });
});

// 【補足】activation（アクティベーション）= ある Worker が Session の Harness を実行する権利。
// activationId と epoch（世代番号）で識別され、phase が active → released/revoked と遷移する。
// Harness からの書き込み（model.attempt など）は、現在コミット済みの activation を提示した
// ものだけが受理される（古い Worker の書き込みを弾くフェンシング）。
describe('managed session authority activation fences', () => {
  // 【補足】activation.changed イベントを組み立てる。released/revoked（閉じた状態）のときだけ
  // boundaryRef（終了時点の境界情報への参照）を持つ。
  function activationEvent(
    fixture: Fixture,
    options: {
      sequence: number;
      activationId: string;
      epoch: number;
      phase: string;
    },
  ) {
    const closed = options.phase === 'released' || options.phase === 'revoked';
    return {
      v: 1,
      sequence: options.sequence,
      eventId: `evt-${options.activationId}-${options.phase}`,
      sessionKey: sessionKeyFor(fixture),
      kind: 'activation.changed',
      occurredAt: 1,
      payload: {
        activationId: options.activationId,
        epoch: options.epoch,
        workerId: 'worker-1',
        subject: {
          type: 'activation',
          scopeId: 'scope-1',
          activationId: options.activationId,
          epoch: options.epoch,
        },
        phase: options.phase,
        leaseDurationMs: 60_000,
        expiresAt: 2,
        installRef: ref(),
        boundaryRef: closed ? ref() : null,
      },
    };
  }

  // 【補足】Harness が書く代表的なイベント（モデル呼び出し試行の開始）。subject に
  // どの activation として書いたかを持ち、フェンス検査の対象になる。
  function modelAttempt(
    fixture: Fixture,
    sequence: number,
    activationId: string,
    epoch: number,
  ) {
    return {
      v: 1,
      sequence,
      eventId: `evt-model-${activationId}-${sequence}`,
      sessionKey: sessionKeyFor(fixture),
      kind: 'model.attempt',
      occurredAt: 1,
      subject: {
        type: 'activation',
        scopeId: 'scope-1',
        activationId,
        epoch,
      },
      payload: {
        attemptId: `att-${sequence}`,
        routeRef: ref(),
        inputCheckpointRef: null,
        state: 'started',
        usageRef: null,
      },
    };
  }

  // 【補足】入力を受け付けた後、coordinator（調停役）として act-1 / epoch 1 の activation を
  // active でコミットした状態の authority を返す。holds() は「この activation を保持している
  // Harness」としての書き込み主体（actor）を作る。`as const` でリテラル型を保つ。
  async function withActivation(fixture: Fixture): Promise<OpenedAuthority> {
    const opened = await openAuthority(fixture);
    await opened.authority.submitInput(inputCommand(fixture), inputRequest);
    await opened.authority.appendExecution(
      inputCommand(fixture, {
        operation: 'claimActivation',
        commandId: 'cmd-act-1',
      }),
      [
        activationEvent(fixture, {
          sequence: 3,
          activationId: 'act-1',
          epoch: 1,
          phase: 'active',
        }),
      ],
      { class: 'coordinator' },
    );
    return opened;
  }

  const holds = (activationId: string, epoch: number) =>
    ({ class: 'harness', activation: { activationId, epoch } }) as const;

  // 【補足】コミットされた activation の状態（ID・epoch・Worker・phase・有効期限・更新回数 renewalSeq・
  // インストール本体の参照）が currentActivation として見えることを確認する。
  it('tracks the committed activation', async () => {
    const fixture = await createFixture();
    const opened = await withActivation(fixture);
    expect(opened.authority.currentActivation).toEqual({
      activationId: 'act-1',
      epoch: 1,
      workerId: 'worker-1',
      phase: 'active',
      expiresAt: 2,
      renewalSeq: 0,
      installRef: ref(),
    });
    await opened.release();
  });

  // 【補足】同じ activation 状態がコールドリオープン後にログから復元されることを確認する。
  it('recovers the committed activation from a cold reopen', async () => {
    const fixture = await createFixture();
    const opened = await withActivation(fixture);
    await opened.release();

    const reopened = await openAuthority(fixture, { create: false });
    expect(reopened.authority.currentActivation).toEqual({
      activationId: 'act-1',
      epoch: 1,
      workerId: 'worker-1',
      phase: 'active',
      expiresAt: 2,
      renewalSeq: 0,
      installRef: ref(),
    });
    await reopened.release();
  });

  // 【補足】activation が 1 つもコミットされていない Session には、Harness は何も書けない。
  it('refuses a harness append when no activation is committed', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    await opened.authority.submitInput(inputCommand(fixture), inputRequest);
    await expect(
      opened.authority.appendExecution(
        inputCommand(fixture, {
          operation: 'appendExecution',
          commandId: 'cmd-unproven',
        }),
        [modelAttempt(fixture, 3, 'act-999', 999)],
        holds('act-999', 999),
      ),
    ).rejects.toThrow(/no activation is committed/);
    await opened.release();
  });

  // 【補足】現在コミット済みの activation（act-1/1）を提示した Harness の書き込みは受理される。
  it('accepts an append from the committed activation', async () => {
    const fixture = await createFixture();
    const opened = await withActivation(fixture);
    const receipt = await opened.authority.appendExecution(
      inputCommand(fixture, {
        operation: 'appendExecution',
        commandId: 'cmd-current',
        expectedSequence: 3,
      }),
      [modelAttempt(fixture, 4, 'act-1', 1)],
      holds('act-1', 1),
    );
    expect(receipt.committedSequence).toBe(4);
    await opened.release();
  });

  // 【補足】新しい activation（act-2/epoch 2）がコミットされた後は、古い act-1 を保持する
  // Harness（取って代わられた Worker）の書き込みは拒否される（スプリットブレイン防止）。
  it('refuses an append from a superseded activation', async () => {
    const fixture = await createFixture();
    const opened = await withActivation(fixture);
    await opened.authority.appendExecution(
      inputCommand(fixture, {
        operation: 'claimActivation',
        commandId: 'cmd-act-2',
      }),
      [
        activationEvent(fixture, {
          sequence: 4,
          activationId: 'act-2',
          epoch: 2,
          phase: 'active',
        }),
      ],
      { class: 'coordinator' },
    );
    await expect(
      opened.authority.appendExecution(
        inputCommand(fixture, {
          operation: 'appendExecution',
          commandId: 'cmd-stale',
        }),
        [modelAttempt(fixture, 5, 'act-1', 1)],
        holds('act-1', 1),
      ),
    ).rejects.toThrow(/is not the committed activation act-2\/2/);
    await opened.release();
  });

  // 【補足】activation が released（解放済み）になった後は、同じ activation でも書き込めない。
  it('refuses an append once the activation is released', async () => {
    const fixture = await createFixture();
    const opened = await withActivation(fixture);
    await opened.authority.appendExecution(
      inputCommand(fixture, {
        operation: 'releaseActivation',
        commandId: 'cmd-release',
      }),
      [
        activationEvent(fixture, {
          sequence: 4,
          activationId: 'act-1',
          epoch: 1,
          phase: 'released',
        }),
      ],
      { class: 'coordinator' },
    );
    await expect(
      opened.authority.appendExecution(
        inputCommand(fixture, {
          operation: 'appendExecution',
          commandId: 'cmd-after-release',
        }),
        [modelAttempt(fixture, 5, 'act-1', 1)],
        holds('act-1', 1),
      ),
    ).rejects.toThrow(/is released and may not append/);
    await opened.release();
  });

  // 【補足】epoch は authority が順番に割り当てる値（現在 1 なら次は 2）。飛び番の epoch で
  // 新 activation を主張したり、既存 activation の epoch を書き換えたりする操作は拒否される。
  it('refuses an epoch the authority would not assign', async () => {
    const fixture = await createFixture();
    const opened = await withActivation(fixture);
    await expect(
      opened.authority.appendExecution(
        inputCommand(fixture, {
          operation: 'claimActivation',
          commandId: 'cmd-jump',
        }),
        [
          activationEvent(fixture, {
            sequence: 4,
            activationId: 'act-9',
            epoch: 9,
            phase: 'active',
          }),
        ],
        { class: 'coordinator' },
      ),
    ).rejects.toThrow(/must use epoch 2, not 9/);
    await expect(
      opened.authority.appendExecution(
        inputCommand(fixture, {
          operation: 'releaseActivation',
          commandId: 'cmd-rewrite-epoch',
        }),
        [
          activationEvent(fixture, {
            sequence: 4,
            activationId: 'act-1',
            epoch: 5,
            phase: 'released',
          }),
        ],
        { class: 'coordinator' },
      ),
    ).rejects.toThrow(/is at epoch 1 and cannot change to 5/);
    await opened.release();
  });

  // 【補足】書き込み主体（actor）が保持する activation と、イベントの subject に書かれた
  // activation が食い違う場合は拒否（他人の名義での書き込み防止）。
  it('refuses a harness append whose subject names another activation', async () => {
    const fixture = await createFixture();
    const opened = await withActivation(fixture);
    await expect(
      opened.authority.appendExecution(
        inputCommand(fixture, {
          operation: 'appendExecution',
          commandId: 'cmd-mismatch',
        }),
        [modelAttempt(fixture, 4, 'act-2', 1)],
        holds('act-1', 1),
      ),
    ).rejects.toThrow(/does not match the activation the harness holds/);
    await opened.release();
  });

  // 【補足】Harness クラスの actor が activation を提示しない場合も拒否される。
  it('requires a harness to present the activation it holds', async () => {
    const fixture = await createFixture();
    const opened = await withActivation(fixture);
    await expect(
      opened.authority.appendExecution(
        inputCommand(fixture, {
          operation: 'appendExecution',
          commandId: 'cmd-none',
        }),
        [modelAttempt(fixture, 4, 'act-1', 1)],
        { class: 'harness' },
      ),
    ).rejects.toThrow(/must present the activation it holds/);
    await opened.release();
  });

  // 【補足】拒否された書き込みはログに 1 行も残さない（トランザクションの原子性）。
  it('leaves no partial records behind a rejected append', async () => {
    const fixture = await createFixture();
    const opened = await withActivation(fixture);
    const before = await readLines(fixture);
    await expect(
      opened.authority.appendExecution(
        inputCommand(fixture, {
          operation: 'appendExecution',
          commandId: 'cmd-rejected',
        }),
        [modelAttempt(fixture, 4, 'act-2', 2)],
        holds('act-2', 2),
      ),
    ).rejects.toThrow(ManagedSessionConflictError);
    expect(await readLines(fixture)).toEqual(before);
    await opened.release();
  });

  // 【補足】activation の更新（renewal = 有効期限の延長）・解放（release）・インストール（install）が
  // 並行に呼ばれたときの競合を検証するグループ。authority の書き込みは直列キュー（runSerial）で
  // 1 つずつ処理されるため、「キューに入る前に読んだ状態」と「キュー内で実際にコミットする時点の
  // 状態」がずれうる。各テストは holdCommitOf などで特定のコミットをキュー内で一時停止させ、
  // その隙に別の操作を割り込ませて、古い前提で動いた操作が状態を壊さず「スキップ」されることを確かめる。
  describe('activation renewal', () => {
    afterEach(() => {
      // The commit gate spies on the journal handle's prototype.
      // コミットゲートはジャーナルハンドルのプロトタイプをスパイするので、テストごとに元に戻す。
      vi.restoreAllMocks();
    });

    // 【補足】更新系テスト用に authority を開く。openAuthority との違いは、偽の時計 now と
    // リソースストア（activation のインストール本体を publish する先）を渡す点。
    // installActivation / renewActivation は now() + leaseDurationMs を有効期限として使う。
    async function openRenewable(fixture: Fixture, now: () => number) {
      const lease = await SessionWriterLease.acquire({
        runtimeBaseDir: fixture.runtimeBaseDir,
        sessionId: fixture.sessionId,
        transcriptPath: fixture.transcriptPath,
      });
      try {
        const resources = LocalManagedSessionResourceStore.create({
          runtimeBaseDir: fixture.runtimeBaseDir,
          sessionKey: sessionKeyFor(fixture),
        });
        const authority = await LocalManagedSessionAuthority.open({
          journal: LocalJsonlManagedSessionJournalStore.fromLease(
            lease,
            sessionKeyFor(fixture),
          ),
          sessionKey: sessionKeyFor(fixture),
          cwd: '/workspace',
          version: 'test',
          now,
          resources,
          create: {
            definitionRef: ref('managed-definition'),
            rootSnapshotRef: ref('managed-root'),
            createdBy: 'daemon',
          },
        });
        return { authority, resources, release: () => lease.release() };
      } catch (error) {
        await lease.release().catch(() => undefined);
        throw error;
      }
    }

    // Gates every commit of `operation` inside the serial queue — while the
    // gated call still occupies it — so a later call reads the pre-commit
    // state and queues behind it. `committing` resolves once the gate holds,
    // `finish` lets the append through.
    //
    // 日本語
    // `operation` のコミットをすべて直列キューの内側で止める（止められた呼び出しがキューを
    // 占有している間に）。これにより後から来た呼び出しはコミット前の状態を読み、その後ろに並ぶ。
    // `committing` はゲートが止めた時点で解決し、`finish` で追記を通過させる。
    // 【補足】vi.spyOn でジャーナルハンドルの appendTransaction を差し替え、書き込むレコードに
    // 該当 operation が含まれていれば gate（手動で解決する Promise）を待ってから本来の処理を呼ぶ。
    // `let started!: () => void` の `!` は「後で必ず代入される」ことをコンパイラに伝える
    // 明確な代入アサーション（definite assignment assertion）。
    function holdCommitOf(operation: string): {
      committing: Promise<void>;
      finish: () => void;
    } {
      let started!: () => void;
      const committing = new Promise<void>((resolve) => {
        started = resolve;
      });
      let mayFinish!: () => void;
      const gate = new Promise<void>((resolve) => {
        mayFinish = resolve;
      });
      const original =
        LocalJsonlManagedSessionJournalHandle.prototype.appendTransaction;
      vi.spyOn(
        LocalJsonlManagedSessionJournalHandle.prototype,
        'appendTransaction',
      ).mockImplementation(async function (
        this: LocalJsonlManagedSessionJournalHandle,
        records,
      ) {
        if (JSON.stringify(records).includes(`"operation":"${operation}"`)) {
          started();
          await gate;
        }
        return original.call(this, records);
      });
      return { committing, finish: mayFinish };
    }

    // 【補足】更新すると activationId と epoch はそのままで、有効期限（expiresAt）だけが
    // 「更新時刻 + leaseDurationMs」に延び、renewalSeq（更新回数）が 1 ずつ増えることを確認する。
    it('extends the horizon without changing the activation identity', async () => {
      const fixture = await createFixture();
      let now = 1_000_000;
      const opened = await openRenewable(fixture, () => now);
      const installed = await opened.authority.installActivation({
        activationId: 'act-renew',
        workerId: 'worker-1',
        leaseDurationMs: 60_000,
      });
      expect(opened.authority.currentActivation).toMatchObject({
        activationId: 'act-renew',
        epoch: installed.epoch,
        phase: 'active',
        expiresAt: 1_060_000,
        renewalSeq: 0,
      });

      now = 1_050_000;
      const renewed = await opened.authority.renewActivation({
        leaseDurationMs: 60_000,
      });
      expect(renewed).toMatchObject({
        activationId: 'act-renew',
        epoch: installed.epoch,
        phase: 'active',
        expiresAt: 1_110_000,
        renewalSeq: 1,
      });

      now = 1_100_000;
      await opened.authority.renewActivation({ leaseDurationMs: 60_000 });
      expect(opened.authority.currentActivation).toMatchObject({
        activationId: 'act-renew',
        epoch: installed.epoch,
        expiresAt: 1_160_000,
        renewalSeq: 2,
      });
      await opened.release();
    });

    // 【補足】解放（release）のコミットをキュー内で止めている間に更新を呼ぶ。更新はキュー前では
    // まだ active を見ているが、キュー内で解放済みと分かった時点で何もせず undefined を返す
    // （解放済みの activation を更新で「生き返らせない」）。
    it('does not revive a released activation when a renewal commits after the release', async () => {
      const fixture = await createFixture();
      const opened = await openRenewable(fixture, () => 1_000_000);
      try {
        const { authority } = opened;
        await authority.installActivation({
          activationId: 'act-release-race',
          workerId: 'worker-1',
          leaseDurationMs: 60_000,
        });

        // Hold the release commit inside the serial queue, so the renewal
        // below reads the still-'active' pre-commit state and queues behind
        // the release it must not outlive.
        // 日本語
        // 解放のコミットを直列キューの内側で止める。これにより下の更新はまだ 'active' のままの
        // コミット前状態を読み、自分が生き延びてはならない解放の後ろに並ぶ。
        const releaseGate = holdCommitOf('releaseActivation');
        const release = authority.releaseActivation();
        await releaseGate.committing;
        const renewed = authority.renewActivation({ leaseDurationMs: 60_000 });
        releaseGate.finish();
        await release;
        await expect(renewed).resolves.toBeUndefined();
        expect(authority.currentActivation).toMatchObject({
          activationId: 'act-release-race',
          phase: 'released',
          renewalSeq: 0,
        });
      } finally {
        await opened.release();
      }
    });

    // 【補足】act-a の解放を止めている間に、新しい act-b のインストールと act-a 前提の更新を
    // この順でキューに並べる。解放 → act-b インストール → 更新 の順にコミットされ、更新は
    // 「自分が見ていた activation（act-a）ではなくなった」ので何もしない。更新が解決した時点の
    // 状態も act-b/epoch 2/active であることを stateAtRenewal で固定して確認する。
    it('skips a queued renewal when a fresh activation installs behind the release', async () => {
      const fixture = await createFixture();
      const opened = await openRenewable(fixture, () => 1_000_000);
      try {
        const { authority, resources } = opened;
        await authority.installActivation({
          activationId: 'act-a',
          workerId: 'worker-1',
          leaseDurationMs: 60_000,
        });

        // The install queues its commit only once its body publish resolves,
        // so the renewal below must wait for that publish or it would enter
        // the serial queue ahead of the install it has to lose to.
        // 日本語
        // インストールは本体の publish が解決して初めてコミットをキューに入れる。そのため下の更新は
        // その publish を待たなければならない。さもないと、負けるべきインストールより先に
        // 直列キューへ入ってしまう。
        // 【補足】resources.publish をスパイし、act-b のインストール本体が publish された直後
        // （setImmediate で 1 ティック後）に installBodyVisible を解決させている。
        let installBodyPublished!: () => void;
        const installBodyVisible = new Promise<void>((resolve) => {
          installBodyPublished = resolve;
        });
        const publish = resources.publish.bind(resources);
        vi.spyOn(resources, 'publish').mockImplementation(
          async (kind, body) => {
            const published = await publish(kind, body);
            if (
              kind === 'managed-activation-install' &&
              (JSON.parse(body.toString('utf8')) as { activationId?: string })[
                'activationId'
              ] === 'act-b'
            ) {
              setImmediate(installBodyPublished);
            }
            return published;
          },
        );

        // Hold the release commit inside the serial queue, so the renewal
        // below reads the still-'active' pre-commit state and queues behind
        // the install that replaces it.
        // 日本語
        // 解放のコミットを直列キューの内側で止める。これにより下の更新はまだ 'active' のままの
        // コミット前状態を読み、それを置き換えるインストールの後ろに並ぶ。
        const releaseGate = holdCommitOf('releaseActivation');
        const release = authority.releaseActivation();
        await releaseGate.committing;
        const installed = authority.installActivation({
          activationId: 'act-b',
          workerId: 'worker-2',
          leaseDurationMs: 60_000,
        });
        await installBodyVisible;
        const renewed = authority.renewActivation({ leaseDurationMs: 60_000 });
        // Captured at the renewal's resolution, before the later awaits: the
        // skip must pin the state the renewal saw, not only the final state
        // any interleaving could end in. The rejection arm keeps a rejecting
        // renewal from surfacing as an unhandled rejection against whatever
        // test is running when it settles — the assertion below still fails
        // on undefined, so the pin keeps its force.
        // 日本語
        // 後続の await より前、更新が解決した瞬間に状態を取得する: スキップは、どの実行順でも
        // 最終的に行き着く状態だけでなく、更新が見た状態そのものを固定して検証しなければならない。
        // 失敗側のハンドラーは、更新が reject した場合に、それが解決した時点で実行中の
        // 別テストに対する未処理の reject（unhandled rejection）として表面化するのを防ぐ。
        // その場合も下のアサーションは undefined で失敗するので、この固定の検証力は保たれる。
        const stateAtRenewal = renewed.then(
          () => authority.currentActivation,
          () => undefined,
        );
        releaseGate.finish();
        await release;
        await expect(installed).resolves.toEqual({
          activationId: 'act-b',
          epoch: 2,
        });
        await expect(renewed).resolves.toBeUndefined();
        await expect(stateAtRenewal).resolves.toMatchObject({
          activationId: 'act-b',
          epoch: 2,
          phase: 'active',
        });
        expect(authority.currentActivation).toMatchObject({
          activationId: 'act-b',
          epoch: 2,
          phase: 'active',
        });
      } finally {
        await opened.release();
      }
    });

    // 【補足】回復ブロック（blockRecovery = 異常検出時に Session への書き込みを止める）の永続化を
    // 止めている間に更新を呼ぶ。更新はキュー前の recoveryBlocked 検査を通過してしまうが、
    // キュー内でブロック済みと判明して破棄される（sequence は増えず、renewalSeq も 0 のまま）。
    // ここではジャーナルハンドルの blockRecovery を直接差し替えてゲートにしている。
    it('drops a renewal that queued behind a recovery block', async () => {
      const fixture = await createFixture();
      const lease = await SessionWriterLease.acquire({
        runtimeBaseDir: fixture.runtimeBaseDir,
        sessionId: fixture.sessionId,
        transcriptPath: fixture.transcriptPath,
      });
      try {
        const journal: ManagedSessionJournalHandle =
          LocalJsonlManagedSessionJournalStore.fromLease(
            lease,
            sessionKeyFor(fixture),
          );
        // Hold the block's durable write inside the serial queue, so the
        // renewal below passes the pre-queue recoveryBlocked check and queues
        // behind the block it must not outlive.
        // 日本語
        // ブロックの永続書き込みを直列キューの内側で止める。これにより下の更新はキュー前の
        // recoveryBlocked 検査を通過し、自分が生き延びてはならないブロックの後ろに並ぶ。
        let blockWriteStarted!: () => void;
        const blockInFlight = new Promise<void>((resolve) => {
          blockWriteStarted = resolve;
        });
        let blockMayFinish!: () => void;
        const blockGate = new Promise<void>((resolve) => {
          blockMayFinish = resolve;
        });
        journal.blockRecovery = async () => {
          blockWriteStarted();
          await blockGate;
        };
        const authority = await LocalManagedSessionAuthority.open({
          journal,
          sessionKey: sessionKeyFor(fixture),
          cwd: '/workspace',
          version: 'test',
          now: () => 1_000_000,
          resources: LocalManagedSessionResourceStore.create({
            runtimeBaseDir: fixture.runtimeBaseDir,
            sessionKey: sessionKeyFor(fixture),
          }),
          create: {
            definitionRef: ref('managed-definition'),
            rootSnapshotRef: ref('managed-root'),
            createdBy: 'daemon',
          },
        });
        await authority.installActivation({
          activationId: 'act-block-race',
          workerId: 'worker-1',
          leaseDurationMs: 60_000,
        });
        const before = authority.committedSequence;

        const blocked = authority.blockRecovery({
          status: 'BLOCKED_WORKSPACE',
          detailCode: 'test-block',
        });
        await blockInFlight;
        const renewed = authority.renewActivation({ leaseDurationMs: 60_000 });
        blockMayFinish();
        await blocked;
        await expect(renewed).resolves.toBeUndefined();
        expect(authority.committedSequence).toBe(before);
        expect(authority.currentActivation).toMatchObject({
          activationId: 'act-block-race',
          phase: 'active',
          renewalSeq: 0,
        });
      } finally {
        await lease.release();
      }
    });

    // 【補足】1 回目の更新のコミットを止めている間に 2 回目の更新を呼ぶ。2 回目は同じ
    // renewalSeq（0）を前提にしているので、1 回目のコミット後には条件が合わずスキップされる。
    // 結果としてコミットは 1 件だけ（sequence +1）、renewalSeq は 1 になる。
    it('skips a renewal that overlaps an in-flight renewal of the same horizon', async () => {
      const fixture = await createFixture();
      const lease = await SessionWriterLease.acquire({
        runtimeBaseDir: fixture.runtimeBaseDir,
        sessionId: fixture.sessionId,
        transcriptPath: fixture.transcriptPath,
      });
      try {
        const journal = LocalJsonlManagedSessionJournalStore.fromLease(
          lease,
          sessionKeyFor(fixture),
        );
        const authority = await LocalManagedSessionAuthority.open({
          journal,
          sessionKey: sessionKeyFor(fixture),
          cwd: '/workspace',
          version: 'test',
          now: () => 1_000_000,
          resources: LocalManagedSessionResourceStore.create({
            runtimeBaseDir: fixture.runtimeBaseDir,
            sessionKey: sessionKeyFor(fixture),
          }),
          create: {
            definitionRef: ref('managed-definition'),
            rootSnapshotRef: ref('managed-root'),
            createdBy: 'daemon',
          },
        });
        await authority.installActivation({
          activationId: 'act-renew-overlap',
          workerId: 'worker-1',
          leaseDurationMs: 60_000,
        });

        // Hold the first renewal's commit inside the serial queue, so the
        // second renewal captures the same pre-commit renewalSeq and queues
        // behind it; the hold's renewalSeq conjunct is what drops it.
        // 日本語
        // 1 回目の更新のコミットを直列キューの内側で止める。これにより 2 回目の更新は同じ
        // コミット前の renewalSeq を取得してその後ろに並ぶ。2 回目を落とすのは、キュー内の
        // 保持条件のうち renewalSeq の一致条件である。
        let renewalCommitStarted!: () => void;
        const renewalCommitting = new Promise<void>((resolve) => {
          renewalCommitStarted = resolve;
        });
        let renewalCommitMayFinish!: () => void;
        const renewalCommitGate = new Promise<void>((resolve) => {
          renewalCommitMayFinish = resolve;
        });
        const appendTransaction = journal.appendTransaction.bind(journal);
        let held = false;
        vi.spyOn(journal, 'appendTransaction').mockImplementation(
          async (records) => {
            if (
              !held &&
              JSON.stringify(records).includes('"operation":"renewActivation"')
            ) {
              held = true;
              renewalCommitStarted();
              await renewalCommitGate;
            }
            return appendTransaction(records);
          },
        );

        const before = authority.committedSequence;
        const first = authority.renewActivation({ leaseDurationMs: 60_000 });
        await renewalCommitting;
        const second = authority.renewActivation({ leaseDurationMs: 60_000 });
        renewalCommitMayFinish();
        await expect(first).resolves.toMatchObject({ renewalSeq: 1 });
        await expect(second).resolves.toBeUndefined();
        expect(authority.currentActivation).toMatchObject({
          activationId: 'act-renew-overlap',
          phase: 'active',
          renewalSeq: 1,
        });
        expect(authority.committedSequence).toBe(before + 1);
      } finally {
        await lease.release();
      }
    });

    // 【補足】更新の場合と同様に、回復ブロックの後ろに並んだ解放も破棄されることを確認する
    // （ブロック後は何もコミットされず、activation は active のまま残る）。
    it('drops a release that queued behind a recovery block', async () => {
      const fixture = await createFixture();
      const lease = await SessionWriterLease.acquire({
        runtimeBaseDir: fixture.runtimeBaseDir,
        sessionId: fixture.sessionId,
        transcriptPath: fixture.transcriptPath,
      });
      try {
        const journal: ManagedSessionJournalHandle =
          LocalJsonlManagedSessionJournalStore.fromLease(
            lease,
            sessionKeyFor(fixture),
          );
        let blockWriteStarted!: () => void;
        const blockInFlight = new Promise<void>((resolve) => {
          blockWriteStarted = resolve;
        });
        let blockMayFinish!: () => void;
        const blockGate = new Promise<void>((resolve) => {
          blockMayFinish = resolve;
        });
        journal.blockRecovery = async () => {
          blockWriteStarted();
          await blockGate;
        };
        const authority = await LocalManagedSessionAuthority.open({
          journal,
          sessionKey: sessionKeyFor(fixture),
          cwd: '/workspace',
          version: 'test',
          now: () => 1_000_000,
          resources: LocalManagedSessionResourceStore.create({
            runtimeBaseDir: fixture.runtimeBaseDir,
            sessionKey: sessionKeyFor(fixture),
          }),
          create: {
            definitionRef: ref('managed-definition'),
            rootSnapshotRef: ref('managed-root'),
            createdBy: 'daemon',
          },
        });
        await authority.installActivation({
          activationId: 'act-block-race',
          workerId: 'worker-1',
          leaseDurationMs: 60_000,
        });
        const before = authority.committedSequence;

        const blocked = authority.blockRecovery({
          status: 'BLOCKED_WORKSPACE',
          detailCode: 'test-block',
        });
        await blockInFlight;
        const released = authority.releaseActivation();
        blockMayFinish();
        await blocked;
        await expect(released).resolves.toBeUndefined();
        expect(authority.committedSequence).toBe(before);
        expect(authority.currentActivation).toMatchObject({
          activationId: 'act-block-race',
          phase: 'active',
        });
      } finally {
        await lease.release();
      }
    });

    // 【補足】後継 act-b のインストールのコミットを止めている間に、act-a 前提の解放を呼ぶ。
    // 解放は act-b のインストールの後に処理され、もう act-a ではないのでエラーにせずスキップする
    // （新しい activation を誤って解放しない）。
    it('skips a release that loses the serial queue to a successor install', async () => {
      const fixture = await createFixture();
      const opened = await openRenewable(fixture, () => 1_000_000);
      try {
        const { authority } = opened;
        await authority.installActivation({
          activationId: 'act-a',
          workerId: 'worker-1',
          leaseDurationMs: 60_000,
        });

        // Hold the successor install's commit inside the serial queue, so
        // the release below captures act-a as its pre-queue current and
        // queues behind the install that replaces it; the release's in-queue
        // hold is what skips it instead of rejecting.
        // 日本語
        // 後継インストールのコミットを直列キューの内側で止める。これにより下の解放はキュー前の
        // 現在値として act-a を取得し、それを置き換えるインストールの後ろに並ぶ。解放をエラーではなく
        // スキップにしているのは、解放のキュー内での保持条件である。
        const installGate = holdCommitOf('installActivation');
        const installed = authority.installActivation({
          activationId: 'act-b',
          workerId: 'worker-2',
          leaseDurationMs: 60_000,
        });
        await installGate.committing;
        const released = authority.releaseActivation();
        installGate.finish();
        await expect(installed).resolves.toEqual({
          activationId: 'act-b',
          epoch: 2,
        });
        await expect(released).resolves.toBeUndefined();
        expect(authority.currentActivation).toMatchObject({
          activationId: 'act-b',
          epoch: 2,
          phase: 'active',
        });
      } finally {
        await opened.release();
      }
    });

    // 【補足】更新後の有効期限と renewalSeq がログから復元されることを確認する。
    it('recovers the renewed horizon from a cold reopen', async () => {
      const fixture = await createFixture();
      let now = 1_000_000;
      const opened = await openRenewable(fixture, () => now);
      await opened.authority.installActivation({
        activationId: 'act-renew',
        workerId: 'worker-1',
        leaseDurationMs: 60_000,
      });
      now = 1_050_000;
      await opened.authority.renewActivation({ leaseDurationMs: 60_000 });
      await opened.release();

      const reopened = await openAuthority(fixture, { create: false });
      expect(reopened.authority.currentActivation).toMatchObject({
        activationId: 'act-renew',
        phase: 'active',
        expiresAt: 1_110_000,
        renewalSeq: 1,
      });
      await reopened.release();
    });

    // 【補足】一度インストールした activationId は（解放後でも）再利用できない。拒否は本体の
    // publish より前に行われる（不要なリソースを残さない）ので、publish は呼ばれず sequence も変わらない。
    it('refuses to install an activation ID the log already holds', async () => {
      const fixture = await createFixture();
      const opened = await openRenewable(fixture, () => 1_000_000);
      const install = () =>
        opened.authority.installActivation({
          activationId: 'act-once',
          workerId: 'worker-1',
          leaseDurationMs: 60_000,
        });
      const installed = await install();
      await opened.authority.releaseActivation();
      const committed = opened.authority.committedSequence;
      const publish = vi.spyOn(
        LocalManagedSessionResourceStore.prototype,
        'publish',
      );

      await expect(install()).rejects.toThrow(
        new ManagedSessionConflictError(
          'activation act-once was already installed.',
        ),
      );
      expect(publish).not.toHaveBeenCalled();
      publish.mockRestore();
      expect(opened.authority.committedSequence).toBe(committed);
      expect(opened.authority.currentActivation).toMatchObject({
        activationId: 'act-once',
        epoch: installed.epoch,
        phase: 'released',
      });
      await opened.release();
    });

    it('refuses one of two concurrent installs of one activation ID', async () => {
      const fixture = await createFixture();
      const opened = await openRenewable(fixture, () => 1_000_000);
      const install = () =>
        opened.authority.installActivation({
          activationId: 'act-twice',
          workerId: 'worker-1',
          leaseDurationMs: 60_000,
        });

      // Whichever install commits first wins; the order depends on when each
      // publishes its body.
      // 日本語
      // どちらのインストールが先にコミットするかで勝者が決まる。順序はそれぞれが本体を
      // publish するタイミングに依存する。
      // 【補足】Promise.allSettled は全 Promise の成功/失敗をまとめて待つ（1 つが失敗しても中断しない）。
      // 1 つだけ成功し、もう 1 つは「既にインストール済み」で拒否、activation.changed も 1 件のみ。
      const results = await Promise.allSettled([install(), install()]);
      expect(
        results.filter((result) => result.status === 'fulfilled'),
      ).toHaveLength(1);
      const rejected = results.filter(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected',
      );
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toEqual(
        new ManagedSessionConflictError(
          'activation act-twice was already installed.',
        ),
      );
      expect(
        opened.authority
          .readEvents()
          .filter((event) => event.kind === 'activation.changed'),
      ).toHaveLength(1);
      await opened.release();
    });

    // 【補足】解放済みの activation への更新は何もせず undefined を返す（例外にはしない）。
    it('does not renew a released activation', async () => {
      const fixture = await createFixture();
      const opened = await openRenewable(fixture, () => 1_000_000);
      await opened.authority.installActivation({
        activationId: 'act-renew',
        workerId: 'worker-1',
        leaseDurationMs: 60_000,
      });
      await opened.authority.releaseActivation();

      await expect(
        opened.authority.renewActivation({ leaseDurationMs: 60_000 }),
      ).resolves.toBeUndefined();
      expect(opened.authority.currentActivation?.phase).toBe('released');
      await opened.release();
    });

    // 【補足】hasSessionContent は「activation の管理記録以外の中身があるか」。インストール・解放
    // だけでは false のままで、入力を受け付けると true になる（空 Session 判定に使われる）。
    it('counts only records beyond activation bookkeeping as session content', async () => {
      const fixture = await createFixture();
      const opened = await openRenewable(fixture, () => 1_000_000);
      expect(opened.authority.hasSessionContent).toBe(false);
      await opened.authority.installActivation({
        activationId: 'act-empty',
        workerId: 'worker-1',
        leaseDurationMs: 60_000,
      });
      await opened.authority.releaseActivation();
      expect(opened.authority.hasSessionContent).toBe(false);

      await opened.authority.submitInput(inputCommand(fixture), inputRequest);
      expect(opened.authority.hasSessionContent).toBe(true);
      await opened.release();
    });

    // 【補足】一度もインストールしていなければ更新は何もしない。
    it('does not renew when no activation was ever installed', async () => {
      const fixture = await createFixture();
      const opened = await openRenewable(fixture, () => 1_000_000);
      await expect(
        opened.authority.renewActivation({ leaseDurationMs: 60_000 }),
      ).resolves.toBeUndefined();
      await opened.release();
    });
  });

  // 【補足】ツール実行の許可要求（action）のライフサイクルを検証する:
  //   1. 要求（requestToolAction）できるのは現在の Harness だけ。未要求のものは解決できない。
  //   2. 同じ requestId の再要求は既存の結果を返す（冪等）。
  //   3. resolveAction の第 3 引数（承認判定コールバック）が false なら 'was not admitted' で拒否し、何も書かない。
  //   4. 決定（decided）後は、同じ決定の再送は判定を問わず記録済みの結果を返す。
  //   5. 決定後のキャンセルや再要求は 'already decided' で拒否。
  //   6. 決定内容（decisionRef）はコールドリオープン後も復元される。
  it('records a tool_call request and recovers the trusted decision', async () => {
    const fixture = await createFixture();
    const opened = await withActivation(fixture);
    const request = {
      requestId: 'req-1',
      kind: 'permission',
      inputRevision: 1,
      optionsRef: null,
    };
    await expect(
      opened.authority.requestToolAction(
        inputCommand(fixture, {
          operation: 'requestToolAction',
          commandId: 'cmd-action-trusted',
        }),
        request,
        { class: 'trusted_entry' },
      ),
    ).rejects.toThrow(/only the current harness/);
    await expect(
      opened.authority.resolveAction(
        inputCommand(fixture, {
          operation: 'resolveAction',
          commandId: 'cmd-action-early',
        }),
        { requestId: 'req-1', state: 'decided', decisionRef: ref() },
      ),
    ).rejects.toThrow(/has not been requested/);

    const requested = await opened.authority.requestToolAction(
      inputCommand(fixture, {
        operation: 'requestToolAction',
        commandId: 'cmd-action-request',
      }),
      request,
      holds('act-1', 1),
    );
    expect(requested.state).toBe('requested');
    expect(
      await opened.authority.requestToolAction(
        inputCommand(fixture, {
          operation: 'requestToolAction',
          commandId: 'cmd-action-request-again',
        }),
        request,
        holds('act-1', 1),
      ),
    ).toEqual(requested);

    const sequence = opened.authority.committedSequence;
    await expect(
      opened.authority.resolveAction(
        inputCommand(fixture, {
          operation: 'resolveAction',
          commandId: 'cmd-action-refused',
        }),
        { requestId: 'req-1', state: 'decided', decisionRef: ref() },
        () => false,
      ),
    ).rejects.toThrow(/was not admitted/);
    expect(opened.authority.action('req-1')?.state).toBe('requested');
    expect(opened.authority.committedSequence).toBe(sequence);

    const decided = await opened.authority.resolveAction(
      inputCommand(fixture, {
        operation: 'resolveAction',
        commandId: 'cmd-action-decide',
      }),
      { requestId: 'req-1', state: 'decided', decisionRef: ref() },
      () => true,
    );
    expect(decided.state).toBe('decided');
    expect(decided.decisionRef).toEqual(ref());
    // A recorded outcome is answered without asking again.
    // 記録済みの結果は、再度問い合わせることなくそのまま返される。
    expect(
      await opened.authority.resolveAction(
        inputCommand(fixture, {
          operation: 'resolveAction',
          commandId: 'cmd-action-decide-replay',
        }),
        { requestId: 'req-1', state: 'decided', decisionRef: ref() },
        () => false,
      ),
    ).toEqual(decided);
    expect(
      await opened.authority.resolveAction(
        inputCommand(fixture, {
          operation: 'resolveAction',
          commandId: 'cmd-action-decide-again',
        }),
        { requestId: 'req-1', state: 'decided', decisionRef: ref() },
      ),
    ).toEqual(decided);

    await expect(
      opened.authority.resolveAction(
        inputCommand(fixture, {
          operation: 'resolveAction',
          commandId: 'cmd-action-cancel',
        }),
        { requestId: 'req-1', state: 'cancelled', decisionRef: null },
      ),
    ).rejects.toThrow(/already decided/);
    await expect(
      opened.authority.requestToolAction(
        inputCommand(fixture, {
          operation: 'requestToolAction',
          commandId: 'cmd-action-after',
        }),
        request,
        holds('act-1', 1),
      ),
    ).rejects.toThrow(/already decided/);
    await opened.release();

    const reopened = await openAuthority(fixture, { create: false });
    expect(reopened.authority.action('req-1')).toMatchObject({
      requestId: 'req-1',
      state: 'decided',
    });
    expect(reopened.authority.action('req-1')?.decisionRef).toEqual(ref());
    await reopened.release();
  });
});

// 【補足】ログの完全性検査: 開く（open）ときにログ全体を検証し、不整合があれば
// 黙って修復せずに失敗する（fail closed）。壊れた履歴を前提に動くと、モデルへ渡す
// 会話履歴やツール実行記録が誤ったものになるため。
describe('managed session authority log integrity', () => {
  // 【補足】最後のコミットマーカー行を削ると、マーカーの無いイベント（未コミット末尾）が残る。
  // この状態では ManagedSessionUncommittedTailError で開けない（明示的な回復操作が必要）。
  it('blocks opening when a transaction has no commit marker', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    await opened.authority.submitInput(inputCommand(fixture), inputRequest);
    await opened.release();

    const lines = await readLines(fixture);
    lines.pop();
    await rewrite(fixture, lines);

    await expect(openAuthority(fixture, { create: false })).rejects.toThrow(
      ManagedSessionUncommittedTailError,
    );
  });

  // 【補足】イベント書き込み後・マーカー書き込み前にクラッシュした状態を、リース経由で
  // イベント 1 行だけ追記して再現する。この場合も未コミット末尾として開けない。
  it('blocks opening after a crash between the events and the marker', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    await opened.release();

    // Append events the way a crashed transaction would leave them: through
    // the lease, so the transcript proof stays consistent, but with no marker.
    // 日本語
    // クラッシュしたトランザクションが残すのと同じ形でイベントを追記する: リース経由で書くので
    // トランスクリプトの証明（proof）は整合したままだが、マーカーは無い。
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: fixture.runtimeBaseDir,
      sessionId: fixture.sessionId,
      transcriptPath: fixture.transcriptPath,
    });
    await lease.appendJsonLine({
      uuid: 'orphan-1',
      parentUuid: null,
      sessionId: fixture.sessionId,
      timestamp: new Date().toISOString(),
      type: 'system',
      subtype: 'managed_session_event_v1',
      cwd: '/workspace',
      version: 'test',
      managedSession: {
        v: 1,
        sequence: 1,
        eventId: 'orphan-event',
        sessionKey: sessionKeyFor(fixture),
        kind: 'input.accepted',
        occurredAt: 1,
        payload: {
          inputId: 'in-orphan',
          turnId: 'turn-orphan',
          source: 'web_shell',
          contentRef: ref(),
          deadline: null,
          admissionRef: ref(),
        },
      },
    });
    await lease.release();

    await expect(openAuthority(fixture, { create: false })).rejects.toThrow(
      ManagedSessionUncommittedTailError,
    );
  });

  // 【補足】コミット済みイベントの内容を書き換えると、マーカーが持つ内容ダイジェストと
  // 一致しなくなり開けない（改ざん検出）。
  it('refuses a marker whose events were altered', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    await opened.authority.submitInput(inputCommand(fixture), inputRequest);
    await opened.release();

    const lines = await readLines(fixture);
    const at = indexOfSubtype(lines, 'managed_session_event_v1');
    const record = JSON.parse(lines[at]) as Record<string, unknown>;
    const body = record['managedSession'] as Record<string, unknown>;
    const payload = body['payload'] as Record<string, unknown>;
    payload['source'] = 'tampered';
    lines[at] = JSON.stringify(record);
    await rewrite(fixture, lines);

    await expect(openAuthority(fixture, { create: false })).rejects.toThrow(
      /does not match the preceding event content/,
    );
  });

  // 【補足】ヘッダー行を削除すると、イベントがヘッダーより前にある不正なログになり拒否される。
  it('refuses a log whose records precede the header', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    await opened.authority.submitInput(inputCommand(fixture), inputRequest);
    await opened.release();

    const lines = await readLines(fixture);
    lines.splice(indexOfSubtype(lines, 'managed_session_header_v1'), 1);
    await rewrite(fixture, lines);

    await expect(openAuthority(fixture, { create: false })).rejects.toThrow(
      /precedes the Managed header/,
    );
  });

  // 【補足】ヘッダーの sessionKey を別ワークスペースに書き換えると「別 Session のもの」として拒否。
  it('refuses a header belonging to another session', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    await opened.release();

    const lines = await readLines(fixture);
    const at = indexOfSubtype(lines, 'managed_session_header_v1');
    const record = JSON.parse(lines[at]) as Record<string, unknown>;
    const body = record['managedSession'] as Record<string, unknown>;
    body['sessionKey'] = {
      tenantId: 'tenant-1',
      workspaceId: 'workspace-2',
      sessionId: fixture.sessionId,
    };
    lines[at] = JSON.stringify(record);
    await rewrite(fixture, lines);

    await expect(openAuthority(fixture, { create: false })).rejects.toThrow(
      /belongs to a different session/,
    );
  });

  // 【補足】既に旧形式（通常のチャット）の記録があるトランスクリプトを Managed Session として
  // 新規作成することはできない（履歴の取り込みは未対応）。
  it('refuses to adopt a transcript that already holds other records', async () => {
    const fixture = await createFixture();
    await rewrite(fixture, [
      JSON.stringify({
        uuid: 'legacy-1',
        parentUuid: null,
        sessionId: fixture.sessionId,
        timestamp: new Date().toISOString(),
        type: 'user',
      }),
    ]);

    await expect(openAuthority(fixture)).rejects.toThrow(
      /history import is not supported yet/,
    );
  });

  // 【補足】空のトランスクリプトを create パラメータ無しで開こうとするとエラー（作るか開くかの曖昧さを排除）。
  it('requires creation parameters for an empty transcript', async () => {
    const fixture = await createFixture();
    await expect(openAuthority(fixture, { create: false })).rejects.toThrow(
      ManagedSessionRecordError,
    );
  });

  // 【補足】追記に 1 度失敗すると writesStopped が true になり、以後の書き込みは
  // 'writes stopped after an earlier failure' で拒否される（ディスクとメモリの不整合を抱えたまま進まない）。
  it('stops accepting work once an append has failed', async () => {
    const fixture = await createFixture();
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: fixture.runtimeBaseDir,
      sessionId: fixture.sessionId,
      transcriptPath: fixture.transcriptPath,
    });
    const authority = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKeyFor(fixture),
      ),
      sessionKey: sessionKeyFor(fixture),
      cwd: '/workspace',
      version: 'test',
      create: {
        definitionRef: ref('managed-definition'),
        rootSnapshotRef: ref('managed-root'),
        createdBy: 'daemon',
      },
    });

    // Releasing the lease under the authority makes the next append fail for
    // real rather than through an injected stub.
    // 日本語
    // authority の下にあるリースを解放することで、差し込んだスタブではなく実際に次の追記を失敗させる。
    expect(authority.writesStopped).toBe(false);
    await lease.release();
    await expect(
      authority.submitInput(inputCommand(fixture), inputRequest),
    ).rejects.toThrow();
    expect(authority.writesStopped).toBe(true);

    await expect(
      authority.submitInput(
        inputCommand(fixture, { commandId: 'cmd-after-failure' }),
        { ...inputRequest, inputId: 'in-2' },
      ),
    ).rejects.toThrow(/writes stopped after an earlier failure/);
  });
});

// 【補足】直列化: 同時に呼ばれたトランザクションも 1 本の増加する sequence に並べられること、
// イベント ID の重複が検出されることを検証する。
describe('managed session authority serialisation', () => {
  // 【補足】2 つの submitInput を Promise.all で同時に開始しても、sequence は 1,2 と 3,4 に
  // 重複なく割り当てられ、ログ上も 1〜4 の順で並び、再オープン後も 4 まで復元される。
  it('serialises concurrent transactions into one increasing sequence', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);

    /* Started together, so neither can observe the other's committed
       sequence before choosing its own. */
    // 日本語
    // 同時に開始するので、どちらも自分の sequence を決める前に相手のコミット済み sequence を観測できない。
    const [first, second] = await Promise.all([
      opened.authority.submitInput(inputCommand(fixture), inputRequest),
      opened.authority.submitInput(
        inputCommand(fixture, { commandId: 'cmd-2' }),
        { ...inputRequest, inputId: 'in-2' },
      ),
    ]);
    await opened.release();

    expect([
      first.firstSequence,
      first.lastSequence,
      second.firstSequence,
      second.lastSequence,
    ]).toEqual([1, 2, 3, 4]);

    const bodies = await readBodies(fixture);
    const eventSequences = bodies
      .filter((body) => body['sequence'] !== undefined)
      .map((body) => body['sequence']);
    expect(eventSequences).toEqual([1, 2, 3, 4]);

    const reopened = await openAuthority(fixture, { create: false });
    expect(reopened.authority.committedSequence).toBe(4);
    await reopened.release();
  });

  // 【補足】イベント ID（ここでは入力 ID から導出される in-1:accepted）は、別の commandId から
  // 再度コミットすることはできない（同じ入力の二重受付を防ぐ）。
  it('refuses to reuse an event id under a different command id', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    await opened.authority.submitInput(inputCommand(fixture), inputRequest);
    await expect(
      opened.authority.submitInput(
        inputCommand(fixture, { commandId: 'cmd-different' }),
        inputRequest,
      ),
    ).rejects.toThrow(/event id in-1:accepted is already committed/);
    await opened.release();
    expect(await readLines(fixture)).toHaveLength(5);
  });

  // 【補足】1 つのトランザクション内で同じイベント ID が 2 回現れる場合も拒否される。
  it('refuses an event id repeated inside one transaction', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    const duplicate = {
      v: 1,
      sequence: 1,
      eventId: 'evt-same',
      sessionKey: sessionKeyFor(fixture),
      kind: 'cancel.requested',
      occurredAt: 1,
      payload: {
        requestId: 'req-1',
        target: { turnId: 'turn-1' },
        reason: 'user',
        requestedBy: 'web_shell',
      },
    };
    await expect(
      opened.authority.appendExecution(
        inputCommand(fixture, {
          operation: 'requestCancel',
          commandId: 'cmd-dup',
        }),
        [duplicate, { ...duplicate, sequence: 2 }],
        { class: 'trusted_entry' },
      ),
    ).rejects.toThrow(/must not repeat an event id/);
    await opened.release();
  });
});

// 【補足】ログ走査の厳格さ: ヘッダー以降に未知のレコードや空行があれば開かない。
describe('managed session authority scan strictness', () => {
  // 【補足】ヘッダーの後に subtype を持たない通常レコード（type: 'user'）を差し込むと拒否される。
  it('refuses an unknown record after the header', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    await opened.authority.submitInput(inputCommand(fixture), inputRequest);
    await opened.release();

    const lines = await readLines(fixture);
    lines.splice(
      2,
      0,
      JSON.stringify({
        uuid: 'intruder',
        parentUuid: null,
        sessionId: fixture.sessionId,
        timestamp: new Date().toISOString(),
        type: 'user',
      }),
    );
    await rewrite(fixture, lines);

    await expect(openAuthority(fixture, { create: false })).rejects.toThrow(
      /unknown subtype undefined after the Managed header/,
    );
  });

  // 【補足】ログ途中の空行も破損とみなして拒否する。
  it('refuses a blank line inside the log', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    await opened.authority.submitInput(inputCommand(fixture), inputRequest);
    await opened.release();

    const lines = await readLines(fixture);
    lines.splice(2, 0, '');
    await rewrite(fixture, lines);

    await expect(openAuthority(fixture, { create: false })).rejects.toThrow(
      /is blank/,
    );
  });
});

// 【補足】未コミット末尾の回復: LocalManagedSessionAuthority.recoverUncommittedTail() で、
// マーカーの無い末尾を切り捨ててコミット済みの部分から再開できることを検証する。
describe('managed session uncommitted tail recovery', () => {
  // 【補足】入力を 1 件コミットした後、マーカー無しのイベントを 1 行追記して「破れた末尾」を作る。
  // 戻り値はコミット済み部分のバイト数（回復時の切り詰め位置として使う）。
  async function seedTornTail(fixture: Fixture): Promise<number> {
    const opened = await openAuthority(fixture);
    await opened.authority.submitInput(inputCommand(fixture), inputRequest);
    await opened.release();
    const committedBytes = (await fs.stat(fixture.transcriptPath)).size;

    /* Append an event through a lease with no marker, the way a crash between
       the records and the marker would leave it. */
    // 日本語
    // レコードとマーカーの間でクラッシュした場合と同じように、マーカー無しのイベントをリース経由で追記する。
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: fixture.runtimeBaseDir,
      sessionId: fixture.sessionId,
      transcriptPath: fixture.transcriptPath,
    });
    await lease.appendJsonLine({
      uuid: 'orphan-1',
      parentUuid: null,
      sessionId: fixture.sessionId,
      timestamp: new Date().toISOString(),
      type: 'system',
      subtype: 'managed_session_event_v1',
      cwd: '/workspace',
      version: 'test',
      managedSession: {
        v: 1,
        sequence: 3,
        eventId: 'orphan-event',
        sessionKey: sessionKeyFor(fixture),
        kind: 'cancel.requested',
        occurredAt: 1,
        payload: {
          requestId: 'req-orphan',
          target: { turnId: 'turn-1' },
          reason: 'user',
          requestedBy: 'web_shell',
        },
      },
    });
    await lease.release();
    return committedBytes;
  }

  // 【補足】回復の一連の流れ: (1) 通常の open は未コミット末尾で失敗 → (2) recoverUncommittedTail で
  // 末尾を切り捨て（discardedBytes > 0）→ (3) 再度 open するとコミット済みの 2 イベントだけが見える
  // → (4) 同じリースのまま次の入力を sequence 3 から書ける → (5) 孤立イベントはファイルから消え、
  // 再オープン後は sequence 4 まで復元される。
  it('discards the tail and reopens on the committed prefix', async () => {
    const fixture = await createFixture();
    const committedBytes = await seedTornTail(fixture);
    const before = await readLines(fixture);
    expect(before).toHaveLength(6);

    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: fixture.runtimeBaseDir,
      sessionId: fixture.sessionId,
      transcriptPath: fixture.transcriptPath,
    });
    await expect(
      LocalManagedSessionAuthority.open({
        journal: LocalJsonlManagedSessionJournalStore.fromLease(
          lease,
          sessionKeyFor(fixture),
        ),
        sessionKey: sessionKeyFor(fixture),
        cwd: '/workspace',
        version: 'test',
      }),
    ).rejects.toThrow(ManagedSessionUncommittedTailError);

    const recovered = await LocalManagedSessionAuthority.recoverUncommittedTail(
      { lease, sessionKey: sessionKeyFor(fixture) },
    );
    expect(recovered.discardedBytes).toBeGreaterThan(0);

    const authority = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKeyFor(fixture),
      ),
      sessionKey: sessionKeyFor(fixture),
      cwd: '/workspace',
      version: 'test',
    });
    expect(authority.committedSequence).toBe(2);
    expect(authority.readEvents().map((event) => event.kind)).toEqual([
      'input.accepted',
      'wake.requested',
    ]);

    /* The writer stays usable: its pinned proof was rebuilt, so the next
       transaction continues from the recovered tail. */
    // 日本語
    // ライターは引き続き使える: 固定していた証明（pinned proof）が再構築されたので、
    // 次のトランザクションは回復後の末尾から続く。
    const receipt = await authority.submitInput(
      inputCommand(fixture, { commandId: 'cmd-after-recovery' }),
      { ...inputRequest, inputId: 'in-after' },
    );
    expect(receipt.firstSequence).toBe(3);
    await lease.release();

    expect((await fs.stat(fixture.transcriptPath)).size).toBeGreaterThan(
      committedBytes,
    );
    const after = await readLines(fixture);
    expect(after.filter((line) => line.includes('orphan-event'))).toHaveLength(
      0,
    );

    const reopened = await openAuthority(fixture, { create: false });
    expect(reopened.authority.committedSequence).toBe(4);
    await reopened.release();
  });

  // 【補足】切り捨てたバイト列は捨てずに診断用ファイル（diagnosticPath）へ保存され、
  // その大きさが discardedBytes と一致することを確認する（事後調査のため）。
  it('keeps the discarded bytes for diagnosis', async () => {
    const fixture = await createFixture();
    await seedTornTail(fixture);
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: fixture.runtimeBaseDir,
      sessionId: fixture.sessionId,
      transcriptPath: fixture.transcriptPath,
    });
    const recovered = await LocalManagedSessionAuthority.recoverUncommittedTail(
      { lease, sessionKey: sessionKeyFor(fixture) },
    );
    await lease.release();

    const kept = await fs.readFile(recovered.diagnosticPath, 'utf8');
    expect(kept).toContain('orphan-event');
    expect(Buffer.byteLength(kept, 'utf8')).toBe(recovered.discardedBytes);
  });

  // 【補足】未コミット末尾が無い健全なログに回復操作をすると拒否される（誤操作でデータを削らない）。
  it('refuses to recover a log with nothing uncommitted', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    await opened.authority.submitInput(inputCommand(fixture), inputRequest);
    await opened.release();

    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: fixture.runtimeBaseDir,
      sessionId: fixture.sessionId,
      transcriptPath: fixture.transcriptPath,
    });
    await expect(
      LocalManagedSessionAuthority.recoverUncommittedTail({
        lease,
        sessionKey: sessionKeyFor(fixture),
      }),
    ).rejects.toThrow(/no uncommitted tail to discard/);
    await lease.release();
  });

  // 【補足】リースの truncateTo はファイルサイズを超える位置や負の位置を拒否し、ファイルを変更しない。
  it('refuses a truncation past the end of the transcript', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    await opened.authority.submitInput(inputCommand(fixture), inputRequest);
    await opened.release();

    const size = (await fs.stat(fixture.transcriptPath)).size;
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: fixture.runtimeBaseDir,
      sessionId: fixture.sessionId,
      transcriptPath: fixture.transcriptPath,
    });
    await expect(lease.truncateTo(size + 1)).rejects.toThrow();
    await expect(lease.truncateTo(-1)).rejects.toThrow();
    expect((await fs.stat(fixture.transcriptPath)).size).toBe(size);
    await lease.release();
  });
});

// 【補足】実行エンジンの所有権: トランスクリプト先頭の session_execution_engine レコードで
// 「この Session は managed エンジンのもの」と記録し、旧形式（legacy）向けの操作
// （fork・rename・設定ガードなど）がこの Session を触らないようにする。
describe('managed session engine ownership', () => {
  // 【補足】readSessionTranscriptSnapshot（../services/session-transcript-reader.ts）が
  // engine: 'managed' を検証済みとして報告し、assertSessionExecutionEngine が legacy 前提の
  // 操作を拒否、managed 前提の操作は許可することを確認する。
  it('records managed ownership so legacy-only operations refuse the session', async () => {
    const fixture = await createFixture();
    const opened = await openAuthority(fixture);
    await opened.authority.submitInput(inputCommand(fixture), inputRequest);
    await opened.release();

    const snapshot = await readSessionTranscriptSnapshot(
      fixture.transcriptPath,
      fixture.sessionId,
    );
    expect(snapshot?.executionEngine).toMatchObject({
      status: 'verified',
      engine: 'managed',
      recorded: true,
    });

    /* Without this record the reader reports a verified legacy session, and
       fork, rename and the config guards would all operate on it. */
    // 日本語
    // このレコードが無いと、リーダーは検証済みの legacy Session と報告し、fork・rename・
    // 設定ガードがすべてこの Session に対して動作してしまう。
    expect(() =>
      assertSessionExecutionEngine(
        snapshot?.executionEngine,
        fixture.sessionId,
        'legacy',
      ),
    ).toThrow(/belongs to managed/);
    expect(() =>
      assertSessionExecutionEngine(
        snapshot?.executionEngine,
        fixture.sessionId,
        'managed',
      ),
    ).not.toThrow();
  });

  // 【補足】エンジンレコードだけ書いてヘッダーを書く前に中断した状態から、create 付きで開けば
  // ヘッダーを書き足して作成を完了できる（エンジンレコードは重複しない）。
  it('completes a create interrupted between the engine record and the header', async () => {
    const fixture = await createFixture();
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: fixture.runtimeBaseDir,
      sessionId: fixture.sessionId,
      transcriptPath: fixture.transcriptPath,
    });
    await lease.appendJsonLine({
      uuid: 'engine-only',
      parentUuid: null,
      sessionId: fixture.sessionId,
      timestamp: new Date().toISOString(),
      type: 'system',
      subtype: 'session_execution_engine',
      cwd: '/workspace',
      version: 'test',
      systemPayload: { version: 1, engine: 'managed' },
    });
    await lease.release();

    const opened = await openAuthority(fixture);
    expect(opened.authority.sessionHeader.engine).toBe('managed');
    await opened.release();

    const subtypes = (await readRecords(fixture)).map(
      (record) => record['subtype'],
    );
    expect(subtypes).toEqual([
      'session_execution_engine',
      'managed_session_header_v1',
    ]);
  });
});

// 【補足】最初のトランザクションがコミットされる前にクラッシュした場合の回復。
describe('managed session first transaction recovery', () => {
  // 【補足】コミット済み sequence が 0 のときに末尾を切り詰めても、ヘッダーまでは残す
  // （エンジンレコード + ヘッダーの 2 行に戻る）。その後は sequence 1 から正常に書ける。
  it('retains the header when the first transaction never committed', async () => {
    const fixture = await createFixture();
    const created = await openAuthority(fixture);
    await created.release();
    const prefixSize = (await fs.stat(fixture.transcriptPath)).size;

    /* No commit marker exists yet, so the committed sequence is still zero.
       Truncating to that offset would delete the header and leave a session
       that can never be opened again. */
    // 日本語
    // まだコミットマーカーが無いので、コミット済み sequence は 0 のまま。そのオフセットまで
    // 切り詰めるとヘッダーまで消え、二度と開けない Session が残ってしまう。
    const crashed = await SessionWriterLease.acquire({
      runtimeBaseDir: fixture.runtimeBaseDir,
      sessionId: fixture.sessionId,
      transcriptPath: fixture.transcriptPath,
    });
    await crashed.appendJsonLine({
      uuid: 'first-orphan',
      parentUuid: null,
      sessionId: fixture.sessionId,
      timestamp: new Date().toISOString(),
      type: 'system',
      subtype: 'managed_session_event_v1',
      cwd: '/workspace',
      version: 'test',
      managedSession: {
        v: 1,
        sequence: 1,
        eventId: 'first-orphan-event',
        sessionKey: sessionKeyFor(fixture),
        kind: 'input.accepted',
        occurredAt: 1,
        payload: {
          inputId: 'in-orphan',
          turnId: 'turn-orphan',
          source: 'web_shell',
          contentRef: ref(),
          deadline: null,
          admissionRef: ref(),
        },
      },
    });
    await crashed.release();

    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: fixture.runtimeBaseDir,
      sessionId: fixture.sessionId,
      transcriptPath: fixture.transcriptPath,
    });
    const recovered = await LocalManagedSessionAuthority.recoverUncommittedTail(
      { lease, sessionKey: sessionKeyFor(fixture) },
    );
    expect(recovered.discardedBytes).toBeGreaterThan(0);

    expect((await fs.stat(fixture.transcriptPath)).size).toBe(prefixSize);
    expect((await readRecords(fixture)).map((r) => r['subtype'])).toEqual([
      'session_execution_engine',
      'managed_session_header_v1',
    ]);

    const authority = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKeyFor(fixture),
      ),
      sessionKey: sessionKeyFor(fixture),
      cwd: '/workspace',
      version: 'test',
    });
    expect(authority.committedSequence).toBe(0);
    expect(authority.sessionHeader.engine).toBe('managed');
    const receipt = await authority.submitInput(
      inputCommand(fixture),
      inputRequest,
    );
    expect(receipt.firstSequence).toBe(1);
    await lease.release();
  });

  // 【補足】ヘッダーが無くいきなりコミットマーカーがあるログは、残すべき接頭部分が無いので回復も拒否する。
  it('refuses recovery when there is no prefix to retain', async () => {
    const fixture = await createFixture();
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: fixture.runtimeBaseDir,
      sessionId: fixture.sessionId,
      transcriptPath: fixture.transcriptPath,
    });
    await lease.appendJsonLine({
      uuid: 'headerless',
      parentUuid: null,
      sessionId: fixture.sessionId,
      timestamp: new Date().toISOString(),
      type: 'system',
      subtype: 'managed_session_commit_v1',
      cwd: '/workspace',
      version: 'test',
      managedSession: {
        transactionId: 'tx-1',
        commandId: 'cmd-1',
        operation: 'submitInput',
        contentDigest: DIGEST,
        firstSequence: 1,
        lastSequence: 1,
        eventCount: 1,
        eventsDigest: DIGEST,
        previousCommitDigest: null,
      },
    });
    await expect(
      LocalManagedSessionAuthority.recoverUncommittedTail({
        lease,
        sessionKey: sessionKeyFor(fixture),
      }),
    ).rejects.toThrow(/precedes the Managed header/);
    await lease.release();
  });
});

// 【補足】停止中の書き込みバリア: Managed Session は close() 時にライターロックを削除せず
// 「封印（seal）」してコミット証明（どこまでコミットされたか + ハッシュ）を残す。
// 次に開くときは acquireWriter で封印を引き継ぎ（takeover）、証明と実ファイルを照合する。
// これにより、旧形式のライターが勝手にロックを取ってログを書き換えることを防ぐ。
describe('managed session write barrier at rest', () => {
  // 【補足】実際のリソースストアに定義・ルートスナップショット・入力本体を publish し、入力を
  // 1 件コミットしてから close()（封印）した Session を用意する。
  async function seedSealedSession(fixture: Fixture): Promise<void> {
    const lease = await LocalManagedSessionAuthority.acquireWriter({
      runtimeBaseDir: fixture.runtimeBaseDir,
      sessionId: fixture.sessionId,
      transcriptPath: fixture.transcriptPath,
    });
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: fixture.runtimeBaseDir,
      sessionKey: sessionKeyFor(fixture),
    });
    const authority = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKeyFor(fixture),
      ),
      sessionKey: sessionKeyFor(fixture),
      cwd: '/workspace',
      version: 'test',
      create: {
        definitionRef: await resources.publish(
          'managed-session-definition',
          Buffer.from('{}'),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-session-root-snapshot',
          Buffer.from('{}'),
        ),
        createdBy: 'daemon',
      },
    });
    await authority.submitInput(inputCommand(fixture), {
      ...inputRequest,
      contentRef: await resources.publish('managed-test', Buffer.from('input')),
      admissionRef: await resources.publish(
        'managed-test',
        Buffer.from('admission'),
      ),
    });
    await authority.close();
  }

  // 【補足】通常の SessionWriterLease.acquire（封印を引き継げないライター）は、封印済み
  // トランスクリプトの取得を拒否される。ログは 5 行のまま。
  it('declines a writer that cannot take over the seal', async () => {
    const fixture = await createFixture();
    await seedSealedSession(fixture);

    /* Releasing would have removed the lock outright, letting any writer
       acquire the transcript and append legacy records into the authoritative
       log -- after which the authority could not reopen it at all. */
    // 日本語
    // もし close が単にロックを解放していたら、任意のライターがトランスクリプトを取得して
    // 権威あるログに legacy レコードを追記できてしまい、その後 authority はそれを全く開けなくなる。
    await expect(
      SessionWriterLease.acquire({
        runtimeBaseDir: fixture.runtimeBaseDir,
        sessionId: fixture.sessionId,
        transcriptPath: fixture.transcriptPath,
      }),
    ).rejects.toThrow(/conflict|in use|another/i);

    expect(await readLines(fixture)).toHaveLength(5);
  });

  // 【補足】acquireWriter（Managed 用の取得）なら封印を引き継いで開け、続けて書き込める
  // （sequence 3 から）。再度封印・引き継ぎしても sequence 4 まで復元される。
  it('lets the managed writer take over its own seal and continue', async () => {
    const fixture = await createFixture();
    await seedSealedSession(fixture);

    const lease = await LocalManagedSessionAuthority.acquireWriter({
      runtimeBaseDir: fixture.runtimeBaseDir,
      sessionId: fixture.sessionId,
      transcriptPath: fixture.transcriptPath,
    });
    const authority = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKeyFor(fixture),
      ),
      sessionKey: sessionKeyFor(fixture),
      cwd: '/workspace',
      version: 'test',
    });
    expect(authority.committedSequence).toBe(2);
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: fixture.runtimeBaseDir,
      sessionKey: sessionKeyFor(fixture),
    });
    const receipt = await authority.submitInput(
      inputCommand(fixture, { commandId: 'cmd-after-seal' }),
      {
        ...inputRequest,
        inputId: 'in-after-seal',
        contentRef: await resources.publish(
          'managed-test',
          Buffer.from('after-seal input'),
        ),
        admissionRef: await resources.publish(
          'managed-test',
          Buffer.from('after-seal admission'),
        ),
      },
    );
    expect(receipt.firstSequence).toBe(3);
    await authority.close();

    const reopenLease = await LocalManagedSessionAuthority.acquireWriter({
      runtimeBaseDir: fixture.runtimeBaseDir,
      sessionId: fixture.sessionId,
      transcriptPath: fixture.transcriptPath,
    });
    const reopened = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        reopenLease,
        sessionKeyFor(fixture),
      ),
      sessionKey: sessionKeyFor(fixture),
      cwd: '/workspace',
      version: 'test',
    });
    expect(reopened.committedSequence).toBe(4);
    await reopened.close();
  });

  // 【補足】封印後にトランスクリプトへ行が追記されていたら、証明と一致しないので引き継ぎを拒否する。
  it('refuses a takeover when the sealed transcript was altered', async () => {
    const fixture = await createFixture();
    await seedSealedSession(fixture);

    await fs.appendFile(
      fixture.transcriptPath,
      `${JSON.stringify({
        uuid: 'intruder',
        parentUuid: null,
        sessionId: fixture.sessionId,
        timestamp: new Date().toISOString(),
        type: 'user',
      })}\n`,
      'utf8',
    );

    await expect(
      LocalManagedSessionAuthority.acquireWriter({
        runtimeBaseDir: fixture.runtimeBaseDir,
        sessionId: fixture.sessionId,
        transcriptPath: fixture.transcriptPath,
      }),
    ).rejects.toThrow();
  });
});

// 【補足】Harness チェックポイント: モデル実行の途中状態（会話・保留中ツール等）を永続化したもの。
// プロセス再起動後に Harness を「どこから再開できるか」を決める根拠になる。
// - restoreBasis(): 'initial'（まだ実行していない）/ 'checkpoint'（最新チェックポイントから再開）/
//   'blocked'（実行したのにチェックポイントが無く再開不能）
// - harnessRunAuthorization(): チェックポイント本体を実際に読んで解析し、'runnable' / 'initial' /
//   'blocked'（理由付き: missing_state, opaque_state, identity_mismatch, invalid_state, missing_checkpoint）を返す
// - commitTurnComplete(): ターン完了（turn.settled）と次ターン用チェックポイントを 1 トランザクションで書く
// 後半は「読み手（コールドリーダー）が復元できない本体を書き込み時点で拒否する」フェンスの検証。
// checkpointId は authority が割り当て、checkpoint.committed イベントの sequence に基づく `ckpt-<n>` になる。
describe('managed session checkpoints', () => {
  const HOLDS = {
    class: 'harness',
    activation: { activationId: 'act-1', epoch: 1 },
  } as const;

  interface CheckpointHarness {
    fixture: Fixture;
    authority: LocalManagedSessionAuthority;
    store: LocalManagedSessionResourceStore;
    close(): Promise<void>;
  }

  // 【補足】HOLDS は act-1/epoch 1 を保持する Harness としての書き込み主体。
  // openWithResources は実際のリソースストアと acquireWriter（封印対応のライター取得）で authority を
  // 開く。チェックポイント本体や結果レコードを実際に publish / read するテストのために使う。
  async function openWithResources(
    fixture: Fixture,
    options: { create?: boolean } = {},
  ): Promise<CheckpointHarness> {
    const store = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: fixture.runtimeBaseDir,
      sessionKey: sessionKeyFor(fixture),
    });
    const lease = await LocalManagedSessionAuthority.acquireWriter({
      runtimeBaseDir: fixture.runtimeBaseDir,
      sessionId: fixture.sessionId,
      transcriptPath: fixture.transcriptPath,
    });
    const authority = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKeyFor(fixture),
      ),
      sessionKey: sessionKeyFor(fixture),
      cwd: '/workspace',
      version: 'test',
      resources: store,
      ...(options.create === false
        ? {}
        : {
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
          }),
    });
    return {
      fixture,
      authority,
      store,
      close: () => authority.close(),
    };
  }

  // 【補足】coordinator として act-1/epoch 1 の activation を指定 sequence でコミットする。
  // installRef は実在するリソースとして publish しておく（参照検証を通すため）。
  async function activate(
    harness: CheckpointHarness,
    sequence: number,
  ): Promise<void> {
    await harness.authority.appendExecution(
      inputCommand(harness.fixture, {
        operation: 'claimActivation',
        commandId: `cmd-act-${sequence}`,
      }),
      [
        {
          v: 1,
          sequence,
          eventId: `evt-act-${sequence}`,
          sessionKey: sessionKeyFor(harness.fixture),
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
            installRef: await harness.store.publish(
              'managed-test',
              Buffer.from('install'),
            ),
            boundaryRef: null,
          },
        },
      ],
      { class: 'coordinator' },
    );
  }

  function modelAttempt(fixture: Fixture, sequence: number) {
    return {
      v: 1,
      sequence,
      eventId: `evt-model-${sequence}`,
      sessionKey: sessionKeyFor(fixture),
      kind: 'model.attempt',
      occurredAt: 1,
      subject: {
        type: 'activation',
        scopeId: 'act-1',
        activationId: 'act-1',
        epoch: 1,
      },
      payload: {
        attemptId: `att-${sequence}`,
        routeRef: ref(),
        inputCheckpointRef: null,
        state: 'started',
        usageRef: null,
      },
    };
  }

  // 【補足】実行が一度も無い Session は 'initial'。入力を受け付けただけでは実行の継続とはみなさず
  // 'initial' のまま。restoreBundle（復元に必要な情報一式）も initial / 参照 null / ok になる。
  it('treats a session with no execution as an initial basis', async () => {
    const harness = await openWithResources(await createFixture());
    expect(harness.authority.restoreBasis()).toBe('initial');
    expect(harness.authority.latestCheckpoint).toBeUndefined();
    await harness.authority.submitInput(
      inputCommand(harness.fixture),
      inputRequest,
    );
    /* Accepted input is not execution continuation. */
    // 受け付けただけの入力は、実行の継続ではない。
    expect(harness.authority.restoreBasis()).toBe('initial');
    await expect(harness.authority.restoreBundle()).resolves.toMatchObject({
      formatVersion: MANAGED_SESSION_FORMAT_VERSION,
      sessionKey: sessionKeyFor(harness.fixture),
      engine: 'managed',
      restoreBasis: 'initial',
      checkpointRef: null,
      restoreProofRef: null,
      recoveryStatus: 'ok',
    });
    await harness.close();
  });

  // 【補足】model.attempt（実行）があるのにチェックポイントが無いと 'blocked'。途中状態が
  // 分からないまま再開すると二重実行などが起きうるため、復元を止める。
  it('blocks recovery when execution ran without a checkpoint', async () => {
    const harness = await openWithResources(await createFixture());
    await harness.authority.submitInput(
      inputCommand(harness.fixture),
      inputRequest,
    );
    await activate(harness, 3);
    await harness.authority.appendExecution(
      inputCommand(harness.fixture, {
        operation: 'appendExecution',
        commandId: 'cmd-model',
      }),
      [modelAttempt(harness.fixture, 4)],
      HOLDS,
    );
    expect(harness.authority.restoreBasis()).toBe('blocked');
    await expect(harness.authority.restoreBundle()).resolves.toMatchObject({
      restoreBasis: null,
      checkpointRef: null,
      restoreProofRef: null,
      recoveryStatus: 'blocked',
    });
    await harness.close();
  });

  // 【補足】チェックポイントをコミットすると coveredSequence（どの sequence までを反映したか）=3、
  // 前チェックポイントなし、restoreBasis が 'checkpoint' になり、本体をそのまま読み戻せる。
  it('commits a checkpoint and reads its state back', async () => {
    const harness = await openWithResources(await createFixture());
    await harness.authority.submitInput(
      inputCommand(harness.fixture),
      inputRequest,
    );
    await activate(harness, 3);

    const state = Buffer.from('{"turn":1,"pending":[]}', 'utf8');
    const committed = await harness.authority.commitCheckpoint(
      inputCommand(harness.fixture, {
        operation: 'commitCheckpoint',
        commandId: 'cmd-ckpt-1',
      }),
      { state, boundary: null },
      HOLDS,
    );
    expect(committed.checkpoint.coveredSequence).toBe(3);
    expect(committed.checkpoint.previousCheckpointId).toBeNull();
    expect(committed.checkpoint.boundary).toBeNull();
    expect(harness.authority.restoreBasis()).toBe('checkpoint');
    expect(await harness.authority.readCheckpointState()).toEqual(state);
    await harness.close();
  });

  // 【補足】2 つ目のチェックポイントは 1 つ目の ID を previousCheckpointId に持つ（連鎖）。
  // 再オープン後は最新（2 つ目）とその境界（before_model）・本体が復元される。
  it('chains each checkpoint and recovers the newest after a cold reopen', async () => {
    const fixture = await createFixture();
    const first = await openWithResources(fixture);
    await first.authority.submitInput(inputCommand(fixture), {
      ...inputRequest,
      contentRef: await first.store.publish(
        'managed-test',
        Buffer.from('input'),
      ),
      admissionRef: await first.store.publish(
        'managed-test',
        Buffer.from('admission'),
      ),
    });
    await activate(first, 3);
    const one = await first.authority.commitCheckpoint(
      inputCommand(fixture, {
        operation: 'commitCheckpoint',
        commandId: 'cmd-ckpt-1',
      }),
      { state: Buffer.from('first', 'utf8'), boundary: null },
      HOLDS,
    );
    const two = await first.authority.commitCheckpoint(
      inputCommand(fixture, {
        operation: 'commitCheckpoint',
        commandId: 'cmd-ckpt-2',
      }),
      { state: Buffer.from('second', 'utf8'), boundary: 'before_model' },
      HOLDS,
    );
    expect(two.checkpoint.previousCheckpointId).toBe(
      one.checkpoint.checkpointId,
    );
    await first.close();

    const reopened = await openWithResources(fixture, { create: false });
    expect(reopened.authority.restoreBasis()).toBe('checkpoint');
    expect(reopened.authority.latestCheckpoint?.checkpointId).toBe(
      two.checkpoint.checkpointId,
    );
    expect(reopened.authority.latestCheckpoint?.boundary).toBe('before_model');
    expect(await reopened.authority.readCheckpointState()).toEqual(
      Buffer.from('second', 'utf8'),
    );
    await reopened.close();
  });

  // 【補足】チェックポイントを書けるのは現在の activation を保持する Harness だけ。
  // trusted_entry や別 activation（act-9）からのコミットは拒否される。
  it('lets only the current harness commit a checkpoint', async () => {
    const harness = await openWithResources(await createFixture());
    await harness.authority.submitInput(
      inputCommand(harness.fixture),
      inputRequest,
    );
    await activate(harness, 3);
    await expect(
      harness.authority.commitCheckpoint(
        inputCommand(harness.fixture, {
          operation: 'commitCheckpoint',
          commandId: 'cmd-ckpt-entry',
        }),
        { state: Buffer.from('x', 'utf8'), boundary: null },
        { class: 'trusted_entry' },
      ),
    ).rejects.toThrow(/only the current harness/);
    await expect(
      harness.authority.commitCheckpoint(
        inputCommand(harness.fixture, {
          operation: 'commitCheckpoint',
          commandId: 'cmd-ckpt-stale',
        }),
        { state: Buffer.from('x', 'utf8'), boundary: null },
        { class: 'harness', activation: { activationId: 'act-9', epoch: 1 } },
      ),
    ).rejects.toThrow(/is not the committed activation/);
    await harness.close();
  });

  // 【補足】チェックポイント本体ファイルを削除すると、空状態として扱わずに明示的なエラーになる:
  // readCheckpointState は例外、harnessRunAuthorization は blocked/missing_state、
  // restoreBundle は recoveryStatus: 'blocked'。黙って空から再開すると会話が失われるため。
  it('surfaces a missing checkpoint body instead of an empty state', async () => {
    const harness = await openWithResources(await createFixture());
    await harness.authority.submitInput(
      inputCommand(harness.fixture),
      inputRequest,
    );
    await activate(harness, 3);
    const committed = await harness.authority.commitCheckpoint(
      inputCommand(harness.fixture, {
        operation: 'commitCheckpoint',
        commandId: 'cmd-ckpt-1',
      }),
      { state: Buffer.from('state', 'utf8'), boundary: null },
      HOLDS,
    );
    await fs.rm(
      path.join(
        harness.store.sessionRoot,
        committed.checkpoint.stateRef.kind,
        committed.checkpoint.stateRef.resourceId,
      ),
    );
    await expect(harness.authority.readCheckpointState()).rejects.toThrow(
      /is not present for session/,
    );
    await expect(harness.authority.harnessRunAuthorization()).resolves.toEqual({
      status: 'blocked',
      reason: 'missing_state',
      message: expect.stringMatching(/is not present for session/),
    });
    await expect(harness.authority.restoreBundle()).resolves.toMatchObject({
      restoreBasis: 'checkpoint',
      checkpointRef: committed.checkpoint.stateRef,
      restoreProofRef: null,
      recoveryStatus: 'blocked',
    });
    await harness.close();
  });

  // 【補足】正しい形式（v1）の初期チェックポイント本体を作るヘルパー。overrides で一部の識別情報を
  // 上書きして、不一致ケースを作るのに使う。`Parameters<typeof f>[0]` は「関数 f の第 1 引数の型」を
  // 取り出す TypeScript のユーティリティ型。
  function initialV1State(
    fixture: Fixture,
    overrides: Partial<
      Parameters<typeof createInitialHarnessCheckpoint>[0]
    > = {},
  ) {
    return encodeHarnessCheckpointV1(
      createInitialHarnessCheckpoint({
        sessionKey: sessionKeyFor(fixture),
        checkpointId: 'ckpt-4',
        coveredSequence: 3,
        activationId: 'act-1',
        turnId: 'turn-1',
        promptId: null,
        definitionRevision: 'def-1',
        configRevision: 'cfg-1',
        inputDigest: DIGEST,
        previousCheckpointId: null,
        ...overrides,
      }),
    );
  }

  // 【補足】JSON でない不透明なバイト列のチェックポイントは、restoreBasis 上は 'checkpoint' だが、
  // 実行許可は blocked/opaque_state（解析できないので再開できない）。
  it('does not treat an opaque checkpoint blob as runnable', async () => {
    const harness = await openWithResources(await createFixture());
    await harness.authority.submitInput(
      inputCommand(harness.fixture),
      inputRequest,
    );
    await activate(harness, 3);
    await harness.authority.commitCheckpoint(
      inputCommand(harness.fixture, {
        operation: 'commitCheckpoint',
        commandId: 'cmd-ckpt-opaque',
      }),
      { state: Buffer.from('first', 'utf8'), boundary: null },
      HOLDS,
    );
    expect(harness.authority.restoreBasis()).toBe('checkpoint');
    await expect(harness.authority.harnessRunAuthorization()).resolves.toEqual({
      status: 'blocked',
      reason: 'opaque_state',
      message: expect.stringMatching(/JSON/),
    });
    await expect(harness.authority.restoreBundle()).resolves.toMatchObject({
      restoreBasis: 'checkpoint',
      restoreProofRef: null,
      recoveryStatus: 'blocked',
    });
    expect(
      (await harness.authority.restoreBundle()).checkpointRef,
    ).not.toBeNull();
    await harness.close();
  });

  // 【補足】識別情報が一致する v1 チェックポイント（9 グループの構造を持つ形式）なら 'runnable' で、
  // 解析済みのチェックポイントが返り、restoreBundle も ok になる。
  it('authorizes a matching nine-group v1 checkpoint as runnable', async () => {
    const harness = await openWithResources(await createFixture());
    await harness.authority.submitInput(
      inputCommand(harness.fixture),
      inputRequest,
    );
    await activate(harness, 3);
    const checkpoint = createInitialHarnessCheckpoint({
      sessionKey: sessionKeyFor(harness.fixture),
      checkpointId: 'ckpt-4',
      coveredSequence: 3,
      activationId: 'act-1',
      turnId: 'turn-1',
      promptId: null,
      definitionRevision: 'def-1',
      configRevision: 'cfg-1',
      inputDigest: DIGEST,
      previousCheckpointId: null,
    });
    const committed = await harness.authority.commitCheckpoint(
      inputCommand(harness.fixture, {
        operation: 'commitCheckpoint',
        commandId: 'cmd-ckpt-v1',
      }),
      { state: encodeHarnessCheckpointV1(checkpoint), boundary: null },
      HOLDS,
    );
    expect(committed.checkpoint.checkpointId).toBe('ckpt-4');
    expect(committed.checkpoint.coveredSequence).toBe(3);
    expect(harness.authority.restoreBasis()).toBe('checkpoint');
    await expect(harness.authority.harnessRunAuthorization()).resolves.toEqual({
      status: 'runnable',
      checkpoint,
    });
    await expect(harness.authority.restoreBundle()).resolves.toMatchObject({
      restoreBasis: 'checkpoint',
      checkpointRef: committed.checkpoint.stateRef,
      restoreProofRef: null,
      recoveryStatus: 'ok',
    });
    await harness.close();
  });

  // 【補足】Harness が古い・誤った識別情報（checkpointId=ckpt-99, coveredSequence=0, 前 ID=ckpt-1）で
  // 本体を作っても、authority が割り当てた正しい値（ckpt-4, 3, null）に揃えて保存する。
  // 保存された本体を解析しても揃った値になっており、runnable と判定される。
  it('aligns stale v1 coverage to the assigned checkpoint identity', async () => {
    const harness = await openWithResources(await createFixture());
    await harness.authority.submitInput(
      inputCommand(harness.fixture),
      inputRequest,
    );
    await activate(harness, 3);
    const committed = await harness.authority.commitCheckpoint(
      inputCommand(harness.fixture, {
        operation: 'commitCheckpoint',
        commandId: 'cmd-ckpt-stale-coverage',
      }),
      {
        state: initialV1State(harness.fixture, {
          checkpointId: 'ckpt-99',
          coveredSequence: 0,
          previousCheckpointId: 'ckpt-1',
        }),
        boundary: null,
      },
      HOLDS,
    );
    expect(committed.checkpoint.checkpointId).toBe('ckpt-4');
    expect(committed.checkpoint.coveredSequence).toBe(3);
    expect(committed.checkpoint.previousCheckpointId).toBeNull();
    const parsed = parseHarnessCheckpointV1(
      (await harness.authority.readCheckpointState())!,
    );
    expect(parsed.identity.checkpointId).toBe('ckpt-4');
    expect(parsed.identity.coveredSequence).toBe(3);
    expect(parsed.identity.previousCheckpointId).toBeNull();
    expect(parsed.resume.throughSequence).toBe(3);
    await expect(
      harness.authority.harnessRunAuthorization(),
    ).resolves.toMatchObject({
      status: 'runnable',
      checkpoint: parsed,
    });
    await harness.close();
  });

  // 【補足】本体の sessionKey が別 Session のものなら blocked/identity_mismatch（他 Session の状態で再開しない）。
  it('blocks a v1 checkpoint whose sessionKey does not match', async () => {
    const harness = await openWithResources(await createFixture());
    await harness.authority.submitInput(
      inputCommand(harness.fixture),
      inputRequest,
    );
    await activate(harness, 3);
    await harness.authority.commitCheckpoint(
      inputCommand(harness.fixture, {
        operation: 'commitCheckpoint',
        commandId: 'cmd-ckpt-mismatch',
      }),
      {
        state: initialV1State(harness.fixture, {
          sessionKey: {
            ...sessionKeyFor(harness.fixture),
            sessionId: 'other-session',
          },
        }),
        boundary: null,
      },
      HOLDS,
    );
    expect(harness.authority.restoreBasis()).toBe('checkpoint');
    await expect(
      harness.authority.harnessRunAuthorization(),
    ).resolves.toMatchObject({
      status: 'blocked',
      reason: 'identity_mismatch',
    });
    await harness.close();
  });

  // 【補足】schemaVersion はあるが中身が不完全な JSON は blocked/invalid_state。
  it('blocks a versioned but unparseable checkpoint as invalid_state', async () => {
    const harness = await openWithResources(await createFixture());
    await harness.authority.submitInput(
      inputCommand(harness.fixture),
      inputRequest,
    );
    await activate(harness, 3);
    await harness.authority.commitCheckpoint(
      inputCommand(harness.fixture, {
        operation: 'commitCheckpoint',
        commandId: 'cmd-ckpt-invalid',
      }),
      {
        state: Buffer.from(
          JSON.stringify({ identity: { schemaVersion: 1 } }),
          'utf8',
        ),
        boundary: null,
      },
      HOLDS,
    );
    expect(harness.authority.restoreBasis()).toBe('checkpoint');
    await expect(harness.authority.harnessRunAuthorization()).resolves.toEqual({
      status: 'blocked',
      reason: 'invalid_state',
      message: expect.stringMatching(/identity/),
    });
    await harness.close();
  });

  // 【補足】未使用の Session（入力受付後も含む）は 'initial' で、チェックポイント無しで最初から実行してよい。
  it('authorizes an unused session as initial, not runnable', async () => {
    const harness = await openWithResources(await createFixture());
    expect(harness.authority.restoreBasis()).toBe('initial');
    await expect(harness.authority.harnessRunAuthorization()).resolves.toEqual({
      status: 'initial',
    });
    await harness.authority.submitInput(
      inputCommand(harness.fixture),
      inputRequest,
    );
    await expect(harness.authority.harnessRunAuthorization()).resolves.toEqual({
      status: 'initial',
    });
    await harness.close();
  });

  // 【補足】実行済みでチェックポイントが無い場合の実行許可は blocked/missing_checkpoint。
  it('blocks continuation without a checkpoint as missing_checkpoint', async () => {
    const harness = await openWithResources(await createFixture());
    await harness.authority.submitInput(
      inputCommand(harness.fixture),
      inputRequest,
    );
    await activate(harness, 3);
    await harness.authority.appendExecution(
      inputCommand(harness.fixture, {
        operation: 'appendExecution',
        commandId: 'cmd-model',
      }),
      [modelAttempt(harness.fixture, 4)],
      HOLDS,
    );
    expect(harness.authority.restoreBasis()).toBe('blocked');
    await expect(harness.authority.harnessRunAuthorization()).resolves.toEqual({
      status: 'blocked',
      reason: 'missing_checkpoint',
    });
    await harness.close();
  });

  // 【補足】commitTurnComplete の正常系。v1 チェックポイント（ckpt-4）の後、ターン結果レコードを
  // publish してターンを完了させると:
  //   - sequence 5 に turn.settled、6 に checkpoint.committed が 1 トランザクションで書かれる
  //   - 新チェックポイントは ckpt-6、coveredSequence 4、前は ckpt-4、境界は HARNESS_TURN_COMPLETE_BOUNDARY
  //   - state コールバックは authority が決めた identity と前チェックポイントを受け取り、
  //     createNextTurnReadyHarnessCheckpoint で「次ターンのモデル呼び出し前（before_model）」状態を作る
  // ターン完了と再開地点が別々にコミットされると、間でクラッシュしたときに再開地点がずれるため 1 トランザクションにする。
  it('commits turn.settled with the next-turn checkpoint in one transaction', async () => {
    const harness = await openWithResources(await createFixture());
    await harness.authority.submitInput(
      inputCommand(harness.fixture),
      inputRequest,
    );
    await activate(harness, 3);
    const first = createInitialHarnessCheckpoint({
      sessionKey: sessionKeyFor(harness.fixture),
      checkpointId: 'ckpt-4',
      coveredSequence: 3,
      activationId: 'act-1',
      turnId: null,
      promptId: null,
      definitionRevision: 'def-1',
      configRevision: 'cfg-1',
      inputDigest: DIGEST,
      previousCheckpointId: null,
    });
    await harness.authority.commitCheckpoint(
      inputCommand(harness.fixture, {
        operation: 'commitCheckpoint',
        commandId: 'cmd-ckpt-v1',
      }),
      { state: encodeHarnessCheckpointV1(first), boundary: null },
      HOLDS,
    );
    const resultRef = await harness.store.publish(
      'managed-turn-result',
      Buffer.from(
        JSON.stringify({
          uuid: 'rec-turn-1',
          parentUuid: null,
          sessionId: harness.fixture.sessionId,
          timestamp: new Date(1).toISOString(),
          type: 'system',
          subtype: 'turn_result',
          cwd: '/workspace',
          version: 'test',
          systemPayload: {
            promptId: 'turn-1',
            state: 'completed',
            stopReason: 'end_turn',
          },
        }),
        'utf8',
      ),
    );
    const committed = await harness.authority.commitTurnComplete(
      inputCommand(harness.fixture, {
        operation: 'settleTurn',
        commandId: 'cmd-turn-1',
      }),
      {
        turn: {
          turnId: 'turn-1',
          outcome: 'completed',
          stopReason: 'end_turn',
          resultRef,
          occurredAt: 1,
          eventId: 'turn:turn-1',
        },
        boundary: HARNESS_TURN_COMPLETE_BOUNDARY,
        state: (identity, previous) =>
          encodeHarnessCheckpointV1(
            createNextTurnReadyHarnessCheckpoint({
              previous,
              ...identity,
              activationId: HOLDS.activation.activationId,
              turnId: 'turn-1',
              promptId: 'turn-1',
            }),
          ),
      },
      HOLDS,
    );

    expect(committed.receipt.firstSequence).toBe(5);
    expect(committed.receipt.lastSequence).toBe(6);
    expect(committed.checkpoint.checkpointId).toBe('ckpt-6');
    expect(committed.checkpoint.coveredSequence).toBe(4);
    expect(committed.checkpoint.previousCheckpointId).toBe('ckpt-4');
    expect(committed.checkpoint.boundary).toBe(HARNESS_TURN_COMPLETE_BOUNDARY);

    const events = harness.authority.readEvents();
    expect(events[4]?.kind).toBe('turn.settled');
    expect(events[5]?.kind).toBe('checkpoint.committed');
    expect(
      parseHarnessCheckpointV1(
        (await harness.authority.readCheckpointState())!,
      ),
    ).toMatchObject({
      continuation: { phase: 'before_model' },
      identity: {
        checkpointId: 'ckpt-6',
        coveredSequence: 4,
        previousCheckpointId: 'ckpt-4',
        turnId: 'turn-1',
      },
    });
    await expect(
      harness.authority.harnessRunAuthorization(),
    ).resolves.toMatchObject({ status: 'runnable' });
    await harness.close();
  });

  // 【補足】ターン結果の本体が、トランスクリプトの読み手（reader）が解釈できるレコード形式
  // （uuid・sessionId・timestamp 等を持つ）でなければ拒否し、何もコミットしない。
  it('rejects a turn-complete whose result body is not a reader-facing record', async () => {
    const harness = await openWithResources(await createFixture());
    await harness.authority.submitInput(
      inputCommand(harness.fixture),
      inputRequest,
    );
    await activate(harness, 3);
    const first = createInitialHarnessCheckpoint({
      sessionKey: sessionKeyFor(harness.fixture),
      checkpointId: 'ckpt-4',
      coveredSequence: 3,
      activationId: 'act-1',
      turnId: null,
      promptId: null,
      definitionRevision: 'def-1',
      configRevision: 'cfg-1',
      inputDigest: DIGEST,
      previousCheckpointId: null,
    });
    await harness.authority.commitCheckpoint(
      inputCommand(harness.fixture, {
        operation: 'commitCheckpoint',
        commandId: 'cmd-ckpt-v1',
      }),
      { state: encodeHarnessCheckpointV1(first), boundary: null },
      HOLDS,
    );
    const resultRef = await harness.store.publish(
      'managed-turn-result',
      Buffer.from('{"state":"completed"}', 'utf8'),
    );
    const before = harness.authority.committedSequence;
    await expect(
      harness.authority.commitTurnComplete(
        inputCommand(harness.fixture, {
          operation: 'settleTurn',
          commandId: 'cmd-turn-invalid-body',
        }),
        {
          turn: {
            turnId: 'turn-1',
            outcome: 'completed',
            stopReason: 'end_turn',
            resultRef,
            occurredAt: 1,
            eventId: 'turn:turn-1',
          },
          boundary: HARNESS_TURN_COMPLETE_BOUNDARY,
          state: (identity, previous) =>
            encodeHarnessCheckpointV1(
              createNextTurnReadyHarnessCheckpoint({
                previous,
                ...identity,
                activationId: HOLDS.activation.activationId,
                turnId: 'turn-1',
                promptId: 'turn-1',
              }),
            ),
        },
        HOLDS,
      ),
    ).rejects.toThrow(
      /invalid reader-facing record: Skipped a transcript record with invalid identity fields\./,
    );
    expect(harness.authority.committedSequence).toBe(before);
    await harness.close();
  });

  // 【補足】入力受付・activation・v1 チェックポイントまで済ませ、commitTurnComplete を呼べる状態にする。
  // turnResultBody は正しいターン結果レコード本体を作り、overrides で一部を壊すために使う。
  async function openRunnableHarness(): Promise<CheckpointHarness> {
    const harness = await openWithResources(await createFixture());
    await harness.authority.submitInput(
      inputCommand(harness.fixture),
      inputRequest,
    );
    await activate(harness, 3);
    await harness.authority.commitCheckpoint(
      inputCommand(harness.fixture, {
        operation: 'commitCheckpoint',
        commandId: 'cmd-ckpt-v1',
      }),
      { state: initialV1State(harness.fixture), boundary: null },
      HOLDS,
    );
    return harness;
  }

  function turnResultBody(overrides: Record<string, unknown> = {}): Buffer {
    return Buffer.from(
      JSON.stringify({
        uuid: 'rec-turn-1',
        parentUuid: null,
        sessionId: 'managed-session',
        timestamp: new Date(1).toISOString(),
        type: 'system',
        subtype: 'turn_result',
        cwd: '/workspace',
        version: 'test',
        systemPayload: {
          promptId: 'turn-1',
          state: 'completed',
          stopReason: 'end_turn',
        },
        ...overrides,
      }),
      'utf8',
    );
  }

  // 【補足】不正なターン結果本体のパターン集（it.each で 1 件ずつ実行）。別 Session のレコード、
  // 制御文字（ANSI エスケープ \x1b）入りの巨大な sessionId、cwd / version の欠落、不正な message、
  // JSON でないバイト列、65 段の深いラッパーで形を隠したもの。いずれも 'invalid reader-facing record' と
  // 個別の詳細メッセージで拒否され、sequence は変わらない。assertMessage があるケースでは、
  // エラーメッセージから制御文字が除去され長さが制限されていること（ログ汚染の防止）も確認する。
  it.each([
    {
      label: 'a record from another session',
      body: () =>
        turnResultBody({
          sessionId: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
        }),
      detail: (resultRef: ManagedSessionDurableRef) =>
        `turn result resource ${resultRef.resourceId} contains an invalid reader-facing record: it belongs to session f47ac10b-58cc-4372-a567-0e02b2c3d479, not managed-session.`,
    },
    {
      label: 'a record whose sessionId carries control bytes',
      body: () =>
        turnResultBody({
          sessionId: '\x1b[2J' + 'x'.repeat(5000),
        }),
      detail: () =>
        `it belongs to session ${'x'.repeat(4096)}, not managed-session.`,
      assertMessage: (message: string) => {
        // The refusal interpolates the body-supplied sessionId: stripped of
        // control bytes and bounded, or the daemon log takes both raw.
        // 日本語
        // 拒否メッセージには本体由来の sessionId が埋め込まれる: 制御文字を除去し長さを制限しないと、
        // デーモンのログがその両方を生のまま受け取ってしまう。
        expect(message).not.toContain('\x1b');
        expect(message.length).toBeLessThanOrEqual(4_300);
      },
    },
    {
      label: 'a record without a cwd',
      body: () => turnResultBody({ cwd: undefined }),
      detail: () => 'missing sessionId/cwd/version/timestamp',
    },
    {
      label: 'a record without a version',
      body: () => turnResultBody({ version: undefined }),
      detail: () => 'missing sessionId/cwd/version/timestamp',
    },
    {
      label: 'a record with a malformed message payload',
      body: () => turnResultBody({ message: 'x' }),
      detail: () => 'Ignored a malformed transcript message payload.',
    },
    {
      label: 'non-JSON bytes',
      body: () => Buffer.from('this is not json', 'utf8'),
      detail: () => 'record is not valid JSON.',
    },
    {
      label: 'a deep wrapper that hides the record shape',
      body: () => {
        let text = turnResultBody().toString('utf8');
        for (let depth = 0; depth < 65; depth++) {
          text = `{"nested":${text}}`;
        }
        return Buffer.from(text, 'utf8');
      },
      detail: () => 'Skipped a transcript record with invalid identity fields.',
    },
  ])(
    'rejects a turn-complete whose result body is $label',
    async ({ body, detail, ...rest }) => {
      const harness = await openRunnableHarness();
      const resultRef = await harness.store.publish(
        'managed-turn-result',
        body(),
      );
      const before = harness.authority.committedSequence;
      const settled = harness.authority.commitTurnComplete(
        inputCommand(harness.fixture, {
          operation: 'settleTurn',
          commandId: 'cmd-turn-invalid-body',
        }),
        {
          turn: {
            turnId: 'turn-1',
            outcome: 'completed',
            stopReason: 'end_turn',
            resultRef,
            occurredAt: 1,
            eventId: 'turn:turn-1',
          },
          boundary: HARNESS_TURN_COMPLETE_BOUNDARY,
          state: (identity, previous) =>
            encodeHarnessCheckpointV1(
              createNextTurnReadyHarnessCheckpoint({
                previous,
                ...identity,
                activationId: HOLDS.activation.activationId,
                turnId: 'turn-1',
                promptId: 'turn-1',
              }),
            ),
        },
        HOLDS,
      );
      await expect(settled).rejects.toThrow(/invalid reader-facing record/);
      await expect(settled).rejects.toThrow(detail(resultRef));
      const assertMessage = (
        rest as { assertMessage?: (message: string) => void }
      ).assertMessage;
      if (assertMessage !== undefined) {
        const message = await settled.then(
          () => '',
          (error: unknown) => (error as Error).message,
        );
        assertMessage(message);
      }
      expect(harness.authority.committedSequence).toBe(before);
      await harness.close();
    },
  );

  // The fence decodes the way the cold reader does, so a body JSON.parse
  // accepts must commit: a fence stricter than its reader refuses a valid
  // body and the refusal latches the session writer off.
  //
  // 日本語
  // フェンスはコールドリーダーと同じ方法でデコードするので、JSON.parse が受け付ける本体は
  // コミットできなければならない: 読み手より厳しいフェンスは正当な本体を拒否し、その拒否が
  // Session のライターを停止状態にラッチしてしまう。
  // 【補足】具体例: 通信路の深さ上限（66 段）を超える入れ子と、JSON.parse が後勝ちで 1 つにまとめる
  // 重複キー。どちらも読み手は受け付けるので、フェンスも受け付けてコミットし、
  // readManagedSessionRecords で復元できることを確認する。
  it.each([
    {
      label: 'nested past the wire depth cap the reader does not share',
      body: () => {
        let recording: unknown = {};
        for (let level = 0; level < 66; level++) {
          recording = { nested: recording };
        }
        return turnResultBody({ recording });
      },
    },
    {
      label: 'carrying a duplicate wire key that JSON.parse collapses',
      body: () =>
        Buffer.from(
          turnResultBody()
            .toString('utf8')
            .replace(
              '"uuid":"rec-turn-1"',
              '"uuid":"rec-turn-1","uuid":"rec-turn-1"',
            ),
          'utf8',
        ),
    },
  ])(
    'commits a turn-complete whose result body is $label',
    async ({ body }) => {
      const harness = await openRunnableHarness();
      const resultRef = await harness.store.publish(
        'managed-turn-result',
        body(),
      );
      const before = harness.authority.committedSequence;
      await harness.authority.commitTurnComplete(
        inputCommand(harness.fixture, {
          operation: 'settleTurn',
          commandId: 'cmd-turn-reader-shaped-body',
        }),
        {
          turn: {
            turnId: 'turn-1',
            outcome: 'completed',
            stopReason: 'end_turn',
            resultRef,
            occurredAt: 1,
            eventId: 'turn:turn-1',
          },
          boundary: HARNESS_TURN_COMPLETE_BOUNDARY,
          state: (identity, previous) =>
            encodeHarnessCheckpointV1(
              createNextTurnReadyHarnessCheckpoint({
                previous,
                ...identity,
                activationId: HOLDS.activation.activationId,
                turnId: 'turn-1',
                promptId: 'turn-1',
              }),
            ),
        },
        HOLDS,
      );
      expect(harness.authority.committedSequence).toBeGreaterThan(before);
      // The cold reader restores the body the fence admitted.
      // フェンスが受け入れた本体を、コールドリーダーが復元できる。
      const restored = await readManagedSessionRecords({
        transcriptPath: harness.fixture.transcriptPath,
        runtimeBaseDir: harness.fixture.runtimeBaseDir,
        sessionKey: sessionKeyFor(harness.fixture),
      });
      expect(restored.map((record) => record.uuid)).toContain('rec-turn-1');
      await harness.close();
    },
  );

  // 【補足】resultRef が null（型を `as unknown as` で偽装して渡す）なら拒否。
  it('rejects a turn-complete whose result reference is null', async () => {
    const harness = await openRunnableHarness();
    const before = harness.authority.committedSequence;
    await expect(
      harness.authority.commitTurnComplete(
        inputCommand(harness.fixture, {
          operation: 'settleTurn',
          commandId: 'cmd-turn-null-result',
        }),
        {
          turn: {
            turnId: 'turn-1',
            outcome: 'completed',
            stopReason: 'end_turn',
            resultRef: null as unknown as ManagedSessionDurableRef,
            occurredAt: 1,
            eventId: 'turn:turn-1',
          },
          boundary: HARNESS_TURN_COMPLETE_BOUNDARY,
          state: (identity, previous) =>
            encodeHarnessCheckpointV1(
              createNextTurnReadyHarnessCheckpoint({
                previous,
                ...identity,
                activationId: HOLDS.activation.activationId,
                turnId: 'turn-1',
                promptId: 'turn-1',
              }),
            ),
        },
        HOLDS,
      ),
    ).rejects.toThrow(/turn result resource reference is required/);
    expect(harness.authority.committedSequence).toBe(before);
    await harness.close();
  });

  // 【補足】message.committed イベントの本体（contentRef）も同様に、書き込み時点で形式を検証する。
  it('rejects a committed message whose content body is not reader-facing', async () => {
    const harness = await openRunnableHarness();
    const contentRef = await harness.store.publish(
      'managed-message',
      Buffer.from('{"state":"completed"}', 'utf8'),
    );
    const before = harness.authority.committedSequence;
    // The cold projection validates this channel too, so the write-time fence
    // must refuse the body before it can poison the whole history at restore.
    // 日本語
    // コールドプロジェクション（再起動後の履歴復元）はこの経路も検証するので、書き込み時のフェンスは
    // 復元時に履歴全体を汚染しうる本体を事前に拒否しなければならない。
    await expect(
      harness.authority.appendExecutionEvent(
        inputCommand(harness.fixture, {
          operation: 'commitMessage',
          commandId: 'cmd-message-invalid-body',
        }),
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'message:invalid-body',
          sessionKey: sessionKeyFor(harness.fixture),
          kind: 'message.committed',
          occurredAt: 1,
          subject: {
            type: 'activation',
            scopeId: 'act-1',
            activationId: 'act-1',
            epoch: 1,
          },
          payload: {
            messageId: 'rec-invalid-body',
            role: 'user',
            contentRef,
            parentMessageId: null,
          },
        }),
        HOLDS,
      ),
    ).rejects.toThrow(/invalid reader-facing record/);
    expect(harness.authority.committedSequence).toBe(before);
    await harness.close();
  });

  // 【補足】domain.committed（file_history などドメインレコード）の封筒（envelope）本体に、
  // 読み手向けレコード（record プロパティ）が無ければ拒否する。
  it('rejects a committed domain envelope that carries no record', async () => {
    const harness = await openRunnableHarness();
    // commitDomainRecord refuses this content before publishing, so the
    // fence's backstop is reached the way a hand-composed envelope reaches
    // it: through the raw event channel.
    // 日本語
    // commitDomainRecord はこの内容を publish 前に拒否するので、手組みの封筒が到達するのと同じ経路
    // （生のイベント経路 appendExecutionEvent）を通して、フェンスの最終防衛線に到達させる。
    const recordRef = await harness.store.publish(
      'managed-file_history',
      Buffer.from(
        JSON.stringify({ state: { files: {} }, pendingTurn: null }),
        'utf8',
      ),
    );
    const before = harness.authority.committedSequence;
    await expect(
      harness.authority.appendExecutionEvent(
        inputCommand(harness.fixture, {
          operation: 'commitDomainRecord',
          commandId: 'cmd-domain-no-record',
        }),
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'domain:file_history:no-record',
          sessionKey: sessionKeyFor(harness.fixture),
          kind: 'domain.committed',
          occurredAt: 1,
          payload: {
            domain: 'file_history',
            version: 1,
            operationId: 'cmd-domain-no-record',
            recordRef,
          },
        }),
        { class: 'trusted_entry' },
      ),
    ).rejects.toThrow(/invalid reader-facing record/);
    expect(harness.authority.committedSequence).toBe(before);
    await harness.close();
  });

  // 【補足】封筒本体が JSON の null の場合も、プロパティを読む前に形を確認して拒否する。
  it('rejects a committed domain envelope whose record body is null', async () => {
    const harness = await openRunnableHarness();
    // JSON.parse accepts a null body, so the unwrap must shape-check
    // before reading `record` off the parsed value.
    // 日本語
    // JSON.parse は null の本体を受け付けるので、展開処理は解析結果から `record` を読む前に形を検査しなければならない。
    const recordRef = await harness.store.publish(
      'managed-file_history',
      Buffer.from('null', 'utf8'),
    );
    const before = harness.authority.committedSequence;
    await expect(
      harness.authority.appendExecutionEvent(
        inputCommand(harness.fixture, {
          operation: 'commitDomainRecord',
          commandId: 'cmd-domain-null-record',
        }),
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'domain:file_history:null-record',
          sessionKey: sessionKeyFor(harness.fixture),
          kind: 'domain.committed',
          occurredAt: 1,
          payload: {
            domain: 'file_history',
            version: 1,
            operationId: 'cmd-domain-null-record',
            recordRef,
          },
        }),
        { class: 'trusted_entry' },
      ),
    ).rejects.toThrow(/invalid reader-facing record/);
    expect(harness.authority.committedSequence).toBe(before);
    await harness.close();
  });

  // 【補足】commitDomainRecord に不正な record（version 欠落）を渡すと、封筒を publish する前に拒否する
  // （publish が一度も呼ばれない = 不要なリソースを残さない）。
  it('refuses a record-carrying domain record before its envelope publishes', async () => {
    const harness = await openRunnableHarness();
    const before = harness.authority.committedSequence;
    // The fence in commit() would refuse this record too, but only after the
    // envelope is durable; the refusal must come first so no body is left.
    // 日本語
    // commit() 内のフェンスもこのレコードを拒否するが、それは封筒が永続化された後になる。
    // 本体を残さないよう、拒否が先に来なければならない。
    const publish = vi.spyOn(harness.store, 'publish');
    await expect(
      harness.authority.commitDomainRecord(
        inputCommand(harness.fixture, {
          operation: 'commitDomainRecord',
          commandId: 'cmd-domain-invalid-record',
        }),
        {
          domain: 'file_history',
          content: {
            state: { files: {} },
            pendingTurn: null,
            record: {
              uuid: 'rec-fh-1',
              parentUuid: null,
              sessionId: 'managed-session',
              timestamp: new Date(1).toISOString(),
              type: 'system',
              subtype: 'file_history_snapshot',
              cwd: '/workspace',
              version: undefined,
            },
          },
        },
        { class: 'trusted_entry' },
      ),
    ).rejects.toThrow(/invalid reader-facing record/);
    expect(publish).not.toHaveBeenCalled();
    expect(harness.authority.committedSequence).toBe(before);
    await harness.close();
  });

  // 【補足】context.compacted（コンテキスト圧縮）の要約本体（summaryRef）も読み手向けレコードでなければ拒否する。
  it('rejects a compaction whose summary body is not a reader-facing record', async () => {
    const harness = await openRunnableHarness();
    const summaryRef = await harness.store.publish(
      'managed-compaction-summary',
      Buffer.from('{"state":"completed"}', 'utf8'),
    );
    const before = harness.authority.committedSequence;
    // The cold projection replays this channel too, so a malformed summary
    // body must be refused at write time or the whole log fails at restore.
    // 日本語
    // コールドプロジェクションはこの経路も再生するので、不正な要約本体は書き込み時に拒否しないと、
    // 復元時にログ全体が失敗してしまう。
    await expect(
      harness.authority.appendExecutionEvent(
        inputCommand(harness.fixture, {
          operation: 'compactContext',
          commandId: 'cmd-compaction-invalid-body',
        }),
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'compaction:invalid-body',
          sessionKey: sessionKeyFor(harness.fixture),
          kind: 'context.compacted',
          occurredAt: 1,
          subject: {
            type: 'activation',
            scopeId: 'act-1',
            activationId: 'act-1',
            epoch: 1,
          },
          payload: {
            compactionId: 'cmp-invalid',
            fromSequence: 1,
            toSequence: sequence - 1,
            summaryRef,
            replacedMessageIds: [],
            tokenCountsRef: null,
          },
        }),
        HOLDS,
      ),
    ).rejects.toThrow(/invalid reader-facing record/);
    expect(harness.authority.committedSequence).toBe(before);
    await harness.close();
  });

  // 【補足】resultRef が指すリソースが存在しない（publish されていない）場合は 'turn result is unreadable'。
  it('rejects a turn-complete whose result resource was never published', async () => {
    const harness = await openRunnableHarness();
    const before = harness.authority.committedSequence;
    await expect(
      harness.authority.commitTurnComplete(
        inputCommand(harness.fixture, {
          operation: 'settleTurn',
          commandId: 'cmd-turn-missing-body',
        }),
        {
          turn: {
            turnId: 'turn-1',
            outcome: 'completed',
            stopReason: 'end_turn',
            resultRef: ref('managed-turn-result'),
            occurredAt: 1,
            eventId: 'turn:turn-1',
          },
          boundary: HARNESS_TURN_COMPLETE_BOUNDARY,
          state: (identity, previous) =>
            encodeHarnessCheckpointV1(
              createNextTurnReadyHarnessCheckpoint({
                previous,
                ...identity,
                activationId: HOLDS.activation.activationId,
                turnId: 'turn-1',
                promptId: 'turn-1',
              }),
            ),
        },
        HOLDS,
      ),
    ).rejects.toThrow(/turn result is unreadable/);
    expect(harness.authority.committedSequence).toBe(before);
    await harness.close();
  });

  // 【補足】現在のチェックポイントが不透明（非 JSON）だと、ターン完了は安全な再開地点として扱えないので
  // 拒否され、turn.settled も書かれず、最新チェックポイントは ckpt-4 のまま、実行許可も opaque_state のまま。
  it('does not treat an opaque checkpoint as a turn-complete safety point', async () => {
    const harness = await openWithResources(await createFixture());
    await harness.authority.submitInput(
      inputCommand(harness.fixture),
      inputRequest,
    );
    await activate(harness, 3);
    await harness.authority.commitCheckpoint(
      inputCommand(harness.fixture, {
        operation: 'commitCheckpoint',
        commandId: 'cmd-ckpt-opaque',
      }),
      { state: Buffer.from('first', 'utf8'), boundary: null },
      HOLDS,
    );
    const before = harness.authority.committedSequence;
    await expect(
      harness.authority.commitTurnComplete(
        inputCommand(harness.fixture, {
          operation: 'settleTurn',
          commandId: 'cmd-turn-opaque',
        }),
        {
          turn: {
            turnId: 'turn-1',
            outcome: 'completed',
            stopReason: null,
            resultRef: ref(),
            occurredAt: 1,
            eventId: 'turn:turn-1',
          },
          boundary: HARNESS_TURN_COMPLETE_BOUNDARY,
          state: () => Buffer.from('healed', 'utf8'),
        },
        HOLDS,
      ),
    ).rejects.toThrow(/requires a runnable Harness checkpoint/);
    expect(harness.authority.committedSequence).toBe(before);
    expect(harness.authority.latestCheckpoint?.checkpointId).toBe('ckpt-4');
    expect(
      harness.authority
        .readEvents()
        .some((event) => event.kind === 'turn.settled'),
    ).toBe(false);
    await expect(harness.authority.harnessRunAuthorization()).resolves.toEqual({
      status: 'blocked',
      reason: 'opaque_state',
      message: expect.stringMatching(/JSON/),
    });
    await harness.close();
  });

  // 【補足】state コールバックが v1 形式でない本体（'healed'）を返すと JSON エラーで拒否され、何もコミットされない。
  it('rejects a turn-complete body that is not a matching v1 checkpoint', async () => {
    const harness = await openWithResources(await createFixture());
    await harness.authority.submitInput(
      inputCommand(harness.fixture),
      inputRequest,
    );
    await activate(harness, 3);
    await harness.authority.commitCheckpoint(
      inputCommand(harness.fixture, {
        operation: 'commitCheckpoint',
        commandId: 'cmd-ckpt-v1',
      }),
      { state: initialV1State(harness.fixture), boundary: null },
      HOLDS,
    );
    const before = harness.authority.committedSequence;
    await expect(
      harness.authority.commitTurnComplete(
        inputCommand(harness.fixture, {
          operation: 'settleTurn',
          commandId: 'cmd-turn-bad-state',
        }),
        {
          turn: {
            turnId: 'turn-1',
            outcome: 'completed',
            stopReason: null,
            resultRef: ref(),
            occurredAt: 1,
            eventId: 'turn:turn-1',
          },
          boundary: HARNESS_TURN_COMPLETE_BOUNDARY,
          state: () => Buffer.from('healed', 'utf8'),
        },
        HOLDS,
      ),
    ).rejects.toThrow(/JSON/);
    expect(harness.authority.committedSequence).toBe(before);
    expect(harness.authority.latestCheckpoint?.checkpointId).toBe('ckpt-4');
    expect(
      harness.authority
        .readEvents()
        .some((event) => event.kind === 'turn.settled'),
    ).toBe(false);
    await harness.close();
  });
});

// 【補足】復元バンドル（restoreBasis・checkpointRef・restoreProofRef・recoveryStatus の組）の整合性検証。
// 許される組み合わせ:
//   initial: 両参照 null、recoveryStatus は ok のみ
//   checkpoint: checkpointRef 必須、restoreProofRef は null（blocked でも可）
//   history_rewind / history_copy（履歴メンテナンス由来の復元）: restoreProofRef 必須、checkpointRef は null
//   null（基準なし）: recoveryStatus は blocked でなければならない
describe('assertManagedSessionRestoreBundle', () => {
  const sessionKey = {
    tenantId: 't1',
    workspaceId: 'w1',
    sessionId: 's1',
  };

  function bundle(
    overrides: Partial<ManagedSessionRestoreBundle>,
  ): ManagedSessionRestoreBundle {
    return {
      formatVersion: MANAGED_SESSION_FORMAT_VERSION,
      sessionKey,
      engine: 'managed',
      throughSequence: 0,
      checkpointRef: null,
      restoreBasis: 'initial',
      restoreProofRef: null,
      recoveryStatus: 'ok',
      ...overrides,
    };
  }

  // 【補足】上記の正当な組み合わせがすべて受理されることを確認する。
  it('accepts the legal initial, checkpoint, and history-maintenance combinations', () => {
    expect(() => assertManagedSessionRestoreBundle(bundle({}))).not.toThrow();
    expect(() =>
      assertManagedSessionRestoreBundle(
        bundle({
          restoreBasis: 'checkpoint',
          checkpointRef: ref(),
        }),
      ),
    ).not.toThrow();
    expect(() =>
      assertManagedSessionRestoreBundle(
        bundle({
          restoreBasis: 'checkpoint',
          checkpointRef: ref(),
          recoveryStatus: 'blocked',
        }),
      ),
    ).not.toThrow();
    expect(() =>
      assertManagedSessionRestoreBundle(
        bundle({
          restoreBasis: null,
          recoveryStatus: 'blocked',
        }),
      ),
    ).not.toThrow();
    expect(() =>
      assertManagedSessionRestoreBundle(
        bundle({
          restoreBasis: 'history_rewind',
          restoreProofRef: ref('managed-history-rewind'),
        }),
      ),
    ).not.toThrow();
  });

  // 【補足】不正な組み合わせがそれぞれ個別のエラーメッセージで拒否されることを確認する。
  it('rejects illegal restoreBasis/checkpointRef/restoreProofRef combinations', () => {
    expect(() =>
      assertManagedSessionRestoreBundle(bundle({ restoreBasis: 'checkpoint' })),
    ).toThrow(/checkpoint restore requires checkpointRef/);
    expect(() =>
      assertManagedSessionRestoreBundle(
        bundle({
          restoreBasis: 'checkpoint',
          checkpointRef: ref(),
          restoreProofRef: ref(),
        }),
      ),
    ).toThrow(/null restoreProofRef/);
    expect(() =>
      assertManagedSessionRestoreBundle(
        bundle({ restoreBasis: 'initial', checkpointRef: ref() }),
      ),
    ).toThrow(/initial restore requires both refs null/);
    expect(() =>
      assertManagedSessionRestoreBundle(
        bundle({ restoreBasis: 'initial', recoveryStatus: 'blocked' }),
      ),
    ).toThrow(/not a blocked downgrade/);
    expect(() =>
      assertManagedSessionRestoreBundle(
        bundle({ restoreBasis: 'history_copy' }),
      ),
    ).toThrow(/history_copy restore requires restoreProofRef/);
    expect(() =>
      assertManagedSessionRestoreBundle(
        bundle({
          restoreBasis: 'history_copy',
          checkpointRef: ref(),
          restoreProofRef: ref(),
        }),
      ),
    ).toThrow(/null checkpointRef/);
    expect(() =>
      assertManagedSessionRestoreBundle(
        bundle({ restoreBasis: null, recoveryStatus: 'ok' }),
      ),
    ).toThrow(/without restoreBasis must be blocked/);
  });
});
