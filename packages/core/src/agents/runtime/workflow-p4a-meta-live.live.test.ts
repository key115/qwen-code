/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * P4a real-LLM E2E — drives WorkflowOrchestrator with a dispatch that hits
 * qwen3-coder-plus via DashScope. Skipped by default; runs only when
 * `QWEN_CODE_RUN_LIVE_TESTS=1` and `DASHSCOPE_API_KEY` are set in the
 * environment.
 *
 * Verifies end-to-end:
 *  - extractAndStripMeta correctly parses `export const meta = {...}` from a
 *    script that ALSO contains real agent() calls (the meta strip does not
 *    confuse the brace walker when followed by an executable body)
 *  - the script body runs successfully after the meta block is stripped
 *    (agent() returns a real LLM response)
 *  - outcome.meta surfaces on the resolved WorkflowRunOutcome
 *  - WorkflowExecutionError.meta is carried through on a body-throw path
 *    (failure path of safeStringifyDisplayPayload in WorkflowTool)
 *  - a missing required field on the meta literal throws BEFORE any agent
 *    call (no LLM budget burnt on a malformed meta)
 *
 * Why this is in addition to the unit tests: the unit tests exercise
 * extractAndStripMeta and the orchestrator with a fake dispatch. This
 * test wires the same code through a real LLM call so we know the P3
 * dispatch surface and the P4a meta surface coexist without interference
 * in the live path.
 *
 * 日本語
 * P4a の実 LLM による E2E テストです。WorkflowOrchestrator から DashScope 経由で qwen3-coder-plus を呼び出します。既定ではスキップされ、環境変数 QWEN_CODE_RUN_LIVE_TESTS=1 と DASHSCOPE_API_KEY が設定されている場合だけ実行します。
 * 実際の agent() 呼び出しが続くスクリプトから、extractAndStripMeta が export const meta = {...} を正しく読み取ることを検証します。実行可能な本体が後に続いても、波括弧をたどる解析に影響しません。meta ブロックを除いた後も本体が正常に動作し、agent() が実際の LLM 応答を返します。成功時は WorkflowRunOutcome の outcome.meta に値が入り、本体が例外を投げた場合は WorkflowExecutionError.meta が引き継がれます。後者は WorkflowTool の safeStringifyDisplayPayload の失敗経路に当たります。meta リテラルの必須フィールドが欠けていれば、agent() を呼ぶ前に例外を投げ、無効な meta で LLM の予算を使いません。
 * 単体テストは、起動処理をモックして extractAndStripMeta とオーケストレーターを確認します。このテストは同じコードで実際の LLM を呼び出し、P3 の起動処理と P4a の meta 処理が、実通信の経路でも互いに影響せず動作することを確認します。
 */

import { describe, it, expect } from 'vitest';
import {
  WorkflowOrchestrator,
  WorkflowExecutionError,
  type WorkflowAgentDispatch,
} from './workflow-orchestrator.js';
import type { WorkflowAgentOpts } from './workflow-sandbox.js';

const apiKey = process.env['DASHSCOPE_API_KEY'];
const runLiveTests = process.env['QWEN_CODE_RUN_LIVE_TESTS'] === '1';
const baseUrl =
  process.env['DASHSCOPE_BASE_URL'] ||
  'https://dashscope.aliyuncs.com/compatible-mode/v1';
const MODEL = 'qwen3-coder-plus';

// Inferred return type is Promise<string> so callers can assign directly to
// `string`. `WorkflowAgentDispatch` widens the return to
// `string | object` (the schema-mode object shape), which is fine for
// orchestrator interop because string is a subtype — but `lastText: string`
// downstream would not accept the wider type.
//
// 日本語
// 戻り値の推論型は Promise<string> なので、待機後の値をそのまま
// string に代入できます。WorkflowAgentDispatch は戻り値を
// スキーマモードのオブジェクトを含む string | object に広げます。
// string はその部分型なのでオーケストレーターには渡せますが、
// 後段の lastText: string は広い型のままでは受け取れません。
const liveDispatch = async (
  prompt: string,
  _opts: WorkflowAgentOpts,
): Promise<string> => {
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        {
          role: 'system',
          content:
            'You are a workflow subagent. Return the final answer as plain text only — no preamble, no markdown, no quotes. Keep the answer terse (≤ 1 sentence).',
        },
        { role: 'user', content: prompt },
      ],
      temperature: 0,
      max_tokens: 80,
    }),
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`DashScope ${res.status}: ${txt.slice(0, 200)}`);
  }
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return (data.choices?.[0]?.message?.content ?? '').trim();
};

