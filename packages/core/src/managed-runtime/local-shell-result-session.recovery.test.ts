/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { managedToolDigest } from '../tools/managed-tool-protocol.js';
import type { SessionWriterLease } from '../services/session-writer-lease.js';
import { createManagedHarnessHandle } from './managed-harness-factory.js';
import {
  openManagedSession,
  type ManagedSession,
} from './managed-session-assembly.js';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import { resetManagedRuntimeDispatchGatesForTest } from './managed-runtime-dispatch-gate.js';
import {
  ManagedShellResultSession,
  type LocalShellCaptureRequest,
} from './managed-shell-result-session.js';
import {
  ResourceToolResultSegmentStore,
  type DurableToolResultResourceStore,
} from './resource-tool-result-store.js';
import type { ToolResultEnvelope } from './managed-tool-result.js';

// 【補足】このファイルの役割: managed-shell-result-session.ts の ManagedShellResultSession.acceptRecoveredCancelled()
// （プロセス再起動後の復旧経路）のテスト。結果を生産していたプロセスを失ったフォアグラウンド Shell 呼び出しを、
// 新しいアクティベーション（activation）の下で「キャンセル済み・blocked」の結果としてだけ受理できることを検証する。
// 本番での呼び出し元は packages/cli/src/serve/hosted-runtime-recovery.ts。
// 検証の観点:
//   - 通常の prepare() は新アクティベーションでは拒否されたまま（復旧経路だけが緩い条件を許す）。
//   - マニフェスト無し（producer_lost）のキャンセルは blocked、完全なマニフェスト付きは committed で受理される。
//   - キャプチャの破損・seal 欠落・別ターンのマニフェスト・別実行の intent・リース/アクティベーション喪失は拒否。
//   - 応答喪失後の再試行では、既存の受理結果（tool.receipt）をそのまま返し、再書き込みしない。
//   - キャンセル以外（success / error）や pending の結果は拒否する。
// いずれの拒否でも tool.receipt イベントが 1 件も書かれないこと（receipts() が 0 件）を確認している。

// 【補足】afterEach で後始末する対象の記録。leaseReleased はテスト内でリースを解放済みかどうか
// （解放済みなら二重解放を避け、authority.close() の失敗も無視する）。
const fixtures: Array<{
  root: string;
  session: ManagedSession;
  lease: SessionWriterLease;
  leaseReleased: boolean;
}> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0)) {
    await fixture.session.close();
    if (!fixture.leaseReleased) {
      await fixture.session.releaseActivation();
      await fixture.session.authority.close();
      await fixture.lease.release();
    } else {
      await fixture.session.authority.close().catch(() => undefined);
    }
    await rm(fixture.root, { recursive: true, force: true });
  }
  resetManagedRuntimeDispatchGatesForTest();
});

