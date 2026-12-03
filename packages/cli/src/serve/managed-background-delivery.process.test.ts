/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { constants, tmpdir } from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  MANAGED_TOOL_RESULT_PROTOCOL,
  parseToolResultManifestBytes,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type { DurableToolResultResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/resource-tool-result-store.js';
import { HostedChildRunSession } from './hosted-child-run-session.js';
import { HostedMonitorSession } from './hosted-monitor-session.js';
import { HostedShellPublisher } from './hosted-shell-publisher.js';
import {
  MANAGED_SHELL_PUBLISHER_DETACH_ROUTE,
  MANAGED_SHELL_PUBLISHER_ROUTE,
  ManagedShellPublisherRegistry,
} from './managed-shell-publisher.js';
import type { WorkerBackgroundCaptureSink } from './managed-background-delivery.js';

/**
 * Phase 3b acceptance (§10) against real background processes: the worker's
 * capture reads actual pipes, so a Harness restart, a quiet exit and a forced
 * stop under backpressure are exercised end to end rather than through
 * synthetic sink writes.
 *
 * 日本語
 * 本物のバックグラウンドプロセスを使ったフェーズ 3b の受け入れ確認（設計書 §10）: ワーカーのキャプチャは
 * 実際のパイプを読むので、Harness の再起動・出力なしでの終了・背圧（backpressure）下での強制停止を、
 * 人工的なシンク書き込みではなくエンドツーエンドで検証する。
 *
 * 【補足】このファイルの役割: managed-background-delivery.ts（ワーカーがバックグラウンド Shell の出力を
 * 番号付き配信エントリーとしてアウトボックスに積み、Harness 側へ確実に届ける仕組み）の統合テスト。
 * 登場人物:
 * - ワーカー側: ManagedShellPublisherRegistry（managed-shell-publisher.ts）を Express で HTTP 公開し、
 *   prepare() で得た WorkerBackgroundCaptureSink に実プロセスの stdout/stderr を流し込む。
 * - Harness 側: HostedShellPublisher（hosted-shell-publisher.ts）が配信を受け取り、HostedChildRunSession
 *   （hosted-child-run-session.ts）がバックグラウンド実行（child_run）の状態を永続ストアに記録する。
 * - 「detach / install」: Harness 側パブリッシャーの切り離し・再接続（Harness 再起動の再現）。
 *   writerGeneration はどの世代のパブリッシャーが書き込み権を持つかを表す番号。
 * 単体テスト版は managed-background-delivery.test.ts。
 */

// 【補足】テストごとの共有状態。afterEach で子プロセスの強制終了 → パブリッシャー close → HTTP サーバー停止 →
// セッション close → 一時ディレクトリ削除の順に後片付けする（プロセスやポートのリーク防止）。
let root: string | undefined;
let session: ManagedSession | undefined;
let worker: Server | undefined;
const publishers: HostedShellPublisher[] = [];
const children: Array<ChildProcessByStdio<null, Readable, Readable>> = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');
  }
  for (const publisher of publishers.splice(0)) await publisher.close();
  if (worker?.listening) {
    worker.closeAllConnections();
    await new Promise<void>((resolve) => worker!.close(() => resolve()));
  }
  await session?.close();
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
  session = undefined;
  worker = undefined;
});

// 【補足】Harness 側がリソース（出力断片やマニフェスト）を永続化するストアの簡易実装。
// ファイルに書き、SHA-256 ダイジェスト付きの参照（ref）を返す。読み出しはセッション本体のストアに委譲する。
function resourceStore(
  baseDir: string,
  sessionId: string,
  reader: { read: (ref: ManagedSessionDurableRef) => Promise<Buffer> },
): DurableToolResultResourceStore {
  return {
    async publish(kind, bytes, resourceId = randomUUID()) {
      const directory = path.join(baseDir, 'resources', sessionId, kind);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(path.join(directory, resourceId), bytes);
      return {
        resourceId,
        kind,
        schemaVersion: 1,
        byteLength: bytes.byteLength,
        digest: createHash('sha256').update(bytes).digest('hex'),
      };
    },
    read: (ref) => reader.read(ref),
  };
}

