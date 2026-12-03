/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サブエージェントの「モデル選択・推論努力度（reasoning effort）・サンプリング設定」が、
// 実際の呼び出し経路を通して LLM への HTTP リクエストまで正しく届くかを確かめる結合テスト（integration test）。
// 偽物なのはリモートのモデルサーバー（test-utils/provider-http-fixture.ts がローカル HTTP サーバーを立てる）だけで、
// モデル選択・クエリ実行・ツール・プロトコル変換はすべて本番実装が動く。
// サブエージェントを起動する 3 つの入口それぞれで検証する:
//   - 'agent'    : runLocalAgentInvocation()（Agent ツールから直接起動する経路）
//   - 'skill'    : executeForkedSkillDirect()（context: 'fork' のスキルを別エージェントで実行する経路）
//   - 'workflow' : invokeWorkflowAgent()（ワークフローから子エージェントを呼ぶ経路）
// '-temporary' 付きは、登録済みエージェント定義（reviewer）を使わない一時エージェントのケース、
// 'workflow-env' は環境変数 ENV_SUBAGENT_MODEL でサブエージェントのモデルを指定したケース。
import { expect, it, vi } from 'vitest';
import { createProviderHttpFixture } from '../test-utils/provider-http-fixture.js';
import { setTestSessionPermission } from '../test-utils/config.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { ReadFileTool } from '../tools/read-file.js';
import { SkillManager } from '../skills/skillManager.js';
import { PermissionManager } from '../permissions/manager/permission-manager.js';
import { executeForkedSkillDirect } from '../tools/activate-skill.js';
import { invokeWorkflowAgent } from '../workflows/workflow-agent-adapter.js';
import { ENV_SUBAGENT_MODEL } from '../config/brand.js';
import { AgentRegistry } from './registry/agentRegistry.js';
import { runLocalAgentInvocation } from './local-agent-runner.js';
import { disposeSessionEventQueue } from './subagent-sdk-events.js';

