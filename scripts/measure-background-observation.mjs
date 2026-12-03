/**
 * SPDX-License-Identifier: Apache-2.0
 * Phase 3b §7 measurement (docs/design/2026-11-19-managed-runtime-owned-observation.md).
 * Run after `npm run build`. Prints a JSON report per measurement; the numbers
 * settle the §11 open-question constants (outbox budget, segment geometry,
 * partial-flush interval, drain cost). Capture lanes run over an in-memory
 * resource store so the report isolates capture overhead from store I/O; the
 * drain measurement commits through a real on-disk session authority.
 *
 *   node scripts/measure-background-observation.mjs
 */
// 日本語（上記ヘッダーの説明部分の訳）
// Phase 3b §7 の計測用スクリプト（設計書 docs/design/2026-11-19-managed-runtime-owned-observation.md）。
// `npm run build` の後に実行する。計測ごとに JSON のレポートを 1 行ずつ出力し、その数値で
// §11 の未決事項の定数（outbox の予算、セグメントの形状、部分フラッシュの間隔、
// drain のコスト）を決める。キャプチャ系の計測はメモリ上のリソースストアで実行し、
// ストアの I/O を除いたキャプチャ自体のオーバーヘッドを測る。drain の計測だけは、
// 実際のディスク上のセッション権限（session authority）を通してコミットする。
//
// 【補足】このファイルの役割: Managed Runtime で、バックグラウンド実行中のシェル
// （長時間動くコマンドや monitor）の出力を「観測（observation）」として捕捉・配送する
// 仕組みの性能を測るベンチマーク。用語の目安:
// - capture（キャプチャ）: コマンドの stdout/stderr をセグメント・ページ単位のリソースに保存すること
// - worker lane: ワーカー側でキャプチャし、outbox（送信待ちキュー）経由で Broker に渡す経路
// - resident Harness lane: Harness プロセス内で直接ストアに書く経路
// - drain: outbox に溜まったエントリを Broker が取り出し（pull）、確認応答（ack）すること
// - applier: ステージングされた観測をセッションに適用（コミット）する処理
// ビルド済みの packages/core と packages/cli の dist を動的 import して使うため、
// 事前に `npm run build` が必要。計測は M1〜M5 の 5 種類で、ブロック `{ ... }` ごとに
// 独立したスコープで実行される。
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 【補足】リポジトリのルートと、ビルド済みモジュールを動的 import するヘルパー。
// トップレベル await（ESM のみ可）で必要なクラス・定数を読み込んでいる。
const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const core = (p) =>
  import(path.join(repo, 'packages/core/dist/src/managed-runtime', p));
const cli = (p) => import(path.join(repo, 'packages/cli/dist/src/serve', p));

const { LocalShellStreamCapture } = await core('local-shell-stream-capture.js');
const { ResourceToolResultSegmentStore } = await core(
  'resource-tool-result-store.js',
);
const { openManagedSession } = await core('managed-session-assembly.js');
const { LocalManagedSessionResourceStore } = await core(
  'managed-session-resources.js',
);
const { createManagedHarnessHandle } = await core('managed-harness-factory.js');
const { parseToolResultManifestBytes, MANAGED_TOOL_RESULT_LIMITS } = await core(
  'managed-tool-result.js',
);
const {
  MANAGED_DELIVERY_REQUEST_LIMIT_BYTES,
  BACKGROUND_SEGMENT_BYTES,
  BACKGROUND_SEGMENTS_PER_PAGE,
} = await core('managed-delivery-entry.js');
const { BackgroundDeliveryRun, WorkerBackgroundCaptureSink } = await cli(
  'managed-background-delivery.js',
);
const { HostedShellPublisher } = await cli('hosted-shell-publisher.js');
const { HostedChildRunSession } = await cli('hosted-child-run-session.js');
const { HostedMonitorSession } = await cli('hosted-monitor-session.js');
const { monitorNotificationText } = await cli('hosted-monitor-notification.js');

// 【補足】emit() は計測結果を report に貯めつつ、1 行の JSON として標準出力に出す。
const MB = 1024 * 1024;
const report = [];
const emit = (name, data) => {
  const line = { measurement: name, ...data };
  report.push(line);
  console.log(JSON.stringify(line));
};

