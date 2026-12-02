/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { InProcessBackend } from './InProcessBackend.js';
import { DISPLAY_MODE } from './types.js';
import type { AgentSpawnConfig, InProcessSpawnConfig } from './types.js';
import { AgentCore } from '../runtime/agent-core.js';
import { getTeammateContext } from '../team/identity.js';
import { createContentGenerator } from '../../core/contentGenerator.js';
import { ApprovalMode, Config } from '../../config/config.js';
import { hasRebuiltToolRegistry } from '../../tools/agent/agent.js';
import { join } from 'node:path';
import { modelText, userText } from '../../test-utils/model-fixtures.js';

const DEFAULT_MODE = 'default' as ApprovalMode;
const PLAN_MODE = 'plan' as ApprovalMode;

// Mock createContentGenerator to avoid real API client setup
//
// 日本語
// 実際の API クライアントを初期化せずに済むよう、createContentGenerator をモックします。
const mockContentGenerator = { generateContentStream: vi.fn() };
vi.mock('../../core/contentGenerator.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../core/contentGenerator.js')>();
  return {
    ...actual,
    createContentGenerator: vi.fn().mockResolvedValue({
      generateContentStream: vi.fn(),
    }),
  };
});

// Mock AgentCore to avoid real model calls. The factory, destructure helper
// and mock ToolRegistry are shared with TeamManager.model-routing.test.ts so
// both suites assert against the same mocked AgentCore surface.
//
// 日本語
// モデルを実際に呼び出さないよう AgentCore をモックします。ファクトリー、分割代入用のヘルパー、
// モックの ToolRegistry は TeamManager.model-routing.test.ts と共通です。
// これにより両方のスイートが同じ AgentCore のモックを使って検証します。
vi.mock('../runtime/agent-core.js', async () =>
  (await import('../runtime/agent-core-test-mock.js')).agentCoreMockModule(),
);
import {
  runReasoningLoopMock,
  destructureAgentCoreCall,
  createMockToolRegistry,
} from '../runtime/agent-core-test-mock.js';

type Mock = ReturnType<typeof vi.fn>;
const mockCreate = createContentGenerator as Mock;

function createMockConfig() {
  const registry = createMockToolRegistry();
  return {
    getModel: vi.fn().mockReturnValue('test-model'),
    getToolRegistry: vi.fn().mockReturnValue(registry),
    getMonitorRegistry: vi.fn().mockReturnValue({
      setAgentNotificationCallback: vi.fn(),
      cancelRunningForOwner: vi.fn(),
    }),
    getSessionId: vi.fn().mockReturnValue('test-session'),
    getPlansDir: vi.fn().mockReturnValue('/tmp/plans'),
    getApprovalMode: vi.fn().mockReturnValue(DEFAULT_MODE),
    getPrePlanMode: vi.fn().mockReturnValue(DEFAULT_MODE),
    setApprovalMode: vi.fn(),
    isTrustedFolder: vi.fn().mockReturnValue(true),
    getPermissionManager: vi.fn().mockReturnValue(null),
    getWorkingDir: vi.fn().mockReturnValue('/tmp'),
    getTargetDir: vi.fn().mockReturnValue('/tmp'),
    createToolRegistry: vi.fn().mockResolvedValue(createMockToolRegistry()),
    getContentGenerator: vi.fn().mockReturnValue(mockContentGenerator),
    getContentGeneratorConfig: vi.fn().mockReturnValue({
      model: 'test-model',
      authType: 'openai',
      apiKey: 'parent-key',
      baseUrl: 'https://parent.example.com',
    }),
    getAuthType: vi.fn().mockReturnValue('openai'),
    getModelsConfig: vi.fn().mockReturnValue({
      getResolvedModel: vi.fn().mockReturnValue(undefined),
    }),
    getFileFilteringOptions: vi.fn().mockReturnValue({
      customIgnoreFiles: ['.cursorignore'],
    }),
  } as never;
}

/** createMockConfig() typed for the getters cases re-stub or inspect. （各ケースでスタブを差し替えたり、呼び出しを確認したりする getter に型を付けた createMockConfig() です。） */
type MockConfig = Record<
  | 'createToolRegistry'
  | 'getApprovalMode'
  | 'getFileFilteringOptions'
  | 'getMonitorRegistry'
  | 'getPermissionManager'
  | 'getPlanFilePath'
  | 'isTrustedFolder'
  | 'setApprovalMode',
  Mock
>;
const mockConfig = () => createMockConfig() as unknown as MockConfig;

/** `inProcess` fields in `extra` are set on top of the defaults. （`extra` の `inProcess` フィールドで既定値を上書きします。） */
function createSpawnConfig(
  agentId: string,
  extra: Partial<InProcessSpawnConfig> = {},
): AgentSpawnConfig {
  return {
    agentId,
    command: 'node',
    args: [],
    cwd: '/tmp',
    inProcess: {
      agentName: `Agent ${agentId}`,
      initialTask: 'Do something',
      runtimeConfig: {
        promptConfig: { systemPrompt: 'You are a helpful assistant.' },
        modelConfig: { model: 'test-model' },
        runConfig: { max_turns: 10 },
      },
      ...extra,
    },
  };
}

/** init(), then spawn each spec (an id means createSpawnConfig(id)). （init() の後、各指定に従って起動します。ID だけなら createSpawnConfig(id) を使います。） */
async function started(
  b: InProcessBackend,
  ...specs: Array<string | AgentSpawnConfig>
) {
  await b.init();
  for (const spec of specs) {
    await b.spawnAgent(
      typeof spec === 'string' ? createSpawnConfig(spec) : spec,
    );
  }
  return b;
}

/** started() on a fresh backend over `parent`. （`parent` を使って新しいバックエンドを作り、started() を呼びます。） */
const backendOn = (
  parent: unknown,
  ...specs: Array<string | AgentSpawnConfig>
) => started(new InProcessBackend(parent as never), ...specs);

