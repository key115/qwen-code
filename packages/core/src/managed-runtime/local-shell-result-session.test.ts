/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { fork } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createManagedHarnessHandle } from './managed-harness-factory.js';
import {
  createNextTurnReadyHarnessCheckpoint,
  encodeHarnessCheckpointV1,
  parseHarnessCheckpointV1,
} from './managed-harness-checkpoint.js';
import { openManagedSession } from './managed-session-assembly.js';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import { LocalToolResultSegmentStore } from './local-managed-tool-result-store.js';
import { LocalShellResultSession } from './local-shell-result-session.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import type {
  ToolResultExpectedIdentity,
  ToolResultSegmentStore,
} from './managed-tool-result-store.js';

// 【補足】このファイルの役割: local-shell-result-session.ts の LocalShellResultSession（ローカル writer で動く
// マネージドセッション向けの Shell 結果受理クラス）を、1 本の長いシナリオで検証する結合テスト。
// 流れ: セッション作成 → 1 ターン完了 → run_shell_command の intent とランタイム待ちを記録 →
// prepare() で sink を得て 100MiB を書く → accept() で受理（tool.receipt をコミット）→
// ハーネスのチェックポイントを results_ready に進める → 別プロセス（local-shell-result-session.test-helper.ts）
// から読み取り専用で末尾 5 バイトを読み出せることを確認する。
// 途中で「未 seal の拒否」「チェックポイント書き込み失敗後の recover()」「冪等な再受理と内容違いの拒否」も確かめる。

// 【補足】テスト用のセッションキーと、ツール引数 {"command":"printf hello"} の SHA-256（ランタイム待ちの
// inputDigest と prepare 時の argsDigest の照合に使う）。
const sessionKey = {
  tenantId: 'tenant-a',
  workspaceId: 'workspace-a',
  sessionId: 'session-a',
};
const argsDigest = createHash('sha256')
  .update('{"command":"printf hello"}')
  .digest('hex');
const roots = new Set<string>();
afterEach(async () => {
  for (const root of roots) await fs.rm(root, { recursive: true, force: true });
  roots.clear();
});