// 【補足】テスト対象のバックグラウンド実行 ID（shellId / executionCallId として共通に使う）。
const EXECUTION = 'execution-bg';

// 【補足】テスト環境一式（rig = 仕掛け）を組み立てるヘルパー。手順:
// 1. 一時ディレクトリに managed セッションを作り、Harness を実行可能にする（ensureRunnable）。
// 2. Harness 側の HostedShellPublisher（1 世代目）を作り、キャプチャ要求を register する。
// 3. ワーカー側の ManagedShellPublisherRegistry を Express アプリに登録し、127.0.0.1 の空きポートで HTTP 公開する。
// 4. child_run を admit → dispatchStarted → attach と進めて「実行中」にする。
// 5. 1 世代目のパブリッシャーを install し、registry.prepare() でワーカー側のキャプチャシンクを得る。
// 戻り値の install / detach は Harness の再接続・切り離しを HTTP で再現する関数。
async function rig() {
  root = await mkdtemp(path.join(tmpdir(), 'qwen-bg-process-'));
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
  await createManagedHarnessHandle(session).ensureRunnable();
  const resources = resourceStore(root, key.sessionId, session.resources);
  const childRuns = new HostedChildRunSession(
    { authority: session.authority, resources },
    key,
  );
  const monitors = new HostedMonitorSession(
    { authority: session.authority, resources },
    key,
  );
  const capture = {
    tenantId: key.tenantId,
    sessionId: key.sessionId,
    turnId: 'turn-a',
    executionCallId: EXECUTION,
    bindingGeneration: '1',
    capturePolicy: 'complete_required' as const,
    background: true,
  };
  const request = {
    reference: {
      sessionId: key.sessionId,
      promptId: 'prompt-a',
      callId: 'worker-call-a',
      argsDigest: `sha256:${'a'.repeat(64)}`,
    },
    capture,
  };
  const newPublisher = () => {
    const publisher = new HostedShellPublisher(
      session!,
      resources,
      async () => {},
      childRuns,
      monitors,
    );
    publishers.push(publisher);
    return publisher;
  };
  const first = newPublisher();
  first.register(
    request as Parameters<HostedShellPublisher['register']>[0],
    'model-call-a',
    'prompt-a',
  );

  const registry = new ManagedShellPublisherRegistry({
    enabled: true,
    workspaceId: key.workspaceId,
  });
  const app = express();
  registry.register(
    app,
    { token: 'runtime-token', leaseId: 'lease-a', epoch: 1 },
    (id) => id === key.sessionId,
  );
  worker = createServer(app);
  await new Promise<void>((resolve) => worker!.listen(0, '127.0.0.1', resolve));
  const workerBase = `http://127.0.0.1:${(worker!.address() as { port: number }).port}`;
  // 【補足】ワーカーのルートが要求する認証ヘッダー（ランタイムトークン + リース ID / epoch）。
  const headers = {
    authorization: 'Bearer runtime-token',
    'cache-control': 'no-store',
    'content-type': 'application/json',
    'x-qwen-managed-lease-id': 'lease-a',
    'x-qwen-managed-lease-epoch': '1',
  };
  const install = async (
    publisher: HostedShellPublisher,
    generation: number,
  ) => {
    const response = await fetch(
      workerBase + MANAGED_SHELL_PUBLISHER_ROUTE.path,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          protocolVersion: 3,
          toolResult: MANAGED_TOOL_RESULT_PROTOCOL,
          sessionId: key.sessionId,
          publisher: await publisher.start(),
          writerGeneration: generation,
        }),
      },
    );
    expect(response.status).toBe(200);
    return (await response.json()) as Record<string, unknown>;
  };
  const detach = async (generation: number) => {
    const response = await fetch(
      workerBase + MANAGED_SHELL_PUBLISHER_DETACH_ROUTE.path,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          protocolVersion: 3,
          toolResult: MANAGED_TOOL_RESULT_PROTOCOL,
          sessionId: key.sessionId,
          writerGeneration: generation,
        }),
      },
    );
    expect(response.status).toBe(200);
  };

  await childRuns.admit({
    shellId: EXECUTION,
    ownerScopeId: key.sessionId,
    executionCallId: EXECUTION,
    args: { command: 'real background shell', is_background: true },
  });
  await childRuns.dispatchStarted(EXECUTION, {
    runtimeBindingId: 'binding-a',
    generation: '1',
  });
  // The start receipt the settle path requires: without it the record stays
  // dispatch_started and a terminal delivery is refused.
  // 確定（settle）処理に必要な「開始の受領記録」: これが無いとレコードは dispatch_started のままで、
  // 終了（terminal）の配信が拒否される。
  await childRuns.attach(
    EXECUTION,
    { runtimeBindingId: 'binding-a', generation: '1' },
    { pid: 0 },
  );
  await install(first, 1);
  const prepared = await registry.prepare(
    request as Parameters<ManagedShellPublisherRegistry['prepare']>[0],
  );
  return {
    key,
    childRuns,
    registry,
    resources,
    request,
    prepared,
    sink: prepared.sink as WorkerBackgroundCaptureSink,
    newPublisher,
    install,
    detach,
    workerBase,
    headers,
  };
}

