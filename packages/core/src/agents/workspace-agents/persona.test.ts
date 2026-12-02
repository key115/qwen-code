/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Storage } from '../../config/storage.js';
import type { Config } from '../../config/config.js';
import { ToolNames } from '../../tools/tool-names.js';
import { resolveAgentPersona } from './persona.js';
import { updateWorkspaceAgents } from './store.js';
import type { WorkspaceAgent } from './types.js';

const PROJECT_ROOT = '/agent-persona-test';
const ALICE: WorkspaceAgent = { id: 'ag_alice', name: 'alice', createdAt: 1 };
const ALICE_WITH_DEFINITION: WorkspaceAgent = {
  ...ALICE,
  agentType: 'general-purpose',
};

/**
 * The three things persona resolution asks a Config for. Faking exactly those
 * keeps the test about what the resolver decides rather than about how a
 * Config is built.
 *
 * 日本語
 * ペルソナを解決する際に Config から必要とする 3 つの値です。これだけを模擬し、Config の組み立て方ではなく、解決処理の判断をテストします。
 */
function makeConfig(
  overrides: {
    loadSubagent?: ReturnType<typeof vi.fn>;
    convertToRuntimeConfig?: ReturnType<typeof vi.fn>;
  } = {},
) {
  const loadSubagent =
    overrides.loadSubagent ??
    vi.fn().mockResolvedValue({ name: 'general-purpose', model: 'from-def' });
  const convertToRuntimeConfig =
    overrides.convertToRuntimeConfig ??
    vi.fn().mockResolvedValue({
      promptConfig: { systemPrompt: 'You are a careful reviewer.' },
      toolConfig: { tools: ['*'] },
    });
  return {
    config: {
      getProjectRoot: () => PROJECT_ROOT,
      getSubagentManager: () => ({ loadSubagent, convertToRuntimeConfig }),
    } as unknown as Config,
    loadSubagent,
    convertToRuntimeConfig,
  };
}

describe('resolveAgentPersona', () => {
  let runtimeDir: string;

  beforeEach(async () => {
    runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-persona-'));
    Storage.setRuntimeBaseDir(runtimeDir);
  });

  afterEach(async () => {
    Storage.setRuntimeBaseDir(null);
    await fs.rm(runtimeDir, { recursive: true, force: true });
  });

  const seed = (agents: WorkspaceAgent[]) =>
    updateWorkspaceAgents(PROJECT_ROOT, () => agents);

  it('resolves a roster entry into the persona its process runs as', async () => {
    await seed([ALICE]);
    const { config, loadSubagent } = makeConfig();

    const result = await resolveAgentPersona(config, ALICE.id);

    expect(result.status).toBe('resolved');
    if (result.status !== 'resolved') return;
    expect(result.agent.name).toBe('alice');
    expect(result.systemPrompt).toContain(
      'an independent persistent workspace Agent',
    );
    // The word appears on purpose: the identity line states the contrast
    // rather than avoiding it, so asserting its absence tested the wording and
    // not the contract. What must hold is that the prompt denies the subagent
    // framing, never adopts it.
    //
    // 日本語
    // この言葉は意図して含めています。身元の説明はその違いを明言するため、
    // 語が存在しないことを検査しても、仕様ではなく文面を検査することになります。
    // 保つべきなのは、プロンプトが自分をサブエージェントとする位置づけを否定し、
    // その役割を採用しないことです。
    expect(result.systemPrompt).toContain('not a subagent');
    expect(result.systemPrompt).not.toMatch(/You are a subagent/i);
    expect(loadSubagent).not.toHaveBeenCalled();
  });

  it('refuses an id with no roster entry', async () => {
    // The agent was deleted while its session was starting. Booting a generic
    // assistant here would still post under this agent's name.
    //
    // 日本語
    // セッションの開始中にエージェントが削除された場合です。汎用アシスタントとして
    // 起動すると、そのエージェントの名前のまま投稿してしまいます。
    await seed([ALICE_WITH_DEFINITION]);
    const { config } = makeConfig();

    const result = await resolveAgentPersona(config, 'ag_nobody');

    expect(result.status).toBe('unknown_agent');
  });

  it('refuses a disabled agent', async () => {
    await seed([{ ...ALICE, enabled: false }]);
    const { config } = makeConfig();

    const result = await resolveAgentPersona(config, ALICE.id);

    expect(result.status).toBe('unavailable');
  });

  it('refuses when the definition will not load', async () => {
    // A misconfigured workspace fails closed in this direction too.
    //
    // 日本語
    // ワークスペースの設定に不備がある場合も、安全のため起動を拒否します。
    await seed([ALICE_WITH_DEFINITION]);
    const { config } = makeConfig({
      loadSubagent: vi.fn().mockResolvedValue(undefined),
    });

    const result = await resolveAgentPersona(config, ALICE.id);

    expect(result.status).toBe('unavailable');
  });

  it('refuses when converting the definition throws', async () => {
    await seed([ALICE_WITH_DEFINITION]);
    const { config } = makeConfig({
      convertToRuntimeConfig: vi.fn().mockRejectedValue(new Error('boom')),
    });

    const result = await resolveAgentPersona(config, ALICE.id);

    expect(result.status).toBe('unavailable');
  });

  it("lets the roster's model override the shared definition's", async () => {
    // The definition is shared across identities; the model is what a person
    // set for this one.
    //
    // 日本語
    // 定義は複数のエージェントで共有できますが、モデルはユーザーがこの
    // エージェント自身に対して設定した値です。
    await seed([{ ...ALICE_WITH_DEFINITION, model: 'from-roster' }]);
    const { config } = makeConfig();

    const result = await resolveAgentPersona(config, ALICE.id);

    expect(result.status).toBe('resolved');
    if (result.status !== 'resolved') return;
    expect(result.model).toBe('from-roster');
  });

  it("appends this identity's own instructions after the definition", async () => {
    // After, so where the two disagree the identity wins.
    //
    // 日本語
    // 後に置くことで、指定が食い違ったときはエージェント自身の指示を優先します。
    await seed([
      {
        ...ALICE_WITH_DEFINITION,
        instructions: 'Always check the changelog.',
      },
    ]);
    const { config } = makeConfig();

    const result = await resolveAgentPersona(config, ALICE.id);

    expect(result.status).toBe('resolved');
    if (result.status !== 'resolved') return;
    expect(result.systemPrompt.indexOf('careful reviewer')).toBeLessThan(
      result.systemPrompt.indexOf('Always check the changelog.'),
    );
  });

  it('keeps every tool behind approval instead of a read-only ceiling', async () => {
    // Plan §8-1: a session agent may use what the session offers; writes go
    // through the session's ordinary approval flow rather than being removed.
    //
    // 日本語
    // 計画 §8-1。セッションエージェントは、そのセッションが提供するツールを使用できます。
    // 書き込みを一律に除外するのではなく、セッションの通常の承認手順を通します。
    await seed([ALICE_WITH_DEFINITION]);
    const { config } = makeConfig();

    const result = await resolveAgentPersona(config, ALICE.id);

    expect(result.status).toBe('resolved');
    if (result.status !== 'resolved') return;
    expect(result.toolConfig.tools).toEqual(['*']);
    expect(result.toolConfig.executionAllowedTools).toBeUndefined();
    expect(result.toolConfig.disallowedTools ?? []).not.toContain(
      ToolNames.EDIT,
    );
    expect(result.systemPrompt).toContain('@alice');
  });
});
