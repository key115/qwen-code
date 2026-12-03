/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-harness-factory.ts の createManagedHarnessHandle() が返す
// Harness ハンドルの統合テスト。一時ディレクトリに実際のマネージドセッション（openManagedSession）を
// 開き、セッションログ（transcript の JSONL）へのチェックポイントコミットを通して次を検証する:
// - ensureRunnable / run: エージェント実行前に before_model チェックポイントを確定させること（冪等）
// - 不正・欠落したチェックポイントでは実行をブロックすること（fail-closed）
// - 承認待ち（commitDurableWait）、Runtime 実行待ち（commitAwaitRuntime）、子エージェント待ち
//   （commitAwaitAgent）、コマンド待ち（commitAwaitCommand）の永続化と、クラッシュ・再オープン・
//   別アクティベーション（テイクオーバー）をまたいだ再開・冪等性
// - ターン完了境界（turn-complete）と永続待ち境界（durable-wait）での切り離し（detach）
// チェックポイントの形そのものの検証は managed-harness-checkpoint.test.ts が担当する。
// 本番での利用元: packages/cli/src/serve/hosted-harness-session/turn.ts など。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import {
  createManagedHarnessHandle,
  parseManagedRuntimeOutcomePart,
  ManagedHarnessBlockedError,
  type ManagedAwaitRuntimeCommit,
  type ManagedDurableWaitCommit,
} from './managed-harness-factory.js';
import {
  createNextTurnReadyHarnessCheckpoint,
  encodeHarnessCheckpointV1,
  HARNESS_DURABLE_WAIT_BOUNDARY,
  HARNESS_TURN_COMPLETE_BOUNDARY,
  parseHarnessCheckpointV1,
  type HarnessAgentWaitRun,
  type HarnessCommandWaitRun,
} from './managed-harness-checkpoint.js';
import {
  openManagedSession,
  type ManagedSession,
} from './managed-session-assembly.js';
import {
  ManagedSessionConflictError,
  type ManagedSessionCommand,
} from './managed-session-authority.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import {
  managedRuntimeDispatchGate,
  resetManagedRuntimeDispatchGatesForTest,
} from './managed-runtime-dispatch-gate.js';

// 【補足】テスト共通の定数。temporaryDirectories は作成した一時ディレクトリの記録用で、
// afterEach で削除する。同時に Runtime ディスパッチゲート（プロセス内のグローバル状態）もリセットし、
// テスト間で状態が漏れないようにしている。
const DIGEST = '9'.repeat(64);
const sessionId = '550e8400-e29b-41d4-a716-4466554400bb';
const sessionKey = { tenantId: 't1', workspaceId: 'w1', sessionId };
const temporaryDirectories = new Set<string>();

