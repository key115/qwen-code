/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サブエージェント関連の実行経路が、実際の HTTP 通信まで含めて
// 「正しいモデル」を選んでリクエストを送るかを確かめる結合テスト（integration test）。
// テスト内でローカル HTTP サーバー（OpenAI 互換の Chat Completions API を SSE ストリーミングで返す偽サーバー）を立て、
// カスタムプロバイダー設定（fixture: main / child の 2 モデル、サブエージェント用ルーティングは child）をそこへ向ける。
// 対象の入口は 3 種類:
//   - agents/run-subagent.ts の runSubagent()（通常のサブエージェント）
//   - core/forkedAgent.ts の runForkedAgent()（親の文脈を引き継ぐ fork）
//   - core/side-question.ts の runSideQuestion()（本筋と別の単発質問）
// 単体テスト（run-agent.test.ts）ではモックで済ませているモデル選択（ModelProviderManager.select）を、本物の実装で通す点が違い。
import { SettingsService } from '@qwen-code/resource';
import { createCustomModelProviders } from '../provider/impl/customModelProviderFactory.js';
import { ModelTransportManager } from '../provider/transport/modelTransportManager.js';
import { ChatCompletionsTransport } from '../provider/transport/impl/chatCompletionsTransport.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Config } from '../config/config.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import { createEmptyLoadedSettings } from '../test-utils/config.js';
import { systemPromptFromText } from '../prompts/system-prompt.js';
import { runForkedAgent } from '../core/forkedAgent.js';
import { runSideQuestion } from '../core/side-question.js';
import { runSubagent } from './run-subagent.js';
import { SubagentForkContext } from './subagent-fork-context.js';
import type { ToolRegistry } from '../tools/tool-registry.js';

import { TaskRegistry } from '../tasks/task-registry.js';
import { createAttachmentContext } from '../attachments/get-attachments.js';

