/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: AutoDream（autoDreamService.ts）の「識別情報（identity）」に関する結合テスト。
// AutoDream は、メインセッションのターン完了後（hooks/coordinators.ts から executeAutoDream が呼ばれる）に
// バックグラウンドでフォークしたエージェント（runForkedAgent）を走らせ、過去のセッション記録から
// メモリを整理・統合する「夢を見る」ような処理。ここでは次の 2 点を検証する:
//   1. フォークに渡すツール定義（tool schema）は、起動したその瞬間の親のスナップショットに固定されること。
//      プロンプトキャッシュ（prompt cache）を親と一致させるため、後からツールが増えても変わってはいけない。
//   2. フォーク内で発火したフック（PostToolUse 等）が「auto_dream エージェントによるもの」として
//      正しくタグ付けされ、その識別情報が非同期処理の境界を越えても保たれ、終了後に前景（メイン）側へ漏れないこと。
// runForkedAgent（LLM を実際に呼ぶ部分）だけをモックし、フック実行系（HookEventHandler / HookRunner /
// HookAggregator）は本物を使う。Storage.getGlobalConfigDir を一時ディレクトリへ向け、ディスク汚染を防ぐ。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../../config/config.js';
import type { AgentLoopContext } from '../../config/agent-loop-context.js';
import { Storage } from '../../config/storage.js';
import { runForkedAgent } from '../../core/forkedAgent.js';
import {
  HookAggregator,
  type AggregatedHookResult,
} from '../../hooks/hookAggregator.js';
import { HookEventHandler } from '../../hooks/hookEventHandler.js';
import type { HookPlanner } from '../../hooks/hookPlanner.js';
import { HookRunner } from '../../hooks/hookRunner.js';
import { cloneUsage } from '../../protocol/provider/empty-usage.js';
import {
  ConfigSource,
  HookEventName,
  HookType,
  type HookInput,
  type RuntimeHookConfig,
} from '../../hooks/types.js';
import { ToolRegistry } from '../../tools/tool-registry.js';
import { getReplaceDescription } from '../../tools/definitions/tool-prompts/edit.js';
import { getWriteFileDescription } from '../../tools/definitions/tool-prompts/write-file.js';
import { getAgentContext } from '../../utils/agentContext.js';
import {
  CoreEvent,
  coreEvents,
  type HookEndPayload,
  type HookStartPayload,
} from '../../utils/events.js';
import { getTranscriptProjectDir } from '../transcript-paths.js';
import { executeAutoDream, initAutoDream } from './autoDreamService.js';

vi.mock('../../core/forkedAgent.js', () => ({
  runForkedAgent: vi.fn(),
}));

