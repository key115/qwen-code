/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionWriterLease } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { managedExtensionRecordKey } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-projection.js';
import { parseChildShellRun } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-record.js';
import { HostedChildRunSession } from './hosted-child-run-session.js';

// 【補足】このファイルの役割: hosted-child-run-session.ts の HostedChildRunSession
// （バックグラウンド Shell = child_run レコードをホスト側権威ストアへ 1 リビジョンずつ
// コミットするオーケストレーター）の単体テスト。
// - モックを最小限にし、本物の LocalManagedSessionAuthority（JSONL ジャーナル）と
//   LocalManagedSessionResourceStore を一時ディレクトリ上に作って結合的に検証する。
// - 検証の柱: (1) admit→dispatch→attach→出力前進→終了 の正常系とリビジョン番号、
//   (2) 出力マニフェストの系譜（lineage）チェック、(3) 停止要求→cancelled、
//   (4) 開始前失敗の凍結、(5) await しない並行呼び出しの直列化と同一内容のスキップ。
// 本番の生成元は packages/cli/src/serve/hosted-harness-session/session-open.ts。

// child_run is enabled by the H3 enablement slice; this suite drives the
// hosted orchestrator ahead of it, like the core authority suite does.
// H4b turned the gate per-kind, so the mock lifts the kind gate instead.
//
// 日本語
// child_run は H3 の有効化スライスで有効になる機能だが、このスイートは core の
// authority スイートと同様、それに先行してホスト側オーケストレーターを動かす。
// H4b でゲートが kind 単位になったため、モックでは kind ごとのゲートを外す。
// 【補足】vi.hoisted() は vi.mock() のファクトリ（import より先に実行される）から参照できる
// 変数を作るための仕組み。enablement.childRun が true の間は
// assertManagedSessionChildRunKindEnabled を何もしない関数に差し替え、false にすると本物の
// チェックに委ねる（afterEach で true に戻す）。
const enablement = vi.hoisted(() => ({ childRun: true }));

vi.mock(
  '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js')
      >();
    return {
      ...actual,
      assertManagedSessionChildRunKindEnabled: (kind: string) => {
        if (!enablement.childRun) {
          actual.assertManagedSessionChildRunKindEnabled(kind);
        }
      },
    };
  },
);

const sessionId = '550e8400-e29b-41d4-a716-446655440000';
const sessionKey = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  sessionId,
};
// 【補足】Shell 出力のツール結果マニフェスト（'managed-tool-result/1' 形式）の JSON バイト列を
// 作るテスト用ファクトリ。既定値は「capture-1 / call-shell-1 / stdout ストリーム」の空出力で、
// over で revision・captureId・executionCallId・streamId だけ差し替えられる。
// advanceOutput() の系譜チェック（同じ capture・同じ呼び出し・同じストリーム構成か）を
// わざと崩すために使う。
function manifestBody(over: {
  revision: number;
  captureId?: string;
  executionCallId?: string;
  streamId?: string;
}): Buffer {
  const { streamId = 'stdout', ...body } = over;
  return Buffer.from(
    JSON.stringify({
      toolResult: 'managed-tool-result/1',
      type: 'manifest',
      tenantId: sessionKey.tenantId,
      sessionId,
      turnId: 'turn-1',
      executionCallId: 'call-shell-1',
      callId: 'call-1',
      invocationDigest: 'sha256:' + 'a'.repeat(64),
      bindingGeneration: '1',
      captureId: 'capture-1',
      captureScope: 'process_pipes',
      capturePolicy: 'complete_required',
      captureStatus: 'pending',
      captureReason: null,
      upstreamTruncated: false,
      executionStatus: 'unknown',
      exitCode: null,
      signal: null,
      contents: [
        {
          streamId,
          role: 'stdout',
          mimeType: 'application/octet-stream',
          state: 'open',
          byteLength: 0,
          digest: createHash('sha256').update(Buffer.alloc(0)).digest('hex'),
          missingRanges: [],
          body: { pages: [] },
        },
      ],
      ...body,
    }),
    'utf8',
  );
}
// 【補足】taskViews() が返すタスク ID の期待値。child_run レコードキーに 'task_' を付けた形。
const TASK_ID = `task_${managedExtensionRecordKey(sessionId, 'child_run', 'shell-1')}`;

