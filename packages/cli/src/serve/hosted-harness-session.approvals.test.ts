/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BOOT_ID,
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  state,
  store,
  wakeDeps,
} from './hosted-harness-session.test-helper.js';
import {
  files,
  useToolApprovals,
  waitFor,
} from './hosted-harness-session-approvals.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import {
  LocalJsonlManagedSessionJournalHandle,
  LocalJsonlManagedSessionJournalStore,
} from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';
import {
  HostedToolRecoveryRequiredError,
  HostedWorkspaceToolTurn,
} from './hosted-workspace-tool-turn.js';
import {
  HOSTED_APPROVAL_TIMEOUT_MS,
  HOSTED_TOOL_APPROVAL_POLICY,
  HostedApprovalWaiters,
  endHostedAction,
  readHostedActionOptions,
  resolveHostedAction,
} from './hosted-tool-approval.js';
import * as stdio from '../utils/stdioHelpers.js';
import { findHostedApprovalContinuation } from './hosted-approval-continuation.js';
import { HOSTED_QUESTION_POLICY } from './hosted-user-question.js';

// 【補足】このファイルの役割: Hosted ハーネス（hosted-harness-session.ts）における「ツール承認（approval）」と
// 「ユーザーへの質問（ask_user_question）」の HTTP 経由の振る舞いを検証するテスト。
// 主な観点:
//   1. コールドリカバリ（ハーネスが待機中に死んだ後、別ハーネスが /load でターンを引き継ぐ）時の
//      Workspace オーナー取得順序（acquire / releaseMount）と、Runtime の束縛が変わった場合の安全停止
//   2. 承認モード（default / auto-edit / auto / yolo）の作成時固定（pin）と、ライブでのモード再確認
//   3. /actions/:requestId/resolve による回答、ターンをまたいだ承認、書き込み停止（stopped writer）時のブロック
//   4. ストリーミング中の再試行で取り消された出力（message_retracted）や、期限切れ後の再質問
// 承認待ちの実体は hosted-tool-approval.ts（HostedApprovalWaiters / resolveHostedAction 等）、
// 継続情報の保存は hosted-approval-continuation.ts。共通の土台は hosted-harness-session.test-helper.ts と
// hosted-harness-session-approvals.test-helper.ts（useToolApprovals）にある。