afterEach(async () => {
  resetManagedRuntimeDispatchGatesForTest();
  for (const directory of temporaryDirectories) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

// 【補足】指定 kind のダミー永続参照を作る。
function ref(kind = 'managed-test'): ManagedSessionDurableRef {
  return {
    resourceId: 'res-1',
    kind,
    schemaVersion: 1,
    byteLength: 4,
    digest: DIGEST,
  };
}

// 【補足】テスト用ワークスペースのパス一式。runtimeBaseDir はランタイムの保存先、projectRoot は
// 作業ディレクトリ、transcriptPath はセッションログ（JSONL）の場所。
interface Workspace {
  runtimeBaseDir: string;
  projectRoot: string;
  transcriptPath: string;
}

// 【補足】一時ディレクトリ上にプロジェクト / ランタイム用ディレクトリを作り、本番と同じ規則
// （Storage.getProjectDir()/chats/<sessionId>.jsonl）でセッションログのパスを決める。
async function createWorkspace(): Promise<Workspace> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-managed-hf-'));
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

// 【補足】ワークスペース上でマネージドセッションを開く（無ければ新規作成）。
// create にはダミーの定義・ルートスナップショットを publish して渡す。同じワークスペースで
// 再度呼ぶと既存ログから復元され、「プロセス再起動後の再オープン」を再現できる。
async function open(workspace: Workspace): Promise<ManagedSession> {
  const resources = LocalManagedSessionResourceStore.create({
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
    create: {
      definitionRef: await resources.publish(
        'managed-definition',
        Buffer.from('{}'),
      ),
      rootSnapshotRef: await resources.publish(
        'managed-root',
        Buffer.from('{}'),
      ),
      createdBy: 'daemon',
    },
  });
}

// 【補足】Authority へ渡すコマンド（操作名 + 冪等キーとなる commandId）を作るヘルパー。
function command(operation: string, commandId: string): ManagedSessionCommand {
  return {
    operation,
    commandId,
    sessionKey,
    contentDigest: DIGEST,
  };
}

// 【補足】セッションログを直接読み、最後の commitCheckpoint レコードの commandId を返す。
// ハンドルが生成するコマンド ID の形式を外部から検証するために使う。
// findLast は配列を末尾から探す ES2023 のメソッド。
function checkpointCommandId(
  workspace: Workspace,
): Promise<string | undefined> {
  return fs.readFile(workspace.transcriptPath, 'utf8').then((content) => {
    const records = content
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as { managedSession?: Record<string, unknown> },
      );
    return records.findLast(
      (record) => record.managedSession?.['operation'] === 'commitCheckpoint',
    )?.managedSession?.['commandId'] as string | undefined;
  });
}

// 【補足】ターン結果を publish し、commitTurnComplete でターン完了境界（HARNESS_TURN_COMPLETE_BOUNDARY）と
// 次ターン準備チェックポイントを一括コミットする。テスト内で「ターンが正常終了した状態」を作るために使う。
async function settleTurnComplete(
  session: ManagedSession,
  turnId = 'turn-1',
): Promise<void> {
  const resultRef = await session.resources.publish(
    'managed-turn-result',
    Buffer.from(
      JSON.stringify({
        uuid: `rec-${turnId}`,
        parentUuid: null,
        sessionId,
        timestamp: '2026-09-01T00:00:00.000Z',
        type: 'system',
        subtype: 'turn_result',
        cwd: '/workspace',
        version: 'test',
        systemPayload: {
          promptId: turnId,
          state: 'completed',
          stopReason: 'end_turn',
        },
      }),
      'utf8',
    ),
  );
  await session.authority.commitTurnComplete(
    command('settleTurn', `settle-${turnId}`),
    {
      turn: {
        turnId,
        outcome: 'completed',
        stopReason: 'end_turn',
        resultRef,
        occurredAt: 1,
        eventId: `turn:${turnId}`,
      },
      boundary: HARNESS_TURN_COMPLETE_BOUNDARY,
      state: (identity, previous) =>
        encodeHarnessCheckpointV1(
          createNextTurnReadyHarnessCheckpoint({
            previous,
            ...identity,
            activationId: session.activation.activationId,
            turnId,
            promptId: turnId,
          }),
        ),
    },
    { class: 'harness', activation: session.activation },
  );
}

describe('managed harness factory', () => {
  // 【補足】チェックポイントのコミット直前にアクティベーションのリース更新（renewActivation）が割り込んでも、
  // コマンド ID（harness:before_model:<activationId>:<sequence>）とコンテンツダイジェストが
  // 実際に書かれた内容と一致することを検証する。Date.now をモックして時間経過を再現している。
  it('assigns checkpoint command identity and digest after an intervening activation renewal', async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const authority = session.authority;
    const before = authority.committedSequence;
    const commit = authority.commitCheckpoint.bind(authority);
    const boundary = vi
      .spyOn(authority, 'commitCheckpoint')
      .mockImplementationOnce(async (...args) => {
        now += 10_000;
        await authority.renewActivation({ leaseDurationMs: 60_000 });
        return commit(...args);
      });
    try {
      const checkpoint =
        await createManagedHarnessHandle(session).ensureRunnable();
      expect(checkpoint.identity.coveredSequence).toBe(before + 1);
      const published = await authority.readCheckpointState();
      const records = (await fs.readFile(workspace.transcriptPath, 'utf8'))
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as { managedSession?: Record<string, unknown> },
        );
      const marker = records.find(
        (record) => record.managedSession?.['operation'] === 'commitCheckpoint',
      )?.managedSession;
      expect(marker).toMatchObject({
        commandId: `harness:before_model:${session.activation.activationId}:${before + 1}`,
        contentDigest: createHash('sha256').update(published!).digest('hex'),
      });
      expect(authority.latestCheckpoint?.stateRef.digest).toBe(
        marker?.['contentDigest'],
      );
    } finally {
      boundary.mockRestore();
      clock.mockRestore();
      await session.close();
    }
  });

  // 【補足】セッションを開いただけ、または入力を受け付けただけでは、チェックポイントは作られず
  // 復元基準（restoreBasis）は initial のままであることを検証する。
  it('does not treat opening or accepted input as a runnable start', async () => {
    const session = await open(await createWorkspace());
    expect(session.authority.restoreBasis()).toBe('initial');
    await session.authority.submitInput(command('submitInput', 'in-1'), {
      inputId: 'in-1',
      turnId: 'turn-1',
      source: 'web_shell',
      contentRef: ref(),
      deadline: null,
      admissionRef: ref(),
      wakeReason: 'input',
    });
    expect(session.authority.restoreBasis()).toBe('initial');
    await expect(session.authority.restoreBundle()).resolves.toMatchObject({
      restoreBasis: 'initial',
      checkpointRef: null,
      restoreProofRef: null,
      recoveryStatus: 'ok',
    });
    expect(session.authority.latestCheckpoint).toBeUndefined();
    await session.close();
  });

  // 【補足】handle.run() が、エージェント本体を呼ぶ前に before_model チェックポイントをコミットし、
  // エージェント実行中は runnable と判定されることを検証する。同じハンドルで 2 回目の run は競合エラーになる。
  it('submits a before_model checkpoint before the Agent runs', async () => {
    const session = await open(await createWorkspace());
    const handle = createManagedHarnessHandle(session);
    const order: string[] = [];
    const result = await handle.run(async () => {
      order.push('agent');
      const authorization = await session.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status === 'runnable') {
        expect(authorization.checkpoint.continuation.phase).toBe(
          'before_model',
        );
      }
      expect(session.authority.latestCheckpoint?.boundary).toBeNull();
      expect(
        parseHarnessCheckpointV1(
          (await session.authority.readCheckpointState())!,
        ).continuation.phase,
      ).toBe('before_model');
      return 'read-final';
    });
    expect(result).toBe('read-final');
    expect(order).toEqual(['agent']);
    await expect(session.authority.restoreBundle()).resolves.toMatchObject({
      restoreBasis: 'checkpoint',
      restoreProofRef: null,
      recoveryStatus: 'ok',
    });
    await expect(handle.run(async () => 'again')).rejects.toThrow(
      ManagedSessionConflictError,
    );
    await session.close();
  });

  // 【補足】ensureRunnable() を 2 回呼んでもチェックポイントは 1 つだけ（冪等）であることを検証する。
  it('is idempotent: a second ensure does not write another checkpoint', async () => {
    const session = await open(await createWorkspace());
    const handle = createManagedHarnessHandle(session);
    const first = await handle.ensureRunnable();
    const second = await handle.ensureRunnable();
    expect(second.identity.checkpointId).toBe(first.identity.checkpointId);
    expect(session.authority.latestCheckpoint?.checkpointId).toBe(
      first.identity.checkpointId,
    );
    await session.close();
  });

  // 【補足】長いプロンプト ID や子実行 ID からコマンド ID を作るとき、先頭 56 文字 + ':sha256:' + 全入力の
  // SHA-256 という形で 128 文字以内に収め、かつ入力全体で一意になることを検証する。
  it('bounds prepared adoption and wait command IDs from their full inputs', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    try {
      const handle = createManagedHarnessHandle(session);
      await handle.ensureRunnable();
      const promptId = `arun_${'p'.repeat(64)}:input`;
      await handle.adoptPreparedContinuation(promptId);
      const adoptPrefix = `harness:prepared_adopt:${session.activation.activationId}:${promptId}`;
      const coveredSequence =
        session.authority.latestCheckpoint?.coveredSequence;
      const expectedAdoptId = `${adoptPrefix.slice(0, 56)}:sha256:${createHash('sha256').update(`${adoptPrefix}:${coveredSequence}`).digest('hex')}`;
      expect(await checkpointCommandId(workspace)).toBe(expectedAdoptId);

      const childRunId = 'r'.repeat(128);
      await handle.commitDurableWait(waitCommit(await waitRefs(session)), {
        turnId: promptId,
        promptId,
      });
      await decideAction(session);
      await handle.resolveDurableWait();
      await handle.commitAwaitAgent([agentWaitRun(childRunId)], {
        turnId: promptId,
        promptId,
      });
      const waitPrefix = `harness:await_agent:${session.activation.activationId}:${childRunId}`;
      const expectedWaitId = `${waitPrefix.slice(0, 56)}:sha256:${createHash('sha256').update(`${waitPrefix}:${session.authority.latestCheckpoint?.coveredSequence}`).digest('hex')}`;
      const waitCommandId = await checkpointCommandId(workspace);
      expect(waitCommandId).toBe(expectedWaitId);
      expect(waitCommandId).toHaveLength(128);
      expect(waitCommandId).not.toBe(expectedAdoptId);
    } finally {
      await session.close();
    }
  });

  // 【補足】Harness 形式でない（opaque な）チェックポイントが最新の場合、エージェントを実行せず
  // ManagedHarnessBlockedError（reason=opaque_state）で止め、復元状態も blocked になることを検証する。
  it('blocks an opaque checkpoint instead of running the Agent', async () => {
    const session = await open(await createWorkspace());
    await session.authority.commitCheckpoint(
      command('commitCheckpoint', 'opaque'),
      { state: Buffer.from('first', 'utf8'), boundary: null },
      { class: 'harness', activation: session.activation },
    );
    const handle = createManagedHarnessHandle(session);
    let ran = false;
    await expect(
      handle.run(async () => {
        ran = true;
        return 'no';
      }),
    ).rejects.toBeInstanceOf(ManagedHarnessBlockedError);
    await expect(handle.ensureRunnable()).rejects.toMatchObject({
      reason: 'opaque_state',
    });
    expect(ran).toBe(false);
    expect(session.authority.restoreBasis()).toBe('checkpoint');
    await expect(session.authority.restoreBundle()).resolves.toMatchObject({
      restoreBasis: 'checkpoint',
      restoreProofRef: null,
      recoveryStatus: 'blocked',
    });
    expect(
      (await session.authority.restoreBundle()).checkpointRef,
    ).not.toBeNull();
    await session.close();
  });

  // 【補足】チェックポイントが無いのに実行イベント（model.attempt）が既にある＝途中から続きを実行しようと
  // している状態では、missing_checkpoint としてブロックすることを検証する（安全に再開できないため）。
  it('blocks continuation without a checkpoint instead of running the Agent', async () => {
    const session = await open(await createWorkspace());
    await session.authority.appendExecution(
      command('appendExecution', 'model-1'),
      [
        {
          v: 1,
          sequence: session.authority.committedSequence + 1,
          eventId: 'evt-model-1',
          sessionKey,
          kind: 'model.attempt',
          occurredAt: 1,
          subject: {
            type: 'activation',
            scopeId: session.activation.activationId,
            activationId: session.activation.activationId,
            epoch: session.activation.epoch,
          },
          payload: {
            attemptId: 'att-1',
            routeRef: ref(),
            inputCheckpointRef: null,
            state: 'started',
            usageRef: null,
          },
        },
      ],
      { class: 'harness', activation: session.activation },
    );
    const handle = createManagedHarnessHandle(session);
    let ran = false;
    await expect(
      handle.run(async () => {
        ran = true;
        return 'no';
      }),
    ).rejects.toMatchObject({ reason: 'missing_checkpoint' });
    expect(ran).toBe(false);
    expect(session.authority.restoreBasis()).toBe('blocked');
    await expect(session.authority.restoreBundle()).resolves.toMatchObject({
      restoreBasis: null,
      checkpointRef: null,
      restoreProofRef: null,
      recoveryStatus: 'blocked',
    });
    await session.close();
  });

  // 【補足】コミット済みのアクティベーションと異なるアクティベーションのハンドルは準備できないことを検証する。
  it('lets only a matching live activation prepare the Harness', async () => {
    const session = await open(await createWorkspace());
    const handle = createManagedHarnessHandle({
      authority: session.authority,
      activation: { activationId: 'act-other', epoch: 1 },
    });
    await expect(handle.ensureRunnable()).rejects.toThrow(
      /not the committed activation/,
    );
    await session.close();
  });

  // 【補足】before_model の直後はターン完了でも永続待ちでもないので、境界要求（requestBoundary）や
  // 切り離し（detach）ができないことを検証する。
  it('does not treat opening as a turn-complete boundary', async () => {
    const session = await open(await createWorkspace());
    const handle = createManagedHarnessHandle(session);
    await handle.ensureRunnable();
    await expect(handle.requestBoundary()).rejects.toThrow(
      /not at a turn-complete or durable-wait safety point/,
    );
    await expect(handle.detach()).rejects.toThrow(
      /cannot detach before a turn-complete or durable-wait checkpoint/,
    );
    await session.close();
  });

  // 【補足】ターン完了後にハンドルを切り離し（detach）、アクティベーションを交代（replaceActivation）した
  // 場合の流れを検証する: 境界は turn_complete、切り離し後の旧ハンドルや旧アクティベーションの
  // ハンドルは使えず、新しいハンドルはチェックポイントを書き直さずに既存の完了チェックポイントから再開する。
  it('replaces a drained handle after turn-complete without rewriting the checkpoint', async () => {
    const session = await open(await createWorkspace());
    const handle = createManagedHarnessHandle(session);
    await handle.ensureRunnable();
    const firstId = session.authority.latestCheckpoint?.checkpointId;
    await settleTurnComplete(session);
    const completeId = session.authority.latestCheckpoint?.checkpointId;
    expect(completeId).not.toBe(firstId);

    const boundary = await handle.requestBoundary();
    expect(boundary).toMatchObject({
      kind: 'turn_complete',
      checkpointId: completeId,
      activationId: handle.activation.activationId,
      epoch: handle.activation.epoch,
    });
    await handle.detach();
    await expect(handle.ensureRunnable()).rejects.toThrow(/detached/);

    const previousActivation = session.activation;
    const nextActivation = await session.replaceActivation();
    expect(nextActivation.activationId).not.toBe(
      previousActivation.activationId,
    );
    const stale = createManagedHarnessHandle({
      authority: session.authority,
      activation: previousActivation,
    });
    await expect(stale.ensureRunnable()).rejects.toThrow(
      /not the committed activation/,
    );

    const next = createManagedHarnessHandle(session);
    const checkpoint = await next.ensureRunnable();
    expect(checkpoint.identity.checkpointId).toBe(completeId);
    expect(session.authority.latestCheckpoint?.checkpointId).toBe(completeId);
    expect(session.authority.latestCheckpoint?.boundary).toBe(
      HARNESS_TURN_COMPLETE_BOUNDARY,
    );
    await session.close();
  });

  // 【補足】アクティベーション交代後に新しいターンで Runtime 作業を始めると、チェックポイントの識別子が
  // 新しいアクティベーション・ターン ID に結び付けられることを検証する。
  it('binds a new Runtime turn to the activation after reload', async () => {
    const session = await open(await createWorkspace());
    const previous = createManagedHarnessHandle(session);
    await previous.ensureRunnable();
    await settleTurnComplete(session);
    await previous.detach();

    const activation = await session.replaceActivation();
    const next = createManagedHarnessHandle(session);
    await next.commitAwaitRuntimeBatch([await runtimeCommit(session)], {
      turnId: 'turn-2',
      promptId: 'turn-2',
    });

    const checkpoint = parseHarnessCheckpointV1(
      (await session.authority.readCheckpointState())!,
    );
    expect(checkpoint.identity).toMatchObject({
      activationId: activation.activationId,
      turnId: 'turn-2',
      promptId: 'turn-2',
    });
    await session.close();
  });

  // 【補足】上と同じ検証を、セッションを閉じて開き直す（プロセス再起動相当）ケースで行う。
  it('binds a new Runtime turn to the activation after reopening the Session', async () => {
    const workspace = await createWorkspace();
    let session = await open(workspace);
    const previous = createManagedHarnessHandle(session);
    await previous.ensureRunnable();
    await settleTurnComplete(session);
    const previousActivation = session.activation.activationId;
    await previous.detach();
    await session.close();
    session = await open(workspace);
    try {
      expect(session.activation.activationId).not.toBe(previousActivation);
      const next = createManagedHarnessHandle(session);
      await next.commitAwaitRuntimeBatch([await runtimeCommit(session)], {
        turnId: 'reopened-turn',
        promptId: 'reopened-prompt',
      });
      const checkpoint = parseHarnessCheckpointV1(
        (await session.authority.readCheckpointState())!,
      );
      expect(checkpoint.identity).toMatchObject({
        activationId: session.activation.activationId,
        turnId: 'reopened-turn',
        promptId: 'reopened-prompt',
      });
    } finally {
      await session.close();
    }
  });

  // 【補足】未完了のターンを別アクティベーションが引き継いだとき、元と同じバッチの再送は既存の
  // durable_wait 境界を返すが（冪等）、ツールを追加したバッチは「前のアクティベーションの続き」として拒否し、
  // ディスパッチゲートにも登録せず、ログも一切増やさないことを検証する。
  it('refuses new Runtime work in an unfinished turn from another activation', async () => {
    const session = await open(await createWorkspace());
    const previous = createManagedHarnessHandle(session);
    await previous.ensureRunnable();
    const first = await runtimeCommit(session);
    await previous.commitAwaitRuntimeBatch([first], {
      turnId: 'turn-1',
      promptId: 'turn-1',
    });
    const originalActivationId = session.activation.activationId;
    const originalCheckpointId =
      session.authority.latestCheckpoint?.checkpointId;
    await previous.detach();
    await session.replaceActivation();
    const originalSequence = session.authority.committedSequence;

    const second = {
      ...first,
      functionCallId: 'fc-2',
      executionCallId: 'ex-2',
      invocationBindingId: 'bind-2',
    };
    const next = createManagedHarnessHandle(session);
    await expect(
      next.commitAwaitRuntimeBatch([first], {
        turnId: 'turn-1',
        promptId: 'turn-1',
      }),
    ).resolves.toMatchObject({
      kind: 'durable_wait',
      checkpointId: originalCheckpointId,
    });
    await expect(
      next.commitAwaitRuntimeBatch([first, second], {
        turnId: 'turn-1',
        promptId: 'turn-1',
      }),
    ).rejects.toThrow(/prior activation/);
    expect(
      managedRuntimeDispatchGate(sessionKey).state('ex-2'),
    ).toBeUndefined();
    const checkpoint = parseHarnessCheckpointV1(
      (await session.authority.readCheckpointState())!,
    );
    expect(checkpoint.identity.activationId).toBe(originalActivationId);
    expect(checkpoint.identity.checkpointId).toBe(originalCheckpointId);
    expect(checkpoint.tools?.items.map((item) => item.executionCallId)).toEqual(
      ['ex-1'],
    );
    expect(session.authority.committedSequence).toBe(originalSequence);
    await session.close();
  });

  // 【補足】次のエージェントを走らせ始めると、以前のターン完了境界はもう使えず、
  // 新たな境界（ここでは Runtime 待ちによる durable_wait）に到達するまで detach / requestBoundary が
  // 拒否されることを検証する。Promise の resolve 関数を外に取り出し（`let x!: () => void`）、
  // エージェント処理の進行をテスト側から段階的に制御している。
  it('requires a new boundary after starting the next Agent', async () => {
    const session = await open(await createWorkspace());
    const previous = createManagedHarnessHandle(session);
    await previous.ensureRunnable();
    await settleTurnComplete(session);
    await previous.detach();
    const handle = createManagedHarnessHandle(session);
    const runtime = await runtimeCommit(session);
    let allowWait!: () => void;
    const enterWait = new Promise<void>((resolve) => {
      allowWait = resolve;
    });
    let reachedWait!: () => void;
    const waiting = new Promise<void>((resolve) => {
      reachedWait = resolve;
    });
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const running = handle.run(async () => {
      await enterWait;
      await handle.commitAwaitRuntime(runtime);
      reachedWait();
      await finished;
    });
    try {
      await expect(handle.detach()).rejects.toThrow(
        /cannot detach before a turn-complete or durable-wait checkpoint/,
      );
      await expect(handle.requestBoundary()).rejects.toThrow(
        /not at a turn-complete or durable-wait safety point/,
      );
      expect(handle.isDetached()).toBe(false);

      allowWait();
      await waiting;
      await expect(handle.requestBoundary()).resolves.toMatchObject({
        kind: 'durable_wait',
      });
      await handle.detach();
      expect(managedRuntimeDispatchGate(sessionKey).isHandedOff('ex-1')).toBe(
        true,
      );
    } finally {
      allowWait();
      finish();
      await running;
      await session.close();
    }
  });

  // 【補足】エージェント関数が（async でなく）同期的に例外を投げても、チェックポイントの直列化キューが
  // 解放されて ensureRunnable が使え続けること、run() は 1 ハンドルにつき 1 回限りであることを検証する。
  it('releases the checkpoint queue when the Agent throws synchronously', async () => {
    const session = await open(await createWorkspace());
    const handle = createManagedHarnessHandle(session);
    await expect(
      handle.run(() => {
        throw new Error('Agent failed to start');
      }),
    ).rejects.toThrow('Agent failed to start');
    await expect(handle.ensureRunnable()).resolves.toMatchObject({
      continuation: { phase: 'before_model' },
    });
    await expect(handle.run(async () => undefined)).rejects.toThrow(
      /runs the Agent at most once/,
    );
    await session.close();
  });

  // 【補足】承認待ち（commitDurableWait）の一連の流れを検証する:
  // 1. action.changed と checkpoint.committed が 1 つのコミット（eventCount=2）でアトミックに書かれる
  // 2. await_action の間はモデル開始不可（ensureRunnable が invalid_state）、決定前の resolve も不可
  // 3. 切り離し後、決定（decideAction）してから新ハンドルで resolve すると model_output_committed へ進む
  // 4. 再オープンしても決定済み（decided）の状態が復元される
  it('commits an approval wait before the next model start is allowed', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const handle = createManagedHarnessHandle(session);
    await handle.ensureRunnable();
    const refs = await waitRefs(session);
    const beforeWait = session.authority.committedSequence;
    const boundary = await handle.commitDurableWait(waitCommit(refs));
    const waitEvents = session.authority.eventsInSequenceRange(
      beforeWait + 1,
      session.authority.committedSequence,
    );
    expect(waitEvents.map((event) => event.kind)).toEqual([
      'action.changed',
      'checkpoint.committed',
    ]);
    const journal = await fs.readFile(workspace.transcriptPath, 'utf8');
    const records = journal
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const markers = records.filter(
      (record) => record.subtype === 'managed_session_commit_v1',
    );
    expect(markers.at(-1).managedSession.eventCount).toBe(2);
    expect(boundary.kind).toBe('durable_wait');
    expect(session.authority.latestCheckpoint?.boundary).toBe(
      HARNESS_DURABLE_WAIT_BOUNDARY,
    );
    expect(
      parseHarnessCheckpointV1((await session.authority.readCheckpointState())!)
        .continuation.phase,
    ).toBe('await_action');
    await expect(handle.ensureRunnable()).rejects.toMatchObject({
      reason: 'invalid_state',
    });
    await expect(handle.requestBoundary()).resolves.toMatchObject({
      kind: 'durable_wait',
      checkpointId: boundary.checkpointId,
    });
    await expect(handle.resolveDurableWait()).rejects.toThrow(
      /before a final action decision/,
    );
    expect(session.authority.action('fc-1')?.state).toBe('requested');
    await handle.detach();
    expect(handle.isDetached()).toBe(true);
    await expect(handle.resolveDurableWait()).rejects.toThrow(/detached/);

    await decideAction(session);
    const next = createManagedHarnessHandle(session);
    const resumed = await next.resolveDurableWait();
    expect(resumed?.continuation.phase).toBe('model_output_committed');
    expect(session.authority.latestCheckpoint?.boundary).toBeNull();
    const runnable = await next.ensureRunnable();
    expect(runnable.identity.checkpointId).toBe(resumed?.identity.checkpointId);
    expect(runnable.continuation.phase).toBe('model_output_committed');
    await session.close();

    const reopened = await openManagedSession({
      runtimeBaseDir: workspace.runtimeBaseDir,
      sessionId,
      transcriptPath: workspace.transcriptPath,
      sessionKey,
      cwd: workspace.projectRoot,
      version: 'test',
      workerId: 'worker-1',
      activationLeaseDurationMs: 60_000,
    });
    expect(reopened.authority.action('fc-1')).toMatchObject({
      state: 'decided',
      requestId: 'fc-1',
    });
    expect(reopened.authority.action('fc-1')?.decisionRef).not.toBeNull();
    await reopened.close();
  });

  // 【補足】承認の決定と resolve の間でクラッシュ（セッションを閉じる）しても、再オープン後に
  // 元の待機を resolve して再開できることを検証する。
  it('authorizes the original wait after a crash between the decision and resolve', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const handle = createManagedHarnessHandle(session);
    await handle.ensureRunnable();
    await handle.commitDurableWait(waitCommit(await waitRefs(session)));
    await decideAction(session);
    expect(session.authority.latestCheckpoint?.boundary).toBe(
      HARNESS_DURABLE_WAIT_BOUNDARY,
    );
    await session.close();

    const reopened = await openManagedSession({
      runtimeBaseDir: workspace.runtimeBaseDir,
      sessionId,
      transcriptPath: workspace.transcriptPath,
      sessionKey,
      cwd: workspace.projectRoot,
      version: 'test',
      workerId: 'worker-1',
      activationLeaseDurationMs: 60_000,
    });
    expect(reopened.authority.action('fc-1')?.state).toBe('decided');
    expect(reopened.authority.latestCheckpoint?.boundary).toBe(
      HARNESS_DURABLE_WAIT_BOUNDARY,
    );
    const next = createManagedHarnessHandle(reopened);
    const resumed = await next.resolveDurableWait();
    expect(resumed?.continuation.phase).toBe('model_output_committed');
    const runnable = await next.ensureRunnable();
    expect(runnable.continuation.phase).toBe('model_output_committed');
    await reopened.close();
  });

  // 【補足】待機していたハンドルが切り離されても承認要求（requested）は残り、再オープン後に
  // 決定してから resolve できることを検証する。
  it('keeps a requested approval after the waiter handle is gone', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const handle = createManagedHarnessHandle(session);
    await handle.ensureRunnable();
    await handle.commitDurableWait(waitCommit(await waitRefs(session)));
    await handle.detach();
    expect(session.authority.action('fc-1')?.state).toBe('requested');
    await session.close();

    const reopened = await openManagedSession({
      runtimeBaseDir: workspace.runtimeBaseDir,
      sessionId,
      transcriptPath: workspace.transcriptPath,
      sessionKey,
      cwd: workspace.projectRoot,
      version: 'test',
      workerId: 'worker-1',
      activationLeaseDurationMs: 60_000,
    });
    expect(reopened.authority.action('fc-1')?.state).toBe('requested');
    expect(reopened.authority.latestCheckpoint?.boundary).toBe(
      HARNESS_DURABLE_WAIT_BOUNDARY,
    );
    const next = createManagedHarnessHandle(reopened);
    await expect(next.ensureRunnable()).rejects.toMatchObject({
      reason: 'invalid_state',
    });
    await expect(next.resolveDurableWait()).rejects.toThrow(
      /before a final action decision/,
    );
    await decideAction(reopened);
    const resumed = await next.resolveDurableWait();
    expect(resumed?.continuation.phase).toBe('model_output_committed');
    await reopened.close();
  });

  // 【補足】同じ承認待ちの再コミットは同じチェックポイントを返し（冪等）、別の承認要求は拒否されること、
  // resolve は決定後に 1 回だけ有効（2 回目は null）で、決定済みの承認を別内容で再解決できないことを検証する。
  it('is idempotent for the same approval wait and rejects a second request', async () => {
    const session = await open(await createWorkspace());
    const handle = createManagedHarnessHandle(session);
    await handle.ensureRunnable();
    const refs = await waitRefs(session);
    const first = await handle.commitDurableWait(waitCommit(refs));
    const second = await handle.commitDurableWait(waitCommit(refs));
    expect(second.checkpointId).toBe(first.checkpointId);
    await expect(
      handle.commitDurableWait({
        ...waitCommit(refs),
        requestId: 'fc-2',
        attemptId: 'att-fc-2',
      }),
    ).rejects.toThrow(/already waiting on a different approval/);
    await expect(handle.resolveDurableWait()).rejects.toThrow(
      /before a final action decision/,
    );
    await decideAction(session);
    expect(session.authority.action('fc-1')?.state).toBe('decided');
    expect(await handle.resolveDurableWait()).not.toBeNull();
    expect(await handle.resolveDurableWait()).toBeNull();
    await expect(
      session.authority.resolveAction(
        {
          operation: 'resolveAction',
          commandId: 'resolveAction:fc-1:other',
          sessionKey,
          contentDigest: DIGEST,
        },
        {
          requestId: 'fc-1',
          state: 'cancelled',
          decisionRef: null,
        },
      ),
    ).rejects.toThrow(/already decided/);
    await session.close();
  });

  // 【補足】Runtime 実行待ち（commitAwaitRuntime）の一連の流れを検証する:
  // 1. await_runtime チェックポイントと durable_wait 境界がコミットされ、ディスパッチゲート上は 'dispatch'
  // 2. 同じコミットの再送は同じ境界を返す（冪等）
  // 3. detach で実行が「引き渡し済み（handed off）」になり、旧ハンドルでは resolve できない
  // 4. 新ハンドルは同じ境界を再取得でき、二重ディスパッチ（claim）は拒否される
  // 5. 結果が届くと results_ready に進み、ゲートは 'settled'、同じ実行の再コミットは拒否される
  // managedRuntimeDispatchGate はプロセス内でツール実行の二重ディスパッチを防ぐ仕組み
  // （managed-runtime-dispatch-gate.ts）。
  it('commits admitted Runtime work as await_runtime and settles to results_ready', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const handle = createManagedHarnessHandle(session);
    await handle.ensureRunnable();
    const commit = await runtimeCommit(session);
    const boundary = await handle.commitAwaitRuntime(commit);
    expect(boundary.kind).toBe('durable_wait');
    expect(session.authority.latestCheckpoint?.boundary).toBe(
      HARNESS_DURABLE_WAIT_BOUNDARY,
    );
    expect(
      parseHarnessCheckpointV1((await session.authority.readCheckpointState())!)
        .continuation.phase,
    ).toBe('await_runtime');
    await expect(handle.ensureRunnable()).rejects.toMatchObject({
      reason: 'invalid_state',
    });
    await expect(handle.requestBoundary()).resolves.toMatchObject({
      kind: 'durable_wait',
      checkpointId: boundary.checkpointId,
    });
    expect(managedRuntimeDispatchGate(sessionKey).state('ex-1')).toBe(
      'dispatch',
    );

    const same = await handle.commitAwaitRuntime(commit);
    expect(same.checkpointId).toBe(boundary.checkpointId);

    await handle.detach();
    expect(managedRuntimeDispatchGate(sessionKey).isHandedOff('ex-1')).toBe(
      true,
    );
    await expect(
      handle.resolveAwaitRuntime(commit.executionCallId, commit.routeRef),
    ).rejects.toThrow(/detached/);

    const next = createManagedHarnessHandle(session);
    const again = await next.commitAwaitRuntime(commit);
    expect(again.checkpointId).toBe(boundary.checkpointId);
    expect(() => managedRuntimeDispatchGate(sessionKey).claim('ex-1')).toThrow(
      /already dispatched/,
    );

    const outcomeRef = await session.resources.publish(
      'managed-tool-outcome',
      Buffer.from('{"outcome":"completed"}', 'utf8'),
    );
    const ready = await next.resolveAwaitRuntime('ex-1', outcomeRef);
    expect(ready?.continuation.phase).toBe('results_ready');
    expect(session.authority.latestCheckpoint?.boundary).toBeNull();
    const runnable = await next.ensureRunnable();
    expect(runnable.continuation.phase).toBe('results_ready');
    expect(managedRuntimeDispatchGate(sessionKey).state('ex-1')).toBe(
      'settled',
    );
    await expect(next.commitAwaitRuntime(commit)).rejects.toThrow(
      /already dispatched/,
    );
    await session.close();
  });

  // 【補足】2 件のツールを 1 バッチでコミットし、結果の resolve を並行（Promise.all）かつ逆順で行っても、
  // チェックポイントの更新が直列化されて両方の結果（outcomeRef）が失われないことを検証する。
  // 別ターン ID での同じバッチの再コミットは「未完了ターンの変更」として拒否される。
  it('commits a Runtime batch before reverse-order settlement without losing an outcome', async () => {
    const session = await open(await createWorkspace());
    const handle = createManagedHarnessHandle(session);
    await handle.ensureRunnable();
    const first = await runtimeCommit(session);
    const second = {
      ...first,
      functionCallId: 'fc-2',
      executionCallId: 'ex-2',
      invocationBindingId: 'bind-2',
      modelMessageId: 'msg-2',
      ordinal: 1,
      inputDigest: '8'.repeat(64),
    };
    await handle.commitAwaitRuntimeBatch([first, second], {
      turnId: 'current-turn',
      promptId: 'current-prompt',
    });
    await expect(
      handle.commitAwaitRuntimeBatch([first, second], {
        turnId: 'other-turn',
        promptId: 'other-prompt',
      }),
    ).rejects.toThrow(/unfinished turn/);
    const wait = parseHarnessCheckpointV1(
      (await session.authority.readCheckpointState())!,
    );
    expect(wait.identity).toMatchObject({
      turnId: 'current-turn',
      promptId: 'current-prompt',
    });
    expect(wait.tools?.items.map((item) => item.executionCallId)).toEqual([
      'ex-1',
      'ex-2',
    ]);
    expect(wait.runtime?.bindings.map((item) => item.executionCallId)).toEqual([
      'ex-1',
      'ex-2',
    ]);
    expect(session.authority.latestCheckpoint?.boundary).toBe(
      HARNESS_DURABLE_WAIT_BOUNDARY,
    );
    const firstRef = await session.resources.publish(
      'managed-tool-outcome',
      Buffer.from('{"executionCallId":"ex-1"}', 'utf8'),
    );
    const secondRef = await session.resources.publish(
      'managed-tool-outcome',
      Buffer.from('{"executionCallId":"ex-2"}', 'utf8'),
    );

    const [secondResult, firstResult] = await Promise.all([
      handle.resolveAwaitRuntime('ex-2', secondRef),
      handle.resolveAwaitRuntime('ex-1', firstRef),
    ]);

    expect(secondResult?.continuation.phase).toBe('await_runtime');
    expect(firstResult?.continuation.phase).toBe('results_ready');
    const ready = parseHarnessCheckpointV1(
      (await session.authority.readCheckpointState())!,
    );
    expect(ready.tools?.items.map((item) => item.outcomeRef)).toEqual([
      firstRef,
      secondRef,
    ]);
    expect(session.authority.latestCheckpoint?.boundary).toBeNull();
    expect(managedRuntimeDispatchGate(sessionKey).state('ex-1')).toBe(
      'settled',
    );
    expect(managedRuntimeDispatchGate(sessionKey).state('ex-2')).toBe(
      'settled',
    );
    await session.close();
  });

  // 【補足】ディスパッチゲートの記録には上限（1024 件程度）があり、古いエントリは追い出される（evict）。
  // 確定済み（settled）のバインドが追い出された後に detach しても、それを誤って「引き渡し済み」に
  // 復活させず、未確定の実行（ex-2）だけが引き渡されることを検証する。
  it('does not hand off a settled binding after its gate entry was evicted', async () => {
    const session = await open(await createWorkspace());
    const handle = createManagedHarnessHandle(session);
    await handle.ensureRunnable();
    const first = await runtimeCommit(session);
    const second = {
      ...first,
      functionCallId: 'fc-2',
      executionCallId: 'ex-2',
      invocationBindingId: 'bind-2',
      modelMessageId: 'msg-2',
      ordinal: 1,
      inputDigest: '8'.repeat(64),
    };
    await handle.commitAwaitRuntimeBatch([first, second], {
      turnId: 'current-turn',
      promptId: 'current-prompt',
    });
    const firstRef = await session.resources.publish(
      'managed-tool-outcome',
      Buffer.from('{"executionCallId":"ex-1"}', 'utf8'),
    );
    await handle.resolveAwaitRuntime('ex-1', firstRef);

    const gate = managedRuntimeDispatchGate(sessionKey);
    expect(gate.state('ex-1')).toBe('settled');
    for (let index = 0; index < 1025; index++) {
      gate.settle(`evict-${index}`);
    }
    expect(gate.state('ex-1')).toBeUndefined();

    await handle.detach();
    expect(gate.state('ex-1')).toBeUndefined();
    expect(gate.isHandedOff('ex-2')).toBe(true);
    await session.close();
  });

  // 【補足】Runtime 待ちは元のターン（turnId / promptId / activationId）に結び付けられ、
  // 別ターンとして同じバッチを再コミットすることはできないことを検証する。
  it('binds a Hosted Runtime wait to its original turn', async () => {
    const session = await open(await createWorkspace());
    const handle = createManagedHarnessHandle(session);
    await handle.ensureRunnable();
    const commit = await runtimeCommit(session);
    await handle.commitAwaitRuntimeBatch([commit], {
      turnId: 'turn-1',
      promptId: 'prompt-1',
    });
    const wait = parseHarnessCheckpointV1(
      (await session.authority.readCheckpointState())!,
    );
    expect(wait.identity).toMatchObject({
      turnId: 'turn-1',
      promptId: 'prompt-1',
      activationId: session.activation.activationId,
    });
    await expect(
      handle.commitAwaitRuntimeBatch([commit], {
        turnId: 'turn-2',
        promptId: 'prompt-2',
      }),
    ).rejects.toThrow(/cannot change the current unfinished turn/);
    await session.close();
  });

  // 【補足】確定した Runtime の結果（受領記録）を consumeRuntimeResults で消費済みにし（冪等）、
  // settleConsumedRuntimeContinuation で turn_settled に進めることを検証する。その間に再ディスパッチは起きない。
  // 最後に parseManagedRuntimeOutcomePart が functionResponse.id を元の functionCallId に揃えることも確認する。
  it('marks settled Runtime receipts consumed without a second dispatch', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const handle = createManagedHarnessHandle(session);
    await handle.ensureRunnable();
    const commit = await runtimeCommit(session);
    await handle.commitAwaitRuntime(commit);
    const outcomeRef = await session.resources.publish(
      'managed-tool-outcome',
      Buffer.from(
        JSON.stringify({
          functionCallId: 'fc-1',
          executionCallId: 'ex-1',
          outcome: 'completed',
          functionResponse: {
            id: 'fc-1',
            name: 'remote_tool',
            response: { output: 'original runtime receipt' },
          },
        }),
        'utf8',
      ),
    );
    const ready = await handle.resolveAwaitRuntime('ex-1', outcomeRef);
    expect(ready?.tools?.items[0]?.consumed).toBe(false);
    const consumed = await handle.consumeRuntimeResults();
    expect(consumed?.continuation.phase).toBe('results_ready');
    expect(consumed?.tools?.items[0]?.consumed).toBe(true);
    const again = await handle.consumeRuntimeResults();
    expect(again?.identity.checkpointId).toBe(consumed?.identity.checkpointId);
    expect(() => managedRuntimeDispatchGate(sessionKey).claim('ex-1')).toThrow(
      /already dispatched/,
    );
    const settled = await handle.settleConsumedRuntimeContinuation();
    expect(settled?.continuation.phase).toBe('turn_settled');
    expect(session.authority.latestCheckpoint?.boundary).toBeNull();
    expect(await handle.settleConsumedRuntimeContinuation()).toBeNull();
    expect(
      parseManagedRuntimeOutcomePart('fc-1', {
        functionResponse: {
          id: 'other',
          name: 'remote_tool',
          response: { output: 'original runtime receipt' },
        },
      }),
    ).toEqual({
      functionResponse: {
        id: 'fc-1',
        name: 'remote_tool',
        response: { output: 'original runtime receipt' },
      },
    });
    await session.close();
  });

  // 【補足】同じターン内で順番にツールを呼んだとき、各ツールの序数（ordinal）が 0, 1 と一意に振られることを検証する。
  it('keeps Runtime ordinals unique across sequential calls in one turn', async () => {
    const session = await open(await createWorkspace());
    const handle = createManagedHarnessHandle(session);
    await handle.ensureRunnable();
    const first = await runtimeCommit(session);
    await handle.commitAwaitRuntime(first);
    const firstOutcome = await session.resources.publish(
      'managed-tool-outcome',
      Buffer.from('{"outcome":"completed"}', 'utf8'),
    );
    await handle.resolveAwaitRuntime('ex-1', firstOutcome);
    await handle.consumeRuntimeResults();

    await handle.commitAwaitRuntime({
      ...first,
      functionCallId: 'fc-2',
      toolName: 'write_file',
      executionCallId: 'ex-2',
      invocationBindingId: 'bind-2',
      modelMessageId: 'msg-2',
      inputDigest: '8'.repeat(64),
    });

    const checkpoint = parseHarnessCheckpointV1(
      (await session.authority.readCheckpointState())!,
    );
    expect(checkpoint.tools?.items.map((item) => item.ordinal)).toEqual([0, 1]);
    await session.close();
  });

  // 【補足】ツール実行後のフック（after-tool Hook）がターンを停止させたケースを検証する:
  // - 結果が無い / 実行待ちの間は settleHookStopped は何もしない（null）
  // - 結果確定後は「消費した」と主張せずに（consumed=false のまま）turn_settled にでき、元の結果データは保持される
  // - コールドリオープン（ゲートもリセットしてプロセス再起動を再現）後も turn_settled が復元され、次のターンを開始できる
  it('settles an after-tool Hook stop without claiming consumption, survives cold reopen and allows the next turn', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const handle = createManagedHarnessHandle(session);
    await handle.ensureRunnable();
    expect(await handle.settleHookStoppedRuntimeContinuation()).toBeNull();
    await handle.commitAwaitRuntimeBatch([await runtimeCommit(session)], {
      turnId: 'turn-1',
      promptId: 'prompt-1',
    });
    expect(await handle.settleHookStoppedRuntimeContinuation()).toBeNull();
    const bytes = Buffer.from(
      '{"outcome":"completed","output":"original physical receipt"}',
    );
    const outcomeRef = await session.resources.publish(
      'managed-tool-outcome',
      bytes,
    );
    const ready = await handle.resolveAwaitRuntime('ex-1', outcomeRef);
    expect(await handle.settleConsumedRuntimeContinuation()).toBeNull();
    const stopped = await handle.settleHookStoppedRuntimeContinuation();
    expect(stopped?.continuation.phase).toBe('turn_settled');
    expect(stopped?.tools).toEqual(ready?.tools);
    expect(stopped?.tools?.items[0]).toMatchObject({
      state: 'settled',
      consumed: false,
      outcomeRef,
    });
    expect(stopped?.runtime).toEqual(ready?.runtime);
    expect(await session.resources.read(outcomeRef)).toEqual(bytes);
    expect(await handle.settleHookStoppedRuntimeContinuation()).toBeNull();
    await session.close();
    resetManagedRuntimeDispatchGatesForTest();
    const restored = await open(workspace);
    try {
      const successor = createManagedHarnessHandle(restored);
      const restoredCheckpoint = await successor.ensureRunnable();
      expect(restoredCheckpoint.continuation.phase).toBe('turn_settled');
      expect(restoredCheckpoint.tools).toEqual(ready?.tools);
      expect(await restored.resources.read(outcomeRef)).toEqual(bytes);
      await successor.commitDurableWait(waitCommit(await waitRefs(restored)), {
        turnId: 'turn-2',
        promptId: 'prompt-2',
      });
      const next = parseHarnessCheckpointV1(
        (await restored.authority.readCheckpointState())!,
      );
      expect(next.identity).toMatchObject({
        turnId: 'turn-2',
        promptId: 'prompt-2',
      });
      expect(next.continuation.phase).toBe('await_action');
    } finally {
      await restored.close();
    }
  });

  // 【補足】Runtime 待ちのままセッションを閉じてコールドリオープンしても await_runtime が維持され、
  // 結果が届くまではモデルを再開できず（invalid_state）、結果の resolve 後に results_ready へ進むことを検証する。
  it('keeps await_runtime across a cold reopen until results are settled', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const handle = createManagedHarnessHandle(session);
    await handle.ensureRunnable();
    await handle.commitAwaitRuntime(await runtimeCommit(session));
    await session.close();
    resetManagedRuntimeDispatchGatesForTest();

    const reopened = await openManagedSession({
      runtimeBaseDir: workspace.runtimeBaseDir,
      sessionId,
      transcriptPath: workspace.transcriptPath,
      sessionKey,
      cwd: workspace.projectRoot,
      version: 'test',
      workerId: 'worker-1',
      activationLeaseDurationMs: 60_000,
    });
    expect(reopened.authority.latestCheckpoint?.boundary).toBe(
      HARNESS_DURABLE_WAIT_BOUNDARY,
    );
    expect(
      parseHarnessCheckpointV1(
        (await reopened.authority.readCheckpointState())!,
      ).continuation.phase,
    ).toBe('await_runtime');
    const next = createManagedHarnessHandle(reopened);
    await expect(next.ensureRunnable()).rejects.toMatchObject({
      reason: 'invalid_state',
    });
    expect(
      managedRuntimeDispatchGate(sessionKey).state('ex-1'),
    ).toBeUndefined();
    const outcomeRef = await reopened.resources.publish(
      'managed-tool-outcome',
      Buffer.from('{"outcome":"completed"}', 'utf8'),
    );
    const ready = await next.resolveAwaitRuntime('ex-1', outcomeRef);
    expect(ready?.continuation.phase).toBe('results_ready');
    const runnable = await next.ensureRunnable();
    expect(runnable.continuation.phase).toBe('results_ready');
    await reopened.close();
  });

  // 【補足】承認待ちと Runtime 実行待ちのコミットを同時に発行したとき、チェックポイント更新が直列化され、
  // 先に入った方だけが成功し、後の方は競合（ManagedSessionConflictError）で拒否されることを検証する。
  // runtimeFirst でどちらを先に発行するかを切り替え、残った方の待機が正常に解決できることも確認する。
  it.each([false, true])(
    'serializes approval and Runtime admission (Runtime first: %s)',
    async (runtimeFirst) => {
      const session = await open(await createWorkspace());
      const handle = createManagedHarnessHandle(session);
      await handle.ensureRunnable();
      const approval = waitCommit(await waitRefs(session));
      const runtime = await runtimeCommit(session);
      const operations = runtimeFirst
        ? [
            () => handle.commitAwaitRuntime(runtime),
            () => handle.commitDurableWait(approval),
          ]
        : [
            () => handle.commitDurableWait(approval),
            () => handle.commitAwaitRuntime(runtime),
          ];

      const [first, second] = await Promise.allSettled(
        operations.map((operation) => operation()),
      );

      expect(first.status).toBe('fulfilled');
      expect(second.status).toBe('rejected');
      if (second.status === 'rejected') {
        expect(second.reason).toBeInstanceOf(ManagedSessionConflictError);
      }
      const checkpoint = parseHarnessCheckpointV1(
        (await session.authority.readCheckpointState())!,
      );
      expect(checkpoint.continuation.phase).toBe(
        runtimeFirst ? 'await_runtime' : 'await_action',
      );
      if (runtimeFirst) {
        expect(checkpoint.tools?.items).toHaveLength(1);
        expect(checkpoint.tools?.items[0]?.executionCallId).toBe('ex-1');
        expect(session.authority.action(approval.requestId)).toBeUndefined();
        const outcome = await session.resources.publish(
          'managed-tool-outcome',
          Buffer.from('{}', 'utf8'),
        );
        await expect(
          handle.resolveAwaitRuntime(runtime.executionCallId, outcome),
        ).resolves.toMatchObject({ continuation: { phase: 'results_ready' } });
      } else {
        expect(checkpoint.approval?.requestId).toBe(approval.requestId);
        expect(
          managedRuntimeDispatchGate(sessionKey).state('ex-1'),
        ).toBeUndefined();
        await decideAction(session);
        await expect(handle.resolveDurableWait()).resolves.toMatchObject({
          continuation: { phase: 'model_output_committed' },
        });
      }
      await session.close();
    },
  );

  // 【補足】Runtime 待ちのコミットと detach を同時に呼んでも、受理済みのコミットが完了してから
  // 切り離しが行われる（実行は引き渡し済み、フェーズは await_runtime）ことを検証する。
  it('finishes an admitted checkpoint before handing off the handle', async () => {
    const session = await open(await createWorkspace());
    const handle = createManagedHarnessHandle(session);
    await handle.ensureRunnable();
    const runtime = await runtimeCommit(session);

    await Promise.all([handle.commitAwaitRuntime(runtime), handle.detach()]);

    expect(handle.isDetached()).toBe(true);
    expect(managedRuntimeDispatchGate(sessionKey).isHandedOff('ex-1')).toBe(
      true,
    );
    const checkpoint = parseHarnessCheckpointV1(
      (await session.authority.readCheckpointState())!,
    );
    expect(checkpoint.continuation.phase).toBe('await_runtime');
    await session.close();
  });

  // 【補足】承認待ちが未解決のうちは Runtime へのディスパッチを拒否することを検証する。
  it('rejects Runtime dispatch while an approval wait is still open', async () => {
    const session = await open(await createWorkspace());
    const handle = createManagedHarnessHandle(session);
    await handle.ensureRunnable();
    await handle.commitDurableWait(waitCommit(await waitRefs(session)));
    await expect(
      handle.commitAwaitRuntime(await runtimeCommit(session)),
    ).rejects.toThrow(/approval wait must resolve before Runtime dispatch/);
    await session.close();
  });

  // 【補足】新しいターンが承認待ちから始まり、承認後に同じターンの Runtime バッチへ進めることを検証する
  // （チェックポイントの識別子は新しいアクティベーションとターンのまま）。
  it('continues a turn that starts with an approval into its Runtime batch', async () => {
    const session = await open(await createWorkspace());
    const previous = createManagedHarnessHandle(session);
    await previous.ensureRunnable();
    await settleTurnComplete(session);
    await previous.detach();
    const activation = await session.replaceActivation();
    const handle = createManagedHarnessHandle(session);
    const turn = { turnId: 'turn-2', promptId: 'turn-2' };

    await handle.commitDurableWait(waitCommit(await waitRefs(session)), turn);
    const waiting = parseHarnessCheckpointV1(
      (await session.authority.readCheckpointState())!,
    );
    expect(waiting.identity).toMatchObject({
      activationId: activation.activationId,
      ...turn,
    });
    await decideAction(session);
    await handle.resolveDurableWait();
    await expect(
      handle.commitAwaitRuntimeBatch([await runtimeCommit(session)], turn),
    ).resolves.toMatchObject({ kind: 'durable_wait' });

    const checkpoint = parseHarnessCheckpointV1(
      (await session.authority.readCheckpointState())!,
    );
    expect(checkpoint.continuation.phase).toBe('await_runtime');
    expect(checkpoint.identity).toMatchObject({
      activationId: activation.activationId,
      ...turn,
    });
    await session.close();
  });

  // 【補足】前のターンが Runtime 結果の消費で turn_settled になった後、次のターンを承認待ちで始めると、
  // 新しいターン ID に結び付くことを検証する。
  it('binds an approval that starts a turn after a settled Runtime continuation', async () => {
    const session = await open(await createWorkspace());
    const handle = createManagedHarnessHandle(session);
    await handle.ensureRunnable();
    await handle.commitAwaitRuntimeBatch([await runtimeCommit(session)], {
      turnId: 'turn-1',
      promptId: 'turn-1',
    });
    await handle.resolveAwaitRuntime(
      'ex-1',
      await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from('{}', 'utf8'),
      ),
    );
    await handle.consumeRuntimeResults();
    await handle.settleConsumedRuntimeContinuation();

    await handle.commitDurableWait(waitCommit(await waitRefs(session)), {
      turnId: 'turn-2',
      promptId: 'turn-2',
    });
    const checkpoint = parseHarnessCheckpointV1(
      (await session.authority.readCheckpointState())!,
    );
    expect(checkpoint.continuation.phase).toBe('await_action');
    expect(checkpoint.identity).toMatchObject({
      turnId: 'turn-2',
      promptId: 'turn-2',
    });
    await session.close();
  });

  // 【補足】未完了のターン（results_ready）に対して、別の turnId や promptId で承認待ちを始めようとすると
  // 拒否され、ログも状態も変わらないこと、同じターンとしてなら受理されることを検証する。
  it('refuses an approval that would change an unfinished turn', async () => {
    const session = await open(await createWorkspace());
    const handle = createManagedHarnessHandle(session);
    await handle.ensureRunnable();
    await handle.commitAwaitRuntimeBatch([await runtimeCommit(session)], {
      turnId: 'turn-1',
      promptId: 'turn-1',
    });
    await handle.resolveAwaitRuntime(
      'ex-1',
      await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from('{}', 'utf8'),
      ),
    );
    const sequence = session.authority.committedSequence;

    await expect(
      handle.commitDurableWait(waitCommit(await waitRefs(session)), {
        turnId: 'turn-2',
        promptId: 'turn-2',
      }),
    ).rejects.toThrow(/cannot change the current unfinished turn/);
    await expect(
      handle.commitDurableWait(waitCommit(await waitRefs(session)), {
        turnId: 'turn-1',
        promptId: 'turn-2',
      }),
    ).rejects.toThrow(/cannot change the current unfinished turn/);
    expect(session.authority.action('fc-1')).toBeUndefined();
    expect(session.authority.committedSequence).toBe(sequence);
    await expect(
      handle.commitDurableWait(waitCommit(await waitRefs(session)), {
        turnId: 'turn-1',
        promptId: 'turn-1',
      }),
    ).resolves.toMatchObject({ kind: 'durable_wait' });
    await session.close();
  });

  // 【補足】テイクオーバーした新アクティベーションが、引き継いだバッチの結果を消費すると
  // チェックポイントが自分のアクティベーションに切り替わり、同じターンの次のバッチをコミットできることを検証する。
  it('lets the activation that consumed a taken-over batch commit the next one', async () => {
    const session = await open(await createWorkspace());
    const previous = createManagedHarnessHandle(session);
    await previous.ensureRunnable();
    const turn = { turnId: 'turn-1', promptId: 'turn-1' };
    await previous.commitAwaitRuntimeBatch(
      [await runtimeCommit(session)],
      turn,
    );
    await previous.detach();
    await session.replaceActivation();
    const next = createManagedHarnessHandle(session);
    await next.resolveAwaitRuntime(
      'ex-1',
      await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from('{}', 'utf8'),
      ),
    );
    const consumed = await next.consumeRuntimeResults();
    expect(consumed?.identity.activationId).toBe(
      session.activation.activationId,
    );

    await expect(
      next.commitAwaitRuntimeBatch(
        [
          {
            ...(await runtimeCommit(session)),
            functionCallId: 'fc-2',
            executionCallId: 'ex-2',
            invocationBindingId: 'bind-2',
            modelMessageId: 'msg-2',
            attemptId: 'att-fc-2',
          },
        ],
        turn,
      ),
    ).resolves.toMatchObject({ kind: 'durable_wait' });
    await session.close();
  });

  // 【補足】上と対照的に、引き継いだバッチを消費していない（results_ready のまま）新アクティベーションは、
  // 前のアクティベーションの未完了ターンを続ける形で承認待ちを始められないことを検証する。
  it('refuses an approval in an unfinished turn from another activation', async () => {
    const session = await open(await createWorkspace());
    const previous = createManagedHarnessHandle(session);
    await previous.ensureRunnable();
    const turn = { turnId: 'turn-1', promptId: 'turn-1' };
    await previous.commitAwaitRuntimeBatch(
      [await runtimeCommit(session)],
      turn,
    );
    await previous.detach();
    await session.replaceActivation();
    const next = createManagedHarnessHandle(session);
    await next.resolveAwaitRuntime(
      'ex-1',
      await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from('{}', 'utf8'),
      ),
    );
    const sequence = session.authority.committedSequence;

    await expect(
      next.commitDurableWait(waitCommit(await waitRefs(session)), turn),
    ).rejects.toThrow(/cannot continue a prior activation/);
    expect(session.authority.action('fc-1')).toBeUndefined();
    expect(session.authority.committedSequence).toBe(sequence);
    await session.close();
  });
});

