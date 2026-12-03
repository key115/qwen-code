/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-shell-publisher.ts（Hosted 側 Shell パブリッシャー）の
// 「バックグラウンド実行」経路の結合テスト。
// - バックグラウンドシェル（child_run レコード、is_background: true の run_shell_command）と
//   Monitor の監視（monitor_run レコード）について、ワーカーからの出力書き込み → 終了 →
//   finalize → accept の流れで、レコードの出力マニフェストが前進し、終了証拠どおりに
//   決着（settle）することを検証する。
// - ストア障害で拒否された finalize の自動再駆動（redrive）、close 時の drain が実行中の
//   再駆動を待つこと、出力保存失敗時の「blind（部分的）」マニフェスト、Monitor の行分割なども扱う。
// ワーカー側は本物の ManagedShellPublisherRegistry（managed-shell-publisher.ts）を使い、
// 127.0.0.1 上の HTTP 経由でパブリッシャーと通信させる（rig() 参照）。
// 一部のテストは fetch で直接 RPC を送り、不正・拒否されるリクエストを再現する。
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:http';
import express from 'express';
import { afterEach, expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { parseChildShellRun } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-record.js';
import type { DurableToolResultResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/resource-tool-result-store.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  MANAGED_TOOL_RESULT_KINDS,
  MANAGED_TOOL_RESULT_PROTOCOL,
  parseToolResultManifestBytes,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type { ToolResultStoreOutcome } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type {
  ToolResultRangeRequest,
  ToolResultSegmentStore,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result-store.js';
import { HostedChildRunSession } from './hosted-child-run-session.js';
import { HostedMonitorSession } from './hosted-monitor-session.js';
import { HostedMonitorLoop } from './hosted-monitor-loop.js';
import { HostedMonitorRemoteExecutor } from './hosted-monitor-remote-executor.js';
import { parseMonitorRun } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import { HostedShellPublisher } from './hosted-shell-publisher.js';
import { ManagedShellPublisherRegistry } from './managed-shell-publisher.js';

// child_run's shell kind and monitor_run are enabled by the H3 enablement
// slice (#13856): this suite drives both background paths through the real
// gates, with no lift.
// 日本語: child_run のシェル種別と monitor_run は H3 の有効化スライス（#13856）で有効になっている:
// このスイートは両方のバックグラウンド経路を、有効化の持ち上げ（モック）なしで本物のゲート経由で動かす。
// 【補足】以下はテストごとに作り直す共有状態。afterEach でグローバルのスタブ解除、
// パブリッシャー・HTTP サーバー・セッションの close、一時ディレクトリ削除を行う。
let root: string | undefined;
let session: ManagedSession | undefined;
let orchestrator: HostedChildRunSession | undefined;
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
  orchestrator = undefined;
  publisher = undefined;
  server = undefined;
});

// 【補足】rig() が返すテスト環境一式。
// - orchestrator: バックグラウンドシェル（child_run）の記録を管理
// - monitors: Monitor（monitor_run）の記録を管理
// - registry: ワーカー側のパブリッシャー登録表（prepare / accept の入口）
// - resources / store: インメモリのリソースストア・セグメントストア（テスト用の代替）
// - descriptor: パブリッシャーの HTTP 接続先 URL とトークン（直接 fetch で RPC を送るのに使う）
interface Rig {
  key: {
    tenantId: string;
    workspaceId: string;
    sessionId: string;
  };
  orchestrator: HostedChildRunSession;
  monitors: HostedMonitorSession;
  registry: ManagedShellPublisherRegistry;
  resources: DurableToolResultResourceStore;
  store: ToolResultSegmentStore;
  manifests: Set<ManagedSessionDurableRef>;
  descriptor: {
    readonly url: string;
    readonly token: string;
  };
}

/** An in-memory segment store behind the same durable-resource double. （同じ永続リソースの代替（double）の背後にある、インメモリのセグメントストア） */
// 【補足】ToolResultSegmentStore を最小限に実装したもの。publish は Map に保存してダイジェストを返し、
// seal / prefix / readRange は固定値を返す。テストの検証対象ではない部分を簡略化するためのダブル。
function segmentStore(
  values: Map<string, { ref: ManagedSessionDurableRef; bytes: Buffer }>,
): ToolResultSegmentStore {
  return {
    async publish(request: unknown) {
      const req = request as {
        captureId: string;
        streamId: string;
        ordinal: number;
        bytes: Buffer;
      };
      values.set(`${req.captureId}/${req.streamId}/${req.ordinal}`, {
        ref: {} as ManagedSessionDurableRef,
        bytes: Buffer.from(req.bytes),
      });
      const outcome: ToolResultStoreOutcome<{
        ordinal: number;
        byteLength: number;
        digest: string;
      }> = {
        status: 'ok',
        result: {
          ordinal: req.ordinal,
          byteLength: req.bytes.byteLength,
          digest: createHash('sha256').update(req.bytes).digest('hex'),
        },
      };
      return outcome;
    },
    async seal() {
      return {
        status: 'ok' as const,
        result: { segmentCount: 1, byteLength: 0, digest: '0'.repeat(64) },
      };
    },
    async prefix() {
      return {
        status: 'ok' as const,
        result: {
          segmentCount: 1,
          byteLength: 0,
          digest: '0'.repeat(64),
          sealed: false,
        },
      };
    },
    async readRange(_request: ToolResultRangeRequest) {
      return { status: 'ok' as const, result: Buffer.alloc(0) };
    },
    async close() {},
  };
}

// 【補足】テスト環境を組み立てる:
// 1. 一時ディレクトリに本物のマネージドセッションを開き、ハーネスを実行可能状態にする。
// 2. バックグラウンドシェル 'execution-bg' を admit → dispatchStarted → attach（pid 7）まで進める
//    （attach ＝開始の受領書がある状態。これが無いと決着できない）。
// 3. インメモリのリソースストアで HostedShellPublisher を作って HTTP サーバーを起動する。
// 4. ワーカー側の ManagedShellPublisherRegistry を express アプリに登録し、別の HTTP サーバーで公開。
// 5. そのレジストリの登録ルートへ POST し、ランタイムセッション 'runtime-a' にパブリッシャーを
//    結び付ける（本番でワーカーとパブリッシャーが接続する手順の再現）。
async function rig(): Promise<Rig> {
  root = await mkdtemp(path.join(tmpdir(), 'qwen-hosted-bg-'));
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
  const harness = createManagedHarnessHandle(session);
  await harness.ensureRunnable();
  void harness;
  orchestrator = new HostedChildRunSession(
    { authority: session.authority, resources: session.resources },
    key,
  );
  await orchestrator.admit({
    shellId: 'execution-bg',
    ownerScopeId: key.sessionId,
    executionCallId: 'execution-bg',
    args: { command: 'echo hi', is_background: true },
  });
  await orchestrator.dispatchStarted('execution-bg', {
    runtimeBindingId: 'binding-a',
    generation: '1',
  });
  await orchestrator.attach(
    'execution-bg',
    { runtimeBindingId: 'binding-a', generation: '1' },
    { pid: 7 },
  );
  const monitors = new HostedMonitorSession(
    { authority: session.authority, resources: session.resources },
    key,
  );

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
      values.set(resourceId, { ref, bytes: Buffer.from(bytes) });
      return ref;
    },
    async read(ref) {
      const entry = values.get(ref.resourceId);
      if (!entry) throw new Error(`Resource ${ref.resourceId} unavailable.`);
      return Buffer.from(entry.bytes);
    },
  };
  publisher = new HostedShellPublisher(
    session,
    resources,
    async () => {},
    orchestrator,
    monitors,
  );
  const descriptor = await publisher.start();
  const registry = new ManagedShellPublisherRegistry();
  const app = express();
  registry.register(
    app,
    { token: 'runtime-token', leaseId: 'lease-a', epoch: 1 },
    (id) => id === 'runtime-a',
  );
  server = createServer(app);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const registrationUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}${'/internal/managed-runtime/v3/publisher'}`;
  const answer = await fetch(registrationUrl, {
    method: 'POST',
    headers: {
      authorization: 'Bearer runtime-token',
      'cache-control': 'no-store',
      'content-type': 'application/json',
      'x-qwen-managed-lease-id': 'lease-a',
      'x-qwen-managed-lease-epoch': '1',
    },
    body: JSON.stringify({
      protocolVersion: 3,
      toolResult: MANAGED_TOOL_RESULT_PROTOCOL,
      sessionId: 'runtime-a',
      publisher: descriptor,
    }),
  });
  expect(answer.status).toBe(200);
  return {
    key,
    orchestrator,
    monitors,
    registry,
    resources,
    store: segmentStore(values),
    manifests: new Set<ManagedSessionDurableRef>(),
    descriptor,
  };
}

// 【補足】registry.prepare() の引数型に「capture.background が true」を交差型（&）で付け足した型。
// Parameters<F>[0] は関数 F の第 1 引数の型を取り出すユーティリティ型。
type BackgroundRigArg = Parameters<
  ManagedShellPublisherRegistry['prepare']
>[0] & { capture: { background: true } };

// 【補足】バックグラウンドキャプチャの要求（参照情報 + キャプチャ設定）を作る。
// monitoring: true なら Monitor の監視用（行単位の観測を行う）になる。
// executionCallId は既定で 'execution-bg'。Monitor のテストでは呼び出し側で書き換える。
function backgroundRequest(
  key: { tenantId: string; sessionId: string },
  generation: string,
  monitoring = false,
): BackgroundRigArg {
  return {
    reference: {
      sessionId: 'runtime-a',
      promptId: 'prompt-a',
      callId: 'worker-call-a',
      argsDigest: `sha256:${'a'.repeat(64)}`,
    },
    capture: {
      tenantId: key.tenantId,
      sessionId: key.sessionId,
      turnId: 'turn-a',
      ...(monitoring ? { monitoring: true } : {}),
      executionCallId: 'execution-bg',
      bindingGeneration: generation,
      capturePolicy: 'complete_required',
      background: true,
    } as never,
  } as BackgroundRigArg;
}

// 【補足】バックグラウンド実行が登録されていても、同じ Session の各ターンのフォアグラウンド実行
// （プロンプトごと）を登録できること。ただし登録元ターンの身元（promptId）を偽るもの
// （prompt-c のキャプチャを prompt-b として登録）は「Runtime Session conflicts」で拒否される。
it('admits the foreground of every turn of the Session beside a background watch', async () => {
  const r = await rig();
  const bg = backgroundRequest(r.key, '1');
  publisher!.register(
    { reference: bg.reference, capture: bg.capture },
    'model-call-a',
    'prompt-a',
  );
  const fg = (promptId: string) => ({
    reference: {
      sessionId: promptId,
      promptId,
      callId: 'worker-call-b',
      argsDigest: `sha256:${'a'.repeat(64)}`,
    },
    capture: {
      tenantId: r.key.tenantId,
      sessionId: r.key.sessionId,
      turnId: promptId,
      executionCallId: `execution-${promptId}`,
      bindingGeneration: '1',
      capturePolicy: 'complete_required' as const,
    },
  });
  publisher!.register(fg('prompt-a'), 'model-call-a2', 'prompt-a');
  // A later turn's foreground names its own prompt on the same instance.
  // 日本語: 後のターンのフォアグラウンドは、同じインスタンス上で自分自身のプロンプトを名乗る。
  publisher!.register(fg('prompt-b'), 'model-call-b', 'prompt-b');
  // While one that pretends its registering turn's identity is refused.
  // 日本語: 一方、登録するターンの身元を偽るものは拒否される。
  expect(() =>
    publisher!.register(fg('prompt-c'), 'model-call-c', 'prompt-b'),
  ).toThrow(/Runtime Session conflicts/);
});

// 【補足】バックグラウンドシェルの終了処理（exit leg）の正常系:
// 1. stdout に 64KiB、stderr に 4 バイト書くと、記録の outputRef が出力マニフェストへ前進する。
// 2. 終了コード 3 でプロセス結果を設定し、両ストリームを終了 → finalize（error）→ accept。
// 3. 記録は stopReason 'exited' / exitCode 3 で settled になり、最終マニフェストも同じ終了情報と
//    sealed 済みの 2 ストリーム（バイト数も一致）を示す。
// 4. バックグラウンド実行では tool.receipt イベントは作られない（受領は記録の決着そのもの）。
it('runs the background exit leg: revise, seal, settle as one evidence', async () => {
  const r = await rig();
  const request = backgroundRequest(r.key, '1');
  publisher!.register(
    { reference: request.reference, capture: request.capture },
    'model-call-a',
    request.reference.sessionId,
  );
  const prepared = await r.registry.prepare(
    backgroundRequest(r.key, '1') as Parameters<
      ManagedShellPublisherRegistry['prepare']
    >[0],
  );
  prepared.sink.setStarted(1);
  await prepared.sink.write('stdout', Buffer.alloc(64 * 1024, 7));
  await prepared.sink.write('stderr', Buffer.from('warn'));

  // The record's output manifest advanced to what the live capture shows.
  // 日本語: 記録の出力マニフェストは、実行中のキャプチャが示す内容まで前進した。
  let record = parseChildShellRun(
    session!.authority.extensionRecord('child_run', 'execution-bg')!.record,
  );
  expect(record.outputRef?.kind).toBe(MANAGED_TOOL_RESULT_KINDS.manifest);

  prepared.sink.setProcessResult({
    rawOutput: Buffer.alloc(0),
    output: '',
    error: null,
    aborted: false,
    exitCode: 3,
    signal: null,
    pid: undefined,
    executionMethod: 'child_process',
  });
  await prepared.sink.finish('stdout', true);
  await prepared.sink.finish('stderr', true);
  const envelope = await prepared.sink.finalize(
    'error',
    [{ text: 'done' }],
    undefined,
  );
  expect(envelope.executionStatus).toBe('error');
  expect(envelope.capture?.manifest?.kind).toBe(
    MANAGED_TOOL_RESULT_KINDS.manifest,
  );

  await r.registry.accept(prepared.identity, envelope);

  // The record settled with exactly that evidence, and the manifest's
  // physical fields read the same exit.
  // 日本語: 記録はまさにその証拠で決着し、マニフェストの物理フィールドも同じ終了を示す。
  record = parseChildShellRun(
    session!.authority.extensionRecord('child_run', 'execution-bg')!.record,
  );
  expect(record).toMatchObject({
    stopReason: 'exited',
    exitCode: 3,
    exitSignal: null,
    startReceiptRef: record.startReceiptRef,
  });
  expect(record.run.state).toBe('settled');
  expect(record.run.execution).toBe('settled');
  const finalManifest = parseToolResultManifestBytes(
    await (
      session!.resources as {
        read: (ref: ManagedSessionDurableRef) => Promise<Buffer>;
      }
    ).read(record.outputRef!),
  );
  expect(finalManifest.executionStatus).toBe('error');
  expect(finalManifest.exitCode).toBe(3);
  expect(finalManifest.captureStatus).toBe('complete');
  expect(finalManifest.contents.map((each) => each.state)).toEqual([
    'sealed',
    'sealed',
  ]);
  expect(finalManifest.contents[0]!.byteLength).toBe(64 * 1024);
  expect(finalManifest.contents[1]!.byteLength).toBe(4);
  // No second tool.receipt exists anywhere for this outcome.
  // 日本語: この結果について 2 つ目の tool.receipt はどこにも存在しない。
  expect(
    session!.authority
      .eventsInSequenceRange(1, session!.authority.committedSequence)
      .filter((event) => event.kind === 'tool.receipt'),
  ).toHaveLength(0);
});

// 【補足】プラットフォーム側からの停止（SIGTERM）は「終了（exited）」ではなく
// 'stop_requested'（取り消し）として記録され、終了コード・シグナルは null になること。
// それでも出力自体は complete として残る。
it('projects a platform-driven stop as stop_requested, never as an exit', async () => {
  // #13856 A8: the worker marks a stop it was asked to make, the finalize
  // carries the marker, and the record answers cancelled/stop_requested —
  // with no exit evidence, exactly as the contract demands of a stop.
  // 日本語: #13856 A8: ワーカーは依頼された停止に印（marker）を付け、finalize がその印を運び、
  // 記録は cancelled / stop_requested と答える — 終了の証拠は無し。これは契約が停止に求める通り。
  const r = await rig();
  const request = backgroundRequest(r.key, '1');
  publisher!.register(
    { reference: request.reference, capture: request.capture },
    'model-call-a',
    request.reference.sessionId,
  );
  const prepared = await r.registry.prepare(
    backgroundRequest(r.key, '1') as Parameters<
      ManagedShellPublisherRegistry['prepare']
    >[0],
  );
  prepared.sink.setStarted(1);
  await prepared.sink.write('stdout', Buffer.from('half'));
  prepared.sink.setProcessResult({
    rawOutput: Buffer.alloc(0),
    output: '',
    error: null,
    aborted: false,
    exitCode: null,
    signal: 15,
    pid: undefined,
    executionMethod: 'child_process',
  });
  // The registry's terminate path marks the capture before it finalizes.
  // 日本語: レジストリの終了経路は、finalize の前にキャプチャへ印を付ける。
  prepared.sink.setStopRequested();
  await prepared.sink.finish('stdout', true);
  await prepared.sink.finish('stderr', true);
  const envelope = await prepared.sink.finalize('error', [], {
    message: 'Background Shell terminated with SIGTERM.',
  });

  await r.registry.accept(prepared.identity, envelope);

  const record = parseChildShellRun(
    session!.authority.extensionRecord('child_run', 'execution-bg')!.record,
  );
  expect(record).toMatchObject({
    stopReason: 'stop_requested',
    stopRequested: true,
    // A stop by anyone else carries no exit status (contract rule).
    // 日本語: 他者による停止は終了ステータスを持たない（契約上の規則）。
    exitCode: null,
    exitSignal: null,
  });
  expect(record.run.state).toBe('cancelled');
  expect(record.run.execution).toBe('settled');
  // The output still landed: the marker changes the stop's meaning, never
  // the capture's bytes.
  // 日本語: 出力はそれでも保存された: 印が変えるのは停止の意味であって、キャプチャのバイト列ではない。
  const finalManifest = parseToolResultManifestBytes(
    await (
      session!.resources as {
        read: (ref: ManagedSessionDurableRef) => Promise<Buffer>;
      }
    ).read(record.outputRef!),
  );
  expect(finalManifest.captureStatus).toBe('complete');
});

// 【補足】Monitor 監視の流れ:
// 1. prepare 直後（開始の受領書がまだ無い）は、記録の startReceiptRef / outputRef は null のまま。
// 2. attach（開始の受領書）後に HostedMonitorLoop を再開させ、2 行出力すると outputRef が前進する。
//    前進は Monitor 用の経路（monitors）経由でのみ行われ、Shell の経路は使わない。
// 3. 終了コード 0 で finalize → accept すると、最後の観測窓（1 件）をコミットしてから
//    'exited' で settled になる（観測と通知はそれぞれ 1 回だけ）。
it('melds a monitor watch through one terminal step only after its start receipt', async () => {
  const r = await rig();
  const BINDING = { runtimeBindingId: 'binding-a', generation: '1' };
  await r.monitors.admit({
    monitorId: 'monitor-execution',
    ownerScopeId: r.key.sessionId,
    executionCallId: 'monitor-execution',
    args: { command: 'du -sh .', description: 'du watch' },
    maxEvents: 100,
    idleTimeoutMs: 60_000,
    debounceMs: 1_000,
  });
  await r.monitors.dispatchStarted('monitor-execution', BINDING);

  const request = backgroundRequest(r.key, '1', true);
  (request.capture as Record<string, unknown>)['executionCallId'] =
    'monitor-execution';
  publisher!.register(
    { reference: request.reference, capture: request.capture },
    'model-call-m',
    request.reference.sessionId,
  );
  // Production start order: prepare, then supervisor.start, then attach.
  // 日本語: 本番の開始順序: prepare、次に supervisor.start、その次に attach。
  const prepared = await r.registry.prepare(
    request as Parameters<ManagedShellPublisherRegistry['prepare']>[0],
  );
  let record = parseMonitorRun(
    session!.authority.extensionRecord('monitor_run', 'monitor-execution')!
      .record,
  );
  expect(record.startReceiptRef).toBeNull();
  expect(record.outputRef).toBeNull();

  // The proven start's receipt arrives; only now may the record's output
  // advance (and only through the monitor funnel, never the Shell's).
  // 日本語: 開始が証明された受領書が届く。ここで初めて記録の出力が前進できる（しかも Monitor の
  // 合流処理経由でのみで、Shell のものは使わない）。
  await r.monitors.attach('monitor-execution', BINDING, { pid: 8 });
  const loop = new HostedMonitorLoop(
    r.monitors,
    'monitor-execution',
    new HostedMonitorRemoteExecutor(publisher!, {
      broker: {
        monitorControl: () => Promise.reject(new Error('Never stopped.')),
      },
      sessionKey: r.key,
      executionCallId: 'monitor-execution',
      runtimeCallId: 'worker-call-a',
    }),
  );
  await loop.resumeAttached({
    ownerScopeId: r.key.sessionId,
    executionCallId: 'monitor-execution',
    args: { command: 'du -sh .', description: 'du watch' },
    maxEvents: 100,
    idleTimeoutMs: 60_000,
    debounceMs: 1_000,
    runtime: BINDING,
  });

  prepared.sink.setStarted(8);
  await prepared.sink.write('stdout', Buffer.from('line one\nline two\n'));
  record = parseMonitorRun(
    session!.authority.extensionRecord('monitor_run', 'monitor-execution')!
      .record,
  );
  expect(record.outputRef?.kind).toBe(MANAGED_TOOL_RESULT_KINDS.manifest);

  prepared.sink.setProcessResult({
    rawOutput: Buffer.alloc(0),
    output: '',
    error: null,
    aborted: false,
    exitCode: 0,
    signal: null,
    pid: undefined,
    executionMethod: 'child_process',
  });
  await prepared.sink.finish('stdout', true);
  const envelope = await prepared.sink.finalize(
    'success',
    [{ text: 'finished' }],
    undefined,
  );
  await r.registry.accept(prepared.identity, envelope);

  // The finalize awaited the loop's own exit chain: the last window is
  // committed to the record before its settled mark, exactly once.
  // 日本語: finalize はループ自身の終了チェーンを待った: 最後の観測窓は、settled の印より前に、
  // ちょうど 1 回だけ記録へコミットされる。
  record = parseMonitorRun(
    session!.authority.extensionRecord('monitor_run', 'monitor-execution')!
      .record,
  );
  expect(record).toMatchObject({
    observationSequence: 1,
    notifiedThrough: 1,
    stopReason: 'exited',
    run: { state: 'settled', execution: 'settled' },
  });
});

// 【補足】Monitor の自動停止（イベント数上限 max_events / アイドルタイムアウト idle_timeout）の検証。
// パラメータ: [停止理由, finalize がストア障害で拒否されるか, 発火させるタイマーの ms, 観測数]。
// 流れ:
// 1. 偽の broker.monitorControl を用意する。ループが停止を要求すると、ワーカーの停止処理を模して
//    SIGTERM の結果を設定 → 停止印 → ストリーム終了 → finalize → accept を行い、'exited' の証拠を返す。
// 2. HostedMonitorLoop のタイマーは差し替え、テスト側が timers から取り出して手動で発火させる
//    （debounce 1000ms の窓 = max_events、60000ms の窓 = idle_timeout）。
// 3. refused が true のときは advanceOutput を 2 回失敗させ、境界付きの再駆動でのみ
//    出力が保存されることを vi.waitFor（条件が満たされるまでポーリング）で確認する。
// 4. 記録は停止印（stop_requested）ではなく、ループ自身の上限理由（reason）で settled になり、
//    最終マニフェストは complete であること。
it.each([
  // The quota fires from the debounce window that commits its last
  // observation; the idle window fires with nothing observed. A refused
  // finalize still proves the stop, and its redrive lands the output.
  // 日本語: 上限（quota）は最後の観測をコミットする debounce 窓から発火する。アイドル窓は何も観測
  // していない状態で発火する。拒否された finalize でも停止は証明され、その再駆動が出力を保存する。
  ['max_events', false, 1_000, 1],
  ['idle_timeout', false, 60_000, 0],
  ['max_events', true, 1_000, 1],
  ['idle_timeout', true, 60_000, 0],
] as const)(
  'settles the %s auto-stop only on the worker stop evidence, after its final output (refused finalize: %s) (#13896)',
  async (reason, refused, firing, observed) => {
    const r = await rig();
    const BINDING = { runtimeBindingId: 'binding-a', generation: '1' };
    await r.monitors.admit({
      monitorId: 'monitor-execution',
      ownerScopeId: r.key.sessionId,
      executionCallId: 'monitor-execution',
      args: { command: 'tail -f build.log' },
      maxEvents: 1,
      idleTimeoutMs: 60_000,
      debounceMs: 1_000,
    });
    await r.monitors.dispatchStarted('monitor-execution', BINDING);
    const request = backgroundRequest(r.key, '1', true);
    (request.capture as Record<string, unknown>)['executionCallId'] =
      'monitor-execution';
    publisher!.register(
      { reference: request.reference, capture: request.capture },
      'model-call-m',
      request.reference.sessionId,
    );
    const prepared = await r.registry.prepare(
      request as Parameters<ManagedShellPublisherRegistry['prepare']>[0],
    );
    await r.monitors.attach('monitor-execution', BINDING, { pid: 8 });
    // The worker's stop, as its registry answers monitor-stop: the capture
    // finalizes through the publisher first, and only that completion's
    // exit evidence comes back as `exited`.
    // 日本語: ワーカーの停止（レジストリが monitor-stop に答えるのと同じ動き）: キャプチャはまず
    // パブリッシャー経由で finalize し、その完了の終了証拠だけが `exited` として返ってくる。
    const stops: unknown[] = [];
    let advance: { mock: { calls: unknown[] } } | undefined;
    const broker = {
      async monitorControl(operation: unknown) {
        stops.push(operation);
        prepared.sink.setProcessResult({
          rawOutput: Buffer.alloc(0),
          output: '',
          error: null,
          aborted: false,
          exitCode: null,
          signal: 15,
          pid: undefined,
          executionMethod: 'child_process',
        });
        prepared.sink.setStopRequested();
        await prepared.sink.finish('stdout', true);
        await prepared.sink.finish('stderr', true);
        // A store that fails the final forward and its first redrive, then
        // heals: only the bounded redrive can land the sealed output.
        // 日本語: 最後の転送とその最初の再駆動に失敗し、その後回復するストア: sealed 済みの出力を
        // 保存できるのは、回数制限付きの再駆動だけ。
        if (refused)
          advance = vi
            .spyOn(r.monitors, 'advanceOutput')
            .mockRejectedValueOnce(new Error('transient store 5xx #1'))
            .mockRejectedValueOnce(new Error('transient store 5xx #2'));
        try {
          await r.registry.accept(
            prepared.identity,
            await prepared.sink.finalize('error', [], {
              message: 'Background Shell terminated with SIGTERM.',
            }),
          );
        } catch (cause) {
          // The worker's completion records the delivery failure and keeps
          // the exit evidence it answers with.
          // 日本語: ワーカーの完了処理は配信失敗を記録しつつ、応答する終了証拠はそのまま保つ。
          if (!refused) throw cause;
        }
        return {
          operationId: 'worker-call-a',
          state: 'exited' as const,
          unitName: 'qwen-mon-worker-call-a',
          evidence: { exitCode: null, exitSignal: 'SIGTERM' },
        };
      },
    };
    const timers = new Map<number, Array<() => void>>();
    const loop = new HostedMonitorLoop(
      r.monitors,
      'monitor-execution',
      new HostedMonitorRemoteExecutor(publisher!, {
        broker,
        sessionKey: r.key,
        executionCallId: 'monitor-execution',
        runtimeCallId: 'worker-call-a',
      }),
      {
        now: () => Date.now(),
        // Windows fire only when the case drives them.
        // 日本語: 観測窓はテストケースが駆動したときだけ発火する。
        setTimeout: (handler, ms) => {
          timers.set(ms, [...(timers.get(ms) ?? []), handler]);
          return 0 as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: () => undefined,
      },
    );
    await loop.resumeAttached({
      ownerScopeId: r.key.sessionId,
      executionCallId: 'monitor-execution',
      args: { command: 'tail -f build.log' },
      maxEvents: 1,
      idleTimeoutMs: 60_000,
      debounceMs: 1_000,
      runtime: BINDING,
    });

    prepared.sink.setStarted(8);
    if (observed > 0)
      await prepared.sink.write('stdout', Buffer.from('built\n'));
    timers.get(firing)!.shift()!();
    await loop.done;
    if (refused) {
      // The record settles only once the redrive landed the sealed output.
      // 日本語: 記録が決着するのは、再駆動が sealed 済みの出力を保存した後だけ。
      await vi.waitFor(
        async () => {
          const settled = parseMonitorRun(
            session!.authority.extensionRecord(
              'monitor_run',
              'monitor-execution',
            )!.record,
          );
          expect(settled.stopReason).not.toBeNull();
          const manifest = parseToolResultManifestBytes(
            await (
              session!.resources as {
                read: (ref: ManagedSessionDurableRef) => Promise<Buffer>;
              }
            ).read(settled.outputRef!),
          );
          expect(manifest.captureStatus).toBe('complete');
        },
        { timeout: 5_000, interval: 50 },
      );
      expect(advance!.mock.calls.length).toBeGreaterThanOrEqual(3);
    }

    expect(stops).toEqual([
      {
        kind: 'monitor-stop',
        sessionKey: r.key,
        operationId: 'monitor-execution',
        targetOperationId: 'worker-call-a',
      },
    ]);
    const record = parseMonitorRun(
      session!.authority.extensionRecord('monitor_run', 'monitor-execution')!
        .record,
    );
    // The loop's own bound is the reason, proven by the worker — not the
    // stop marker its finalize carried — and the record quotes the sealed
    // output.
    // 日本語: 理由はループ自身の上限であり（ワーカーが証明したもの。finalize が運んだ停止印ではない）、
    // 記録は sealed 済みの出力を参照する。
    expect(record).toMatchObject({
      observationSequence: observed,
      stopReason: reason,
      run: { state: 'settled', execution: 'settled' },
    });
    const finalManifest = parseToolResultManifestBytes(
      await (
        session!.resources as {
          read: (ref: ManagedSessionDurableRef) => Promise<Buffer>;
        }
      ).read(record.outputRef!),
    );
    expect(finalManifest.captureStatus).toBe('complete');
  },
);

// 【補足】上限（maxEvents: 1）に達する出力と同時にプロセスが自然終了した場合、停止要求
// （monitorControl）は一度も送らず、'exited' で決着すること。
// 終了処理の中から停止を出すと、自分自身の完了を待つデッドロックになるため。
it('settles a natural exit that crosses the quota without stopping the watch (#13896)', async () => {
  // The worker answers a stop only after its in-flight finalize returns,
  // and that finalize waits on this exit chain: a stop issued from here
  // would wait on itself until a 30 s request timeout broke the cycle. The
  // physical end supersedes the quota (#13856 R1-30).
  // 日本語: ワーカーが停止に答えるのは実行中の finalize が戻った後だけで、その finalize はこの終了
  // チェーンを待っている: ここから停止を出すと、30 秒のリクエストタイムアウトが循環を断ち切るまで
  // 自分自身を待ち続けることになる。物理的な終了が上限より優先される（#13856 R1-30）。
  const r = await rig();
  const BINDING = { runtimeBindingId: 'binding-a', generation: '1' };
  await r.monitors.admit({
    monitorId: 'monitor-execution',
    ownerScopeId: r.key.sessionId,
    executionCallId: 'monitor-execution',
    args: { command: 'tail -f build.log' },
    maxEvents: 1,
    idleTimeoutMs: 60_000,
    debounceMs: 1_000,
  });
  await r.monitors.dispatchStarted('monitor-execution', BINDING);
  const request = backgroundRequest(r.key, '1', true);
  (request.capture as Record<string, unknown>)['executionCallId'] =
    'monitor-execution';
  publisher!.register(
    { reference: request.reference, capture: request.capture },
    'model-call-m',
    request.reference.sessionId,
  );
  const prepared = await r.registry.prepare(
    request as Parameters<ManagedShellPublisherRegistry['prepare']>[0],
  );
  await r.monitors.attach('monitor-execution', BINDING, { pid: 8 });
  const stops: unknown[] = [];
  const loop = new HostedMonitorLoop(
    r.monitors,
    'monitor-execution',
    new HostedMonitorRemoteExecutor(publisher!, {
      broker: {
        monitorControl: (operation) => {
          stops.push(operation);
          return Promise.reject(new Error('A stop from inside the exit.'));
        },
      },
      sessionKey: r.key,
      executionCallId: 'monitor-execution',
      runtimeCallId: 'worker-call-a',
    }),
    {
      now: () => Date.now(),
      // No window ever fires: the last line reaches the loop only through
      // the exit's own flush.
      // 日本語: 観測窓は一度も発火しない: 最後の行がループに届くのは、終了時のフラッシュ経由だけ。
      setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>,
      clearTimeout: () => undefined,
    },
  );
  await loop.resumeAttached({
    ownerScopeId: r.key.sessionId,
    executionCallId: 'monitor-execution',
    args: { command: 'tail -f build.log' },
    maxEvents: 1,
    idleTimeoutMs: 60_000,
    debounceMs: 1_000,
    runtime: BINDING,
  });

  prepared.sink.setStarted(8);
  await prepared.sink.write('stdout', Buffer.from('built\n'));
  prepared.sink.setProcessResult({
    rawOutput: Buffer.alloc(0),
    output: '',
    error: null,
    aborted: false,
    exitCode: 0,
    signal: null,
    pid: undefined,
    executionMethod: 'child_process',
  });
  await prepared.sink.finish('stdout', true);
  await prepared.sink.finish('stderr', true);
  await r.registry.accept(
    prepared.identity,
    await prepared.sink.finalize('success', [], undefined),
  );
  await loop.done;

  expect(stops).toEqual([]);
  const record = parseMonitorRun(
    session!.authority.extensionRecord('monitor_run', 'monitor-execution')!
      .record,
  );
  expect(record).toMatchObject({
    observationSequence: 1,
    stopReason: 'exited',
    run: { state: 'settled', execution: 'settled' },
  });
});

// 【補足】不正な finalize（exitCode が整数でない）を直接 POST して 1 回失敗させた後でも、
// 正しい finalize で決着できること。以前は最初の拒否がキャッシュされ、以後の finalize すべてに
// 同じ拒否を返し続けて、このキャプチャの終了処理が永久に止まっていた。
it('retries a finalize that failed once instead of caching the refusal forever', async () => {
  const r = await rig();
  const request = backgroundRequest(r.key, '1');
  publisher!.register(
    { reference: request.reference, capture: request.capture },
    'model-call-a',
    request.reference.sessionId,
  );
  const prepared = await r.registry.prepare(
    request as Parameters<ManagedShellPublisherRegistry['prepare']>[0],
  );
  prepared.sink.setStarted(1);
  await prepared.sink.write('stdout', Buffer.from('half a line\n'));
  prepared.sink.setProcessResult({
    rawOutput: Buffer.alloc(0),
    output: '',
    error: null,
    aborted: false,
    exitCode: 0,
    signal: null,
    pid: undefined,
    executionMethod: 'child_process',
  });
  await prepared.sink.finish('stdout', true);
  await prepared.sink.finish('stderr', true);
  // One malformed finalize lands it: anything after used to re-answer
  // that cached rejection forever, wedging this capture's terminal leg.
  // 日本語: 不正な finalize が 1 回届く: 以前はその後のすべてが、キャッシュされた拒否を永遠に
  // 返し続け、このキャプチャの終了処理を詰まらせていた。
  const failed = await fetch(r.descriptor.url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${r.descriptor.token}`,
      'cache-control': 'no-store',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      operation: 'finalize',
      executionCallId: 'execution-bg',
      started: true,
      failed: false,
      process: {
        exitCode: 'not-an-integer',
        signal: null,
        previewBytes: 0,
      },
      executionStatus: 'success',
      responseParts: [],
      previewTruncated: false,
      error: null,
    }),
  });
  expect(failed.status).toBeGreaterThanOrEqual(400);
  const envelope = await prepared.sink.finalize('success', [], undefined);
  expect(envelope.capture?.captureStatus).toBe('complete');
  const record = parseChildShellRun(
    session!.authority.extensionRecord('child_run', 'execution-bg')!.record,
  );
  expect(record).toMatchObject({
    stopReason: 'exited',
    run: { state: 'settled', execution: 'settled' },
  });
});