const temporaryDirectories = new Set<string>();

afterEach(async () => {
  enablement.childRun = true;
  for (const directory of temporaryDirectories) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

// 【補足】テスト用の作業環境。now は authority に渡す時計で、テスト中に書き換えて
// createdAt / startedAt / settledAt に入る時刻を制御する。
interface Harness {
  readonly runtimeBaseDir: string;
  readonly transcriptPath: string;
  readonly store: LocalManagedSessionResourceStore;
  now: number;
}

async function createHarness(): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-hosted-child-'));
  temporaryDirectories.add(root);
  const runtimeBaseDir = path.join(root, 'runtime');
  const transcriptPath = path.join(root, 'chats', `${sessionId}.jsonl`);
  await fs.mkdir(runtimeBaseDir, { recursive: true });
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  return {
    runtimeBaseDir,
    transcriptPath,
    store: LocalManagedSessionResourceStore.create({
      runtimeBaseDir,
      sessionKey,
    }),
    now: 1_000,
  };
}

// 【補足】本番と同じ手順でオーケストレーターを組み立ててテスト本体 run を実行するヘルパー:
// 1. SessionWriterLease でセッションの書き込みリース（排他ロック）を取得
// 2. そのリースから JSONL ジャーナルを作り、LocalManagedSessionAuthority を新規作成
// 3. authority と resource store を渡して HostedChildRunSession を生成
// 4. 終了時は成否に関係なくリースを解放する（finally）
async function withOrchestrator<T>(
  harness: Harness,
  run: (
    authority: LocalManagedSessionAuthority,
    orchestrator: HostedChildRunSession,
  ) => Promise<T>,
): Promise<T> {
  const lease = await SessionWriterLease.acquire({
    runtimeBaseDir: harness.runtimeBaseDir,
    sessionId,
    transcriptPath: harness.transcriptPath,
  });
  try {
    const authority = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKey,
      ),
      sessionKey,
      cwd: '/workspace',
      version: 'test',
      resources: harness.store,
      now: () => harness.now,
      create: {
        definitionRef: await harness.store.publish(
          'managed-definition',
          Buffer.from('{}', 'utf8'),
        ),
        rootSnapshotRef: await harness.store.publish(
          'managed-root',
          Buffer.from('{}', 'utf8'),
        ),
        createdBy: 'daemon',
      },
    });
    const orchestrator = new HostedChildRunSession(
      { authority, resources: harness.store },
      sessionKey,
    );
    return await run(authority, orchestrator);
  } finally {
    await lease.release().catch(() => undefined);
  }
}

// 【補足】BINDING はランタイム（ワーカー）への束縛情報、ARGS はバックグラウンド Shell の
// ツール引数。全テストで共通に使う。
const BINDING = { runtimeBindingId: 'binding-1', generation: '1' };
const ARGS = { command: 'yes', is_background: true };

// 【補足】authority にコミット済みの child_run レコードを読み出し、リビジョン番号と
// パース済み本体を返すヘルパー。各ステップ後の状態確認に使う。
function committed(
  authority: LocalManagedSessionAuthority,
  shellId = 'shell-1',
): { revision: number; body: ReturnType<typeof parseChildShellRun> } {
  const existing = authority.extensionRecord('child_run', shellId);
  if (!existing) throw new Error(`No child_run record for ${shellId}.`);
  return {
    revision: existing.revision,
    body: parseChildShellRun(existing.record),
  };
}