// 【補足】承認待ちに必要なリソース（選択肢、ツール呼び出し内容、モデルのルート）を publish して参照を返す。
async function waitRefs(session: ManagedSession): Promise<{
  optionsRef: ManagedSessionDurableRef;
  invocationRef: ManagedSessionDurableRef;
  routeRef: ManagedSessionDurableRef;
}> {
  return {
    optionsRef: await session.resources.publish(
      'managed-approval',
      Buffer.from('[]', 'utf8'),
    ),
    invocationRef: await session.resources.publish(
      'managed-invocation',
      Buffer.from('{"toolCallId":"fc-1"}', 'utf8'),
    ),
    routeRef: await session.resources.publish(
      'managed-route',
      Buffer.from('{"model":"qwen3-coder-plus"}', 'utf8'),
    ),
  };
}

// 【補足】ツール呼び出し（tool_call）由来の承認待ちコミット（requestId='fc-1'）を組み立てる。
// `Awaited<ReturnType<typeof waitRefs>>` は「waitRefs が返す Promise の中身の型」を表す型演算。
function waitCommit(
  refs: Awaited<ReturnType<typeof waitRefs>>,
): ManagedDurableWaitCommit {
  return {
    requestId: 'fc-1',
    kind: 'execute',
    source: 'tool_call',
    optionsRef: refs.optionsRef,
    inputRevision: 'rev-1',
    invocationRef: refs.invocationRef,
    attemptId: 'att-fc-1',
    routeRef: refs.routeRef,
  };
}