describe('Hosted Harness tool approvals', () => {
  // 【補足】各テスト前に Broker のスパイ・一時ディレクトリ・モデルモックを準備し、後で片付ける共通フック。
  useToolApprovals();

  // 【補足】ask_user_question への回答本体。質問 q1 に選択肢 q1o2（2 番目の 'B'）を選ぶ。
  // inputRevision / policyRevision は、回答が古い画面からのものでないことを確かめる版番号。

  const questionResponse = {
    answers: [{ questionId: 'q1', optionIds: ['q1o2'] }],
    inputRevision: 1,
    policyRevision: HOSTED_QUESTION_POLICY,
  };

  // 【補足】「質問（ask_user_question）の待機中にハーネスが死んだ」状態を作るフィクスチャ。
  // 処理の流れ:
  //   1. Broker の warm / acquire / mountClaim / releaseMount をスパイし、呼び出し順を calls に記録する
  //   2. HostedApprovalWaiters.wait を一度だけ HostedToolRecoveryRequiredError で失敗させ、待機中の中断を模擬
  //   3. 元のハーネス（original）でセッション作成・プロンプト送信 → recoveryBlocked: true になるのを待つ
  //   4. 保存済み継続情報（findHostedApprovalContinuation）の計画に Runtime 束縛が記録されていることを確認
  //   5. terminal 指定があれば、ハーネス停止前に回答（decided）または終了（cancelled / expired）を書いておく
  //   6. マネージドセッションを close し、新しいハーネス（replacement）を起動して返す。load() で引き継ぎを行う
  // 引数:
  //   - pinned: true なら provisionerKind 'local-process'（ローカルプロセスで Workspace を動かす）を計画に固定する。
  //     このときだけ、質問待ちの間 Workspace のマウントを返却（releaseMount）できる
  //   - terminal: 引き継ぎ前に Action をどの状態にしておくか
  //   - timeoutMs: 質問の期限、child: 公開子エージェントのセッションとして作るか
  async function parkedQuestion(
    pinned = true,
    terminal?: 'cancelled' | 'expired' | 'decided',
    timeoutMs = 60_000,
    child = false,
  ) {
    const runtime = {
      bindingId: 'question-original-binding',
      generation: '7',
      workspaceGeneration: '3',
    };
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'activeHoldRuntimeSessionIds',
    ).mockResolvedValue([]);
    const claims = new WeakMap<HostedWorkspaceBroker, string>();
    const calls: string[] = [];
    let provisionerKind = pinned ? 'local-process' : undefined;
    const warm = vi.mocked(HostedWorkspaceBroker.prototype.warm);
    warm.mockImplementation(async function (this: HostedWorkspaceBroker) {
      calls.push('warm');
      this.runtime = { ...runtime };
      this.provisionerKind = provisionerKind;
    });
    const acquire = vi.mocked(HostedWorkspaceBroker.prototype.acquire);
    acquire.mockImplementation(async function (this: HostedWorkspaceBroker) {
      calls.push('acquire');
      this.runtime = { ...runtime };
      this.provisionerKind = provisionerKind;
      claims.set(this, randomUUID());
    });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockImplementation(
      function (this: HostedWorkspaceBroker) {
        return claims.get(this);
      },
    );
    const releaseMount = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'releaseMount')
      .mockImplementation(async function (this: HostedWorkspaceBroker, claim) {
        expect(claim).toBe(claims.get(this));
        calls.push('releaseMount');
      });
    const wait = vi
      .spyOn(HostedApprovalWaiters.prototype, 'wait')
      .mockRejectedValueOnce(
        new HostedToolRecoveryRequiredError('question writer interrupted'),
      );
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      const call = {
        name: 'ask_user_question',
        callId: 'question-original-call',
        args: {
          questions: [
            {
              question: 'Which target?',
              header: 'Target',
              options: [
                { label: 'A', description: 'First target' },
                { label: 'B', description: 'Second target' },
              ],
            },
          ],
        },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      await toolTurn!.execute(
        [call],
        [
          {
            functionCall: { id: call.callId, name: call.name, args: call.args },
          },
        ],
        'test-model',
        signal,
      );
      throw new Error('Interrupted question unexpectedly continued.');
    });
    const original = await app(true);
    const created = await headers(supertest(original).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        ...(child
          ? {
              toolProfile: 'hosted-workspace-shell/1',
              publicChildAgentsVersion: 1,
              lineage: {
                depth: 1,
                parentSessionId: '10f4e2c2-93e6-4c26-b24a-b7c8b0f56aa1',
                rootSessionId: '10f4e2c2-93e6-4c26-b24a-b7c8b0f56aa1',
                parentChildRunId: 'run-1',
              },
            }
          : { toolProfile: files }),
        approvalMode: 'yolo',
        approvalTimeoutMs: timeoutMs,
      })
      .expect(200);
    const originalRequest = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', created.body.clientId as string);
    const prompt = [{ type: 'text', text: 'Ask for the target' }];
    await originalRequest(
      supertest(original).post(`/session/${SESSION_ID}/prompt`),
    )
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await waitFor(async () => {
      const status = await originalRequest(
        supertest(original).get(`/session/${SESSION_ID}/status`),
      );
      expect(status.body).toMatchObject({
        hasActivePrompt: false,
        recoveryBlocked: true,
      });
    });
    const managed = (wakeDeps.last as { session: { managed: ManagedSession } })
      .session.managed;
    const saved = await findHostedApprovalContinuation(managed, PROMPT_ID);
    expect(saved?.plan.stage).toBe('approval');
    expect(saved?.plan.runtime).toEqual({
      ...runtime,
      runtimeSessionId: PROMPT_ID,
      ...(pinned ? { provisionerKind: 'local-process' } : {}),
    });
    const requestId = saved!.plan.actionId!;
    const options = await readHostedActionOptions(
      managed,
      managed.authority.action(requestId)!,
    );
    if (terminal === 'decided')
      expect(
        (
          await resolveHostedAction(
            managed,
            new HostedApprovalWaiters(),
            requestId,
            questionResponse,
          )
        ).status,
      ).toBe(200);
    else if (terminal) await endHostedAction(managed, requestId, terminal);
    await managed.close();
    provisionerKind = 'local-process';
    wait.mockRestore();
    state.model.mockReset();
    state.model.mockImplementation(
      async ({ resumeFromToolResults, signal }) => {
        signal.throwIfAborted();
        expect(JSON.stringify(resumeFromToolResults)).toContain('q1o2');
        calls.push('model');
        return { text: 'question recovered', model: 'test-model' };
      },
    );
    warm.mockClear();
    acquire.mockClear();
    releaseMount.mockClear();
    calls.length = 0;
    const replacement = await app(true);
    return {
      runtime,
      calls,
      warm,
      acquire,
      releaseMount,
      requestId,
      expiresAt: options.expiresAt,
      replacement,
      async load() {
        const loaded = await headers(
          supertest(replacement).post(`/session/${SESSION_ID}/load`),
        )
          .send({
            managedSessionStore: store(),
            driveRuntimeRecovery: true,
            ...(child
              ? {
                  toolProfile: 'hosted-workspace-shell/1',
                  publicChildAgentsVersion: 1,
                }
              : {}),
          })
          .expect(200);
        return (request: supertest.Test) =>
          headers(request).set(
            'X-Qwen-Client-Id',
            loaded.body.clientId as string,
          );
      },
    };
  }

  // 【補足】コールドリカバリ後の Workspace オーナー取得順序を検証する。
  //   - pinned（local-process 固定）: load 直後に元の束縛で acquire → 待機中は releaseMount でマウントを返却 →
  //     回答後に再び acquire してモデルを呼ぶ（['acquire','releaseMount','acquire','model']）。同じ Broker インスタンスを使う。
  //   - 非 pinned: load 時は何もせず、回答後に warm → acquire → model。最終計画にも provisionerKind が付かない。
  // どちらも acquire は元の bindingId / generation 指定で行われ、質問ツール自体は Broker.execute を使わない。
  it.each([true, false])(
    'cold question recovery preserves owner acquisition order (pinned: %s)',
    async (pinned) => {
      const f = await parkedQuestion(pinned);
      const authorize = await f.load();
      if (pinned)
        await waitFor(() =>
          expect(f.calls).toEqual(['acquire', 'releaseMount']),
        );
      else expect(f.calls).toEqual([]);
      expect(f.warm).not.toHaveBeenCalled();
      expect(state.model).not.toHaveBeenCalled();
      await authorize(
        supertest(f.replacement).post(
          `/session/${SESSION_ID}/actions/${f.requestId}/resolve`,
        ),
      )
        .send(questionResponse)
        .expect(200);
      await waitFor(async () => {
        const status = await authorize(
          supertest(f.replacement).get(`/session/${SESSION_ID}/status`),
        );
        expect(status.body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: false,
        });
      });
      expect(f.calls).toEqual(
        pinned
          ? ['acquire', 'releaseMount', 'acquire', 'model']
          : ['warm', 'acquire', 'model'],
      );
      for (const [expected] of f.acquire.mock.calls)
        expect(expected).toEqual({
          runtimeBindingId: f.runtime.bindingId,
          generation: f.runtime.generation,
        });
      expect(
        f.acquire.mock.contexts.every(
          (broker) =>
            (broker as HostedWorkspaceBroker).runtimeSessionId === PROMPT_ID,
        ),
      ).toBe(true);
      if (pinned)
        expect(f.acquire.mock.contexts[0]).toBe(f.acquire.mock.contexts[1]);
      expect(HostedWorkspaceBroker.prototype.execute).not.toHaveBeenCalled();
      if (!pinned) {
        const managed = (
          wakeDeps.last as { session: { managed: ManagedSession } }
        ).session.managed;
        const final = managed.authority
          .eventsInSequenceRange(1, managed.authority.committedSequence)
          .findLast((event) => event.kind === 'hosted.batch.planned')!;
        const planRef = assertManagedSessionDurableRef(
          final.payload['planRef'],
          'final question plan',
        );
        const plan = JSON.parse(
          (await managed.resources.read(planRef)).toString(),
        ) as { runtime: object };
        expect(plan.runtime).not.toHaveProperty('provisionerKind');
      }
      await authorize(
        supertest(f.replacement).post(`/session/${SESSION_ID}/detach`),
      ).expect(204);
    },
  );

  // Stage 3 pre-check (#18149): a direct public child's single question hands
  // its mount back after cold recovery, as a root's does.
  //
  // 日本語
  // Stage 3 の事前確認（#18149）: 直接の公開子エージェントの単一質問は、ルートセッションと同様に、
  // コールドリカバリ後にマウントを返却する。
  it('cold question recovery hands a child Session mount back while it waits', async () => {
    const f = await parkedQuestion(true, undefined, 60_000, true);
    const authorize = await f.load();
    await waitFor(() => expect(f.calls).toEqual(['acquire', 'releaseMount']));
    expect(state.model).not.toHaveBeenCalled();
    await authorize(
      supertest(f.replacement).post(
        `/session/${SESSION_ID}/actions/${f.requestId}/resolve`,
      ),
    )
      .send(questionResponse)
      .expect(200);
    await waitFor(async () => {
      const status = await authorize(
        supertest(f.replacement).get(`/session/${SESSION_ID}/status`),
      );
      expect(status.body).toMatchObject({
        hasActivePrompt: false,
        recoveryBlocked: false,
      });
    });
    expect(f.calls).toEqual(['acquire', 'releaseMount', 'acquire', 'model']);
    expect(HostedWorkspaceBroker.prototype.execute).not.toHaveBeenCalled();
    await authorize(
      supertest(f.replacement).post(`/session/${SESSION_ID}/detach`),
    ).expect(204);
  });

  // 【補足】引き継ぐ前に質問がすでに取消・期限切れになっていれば、Runtime を一切取得せず（warm/acquire/releaseMount なし）、
  // モデルも呼ばずにターンを確定させることを検証する。無駄な Workspace 起動を避けるため。
  it.each(['cancelled', 'expired'] as const)(
    'cold question recovery settles %s without acquiring a Runtime',
    async (terminal) => {
      const f = await parkedQuestion(true, terminal);
      const authorize = await f.load();
      await waitFor(async () => {
        const status = await authorize(
          supertest(f.replacement).get(`/session/${SESSION_ID}/status`),
        );
        expect(status.body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: false,
        });
      });
      expect(f.calls).toEqual([]);
      expect(f.warm).not.toHaveBeenCalled();
      expect(f.acquire).not.toHaveBeenCalled();
      expect(f.releaseMount).not.toHaveBeenCalled();
      expect(state.model).not.toHaveBeenCalled();
      await authorize(
        supertest(f.replacement).post(`/session/${SESSION_ID}/detach`),
      ).expect(204);
    },
  );

  // 【補足】元のオーナーが使用中（acquire が 409 workspace_busy で失敗し続ける）の間に、取消・期限切れ・
  // 回答後の取消が起きた場合でも安全に止まることを検証する。
  //   - expired は Date.now をモックして期限を過ぎさせる
  //   - 回答済み（decided）の場合はモデル呼び出しが 1 回起きるが、その signal は中断済み（aborted）
  //   - いずれもツール結果は 1 件だけで回答内容（q1o2）を含まず、ターンは cancelled で確定する
  it.each(['cancelled', 'expired', 'decided-then-cancelled'] as const)(
    'cold question recovery stops a busy owner safely (%s)',
    async (outcome) => {
      const decided = outcome === 'decided-then-cancelled';
      const f = await parkedQuestion(
        true,
        decided ? 'decided' : undefined,
        5000,
      );
      f.acquire.mockRejectedValue(
        new HostedWorkspaceBrokerRejection(409, 'workspace_busy'),
      );
      const authorize = await f.load();
      await waitFor(() => expect(f.acquire).toHaveBeenCalled());
      if (outcome === 'expired')
        vi.spyOn(Date, 'now').mockReturnValue(f.expiresAt + 1);
      else
        await authorize(
          supertest(f.replacement).post(`/session/${SESSION_ID}/cancel`),
        )
          .send({ promptId: PROMPT_ID })
          .expect(204);
      await waitFor(async () => {
        const status = await authorize(
          supertest(f.replacement).get(`/session/${SESSION_ID}/status`),
        );
        expect(status.body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: false,
        });
      });
      expect(f.acquire).toHaveBeenCalledOnce();
      expect(f.warm).not.toHaveBeenCalled();
      expect(f.releaseMount).not.toHaveBeenCalled();
      if (decided) {
        expect(state.model).toHaveBeenCalledOnce();
        expect(state.model.mock.calls[0][0].signal.aborted).toBe(true);
      } else expect(state.model).not.toHaveBeenCalled();
      expect(f.calls).not.toContain('model');
      expect(HostedWorkspaceBroker.prototype.execute).not.toHaveBeenCalled();
      const managed = (
        wakeDeps.last as { session: { managed: ManagedSession } }
      ).session.managed;
      expect(managed.authority.action(f.requestId)?.state).toBe(
        decided ? 'decided' : outcome,
      );
      const results = (await managed.sink.project()).filter(
        (item) => item.type === 'tool_result',
      );
      expect(results).toHaveLength(1);
      expect(JSON.stringify(results)).not.toContain('q1o2');
      expect(
        managed.authority
          .eventsInSequenceRange(1, managed.authority.committedSequence)
          .findLast(
            (event) =>
              event.kind === 'turn.settled' &&
              event.payload['turnId'] === PROMPT_ID,
          )?.payload,
      ).toMatchObject({ outcome: 'cancelled', stopReason: 'cancelled' });
      await managed.close();
    },
  );

  // 【補足】回答済みの質問を引き継ぎ、元のオーナーの acquire が成功した直後にターンを中断（abort）した場合、
  // モデルを呼ばずに cancelled で確定し、recoveryBlocked にならないことを検証する（acquire と取消の競合タイミング）。
  it('cold question recovery settles cancellation after the original owner is acquired', async () => {
    const f = await parkedQuestion(true, 'decided');
    const acquire = f.acquire.getMockImplementation()!;
    f.acquire.mockImplementation(async function (
      this: HostedWorkspaceBroker,
      expected,
    ) {
      await acquire.call(this, expected);
      (
        wakeDeps.last as { session: { active: { abort: AbortController } } }
      ).session.active.abort.abort();
    });
    const authorize = await f.load();
    const managed = (wakeDeps.last as { session: { managed: ManagedSession } })
      .session.managed;
    try {
      await waitFor(async () => {
        const status = await authorize(
          supertest(f.replacement).get(`/session/${SESSION_ID}/status`),
        );
        expect(status.body.hasActivePrompt).toBe(false);
      });
      const status = await authorize(
        supertest(f.replacement).get(`/session/${SESSION_ID}/status`),
      );
      expect(status.body.recoveryBlocked).toBe(false);
      expect(f.acquire).toHaveBeenCalledOnce();
      expect(f.warm).not.toHaveBeenCalled();
      expect(f.calls).not.toContain('model');
      expect(
        managed.authority
          .eventsInSequenceRange(1, managed.authority.committedSequence)
          .findLast(
            (event) =>
              event.kind === 'turn.settled' &&
              event.payload['turnId'] === PROMPT_ID,
          )?.payload,
      ).toMatchObject({ outcome: 'cancelled', stopReason: 'cancelled' });
    } finally {
      await managed.close();
    }
  });

  // 【補足】acquire で得た Runtime の束縛情報（bindingId / generation / workspaceGeneration / provisionerKind）の
  // いずれかが計画と違う場合、別の Runtime で代用（warm）せず、recoveryBlocked: true で止まることを検証する。
  // 違う環境で再開すると、ファイル状態などが元のターンと食い違うため。
  it.each([
    'bindingId',
    'generation',
    'workspaceGeneration',
    'provisionerKind',
  ])(
    'cold question recovery blocks changed %s without warming a substitute',
    async (changed) => {
      const f = await parkedQuestion();
      f.acquire.mockImplementation(async function (
        this: HostedWorkspaceBroker,
      ) {
        this.runtime = {
          ...f.runtime,
          ...(changed !== 'provisionerKind' ? { [changed]: 'changed' } : {}),
        };
        this.provisionerKind =
          changed === 'provisionerKind' ? 'ssh' : 'local-process';
      });
      const authorize = await f.load();
      await waitFor(async () => {
        const status = await authorize(
          supertest(f.replacement).get(`/session/${SESSION_ID}/status`),
        );
        expect(status.body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: true,
        });
      });
      expect(f.acquire).toHaveBeenCalledExactlyOnceWith({
        runtimeBindingId: f.runtime.bindingId,
        generation: f.runtime.generation,
      });
      expect(f.warm).not.toHaveBeenCalled();
      expect(f.releaseMount).not.toHaveBeenCalled();
      expect(state.model).not.toHaveBeenCalled();
      expect(HostedWorkspaceBroker.prototype.execute).not.toHaveBeenCalled();
      await (
        wakeDeps.last as { session: { managed: ManagedSession } }
      ).session.managed.close();
    },
  );

  // 【補足】承認待ち中にハーネスが死に（wait を HostedToolRecoveryRequiredError で失敗させる）、その間に承認モードが
  // yolo（すべて自動許可）へ変わった場合のコールドリストア後の挙動を、ツールの種類ごとに検証する。
  //   - write_file: 再開時にライブの承認モードを再確認し、yolo なので手動回答なしに代理許可されて 1 回実行される
  //   - exit_plan_mode（プランモード終了の承認）: モードが yolo でも自動許可されない特別な承認なので、1.1 秒待っても
  //     実行されず、手動の 'deny' で決定される（実行 0 回）
  // どちらも承認要求の 'decided' イベントはちょうど 1 件。
  it.each(['write_file', 'exit_plan_mode'] as const)(
    'rechecks live approval after a cold restore while preserving %s approval semantics',
    async (toolName) => {
      vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockImplementation(
        async function (this: HostedWorkspaceBroker) {
          this.runtime = {
            bindingId: 'original-binding',
            generation: '1',
            workspaceGeneration: '1',
          };
        },
      );
      const wait = vi
        .spyOn(HostedApprovalWaiters.prototype, 'wait')
        .mockRejectedValueOnce(
          new HostedToolRecoveryRequiredError('writer lost during approval'),
        );
      state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
        const call = {
          name: toolName,
          callId: 'original-call',
          args:
            toolName === 'write_file'
              ? { file_path: 'notes.txt', content: 'hello' }
              : { plan: 'Write the notes after approval.' },
          isClientInitiated: false,
          prompt_id: PROMPT_ID,
        };
        await toolTurn!.execute(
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
          'test-model',
          signal,
        );
        return { text: 'not reached', model: 'test-model' };
      });
      const server = await app(true);
      const created = await headers(supertest(server).post('/session'))
        .send({
          sessionId: SESSION_ID,
          sessionScope: 'thread',
          managedSessionStore: store(),
          toolProfile: files,
          approvalMode: 'default',
          approvalTimeoutMs: 60_000,
        })
        .expect(200);
      const prompt = [{ type: 'text', text: 'write notes' }];
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', created.body.clientId as string)
        .send({
          prompt,
          promptId: PROMPT_ID,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
          ...(toolName === 'exit_plan_mode'
            ? {
                approvalSelection: {
                  mode: 'default',
                  revision: 1,
                  planMode: true,
                },
              }
            : {}),
        })
        .expect(202);
      await waitFor(async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', created.body.clientId as string);
        expect(status.body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: true,
        });
      });
      const journal = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      const action = journal.events.findLast(
        (event) =>
          event.kind === 'action.changed' &&
          event.payload['state'] === 'requested',
      )!;
      expect(action).toBeDefined();
      const requestId = action.payload['requestId'] as string;
      await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .set('X-Qwen-Client-Id', created.body.clientId as string)
        .expect(204);
      wait.mockRestore();
      state.approvalSelections.set(SESSION_ID, { mode: 'yolo', revision: 2 });
      state.model.mockResolvedValue({ text: 'done', model: 'test-model' });
      const replacement = await app(true);
      const loaded = await headers(
        supertest(replacement).post(`/session/${SESSION_ID}/load`),
      )
        .send({ managedSessionStore: store(), driveRuntimeRecovery: true })
        .expect(200);
      if (toolName === 'exit_plan_mode') {
        await new Promise((resolve) => setTimeout(resolve, 1_100));
        expect(HostedWorkspaceBroker.prototype.execute).not.toHaveBeenCalled();
        await headers(
          supertest(replacement).post(
            `/session/${SESSION_ID}/actions/${requestId}/resolve`,
          ),
        )
          .set('X-Qwen-Client-Id', loaded.body.clientId as string)
          .send({
            optionId: 'deny',
            inputRevision: 1,
            policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
          })
          .expect(200);
      }
      await waitFor(async () => {
        const status = await headers(
          supertest(replacement).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', loaded.body.clientId as string);
        expect(status.body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: false,
        });
      });
      expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledTimes(
        toolName === 'write_file' ? 1 : 0,
      );
      const restored = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      expect(
        restored.events.filter(
          (event) =>
            event.kind === 'action.changed' &&
            event.payload['requestId'] === requestId &&
            event.payload['state'] === 'decided',
        ),
      ).toHaveLength(1);
      await headers(
        supertest(replacement).post(`/session/${SESSION_ID}/detach`),
      )
        .set('X-Qwen-Client-Id', loaded.body.clientId as string)
        .expect(204);
    },
  );

  // 【補足】ライブの承認ポリシー問い合わせ（state.approvalQueries に記録される）を行うのは、それに対応した
  // ツールプロファイルだけであることを検証する。files/2 と read/1（読み取り専用）は問い合わせない（live=false）。
  it.each([
    ['hosted-workspace-files/1', true],
    ['hosted-workspace-files/2', false],
    ['hosted-workspace-files/3', true],
    ['hosted-workspace-shell/1', true],
    ['hosted-workspace-read/1', false],
  ] as const)(
    'queries live policy only for eligible profile %s',
    async (toolProfile, live) => {
      state.model.mockImplementation(async ({ toolTurn, signal }) => {
        const call = {
          name: 'read_file',
          callId: randomUUID(),
          args: { file_path: 'notes.txt' },
          isClientInitiated: false,
          prompt_id: PROMPT_ID,
        };
        await toolTurn!.execute(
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
          'test-model',
          signal,
        );
        await toolTurn!.consumeResults();
        return { text: 'done', model: 'test-model' };
      });
      const server = await app(true);
      const created = await headers(supertest(server).post('/session'))
        .send({
          sessionId: SESSION_ID,
          sessionScope: 'thread',
          managedSessionStore: store(),
          toolProfile,
          approvalMode: 'yolo',
        })
        .expect(200);
      const prompt = [{ type: 'text', text: 'read notes' }];
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', created.body.clientId as string)
        .send({
          prompt,
          promptId: PROMPT_ID,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        })
        .expect(202);
      await waitFor(async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', created.body.clientId as string);
        expect(status.body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: false,
        });
      });
      expect(state.approvalQueries.length > 0).toBe(live);
      expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledOnce();
      await headers(supertest(server).delete(`/session/${SESSION_ID}`))
        .set('X-Qwen-Client-Id', created.body.clientId as string)
        .expect(204);
    },
  );

  // 【補足】一時ディレクトリ配下に保存された「セッション定義（managed-definition）」の JSON をすべて読み出す。
  // セッション作成時に承認モード・期限などがどう固定（pin）されたかを検証するために使う。ドットで始まる一時ファイルは除外。
  async function definitions(): Promise<unknown[]> {
    const paths = (await readdir(state.root, { recursive: true })).filter(
      (entry) =>
        entry.includes(`managed-definition${path.sep}`) &&
        !path.basename(entry).startsWith('.'),
    );
    return Promise.all(
      paths.map(async (entry) =>
        JSON.parse(await readFile(path.join(state.root, entry), 'utf8')),
      ),
    );
  }

  // 【補足】ファイル系セッションでは、分類器（classifier）が安全性を判定して自動許可する 'auto' モードを受け付けること。
  it('accepts the classifier auto mode for a files Session', async () => {
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: files,
      approvalMode: 'auto',
    });
    expect(created.status).toBe(200);
    expect(created.body.approvalMode).toBe('auto');
    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
      'X-Qwen-Client-Id',
      created.body.clientId as string,
    );
  });

  // 【補足】ツールありのセッションでは、承認を求めうる妥当なモードだけを作成時に固定し、それ以外を 400 で拒否することを検証する。
  //   - 'plan' / null / 期限 999ms（短すぎる）→ 400 invalid_hosted_approval、定義ファイルも作られない
  //   - ツールなし（toolProfile なし）のセッションでは承認モードは無意味なので、'plan' でも作成でき、定義に承認設定は残らない
  it('pins a mode that can ask at creation and refuses other modes', async () => {
    const server = await app(true);
    const create = (extra: Record<string, unknown>) =>
      headers(supertest(server).post('/session')).send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        ...extra,
      });
    for (const extra of [
      { approvalMode: 'plan' },
      { approvalMode: null },
      { approvalMode: 'default', approvalTimeoutMs: 999 },
    ]) {
      const refused = await create({ toolProfile: files, ...extra });
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('invalid_hosted_approval');
    }
    expect(await definitions()).toEqual([]);

    const noTools = await create({ approvalMode: 'plan' });
    expect(noTools.status).toBe(200);
    expect(noTools.body).not.toHaveProperty('approvalMode');
    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
      'X-Qwen-Client-Id',
      noTools.body.clientId as string,
    );
    expect(await definitions()).toEqual([
      { engine: 'managed', sessionId: SESSION_ID },
    ]);
  });

  // 【補足】保存済みの定義に不正な承認設定（plan モード、期限なし、モードなし）があるツールセッションは、
  // load 時に 409 hosted_tool_profile_conflict で拒否することを検証する。openManagedSession で定義を直接書き込んで
  // 「過去の不正データ」を作り、それを読み込ませている。
  it.each([
    { approvalMode: 'plan', approvalTimeoutMs: 60_000 },
    { approvalMode: 'default' },
    { approvalTimeoutMs: 60_000 },
  ])(
    'refuses to load a tool Session whose saved approval is %o',
    async (saved) => {
      const sessionKey = {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      };
      const resourceStore = LocalManagedSessionResourceStore.create({
        runtimeBaseDir: state.root,
        sessionKey,
      });
      const managed = await openManagedSession({
        runtimeBaseDir: state.root,
        transcriptPath: '',
        sessionId: SESSION_ID,
        sessionKey,
        cwd: state.root,
        version: 'hosted-harness/1',
        workerId: BOOT_ID,
        activationLeaseDurationMs: 60_000,
        journalStore: new LocalJsonlManagedSessionJournalStore({
          runtimeBaseDir: state.root,
          sessionId: SESSION_ID,
          transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        }),
        resourceStore,
        create: {
          definitionRef: await resourceStore.publish(
            'managed-definition',
            Buffer.from(
              JSON.stringify({
                engine: 'managed',
                sessionId: SESSION_ID,
                toolProfile: files,
                ...saved,
              }),
            ),
          ),
          rootSnapshotRef: await resourceStore.publish(
            'managed-root',
            Buffer.from(JSON.stringify({ cwd: state.root })),
          ),
          createdBy: 'hosted-harness',
        },
        requireNew: true,
      });
      await managed.close();
      const loaded = await headers(
        supertest(await app(true)).post(`/session/${SESSION_ID}/load`),
      ).send({ managedSessionStore: store(), toolProfile: files });
      expect(loaded.status).toBe(409);
      expect(loaded.body.code).toBe('hosted_tool_profile_conflict');
    },
  );

  // 【補足】yolo で作成されても後で承認モードを選べる（selectable）よう、定義には妥当な期限が固定される。
  // 指定の 5ms は不正値なので、既定の HOSTED_APPROVAL_TIMEOUT_MS に置き換えられることを確認する。
  it('pins valid approval settings for a selectable yolo Session', async () => {
    const created = await headers(
      supertest(await app(true)).post('/session'),
    ).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: files,
      approvalMode: 'yolo',
      approvalTimeoutMs: 5,
    });
    expect(created.status).toBe(200);
    expect(created.body.approvalMode).toBe('yolo');
    expect(await definitions()).toEqual([
      {
        engine: 'managed',
        sessionId: SESSION_ID,
        toolProfile: files,
        approvalMode: 'yolo',
        approvalTimeoutMs: HOSTED_APPROVAL_TIMEOUT_MS,
      },
    ]);
  });

  // 【補足】初期承認モードごとに、エージェント定義（agentDefinition）と独自の承認期限（12,345ms）が定義に保たれたまま、
  // ターン単位の承認モード上書き（prompt の approvalSelection）がライブ／コールド両方で効くことを検証する。
  // 手順:
  //   1. 作成 → 定義を確認（yolo のときは承認設定を保存しない）
  //   2. send('default', 1): 承認を求められ、期限が初期モードに応じた値であることを確認して allow
  //   3. send('yolo', 2): 承認なしで実行
  //   4. detach → 新ハーネスで同じ create は 409（作成済み）、load で再接続 → send('default', 3)
  //   5. 実行 3 回、定義ファイルとジャーナルヘッダーの definitionRef が最初と同一（定義を作り直していない）
  it.each(['default', 'auto-edit', 'auto', 'yolo'] as const)(
    'keeps custom initial %s identity and timeout while applying live and cold Turn overrides',
    async (initialMode) => {
      const identity = {
        agentId: `agent_${'a'.repeat(32)}`,
        revision: '1',
        digest: 'b'.repeat(64),
      };
      const agentDefinition = { ...identity, model: { id: 'configured' } };
      const requestIds: string[] = [];
      const wait = HostedApprovalWaiters.prototype.wait;
      vi.spyOn(HostedApprovalWaiters.prototype, 'wait').mockImplementation(
        function (this: HostedApprovalWaiters, requestId, ...rest) {
          requestIds.push(requestId);
          return wait.call(this, requestId, ...rest);
        },
      );
      state.model.mockImplementation(async ({ toolTurn, signal }) => {
        const call = {
          name: 'write_file',
          callId: randomUUID(),
          args: { file_path: 'override.txt', content: 'selected' },
          isClientInitiated: false,
          prompt_id: PROMPT_ID,
        };
        await toolTurn!.execute(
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
          'test-model',
          signal,
        );
        await toolTurn!.consumeResults();
        return { text: 'done', model: 'test-model' };
      });
      let server = await app(true);
      const createBody = {
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: files,
        approvalMode: initialMode,
        approvalTimeoutMs: 12_345,
        agentDefinition,
      };
      const created = await headers(supertest(server).post('/session')).send(
        createBody,
      );
      expect(created.status).toBe(200);
      let clientId = created.body.clientId as string;
      const saved = {
        engine: 'managed',
        sessionId: SESSION_ID,
        agentDefinition,
        toolProfile: files,
        ...(initialMode === 'yolo'
          ? {}
          : {
              approvalMode: initialMode,
              approvalTimeoutMs: 12_345,
            }),
      };
      expect(await definitions()).toEqual([saved]);
      const initialJournal = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      // 【補足】指定の承認モード・リビジョンで 1 ターン実行するヘルパー。default なら承認要求の options から
      // 期限（expiresAt - createdAt）を検証して allow を送り、ターン完了まで待つ。
      const send = async (mode: 'default' | 'yolo', revision: number) => {
        const prompt = [
          { type: 'text', text: 'write using the admitted policy' },
        ];
        const promptId = randomUUID();
        const askedBefore = requestIds.length;
        await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
          .set('X-Qwen-Client-Id', clientId)
          .send({
            prompt,
            promptId,
            payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
            approvalSelection: { mode, revision },
          })
          .expect(202);
        if (mode === 'default') {
          await waitFor(() => expect(requestIds).toHaveLength(askedBefore + 1));
          const resources = LocalManagedSessionResourceStore.create({
            runtimeBaseDir: state.root,
            sessionKey: {
              tenantId: 'tenant',
              workspaceId: 'workspace',
              sessionId: SESSION_ID,
            },
          });
          const journal = await LocalJsonlManagedSessionJournalStore.read({
            transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
            runtimeBaseDir: state.root,
            sessionKey: {
              tenantId: 'tenant',
              workspaceId: 'workspace',
              sessionId: SESSION_ID,
            },
          });
          const requested = journal.events.findLast(
            (event) =>
              event.kind === 'action.changed' &&
              event.payload['requestId'] === requestIds.at(-1),
          );
          const options = JSON.parse(
            (
              await resources.read(
                assertManagedSessionDurableRef(
                  requested!.payload['optionsRef'],
                  'approval options',
                ),
              )
            ).toString('utf8'),
          );
          expect(options.expiresAt - options.createdAt).toBe(
            initialMode === 'yolo' ? HOSTED_APPROVAL_TIMEOUT_MS : 12_345,
          );
          await headers(
            supertest(server).post(
              `/session/${SESSION_ID}/actions/${requestIds.at(-1)}/resolve`,
            ),
          )
            .set('X-Qwen-Client-Id', clientId)
            .send({
              optionId: 'allow',
              inputRevision: 1,
              policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
            })
            .expect(200);
        }
        await waitFor(async () => {
          const status = await headers(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          ).set('X-Qwen-Client-Id', clientId);
          expect(status.body).toMatchObject({
            hasActivePrompt: false,
            recoveryBlocked: false,
          });
        });
        expect(requestIds).toHaveLength(
          askedBefore + (mode === 'default' ? 1 : 0),
        );
      };
      await send('default', 1);
      await send('yolo', 2);
      await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .set('X-Qwen-Client-Id', clientId)
        .expect(204);
      server = await app(true);
      // An earlier committed create whose ACK was lost still conflicts;
      // the connector must load its original definition instead of recreating it.
      // （日本語）以前にコミット済みの create は、その ACK（応答）が失われていても衝突（409）になる。
      // コネクター（Java 側）は作り直すのではなく、元の定義を load しなければならない。
      await headers(supertest(server).post('/session'))
        .send(createBody)
        .expect(409);
      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      ).send({
        managedSessionStore: store(),
        toolProfile: files,
        agentDefinition: identity,
      });
      expect(loaded.status).toBe(200);
      expect(loaded.body.approvalMode).toBe(initialMode);
      clientId = loaded.body.clientId as string;
      await send('default', 3);
      expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledTimes(3);
      for (const definition of await definitions())
        expect(definition).toEqual(saved);
      const finalJournal = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      expect(finalJournal.header!.definitionRef).toEqual(
        initialJournal.header!.definitionRef,
      );
      await headers(supertest(server).delete(`/session/${SESSION_ID}`))
        .set('X-Qwen-Client-Id', clientId)
        .expect(204);
    },
  );

  // 【補足】/actions/:requestId/resolve ルートの基本契約を、複数ターン・再ロードをまたいで検証する。
  //   - 別クライアント ID → 404 hosted_session_not_found、未知の requestId → 404 action_not_found
  //   - 不正な optionId（'later'）→ 400 invalid_action_response
  //   - options の読み取り失敗 → 503 action_resolution_failed（何も書き込まない）。stderr にログが出る
  //   - 正常な allow → 200 decided。同じ回答の再送は 200（冪等）、異なる回答（deny）は 409 action_already_resolved
  //   - セッション削除→ load 後の 2 ターン目では新しい requestId で再び尋ねられ、実行は合計 2 回
  it('answers approvals through the resolve route across turns and a reload', async () => {
    const requestIds: string[] = [];
    const wait = HostedApprovalWaiters.prototype.wait;
    vi.spyOn(HostedApprovalWaiters.prototype, 'wait').mockImplementation(
      function (this: HostedApprovalWaiters, requestId, ...rest) {
        requestIds.push(requestId);
        return wait.call(this, requestId, ...rest);
      },
    );
    state.model.mockImplementation(async ({ toolTurn, signal }) => {
      const call = {
        name: 'write_file',
        callId: randomUUID(),
        args: { file_path: 'notes.txt', content: 'hello' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      await toolTurn!.execute(
        [call],
        [
          {
            functionCall: { id: call.callId, name: call.name, args: call.args },
          },
        ],
        'test-model',
        signal,
      );
      await toolTurn!.consumeResults();
      return { text: 'done', model: 'test-model' };
    });
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: files,
      approvalMode: 'default',
      approvalTimeoutMs: 60_000,
    });
    expect(created.status).toBe(200);
    expect(created.body.approvalMode).toBe('default');
    expect(await definitions()).toEqual([
      {
        engine: 'managed',
        sessionId: SESSION_ID,
        toolProfile: files,
        approvalMode: 'default',
        approvalTimeoutMs: 60_000,
      },
    ]);
    const answer = (clientId: string, requestId: string, optionId: string) =>
      headers(
        supertest(server).post(
          `/session/${SESSION_ID}/actions/${requestId}/resolve`,
        ),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          optionId,
          inputRevision: 1,
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        });
    const runTurn = async (clientId: string, promptId: string) => {
      const prompt = [{ type: 'text', text: 'write notes' }];
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send({
          prompt,
          promptId,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        })
        .expect(202);
      const count = requestIds.length + 1;
      await waitFor(() => expect(requestIds).toHaveLength(count));
      return requestIds.at(-1)!;
    };
    const finished = async (clientId: string) =>
      waitFor(async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: false,
        });
      });

    let clientId = created.body.clientId as string;
    const first = await runTurn(clientId, PROMPT_ID);
    const missing = await answer('other-client', first, 'allow');
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('hosted_session_not_found');
    const unknown = await answer(
      clientId,
      `tool_approval_${'0'.repeat(32)}`,
      'allow',
    );
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('action_not_found');
    const invalid = await answer(clientId, first, 'later');
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_action_response');
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    // Reading the options fails before anything is written.
    // （日本語）何かを書き込む前に、承認選択肢（options）の読み取りが失敗する。
    const failure = vi
      .spyOn(LocalManagedSessionResourceStore.prototype, 'read')
      .mockRejectedValueOnce(new Error('store down'));
    const failed = await answer(clientId, first, 'allow');
    expect(failed.status).toBe(503);
    expect(failed.body.code).toBe('action_resolution_failed');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('store down'));
    failure.mockRestore();
    log.mockRestore();
    const allowed = await answer(clientId, first, 'allow');
    expect(allowed.status).toBe(200);
    expect(allowed.body).toEqual({
      requestId: first,
      state: 'decided',
      optionId: 'allow',
    });
    await finished(clientId);
    expect((await answer(clientId, first, 'allow')).status).toBe(200);
    const changed = await answer(clientId, first, 'deny');
    expect(changed.status).toBe(409);
    expect(changed.body.code).toBe('action_already_resolved');

    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
      'X-Qwen-Client-Id',
      clientId,
    );
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(200);
    expect(loaded.body.approvalMode).toBe('default');
    clientId = loaded.body.clientId as string;
    const secondPrompt = randomUUID();
    const second = await runTurn(clientId, secondPrompt);
    expect(second).not.toBe(first);
    expect((await answer(clientId, second, 'allow')).status).toBe(200);
    await finished(clientId);

    expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledTimes(2);
    const transcript = await headers(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(
      transcript.body.events
        .filter((event: { type: string }) => event.type === 'turn_complete')
        .map((event: { promptId: string }) => event.promptId),
    ).toEqual([PROMPT_ID, secondPrompt]);
    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
      'X-Qwen-Client-Id',
      clientId,
    );
  });

  // 【補足】edit ツールの承認待ちで止まったセッションを用意する共通ヘルパー。戻り値:
  //   - answer(optionId): 最新の承認要求へ回答を送る
  //   - status(): セッション状態を取得
  //   - submit(promptId): 追加のプロンプトを送り、新しい承認要求が出るまで待つ
  async function waitingSession() {
    const requestIds: string[] = [];
    const wait = HostedApprovalWaiters.prototype.wait;
    vi.spyOn(HostedApprovalWaiters.prototype, 'wait').mockImplementation(
      function (this: HostedApprovalWaiters, requestId, ...rest) {
        requestIds.push(requestId);
        return wait.call(this, requestId, ...rest);
      },
    );
    state.model.mockImplementation(async ({ toolTurn, signal }) => {
      const call = {
        name: 'edit',
        callId: 'call-1',
        args: { file_path: 'a.txt', old_string: 'a', new_string: 'b' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      await toolTurn!.execute(
        [call],
        [
          {
            functionCall: { id: call.callId, name: call.name, args: call.args },
          },
        ],
        'test-model',
        signal,
      );
      await toolTurn!.consumeResults();
      return { text: 'done', model: 'test-model' };
    });
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: files,
      approvalMode: 'default',
    });
    const clientId = created.body.clientId as string;
    const prompt = [{ type: 'text', text: 'edit a' }];
    const submit = async (promptId: string) => {
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send({
          prompt,
          promptId,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        })
        .expect(202);
      const count = requestIds.length + 1;
      await waitFor(() => expect(requestIds).toHaveLength(count));
    };
    await submit(PROMPT_ID);
    const answer = (optionId: string) =>
      headers(
        supertest(server).post(
          `/session/${SESSION_ID}/actions/${requestIds.at(-1)}/resolve`,
        ),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          optionId,
          inputRevision: 1,
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        });
    const status = async () =>
      (
        await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId)
      ).body;
    return { server, clientId, answer, status, submit };
  }

  // 【補足】モデル応答のストリーミング中に再試行が起き、すでに送った途中の文字列（orphaned prefix）を取り消した場合、
  // message_retracted イベントがトランスクリプトに 1 件入ることを検証する。fromSequence は取り消し対象の最初のチャンク ID を指し、
  // retraction は孤立チャンクと再送チャンクの間に位置し、その後のチャンクを連結すると 'recovered' になる。
  // UI が取り消された部分を画面から消せるようにするための仕組み。
  it('streams a message_retracted envelope when a restarted attempt retracts its prefix', async () => {
    state.model.mockImplementationOnce(async (input) => {
      const deltas = (
        input as {
          textDeltas?: {
            delta(text: string): Promise<void>;
            retract(): Promise<void>;
          };
        }
      ).textDeltas;
      await deltas!.delta('orphaned prefix');
      await deltas!.retract();
      await deltas!.delta('recovered');
      return { text: 'recovered', model: 'test-model' };
    });
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: files,
      approvalMode: 'yolo',
    });
    const clientId = created.body.clientId as string;
    const prompt = [{ type: 'text', text: 'retry' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await waitFor(async () => {
      const status = await headers(
        supertest(server).get(`/session/${SESSION_ID}/status`),
      ).set('X-Qwen-Client-Id', clientId);
      expect(status.body.hasActivePrompt).toBe(false);
    });
    const transcript = await headers(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', clientId);
    const events = transcript.body.events as Array<{
      id: number;
      type: string;
      promptId?: string;
      data?: {
        turnId?: string;
        messageId?: string;
        fromSequence?: number;
        update?: { sessionUpdate?: string; content?: { text?: string } };
      };
    }>;
    const chunks = events.filter((event) => event.type === 'session_update');
    const retractions = events.filter(
      (event) => event.type === 'message_retracted',
    );
    expect(retractions).toHaveLength(1);
    expect(retractions[0]!.promptId).toBe(PROMPT_ID);
    expect(retractions[0]!.data?.turnId).toBe(PROMPT_ID);
    // The retraction names the orphaned prefix's first delta and lands
    // between the orphaned chunks and the replay's.
    // （日本語）取り消しイベントは孤立したプレフィックスの最初のデルタを名指しし、孤立チャンクと再送チャンクの間に置かれる。
    expect(retractions[0]!.data?.fromSequence).toBe(chunks[0]!.id);
    expect(retractions[0]!.id).toBeGreaterThan(chunks[0]!.id);
    const replayed = chunks.filter((chunk) => chunk.id > retractions[0]!.id);
    expect(
      replayed.map((chunk) => chunk.data?.update?.content?.text).join(''),
    ).toBe('recovered');
    expect(transcript.body.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'turn_complete', promptId: PROMPT_ID }),
      ]),
    );
    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
      'X-Qwen-Client-Id',
      clientId,
    );
  });

  // 【補足】回答をジャーナルに記録する書き込み（appendTransaction）が失敗した場合、セッションは即座に
  // recoveryBlocked となり、以後の回答・新規プロンプト・continue/cancel・files/rewind のどれもが
  // 409 hosted_turn_recovery_required（reason: writes_stopped）で拒否されることを検証する。
  // 書き込めない状態で処理を続けると、記録と実際の副作用が食い違うため。
  it('blocks the Session at once when recording an answer stops its writes', async () => {
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    const { server, clientId, answer, status } = await waitingSession();
    vi.spyOn(
      LocalJsonlManagedSessionJournalHandle.prototype,
      'appendTransaction',
    ).mockRejectedValueOnce(new Error('journal down'));
    const failed = await answer('allow');
    expect(failed.status).toBe(409);
    expect(failed.body.code).toBe('hosted_turn_recovery_required');
    expect(failed.body.reason).toBe('writes_stopped');
    await waitFor(async () =>
      expect(await status()).toMatchObject({
        hasActivePrompt: false,
        recoveryBlocked: true,
      }),
    );
    expect(HostedWorkspaceBroker.prototype.prepare).not.toHaveBeenCalled();
    expect((await answer('allow')).body.code).toBe(
      'hosted_turn_recovery_required',
    );
    expect((await answer('allow')).body.reason).toBe('writes_stopped');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('journal down'));
    // The stopped writer outranks turn_blocked on every gate, not only the
    // resolve route: a fresh prompt and both runtime routes name it.
    // （日本語）書き込み停止（stopped writer）は、resolve ルートだけでなくすべてのゲートで turn_blocked より優先される。
    // 新しいプロンプトも、両方の Runtime ルート（continue / cancel）もこの理由を返す。
    const followUp = [{ type: 'text', text: 'again' }];
    const prompted = await headers(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt: followUp,
        promptId: randomUUID(),
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(followUp)).digest('hex')}`,
      });
    expect(prompted.status).toBe(409);
    expect(prompted.body.code).toBe('hosted_turn_recovery_required');
    expect(prompted.body.reason).toBe('writes_stopped');
    for (const route of ['continue', 'cancel'] as const) {
      const refused = await headers(
        supertest(server).post(
          `/session/${SESSION_ID}/managed-runtime/${route}`,
        ),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          promptId: PROMPT_ID,
          checkpointId: 'ckpt-lost',
          activationId: 'act-lost',
        });
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('hosted_turn_recovery_required');
      expect(refused.body.reason).toBe('writes_stopped');
    }
    // The same outrank pins the files/rewind gate: it carries the busy code
    // before any body validation, so a stopped writer is named here too.
    // （日本語）同じ優先順位が files/rewind（ファイル巻き戻し）のゲートも固定する。このゲートはボディ検証より前に
    // ビジーコードを返すので、ここでも書き込み停止が理由として示される。
    const rewound = await headers(
      supertest(server).post(`/session/${SESSION_ID}/files/rewind`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({ requestId: randomUUID(), promptId: PROMPT_ID });
    expect(rewound.status).toBe(409);
    expect(rewound.body.code).toBe('hosted_turn_recovery_required');
    expect(rewound.body.reason).toBe('writes_stopped');
  });

  // 【補足】承認後のファイル編集の実行応答が失われた（execute が失敗）場合、ファイル履歴に保留中のターン（pendingTurn）が残る。
  // その状態で detach → load すると、409 hosted_turn_recovery_required（reason: file_history_unsettled）で拒否され、
  // 拒否理由の詳細が stderr に記録され、Workspace の取得・実行・ファイル履歴操作・モデル呼び出しが一切起きないことを検証する。
  // 編集が反映されたか不明なまま再実行すると二重編集になりうるため。
  it('retains the turn recovery error on cold load of a pending file edit', async () => {
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    const { server, clientId, answer, status } = await waitingSession();
    vi.mocked(HostedWorkspaceBroker.prototype.execute).mockRejectedValueOnce(
      new Error('lost execution reply'),
    );
    expect((await answer('allow')).status).toBe(200);
    await waitFor(async () =>
      expect(await status()).toMatchObject({
        hasActivePrompt: false,
        recoveryBlocked: true,
      }),
    );
    const history = await headers(
      supertest(server).get(`/session/${SESSION_ID}/files/history`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(history.body.history.pendingTurn).toBe(PROMPT_ID);
    await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .set('X-Qwen-Client-Id', clientId)
      .send({})
      .expect(204);
    vi.mocked(HostedWorkspaceBroker.prototype.acquire).mockClear();
    vi.mocked(HostedWorkspaceBroker.prototype.execute).mockClear();
    vi.mocked(HostedWorkspaceBroker.prototype.fileHistory).mockClear();
    state.model.mockClear();
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store(), toolProfile: files });
    expect(loaded.status).toBe(409);
    expect(loaded.body.code).toBe('hosted_turn_recovery_required');
    expect(loaded.body.reason).toBe('file_history_unsettled');
    expect(log.mock.calls.map(([line]) => line)).toContain(
      `qwen serve: Hosted Session ${SESSION_ID} load refused (file_history_pending): {"pendingTurn":"${PROMPT_ID}","pendingUndo":null,"unsettled":"${PROMPT_ID}","takeover":false,"ground":"phase_await_runtime","groundDetail":null}`,
    );
    expect(HostedWorkspaceBroker.prototype.acquire).not.toHaveBeenCalled();
    expect(HostedWorkspaceBroker.prototype.execute).not.toHaveBeenCalled();
    expect(HostedWorkspaceBroker.prototype.fileHistory).not.toHaveBeenCalled();
    expect(state.model).not.toHaveBeenCalled();
  });

  // 【補足】ファイル編集の実行自体は成功したが、その後の段階で中断した場合、再ロードで保存済みの結果を使って続行し、
  // ツールを再配送（redispatch）しないことを検証する。
  //   - pending-snapshot: 実行後のスナップショット取得の応答が失われた → 再ロード時に snapshot をやり直す
  //   - history-settled: 履歴は確定したが、モデル継続の前に中断した → 再ロード時は bind だけ行う
  // どちらも execute は合計 1 回、release も 1 回で、さらに再ロードしても増えない。
  it.each(['pending-snapshot', 'history-settled'])(
    'reloads settled file results after %s without redispatch',
    async (phase) => {
      vi.spyOn(stdio, 'writeStderrLineSafe').mockImplementation(() => {});
      const { server, clientId, answer, status } = await waitingSession();
      const fileState = {
        ownerSessionId: SESSION_ID,
        snapshots: [],
        files: {},
      };
      if (phase === 'pending-snapshot') {
        vi.mocked(
          HostedWorkspaceBroker.prototype.fileHistory,
        ).mockImplementation(async (operation) => {
          if (operation.action === 'snapshot')
            throw new Error('snapshot reply lost');
          return fileState;
        });
      } else {
        vi.spyOn(
          HostedWorkspaceToolTurn.prototype,
          'consumeResults',
        ).mockRejectedValueOnce(
          new HostedToolRecoveryRequiredError(
            new Error('interrupted before model continuation'),
          ),
        );
      }
      expect((await answer('allow')).status).toBe(200);
      await waitFor(async () =>
        expect(await status()).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: true,
        }),
      );
      expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledOnce();
      await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .set('X-Qwen-Client-Id', clientId)
        .send({})
        .expect(204);
      vi.mocked(HostedWorkspaceBroker.prototype.fileHistory)
        .mockResolvedValue(fileState)
        .mockClear();
      state.model.mockImplementationOnce(
        async ({ toolTurn, resumeFromToolResults }) => {
          expect(resumeFromToolResults).toHaveLength(1);
          await toolTurn!.consumeResults();
          return {
            text: 'resumed from saved file result',
            model: 'test-model',
          };
        },
      );
      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      ).send({ managedSessionStore: store(), toolProfile: files });
      expect(loaded.status).toBe(200);
      const recoveredId = loaded.body.clientId as string;
      await waitFor(async () => {
        const response = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', recoveredId);
        expect(response.body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: false,
        });
      });
      expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledOnce();
      expect(HostedWorkspaceBroker.prototype.fileHistory).toHaveBeenCalledWith(
        expect.objectContaining({
          action: phase === 'pending-snapshot' ? 'snapshot' : 'bind',
        }),
      );
      const history = await headers(
        supertest(server).get(`/session/${SESSION_ID}/files/history`),
      ).set('X-Qwen-Client-Id', recoveredId);
      expect(history.body.history.pendingTurn).toBeNull();
      expect(HostedWorkspaceBroker.prototype.release).toHaveBeenCalledOnce();
      await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .set('X-Qwen-Client-Id', recoveredId)
        .send({})
        .expect(204);
      expect(
        (
          await headers(
            supertest(server).post(`/session/${SESSION_ID}/load`),
          ).send({ managedSessionStore: store(), toolProfile: files })
        ).status,
      ).toBe(200);
      expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledOnce();
      expect(HostedWorkspaceBroker.prototype.release).toHaveBeenCalledOnce();
    },
  );

  // 【補足】承認待ちで生きているターンがある常駐セッションに対する /load の振る舞いを検証する。
  //   - テナント / Workspace / ストア URL が違う load はすべて 409 で拒否（固定された束縛で守る）
  //   - 回復フラグなし、または別プロファイル指定の load も 409
  //   - passiveManagedRuntimeRecovery: true の load は、同じ clientId で既存ターンに再接続（新しい writer を開かない）
  // その後 cancel するとターンは cancelled で終わり、遅れて届いた回答は 409 action_cancelled になる。
  it('passively reattaches a live Turn and cancels it without opening another writer', async () => {
    const { server, clientId, answer, status } = await waitingSession();
    // The frozen binding fences both resident reattach branches: a foreign
    // tenant or Workspace meets the budget-bounded already_attached refusal,
    // while a drifted Session Store address refuses with the retryable
    // conflict its only caller needs to retry instead of failing the Turn.
    // （日本語）固定された束縛（binding）は、常駐セッションへの再接続の両経路（passive / drive）を守る。
    // 別のテナントや Workspace は、予算付き（回数上限のある）already_attached 拒否に当たる。
    // 一方、Session Store のアドレスがずれた場合は、唯一の呼び出し元がターンを失敗させず再試行できるよう、
    // 再試行可能な衝突（409）で拒否する。
    for (const [changed, expected] of [
      [{ tenantId: 'other' }, 409],
      [{ workspaceId: 'other' }, 409],
      [{ baseUrl: 'https://other-store.test' }, 409],
    ] as const) {
      for (const recovery of [
        { passiveManagedRuntimeRecovery: true },
        { driveRuntimeRecovery: true },
      ]) {
        const refused = await headers(
          supertest(server).post(`/session/${SESSION_ID}/load`),
        ).send({
          managedSessionStore: { ...store(), ...changed },
          ...recovery,
        });
        expect(refused.status).toBe(expected);
      }
    }
    await headers(supertest(server).post(`/session/${SESSION_ID}/load`))
      .send({ managedSessionStore: store(), toolProfile: files })
      .expect(409);
    await headers(supertest(server).post(`/session/${SESSION_ID}/load`))
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-shell/1',
        passiveManagedRuntimeRecovery: true,
      })
      .expect(409);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: store(),
      passiveManagedRuntimeRecovery: true,
    });
    expect(loaded.status).toBe(200);
    expect(loaded.body).toMatchObject({ clientId, approvalMode: 'default' });
    expect(loaded.body._meta).toBeUndefined();
    expect(await status()).toMatchObject({ hasActivePrompt: true });
    await headers(supertest(server).post(`/session/${SESSION_ID}/cancel`))
      .set('X-Qwen-Client-Id', loaded.body.clientId as string)
      .expect(204);
    await waitFor(async () =>
      expect(await status()).toMatchObject({
        hasActivePrompt: false,
        recoveryBlocked: false,
      }),
    );
    expect(HostedWorkspaceBroker.prototype.prepare).not.toHaveBeenCalled();
    expect(HostedWorkspaceBroker.prototype.release).toHaveBeenCalledOnce();
    const transcript = await headers(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(transcript.body.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'turn_complete',
          promptId: PROMPT_ID,
          data: expect.objectContaining({ stopReason: 'cancelled' }),
        }),
      ]),
    );
    const late = await answer('allow');
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('action_cancelled');
  });

  // 【補足】cancel 処理中に resolveAction が失敗（'fenced'＝別の writer に締め出された）してセッションが recoveryBlocked に
  // なった後は、回答が 409 hosted_turn_recovery_required（reason: turn_blocked）で拒否されることを検証する。
  it('refuses answers once the Session is recovery-blocked', async () => {
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    const { server, clientId, answer, status } = await waitingSession();
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'resolveAction',
    ).mockRejectedValueOnce(new Error('fenced'));
    await headers(supertest(server).post(`/session/${SESSION_ID}/cancel`))
      .set('X-Qwen-Client-Id', clientId)
      .expect(204);
    await waitFor(async () =>
      expect(await status()).toMatchObject({
        hasActivePrompt: false,
        recoveryBlocked: true,
      }),
    );
    const refused = await answer('allow');
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_turn_recovery_required');
    expect(refused.body.reason).toBe('turn_blocked');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('fenced'));
  });

  // 【補足】あるターンで承認を拒否（deny）した後でも、次のターンでは同じ種類の呼び出しについて改めて承認を求めることを検証する
  // （拒否を「以後ずっと拒否」と覚えない）。2 ターン目で allow → 実行は 1 回、両ターンとも turn_complete になる。
  it('asks again in the Turn after one whose calls were all refused', async () => {
    const { server, clientId, answer, status, submit } = await waitingSession();
    const finished = () =>
      waitFor(async () =>
        expect(await status()).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: false,
        }),
      );
    expect(await definitions()).toEqual([
      {
        engine: 'managed',
        sessionId: SESSION_ID,
        toolProfile: files,
        approvalMode: 'default',
        approvalTimeoutMs: HOSTED_APPROVAL_TIMEOUT_MS,
      },
    ]);
    expect((await answer('deny')).status).toBe(200);
    await finished();
    const second = randomUUID();
    await submit(second);
    expect((await answer('allow')).status).toBe(200);
    await finished();
    expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledOnce();
    const transcript = await headers(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(
      transcript.body.events
        .filter((event: { type: string }) => event.type === 'turn_complete')
        .map((event: { promptId: string }) => event.promptId),
    ).toEqual([PROMPT_ID, second]);
  });

  // 【補足】ジャーナル書き込みが止まったセッションでも、書き込み前に失敗した回答の再送（replay）は再試行可能なままであることを検証する。
  //   1. allow で決定済みにした後、タイトル変更の書き込みを失敗させる（503）。書き込み停止後は次の書き込みも 503
  //   2. 同じ回答の再送で options 読み取りが失敗 → 503 action_resolution_failed
  //   3. もう一度再送すると 200（決定済みの同じ回答なので冪等に成功）、異なる回答 deny は 409 action_already_resolved
  it('keeps a replay retryable when it fails before writing on a stopped Session', async () => {
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    const { server, clientId, answer, status } = await waitingSession();
    expect((await answer('allow')).status).toBe(200);
    await waitFor(async () =>
      expect(await status()).toMatchObject({ hasActivePrompt: false }),
    );
    vi.spyOn(
      LocalJsonlManagedSessionJournalHandle.prototype,
      'appendTransaction',
    ).mockRejectedValueOnce(new Error('journal down'));
    await headers(supertest(server).post(`/session/${SESSION_ID}/title`))
      .set('X-Qwen-Client-Id', clientId)
      .send({ title: 'renamed' })
      .expect(503);
    // Only a Session whose writes stopped refuses the next write as well.
    // （日本語）書き込みが停止したセッションだけが、次の書き込みも同様に拒否する。
    await headers(supertest(server).post(`/session/${SESSION_ID}/title`))
      .set('X-Qwen-Client-Id', clientId)
      .send({ title: 'renamed again' })
      .expect(503);
    vi.spyOn(
      LocalManagedSessionResourceStore.prototype,
      'read',
    ).mockRejectedValueOnce(new Error('store unavailable'));
    const failed = await answer('allow');
    expect(failed.status).toBe(503);
    expect(failed.body.code).toBe('action_resolution_failed');
    expect((await answer('allow')).status).toBe(200);
    const changed = await answer('deny');
    expect(changed.status).toBe(409);
    expect(changed.body.code).toBe('action_already_resolved');
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('store unavailable'),
    );
  });

  // 【補足】未回答のまま期限切れになった承認について、期限後の回答は 409 action_expired で拒否され、
  // 次のターンでは改めて承認を求めて allow で実行されることを検証する。Date.now をモックして時間経過を模擬する。
  it('asks again in the next Turn after an approval expired unanswered', async () => {
    const { answer, status, submit } = await waitingSession();
    const finished = () =>
      waitFor(async () =>
        expect(await status()).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: false,
        }),
      );
    // An answer after the expiry time expires the Action at once.
    // （日本語）期限時刻を過ぎてからの回答は、その場で Action を期限切れ（expired）にする。
    const now = vi
      .spyOn(Date, 'now')
      .mockReturnValue(Date.now() + HOSTED_APPROVAL_TIMEOUT_MS);
    const late = await answer('allow');
    now.mockRestore();
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('action_expired');
    await finished();
    await submit(randomUUID());
    expect((await answer('allow')).status).toBe(200);
    await finished();
    expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledOnce();
  });
});