describe('AutoDream hook identity', () => {
  let tempDir: string;
  let config: Config;
  let handler: HookEventHandler;
  let starts: HookStartPayload[];
  let ends: HookEndPayload[];
  let action: ReturnType<typeof vi.fn>;
  let unsubscribe: Array<() => void>;

  // 【補足】準備内容:
  //   1. 一時ディレクトリに「過去セッションの記録（previous-session.jsonl）」を 1 件置く
  //      （minSessions: 1 なので、AutoDream が実行条件を満たす）
  //   2. AutoDream が参照する Config のメソッドだけを持つ偽 Config を作る（メモリ有効・信頼済みフォルダ等）
  //   3. 常に 'visible-hook' を返す偽 HookPlanner と本物の HookRunner で HookEventHandler を組み立てる
  //   4. coreEvents の HookStart / HookEnd イベントを購読し、starts / ends に記録する
  //   5. initAutoDream(config) でサービスを初期化する
  beforeEach(async () => {
    vi.mocked(runForkedAgent).mockReset();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-dream-identity-'));
    vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(tempDir);
    const projectRoot = path.join(tempDir, 'project');
    const transcriptDir = getTranscriptProjectDir(projectRoot);
    await fs.mkdir(transcriptDir, { recursive: true });
    await fs.writeFile(
      path.join(transcriptDir, 'previous-session.jsonl'),
      '{}\n',
    );

    config = {
      isAutoMemoryEnabled: () => true,
      isAutoMemoryUserScopeEnabled: () => false,
      isAutoMemoryProjectScopeEnabled: () => true,
      isSdkMemoryRequestActive: () => false,
      isInteractive: () => true,
      isTrustedFolder: () => true,
      isAllHooksDisabled: () => false,
      canRunAsyncRewakeHooks: () => false,
      getDreamSettings: () => ({ enabled: true, minSessions: 1 }),
      getSessionId: () => 'foreground-session',
      getProjectRoot: () => projectRoot,
      getSessionArtifactProjectRoot: () => projectRoot,
      getWorkingDir: () => projectRoot,
      getActiveSessionTranscriptPath: () =>
        path.join(transcriptDir, 'foreground-session.jsonl'),
      getPermissionMode: () => 'default',
      getModel: () => 'dream-model',
      getProcessPermissionManager: () => undefined,
      getToolExecutor: () => undefined,
      getWorkspaceContext: () => ({ getDirectories: () => [projectRoot] }),
      storage: { getProjectMemoryTempDir: () => path.join(tempDir, 'memory') },
    } as unknown as Config;
    const registry = new ToolRegistry(config);
    config.getToolRegistry = () => registry;

    action = vi.fn(async (_input: HookInput) => ({
      hookSpecificOutput: {
        hookEventName: HookEventName.PostToolUse,
        additionalContext: 'hook still executed',
      },
    }));
    const hook: RuntimeHookConfig = {
      type: HookType.Runtime,
      name: 'visible-hook',
      source: ConfigSource.User,
      action,
    };
    const planner = {
      createExecutionPlan: (eventName: HookEventName) => ({
        eventName,
        hookConfigs: [hook],
        asyncHookConfigs: [],
        sequential: false,
      }),
    } as unknown as HookPlanner;
    handler = new HookEventHandler(
      { config, promptId: 'foreground-turn' } as AgentLoopContext,
      planner,
      new HookRunner(config),
      new HookAggregator(),
    );
    starts = [];
    ends = [];
    unsubscribe = [
      coreEvents.onSessionEvent(
        CoreEvent.HookStart,
        'foreground-session',
        (e) => starts.push(e),
      ),
      coreEvents.onSessionEvent(CoreEvent.HookEnd, 'foreground-session', (e) =>
        ends.push(e),
      ),
    ];
    initAutoDream(config);
  });

  afterEach(async () => {
    unsubscribe.forEach((off) => off());
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】ツール定義のスナップショット固定を検証する（ツール説明文の版 full / lean と、ツール無し empty の 3 通り）。
  //   1. executeAutoDream を呼んだ直後（await する前）に、親のツール定義が 1 回だけ取得されていること
  //   2. その後に親側のツール一覧を書き換えても（ツール追加 → 別の内容に差し替え）、
  //   3. フォークに渡された toolRegistry は最初のスナップショット（expected）のままであること
  //   4. フォーク用レジストリは agentContext 側のレジストリとは別インスタンスであること
  //   5. 起動元のリクエストセット ID（parentRequestSetId）が引き継がれること
  it.each(['full', 'lean', 'empty'] as const)(
    'binds the triggering %s tool snapshot before background work yields',
    async (bundle) => {
      const expected =
        bundle === 'empty'
          ? []
          : [
              {
                name: 'Edit',
                description: getReplaceDescription(bundle),
              },
              {
                name: 'Write',
                description: getWriteFileDescription(bundle),
              },
            ];
      let liveSchemas = [...expected];
      const getParentToolSchemas = vi.fn(() => liveSchemas);
      config.getParentToolSchemas = getParentToolSchemas;
      vi.mocked(runForkedAgent).mockResolvedValue({
        textContent: '',
        messages: [],
      } as never);
      initAutoDream(config);

      const pending = executeAutoDream(config, {
        prompt: 'foreground turn',
        response: 'done',
        messages: [],
        parentRequestSetId: 'triggering-request-set',
      });
      expect(getParentToolSchemas).toHaveBeenCalledTimes(1);
      // Simulate registry refresh and the next foreground request while the
      // background scan is pending. Neither may change this fork's surface.
      //
      // 日本語
      // バックグラウンドのスキャンが保留中の間に、ツールレジストリの更新と次の前景リクエストが
      // 起きた状況を再現する。どちらもこのフォークが使うツール群を変えてはならない。
      liveSchemas.push({ name: 'LaterTool', description: 'later tool' });
      liveSchemas = [
        { name: 'Edit', description: 'next request description' },
      ];
      await pending;

      expect(runForkedAgent).toHaveBeenCalledTimes(1);
      const options = vi.mocked(runForkedAgent).mock.calls[0]![0];
      expect(options.toolRegistry!.getSchema('new-model')).toEqual(expected);
      expect(options.agentContext!.toolRegistry).not.toBe(options.toolRegistry);
      expect(options.parentRequestSetId).toBe('triggering-request-set');
      expect(getParentToolSchemas).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】フックの識別情報の検証（フォークが成功する場合 false / 失敗する場合 true の 2 通り）。
  // 偽の runForkedAgent の中で:
  //   - getAgentContext()（AsyncLocalStorage 由来の「現在のエージェント情報」）を記録
  //   - setImmediate で一度イベントループを回して非同期境界をまたぎ、再度記録（同じ値が保たれるか）
  //   - PostToolUse フックを発火させる
  // 確認すること:
  //   - フックは実行され、フック入力に agent_id / agent_type: 'auto_dream' / tool_use_id が付く
  //   - HookStart / HookEnd イベントにも同じ agentId が付く
  //   - AutoDream 終了後（失敗時も）は getAgentContext() が undefined に戻る（識別情報が漏れない）
  //   - その後の前景のフック発火では agentId が付かない
  it.each([false, true])(
    'executes and tags hooks across async boundaries without leaking identity (fork fails: %s)',
    async (failFork) => {
      const identities: Array<ReturnType<typeof getAgentContext>> = [];
      let hookResult: AggregatedHookResult | undefined;
      vi.mocked(runForkedAgent).mockImplementation(async () => {
        identities.push(getAgentContext());
        await new Promise<void>((resolve) => setImmediate(resolve));
        identities.push(getAgentContext());
        hookResult = await handler.firePostToolUseEvent(
          'Read',
          { file_path: path.join(tempDir, 'memory', 'topic.md') },
          { content: 'memory' },
          'dream-call',
        );
        if (failFork) throw new Error('model failed');
        return {
          messages: [],
          textContent: '',
          totalUsage: cloneUsage(),
        };
      });

      await executeAutoDream(config, {
        prompt: 'hi',
        response: 'hello',
        messages: [],
      });

      expect(runForkedAgent).toHaveBeenCalledOnce();
      expect(hookResult?.success).toBe(true);
      expect(hookResult?.finalOutput?.getAdditionalContext()).toBe(
        'hook still executed',
      );
      expect(identities).toEqual([
        expect.objectContaining({
          agentId: expect.any(String),
          agentType: 'auto_dream',
        }),
        identities[0],
      ]);
      expect(action).toHaveBeenCalledOnce();
      expect(action.mock.calls[0][0]).toMatchObject({
        agent_id: identities[0]?.agentId,
        agent_type: 'auto_dream',
        tool_use_id: 'dream-call',
      });
      expect(starts).toHaveLength(1);
      expect(starts[0]).toMatchObject({ agentId: identities[0]?.agentId });
      expect(ends).toHaveLength(1);
      expect(ends[0]).toMatchObject({
        agentId: identities[0]?.agentId,
        success: true,
      });
      expect(getAgentContext()).toBeUndefined();

      await handler.firePostToolUseEvent('Read', {}, {}, 'foreground-call');
      expect(action).toHaveBeenCalledTimes(2);
      expect(starts[1].agentId).toBeUndefined();
      expect(ends[1].agentId).toBeUndefined();
    },
  );
});