// 【補足】ユーザーが承認（allow）を決定したことを Authority に記録する（resolveAction で state=decided）。
async function decideAction(
  session: ManagedSession,
  requestId = 'fc-1',
): Promise<void> {
  const decisionRef = await session.resources.publish(
    'managed-decision',
    Buffer.from('{"optionId":"allow"}', 'utf8'),
  );
  await session.authority.resolveAction(
    {
      operation: 'resolveAction',
      commandId: `resolveAction:${requestId}`,
      sessionKey,
      contentDigest: decisionRef.digest,
    },
    { requestId, state: 'decided', decisionRef },
  );
}

// 【補足】read_file ツール 1 件（fc-1 / ex-1 / bind-1）の Runtime 実行待ちコミットを組み立てる。
// テストではこれをスプレッドで複製し、ID だけ変えて 2 件目以降を作る。
async function runtimeCommit(
  session: ManagedSession,
): Promise<ManagedAwaitRuntimeCommit> {
  return {
    functionCallId: 'fc-1',
    toolName: 'read_file',
    executionCallId: 'ex-1',
    invocationBindingId: 'bind-1',
    capabilityVersion: 'cap-1',
    policyVersion: 'pol-1',
    mediaVersion: null,
    modelMessageId: 'msg-1',
    partIndex: 0,
    ordinal: 0,
    inputDigest: DIGEST,
    progressCursor: null,
    attemptId: 'att-fc-1',
    routeRef: await session.resources.publish(
      'managed-route',
      Buffer.from('{"model":"qwen3-coder-plus"}', 'utf8'),
    ),
  };
}