// Mirrors WorkflowTool.safeStringifyDisplayPayload — same conditional
// inclusion of `meta` only when set, same key ordering.
//
// 日本語
// WorkflowTool.safeStringifyDisplayPayload と同様に、
// 設定した場合にだけ meta を含め、キーの順序もそろえます。
function formatDisplay(outcome: {
  runId: string;
  meta?: unknown;
  phases: unknown;
  logs: unknown;
  result: unknown;
}): string {
  const payload: Record<string, unknown> = {
    runId: outcome.runId,
    ...(outcome.meta ? { meta: outcome.meta } : {}),
    phases: outcome.phases,
    logs: outcome.logs,
    result: outcome.result,
  };
  return JSON.stringify(payload, null, 2);
}

const describeOrSkip = runLiveTests && apiKey ? describe : describe.skip;

describeOrSkip('P4a real-LLM E2E (DashScope qwen3-coder-plus)', () => {
  it('A: meta declaration parsed + agent call returns real LLM text', async () => {
    let agentCalls = 0;
    let lastText = '';
    const tap: WorkflowAgentDispatch = async (prompt, opts) => {
      agentCalls++;
      lastText = await liveDispatch(prompt, opts);
      return lastText;
    };
    const orch = new WorkflowOrchestrator(tap);
    const outcome = await orch.run({
      args: undefined,
      script: `
          export const meta = {
            name: 'capitals',
            description: 'Look up capitals via a single agent call',
            whenToUse: 'demo only',
            phases: [{ title: 'Lookup', detail: 'one agent call' }],
          }
          phase('Lookup')
          const answer = await agent('What is the capital of France? Reply with the single city name only.')
          return { answer }
        `,
    });
    const display = formatDisplay(outcome);
    console.log('[A] display:', display);
    console.log('[A] llm text:', lastText);

    expect(outcome.meta).toEqual({
      name: 'capitals',
      description: 'Look up capitals via a single agent call',
      whenToUse: 'demo only',
      phases: [{ title: 'Lookup', detail: 'one agent call' }],
    });
    expect(display).toContain('"meta":');
    expect(display).toContain('"name": "capitals"');
    expect(display).toContain('"whenToUse": "demo only"');
    // Adversarial review (HIGH × 3 lenses): toEqual is structural and does
    // NOT check prototype identity. A regression that returns the vm-realm
    // `raw` value directly (skipping the host-realm copy at workflow-
    // sandbox.ts:283-294) would re-open the T1/T8/T14 realm escape via
    // `outcome.meta.constructor.constructor('return process')()`. Verify the
    // returned object AND its nested phases array AND phase entries are all
    // host-realm — the toEqual above doesn't catch any of these.
    //
    // 日本語
    // adversarial review では、重大度 HIGH の三つの観点から指摘されました。
    // toEqual は構造を比較するため、プロトタイプの同一性を検証しません。
    // 返されたオブジェクト、内部の phases 配列、配列内の各フェーズが
    // 全てホストのレルムに属することを確認します。上の toEqual ではこれらを検出できません。
    expect(Object.getPrototypeOf(outcome.meta)).toBe(Object.prototype);
    const metaPhases = (outcome.meta as { phases: object[] }).phases;
    expect(Object.getPrototypeOf(metaPhases)).toBe(Array.prototype);
    expect(Object.getPrototypeOf(metaPhases[0])).toBe(Object.prototype);
    expect(agentCalls).toBe(1);
    expect(lastText.toLowerCase()).toMatch(/paris/);
    expect((outcome.result as { answer: string }).answer.toLowerCase()).toMatch(
      /paris/,
    );
  }, 60_000);

  it('B: script with NO meta — outcome.meta is null and display omits meta', async () => {
    let agentCalls = 0;
    let lastText = '';
    const tap: WorkflowAgentDispatch = async (prompt, opts) => {
      agentCalls++;
      lastText = await liveDispatch(prompt, opts);
      return lastText;
    };
    const orch = new WorkflowOrchestrator(tap);
    const outcome = await orch.run({
      args: undefined,
      script: `
          phase('Lookup')
          const answer = await agent('What is the capital of Japan? Reply with the single city name only.')
          return { answer }
        `,
    });
    const display = formatDisplay(outcome);
    console.log('[B] display:', display);
    console.log('[B] llm text:', lastText);

    expect(outcome.meta).toBeNull();
    const parsed = JSON.parse(display) as Record<string, unknown>;
    expect('meta' in parsed).toBe(false);
    expect(agentCalls).toBe(1);
    expect(lastText.toLowerCase()).toMatch(/tokyo/);
  }, 60_000);

  it('C: malformed meta (missing name) — throws before any agent call', async () => {
    let agentCalls = 0;
    const tap: WorkflowAgentDispatch = async (prompt, opts) => {
      agentCalls++;
      return liveDispatch(prompt, opts);
    };
    const orch = new WorkflowOrchestrator(tap);
    await expect(
      orch.run({
        args: undefined,
        script: `
            export const meta = { description: 'missing name field' }
            phase('Lookup')
            const answer = await agent('Should not be called')
            return { answer }
          `,
      }),
    ).rejects.toThrow(/meta\.name/i);
    expect(agentCalls).toBe(0);
  }, 20_000);

  it('D: meta survives on WorkflowExecutionError when body throws', async () => {
    let agentCalls = 0;
    let lastText = '';
    const tap: WorkflowAgentDispatch = async (prompt, opts) => {
      agentCalls++;
      lastText = await liveDispatch(prompt, opts);
      return lastText;
    };
    const orch = new WorkflowOrchestrator(tap);
    let caught: unknown;
    try {
      await orch.run({
        args: undefined,
        script: `
            export const meta = {
              name: 'throws-after-agent',
              description: 'agent runs then body throws',
            }
            phase('Lookup')
            const answer = await agent('What is the capital of Italy? Reply with the single city name only.')
            throw new Error('intentional script body failure')
          `,
      });
    } catch (e) {
      caught = e;
    }
    console.log('[D] caught:', String(caught));
    console.log('[D] llm text:', lastText);
    expect(caught).toBeInstanceOf(WorkflowExecutionError);
    const err = caught as WorkflowExecutionError;
    expect(err.meta).toEqual({
      name: 'throws-after-agent',
      description: 'agent runs then body throws',
    });
    expect(err.message).toMatch(/intentional script body failure/);
    expect(agentCalls).toBe(1);
    expect(lastText.toLowerCase()).toMatch(/rome/);
  }, 60_000);

  it('E: real-world parallel() fan-out — meta.phases titles match executed phases', async () => {
    const seen: string[] = [];
    const tap: WorkflowAgentDispatch = async (prompt, opts) => {
      const out = await liveDispatch(prompt, opts);
      seen.push(out);
      return out;
    };
    const orch = new WorkflowOrchestrator(tap);
    const outcome = await orch.run({
      args: undefined,
      script: `
          export const meta = {
            name: 'multi-lens-review',
            description: 'Fan out 3 reviewers in parallel, return the verdicts',
            phases: [
              { title: 'Review', detail: '3 lenses in parallel' },
            ],
          }
          phase('Review')
          const verdicts = await parallel([
            () => agent('Return the single word RED.'),
            () => agent('Return the single word GREEN.'),
            () => agent('Return the single word BLUE.'),
          ])
          return { verdicts }
        `,
    });
    console.log('[E] meta:', JSON.stringify(outcome.meta));
    console.log('[E] phases:', JSON.stringify(outcome.phases));
    console.log('[E] result:', JSON.stringify(outcome.result));
    console.log('[E] seen verdicts:', JSON.stringify(seen));

    expect(outcome.meta).toEqual({
      name: 'multi-lens-review',
      description: 'Fan out 3 reviewers in parallel, return the verdicts',
      phases: [{ title: 'Review', detail: '3 lenses in parallel' }],
    });
    expect(outcome.phases).toEqual(['Review']);
    // meta.phases[].title must match what actually ran — this catches a
    // future regression where the meta declaration drifts from the script
    // body or where extractAndStripMeta returns a stale/leaked binding.
    //
    // 日本語
    // meta.phases[].title は、実際に実行したフェーズと一致する必要があります。
    // meta の宣言とスクリプト本体が食い違ったり、extractAndStripMeta が
    // 古い値や持ち越した束縛を返したりする回帰を、この検証で検出します。
    const declaredTitles = (
      outcome.meta as { phases: Array<{ title: string }> }
    ).phases.map((p) => p.title);
    expect(declaredTitles).toEqual(outcome.phases);

    const verdicts = (outcome.result as { verdicts: string[] }).verdicts;
    expect(verdicts).toHaveLength(3);
    // Position-aligned to the parallel() input order.
    //
    // 日本語
    // parallel() の入力順に置きます。
    expect(verdicts[0].toUpperCase()).toContain('RED');
    expect(verdicts[1].toUpperCase()).toContain('GREEN');
    expect(verdicts[2].toUpperCase()).toContain('BLUE');
    expect(seen).toHaveLength(3);
  }, 90_000);

  it('F: real-world pipeline() multi-stage — meta.phases declares both, both run', async () => {
    let translateCalls = 0;
    let upperCalls = 0;
    const tap: WorkflowAgentDispatch = async (prompt, opts) => {
      if (prompt.includes('Translate')) translateCalls++;
      else if (prompt.includes('uppercase')) upperCalls++;
      return liveDispatch(prompt, opts);
    };
    const orch = new WorkflowOrchestrator(tap);
    const outcome = await orch.run({
      args: undefined,
      script: `
          export const meta = {
            name: 'translate-then-shout',
            description: 'Pipeline two stages per item: translate, then uppercase',
            phases: [
              { title: 'Translate', detail: 'EN -> FR' },
              { title: 'Shout', detail: 'uppercase' },
            ],
          }
          const inputs = ['cat', 'dog']
          const results = await pipeline(
            inputs,
            (word) => agent(\`Translate the English word "\${word}" to French. Reply with the single French word only.\`, { phase: 'Translate' }),
            (frenchWord) => agent(\`Return "\${frenchWord}" in uppercase. Reply with just the uppercase letters.\`, { phase: 'Shout' }),
          )
          return { results }
        `,
    });
    console.log('[F] meta:', JSON.stringify(outcome.meta));
    console.log('[F] phases:', JSON.stringify(outcome.phases));
    console.log('[F] result:', JSON.stringify(outcome.result));
    console.log('[F] dispatch counts:', { translateCalls, upperCalls });

    expect(outcome.meta).toEqual({
      name: 'translate-then-shout',
      description: 'Pipeline two stages per item: translate, then uppercase',
      phases: [
        { title: 'Translate', detail: 'EN -> FR' },
        { title: 'Shout', detail: 'uppercase' },
      ],
    });
    // Both declared phases were actually exercised in this run.
    //
    // 日本語
    // 宣言した二つのフェーズを、今回の実行で実際に通りました。
    const phaseSet = new Set(outcome.phases);
    expect(phaseSet.has('Translate')).toBe(true);
    expect(phaseSet.has('Shout')).toBe(true);

    const results = (outcome.result as { results: string[] }).results;
    expect(results).toHaveLength(2);
    // Each item flowed through BOTH stages — uppercase final.
    //
    // 日本語
    // 各項目が両方の段階を通り、結果は大文字になります。
    for (const r of results) {
      expect(r).toBe(r.toUpperCase());
      expect(r.length).toBeGreaterThan(0);
    }
    // Each input visited each stage exactly once.
    //
    // 日本語
    // 各入力は、各段階を一回ずつ通ります。
    expect(translateCalls).toBe(2);
    expect(upperCalls).toBe(2);
  }, 120_000);
});
