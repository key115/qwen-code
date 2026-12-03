/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HookEventName, HookType } from '../hooks/types.js';
import {
  openManagedSession,
  type ManagedSession,
} from './managed-session-assembly.js';
import {
  ManagedHookActivationController,
  managedHookRestoreActivationId,
  type ManagedHookModelScope,
} from './managed-hook-activation.js';
import { createManagedHarnessHandle } from './managed-harness-factory.js';
import { TurnBudget } from '../core/turn-budget.js';
import { uiTelemetryService, type UiEvent } from '../telemetry/uiTelemetry.js';
import { ApiResponseEvent, type ApiErrorEvent } from '../telemetry/types.js';
import { EVENT_API_ERROR, EVENT_API_RESPONSE } from '../telemetry/constants.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import { enableManagedSessionDiagnostics } from './managed-session-diagnostics.js';
import { captureManagedContext } from './managed-context-snapshot.js';
import {
  startModelInvocationObservation,
  withModelObservationSource,
} from '../telemetry/model-observation.js';

// 【補足】このファイルの役割: managed-hook-activation.ts の ManagedHookActivationController の統合寄りの単体テスト。
// コントローラーは 1 セッションにつき 1 つの「モデルスロット」を管理し、
// - runTurn: 通常ターン内でメインのモデル試行（beginMainAttempt）と Prompt Hook の評価（evaluate）を行う
// - runHookOperation: ターン外の Hook 操作のためにアクティベーションを hook_operation 型に一時的に置き換え、
//   終了後に決定的な ID（managedHookRestoreActivationId）で元に戻す
// その過程で model.attempt / message.committed イベントと、使用量・予算・コンテキストのリソースをジャーナルに記録する。
// ここでは一時ディレクトリ上に本物の Managed セッション（openManagedSession）を開き、
// サイズ上限・予算とトークン統計の復元（コールドリストア）・再送（replay）の検証・スロット排他・
// アクティベーションの復元・Harness 復旧中の拒否などを検証する。
// 本番では packages/cli/src/serve/hosted-harness-session/turn.ts や lifecycle-routes.ts から使われる。

// 【補足】テスト共通の Hook 操作識別子・評価要求・Hook 実行結果のひな形。
// `as const` はリテラル型（例: 'success' 型）として扱わせるための指定で、文字列一般（string）に広げない。
const operation = {
  operationId: 'operation-1',
  occurrenceId: 'occurrence-1',
  originTurnId: null,
};
const evaluation = {
  ...operation,
  eventName: HookEventName.SessionEnd,
  model: 'model-1',
};
const result = {
  hookConfig: { type: HookType.Prompt as const, prompt: 'allow?' },
  eventName: HookEventName.SessionEnd,
  success: true,
  outcome: 'success' as const,
  duration: 2,
};
// 【補足】各テストで開いたセッションと一時ディレクトリを記録し、afterEach でまとめて閉じる・削除する。
// `splice(0)` は配列を空にしつつ中身を取り出すイディオム。
const sessions: ManagedSession[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  await Promise.all(
    dirs.splice(0).map((dir) => fs.rm(dir, { force: true, recursive: true })),
  );
});

// 【補足】テスト用 Managed セッションを作るヘルパー。
// 1. 一時ディレクトリを作り、ローカルのリソースストアにダミーの定義/ルートスナップショットを公開する
// 2. openManagedSession で新規セッションを作成（create 付き）して開く
// 3. UI テレメトリのセッション集計をリセットし（テスト間のトークン数の持ち越し防止）、コントローラーを作る
// options は再オープン（コールドリストア）時にも同じ値で使い回す。
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hook-model-'));
  dirs.push(root);
  const options = {
    runtimeBaseDir: root,
    sessionId: '550e8400-e29b-41d4-a716-446655440000',
    transcriptPath: path.join(root, 'session.jsonl'),
    sessionKey: {
      tenantId: 't1',
      workspaceId: 'w1',
      sessionId: '550e8400-e29b-41d4-a716-446655440000',
    },
    cwd: root,
    version: 'test',
    workerId: 'worker-1',
    activationLeaseDurationMs: 60_000,
  };
  const resources = LocalManagedSessionResourceStore.create(options);
  const ref = await resources.publish('managed-test', Buffer.from('{}'));
  const session = await openManagedSession({
    ...options,
    create: { definitionRef: ref, rootSnapshotRef: ref, createdBy: 'test' },
  });
  sessions.push(session);
  uiTelemetryService.resetSession(options.sessionId);
  return {
    session,
    options,
    controller: new ManagedHookActivationController(session),
  };
}