// 【補足】ensureCheckpoint()（チェックポイントが無ければ before_model を作り、あればそれを返す）のテスト。
describe('ensureCheckpoint', () => {
  // 【補足】空のログでは before_model を作り、2 回目は同じチェックポイントを返す（冪等）ことを検証する。
  it('starts an empty log at before_model, and calls it idempotently', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    try {
      const harness = createManagedHarnessHandle(session);
      const checkpoint = await harness.ensureCheckpoint();
      expect(checkpoint.continuation.phase).toBe('before_model');
      const again = await harness.ensureCheckpoint();
      expect(again.identity.checkpointId).toBe(
        checkpoint.identity.checkpointId,
      );
    } finally {
      await session.close();
    }
  });

  // 【補足】解釈できないチェックポイントでは ManagedHarnessBlockedError を投げ、そのメッセージには
  // 認可処理（パーサー）自身の診断が残る（単なる 'missing_checkpoint' に置き換えない）ことを検証する。
  it('answers blocked with the authorization\u0027s own message on a checkpoint it cannot parse', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    try {
      const garbage = Buffer.from('{"v":2,"opaque":true}', 'utf8');
      await session.authority.commitCheckpoint(
        {
          operation: 'commitCheckpoint',
          commandId: 'opaque-checkpoint-1',
          sessionKey: session.authority.sessionHeader.sessionKey,
          contentDigest: createHash('sha256').update(garbage).digest('hex'),
        },
        { state: garbage, boundary: null },
        { class: 'harness', activation: session.activation },
      );
      const harness = createManagedHarnessHandle(session);
      const failure = harness.ensureCheckpoint();
      await expect(failure).rejects.toBeInstanceOf(ManagedHarnessBlockedError);
      // The parser diagnostic is kept, not rewritten to a bare reason.
      // パーサーの診断メッセージは保持され、理由コードだけに書き換えられない。
      const cause = await failure.catch((error: unknown) => error);
      expect(cause).toBeInstanceOf(ManagedHarnessBlockedError);
      expect((cause as ManagedHarnessBlockedError).message).not.toContain(
        'missing_checkpoint',
      );
    } finally {
      await session.close();
    }
  });
});

