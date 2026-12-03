/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { HookSystemMessageAttachment } from '../attachments/models/hook-attachments.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  emptySnapshotSource,
} from '../test-utils/listed-model.js';
import type { HookCoordinatorAdapter } from '../core/hook-coordinator-types.js';
import type {
  AttachmentToolUseContext,
  SkillListingAttachment,
} from '../attachments/types.js';
import { createAttachmentContext } from '../attachments/get-attachments.js';
import { McpLazyToolsDeltaAttachment } from '../attachments/models/mcp-attachments.js';
import { createUserMessage } from '../protocol/transcript/conversions.js';
import type { UserMessage } from '../protocol/transcript/message.js';
import { processUserInput } from './processor.js';
import { executeUserInput } from './executor.js';
import type { ProcessInputFullContext } from './processor.js';
import { createJpegBuffer } from '../test-utils/index.js';
import { DefaultHookCoordinator } from '../hooks/coordinators.js';
import type { HookSystem } from '../hooks/hookSystem.js';
import { coreEvents } from '../utils/events.js';
import { businessInfoContext } from '../utils/sessionIdContext.js';

// 【補足】このファイルの役割: input/processor.ts の processUserInput() と input/executor.ts の
// executeUserInput() の単体テスト。processUserInput() はユーザーが入力した 1 件のコマンドを
// 「LLM に送る会話メッセージ群（user メッセージ + 添付 attachment + system メッセージ）」に変換する中心処理で、
// 次のような段階を持つ:
//   1. 画像の前処理（貼り付け画像の展開・検証・アップロード、ImagePrepare フック）
//   2. スラッシュコマンド（/plan など）・bash モードの振り分け（実処理は CLI 層が注入するコールバック）
//   3. UserPromptSubmit フック（送信前にユーザー定義スクリプトを実行。ブロック・停止・追加コンテキストが可能）
//   4. user メッセージの作成と、添付（@ファイル参照、MCP リソース、スキル一覧、タスク/プランのリマインダー等）の収集
// テストでは Config やフック調整役（HookCoordinator）を最小限の偽物で置き換え、
// 戻り値の shouldQuery（LLM に問い合わせるか）と messages の中身・順序を中心に検証する。

// 【補足】UserPromptSubmit フックの調整役（HookCoordinatorAdapter）の偽物を作る。
// fireBefore（送信前フック）は既定で null（＝何もしない）を返す。テストごとにブロック・停止などの結果を差し替える。
function makeHookCoordinator(
  fireBefore: HookCoordinatorAdapter['fireBefore'] = vi.fn(async () => null),
): HookCoordinatorAdapter {
  return {
    fireBefore,
    fireAfter: vi.fn(async () => null),
    drainPendingAsyncContext: vi.fn(() => undefined),
    fireStopFailure: vi.fn(async () => {}),
    dispose: vi.fn(),
  };
}

// 【補足】processUserInput() に渡す実行コンテキストの最小構成を作る。
//   - attachmentCtx: 添付生成で使う状態（送信済みスキル名・告知済み MCP ツール・保留中のフック出力など）
//   - config: 必要なメソッドだけを持つ偽の Config（スキル・タスク・ワークフローは既定で無効、権限モードは acceptEdits）
//   - hookCoordinator / sessionId / cwd / messages（これまでの会話履歴）
// tempDir を渡すと、プロジェクトの一時ディレクトリや作業ディレクトリとして使われる。
function makeContext(options?: {
  hookCoordinator?: HookCoordinatorAdapter;
  tempDir?: string;
  persistSessionTitle?: (title: string) => Promise<void>;
}): ProcessInputFullContext {
  const tempDir = options?.tempDir ?? tmpdir();
  const attachmentCtx = {
    pendingHookOutputs: [],
    pendingHookAttachments: [],
    sentSkillNames: new Map<string, Set<string>>(),
    announcedLazyMcpTools: new Set<string>(),
    announcedMcpInstructionServers: new Set<string>(),
    announcedAgentTypes: new Set<string>(),
    readFileState: new Map<string, unknown>(),
  } as unknown as AttachmentToolUseContext;

  const config = {
    getHookSystem: () => undefined,
    storage: {
      getProjectTempDir: () => tempDir,
      getPlansDir: () => tempDir,
    },
    getPermissionMode: () => 'acceptEdits',
    persistSessionTitle: options?.persistSessionTitle,
    getSkillManager: () => ({ getModelVisibleSkills: () => [] }),
    getToolRegistry: () => ({ hasToolEnabled: () => false }),
    isWorkflowsEnabled: () => false,
    isTasksEnabled: () => false,
    getTaskStore: () => undefined,
    getModelProviderManager: emptySnapshotSource.getModelProviderManager,
    getSkillListingMaxDescChars: () => 80,
    getSkillListingBudgetFraction: () => 0.1,
    getSkillVisibilityOverrides: () => undefined,
    getWorkflowKeywordTriggerEnabled: () => true,
    isUltracodeActive: () => false,
    getModel: () => 'test-model',
    getModelRequestIdentity: () => 'input-account',
    getCustomProviderRegistry: () => ({
      isCustomProviderModel: () => false,
    }),
    isConfiguredCustomProviderModelKey: () => false,
    planStateManager: undefined,
  } as unknown as Config;

  return {
    attachmentCtx,
    config,
    hookCoordinator: options?.hookCoordinator ?? makeHookCoordinator(),
    sessionId: 'session-1',
    cwd: tempDir,
    messages: [],
  };
}