/** Pipes a real process into the worker sink, honoring its backpressure. （実プロセスの出力をワーカーのシンクへ流し込む。シンクの背圧に従う） */
// 【補足】`bash -c command` を起動し、stdout/stderr の各 data チャンクを Promise チェーン（chain）で
// 直列に sink.write() する。前の write が終わるまで次を書かないので、シンクが詰まれば（背圧）待たされる。
// ストリーム終了（end）で sink.finish() を呼ぶ。exited はプロセス終了、drained は「終了 + 全書き込み完了」。
function driveRealProcess(
  sink: WorkerBackgroundCaptureSink,
  command: string,
): {
  child: ChildProcessByStdio<null, Readable, Readable>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  drained: Promise<void>;
} {
  const child = spawn('bash', ['-c', command], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  sink.setStarted(child.pid ?? 0);
  let chain = Promise.resolve();
  for (const stream of ['stdout', 'stderr'] as const) {
    child[stream].on('data', (chunk: Buffer) => {
      chain = chain.then(() => sink.write(stream, chunk));
    });
    child[stream].on('end', () => {
      chain = chain.then(() => sink.finish(stream, true));
    });
  }
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve) => {
    // 'close' follows stdio closure; 'exit' can fire while pipe bytes are
    // still queued, so anchoring here keeps exited+drained ordering honest.
    // 'close' は stdio が閉じた後に発火する。'exit' はパイプにまだバイトが残っている間にも発火しうるので、
    // ここ（close）を基準にすることで exited → drained の順序が正しく保たれる。
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  // drained must survive the immediate destructuring at every call site
  // (`const { exited, drained } = driveRealProcess(...)` reads the property
  // synchronously, before any data/end handler runs). A getter or a bare
  // `chain` snapshot would both freeze at the initial Promise.resolve().
  // exited.then(() => chain) reads chain lazily at resolution time — after
  // 'close', when the write chain is final — so awaiting it waits for the
  // pipe tail even when destructured.
  // drained は、各呼び出し箇所での即時の分割代入を生き延びなければならない
  // （`const { exited, drained } = driveRealProcess(...)` は data/end ハンドラーが動く前に同期的にプロパティを読む）。
  // getter でも、その時点の `chain` のスナップショットでも、最初の Promise.resolve() で固定されてしまう。
  // exited.then(() => chain) なら、解決時（'close' 後で書き込みチェーンが確定した時点）に chain を遅延評価で
  // 読むので、分割代入されていてもパイプの末尾まで待てる。
  return {
    child,
    exited,
    drained: exited.then(() => chain),
  };
}

// 【補足】条件が真になるまで 20ms 間隔でポーリングし、期限（既定 15 秒）を過ぎたら expect で失敗させる簡易ヘルパー。
async function waitFor(
  predicate: () => boolean,
  boundMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + boundMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(predicate()).toBe(true);
}

/** The settled manifest's per-stream declaration: bytes and digest. （確定済みマニフェストのストリームごとの宣言: バイト数とダイジェスト） */
async function streamSummary(
  r: Awaited<ReturnType<typeof rig>>,
  manifestRef: ManagedSessionDurableRef,
): Promise<Array<{ streamId: string; byteLength: number }>> {
  const manifest = parseToolResultManifestBytes(
    await r.resources.read(manifestRef),
  );
  return manifest.contents.map((content) => ({
    streamId: content.streamId,
    byteLength: content.byteLength,
  }));
}
/**
 * Re-attaches a fresh applier the way a reload does (§4.6): hold live pushes,
 * install at the newer generation, then seed the cursor from the watermark the
 * worker reports. Without the seed the first post-acknowledgement entry looks
 * out of order, because the worker already trimmed the acked prefix.
 *
 * 日本語
 * リロード時と同じ方法（§4.6）で新しい適用側（applier）を再接続する: ライブの push を保留し、より新しい
 * 世代で install し、ワーカーが報告するウォーターマーク（適用済み番号）からカーソルを初期化する。
 * この初期化が無いと、確認応答後の最初のエントリーが順序違いに見えてしまう。ワーカーは確認済みの
 * 先頭部分をすでに削除しているためである。
 * 【補足】holdDeliveries() の戻り値（release）は finally で必ず呼び、保留を解除する。
 */
async function reattach(
  r: Awaited<ReturnType<typeof rig>>,
  applier: HostedShellPublisher,
  generation: number,
): Promise<void> {
  applier.restoreBackgroundCapture(
    EXECUTION,
    'child_run',
    r.childRuns.record(EXECUTION)!.outputRef,
  );
  const release = applier.holdDeliveries();
  try {
    const installed = await r.install(applier, generation);
    const observed = (installed['observedRuns'] ?? {}) as Record<
      string,
      number
    >;
    await applier.applyStagedDeliveries([], observed, async () => {});
  } finally {
    release();
  }
}
// POSIX process semantics (SIGSTOP/SIGKILL, process groups) — the Windows
// lane would bail the whole package on the first signal assertion.
// POSIX のプロセス意味論（SIGSTOP/SIGKILL、プロセスグループ）に依存する — Windows の CI レーンでは
// 最初のシグナル検証でパッケージ全体が失敗してしまうのでスキップする。
describe.skipIf(process.platform === 'win32')('real-process delivery', () => {
  // 【補足】Harness が切り離されている間に、出力なしでプロセスが終了した場合。ワーカーが積めるのは
  // terminal エントリーだけだが、再接続（2 世代目 install）後にそれが配信され、child_run が settled になり、
  // 空でも有効なマニフェスト（出力の記録）が残ることを確認する。
  it('a quiet exit while detached settles from the terminal entry on re-attach', async () => {
    const r = await rig();
    await r.detach(1);
    await publishers[0]!.close();

    // No output at all: the only entry the worker can emit is the terminal one.
    // 出力は一切なし: ワーカーが出せるエントリーは終了（terminal）エントリーだけ。
    const { exited, drained } = driveRealProcess(r.sink, 'exit 0');
    const { code } = await exited;
    await drained;
    expect(r.sink.run.lastApplied).toBe(0);
    r.sink.setProcessResult({
      exitCode: code,
      signal: null,
      rawOutput: Buffer.alloc(0),
      output: '',
      error: null,
      aborted: false,
      pid: 0,
      executionMethod: 'child_process',
    });
    const envelopePromise = r.sink.finalize('success', []);
    await waitFor(() => r.sink.run.isClosedOrTerminal);

    const second = r.newPublisher();
    second.restoreBackgroundCapture(
      EXECUTION,
      'child_run',
      r.childRuns.record(EXECUTION)!.outputRef,
    );
    await r.install(second, 2);
    const envelope = await envelopePromise;
    await r.registry.accept(r.prepared.identity, envelope);
    await waitFor(() => r.childRuns.record(EXECUTION)!.run.state === 'settled');
    expect(r.childRuns.record(EXECUTION)!.exitCode).toBe(0);
    // A quiet exit still leaves a valid, empty manifest chain rather than no
    // Artifact at all.
    // 出力なしで終了しても、成果物（Artifact）が無い状態ではなく、空の有効なマニフェストの連鎖が残る。
    const settled = r.childRuns.record(EXECUTION)!;
    expect(settled.outputRef).not.toBeNull();
    const summary = await streamSummary(r, settled.outputRef!);
    expect(summary.every((stream) => stream.byteLength === 0)).toBe(true);
  });
  // 【補足】出力の途中で Harness が再起動しても、キャプチャは 1 本のまま（作り直さない）で、全バイトが
  // 欠落も重複もなく順番どおりに記録されることを確認する。8KiB × 48 行を 10ms 間隔で出力し、途中で
  // detach → 新パブリッシャーで reattach する。最後に stdout のバイト数と SHA-256 を期待値と比較する。
  it('a Harness restart mid-stream keeps one capture and every byte exactly once', async () => {
    const r = await rig();
    const chunks = 48;
    const chunkWidth = 8192;
    const expected = Array.from(
      { length: chunks },
      (_, i) => String(i + 1).padStart(chunkWidth, '0') + '\n',
    ).join('');
    const { exited, drained } = driveRealProcess(
      r.sink,
      `for i in $(seq 1 ${chunks}); do printf '%0${chunkWidth}d\\n' "$i"; sleep 0.01; done`,
    );

    // The first Harness applies a prefix, then dies while the process runs on.
    // 1 つ目の Harness は先頭部分を適用した後、プロセスが動き続けている間に停止する。
    await waitFor(() => r.sink.run.lastApplied > 0);
    const appliedBeforeRestart = r.sink.run.lastApplied;
    await r.detach(1);
    await publishers[0]!.close();

    const second = r.newPublisher();
    await reattach(r, second, 2);

    const { code } = await exited;
    await drained;
    r.sink.setProcessResult({
      exitCode: code,
      signal: null,
      rawOutput: Buffer.from(expected),
      output: expected,
      error: null,
      aborted: false,
      pid: 0,
      executionMethod: 'child_process',
    });
    const envelope = await r.sink.finalize('success', [{ text: expected }]);
    expect(envelope.executionStatus).toBe('success');
    await r.registry.accept(r.prepared.identity, envelope);
    await waitFor(() => r.childRuns.record(EXECUTION)!.run.state === 'settled');

    const settled = r.childRuns.record(EXECUTION)!;
    expect(settled.exitCode).toBe(0);
    expect(appliedBeforeRestart).toBeGreaterThan(0);
    // Every byte exactly once, in order, through one capture lineage.
    // すべてのバイトがちょうど 1 回ずつ、順番どおりに、1 本のキャプチャ系列で届いている。
    const manifest = parseToolResultManifestBytes(
      await r.resources.read(settled.outputRef!),
    );
    const stdout = manifest.contents.find((c) => c.streamId === 'stdout')!;
    expect(stdout.byteLength).toBe(Buffer.byteLength(expected));
    expect(stdout.digest).toBe(
      createHash('sha256').update(expected).digest('hex'),
    );
    expect(manifest.revision).toBeGreaterThan(1);
  });

  // 【補足】driveRealProcess() の drained が、パイプバッファを超える末尾まで書き込み終わるのを待つことを確認。
  it('drained waits for the pipe tail beyond the 64 KiB buffer before finalize', async () => {
    const r = await rig();
    // One burst larger than the 64 KiB pipe buffer: the child exits only
    // after writing it, but the parent may still hold the tail unread, so
    // `await exited` alone must not be treated as "all bytes handed over".
    // 64KiB のパイプバッファより大きい出力を 1 回で書く: 子プロセスは書き終えてから終了するが、親側には
    // 未読の末尾が残っている可能性があるので、`await exited` だけで「全バイトを受け渡した」とみなしてはいけない。
    const width = 131072;
    const expected = '1'.padStart(width, '0') + '\n';
    const { exited, drained } = driveRealProcess(
      r.sink,
      `printf '%0${width}d\\n' 1`,
    );
    const { code } = await exited;
    await drained;
    r.sink.setProcessResult({
      exitCode: code,
      signal: null,
      rawOutput: Buffer.from(expected),
      output: expected,
      error: null,
      aborted: false,
      pid: 0,
      executionMethod: 'child_process',
    });
    const envelope = await r.sink.finalize('success', [{ text: expected }]);
    expect(envelope.executionStatus).toBe('success');
    await r.registry.accept(r.prepared.identity, envelope);
    await waitFor(() => r.childRuns.record(EXECUTION)!.run.state === 'settled');
    const settled = r.childRuns.record(EXECUTION)!;
    const manifest = parseToolResultManifestBytes(
      await r.resources.read(settled.outputRef!),
    );
    const stdout = manifest.contents.find((c) => c.streamId === 'stdout')!;
    expect(stdout.byteLength).toBe(Buffer.byteLength(expected));
    expect(stdout.digest).toBe(
      createHash('sha256').update(expected).digest('hex'),
    );
  });

  // 【補足】sink.write をスパイで止めて、プロセス終了後も書き込みが未完了の状態を人為的に作り、drained が
  // 書き込み完了まで解決しないこと（＝上の「分割代入でも遅延評価される」設計）を決定的に検証する。
  it('drained stays pending until the destructured write chain completes', async () => {
    const r = await rig();
    // Hold sink.write open so the write chain is still pending after the
    // process closes. This pins the drain ordering deterministically: a
    // drained frozen at the initial Promise.resolve() (eager snapshot or a
    // getter read by destructuring) resolves immediately and fails here.
    // sink.write を開いたままにして、プロセスが閉じた後も書き込みチェーンが未完了の状態にする。これにより
    // ドレインの順序を決定的に固定できる: 最初の Promise.resolve() で固定された drained（即時スナップショットや、
    // 分割代入で読まれる getter）は即座に解決してしまい、ここで失敗する。
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const realWrite = r.sink.write.bind(r.sink);
    let writeDone = false;
    const writeSpy = vi
      .spyOn(r.sink, 'write')
      .mockImplementation(async (stream, chunk) => {
        await writeGate;
        await realWrite(stream, chunk);
        writeDone = true;
      });
    try {
      const { exited, drained } = driveRealProcess(r.sink, `printf 'tail\\n'`);
      await exited;
      let drainedDone = false;
      void drained.then(() => {
        drainedDone = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(writeDone).toBe(false);
      expect(drainedDone).toBe(false);
      releaseWrite();
      await drained;
      expect(writeDone).toBe(true);
    } finally {
      writeSpy.mockRestore();
    }
  });

  // 【補足】出力が詰まって（背圧で）書き込みキューが止まっている状態でプロセスを強制停止しても、
  // 「終了の証拠（exit proof）」は確保済みの terminal 枠で必ず届き、child_run が cancelled で確定することを確認。
  // 記録される出力は「確定済みの先頭部分」だけで、捨てられた末尾は missingRanges（欠落範囲）として明示される。
  // 無限に出力するプロセスを使うので、タイムアウトを 30 秒に延ばしている。
  it('a forced stop under backpressure still produces its exit proof', async () => {
    const r = await rig();
    await r.detach(1);
    await publishers[0]!.close();

    // An unbounded producer fills the held outbox until the capture's write
    // queue parks on the byte budget — the worker-side equivalent of a
    // process paused on its own output pipes. SIGSTOP freezes the producer
    // so the buffered tail stays bounded, then SIGKILL is the forced stop.
    // 無限に出力し続けるプロデューサーで保留中のアウトボックスを満たし、キャプチャの書き込みキューが
    // バイト上限で停止（park）するまで待つ — これはプロセスが自分の出力パイプで一時停止するのと同じ状況の
    // ワーカー版。SIGSTOP でプロデューサーを凍結してバッファ済みの末尾を有限に保ち、その後 SIGKILL で強制停止する。
    const line = '0'.repeat(8191) + '1\n';
    const { child, exited } = driveRealProcess(
      r.sink,
      `while :; do printf '%08192d\\n' 1; done`,
    );
    // Wait until the outbox is full and the write queue parks on the budget:
    // the entry count stops growing while the producer is still writing, so
    // more buffered output sits behind the parked revision — the tail the
    // stop must drop. Freezing earlier could land on a segment boundary with
    // nothing left to lose.
    // アウトボックスが満杯になり書き込みキューが上限で停止するまで待つ: プロデューサーがまだ書いているのに
    // エントリー数が増えなくなれば、停止中のリビジョンの後ろにさらにバッファ済み出力が溜まっている — それが
    // 停止時に捨てるべき末尾である。早すぎる凍結だとセグメント境界にぴったり当たり、失うものが無い場合がある。
    // 【補足】pendingCount が 150ms 間隔で 2 回連続同じ値（かつ 0 より大）なら「詰まった」と判定する。
    let stable = 0;
    let previous = r.sink.run.pendingCount;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && stable < 2) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      const current = r.sink.run.pendingCount;
      stable = current === previous && current > 0 ? stable + 1 : 0;
      previous = current;
    }
    expect(stable).toBeGreaterThanOrEqual(2);
    child.kill('SIGSTOP');
    await new Promise((resolve) => setTimeout(resolve, 200));
    child.kill('SIGKILL');
    const { signal } = await exited;
    expect(signal).toBe('SIGKILL');

    // The registry's completion order: stop marker, physical evidence, then
    // finish + finalize. None of it may wait on the parked write queue (§4.4:
    // a full outbox must never keep a stopped process from its exit proof).
    // レジストリの完了手順: 停止マーカー → 物理的な証拠（プロセス結果）→ finish + finalize。どれも
    // 停止中の書き込みキューを待ってはいけない（§4.4: アウトボックスが満杯でも、停止したプロセスの
    // 終了の証拠が妨げられてはならない）。
    r.sink.setStopRequested();
    r.sink.setProcessResult({
      exitCode: null,
      signal: constants.signals.SIGKILL,
      rawOutput: Buffer.alloc(0),
      output: '',
      error: null,
      aborted: false,
      pid: 0,
      executionMethod: 'child_process',
    });
    await r.sink.finish('stdout', true);
    await r.sink.finish('stderr', true);
    const envelope = await r.sink.finalize('error', [], {
      message: 'Background Shell terminated with SIGKILL.',
    });
    expect(r.sink.run.isClosedOrTerminal).toBe(true);
    expect(envelope.capture?.captureStatus).toBe('partial');
    expect(envelope.capture?.captureReason).toBe('cancelled');

    // The exit proof rides the reserved terminal slot; a fresh applier drains
    // the queued prefix and settles the stop without a model turn.
    // 終了の証拠は予約済みの terminal 枠に乗る。新しい適用側が溜まっていた先頭部分を流し込み、
    // モデルのターンを介さずに停止を確定させる。
    const second = r.newPublisher();
    await reattach(r, second, 2);
    const receipt = await r.registry.accept(r.prepared.identity, envelope);
    expect(receipt.manifest).not.toBeNull();
    await waitFor(
      () => r.childRuns.record(EXECUTION)!.run.execution === 'settled',
    );
    const settled = r.childRuns.record(EXECUTION)!;
    expect(settled.run.state).toBe('cancelled');
    expect(settled.stopReason).toBe('stop_requested');
    expect(settled.stopRequested).toBe(true);
    // A stop by anyone else carries no exit status (contract rule).
    // 外部からの停止には終了ステータスが付かない（契約上のルール）。
    expect(settled.exitCode).toBeNull();
    expect(settled.exitSignal).toBeNull();

    // The retained prefix is exactly the producer's bytes; the dropped tail
    // is a declared gap, not admitted bytes.
    // 保持された先頭部分はプロデューサーのバイトそのもの。捨てられた末尾は「宣言された欠落」であって、
    // 受け入れたバイトではない。
    // 【補足】missingRanges の end: null は「この位置から末尾まで欠落」の意味。
    const manifest = parseToolResultManifestBytes(
      await r.resources.read(settled.outputRef!),
    );
    expect(manifest.executionStatus).toBe('error');
    expect(manifest.signal).toBe('SIGKILL');
    expect(manifest.captureStatus).toBe('partial');
    expect(manifest.captureReason).toBe('cancelled');
    const stdout = manifest.contents.find((c) => c.streamId === 'stdout')!;
    expect(stdout.state).toBe('incomplete');
    expect(stdout.byteLength).toBeGreaterThan(0);
    expect(stdout.missingRanges).toEqual([
      { start: stdout.byteLength, end: null },
    ]);
    const prefix = line
      .repeat(Math.ceil(stdout.byteLength / line.length))
      .slice(0, stdout.byteLength);
    expect(stdout.digest).toBe(
      createHash('sha256').update(prefix).digest('hex'),
    );
  }, 30_000);
});