const agentCoreCalls = () => (AgentCore as unknown as Mock).mock.calls;

/** The latest AgentCore construction; `checked` also asserts it happened. （直近の AgentCore の構築内容を返します。`checked` を指定すれば、実際に構築されたことも確認します。） */
function lastCoreCall(checked = false) {
  const call = agentCoreCalls().at(-1);
  if (checked) expect(call).toBeDefined();
  return destructureAgentCoreCall(call!);
}

const registriesOf = (b: InProcessBackend) =>
  (b as unknown as { agentRegistries: Map<string, { stop: Mock }> })
    .agentRegistries;

describe('InProcessBackend', () => {
  let backend: InProcessBackend;

  beforeEach(() => {
    runReasoningLoopMock.mockReset();
    runReasoningLoopMock.mockResolvedValue({
      text: 'Done',
      terminateMode: null,
      turnsUsed: 1,
    });
    backend = new InProcessBackend(createMockConfig());
  });

  /** Moves the roster one step, then asserts which agent is active. （エージェントの一覧内を 1 つ移動し、どのエージェントがアクティブかを確認します。） */
  const nav = (move: 'switchToNext' | 'switchToPrevious', active: string) => {
    backend[move]();
    expect(backend.getActiveAgentId()).toBe(active);
  };

  /** Swaps in a permission manager; returns its strip/restore spies. （権限マネージャーを差し替え、その strip と restore を監視するスパイを返します。） */
  function mockPermissionManager(parent: MockConfig) {
    const manager = {
      restoreDangerousRules: vi.fn(),
      stripDangerousRulesForAutoMode: vi.fn(),
    };
    parent.getPermissionManager.mockReturnValue(manager);
    return manager;
  }

  /** Spawns two idle AUTO children over `parent` with a mocked manager. （マネージャーをモックした `parent` を使い、アイドル状態の AUTO の子エージェントを 2 つ起動します。） */
  async function twoAutoChildren(parent: MockConfig) {
    const manager = mockPermissionManager(parent);
    const auto = (agentId: string) =>
      createSpawnConfig(agentId, {
        approvalMode: ApprovalMode.AUTO,
        initialTask: undefined,
      });
    const b = await backendOn(parent, auto('agent-1'), auto('agent-2'));
    return { manager, localBackend: b };
  }

  /** Spawns agent-1 over `parent`; returns its own Config. （`parent` を基に agent-1 を起動し、エージェント自身の Config を返します。） */
  async function agentConfigOn(parent: unknown, approvalMode?: ApprovalMode) {
    const extra = approvalMode ? { approvalMode } : {};
    await backendOn(parent, createSpawnConfig('agent-1', extra));
    return lastCoreCall(true).runtimeContext as unknown as Config;
  }

  // agent-1 + agent-2 on a config minting a fresh registry per call: the
  // shared createMockConfig singleton would conflate r1/r2 and make
  // per-registry call counts ambiguous.
  //
  // 日本語
  // 呼び出すたびに新しいレジストリを作る設定で agent-1 と agent-2 を起動します。
  // createMockConfig の共有シングルトンを使うと r1 と r2 を区別できず、
  // レジストリごとの呼び出し回数が曖昧になるためです。
  async function twoWithOwnRegistries() {
    const config = mockConfig();
    config.createToolRegistry = vi
      .fn()
      .mockImplementation(() => Promise.resolve(createMockToolRegistry()));
    const localBackend = await backendOn(config, 'agent-1', 'agent-2');
    const registries = registriesOf(localBackend);
    const r1 = registries.get('agent-1')!;
    const r2 = registries.get('agent-2')!;
    return { localBackend, registries, r1, r2 };
  }

  it('should have IN_PROCESS type', () => {
    expect(backend.type).toBe(DISPLAY_MODE.IN_PROCESS);
  });

  it('should init without error', async () => {
    await expect(backend.init()).resolves.toBeUndefined();
  });

  it('rejects a container requirement before constructing team or Arena resources', async () => {
    const config = new Config({
      model: 'test-model',
      targetDir: process.cwd(),
      cwd: process.cwd(),
      debugMode: false,
      agentExecutionBackend: 'container',
    });
    const createRegistry = vi.spyOn(config, 'createToolRegistry');
    const contentGeneratorCalls = vi.mocked(createContentGenerator).mock.calls
      .length;
    const coreCalls = vi.mocked(AgentCore).mock.calls.length;
    const containedBackend = new InProcessBackend(config);

    await expect(
      containedBackend.spawnAgent(createSpawnConfig('contained-team-agent')),
    ).rejects.toThrow('team and Arena agents are unsupported');

    expect(createRegistry).not.toHaveBeenCalled();
    expect(createContentGenerator).toHaveBeenCalledTimes(contentGeneratorCalls);
    expect(AgentCore).toHaveBeenCalledTimes(coreCalls);
    expect(containedBackend.getAgent('contained-team-agent')).toBeUndefined();
    expect(containedBackend.getActiveAgentId()).toBeNull();
  });

  it('should throw when spawning without inProcess config', async () => {
    const config = { agentId: 'test', command: 'node', args: [], cwd: '/tmp' };
    await expect(backend.spawnAgent(config)).rejects.toThrow(
      'InProcessBackend requires inProcess config',
    );
  });

  it('should spawn an agent with inProcess config', async () => {
    await started(backend, 'agent-1');

    expect(backend.getActiveAgentId()).toBe('agent-1');
    expect(backend.getAgent('agent-1')).toBeDefined();
    const call = destructureAgentCoreCall(vi.mocked(AgentCore).mock.calls[0]!);
    expect(call.taskName).toBe('Do something');
    expect(call.subagentId).toBe('agent-1');
  });

  it('routes owned monitor notifications into the agent message queue', async () => {
    // AgentInteractive frames tool bodies under the agent identity, so its
    // monitors are agent-owned with no session fallback: spawn must register
    // the routing; stop must tear it down and cancel anything still running.
    //
    // 日本語
    // AgentInteractive は各ツールの本体をそのエージェントの ID で実行します。
    // モニターはエージェント所有となり、セッションへのフォールバックはありません。起動時に通知経路を登録し、
    // 停止時にはその経路を解除して、まだ動いているモニターもキャンセルする必要があります。
    const parent = mockConfig();
    const monitorRegistry = parent.getMonitorRegistry() as Record<
      'setAgentNotificationCallback' | 'cancelRunningForOwner',
      Mock
    >;
    const localBackend = await backendOn(parent, 'agent-1');

    expect(monitorRegistry.setAgentNotificationCallback).toHaveBeenCalledWith(
      'agent-1',
      expect.any(Function),
    );
    const callback = monitorRegistry.setAgentNotificationCallback.mock
      .calls[0]![1] as (displayText: string, modelText: string) => void;

    const agent = localBackend.getAgent('agent-1')!;
    const enqueueSpy = vi.spyOn(agent, 'enqueueMessage');
    callback('display text', 'model text');
    expect(enqueueSpy).toHaveBeenCalledWith('model text');

    localBackend.stopAgent('agent-1');
    expect(monitorRegistry.cancelRunningForOwner).toHaveBeenCalledWith(
      'agent-1',
      { notify: false },
    );
    expect(monitorRegistry.setAgentNotificationCallback).toHaveBeenCalledWith(
      'agent-1',
      undefined,
    );
  });

  it('should set first spawned agent as active', async () => {
    await started(backend, 'agent-1', 'agent-2');
    expect(backend.getActiveAgentId()).toBe('agent-1');
  });

  it('should navigate between agents', async () => {
    await started(backend, 'agent-1', 'agent-2', 'agent-3');
    expect(backend.getActiveAgentId()).toBe('agent-1');
    nav('switchToNext', 'agent-2');
    nav('switchToNext', 'agent-3');
    nav('switchToNext', 'agent-1'); // wraps around（一覧の端に達したら反対側に戻ります。）
    nav('switchToPrevious', 'agent-3');
  });

  it('should switch to a specific agent', async () => {
    await started(backend, 'agent-1', 'agent-2');
    backend.switchTo('agent-2');
    expect(backend.getActiveAgentId()).toBe('agent-2');
  });

  it('should forward input to active agent', async () => {
    await started(backend, 'agent-1');
    expect(backend.forwardInput('hello')).toBe(true);
  });

  it('should return false for forwardInput with no active agent', () => {
    expect(backend.forwardInput('hello')).toBe(false);
  });

  it('should write to specific agent', async () => {
    await started(backend, 'agent-1');
    expect(backend.writeToAgent('agent-1', 'hello')).toBe(true);
    expect(backend.writeToAgent('nonexistent', 'hello')).toBe(false);
  });

  it('runs direct enqueued teammate messages inside teammate identity', async () => {
    const seenContexts: unknown[] = [];
    runReasoningLoopMock.mockImplementation(async () => {
      seenContexts.push(getTeammateContext());
      return { text: 'Done', terminateMode: null, turnsUsed: 1 };
    });
    await started(
      backend,
      createSpawnConfig('planner@test-team', {
        initialTask: undefined,
        teammateIdentity: {
          agentId: 'planner@test-team',
          agentName: 'planner',
          teamName: 'test-team',
          isTeamLead: false,
          planModeRequired: true,
        },
      }),
    );
    const agent = backend.getAgent('planner@test-team');
    expect(agent).toBeDefined();

    agent!.enqueueMessage('follow-up from teammate tab');
    await agent!.waitForCompletion();

    expect(seenContexts).toEqual([
      expect.objectContaining({
        agentId: 'planner@test-team',
        agentName: 'planner',
        teamName: 'test-team',
        planModeRequired: true,
      }),
    ]);
  });

  it('should return null for screen capture methods', async () => {
    await started(backend, 'agent-1');
    expect(backend.getActiveSnapshot()).toBeNull();
    expect(backend.getAgentSnapshot('agent-1')).toBeNull();
    expect(backend.getAgentScrollbackLength('agent-1')).toBe(0);
  });

  it('should return null for attach hint', () => {
    expect(backend.getAttachHint()).toBeNull();
  });

  it('should stop a specific agent', async () => {
    await started(backend, 'agent-1');
    expect(backend.getAgent('agent-1')).toBeDefined();
    backend.stopAgent('agent-1');
    // Agent should eventually reach cancelled state
    //
    // 日本語
    // エージェントが最終的にキャンセル状態になることを確認します。
  });

  it('stopAgent disposes the per-agent tool registry and clears the Map entry', async () => {
    // Regression: registries lived in a flat array disposed only at cleanup().
    // stopAgent must (1) call registry.stop() so listeners on shared managers
    // (SkillManager / SubagentManager) are released at once, and (2) delete
    // the Map entry so cleanup() doesn't double-stop and a same-id respawn
    // can take a fresh registry.
    //
    // 日本語
    // 回帰の確認です。以前はレジストリを 1 つの配列に保持し、cleanup() の時にだけ破棄していました。
    // stopAgent では (1) registry.stop() を呼び、共有マネージャー
    // （SkillManager と SubagentManager）に登録したリスナーを直ちに解放し、(2) Map の
    // エントリを削除します。これにより cleanup() での二重停止を防ぎ、同じ ID で再起動する際に
    // 新しいレジストリを使えるようにします。
    const registries = registriesOf(await started(backend, 'agent-1'));
    const registry = registries.get('agent-1');
    expect(registry).toBeDefined();
    expect(registries.has('agent-1')).toBe(true);

    backend.stopAgent('agent-1');

    expect(registry!.stop).toHaveBeenCalledTimes(1);
    expect(registries.has('agent-1')).toBe(false);
  });

  it('stopAgent on a non-existent id is a no-op (no throw, Map untouched)', async () => {
    // Defensive: an upstream caller (e.g. SubagentManager) that lost track may
    // stop an unknown id; ignore it rather than throw, matching `agents.get`
    // returning undefined for the agent itself in the same method.
    //
    // 日本語
    // 呼び出し側（SubagentManager など）が管理情報を失って、未知の ID の停止を求める場合があります。
    // その場合は例外を送出せず無視します。同じメソッドでエージェント本体を `agents.get` で取得すると
    // undefined になる場合と同じ扱いです。
    const registries = registriesOf(await started(backend, 'agent-1'));
    const sizeBefore = registries.size;

    expect(() => backend.stopAgent('agent-does-not-exist')).not.toThrow();
    expect(registries.size).toBe(sizeBefore);
  });

  it('stopAgent keeps the handle readable for post-stop inspection while freeing the id for respawn', async () => {
    // ArenaManager reads transcripts via getAgent after its timeout path stops
    // agents (collectResults -> getAgentTranscript); deleting the handle in
    // stopAgent silently dropped those reads. Respawns must still work.
    //
    // 日本語
    // ArenaManager はタイムアウト時にエージェントを停止した後、getAgent を通じて会話記録を読みます
    // （collectResults から getAgentTranscript）。stopAgent でハンドルを削除すると、
    // この読み取りが通知もなく失敗していました。同じ ID での再起動も引き続き可能である必要があります。
    await started(backend, 'agent-1');
    const agent = backend.getAgent('agent-1');
    expect(agent).toBeDefined();

    backend.stopAgent('agent-1');

    const retained = backend.getAgent('agent-1');
    expect(retained).toBeDefined();
    expect(retained).toBe(agent);
    expect(retained!.getMessages()).toEqual(expect.any(Array));

    // Same-id respawn still succeeds and replaces the retained handle.
    //
    // 日本語
    // 同じ ID で再起動すると成功し、保持していたハンドルが置き換わります。
    await backend.spawnAgent(createSpawnConfig('agent-1'));
    const respawned = backend.getAgent('agent-1');
    expect(respawned).toBeDefined();
    expect(respawned).not.toBe(agent);

    // The respawned agent is live again: input and switching work.
    //
    // 日本語
    // 再起動したエージェントは再び動作し、入力も切り替えも行えます。
    expect(backend.writeToAgent('agent-1', 'follow-up')).toBe(true);
    backend.switchTo('agent-1');
    expect(backend.getActiveAgentId()).toBe('agent-1');
  });

  it('stopAgent reassigns the active agent and removes the stopped id from navigation', async () => {
    // Mutation pin for stopAgent roster bookkeeping: without the agentOrder
    // splice a same-id respawn duplicates the entry and navigate() wrap-around
    // skews; without the activeAgentId reassignment, forwardInput resolves to
    // a stopped agent and typed input is silently dropped.
    //
    // 日本語
    // stopAgent によるエージェント一覧の更新を確認します。agentOrder から停止した ID を
    // splice しないと、同じ ID の再起動で項目が重複し、navigate() の巡回順がずれます。
    // また activeAgentId を割り当て直さないと、forwardInput の転送先が停止済みのエージェントになり、
    // 入力した内容が通知もなく失われます。
    await started(backend, 'agent-1', 'agent-2');
    expect(backend.getActiveAgentId()).toBe('agent-1');

    backend.stopAgent('agent-1');

    expect(backend.getActiveAgentId()).toBe('agent-2');
    expect(backend.forwardInput('typed input')).toBe(true);
    expect(backend.writeToAgent('agent-1', 'to a stopped agent')).toBe(false);

    // Switching back to the stopped agent must not stick the roster
    // on a dead handle (enqueueMessage would restart its run loop).
    //
    // 日本語
    // 停止済みのエージェントに切り替えようとしても、一覧がその無効なハンドルを選択したままにしてはいけません。
    // enqueueMessage が実行ループを再始動してしまうためです。
    backend.switchTo('agent-1');
    expect(backend.getActiveAgentId()).toBe('agent-2');

    // Same-id respawn must not duplicate the roster entry: navigation
    // cycles over exactly the two surviving ids.
    //
    // 日本語
    // 同じ ID で再起動しても一覧の項目は増えません。切り替え操作は
    // 生きている 2 つの ID だけを巡回します。
    await backend.spawnAgent(createSpawnConfig('agent-1'));
    expect(backend.getActiveAgentId()).toBe('agent-2');
    nav('switchToNext', 'agent-1');
    nav('switchToNext', 'agent-2');
    nav('switchToPrevious', 'agent-1');
  });

  it('cleanup disposes all remaining registries (covers the in-flight shutdown path)', async () => {
    // Even when stopAgent was not called for every agent (fast-path shutdown,
    // tab close), cleanup must drain the Map so listeners don't outlive exit.
    //
    // 日本語
    // 簡略化したシャットダウンやタブを閉じた場合など、すべてのエージェントで stopAgent が呼ばれなくても、
    // 終了後にリスナーが残らないよう、cleanup は Map の全エントリを解放します。
    const { localBackend, registries, r1, r2 } = await twoWithOwnRegistries();
    expect(r1).not.toBe(r2);

    await localBackend.cleanup();

    expect(r1.stop).toHaveBeenCalledTimes(1);
    expect(r2.stop).toHaveBeenCalledTimes(1);
    expect(registries.size).toBe(0);
  });

  it('should stop all agents', async () => {
    const { localBackend, registries, r1, r2 } = await twoWithOwnRegistries();

    localBackend.stopAll();

    expect(r1.stop).toHaveBeenCalledTimes(1);
    expect(r2.stop).toHaveBeenCalledTimes(1);
    expect(registries.size).toBe(0);
  });

  it('restores approval override cleanup when per-agent setup fails', async () => {
    const parentConfig = mockConfig();
    parentConfig.createToolRegistry.mockRejectedValueOnce(
      new Error('registry boom'),
    );
    const manager = mockPermissionManager(parentConfig);
    const localBackend = await backendOn(parentConfig);

    const config = createSpawnConfig('agent-1', {
      approvalMode: ApprovalMode.AUTO,
    });
    await expect(localBackend.spawnAgent(config)).rejects.toThrow(
      'registry boom',
    );
    expect(manager.stripDangerousRulesForAutoMode).toHaveBeenCalledTimes(1);
    expect(manager.restoreDangerousRules).toHaveBeenCalledTimes(1);
  });

  it('keeps dangerous rules stripped until the last AUTO child exits', async () => {
    const { manager, localBackend } = await twoAutoChildren(mockConfig());

    expect(manager.stripDangerousRulesForAutoMode).toHaveBeenCalledTimes(1);
    localBackend.stopAgent('agent-1');
    expect(manager.restoreDangerousRules).not.toHaveBeenCalled();

    localBackend.stopAgent('agent-2');
    expect(manager.restoreDangerousRules).toHaveBeenCalledTimes(1);
  });

  it('continues tracking AUTO children while the parent mode changes', async () => {
    let parentMode = DEFAULT_MODE;
    const parentConfig = mockConfig();
    parentConfig.getApprovalMode.mockImplementation(() => parentMode);
    const { manager, localBackend } = await twoAutoChildren(parentConfig);
    parentMode = ApprovalMode.AUTO;
    localBackend.stopAgent('agent-1');
    parentMode = DEFAULT_MODE;
    localBackend.stopAgent('agent-2');

    expect(manager.stripDangerousRulesForAutoMode).toHaveBeenCalledTimes(1);
    expect(manager.restoreDangerousRules).toHaveBeenCalledTimes(1);
  });

  it('should cleanup all agents', async () => {
    await started(backend, 'agent-1');
    await backend.cleanup();

    expect(backend.getActiveAgentId()).toBeNull();
    expect(backend.getAgent('agent-1')).toBeUndefined();
  });

  it('should fire exit callback when agent completes', async () => {
    await backend.init();

    const exitCallback = vi.fn();
    backend.setOnAgentExit(exitCallback);

    await backend.spawnAgent(createSpawnConfig('agent-1'));

    // The mock agent idles after initialTask; a graceful shutdown completes it.
    //
    // 日本語
    // モックのエージェントは initialTask の後に待機状態になります。正常なシャットダウンで完了します。
    const agent = backend.getAgent('agent-1');
    expect(agent).toBeDefined();
    await agent!.shutdown();

    await vi.waitFor(() => {
      expect(exitCallback).toHaveBeenCalledWith(
        'agent-1',
        expect.any(Number),
        null,
      );
    });
  });

  it('should pass per-agent cwd to AgentCore via config proxy', async () => {
    const agentCwd = '/worktree/agent-1';
    await backendOn(createMockConfig(), {
      ...createSpawnConfig('agent-1'),
      cwd: agentCwd,
    });

    const agentContext = lastCoreCall(true).runtimeContext as unknown as Config;
    expect(agentContext.getWorkingDir()).toBe(agentCwd);
    expect(agentContext.getTargetDir()).toBe(agentCwd);
    expect(agentContext.getToolRegistry()).toBeDefined();

    // This config is LONG-LIVED (the agent keeps it), so it must NOT carry the
    // rebuilt marker: `hasRebuiltToolRegistry` reads it through the prototype
    // chain, so a later wrapper on it (a dir-scoped workflow dispatch) would
    // skip `buildSubagentContextOverride`'s rebuild, the sole re-anchoring
    // that lifts the subagent's tools above that wrapper, and relative paths
    // would resolve against this agent's cwd, not the provisioned worktree.
    // Pinned HERE, at the call site: the helper's own tests pass explicit
    // options, and dropping `{ markRebuilt: false }` left every suite green.
    //
    // 日本語
    // この設定はエージェントが長く保持するため、再構築済みの印を付けてはいけません。
    // `hasRebuiltToolRegistry` はプロトタイプチェーンを通じてその印を読みます。
    // 後から上に作るラッパー（ディレクトリを限定したワークフローのディスパッチなど）が
    // `buildSubagentContextOverride` による再構築を省くと、サブエージェントのツールを
    // ラッパーより上に結び直す唯一の処理がなくなります。その場合、相対パスは用意した worktree ではなく、
    // このエージェントの作業ディレクトリを基準に解決されます。
    // 呼び出し箇所そのもので確認します。ヘルパーのテストはオプションを明示しており、
    // `{ markRebuilt: false }` の指定がここから抜けても、以前はすべてのスイートが通っていました。
    expect(hasRebuiltToolRegistry(agentContext)).toBe(false);
  });

  it('uses a per-agent approval mode without mutating the parent config', async () => {
    const parentConfig = mockConfig();
    const agentContext = await agentConfigOn(parentConfig, PLAN_MODE);
    expect(agentContext.getApprovalMode()).toBe(PLAN_MODE);
    expect(agentContext.getPrePlanMode()).toBe(DEFAULT_MODE);
    expect(parentConfig.getApprovalMode()).toBe(DEFAULT_MODE);
    expect(parentConfig.setApprovalMode).not.toHaveBeenCalled();
  });

  it('copies the inherited plan-exit event into a per-agent mode override', async () => {
    const parentConfig: Record<string, unknown> = createMockConfig();
    Object.assign(parentConfig, {
      approvalMode: ApprovalMode.DEFAULT,
      manualPlanExitNoticeEventState: { version: 2, kind: 'manual-exit' },
      takePendingManualPlanExitNotice:
        Config.prototype.takePendingManualPlanExitNotice,
      restorePendingManualPlanExitNotice:
        Config.prototype.restorePendingManualPlanExitNotice,
    });
    await backendOn(
      parentConfig,
      createSpawnConfig('agent-1', { approvalMode: ApprovalMode.AUTO_EDIT }),
    );

    const agentContext = lastCoreCall().runtimeContext as unknown as Config;
    expect(agentContext.takePendingManualPlanExitNotice()).toEqual({
      version: 2,
      currentMode: ApprovalMode.AUTO_EDIT,
    });

    Object.assign(parentConfig['manualPlanExitNoticeEventState'] as object, {
      version: 3,
      kind: 'manual-exit',
    });
    expect(agentContext.takePendingManualPlanExitNotice()).toBeUndefined();
    expect(
      Config.prototype.takePendingManualPlanExitNotice.call(
        parentConfig as unknown as Config,
      ),
    ).toEqual({ version: 3, currentMode: ApprovalMode.DEFAULT });
  });

  it('restores a plan-mode per-agent config to default without mutating the parent config', async () => {
    const parentConfig = mockConfig();
    const agentContext = await agentConfigOn(parentConfig, PLAN_MODE);
    agentContext.setApprovalMode(DEFAULT_MODE);

    expect(agentContext.getApprovalMode()).toBe(DEFAULT_MODE);
    expect(agentContext.getPrePlanMode()).toBe(DEFAULT_MODE);
    expect(parentConfig.getApprovalMode()).toBe(DEFAULT_MODE);
    expect(parentConfig.setApprovalMode).not.toHaveBeenCalled();
  });

  it('lets a teammate without an explicit approval mode switch modes child-locally', async () => {
    // No `inProcess.approvalMode` — TeamManager passes undefined for every
    // non-plan teammate. Tools bind to this config, so "Proceed always"
    // (AUTO_EDIT) and Shift+Tab mode switches must transition child-local
    // state instead of hitting the bare-derived-Config guard.
    //
    // 日本語
    // `inProcess.approvalMode` は指定しません。計画モードでないチームメイトには TeamManager がすべて
    // undefined を渡します。ツールはこの設定に結び付くので、"Proceed always"（AUTO_EDIT）や
    // Shift+Tab によるモード変更は子に固有の状態を切り替え、
    // 単なる派生 Config への変更を拒む判定にかからない必要があります。
    const parentConfig = mockConfig();
    const agentContext = await agentConfigOn(parentConfig);

    expect(agentContext.getApprovalMode()).toBe(DEFAULT_MODE);

    // "Proceed always" on a tool confirmation.
    //
    // 日本語
    // ツールの確認で "Proceed always" を選びます。
    agentContext.setApprovalMode(ApprovalMode.AUTO_EDIT);
    expect(agentContext.getApprovalMode()).toBe(ApprovalMode.AUTO_EDIT);
    expect(parentConfig.getApprovalMode()).toBe(DEFAULT_MODE);
    expect(parentConfig.setApprovalMode).not.toHaveBeenCalled();

    // Shift+Tab back to default.
    //
    // 日本語
    // Shift+Tab で既定のモードに戻します。
    agentContext.setApprovalMode(DEFAULT_MODE);
    expect(agentContext.getApprovalMode()).toBe(DEFAULT_MODE);
    expect(parentConfig.getApprovalMode()).toBe(DEFAULT_MODE);
  });

  it('uses a teammate-scoped plan file path in per-agent config', async () => {
    const parentConfig = mockConfig();
    parentConfig.getPlanFilePath = vi
      .fn()
      .mockReturnValue(join('/tmp/plans', 'test-session.md'));
    const agentContext = await agentConfigOn(parentConfig);
    expect(agentContext.getPlanFilePath()).toBe(
      join('/tmp/plans', 'test-session-agent-1.md'),
    );
    expect(agentContext.getPlanFilePath()).not.toBe(
      parentConfig.getPlanFilePath(),
    );
  });

  it('keeps Config approval-mode safety checks on per-agent config', async () => {
    const parentConfig = mockConfig();
    parentConfig.isTrustedFolder.mockReturnValue(false);
    const agentContext = await agentConfigOn(parentConfig, PLAN_MODE);
    expect(() => agentContext.setApprovalMode(ApprovalMode.AUTO_EDIT)).toThrow(
      'Cannot enable privileged approval modes in an untrusted folder.',
    );
  });

  it('downgrades privileged initial approval modes in untrusted folders', async () => {
    const parentConfig = mockConfig();
    parentConfig.isTrustedFolder.mockReturnValue(false);
    const agentContext = await agentConfigOn(
      parentConfig,
      ApprovalMode.AUTO_EDIT,
    );
    expect(agentContext.getApprovalMode()).toBe(ApprovalMode.DEFAULT);
  });

  it('should pass parent custom ignore files to per-agent file service', async () => {
    const parentConfig = mockConfig();
    const agentContext = await agentConfigOn(parentConfig);
    expect(parentConfig.getFileFilteringOptions).toHaveBeenCalled();
    expect(agentContext.getFileService().getQwenIgnoreFileNamesDisplay()).toBe(
      '.qwenignore, .cursorignore',
    );
  });

  it('should propagate runConfig limits to AgentInteractive', async () => {
    const config = createSpawnConfig('agent-1');
    config.inProcess!.runtimeConfig.runConfig = {
      max_turns: 5,
      max_time_minutes: 10,
    };
    await started(backend, config);

    const agent = backend.getAgent('agent-1');
    expect(agent).toBeDefined();
    expect(agent!.config.maxTurnsPerMessage).toBe(5);
    expect(agent!.config.maxTimeMinutesPerMessage).toBe(10);
  });

  it('should default limits to undefined when runConfig omits them', async () => {
    const config = createSpawnConfig('agent-1');
    config.inProcess!.runtimeConfig.runConfig = {};
    await started(backend, config);

    const agent = backend.getAgent('agent-1');
    expect(agent).toBeDefined();
    expect(agent!.config.maxTurnsPerMessage).toBeUndefined();
    expect(agent!.config.maxTimeMinutesPerMessage).toBeUndefined();
  });

  it('should give each agent its own cwd even when sharing a backend', async () => {
    await started(
      backend,
      { ...createSpawnConfig('agent-1'), cwd: '/worktree/agent-1' },
      { ...createSpawnConfig('agent-2'), cwd: '/worktree/agent-2' },
    );

    const calls = agentCoreCalls();
    const ctx1 = calls.at(-2)![1] as Config;
    const ctx2 = calls.at(-1)![1] as Config;

    expect(ctx1.getWorkingDir()).toBe('/worktree/agent-1');
    expect(ctx1.getTargetDir()).toBe('/worktree/agent-1');
    expect(ctx2.getWorkingDir()).toBe('/worktree/agent-2');
    expect(ctx2.getTargetDir()).toBe('/worktree/agent-2');
  });

  it('should throw when spawning a duplicate agent ID', async () => {
    await started(backend, 'agent-1');
    await expect(
      backend.spawnAgent(createSpawnConfig('agent-1')),
    ).rejects.toThrow('Agent "agent-1" already exists.');
  });

  it('should fire exit callback with code 1 when start() throws', async () => {
    const registry = createMockToolRegistry();
    const parentConfig = mockConfig();
    parentConfig.createToolRegistry = vi.fn().mockResolvedValue(registry);
    const failingBackend = new InProcessBackend(parentConfig as never);
    // Make createChat throw for this test
    //
    // 日本語
    // このテストでは createChat が例外を送出するようにします。
    const emitter = () => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn() });
    const createChat = vi.fn().mockRejectedValue(new Error('Auth failed'));
    (AgentCore as unknown as Mock).mockImplementationOnce(() => ({
      subagentId: 'mock-id',
      name: 'mock-agent',
      runInHookFrame: <T>(fn: () => T): T => fn(),
      eventEmitter: emitter(),
      stats: { start: vi.fn(), getSummary: vi.fn().mockReturnValue({}) },
      createChat,
      prepareTools: vi.fn().mockReturnValue([]),
      getEventEmitter: vi.fn().mockReturnValue(emitter()),
      getExecutionSummary: vi.fn().mockReturnValue({}),
    }));

    await failingBackend.init();

    const exitCallback = vi.fn();
    failingBackend.setOnAgentExit(exitCallback);

    // spawnAgent should NOT throw — it catches the error internally
    //
    // 日本語
    // spawnAgent はそのエラーを内部で捕捉するため、例外を送出しないことを確認します。
    await expect(
      failingBackend.spawnAgent(createSpawnConfig('agent-fail')),
    ).resolves.toBeUndefined();

    expect(createChat).toHaveBeenCalledTimes(1);
    expect(exitCallback).toHaveBeenCalledWith('agent-fail', 1, null);
    expect(registry.stop).toHaveBeenCalledTimes(1);
    expect(failingBackend.getAgent('agent-fail')).toBeUndefined();
    expect(failingBackend.getActiveAgentId()).toBeNull();
    const internals = failingBackend as unknown as {
      agentApprovalCleanups: Map<string, () => void>;
      agentRegistries: Map<string, unknown>;
    };
    expect(internals.agentApprovalCleanups.size).toBe(0);
    expect(internals.agentRegistries.size).toBe(0);
  });

  it('should return true immediately from waitForAll after cleanup', async () => {
    await started(backend, 'agent-1');
    await backend.cleanup();

    expect(await backend.waitForAll(5000)).toBe(true);
  });

  describe('chat history', () => {
    it('should pass chatHistory to AgentInteractive config', async () => {
      const chatHistory = [
        userText('prior question'),
        modelText('prior answer'),
      ];
      await started(backend, createSpawnConfig('agent-1', { chatHistory }));

      const agent = backend.getAgent('agent-1');
      expect(agent).toBeDefined();
      expect(agent!.config.chatHistory).toEqual(chatHistory);
    });

    it('should leave chatHistory undefined when not provided', async () => {
      await started(backend, 'agent-1');

      const agent = backend.getAgent('agent-1');
      expect(agent).toBeDefined();
      expect(agent!.config.chatHistory).toBeUndefined();
    });
  });

  describe('auth isolation', () => {
    const withAuth = (
      agentId: string,
      authOverrides: InProcessSpawnConfig['authOverrides'],
    ) => createSpawnConfig(agentId, { authOverrides });

    it('should create per-agent ContentGenerator when authOverrides is provided', async () => {
      await started(
        backend,
        withAuth('agent-1', {
          authType: 'anthropic',
          apiKey: 'agent-key-123',
          baseUrl: 'https://agent.example.com',
        }),
      );

      // Owner must be the per-agent override Config (the same instance
      // AgentCore receives as runtimeContext) — NOT the parent. Asserting
      // that match exactly catches a regression where `base` slips in.
      //
      // 日本語
      // 所有者は親ではなく、エージェントごとに上書きした Config でなければなりません。
      // これは AgentCore が runtimeContext として受け取るのと同じインスタンスです。
      // 厳密に同一であることを確認すれば、誤って `base` を渡す回帰を検出できます。
      const { runtimeContext: agentContext } = lastCoreCall();
      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          authType: 'anthropic',
          apiKey: 'agent-key-123',
          baseUrl: 'https://agent.example.com',
          model: 'test-model',
        }),
        agentContext,
      );
    });

    it('should pass per-agent ContentGenerator via runtimeView', async () => {
      const agentGenerator = { generateContentStream: vi.fn() };
      mockCreate.mockResolvedValueOnce(agentGenerator);

      await started(
        backend,
        withAuth('agent-1', { authType: 'anthropic', apiKey: 'agent-key' }),
      );

      const { runtimeView } = lastCoreCall();
      expect(runtimeView).toBeDefined();
      expect(runtimeView!.contentGenerator).toBe(agentGenerator);
      expect(runtimeView!.contentGeneratorConfig.authType).toBe('anthropic');
      expect(backend.getAgentContentGenerator('agent-1')).toBe(agentGenerator);
    });

    it('should leave parent ContentGenerator unchanged without authOverrides', async () => {
      mockCreate.mockClear();
      await started(backend, 'agent-1');
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it('should fall back to parent ContentGenerator if per-agent creation fails', async () => {
      mockCreate.mockRejectedValueOnce(new Error('Auth failed'));
      await backend.init();

      // Should not throw — falls back gracefully
      //
      // 日本語
      // 問題があってもフォールバックし、例外を送出しないことを確認します。
      await expect(
        backend.spawnAgent(
          withAuth('agent-1', { authType: 'anthropic', apiKey: 'bad-key' }),
        ),
      ).resolves.toBeUndefined();

      // No runtimeView when per-agent creation failed; agent inherits parent.
      //
      // 日本語
      // エージェント専用の生成に失敗すると runtimeView は付かず、エージェントは親の設定を引き継ぎます。
      expect(lastCoreCall().runtimeView).toBeUndefined();
      expect(backend.getAgentContentGenerator('agent-1')).toBeUndefined();
    });

    it('should give different agents different ContentGenerators', async () => {
      const gen1 = { generateContentStream: vi.fn() };
      const gen2 = { generateContentStream: vi.fn() };
      mockCreate.mockResolvedValueOnce(gen1).mockResolvedValueOnce(gen2);

      await started(
        backend,
        withAuth('agent-1', {
          authType: 'openai',
          apiKey: 'key-1',
          baseUrl: 'https://api1.example.com',
        }),
        withAuth('agent-2', {
          authType: 'anthropic',
          apiKey: 'key-2',
          baseUrl: 'https://api2.example.com',
        }),
      );

      const calls = agentCoreCalls();
      const view1 = calls.at(-2)![8] as { contentGenerator: unknown };
      const view2 = calls.at(-1)![8] as { contentGenerator: unknown };

      expect(view1.contentGenerator).toBe(gen1);
      expect(view2.contentGenerator).toBe(gen2);
      expect(view1.contentGenerator).not.toBe(view2.contentGenerator);
    });
  });
});