// 【補足】「Shell 実行中にプロセスが落ち、新しいアクティベーションで再開した」状態を組み立てるヘルパー。手順:
//   1. 書き込みリースを取得し、新規マネージドセッションを開いてハーネスを実行可能にする。
//   2. run_shell_command の tool.intent イベントを追記し、ランタイム待ち（await_runtime）のバッチを
//      コミットする。foreignIntent=true なら intent の executionCallId を別物にする（不整合の再現）。
//   3. キャプチャ用の耐久リソースストア（durable）を、一時ディレクトリへのファイル書き込みで簡易実装する
//      （'wx' で排他作成し、既存なら内容が同じ場合のみ許可）。
//   4. 既定の候補結果は「キャンセル・マニフェスト無し・producer_lost・blocked」。complete=true なら
//      実際に prepare → sink へ 'hello' を書き → finalize して、完全なマニフェスト付きの候補を作る。
//   5. replaceActivation() でアクティベーションを入れ替える（epoch が増える）。チェックポイントは元の
//      アクティベーションのまま runnable であることを確認する。
//   6. 新しいストア（freshStore）で受理側（admission）を作る。receipts() はこの実行の tool.receipt を列挙する。
async function fixture(
  options: { complete?: boolean; foreignIntent?: boolean } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), 'shell-recovery-receipt-'));
  const runtimeBaseDir = path.join(root, 'runtime');
  await mkdir(runtimeBaseDir);
  const transcriptPath = path.join(runtimeBaseDir, 'session.jsonl');
  const key = {
    tenantId: 'tenant-a',
    workspaceId: 'workspace-a',
    sessionId: randomUUID(),
  };
  const lease = await LocalManagedSessionAuthority.acquireWriter({
    runtimeBaseDir,
    sessionId: key.sessionId,
    transcriptPath,
  });
  const native = LocalManagedSessionResourceStore.create({
    runtimeBaseDir,
    sessionKey: key,
  });
  const session = await openManagedSession({
    runtimeBaseDir,
    transcriptPath,
    sessionId: key.sessionId,
    sessionKey: key,
    cwd: root,
    version: 'test',
    workerId: 'worker-a',
    activationLeaseDurationMs: 60_000,
    lease,
    create: {
      definitionRef: await native.publish(
        'managed-definition',
        Buffer.from('{}'),
      ),
      rootSnapshotRef: await native.publish('managed-root', Buffer.from('{}')),
      createdBy: 'test',
    },
  });
  const cleanup = { root, session, lease, leaseReleased: false };
  fixtures.push(cleanup);
  const harness = createManagedHarnessHandle(session);
  await harness.ensureRunnable();
  const input = { command: 'printf hello', is_background: false };
  const argsDigest = managedToolDigest(input);
  const promptId = 'prompt-a';
  const executionCallId = 'execution-a';
  const modelCallId = 'model-call-a';
  const workerCallId = 'worker-call-a';
  const argsRef = await native.publish(
    'managed-tool-args',
    Buffer.from(JSON.stringify(input)),
  );
  const definitionRef = await native.publish(
    'managed-tool-definition',
    Buffer.from('{}'),
  );
  await session.authority.appendExecutionEvent(
    {
      operation: 'toolIntent',
      commandId: 'intent-a',
      sessionKey: key,
      contentDigest: argsRef.digest,
    },
    (sequence) => ({
      v: 1,
      sequence,
      eventId: 'intent-a',
      sessionKey: key,
      kind: 'tool.intent',
      occurredAt: Date.now(),
      subject: {
        type: 'activation',
        scopeId: session.activation.activationId,
        ...session.activation,
      },
      payload: {
        executionCallId: options.foreignIntent
          ? 'foreign-execution'
          : executionCallId,
        batchId: 'batch-a',
        ordinal: 0,
        toolDefinitionRef: definitionRef,
        argsRef,
        outcomeSource: 'runtime',
      },
    }),
    { class: 'harness', activation: session.activation },
  );
  await harness.commitAwaitRuntimeBatch(
    [
      {
        functionCallId: modelCallId,
        toolName: 'run_shell_command',
        executionCallId,
        invocationBindingId: workerCallId,
        capabilityVersion: 'cap-a',
        policyVersion: 'policy-a',
        mediaVersion: null,
        modelMessageId: 'model-a',
        partIndex: 0,
        ordinal: 0,
        inputDigest: argsDigest,
        progressCursor: null,
        attemptId: 'attempt-a',
        routeRef: await native.publish('managed-route', Buffer.from('{}')),
      },
    ],
    { turnId: promptId, promptId },
  );
  const captureRoot = path.join(root, 'captured-resources');
  await mkdir(captureRoot);
  const durable: DurableToolResultResourceStore = {
    async publish(kind, bytes, resourceId = randomUUID()) {
      const ref = {
        kind,
        resourceId,
        schemaVersion: 1,
        byteLength: bytes.length,
        digest: createHash('sha256').update(bytes).digest('hex'),
      };
      const file = path.join(captureRoot, resourceId);
      try {
        await writeFile(file, bytes, { flag: 'wx' });
      } catch {
        if (!(await readFile(file)).equals(bytes))
          throw new Error('Resource conflict.');
      }
      return ref;
    },
    read(ref) {
      return readFile(path.join(captureRoot, ref.resourceId));
    },
  };
  const request: LocalShellCaptureRequest = {
    reference: {
      sessionId: promptId,
      promptId,
      callId: workerCallId,
      argsDigest: `sha256:${argsDigest}`,
    },
    capture: {
      tenantId: key.tenantId,
      sessionId: key.sessionId,
      turnId: promptId,
      executionCallId,
      bindingGeneration: '1',
      capturePolicy: 'complete_required',
    },
  };
  const createAdmission = (store: ResourceToolResultSegmentStore) =>
    new ManagedShellResultSession(
      session,
      store,
      '1',
      () => lease.assertOwnedAndUnchanged(),
      promptId,
      durable,
    );
  const producerStore = new ResourceToolResultSegmentStore(durable);
  let candidate: ToolResultEnvelope = {
    executionStatus: 'cancelled',
    responseParts: [{ text: 'original preview' }],
    error: { message: 'Cancelled output is unavailable.' },
    capture: {
      captureStatus: 'unavailable',
      captureReason: 'producer_lost',
      manifest: null,
      previewTruncated: true,
      deliveryStatus: 'blocked',
    },
  };
  let identity:
    | Awaited<ReturnType<ManagedShellResultSession['prepare']>>['identity']
    | undefined;
  if (options.complete) {
    const prepared = await createAdmission(producerStore).prepare(
      request,
      modelCallId,
    );
    identity = prepared.identity;
    prepared.sink.setStarted(42);
    await prepared.sink.write('stdout', Buffer.from('hello'));
    await prepared.sink.finish('stdout', true);
    await prepared.sink.finish('stderr', true);
    prepared.sink.setProcessResult({
      rawOutput: Buffer.from('hello'),
      output: 'hello',
      exitCode: null,
      signal: 15,
      error: null,
      aborted: true,
      pid: 42,
      executionMethod: 'child_process',
    });
    const complete = await prepared.sink.finalize('cancelled', [
      { text: 'hello' },
    ]);
    expect(complete.capture?.captureStatus).toBe('complete');
    candidate = {
      ...complete,
      capture: { ...complete.capture!, deliveryStatus: 'blocked' },
    };
  }
  await producerStore.close();
  const originalActivation = session.activation;
  await session.replaceActivation();
  expect(session.activation.activationId).not.toBe(
    originalActivation.activationId,
  );
  expect(session.activation.epoch).toBeGreaterThan(originalActivation.epoch);
  const authorization = await session.authority.harnessRunAuthorization();
  expect(authorization.status).toBe('runnable');
  if (authorization.status === 'runnable')
    expect(authorization.checkpoint.identity.activationId).toBe(
      originalActivation.activationId,
    );
  const freshStore = new ResourceToolResultSegmentStore(durable);
  const admission = createAdmission(freshStore);
  const receipts = () =>
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter(
        (e) =>
          e.kind === 'tool.receipt' &&
          e.payload['executionCallId'] === executionCallId,
      );
  return {
    root,
    session,
    lease,
    cleanup,
    key,
    transcriptPath,
    native,
    durable,
    captureRoot,
    request,
    modelCallId,
    candidate,
    freshStore,
    admission,
    receipts,
    identity,
    createAdmission,
  };
}

