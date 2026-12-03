/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import {
  createHttpManagedSessionStores,
  HTTP_MANAGED_SESSION_STORE_CONTRACT,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';
import { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import { findHostedApprovalContinuation } from './hosted-approval-continuation.js';
import {
  HOSTED_TOOL_APPROVAL_POLICY,
  HOSTED_APPROVAL_OPTIONS,
  HostedApprovalWaiters,
  resolveHostedAction,
} from './hosted-tool-approval.js';

// 【補足】このファイルの役割: ホスト型ツール承認の「継続計画（approval continuation plan）」による回復と、
// 計画を作れない場合のフォールバックが整合していることを検証する。
// 継続計画とは、承認待ちで止まった Turn を、プロセスが落ちた後でも別のハーネスが再開できるよう
// 耐久ストアに保存しておく「残りの実行手順」（実装: ./hosted-approval-continuation.ts）。
// 承認後には最終計画（stage: 'final'）と hosted.batch.planned イベントが記録され、
// findHostedApprovalContinuation() がジャーナルからそれを見つけて回復に使う。
// テストは 2 系統:
//   (A) 実セッションを使い、上限付近のサイズで「計画あり」と「計画なし」の両方を通しで確認する。
//   (B) 偽セッションを使い、continuationRef を持たない古い（legacy）承認が混ざったときに
//       計画を誤って選ばない／後続バッチは回復できることを確認する。
//
// 【補足】(A) パラメータ化テスト。write_file の content サイズを変えて許可する:
//   - 62,000 バイト: 継続計画（承認待ち段階 stage: 'approval' と最終 stage: 'final' の 2 回）と hosted.batch.planned イベントが記録され、
//     承認後に findHostedApprovalContinuation() が最終計画を見つけられる。
//   - 63,080 バイト: 計画がインライン上限（64 KiB）を超えるので作られない。回復用の計画は無いが、
//     承認・実行自体は通常どおり完了しなければならない。
// 承認後の prepare（ワークスペース準備）を意図的に止めておき、「承認済み・未実行」の瞬間の
// ジャーナル状態（＝クラッシュしたらそこから回復する状態）を観測するのがポイント。
it.each([
  { padding: 62_000, decision: 'allow' },
  { padding: 63_080, decision: 'allow' },
])(
  'keeps final-plan recovery consistent with approval at $padding content bytes',
  async ({ padding, decision }) => {
    const limit = HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes;
    const root = await mkdtemp(path.join(tmpdir(), 'g3-approval-inline-'));
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: randomUUID(),
    };
    const promptId = randomUUID();
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: root,
      sessionKey,
    });
    const session = await openManagedSession({
      runtimeBaseDir: root,
      cwd: root,
      transcriptPath: path.join(root, 'transcript.jsonl'),
      sessionId: sessionKey.sessionId,
      sessionKey,
      version: 'approval-inline-test',
      workerId: 'approval-inline-test',
      activationLeaseDurationMs: 60_000,
      create: {
        definitionRef: await resources.publish(
          'managed-definition',
          Buffer.from(
            JSON.stringify({
              engine: 'managed',
              toolProfile: 'hosted-workspace-files/1',
            }),
          ),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-root',
          Buffer.from('{}'),
        ),
        createdBy: 'approval-inline-test',
      },
    });
    // 【補足】releasePrepare は、止めておいた prepare を後から完了させるための関数（テスト側から呼ぶ）。
    const controller = new AbortController();
    let running: Promise<unknown> | undefined;
    let releasePrepare: (() => void) | undefined;
    try {
      // 【補足】ユーザー入力をセッションに投入し、Turn を開始できる状態にする。
      const content = Buffer.from(
        JSON.stringify([{ type: 'text', text: 'write original.txt' }]),
      );
      await session.authority.submitInput(
        {
          operation: 'submitInput',
          commandId: promptId,
          sessionKey,
          contentDigest: createHash('sha256').update(content).digest('hex'),
        },
        {
          inputId: promptId,
          turnId: promptId,
          source: 'approval-inline-test',
          contentRef: await resources.publish('managed-input', content),
          admissionRef: await resources.publish(
            'managed-admission',
            Buffer.from('{}'),
          ),
          deadline: null,
          wakeReason: 'input',
        },
      );
      const harness = createManagedHarnessHandle(session);
      await harness.ensureRunnable();
      // 【補足】本番相当の HTTP ストアをサイズ検査器として使う（127.0.0.1:1 へは実際に通信しない）。
      // すべてのリソース公開を記録し、継続計画（hosted-approval-continuation）は中身も保存して後で確認できるようにする。
      const remote = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:1',
        sessionKey,
        writerId: 'approval-inline-test',
      });
      const published: Array<{
        kind: string;
        bytes: number;
        plan?: Record<string, unknown>;
      }> = [];
      const localPublish = session.resources.publish.bind(session.resources);
      vi.spyOn(session.resources, 'publish').mockImplementation(
        async (kind, bytes) => {
          published.push({
            kind,
            bytes: bytes.byteLength,
            ...(kind === 'hosted-approval-continuation'
              ? { plan: JSON.parse(bytes.toString()) }
              : {}),
          });
          await remote.resourceStore.publish(kind, bytes);
          return localPublish(kind, bytes);
        },
      );
      // 【補足】ワークスペースブローカーのモック。prepare は解決されない Promise を返し、
      // releasePrepare() が呼ばれるまで実行を止める。
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'capabilityDigest',
        'get',
      ).mockReturnValue(WORKSPACE_CAPABILITY_DIGEST);
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'resolveCapabilities',
      ).mockResolvedValue();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockImplementation(
        async function (this: HostedWorkspaceBroker) {
          this.runtime = {
            bindingId: 'original-binding',
            generation: '1',
            workspaceGeneration: '1',
          };
        },
      );
      vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'fileHistory',
      ).mockResolvedValue({
        ownerSessionId: sessionKey.sessionId,
        snapshots: [],
        files: {},
      });
      const prepare = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'prepare')
        .mockImplementation(
          () =>
            new Promise<string>((resolve) => {
              releasePrepare = () => resolve('original-execution');
            }),
        );
      const execute = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'execute')
        .mockResolvedValue({
          executionStatus: 'success',
          responseParts: [{ text: 'file written' }],
        });
      // 【補足】テスト対象のターン。トランスクリプト書き込みはメッセージが上限以下のときだけ許可し、
      // 承認モード 'default'（実行ごとに承認を求める）で動かす。
      const waiters = new HostedApprovalWaiters();
      const turn = new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'fixture-no-traffic' },
        session,
        harness,
        promptId,
        async (type, parts, model, identity) => {
          const uuid = identity?.uuid ?? randomUUID();
          await session.sink.write({
            uuid,
            parentUuid: null,
            sessionId: sessionKey.sessionId,
            timestamp: identity?.timestamp ?? new Date().toISOString(),
            type,
            model,
            cwd: root,
            version: 'approval-inline-test',
            daemonPromptId: promptId,
            message: { role: type === 'assistant' ? 'model' : 'user', parts },
          });
          return uuid;
        },
        (_type, parts) => Buffer.byteLength(JSON.stringify(parts)) <= limit,
        undefined,
        undefined,
        { settings: { mode: 'default', timeoutMs: 60_000 }, waiters },
      );
      const call = {
        name: 'write_file',
        callId: 'original-call',
        args: { file_path: 'original.txt', content: 'x'.repeat(padding) },
        isClientInitiated: false,
        prompt_id: promptId,
      };
      running = turn
        .execute(
          [call],
          [
            {
              functionCall: {
                id: call.callId,
                name: call.name,
                args: call.args,
              },
            },
          ],
          'fixture-model',
          controller.signal,
        )
        .catch((cause) => cause);
      let requestId = '';
      // Same family as #14084: the observed chain is a serial run of
      // fsync-backed publishes and journal commits; 5s flaked on the
      // loaded deterministic-verification runner.
      // #14084 と同じ系統: 観測対象の連鎖は fsync で永続化される公開とジャーナルのコミットを直列に行うもの。
      // 5 秒の待ち時間では、負荷の高い決定性検証用ランナーで不安定に失敗した。
      // 【補足】継続フェーズが 'await_action'（承認待ち）になり、承認リクエストが 'requested' になるまで待つ。
      await vi.waitFor(
        async () => {
          const authorization =
            await session.authority.harnessRunAuthorization();
          expect(authorization.status).toBe('runnable');
          if (authorization.status !== 'runnable')
            throw new Error('not runnable');
          expect(authorization.checkpoint.continuation.phase).toBe(
            'await_action',
          );
          requestId = authorization.checkpoint.approval!.requestId;
          expect(session.authority.action(requestId)?.state).toBe('requested');
        },
        { timeout: 10_000 },
      );
      // 【補足】承認待ち時点の検証: 承認オプションは v3 形式で、63,080 バイトの場合は continuationRef を持たない。
      // メッセージ・ツール入力は上限以下で保存され、承認前なのでブローカーは呼ばれていない。
      const action = session.authority.action(requestId)!;
      const options = JSON.parse(
        (await session.resources.read(action.optionsRef!)).toString(),
      );
      expect(options.v).toBe(3);
      if (padding === 63_080)
        expect(options).not.toHaveProperty('continuationRef');
      expect(
        published.find((item) => item.kind === 'managed-message')!.bytes,
      ).toBeLessThanOrEqual(limit);
      expect(
        published.find((item) => item.kind === 'managed-tool-input')!.bytes,
      ).toBeLessThanOrEqual(limit);
      expect(prepare).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      await expect(
        resolveHostedAction(session, waiters, requestId, {
          optionId: decision,
          inputRevision: 1,
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        }),
      ).resolves.toMatchObject({ status: 200 });
      // 【補足】承認後、prepare に入ったところで止まっている（execute はまだ）。この時点のジャーナルで、
      // 62,000 バイトなら計画 2 件と hosted.batch.planned 1 件があり、回復探索が最終計画を返す。
      // 63,080 バイトなら計画もイベントも無く、回復探索は undefined（計画を使わない回復経路に任せる）。
      await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1), {
        timeout: 10_000,
      });
      expect(execute).not.toHaveBeenCalled();
      const plans = published.filter(
        (item) => item.kind === 'hosted-approval-continuation',
      );
      const finalEvents = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'hosted.batch.planned');
      expect(plans).toHaveLength(padding === 62_000 ? 2 : 0);
      expect(finalEvents).toHaveLength(padding === 62_000 ? 1 : 0);
      expect(published.every((item) => item.bytes <= limit)).toBe(true);
      const restored = await findHostedApprovalContinuation(session, promptId);
      if (padding === 62_000) expect(restored?.plan.stage).toBe('final');
      else expect(restored).toBeUndefined();
      // 【補足】prepare を再開させ、どちらのサイズでも元の引数で 1 回だけ実行されて正常終了することを確認する。
      releasePrepare!();
      expect(await running).not.toBeInstanceOf(Error);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(JSON.parse(execute.mock.calls[0][1]).input).toEqual(call.args);
      await turn.consumeResults();
      await turn.finish();
    } finally {
      controller.abort();
      releasePrepare?.();
      await running;
      vi.restoreAllMocks();
      await session.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

// 【補足】(B) 用の偽セッションを作るフィクスチャ。同じアシスタントメッセージ（'current-batch'）に
// 2 つのツール呼び出し（call-first, call-legacy）があり、それぞれ承認 Action がある状況を作る。
//   - 'first': 継続計画への参照（continuationRef）を持つ新しい形式の承認。
//   - 'legacy': continuationRef を持たない古い形式の承認（legacyInputRef で inputRef の有無を切り替え）。
//   - final: true なら承認後の最終計画イベント（hosted.batch.planned）もジャーナルに含める。
//   - previousBatch: true なら 'legacy' は前のバッチで要求され、現在のバッチ開始後にキャンセル済み
//     （＝現在のバッチの承認ではない）という履歴にする。
// 計画リソース（planRef）を読もうとすると 'current plan selected' を投げる read() にしてあり、
// 「計画を選んだかどうか」を read の呼び出し有無と例外で判定できる。
function approvalSelectionFixture(
  legacyInputRef: boolean,
  final: boolean,
  previousBatch = false,
) {
  const bytes = new Map<string, Buffer>();
  const resource = (kind: string, body: object): ManagedSessionDurableRef => {
    const data = Buffer.from(JSON.stringify(body));
    const ref = {
      resourceId: `resource-${bytes.size}`,
      kind,
      schemaVersion: 1,
      byteLength: data.byteLength,
      digest: createHash('sha256').update(data).digest('hex'),
    };
    bytes.set(ref.resourceId, data);
    return ref;
  };
  const planRef = resource('hosted-approval-continuation', {});
  const inputRef = resource('managed-tool-input', {});
  const optionsRef = (
    requestId: string,
    functionCallId: string,
    shape: { inputRef?: boolean; continuationRef?: boolean },
  ) =>
    resource('managed-action-options', {
      v: 3,
      requestId,
      turnId: 'prompt',
      functionCallId,
      toolName: 'write_file',
      policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
      inputRevision: 1,
      createdAt: 1,
      expiresAt: 60_001,
      options: HOSTED_APPROVAL_OPTIONS,
      ...(shape.inputRef ? { inputRef } : {}),
      ...(shape.continuationRef ? { continuationRef: planRef } : {}),
    });
  // 【補足】requestId → 承認 Action の状態。本物の session.authority.action() の代わり。
  const actions = new Map([
    [
      'first',
      {
        requestId: 'first',
        kind: 'permission',
        inputRevision: 1,
        optionsRef: optionsRef('first', 'call-first', {
          inputRef: true,
          continuationRef: true,
        }),
      },
    ],
    [
      'legacy',
      {
        requestId: 'legacy',
        kind: 'permission',
        inputRevision: 1,
        optionsRef: optionsRef('legacy', 'call-legacy', {
          inputRef: legacyInputRef,
        }),
      },
    ],
  ]);
  const request = (requestId: string, sequence: number) => ({
    kind: 'action.changed',
    sequence,
    payload: { requestId, source: 'tool_call', state: 'requested' },
  });
  // 【補足】ジャーナルのイベント列。sequence 10 のメッセージコミットが「現在のバッチ」の開始位置で、
  // それより後の action.changed / hosted.batch.planned が現在のバッチに属するとみなされる。
  const events = [
    ...(previousBatch ? [request('legacy', 9)] : []),
    {
      kind: 'message.committed',
      sequence: 10,
      payload: { messageId: 'current-batch', role: 'assistant' },
    },
    request('first', 11),
    ...(previousBatch
      ? [
          {
            kind: 'action.changed',
            sequence: 12,
            payload: {
              requestId: 'legacy',
              source: 'tool_call',
              state: 'cancelled',
            },
          },
        ]
      : [request('legacy', 12)]),
    ...(final
      ? [
          {
            kind: 'hosted.batch.planned',
            sequence: 13,
            payload: { batchId: 'current-batch', planRef },
          },
        ]
      : []),
  ];
  const read = vi.fn(async (ref: ManagedSessionDurableRef) => {
    if (ref.resourceId === planRef.resourceId)
      throw new Error('current plan selected');
    return bytes.get(ref.resourceId)!;
  });
  const session = {
    authority: {
      committedSequence: 13,
      harnessRunAuthorization: async () => ({
        status: 'runnable',
        checkpoint: {
          continuation: {
            phase: final ? 'model_output_committed' : 'await_action',
          },
        },
      }),
      eventsInSequenceRange: () => events,
      action: (id: string) => actions.get(id),
    },
    sink: {
      project: async () => [
        {
          uuid: 'current-batch',
          type: 'assistant',
          daemonPromptId: 'prompt',
          message: {
            parts: ['call-first', 'call-legacy'].map((id) => ({
              functionCall: { id },
            })),
          },
        },
      ],
    },
    resources: { read },
  } as unknown as ManagedSession;
  return { session, read, planRef };
}

// 【補足】(B-1) 現在のバッチに continuationRef を持たない承認（legacy）が 1 つでも含まれていれば、
// 計画の有無・inputRef の有無にかかわらず回復探索は undefined を返し、計画リソースを読みもしない。
// 一部の呼び出ししか計画に含まれない状態で回復すると、legacy 側の呼び出しが失われたり二重実行されたりするため。
it.each([
  { legacyInputRef: false, final: false },
  { legacyInputRef: true, final: false },
  { legacyInputRef: false, final: true },
  { legacyInputRef: true, final: true },
])(
  'declines a current continuation-less approval before selecting a plan (inputRef=$legacyInputRef, final=$final)',
  async ({ legacyInputRef, final }) => {
    const { session, read, planRef } = approvalSelectionFixture(
      legacyInputRef,
      final,
    );
    await expect(
      findHostedApprovalContinuation(session, 'prompt'),
    ).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalledWith(planRef);
  },
);

// 【補足】(B-2) legacy の承認が前のバッチのもので、現在のバッチ開始後にキャンセルへ更新されただけなら、
// 現在のバッチは回復可能のまま。計画リソースが読まれる（read が planRef で呼ばれ、フィクスチャの例外が出る）
// ことで「計画を選んだ」ことを確認する。古い Action の状態更新が新しいバッチの回復を妨げないことの保証。
it('keeps a later batch recoverable when an earlier legacy Action updates', async () => {
  const { session, read, planRef } = approvalSelectionFixture(true, true, true);
  await expect(
    findHostedApprovalContinuation(session, 'prompt'),
  ).rejects.toThrow('current plan selected');
  expect(read).toHaveBeenCalledWith(planRef);
});