// 【補足】観測者（HostedMonitorLoop）が登録される前に Monitor が出力して終了した場合でも、
// 残りの行（tail）が 1 件の観測としてコミットされ、'exited' で決着すること。
// lifecycle（prepareLifecycle 済み）が false なら起床（wake）通知も 1 件出るが、
// true の場合はライフサイクル側が通知を担うため、ここでは通知（notifiedThrough）も wake も出さない。
it.each([false, true])(
  'commits an ownerless watch tail with lifecycle preparation=%s',
  async (lifecycle) => {
    const r = await rig();
    const BINDING = { runtimeBindingId: 'binding-a', generation: '1' };
    await r.monitors.admit({
      monitorId: 'monitor-tail',
      ownerScopeId: r.key.sessionId,
      executionCallId: 'monitor-tail',
      args: { command: 'du -sh .', description: 'du watch' },
      maxEvents: 100,
      idleTimeoutMs: 60_000,
      debounceMs: 1_000,
    });
    await r.monitors.dispatchStarted('monitor-tail', BINDING);
    const request = backgroundRequest(r.key, '1', true);
    (request.capture as Record<string, unknown>)['executionCallId'] =
      'monitor-tail';
    publisher!.register(
      { reference: request.reference, capture: request.capture },
      'model-call-m',
      request.reference.sessionId,
    );
    const prepared = await r.registry.prepare(
      request as Parameters<ManagedShellPublisherRegistry['prepare']>[0],
    );
    await r.monitors.attach('monitor-tail', BINDING, { pid: 9 });
    if (lifecycle) publisher!.prepareLifecycle();
    prepared.sink.setStarted(9);
    // The watch ends before any observation arm registers: its decoded
    // lines still commit — with the wake the end should raise too.
    // 日本語: 観測の受け口が登録される前に監視が終わる: デコード済みの行はそれでもコミットされる —
    // 終了が起こすべき起床（wake）も一緒に。
    await prepared.sink.write(
      'stdout',
      Buffer.from('last window\nvery last\n'),
    );
    prepared.sink.setProcessResult({
      rawOutput: Buffer.alloc(0),
      output: '',
      error: null,
      aborted: false,
      exitCode: 0,
      signal: null,
      pid: undefined,
      executionMethod: 'child_process',
    });
    await prepared.sink.finish('stdout', true);
    const envelope = await prepared.sink.finalize('success', [], undefined);
    await r.registry.accept(prepared.identity, envelope);
    const record = parseMonitorRun(
      session!.authority.extensionRecord('monitor_run', 'monitor-tail')!.record,
    );
    expect(record).toMatchObject({
      observationSequence: 1,
      notifiedThrough: lifecycle ? 0 : 1,
      stopReason: 'exited',
      run: { state: 'settled', execution: 'settled' },
    });
    const wakes = session!.authority
      .eventsInSequenceRange(1, session!.authority.committedSequence)
      .filter((event) => event.kind === 'wake.requested');
    expect(wakes).toHaveLength(lifecycle ? 0 : 1);
  },
);

