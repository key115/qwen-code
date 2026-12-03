/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Part } from '@google/genai';
import { afterEach, expect, vi } from 'vitest';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { HostedWorkspaceToolTurn } from '../serve/hosted-workspace-tool-turn.js';
import { HostedWorkspaceBroker } from '../serve/hosted-workspace-broker.js';
import * as approval from '../serve/hosted-tool-approval.js';
import { WORKSPACE_CAPABILITY_DIGEST } from '../serve/managed-workspace-activation.js';
import * as stdio from '../utils/stdioHelpers.js';

// 【補足】このファイルの役割: `qwen serve` のホスト型ワークスペース（hosted workspace）で、
// ツール実行の承認待ちを E2E 用に「保留（hold）」する仕組みをテストするための共通フィクスチャ。
// 環境変数 QWEN_E2E_HOLD_PENDING_SIBLING_APPROVAL に指定されたセッション ID のターンだけ、
// 承認待ちに入る直前で 1 回だけ止まり、stderr に「E2E holding pending sibling approval」と出す
// （実装: packages/cli/src/serve/hosted-workspace-tool-turn.ts）。
// 主な利用元: packages/cli/src/serve/hosted-approval-hold.test.ts、
// hosted-approval-hold-aborted.test.ts、hosted-approval-hold-unset.test.ts。
// これらのテストは vi.hoisted() で環境変数を設定してからこのファイルを import する。

// 【補足】保留対象として環境変数に設定されるセッション ID（呼び出し側テストと同じ値）。
const heldSessionId = 'approval-hold-session';
// 【補足】テストごとに作った一時ディレクトリ・セッションの後片付け処理を溜めておくリスト。
const cleanups: Array<() => Promise<void>> = [];