/** In-memory resource store honoring client-chosen IDs (both lanes). （呼び出し側が指定した ID をそのまま使う、メモリ上のリソースストア。両方の経路で使う） */
function memoryStore() {
  const byId = new Map();
  return {
    async publish(kind, bytes, resourceId = randomUUID()) {
      const ref = {
        resourceId,
        kind,
        schemaVersion: 1,
        byteLength: bytes.byteLength,
        digest: createHash('sha256').update(bytes).digest('hex'),
      };
      byId.set(resourceId, Buffer.from(bytes));
      return ref;
    },
    async read(ref) {
      const bytes = byId.get(ref.resourceId);
      assert.ok(bytes, `missing resource ${ref.resourceId}`);
      return bytes;
    },
    get size() {
      return byId.size;
    },
    get totalBytes() {
      let total = 0;
      for (const bytes of byId.values()) total += bytes.byteLength;
      return total;
    },
  };
}

/** Disk store in the session resource root layout, read via the session's
 * own reader — the authority's verifyExtensionResources requires it.
 * （セッションのリソースルートと同じディレクトリ構成のディスク上のストア。読み込みは
 * セッション自身の reader を通す。authority の verifyExtensionResources がそれを要求するため） */
function sessionStore(baseDir, sessionId, reader) {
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

// 【補足】キャプチャに必要な識別情報（テナント・セッション・ターン・実行呼び出し ID 等）の
// ダミー値を作る。captureId は本番と同じ方式で、セッションキー・実行 ID・世代から
// SHA-256 で導出している【推測】。
function identity(sessionId, executionCallId) {
  const sessionKey = { tenantId: 't', workspaceId: 'w', sessionId };
  return {
    tenantId: 't',
    sessionId,
    turnId: 'turn',
    executionCallId,
    callId: 'call',
    invocationDigest: `sha256:${'a'.repeat(64)}`,
    bindingGeneration: '1',
    captureId: createHash('sha256')
      .update(JSON.stringify([sessionKey, executionCallId, '1']))
      .digest('hex')
      .slice(0, 32),
    revision: 1,
  };
}

const CHUNK = 64 * 1024; // the executor's RPC write bound （executor の RPC 1 回あたりの書き込み上限）
// 【補足】`function*` はジェネレーター関数。totalBytes に達するまで 64 KiB の 'a' の
// バッファを 1 つずつ yield する（Java の Iterator を簡潔に書ける構文）。
// subarray は同じメモリを共有する部分ビューで、コピーは発生しない。
function* chunks(totalBytes) {
  const chunk = Buffer.alloc(CHUNK, 0x61);
  for (let sent = 0; sent < totalBytes; sent += CHUNK) {
    yield chunk.subarray(0, Math.min(CHUNK, totalBytes - sent));
  }
}

/** Drain a held run the way the Broker's staging pull does, no HTTP. （Broker のステージング pull と同じやり方で、HTTP を使わずに保留中の run を drain する） */
async function drainLoop(run, isDone) {
  let acked = 0;
  let pulls = 0;
  while (!isDone() || run.pendingCount > 0) {
    // The acknowledgement rides the next pull, exactly as the Broker's
    // staging loop acks the prefix it already stored.
    // 確認応答（ack）は次の pull に相乗りさせる。Broker のステージングループが、
    // 保存済みの先頭部分を ack するのとまったく同じ方式。
    // 【補足】pull を繰り返す回数（pulls）を返し、配送の往復回数の指標にする。
    const batch = await run.pullForStage({
      afterSeq: acked,
      ackThrough: acked,
      waitMs: 5,
    });
    pulls++;
    if (batch.entries.length > 0) {
      acked = batch.entries[batch.entries.length - 1].deliverySeq;
    } else if (isDone() && run.pendingCount === 0) {
      break;
    }
  }
  return pulls;
}

// M1 — capture throughput, worker lane vs resident Harness lane (§7 item 4).
// 6 MiB stays under the worker lane's 64-page cap (see M5).
// M1 — キャプチャのスループット。worker の経路と常駐 Harness の経路を比較する（§7 項目 4）。
// 6 MiB は worker 経路の 64 ページ上限を下回る（M5 参照）。
// 【補足】前半ブロックが worker 経路（並行して drainLoop で取り出す）、後半ブロックが
// 常駐経路（LocalShellStreamCapture で直接メモリストアに書く）。
const M1_BYTES = 6 * MB;
{
  const sessionId = randomUUID();
  const id = identity(sessionId, 'exec-worker');
  const run = new BackgroundDeliveryRun('exec-worker', '1', 'child_run');
  const sink = new WorkerBackgroundCaptureSink(id, run);
  const resources = sink.resources;
  sink.setStarted(1);
  let done = false;
  const draining = drainLoop(run, () => done);
  const started = performance.now();
  for (const chunk of chunks(M1_BYTES)) await sink.write('stdout', chunk);
  await sink.finish('stdout', true);
  await sink.finish('stderr', true);
  sink.setProcessResult({ exitCode: 0, signal: null });
  const envelope = await sink.finalize('success', []);
  done = true;
  const pulls = await draining;
  const elapsedMs = performance.now() - started;
  const manifest = parseToolResultManifestBytes(
    await resources.read(envelope.capture.manifest),
  );
  emit('M1-worker-capture', {
    bytes: M1_BYTES,
    elapsedMs: Math.round(elapsedMs),
    mbPerSecond: +(M1_BYTES / MB / (elapsedMs / 1000)).toFixed(1),
    revisions: manifest.revision,
    resources: resources.watermark + 1,
    manifestBytes: (await resources.read(envelope.capture.manifest)).byteLength,
    stagingPulls: pulls,
    captureStatus: envelope.capture.captureStatus,
  });
}
{
  const sessionId = randomUUID();
  const id = identity(sessionId, 'exec-resident');
  const store = memoryStore();
  const capture = new LocalShellStreamCapture(
    new ResourceToolResultSegmentStore(store),
    store,
    id,
  );
  capture.setStarted(1);
  const started = performance.now();
  for (const chunk of chunks(M1_BYTES)) await capture.write('stdout', chunk);
  await capture.finish('stdout', true);
  await capture.finish('stderr', true);
  capture.setProcessResult({ exitCode: 0, signal: null });
  const envelope = await capture.finalize('success', []);
  const elapsedMs = performance.now() - started;
  const manifest = parseToolResultManifestBytes(
    await store.read(envelope.capture.manifest),
  );
  emit('M1-resident-capture', {
    bytes: M1_BYTES,
    elapsedMs: Math.round(elapsedMs),
    mbPerSecond: +(M1_BYTES / MB / (elapsedMs / 1000)).toFixed(1),
    revisions: manifest.revision,
    resources: store.size,
    resourceBytes: store.totalBytes,
    manifestBytes: (await store.read(envelope.capture.manifest)).byteLength,
    captureStatus: envelope.capture.captureStatus,
  });
}

// M2 — entry sizing and the forced-stop terminal closure (§11 Q1/Q3).
// M2 — エントリのサイズと、強制停止時の終端（terminal）エントリの大きさを測る（§11 Q1/Q3）。
// 【補足】ack しないまま書き込み続けて outbox を満杯（書き込みキューが停止＝park）にし、
// その状態で SIGKILL 相当の停止を起こす。終端エントリが 1 リクエストの上限に収まるかを確認する。
{
  const sessionId = randomUUID();
  const id = identity(sessionId, 'exec-stop');
  const run = new BackgroundDeliveryRun('exec-stop', '1', 'child_run');
  const sink = new WorkerBackgroundCaptureSink(id, run);
  sink.setStarted(1);
  // Fill the held outbox until the write queue parks; acknowledge nothing.
  // 書き込みキューが止まる（park する）まで、保留中の outbox を満たす。ack は一切しない。
  // 【補足】pendingCount が 3 回連続（100ms 間隔）で変わらなければ park したと判定する。
  const writing = (async () => {
    for (const chunk of chunks(16 * MB)) await sink.write('stdout', chunk);
  })();
  const deadline = Date.now() + 20_000;
  let previous = -1;
  let stable = 0;
  while (Date.now() < deadline && stable < 3) {
    await new Promise((r) => setTimeout(r, 100));
    const current = run.pendingCount;
    stable = current === previous && current > 0 ? stable + 1 : 0;
    previous = current;
  }
  assert.ok(stable >= 3, 'outbox never parked');
  const parkedEntries = run.pendingCount;
  sink.setStopRequested();
  sink.setProcessResult({ exitCode: null, signal: 9 });
  await sink.finish('stdout', true);
  await sink.finish('stderr', true);
  const envelope = await sink.finalize('error', [], { message: 'SIGKILL' });
  await writing;
  // Pull batches are themselves bounded by the request limit, so drain
  // batch by batch (acknowledging like the Broker) until the terminal lands.
  // pull の 1 バッチ自体もリクエストの上限で制限されるので、終端エントリが届くまで
  // バッチごとに（Broker と同様に ack しながら）drain する。
  const sizes = [];
  let terminal;
  let acked = 0;
  for (;;) {
    const batch = await run.pullForStage({
      afterSeq: acked,
      ackThrough: acked,
      waitMs: 0,
      maxEntries: 256,
    });
    if (batch.entries.length === 0) break;
    for (const entry of batch.entries) {
      if (entry.kind === 'output') {
        sizes.push(Buffer.byteLength(JSON.stringify(entry)));
      }
      if (entry.kind === 'terminal') terminal = entry;
    }
    acked = batch.entries[batch.entries.length - 1].deliverySeq;
    if (terminal) break;
  }
  assert.ok(terminal, 'terminal entry missing');
  const terminalBytes = Buffer.byteLength(JSON.stringify(terminal));
  emit('M2-entry-sizing', {
    requestLimitBytes: MANAGED_DELIVERY_REQUEST_LIMIT_BYTES,
    parkedEntries,
    outputEntryBytes: {
      min: Math.min(...sizes),
      max: Math.max(...sizes),
      median: sizes.sort((a, b) => a - b)[Math.floor(sizes.length / 2)],
      samples: sizes.length,
    },
    terminalClosureBytes: terminalBytes,
    terminalFitsRequestLimit:
      terminalBytes <= MANAGED_DELIVERY_REQUEST_LIMIT_BYTES,
    terminalResources: terminal.resources.length,
    captureStatus: envelope.capture.captureStatus,
    captureReason: envelope.capture.captureReason,
  });
}

// M3 — backpressure engagement and drain-resume latency (§7 item 2, worker half).
// M3 — バックプレッシャー（backpressure: 受け手が追いつかないとき送り手を止める仕組み）が
// 働くかと、drain 再開から完了までの時間を測る（§7 項目 2、worker 側）。
{
  const sessionId = randomUUID();
  const id = identity(sessionId, 'exec-bp');
  const run = new BackgroundDeliveryRun('exec-bp', '1', 'child_run');
  const sink = new WorkerBackgroundCaptureSink(id, run);
  sink.setStarted(1);
  let done = false;
  const writing = (async () => {
    // 7 MiB: ~9.6 MiB of entries parks on the 8 MiB budget, and 56 pages
    // stays under the 64-page cap so the run completes cleanly after drain.
    // 7 MiB: 約 9.6 MiB 分のエントリが 8 MiB の予算に当たって停止（park）し、
    // かつ 56 ページなので 64 ページ上限を下回り、drain 後に run が正常に完了する。
    for (const chunk of chunks(7 * MB)) await sink.write('stdout', chunk);
    await sink.finish('stdout', true);
    await sink.finish('stderr', true);
    sink.setProcessResult({ exitCode: 0, signal: null });
    await sink.finalize('success', []);
    done = true;
  })();
  // Let the outbox fill and park.
  // outbox が満杯になって停止するのを待つ。
  const deadline = Date.now() + 20_000;
  let previous = -1;
  let stable = 0;
  while (Date.now() < deadline && stable < 3 && !done) {
    await new Promise((r) => setTimeout(r, 100));
    const current = run.pendingCount;
    stable = current === previous && current > 0 ? stable + 1 : 0;
    previous = current;
  }
  const parkedEntries = run.pendingCount;
  const resumeStarted = performance.now();
  const pulls = await drainLoop(run, () => done);
  await writing;
  emit('M3-backpressure-drain', {
    parkedEntries,
    drainResumeAndCompleteMs: Math.round(performance.now() - resumeStarted),
    stagingPulls: pulls,
    backpressureEngaged: parkedEntries > 0,
  });
}

// M4 — applier drain cost at 1/100/10,000 staged observations (§7 item 3).
// Commits through a real on-disk session authority, exactly as the drain-only
// wake does: one observation revision plus one notification input each.
// M4 — ステージング済みの観測が 1 / 100 / 10,000 件のときの applier の drain コスト（§7 項目 3）。
// drain のみの起床（wake）と同じく、実際のディスク上のセッション権限を通してコミットする:
// 観測 1 件ごとに、観測のリビジョン 1 つと通知用の入力 1 つ。
// 【補足】準備として、一時ディレクトリに Managed セッションを作成し、monitor を 1 つ
// 登録・開始・接続した状態にしてから、観測エントリを組み立てて applyStagedDeliveries に渡す。
// finally で一時ディレクトリを必ず削除する。
{
  const root = await mkdtemp(path.join(tmpdir(), 'qwen-bg-measure-'));
  try {
    const key = {
      tenantId: 't',
      workspaceId: 'w',
      sessionId: randomUUID(),
    };
    const local = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: root,
      sessionKey: key,
    });
    const session = await openManagedSession({
      runtimeBaseDir: root,
      cwd: root,
      transcriptPath: path.join(root, 'transcript.jsonl'),
      sessionId: key.sessionId,
      sessionKey: key,
      version: 'measure',
      workerId: 'worker-m',
      activationLeaseDurationMs: 600_000,
      create: {
        definitionRef: await local.publish(
          'managed-definition',
          Buffer.from('{}'),
        ),
        rootSnapshotRef: await local.publish('managed-root', Buffer.from('{}')),
        createdBy: 'measure',
      },
    });
    await createManagedHarnessHandle(session).ensureRunnable();
    const resources = sessionStore(root, key.sessionId, session.resources);
    const monitors = new HostedMonitorSession(
      { authority: session.authority, resources },
      key,
    );
    const childRuns = new HostedChildRunSession(
      { authority: session.authority, resources },
      key,
    );
    const EXEC = 'exec-monitor';
    await monitors.admit({
      monitorId: EXEC,
      ownerScopeId: key.sessionId,
      executionCallId: EXEC,
      args: { command: 'tail -f build.log', description: 'measure' },
      maxEvents: 10_000,
      idleTimeoutMs: 600_000,
      debounceMs: 1_000,
    });
    await monitors.dispatchStarted(EXEC, {
      runtimeBindingId: 'binding-m',
      generation: '1',
    });
    await monitors.attach(
      EXEC,
      { runtimeBindingId: 'binding-m', generation: '1' },
      { pid: 1 },
    );
    for (const count of [1, 100, 10_000]) {
      const publisher = new HostedShellPublisher(
        session,
        resources,
        async () => {},
        childRuns,
        monitors,
      );
      publisher.restoreBackgroundCapture(EXEC, 'monitor_run', null);
      // Reset the record's observation watermark between runs by settling
      // nothing: each batch continues the same record, so measure cumulative
      // commits at 1, then 100, then 10,000 total observations.
      // 実行の合間に何も確定させないことで、レコードの観測の水位（watermark）を
      // リセットしない。各バッチは同じレコードの続きになるので、累計 1、100、10,000 件の
      // 時点でのコミットを測る。
      // 【補足】そのため 2 回目は 99 件、3 回目は 9,900 件が新規に適用される（count - base）。
      const entries = [];
      const base = monitors.record(EXEC).observationSequence;
      for (let i = 1; i <= count - base; i++) {
        const sequence = base + i;
        const inputId = `${EXEC}:notify:${sequence}`;
        const lines = [`line ${sequence}`];
        const contentRef = await resources.publish(
          'managed-input',
          Buffer.from(
            JSON.stringify({
              text: monitorNotificationText({
                monitorId: EXEC,
                toolUseId: EXEC,
                description: 'measure',
                eventCount: sequence,
                lines,
              }),
            }),
          ),
        );
        const admissionRef = await resources.publish(
          'managed-admission',
          Buffer.from('{}'),
        );
        entries.push({
          deliverySeq: sequence,
          executionCallId: EXEC,
          bindingGeneration: '1',
          kind: 'observation',
          sequence,
          lines,
          notification: { inputId, turnId: inputId, contentRef, admissionRef },
          resources: [
            {
              ref: contentRef,
              bytesBase64: (await resources.read(contentRef)).toString(
                'base64',
              ),
              shape: 'referenced',
            },
            {
              ref: admissionRef,
              bytesBase64: (await resources.read(admissionRef)).toString(
                'base64',
              ),
              shape: 'referenced',
            },
          ],
        });
      }
      const started = performance.now();
      await publisher.applyStagedDeliveries(entries, {}, async () => {});
      const elapsedMs = performance.now() - started;
      emit('M4-applier-drain', {
        observations: entries.length,
        cumulativeObservations: count,
        elapsedMs: Math.round(elapsedMs),
        msPerObservation: +(elapsedMs / Math.max(1, entries.length)).toFixed(2),
      });
      await publisher.close();
    }
    await session.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// M5 — total output cap of the worker lane (§11 Q3 finding).
// M5 — worker 経路の出力総量の上限（§11 Q3 の調査結果）。
// 【補足】16 MiB を書き込もうとし、キャプチャが壊れた（brokenReason が設定された）時点で
// 打ち切る。上限 = ストリームあたり最大ページ数 × ページあたりセグメント数 × セグメントのバイト数。
{
  const sessionId = randomUUID();
  const id = identity(sessionId, 'exec-cap');
  const run = new BackgroundDeliveryRun('exec-cap', '1', 'child_run');
  const sink = new WorkerBackgroundCaptureSink(id, run);
  sink.setStarted(1);
  let done = false;
  const draining = drainLoop(run, () => done);
  const started = performance.now();
  for (const chunk of chunks(16 * MB)) {
    await sink.write('stdout', chunk);
    if (sink.capture.brokenReason) break;
  }
  await sink.finish('stdout', true);
  await sink.finish('stderr', true);
  sink.setProcessResult({ exitCode: 0, signal: null });
  const envelope = await sink.finalize('success', []);
  done = true;
  await draining;
  // At the cap every later publish retries the over-cap page and refuses,
  // so the envelope degrades to unavailable and the last durable revision
  // (currentManifest) is the one that stands.
  // 上限に達すると、以降の公開はすべて上限超過のページを再試行して拒否されるので、
  // envelope は unavailable に格下げされ、最後に永続化されたリビジョン
  // （currentManifest）が有効なものとして残る。
  const lastRef = envelope.capture.manifest ?? sink.capture.currentManifest;
  const manifest = parseToolResultManifestBytes(
    await sink.resources.read(lastRef),
  );
  const stdout = manifest.contents.find((c) => c.streamId === 'stdout');
  const totalCapBytes =
    MANAGED_TOOL_RESULT_LIMITS.maxPagesPerStream *
    BACKGROUND_SEGMENTS_PER_PAGE *
    BACKGROUND_SEGMENT_BYTES;
  emit('M5-total-output-cap', {
    attemptedBytes: 16 * MB,
    admittedBytes: stdout.byteLength,
    pages: stdout.body.pages.length,
    segments: stdout.body.pages.reduce((n, page) => n + page.segmentCount, 0),
    totalCapBytes,
    brokenReason: sink.capture.brokenReason,
    envelopeCaptureStatus: envelope.capture.captureStatus,
    lastDurableRevision: manifest.revision,
    manifestBytes: (await sink.resources.read(lastRef)).byteLength,
    elapsedMs: Math.round(performance.now() - started),
    note: `cap = maxPagesPerStream(${MANAGED_TOOL_RESULT_LIMITS.maxPagesPerStream}) x segmentsPerPage(${BACKGROUND_SEGMENTS_PER_PAGE}) x segmentBytes(${BACKGROUND_SEGMENT_BYTES}) = ${totalCapBytes / MB} MiB, derived from the shipped constants; the 16 MiB attempt stays below it, so this run measures admission and page geometry, not the cap break`,
  });
}

console.log(JSON.stringify({ summary: { measurements: report.length } }));