// Exercise actual Agent, fork and side-question query/HTTP/SSE paths. Only the remote account
// permission service is a fixture; this never bypasses a production gate.
//
// 日本語
// 実際の Agent・fork・side-question の各クエリ／HTTP／SSE 経路を動かして検証する。
// 偽物（fixture）なのはリモートのアカウント権限サービスだけで、本番のチェック（ゲート）を迂回することはない。
// 【補足】ここでの「権限サービスの偽物」は、config.setModelPolicyCallbacks() に渡す host（常に undefined＝制限なしを返す）を指すと思われる【推測】。
describe('Subagent Provider bridge with a direct custom HTTP endpoint', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】entry（入口）ごとに、偽サーバーへ届くリクエストの model が requestedModel と一致することを検証する:
  //   - agent / main・child: runSubagent() に model を明示。main なら上書き無し、child なら overrideSelection で child を選ぶ
  //   - fork-default: モデル指定なし → 親のメインモデル main を使う
  //   - fork-explicit: model: 'fixture/child' を明示 → child
  //   - fork-parent: 親のモデル選択（parentSelection）を渡す → main
  //   - fork-registered: タスクレジストリに resolvedModel='fixture/child' で登録済みの fork → child
  //   - fork-registered-parent: 登録済みでも parentSelection を渡せばそちらが優先 → main
  //   - side-fresh: runSideQuestion() → メインモデル main
  // どの経路でもモデル選択（select）は 1 回だけ、メインモデル設定（fixture/main）は書き換わらないことも確認する。
  // サブエージェントのモデル選択が親のメインモデルを書き換えてしまうと、以降の親の会話が別モデルで動いてしまうため重要。
  it.each([
    { entry: 'agent', requestedModel: 'main' },
    { entry: 'agent', requestedModel: 'child' },
    { entry: 'fork-default', requestedModel: 'main' },
    { entry: 'fork-explicit', requestedModel: 'child' },
    { entry: 'fork-parent', requestedModel: 'main' },
    { entry: 'fork-registered', requestedModel: 'child' },
    { entry: 'fork-registered-parent', requestedModel: 'main' },
    { entry: 'side-fresh', requestedModel: 'main' },
  ])(
    'selects $requestedModel through the real $entry/query/HTTP chain',
    async ({ entry, requestedModel }) => {
      // 【補足】偽の OpenAI 互換サーバー。受け取ったリクエストの model と messages の role 列を calls に記録し、
      // SSE（Server-Sent Events。`data: ...\n\n` 形式でチャンクを順に送る）で
      //   1. 本文 'DIRECT_TASK_OK' を含むチャンク → 2. finish_reason='stop' と usage のチャンク → 3. [DONE]
      // を返す。ポート 0 で listen して OS に空きポートを割り当てさせる。
      const calls: Array<{ model: string; roles: string[] }> = [];
      const server = createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw);
        calls.push({
          model: body.model,
          roles: body.messages.map((m: { role: string }) => m.role),
        });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const frame = (delta: object, finish_reason: string | null) => ({
          id: 'direct-task-response',
          object: 'chat.completion.chunk',
          created: 1,
          model: body.model,
          choices: [{ index: 0, delta, finish_reason }],
        });
        res.write(
          `data: ${JSON.stringify(frame({ role: 'assistant', content: 'DIRECT_TASK_OK' }, null))}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ ...frame({}, 'stop'), usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } })}\n\n`,
        );
        res.end('data: [DONE]\n\n');
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      // 【補足】カスタムプロバイダー 'fixture' の設定。baseUrl を偽サーバーに向け、モデルは main/child の 2 つ。
      // routing.subagent: 'child' は「サブエージェント用途の既定は child」というルーティング設定。
      const settingsService = new SettingsService();
      const transports = new ModelTransportManager([
        new ChatCompletionsTransport(),
      ]);
      const providers = {
        fixture: {
          apiKey: 'fixture-key',
          baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
          model: 'main',
          models: [{ model: 'main' }, { model: 'child' }],
          routing: { subagent: 'child' },
        },
      };
      const runtimeProviders = createCustomModelProviders(
        providers,
        transports,
        settingsService,
        'user',
      );
      for (const provider of runtimeProviders) await provider.start();
      // 【補足】本物の Config を生成する。永続化なし・リトライなし（maxAttempts: 1）にし、
      // modelProviderFactory で上で作ったプロバイダーを使わせる。
      const config = new Config({
        loadedSettings: createEmptyLoadedSettings(),
        settingsService,
        sessionId: 'direct-subagent-session',
        targetDir: '.',
        cwd: '.',
        debugMode: false,
        model: 'fixture/main',
        sessionPersistence: false,
        maxAttempts: 1,
        modelProviderFactory: () => runtimeProviders,
      });
      const manager = config.getModelProviderManager();
      try {
        manager.setMainModel((await manager.getModel('fixture/main'))!, false);
        const parentSelection = await manager.select({ purpose: 'main' });
        // 【補足】select は本物の処理を動かしたまま呼び出しを記録する spy（Mockito の spy と同様）。
        // host はモデル利用ポリシーの問い合わせ先（外部の権限サービスの代わり）で、常に「制限なし」を返す。
        const select = vi.spyOn(manager, 'select');
        const host = vi.fn<NonNullable<Config['getModelPolicy']>>(
          async () => undefined,
        );
        config.setModelPolicyCallbacks(host);
        const registeredFork = entry.startsWith('fork-registered');
        const completion = vi.fn();
        // 【補足】fork-registered 系では、事前にタスクレジストリへ fork を登録し、そのモデル（fixture/child）が使われるかを見る。
        if (registeredFork) {
          config.taskRegistry = new TaskRegistry();
          config.taskRegistry.register({
            id: 'a-direct-fork',
            agentId: 'direct-fork',
            agentName: 'fork',
            agentType: 'fork',
            resolvedModel: 'fixture/child',
            type: 'local_agent',
            status: 'running',
            description: 'Fork',
            startTime: 0,
            notified: false,
            executionId: 1,
            completionBehavior: 'silent',
            prompt: 'Inspect',
            isBackgrounded: false,
            taskId: 'fork-task',
          });
        }
        // 【補足】agent 以外（fork 系と side-fresh）はここで実行して検証し、return する。
        // ポリシー問い合わせ host は side-fresh でだけ 1 回呼ばれ、fork 系では呼ばれない（【推測】fork はポリシー確認を親側で済ませた前提で動くため）。
        // 登録済み fork では overrideSelection を使わず、完了コールバック onCompleted に実際に使ったモデルが報告される。
        if (entry !== 'agent') {
          const result =
            entry === 'side-fresh'
              ? await runSideQuestion({
                  config,
                  sessionId: config.getSessionId(),
                  question: 'Return DIRECT_TASK_OK',
                  systemPrompt: systemPromptFromText('Return the marker.'),
                })
              : await runForkedAgent({
                  config,
                  sessionId: config.getSessionId(),
                  prompt: 'Return DIRECT_TASK_OK',
                  promptId: 'direct-fork',
                  forkLabel: 'fixture',
                  systemPrompt: systemPromptFromText('Return the marker.'),
                  ...(entry === 'fork-explicit'
                    ? { model: 'fixture/child' }
                    : {}),
                  ...(entry === 'fork-parent' ||
                  entry === 'fork-registered-parent'
                    ? { parentSelection }
                    : {}),
                  ...(registeredFork
                    ? {
                        agentType: 'fork',
                        attachmentCtx: createAttachmentContext(
                          process.cwd(),
                          'direct-fork',
                          { config, isMainAgent: false },
                        ),
                        toolRegistry: {
                          getSchema: () => [],
                        } as unknown as ToolRegistry,
                        onCompleted: completion,
                      }
                    : {}),
                });
          expect(result.textContent).toBe('DIRECT_TASK_OK');
          expect(calls.map((call) => call.model)).toEqual([requestedModel]);
          expect(select).toHaveBeenCalledOnce();
          expect(host).toHaveBeenCalledTimes(entry === 'side-fresh' ? 1 : 0);
          expect(manager.getMainModelKey()).toBe('fixture/main');
          if (registeredFork) {
            expect(select.mock.calls[0][0].overrideSelection).toBeUndefined();
            expect(completion).toHaveBeenCalledWith(
              expect.objectContaining({ model: `fixture/${requestedModel}` }),
            );
          }
          return;
        }

        // 【補足】ここから通常サブエージェント（entry='agent'）の検証。
        // 送信メッセージは system + user の 2 件、モデル選択は purpose: 'task' かつ parentSelection 付きで 1 回。
        // child の場合は overrideSelection（推論強度 effort: 'none' の設定付き）で選ばれ、
        // ポリシー問い合わせ host の第 6 引数（host.mock.calls[0][5]）に解決済みモデルが渡ることを確認する。
        const result = await runSubagent({
          definition: {
            kind: 'local',
            name: 'direct-probe',
            description: 'Direct fixture',
            modelConfig: { model: 'inherit' },
            promptConfig: { systemPrompt: 'Return the marker.' },
            inputConfig: { inputSchema: { type: 'object', properties: {} } },
            runConfig: { maxTimeMinutes: 1 },
          },
          context: { config } as AgentLoopContext,
          agentId: 'direct-probe-id',
          promptId: 'direct-probe-prompt',
          prompt: 'Return DIRECT_TASK_OK',
          parentSelection,
          model: `fixture/${requestedModel}`,
          systemPrompt: systemPromptFromText('Return the marker.'),
          sessionId: config.getSessionId(),
          toolRegistry: {
            getSchema: () => [],
            executeTool: vi.fn(),
          } as unknown as ToolRegistry,
          forkContext: new SubagentForkContext(),
          disableCompression: true,
          maxTurns: 1,
        });
        expect(result.textContent).toBe('DIRECT_TASK_OK');
        expect(result.terminal?.reason).toBe('end_turn');
        expect(calls).toEqual([
          { model: requestedModel, roles: ['system', 'user'] },
        ]);
        expect(select).toHaveBeenCalledOnce();
        expect(select.mock.calls[0][0]).toMatchObject({
          purpose: 'task',
          parentSelection,
        });
        if (requestedModel === 'main') {
          expect(select.mock.calls[0][0].overrideSelection).toBeUndefined();
        } else {
          expect(select.mock.calls[0][0].overrideSelection).toMatchObject({
            key: 'fixture/child',
            config: { reasoning: { effort: 'none' } },
          });
        }
        expect(host).toHaveBeenCalledOnce();
        expect(host.mock.calls[0][5]).toMatchObject({
          resolvedModel: `fixture/${requestedModel}`,
        });
        expect(manager.getMainModelKey()).toBe('fixture/main');
      } finally {
        // 【補足】成否にかかわらず Config・プロバイダー・偽サーバーを確実に停止する（ポートやタイマーを残すと後続テストに影響する）。
        await config.dispose();
        for (const provider of runtimeProviders) await provider.stop();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    },
  );
});