// 【補足】新アクティベーションでは通常の prepare() は「not committed」で拒否されること（条件を緩めていない）、
// 一方で acceptRecoveredCancelled() はマニフェスト無しのキャンセルを blocked として受理することを検証する。
// 保存された結果資源の中身（decision・identity・envelope）と、ジャーナルに tool.receipt がちょうど 1 件
// 書かれ、その toolOutcomeRef が返却値の outcomeRef と一致することも確認する。
it('recovers a null-manifest cancellation under a new activation without relaxing ordinary prepare', async () => {
  const f = await fixture();
  await expect(f.admission.prepare(f.request, f.modelCallId)).rejects.toThrow(
    /not committed/,
  );
  const receipt = await f.admission.acceptRecoveredCancelled(
    f.request,
    f.modelCallId,
    f.candidate,
  );
  expect(receipt).toMatchObject({
    executionCallId: 'execution-a',
    manifest: null,
    deliveryStatus: 'blocked',
    historyRevision: null,
  });
  const saved = JSON.parse(
    (await f.session.resources.read(receipt.outcomeRef)).toString(),
  );
  expect(saved).toMatchObject({
    version: 1,
    decision: 'blocked',
    identity: {
      sessionId: f.key.sessionId,
      turnId: 'prompt-a',
      executionCallId: 'execution-a',
      callId: 'worker-call-a',
      bindingGeneration: '1',
    },
    envelope: {
      executionStatus: 'cancelled',
      capture: {
        captureStatus: 'unavailable',
        captureReason: 'producer_lost',
        manifest: null,
      },
    },
  });
  const journal = await LocalJsonlManagedSessionJournalStore.read({
    transcriptPath: f.transcriptPath,
    runtimeBaseDir: f.lease.runtimeBaseDir,
    sessionKey: f.key,
  });
  expect(journal.events.filter((e) => e.kind === 'tool.receipt')).toHaveLength(
    1,
  );
  expect(f.receipts()[0].payload['toolOutcomeRef']).toEqual(receipt.outcomeRef);
  await f.freshStore.close();
});

