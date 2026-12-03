/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { createProviderHttpFixture } from '../test-utils/provider-http-fixture.js';
import { systemPromptFromText } from '../prompts/system-prompt.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import type { ToolRegistry } from '../tools/tool-registry.js';

import { runSubagent } from './run-subagent.js';
import { resolveAgentModel } from './run-agent.js';
import { SubagentForkContext } from './subagent-fork-context.js';
import {
  RESOLVED_AGENT_REASONING,
  type LocalAgentDefinition,
} from './types.js';

// 【補足】このファイルの役割: サブエージェント実行（run-subagent.ts の runSubagent()）で、
// 推論設定（reasoning effort = モデルの「どれだけ考えるか」の強さ、thinkingBudget = 思考トークン予算）が
// 実際の HTTP リクエストまで正しく届くかを確認する結合テスト（integration test）。
// test-utils/provider-http-fixture.ts の createProviderHttpFixture() はローカル HTTP サーバーだけを偽物にし、
// モデル選択・クエリ・プロトコル変換は本番実装で動く。サーバーが受け取った requests から
// model 名と reasoning_effort を取り出して期待値と比べる。
// フィクスチャには fixture/model-a（メイン）・model-b・model-c の 3 モデルが登録されている。

// 【補足】検証シナリオ一覧。各項目の意味:
//   - effort: 期待する reasoning_effort（undefined なら送られないこと）
//   - model: サブエージェント定義で指定するモデル（未指定なら 'inherit' = 親と同じモデル）
//   - noParent: 親の選択（parentSelection）が無い状態で起動する
//   - inherit: runSubagent の inheritParentReasoning（false で親の推論設定を継承しない）
//   - reasoning: 定義に解決済みの推論設定（RESOLVED_AGENT_REASONING）を付与する
//   - sameModelEffort: SDK がモデルを変えなかった（同一モデルのまま）ときの期待 effort
const scenarios = [
  { name: 'inherit parent effort', effort: 'high' },
  { name: 'independent model', model: 'fixture/model-b', effort: 'high' },
  { name: 'without parent snapshot', noParent: true },
  // The pre-refactor Custom selector still merges parent.config for the same
  // model. These opt-outs prevent carrying effort to a different SDK model;
  // they do not erase the same-model snapshot's effort.
  //
  // 日本語
  // リファクタリング前からある Custom セレクターは、同じモデルなら今も parent.config をマージする。
  // 以下のオプトアウト指定は、SDK が別モデルに切り替えたときに effort を持ち越さないためのもので、
  // 同一モデルのスナップショットが持つ effort を消すものではない。
  // 【補足】そのため下の 2 件は、モデル変更なしの場合は親の 'high' が残り（sameModelEffort）、
  // SDK がモデルを変えた場合は effort が送られない（effort 未指定 = undefined）ことを期待する。
  { name: 'disable parent reasoning', inherit: false, sameModelEffort: 'high' },
  {
    name: 'budget only',
    reasoning: { thinkingBudget: 1024 },
    sameModelEffort: 'high',
  },
  {
    name: 'explicit off',
    reasoning: { thinkingBudget: 0, reasoningEffort: 'none' as const },
    effort: 'none',
  },
];

// 【補足】各シナリオを「SDK のモデルポリシーがモデルを変更する / しない」の 2 通り（policy=true/false）に展開し、
// 計 12 ケースを実行する。$name / $policy はテスト名にパラメータ値を埋め込む vitest の記法。
it.each(
  scenarios.flatMap((scenario) =>
    [false, true].map((policy) => ({ ...scenario, policy })),
  ),
)(
  'E07: $name (SDK changes model=$policy) reaches HTTP with the expected reasoning',
  async (scenario) => {
    const fixture = await createProviderHttpFixture();
    const { config, manager, requests } = fixture;
    try {
      // 【補足】親（メインセッション）のモデル選択を、effort='high' の上書き付きで作る。
      // noParent のシナリオでは親の選択なしで起動する。
      const parentSelection = scenario.noParent
        ? undefined
        : await manager.select({
            purpose: 'main',
            overrideSelection: { config: { reasoning: { effort: 'high' } } },
          });
      // 【補足】SDK ホスト側のモデルポリシー（getModelPolicy コールバック）を模したモック。
      // policy=true なら model-c へ差し替えを指示し、false なら undefined を返して変更しない。
      // vi.fn<型> はジェネリクスでモック関数の型を本物のコールバック型に合わせている。
      const host = vi.fn<NonNullable<typeof config.getModelPolicy>>(async () =>
        scenario.policy ? { model: 'fixture/model-c' } : undefined,
      );
      config.setModelPolicyCallbacks(host);
      const definition: LocalAgentDefinition = {
        kind: 'local',
        name: 'reasoning-probe',
        description: 'Reasoning probe',
        modelConfig: { model: scenario.model ?? 'inherit' },
        promptConfig: { systemPrompt: 'Reply with the marker.' },
        inputConfig: { inputSchema: { type: 'object', properties: {} } },
        runConfig: { maxTimeMinutes: 1 },
        // 【補足】スプレッド構文 `...(条件 ? {…} : {})` で、reasoning 指定がある時だけプロパティを足す。
        // キーが Symbol（RESOLVED_AGENT_REASONING）なので計算プロパティ名 `[key]` で書いている。
        ...(scenario.reasoning
          ? { [RESOLVED_AGENT_REASONING]: scenario.reasoning }
          : {}),
      };
      const context = { config } as AgentLoopContext;
      // 【補足】run-agent.ts の resolveAgentModel() で定義の model（'inherit' など）を実際のモデルキーに解決する。
      // 本番の runAgent() と同じ手順を踏むことで、解決結果がポリシーに渡るところまで検証できる。
      const model = await resolveAgentModel(
        context,
        definition,
        undefined,
        parentSelection?.model.key,
      );
      const result = await runSubagent({
        definition,
        context,
        model,
        parentSelection,
        inheritParentReasoning: scenario.inherit,
        agentId: 'reasoning-probe',
        promptId: 'reasoning-prompt',
        prompt: 'Return the marker.',
        systemPrompt: systemPromptFromText('Reply with the marker.'),
        sessionId: config.getSessionId(),
        toolRegistry: {
          getSchema: () => [],
        } as unknown as ToolRegistry,
        forkContext: new SubagentForkContext(),
        disableCompression: true,
        maxTurns: 1,
      });
      // 【補足】検証内容:
      //   1. 1 ターンで正常終了し、偽サーバーの応答テキストが返ること
      //   2. HTTP に届いた [モデル名, reasoning_effort] が期待どおりであること
      //      （ポリシーで model-c に変わった場合は effort、変わらない場合は sameModelEffort を優先）
      //   3. ポリシーが 1 回だけ呼ばれ、6 番目の引数に解決済みモデルが渡ること
      //   4. サブエージェント実行がメインモデル（fixture/model-a）の設定を書き換えていないこと
      expect(result.terminal?.reason).toBe('end_turn');
      expect(result.textContent).toBe('PROVIDER_HTTP_OK');
      expect(requests.map((r) => [r.model, r.reasoning_effort])).toEqual([
        [
          scenario.policy
            ? 'model-c'
            : (scenario.model?.split('/')[1] ?? 'model-a'),
          scenario.policy
            ? scenario.effort
            : (scenario.sameModelEffort ?? scenario.effort),
        ],
      ]);
      expect(host).toHaveBeenCalledOnce();
      expect(host.mock.calls[0][5]).toMatchObject({ resolvedModel: model });
      expect(manager.getMainModelKey()).toBe('fixture/model-a');
    } finally {
      await fixture.dispose();
    }
  },
);
