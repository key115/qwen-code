/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: serve/workspace-recovery-session.ts の verifyRecoverySession()（マネージド（ホスト型）
// セッション 1 件のジャーナルと参照リソースを辿り、リカバリー可能な一貫した状態かを検証する関数）の単体テスト。
// 一部のテストは serve/workspace-recovery-worker.ts の runRecoveryWorker() / createRecoveryRpc() 経由でも検証する。
// 構成:
// - fixture(): ジャーナル（トランザクション列）とリソースをメモリ上に組み立てる基本ヘルパー。
// - hostedModelFixture(): 本物のマネージドセッション（openManagedSession）を動かしてモデル呼び出し 1 回分を記録する。
// - diagnosticResourceFixture() / shellFixture() / detachedShellFixture() / retiredFixture(): 特定の記録
//   （診断情報、Shell ツールの出力キャプチャ、バックグラウンド Shell、退役済みセッション）を含むジャーナルを作る。
// 各テストは「正常なら検証が通る」ことと、「どこか 1 点を壊すと特定のエラーメッセージで拒否される」ことを確認する
// （リカバリー時に不完全・改ざんされたセッションを復元しないための fail closed の保証）。
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  describeTransaction,
  type StoredTransaction,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { createInitialHarnessCheckpoint } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { ManagedHookActivationController } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-activation.js';