// 【補足】子エージェント待ちの run 1 件を作るヘルパー。overrides で functionCallId などを差し替えられる。
function agentWaitRun(
  childRunId: string,
  overrides: Partial<HarnessAgentWaitRun> = {},
): HarnessAgentWaitRun {
  return {
    childRunId,
    functionCallId: 'fc-1',
    toolName: 'agent',
    modelMessageId: 'msg-1',
    consumed: false,
    ...overrides,
  };
}

/** before_model → await_action(turn) → decided → model_output_committed. （承認待ちを経てモデル出力確定まで進めた状態を作るヘルパー） */
// 【補足】子エージェント待ち・コマンド待ちのテストの前提状態（model_output_committed）を作る。
// これらの待機は「モデル出力がコミットされた後」でないと開始できないため。
async function modelOutputCommittedTurn(
  session: ManagedSession,
  turn = { turnId: 'turn-1', promptId: 'turn-1' },
): Promise<{
  handle: ReturnType<typeof createManagedHarnessHandle>;
  turn: { turnId: string; promptId: string };
}> {
  const handle = createManagedHarnessHandle(session);
  await handle.ensureRunnable();
  await handle.commitDurableWait(waitCommit(await waitRefs(session)), turn);
  await decideAction(session);
  await handle.resolveDurableWait();
  return { handle, turn };
}