// 【補足】開始の受領書（attach）より先にプロセスが終了した競合のケース:
// 1. attach 前に finalize を POST すると、記録は決着を拒否（4xx）し stopReason は null のまま。
// 2. その後 attach し settleAttached() を呼ぶと、エントリーに残っていた拒否済み本文から
//    クライアントの再試行なしに決着が完了すること。
it('completes a refused exit settle on the record’s own attach, without a client retry', async () => {
  const r = await rig();
  // The exit outruns the start receipt: admitted and dispatched, never yet
  // attached — the exact shape of a fast exit racing the accepted start.
  // 日本語: 終了が開始の受領書を追い越す: admit と dispatch は済んだが、まだ attach されていない —
  // 受理された開始と素早い終了が競合する、まさにその形。
  await r.orchestrator.admit({
    shellId: 'execution-late',
    ownerScopeId: r.key.sessionId,
    executionCallId: 'execution-late',
    args: { command: 'echo bye', is_background: true },
  });
  await r.orchestrator.dispatchStarted('execution-late', {
    runtimeBindingId: 'binding-a',
    generation: '1',
  });
  const request = backgroundRequest(r.key, '1');
  (request.capture as Record<string, unknown>)['executionCallId'] =
    'execution-late';
  publisher!.register(
    { reference: request.reference, capture: request.capture },
    'model-call-a',
    request.reference.sessionId,
  );
  const prepared = await r.registry.prepare(
    request as Parameters<ManagedShellPublisherRegistry['prepare']>[0],
  );
  prepared.sink.setStarted(7);
  await prepared.sink.write('stdout', Buffer.from('done\n'));
  prepared.sink.setProcessResult({
    rawOutput: Buffer.alloc(0),
    output: '',
    error: null,
    aborted: false,
    exitCode: 0,
    signal: null,
    pid: undefined,
    executionMethod: 'child_process',
  });
  await prepared.sink.finish('stdout', true);
  await prepared.sink.finish('stderr', true);
  const first = await fetch(r.descriptor.url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${r.descriptor.token}`,
      'cache-control': 'no-store',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      operation: 'finalize',
      executionCallId: 'execution-late',
      started: true,
      failed: false,
      process: { exitCode: 0, signal: null, previewBytes: 0 },
      executionStatus: 'success',
      responseParts: [],
      previewTruncated: false,
      error: null,
    }),
  });
  // The record refuses a settle it cannot name as attached.
  // 日本語: 記録は、attach 済みと言えない決着を拒否する。
  expect(first.status).toBeGreaterThanOrEqual(400);
  const unattached = parseChildShellRun(
    session!.authority.extensionRecord('child_run', 'execution-late')!.record,
  );
  expect(unattached.stopReason).toBeNull();
  // The start receipt lands through the ordinary accept: the refused
  // finalize completes from the entry's own memory — no client retry.
  // 日本語: 開始の受領書は通常の accept で届く: 拒否された finalize はエントリー自身が覚えている
  // 内容から完了する — クライアントの再試行は不要。
  await r.orchestrator.attach(
    'execution-late',
    { runtimeBindingId: 'binding-a', generation: '1' },
    { pid: 7 },
  );
  await publisher!.settleAttached('execution-late');
  const record = parseChildShellRun(
    session!.authority.extensionRecord('child_run', 'execution-late')!.record,
  );
  expect(record).toMatchObject({
    stopReason: 'exited',
    run: { state: 'settled', execution: 'settled' },
  });
  expect(record.outputRef).not.toBeNull();
});

// 【補足】attach 済みの記録で、最後の出力転送（advanceOutput）が一時的なストア障害で 1 回失敗した場合、
// 拒否された finalize が自動で再駆動（scheduleRedrive）され、クライアントの操作なしに決着すること。
// フェイクタイマーで再駆動の発火を止めておき、「決着前（stopReason null）」の状態を確認してから
// advanceTimersByTimeAsync(0) で発火させる。その後は実タイマーに戻して vi.waitFor で完了を待つ。
it('re-drives a refused final forward on an attached record without any client action', async () => {
  // S15b: the worker finalizes exactly once and moves on; a single
  // transient failure on that last forward leaves the record running
  // forever. The refused body that owns the settle re-drives itself.
  // 日本語: S15b: ワーカーは finalize をちょうど 1 回だけ行って先へ進む。その最後の転送で一時的な
  // 失敗が 1 回起きるだけで、記録は永遠に running のまま残ってしまう。決着を担う拒否済み本文が
  // 自ら再駆動する。
  const r = await rig();
  const BINDING = { runtimeBindingId: 'binding-a', generation: '1' };
  await r.orchestrator.admit({
    shellId: 'execution-strand',
    ownerScopeId: r.key.sessionId,
    executionCallId: 'execution-strand',
    args: { command: 'echo bye', is_background: true },
  });
  await r.orchestrator.dispatchStarted('execution-strand', BINDING);
  await r.orchestrator.attach('execution-strand', BINDING, { pid: 7 });
  const request = backgroundRequest(r.key, '1');
  (request.capture as Record<string, unknown>)['executionCallId'] =
    'execution-strand';
  publisher!.register(
    { reference: request.reference, capture: request.capture },
    'model-call-a',
    request.reference.sessionId,
  );
  const prepared = await r.registry.prepare(
    request as Parameters<ManagedShellPublisherRegistry['prepare']>[0],
  );
  prepared.sink.setStarted(7);
  await prepared.sink.write('stdout', Buffer.from('done\n'));
  prepared.sink.setProcessResult({
    rawOutput: Buffer.alloc(0),
    output: '',
    error: null,
    aborted: false,
    exitCode: 0,
    signal: null,
    pid: undefined,
    executionMethod: 'child_process',
  });
  await prepared.sink.finish('stdout', true);
  await prepared.sink.finish('stderr', true);
  // The one transient failure on the final record forward. Fake timers
  // keep the re-drive tick parked while the pre-re-drive state is read.
  // 日本語: 記録への最後の転送で起きる、1 回だけの一時的な失敗。再駆動前の状態を読む間、
  // フェイクタイマーで再駆動のタイマーを止めておく。
  vi.useFakeTimers();
  const advance = vi
    .spyOn(r.orchestrator, 'advanceOutput')
    .mockRejectedValueOnce(new Error('transient store 5xx'));
  const refused = await fetch(r.descriptor.url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${r.descriptor.token}`,
      'cache-control': 'no-store',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      operation: 'finalize',
      executionCallId: 'execution-strand',
      started: true,
      failed: false,
      process: { exitCode: 0, signal: null, previewBytes: 0 },
      executionStatus: 'success',
      responseParts: [],
      previewTruncated: false,
      error: null,
    }),
  });
  expect(refused.status).toBeGreaterThanOrEqual(400);
  expect(advance).toHaveBeenCalledOnce();
  const stranded = parseChildShellRun(
    session!.authority.extensionRecord('child_run', 'execution-strand')!.record,
  );
  expect(stranded.stopReason).toBeNull();
  // No client retry, no re-attach, no manual settle: the refused body's
  // own re-drive completes the record.
  // 日本語: クライアントの再試行も、再 attach も、手動の決着も無し: 拒否済み本文自身の再駆動が
  // 記録を完了させる。
  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();
  await vi.waitFor(
    () => {
      const record = parseChildShellRun(
        session!.authority.extensionRecord('child_run', 'execution-strand')!
          .record,
      );
      expect(record).toMatchObject({
        stopReason: 'exited',
        run: { state: 'settled', execution: 'settled' },
      });
      expect(record.outputRef).not.toBeNull();
    },
    { timeout: 5_000, interval: 50 },
  );
});