import {
  enableManagedSessionDiagnostics,
  getManagedSessionDiagnostics,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-diagnostics.js';
import { MANAGED_MODEL_STATISTICS_KINDS } from '@qwen-code/qwen-code-core/managed-runtime/managed-model-statistics.js';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { scanManagedSessionJournal } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-storage.js';
import { LocalShellResultCapture } from '@qwen-code/qwen-code-core/managed-runtime/local-shell-result-capture.js';
import { ResourceToolResultSegmentStore } from '@qwen-code/qwen-code-core/managed-runtime/resource-tool-result-store.js';
import { parseToolResultManifestBytes } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import {
  assertManagedSessionDurableRef,
  managedSessionEventsDigest,
  type ManagedSessionDurableRef,
  type ManagedSessionEvent,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  verifyRecoverySession,
  type RecoverySessionIO,
  type RecoverySessionSource,
} from './workspace-recovery-session.js';
import {
  createRecoveryRpc,
  runRecoveryWorker,
} from './workspace-recovery-worker.js';
import {
  recoveryDigest,
  type RecoveryRpc,
} from './workspace-recovery-bundle.js';

// 【補足】テスト全体で使うセッション ID と、ジャーナル記録に埋め込まれるセッションキー（テナント・ワークスペース・セッション）。
// KEY の workspaceId（private-workspace）は内部用 ID で、source.binding の公開 workspaceId とは別物である点に注意。
const SESSION = '6d629e8b-ceb2-4c98-9fa2-2b1a34777517';
const KEY = {
  tenantId: 'tenant',
  workspaceId: 'private-workspace',
  sessionId: SESSION,
};
const hash = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');

// 【補足】基本フィクスチャ。マネージドセッション 1 件分の「元情報（source）」とジャーナル、リソース置き場、
// 検証用 I/O（RecoverySessionIO）をメモリ上に用意する。
// - resources: resourceId → バイト列（親が保管するリソースの代わり）。
// - transactions: ジャーナルのトランザクション列。tx() で追加するたびに source.head（ジャーナル先頭情報）も更新する。
// - resource()/publish(): JSON/バイト列をリソースとして登録し、参照（DurableRef: id・種別・サイズ・ダイジェスト）を返す。
// - event()/append(): 次のシーケンス番号でイベントを作り、イベント記録＋コミット記録を 1 トランザクションとして追記する。
// - record(): 読み手向けのトランスクリプト記録（system 型）を作る。
// - io: enqueue/nextReference/completeReference で「参照の作業キュー」を模倣する（同じ ID で中身が違えば reference_conflict）。
//   publicationReceipt / publicationObject は既定で例外（リモート公開を使うテストだけ shellFixture で差し替える）。
// 初期状態として、実行エンジン宣言とセッションヘッダー（definition・ルートスナップショット参照）の 1 トランザクションを持つ。
// definition 引数でセッション定義（ツールプロファイル等）を差し替えられる。
function fixture(
  definition: Record<string, unknown> = {
    toolProfile: 'hosted-workspace-files/1',
  },
) {
  const resources = new Map<string, Buffer>();
  const refs = new Map<string, ManagedSessionDurableRef>();
  const complete = new Set<string>();
  const transactions: StoredTransaction[] = [];
  const source: Omit<RecoverySessionSource, 'head'> & {
    head: NonNullable<RecoverySessionSource['head']>;
  } = {
    sessionId: SESSION,
    binding: {
      tenantId: 'tenant',
      workspaceId: 'public-workspace',
      workspaceGeneration: '1',
      storageId: 'storage',
      cwdRelative: '.',
      contextConfigRef: 'config',
      contextRevision: '1',
    },
    configRef: 'config',
    policyRef: 'policy',
    approvalMode: 'default',
    retirement: null,
    publicSession: {
      version: 1,
      status: 'READY',
      lastSequence: 0,
      harnessBootId: null,
      harnessEventEpoch: 0,
      harnessLastEventId: 0,
      deletedAt: null,
    },
    creation: {
      actorIdHex: '01',
      idempotencyKey: 'created',
      requestDigest: 'a'.repeat(64),
      turnId: null,
      createdAt: 1,
    },
    head: {
      ...KEY,
      state: 'SEALED',
      writerId: 'writer',
      writerGeneration: 1,
      writerLeaseUntil: null,
      journalRevision: 0,
      committedSequence: 0,
      lastCommitDigest: null,
      activationEpoch: 0,
      latestCheckpointResourceId: null,
      compactedThroughRevision: 0,
      recoveryStatus: 'READY',
      recoveryDetailCode: null,
    },
  };
  function resource(kind: string, value: unknown): ManagedSessionDurableRef {
    return publish(kind, Buffer.from(JSON.stringify(value)));
  }
  function publish(kind: string, bytes: Buffer): ManagedSessionDurableRef {
    const ref = {
      resourceId: `resource-${resources.size}`,
      kind,
      schemaVersion: 1,
      byteLength: bytes.length,
      digest: hash(bytes),
    };
    resources.set(ref.resourceId, bytes);
    return ref;
  }
  function tx(records: unknown[]) {
    const bytes = Buffer.from(
      records.map((value) => JSON.stringify(value)).join('\n') + '\n',
    );
    const descriptor = describeTransaction(
      records,
      bytes,
      source.head!.activationEpoch,
      KEY,
    );
    const { refs: _refs, ...metadata } = descriptor;
    const transaction: StoredTransaction = {
      ...metadata,
      journalRevision: transactions.length + 1,
      recordBytesBase64: bytes.toString('base64'),
      byteLength: bytes.length,
      recordDigest: hash(bytes),
    };
    transactions.push(transaction);
    source.head = {
      ...source.head!,
      journalRevision: transaction.journalRevision,
      committedSequence: transaction.lastSequence,
      lastCommitDigest: transaction.commitDigest,
      activationEpoch: transaction.activationEpoch,
      latestCheckpointResourceId:
        transaction.latestCheckpointResourceId ??
        source.head!.latestCheckpointResourceId,
    };
  }
  function event(
    kind: ManagedSessionEvent['kind'],
    payload: Record<string, unknown>,
  ): ManagedSessionEvent {
    return {
      v: 1,
      sequence: source.head!.committedSequence + 1,
      eventId: `event-${source.head!.committedSequence + 1}`,
      sessionKey: KEY,
      kind,
      occurredAt: 1,
      payload,
      ...(kind === 'checkpoint.committed' || kind === 'model.attempt'
        ? {
            subject: {
              type: 'activation',
              scopeId: 'activation',
              activationId: 'activation',
              epoch: 1,
            },
          }
        : {}),
    } as ManagedSessionEvent;
  }
  function append(events: ManagedSessionEvent[]) {
    const records = events.map((managedSession) => ({
      subtype: 'managed_session_event_v1',
      sessionId: SESSION,
      managedSession,
    }));
    tx([
      ...records,
      {
        subtype: 'managed_session_commit_v1',
        sessionId: SESSION,
        managedSession: {
          transactionId: `tx-${transactions.length}`,
          commandId: `command-${transactions.length}`,
          operation: 'test',
          contentDigest: 'a'.repeat(64),
          firstSequence: events[0].sequence,
          lastSequence: events.at(-1)!.sequence,
          eventCount: events.length,
          eventsDigest: managedSessionEventsDigest(events),
          previousCommitDigest: source.head!.lastCommitDigest,
        },
      },
    ]);
  }
  tx([
    {
      subtype: 'session_execution_engine',
      sessionId: SESSION,
      systemPayload: { version: 1, engine: 'managed' },
    },
    {
      subtype: 'managed_session_header_v1',
      sessionId: SESSION,
      managedSession: {
        formatVersion: 1,
        minimumReader: 'managed-session/1',
        sessionKey: KEY,
        engine: 'managed',
        definitionRef: resource('managed-definition', {
          engine: 'managed',
          sessionId: SESSION,
          ...definition,
        }),
        rootSnapshotRef: resource('managed-root', { cwd: '/original/cwd' }),
        createdBy: 'hosted-harness',
      },
    },
  ]);
  const io: RecoverySessionIO = {
    async *transactions() {
      yield* transactions;
    },
    read: vi.fn(async (ref) => {
      const bytes = resources.get(ref.resourceId);
      if (!bytes) throw new Error('missing_resource');
      return bytes;
    }),
    enqueue: async (ref) => {
      const prior = refs.get(ref.resourceId);
      if (prior && JSON.stringify(prior) !== JSON.stringify(ref))
        throw new Error('reference_conflict');
      refs.set(ref.resourceId, ref);
    },
    nextReference: async () =>
      [...refs.values()].find((ref) => !complete.has(ref.resourceId)) ?? null,
    completeReference: async (ref) => {
      complete.add(ref.resourceId);
    },
    publicationReceipt: vi.fn(async () => {
      throw new Error('unexpected_publication');
    }),
    publicationObject: vi.fn(async () => {
      throw new Error('unexpected_object');
    }),
    verifyBackup: vi.fn(async () => {}),
  };
  const record = (subtype?: string, systemPayload?: unknown) => ({
    uuid: 'record-id',
    parentUuid: null,
    sessionId: SESSION,
    type: 'system',
    timestamp: '2026-10-01T00:00:00.000Z',
    cwd: '/original/cwd',
    version: 'hosted-harness/1',
    ...(subtype ? { subtype, systemPayload } : {}),
  });
  return {
    source,
    io,
    resources,
    transactions,
    resource,
    publish,
    event,
    append,
    record,
    complete,
    refs,
    tx,
  };
}

// 【補足】本物のマネージドセッション実装（core の openManagedSession / ManagedHookActivationController）を使い、
// 入力 1 件 → メインのモデル呼び出し 1 回（トークン数 7）→（settled なら）turn_result 書き込み、という 1 ターンを実行して
// ジャーナルを生成する。journalStore.appendTransaction を f.tx に繋いでいるので、生成された記録が fixture の
// transactions に入り、そのまま verifyRecoverySession で検証できる。
// - settled=false: ターンを完了させない（途中で止まった作業の検出テスト用）。
// - turn: ターン内で追加の処理を行うコールバック / options.diagnostics: 診断情報の記録を有効化する。
// 戻り値の attempts は model.attempt イベント群、routeRef / usageRef はそこに含まれるリソース参照。
async function hostedModelFixture(
  settled = true,
  turn?: (session: ManagedSession) => Promise<void>,
  options: {
    diagnostics?: boolean;
  } = {},
) {
  const f = fixture();
  f.transactions.length = 0;
  const records: unknown[] = [];
  const session = await openManagedSession({
    runtimeBaseDir: '/unused',
    transcriptPath: '/unused',
    sessionId: SESSION,
    sessionKey: KEY,
    cwd: '/original/cwd',
    version: 'hosted-harness/1',
    workerId: 'worker',
    activationLeaseDurationMs: 60_000,
    create: {
      definitionRef: f.resource('managed-definition', {
        engine: 'managed',
        sessionId: SESSION,
        toolProfile: 'hosted-workspace-files/1',
      }),
      rootSnapshotRef: f.resource('managed-root', { cwd: '/original/cwd' }),
      createdBy: 'hosted-harness',
    },
    resourceStore: {
      read: f.io.read,
      publish: async (kind, bytes) => f.publish(kind, bytes),
    },
    journalStore: {
      open: async () => ({
        sessionKey: KEY,
        read: async () =>
          scanManagedSessionJournal(
            Buffer.from(records.map((r) => JSON.stringify(r) + '\n').join('')),
            KEY,
          ),
        appendTransaction: async (batch) => {
          f.tx([...batch]);
          records.push(...batch);
        },
        seal: async () => {},
        writerSealed: false,
        abort: async () => {},
      }),
    },
  });
  try {
    if (options.diagnostics) await enableManagedSessionDiagnostics(session);
    await session.authority.submitInput(
      {
        operation: 'submitInput',
        commandId: 'prompt',
        sessionKey: KEY,
        contentDigest: 'a'.repeat(64),
      },
      {
        inputId: 'prompt',
        turnId: 'prompt',
        source: 'hosted-harness',
        contentRef: f.resource('managed-input', 'prompt'),
        admissionRef: f.resource('managed-admission', { promptId: 'prompt' }),
        deadline: null,
        wakeReason: 'input',
      },
    );
    await createManagedHarnessHandle(session).run(async () => {
      await new ManagedHookActivationController(session).runTurn(
        'prompt',
        async (scope) => {
          const complete = await scope.beginMainAttempt('test-model');
          await complete(true, [{ totalTokenCount: 7 }]);
        },
      );
      if (turn) await turn(session);
      if (settled)
        await session.sink.write({
          uuid: 'turn-result',
          parentUuid: null,
          sessionId: SESSION,
          timestamp: '2026-10-02T00:00:00.000Z',
          cwd: '/original/cwd',
          version: 'hosted-harness/1',
          type: 'system',
          subtype: 'turn_result',
          systemPayload: { promptId: 'prompt', state: 'completed', endedAt: 1 },
        });
    });
  } finally {
    await session.close();
  }
  const attempts = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .filter((event) => event.kind === 'model.attempt');
  return {
    ...f,
    attempts,
    routeRef: assertManagedSessionDurableRef(
      attempts[0].payload['routeRef'],
      'routeRef',
    ),
    usageRef: assertManagedSessionDurableRef(
      attempts[1].payload['usageRef'],
      'usageRef',
    ),
  };
}

// 【補足】指定した種別（kind）の診断リソースを含むジャーナルを作る。
// メインのモデル統計なら usageRef をそのまま使い、それ以外は診断機能で publish したリソースを
// `/diagnostics` スラッシュコマンドの結果記録（outputHistoryItems）から参照させる。
async function diagnosticResourceFixture(kind: string) {
  if (kind === MANAGED_MODEL_STATISTICS_KINDS.main) {
    const f = await hostedModelFixture(true, undefined, {
      diagnostics: true,
    });
    return { ...f, diagnosticRef: f.usageRef };
  }
  let diagnosticRef: ManagedSessionDurableRef | undefined;
  const f = await hostedModelFixture(true, async (session) => {
    await enableManagedSessionDiagnostics(session);
    diagnosticRef = await getManagedSessionDiagnostics(
      session.authority,
    )!.publish(
      kind,
      kind === MANAGED_MODEL_STATISTICS_KINDS.hook
        ? {
            operationId: 'hook-operation',
            occurrenceId: 'hook-occurrence',
            originTurnId: 'prompt',
            eventName: 'AfterModel',
            model: 'hook-model',
          }
        : {},
    );
    await session.sink.write({
      uuid: 'diagnostic-reference',
      parentUuid: null,
      sessionId: SESSION,
      timestamp: '2026-10-02T00:00:00.000Z',
      cwd: '/original/cwd',
      version: 'hosted-harness/1',
      type: 'system',
      subtype: 'slash_command',
      systemPayload: {
        phase: 'result',
        rawCommand: '/diagnostics',
        outputHistoryItems: [{ diagnosticRef }],
      },
    });
  });
  return { ...f, diagnosticRef: diagnosticRef! };
}

// 【補足】Shell ツール（run_shell_command）を 1 回実行し、その出力を完全にキャプチャしたセッションを作る。
// 手順:
// 1. LocalShellResultCapture で stdout にバイナリを書き込み、stdout/stderr を閉じて finalize し、
//    出力マニフェスト（manifestRef）を得る。
// 2. directStreams が 'stdout' / 'both' なら、出力本体をセグメント分割ではなく 1 つのリソース（body.ref）として
//    直接参照する形にマニフェストを書き換える（2MiB+1 バイトの大きな出力で検証）。
// 3. 入力受理 → 初期チェックポイント → tool.receipt（ツール結果の受領）→ ターン完了＋最終チェックポイント、
//    の順でジャーナルに追記する。
// 4. remote=true なら、結果がリモートで公開（publication）された形式とし、io.publicationReceipt / publicationObject
//    のモックが公開受領証とストリームの封印（seals）・本体を返すようにする。
// 戻り値の localSegmentId / emptySealId は、ストアが内部的に付けるセグメント/封印のリソース ID（改ざんテスト用）。
async function shellFixture(
  remote = false,
  directStreams: 'none' | 'stdout' | 'both' = 'none',
) {
  const f = fixture();
  const identity = {
    tenantId: 'tenant',
    sessionId: SESSION,
    turnId: 'prompt',
    executionCallId: 'execution',
    callId: 'call',
    invocationDigest: 'sha256:' + 'a'.repeat(64),
    bindingGeneration: '1',
    captureId: 'capture',
    revision: 1,
  };
  const store = new ResourceToolResultSegmentStore({
    read: f.io.read,
    async publish(kind, bytes, resourceId = `capture-${f.resources.size}`) {
      f.resources.set(resourceId, bytes);
      return {
        resourceId,
        kind,
        schemaVersion: 1,
        byteLength: bytes.length,
        digest: hash(bytes),
      };
    },
  });
  const capture = new LocalShellResultCapture(
    store,
    {
      publish: async (kind, bytes) => {
        const resourceId = `capture-${f.resources.size}`;
        f.resources.set(resourceId, bytes);
        return {
          resourceId,
          kind,
          schemaVersion: 1,
          byteLength: bytes.length,
          digest: hash(bytes),
        };
      },
      read: f.io.read,
    },
    identity,
  );
  capture.setStarted(1);
  const binary =
    directStreams === 'none'
      ? Buffer.from([0xff, 0, 0xa1, 0x41])
      : Buffer.alloc(2 * 1024 * 1024 + 1, 0x91);
  await capture.write('stdout', binary);
  await capture.finish('stdout', true);
  await capture.finish('stderr', true);
  capture.setProcessResult({
    rawOutput: binary,
    output: 'preview',
    exitCode: 0,
    signal: null,
    error: null,
    aborted: false,
    pid: 1,
    executionMethod: 'child_process',
  });
  let envelope = await capture.finalize('success', [{ text: 'preview' }]);
  let manifestRef = envelope.capture!.manifest!;
  const originalManifest = parseToolResultManifestBytes(
    f.resources.get(manifestRef.resourceId)!,
  );
  if (directStreams !== 'none') {
    const contents = originalManifest.contents.map((stream) => {
      if (stream.streamId !== 'stdout' && directStreams !== 'both')
        return stream;
      const bytes = stream.streamId === 'stdout' ? binary : Buffer.alloc(0);
      const ref = {
        resourceId: `body-${stream.streamId}`,
        kind: 'managed-tool-result-content',
        schemaVersion: 1,
        byteLength: bytes.length,
        digest: hash(bytes),
      };
      f.resources.set(ref.resourceId, bytes);
      return { ...stream, body: { ref } };
    });
    manifestRef = f.resource('managed-tool-result-manifest', {
      ...originalManifest,
      contents,
    });
    envelope = {
      ...envelope,
      capture: { ...envelope.capture!, manifest: manifestRef },
    };
  }
  const argsRef = f.resource('managed-tool-input', {
    toolName: 'run_shell_command',
    input: { command: 'command' },
  });
  f.append([
    f.event('input.accepted', {
      inputId: 'prompt',
      turnId: 'prompt',
      source: 'hosted-harness',
      contentRef: f.resource('managed-input', 'prompt'),
      admissionRef: f.resource('managed-admission', { promptId: 'prompt' }),
      deadline: null,
    }),
  ]);
  const initial = createInitialHarnessCheckpoint({
    sessionKey: KEY,
    checkpointId: 'initial',
    coveredSequence: 1,
    activationId: 'activation',
    turnId: null,
    promptId: null,
    definitionRevision: 'definition',
    configRevision: 'config',
    inputDigest: 'a'.repeat(64),
    previousCheckpointId: null,
  });
  const checkpointRef = f.resource('managed-checkpoint', initial);
  f.append([
    f.event('checkpoint.committed', {
      checkpointId: 'initial',
      coveredSequence: 1,
      previousCheckpointId: null,
      stateRef: checkpointRef,
      boundary: null,
    }),
  ]);
  const history = {
    messageId: 'shell-history',
    timestamp: '2026-10-01T00:00:00.000Z',
    model: 'model',
    parts: [{ text: 'preview' }],
  };
  const outcomeRef = f.resource(
    'managed-tool-outcome',
    remote
      ? {
          schemaVersion: 1,
          decision: 'committed',
          envelope,
          manifestRef,
          history,
        }
      : { version: 1, decision: 'committed', envelope, identity },
  );
  f.append([
    f.event('tool.receipt', {
      executionCallId: 'execution',
      toolOutcomeRef: outcomeRef,
      resultRef: manifestRef,
      resources: [manifestRef],
      historyRevision: 3,
    }),
  ]);
  const terminalRef = f.resource('managed-tool-terminal', envelope);
  const binding = {
    publication: 'managed-tool-publication/1',
    publicationId: 'publication',
    sessionKey: KEY,
    turnId: 'prompt',
    executionCallId: 'execution',
    modelCallId: 'model-call',
    runtimeBindingId: 'runtime-binding',
    reference: {
      sessionId: 'runtime',
      promptId: 'runtime',
      callId: 'call',
      argsDigest: identity.invocationDigest,
    },
    bindingGeneration: '1',
    captureId: 'capture',
    revision: 1,
    captureScope: 'process_pipes',
    capturePolicy: 'complete_required',
    argsRef,
    requestDigest: 'sha256:' + 'b'.repeat(64),
    writerId: 'writer',
    writerGeneration: 1,
    activationId: 'activation',
    activationEpoch: 1,
    intentSequence: 1,
    checkpointRef,
  };
  const seals = ['stdout', 'stderr']
    .filter(
      (streamId) =>
        directStreams !== 'both' &&
        !(directStreams === 'stdout' && streamId === 'stdout'),
    )
    .map((streamId) => ({
      streamId,
      segmentCount: streamId === 'stdout' ? 1 : 0,
      byteLength: streamId === 'stdout' ? binary.length : 0,
      digest: hash(streamId === 'stdout' ? binary : Buffer.alloc(0)),
    }));
  if (remote) {
    vi.mocked(f.io.publicationReceipt).mockResolvedValue({
      publicationId: 'publication',
      binding,
      terminalRef,
      outcomeRef,
      manifestRef,
      receiptSequence: 3,
      receiptRevision: 4,
      seals,
    });
    vi.mocked(f.io.publicationObject).mockImplementation(
      async ({ slotKey }) => ({
        slotKey,
        resourceId: null,
        kind: null,
        byteLength: binary.length,
        digest: hash(binary),
        bytesBase64: binary.toString('base64'),
      }),
    );
  }
  const state = createInitialHarnessCheckpoint({
    sessionKey: KEY,
    checkpointId: 'final',
    coveredSequence: 3,
    activationId: 'activation',
    turnId: 'prompt',
    promptId: 'prompt',
    definitionRevision: 'definition',
    configRevision: 'config',
    inputDigest: 'a'.repeat(64),
    previousCheckpointId: 'initial',
  });
  const settled = f.event('turn.settled', {
    turnId: 'prompt',
    outcome: 'completed',
    stopReason: null,
    resultRef: f.resource(
      'managed-turn-result',
      f.record('turn_result', { promptId: 'prompt', state: 'completed' }),
    ),
    usageRef: null,
    pendingOwnersRef: null,
  });
  const checkpoint = {
    ...f.event('checkpoint.committed', {
      checkpointId: 'final',
      coveredSequence: 3,
      previousCheckpointId: 'initial',
      stateRef: f.resource('managed-checkpoint', state),
      boundary: 'turn_complete',
    }),
    sequence: 5,
    eventId: 'final-checkpoint',
  };
  f.append([settled, checkpoint]);
  const localSegmentId = hash(
    Buffer.from(JSON.stringify(['capture', 'stdout', 0])),
  );
  const emptySealId = hash(
    Buffer.from(JSON.stringify(['capture', 'stderr', 'seal'])),
  );
  await store.close();
  return { ...f, localSegmentId, emptySealId, manifestRef, seals, binary };
}

// 【補足】バックグラウンドで起動した（出力キャプチャから切り離された＝detached）Shell ツールの結果を含むセッションを作る。
// ツール結果の decision は 'blocked'。オプションで次の変種を作れる:
// - partial: ストレージ失敗で出力が部分的（captureStatus: 'partial'、マニフェストあり）なエラー結果。
// - recoveredCancellation: プロデューサー喪失（producer_lost）でキャプチャ不能となり、キャンセル扱いで回復された結果。
// それ以外のジャーナル構成（入力受理・チェックポイント・ターン完了）は shellFixture と同じ。
async function detachedShellFixture(
  options: { partial?: boolean; recoveredCancellation?: boolean } = {},
) {
  const f = fixture();
  const partial = options.partial === true;
  const recoveredCancellation = options.recoveredCancellation === true;
  const manifestRef = partial
    ? f.resource('managed-tool-result-manifest', {
        toolResult: 'managed-tool-result/1',
        type: 'manifest',
        tenantId: 'tenant',
        sessionId: SESSION,
        turnId: 'prompt',
        executionCallId: 'execution',
        callId: 'call',
        invocationDigest: 'sha256:' + 'a'.repeat(64),
        bindingGeneration: '1',
        captureId: 'capture',
        revision: 1,
        executionStatus: 'error',
        exitCode: null,
        signal: null,
        captureScope: 'process_pipes',
        capturePolicy: 'complete_required',
        captureStatus: 'partial',
        captureReason: 'storage_failed',
        upstreamTruncated: false,
        contents: [
          {
            streamId: 'stdout',
            role: 'stdout',
            mimeType: 'application/octet-stream',
            state: 'incomplete',
            byteLength: 0,
            digest: hash(Buffer.alloc(0)),
            missingRanges: [{ start: 0, end: null }],
            body: { pages: [] },
          },
        ],
      })
    : null;
  const envelope = {
    executionStatus: recoveredCancellation
      ? ('cancelled' as const)
      : partial
        ? ('error' as const)
        : ('success' as const),
    responseParts: [
      { text: 'Background shell started under unit qwen-bg-call.' },
    ],
    capture: partial
      ? {
          captureStatus: 'partial' as const,
          captureReason: 'storage_failed' as const,
          manifest: manifestRef,
          previewTruncated: false,
          deliveryStatus: 'pending' as const,
        }
      : {
          captureStatus: recoveredCancellation
            ? ('unavailable' as const)
            : ('detached' as const),
          captureReason: recoveredCancellation
            ? ('producer_lost' as const)
            : null,
          manifest: null,
          previewTruncated: false,
          deliveryStatus: 'pending' as const,
        },
  };
  const history = {
    messageId: '123e4567-e89b-42d3-a456-426614174000',
    timestamp: '2026-10-01T00:00:00.000Z',
    model: 'model',
    parts: [{ text: 'Background shell started under unit qwen-bg-call.' }],
  };
  f.append([
    f.event('input.accepted', {
      inputId: 'prompt',
      turnId: 'prompt',
      source: 'hosted-harness',
      contentRef: f.resource('managed-input', 'prompt'),
      admissionRef: f.resource('managed-admission', { promptId: 'prompt' }),
      deadline: null,
    }),
  ]);
  const initial = createInitialHarnessCheckpoint({
    sessionKey: KEY,
    checkpointId: 'initial',
    coveredSequence: 1,
    activationId: 'activation',
    turnId: null,
    promptId: null,
    definitionRevision: 'definition',
    configRevision: 'config',
    inputDigest: 'a'.repeat(64),
    previousCheckpointId: null,
  });
  const checkpointRef = f.resource('managed-checkpoint', initial);
  f.append([
    f.event('checkpoint.committed', {
      checkpointId: 'initial',
      coveredSequence: 1,
      previousCheckpointId: null,
      stateRef: checkpointRef,
      boundary: null,
    }),
  ]);
  const outcomeRef = f.resource('managed-tool-outcome', {
    ...(recoveredCancellation
      ? {
          version: 1,
          identity: {
            tenantId: 'tenant',
            sessionId: SESSION,
            turnId: 'prompt',
            executionCallId: 'execution',
            callId: 'call',
            invocationDigest: 'sha256:' + 'a'.repeat(64),
            bindingGeneration: '1',
            captureId: 'capture',
            revision: 1,
          },
        }
      : { schemaVersion: 1, manifestRef, history }),
    decision: 'blocked',
    envelope,
  });
  f.append([
    f.event('tool.receipt', {
      executionCallId: 'execution',
      toolOutcomeRef: outcomeRef,
      resultRef: manifestRef,
      resources: manifestRef ? [manifestRef] : [],
      historyRevision: 3,
    }),
  ]);
  const state = createInitialHarnessCheckpoint({
    sessionKey: KEY,
    checkpointId: 'final',
    coveredSequence: 3,
    activationId: 'activation',
    turnId: 'prompt',
    promptId: 'prompt',
    definitionRevision: 'definition',
    configRevision: 'config',
    inputDigest: 'a'.repeat(64),
    previousCheckpointId: 'initial',
  });
  const settled = f.event('turn.settled', {
    turnId: 'prompt',
    outcome: 'completed',
    stopReason: null,
    resultRef: f.resource(
      'managed-turn-result',
      f.record('turn_result', { promptId: 'prompt', state: 'completed' }),
    ),
    usageRef: null,
    pendingOwnersRef: null,
  });
  const checkpoint = {
    ...f.event('checkpoint.committed', {
      checkpointId: 'final',
      coveredSequence: 3,
      previousCheckpointId: 'initial',
      stateRef: f.resource('managed-checkpoint', state),
      boundary: 'turn_complete',
    }),
    sequence: 5,
    eventId: 'final-checkpoint',
  };
  f.append([settled, checkpoint]);
  return { ...f, outcomeRef };
}

// 【補足】永続的に退役（retire＝削除）されたセッションを作る。タイトル（session_metadata）の記録と
// チェックポイントを 1 つ残したうえで、head を DELETED・書き手なし・チェックポイントポインタ消去にし、
// 公開セッションを DELETED、retirement（削除操作の証跡）を設定する。
// turnId を渡すと、チェックポイントが「ターン実行中」の状態になる（未完了作業の検出テスト用）。
function retiredFixture(turnId: string | null = null) {
  const f = fixture();
  f.append([
    f.event('domain.committed', {
      domain: 'session_metadata',
      version: 1,
      operationId: 'title',
      recordRef: f.resource('managed-session_metadata', {
        operationId: 'title',
        revision: 1,
        previousRecordRef: null,
        title: 'retained',
      }),
    }),
  ]);
  const state = createInitialHarnessCheckpoint({
    sessionKey: KEY,
    checkpointId: 'retained',
    coveredSequence: 1,
    activationId: 'activation',
    turnId,
    promptId: turnId,
    definitionRevision: 'definition',
    configRevision: 'config',
    inputDigest: 'a'.repeat(64),
    previousCheckpointId: null,
  });
  const checkpointRef = f.resource('managed-checkpoint', state);
  f.append([
    f.event('checkpoint.committed', {
      checkpointId: 'retained',
      coveredSequence: 1,
      previousCheckpointId: null,
      stateRef: checkpointRef,
      boundary: null,
    }),
  ]);
  f.source.head = {
    ...f.source.head,
    state: 'DELETED',
    writerId: null,
    writerLeaseUntil: null,
    latestCheckpointResourceId: null,
  };
  Object.assign(f.source.publicSession, { status: 'DELETED', deletedAt: 1 });
  Object.assign(f.source, {
    retirement: {
      tenantId: KEY.tenantId,
      sessionId: SESSION,
      operationId: 'delete',
      generation: 1,
      retiredAt: 2,
      recoveryProtected: false,
    },
  });
  return { ...f, checkpointRef };
}

// 【補足】ファイル履歴テスト用のプロンプト ID と、取り消し（undo）の受領記録の雛形。
const HISTORY_PROMPT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HISTORY_RECEIPT = {
  requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  promptId: HISTORY_PROMPT,
  filesChanged: ['absent.txt'],
  conflict: false,
};

// 【補足】ホスト型のファイル履歴（file_history ドメイン記録）を 1 件含むセッションを作る。
// 追跡ファイル（filePath）はバックアップ無し（backupFileName: null ＝ 編集前は存在しなかったファイル）で、
// undo 受領記録を 1 件持つ。fields で記録のフィールドを上書き・追加して、不正な記録のテストに使う。
function hostedHistoryFixture(
  fields: Record<string, unknown> = {},
  filePath = 'absent.txt',
) {
  const f = fixture();
  const snapshots = [
    {
      promptId: HISTORY_PROMPT,
      timestamp: '2026-10-01T00:00:00.000Z',
      trackedFileBackups: {
        [filePath]: {
          backupFileName: null,
          version: 0,
          backupTime: '2026-10-01T00:00:00.000Z',
        },
      },
    },
  ];
  const historyRef = f.resource('managed-file_history', {
    operationId: 'history',
    revision: 1,
    previousRecordRef: null,
    schemaVersion: 1,
    state: {
      ownerSessionId: SESSION,
      snapshots,
      files: { [filePath]: null },
    },
    pendingTurn: null,
    pendingUndo: null,
    undoReceipts: [{ ...HISTORY_RECEIPT, filesChanged: [filePath] }],
    ...fields,
    record: f.record('file_history_snapshot', { snapshots }),
  });
  f.append([
    f.event('domain.committed', {
      domain: 'file_history',
      version: 1,
      operationId: 'history',
      recordRef: historyRef,
    }),
  ]);
  return { ...f, historyRef };
}

// 【補足】リカバリーでサポートされるホスト型ツールプロファイル（ワークスペース内ファイル / 外部ファイル）。
const HOSTED_PROFILES = [
  'hosted-workspace-files/1',
  'hosted-workspace-external-files/1',
];

// 【補足】ワークスペース移行（purpose='migration'）時の追加制約のテスト。
describe('migration profile evidence', () => {
  // 【補足】移行時は、ファイル履歴に絶対パス（元の cwd を含むパス）があると拒否されること
  // （移行先では cwd が変わるため、絶対パスの履歴は正しく復元できない）。
  it('refuses absolute Hosted history during migration', async () => {
    const f = hostedHistoryFixture({}, '/original/cwd/absent.txt');
    await expect(
      verifyRecoverySession(f.source, f.io, 'migration'),
    ).rejects.toThrow();
  });
  it.each([
    {},
    { toolProfile: 'hosted-workspace-files/2' },
    { toolProfile: 'hosted-workspace-shell/1' },
    { toolProfile: 'hosted-workspace-team-lead/1' },
    { toolProfile: 'hosted-workspace-files/1', hookCatalog: {} },
    { toolProfile: 'hosted-workspace-files/1', captureBytes: 1024 },
    // 【補足】移行でサポートされないセッション定義（プロファイル無し、未知のバージョン、Shell / チームリード用プロファイル、
    // フックカタログ付き、キャプチャサイズ指定付き）を unsupported migration profile で拒否すること。
    // %j はパラメータを JSON で表示する vitest の書式指定。
  ])('rejects unsupported frozen definition %j', async (definition) => {
    const f = fixture(definition);
    await expect(
      verifyRecoverySession(f.source, f.io, 'migration'),
    ).rejects.toThrow('unsupported migration profile');
  });
});

describe('verifyRecoverySession', () => {
  // 【補足】エージェント定義に固定（pin）された Skills カタログ参照（skillsRef）が、参照閉包（recovery closure）の
  // 検証で読まれることのテスト。各行は [説明, 参照が宣言するバイト列, 実際に保存されているバイト列, 期待エラー]。
  // stored が undefined なら宣言どおりのバイト列を保存、null なら保存しない（欠落）。
  // 成功時は参照が完了済み（complete）になり、失敗時は完了扱いにならないことを確認する。
  // 旧上限 48KiB 超でも可、新上限 2MiB ちょうどは可、2MiB+1 は拒否、不正 UTF-8・不正カタログ・改ざん・欠落は拒否。
  it.each([
    [
      'published catalog',
      Buffer.from(
        '[{"name":"review","description":"Review","body":"Check the diff."}]',
      ),
      undefined,
      undefined,
    ],
    [
      'corrupt bytes',
      Buffer.from('[]'),
      Buffer.from('{}'),
      'resource bytes conflict',
    ],
    ['missing bytes', Buffer.from('[]'), null, 'missing_resource'],
    [
      'catalog above the previous 48 KiB limit',
      Buffer.from(
        JSON.stringify([
          {
            name: 'review',
            description: 'Review',
            body: 'x'.repeat(48 * 1024),
          },
        ]),
      ),
      undefined,
      undefined,
    ],
    [
      'catalog at the 2 MiB resource limit',
      Buffer.from('[]'.padEnd(2 * 1024 * 1024)),
      undefined,
      undefined,
    ],
    [
      'oversized catalog',
      Buffer.from('[]'.padEnd(2 * 1024 * 1024 + 1)),
      undefined,
      'Invalid agent skills reference',
    ],
    [
      'invalid UTF-8',
      Buffer.from([0xff]),
      undefined,
      'The encoded data was not valid for encoding utf-8',
    ],
    [
      'invalid catalog',
      Buffer.from('[{"name":"review"}]'),
      undefined,
      'Invalid Hosted skill catalog',
    ],
  ] as const)(
    'verifies pinned Skills through the recovery closure: %s',
    async (_name, bytes, stored, error) => {
      const skillsRef: ManagedSessionDurableRef = {
        resourceId: 'agent-skills',
        kind: 'managed-agent-skills',
        schemaVersion: 1,
        byteLength: bytes.length,
        digest: hash(bytes),
      };
      const f = fixture({
        toolProfile: 'hosted-workspace-files/1',
        agentDefinition: {
          agentId: `agent_${'a'.repeat(32)}`,
          revision: '1',
          digest: 'b'.repeat(64),
          skillsRef,
        },
      });
      if (stored !== null)
        f.resources.set(skillsRef.resourceId, stored ?? bytes);
      if (error) {
        await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
          error,
        );
        expect(f.complete.has(skillsRef.resourceId)).toBe(false);
      } else {
        await expect(verifyRecoverySession(f.source, f.io)).resolves.toEqual({
          fileHistory: 'not_captured',
        });
        expect(f.complete.has(skillsRef.resourceId)).toBe(true);
      }
    },
  );

  // 【補足】エージェント定義に固定された指示文（instructionsRef。日本語以外のマルチバイト文字を含む生テキスト）が
  // 検証され完了扱いになること。同じ長さでも中身の違うバイト列なら resource bytes conflict で拒否されること。
  it('captures raw pinned agent instructions and refuses changed bytes', async () => {
    const bytes = Buffer.from('Keep the agent instructions. 保留指令。');
    const instructionsRef: ManagedSessionDurableRef = {
      resourceId: 'agent-instructions',
      kind: 'managed-agent-instructions',
      schemaVersion: 1,
      byteLength: bytes.length,
      digest: hash(bytes),
    };
    const definition = {
      toolProfile: 'hosted-workspace-files/1',
      agentDefinition: {
        agentId: `agent_${'a'.repeat(32)}`,
        revision: '1',
        digest: 'b'.repeat(64),
        instructionsRef,
      },
    };
    const f = fixture(definition);
    f.resources.set(instructionsRef.resourceId, bytes);
    await expect(verifyRecoverySession(f.source, f.io)).resolves.toEqual({
      fileHistory: 'not_captured',
    });
    expect(f.complete.has(instructionsRef.resourceId)).toBe(true);
    const corrupt = fixture(definition);
    corrupt.resources.set(
      instructionsRef.resourceId,
      Buffer.alloc(bytes.length),
    );
    await expect(
      verifyRecoverySession(corrupt.source, corrupt.io),
    ).rejects.toThrow('resource bytes conflict');
  });

  // 【補足】ダイジェスト自体は整合していても、指示文が 64KiB の上限を超えていれば拒否すること。
  it('refuses agent instructions over the 64 KiB cap with a self-consistent digest', async () => {
    const bytes = Buffer.alloc(64 * 1024 + 1, 0x20);
    const instructionsRef: ManagedSessionDurableRef = {
      resourceId: 'agent-instructions',
      kind: 'managed-agent-instructions',
      schemaVersion: 1,
      byteLength: bytes.length,
      digest: hash(bytes),
    };
    const definition = {
      toolProfile: 'hosted-workspace-files/1',
      agentDefinition: {
        agentId: `agent_${'a'.repeat(32)}`,
        revision: '1',
        digest: 'b'.repeat(64),
        instructionsRef,
      },
    };
    const f = fixture(definition);
    f.resources.set(instructionsRef.resourceId, bytes);
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'agent instructions exceed 64 KiB',
    );
  });

  // 【補足】ダイジェストは整合していても、指示文が正しい UTF-8 でなければ（TextDecoder の fatal モードのエラーで）拒否すること。
  it('refuses agent instructions bytes that are not valid UTF-8 with a self-consistent digest', async () => {
    const bytes = Buffer.from([0xff, 0xfe, 0xfd]);
    const instructionsRef: ManagedSessionDurableRef = {
      resourceId: 'agent-instructions',
      kind: 'managed-agent-instructions',
      schemaVersion: 1,
      byteLength: bytes.length,
      digest: hash(bytes),
    };
    const definition = {
      toolProfile: 'hosted-workspace-files/1',
      agentDefinition: {
        agentId: `agent_${'a'.repeat(32)}`,
        revision: '1',
        digest: 'b'.repeat(64),
        instructionsRef,
      },
    };
    const f = fixture(definition);
    f.resources.set(instructionsRef.resourceId, bytes);
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'The encoded data was not valid for encoding utf-8',
    );
  });

  it.each([
    {},
    { undoReceipts: undefined },
    {
      undoReceipts: [
        HISTORY_RECEIPT,
        {
          ...HISTORY_RECEIPT,
          requestId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          filesChanged: [],
          conflict: true,
        },
      ],
    },
    // 【補足】正当なファイル履歴（既定、undoReceipts の無い旧形式、衝突ありの undo を含む複数受領）を受け入れ、
    // fileHistory: 'captured' を返すこと。履歴リソースが読まれ、全参照が完了し、バックアップファイルが無いので
    // verifyBackup は呼ばれないことも確認する。
  ])('preserves valid and legacy Hosted undo history (%j)', async (fields) => {
    const f = hostedHistoryFixture(fields);
    await expect(verifyRecoverySession(f.source, f.io)).resolves.toEqual({
      fileHistory: 'captured',
    });
    expect(f.io.read).toHaveBeenCalledWith(f.historyRef);
    expect(f.complete.size).toBe(f.refs.size);
    expect(f.io.verifyBackup).not.toHaveBeenCalled();
  });

  it.each([
    { undoReceipts: {} },
    { undoReceipts: null },
    { undoReceipts: [{ ...HISTORY_RECEIPT, requestId: 'invalid' }] },
    {
      undoReceipts: [
        {
          ...HISTORY_RECEIPT,
          promptId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        },
      ],
    },
    { undoReceipts: [HISTORY_RECEIPT, HISTORY_RECEIPT] },
    { undoReceipts: [{ ...HISTORY_RECEIPT, filesChanged: ['untracked.txt'] }] },
    { undoReceipts: [{ ...HISTORY_RECEIPT, conflict: true }] },
    {
      undoReceipts: [
        { ...HISTORY_RECEIPT, filesChanged: ['absent.txt', 'absent.txt'] },
      ],
    },
    { undoReceipts: [{ ...HISTORY_RECEIPT, extra: true }] },
    { pendingMessageId: 42 },
    { pendingMessageId: 'message-without-turn' },
    // 【補足】実行時の読み手（live reader）が拒否するファイル履歴記録は、リカバリーでも拒否すること:
    // undoReceipts が配列でない/null、不正な requestId、未知の promptId、重複受領、追跡外のファイル、
    // 変更ファイルありなのに conflict: true、ファイル名の重複、余分なフィールド、不正な pendingMessageId。
    // 拒否された履歴リソースは完了扱いにならない。
  ])('refuses Hosted records the live reader rejects (%j)', async (fields) => {
    const f = hostedHistoryFixture(fields);
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      /Invalid Hosted file history/u,
    );
    expect(f.io.read).toHaveBeenCalledWith(f.historyRef);
    expect(f.complete.has(f.historyRef.resourceId)).toBe(false);
  });

  // 【補足】退役でチェックポイントポインタ（latestCheckpointResourceId）が消されても、ジャーナルに残る
  // 落ち着いた（settled）チェックポイントのバイト列は読まれて検証されること。
  it('verifies retained settled checkpoint bytes after permanent retirement clears its pointer', async () => {
    const f = retiredFixture();
    await expect(verifyRecoverySession(f.source, f.io)).resolves.toEqual({
      fileHistory: 'not_captured',
    });
    expect(f.io.read).toHaveBeenCalledWith(f.checkpointRef);
    expect(f.complete.size).toBe(f.refs.size);
  });

  // 【補足】ジャーナルまで完全に回収（collect）済みの退役セッション（head: null、retiredHead のみ。
  // compactedThroughRevision ＝ journalRevision）は、JSON 往復後もそのまま移行検証を通ること。
  // トランザクションが無いのでジャーナルの再生（replay）やリソース読み込み（read / enqueue）は一切行わない。
  it('roundtrips fully collected retirement counters without replay or activation', async () => {
    const f = retiredFixture();
    const source: RecoverySessionSource = {
      ...f.source,
      head: null,
      retiredHead: {
        ...f.source.head,
        compactedThroughRevision: f.source.head.journalRevision,
      },
    };
    const roundtrip = JSON.parse(
      JSON.stringify(source),
    ) as RecoverySessionSource;
    const io = {
      ...f.io,
      async *transactions() {},
      nextReference: vi.fn(async () => null),
      enqueue: vi.fn(async () => {}),
    };
    await expect(
      verifyRecoverySession(roundtrip, io, 'migration'),
    ).resolves.toEqual({ fileHistory: 'not_captured' });
    expect(roundtrip.retiredHead).toEqual(source.retiredHead);
    expect(io.read).not.toHaveBeenCalled();
    expect(io.enqueue).not.toHaveBeenCalled();
    expect(roundtrip.publicSession.status).toBe('DELETED');
  });

  it.each([
    { state: 'ACTIVE' },
    { compactedThroughRevision: 0 },
    { tenantId: 'other' },
    { sessionId: 'other' },
    { writerId: 'late-writer' },
    { lastCommitDigest: 'bad' },
    { writerGeneration: Number.MAX_SAFE_INTEGER + 1 },
    { committedSequence: -1 },
    { activationEpoch: 0.5 },
    // 【補足】回収済み退役セッションの retiredHead が壊れている場合（ACTIVE 状態、未回収のリビジョン、
    // 別テナント/別セッション、書き手が残っている、不正なダイジェスト、安全な整数範囲外、負数、小数）を拒否すること。
  ])('rejects damaged collected retirement authority (%j)', async (damage) => {
    const f = retiredFixture();
    const source: RecoverySessionSource = {
      ...f.source,
      head: null,
      retiredHead: {
        ...f.source.head,
        compactedThroughRevision: f.source.head.journalRevision,
        ...damage,
      },
    };
    await expect(
      verifyRecoverySession(source, {
        ...f.io,
        async *transactions() {},
      }),
    ).rejects.toThrow('invalid collected retirement head');
  });

  // 【補足】退役の証跡（retirement）が無いのにチェックポイントポインタが消えている head は、固定された
  // private head として不整合なので拒否すること。
  it('requires retirement evidence before accepting a cleared checkpoint pointer', async () => {
    const f = retiredFixture();
    Object.assign(f.source, { retirement: null });
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'pinned private head',
    );
  });

  it.each([
    { tenantId: 'foreign' },
    { sessionId: 'foreign' },
    { operationId: '' },
    { generation: 2 },
    { retiredAt: 1.5 },
    { recoveryProtected: true },
    // 【補足】退役の証跡が不正・未対応の場合（別テナント/別セッション、空の操作 ID、世代 2、小数の時刻、
    // リカバリー保護付き）を invalid pinned retirement で拒否すること。
  ])('rejects unsupported retirement evidence (%j)', async (damage) => {
    const f = retiredFixture();
    Object.assign(f.source.retirement!, damage);
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'invalid pinned retirement',
    );
  });

  // 【補足】退役しているのに公開セッションが DELETED（墓標）でない場合、および書き手（writerId）が残っている場合を拒否すること。
  it('rejects retirement without the public tombstone or with a remaining writer', async () => {
    const f = retiredFixture();
    Object.assign(f.source.publicSession, { status: 'CLOSED' });
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'invalid pinned retirement',
    );
    Object.assign(f.source.publicSession, { status: 'DELETED' });
    f.source.head = { ...f.source.head, writerId: 'remaining-writer' };
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'invalid pinned retirement',
    );
  });

  // 【補足】退役済みでも通常の検証は緩めないこと: ターン実行中のチェックポイント（未完了作業）や、
  // 改ざんされたチェックポイントのバイト列は拒否する。
  it('still rejects unfinished work and corrupt checkpoint bytes after retirement', async () => {
    const pending = retiredFixture('pending-turn');
    await expect(
      verifyRecoverySession(pending.source, pending.io),
    ).rejects.toThrow('unfinished Harness work');
    const corrupt = retiredFixture();
    corrupt.resources.set(corrupt.checkpointRef.resourceId, Buffer.from('{}'));
    await expect(
      verifyRecoverySession(corrupt.source, corrupt.io),
    ).rejects.toThrow('resource bytes conflict');
  });

  // 【補足】head の journalRevision（どこまで記録済みかを示す水位＝watermark）がジャーナル実体と食い違えば、退役済みでも拒否すること。
  it('still rejects a changed watermark after retirement', async () => {
    const f = retiredFixture();
    f.source.head = {
      ...f.source.head,
      journalRevision: f.source.head.journalRevision + 1,
    };
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'pinned private head',
    );
  });
  // 【補足】本物のマネージドセッションで実行したモデル呼び出し（フック無し）が残すルート（route）と使用量（usage）の
  // リソースを、リカバリー検証が受け入れること。model.attempt は started → output_committed の 2 イベントになる。
  it('verifies route and usage resources written by an actual Hosted model turn without Hooks', async () => {
    const f = await hostedModelFixture();
    expect(f.attempts.map((event) => event.payload['state'])).toEqual([
      'started',
      'output_committed',
    ]);
    expect(f.routeRef.kind).toBe('managed-hosted-model-route');
    expect(f.usageRef.kind).toBe('managed-hosted-model-usage');
    await expect(verifyRecoverySession(f.source, f.io)).resolves.toEqual({
      fileHistory: 'not_captured',
    });
    for (const ref of [f.routeRef, f.usageRef]) {
      expect(f.io.read).toHaveBeenCalledWith(ref);
      expect(f.complete.has(ref.resourceId)).toBe(true);
    }
  });

  // 【補足】すべての診断（モデル統計）リソース種別について、コミット済みの診断リソースが読まれ、完了扱いになること。
  it.each(Object.values(MANAGED_MODEL_STATISTICS_KINDS))(
    'verifies committed diagnostic resource %s',
    async (kind) => {
      const f = await diagnosticResourceFixture(kind);
      expect(f.diagnosticRef.kind).toBe(kind);
      await expect(verifyRecoverySession(f.source, f.io)).resolves.toEqual({
        fileHistory: 'not_captured',
      });
      expect(f.io.read).toHaveBeenCalledWith(f.diagnosticRef);
      expect(f.complete.has(f.diagnosticRef.resourceId)).toBe(true);
    },
  );

  // 【補足】診断リソースが欠落していれば missing_resource、1 ビット反転（`^= 1`）で改ざんされていれば
  // resource bytes conflict で拒否すること。
  it.each(Object.values(MANAGED_MODEL_STATISTICS_KINDS))(
    'refuses missing and corrupted diagnostic resource bytes for %s',
    async (kind) => {
      const missing = await diagnosticResourceFixture(kind);
      missing.resources.delete(missing.diagnosticRef.resourceId);
      await expect(
        verifyRecoverySession(missing.source, missing.io),
      ).rejects.toThrow('missing_resource');
      const corrupt = await diagnosticResourceFixture(kind);
      const bytes = Buffer.from(
        corrupt.resources.get(corrupt.diagnosticRef.resourceId)!,
      );
      bytes[0] ^= 1;
      corrupt.resources.set(corrupt.diagnosticRef.resourceId, bytes);
      await expect(
        verifyRecoverySession(corrupt.source, corrupt.io),
      ).rejects.toThrow('resource bytes conflict');
    },
  );

  // 【補足】モデル呼び出しのルート/使用量リソースについても、欠落・1 ビット改ざんを拒否すること。
  // `as const` で配列要素をリテラル型（'routeRef' | 'usageRef'）に固定し、missing[field] の型付けを可能にしている。
  it.each(['routeRef', 'usageRef'] as const)(
    'refuses a missing or corrupted Hosted model %s',
    async (field) => {
      const missing = await hostedModelFixture();
      missing.resources.delete(missing[field].resourceId);
      await expect(
        verifyRecoverySession(missing.source, missing.io),
      ).rejects.toThrow('missing_resource');
      const corrupt = await hostedModelFixture();
      const bytes = Buffer.from(
        corrupt.resources.get(corrupt[field].resourceId)!,
      );
      bytes[0] ^= 1;
      corrupt.resources.set(corrupt[field].resourceId, bytes);
      await expect(
        verifyRecoverySession(corrupt.source, corrupt.io),
      ).rejects.toThrow('resource bytes conflict');
    },
  );

  // 【補足】ターン完了（turn_result）を書かずに終わったセッションは、未完了の Harness 作業として拒否すること。
  it('still refuses an actual Hosted model turn without its settlement', async () => {
    const f = await hostedModelFixture(false);
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'unfinished Harness work',
    );
  });

  // 【補足】インライン上限を超える巨大なアシスタント応答（7 万文字）が、チャンク分割
  // （managed-message-chunks マニフェスト＋ managed-message-part の各部分）で保存されるケースの検証。
  // 1. verifyRecoverySession が成功し、マニフェストと各部分が参照閉包に入り、連結すると元のテキストに戻ること。
  // 2. 実際の RPC 経路（createRecoveryRpc ＋ PassThrough）で runRecoveryWorker の capture → verify を通し、
  //    両者のマニフェストダイジェストと結果が一致すること。authority 関数が親（Java）側の RPC 応答を模倣する。
  // 3. 部分リソースの欠落・改ざんを拒否すること。
  it('verifies a settled turn whose assistant message is chunked past the inline limit', async () => {
    const text = '长'.repeat(70_000);
    const f = await hostedModelFixture(true, async (session) => {
      await session.sink.write({
        uuid: 'big-answer',
        parentUuid: null,
        sessionId: SESSION,
        timestamp: '2026-10-02T00:00:01.000Z',
        cwd: '/original/cwd',
        version: 'hosted-harness/1',
        type: 'assistant',
        message: { role: 'model', parts: [{ text }] },
      });
    });
    await expect(verifyRecoverySession(f.source, f.io)).resolves.toEqual({
      fileHistory: 'not_captured',
    });
    // Manifest and parts were read and pinned through the reference closure.
    // マニフェストと各部分が、参照閉包を通じて読み込まれ固定（pin）されたこと。
    const kinds = [...f.refs.values()].map((ref) => ref.kind);
    expect(kinds).toContain('managed-message-chunks');
    expect(kinds).toContain('managed-message-part');
    const manifest = [...f.refs.values()].find(
      (ref) => ref.kind === 'managed-message-chunks',
    )!;
    const parts = (
      JSON.parse(f.resources.get(manifest.resourceId)!.toString('utf8')) as {
        parts: ManagedSessionDurableRef[];
      }
    ).parts;
    const reassembled = Buffer.concat(
      parts.map((part) => f.resources.get(part.resourceId)!),
    );
    const record = JSON.parse(reassembled.toString('utf8')) as {
      message?: { parts?: Array<{ text?: string }> };
    };
    expect(record.message?.parts?.[0]?.text).toBe(text);

    const root = await mkdtemp(
      join(await realpath(tmpdir()), 'chunked-recovery-'),
    );
    const input = new PassThrough();
    const output = new PassThrough();
    const rpc = createRecoveryRpc(input, output);
    const sourceJson = JSON.stringify(f.source);
    const sourceDigest = recoveryDigest(sourceJson);
    const context = {
      protocol: 'workspace-recovery/1',
      mode: 'capture',
      request: {
        operationId: '00000000-0000-4000-8000-000000000001',
        tenantId: KEY.tenantId,
        storageId: f.source.binding.storageId,
        sourceRoot: join(root, 'source'),
        bundleRoot: join(root, 'bundle'),
        fileHistoryRoot: join(root, 'history'),
        fenceOperationId: '00000000-0000-4000-8000-000000000002',
        mountRevision: 2,
      },
      registration: {
        tenantId: KEY.tenantId,
        storageId: f.source.binding.storageId,
        mountRevision: 2,
      },
      sourceDigest: recoveryDigest(`${sourceJson}\n`),
      sessionCount: 1,
      capture: null as null | { operationId: string; manifestDigest: string },
    };
    // 【補足】親（マネージドエージェントサーバー）側の RPC 応答を模倣する関数。transaction / resource /
    // enqueueRef / nextRef / completeRef は fixture の io に委譲する。output に書かれた要求を読み取り、
    // 結果（またはエラーコード）を input に 1 行 JSON で書き戻すことで、標準入出力経由の RPC を再現する。
    const assets = new Map<string, unknown>();
    const authority: RecoveryRpc = async (method, value) => {
      const params = value as Record<string, unknown>;
      if (method === 'context') return context;
      if (method === 'sessions')
        return {
          sessions: [
            { sessionId: SESSION, source: f.source, sourceJson, sourceDigest },
          ],
          nextSessionId: null,
        };
      if (method === 'transaction')
        return {
          ...f.transactions[Number(params['revision']) - 1],
          recordEncoding: 'identity',
        };
      if (method === 'resource') {
        const ref = params['ref'] as ManagedSessionDurableRef;
        return { ref, bytesBase64: (await f.io.read(ref)).toString('base64') };
      }
      if (method === 'enqueueRef') {
        await f.io.enqueue(params['ref'] as ManagedSessionDurableRef);
        return {};
      }
      if (method === 'nextRef') return f.io.nextReference();
      if (method === 'completeRef') {
        await f.io.completeReference(params['ref'] as ManagedSessionDurableRef);
        return {};
      }
      if (method === 'asset') {
        assets.set(String(params['key']), params['metadata']);
        return params['metadata'];
      }
      if (method === 'assetLookup')
        return assets.get(String(params['key'])) ?? null;
      if (method === 'assetPage')
        return {
          assets: [...assets]
            .filter(([key]) => key > String(params['afterKey'] ?? ''))
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, metadata]) => ({ key, metadata })),
          nextKey: null,
        };
      if (method === 'sessionComplete') return {};
      if (method === 'finish') return params;
      throw new Error(`Unexpected recovery RPC ${method}`);
    };
    output.on('data', (bytes: Buffer) => {
      const request = JSON.parse(bytes.toString()) as {
        id: number;
        method: string;
        params: unknown;
      };
      void authority(request.method, request.params).then(
        (result) =>
          input.write(`${JSON.stringify({ id: request.id, result })}\n`),
        (error: Error) =>
          input.write(
            `${JSON.stringify({ id: request.id, error: { code: error.message } })}\n`,
          ),
      );
    });
    try {
      for (const directory of [
        context.request.sourceRoot,
        context.request.bundleRoot,
        context.request.fileHistoryRoot,
        join(context.request.bundleRoot, 'workspace'),
      ])
        await mkdir(directory);
      f.complete.clear();
      const capture = (await runRecoveryWorker(rpc)) as {
        manifestDigest: string;
        result: { sessionCount: number; entries: number; assets: number };
      };
      context.capture = {
        operationId: context.request.operationId,
        manifestDigest: capture.manifestDigest,
      };
      context.mode = 'verify';
      f.complete.clear();
      const verify = (await runRecoveryWorker(rpc)) as typeof capture;
      expect(verify.manifestDigest).toBe(capture.manifestDigest);
      expect(verify.result).toEqual(capture.result);
    } finally {
      input.destroy();
      output.destroy();
      await rm(root, { recursive: true, force: true });
    }

    f.resources.delete(parts[1].resourceId);
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'missing_resource',
    );
    f.resources.set(parts[1].resourceId, Buffer.alloc(parts[1].byteLength));
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'resource bytes conflict',
    );
  });

  // 【補足】ジャーナルが空の場合の区別: 書き手が作った head（ACTIVE・リース付き）なのに最初のトランザクション
  // （genesis）が無いものは不整合として拒否し、head 自体が無い（null）セッションはリソースを読まずに受け入れること。
  it('distinguishes an absent head from a writer-created head without genesis', async () => {
    const f = fixture();
    f.transactions.length = 0;
    f.source.head = {
      ...f.source.head,
      state: 'ACTIVE',
      writerLeaseUntil: '2000-01-01T00:00:00',
      journalRevision: 0,
      committedSequence: 0,
      lastCommitDigest: null,
    };
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'unsupported private journal head',
    );
    await expect(
      verifyRecoverySession({ ...f.source, head: null }, f.io),
    ).resolves.toEqual({ fileHistory: 'not_captured' });
    expect(f.io.read).not.toHaveBeenCalled();
  });

  // 【補足】記録内に `resourceId` という名前のフィールドがあっても、kind・digest 等を伴う完全な参照形式でなければ
  // 永続リソース参照（DurableRef）とは見なさず、参照キューに入れないこと（業務データの誤検出防止）。
  it('does not mistake a business resourceId argument for a durable reference', async () => {
    const f = fixture();
    f.append([
      f.event('message.committed', {
        messageId: 'record-id',
        role: 'system',
        parentMessageId: null,
        contentRef: f.resource(
          'managed-message',
          f.record('slash_command', { resourceId: 'business-id' }),
        ),
      }),
    ]);
    await expect(verifyRecoverySession(f.source, f.io)).resolves.toEqual({
      fileHistory: 'not_captured',
    });
    expect(f.refs.has('business-id')).toBe(false);
  });

  // 【補足】許可リストに無い種別（managed-unknown-protocol）のリソース参照が含まれていれば拒否すること
  // （何を意味するか分からないリソースを持つセッションは安全に復元できないため）。
  it('refuses an unexplained referenced resource protocol', async () => {
    const f = fixture();
    const unknown = f.resource('managed-unknown-protocol', {});
    f.append([
      f.event('message.committed', {
        messageId: 'record-id',
        role: 'system',
        parentMessageId: null,
        contentRef: f.resource(
          'managed-message',
          f.record('slash_command', { unknown }),
        ),
      }),
    ]);
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'unsupported resource protocol',
    );
  });

  // 【補足】150 件のトランザクションを持つジャーナルで、トランザクションを 1 件ずつストリーム処理し、
  // 次へ進む（ジェネレーターの yield から戻る）前にそのトランザクションが参照するリソースを読み終えていることを検証する。
  // ＝ 全件をメモリに溜めず、逐次的に検証していることの確認。io.transactions を独自の async ジェネレーターに差し替え、
  // yield の直後（＝検証側が次の要素を要求した時点）に read の呼び出しを確認している。
  it('streams transactions while verifying their resource closure before advancing', async () => {
    const f = fixture();
    let previousRecordRef: ManagedSessionDurableRef | null = null;
    for (let index = 0; index < 150; index++) {
      const recordRef = f.resource('managed-session_metadata', {
        operationId: `title-${index}`,
        revision: index + 1,
        previousRecordRef,
        title: `title-${index}`,
      });
      f.append([
        f.event('domain.committed', {
          domain: 'session_metadata',
          version: 1,
          operationId: `title-${index}`,
          recordRef,
        }),
      ]);
      previousRecordRef = recordRef;
    }
    f.io.transactions = async function* () {
      for (const tx of f.transactions) {
        yield tx;
        expect(f.io.read).toHaveBeenCalled();
        if (tx.journalRevision > 1) {
          const first = JSON.parse(
            Buffer.from(tx.recordBytesBase64, 'base64')
              .toString()
              .split('\n')[0],
          ) as {
            managedSession: {
              payload: { recordRef: ManagedSessionDurableRef };
            };
          };
          expect(f.io.read).toHaveBeenCalledWith(
            first.managedSession.payload.recordRef,
          );
        }
      }
    };
    await expect(verifyRecoverySession(f.source, f.io)).resolves.toEqual({
      fileHistory: 'not_captured',
    });
  });
  // 【補足】ローカルにキャプチャされた Shell のバイナリ出力と、空の stderr の封印（seal）リソースが検証されること。
  // 空ストリームでも封印リソースは必須で、欠落すれば missing_resource で拒否する。
  it('verifies local binary output and the original empty stderr seal', async () => {
    const f = await shellFixture();
    await expect(verifyRecoverySession(f.source, f.io)).resolves.toEqual({
      fileHistory: 'not_captured',
    });
    expect(f.io.read).toHaveBeenCalledWith(
      expect.objectContaining({ resourceId: f.emptySealId }),
    );
    const missing = await shellFixture();
    missing.resources.delete(missing.emptySealId);
    await expect(
      verifyRecoverySession(missing.source, missing.io),
    ).rejects.toThrow('missing_resource');
  });

  // 【補足】プレビュー（'preview'）は同じでも、実際の出力セグメントのバイト列が改ざんされていれば拒否すること。
  it('refuses corrupt local output bytes beyond the preview', async () => {
    const f = await shellFixture();
    f.resources.set(f.localSegmentId, Buffer.from([0xff, 0, 0xa1, 0x42]));
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'resource bytes conflict',
    );
  });

  // 【補足】リモート公開（publication）された Shell 出力では、公開オブジェクト（segment:stdout:0）のバイト列を取得して
  // 検証すること。公開受領証の封印が stdout/stderr の 2 つ揃っていなければ（1 つに減らすと）拒否すること。
  it('verifies remote original publication bytes and requires both original seals', async () => {
    const f = await shellFixture(true);
    await expect(verifyRecoverySession(f.source, f.io)).resolves.toEqual({
      fileHistory: 'not_captured',
    });
    expect(f.io.publicationObject).toHaveBeenCalledWith({
      sessionId: SESSION,
      publicationId: 'publication',
      slotKey: 'segment:stdout:0',
    });
    const missing = await shellFixture(true);
    const receipt = await missing.io.publicationReceipt({
      sessionId: SESSION,
      executionCallId: 'execution',
      sequence: 3,
      outcomeRef: missing.manifestRef,
      manifestRef: missing.manifestRef,
    });
    vi.mocked(missing.io.publicationReceipt).mockResolvedValue({
      ...receipt,
      seals: receipt.seals.slice(0, 1),
    });
    await expect(
      verifyRecoverySession(missing.source, missing.io),
    ).rejects.toThrow('seal ownership conflicts');
  });

  // 【補足】出力本体を直接リソース参照（body.ref）で持つ形式（O2）では、2MiB を超える出力でも受け入れ、
  // SQL 側の封印（seals）を要求せず、公開オブジェクトも取得しないこと。stdout/stderr 両方の本体リソースを読む。
  it('accepts original O2 body.ref content above 2 MiB without SQL seals', async () => {
    const f = await shellFixture(true, 'both');
    await expect(verifyRecoverySession(f.source, f.io)).resolves.toEqual({
      fileHistory: 'not_captured',
    });
    expect(f.io.read).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceId: 'body-stdout',
        byteLength: 2 * 1024 * 1024 + 1,
      }),
    );
    expect(f.io.read).toHaveBeenCalledWith(
      expect.objectContaining({ resourceId: 'body-stderr', byteLength: 0 }),
    );
    expect(f.io.publicationObject).not.toHaveBeenCalled();
  });

  // 【補足】body.ref の本体バイト列の末尾 1 ビットを改ざんすると拒否すること。
  it('refuses corrupted original O2 body.ref bytes', async () => {
    const f = await shellFixture(true, 'both');
    const bytes = Buffer.from(f.binary);
    bytes[bytes.length - 1] ^= 1;
    f.resources.set('body-stdout', bytes);
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'resource bytes conflict',
    );
  });

  // 【補足】stdout だけが body.ref 形式で、stderr はページ（セグメント）形式という混在ケース。
  // stderr 側は空でも封印が必要で、封印が 1 つも無ければ拒否すること。
  it('requires the empty paged stderr seal when stdout uses body.ref', async () => {
    const f = await shellFixture(true, 'stdout');
    await expect(verifyRecoverySession(f.source, f.io)).resolves.toEqual({
      fileHistory: 'not_captured',
    });
    const missing = await shellFixture(true, 'stdout');
    const receipt = await missing.io.publicationReceipt({
      sessionId: SESSION,
      executionCallId: 'execution',
      sequence: 3,
      outcomeRef: missing.manifestRef,
      manifestRef: missing.manifestRef,
    });
    vi.mocked(missing.io.publicationReceipt).mockResolvedValue({
      ...receipt,
      seals: [],
    });
    await expect(
      verifyRecoverySession(missing.source, missing.io),
    ).rejects.toThrow('seal ownership conflicts');
  });

  // 【補足】封印の整合性チェック 2 種:
  // 1. 本体が body.ref（直接参照）なのに、そのストリームの封印が受領証にある → 説明のつかない封印として拒否。
  // 2. ページ形式のストリームの封印ダイジェストが実データと食い違う → original Shell seal conflicts で拒否。
  it('refuses unexplained seals for direct content and conflicting paged seals', async () => {
    const direct = await shellFixture(true, 'both');
    const receipt = await direct.io.publicationReceipt({
      sessionId: SESSION,
      executionCallId: 'execution',
      sequence: 3,
      outcomeRef: direct.manifestRef,
      manifestRef: direct.manifestRef,
    });
    vi.mocked(direct.io.publicationReceipt).mockResolvedValue({
      ...receipt,
      seals: [
        {
          streamId: 'stdout',
          segmentCount: 0,
          byteLength: direct.binary.length,
          digest: hash(direct.binary),
        },
      ],
    });
    await expect(
      verifyRecoverySession(direct.source, direct.io),
    ).rejects.toThrow('seal ownership conflicts');
    const paged = await shellFixture(true, 'stdout');
    const saved = await paged.io.publicationReceipt({
      sessionId: SESSION,
      executionCallId: 'execution',
      sequence: 3,
      outcomeRef: paged.manifestRef,
      manifestRef: paged.manifestRef,
    });
    vi.mocked(paged.io.publicationReceipt).mockResolvedValue({
      ...saved,
      seals: saved.seals.map((seal) => ({ ...seal, digest: 'a'.repeat(64) })),
    });
    await expect(verifyRecoverySession(paged.source, paged.io)).rejects.toThrow(
      'original Shell seal conflicts',
    );
  });

  // 【補足】公開受領証の receiptRevision（受領を記録したジャーナルリビジョン）がジャーナル実体（4）と
  // 異なる（5）場合は、別の時点の受領証として拒否すること。
  it('refuses a remote receipt at a different original journal revision', async () => {
    const f = await shellFixture(true);
    const receipt = await f.io.publicationReceipt({
      sessionId: SESSION,
      executionCallId: 'execution',
      sequence: 3,
      outcomeRef: f.manifestRef,
      manifestRef: f.manifestRef,
    });
    vi.mocked(f.io.publicationReceipt).mockResolvedValue({
      ...receipt,
      receiptRevision: 5,
    });
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'original publication receipt conflicts',
    );
  });

  // 【補足】バックグラウンド起動（detached）の Shell 結果は、出力キャプチャを持たない「未開始」系と同様に扱い、
  // 公開受領証や公開オブジェクトを問い合わせずに検証が通ること。全参照が完了扱いになる。
  it('replays a detached background start handle like the not-started family', async () => {
    const f = await detachedShellFixture();
    await expect(verifyRecoverySession(f.source, f.io)).resolves.toEqual({
      fileHistory: 'not_captured',
    });
    expect(f.io.publicationReceipt).not.toHaveBeenCalled();
    expect(f.io.publicationObject).not.toHaveBeenCalled();
    expect(f.complete.size).toBe(f.refs.size);
  });

  // 【補足】一方で、blocked かつ部分キャプチャ（partial）の結果や、結果リソース（outcome）が欠落した受領は
  // 引き続き拒否すること（detached の受け入れが他のケースまで緩めていないことの確認）。
  it('keeps refusing a blocked partial or committed-free receipt', async () => {
    const partial = await detachedShellFixture({ partial: true });
    await expect(
      verifyRecoverySession(partial.source, partial.io),
    ).rejects.toThrow('unsettled or conflicting Shell receipt');
    const committedFree = await detachedShellFixture();
    committedFree.resources.delete(
      (committedFree.outcomeRef as { resourceId: string }).resourceId,
    );
    await expect(
      verifyRecoverySession(committedFree.source, committedFree.io),
    ).rejects.toThrow();
  });

  // 【補足】プロデューサー喪失によりキャンセル扱いで回復された（キャプチャ無しの）結果も、
  // キャプチャ無しとして受け入れること。公開系の問い合わせは行わない。
  it('replays a recovered cancellation without capture as not captured', async () => {
    const f = await detachedShellFixture({ recoveredCancellation: true });
    await expect(verifyRecoverySession(f.source, f.io)).resolves.toEqual({
      fileHistory: 'not_captured',
    });
    expect(f.io.publicationReceipt).not.toHaveBeenCalled();
    expect(f.io.publicationObject).not.toHaveBeenCalled();
    expect(f.complete.size).toBe(f.refs.size);
  });
  // 【補足】ヘッダーだけの初期ジャーナルが、公開 workspaceId ではなく内部の private workspace キー（KEY）で
  // 検証され、成功すること。全参照が完了し、公開受領証は問い合わせない。
  it('uses the actual private workspace key and verifies an initial journal', async () => {
    const f = fixture();
    expect(await verifyRecoverySession(f.source, f.io)).toEqual({
      fileHistory: 'not_captured',
    });
    expect(f.complete.size).toBe(f.refs.size);
    expect(f.io.publicationReceipt).not.toHaveBeenCalled();
  });

  it.each([
    { toolProfile: 'hosted-workspace-files/1' },
    { toolProfile: 'hosted-workspace-files/2' },
    { toolProfile: 'hosted-workspace-files/3' },
    { toolProfile: 'hosted-workspace-external-files/1' },
    { toolProfile: 'hosted-workspace-files/4' },
    { toolProfile: 'hosted-workspace-shell/1', captureBytes: 1024 },
    { toolProfile: 'hosted-workspace-shell/3', captureBytes: 1024 },
    { toolProfile: 'hosted-workspace-shell/4', captureBytes: 1024 },
    { toolProfile: 'hosted-workspace-team-lead/1', captureBytes: 1024 },
    { toolProfile: 'hosted-workspace-team-lead/2', captureBytes: 1024 },
    { toolProfile: 'hosted-workspace-read/1' },
    // 【補足】セッション作成時に保存され得るすべてのツールプロファイル（ファイル系・外部ファイル・Shell・
    // チームリード・読み取り専用の各バージョン）を、通常のリカバリー（移行ではない）では受け入れること。
  ])('recovers every saved Workspace profile (%j)', async (definition) => {
    // One refused profile would abort recovery for the whole Workspace,
    // so recovery reads the same profile vocabulary creation persists.
    //
    // 日本語
    // 1 つでも拒否されるプロファイルがあるとワークスペース全体のリカバリーが中断してしまうため、
    // リカバリーはセッション作成時に永続化されるのと同じプロファイルの語彙（一覧）を読み取れる必要がある。
    const f = fixture(definition);
    await expect(verifyRecoverySession(f.source, f.io)).resolves.toEqual({
      fileHistory: 'not_captured',
    });
  });

  it.each([
    { toolProfile: 'hosted-workspace-shell/2', captureBytes: 1024 },
    { toolProfile: 'hosted-workspace-files/2', captureBytes: 1024 },
    { toolProfile: 'hosted-workspace-read/1', captureBytes: 1024 },
    // 【補足】作成時に存在し得ない組み合わせ（未知のバージョンや、captureBytes を持たないはずのプロファイルへの指定）は
    // 引き続き拒否すること。
  ])('still refuses an unknown Hosted definition (%j)', async (definition) => {
    const f = fixture(definition);
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      /unsupported Hosted profile|invalid frozen Hosted definition/u,
    );
  });

  it.each([
    { hookCatalog: {} },
    { agentDefinition: {} },
    { initialSelection: {} },
    { lineage: {} },
    { childWorkspaces: true },
    { planMode: true },
    // 【補足】外部ファイルプロファイルでは、フックカタログ・エージェント定義・初期選択・系譜（lineage）・
    // 子ワークスペース・プランモードといったオプションはリカバリー対象外として拒否すること。
  ])('refuses excluded external file recovery options: %j', async (extra) => {
    const f = fixture({
      toolProfile: 'hosted-workspace-external-files/1',
      ...extra,
    });
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'unsupported Hosted profile',
    );
  });

  // 【補足】セッション単位で追加された Skills（sessionSkillsRef）の正しい参照は、どのホスト型プロファイルでも
  // 受け入れ、参照先リソースを検証して完了扱いにすること。
  it.each(HOSTED_PROFILES)(
    'admits a well-formed Session Skills ref on a %s definition',
    async (toolProfile) => {
      const bytes = Buffer.from(
        JSON.stringify([{ name: 'added', description: 'Added', body: 'BODY' }]),
      );
      const sessionSkillsRef: ManagedSessionDurableRef = {
        resourceId: 'session-skills',
        kind: 'managed-agent-skills',
        schemaVersion: 1,
        byteLength: bytes.length,
        digest: hash(bytes),
      };
      const f = fixture({ toolProfile, sessionSkillsRef });
      f.resources.set(sessionSkillsRef.resourceId, bytes);
      await expect(verifyRecoverySession(f.source, f.io)).resolves.toEqual({
        fileHistory: 'not_captured',
      });
      expect(f.complete.has(sessionSkillsRef.resourceId)).toBe(true);
    },
  );

  // 【補足】形式の不完全な sessionSkillsRef（空オブジェクト、サイズ・ダイジェスト欠落）は、
  // プロファイルごとに unsupported Hosted profile として拒否すること。
  it.each(
    HOSTED_PROFILES.flatMap((toolProfile) =>
      [{}, { resourceId: 'session-skills', kind: 'managed-agent-skills' }].map(
        (sessionSkillsRef) => ({ toolProfile, sessionSkillsRef }),
      ),
    ),
  )(
    'refuses a malformed Session Skills ref on a %j definition',
    async ({ toolProfile, sessionSkillsRef }) => {
      const f = fixture({ toolProfile, sessionSkillsRef });
      await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
        'unsupported Hosted profile',
      );
    },
  );

  // 【補足】外部ファイルプロファイルは通常リカバリーでは可だが、移行（migration）では拒否すること
  // （ワークスペース外のファイルは移行先へ持っていけないため）。
  it('does not admit external files into migration', async () => {
    const f = fixture({ toolProfile: 'hosted-workspace-external-files/1' });
    await expect(
      verifyRecoverySession(f.source, f.io, 'migration'),
    ).rejects.toThrow('unsupported migration profile');
  });

  // 【補足】トランザクションのメタデータ（ダイジェスト・長さ）はそのままで、記録本体のバイト列だけを差し替えた場合を拒否すること。
  it('rejects changed bytes even when the stored transaction metadata was not changed', async () => {
    const f = fixture();
    f.transactions[0] = {
      ...f.transactions[0],
      recordBytesBase64: Buffer.from('changed\n').toString('base64'),
    };
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'transaction bytes conflict',
    );
  });

  // 【補足】ジャーナルリビジョンの飛び（1 ではなく 2 から始まる）と、head が宣言するリビジョン（2）まで
  // ジャーナルが届いていない（切り詰められた）場合の両方を拒否すること。
  it('rejects a skipped journal revision and a truncated fixed cut', async () => {
    const f = fixture();
    f.transactions[0] = { ...f.transactions[0], journalRevision: 2 };
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'journal revisions',
    );
    f.transactions[0] = { ...f.transactions[0], journalRevision: 1 };
    f.source.head = { ...f.source.head!, journalRevision: 2 };
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'pinned private head',
    );
  });

  // 【補足】リソースのダイジェスト不一致（中身の差し替え）と、同じ resourceId で異なるメタデータの参照が
  // 既に作業キューに登録されている場合（reference_conflict）の両方を拒否すること。
  it('rejects a resource digest mismatch and conflicting same-ID metadata', async () => {
    const f = fixture();
    f.resources.set('resource-0', Buffer.from('{}'));
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'resource bytes conflict',
    );
    const other = fixture();
    await other.io.enqueue({
      resourceId: 'resource-0',
      kind: 'managed-root',
      schemaVersion: 1,
      byteLength: 2,
      digest: 'a'.repeat(64),
    });
    await expect(verifyRecoverySession(other.source, other.io)).rejects.toThrow(
      'reference_conflict',
    );
  });

  // 【補足】入力を受理（input.accepted）したのにターンが始まっていない（モデル呼び出し前＝before_model の）
  // チェックポイントで止まっているセッションは、処理待ちの入力が残っている＝未完了作業として拒否すること。
  it('refuses a runnable before_model checkpoint with an unresolved accepted input', async () => {
    const f = fixture();
    const inputRef = f.resource('managed-input', 'prompt');
    f.append([
      f.event('input.accepted', {
        inputId: 'turn',
        turnId: 'turn',
        source: 'hosted-harness',
        contentRef: inputRef,
        admissionRef: f.resource('managed-admission', { promptId: 'turn' }),
        deadline: null,
      }),
    ]);
    const state = createInitialHarnessCheckpoint({
      sessionKey: KEY,
      checkpointId: 'checkpoint',
      coveredSequence: 1,
      activationId: 'activation',
      turnId: null,
      promptId: null,
      definitionRevision: 'definition',
      configRevision: 'config',
      inputDigest: 'a'.repeat(64),
      previousCheckpointId: null,
    });
    f.append([
      f.event('checkpoint.committed', {
        checkpointId: 'checkpoint',
        coveredSequence: 1,
        previousCheckpointId: null,
        stateRef: f.resource('managed-checkpoint', state),
        boundary: null,
      }),
    ]);
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'unfinished Harness work',
    );
  });

  // 【補足】上と対になるケース: 入力ではなくタイトル記録だけを持つ before_model チェックポイントは、
  // 処理待ちの作業が無いので受け入れること。
  it('accepts an initial before_model checkpoint without pending work', async () => {
    const f = fixture();
    f.append([
      f.event('domain.committed', {
        domain: 'session_metadata',
        version: 1,
        operationId: 'title',
        recordRef: f.resource('managed-session_metadata', {
          operationId: 'title',
          revision: 1,
          previousRecordRef: null,
          title: 'title',
        }),
      }),
    ]);
    const state = createInitialHarnessCheckpoint({
      sessionKey: KEY,
      checkpointId: 'checkpoint',
      coveredSequence: 1,
      activationId: 'activation',
      turnId: null,
      promptId: null,
      definitionRevision: 'definition',
      configRevision: 'config',
      inputDigest: 'a'.repeat(64),
      previousCheckpointId: null,
    });
    f.append([
      f.event('checkpoint.committed', {
        checkpointId: 'checkpoint',
        coveredSequence: 1,
        previousCheckpointId: null,
        stateRef: f.resource('managed-checkpoint', state),
        boundary: null,
      }),
    ]);
    await expect(verifyRecoverySession(f.source, f.io)).resolves.toEqual({
      fileHistory: 'not_captured',
    });
  });

  // 【補足】ファイル履歴のスナップショットのうち、バックアップファイルを持つもの（existing.txt）だけ
  // verifyBackup で存在確認し、「元々存在しなかった」ことを示す null（new.txt）は確認対象にしないこと。
  // verifyBackup が失敗（missing_backup）すれば検証全体が失敗することも確認する。
  it('verifies every retained backup and preserves original-absence nulls', async () => {
    const f = fixture();
    const snapshots = [
      {
        promptId: 'prompt',
        timestamp: '2026-10-01T00:00:00.000Z',
        trackedFileBackups: {
          'existing.txt': {
            backupFileName: 'backup',
            version: 1,
            backupTime: '2026-10-01T00:00:00.000Z',
          },
          'new.txt': {
            backupFileName: null,
            version: 0,
            backupTime: '2026-10-01T00:00:00.000Z',
          },
        },
      },
    ];
    const ref = f.resource('managed-file_history', {
      operationId: 'history',
      revision: 1,
      previousRecordRef: null,
      record: f.record('file_history_snapshot', { snapshots }),
    });
    f.append([
      f.event('domain.committed', {
        domain: 'file_history',
        version: 1,
        operationId: 'history',
        recordRef: ref,
      }),
    ]);
    await expect(verifyRecoverySession(f.source, f.io)).resolves.toEqual({
      fileHistory: 'captured',
    });
    expect(f.io.verifyBackup).toHaveBeenCalledWith({
      ownerSessionId: SESSION,
      filePath: 'existing.txt',
      backupFileName: 'backup',
      version: 1,
      backupTime: '2026-10-01T00:00:00.000Z',
    });
    expect(
      vi
        .mocked(f.io.verifyBackup)
        .mock.calls.every(([request]) => request.backupFileName !== null),
    ).toBe(true);
    vi.mocked(f.io.verifyBackup).mockRejectedValue(new Error('missing_backup'));
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'missing_backup',
    );
  });

  // 【補足】未対応のドメイン（mcp_configuration）の記録と、リビジョン 2 なのに直前の記録（previousRecordRef）が
  // 無い＝前後関係の壊れたドメイン記録を拒否すること。
  it('rejects unsupported committed domains and broken domain predecessors', async () => {
    const f = fixture();
    f.append([
      f.event('domain.committed', {
        domain: 'mcp_configuration',
        version: 1,
        operationId: 'mcp',
        recordRef: f.resource('managed-mcp_configuration', {}),
      }),
    ]);
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'unsupported committed domain',
    );
    const other = fixture();
    other.append([
      other.event('domain.committed', {
        domain: 'session_metadata',
        version: 1,
        operationId: 'title',
        recordRef: other.resource('managed-session_metadata', {
          operationId: 'title',
          revision: 2,
          previousRecordRef: null,
          title: 'title',
        }),
      }),
    ]);
    await expect(verifyRecoverySession(other.source, other.io)).rejects.toThrow(
      'missing domain predecessor',
    );
  });

  // 【補足】処理中の undo（pendingUndo）が残るファイル履歴は未完了作業として拒否し、
  // 別セッション ID を持つ読み手向け記録（メッセージ）も不正な記録として拒否すること。
  it('rejects a pending Hosted history undo and a foreign reader record', async () => {
    const f = fixture();
    f.append([
      f.event('domain.committed', {
        domain: 'file_history',
        version: 1,
        operationId: 'history',
        recordRef: f.resource('managed-file_history', {
          operationId: 'history',
          revision: 1,
          previousRecordRef: null,
          schemaVersion: 1,
          state: { ownerSessionId: SESSION, snapshots: [], files: {} },
          pendingTurn: null,
          pendingUndo: { requestId: 'undo', promptId: 'prompt' },
          record: f.record('file_history_snapshot', { snapshots: [] }),
        }),
      }),
    ]);
    await expect(verifyRecoverySession(f.source, f.io)).rejects.toThrow(
      'unfinished Harness work',
    );
    const other = fixture();
    other.append([
      other.event('message.committed', {
        messageId: 'record-id',
        role: 'system',
        parentMessageId: null,
        contentRef: other.resource('managed-message', {
          ...other.record('slash_command', {}),
          sessionId: 'wrong',
        }),
      }),
    ]);
    await expect(verifyRecoverySession(other.source, other.io)).rejects.toThrow(
      'invalid reader-facing record',
    );
  });
});