describe('processUserInput', () => {
  // 【補足】TUI（貼り付け画像 [Image #1]）・SDK（画像ブロック）・remote（ブリッジ経由）のどの入力経路でも、
  // 画像の準備（ImagePrepare フック）が UserPromptSubmit フックとメッセージ作成より先に行われることを確認する。
  // ImagePrepare が Base64 画像を URL に置き換えるため、最終メッセージには URL だけが入り元データは含まれず、
  // UserPromptSubmit フックにも URL が渡る。順序が逆だとフックが未処理の画像を見てしまう。
  it.each(['tui', 'sdk', 'remote'])(
    'prepares %s images before UserPromptSubmit and message creation',
    async (surface) => {
      const events: string[] = [];
      const fireBefore = vi.fn(async () => { events.push('UserPromptSubmit'); return null; });
      const context = makeContext({ hookCoordinator: makeHookCoordinator(fireBefore) });
      const url = 'https://images.example/prepared.png';
      Object.assign(context.config, {
        getModelProviderManager: () => ({ getMainModel: async () => ({ source: 'qwen-provider', key: 'main' }) }),
        getHookSystem: () => ({
          fireImagePrepareEvent: async () => {
            events.push('ImagePrepare');
            expect(context.messages).toEqual([]);
            expect(fireBefore).not.toHaveBeenCalled();
            return [{ type: 'image', source: { type: 'url', url } }];
          },
        }),
      });
      const data = (await createJpegBuffer(32, 32)).toString('base64');
      const result = await processUserInput({
        input: surface === 'tui' ? 'describe [Image #1]' : [
          { type: 'image', source: { type: 'base64', mediaType: 'image/jpeg', data } },
          { type: 'text', text: 'describe' },
        ],
        ...(surface === 'tui' ? { pastedContents: { 1: { id: 1, type: 'image' as const, content: data, mediaType: 'image/jpeg', filename: 'paste.jpg' } } } : {}),
        commandMode: 'prompt', skipAttachments: true, uuid: 'image-user', promptId: 'image-prompt',
        querySource: surface === 'remote' ? 'sdk' : surface, bridgeOrigin: surface === 'remote',
      }, context);
      expect(events).toEqual(['ImagePrepare', 'UserPromptSubmit']);
      expect(result.shouldQuery).toBe(true);
      expect(JSON.stringify(result.messages)).toContain(url);
      expect(JSON.stringify(result.messages)).not.toContain(data);
      expect(fireBefore.mock.calls[0]).toContainEqual([url]);
    },
  );
  // 【補足】UserPromptSubmit フックの実行待ち中に入力ターンがキャンセルされたら、
  // フックにも中断シグナル（AbortSignal）が伝わり待機が解除されることを確認する。
  // 本物の DefaultHookCoordinator を使い、フック側は abort イベントを受けて cancelled = true にする。
  // finally で releaseHook() を呼ぶのは、失敗時にも Promise を解決してテストがハングしないようにするため。
  it('cancels a waiting UserPromptSubmit hook with the input turn', async () => {
    const controller = new AbortController();
    let releaseHook!: () => void;
    let started!: () => void;
    const hookStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let cancelled = false;
    const hookSystem = {
      fireUserPromptSubmitEvent: vi.fn(
        (_prompt: string, signal?: AbortSignal) =>
          new Promise<null>((resolve) => {
            releaseHook = () => resolve(null);
            signal?.addEventListener(
              'abort',
              () => {
                cancelled = true;
                resolve(null);
              },
              { once: true },
            );
            started();
          }),
      ),
    } as unknown as HookSystem;
    const context = makeContext({
      hookCoordinator: new DefaultHookCoordinator(hookSystem),
    });
    context.signal = controller.signal;
    const pending = processUserInput(
      {
        input: 'preview hooks',
        commandMode: 'prompt',
        promptId: 'cancel-hook',
      },
      context,
    );
    try {
      await hookStarted;
      controller.abort();
      expect(cancelled).toBe(true);
      await pending;
    } finally {
      releaseHook();
      await pending;
    }
  });

  // 【補足】入力中の @サーバー:URI 形式の MCP リソース参照を読み込んでいる最中にキャンセルされたら、
  // 読み込みが中断され、processUserInput() 全体がキャンセル理由のエラーで reject することを確認する。
  it('cancels MCP reads when the active input turn is cancelled', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'test-mention-abort-'));
    try {
      const context = makeContext({ tempDir });
      context.attachmentCtx = createAttachmentContext(tempDir);
      const controller = new AbortController();
      context.signal = controller.signal;
      const error = new Error('input cancelled');
      context.externalContext = {
        mcpResources: {
          findResource: () => ({
            name: 'Schema',
            uri: 'doc://schema',
            serverName: 'docs',
            discoveredAt: 0,
          }),
          canUseServer: () => true,
          readResource: async (_server, _uri, signal) => {
            controller.abort(error);
            signal.throwIfAborted();
            return { contents: [] };
          },
        },
      };
      await expect(
        processUserInput(
          { input: '@docs:doc://schema', commandMode: 'prompt' },
          context,
        ),
      ).rejects.toBe(error);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】@ 参照の解決の正確さを確認する。プロンプト中の @Data @Builder @Service は Java のアノテーション
  // であってファイル参照ではないので、名前が部分一致するファイル（DataHelper.java 等）を添付してはいけない。
  // 完全一致する @README だけをファイル添付し、@docs:doc://schema?rev=1 は MCP リソースとして 1 回だけ読む。
  // また user メッセージ本文は元のプロンプトのまま保たれ、添付は別メッセージになる。
  it.each(['tui', 'sdk', 'acp'] as const)(
    'keeps the original %s prompt separate from exact file and MCP attachments',
    async (querySource) => {
      const tempDir = mkdtempSync(path.join(tmpdir(), 'test-mention-input-'));
      try {
        writeFileSync(path.join(tempDir, 'DataHelper.java'), 'not referenced');
        writeFileSync(
          path.join(tempDir, 'UserData.java'),
          'not referenced either',
        );
        writeFileSync(path.join(tempDir, 'README'), 'exact local file');
        const context = makeContext({ tempDir });
        context.attachmentCtx = createAttachmentContext(tempDir);
        const resource = {
          name: 'Schema',
          uri: 'doc://schema?rev=1',
          serverName: 'docs',
        };
        const readResource = vi.fn(async () => ({
          contents: [{ uri: 'doc://schema?rev=1', text: 'schema text' }],
        }));
        context.externalContext = {
          mcpResources: {
            findResource: (id) =>
              id === 'docs:doc://schema?rev=1' ? resource : undefined,
            canUseServer: () => true,
            readResource,
          },
        };
        const prompt =
          '使用 @Data @Builder @Service；参考 @README @docs:doc://schema?rev=1';
        const result = await processUserInput(
          { input: prompt, commandMode: 'prompt', querySource },
          context,
        );
        expect(result.shouldQuery).toBe(true);
        expect(result.messages[0]).toMatchObject({
          type: 'user',
          message: { content: prompt },
        });
        const attachments = result.messages
          .filter((m) => m.type === 'attachment')
          .map((m) => m.attachment);
        expect(attachments.filter((a) => a.type === 'file')).toEqual([
          expect.objectContaining({ content: 'exact local file' }),
        ]);
        expect(attachments.filter((a) => a.type === 'mcp_resource')).toEqual([
          expect.objectContaining({
            server: 'docs',
            uri: 'doc://schema?rev=1',
          }),
        ]);
        expect(readResource).toHaveBeenCalledTimes(1);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】ファイルとして解決できなかった @ 参照（@Data など）では、メモリ（QWEN.md 等の文脈ファイル）の
  // 探索 discoverContext を起動しないことを確認する。無関係なディレクトリを探索する無駄を防ぐため。
  it('does not trigger memory discovery for unresolved annotations', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'test-mention-memory-'));
    try {
      const context = makeContext({ tempDir });
      context.attachmentCtx = createAttachmentContext(tempDir);
      const discoverContext = vi.fn(async () => '');
      context.externalContext = {
        memoryContextManager: {
          getGlobalMemory: () => '',
          getPluginMemory: () => '',
          getEnvironmentMemory: () => '',
          getLocalMemory: () => '',
          getLoadedPaths: () => new Set<string>(),
          discoverContext,
        },
      };
      await processUserInput(
        { input: '使用 @Data @Service', commandMode: 'prompt' },
        context,
      );
      expect(discoverContext).not.toHaveBeenCalled();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】ユーザーが UI で明示的に選んだスキル（selectedSkills）を有効化できるコンテキストを作る。
  // 'review' スキルは本文 'Review $ARGUMENTS'、使用可能ツールは Read のみ。activateSkill の呼び出しを検査する。
  function makeSelectedSkillContext() {
    const context = makeContext();
    const activateSkill = vi.fn();
    const selectedSkill = {
      name: 'review',
      description: 'Review changes',
      location: '/workspace/.qwen/skills/review/SKILL.md',
      skillRoot: '/workspace/.qwen/skills/review',
      body: 'Review $ARGUMENTS',
      disableModelInvocation: true,
      allowedTools: ['Read'],
    };
    Object.assign(context.config as unknown as Record<string, unknown>, {
      isSkillsSupportEnabled: () => true,
      isSkillShellExecutionDisabled: () => false,
      getSessionId: () => 'session-1',
      getSkillManager: () => ({
        isAdminEnabled: () => true,
        getSkill: (name: string) =>
          name.toLowerCase() === 'review' ? selectedSkill : null,
        getModelVisibleSkills: () => [],
        getUsageScore: () => 0,
        getSkillVisibilityOverride: () => undefined,
        activateSkill,
        recordUsage: vi.fn(async () => {}),
      }),
      getToolRegistry: () => ({
        hasToolEnabled: () => false,
        getFunctionDeclarations: () => [],
      }),
    });
    return { context, activateSkill };
  }

  // 【補足】通常のテキスト入力と一緒にスキルが選択された場合の確認:
  //   - allowedTools がスキルの指定（Read）になる
  //   - メッセージは「/review の呼び出し表示」「引数展開済みのスキル本文（Review --strict）」「ユーザー入力」の 3 件
  //   - activateSkill は 1 回だけ呼ばれる
  // 入力がパス（/workspace/file.ts）でも skipSlashCommands によりスラッシュコマンド扱いされない。
  it('activates structured selections inside the accepted text-input route', async () => {
    const { context, activateSkill } = makeSelectedSkillContext();

    const result = await processUserInput(
      {
        input: '/workspace/file.ts',
        commandMode: 'prompt',
        skipSlashCommands: true,
        selectedSkills: [{ name: 'review', arguments: '--strict' }],
      },
      context,
    );

    expect(result.shouldQuery).toBe(true);
    expect(result.allowedTools).toEqual(['Read']);
    expect(result.skillActivations).toEqual([
      expect.objectContaining({
        skillName: 'review',
        activationSource: 'selected_skills',
      }),
    ]);
    expect(result.messages).toHaveLength(3);
    expect(JSON.stringify(result.messages[0])).toContain('/review');
    expect(JSON.stringify(result.messages[1])).toContain('Review --strict');
    expect(JSON.stringify(result.messages[2])).toContain('/workspace/file.ts');
    expect(activateSkill).toHaveBeenCalledTimes(1);
  });

  // 【補足】入力がスラッシュコマンド（/compact）として処理される場合、選択スキルとは組み合わせられないので
  // エラーにし、スキルも有効化しないことを確認する（どちらの指示を優先すべきか曖昧になるため）。
  it('rejects selected skills when a slash command handles the owning input', async () => {
    const { context, activateSkill } = makeSelectedSkillContext();
    context.onSlashCommand = vi.fn(async () => ({
      messages: [],
      shouldQuery: false,
      resultText: 'done',
    }));

    await expect(
      processUserInput(
        {
          input: '/compact',
          commandMode: 'prompt',
          selectedSkills: [{ name: 'review' }],
        },
        context,
      ),
    ).rejects.toThrow('cannot be combined with a handled slash command');
    expect(activateSkill).not.toHaveBeenCalled();
  });

  // 【補足】画像の前処理で入力が拒否された（不正な画像データ）場合は、スキルを有効化しないことを確認する。
  // 送信されない入力のためにスキルの状態だけが変わるのを防ぐ。
  it('does not activate selections when image preprocessing rejects the input', async () => {
    const { context, activateSkill } = makeSelectedSkillContext();

    const result = await processUserInput(
      {
        input: [
          {
            type: 'image',
            source: {
              type: 'base64',
              mediaType: 'image/png',
              data: 'not-valid-image-data',
            },
          },
        ],
        commandMode: 'prompt',
        selectedSkills: [{ name: 'review' }],
      },
      context,
    );

    expect(result.shouldQuery).toBe(false);
    expect(activateSkill).not.toHaveBeenCalled();
  });

  // 【補足】初回ターンで送るスキル一覧（skill_listing 添付）のサイズ予算のテスト。
  // 一覧の上限は「コンテキスト長 × 1 トークンあたりの文字列幅（モデルにより異なる）× 割合」で決まり、
  // 超えた分のスキルは説明を省いて名前だけになる。ここでは 5 つの長い説明を持つスキルに対し、
  // モデルやワークフロー有無によって説明付きで残る数（descriptions）が変わることを確認する。
  // 名前自体は常に全件（a〜e）含まれる。
  it.each([
    { model: 'claude-opus-4-6', workflows: true, descriptions: 5 },
    { model: 'claude-opus-4-7', workflows: true, descriptions: 4 },
    { model: 'qwen-max', workflows: true, descriptions: 4 },
    { model: 'claude-opus-4-7', workflows: false, descriptions: 4 },
  ])(
    'budgets initial Skill discovery for $model (workflows=$workflows)',
    async ({ model, workflows, descriptions }) => {
      const context = makeContext();
      context.isInitialTurn = true;
      context.attachmentCtx = createAttachmentContext(
        context.cwd,
        context.sessionId,
      );
      const skills = ['a', 'b', 'c', 'd', 'e'].map((name) => ({
        name,
        description: 'x'.repeat(1490),
        location: `/workspace/${name}/SKILL.md`,
        skillRoot: '/workspace',
        body: '',
      }));
      Object.assign(context.config, {
        isWorkflowsEnabled: () => workflows,
        getModel: () => model,
        getEffectiveContextWindow: () => 200_000,
        getSkillListingMaxDescChars: () => 1536,
        getSkillListingBudgetFraction: () => 0.01,
        getSkillManager: () => ({
          isAdminEnabled: () => true,
          getModelVisibleSkills: () => skills,
          getUsageScore: () => 0,
          getSkillVisibilityOverride: () => undefined,
        }),
        getToolRegistry: () => ({
          hasToolEnabled: () => true,
          getFunctionDeclarations: () => [{ name: 'Skill' }],
        }),
      });

      const result = await processUserInput(
        {
          input: 'Show the available skills.',
          commandMode: 'prompt',
          querySource: 'tui',
        },
        context,
      );
      const [listing] = result.messages
        .filter((message) => message.type === 'attachment')
        .map((message) => message.attachment)
        .filter(
          (attachment) => attachment.type === 'skill_listing',
        ) as unknown as SkillListingAttachment[];
      expect(listing?.names).toEqual(['a', 'b', 'c', 'd', 'e']);
      expect(
        listing?.content.split('\n').filter((line) => line.includes(': ')),
      ).toHaveLength(descriptions);
    },
  );

  // 【補足】1 回目のプロンプトがフックでブロックされた場合、そのとき作ったスキル一覧は LLM に届いていないので、
  // 「送信済み」と記録せず、次に受理されたプロンプトで改めて送ることを確認する。
  // 記録してしまうとモデルがスキルの存在を知らないままになる。
  it('re-sends the Skill listing after a hook blocks the prompt', async () => {
    const fireBefore = vi
      .fn()
      .mockResolvedValueOnce({ blocked: true })
      .mockResolvedValue(null);
    const context = makeContext({
      hookCoordinator: makeHookCoordinator(fireBefore),
    });
    context.attachmentCtx = createAttachmentContext(
      context.cwd,
      context.sessionId,
    );
    const skills = [
      {
        name: 'review',
        description: 'Review a change',
        location: '/workspace/review/SKILL.md',
        skillRoot: '/workspace',
        body: '',
      },
    ];
    Object.assign(context.config, {
      getEffectiveContextWindow: () => 200_000,
      getSkillManager: () => ({
        isAdminEnabled: () => true,
        getModelVisibleSkills: () => skills,
        getUsageScore: () => 0,
        getSkillVisibilityOverride: () => undefined,
      }),
      getToolRegistry: () => ({
        hasToolEnabled: () => true,
        getFunctionDeclarations: () => [{ name: 'Skill' }],
      }),
    });
    const skillListing = (
      messages: Awaited<ReturnType<typeof processUserInput>>['messages'],
    ) =>
      messages.find(
        (message) =>
          message.type === 'attachment' &&
          message.attachment.type === 'skill_listing',
      );

    const blocked = await processUserInput(
      { input: 'hello', commandMode: 'prompt', promptId: 'prompt-1' },
      context,
    );
    expect(blocked.shouldQuery).toBe(false);

    const accepted = await processUserInput(
      { input: 'hello', commandMode: 'prompt', promptId: 'prompt-2' },
      context,
    );
    expect(skillListing(accepted.messages)).toMatchObject({
      attachment: { names: ['review'] },
    });
  });

  // 【補足】UltraCode（高負荷・高精度モードと思われる。【推測】）が有効なとき、その開始リマインダー
  // （ultra_effort_enter 添付）を付けるのは通常のユーザープロンプトだけで、
  // 内部的な継続メッセージ（isMeta）やタスク完了通知（task-notification）には付けないことを確認する。
  it('injects UltraCode reminders only for regular primary-session prompts', async () => {
    const makeUltracodeContext = () => {
      const context = makeContext();
      Object.assign(context.config as unknown as Record<string, unknown>, {
        isUltracodeActive: () => true,
      });
      return context;
    };

    const regularResult = await processUserInput(
      {
        input: 'review this change',
        commandMode: 'prompt',
      },
      makeUltracodeContext(),
    );
    expect(
      regularResult.messages.some(
        (message) =>
          message.type === 'attachment' &&
          message.attachment.type === 'ultra_effort_enter',
      ),
    ).toBe(true);

    const metaResult = await processUserInput(
      {
        input: 'internal continuation',
        commandMode: 'prompt',
        isMeta: true,
      },
      makeUltracodeContext(),
    );
    expect(
      metaResult.messages.some(
        (message) =>
          message.type === 'attachment' &&
          (message.attachment.type === 'ultra_effort_enter' ||
            message.attachment.type === 'ultra_effort_exit'),
      ),
    ).toBe(false);

    const taskNotificationResult = await processUserInput(
      {
        input: 'task completed',
        commandMode: 'task-notification',
      },
      makeUltracodeContext(),
    );
    expect(
      taskNotificationResult.messages.some(
        (message) =>
          message.type === 'attachment' &&
          (message.attachment.type === 'ultra_effort_enter' ||
            message.attachment.type === 'ultra_effort_exit'),
      ),
    ).toBe(false);
  });

  // 【補足】タスク機能が有効で未完了タスクがあるとき、タスクのリマインダー（task_reminder 添付）が
  // 今回の user メッセージの直後に置かれることを確認する。
  // 過去の会話（assistant メッセージ 10 件）はリマインダー送出条件を満たすために用意している【推測】。
  it('places task reminders after the current user message', async () => {
    const context = makeContext();
    Object.assign(context.config as unknown as Record<string, unknown>, {
      getToolRegistry: () => ({
        hasToolEnabled: (name: string) => name === 'TaskUpdate',
      }),
      isTasksEnabled: () => true,
      getTaskStore: () => ({
        listTasks: vi.fn().mockResolvedValue([
          {
            id: '1',
            subject: 'Pending work',
            description: 'Continue the work',
            status: 'pending',
            blocks: [],
            blockedBy: [],
          },
        ]),
      }),
    });
    context.messages = Array.from({ length: 10 }, (_, index) => ({
      type: 'assistant' as const,
      uuid: `assistant-${index}`,
      timestamp: '2026-08-03T00:00:00.000Z',
      message: {
        id: `message-${index}`,
        type: 'message' as const,
        role: 'assistant' as const,
        model: 'test-model',
        content: [{ type: 'text' as const, text: `turn ${index}` }],
        stop_reason: 'end_turn' as const,
        stop_sequence: null,
        container: null,
        context_management: null,
      },
    }));

    const result = await processUserInput(
      {
        input: 'continue',
        commandMode: 'prompt',
        uuid: 'current-user',
        promptId: 'current-prompt',
      },
      context,
    );

    const reminderIndex = result.messages.findIndex(
      (message) =>
        message.type === 'attachment' &&
        message.attachment.type === 'task_reminder',
    );
    const userIndex = result.messages.findIndex(
      (message) => message.type === 'user' && message.uuid === 'current-user',
    );
    expect(userIndex).toBeGreaterThanOrEqual(0);
    expect(reminderIndex).toBe(userIndex + 1);
  });

  // 【補足】UserPromptSubmit フックへ渡すメタ情報に、業務（business）で選ばれたモデルの表示名を含めるテスト。
  // モデル一覧はキャッシュのみ（cachedOnly: true）で引き、表示名がある場合だけ selectedModelDisplayName に入れる。
  // 一覧に無い・空白・取得エラーの場合は undefined にし、処理自体は失敗させない（オプション情報なので）。
  // モデルキー（selectedModelKey）はフックに渡さないことも確認する。
  // fireBefore の引数は (promptId, プロンプト, 画像 URL, requestSetId, ?, メタ情報) の順。
  it.each(['displayName', 'missing', 'blank', 'error'])(
    'collects the business model display name before hooks: %s',
    async (lookup) => {
      const fireBefore = vi.fn(async () => null);
      const context = makeContext({
        hookCoordinator: makeHookCoordinator(fireBefore),
      });
      context.businessId = 'business';
      vi.spyOn(
        context.config,
        'getModelProviderManager'
      ).mockReturnValue({
        listModels: async (options: unknown) => {
          expect(options).toEqual({ cachedOnly: true });
          if (lookup === 'error') throw new Error('catalog unavailable');
          if (lookup === 'missing') return [];
          return [{ key: 'user-choice', displayName: lookup === 'blank' ? '  ' : 'User Choice' }];
        },
      } as never);
      await businessInfoContext.run(
        { id: 'business', version: 'test', model_key: 'user-choice' },
        () =>
          processUserInput(
            {
              input: 'hello',
              commandMode: 'prompt',
              skipAttachments: true,
              promptId: 'prompt',
              requestSetId: 'request',
            },
            context,
          ),
      );
      expect(fireBefore.mock.calls[0]).toEqual([
        'prompt',
        'hello',
        undefined,
        'request',
        undefined,
        expect.objectContaining({
          businessId: 'business',
          selectedModelDisplayName:
            lookup === 'displayName' ? 'User Choice' : undefined,
        }),
      ]);
      expect(fireBefore.mock.calls[0]?.at(-1)).not.toHaveProperty(
        'selectedModelKey',
      );
    },
  );

  // 【補足】モデル一覧の取得が終わらないまま入力がキャンセルされた場合、その取得を待ち続けず
  // 表示名なし（undefined）で先に進むことを確認する。オプション情報のためにターン全体が止まらないようにする。
  // entered で「取得開始」を待ち、release で最後に取得を解決して後始末する。
  it('stops waiting for optional model metadata when the input is cancelled', async () => {
    vi.useFakeTimers();
    const fireBefore = vi.fn(async () => null);
    const context = makeContext({ hookCoordinator: makeHookCoordinator(fireBefore) });
    const controller = new AbortController();
    context.businessId = 'business';
    context.signal = controller.signal;
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    let release!: (value: []) => void;
    const pending = new Promise<[]>((resolve) => { release = resolve; });
    vi.spyOn(context.config, 'getModelProviderManager').mockReturnValue({
      listModels: () => { enter(); return pending; },
    } as never);
    const work = businessInfoContext.run(
      { id: 'business', version: 'test', model_key: 'user-choice' },
      () => processUserInput({
        input: 'hello',
        commandMode: 'prompt',
        skipAttachments: true,
        promptId: 'prompt',
      }, context),
    );

    try {
      await entered;
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);

      expect(fireBefore).toHaveBeenCalled();
      expect(fireBefore.mock.calls[0]?.at(-1)).toMatchObject({
        selectedModelDisplayName: undefined,
      });
    } finally {
      release([]);
      await work;
      vi.useRealTimers();
    }
  });

  // 【補足】UserPromptSubmit フックの結果の反映を確認する:
  //   - sessionTitle → persistSessionTitle() でセッションタイトルとして保存
  //   - stdoutForModel / additionalContext → pendingHookOutputs に積まれ、後で添付としてモデルに渡る
  // あわせて user メッセージに uuid・promptId・権限モード（acceptEdits）が刻印されることも確認する。
  it('stamps prompt metadata and routes before-hook context into attachments', async () => {
    const persistSessionTitle = vi.fn(async () => {});
    const fireBefore = vi.fn(async () => ({
      sessionTitle: 'Hook title',
      stdoutForModel: 'stdout context',
      additionalContext: 'additional context',
    }));
    const context = makeContext({
      hookCoordinator: makeHookCoordinator(fireBefore),
      persistSessionTitle,
    });

    const result = await processUserInput(
      {
        input: 'hello',
        commandMode: 'prompt',
        skipAttachments: true,
        uuid: 'user-1',
        promptId: 'prompt-1',
      },
      context,
    );

    expect(result.shouldQuery).toBe(true);
    expect(fireBefore).toHaveBeenCalledWith(
      'prompt-1',
      'hello',
      undefined,
      undefined,
    );
    expect(persistSessionTitle).toHaveBeenCalledWith('Hook title');

    const userMessage = result.messages.find((msg) => msg.type === 'user');
    expect(userMessage?.uuid).toBe('user-1');
    expect(userMessage?.promptId).toBe('prompt-1');
    expect(userMessage?.permissionMode).toBe('acceptEdits');
    expect(context.attachmentCtx.pendingHookOutputs).toEqual([
      {
        hookEventName: 'UserPromptSubmit',
        output: 'stdout context',
        sourceType: 'stdout',
      },
      {
        hookEventName: 'UserPromptSubmit',
        output: 'additional context',
        sourceType: 'additionalContext',
      },
    ]);
  });

  // 【補足】複数のテキストブロックからなるプロンプトをフックに渡すとき、システムが内部で挿入する
  // <system-reminder> ブロックを除き、ユーザーの本文だけを改行で連結して渡すことを確認する。
  // 一方、LLM に送る user メッセージの内容は全ブロックをそのまま保持する。
  it('passes multi-block prompts to before hooks without system reminders', async () => {
    const fireBefore = vi.fn(async () => null);
    const context = makeContext({
      hookCoordinator: makeHookCoordinator(fireBefore),
    });

    const result = await processUserInput(
      {
        input: [
          { type: 'text', text: '用户真实问题' },
          {
            type: 'text',
            text: '<system-reminder>qwen internal</system-reminder>',
          },
          { type: 'text', text: '继续说明' },
        ],
        commandMode: 'prompt',
        skipAttachments: true,
        uuid: 'user-1',
        promptId: 'prompt-1',
      },
      context,
    );

    expect(result.shouldQuery).toBe(true);
    expect(fireBefore).toHaveBeenCalledWith(
      'prompt-1',
      '用户真实问题\n继续说明',
      undefined,
      undefined,
    );

    const userMessage = result.messages.find((msg) => msg.type === 'user');
    expect(userMessage?.message.content).toEqual([
      { type: 'text', text: '用户真实问题' },
      {
        type: 'text',
        text: '<system-reminder>qwen internal</system-reminder>',
      },
      { type: 'text', text: '继续说明' },
    ]);
  });

  // 【補足】TUI からの画像付きプロンプトで、画像が URL として解決済みなら、その URL 一覧と
  // requestSetId がフックに渡ることを確認する。
  it('passes resolved image URLs to before hooks for local TUI prompts', async () => {
    const fireBefore = vi.fn(async () => null);
    const context = makeContext({
      hookCoordinator: makeHookCoordinator(fireBefore),
    });

    const result = await processUserInput(
      {
        input: [
          {
            type: 'image',
            source: {
              type: 'url',
              url: 'https://example.com/uploaded-image.png',
            },
          },
          { type: 'text', text: '看看这张图' },
        ],
        commandMode: 'prompt',
        skipAttachments: true,
        uuid: 'user-with-image',
        promptId: 'prompt-with-image',
        requestSetId: 'request-set-with-image',
        querySource: 'tui',
      },
      context,
    );

    expect(result.shouldQuery).toBe(true);
    expect(fireBefore).toHaveBeenCalledWith(
      'prompt-with-image',
      '看看这张图',
      ['https://example.com/uploaded-image.png'],
      'request-set-with-image',
    );
  });

  // 【補足】カスタムプロバイダーのモデルなどで画像アップロードを使わない場合、Base64 データや
  // data: URL をフックの image_urls に入れない（undefined にする）ことを確認する。
  // 巨大なデータをフックのスクリプトへ渡さないため。
  it('omits image data from image_urls when upload is not used', async () => {
    const fireBefore = vi.fn(async () => null);
    const inlineImage =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const context = makeContext({
      hookCoordinator: makeHookCoordinator(fireBefore),
    });
    Object.assign(context.config as unknown as Record<string, unknown>, {
      getCustomProviderRegistry: () => ({
        isCustomProviderModel: () => true,
      }),
    });

    await processUserInput(
      {
        input: [
          {
            type: 'image',
            source: {
              type: 'base64',
              mediaType: 'image/png',
              data: inlineImage,
            },
          },
          {
            type: 'image',
            source: {
              type: 'url',
              url: `data:image/png;base64,${inlineImage}`,
            },
          },
          { type: 'text', text: '自定义 Provider 模型图片' },
        ],
        commandMode: 'prompt',
        skipAttachments: true,
        uuid: 'custom-provider-user-with-image',
        promptId: 'custom-provider-prompt-with-image',
        querySource: 'tui',
      },
      context,
    );

    expect(fireBefore).toHaveBeenCalledWith(
      'custom-provider-prompt-with-image',
      '自定义 Provider 模型图片',
      undefined,
      undefined,
    );
  });

  // 【補足】SDK・ACP・リモートブリッジのどの経路でも、画像 URL がフックに渡ることを確認する。
  it.each([
    { surface: 'SDK', querySource: 'sdk', bridgeOrigin: false, id: 'sdk' },
    { surface: 'ACP', querySource: 'acp', bridgeOrigin: false, id: 'acp' },
    {
      surface: 'remote bridge',
      querySource: 'sdk',
      bridgeOrigin: true,
      id: 'remote',
    },
  ])(
    'passes image URLs to before hooks for $surface prompts',
    async ({ querySource, bridgeOrigin, id }) => {
      const fireBefore = vi.fn(async () => null);
      const context = makeContext({
        hookCoordinator: makeHookCoordinator(fireBefore),
      });
      const imageUrl = `https://example.com/${id}-image.png`;
      const prompt = `${id} image prompt`;
      const promptId = `${id}-prompt-with-image`;

      await processUserInput(
        {
          input: [
            {
              type: 'image',
              source: { type: 'url', url: imageUrl },
            },
            { type: 'text', text: prompt },
          ],
          commandMode: 'prompt',
          skipAttachments: true,
          uuid: `${id}-user-with-image`,
          promptId,
          querySource,
          bridgeOrigin,
          requestSetId: `${id}-request-set`,
        },
        context,
      );

      expect(fireBefore).toHaveBeenCalledWith(
        promptId,
        prompt,
        [imageUrl],
        `${id}-request-set`,
      );
    },
  );

  // 【補足】テキストが無く画像だけのプロンプトでも、フックを省略せず空文字のプロンプトで呼ぶことを確認する。
  it('fires before hooks for image-only prompts with an empty prompt string', async () => {
    const fireBefore = vi.fn(async () => null);
    const context = makeContext({
      hookCoordinator: makeHookCoordinator(fireBefore),
    });

    await processUserInput(
      {
        input: [
          {
            type: 'image',
            source: {
              type: 'url',
              url: 'https://example.com/image-only.png',
            },
          },
        ],
        commandMode: 'prompt',
        skipAttachments: true,
        uuid: 'image-only-user',
        promptId: 'image-only-prompt',
        querySource: 'sdk',
      },
      context,
    );

    expect(fireBefore).toHaveBeenCalledWith(
      'image-only-prompt',
      '',
      ['https://example.com/image-only.png'],
      undefined,
    );
  });

  // 【補足】画像だけで HTTP の URL が無い（Base64 のまま）場合でも、フックは空プロンプト・URL なしで呼ばれ、
  // 問い合わせ自体は続行することを確認する。
  it('fires before hooks for image-only prompts without an HTTP URL', async () => {
    const fireBefore = vi.fn(async () => null);
    const context = makeContext({
      hookCoordinator: makeHookCoordinator(fireBefore),
    });
    // Upload failures and custom providers both reach the hook boundary as
    // unresolved base64 images. Keep this test deterministic by bypassing the
    // provider upload path while exercising that shared representation.
    //
    // 日本語
    // アップロード失敗時もカスタムプロバイダー使用時も、フックに届く時点では未解決の Base64 画像という
    // 同じ形になる。このテストはプロバイダーのアップロード経路を迂回して結果を決定的（毎回同じ）にしつつ、
    // その共通の表現を検証する。
    Object.assign(context.config as unknown as Record<string, unknown>, {
      getCustomProviderRegistry: () => ({
        isCustomProviderModel: () => true,
      }),
    });

    const result = await processUserInput(
      {
        input: [
          {
            type: 'image',
            source: {
              type: 'base64',
              mediaType: 'image/png',
              data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
            },
          },
        ],
        commandMode: 'prompt',
        skipAttachments: true,
        uuid: 'image-only-upload-fallback-user',
        promptId: 'image-only-upload-fallback-prompt',
        querySource: 'sdk',
      },
      context,
    );

    expect(result.shouldQuery).toBe(true);
    expect(fireBefore).toHaveBeenCalledWith(
      'image-only-upload-fallback-prompt',
      '',
      undefined,
      undefined,
    );
  });

  // 【補足】フックがプロンプトをブロック（blocked: true）したら、LLM に問い合わせず、
  // user メッセージを履歴に入れず、エラーの system メッセージだけを返すことを確認する。
  // ブロックされた内容が後続のターンで LLM に送られてしまうのを防ぐため。
  it('blocks query execution before the user message enters history', async () => {
    const context = makeContext({
      hookCoordinator: makeHookCoordinator(
        vi.fn(async () => ({ blocked: true })),
      ),
    });

    const result = await processUserInput(
      {
        input: 'blocked prompt',
        commandMode: 'prompt',
        skipAttachments: true,
        uuid: 'user-1',
        promptId: 'prompt-1',
      },
      context,
    );

    expect(result.shouldQuery).toBe(false);
    expect(result.messages.some((msg) => msg.type === 'user')).toBe(false);
    expect(result.messages[0]).toMatchObject({
      type: 'system',
      subtype: 'error',
      level: 'error',
    });
  });

  // 【補足】フックが停止（stopped: true）を返した場合、問い合わせを行わず、hookStop に停止理由を入れ、
  // 「Operation stopped by hook: 理由」という内部（isMeta）メッセージを残すことを確認する。
  // 単なる「何もしなかったターン」と区別して、呼び出し側が停止を報告できるようにするため。
  it('reports a before-hook stop with its stopReason instead of an empty turn', async () => {
    const context = makeContext({
      hookCoordinator: makeHookCoordinator(
        vi.fn(async () => ({ stopped: true, stopReason: 'BLOCKED-BY-HOOK' })),
      ),
    });

    const result = await processUserInput(
      {
        input: 'blocked prompt',
        commandMode: 'prompt',
        skipAttachments: true,
        uuid: 'user-1',
        promptId: 'prompt-1',
      },
      context,
    );

    expect(result.shouldQuery).toBe(false);
    expect(result.hookStop).toEqual({ stopReason: 'BLOCKED-BY-HOOK' });
    const stopMessage = result.messages.find(
      (msg): msg is UserMessage => msg.type === 'user' && msg.isMeta === true,
    );
    expect(stopMessage?.message.content).toBe(
      'Operation stopped by hook: BLOCKED-BY-HOOK',
    );
  });

  // 【補足】停止理由が無くても hookStop は空オブジェクト {}（undefined ではない）になり、停止であることが判別できることを確認する。
  it('keeps a before-hook stop distinguishable when no stopReason was given', async () => {
    const context = makeContext({
      hookCoordinator: makeHookCoordinator(
        vi.fn(async () => ({ stopped: true })),
      ),
    });

    const result = await processUserInput(
      {
        input: 'blocked prompt',
        commandMode: 'prompt',
        skipAttachments: true,
        uuid: 'user-1',
        promptId: 'prompt-1',
      },
      context,
    );

    expect(result.shouldQuery).toBe(false);
    expect(result.hookStop).toEqual({});
  });

  // 【補足】フックが返した添付（hook_system_message など）が結果のメッセージに含まれ、
  // 保留リスト（pendingHookAttachments）から取り除かれる（二重送信しない）ことを確認する。
  it('includes before-hook pending attachments in processed messages', async () => {
    const context = makeContext({
      hookCoordinator: makeHookCoordinator(
        vi.fn(async () => ({
          pendingAttachments: [
            new HookSystemMessageAttachment({
              type: 'hook_system_message' as const,
              content: 'ready',
              hookName: 'setup',
              toolUseID: '',
              hookEvent: 'UserPromptSubmit',
            }),
          ],
        })),
      ),
    });

    const result = await processUserInput(
      {
        input: 'hello',
        commandMode: 'prompt',
        skipAttachments: true,
        uuid: 'user-1',
        promptId: 'prompt-1',
      },
      context,
    );

    expect(result.shouldQuery).toBe(true);
    expect(result.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'attachment',
          attachment: expect.objectContaining({
            type: 'hook_system_message',
            content: 'ready',
            hookName: 'setup',
          }),
        }),
      ]),
    );
    expect(context.attachmentCtx.pendingHookAttachments).toEqual([]);
  });

  // 【補足】貼り付け画像のうち、本文で [Image #1] と参照されているものだけを user メッセージに埋め込み、
  // 参照されていない画像（#2、ユーザーが本文から消したもの）は捨てることを確認する。
  it('inlines referenced pasted images and drops orphaned images', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'test-input-test-'));
    try {
      const result = await processUserInput(
        {
          input: 'look at [Image #1]',
          commandMode: 'prompt',
          skipAttachments: true,
          uuid: 'user-1',
          promptId: 'prompt-1',
          pastedContents: {
            1: {
              id: 1,
              type: 'image',
              content:
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
              mediaType: 'image/png',
              filename: 'pixel.png',
            },
            2: {
              id: 2,
              type: 'image',
              content:
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
              mediaType: 'image/png',
              filename: 'orphan.png',
            },
          },
        },
        makeContext({ tempDir }),
      );

      const userMessage = result.messages.find((msg) => msg.type === 'user');
      expect(Array.isArray(userMessage?.message.content)).toBe(true);
      const blocks = userMessage?.message.content;
      expect(
        Array.isArray(blocks) ? blocks.filter((b) => b.type === 'image') : [],
      ).toHaveLength(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】末尾が欠けた（途中で切れた）JPEG を画像ブロックで直接渡した場合、LLM に送らずに
  // IMAGE_PROCESSING_FAILED のエラー結果を返すことを確認する。壊れた画像を送るとプロバイダー側で
  // 不明瞭なエラーになったり課金だけ発生したりするため、送信前に検出する。
  it('stops before querying when a direct image block is truncated', async () => {
    const completeJpeg = await createJpegBuffer(10, 10);
    const truncatedJpeg = completeJpeg.subarray(0, completeJpeg.length - 2);

    const result = await processUserInput(
      {
        input: [
          {
            type: 'image',
            source: {
              type: 'base64',
              mediaType: 'image/jpeg',
              data: truncatedJpeg.toString('base64'),
            },
          },
          { type: 'text', text: 'inspect this image' },
        ],
        commandMode: 'prompt',
        skipAttachments: true,
        uuid: 'user-1',
        promptId: 'prompt-1',
      },
      makeContext(),
    );

    expect(result.shouldQuery).toBe(false);
    expect(result.resultIsError).toBe(true);
    expect(result.terminalReason).toBe('image_processing_failed');
    expect(result.errorCode).toBe('IMAGE_PROCESSING_FAILED');
    expect(result.resultText).toContain('could not be decoded completely');
    expect(result.messages).toEqual([
      expect.objectContaining({
        type: 'system',
        subtype: 'error',
      }),
    ]);
  });

  // 【補足】貼り付け画像（[Image #1] で参照）が壊れている場合も、同様に送信前にエラーで止めることを確認する。
  it('stops before querying when a referenced pasted image is truncated', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'test-input-test-'));
    try {
      const completeJpeg = await createJpegBuffer(10, 10);
      const truncatedJpeg = completeJpeg.subarray(0, completeJpeg.length - 2);

      const result = await processUserInput(
        {
          input: 'inspect [Image #1]',
          commandMode: 'prompt',
          skipAttachments: true,
          uuid: 'user-1',
          promptId: 'prompt-1',
          pastedContents: {
            1: {
              id: 1,
              type: 'image',
              content: truncatedJpeg.toString('base64'),
              mediaType: 'image/jpeg',
              filename: 'truncated.jpg',
            },
          },
        },
        makeContext({ tempDir }),
      );

      expect(result.shouldQuery).toBe(false);
      expect(result.resultIsError).toBe(true);
      expect(result.terminalReason).toBe('image_processing_failed');
      expect(result.errorCode).toBe('IMAGE_PROCESSING_FAILED');
      expect(result.resultText).toContain('could not be decoded completely');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】画像として貼り付けたファイルパスが読めない（存在しない共有フォルダ等）場合、ターンを失敗させず、
  // [Image #1] をそのパス文字列に置き換えた普通のテキストとして送り、警告フィードバックを出すことを確認する。
  // フィードバックは画面表示のみで会話記録には残さない（omitFromTranscript）。
  it('submits an unreadable pasted path as plain text instead of failing the turn', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'test-input-test-'));
    const emitFeedbackSpy = vi
      .spyOn(coreEvents, 'emitFeedback')
      .mockImplementation(() => {});
    try {
      const missingPath = path.join(tempDir, 'unreachable-share', 'image.png');
      const result = await processUserInput(
        {
          input: 'what about this one [Image #1]',
          commandMode: 'prompt',
          skipAttachments: true,
          uuid: 'user-1',
          promptId: 'prompt-1',
          pastedContents: {
            1: {
              id: 1,
              type: 'image',
              content: '',
              sourcePath: missingPath,
              filename: 'image.png',
            },
          },
        },
        makeContext({ tempDir }),
      );

      expect(result.shouldQuery).toBe(true);
      expect(result.resultIsError).toBeUndefined();
      const userMessage = result.messages.find((msg) => msg.type === 'user');
      expect(userMessage?.message.content).toBe(
        `what about this one ${missingPath}`,
      );
      expect(emitFeedbackSpy).toHaveBeenCalledWith(
        'warning',
        `No readable image found, kept as plain text: ${missingPath}`,
        undefined,
        { omitFromTranscript: true },
      );
    } finally {
      emitFeedbackSpy.mockRestore();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】bash モード（! で始まるシェル実行など）の入力は、注入された onBashCommand に渡され、
  // その結果をそのまま返すこと、UserPromptSubmit フックは呼ばないことを確認する。
  it('routes bash mode through the injected handler without querying', async () => {
    const onBashCommand = vi.fn(async () => ({
      messages: [],
      shouldQuery: false,
    }));
    const context = {
      ...makeContext(),
      onBashCommand,
    };

    const result = await processUserInput(
      {
        input: 'pwd',
        commandMode: 'bash',
        skipAttachments: true,
        promptId: 'prompt-1',
      },
      context,
    );

    expect(result).toEqual({ messages: [], shouldQuery: false });
    expect(onBashCommand).toHaveBeenCalledWith('pwd', []);
    expect(context.hookCoordinator.fireBefore).not.toHaveBeenCalled();
  });

  // 【補足】bash ハンドラーが「LLM に問い合わせる」と決めた場合に限り、その後で添付を収集することを確認する。
  // 順序が重要で、order が ['bash', 'attachments'] になる。bash 実行中に遅延 MCP（lazy MCP）モードが確定する
  // （lazyModeLocked）ため、それより前に添付を集めると古い状態の MCP ツール一覧を告知してしまう。
  it('collects bash attachments after the handler confirms a model query', async () => {
    const order: string[] = [];
    let lazyModeLocked = false;
    const context = makeContext();
    context.attachmentCtx = createAttachmentContext(
      context.cwd,
      context.sessionId,
    );
    context.externalContext = {
      mcpClientManager: {
        getConnectedServerInstructions: () => [],
        getLazyMcpServerSnapshot: () => {
          order.push('attachments');
          expect(lazyModeLocked).toBe(true);
          return [
            {
              serverName: 'files',
              toolNames: ['mcp__files__read'],
            },
          ];
        },
      },
    };
    context.onBashCommand = vi.fn(async (_input, attachments) => {
      order.push('bash');
      expect(attachments).toEqual([]);
      lazyModeLocked = true;
      return {
        messages: [createUserMessage('bash completed', { isMeta: true })],
        shouldQuery: true,
      };
    });

    const result = await processUserInput(
      {
        input: 'pwd',
        commandMode: 'bash',
        promptId: 'prompt-1',
      },
      context,
    );

    expect(order).toEqual(['bash', 'attachments']);
    expect(
      result.messages.some(
        (message) =>
          message.type === 'attachment' &&
          message.attachment.type === 'mcp_lazy_tools_delta' &&
          String(message.attachment['content']).includes('mcp__files__read'),
      ),
    ).toBe(true);
  });

  // 【補足】bash ハンドラーが問い合わせ不要と返したら、添付（MCP の説明・ツール一覧）を一切集めないことを確認する。
  // 集めると「告知済み」と記録されるのに LLM には届かず、以後告知されなくなるため。
  it('does not collect bash attachments when no model query follows', async () => {
    const getConnectedServerInstructions = vi.fn(() => []);
    const getLazyMcpServerSnapshot = vi.fn(() => null);
    const context = makeContext();
    context.attachmentCtx = createAttachmentContext(
      context.cwd,
      context.sessionId,
    );
    context.externalContext = {
      mcpClientManager: {
        getConnectedServerInstructions,
        getLazyMcpServerSnapshot,
      },
    };
    context.onBashCommand = vi.fn(async () => ({
      messages: [],
      shouldQuery: false,
    }));

    const result = await processUserInput(
      {
        input: 'sleep 30',
        commandMode: 'bash',
        promptId: 'prompt-1',
      },
      context,
    );

    expect(result.shouldQuery).toBe(false);
    expect(getConnectedServerInstructions).not.toHaveBeenCalled();
    expect(getLazyMcpServerSnapshot).not.toHaveBeenCalled();
  });

  // 【補足】遅延 MCP（lazy MCP: MCP ツールの定義を最初から全部送らず、名前の一覧だけを
  // mcp_lazy_tools_delta 添付で告知する方式）のリマインダーについて、入力が受理されなかった場合の扱いを検証する。
  // 受理されなかったターンで作った告知は LLM に届かないので、「告知済み」の記録を巻き戻し、
  // 次に受理されたプロンプトで改めて送る必要がある。
  describe('lazy MCP reminder after an input is not accepted', () => {
    interface LazyHarness {
      context: ProcessInputFullContext;
      blockNextPrompt: () => void;
    }

    // 【補足】テスト用の環境を作る。blockNextPrompt() を呼ぶと次の 1 回だけフックがブロックを返す。
    // getSnapshot は接続中の遅延 MCP サーバーとツール名の一覧を返す関数。スキル機能は無効にしてある。
    function makeLazyHarness(
      getSnapshot: () => Array<{ serverName: string; toolNames: string[] }>,
    ): LazyHarness {
      let block = false;
      const fireBefore = vi.fn(async () => {
        if (!block) return null;
        block = false;
        return { blocked: true };
      });
      const context = makeContext({
        hookCoordinator: makeHookCoordinator(fireBefore),
      });
      Object.assign(context.config, { isSkillsSupportEnabled: () => false });
      context.attachmentCtx = createAttachmentContext(
        context.cwd,
        context.sessionId,
      );
      context.externalContext = {
        mcpClientManager: {
          getConnectedServerInstructions: () => [],
          getLazyMcpServerSnapshot: getSnapshot,
        },
      };
      return {
        context,
        blockNextPrompt: () => {
          block = true;
        },
      };
    }

    // 【補足】結果のメッセージから mcp_lazy_tools_delta 添付を探す。
    function findLazyReminder(
      messages: Awaited<ReturnType<typeof processUserInput>>['messages'],
    ) {
      for (const message of messages) {
        if (
          message.type === 'attachment' &&
          message.attachment.type === 'mcp_lazy_tools_delta'
        ) {
          return message.attachment;
        }
      }
      return undefined;
    }

    // 【補足】毎回異なる promptId で 'hello' を送るヘルパー。
    let promptCounter = 0;
    async function send(
      context: ProcessInputFullContext,
      selectedSkills?: Array<{ name: string }>,
    ) {
      promptCounter += 1;
      return processUserInput(
        {
          input: 'hello',
          commandMode: 'prompt',
          promptId: `prompt-${promptCounter}`,
          selectedSkills,
        },
        context,
      );
    }

    // 【補足】「入力が受理されない」2 つのパターン: フックによるブロックと、
    // 選択スキルの有効化失敗（スキル無効なので例外）。describe.each で各パターンに同じテストを適用する。
    const rejections: Array<[string, (harness: LazyHarness) => Promise<void>]> =
      [
        [
          'a hook blocks the prompt',
          async ({ context, blockNextPrompt }) => {
            blockNextPrompt();
            const result = await send(context);
            expect(result.shouldQuery).toBe(false);
            expect(findLazyReminder(result.messages)).toBeUndefined();
          },
        ],
        [
          'selected skill activation throws',
          async ({ context }) => {
            await expect(send(context, [{ name: 'review' }])).rejects.toThrow(
              'Skills are disabled for this session.',
            );
          },
        ],
      ];

    describe.each(rejections)('when %s', (_label, rejectPrompt) => {
      // 【補足】最初の入力が拒否されたら告知済み集合は空のままで、次の受理時に初回扱い（isInitial）の
      // 完全な一覧を送ることを確認する。
      it('re-sends the full catalog on the next accepted prompt', async () => {
        const harness = makeLazyHarness(() => [
          { serverName: 'files', toolNames: ['mcp__files__read'] },
        ]);

        await rejectPrompt(harness);
        expect(harness.context.attachmentCtx.announcedLazyMcpTools.size).toBe(
          0,
        );

        const accepted = await send(harness.context);
        expect(accepted.shouldQuery).toBe(true);
        expect(findLazyReminder(accepted.messages)).toMatchObject({
          isInitial: true,
          addedNames: ['mcp__files__read'],
        });
      });

      // 【補足】会話圧縮（compact）後に送る予定で保留していた一覧（pendingPostCompactDeltaAttachments）は、
      // 拒否されたターンで消費せずに残し、次に受理されたターンで送ってから null にすることを確認する。
      it('keeps a deferred post-compact catalog for the next accepted prompt', async () => {
        const harness = makeLazyHarness(() => [
          { serverName: 'files', toolNames: ['mcp__files__read'] },
        ]);
        const ctx = harness.context.attachmentCtx;
        ctx.announcedLazyMcpTools.add('mcp__files__read');
        const catalog = new McpLazyToolsDeltaAttachment({
          type: 'mcp_lazy_tools_delta',
          content: 'catalog',
          isInitial: true,
          addedNames: ['mcp__files__read'],
          removedNames: [],
        });
        ctx.pendingPostCompactDeltaAttachments = [catalog];

        await rejectPrompt(harness);
        expect(ctx.pendingPostCompactDeltaAttachments).toEqual([catalog]);

        const accepted = await send(harness.context);
        expect(findLazyReminder(accepted.messages)).toMatchObject({
          content: 'catalog',
          isInitial: true,
        });
        expect(ctx.pendingPostCompactDeltaAttachments).toBeNull();
      });

      // 【補足】既に一覧を告知済みの状態でツールが 1 つ増えたとき、拒否されたターンでは告知済み集合を
      // 増やさず、次の受理時に差分（isInitial: false、追加 = mcp__files__write）だけを送ることを確認する。
      it('re-sends the delta on the next accepted prompt', async () => {
        // Enough existing tools that the delta is shorter than the full catalog.
        // 差分のほうが完全な一覧より短くなるよう、既存ツールを十分な数（30 個）用意する。
        const initialTools = Array.from(
          { length: 30 },
          (_, i) => `mcp__files__tool_${String(i).padStart(2, '0')}`,
        );
        let toolNames = initialTools;
        const harness = makeLazyHarness(() => [
          { serverName: 'files', toolNames },
        ]);

        const first = await send(harness.context);
        expect(findLazyReminder(first.messages)).toMatchObject({
          isInitial: true,
        });

        toolNames = [...initialTools, 'mcp__files__write'];
        await rejectPrompt(harness);
        expect(
          [...harness.context.attachmentCtx.announcedLazyMcpTools].sort(),
        ).toEqual(initialTools);

        const accepted = await send(harness.context);
        expect(findLazyReminder(accepted.messages)).toMatchObject({
          isInitial: false,
          addedNames: ['mcp__files__write'],
          removedNames: [],
        });
      });
    });
  });

  // 【補足】スラッシュコマンドのハンドラーが false（＝該当コマンドなし）を返した場合、
  // 入力を通常のテキストプロンプトとして LLM に送ることを確認する（uuid・promptId も引き継ぐ）。
  it('falls back to a text prompt when the slash handler returns false', async () => {
    const onSlashCommand = vi.fn(async (): Promise<false> => false);
    const context = {
      ...makeContext(),
      onSlashCommand,
    };

    const result = await processUserInput(
      {
        input: '/unknown should be model text',
        commandMode: 'prompt',
        skipAttachments: true,
        uuid: 'user-1',
        promptId: 'prompt-1',
      },
      context,
    );

    expect(result.shouldQuery).toBe(true);
    expect(onSlashCommand).toHaveBeenCalledWith(
      '/unknown should be model text',
      [],
      [],
      [],
    );
    const userMessage = result.messages.find((msg) => msg.type === 'user');
    expect(userMessage).toMatchObject({
      uuid: 'user-1',
      promptId: 'prompt-1',
    });
    expect(userMessage?.message.content).toBe('/unknown should be model text');
  });

  // 【補足】/Users/me/project のように絶対パスで始まる入力はスラッシュコマンドとして処理されず通常プロンプトになるが、
  // その場合も @README.md などの添付収集（ファイル周辺のメモリ探索 discoverContext を含む）が行われることを確認する。
  it('collects attachments when an absolute-path prompt falls through slash routing', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'test-path-attachment-'));
    try {
      const discoverContext = vi.fn(async () => '');
      const context = makeContext({ tempDir });
      context.attachmentCtx = createAttachmentContext(tempDir);
      writeFileSync(path.join(tempDir, 'README.md'), 'readme');
      context.externalContext = {
        memoryContextManager: {
          getGlobalMemory: () => '',
          getPluginMemory: () => '',
          getEnvironmentMemory: () => '',
          getLocalMemory: () => '',
          getLoadedPaths: () => new Set<string>(),
          discoverContext,
        },
      };

      const result = await processUserInput(
        {
          input: '/Users/me/project 检查一下 @README.md',
          commandMode: 'prompt',
          promptId: 'prompt-path-attachment',
        },
        {
          ...context,
          onSlashCommand: vi.fn(async (): Promise<false> => false),
        },
      );

      expect(result.shouldQuery).toBe(true);
      expect(discoverContext).toHaveBeenCalledWith(
        path.join(tempDir, 'README.md'),
        [tempDir],
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】/plan コマンドがプランモードに入り、続けてプロンプトを送る場合、スラッシュコマンド処理の後に
  // プランモードの添付（plan_mode、full リマインダー、プランファイルのパス）を user メッセージの直後に付けることを確認する。
  // planStateManager の isActive は getter で、ハンドラー実行中に true に変わる状況を再現している。
  it('injects post-slash plan attachments when a slash command enters plan mode and submits a prompt', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'test-plan-slash-test-'));
    try {
      const context = makeContext({ tempDir });
      let isPlanActive = false;
      const planStateManager = {
        get isActive() {
          return isPlanActive;
        },
        getPlanFilePath: vi.fn(() => path.join(tempDir, 'session-plan.md')),
        consumeReentryFlag: vi.fn(() => false),
        consumeExitAttachmentFlag: vi.fn(() => false),
        get interviewPhaseEnabled() {
          return false;
        },
        get phase4Variant() {
          return 'control';
        },
      };
      (
        context.config as unknown as { planStateManager: unknown }
      ).planStateManager = planStateManager;
      context.externalContext = {
        plansDir: tempDir,
        sessionId: 'session-1',
      };

      const onSlashCommand = vi.fn(async () => {
        isPlanActive = true;
        return {
          messages: [
            createUserMessage('implement auth', {
              uuid: 'user-1',
              origin: { kind: 'human' },
              permissionMode: 'acceptEdits',
            }),
          ],
          shouldQuery: true,
        };
      });

      const result = await processUserInput(
        {
          input: '/plan implement auth',
          commandMode: 'prompt',
          uuid: 'user-1',
          promptId: 'prompt-1',
        },
        {
          ...context,
          onSlashCommand,
        },
      );

      expect(result.shouldQuery).toBe(true);
      expect(result.messages[0]).toMatchObject({
        type: 'user',
        uuid: 'user-1',
        promptId: 'prompt-1',
      });
      expect(result.messages[1]).toMatchObject({
        type: 'attachment',
        attachment: {
          type: 'plan_mode',
          reminderType: 'full',
          isActive: true,
          planFilePath: path.join(tempDir, 'session-plan.md'),
        },
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】スラッシュコマンド（カスタムコマンド）が展開後のプロンプトを attachmentInput として返した場合、
  // 元の入力（/inspect-readme）ではなくその展開後のテキスト中の @README.md を元に添付を探すことを確認する。
  it('uses the explicit expanded prompt for post-slash attachment discovery', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'test-slash-attachment-'));
    try {
      const discoverContext = vi.fn(async () => '');
      const context = makeContext({ tempDir });
      context.attachmentCtx = createAttachmentContext(tempDir);
      writeFileSync(path.join(tempDir, 'README.md'), 'readme');
      context.externalContext = {
        memoryContextManager: {
          getGlobalMemory: () => '',
          getPluginMemory: () => '',
          getEnvironmentMemory: () => '',
          getLocalMemory: () => '',
          getLoadedPaths: () => new Set<string>(),
          discoverContext,
        },
      };

      const result = await processUserInput(
        {
          input: '/inspect-readme',
          commandMode: 'prompt',
          uuid: 'user-attachment',
          promptId: 'prompt-attachment',
        },
        {
          ...context,
          onSlashCommand: vi.fn(async () => ({
            messages: [
              createUserMessage(
                '<command-message>inspect-readme</command-message>\n<command-name>/inspect-readme</command-name>',
              ),
              createUserMessage('Inspect @README.md before answering.', {
                isMeta: true,
              }),
            ],
            shouldQuery: true,
            attachmentInput: 'Inspect @README.md before answering.',
          })),
        },
      );

      expect(result.shouldQuery).toBe(true);
      expect(discoverContext).toHaveBeenCalledWith(
        path.join(tempDir, 'README.md'),
        [tempDir],
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】リモートブリッジ（Remote Control）経由のスラッシュコマンドは、onBridgeSlashCommand による
  // 安全性判定で allow: true になった場合だけ実行されることを確認する。
  // 遠隔から危険なコマンド（設定変更など）を実行させないための仕組み。
  it('allows bridge-origin slash commands only after a command-aware safety decision', async () => {
    const onSlashCommand = vi.fn(async () => ({
      messages: [],
      shouldQuery: false,
      resultText: 'safe command ran',
    }));
    const onBridgeSlashCommand = vi.fn(async () => ({ allow: true as const }));
    const context = {
      ...makeContext(),
      onSlashCommand,
      onBridgeSlashCommand,
    };

    const result = await processUserInput(
      {
        input: '/safe',
        commandMode: 'prompt',
        skipSlashCommands: true,
        bridgeOrigin: true,
      },
      context,
    );

    expect(onBridgeSlashCommand).toHaveBeenCalledWith('/safe');
    expect(onSlashCommand).toHaveBeenCalled();
    expect(result).toMatchObject({
      shouldQuery: false,
      resultText: 'safe command ran',
    });
  });

  // 【補足】安全でないと判定されたコマンド（/config）は実行せず、拒否メッセージを結果テキストと
  // system メッセージで返し、ユーザーの入力自体は user メッセージとして記録することを確認する。
  it('blocks known unsafe bridge-origin slash commands with direct output', async () => {
    const onSlashCommand = vi.fn();
    const context = {
      ...makeContext(),
      onSlashCommand,
      onBridgeSlashCommand: vi.fn(async () => ({
        allow: false as const,
        message: "/config isn't available over Remote Control.",
      })),
    };

    const result = await processUserInput(
      {
        input: '/config',
        commandMode: 'prompt',
        skipSlashCommands: true,
        bridgeOrigin: true,
        uuid: 'bridge-user',
      },
      context,
    );

    expect(onSlashCommand).not.toHaveBeenCalled();
    expect(result.shouldQuery).toBe(false);
    expect(result.resultText).toBe(
      "/config isn't available over Remote Control.",
    );
    expect(result.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'user', uuid: 'bridge-user' }),
        expect.objectContaining({
          type: 'system',
          content: "/config isn't available over Remote Control.",
        }),
      ]),
    );
  });

  // 【補足】判定結果が null（既知のコマンドではない）なら、スラッシュコマンドとして扱わず
  // 普通のテキストとして LLM に送ることを確認する。
  it('keeps unknown bridge-origin slash input as plain text', async () => {
    const onSlashCommand = vi.fn();
    const context = {
      ...makeContext(),
      onSlashCommand,
      onBridgeSlashCommand: vi.fn(async () => null),
    };

    const result = await processUserInput(
      {
        input: '/shrug',
        commandMode: 'prompt',
        skipSlashCommands: true,
        bridgeOrigin: true,
      },
      context,
    );

    const userMessage = result.messages.find((msg) => msg.type === 'user');
    expect(onSlashCommand).not.toHaveBeenCalled();
    expect(result.shouldQuery).toBe(true);
    expect(userMessage?.message.content).toBe('/shrug');
  });
});