// 【補足】各テスト後に、後片付けを登録と逆順（後に作ったものから先）に実行し、
// spy（vi.spyOn）と環境変数のスタブ（vi.stubEnv）を元に戻す。
// splice(0) は配列を空にしつつ中身を取り出すイディオム。
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// Each importing test file gets a fresh module-scoped env read and latch.
// import するテストファイルごとに、モジュールスコープの環境変数読み取りとラッチ（1 回だけ発火するフラグ）が新しく用意される。
// 【補足】Vitest はテストファイルごとにモジュールを読み直すため、hosted-workspace-tool-turn.ts の
// モジュール変数 holdPendingSiblingSession（環境変数の値）と holdPendingSiblingFired（発火済みフラグ）も
// ファイル単位でリセットされる。だから環境変数の有無・値ごとにテストファイルを分けている。
//
// 【補足】approvalHoldFixtures() の流れ:
//   1. ワークスペースブローカー（HostedWorkspaceBroker）の外部 I/O を伴うメソッドを全てモック化する。
//   2. stderr 出力を spy して、保留メッセージが何回出たか（holds()）を数えられるようにする。
//   3. 戻り値の async 関数を呼ぶと、一時ディレクトリ上に管理セッション（managed session）と
//      ツール実行ターン（HostedWorkspaceToolTurn）を作り、操作用ハンドルを返す。
export function approvalHoldFixtures() {
  vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'resolveCapabilities',
  ).mockResolvedValue();
  vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
  vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
  vi.spyOn(HostedWorkspaceBroker.prototype, 'fileHistory').mockResolvedValue({
    ownerSessionId: heldSessionId,
    snapshots: [],
    files: {},
  });
  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'capabilityDigest',
    'get',
  ).mockReturnValue(WORKSPACE_CAPABILITY_DIGEST);
  // 【補足】prepare はモックせず呼び出しの監視だけ行う（テスト側で呼ばれた回数を確認するため）。
  const prepare = vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare');
  const stderr = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  const holds = () =>
    stderr.mock.calls.filter(([line]) =>
      line.includes('E2E holding pending sibling approval'),
    ).length;

  // 【補足】セッションを 1 つ作るファクトリ。sessionId を変えれば「保留対象でない」セッションも作れる。
  return async (sessionId = heldSessionId) => {
    const root = await mkdtemp(path.join(tmpdir(), 'hosted-approval-hold-'));
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId,
    };
    const store = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: root,
      sessionKey,
    });
    const session = await openManagedSession({
      runtimeBaseDir: root,
      cwd: root,
      transcriptPath: path.join(root, 'transcript.jsonl'),
      sessionId,
      sessionKey,
      version: 'test',
      workerId: 'worker',
      activationLeaseDurationMs: 60_000,
      create: {
        definitionRef: await store.publish(
          'managed-definition',
          Buffer.from('{}'),
        ),
        rootSnapshotRef: await store.publish('managed-root', Buffer.from('{}')),
        createdBy: 'test',
      },
    });
    // 【補足】ターン実行を中断するための AbortController。テストから abort(reason) すると
    // 保留中のターンが解放され、その理由（reason）でエラー終了することを検証できる。
    const controller = new AbortController();
    cleanups.push(async () => {
      controller.abort(new Error('test cleanup'));
      await session.close();
      await rm(root, { recursive: true, force: true });
    });
    const harness = createManagedHarnessHandle(session);
    await harness.ensureRunnable();
    // 【補足】承認待ち（ユーザーの許可/拒否を待つ）の管理オブジェクト。wait を spy して、
    // 実際に承認待ちに入ったか（保留された場合は入らない）を確認できるようにする。
    const waiters = new approval.HostedApprovalWaiters();
    const wait = vi.spyOn(waiters, 'wait');
    // 【補足】テスト対象のツール実行ターン。第 5 引数はトランスクリプトへ 1 件書き込むコールバックで、
    // 書き込んだレコードの uuid を返す。末尾の引数で承認モード 'default'（都度確認）を指定する。
    const turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      async (type, parts, model, identity) => {
        const uuid = identity?.uuid ?? randomUUID();
        await session.sink.write({
          uuid,
          parentUuid: null,
          sessionId,
          timestamp: identity?.timestamp ?? new Date().toISOString(),
          type,
          model,
          cwd: root,
          version: 'test',
          daemonPromptId: 'prompt',
          message: { role: type === 'assistant' ? 'model' : 'user', parts },
        });
        return uuid;
      },
      () => true,
      undefined,
      undefined,
      { settings: { mode: 'default', timeoutMs: 60_000 }, waiters },
    );
    // 【補足】write_file ツール呼び出しを count 個まとめて実行開始する。完了を await せず
    // （void で Promise を捨てる）、結果を outcome オブジェクトに後から書き込む。
    // テストは outcome.settled を見て「まだ終わっていない＝保留中」かを判定できる。
    function run(count = 1) {
      const calls = Array.from({ length: count }, (_, index) => ({
        name: 'write_file',
        callId: `call-${index}`,
        args: { file_path: `file-${index}.txt`, content: 'test' },
        isClientInitiated: false,
        prompt_id: 'prompt',
      }));
      const outcome: { settled: boolean; parts?: Part[]; error?: unknown } = {
        settled: false,
      };
      void turn
        .execute(
          calls,
          calls.map((call) => ({
            functionCall: { id: call.callId, name: call.name, args: call.args },
          })),
          'model',
          controller.signal,
        )
        .then(
          (parts) => Object.assign(outcome, { settled: true, parts }),
          (error: unknown) => Object.assign(outcome, { settled: true, error }),
        );
      return outcome;
    }
    // 【補足】承認待ちが発生するのを順に待ち、それぞれを「拒否（deny）」で応答する。
    // resolveHostedAction は HTTP の承認 API と同じ処理で、成功すれば status 200 を返す。
    async function deny(count = 1) {
      for (let index = 0; index < count; index++) {
        await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(index + 1), {
          timeout: 10_000,
        });
        const requestId = wait.mock.calls[index][0];
        expect(
          await approval.resolveHostedAction(session, waiters, requestId, {
            optionId: 'deny',
            policyRevision: approval.HOSTED_TOOL_APPROVAL_POLICY,
            inputRevision: 1,
          }),
        ).toMatchObject({ status: 200 });
      }
    }
    return { harness, controller, wait, prepare, holds, run, deny };
  };
}
