/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseHarnessCheckpointV1 } from './managed-harness-checkpoint.js';
import {
  openManagedSession,
  type ManagedSession,
} from './managed-session-assembly.js';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import {
  LocalManagedRuntimeOutcomes,
  unresolvedRuntimeWorkReason,
} from './managed-runtime-outcomes.js';
import { managedToolDigest } from '../tools/managed-tool-protocol.js';
import * as gitUtils from '../utils/gitUtils.js';
import { ManagedSessionMessageProjection } from './managed-session-message-projection.js';
import { resetManagedRuntimeDispatchGatesForTest } from './managed-runtime-dispatch-gate.js';

// 【補足】このファイルの役割: managed-runtime-outcomes.ts の LocalManagedRuntimeOutcomes と
// unresolvedRuntimeWorkReason() の統合テスト。Managed セッションがワーカーへ送るランタイムツール呼び出しを
// - admit: tool.intent イベントと await_runtime フェーズのチェックポイントとして記録（同じプロンプトの呼び出しは 1 バッチ）
// - settle: 結果（outcome）リソースと tool.receipt イベントを記録し、チェックポイントを results_ready に進める
// - finalizeBatch: バッチを消費済みにして turn_settled にする
// - recoverCommittedReceipts: 再起動後、受領済みだが確定/記録されていない呼び出しを修復し、欠けた tool_result を再記録
// - unresolvedRuntimeWorkReason: 未確定の呼び出しなど、セッションをブロックすべき理由を返す
// という流れで記録・復元することを、一時ディレクトリ上の本物のセッションで検証する。
// 本番では packages/core/src/config/config.ts の getManagedRuntimeOutcomes() から使われる。

// 【補足】gitUtils をモックし、getGitBranch / getCachedGitBranch を本物の実装を呼ぶスパイ（vi.fn）で包む。
// 復元処理が不要な `git rev-parse`（ブロッキングな外部プロセス）を実行していないかを観測するため。
vi.mock('../utils/gitUtils.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../utils/gitUtils.js')>();
  // Pass every export through under a spy, so a restore's branch reads are
  // observable without changing what any record carries.
  //
  // 日本語
  // すべてのエクスポートをスパイ（spy）越しにそのまま通す。これにより、復元時のブランチ読み取りを、
  // どのレコードの内容も変えずに観測できる。
  return {
    ...original,
    getGitBranch: vi.fn(original.getGitBranch),
    getCachedGitBranch: vi.fn(original.getCachedGitBranch),
  };
});

// 【補足】セッションキー（テナント・ワークスペース固定、セッション ID だけ可変）を作るヘルパー。
const sessionKeyOf = (id: string) => ({
  tenantId: 'tenant-a',
  workspaceId: 'workspace-a',
  sessionId: id,
});

const roots = new Set<string>();
afterEach(async () => {
  // The module-level dispatch gates survive a timed-out attempt; without a
  // reset, every vitest retry of a once-run test would collide on its first
  // claim with 'runtime invocation already dispatched.'
  //
  // 日本語
  // モジュールレベルのディスパッチゲートは、タイムアウトした試行の後も生き残る。リセットしないと、
  // 一度だけ実行されるテストを vitest が再試行するたびに、最初の claim が
  // 'runtime invocation already dispatched.' で衝突してしまう。
  resetManagedRuntimeDispatchGatesForTest();
  for (const root of roots) await fs.rm(root, { recursive: true, force: true });
  roots.clear();
});

// Vitest retries rerun the test body in the same worker, so this counter
// survives across attempts of the paged-Turn test.
//
// 日本語
// Vitest の再試行は同じワーカーでテスト本体を再実行するので、このカウンターは
// ページング Turn テストの試行をまたいで生き残る。
let pagedOutcomesAttempt = 0;

// 【補足】openSession() の戻り値。session と、リースを引き継ぎ用に封印する seal() を持つ。
interface OpenedSession {
  readonly session: ManagedSession;
  /** Finishes the adopted lease as a handoff seal, so a reopen takes it over. （引き継いだリースを引き渡し用の封印で終え、再オープン時にそれを引き継げるようにする。） */
  readonly seal: () => Promise<void>;
}

// 【補足】テスト用セッションを開くヘルパー。
// 1. ランタイムディレクトリとトランスクリプトの置き場を作り、writer リースを自前で取得する
// 2. そのリースを渡して openManagedSession で新規作成（または既存なら再オープン）する
// 3. seal(): セッションを閉じ、アクティベーションを解放し、コミット証明付きでリースを封印する
//    → 同じ root / id で openSession() し直すと「プロセス再起動後のコールドオープン」を再現できる
async function openSession(root: string, id: string): Promise<OpenedSession> {
  const runtimeBaseDir = path.join(root, 'runtime');
  const transcriptPath = path.join(runtimeBaseDir, 'chats', `${id}.jsonl`);
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  const sessionKey = sessionKeyOf(id);
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir,
    sessionKey,
  });
  const lease = await LocalManagedSessionAuthority.acquireWriter({
    runtimeBaseDir,
    sessionId: id,
    transcriptPath,
  });
  const session = await openManagedSession({
    runtimeBaseDir,
    sessionId: id,
    transcriptPath,
    sessionKey,
    cwd: root,
    version: 'test',
    workerId: 'worker-a',
    activationLeaseDurationMs: 60_000,
    lease,
    create: {
      definitionRef: await resources.publish('definition', Buffer.from('{}')),
      rootSnapshotRef: await resources.publish('root', Buffer.from('{}')),
      createdBy: 'test',
    },
  });
  return {
    session,
    seal: async () => {
      await session.close();
      await session.releaseActivation();
      const proof = session.authority.commitProof;
      await lease.sealForHandoff({
        last_commit_sequence: proof.lastCommitSequence,
        committed_prefix_hash: proof.committedPrefixHash,
      });
    },
  };
}

// 【補足】read_file ツール呼び出しの admit 要求を作るヘルパー（functionCallId と params、プロンプト ID を指定可能）。
const admission = (
  id: string,
  params: Record<string, unknown> = {},
  promptId = 'prompt-a',
) => ({
  functionCallId: id,
  toolName: 'read_file',
  promptId,
  params,
  toolDefinition: { name: 'read_file', parametersJsonSchema: {} },
  workerIncarnation: 'incarnation-a',
});

// 【補足】セッションのコミット済みイベントから指定種別だけを取り出すヘルパー。
const events = (session: ManagedSession, kind: string) =>
  session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .filter((event) => event.kind === kind);

// 【補足】現在のチェックポイント状態を読み、Harness チェックポイント v1 としてパースして返す（無ければ undefined）。
async function checkpointOf(session: ManagedSession) {
  const state = await session.authority.readCheckpointState();
  return state ? parseHarnessCheckpointV1(state) : undefined;
}