// 【補足】完全なマニフェスト付きの候補は、新しいストア経由で stdout（5 バイト）と空の stderr（0 バイト）の
// 両方を readRange で読み直して検証したうえで committed として受理されることを検証する
// （readRange をスパイして、実際に両ストリームが照合されたことを確認している）。
it('admits a real complete manifest through a fresh store, verifying nonempty stdout and empty stderr seals', async () => {
  const f = await fixture({ complete: true });
  const range = vi.spyOn(f.freshStore, 'readRange');
  const receipt = await f.admission.acceptRecoveredCancelled(
    f.request,
    f.modelCallId,
    f.candidate,
  );
  expect(receipt.manifest).toEqual(f.candidate.capture!.manifest);
  expect(receipt.deliveryStatus).toBe('committed');
  expect(range.mock.calls).toContainEqual([
    expect.objectContaining({ streamId: 'stdout', offset: 0, length: 5 }),
  ]);
  expect(range.mock.calls).toContainEqual([
    expect.objectContaining({ streamId: 'stderr', offset: 0, length: 0 }),
  ]);
  const read = await f.freshStore.readRange({
    manifestRef: receipt.manifest!,
    expectedIdentity: f.identity!,
    streamId: 'stdout',
    offset: 0,
    length: 5,
  });
  expect(read).toEqual({ status: 'ok', result: Buffer.from('hello') });
  expect(f.receipts()).toHaveLength(1);
  await f.freshStore.close();
});

// 【補足】キャプチャ資源を壊した場合（stdout セグメントの改ざん、stdout の seal 削除、空 stderr の seal 削除）に
// 受理が拒否され、レシートが書かれないことを検証する。資源 ID は ResourceToolResultSegmentStore が
// [captureId, stream, ordinal|'seal'] の SHA-256 から決定的に作るので、テスト側でも同じ式で場所を特定できる。
it.each([
  'corrupt stdout',
  'missing stdout seal',
  'missing empty stderr seal',
] as const)('refuses %s without a cancellation receipt', async (fault) => {
  const f = await fixture({ complete: true });
  const identity = f.identity!;
  const resourceId = (stream: string, ordinal: number | 'seal') =>
    createHash('sha256')
      .update(JSON.stringify([identity.captureId, stream, ordinal]))
      .digest('hex');
  if (fault === 'corrupt stdout')
    await writeFile(
      path.join(f.captureRoot, resourceId('stdout', 0)),
      Buffer.from('wrong'),
    );
  else
    await rm(
      path.join(
        f.captureRoot,
        resourceId(
          fault === 'missing empty stderr seal' ? 'stderr' : 'stdout',
          'seal',
        ),
      ),
    );
  await expect(
    f.admission.acceptRecoveredCancelled(f.request, f.modelCallId, f.candidate),
  ).rejects.toThrow();
  expect(f.receipts()).toHaveLength(0);
  await f.freshStore.close();
});

// 【補足】正しく保存されたマニフェストでも、turnId が別ターンを指していれば「元の呼び出しに束縛されていない」
// として拒否されることを検証する（他のターンの結果を流用させない）。
it('refuses a correctly stored manifest naming a foreign Turn', async () => {
  const f = await fixture({ complete: true });
  const manifest = JSON.parse(
    (await f.durable.read(f.candidate.capture!.manifest!)).toString(),
  );
  const foreign = await f.durable.publish(
    'managed-tool-result-manifest',
    Buffer.from(JSON.stringify({ ...manifest, turnId: 'foreign-turn' })),
  );
  await expect(
    f.admission.acceptRecoveredCancelled(f.request, f.modelCallId, {
      ...f.candidate,
      capture: { ...f.candidate.capture!, manifest: foreign },
    }),
  ).rejects.toThrow(/bind the original/);
  expect(f.receipts()).toHaveLength(0);
  await f.freshStore.close();
});