// 【補足】executeUserInput()（executor.ts）は、キューに溜まった複数コマンドを processUserInput() で順に処理し、
// 必要なら onQuery（LLM への問い合わせ開始）を 1 回だけ呼ぶ上位の関数。
describe('executeUserInput', () => {
  // 【補足】通常のプロンプトでは、処理済みメッセージを返し、同じメッセージで onQuery を呼ぶことを確認する。
  it('returns processed messages and passes them to onQuery', async () => {
    const context = makeContext();
    const onQuery = vi.fn(async () => {});

    const result = await executeUserInput(
      [
        {
          prompt: 'hello',
          commandMode: 'prompt',
          uuid: 'user-1',
        },
      ],
      {
        ...context,
        promptId: 'prompt-1',
        querySource: 'internal',
        onQuery,
      },
    );

    expect(result.shouldQuery).toBe(true);
    expect(result.messages.some((msg) => msg.type === 'user')).toBe(true);
    expect(onQuery).toHaveBeenCalledWith(result.messages, undefined);
  });

  // 【補足】フックが停止を返した場合、hookStop を上位にも伝え、onQuery は呼ばないことを確認する。
  it('propagates a before-hook stop instead of reporting an empty query', async () => {
    const context = makeContext({
      hookCoordinator: makeHookCoordinator(
        vi.fn(async () => ({ stopped: true, stopReason: 'BLOCKED-BY-HOOK' })),
      ),
    });
    const onQuery = vi.fn(async () => {});

    const result = await executeUserInput(
      [
        {
          prompt: 'blocked prompt',
          commandMode: 'prompt',
          uuid: 'user-1',
        },
      ],
      {
        ...context,
        promptId: 'prompt-1',
        querySource: 'internal',
        onQuery,
      },
    );

    expect(result.shouldQuery).toBe(false);
    expect(result.hookStop).toEqual({ stopReason: 'BLOCKED-BY-HOOK' });
    expect(onQuery).not.toHaveBeenCalled();
  });

  // 【補足】メッセージの発信元（origin）は既定では human（人間）だが、タスク完了通知は task-notification、
  // ブリッジ経由のコマンドは bridge（セッション ID 付き）と、コマンドの種類・指定に応じて上書きされることを確認する。
  it('overrides default human origin for non-human queued commands', async () => {
    const context = makeContext();
    const onQuery = vi.fn(async () => {});

    const result = await executeUserInput(
      [
        {
          prompt: '<task-notification>done</task-notification>',
          commandMode: 'task-notification',
          uuid: 'task-1',
        },
        {
          prompt: 'bridge prompt',
          commandMode: 'prompt',
          uuid: 'bridge-1',
          origin: { kind: 'bridge', sessionId: 'bridge-session' },
        },
      ],
      {
        ...context,
        promptId: 'prompt-1',
        querySource: 'internal',
        onQuery,
      },
    );

    const userMessages = result.messages.filter((msg) => msg.type === 'user');
    expect(userMessages[0]?.origin).toEqual({ kind: 'task-notification' });
    expect(userMessages[1]?.origin).toEqual({
      kind: 'bridge',
      sessionId: 'bridge-session',
    });
  });

  // 【補足】/model のようなスラッシュコマンドの結果（モデル・effort・結果テキスト・次の入力）が
  // そのまま返り、LLM には問い合わせないことを確認する。次の入力（nextInput）は
  // submitNextInput: true なので onNextInput（入力欄への表示）ではなく enqueueNextInput（キューへの投入）で渡される。
  it('returns first-command slash metadata and direct output', async () => {
    const context = makeContext();
    const onQuery = vi.fn(async () => {});
    const onNextInput = vi.fn();
    const enqueueNextInput = vi.fn();

    const result = await executeUserInput(
      [
        {
          prompt: '/model opus',
          commandMode: 'prompt',
          uuid: 'user-1',
        },
      ],
      {
        ...context,
        promptId: 'prompt-1',
        onQuery,
        onNextInput,
        enqueueNextInput,
        onSlashCommand: vi.fn(async () => ({
          messages: [],
          shouldQuery: false,
          model: 'opus',
          effort: 'high',
          resultText: 'Using opus',
          nextInput: 'continue',
          submitNextInput: true,
        })),
      },
    );

    expect(result).toMatchObject({
      messages: [],
      shouldQuery: false,
      model: 'opus',
      effort: 'high',
      resultText: 'Using opus',
      nextInput: 'continue',
      submitNextInput: true,
    });
    expect(onQuery).not.toHaveBeenCalled();
    expect(onNextInput).not.toHaveBeenCalled();
    expect(enqueueNextInput).toHaveBeenCalledWith('continue');
  });
});