describe('HostedChildRunSession', () => {
  // 【補足】正常系の全行程を 1 本で検証する。各ステップのリビジョン番号:
  // admit=1 → dispatchStarted=2 → attach=3 → advanceOutput×2=4,5 → settleExited=6。
  // 途中で「古いマニフェストへの後退は拒否」「同じマニフェストの再送は何もコミットしない」
  // 「終了後の再送でも settled から running に戻らない」も確認する。
  // taskViews() は UI/API 向けのタスク一覧投影で、pending → completed への変化も見る。
  it('commits the whole shell line through the authority funnel', async () => {
    const harness = await createHarness();
    await withOrchestrator(harness, async (authority, orchestrator) => {
      const commandRef = await orchestrator.admit({
        shellId: 'shell-1',
        ownerScopeId: 'scope-main',
        executionCallId: 'call-shell-1',
        args: ARGS,
      });
      expect(commandRef.kind).toBe('managed-tool-args');
      expect(
        JSON.parse((await harness.store.read(commandRef)).toString()),
      ).toEqual(ARGS);
      expect(committed(authority).revision).toBe(1);
      expect(authority.taskViews()).toEqual([
        {
          taskId: TASK_ID,
          sessionId,
          kind: 'background_shell',
          state: 'pending',
          runtimeState: 'unbound',
          definitionRevision: null,
          createdAt: 1_000,
          startedAt: null,
          settledAt: null,
        },
      ]);

      harness.now = 2_000;
      await orchestrator.dispatchStarted('shell-1', BINDING);
      expect(committed(authority).body.run).toMatchObject({
        state: 'running',
        execution: 'dispatch_started',
        runtime: BINDING,
      });

      harness.now = 3_000;
      await orchestrator.attach('shell-1', BINDING, { pid: 4242 });
      const attached = committed(authority);
      expect(attached.revision).toBe(3);
      expect(attached.body.startReceiptRef?.kind).toBe(
        'managed-runtime-receipt',
      );
      expect(
        JSON.parse(
          (await harness.store.read(attached.body.startReceiptRef!)).toString(),
        ),
      ).toEqual({ pid: 4242 });
      expect(attached.body.run).toMatchObject({
        state: 'running',
        execution: 'running_attached',
      });

      harness.now = 4_000;
      const manifestA = await harness.store.publish(
        'managed-tool-result-manifest',
        manifestBody({ revision: 1 }),
      );
      const manifestB = await harness.store.publish(
        'managed-tool-result-manifest',
        manifestBody({ revision: 2 }),
      );
      await orchestrator.advanceOutput('shell-1', manifestA);
      await orchestrator.advanceOutput('shell-1', manifestB);
      const advanced = committed(authority);
      expect(advanced.revision).toBe(5);
      expect(advanced.body.outputRef).toEqual(manifestB);
      await expect(
        orchestrator.advanceOutput('shell-1', manifestA),
      ).rejects.toThrow('lineage');
      expect(committed(authority).body.outputRef).toEqual(manifestB);
      // A replay of the very same reference is not a refusal and commits
      // nothing: a redelivered advance must never wedge the Shell's exit
      // leg, and since it changes no field, the deep-equal skip owns it.
      //
      // 日本語
      // まったく同じ参照の再送（リプレイ）は拒否ではなく、何もコミットしない。
      // 再配送された advance が Shell の終了処理（exit leg）を詰まらせてはならず、
      // フィールドが何も変わらないので、内容が完全一致なら書き込みを省く仕組み
      // （deep-equal skip）がこれを処理する。
      // 【補足】そのためリビジョンは 5 のまま増えない。
      await orchestrator.advanceOutput('shell-1', manifestB);
      expect(committed(authority).body.outputRef).toEqual(manifestB);
      expect(committed(authority).revision).toBe(5);
      // The live run line holds its state through every advance of a
      // running process — the projection's `waiting` means paused, never
      // "the second revision".
      //
      // 日本語
      // 実行中プロセスの出力が何度前進しても、生きている run 行の状態は running のまま。
      // 投影（projection）上の `waiting` は「一時停止中」を意味し、「2 回目のリビジョン」
      // という意味ではない。
      expect(advanced.body.run.state).toBe('running');

      harness.now = 5_000;
      await orchestrator.settleExited('shell-1', {
        exitCode: 0,
        exitSignal: null,
      });
      const settled = committed(authority);
      expect(settled.revision).toBe(6);
      expect(settled.body).toMatchObject({
        stopReason: 'exited',
        exitCode: 0,
        stopRequested: false,
        commandRef,
        outputRef: manifestB,
      });
      expect(settled.body.run).toMatchObject({
        state: 'settled',
        execution: 'settled',
      });
      expect(authority.taskViews()).toEqual([
        {
          taskId: TASK_ID,
          sessionId,
          kind: 'background_shell',
          state: 'completed',
          runtimeState: null,
          definitionRevision: null,
          createdAt: 1_000,
          startedAt: 2_000,
          settledAt: 5_000,
        },
      ]);

      // A replayed advance landing after the exit leg is the
      // replay-after-restart shape: it may resend the same manifest, but it
      // must never step the terminal run line back to live.
      //
      // 日本語
      // 終了処理の後に届く advance の再送は「再起動後のリプレイ」の典型形。
      // 同じマニフェストを再送してくることはあり得るが、終端状態の run 行を
      // 実行中（live）へ戻してはならない。
      await orchestrator.advanceOutput('shell-1', manifestB);
      const replayed = committed(authority);
      expect(replayed.body.outputRef).toEqual(manifestB);
      expect(replayed.body.run).toMatchObject({
        state: 'settled',
        execution: 'settled',
      });
    });
  });

  // 【補足】advanceOutput() の系譜（lineage）チェックを網羅する。受け入れるのは
  // 「同じ capture・同じ executionCallId・同じストリーム構成で revision が前進したもの」だけ:
  // - 別 capture の revision 2 → 番号が大きくても拒否
  // - revision 1 → 3 の飛び級 → 受理（途中のリビジョンは内容チェーンに含まれるため）
  // - revision 3 → 2 の後退 → 拒否
  // - ストリーム ID が stdout → stderr に変わった revision 4 → チェーン断絶として拒否
  // - 別の呼び出し（executionCallId）のマニフェスト → 'another call' で拒否
  it('refuses output outside its capture lineage, higher numbers included', async () => {
    const harness = await createHarness();
    await withOrchestrator(harness, async (authority, orchestrator) => {
      await orchestrator.admit({
        shellId: 'shell-1',
        ownerScopeId: 'scope-main',
        executionCallId: 'call-shell-1',
        args: ARGS,
      });
      await orchestrator.dispatchStarted('shell-1', BINDING);
      await orchestrator.attach('shell-1', BINDING, { pid: 4242 });
      const publish = (body: Buffer) =>
        harness.store.publish('managed-tool-result-manifest', body);
      const rev1 = await publish(manifestBody({ revision: 1 }));
      await orchestrator.advanceOutput('shell-1', rev1);
      // A higher number from another capture is a lineage break, never
      // progress: it would chain the record's view to bytes this capture
      // never wrote.
      //
      // 日本語
      // 別の capture から来た大きい番号は系譜の断絶であって前進ではない。受け入れると、
      // この capture が書いていないバイト列にレコードの表示がつながってしまう。
      const foreign = await publish(
        manifestBody({ revision: 2, captureId: 'capture-9' }),
      );
      await expect(
        orchestrator.advanceOutput('shell-1', foreign),
      ).rejects.toThrow('lineage');
      // A jump the funnel missed once lands whole: the contents chain
      // already carries every skipped revision forward.
      //
      // 日本語
      // 集約口が一度取りこぼした飛び級はそのまま受け入れられる。
      // 内容チェーンが、飛ばされたリビジョンをすべて引き継いでいるからだ。
      const leapt = await publish(manifestBody({ revision: 3 }));
      await orchestrator.advanceOutput('shell-1', leapt);
      expect(committed(authority).body.outputRef).toEqual(leapt);
      const backward = await publish(manifestBody({ revision: 2 }));
      await expect(
        orchestrator.advanceOutput('shell-1', backward),
      ).rejects.toThrow('lineage');
      const brokenChain = await publish(
        manifestBody({ revision: 4, streamId: 'stderr' }),
      );
      await expect(
        orchestrator.advanceOutput('shell-1', brokenChain),
      ).rejects.toThrow('lineage');
      // And no manifest ever anchors another call's capture onto this record.
      // そして、別の呼び出しの capture をこのレコードに結び付けるマニフェストは常に拒否される。
      const elsewhere = await publish(
        manifestBody({ revision: 1, executionCallId: 'call-elsewhere' }),
      );
      await expect(
        orchestrator.advanceOutput('shell-1', elsewhere),
      ).rejects.toThrow('another call');
    });
  });

  // 【補足】停止要求の 2 段階を検証: requestStop() は stopRequested=true を記録するだけで
  // run は running のまま（プロセスの停止はまだ確認されていない）。settleStopRequested() で
  // 初めて stopReason='stop_requested'・state='cancelled' に確定し、exitCode は null。
  it('records a stop request exactly once and settles it as cancelled', async () => {
    const harness = await createHarness();
    await withOrchestrator(harness, async (authority, orchestrator) => {
      await orchestrator.admit({
        shellId: 'shell-1',
        ownerScopeId: 'scope-main',
        executionCallId: 'call-shell-1',
        args: ARGS,
      });
      await orchestrator.dispatchStarted('shell-1', BINDING);
      await orchestrator.attach('shell-1', BINDING, { pid: 7 });
      await orchestrator.requestStop('shell-1');
      const draining = committed(authority);
      expect(draining.body.stopRequested).toBe(true);
      expect(draining.body.run.state).toBe('running');
      await orchestrator.settleStopRequested('shell-1');
      expect(committed(authority).body).toMatchObject({
        stopReason: 'stop_requested',
        stopRequested: true,
        exitCode: null,
        run: { state: 'cancelled', execution: 'settled' },
      });
    });
  });

  // 【補足】プロセス起動前に失敗したケース。started=false で確定すると
  // execution='not_started_proven'（起動していないことが証明済み）となり、受領証も無い。
  // 終端状態は凍結されるので、後から dispatchStarted() を呼んでも権威ストアが拒否する。
  it('settles a pre-start failure on not_started_proven and freezes it', async () => {
    const harness = await createHarness();
    await withOrchestrator(harness, async (authority, orchestrator) => {
      await orchestrator.admit({
        shellId: 'shell-1',
        ownerScopeId: 'scope-main',
        executionCallId: 'call-shell-1',
        args: ARGS,
      });
      await orchestrator.settleFailed('shell-1', {
        stopReason: 'start_failed',
        started: false,
      });
      const failed = committed(authority);
      expect(failed.body).toMatchObject({
        stopReason: 'start_failed',
        startReceiptRef: null,
      });
      expect(failed.body.run).toMatchObject({
        state: 'failed',
        execution: 'not_started_proven',
      });
      // The terminal freeze survives the funnel: a later step is refused.
      // 終端での凍結は集約口を通しても保たれる: 後続のステップは拒否される。
      await expect(
        orchestrator.dispatchStarted('shell-1', BINDING),
      ).rejects.toThrow(/stopReason|must follow|successor|revision/);
    });
  });

  // 【補足】await せずに複数の操作を同時に投げても、内部の Promise チェーンで直列化され
  // 呼び出し順にコミットされることを検証する（Java でいえば単一スレッドの実行キュー）。
  // 同一内容の dispatchStarted 2 回目はスキップ（リビジョン 2 のまま）、その後
  // attach=3 → requestStop=4 → settleStopRequested=5 の順に確定し cancelled になる。
  // 直列化が無いと、前のコミットを見ないまま次のリビジョンを作って競合・拒否が起きる。
  it('serializes unawaited steps and skips deep-equal revisions', async () => {
    const harness = await createHarness();
    await withOrchestrator(harness, async (authority, orchestrator) => {
      await orchestrator.admit({
        shellId: 'shell-1',
        ownerScopeId: 'scope-main',
        executionCallId: 'call-shell-1',
        args: ARGS,
      });
      const dispatches = [
        orchestrator.dispatchStarted('shell-1', BINDING),
        orchestrator.dispatchStarted('shell-1', BINDING),
      ];
      await Promise.all(dispatches);
      // The second dispatch is byte-identical, so the funnel skips it.
      // 2 回目の dispatch はバイト単位で同一なので、集約口が書き込みを省く。
      expect(committed(authority).revision).toBe(2);
      const attach = orchestrator.attach('shell-1', BINDING, { pid: 9 });
      const stop = orchestrator.requestStop('shell-1');
      const settle = orchestrator.settleStopRequested('shell-1');
      await Promise.all([attach, stop, settle]);
      const settled = committed(authority);
      expect(settled.revision).toBe(5);
      expect(settled.body.run).toMatchObject({
        state: 'cancelled',
        execution: 'settled',
      });
    });
  });
});