// 【補足】ジャーナル上の tool.intent が別の executionCallId のものしか無い場合、「intent is missing」で拒否される。
it('refuses an intent belonging to a different execution', async () => {
  const f = await fixture({ foreignIntent: true });
  await expect(
    f.admission.acceptRecoveredCancelled(f.request, f.modelCallId, f.candidate),
  ).rejects.toThrow(/intent is missing/);
  expect(f.receipts()).toHaveLength(0);
  await f.freshStore.close();
});

// 【補足】現在の書き込みリースを解放した後は、復旧受理も拒否されることを検証する（書き込み主体でないプロセスが
// レシートを書かないため）。
it('refuses after the actual current writer lease is released', async () => {
  const f = await fixture();
  await f.lease.release();
  f.cleanup.leaseReleased = true;
  await expect(
    f.admission.acceptRecoveredCancelled(f.request, f.modelCallId, f.candidate),
  ).rejects.toThrow();
  expect(f.receipts()).toHaveLength(0);
  await f.freshStore.close();
});

// 【補足】元の intent が正しくても、現在のアクティベーションを解放済みなら「no longer writable」で拒否される。
it('refuses a released current activation even when the original intent is valid', async () => {
  const f = await fixture();
  await f.session.releaseActivation();
  await expect(
    f.admission.acceptRecoveredCancelled(f.request, f.modelCallId, f.candidate),
  ).rejects.toThrow(/no longer writable/);
  expect(f.receipts()).toHaveLength(0);
  await f.freshStore.close();
});

// 【補足】一度受理した後、応答が失われて（別のストア・別の受理インスタンスで）再試行した場合を検証する。
// 候補（candidate）を undefined にしても、記録済みの元のレシートがそのまま返り、コミット番号は進まず、
// レシートは 1 件のまま、セッション資源・キャプチャ資源への publish は一切呼ばれない（再書き込みしない）。
it('returns the original durable receipt on a lost-reply retry without rewriting it', async () => {
  const f = await fixture();
  const receipt = await f.admission.acceptRecoveredCancelled(
    f.request,
    f.modelCallId,
    f.candidate,
  );
  const saved = await f.session.resources.read(receipt.outcomeRef);
  const publish = vi.spyOn(f.session.resources, 'publish');
  const publishCapture = vi.spyOn(f.durable, 'publish');
  const committed = f.session.authority.committedSequence;
  await f.freshStore.close();
  const fresh = new ResourceToolResultSegmentStore(f.durable);
  const restored = f.createAdmission(fresh);
  expect(
    await restored.acceptRecoveredCancelled(
      f.request,
      f.modelCallId,
      undefined,
    ),
  ).toEqual(receipt);
  expect(f.session.authority.committedSequence).toBe(committed);
  expect(f.receipts()).toHaveLength(1);
  expect(await f.session.resources.read(receipt.outcomeRef)).toEqual(saved);
  expect(publish).not.toHaveBeenCalled();
  expect(publishCapture).not.toHaveBeenCalled();
  await fresh.close();
});

// 【補足】復旧経路が受け付けるのはキャンセル結果だけ。executionStatus が success / error の候補は
// 「not a blocked cancellation」で拒否される（生産プロセスを失った結果を成功扱いにしない）。
it.each(['success', 'error'] as const)(
  'refuses a recovered %s result without producing a cancellation receipt',
  async (executionStatus) => {
    const f = await fixture();
    await expect(
      f.admission.acceptRecoveredCancelled(f.request, f.modelCallId, {
        ...f.candidate,
        executionStatus,
      }),
    ).rejects.toThrow('not a blocked cancellation');
    expect(f.receipts()).toHaveLength(0);
    await f.freshStore.close();
  },
);

// 【補足】deliveryStatus が 'blocked' でなく 'pending' の候補も、復旧用のキャンセル結果ではないので拒否される。
it('refuses an unacknowledged recovered result without producing a cancellation receipt', async () => {
  const f = await fixture();
  await expect(
    f.admission.acceptRecoveredCancelled(f.request, f.modelCallId, {
      ...f.candidate,
      capture: { ...f.candidate.capture!, deliveryStatus: 'pending' },
    }),
  ).rejects.toThrow('not a blocked cancellation');
  expect(f.receipts()).toHaveLength(0);
  await f.freshStore.close();
});