// 【補足】ストアが 2 回続けて失敗（flap）する場合の検証。再駆動は回数制限付きで、
// 試行 1（0ms 後）も失敗するが、試行 2（250ms のバックオフ後）で成功して決着すること。
// フェイクタイマーで 0ms → 400ms と進めて両方の試行を発火させる。
it('heals a refused final forward through the bounded redrive when the store flaps twice (S15c)', async () => {
  // One immediate tick cannot heal a brief store outage: the re-drive is
  // bounded, so a refusal on both the forward and its first retry still
  // lands on its second attempt.
  // 日本語: 即時の 1 回だけでは短いストア障害から回復できない: 再駆動は回数制限付きで行われるので、
  // 転送とその最初の再試行の両方が拒否されても、2 回目の試行で保存される。
  const r = await rig();
  vi.useFakeTimers();
  const BINDING = { runtimeBindingId: 'binding-a', generation: '1' };
  await r.orchestrator.admit({
    shellId: 'execution-flap',
    ownerScopeId: r.key.sessionId,
    executionCallId: 'execution-flap',
    args: { command: 'echo bye', is_background: true },
  });
  await r.orchestrator.dispatchStarted('execution-flap', BINDING);
  await r.orchestrator.attach('execution-flap', BINDING, { pid: 7 });
  const request = backgroundRequest(r.key, '1');
  (request.capture as Record<string, unknown>)['executionCallId'] =
    'execution-flap';
  publisher!.register(
    { reference: request.reference, capture: request.capture },
    'model-call-a',
    request.reference.sessionId,
  );
  const prepared = await r.registry.prepare(
    request as Parameters<ManagedShellPublisherRegistry['prepare']>[0],
  );
  prepared.sink.setStarted(7);
  await prepared.sink.setProcessResult({
    rawOutput: Buffer.alloc(0),
    output: '',
    error: null,
    aborted: false,
    exitCode: 0,
    signal: null,
    pid: undefined,
    executionMethod: 'child_process',
  });
  await prepared.sink.finish('stdout', true);
  await prepared.sink.finish('stderr', true);
  // The route's own advance fails (#1), and the redrive's first attempt
  // meets the same unhealthy store one backoff earlier than it would
  // land: the bounded chain reaches its second attempt with #3.
  // 日本語: ルート自身の前進が失敗し（#1）、再駆動の最初の試行は、保存できるようになる 1 バックオフ前に
  // 同じ不調なストアに当たる（#2）: 回数制限付きのチェーンは 2 回目の試行（#3）に到達する。
  const advance = vi
    .spyOn(r.orchestrator, 'advanceOutput')
    .mockRejectedValueOnce(new Error('transient store 5xx #1'))
    .mockRejectedValueOnce(new Error('transient store 5xx #2'));
  const refused = await fetch(r.descriptor.url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${r.descriptor.token}`,
      'cache-control': 'no-store',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      operation: 'finalize',
      executionCallId: 'execution-flap',
      started: true,
      failed: false,
      process: { exitCode: 0, signal: null, previewBytes: 0 },
      executionStatus: 'success',
      responseParts: [],
      previewTruncated: false,
      error: null,
    }),
  });
  expect(refused.status).toBeGreaterThanOrEqual(400);
  expect(
    parseChildShellRun(
      session!.authority.extensionRecord('child_run', 'execution-flap')!.record,
    ).stopReason,
  ).toBeNull();
  await vi.advanceTimersByTimeAsync(0);
  expect(
    parseChildShellRun(
      session!.authority.extensionRecord('child_run', 'execution-flap')!.record,
    ).stopReason,
  ).toBeNull();
  // The backoff step's attempted number two also fires inside the
  // fake-timer window before the wall clock resumes.
  // 日本語: バックオフ後の 2 回目の試行も、実時間に戻す前のフェイクタイマーの範囲内で発火させる。
  await vi.advanceTimersByTimeAsync(400);
  vi.useRealTimers();
  await vi.waitFor(
    () => {
      const record = parseChildShellRun(
        session!.authority.extensionRecord('child_run', 'execution-flap')!
          .record,
      );
      expect(record).toMatchObject({
        stopReason: 'exited',
        run: { state: 'settled', execution: 'settled' },
      });
    },
    { timeout: 5_000, interval: 50 },
  );
  expect(advance.mock.calls.length).toBeGreaterThanOrEqual(3);
});

// 【補足】再駆動の settleAttached が実行中（テストが制御するゲートで止めている）に
// publisher.close() を呼んでも、close はその再駆動が終わるまで完了しないこと。
// 100ms 待っても close が答えていないことを確認し、ゲートを開放すると close が完了し、
// 記録も決着していることを確認する。close が先に終わると、Session の後始末で決着の書き込みが
// 失われ、記録が running のまま取り残されるため。
it('waits an in-flight redrive inside the drain instead of closing past it (P2-A)', async () => {
  // A re-drive already running must land before the publisher's drain
  // answers its close: alone among the close paths it owns a stranded
  // record that only it can still settle.
  // 日本語: 既に実行中の再駆動は、パブリッシャーの drain が close に答える前に完了しなければならない:
  // close の経路の中で唯一、取り残された記録を担っており、それを決着できるのはもうこの再駆動だけ。
  const r = await rig();
  vi.useFakeTimers();
  const BINDING = { runtimeBindingId: 'binding-a', generation: '1' };
  await r.orchestrator.admit({
    shellId: 'execution-drain',
    ownerScopeId: r.key.sessionId,
    executionCallId: 'execution-drain',
    args: { command: 'echo bye', is_background: true },
  });
  await r.orchestrator.dispatchStarted('execution-drain', BINDING);
  await r.orchestrator.attach('execution-drain', BINDING, { pid: 7 });
  const request = backgroundRequest(r.key, '1');
  (request.capture as Record<string, unknown>)['executionCallId'] =
    'execution-drain';
  publisher!.register(
    { reference: request.reference, capture: request.capture },
    'model-call-a',
    request.reference.sessionId,
  );
  const prepared = await r.registry.prepare(
    request as Parameters<ManagedShellPublisherRegistry['prepare']>[0],
  );
  prepared.sink.setStarted(7);
  await prepared.sink.setProcessResult({
    rawOutput: Buffer.alloc(0),
    output: '',
    error: null,
    aborted: false,
    exitCode: 0,
    signal: null,
    pid: undefined,
    executionMethod: 'child_process',
  });
  await prepared.sink.finish('stdout', true);
  await prepared.sink.finish('stderr', true);
  vi.spyOn(r.orchestrator, 'advanceOutput').mockRejectedValueOnce(
    new Error('transient store 5xx'),
  );
  // The in-flight settle of the tick holds a gate we control.
  // 日本語: タイマーで起動した実行中の決着処理は、テストが制御するゲートで止めておく。
  // 【補足】`let releaseGate!: () => void;` の `!` は「後で必ず代入される」と TypeScript に伝える
  // 確定代入アサーション。Promise のコンストラクタ内で resolve を外に取り出している。
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const original = publisher!.settleAttached.bind(publisher!);
  const settled = vi
    .spyOn(publisher!, 'settleAttached')
    .mockImplementation(async (executionCallId: string) => {
      await gate;
      await original(executionCallId);
    });
  const refused = await fetch(r.descriptor.url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${r.descriptor.token}`,
      'cache-control': 'no-store',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      operation: 'finalize',
      executionCallId: 'execution-drain',
      started: true,
      failed: false,
      process: { exitCode: 0, signal: null, previewBytes: 0 },
      executionStatus: 'success',
      responseParts: [],
      previewTruncated: false,
      error: null,
    }),
  });
  expect(refused.status).toBeGreaterThanOrEqual(400);
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).toHaveBeenCalledOnce();
  vi.useRealTimers();
  const closing = publisher!.close();
  let answered = false;
  void closing.then(() => {
    answered = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(answered).toBe(false);
  releaseGate();
  await closing;
  const record = parseChildShellRun(
    session!.authority.extensionRecord('child_run', 'execution-drain')!.record,
  );
  expect(record).toMatchObject({
    stopReason: 'exited',
    run: { state: 'settled', execution: 'settled' },
  });
});