it.each([
  'agent',
  'skill',
  'workflow',
  'workflow-env',
  'skill-temporary',
  'workflow-temporary',
] as const)(
  // 【補足】it.each(...)(名前, 本体, タイムアウト) の形。%s に各エントリ名が入る。
  // 実 HTTP 通信を伴うためタイムアウトを 30 秒に延ばしている（末尾の 30000）。
  'reads defaults and passes only runtime requirements through the real %s/HTTP chain',
  async (entry) => {
    // 【補足】準備: 偽モデルサーバー付きの Config を作り、エージェントレジストリ・ツールレジストリ（Read ツールのみ）・
    // スキルマネージャーを本物のインスタンスで差し込む。権限は 'Agent' ツールを許可したセッション権限を設定する。
    // fixture のモデルは fixture/model-a（メイン）・model-b・model-c の 3 つで、effort は low/high に対応。
    const fixture = await createProviderHttpFixture();
    const { config, manager, requests, dir } = fixture;
    const registry = new AgentRegistry(config);
    const tools = new ToolRegistry(config);
    tools.registerTool(new ReadFileTool(config));
    vi.spyOn(config, 'getAgentRegistry').mockReturnValue(registry);
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(tools);
    vi.spyOn(config, 'toolRegistry', 'get').mockReturnValue(tools);
    vi.spyOn(config, 'getSkillManager').mockReturnValue(new SkillManager());
    const permissionManager = new PermissionManager();
    permissionManager.initialize();
    setTestSessionPermission(
      config,
      permissionManager.createSessionPermissionManager({
        getSessionId: () => config.getSessionId(),
        getWorkingDir: () => dir,
        flagSettings: {
          initialMode: 'default',
          rules: { allow: { userSettings: ['Agent'] }, deny: {}, ask: {} },
          additionalDirectories: [],
        },
      }),
    );
    const temporary = entry.endsWith('-temporary');
    try {
      vi.stubEnv(ENV_SUBAGENT_MODEL, '');
      // 【補足】一時エージェント以外では、既定値として model-b・temperature 0.2・effort 'low' を持つ
      // エージェント定義 'reviewer' を SDK 経由で登録する（登録失敗が無いことも確認）。
      if (!temporary) {
        const result = await registry.registerSdkAgents([
          {
            kind: 'local',
            name: 'reviewer',
            description: 'Review',
            modelConfig: {
              model: 'fixture/model-b',
              generateContentConfig: { temperature: 0.2 },
            },
            effort: 'low',
            promptConfig: { systemPrompt: 'Reply with a marker.' },
            runConfig: { maxTurns: 1 },
          },
        ]);
        expect(result.failed).toEqual([]);
      }
      // 【補足】manager.select（モデル選択処理）をスパイし、どんな上書き指定（overrideSelection）で呼ばれたかを記録する。
      // invoke(override) はエントリに応じた入口でサブエージェントを 1 回実行するヘルパー。
      // override=true なら effort 'high' と（一時エージェント以外は）model-c を呼び出し時に明示指定する。
      const select = vi.spyOn(manager, 'select');
      const invoke = async (override: boolean) => {
        const effort = override ? ('high' as const) : undefined;
        const model = override && !temporary ? 'fixture/model-c' : undefined;
        if (entry.startsWith('skill')) {
          const text = await executeForkedSkillDirect(
            config,
            {
              name: 'selection-probe',
              description: 'Selection probe',
              location: `${dir}/SKILL.md`,
              skillRoot: dir,
              body: 'Reply with the marker.',
              context: 'fork',
              agent: temporary ? undefined : 'reviewer',
              model,
              effort,
            },
            undefined,
            new AbortController().signal,
          );
          expect(text).toBe('PROVIDER_HTTP_OK');
        } else if (entry.startsWith('workflow')) {
          const result = await invokeWorkflowAgent({
            config,
            ctx: {
              signal: new AbortController().signal,
              callId: 'workflow-probe',
              modelKey: 'fixture/model-b',
            },
            invocation: {
              index: 1,
              label: 'review',
              prompt: 'Reply with the marker.',
              agentType: temporary ? undefined : 'reviewer',
              model,
              effort,
            },
          });
          expect(result.content).toContain('PROVIDER_HTTP_OK');
        } else {
          await runLocalAgentInvocation({
            definition: registry.getDefinition('reviewer')!,
            context: config,
            agentArgs: { query: 'Reply with the marker.' },
            signal: new AbortController().signal,
            description: 'Review',
            registerTask: false,
            emitSdkSideEvents: false,
            modelOverride: model,
            querySelection: effort
              ? { config: { reasoning: { effort } } }
              : undefined,
          });
        }
      };
      // 【補足】1 回目: 呼び出し時の明示指定ありで実行。実際に使われるモデルの期待値は次のとおり:
      //   - workflow-env      : 環境変数 ENV_SUBAGENT_MODEL の model-a が明示指定 model-c より優先される
      //   - skill-temporary   : モデル指定なし・定義なしなので、メインモデル model-a を引き継ぐ
      //   - workflow-temporary: ワークフロー実行文脈の modelKey（model-b）を引き継ぐ
      //   - それ以外          : 明示指定の model-c
      // どの場合も effort は 'high' がリクエストの reasoning_effort まで届くこと、
      // またタスク登録しない設定なので taskRegistry が作られないことも確認する。
      if (entry === 'workflow-env')
        vi.stubEnv(ENV_SUBAGENT_MODEL, 'fixture/model-a');
      await invoke(true);
      const firstModel =
        entry === 'workflow-env' || entry === 'skill-temporary'
          ? 'model-a'
          : entry === 'workflow-temporary'
            ? 'model-b'
            : 'model-c';
      expect(requests[0]).toMatchObject({
        model: firstModel,
        reasoning_effort: 'high',
      });
      expect(select.mock.calls[0][0].overrideSelection).toEqual({
        key: `fixture/${firstModel}`,
        config: { reasoning: { effort: 'high' } },
      });
      expect(config.taskRegistry).toBeUndefined();
      if (temporary) return;

      // 【補足】2 回目（登録済み定義を使うケースのみ）: 明示指定なしで実行すると、エージェント定義の既定値
      // （model-b・effort 'low'・temperature 0.2）が使われること。上書き指定はモデルキーだけで、
      // サンプリング設定は定義から選択結果に反映されることを select の戻り値で確認する。
      vi.stubEnv(ENV_SUBAGENT_MODEL, '');
      await invoke(false);
      expect(requests[1]).toMatchObject({
        model: 'model-b',
        reasoning_effort: 'low',
      });
      expect(select.mock.calls[1][0].overrideSelection).toEqual({
        key: 'fixture/model-b',
      });
      await expect(select.mock.results[1].value).resolves.toMatchObject({
        config: { sampling: { temperature: 0.2 } },
      });

      // 【補足】3 回目: ホスト（SDK 利用側アプリ）がモデルポリシーのコールバックを設定している場合、
      // 呼び出し時の指定（model-c / high）よりホストの決定（model-a / low）が優先されること。
      // コールバックは 1 回だけ呼ばれ、メインモデルの設定は model-a のまま変わらないことも確認する。
      const host = vi.fn(async () => ({
        model: 'fixture/model-a',
        parameters: { reasoningEffort: 'low' as const },
      }));
      config.setModelPolicyCallbacks(host);
      await invoke(true);
      expect(requests[2]).toMatchObject({
        model: 'model-a',
        reasoning_effort: 'low',
      });
      expect(host).toHaveBeenCalledOnce();
      expect(manager.getMainModelKey()).toBe('fixture/model-a');
    } finally {
      // 【補足】セッションのイベントキュー・レジストリ・偽サーバーを必ず後始末する（失敗時もリソースを残さない）。
      disposeSessionEventQueue(config.getSessionId());
      registry.dispose();
      await fixture.dispose();
    }
  },
  30000,
);