// 【補足】移行対象としての適格性のテスト。
describe('migration profile eligibility', () => {
  // 【補足】落ち着いた状態のファイル系セッションは移行可能。一方、head が無い（一度も初期化されていない）
  // セッションは、通常リカバリーでは許容されるが、移行では uninitialized migration member として拒否すること。
  it('accepts settled files and refuses an uninitialized retained member', async () => {
    const f = fixture();
    await expect(
      verifyRecoverySession(f.source, f.io, 'migration'),
    ).resolves.toBeDefined();
    await expect(
      verifyRecoverySession({ ...f.source, head: null }, f.io, 'migration'),
    ).rejects.toThrow('uninitialized migration member');
  });
});

// 【補足】実行診断（execution diagnostics）を有効にしたモデルターンで記録された診断リソース
// （managed-execution-diagnostics）が、リカバリー検証で参照閉包に含まれ、ちょうど 1 件復元対象になること。
// 診断モジュールは動的 import（await import(...)）で読み込んでいる。
it('restores committed execution diagnostic source resources', async () => {
  const { enableManagedExecutionDiagnostics } = await import(
    '@qwen-code/qwen-code-core/managed-runtime/managed-execution-diagnostics.js'
  );
  const f = await hostedModelFixture(true, async (session) => {
    await enableManagedExecutionDiagnostics(session);
    await session.sink.write({
      uuid: 'diag-assistant',
      parentUuid: null,
      sessionId: SESSION,
      timestamp: '2026-11-07T00:00:00.000Z',
      type: 'assistant',
      cwd: '/original/cwd',
      version: 'hosted-harness/1',
      daemonPromptId: 'prompt',
      message: { role: 'model', parts: [{ text: 'done' }] },
    });
  });
  await expect(verifyRecoverySession(f.source, f.io)).resolves.toBeDefined();
  const diagnostics = [...f.resources.keys()].filter(
    (id) => f.refs.get(id)?.kind === 'managed-execution-diagnostics',
  );
  expect(diagnostics).toHaveLength(1);
});