// 【補足】drain の待機中にバックオフのタイマーが発火した「後発の」再駆動も、close が待つこと
// （drain が開始時点のスナップショットだけを待つ実装だと取りこぼす）。
// 手順:
// 1. キャプチャ A と B を準備。A は前進が 1 回失敗、B は 2 回失敗するよう advanceOutput を差し替える。
// 2. A の再駆動はゲート A で停止、B の 2 回目の試行（250ms バックオフ後）はゲート B で停止させる。
// 3. 試行 1 の後に close を開始し、その待機中に B のタイマーが発火することを確認する。
// 4. ゲート A を開放して A が決着しても close はまだ答えない（B が残っている）ことを確認。
// 5. ゲート B を開放すると close が完了し、A・B 両方の記録が決着していること。
it('waits a redrive whose backoff fires only while the drain is already waiting (P2-3)', async () => {
  // Round-17 P2-3: the drain's one-shot snapshot of in-flight re-drives
  // misses a sibling whose backoff timer fires during the wait. Capture A
  // parks its in-flight re-drive on a gate; capture B sits in its real
  // 250 ms backoff; the close starts, and B's timer fires INSIDE the
  // drain. The close must keep collecting rounds until that attempt has
  // landed too — answering after A alone strands B's record on a Session
  // whose own teardown then eats B's settle with SessionWriterLostError.
  // Real timers the whole way: close() drains an HTTP server whose
  // keep-alive bookkeeping runs on real time.
  //
  // 日本語
  // Round-17 P2-3: 実行中の再駆動を drain が 1 回だけスナップショットすると、待機中にバックオフの
  // タイマーが発火した兄弟（sibling）を取りこぼす。キャプチャ A は実行中の再駆動をゲートで止めておき、
  // キャプチャ B は本物の 250ms バックオフ中にいる。close が始まり、B のタイマーが drain の「中で」
  // 発火する。close はその試行も完了するまで、待つ対象の収集を繰り返さなければならない — A だけで
  // 答えると B の記録が取り残され、その Session 自身の後始末が B の決着を SessionWriterLostError で
  // 潰してしまう。最初から最後まで実タイマーを使う: close() が drain する HTTP サーバーの
  // keep-alive の管理は実時間で動くため。
  const r = await rig();
  const BINDING = { runtimeBindingId: 'binding-a', generation: '1' };
  const finalizeBody = (executionCallId: string) => ({
    operation: 'finalize',
    executionCallId,
    started: true,
    failed: false,
    process: { exitCode: 0, signal: null, previewBytes: 0 },
    executionStatus: 'success',
    responseParts: [],
    previewTruncated: false,
    error: null,
  });
  const postFinalize = (executionCallId: string) =>
    fetch(r.descriptor.url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${r.descriptor.token}`,
        'cache-control': 'no-store',
        'content-type': 'application/json',
      },
      body: JSON.stringify(finalizeBody(executionCallId)),
    });
  const admissions = ['execution-a', 'execution-b'].map(
    async (executionCallId) => {
      await r.orchestrator.admit({
        shellId: executionCallId,
        ownerScopeId: r.key.sessionId,
        executionCallId,
        args: { command: 'echo bye', is_background: true },
      });
      await r.orchestrator.dispatchStarted(executionCallId, BINDING);
      await r.orchestrator.attach(executionCallId, BINDING, { pid: 7 });
      const request = backgroundRequest(r.key, '1');
      (request.capture as Record<string, unknown>)['executionCallId'] =
        executionCallId;
      publisher!.register(
        { reference: request.reference, capture: request.capture },
        `model-call-${executionCallId}`,
        request.reference.sessionId,
      );
      const prepared = await r.registry.prepare(
        request as Parameters<ManagedShellPublisherRegistry['prepare']>[0],
      );
      prepared.sink.setStarted(7);
      await prepared.sink.setProcessResult({
        rawOutput: Buffer.alloc(0),
        output: '',
        error: null,
        aborted: false,
        exitCode: 0,
        signal: null,
        pid: undefined,
        executionMethod: 'child_process',
      });
      await prepared.sink.finish('stdout', true);
      await prepared.sink.finish('stderr', true);
    },
  );
  for (const admission of admissions) await admission;
  // A's route forward fails once, healing on its re-drive; B's route
  // forward and its 0 ms attempt both fail, arming the 250 ms backoff.
  // 日本語: A のルートでの転送は 1 回失敗し、再駆動で回復する。B のルートでの転送と 0ms の試行は
  // 両方失敗し、250ms のバックオフが設定される。
  const advances = new Map<string, number>();
  const originalAdvance = r.orchestrator.advanceOutput.bind(r.orchestrator);
  vi.spyOn(r.orchestrator, 'advanceOutput').mockImplementation(
    async (shellId, ref) => {
      const count = (advances.get(shellId) ?? 0) + 1;
      advances.set(shellId, count);
      const budget = shellId === 'execution-a' ? 1 : 2;
      if (count <= budget) throw new Error(`transient store 5xx #${count}`);
      return originalAdvance(shellId, ref);
    },
  );
  // A's re-drive in flight and B's backoff-fired attempt each hold a gate.
  // 日本語: A の実行中の再駆動と、B のバックオフ後に発火した試行は、それぞれゲートで止める。
  let releaseGateA!: () => void;
  let releaseGateB!: () => void;
  const gateA = new Promise<void>((resolve) => {
    releaseGateA = resolve;
  });
  const gateB = new Promise<void>((resolve) => {
    releaseGateB = resolve;
  });
  const settleCalls = new Map<string, number>();
  const originalSettle = publisher!.settleAttached.bind(publisher!);
  vi.spyOn(publisher!, 'settleAttached').mockImplementation(
    async (executionCallId: string) => {
      const count = (settleCalls.get(executionCallId) ?? 0) + 1;
      settleCalls.set(executionCallId, count);
      if (executionCallId === 'execution-a') await gateA;
      if (executionCallId === 'execution-b' && count >= 2) await gateB;
      await originalSettle(executionCallId);
    },
  );
  expect((await postFinalize('execution-a')).status).toBeGreaterThanOrEqual(
    400,
  );
  expect((await postFinalize('execution-b')).status).toBeGreaterThanOrEqual(
    400,
  );
  // Attempt one ticks (0 ms): A's settle parks on its gate before ever
  // calling the store again; B's attempt fails onto the flap and re-arms
  // as the real 250 ms backoff B still owns.
  // 日本語: 試行 1 が発火する（0ms）: A の決着はストアを再び呼ぶ前にゲートで止まる。B の試行は
  // 障害に当たって失敗し、B が持つ本物の 250ms バックオフとして再設定される。
  await vi.waitFor(() => {
    expect(settleCalls.get('execution-a')).toBe(1);
    expect(advances.get('execution-a')).toBe(1);
    expect(settleCalls.get('execution-b')).toBe(1);
    expect(advances.get('execution-b')).toBe(2);
  });
  // Close with A in flight and B's timer armed; B fires inside the drain.
  // 日本語: A が実行中、B のタイマーが設定済みの状態で close する。B は drain の中で発火する。
  const closing = publisher!.close();
  let answered = false;
  void closing.then(() => {
    answered = true;
  });
  await vi.waitFor(() => {
    expect(settleCalls.get('execution-b')).toBe(2);
  });
  releaseGateA();
  await vi.waitFor(() => {
    expect(
      parseChildShellRun(
        session!.authority.extensionRecord('child_run', 'execution-a')!.record,
      ).stopReason,
    ).toBe('exited');
  });
  // Give every close step behind A's landing its honest wall clock: the
  // one-shot drain would be fully answered by now.
  // 日本語: A の完了に続く close の各段階に十分な実時間を与える: 1 回だけのスナップショットで待つ
  // drain なら、この時点で完全に答え終わっているはず。
  await new Promise((resolve) => setTimeout(resolve, 100));
  // A landed; its sibling's drain-started attempt must still hold the
  // answer: a one-shot snapshot would have closed past B here.
  // 日本語: A は完了した。兄弟（B）の drain 開始後の試行が、まだ close の応答を引き止めていなければ
  // ならない: 1 回だけのスナップショットなら、ここで B を置き去りにして close していたはず。
  expect(answered).toBe(false);
  releaseGateB();
  await closing;
  for (const executionCallId of ['execution-a', 'execution-b']) {
    const record = parseChildShellRun(
      session!.authority.extensionRecord('child_run', executionCallId)!.record,
    );
    expect(record).toMatchObject({
      stopReason: 'exited',
      run: { state: 'settled', execution: 'settled' },
    });
  }
});