describe('Managed Hook model activation', () => {
  // 【補足】コンテキストスナップショット（モデルに送ったコンテキストの内訳）の最終版が 8192 バイト以内に収まることを検証する。
  // ループで「attemptId と観測した使用量（inputTokens / cachedTokens）を足すと 8192 バイトを超える」ぎりぎりの
  // スナップショットを探し、それを使ってメイン試行を完了させる。保存されたコンテキストは
  // attemptId・使用量を含めたうえで詳細を切り詰め（detailsTruncated=true）、内訳（breakdown）は保ち、上限内に収まる。
  // また長い turnId から作るイベント ID は managedCommandId により「先頭 56 文字 + ':sha256:' + ハッシュ」に縮められる。
  it('bounds the final context after inserting its attempt id and observed usage', async () => {
    const { session, controller, options } = await fixture();
    await enableManagedSessionDiagnostics(session);
    await createManagedHarnessHandle(session).ensureRunnable();
    const turnId = `arun_${'a'.repeat(64)}:input`;
    const model = 'm'.repeat(512);
    let snapshot: ReturnType<typeof captureManagedContext> | undefined;
    for (let length = 1; length <= 128; length++) {
      const candidate = captureManagedContext({
        prepared: {
          request: {
            model,
            contents: [],
            config: {
              tools: [
                {
                  functionDeclarations: Array.from({ length: 32 }, () => ({
                    name: '"'.repeat(length),
                  })),
                },
              ],
            },
          },
          history: [],
          completedToolCallIds: [],
          routeSelector: 'main',
          providerPin: 'a'.repeat(64),
          promptTokensForClamp: 0,
        },
        turnId,
        contextWindowSize: 100_000,
        mcpToolNames: new Set(),
        origins: [],
      });
      if (
        Buffer.byteLength(
          JSON.stringify({
            ...candidate,
            attemptId: `${turnId}:main:${randomUUID()}`,
            inputTokens: 100_000,
            cachedTokens: 9_999,
          }),
        ) > 8192
      ) {
        snapshot = candidate;
        break;
      }
    }
    expect(snapshot).toBeDefined();
    expect(
      Buffer.byteLength(JSON.stringify({ ...snapshot, attemptId: 'pending' })),
    ).toBeLessThanOrEqual(8192);
    await controller.runTurn(turnId, async (scope) => {
      const complete = await scope.beginMainAttempt(model, undefined, snapshot);
      const observation = startModelInvocationObservation({
        sessionId: options.sessionId,
        executionId: randomUUID(),
        model,
        startedAt: Date.now(),
        retryAttempt: 1,
      });
      observation!.update({
        promptTokenCount: 100_000,
        cachedContentTokenCount: 9_999,
      });
      observation!.finish('success');
      await complete(true, []);
    });
    const event = session.authority.lastEventOfKind('model.attempt')!;
    const body = JSON.parse(
      (
        await session.resources.read(event.payload['usageRef'] as never)
      ).toString(),
    );
    expect(event.payload['state']).toBe('output_committed');
    expect(event.eventId).toMatch(/^arun_a{51}:sha256:[0-9a-f]{64}$/);
    expect(body.context.attemptId).toBe(event.payload['attemptId']);
    expect(body.context.inputTokens).toBe(100_000);
    expect(body.context.cachedTokens).toBe(9_999);
    expect(body.context.breakdown).toEqual(snapshot!.breakdown);
    expect(body.context.detailsTruncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(body.context))).toBeLessThanOrEqual(
      8192,
    );
  });

  // 【補足】メイン試行が失敗（complete(false)）して abandoned で終わった場合は、準備したコンテキストを
  // 保存しない（usage リソースの context が null）ことを検証する。
  it('omits the prepared context from an abandoned main terminal', async () => {
    const { session, controller } = await fixture();
    await enableManagedSessionDiagnostics(session);
    await createManagedHarnessHandle(session).ensureRunnable();
    const turnId = `wake-recovery:${'a'.repeat(64)}`;
    await controller.runTurn(turnId, async (scope) => {
      const complete = await scope.beginMainAttempt('main', undefined, {
        version: 1,
        turnId,
        model: 'main',
        providerPin: 'a'.repeat(64),
        observedAt: 1,
        inputTokens: null,
        cachedTokens: null,
        contextWindowSize: 100_000,
        breakdown: {
          systemPrompt: 10,
          builtinTools: 0,
          mcpTools: 0,
          instructionFiles: 0,
          memoryFiles: 0,
          skills: 0,
          startupContext: 0,
          messages: 2,
        },
        thresholds: null,
        details: [],
        attributionComplete: true,
        detailsTruncated: false,
      });
      await complete(false, []);
    });
    const event = session.authority.lastEventOfKind('model.attempt')!;
    expect(event.payload['state']).toBe('abandoned');
    expect(event.eventId).toMatch(/^wake-recovery:a{42}:sha256:[0-9a-f]{64}$/);
    const body = JSON.parse(
      (
        await session.resources.read(event.payload['usageRef'] as never)
      ).toString(),
    );
    expect(body.version).toBe(2);
    expect(body.context).toBeNull();
  });

  // 【補足】ターン中の入れ子のモデル呼び出し（履歴圧縮 compression と Hook の評価）を含む統計が 1 回だけ記録され、
  // 再オープン後に予算カウンターが復元されることを検証する。
  // - invoke(): モデル観測（統計用）と UI テレメトリの API 応答イベント（予算用の出力トークン 3）を同時に発生させる
  // - complete を 2 回呼んでも二重記録されない（2 回目は再送として無視）
  // - 保存された予算には指示文（directiveText）を含めない（プロンプト本文を永続化しない）
  // - セッションを閉じてテレメトリをリセットしても、再オープン後に出力トークン合計 9 が復元され、
  //   次のターンで 12 に増える。enableManagedSessionDiagnostics の 2 回呼び出しは冪等であることも兼ねる
  it('persists nested Hook and compression calls once and restores bounded budget counters', async () => {
    const { session, controller, options } = await fixture();
    await enableManagedSessionDiagnostics(session);
    await createManagedHarnessHandle(session).ensureRunnable();
    const invoke = (model: string) => {
      const observation = startModelInvocationObservation({
        sessionId: options.sessionId,
        executionId: randomUUID(),
        model,
        startedAt: Date.now(),
        retryAttempt: 1,
      });
      observation!.update({
        promptTokenCount: 10,
        candidatesTokenCount: 3,
        totalTokenCount: 13,
        cachedContentTokenCount: 0,
        thoughtsTokenCount: 0,
      });
      observation!.finish('success');
      uiTelemetryService.addEvent(
        {
          ...new ApiResponseEvent('r', model, 1, 'turn-1', undefined, {
            candidatesTokenCount: 3,
          }),
          'event.name': EVENT_API_RESPONSE,
        } as UiEvent,
        options.sessionId,
      );
    };
    await controller.runTurn('turn-1', async (scope) => {
      await scope.bindBudget(new TurnBudget(), 'hello +5k');
      const complete = await scope.beginMainAttempt('main');
      withModelObservationSource('compression', () => invoke('compression'));
      invoke('main');
      await scope.evaluate(
        { ...evaluation, originTurnId: 'turn-1' },
        async () => {
          invoke('hook');
          return {
            ...result,
            success: false,
            outcome: 'non_blocking_error' as const,
          };
        },
      );
      await complete(true, []);
      await complete(true, []);
    });
    const attempts = session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter(
        (event) => event.kind === 'model.attempt' && event.payload['usageRef'],
      );
    expect(attempts).toHaveLength(2);
    const saved = JSON.parse(
      (
        await session.resources.read(
          attempts.at(-1)!.payload['usageRef'] as never,
        )
      ).toString(),
    );
    expect(saved.version).toBe(2);
    expect(saved.statistics.snapshotRevision).toBe(2);
    expect(saved.statistics.totals.requests.success).toBe(3);
    expect(saved.statistics.sources.hook.requests.success).toBe(1);
    expect(saved.statistics.sources.compression.requests.success).toBe(1);
    expect(saved.statistics.rawOutputTokensTotal).toBe(9);
    expect(saved.budget).not.toHaveProperty('directiveText');
    await session.close();
    sessions.splice(sessions.indexOf(session), 1);
    uiTelemetryService.resetSession(options.sessionId);
    const restored = await openManagedSession(options);
    sessions.push(restored);
    await enableManagedSessionDiagnostics(restored);
    await enableManagedSessionDiagnostics(restored);
    expect(uiTelemetryService.getTotalOutputTokens(options.sessionId)).toBe(9);
    await new ManagedHookActivationController(restored).runTurn(
      'turn-2',
      async (scope) => {
        await scope.bindBudget(new TurnBudget(), 'next');
        const complete = await scope.beginMainAttempt('main');
        invoke('main');
        await complete(true, []);
      },
    );
    const latest = restored.authority.lastEventOfKind('model.attempt')!;
    const continued = JSON.parse(
      (
        await restored.resources.read(latest.payload['usageRef'] as never)
      ).toString(),
    );
    expect(continued.statistics.totals.requests.total).toBe(4);
    expect(continued.statistics.rawOutputTokensTotal).toBe(12);
  });

  // 【補足】小数を含む生の出力トークン数（8, 9, 10, 11.25, 12）が 5 ターンと再読み込みをまたいで正確に累積されることを検証する。
  // cold=true ではテレメトリを消してから再オープンし、ジャーナルだけから 38.25 を復元できることを確かめる。
  // 各ターンの開始時点の出力トークン数（outputTokensAtTurnStart）が直前までの合計と一致することも確認する。
  // 一方、統計用のモデル観測（telemetry/model-observation.ts の update()）は安全な整数でない値を捨てるので、
  // 小数を含む 4 ターン目（index 3）は正規化済み統計では「使用量不明」（missing_usage）扱いとなり、
  // usageKnown.candidates はその分 1 少なくなる（生の予算カウンターは UI テレメトリ側から小数のまま累積される）。
  it.each([false, true])(
    'preserves fractional raw budgets across five turns and a reload (cold=%s)',
    async (cold) => {
      const initial = await fixture();
      const { options } = initial;
      let session = initial.session;
      let controller = initial.controller;
      await enableManagedSessionDiagnostics(session);
      await createManagedHarnessHandle(session).ensureRunnable();
      let total = 0;
      for (const [index, output] of [8, 9, 10, 11.25, 12].entries()) {
        if (index === 4) {
          await session.close();
          sessions.splice(sessions.indexOf(session), 1);
          if (cold) uiTelemetryService.resetSession(options.sessionId);
          session = await openManagedSession(options);
          sessions.push(session);
          await enableManagedSessionDiagnostics(session);
          await enableManagedSessionDiagnostics(session);
          controller = new ManagedHookActivationController(session);
          expect(
            uiTelemetryService.getTotalOutputTokens(options.sessionId),
          ).toBe(38.25);
        }
        const turnId = `fractional-${index + 1}`;
        await controller.runTurn(turnId, async (scope) => {
          const budget = new TurnBudget();
          await scope.bindBudget(budget, 'continue +5k');
          expect(
            budget.current(options.sessionId)?.outputTokensAtTurnStart,
          ).toBe(total);
          const complete = await scope.beginMainAttempt('main');
          const usage = {
            promptTokenCount: index === 3 ? 15.5 : 12 + index,
            candidatesTokenCount: output,
            totalTokenCount: index === 3 ? 26.75 : 20 + index * 2,
            cachedContentTokenCount: index === 3 ? 1.25 : 0,
            thoughtsTokenCount: index === 3 ? 3.5 : 3,
          };
          const observation = startModelInvocationObservation({
            sessionId: options.sessionId,
            executionId: randomUUID(),
            model: 'main',
            startedAt: Date.now(),
            retryAttempt: 1,
          })!;
          observation.update(usage);
          observation.finish('success');
          uiTelemetryService.addEvent(
            {
              ...new ApiResponseEvent('r', 'main', 1, turnId, undefined, usage),
              'event.name': EVENT_API_RESPONSE,
            } as UiEvent,
            options.sessionId,
          );
          await complete(true, []);
        });
        const terminal = session.authority.lastEventOfKind('model.attempt')!;
        const saved = JSON.parse(
          (
            await session.resources.read(terminal.payload['usageRef'] as never)
          ).toString(),
        );
        expect(saved.budget.outputTokensAtTurnStart).toBe(total);
        total += output;
        expect(saved.statistics.rawOutputTokensTotal).toBe(total);
        expect(saved.statistics.totals.requests.success).toBe(index + 1);
        expect(saved.statistics.totals.usageKnown.candidates).toBe(
          index + 1 - (index >= 3 ? 1 : 0),
        );
        if (index >= 3)
          expect(saved.statistics.coverage.gaps).toContain('missing_usage');
      }
      expect(total).toBe(50.25);
    },
  );

  // 【補足】完了しないままプロセスが落ちた（ことを模した）メイン試行があると、再オープン後の統計に
  // ギャップ 'unclosed_model_attempt' が記録され、その後の成功呼び出しがあってもギャップが消えないことを検証する。
  it('preserves an unclosed attempt gap after later successful invocations', async () => {
    const { session, controller, options } = await fixture();
    await enableManagedSessionDiagnostics(session);
    await createManagedHarnessHandle(session).ensureRunnable();
    await controller.runTurn('crashed', async (scope) => {
      await scope.beginMainAttempt('main');
    });
    await session.close();
    sessions.splice(sessions.indexOf(session), 1);
    const restored = await openManagedSession(options);
    sessions.push(restored);
    await enableManagedSessionDiagnostics(restored);
    await new ManagedHookActivationController(restored).runTurn(
      'next',
      async (scope) => {
        const complete = await scope.beginMainAttempt('main');
        const observation = startModelInvocationObservation({
          sessionId: options.sessionId,
          executionId: randomUUID(),
          model: 'main',
          startedAt: Date.now(),
          retryAttempt: 1,
        });
        observation!.finish('success');
        await complete(true, []);
      },
    );
    const latest = restored.authority.lastEventOfKind('model.attempt')!;
    const saved = JSON.parse(
      (
        await restored.resources.read(latest.payload['usageRef'] as never)
      ).toString(),
    );
    expect(saved.statistics.coverage.gaps).toContain('unclosed_model_attempt');
    expect(saved.statistics.totals.requests.success).toBe(1);
  });

  // 【補足】試行途中で中断されたターンを、再オープン後に turn_result（cancelled / interrupted）レコードで決着させるとき、
  // その turn.settled の使用量リソースに前のターン（warmup）の予算を持ち込まない（budget が null）ことと、
  // 未完了試行のギャップが記録されることを検証する。
  it('settles an interrupted cold-restored turn without carrying the prior turn budget', async () => {
    const { session, controller, options } = await fixture();
    await enableManagedSessionDiagnostics(session);
    await createManagedHarnessHandle(session).ensureRunnable();
    await controller.runTurn('warmup', async (scope) => {
      await scope.bindBudget(new TurnBudget(), 'warm up +5k');
      const complete = await scope.beginMainAttempt('main');
      await complete(true, []);
    });
    await controller.runTurn('interrupted', async (scope) => {
      await scope.bindBudget(new TurnBudget(), 'next +2k');
      await scope.beginMainAttempt('main');
    });
    await session.close();
    sessions.splice(sessions.indexOf(session), 1);
    const restored = await openManagedSession(options);
    sessions.push(restored);
    await enableManagedSessionDiagnostics(restored);
    await restored.sink.write({
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: options.sessionId,
      timestamp: new Date().toISOString(),
      type: 'system',
      subtype: 'turn_result',
      cwd: options.cwd,
      version: 'test',
      systemPayload: {
        promptId: 'interrupted',
        state: 'cancelled',
        stopReason: 'interrupted',
        endedAt: Date.now(),
      },
    });
    const terminal = restored.authority.lastEventOfKind('turn.settled')!;
    expect(terminal.payload['turnId']).toBe('interrupted');
    const saved = JSON.parse(
      (
        await restored.resources.read(terminal.payload['usageRef'] as never)
      ).toString(),
    );
    expect(saved.budget).toBeNull();
    expect(saved.statistics.coverage.gaps).toContain('unclosed_model_attempt');
  });

  // 【補足】最終的なアシスタント応答（思考パート・大きなテキスト・画像を含む）を、モデル試行の出力確定と同じ
  // トランザクション（model.attempt + message.committed の 2 イベント）でコミットすることを検証する。
  // - アクティベーション更新（renewActivation）と並行に完了しても、更新が先にコミットされ、その後に出力が続く
  // - 同じ内容での再完了は何もしない（committedSequence 不変）。使用量やパートが違えば 'replay differs' で拒否
  // - 成功後の失敗完了（complete(false)）は 'Only successful' で拒否
  // - 本文は 64 KiB を超えるので managed-message-chunks（分割保存）になる
  // - 実際のトランスクリプト JSONL を読み、イベントの並び順（renew → attempt → message → コミットマーカー）を確認する
  it('commits complete final Parts with its output marker after renewal and refuses changed replay', async () => {
    const { session, controller, options } = await fixture();
    await createManagedHarnessHandle(session).ensureRunnable();
    const turnId = `wake-recovery:${'b'.repeat(64)}`;
    const recoveryRef = await session.resources.publish(
      'hosted-model-request',
      Buffer.from('{}'),
    );
    const record = {
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: options.sessionId,
      timestamp: new Date().toISOString(),
      type: 'assistant' as const,
      cwd: options.cwd,
      version: 'test',
      daemonPromptId: turnId,
      model: 'main',
      message: {
        role: 'model' as const,
        parts: [
          {
            text: 'private thought',
            thought: true,
            thoughtSignature: 'original-signature',
          },
          { text: '原始输出'.repeat(20_000) },
          { inlineData: { mimeType: 'image/png', data: 'AQID' } },
        ],
      },
    };
    await controller.runTurn(turnId, async (scope) => {
      await scope.bindBudget(new TurnBudget(), 'original');
      const complete = await scope.beginMainAttempt('main', recoveryRef);
      await Promise.all([
        session.authority.renewActivation({ leaseDurationMs: 60_000 }),
        complete(true, [{ candidatesTokenCount: 30 }], record),
      ]);
      const after = session.authority.committedSequence;
      await complete(true, [{ candidatesTokenCount: 30 }], record);
      expect(session.authority.committedSequence).toBe(after);
      await expect(
        complete(true, [{ candidatesTokenCount: 31 }], record),
      ).rejects.toThrow('replay differs');
      await expect(
        complete(true, [{ candidatesTokenCount: 30 }], {
          ...record,
          message: {
            ...record.message,
            parts: [{ text: 'changed thought', thought: true }],
          },
        }),
      ).rejects.toThrow('replay differs');
      await expect(complete(false, [], record)).rejects.toThrow(
        'Only successful',
      );
    });
    expect(await session.sink.project()).toEqual([record]);
    const rows = (await fs.readFile(options.transcriptPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const output = session.authority.lastEventOfKind('model.attempt')!;
    expect(output.eventId).toMatch(/^wake-recovery:b{42}:sha256:[0-9a-f]{64}$/);
    const markerIndex = rows.findIndex(
      (row) => row.managedSession?.commandId === output.eventId,
    );
    const marker = rows[markerIndex].managedSession;
    const attempt = rows[markerIndex - 2].managedSession;
    const message = rows[markerIndex - 1].managedSession;
    expect(marker.eventCount).toBe(2);
    expect(attempt.kind).toBe('model.attempt');
    expect(attempt.payload.recoveryRef).toEqual(recoveryRef);
    expect(message.kind).toBe('message.committed');
    expect(message.sequence).toBe(attempt.sequence + 1);
    expect(message.payload.modelAttemptId).toBe(attempt.payload.attemptId);
    expect(message.payload.contentRef.kind).toBe('managed-message-chunks');
    expect(rows[markerIndex - 3].managedSession.operation).toBe(
      'renewActivation',
    );
  });

  // 【補足】ターン予算とモデル使用量が、コールドリストア後のライフサイクル Hook（ターン外の Hook 操作）にも引き継がれることを検証する。
  // - ターン開始前に 100 トークン消費 → 予算 5k、開始時点 100 で束縛。同じターン内で別プロンプトで再束縛しても元の予算のまま
  // - 再オープン後の Hook 操作で束縛した予算は元のターンと同じで、合計出力トークン 150（100+20+30）が復元される
  // - Hook 操作中はメインのモデルループを実行できない（'cannot run the main model loop'）
  // - Hook 評価の 10 トークンを含め、ターン開始からの消費は 60 になる
  it('shares the original turn budget and all model usage with lifecycle Hooks after cold restore', async () => {
    const { session, controller, options } = await fixture();
    await createManagedHarnessHandle(session).ensureRunnable();
    const charge = (model: string, tokens: number) =>
      uiTelemetryService.addEvent(
        {
          ...new ApiResponseEvent('r1', model, 1, 'turn-1', undefined, {
            candidatesTokenCount: tokens,
            totalTokenCount: tokens,
          }),
          'event.name': EVENT_API_RESPONSE,
        } as UiEvent,
        options.sessionId,
      );
    charge('main', 100);
    const budget = new TurnBudget();
    await controller.runTurn('turn-1', async (scope) => {
      await scope.bindBudget(budget, 'finish this +5k');
      await scope.evaluate(
        { ...evaluation, originTurnId: 'turn-1' },
        async (usage) => {
          charge('hook', 20);
          usage({ model: 'hook', usage: { candidatesTokenCount: 20 } });
          return result;
        },
      );
      const complete = await scope.beginMainAttempt('main');
      expect(
        session.authority.lastEventOfKind('model.attempt')?.payload,
      ).toMatchObject({ attemptId: complete.attemptId, state: 'started' });
      charge('main', 30);
      await complete(true, [{ candidatesTokenCount: 30 }]);
      const replacement = new TurnBudget();
      await scope.bindBudget(replacement, 'rewritten prompt +10k');
      expect(replacement.current(options.sessionId)).toEqual(
        budget.current(options.sessionId),
      );
    });
    expect(budget.current(options.sessionId)).toMatchObject({
      budget: 5_000,
      outputTokensAtTurnStart: 100,
    });
    await session.close();
    sessions.splice(sessions.indexOf(session), 1);
    uiTelemetryService.resetSession(options.sessionId);
    const restored = await openManagedSession(options);
    sessions.push(restored);
    const lifecycleBudget = new TurnBudget();
    await new ManagedHookActivationController(restored).runHookOperation(
      { ...operation, operationId: 'lifecycle' },
      async (scope) => {
        await scope.bindBudget(lifecycleBudget);
        expect(lifecycleBudget.current(options.sessionId)).toEqual(
          budget.current(options.sessionId),
        );
        expect(uiTelemetryService.getTotalOutputTokens(options.sessionId)).toBe(
          150,
        );
        await expect(scope.beginMainAttempt('main')).rejects.toThrow(
          'cannot run the main model loop',
        );
        await scope.evaluate(
          { ...evaluation, operationId: 'lifecycle' },
          async (usage) => {
            charge('hook', 10);
            usage({ model: 'hook', usage: { candidatesTokenCount: 10 } });
            return result;
          },
        );
      },
    );
    expect(
      uiTelemetryService.getTotalOutputTokens(options.sessionId) -
        lifecycleBudget.current(options.sessionId)!.outputTokensAtTurnStart,
    ).toBe(60);
    const event = restored.authority.lastEventOfKind('model.attempt')!;
    const saved = JSON.parse(
      (
        await restored.resources.read(event.payload['usageRef'] as never)
      ).toString(),
    );
    expect(saved).toMatchObject({
      operationId: 'lifecycle',
      originTurnId: null,
      budget: { budget: 5_000 },
      attempts: [{ model: 'hook', usage: { candidatesTokenCount: 10 } }],
    });
  });

  // 【補足】Hook 操作のアクティベーションのライフサイクルを検証する:
  // - 開始時にエポック（epoch: アクティベーションの世代番号）が +1 され、主体（subject）が hook_operation になる。更新しても主体は保たれる
  // - 終了時に元のアクティベーションが復元され（エポック +2、ID は managedHookRestoreActivationId で導出）、
  //   終了後のスコープ（expired）での評価は拒否される
  // - Hook 操作はターンではないので turn.settled や checkpoint.committed を書かず、
  //   Harness の実行許可状態は 'initial' のまま（再オープン後も同じ）
  it('owns a new epoch, preserves its subject on renewal and survives cold restore without a turn', async () => {
    const { session, controller, options } = await fixture();
    const initialEpoch = session.activation.epoch;
    const replaced = session.activation.activationId;
    let expired: ManagedHookModelScope | undefined;
    await controller.runHookOperation(operation, async (scope) => {
      expired = scope;
      expect(session.activation.epoch).toBe(initialEpoch + 1);
      expect(session.authority.currentActivationSubject).toEqual({
        type: 'hook_operation',
        operationId: operation.operationId,
        occurrenceId: operation.occurrenceId,
      });
      await session.authority.renewActivation({ leaseDurationMs: 60_000 });
      expect(session.authority.currentActivationSubject?.type).toBe(
        'hook_operation',
      );
      await expect(
        scope.evaluate(evaluation, async (usage) => {
          usage({ totalTokenCount: 7 });
          return result;
        }),
      ).resolves.toEqual(result);
    });
    expect(session.activation.epoch).toBe(initialEpoch + 2);
    expect(session.activation.activationId).toBe(
      managedHookRestoreActivationId(replaced),
    );
    expect(() => expired!.evaluate(evaluation, async () => result)).toThrow(
      'active Session model slot',
    );
    const events = session.authority.eventsInSequenceRange(
      1,
      session.authority.committedSequence,
    );
    const attempts = events.filter((event) => event.kind === 'model.attempt');
    expect(attempts.map((event) => event.payload['state'])).toEqual([
      'started',
      'output_committed',
    ]);
    expect(
      events.some(
        (event) =>
          event.kind === 'turn.settled' ||
          event.kind === 'checkpoint.committed',
      ),
    ).toBe(false);
    const usage = JSON.parse(
      (
        await session.resources.read(attempts[1].payload['usageRef'] as never)
      ).toString(),
    );
    expect(usage).toMatchObject({
      ...evaluation,
      attempts: [{ totalTokenCount: 7 }],
    });
    expect(await session.authority.harnessRunAuthorization()).toEqual({
      status: 'initial',
    });
    await session.close();
    sessions.splice(sessions.indexOf(session), 1);
    const restored = await openManagedSession(options);
    sessions.push(restored);
    expect(await restored.authority.harnessRunAuthorization()).toEqual({
      status: 'initial',
    });
  });

  // 【補足】旧形式（legacy）の Hook 使用量ペイロードはスキーマが固定（closed）されているため、新しく追加された
  // 失敗時レイテンシなどの項目を混ぜず、api には totalRequests / totalErrors / totalLatencyMs だけが入ることを検証する。
  it('keeps new failure latency out of the closed legacy usage payload', async () => {
    const { session, controller, options } = await fixture();
    uiTelemetryService.addEvent(
      {
        'event.name': EVENT_API_ERROR,
        model: evaluation.model,
        duration_ms: 75,
        error_message: 'mock_failed',
      } as ApiErrorEvent & { 'event.name': typeof EVENT_API_ERROR },
      options.sessionId,
    );

    await controller.runHookOperation(operation, async (scope) => {
      await scope.evaluate(evaluation, async (usage) => {
        usage({ totalTokenCount: 7 });
        return result;
      });
    });

    const attempts = session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter((event) => event.kind === 'model.attempt');
    const usage = JSON.parse(
      (
        await session.resources.read(
          attempts.at(-1)!.payload['usageRef'] as never,
        )
      ).toString(),
    );
    expect(usage.models[evaluation.model].api).toEqual({
      totalRequests: 1,
      totalErrors: 1,
      totalLatencyMs: 75,
    });
    expect(usage.models[evaluation.model].bySource.main.api).toEqual({
      totalRequests: 1,
      totalErrors: 1,
      totalLatencyMs: 75,
    });
  });

  // 【補足】モデルスロットはコントローラーのインスタンス単位ではなくセッション（authority）単位で共有され、
  // ターン実行中は別インスタンスからの Hook 操作・ターンも 'slot is busy' で拒否されることを検証する。
  it('shares the Session slot with turns and other controller instances', async () => {
    const { session, controller } = await fixture();
    const other = new ManagedHookActivationController(session);
    await controller.runTurn('turn-1', async () => {
      await expect(
        other.runHookOperation(operation, async () => undefined),
      ).rejects.toThrow('slot is busy');
      await expect(
        other.runTurn('turn-2', async () => undefined),
      ).rejects.toThrow('slot is busy');
    });
    await other.runHookOperation(operation, async () => undefined);
  });

  // 【補足】Hook 用アクティベーションのインストールに失敗した場合でも、評価関数は呼ばれず、
  // 元のアクティベーションが（復元用 ID で）active な状態に戻り、その後のターンや Hook 操作が正常に動くことを検証する。
  it('restores a turn activation when installing a Hook activation fails', async () => {
    const { session, controller } = await fixture();
    const replaced = session.activation.activationId;
    const failure = new Error('install resource failed');
    vi.spyOn(session.authority, 'installActivation').mockRejectedValueOnce(
      failure,
    );
    const evaluate = vi.fn();

    await expect(controller.runHookOperation(operation, evaluate)).rejects.toBe(
      failure,
    );

    expect(evaluate).not.toHaveBeenCalled();
    expect(session.authority.currentActivation).toMatchObject({
      ...session.activation,
      phase: 'active',
    });
    expect(session.authority.currentActivationSubject?.type).not.toBe(
      'hook_operation',
    );
    expect(session.activation.activationId).toBe(
      managedHookRestoreActivationId(replaced),
    );
    await expect(
      controller.runTurn('next-turn', async () => 'accepted'),
    ).resolves.toBe('accepted');
    await expect(
      controller.runHookOperation(operation, async () => 'retry'),
    ).resolves.toBe('retry');
  });

  it('derives a stable restore activation ID', () => {
    // A later build must still recognize the restores an earlier one recorded.
    // 後のビルドでも、以前のビルドが記録した復元を認識できなければならない。
    // 【補足】そのため導出結果を固定値で検証し、UUID v5 形式であることも確認する。
    const id = managedHookRestoreActivationId(
      '00000000-0000-4000-8000-000000000000',
    );
    expect(id).toBe('f31ba97f-91c5-5815-83c9-3da5e9cec2bc');
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  // 【補足】ターン内の Prompt Hook 評価が直列化される（1 つ目が終わるまで 2 つ目が始まらない）こと、
  // ターン内の評価ではアクティベーションやチェックポイントを変更しないことを検証する。
  // finish 関数を外に取り出した Promise で 1 つ目の完了タイミングを手動制御している。
  it('serializes prompt Hooks inside a turn and preserves the checkpoint', async () => {
    const { session, controller } = await fixture();
    await createManagedHarnessHandle(session).ensureRunnable();
    const checkpoint = session.authority.latestCheckpoint;
    const activation = session.activation;
    let finish!: () => void;
    const firstFinished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const second = vi.fn(async () => result);
    await controller.runTurn('turn-1', async (scope) => {
      const first = scope.evaluate(
        { ...evaluation, originTurnId: 'turn-1' },
        async () => {
          await firstFinished;
          return result;
        },
      );
      const next = scope.evaluate(
        { ...evaluation, operationId: 'operation-2', originTurnId: 'turn-1' },
        second,
      );
      expect(second).not.toHaveBeenCalled();
      finish();
      await Promise.all([first, next]);
    });
    expect(second).toHaveBeenCalledOnce();
    expect(session.activation).toEqual(activation);
    expect(session.authority.latestCheckpoint).toEqual(checkpoint);
    expect(
      session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'model.attempt')
        .map((event) => event.payload['state']),
    ).toEqual(['started', 'output_committed', 'started', 'output_committed']);
  });

  // 【補足】Harness が復旧待ちのフェーズ（before_model / turn_settled 以外）にあるとき、
  // Hook 操作が割り込んで復旧を迂回しないよう 'pending Harness recovery' で拒否し、
  // 評価関数を呼ばずエポックも変えないことを検証する。harnessRunAuthorization をモックしてフェーズを注入する。
  it.each([
    'await_runtime',
    'await_action',
    'results_ready',
    'model_output_committed',
  ])('does not bypass %s recovery', async (phase) => {
    const { session, controller } = await fixture();
    const evaluate = vi.fn();
    const epoch = session.activation.epoch;
    vi.spyOn(session.authority, 'harnessRunAuthorization').mockResolvedValue({
      status: 'runnable',
      checkpoint: { continuation: { phase } },
    } as never);
    await expect(
      controller.runHookOperation(operation, evaluate),
    ).rejects.toThrow('pending Harness recovery');
    expect(evaluate).not.toHaveBeenCalled();
    expect(session.activation.epoch).toBe(epoch);
  });

  // 【補足】評価の失敗と不正な評価要求の扱いを検証する:
  // - 別のターン由来（originTurnId 不一致）の評価は 'does not belong' で拒否
  // - プロバイダー失敗時は試行を abandoned として記録して例外を伝える
  // - 同じ操作の再評価は 'already exists' で拒否（再送で二重にモデルを呼ばない）
  it('records failed evaluation as abandoned and refuses replay or cross-origin evaluation', async () => {
    const { session, controller } = await fixture();
    await controller.runHookOperation(operation, async (scope) => {
      await expect(
        scope.evaluate(
          { ...evaluation, originTurnId: 'other-turn' },
          async () => result,
        ),
      ).rejects.toThrow('does not belong');
      await expect(
        scope.evaluate(evaluation, async () => {
          throw new Error('provider failed');
        }),
      ).rejects.toThrow('provider failed');
      await expect(
        scope.evaluate(evaluation, async () => result),
      ).rejects.toThrow('already exists');
    });
    expect(
      session.authority.lastEventOfKind('model.attempt')?.payload['state'],
    ).toBe('abandoned');
    expect(await session.authority.harnessRunAuthorization()).toEqual({
      status: 'initial',
    });
  });
});