describe('local Shell result Session receipt', () => {
  // 【補足】100MiB の Shell 出力を 1 回だけコミットし、別プロセスから元の末尾を読み出せることを検証する。
  // 各段階の確認内容は以下の【補足】を参照。大量データと子プロセス起動のためタイムアウトは 120 秒。
  it('commits 100 MiB once and reopens its original tail in another process', async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-shell-session-'),
    );
    roots.add(root);
    const runtimeBaseDir = path.join(root, 'runtime');
    const transcriptPath = path.join(
      runtimeBaseDir,
      'chats',
      'session-a.jsonl',
    );
    await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
    const lease = await LocalManagedSessionAuthority.acquireWriter({
      runtimeBaseDir,
      sessionId: sessionKey.sessionId,
      transcriptPath,
    });
    const session = await openManagedSession({
      runtimeBaseDir,
      sessionId: sessionKey.sessionId,
      transcriptPath,
      sessionKey,
      cwd: root,
      version: 'test',
      workerId: 'worker-a',
      activationLeaseDurationMs: 60_000,
      lease,
      create: {
        definitionRef: await resource('definition'),
        rootSnapshotRef: await resource('root'),
        createdBy: 'test',
      },
    });
    const store = await LocalToolResultSegmentStore.openWritable({
      lease,
      sessionKey,
    });
    // 【補足】try の外（別プロセスでの読み出し）でも使うため、マニフェスト参照と期待 ID を外側の変数に保持する。
    let manifestRef: ManagedSessionDurableRef | null = null;
    let capturedIdentity: ToolResultExpectedIdentity | null = null;
    try {
      // 【補足】準備 1: 最初のターン（turn-a）を完了させ、次のターンを受け付けられるチェックポイントにする。
      const harness = createManagedHarnessHandle(session);
      await harness.ensureRunnable();
      const turnResult = await session.resources.publish(
        'managed-turn-result',
        Buffer.from(
          JSON.stringify({
            uuid: 'rec-turn-a',
            parentUuid: null,
            sessionId: sessionKey.sessionId,
            timestamp: '2026-09-01T00:00:00.000Z',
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
          state: (identity, previous) =>
            encodeHarnessCheckpointV1(
              createNextTurnReadyHarnessCheckpoint({
                previous,
                ...identity,
                activationId: session.activation.activationId,
                turnId: 'turn-a',
                promptId: 'prompt-a',
              }),
            ),
        },
        { class: 'harness', activation: session.activation },
      );
      // 【補足】準備 2: run_shell_command のツール呼び出し意図（tool.intent）を記録し、ハーネスを
      // 「ランタイムの結果待ち（await_runtime）」状態にする。prepare() はこの状態と引数ダイジェストを照合する。
      const definitionRef = await session.resources.publish(
        'managed-tool-definition',
        Buffer.from('{}'),
      );
      const argsRef = await session.resources.publish(
        'managed-tool-args',
        Buffer.from('{"command":"printf hello"}'),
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
            scopeId: session.activation.activationId,
            activationId: session.activation.activationId,
            epoch: session.activation.epoch,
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
        functionCallId: 'call-a',
        toolName: 'run_shell_command',
        executionCallId: 'execution-a',
        invocationBindingId: 'binding-a',
        capabilityVersion: 'cap-a',
        policyVersion: 'policy-a',
        mediaVersion: null,
        modelMessageId: 'model-a',
        partIndex: 0,
        ordinal: 0,
        inputDigest: argsDigest,
        progressCursor: null,
        attemptId: 'attempt-a',
        routeRef: await session.resources.publish(
          'managed-route',
          Buffer.from('{}'),
        ),
      });
      const coordinator = new LocalShellResultSession(
        session,
        store,
        '1',
        lease,
        'runtime-session-a',
      );
      const captureRequest = {
        reference: {
          sessionId: 'runtime-session-a',
          promptId: 'prompt-a',
          callId: 'call-a',
          argsDigest: `sha256:${argsDigest}`,
        },
        capture: {
          tenantId: 'tenant-a',
          sessionId: 'session-a',
          turnId: 'turn-a',
          executionCallId: 'execution-a',
          bindingGeneration: '1',
          capturePolicy: 'complete_required',
        },
      } as const;
      // 【補足】ランタイムセッション ID が違う要求は「Session or binding」の不一致で拒否される。
      await expect(
        coordinator.prepare({
          ...captureRequest,
          reference: {
            ...captureRequest.reference,
            sessionId: 'another-runtime-session',
          },
        }),
      ).rejects.toThrow(/Session or binding/);
      // 【補足】正しい要求で prepare し、得た sink（LocalShellResultCapture）に 1MiB×100 を書いて finalize する。
      const { identity, sink } = await coordinator.prepare(captureRequest);
      capturedIdentity = identity;
      sink.setStarted(42);
      const unit = Buffer.alloc(1024 * 1024, 0x91);
      for (let index = 0; index < 100; index++) {
        await sink.write('stdout', unit);
      }
      await sink.finish('stdout', true);
      await sink.finish('stderr', true);
      sink.setProcessResult({
        rawOutput: Buffer.from('hello'),
        output: 'hello',
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        pid: 42,
        executionMethod: 'child_process',
      });
      const envelope = await sink.finalize('success', ['hello']);
      manifestRef = envelope.capture?.manifest ?? null;
      // 【補足】prefix() が常に sealed: false を返すように細工したストアでは、complete を名乗る結果でも
      // 「not sealed」として受理を拒否されることを確認する（ストアの実状態と結果の主張を照合している）。
      const unsealedStore: ToolResultSegmentStore = {
        publish: (request) => store.publish(request),
        seal: (request) => store.seal(request),
        prefix: async (request) => {
          const result = await store.prefix(request);
          return result.status === 'ok'
            ? { status: 'ok', result: { ...result.result, sealed: false } }
            : result;
        },
        readRange: (request) => store.readRange(request),
        close: () => store.close(),
      };
      const unsealed = new LocalShellResultSession(
        session,
        unsealedStore,
        '1',
        lease,
        'runtime-session-a',
      );
      await unsealed.prepare(captureRequest);
      await expect(unsealed.accept(identity, envelope)).rejects.toThrow(
        /not sealed/,
      );
      // 【補足】受理（tool.receipt のコミット）は成功したが、その後のチェックポイント更新
      // （resolveAwaitRuntime）が失敗した状況を作る。private フィールド harness を Reflect.get で取り出して
      // スパイしている。この時点ではチェックポイントは await_runtime のまま、レシートは committed で記録済み。
      // recover() を呼ぶと記録済みレシートを元にチェックポイントを results_ready へ進め直せる。
      // 最後に、同じ結果の再 accept は同じレシートを返し（冪等）、内容が違えば「conflicts」で拒否される。
      const coordinatorHarness = Reflect.get(
        coordinator,
        'harness',
      ) as ReturnType<typeof createManagedHarnessHandle>;
      const checkpointFailure = vi
        .spyOn(coordinatorHarness, 'resolveAwaitRuntime')
        .mockRejectedValueOnce(new Error('checkpoint write failed'));
      await expect(coordinator.accept(identity, envelope)).rejects.toThrow(
        /checkpoint write failed/,
      );
      checkpointFailure.mockRestore();
      expect(
        parseHarnessCheckpointV1(
          (await session.authority.readCheckpointState())!,
        ).continuation.phase,
      ).toBe('await_runtime');
      const recorded = await coordinator.recorded(identity);
      expect(recorded?.deliveryStatus).toBe('committed');
      const receipt = await coordinator.recover(identity);
      if (!receipt) throw new Error('Committed Shell receipt disappeared.');
      expect(receipt).toEqual(recorded);
      expect(receipt.deliveryStatus).toBe('committed');
      expect(receipt.historyRevision).toBeGreaterThan(0);
      expect(
        parseHarnessCheckpointV1(
          (await session.authority.readCheckpointState())!,
        ).continuation.phase,
      ).toBe('results_ready');
      expect(await coordinator.accept(identity, envelope)).toEqual(receipt);
      await expect(
        coordinator.accept(identity, {
          ...envelope,
          responseParts: ['changed'],
        }),
      ).rejects.toThrow(/conflicts/);
    } finally {
      await store.close();
      await session.close();
      await session.releaseActivation();
      await session.authority.close();
    }
    // 【補足】セッションを閉じてリース等を解放した後、別プロセスを fork してストアを読み取り専用で開かせ、
    // 100MiB の末尾 5 バイトが元のデータ（0x91）のまま読めることを IPC 経由で確認する。
    expect(manifestRef).not.toBeNull();
    expect(capturedIdentity).not.toBeNull();
    const helper = fileURLToPath(
      new URL('./local-shell-result-session.test-helper.ts', import.meta.url),
    );
    const child = fork(helper, [], {
      execArgv: ['--import', 'tsx'],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    try {
      const answer = await new Promise<unknown>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error('reader timed out')),
          15_000,
        );
        child.once('message', (message) => {
          clearTimeout(timeout);
          resolve(message);
        });
        child.once('error', reject);
        child.send({
          runtimeBaseDir,
          sessionKey,
          manifestRef,
          identity: capturedIdentity,
          length: 100 * 1024 * 1024,
        });
      });
      expect(answer).toEqual({
        status: 'ok',
        base64: Buffer.alloc(5, 0x91).toString('base64'),
      });
    } finally {
      child.kill();
    }
  }, 120_000);
});

// 【補足】権威（authority）へのコマンド記述子を作るヘルパー。contentDigest はテスト用の固定値。
function command(operation: string, commandId: string) {
  return {
    operation,
    commandId,
    sessionKey,
    contentDigest: '9'.repeat(64),
  };
}

// 【補足】セッション作成時の定義・ルートスナップショット用の資源参照を作るヘルパー。実際には公開せず、
// 空データ（byteLength 0、空文字列の SHA-256）を指す参照オブジェクトだけを返す。
async function resource(kind: string) {
  return {
    resourceId: `resource-${kind}`,
    kind,
    schemaVersion: 1,
    byteLength: 0,
    digest: createHash('sha256').update('').digest('hex'),
  };
}