// 【補足】出力ページの保存（resources.publish）が失敗してキャプチャが「blind（以後の出力を保存できない）」
// 状態になったとき、その劣化を示すマニフェストのリビジョンが、次の出力を待たずに記録へ反映されること。
// 64KiB × 15 回の write の後、finish で残りのページをフラッシュする際に 1 回だけ publish を失敗させ、
// 記録の outputRef が新しいマニフェスト（captureStatus: partial、captureReason: storage_failed、
// executionStatus: unknown）に変わることを確認する。
it('advances the record when a blind-capture revision lands, without waiting for another output (P2-B)', async () => {
  // The boxed failure lands its own manifest revision — the record stops
  // advertising the still-pending last healthy forward the moment the
  // degradation is committed, not at the next edging output.
  // 日本語: 閉じ込められた失敗は、それ自身のマニフェストのリビジョンを保存する — 記録は、劣化が
  // コミットされたその瞬間に、まだ保留中の最後の正常な転送を示すのをやめる（次の出力を待たない）。
  const r = await rig();
  const BINDING = { runtimeBindingId: 'binding-a', generation: '1' };
  await r.orchestrator.admit({
    shellId: 'execution-blind',
    ownerScopeId: r.key.sessionId,
    executionCallId: 'execution-blind',
    args: { command: 'echo bye', is_background: true },
  });
  await r.orchestrator.dispatchStarted('execution-blind', BINDING);
  await r.orchestrator.attach('execution-blind', BINDING, { pid: 7 });
  const request = backgroundRequest(r.key, '1');
  (request.capture as Record<string, unknown>)['executionCallId'] =
    'execution-blind';
  publisher!.register(
    { reference: request.reference, capture: request.capture },
    'model-call-a',
    request.reference.sessionId,
  );
  await r.registry.prepare(
    request as Parameters<ManagedShellPublisherRegistry['prepare']>[0],
  );
  const outputRef = () =>
    parseChildShellRun(
      session!.authority.extensionRecord('child_run', 'execution-blind')!
        .record,
    ).outputRef;
  const openRef = outputRef()!;
  expect(openRef).not.toBeNull();
  // The one segment publish is refused by the record resources: the
  // stream latches blind, and the announced revision lands alone, ahead
  // of any edging, carrying exactly the failure's name.
  // 日本語: 1 回のセグメント publish が記録のリソースに拒否される: ストリームは blind に固定され、
  // 告知されたリビジョンが他の前進より先に単独で保存され、失敗の名前（storage_failed）をそのまま運ぶ。
  const origPublish = session!.resources.publish.bind(session!.resources);
  let failPages = 1;
  const resourcesSpy = vi
    .spyOn(session!.resources, 'publish')
    .mockImplementation(async (kind: string, bytes: Buffer) => {
      if (kind === 'managed-tool-result-page' && failPages-- > 0)
        throw new Error('storage gone');
      return origPublish(kind, bytes);
    });
  const writeOps: Array<Promise<Response>> = [];
  for (let bucket = 0; bucket < 15; bucket++) {
    writeOps.push(
      fetch(r.descriptor.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${r.descriptor.token}`,
          'cache-control': 'no-store',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          operation: 'write',
          executionCallId: 'execution-blind',
          stream: 'stdout',
          offset: bucket * 65536,
          bytesBase64: Buffer.alloc(65536, 6).toString('base64'),
        }),
      }),
    );
  }
  for (const op of writeOps) expect((await op).status).toBeLessThan(300);
  // A finish flushes the partial page — its single refused page publish
  // latches the stream blind, and the announced revision alone reaches
  // its record.
  // 日本語: finish が途中のページをフラッシュする — その 1 回の拒否されたページ publish がストリームを
  // blind に固定し、告知されたリビジョンだけが記録に届く。
  const finish = await fetch(r.descriptor.url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${r.descriptor.token}`,
      'cache-control': 'no-store',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      operation: 'finish',
      executionCallId: 'execution-blind',
      stream: 'stdout',
      complete: false,
    }),
  });
  expect(finish.status).toBeLessThan(300);
  void resourcesSpy;
  await vi.waitFor(
    () => {
      const next = outputRef();
      expect(next).not.toBeNull();
      expect(next).not.toEqual(openRef);
    },
    { timeout: 5_000, interval: 50 },
  );
  const bytes = Buffer.from(await session!.resources.read(outputRef()!));
  const manifest = JSON.parse(bytes.toString()) as Record<string, unknown>;
  expect(manifest['captureStatus']).toBe('partial');
  expect(manifest['captureReason']).toBe('storage_failed');
  expect(manifest['executionStatus']).toBe('unknown');
});