describe('LocalManagedRuntimeOutcomes', () => {
  // 65 paged admits and a cold reopen: ~9.5 s on a warm laptop, but the ECS
  // pool runs several suites at once and the flat 60 s budget timed out there —
  // #15366, #15261 and #15308 each lost their Test gate to this one test.
  // Only the budget moves; every assertion stays identical.
  //
  // 日本語
  // 65 回のページング admit とコールド再オープン: 温まったノート PC で約 9.5 秒だが、ECS プールでは
  // 複数のスイートが同時に走り、一律 60 秒の予算ではタイムアウトしていた —
  // #15366、#15261、#15308 はいずれもこのテスト 1 つのせいで Test ゲートを落とした。
  // 変えたのは予算（タイムアウト）だけで、アサーションはすべて同一のまま。
  //
  // 【補足】65 件の呼び出しを 1 件ずつ admit → settle → finalizeBatch すると、チェックポイントはページング形式
  // （managed-checkpoint-paged/1）で保存され、古い項目は履歴ページにアーカイブされる（この時点でアーカイブ累計 32 件）。コールド再オープン後も
  // 論理的には 65 件すべてが復元され、最初の呼び出しの受領記録も失われず、再 admit は拒否されることを検証する。
  it('continues and cold-opens a paged Turn without losing the earliest receipt', async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-paged-outcomes-'),
    );
    roots.add(root);
    // Each attempt gets its own session id: vitest does not cancel the
    // timed-out attempt, and while it keeps running under the same session
    // key it can claim into — or settle() against — the retry's gate.
    //
    // 日本語
    // 試行ごとに専用のセッション ID を使う: vitest はタイムアウトした試行をキャンセルしないため、
    // 同じセッションキーで動き続けると、再試行側のゲートに claim したり settle() したりしてしまう。
    const sessionId = `session-paged-outcomes-${pagedOutcomesAttempt++}`;
    const opened = await openSession(root, sessionId);
    let session = opened.session;
    try {
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      for (let index = 0; index < 65; index++) {
        await outcomes.admit(admission(`paged-call-${index}`));
        await outcomes.settle({
          functionCallId: `paged-call-${index}`,
          executionStatus: 'success',
          payload: { executionStatus: 'success', responseParts: [] },
        });
        await outcomes.finalizeBatch();
      }
      const physical = JSON.parse(
        (await session.authority.readCheckpointState())!.toString(),
      );
      expect(physical.storageProfile).toBe('managed-checkpoint-paged/1');
      expect(physical.history.toolCount).toBe(32);
      await opened.seal();
      session = (await openSession(root, sessionId)).session;
      const restored = new LocalManagedRuntimeOutcomes(session);
      await restored.recoverCommittedReceipts();
      expect(
        await unresolvedRuntimeWorkReason(session.authority),
      ).toBeUndefined();
      const authorization = await session.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status !== 'runnable')
        throw new Error('Missing paged checkpoint');
      expect(authorization.checkpoint.tools?.items).toHaveLength(65);
      expect(restored.hasCommittedReceipt('paged-call-0')).toBe(true);
      await expect(restored.admit(admission('paged-call-0'))).rejects.toThrow(
        /already/,
      );
      expect(events(session, 'tool.receipt')).toHaveLength(65);
    } finally {
      await session.close();
    }
  }, 180_000);

  // 【補足】admit すると tool.intent イベント（引数はリソースとして保存）と、await_runtime フェーズのチェックポイント
  // （ツール項目は in_progress、ランタイムバインディングは dispatch）が記録されることを検証する。
  it('admits a call with its intent and an await_runtime checkpoint', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    const { session } = await openSession(root, 'session-admit');
    try {
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      await outcomes.admit(
        admission('call-a', { file_path: '/workspace/a.txt' }),
      );

      const intents = events(session, 'tool.intent');
      expect(intents).toHaveLength(1);
      const intent = intents[0]!;
      expect(intent.subject).toMatchObject({
        type: 'activation',
        activationId: session.activation.activationId,
      });
      expect(intent.payload).toMatchObject({
        executionCallId: 'call-a',
        batchId: 'batch-call-a',
        ordinal: 0,
        outcomeSource: 'runtime',
      });
      const argsRef = intent.payload['argsRef'] as {
        resourceId: string;
        digest: string;
      };
      const args = JSON.parse(
        (await session.resources.read(argsRef as never)).toString(),
      ) as Record<string, unknown>;
      expect(args).toEqual({ file_path: '/workspace/a.txt' });

      const checkpoint = (await checkpointOf(session))!;
      expect(checkpoint.continuation.phase).toBe('await_runtime');
      expect(checkpoint.identity.turnId).toBe('prompt-a');
      expect(checkpoint.identity.promptId).toBe('prompt-a');
      const item = checkpoint.tools?.items[0];
      expect(item).toMatchObject({
        functionCallId: 'call-a',
        toolName: 'read_file',
        executionCallId: 'call-a',
        modelMessageId: 'local-model-message:prompt-a',
        partIndex: 0,
        ordinal: 0,
        inputDigest: managedToolDigest({ file_path: '/workspace/a.txt' }),
        outcomeSource: 'runtime',
        state: 'in_progress',
        outcomeRef: null,
        consumed: false,
      });
      const binding = checkpoint.runtime?.bindings[0];
      expect(binding).toMatchObject({
        executionCallId: 'call-a',
        invocationBindingId: 'incarnation-a:call-a',
        capabilityVersion: 'managed-runtime-tool-v2',
        policyVersion: 'host-approval-v1',
        mediaVersion: null,
        state: 'dispatch',
      });
    } finally {
      await session.close();
    }
  });

  // 【補足】同じプロンプトの呼び出しは 1 つのバッチ（batchId は最初の呼び出しから決まる）に 0, 1, ... の順序番号で積まれ、
  // ツール定義はツールごとに 1 回だけ公開されて使い回されることを検証する。
  it("accumulates a prompt's calls in one batch with rising ordinals", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    const { session } = await openSession(root, 'session-accumulates');
    try {
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      await outcomes.admit(admission('call-a'));
      await outcomes.admit(admission('call-b'));

      const intents = events(session, 'tool.intent');
      expect(intents.map((intent) => intent.payload['ordinal'])).toEqual([
        0, 1,
      ]);
      expect(intents.map((intent) => intent.payload['batchId'])).toEqual([
        'batch-call-a',
        'batch-call-a',
      ]);
      // One published tool definition serves both calls.
      // 公開されたツール定義 1 つが両方の呼び出しで使われる。
      const refs = intents.map(
        (intent) =>
          (intent.payload['toolDefinitionRef'] as { resourceId: string })
            .resourceId,
      );
      expect(new Set(refs).size).toBe(1);

      // A different tool publishes its own definition once, and the first
      // tool's definition keeps serving later calls.
      //
      // 日本語
      // 別のツールは自分の定義を 1 回だけ公開し、最初のツールの定義は
      // 後の呼び出しでも引き続き使われる。
      await outcomes.admit({
        ...admission('call-c'),
        toolName: 'write_file',
        params: { file_path: '/workspace/c.txt', content: 'c' },
        toolDefinition: { name: 'write_file', parametersJsonSchema: {} },
      });
      await outcomes.admit(admission('call-d'));
      const afterRefs = events(session, 'tool.intent').map(
        (intent) =>
          (intent.payload['toolDefinitionRef'] as { resourceId: string })
            .resourceId,
      );
      expect(new Set(afterRefs).size).toBe(2);
      expect(afterRefs[3]).toBe(refs[0]);

      const checkpoint = (await checkpointOf(session))!;
      expect(checkpoint.tools?.batchId).toBe('batch-call-a');
      expect(
        checkpoint.tools?.items.map((item) => item.executionCallId),
      ).toEqual(['call-a', 'call-b', 'call-c', 'call-d']);
      expect(
        checkpoint.runtime?.bindings.map((binding) => binding.state),
      ).toEqual(['dispatch', 'dispatch', 'dispatch', 'dispatch']);
    } finally {
      await session.close();
    }
  });

  // 【補足】settle で結果リソースと tool.receipt が記録され、チェックポイントが results_ready（項目は settled・未消費）になり、
  // finalizeBatch で turn_settled（項目は消費済み）になることを検証する。
  it('settles a call with its outcome, receipt and checkpoint item', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    const { session } = await openSession(root, 'session-settle');
    try {
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      await outcomes.admit(admission('call-a'));
      const outcomeRef = await outcomes.settle({
        functionCallId: 'call-a',
        executionStatus: 'success',
        payload: { executionStatus: 'success', responseParts: [] },
      });

      const stored = JSON.parse(
        (await session.resources.read(outcomeRef)).toString(),
      ) as Record<string, unknown>;
      expect(stored).toMatchObject({
        version: 1,
        identity: { sessionId: 'session-settle', executionCallId: 'call-a' },
        executionStatus: 'success',
        result: { executionStatus: 'success', responseParts: [] },
      });

      const receipts = events(session, 'tool.receipt');
      expect(receipts).toHaveLength(1);
      expect(receipts[0]!.payload).toMatchObject({
        executionCallId: 'call-a',
        resultRef: outcomeRef,
        resources: [outcomeRef],
        historyRevision: receipts[0]!.sequence,
      });

      const checkpoint = (await checkpointOf(session))!;
      expect(checkpoint.continuation.phase).toBe('results_ready');
      expect(checkpoint.tools?.items[0]).toMatchObject({
        executionCallId: 'call-a',
        state: 'settled',
        outcomeRef,
        consumed: false,
      });

      await outcomes.finalizeBatch();
      const closed = (await checkpointOf(session))!;
      expect(closed.continuation.phase).toBe('turn_settled');
      expect(closed.tools?.items[0]).toMatchObject({ consumed: true });
    } finally {
      await session.close();
    }
  });

  // 【補足】ワーカーが拒否した呼び出しも not_started として同じ形式（受領記録 + 結果リソース）で確定されることを検証する。
  it('settles a refused call as not started, with the same evidence', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    const { session } = await openSession(root, 'session-not-started');
    try {
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      await outcomes.admit(admission('call-a'));
      await outcomes.settle({
        functionCallId: 'call-a',
        executionStatus: 'not_started',
        payload: {
          executionStatus: 'not_started',
          responseParts: [],
          error: { message: 'The Runtime worker refused the tool call.' },
        },
      });
      const receipts = events(session, 'tool.receipt');
      expect(receipts).toHaveLength(1);
      const checkpoint = (await checkpointOf(session))!;
      expect(checkpoint.continuation.phase).toBe('results_ready');
      const stored = JSON.parse(
        (
          await session.resources.read(
            receipts[0]!.payload['toolOutcomeRef'] as never,
          )
        ).toString(),
      ) as Record<string, unknown>;
      expect(stored['executionStatus']).toBe('not_started');
    } finally {
      await session.close();
    }
  });

  // 【補足】チェックポイントを書かない旧形式（M5a 時代）のログでも、admit から新たにチェックポイント記録を始められることを検証する。
  it('starts Runtime evidence on a log that recorded without checkpoints', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    const { session } = await openSession(root, 'session-legacy');
    try {
      // A M5a-era record: the model ran, and no checkpoint was ever written.
      // M5a 時代のレコード: モデルは実行されたが、チェックポイントは一度も書かれていない。
      const attempt = await session.resources.publish(
        'managed-model-attempt',
        Buffer.from('{}'),
      );
      await session.authority.appendExecutionEvent(
        {
          operation: 'recordModelAttempt',
          commandId: 'attempt-1',
          sessionKey: session.authority.sessionHeader.sessionKey,
          contentDigest: attempt.digest,
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'attempt-1',
          sessionKey: session.authority.sessionHeader.sessionKey,
          kind: 'model.attempt',
          occurredAt: 1,
          subject: {
            type: 'activation',
            scopeId: session.activation.activationId,
            activationId: session.activation.activationId,
            epoch: session.activation.epoch,
          },
          payload: {
            attemptId: 'attempt-1',
            routeRef: attempt,
            inputCheckpointRef: null,
            state: 'output_committed',
            usageRef: null,
          },
        }),
        { class: 'harness', activation: session.activation },
      );
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      await outcomes.admit(admission('call-a'));
      const checkpoint = (await checkpointOf(session))!;
      expect(checkpoint.continuation.phase).toBe('await_runtime');
      expect(checkpoint.tools?.items[0]?.executionCallId).toBe('call-a');
    } finally {
      await session.close();
    }
  });

  // 【補足】並行して admit しても、順序番号が重複せず 1 つのバッチにまとまることを検証する（内部で直列化されている）。
  it('admits concurrent calls with distinct ordinals in one batch', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    const { session } = await openSession(root, 'session-concurrent');
    try {
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      await Promise.all([
        outcomes.admit(admission('call-a')),
        outcomes.admit(admission('call-b')),
      ]);
      const intents = events(session, 'tool.intent');
      expect(intents).toHaveLength(2);
      expect(intents.map((intent) => intent.payload['ordinal']).sort()).toEqual(
        [0, 1],
      );
      expect(
        new Set(intents.map((intent) => intent.payload['batchId'])).size,
      ).toBe(1);
      const checkpoint = (await checkpointOf(session))!;
      expect(checkpoint.tools?.items).toHaveLength(2);
      expect(checkpoint.runtime?.bindings).toHaveLength(2);
    } finally {
      await session.close();
    }
  });

  // 【補足】同じ呼び出し ID の再 admit は冪等で、イベントもチェックポイント項目も増えないことを検証する。
  it('re-admits a call idempotently for the same call id', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    const { session } = await openSession(root, 'session-idempotent');
    try {
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      await outcomes.admit(admission('call-a'));
      await outcomes.admit(admission('call-a'));
      expect(events(session, 'tool.intent')).toHaveLength(1);
      const checkpoint = (await checkpointOf(session))!;
      expect(checkpoint.tools?.items).toHaveLength(1);
      expect(checkpoint.runtime?.bindings).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  // 【補足】チェックポイントが無いログではブロック理由を返さず、finalizeBatch も何もしないことを検証する。
  it('answers nothing for a log without checkpoints', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    const { session } = await openSession(root, 'session-empty');
    try {
      await expect(
        unresolvedRuntimeWorkReason(session.authority),
      ).resolves.toBeUndefined();
      // A batch that only ever refused never wrote a checkpoint, and closing
      // it is a no-op rather than a blocked-authorization failure.
      //
      // 日本語
      // 拒否しかしなかったバッチはチェックポイントを書いていないので、それを閉じる処理は
      // 実行許可がブロックされたことによる失敗ではなく、何もしない（no-op）になる。
      await expect(
        new LocalManagedRuntimeOutcomes(session).finalizeBatch(),
      ).resolves.toBeUndefined();
    } finally {
      await session.close();
    }
  });

  // 【補足】引数が上限（256 KiB）を超えるなど受け入れられない呼び出しは、何も記録せずに拒否されることを検証する。
  it('refuses an inadmissible call without recording anything about the call', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    const { session } = await openSession(root, 'session-oversized');
    try {
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      const oversized = 'x'.repeat(256 * 1024 + 8);
      await expect(
        outcomes.admit(
          admission('call-a', {
            file_path: '/workspace/a.txt',
            content: oversized,
          }),
        ),
      ).rejects.toThrow();
      expect(events(session, 'tool.intent')).toHaveLength(0);
      const checkpoint = (await checkpointOf(session))!;
      expect(checkpoint.tools).toBeNull();
    } finally {
      await session.close();
    }
  });
});

