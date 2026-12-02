/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-runtime-tool-v3-routes.ts の
// registerManagedRuntimeToolV3Routes()（Tool v3 プロトコル: 出力キャプチャ付きの Shell / Monitor
// 実行を /internal/managed-runtime/v3/{execute,status,cancel,acknowledge} で受ける内部 HTTP ルート）
// の結合テスト。実際の Managed Session（core の managed-runtime: 実行イベントのジャーナル、
// ハーネスのチェックポイント、結果セグメントストア）を一時ディレクトリ上に組み立て、Express サーバー
// を立てて fetch で叩く。主に次を検証する:
//   - 契約フィクスチャ（core/src/managed-runtime/contracts/managed-tool-result-v1.fixtures.json）の
//     不正リクエストが 400 になること、引数の食い違いで 409 になること
//   - Shell の結果がセッションへ tool.receipt として記録され、status / acknowledge が元の受領に紐づくこと
//   - セグメント保存失敗時に副作用を再実行しないこと
//   - 子プロセス（managed-runtime-tool-v3-host.test-helper.ts）として動かした本物のワーカーホストが
//     終了・クラッシュした後の永続データの扱い

import { createServer, type Server } from 'node:http';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetManagedRuntimeDispatchGatesForTest } from '@qwen-code/qwen-code-core/managed-runtime/managed-runtime-dispatch-gate.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { LocalToolResultSegmentStore } from '@qwen-code/qwen-code-core/managed-runtime/local-managed-tool-result-store.js';
import { LocalShellResultSession } from '@qwen-code/qwen-code-core/managed-runtime/local-shell-result-session.js';
import { LocalShellResultCapture } from '@qwen-code/qwen-code-core/managed-runtime/local-shell-result-capture.js';
import { parseToolResultManifestBytes } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import {
  createNextTurnReadyHarnessCheckpoint,
  encodeHarnessCheckpointV1,
  parseHarnessCheckpointV1,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import { SessionWriterLease } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import type { ToolResultSegmentStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result-store.js';
import {
  createManagedToolSet,
  ManagedToolExecutor,
} from './managed-runtime-tool-executor.js';
import { registerManagedRuntimeToolRoutes } from './managed-runtime-tool-routes.js';
import { registerManagedRuntimeToolV3Routes } from './managed-runtime-tool-v3-routes.js';

// 【補足】全テスト共通のフィクスチャ。identity はキャプチャ（出力記録）の識別子で、
// invocationDigest は Shell 入力 JSON の SHA-256。reference の argsDigest にも同じ値を使い、
// 「同じ呼び出し」であることを両者で一致させている。headers はワーカー内部ルートの認証
// （Bearer トークン + リース ID / エポック）に必要なヘッダー一式。
const sessionKey = {
  tenantId: 'tenant-a',
  workspaceId: 'workspace-a',
  sessionId: 'session-a',
};
const shellCommand = 'printf hello';
const identity = {
  tenantId: sessionKey.tenantId,
  sessionId: sessionKey.sessionId,
  turnId: 'turn-a',
  executionCallId: 'execution-a',
  callId: 'call-a',
  invocationDigest: createHash('sha256')
    .update(JSON.stringify({ command: shellCommand }))
    .digest('hex'),
  bindingGeneration: '1',
  captureId: 'capture-a',
  revision: 1,
};
const reference = {
  sessionId: 'runtime-session-a',
  promptId: 'turn-a',
  callId: 'call-a',
  argsDigest: identity.invocationDigest,
};
const headers = {
  authorization: 'Bearer test-token',
  'cache-control': 'no-store',
  'content-type': 'application/json',
  'x-qwen-managed-lease-id': 'lease-a',
  'x-qwen-managed-lease-epoch': '1',
};

let server: Server | undefined;
let store: LocalToolResultSegmentStore | undefined;
let lease: SessionWriterLease | undefined;
let session: ManagedSession | undefined;
let executor: ManagedToolExecutor | undefined;
let root: string | undefined;
// 【補足】各テスト前にディスパッチゲート（同時実行制御用のプロセス内グローバル状態）を初期化し、
// 各テスト後に executor → HTTP サーバー → ストア → セッション（またはリース）→ 一時ディレクトリ
// の順に後片付けする。セッションを開いていればリースはセッション側が解放する。
beforeEach(resetManagedRuntimeDispatchGatesForTest);
afterEach(async () => {
  await executor?.close();
  if (server)
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  await store?.close();
  if (session) {
    await session.close();
    await session.releaseActivation();
    await session.authority.close();
  } else {
    await lease?.release();
  }
  if (root) await fs.rm(root, { recursive: true, force: true });
  server = undefined;
  store = undefined;
  lease = undefined;
  session = undefined;
  executor = undefined;
  root = undefined;
});

describe('Tool v3 local worker routes', () => {
  // 【補足】v3 ルート全体の正常系と主要な拒否系を一通り通すテスト。手順:
  //   1. 書き込みリースを取得し、セグメントストア・リソースストア・Managed Session を開く
  //   2. ターン完了 → tool.intent イベント追記 → commitAwaitRuntime で「ランタイムの Shell 結果待ち」
  //      状態のチェックポイントを作る（実際のエージェントループが Shell をワーカーへ委ねる直前の状態）
  //   3. v3 ルートと v2 ルートを同じ executor で登録した Express サーバーを起動
  //   4. 契約フィクスチャの不正リクエストがすべて 400 になること
  //   5. intent と異なる引数での execute は 409 で、コマンド（touch）も実行されないこと
  //   6. 正しい execute は 200・settled・committed になり、tool.receipt イベントの resultRef が
  //      manifest と一致し、チェックポイントが results_ready へ進むこと
  //   7. v3 で実行した呼び出しを v2 の status / cancel で照会すると 409（プロトコル混在の禁止）
  //   8. acknowledge は受領内容が一致するときだけ 200、manifest 欠落や historyRevision 違いは 409、
  //      ACK 後に別引数で execute し直すのも 409 になること
  it('executes one Shell and binds status and ACK to the original receipt', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-tool-v3-'));
    const executionCallId = path.basename(root);
    const runtimeBaseDir = path.join(root, 'runtime');
    const transcriptPath = path.join(
      runtimeBaseDir,
      'chats',
      'session-a.jsonl',
    );
    await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
    lease = await LocalManagedSessionAuthority.acquireWriter({
      runtimeBaseDir,
      sessionId: sessionKey.sessionId,
      transcriptPath,
    });
    store = await LocalToolResultSegmentStore.openWritable({
      lease,
      sessionKey,
    });
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir,
      sessionKey,
    });
    session = await openManagedSession({
      runtimeBaseDir,
      sessionId: sessionKey.sessionId,
      transcriptPath,
      sessionKey,
      cwd: root,
      version: 'test',
      workerId: 'worker-a',
      activationLeaseDurationMs: 60_000,
      lease,
      resourceStore: resources,
      create: {
        definitionRef: await resources.publish(
          'managed-definition',
          Buffer.from('{}'),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-root',
          Buffer.from('{}'),
        ),
        createdBy: 'test',
      },
    });
    const command = (operation: string, commandId: string) => ({
      operation,
      commandId,
      sessionKey,
      contentDigest: '9'.repeat(64),
    });
    const harness = createManagedHarnessHandle(session);
    await harness.ensureRunnable();
    const turnResult = await resources.publish(
      'managed-turn-result',
      Buffer.from(
        JSON.stringify({
          uuid: 'rec-turn-a',
          parentUuid: null,
          sessionId: sessionKey.sessionId,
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
    );
    await session.authority.commitTurnComplete(
      command('settleTurn', 'settle-a'),
      {
        turn: {
          turnId: 'turn-a',
          outcome: 'completed',
          stopReason: 'end_turn',
          resultRef: turnResult,
          occurredAt: 1,
          eventId: 'turn:a',
        },
        boundary: 'turn_complete',
        state: (checkpointIdentity, previous) =>
          encodeHarnessCheckpointV1(
            createNextTurnReadyHarnessCheckpoint({
              previous,
              ...checkpointIdentity,
              activationId: session!.activation.activationId,
              turnId: 'turn-a',
              promptId: 'turn-a',
            }),
          ),
      },
      { class: 'harness', activation: session.activation },
    );
    const argsRef = await resources.publish(
      'managed-tool-args',
      Buffer.from(JSON.stringify({ command: shellCommand })),
    );
    const definitionRef = await resources.publish(
      'managed-tool-definition',
      Buffer.from('{}'),
    );
    await session.authority.appendExecutionEvent(
      command('recordToolIntent', 'intent-a'),
      (sequence) => ({
        v: 1,
        sequence,
        eventId: 'intent:a',
        sessionKey,
        kind: 'tool.intent',
        occurredAt: 1,
        subject: {
          type: 'activation',
          scopeId: session!.activation.activationId,
          activationId: session!.activation.activationId,
          epoch: session!.activation.epoch,
        },
        payload: {
          executionCallId,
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
      functionCallId: identity.callId,
      toolName: 'run_shell_command',
      executionCallId,
      invocationBindingId: 'binding-a',
      capabilityVersion: 'cap-a',
      policyVersion: 'policy-a',
      mediaVersion: null,
      modelMessageId: 'model-a',
      partIndex: 0,
      ordinal: 0,
      inputDigest: identity.invocationDigest,
      progressCursor: null,
      attemptId: 'attempt-a',
      routeRef: await resources.publish('managed-route', Buffer.from('{}')),
    });
    const publisher = new LocalShellResultSession(
      session,
      store,
      '1',
      lease,
      reference.sessionId,
    );
    const toolSet = createManagedToolSet(root, 'runtime-session-a');
    executor = new ManagedToolExecutor(async () => toolSet, publisher);
    const app = express();
    registerManagedRuntimeToolV3Routes(
      app,
      { token: 'test-token', leaseId: 'lease-a', epoch: 1 },
      executor,
    );
    registerManagedRuntimeToolRoutes(
      app,
      {
        token: 'test-token',
        leaseId: 'lease-a',
        epoch: 1,
        runtimeIncarnation: 'incarnation-a',
      },
      executor,
    );
    server = createServer(app);
    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve),
    );
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = async (operation: string, body: Record<string, unknown>) =>
      fetch(`${origin}/internal/managed-runtime/v3/${operation}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          protocolVersion: 3,
          toolResult: 'managed-tool-result/1',
          reference,
          ...body,
        }),
      });
    const fixtures = JSON.parse(
      await fs.readFile(
        path.resolve(
          path.dirname(fileURLToPath(import.meta.url)),
          '../../../core/src/managed-runtime/contracts/managed-tool-result-v1.fixtures.json',
        ),
        'utf8',
      ),
    ) as {
      requestCases: Array<{
        id: string;
        route: string;
        body: Record<string, unknown>;
        valid: boolean;
      }>;
    };
    for (const fixture of fixtures.requestCases.filter((item) => !item.valid)) {
      const response = await fetch(
        `${origin}/internal/managed-runtime/v3/${fixture.route}`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(fixture.body),
        },
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        code: 'managed_runtime_attestation_invalid',
      });
    }
    const marker = path.join(root, 'wrong-args-ran');
    expect(
      (
        await post('execute', {
          toolName: 'run_shell_command',
          input: { command: `touch ${JSON.stringify(marker)}` },
          capture: {
            tenantId: sessionKey.tenantId,
            sessionId: sessionKey.sessionId,
            turnId: 'turn-a',
            executionCallId,
            bindingGeneration: '1',
            capturePolicy: 'complete_required',
          },
        })
      ).status,
    ).toBe(409);
    await expect(fs.access(marker)).rejects.toThrow();
    const execute = await post('execute', {
      toolName: 'run_shell_command',
      input: { command: shellCommand },
      capture: {
        tenantId: sessionKey.tenantId,
        sessionId: sessionKey.sessionId,
        turnId: 'turn-a',
        executionCallId,
        bindingGeneration: '1',
        capturePolicy: 'complete_required',
      },
    });
    expect(execute.status).toBe(200);
    const settled = await execute.json();
    expect(settled).toMatchObject({
      protocolVersion: 3,
      state: 'settled',
      result: {
        executionStatus: 'success',
        capture: { captureStatus: 'complete', deliveryStatus: 'committed' },
      },
    });
    const receiptEvent = session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .find((event) => event.kind === 'tool.receipt');
    expect(receiptEvent).toBeDefined();
    expect(receiptEvent?.payload['resultRef']).toEqual(
      settled.result.capture.manifest,
    );
    expect(
      parseHarnessCheckpointV1((await session.authority.readCheckpointState())!)
        .continuation.phase,
    ).toBe('results_ready');
    const status = await post('status', { afterSequence: 0 });
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({
      state: 'settled',
      result: { capture: { deliveryStatus: 'committed' } },
    });
    for (const operation of ['status', 'cancel']) {
      const v2 = await fetch(
        `${origin}/internal/managed-runtime/v2/${operation}`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ protocolVersion: 2, reference }),
        },
      );
      expect(v2.status).toBe(409);
      expect(await v2.json()).toMatchObject({
        code: 'managed_runtime_identity_conflict',
      });
    }
    const receipt = {
      executionCallId,
      manifest: settled.result.capture.manifest,
      deliveryStatus: 'committed',
      historyRevision: receiptEvent!.sequence,
    };
    expect(
      (
        await post('acknowledge', {
          receipt: { ...receipt, manifest: null, historyRevision: null },
        })
      ).status,
    ).toBe(409);
    expect((await post('acknowledge', { receipt })).status).toBe(200);
    const changedAck = await post('acknowledge', {
      receipt: { ...receipt, historyRevision: receipt.historyRevision + 1 },
    });
    expect(changedAck.status).toBe(409);
    expect(await changedAck.json()).toMatchObject({
      code: 'managed_tool_result_conflict',
    });
    expect(
      (
        await post('execute', {
          toolName: 'run_shell_command',
          input: { command: 'printf changed' },
          capture: {
            tenantId: sessionKey.tenantId,
            sessionId: sessionKey.sessionId,
            turnId: 'turn-a',
            executionCallId,
            bindingGeneration: '1',
            capturePolicy: 'complete_required',
          },
        })
      ).status,
    ).toBe(409);
  }, 30_000);

  // 【補足】出力セグメントの publish が常に ENOSPC で失敗するストアを使い、次を検証する:
  //   - 同じ呼び出しの同時 2 件（入力・capture のキー順だけ違う）は 1 回だけ実行され同じ結果を共有する
  //   - キャプチャは unavailable / blocked になっても Shell 自体は success で、再送や status 照会で
  //     コマンドが再実行されない（マーカーファイルへの追記は 'x' の 1 回だけ）
  //   - 受領（accept）自体が失敗した別呼び出しは unknown になり、その再送でも再実行されない
  //     （追記は合計 'xx' の 2 回まで）。Session は「未完了の作業あり」に留まらない
  it('does not rerun a Shell side effect after segment storage fails', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-tool-v3-fault-'));
    const runtimeBaseDir = path.join(root, 'runtime');
    const transcriptPath = path.join(
      runtimeBaseDir,
      'chats',
      'session-a.jsonl',
    );
    await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
    lease = await SessionWriterLease.acquire({
      runtimeBaseDir,
      sessionId: sessionKey.sessionId,
      transcriptPath,
    });
    store = await LocalToolResultSegmentStore.openWritable({
      lease,
      sessionKey,
    });
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir,
      sessionKey,
    });
    const failingStore: ToolResultSegmentStore = {
      publish: async () => {
        throw new Error('ENOSPC');
      },
      seal: (request) => store!.seal(request),
      prefix: (request) => store!.prefix(request),
      readRange: (request) => store!.readRange(request),
      close: () => store!.close(),
    };
    const marker = path.join(root, 'effects');
    const command = `printf x >> ${JSON.stringify(marker)}; head -c 1048576 /dev/zero`;
    const input = { command, is_background: false };
    const digest = managedToolDigest(input);
    const originalReference = { ...reference, argsDigest: digest };
    const request = {
      reference: originalReference,
      toolName: 'run_shell_command',
      input,
      capture: {
        tenantId: sessionKey.tenantId,
        sessionId: sessionKey.sessionId,
        turnId: 'turn-a',
        executionCallId: identity.executionCallId,
        bindingGeneration: '1',
        capturePolicy: 'complete_required' as const,
      },
    };
    const outcomeRef = await resources.publish(
      'managed-tool-outcome',
      Buffer.from('{}'),
    );
    let receiptFails = false;
    executor = new ManagedToolExecutor(
      async () => createManagedToolSet(root!, 'runtime-session-a'),
      {
        prepare: async ({ reference: call, capture }) => {
          const captureIdentity = {
            ...identity,
            callId: call.callId,
            executionCallId: capture.executionCallId,
            captureId: `capture-${call.callId}`,
            invocationDigest: digest,
          };
          return {
            identity: captureIdentity,
            sink: new LocalShellResultCapture(
              failingStore,
              resources,
              captureIdentity,
            ),
          };
        },
        accept: async (_identity, envelope) => {
          if (receiptFails) throw new Error('receipt unavailable');
          return {
            executionCallId: identity.executionCallId,
            manifest: envelope.capture?.manifest ?? null,
            deliveryStatus: 'blocked',
            historyRevision: null,
            outcomeRef,
          };
        },
      },
    );
    const [first, concurrent] = await Promise.all([
      executor.executeV3(request),
      executor.executeV3({
        ...request,
        input: { is_background: false, command },
        capture: {
          capturePolicy: 'complete_required',
          bindingGeneration: '1',
          executionCallId: identity.executionCallId,
          turnId: 'turn-a',
          sessionId: sessionKey.sessionId,
          tenantId: sessionKey.tenantId,
        },
      }),
    ]);
    expect(concurrent).toEqual(first);
    expect(first).toMatchObject({
      state: 'settled',
      result: {
        executionStatus: 'success',
        capture: { captureStatus: 'unavailable', deliveryStatus: 'blocked' },
      },
    });
    expect(await fs.readFile(marker, 'utf8')).toBe('x');
    expect(await executor.executeV3(request)).toEqual(first);
    expect(executor.statusV3(originalReference)).toEqual(first);
    expect(await fs.readFile(marker, 'utf8')).toBe('x');
    receiptFails = true;
    const receiptFailure = {
      ...request,
      reference: { ...originalReference, callId: 'call-b' },
      capture: { ...request.capture, executionCallId: 'execution-b' },
    };
    const unknown = await executor.executeV3(receiptFailure);
    expect(unknown.state).toBe('unknown');
    expect(executor.hasActiveSession(originalReference.sessionId)).toBe(false);
    expect(await executor.executeV3(receiptFailure)).toEqual(unknown);
    expect(await fs.readFile(marker, 'utf8')).toBe('xx');
  }, 30_000);

  // 【補足】managed-runtime-tool-v3-host.test-helper.ts を tsx 付きの子プロセスとして fork し、
  // 100 MiB の stdout を出す Shell を実際に実行・コミットさせる。子が正常終了した後、別ワーカー
  // （worker-b）としてセッションとストアを開き直し、記録済みの受領（committed）と manifest、
  // stdout の長さ・SHA-256・末尾 5 バイトの読み出しが一致することを検証する
  // （プロセスをまたいで永続化された結果を再読できること）。IPC（process.send / 'message'）で結果を受け取る。
  it('reopens the committed 100 MiB after the real worker host exits', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-tool-v3-host-'));
    const helper = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      'managed-runtime-tool-v3-host.test-helper.ts',
    );
    const child = fork(helper, [], {
      execArgv: ['--import', 'tsx'],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let hostResult: {
      status: string;
      manifestRef: Awaited<
        ReturnType<LocalManagedSessionResourceStore['publish']>
      >;
      identity: Parameters<LocalShellResultSession['recorded']>[0];
      historyRevision: number;
    };
    try {
      hostResult = await new Promise((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error('child host timed out')),
          60_000,
        );
        child.once('message', (message) => {
          clearTimeout(timeout);
          resolve(message as typeof hostResult);
        });
        child.once('error', reject);
        child.once('exit', (code) => {
          clearTimeout(timeout);
          reject(new Error(`child host exited before reporting: ${code}`));
        });
        child.send({ root });
      });
      if (child.exitCode === null) {
        await new Promise<void>((resolve, reject) =>
          child.once('exit', (code) =>
            code === 0
              ? resolve()
              : reject(new Error(`child host exited ${code}`)),
          ),
        );
      }
      expect(hostResult.status).toBe('ok');
    } finally {
      if (child.exitCode === null) child.kill();
    }
    const runtimeBaseDir = path.join(root, 'runtime');
    const transcriptPath = path.join(
      runtimeBaseDir,
      'chats',
      'session-a.jsonl',
    );
    lease = await LocalManagedSessionAuthority.acquireWriter({
      runtimeBaseDir,
      sessionId: sessionKey.sessionId,
      transcriptPath,
    });
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir,
      sessionKey,
    });
    session = await openManagedSession({
      runtimeBaseDir,
      sessionId: sessionKey.sessionId,
      transcriptPath,
      sessionKey,
      cwd: root,
      version: 'test',
      workerId: 'worker-b',
      activationLeaseDurationMs: 60_000,
      lease,
      resourceStore: resources,
    });
    store = await LocalToolResultSegmentStore.openReadOnly({
      runtimeBaseDir,
      sessionKey,
    });
    const coordinator = new LocalShellResultSession(
      session,
      store,
      '1',
      lease,
      'runtime-session-a',
    );
    expect(await coordinator.recorded(hostResult.identity)).toMatchObject({
      executionCallId: 'execution-a',
      deliveryStatus: 'committed',
      historyRevision: hostResult.historyRevision,
      manifest: hostResult.manifestRef,
    });
    const manifest = parseToolResultManifestBytes(
      await resources.read(hostResult.manifestRef),
    );
    const stdout = manifest.contents.find(
      (entry) => entry.streamId === 'stdout',
    );
    const expectedHash = createHash('sha256');
    const unit = Buffer.alloc(1024 * 1024, 0x91);
    for (let index = 0; index < 100; index++) expectedHash.update(unit);
    expect(stdout?.byteLength).toBe(100 * 1024 * 1024);
    expect(stdout?.digest).toBe(expectedHash.digest('hex'));
    expect(
      await store.readRange({
        manifestRef: hostResult.manifestRef,
        expectedIdentity: hostResult.identity,
        streamId: 'stdout',
        offset: 100 * 1024 * 1024 - 5,
        length: 5,
      }),
    ).toEqual({ status: 'ok', result: Buffer.alloc(5, 0x91) });
  }, 120_000);

  // 【補足】子ホストに crashBeforeReceipt を指示し、出力の封印（seal）後・受領記録前に SIGKILL で
  // 落とさせる。その後、封印済みの 100 MiB のセグメントはストアに残っているが、トランスクリプトに
  // tool.receipt は無く、チェックポイントは await_runtime のまま。recorded() は null を返し、
  // 同じ呼び出しの prepare も「before dispatch」で拒否される（受領の無い結果を後から採用しない）
  // ことを検証する。captureId は sessionKey・executionCallId・世代から決定的に導出される。
  it('keeps sealed bytes without admitting an unreceipted result after host death', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-tool-v3-crash-'));
    const helper = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      'managed-runtime-tool-v3-host.test-helper.ts',
    );
    const child = fork(helper, [], {
      execArgv: ['--import', 'tsx'],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    try {
      const signal = await new Promise<NodeJS.Signals | null>(
        (resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error('child host crash timed out')),
            60_000,
          );
          child.once('exit', (_code, stoppedBy) => {
            clearTimeout(timeout);
            resolve(stoppedBy);
          });
          child.once('error', reject);
          child.send({ root, crashBeforeReceipt: true });
        },
      );
      expect(signal).toBe('SIGKILL');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    const runtimeBaseDir = path.join(root, 'runtime');
    store = await LocalToolResultSegmentStore.openReadOnly({
      runtimeBaseDir,
      sessionKey,
    });
    const captureId = createHash('sha256')
      .update(JSON.stringify([sessionKey, 'execution-a', '1']))
      .digest('hex')
      .slice(0, 32);
    const prefix = await store.prefix({ captureId, streamId: 'stdout' });
    const expectedHash = createHash('sha256');
    const unit = Buffer.alloc(1024 * 1024, 0x91);
    for (let index = 0; index < 100; index++) expectedHash.update(unit);
    expect(prefix).toEqual({
      status: 'ok',
      result: {
        sealed: true,
        segmentCount: 100,
        byteLength: 100 * 1024 * 1024,
        digest: expectedHash.digest('hex'),
      },
    });
    const transcriptPath = path.join(
      runtimeBaseDir,
      'chats',
      'session-a.jsonl',
    );
    expect(await fs.readFile(transcriptPath, 'utf8')).not.toContain(
      'tool.receipt',
    );
    lease = await LocalManagedSessionAuthority.acquireWriter({
      runtimeBaseDir,
      sessionId: sessionKey.sessionId,
      transcriptPath,
    });
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir,
      sessionKey,
    });
    session = await openManagedSession({
      runtimeBaseDir,
      sessionId: sessionKey.sessionId,
      transcriptPath,
      sessionKey,
      cwd: root,
      version: 'test',
      workerId: 'worker-b',
      activationLeaseDurationMs: 60_000,
      lease,
      resourceStore: resources,
    });
    const checkpoint = parseHarnessCheckpointV1(
      (await session.authority.readCheckpointState())!,
    );
    expect(checkpoint.continuation.phase).toBe('await_runtime');
    const originalDigest = checkpoint.tools?.items.find(
      (item) => item.executionCallId === 'execution-a',
    )?.inputDigest;
    expect(originalDigest).toMatch(/^[0-9a-f]{64}$/);
    const coordinator = new LocalShellResultSession(
      session,
      store,
      '1',
      lease,
      'runtime-session-a',
    );
    expect(
      await coordinator.recorded({
        ...identity,
        invocationDigest: originalDigest!,
        captureId,
      }),
    ).toBeNull();
    await expect(
      coordinator.prepare({
        reference: {
          sessionId: 'runtime-session-a',
          promptId: 'turn-a',
          callId: 'call-a',
          argsDigest: originalDigest!,
        },
        capture: {
          tenantId: sessionKey.tenantId,
          sessionId: sessionKey.sessionId,
          turnId: 'turn-a',
          executionCallId: 'execution-a',
          bindingGeneration: '1',
          capturePolicy: 'complete_required',
        },
      }),
    ).rejects.toThrow(/before dispatch/);
  }, 120_000);

  // 【補足】v3 の execute ルートは toolName が run_shell_command か monitor のときだけ受け付ける。
  // monitor は受理されて Monitor の受け入れ処理まで進み（cgroup v2 が無い環境では not_started で
  // settle）、edit などそれ以外のツール名は 400 になることを検証。
  // `{} as never` は publisher を使わないことを型検査上だけ満たすためのキャスト。
  it('admits a native Monitor payload into the Monitor admission family', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-tool-v3-monitor-'));
    executor = new ManagedToolExecutor(
      async () => createManagedToolSet(root!, 'runtime-session-a'),
      {} as never,
    );
    const app = express();
    registerManagedRuntimeToolV3Routes(
      app,
      { token: 'test-token', leaseId: 'lease-a', epoch: 1 },
      executor,
    );
    server = createServer(app);
    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve),
    );
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (operation: string, body: Record<string, unknown>) =>
      fetch(`${origin}/internal/managed-runtime/v3/${operation}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          protocolVersion: 3,
          toolResult: 'managed-tool-result/1',
          reference,
          ...body,
        }),
      });
    const capture = {
      tenantId: sessionKey.tenantId,
      sessionId: sessionKey.sessionId,
      turnId: 'turn-a',
      executionCallId: identity.executionCallId,
      bindingGeneration: '1',
      capturePolicy: 'complete_required',
    };
    const admitted = await post('execute', {
      toolName: 'monitor',
      input: { command: shellCommand },
      capture,
    });
    expect(admitted.status).toBe(200);
    // The payload ran as far as the monitor admission family; without a
    // delegated cgroup root this exact Runtime accurately refuses the start
    // rather than the payload.
    // ペイロードは Monitor の受け入れ処理まで到達した。委譲された cgroup ルートが無いこの Runtime では、
    // ペイロードではなく「起動」を正しく拒否する。
    expect(await admitted.json()).toMatchObject({
      protocolVersion: 3,
      state: 'settled',
      result: {
        executionStatus: 'not_started',
        capture: null,
        error: {
          message:
            'Monitor watch requires a delegated Linux cgroup v2 root on this Runtime.',
        },
      },
    });
    const refused = await post('execute', {
      toolName: 'edit',
      input: { command: shellCommand },
      capture,
    });
    expect(refused.status).toBe(400);
  });
});