describe('InProcessBackend Session Workflow revision write-through', () => {
  // Teammates and arena agents run on InProcessBackend.createPerAgentConfig, a
  // third Config-wrapper family besides createApprovalModeOverride and
  // buildSubagentContextOverride. Its rebuilt registry binds TodoWriteTool to
  // `this.config = wrapper`, so a divergent todo_write clears the approved
  // session-global revision through the wrapper; the clear must land on the
  // root Config, not as a wrapper own property (the base would keep rejecting
  // Agent launches against a plan that no longer exists).
  //
  // 日本語
  // チームメイトと Arena のエージェントが使う InProcessBackend.createPerAgentConfig は、
  // createApprovalModeOverride、buildSubagentContextOverride に続く 3 種類目の Config ラッパーです。
  // 再構築したレジストリは TodoWriteTool の this.config にこの
  // wrapper を設定するため、内容が承認済み計画と異なる todo_write はラッパー経由で
  // セッション全体の承認済みリビジョンを消去します。消去はルートの Config に反映し、
  // ラッパー自身のプロパティにしてはいけません。そうしなければベース側は、すでに存在しない
  // 計画を根拠に Agent の起動を拒否し続けます。
  const approvedRevision = {
    planId: 'plan-approved',
    sourceCallId: 'call-approved',
    todoIds: ['a', 'b'],
  };

  async function spawnWithWorkflowBase(approvalMode?: ApprovalMode) {
    const base = new Config({
      cwd: '/tmp',
      targetDir: '/tmp',
      debugMode: false,
      model: 'test-model',
      usageStatisticsEnabled: false,
      bareMode: true,
      sessionWorkflowEnabled: true,
    });
    const registry = await base.createToolRegistry(undefined, {
      skipDiscovery: true,
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (base as any).toolRegistry = registry;
    base.setSessionWorkflowPlanRevision(approvedRevision);
    expect(base.isSessionWorkflowTodoContextActive()).toBe(true);

    await started(
      new InProcessBackend(base),
      createSpawnConfig('agent-1', {
        initialTask: undefined,
        ...(approvalMode !== undefined ? { approvalMode } : {}),
      }),
    );
    const agentContext = lastCoreCall().runtimeContext as unknown as Config;
    return { base, agentContext };
  }

  it('routes revision mutations from the plain per-agent wrapper to the base Config', async () => {
    const { base, agentContext } = await spawnWithWorkflowBase();
    // Reads keep walking the prototype to the session-global value.
    //
    // 日本語
    // 読み取りでは、引き続きプロトタイプをたどってセッション全体の値を取得します。
    expect(agentContext.getSessionWorkflowPlanRevision()?.planId).toBe(
      'plan-approved',
    );

    // A divergent todo_write inside the teammate clears through its wrapper.
    //
    // 日本語
    // チームメイト内で計画と異なる todo_write を行うと、ラッパーを通じて状態を消去します。
    agentContext.clearSessionWorkflowPlanRevision();
    expect(base.getSessionWorkflowPlanRevision()).toBeUndefined();
    expect(base.isSessionWorkflowTodoContextActive()).toBe(false);

    // And a bind through the wrapper lands on the base too.
    //
    // 日本語
    // ラッパーを通じた紐付けもベース側に反映されます。
    agentContext.setSessionWorkflowPlanRevision({
      planId: 'plan-teammate',
      sourceCallId: 'call-teammate',
      todoIds: ['c'],
    });
    expect(base.getSessionWorkflowPlanRevision()?.planId).toBe('plan-teammate');
  });

  it('routes revision mutations through the per-agent approval-mode wrapper too', async () => {
    const { base, agentContext } = await spawnWithWorkflowBase(
      ApprovalMode.PLAN,
    );

    agentContext.clearSessionWorkflowPlanRevision();
    expect(base.getSessionWorkflowPlanRevision()).toBeUndefined();

    agentContext.setSessionWorkflowPlanRevision({
      planId: 'plan-arena',
      sourceCallId: 'call-arena',
      todoIds: ['d'],
    });
    expect(base.getSessionWorkflowPlanRevision()?.planId).toBe('plan-arena');
  });
});