describe('admission failure recovery', () => {
  // 【補足】一時的な失敗で実行ルート（managed-execution-route）の公開が失敗した場合、その呼び出しは失敗するが、
  // 次の admit でルートの公開が再試行され、以後は公開済みルートが使い回されることを検証する。
  // 失敗した call-a の tool.intent は記録されているが、チェックポイント項目には含まれない。
  it('retries the route publish that a transient failure rejected', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    const { session } = await openSession(root, 'session-routefail');
    try {
      const original = session.resources.publish.bind(session.resources);
      let failed = 0;
      vi.spyOn(session.resources, 'publish').mockImplementation(
        async (kind: string, bytes: Buffer) => {
          if (kind === 'managed-execution-route' && failed === 0) {
            failed += 1;
            throw new Error('disk pressure');
          }
          return original(kind, bytes);
        },
      );
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      await expect(outcomes.admit(admission('call-a'))).rejects.toThrow(
        'disk pressure',
      );
      expect(events(session, 'tool.intent')).toHaveLength(1);

      await outcomes.admit(admission('call-b'));
      expect(failed).toBe(1);
      expect(events(session, 'tool.intent')).toHaveLength(2);
      await outcomes.admit(admission('call-c'));
      const routePublishes = vi
        .mocked(session.resources.publish)
        .mock.calls.filter((call) => call[0] === 'managed-execution-route');
      expect(routePublishes).toHaveLength(2);
      const checkpoint = (await checkpointOf(session))!;
      expect(
        checkpoint.tools?.items.map((item) => item.executionCallId),
      ).toEqual(['call-b', 'call-c']);
    } finally {
      await session.close();
    }
  });
});