// 【補足】write 操作の中での記録への前進（advanceOutput）が失敗しても、書き込み自体は成功（2xx）として
// 扱い（失敗を握りつぶす）、次の write で同じマニフェストへの前進を再試行すること。
// 1. prepare 時の前進を失敗させる（prepare は拒否され、outputRef は null）。
// 2. 1 回目の write の前進も失敗させる → write は 2xx だが outputRef は null のまま。
// 3. 2 回目の write で前進が成功し、outputRef が設定される。
it('swallows a refused write-arm forward and retries it on the next edging write (M8b)', async () => {
  // The prepare-time advance left no advance mark: with lastManifest
  // unset, the write op's own advance runs, its single injected failure
  // is swallowed with the byte it already landed, and the next edging
  // write retried the same manifest against the chain-link rule.
  // 日本語: prepare 時の前進は前進済みの印を残さなかった: lastManifest が未設定なので write 操作
  // 自身の前進が走り、注入した 1 回の失敗は、既に保存したバイトとともに握りつぶされる。そして次の
  // write が、チェーンのつながり規則に沿って同じマニフェストを再試行した。
  const r = await rig();
  const BINDING = { runtimeBindingId: 'binding-a', generation: '1' };
  await r.orchestrator.admit({
    shellId: 'execution-write',
    ownerScopeId: r.key.sessionId,
    executionCallId: 'execution-write',
    args: { command: 'echo hi', is_background: true },
  });
  await r.orchestrator.dispatchStarted('execution-write', BINDING);
  await r.orchestrator.attach('execution-write', BINDING, { pid: 7 });
  const request = backgroundRequest(r.key, '1');
  (request.capture as Record<string, unknown>)['executionCallId'] =
    'execution-write';
  publisher!.register(
    { reference: request.reference, capture: request.capture },
    'model-call-a',
    request.reference.sessionId,
  );
  const failAdvance = () =>
    vi
      .spyOn(r.orchestrator, 'advanceOutput')
      .mockRejectedValueOnce(new Error('transient store 5xx'));
  failAdvance();
  await expect(
    r.registry.prepare(
      request as Parameters<ManagedShellPublisherRegistry['prepare']>[0],
    ),
  ).rejects.toThrow('Shell publisher refused the request.');
  const outputRef = () =>
    parseChildShellRun(
      session!.authority.extensionRecord('child_run', 'execution-write')!
        .record,
    ).outputRef;
  expect(outputRef()).toBeNull();
  let offset = 0;
  const writeChunk = (text: string) => {
    const bytes = Buffer.from(text, 'utf8');
    const body = JSON.stringify({
      operation: 'write',
      executionCallId: 'execution-write',
      stream: 'stdout',
      offset,
      bytesBase64: bytes.toString('base64'),
    });
    offset += bytes.byteLength;
    return fetch(r.descriptor.url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${r.descriptor.token}`,
        'cache-control': 'no-store',
        'content-type': 'application/json',
      },
      body,
    });
  };
  // The write op's own advance arm carries the swallow: the byte stands,
  // the answer accepts it, and the record is not told about this edge.
  // 日本語: write 操作自身の前進部分が失敗を握りつぶす: バイトは残り、応答はそれを受け入れ、
  // 記録にはこの前進は伝わらない。
  failAdvance();
  const first = await writeChunk('one\n');
  expect(first.status).toBeGreaterThanOrEqual(200);
  expect(first.status).toBeLessThan(300);
  expect(outputRef()).toBeNull();
  // The next edging write retries the same manifest and the record moves.
  // 日本語: 次の write が同じマニフェストを再試行し、記録が前進する。
  const second = await writeChunk('two\n');
  expect(second.status).toBeGreaterThanOrEqual(200);
  expect(second.status).toBeLessThan(300);
  expect(outputRef()).not.toBeNull();
});

// 【補足】Monitor が attach 前に出力して終了し、finalize が拒否された場合でも、
// 残りの行（tail）は消費されずに保持され、attach 後の settleAttached() で
// 1 件の観測（lines: ['first', 'last']）としてコミットされ、通知され、決着すること。
it('keeps an ownerless tail for the settle that its attach unblocks', async () => {
  const r = await rig();
  const BINDING = { runtimeBindingId: 'binding-a', generation: '1' };
  await r.monitors.admit({
    monitorId: 'monitor-late',
    ownerScopeId: r.key.sessionId,
    executionCallId: 'monitor-late',
    args: { command: 'tail -f log', description: 'log watch' },
    maxEvents: 100,
    idleTimeoutMs: 60_000,
    debounceMs: 1_000,
  });
  await r.monitors.dispatchStarted('monitor-late', BINDING);
  const request = backgroundRequest(r.key, '1', true);
  (request.capture as Record<string, unknown>)['executionCallId'] =
    'monitor-late';
  publisher!.register(
    { reference: request.reference, capture: request.capture },
    'model-call-m',
    request.reference.sessionId,
  );
  const prepared = await r.registry.prepare(
    request as Parameters<ManagedShellPublisherRegistry['prepare']>[0],
  );
  prepared.sink.setStarted(9);
  await prepared.sink.write('stdout', Buffer.from('first\nlast\n'));
  prepared.sink.setProcessResult({
    rawOutput: Buffer.alloc(0),
    output: '',
    error: null,
    aborted: false,
    exitCode: 0,
    signal: null,
    pid: undefined,
    executionMethod: 'child_process',
  });
  await prepared.sink.finish('stdout', true);
  const first = await fetch(r.descriptor.url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${r.descriptor.token}`,
      'cache-control': 'no-store',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      operation: 'finalize',
      executionCallId: 'monitor-late',
      started: true,
      failed: false,
      process: { exitCode: 0, signal: null, previewBytes: 0 },
      executionStatus: 'success',
      responseParts: [],
      previewTruncated: false,
      error: null,
    }),
  });
  expect(first.status).toBeGreaterThanOrEqual(400);
  const pending = parseMonitorRun(
    session!.authority.extensionRecord('monitor_run', 'monitor-late')!.record,
  );
  // The refusal consumed nothing: the tail waits with its record un-settled.
  // 日本語: 拒否は何も消費しなかった: tail は、記録が未決着のまま待っている。
  expect(pending).toMatchObject({
    observationSequence: 0,
    notifiedThrough: 0,
    stopReason: null,
  });
  await r.monitors.attach('monitor-late', BINDING, { pid: 9 });
  await publisher!.settleAttached('monitor-late');
  const record = parseMonitorRun(
    session!.authority.extensionRecord('monitor_run', 'monitor-late')!.record,
  );
  expect(record).toMatchObject({
    observationSequence: 1,
    notifiedThrough: 1,
    stopReason: 'exited',
    run: { state: 'settled', execution: 'settled' },
  });
  const observation = JSON.parse(
    (await session!.resources.read(record.lastObservationRef!)).toString(
      'utf8',
    ),
  ) as { lines: string[] };
  expect(observation.lines).toEqual(['first', 'last']);
});

// 【補足】記録への前進が 1 回例外を投げても、それで「書き込み済み」と固定（latch）せずに次の write で
// 再試行し、最終的に記録の outputRef が finalize 時のマニフェストと一致すること。
it('retries the record forward a wedge threw once instead of latching its write', async () => {
  const r = await rig();
  const request = backgroundRequest(r.key, '1');
  (request.capture as Record<string, unknown>)['executionCallId'] =
    'execution-bg';
  publisher!.register(
    { reference: request.reference, capture: request.capture },
    'model-call-a',
    request.reference.sessionId,
  );
  const prepared = await r.registry.prepare(
    request as Parameters<ManagedShellPublisherRegistry['prepare']>[0],
  );
  prepared.sink.setStarted(7);
  const broken = vi
    .spyOn(r.orchestrator, 'advanceOutput')
    .mockRejectedValueOnce(new Error('record wedge'));
  prepared.sink.setProcessResult({
    rawOutput: Buffer.alloc(0),
    output: '',
    error: null,
    aborted: false,
    exitCode: 0,
    signal: null,
    pid: undefined,
    executionMethod: 'child_process',
  });
  await prepared.sink.write('stdout', Buffer.from('one\ntwo\n'));
  await prepared.sink.finish('stdout', true);
  await prepared.sink.finish('stderr', true);
  const envelope = await prepared.sink.finalize('success', [], undefined);
  expect(envelope.capture?.captureStatus).toBe('complete');
  // The thrown arm retried on the next edging write instead of latching:
  // the record ends pinned at the very manifest the byte chain reached.
  // 日本語: 例外を投げた部分は固定されずに次の write で再試行された: 記録は最終的に、バイトのチェーンが
  // 到達したまさにそのマニフェストを指す。
  expect(broken.mock.calls.length).toBeGreaterThanOrEqual(2);
  const record = parseChildShellRun(
    session!.authority.extensionRecord('child_run', 'execution-bg')!.record,
  );
  expect(record.outputRef).toEqual(envelope.capture!.manifest!);
});

