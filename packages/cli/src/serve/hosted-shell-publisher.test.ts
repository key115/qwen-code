/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: HostedShellPublisher（hosted-shell-publisher.ts）の結合テスト。
// 実物のマネージドセッション（openManagedSession）と、ワーカー側のレジストリ
// （managed-shell-publisher.ts の ManagedShellPublisherRegistry）を Express + 実 HTTP サーバーで
// つなぎ、「ワーカーがシェル出力を HTTP で publisher に送る → publisher が永続ストアへ記録し
// 受領書（receipt）を発行する」という一連の流れを端から端まで検証する。
// 重点的に見ているのは次の 3 点:
// 1. 出力バイト列が欠けず順序どおり保存され、後から範囲読み出しできること
// 2. 失敗（応答喪失・プロデューサー喪失）時に「不完全なのに complete」と偽らないこと
// 3. アクティベーション（activation = セッションの実行権）が差し替えられた後の古い実行を拒否すること
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import {
  createNextTurnReadyHarnessCheckpoint,
  encodeHarnessCheckpointV1,
  parseHarnessCheckpointV1,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { LocalShellCaptureRequest } from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-result-session.js';
import {
  ResourceToolResultSegmentStore,
  type DurableToolResultResourceStore,
} from '@qwen-code/qwen-code-core/managed-runtime/resource-tool-result-store.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import type { ManagedShellCaptureSink } from './managed-runtime-tool-executor.js';
import { HostedShellPublisher } from './hosted-shell-publisher.js';
import {
  boundedShellPreview,
  ManagedShellPublisherRegistry,
  MANAGED_SHELL_PUBLISHER_ROUTE,
  parseShellPublisher,
} from './managed-shell-publisher.js';

// 【補足】各テストで作る一時ディレクトリ・セッション・publisher・HTTP サーバーを保持し、
// afterEach で必ず片付ける（ポートやファイルハンドルのリークでテスト間が干渉しないように）。
// vi.unstubAllGlobals() は一部テストで差し替えた global fetch を元に戻すため。
let root: string | undefined;
let session: ManagedSession | undefined;
let publisher: HostedShellPublisher | undefined;
let server: Server | undefined;
afterEach(async () => {
  vi.unstubAllGlobals();
  await publisher?.close();
  if (server)
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  await session?.close();
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
  session = undefined;
  publisher = undefined;
  server = undefined;
});

// 【補足】ワーカーの内部ルート（publisher 登録）を呼ぶときの HTTP ヘッダー。
// ランタイム用 Bearer トークンとリース（lease）ID/エポックは、下の registry.register() に渡す
// 認証情報と一致させている。不一致だと登録が拒否される。
const headers = {
  authorization: 'Bearer runtime-token',
  'cache-control': 'no-store',
  'content-type': 'application/json',
  'x-qwen-managed-lease-id': 'lease-a',
  'x-qwen-managed-lease-epoch': '1',
};

// 【補足】テスト用の環境一式を組み立てるヘルパー。手順:
// 1. 一時ディレクトリにマネージドセッションを作成し、最初のターン（turn-a）を完了済みにする
// 2. run_shell_command のツール意図（tool.intent）をジャーナルに追記し、
//    commitAwaitRuntime() で「ランタイムの実行結果待ち（await_runtime）」状態にする
// 3. メモリ上の Map で DurableToolResultResourceStore を自作する（同じ resourceId に違う内容を
//    書くと例外にして、上書き事故を検知できるようにしている）
// 4. HostedShellPublisher を起動し、ワーカー側レジストリを Express で公開して HTTP 登録する
// runtimeCallId: durable に記録される呼び出し ID（invocationBindingId）。既定と違う値を渡すと
// 「要求側の callId と永続記録が一致しない」状況を作れる。
async function fixture(runtimeCallId = 'worker-call-a') {
  root = await mkdtemp(path.join(tmpdir(), 'qwen-hosted-publisher-'));
  const key = {
    tenantId: 'tenant-a',
    workspaceId: 'workspace-a',
    sessionId: randomUUID(),
  };
  const local = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey: key,
  });
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'transcript.jsonl'),
    sessionId: key.sessionId,
    sessionKey: key,
    version: 'test',
    workerId: 'worker-a',
    activationLeaseDurationMs: 60_000,
    create: {
      definitionRef: await local.publish(
        'managed-definition',
        Buffer.from('{}'),
      ),
      rootSnapshotRef: await local.publish('managed-root', Buffer.from('{}')),
      createdBy: 'test',
    },
  });
  const authority = session.authority;
  const harness = createManagedHarnessHandle(session);
  const command = (operation: string, commandId: string) => ({
    operation,
    commandId,
    sessionKey: key,
    contentDigest: '1'.repeat(64),
  });
  await harness.ensureRunnable();
  await authority.commitTurnComplete(
    command('settleTurn', 'settle-a'),
    {
      turn: {
        turnId: 'turn-a',
        outcome: 'completed',
        stopReason: 'end_turn',
        resultRef: await local.publish(
          'managed-turn-result',
          Buffer.from(
            JSON.stringify({
              uuid: 'rec-turn-a',
              parentUuid: null,
              sessionId: key.sessionId,
              timestamp: new Date(1).toISOString(),
              type: 'system',
              subtype: 'turn_result',
              cwd: '/workspace',
              version: 'test',
              systemPayload: {
                promptId: 'prompt-a',
                state: 'completed',
                stopReason: 'end_turn',
              },
            }),
          ),
        ),
        occurredAt: 1,
        eventId: 'turn-a',
      },
      boundary: 'turn_complete',
      state: (identity, previous) =>
        encodeHarnessCheckpointV1(
          createNextTurnReadyHarnessCheckpoint({
            previous,
            ...identity,
            activationId: session!.activation.activationId,
            turnId: 'turn-a',
            promptId: 'prompt-a',
          }),
        ),
    },
    { class: 'harness', activation: session.activation },
  );
  // 【補足】ワーカーが publisher に送るキャプチャ要求。reference はモデル側の呼び出し情報、
  // capture は永続記録側の識別情報（どのテナント・セッション・ターン・実行呼び出しか）。
  // capturePolicy 'complete_required' は「全出力を取りきれなければ完了扱いにしない」方針。
  const input = { command: 'printf hello' };
  const request: LocalShellCaptureRequest = {
    reference: {
      sessionId: 'runtime-a',
      promptId: 'prompt-a',
      callId: 'worker-call-a',
      argsDigest: managedToolDigest(input),
    },
    capture: {
      tenantId: key.tenantId,
      sessionId: key.sessionId,
      turnId: 'turn-a',
      executionCallId: 'execution-a',
      bindingGeneration: '1',
      capturePolicy: 'complete_required',
    },
  };
  const definitionRef = await local.publish(
    'managed-tool-definition',
    Buffer.from('{}'),
  );
  const argsRef = await local.publish(
    'managed-tool-args',
    Buffer.from(JSON.stringify(input)),
  );
  await authority.appendExecutionEvent(
    command('toolIntent', 'intent-a'),
    (sequence) => ({
      v: 1,
      sequence,
      eventId: 'intent-a',
      sessionKey: key,
      kind: 'tool.intent',
      occurredAt: 1,
      subject: {
        type: 'activation',
        scopeId: session!.activation.activationId,
        ...session!.activation,
      },
      payload: {
        executionCallId: 'execution-a',
        batchId: 'batch-a',
        ordinal: 0,
        toolDefinitionRef: definitionRef,
        argsRef,
        outcomeSource: 'runtime',
      },
    }),
    { class: 'harness', activation: session.activation },
  );
  await harness.commitAwaitRuntime({
    functionCallId: 'model-call-a',
    toolName: 'run_shell_command',
    executionCallId: 'execution-a',
    invocationBindingId: runtimeCallId,
    capabilityVersion: 'cap-a',
    policyVersion: 'policy-a',
    mediaVersion: null,
    modelMessageId: 'model-a',
    partIndex: 0,
    ordinal: 0,
    inputDigest: managedToolDigest(input),
    progressCursor: null,
    attemptId: 'attempt-a',
    routeRef: await local.publish('managed-route', Buffer.from('{}')),
  });
  const values = new Map<
    string,
    { ref: ManagedSessionDurableRef; bytes: Buffer }
  >();
  const resources: DurableToolResultResourceStore = {
    async publish(kind, bytes, resourceId = randomUUID()) {
      const ref = {
        resourceId,
        kind,
        schemaVersion: 1,
        byteLength: bytes.length,
        digest: createHash('sha256').update(bytes).digest('hex'),
      };
      const previous = values.get(resourceId);
      if (previous && JSON.stringify(previous.ref) !== JSON.stringify(ref))
        throw new Error('Resource conflicts.');
      values.set(resourceId, { ref, bytes: Buffer.from(bytes) });
      return ref;
    },
    async read(ref) {
      const entry = values.get(ref.resourceId);
      if (!entry || JSON.stringify(entry.ref) !== JSON.stringify(ref))
        throw new Error('Resource unavailable.');
      return Buffer.from(entry.bytes);
    },
  };
  // 【補足】writable は publisher が書き込み前に呼ぶ「書き込み可能か」の確認フック。
  // 通常は何もしないモックで、テストによってはここでアクティベーションを差し替えて競合を再現する。
  const writable = vi.fn(async () => {});
  publisher = new HostedShellPublisher(session, resources, writable);
  const descriptor = await publisher.start();
  publisher.register(request, 'model-call-a', 'runtime-a');
  const registry = new ManagedShellPublisherRegistry();
  const app = express();
  registry.register(
    app,
    { token: 'runtime-token', leaseId: 'lease-a', epoch: 1 },
    (id) => id === 'runtime-a',
  );
  // 【補足】ポート 0 で listen すると OS が空きポートを割り当てる（テストの並列実行で衝突しない）。
  // register() は publisher 記述子をワーカーへ登録する POST。引数を変えて不正な再登録も試せる。
  server = createServer(app);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const registrationUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}${MANAGED_SHELL_PUBLISHER_ROUTE.path}`;
  const register = (
    publisherDescriptor = descriptor,
    sessionId = 'runtime-a',
  ) =>
    fetch(registrationUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        protocolVersion: 3,
        toolResult: 'managed-tool-result/1',
        sessionId,
        publisher: publisherDescriptor,
      }),
    });
  expect((await register()).status).toBe(200);
  return {
    request,
    registry,
    resources,
    writable,
    register,
    descriptor,
    values,
  };
}

// 【補足】実プロセスを起動せずに「pid 42 で起動し、終了コード 0 で正常終了した」ことを
// シンクに伝えるヘルパー。実際のシェル実行の代わりに使う。
function physical(sink: ManagedShellCaptureSink): void {
  sink.setStarted(42);
  sink.setProcessResult({
    rawOutput: Buffer.from('preview'),
    output: 'preview',
    exitCode: 0,
    signal: null,
    error: null,
    aborted: false,
    pid: 42,
    executionMethod: 'child_process',
  });
}

// 【補足】正常系の基本。1MiB 超の stdout を HTTP 経由で送り、accept で受領書が committed になる
// ことを確認する。同じ accept を再送しても同じ受領書が返る（冪等性）こと、受領しても
// モデル履歴は進まず checkpoint は await_runtime のまま（結果をモデルへ返すのは別工程）であること、
// 保存済み出力の末尾 9 バイトを範囲読み出しできることも検証する。
it('captures through HTTP and commits one receipt without advancing model history', async () => {
  const { registry, request, resources } = await fixture();
  const { sink, identity } = await registry.prepare(request);
  physical(sink);
  const bytes = Buffer.alloc(1024 * 1024 + 7, 0x91);
  await sink.write('stdout', bytes);
  await sink.write('stderr', Buffer.from('stderr'));
  await Promise.all([sink.finish('stdout', true), sink.finish('stderr', true)]);
  const envelope = await sink.finalize('success', [{ text: 'preview' }]);
  expect(envelope.capture).toMatchObject({
    captureStatus: 'complete',
    deliveryStatus: 'pending',
  });
  const receipt = await registry.accept(identity, envelope);
  expect(receipt.deliveryStatus).toBe('committed');
  expect(await registry.accept(identity, envelope)).toEqual(receipt);
  expect(
    parseHarnessCheckpointV1((await session!.authority.readCheckpointState())!)
      .continuation.phase,
  ).toBe('await_runtime');
  const delivered = {
    ...envelope,
    capture: { ...envelope.capture!, deliveryStatus: receipt.deliveryStatus },
  };
  expect(await publisher!.receipt('execution-a', delivered)).toEqual(receipt);
  const reader = new ResourceToolResultSegmentStore(resources);
  expect(
    await reader.readRange({
      manifestRef: envelope.capture!.manifest!,
      expectedIdentity: identity,
      streamId: 'stdout',
      offset: bytes.length - 9,
      length: 9,
    }),
  ).toEqual({ status: 'ok', result: Buffer.alloc(9, 0x91) });
  await reader.close();
});

// 【補足】write と finish を await せず同時に投げても（Promise.all）、パイプごとに直列化されて
// 書き込み順が崩れず、finish が先に処理されて後続の書き込みが失われたりしないことを検証する。
it('serializes overlapping writes and finish for each process pipe', async () => {
  const { registry, request, resources } = await fixture();
  const { sink, identity } = await registry.prepare(request);
  physical(sink);
  const chunks = [Buffer.alloc(64 * 1024, 0x91), Buffer.from('last bytes')];
  await Promise.all([
    sink.write('stdout', chunks[0]),
    sink.write('stdout', chunks[1]),
    sink.finish('stdout', true),
    sink.finish('stderr', true),
  ]);
  const envelope = await sink.finalize('success', [{ text: 'preview' }]);
  expect(envelope.capture?.captureStatus).toBe('complete');
  expect((await registry.accept(identity, envelope)).deliveryStatus).toBe(
    'committed',
  );
  const reader = new ResourceToolResultSegmentStore(resources);
  expect(
    await reader.readRange({
      manifestRef: envelope.capture!.manifest!,
      expectedIdentity: identity,
      streamId: 'stdout',
      offset: 0,
      length: chunks[0].length + chunks[1].length,
    }),
  ).toEqual({ status: 'ok', result: Buffer.concat(chunks) });
  await reader.close();
});

// 【補足】ストリーム終了（finish）後に遅れて届いた write はエラーにせず無視し、
// キャプチャ全体は complete のまま確定できることを確認する。
it('ignores a write delivered after its stream has finished', async () => {
  const { registry, request } = await fixture();
  const { sink, identity } = await registry.prepare(request);
  physical(sink);
  await sink.write('stdout', Buffer.from('captured'));
  await sink.finish('stdout', true);
  await sink.write('stdout', Buffer.from('late'));
  await sink.finish('stderr', true);

  const envelope = await sink.finalize('success', [{ text: 'preview' }]);
  expect(envelope.capture?.captureStatus).toBe('complete');
  expect((await registry.accept(identity, envelope)).deliveryStatus).toBe(
    'committed',
  );
});

// 【補足】プロセス起動自体に失敗した（pid が無い）場合、実行状態は not_started となり
// キャプチャ（capture）も作られないことを確認する。
it('reports an unstarted process result as not_started', async () => {
  const { registry, request } = await fixture();
  const { sink } = await registry.prepare(request);
  sink.setProcessResult({
    rawOutput: Buffer.alloc(0),
    output: '',
    exitCode: 1,
    signal: null,
    error: new Error('spawn failed'),
    aborted: false,
    pid: undefined,
    executionMethod: 'child_process',
  });

  const envelope = await sink.finalize('cancelled', [], {
    message: 'spawn failed',
  });
  expect(envelope).toMatchObject({
    executionStatus: 'not_started',
    capture: null,
  });
});

// 【補足】global fetch を差し替え、write 要求は publisher に届いて受理されたのに応答だけが
// 失われる状況を再現する。この場合ワーカーは「どこまで保存されたか」を確定できないため、
// 以降の write は送らず（writes === 1）、キャプチャを unavailable/storage_failed として
// 受領書も blocked にする（不確かな出力を complete と偽らない）。コマンド自体は success のまま。
it('irreversibly blocks capture after a lost raw write acknowledgement', async () => {
  const { registry, request } = await fixture();
  const { sink, identity } = await registry.prepare(request);
  physical(sink);
  const fetchActual = globalThis.fetch;
  let writes = 0;
  vi.stubGlobal(
    'fetch',
    async (input: string | URL | Request, init?: RequestInit) => {
      const response = await fetchActual(input, init);
      if (JSON.parse(String(init?.body)).operation === 'write') {
        writes++;
        await response.arrayBuffer();
        throw new Error('reply lost after owner accepted bytes');
      }
      return response;
    },
  );
  await sink.write('stdout', Buffer.from('already accepted'));
  await sink.write('stdout', Buffer.from('must not upload'));
  await Promise.all([sink.finish('stdout', true), sink.finish('stderr', true)]);
  const envelope = await sink.finalize('success', [{ text: 'preview' }]);
  expect(writes).toBe(1);
  expect(envelope.executionStatus).toBe('success');
  expect(envelope.capture).toMatchObject({
    captureStatus: 'unavailable',
    captureReason: 'storage_failed',
  });
  expect((await registry.accept(identity, envelope)).deliveryStatus).toBe(
    'blocked',
  );
  expect(
    parseHarnessCheckpointV1((await session!.authority.readCheckpointState())!)
      .continuation.phase,
  ).toBe('await_runtime');
});

// 【補足】stdout を complete=false で終了（子孫プロセスがパイプを握ったまま等で出力を読み切れない）
// した場合、キャプチャは partial/producer_lost になり受領書は blocked。ただしそれまでに
// 受理済みの先頭部分（prefix）は保存されて読み出せることを確認する。
it('retains the accepted prefix when a producer holds a pipe past the drain boundary', async () => {
  const { registry, request, resources } = await fixture();
  const { sink, identity } = await registry.prepare(request);
  physical(sink);
  const bytes = Buffer.from('accepted before drain');
  await sink.write('stdout', bytes);
  await Promise.all([
    sink.finish('stdout', false),
    sink.finish('stderr', true),
  ]);

  const envelope = await sink.finalize('success', [{ text: 'preview' }]);
  expect(envelope.capture).toMatchObject({
    captureStatus: 'partial',
    captureReason: 'producer_lost',
  });
  expect((await registry.accept(identity, envelope)).deliveryStatus).toBe(
    'blocked',
  );
  const reader = new ResourceToolResultSegmentStore(resources);
  expect(
    await reader.readRange({
      manifestRef: envelope.capture!.manifest!,
      expectedIdentity: identity,
      streamId: 'stdout',
      offset: 0,
      length: bytes.length,
    }),
  ).toEqual({ status: 'ok', result: bytes });
  await reader.close();
});

// 【補足】登録の不変性の検証。同一内容の再登録は 200（冪等）だが、トークンを変えた記述子や
// 別ランタイムセッションへの登録は 409（競合）。テナントが違う要求や、未登録セッションの要求は
// prepare で拒否される（他テナントの publisher に出力を書き込ませないため）。
it('refuses missing registration and immutable descriptor changes', async () => {
  const { registry, request, register, descriptor } = await fixture();
  expect((await register()).status).toBe(200);
  expect(
    (await register({ ...descriptor, token: 'a'.repeat(43) })).status,
  ).toBe(409);
  expect((await register(descriptor, 'another-runtime')).status).toBe(409);
  await expect(
    registry.prepare({
      ...request,
      capture: { ...request.capture, tenantId: 'another-tenant' },
    }),
  ).rejects.toThrow();
  await expect(
    registry.prepare({
      ...request,
      reference: { ...request.reference, sessionId: 'another-runtime' },
    }),
  ).rejects.toThrow(/not registered/);
});

// 【補足】ここから下はフェンシング（fencing）の検証。アクティベーションが差し替えられた
// （別のプロセスがセッションの実行権を引き継いだ）後に、旧アクティベーションの実行結果を
// 受け付けると二重記録になるため、prepare/accept を拒否しなければならない。
it('refuses an original execution after its activation was replaced', async () => {
  const { registry, request } = await fixture();
  await session!.replaceActivation();
  await expect(registry.prepare(request)).rejects.toThrow();
});

// 【補足】prepare の途中（ツール引数の読み出し中 / writable フック中）でアクティベーションが
// 差し替わる競合を、モックで割り込ませて再現する。途中で変わっても prepare が失敗することを確認。
it.each(['argument read', 'writer guard'] as const)(
  'refuses preparation when activation changes during %s',
  async (boundary) => {
    const { registry, request, writable } = await fixture();
    let replaced = false;
    if (boundary === 'argument read') {
      const read = session!.resources.read.bind(session!.resources);
      vi.spyOn(session!.resources, 'read').mockImplementation(async (ref) => {
        const bytes = await read(ref);
        if (ref.kind === 'managed-tool-args') {
          await session!.replaceActivation();
          replaced = true;
        }
        return bytes;
      });
    } else {
      writable.mockImplementationOnce(async () => {
        await session!.replaceActivation();
        replaced = true;
      });
    }
    await expect(registry.prepare(request)).rejects.toThrow();
    expect(replaced).toBe(true);
  },
);

// 【補足】一度成功した prepare でも、差し替え後に同じ要求を再送（replay）したら拒否されること。
it('refuses a prepare replay after activation replacement', async () => {
  const { registry, request } = await fixture();
  await registry.prepare(request);
  await session!.replaceActivation();
  await expect(registry.prepare(request)).rejects.toThrow();
});

// 【補足】永続記録の呼び出し ID を 'other-worker-call' にしておき、要求側の callId
// （worker-call-a）と食い違わせる。呼び出し側の申告ではなく永続記録を正として照合することを確認。
it('checks the durable Runtime binding rather than a caller supplied model ID', async () => {
  const { registry, request } = await fixture('other-worker-call');
  await expect(registry.prepare(request)).rejects.toThrow();
});

// 【補足】accept の途中（保存済み出力の検証で 1MiB セグメントを読んだ時 / 受領書を
// ジャーナルへ追記する直前）でアクティベーションが差し替わるケース。accept は失敗し、
// 差し替え以降ジャーナルは一切進まず、tool.receipt イベントも残らないことを確認する。
it.each(['output verification', 'receipt queue'] as const)(
  'fences activation replacement during %s before committing a receipt',
  async (boundary) => {
    const { registry, request, resources } = await fixture();
    const { sink, identity } = await registry.prepare(request);
    physical(sink);
    await sink.write('stdout', Buffer.alloc(3 * 1024 * 1024, 0x91));
    await Promise.all([
      sink.finish('stdout', true),
      sink.finish('stderr', true),
    ]);
    const envelope = await sink.finalize('success', [{ text: 'preview' }]);
    let replaced = false;
    let replacementSequence = 0;
    const replace = async () => {
      await session!.replaceActivation();
      replaced = true;
      replacementSequence = session!.authority.committedSequence;
    };
    if (boundary === 'output verification') {
      const read = resources.read.bind(resources);
      vi.spyOn(resources, 'read').mockImplementation(async (ref) => {
        const bytes = await read(ref);
        if (!replaced && ref.byteLength === 1024 * 1024) await replace();
        return bytes;
      });
    } else {
      const append = session!.authority.appendExecutionEvent.bind(
        session!.authority,
      );
      vi.spyOn(session!.authority, 'appendExecutionEvent').mockImplementation(
        async (command, event, actor) => {
          if (command.operation === 'recordToolResult') await replace();
          return append(command, event, actor);
        },
      );
    }
    await expect(registry.accept(identity, envelope)).rejects.toThrow();
    expect(replaced).toBe(true);
    expect(session!.authority.committedSequence).toBe(replacementSequence);
    expect(
      session!.authority
        .eventsInSequenceRange(1, session!.authority.committedSequence)
        .filter((event) => event.kind === 'tool.receipt'),
    ).toEqual([]);
    expect(
      parseHarnessCheckpointV1(
        (await session!.authority.readCheckpointState())!,
      ).continuation.phase,
    ).toBe('await_runtime');
  },
);

// 【補足】publisher URL は http://127.0.0.1:<port>/<固定パス> のみ許可。localhost 表記・範囲外ポート・
// クエリ付き・https はすべて拒否する（任意ホストへ送らせる SSRF を防ぐため）。
it.each([
  'http://localhost:1234/internal/hosted-shell-publisher/v1',
  'http://127.0.0.1:65536/internal/hosted-shell-publisher/v1',
  'http://127.0.0.1:1234/internal/hosted-shell-publisher/v1?redirect=x',
  'https://127.0.0.1:1234/internal/hosted-shell-publisher/v1',
])('refuses noncanonical publisher URL %s', (url) =>
  expect(() => parseShellPublisher({ url, token: 'a'.repeat(43) })).toThrow(),
);

// 【補足】ここから boundedShellPreview（モデルへ返すプレビューの切り詰め）の検証。
// NUL 文字は JSON 化で "\u0000"（6 バイト）に膨らむが、それでも JSON 後のサイズが 50KiB 未満に収まること。
it('bounds escaped model preview bytes for inline outcome resources', () => {
  const parts = boundedShellPreview([
    { text: '\u0000'.repeat(100_000) },
    { text: 'ignored' },
  ]);
  expect(Buffer.byteLength(JSON.stringify(parts))).toBeLessThan(50 * 1024);
});

// 【補足】長い出力は「先頭 2KiB + 省略表示 + 末尾」で 8KiB 以内に。Shell は終了コードなどの
// 失敗情報を末尾に出すため末尾を残すことが重要。ちょうど 8192 バイトなら切り詰めない境界値も確認。
it('keeps both ends of a long preview, where Shell reports failures', () => {
  const [part] = boundedShellPreview(
    Array.from({ length: 10_000 }, (_, index) => ({
      text: index === 9_999 ? '\nExit Code: 3' : 'x',
    })),
  ) as Array<{ text: string }>;
  expect(Buffer.byteLength(part.text)).toBeLessThanOrEqual(8 * 1024);
  expect(part.text.startsWith('x'.repeat(2 * 1024))).toBe(true);
  expect(part.text).toContain('preview truncated');
  expect(part.text.endsWith('\nExit Code: 3')).toBe(true);
  expect(boundedShellPreview([{ text: 'x'.repeat(8192) }])).toEqual([
    { text: 'x'.repeat(8192) },
  ]);
});

// 【補足】マルチバイト文字（'中' は UTF-8 で 3 バイト）の途中で切らないこと。途中で切ると
// 置換文字 U+FFFD（文字化け）が混入する。
it('never splits a UTF-8 character at either cut', () => {
  const [part] = boundedShellPreview([{ text: '中'.repeat(5_000) }]) as Array<{
    text: string;
  }>;
  expect(part.text).not.toContain('\uFFFD');
  expect(Buffer.byteLength(part.text)).toBeLessThanOrEqual(8 * 1024);
});

// 【補足】サロゲートペア（絵文字 😀 = 😀）が 2 つの part に分かれて届くケース。
// part 単位では壊れた文字に見えるが、連結すれば 8KiB 以内の正しい文字列になるので
// previewTruncated は false で、結果は 1 つの part にまとめられることを確認する。
it('uses the joined UTF-8 preview to decide whether capture text was truncated', async () => {
  const { registry, request } = await fixture();
  const { sink } = await registry.prepare(request);
  physical(sink);
  await Promise.all([sink.finish('stdout', true), sink.finish('stderr', true)]);
  const parts = [{ text: `${'x'.repeat(8188)}\ud83d` }, { text: '\ude00' }];
  const envelope = await sink.finalize('success', parts);
  expect(envelope.capture).toMatchObject({
    captureStatus: 'complete',
    previewTruncated: false,
  });
  expect(envelope.responseParts).toEqual([{ text: `${'x'.repeat(8188)}😀` }]);
});

// 【補足】publisher の HTTP エンドポイントはトークン（capability）必須で、無し/誤りは 401。
// close() 後は待ち受け自体を止めるため、正しいトークンでも接続に失敗することを確認する。
it('requires the publisher capability and stops listening once closed', async () => {
  const { descriptor } = await fixture();
  const post = (authorization?: string) =>
    fetch(descriptor.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authorization ? { Authorization: authorization } : {}),
      },
      body: JSON.stringify({
        operation: 'finish',
        executionCallId: 'execution-a',
        stream: 'stdout',
        complete: false,
      }),
    });
  expect((await post()).status).toBe(401);
  expect((await post(`Bearer ${'A'.repeat(43)}`)).status).toBe(401);
  await publisher!.close();
  await expect(post(`Bearer ${descriptor.token}`)).rejects.toThrow();
});