describe('restored runtime block', () => {
  // 【補足】受領記録はコミットされたがチェックポイントの確定前にクラッシュした呼び出しを、再オープン後の
  // recoverCommittedReceipts() が確定させ、欠けた tool_result レコードを記録することを検証する。
  // 内部の harness.resolveAwaitRuntime を差し替えて、1 回目だけ失敗させることでクラッシュを再現している
  // （`as unknown as {...}` は private メンバーに触るための二段キャスト）。
  it('settles a settled-but-unsettled crash victim and re-records its result', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    {
      const { session, seal } = await openSession(root, 'session-recovering');
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      const harness = (
        outcomes as unknown as {
          harness: {
            resolveAwaitRuntime: (id: string, ref: never) => Promise<unknown>;
          };
        }
      ).harness;
      let sabotaged = false;
      const settling = harness.resolveAwaitRuntime.bind(harness);
      harness.resolveAwaitRuntime = async (id, ref) => {
        if (!sabotaged) {
          sabotaged = true;
          throw new Error('crashed between the receipt and the settlement');
        }
        return settling(id, ref);
      };
      await outcomes.admit(admission('call-a'));
      // The durable outcome and receipt land; the checkpoint settlement
      // crashes where the process died between the two commits.
      //
      // 日本語
      // 永続的な結果（outcome）と受領記録（receipt）はコミットされるが、チェックポイントの確定は
      // 2 つのコミットの間でプロセスが落ちたのと同じ位置でクラッシュする。
      await expect(
        outcomes.settle({
          functionCallId: 'call-a',
          executionStatus: 'success',
          payload: {
            executionStatus: 'success',
            responseParts: [{ type: 'text', text: 'the answer' }],
          },
        }),
      ).rejects.toThrow('crashed between');
      expect(events(session, 'tool.receipt')).toHaveLength(1);
      const crashed = (await checkpointOf(session))!;
      expect(crashed.continuation.phase).toBe('await_runtime');
      await seal();
    }

    const { session: restored } = await openSession(root, 'session-recovering');
    try {
      await expect(
        unresolvedRuntimeWorkReason(restored.authority),
      ).resolves.toContain('never settled');

      // The receipts prove the calls, so the restore settles them and the
      // outcome becomes the missing tool_result record.
      //
      // 日本語
      // 受領記録が呼び出しの存在を証明するので、復元処理はそれを確定させ、
      // 結果は欠けていた tool_result レコードになる。
      await new LocalManagedRuntimeOutcomes(
        restored,
      ).recoverCommittedReceipts();
      const checkpoint = (await checkpointOf(restored))!;
      expect(checkpoint.continuation.phase).toBe('results_ready');
      const resultsRecorded = events(restored, 'message.committed').filter(
        (event) => event.payload['role'] === 'tool_result',
      );
      expect(resultsRecorded).toHaveLength(1);
      const body = await restored.resources.read(
        resultsRecorded[0]!.payload['contentRef'] as never,
      );
      expect(body.toString()).toContain('call-a');
      expect(body.toString()).toContain('the answer');
      await expect(
        unresolvedRuntimeWorkReason(restored.authority),
      ).resolves.toBeUndefined();
    } finally {
      await restored.close();
    }
  });

  // 【補足】チェックポイントは確定済みだが tool_result レコードの書き込み前にプロセスが落ちた場合、
  // 復元時にその結果が通常時と同じ形（functionResponse、親 UUID の連鎖、git ブランチ注記）で再記録されることを検証する。
  it('re-records a settled result whose record died with the process', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    {
      const { session, seal } = await openSession(root, 'session-unrecorded');
      // A record the turn committed before the crash: the recovered result
      // must continue this chain, not open a fresh root that truncates it.
      //
      // 日本語
      // クラッシュ前にターンがコミットしたレコード: 復元された結果はこの連鎖を引き継がねばならず、
      // 新しいルートを作って連鎖を途切れさせてはならない。
      await session.sink.write({
        ...session.authority.recordEnvelope,
        uuid: 'user-before-crash',
        parentUuid: null,
        sessionId: session.authority.sessionHeader.sessionKey.sessionId,
        timestamp: new Date().toISOString(),
        type: 'user',
        message: { role: 'user', parts: [{ text: 'before the crash' }] },
      } as never);
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      await outcomes.admit(admission('call-a'));
      await outcomes.settle({
        functionCallId: 'call-a',
        executionStatus: 'success',
        payload: {
          executionStatus: 'success',
          responseParts: [{ type: 'text', text: 'settled but unrecorded' }],
        },
      });
      // Every checkpoint commit landed; the recorder's tool_result record
      // never did — the process died between the resolve and the write.
      //
      // 日本語
      // チェックポイントのコミットはすべて成功したが、レコーダーの tool_result レコードは
      // 書かれなかった — resolve と書き込みの間でプロセスが落ちた。
      await seal();
    }

    const { session: restored } = await openSession(root, 'session-unrecorded');
    try {
      vi.mocked(gitUtils.getCachedGitBranch).mockClear();
      vi.mocked(gitUtils.getCachedGitBranch).mockReturnValueOnce('test-branch');
      // Nothing is pending, yet the restore repair still runs: the settled
      // outcome becomes the tool_result the session history needs.
      //
      // 日本語
      // 保留中のものは無いが、復元時の修復は依然として実行される: 確定済みの結果が
      // セッション履歴に必要な tool_result になる。
      await new LocalManagedRuntimeOutcomes(
        restored,
      ).recoverCommittedReceipts();
      const resultsRecorded = events(restored, 'message.committed').filter(
        (event) => event.payload['role'] === 'tool_result',
      );
      expect(resultsRecorded).toHaveLength(1);
      const body = await restored.resources.read(
        resultsRecorded[0]!.payload['contentRef'] as never,
      );
      expect(body.toString()).toContain('call-a');
      expect(body.toString()).toContain('settled but unrecorded');
      // The record the restore commits reads like the live one: the model's
      // functionResponse id space, on the chain the pre-crash records built.
      //
      // 日本語
      // 復元がコミットするレコードは通常実行時のものと同じに見える: モデルの functionResponse の
      // ID 空間を使い、クラッシュ前のレコードが作った連鎖の上に乗る。
      const record = JSON.parse(body.toString()) as {
        provenance?: string;
        parentUuid?: string | null;
        gitBranch?: string;
        message?: { role?: string; parts?: Array<Record<string, unknown>> };
        toolCallResult?: { callId?: string; status?: string };
      };
      expect(record.provenance).toBe('tool_result');
      expect(record.parentUuid).toBe('user-before-crash');
      // The branch annotation is read through the cached lookup, for the
      // session's recorded cwd, only because a record was actually written.
      //
      // 日本語
      // ブランチ注記はキャッシュ付きの参照で、セッションに記録された cwd について読まれる。
      // それは実際にレコードが書かれたときだけである。
      expect(record.gitBranch).toBe('test-branch');
      expect(gitUtils.getCachedGitBranch).toHaveBeenCalledWith(root);
      expect(record.message?.parts?.[0]?.['functionResponse']).toMatchObject({
        id: 'call-a',
        name: 'read_file',
        response: { output: 'settled but unrecorded' },
      });
      expect(record.toolCallResult).toMatchObject({
        callId: 'call-a',
        status: 'success',
      });
      // The projection keeps the pre-crash record and appends the recovered
      // result in order — nothing is re-rooted.
      //
      // 日本語
      // 投影（projection）はクラッシュ前のレコードを保持し、復元した結果を順番どおり後ろに足す
      // — 何もルートが付け替えられない。
      const projected = await restored.sink.project();
      expect(projected.map((entry) => entry.uuid)).toEqual([
        'user-before-crash',
        'recovered-tool-result:call-a',
      ]);
      const checkpoint = (await checkpointOf(restored))!;
      expect(checkpoint.continuation.phase).toBe('results_ready');
      await expect(
        unresolvedRuntimeWorkReason(restored.authority),
      ).resolves.toBeUndefined();
    } finally {
      await restored.close();
    }
  });

  // 【補足】結果のパートに null が含まれていても復元が失敗せず、不正なパートを捨てて tool_result を再記録することを検証する。
  it('re-records a settled result whose payload carries a part that is not an object', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    {
      const { session, seal } = await openSession(root, 'session-null-part');
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      await outcomes.admit(admission('call-a'));
      // A worker may settle a payload whose parts hold a null: the live
      // result path reports it as an ordinary tool error, but only after the
      // settlement landed, so the durable body keeps the part.
      //
      // 日本語
      // ワーカーは parts に null を含むペイロードで確定させることがある: 通常実行の結果経路は
      // それを普通のツールエラーとして報告するが、それは確定がコミットされた後なので、
      // 永続化された本文にはそのパートが残る。
      await outcomes.settle({
        functionCallId: 'call-a',
        executionStatus: 'success',
        payload: { executionStatus: 'success', responseParts: [null] },
      });
      await seal();
    }

    const { session: restored } = await openSession(root, 'session-null-part');
    try {
      vi.mocked(gitUtils.getCachedGitBranch).mockClear();
      // The restore reads what the log holds rather than throwing the open
      // away: the part that is not an object is dropped, and the call still
      // gets the record its functionCall pairs with.
      //
      // 日本語
      // 復元はオープン自体を捨てる（例外にする）のではなく、ログにあるものを読む:
      // オブジェクトでないパートは捨てられ、呼び出しには functionCall と対になるレコードが用意される。
      await expect(
        new LocalManagedRuntimeOutcomes(restored).recoverCommittedReceipts(),
      ).resolves.toBeUndefined();
      const resultsRecorded = events(restored, 'message.committed').filter(
        (event) => event.payload['role'] === 'tool_result',
      );
      expect(resultsRecorded).toHaveLength(1);
      const body = await restored.resources.read(
        resultsRecorded[0]!.payload['contentRef'] as never,
      );
      const record = JSON.parse(body.toString()) as {
        toolCallResult?: { callId?: string; status?: string };
      };
      expect(record.toolCallResult).toMatchObject({
        callId: 'call-a',
        status: 'success',
      });
      // The write read the branch once — the annotation every record carries.
      // 書き込みはブランチを 1 回読んだ — すべてのレコードが持つ注記のため。
      expect(gitUtils.getCachedGitBranch).toHaveBeenCalled();
      await expect(
        unresolvedRuntimeWorkReason(restored.authority),
      ).resolves.toBeUndefined();
    } finally {
      await restored.close();
    }
  });

  // 【補足】別のレコードの本文が call-a の ID を引用しているだけの場合に、それを call-a の記録済み結果と誤認せず、
  // call-a 自身の結果を自分の outcomeRef から再記録することを検証する（文字列検索ではなく構造で判定する必要がある）。
  it("re-records a call whose id only another record's text quotes", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    {
      const { session, seal } = await openSession(root, 'session-quoted-id');
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      await outcomes.admit(admission('call-a'));
      await outcomes.admit(admission('call-b'));
      await outcomes.settle({
        functionCallId: 'call-a',
        executionStatus: 'success',
        payload: {
          executionStatus: 'success',
          responseParts: [{ type: 'text', text: 'answer a' }],
        },
      });
      await outcomes.settle({
        functionCallId: 'call-b',
        executionStatus: 'success',
        payload: {
          executionStatus: 'success',
          responseParts: [{ type: 'text', text: 'answer b' }],
        },
      });
      // The recorder wrote call-b's result — whose text quotes call-a's id —
      // and died before call-a's. A substring search over serialized bodies
      // would mistake the quote for call-a's record.
      //
      // 日本語
      // レコーダーは call-b の結果（そのテキストが call-a の ID を引用している）を書いた後、
      // call-a の結果を書く前に落ちた。シリアライズ済み本文に対する部分文字列検索だと、
      // その引用を call-a のレコードと取り違えてしまう。
      await session.sink.write({
        ...session.authority.recordEnvelope,
        uuid: 'recorded-result:call-b',
        parentUuid: null,
        sessionId: session.authority.sessionHeader.sessionKey.sessionId,
        timestamp: new Date().toISOString(),
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-b',
                name: 'read_file',
                response: { output: 'called call-a' },
              },
            },
          ],
        },
        toolCallResult: {
          callId: 'call-b',
          status: 'success',
          responseParts: [{ text: 'called call-a' }],
        },
      } as never);
      await seal();
    }

    const { session: restored } = await openSession(root, 'session-quoted-id');
    try {
      await new LocalManagedRuntimeOutcomes(
        restored,
      ).recoverCommittedReceipts();
      const resultsRecorded = events(restored, 'message.committed').filter(
        (event) => event.payload['role'] === 'tool_result',
      );
      expect(resultsRecorded).toHaveLength(2);
      const bodies = await Promise.all(
        resultsRecorded.map(
          async (event) =>
            JSON.parse(
              (
                await restored.resources.read(
                  event.payload['contentRef'] as never,
                )
              ).toString(),
            ) as {
              uuid?: string;
              message?: { parts?: Array<Record<string, unknown>> };
              toolCallResult?: { callId?: string };
            },
        ),
      );
      // call-a's answer is its own recovered record — the quote in call-b's
      // text did not stand in for it — and call-b's record stands alone.
      //
      // 日本語
      // call-a の回答は自分自身の復元レコードである — call-b のテキスト中の引用が
      // その代わりになったわけではない — そして call-b のレコードは独立して存在する。
      expect(
        bodies.filter((record) => record.toolCallResult?.callId === 'call-a'),
      ).toHaveLength(1);
      expect(
        bodies.filter((record) => record.toolCallResult?.callId === 'call-b'),
      ).toHaveLength(1);
      // And its payload is its own outcome's: the recovery read the item's
      // own outcomeRef, not whichever settled outcome came last.
      //
      // 日本語
      // そしてそのペイロードは自分の outcome のものである: 復元は最後に確定した outcome ではなく、
      // その項目自身の outcomeRef を読んだ。
      const recovered = bodies.find(
        (record) => record.toolCallResult?.callId === 'call-a',
      );
      expect(
        recovered?.message?.parts?.[0]?.['functionResponse'],
      ).toMatchObject({
        id: 'call-a',
        response: { output: 'answer a' },
      });
    } finally {
      await restored.close();
    }
  });

  // 【補足】記録されていない結果が 2 件あっても 1 回の復元で両方を、それぞれ自分の outcome から再記録し、
  // チェックポイントの順序で親子関係（parentUuid）を連鎖させることを検証する。
  it('re-records two settled results in one restore, each from its own outcome', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    {
      const { session, seal } = await openSession(root, 'session-two-lost');
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      await outcomes.admit(admission('call-a'));
      await outcomes.admit(admission('call-b'));
      await outcomes.settle({
        functionCallId: 'call-a',
        executionStatus: 'success',
        payload: {
          executionStatus: 'success',
          responseParts: [{ type: 'text', text: 'answer a' }],
        },
      });
      await outcomes.settle({
        functionCallId: 'call-b',
        executionStatus: 'success',
        payload: {
          executionStatus: 'success',
          responseParts: [{ type: 'text', text: 'answer b' }],
        },
      });
      // The process died before either record: both recover in one restore.
      // どちらのレコードも書かれる前にプロセスが落ちた: 1 回の復元で両方が回復する。
      await seal();
    }

    const { session: restored } = await openSession(root, 'session-two-lost');
    try {
      await new LocalManagedRuntimeOutcomes(
        restored,
      ).recoverCommittedReceipts();
      const resultsRecorded = events(restored, 'message.committed').filter(
        (event) => event.payload['role'] === 'tool_result',
      );
      expect(resultsRecorded).toHaveLength(2);
      const records = await Promise.all(
        resultsRecorded.map(
          async (event) =>
            JSON.parse(
              (
                await restored.resources.read(
                  event.payload['contentRef'] as never,
                )
              ).toString(),
            ) as {
              uuid?: string;
              parentUuid?: string | null;
              message?: { parts?: Array<Record<string, unknown>> };
              toolCallResult?: { callId?: string };
            },
        ),
      );
      const byCall = new Map(
        records.map((record) => [record.toolCallResult?.callId, record]),
      );
      // Each record carries its own call's answer...
      // 各レコードはそれぞれ自分の呼び出しの回答を持つ…
      expect(
        byCall.get('call-a')?.message?.parts?.[0]?.['functionResponse'],
      ).toMatchObject({ id: 'call-a', response: { output: 'answer a' } });
      expect(
        byCall.get('call-b')?.message?.parts?.[0]?.['functionResponse'],
      ).toMatchObject({ id: 'call-b', response: { output: 'answer b' } });
      // ...and the two chain in the checkpoint's order: the second recovered
      // record follows the first rather than opening a fresh root.
      //
      // 日本語
      // …そして 2 つはチェックポイントの順序で連鎖する: 2 つ目の復元レコードは
      // 新しいルートを作らず、1 つ目の後に続く。
      expect(byCall.get('call-a')!.parentUuid).toBeNull();
      expect(byCall.get('call-b')!.parentUuid).toBe(
        'recovered-tool-result:call-a',
      );
    } finally {
      await restored.close();
    }
  });

  it.each(['live', 'sealed'] as const)(
    // 【補足】結果リソースのファイルが破損（空ファイル化）した場合の扱いを検証する:
    // - sealed: 再オープン時のリソース検証で 'bytes on disk' エラーとなり、トランスクリプトは変更されない
    // - live: 復元は失敗せず、'cannot be read' のエラー結果として tool_result を記録する
    //   （functionCall に対応する結果が無いとプロバイダーが次のリクエストを拒否してしまうため）
    'handles a corrupted outcome in a %s Session',
    async (state) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
      roots.add(root);
      const sessionId = 'session-lost-outcome';
      const { session: restored, seal } = await openSession(root, sessionId);
      {
        const session = restored;
        const outcomes = new LocalManagedRuntimeOutcomes(session);
        await outcomes.admit(admission('call-a'));
        await outcomes.settle({
          functionCallId: 'call-a',
          executionStatus: 'success',
          payload: {
            executionStatus: 'success',
            responseParts: [{ type: 'text', text: 'the answer' }],
          },
        });
        if (state === 'sealed') await seal();
        // The recorded outcome is corrupted, either during execution or after seal.
        // 記録された outcome が、実行中または封印後に破損する。
        const outcomesDir = path.join(
          root,
          'runtime',
          'resources',
          sessionId,
          'managed-tool-outcome',
        );
        let blanked = 0;
        for (const file of await fs.readdir(outcomesDir)) {
          if (file.startsWith('.')) continue;
          await fs.writeFile(path.join(outcomesDir, file), Buffer.alloc(0));
          blanked += 1;
        }
        expect(blanked).toBeGreaterThan(0);
      }

      if (state === 'sealed') {
        const transcript = path.join(
          root,
          'runtime',
          'chats',
          `${sessionId}.jsonl`,
        );
        const before = await fs.readFile(transcript);
        await expect(openSession(root, sessionId)).rejects.toThrow(
          /bytes on disk/,
        );
        expect(await fs.readFile(transcript)).toEqual(before);
        return;
      }
      try {
        // The record the model's history needs exists either way: without it
        // the assistant's functionCall pairs with nothing, and the provider
        // rejects the next request as malformed with no gate left to say why.
        //
        // 日本語
        // モデルの履歴に必要なレコードはどちらにせよ存在する: それが無いとアシスタントの functionCall が
        // 何とも対にならず、プロバイダーは次のリクエストを不正な形式として拒否し、
        // その理由を説明できるゲートも残らない。
        await expect(
          new LocalManagedRuntimeOutcomes(restored).recoverCommittedReceipts(),
        ).resolves.toBeUndefined();
        const resultsRecorded = events(restored, 'message.committed').filter(
          (event) => event.payload['role'] === 'tool_result',
        );
        expect(resultsRecorded).toHaveLength(1);
        const body = await restored.resources.read(
          resultsRecorded[0]!.payload['contentRef'] as never,
        );
        const record = JSON.parse(body.toString()) as {
          message?: { parts?: Array<Record<string, unknown>> };
          toolCallResult?: {
            callId?: string;
            status?: string;
            error?: unknown;
          };
        };
        expect(record.message?.parts?.[0]?.['functionResponse']).toMatchObject({
          id: 'call-a',
          name: 'read_file',
          response: { error: expect.stringContaining('cannot be read') },
        });
        expect(record.toolCallResult?.callId).toBe('call-a');
        expect(record.toolCallResult?.status).toBe('error');
        expect(record.toolCallResult?.error).toBeDefined();
      } finally {
        await restored.close();
      }
    },
  );

  // 【補足】キャンセルされた呼び出しの結果を復元すると、通常実行時と同じキャンセルのエラーメッセージを持つ
  // tool_result（status は cancelled）として記録されることを検証する。
  it('recovers a cancelled outcome with the cancellation the live path reports', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    {
      const { session, seal } = await openSession(root, 'session-cancelled');
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      await outcomes.admit(admission('call-a'));
      // The cancel branch's durable payload: settled, with no error field.
      // キャンセル分岐の永続ペイロード: 確定済みで、error フィールドは無い。
      await outcomes.settle({
        functionCallId: 'call-a',
        executionStatus: 'cancelled',
        payload: { executionStatus: 'cancelled', responseParts: [] },
      });
      await seal();
    }

    const { session: restored } = await openSession(root, 'session-cancelled');
    try {
      await new LocalManagedRuntimeOutcomes(
        restored,
      ).recoverCommittedReceipts();
      const resultsRecorded = events(restored, 'message.committed').filter(
        (event) => event.payload['role'] === 'tool_result',
      );
      expect(resultsRecorded).toHaveLength(1);
      const body = await restored.resources.read(
        resultsRecorded[0]!.payload['contentRef'] as never,
      );
      const record = JSON.parse(body.toString()) as {
        message?: { parts?: Array<Record<string, unknown>> };
        toolCallResult?: {
          callId?: string;
          status?: string;
          error?: unknown;
        };
      };
      // What the model reads matches the live cancellation: an error part
      // with the cancellation message, not an empty answer.
      //
      // 日本語
      // モデルが読む内容は通常実行時のキャンセルと一致する: 空の回答ではなく、
      // キャンセルメッセージ付きのエラーパートになる。
      expect(record.message?.parts?.[0]?.['functionResponse']).toMatchObject({
        id: 'call-a',
        name: 'read_file',
        response: { error: 'The tool call was cancelled.' },
      });
      // And the UI-facing half keeps the call failed, never completed.
      // そして UI 向けの部分では、呼び出しは失敗のまま扱われ、完了にはならない。
      expect(record.toolCallResult?.status).toBe('cancelled');
      expect(record.toolCallResult?.error).toBeDefined();
    } finally {
      await restored.close();
    }
  });

  // 【補足】実行されなかった（not_started）呼び出しの結果は、'did not run' の理由付きエラーとして再記録されることを検証する。
  it('recovers a not-started outcome with the did-not-run evidence', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    {
      const { session, seal } = await openSession(root, 'session-refused');
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      await outcomes.admit(admission('call-a'));
      await outcomes.settle({
        functionCallId: 'call-a',
        executionStatus: 'not_started',
        payload: {
          executionStatus: 'not_started',
          responseParts: [],
          error: { message: 'The Runtime worker refused the tool call.' },
        },
      });
      await seal();
    }

    const { session: restored } = await openSession(root, 'session-refused');
    try {
      await new LocalManagedRuntimeOutcomes(
        restored,
      ).recoverCommittedReceipts();
      const resultsRecorded = events(restored, 'message.committed').filter(
        (event) => event.payload['role'] === 'tool_result',
      );
      expect(resultsRecorded).toHaveLength(1);
      const body = await restored.resources.read(
        resultsRecorded[0]!.payload['contentRef'] as never,
      );
      const record = JSON.parse(body.toString()) as {
        message?: { parts?: Array<Record<string, unknown>> };
        toolCallResult?: {
          callId?: string;
          status?: string;
          error?: unknown;
        };
      };
      expect(record.message?.parts?.[0]?.['functionResponse']).toMatchObject({
        id: 'call-a',
        name: 'read_file',
        response: {
          error:
            'The tool call did not run: The Runtime worker refused the tool call.',
        },
      });
      expect(record.toolCallResult?.status).toBe('error');
      expect(record.toolCallResult?.error).toBeDefined();
    } finally {
      await restored.close();
    }
  });

  // 【補足】ディスパッチしたまま確定しなかった呼び出しがある場合、再オープン後に 'never settled' をブロック理由として返し、
  // 修復処理は（再記録するものが無いので）記録済みメッセージ本文を一切読まないことを検証する。
  it('answers for a log whose dispatch never settled, across a reopen', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    {
      const { session, seal } = await openSession(root, 'session-unsettled');
      // A recorded result from an earlier call: a repair that scans recorded
      // bodies before checking whether anything settled would read it even
      // though there is nothing to re-record.
      //
      // 日本語
      // 以前の呼び出しの記録済み結果: 何か確定したかを確認する前に記録済み本文を走査する修復処理だと、
      // 再記録するものが無いにもかかわらずそれを読んでしまう。
      await session.sink.write({
        ...session.authority.recordEnvelope,
        uuid: 'recorded-result:call-z',
        parentUuid: null,
        sessionId: session.authority.sessionHeader.sessionKey.sessionId,
        timestamp: new Date().toISOString(),
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-z',
                name: 'read_file',
                response: { output: 'already recorded' },
              },
            },
          ],
        },
        toolCallResult: {
          callId: 'call-z',
          status: 'success',
          responseParts: [{ text: 'already recorded' }],
        },
      } as never);
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      await outcomes.admit(admission('call-a'));
      await seal();
    }

    const { session: restored } = await openSession(root, 'session-unsettled');
    try {
      const messageReads: unknown[] = [];
      const reading = restored.resources.read.bind(restored.resources);
      vi.spyOn(restored.resources, 'read').mockImplementation((ref) => {
        if (ref.kind === 'managed-message') messageReads.push(ref);
        return reading(ref);
      });
      // Nothing settled, so nothing can be re-recorded: the repair must not
      // read a recorded body to learn that.
      //
      // 日本語
      // 何も確定していないので何も再記録できない: 修復処理はそれを知るために
      // 記録済み本文を読んではならない。
      await new LocalManagedRuntimeOutcomes(
        restored,
      ).recoverCommittedReceipts();
      expect(messageReads).toEqual([]);
      await expect(
        unresolvedRuntimeWorkReason(restored.authority),
      ).resolves.toContain('never settled');
    } finally {
      await restored.close();
    }
  });

  // 【補足】同じプロンプトの次の呼び出しが admit されても、実行中ターンの results_ready を途中で閉じず（turn_settled にしない）、
  // 確定済みの call-a と実行中の call-b が同じバッチに並ぶことを検証する。
  it('lets the same turn close its own results at the batch end, never mid-round', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    const { session } = await openSession(root, 'session-live-turn');
    try {
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      await outcomes.admit(admission('call-a'));
      await outcomes.settle({
        functionCallId: 'call-a',
        executionStatus: 'success',
        payload: { executionStatus: 'success', responseParts: [] },
      });
      // The same prompt's next call joins the open batch: the live turn's
      // own results_ready must not be closed by another admission — its
      // close is the batch end, after the recorder's records are flushed,
      // so a sealed log never claims the model saw results it did not.
      //
      // 日本語
      // 同じプロンプトの次の呼び出しは開いているバッチに加わる: 実行中ターン自身の results_ready を
      // 別の admit が閉じてはならない — それを閉じるのはバッチの終わりであり、レコーダーのレコードが
      // 書き出された後である。そうすれば封印されたログが、モデルが見ていない結果を見たと主張することはない。
      await outcomes.admit(admission('call-b'));
      const checkpoint = (await checkpointOf(session))!;
      expect(checkpoint.continuation.phase).toBe('await_runtime');
      const items = checkpoint.tools?.items ?? [];
      expect(items).toMatchObject([
        { executionCallId: 'call-a', state: 'settled', consumed: false },
        { executionCallId: 'call-b', state: 'in_progress', consumed: false },
      ]);
      const phases: string[] = [];
      for (const event of events(session, 'checkpoint.committed')) {
        phases.push(
          parseHarnessCheckpointV1(
            await session.resources.read(event.payload['stateRef'] as never),
          ).continuation.phase,
        );
      }
      expect(phases).not.toContain('turn_settled');
    } finally {
      await session.close();
    }
  });

  // 【補足】results_ready のまま封印されたログはブロック理由を返さず、次のプロンプトの admit で残った継続状態が閉じられ、
  // 新しいバッチ・試行（attempt:prompt-b）が始まることを検証する。
  it('answers nothing for a log at results_ready across a reopen', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    {
      const { session, seal } = await openSession(
        root,
        'session-results-ready',
      );
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      await outcomes.admit(admission('call-a'));
      await outcomes.settle({
        functionCallId: 'call-a',
        executionStatus: 'success',
        payload: { executionStatus: 'success', responseParts: [] },
      });
      // Closed between the commit and the batch's consumption.
      // コミットとバッチの消費の間でクローズされた。
      await seal();
    }

    const { session: restored } = await openSession(
      root,
      'session-results-ready',
    );
    try {
      await expect(
        unresolvedRuntimeWorkReason(restored.authority),
      ).resolves.toBeUndefined();
      // The leftover continuation closes at the next admission: the turn is
      // not replayed, and the new prompt's batch is its own.
      //
      // 日本語
      // 残っていた継続状態は次の admit で閉じられる: ターンは再実行されず、
      // 新しいプロンプトのバッチは独立したものになる。
      const outcomes = new LocalManagedRuntimeOutcomes(restored);
      await outcomes.admit(admission('call-b', {}, 'prompt-b'));
      const intents = events(restored, 'tool.intent');
      expect(intents).toHaveLength(2);
      expect(intents[1]!.payload).toMatchObject({
        batchId: 'batch-call-b',
        ordinal: 0,
      });
      const checkpoint = (await checkpointOf(restored))!;
      expect(checkpoint.continuation.phase).toBe('await_runtime');
      expect(checkpoint.identity.turnId).toBe('prompt-b');
      expect(checkpoint.attempt?.attemptId).toBe('attempt:prompt-b');
      expect(
        checkpoint.tools?.items.map((item) => item.executionCallId),
      ).toEqual(['call-b']);
    } finally {
      await restored.close();
    }
  });

  it.each([
    { kind: 'managed-message', output: 'the answer' },
    { kind: 'managed-message-chunks', output: 'the answer'.repeat(18_000) },
  ])(
    // 【補足】tool_result が既に記録されている場合（インライン / 分割保存の両方）、復元は再記録せず（2 回呼んでも冪等）、
    // 注記用の git ブランチも読まない（不要な `git rev-parse` を避ける）ことを検証する。
    'does not re-record an existing $kind tool result or read its git branch',
    async ({ kind, output }) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
      roots.add(root);
      const sessionId = `session-nothing-lost-${kind}`;
      {
        const { session, seal } = await openSession(root, sessionId);
        const outcomes = new LocalManagedRuntimeOutcomes(session);
        await outcomes.admit(admission('call-a'));
        await outcomes.settle({
          functionCallId: 'call-a',
          executionStatus: 'success',
          payload: {
            executionStatus: 'success',
            responseParts: [{ type: 'text', text: output }],
          },
        });
        // The recorder's record landed before the close.
        // レコーダーのレコードはクローズ前にコミットされた。
        await session.sink.write({
          ...session.authority.recordEnvelope,
          uuid: 'recorded-result:call-a',
          parentUuid: null,
          sessionId: session.authority.sessionHeader.sessionKey.sessionId,
          timestamp: new Date().toISOString(),
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'call-a',
                  name: 'read_file',
                  response: { output },
                },
              },
            ],
          },
          toolCallResult: {
            callId: 'call-a',
            status: 'success',
            responseParts: [{ text: output }],
          },
        } as never);
        const recorded = events(session, 'message.committed').filter(
          (event) => event.payload['role'] === 'tool_result',
        );
        expect(recorded).toHaveLength(1);
        expect(recorded[0]!.payload['contentRef']).toMatchObject({ kind });
        await seal();
      }

      const { session: restored } = await openSession(root, sessionId);
      try {
        vi.mocked(gitUtils.getGitBranch).mockClear();
        vi.mocked(gitUtils.getCachedGitBranch).mockClear();
        // Nothing to re-record: the blocking `git rev-parse` never runs. The
        // branch annotates a record this restore writes, and it writes none.
        //
        // 日本語
        // 再記録するものが無いので、ブロッキングする `git rev-parse` は一度も実行されない。
        // ブランチはこの復元が書くレコードに付ける注記であり、復元は何も書かない。
        const outcomes = new LocalManagedRuntimeOutcomes(restored);
        await outcomes.recoverCommittedReceipts();
        await outcomes.recoverCommittedReceipts();
        expect(events(restored, 'tool.receipt')).toHaveLength(1);
        expect(
          events(restored, 'message.committed').filter(
            (event) => event.payload['role'] === 'tool_result',
          ),
        ).toHaveLength(1);
        const records = await new ManagedSessionMessageProjection(
          restored.authority,
          restored.resources,
        ).project();
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({
          uuid: 'recorded-result:call-a',
          parentUuid: null,
          toolCallResult: { callId: 'call-a' },
        });
        expect(records[0]!.message?.parts).toEqual([
          {
            functionResponse: {
              id: 'call-a',
              name: 'read_file',
              response: { output },
            },
          },
        ]);
        expect(gitUtils.getGitBranch).not.toHaveBeenCalled();
        expect(gitUtils.getCachedGitBranch).not.toHaveBeenCalled();
      } finally {
        await restored.close();
      }
    },
  );

  // 【補足】修復すべき受領記録が無くブロックされる再オープンでは、git ブランチを読まないことを検証する。
  it('reads no git branch on a blocked reopen with no receipts to repair', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    {
      const { session, seal } = await openSession(root, 'session-blocked-open');
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      await outcomes.admit(admission('call-a'));
      await seal();
    }

    const { session: restored } = await openSession(
      root,
      'session-blocked-open',
    );
    try {
      vi.mocked(gitUtils.getGitBranch).mockClear();
      vi.mocked(gitUtils.getCachedGitBranch).mockClear();
      await new LocalManagedRuntimeOutcomes(
        restored,
      ).recoverCommittedReceipts();
      expect(gitUtils.getGitBranch).not.toHaveBeenCalled();
      expect(gitUtils.getCachedGitBranch).not.toHaveBeenCalled();
      await expect(
        unresolvedRuntimeWorkReason(restored.authority),
      ).resolves.toContain('never settled');
    } finally {
      await restored.close();
    }
  });

  // 【補足】ターンが turn_settled になった後の新しいプロンプトでは、新しいバッチと試行が始まることを検証する。
  it('starts a fresh batch and attempt for the prompt after a settled turn', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    const { session } = await openSession(root, 'session-prompts');
    try {
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      await outcomes.admit(admission('call-a'));
      await outcomes.settle({
        functionCallId: 'call-a',
        executionStatus: 'success',
        payload: { executionStatus: 'success', responseParts: [] },
      });
      await outcomes.finalizeBatch();
      expect((await checkpointOf(session))!.continuation.phase).toBe(
        'turn_settled',
      );

      await outcomes.admit(admission('call-b', {}, 'prompt-b'));
      const intents = events(session, 'tool.intent');
      expect(intents).toHaveLength(2);
      expect(intents[1]!.payload).toMatchObject({
        batchId: 'batch-call-b',
        ordinal: 0,
      });
      const checkpoint = (await checkpointOf(session))!;
      expect(checkpoint.identity.turnId).toBe('prompt-b');
      expect(checkpoint.attempt?.attemptId).toBe('attempt:prompt-b');
      expect(
        checkpoint.tools?.items.map((item) => item.executionCallId),
      ).toEqual(['call-b']);
    } finally {
      await session.close();
    }
  });

  // 【補足】バッチが完了（finalizeBatch 済み）したログでは、再オープン後にブロック理由を返さないことを検証する。
  it('answers nothing for a log whose batch finished', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    {
      const { session, seal } = await openSession(root, 'session-finished');
      const outcomes = new LocalManagedRuntimeOutcomes(session);
      await outcomes.admit(admission('call-a'));
      await outcomes.settle({
        functionCallId: 'call-a',
        executionStatus: 'success',
        payload: { executionStatus: 'success', responseParts: [] },
      });
      await outcomes.finalizeBatch();
      await seal();
    }

    const { session: restored } = await openSession(root, 'session-finished');
    try {
      await expect(
        unresolvedRuntimeWorkReason(restored.authority),
      ).resolves.toBeUndefined();
    } finally {
      await restored.close();
    }
  });

  it.each(['live', 'sealed'] as const)(
    // 【補足】チェックポイントの状態リソースが読めなくなった場合を検証する:
    // - sealed: 再オープンが 'bytes on disk' で失敗し、トランスクリプトは変更されない
    // - live: 生の状態読み取りは失敗するが、キャッシュ済みのパース結果は読め、修復は例外を投げず、
    //   ブロック理由として 'never settled' を返す
    'handles an unreadable checkpoint in a %s Session',
    async (state) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
      roots.add(root);
      const { session: restored, seal } = await openSession(
        root,
        'session-gone-state',
      );
      {
        const session = restored;
        const outcomes = new LocalManagedRuntimeOutcomes(session);
        await outcomes.admit(admission('call-a'));
        if (state === 'sealed') await seal();
        // A checkpoint whose state no longer exists on disk.
        // 状態（state）がもはやディスク上に存在しないチェックポイント。
        const stateRoot = path.join(
          root,
          'runtime',
          'resources',
          'session-gone-state',
        );
        let removed = 0;
        for (const kind of await fs.readdir(stateRoot)) {
          const dir = path.join(stateRoot, kind);
          for (const file of await fs.readdir(dir)) {
            if (file.startsWith('.')) continue;
            const candidate = path.join(dir, file);
            const content = await fs.readFile(candidate);
            removed += content.includes('ckpt-') ? 1 : 0;
            if (content.includes('ckpt-')) {
              await fs.writeFile(candidate, Buffer.alloc(0));
            }
          }
        }
        expect(removed).toBeGreaterThan(0);
      }

      if (state === 'sealed') {
        const transcript = path.join(
          root,
          'runtime',
          'chats',
          'session-gone-state.jsonl',
        );
        const before = await fs.readFile(transcript);
        await expect(openSession(root, 'session-gone-state')).rejects.toThrow(
          /bytes on disk/,
        );
        expect(await fs.readFile(transcript)).toEqual(before);
        return;
      }
      try {
        await expect(restored.authority.readCheckpointState()).rejects.toThrow(
          /bytes on disk/,
        );
        // A live authority still has its parsed checkpoint cached.
        // 稼働中の authority は、パース済みのチェックポイントをまだキャッシュに持っている。
        await expect(
          restored.authority.readParsedCheckpointState(),
        ).resolves.toMatchObject({ ok: true });
        await expect(
          new LocalManagedRuntimeOutcomes(restored).recoverCommittedReceipts(),
        ).resolves.toBeUndefined();
        await expect(
          unresolvedRuntimeWorkReason(restored.authority),
        ).resolves.toContain('never settled');
      } finally {
        await restored.close();
      }
    },
  );

  // 【補足】未知の形式のチェックポイントがコミットされている場合、修復は例外を投げず、
  // unresolvedRuntimeWorkReason が 'cannot be parsed' を理由として返すことを検証する。
  it('answers a reason for a checkpoint it cannot parse', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outcomes-'));
    roots.add(root);
    {
      const { session, seal } = await openSession(root, 'session-bad-state');
      const garbage = Buffer.from('{"v":2,"opaque":true}', 'utf8');
      await session.authority.commitCheckpoint(
        {
          operation: 'commitCheckpoint',
          commandId: 'garbage-checkpoint-1',
          sessionKey: session.authority.sessionHeader.sessionKey,
          contentDigest: createHash('sha256').update(garbage).digest('hex'),
        },
        { state: garbage, boundary: null },
        { class: 'harness', activation: session.activation },
      );
      await seal();
    }

    const { session: restored } = await openSession(root, 'session-bad-state');
    try {
      // Same for a checkpoint no parse recognizes: the gate classifies it,
      // the repair does not throw ahead of it.
      //
      // 日本語
      // どのパーサーも認識できないチェックポイントでも同じ: ゲート（unresolvedRuntimeWorkReason）が
      // それを分類し、修復処理がその前に例外を投げることはない。
      await expect(
        new LocalManagedRuntimeOutcomes(restored).recoverCommittedReceipts(),
      ).resolves.toBeUndefined();
      await expect(
        unresolvedRuntimeWorkReason(restored.authority),
      ).resolves.toContain('cannot be parsed');
    } finally {
      await restored.close();
    }
  });
});