// 【補足】終了コードもシグナルも無い（終了の証拠が無い）バックグラウンドシェルの終了は、
// 'exited' ではなく 'process_failed'（failed 状態）として決着すること。
// 証拠なしに正常終了と記録すると、モデルが失敗を成功と誤解するため。
it('settles an unproven background end as a failure, never as an exit', async () => {
  const r = await rig();
  const request = backgroundRequest(r.key, '1');
  publisher!.register(
    { reference: request.reference, capture: request.capture },
    'model-call-a',
    request.reference.sessionId,
  );
  const prepared = await r.registry.prepare(
    request as Parameters<ManagedShellPublisherRegistry['prepare']>[0],
  );
  prepared.sink.setStarted(1);
  await prepared.sink.write('stdout', Buffer.from('half a line\n'));
  // The worker's end-without-proof arm reports exactly this null pair.
  // 日本語: ワーカーの「証拠なしの終了」経路は、まさにこの null の組（exitCode / signal）を報告する。
  prepared.sink.setProcessResult({
    rawOutput: Buffer.alloc(0),
    output: '',
    error: null,
    aborted: false,
    exitCode: null,
    signal: null,
    pid: undefined,
    executionMethod: 'child_process',
  });
  await prepared.sink.finish('stdout', true);
  await prepared.sink.finish('stderr', true);
  const envelope = await prepared.sink.finalize('error', [], {
    message: 'Background Shell ended without exit evidence.',
  });
  await r.registry.accept(prepared.identity, envelope);
  const record = parseChildShellRun(
    session!.authority.extensionRecord('child_run', 'execution-bg')!.record,
  );
  expect(record).toMatchObject({
    stopReason: 'process_failed',
    run: { state: 'failed', execution: 'settled' },
  });
});

// 【補足】Monitor でも同様に、証拠の無い終了は 'watch_failed'（failed 状態）として決着すること。
it('settles an unproven monitor end as watch_failed, never as a clean exit', async () => {
  const r = await rig();
  const BINDING = { runtimeBindingId: 'binding-a', generation: '1' };
  await r.monitors.admit({
    monitorId: 'monitor-unproven',
    ownerScopeId: r.key.sessionId,
    executionCallId: 'monitor-unproven',
    args: { command: 'du -sh .', description: 'du watch' },
    maxEvents: 100,
    idleTimeoutMs: 60_000,
    debounceMs: 1_000,
  });
  await r.monitors.dispatchStarted('monitor-unproven', BINDING);
  const request = backgroundRequest(r.key, '1', true);
  (request.capture as Record<string, unknown>)['executionCallId'] =
    'monitor-unproven';
  publisher!.register(
    { reference: request.reference, capture: request.capture },
    'model-call-m',
    request.reference.sessionId,
  );
  const prepared = await r.registry.prepare(
    request as Parameters<ManagedShellPublisherRegistry['prepare']>[0],
  );
  await r.monitors.attach('monitor-unproven', BINDING, { pid: 9 });
  prepared.sink.setStarted(9);
  await prepared.sink.write('stdout', Buffer.from('still watching\n'));
  prepared.sink.setProcessResult({
    rawOutput: Buffer.alloc(0),
    output: '',
    error: null,
    aborted: false,
    exitCode: null,
    signal: null,
    pid: undefined,
    executionMethod: 'child_process',
  });
  await prepared.sink.finish('stdout', true);
  const envelope = await prepared.sink.finalize('error', [], {
    message: 'Background Shell ended without exit evidence.',
  });
  await r.registry.accept(prepared.identity, envelope);
  const record = parseMonitorRun(
    session!.authority.extensionRecord('monitor_run', 'monitor-unproven')!
      .record,
  );
  expect(record).toMatchObject({
    stopReason: 'watch_failed',
    run: { state: 'failed', execution: 'settled' },
  });
});

// 【補足】停止を証明できずに blocked（保留）になった Monitor に、後から本物の終了（exitCode 0）が届いた場合、
// 末尾の行を新たな観測として再コミットせず（observationSequence は 0 のまま）、終了の証拠から
// 'exited' で決着すること。
it('settles a parked monitor from its real exit evidence, not the tail (#13856 R1-55)', async () => {
  const r = await rig();
  const BINDING = { runtimeBindingId: 'binding-a', generation: '1' };
  await r.monitors.admit({
    monitorId: 'monitor-parked',
    ownerScopeId: r.key.sessionId,
    executionCallId: 'monitor-parked',
    args: { command: 'du -sh .', description: 'du watch' },
    maxEvents: 100,
    idleTimeoutMs: 60_000,
    debounceMs: 1_000,
  });
  await r.monitors.dispatchStarted('monitor-parked', BINDING);
  const request = backgroundRequest(r.key, '1', true);
  (request.capture as Record<string, unknown>)['executionCallId'] =
    'monitor-parked';
  publisher!.register(
    { reference: request.reference, capture: request.capture },
    'model-call-m',
    request.reference.sessionId,
  );
  const prepared = await r.registry.prepare(
    request as Parameters<ManagedShellPublisherRegistry['prepare']>[0],
  );
  await r.monitors.attach('monitor-parked', BINDING, { pid: 9 });
  prepared.sink.setStarted(9);
  await prepared.sink.write('stdout', Buffer.from('still watching\n'));
  // The quota/idle park passed its stop unproven: the record sits blocked.
  // 日本語: 上限/アイドルによる保留で停止が証明されないまま過ぎた: 記録は blocked のまま。
  await r.monitors.blockedRuntimeLost('monitor-parked');
  // A real exit arrives carrying a tail line: the parked record must settle
  // from the exit evidence, not by re-committing the tail as an observation.
  // 日本語: 末尾の行を伴って本物の終了が届く: 保留中の記録は、tail を観測として再コミットするのではなく、
  // 終了の証拠から決着しなければならない。
  prepared.sink.setProcessResult({
    rawOutput: Buffer.alloc(0),
    output: '',
    error: null,
    aborted: false,
    exitCode: 0,
    signal: null,
    pid: undefined,
    executionMethod: 'child_process',
  });
  await prepared.sink.finish('stdout', true);
  const envelope = await prepared.sink.finalize('success', []);
  await r.registry.accept(prepared.identity, envelope);
  const record = parseMonitorRun(
    session!.authority.extensionRecord('monitor_run', 'monitor-parked')!.record,
  );
  expect(record).toMatchObject({
    stopReason: 'exited',
    // The tail was not re-committed as an observation of the ended period.
    // 日本語: tail は、終わった期間の観測として再コミットされなかった。
    observationSequence: 0,
    run: { state: 'settled', execution: 'settled' },
  });
});

// 【補足】観測者（setMonitorObserver）の登録前に書かれた完了行は、登録時にまとめて再生されること。
// 改行で終わっていない 'three' は未完了行としてバッファに残り、次の書き込み '-and-a-half\n' と
// つながって 'three-and-a-half' という 1 行になる。
it('replays the lines a monitor wrote before its observer registered', async () => {
  const r = await rig();
  const BINDING = { runtimeBindingId: 'binding-a', generation: '1' };
  await r.monitors.admit({
    monitorId: 'monitor-lines',
    ownerScopeId: r.key.sessionId,
    executionCallId: 'monitor-lines',
    args: { command: 'du -sh .', description: 'du watch' },
    maxEvents: 100,
    idleTimeoutMs: 60_000,
    debounceMs: 1_000,
  });
  await r.monitors.dispatchStarted('monitor-lines', BINDING);
  const request = backgroundRequest(r.key, '1', true);
  (request.capture as Record<string, unknown>)['executionCallId'] =
    'monitor-lines';
  publisher!.register(
    { reference: request.reference, capture: request.capture },
    'model-call-m',
    request.reference.sessionId,
  );
  const prepared = await r.registry.prepare(
    request as Parameters<ManagedShellPublisherRegistry['prepare']>[0],
  );
  prepared.sink.setStarted(9);
  await prepared.sink.write('stdout', Buffer.from('one\ntwo\nthree'));
  const lines: string[] = [];
  publisher!.setMonitorObserver('monitor-lines', {
    onLine: (line) => lines.push(line),
    onExit: () => undefined,
  });
  expect(lines).toEqual(['one', 'two']);
  await prepared.sink.write('stdout', Buffer.from('-and-a-half\nfour\n'));
  expect(lines).toEqual(['one', 'two', 'three-and-a-half', 'four']);
});

// 【補足】改行の無い非常に長い出力（5000 文字）は、未完了行の上限（4096 文字）で切り詰めて
// '...' を付けた 1 件の観測として強制的に出すこと（黙って捨てない）。上限を超えた残りは捨てられ、
// 次の改行までは新しい行として扱われない。その後の 'yyyyy\n' は通常の 1 行になる。
it('force-emits a truncated observation at the partial-line ceiling instead of discarding it', async () => {
  const r = await rig();
  const BINDING = { runtimeBindingId: 'binding-a', generation: '1' };
  await r.monitors.admit({
    monitorId: 'monitor-cap',
    ownerScopeId: r.key.sessionId,
    executionCallId: 'monitor-cap',
    args: { command: 'jq -c .', description: 'jq watch' },
    maxEvents: 100,
    idleTimeoutMs: 60_000,
    debounceMs: 1_000,
  });
  await r.monitors.dispatchStarted('monitor-cap', BINDING);
  const request = backgroundRequest(r.key, '1', true);
  (request.capture as Record<string, unknown>)['executionCallId'] =
    'monitor-cap';
  publisher!.register(
    { reference: request.reference, capture: request.capture },
    'model-call-m',
    request.reference.sessionId,
  );
  const prepared = await r.registry.prepare(
    request as Parameters<ManagedShellPublisherRegistry['prepare']>[0],
  );
  prepared.sink.setStarted(9);
  await prepared.sink.write('stdout', Buffer.from('x'.repeat(5000)));
  const lines: string[] = [];
  publisher!.setMonitorObserver('monitor-cap', {
    onLine: (line) => lines.push(line),
    onExit: () => undefined,
  });
  // Legacy shape: the truncated prefix with an ellipsis is one
  // observation; the rest of the overlong line is gone by design — never
  // a silent clear that loses the observation entirely.
  // 日本語: 従来どおりの形: 省略記号付きの切り詰めた先頭部分が 1 件の観測になる。長すぎる行の残りは
  // 設計上捨てられる — 観測そのものを丸ごと失うような、黙ったクリアは決してしない。
  expect(lines).toEqual(['x'.repeat(4096) + '...']);
  await prepared.sink.write('stdout', Buffer.from('yyyyy\n'));
  expect(lines).toEqual(['x'.repeat(4096) + '...', 'yyyyy']);
});
