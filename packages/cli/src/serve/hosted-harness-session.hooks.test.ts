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
  domainEnablement,
  headers,
  hookApp,
  hookPin,
  settleTimeoutMs,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import {
  LocalJsonlManagedSessionJournalHandle,
  LocalJsonlManagedSessionJournalStore,
} from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { ManagedSessionRecordSink } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-record-sink.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  HostedHookRecoveryRequiredError,
  HostedHookSession,
} from './hosted-hook-session.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';
import * as stdio from '../utils/stdioHelpers.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { ManagedHookOperationView } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { HostedMonitorWakeScheduler } from './hosted-monitor-wake.js';

// 【補足】このファイルの役割: hosted-harness セッションにおける Hook（ユーザー定義のフック処理。
// SessionStart / UserPromptSubmit / PreToolUse / SessionEnd などのイベント時にランタイム側で実行される）
// の扱いを、HTTP ルート経由で検証するテスト。Hook の実行自体は HostedWorkspaceBroker.hookControl の
// モックが代行し、hook-execute / hook-status / hook-cancel / hook-catalog の各要求を記録・応答する。
// 主な検証観点:
//   - Hook 単独操作（POST /session/:id/hooks/operations）の冪等性・競合検出
//   - Hook が拒否・タイムアウトしてターンが「パーク（park）」したときのリカバリーブロック（recoveryBlocked）と、
//     ランタイムが「未実行（notStarted）」を証明した場合に限ってターンを cancelled で決着させる仕組み
//   - 結果が不明（outcome_unknown）な Hook をフェンス（関門）として扱い、勝手に再実行しないこと
//   - セッション close / delete 時の SessionEnd → SessionDelete → release の順序と、失敗時の状態保持
//   - プロンプト受付時の調停（reconcile）に時間制限・クライアント切断による中断があること
// 共通フィクスチャ（hookApp / app / state など）は hosted-harness-session.test-helper.ts。
// 主な実装: hosted-hook-session.ts、hosted-harness-session/turn-cancellation.ts、hosted-harness-session/turn.ts。
describe('Hosted Harness no-tool session', () => {
  useHostedTextSession();

  // 【補足】Hook だけの操作は、ユーザーターン（モデル呼び出し）を開かずに実行されること、
  // 同じ operationId・同じ内容の再送は 200 で冪等に扱われ、同じ operationId で内容が違えば
  // 409 hosted_hook_operation_conflict になること（このとき不要なエラーログは出さない）を確認する。
  // Hook の実行（hook-execute）は全体を通じて 1 回だけ。
  it('runs and queries a Hook-only operation without opening a user turn', async () => {
    const { server, authorize, requests } = await hookApp();
    const operationId = randomUUID();
    const operation = {
      operationId,
      event: 'Notification',
      input: { message: 'ready', notification_type: 'test' },
    };
    const response = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/hooks/operations`),
    ).send(operation);
    expect(response.status).toBe(200);
    expect(state.model).not.toHaveBeenCalled();
    expect(
      (
        await authorize(
          supertest(server).post(`/session/${SESSION_ID}/hooks/operations`),
        ).send(operation)
      ).status,
    ).toBe(200);
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    const conflict = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/hooks/operations`),
    ).send({ ...operation, input: { ...operation.input, message: 'changed' } });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('hosted_hook_operation_conflict');
    expect(log).not.toHaveBeenCalled();
    expect(
      requests.filter((request) => request.kind === 'hook-execute'),
    ).toHaveLength(1);
    const status = await authorize(
      supertest(server).get(
        `/session/${SESSION_ID}/hooks/operations/${operationId}`,
      ),
    );
    expect(status.status).toBe(200);
    expect(status.body.state).toBe('settled');
    expect(
      (await authorize(supertest(server).post(`/session/${SESSION_ID}/detach`)))
        .status,
    ).toBe(204);
    expect(
      requests.filter((request) => request.kind === 'hook-execute'),
    ).toHaveLength(1);
  });

  // 【補足】Hook 操作またはセッション削除で Hook が実行中の間に届いたプロンプトは、それぞれ
  // hosted_hook_operation_active / hosted_session_closing の 409 で拒否されることを確認する。
  // hookControl のモックで hook-execute を held（未解決の Promise）で止め、実行中の瞬間を作っている。
  it.each([
    ['a Hook operation', 200, 'hosted_hook_operation_active'],
    ['Session deletion', 204, 'hosted_session_closing'],
  ])('refuses a prompt while %s runs', async (trigger, settled, code) => {
    const { server, authorize } = await hookApp();
    const control = vi.mocked(HostedWorkspaceBroker.prototype.hookControl);
    const original = control.getMockImplementation()!;
    let dispatched!: () => void;
    const started = new Promise<void>((resolve) => (dispatched = resolve));
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    control.mockImplementation(async (operation) => {
      if (operation.kind === 'hook-execute') {
        dispatched();
        await held;
      }
      return original(operation);
    });
    const running = (
      trigger === 'Session deletion'
        ? headers(supertest(server).delete(`/session/${SESSION_ID}`))
        : authorize(
            supertest(server).post(`/session/${SESSION_ID}/hooks/operations`),
          ).send({
            operationId: randomUUID(),
            event: 'Notification',
            input: { message: 'ready', notification_type: 'test' },
          })
    ).then(
      (response) => response,
      () => undefined,
    );
    await started;
    try {
      const refused = await authorize(
        supertest(server).post(`/session/${SESSION_ID}/prompt`),
      ).send({});
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe(code);
    } finally {
      finish();
      expect((await running)?.status).toBe(settled);
    }
  });

  // 【補足】/managed-runtime/continue・cancel はランタイム実行専用の制御ルート。Hook 付きセッションでは
  // 使えないため 409 hosted_hook_recovery_required で拒否し、Broker への要求・release・モデル呼び出し・
  // トランスクリプトの変更が一切起きないことを確認する。
  it.each(['continue', 'cancel'])(
    'refuses Runtime-only %s for a Hook Session without changing its owner or records',
    async (operation) => {
      const { server, authorize, requests, release } = await hookApp();
      const before = await authorize(
        supertest(server).get(`/session/${SESSION_ID}/transcript`),
      );
      const control = await authorize(
        supertest(server).post(
          `/session/${SESSION_ID}/managed-runtime/${operation}`,
        ),
      ).send({
        promptId: PROMPT_ID,
        checkpointId: 'checkpoint',
        activationId: 'activation',
      });
      expect(control.status).toBe(409);
      expect(control.body.code).toBe('hosted_hook_recovery_required');
      expect(requests).toEqual([]);
      expect(release).not.toHaveBeenCalled();
      expect(state.model).not.toHaveBeenCalled();
      const after = await authorize(
        supertest(server).get(`/session/${SESSION_ID}/transcript`),
      );
      expect(after.body.events).toEqual(before.body.events);
      await authorize(
        supertest(server).post(`/session/${SESSION_ID}/detach`),
      ).expect(204);
    },
  );

  // 【補足】Hook 実行のための活性化（installActivation: ランタイム実行権限の登録）が失敗したときの回復を確認する。
  //   - 1 回失敗: Hook 操作は 503。【推測】失敗後の後始末で回復できるため、次のプロンプトは 202 で受け付けられる
  //   - 2 回失敗: 回復もできず、プロンプトは 409 で拒否（取り残された状態のまま受け付けない）。
  //     Hook 操作を再送して成功させると、その後のプロンプトは受け付けられる
  it.each([1, 2])(
    'recovers Hook activation after %s failed installation(s) without accepting stranded prompts',
    async (failures) => {
      const { server, authorize } = await hookApp();
      const install = vi.spyOn(
        LocalManagedSessionAuthority.prototype,
        'installActivation',
      );
      for (let index = 0; index < failures; index++)
        install.mockRejectedValueOnce(new Error('activation unavailable'));
      const operation = {
        operationId: randomUUID(),
        event: 'Notification',
        input: { message: 'ready', notification_type: 'test' },
      };
      await authorize(
        supertest(server).post(`/session/${SESSION_ID}/hooks/operations`),
      )
        .send(operation)
        .expect(503);
      const prompt = [{ type: 'text', text: 'hello' }];
      const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
      if (failures === 2) {
        await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
          .send({ prompt, promptId: PROMPT_ID, payloadDigest })
          .expect(409);
        expect(state.model).not.toHaveBeenCalled();
        await authorize(
          supertest(server).post(`/session/${SESSION_ID}/hooks/operations`),
        )
          .send(operation)
          .expect(200);
      }
      await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .send({ prompt, promptId: PROMPT_ID, payloadDigest })
        .expect(202);
      await vi.waitFor(
        async () => {
          const status = await authorize(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          );
          expect(status.body.hasActivePrompt).toBe(false);
        },
        { timeout: settleTimeoutMs() },
      );
      expect(state.model).toHaveBeenCalledOnce();
      await authorize(
        supertest(server).post(`/session/${SESSION_ID}/detach`),
      ).expect(204);
    },
  );

  // 【補足】パラメータは [ランタイムのエラーコード, Hook イベント, reload, modelStarted]。
  // モデル呼び出し前（pre-model）の Hook がランタイムに拒否されてターンがパークした後、
  // その Hook 子操作を cancel したときに「ターンを cancelled で決着してブロック解除してよいか」を網羅的に確認する。
  //   - 解除される: pre-model のイベントで、モデル開始前で、既知の「未実行」エラーコードの場合
  //   - 解除されない（recoveryBlocked のまま、次のプロンプトも 409）: PreToolUse（pre-tool 側）、
  //     モデルが既に開始していた（modelStarted）、未知のエラーコード（unrecognized_runtime_error）
  //   - reload=true: 決着の書き込み（turn_result）を失敗させ cancel は 409。別プロセスで load し直すと
  //     回復が完了し、プロンプトを受け付けられる
  // as const はタプル型を固定してテスト関数の引数型を正確に推論させるため。
  it.each([
    [
      'managed_hook_handler_unavailable',
      HookEventName.UserPromptSubmit,
      false,
      false,
    ],
    [
      'managed_hook_command_isolation_unavailable',
      HookEventName.UserPromptSubmit,
      false,
      false,
    ],
    [
      'managed_hook_handler_unavailable',
      HookEventName.SessionStart,
      false,
      false,
    ],
    [
      'managed_hook_command_isolation_unavailable',
      HookEventName.SessionStart,
      false,
      false,
    ],
    [
      'managed_hook_handler_unavailable',
      HookEventName.SessionStart,
      true,
      false,
    ],
    [
      'managed_hook_command_isolation_unavailable',
      HookEventName.SessionStart,
      true,
      false,
    ],
    [
      'managed_hook_handler_unavailable',
      HookEventName.SessionStart,
      false,
      true,
    ],
    [
      'managed_hook_handler_unavailable',
      HookEventName.PreToolUse,
      false,
      false,
    ],
    [
      'managed_hook_handler_unavailable',
      HookEventName.UserPromptSubmit,
      true,
      false,
    ],
    [
      'managed_hook_handler_unavailable',
      HookEventName.UserPromptSubmit,
      false,
      true,
    ],
    [
      'managed_hook_handler_unavailable',
      HookEventName.InstructionsLoaded,
      false,
      false,
    ],
    [
      'managed_hook_command_isolation_unavailable',
      HookEventName.InstructionsLoaded,
      false,
      false,
    ],
    [
      'managed_hook_handler_unavailable',
      HookEventName.InstructionsLoaded,
      true,
      false,
    ],
    [
      'managed_hook_handler_unavailable',
      HookEventName.InstructionsLoaded,
      false,
      true,
    ],
    [
      'unrecognized_runtime_error',
      HookEventName.InstructionsLoaded,
      false,
      false,
    ],
  ] as const)(
    'settles only a cancelled pre-model Hook (%s, %s, reload=%s, modelStarted=%s)',
    async (code, event, reload, modelStarted) => {
      const { server, authorize, catalog, requests, definition } =
        await hookApp();
      // 【補足】カタログを、対象イベントの Hook 1 つだけに書き換える（Object.assign で同じオブジェクトを変更するので
      // hookApp 内のモックが返すカタログにも反映される）。
      Object.assign(catalog, {
        hooks: [
          {
            ...catalog.hooks[0],
            eventName: event,
            onceKey: 'submit-once',
          },
        ],
      });
      const control = vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl');
      const original = control.getMockImplementation()!;
      control.mockImplementation(async function (
        this: HostedWorkspaceBroker,
        operation,
      ) {
        if (operation.kind === 'hook-execute') {
          requests.push(operation);
          return {
            operationId: operation.operationId,
            state: 'settled',
            error: { code },
          };
        }
        return original.call(this, operation);
      });
      // 【補足】モデルのモックがターン本体の代わりに Hook を発火（fire）する。Hook はランタイムに拒否される
      // ので、その後 throw してターンを止める。occurrence ID の形はイベントごとに異なる
      // （SessionStart はセッション単位、InstructionsLoaded は「promptId:native:<digest>:index」）。
      state.model.mockImplementationOnce(
        async ({ hooks, promptId, signal, modelScope }) => {
          if (modelStarted) await modelScope!.beginMainAttempt('test-model');
          await hooks!.fire(
            event,
            event === HookEventName.SessionStart
              ? `session-start:${SESSION_ID}`
              : event === HookEventName.InstructionsLoaded
                ? `${promptId}:native:${'c'.repeat(64)}:0`
                : promptId!,
            { prompt_id: promptId },
            signal,
          );
          throw new Error('The refused Hook must stop this turn.');
        },
      );
      const prompt = [{ type: 'text', text: 'hello' }];
      const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
      await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .send({ prompt, promptId: PROMPT_ID, payloadDigest })
        .expect(202);
      await vi.waitFor(
        async () => {
          const status = await authorize(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          );
          expect(status.body).toMatchObject({
            hasActivePrompt: false,
            recoveryBlocked: true,
          });
        },
        { timeout: settleTimeoutMs() },
      );
      const child = requests.find((entry) => entry.kind === 'hook-execute')!;
      const originalWrite = ManagedSessionRecordSink.prototype.write;
      const write = vi.spyOn(ManagedSessionRecordSink.prototype, 'write');
      if (reload)
        write.mockImplementation(function (
          this: ManagedSessionRecordSink,
          record,
        ) {
          if (record.subtype === 'turn_result')
            throw new Error('settlement unavailable');
          return originalWrite.call(this, record);
        });
      await authorize(
        supertest(server).post(
          `/session/${SESSION_ID}/hooks/operations/${child.operationId}/cancel`,
        ),
      ).expect(reload ? 409 : 200);
      if (reload) {
        const blocked = await authorize(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        );
        expect(blocked.body.recoveryBlocked).toBe(true);
        write.mockRestore();
        await authorize(
          supertest(server).post(`/session/${SESSION_ID}/detach`),
        ).expect(204);
        const replacement = await app(true);
        const loaded = await headers(
          supertest(replacement).post(`/session/${SESSION_ID}/load`),
        )
          .send({
            ...definition,
            ...(event === HookEventName.UserPromptSubmit
              ? { driveRuntimeRecovery: true }
              : { passiveManagedRuntimeRecovery: true }),
          })
          .expect(200);
        expect(loaded.body.recoveryRequired).toBeUndefined();
        await headers(
          supertest(replacement).post(`/session/${SESSION_ID}/prompt`),
        )
          .set('X-Qwen-Client-Id', loaded.body.clientId)
          .send({ prompt, promptId: randomUUID(), payloadDigest })
          .expect(202);
        await vi.waitFor(
          async () => {
            const status = await headers(
              supertest(replacement).get(`/session/${SESSION_ID}/status`),
            ).set('X-Qwen-Client-Id', loaded.body.clientId);
            expect(status.body.hasActivePrompt).toBe(false);
          },
          { timeout: settleTimeoutMs() },
        );
        return;
      }
      const status = await authorize(
        supertest(server).get(`/session/${SESSION_ID}/status`),
      );
      if (
        event === HookEventName.PreToolUse ||
        modelStarted ||
        code === 'unrecognized_runtime_error'
      ) {
        expect(status.body.recoveryBlocked).toBe(true);
        await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
          .send({ prompt, promptId: randomUUID(), payloadDigest })
          .expect(409);
        return;
      }
      expect(status.body.recoveryBlocked).toBe(false);
      const transcript = await authorize(
        supertest(server).get(`/session/${SESSION_ID}/transcript`),
      );
      expect(transcript.body.events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'turn_complete',
            promptId: PROMPT_ID,
          }),
        ]),
      );
      await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .send({ prompt, promptId: randomUUID(), payloadDigest })
        .expect(202);
      await vi.waitFor(
        async () => {
          const status = await authorize(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          );
          expect(status.body.hasActivePrompt).toBe(false);
        },
        { timeout: settleTimeoutMs() },
      );
      await authorize(
        supertest(server).post(`/session/${SESSION_ID}/detach`),
      ).expect(204);
      const replacement = await app(true);
      const loaded = await headers(
        supertest(replacement).post(`/session/${SESSION_ID}/load`),
      )
        .send(definition)
        .expect(200);
      expect(loaded.body.recoveryRequired).toBeUndefined();
    },
  );

  it.each([
    {
      code: 'managed_hook_module_evaluation_abandoned',
      outcome: 'cancelled',
      event: HookEventName.UserPromptSubmit,
    },
    {
      code: 'managed_hook_module_evaluation_timeout',
      outcome: 'timeout',
      event: HookEventName.UserPromptSubmit,
    },
    {
      code: 'managed_hook_module_evaluation_abandoned',
      outcome: 'cancelled',
      event: HookEventName.InstructionsLoaded,
    },
    {
      code: 'managed_hook_module_evaluation_timeout',
      outcome: 'timeout',
      event: HookEventName.InstructionsLoaded,
    },
  ] as const)(
    // 【補足】Hook モジュールの評価が放棄（abandoned）・タイムアウトした場合、ランタイムは最初は結果を
    // 確定できず「評価フェンス」としてターンをパークさせる。その後ランタイムが notStarted 付きの受領を
    // 再発行（republish）すると、次のプロンプト受付時の調停でフェンスが解消され、パーク中のターンは
    // stopReason: cancelled で決着し、新しいプロンプトは受け付けられることを確認する。
    // テスト名の $code / $event はオブジェクト形式パラメータのプロパティを埋め込む vitest の記法。
    'settles a turn an evaluation fence parked once the Runtime republishes ($code, $event)',
    async ({ code, outcome, event }) => {
      const { server, authorize, catalog, requests } = await hookApp();
      Object.assign(catalog, {
        hooks: [{ ...catalog.hooks[0], eventName: event }],
      });
      const control = vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl');
      const original = control.getMockImplementation()!;
      const republished = new Map<string, ManagedHookOperationView>();
      let fence = true;
      control.mockImplementation(async function (
        this: HostedWorkspaceBroker,
        operation,
      ) {
        if (operation.kind === 'hook-execute' && fence) {
          fence = false;
          requests.push(operation);
          return {
            operationId: operation.operationId,
            state: 'settled',
            error: { code },
          };
        }
        if (
          (operation.kind === 'hook-status' ||
            operation.kind === 'hook-cancel') &&
          republished.has(operation.targetOperationId)
        )
          return republished.get(operation.targetOperationId)!;
        return original.call(this, operation);
      });
      // The mock stands in for the whole turn body, so fire the Hook from
      // it the way runHostedHarnessTextTurn would. A republished
      // InstructionsLoaded receipt can never carry cancelRequested, so its
      // fence is admitted by its creation inside the parked turn instead.
      //
      // 日本語
      // このモックはターン本体全体の代わりなので、runHostedHarnessTextTurn と同じようにここから Hook を発火する。
      // 再発行された InstructionsLoaded の受領は cancelRequested を決して持てないので、そのフェンスは
      // 代わりに「パーク中のターンの中で作成されたこと」によって受け入れられる。
      state.model.mockImplementationOnce(
        async ({ hooks, promptId, signal }) => {
          await hooks!.fire(
            event,
            event === HookEventName.InstructionsLoaded
              ? `${promptId}:native:${'c'.repeat(64)}:0`
              : promptId!,
            { prompt_id: promptId },
            signal,
          );
          throw new Error('The fenced Hook must stop this turn.');
        },
      );
      const prompt = [{ type: 'text', text: 'hello' }];
      const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
      await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .send({ prompt, promptId: PROMPT_ID, payloadDigest })
        .expect(202);
      await vi.waitFor(
        async () => {
          const status = await authorize(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          );
          expect(status.body).toMatchObject({
            hasActivePrompt: false,
            recoveryBlocked: true,
          });
        },
        { timeout: settleTimeoutMs() },
      );
      // Once the evaluation definitively ends the Runtime republishes its
      // receipt, and the next prompt reconciles the fence, settles the parked
      // turn, and is admitted rather than refused for the Session's life.
      //
      // 日本語
      // 評価が確定的に終わると、ランタイムはその受領を再発行する。次のプロンプトはフェンスを調停し、
      // パーク中のターンを決着させ、セッションが続く限り拒否され続けるのではなく受け付けられる。
      // 【補足】republished に登録すると、以後の hook-status / hook-cancel 要求にこの結果が返される。
      const child = requests.find((entry) => entry.kind === 'hook-execute')!;
      republished.set(child.operationId, {
        operationId: child.operationId,
        state: 'settled',
        result: { success: false, outcome, duration: 0, notStarted: true },
      });
      await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .send({ prompt, promptId: randomUUID(), payloadDigest })
        .expect(202);
      await vi.waitFor(
        async () => {
          const status = await authorize(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          );
          expect(status.body).toMatchObject({
            hasActivePrompt: false,
            recoveryBlocked: false,
          });
        },
        { timeout: settleTimeoutMs() },
      );
      const transcript = await authorize(
        supertest(server).get(`/session/${SESSION_ID}/transcript`),
      );
      expect(transcript.body.events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'turn_complete',
            promptId: PROMPT_ID,
            data: expect.objectContaining({ stopReason: 'cancelled' }),
          }),
        ]),
      );
    },
  );

  it.each([
    {
      code: 'managed_hook_module_evaluation_abandoned',
      outcome: 'cancelled',
    },
    {
      code: 'managed_hook_module_evaluation_timeout',
      outcome: 'timeout',
    },
  ] as const)(
    // 【補足】上のテストの pre-tool 版。モデル出力（write_file のツール呼び出し）がコミットされた後、
    // PreToolUse Hook の評価フェンスでパークしたターンも、ランタイムの再発行後に同じ契約で決着することを確認する。
    'settles a pre-tool turn an evaluation fence parked once the Runtime republishes ($code)',
    async ({ code, outcome }) => {
      const { server, authorize, catalog, requests } = await hookApp();
      Object.assign(catalog, {
        hooks: [{ ...catalog.hooks[0], eventName: HookEventName.PreToolUse }],
      });
      const control = vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl');
      const original = control.getMockImplementation()!;
      const republished = new Map<string, ManagedHookOperationView>();
      let fence = true;
      control.mockImplementation(async function (
        this: HostedWorkspaceBroker,
        operation,
      ) {
        if (operation.kind === 'hook-execute' && fence) {
          fence = false;
          requests.push(operation);
          return {
            operationId: operation.operationId,
            state: 'settled',
            error: { code },
          };
        }
        if (
          (operation.kind === 'hook-status' ||
            operation.kind === 'hook-cancel') &&
          republished.has(operation.targetOperationId)
        )
          return republished.get(operation.targetOperationId)!;
        return original.call(this, operation);
      });
      const call = {
        name: 'write_file',
        callId: 'call-0',
        args: { file_path: 'notes.txt', content: 'hello' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      // The assistant message commits before the PreToolUse Hook fences, so
      // the parked turn is the pre-tool arm's, never the pre-model one's.
      // （アシスタントメッセージは PreToolUse Hook がフェンスする前にコミットされるので、パーク中のターンは
      //   pre-tool 側の分岐のものであり、決して pre-model 側のものではない。）
      // 【補足】beginMainAttempt → complete(true, []) でモデル出力のコミットを模倣し、toolTurn.execute で
      // ツール実行に進ませる（その手前で PreToolUse Hook が発火する）。
      state.model.mockImplementationOnce(
        async ({ toolTurn, signal, modelScope }) => {
          const complete = await modelScope!.beginMainAttempt('test-model');
          await complete(true, []);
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
          throw new Error('The fenced Hook must stop this turn.');
        },
      );
      const prompt = [{ type: 'text', text: 'write notes' }];
      const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
      await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .send({ prompt, promptId: PROMPT_ID, payloadDigest })
        .expect(202);
      await vi.waitFor(
        async () => {
          const status = await authorize(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          );
          expect(status.body).toMatchObject({
            hasActivePrompt: false,
            recoveryBlocked: true,
          });
        },
        { timeout: settleTimeoutMs() },
      );
      // Once the evaluation definitively ends the Runtime republishes its
      // receipt, and the next prompt reconciles the fence, settles the
      // parked turn, and is admitted rather than refused for the Session's
      // life — the pre-model arm's contract, applied to the pre-tool arm.
      //
      // 日本語
      // 評価が確定的に終わるとランタイムは受領を再発行し、次のプロンプトがフェンスを調停してパーク中のターンを
      // 決着させ、セッションが続く限り拒否されるのではなく受け付けられる — pre-model 側の契約を
      // pre-tool 側にも適用したもの。
      const child = requests.find((entry) => entry.kind === 'hook-execute')!;
      republished.set(child.operationId, {
        operationId: child.operationId,
        state: 'settled',
        result: { success: false, outcome, duration: 0, notStarted: true },
      });
      await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .send({ prompt, promptId: randomUUID(), payloadDigest })
        .expect(202);
      await vi.waitFor(
        async () => {
          const status = await authorize(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          );
          expect(status.body).toMatchObject({
            hasActivePrompt: false,
            recoveryBlocked: false,
          });
        },
        { timeout: settleTimeoutMs() },
      );
      const transcript = await authorize(
        supertest(server).get(`/session/${SESSION_ID}/transcript`),
      );
      expect(transcript.body.events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'turn_complete',
            promptId: PROMPT_ID,
            data: expect.objectContaining({ stopReason: 'cancelled' }),
          }),
        ]),
      );
    },
  );

  it.each([
    'single',
    'batch',
    'result-write-failure',
    'result-ack-failure',
    'terminal-write-failure',
    'reload',
    'unknown',
    'unfinished-model',
    'wrong-prompt',
    'wrong-call',
    'large-batch',
    'large-batch-partial',
    'large-batch-reload',
    'large-batch-utf8',
  ])(
    // 【補足】PreToolUse Hook が拒否されてパークしたターンを、Hook 子操作の cancel で回復させる
    // 大規模なシナリオテスト。回復時は各ツール呼び出しに「cancelled」エラーの tool_result を書き、
    // ターンを決着させる（ツール自体は実行しない＝execute は呼ばれない）。モードごとの意図:
    //   - single / batch … ツール呼び出し 1 件 / 2 件の基本ケース（cancel は 200 で回復）
    //   - result-write-failure / result-ack-failure / terminal-write-failure … tool_result や turn_result の
    //     書き込みを失敗させ cancel は 409。ack-failure は実際には書けているので次のプロンプトで自己修復（heals）
    //   - reload / large-batch-reload … 書き込み失敗後、別プロセスで load し直して回復
    //   - unknown … 未知のエラーコードなので「未実行」と証明できず回復しない
    //   - unfinished-model … モデル出力がコミットされていないので pre-tool の回復対象外
    //   - wrong-prompt / wrong-call … Hook 入力のプロンプト ID / ツール呼び出し ID がターンと一致しない
    //   - large-batch* … 650 件の呼び出しで tool_result が 64KiB 上限を超え、2 レコードに分割されること
    //     （utf8 は多バイト文字の callId でバイト長計算が正しいかの確認、partial は 2 件目の書き込み失敗）
    'recovers only proven-unstarted cancelled PreToolUse (%s)',
    async (mode) => {
      const { server, authorize, catalog, requests, definition } =
        await hookApp();
      const large = mode.startsWith('large-batch');
      // 【補足】large 系では、本物の HTTP ストアのリソースストア（サイズ上限の検査を持つ）にも publish させ、
      // 上限を超えるリソースを作ったら失敗するようにしてから、ローカルストアにも保存する。
      // vi.importActual はモックされていない本物のモジュールを読み込む関数。
      if (large) {
        const actual = await vi.importActual<
          typeof import('@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js')
        >(
          '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js',
        );
        const bounded = actual.createHttpManagedSessionStores({
          baseUrl: 'http://127.0.0.1:8080',
          writerId: BOOT_ID,
          sessionKey: {
            tenantId: 'tenant',
            workspaceId: 'workspace',
            sessionId: SESSION_ID,
          },
        }).resourceStore;
        const publish = LocalManagedSessionResourceStore.prototype.publish;
        vi.spyOn(
          LocalManagedSessionResourceStore.prototype,
          'publish',
        ).mockImplementation(async function (
          this: LocalManagedSessionResourceStore,
          kind,
          bytes,
        ) {
          await bounded.publish(kind, bytes);
          return publish.call(this, kind, bytes);
        });
      }
      Object.assign(catalog, {
        hooks: [{ ...catalog.hooks[0], eventName: HookEventName.PreToolUse }],
      });
      // 【補足】wrong-* モードでは、PreToolUse Hook に渡す入力の prompt_id または tool_use_id を
      // 別の値にすり替え、記録上「このターンの Hook ではない」状態を作る。
      if (mode.startsWith('wrong-')) {
        const fire = HostedHookSession.prototype.fire;
        vi.spyOn(HostedHookSession.prototype, 'fire').mockImplementation(
          function (
            this: HostedHookSession,
            event,
            operationId,
            input,
            ...rest
          ) {
            return fire.call(
              this,
              event,
              operationId,
              {
                ...input,
                ...(event === HookEventName.PreToolUse
                  ? mode === 'wrong-prompt'
                    ? { prompt_id: randomUUID() }
                    : { tool_use_id: 'different-call' }
                  : {}),
              },
              ...rest,
            );
          },
        );
      }
      const control = vi.mocked(HostedWorkspaceBroker.prototype.hookControl);
      const original = control.getMockImplementation()!;
      control.mockImplementation(async (operation) => {
        if (operation.kind !== 'hook-execute') return original(operation);
        requests.push(operation);
        return {
          operationId: operation.operationId,
          state: 'settled',
          error: {
            code:
              mode === 'unknown'
                ? 'unrecognized_runtime_error'
                : 'managed_hook_handler_unavailable',
          },
        };
      });
      const calls = Array.from(
        { length: large ? 650 : mode === 'single' ? 1 : 2 },
        (_, i) => ({
          name: large ? 'read_file' : 'write_file',
          callId: mode === 'large-batch-utf8' ? `调用-${i}` : `call-${i}`,
          args: large
            ? { file_path: 'x' }
            : { file_path: `notes-${i}.txt`, content: 'hello' },
          isClientInitiated: false,
          prompt_id: PROMPT_ID,
        }),
      );
      state.model.mockImplementationOnce(
        async ({ toolTurn, signal, modelScope }) => {
          const complete = await modelScope!.beginMainAttempt('test-model');
          if (mode !== 'unfinished-model') await complete(true, []);
          await toolTurn!.execute(
            calls,
            calls.map((call) => ({
              functionCall: {
                id: call.callId,
                name: call.name,
                args: call.args,
              },
            })),
            'test-model',
            signal,
          );
          throw new Error('The refused Hook must stop this turn.');
        },
      );
      const execute = vi.spyOn(HostedWorkspaceBroker.prototype, 'execute');
      const prompt = [{ type: 'text', text: 'write notes' }];
      const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
      await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .send({ prompt, promptId: PROMPT_ID, payloadDigest })
        .expect(202);
      await vi.waitFor(
        async () => {
          const status = await authorize(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          );
          expect(status.body).toMatchObject({
            hasActivePrompt: false,
            recoveryBlocked: true,
          });
        },
        { timeout: settleTimeoutMs() },
      );
      const child = requests.find((entry) => entry.kind === 'hook-execute')!;
      const originalWrite = ManagedSessionRecordSink.prototype.write;
      const write = vi.spyOn(ManagedSessionRecordSink.prototype, 'write');
      const reload = mode === 'reload' || mode === 'large-batch-reload';
      // 【補足】fail のモードでは ManagedSessionRecordSink.write を差し替えて、回復処理中の
      // tool_result / turn_result の永続化を（モードに応じて）失敗させる。
      const fail =
        mode.includes('failure') || reload || mode === 'large-batch-partial';
      let resultWrites = 0;
      if (fail)
        write.mockImplementation(async function (
          this: ManagedSessionRecordSink,
          record,
        ) {
          if (large && record.type === 'tool_result' && ++resultWrites === 2)
            throw new Error('second result write unavailable');
          if (record.type === 'tool_result' && mode.startsWith('result-')) {
            if (mode === 'result-ack-failure')
              await originalWrite.call(this, record);
            throw new Error('result write unavailable');
          }
          if (
            !large &&
            record.subtype === 'turn_result' &&
            !mode.startsWith('result-')
          )
            throw new Error('settlement unavailable');
          return originalWrite.call(this, record);
        });
      await authorize(
        supertest(server).post(
          `/session/${SESSION_ID}/hooks/operations/${child.operationId}/cancel`,
        ),
      ).expect(fail ? 409 : 200);
      if (
        fail ||
        mode === 'unknown' ||
        mode === 'unfinished-model' ||
        mode.startsWith('wrong-')
      ) {
        const status = await authorize(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        );
        expect(status.body.recoveryBlocked).toBe(true);
        // The prompt gate re-arms while the Session stays blocked and
        // retries the settle the failed cancel dropped: where the refusal
        // writes already landed durably the retry completes the settlement
        // and admits the prompt, and where the write failure is permanent
        // it refuses again.
        //
        // 日本語
        // セッションがブロックされたままの間はプロンプトの関門（gate）が再び有効になり、失敗した cancel が
        // 取りこぼした決着処理を再試行する。拒否の書き込みが既に永続化されていた場合は、再試行で決着が完了して
        // プロンプトが受け付けられ、書き込み失敗が恒久的な場合は再び拒否される。
        const heals =
          mode === 'result-ack-failure' ||
          mode === 'large-batch-partial' ||
          mode === 'large-batch-reload';
        await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
          .send({ prompt, promptId: randomUUID(), payloadDigest })
          .expect(heals ? 202 : 409);
        if (large || mode === 'result-ack-failure') {
          const partial = await authorize(
            supertest(server).get(`/session/${SESSION_ID}/transcript`),
          );
          const results: ChatRecord[] = partial.body.events.flatMap(
            (event: { data?: { record?: ChatRecord } }) =>
              event.data?.record?.type === 'tool_result'
                ? [event.data.record]
                : [],
          );
          // No call is refused twice: the retry answers only the calls the
          // dropped settle had not already covered durably.
          // （同じ呼び出しが二度拒否されることはない。再試行は、取りこぼされた決着処理がまだ永続的に
          //   カバーしていなかった呼び出しにだけ応答する。）
          expect(results).toHaveLength(large ? 2 : 1);
          expect(results[0].message!.parts!.length).toBeGreaterThan(0);
          if (large)
            expect(results[0].message!.parts!.length).toBeLessThan(
              calls.length,
            );
          expect(
            results.flatMap((result) =>
              result.message!.parts!.map((part) => part.functionResponse?.id),
            ),
          ).toEqual(calls.map((call) => call.callId));
          expect(
            partial.body.events.filter(
              (event: { type: string; promptId?: string }) =>
                event.type === 'turn_complete' && event.promptId === PROMPT_ID,
            ),
          ).toHaveLength(1);
        }
        if (heals)
          // The admitted retry prompt runs its own turn; let it finish
          // before the admissions below race its active Turn.
          // （受け付けられた再試行プロンプトは自分のターンを実行する。以下の受理処理がその実行中ターンと
          //   競合しないよう、終わるまで待つ。）
          await vi.waitFor(
            async () => {
              const settled = await authorize(
                supertest(server).get(`/session/${SESSION_ID}/status`),
              );
              expect(settled.body.hasActivePrompt).toBe(false);
            },
            { timeout: settleTimeoutMs() },
          );
        if (!fail) return;
      }
      write.mockRestore();
      // 【補足】ここからは回復が成功するケースの検証。reload なら新しいプロセス（app）で load し直し、
      // そうでなければ Hook 操作の状態取得を 2 並列で投げて、同時アクセスでも問題ないことを確かめる。
      // 最後に、全ツール呼び出しに cancelled の応答が 1 回ずつ書かれ、ツールは実行されず、
      // Hook も 1 回しか実行されていないこと、次のプロンプトが通ることを確認する。
      let owner = authorize;
      let recovered = server;
      if (reload) {
        await authorize(
          supertest(server).post(`/session/${SESSION_ID}/detach`),
        ).expect(204);
        recovered = await app(true);
        const loaded = await headers(
          supertest(recovered).post(`/session/${SESSION_ID}/load`),
        )
          .send(definition)
          .expect(200);
        expect(loaded.body.recoveryRequired).toBeUndefined();
        owner = (request) =>
          headers(request).set('X-Qwen-Client-Id', loaded.body.clientId);
      } else {
        await Promise.all(
          [0, 1].map(() =>
            owner(
              supertest(recovered).get(
                `/session/${SESSION_ID}/hooks/operations/${child.operationId}`,
              ),
            ).expect(200),
          ),
        );
      }
      const status = await owner(
        supertest(recovered).get(`/session/${SESSION_ID}/status`),
      );
      expect(status.body.recoveryBlocked).toBe(false);
      const transcript = await owner(
        supertest(recovered).get(`/session/${SESSION_ID}/transcript`),
      );
      const records: ChatRecord[] = transcript.body.events.flatMap(
        (event: { data?: { record?: ChatRecord } }) =>
          event.data?.record ? [event.data.record] : [],
      );
      const responses = records.flatMap(
        (record) =>
          record.message?.parts?.flatMap((part) =>
            part.functionResponse ? [part.functionResponse] : [],
          ) ?? [],
      );
      if (large) {
        const results = records.filter(
          (record) => record.type === 'tool_result',
        );
        expect(results).toHaveLength(2);
        for (const record of results)
          expect(Buffer.byteLength(JSON.stringify(record))).toBeLessThanOrEqual(
            64 * 1024,
          );
        const assistant = records.find(
          (record) => record.type === 'assistant',
        )!;
        expect(results[0].parentUuid).toBe(assistant.uuid);
        expect(results[1].parentUuid).toBe(results[0].uuid);
        expect(
          Buffer.byteLength(JSON.stringify(assistant)),
        ).toBeLessThanOrEqual(64 * 1024);
        expect(
          Buffer.byteLength(
            JSON.stringify({
              ...results[0],
              message: {
                role: 'user',
                parts: results.flatMap((record) => record.message!.parts!),
              },
            }),
          ),
        ).toBeGreaterThan(64 * 1024);
      }
      expect(responses).toEqual(
        calls.map((call) => ({
          id: call.callId,
          name: call.name,
          response: { error: expect.stringContaining('cancelled') },
        })),
      );
      expect(
        transcript.body.events.filter(
          (event: { type: string; promptId?: string }) =>
            event.type === 'turn_complete' && event.promptId === PROMPT_ID,
        ),
      ).toHaveLength(1);
      expect(execute).not.toHaveBeenCalled();
      expect(
        requests.filter((entry) => entry.kind === 'hook-execute'),
      ).toHaveLength(1);
      await owner(supertest(recovered).post(`/session/${SESSION_ID}/prompt`))
        .send({ prompt, promptId: randomUUID(), payloadDigest })
        .expect(202);
      await vi.waitFor(
        async () => {
          const status = await owner(
            supertest(recovered).get(`/session/${SESSION_ID}/status`),
          );
          expect(status.body.hasActivePrompt).toBe(false);
        },
        { timeout: settleTimeoutMs() },
      );
      await owner(
        supertest(recovered).post(`/session/${SESSION_ID}/detach`),
      ).expect(204);
    },
  );

  // 【補足】一度キャンセル済みの SessionStart / InstructionsLoaded Hook のレコードが、後の別ターン
  // （HostedHookRecoveryRequiredError で止まったターン）を誤って決着させないことを確認する。
  // 後のターンはブロックされたまま（次のプロンプトは 409）で、再ロード後も recoveryRequired: true になり、
  // Hook は再実行されない。古いレコードを新しいターンに流用すると、未検証のターンを閉じてしまうため。
  it.each([HookEventName.SessionStart, HookEventName.InstructionsLoaded])(
    'does not settle a later turn from a previously cancelled %s',
    async (event) => {
      const { server, authorize, catalog, requests, definition } =
        await hookApp();
      Object.assign(catalog, {
        hooks: [{ ...catalog.hooks[0], eventName: event }],
      });
      const control = vi.mocked(HostedWorkspaceBroker.prototype.hookControl);
      const original = control.getMockImplementation()!;
      control.mockImplementation(async (operation) => {
        if (operation.kind !== 'hook-execute') return original(operation);
        requests.push(operation);
        return {
          operationId: operation.operationId,
          state: 'settled',
          error: { code: 'managed_hook_handler_unavailable' },
        };
      });
      state.model.mockImplementationOnce(
        async ({ hooks, promptId, signal }) => {
          await hooks!.fire(
            event,
            event === HookEventName.SessionStart
              ? `session-start:${SESSION_ID}`
              : `${promptId}:native:${'c'.repeat(64)}:0`,
            { prompt_id: promptId },
            signal,
          );
          throw new Error('The refused Hook must stop this turn.');
        },
      );
      const prompt = [{ type: 'text', text: 'hello' }];
      const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
      const submit = (promptId: string) =>
        authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`)).send(
          {
            prompt,
            promptId,
            payloadDigest,
          },
        );
      const expectBlocked = () =>
        vi.waitFor(
          async () => {
            const status = await authorize(
              supertest(server).get(`/session/${SESSION_ID}/status`),
            );
            expect(status.body).toMatchObject({
              hasActivePrompt: false,
              recoveryBlocked: true,
            });
          },
          { timeout: settleTimeoutMs() },
        );
      await submit(PROMPT_ID).expect(202);
      await expectBlocked();
      const child = requests.find(
        (operation) => operation.kind === 'hook-execute',
      )!;
      const route = `/session/${SESSION_ID}/hooks/operations/${child.operationId}`;
      await authorize(supertest(server).post(`${route}/cancel`)).expect(200);

      state.model.mockRejectedValueOnce(new HostedHookRecoveryRequiredError());
      await submit(randomUUID()).expect(202);
      await expectBlocked();
      await authorize(supertest(server).get(route)).expect(200);
      await submit(randomUUID()).expect(409);
      await authorize(
        supertest(server).post(`/session/${SESSION_ID}/detach`),
      ).expect(204);
      const replacement = await app(true);
      const loaded = await headers(
        supertest(replacement).post(`/session/${SESSION_ID}/load`),
      )
        .send(definition)
        .expect(200);
      expect(loaded.body.recoveryRequired).toBe(true);
      expect(
        requests.filter((operation) => operation.kind === 'hook-execute'),
      ).toHaveLength(1);
    },
  );

  it.each([
    undefined,
    'managed-hook-message-chunks',
    'managed-hook-message-part',
  ])(
    // 【補足】セッションを再ロードしたとき、保存されている Hook カタログの pin（リビジョン 2）が復元され、
    // 各 Hook レコードが参照するメッセージ断片（message chunks / part）まで含めて完全性が検証されることを確認する。
    //   - load 時に別のカタログ pin を指定すると 409（保存済みのものと食い違う）
    //   - missingKind を指定したケースでは、そのリソースだけ読めなくして 409 hosted_turn_recovery_required /
    //     restore_verification_failed になること
    //   - 正常な load では、各 Hook リソースを 1 回ずつ（plan だけは 2 回）しか読まないこと（無駄な I/O の回帰防止）
    // 40KiB のプロンプトを 2 回送るのは、Hook レコードのメッセージが分割保存される状況を作るため【推測】。
    'restores the saved Hook pin and verifies its message closure (missing: %s)',
    async (missingKind) => {
      const { server, authorize, catalog, requests } = await hookApp();
      Object.assign(catalog, {
        hooks: [{ ...catalog.hooks[0], config: { type: 'function' } }],
      });
      for (let index = 0; index < 2; index++) {
        const prompt = [{ type: 'text', text: 'x'.repeat(40 * 1024) }];
        await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
          .send({
            prompt,
            promptId: randomUUID(),
            payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
          })
          .expect(202);
        await vi.waitFor(
          async () => {
            const status = await authorize(
              supertest(server).get(`/session/${SESSION_ID}/status`),
            );
            expect(status.body.hasActivePrompt).toBe(false);
            expect(status.body.recoveryBlocked).toBe(false);
          },
          { timeout: settleTimeoutMs() },
        );
      }
      const operation = {
        operationId: randomUUID(),
        event: 'Notification',
        input: { message: 'ready', notification_type: 'test' },
      };
      await authorize(
        supertest(server).post(`/session/${SESSION_ID}/hooks/operations`),
      )
        .send(operation)
        .expect(200);
      expect(
        requests.filter((request) => request.kind === 'hook-execute'),
      ).toHaveLength(1);
      await authorize(
        supertest(server).post(`/session/${SESSION_ID}/hooks/registrations`),
      )
        .send({
          operationId: randomUUID(),
          expectedRevision: 1,
          catalog: { ...hookPin, catalogRevision: 2 },
        })
        .expect(200);
      await authorize(
        supertest(server).post(`/session/${SESSION_ID}/detach`),
      ).expect(204);
      const replacement = await app(true);
      await headers(supertest(replacement).post(`/session/${SESSION_ID}/load`))
        .send({
          managedSessionStore: store(),
          hookCatalog: { ...hookPin, catalogRevision: 2 },
        })
        .expect(409);
      if (missingKind) {
        const read = LocalManagedSessionResourceStore.prototype.read;
        const damaged = vi
          .spyOn(LocalManagedSessionResourceStore.prototype, 'read')
          .mockImplementation(function (
            this: LocalManagedSessionResourceStore,
            ref,
          ) {
            return ref.kind === missingKind
              ? Promise.reject(new Error('missing Hook snapshot resource'))
              : read.call(this, ref);
          });
        const refused = await headers(
          supertest(replacement).post(`/session/${SESSION_ID}/load`),
        ).send({ managedSessionStore: store() });
        expect(refused.status).toBe(409);
        expect(refused.body.code).toBe('hosted_turn_recovery_required');
        expect(refused.body.reason).toBe('restore_verification_failed');
        damaged.mockRestore();
      }
      const reads = new Map<string, { kind: string; count: number }>();
      const read = LocalManagedSessionResourceStore.prototype.read;
      const counted = vi
        .spyOn(LocalManagedSessionResourceStore.prototype, 'read')
        .mockImplementation(function (
          this: LocalManagedSessionResourceStore,
          ref,
        ) {
          if (ref.kind.startsWith('managed-hook')) {
            const entry = reads.get(ref.resourceId);
            reads.set(ref.resourceId, {
              kind: ref.kind,
              count: (entry?.count ?? 0) + 1,
            });
          }
          return read.call(this, ref);
        });
      const loaded = await headers(
        supertest(replacement).post(`/session/${SESSION_ID}/load`),
      ).send({ managedSessionStore: store() });
      counted.mockRestore();
      expect(loaded.status).toBe(200);
      // The load verified every Hook record, input, result and message part
      // once, however many revisions name it. A plan is read again to walk
      // its message snapshot.
      //
      // 日本語
      // load は、いくつのリビジョンから参照されていても、各 Hook のレコード・入力・結果・メッセージ断片を
      // 1 回ずつ検証した。plan だけは、そのメッセージスナップショットをたどるためにもう一度読まれる。
      expect(reads.size).toBeGreaterThan(10);
      expect(
        [...reads.values()].filter(
          ({ kind, count }) => count !== (kind === 'managed-hook-plan' ? 2 : 1),
        ),
      ).toEqual([]);
      const restored = (request: supertest.Test) =>
        headers(request).set('X-Qwen-Client-Id', loaded.body.clientId);
      await restored(
        supertest(replacement).post(`/session/${SESSION_ID}/hooks/operations`),
      )
        .send(operation)
        .expect(200);
      const current = await restored(
        supertest(replacement).get(`/session/${SESSION_ID}/hooks`),
      );
      expect(current.body.catalog.catalogRevision).toBe(2);
      expect(
        requests.filter((request) => request.kind === 'hook-execute'),
      ).toHaveLength(1);
      expect(state.model).toHaveBeenCalledTimes(2);
      await restored(
        supertest(replacement).post(`/session/${SESSION_ID}/detach`),
      ).expect(204);
    },
  );

  // 【補足】PostToolBatch Hook が continue: false（以降の処理を止める）を返したターンで、最後の決着
  // （turn_result）の書き込みが失われた場合の回復を確認する。
  //   1. 1 つ目のプロセスでは決着書き込みが失敗し recoveryBlocked になる。ジャーナル上のチェックポイントは
  //      phase=turn_settled だが、ツール結果は未消費（consumed: false）で、turn.settled イベントは無い
  //   2. 別プロセスで load し直すと、モデルもツールも Hook も再実行せずにターンを完了させ、ブロックが解除される
  // 「何を再実行してはいけないか」（execute / model / hook-execute が各 1 回）を厳密に確認しているのがポイント。
  it('finishes a stopped Hook turn after its final settlement write is lost', async () => {
    const { server, authorize, definition, catalog, requests } =
      await hookApp();
    Object.assign(catalog, {
      hooks: [
        {
          ...catalog.hooks[0],
          hookId: 'stop-after-tools',
          eventName: HookEventName.PostToolBatch,
        },
      ],
    });
    const control = vi.mocked(HostedWorkspaceBroker.prototype.hookControl);
    const originalControl = control.getMockImplementation()!;
    control.mockImplementation(async (operation) => {
      const response = await originalControl(operation);
      return operation.kind === 'hook-execute'
        ? {
            ...response,
            result: {
              success: true,
              outcome: 'success' as const,
              duration: 0,
              output: { continue: false, stopReason: 'Stopped after tools.' },
            },
          }
        : response;
    });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockResolvedValue(
      '55555555-5555-4555-8555-555555555555',
    );
    const execute = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'execute')
      .mockResolvedValue({
        executionStatus: 'success',
        responseParts: [{ text: 'original result' }],
      });
    const originalWrite = ManagedSessionRecordSink.prototype.write;
    let failFinalSettlement = true;
    vi.spyOn(ManagedSessionRecordSink.prototype, 'write').mockImplementation(
      function (this: ManagedSessionRecordSink, record) {
        if (record.subtype === 'turn_result' && failFinalSettlement)
          throw new Error('lost final settlement');
        return originalWrite.call(this, record);
      },
    );
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      const call = {
        name: 'read_file',
        callId: 'stopped-call',
        args: { file_path: 'a' },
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
      expect(toolTurn!.hookStopReason).toBe('Stopped after tools.');
      return { text: toolTurn!.hookStopReason!, model: 'test-model' };
    });
    const prompt = [{ type: 'text', text: 'read a' }];
    const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
    await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .send({ prompt, promptId: PROMPT_ID, payloadDigest })
      .expect(202);
    await vi.waitFor(
      async () => {
        const status = await authorize(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        );
        expect(status.body.hasActivePrompt).toBe(false);
        expect(status.body.recoveryBlocked).toBe(true);
      },
      { timeout: settleTimeoutMs() },
    );
    const key = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    const saved = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: key,
    });
    const checkpoint = saved.events.findLast(
      (event) => event.kind === 'checkpoint.committed',
    )!;
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: key,
    });
    const savedState = JSON.parse(
      (
        await resources.read(
          assertManagedSessionDurableRef(
            checkpoint.payload['stateRef'],
            'checkpoint',
          ),
        )
      ).toString(),
    );
    expect(savedState.continuation.phase).toBe('turn_settled');
    expect(savedState.tools.items).toEqual([
      expect.objectContaining({ state: 'settled', consumed: false }),
    ]);
    expect(saved.events.some((event) => event.kind === 'turn.settled')).toBe(
      false,
    );
    await authorize(
      supertest(server).post(`/session/${SESSION_ID}/detach`),
    ).expect(204);
    failFinalSettlement = false;
    const replacement = await app(true);
    const loaded = await headers(
      supertest(replacement).post(`/session/${SESSION_ID}/load`),
    ).send(definition);
    expect(loaded.status).toBe(200);
    expect(loaded.body.recoveryRequired).not.toBe(true);
    const restored = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', loaded.body.clientId);
    await vi.waitFor(
      async () => {
        const status = await restored(
          supertest(replacement).get(`/session/${SESSION_ID}/status`),
        );
        expect(status.body.hasActivePrompt).toBe(false);
        expect(status.body.recoveryBlocked).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    const transcript = await restored(
      supertest(replacement).get(`/session/${SESSION_ID}/transcript`),
    );
    expect(
      transcript.body.events.filter(
        (event: { type: string }) => event.type === 'turn_complete',
      ),
    ).toHaveLength(1);
    expect(state.model).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();
    expect(
      requests.filter((operation) => operation.kind === 'hook-execute'),
    ).toHaveLength(1);
    await restored(supertest(replacement).post(`/session/${SESSION_ID}/prompt`))
      .send({ prompt, promptId: randomUUID(), payloadDigest })
      .expect(202);
    await vi.waitFor(
      async () => {
        const status = await restored(
          supertest(replacement).get(`/session/${SESSION_ID}/status`),
        );
        expect(status.body.hasActivePrompt).toBe(false);
        expect(status.body.recoveryBlocked).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    await restored(
      supertest(replacement).post(`/session/${SESSION_ID}/detach`),
    ).expect(204);
  });

  // 【補足】Hook 操作の結果が outcome_unknown（実行されたか分からない）の場合:
  //   - その操作は 503 hosted_hook_operation_failed、別の新しい Hook 操作は 409、同じ操作の再送も 503
  //   - 「recovery blocked」のログが（初回と再送で）2 回出る
  //   - セッションはリカバリーブロックされ、detach も 503（Hook の結末が分かるまで実行環境を手放さない）
  //   - reload=true では、ジャーナルハンドルを abort し、Date.now を 1 時間進めて（書き込みリースの期限切れを
  //     模倣）別プロセスで load し直す。recoveryRequired: true で開ける
  // その後ランタイムが結果を「settled」と答えるようになれば（known = true）、状態取得でフェンスが解除され、
  // プロンプトが通るようになることを確認する。
  it.each([false, true])(
    'reports and clears the unknown Hook fence (reload: %s)',
    async (reload) => {
      const append = vi.spyOn(
        LocalJsonlManagedSessionJournalHandle.prototype,
        'appendTransaction',
      );
      const { server, authorize, requests, release, definition } =
        await hookApp();
      const control = vi.mocked(HostedWorkspaceBroker.prototype.hookControl);
      const original = control.getMockImplementation()!;
      let known = false;
      control.mockImplementation(async (operation) => {
        if (operation.kind === 'hook-catalog') return original(operation);
        requests.push(operation);
        const operationId =
          operation.kind === 'hook-status' || operation.kind === 'hook-cancel'
            ? operation.targetOperationId
            : operation.operationId;
        return known
          ? {
              operationId,
              state: 'settled',
              result: { success: true, outcome: 'success', duration: 0 },
            }
          : { operationId, state: 'outcome_unknown' };
      });
      const log = vi
        .spyOn(stdio, 'writeStderrLineSafe')
        .mockImplementation(() => {});
      const operationId = randomUUID();
      const send = (id: string) =>
        authorize(
          supertest(server).post(`/session/${SESSION_ID}/hooks/operations`),
        ).send({
          operationId: id,
          event: 'Notification',
          input: { message: 'effect', notification_type: 'test' },
        });
      const unknown = await send(operationId);
      expect(unknown.status).toBe(503);
      expect(unknown.body.code).toBe('hosted_hook_operation_failed');
      expect((await send(randomUUID())).status).toBe(409);
      const replay = await send(operationId);
      expect(replay.status).toBe(503);
      expect(replay.body.code).toBe('hosted_hook_operation_failed');
      const blocked = `qwen serve: Hosted Hook operation ${operationId} is recovery blocked: Error: Hosted Hook requires reconciliation of its original execution.`;
      expect(
        log.mock.calls
          .map(([line]) => line)
          .filter((line) => line.includes('Hosted Hook operation')),
      ).toEqual([blocked, blocked]);
      expect(
        (
          await authorize(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          )
        ).body.recoveryBlocked,
      ).toBe(true);
      await authorize(
        supertest(server).post(`/session/${SESSION_ID}/detach`),
      ).expect(503);
      expect(release).not.toHaveBeenCalled();
      let current = server;
      let owner = authorize;
      if (reload) {
        await (
          append.mock.contexts[0] as LocalJsonlManagedSessionJournalHandle
        ).abort();
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60 * 60 * 1000);
        current = await app(true);
        const loaded = await headers(
          supertest(current).post(`/session/${SESSION_ID}/load`),
        )
          .send(definition)
          .expect(200);
        expect(loaded.body.recoveryRequired).toBe(true);
        owner = (request) =>
          headers(request).set('X-Qwen-Client-Id', loaded.body.clientId);
      }
      expect(
        (await owner(supertest(current).get(`/session/${SESSION_ID}/status`)))
          .body.recoveryBlocked,
      ).toBe(true);
      const prompt = [{ type: 'text', text: 'hello' }];
      const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
      const submit = () =>
        owner(supertest(current).post(`/session/${SESSION_ID}/prompt`)).send({
          prompt,
          promptId: randomUUID(),
          payloadDigest,
        });
      await submit().expect(409);
      expect(state.model).not.toHaveBeenCalled();
      expect(
        requests.filter((request) => request.kind === 'hook-execute'),
      ).toHaveLength(1);
      known = true;
      await owner(
        supertest(current).get(
          `/session/${SESSION_ID}/hooks/operations/${operationId}`,
        ),
      ).expect(200);
      expect(
        (await owner(supertest(current).get(`/session/${SESSION_ID}/status`)))
          .body.recoveryBlocked,
      ).toBe(false);
      await submit().expect(202);
      await vi.waitFor(
        async () => {
          const status = await owner(
            supertest(current).get(`/session/${SESSION_ID}/status`),
          );
          expect(status.body.hasActivePrompt).toBe(false);
          expect(status.body.recoveryBlocked).toBe(false);
        },
        { timeout: settleTimeoutMs() },
      );
      expect(state.model).toHaveBeenCalledOnce();
      await owner(
        supertest(current).post(`/session/${SESSION_ID}/detach`),
      ).expect(204);
    },
  );

  // 【補足】Hook 操作が失敗して 503 を返す際、原因（例外メッセージ）を stderr のログに残すことを確認する。
  // 応答本文には内部の詳細を出さないため、運用時の調査はこのログが頼りになる。
  it('logs the cause of a failed Hook operation before answering 503', async () => {
    const { server, authorize } = await hookApp();
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'installActivation',
    ).mockRejectedValueOnce(new Error('activation unavailable'));
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    const operationId = randomUUID();
    const failed = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/hooks/operations`),
    ).send({
      operationId,
      event: 'Notification',
      input: { message: 'ready', notification_type: 'test' },
    });
    expect(failed.status).toBe(503);
    expect(failed.body.code).toBe('hosted_hook_operation_failed');
    expect(log).toHaveBeenCalledWith(
      `qwen serve: Hosted Hook operation ${operationId} failed: Error: activation unavailable`,
    );
  });

  // 【補足】DELETE /session/:id で、SessionEnd → SessionDelete の Hook を実行し終えてから、Hook 用の
  // ランタイムを release することを確認する（order 配列で順序を記録）。release を先にすると Hook を
  // 実行する環境が無くなってしまう。Hook への入力（reason: 'other'、deleted_session_id）も検証する。
  it('settles End and Delete before releasing the Hook Runtime', async () => {
    const { server, authorize, requests, release } = await hookApp();
    const order: string[] = [];
    const released: Array<[string, boolean]> = [];
    release.mockImplementation(async function (this: HostedWorkspaceBroker) {
      released.push([this.runtimeSessionId, Boolean(this.runtime)]);
      if (this.runtime) order.push('release');
    });
    const control = vi.mocked(HostedWorkspaceBroker.prototype.hookControl);
    const original = control.getMockImplementation()!;
    control.mockImplementation(async (operation) => {
      if (operation.kind === 'hook-execute')
        order.push(operation.input.hook_event_name);
      return original(operation);
    });
    expect(
      (await authorize(supertest(server).delete(`/session/${SESSION_ID}`)))
        .status,
    ).toBe(204);
    expect(order).toEqual(['SessionEnd', 'SessionDelete', 'release']);
    // Both Hook operations replaced the load activation and restored it;
    // neither names an earlier owner, so only this load's Runtime is released.
    // （どちらの Hook 操作も、ロード時の活性化（activation）を置き換えてから元に戻した。どちらも以前の
    //   所有者を指していないので、release されるのはこのロードのランタイムだけ。）
    expect(released).toEqual([
      [expect.stringMatching(/^hooks-activation-/), true],
    ]);
    expect(
      requests.filter((request) => request.kind === 'hook-execute'),
    ).toHaveLength(2);
    expect(
      requests
        .filter((request) => request.kind === 'hook-execute')
        .map((request) => request.input),
    ).toEqual([
      expect.objectContaining({
        hook_event_name: 'SessionEnd',
        reason: 'other',
      }),
      expect.objectContaining({
        hook_event_name: 'SessionDelete',
        deleted_session_id: SESSION_ID,
      }),
    ]);
  });

  // 【補足】セッション削除が（活性化の失敗で）503 になっても、原因をログに出し、セッションは使える状態に
  // 戻る（Hook 実行中フラグが解除される）こと、再度の DELETE は成功することを確認する。
  it('logs a failed Session deletion and keeps the Session usable', async () => {
    const { server, authorize } = await hookApp();
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'installActivation',
    ).mockRejectedValueOnce(new Error('activation unavailable'));
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    const failed = await authorize(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
    expect(failed.status).toBe(503);
    expect(failed.body.code).toBe('managed_session_close_failed');
    expect(log).toHaveBeenCalledWith(
      `qwen serve: Hosted Session ${SESSION_ID} close failed: Error: activation unavailable`,
    );
    // The busy guards run before body validation, so an empty prompt shows
    // the deletion cleared its Hook flag.
    // （使用中チェックは本文の検証より先に走るので、空のプロンプトが 400（本文不正）になることは、
    //   削除処理が Hook フラグを解除したことを示している。もしフラグが残っていれば 409 になる。）
    const prompt = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    ).send({});
    expect(prompt.status).toBe(400);
    expect(prompt.body.code).toBe('invalid_hosted_prompt');
    expect(
      (await authorize(supertest(server).delete(`/session/${SESSION_ID}`)))
        .status,
    ).toBe(204);
  });

  it('deregisters the Session when the close sealed the writer but the release failed', async () => {
    // A plain Session (no hooks): the close reaches managed.close()
    // directly, so the boundary release fails inside it, after its finally
    // sealed the writer (review round 11, R11-3).
    //
    // 日本語
    // Hook の無い素のセッション: close は直接 managed.close() に到達するので、境界の release はその内部で、
    // finally が書き込み者（writer）を封印した後に失敗する（レビュー第 11 ラウンド、R11-3）。
    // 【補足】ジャーナルが封印済みなら、そのセッションはもう書き込めない「死んだ」状態なので、登録から外すべき。
    const server = await app();
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    expect(created.status).toBe(200);
    const authorize = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', created.body.clientId);
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'releaseActivation',
    ).mockRejectedValue(new Error('resource store unavailable'));
    const failed = await authorize(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
    expect(failed.status).toBe(503);
    expect(failed.body.code).toBe('managed_session_close_failed');
    // The sealed-but-rejected session is deregistered: a follow-up gets a
    // clean 404 instead of a stranded entry answering against a dead
    // journal. A retried DELETE does not re-run the release either.
    // （封印済みで拒否されたセッションは登録解除される。後続のリクエストは、死んだジャーナルに対して応答する
    //   取り残されたエントリではなく、きれいな 404 を受け取る。DELETE を再試行しても release は再実行されない。）
    const followUp = await authorize(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
    expect(followUp.status).toBe(404);
    expect(followUp.body.code).toBe('hosted_session_not_found');
  });

  it('keeps the Session when the close rejected before the writer seal landed', async () => {
    // A pre-seal seal() rejection leaves the writer open: the Session must
    // stay registered so a retry can reach it (review round 13, R13-1).
    // （封印前に seal() が拒否された場合、書き込み者は開いたまま。再試行が届くよう、セッションは登録された
    //   ままでなければならない（レビュー第 13 ラウンド、R13-1）。）
    // 【補足】直前のテストと対になっており、「封印が成立したか」で登録解除するかどうかが分かれることを確認する。
    const server = await app();
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    expect(created.status).toBe(200);
    const authorize = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', created.body.clientId);
    vi.spyOn(
      LocalJsonlManagedSessionJournalHandle.prototype,
      'seal',
    ).mockRejectedValue(new Error('seal candidate already exists'));
    const failed = await authorize(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
    expect(failed.status).toBe(503);
    expect(failed.body.code).toBe('managed_session_close_failed');
    // The pre-seal rejection keeps the Session: a follow-up DELETE reaches
    // the same entry and fails the same way instead of answering 404.
    // （封印前の拒否ではセッションが残る。後続の DELETE は同じエントリに届き、404 ではなく同じように失敗する。）
    const followUp = await authorize(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
    expect(followUp.status).toBe(503);
    expect(followUp.body.code).toBe('managed_session_close_failed');
  });

  // 【補足】ランタイムが managed_runtime_owner_hold_pending（所有者が未完了の作業を保持中）で release を
  // 拒否した場合、DELETE は汎用の close 失敗コードではなく hosted_hook_recovery_required を返すことを確認する。
  it('names a retained Hook hold when DELETE cannot release its owner', async () => {
    const { server, authorize, release } = await hookApp();
    release.mockImplementation(async () => {
      throw new HostedWorkspaceBrokerRejection(
        409,
        'managed_runtime_owner_hold_pending',
      );
    });
    vi.spyOn(stdio, 'writeStderrLineSafe').mockImplementation(() => {});
    const failed = await authorize(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
    expect(failed.status).toBe(503);
    // The generic close code would hide that the Session is still attached
    // because its Hook owner holds unfinished work.
    // （汎用の close コードでは、Hook の所有者が未完了の作業を保持しているためにセッションがまだアタッチされたまま
    //   だという事実が隠れてしまう。）
    expect(failed.body.code).toBe('hosted_hook_recovery_required');
    const retry = await authorize(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
    expect(retry.status).toBe(503);
    expect(retry.body.code).toBe('hosted_hook_recovery_required');
  });

  // 【補足】DELETE が拒否されてセッションが生き残った場合、モニターのウェイク（自動起床）スケジューラ
  // （HostedMonitorWakeScheduler）を閉じてはいけないことを確認する。domainEnablement.monitorRun で
  // モニター機能を有効化し、拒否時は close が呼ばれず、2 回目の DELETE 成功時に 1 回だけ呼ばれることを見る。
  it('keeps the wake pump of a Session its refused DELETE kept alive', async () => {
    domainEnablement.monitorRun = true;
    const { server, authorize, release } = await hookApp(
      'hosted-workspace-shell/1',
    );
    const wakeClose = vi.spyOn(HostedMonitorWakeScheduler.prototype, 'close');
    release.mockImplementation(async () => {
      throw new HostedWorkspaceBrokerRejection(
        409,
        'managed_runtime_owner_hold_pending',
      );
    });
    vi.spyOn(stdio, 'writeStderrLineSafe').mockImplementation(() => {});
    const failed = await authorize(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
    expect(failed.status).toBe(503);
    expect(failed.body.code).toBe('hosted_hook_recovery_required');
    // The Session stays attached and fully served — and its wake pump with
    // it: tearing the scheduler down before the Hook close was known
    // terminal would leave the kept Session never delivering a wake turn.
    // （セッションはアタッチされたまま完全に機能し、そのウェイクポンプも同様に残る。Hook の close が終端だと
    //   分かる前にスケジューラを壊すと、残されたセッションは二度とウェイクターンを配信しなくなる。）
    expect(
      (await authorize(supertest(server).get(`/session/${SESSION_ID}/status`)))
        .status,
    ).toBe(200);
    expect(wakeClose).not.toHaveBeenCalled();
    release.mockResolvedValue();
    await authorize(supertest(server).delete(`/session/${SESSION_ID}`)).expect(
      204,
    );
    expect(wakeClose).toHaveBeenCalledOnce();
  });

  // 【補足】プロンプト受付時の調停（reconcile: フェンス中の Hook の状態をランタイムに問い合わせる処理）には
  // 時間予算（budget）があり、ランタイムが応答しなくても（永遠に resolve しない Promise を返す）
  // 30 秒後には打ち切って 409 hosted_turn_recovery_required を返すことを確認する。
  // フェイクタイマー（vi.useFakeTimers）で時間を早送りして、実際に 30 秒待たずに検証している。
  it('bounds the prompt-gate reconcile so a stalled Runtime cannot hold the route', async () => {
    const { server, authorize } = await hookApp();
    const control = vi.mocked(HostedWorkspaceBroker.prototype.hookControl);
    const original = control.getMockImplementation()!;
    control.mockImplementation(async (operation) => {
      if (operation.kind === 'hook-execute')
        return {
          operationId: operation.operationId,
          state: 'outcome_unknown',
        };
      return original(operation);
    });
    const fenced = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/hooks/operations`),
    ).send({
      operationId: randomUUID(),
      event: 'Notification',
      input: { message: 'effect', notification_type: 'test' },
    });
    expect(fenced.status).toBe(503);
    expect(
      (await authorize(supertest(server).get(`/session/${SESSION_ID}/status`)))
        .body.recoveryBlocked,
    ).toBe(true);
    // The poll that never answers: only the route's own budget can end it.
    // （決して応答しないポーリング: これを終わらせられるのはルート自身の時間予算だけ。）
    let statusSeen!: () => void;
    const firstStatus = new Promise<void>((resolve) => {
      statusSeen = resolve;
    });
    control.mockImplementation(async (operation) => {
      if (
        operation.kind === 'hook-status' ||
        operation.kind === 'hook-cancel'
      ) {
        statusSeen();
        return new Promise<ManagedHookOperationView>(() => {});
      }
      return original(operation);
    });
    const prompt = [{ type: 'text', text: 'hello' }];
    // Only the reconcile budget's timer is faked — faking setImmediate too
    // would stall the request itself before the poll begins.
    // （偽装するのは調停予算のタイマーだけ。setImmediate まで偽装すると、ポーリングが始まる前に
    //   リクエスト自体が止まってしまう。）
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // A supertest request fires on the first then: attach it now or the
      // poll below would wait on a request that was never sent.
      // （supertest のリクエストは最初の then が付いた時点で送信される。今 then を付けないと、下の
      //   ポーリング待ちが、一度も送られていないリクエストを待ち続けることになる。）
      const posted = authorize(
        supertest(server).post(`/session/${SESSION_ID}/prompt`),
      )
        .send({
          prompt,
          promptId: randomUUID(),
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        })
        .then((response) => response);
      await firstStatus;
      await vi.advanceTimersByTimeAsync(30_000);
      const response = await posted;
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('hosted_turn_recovery_required');
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】調停中にプロンプトを送ったクライアントが切断（posted.abort()）した場合、その切断が
  // 調停の中断理由（AbortSignal の reason）として伝わってログに出て、hooksBusy が解放されることを確認する。
  // 解放されないと、予算が尽きるまで他のルート（DELETE など）が全て 409 で止められてしまう。
  it('ends the prompt-gate reconcile when the prompting client disconnects', async () => {
    const { server, authorize } = await hookApp();
    const control = vi.mocked(HostedWorkspaceBroker.prototype.hookControl);
    const original = control.getMockImplementation()!;
    control.mockImplementation(async (operation) => {
      if (operation.kind === 'hook-execute')
        return {
          operationId: operation.operationId,
          state: 'outcome_unknown',
        };
      return original(operation);
    });
    const fenced = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/hooks/operations`),
    ).send({
      operationId: randomUUID(),
      event: 'Notification',
      input: { message: 'effect', notification_type: 'test' },
    });
    expect(fenced.status).toBe(503);
    // The poll that never answers: only the client's own disconnect ends the
    // reconcile ahead of its budget here.
    // （決して応答しないポーリング: ここでは、予算より先に調停を終わらせられるのはクライアント自身の切断だけ。）
    let statusSeen!: () => void;
    const firstStatus = new Promise<void>((resolve) => {
      statusSeen = resolve;
    });
    control.mockImplementation(async (operation) => {
      if (
        operation.kind === 'hook-status' ||
        operation.kind === 'hook-cancel'
      ) {
        statusSeen();
        return new Promise<ManagedHookOperationView>(() => {});
      }
      return original(operation);
    });
    const stderr = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    const prompt = [{ type: 'text', text: 'hello' }];
    const posted = authorize(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    ).send({
      prompt,
      promptId: randomUUID(),
      payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
    });
    // A supertest request fires on the first then: attach it before the
    // abort, or the poll below waits on a request that was never sent.
    // （supertest のリクエストは最初の then で送信される。abort の前に then を付けておかないと、下の
    //   ポーリング待ちが一度も送られていないリクエストを待つことになる。）
    const answered = posted.then(
      (response) => response,
      (cause: unknown) => cause,
    );
    await firstStatus;
    posted.abort();
    await answered;
    // The disconnect reaches the reconcile as its abort reason and is
    // logged, and the pass releases hooksBusy instead of holding every
    // other route at 409 for the rest of the budget.
    // （切断は中断理由として調停に届いてログに残り、このパスは、予算の残り時間ずっと他のすべてのルートを
    //   409 で止め続けるのではなく、hooksBusy を解放する。）
    // 【補足】最後の DELETE が hosted_turn_active にならないことで、解放されたことを確かめている。
    await vi.waitFor(
      () => {
        expect(stderr.mock.calls.flat().join('\n')).toContain(
          'The prompting client disconnected.',
        );
      },
      { timeout: settleTimeoutMs() },
    );
    control.mockImplementation(original);
    const deleted = await authorize(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
    expect(deleted.body?.code).not.toBe('hosted_turn_active');
  });

  // 【補足】調停パスが保留中のレコードを処理し終えた後、クライアント切断で決着処理だけが取りこぼされた
  // （＝保留中は何も無いのにセッションはブロックされたまま）ケース。次のプロンプトで関門が再び有効になり、
  // 取りこぼした決着を再試行してパーク中のターンを cancelled で閉じ、プロンプトを受け付けることを確認する。
  // 「保留中が無ければ何もしない」実装だと、セッションが永久にブロックされてしまう。
  it('retries a settle the reconcile pass dropped once nothing is pending', async () => {
    const { server, authorize, catalog, requests } = await hookApp();
    Object.assign(catalog, {
      hooks: [
        { ...catalog.hooks[0], eventName: HookEventName.UserPromptSubmit },
      ],
    });
    const control = vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl');
    const original = control.getMockImplementation()!;
    const republished = new Map<string, ManagedHookOperationView>();
    let fence = true;
    control.mockImplementation(async function (
      this: HostedWorkspaceBroker,
      operation,
    ) {
      if (operation.kind === 'hook-execute' && fence) {
        fence = false;
        requests.push(operation);
        return {
          operationId: operation.operationId,
          state: 'settled',
          error: { code: 'managed_hook_module_evaluation_abandoned' },
        };
      }
      if (
        (operation.kind === 'hook-status' ||
          operation.kind === 'hook-cancel') &&
        republished.has(operation.targetOperationId)
      )
        return republished.get(operation.targetOperationId)!;
      return original.call(this, operation);
    });
    state.model.mockImplementationOnce(async ({ hooks, promptId, signal }) => {
      await hooks!.fire(
        HookEventName.UserPromptSubmit,
        promptId!,
        { prompt_id: promptId },
        signal,
      );
      throw new Error('The fenced Hook must stop this turn.');
    });
    const prompt = [{ type: 'text', text: 'hello' }];
    const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
    await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .send({ prompt, promptId: PROMPT_ID, payloadDigest })
      .expect(202);
    await vi.waitFor(
      async () => {
        const status = await authorize(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        );
        expect(status.body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: true,
        });
      },
      { timeout: settleTimeoutMs() },
    );
    const child = requests.find((entry) => entry.kind === 'hook-execute')!;
    republished.set(child.operationId, {
      operationId: child.operationId,
      state: 'settled',
      result: {
        success: false,
        outcome: 'cancelled',
        duration: 0,
        notStarted: true,
      },
    });
    // The client disconnects the moment the poll's first record commit
    // lands: the reconcile drains the pending records, but the aborted
    // signal drops the settle at its first checkpoint, leaving the Session
    // blocked with nothing pending.
    //
    // 日本語
    // ポーリングの最初のレコードコミットが確定した瞬間にクライアントが切断する。調停は保留中のレコードを
    // 処理し切るが、中断済みのシグナルが最初のチェックポイントで決着処理を取りやめるので、セッションは
    // 保留中のものが何も無いままブロックされた状態になる。
    // 【補足】commitExtensionRecord を spy し、hook_execution ドメインへの最初のコミット直後に abort する。
    let cut = false;
    let posted: supertest.Test | undefined;
    const commit = LocalManagedSessionAuthority.prototype.commitExtensionRecord;
    const commits = vi
      .spyOn(LocalManagedSessionAuthority.prototype, 'commitExtensionRecord')
      .mockImplementation(async function (
        this: LocalManagedSessionAuthority,
        ...args
      ) {
        const receipt = await commit.apply(this, args);
        if (!cut && args[1].domain === 'hook_execution') {
          cut = true;
          posted?.abort();
        }
        return receipt;
      });
    try {
      posted = authorize(
        supertest(server).post(`/session/${SESSION_ID}/prompt`),
      ).send({ prompt, promptId: randomUUID(), payloadDigest });
      const answered = posted.then(
        (response) => response,
        (cause: unknown) => cause,
      );
      await answered;
      // Both the parked record and its marker must finish committing before
      // the next prompt, or the pending gate would re-arm on its own.
      // （次のプロンプトの前に、パークされたレコードとそのマーカーの両方がコミットを終えていなければならない。
      //   そうでないと、保留中の関門がそれ自体で再び有効になってしまい、「保留ゼロからの再試行」を検証できない。）
      await vi.waitFor(
        () => {
          expect(
            commits.mock.calls.filter(
              ([, request]) => request.domain === 'hook_execution',
            ),
          ).toHaveLength(2);
        },
        { timeout: settleTimeoutMs() },
      );
    } finally {
      commits.mockRestore();
    }
    const blocked = await authorize(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    );
    expect(blocked.body.recoveryBlocked).toBe(true);
    // The gate re-arms on the still-blocked Session, retries the dropped
    // settle, and the prompt is admitted rather than refused for life.
    // （まだブロック中のセッションで関門が再び有効になり、取りこぼした決着を再試行して、プロンプトは
    //   ずっと拒否されるのではなく受け付けられる。）
    await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .send({ prompt, promptId: randomUUID(), payloadDigest })
      .expect(202);
    await vi.waitFor(
      async () => {
        const status = await authorize(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        );
        expect(status.body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: false,
        });
      },
      { timeout: settleTimeoutMs() },
    );
    const transcript = await authorize(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    );
    expect(transcript.body.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'turn_complete',
          promptId: PROMPT_ID,
          data: expect.objectContaining({ stopReason: 'cancelled' }),
        }),
      ]),
    );
    await authorize(
      supertest(server).post(`/session/${SESSION_ID}/detach`),
    ).expect(204);
  });

  // 【補足】フェンス中のセッションでも、本文が不正なプロンプトは調停（ランタイムへの hook-status 問い合わせや
  // 決着の書き込み）を行う前に 400 invalid_hosted_prompt で即座に返すことを確認する。
  // 不正なリクエストのたびに高コストな調停が走るのを防ぐため。
  it('answers an invalid prompt on a fenced Session without reconciling first', async () => {
    const { server, authorize, requests } = await hookApp();
    const control = vi.mocked(HostedWorkspaceBroker.prototype.hookControl);
    const original = control.getMockImplementation()!;
    control.mockImplementation(async (operation) => {
      if (operation.kind === 'hook-execute')
        return {
          operationId: operation.operationId,
          state: 'outcome_unknown',
        };
      return original(operation);
    });
    const fenced = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/hooks/operations`),
    ).send({
      operationId: randomUUID(),
      event: 'Notification',
      input: { message: 'effect', notification_type: 'test' },
    });
    expect(fenced.status).toBe(503);
    const statusPolls = () =>
      requests.filter((request) => request.kind === 'hook-status').length;
    const before = statusPolls();
    const rejected = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    ).send({});
    expect(rejected.status).toBe(400);
    expect(rejected.body.code).toBe('invalid_hosted_prompt');
    // A request the validation refuses never pays a Runtime poll or a
    // durable settle write.
    // （検証で拒否されるリクエストが、ランタイムへのポーリングや永続的な決着書き込みのコストを払うことはない。）
    expect(statusPolls()).toBe(before);
    const transcript = await authorize(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    );
    expect(
      transcript.body.events.filter(
        (event: { type: string }) => event.type === 'turn_complete',
      ),
    ).toHaveLength(0);
  });

  // 【補足】Hook カタログの動的な差し替え（POST /session/:id/hooks/registrations）の検証。
  //   - clientId の無いリクエストは 404（セッションに紐づかない操作は拒否）
  //   - expectedRevision（楽観的ロック: 期待する現在のリビジョン）が合えば 200 でリビジョン 2 に更新
  //   - GET /hooks の応答に Hook の config（コマンド内容など）を含めない（情報漏えい防止）
  //   - 古い expectedRevision: 0 の別操作は 409（同時更新の競合検出）
  it('pins dynamic Hook revisions and rejects unscoped operations', async () => {
    const { server, authorize } = await hookApp();
    const operationId = randomUUID();
    const route = `/session/${SESSION_ID}/hooks/registrations`;
    const catalog = { ...hookPin, catalogRevision: 2 };
    expect(
      (
        await headers(supertest(server).post(route)).send({
          operationId,
          expectedRevision: 0,
          catalog,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await authorize(supertest(server).post(route)).send({
          operationId,
          expectedRevision: 0,
          catalog,
        })
      ).status,
    ).toBe(200);
    const current = await authorize(
      supertest(server).get(`/session/${SESSION_ID}/hooks`),
    );
    expect(current.body.catalog.catalogRevision).toBe(2);
    expect(JSON.stringify(current.body)).not.toContain('"config"');
    expect(
      (
        await authorize(supertest(server).post(route)).send({
          operationId: randomUUID(),
          expectedRevision: 0,
          catalog,
        })
      ).status,
    ).toBe(409);
    expect(
      (await authorize(supertest(server).post(`/session/${SESSION_ID}/detach`)))
        .status,
    ).toBe(204);
  });
});