// 【補足】子エージェント待ち（commitAwaitAgent / resolveAwaitAgent）のテスト群。
describe('agent wait', () => {
  // 【補足】受付時に await_agent と durable_wait 境界がコミットされ、待機中はモデルを開始できないこと、
  // 同じ run 集合の再コミットは同じ境界を返すことを検証する。
  it('commits the wait at admission and replays the identical restated set', async () => {
    const session = await open(await createWorkspace());
    const { handle, turn } = await modelOutputCommittedTurn(session);
    const boundary = await handle.commitAwaitAgent(
      [agentWaitRun('run-1')],
      turn,
    );
    expect(boundary.kind).toBe('durable_wait');
    expect(session.authority.latestCheckpoint?.boundary).toBe(
      HARNESS_DURABLE_WAIT_BOUNDARY,
    );
    const parsed = parseHarnessCheckpointV1(
      (await session.authority.readCheckpointState())!,
    );
    expect(parsed.continuation.phase).toBe('await_agent');
    expect(parsed.agentWait?.runs).toMatchObject([
      { childRunId: 'run-1', functionCallId: 'fc-1', consumed: false },
    ]);
    // The model may not start while the agent wait is unresolved.
    // 子エージェント待ちが未解決の間はモデルを開始できない。
    await expect(handle.ensureRunnable()).rejects.toMatchObject({
      reason: 'invalid_state',
    });
    await expect(handle.requestBoundary()).resolves.toMatchObject({
      kind: 'durable_wait',
      checkpointId: boundary.checkpointId,
    });
    // A re-driven batch names the same run: identical restatement answers
    // the same boundary instead of minting a second wait.
    // 再実行されたバッチが同じ run を挙げた場合: 同一内容の再表明は、2 つ目の待機を作らず同じ境界を返す。
    const replayed = await handle.commitAwaitAgent(
      [agentWaitRun('run-1')],
      turn,
    );
    expect(replayed.checkpointId).toBe(boundary.checkpointId);
    await session.close();
  });

  // 【補足】異なる run での再コミットや、子エージェント待ち中の Runtime ディスパッチ、
  // 承認待ち中の子エージェント待ち開始が拒否されることを検証する（永続待ちは同時に 1 種類だけ）。
  it('refuses a conflicting restatement and an overlapping durable wait', async () => {
    const session = await open(await createWorkspace());
    const { handle, turn } = await modelOutputCommittedTurn(session);
    await handle.commitAwaitAgent([agentWaitRun('run-1')], turn);
    await expect(
      handle.commitAwaitAgent([agentWaitRun('run-2')], turn),
    ).rejects.toThrow(/different child runs/);
    await expect(
      handle.commitAwaitRuntime(await runtimeCommit(session)),
    ).rejects.toThrow(/must resolve before/);
    await session.close();

    // The mirror: an approval wait in progress excludes the agent wait.
    // 逆方向のケース: 進行中の承認待ちがあれば子エージェント待ちは開始できない。
    const second = await open(await createWorkspace());
    const handleTwo = createManagedHarnessHandle(second);
    await handleTwo.ensureRunnable();
    await handleTwo.commitDurableWait(waitCommit(await waitRefs(second)));
    await expect(
      handleTwo.commitAwaitAgent([agentWaitRun('run-1')], {
        turnId: 'turn-1',
        promptId: 'turn-1',
      }),
    ).rejects.toThrow(/must resolve before the agent wait/);
    await second.close();
  });

  // 【補足】未完了のターンと異なる turnId での子エージェント待ち開始は拒否されることを検証する。
  it('binds the wait to the current unfinished turn', async () => {
    const session = await open(await createWorkspace());
    const { handle } = await modelOutputCommittedTurn(session);
    await expect(
      handle.commitAwaitAgent([agentWaitRun('run-1')], {
        turnId: 'turn-2',
        promptId: 'turn-1',
      }),
    ).rejects.toThrow(/cannot change the current unfinished turn/);
    await session.close();
  });

  // 【補足】以下 4 件は再表明・バッチの不正パターンの検証: 重複と欠落、run の差し替え、空バッチ、
  // ID 重複や最初から取り込み済みの run。
  it('refuses a replay that duplicates one run and drops another', async () => {
    const session = await open(await createWorkspace());
    const { handle, turn } = await modelOutputCommittedTurn(session);
    await handle.commitAwaitAgent(
      [
        agentWaitRun('run-1'),
        agentWaitRun('run-2', { functionCallId: 'fc-2' }),
      ],
      turn,
    );
    // Cardinality matches and every restated run finds a mate — but the
    // stored run-2 never restated. R1-30's boundary validation refuses the
    // duplicate batch before the replay comparison can name the conflict:
    // either refusal is correct, the batch is rejected either way.
    //
    // 日本語
    // 件数は一致し、再表明された各 run にも対応相手が見つかるが、保存済みの run-2 は再表明されていない。
    // R1-30 の境界検証が、リプレイ比較で矛盾を指摘する前に重複バッチを拒否する。
    // どちらの拒否でも正しく、いずれにせよバッチは拒否される。
    await expect(
      handle.commitAwaitAgent(
        [agentWaitRun('run-1'), agentWaitRun('run-1')],
        turn,
      ),
    ).rejects.toThrow(/must be unique/);
    await session.close();
  });

  it('refuses a restated batch that swaps one run for another', async () => {
    const session = await open(await createWorkspace());
    const { handle, turn } = await modelOutputCommittedTurn(session);
    await handle.commitAwaitAgent(
      [
        agentWaitRun('run-1'),
        agentWaitRun('run-2', { functionCallId: 'fc-2' }),
      ],
      turn,
    );
    // A well-formed restatement that names run-3 instead of run-2: the
    // identical-set rule catches what the uniqueness rule cannot.
    // 形式は正しいが run-2 の代わりに run-3 を挙げた再表明: 一意性ルールでは捕まえられないものを、
    // 「同一集合でなければならない」ルールが捕まえる。
    await expect(
      handle.commitAwaitAgent(
        [
          agentWaitRun('run-1'),
          agentWaitRun('run-3', { functionCallId: 'fc-3' }),
        ],
        turn,
      ),
    ).rejects.toThrow(/different child runs/);
    await session.close();
  });

  it('refuses an empty batch before any authorization (R1-13)', async () => {
    const session = await open(await createWorkspace());
    const { handle, turn } = await modelOutputCommittedTurn(session);
    await expect(handle.commitAwaitAgent([], turn)).rejects.toThrow(
      /at least one run/,
    );
    await session.close();
  });

  it('refuses duplicate ids and already-consumed runs at the boundary (R1-30)', async () => {
    const session = await open(await createWorkspace());
    const { handle, turn } = await modelOutputCommittedTurn(session);
    // A duplicated childRunId: the parser's uniqueIds rule would brick the
    // checkpoint at the next read — the boundary refuses first.
    // childRunId の重複: パーサーの一意性ルールにより次回読み込み時にチェックポイントが使用不能（brick）になるので、
    // 境界（コミット時）で先に拒否する。
    await expect(
      handle.commitAwaitAgent(
        [agentWaitRun('run-1'), agentWaitRun('run-1')],
        turn,
      ),
    ).rejects.toThrow(/must be unique/);
    // A duplicated functionCallId across different runs: same refusal.
    // 異なる run 間での functionCallId の重複: 同様に拒否。
    await expect(
      handle.commitAwaitAgent(
        [
          agentWaitRun('run-1'),
          agentWaitRun('run-2', { functionCallId: 'fc-1' }),
        ],
        turn,
      ),
    ).rejects.toThrow(/must be unique/);
    // A run that claims it is already consumed: the durable-wait boundary
    // nothing could ever advance.
    // 最初から取り込み済みと主張する run: 何によっても前進させられない永続待ち境界になってしまうので拒否。
    await expect(
      handle.commitAwaitAgent(
        [agentWaitRun('run-1', { consumed: true })],
        turn,
      ),
    ).rejects.toThrow(/already consumed/);
    await session.close();
  });

  // 【補足】run を 1 件ずつ取り込み、全件そろった時点でだけ model_output_committed へ前進し、
  // モデル開始が再び可能になることを検証する。取り込みの再送は冪等。
  it('marks runs consumed and advances only once every run is consumed', async () => {
    const session = await open(await createWorkspace());
    const { handle, turn } = await modelOutputCommittedTurn(session);
    await handle.commitAwaitAgent(
      [
        agentWaitRun('run-1'),
        agentWaitRun('run-2', { functionCallId: 'fc-2' }),
      ],
      turn,
    );
    const partial = await handle.resolveAwaitAgent('run-1');
    expect(partial?.continuation.phase).toBe('await_agent');
    expect(partial?.agentWait?.runs).toMatchObject([
      { childRunId: 'run-1', consumed: true },
      { childRunId: 'run-2', consumed: false },
    ]);
    expect(session.authority.latestCheckpoint?.boundary).toBe(
      HARNESS_DURABLE_WAIT_BOUNDARY,
    );
    // A lost reply restates the resolve: consumed answers the same
    // checkpoint instead of minting another.
    // 応答が失われて resolve が再送された場合: 取り込み済みなので、新たに作らず同じチェックポイントを返す。
    const restated = await handle.resolveAwaitAgent('run-1');
    expect(restated?.identity.checkpointId).toBe(
      partial?.identity.checkpointId,
    );
    const advanced = await handle.resolveAwaitAgent('run-2');
    expect(advanced?.continuation.phase).toBe('model_output_committed');
    expect(advanced?.agentWait?.runs.every((run) => run.consumed)).toBe(true);
    expect(session.authority.latestCheckpoint?.boundary).toBeNull();
    // The model start gate opens again exactly at the advancement.
    // モデル開始のゲートは、前進したちょうどその時点で再び開く。
    await expect(handle.ensureRunnable()).resolves.toMatchObject({
      continuation: { phase: 'model_output_committed' },
    });
    await session.close();
  });

  // 【補足】テイクオーバー後に最後の取り込みで前進すると、チェックポイントが新アクティベーションを採用し、
  // 次の Runtime バッチをコミットできることを検証する。
  it('adopts the takeover activation when the wait advances past the last fold', async () => {
    const session = await open(await createWorkspace());
    const { handle, turn } = await modelOutputCommittedTurn(session);
    await handle.commitAwaitAgent([agentWaitRun('run-1')], turn);
    const previousActivation = session.activation;
    const takeover = await session.replaceActivation();
    expect(takeover.activationId).not.toBe(previousActivation.activationId);
    const successor = createManagedHarnessHandle(session);
    const advanced = await successor.resolveAwaitAgent('run-1');
    expect(advanced?.continuation.phase).toBe('model_output_committed');
    // The advance carries the takeover's identity, or the next tool batch
    // dies as work of the dead owner's activation.
    // 前進後のチェックポイントはテイクオーバー側の識別子を持つ。そうでなければ次のツールバッチは
    // 「停止した旧所有者のアクティベーションの作業」として拒否されてしまう。
    expect(advanced?.identity.activationId).toBe(takeover.activationId);
    const batch = await successor.commitAwaitRuntimeBatch([
      await runtimeCommit(session),
    ]);
    expect(batch.kind).toBe('durable_wait');
    await session.close();
  });

  // 【補足】待機の途中（一部だけ取り込み）では、テイクオーバー後でも待機を開始した（parking）
  // アクティベーションの識別子が保たれることを検証する。
  it('keeps the parking activation for a partial fold inside the wait', async () => {
    const session = await open(await createWorkspace());
    const { handle, turn } = await modelOutputCommittedTurn(session);
    await handle.commitAwaitAgent(
      [
        agentWaitRun('run-1'),
        agentWaitRun('run-2', { functionCallId: 'fc-2' }),
      ],
      turn,
    );
    const takeover = await session.replaceActivation();
    const successor = createManagedHarnessHandle(session);
    const partial = await successor.resolveAwaitAgent('run-1');
    expect(partial?.continuation.phase).toBe('await_agent');
    expect(partial?.identity.activationId).not.toBe(takeover.activationId);
    await session.close();
  });

  // 【補足】前進が旧アクティベーションで先に起きた後にテイクオーバーした場合でも、取り込みの再表明時に
  // 新アクティベーションを採用し、次の Runtime バッチが通ることを検証する。
  it('adopts the takeover activation on the carried all-consumed replay (R2-1)', async () => {
    const session = await open(await createWorkspace());
    const { handle, turn } = await modelOutputCommittedTurn(session);
    await handle.commitAwaitAgent([agentWaitRun('run-1')], turn);
    // The last fold lands first — under the dead owner's identity — and
    // only then does the takeover arrive (the mirror order of the case
    // above).
    // 最後の取り込みが先に（停止した旧所有者の識別子で）コミットされ、その後でテイクオーバーが来る
    // （上のケースと逆の順序）。
    const advanced = await handle.resolveAwaitAgent('run-1');
    expect(advanced?.continuation.phase).toBe('model_output_committed');
    expect(session.authority.latestCheckpoint?.boundary).toBeNull();
    const takeover = await session.replaceActivation();
    const successor = createManagedHarnessHandle(session);
    // The consumed restatement replays silently same-activation, but a
    // fresh one owes the Turn-bound commits its identity: adopting on the
    // replay is what the model's next Runtime batch rides.
    // 取り込み済みの再表明は、同じアクティベーションなら何もせず再生されるだけだが、新しいアクティベーションは
    // ターンに紐づくコミットに自分の識別子を与える必要がある。リプレイ時の採用（adopt）があって初めて、
    // モデルの次の Runtime バッチが通る。
    const restated = await successor.resolveAwaitAgent('run-1');
    expect(restated?.identity.activationId).toBe(takeover.activationId);
    expect(restated?.continuation.phase).toBe('model_output_committed');
    // The production shape: the batch carries the turn binding, exactly
    // like the live ToolTurn does — this is where an unadopted identity
    // throws "Runtime work cannot continue a prior activation."
    // 本番と同じ形: バッチは実際の ToolTurn と同様にターンの結び付きを持つ。識別子が採用されていなければ、
    // ここで "Runtime work cannot continue a prior activation." が投げられる。
    const batch = await successor.commitAwaitRuntimeBatch(
      [await runtimeCommit(session)],
      turn,
    );
    expect(batch.kind).toBe('durable_wait');
    await session.close();
  });

  // 【補足】採用処理中の読み取りエラーを握りつぶさず呼び出し元へ伝え、再試行で正常に採用できることを検証する。
  // vi.spyOn(...).mockImplementationOnce で 1 回だけ例外を投げさせている。
  it('surfaces the carried-adoption read fault instead of answering null (R2-9)', async () => {
    const session = await open(await createWorkspace());
    const { handle, turn } = await modelOutputCommittedTurn(session);
    await handle.commitAwaitAgent([agentWaitRun('run-1')], turn);
    await handle.resolveAwaitAgent('run-1');
    const takeover = await session.replaceActivation();
    const successor = createManagedHarnessHandle(session);
    // One hiccup, only on the adoption's own read: the swallowed shape
    // would answer null here and let the model round start anyway.
    // 採用処理自身の読み取りでだけ 1 回失敗させる。例外を握りつぶす実装だと、ここで null を返して
    // そのままモデルのラウンドを開始させてしまう。
    const hiccup = vi
      .spyOn(session.authority, 'harnessRunAuthorization')
      .mockImplementationOnce(async () => {
        throw new Error('store hiccup');
      });
    await expect(successor.resolveAwaitAgent('run-1')).rejects.toThrow(
      /store hiccup/,
    );
    expect(hiccup).toHaveBeenCalledTimes(1);
    hiccup.mockRestore();
    // The retry carries the adoption through and the next batch resolves.
    // 再試行では採用が完了し、次のバッチも解決できる。
    const adopted = await successor.resolveAwaitAgent('run-1');
    expect(adopted?.identity.activationId).toBe(takeover.activationId);
    const batch = await successor.commitAwaitRuntimeBatch(
      [await runtimeCommit(session)],
      turn,
    );
    expect(batch.kind).toBe('durable_wait');
    await session.close();
  });

  // 【補足】待機が無いときの resolveAwaitAgent は null（何もしない）、承認待ちなど別種の待機中は
  // エラーになることを検証する。
  it('resolves nothing outside the agent wait', async () => {
    const session = await open(await createWorkspace());
    const { handle } = await modelOutputCommittedTurn(session);
    // No wait at all: plain no-op.
    // 待機がまったく無い場合: 何もしない（no-op）。
    await expect(handle.resolveAwaitAgent('run-1')).resolves.toBeNull();
    await session.close();

    const awaiting = await open(await createWorkspace());
    const handleTwo = createManagedHarnessHandle(awaiting);
    await handleTwo.ensureRunnable();
    await handleTwo.commitDurableWait(waitCommit(await waitRefs(awaiting)));
    await expect(handleTwo.resolveAwaitAgent('run-1')).rejects.toThrow(
      /not an await_agent phase/,
    );
    await awaiting.close();
  });
});

// 【補足】コマンド待ちの run 1 件を作るヘルパー（folded=false は結果未取り込み）。
function commandWaitRun(
  commandId: string,
  overrides: Partial<HarnessCommandWaitRun> = {},
): HarnessCommandWaitRun {
  return {
    commandId,
    functionCallId: 'fc-1',
    toolName: 'task_update',
    modelMessageId: 'msg-1',
    folded: false,
    ...overrides,
  };
}

// 【補足】コマンド待ち（commitAwaitCommand / resolveAwaitCommand / markCommandWaitTimeout）のテスト群。
// 子エージェント待ちと同様の冪等性・排他性に加え、タイムアウト時のターンロック（commandLock）を検証する。
describe('command wait', () => {
  // 【補足】受付時に await_command と durable_wait 境界がコミットされ、待機中はモデルを開始できないこと、
  // 同じコマンド集合の再コミットは同じ境界を返すことを検証する。
  it('commits the wait at admission and replays the identical restated set', async () => {
    const session = await open(await createWorkspace());
    const { handle, turn } = await modelOutputCommittedTurn(session);
    const boundary = await handle.commitAwaitCommand(
      [commandWaitRun('cmd_1')],
      turn,
      { holdsWorkspaceMount: false },
    );
    expect(boundary.kind).toBe('durable_wait');
    expect(session.authority.latestCheckpoint?.boundary).toBe(
      HARNESS_DURABLE_WAIT_BOUNDARY,
    );
    const parsed = parseHarnessCheckpointV1(
      (await session.authority.readCheckpointState())!,
    );
    expect(parsed.continuation.phase).toBe('await_command');
    expect(parsed.commandWait?.runs).toMatchObject([
      { commandId: 'cmd_1', functionCallId: 'fc-1', folded: false },
    ]);
    expect(parsed.commandWait?.holdsWorkspaceMount).toBe(false);
    await expect(handle.ensureRunnable()).rejects.toMatchObject({
      reason: 'invalid_state',
    });
    await expect(handle.requestBoundary()).resolves.toMatchObject({
      kind: 'durable_wait',
      checkpointId: boundary.checkpointId,
    });
    const replayed = await handle.commitAwaitCommand(
      [commandWaitRun('cmd_1')],
      turn,
      { holdsWorkspaceMount: false },
    );
    expect(replayed.checkpointId).toBe(boundary.checkpointId);
    await session.close();
  });

  // 【補足】異なるコマンドでの再コミット、コマンド待ち中の Runtime ディスパッチ、承認待ち中のコマンド待ち開始、
  // 別ターンでの開始、ID 重複、最初から取り込み済みの run がすべて拒否されることを検証する。
  it('refuses a conflicting restatement, a sibling durable wait, and malformed batches', async () => {
    const session = await open(await createWorkspace());
    const { handle, turn } = await modelOutputCommittedTurn(session);
    await handle.commitAwaitCommand([commandWaitRun('cmd_1')], turn, {
      holdsWorkspaceMount: false,
    });
    await expect(
      handle.commitAwaitCommand([commandWaitRun('cmd_2')], turn, {
        holdsWorkspaceMount: false,
      }),
    ).rejects.toThrow(/different commands/);
    await expect(
      handle.commitAwaitRuntime(await runtimeCommit(session)),
    ).rejects.toThrow(/must resolve before/);
    await session.close();

    const second = await open(await createWorkspace());
    const handleTwo = createManagedHarnessHandle(second);
    await handleTwo.ensureRunnable();
    await handleTwo.commitDurableWait(waitCommit(await waitRefs(second)));
    await expect(
      handleTwo.commitAwaitCommand(
        [commandWaitRun('cmd_1')],
        { turnId: 'turn-1', promptId: 'turn-1' },
        { holdsWorkspaceMount: false },
      ),
    ).rejects.toThrow(/must resolve before the command wait/);
    await second.close();

    const third = await open(await createWorkspace());
    const handleFake = await modelOutputCommittedTurn(third);
    await expect(
      handleFake.handle.commitAwaitCommand(
        [commandWaitRun('cmd_1')],
        { turnId: 'turn-2', promptId: 'turn-1' },
        { holdsWorkspaceMount: false },
      ),
    ).rejects.toThrow(/cannot change the current unfinished turn/);
    await expect(
      handleFake.handle.commitAwaitCommand(
        [commandWaitRun('cmd_1'), commandWaitRun('cmd_1')],
        handleFake.turn,
        { holdsWorkspaceMount: false },
      ),
    ).rejects.toThrow(/must be unique/);
    await expect(
      handleFake.handle.commitAwaitCommand(
        [commandWaitRun('cmd_1', { folded: true })],
        handleFake.turn,
        { holdsWorkspaceMount: false },
      ),
    ).rejects.toThrow(/already folded/);
    await third.close();
  });

  // 【補足】コマンドを 1 件ずつ取り込み（fold）、再送は冪等、最後の取り込みで model_output_committed へ前進し、
  // その時点でテイクオーバー側のアクティベーションを採用することを検証する。
  it('marks calls folded, restates idempotently, and advances the activation only at the last fold', async () => {
    const session = await open(await createWorkspace());
    const { handle, turn } = await modelOutputCommittedTurn(session);
    await handle.commitAwaitCommand(
      [
        commandWaitRun('cmd_1'),
        commandWaitRun('cmd_2', { functionCallId: 'fc-2' }),
      ],
      turn,
      { holdsWorkspaceMount: true },
    );
    const partial = await handle.resolveAwaitCommand('cmd_1');
    expect(partial?.continuation.phase).toBe('await_command');
    expect(partial?.commandWait?.runs).toMatchObject([
      { commandId: 'cmd_1', folded: true },
      { commandId: 'cmd_2', folded: false },
    ]);
    expect(partial?.commandWait?.holdsWorkspaceMount).toBe(true);
    expect(session.authority.latestCheckpoint?.boundary).toBe(
      HARNESS_DURABLE_WAIT_BOUNDARY,
    );
    const restated = await handle.resolveAwaitCommand('cmd_1');
    expect(restated?.identity.checkpointId).toBe(
      partial?.identity.checkpointId,
    );
    const takeover = await session.replaceActivation();
    const successor = createManagedHarnessHandle(session);
    const advanced = await successor.resolveAwaitCommand('cmd_2');
    expect(advanced?.continuation.phase).toBe('model_output_committed');
    expect(advanced?.commandWait?.runs.every((run) => run.folded)).toBe(true);
    expect(advanced?.identity.activationId).toBe(takeover.activationId);
    expect(session.authority.latestCheckpoint?.boundary).toBeNull();
    // The carried all-folded group replays silently under the same
    // activation; a fresh activation would owe the replay its identity.
    // 引き継がれた全件取り込み済みグループは、同じアクティベーションなら何もせず再生される。
    // 新しいアクティベーションであれば、リプレイ時に自分の識別子を与える必要がある。
    const replayed = await successor.resolveAwaitCommand('cmd_1');
    expect(replayed?.identity.activationId).toBe(takeover.activationId);
    expect(replayed?.identity.checkpointId).toBe(
      advanced?.identity.checkpointId,
    );
    await session.close();
  });

  // 【補足】タイムアウト付きの取り込みで commandLock が刻まれ、テイクオーバー後もロックが残ることを検証する。
  it('stamps the timeout lock on the fold that carried it and keeps it past a takeover', async () => {
    const session = await open(await createWorkspace());
    const { handle, turn } = await modelOutputCommittedTurn(session);
    await handle.commitAwaitCommand([commandWaitRun('cmd_1')], turn, {
      holdsWorkspaceMount: false,
    });
    const folded = await handle.resolveAwaitCommand('cmd_1', {
      timedOut: true,
    });
    expect(folded?.commandLock).toEqual({ turnId: turn.turnId });
    expect(folded?.continuation.phase).toBe('model_output_committed');
    await session.replaceActivation();
    const settled = await session.authority.harnessRunAuthorization();
    if (settled.status !== 'runnable')
      throw new Error(`expected runnable, got ${settled.status}`);
    expect(settled.checkpoint.commandLock).toEqual({ turnId: turn.turnId });
    await session.close();
  });

  // The lock is the Turn's, not the wait group's (decision 4): the Turn's
  // next command batch replaces the group and its Runtime work clears it,
  // and a takeover at either point must still find the Turn locked.
  // ロックは待機グループではなくターンに属する（decision 4）。ターンの次のコマンドバッチはグループを置き換え、
  // Runtime 作業はグループを消すが、どちらの時点でテイクオーバーしてもターンはロックされたままでなければならない。
  // 【補足】ロックが、同じターンの次のコマンドバッチや Runtime 作業を経ても、またテイクオーバーをまたいでも
  // 維持されることを検証する。harnessRunAuthorization() で現在のチェックポイントを直接読んで確認している。
  it("keeps the timeout lock across the Turn's next command batch and its Runtime work", async () => {
    const session = await open(await createWorkspace());
    const { handle, turn } = await modelOutputCommittedTurn(session);
    await handle.commitAwaitCommand([commandWaitRun('cmd_1')], turn, {
      holdsWorkspaceMount: false,
    });
    await handle.markCommandWaitTimeout();
    await handle.resolveAwaitCommand('cmd_1', { timedOut: true });
    // The next batch parks afresh — and dies before its refusal folds.
    // 次のバッチは新たに待機に入り、その拒否結果が取り込まれる前にプロセスが停止する（という想定）。
    const parked = await handle.commitAwaitCommand(
      [commandWaitRun('cmd_2', { functionCallId: 'fc-2' })],
      turn,
      { holdsWorkspaceMount: false },
    );
    expect(parked.kind).toBe('durable_wait');
    await session.replaceActivation();
    const successor = createManagedHarnessHandle(session);
    const fresh = await session.authority.harnessRunAuthorization();
    if (fresh.status !== 'runnable')
      throw new Error(`expected runnable, got ${fresh.status}`);
    expect(fresh.checkpoint.commandWait?.runs[0]?.commandId).toBe('cmd_2');
    expect(fresh.checkpoint.commandLock).toEqual({ turnId: turn.turnId });
    await successor.resolveAwaitCommand('cmd_2');
    // Ordinary Runtime work of the same Turn clears the wait group.
    // 同じターンの通常の Runtime 作業はコマンド待ちグループを消す（ロックは残る）。
    await successor.commitAwaitRuntime(await runtimeCommit(session));
    const runtime = await session.authority.harnessRunAuthorization();
    if (runtime.status !== 'runnable')
      throw new Error(`expected runnable, got ${runtime.status}`);
    expect(runtime.checkpoint.continuation.phase).toBe('await_runtime');
    expect(runtime.checkpoint.commandWait).toBeNull();
    expect(runtime.checkpoint.commandLock).toEqual({ turnId: turn.turnId });
    await session.replaceActivation();
    const after = await session.authority.harnessRunAuthorization();
    if (after.status !== 'runnable')
      throw new Error(`expected runnable, got ${after.status}`);
    expect(after.checkpoint.commandLock).toEqual({ turnId: turn.turnId });
    await session.close();
  });

  // 【補足】markCommandWaitTimeout はタイムアウト検知時点でロックだけを刻み、どの run も取り込まず
  // await_command のまま維持すること、再呼び出しは冪等であることを検証する。
  it('stamps the timeout lock at detection time without folding any run', async () => {
    const session = await open(await createWorkspace());
    const { handle, turn } = await modelOutputCommittedTurn(session);
    await handle.commitAwaitCommand(
      [
        commandWaitRun('cmd_1'),
        commandWaitRun('cmd_2', { functionCallId: 'fc-2' }),
      ],
      turn,
      { holdsWorkspaceMount: false },
    );
    const stamped = await handle.markCommandWaitTimeout();
    expect(stamped?.commandLock).toEqual({ turnId: turn.turnId });
    expect(stamped?.commandWait?.runs.every((run) => !run.folded)).toBe(true);
    expect(stamped?.continuation.phase).toBe('await_command');
    // Restating on an already-stamped group answers the same checkpoint.
    // 既に刻印済みのグループで再度呼んでも、同じチェックポイントを返す（冪等）。
    const restated = await handle.markCommandWaitTimeout();
    expect(restated?.identity.checkpointId).toBe(
      stamped?.identity.checkpointId,
    );
    await session.close();
  });

  // 【補足】待機が無いときの resolveAwaitCommand は null、承認待ちなど別種の待機中はエラーになることを検証する。
  it('resolves nothing outside the command wait', async () => {
    const session = await open(await createWorkspace());
    const { handle } = await modelOutputCommittedTurn(session);
    await expect(handle.resolveAwaitCommand('cmd_1')).resolves.toBeNull();
    await session.close();

    const awaiting = await open(await createWorkspace());
    const handleTwo = createManagedHarnessHandle(awaiting);
    await handleTwo.ensureRunnable();
    await handleTwo.commitDurableWait(waitCommit(await waitRefs(awaiting)));
    await expect(handleTwo.resolveAwaitCommand('cmd_1')).rejects.toThrow(
      /not an await_command phase/,
    );
    await awaiting.close();
  });
});
